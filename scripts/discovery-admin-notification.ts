import type { NeonQueryFunction } from '@neondatabase/serverless';
import type { DiscoveryAdministrationEnvironment } from './discovery-admin-validation';
import { validateSubmissionReference } from './discovery-admin-retrieval';

const MAX_SUPPRESSION_REASON_LENGTH = 500;

export type NotificationSuppressionResult = {
  outcome: 'already_suppressed' | 'suppressed';
  submissionReference: string;
  suppressedAt: string;
  suppressedByRole: string;
};

type NotificationSuppressionRow = {
  outcome: string;
  submission_reference: string;
  suppressed_at: Date | string;
  suppressed_by_role: string;
};

export function validateNotificationSuppressionReason(value: string): string {
  const reason = value.trim();
  if (!reason || reason.length > MAX_SUPPRESSION_REASON_LENGTH) {
    throw new Error('Suppression reason must contain between 1 and 500 characters');
  }
  return reason;
}

export function notificationSuppressionConfirmation(
  environment: DiscoveryAdministrationEnvironment,
  submissionReference: string,
): string {
  const reference = validateSubmissionReference(submissionReference);
  return environment === 'production'
    ? `PRODUCTION SUPPRESS ${reference}`
    : `SUPPRESS ${reference}`;
}

export async function suppressDiscoveryNotification(
  sql: NeonQueryFunction<false, false>,
  submissionReference: string,
  reason: string,
): Promise<NotificationSuppressionResult> {
  const reference = validateSubmissionReference(submissionReference);
  const validatedReason = validateNotificationSuppressionReason(reason);
  const rows = await sql`
    SELECT
      outcome,
      submission_reference,
      suppressed_at,
      suppressed_by_role
    FROM discovery.suppress_notification_event(
      ${reference},
      ${validatedReason}
    )
  ` as NotificationSuppressionRow[];

  const row = rows[0];
  if (
    rows.length !== 1
    || !row
    || (row.outcome !== 'suppressed' && row.outcome !== 'already_suppressed')
    || row.submission_reference !== reference
    || !row.suppressed_at
    || !row.suppressed_by_role
  ) {
    throw new Error('Notification suppression returned an invalid result');
  }

  return {
    outcome: row.outcome,
    submissionReference: row.submission_reference,
    suppressedAt: new Date(row.suppressed_at).toISOString(),
    suppressedByRole: row.suppressed_by_role,
  };
}
