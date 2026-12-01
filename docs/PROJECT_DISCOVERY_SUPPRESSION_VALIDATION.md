# Stage A.5.2 notification suppression validation

These are procedures for separately authorized integration stages. Keep the
Discovery worker and scheduler disabled. Use database clients only, with no
application deployment, provider client, Resend credential, or network delivery.

## Migration gate

The only migration target is project `round-tree-42808727`, branch
`discovery-v1-suppression-test` (`br-square-math-bahpb3m8`), parent
`discovery-validation` (`br-winter-block-bagymuuk`), endpoint
`ep-old-unit-ba99z2ut`, Frankfurt (`aws-eu-central-1`), and database `neondb`.
Migration and administration use the dedicated direct Keychain URLs and the
runtime role uses the dedicated pooled URL. Independently confirm that the
disposable branch is not connected to any running worker or other writer.

After separate authorization, run from the repository root:

```sh
DISCOVERY_SUPPRESSION_MIGRATION_ALLOW=discovery-v1-suppression-test-apply-0005 \
  npm run discovery:suppression:migrate -- apply-0005
```

The executor requires two hours of remaining branch lifetime. It repeats
the approved preflight, then locks the migration history and affected tables
and rechecks the exact 12 invitations, 5 briefs, 2 submitted briefs, 2 outbox
rows and 2 pending rows. It verifies the recorded versions and checksums for
`0001`–`0004`, applies only the pinned bytes of `0005` and inserts one history
row in the same transaction. Expected SHA-256:

```text
1e0d80062c820a3b396c2eafd74e9409412ef90101be3ce3d1f9ee14ab951ea5
```

Require `MIGRATION_OK`. The catalog checks verify validated state and metadata
constraints, typed columns, SECURITY DEFINER ownership, pinned search path,
admin EXECUTE, absence of PUBLIC/runtime EXECUTE, denial of direct outbox
mutations, and preservation of runtime worker EXECUTE grants. The executor
compares an in-memory fingerprint of existing invitations, briefs and outbox
rows before and after the migration, excluding the three newly added columns.
Migration history and the post-migration catalog are also read after commit.

If SQL or pre-commit verification fails, stop after rollback and read-only
verification. If commit acknowledgement, post-commit verification, or cleanup
fails, verify history, schema and the inherited baseline read-only on the exact
target before deciding what happened. Do not retry automatically, restore old
privileges, change the checksum or edit the migration.

## By-reference suppression cases on the pinned branch

Require separate fixture authorization and the same exact-target checks,
with `0005` recorded once at the approved checksum. The pre-migration
preflight intentionally fails on an already migrated database. The permanent
validation administration CLI profile points elsewhere and must not be used
for this branch.

1. Retain the expected counts and take an in-memory snapshot of the inherited
   rows keyed by their IDs. Both `CV-2026-987BBC7F3465` and
   `CV-2026-10E9DC03CC72` must stay pending and unattempted. Use a fresh
   per-run UUID manifest for synthetic invitation, brief and event IDs. Use
   synthetic identities under `example.test` and fresh valid
   `CV-<year>-<12 uppercase hex>` references. Reject collisions before
   inserting and verify ownership of each fixture by its full ID chain.
2. With the dedicated admin login, call
   `discovery.suppress_notification_event(reference, reason)` using parameters
   and only references from the fixture manifest. An eligible event returns
   `suppressed`; verify the status, zero attempts, absent provider evidence and
   stored reason, timestamp and authenticated admin role. Call it again with
   a different reason. Require `already_suppressed` and unchanged original
   metadata. Compare the submitted brief before and after.
3. Use separate fixture cases or savepoints for expected failures. Require
   `P0002` for an unused reference, `21000` for two matching event rows on
   one synthetic brief, and `55000` for processing, failed or sent status,
   pending with a previous attempt, and pending with retry/attempt/error
   evidence. Exercise provider acceptance with a synthetic sent row and a
   fake provider ID. Independently verify that the existing constraint rejects
   adding a provider ID to a pending row, and that suppressed rows require
   all audit fields while nonsuppressed rows prohibit them. Establish unusual
   but constraint-valid fixtures only with the separately approved fixture
   loader on this disposable branch. Keep the runtime and admin grants intact.
4. Require denied suppression with the restricted runtime login. Verify
   PUBLIC denial through the catalog, and verify admin direct outbox UPDATE
   and DELETE are denied using only synthetic rows in rollback-protected
   probes. Compare the inherited snapshot again.
5. Delete only the manifested synthetic parent invitations as admin after
   verifying their exact IDs and descendants. Verify those briefs and events
   cascade, all fixture IDs are absent, all baseline counts are restored, and
   every inherited row is unchanged. On any mismatch stop and record the
   affected fixture IDs or counts privately. Never broaden cleanup criteria.

## Claim and concurrency gate

The production SQL claim function chooses from a global queue. A transaction
rollback or a filter on its returned rows cannot restrict what it claims.
The pinned branch contains inherited pending events, so the migration executor
has no fixture or claim command and reports `claim_tests=blocked`.

The two claim races require a separately authorized and pinned, short-lived
schema-only disposable environment based on the validation schema, with
`0001`–`0005` verified and **zero inherited outbox events** before seeding.
Its exact project, branch, parent, endpoint, hosts, database, credentials and
expiry must be verified independently. The current executor must reject that
target. Prepare a separate guarded invocation only after the owner approves
the target and fixture writes there. If a schema-only target cannot be
established, leave the claim tests blocked.

For each claim-race case, start with a single approved eligible fixture and
assert that every outbox row belongs to the fixture manifest. Use an exclusive
test window with the scheduler and workers disabled. Use independent admin
and runtime database sessions whose transactions can be held open, with
bounded lock and statement timeouts. Invoke SQL functions directly:

- **Suppression first.** Session A suppresses but holds its transaction.
  Session B calls the claim function and must return zero for the locked
  fixture. Commit A and confirm a subsequent claim still returns zero.
- **Claim first.** Session B claims and holds the fixture's lock. Send the
  suppression call from A and verify it waits. Commit B and require A to
  reject with `55000`. Confirm one claimed attempt and no suppression
  metadata.
- With a separate suppressed fixture, run the ordinary and expired-lease
  claim paths, plus both fenced finalizers using its fixture event ID. Require
  zero claims and both finalizers to return false. Confirm no change to the
  original audit record. Never invoke the dispatcher.

Roll back open transactions on any failure. Clean up only manifest-owned
parents and verify zero fixture residue. Keep both environments and their
records intact if ownership, outcome or cleanup cannot be verified.

## Stage A.5.2.C — Second disposable branch

Schema-only branching was unavailable with the inherited legacy Contact role.
For this exercise, use only `discovery-v1-concurrency-test`
(`br-soft-unit-balupj6f`), its pinned endpoint `ep-ancient-sun-bai79yp5` and
the dedicated concurrency-test Keychain credentials. The first disposable
branch remains claim-blocked. Reserve an exclusive test window with workers,
schedulers and other writers disconnected from this branch. Before approving
C3, verify that no deployment, scheduled job, or manual worker invocation
targets the disposable endpoint, and keep it that way until cleanup finishes.
The C3 advisory lock excludes overlapping guarded runs and the migration
runner. Other clients can ignore that lock.

Each command needs its own explicit developer authorization. All stages
independently verify the Neon identity and require two hours of remaining
branch lifetime. Start from the repository root.

```sh
DISCOVERY_CONCURRENCY_ALLOW=discovery-v1-concurrency-test-read-only-preflight \
  npm run discovery:suppression:concurrency -- preflight

DISCOVERY_CONCURRENCY_ALLOW=discovery-v1-concurrency-test-apply-0005 \
  npm run discovery:suppression:concurrency -- apply-0005

DISCOVERY_CONCURRENCY_ALLOW=discovery-v1-concurrency-test-suppress-two-copied-events \
  npm run discovery:suppression:concurrency -- isolate-queue

DISCOVERY_CONCURRENCY_ALLOW=discovery-v1-concurrency-test-fixtures-and-claims \
  npm run discovery:suppression:concurrency -- validate-races
```

1. **C1** verifies all three logins, pending `0005`, the history for
   `0001`–`0004`, and the copied baseline of 12 invitations, 5 briefs,
   2 submitted briefs and 2 outbox rows, both pending. Any additional or
   altered notification blocks the workflow.
2. **C2 migration** uses the existing locked, transactional migration path
   and approved `0005` checksum. It does not isolate the queue.
3. **C2 isolation** calls the admin suppression function for exactly the two
   inherited references in one transaction on the second disposable branch.
   The copied events acquire terminal audit records. The invitations and
   briefs survive. An in-memory fingerprint verifies the remaining row
   contents, excluding only the fields expected to change during suppression.
   Require both rows suppressed and zero pending. This terminal operation has
   no unsuppression command. After an uncertain commit, inspect state read-only
   before deciding how to proceed.
4. **C3** verifies that the two copied events carry the expected audit reason
   and role. Before every claim, the runtime session proves that the visible
   queue contains exactly those two terminal events and one manifested
   fixture. The guard and claim use the same repeatable-read snapshot. This
   also protects the worker function's attempt-exhaustion update. A snapshot
   conflict or unrecognized row is a failure. The harness observes the
   claim-first lock wait before committing the claimant and checks the
   suppression-first case before and after the admin commit. It also checks
   the expired-lease path, both finalizers and unchanged audit metadata.
   After an acknowledged fixture commit, cleanup runs even if the race fails.
   The migration role locks the fixture tables against concurrent writes,
   verifies the manifest, deletes only its synthetic parent, and checks the
   isolated baseline before commit and again afterwards. An ownership
   mismatch rolls back cleanup. For an uncertain commit or unverified cleanup,
   stop and inspect the reported synthetic parent ID read-only.

## Stage A.5.3 — Permanent validation

The developer reported Stage A.5.2 complete. Migration `0005` passed on both
disposable branches. By-reference suppression, replay, permissions and
constraints passed on the first branch. Both lock orders passed on the
concurrency branch. Fixture residue was zero and inherited fingerprints were
verified. No dispatcher or email provider was invoked.

The permanent-validation gate reuses the approved project and parent pins
from the existing validation guard. It accepts only branch
`discovery-validation` (`br-winter-block-bagymuuk`), its parent
`production` (`br-wispy-breeze-bakkpibs`), endpoint `ep-late-sea-bas88ozp`,
region `aws-eu-central-1` and database `neondb`. The parent is checked only
through Neon metadata. The validation branch must have no expiration. Both
disposable profiles retain their two-hour minimum.

Use the permanent-validation Keychain migration and admin URLs on the direct
host and the runtime URL on the pooled host. Keep workers and schedulers
disabled and reserve a window without concurrent writers. Each invocation
requires separate developer approval.

```sh
DISCOVERY_PERMANENT_SUPPRESSION_ALLOW=discovery-validation-0005-read-only-preflight \
  npm run discovery:suppression:permanent -- preflight

DISCOVERY_PERMANENT_SUPPRESSION_ALLOW=discovery-validation-apply-0005 \
  npm run discovery:suppression:permanent -- apply-0005
```

Preflight requires the approved `0001`–`0004` history, the pinned local
`0005` checksum, and `0005` pending. Require 12 invitations, 5 briefs,
2 submitted briefs and 2 outbox events, both pending and unattempted, with
the two inherited references documented above.

The migration command repeats preflight, then verifies history and baseline
under lock, applies only the approved `0005` bytes and records the checksum
transactionally. It checks catalog permissions, inherited-row counts and
fingerprints before and after commit. Require `PERMANENT_SUPPRESSION_MIGRATION_OK`.
The two events remain pending. Suppressing them needs separate approval.
On an uncertain commit or failed post-commit check, inspect history and
inherited state read-only before any retry.

## Stage A.5.5 — Final validation evidence

The developer reported that the permanent validation preflight, migration
`0005` and interactive admin confirmation all passed. Independent read-only
verification on `br-winter-block-bagymuuk` confirmed one entry per approved
migration `0001`–`0005` with matching checksums, 12 invitations, 5 briefs,
2 submitted briefs and exactly 2 outbox events. Both events were suppressed
with zero attempts and no retry, attempt, error, delivery or provider evidence.
There were zero pending, processing, failed or sent events.

| Synthetic submission | Suppressed at (UTC) | Suppressed by |
| --- | --- | --- |
| `CV-2026-987BBC7F3465` | `2026-12-01T17:06:01.824Z` | `codevivo_discovery_admin` |
| `CV-2026-10E9DC03CC72` | `2026-12-01T17:07:10.403Z` | `codevivo_discovery_admin` |

Both stored reasons are non-empty and refer to testing. Their exact wording
was not supplied as baseline evidence. Both original submission references
still identify submitted briefs with non-empty answers. The migration run compared inherited
fingerprints before and after applying `0005`, according to the reported
success. No historical brief payload or retained digest was available for an
independent comparison of the current answer contents.

The developer reported both live lock-order cases passed with zero synthetic
residue and unchanged inherited fingerprints. The suppression-first case
requires the future lease-cutoff claim to return zero and both fenced
finalizers to return false, and compares the fixture's audit record before
and after these probes. The pass is based on the reported harness run.
This verification did not rerun claims or finalizers.

The post-suppression check can be rerun with separate read-only approval:

```sh
DISCOVERY_PERMANENT_SUPPRESSION_ALLOW=discovery-validation-0005-read-only-verify \
  npm run discovery:suppression:permanent -- verify-suppressed
```

The verification prints only identity, counts and sanitized audit evidence.
The unexplained `HelloWorld` prefix reported from the migration terminal
output was not found in repository source or reproduced with the verification
command. Its source remains unconfirmed.

Release checks passed with 234 Discovery tests and 9 database checks.
Six live tests were deliberately skipped in the regression suites.
TypeScript, ESLint with zero warnings, and whitespace validation passed.
