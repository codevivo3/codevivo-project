import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CONCURRENCY_ISOLATION_REASON, CONCURRENCY_TARGET, SUPPRESSION_REFERENCES,
  lifetime, prepareConcurrencyPreflight, readSuppressionEvidence, verifySuppressionBaseline,
  verifySuppressionHistory, verifySuppressionSession,
  type SuppressionClient, type SuppressionConnection, type SuppressionDependencies,
} from './discovery-suppression-preflight-core';
import {
  CONCURRENCY_MIGRATION_AUTHORIZATION, exactBaseline, inheritedFingerprint,
  runConcurrencyMigration, verifyPermissions,
} from './discovery-suppression-migration-core';

const stages = {
  preflight: 'discovery-v1-concurrency-test-read-only-preflight',
  'apply-0005': CONCURRENCY_MIGRATION_AUTHORIZATION,
  'isolate-queue': 'discovery-v1-concurrency-test-suppress-two-copied-events',
  'validate-races': 'discovery-v1-concurrency-test-fixtures-and-claims',
} as const;
type Stage = keyof typeof stages;
type Row = Record<string, unknown>;
type Fixture = { invitation: string; brief: string; event: string; reference: string };
const FIXTURE_REASON = 'Stage A.5.2.C synthetic race';

export function concurrencyStage(args: string[], allow?: string): Stage {
  const command = args[0] as Stage;
  assert.ok(args.length === 1 && Object.hasOwn(stages, command)
    && allow === stages[command], 'exact stage authorization required');
  return command;
}

export function verifyClaimBoundary(rows: Row[], fixture: Fixture, inheritedIds: readonly string[]) {
  assert.equal(new Set(inheritedIds).size, SUPPRESSION_REFERENCES.length);
  assert.equal(rows.length, inheritedIds.length + 1);
  assert.equal(rows.filter((row) => row.id === fixture.event
    && row.brief_id === fixture.brief && row.reference === fixture.reference
    && row.event_type === 'project_brief_submitted').length, 1);
  for (const id of inheritedIds) {
    assert.equal(rows.filter((row) => row.id === id && row.delivery_status === 'suppressed'
      && row.event_type === 'project_brief_submitted' && row.attempt_count === 0
      && row.suppressed_at != null && row.suppressed_by_role === 'codevivo_discovery_admin'
      && row.suppression_reason === CONCURRENCY_ISOLATION_REASON).length, 1);
  }
}

export function fixtureDeleteIds(observed: Row[], fixture: Fixture): string[] {
  assert.equal(observed.length, 1);
  const row = observed[0];
  assert.ok(row.invitation === fixture.invitation && row.brief === fixture.brief
    && row.event === fixture.event && row.reference === fixture.reference
    && row.owned === true, 'fixture ownership mismatch');
  return [fixture.invitation];
}

export async function withConcurrencyRunLock<T>(
  db: SuppressionClient, target: SuppressionConnection, operation: () => Promise<T>,
): Promise<T> {
  assert.equal(db.host, target.host);
  try {
    await db.connect();
    const identity = await db.query('SELECT current_database() AS database, current_user AS role, session_user AS login');
    assert.deepEqual(identity.rows, [{ database: target.database, role: target.user, login: target.user }]);
    // Same database-local key as the migration runner. Keep this dedicated direct
    // session open across both races, all fixture commits and cleanup.
    const { rows } = await db.query('SELECT pg_try_advisory_lock(824011001) AS locked');
    if (rows[0]?.locked !== true) throw new Error('concurrency run lock unavailable');
    return await operation();
  } finally {
    await db.end();
  }
}

export async function exerciseWithFixtureCleanup(
  exercise: () => Promise<void>, cleanup: () => Promise<void>,
) {
  try {
    await exercise();
  } finally {
    await cleanup();
  }
}

export async function assertClaimFirst(
  suppress: () => Promise<unknown>,
  waitForBlock: () => Promise<void>,
  commitClaim: () => Promise<void>,
) {
  const outcome = suppress().then(() => null, (error: unknown) =>
    error && typeof error === 'object' && 'code' in error ? error.code : null);
  await waitForBlock();
  await commitClaim();
  assert.equal(await outcome, '55000');
}

export async function assertSuppressionFirst(
  suppress: () => Promise<void>,
  claimWhileLocked: () => Promise<Row[]>,
  commitSuppression: () => Promise<void>,
  claimAfterCommit: () => Promise<Row[]>,
) {
  await suppress();
  assert.deepEqual(await claimWhileLocked(), []);
  await commitSuppression();
  assert.deepEqual(await claimAfterCommit(), []);
}

export async function executeConcurrencyStage(
  args: string[], allow: string | undefined, deps: SuppressionDependencies,
  report: (message: string) => void,
) {
  const command = concurrencyStage(args, allow);
  if (command === 'apply-0005') return runConcurrencyMigration(args, allow, deps);
  const isolated = command === 'validate-races';
  const applied = command !== 'preflight';
  const prepared = await prepareConcurrencyPreflight(deps, isolated ? 'isolated' : applied ? 'applied' : 'pending');
  const { baseline, expiresAt, migration, admin, runtime, hashes } = prepared;
  exactBaseline(baseline, isolated);
  if (!applied) return { baseline, expiresAt, inheritedReferences: SUPPRESSION_REFERENCES };

  const now = deps.now ?? Date.now;
  async function session<T>(
    target: SuppressionConnection, mode: 'read-only' | 'repeatable' | 'write',
    operation: (db: SuppressionClient, commit: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    lifetime(expiresAt, now());
    const db = deps.client(target);
    assert.equal(db.host, target.host);
    let active = false;
    try {
      await db.connect();
      await db.query(mode === 'read-only' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
        : mode === 'repeatable' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ WRITE'
          : 'BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE');
      active = true;
      await verifySuppressionSession(db, target, mode === 'read-only' ? 'on' : 'off');
      await db.query("SET LOCAL lock_timeout = '6s'");
      await db.query("SET LOCAL statement_timeout = '10s'");
      await db.query("SET LOCAL idle_in_transaction_session_timeout = '15s'");
      return await operation(db, async () => {
        assert.ok(active && mode !== 'read-only');
        await db.query('COMMIT');
        active = false;
      });
    } finally {
      try {
        if (active) await db.query('ROLLBACK');
      } finally {
        await db.end();
      }
    }
  }

  async function migrationEvidence(db: SuppressionClient, queueIsolated: boolean) {
    const evidence = await readSuppressionEvidence(db, true, queueIsolated);
    verifySuppressionHistory(evidence.migrations, hashes, true);
    exactBaseline(verifySuppressionBaseline(evidence, queueIsolated), queueIsolated);
    await verifyPermissions(db);
  }
  const snapshot = await session(migration, 'read-only', async (db) => {
    await migrationEvidence(db, isolated);
    return inheritedFingerprint(db, isolated ? true : 'isolate');
  });
  const suppress = (db: SuppressionClient, ref: string, reason: string) =>
    db.query('SELECT * FROM discovery.suppress_notification_event($1::text, $2::text)', [ref, reason]);

  if (command === 'isolate-queue') {
    let commitSent = false;
    try {
      await session(admin, 'repeatable', async (db, commit) => {
        const check = async (after: boolean) => {
          // Admin can read the application tables. History has already been checked as migration.
          const result = await db.query(`
            SELECT o.delivery_status, b.submission_reference AS reference, o.attempt_count,
              o.suppression_reason, o.suppressed_at, o.suppressed_by_role
            FROM discovery.notification_outbox o JOIN discovery.project_briefs b ON b.id = o.brief_id
          `);
          assert.equal(result.rows.length, 2);
          for (const reference of SUPPRESSION_REFERENCES) {
            assert.equal(result.rows.filter((row) => row.reference === reference
              && row.delivery_status === (after ? 'suppressed' : 'pending') && row.attempt_count === 0
              && (after ? row.suppression_reason === CONCURRENCY_ISOLATION_REASON
                && row.suppressed_at != null && row.suppressed_by_role === 'codevivo_discovery_admin'
                : row.suppression_reason === null && row.suppressed_at === null
                  && row.suppressed_by_role === null)).length, 1);
          }
          assert.equal(await inheritedFingerprint(db, 'isolate'), snapshot);
        };
        await check(false);
        for (const ref of SUPPRESSION_REFERENCES) {
          const { rows } = await suppress(db, ref, CONCURRENCY_ISOLATION_REASON);
          assert.equal(rows.length, 1);
          assert.equal(rows[0].outcome, 'suppressed');
        }
        await check(true);
        commitSent = true;
        await commit();
      });
      await session(migration, 'read-only', async (db) => {
        await migrationEvidence(db, true);
        assert.equal(await inheritedFingerprint(db, 'isolate'), snapshot);
      });
    } catch {
      throw new Error(commitSent
        ? 'isolation commit attempted; verify live state read-only before any retry'
        : 'isolation failed before commit; transaction abandoned');
    }
    return { expiresAt, branch: CONCURRENCY_TARGET.branch, isolated: 2, pending: 0 };
  }

  async function validateRaces() {
    const inheritedIds = await session(runtime, 'read-only', async (db) => {
      const result = await db.query('SELECT id FROM discovery.notification_outbox');
      assert.equal(result.rows.length, 2);
      return result.rows.map((row) => String(row.id));
    });
    const queue = (db: SuppressionClient) => db.query(`
      SELECT o.id, o.brief_id, o.event_type, o.delivery_status, o.attempt_count, o.suppressed_at,
        o.suppressed_by_role, o.suppression_reason, b.submission_reference AS reference
      FROM discovery.notification_outbox o LEFT JOIN discovery.project_briefs b ON b.id = o.brief_id
    `);
    const claim = async (db: SuppressionClient, fixture: Fixture, leaseCutoff = new Date(now() - 600_000)) => {
      const mode = await db.query("SELECT current_setting('transaction_isolation') AS isolation");
      assert.equal(mode.rows[0]?.isolation, 'repeatable read');
      const { rows } = await queue(db);
      verifyClaimBoundary(rows, fixture, inheritedIds);
      // Both the guard and function read the same repeatable-read snapshot. Concurrent
      // inserts cannot enter it, and conflicting writes to visible rows fail closed.
      const result = await db.query(`
        SELECT event_id, attempt_count
        FROM discovery.claim_notification_events(1, $1::timestamptz, 5)
      `, [leaseCutoff.toISOString()]);
      assert.ok(result.rows.every((row) => row.event_id === fixture.event));
      return result.rows;
    };

    const fingerprint = async (db: SuppressionClient, fixture: Fixture) => {
      const { rows } = await db.query(
        'SELECT to_jsonb(o)::text AS contents FROM discovery.notification_outbox o WHERE id = $1',
        [fixture.event],
      );
      assert.equal(rows.length, 1);
      return rows[0].contents;
    };

    async function runCase(label: string, exercise: (item: Fixture) => Promise<void>) {
      const item: Fixture = {
        invitation: randomUUID(), brief: randomUUID(), event: randomUUID(),
        reference: `CV-${new Date(now()).getUTCFullYear()}-${randomBytes(6).toString('hex').toUpperCase()}`,
      };
      assert.ok(!SUPPRESSION_REFERENCES.includes(item.reference));
      let mayExist = false;
      try {
        await session(migration, 'repeatable', async (db, commit) => {
          await migrationEvidence(db, true);
          assert.equal(await inheritedFingerprint(db, true), snapshot);
          // All inserts are INSERT-only and atomic; unique keys reject any collision.
          await db.query(`
            INSERT INTO discovery.invitations (id, token_hash, client_name, client_email, lifecycle_status, expires_at)
            VALUES ($1, $2, 'Concurrency fixture', $3, 'submitted', now() + interval '30 minutes')
          `, [item.invitation, randomBytes(32), `${item.invitation}@example.test`]);
          await db.query(`
            INSERT INTO discovery.project_briefs (id, invitation_id, schema_version, locale, state,
              submission_reference, submitted_at, submission_idempotency_id, submission_payload_hash)
            VALUES ($1, $2, '2.0', 'en', 'submitted', $3, now(), $4, $5)
          `, [item.brief, item.invitation, item.reference, randomUUID(), randomBytes(32)]);
          await db.query(`
            INSERT INTO discovery.notification_outbox (id, brief_id, event_type, idempotency_key)
            VALUES ($1, $2, 'project_brief_submitted', $3)
          `, [item.event, item.brief, `suppression-race:${item.event}`]);
          mayExist = true;
          await commit();
        });
        await exerciseWithFixtureCleanup(() => exercise(item), async () => {
          await session(migration, 'write', async (db, commit) => {
            // The admin role cannot lock the outbox against insertion. Use the already
            // verified migration role here so a new descendant cannot race the cascade.
            await db.query(`
              LOCK TABLE discovery.invitations, discovery.project_briefs, discovery.notification_outbox,
                discovery.sessions, discovery.invitation_inquiry_links IN SHARE ROW EXCLUSIVE MODE
            `);
            const owned = await db.query(`
              SELECT i.id AS invitation, b.id AS brief, b.submission_reference AS reference, o.id AS event,
                i.client_email = i.id::text || '@example.test'
                AND o.idempotency_key = 'suppression-race:' || o.id::text
                AND NOT EXISTS (SELECT 1 FROM discovery.sessions s WHERE s.invitation_id = i.id)
                AND NOT EXISTS (SELECT 1 FROM discovery.invitation_inquiry_links l WHERE l.invitation_id = i.id)
                AS owned
              FROM discovery.invitations i LEFT JOIN discovery.project_briefs b ON b.invitation_id = i.id
              LEFT JOIN discovery.notification_outbox o ON o.brief_id = b.id
              WHERE i.id = $1
            `, [item.invitation]);
            const ids = fixtureDeleteIds(owned.rows, item);
            const deleted = await db.query('DELETE FROM discovery.invitations WHERE id = $1 RETURNING id', ids);
            assert.deepEqual(deleted.rows, [{ id: item.invitation }]);
            await migrationEvidence(db, true);
            assert.equal(await inheritedFingerprint(db, true), snapshot);
            await commit();
          });
          await session(migration, 'read-only', async (db) => {
            await migrationEvidence(db, true);
            assert.equal(await inheritedFingerprint(db, true), snapshot);
            const { rows } = await db.query(`
              SELECT NOT EXISTS (SELECT 1 FROM discovery.sessions WHERE invitation_id = $1)
                AND NOT EXISTS (SELECT 1 FROM discovery.invitation_inquiry_links WHERE invitation_id = $1)
                AND NOT EXISTS (SELECT 1 FROM discovery.invitations WHERE id = $1)
                AND NOT EXISTS (SELECT 1 FROM discovery.project_briefs WHERE id = $2 OR submission_reference = $4)
                AND NOT EXISTS (SELECT 1 FROM discovery.notification_outbox WHERE id = $3 OR brief_id = $2) AS clean
            `, [item.invitation, item.brief, item.event, item.reference]);
            assert.equal(rows[0]?.clean, true);
          });
          mayExist = false;
          report('Fixture cascade, zero residue and inherited fingerprint verified');
        });
        report(`PASS ${label}`);
      } catch {
        if (mayExist) report(`Fixture residue unverified; synthetic parent ID: ${item.invitation}`);
        throw new Error(`${label} failed; stop and inspect the pinned branch`);
      }
    }

    await runCase('suppression locks first', async (item) => {
      const callClaim = (cutoff?: Date) => session(runtime, 'repeatable', (db) => claim(db, item, cutoff));
      await session(admin, 'write', (db, commit) => assertSuppressionFirst(
        async () => {
          const result = await suppress(db, item.reference, FIXTURE_REASON);
          assert.equal(result.rows[0]?.outcome, 'suppressed');
        },
        () => callClaim(), commit, () => callClaim(),
      ));
      await session(runtime, 'repeatable', async (db) => {
        const { rows } = await queue(db);
        verifyClaimBoundary(rows, item, inheritedIds);
        const row = rows.find((event) => event.id === item.event);
        assert.ok(row?.delivery_status === 'suppressed' && row.attempt_count === 0
          && row.suppressed_at != null && row.suppression_reason === FIXTURE_REASON
          && row.suppressed_by_role === 'codevivo_discovery_admin');
        const before = await fingerprint(db, item);
        assert.deepEqual(await claim(db, item, new Date(now() + 60_000)), []);
        for (const [sql, values] of [
          ['SELECT discovery.mark_notification_delivered($1, 1, $2) AS changed', [item.event, 'synthetic-only']],
          ['SELECT discovery.mark_notification_failed($1, 1, $2, NULL) AS changed', [item.event, 'synthetic-only']],
        ] as const) {
          assert.deepEqual((await db.query(sql, [...values])).rows, [{ changed: false }]);
        }
        assert.equal(await fingerprint(db, item), before);
      });
    });

    await runCase('claim locks first', async (item) => {
      await session(runtime, 'repeatable', async (db, commit) => {
        assert.deepEqual(await claim(db, item), [{ event_id: item.event, attempt_count: 1 }]);
        const claimant = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
        assert.ok(Number.isInteger(claimant));
        await session(admin, 'write', async (other) => {
          const waiter = (await other.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
          assert.ok(Number.isInteger(waiter) && waiter !== claimant);
          await assertClaimFirst(
            () => suppress(other, item.reference, FIXTURE_REASON),
            async () => {
              for (let attempt = 0; attempt < 20; attempt++) {
                const { rows } = await db.query(
                  'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked', [claimant, waiter],
                );
                if (rows[0]?.blocked === true) return;
                await delay(50);
              }
              throw new Error('row lock wait not observed');
            },
            commit,
          );
        });
      });
      await session(runtime, 'read-only', async (db) => {
        const { rows } = await queue(db);
        verifyClaimBoundary(rows, item, inheritedIds);
        const row = rows.find((event) => event.id === item.event);
        assert.ok(row?.delivery_status === 'processing' && row.attempt_count === 1
          && row.suppressed_at === null && row.suppression_reason === null && row.suppressed_by_role === null);
      });
    });
    return { expiresAt, baseline, verified: ['suppression-first', 'claim-first'], fixtureResidue: 0 };
  }

  lifetime(expiresAt, now());
  return withConcurrencyRunLock(deps.client(migration), migration, validateRaces);
}
