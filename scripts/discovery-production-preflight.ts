import { resolve } from 'node:path';
import {
  productionPreflightFailure, PRODUCTION_TARGET, runProductionReadOnlyPreflight,
} from './discovery-production-preflight-core';
import { inspectProductionReadOnly } from './discovery-production-preflight-inspection';
import {
  productionSnapshotFingerprint, productionUnrelatedFingerprint,
} from './discovery-production-change-core';
import {
  productionReadOnlyClient, productionReadOnlyDependencies,
} from './discovery-production-read-only-client';

async function main() {
  const report = await runProductionReadOnlyPreflight({
    args: process.argv.slice(2),
    authorization: process.env.DISCOVERY_PRODUCTION_PREFLIGHT_ALLOW,
    migrationsDirectory: resolve('db/migrations'),
  }, {
    ...productionReadOnlyDependencies,
    inspect: (owner) => inspectProductionReadOnly(productionReadOnlyClient(owner)),
  });
  const { project, branch, endpoint, region } = PRODUCTION_TARGET;
  console.log(`PRODUCTION_TARGET_OK project=${project} branch=${branch} endpoint=${endpoint} region=${region}`);
  console.log(JSON.stringify({
    ...report,
    snapshotSha256: productionSnapshotFingerprint(report),
    unrelatedSha256: productionUnrelatedFingerprint(report),
  }, null, 2));
  if (report.assessment.bootstrap === 'review-drift-first') {
    console.error('PRODUCTION_PREFLIGHT_REVIEW_REQUIRED unexpected database state');
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  console.error(productionPreflightFailure(error));
  process.exitCode = 1;
});
