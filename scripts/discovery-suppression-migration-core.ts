import {
  lifetime,
  prepareConcurrencyPreflight,
  preparePermanentSuppressionPreflight,
  preparePermanentSuppressionVerification,
  SUPPRESSION_REFERENCES,
  prepareSuppressionPreflight,
  readSuppressionEvidence,
  verifySuppressionBaseline,
  verifySuppressionHistory,
  verifySuppressionSession,
  type SuppressionClient,
  type SuppressionDependencies,
} from './discovery-suppression-preflight-core';

export const SUPPRESSION_MIGRATION_AUTHORIZATION = 'discovery-v1-suppression-test-apply-0005';
export const CONCURRENCY_MIGRATION_AUTHORIZATION = 'discovery-v1-concurrency-test-apply-0005';
export const PERMANENT_SUPPRESSION_PREFLIGHT_AUTHORIZATION = 'discovery-validation-0005-read-only-preflight';
export const PERMANENT_SUPPRESSION_MIGRATION_AUTHORIZATION = 'discovery-validation-apply-0005';
export const PERMANENT_SUPPRESSION_VERIFY_AUTHORIZATION = 'discovery-validation-0005-read-only-verify';
const BASELINE = { invitations: 12, briefs: 5, submitted: 2, outbox: 2, pending: 2 };

export function exactBaseline(baseline: Record<string, number>, isolated = false) {
  if (!Object.entries({ ...BASELINE, pending: isolated ? 0 : BASELINE.pending })
    .every(([key, count]) => baseline[key] === count)) {
    throw new Error('inherited baseline changed');
  }
}

export async function inheritedFingerprint(client: SuppressionClient, includeSuppression: boolean | 'isolate' = false) {
  const outboxRecord = includeSuppression === 'isolate'
    ? "to_jsonb(row) - ARRAY['delivery_status', 'updated_at', 'suppressed_at', 'suppression_reason', 'suppressed_by_role']"
    : includeSuppression
    ? 'to_jsonb(row)'
    : "to_jsonb(row) - ARRAY['suppressed_at', 'suppression_reason', 'suppressed_by_role']";
  const { rows } = await client.query(`
    SELECT encode(sha256(convert_to(jsonb_build_array(
      (SELECT jsonb_agg(to_jsonb(row) ORDER BY row.id) FROM discovery.invitations AS row),
      (SELECT jsonb_agg(to_jsonb(row) ORDER BY row.id) FROM discovery.project_briefs AS row),
      (SELECT jsonb_agg(${outboxRecord} ORDER BY row.id) FROM discovery.notification_outbox AS row)
    )::text, 'UTF8')), 'hex') AS fingerprint
  `);
  const value = rows[0]?.fingerprint;
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new Error('inherited fingerprint unavailable');
  }
  return value;
}

export async function verifyPermissions(client: SuppressionClient) {
  const { rows } = await client.query(`
    WITH fn AS (
      SELECT * FROM pg_catalog.pg_proc
      WHERE oid = to_regprocedure('discovery.suppress_notification_event(text,text)')
    ), outbox AS (
      SELECT 'discovery.notification_outbox'::regclass AS oid
    )
    SELECT
      (SELECT count(*) = 1 FROM fn
        WHERE prosecdef AND pg_get_userbyid(proowner) = 'codevivo_discovery_migration'
          AND proconfig = ARRAY['search_path=pg_catalog']
          AND NOT EXISTS (
            SELECT 1 FROM aclexplode(coalesce(proacl, acldefault('f', proowner))) AS acl
            WHERE acl.privilege_type = 'EXECUTE'
              AND (acl.grantee NOT IN (proowner, 'codevivo_discovery_admin'::regrole)
                OR (acl.grantee <> proowner AND acl.is_grantable))
          )
          AND has_function_privilege('codevivo_discovery_admin', oid, 'EXECUTE')
          AND NOT has_function_privilege('codevivo_discovery_runtime', oid, 'EXECUTE')
          AND NOT has_function_privilege('codevivo_contact_runtime', oid, 'EXECUTE')
      ) AS function_ok,
      (SELECT bool_and(
        has_table_privilege('codevivo_discovery_admin', oid, 'SELECT')
        AND NOT has_table_privilege('codevivo_discovery_admin', oid, 'DELETE')
        AND NOT has_table_privilege('codevivo_discovery_admin', oid, 'INSERT')
        AND NOT has_any_column_privilege('codevivo_discovery_admin', oid, 'UPDATE')
        AND NOT has_table_privilege('codevivo_discovery_runtime', oid, 'INSERT')
        AND NOT has_table_privilege('codevivo_discovery_runtime', oid, 'DELETE')
        AND NOT has_any_column_privilege('codevivo_discovery_runtime', oid, 'UPDATE')
      ) FROM outbox) AS permissions_ok,
      (SELECT count(*) = 2 FROM pg_catalog.pg_constraint, outbox
        WHERE conrelid = outbox.oid AND contype = 'c' AND convalidated
          AND ((conname = 'notification_status_valid'
                AND pg_get_constraintdef(pg_constraint.oid) LIKE '%suppressed%')
            OR (conname = 'notification_suppression_state_valid'
                AND pg_get_constraintdef(pg_constraint.oid) LIKE '%suppression_reason%'
                AND pg_get_constraintdef(pg_constraint.oid) LIKE '%suppressed_by_role%'
                AND pg_get_constraintdef(pg_constraint.oid) LIKE '%suppressed_at%'))
      ) AS constraints_ok,
      (SELECT count(*) = 3 FROM pg_catalog.pg_attribute, outbox
        WHERE attrelid = outbox.oid AND attnum > 0 AND NOT attisdropped AND NOT attnotnull
          AND ((attname = 'suppressed_at' AND atttypid = 'timestamptz'::regtype)
            OR (attname IN ('suppression_reason', 'suppressed_by_role')
                AND atttypid = 'text'::regtype))
      ) AS columns_ok,
      (SELECT count(*) = 3 FROM unnest(ARRAY[
        'discovery.claim_notification_events(integer,timestamptz,integer)',
        'discovery.mark_notification_delivered(uuid,integer,text)',
        'discovery.mark_notification_failed(uuid,integer,text,timestamptz)'
      ]) AS worker(signature)
      WHERE has_function_privilege('codevivo_discovery_runtime',
        to_regprocedure(worker.signature), 'EXECUTE')) AS worker_ok
  `);
  if (rows.length !== 1 || ![
    'function_ok', 'permissions_ok', 'constraints_ok', 'columns_ok', 'worker_ok',
  ].every((key) => rows[0][key] === true)) {
    throw new Error('post-migration catalog mismatch');
  }
}

export async function runSuppressionMigration(
  argv: string[], authorization: string | undefined, dependencies: SuppressionDependencies,
) {
  return runPinnedMigration(argv, authorization, dependencies, 'suppression');
}

export async function runConcurrencyMigration(
  argv: string[], authorization: string | undefined, dependencies: SuppressionDependencies,
) {
  return runPinnedMigration(argv, authorization, dependencies, 'concurrency');
}

export async function runPermanentSuppressionPreflight(
  argv: string[], authorization: string | undefined, dependencies: SuppressionDependencies,
) {
  if (argv.length !== 1 || argv[0] !== 'preflight'
    || authorization !== PERMANENT_SUPPRESSION_PREFLIGHT_AUTHORIZATION) {
    throw new Error('Suppression preflight: explicit permanent-validation read-only authorization required');
  }
  const { baseline, expiresAt, file, checksum } = await preparePermanentSuppressionPreflight(dependencies);
  exactBaseline(baseline);
  return { baseline, expiresAt, file, checksum, state: 'pending', mode: 'read-only' };
}

export async function runPermanentSuppressionMigration(
  argv: string[], authorization: string | undefined, dependencies: SuppressionDependencies,
) {
  return runPinnedMigration(argv, authorization, dependencies, 'permanent');
}

export async function runPermanentSuppressionVerification(
  argv: string[], authorization: string | undefined, dependencies: SuppressionDependencies,
) {
  if (argv.length !== 1 || argv[0] !== 'verify-suppressed'
    || authorization !== PERMANENT_SUPPRESSION_VERIFY_AUTHORIZATION) {
    throw new Error('Suppression verification: explicit permanent-validation read-only authorization required');
  }
  const { baseline, expiresAt, file, checksum, inherited } =
    await preparePermanentSuppressionVerification(dependencies);
  exactBaseline(baseline, true);
  const timestamps = ['2026-12-01T17:06:01.824Z', '2026-12-01T17:07:10.403Z'];
  const events = SUPPRESSION_REFERENCES.map((reference, index) => {
    const row = inherited.find((entry) => entry.reference === reference);
    if (row?.suppressed_at !== timestamps[index]
      || row.suppressed_by_role !== 'codevivo_discovery_admin') {
      throw new Error('Suppression verification: timestamp or administrator mismatch');
    }
    return {
      reference, suppressedAt: timestamps[index], suppressedByRole: 'codevivo_discovery_admin',
      reasonPresent: true, reasonMentionsTesting: row.test_reason === true,
      briefAnswersPresent: row.brief_answers_present === true,
    };
  });
  return { baseline, expiresAt, file, checksum, events, state: 'suppressed', mode: 'read-only' };
}

async function runPinnedMigration(
  argv: string[], authorization: string | undefined, dependencies: SuppressionDependencies,
  profile: 'suppression' | 'concurrency' | 'permanent',
) {
  const expected = {
    suppression: SUPPRESSION_MIGRATION_AUTHORIZATION,
    concurrency: CONCURRENCY_MIGRATION_AUTHORIZATION,
    permanent: PERMANENT_SUPPRESSION_MIGRATION_AUTHORIZATION,
  };
  if (argv.length !== 1 || argv[0] !== 'apply-0005' || authorization !== expected[profile]) {
    throw new Error('Suppression migration: explicit target-specific migration authorization required');
  }
  const prepared = profile === 'permanent' ? await preparePermanentSuppressionPreflight(dependencies)
    : profile === 'concurrency'
    ? await prepareConcurrencyPreflight(dependencies, 'pending')
    : await prepareSuppressionPreflight(dependencies);
  const { baseline, expiresAt, migration, file, checksum, sql, hashes } = prepared;
  const checkExpiration = () => {
    if (profile !== 'permanent') lifetime(expiresAt, (dependencies.now ?? Date.now)());
  };
  exactBaseline(baseline);
  let stage = 'migration connection';
  let transaction = false;
  let commitSent = false;
  let committed = false;
  let fingerprint: string | undefined;
  let client: SuppressionClient | undefined;
  async function verifyState(db: SuppressionClient, applied: boolean) {
    const evidence = await readSuppressionEvidence(db, applied);
    verifySuppressionHistory(evidence.migrations, hashes, applied);
    exactBaseline(verifySuppressionBaseline(evidence));
    if (fingerprint && await inheritedFingerprint(db) !== fingerprint) {
      throw new Error('inherited rows changed');
    }
    if (applied) await verifyPermissions(db);
  }
  try {
    checkExpiration();
    client = dependencies.client(migration);
    if (client.host !== migration.host) throw new Error('driver hostname mismatch');
    await client.connect();
    stage = 'locked migration prerequisites';
    await client.query('BEGIN READ WRITE');
    transaction = true;
    await verifySuppressionSession(client, migration, 'off');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '12s'");
    await client.query('SET LOCAL search_path = pg_catalog');
    // Same lock key as the repository migration runner. Refuse concurrent runs.
    const lock = await client.query('SELECT pg_try_advisory_xact_lock(824011001) AS locked');
    if (lock.rows[0]?.locked !== true) throw new Error('migration lock unavailable');
    await client.query('LOCK TABLE discovery.schema_migrations IN SHARE ROW EXCLUSIVE MODE');
    await client.query('LOCK TABLE discovery.notification_outbox IN ACCESS EXCLUSIVE MODE');
    await client.query('LOCK TABLE discovery.invitations, discovery.project_briefs IN SHARE MODE');
    await verifyState(client, false);
    fingerprint = await inheritedFingerprint(client);
    checkExpiration();
    stage = 'apply 0005 and record checksum';
    await client.query(sql);
    await client.query(
      'INSERT INTO discovery.schema_migrations (version, checksum) VALUES ($1, $2)',
      [file, checksum],
    );
    stage = 'pre-commit catalog and inherited record verification';
    await verifyState(client, true);
    stage = 'commit';
    commitSent = true;
    await client.query('COMMIT');
    committed = true;
    transaction = false;

    stage = 'post-commit read-only verification';
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    transaction = true;
    await verifySuppressionSession(client, migration, 'on');
    await verifyState(client, true);
    await client.query('ROLLBACK');
    transaction = false;
    return { file, checksum, baseline, expiresAt, claimTestsAuthorized: false };
  } catch {
    let outcome = 'migration SQL not reached';
    if (committed) outcome = 'commit acknowledged; post-commit verification incomplete';
    else if (commitSent) outcome = 'commit sent; inspect migration history read-only before any retry';
    if (transaction && client) {
      try {
        await client.query('ROLLBACK');
        if (!commitSent) {
          outcome = 'transaction rolled back';
          if (fingerprint) {
            await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
            try {
              await verifySuppressionSession(client, migration, 'on');
              await verifyState(client, false);
              outcome = 'rollback verified';
            } finally {
              await client.query('ROLLBACK');
            }
          }
        }
      } catch {
        outcome = 'database state unverified; inspect read-only before any retry';
      }
    }
    throw new Error(`Suppression migration failed at ${stage} (${outcome})`);
  } finally {
    if (client) {
      try {
        await client.end();
      } catch {
        throw new Error('Suppression migration: connection cleanup failed; inspect history read-only');
      }
    }
  }
}
