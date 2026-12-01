import type { Resend } from 'resend';
import {
  createResendDiscoveryNotificationSender,
} from '../src/lib/discovery/notification-email-core';
import { DiscoveryNotificationDeliveryError } from '../src/lib/discovery/notification-outbox-core';
import { withConcurrencyRunLock } from './discovery-suppression-concurrency-core';
import {
  PERMANENT_SUPPRESSION_TARGET, SUPPRESSION_REFERENCES,
  preparePermanentSuppressionVerification, verifySuppressionSession,
  type SuppressionClient, type SuppressionConnection, type SuppressionDependencies,
} from './discovery-suppression-preflight-core';

type Row = Record<string, unknown>;
type Manifest = { eventId: string; reference: string };
type Send = Resend['emails']['send'];
type ProviderSend = (
  payload: Parameters<Send>[0], options: NonNullable<Parameters<Send>[1]>, signal: AbortSignal,
) => ReturnType<Send>;
type Receipt = {
  status: 'reserved' | 'provider-accepted' | 'provider-rejected' | 'acceptance-uncertain' | 'sent';
  providerMessageId?: string;
};
type Dependencies = {
  database: SuppressionDependencies;
  send: ProviderSend;
  withReceipt<T>(manifest: Manifest, operation: (record: (receipt: Receipt) => Promise<void>) => Promise<T>): Promise<T>;
  reportAcceptance(manifest: Manifest, providerMessageId: string): void;
};
type Environment = Record<string, string | undefined>;

export const ONE_SHOT_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const ONE_SHOT_REFERENCE = /^CV-[0-9]{4}-[A-F0-9]{12}$/u;
const UUID = ONE_SHOT_UUID;
const REFERENCE = ONE_SHOT_REFERENCE;
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u;
const TIMEOUT_MS = 10_000;
export const SYNTHETIC_CLIENT_NAME = 'CodeVivo synthetic delivery fixture';
export const SYNTHETIC_CLIENT_EMAIL = 'discovery-one-shot@example.test';

class OneShotBlocked extends Error {}

function requireCheck(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new OneShotBlocked(detail);
}

function manifestFor(args: string[]): Manifest {
  const [, eventId, reference] = args;
  requireCheck(args.length === 3 && UUID.test(eventId) && REFERENCE.test(reference)
    && !SUPPRESSION_REFERENCES.includes(reference), 'invalid fixture identifiers');
  return { eventId, reference };
}

function recipientFrom(env: Environment): string {
  const recipient = env.DISCOVERY_NOTIFICATION_TO;
  requireCheck(recipient && recipient.length <= 254 && EMAIL.test(recipient)
    && recipient === env.DISCOVERY_ONE_SHOT_APPROVED_TO, 'one exact approved recipient required');
  requireCheck(env.DISCOVERY_ONE_SHOT_RESEND_API_KEY && /^re_[A-Za-z0-9_-]+$/u.test(env.DISCOVERY_ONE_SHOT_RESEND_API_KEY)
    && env.RESEND_BASE_URL === undefined, 'validation provider configuration unavailable');
  return recipient;
}

function checkFixture(row: Row, manifest: Manifest) {
  requireCheck(row.event_id === manifest.eventId && row.submission_reference === manifest.reference
    && row.event_type === 'project_brief_submitted' && typeof row.brief_id === 'string'
    && UUID.test(row.brief_id) && typeof row.invitation_id === 'string' && UUID.test(row.invitation_id)
    && row.client_name === SYNTHETIC_CLIENT_NAME
    && row.client_email === SYNTHETIC_CLIENT_EMAIL
    && row.idempotency_key === `discovery.project_brief_submitted:${row.brief_id}`
    && (row.locale === 'en' || row.locale === 'it') && row.submitted_at instanceof Date
    && Number.isFinite(row.submitted_at.getTime()), 'fixture identity mismatch');
}

export const ONE_SHOT_QUEUE_SQL = `
  SELECT o.id AS event_id, o.brief_id, o.event_type, o.delivery_status, o.attempt_count,
    o.last_attempt_at, o.next_attempt_at, o.delivered_at, o.last_error, o.provider_message_id,
    o.suppressed_at, o.suppressed_by_role, o.idempotency_key, b.submission_reference,
    b.submitted_at, b.locale, i.id AS invitation_id, i.client_name, i.client_email
  FROM discovery.notification_outbox o
  LEFT JOIN discovery.project_briefs b ON b.id = o.brief_id AND b.state = 'submitted'
  LEFT JOIN discovery.invitations i ON i.id = b.invitation_id
`;

export function verifyOneShotQueue(rows: Row[], manifest?: Manifest) {
  requireCheck(rows.length === (manifest ? 3 : 2), 'unexpected outbox row count');
  for (const reference of SUPPRESSION_REFERENCES) {
    requireCheck(rows.filter((row) => row.submission_reference === reference
      && row.event_type === 'project_brief_submitted' && row.delivery_status === 'suppressed'
      && row.suppressed_at != null && row.suppressed_by_role === 'codevivo_discovery_admin'
      && row.attempt_count === 0 && row.last_attempt_at === null && row.next_attempt_at === null
      && row.delivered_at === null && row.provider_message_id === null && row.last_error === null).length === 1,
    'historical suppression mismatch');
  }
  if (manifest) {
    const row = rows.find((event) => event.event_id === manifest.eventId);
    requireCheck(row, 'approved event missing');
    checkFixture(row, manifest);
    return row;
  }
}

async function transaction<T>(
  dependencies: SuppressionDependencies, target: SuppressionConnection, readOnly: boolean,
  operation: (db: SuppressionClient) => Promise<T>,
): Promise<T> {
  requireCheck(target.database === PERMANENT_SUPPRESSION_TARGET.database
    && target.host === PERMANENT_SUPPRESSION_TARGET.pooled
    && target.user === 'codevivo_discovery_runtime', 'runtime target mismatch');
  const db = dependencies.client(target);
  requireCheck(db.host === target.host, 'driver host mismatch');
  let active = false;
  try {
    await db.connect();
    await db.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
      : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ WRITE');
    active = true;
    await verifySuppressionSession(db, target, readOnly ? 'on' : 'off');
    await db.query("SET LOCAL lock_timeout = '4s'");
    await db.query("SET LOCAL statement_timeout = '10s'");
    const result = await operation(db);
    await db.query(readOnly ? 'ROLLBACK' : 'COMMIT');
    active = false;
    return result;
  } finally {
    try {
      if (active) await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  }
}

async function claim(db: SuppressionClient, manifest: Manifest) {
  const mode = await db.query("SELECT current_setting('transaction_isolation') AS isolation");
  requireCheck(mode.rows[0]?.isolation === 'repeatable read', 'claim snapshot unavailable');
  const row = verifyOneShotQueue((await db.query(ONE_SHOT_QUEUE_SQL)).rows, manifest);
  requireCheck(row && row.delivery_status === 'pending' && row.attempt_count === 0
    && row.next_attempt_at === null && row.last_attempt_at === null && row.delivered_at === null
    && row.provider_message_id === null && row.last_error === null && row.suppressed_at === null,
  'fixture has already been attempted or is ineligible');
  // The exhaustion UPDATE and the claim both see the guarded snapshot.
  const result = await db.query(`
    SELECT * FROM discovery.claim_notification_events(1, statement_timestamp() - interval '10 minutes', 5)
  `);
  const event = result.rows[0];
  requireCheck(result.rows.length === 1 && event?.event_id === manifest.eventId
    && event.submission_reference === manifest.reference && event.brief_id === row.brief_id
    && event.event_type === row.event_type && event.idempotency_key === row.idempotency_key
    && event.client_email === row.client_email && event.client_name === row.client_name
    && event.locale === row.locale && event.submitted_at instanceof Date
    && event.submitted_at.getTime() === (row.submitted_at as Date).getTime() && event.attempt_count === 1,
  'claim result did not match the authorized fixture');
  return {
    eventId: manifest.eventId, submissionReference: manifest.reference,
    attemptCount: 1, briefId: String(event.brief_id), eventType: 'project_brief_submitted' as const,
    idempotencyKey: String(event.idempotency_key), clientName: SYNTHETIC_CLIENT_NAME,
    clientEmail: String(event.client_email), locale: event.locale as 'en' | 'it', submittedAt: event.submitted_at,
  };
}

export async function executeNotificationOneShot(args: string[], env: Environment, deps: Dependencies) {
  const mode = args[0];
  const manifest = mode === 'verify-config' ? undefined : manifestFor(args);
  const required = mode === 'verify-config' && args.length === 1 ? 'discovery-validation-verify-one-shot-config'
    : mode === 'verify-delivery' ? 'discovery-validation-verify-one-shot-delivery'
      : mode === 'send' && manifest ? `discovery-validation-send-one:${manifest.eventId}:${manifest.reference}` : null;
  requireCheck(required && env.DISCOVERY_ONE_SHOT_ALLOW === required, 'explicit validation stage authorization required');
  const recipient = mode === 'verify-delivery' ? undefined : recipientFrom(env);
  if (mode !== 'verify-delivery') {
    requireCheck(env.DISCOVERY_OUTBOX_WORKER_ENABLED === 'false', 'worker must be explicitly disabled');
  }
  if (mode === 'send') {
    requireCheck(env.DISCOVERY_ONE_SHOT_EXCLUSIVE === 'confirmed-no-worker-scheduler-or-writers',
    'exclusive validation window must be confirmed');
  }

  const { runtime, migration, baseline } =
    await preparePermanentSuppressionVerification(deps.database, Boolean(manifest));
  requireCheck(baseline.invitations === (manifest ? 13 : 12)
    && baseline.briefs === (manifest ? 6 : 5) && baseline.submitted === (manifest ? 3 : 2),
  'unexpected validation baseline');
  if (mode === 'verify-config') {
    await transaction(deps.database, runtime, true, async (db) => verifyOneShotQueue((await db.query(ONE_SHOT_QUEUE_SQL)).rows));
    return { status: 'config-verified', providerConfiguration: 'local-only' };
  }
  if (mode === 'verify-delivery') {
    return transaction(deps.database, runtime, true, async (db) => {
      const row = verifyOneShotQueue((await db.query(ONE_SHOT_QUEUE_SQL)).rows, manifest);
      requireCheck(row && typeof row.delivery_status === 'string'
        && ['pending', 'processing', 'sent', 'failed'].includes(row.delivery_status)
        && (row.delivery_status === 'pending' ? row.attempt_count === 0 : row.attempt_count === 1),
        'unexpected fixture state');
      const messageId = row.provider_message_id;
      const sent = row.delivery_status === 'sent';
      requireCheck(sent ? typeof messageId === 'string' && UUID.test(messageId)
        && row.attempt_count === 1 && row.delivered_at != null : messageId === null,
      'unexpected provider evidence');
      return {
        status: 'delivery-verified', eventId: manifest!.eventId,
        deliveryStatus: row.delivery_status, attemptCount: row.attempt_count,
        ...(sent ? { providerMessageId: messageId } : {}),
      };
    });
  }

  requireCheck(manifest && recipient && migration.host === PERMANENT_SUPPRESSION_TARGET.direct
    && migration.user === 'codevivo_discovery_migration'
    && migration.database === PERMANENT_SUPPRESSION_TARGET.database, 'pinned migration identity required for advisory lock');
  return withConcurrencyRunLock(deps.database.client(migration), migration, () =>
    deps.withReceipt(manifest, async (record) => {
      await record({ status: 'reserved' });
      const event = await transaction(deps.database, runtime, false, (db) => claim(db, manifest));
      let definitiveRejection = false;
      const sender = createResendDiscoveryNotificationSender(async (payload, options) => {
        const signal = AbortSignal.timeout(TIMEOUT_MS);
        const result = await deps.send(payload, options ?? {}, signal);
        // Conflicts can indicate an earlier accepted request. Server errors and
        // timeouts also leave acceptance uncertain.
        definitiveRejection = [400, 401, 403, 404, 422, 429].includes(result.error?.statusCode ?? 0);
        return result;
      }, recipient);
      let messageId: string;
      try {
        ({ providerMessageId: messageId } = await sender.send(event));
        if (!UUID.test(messageId)) throw new Error('invalid provider evidence');
      } catch (error) {
        if (!(definitiveRejection && error instanceof DiscoveryNotificationDeliveryError)) {
          await record({ status: 'acceptance-uncertain' }).catch(() => undefined);
          return { status: 'acceptance-uncertain', reconciliationRequired: true };
        }
        await record({ status: 'provider-rejected' }).catch(() => undefined);
        const finalized = await transaction(deps.database, runtime, false, async (db) => {
          const { rows } = await db.query(
            'SELECT discovery.mark_notification_failed($1::uuid, 1, $2::text, NULL) AS updated',
            [manifest.eventId, error.category],
          );
          return rows[0]?.updated === true;
        }).catch(() => false);
        return { status: 'provider-rejected', finalized, reconciliationRequired: !finalized };
      }

      // Emit only validated IDs. Keep this evidence available even if disk or
      // finalization fails after the provider has accepted the message.
      try { deps.reportAcceptance(manifest, messageId); } catch { /* The receipt is another evidence channel. */ }
      const receiptSaved = await record({ status: 'provider-accepted', providerMessageId: messageId })
        .then(() => true, () => false);
      const finalized = await transaction(deps.database, runtime, false, async (db) => {
        const { rows } = await db.query(
          'SELECT discovery.mark_notification_delivered($1::uuid, 1, $2::text) AS updated', [manifest.eventId, messageId],
        );
        return rows[0]?.updated === true;
      }).catch(() => false);
      if (!finalized) return {
        status: 'provider-accepted-finalization-unconfirmed', providerMessageId: messageId,
        receiptSaved, reconciliationRequired: true,
      };
      await record({ status: 'sent', providerMessageId: messageId }).catch(() => undefined);
      return { status: 'sent', providerMessageId: messageId, receiptSaved };
    }));
}

export function oneShotFailureMessage(error: unknown): string {
  return error instanceof OneShotBlocked ? error.message
    : 'guard, database, or evidence storage failed; verify state read-only before any further action';
}
