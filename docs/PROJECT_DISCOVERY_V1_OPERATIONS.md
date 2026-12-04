# Project Discovery V1 Operations

This runbook describes configuration contracts only. It does not authorize a
production migration, environment change, invitation, notification, scheduler,
or deployment.

## Global activation and rollback

`DISCOVERY_ENABLED` is the fail-closed public activation switch. Missing,
`false`, and every value other than exactly `true` prevent the Discovery pages,
invitation exchange, draft endpoints, and submission endpoint from reaching
database or Redis operations. `DISCOVERY_DRAFT_PERSISTENCE_ENABLED` remains a
separate draft/submission persistence prerequisite.

Administration and notification delivery are intentionally independent of the
global client switch. Disabling Discovery does not delete invitations, sessions,
drafts, submitted briefs, or queued notification events. The administration CLI
remains available for incident response, and the worker remains controlled only
by `DISCOVERY_OUTBOX_WORKER_ENABLED` and its dedicated bearer secret. This lets
CodeVivo finish or pause queued delivery without reopening the client surface.

For initial rollout, deploy migrations and configuration with
`DISCOVERY_ENABLED=false` and `DISCOVERY_OUTBOX_WORKER_ENABLED=false`. Activate
only after isolated and production smoke gates pass. Immediate application
rollback is to set `DISCOVERY_ENABLED=false` and redeploy; do not roll back data
or reverse completed submissions.

## Guarded administration

Every invocation requires an explicit environment:

```text
npm run discovery:admin -- --environment validation <command>
npm run discovery:admin -- --environment production <command>
```

Commands are `create`, `inspect`, `retrieve`, `revoke`, `extend`, and
`suppress-notification`. The CLI
validates the URL hostname, direct/non-pooled endpoint, database, admin role,
canonical origin, and connected PostgreSQL identity before operating. It never
falls back between environments. Production create, revoke, and extend actions
require an additional typed production confirmation.

Suppress exactly one eligible notification by its submission reference:

```text
npm run discovery:admin -- --environment <validation|production> suppress-notification
```

The operation requires a non-empty audit reason and exact typed confirmation
containing the submission reference. Production confirmation is additionally
prefixed with `PRODUCTION`. It accepts only an unattempted, pending
`project_brief_submitted` event. Repeating the same operation reports the
original suppression without replacing its audit metadata. It never displays
the event payload and does not alter or delete the submitted brief.
Suppression is terminal. Retention and recovery procedures must preserve its
audit metadata; there is no automatic or administrative unsuppression command.

Stage A.5 validated suppression on permanent validation. Both synthetic
notifications were suppressed and a guarded read-only check verified zero
remaining pending events and zero delivery attempts. The
[suppression validation runbook](PROJECT_DISCOVERY_SUPPRESSION_VALIDATION.md)
records the audit evidence, its limits and the verification command.

Validation continues to use these Keychain services under account
`codevivo-project`:

- `codevivo.discovery.admin.database-url`
- `codevivo.discovery.token-pepper`

Production requires separately provisioned entries:

- `codevivo.discovery.production.admin.database-url`
- `codevivo.discovery.production.token-pepper`

Before production use, independently verify and provide these non-secret,
process-only identifiers:

- `DISCOVERY_PRODUCTION_ADMIN_HOST`
- `DISCOVERY_PRODUCTION_DATABASE`
- `DISCOVERY_PRODUCTION_ORIGIN=https://codevivo.dev`
- `DISCOVERY_BASE_URL=https://codevivo.dev`

The production host and database are deliberately not committed or inferred.
The production pepper must match the deployed runtime value without displaying
either value. Production invitations must be created only after migrations and
role permissions pass their authorized gate.

Invitation links are copied directly to the macOS clipboard and never printed.
Treat the clipboard as sensitive and clear it after transferring the link via
the approved client communication channel.

## Submitted-brief retrieval

Retrieve exactly one immutable submitted brief by its reference:

```text
npm run discovery:admin -- --environment <validation|production> retrieve
```

The CLI emits a structured JSON representation containing the stable
questionnaire identifiers and answers, schema version, locale, submission
reference and timestamp, and the invitation client identity. It performs one
read-only query restricted to `state = 'submitted'`; it does not expose a web
endpoint or update the brief.

The output contains client information. Use a private terminal, avoid shared
screen recordings and shell transcript capture, and do not redirect it into an
unencrypted or repository-managed file. If an export is operationally required,
store it only in an approved encrypted location with access and deletion
controls.

## Notification scheduling and retry

Production acceptance verified one synthetic delivery. On 4 December 2026,
the existing cron-job.org account received a disabled Production job
(`9006010`) for the HTTPS GET notification endpoint, set for every five
minutes with response recording off. The scheduler has no worker credential.
[cron-job.org’s terms, § 7](https://cron-job.org/en/tos/) place responsibility
on users to keep security-critical secrets out of headers and other request
data. Keep this job disabled and do not store the Production bearer there.
The existing worker can be operated manually from a trusted environment
after worker enablement and invocation are explicitly authorized. See the
[notification runbook](PROJECT_DISCOVERY_NOTIFICATION_WORKER.md#activation-and-scheduling)
for the worker contract and shutdown steps.

Manual retry does not mutate a submission. Leave a retryable event scheduled
and invoke one authenticated bounded worker batch. Do not edit attempt counts or
force a sent event back to pending. Exhausted or ambiguous events require review
of their sanitized category and Resend's 24-hour idempotency window before any
administrative database correction is separately authorized.

## Privacy and retention review

Technical inventory for the V1 privacy review:

- Data: invitation identity and email, session and invitation metadata,
  questionnaire answers, draft editing state, submission reference and time,
  delivery status, and provider message identifier.
- Purposes: invitation-only project discovery, draft continuity, project brief
  assessment, client follow-up, security, abuse prevention, delivery recovery,
  and backup/recovery.
- Storage/processors: Neon PostgreSQL, Upstash Redis rate limiting, Vercel
  application hosting/logging, Resend internal notification delivery, and the
  approved backup archive location.
- Access: authorized CodeVivo administrators and restricted application roles;
  client access is limited by invitation/session ownership.
- Expiry: invitations use their configured expiry; sessions are capped at 12
  hours and cannot outlive invitation authorization.
- Deletion: no automated destructive retention is implemented. An authorized,
  documented administrative deletion procedure and backup-expiry treatment are
  required before production retention claims can be finalized.

The operator approved retention of 30 days for abandoned drafts, 730 days
for submitted briefs, and 14 days for routine encrypted backups, with weekly
manual review. The bilingual notices were accepted in principle. Before
issuing them, complete the provider and transfer record and approve the
dated versions for delivery with invitations.

### Privacy Notice V1 — English, pending operator approval

> **Who handles your information.** Francesco De Vivo, operating as CodeVivo
> in Italy, is the controller. Write to hello@codevivo.dev for privacy requests.
>
> **What we use and why.** Project Discovery is an invitation-only questionnaire
> for assessing and responding to a project enquiry. We use your name and email,
> invitation and session information, draft and submitted answers, and
> submission and delivery records. We use necessary session information,
> request metadata and rate-limit records to protect access, prevent abuse and
> recover the service. When you ask us to assess a potential project, we
> propose relying on steps taken at your request before entering a contract for
> that assessment and follow-up. We propose relying on our legitimate interests
> in securing the questionnaire, preventing abuse and recovering from failures
> for those operational uses.
>
> **What you provide.** Invitation and session information is necessary to
> access the questionnaire, and the required answers are necessary to submit
> it for assessment. Other fields are optional. If someone else supplied your
> contact details, we will identify their source when we first contact you.
> We do not make decisions about you solely through automated processing.
>
> **Who receives it.** Access is limited to authorized CodeVivo operations and
> the providers used for hosting and logs (Vercel), the database (Neon), rate
> limiting (Upstash) and internal notification delivery (Resend). PostgreSQL
> is hosted by Neon in Frankfurt, Germany. Routine backups containing client
> data are encrypted and kept in local storage with a separate encrypted
> recovery copy. Our providers may process personal data outside the European
> Economic Area, including in the United States. Resend stores notifications
> and delivery records in the United States. Where required for these
> transfers, safeguards include the European Commission’s Standard
> Contractual Clauses under the applicable provider agreements. To ask for
> information or a copy of the applicable safeguards, write to hello@codevivo.dev.
>
> **How long we keep it.** We propose keeping unused invitations and abandoned
> drafts for up to 30 days after invitation expiry or revocation, and submitted
> briefs and related workflow records for up to 730 days after submission.
> Sessions are limited to 12 hours and end earlier if the invitation expires or
> is revoked. We propose letting encrypted operational backups containing
> client data expire within 14 days. An applicable legal obligation or a
> documented legal hold may require us to keep specific records longer.
>
> **Your rights.** You may ask for access, correction, erasure, restriction,
> portability where applicable, or object to processing based on legitimate
> interests. You can also complain to your competent data protection authority.
> Contact us at hello@codevivo.dev to exercise your rights.

### Informativa Privacy V1 — Italiano, in attesa di approvazione

> **Chi tratta i tuoi dati.** Il titolare del trattamento è Francesco De Vivo,
> che opera come CodeVivo in Italia. Per richieste relative alla privacy scrivi
> a hello@codevivo.dev.
>
> **Quali dati usiamo e perché.** Project Discovery è un questionario
> accessibile su invito per valutare una richiesta di progetto e risponderti.
> Usiamo il tuo nome e indirizzo email, i dati di invito e sessione, le
> risposte in bozza o inviate e i dati relativi all'invio e alla consegna.
> Usiamo le informazioni di sessione necessarie, i metadati delle richieste e
> i dati di limitazione delle richieste per proteggere l'accesso, prevenire
> abusi e ripristinare il servizio. Quando ci chiedi di valutare un progetto,
> proponiamo come base giuridica le misure precontrattuali adottate su tua
> richiesta per la valutazione e il seguito. Per gli usi operativi proponiamo
> il legittimo interesse a proteggere il questionario, prevenire abusi e
> ripristinare il servizio in caso di guasto.
>
> **Quali dati devi fornire.** I dati di invito e sessione sono necessari
> per accedere al questionario e le risposte obbligatorie servono per inviarlo
> per la valutazione. Gli altri campi sono facoltativi. Se i tuoi recapiti
> provengono da un'altra persona, ti indicheremo la fonte al primo contatto.
> Non adottiamo decisioni su di te basate unicamente su trattamenti
> automatizzati.
>
> **Chi riceve i dati.** L'accesso è limitato al personale autorizzato di
> CodeVivo e ai fornitori usati per hosting e log (Vercel), database (Neon),
> limitazione delle richieste (Upstash), consegna delle notifiche interne
> (Resend). Il database PostgreSQL è ospitato da Neon a Francoforte, in
> Germania. I backup ordinari che contengono dati dei clienti sono cifrati e
> conservati localmente, con una copia di ripristino cifrata separata.
> I nostri fornitori possono trattare dati personali al di fuori dello Spazio
> economico europeo, anche negli Stati Uniti. Resend conserva le notifiche e
> i dati di consegna negli Stati Uniti. Ove richiesto per questi trasferimenti,
> le garanzie comprendono le clausole contrattuali tipo della Commissione
> europea previste dagli accordi applicabili con i fornitori. Per chiedere
> informazioni o una copia delle garanzie applicabili, scrivi a hello@codevivo.dev.
>
> **Per quanto tempo conserviamo i dati.** Proponiamo di conservare gli inviti
> inutilizzati e le bozze abbandonate fino a 30 giorni dopo la scadenza o la
> revoca dell'invito, e i questionari inviati e i relativi dati operativi fino
> a 730 giorni dall'invio. Le sessioni durano al massimo 12 ore e terminano
> prima se l'invito scade o viene revocato. Proponiamo di far scadere entro
> 14 giorni i backup operativi cifrati che contengono dati dei clienti. Un
> obbligo di legge applicabile o un vincolo di conservazione documentato può
> richiedere periodi più lunghi per determinati dati.
>
> **I tuoi diritti.** Puoi chiedere accesso, rettifica, cancellazione,
> limitazione, portabilità ove applicabile o opporti al trattamento fondato
> sul legittimo interesse. Puoi anche proporre reclamo all'autorità di
> protezione dei dati competente. Per esercitare i tuoi diritti scrivi a
> hello@codevivo.dev.

### Operator decisions and manual retention procedure

- The operator confirmed Francesco De Vivo, operating as CodeVivo in Italy,
  as controller and hello@codevivo.dev as the privacy contact. Before issuing
  the notices, approve the purpose-by-purpose legal bases and legitimate
  interests assessment, processor agreements, applicable transfer safeguards
  and the notice delivery channel. Give clients the dated approved notice in the invitation before
  they enter data. Record the approved version and channel, without a consent
  record unless a separate consent-based purpose is approved.
- Before commercial launch, confirm whether Article 7 of Italian Legislative
  Decree 70/2003 applies to the site and which business details must be
  permanently accessible, including the domicile or registered office and
  applicable registration and VAT details. Resolve the appropriate business
  disclosure separately. The operator has deferred arranging a professional
  correspondence address and has withheld authorization to publish a
  residential address. [Official Italian legislation](https://www.normattiva.it/atto/caricaDettaglioAtto?atto.articolo.numero=7&atto.codiceRedazionale=003G0090&atto.dataPubblicazioneGazzetta=2003-04-14)
- On 3 December 2026 the operator approved 30 days for abandoned drafts,
  730 days for submitted briefs, 14 days for routine encrypted backups, and
  weekly manual retention review. Confirm the policy for rate-limit metadata,
  provider logs and notification mailbox copies before issuing the notice.
  `retention_review_at` is a review marker, and the submitted retention value
  is a policy input. Neither automatically deletes records. Handle rights
  requests without waiting for the weekly review. Expire every copy of routine
  encrypted backups under the same policy. Keep the existing signed release
  and recovery evidence separately under its own retention decision. Preserve
  the existing encrypted infrastructure evidence in iCloud. Keep routine
  encrypted client-data backups out of personal iCloud. The operator approved
  and verified encrypted local storage and two independent encrypted USB
  copies. `CODEVIVO-BACKUP-01` is 8 GB and `CODEVIVO-BACKUP-02` is 1 GB.
  Both copies were verified and safely ejected. Apply the 14-day routine
  retention policy to local and USB copies and keep the signed infrastructure
  recovery evidence separate.
- For a request or scheduled review, verify the requester's authority where
  relevant, identify the exact invitation and any submitted reference, check
  for legal holds and unresolved notification delivery, and obtain approval
  for that record. Revoke active invitation access first. An authorized admin
  can delete the exact invitation in a transaction after checking the affected
  rows. PostgreSQL cascades to its sessions, brief, outbox records and Discovery
  inquiry link. The linked Contact inquiry is a separate record and needs its
  own decision. Use the already validated parent cascade and do not directly
  delete outbox rows or run a bulk delete.
- Verify zero remaining Discovery records for that invitation and account for
  copies in the notification mailbox, provider logs and any approved exports.
  Keep a restricted minimal disposition record with the date, reason, internal
  reference and operator. Do not copy the answers or credentials into it. If
  individual removal from a protected backup is impractical, restrict access
  until expiry and reapply recorded erasures before making a restored database
  available to clients.

The wording and procedure are for operator approval. Replace the bracketed
items and review the proposed language before issuing either notice.

### Provider and transfer record — 3 December 2026

The 4 December live deployment at `1357279` reports `iad1` (Washington,
D.C., USA). Verify the activation deployment's actual region before issuance
and record the provider-specific transfer mechanisms and applicable agreement
versions. The protected Frankfurt acceptance deployment did not change the
live region. [Vercel region reference](https://vercel.com/docs/regions)


| Provider | Verified contract and transfer evidence | Account item to retain or confirm |
| --- | --- | --- |
| Vercel | CodeVivo Team is on Pro. The [Terms of Service](https://vercel.com/legal/terms) incorporate the [DPA](https://vercel.com/legal/dpa), which specifies EEA Standard Contractual Clauses. The current live function region is `iad1` in the United States. | Retain the Pro account agreement and the DPA and transfer schedule that apply to it. A Frankfurt function deployment still uses Vercel's global services. Frankfurt has higher published compute and memory rates than Washington, D.C. [Regional pricing](https://vercel.com/docs/functions/usage-and-pricing) |
| Neon | The authenticated Console confirms the Production project uses the Free plan and AWS Frankfurt. The [Neon DPA](https://neon.com/pdf/DPA.pdf) provides for EU Standard Contractual Clauses. The newer [Neon product schedule](https://neon.com/platform-terms) uses the Databricks agreement and lists U.S. infrastructure subprocessors. | Retain the terms and annexes applicable to the exact CodeVivo account. The authenticated settings did not expose the accepted agreement version. |
| Upstash | The authenticated Console identifies the Production Redis resource as `codevivo-production` on AWS Frankfurt and displays Global and Pay as You Go. The [Terms of Service](https://upstash.com/trust/terms) incorporate the [DPA](https://upstash.com/trust/dpa.pdf) and its transfer terms. | Retain the agreement and confirm any additional data locations before making regional processing claims. |
| Resend | The active CodeVivo account uses the standard [Resend DPA](https://resend.com/legal/dpa), which Resend says takes effect on signup and contains the relevant EU Standard Contractual Clauses. Email processing and storage take place in the United States. [Provider GDPR terms](https://resend.com/security/gdpr/) | Retain the account's downloadable DPA copy and the notification mailbox retention policy. |
| Backup storage | Apple iCloud holds the existing encrypted infrastructure evidence. Routine client-data backups use encrypted local storage and two operator-verified independent encrypted USB copies. | Apply 14-day retention to routine copies and keep infrastructure evidence separate. |

Preserve the agreement versions and the basis for transfers in the private
operating record. Give clients the current notice and access to applicable
safeguards on request. The database and function regions alone do not establish
where logs, email, support access or subprocessors handle data.

### Synthetic Production acceptance

Production acceptance passed on the protected staging deployment: invitation
exchange, required-field validation, draft autosave and restoration, English
and Italian continuity, final submission, and confirmation after refresh.
The worker-only deployment processed that one synthetic event. Resend reported
delivery and PostgreSQL recorded `sent` on attempt 1. The scheduler remained
disabled. The temporary Trusted Sources change was reverted and Development
requests to protected Production returned HTTP 403.

Both test deployments and the temporary hostname were removed and verified
unavailable. The synthetic invitation, session, brief and event were deleted
under the approved fixture cleanup. Read-back confirmed zero Discovery
fixture residue. Keep the browser, database, provider, protection and cleanup
receipts in the existing private acceptance directory, separate from routine
client backups. The accepted live and rollback deployments were preserved.

## Stage B.2 infrastructure inventory — 2 December 2026

| Service | Evidence | Still to verify |
| --- | --- | --- |
| Neon | With the existing recovery API credential, control-plane metadata matched project `round-tree-42808727`, Production branch `production` (`br-wispy-breeze-bakkpibs`), Frankfurt (`aws-eu-central-1`), PostgreSQL 18, database `neondb`, and read-write endpoint `ep-sparkling-sunset-ba556by6`. The API confirmed direct host `ep-sparkling-sunset-ba556by6.c-8.eu-central-1.aws.neon.tech`, six-hour project history, and only `neondb_owner` in the Production branch role listing. It also confirmed the separate validation child `br-winter-block-bagymuuk` and endpoint `ep-late-sea-bas88ozp`. The developer recorded the Free plan and pooled host `ep-sparkling-sunset-ba556by6-pooler.c-8.eu-central-1.aws.neon.tech`. | Pooled connectivity, SQL role attributes and grants, schema, migration history, record counts, and production-target encrypted backup and isolated restore. |
| Vercel | Developer inventory identifies CodeVivo Team, Hobby. The project variable listing confirmed the branch-only Discovery database, pepper, flags, base URL and retention entries, and no corresponding Production entries. The developer confirmed Preview client and drafts enabled, worker disabled, retention settings 30 and 730 days, and base origin `https://codevivo-project-git-discovery-validation-codevivo-team.vercel.app`. | Active deployment snapshots, stored Secret values and any team-level dependencies beyond the project listing. Confirm a plan eligible for commercial use before real-client activation. |
| Upstash | Developer verified Vercel URL hosts for Production (`integral-mustang-223094.upstash.io`) and staging (`sacred-impala-219110.upstash.io`), and reported TLS and a $20 budget for each. The existing staging Keychain URL/token pair returned `PONG` on its exact HTTPS host without a Redis write. The project has separate Production, branch Preview, and shared Preview/Development entries for both variables. | The deployed token pairing in either snapshot, the shared Preview/Development destination, and dependencies on `ample-grouper-201150.upstash.io`. |
| Resend | Developer verified `codevivo.dev`, the existing Contact full-access key and the domain-restricted, sending-only validation key. The Vercel listing confirmed distinct Secret entries in Production and the intended Preview branch. | Distinct entries establish scope, while credential equality and provider-key-to-deployment mapping remain unverified. |

Same-name branch Preview overrides take precedence over shared Preview entries.
Other Preview branches and Development can still rely on the shared Redis
pair. Environment listings describe configuration for future deployments, so
verify the active snapshots before using them as release evidence.

The local Keychain account `codevivo-project` exposed metadata for the recovery
API and staging Redis items. No Production-specific owner, migration, admin,
runtime, pepper or Upstash entries were found under the checked service names.
This does not establish whether approved credentials exist in another store.
The existing production CLI names are listed above. Agree on a securely stored
direct owner connection for inspection/bootstrap, a direct migration
connection, a direct admin connection, and a pooled restricted runtime
connection. Keep the owner, admin and migration credentials out of Vercel.

The project listing had no `CONTACT_SUBMISSION_MODE` entry. Source defaults to
`legacy-email` unless the value is exactly `durable-outbox`. Keep that
configuration and its existing Contact Redis and Resend behavior during
Discovery rollout. Preview and Production should use separate sending-only
keys restricted to `codevivo.dev`; verify Contact compatibility before changing
the shared `RESEND_API_KEY` within either environment.

### Stage B.3 preparation

1. Prepare an offline, exact-target, read-only preflight for the verified
   Production identifiers. Preserve the existing validation and disposable
   profiles. Require explicit read-only authorization and a separately
   approved credential for the first SQL operation.
2. With separate authorization, validate the credential identity before
   connecting and verify the connected role/database, schema ownership,
   effective privileges, complete migration ledger and pre-change record
   counts in read-only transactions. Verify any existing role before planning
   its use or modification. Reject unexpected target and migration states.
3. Use those results to review recovery coverage and prepare only the necessary
   owner bootstrap and pending migrations. Obtain explicit write approval
   before executing either. Keep Discovery client, worker and scheduler
   disabled on Production during this preparation.

### Stage B.3.1 guarded inspection

Run only after separate authorization for Production SQL and manual setup of the
direct `neondb_owner` URL in Keychain service
`codevivo.discovery.production.owner.database-url` under `codevivo-project`.
The guard also uses the existing `codevivo.discovery.recovery.neon-api-key` item.

```bash
DISCOVERY_PRODUCTION_PREFLIGHT_ALLOW=discovery-production-read-only-preflight \
  npm run discovery:production:preflight -- preflight
```

The command only inspects the independently pinned Production target.
Its report identifies absent, counted and unverified records separately and
compares the applied ledger with the five pinned local files. A review-required
result blocks bootstrap preparation until the drift is understood.
If the owner cannot read an existing ledger or tables, retain that limitation
and review a separately authorized read-only credential or procedure.
The command cannot select or apply migrations, change roles or update records.
Existing validation and disposable profiles retain their own gates.

### Stage B.3.4/B.3.5 bootstrap and migration preparation

The developer reported a successful Production read-only inspection on PostgreSQL
18.7. Discovery and Contact roles, schemas, tables and the migration ledger were
absent. Migrations 0001–0005 were pending. Reconfirm this baseline for Stage B.4.

These action-specific entry points require the verified recovery evidence and
private directory documented under Stage B.4.2 before credential lookup:

```bash
DISCOVERY_PRODUCTION_CHANGE_ALLOW=discovery-production-bootstrap \
  npm run discovery:production:change -- bootstrap
DISCOVERY_PRODUCTION_CHANGE_ALLOW=discovery-production-migrate-0001-0005 \
  npm run discovery:production:change -- migrate
```

Stage B.4 must capture the Production preflight snapshot, its unrelated-object
fingerprint, the pinned target and SQL digests, and an encrypted, checksummed
backup. Record backup time, restore window, an independently verified isolated
restore with object/role/ledger checks, and explicit developer approval in
operator-controlled evidence. Bind a future bootstrap invocation to that exact
source baseline. Bind a separately approved migration invocation to both that
recovery evidence and the independently verified post-bootstrap snapshot.
The write entry points cannot be unlocked by an environment variable or an
operator-supplied hash. Maintain an exclusive change window with Discovery
and workers disabled and other writers and administrative operations paused.
The advisory lock coordinates cooperating commands on the database.
Capture a fresh snapshot after any unrelated drift and return for approval.

The prepared bootstrap runs the unchanged, checksum-pinned transaction body
under the same migration lock as the repository runner. Its wrapper verifies
the initial state and post-bootstrap permissions before commit. The prepared
migration path requires that clean bootstrap, then creates the ledger inside
the first migration transaction and applies 0001 through 0005, checking each
recorded checksum and before/after state. The generic runner keeps its existing
behavior and does not provide these Production gates.

After each write has been separately approved and executed, use the independent
verification commands. Set `B4_UNRELATED_SHA256` to the non-secret fingerprint
recorded from the approved pre-mutation snapshot.

```bash
DISCOVERY_PRODUCTION_UNRELATED_SHA256="$B4_UNRELATED_SHA256" \
  DISCOVERY_PRODUCTION_CHANGE_ALLOW=discovery-production-verify-bootstrap-read-only \
  npm run discovery:production:change -- verify-bootstrap
DISCOVERY_PRODUCTION_UNRELATED_SHA256="$B4_UNRELATED_SHA256" \
  DISCOVERY_PRODUCTION_CHANGE_ALLOW=discovery-production-verify-migrations-read-only \
  npm run discovery:production:change -- verify-migrations
```

The owner verifies bootstrap. The migration role verifies the ledger and
application tables after migration. The checks include cross-schema isolation,
PUBLIC grants, secured function ownership and execution grants, direct write
boundaries, empty application tables, and an unchanged fingerprint of the
inspected unrelated catalog state. Confirm the new application credentials
authenticate on the expected hosts under separate live authorization.

#### Production credentials

Use Keychain account `codevivo-project` and unique credentials for each role:

| Role | Proposed Keychain service | Endpoint |
| --- | --- | --- |
| `codevivo_discovery_migration` | `codevivo.discovery.production.migration.database-url` | Direct |
| `codevivo_discovery_admin` | `codevivo.discovery.production.admin.database-url` | Direct |
| `codevivo_discovery_runtime` | `codevivo.discovery.production.runtime.database-url` | Pooled |
| `codevivo_contact_runtime` | `codevivo.contact.production.runtime.database-url` | Pooled |

Provision only after bootstrap verification and separate authorization. The
bootstrap creates login roles without passwords. Use unique cryptographically
random passwords held in process memory or secure storage. Verify the pinned
target, operator authority for each role, and that client and provider logging
cannot capture role-change statements or plaintext. Follow the established TLS
and `psql \getenv` procedure in the [database runbook](PROJECT_DISCOVERY_DATABASE.md)
only after those checks. Avoid interactive SQL history, psql echo, process
arguments, plaintext files and terminal transcripts. The SQL file's comment
suggests `\password`; the database runbook records the Neon plaintext requirement
for this workflow. Confirm the supported password procedure before provisioning.
If safe logging or role authority cannot be established, stop. Keep the owner,
migration and admin credentials off Vercel. Deploy only the intended runtime
credential later, with separate approval for Contact.

#### Failure and recovery

For any mismatch or failed step, stop. A pre-commit error rolls back the
current transaction when rollback is confirmed. Earlier acknowledged
migrations remain recorded. A lost commit response or failed rollback leaves
the outcome uncertain. Inspect the target, role/schema state and ledger
read-only, record what committed, and submit a new plan for any partial state.
Do not rerun automatically, edit the ledger, reverse migrations or restore
over Production. Rehearse any recovery on an isolated target first.

### Stage B.4.2 encrypted Production recovery

Live operations require separate approvals for the backup, disposable target,
restore, independent verification, and each Production mutation. Do not use
the old validation exercise commands for Production recovery.

#### Prepare the operator environment

- Use matching PostgreSQL **18.x** `pg_dump`, `pg_restore` and `psql` from an
  approved absolute bin directory. The current Homebrew libpq 19 installation
  fails the compatibility gate.
- Use a fresh owner-only mode-`0700` directory outside Git for each checkpoint,
  for example `$HOME/.codevivo/recovery-archives/<checkpoint>-<date>`. Files
  must be mode `0600`. Use GnuPG pinentry and keep the symmetric passphrase in
  separately recoverable secure storage. Verify decryption from a fresh
  operator context. Copy both encrypted files and the signed evidence to a
  second restricted storage location and compare their hashes.
- Provision `$HOME/.codevivo/discovery-production-recovery-trust` as a private
  mode-`0700` directory, separate from the artifacts. Install a mode-`0600`
  binary public keyring `signers.gpg` and a mode-`0600` `trust.json`.
  CodeVivo uses `"profile": "SOLO"` with `operatorFingerprint` and
  `keyringSha256`. The operator signs the plan, separately generated
  read-only restore report, and operation-specific approval. This provides
  one accountable signer and a separate technical verification step.
  `"profile": "TEAM"` requires `approverFingerprint`, `verifierFingerprint`,
  and `keyringSha256`. The pins must identify distinct OpenPGP primary keys
  with independently controlled private keys. Two subkeys of one primary
  cannot satisfy TEAM. Omission of `profile` keeps legacy TEAM behavior.
  The gate reads policy only from the fixed trust directory, rejects an
  environment profile override, and checks the keyring digest before using
  `gpgv`. Preserve one-use approval markers across trust changes.
- Prepare an expiring disposable branch in a **different, clean Neon project**
  in Frankfurt with PostgreSQL 18, a verified parent, and an empty database
  named `codevivo_production_recovery`. Its branch name starts
  `discovery-recovery-`. Provide at least three hours of remaining life. Use
  fresh isolated `neondb_owner` credentials, and for the initialized checkpoint
  a separate isolated migration-role credential, in
  `codevivo.discovery.production-recovery.owner.database-url` and
  `codevivo.discovery.production-recovery.migration.database-url` under
  Keychain account `codevivo-project`. The recovery API credential must have
  metadata read access to both projects. Keep the target exclusive during
  restoration. The restore advisory lock coordinates only cooperating tools.
- For the post-bootstrap and initialized restores, separately approve
  provisioning the four same-name application roles with fresh credentials
  and approved application memberships. The restore preserves the application
  owners and ACLs. The isolated owner needs authority to assign the migration
  role as owner. If a narrowly scoped temporary membership is required, remove
  it under separate authorization before independent verification. Never
  recreate Neon-managed roles or import Production role passwords.

For the post-bootstrap checkpoint, create the four isolated roles with the
bootstrap's role attributes and leave both application schemas absent. Keep
the migration role's provider-issued ADMIN-only membership for
`neondb_owner`, with INHERIT and SET disabled. The guarded restore renders
the schema-only archive in bounded memory, then applies it in one PostgreSQL
transaction. The transaction grants the isolated owner temporary SET and
INHERIT on the migration role and grants that role database CREATE. It
revokes both temporary grants and verifies schema ownership, ACLs and grant
cleanup before commit. Independent restore verification still compares the
result with the signed backup evidence.

#### Configure the SOLO signing identity

Run this in zsh with an existing approved signing key. Enter its uppercase
primary fingerprint. The setup exports only public key material and refuses
to overwrite existing trust files.

```zsh
export TRUST_DIR="$HOME/.codevivo/discovery-production-recovery-trust"
read -r 'SOLO_FPR?Approved primary fingerprint: '
export SOLO_FPR
(
  set -e
  umask 077
  primary="$(gpg --batch --with-colons --list-keys "$SOLO_FPR" |
    awk -F: '$1 == "fpr" && !seen++ { print $10 }')"
  [[ -n "$primary" && "$primary" == "$SOLO_FPR" ]]
  mkdir -p -m 700 "$TRUST_DIR"
  [[ ! -L "$TRUST_DIR" && "$(stat -f '%Lp' "$TRUST_DIR")" == 700 ]]
  [[ ! -e "$TRUST_DIR/trust.json" && ! -e "$TRUST_DIR/signers.gpg" ]]
  set -o noclobber
  gpg --batch --export "$SOLO_FPR" > "$TRUST_DIR/signers.gpg"
  node <<'JS'
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { TRUST_DIR, SOLO_FPR: operatorFingerprint } = process.env;
if (!/^[A-F0-9]{40}(?:[A-F0-9]{24})?$/.test(operatorFingerprint)) throw Error('Invalid primary fingerprint');
const ring = fs.readFileSync(`${TRUST_DIR}/signers.gpg`);
if (!ring.length) throw Error('Public keyring is empty');
const keyringSha256 = createHash('sha256').update(ring).digest('hex');
fs.writeFileSync(`${TRUST_DIR}/trust.json`,
  JSON.stringify({ profile: 'SOLO', operatorFingerprint, keyringSha256 }, null, 2) + '\n',
  { flag: 'wx', mode: 0o600 });
JS
)
```

In SOLO, sign each reviewed evidence file with
`gpg --local-user "$SOLO_FPR" --digest-algo SHA256 --detach-sign --output "$FILE.sig" "$FILE"`.
For a new Production approval, set `governanceProfile` to `"SOLO"` and
`trustSha256` to the SHA-256 of the exact active `trust.json` bytes before
signing:

```zsh
shasum -a 256 "$TRUST_DIR/trust.json"
```

Use the first field as `trustSha256`. For a deliberate trust change, preserve
the existing trust files as private audit evidence and leave the one-use
markers in place. Review and sign a fresh approval under the new trust
configuration. If the signer pins change, the signed plan and report must
also verify under the new policy.

#### Guarded commands

Export only the non-secret paths to the approved PostgreSQL bin and private
checkpoint directory:

```bash
export DISCOVERY_PG18_BIN="$PG18_BIN"
export DISCOVERY_PRODUCTION_RECOVERY_DIR="$RECOVERY_DIR"

DISCOVERY_PRODUCTION_RECOVERY_ALLOW=production-backup-pre-bootstrap \
  npm run discovery:production:recovery -- backup-pre-bootstrap

DISCOVERY_PRODUCTION_RECOVERY_ALLOW=production-backup-post-bootstrap \
  npm run discovery:production:recovery -- backup-post-bootstrap

DISCOVERY_PRODUCTION_RECOVERY_ALLOW=production-backup-initialized \
  npm run discovery:production:recovery -- backup-initialized

DISCOVERY_PRODUCTION_RECOVERY_ALLOW=disposable-production-backup-restore \
  npm run discovery:production:recovery -- restore

DISCOVERY_PRODUCTION_RECOVERY_ALLOW=disposable-production-backup-verify-read-only \
  npm run discovery:production:recovery -- verify-restore
```

Run one backup command per directory. Pre-bootstrap proves recovery of the
empty baseline. Post-bootstrap adds the application roles, memberships and
schema ACLs. Initialized verifies the complete migration ledger, application
catalog and empty tables before activation. It uses a direct migration-role
reader with the same owner-exported snapshot so the owner need not be granted
table access. This checkpoint does not replace an authorized populated restore
exercise using synthetic data on an isolated target.

1. Review `backup-manifest.json` and hash its exact bytes. Put protocol version
   `1`, that digest as `manifestSha256`, the exact approved target
   (`project`, `branch`, `branchName`, `parent`, `endpoint`, `region`,
   `host`, `database`), `issuedAt`, `expiresAt`, and `providerAcl` in
   `restore-plan.json`. Use UTC timestamps within a 24-hour window. Select
   `none` or `neon-public-default-acls` after reviewing the archive catalog.
   The latter excludes only the two known `cloud_admin` public default ACLs.
   Unknown provider entries block restoration. The approver signs the plan.
2. Restore into the independently verified empty target. Recheck the catalog
   with `verify-restore` in a separate run. The SOLO operator or TEAM verifier
   reviews and signs the generated `restore-report.json`. A failed or uncertain
   restore leaves an attempt marker and no valid completion. Inspect the
   disposable target read-only and use a separately approved fresh run.
   Initialized manifests also record a round-trip catalog digest that accounts
   for PostgreSQL's CHECK rendering while retaining the exact original digest.
   An older initialized archive can use this comparison only if a fresh
   read-only Production snapshot still matches the original signed evidence.
3. Before either Production write, the approver signs
   `production-approval.json`. Include protocol `1`, `operation`
   (`bootstrap` or `migrate`), `source`, `manifestSha256`,
   `restoreReportSha256`, `snapshotSha256`, `unrelatedSha256`,
   `archiveSha256`, `roleEvidenceSha256`, `bootstrapSha256`, `migrations`,
   `governanceProfile`, `trustSha256`, `issuedAt`, and `expiresAt`. Use the source and artifact values from the
   manifest and hash the exact verifier report file. The bootstrap approval
   requires a pre-bootstrap checkpoint. Migration requires a fresh
   post-bootstrap checkpoint. Backup and restore evidence must be less than
   24 hours old at first write.
4. Sign each reviewed JSON file with a detached SHA-256 signature saved as
   `<file>.sig`. The files and signatures are private and immutable once
   signed. The Production CLI verifies the profile's pinned signer identities
   and rehashes the artifacts. Approvals without a profile and trust digest
   must be freshly signed, including approvals under legacy TEAM trust.
   Under the migration lock it rechecks the trust configuration, signed baseline,
   unrelated state, full normalized catalog and role evidence, then
   atomically records the approval as used before the first write.

Keep the encrypted archives, sanitized manifests, and signed verification
evidence through the approved retention window. The proposed initial policy
is 14 daily backups plus approved release checkpoints. Retain all artifacts on
a failed or uncertain operation until reconciliation. Do not retry
automatically, delete evidence, or restore over Production.

## Final activation checklist

The Production migrations, recovery checkpoints, disabled deployment, Contact
smoke test, and protected synthetic Discovery acceptance are complete. Preserve
that evidence and the designated rollback deployment.

1. Approve the dated EN/IT notices after completing the actual transfer
   disclosures. Retain the applicable account agreements and confirm retention
   for provider logs and notification mailbox copies. Before commercial launch,
   confirm the separate Italian business-disclosure requirements.
2. Apply the approved 14-day policy across verified local and USB backup
   copies and keep signed infrastructure recovery evidence under separate
   retention.
3. Approve the release source and activation explicitly. Verify that rollback
   disables Discovery without changing persisted records.
4. Approve worker activation and the permitted delivery operating mode.
   Verify the exact live target, bearer authentication, monitoring and
   emergency shutdown. Keep the existing cron-job.org job paused pending a
   credential handling decision consistent with its terms.
5. Issue the first real-client invitation only after the release gates pass.

## Reusable Foundation Kit assets

- Invitation and session authorization, credential hashing, and rate
  limiting are under `src/lib/discovery/`, with guarded commands under
  `scripts/discovery-admin*.ts`.
- Versioned draft persistence, atomic submission and fenced outbox delivery
  are under `src/lib/discovery/` and `db/migrations/`.
- Migration transactions, exact-target checks, GnuPG backup and restore, and
  signed SOLO/TEAM approval are under `scripts/db-migration-transaction.mjs`,
  `scripts/discovery-production-*.ts` and `scripts/discovery-recovery-*.ts`.
- Regression coverage lives in `tests/discovery/` and `tests/database/`.
  The guarded validation harnesses remain alongside their tests.
