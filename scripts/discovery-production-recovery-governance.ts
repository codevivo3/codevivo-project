export type RecoveryGovernanceProfile = 'SOLO' | 'TEAM';
export type RecoverySigner = 'approver' | 'verifier';

type TrustConfig = {
  profile?: unknown;
  operatorFingerprint?: unknown;
  approverFingerprint?: unknown;
  verifierFingerprint?: unknown;
};

export type RecoveryGovernance = {
  profile: RecoveryGovernanceProfile;
  approverFingerprint: string;
  verifierFingerprint: string;
};

export type RecoveryTrustBinding = {
  governanceProfile: RecoveryGovernanceProfile;
  trustSha256: string;
};

export const pinnedFingerprint = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-F0-9]{40}(?:[A-F0-9]{24})?$/u.test(value);

export function parseRecoveryGovernance(config: TrustConfig): RecoveryGovernance | undefined {
  const { profile = 'TEAM', operatorFingerprint, approverFingerprint, verifierFingerprint } = config;
  if (profile === 'SOLO') {
    if (pinnedFingerprint(operatorFingerprint) && approverFingerprint === undefined
      && verifierFingerprint === undefined) {
      return { profile, approverFingerprint: operatorFingerprint, verifierFingerprint: operatorFingerprint };
    }
  } else if (profile === 'TEAM' && operatorFingerprint === undefined && pinnedFingerprint(approverFingerprint)
    && pinnedFingerprint(verifierFingerprint) && approverFingerprint !== verifierFingerprint) {
    return { profile, approverFingerprint, verifierFingerprint };
  }
}

export function sameRecoveryTrust(expected: RecoveryTrustBinding, current: RecoveryTrustBinding) {
  return expected.governanceProfile === current.governanceProfile && expected.trustSha256 === current.trustSha256;
}
