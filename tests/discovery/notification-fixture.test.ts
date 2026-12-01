import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { executeNotificationFixture, fixtureFailureMessage, provenDelivery } from '../../scripts/discovery-notification-fixture-core';
import { SYNTHETIC_CLIENT_EMAIL, SYNTHETIC_CLIENT_NAME } from '../../scripts/discovery-notification-one-shot-core';
import { PERMANENT_SUPPRESSION_TARGET as target, SUPPRESSION_REFERENCES } from '../../scripts/discovery-suppression-preflight-core';

type Row = Record<string, unknown>;
const providerId = '10000000-0000-4000-8000-000000000001';
const now = new Date('2026-12-01T10:00:00Z');
const emptyEvidence = {
  last_attempt_at: null, next_attempt_at: null, delivered_at: null, provider_message_id: null, last_error: null,
};
const enabled = {
  DISCOVERY_OUTBOX_WORKER_ENABLED: 'false',
  DISCOVERY_ONE_SHOT_EXCLUSIVE: 'confirmed-no-worker-scheduler-or-writers',
  DISCOVERY_FIXTURE_RECONCILED: 'confirmed-reconciled-and-retention-approved',
};

async function setup() {
  const control = {
    branch: String(target.branch), endpoint: String(target.endpoint), role: '', extra: false,
    duplicateOwner: false, locked: true, submissionFails: false, ownershipChanged: false,
    drift: false, storageFails: false,
  };
  const steps: string[] = [];
  const receipts = new Map<string, unknown[]>();
  const historical = SUPPRESSION_REFERENCES.map((reference) => ({
    ...emptyEvidence, submission_reference: reference, delivery_status: 'suppressed',
    event_type: 'project_brief_submitted', attempt_count: 0, suppressed_at: now,
    suppressed_by_role: 'codevivo_discovery_admin',
  }));
  const expectedHistorical = structuredClone(historical);
  let committed: Row | undefined;
  const files = [
    '0001_project_discovery_foundation.sql', '0002_contact_database_foundation.sql',
    '0003_discovery_persistence_foundation.sql', '0004_discovery_final_submission.sql',
    '0005_discovery_notification_suppression.sql',
  ];
  const migrations = await Promise.all(files.map(async (version) => ({
    version, checksum: createHash('sha256').update(await readFile(`db/migrations/${version}`)).digest('hex'),
  })));
  const deps: Parameters<typeof executeNotificationFixture>[2] = {
    database: {
      now: () => now.getTime(),
      readMigration: (file) => readFile(`db/migrations/${file}`),
      readSecret(service) {
        if (service.endsWith('neon-api-key')) return 'synthetic-key';
        const role = service.split('.').at(-2);
        const host = role === 'runtime' ? target.pooled : target.direct;
        return `postgresql://codevivo_discovery_${control.role || role}:synthetic-password@${host}/neondb`;
      },
      fetch: async (url) => {
        const base = `https://console.neon.tech/api/v2/projects/${target.project}`;
        const responses = {
          [base]: { project: { id: target.project, region_id: target.region } },
          [`${base}/branches/${target.branch}`]: {
            branch: { id: control.branch, name: target.name, parent_id: target.parent, expires_at: null },
          },
          [`${base}/branches/${target.parent}`]: { branch: { id: target.parent, name: 'production' } },
          [`${base}/endpoints/${target.endpoint}`]: {
            endpoint: { id: control.endpoint, branch_id: target.branch, region_id: target.region,
              host: target.direct, type: 'read_write' },
          },
        };
        return Response.json(responses[String(url)]);
      },
      client(connection) {
        let readOnly = true;
        let local: Row | undefined;
        let sessionId: unknown;
        return {
          host: connection.host,
          async connect() { steps.push('connect'); },
          async end() { steps.push('end'); },
          async query(sql, values) {
            const query = sql.trim();
            if (query.startsWith('BEGIN')) {
              steps.push(query);
              readOnly = query.endsWith('READ ONLY');
              local = committed && { ...committed };
            }
            if (query.includes('current_database')) return { rows: [{
              database: target.database, role: connection.user, login: connection.user,
              ...(query.includes('transaction_read_only') ? { read_only: readOnly ? 'on' : 'off' } : {}),
            }] };
            if (query.startsWith('SELECT version')) return { rows: migrations };
            if (query.includes('AS pending')) return { rows: [{
              invitations: 12 + Number(Boolean(local)), briefs: 5 + Number(Boolean(local)),
              submitted: 2 + Number(Boolean(local)), outbox: 2 + Number(Boolean(local)),
              pending: local?.delivery_status === 'pending' ? 1 : 0,
            }] };
            if (query.includes('AS intact')) return { rows: historical.map((row) =>
              ({ reference: row.submission_reference, intact: row.delivery_status === 'suppressed' })) };
            if (query.includes('pg_try_advisory_lock')) return { rows: [{ locked: control.locked }] };
            if (query.startsWith('SELECT o.id')) return { rows: [
              ...historical, ...(local ? [local] : []), ...(control.extra ? [{ event_id: 'unexpected' }] : []),
            ] };
            if (query.includes('left(revocation_reason')) return { rows: [
              ...(local ? [{
                id: local.invitation_id, lifecycle_status: 'submitted', revoked: true,
                revocation_reason: control.ownershipChanged ? 'other' : local.marker,
              }] : []),
              ...(control.duplicateOwner ? [{ id: 'foreign' }] : []),
            ] };
            if (query.includes('AS clean')) return { rows: [{ clean: sessionId === undefined }] };
            if (query.includes('AS absent')) return { rows: [{ absent: !local }] };
            if (query.includes('AS fingerprint')) return {
              rows: [{ fingerprint: (control.drift && local ? 'b' : 'a').repeat(64) }],
            };
            if (query.startsWith('LOCK TABLE')) steps.push('table-lock');
            if (query.startsWith('INSERT INTO discovery.invitations')) {
              steps.push('insert');
              assert.equal(readOnly, false);
              assert.equal(values?.[2], SYNTHETIC_CLIENT_NAME);
              assert.equal(values?.[3], SYNTHETIC_CLIENT_EMAIL);
              local = { invitation_id: values?.[0], client_name: values?.[2], client_email: values?.[3] };
            }
            if (query.startsWith('INSERT INTO discovery.sessions')) sessionId = values?.[0];
            if (query.startsWith('INSERT INTO discovery.project_briefs')) local!.brief_id = values?.[0];
            if (query.includes('FROM discovery.submit_project_brief')) {
              steps.push('submit');
              assert.equal(readOnly, false);
              assert.ok(Buffer.isBuffer(values?.[0]) && Buffer.isBuffer(values?.[2]));
              assert.equal(JSON.parse(String(values?.[3])).email, SYNTHETIC_CLIENT_EMAIL);
              if (control.submissionFails) throw new Error('private database payload');
              Object.assign(local!, {
                ...emptyEvidence, event_id: values?.[5], submission_reference: values?.[4],
                event_type: 'project_brief_submitted', attempt_count: 0, delivery_status: 'pending',
                idempotency_key: `discovery.project_brief_submitted:${local!.brief_id}`,
                locale: 'en', submitted_at: now, suppressed_at: null,
              });
              return { rows: [{ outcome: 'submitted', brief_id: local!.brief_id, submission_reference: values?.[4] }] };
            }
            if (query.startsWith('UPDATE discovery.invitations')) {
              local!.marker = values?.[1];
              return { rows: [{ id: values?.[0] }] };
            }
            if (query.startsWith('DELETE FROM discovery.sessions')) {
              assert.equal(values?.[0], sessionId);
              sessionId = undefined;
              return { rows: [{ id: values?.[0] }] };
            }
            if (query.startsWith('DELETE FROM discovery.invitations')) {
              steps.push('delete-parent');
              assert.deepEqual(values, [local!.invitation_id]);
              local = undefined;
              return { rows: [{ id: values?.[0] }] };
            }
            if (query === 'COMMIT') { steps.push('commit'); committed = local; }
            if (query === 'ROLLBACK') steps.push('rollback');
            return { rows: [] };
          },
        };
      },
    },
    async readRecord(name) { return receipts.get(name) ?? []; },
    async writeRecord(name, value) {
      steps.push('record');
      if (control.storageFails || receipts.has(name)) throw new Error('private evidence storage failed');
      receipts.set(name, [value]);
    },
  };
  const run = (mode: string, ids: string[] = [], extra = {}) => executeNotificationFixture(
    [mode, ...ids], {
      ...enabled, DISCOVERY_FIXTURE_ALLOW: `discovery-validation-fixture-${[mode, ...ids].join(':')}`, ...extra,
    }, deps,
  );
  async function create() {
    const result = await run('create');
    assert.ok('fixture' in result && result.fixture);
    return result.fixture;
  }
  function accepted() {
    assert.ok(committed);
    const ids = { eventId: committed.event_id, reference: committed.submission_reference };
    Object.assign(committed, {
      delivery_status: 'sent', attempt_count: 1, delivered_at: now, last_attempt_at: now, provider_message_id: providerId,
    });
    receipts.set(`discovery-one-shot-${ids.eventId}.jsonl`, [
      { ...ids, status: 'reserved' }, { ...ids, status: 'provider-accepted', providerMessageId: providerId },
    ]);
  }
  return { control, steps, receipts, historical, expectedHistorical, run, create, accepted,
    getFixture: () => committed };
}

test('preflight is read-only and rejects wrong branch, role and endpoint before connecting', async () => {
  const f = await setup();
  assert.equal((await f.run('preflight')).status, 'fixture-preflight-ok');
  assert.ok(!f.steps.some((step) => ['insert', 'commit', 'table-lock', 'record'].includes(step)));
  for (const [field, value] of [
    ['branch', 'br-wispy-breeze-bakkpibs'], ['branch', 'br-soft-unit-balupj6f'],
    ['endpoint', 'ep-wrong'], ['role', 'admin'],
  ] as const) {
    const g = await setup();
    g.control[field] = value;
    await assert.rejects(g.run('preflight'));
    assert.deepEqual(g.steps, []);
  }
});

test('create requires its own gate and rejects queue drift, duplicate ownership and overlapping operations', async () => {
  for (const field of ['extra', 'duplicateOwner', 'locked'] as const) {
    const f = await setup();
    f.control[field] = field !== 'locked';
    await assert.rejects(f.run('create'));
    assert.ok(!f.steps.includes('insert') && !f.steps.includes('commit'));
  }
  const f = await setup();
  await assert.rejects(f.run('create', [], { DISCOVERY_FIXTURE_ALLOW: 'discovery-validation-fixture-preflight' }), /authorization/u);
  assert.deepEqual(f.steps, []);
  await f.create();
  await assert.rejects(f.run('create'));
  assert.equal(f.steps.filter((step) => step === 'insert').length, 1);
});

test('atomic creation uses the submission function, persists manifest before commit, and verifies exact ownership', async () => {
  const f = await setup();
  const fixture = await f.create();
  assert.deepEqual(f.steps.filter((step) => ['table-lock', 'insert', 'submit', 'record', 'commit'].includes(step)),
    ['table-lock', 'insert', 'submit', 'record', 'commit']);
  assert.equal((await f.run('verify', [fixture.eventId, fixture.reference])).status, 'fixture-verified');
  for (const ids of [['not-a-uuid', fixture.reference], [fixture.eventId, 'CV-2026-CCCCCCCCCCCC']]) {
    await assert.rejects(f.run('verify', ids));
  }
  f.control.ownershipChanged = true;
  await assert.rejects(f.run('verify', [fixture.eventId, fixture.reference]), /ownership mismatch/u);
});

test('submission, storage, or inherited fingerprint failure rolls back fixture creation', async () => {
  for (const field of ['submissionFails', 'storageFails', 'drift'] as const) {
    const f = await setup();
    f.control[field] = true;
    await assert.rejects(f.run('create'), (error: unknown) => {
      assert.doesNotMatch(fixtureFailureMessage(error), /private database payload|synthetic-password/u);
      return true;
    });
    assert.equal(f.getFixture(), undefined);
    assert.ok(f.steps.includes('rollback') && !f.steps.includes('commit'));
    assert.deepEqual(f.historical, f.expectedHistorical);
  }
});

test('cleanup refuses pending or uncertain evidence and requires the exact recorded owner', async () => {
  const f = await setup();
  const fixture = await f.create();
  const ids = [fixture.eventId, fixture.reference];
  const manifestIds = { eventId: fixture.eventId, reference: fixture.reference };
  f.receipts.set(`discovery-one-shot-${fixture.eventId}.jsonl`, [
    { ...manifestIds, status: 'reserved' }, { ...manifestIds, status: 'acceptance-uncertain' },
  ]);
  Object.assign(f.getFixture()!, { delivery_status: 'processing', attempt_count: 1, last_attempt_at: now });
  await assert.rejects(f.run('cleanup', ids), /uncertain/u);
  f.accepted();
  f.control.ownershipChanged = true;
  await assert.rejects(f.run('cleanup', ids), /ownership mismatch/u);
  assert.ok(!f.steps.includes('delete-parent'));
});

test('cleanup records evidence before deleting only its parent, then verifies baseline and zero residue', async () => {
  const f = await setup();
  const fixture = await f.create();
  f.accepted();
  assert.equal((await f.run('cleanup', [fixture.eventId, fixture.reference])).status, 'fixture-removed');
  assert.deepEqual(f.steps.filter((step) => ['record', 'delete-parent', 'commit'].includes(step)),
    ['record', 'commit', 'record', 'delete-parent', 'commit']);
  assert.equal(f.getFixture(), undefined);
  assert.deepEqual(f.historical, f.expectedHistorical);
  assert.deepEqual(f.receipts.get(`discovery-fixture-cleanup-${fixture.eventId}.jsonl`), [{
    version: 1, branch: target.branch, ...fixture, attemptCount: 1,
    deliveryStatus: 'sent', providerMessageId: providerId, deliveredAt: now.toISOString(),
  }]);
});

test('cleanup leaves a proven fixture intact when evidence cannot be saved', async () => {
  const f = await setup();
  const fixture = await f.create();
  f.accepted();
  f.control.storageFails = true;
  await assert.rejects(f.run('cleanup', [fixture.eventId, fixture.reference]));
  assert.ok(!f.steps.includes('delete-parent'));
  assert.equal(f.getFixture()?.event_id, fixture.eventId);
  assert.deepEqual(f.historical, f.expectedHistorical);
});

test('terminal rejection is eligible only with matching rejection receipt and no scheduled retry', () => {
  const ids = { eventId: providerId, reference: 'CV-2026-AAAAAAAAAAAA' };
  const receipt = [{ ...ids, status: 'reserved' }, { ...ids, status: 'provider-rejected' }];
  const row = { ...emptyEvidence, delivery_status: 'failed', attempt_count: 1, last_attempt_at: now, last_error: 'permanent-provider-failure' };
  assert.deepEqual(provenDelivery(receipt, ids.eventId, ids.reference, row), { deliveryStatus: 'rejected' });
  assert.throws(() => provenDelivery(receipt, ids.eventId, ids.reference, { ...row, next_attempt_at: now }), /uncertain/u);
});
