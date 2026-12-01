import { suppressionDependencies } from './discovery-suppression-dependencies';
import { runSuppressionMigration } from './discovery-suppression-migration-core';
import { SUPPRESSION_TARGET } from './discovery-suppression-preflight-core';

void runSuppressionMigration(
  process.argv.slice(2),
  process.env.DISCOVERY_SUPPRESSION_MIGRATION_ALLOW,
  suppressionDependencies,
).then(({ file, checksum, baseline, expiresAt }) => {
  const { branch, endpoint } = SUPPRESSION_TARGET;
  console.log(`MIGRATION_OK branch=${branch} endpoint=${endpoint} expires=${expiresAt} version=${file} checksum=${checksum} baseline=${JSON.stringify(baseline)} claim_tests=blocked`);
}).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Suppression migration failed');
  process.exitCode = 1;
});
