import { spawnSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import {
  filterProviderManagedDefaultAcls, processPipeline, safeBaseEnvironment, withRecoveryUseListFile,
} from './discovery-recovery-executor';
import {
  recoveryCheck, restoreDatabase, sha256, type Checkpoint, type RestorePlan,
} from './discovery-production-recovery-evidence';

export type RecoveryConnection = {
  user: 'neondb_owner' | 'codevivo_discovery_migration';
  host: string; database: string; port: number; password: string;
};

const gpg = '/opt/homebrew/bin/gpg';
const timeoutMs = 120_000;
const gpgProcess = (args: string[]) => ({
  name: 'gpg' as const, command: gpg, args: ['--no-options', ...args], env: safeBaseEnvironment(),
});
const decrypt = (file: string) => gpgProcess(['--quiet', '--decrypt', '--output', '-', file]);

export function pg18ToolVersion(output: string, program: string) {
  const match = new RegExp(`^${program} \\(PostgreSQL\\) (18\\.\\d+)(?:\\s|$)`, 'u').exec(output);
  recoveryCheck(match, 'PostgreSQL 18 tools required');
  return match[1];
}

export function productionRecoveryTools(bin: string) {
  recoveryCheck(isAbsolute(bin), 'absolute PostgreSQL 18 bin directory required');
  const versions = ['pg_dump', 'pg_restore', 'psql'].map((program) => {
    const result = spawnSync(join(bin, program), ['--version'], {
      env: safeBaseEnvironment(), encoding: 'utf8', timeout: 5_000, maxBuffer: 8_192,
    });
    recoveryCheck(result.status === 0, 'PostgreSQL 18 tool not available');
    return pg18ToolVersion(result.stdout, program);
  });
  const result = spawnSync(gpg, ['--no-options', '--version'], { stdio: 'ignore', timeout: 5_000 });
  recoveryCheck(result.status === 0 && versions.every((version) => version === versions[0]),
    'matched PostgreSQL 18 tools and GnuPG required');
  return { dump: join(bin, 'pg_dump'), restore: join(bin, 'pg_restore'), psql: join(bin, 'psql'), version: versions[0] };
}

function postgresEnvironment(connection: RecoveryConnection, readOnly: boolean) {
  return {
    ...safeBaseEnvironment(), PGHOST: connection.host, PGPORT: String(connection.port),
    PGUSER: connection.user, PGDATABASE: connection.database, PGPASSWORD: connection.password,
    PGSSLMODE: 'verify-full', PGSSLROOTCERT: 'system', PGCHANNELBINDING: 'require',
    PGCONNECT_TIMEOUT: '8',
    PGOPTIONS: `-c default_transaction_read_only=${readOnly ? 'on' : 'off'} -c lock_timeout=5000 -c statement_timeout=100000`,
  };
}

export function validateExportedSnapshot(snapshot: unknown): asserts snapshot is string {
  recoveryCheck(typeof snapshot === 'string' && /^[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9]+$/u.test(snapshot),
    'invalid exported database snapshot');
}

export async function dumpEncryptedDatabase(tools: ReturnType<typeof productionRecoveryTools>,
  connection: RecoveryConnection, snapshot: string, file: string) {
  validateExportedSnapshot(snapshot);
  const oldMask = process.umask(0o077);
  try {
    await processPipeline({
      name: 'pg_dump', command: tools.dump,
      args: ['--format=custom', '--no-password', '--lock-wait-timeout=5s', `--snapshot=${snapshot}`],
      env: postgresEnvironment(connection, true),
    }, gpgProcess(['--symmetric', '--cipher-algo', 'AES256', '--compress-algo', 'none', '--output', file]), { timeoutMs });
  } finally { process.umask(oldMask); }
}

export function encryptRoleEvidence(file: string, evidence: string) {
  const oldMask = process.umask(0o077);
  try {
    const processInfo = gpgProcess(['--symmetric', '--cipher-algo', 'AES256', '--compress-algo', 'none', '--output', file]);
    const result = spawnSync(processInfo.command, processInfo.args, {
      env: processInfo.env, input: evidence, stdio: ['pipe', 'ignore', 'ignore'], timeout: timeoutMs,
    });
    recoveryCheck(result.status === 0, 'role evidence encryption failed');
  } finally { process.umask(oldMask); }
}

export function verifyEncryptedRoleEvidence(file: string, expected: string) {
  const processInfo = decrypt(file);
  const result = spawnSync(processInfo.command, processInfo.args, {
    env: processInfo.env, stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs,
    encoding: 'utf8', maxBuffer: 1024 * 1024,
  });
  recoveryCheck(result.status === 0 && sha256(result.stdout ?? '') === expected,
    'role evidence decryption or digest validation failed');
}

export async function verifyAndReadBackupCatalog(tools: ReturnType<typeof productionRecoveryTools>, file: string) {
  await processPipeline(decrypt(file), {
    name: 'sink', command: '/bin/cat', args: [], env: safeBaseEnvironment(),
  }, { timeoutMs });
  const toc = await processPipeline(decrypt(file), {
    name: 'pg_restore', command: tools.restore, args: ['--list'], env: safeBaseEnvironment(),
  }, { timeoutMs, captureConsumerStdout: true, acceptSuccessfulEarlyConsumer: true });
  recoveryCheck(toc.includes('TOC Entries:') && toc.includes('Format: CUSTOM') && !toc.includes('\0'),
    'unsupported or incomplete database archive catalog');
  return toc;
}

export function productionRestoreCatalog(toc: string, policy: RestorePlan['providerAcl']) {
  recoveryCheck(policy === 'none' || policy === 'neon-public-default-acls', 'unknown provider ACL review policy');
  const filtered = policy === 'neon-public-default-acls' ? filterProviderManagedDefaultAcls(toc) : toc;
  recoveryCheck(!filtered.split('\n').some((line) => !line.startsWith(';')
    && /\b(cloud_admin|neon_superuser|neon_replication)\b/u.test(line)), 'unreviewed provider-owned archive entry');
  return filtered;
}

export function postBootstrapRestoreTransaction(sql: string) {
  recoveryCheck(sql.trim().length > 0, 'post-bootstrap restore SQL missing');
  return `DO $ownership$
BEGIN
  IF current_database() <> 'codevivo_production_recovery'
     OR current_user <> 'neondb_owner' OR session_user <> 'neondb_owner'
     OR current_setting('server_version_num')::int / 10000 <> 18
     OR has_database_privilege('codevivo_discovery_migration', current_database(), 'CREATE')
     OR pg_has_role(current_user, 'codevivo_discovery_migration', 'SET')
     OR pg_has_role(current_user, 'codevivo_discovery_migration', 'USAGE')
     OR (SELECT count(*) FROM pg_auth_members
         WHERE roleid = 'codevivo_discovery_migration'::regrole AND member = current_user::regrole) <> 1
     OR NOT EXISTS (
       SELECT 1 FROM pg_auth_members WHERE roleid = 'codevivo_discovery_migration'::regrole
       AND member = current_user::regrole AND grantor <> current_user::regrole
       AND admin_option AND NOT inherit_option AND NOT set_option
     )
  THEN RAISE EXCEPTION 'unsafe post-bootstrap restore ownership prerequisites';
  END IF;
END
$ownership$;
GRANT codevivo_discovery_migration TO CURRENT_USER
  WITH SET TRUE, INHERIT TRUE GRANTED BY CURRENT_USER;
GRANT CREATE ON DATABASE codevivo_production_recovery TO codevivo_discovery_migration;
${sql}
REVOKE CREATE ON DATABASE codevivo_production_recovery FROM codevivo_discovery_migration;
REVOKE codevivo_discovery_migration FROM CURRENT_USER GRANTED BY CURRENT_USER;
DO $ownership$
BEGIN
  IF has_database_privilege('codevivo_discovery_migration', current_database(), 'CREATE')
     OR pg_has_role(current_user, 'codevivo_discovery_migration', 'SET')
     OR pg_has_role(current_user, 'codevivo_discovery_migration', 'USAGE')
     OR (SELECT count(*) FROM pg_auth_members
         WHERE roleid = 'codevivo_discovery_migration'::regrole AND member = current_user::regrole) <> 1
     OR NOT EXISTS (
       SELECT 1 FROM pg_auth_members WHERE roleid = 'codevivo_discovery_migration'::regrole
       AND member = current_user::regrole AND grantor <> current_user::regrole
       AND admin_option AND NOT inherit_option AND NOT set_option
     )
     OR (SELECT count(*) FROM pg_namespace WHERE nspname IN ('discovery','contact')
         AND nspowner = 'codevivo_discovery_migration'::regrole) <> 2
     OR EXISTS (
       SELECT 1 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
       WHERE n.nspname IN ('discovery','contact')
       AND (a.grantor <> n.nspowner OR a.is_grantable
         OR NOT (a.grantee = n.nspowner OR (
           a.privilege_type = 'USAGE' AND a.grantee IN (
             'codevivo_discovery_admin'::regrole,
             CASE WHEN n.nspname = 'discovery' THEN 'codevivo_discovery_runtime'::regrole
                  ELSE 'codevivo_contact_runtime'::regrole END
           )
         )))
     )
     OR NOT has_schema_privilege('codevivo_discovery_admin', 'discovery', 'USAGE')
     OR NOT has_schema_privilege('codevivo_discovery_admin', 'contact', 'USAGE')
     OR NOT has_schema_privilege('codevivo_discovery_runtime', 'discovery', 'USAGE')
     OR NOT has_schema_privilege('codevivo_contact_runtime', 'contact', 'USAGE')
  THEN RAISE EXCEPTION 'post-bootstrap restore ownership or privilege cleanup failed';
  END IF;
END
$ownership$;
`;
}

export async function restoreEncryptedDatabase(tools: ReturnType<typeof productionRecoveryTools>,
  connection: RecoveryConnection, directory: string, file: string, toc: string, checkpoint: Checkpoint) {
  await withRecoveryUseListFile(directory, toc, async (useList) => {
    const args = ['--exit-on-error', '--no-password', `--use-list=${useList}`];
    if (checkpoint === 'post-bootstrap' || checkpoint === 'initialized') {
      recoveryCheck(connection.database === restoreDatabase && connection.user === 'neondb_owner',
        'unsafe post-bootstrap restore connection');
      // Both upstream processes must succeed before psql sees any SQL. This
      // capture limit bounds this release checkpoint's SQL in memory, and
      // temporary ownership privileges never leave the restore transaction.
      const sql = await processPipeline(decrypt(file), {
        name: 'pg_restore', command: tools.restore, args: [...args, '--file=-'], env: safeBaseEnvironment(),
      }, { timeoutMs, captureConsumerStdout: true });
      const result = spawnSync(tools.psql, [
        '-X', '--quiet', '--single-transaction', '--no-password', '--set=ON_ERROR_STOP=1', '--file=-',
      ], {
        input: postBootstrapRestoreTransaction(sql), env: postgresEnvironment(connection, false),
        stdio: ['pipe', 'ignore', 'ignore'], timeout: timeoutMs,
      });
      recoveryCheck(result.status === 0, 'post-bootstrap restore transaction failed');
      return;
    }
    await processPipeline(decrypt(file), {
      name: 'pg_restore', command: tools.restore,
      args: [...args, '--single-transaction', `--dbname=${connection.database}`],
      env: postgresEnvironment(connection, false),
    }, { timeoutMs });
  });
}
