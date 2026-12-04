import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PERMANENT_VALIDATION_KEYCHAIN_SERVICES,
  type PermanentValidationBranch,
  type PermanentValidationEndpoint,
} from './discovery-permanent-validation-preflight-core';

export const PRODUCTION_TARGET = Object.freeze({
  project: 'round-tree-42808727',
  branch: 'br-wispy-breeze-bakkpibs',
  name: 'production',
  endpoint: 'ep-sparkling-sunset-ba556by6',
  region: 'aws-eu-central-1',
  database: 'neondb',
  major: 18,
  host: 'ep-sparkling-sunset-ba556by6.c-8.eu-central-1.aws.neon.tech',
  pooledHost: 'ep-sparkling-sunset-ba556by6-pooler.c-8.eu-central-1.aws.neon.tech',
  role: 'neondb_owner',
});

export const PRODUCTION_PREFLIGHT_ALLOW = 'discovery-production-read-only-preflight';
export const PRODUCTION_OWNER_SERVICE = 'codevivo.discovery.production.owner.database-url';
export const PRODUCTION_MIGRATION_SERVICE = 'codevivo.discovery.production.migration.database-url';
export const PRODUCTION_MIGRATION_ROLE = 'codevivo_discovery_migration';
export const PRODUCTION_METADATA_KEYCHAIN_SERVICE = PERMANENT_VALIDATION_KEYCHAIN_SERVICES.apiKey;
export type ProductionInspectionRole = typeof PRODUCTION_TARGET.role | typeof PRODUCTION_MIGRATION_ROLE;

export const PRODUCTION_MIGRATIONS = Object.freeze({
  '0001_project_discovery_foundation.sql': '308f16170b9ecc16c177fc8f39ba7294420a2411211e8d6216fefc25085c8d55',
  '0002_contact_database_foundation.sql': 'f4949fb36f7e70db4a2e64da6b21a9eb3e4aad36bf1ee9583108092eedf3dc19',
  '0003_discovery_persistence_foundation.sql': 'a4f52262c544fb97062d03b1044ad16d6ebcb1536b0d359e78f2ecb99d974213',
  '0004_discovery_final_submission.sql': '8d4114d3b7a6ef67832abe89e6d966fae3df673bf0fdeabed26aa13b35275757',
  '0005_discovery_notification_suppression.sql': '1e0d80062c820a3b396c2eafd74e9409412ef90101be3ce3d1f9ee14ab951ea5',
});
export const CONTACT_MIGRATION_0006 = Object.freeze({
  file: '0006_contact_structured_names.sql',
  checksum: 'd89c4ada963f9a8de59a94fdb2b107f37d13a25b4572ef31e5f0be7da0c6bcbc',
});

const failureLabels = {
  authorization: 'explicit Production read-only authorization and preflight subcommand required',
  ownerCredential: 'missing or unsafe Production owner credential',
  migrationCredential: 'missing or unsafe Production migration credential',
  apiCredential: 'Neon recovery API credential unavailable',
  metadata: 'Neon metadata request or response invalid',
  project: 'Neon project, region or PostgreSQL major mismatch',
  branch: 'Neon branch identity or permanence mismatch',
  endpoint: 'Neon read-write endpoint identity mismatch',
  database: 'Neon database identity mismatch',
  initialRoles: 'Neon Production role inventory differs from the pre-bootstrap baseline',
  connectedIdentity: 'connected database, role, version or transaction mode mismatch',
  localMigrations: 'local migration inventory or pinned checksum mismatch',
  ledger: 'unexpected or unreadable migration ledger',
  history: 'migration history is not an exact prefix of the approved migrations',
  checksum: 'applied migration checksum mismatch',
  sql: 'database connection or read-only inspection failed',
} as const;

export class ProductionPreflightError extends Error {
  constructor(readonly category: keyof typeof failureLabels) {
    super(failureLabels[category]);
  }
}

export function productionPreflightFailure(error: unknown): string {
  const category = error instanceof ProductionPreflightError ? error.category : 'sql';
  return `PRODUCTION_PREFLIGHT_BLOCKED ${failureLabels[category]}`;
}

export function validateProductionDirectUrl(value: string, role: ProductionInspectionRole) {
  try {
    const url = new URL(value);
    const target = PRODUCTION_TARGET;
    const keys = [...url.searchParams.keys()];
    if (
      ['postgres:', 'postgresql:'].includes(url.protocol)
      && url.hostname === target.host && ['', '5432'].includes(url.port)
      && decodeURIComponent(url.username) === role
      && decodeURIComponent(url.pathname) === `/${target.database}`
      && url.password && !url.hash
      && new Set(keys).size === keys.length
      && keys.every((key) => key === 'sslmode' || key === 'channel_binding')
      && (!url.searchParams.has('sslmode')
        || ['require', 'verify-full'].includes(url.searchParams.get('sslmode') ?? ''))
      && (!url.searchParams.has('channel_binding')
        || url.searchParams.get('channel_binding') === 'require')
    ) {
      return {
        host: target.host,
        port: 5432,
        database: target.database,
        user: role,
        password: decodeURIComponent(url.password),
      };
    }
  } catch {
    // Invalid URL diagnostics can include the original credential.
  }
  throw new ProductionPreflightError(role === PRODUCTION_TARGET.role ? 'ownerCredential' : 'migrationCredential');
}

export const validateProductionOwnerUrl = (value: string) =>
  validateProductionDirectUrl(value, PRODUCTION_TARGET.role);

type ProductionMetadata = {
  project?: { id?: string; region_id?: string; pg_version?: number };
  branch?: PermanentValidationBranch & { project_id?: string };
  endpoint?: PermanentValidationEndpoint & { project_id?: string };
  databases?: Array<{ name?: string; branch_id?: string }>;
  roles?: Array<{ name?: string; branch_id?: string }>;
};

export function verifyProductionMetadata(metadata: ProductionMetadata): void {
  const target = PRODUCTION_TARGET;
  const { project, branch, endpoint, databases } = metadata;
  if (project?.id !== target.project || project.region_id !== target.region
    || project.pg_version !== target.major) throw new ProductionPreflightError('project');
  if (branch?.id !== target.branch || branch.project_id !== target.project
    || branch.name !== target.name || branch.expires_at != null) {
    throw new ProductionPreflightError('branch');
  }
  if (endpoint?.id !== target.endpoint || endpoint.project_id !== target.project
    || endpoint.branch_id !== target.branch || endpoint.host !== target.host
    || endpoint.region_id !== target.region || endpoint.type !== 'read_write') {
    throw new ProductionPreflightError('endpoint');
  }
  if (!Array.isArray(databases) || databases.filter((database) =>
    database?.name === target.database && database.branch_id === target.branch).length !== 1) {
    throw new ProductionPreflightError('database');
  }
}

async function fetchProductionMetadata(key: string, fetcher: typeof fetch, initialRoles: boolean) {
  const target = PRODUCTION_TARGET;
  const base = `https://console.neon.tech/api/v2/projects/${target.project}`;
  async function get(path: string): Promise<ProductionMetadata> {
    try {
      const response = await fetcher(base + path, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      if (response.ok) {
        const body: unknown = await response.json();
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          return body as ProductionMetadata;
        }
      }
    } catch {
      // Only fixed stage diagnostics leave the verifier.
    }
    throw new ProductionPreflightError('metadata');
  }
  const [project, branch, endpoint, databases, roleInventory] = await Promise.all([
    get(''), get(`/branches/${target.branch}`), get(`/endpoints/${target.endpoint}`),
    get(`/branches/${target.branch}/databases`),
    initialRoles ? get(`/branches/${target.branch}/roles`) : undefined,
  ]);
  return {
    project: project.project, branch: branch.branch,
    endpoint: endpoint.endpoint, databases: databases.databases, roles: roleInventory?.roles,
  };
}

export async function verifyLocalProductionMigrations(directory: string): Promise<void> {
  await loadProductionMigrations(directory);
}

export async function loadProductionMigrations(directory: string) {
  const expected = Object.entries(PRODUCTION_MIGRATIONS);
  try {
    const files = (await readdir(directory))
      .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/u.test(name)).sort();
    const tail = files.slice(expected.length);
    if (expected.every(([file], index) => files[index] === file)
      && (tail.length === 0 || (tail.length === 1 && tail[0] === CONTACT_MIGRATION_0006.file
        && createHash('sha256').update(await readFile(join(directory, tail[0]))).digest('hex') === CONTACT_MIGRATION_0006.checksum))) {
      const migrations = await Promise.all(expected.map(async ([file, checksum]) => {
        const sql = await readFile(join(directory, file), 'utf8');
        return { file, checksum, sql };
      }));
      if (migrations.every(({ sql, checksum }) => createHash('sha256').update(sql).digest('hex') === checksum)) {
        return migrations;
      }
    }
  } catch {
    // File system errors may contain local paths.
  }
  throw new ProductionPreflightError('localMigrations');
}

export function assessProductionMigrationHistory(
  ledger: Array<{ version: string; checksum: string; applied_at: unknown }> | null,
  includeContact0006 = false,
) {
  const expected: Array<[string, string]> = Object.entries(PRODUCTION_MIGRATIONS);
  if (includeContact0006) expected.push([CONTACT_MIGRATION_0006.file, CONTACT_MIGRATION_0006.checksum]);
  const applied = (ledger ?? []).map(({ version, checksum, applied_at }, index) => {
    if (version !== expected[index]?.[0]) throw new ProductionPreflightError('history');
    if (checksum !== expected[index][1]) throw new ProductionPreflightError('checksum');
    if (!(applied_at instanceof Date) || !Number.isFinite(applied_at.getTime())) {
      throw new ProductionPreflightError('ledger');
    }
    return { version, checksum, appliedAt: applied_at.toISOString() };
  });
  return {
    ledgerPresent: ledger !== null,
    applied,
    pending: expected.slice(applied.length).map(([version, checksum]) => ({ version, checksum })),
  };
}

export async function runProductionReadOnlyPreflight<T>(
  input: { args: string[]; authorization?: string; migrationsDirectory: string },
  dependencies: {
    readSecret(service: string): string;
    fetcher: typeof fetch;
    inspect(owner: ReturnType<typeof validateProductionOwnerUrl>): Promise<T>;
  },
): Promise<T> {
  if (input.args.length !== 1 || input.args[0] !== 'preflight'
    || input.authorization !== PRODUCTION_PREFLIGHT_ALLOW) {
    throw new ProductionPreflightError('authorization');
  }
  await verifyLocalProductionMigrations(input.migrationsDirectory);
  return dependencies.inspect(await prepareProductionTarget(PRODUCTION_TARGET.role, dependencies));
}

export async function prepareProductionTarget(
  role: ProductionInspectionRole,
  dependencies: { readSecret(service: string): string; fetcher: typeof fetch },
  { requireInitialRoles = false } = {},
) {
  function credential(service: string, category: 'ownerCredential' | 'migrationCredential' | 'apiCredential'): string {
    try {
      const value = dependencies.readSecret(service);
      if (value) return value;
    } catch {
      // Keychain errors are never forwarded.
    }
    throw new ProductionPreflightError(category);
  }
  const owner = role === PRODUCTION_TARGET.role;
  const connection = validateProductionDirectUrl(
    owner ? credential(PRODUCTION_OWNER_SERVICE, 'ownerCredential')
      : credential(PRODUCTION_MIGRATION_SERVICE, 'migrationCredential'),
    role,
  );
  const apiKey = credential(PRODUCTION_METADATA_KEYCHAIN_SERVICE, 'apiCredential');
  if (!/^[\x21-\x7e]+$/u.test(apiKey)) throw new ProductionPreflightError('apiCredential');
  const metadata = await fetchProductionMetadata(apiKey, dependencies.fetcher, requireInitialRoles);
  verifyProductionMetadata(metadata);
  if (requireInitialRoles && (!Array.isArray(metadata.roles) || metadata.roles.length !== 1
    || metadata.roles[0]?.name !== PRODUCTION_TARGET.role || metadata.roles[0].branch_id !== PRODUCTION_TARGET.branch)) {
    throw new ProductionPreflightError('initialRoles');
  }
  return connection;
}
