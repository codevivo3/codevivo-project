import { executeConcurrencyStage } from './discovery-suppression-concurrency-core';
import { suppressionDependencies } from './discovery-suppression-dependencies';
import { CONCURRENCY_TARGET } from './discovery-suppression-preflight-core';

void executeConcurrencyStage(
  process.argv.slice(2), process.env.DISCOVERY_CONCURRENCY_ALLOW,
  suppressionDependencies, (message) => console.log(message),
).then((result) => {
  console.log(`CONCURRENCY_STAGE_OK branch=${CONCURRENCY_TARGET.branch} ${JSON.stringify(result)}`);
}).catch((error: unknown) => {
  // Report only guard-generated text. Driver messages and row data can be sensitive.
  const message = error instanceof Error && /^(?:Suppression preflight failed:|Suppression migration failed at |isolation (?:commit attempted|failed before commit)|(?:claim|suppression) locks first failed;|concurrency run lock unavailable$)/u.test(error.message)
    ? error.message : 'authorization, identity, permissions or inherited baseline check failed';
  console.error(`CONCURRENCY_STAGE_BLOCKED ${message}`);
  process.exitCode = 1;
});
