import { join } from 'node:path';
import {
  productionSnapshotFingerprint, productionUnrelatedFingerprint,
  verifyProductionBootstrapCandidate, verifyProductionMigrationState,
} from './discovery-production-change-core';
import {
  prepareProductionTarget, ProductionPreflightError, PRODUCTION_TARGET, PRODUCTION_MIGRATIONS, PRODUCTION_MIGRATION_ROLE,
  PRODUCTION_METADATA_KEYCHAIN_SERVICE,
} from './discovery-production-preflight-core';
import {
  inspectProductionSnapshot, productionLocalTimeouts, type ProductionInspectionClient,
} from './discovery-production-preflight-inspection';
import {
  artifactDigest, canonical, type BackupManifest, type Checkpoint, privateRecoveryDirectory,
  productionBootstrapChecksum, readRecoveryJson, readSignedRecoveryJson, recoveryCheck, recoveryFiles,
  RecoveryGateError, type RestorePlan, type RestoreReport, type RestoreTarget, sha256,
  validateRecoveryAge, validateRestoreTarget, verifyBackupFiles, verifyRestoreReport, writeRecoveryJson,
} from './discovery-production-recovery-evidence';
import {
  productionRestoreCatalog, validateExportedSnapshot, type RecoveryConnection,
} from './discovery-production-recovery-tools';
import { RecoveryPipelineError } from './discovery-recovery-executor';

const actions = {
  'backup-pre-bootstrap': 'production-backup-pre-bootstrap',
  'backup-post-bootstrap': 'production-backup-post-bootstrap',
  'backup-initialized': 'production-backup-initialized',
  restore: 'disposable-production-backup-restore',
  'verify-restore': 'disposable-production-backup-verify-read-only',
} as const;
export type RecoveryAction = keyof typeof actions;
type Snapshot = Awaited<ReturnType<typeof inspectProductionSnapshot>>;

export function parseRecoveryAction(argv: string[], allow?: string): RecoveryAction {
  const action = argv[0] as RecoveryAction;
  recoveryCheck(argv.length === 1 && Object.hasOwn(actions, action) && actions[action] === allow,
    'explicit recovery action authorization required');
  return action;
}

export function productionRecoveryFailure(error: unknown) {
  const reason = error instanceof RecoveryGateError ? error.diagnostic
    : error instanceof ProductionPreflightError ? error.message
    : error instanceof RecoveryPipelineError
      ? `process=${error.processName} category=${error.category} detail=${error.detailCode ?? 'none'}`
      : 'guard, database, filesystem or pipeline failure';
  return `PRODUCTION_RECOVERY_BLOCKED ${reason}`;
}

type DbDependencies = Parameters<typeof prepareProductionTarget>[1] & {
  client(connection: RecoveryConnection): ProductionInspectionClient;
  now(): number;
};

export function restoreConnection(value: string, target: RestoreTarget, role: RecoveryConnection['user']): RecoveryConnection {
  validateRestoreTarget(target);
  try {
    const url = new URL(value);
    if (['postgres:', 'postgresql:'].includes(url.protocol)
      && url.hostname === target.host && ['', '5432'].includes(url.port)
      && decodeURIComponent(url.username) === role && decodeURIComponent(url.pathname) === '/' + target.database
      && url.password && !url.hash && [...url.searchParams.keys()].every((key) => ['sslmode','channel_binding'].includes(key))
      && url.searchParams.getAll('sslmode').length <= 1 && url.searchParams.getAll('channel_binding').length <= 1
      && [null, 'require', 'verify-full'].includes(url.searchParams.get('sslmode'))
      && [null, 'require'].includes(url.searchParams.get('channel_binding'))) {
      return { user: role, host: target.host, database: target.database, port: 5432,
        password: decodeURIComponent(url.password) };
    }
  } catch {
    // Invalid URLs may include credentials.
  }
  throw new RecoveryGateError('missing or unsafe disposable database credential');
}

async function verifyDisposableTarget(target: RestoreTarget, deps: DbDependencies) {
  validateRestoreTarget(target);
  try {
    const apiKey = deps.readSecret(PRODUCTION_METADATA_KEYCHAIN_SERVICE);
    recoveryCheck(/^[\x21-\x7e]+$/u.test(apiKey), 'invalid recovery API credential');
    const base = `https://console.neon.tech/api/v2/projects/${target.project}`;
    const get = async <T>(path: string) => {
      const result = await deps.fetcher(base + path, { method: 'GET', redirect: 'error',
        signal: AbortSignal.timeout(8_000), headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } });
      recoveryCheck(result.ok, 'disposable metadata request failed');
      return await result.json() as T;
    };
    const [project, branch, endpoint, databases] = await Promise.all([
      get<{ project: { id: string; pg_version: number; region_id: string } }>(''),
      get<{ branch: { id: string; name: string; project_id: string; parent_id: string; expires_at: string } }>(`/branches/${target.branch}`),
      get<{ endpoint: { id: string; project_id: string; branch_id: string; host: string; region_id: string; type: string } }>(`/endpoints/${target.endpoint}`),
      get<{ databases: Array<{ name: string; branch_id: string; owner_name: string }> }>(`/branches/${target.branch}/databases`),
    ]);
    recoveryCheck(project.project.id === target.project && project.project.region_id === target.region && project.project.pg_version === 18
      && branch.branch.id === target.branch && branch.branch.name === target.branchName && branch.branch.parent_id === target.parent
      && branch.branch.project_id === target.project && endpoint.endpoint.id === target.endpoint
      && endpoint.endpoint.project_id === target.project && endpoint.endpoint.branch_id === target.branch
      && endpoint.endpoint.host === target.host && endpoint.endpoint.region_id === target.region && endpoint.endpoint.type === 'read_write'
      && databases.databases.filter((db) => db.name === target.database && db.branch_id === target.branch
        && db.owner_name === PRODUCTION_TARGET.role).length === 1,
    'disposable control-plane identity mismatch');
    recoveryCheck(Date.parse(branch.branch.expires_at) - deps.now() >= 3 * 3_600_000,
      'disposable target has less than three hours remaining');
  } catch (error) {
    if (error instanceof RecoveryGateError) throw error;
    throw new RecoveryGateError('disposable metadata or credential unavailable');
  }
}

async function readOnly<T>(client: ProductionInspectionClient, action: () => Promise<T>, snapshot?: string) {
  let began = false;
  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    began = true;
    if (snapshot) {
      validateExportedSnapshot(snapshot);
      await client.query(`SET TRANSACTION SNAPSHOT '${snapshot}'`);
    }
    await client.query(productionLocalTimeouts);
    await client.query("SET LOCAL transaction_timeout = '240s'; SET LOCAL idle_in_transaction_session_timeout = '240s'");
    return await action();
  } finally {
    try { if (began) await client.query('ROLLBACK'); }
    finally { await client.end(); }
  }
}

const rolesSql = `
  WITH app_roles AS (
    SELECT oid, rolname FROM pg_roles WHERE rolname IN (
      'neondb_owner', 'codevivo_discovery_migration', 'codevivo_discovery_admin',
      'codevivo_discovery_runtime', 'codevivo_contact_runtime')
  )
  SELECT jsonb_build_object(
    'roles', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'role', r.rolname, 'login', r.rolcanlogin, 'inherit', r.rolinherit, 'superuser', r.rolsuper,
      'createDb', r.rolcreatedb, 'createRole', r.rolcreaterole, 'replication', r.rolreplication, 'bypassRls', r.rolbypassrls
    ) ORDER BY r.rolname), '[]'::jsonb) FROM pg_roles r JOIN app_roles a USING (oid)),
    'memberships', (SELECT COALESCE(jsonb_agg(jsonb_build_array(
      role.rolname, member.rolname, grantor.rolname, m.admin_option, m.inherit_option, m.set_option
    ) ORDER BY role.rolname, member.rolname, grantor.rolname), '[]'::jsonb)
      FROM pg_auth_members m JOIN pg_roles role ON role.oid = m.roleid
      JOIN pg_roles member ON member.oid = m.member JOIN pg_roles grantor ON grantor.oid = m.grantor
      WHERE (role.rolname LIKE 'codevivo%' OR member.rolname LIKE 'codevivo%')),
    'defaultAcl', (SELECT COALESCE(jsonb_agg(jsonb_build_array(
      COALESCE(n.nspname, ''), r.rolname, d.defaclobjtype, d.defaclacl::text
    ) ORDER BY n.nspname, r.rolname, d.defaclobjtype), '[]'::jsonb)
      FROM pg_default_acl d JOIN pg_roles r ON r.oid = d.defaclrole
      LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
      WHERE NOT (r.rolname = 'cloud_admin' AND n.nspname IS NOT DISTINCT FROM 'public'
        AND d.defaclobjtype IN ('r','S')))
  ) AS evidence
`;

const objectDefinitionsSql = `
  SELECT jsonb_build_object(
    'columns', (SELECT COALESCE(jsonb_agg(jsonb_build_array(n.nspname,c.relname,a.attname,
      format_type(a.atttypid,a.atttypmod),a.attnotnull,pg_get_expr(d.adbin,d.adrelid),a.attidentity,a.attgenerated)
      ORDER BY n.nspname,c.relname,a.attnum),'[]'::jsonb)
      FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE n.nspname IN ('discovery','contact') AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped),
    'constraints', (SELECT COALESCE(jsonb_agg(jsonb_build_array(n.nspname,c.relname,p.conname,pg_get_constraintdef(p.oid))
      ORDER BY n.nspname,c.relname,p.conname),'[]'::jsonb)
      FROM pg_constraint p JOIN pg_class c ON c.oid=p.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('discovery','contact')),
    'indexes', (SELECT COALESCE(jsonb_agg(pg_get_indexdef(c.oid) ORDER BY n.nspname,c.relname),'[]'::jsonb)
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('discovery','contact') AND c.relkind='i'),
    'triggers', (SELECT COALESCE(jsonb_agg(pg_get_triggerdef(t.oid) ORDER BY n.nspname,c.relname,t.tgname),'[]'::jsonb)
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('discovery','contact') AND NOT t.tgisinternal),
    'functions', (SELECT COALESCE(jsonb_agg(pg_get_functiondef(p.oid) ORDER BY n.nspname,p.proname,p.proargtypes),'[]'::jsonb)
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname IN ('discovery','contact') AND p.prokind='f')
  ) AS evidence
`;

const checkFormatsSql = `
  SELECT n.nspname AS schema, c.relname AS relation, p.conname AS name,
    pg_get_constraintdef(p.oid, true) AS definition,
    ARRAY[p.convalidated, p.conenforced, p.connoinherit, p.condeferrable, p.condeferred] AS flags
  FROM pg_constraint p JOIN pg_class c ON c.oid=p.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname IN ('discovery','contact') AND p.contype = 'c'
`;

type CheckFormat = { schema: string; relation: string; name: string; definition: string; flags: boolean[] };

// PostgreSQL can move the text[] cast onto each constant when reparsing the
// dump. Only normalize unbounded varchar literals in this exact ANY form.
export function checkConstraintRoundTripDefinition(definition: string) {
  const castArray = /^(CHECK \([a-z_][a-z_0-9]*::text = ANY \(ARRAY\[)((?:'[a-z_]+'::character varying)(?:, '[a-z_]+'::character varying)*)(\]::text\[\])(\)\)(?: (?:NO INHERIT|NOT VALID|NOT ENFORCED))*)$/u;
  return definition.replace(castArray, (_match, head: string, values: string, _cast, tail: string) =>
    head + values.replaceAll('::character varying', '::character varying::text') + ']' + tail);
}

async function collectCatalog(client: ProductionInspectionClient, snapshot: Snapshot, includeCheckFormats = false) {
  const roles = (await client.query<{ evidence: unknown }>(rolesSql)).rows[0]?.evidence;
  const definitions = (await client.query<{ evidence: {
    constraints: [string, string, string, string][];
  } }>(objectDefinitionsSql)).rows[0]?.evidence;
  recoveryCheck(roles && definitions, 'password-free catalog evidence missing');
  const checks = includeCheckFormats ? (await client.query<CheckFormat>(checkFormatsSql)).rows : undefined;
  return { snapshot, roles, definitions, checks };
}

async function captureCatalog(client: ProductionInspectionClient, connection: RecoveryConnection, includeCheckFormats = false) {
  return collectCatalog(client, await inspectProductionSnapshot(client, connection.user, 'on', connection.database),
    includeCheckFormats);
}

function normalizedCatalog(catalog: Awaited<ReturnType<typeof collectCatalog>>, roundTrip = false) {
  const { snapshot, roles } = catalog;
  let { definitions } = catalog;
  if (roundTrip) {
    recoveryCheck(catalog.checks && Array.isArray(definitions.constraints), 'CHECK constraint evidence missing');
    const checks = new Map(catalog.checks.map((row) => [canonical([row.schema, row.relation, row.name]), row]));
    recoveryCheck(checks.size === catalog.checks.length, 'ambiguous CHECK constraint evidence');
    const constraints = definitions.constraints.map((row): typeof row => {
      const key = canonical(row.slice(0, 3));
      const check = checks.get(key);
      if (!check) return row;
      recoveryCheck(row[3].startsWith('CHECK (') && check.definition.startsWith('CHECK (')
        && check.flags.length === 5 && check.flags.every((flag) => typeof flag === 'boolean'), 'invalid CHECK constraint evidence');
      checks.delete(key);
      return [...row.slice(0, 3), canonical([checkConstraintRoundTripDefinition(check.definition), check.flags])] as typeof row;
    });
    recoveryCheck(checks.size === 0, 'unmatched CHECK constraint evidence');
    definitions = { ...definitions, constraints };
  }
  const objects = snapshot.objects.map((object) => {
    const result = { ...object } as Record<string, unknown>;
    delete result.oid;
    delete result.owner_oid;
    if (object.kind === 'database') result.name = 'database';
    return result;
  });
  const normalized = canonical({
    objects, definitions, roles, columns: snapshot.columns, counts: snapshot.counts,
    migrations: snapshot.migrations, unrecognizedNamespaces: snapshot.unrecognizedNamespaces,
    databaseMajor: Math.floor(snapshot.identity.version / 10_000),
  });
  return { evidence: canonical({ roles, objects, columns: snapshot.columns }), normalizedSha256: sha256(normalized) };
}

export async function lockedRecoveryCatalogFingerprints(client: ProductionInspectionClient, snapshot: Snapshot) {
  const { evidence, normalizedSha256 } = normalizedCatalog(await collectCatalog(client, snapshot));
  return { roleEvidenceSha256: sha256(evidence), normalizedSha256 };
}

function checkpointState(snapshot: Snapshot, checkpoint: Checkpoint) {
  if (checkpoint === 'pre-bootstrap') verifyProductionBootstrapCandidate(snapshot);
  else verifyProductionMigrationState(snapshot, checkpoint === 'post-bootstrap' ? 0 : 5);
}

export function assertSnapshotRetained(before: unknown, after: unknown) {
  recoveryCheck(typeof before === 'string' && before.length > 0 && before === after,
    'exporting transaction or snapshot was lost');
}

type BackupDependencies = DbDependencies & {
  toolVersion: string;
  dump(connection: RecoveryConnection, snapshot: string, file: string): Promise<void>;
  encryptRoles(file: string, evidence: string): void | Promise<void>;
  verifyRoles(file: string, digest: string): void | Promise<void>;
  verifyArchive(file: string): Promise<string>;
};

export async function createProductionBackup(directory: string, checkpoint: Checkpoint, deps: BackupDependencies) {
  recoveryCheck(/^18\.\d+$/u.test(deps.toolVersion), 'matched PostgreSQL 18 tools required');
  const dir = await privateRecoveryDirectory(directory);
  const owner = await prepareProductionTarget(PRODUCTION_TARGET.role, deps);
  const archive = join(dir, recoveryFiles.archive);
  const roleArtifact = join(dir, recoveryFiles.roles);
  await writeRecoveryJson(join(dir, 'backup-attempt.json'), { protocol: 1, checkpoint, startedAt: new Date(deps.now()).toISOString() });
  const capturedAt = new Date(deps.now()).toISOString();
  const exporter = deps.client(owner);
  const catalog = await readOnly(exporter, async () => {
    const exported = (await exporter.query<{ token: string; visibility: string; database: string; role: string; login: string; mode: string; major: number }>(`
      SELECT pg_export_snapshot() AS token, pg_current_snapshot()::text AS visibility, current_database() AS database,
        current_user AS role, session_user AS login, current_setting('transaction_read_only') AS mode,
        current_setting('server_version_num')::int / 10000 AS major
    `)).rows[0];
    recoveryCheck(exported?.database === owner.database && exported.role === owner.user
      && exported.login === owner.user && exported.mode === 'on' && exported.major === 18, 'exporter identity mismatch');
    validateExportedSnapshot(exported.token);
    const capture = async (client: ProductionInspectionClient, connection: RecoveryConnection) => {
      const captured = await captureCatalog(client, connection, checkpoint === 'initialized');
      checkpointState(captured.snapshot, checkpoint);
      const visibility = (await client.query<{ visibility: string }>('SELECT pg_current_snapshot()::text AS visibility')).rows[0]?.visibility;
      assertSnapshotRetained(exported.visibility, visibility);
      await deps.dump(connection, exported.token, archive);
      return captured;
    };
    // Initialized application tables are migration-owned. Use the same owner-exported
    // snapshot for their full catalog and dump, without changing owner privileges.
    const result = await (async () => {
      if (checkpoint !== 'initialized') return capture(exporter, owner);
      const migration = await prepareProductionTarget(PRODUCTION_MIGRATION_ROLE, deps);
      const reader = deps.client(migration);
      return readOnly(reader, () => capture(reader, migration), exported.token);
    })();
    const visibility = (await exporter.query<{ visibility: string }>('SELECT pg_current_snapshot()::text AS visibility')).rows[0]?.visibility;
    assertSnapshotRetained(exported.visibility, visibility);
    return result;
  });
  const { evidence, normalizedSha256 } = normalizedCatalog(catalog);
  const roleEvidenceSha256 = sha256(evidence);
  await deps.encryptRoles(roleArtifact, evidence);
  await deps.verifyRoles(roleArtifact, roleEvidenceSha256);
  await deps.verifyArchive(archive);
  const manifest: BackupManifest = {
    protocol: 1, source: PRODUCTION_TARGET, checkpoint, capturedAt, tools: deps.toolVersion,
    archiveSha256: await artifactDigest(archive), roleArtifactSha256: await artifactDigest(roleArtifact),
    roleEvidenceSha256, snapshotSha256: productionSnapshotFingerprint(catalog.snapshot),
    unrelatedSha256: productionUnrelatedFingerprint(catalog.snapshot), normalizedSha256,
    ...(checkpoint === 'initialized' ? { roundTripSha256: normalizedCatalog(catalog, true).normalizedSha256 } : {}),
    bootstrapSha256: productionBootstrapChecksum, migrations: PRODUCTION_MIGRATIONS,
  };
  await writeRecoveryJson(join(dir, recoveryFiles.manifest), manifest);
  return manifest;
}

type RestoreDependencies = DbDependencies & {
  verifyRoles(file: string, digest: string): void | Promise<void>;
  verifyArchive(file: string): Promise<string>;
  restore(connection: RecoveryConnection, directory: string, file: string, toc: string, checkpoint: Checkpoint): Promise<void>;
  approvedPlan?: (path: string) => Promise<{ data: RestorePlan; digest: string }>;
};

function openDisposableCredential(target: RestoreTarget, deps: DbDependencies, role: RecoveryConnection['user']) {
  const service = role === PRODUCTION_TARGET.role ? 'owner' : 'migration';
  return restoreConnection(deps.readSecret(`codevivo.discovery.production-recovery.${service}.database-url`), target, role);
}

export function requireEmptyRestore(snapshot: Pick<Snapshot, 'objects' | 'unrecognizedNamespaces' | 'counts' | 'migrations'>) {
  recoveryCheck(snapshot.unrecognizedNamespaces === 0
    && snapshot.objects.every((item) => item.kind === 'database' || (item.kind === 'schema' && item.name === 'public'))
    && snapshot.counts.every(({ status }) => status === 'absent') && !snapshot.migrations.ledgerPresent,
  'restore destination contains unexpected objects');
}

export async function restoreProductionBackup(directory: string, action: 'restore' | 'verify-restore', deps: RestoreDependencies) {
  const dir = await privateRecoveryDirectory(directory);
  const manifestPath = join(dir, recoveryFiles.manifest);
  const [{ data: manifest, digest: manifestSha256 }, { data: plan, digest: planSha256 }] = await Promise.all([
    readRecoveryJson<BackupManifest>(manifestPath),
    (deps.approvedPlan ?? ((path) => readSignedRecoveryJson<RestorePlan>(path, 'approver')))(
      join(dir, recoveryFiles.plan),
    ),
  ]);
  recoveryCheck(plan.protocol === 1 && plan.manifestSha256 === manifestSha256
    && ['none', 'neon-public-default-acls'].includes(plan.providerAcl), 'restore plan does not match the manifest');
  validateRecoveryAge(plan.issuedAt, plan.expiresAt, deps.now());
  await verifyBackupFiles(dir, manifest);
  await verifyDisposableTarget(plan.target, deps);
  const archive = join(dir, recoveryFiles.archive);
  await deps.verifyRoles(join(dir, recoveryFiles.roles), manifest.roleEvidenceSha256);
  const binding = { manifestSha256, planSha256, target: plan.target };
  if (action === 'restore') {
    const connection = openDisposableCredential(plan.target, deps, PRODUCTION_TARGET.role);
    const toc = productionRestoreCatalog(await deps.verifyArchive(archive), plan.providerAcl);
    const inspection = deps.client(connection);
    let attempted = false;
    try {
      await readOnly(inspection, async () => {
        const lock = await inspection.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_xact_lock(824011001::bigint) AS locked',
        );
        recoveryCheck(lock.rows[0]?.locked === true, 'disposable restore lock unavailable');
        const empty = await inspectProductionSnapshot(inspection, connection.user, 'on', connection.database);
        requireEmptyRestore(empty);
        recoveryCheck(empty.assessment.unsafeRoles.length === 0
          && empty.assessment.missingRoles.length === (manifest.checkpoint === 'pre-bootstrap' ? 4 : 0),
        'isolated restore role inventory or privileges mismatch');
        const extras = await inspection.query<{ clear: boolean }>(`
          SELECT NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
            WHERE n.nspname = 'public' AND t.typtype IN ('c','d','e','r','m'))
            AND NOT EXISTS (SELECT 1 FROM pg_foreign_server)
            AND NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql') AS clear
        `);
        recoveryCheck(extras.rows[0]?.clear === true, 'restore destination contains unexpected objects');
        await verifyBackupFiles(dir, manifest);
        await verifyDisposableTarget(plan.target, deps);
        validateRecoveryAge(plan.issuedAt, plan.expiresAt, deps.now());
        await writeRecoveryJson(join(dir, recoveryFiles.attempt), binding);
        attempted = true;
        await deps.restore(connection, dir, archive, toc, manifest.checkpoint);
        await verifyBackupFiles(dir, manifest);
      });
      await writeRecoveryJson(join(dir, recoveryFiles.result), binding);
    } catch (error) {
      if (!attempted) throw error;
      throw new RecoveryGateError('restore failed or commit outcome uncertain; inspect the disposable target before any retry');
    }
    return { status: 'restore-returned', ...binding };
  }

  const { data: result } = await readRecoveryJson(join(dir, recoveryFiles.result));
  const { data: attempt } = await readRecoveryJson(join(dir, recoveryFiles.attempt));
  recoveryCheck(canonical(attempt) === canonical(binding) && canonical(result) === canonical(binding),
    'restore attempt or clean completion is unverified');
  productionRestoreCatalog(await deps.verifyArchive(archive), plan.providerAcl);
  const role = manifest.checkpoint === 'initialized' ? PRODUCTION_MIGRATION_ROLE : PRODUCTION_TARGET.role;
  const connection = openDisposableCredential(plan.target, deps, role);
  const client = deps.client(connection);
  const initialized = manifest.checkpoint === 'initialized';
  const catalog = await readOnly(client, async () => captureCatalog(client, connection, initialized));
  checkpointState(catalog.snapshot, manifest.checkpoint);
  const { evidence, normalizedSha256 } = normalizedCatalog(catalog);
  recoveryCheck(sha256(evidence) === manifest.roleEvidenceSha256,
    'restored catalog, role, count or checksum evidence differs');
  let roundTripSha256: string | undefined;
  if (initialized && (manifest.roundTripSha256 !== undefined || normalizedSha256 !== manifest.normalizedSha256)) {
    roundTripSha256 = normalizedCatalog(catalog, true).normalizedSha256;
    let expected = manifest.roundTripSha256;
    if (expected === undefined) {
      // Older initialized archives have only the exact catalog digest. Rebind
      // the comparison to a read-only source snapshot that still matches it.
      const source = await prepareProductionTarget(PRODUCTION_MIGRATION_ROLE, deps);
      const sourceClient = deps.client(source);
      const original = await readOnly(sourceClient, () => captureCatalog(sourceClient, source, true));
      checkpointState(original.snapshot, manifest.checkpoint);
      const exact = normalizedCatalog(original);
      recoveryCheck(exact.normalizedSha256 === manifest.normalizedSha256
        && sha256(exact.evidence) === manifest.roleEvidenceSha256
        && productionSnapshotFingerprint(original.snapshot) === manifest.snapshotSha256
        && productionUnrelatedFingerprint(original.snapshot) === manifest.unrelatedSha256,
      'Production source no longer matches the original initialized backup');
      expected = normalizedCatalog(original, true).normalizedSha256;
    }
    recoveryCheck(roundTripSha256 === expected, 'restored catalog or CHECK constraint evidence differs');
  } else {
    recoveryCheck(normalizedSha256 === manifest.normalizedSha256, 'restored catalog, count or checksum evidence differs');
  }
  await verifyBackupFiles(dir, manifest);
  validateRecoveryAge(plan.issuedAt, plan.expiresAt, deps.now());
  const report: RestoreReport = {
    protocol: 1, result: 'verified', verifiedAt: new Date(deps.now()).toISOString(), ...binding,
    archiveSha256: manifest.archiveSha256, roleEvidenceSha256: manifest.roleEvidenceSha256,
    normalizedSha256: manifest.normalizedSha256, ...(roundTripSha256 ? { roundTripSha256 } : {}),
  };
  verifyRestoreReport(plan, planSha256, manifest, manifestSha256, report);
  await writeRecoveryJson(join(dir, recoveryFiles.report), report);
  return report;
}
