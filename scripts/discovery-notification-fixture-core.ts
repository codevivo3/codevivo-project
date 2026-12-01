import { randomBytes, randomUUID } from 'node:crypto';
import { createDiscoveryQuestionnaireAnswers } from '../src/lib/discovery/questionnaire-core';
import { validateDiscoverySubmission } from '../src/lib/discovery/submission-contract';
import {
  ONE_SHOT_QUEUE_SQL, ONE_SHOT_REFERENCE, ONE_SHOT_UUID, SYNTHETIC_CLIENT_EMAIL,
  SYNTHETIC_CLIENT_NAME, verifyOneShotQueue,
} from './discovery-notification-one-shot-core';
import { withConcurrencyRunLock } from './discovery-suppression-concurrency-core';
import {
  PERMANENT_SUPPRESSION_TARGET as TARGET, SUPPRESSION_REFERENCES,
  preparePermanentSuppressionVerification, readSuppressionEvidence, verifySuppressionBaseline,
  verifySuppressionHistory, verifySuppressionSession,
  type SuppressionClient, type SuppressionDependencies,
} from './discovery-suppression-preflight-core';

type Row = Record<string, unknown>;
type Manifest = {
  eventId: string; reference: string; invitationId: string; briefId: string;
};
type Dependencies = {
  database: SuppressionDependencies;
  readRecord(name: string): Promise<unknown[]>;
  writeRecord(name: string, value: object): Promise<void>;
};
const MARKER = 'a6.4-notification-fixture:';
const proofName = (id: string) => `discovery-fixture-${id}.jsonl`;
const branch = TARGET.branch;
class FixtureBlocked extends Error {}

function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new FixtureBlocked(detail);
}

function object(value: unknown): Row {
  check(value && typeof value === 'object' && !Array.isArray(value), 'invalid private fixture evidence');
  return value as Row;
}

function readManifest(records: unknown[], eventId: string, reference: string): Manifest {
  check(records.length === 1, 'fixture manifest missing or duplicated');
  const row = object(records[0]);
  check(row.version === 1 && row.branch === branch && row.eventId === eventId && row.reference === reference
    && typeof row.invitationId === 'string' && ONE_SHOT_UUID.test(row.invitationId)
    && typeof row.briefId === 'string' && ONE_SHOT_UUID.test(row.briefId), 'fixture manifest identity mismatch');
  return { eventId, reference, invitationId: row.invitationId, briefId: row.briefId };
}

export function provenDelivery(receipts: unknown[], eventId: string, reference: string, outbox: Row) {
  const rows = receipts.map(object);
  check(rows.length >= 2 && rows.length <= 3 && rows.every((row) =>
    row.eventId === eventId && row.reference === reference)
    && rows[0].status === 'reserved' && rows[0].providerMessageId === undefined
    && outbox.attempt_count === 1 && outbox.next_attempt_at === null && outbox.last_attempt_at instanceof Date,
  'delivery evidence is incomplete or uncertain');
  const [resolution, final] = rows.slice(1);
  if (outbox.delivery_status === 'sent') {
    const id = outbox.provider_message_id;
    check(typeof id === 'string' && ONE_SHOT_UUID.test(id) && outbox.delivered_at instanceof Date
      && outbox.last_error === null && resolution.providerMessageId === id
      && ((resolution.status === 'provider-accepted' && (!final
        || (final.status === 'sent' && final.providerMessageId === id)))
        || (resolution.status === 'sent' && !final)), 'provider acceptance cannot be reconciled');
    return { deliveryStatus: 'sent', providerMessageId: id, deliveredAt: outbox.delivered_at.toISOString() };
  }
  check(outbox.delivery_status === 'failed' && outbox.provider_message_id === null
    && outbox.delivered_at === null && typeof outbox.last_error === 'string' && outbox.last_error.length > 0
    && resolution.status === 'provider-rejected' && resolution.providerMessageId === undefined && !final,
  'delivery status is uncertain or unresolved');
  return { deliveryStatus: 'rejected' };
}

async function checkBaseline(db: SuppressionClient, hashes: ReadonlyMap<string, string>, manifest?: Manifest) {
  const evidence = await readSuppressionEvidence(db, true, 'permanent');
  verifySuppressionHistory(evidence.migrations, hashes, true);
  const counts = verifySuppressionBaseline(evidence, true, Boolean(manifest));
  check(counts.invitations === (manifest ? 13 : 12) && counts.briefs === (manifest ? 6 : 5)
    && counts.submitted === (manifest ? 3 : 2), 'validation baseline changed');
  const row = verifyOneShotQueue((await db.query(ONE_SHOT_QUEUE_SQL)).rows, manifest);
  const { rows } = await db.query(`
    SELECT id, revocation_reason, revoked_at IS NOT NULL AS revoked, lifecycle_status
    FROM discovery.invitations
    WHERE client_email = $1 OR left(revocation_reason, length($2::text)) = $2::text
  `, [SYNTHETIC_CLIENT_EMAIL, MARKER]);
  check(rows.length === (manifest ? 1 : 0), 'unexpected or duplicate fixture ownership');
  if (manifest) {
    check(row?.invitation_id === manifest.invitationId && row.brief_id === manifest.briefId
      && rows[0]?.id === manifest.invitationId && rows[0].revoked === true
      && rows[0].lifecycle_status === 'submitted'
      && rows[0].revocation_reason === MARKER + manifest.eventId, 'database fixture ownership mismatch');
    const descendants = await db.query(`
      SELECT NOT EXISTS (SELECT 1 FROM discovery.sessions WHERE invitation_id = $1::uuid)
        AND NOT EXISTS (SELECT 1 FROM discovery.invitation_inquiry_links
          WHERE invitation_id = $1::uuid) AS clean
    `, [manifest.invitationId]);
    check(descendants.rows[0]?.clean === true, 'unexpected fixture descendants');
  }
  return { counts, row };
}

async function unrelatedFingerprint(db: SuppressionClient, fixture?: Manifest) {
  const { rows } = await db.query(`
    SELECT encode(sha256(convert_to(jsonb_build_array(
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM discovery.invitations i WHERE i.id IS DISTINCT FROM $1::uuid),
      (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM discovery.project_briefs b WHERE b.id IS DISTINCT FROM $2::uuid),
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM discovery.notification_outbox o WHERE o.id IS DISTINCT FROM $3::uuid),
      (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM discovery.sessions s),
      (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.invitation_id) FROM discovery.invitation_inquiry_links l)
    )::text, 'UTF8')), 'hex') AS fingerprint
  `, [fixture?.invitationId ?? null, fixture?.briefId ?? null, fixture?.eventId ?? null]);
  const fingerprint = rows[0]?.fingerprint;
  check(typeof fingerprint === 'string' && /^[a-f0-9]{64}$/u.test(fingerprint), 'fixture fingerprint unavailable');
  return fingerprint;
}

async function createFixture(db: SuppressionClient, fixture: Manifest) {
  const sessionId = randomUUID();
  const sessionHash = randomBytes(32);
  const submission = validateDiscoverySubmission({
    answers: {
      ...createDiscoveryQuestionnaireAnswers(),
      firstName: 'Fictional', lastName: 'Fixture', email: SYNTHETIC_CLIENT_EMAIL,
      businessDescription: 'Fictional observatory catalog created solely to test validation notification delivery.',
      projectType: 'newWebsite', finalConfirmation: true,
    },
    expectedRevision: 0, locale: 'en', schemaVersion: '2.0', submissionId: randomUUID(),
  });
  await db.query(`
    INSERT INTO discovery.invitations (id, token_hash, client_name, client_email, expires_at)
    VALUES ($1, $2, $3, $4, statement_timestamp() + interval '15 minutes')
  `, [fixture.invitationId, randomBytes(32), SYNTHETIC_CLIENT_NAME, SYNTHETIC_CLIENT_EMAIL]);
  await db.query(`
    INSERT INTO discovery.sessions (id, credential_hash, invitation_id, token_generation, expires_at)
    VALUES ($1, $2, $3, 1, statement_timestamp() + interval '15 minutes')
  `, [sessionId, sessionHash, fixture.invitationId]);
  await db.query(`
    INSERT INTO discovery.project_briefs (id, invitation_id, schema_version, locale)
    VALUES ($1, $2, '2.0', 'en')
  `, [fixture.briefId, fixture.invitationId]);
  const result = await db.query(`
    SELECT outcome, brief_id, submission_reference
    FROM discovery.submit_project_brief($1::bytea, 0::bigint, $2::uuid, $3::bytea,
      $4::jsonb, 'en'::varchar, '2.0'::text, $5::text, $6::uuid)
  `, [sessionHash, submission.submissionId, Buffer.from(submission.payloadHash, 'hex'),
    JSON.stringify(submission.answers), fixture.reference, fixture.eventId]);
  check(result.rows.length === 1 && result.rows[0]?.outcome === 'submitted'
    && result.rows[0].brief_id === fixture.briefId && result.rows[0].submission_reference === fixture.reference,
  'synthetic submission did not succeed');
  const revoked = await db.query(`
    UPDATE discovery.invitations SET revoked_at = statement_timestamp(), revocation_reason = $2
    WHERE id = $1 AND revoked_at IS NULL RETURNING id
  `, [fixture.invitationId, MARKER + fixture.eventId]);
  const removed = await db.query(`
    DELETE FROM discovery.sessions WHERE id = $1 AND invitation_id = $2 RETURNING id
  `, [sessionId, fixture.invitationId]);
  check(revoked.rows.length === 1 && revoked.rows[0].id === fixture.invitationId
    && removed.rows.length === 1 && removed.rows[0].id === sessionId, 'fixture access could not be revoked');
}

async function assertAbsent(db: SuppressionClient, fixture: Manifest) {
  const { rows } = await db.query(`
    SELECT NOT EXISTS (SELECT 1 FROM discovery.invitations WHERE id = $1::uuid)
      AND NOT EXISTS (SELECT 1 FROM discovery.project_briefs
        WHERE id = $2::uuid OR invitation_id = $1::uuid OR submission_reference = $4::text)
      AND NOT EXISTS (SELECT 1 FROM discovery.notification_outbox WHERE id = $3::uuid OR brief_id = $2::uuid)
      AND NOT EXISTS (SELECT 1 FROM discovery.sessions WHERE invitation_id = $1::uuid)
      AND NOT EXISTS (SELECT 1 FROM discovery.invitation_inquiry_links WHERE invitation_id = $1::uuid) AS absent
  `, [fixture.invitationId, fixture.briefId, fixture.eventId, fixture.reference]);
  check(rows[0]?.absent === true, 'fixture IDs collide or residue remains');
}

function requirePending(row: Row | undefined) {
  check(row?.delivery_status === 'pending' && row.attempt_count === 0
    && row.provider_message_id === null && row.delivered_at === null && row.last_attempt_at === null
    && row.next_attempt_at === null && row.last_error === null && row.suppressed_at === null,
  'fixture has unexpected delivery evidence');
}

export async function executeNotificationFixture(
  args: string[], env: Record<string, string | undefined>, deps: Dependencies,
) {
  const [mode, eventId, reference] = args;
  const identified = mode === 'verify' || mode === 'cleanup';
  check(identified ? args.length === 3 && ONE_SHOT_UUID.test(eventId)
    && ONE_SHOT_REFERENCE.test(reference) && !SUPPRESSION_REFERENCES.includes(reference)
    : args.length === 1 && (mode === 'preflight' || mode === 'create'), 'invalid fixture command or identity');
  const token = identified ? `discovery-validation-fixture-${mode}:${eventId}:${reference}`
    : `discovery-validation-fixture-${mode}`;
  check(env.DISCOVERY_FIXTURE_ALLOW === token, 'explicit fixture stage authorization required');
  const write = mode === 'create' || mode === 'cleanup';
  if (write) check(env.DISCOVERY_OUTBOX_WORKER_ENABLED === 'false'
    && env.DISCOVERY_ONE_SHOT_EXCLUSIVE === 'confirmed-no-worker-scheduler-or-writers',
  'exclusive validation window must be confirmed');
  if (mode === 'cleanup') check(env.DISCOVERY_FIXTURE_RECONCILED === 'confirmed-reconciled-and-retention-approved',
    'delivery reconciliation and retention approval required');

  const fixture = identified ? readManifest(await deps.readRecord(proofName(eventId)), eventId, reference)
    : mode === 'create' ? {
      eventId: randomUUID(), invitationId: randomUUID(), briefId: randomUUID(),
      reference: `CV-${new Date((deps.database.now ?? Date.now)()).getUTCFullYear()}-${randomBytes(6).toString('hex').toUpperCase()}`,
    } : undefined;
  const { migration, hashes } = await preparePermanentSuppressionVerification(deps.database, identified);
  check(migration.host === TARGET.direct && migration.database === TARGET.database
    && migration.user === 'codevivo_discovery_migration', 'pinned fixture identity mismatch');

  async function transaction<T>(readOnly: boolean, action: (db: SuppressionClient) => Promise<T>) {
    const db = deps.database.client(migration);
    check(db.host === TARGET.direct, 'fixture driver host mismatch');
    let active = false;
    try {
      await db.connect();
      await db.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN READ WRITE');
      active = true;
      await verifySuppressionSession(db, migration, readOnly ? 'on' : 'off');
      await db.query("SET LOCAL lock_timeout = '4s'");
      await db.query("SET LOCAL statement_timeout = '10s'");
      await db.query("SET LOCAL idle_in_transaction_session_timeout = '15s'");
      if (!readOnly) await db.query(`
        LOCK TABLE discovery.schema_migrations, discovery.invitations, discovery.project_briefs,
          discovery.notification_outbox, discovery.sessions, discovery.invitation_inquiry_links
        IN SHARE ROW EXCLUSIVE MODE
      `);
      const result = await action(db);
      await db.query(readOnly ? 'ROLLBACK' : 'COMMIT');
      active = false;
      return result;
    } finally {
      try { if (active) await db.query('ROLLBACK'); } finally { await db.end(); }
    }
  }

  if (!write) return transaction(true, async (db) => {
    const { counts, row } = await checkBaseline(db, hashes, fixture);
    if (!fixture) return { status: 'fixture-preflight-ok', counts };
    const state = row?.delivery_status;
    check(typeof state === 'string' && ['pending', 'processing', 'sent', 'failed'].includes(state)
      && (state === 'pending' ? row?.attempt_count === 0 : row?.attempt_count === 1),
    'fixture delivery state is unexpected');
    return { status: 'fixture-verified', fixture, state, attemptCount: row?.attempt_count };
  });
  check(fixture, 'fixture identity unavailable');
  return withConcurrencyRunLock(deps.database.client(migration), migration, async () => {
    let evidenceWritten = false;
    try {
      const fingerprint = await transaction(false, async (db) => {
        const { row } = await checkBaseline(db, hashes, identified ? fixture : undefined);
        const before = await unrelatedFingerprint(db, identified ? fixture : undefined);
        if (mode === 'create') {
          await assertAbsent(db, fixture);
          await createFixture(db, fixture);
          requirePending((await checkBaseline(db, hashes, fixture)).row);
          check(await unrelatedFingerprint(db, fixture) === before, 'unrelated rows changed during fixture creation');
          await deps.writeRecord(proofName(fixture.eventId), { version: 1, branch, ...fixture });
        } else {
          check(row, 'fixture event missing');
          const outcome = provenDelivery(await deps.readRecord(`discovery-one-shot-${fixture.eventId}.jsonl`),
            fixture.eventId, fixture.reference, row);
          await deps.writeRecord(`discovery-fixture-cleanup-${fixture.eventId}.jsonl`, {
            version: 1, branch, ...fixture, attemptCount: 1, ...outcome,
          });
        }
        evidenceWritten = true;
        if (mode === 'cleanup') {
          const deleted = await db.query('DELETE FROM discovery.invitations WHERE id = $1 RETURNING id', [fixture.invitationId]);
          check(deleted.rows.length === 1 && deleted.rows[0].id === fixture.invitationId, 'fixture parent deletion mismatch');
          await assertAbsent(db, fixture);
          await checkBaseline(db, hashes);
          check(await unrelatedFingerprint(db) === before, 'unrelated rows changed during cleanup');
        }
        return before;
      });
      await transaction(true, async (db) => {
        if (mode === 'create') {
          requirePending((await checkBaseline(db, hashes, fixture)).row);
          check(await unrelatedFingerprint(db, fixture) === fingerprint, 'post-commit fixture fingerprint mismatch');
        } else {
          await assertAbsent(db, fixture);
          await checkBaseline(db, hashes);
          check(await unrelatedFingerprint(db) === fingerprint, 'post-commit cleanup fingerprint mismatch');
        }
      });
      return { status: mode === 'create' ? 'fixture-created' : 'fixture-removed', fixture };
    } catch (error) {
      if (evidenceWritten) throw new FixtureBlocked(
        `fixture transaction or verification interrupted for ${fixture.eventId} ${fixture.reference}; preserve evidence and inspect read-only`,
      );
      throw error;
    }
  });
}

export function fixtureFailureMessage(error: unknown) {
  return error instanceof FixtureBlocked ? error.message
    : 'fixture target, transaction, or private evidence check failed; inspect read-only before retrying';
}
