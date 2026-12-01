import { suppressionDependencies } from './discovery-suppression-dependencies';
import {
  runSuppressionPreflight,
  SUPPRESSION_TARGET,
} from './discovery-suppression-preflight-core';

void runSuppressionPreflight(
  process.argv.slice(2),
  process.env.DISCOVERY_SUPPRESSION_PREFLIGHT_ALLOW,
  suppressionDependencies,
).then(({ expiresAt, baseline }) => {
  const { project, branch, parent, endpoint, region } = SUPPRESSION_TARGET;
  console.log(`TARGET_OK project=${project} branch=${branch} parent=${parent} endpoint=${endpoint} region=${region} expires=${expiresAt}`);
  console.log(`PREFLIGHT_OK migrations_0001_0004=verified migration_0005=pending baseline=${JSON.stringify(baseline)} inherited_pending=verified claim_tests=blocked mode=read-only`);
}).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Suppression preflight failed');
  process.exitCode = 1;
});
