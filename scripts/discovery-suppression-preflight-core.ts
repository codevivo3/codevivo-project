import { createHash } from 'node:crypto';
import { DiscoveryKeychainError } from './discovery-keychain';
import {
  PERMANENT_VALIDATION_APPLIED_MIGRATIONS,
  PERMANENT_VALIDATION_PENDING_MIGRATION,
  PERMANENT_VALIDATION_PROJECT_ID,
  PERMANENT_VALIDATION_BRANCH_NAME,
  PERMANENT_VALIDATION_BRANCH_ID,
  PERMANENT_VALIDATION_PARENT_BRANCH_ID,
  PERMANENT_VALIDATION_PARENT_BRANCH_NAME,
  PERMANENT_VALIDATION_ENDPOINT_ID,
  PERMANENT_VALIDATION_REGION_ID,
  PERMANENT_VALIDATION_DATABASE,
  PERMANENT_VALIDATION_DIRECT_HOST,
  PERMANENT_VALIDATION_POOLED_HOST,
  PERMANENT_VALIDATION_KEYCHAIN_SERVICES,
} from './discovery-permanent-validation-preflight-core';
import {
  PHASE2_KEYCHAIN_SERVICES,
  PHASE2_MINIMUM_LIFETIME_MS,
} from './discovery-phase2-validation-core';

export const SUPPRESSION_TARGET = {
  project: 'round-tree-42808727',
  name: 'discovery-v1-suppression-test',
  branch: 'br-square-math-bahpb3m8',
  parent: 'br-winter-block-bagymuuk',
  endpoint: 'ep-old-unit-ba99z2ut',
  region: 'aws-eu-central-1',
  database: 'neondb',
  direct: 'ep-old-unit-ba99z2ut.c-8.eu-central-1.aws.neon.tech',
  pooled: 'ep-old-unit-ba99z2ut-pooler.c-8.eu-central-1.aws.neon.tech',
} as const;
export const SUPPRESSION_AUTHORIZATION = 'discovery-v1-suppression-test-read-only-preflight';
type Target = { [K in keyof typeof SUPPRESSION_TARGET]: string };
export const CONCURRENCY_TARGET = Object.freeze({
  project: 'round-tree-42808727',
  name: 'discovery-v1-concurrency-test',
  branch: 'br-soft-unit-balupj6f',
  parent: 'br-winter-block-bagymuuk',
  endpoint: 'ep-ancient-sun-bai79yp5',
  region: 'aws-eu-central-1',
  database: 'neondb',
  direct: 'ep-ancient-sun-bai79yp5.c-8.eu-central-1.aws.neon.tech',
  pooled: 'ep-ancient-sun-bai79yp5-pooler.c-8.eu-central-1.aws.neon.tech',
} satisfies Target);
export const PERMANENT_SUPPRESSION_TARGET = Object.freeze({
  project: PERMANENT_VALIDATION_PROJECT_ID,
  name: PERMANENT_VALIDATION_BRANCH_NAME,
  branch: PERMANENT_VALIDATION_BRANCH_ID,
  parent: PERMANENT_VALIDATION_PARENT_BRANCH_ID,
  endpoint: PERMANENT_VALIDATION_ENDPOINT_ID,
  region: PERMANENT_VALIDATION_REGION_ID,
  database: PERMANENT_VALIDATION_DATABASE,
  direct: PERMANENT_VALIDATION_DIRECT_HOST,
  pooled: PERMANENT_VALIDATION_POOLED_HOST,
} satisfies Target);
const ROLES = {
  migration: 'codevivo_discovery_migration',
  admin: 'codevivo_discovery_admin',
  runtime: 'codevivo_discovery_runtime',
} as const;
const SERVICES = {
  migration: 'codevivo.discovery.suppression-test.migration.database-url',
  admin: 'codevivo.discovery.suppression-test.admin.database-url',
  runtime: 'codevivo.discovery.suppression-test.runtime.database-url',
} as const;
type Kind = keyof typeof ROLES;
const KINDS = ['migration', 'admin', 'runtime'] as const;
const APPLIED = [
  ...PERMANENT_VALIDATION_APPLIED_MIGRATIONS,
  PERMANENT_VALIDATION_PENDING_MIGRATION,
] as const;
const PENDING = '0005_discovery_notification_suppression.sql';
const PINNED = {
  [PERMANENT_VALIDATION_PENDING_MIGRATION]: '8d4114d3b7a6ef67832abe89e6d966fae3df673bf0fdeabed26aa13b35275757',
  [PENDING]: '1e0d80062c820a3b396c2eafd74e9409412ef90101be3ce3d1f9ee14ab951ea5',
};
export const SUPPRESSION_REFERENCES = Object.freeze(['CV-2026-987BBC7F3465', 'CV-2026-10E9DC03CC72']);
export const CONCURRENCY_ISOLATION_REASON = 'Stage A.5.2.C disposable concurrency queue isolation';

type Row = Record<string, unknown>;
type IsolatedQueue = boolean | 'permanent';
export type SuppressionConnection = {
  host: string;
  database: string;
  user: string;
  password: string;
};
export type SuppressionClient = {
  host: string;
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>;
  end(): Promise<void>;
};
export type SuppressionDependencies = {
  readSecret(service: string): string;
  readMigration(file: string): Promise<Uint8Array>;
  fetch: typeof fetch;
  client(connection: SuppressionConnection): SuppressionClient;
  now?: () => number;
};

function assert(condition: unknown, failure: string): asserts condition {
  if (!condition) throw new Error(`Suppression preflight: ${failure}`);
}

function connection(kind: Kind, raw: string, target: Target): SuppressionConnection {
  const url = new URL(raw);
  const host = kind === 'runtime' ? target.pooled : target.direct;
  const user = decodeURIComponent(url.username);
  const database = decodeURIComponent(url.pathname.slice(1));
  const password = decodeURIComponent(url.password);
  assert(
    ['postgres:', 'postgresql:'].includes(url.protocol)
    && url.hostname === host && (!url.port || url.port === '5432') && !url.hash
    && user === ROLES[kind] && database === target.database && password
    && [...url.searchParams].every(([key, value]) =>
      (key === 'sslmode' && ['require', 'verify-full'].includes(value))
      || (key === 'channel_binding' && value === 'require'))
    && url.searchParams.getAll('sslmode').length <= 1
    && url.searchParams.getAll('channel_binding').length <= 1,
    'credential target mismatch',
  );
  return { host, user, database, password };
}

function isExpirationTimestamp(expires: unknown): expires is string {
  return typeof expires === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$/u.test(expires)
    && Number.isFinite(Date.parse(expires));
}

export function lifetime(expires: unknown, now: number): asserts expires is string {
  assert(isExpirationTimestamp(expires)
    && Date.parse(expires) - now >= PHASE2_MINIMUM_LIFETIME_MS,
  'insufficient branch lifetime');
}

class MetadataError extends Error {}

function requireMetadata(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new MetadataError(detail);
}

async function targetMetadata(apiKey: string, request: typeof fetch, now: number, TARGET: Target) {
  requireMetadata(apiKey.trim(), 'empty API credential');
  const base = `https://console.neon.tech/api/v2/projects/${TARGET.project}`;
  async function get(resource: 'project' | 'branch' | 'parent' | 'endpoint', path: string, field: string) {
    let response: Response;
    try {
      response = await request(base + path, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
      });
    } catch (error) {
      throw new MetadataError(`${resource} request ${error instanceof Error && error.name === 'TimeoutError'
        ? 'timed out' : 'failed'}`);
    }
    if (!response.ok) {
      const status = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599
        ? ` (HTTP ${response.status})` : '';
      throw new MetadataError(`${resource} lookup failed${status}`);
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new MetadataError(`${resource} response is invalid JSON`);
    }
    const record = data && typeof data === 'object' ? (data as Row)[field] : undefined;
    requireMetadata(record && typeof record === 'object' && !Array.isArray(record),
      `${resource} metadata missing`);
    return record as Row;
  }
  const project = await get('project', '', 'project');
  requireMetadata(project.id === TARGET.project, 'project ID mismatch');
  requireMetadata(project.region_id === TARGET.region, 'project region mismatch');
  const branch = await get('branch', `/branches/${TARGET.branch}`, 'branch');
  requireMetadata(branch.id === TARGET.branch, 'branch ID mismatch');
  requireMetadata(branch.name === TARGET.name, 'branch name mismatch');
  requireMetadata(branch.parent_id === TARGET.parent, 'branch parent ID mismatch');
  let expiresAt: string | null;
  const permanent = TARGET === PERMANENT_SUPPRESSION_TARGET;
  if (permanent) {
    requireMetadata(branch.expires_at == null, 'permanent branch unexpectedly has an expiration');
    expiresAt = null;
  } else {
    requireMetadata(branch.expires_at != null, 'branch expiration missing');
    requireMetadata(isExpirationTimestamp(branch.expires_at), 'branch expiration invalid');
    requireMetadata(Date.parse(branch.expires_at) > now, 'branch expired');
    requireMetadata(Date.parse(branch.expires_at) - now >= PHASE2_MINIMUM_LIFETIME_MS,
      'branch has less than two hours remaining');
    expiresAt = branch.expires_at;
  }
  const parent = await get('parent', `/branches/${TARGET.parent}`, 'branch');
  requireMetadata(parent.id === TARGET.parent, 'parent branch ID mismatch');
  requireMetadata(parent.name === (permanent ? PERMANENT_VALIDATION_PARENT_BRANCH_NAME : 'discovery-validation'),
    'parent branch name mismatch');
  const endpoint = await get('endpoint', `/endpoints/${TARGET.endpoint}`, 'endpoint');
  requireMetadata(endpoint.id === TARGET.endpoint, 'endpoint ID mismatch');
  requireMetadata(endpoint.branch_id === TARGET.branch, 'endpoint branch ID mismatch');
  requireMetadata(endpoint.region_id === TARGET.region, 'endpoint region mismatch');
  requireMetadata(endpoint.type === 'read_write', 'endpoint type mismatch');
  requireMetadata(endpoint.host === TARGET.direct, 'endpoint host mismatch');
  return expiresAt;
}

const REQUIRED_OBJECTS_SQL = `
  SELECT
    to_regnamespace('discovery') IS NOT NULL AND to_regnamespace('contact') IS NOT NULL
    AND to_regclass('discovery.invitations') IS NOT NULL
    AND to_regclass('discovery.sessions') IS NOT NULL
    AND to_regclass('discovery.project_briefs') IS NOT NULL
    AND to_regclass('discovery.notification_outbox') IS NOT NULL
    AND to_regclass('discovery.schema_migrations') IS NOT NULL
    AND to_regclass('discovery.invitation_inquiry_links') IS NOT NULL
    AND to_regclass('contact.contacts') IS NOT NULL
    AND to_regclass('contact.inquiries') IS NOT NULL
    AND to_regclass('contact.notification_outbox') IS NOT NULL
    AND to_regclass('contact.privacy_notice_versions') IS NOT NULL
    AND to_regprocedure('discovery.submit_project_brief(bytea,bigint,uuid,bytea,jsonb,varchar,text,text,uuid)') IS NOT NULL
    AND to_regprocedure('discovery.claim_notification_events(integer,timestamptz,integer)') IS NOT NULL
    AND to_regprocedure('discovery.mark_notification_delivered(uuid,integer,text)') IS NOT NULL
    AND to_regprocedure('discovery.mark_notification_failed(uuid,integer,text,timestamptz)') IS NOT NULL
    AND to_regprocedure('discovery.suppress_notification_event(text,text)') IS NULL
    AS ready
`;

export async function verifySuppressionSession(
  client: SuppressionClient, target: SuppressionConnection, mode: 'on' | 'off',
) {
  const identity = await client.query(`
      SELECT current_database() AS database, current_user AS role,
        session_user AS login, current_setting('transaction_read_only') AS read_only
    `);
  const row = identity.rows[0];
  assert(identity.rows.length === 1 && row?.database === target.database
    && row.role === target.user && row.login === target.user
    && row.read_only === mode, 'database identity or transaction mode mismatch');
}

export async function readSuppressionEvidence(
  client: SuppressionClient, applied = false, isolated: IsolatedQueue = false,
) {
  if (!applied) {
    const objects = await client.query(REQUIRED_OBJECTS_SQL);
    assert(objects.rows[0]?.ready === true, 'unexpected database objects');
  }
    const migrations = await client.query(
      'SELECT version, checksum FROM discovery.schema_migrations ORDER BY version',
    );
    const counts = await client.query(`
      SELECT
        (SELECT count(*)::int FROM discovery.invitations) AS invitations,
        (SELECT count(*)::int FROM discovery.project_briefs) AS briefs,
        (SELECT count(*)::int FROM discovery.project_briefs WHERE state = 'submitted') AS submitted,
        count(*)::int AS outbox,
        (count(*) FILTER (WHERE delivery_status = 'pending'))::int AS pending
      FROM discovery.notification_outbox
    `);
    const inherited = await client.query(`
      SELECT briefs.submission_reference AS reference,
        briefs.state = 'submitted' AND invitations.revoked_at IS NOT NULL
        AND outbox.delivery_status = $2 AND outbox.attempt_count = 0
        AND outbox.last_attempt_at IS NULL AND outbox.next_attempt_at IS NULL
        AND outbox.delivered_at IS NULL AND outbox.last_error IS NULL
        AND outbox.provider_message_id IS NULL
        ${isolated ? `AND ${isolated === 'permanent'
          ? "length(btrim(outbox.suppression_reason)) BETWEEN 1 AND 500"
          : 'outbox.suppression_reason = $3'}
          AND outbox.suppressed_at IS NOT NULL
          AND outbox.suppressed_by_role = 'codevivo_discovery_admin'` : ''} AS intact
        ${isolated === 'permanent' ? `,
          jsonb_typeof(briefs.answers) = 'object' AND briefs.answers <> '{}'::jsonb AS brief_answers_present,
          to_char(outbox.suppressed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS suppressed_at,
          outbox.suppressed_by_role,
          outbox.suppression_reason ~* '(synthetic|acceptance|fixture|test)' AS test_reason` : ''}
      FROM discovery.project_briefs AS briefs
      JOIN discovery.invitations AS invitations ON invitations.id = briefs.invitation_id
      JOIN discovery.notification_outbox AS outbox ON outbox.brief_id = briefs.id
      WHERE briefs.submission_reference = ANY($1::text[])
        AND outbox.event_type = 'project_brief_submitted'
    `, isolated === true ? [SUPPRESSION_REFERENCES, 'suppressed', CONCURRENCY_ISOLATION_REASON]
      : [SUPPRESSION_REFERENCES, isolated ? 'suppressed' : 'pending']);
    return { migrations: migrations.rows, counts: counts.rows, inherited: inherited.rows };
}

async function readOnly(
  client: SuppressionClient, target: SuppressionConnection, inspect: boolean, applied: boolean, isolated: IsolatedQueue,
) {
  assert(client.host === target.host, 'driver hostname mismatch');
  let began = false;
  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    began = true;
    await verifySuppressionSession(client, target, 'on');
    if (inspect) return await readSuppressionEvidence(client, applied, isolated);
  } finally {
    try {
      if (began) await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  }
}

export async function runSuppressionPreflight(
  argv: string[], authorization: string | undefined, dependencies: SuppressionDependencies,
) {
  assert(argv.length === 1 && argv[0] === 'preflight'
    && authorization === SUPPRESSION_AUTHORIZATION,
  'explicit read-only preflight authorization required');
  const { expiresAt, baseline } = await prepareSuppressionPreflight(dependencies);
  return { expiresAt, baseline, claimTestsAuthorized: false };
}

export function verifySuppressionHistory(
  migrations: Row[], hashes: ReadonlyMap<string, string>, applied: boolean,
) {
  const files = applied ? [...APPLIED, PENDING] : APPLIED;
  assert(migrations.length === files.length
    && files.every((file) => migrations.filter((item) =>
      item.version === file && item.checksum === hashes.get(file)).length === 1),
  'migration history mismatch');
}

export function verifySuppressionBaseline(
  evidence: Awaited<ReturnType<typeof readSuppressionEvidence>>, isolated = false, allowOneShotFixture = false,
) {
  const references = SUPPRESSION_REFERENCES;
  const counts = evidence.counts[0];
  assert(evidence.counts.length === 1
    && ['invitations', 'briefs', 'submitted', 'outbox', 'pending'].every((key) =>
      typeof counts?.[key] === 'number' && Number.isSafeInteger(counts[key])
      && counts[key] >= 0)
    && (allowOneShotFixture
      ? isolated && counts.outbox === references.length + 1 && Number(counts.pending) <= 1
      : counts.pending === (isolated ? 0 : references.length))
    && Number(counts.submitted) >= references.length
    && Number(counts.briefs) >= Number(counts.submitted)
    && Number(counts.invitations) >= Number(counts.briefs)
    && Number(counts.outbox) >= Number(counts.pending)
    && evidence.inherited.length === references.length
    && references.every((reference) => evidence.inherited.filter((item) =>
      item.reference === reference && item.intact === true).length === 1),
  'inherited record mismatch');
  return {
    invitations: Number(counts.invitations), briefs: Number(counts.briefs),
    submitted: Number(counts.submitted), outbox: Number(counts.outbox),
    pending: Number(counts.pending),
  };
}

export async function prepareSuppressionPreflight(
  dependencies: SuppressionDependencies, applied = false,
) {
  const result = await preparePinned(dependencies, SUPPRESSION_TARGET, applied, false);
  assert(result.expiresAt !== null, 'disposable expiration missing');
  return { ...result, expiresAt: result.expiresAt };
}

export async function prepareConcurrencyPreflight(
  dependencies: SuppressionDependencies, state: 'pending' | 'applied' | 'isolated',
) {
  const result = await preparePinned(dependencies, CONCURRENCY_TARGET, state !== 'pending', state === 'isolated');
  assert(result.expiresAt !== null, 'disposable expiration missing');
  return { ...result, expiresAt: result.expiresAt };
}

export async function preparePermanentSuppressionPreflight(dependencies: SuppressionDependencies) {
  return preparePinned(dependencies, PERMANENT_SUPPRESSION_TARGET, false, false);
}

export async function preparePermanentSuppressionVerification(
  dependencies: SuppressionDependencies, allowOneShotFixture = false,
) {
  return preparePinned(dependencies, PERMANENT_SUPPRESSION_TARGET, true, 'permanent', allowOneShotFixture);
}

async function preparePinned(
  dependencies: SuppressionDependencies, target: Target, applied: boolean, isolated: IsolatedQueue,
  allowOneShotFixture = false,
) {
  let stage = 'local migration checksums';
  try {
    const hashes = new Map<string, string>();
    let sql = '';
    for (const file of [...APPLIED, PENDING]) {
      const bytes = Buffer.from(await dependencies.readMigration(file));
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (file === PENDING) sql = bytes.toString('utf8');
      hashes.set(file, digest);
    }
    for (const [file, digest] of Object.entries(PINNED)) {
      assert(hashes.get(file) === digest, 'local checksum mismatch');
    }
    stage = 'Neon API metadata or expiration';
    const now = dependencies.now ?? Date.now;
    let apiKey: string;
    try {
      apiKey = dependencies.readSecret(PHASE2_KEYCHAIN_SERVICES.apiKey);
    } catch (error) {
      throw new MetadataError(`API credential lookup failed${error instanceof DiscoveryKeychainError
        ? ` (${error.category})` : ''}`);
    }
    const expiresAt = await targetMetadata(
      apiKey, dependencies.fetch, now(), target,
    );
    stage = 'isolated Keychain credentials or URL targets';
    const permanent = target === PERMANENT_SUPPRESSION_TARGET;
    const connections = KINDS.map((kind) => {
      const service = permanent ? PERMANENT_VALIDATION_KEYCHAIN_SERVICES[kind]
        : target === CONCURRENCY_TARGET
          ? `codevivo.discovery.concurrency-test.${kind}.database-url` : SERVICES[kind];
      return connection(kind, dependencies.readSecret(service), target);
    });

    let baseline;
    let inherited: Row[] = [];
    for (const [index, kind] of KINDS.entries()) {
      stage = `${kind} branch lifetime`;
      if (!permanent) lifetime(expiresAt, now());
      stage = `${kind} database identity or read-only checks`;
      const target = connections[index];
      const evidence = await readOnly(dependencies.client(target), target, kind === 'migration', applied, isolated);
      if (!evidence) continue;

      stage = 'recorded migration history';
      verifySuppressionHistory(evidence.migrations, hashes, applied);

      stage = 'inherited records and pending outbox';
      baseline = verifySuppressionBaseline(evidence, Boolean(isolated), allowOneShotFixture);
      inherited = evidence.inherited;
    }
    assert(baseline, 'missing baseline');
    return {
      expiresAt, baseline, migration: connections[0], admin: connections[1],
      runtime: connections[2], hashes, inherited,
      file: PENDING, checksum: PINNED[PENDING], sql,
    };
  } catch (error) {
    const detail = error instanceof MetadataError ? ` (${error.message})` : '';
    throw new Error(`Suppression preflight failed: ${stage}${detail}`);
  }
}
