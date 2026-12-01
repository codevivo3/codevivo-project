import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  executeNotificationOneShot, oneShotFailureMessage, SYNTHETIC_CLIENT_EMAIL, SYNTHETIC_CLIENT_NAME,
} from '../../scripts/discovery-notification-one-shot-core';
import {
  PERMANENT_SUPPRESSION_TARGET as target, SUPPRESSION_REFERENCES,
} from '../../scripts/discovery-suppression-preflight-core';

const eventId = '10000000-0000-4000-8000-000000000001';
const briefId = '10000000-0000-4000-8000-000000000002';
const invitationId = '10000000-0000-4000-8000-000000000003';
const providerId = '10000000-0000-4000-8000-000000000004';
const reference = 'CV-2026-AAAAAAAAAAAA';
const recipient = 'approved@example.test';
const args = ['send', eventId, reference];
const env = {
  DISCOVERY_ONE_SHOT_ALLOW: `discovery-validation-send-one:${eventId}:${reference}`,
  DISCOVERY_NOTIFICATION_TO: recipient,
  DISCOVERY_ONE_SHOT_APPROVED_TO: recipient,
  DISCOVERY_OUTBOX_WORKER_ENABLED: 'false',
  DISCOVERY_ONE_SHOT_EXCLUSIVE: 'confirmed-no-worker-scheduler-or-writers',
  DISCOVERY_ONE_SHOT_RESEND_API_KEY: 're_synthetic_key',
};
const submittedAt = new Date('2026-12-01T10:00:00Z');
const emptyEvidence = {
  last_attempt_at: null, next_attempt_at: null, delivered_at: null, provider_message_id: null, last_error: null,
};
const fixtureRow = {
  ...emptyEvidence, event_id: eventId, brief_id: briefId, invitation_id: invitationId,
  submission_reference: reference, event_type: 'project_brief_submitted', attempt_count: 0,
  delivery_status: 'pending', idempotency_key: `discovery.project_brief_submitted:${briefId}`,
  client_name: SYNTHETIC_CLIENT_NAME, client_email: SYNTHETIC_CLIENT_EMAIL, locale: 'en',
  submitted_at: submittedAt, suppressed_at: null,
};

async function setup(configOnly = false) {
  const control = {
    branch: String(target.branch), database: String(target.database), matchedClaim: true,
    locked: true, finalizes: true, receiptFails: false, outcome: 'accept',
  };
  const steps: string[] = [];
  const historical = SUPPRESSION_REFERENCES.map((ref) => ({
    ...emptyEvidence, submission_reference: ref, event_type: 'project_brief_submitted',
    delivery_status: 'suppressed', attempt_count: 0, suppressed_at: submittedAt,
    suppressed_by_role: 'codevivo_discovery_admin',
  }));
  const event: Record<string, unknown> = { ...fixtureRow };
  const queue: Record<string, unknown>[] = configOnly ? historical : [...historical, event];
  const receipts: unknown[] = [];
  const acceptance: unknown[] = [];
  const files = [
    '0001_project_discovery_foundation.sql', '0002_contact_database_foundation.sql',
    '0003_discovery_persistence_foundation.sql', '0004_discovery_final_submission.sql',
    '0005_discovery_notification_suppression.sql',
  ];
  const migrations = await Promise.all(files.map(async (version) => ({
    version, checksum: createHash('sha256').update(await readFile(`db/migrations/${version}`)).digest('hex'),
  })));
  const deps: Parameters<typeof executeNotificationOneShot>[2] = {
    database: {
      readMigration: (file) => readFile(`db/migrations/${file}`),
      readSecret(service) {
        if (service.endsWith('neon-api-key')) return 'synthetic-neon-key';
        const role = service.split('.').at(-2);
        const host = role === 'runtime' ? target.pooled : target.direct;
        return `postgresql://codevivo_discovery_${role}:synthetic-password@${host}/${control.database}`;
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
            endpoint: { id: target.endpoint, branch_id: target.branch, region_id: target.region,
              host: target.direct, type: 'read_write' },
          },
        };
        return Response.json(responses[String(url)]);
      },
      client(connection) {
        let readOnly = true;
        let claimed = false;
        return {
          host: connection.host,
          async connect() { steps.push('connect'); },
          async end() { steps.push('end'); },
          async query(sql, values) {
            const query = sql.trim();
            if (query.startsWith('BEGIN')) {
              steps.push(query);
              readOnly = query.endsWith('READ ONLY');
            }
            if (query.includes('current_database')) return { rows: [{
              database: target.database, role: connection.user, login: connection.user,
              ...(query.includes('transaction_read_only') ? { read_only: readOnly ? 'on' : 'off' } : {}),
            }] };
            if (query.startsWith('SELECT version')) return { rows: migrations };
            if (query.includes('AS pending')) return { rows: [{
              invitations: configOnly ? 12 : 13, briefs: configOnly ? 5 : 6,
              submitted: configOnly ? 2 : 3, outbox: configOnly ? 2 : 3,
              pending: !configOnly && event.delivery_status === 'pending' ? 1 : 0,
            }] };
            if (query.includes('AS intact')) return { rows: historical.map((row) =>
              ({ reference: row.submission_reference, intact: true })) };
            if (query.includes('pg_try_advisory_lock')) return { rows: [{ locked: control.locked }] };
            if (query.includes('transaction_isolation')) return { rows: [{ isolation: 'repeatable read' }] };
            if (query.startsWith('SELECT o.id')) { steps.push('queue'); return { rows: queue }; }
            if (query.includes('claim_notification_events(')) {
              assert.equal(readOnly, false);
              steps.push('claim');
              claimed = true;
              return { rows: [{ ...event, event_id: control.matchedClaim ? eventId : 'unexpected', attempt_count: 1 }] };
            }
            if (query.includes('mark_notification_delivered')) {
              steps.push('finalize');
              assert.deepEqual(values, [eventId, providerId]);
              return { rows: [{ updated: control.finalizes }] };
            }
            if (query.includes('mark_notification_failed')) {
              assert.match(query, /, NULL\)/u);
              steps.push('terminal-failure');
              return { rows: [{ updated: control.finalizes }] };
            }
            if (query === 'COMMIT') {
              steps.push('commit');
              if (claimed) Object.assign(event, { attempt_count: 1, delivery_status: 'processing' });
            }
            if (query === 'ROLLBACK') steps.push('rollback');
            return { rows: [] };
          },
        };
      },
    },
    send: async (payload, options, signal) => {
      steps.push('send');
      assert.deepEqual(payload.to, [recipient]);
      assert.equal(payload.from, 'CodeVivo Project Discovery <contact@codevivo.dev>');
      assert.match(payload.text ?? '', /@example\.test/u);
      assert.equal(options.idempotencyKey, fixtureRow.idempotency_key);
      assert.equal(signal.aborted, false);
      if (control.outcome === 'timeout') throw new DOMException('private-provider-error', 'TimeoutError');
      if (control.outcome === 'invalid-evidence') return { data: { id: 'secret-provider-value' }, error: null, headers: null };
      if (control.outcome !== 'accept') return {
        data: null, headers: null, error: {
          name: 'validation_error', message: 'private-provider-error', statusCode: Number(control.outcome),
        },
      };
      return { data: { id: providerId }, error: null, headers: null };
    },
    async withReceipt(_manifest, operation) {
      return operation(async (receipt) => {
        if (control.receiptFails && receipt.status === 'provider-accepted') throw new Error('private storage failure');
        receipts.push(receipt);
      });
    },
    reportAcceptance(manifest, id) { acceptance.push({ manifest, id }); },
  };
  return { control, steps, queue, event, receipts, acceptance, deps,
    run: () => executeNotificationOneShot(args, env, deps) };
}

test('read-only config gate checks existing queue without claiming or contacting the provider', async () => {
  const f = await setup(true);
  const result = await executeNotificationOneShot(['verify-config'], {
    ...env, DISCOVERY_ONE_SHOT_ALLOW: 'discovery-validation-verify-one-shot-config',
  }, f.deps);
  assert.equal(result.status, 'config-verified');
  assert.ok(!f.steps.some((step) => ['commit', 'send', 'claim'].includes(step)));
});

test('wrong branch, database, approval, recipient or exclusive-window confirmation blocks', async () => {
  for (const [key, value] of [
    ['DISCOVERY_ONE_SHOT_ALLOW', 'discovery-validation-send-one'],
    ['DISCOVERY_NOTIFICATION_TO', 'different@example.test'],
    ['DISCOVERY_NOTIFICATION_TO', `${recipient},second@example.test`],
    ['DISCOVERY_ONE_SHOT_APPROVED_TO', 'different@example.test'],
    ['DISCOVERY_ONE_SHOT_EXCLUSIVE', 'false'],
    ['DISCOVERY_OUTBOX_WORKER_ENABLED', 'true'],
    ['RESEND_BASE_URL', 'https://other.invalid'],
    ['DISCOVERY_ONE_SHOT_RESEND_API_KEY', ''],
  ]) {
    const f = await setup();
    await assert.rejects(executeNotificationOneShot(args, { ...env, [key]: value }, f.deps));
    assert.deepEqual(f.steps, []);
  }
  for (const key of ['branch', 'database'] as const) {
    const f = await setup();
    f.control[key] = 'wrong';
    await assert.rejects(f.run());
    assert.deepEqual(f.steps, []);
  }
});

test('wrong event, reference, synthetic identity, state, or extra exhausted rows cannot claim', async () => {
  for (const change of [
    (f: Awaited<ReturnType<typeof setup>>) => { f.event.event_id = briefId; },
    (f: Awaited<ReturnType<typeof setup>>) => { f.event.submission_reference = 'CV-2026-BBBBBBBBBBBB'; },
    (f: Awaited<ReturnType<typeof setup>>) => { f.event.client_email = 'other@example.test'; },
    (f: Awaited<ReturnType<typeof setup>>) => { f.event.attempt_count = 1; },
    (f: Awaited<ReturnType<typeof setup>>) => { f.event.delivery_status = 'sent'; },
    (f: Awaited<ReturnType<typeof setup>>) => { f.queue[0].delivery_status = 'pending'; },
    (f: Awaited<ReturnType<typeof setup>>) => { f.queue.push({ delivery_status: 'pending', attempt_count: 5 }); },
  ]) {
    const f = await setup();
    change(f);
    await assert.rejects(f.run());
    assert.ok(!f.steps.includes('claim') && !f.steps.includes('send'));
  }
});

test('overlap fails before claiming and claim mismatch rolls back before sending', async () => {
  const locked = await setup();
  locked.control.locked = false;
  await assert.rejects(locked.run(), /run lock unavailable/u);
  assert.deepEqual(locked.receipts, []);
  const mismatch = await setup();
  mismatch.control.matchedClaim = false;
  await assert.rejects(mismatch.run(), /claim result did not match/u);
  assert.deepEqual(mismatch.steps.slice(mismatch.steps.indexOf('claim')), ['claim', 'rollback', 'end', 'end']);
});

test('one committed claim sends once, records safe acceptance before finalizing, and cannot replay', async () => {
  const f = await setup();
  const result = await f.run();
  assert.deepEqual(result, { status: 'sent', providerMessageId: providerId, receiptSaved: true });
  assert.deepEqual(f.steps.filter((step) => ['claim', 'commit', 'send', 'finalize'].includes(step)),
    ['claim', 'commit', 'send', 'finalize', 'commit']);
  assert.deepEqual(f.receipts, [
    { status: 'reserved' }, { status: 'provider-accepted', providerMessageId: providerId },
    { status: 'sent', providerMessageId: providerId },
  ]);
  assert.deepEqual(f.acceptance, [{ manifest: { eventId, reference }, id: providerId }]);
  await assert.rejects(f.run(), /already been attempted/u);
  assert.equal(f.steps.filter((step) => step === 'send').length, 1);
});

test('provider rejection, ambiguous timeout/server responses, and finalization failure remain distinct', async () => {
  const rejected = await setup();
  rejected.control.outcome = '422';
  assert.deepEqual(await rejected.run(), { status: 'provider-rejected', finalized: true, reconciliationRequired: false });
  for (const outcome of ['timeout', '409', '500', 'invalid-evidence']) {
    const f = await setup();
    f.control.outcome = outcome;
    const result = await f.run();
    assert.deepEqual(result, { status: 'acceptance-uncertain', reconciliationRequired: true });
    assert.ok(!f.steps.includes('terminal-failure') && !f.steps.includes('finalize'));
    assert.deepEqual(f.acceptance, []);
    assert.doesNotMatch(JSON.stringify({ result, receipts: f.receipts }), /private|secret|example\.test/u);
  }
  const accepted = await setup();
  accepted.control.finalizes = false;
  const result = await accepted.run();
  assert.deepEqual(result, {
    status: 'provider-accepted-finalization-unconfirmed', providerMessageId: providerId,
    receiptSaved: true, reconciliationRequired: true,
  });
  await assert.rejects(accepted.run(), /already been attempted/u);
  const failedReceipt = await setup();
  failedReceipt.control.finalizes = false;
  failedReceipt.control.receiptFails = true;
  assert.deepEqual(await failedReceipt.run(), { ...result, receiptSaved: false });
  assert.equal(failedReceipt.acceptance.length, 1);
  assert.doesNotMatch(oneShotFailureMessage(new Error('private user@example.test re_secret')), /private|example|secret/u);
});

test('post-send verification checks exactly one fixture and never claims or sends', async () => {
  const f = await setup();
  Object.assign(f.event, {
    delivery_status: 'sent', attempt_count: 1, provider_message_id: providerId, delivered_at: submittedAt,
  });
  const result = await executeNotificationOneShot(['verify-delivery', eventId, reference], {
    DISCOVERY_ONE_SHOT_ALLOW: 'discovery-validation-verify-one-shot-delivery',
  }, f.deps);
  assert.deepEqual(result, {
    status: 'delivery-verified', eventId, deliveryStatus: 'sent', attemptCount: 1, providerMessageId: providerId,
  });
  assert.ok(!f.steps.some((step) => ['commit', 'send', 'claim'].includes(step)));
});
