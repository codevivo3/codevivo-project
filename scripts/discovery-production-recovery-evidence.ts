import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { lstat, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { safeBaseEnvironment, sha256File } from './discovery-recovery-executor';
import { CONTACT_MIGRATION_0006, PRODUCTION_MIGRATIONS, PRODUCTION_TARGET } from './discovery-production-preflight-core';
import {
  parseRecoveryGovernance, pinnedFingerprint, sameRecoveryTrust,
  type RecoverySigner, type RecoveryTrustBinding,
} from './discovery-production-recovery-governance';

export const productionBootstrapChecksum = '0d0a101d5e4f50cbff94a626c9c3f11cca0da2b7eef0d1aa13f3665edce77587';
export const restoreDatabase = 'codevivo_production_recovery';
export const recoveryTrustPath = join(homedir(), '.codevivo', 'discovery-production-recovery-trust');
export const recoveryFiles = {
  archive: 'database.dump.gpg', roles: 'roles.json.gpg', manifest: 'backup-manifest.json',
  plan: 'restore-plan.json', attempt: 'restore-attempt.json', result: 'restore-result.json',
  report: 'restore-report.json', approval: 'production-approval.json',
  contactApproval: 'contact-0006-approval.json',
} as const;

export class RecoveryGateError extends Error {
  constructor(readonly diagnostic: string) { super(diagnostic); }
}

export function recoveryCheck(condition: unknown, diagnostic: string): asserts condition {
  if (!condition) throw new RecoveryGateError(diagnostic);
}

export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item);
}

export async function privateRecoveryDirectory(directory: string, repository = process.cwd()) {
  recoveryCheck(isAbsolute(directory), 'absolute private recovery directory required');
  const status = await lstat(directory);
  const target = await realpath(directory);
  const repo = await realpath(repository);
  const fromRepo = relative(repo, target);
  recoveryCheck(status.isDirectory() && !status.isSymbolicLink() && target === resolve(directory)
    && status.uid === process.getuid?.() && (status.mode & 0o777) === 0o700
    && (fromRepo === '..' || fromRepo.startsWith('../')), 'unsafe recovery directory');
  return target;
}

export async function privateArtifact(path: string) {
  const stat = await lstat(path);
  recoveryCheck(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1
    && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600
    && stat.size > 0, 'unsafe or incomplete recovery artifact');
}

async function smallFile(path: string, maxSize = 256 * 1024) {
  await privateArtifact(path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    recoveryCheck(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.()
      && (stat.mode & 0o777) === 0o600 && stat.size <= maxSize, 'unsafe recovery metadata file');
    const contents = await handle.readFile();
    recoveryCheck(contents.length > 0 && contents.length <= maxSize, 'invalid recovery metadata size');
    return contents;
  } finally { await handle.close(); }
}

export async function readRecoveryJson<T>(path: string) {
  try {
    const bytes = await smallFile(path);
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    recoveryCheck(value && typeof value === 'object' && !Array.isArray(value), 'invalid recovery metadata');
    return { data: value as T, bytes, digest: sha256(bytes) };
  } catch { throw new RecoveryGateError('missing or invalid recovery metadata'); }
}

export async function writeRecoveryJson(path: string, data: unknown) {
  const handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(canonical(data) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
}

export async function artifactDigest(path: string) {
  await privateArtifact(path);
  return sha256File(path);
}

// gpgv verifies the exact bytes we parsed. It gets no ambient keyring and no private key.
export function validSignatureStatus(status: string, expectedFingerprint: string) {
  const lines = status.split('\n').filter((line) => line.startsWith('[GNUPG:] '));
  const signatures = lines.filter((line) => line.startsWith('[GNUPG:] VALIDSIG '));
  const fields = signatures[0]?.split(' ');
  return pinnedFingerprint(expectedFingerprint) && signatures.length === 1
    // VALIDSIG reports both the signing key and its OpenPGP primary key.
    // Signing subkeys are accepted only through their pinned primary.
    && pinnedFingerprint(fields?.[2]) && fields?.[11] === expectedFingerprint
    && ['8', '9', '10'].includes(fields?.[9] ?? '')
    && !lines.some((line) => /^\[GNUPG:\] (BADSIG|ERRSIG|EXPSIG|EXPKEYSIG|REVKEYSIG|KEYEXPIRED|SIGEXPIRED|NO_PUBKEY|FAILURE)(?: |$)/u.test(line));
}

type TrustConfig = Parameters<typeof parseRecoveryGovernance>[0] & { keyringSha256?: unknown };

async function loadRecoveryTrust(directory: string) {
  recoveryCheck(process.env.DISCOVERY_PRODUCTION_RECOVERY_PROFILE === undefined,
    'recovery governance must be configured in private trust.json');
  const trustPath = await privateRecoveryDirectory(directory);
  const { data: trust, digest: trustSha256 } = await readRecoveryJson<TrustConfig>(join(trustPath, 'trust.json'));
  const governance = parseRecoveryGovernance(trust);
  recoveryCheck(governance && isDigest(trust.keyringSha256), 'invalid recovery governance or pinned signing keys');
  const keyring = join(trustPath, 'signers.gpg');
  recoveryCheck(await artifactDigest(keyring) === trust.keyringSha256, 'recovery signing keyring digest mismatch');
  return { trustPath, keyring, governance, binding: { governanceProfile: governance.profile, trustSha256 } };
}

function runSignatureVerifier(trust: Awaited<ReturnType<typeof loadRecoveryTrust>>, signature: string, bytes: Buffer) {
  return spawnSync('/opt/homebrew/bin/gpgv', [
    '--homedir', trust.trustPath, '--keyring', trust.keyring, '--status-fd', '1', signature, '-',
  ], {
    env: { ...safeBaseEnvironment(), GNUPGHOME: trust.trustPath },
    input: bytes, encoding: 'utf8', timeout: 8_000, maxBuffer: 64 * 1024,
  });
}

type RecoveryVerificationDependencies = {
  trustDirectory?: string;
  verifySignature?: (...args: Parameters<typeof runSignatureVerifier>) => { status: number | null; stdout: string | null };
  now?: () => number;
};

async function readVerifiedRecoveryJson<T>(
  trust: Awaited<ReturnType<typeof loadRecoveryTrust>>, path: string, signer: RecoverySigner,
  verifySignature: NonNullable<RecoveryVerificationDependencies['verifySignature']> = runSignatureVerifier,
) {
  const receipt = await readRecoveryJson<T>(path);
  const signature = path + '.sig';
  await privateArtifact(signature);
  const result = verifySignature(trust, signature, receipt.bytes);
  const fingerprint = trust.governance[signer === 'approver' ? 'approverFingerprint' : 'verifierFingerprint'];
  recoveryCheck(result.status === 0 && validSignatureStatus(result.stdout ?? '', fingerprint),
    'invalid recovery signature or signer');
  return receipt;
}

export async function readSignedRecoveryJson<T>(path: string, signer: RecoverySigner) {
  const trust = await loadRecoveryTrust(recoveryTrustPath);
  const receipt = await readVerifiedRecoveryJson<T>(trust, path, signer);
  recoveryCheck(sameRecoveryTrust(trust.binding, (await loadRecoveryTrust(recoveryTrustPath)).binding),
    'recovery trust changed during verification');
  return receipt;
}

export type Checkpoint = 'pre-bootstrap' | 'post-bootstrap' | 'initialized';
export type RestoreTarget = {
  project: string; branch: string; branchName: string; parent: string; endpoint: string;
  region: string; host: string; database: string;
};
export type RestorePlan = {
  protocol: 1; manifestSha256: string; target: RestoreTarget;
  providerAcl: 'none' | 'neon-public-default-acls'; issuedAt: string; expiresAt: string;
};
export type BackupManifest = {
  protocol: 1; checkpoint: Checkpoint; capturedAt: string; source: typeof PRODUCTION_TARGET;
  tools: string; archiveSha256: string; roleArtifactSha256: string; roleEvidenceSha256: string;
  snapshotSha256: string; unrelatedSha256: string; normalizedSha256: string;
  roundTripSha256?: string;
  bootstrapSha256: string; migrations: typeof PRODUCTION_MIGRATIONS;
};
export type RestoreReport = {
  protocol: 1; result: 'verified'; verifiedAt: string; target: RestoreTarget;
  manifestSha256: string; planSha256: string; archiveSha256: string;
  roleEvidenceSha256: string; normalizedSha256: string;
  roundTripSha256?: string;
};
export type ProductionRecoveryOperation = 'bootstrap' | 'migrate' | 'migrate-contact-0006';

export type ProductionApproval = RecoveryTrustBinding & {
  protocol: 1; operation: ProductionRecoveryOperation; source: typeof PRODUCTION_TARGET;
  manifestSha256: string; restoreReportSha256: string; snapshotSha256: string; unrelatedSha256: string;
  archiveSha256: string; roleEvidenceSha256: string; bootstrapSha256: string;
  migrations: typeof PRODUCTION_MIGRATIONS; issuedAt: string; expiresAt: string;
  contactMigration?: typeof CONTACT_MIGRATION_0006;
};

const oneDay = 86_400_000;
const date = (value: unknown) => typeof value === 'string' ? Date.parse(value) : NaN;
export function validateRecoveryAge(issuedAt: string, expiresAt: string, now: number) {
  recoveryCheck(date(issuedAt) <= now && date(expiresAt) > now
    && date(expiresAt) - date(issuedAt) <= oneDay, 'recovery authorization missing, expired or too long');
}

export function validateBackupManifest(manifest: BackupManifest) {
  recoveryCheck(manifest.protocol === 1 && ['pre-bootstrap', 'post-bootstrap', 'initialized'].includes(manifest.checkpoint)
    && canonical(manifest.source) === canonical(PRODUCTION_TARGET)
    && canonical(manifest.migrations) === canonical(PRODUCTION_MIGRATIONS)
    && manifest.bootstrapSha256 === productionBootstrapChecksum
    && Number.isFinite(date(manifest.capturedAt)) && /^18\.\d+$/u.test(manifest.tools)
    && (manifest.roundTripSha256 === undefined
      || (manifest.checkpoint === 'initialized' && isDigest(manifest.roundTripSha256)))
    && [manifest.archiveSha256, manifest.roleArtifactSha256, manifest.roleEvidenceSha256,
      manifest.snapshotSha256, manifest.unrelatedSha256, manifest.normalizedSha256].every(isDigest),
  'invalid or mismatched backup manifest');
}

export function validateRestoreTarget(target: RestoreTarget) {
  recoveryCheck(target && /^[a-z]+(?:-[a-z0-9]+)+$/u.test(target.project)
    && target.project !== PRODUCTION_TARGET.project
    && /^br-[a-z0-9-]+$/u.test(target.branch) && /^br-[a-z0-9-]+$/u.test(target.parent)
    && target.branch !== target.parent
    && ![PRODUCTION_TARGET.branch, 'br-winter-block-bagymuuk'].some((id) => id === target.branch || id === target.parent)
    && /^discovery-recovery-[a-z0-9-]+$/u.test(target.branchName)
    && /^ep-[a-z0-9-]+$/u.test(target.endpoint) && target.endpoint !== PRODUCTION_TARGET.endpoint
    && target.region === PRODUCTION_TARGET.region && target.database === restoreDatabase
    && new RegExp(`^${target.endpoint}\\.c-\\d+\\.eu-central-1\\.aws\\.neon\\.tech$`, 'u').test(target.host),
  'unsafe disposable restore target');
}

export function verifyRestoreReport(plan: RestorePlan, planSha256: string, manifest: BackupManifest,
  manifestSha256: string, report: RestoreReport) {
  validateRestoreTarget(plan.target);
  recoveryCheck(plan.protocol === 1 && plan.manifestSha256 === manifestSha256
    && report.protocol === 1 && report.result === 'verified'
    && canonical(report.target) === canonical(plan.target)
    && report.manifestSha256 === manifestSha256 && report.planSha256 === planSha256
    && report.archiveSha256 === manifest.archiveSha256
    && report.roleEvidenceSha256 === manifest.roleEvidenceSha256
    && report.normalizedSha256 === manifest.normalizedSha256
    && (manifest.roundTripSha256 !== undefined ? report.roundTripSha256 === manifest.roundTripSha256
      : report.roundTripSha256 === undefined || (manifest.checkpoint === 'initialized' && isDigest(report.roundTripSha256)))
    && date(report.verifiedAt) >= date(manifest.capturedAt)
    && date(report.verifiedAt) >= date(plan.issuedAt) && date(report.verifiedAt) < date(plan.expiresAt),
  'restore report does not verify this backup and target');
}

export function verifyProductionApproval(operation: ProductionRecoveryOperation, now: number,
  manifest: BackupManifest, manifestSha256: string, report: RestoreReport, reportSha256: string,
  approval: ProductionApproval, trust: RecoveryTrustBinding) {
  recoveryCheck(isDigest(approval.trustSha256) && sameRecoveryTrust(approval, trust),
    'approval does not match the active recovery governance and trust digest');
  validateRecoveryAge(approval.issuedAt, approval.expiresAt, now);
  const checkpoint = {
    bootstrap: 'pre-bootstrap', migrate: 'post-bootstrap', 'migrate-contact-0006': 'initialized',
  }[operation];
  recoveryCheck(approval.protocol === 1 && approval.operation === operation
    && manifest.checkpoint === checkpoint
    && (operation === 'migrate-contact-0006'
      ? canonical(approval.contactMigration) === canonical(CONTACT_MIGRATION_0006)
      : approval.contactMigration === undefined)
    && canonical(approval.source) === canonical(PRODUCTION_TARGET)
    && approval.manifestSha256 === manifestSha256 && approval.restoreReportSha256 === reportSha256
    && approval.archiveSha256 === manifest.archiveSha256 && approval.roleEvidenceSha256 === manifest.roleEvidenceSha256
    && approval.snapshotSha256 === manifest.snapshotSha256 && approval.unrelatedSha256 === manifest.unrelatedSha256
    && approval.bootstrapSha256 === productionBootstrapChecksum
    && canonical(approval.migrations) === canonical(PRODUCTION_MIGRATIONS)
    && date(approval.issuedAt) >= date(report.verifiedAt)
    && now - date(manifest.capturedAt) < oneDay && now - date(report.verifiedAt) < oneDay,
  'approval does not match the operation, source, artifacts or verified baseline');
}

export async function verifyBackupFiles(dir: string, manifest: BackupManifest) {
  validateBackupManifest(manifest);
  const [backup, roles] = await Promise.all([artifactDigest(join(dir, recoveryFiles.archive)),
    artifactDigest(join(dir, recoveryFiles.roles))]);
  recoveryCheck(backup === manifest.archiveSha256 && roles === manifest.roleArtifactSha256,
    'backup or role artifact checksum mismatch');
}

export async function prepareContact0006Approval(dir: string, deps: RecoveryVerificationDependencies = {}) {
  const directory = await privateRecoveryDirectory(dir);
  const trustDirectory = deps.trustDirectory ?? recoveryTrustPath;
  const trust = await loadRecoveryTrust(trustDirectory);
  const [{ data: manifest, digest: manifestSha256 }, { data: report, digest: restoreReportSha256 },
    { data: plan, digest: planSha256 }] = await Promise.all([
    readRecoveryJson<BackupManifest>(join(directory, recoveryFiles.manifest)),
    readVerifiedRecoveryJson<RestoreReport>(trust, join(directory, recoveryFiles.report), 'verifier', deps.verifySignature),
    readVerifiedRecoveryJson<RestorePlan>(trust, join(directory, recoveryFiles.plan), 'approver', deps.verifySignature),
  ]);
  await verifyBackupFiles(directory, manifest);
  verifyRestoreReport(plan, planSha256, manifest, manifestSha256, report);
  recoveryCheck(sameRecoveryTrust(trust.binding, (await loadRecoveryTrust(trustDirectory)).binding),
    'recovery trust changed during verification');
  const now = (deps.now ?? Date.now)();
  const expires = Math.min(now, date(manifest.capturedAt), date(report.verifiedAt)) + oneDay;
  recoveryCheck(expires > now, 'initialized backup or restore evidence is older than 24 hours');
  const approval: ProductionApproval = {
    protocol: 1, operation: 'migrate-contact-0006', source: PRODUCTION_TARGET,
    manifestSha256, restoreReportSha256, archiveSha256: manifest.archiveSha256,
    roleEvidenceSha256: manifest.roleEvidenceSha256, snapshotSha256: manifest.snapshotSha256,
    unrelatedSha256: manifest.unrelatedSha256, bootstrapSha256: productionBootstrapChecksum,
    migrations: PRODUCTION_MIGRATIONS, contactMigration: CONTACT_MIGRATION_0006,
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(expires).toISOString(),
    ...trust.binding,
  };
  verifyProductionApproval(approval.operation, now, manifest, manifestSha256, report,
    restoreReportSha256, approval, trust.binding);
  const path = join(directory, recoveryFiles.contactApproval);
  await writeRecoveryJson(path, approval);
  return path;
}

export async function loadProductionRecoveryApproval(
  dir: string, action: ProductionRecoveryOperation, deps: RecoveryVerificationDependencies = {},
) {
  const directory = await privateRecoveryDirectory(dir);
  const trustDirectory = deps.trustDirectory ?? recoveryTrustPath;
  const trust = await loadRecoveryTrust(trustDirectory);
  const [{ data: manifest, digest: manifestSha256 }, { data: report, digest: reportSha256 },
    { data: plan, digest: planSha256 }, { data: approval, digest: approvalSha256 }] = await Promise.all([
    readRecoveryJson<BackupManifest>(join(directory, recoveryFiles.manifest)),
    readVerifiedRecoveryJson<RestoreReport>(trust, join(directory, recoveryFiles.report), 'verifier', deps.verifySignature),
    readVerifiedRecoveryJson<RestorePlan>(trust, join(directory, recoveryFiles.plan), 'approver', deps.verifySignature),
    readVerifiedRecoveryJson<ProductionApproval>(trust,
      join(directory, action === 'migrate-contact-0006' ? recoveryFiles.contactApproval : recoveryFiles.approval),
      'approver', deps.verifySignature),
  ]);
  await verifyBackupFiles(directory, manifest);
  verifyRestoreReport(plan, planSha256, manifest, manifestSha256, report);
  recoveryCheck(sameRecoveryTrust(trust.binding, (await loadRecoveryTrust(trustDirectory)).binding),
    'recovery trust changed during verification');
  verifyProductionApproval(action, (deps.now ?? Date.now)(), manifest, manifestSha256, report, reportSha256, approval, trust.binding);
  return {
    snapshotSha256: approval.snapshotSha256, unrelatedSha256: approval.unrelatedSha256, approvalSha256,
    roleEvidenceSha256: manifest.roleEvidenceSha256, normalizedSha256: manifest.normalizedSha256,
    ...trust.binding,
  };
}

export async function claimProductionRecoveryApproval(
  digest: string, binding: RecoveryTrustBinding, directory = recoveryTrustPath,
) {
  recoveryCheck(isDigest(digest), 'invalid approval fingerprint');
  const trust = await loadRecoveryTrust(directory);
  recoveryCheck(sameRecoveryTrust(binding, trust.binding), 'recovery trust changed before approval claim');
  const path = join(trust.trustPath, `used-${digest}.json`);
  try { await writeRecoveryJson(path, { approvalSha256: digest, ...binding, usedAt: new Date().toISOString() }); }
  catch { throw new RecoveryGateError('approval was already claimed or cannot be recorded'); }
}
