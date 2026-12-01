# Project Discovery Notification Worker

Project Discovery final submission creates one durable
`project_brief_submitted` outbox event in the same transaction that makes the
brief immutable. Delivery is separate: a notification failure cannot roll back
or repeat the client submission.

The server-only worker exposes one bounded batch at:

`GET /api/internal/discovery-notifications`

It is disabled unless `DISCOVERY_OUTBOX_WORKER_ENABLED` is exactly `true` and
requires `Authorization: Bearer <DISCOVERY_OUTBOX_WORKER_SECRET>`. The endpoint
returns only aggregate counters, sets `Cache-Control: no-store, max-age=0`, and
never returns event identifiers, client details, questionnaire answers,
provider responses, or credentials.

## Runtime configuration

- `DATABASE_URL`: pooled connection for `codevivo_discovery_runtime`.
- `RESEND_API_KEY`: server-only transactional-email credential.
- `DISCOVERY_NOTIFICATION_TO`: approved internal recipient address.
- `DISCOVERY_OUTBOX_WORKER_ENABLED`: `false` until migration and controlled
  verification are complete.
- `DISCOVERY_OUTBOX_WORKER_SECRET`: dedicated 32–256 byte printable bearer
  secret. Do not reuse Contact, invitation, session, or scheduler credentials.

Migration `0004_discovery_final_submission.sql` owns the notification claim and
finalization boundary. The runtime role can execute the three narrow functions
but cannot directly insert or update outbox delivery state. Claims use
`FOR UPDATE SKIP LOCKED`, a ten-minute lease, attempt fencing, a 20-event batch,
and concurrency of three. Provider calls occur after the claim transaction has
closed.

Migration `0005_discovery_notification_suppression.sql` adds the terminal
`suppressed` state for an administrator to intentionally prevent delivery of
one exact, never-attempted event. Suppressed events are not pending, failed, or
processing, so they are excluded from initial claims, retries, expired-lease
recovery, and delivery finalization. Suppression preserves the submitted brief
and records the original reason, timestamp, and authenticated database role.
It is not triggered by invitation revocation and has no automatic reversal.
The administration role retains outbox read access but migration `0005` removes
its legacy direct outbox update and delete privileges; intentional suppression
must pass through the secured function. Parent-record deletion remains a
separately authorized retention operation and is not part of suppression.

## Delivery and privacy

The CodeVivo-facing email contains only the submission reference, client name
and email, questionnaire locale, and submission timestamp. It intentionally
excludes questionnaire answers. Complete brief retrieval remains an
administrative database workflow using the submission reference; this
iteration does not add a public or production administration interface.

The database event idempotency key is reused as Resend's idempotency key.
Temporary, rate-limit, concurrent-idempotency, and ambiguous outcomes retry
with bounded exponential backoff. Configuration, validation, authorization,
and conflicting-idempotency errors are terminal. A stale worker cannot finalize
a newer attempt. If Resend accepted a message but finalization failed, the
lease is left intact and the next attempt reuses the same key.

Resend retains idempotency records for 24 hours. Recovery beyond that window is
at-least-once and can duplicate the internal notification; it is not an
exactly-once guarantee.

## Validation-only single-event delivery

The local command pins permanent `discovery-validation`
(`br-winter-block-bagymuuk`, endpoint `ep-late-sea-bas88ozp`, database
`neondb`) and verifies Neon metadata and the applied migration history.
Use the existing macOS Keychain items under account `codevivo-project`:

- `codevivo.discovery.recovery.neon-api-key`
- `codevivo.discovery.migration.database-url` and
  `codevivo.discovery.admin.database-url`, on the pinned direct host
- `codevivo.discovery.runtime.database-url`, on the pinned pooled host

The migration credential holds the same advisory lock as the guarded
migration and concurrency tools. All claim and finalization SQL runs as the
restricted runtime role. Keep the Preview worker, schedulers and external
writers off until reconciliation and cleanup finish. The advisory lock
coordinates guarded commands and does not fence clients that ignore it.

1. **Read-only configuration approval.** In a private local process set
   `DISCOVERY_OUTBOX_WORKER_ENABLED=false`, `DISCOVERY_NOTIFICATION_TO` to
   one internal mailbox, and `DISCOVERY_ONE_SHOT_APPROVED_TO` independently
   from the owner's approval for that exact mailbox. Securely inject the
   validation-scoped sending key as `DISCOVERY_ONE_SHOT_RESEND_API_KEY`; the
   application key is not used. Leave `RESEND_BASE_URL` unset. Confirm in
   Resend that the key belongs to the intended validation configuration and
   can use the existing `contact@codevivo.dev` sender. Confirm no worker,
   external writer, or scheduler targets this branch. Run:

   ```sh
   DISCOVERY_ONE_SHOT_ALLOW=discovery-validation-verify-one-shot-config \
     npm run discovery:notify-one -- verify-config
   ```

   This checks local credential syntax and reader identity, migrations, and
   the original two-row suppressed queue. It makes no Resend request and
   cannot establish provider authentication or remote scheduling state.

2. **Fixture preflight and creation approvals.** Run each command under
   its own approval:

   ```sh
   DISCOVERY_FIXTURE_ALLOW=discovery-validation-fixture-preflight \
     npm run discovery:notify-fixture -- preflight

   DISCOVERY_ONE_SHOT_EXCLUSIVE=confirmed-no-worker-scheduler-or-writers \
   DISCOVERY_OUTBOX_WORKER_ENABLED=false \
   DISCOVERY_FIXTURE_ALLOW=discovery-validation-fixture-create \
     npm run discovery:notify-fixture -- create
   ```

   Before creating, set `DISCOVERY_ONE_SHOT_RECEIPT_DIR` to a user-owned
   private directory as described below. The command creates one synthetic
   invitation, temporary database session and draft. It validates fictional
   answers and calls the existing submission function, which writes the
   submitted brief and outbox event. It then revokes the fixture invitation
   with an event-specific ownership marker and removes the temporary session
   before commit. It never issues a usable invitation link or invokes a
   provider.

   Keep the private fixture manifest, and use the returned event UUID and
   submission reference as `EVENT_ID` and `SUBMISSION_REFERENCE`. Verify
   the fixture under separate read-only approval:

   ```sh
   DISCOVERY_FIXTURE_ALLOW="discovery-validation-fixture-verify:${EVENT_ID}:${SUBMISSION_REFERENCE}" \
     npm run discovery:notify-fixture -- verify "$EVENT_ID" "$SUBMISSION_REFERENCE"
   ```

   Require `state=pending` and zero attempts before authorizing delivery.
   The command verifies exact ownership, applied migration checksums, and
   the two historical suppressed rows. An interrupted creation may leave a
   manifest even if the transaction rolled back. Preserve it and verify
   state read-only before deciding how to proceed.

3. **Single delivery approval.** Put the approved UUID and reference into
   `EVENT_ID` and `SUBMISSION_REFERENCE`. Use a pre-existing, user-owned
   private directory outside the repository, mode `0700`, and export its
   absolute canonical path as `DISCOVERY_ONE_SHOT_RECEIPT_DIR`. Keep that
   same directory and its exclusive per-event receipt for the full test.
   Run once under explicit authorization for that event, reference and
   mailbox:

   ```sh
   DISCOVERY_ONE_SHOT_EXCLUSIVE=confirmed-no-worker-scheduler-or-writers \
   DISCOVERY_ONE_SHOT_ALLOW="discovery-validation-send-one:${EVENT_ID}:${SUBMISSION_REFERENCE}" \
     npm run discovery:notify-one -- send "$EVENT_ID" "$SUBMISSION_REFERENCE"
   ```

   The command requires exactly one additional invitation, submitted brief,
   and event. In one repeatable-read transaction it checks every outbox row,
   claims exactly the approved pending event and verifies the returned
   identity and fixture payload before commit. Resend is called only after
   claim commit, with the original idempotency key and a ten-second timeout.
   The worker endpoint and automatic retry are unused. The receipt contains
   synthetic identifiers, disposition and a validated provider message ID
   when available. It contains no recipient, message content or credential.

4. **Read-only verification approval.** Verify the event with:

   ```sh
   DISCOVERY_ONE_SHOT_ALLOW=discovery-validation-verify-one-shot-delivery \
     npm run discovery:notify-one -- verify-delivery "$EVENT_ID" "$SUBMISSION_REFERENCE"
   ```

   Compare the provider ID to the private receipt, confirm the provider
   outcome through approved Resend dashboard access, and ask the authorised
   recipient to confirm receipt. Acceptance evidence alone does not prove
   inbox delivery.

5. **Explicit reconciliation or cleanup approval.**

   - `sent` means acceptance and database finalization succeeded.
   - `provider-rejected` means definitive rejection. The command attempts
     terminal failure finalization with no retry. If it cannot finalize,
     inspect the exact fixture and preserve the evidence.
   - `provider-accepted-finalization-unconfirmed` includes the validated
     provider ID in the receipt and sanitized acceptance output when
     available. Read the database first to resolve a possible committed
     finalization. If the event is still on attempt 1 in `processing`,
     separately approve a database-only fenced reconciliation using the
     same event ID and known provider message ID.
   - `acceptance-uncertain` leaves the claim in `processing`. A timeout,
     provider conflict, crash or transport failure can conceal acceptance.
     Preserve the receipt, inspect the provider dashboard using the
     synthetic reference and approved mailbox, and reconcile before taking
     further action. Keep the worker and scheduler off, including after the
     lease expires. Do not retry under a new key or delete the receipt to
     enable another send. Provider deduplication is limited to 24 hours.

   When retention policy permits deletion and the delivery outcome has been
   reconciled, separately approve cleanup:

   ```sh
   DISCOVERY_ONE_SHOT_EXCLUSIVE=confirmed-no-worker-scheduler-or-writers \
   DISCOVERY_OUTBOX_WORKER_ENABLED=false \
   DISCOVERY_FIXTURE_RECONCILED=confirmed-reconciled-and-retention-approved \
   DISCOVERY_FIXTURE_ALLOW="discovery-validation-fixture-cleanup:${EVENT_ID}:${SUBMISSION_REFERENCE}" \
     npm run discovery:notify-fixture -- cleanup "$EVENT_ID" "$SUBMISSION_REFERENCE"
   ```

   Cleanup requires the exact manifest, matching database ownership and
   a private receipt proving provider acceptance with the same finalized
   message ID, or a confirmed rejection with terminal database failure
   and no retry. It writes a new private cleanup evidence record before
   deleting only the verified fixture parent. It then verifies zero fixture
   residue and compares the fingerprint of unrelated Discovery rows, including
   the two historical suppressed events, before and after the delete.
   This preserves evidence outside the database. Keep the fixture and
   private evidence if retention forbids deletion or if a claim, receipt,
   or outcome remains uncertain. A blocked or ambiguous cleanup requires
   read-only inspection before further action.

### Stage A.6 controlled delivery result

The approved one-shot run on permanent validation delivered one synthetic
notification for `CV-2026-17463889379F` from `contact@codevivo.dev` to the
authorized internal mailbox `hello@codevivo.dev`. The developer verified
the Resend key was sending-only and scoped to `codevivo.dev`. The private
receipt recorded provider acceptance and the message ID. Before cleanup,
an independent database check matched that ID to `sent` at attempt 1.
The developer separately confirmed mailbox receipt.

The focused regressions exercise replay prevention after a committed claim,
including an accepted send whose database finalization fails. The controlled
live run used one send, so it did not test a second provider request. Resend
idempotency is time-limited, and provider acceptance and database
finalization remain separate operations.

The owner approved retention disposal and ran the guarded fixture cleanup,
which returned `fixture-removed`. Keep the private fixture manifest, delivery
receipt and cleanup evidence until their retention period is approved.
Independent read-only verification after cleanup matched all three private
records and found no fixture invitation, session, brief, inquiry link or
outbox event. Permanent validation was back at 12 invitations, 5 briefs
and 2 submitted briefs. Its only 2 outbox events were historically
suppressed, with zero pending, processing, failed or sent events. Their
recorded references, suppression timestamps, admin role, and zero-attempt
evidence matched A.5. Both testing reasons were present. The prior baseline
did not retain their verbatim text for an independent comparison.
Migration `0005` retained its approved checksum.
Global worker and scheduler activation remain separate approval gates.

### Mandatory pre-production cleanup inventory

This inventory records proposed dispositions. Execute cleanup only under
separate approval after confirming the resources and their dependencies.

| Resource | Disposition | Scope |
| --- | --- | --- |
| Migration `0005`, guarded admin suppression, queue and provider regressions | KEEP | Preserve applied SQL and checksum, operational tooling, and all permanent database, security and notification regression coverage. |
| A.5/A.6 validation scripts and harnesses | CONSOLIDATE | Retain shared target guards, read-only verification and reusable test helpers. Review the disposable by-reference/concurrency runners and fixture/send entry points for retirement after their evidence and regression coverage are retained. |
| Temporary npm commands | CONSOLIDATE | Review `discovery:suppression:{preflight,migrate,concurrency,permanent}` and `discovery:notify-{one,fixture}` alongside their scripts. Retain any still required for approved permanent-validation operations. |
| Disposable Neon branches and credentials | REMOVE | Verify expiry or removal of `br-square-math-bahpb3m8` and `br-soft-unit-balupj6f`; retire only their dedicated `codevivo.discovery.suppression-test.*` and `codevivo.discovery.concurrency-test.*` Keychain items. Keep permanent validation and its separate credentials. |
| A.6 sending-only Resend key and temporary environment | REMOVE | Revoke only the dedicated A.6 key when evidence review is complete. Clear one-shot and fixture approval variables and other test-only overrides. Preserve shared settings and keep the worker disabled. |
| Private receipt directory and evidence | KEEP | Retain the manifest, delivery receipt and cleanup record outside Git with restricted access. Approve an evidence-retention period before any deletion. |
| Generated development changes | REMOVE | Exclude the generated `next-env.d.ts` delta from the Stage A.6 commit and review it during cleanup. |
| Temporary runbooks | CONSOLIDATE | Preserve the A.5/A.6 verification record and durable operating instructions. Archive obsolete disposable branch and test-only procedures once the reusable workflow is settled. |

## Activation and scheduling

No scheduler is configured by the repository. Reuse the approved external
HTTPS scheduler pattern only after production authorization:

1. Apply and checksum-verify migrations in order through `0005`.
2. Verify the runtime has function execution but no direct outbox insert or
   delivery-column update privileges.
3. Configure environment-isolated database, Resend, recipient, and worker
   secrets with the worker disabled.
4. Deploy and verify disabled, unauthorized, and controlled empty-batch paths.
5. Enable the worker in the intended environment and configure an HTTPS `GET`
   every five minutes with the bearer secret in the `Authorization` header,
   never in the URL.
6. Monitor non-200 responses and aggregate failure counters.

Overlapping invocations are safe. Missed schedules leave events durable for a
later invocation. Emergency shutdown is performed by disabling the scheduler,
setting `DISCOVERY_OUTBOX_WORKER_ENABLED=false`, and deploying that environment
snapshot. Rotating the dedicated worker secret revokes scheduler access without
invalidating client invitations or sessions.
