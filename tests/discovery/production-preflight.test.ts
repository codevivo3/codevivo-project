import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessProductionMigrationHistory,
  productionPreflightFailure,
  PRODUCTION_MIGRATIONS,
  PRODUCTION_OWNER_SERVICE,
  PRODUCTION_PREFLIGHT_ALLOW,
  PRODUCTION_TARGET,
  runProductionReadOnlyPreflight,
  validateProductionOwnerUrl,
  verifyProductionMetadata,
} from '../../scripts/discovery-production-preflight-core';
import {
  inspectProductionReadOnly,
  type ProductionInspectionClient,
} from '../../scripts/discovery-production-preflight-inspection';

const target = PRODUCTION_TARGET;
const syntheticPassword = 'synthetic-only-password';
const ownerUrl = `postgresql://${target.role}:${syntheticPassword}@${target.host}/neondb?sslmode=require`;
const metadata = {
  project: { id: target.project, region_id: target.region, pg_version: 18 },
  branch: { id: target.branch, name: target.name, project_id: target.project, expires_at: null },
  endpoint: {
    id: target.endpoint, project_id: target.project, branch_id: target.branch,
    host: target.host, region_id: target.region, type: 'read_write',
  },
  databases: [{ name: target.database, branch_id: target.branch }],
};

test('only the direct, pinned owner URL is accepted; connection options cannot redirect it', () => {
  const validated = validateProductionOwnerUrl(ownerUrl + '&channel_binding=require');
  assert.equal(validated.host, target.host);
  assert.equal(validated.database, target.database);
  assert.equal(validateProductionOwnerUrl(ownerUrl.replace(syntheticPassword, 'encoded%40password')).password, 'encoded@password');
  const wrongHosts = [
    target.pooledHost,
    'ep-late-sea-bas88ozp.c-8.eu-central-1.aws.neon.tech',
    'ep-old-unit-ba99z2ut.c-8.eu-central-1.aws.neon.tech',
    target.host + '.example.invalid',
  ];
  for (const host of wrongHosts) {
    assert.throws(() => validateProductionOwnerUrl(ownerUrl.replace(target.host, host)), /unsafe Production owner/);
  }
  for (const invalid of [
    '', 'not a URL', ownerUrl.replace(target.role, 'other_role'), ownerUrl.replace('neondb?', 'otherdb?'),
    ownerUrl.replace(target.host, target.host + ':6543'), ownerUrl + '&host=another.invalid',
    ownerUrl + '&options=unsafe', ownerUrl.replace('sslmode=require', 'sslmode=disable'),
    ownerUrl + '&sslmode=disable', ownerUrl.replace(':' + syntheticPassword, ''),
    ownerUrl.replace(syntheticPassword, '%XX'),
  ]) {
    assert.throws(() => validateProductionOwnerUrl(invalid), /unsafe Production owner/);
  }
});

test('Neon project, branch, endpoint and database identity must all match', () => {
  assert.doesNotThrow(() => verifyProductionMetadata(metadata));
  for (const project of [
    { ...metadata.project, id: 'wrong-project' }, { ...metadata.project, region_id: 'other-region' },
    { ...metadata.project, pg_version: 17 },
  ]) assert.throws(() => verifyProductionMetadata({ ...metadata, project }), /project, region or PostgreSQL/);
  for (const branch of [
    { ...metadata.branch, id: 'br-winter-block-bagymuuk', name: 'discovery-validation' },
    { ...metadata.branch, id: 'br-square-math-bahpb3m8', name: 'disposable' },
    { ...metadata.branch, expires_at: '2099-01-01T00:00:00Z' },
  ]) assert.throws(() => verifyProductionMetadata({ ...metadata, branch }), /branch identity or permanence/);
  for (const endpoint of [
    { ...metadata.endpoint, id: 'other-endpoint' }, { ...metadata.endpoint, host: target.pooledHost },
    { ...metadata.endpoint, branch_id: 'other-branch' }, { ...metadata.endpoint, type: 'read_only' },
  ]) assert.throws(() => verifyProductionMetadata({ ...metadata, endpoint }), /endpoint identity/);
  assert.throws(() => verifyProductionMetadata({ ...metadata, databases: [{ name: 'otherdb' }] }), /database identity/);
});

const invocation = {
  args: ['preflight'], authorization: PRODUCTION_PREFLIGHT_ALLOW, migrationsDirectory: 'db/migrations',
};

test('the offline command gate and credential checks prevent API and SQL access', async () => {
  const unreachable = () => { throw new Error('unexpected side effect'); };
  const deps = { readSecret: unreachable, fetcher: unreachable, inspect: unreachable };
  for (const input of [
    { ...invocation, authorization: undefined },
    { ...invocation, authorization: 'discovery-validation-read-only-preflight' },
    { ...invocation, args: ['apply'] },
  ]) await assert.rejects(runProductionReadOnlyPreflight(input, deps), /authorization/);
  await assert.rejects(runProductionReadOnlyPreflight(invocation, deps), /owner credential/);
  await assert.rejects(runProductionReadOnlyPreflight({ ...invocation, migrationsDirectory: 'tests' }, deps), /local migration inventory/);
  await assert.rejects(runProductionReadOnlyPreflight(invocation, {
    ...deps, readSecret: (service) => service === PRODUCTION_OWNER_SERVICE ? ownerUrl : '',
  }), /API credential unavailable/);
});

test('the same validated owner config is used only after all four metadata GETs match', async () => {
  const calls: string[] = [];
  let inspected = 0;
  let wrongEndpoint = false;
  const deps = {
    readSecret(service: string) {
      return service === PRODUCTION_OWNER_SERVICE ? ownerUrl : 'synthetic-api-key';
    },
    fetcher(input: Parameters<typeof fetch>[0], options?: RequestInit) {
      assert.equal(options?.method, 'GET');
      assert.equal(options?.redirect, 'error');
      const path = new URL(String(input)).pathname;
      calls.push(path);
      let body: object;
      if (path.endsWith('/databases')) body = { databases: metadata.databases };
      else if (path.endsWith(target.branch)) body = { branch: metadata.branch };
      else if (path.endsWith(target.endpoint)) {
        body = { endpoint: { ...metadata.endpoint, id: wrongEndpoint ? 'wrong' : target.endpoint } };
      } else body = { project: metadata.project };
      return Promise.resolve(Response.json(body));
    },
    async inspect(owner: ReturnType<typeof validateProductionOwnerUrl>) {
      assert.equal(owner.host, target.host);
      assert.equal(owner.password, syntheticPassword);
      inspected += 1;
    },
  };
  await runProductionReadOnlyPreflight(invocation, deps);
  assert.equal(calls.length, 4);
  assert.equal(inspected, 1);
  wrongEndpoint = true;
  await assert.rejects(runProductionReadOnlyPreflight(invocation, deps), /endpoint identity/);
  assert.equal(inspected, 1);
  await assert.rejects(runProductionReadOnlyPreflight(invocation, {
    ...deps, fetcher: async () => Response.json(null),
  }), /metadata request or response invalid/);
  assert.equal(inspected, 1);
});

const approvedLedger = Object.entries(PRODUCTION_MIGRATIONS).map(([version, checksum]) =>
  ({ version, checksum, applied_at: new Date('2026-01-01T00:00:00Z') }));

test('missing, empty and exact-prefix ledgers show exact pending checksums', () => {
  const missing = assessProductionMigrationHistory(null);
  assert.equal(missing.ledgerPresent, false);
  assert.equal(missing.pending.length, 5);
  assert.equal(assessProductionMigrationHistory([]).ledgerPresent, true);
  const partial = assessProductionMigrationHistory(approvedLedger.slice(0, 3));
  assert.deepEqual(partial.pending, missing.pending.slice(3));
  assert.equal(partial.applied[0].appliedAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(assessProductionMigrationHistory(approvedLedger).pending, []);
});

test('unknown, skipped, duplicate or wrong-checksum history is rejected', () => {
  for (const ledger of [
    [{ ...approvedLedger[0], version: 'unknown.sql' }],
    approvedLedger.slice(1),
    [approvedLedger[0], approvedLedger[0]],
    [...approvedLedger, approvedLedger[4]],
  ]) assert.throws(() => assessProductionMigrationHistory(ledger), /not an exact prefix/);
  assert.throws(() => assessProductionMigrationHistory([{ ...approvedLedger[0], checksum: 'wrong' }]), /checksum mismatch/);
  assert.throws(() => assessProductionMigrationHistory([{ ...approvedLedger[0], applied_at: 'wrong' }]), /unreadable migration ledger/);
});

const correctIdentity = {
  database: 'neondb', role: 'neondb_owner', login: 'neondb_owner',
  read_only: 'on', isolation: 'repeatable read', version: 180_001,
};

function fakeClient(input: {
  identity?: typeof correctIdentity;
  objects?: Array<Record<string, unknown>>;
  columns?: Array<Record<string, unknown>>;
  ledger?: typeof approvedLedger;
  counts?: Record<string, { total: string; submitted?: string }>;
  failAfterIdentity?: boolean;
  cleanupError?: boolean;
} = {}) {
  const calls: string[] = [];
  const client: ProductionInspectionClient = {
    async connect() { calls.push('connect'); },
    async query<T>(sql: string) {
      calls.push(sql);
      let rows: unknown[] = [];
      if (sql.includes(' AS isolation')) rows = [input.identity ?? correctIdentity];
      if (sql.includes('WITH inspected') && input.failAfterIdentity) throw new Error(ownerUrl);
      if (sql.includes('namespaces AS')) rows = input.objects ?? [];
      if (sql.includes('AS column_type')) rows = input.columns ?? [];
      if (sql.includes('AS count FROM pg_namespace')) rows = [{ count: 0 }];
      if (sql.includes('SELECT version, checksum, applied_at')) rows = input.ledger ?? [];
      if (sql.includes('SELECT count(*)::text')) {
        const table = sql.split('FROM ONLY ')[1];
        if (input.counts?.[table]) rows = [input.counts[table]];
      }
      if (sql === 'ROLLBACK' && input.cleanupError) throw new Error(ownerUrl);
      return { rows: rows as T[] };
    },
    async end() { calls.push('end'); },
  };
  return { calls, client };
}

test('absent schemas, roles, ledger and tables produce bootstrap assessment without querying rows', async () => {
  const { calls, client } = fakeClient();
  const report = await inspectProductionReadOnly(client);
  assert.equal(report.assessment.bootstrap, 'bootstrap-candidate');
  assert.equal(report.assessment.missingRoles.length, 4);
  assert.deepEqual(report.assessment.missingSchemas, ['discovery', 'contact']);
  assert.equal(report.migrations.ledgerPresent, false);
  assert.equal(report.counts.every(({ status }) => status === 'absent'), true);
  assert.equal(calls.some((sql) => sql.includes('FROM ONLY')), false);
  assert.equal(calls[1], 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  assert.match(calls[2], /transaction_timeout/);
  assert.deepEqual(calls.slice(-2), ['ROLLBACK', 'end']);
  assert.equal(calls.some((sql) => /^\s*(INSERT|UPDATE|DELETE|CREATE|GRANT|COMMIT)/i.test(sql)), false);
});

test('role inventory excludes only implicit pg_database_owner membership and still checks database ownership and privileges', async () => {
  const { calls, client } = fakeClient();
  await inspectProductionReadOnly(client);
  const rolesQuery = calls.find((sql) => sql.includes('AS memberships')) ?? '';
  assert.match(rolesQuery, /pg_has_role\(r\.oid, g\.oid, 'MEMBER'\)/u);
  assert.match(rolesQuery, /g\.rolname <> 'pg_database_owner' OR EXISTS \(\s*SELECT 1 FROM pg_auth_members m WHERE m\.roleid = g\.oid OR m\.member = g\.oid/u);
  const objectsQuery = calls.find((sql) => sql.includes('namespaces AS')) ?? '';
  assert.match(objectsQuery, /d\.datdba AS owner/u);
  assert.match(objectsQuery, /has_database_privilege\(i\.oid, o\.oid, privilege\)/u);
});

test('wrong connected database, role, major or transaction state stops before catalog inspection', async () => {
  for (const identity of [
    { ...correctIdentity, database: 'otherdb' }, { ...correctIdentity, login: 'different' },
    { ...correctIdentity, role: 'different' }, { ...correctIdentity, version: 170_001 },
    { ...correctIdentity, read_only: 'off' },
  ]) {
    const { calls, client } = fakeClient({ identity });
    await assert.rejects(inspectProductionReadOnly(client), /connected database, role, version or transaction mode mismatch/);
    assert.deepEqual(calls.slice(-2), ['ROLLBACK', 'end']);
    assert.equal(calls.length, 6);
  }
});

test('a same-name non-table ledger is rejected without querying or reading it', async () => {
  const { calls, client } = fakeClient({
    objects: [{ name: 'discovery.schema_migrations', relation_kind: 'v' }],
  });
  await assert.rejects(inspectProductionReadOnly(client), /unreadable migration ledger/);
  assert.equal(calls.some((sql) => sql.includes('FROM ONLY discovery.schema_migrations')), false);
});

test('existing rows without migration history are counted and flagged for review', async () => {
  const { client } = fakeClient({
    objects: [
      { kind: 'schema', name: 'discovery', owner: 'codevivo_discovery_migration',
        public_grants: [], other_grants: 0, effective_grants: { neondb_owner: ['USAGE'] } },
      { kind: 'relation', name: 'discovery.project_briefs', owner: 'codevivo_discovery_migration',
        relation_kind: 'r', row_security: false, public_grants: [], other_grants: 0,
        effective_grants: { neondb_owner: ['SELECT'] },
        enabled_triggers: ['project_briefs_updated_at', 'project_briefs_submission_immutable'] },
    ],
    columns: [{ relation: 'discovery.project_briefs', column: 'state', column_type: 'varchar',
      public_grants: [], other_grants: 0 }],
    counts: { 'discovery.project_briefs': { total: '12', submitted: '2' } },
  });
  const report = await inspectProductionReadOnly(client);
  assert.equal(report.assessment.bootstrap, 'review-drift-first');
  assert.deepEqual(report.assessment.ordinaryDrift, ['discovery.project_briefs']);
  assert.deepEqual(report.counts.find(({ table }) => table === 'discovery.project_briefs'), {
    table: 'discovery.project_briefs', status: 'counted', total: '12', submitted: '2',
  });
});

test('an ordinary readable ledger is inspected in the read-only transaction', async () => {
  const { calls, client } = fakeClient({
    objects: [
      { kind: 'schema', name: 'discovery', owner: 'codevivo_discovery_migration',
        public_grants: [], other_grants: 0, effective_grants: { neondb_owner: ['USAGE'] } },
      { kind: 'relation', name: 'discovery.schema_migrations', owner: 'codevivo_discovery_migration',
        relation_kind: 'r', row_security: false, public_grants: [], other_grants: 0,
        effective_grants: { neondb_owner: ['SELECT'] }, enabled_triggers: [] },
    ],
    columns: [['version', 'text'], ['checksum', 'text'], ['applied_at', 'timestamptz']]
      .map(([column, column_type]) => ({
        relation: 'discovery.schema_migrations', column, column_type, public_grants: [], other_grants: 0,
      })),
    ledger: approvedLedger.slice(0, 1),
  });
  const report = await inspectProductionReadOnly(client);
  assert.equal(report.migrations.ledgerPresent, true);
  assert.equal(report.migrations.applied[0].checksum, approvedLedger[0].checksum);
  assert.equal(report.migrations.pending.length, 4);
  assert.equal(report.assessment.bootstrap, 'review-drift-first');
  assert.ok(calls.some((sql) => sql.includes('FROM ONLY discovery.schema_migrations')));
});

test('failure rolls back, ends the connection even if rollback fails, and redacts transport details', async () => {
  const { calls, client } = fakeClient({ failAfterIdentity: true, cleanupError: true });
  await assert.rejects(inspectProductionReadOnly(client), (error) => {
    const diagnostic = productionPreflightFailure(error);
    assert.match(diagnostic, /^PRODUCTION_PREFLIGHT_BLOCKED /);
    assert.doesNotMatch(diagnostic, /postgresql|synthetic-only-password/);
    return true;
  });
  assert.deepEqual(calls.slice(-2), ['ROLLBACK', 'end']);
  assert.doesNotMatch(productionPreflightFailure(new Error(ownerUrl)), /postgresql|synthetic-only-password/);
});
