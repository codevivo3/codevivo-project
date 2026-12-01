import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertClaimFirst, assertSuppressionFirst, concurrencyStage, exerciseWithFixtureCleanup,
  fixtureDeleteIds, verifyClaimBoundary, withConcurrencyRunLock,
} from '../../scripts/discovery-suppression-concurrency-core';
import { CONCURRENCY_ISOLATION_REASON } from '../../scripts/discovery-suppression-preflight-core';
import { exactBaseline } from '../../scripts/discovery-suppression-migration-core';

const stages = [
  ['preflight', 'read-only-preflight'],
  ['apply-0005', 'apply-0005'],
  ['isolate-queue', 'suppress-two-copied-events'],
  ['validate-races', 'fixtures-and-claims'],
] as const;

test('each concurrency stage requires its own branch-scoped authorization', () => {
  for (const [command, suffix] of stages) {
    const allow = `discovery-v1-concurrency-test-${suffix}`;
    assert.equal(concurrencyStage([command], allow), command);
    assert.throws(() => concurrencyStage([command, 'extra'], allow));
    assert.throws(() => concurrencyStage([command], `discovery-v1-suppression-test-${suffix}`));
    assert.throws(() => concurrencyStage([command]));
    for (const [other] of stages.filter(([other]) => other !== command)) {
      assert.throws(() => concurrencyStage([other], allow));
    }
  }
});

const fixture = { invitation: 'i-test', brief: 'b-test', event: 'e-test', reference: 'CV-2026-AAAAAAAAAAAA' };
const inherited = ['copy-1', 'copy-2'];
const queue = () => [
  ...inherited.map((id) => ({
    id, delivery_status: 'suppressed', attempt_count: 0, suppressed_at: 'timestamp',
    event_type: 'project_brief_submitted', suppressed_by_role: 'codevivo_discovery_admin',
    suppression_reason: CONCURRENCY_ISOLATION_REASON,
  })),
  { id: fixture.event, brief_id: fixture.brief, reference: fixture.reference, event_type: 'project_brief_submitted' },
];

test('only the one manifested fixture can be eligible for either claim path', () => {
  verifyClaimBoundary(queue(), fixture, inherited);
  assert.throws(() => verifyClaimBoundary([...queue(), { id: 'foreign' }], fixture, inherited));
  assert.throws(() => verifyClaimBoundary(queue().slice(1), fixture, inherited));
  assert.throws(() => verifyClaimBoundary(queue(), fixture, [inherited[0], inherited[0]]));
  for (const state of ['pending', 'failed', 'processing', 'sent']) {
    const rows = queue();
    rows[0] = { ...rows[0], delivery_status: state };
    assert.throws(() => verifyClaimBoundary(rows, fixture, inherited));
  }
  const unverifiable = queue();
  unverifiable[1] = { ...unverifiable[1], suppression_reason: 'other' };
  assert.throws(() => verifyClaimBoundary(unverifiable, fixture, inherited));
  const substituted = queue();
  substituted[2] = { ...substituted[2], brief_id: 'other' };
  assert.throws(() => verifyClaimBoundary(substituted, fixture, inherited));
});

test('suppression-first requires an empty claim before and after releasing the lock', async () => {
  const calls: string[] = [];
  await assertSuppressionFirst(
    async () => { calls.push('lock'); }, async () => { calls.push('skip'); return []; },
    async () => { calls.push('commit'); }, async () => { calls.push('exclude'); return []; },
  );
  assert.deepEqual(calls, ['lock', 'skip', 'commit', 'exclude']);
  await assert.rejects(assertSuppressionFirst(
    async () => {}, async () => [{ id: 'unexpected' }],
    async () => { assert.fail('must stop before commit'); }, async () => [],
  ));
});

test('claim-first requires observed blocking and a post-commit ineligible rejection', async () => {
  const calls: string[] = [];
  let release!: () => void;
  const claimed = new Promise<void>((resolve) => { release = resolve; });
  await assertClaimFirst(async () => {
    calls.push('suppression sent');
    await claimed;
    throw Object.assign(new Error(), { code: '55000' });
  }, async () => { calls.push('wait verified'); },
  async () => { calls.push('commit'); release(); });
  assert.deepEqual(calls, ['suppression sent', 'wait verified', 'commit']);
  await assert.rejects(assertClaimFirst(
    async () => {}, async () => {}, async () => {},
  ));
  await assert.rejects(assertClaimFirst(
    async () => {}, async () => { throw new Error('no wait'); },
    async () => { assert.fail('must stop before commit'); },
  ), /no wait/u);
});

test('cleanup permits one exact owned parent and requires the isolated inherited baseline', () => {
  const row = { ...fixture, owned: true };
  assert.deepEqual(fixtureDeleteIds([row], fixture), [fixture.invitation]);
  for (const rows of [[], [row, row], [{ ...row, event: 'copied' }], [{ ...row, owned: false }]]) {
    assert.throws(() => fixtureDeleteIds(rows, fixture));
  }
  const baseline = { invitations: 12, briefs: 5, submitted: 2, outbox: 2, pending: 0 };
  exactBaseline(baseline, true);
  assert.throws(() => exactBaseline({ ...baseline, pending: 1 }, true));
  assert.throws(() => exactBaseline({ ...baseline, outbox: 3 }, true));
});

test('a second harness cannot enter until the first finishes cleanup and releases its session', async () => {
  const target = { host: 'pinned.example.test', database: 'neondb', user: 'migration', password: 'synthetic' };
  let held = false;
  const client = () => {
    let ownsLock = false;
    return {
      host: target.host,
      async connect() {},
      async query(sql: string) {
        if (sql.includes('current_database')) {
          return { rows: [{ database: target.database, role: target.user, login: target.user }] };
        }
        assert.match(sql, /pg_try_advisory_lock\(824011001\)/u);
        if (held) return { rows: [{ locked: false }] };
        held = ownsLock = true;
        return { rows: [{ locked: true }] };
      },
      async end() { if (ownsLock) held = false; },
    };
  };
  await assert.rejects(withConcurrencyRunLock(client(), target, async () => {
    await assert.rejects(withConcurrencyRunLock(client(), target, async () => {
      assert.fail('overlapping run entered');
    }), /run lock unavailable/u);
    assert.equal(held, true);
    throw new Error('test failure');
  }), /test failure/u);
  assert.equal(held, false);
  await withConcurrencyRunLock(client(), target, async () => assert.equal(held, true));
  assert.equal(held, false);
});

test('a failed race runs exact cleanup and a cleanup rejection stops the run', async () => {
  const calls: string[] = [];
  await assert.rejects(exerciseWithFixtureCleanup(async () => {
    calls.push('race failed');
    throw new Error('race failed');
  }, async () => {
    calls.push('cleanup');
  }), /race failed/u);
  assert.deepEqual(calls, ['race failed', 'cleanup']);
  await assert.rejects(exerciseWithFixtureCleanup(async () => {}, async () => {
    fixtureDeleteIds([{ ...fixture, event: 'foreign', owned: true }], fixture);
    assert.fail('cleanup must stop before issuing a delete');
  }), /fixture ownership mismatch/u);
});
