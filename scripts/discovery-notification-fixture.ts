import { executeNotificationFixture, fixtureFailureMessage } from './discovery-notification-fixture-core';
import { readNotificationReceipt, withNewNotificationReceipt } from './discovery-notification-receipts';
import { suppressionDependencies } from './discovery-suppression-dependencies';

const directory = process.env.DISCOVERY_ONE_SHOT_RECEIPT_DIR;
void executeNotificationFixture(process.argv.slice(2), process.env, {
  database: suppressionDependencies,
  readRecord: (name) => readNotificationReceipt(directory, name),
  writeRecord: (name, value) => withNewNotificationReceipt(directory, name, (append) => append(value)),
}).then((result) => {
  console.log(`DISCOVERY_NOTIFICATION_FIXTURE ${JSON.stringify(result)}`);
}).catch((error: unknown) => {
  console.error(`DISCOVERY_NOTIFICATION_FIXTURE_BLOCKED ${fixtureFailureMessage(error)}`);
  process.exitCode = 1;
});
