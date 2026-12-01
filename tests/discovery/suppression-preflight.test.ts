import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  CONCURRENCY_MIGRATION_AUTHORIZATION,
  PERMANENT_SUPPRESSION_MIGRATION_AUTHORIZATION,
  PERMANENT_SUPPRESSION_PREFLIGHT_AUTHORIZATION,
  PERMANENT_SUPPRESSION_VERIFY_AUTHORIZATION,
  runPermanentSuppressionMigration,
  runPermanentSuppressionPreflight,
  runPermanentSuppressionVerification,
  runSuppressionMigration,
  SUPPRESSION_MIGRATION_AUTHORIZATION,
} from '../../scripts/discovery-suppression-migration-core';
import {
  CONCURRENCY_TARGET,
  PERMANENT_SUPPRESSION_TARGET,
  SUPPRESSION_AUTHORIZATION,
  SUPPRESSION_TARGET,
  prepareConcurrencyPreflight,
  runSuppressionPreflight,
} from '../../scripts/discovery-suppression-preflight-core';
import {
  PERMANENT_VALIDATION_APPLIED_MIGRATIONS,
  PERMANENT_VALIDATION_PENDING_MIGRATION,
} from '../../scripts/discovery-permanent-validation-preflight-core';

const target = SUPPRESSION_TARGET;
const secret = 'synthetic-redaction-marker';
const now = Date.parse('2026-12-01T10:00:00Z');
const references = ['CV-2026-987BBC7F3465', 'CV-2026-10E9DC03CC72'];

async function fixture(target = SUPPRESSION_TARGET as typeof SUPPRESSION_TARGET | typeof CONCURRENCY_TARGET | typeof PERMANENT_SUPPRESSION_TARGET) {
  const project = { id: String(target.project), region_id: String(target.region) };
  const branch = {
    id: String(target.branch), name: String(target.name), parent_id: String(target.parent),
    expires_at: target === PERMANENT_SUPPRESSION_TARGET ? null : '2026-12-01T15:00:00Z' as string | null | undefined,
  };
  const parent = { id: target.parent, name: target === PERMANENT_SUPPRESSION_TARGET ? 'production' : 'discovery-validation' };
  const endpoint = {
    id: String(target.endpoint), branch_id: String(target.branch), host: target.direct,
    region_id: target.region, type: 'read_write',
  };
  const migrations = await Promise.all([
    ...PERMANENT_VALIDATION_APPLIED_MIGRATIONS, PERMANENT_VALIDATION_PENDING_MIGRATION,
  ].map(async (version) => ({
    version: String(version),
    checksum: createHash('sha256').update(await readFile(`db/migrations/${version}`)).digest('hex'),
  })));
  const inherited = references.map((reference) => ({
    reference, intact: true, suppressed_at: '', suppressed_by_role: '', test_reason: false,
    brief_answers_present: false,
  }));
  const counts = { invitations: 3, briefs: 3, submitted: 2, outbox: 2, pending: 2 };
  const identity = { database: String(target.database), read_only: 'on', login: '', role: '' };
  const queries: string[] = [];
  const services: string[] = [];
  const requests: string[] = [];
  const hosts: string[] = [];
  const controls = { unavailable: false, credential: '', host: '', objects: true };
  const dependencies: Parameters<typeof runSuppressionPreflight>[2] = {
    readMigration: (file) => readFile(`db/migrations/${file}`),
    now: () => now,
    readSecret(service) {
      services.push(service);
      if (service.endsWith('neon-api-key')) return secret;
      const kind = service.split('.').at(-2);
      const host = kind === 'runtime' ? target.pooled : target.direct;
      return controls.credential ||
        `postgresql://codevivo_discovery_${kind}:${secret}@${host}/neondb?sslmode=require`;
    },
    fetch: async (url, init) => {
      assert.equal(init?.method, 'GET');
      assert.equal(init.redirect, 'error');
      requests.push(String(url));
      if (controls.unavailable) throw new Error(secret);
      const base = `https://console.neon.tech/api/v2/projects/${target.project}`;
      const responses = {
        [base]: { project },
        [`${base}/branches/${target.branch}`]: { branch },
        [`${base}/branches/${target.parent}`]: { branch: parent },
        [`${base}/endpoints/${target.endpoint}`]: { endpoint },
      };
      return Response.json(responses[String(url)]);
    },
    client: (connection) => ({
      host: controls.host || connection.host,
      async connect() { hosts.push(connection.host); },
      async end() { queries.push('closed'); },
      async query(sql, values) {
        queries.push(sql.trim());
        if (sql.includes('current_database')) {
          return { rows: [{
            ...identity, role: identity.role || connection.user,
            login: identity.login || connection.user,
          }] };
        }
        if (sql.includes('to_regnamespace')) return { rows: [{ ready: controls.objects }] };
        if (sql.includes('SELECT version')) return { rows: migrations };
        if (sql.includes('count(*)')) return { rows: [counts] };
        if (sql.includes('ANY($1::text[])')) {
          assert.deepEqual(values, [references, counts.pending === 0 ? 'suppressed' : 'pending']);
          return { rows: inherited };
        }
        assert.match(sql, /^(BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY|ROLLBACK)$/u);
        return { rows: [] };
      },
    }),
  };
  const run = () => runSuppressionPreflight(['preflight'], SUPPRESSION_AUTHORIZATION, dependencies);
  return {
    project, branch, parent, endpoint, migrations, inherited, counts, identity, services,
    queries, requests, hosts, controls, dependencies, run,
  };
}

test('concurrency preflight uses only the pinned second branch and its credentials', async () => {
  const f = await fixture(CONCURRENCY_TARGET);
  const result = await prepareConcurrencyPreflight(f.dependencies, 'pending');
  assert.equal(result.migration.host, 'ep-ancient-sun-bai79yp5.c-8.eu-central-1.aws.neon.tech');
  assert.equal(result.runtime.host, 'ep-ancient-sun-bai79yp5-pooler.c-8.eu-central-1.aws.neon.tech');
  assert.ok(f.requests.some((url) => url.endsWith('/branches/br-soft-unit-balupj6f')));
  assert.deepEqual(f.services.slice(1), ['migration', 'admin', 'runtime'].map(
    (role) => `codevivo.discovery.concurrency-test.${role}.database-url`,
  ));
  for (const id of ['br-soft-unit-bahupj6f', SUPPRESSION_TARGET.branch, SUPPRESSION_TARGET.parent, 'br-wispy-breeze-bakkpibs']) {
    const wrong = await fixture(CONCURRENCY_TARGET);
    wrong.branch.id = id;
    await assert.rejects(prepareConcurrencyPreflight(wrong.dependencies, 'pending'), /Neon API metadata/u);
    assert.deepEqual(wrong.hosts, []);
  }
  const badCredential = await fixture(CONCURRENCY_TARGET);
  badCredential.controls.credential = `postgresql://codevivo_discovery_migration:${secret}@${SUPPRESSION_TARGET.direct}/neondb`;
  await assert.rejects(prepareConcurrencyPreflight(badCredential.dependencies, 'pending'), /URL targets/u);
  assert.deepEqual(badCredential.hosts, []);
  const migrated = await fixture(CONCURRENCY_TARGET);
  migrated.migrations.push({ version: '0005_discovery_notification_suppression.sql', checksum: CHECKSUM });
  await assert.rejects(prepareConcurrencyPreflight(migrated.dependencies, 'pending'), /recorded migration history/u);
  const tampered = await fixture(CONCURRENCY_TARGET);
  tampered.dependencies.readMigration = async () => Buffer.from('tampered');
  await assert.rejects(prepareConcurrencyPreflight(tampered.dependencies, 'pending'), /local migration checksums/u);
  assert.deepEqual(tampered.services, []);
});

test('pinned read-only preflight verifies all three identities and keeps global claims blocked', async () => {
  assert.deepEqual(target, {
    project: 'round-tree-42808727',
    name: 'discovery-v1-suppression-test',
    branch: 'br-square-math-bahpb3m8',
    parent: 'br-winter-block-bagymuuk',
    endpoint: 'ep-old-unit-ba99z2ut',
    region: 'aws-eu-central-1',
    database: 'neondb',
    direct: 'ep-old-unit-ba99z2ut.c-8.eu-central-1.aws.neon.tech',
    pooled: 'ep-old-unit-ba99z2ut-pooler.c-8.eu-central-1.aws.neon.tech',
  });
  const f = await fixture();
  assert.deepEqual(await f.run(), {
    baseline: f.counts, expiresAt: f.branch.expires_at, claimTestsAuthorized: false,
  });
  assert.deepEqual(f.hosts, [target.direct, target.direct, target.pooled]);
  assert.deepEqual(f.services, [
    'codevivo.discovery.recovery.neon-api-key',
    ...['migration', 'admin', 'runtime'].map(
      (kind) => `codevivo.discovery.suppression-test.${kind}.database-url`,
    ),
  ]);
  assert.equal(f.requests.length, 4);
  assert.equal(f.queries.filter((sql) => sql.startsWith('BEGIN')).length, 3);
  assert.equal(f.queries.filter((sql) => sql === 'ROLLBACK').length, 3);
  assert.ok(f.queries.every((sql) => /^(SELECT\b|BEGIN .* READ ONLY$|ROLLBACK$|closed$)/u.test(sql)));
});

test('other commands and authorization values fail before any dependency runs', async () => {
  const f = await fixture();
  for (const [argv, auth] of [
    [['preflight'], undefined], [['migrate'], SUPPRESSION_AUTHORIZATION],
    [['preflight', 'extra'], SUPPRESSION_AUTHORIZATION],
  ] as const) {
    await assert.rejects(runSuppressionPreflight([...argv], auth, f.dependencies), /authorization/u);
  }
  assert.deepEqual(f.services, []);
});

test('wrong Neon identity, inadequate expiry and unavailable API stop before PostgreSQL', async () => {
  const changes: Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => void]> = [
    ['project ID mismatch', (f) => { f.project.id = 'other'; }],
    ['project region mismatch', (f) => { f.project.region_id = 'other'; }],
    ['branch ID mismatch', (f) => { f.branch.id = 'other'; }],
    ['branch name mismatch', (f) => { f.branch.name = 'other'; }],
    ['branch parent ID mismatch', (f) => { f.branch.parent_id = 'other'; }],
    ['endpoint ID mismatch', (f) => { f.endpoint.id = 'other'; }],
    ['endpoint branch ID mismatch', (f) => { f.endpoint.branch_id = 'other'; }],
    ['branch expiration missing', (f) => { f.branch.expires_at = undefined; }],
    ['branch expiration invalid', (f) => { f.branch.expires_at = secret; }],
    ['branch expired', (f) => { f.branch.expires_at = '2026-12-01T09:00:00Z'; }],
    ['branch has less than two hours remaining', (f) => { f.branch.expires_at = '2026-12-01T11:59:59Z'; }],
    ['project request failed', (f) => { f.controls.unavailable = true; }],
  ];
  for (const [detail, change] of changes) {
    const f = await fixture();
    change(f);
    await assert.rejects(f.run(), { message: `Suppression preflight failed: Neon API metadata or expiration (${detail})` });
    assert.deepEqual(f.hosts, []);
  }
});

test('pinned branch HTTP 404 names the failed lookup without including its response body', async () => {
  const f = await fixture(CONCURRENCY_TARGET);
  const request = f.dependencies.fetch;
  f.dependencies.fetch = (input, init) => String(input).endsWith(`/branches/${CONCURRENCY_TARGET.branch}`)
    ? Promise.resolve(new Response(secret, { status: 404 }))
    : request(input, init);
  await assert.rejects(prepareConcurrencyPreflight(f.dependencies, 'pending'), {
    message: 'Suppression preflight failed: Neon API metadata or expiration (branch lookup failed (HTTP 404))',
  });
  assert.deepEqual(f.hosts, []);
  assert.equal(f.services.length, 1);
});

test('wrong credentials and driver target fail before connection without exposing secrets', async () => {
  for (const [role, host, database] of [
    ['migration', target.pooled, 'neondb'],
    ['admin', target.direct, 'neondb'],
    ['migration', target.direct, 'other'],
    ['migration', 'other.invalid', 'neondb'],
  ]) {
    const f = await fixture();
    f.controls.credential = `postgresql://codevivo_discovery_${role}:${secret}@${host}/${database}`;
    await assert.rejects(f.run(), { message: 'Suppression preflight failed: isolated Keychain credentials or URL targets' });
    assert.deepEqual(f.hosts, []);
  }
  const f = await fixture();
  const readSecret = f.dependencies.readSecret;
  f.dependencies.readSecret = (service) => readSecret(service).replace(target.pooled, target.direct);
  await assert.rejects(f.run(), /URL targets/u);
  assert.deepEqual(f.hosts, []);
  f.dependencies.readSecret = readSecret;
  f.controls.host = 'other.invalid';
  await assert.rejects(f.run(), /migration database identity/u);
  assert.deepEqual(f.hosts, []);
});

test('local and recorded migration mismatches, missing history, unknown and applied 0005 fail closed', async () => {
  const f = await fixture();
  f.dependencies.readMigration = async () => Buffer.from(secret);
  await assert.rejects(f.run(), { message: 'Suppression preflight failed: local migration checksums' });
  assert.deepEqual(f.services, []);
  for (const version of ['missing', 'changed', '0005_discovery_notification_suppression.sql', '9999_unknown.sql']) {
    const g = await fixture();
    if (version === 'missing') g.migrations.pop();
    else if (version === 'changed') g.migrations[0].checksum = secret;
    else g.migrations[3].version = version;
    await assert.rejects(g.run(), { message: 'Suppression preflight failed: recorded migration history' });
    assert.deepEqual(g.hosts, [target.direct]);
  }
});

test('missing objects, wrong login or transaction mode, and changed inherited rows fail closed', async () => {
  for (const field of ['database', 'role', 'login', 'read_only'] as const) {
    const f = await fixture();
    f.identity[field] = secret;
    await assert.rejects(f.run(), { message: 'Suppression preflight failed: migration database identity or read-only checks' });
    assert.equal(f.queries.length, 4);
    assert.deepEqual(f.queries.slice(-2), ['ROLLBACK', 'closed']);
  }
  const f = await fixture();
  f.controls.objects = false;
  await assert.rejects(f.run(), /read-only checks/u);
  for (const change of ['missing', 'changed', 'duplicate', 'extra-pending']) {
    const g = await fixture();
    if (change === 'missing') g.inherited.pop();
    else if (change === 'changed') g.inherited[0].intact = false;
    else if (change === 'duplicate') g.inherited[1].reference = references[0];
    else g.counts.pending += 1;
    await assert.rejects(g.run(), { message: 'Suppression preflight failed: inherited records and pending outbox' });
  }
});

async function migrationFixture(profile: 'suppression' | 'permanent' = 'suppression') {
  const f = await fixture(profile === 'permanent' ? PERMANENT_SUPPRESSION_TARGET : SUPPRESSION_TARGET);
  Object.assign(f.counts, { invitations: 12, briefs: 5 });
  let migrationConnection = 0;
  let applied = false;
  let committed = false;
  let mode = 'on';
  const control = {
    applyFails: false, permissionsFail: false, commitFails: false,
    fingerprintChanges: false, historyChanges: false, rollbackFails: false,
  };
  const statements: string[] = [];
  const originalClient = f.dependencies.client;
  f.dependencies.client = (connection) => {
    const client = originalClient(connection);
    if (!connection.user.endsWith('_migration') || ++migrationConnection !== 2) return client;
    return {
      ...client,
      async query(sql, values) {
        statements.push(sql.trim());
        if (sql === 'BEGIN READ WRITE') mode = 'off';
        if (sql.startsWith('BEGIN ISOLATION')) mode = 'on';
        if (sql.includes('current_database')) {
          return { rows: [{ database: 'neondb', role: connection.user, login: connection.user, read_only: mode }] };
        }
        if (sql.startsWith('SELECT pg_try_')) return { rows: [{ locked: true }] };
        if (sql.includes('to_regnamespace')) return { rows: [{ ready: !applied }] };
        if (sql.includes('AS fingerprint')) {
          return { rows: [{ fingerprint: (applied && control.fingerprintChanges ? 'b' : 'a').repeat(64) }] };
        }
        if (sql.includes('AS function_ok')) {
          return { rows: [{
            function_ok: !control.permissionsFail, permissions_ok: true,
            columns_ok: true, constraints_ok: true, worker_ok: true,
          }] };
        }
        if (sql.startsWith('SELECT version')) {
          return { rows: applied ? [...f.migrations, {
            version: '0005_discovery_notification_suppression.sql', checksum: CHECKSUM,
          }] : control.historyChanges ? f.migrations.slice(1) : f.migrations };
        }
        if (sql.startsWith('ALTER TABLE')) {
          assert.equal(sql, await readFile('db/migrations/0005_discovery_notification_suppression.sql', 'utf8'));
          assert.equal(mode, 'off');
          if (control.applyFails) throw new Error(secret);
          applied = true;
        } else if (sql.startsWith('INSERT INTO')) {
          assert.deepEqual(values, ['0005_discovery_notification_suppression.sql', CHECKSUM]);
          assert.equal(applied, true);
        } else if (sql === 'COMMIT') {
          committed = true;
          if (control.commitFails) throw new Error(secret);
        } else if (sql === 'ROLLBACK') {
          if (control.rollbackFails) throw new Error(secret);
          applied = committed;
        } else if (!/^(BEGIN|SET LOCAL|LOCK TABLE)/u.test(sql)) {
          return client.query(sql, values);
        }
        return { rows: [] };
      },
    };
  };
  return {
    ...f, control, statements,
    apply: () => profile === 'permanent'
      ? runPermanentSuppressionMigration(['apply-0005'], PERMANENT_SUPPRESSION_MIGRATION_AUTHORIZATION, f.dependencies)
      : runSuppressionMigration(['apply-0005'], SUPPRESSION_MIGRATION_AUTHORIZATION, f.dependencies),
  };
}

const CHECKSUM = '1e0d80062c820a3b396c2eafd74e9409412ef90101be3ce3d1f9ee14ab951ea5';

test('permanent suppression verification requires known timestamps, exact history and read-only access', async () => {
  const f = await fixture(PERMANENT_SUPPRESSION_TARGET);
  Object.assign(f.counts, { invitations: 12, briefs: 5, pending: 0 });
  f.migrations.push({ version: '0005_discovery_notification_suppression.sql', checksum: CHECKSUM });
  const timestamps = ['2026-12-01T17:06:01.824Z', '2026-12-01T17:07:10.403Z'];
  for (const [index, row] of f.inherited.entries()) {
    Object.assign(row, {
      suppressed_at: timestamps[index], suppressed_by_role: 'codevivo_discovery_admin', test_reason: true,
      brief_answers_present: true,
    });
  }
  const run = (token: string) => runPermanentSuppressionVerification(['verify-suppressed'], token, f.dependencies);
  await assert.rejects(run(PERMANENT_SUPPRESSION_MIGRATION_AUTHORIZATION), /explicit.*read-only/u);
  assert.deepEqual(f.services, []);
  const result = await run(PERMANENT_SUPPRESSION_VERIFY_AUTHORIZATION);
  assert.deepEqual(result.events.map((row) => row.suppressedAt), timestamps);
  assert.ok(result.events.every((row) => row.briefAnswersPresent));
  assert.equal(result.mode, 'read-only');
  assert.ok(f.queries.every((query) => /^(SELECT\b|BEGIN .* READ ONLY$|ROLLBACK$|closed$)/u.test(query)));
  f.inherited[0].suppressed_at = '2026-12-01T17:00:00.000Z';
  await assert.rejects(run(PERMANENT_SUPPRESSION_VERIFY_AUTHORIZATION), /timestamp or administrator mismatch/u);
  f.migrations[4].checksum = secret;
  await assert.rejects(run(PERMANENT_SUPPRESSION_VERIFY_AUTHORIZATION), /recorded migration history/u);
});

test('migration requires its own authorization, exact command, target and inherited baseline', async () => {
  const f = await migrationFixture();
  await assert.rejects(runSuppressionMigration(['apply-0005'], SUPPRESSION_AUTHORIZATION, f.dependencies), /authorization/u);
  await assert.rejects(runSuppressionMigration(['preflight'], SUPPRESSION_MIGRATION_AUTHORIZATION, f.dependencies), /authorization/u);
  assert.deepEqual(f.services, []);
  f.branch.id = 'br-winter-block-bagymuuk';
  await assert.rejects(f.apply(), /Neon API metadata/u);
  assert.deepEqual(f.hosts, []);
  f.branch.id = target.branch;
  f.counts.invitations += 1;
  await assert.rejects(f.apply(), /baseline changed/u);
  assert.deepEqual(f.statements, []);
});

test('only exact 0005 and one history row execute between write begin and commit', async () => {
  const f = await migrationFixture();
  const result = await f.apply();
  assert.equal(result.checksum, CHECKSUM);
  assert.equal(result.claimTestsAuthorized, false);
  assert.deepEqual(f.hosts, [target.direct, target.direct, target.pooled, target.direct]);
  const statements = f.statements;
  const begin = statements.indexOf('BEGIN READ WRITE');
  const ddl = statements.findIndex((sql) => sql.startsWith('ALTER TABLE'));
  const insert = statements.findIndex((sql) => sql.startsWith('INSERT INTO'));
  const commit = statements.indexOf('COMMIT');
  const verification = statements.flatMap((sql, index) => sql.includes('AS function_ok') ? [index] : []);
  assert.equal(verification.length, 2);
  assert.ok(begin < ddl && ddl < insert && insert < verification[0]
    && verification[0] < commit && commit < verification[1]);
  assert.equal(statements.filter((sql) => sql.startsWith('INSERT INTO')).length, 1);
  // Catalog lookup is allowed. Invoking a claim or finalizer on inherited rows is forbidden.
  assert.ok(!statements.some((sql) => /(?:SELECT|FROM)\s+(?:\*\s+FROM\s+)?discovery\.(?:claim_notification_events|mark_notification_\w+|suppress_notification_event)\s*\(/iu.test(sql)));
});

test('already applied 0005 and a history race are rejected before DDL', async () => {
  const f = await migrationFixture();
  f.migrations.push({ version: '0005_discovery_notification_suppression.sql', checksum: CHECKSUM });
  await assert.rejects(f.apply(), /recorded migration history/u);
  assert.deepEqual(f.statements, []);
  const racing = await migrationFixture();
  racing.control.historyChanges = true;
  await assert.rejects(racing.apply(), /locked migration prerequisites.*transaction rolled back/u);
  assert.ok(!racing.statements.some((sql) => sql.startsWith('ALTER TABLE')));
});

test('apply failure, permission mismatch and inherited drift rollback and verify before reporting', async () => {
  for (const failure of ['applyFails', 'permissionsFail', 'fingerprintChanges'] as const) {
    const f = await migrationFixture();
    f.control[failure] = true;
    await assert.rejects(f.apply(), (error: Error) => {
      assert.match(error.message, /rollback verified/u);
      assert.doesNotMatch(error.message, new RegExp(secret, 'u'));
      return true;
    });
    assert.ok(!f.statements.includes('COMMIT'));
    assert.deepEqual(f.statements.filter((sql) => sql === 'ROLLBACK'), ['ROLLBACK', 'ROLLBACK']);
  }
});

test('ambiguous commit or cleanup never triggers reapplication', async () => {
  const ambiguous = await migrationFixture();
  ambiguous.control.commitFails = true;
  await assert.rejects(ambiguous.apply(), /inspect migration history read-only/u);
  assert.equal(ambiguous.statements.filter((sql) => sql.startsWith('ALTER TABLE')).length, 1);
  const broken = await migrationFixture();
  broken.control.applyFails = true;
  broken.control.rollbackFails = true;
  await assert.rejects(broken.apply(), /database state unverified/u);
});

test('permanent 0005 preflight has a distinct read-only gate and validates all pinned identities', async () => {
  assert.deepEqual(PERMANENT_SUPPRESSION_TARGET, {
    name: 'discovery-validation', branch: 'br-winter-block-bagymuuk', parent: 'br-wispy-breeze-bakkpibs',
    project: 'round-tree-42808727', endpoint: 'ep-late-sea-bas88ozp', region: 'aws-eu-central-1',
    database: 'neondb', direct: 'ep-late-sea-bas88ozp.c-8.eu-central-1.aws.neon.tech',
    pooled: 'ep-late-sea-bas88ozp-pooler.c-8.eu-central-1.aws.neon.tech',
  });
  const f = await migrationFixture('permanent');
  for (const token of [
    undefined, SUPPRESSION_AUTHORIZATION, PERMANENT_SUPPRESSION_MIGRATION_AUTHORIZATION,
    'discovery-validation-read-only-preflight',
  ]) await assert.rejects(runPermanentSuppressionPreflight(['preflight'], token, f.dependencies), /authorization/u);
  for (const token of [
    undefined, PERMANENT_SUPPRESSION_PREFLIGHT_AUTHORIZATION, 'discovery-validation-apply-0004',
    SUPPRESSION_MIGRATION_AUTHORIZATION, CONCURRENCY_MIGRATION_AUTHORIZATION,
  ]) await assert.rejects(runPermanentSuppressionMigration(['apply-0005'], token, f.dependencies), /authorization/u);
  assert.deepEqual(f.services, []);
  const result = await runPermanentSuppressionPreflight(
    ['preflight'], PERMANENT_SUPPRESSION_PREFLIGHT_AUTHORIZATION, f.dependencies,
  );
  assert.deepEqual(result, {
    baseline: f.counts, expiresAt: null, file: '0005_discovery_notification_suppression.sql',
    checksum: CHECKSUM, state: 'pending', mode: 'read-only',
  });
  assert.deepEqual(f.services.slice(1), ['migration', 'admin', 'runtime'].map(
    (role) => `codevivo.discovery.${role}.database-url`,
  ));
  assert.equal(f.queries.filter((sql) => sql.startsWith('BEGIN') && sql.endsWith('READ ONLY')).length, 3);
  assert.deepEqual(f.statements, []);
});

test('permanent migration rejects Production and both disposable targets before opening a database session', async () => {
  for (const branchId of [PERMANENT_SUPPRESSION_TARGET.parent, SUPPRESSION_TARGET.branch, CONCURRENCY_TARGET.branch]) {
    const f = await migrationFixture('permanent');
    f.branch.id = branchId;
    await assert.rejects(f.apply(), /branch ID mismatch/u);
    assert.deepEqual(f.hosts, []);
  }
  for (const host of ['ep-production-test.c-8.eu-central-1.aws.neon.tech', SUPPRESSION_TARGET.direct, CONCURRENCY_TARGET.direct]) {
    const f = await migrationFixture('permanent');
    f.controls.credential = `postgresql://codevivo_discovery_migration:test-only@${host}/neondb`;
    await assert.rejects(f.apply(), /URL targets/u);
    assert.deepEqual(f.hosts, []);
  }
  const f = await migrationFixture('permanent');
  f.branch.expires_at = '2026-12-07T10:00:00Z';
  await assert.rejects(f.apply(), /permanent branch unexpectedly has an expiration/u);
  assert.deepEqual(f.hosts, []);
  f.branch.expires_at = null;
  f.parent.name = 'unexpected';
  await assert.rejects(f.apply(), /parent branch name mismatch/u);
  assert.deepEqual(f.hosts, []);
});

test('permanent write path verifies checksum and baseline, preserves rows and rejects repeat execution', async () => {
  const f = await migrationFixture('permanent');
  const result = await f.apply();
  assert.equal(result.checksum, CHECKSUM);
  assert.equal(result.claimTestsAuthorized, false);
  const { direct, pooled } = PERMANENT_SUPPRESSION_TARGET;
  assert.deepEqual(f.hosts, [direct, direct, pooled, direct]);
  assert.equal(f.statements.filter((sql) => sql.startsWith('ALTER TABLE')).length, 1);
  assert.equal(f.statements.filter((sql) => sql.startsWith('INSERT INTO')).length, 1);
  assert.equal(f.statements.filter((sql) => sql.includes('AS fingerprint')).length, 3);
  assert.ok(f.statements.includes('COMMIT'));
  const repeat = await migrationFixture('permanent');
  repeat.migrations.push({ version: '0005_discovery_notification_suppression.sql', checksum: CHECKSUM });
  await assert.rejects(repeat.apply(), /recorded migration history/u);
  assert.deepEqual(repeat.statements, []);
  const drift = await migrationFixture('permanent');
  drift.control.fingerprintChanges = true;
  await assert.rejects(drift.apply(), /rollback verified/u);
  assert.ok(!drift.statements.includes('COMMIT'));
});
