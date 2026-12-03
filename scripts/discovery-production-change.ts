import { resolve } from 'node:path';
import {
  assertProductionFingerprint, executePreparedProductionChange, parseProductionChange,
  productionChangeFailure, ProductionChangeError,
  productionSnapshotFingerprint, productionUnrelatedFingerprint, readPinnedProductionBootstrap,
  verifyProductionMigrationState,
} from './discovery-production-change-core';
import {
  loadProductionMigrations, prepareProductionTarget, PRODUCTION_MIGRATION_ROLE, PRODUCTION_TARGET,
  verifyLocalProductionMigrations,
} from './discovery-production-preflight-core';
import { inspectProductionReadOnly } from './discovery-production-preflight-inspection';
import {
  productionReadOnlyClient, productionReadOnlyDependencies,
} from './discovery-production-read-only-client';
import {
  claimProductionRecoveryApproval, loadProductionRecoveryApproval, recoveryCheck, RecoveryGateError,
} from './discovery-production-recovery-evidence';
import { lockedRecoveryCatalogFingerprints } from './discovery-production-recovery-core';
import { sameRecoveryTrust } from './discovery-production-recovery-governance';
import { readFile } from 'node:fs/promises';

async function main() {
  const directory = process.env.DISCOVERY_PRODUCTION_RECOVERY_DIR;
  const action = parseProductionChange(process.argv.slice(2), process.env.DISCOVERY_PRODUCTION_CHANGE_ALLOW, directory);
  if (action === 'bootstrap' || action === 'migrate') {
    if (!directory) throw new ProductionChangeError('verified recovery directory required');
    const approval = await loadProductionRecoveryApproval(directory, action);
    const migrations = await loadProductionMigrations(resolve('db/migrations'));
    const bootstrapSource = await readFile(resolve('db/bootstrap/roles.sql'), 'utf8');
    await readPinnedProductionBootstrap(resolve('db/bootstrap/roles.sql'));
    const report = await executePreparedProductionChange(
      action === 'bootstrap' ? { action, bootstrapSource } : { action, migrations },
      approval, {
        ...productionReadOnlyDependencies, client: productionReadOnlyClient,
        async beforeFirstWrite(client, snapshot) {
          try {
            const current = await loadProductionRecoveryApproval(directory, action);
            if (current.approvalSha256 !== approval.approvalSha256 || !sameRecoveryTrust(approval, current)) {
              throw new RecoveryGateError('recovery approval or trust changed after initial verification');
            }
            const catalog = await lockedRecoveryCatalogFingerprints(client, snapshot);
            recoveryCheck(catalog.roleEvidenceSha256 === current.roleEvidenceSha256
              && catalog.normalizedSha256 === current.normalizedSha256,
            'locked catalog or role evidence differs from the restored checkpoint');
            await claimProductionRecoveryApproval(current.approvalSha256, current);
          } catch (error) {
            throw new ProductionChangeError(error instanceof RecoveryGateError
              ? error.diagnostic : 'recovery evidence cannot be reverified');
          }
        },
      },
    );
    console.log(JSON.stringify({ action, ...report }, null, 2));
    return;
  }
  const unrelated = process.env.DISCOVERY_PRODUCTION_UNRELATED_SHA256;
  if (!unrelated || !/^[a-f0-9]{64}$/u.test(unrelated)) {
    throw new ProductionChangeError('approved pre-change unrelated baseline fingerprint required');
  }
  await verifyLocalProductionMigrations(resolve('db/migrations'));
  await readPinnedProductionBootstrap(resolve('db/bootstrap/roles.sql'));

  const role = action === 'verify-bootstrap' ? PRODUCTION_TARGET.role : PRODUCTION_MIGRATION_ROLE;
  const connection = await prepareProductionTarget(role, productionReadOnlyDependencies);
  const report = await inspectProductionReadOnly(productionReadOnlyClient(connection), role);
  verifyProductionMigrationState(report, action === 'verify-bootstrap' ? 0 : 5);
  assertProductionFingerprint(productionUnrelatedFingerprint(report), unrelated);
  const { project, branch, endpoint, region } = PRODUCTION_TARGET;
  console.log(JSON.stringify({
    status: 'verified', mode: 'read-only', action, project, branch, endpoint, region,
    snapshotSha256: productionSnapshotFingerprint(report), unrelatedSha256: unrelated, ...report,
  }, null, 2));
}

void main().catch((error: unknown) => {
  console.error(productionChangeFailure(error instanceof RecoveryGateError
    ? new ProductionChangeError(error.diagnostic) : error));
  process.exitCode = 1;
});
