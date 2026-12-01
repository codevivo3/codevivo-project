import { writeSync } from 'node:fs';
import { Resend } from 'resend';
import { executeNotificationOneShot, oneShotFailureMessage } from './discovery-notification-one-shot-core';
import { suppressionDependencies } from './discovery-suppression-dependencies';
import { withNewNotificationReceipt } from './discovery-notification-receipts';

void executeNotificationOneShot(process.argv.slice(2), process.env, {
  database: suppressionDependencies,
  send: (payload, options, signal) => {
    const request = { ...options, signal, redirect: 'error' as const };
    return new Resend(process.env.DISCOVERY_ONE_SHOT_RESEND_API_KEY).emails.send(payload, request);
  },
  withReceipt: (manifest, operation) => withNewNotificationReceipt(
    process.env.DISCOVERY_ONE_SHOT_RECEIPT_DIR, `discovery-one-shot-${manifest.eventId}.jsonl`,
    (append) => operation((record) => append({ ...manifest, ...record })),
  ),
  reportAcceptance(manifest, providerMessageId) {
    writeSync(1, `DISCOVERY_ONE_SHOT_ACCEPTED ${JSON.stringify({ ...manifest, providerMessageId })}\n`);
  },
}).then((result) => {
  console.log(`DISCOVERY_ONE_SHOT ${JSON.stringify(result)}`);
  if (!['sent', 'config-verified', 'delivery-verified'].includes(result.status)) process.exitCode = 1;
}).catch((error: unknown) => {
  console.error(`DISCOVERY_ONE_SHOT_BLOCKED ${oneShotFailureMessage(error)}`);
  process.exitCode = 1;
});
