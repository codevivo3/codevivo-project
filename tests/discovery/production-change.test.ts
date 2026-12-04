import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { before } from 'node:test';
import {
  executePreparedProductionChange, parsePinnedProductionBootstrap, parseProductionChange,
  productionChangeFailure, productionSnapshotFingerprint, productionUnrelatedFingerprint,
  verifyProductionBootstrapCandidate, verifyProductionMigrationState,
} from '../../scripts/discovery-production-change-core';
import {
  loadProductionMigrations, PRODUCTION_MIGRATION_ROLE, PRODUCTION_MIGRATION_SERVICE,
  PRODUCTION_OWNER_SERVICE, PRODUCTION_TARGET,
} from '../../scripts/discovery-production-preflight-core';
import {
  inspectProductionReadOnly, type ProductionInspectionClient,
} from '../../scripts/discovery-production-preflight-inspection';

const target = PRODUCTION_TARGET;
const bootstrap = { action: 'bootstrap' as const, bootstrapSource: '' };
let migrations: Awaited<ReturnType<typeof loadProductionMigrations>>;
before(async () => {
  bootstrap.bootstrapSource = await readFile('db/bootstrap/roles.sql', 'utf8');
  migrations = await loadProductionMigrations('db/migrations');
});
const roles = [PRODUCTION_MIGRATION_ROLE, 'codevivo_discovery_admin',
  'codevivo_discovery_runtime', 'codevivo_contact_runtime'];
const syntheticSecret = 'synthetic-only-password';
const ownerUrl = `postgresql://${target.role}:${syntheticSecret}@${target.host}/neondb`;

test('write actions require exact action-specific authorization and recovery evidence', () => {
  for (const [action, authorization] of [
    ['bootstrap', 'discovery-production-bootstrap'],
    ['migrate', 'discovery-production-migrate-0001-0005'],
    ['migrate-contact-0006', 'discovery-production-migrate-contact-0006'],
  ]) {
    assert.throws(() => parseProductionChange([action]), /action-specific Production authorization/);
    assert.throws(() => parseProductionChange([action], authorization), /Stage B.4 recovery approval/);
  }
  assert.throws(() => parseProductionChange(['verify-bootstrap'], 'discovery-production-bootstrap'), /authorization/);
  assert.throws(() => parseProductionChange(['constructor'], 'x'), /authorization/);
  assert.equal(parseProductionChange(['verify-bootstrap'], 'discovery-production-verify-bootstrap-read-only'), 'verify-bootstrap');
  assert.equal(parseProductionChange(['verify-migrations'], 'discovery-production-verify-migrations-read-only'), 'verify-migrations');
  assert.throws(() => parseProductionChange(['migrate-contact-0006'],
    'discovery-production-migrate-0001-0005', '/synthetic'), /authorization/);
  assert.equal(parseProductionChange(['verify-contact-0006'],
    'discovery-production-verify-contact-0006-read-only'), 'verify-contact-0006');
});

test('the bootstrap pin preserves the repository SQL body and rejects any changed byte', () => {
  const sql = parsePinnedProductionBootstrap(bootstrap.bootstrapSource);
  assert.match(sql, /DO \$preflight\$/u);
  assert.match(sql, /DO \$verification\$/u);
  assert.doesNotMatch(sql, /^\\set|^BEGIN;|^COMMIT;/mu);
  assert.throws(() => parsePinnedProductionBootstrap(bootstrap.bootstrapSource + ' '), /checksum/);
});

function metadata(input: RequestInfo | URL, wrongTarget: boolean, missingOwner: boolean) {
  const path = new URL(String(input)).pathname;
  if (path.endsWith('/databases')) return { databases: [{ name: target.database, branch_id: target.branch }] };
  if (path.endsWith('/roles')) return { roles: [{ name: missingOwner ? 'other' : target.role, branch_id: target.branch }] };
  if (path.endsWith(target.branch)) {
    return { branch: { id: wrongTarget ? 'br-winter-block-bagymuuk' : target.branch,
      name: target.name, project_id: target.project, expires_at: null } };
  }
  if (path.endsWith(target.endpoint)) {
    return { endpoint: { id: target.endpoint, host: target.host, branch_id: target.branch,
      project_id: target.project, region_id: target.region, type: 'read_write' } };
  }
  return { project: { id: target.project, region_id: target.region, pg_version: 18 } };
}

function roleRow(name: string, extra = {}) {
  return {
    name, login: true, inherit: true, superuser: false, create_db: false, create_role: name === target.role,
    replication: false, bypass_rls: false, memberships: [], database_grants: ['CONNECT'], ...extra,
  };
}

function schemaRow(name: string, runtime: string, wrongAcl = false) {
  return {
    name, kind: 'schema', owner: PRODUCTION_MIGRATION_ROLE,
    public_grants: wrongAcl ? ['USAGE'] : [], other_grants: 0,
    effective_grants: {
      [roles[0]]: ['CREATE', 'USAGE'], [roles[1]]: ['USAGE'],
      [roles[2]]: runtime === roles[2] ? ['USAGE'] : [],
      [roles[3]]: runtime === roles[3] ? ['USAGE'] : [],
    },
  };
}

type FakeOptions = {
  state?: 'clean' | 'partial' | 'bootstrapped' | 'ledger';
  role?: string;
  metadataMismatch?: boolean;
  metadataRoleMismatch?: boolean;
  wrongUrlRole?: boolean;
  wrongDriverHost?: boolean;
  lockUnavailable?: boolean;
  wrongAcl?: boolean;
  failSql?: boolean;
  failCommit?: boolean;
  failRollback?: boolean;
  failSecondMigration?: boolean;
};

function fake(options: FakeOptions = {}) {
  const calls: string[] = [];
  let state = options.state ?? 'clean';
  let migrationOneApplied = false;
  let mode = 'on';
  const role = options.role ?? target.role;
  const client: ProductionInspectionClient & { host: string } = {
    host: options.wrongDriverHost ? target.pooledHost : target.host,
    async connect() { calls.push('connect'); },
    async query<T>(sql: string) {
      calls.push(sql);
      let rows: unknown[] = [];
      if (sql.endsWith('READ WRITE')) mode = 'off';
      if (sql.endsWith('READ ONLY')) mode = 'on';
      if (sql.includes(' AS isolation')) rows = [{
        database: 'neondb', role, login: role, read_only: mode, isolation: 'repeatable read', version: 180_007,
      }];
      if (sql.includes('pg_try_advisory_lock')) rows = [{ locked: !options.lockUnavailable }];
      if (sql.includes('database_grants')) {
        const application = state === 'clean' ? [] : state === 'partial' ? [roles[0]] : roles;
        rows = [roleRow(target.role), ...application.map((name) => roleRow(name))];
      }
      if (sql.includes('namespaces AS') && ['bootstrapped', 'ledger'].includes(state)) {
        rows = [schemaRow('discovery', roles[2], options.wrongAcl), schemaRow('contact', roles[3])];
        if (state === 'ledger') rows.push({
          kind: 'relation', name: 'discovery.schema_migrations', owner: roles[0],
          relation_kind: 'r', row_security: false, public_grants: [], other_grants: 0,
          enabled_triggers: [], effective_grants: { [role]: ['SELECT'] },
        });
        if (migrationOneApplied) {
          rows.push(...[
            ['invitations', ['invitations_updated_at', 'invitations_revocation_final']],
            ['sessions', []],
            ['project_briefs', ['project_briefs_updated_at', 'project_briefs_submission_immutable']],
            ['notification_outbox', ['notification_outbox_updated_at']],
          ].map(([name, triggers]) => ({
            kind: 'relation', name: `discovery.${name}`, owner: roles[0], relation_kind: 'r',
            row_security: false, public_grants: [], other_grants: 0, enabled_triggers: triggers,
            effective_grants: { [role]: ['SELECT'] },
          })));
          rows.push(...['set_updated_at', 'prevent_revoked_invitation_update', 'prevent_submitted_brief_update']
            .map((name) => ({
              kind: 'function', name: `discovery.${name}()`, owner: roles[0], security_definer: false,
              function_settings: 0, public_grants: [], other_grants: 0, effective_grants: {},
            })));
        }
      }
      if (sql.includes('AS column_type') && state === 'ledger') {
        rows = [['version', 'text'], ['checksum', 'text'], ['applied_at', 'timestamptz']]
          .map(([column, column_type]) => ({
            relation: 'discovery.schema_migrations', column, column_type, public_grants: [], other_grants: 0,
          }));
        if (migrationOneApplied) rows.push({
          relation: 'discovery.project_briefs', column: 'state', column_type: 'varchar',
          public_grants: [], other_grants: 0, effective_grants: {},
        });
      }
      if (sql.includes('AS count FROM pg_namespace')) rows = [{ count: 0 }];
      if (sql.includes('SELECT version, checksum, applied_at') && state === 'ledger') rows = [{
        version: migrations[0].file, checksum: migrations[0].checksum, applied_at: new Date('2026-01-01T00:00:00Z'),
      }];
      if (sql.includes('DO $roles$')) {
        if (options.failSql) throw new Error(ownerUrl);
        state = 'bootstrapped';
      }
      if (options.failSecondMigration && sql === migrations[0].sql) {
        migrationOneApplied = true;
        state = 'ledger';
      }
      if (migrationOneApplied && sql.includes('SELECT count(*)::text')) {
        rows = [{ total: '0', submitted: sql.includes('AS submitted') ? '0' : undefined }];
      }
      if (options.failSecondMigration && sql === migrations[1].sql) throw new Error(ownerUrl);
      if (sql === 'COMMIT' && options.failCommit) throw new Error(ownerUrl);
      if (sql === 'ROLLBACK' && options.failRollback) throw new Error(ownerUrl);
      return { rows: rows as T[] };
    },
    async end() { calls.push('end'); },
  };
  return {
    calls, client,
    dependencies: {
      readSecret(service: string) {
        if (service !== PRODUCTION_OWNER_SERVICE && service !== PRODUCTION_MIGRATION_SERVICE) return 'synthetic-api-key';
        const expected = service === PRODUCTION_OWNER_SERVICE ? target.role : PRODUCTION_MIGRATION_ROLE;
        return ownerUrl.replace(target.role, options.wrongUrlRole ? 'wrong_role' : expected);
      },
      fetcher: (input: RequestInfo | URL) => Promise.resolve(Response.json(metadata(
        input, options.metadataMismatch === true, options.metadataRoleMismatch === true,
      ))),
      client() { return client; },
      async beforeFirstWrite() { calls.push('verified recovery evidence'); },
    },
  };
}

async function candidate(options: FakeOptions = {}) {
  const snapshot = await inspectProductionReadOnly(fake(options).client);
  return {
    snapshot, snapshotSha256: productionSnapshotFingerprint(snapshot),
    unrelatedSha256: productionUnrelatedFingerprint(snapshot),
  };
}

test('wrong credential, Neon metadata or driver hostname stops before SQL', async () => {
  const baseline = await candidate();
  for (const [options, expected] of [
    [{ wrongUrlRole: true }, /unsafe Production owner/],
    [{ metadataMismatch: true }, /Neon branch identity/],
    [{ metadataRoleMismatch: true }, /role inventory differs/],
    [{ wrongDriverHost: true }, /driver hostname mismatch/],
  ] as const) {
    const { dependencies, calls } = fake(options);
    await assert.rejects(executePreparedProductionChange(bootstrap, baseline, dependencies), expected);
    assert.equal(calls.includes('connect'), false);
  }
  const { calls, dependencies } = fake({ wrongUrlRole: true });
  await assert.rejects(executePreparedProductionChange({ action: 'migrate', migrations }, baseline, dependencies), /unsafe Production migration/);
  assert.equal(calls.length, 0);
});

test('bootstrap checks the locked baseline and privileges before committing the pinned SQL', async () => {
  const baseline = await candidate();
  verifyProductionBootstrapCandidate(baseline.snapshot);
  const { calls, dependencies } = fake();
  const result = await executePreparedProductionChange(bootstrap, baseline, dependencies);
  assert.deepEqual(result.acknowledged, ['bootstrap']);
  assert.notEqual(result.snapshotSha256, baseline.snapshotSha256);
  const lock = calls.findIndex((sql) => sql.includes('pg_try_advisory_lock'));
  const sql = calls.findIndex((statement) => statement.includes('DO $roles$'));
  const commit = calls.indexOf('COMMIT');
  assert.ok(lock > 0 && lock < sql && sql < commit);
  assert.ok(calls.indexOf('verified recovery evidence') > lock
    && calls.indexOf('verified recovery evidence') < sql);
  assert.ok(calls.slice(sql + 1, commit).some((statement) => statement.includes('namespaces AS')));
});

test('partial bootstrap, baseline mismatch, lock contention and unexpected migrations block writes', async () => {
  const baseline = await candidate();
  for (const [options, expected] of [
    [{ state: 'partial' }, /owner privileges mismatch/],
    [{ state: 'bootstrapped' }, /pre-bootstrap state/],
    [{ lockUnavailable: true }, /lock unavailable/],
  ] as const) {
    const matchingBaseline = options.state ? await candidate(options) : baseline;
    const { calls, dependencies } = fake(options);
    await assert.rejects(executePreparedProductionChange(bootstrap, matchingBaseline, dependencies), expected);
    assert.equal(calls.some((sql) => sql.includes('DO $roles$')), false);
  }
  const drift = fake({ state: 'partial' });
  await assert.rejects(executePreparedProductionChange(bootstrap, baseline, drift.dependencies), /baseline fingerprint mismatch/);
  const unexpected = fake({ state: 'ledger', role: PRODUCTION_MIGRATION_ROLE });
  await assert.rejects(executePreparedProductionChange({ action: 'migrate', migrations },
    baseline, unexpected.dependencies), /ledger|baseline/);
  assert.equal(unexpected.calls.includes('COMMIT'), false);
});

test('migrations require the pinned file bytes before reaching the target', async () => {
  const baseline = await candidate();
  const { calls, dependencies } = fake();
  await assert.rejects(executePreparedProductionChange({
    action: 'migrate', migrations: migrations.map((migration, index) =>
      index === 1 ? { ...migration, sql: migration.sql + '\n' } : migration),
  }, baseline, dependencies), /checksum/);
  assert.deepEqual(calls, []);
});

test('a later migration failure preserves acknowledged progress and stops the remaining plan', async () => {
  const baseline = await candidate({ state: 'bootstrapped' });
  const { calls, dependencies } = fake({ state: 'bootstrapped', role: PRODUCTION_MIGRATION_ROLE, failSecondMigration: true });
  await assert.rejects(executePreparedProductionChange({ action: 'migrate', migrations }, baseline, dependencies),
    (error) => {
      const output = productionChangeFailure(error);
      assert.match(output, /failed at 0002/);
      assert.match(output, /prior acknowledged: 0001/);
      assert.doesNotMatch(output, /postgresql|synthetic-only-password/);
      return true;
    });
  const firstBegin = calls.findIndex((sql) => sql.endsWith('READ WRITE'));
  const ledger = calls.findIndex((sql) => sql.includes('CREATE TABLE IF NOT EXISTS discovery.schema_migrations'));
  assert.ok(firstBegin >= 0 && ledger > firstBegin && ledger < calls.indexOf(migrations[0].sql));
  assert.equal(calls.filter((sql) => sql === 'COMMIT').length, 1);
  assert.equal(calls.includes(migrations[2].sql), false);
  assert.deepEqual(calls.slice(-2), ['ROLLBACK', 'end']);
});

test('post-bootstrap privilege drift is rejected and rolled back before commit', async () => {
  const baseline = await candidate();
  const { calls, dependencies } = fake({ wrongAcl: true });
  await assert.rejects(executePreparedProductionChange(bootstrap, baseline, dependencies), /role attributes, memberships or database ACL drift/);
  assert.equal(calls.includes('COMMIT'), false);
  assert.deepEqual(calls.slice(-2), ['ROLLBACK', 'end']);
  const verified = await candidate({ state: 'bootstrapped' });
  assert.doesNotThrow(() => verifyProductionMigrationState(verified.snapshot, 0));
  assert.throws(() => verifyProductionMigrationState(verified.snapshot, 5), /unexpected migration history/);
});

test('unrelated fingerprint still detects real memberships and database ACL changes', async () => {
  const { snapshot } = await candidate();
  const before = {
    ...snapshot,
    objects: [{
      oid: '1', kind: 'database', name: 'neondb', owner: 'neondb_owner', owner_oid: '2',
      public_grants: ['CONNECT'], other_grants: 0, effective_grants: { neondb_owner: ['CONNECT', 'CREATE'] },
      relation_kind: null, row_security: null, inheritance: false, security_definer: null,
      pinned_search_path: false, function_settings: null, enabled_triggers: null,
    }],
  };
  const fingerprint = productionUnrelatedFingerprint(before);
  const database = before.objects[0];
  assert.notEqual(productionUnrelatedFingerprint({
    ...before, objects: [{ ...database, public_grants: [] }],
  }), fingerprint);
  assert.notEqual(productionUnrelatedFingerprint({
    ...before, objects: [{ ...database, owner: 'other-role' }],
  }), fingerprint);
  assert.notEqual(productionUnrelatedFingerprint({
    ...before,
    roleEvidence: before.roleEvidence.map(role => ({
      ...role, memberships: [{ role: 'other-role', inherit: true, setRole: true, directAdmin: false }],
    })),
  }), fingerprint);
});

test('a failed signed-evidence recheck while holding the migration lock prevents the first write', async () => {
  const baseline = await candidate();
  const { calls, dependencies } = fake();
  await assert.rejects(executePreparedProductionChange(bootstrap, baseline, {
    ...dependencies,
    async beforeFirstWrite() {
      assert.ok(calls.some((sql) => sql.includes('pg_try_advisory_lock')));
      throw new Error('test-only unverified evidence');
    },
  }), /current commit not attempted/);
  assert.equal(calls.some((sql) => sql.includes('DO $roles$')), false);
  assert.deepEqual(calls.slice(-2), ['ROLLBACK', 'end']);
});

test('SQL, rollback and lost-commit failures are distinct, sanitized and never retried', async () => {
  const baseline = await candidate();
  for (const [options, expected, commits] of [
    [{ failSql: true }, /current commit not attempted/, 0],
    [{ failSql: true, failRollback: true }, /rollback outcome uncertain/, 0],
    [{ failCommit: true }, /commit outcome uncertain/, 1],
  ] as const) {
    const { calls, dependencies } = fake(options);
    await assert.rejects(executePreparedProductionChange(bootstrap, baseline, dependencies), (error) => {
      const result = productionChangeFailure(error);
      assert.match(result, expected);
      assert.doesNotMatch(result, /postgresql|synthetic-only-password/);
      return true;
    });
    assert.equal(calls.filter((sql) => sql === 'COMMIT').length, commits);
    assert.equal(calls.filter((sql) => sql.includes('DO $roles$')).length, 1);
    assert.deepEqual(calls.slice(-2), ['ROLLBACK', 'end']);
  }
});
