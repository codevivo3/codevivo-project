import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const rolesSql = await readFile('db/bootstrap/roles.sql', 'utf8');
const foundationSql = await readFile(
  'db/migrations/0001_project_discovery_foundation.sql',
  'utf8',
);
const contactFoundationSql = await readFile(
  'db/migrations/0002_contact_database_foundation.sql',
  'utf8',
);
const discoveryPersistenceSql = await readFile(
  'db/migrations/0003_discovery_persistence_foundation.sql',
  'utf8',
);
const discoverySubmissionSql = await readFile(
  'db/migrations/0004_discovery_final_submission.sql',
  'utf8',
);
const discoverySuppressionSql = await readFile(
  'db/migrations/0005_discovery_notification_suppression.sql',
  'utf8',
);

test('database bootstrap defines the approved isolated roles', () => {
  for (const role of ['runtime', 'admin', 'migration']) {
    assert.match(rolesSql, new RegExp(`codevivo_discovery_${role}`, 'u'));
  }
  assert.match(rolesSql, /codevivo_contact_runtime/u);
  assert.match(
    rolesSql,
    /CREATE SCHEMA IF NOT EXISTS contact\s+AUTHORIZATION codevivo_discovery_migration/iu,
  );

  assert.doesNotMatch(rolesSql, /PASSWORD\s+['"]/iu);
});

test('foundation migration contains only additive schema operations', () => {
  assert.doesNotMatch(foundationSql, /\b(?:DROP|TRUNCATE)\b/iu);

  for (const table of [
    'invitations',
    'sessions',
    'project_briefs',
    'notification_outbox',
  ]) {
    assert.match(
      foundationSql,
      new RegExp(`CREATE TABLE discovery\\.${table}`, 'u'),
    );
  }
});

test('runtime role is not granted schema creation or invitation insertion', () => {
  assert.doesNotMatch(
    foundationSql,
    /GRANT\s+(?:ALL|CREATE)[\s\S]*?TO\s+codevivo_discovery_runtime/iu,
  );
  assert.doesNotMatch(
    foundationSql,
    /GRANT\s+INSERT\s+ON\s+discovery\.invitations[\s\S]*?codevivo_discovery_runtime/iu,
  );
});

test('contact foundation is additive and isolated from Discovery tables', () => {
  assert.doesNotMatch(contactFoundationSql, /\b(?:DROP|TRUNCATE)\b/iu);
  assert.doesNotMatch(
    contactFoundationSql,
    /\b(?:ALTER|DELETE|INSERT|UPDATE)\b[\s\S]*?discovery\./iu,
  );

  for (const table of [
    'contacts',
    'inquiries',
    'notification_outbox',
    'privacy_notice_versions',
  ]) {
    assert.match(
      contactFoundationSql,
      new RegExp(`CREATE TABLE contact\\.${table}`, 'u'),
    );
  }

  assert.doesNotMatch(contactFoundationSql, /inquiry_discovery_links/iu);
  assert.doesNotMatch(contactFoundationSql, /project_categor|marketing_consent/iu);
});

test('contact runtime grants remain least privilege', () => {
  const runtimeGrants = [
    ...contactFoundationSql.matchAll(/\bGRANT[\s\S]*?;/giu),
  ]
    .map(([statement]) => statement)
    .filter((statement) => statement.includes('codevivo_contact_runtime'));

  assert.ok(runtimeGrants.length > 0);
  for (const grant of runtimeGrants) {
    assert.doesNotMatch(grant, /\b(?:ALL|CREATE|DELETE)\b/iu);
    assert.doesNotMatch(grant, /UPDATE[\s\S]*?ON\s+contact\.inquiries/iu);
  }
  assert.match(
    contactFoundationSql,
    /GRANT\s+SELECT, INSERT\s+ON\s+contact\.inquiries\s+TO\s+codevivo_contact_runtime/iu,
  );
  assert.match(
    contactFoundationSql,
    /GRANT\s+SELECT\s+ON\s+contact\.privacy_notice_versions\s+TO\s+codevivo_contact_runtime/iu,
  );
});

test('contact inquiry integrity and notification events are constrained', () => {
  assert.match(contactFoundationSql, /idempotency_key uuid NOT NULL UNIQUE/iu);
  assert.match(
    contactFoundationSql,
    /octet_length\(payload_hash\) = 32/iu,
  );
  assert.match(
    contactFoundationSql,
    /event_type IN \('internal_alert', 'visitor_acknowledgement'\)/iu,
  );
  assert.match(
    contactFoundationSql,
    /UNIQUE \(inquiry_id, event_type\)/iu,
  );
  assert.match(contactFoundationSql, /contact inquiries are immutable/iu);
  assert.match(
    contactFoundationSql,
    /sent contact notification events are immutable/iu,
  );
});

test('Discovery persistence migration is additive and preserves role isolation', () => {
  assert.doesNotMatch(
    discoveryPersistenceSql,
    /\b(?:DROP|TRUNCATE)\b|\bDELETE\s+FROM\b/iu,
  );
  assert.match(
    discoveryPersistenceSql,
    /ADD COLUMN current_step smallint NOT NULL DEFAULT 1/iu,
  );
  assert.match(discoveryPersistenceSql, /highest_step_reached >= current_step/iu);
  assert.match(discoveryPersistenceSql, /octet_length\(last_mutation_hash\) = 32/iu);
  assert.match(
    discoveryPersistenceSql,
    /CREATE TABLE discovery\.invitation_inquiry_links/iu,
  );
  assert.match(
    discoveryPersistenceSql,
    /REFERENCES contact\.inquiries \(id\)[\s\S]*?ON DELETE RESTRICT/iu,
  );
  assert.doesNotMatch(
    discoveryPersistenceSql,
    /GRANT[^;]*?ON\s+contact\.[^;]*?TO\s+codevivo_discovery_runtime/iu,
  );
  assert.doesNotMatch(
    discoveryPersistenceSql,
    /GRANT[^;]*?invitation_inquiry_links[^;]*?TO\s+codevivo_discovery_runtime/iu,
  );
  assert.match(
    discoveryPersistenceSql,
    /REVOKE UPDATE \(state, submission_reference, submitted_at\)[\s\S]*?codevivo_discovery_runtime/iu,
  );
});

test('final submission migration uses one secured atomic permission boundary', () => {
  assert.doesNotMatch(
    discoverySubmissionSql,
    /\b(?:DROP|TRUNCATE)\b|\bDELETE\s+FROM\b/iu,
  );
  assert.match(discoverySubmissionSql, /SECURITY DEFINER/iu);
  assert.match(discoverySubmissionSql, /SET search_path = pg_catalog/iu);
  assert.match(
    discoverySubmissionSql,
    /ALTER FUNCTION discovery\.submit_project_brief[\s\S]*?OWNER TO codevivo_discovery_migration/iu,
  );
  assert.match(
    discoverySubmissionSql,
    /REVOKE ALL ON FUNCTION discovery\.submit_project_brief[\s\S]*?FROM PUBLIC/iu,
  );
  assert.match(
    discoverySubmissionSql,
    /GRANT EXECUTE ON FUNCTION discovery\.submit_project_brief[\s\S]*?TO codevivo_discovery_runtime/iu,
  );
  assert.match(discoverySubmissionSql, /FOR UPDATE OF invitations/iu);
  assert.match(discoverySubmissionSql, /FOR UPDATE OF briefs/iu);
  assert.match(discoverySubmissionSql, /sessions\.invalidated_at IS NULL/iu);
  assert.match(discoverySubmissionSql, /invitations\.revoked_at IS NULL/iu);
  assert.match(discoverySubmissionSql, /sessions\.token_generation = invitations\.token_generation/iu);
  assert.match(discoverySubmissionSql, /INSERT INTO discovery\.notification_outbox/iu);
  assert.match(
    discoverySubmissionSql,
    /REVOKE INSERT ON discovery\.notification_outbox[\s\S]*?FROM codevivo_discovery_runtime/iu,
  );
  assert.match(
    discoverySubmissionSql,
    /CREATE FUNCTION discovery\.claim_notification_events[\s\S]*?FOR UPDATE SKIP LOCKED/iu,
  );
  assert.match(
    discoverySubmissionSql,
    /CREATE FUNCTION discovery\.mark_notification_delivered/iu,
  );
  assert.match(
    discoverySubmissionSql,
    /CREATE FUNCTION discovery\.mark_notification_failed/iu,
  );
  assert.match(
    discoverySubmissionSql,
    /REVOKE UPDATE \([\s\S]*?delivery_status[\s\S]*?FROM codevivo_discovery_runtime/iu,
  );
  assert.match(
    discoverySubmissionSql,
    /GRANT EXECUTE ON FUNCTION discovery\.claim_notification_events[\s\S]*?TO codevivo_discovery_runtime/iu,
  );
  const notificationDeliveryFunctions = discoverySubmissionSql.slice(
    discoverySubmissionSql.indexOf(
      'CREATE FUNCTION discovery.claim_notification_events',
    ),
  );
  assert.doesNotMatch(
    notificationDeliveryFunctions,
    /UPDATE\s+discovery\.project_briefs/iu,
  );
  assert.match(
    discoverySubmissionSql,
    /delivery_status = 'sent' AND provider_message_id IS NOT NULL/iu,
  );
  assert.doesNotMatch(
    discoverySubmissionSql,
    /GRANT UPDATE[\s\S]*?submission_reference[\s\S]*?codevivo_discovery_runtime/iu,
  );
});

test('notification suppression migration uses an admin-only atomic boundary', () => {
  assert.match(discoverySuppressionSql, /delivery_status IN \('pending', 'processing', 'sent', 'failed', 'suppressed'\)/u);
  assert.match(discoverySuppressionSql, /CREATE FUNCTION discovery\.suppress_notification_event/u);
  assert.match(discoverySuppressionSql, /SECURITY DEFINER/u);
  assert.match(discoverySuppressionSql, /SET search_path = pg_catalog/u);
  assert.match(discoverySuppressionSql, /FOR UPDATE OF outbox/u);
  assert.match(discoverySuppressionSql, /attempt_count <> 0/u);
  assert.match(discoverySuppressionSql, /provider_message_id IS NOT NULL/u);
  assert.match(discoverySuppressionSql, /session_user::text/u);
  assert.match(discoverySuppressionSql, /session_user <> 'codevivo_discovery_admin'/u);
  assert.match(discoverySuppressionSql, /REVOKE ALL ON FUNCTION discovery\.suppress_notification_event\(text, text\)[\s\S]*?FROM PUBLIC/u);
  assert.match(discoverySuppressionSql, /FROM codevivo_discovery_runtime/u);
  assert.match(discoverySuppressionSql, /TO codevivo_discovery_admin/u);
});
