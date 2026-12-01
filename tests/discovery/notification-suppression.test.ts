import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import {
  notificationSuppressionConfirmation,
  suppressDiscoveryNotification,
  validateNotificationSuppressionReason,
} from '../../scripts/discovery-admin-notification';

const suppressionSql = readFileSync(
  'db/migrations/0005_discovery_notification_suppression.sql',
  'utf8',
);
const deliverySql = readFileSync(
  'db/migrations/0004_discovery_final_submission.sql',
  'utf8',
);
const reference = 'CV-2026-A1B2C3D4E5F6';

test('suppression CLI requires a bounded reason and exact typed confirmation', () => {
  assert.equal(validateNotificationSuppressionReason('  acceptance test  '), 'acceptance test');
  for (const reason of ['', '   ', 'x'.repeat(501)]) {
    assert.throws(
      () => validateNotificationSuppressionReason(reason),
      /between 1 and 500/u,
    );
  }
  assert.equal(
    notificationSuppressionConfirmation('validation', reference),
    `SUPPRESS ${reference}`,
  );
  assert.equal(
    notificationSuppressionConfirmation('production', reference.toLowerCase()),
    `PRODUCTION SUPPRESS ${reference}`,
  );
});

test('suppression CLI calls only the secured operation and accepts explicit outcomes', async () => {
  const queries: string[] = [];
  const values: unknown[][] = [];
  const makeSql = (outcome: 'already_suppressed' | 'suppressed') => (
    async (strings: TemplateStringsArray, ...parameters: unknown[]) => {
      queries.push(strings.join('?'));
      values.push(parameters);
      return [{
        outcome,
        submission_reference: reference,
        suppressed_at: '2026-11-30T12:00:00.000Z',
        suppressed_by_role: 'codevivo_discovery_admin',
      }];
    }
  ) as unknown as NeonQueryFunction<false, false>;

  for (const outcome of ['suppressed', 'already_suppressed'] as const) {
    const result = await suppressDiscoveryNotification(
      makeSql(outcome),
      reference.toLowerCase(),
      ' Acceptance fixture ',
    );
    assert.equal(result.outcome, outcome);
    assert.equal(result.submissionReference, reference);
  }

  assert.equal(queries.length, 2);
  for (const query of queries) {
    assert.match(query, /discovery\.suppress_notification_event/iu);
    assert.doesNotMatch(query, /\b(?:UPDATE|DELETE|INSERT)\b/iu);
  }
  assert.deepEqual(values[0], [reference, 'Acceptance fixture']);
});

test('suppression CLI rejects malformed database outcomes', async () => {
  for (const rows of [
    [],
    [{ outcome: 'unexpected' }],
    [
      {
        outcome: 'suppressed',
        submission_reference: reference,
        suppressed_at: '2026-11-30T12:00:00.000Z',
        suppressed_by_role: 'codevivo_discovery_admin',
      },
      {
        outcome: 'suppressed',
        submission_reference: reference,
        suppressed_at: '2026-11-30T12:00:00.000Z',
        suppressed_by_role: 'codevivo_discovery_admin',
      },
    ],
  ]) {
    const sql = (async () => rows) as unknown as NeonQueryFunction<false, false>;
    await assert.rejects(
      suppressDiscoveryNotification(sql, reference, 'test fixture'),
      /invalid result/u,
    );
  }
});

test('migration adds an auditable suppressed state without altering briefs', () => {
  assert.match(
    suppressionSql,
    /delivery_status IN \('pending', 'processing', 'sent', 'failed', 'suppressed'\)/u,
  );
  for (const column of ['suppressed_at', 'suppression_reason', 'suppressed_by_role']) {
    assert.match(suppressionSql, new RegExp(`ADD COLUMN ${column}`, 'u'));
  }
  assert.match(suppressionSql, /length\(btrim\(suppression_reason\)\) BETWEEN 1 AND 500/u);
  assert.match(suppressionSql, /suppressed_by_role IS NOT NULL/u);
  assert.match(suppressionSql, /suppressed_by_role = 'codevivo_discovery_admin'/u);
  assert.match(suppressionSql, /delivery_status = 'suppressed'[\s\S]*?attempt_count = 0/u);
  assert.match(suppressionSql, /delivery_status <> 'suppressed'[\s\S]*?suppressed_at IS NULL/u);
  assert.doesNotMatch(suppressionSql, /UPDATE\s+discovery\.project_briefs/iu);
  assert.doesNotMatch(suppressionSql, /DELETE\s+FROM\s+discovery\.project_briefs/iu);
});

test('secured function locks one exact eligible event and preserves suppression metadata', () => {
  assert.match(suppressionSql, /CREATE FUNCTION discovery\.suppress_notification_event\(\s*p_submission_reference text,\s*p_reason text\s*\)/u);
  assert.match(suppressionSql, /SECURITY DEFINER\s+SET search_path = pg_catalog/u);
  assert.match(suppressionSql, /session_user <> 'codevivo_discovery_admin'[\s\S]*?insufficient_privilege/u);
  assert.match(suppressionSql, /briefs\.submission_reference = p_submission_reference/u);
  assert.match(suppressionSql, /outbox\.event_type = 'project_brief_submitted'/u);
  assert.match(suppressionSql, /FOR UPDATE OF outbox/u);
  assert.match(suppressionSql, /v_event_count <> 1/u);
  assert.match(suppressionSql, /v_event_count = 0[\s\S]*?notification event not found/u);
  assert.match(suppressionSql, /v_event_count <> 1[\s\S]*?ambiguous notification event/u);
  assert.match(suppressionSql, /delivery_status = 'already_suppressed'|already_suppressed/u);
  assert.match(suppressionSql, /v_candidate\.delivery_status = 'suppressed'[\s\S]*?RETURN QUERY/u);
  assert.match(suppressionSql, /v_candidate\.delivery_status <> 'pending'/u);
  assert.match(suppressionSql, /v_candidate\.attempt_count <> 0/u);
  for (const evidence of [
    'next_attempt_at',
    'last_attempt_at',
    'delivered_at',
    'last_error',
    'provider_message_id',
  ]) {
    assert.match(suppressionSql, new RegExp(`v_candidate\\.${evidence} IS NOT NULL`, 'u'));
  }
  assert.match(suppressionSql, /suppressed_at = statement_timestamp\(\)/u);
  assert.match(suppressionSql, /suppressed_by_role = session_user::text/u);
  assert.match(suppressionSql, /ALTER FUNCTION discovery\.suppress_notification_event\(text, text\)[\s\S]*?OWNER TO codevivo_discovery_migration/u);
  assert.match(suppressionSql, /REVOKE ALL ON FUNCTION discovery\.suppress_notification_event\(text, text\)[\s\S]*?FROM PUBLIC/u);
  assert.match(suppressionSql, /FROM codevivo_discovery_runtime/u);
  assert.match(suppressionSql, /GRANT EXECUTE ON FUNCTION discovery\.suppress_notification_event\(text, text\)[\s\S]*?TO codevivo_discovery_admin/u);
});

test('worker eligibility and fencing never include suppressed events', () => {
  const claimFunction = deliverySql.slice(
    deliverySql.indexOf('CREATE FUNCTION discovery.claim_notification_events'),
    deliverySql.indexOf('CREATE FUNCTION discovery.mark_notification_delivered'),
  );
  assert.match(claimFunction, /delivery_status = 'pending'/u);
  assert.match(claimFunction, /delivery_status = 'failed'/u);
  assert.match(claimFunction, /delivery_status = 'processing'/u);
  assert.doesNotMatch(claimFunction, /delivery_status = 'suppressed'/u);
  for (const functionName of ['mark_notification_delivered', 'mark_notification_failed']) {
    const start = deliverySql.indexOf(`CREATE FUNCTION discovery.${functionName}`);
    const body = deliverySql.slice(start, deliverySql.indexOf('$function$;', start) + 11);
    assert.match(body, /outbox\.delivery_status = 'processing'/u);
    assert.doesNotMatch(body, /delivery_status = 'suppressed'/u);
  }
});

test('administration loses direct outbox mutation privileges', () => {
  assert.match(suppressionSql, /REVOKE DELETE ON discovery\.notification_outbox[\s\S]*?FROM codevivo_discovery_admin/u);
  assert.match(suppressionSql, /REVOKE UPDATE \([\s\S]*?delivery_status[\s\S]*?\) ON discovery\.notification_outbox FROM codevivo_discovery_admin/u);
  assert.doesNotMatch(suppressionSql, /GRANT (?:UPDATE|DELETE)[\s\S]*?notification_outbox[\s\S]*?codevivo_discovery_admin/iu);
});
