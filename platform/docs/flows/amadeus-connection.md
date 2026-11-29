# Flow: Amadeus connection

This flow covers every way an OTA gets Amadeus access through the platform: Velexis staff configure the shared Velexis Amadeus account and its office pool; provisioning assigns a free test office (M1); an owner requests a live office that staff assign (M5); and an owner switches to the OTA's own Amadeus credentials, verified by a worker job (M5). The platform only stores and verifies credentials; every flight call is made by the OTA backend. It implements PF-50 to PF-53 and PF-90 of [`../scope.md`](../scope.md) and [ADR-0012](../../../docs/mvp/adr/0012-amadeus-account-model.md).

Related: [PADR-0012](../adr/0012-amadeus-office-pool.md) (office pool), [PADR-0010](../adr/0010-credential-submission-and-verification.md) (credential verification), [`provisioning.md`](provisioning.md), [`../api-inventory-resources.md`](../api-inventory-resources.md) §3, [`../api-inventory-admin.md`](../api-inventory-admin.md) §5.

## Sequence

```mermaid
sequenceDiagram
  autonumber
  actor V as Platform admin
  actor O as OTA owner
  participant AD as Admin / portal server
  participant PA as Platform API
  participant P as PostgreSQL platform
  participant Q as Redis
  participant PW as Platform worker
  participant A as Amadeus OAuth

  Note over V,A: A. Shared account and pool (M1)
  V->>AD: Enter test account: base URL, client id, secret (MFA step-up)
  AD->>PA: POST /v1/admin/amadeus-accounts
  PA->>P: amadeus_accounts (secret encrypted, pending_verification)
  PA->>Q: platform-connections amadeus_account.verify
  PW->>A: POST /v1/security/oauth2/token (client_credentials)
  PW->>P: status active, last_verified_at
  V->>AD: Paste office ids
  AD->>PA: POST /v1/admin/amadeus-offices
  PA->>P: amadeus_offices (available)
  Note over PW,P: B. Provisioning assigns a free test office (provisioning.md)
  Note over O,A: C. Live office (M5)
  O->>AD: Request live access
  AD->>PA: POST …/amadeus-connections/live/request
  PA->>P: supplier_connections live (velexis, pending_verification, no office)
  PA->>Q: e-mail ops
  V->>AD: Assign live office
  AD->>PA: POST /v1/admin/amadeus-offices/{id}/assign
  PA->>P: office assigned, connection active with office ids
  PA->>Q: vx:invalidate connection
  Note over O,A: D. Own credentials (M5)
  O->>AD: Client id, secret, office ids (MFA step-up)
  AD->>PA: PUT …/amadeus-connections/{env}/credentials
  PA->>P: credential_submissions pending (secret encrypted)
  PA->>Q: platform-connections credentials.verify
  PW->>A: OAuth token request with the OTA's credentials
  alt token issued
    PW->>P: one transaction: connection credential_source tenant (secret re-encrypted), office releasing, submission applied (secrets erased), audit
    PW->>Q: vx:invalidate connection, e-mail owner
  else rejected
    PW->>P: submission failed (secrets erased), connection unchanged
    PW->>Q: e-mail the submitter
  end
```

## Steps

### A. Velexis shared account and office pool (platform admin, M1)

1. A platform admin creates one `amadeus_accounts` row per environment (`test` in M1, `live` before the first OTA goes live in M5). The secret is envelope-encrypted with associated data `platform.amadeus_accounts.client_secret_ciphertext:<id>`.
2. The `amadeus_account.verify` job decrypts the secret, requests an OAuth token from `{baseUrl}/v1/security/oauth2/token` with a 10 s timeout, discards the token, and sets `active` or `invalid_credentials` with a short `last_error` (HTTP status and Amadeus error code, never the body).
3. Rotating the secret is an update of the same row followed by verification and a `vx:invalidate` `{type: "amadeus_account", id}`. The OTA backend drops its cached account row; cached Amadeus access tokens expire on their own.
4. Offices are added in bulk (one id per line, 9 characters, upper-cased). Duplicates are skipped. The daily `amadeus.pool_level` job e-mails ops when fewer than 3 offices are `available` in an environment. In development, `pnpm --filter @velexis/platform-backend dev:seed` creates a test account pointing at the Amadeus stub (`http://127.0.0.1:4900`) and 40 offices, `DEV1A0001` to `DEV1A0040` (10 until 2026-10-30, lead decision (2f): whole e2e runs set up one OTA per journey; 20 until 2026-11-05, lead decision (5m), PAD-015).

### B. Test office at provisioning (M1)

The `assign_amadeus_office` post-step of [`provisioning.md`](provisioning.md) takes the oldest `available` test office with `FOR UPDATE SKIP LOCKED`, so two concurrent provisionings never get the same office, and creates the `velexis` connection: `office_ids = {office}`, `default_office_id = queuing_office_id = owner_office_id = office`, `ticketing_defaults = {}`, `monitored_queues = []`, `status = 'active'`. The portal's Amadeus page shows "Velexis test account, office NCE1A0955, active".

### C. Live office (M5)

1. The owner clicks **Request live access** on the Amadeus page. Preconditions: plan with `liveMode`, tenant `active`, no live connection yet. The API inserts the live `supplier_connections` row (`credential_source = 'velexis'`, `amadeus_account_id` = live account, `office_ids = {}`, `status = 'pending_verification'`) and e-mails ops.
2. Velexis completes the commercial onboarding outside the system (contract, ticketing agreement; [ADR-0012](../../../docs/mvp/adr/0012-amadeus-account-model.md) negative consequences). The admin records it in the office `notes`.
3. The admin assigns a live office (`adminAssignAmadeusOffice`): office `assigned`, connection `office_ids` and defaults set, `status = 'active'`, audit, `vx:invalidate connection`, e-mail to the owner. The live connection is a precondition of go-live ([PF-14](../scope.md#32-ota-lifecycle)).

Since PBE-054 (`platform/backend/src/supplier-connections/live-office.service.ts`): `requestLiveAmadeus` reads the tenant's row `FOR SHARE` with its plan's limits, so a suspension waits for the request or the request sees it. A plan without `limits.liveMode = true` answers `403 FEATURE_DISABLED` (`details.feature = live_switch`, as the switch does), then an OTA that is not `active` `409 TENANT_NOT_ACTIVE`. Under the tenant's connection lock of `live` (the advisory lock an admin's assignment and the own-credential verification take), any live connection answers `409 CONFLICT` (`live_connection_exists`, also a `tenant` one), so of two concurrent requests one inserts and the other is refused. Without a Velexis live account the request answers `409 CONFLICT` (`live_account_missing`) and ops still get an `ops.alert` (at most one per OTA and UTC day; nothing else is stored). Otherwise the live `velexis` connection is inserted without an office (`pending_verification`), with the audit row `amadeus.live_requested` (the owner's optional note in `details`), the `ops.alert` with the note and, after the commit, a `connection` invalidation (the OTA backend may hold a cached "no live connection"); the answer is `202` with the connection. Assigning a live office then completes it and queues `amadeus.live_ready` to every active owner, once per owner and connection version, in the assignment's transaction ([PADR-0013](../adr/0013-platform-email-outbox.md) item 5, note of 2026-10-31); a test office assignment e-mails nobody.

Since PAD-014: the admin dashboard lists the live office requests that still wait for an office, from the existing admin reads (the newest `amadeus.live_requested` rows of `adminListAudit`, then `adminGetTenant` for the OTAs of the 10 newest requests, keeping a `live` `velexis` connection that is `pending_verification` without an office); each links to the OTA's connections tab, where "Assign office" (item 3) serves it ([`../../admin/README.md`](../../admin/README.md) §4, "Dashboard, M5").

> **Note (2026-11-04, FIX-W41-PLATFORM, lead decision (2n)).** `adminGetDashboard` now answers the waiting requests itself, `AdminDashboard.liveOfficeRequests` (tenant id, key and name, the live connection's id, and the request time: the connection's creation), read from `supplier_connections` and never from the audit log: a `live` `velexis` Amadeus connection `pending_verification` without an office, of an OTA that is not being deleted, oldest first, then by connection id, at most 50. The dashboard shows that list in its one call, each with "Assign office" as before; the audit and tenant reads of PAD-014 above, and its "only the most recent requests were checked" notice, are gone. The owner's optional note stays in the `amadeus.live_requested` audit row.

Since PFE-023: the portal's Amadeus page has a "Live access" section while `features.liveSwitch` is on and the OTA has no live connection (or its live Velexis connection still waits for an office). It lists what follows the request (the operations team, the commercial onboarding of step 2, the live office and the owners' e-mail of step 3). Owners send the request with an optional note; a plan that `listPlans` says has no live mode gets the billing link instead. After the request the page shows the live card "Velexis live account, no office yet, pending" with a notice about the commercial onboarding; admins and finance members read that an owner requests it ([`../../frontend/README.md`](../../frontend/README.md) §2, "How live access and the OTA's own Amadeus credentials behave").

### D. OTA-owned credentials (M5)

1. On the Amadeus page the owner (or an admin) chooses **Use my own Amadeus credentials** for an environment and enters client id, client secret and office ids, plus default, queuing and owner offices (within the office ids). The action needs an MFA step-up.
2. `submitAmadeusCredentials` validates formats, supersedes any open submission for the same environment (its secrets are erased), inserts a `credential_submissions` row (`kind = 'amadeus'`, `public_data` with the non-secret fields, secret encrypted), audits `amadeus.credentials_submitted` (no secret), and enqueues `credentials.verify {submissionId}`.
3. The worker sets `verifying`, decrypts the secret and requests a token from the Amadeus host of that environment (`https://test.travel.api.amadeus.com` or `https://travel.api.amadeus.com`, overridable only in development). Then:
   - **Success**, in one transaction: update the tenant's `supplier_connections` row for that environment to `credential_source = 'tenant'`, `amadeus_account_id = NULL`, `base_url`, `client_id`, the secret **re-encrypted** with the connection's associated data, office fields, `status = 'active'`, `last_verified_at`, `version + 1`; set the previously assigned Velexis office of that environment to `releasing` with `release_requested_at`; mark the submission `applied` and erase its secrets; audit `amadeus.credentials_applied`. After commit: `vx:invalidate connection`, e-mail the submitter.
   - **Rejected** (HTTP 401 or `invalid_client`): submission `failed` with `AMADEUS_CREDENTIALS_INVALID`, secrets erased, connection unchanged, e-mail.
   - **Amadeus unavailable** (timeout, 5xx): the job retries (5 attempts, backoff); then `failed` with `PROVIDER_UNAVAILABLE`.
4. If no connection row exists yet for that environment (an OTA bringing its own live credentials before requesting a Velexis live office), the row is inserted instead of updated.
5. **Releasing the shared office.** While `releasing`, the office stays assigned to the tenant, so the OTA backend can still service orders created through it with the Velexis account ([PADR-0012](../adr/0012-amadeus-office-pool.md)). A platform admin releases it to the pool once the OTA confirms that no booking with future travel remains on that office (`adminReleaseAmadeusOffice` with `confirmNoOpenBookings`).

   Since PBE-054: the body needs `confirmNoOpenBookings: true` and a reason of 5–500 characters after trimming (`400 VALIDATION_FAILED` otherwise, nothing changes). A `releasing` office becomes `available` with `released_at` and no tenant, assignment or release request time (`version + 1`), with the audit row `amadeus_office.released` (the trimmed reason, the confirmation, the OTA it left) and an `amadeus_account` invalidation after the commit. An `assigned` office is released only when it backs no active `velexis` connection: the tenant's connection lock of the office's environment and its connection row are taken before the office row (the order of the own-credential apply, which moves the office to `releasing` under that lock), and an `active` `velexis` connection on the office's account whose `office_ids` hold the office answers `409 CONFLICT` (`connection_active`); one an admin disabled (PADR-0012 item 8) does not block it. An `available` or `retired` office answers `409 CONFLICT` (`not_assigned`).

   Since PAD-014: the admin's office pool offers **Release** on a `releasing` office and on an `assigned` one; its dialog asks for the box "the OTA confirmed that no booking with future travel remains on the office" and a reason, and sends `{confirmNoOpenBookings: true, reason}` only with both ([`../../admin/README.md`](../../admin/README.md) §4, "Office pool").

   *Note (2026-11-02, lead decision (2l), FIX-W39-PLATFORM).* An `assigned` office that an admin-disabled `velexis` connection of its OTA still holds (on the office's account) also leaves that connection in the release's transaction: it is removed from `office_ids`, and the default, queuing and owner offices that named it become `null` (`version + 1`). So the pool never hands one office to two OTAs, and re-enabling the connection (`adminSetConnectionStatus`) answers `409 CONFLICT` (`no_office`) until an office is assigned again. The audit row `amadeus_office.released` adds the connection's id, status and offices before and after, and a `connection` invalidation follows the commit. A connection of the OTA's own credentials, or one on another office, is not touched.

   *Note (2026-11-03, lead decision (2b), FIX-W40-PLATFORM).* The same holds for every `velexis` connection of the OTA that is not active, not only an admin-disabled one: a `pending_verification` or `invalid_credentials` connection on the office's account that still holds the released office loses it in the release's transaction (out of `office_ids`, the default, queuing and owner offices `null`, `version + 1`; the connection keeps its status), with the same audit details and `connection` invalidation. Only an `active` connection keeps the office (`409 CONFLICT`, `connection_active`).
6. Switching back from own credentials to the Velexis account is **not** self-service in the MVP. A platform admin assigns an office, which turns the connection back to `velexis` (audited).

Since PBE-053 (`submitAmadeusCredentials`; the `amadeus` verifier of `credentials.verify`, `platform/backend/src/supplier-connections/amadeus-credentials.verifier.ts`; the "Own Amadeus credentials" section of [`../../backend/README.md`](../../backend/README.md)):

- **Hosts.** The token request and the switched connection's `base_url` use `AMADEUS_BASE_URL_TEST` or `AMADEUS_BASE_URL_LIVE` of the platform backend: the official hosts by default, the Amadeus stub in development and tests, and nothing else with `APP_ENV=production` (item 3's "overridable only in development"). The request body has no host.
- **Verdicts.** HTTP 401 or the OAuth error `invalid_client` is `AMADEUS_CREDENTIALS_INVALID` at once. Every other answer that is not a token (a timeout, a network error, 5xx, 408, 429, another 4xx, a redirect, a 2xx without a token) proves nothing about the credentials and is retried like an unavailable Amadeus, then `PROVIDER_UNAVAILABLE`.
- **Apply guards** (proposed by PBE-053; decided on 2026-11-02, lead decision (2i), FIX-W39-PLATFORM; [PADR-0010](../adr/0010-credential-submission-and-verification.md) item 6 note): an OTA that is no longer `active` when the job applies (suspended after it submitted; PADR-0014 item 5 makes its connections read-only) keeps its connection and the submission fails with `TENANT_NOT_ACTIVE`; a connection a platform admin disabled ([PADR-0012](../adr/0012-amadeus-office-pool.md) item 8) is not switched behind the admin's back, and the submission fails with `CONNECTION_DISABLED`. Both leave the connection and its office as they were, erase the secret and e-mail the submitter, as a rejection does.
- **Up-front refusal** (2026-11-02, lead decision (2i), FIX-W39-PLATFORM): `submitAmadeusCredentials` for an environment whose connection a platform admin disabled answers `409 CONFLICT` with `details.reason = connection_disabled` before anything is written (no submission, no audit row, no job); the apply guard above still covers a disable that comes after the submission.
- **The live switch** (2026-11-03, lead decision (2g), FIX-W40-PLATFORM): own credentials for the `live` environment also need `F:live_switch`. While it is off, `submitAmadeusCredentials` with `environment = live` answers `403 FEATURE_DISABLED` with `details.feature = live_switch` (a service check after the role, the step-up and `F:own_amadeus`, before any other rule of the request; nothing is written); the `test` environment works with the switch off. The portal's Amadeus page shows the live own-credentials section only while `features.liveSwitch` is on.
- **The switch at apply** (2026-11-02, lead decision (2b), FIX-W39-PLATFORM; [PADR-0015](../adr/0015-milestone-feature-switches.md)): while `FEATURE_OWN_AMADEUS` is off, the worker applies no own Amadeus credentials: an attempt fails the submission with `FEATURE_DISABLED` before it decrypts anything or asks Amadeus (secret erased, `amadeus.credentials_rejected`, the `connection.credentials_failed` e-mail), and the sweep fails a `pending` submission of the switched-off kind the same way instead of queueing it again. A submission `verifying` for more than an hour is failed with `PROVIDER_UNAVAILABLE` as before.
- **Releasing.** Every Velexis office assigned to the OTA in that environment becomes `releasing` in the apply's transaction, each with an audit row `amadeus_office.released` (actor `system`, label `credentials.verify`, reason `own_credentials_applied`); after the commit the `connection` invalidation and an `amadeus_account` invalidation for each Velexis account concerned are published. The connection keeps its monitored queues (a queue of a `releasing` office stays usable for the old orders, item 5) and its ticketing defaults, but for the `ticketingDefaults.automatedProcess` entries whose `officeId` is not among the new `officeIds`, which are dropped (2026-11-02, lead decision (2j), FIX-W39-PLATFORM: the settings rule of §E holds after the switch too); the `amadeus.credentials_applied` audit row shows the ticketing defaults before and after and `details.droppedAutomatedProcessOfficeIds`.
- **The portal's view.** `listAmadeusConnections` answers each connection's `pendingSubmission`: the latest submission of its environment while it is open or after it failed, so a rejection shows next to the connection it left untouched (`getCredentialSubmission` follows a single submission). Since 2026-11-02 (lead decision (2k), FIX-W39-PLATFORM) every answer that carries a connection fills it through the same query and mapper: `updateAmadeusConnection`, `requestLiveAmadeus`, and the admin's `adminGetTenant`, `adminSetConnectionStatus` and `adminAssignAmadeusOffice`.

Since PFE-023: owners and admins submit the credentials on the portal's Amadeus page, one section per environment while `features.ownAmadeus` is on (step 1; an environment without a connection too, item 4). The client secret is a password field only the browser holds, sent once (again after the step-up's code) and never echoed back; `REAUTH_REQUIRED` opens the step-up dialog. `SubmissionStatus` then reads the submission every 2 seconds until it is `applied`, `failed` or `superseded`, says that the connection keeps working until then, and gives each `errorCode` its own words (the verification results of item 3 and the apply refusals of [PADR-0010](../adr/0010-credential-submission-and-verification.md) item 6), never the code; a final read revalidates the page, so the card shows the OTA's own credentials or the connection it kept ([`../../frontend/README.md`](../../frontend/README.md) §2, "How live access and the OTA's own Amadeus credentials behave").

### E. Connection settings (M4)

`updateAmadeusConnection` edits default, queuing and owner offices (each must be in `office_ids`), `ticketing_defaults` (`{ticketingAgreement: {option, delay}, automatedProcess, issue}` as in the baseline comment) and `monitored_queues` (`[{officeId, queueId, category}]`), with `If-Match`, then publishes `vx:invalidate connection`.

Since PBE-040: the `officeId` of each `automatedProcess` entry and of each monitored queue must be in `office_ids` too ([ADR-0012](../../../docs/mvp/adr/0012-amadeus-account-model.md) office isolation; `400 VALIDATION_FAILED` at the field, as [`../api-inventory-resources.md`](../api-inventory-resources.md) §3 says). The tenant's row is read `FOR SHARE` before the connection is locked, so a suspension waits for the change or the change sees it (`409 TENANT_NOT_ACTIVE`, [PADR-0014](../adr/0014-tenant-suspension-and-resume.md) item 5); a body that changes nothing writes, audits and publishes nothing. The "Amadeus connection settings" section of [`../../backend/README.md`](../../backend/README.md) has the details.

Since PFE-018: the portal's Amadeus page holds the settings form of each connection for owners and admins (office selects that offer only the connection's `officeIds`, the ticketing defaults, the monitored queues as rows to add and remove, `If-Match` with the reload message on `412`), and shows finance members the same values read-only ([`../../frontend/README.md`](../../frontend/README.md) §2, "How the Amadeus connection settings behave").

Since 2026-11-06 (FIX-W45-PLATFORM, lead decision (9b), [PADR-0016](../adr/0016-contract-rollout-per-milestone-and-route-parity.md) item 1): `ticketing_defaults.automatedProcess` holds at most 31 entries, the limit of `FlightOrder.automatedProcess` in Amadeus's Flight Create Orders. A longer list answers `400 VALIDATION_FAILED` at `/ticketingDefaults/automatedProcess` (`maxItems`); the portal's form refuses it before it checks a row and offers no 32nd row. A row saved before with more entries is read as stored, and its next save must fit.

Since PBE-105 (M7, the lead's ruling S10 of 2026-11-25; [multi-supplier plan](../../../docs/mvp/plans/multi-supplier-plan.md) §3 A25: for a Velexis source the ticketing defaults and monitored queues are staff settings): **who edits what.** Velexis staff set the ticketing defaults and monitored queues of an OTA's Velexis connection, and the OTA sets those of its own connection. A platform admin calls `adminUpdateAmadeusConnection` (`PATCH /v1/admin/tenants/{tenantId}/amadeus-connections/{environment}`, `If-Match`, no reason, as for `adminUpdateAmadeusOffice`; [`../api-inventory-admin.md`](../api-inventory-admin.md) §3). Its body takes only `ticketingDefaults` and `monitoredQueues`, at least one, with the schemas and limits of `updateAmadeusConnection`; the office defaults stay those of the office assignment (`completeVelexis`, §C item 3). It keeps the lock order and the rules above: the tenant's row `FOR SHARE`, then its `velexis` connection of the environment `FOR UPDATE` (found by its credential source, PBE-078); `412` for a stale version, `409 TENANT_NOT_ACTIVE` for an OTA that is not `active`, `400 VALIDATION_FAILED` at its field for an office outside `office_ids`. A connection with the OTA's own credentials answers `409 CONFLICT` with `details.reason = own_connection`: its settings stay the OTA's. A change writes `version + 1`, one `amadeus.settings_updated` audit row with `actor_type = platform_admin` and, after the commit, the `connection` invalidation, so the OTA backend applies it within seconds; a body that changes nothing writes and publishes nothing. The answer is the connection as `adminGetTenant` shows it, with `ETag`. The operation name, the `own_connection` refusal and the reuse of `amadeus.settings_updated` are Proposed (lead); accepted with the owner's go for wave 72 on 2026-11-28 (ADR-0030 item 26). Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change it (2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")): an own connection is answered where the row is looked up, after the OTA's `404` and before the version, the OTA's status and the offices are checked, as the connection's `404` is; and the request schema is named `AdminUpdateAmadeusConnectionRequest` and repeats the two fields of `UpdateAmadeusConnectionRequest` instead of pointing at them (a unit test keeps the two equal). Until PFE-032 step 1, the portal's `updateAmadeusConnection` still edits a Velexis connection as well; from then on it edits an own connection only. PAD-025 adds the platform admin's form.

## Failure handling

| Failure | Behaviour |
|---|---|
| Shared account credentials wrong | Account `invalid_credentials`; dashboard alert. Tenants on it keep their rows; the OTA backend reports `SUPPLIER_NOT_CONFIGURED` or Amadeus errors until fixed. |
| Amadeus unavailable while the shared account is verified (5xx, 429, timeout) | `last_error` set and the job retried (5 attempts, backoff); after the last one the account becomes `invalid_credentials`, except an `active` one, which stays `active` with the error, so an outage does not cut off every OTA on the shared account (PBE-020). |
| Pool empty at provisioning | Connection `pending_verification`; ops e-mail; admin assigns later (`AMADEUS_OFFICE_UNAVAILABLE` if still empty). |
| Two admins assign the same office | Row version and the `amadeus_offices_assignment_ck` / unique index reject the second. |
| Own credentials rejected | The working connection is untouched; the portal shows the error from the submission. |
| Worker crash during apply | The apply is one transaction; the job retries and finds the submission still `verifying`. |
| Verification job lost (Redis down at the submit, a worker that died with its job) | The `credentials.sweep` job, every 5 minutes, queues `credentials.verify` again for a submission `pending` for more than 10 minutes, and fails one `verifying` for more than an hour with `PROVIDER_UNAVAILABLE`, its secret erased, audited `amadeus.credentials_rejected` and the submitter e-mailed (2026-10-31, lead decision (2f), FIX-W38-PLATFORM; [PADR-0010](../adr/0010-credential-submission-and-verification.md) item 4 note). |
| Abuse on a shared office | Admin disables the connection (`adminSetConnectionStatus`), audited; the OTA backend stops calling Amadeus for that tenant. |

## Tables touched

`amadeus_accounts`, `amadeus_offices`, `supplier_connections`, `credential_submissions`, `tenants` (read), `email_outbox`, `platform_audit_log`. Redis: `platform-connections`, `vx:invalidate` (`connection`, `amadeus_account`).

## Tests that prove it

- Integration: verification success and failure against the Amadeus stub's token endpoint (no secret in logs or rows after the job); concurrent provisionings get different offices; the composite foreign key refuses a live connection on the test account; own-credential apply flips the source, re-encrypts, releases the office and erases the submission's secret; a rejected submission leaves the connection unchanged.
- Admin UI: pool view, assign and release.
- Integration (PBE-040, `platform/backend/test/integration/connections/amadeus-settings.int.test.ts`): a valid settings change writes `version + 1`, one `amadeus.settings_updated` audit row and one `connection` invalidation; an office outside `office_ids`, a stale `If-Match` and a suspended OTA change nothing.
- Integration (PBE-105, `platform/backend/test/integration/admin/admin-amadeus-settings.int.test.ts`): a platform admin's change of a Velexis connection's ticketing defaults and monitored queues writes `version + 1`, one `amadeus.settings_updated` audit row with `actor_type = platform_admin` and one `connection` invalidation, and the answer and `adminGetTenant` show it, with the connection's `pendingSubmission`; a body that changes nothing writes nothing; an office outside `office_ids`, a body with an office default, a stale `If-Match` (also one that commits while the change waits), an own connection (`409 CONFLICT`, `own_connection`), a suspended OTA (also one suspended while the change waits) and a caller who is not a platform admin change nothing. The auth matrix (`security/auth-matrix.int.test.ts`) and the invalidation coverage table hold the operation too.
- Integration (PBE-054, `platform/backend/test/integration/supplier-connections/live-office.int.test.ts`): an owner's live request gives the waiting live connection, its audit row, the ops alert and the `connection` invalidation, and the admin's live assignment makes it `active` and e-mails both owners (Mailpit); the switch, the plan, the role, a suspended OTA, an invalid body, an existing live connection (own credentials included), a missing live account and two concurrent requests are refused as above; a `releasing` office returns to the pool only with the confirmation and a reason, an `assigned` office of an active `velexis` connection answers `connection_active`, one of a disabled connection is released, and `available` or `retired` offices answer `not_assigned`. The invalidation coverage table (`platform/backend/test/integration/common/invalidation-coverage.int.test.ts`) holds both operations: exactly one `connection` event for the request and one `amadeus_account` event for the release.
- Portal UI (PFE-018, `platform/frontend/src/app/(app)/otas/[tenantId]/amadeus/settings-form.test.tsx`): the office selects offer only the connection's offices; a save sends `If-Match` and shows the saved values; a stale version shows the reload message; finance members read the values without a form.
- Portal UI (PFE-023, `platform/frontend/src/app/(app)/otas/[tenantId]/amadeus/amadeus.test.tsx`): an owner's live request shows the pending live connection [PF-51 AC1]; submitting own credentials asks for a step-up, is polled every 2 seconds (fake timers) and shows the success or the rejection in words while the old connection stays in place [PF-52 AC1, AC2]; every verification result and apply refusal has its own words, never the code; the secret is never echoed back.
