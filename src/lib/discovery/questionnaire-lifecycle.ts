import type { DiscoverySubmissionConfirmation } from './draft-contract';
import type { DiscoveryPersistenceStatus } from './draft-persistence-core';

export type DiscoveryQuestionnaireView =
  | { kind: 'confirmation'; confirmation: DiscoverySubmissionConfirmation }
  | { kind: 'loading' }
  | { kind: 'questionnaire' };

export function resolveDiscoveryQuestionnaireView(
  confirmation: DiscoverySubmissionConfirmation | null,
  persistenceStatus: DiscoveryPersistenceStatus,
): DiscoveryQuestionnaireView {
  if (confirmation) return { kind: 'confirmation', confirmation };
  if (persistenceStatus === 'initializing') return { kind: 'loading' };
  return { kind: 'questionnaire' };
}
