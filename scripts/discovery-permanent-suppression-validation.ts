import { suppressionDependencies } from './discovery-suppression-dependencies';
import {
  runPermanentSuppressionMigration,
  runPermanentSuppressionPreflight,
  runPermanentSuppressionVerification,
} from './discovery-suppression-migration-core';
import {
  PERMANENT_SUPPRESSION_TARGET, SUPPRESSION_REFERENCES,
} from './discovery-suppression-preflight-core';

async function main() {
  const args = process.argv.slice(2);
  const authorization = process.env.DISCOVERY_PERMANENT_SUPPRESSION_ALLOW;
  const run = args[0] === 'preflight' ? runPermanentSuppressionPreflight
    : args[0] === 'verify-suppressed' ? runPermanentSuppressionVerification : runPermanentSuppressionMigration;
  const result = await run(args, authorization, suppressionDependencies);
  const { project, branch, parent, endpoint, region, database } = PERMANENT_SUPPRESSION_TARGET;
  const target = { project, branch, parent, endpoint, region, database };
  const stage = args[0] === 'preflight' ? 'PREFLIGHT' : args[0] === 'verify-suppressed' ? 'VERIFY' : 'MIGRATION';
  console.log(`PERMANENT_SUPPRESSION_${stage}_OK ${JSON.stringify({
    target, ...result, inheritedReferences: SUPPRESSION_REFERENCES,
  })}`);
}

void main().catch((error: unknown) => {
  const message = error instanceof Error && /^(?:Suppression preflight(?:: explicit| failed:)|Suppression verification: (?:explicit|timestamp or administrator mismatch$)|Suppression migration(?:: (?:explicit|connection cleanup failed)| failed at ))/u.test(error.message)
    ? error.message : 'pinned target or inherited baseline check failed';
  console.error(`PERMANENT_SUPPRESSION_BLOCKED ${message}`);
  process.exitCode = 1;
});
