import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  applyRepositoryMigration, inMigrationTransaction, migrationLedgerSql, migrationLockKey,
} from './db-migration-transaction.mjs';
import {
  CONTACT_MIGRATION_0006, prepareProductionTarget, ProductionPreflightError, PRODUCTION_MIGRATIONS, PRODUCTION_MIGRATION_ROLE,
  PRODUCTION_TARGET,
} from './discovery-production-preflight-core';
import {
  inspectProductionSnapshot, productionLocalTimeouts, type ProductionInspectionClient,
} from './discovery-production-preflight-inspection';
import { productionBootstrapChecksum as bootstrapHash } from './discovery-production-recovery-evidence';

const migrationFiles = Object.keys(PRODUCTION_MIGRATIONS);
const appRoles = [
  PRODUCTION_MIGRATION_ROLE, 'codevivo_discovery_admin',
  'codevivo_discovery_runtime', 'codevivo_contact_runtime',
] as const;
const actionAuthorization = {
  bootstrap: 'discovery-production-bootstrap',
  migrate: 'discovery-production-migrate-0001-0005',
  'migrate-contact-0006': 'discovery-production-migrate-contact-0006',
  'prepare-contact-0006-approval': 'discovery-production-prepare-contact-0006-approval',
  'verify-bootstrap': 'discovery-production-verify-bootstrap-read-only',
  'verify-migrations': 'discovery-production-verify-migrations-read-only',
  'verify-contact-0006': 'discovery-production-verify-contact-0006-read-only',
} as const;
type Action = keyof typeof actionAuthorization;
type Snapshot = Awaited<ReturnType<typeof inspectProductionSnapshot>>;
type Migration = { file: string; checksum: string; sql: string };

export class ProductionChangeError extends Error {
  constructor(readonly diagnostic: string) { super(diagnostic); }
}

export function productionChangeFailure(error: unknown): string {
  const reason = error instanceof ProductionChangeError ? error.diagnostic
    : error instanceof ProductionPreflightError ? error.message
      : 'target check or read-only verification failed';
  return `PRODUCTION_CHANGE_BLOCKED ${reason}`;
}

function requireEvidence(condition: unknown, diagnostic: string): asserts condition {
  if (!condition) throw new ProductionChangeError(diagnostic);
}

export function parseProductionChange(args: string[], authorization?: string, recoveryDirectory?: string): Action {
  const action = args[0] as Action;
  requireEvidence(args.length === 1 && Object.hasOwn(actionAuthorization, action)
    && authorization === actionAuthorization[action], 'explicit action-specific Production authorization required');
  if ((action === 'bootstrap' || action === 'migrate' || action === 'migrate-contact-0006'
    || action === 'prepare-contact-0006-approval') && !recoveryDirectory) {
    throw new ProductionChangeError('Stage B.4 recovery approval and verified receipt binding are required');
  }
  return action;
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export async function readPinnedProductionBootstrap(file: string) {
  return parsePinnedProductionBootstrap(await readFile(file, 'utf8'));
}

export function parsePinnedProductionBootstrap(source: string) {
  const start = '\\set ON_ERROR_STOP on\n\nBEGIN;\n';
  const end = '\nCOMMIT;\n';
  requireEvidence(sha256(source) === bootstrapHash && source.startsWith(start)
    && source.indexOf(end) > start.length, 'bootstrap source checksum or envelope mismatch');
  // Keep the entire version-controlled SQL body. The caller owns its transaction
  // so it can validate the result before committing.
  return source.slice(start.length, source.indexOf(end));
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item);
}

export function productionSnapshotFingerprint(snapshot: Snapshot) {
  const { identity, ...evidence } = snapshot;
  return sha256(stableJson({
    target: PRODUCTION_TARGET, bootstrapHash, migrations: PRODUCTION_MIGRATIONS,
    database: identity.database, version: identity.version, evidence,
  }));
}

export function productionUnrelatedFingerprint(snapshot: Snapshot) {
  const objects = snapshot.objects.filter(({ name }) => name === 'neondb'
    || name === 'public' || name.startsWith('public.'))
    .map(({ effective_grants, ...object }) => ({
      ...object, effective_grants: Object.fromEntries(Object.entries(effective_grants)
        .filter(([role]) => !appRoles.some((applicationRole) => applicationRole === role))),
    }));
  const owner = snapshot.roleEvidence.find(({ name }) => name === PRODUCTION_TARGET.role);
  return sha256(stableJson({
    objects, namespaces: snapshot.unrecognizedNamespaces,
    owner: owner && { ...owner, memberships: owner.memberships.filter(({ role }) =>
      !appRoles.some((applicationRole) => applicationRole === role)) },
  }));
}

export function verifyProductionBootstrapCandidate(snapshot: Snapshot) {
  requireEvidence(snapshot.assessment.bootstrap === 'bootstrap-candidate'
    && snapshot.assessment.missingRoles.length === appRoles.length
    && snapshot.assessment.missingSchemas.length === 2
    && snapshot.roleEvidence.some((role) => role.name === PRODUCTION_TARGET.role && role.create_role)
    && !snapshot.migrations.ledgerPresent && snapshot.migrations.applied.length === 0
    && snapshot.migrations.pending.length === migrationFiles.length
    && snapshot.counts.every(({ status }) => status === 'absent'),
  'approved empty pre-bootstrap state or owner privileges mismatch');
}

export function verifyProductionBootstrapGrants(snapshot: Snapshot) {
  const owner = snapshot.roleEvidence.find(({ name }) => name === PRODUCTION_TARGET.role);
  requireEvidence(snapshot.assessment.bootstrap === 'verify-existing-grants'
    && owner && owner.memberships.every(({ role, inherit, setRole }) =>
      !appRoles.some((applicationRole) => applicationRole === role) || (!inherit && !setRole))
    && appRoles.every((role) => snapshot.roleEvidence.some((entry) =>
      entry.name === role && entry.login && entry.inherit && entry.memberships.length === 0
      && entry.database_grants.includes('CONNECT'))),
  'bootstrap role attributes, memberships or database ACL drift');
  for (const [schema, runtime] of [['discovery', appRoles[2]], ['contact', appRoles[3]]]) {
    const object = snapshot.objects.find(({ kind, name }) => kind === 'schema' && name === schema);
    requireEvidence(object?.owner === PRODUCTION_MIGRATION_ROLE, 'bootstrap schema ownership drift');
    for (const role of appRoles) {
      const expected = role === PRODUCTION_MIGRATION_ROLE ? ['CREATE', 'USAGE']
        : role === appRoles[1] || role === runtime ? ['USAGE'] : [];
      requireEvidence(stableJson(object.effective_grants[role]) === stableJson(expected),
        'bootstrap schema ACL drift');
    }
  }
}

export function verifyProductionMigrationState(snapshot: Snapshot, applied: number) {
  verifyProductionBootstrapGrants(snapshot);
  requireEvidence(snapshot.migrations.ledgerPresent === (applied > 0)
    && snapshot.migrations.applied.length === applied
    && snapshot.migrations.pending.length === migrationFiles.length - applied
    && snapshot.counts.every(({ status, total }) =>
      status === 'absent' || (status === 'counted' && total === '0')),
  'unexpected migration history or application records');
}

export function assertProductionFingerprint(actual: string, expected: string | undefined) {
  requireEvidence(expected && /^[a-f0-9]{64}$/u.test(expected) && actual === expected,
    'approved Production baseline fingerprint mismatch');
}

function verifyPreparedMigrations(migrations: Migration[]) {
  requireEvidence(migrations.length === migrationFiles.length && migrations.every(({ file, checksum, sql }, index) =>
    file === migrationFiles[index] && checksum === PRODUCTION_MIGRATIONS[file as keyof typeof PRODUCTION_MIGRATIONS]
    && sha256(sql) === checksum), 'unexpected local migration set or checksum');
}

type ChangeInput =
  | { action: 'bootstrap'; bootstrapSource: string }
  | { action: 'migrate'; migrations: Migration[] }
  | { action: 'migrate-contact-0006'; migration: Migration };

const nameColumns = [
  ['contact.contacts', 'first_name', true],
  ['contact.contacts', 'last_name', true],
  ['contact.inquiries', 'submitted_first_name', false],
  ['contact.inquiries', 'submitted_last_name', false],
] as const;

export async function verifyContact0006State(client: ProductionInspectionClient, snapshot: Snapshot) {
  verifyProductionBootstrapGrants(snapshot);
  requireEvidence(snapshot.migrations.ledgerPresent && snapshot.migrations.applied.length === 6
    && snapshot.migrations.applied[5]?.version === CONTACT_MIGRATION_0006.file
    && snapshot.migrations.applied[5]?.checksum === CONTACT_MIGRATION_0006.checksum
    && snapshot.migrations.pending.length === 0, 'unexpected Contact migration history');
  for (const [relation, field, writable] of nameColumns) {
    const column = snapshot.columns.find((item) => item.relation === relation && item.column === field);
    const grants = column?.effective_grants.codevivo_contact_runtime ?? [];
    requireEvidence(column?.column_type === 'text' && grants.includes('INSERT') && grants.includes('SELECT')
      && grants.includes('UPDATE') === writable, 'unexpected Contact structured name grants');
  }
  const check = await client.query<{ passed: boolean }>(`
    SELECT count(*) = 2 AND bool_and(convalidated AND contype = 'c') AS passed
    FROM pg_catalog.pg_constraint
    WHERE (conrelid = 'contact.contacts'::regclass AND conname = 'contacts_structured_name_valid')
       OR (conrelid = 'contact.inquiries'::regclass AND conname = 'inquiries_structured_name_valid')
  `);
  requireEvidence(check.rows[0]?.passed === true, 'Contact structured name constraints unavailable');
}

function withoutContact0006(snapshot: Snapshot): Snapshot {
  return {
    ...snapshot,
    migrations: { ...snapshot.migrations, applied: snapshot.migrations.applied.slice(0, 5) },
    objects: snapshot.objects.filter(({ name }) => name !== 'contact.clear_stale_contact_name_parts()')
      .map((object) => object.name === 'contact.contacts' ? {
        ...object, enabled_triggers: object.enabled_triggers?.filter((name) =>
          name !== 'contacts_clear_stale_name_parts') ?? null,
      } : object),
    columns: snapshot.columns.filter(({ relation, column }) =>
      !nameColumns.some(([table, field]) => relation === table && column === field)),
  };
}

type ApprovedBaselines = { snapshotSha256: string; unrelatedSha256: string };
type PreparedChangeDependencies = Parameters<typeof prepareProductionTarget>[1] & {
  client(connection: Awaited<ReturnType<typeof prepareProductionTarget>>):
    ProductionInspectionClient & { host: string };
  beforeFirstWrite: (client: ProductionInspectionClient, snapshot: Snapshot) => Promise<void>;
};

export async function executePreparedProductionChange(
  input: ChangeInput,
  baseline: ApprovedBaselines,
  dependencies: PreparedChangeDependencies,
) {
  const isBootstrap = input.action === 'bootstrap';
  const bootstrapSql = isBootstrap ? parsePinnedProductionBootstrap(input.bootstrapSource) : undefined;
  if (input.action === 'migrate') verifyPreparedMigrations(input.migrations);
  if (input.action === 'migrate-contact-0006') {
    const { file, checksum, sql } = input.migration;
    requireEvidence(file === CONTACT_MIGRATION_0006.file && checksum === CONTACT_MIGRATION_0006.checksum
      && sha256(sql) === checksum, 'unexpected Contact migration or checksum');
  }
  const contactOnly = input.action === 'migrate-contact-0006';
  const role = isBootstrap ? PRODUCTION_TARGET.role : PRODUCTION_MIGRATION_ROLE;
  const connection = await prepareProductionTarget(role, dependencies, { requireInitialRoles: isBootstrap });
  const client = dependencies.client(connection);
  let step = 'connection and migration lock';
  let commit = 'not-attempted';
  const acknowledged: string[] = [];
  let rollbackFailed = false;
  try {
    requireEvidence(client.host === connection.host, 'driver hostname mismatch');
    await client.connect();
    const lock = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint) AS locked', [migrationLockKey],
    );
    requireEvidence(lock.rows[0]?.locked === true, 'migration lock unavailable');
    const operations = input.action === 'bootstrap'
      ? [{ file: 'bootstrap', checksum: bootstrapHash, sql: bootstrapSql! }]
      : input.action === 'migrate-contact-0006' ? [input.migration] : input.migrations;
    let previousFingerprint = baseline.snapshotSha256;
    for (const [index, migration] of operations.entries()) {
      step = migration.file;
      commit = 'not-attempted';
      rollbackFailed = false;
      await inMigrationTransaction(client, async () => {
        await client.query(productionLocalTimeouts);
        const before = await inspectProductionSnapshot(client, role, 'off');
        assertProductionFingerprint(productionUnrelatedFingerprint(before), baseline.unrelatedSha256);
        assertProductionFingerprint(productionSnapshotFingerprint(before), previousFingerprint);
        if (isBootstrap) {
          verifyProductionBootstrapCandidate(before);
          await dependencies.beforeFirstWrite(client, before);
          await client.query(migration.sql);
        } else {
          verifyProductionMigrationState(before, contactOnly ? 5 : index);
          if (index === 0) {
            await dependencies.beforeFirstWrite(client, before);
            if (!contactOnly) await client.query(migrationLedgerSql);
          }
          await applyRepositoryMigration(client, migration);
        }
        const after = await inspectProductionSnapshot(client, role, 'off', PRODUCTION_TARGET.database, contactOnly);
        if (contactOnly) {
          await verifyContact0006State(client, after);
          assertProductionFingerprint(productionSnapshotFingerprint(withoutContact0006(after)), previousFingerprint);
        } else {
          verifyProductionMigrationState(after, isBootstrap ? 0 : index + 1);
        }
        assertProductionFingerprint(productionUnrelatedFingerprint(after), baseline.unrelatedSha256);
        previousFingerprint = productionSnapshotFingerprint(after);
      }, {
        begin: 'BEGIN ISOLATION LEVEL REPEATABLE READ READ WRITE',
        beforeCommit() { commit = 'sent'; },
        onRollbackFailure() { rollbackFailed = true; },
      });
      acknowledged.push(step);
      commit = 'acknowledged';
    }
    return { acknowledged, snapshotSha256: previousFingerprint };
  } catch (error) {
    const outcome = commit === 'sent' ? 'commit outcome uncertain'
      : rollbackFailed ? 'rollback outcome uncertain'
        : 'current commit not attempted';
    const reason = error instanceof ProductionChangeError ? ` (${error.diagnostic})`
      : error instanceof ProductionPreflightError ? ` (${error.message})` : '';
    throw new ProductionChangeError(
      `failed at ${step}${reason}; ${outcome}; prior acknowledged: ${acknowledged.join(', ') || 'none'}; inspect read-only before any retry`,
    );
  } finally {
    // Session teardown releases the lock, including after an uncertain commit.
    try { await client.end(); } catch { /* Do not replace the commit diagnostic. */ }
  }
}
