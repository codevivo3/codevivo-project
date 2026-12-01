import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { suppressionDependencies as deps } from './discovery-suppression-dependencies';
import { exactBaseline, inheritedFingerprint, verifyPermissions } from './discovery-suppression-migration-core';
import {
  lifetime, prepareSuppressionPreflight, readSuppressionEvidence, verifySuppressionBaseline,
  verifySuppressionHistory, verifySuppressionSession,
  type SuppressionClient, type SuppressionConnection,
} from './discovery-suppression-preflight-core';

const authorization = 'discovery-v1-suppression-test-by-reference-only';
const cases = {
  eligible: ['pending', 0],
  ambiguous: ['pending', 0],
  processing: ['processing', 1],
  failed: ['failed', 1],
  provider: ['sent', 1],
  attempted: ['pending', 1],
  retry: ['pending', 0],
} as const;
type Case = keyof typeof cases;
const reference = () => `CV-${new Date().getUTCFullYear()}-${randomBytes(6).toString('hex').toUpperCase()}`;
const manifest = new Map((Object.keys(cases) as Case[]).map((key) => [key, {
  invitation: randomUUID(), brief: randomUUID(), reference: reference(),
  events: Array.from({ length: key === 'ambiguous' ? 2 : 1 }, () => randomUUID()),
}]));
const fixture = (key: Case) => manifest.get(key)!;
const unknown = reference();
const items = [...manifest.values()];
const invitationIds = items.map((item) => item.invitation);
const briefIds = items.map((item) => item.brief);
const eventIds = items.flatMap((item) => item.events);
const references = [...items.map((item) => item.reference), unknown];
let stage = 'authorization';
let fixturesMayExist = false;
let expiry = '';

async function transaction<T>(
  target: SuppressionConnection, readOnly: boolean, action: (db: SuppressionClient) => Promise<T>,
): Promise<T> {
  lifetime(expiry, Date.now());
  const db = deps.client(target);
  assert.equal(db.host, target.host);
  let began = false;
  try {
    await db.connect();
    await db.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN READ WRITE');
    began = true;
    await verifySuppressionSession(db, target, readOnly ? 'on' : 'off');
    await db.query("SET LOCAL lock_timeout = '4s'");
    await db.query("SET LOCAL statement_timeout = '10s'");
    const result = await action(db);
    await db.query(readOnly ? 'ROLLBACK' : 'COMMIT');
    began = false;
    return result;
  } finally {
    try {
      if (began) await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  }
}

async function rejectsSql(db: SuppressionClient, expected: string, operation: () => Promise<unknown>) {
  await db.query('SAVEPOINT suppression_probe');
  try {
    await assert.rejects(operation, (error: unknown) =>
      typeof error === 'object' && error !== null && 'code' in error && error.code === expected
    );
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT suppression_probe');
    await db.query('RELEASE SAVEPOINT suppression_probe');
  }
}

async function absent(db: SuppressionClient) {
  const { rows } = await db.query(`
    SELECT NOT EXISTS (SELECT 1 FROM discovery.invitations WHERE id = ANY($1::uuid[]))
      AND NOT EXISTS (SELECT 1 FROM discovery.project_briefs
        WHERE id = ANY($2::uuid[]) OR invitation_id = ANY($1::uuid[])
          OR submission_reference = ANY($4::text[]))
      AND NOT EXISTS (SELECT 1 FROM discovery.notification_outbox
        WHERE id = ANY($3::uuid[]) OR brief_id = ANY($2::uuid[]))
      AND NOT EXISTS (SELECT 1 FROM discovery.sessions WHERE invitation_id = ANY($1::uuid[]))
      AND NOT EXISTS (SELECT 1 FROM discovery.invitation_inquiry_links
        WHERE invitation_id = ANY($1::uuid[])) AS clean
  `, [invitationIds, briefIds, eventIds, references]);
  assert.equal(rows[0]?.clean, true);
}

async function verifyOwnership(db: SuppressionClient) {
  const { rows } = await db.query(`
    SELECT i.id AS invitation, b.id AS brief, b.submission_reference AS reference, o.id AS event
    FROM discovery.invitations i
    LEFT JOIN discovery.project_briefs b ON b.invitation_id = i.id
    LEFT JOIN discovery.notification_outbox o ON o.brief_id = b.id
    WHERE i.id = ANY($1::uuid[]) AND i.client_email = i.id::text || '@example.test'
      AND b.state = 'submitted' AND o.event_type = 'project_brief_submitted'
      AND o.idempotency_key = 'suppression-test:' || o.id::text
      AND NOT EXISTS (SELECT 1 FROM discovery.sessions s WHERE s.invitation_id = i.id)
      AND NOT EXISTS (SELECT 1 FROM discovery.invitation_inquiry_links l WHERE l.invitation_id = i.id)
  `, [invitationIds]);
  const observed = rows.map((row) => [row.invitation, row.brief, row.reference, row.event].join('/')).sort();
  const expected = items.flatMap((item) => item.events.map((id) =>
    [item.invitation, item.brief, item.reference, id].join('/'))).sort();
  assert.deepEqual(observed, expected);
  const descendants = await db.query(`
    SELECT count(*)::int AS total FROM discovery.notification_outbox WHERE brief_id = ANY($1::uuid[])
  `, [briefIds]);
  assert.equal(descendants.rows[0]?.total, eventIds.length);
}

async function seed(db: SuppressionClient) {
  assert.equal(new Set(references).size, references.length);
  assert.ok(references.every((value) =>
    value !== 'CV-2026-987BBC7F3465' && value !== 'CV-2026-10E9DC03CC72'));
  await absent(db);
  for (const [key, item] of manifest) {
    await db.query(`
      INSERT INTO discovery.invitations (id, token_hash, client_name, client_email, lifecycle_status, expires_at)
      VALUES ($1, $2, 'Suppression acceptance fixture', $3, 'submitted', now() + interval '30 minutes')
    `, [item.invitation, randomBytes(32), `${item.invitation}@example.test`]);
    await db.query(`
      INSERT INTO discovery.project_briefs (id, invitation_id, schema_version, locale, state,
        submission_reference, submitted_at, submission_idempotency_id, submission_payload_hash)
      VALUES ($1, $2, '2.0', 'en', 'submitted', $3, now(), $4, $5)
    `, [item.brief, item.invitation, item.reference, randomUUID(), randomBytes(32)]);
    for (const event of item.events) {
      await db.query(`
        INSERT INTO discovery.notification_outbox (id, brief_id, event_type, idempotency_key,
          delivery_status, attempt_count, last_attempt_at, next_attempt_at, last_error,
          delivered_at, provider_message_id)
        VALUES ($1, $2, 'project_brief_submitted', $3, $4::varchar, $5::integer,
          CASE WHEN $5::int > 0 THEN now() END,
          CASE WHEN $6::boolean THEN now() END,
          CASE WHEN $6::boolean THEN 'synthetic-retry' END,
          CASE WHEN $4::varchar = 'sent' THEN now() END,
          CASE WHEN $4::varchar = 'sent' THEN 'synthetic-provider-only' END)
      `, [event, item.brief, `suppression-test:${event}`, ...cases[key], key === 'retry']);
    }
  }
  await verifyOwnership(db);
  const event = fixture('eligible').events[0];
  for (const sql of [
    "UPDATE discovery.notification_outbox SET delivery_status = 'invalid' WHERE id = $1",
    "UPDATE discovery.notification_outbox SET delivery_status = 'suppressed' WHERE id = $1",
    "UPDATE discovery.notification_outbox SET suppression_reason = 'synthetic' WHERE id = $1",
    "UPDATE discovery.notification_outbox SET provider_message_id = 'synthetic' WHERE id = $1",
  ]) await rejectsSql(db, '23514', () => db.query(sql, [event]));
}

function suppress(db: SuppressionClient, value: string, reason = 'Synthetic acceptance reason') {
  assert.ok(references.includes(value));
  return db.query('SELECT * FROM discovery.suppress_notification_event($1::text, $2::text)', [value, reason]);
}

async function verifySuppression(db: SuppressionClient) {
  const item = fixture('eligible');
  const brief = () => db.query('SELECT to_jsonb(b)::text AS contents FROM discovery.project_briefs b WHERE id = $1', [item.brief]);
  const event = () => db.query(`
    SELECT delivery_status, attempt_count, suppressed_at::text AS suppressed_at, suppression_reason,
      suppressed_by_role, provider_message_id, last_attempt_at, delivered_at, next_attempt_at, last_error
    FROM discovery.notification_outbox WHERE id = $1
  `, [item.events[0]]);
  const before = (await brief()).rows;
  assert.equal(before.length, 1);
  const first = (await suppress(db, item.reference)).rows;
  assert.equal(first.length, 1);
  assert.equal(first[0].outcome, 'suppressed');
  assert.equal(first[0].submission_reference, item.reference);
  const recorded = (await event()).rows;
  assert.equal(recorded.length, 1);
  const [row] = recorded;
  assert.equal(row.delivery_status, 'suppressed');
  assert.equal(row.attempt_count, 0);
  assert.equal(row.suppression_reason, 'Synthetic acceptance reason');
  assert.equal(row.suppressed_by_role, 'codevivo_discovery_admin');
  assert.ok(row.suppressed_at);
  for (const field of ['provider_message_id', 'last_attempt_at', 'delivered_at', 'next_attempt_at', 'last_error']) {
    assert.equal(row[field], null);
  }
  const replay = (await suppress(db, item.reference, 'New reason must be ignored')).rows;
  assert.deepEqual(replay, [{ ...first[0], outcome: 'already_suppressed' }]);
  assert.deepEqual((await event()).rows, recorded);
  assert.deepEqual((await brief()).rows, before);
  await rejectsSql(db, 'P0002', () => suppress(db, unknown));
  await rejectsSql(db, '21000', () => suppress(db, fixture('ambiguous').reference));
  for (const key of ['processing', 'failed', 'provider', 'attempted', 'retry'] as const) {
    await rejectsSql(db, '55000', () => suppress(db, fixture(key).reference));
  }
  await rejectsSql(db, '42501', () => db.query(
    "UPDATE discovery.notification_outbox SET delivery_status = 'pending' WHERE id = $1", [item.events[0]],
  ));
  await rejectsSql(db, '42501', () => db.query(
    'DELETE FROM discovery.notification_outbox WHERE id = $1', [item.events[0]],
  ));
}

async function main() {
  assert.deepEqual(process.argv.slice(2), ['verify']);
  assert.equal(process.env.DISCOVERY_SUPPRESSION_LIVE_ALLOW, authorization);
  stage = 'pinned applied-migration preflight';
  const { baseline, expiresAt, migration, admin, runtime, hashes } = await prepareSuppressionPreflight(deps, true);
  expiry = expiresAt;
  exactBaseline(baseline);
  const verifiedBaseline = async (db: SuppressionClient) => {
    const evidence = await readSuppressionEvidence(db, true);
    verifySuppressionHistory(evidence.migrations, hashes, true);
    const counts = verifySuppressionBaseline(evidence);
    exactBaseline(counts);
    await verifyPermissions(db);
    return { counts, fingerprint: await inheritedFingerprint(db, true) };
  };
  stage = 'catalog and inherited fingerprint before fixture writes';
  const before = await transaction(migration, true, verifiedBaseline);
  stage = 'fixture seed and constraint probes';
  await transaction(migration, false, async (db) => {
    await db.query('LOCK TABLE discovery.schema_migrations, discovery.invitations, discovery.project_briefs, discovery.notification_outbox IN SHARE ROW EXCLUSIVE MODE');
    assert.deepEqual(await verifiedBaseline(db), before);
    await seed(db);
    fixturesMayExist = true;
  });
  console.log('PASS fixture ownership and database constraint enforcement');
  stage = 'runtime suppression denial';
  await transaction(runtime, false, (db) =>
    rejectsSql(db, '42501', () => suppress(db, fixture('eligible').reference)));
  console.log('PASS runtime suppression denial');
  stage = 'admin suppression, replay, rejection, and privilege probes';
  await transaction(admin, false, async (db) => {
    await verifyOwnership(db);
    await verifySuppression(db);
  });
  console.log('PASS suppression, idempotent audit replay, rejection cases, brief preservation and admin direct mutation denial');
  stage = 'manifest-scoped parent cleanup';
  await transaction(admin, false, async (db) => {
    // Parent locks prevent new foreign-key descendants during the ownership check.
    const locked = await db.query('SELECT id FROM discovery.invitations WHERE id = ANY($1::uuid[]) FOR UPDATE', [invitationIds]);
    assert.equal(locked.rows.length, invitationIds.length);
    await verifyOwnership(db);
    const deleted = await db.query('DELETE FROM discovery.invitations WHERE id = ANY($1::uuid[]) RETURNING id', [invitationIds]);
    assert.deepEqual(deleted.rows.map((row) => row.id).sort(), [...invitationIds].sort());
    await absent(db);
  });
  stage = 'read-only baseline and zero-residue verification';
  const after = await transaction(migration, true, async (db) => {
    await absent(db);
    return verifiedBaseline(db);
  });
  assert.deepEqual(after, before);
  fixturesMayExist = false;
  console.log(`PASS parent cascade, zero fixture residue and inherited fingerprint; before=${JSON.stringify(before.counts)} after=${JSON.stringify(after.counts)}`);
}

void main().catch((error: unknown) => {
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    && /^[0-9A-Z]{5}$/u.test(error.code) ? ` SQLSTATE=${error.code}` : '';
  console.error(`BLOCKED stage=${stage}${code}`);
  if (fixturesMayExist) console.error(`Fixture residue unverified; synthetic parent IDs: ${invitationIds.join(', ')}`);
  process.exitCode = 1;
});
