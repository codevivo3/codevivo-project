import { resolve } from 'node:path';
import {
  createProductionBackup, parseRecoveryAction, productionRecoveryFailure, restoreProductionBackup,
} from './discovery-production-recovery-core';
import { readPinnedProductionBootstrap } from './discovery-production-change-core';
import { verifyLocalProductionMigrations } from './discovery-production-preflight-core';
import { type Checkpoint } from './discovery-production-recovery-evidence';
import { productionReadOnlyClient, productionReadOnlyDependencies } from './discovery-production-read-only-client';
import {
  dumpEncryptedDatabase, encryptRoleEvidence, productionRecoveryTools, restoreEncryptedDatabase,
  verifyAndReadBackupCatalog, verifyEncryptedRoleEvidence,
} from './discovery-production-recovery-tools';

async function main() {
  const action = parseRecoveryAction(process.argv.slice(2), process.env.DISCOVERY_PRODUCTION_RECOVERY_ALLOW);
  const directory = process.env.DISCOVERY_PRODUCTION_RECOVERY_DIR ?? '';
  const tools = productionRecoveryTools(process.env.DISCOVERY_PG18_BIN ?? '');
  await verifyLocalProductionMigrations(resolve('db/migrations'));
  await readPinnedProductionBootstrap(resolve('db/bootstrap/roles.sql'));
  const dependencies = {
    ...productionReadOnlyDependencies, client: productionReadOnlyClient,
    now: Date.now, toolVersion: tools.version,
    verifyRoles: verifyEncryptedRoleEvidence, encryptRoles: encryptRoleEvidence,
    verifyArchive: (file: string) => verifyAndReadBackupCatalog(tools, file),
  };
  const result = action === 'restore' || action === 'verify-restore'
    ? await restoreProductionBackup(directory, action, {
      ...dependencies, restore: (connection, dir, file, toc, checkpoint) =>
        restoreEncryptedDatabase(tools, connection, dir, file, toc, checkpoint),
    }) : await createProductionBackup(directory, action.slice('backup-'.length) as Checkpoint, {
      ...dependencies, dump: (connection, snapshot, file) => dumpEncryptedDatabase(tools, connection, snapshot, file),
    });
  console.log(JSON.stringify(result, null, 2));
}

let finished = false;
process.once('beforeExit', () => {
  if (finished) return;
  console.error('PRODUCTION_RECOVERY_BLOCKED process ended before writing verified evidence');
  process.exitCode = 1;
});

void main().then(() => {
  finished = true;
}).catch((error: unknown) => {
  finished = true;
  console.error(productionRecoveryFailure(error));
  process.exitCode = 1;
});
