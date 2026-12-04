import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  assertSnapshotRetained, checkConstraintRoundTripDefinition, createProductionBackup, parseRecoveryAction, productionRecoveryFailure,
  requireEmptyRestore, restoreConnection, restoreProductionBackup,
} from '../../scripts/discovery-production-recovery-core';
import {
  claimProductionRecoveryApproval, loadProductionRecoveryApproval,
  type BackupManifest, type ProductionApproval, type RestorePlan, type RestoreReport,
  productionBootstrapChecksum, readRecoveryJson, recoveryFiles, restoreDatabase, sha256,
  validSignatureStatus, validateRestoreTarget, verifyBackupFiles, verifyProductionApproval,
  verifyRestoreReport, writeRecoveryJson,
} from '../../scripts/discovery-production-recovery-evidence';
import { parseRecoveryGovernance } from '../../scripts/discovery-production-recovery-governance';
import {
  pg18ToolVersion, postBootstrapRestoreTransaction, productionRestoreCatalog, validateExportedSnapshot,
} from '../../scripts/discovery-production-recovery-tools';
import { CONTACT_MIGRATION_0006, PRODUCTION_MIGRATIONS, PRODUCTION_TARGET } from '../../scripts/discovery-production-preflight-core';
import type { ProductionInspectionClient } from '../../scripts/discovery-production-preflight-inspection';

const now = Date.parse('2026-12-02T10:00:00Z');
const iso = (offset: number) => new Date(now + offset).toISOString();
const target = {
  project: 'isolated-restore-1111', branch: 'br-disposable-xyz', branchName: 'discovery-recovery-test',
  parent: 'br-clean-root-abc', endpoint: 'ep-restore-abc', region: PRODUCTION_TARGET.region,
  database: restoreDatabase, host: 'ep-restore-abc.c-8.eu-central-1.aws.neon.tech',
};
const syntheticSecret = 'synthetic-only-password';
const url = (host: string, database: string) => `postgresql://neondb_owner:${syntheticSecret}@${host}/${database}?sslmode=verify-full`;
const digest = 'a'.repeat(64);
const manifest: BackupManifest = {
  protocol: 1, checkpoint: 'pre-bootstrap', source: PRODUCTION_TARGET, capturedAt: iso(-10_000), tools: '18.7',
  archiveSha256: digest, roleEvidenceSha256: digest, roleArtifactSha256: digest, snapshotSha256: digest,
  unrelatedSha256: digest, normalizedSha256: digest, bootstrapSha256: productionBootstrapChecksum,
  migrations: PRODUCTION_MIGRATIONS,
};
const plan: RestorePlan = {
  protocol: 1, manifestSha256: digest, target, providerAcl: 'none', issuedAt: iso(-9_000), expiresAt: iso(3_600_000),
};
const report: RestoreReport = {
  protocol: 1, result: 'verified', verifiedAt: iso(-4_000), target, manifestSha256: digest,
  archiveSha256: digest, normalizedSha256: digest, roleEvidenceSha256: digest, planSha256: digest,
};
const approval: ProductionApproval = {
  protocol: 1, operation: 'bootstrap', source: PRODUCTION_TARGET, manifestSha256: digest, restoreReportSha256: digest,
  snapshotSha256: digest, unrelatedSha256: digest, archiveSha256: digest, roleEvidenceSha256: digest,
  bootstrapSha256: productionBootstrapChecksum, migrations: PRODUCTION_MIGRATIONS, issuedAt: iso(-2_000), expiresAt: iso(3_600_000),
  governanceProfile: 'TEAM', trustSha256: digest,
};
const activeTeamTrust = { governanceProfile: 'TEAM', trustSha256: digest } as const;

test('actions, tool versions and exported snapshot formats require exact inputs', () => {
  assert.throws(() => parseRecoveryAction(['restore']), /explicit recovery action/);
  assert.throws(() => parseRecoveryAction(['restore'], 'production-backup-pre-bootstrap'), /authorization/);
  assert.equal(parseRecoveryAction(['restore'], 'disposable-production-backup-restore'), 'restore');
  assert.equal(pg18ToolVersion('pg_dump (PostgreSQL) 18.7\n', 'pg_dump'), '18.7');
  assert.throws(() => pg18ToolVersion('pg_dump (PostgreSQL) 19.0', 'pg_dump'), /18 tools/);
  assert.throws(() => validateExportedSnapshot("foo'; SELECT"), /snapshot/);
  assert.throws(() => assertSnapshotRetained('a', 'b'), /snapshot was lost/);
});

test('restore only accepts an isolated pinned project, branch, direct host, database and credential', () => {
  assert.doesNotThrow(() => validateRestoreTarget(target));
  for (const invalid of [
    { ...target, project: PRODUCTION_TARGET.project }, { ...target, branch: PRODUCTION_TARGET.branch },
    { ...target, branch: 'br-winter-block-bagymuuk' }, { ...target, endpoint: PRODUCTION_TARGET.endpoint },
    { ...target, host: target.host.replace('.c-8.', '-pooler.c-8.') },
    { ...target, database: 'neondb' }, { ...target, branchName: 'production' },
  ]) assert.throws(() => validateRestoreTarget(invalid), /unsafe disposable restore target/);
  assert.equal(restoreConnection(url(target.host, target.database), target, 'neondb_owner').host, target.host);
  assert.throws(() => restoreConnection('', target, 'neondb_owner'), /disposable database credential/);
  assert.throws(() => restoreConnection(url(target.host, target.database), target, 'codevivo_discovery_migration'), /credential/);
  assert.throws(() => restoreConnection(url(PRODUCTION_TARGET.host, 'neondb'), target, 'neondb_owner'), /credential/);
});

test('pinned signer requires one valid strong signature and rejects invalid, expired or wrong keys', () => {
  const signer = 'B'.repeat(40);
  const primary = 'C'.repeat(40);
  const signature = `[GNUPG:] VALIDSIG ${signer} 2026-12-02 1796205600 0 4 0 1 8 00 ${primary}\n`;
  assert.equal(validSignatureStatus(signature, primary), true);
  assert.equal(validSignatureStatus(signature, signer), false);
  assert.equal(validSignatureStatus(signature.replace(` ${primary}`, ''), signer), false);
  assert.equal(validSignatureStatus(signature, 'D'.repeat(40)), false);
  assert.equal(validSignatureStatus(signature + '[GNUPG:] REVKEYSIG bad\n', primary), false);
  assert.equal(validSignatureStatus(signature.replace(' 1 8 00 ', ' 1 2 00 '), primary), false);
  assert.equal(validSignatureStatus(signature + signature, primary), false);
  assert.equal(validSignatureStatus('GOODSIG only', primary), false);
});

test('approval binds target, checkpoint, artifacts, source fingerprints, exact operation and freshness', () => {
  assert.doesNotThrow(() => verifyRestoreReport(plan, digest, manifest, digest, report));
  assert.doesNotThrow(() => verifyProductionApproval('bootstrap', now, manifest, digest, report, digest, approval, activeTeamTrust));
  for (const invalid of [
    { ...approval, expiresAt: iso(-1) }, { ...approval, snapshotSha256: 'changed' },
    { ...approval, unrelatedSha256: 'changed' }, { ...approval, roleEvidenceSha256: 'changed' },
    { ...approval, archiveSha256: 'changed' }, { ...approval, operation: 'migrate' as const },
    { ...approval, restoreReportSha256: 'changed' }, { ...approval, manifestSha256: 'changed' },
    { ...approval, bootstrapSha256: 'changed' },
  ]) assert.throws(() => verifyProductionApproval('bootstrap', now, manifest, digest, report, digest, invalid, activeTeamTrust));
  assert.throws(() => verifyProductionApproval('bootstrap', now,
    { ...manifest, capturedAt: iso(-90_000_000) }, digest, report, digest, approval, activeTeamTrust), /verified baseline/);
  assert.throws(() => verifyRestoreReport(plan, digest, manifest, digest, { ...report, normalizedSha256: 'changed' }), /restore report/);
  assert.throws(() => verifyRestoreReport(plan, digest, manifest, digest, { ...report, target: { ...target, endpoint: 'ep-other' } }), /restore report/);
});

test('Contact 0006 approval requires fresh initialized evidence and exact migration bytes', () => {
  const initialized = { ...manifest, checkpoint: 'initialized' } as const;
  const contactApproval = {
    ...approval, operation: 'migrate-contact-0006', contactMigration: CONTACT_MIGRATION_0006,
  } as const;
  const verify = (checkpoint: BackupManifest, receipt: ProductionApproval) =>
    verifyProductionApproval('migrate-contact-0006', now,
      checkpoint, digest, report, digest, receipt, activeTeamTrust);
  assert.doesNotThrow(() => verify(initialized, contactApproval));
  assert.throws(() => verify(manifest, contactApproval), /verified baseline/);
  assert.throws(() => verify(initialized, approval), /verified baseline/);
  assert.throws(() => verify(initialized, {
    ...contactApproval, contactMigration: undefined,
  }), /verified baseline/);
  assert.throws(() => verify({ ...initialized, capturedAt: iso(-86_400_000) }, contactApproval), /verified baseline/);
});

test('an occupied restore destination and unreviewed provider TOC entries are rejected', () => {
  assert.throws(() => requireEmptyRestore({
    objects: [{ kind: 'relation' }] as Parameters<typeof requireEmptyRestore>[0]['objects'],
    unrecognizedNamespaces: 0, counts: [], migrations: { ledgerPresent: false, applied: [], pending: [] },
  }), /unexpected objects/);
  assert.throws(() => productionRestoreCatalog('5; 1 2 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES cloud_admin', 'none'), /unreviewed/);
  assert.throws(() => productionRestoreCatalog('5; 1 2 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES cloud_admin', 'neon-public-default-acls'), /not unique/);
});

test('CHECK fingerprint accepts PostgreSQL array-cast placement while preserving meaningful differences', () => {
  const source = "CHECK (locale::text = ANY (ARRAY['en'::character varying, 'it'::character varying]::text[]))";
  const restored = "CHECK (locale::text = ANY (ARRAY['en'::character varying::text, 'it'::character varying::text]))";
  const normalize = checkConstraintRoundTripDefinition;
  assert.equal(normalize(source), normalize(restored));
  assert.equal(normalize(source + ' NOT VALID'), normalize(restored + ' NOT VALID'));
  for (const changed of [
    restored.replace("'it'", "'fr'"),
    restored.replace('locale::text', 'other_locale::text'),
    restored.replace(' = ANY', ' <> ALL'),
    source.replaceAll('character varying', 'character varying(1)'),
    restored + ' NOT VALID',
    restored + ' NO INHERIT',
    restored + ' NOT ENFORCED',
  ]) assert.notEqual(normalize(source), normalize(changed));
  assert.notEqual(normalize('CHECK (quantity > 0 AND quantity <= 7)'), normalize('CHECK (quantity > 0 OR quantity <= 7)'));
});

test('initialized restore reports bind round-trip evidence and retain the original catalog digest', () => {
  const initialized = { ...manifest, checkpoint: 'initialized' as const, roundTripSha256: 'b'.repeat(64) };
  const verified = { ...report, roundTripSha256: initialized.roundTripSha256 };
  assert.doesNotThrow(() => verifyRestoreReport(plan, digest, initialized, digest, verified));
  for (const invalid of [report, { ...verified, roundTripSha256: digest }, { ...verified, normalizedSha256: 'b'.repeat(64) }]) {
    assert.throws(() => verifyRestoreReport(plan, digest, initialized, digest, invalid), /restore report/);
  }
  assert.throws(() => verifyRestoreReport(plan, digest, manifest, digest, verified), /restore report/);
});

test('post-bootstrap restore brackets archive ownership SQL with disposable grants and verified cleanup', () => {
  const archive = 'ALTER SCHEMA discovery OWNER TO codevivo_discovery_migration;';
  const sql = postBootstrapRestoreTransaction(archive);
  assert.ok(sql.indexOf("current_database() <> 'codevivo_production_recovery'") < sql.indexOf('GRANT CREATE ON DATABASE'));
  assert.match(sql, /admin_option AND NOT inherit_option AND NOT set_option/u);
  assert.match(sql, /WITH SET TRUE, INHERIT TRUE GRANTED BY CURRENT_USER/u);
  assert.equal(sql.match(/grantor <> current_user::regrole/gu)?.length, 2);
  assert.ok(sql.indexOf('GRANT CREATE ON DATABASE') < sql.indexOf(archive));
  assert.ok(sql.indexOf(archive) < sql.indexOf('REVOKE CREATE ON DATABASE'));
  assert.match(sql, /REVOKE codevivo_discovery_migration FROM CURRENT_USER GRANTED BY CURRENT_USER/u);
  assert.match(sql, /post-bootstrap restore ownership or privilege cleanup failed/u);
  assert.doesNotMatch(sql, /^COMMIT;/mu);
  assert.throws(() => postBootstrapRestoreTransaction(''), /restore SQL missing/);
});

async function temporaryDirectory(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'codevivo-recovery-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const approverPin = 'B'.repeat(40);
const verifierPin = 'C'.repeat(40);
const signingSubkey = 'D'.repeat(40);

test('governance rejects unknown profiles, mixed pins and duplicate TEAM primary fingerprints', () => {
  const team = { approverFingerprint: approverPin, verifierFingerprint: verifierPin };
  assert.deepEqual(parseRecoveryGovernance(team), { profile: 'TEAM', ...team });
  assert.deepEqual(parseRecoveryGovernance({ profile: 'SOLO', operatorFingerprint: approverPin }), {
    profile: 'SOLO', approverFingerprint: approverPin, verifierFingerprint: approverPin,
  });
  for (const invalid of [
    { profile: 'OTHER', ...team }, { profile: null, ...team },
    { profile: 'TEAM', approverFingerprint: approverPin, verifierFingerprint: approverPin },
    { profile: 'SOLO', operatorFingerprint: approverPin, verifierFingerprint: verifierPin },
    { profile: 'SOLO' },
  ]) assert.equal(parseRecoveryGovernance(invalid), undefined);
});

async function governanceFixture(t: TestContext, profile: 'SOLO' | 'TEAM' | 'legacy') {
  const trustDirectory = await temporaryDirectory(t);
  const evidenceDirectory = await temporaryDirectory(t);
  const keyring = 'synthetic public keyring';
  const trustPath = join(trustDirectory, 'trust.json');
  const trust = {
    keyringSha256: sha256(keyring),
    ...(profile === 'legacy' ? {} : { profile }),
    ...(profile === 'SOLO' ? { operatorFingerprint: approverPin }
      : { approverFingerprint: approverPin, verifierFingerprint: verifierPin }),
  };
  await writeFile(join(trustDirectory, 'signers.gpg'), keyring, { mode: 0o600 });
  await writeRecoveryJson(trustPath, trust);
  const trustFile = await readRecoveryJson(trustPath);
  const archive = 'synthetic archive';
  const roles = 'synthetic encrypted roles';
  const backup = { ...manifest, archiveSha256: sha256(archive), roleArtifactSha256: sha256(roles) };
  await writeFile(join(evidenceDirectory, recoveryFiles.archive), archive, { mode: 0o600 });
  await writeFile(join(evidenceDirectory, recoveryFiles.roles), roles, { mode: 0o600 });
  const fingerprintByFile: Record<string, string> = {};
  const verifier = profile === 'SOLO' ? approverPin : verifierPin;

  async function evidence(name: string, value: unknown, signer?: string) {
    const path = join(evidenceDirectory, name);
    await writeRecoveryJson(path, value);
    if (signer) {
      await writeFile(path + '.sig', 'simulated signature', { mode: 0o600 });
      fingerprintByFile[path + '.sig'] = signer;
    }
    return (await readRecoveryJson(path)).digest;
  }
  const manifestSha256 = await evidence(recoveryFiles.manifest, backup);
  const planSha256 = await evidence(recoveryFiles.plan, { ...plan, manifestSha256 }, approverPin);
  const restoreReportSha256 = await evidence(recoveryFiles.report, {
    ...report, manifestSha256, planSha256, archiveSha256: backup.archiveSha256,
  }, verifier);
  const receipt: ProductionApproval = {
    ...approval, manifestSha256, restoreReportSha256, archiveSha256: backup.archiveSha256,
    governanceProfile: profile === 'SOLO' ? 'SOLO' : 'TEAM', trustSha256: trustFile.digest,
  };
  await evidence(recoveryFiles.approval, receipt, approverPin);
  const deps = {
    trustDirectory,
    now: () => now,
    verifySignature(_trust: unknown, path: string) {
      return { status: 0, stdout: `[GNUPG:] VALIDSIG ${signingSubkey} 2026-12-02 1796205600 0 4 0 1 8 00 ${fingerprintByFile[path]}\n` };
    },
  };
  return { trust, trustPath, trustDirectory, evidenceDirectory, deps, receipt, fingerprintByFile };
}

for (const profile of ['SOLO', 'TEAM', 'legacy'] as const) {
  test(`${profile} verifies the complete signed evidence chain and preserves one-use approval claims`, async (t) => {
    const f = await governanceFixture(t, profile);
    const verified = await loadProductionRecoveryApproval(f.evidenceDirectory, 'bootstrap', f.deps);
    assert.equal(verified.governanceProfile, f.receipt.governanceProfile);
    assert.equal(verified.trustSha256, f.receipt.trustSha256);
    await claimProductionRecoveryApproval(verified.approvalSha256, verified, f.trustDirectory);
    await assert.rejects(claimProductionRecoveryApproval(verified.approvalSha256, verified, f.trustDirectory),
      /already claimed/);
  });
}

test('a same-primary signing alias cannot pass as the TEAM verifier', async (t) => {
  const f = await governanceFixture(t, 'TEAM');
  // The verifier pin is configured as a distinct fingerprint but the signature's
  // trusted primary is the approver. A subkey fingerprint cannot substitute.
  await writeFile(f.trustPath, JSON.stringify({ ...f.trust, verifierFingerprint: signingSubkey }));
  f.fingerprintByFile[join(f.evidenceDirectory, recoveryFiles.report + '.sig')] = approverPin;
  await assert.rejects(loadProductionRecoveryApproval(f.evidenceDirectory, 'bootstrap', f.deps), /invalid recovery signature/);
});

test('cross-profile approval and unbound legacy approval are rejected', async (t) => {
  const f = await governanceFixture(t, 'TEAM');
  const path = join(f.evidenceDirectory, recoveryFiles.approval);
  await writeFile(path, JSON.stringify({ ...f.receipt, governanceProfile: 'SOLO' }));
  await assert.rejects(loadProductionRecoveryApproval(f.evidenceDirectory, 'bootstrap', f.deps), /active recovery governance/);
  await writeFile(path, JSON.stringify({ ...f.receipt, governanceProfile: undefined, trustSha256: undefined }));
  await assert.rejects(loadProductionRecoveryApproval(f.evidenceDirectory, 'bootstrap', f.deps), /active recovery governance/);
});

test('changing trust invalidates an already verified approval and the pre-write claim', async (t) => {
  const f = await governanceFixture(t, 'legacy');
  const verified = await loadProductionRecoveryApproval(f.evidenceDirectory, 'bootstrap', f.deps);
  await writeFile(f.trustPath, JSON.stringify({ ...f.trust, profile: 'TEAM' }));
  await assert.rejects(loadProductionRecoveryApproval(f.evidenceDirectory, 'bootstrap', f.deps), /active recovery governance/);
  await assert.rejects(claimProductionRecoveryApproval(verified.approvalSha256, verified, f.trustDirectory),
    /trust changed before approval claim/);
});

test('rejects a profile environment override and keeps artifact validation in SOLO', async (t) => {
  const f = await governanceFixture(t, 'SOLO');
  const previous = process.env.DISCOVERY_PRODUCTION_RECOVERY_PROFILE;
  process.env.DISCOVERY_PRODUCTION_RECOVERY_PROFILE = 'TEAM';
  try {
    await assert.rejects(loadProductionRecoveryApproval(f.evidenceDirectory, 'bootstrap', f.deps), /private trust.json/);
  } finally {
    if (previous === undefined) delete process.env.DISCOVERY_PRODUCTION_RECOVERY_PROFILE;
    else process.env.DISCOVERY_PRODUCTION_RECOVERY_PROFILE = previous;
  }
  await writeFile(join(f.evidenceDirectory, recoveryFiles.archive), 'changed');
  await assert.rejects(loadProductionRecoveryApproval(f.evidenceDirectory, 'bootstrap', f.deps), /checksum mismatch/);
});

function fakeDependencies(options: {
  fail?: 'dump' | 'encryption' | 'decryption' | 'catalog' | 'visibility' | 'restore';
  wrongMetadata?: boolean; wrongCredential?: boolean; expired?: boolean; occupied?: boolean;
} = {}) {
  const calls: string[] = [];
  return {
    calls, now: () => now, toolVersion: '18.7',
    readSecret(service: string) {
      if (service.endsWith('.neon-api-key')) return 'synthetic-api-key';
      if (options.wrongCredential) return url('wrong.example.invalid', 'neondb');
      return service.includes('production-recovery') ? url(target.host, target.database)
        : url(PRODUCTION_TARGET.host, PRODUCTION_TARGET.database);
    },
    async fetcher(input: RequestInfo | URL) {
      const path = new URL(String(input)).pathname;
      const disposable = path.includes(target.project);
      const dbTarget = disposable ? target : { ...PRODUCTION_TARGET, branchName: 'production', parent: '' };
      if (path.endsWith('/databases')) return Response.json({ databases: [{
        name: dbTarget.database, branch_id: dbTarget.branch, owner_name: 'neondb_owner',
      }] });
      if (path.endsWith(dbTarget.endpoint)) return Response.json({ endpoint: {
        id: options.wrongMetadata ? 'wrong' : dbTarget.endpoint, host: dbTarget.host, branch_id: dbTarget.branch,
        project_id: dbTarget.project, region_id: dbTarget.region, type: 'read_write',
      } });
      if (path.endsWith(dbTarget.branch)) return Response.json({ branch: {
        id: dbTarget.branch, name: dbTarget.branchName, project_id: dbTarget.project,
        parent_id: dbTarget.parent, expires_at: disposable ? iso(options.expired ? 10 : 4 * 3_600_000) : null,
      } });
      return Response.json({ project: { id: dbTarget.project, pg_version: 18, region_id: dbTarget.region } });
    },
    client(connection: { user: string; database: string }): ProductionInspectionClient {
      return {
        async connect() { calls.push('connect'); },
        async end() { calls.push('end'); },
        async query<T>(sql: string) {
          calls.push(sql);
          let rows: unknown[] = [];
          if (sql.includes('pg_export_snapshot()')) rows = [{
            token: '00000003-0000001B-1', visibility: '100:100:',
            login: connection.user, role: connection.user, database: connection.database, mode: 'on', major: 18,
          }];
          else if (sql.includes('AS visibility')) rows = [{ visibility: options.fail === 'visibility' ? '200:200:' : '100:100:' }];
          else if (sql.includes('AS isolation')) rows = [{
            login: connection.user, role: connection.user, database: connection.database,
            read_only: 'on', isolation: 'repeatable read', version: 180_007,
          }];
          else if (sql.includes('AS database_grants')) rows = [{ name: 'neondb_owner', create_role: true, memberships: [] }];
          else if (sql.includes('FROM pg_namespace') && sql.includes('AS count')) rows = [{ count: 0 }];
          else if (sql.includes('namespaces AS') && options.occupied) rows = [{
            kind: 'relation', name: 'public.<unexpected>', owner: 'neondb_owner',
            public_grants: [], other_grants: 0, effective_grants: {},
          }];
          else if (sql.includes('AS evidence')) rows = [{ evidence: [] }];
          else if (sql.includes('AS locked')) rows = [{ locked: true }];
          else if (sql.includes('AS clear')) rows = [{ clear: true }];
          return { rows: rows as T[] };
        },
      };
    },
    async dump(_connection: unknown, snapshot: string, file: string) {
      calls.push('dump');
      assert.equal(snapshot, '00000003-0000001B-1');
      if (options.fail === 'dump') throw new Error(syntheticSecret);
      await writeFile(file, 'synthetic encrypted archive', { mode: 0o600 });
    },
    encryptRoles(file: string, evidence: string) {
      calls.push('encrypt');
      assert.doesNotMatch(evidence, /password|synthetic-only/);
      if (options.fail === 'encryption') throw new Error(syntheticSecret);
      // The mock has no plaintext role values. It writes only a synthetic digest.
      return writeFile(file, sha256(evidence), { mode: 0o600 });
    },
    async verifyRoles(file: string, expected: string) {
      calls.push('decrypt');
      if (options.fail === 'decryption') throw new Error(syntheticSecret);
      assert.equal(await readFile(file, 'utf8'), expected);
    },
    async verifyArchive() {
      if (options.fail === 'catalog') throw new Error(syntheticSecret);
      return '; TOC Entries: 0\n; Format: CUSTOM\n';
    },
    async restore() {
      calls.push('restore');
      if (options.fail === 'restore') throw new Error(syntheticSecret);
    },
  };
}

test('backup publishes a verified manifest only after the snapshot, encrypted streams and both hashes pass', async (t) => {
  const dir = await temporaryDirectory(t);
  const deps = fakeDependencies();
  const result = await createProductionBackup(dir, 'pre-bootstrap', deps);
  assert.equal(result.checkpoint, 'pre-bootstrap');
  const file = await readRecoveryJson<BackupManifest>(join(dir, recoveryFiles.manifest));
  assert.deepEqual(file.data, result);
  await verifyBackupFiles(dir, result);
  assert.ok(deps.calls.indexOf('dump') < deps.calls.indexOf('ROLLBACK'));
  await writeFile(join(dir, recoveryFiles.archive), 'changed');
  await assert.rejects(verifyBackupFiles(dir, result), /checksum mismatch/);
  await writeFile(join(dir, recoveryFiles.manifest), 'not json');
  await assert.rejects(readRecoveryJson(join(dir, recoveryFiles.manifest)), /missing or invalid/);
});

test('wrong source metadata/credentials and interrupted or failed backup stages publish no manifest', async (t) => {
  for (const options of [{ wrongMetadata: true }, { wrongCredential: true }, ...(
    ['dump', 'encryption', 'decryption', 'catalog', 'visibility'] as const
  ).map((fail) => ({ fail }))]) {
    const dir = await temporaryDirectory(t);
    const deps = fakeDependencies(options);
    await assert.rejects(createProductionBackup(dir, 'pre-bootstrap', deps), (error) => {
      assert.doesNotMatch(productionRecoveryFailure(error), /synthetic-only-password/);
      return true;
    });
    if ('wrongMetadata' in options || 'wrongCredential' in options) assert.equal(deps.calls.includes('connect'), false);
    await assert.rejects(readRecoveryJson(join(dir, recoveryFiles.manifest)), /missing or invalid/);
  }
});

test('restore guard rejects fresh-state failures and a streaming failure leaves no success receipt', async (t) => {
  for (const options of [{ expired: true }, { occupied: true }, { fail: 'restore' as const }, {}]) {
    const dir = await temporaryDirectory(t);
    await createProductionBackup(dir, 'pre-bootstrap', fakeDependencies());
    const file = await readRecoveryJson<BackupManifest>(join(dir, recoveryFiles.manifest));
    const deps = {
      ...fakeDependencies(options),
      approvedPlan: async () => ({ data: { ...plan, manifestSha256: file.digest }, digest }),
    };
    if ('fail' in options || 'expired' in options || 'occupied' in options) {
      await assert.rejects(restoreProductionBackup(dir, 'restore', deps), (error) => {
        assert.doesNotMatch(productionRecoveryFailure(error), /synthetic-only-password/);
        return true;
      });
      assert.equal(deps.calls.includes('restore'), 'fail' in options);
      await assert.rejects(readRecoveryJson(join(dir, recoveryFiles.result)), /missing or invalid/);
    } else {
      await restoreProductionBackup(dir, 'restore', deps);
      await restoreProductionBackup(dir, 'verify-restore', deps);
      assert.equal((await readRecoveryJson<RestoreReport>(join(dir, recoveryFiles.report))).data.result, 'verified');
      await assert.rejects(restoreProductionBackup(dir, 'restore', deps));
      assert.equal(deps.calls.filter((call) => call === 'restore').length, 1);
    }
    await writeRecoveryJson(join(dir, 'test-inventory.json'), { syntheticOnly: true });
  }
});
