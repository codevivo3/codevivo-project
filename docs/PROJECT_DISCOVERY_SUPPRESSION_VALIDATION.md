# Notification suppression validation

For active worker operation and suppression, see
[Discovery Notification Worker](PROJECT_DISCOVERY_NOTIFICATION_WORKER.md).
The two pinned A.5 disposable targets and their dedicated credentials were
retired on 3 December 2026. Their one-off CLI commands are retired. The
validated migration `0005` SHA-256 remains
`1e0d80062c820a3b396c2eafd74e9409412ef90101be3ce3d1f9ee14ab951ea5`.

The database regressions and harness implementations remain available for
future authorized validation against a newly verified disposable target.
A future exercise must verify target isolation, migration history, privileges
and inherited state. Use an owned fixture manifest, an exclusive test window,
and bounded transactions. Before any global claim, prove in its transaction
snapshot that every eligible event belongs to that manifest. Verify both
lock orders, lease and finalizer exclusion, inherited fingerprints, and zero
fixture residue. Keep workers and schedulers off and use SQL only.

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
the two historical references listed under final validation evidence.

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
