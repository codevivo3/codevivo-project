# Contact Notification Worker

The contact notification worker exposes one server-only dispatcher batch at:

`GET /api/internal/contact-notifications`

The route is reachable over HTTPS, but it fails closed unless the worker is
explicitly enabled and the request supplies the dedicated bearer secret. It
does not use Project Discovery credentials and it does not accept credentials
in the URL.

## Required environment

- `CONTACT_OUTBOX_WORKER_ENABLED`: set to `true` only after the activation
  checklist is complete. Every other value keeps the endpoint disabled.
- `CONTACT_OUTBOX_WORKER_SECRET`: a dedicated, randomly generated bearer token
  containing 32 to 256 printable, non-whitespace bytes.
- `CONTACT_DATABASE_URL`: the pooled connection for the restricted
  `codevivo_contact_runtime` role.
- `RESEND_API_KEY`: the restricted Resend credential used for transactional
  contact notifications.

Use different worker secrets for validation and production environments. Never
commit them, put them in URLs, reuse them for another service, or include them
in logs and support requests.

## Production activation

1. Confirm the Production Neon project, branch, endpoint, database, and
   migration role through the existing exact-target checks. Verify the
   ledger and local checksums for `0001`–`0005` and that only
   `0006_contact_structured_names.sql` is pending. Its candidate
   SHA-256 is `d89c4ada963f9a8de59a94fdb2b107f37d13a25b4572ef31e5f0be7da0c6bcbc`.
   Use a fresh initialized backup with a signed, independently verified
   restore. The existing gate pins Production, the prior five migrations,
   the exact `0006` bytes, the restored baseline and the recovery trust.
   The backup and restore evidence must each be less than 24 hours old.
   Generate and review the private, unsigned approval with:

   ```sh
   DISCOVERY_PRODUCTION_RECOVERY_DIR="$RECOVERY_DIR" \
   DISCOVERY_PRODUCTION_CHANGE_ALLOW=discovery-production-prepare-contact-0006-approval \
   npm run discovery:production:change -- prepare-contact-0006-approval
   ```

   Use the pinned approver to sign `contact-0006-approval.json` with the
   existing detached-signature procedure. After explicit authorization:

   ```sh
   DISCOVERY_PRODUCTION_RECOVERY_DIR="$RECOVERY_DIR" \
   DISCOVERY_PRODUCTION_CHANGE_ALLOW=discovery-production-migrate-contact-0006 \
   npm run discovery:production:change -- migrate-contact-0006

   DISCOVERY_PRODUCTION_UNRELATED_SHA256="$B4_UNRELATED_SHA256" \
   DISCOVERY_PRODUCTION_CHANGE_ALLOW=discovery-production-verify-contact-0006-read-only \
   npm run discovery:production:change -- verify-contact-0006
   ```

   `B4_UNRELATED_SHA256` is the unrelated-object fingerprint in the
   approved initialized manifest. On an uncertain commit, verify read-only
   before deciding how to proceed.
2. Apply only `0006` transactionally with the migration role and record
   its checksum in the ledger. Verify old rows retain full names and NULL
   name parts, the paired-column constraints exist, and the Contact runtime
   can write contact name parts but cannot update inquiry snapshots or access
   Discovery. Keep the migration in place on application rollback.
3. Approve both dated [Contact privacy notices](CONTACT_PRIVACY_NOTICE.md)
   and their retention wording.
   In a separately authorized operation, register both effective versions
   using the same version identifier, one row per locale. Set
   `CONTACT_PRIVACY_NOTICE_VERSION` to that identifier and configure the
   matching `NEXT_PUBLIC_CONTACT_PRIVACY_NOTICE_URL_EN` and
   `NEXT_PUBLIC_CONTACT_PRIVACY_NOTICE_URL_IT` before building. Discovery
   notices are separate.
4. Set `CONTACT_DATABASE_URL` using the pinned pooled Production Contact
   runtime credential. Configure a dedicated `CONTACT_OUTBOX_WORKER_SECRET`
   in Vercel and the operator's secure store. Confirm the existing Resend
   key permits the Contact sender. Stage from the approved release with
   `CONTACT_SUBMISSION_MODE=legacy-email` and
   `CONTACT_OUTBOX_WORKER_ENABLED=false`. Carry forward all three currently
   enabled `DISCOVERY_*` activation flags in the new deployment snapshot.
5. Under separate approval, run one protected synthetic durable acceptance
   using a controlled mailbox (proposed `hello@codevivo.dev`). Require
   an empty Contact queue before submitting. Use first name `María José`,
   last name `Contact Test` and an explicitly synthetic message. Verify
   one inquiry and two pending events before sending. Run one bounded
   batch manually and match two distinct provider deliveries to the two
   outbox records. Check the internal mail shows the complete name and
   the acknowledgement starts with the actual first name. Stop and
   reconcile any timeout or ambiguous result before another invocation.
   Only after approval, promote a snapshot with
   `CONTACT_SUBMISSION_MODE=durable-outbox` and
   `CONTACT_OUTBOX_WORKER_ENABLED=true`. No external scheduler is required.
6. If reverting intake, use the same release with
   `CONTACT_SUBMISSION_MODE=legacy-email` or roll back to the prior snapshot.
   Keep the older worker disabled while structured events await delivery or
   reconciliation. The old renderer would use the full name in acknowledgements
   and could change an attempted Resend request under the same idempotency
   key. Drain or recover the queue with the structured-name worker and the
   original event keys. Do not remove columns or reset delivery state.

## Operator-run delivery

Call the canonical HTTPS endpoint from the trusted operator machine with the
dedicated bearer read from secure storage. Send it through standard input as
an Authorization header, use a bounded timeout, and disable automatic client
retries. Do not send the credential to cron-job.org or reuse the Discovery
worker secret. Check aggregate counters after each run, review terminal and
ambiguous failures, and process only when Production delivery is authorized.

```sh
(
  set +x
  bearer=$(/usr/bin/security find-generic-password -a codevivo-project \
    -s codevivo.contact.production.outbox-worker-secret -w) || exit 1
  test -n "$bearer" || exit 1
  printf 'Authorization: Bearer %s\n' "$bearer" |
    /usr/bin/curl -q --silent --show-error --max-time 32 --retry 0 \
      --header @- --write-out '\nHTTP %{http_code}\n' \
      https://codevivo.dev/api/internal/contact-notifications
)
```

## Retention and deletion

The repository marks contact profiles for review 12 months after their last
meaningful interaction. This is a provisional review marker. Confirm the period,
its purpose, the handling of inquiries and notification copies, and separate
backup expiry with the applicable Contact notices before accepting real data
in durable mode.

Review due profiles weekly using authorized admin access. Verify the requester
and exact record for rights requests, then check legal holds, notification
state, and any Discovery inquiry link before deleting. Never delete an inquiry
with unresolved delivery or remove a Discovery link as part of Contact cleanup.
For an approved and fully reviewed profile, delete that exact parent and verify
the inquiry and outbox cascade. For an inquiry-only decision, delete only the
authorized inquiry and preserve the profile and unrelated inquiries. Record a
minimal, private disposition reference and account separately for email copies,
provider logs and backup expiry. Reapply recorded deletions before making a
restored backup available.

## Monitoring and recovery

The response and runtime log contain only aggregate counters: claimed, sent,
retries scheduled, permanent failures, ambiguous outcomes, database failures,
and stale claims. They never contain contact details, messages, event IDs,
provider payloads, or credentials.

- `200`: one bounded batch completed. Persisted retries may still be scheduled.
- `401`: missing or incorrect bearer authentication.
- `503`: worker disabled, configuration unavailable, or database unavailable.
- `500`: unexpected sanitized worker failure.

Overlapping calls are safe because the repository claims rows with
`FOR UPDATE SKIP LOCKED` and finalizes them with attempt-aware compare-and-set
updates. A timed-out invocation leaves its claims protected by the ten-minute
lease; a later invocation can recover them after expiry.

Investigate repeated non-200 responses, permanent failures, database failures,
and ambiguous provider outcomes before any manual replay. Resend retains
idempotency records for 24 hours. Recovery after that window is at-least-once
and may produce a duplicate message. Check the outbox and provider receipts
if acceptance is uncertain.

## Secret rotation and emergency shutdown

Pause manual invocations, set `CONTACT_OUTBOX_WORKER_ENABLED=false`, and
redeploy under the Production change procedure. Rotate the dedicated bearer
in Vercel and the operator's secure store if access must be revoked. Preserve
queued events and the Discovery deployment flags.
