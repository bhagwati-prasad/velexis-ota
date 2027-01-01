# Platform architecture

This document describes the inside of the platform backend (`platform/backend`) and how it works with the portal, the platform admin and the OTA backend: the NestJS modules and their layering, the request pipeline and guards, tokens, the worker with its queues and schedules, the integration contract with the OTA backend, and the external services. It refines the cross-cutting [`docs/mvp/architecture.md`](../../docs/mvp/architecture.md) for the control plane and never contradicts it.

Related: [`architecture-flows.md`](architecture-flows.md) (one overview sequence diagram per flow), [`api-inventory.md`](api-inventory.md), [`data-model.md`](data-model.md), [`scope.md`](scope.md), [platform ADRs](adr/README.md), [`../backend/README.md`](../backend/README.md).

## 1. Processes

| Process | Entry | systemd unit | Port (127.0.0.1) | Runs |
|---|---|---|---|---|
| Platform API | `dist/main.js` | `velexis-platform-api.service` | 3100 | HTTP API for the portal and the admin, Stripe webhook receivers, `GET /internal/tls/ask`, health |
| Platform worker | `dist/worker.js` | `velexis-platform-worker.service` | 3101 (health only) | BullMQ processors and schedulers of §5 |
| Portal | Next.js standalone | `velexis-portal.service` | 3000 | Pages, server actions, the SSO launch route handler |
| Platform admin | Next.js standalone | `velexis-platform-admin.service` | 3001 | Admin pages and server actions |

The API never runs long jobs. It writes rows, commits, then enqueues. The worker never serves HTTP except health ([ADR-0003](../../docs/mvp/adr/0003-six-components-two-nestjs-backends.md)).

## 2. Modules

### 2.1 Module list

Folder names are fixed here. They refine the suggested contexts of [`conventions.md` §2](../../docs/mvp/conventions.md#2-nestjs-backends).

| Nest module | Folder | Layer | Owns (writes) | Responsibilities | First milestone |
|---|---|---|---|---|---|
| `CommonModule` | `common/` | 0 | `stripe_events`, `credential_submissions` (shared repositories) | Guards, interceptors, error filter, `Clock`, id generator, Redis client, Stripe client factory, invalidation publisher, idempotency store, Stripe event inbox | M0 |
| `AuditModule` | `audit/` | 0 | `platform_audit_log` | `AuditService.record(tx, entry)`, audit queries and CSV export | M1 |
| `NotificationsModule` | `notifications/` | 0 | `email_outbox` | Queue an e-mail in the caller's transaction, render Handlebars templates, send through SMTP ([PADR-0013](adr/0013-platform-email-outbox.md)) | M1 |
| `AuthModule` | `auth/` | 1 | `accounts` (credentials, status), `account_sessions`, `account_tokens`, `account_recovery_codes` | Sign-up, verification, sign-in, MFA challenge, refresh, sign-out, password reset, step-up, token signing | M1 |
| `AccountsModule` | `accounts/` | 1 | `accounts` (profile, MFA settings) | `me`, profile, password change, MFA set-up and recovery codes, session list, sign out everywhere | M1 |
| `TenantsModule` | `tenants/` | 1 | `tenants` | Tenant repository, key rules and availability, profile updates, reads for lists | M1 |
| `MembershipsModule` | `memberships/` | 1 | `tenant_memberships`, `tenant_invitations` | Members, role rules, invitations, the console token for OTA admin SSO ([PADR-0007](adr/0007-portal-to-ota-admin-sso-token.md)) | M1 |
| `ApiKeysModule` | `api-keys/` | 1 | `api_keys` | Create, roll, revoke, list, usage flush ([PADR-0005](adr/0005-api-key-format-and-hashing.md)) | M1 |
| `DomainsModule` | `domains/` | 1 | `tenant_domains` | Sub-domain row, custom domains, DNS verification, TLS probe, the `ask` endpoint ([PADR-0004](adr/0004-custom-domain-verification.md)) | M1 (sub-domain, ask), M5 |
| `SupplierConnectionsModule` | `supplier-connections/` | 1 | `amadeus_accounts`, `amadeus_offices`, `supplier_connections` | Velexis Amadeus accounts, office pool, tenant connections, own-credential verification ([PADR-0012](adr/0012-amadeus-office-pool.md), [PADR-0010](adr/0010-credential-submission-and-verification.md)) 2026-11-29: since PBE-080, PBE-081 and PBE-082 it also holds the supply registry's sources and ids (`SupplySources`, `SupplyIdsService`), the supplier registry's reads and writes and the global switch of a supplier (`SupplierRegistryRepository`, `SupplierSwitchesService`), the one stop function of a Velexis source (`SupplySourceStops`), and the per-tenant switch and the daily limit (`TenantSupplyService`); it writes `supply_sources`, `supply_source_ids`, `supplier_environments` and the column `tenants.supply_daily_limit_minor`. 2026-11-30 (PBE-085): it also serves the portal's Suppliers page, `getSuppliersPage` (`SuppliersPageController` over `SuppliersPageService`, in `forApi()` only), which only reads. | M1 |
| `SupplyRulesModule` | `supply-rules/` | 1 | `supply_rules`, `supply_rule_versions`, `supply_rule_sources`, `supply_rule_tenants` | Velexis's supply rules (PBE-089, 2026-11-30): the checks of a rule (one effect that fits its hook, the model's bounds, every source a Velexis source of the rule's environment, every named OTA one that exists), its versions, and the platform admin's four operations with their reason, audit row and `supply_rule` invalidation (`SupplyRulesService`). It reads `supply_sources`, `supply_source_ids`, `tenants` and `accounts` read-only for its checks and answers; `AdminModule` imports it, as it imports `SupplierConnectionsModule`. Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it: the module's name and layer, and its read-only joins of the supply registry. 2026-12-01: accepted with the owner's go for wave 78. | M7 |
| `PaymentConnectionsModule` | `payment-connections/` | 1 | `payment_provider_connections` | Velexis-mode rows, Connect Standard OAuth, API-key mode, Connect account events ([PADR-0011](adr/0011-stripe-connect-standard-and-api-key-connections.md)) | M1, M5 |
| `BillingModule` | `billing/` | 1 | `plans`, `billing_customers`, `billing_customer_attempts`, `subscriptions`, `invoices` | Plans and price links, Stripe Billing gateway (customer, Checkout, Customer Portal, retrieve), subscription and invoice reads ([PADR-0002](adr/0002-stripe-billing-integration.md)) | M1 (plans, manual), M5 |
| `SettlementsModule` | `settlements/` | 1 | `settlements`, `settlement_lines`, `tenant_payout_accounts` | Statement generation from Stripe balance transactions, approval, payout accounts ([PADR-0003](adr/0003-settlement-of-velexis-collected-payments.md)) | M5 |
| `ProvisioningModule` | `provisioning/` | 2 | `provisioning_jobs`, `tenant_schema_migrations` | Tenant lifecycle orchestration: create OTA, dispatch, tenant-event consumer, post-steps, reconciler, retry, migrate, suspend, resume, go-live, onboarding checklist ([PADR-0001](adr/0001-tenant-provisioning-orchestration.md), [PADR-0014](adr/0014-tenant-suspension-and-resume.md)) | M1 |
| `BillingSyncModule` | `billing/sync/` | 3 | (through `BillingModule` repositories) | `/webhooks/stripe/billing` receiver, event processing with re-fetch, dunning, abandoned Checkout and manual-trial schedules | M5 |
| `AdminModule` | `admin/` | 4 | — | Thin admin controllers over the services above, dashboard counts, queue inspection, platform admins | M1 |
| `HealthModule` | `health/` | 0 | — | `/health/live`, `/health/ready` | M0 |

The `reference` schema has no module here. The backend owns its migrations (`migrations/reference/`), but the data and its loader live in `tools/reference-data` and run through `pnpm db:seed:reference` ([ADR-0024](../../docs/mvp/adr/0024-reference-data-sources-and-loader.md)). Modules that need a lookup read the tables directly and never write them: billing and settlements read `reference.currencies` for minor-unit exponents.

### 2.2 Layering

```mermaid
flowchart TB
  admin["4 AdminModule"] --> sync["3 BillingSyncModule"]
  admin --> prov
  sync --> prov["2 ProvisioningModule"]
  sync --> billing
  sync --> pay
  prov --> tenants["1 Tenants"] & mem["1 Memberships"] & keys["1 ApiKeys"] & dom["1 Domains"] & sup["1 SupplierConnections"] & pay["1 PaymentConnections"] & billing["1 Billing"]
  admin --> stl["1 Settlements"] & auth["1 Auth / Accounts"]
  tenants & mem & keys & dom & sup & pay & billing & stl & auth --> base["0 Common, Audit, Notifications"]
```

- A module imports only modules of a **lower** layer. Same-layer modules never import each other. ESLint `import/no-cycle` and the Nest module graph enforce it.
- A module reads another module's table only through that module's exported repository or service.
- One exception for the request pipeline: `TenantRoleGuard` (layer 0, §3 step 6) reads the caller's membership through the abstract `TenantMembershipLookup`, which the global `MembershipsModule` provides with its repository. The role matrix `memberships/tenant-roles.ts` is plain data that every tenant controller imports for its `@TenantRoles(...)`; no module imports `MembershipsModule` for it (PBE-017). `MfaEnrolmentGuard` (layer 0, §3 step 5b) reads whether an account holds an owner or admin membership of a live OTA the same way, through the abstract `MfaEnrolmentLookup` that `MembershipsModule` provides; `AccountsModule` (`getMe`, `updateMe`, `disableMfa`) and `AuthModule` (the `PortalSession` answers) use it for `Account.mfaEnrolmentRequired` and the `mfa_mandatory` refusal (PBE-071).
- Cross-module use cases (create OTA, activate, suspend) live in `ProvisioningModule`, so resource modules stay simple.

### 2.3 Inside a module

As [`conventions.md` §2](../../docs/mvp/conventions.md#2-nestjs-backends): `*.controller.ts` (HTTP only, bound to an OpenAPI `operationId`), `*.service.ts` (use case and transaction), `*.repository.ts` (Kysely on `platformDb`, schema-qualified `platform.*`), `*.mapper.ts`, `*.processor.ts` (BullMQ), `*.gateway.ts` (Stripe, Amadeus token check, the PKFare balance read of PBE-083, DNS, SMTP). External calls never run inside an open transaction.

## 3. Request pipeline

| Order | Piece | What it does |
|---|---|---|
| 1 | `helmet`, `cookie-parser` | Security headers. The API sets no cookies; the Next.js apps do. |
| 2 | Raw body capture | Only on `/webhooks/*`, for Stripe signature checks. |
| 3 | Request context (`nestjs-cls`) | `requestId` from `X-Request-Id` (Caddy) or new, actor, end-user IP and user agent (§3.2). |
| 4 | Throttler (Redis storage) | Per-IP and per-account limits of [`api-inventory.md` §2](api-inventory.md#2-conventions). The IP is the end-user IP of §3.2, never the address of the portal or admin server. |
| 5 | Auth guard by `x-scope` | `public` (none), `portal` (`PortalAuthGuard`), `platform_admin` (`AdminAuthGuard`), `internal` (`InternalOnlyGuard`: loopback source and no `X-Forwarded-For` from Caddy), `webhook` (`StripeSignatureGuard`). |
| 5b | `MfaEnrolmentGuard` | `portal` operations only (2026-11-05, PBE-071; [PADR-0008](adr/0008-email-verification-and-mfa-policy.md) revision of 2026-11-05): an active `owner` or `admin` of a live OTA (`storefront_environment = 'live'`, in a status members see) without MFA answers `403 MFA_REQUIRED` with `details.reason = enrolment_required`, reads included and the operations of its other OTAs too, until it turns MFA on. The MFA flag is the one `PortalAuthGuard` read for the request (§3.1); for an account without MFA, `MfaEnrolmentLookup` (provided by the global `MembershipsModule`, as `TenantMembershipLookup` is) reads its memberships from PostgreSQL with one indexed query, no cache. `portal_unverified` operations (`getMe`, which says so in `mfaEnrolmentRequired`, `updateMe`, MFA set-up and enabling, sessions, sign-out, `listTenants`) pass, so the account can enrol. It runs after the per-account rate limits of step 4 and before step 6, so the enrolment is answered before any role, switch or step-up. |
| 6 | `TenantRoleGuard` | `@TenantRoles('owner','admin')` on `/v1/tenants/{tenantId}/…`: loads the caller's **active** membership from the database (no cache) and checks the role. Non-members get `404 NOT_FOUND`, so tenant ids cannot be probed. |
| 7 | `FeatureGuard` | `@Feature('custom_domains')`: the milestone switch of [PADR-0015](adr/0015-milestone-feature-switches.md) and the plan's `limits`/`features`. `403 FEATURE_DISABLED`. It runs before the step-up, so an operation that is switched off answers `FEATURE_DISABLED` whatever the caller's MFA state (2026-10-31, lead decision (2i), FIX-W38-PLATFORM; the two steps were the other way round before). |
| 8 | `RecentMfaGuard` | `@RequireRecentMfa()` on sensitive operations: the access token's `mfa_at` must be within 15 minutes, otherwise `401 REAUTH_REQUIRED`; accounts without MFA get `403 MFA_REQUIRED` ([PADR-0008](adr/0008-email-verification-and-mfa-policy.md)). |
| 9 | OpenAPI validation interceptor (Ajv) | Path, query, headers and body against the operation ([ADR-0006](../../docs/mvp/adr/0006-contract-first-openapi.md)). |
| 10 | Idempotency interceptor | Required `Idempotency-Key` on the operations marked in the inventory; replays the stored response for 24 h from Redis `vx:idem:<accountId>:<key>`. Never on responses that carry a secret. The first request holds the lock `vx:idem:<accountId>:<key>:lock` (10 s TTL), renewed with its own token while its handler runs, so a concurrent duplicate never runs the handler too ([PADR-0002](adr/0002-stripe-billing-integration.md) revision of 2026-10-24). |
| 11 | Controller → service | One service call. |
| 12 | Error filter | `AppError` → error envelope; anything else → `500 INTERNAL_ERROR` with the `requestId`. |

### 3.1 Tokens

Platform access tokens are EdDSA JWTs signed with `platform-jwt-ed25519.pem`, 15 minutes, with a `kid` header ([ADR-0008](../../docs/mvp/adr/0008-identity-accounts-customers-sessions.md)). During a rotation of that key the API also verifies the tokens of the previous key's `kid` with its public half (`JWT_PREVIOUS_PUBLIC_KEY_FILE`) for their last 15 minutes and signs with the new key only ([ADR-0010](../../docs/mvp/adr/0010-secrets-envelope-encryption.md) "Rotation"; FIX-W48-PLATFORM; [`runbooks/platform-operations.md`](runbooks/platform-operations.md) §7).

| Claim | Portal token | Admin token |
|---|---|---|
| `iss` | `https://api.platform.example.com` | same |
| `aud` | `portal` | `platform_admin` |
| `sub` | `acc_…` | `acc_…` |
| `typ` | `portal` | `admin` |
| `sid` | Refresh family id | Refresh family id |
| `ev` | E-mail verified (boolean) | always `true` |
| `amr` | `["pwd"]` or `["pwd","otp"]` | always `["pwd","otp"]` |
| `mfa_at` | Last TOTP verification in this family (epoch seconds) or absent | same |

The audiences never mix: the admin guard refuses portal tokens, and the reverse. `AdminAuthGuard` also re-reads `accounts.is_platform_admin` and `status` on every request. Refresh tokens are opaque, hashed in `account_sessions`, rotated on use; families have an absolute lifetime of 30 days (portal) or 12 hours (admin) ([PADR-0009](adr/0009-platform-api-surface-and-authentication.md)).

*Note (2026-11-05, lead decision (5a), PBE-067; security review finding F-1).* `PortalAuthGuard` re-reads the account's `status` (and `deleted_at`) on every request too, with the same primary-key read as the admin guard (`AccountAuthStates`, no cache): the unexpired token of a `disabled`, `deleted`, erased or unknown account answers `401 UNAUTHENTICATED` at once on every `portal_unverified` and `portal` operation, before the e-mail check (step 5 of §3, so before the role, switch and step-up guards too); `active`, `locked` and `pending_verification` pass as before. Disabling an account therefore ends its access at once, not when its access token expires ([PADR-0009](adr/0009-platform-api-surface-and-authentication.md) item 4, dated note).

*Note (2026-11-05, PBE-071; PADR-0008 revision of 2026-11-05).* `PortalAuthGuard` keeps the account state it read on the request (`portalAccountStateOf`), so `MfaEnrolmentGuard` (§3 step 5b) takes the account's `mfa_enabled` from that one read and queries the memberships only for an account without MFA.

*Note (2026-11-29, PBE-091; [PADR-0021](adr/0021-reconciliation-role-ledger-and-cases.md) items 2 and 4).* An admin token also serves a holder of the reconciliation role: the admin sign-in (`adminSignIn`, `adminVerifyMfa`, `adminRefresh`, `adminStepUp`) accepts an active account with MFA that is a platform admin or holds the role now (a `platform_staff_roles` row that is not revoked), with a TOTP code on every sign-in. `AdminAuthGuard` guards the scopes `platform_admin` and `platform_reconciliation` (`OPERATION_SCOPES` and `TOKEN_SCOPES`). For anyone but a platform admin on a `platform_admin` operation it reads the role row on every request, never from a cache, so a revoke acts on the next request. A role holder who is no platform admin passes only `adminGetMe`, `adminStepUp` and `adminSignOut` (`x-also-scopes: [platform_reconciliation]`) and gets `403 FORBIDDEN` (`details.reason = platform_admin_required`) on every other `platform_admin` operation, so the admin keeps the session; a platform admin without the role gets `403 FORBIDDEN` (`details.reason = reconciliation_role_required`) on a `platform_reconciliation` operation. The guard sets the actor `account` for a role holder, so its audit rows use the actor type `account` (the lead's ruling S15: Proposed (lead); accepted with the owner's go for wave 74 on 2026-11-29 (ADR-0030 item 26); `platform_audit_log.actor_type` has no value for the role, and no migration changes its CHECK). `AdminMe.roles` and `PlatformAdmin.roles` say who holds what. The marking, the reasons and the operation names are Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").

### 3.2 End-user IP and user agent

The portal and the platform admin call the API from their own servers on `127.0.0.1`, so the socket address says nothing about the person. Without more, every portal user would share one rate-limit bucket and every audit row would show the portal server ([PADR-0019](adr/0019-end-user-ip-forwarding-from-the-portal-and-admin.md)).

| Step | Where | What happens |
|---|---|---|
| 1 | Caddy | Sets `X-Forwarded-For` on the request to the portal or admin. It does not pass on a client-supplied value, because no trusted proxies are configured. |
| 2 | Portal or admin server (`lib/api.ts`) | Takes the right-most `X-Forwarded-For` entry (Caddy's), or `127.0.0.1` when there is none (local development). Sends it on every API call as `X-Velexis-End-User-IP`, with the browser's `User-Agent` (cut to 512 characters) as `X-Velexis-End-User-Agent` and the shared key `PLATFORM_BFF_KEY` as `X-Velexis-Bff-Key`. |
| 3 | Platform API (request context) | Honours the two end-user headers only when the socket peer is loopback, the request has no `X-Forwarded-For` (it did not come through Caddy) and `X-Velexis-Bff-Key` matches in constant time. A request with a valid key but a missing or malformed IP answers `400 VALIDATION_FAILED`. In every other case the headers are ignored and the IP is Express's `req.ip` (`trust proxy` loopback), which is the Caddy client address for public calls such as webhooks. |
| 4 | Throttler, audit, sessions, tokens | Use only the request-context IP and user agent: throttler keys, `platform_audit_log`, `account_sessions`, `account_tokens.ip_address`. |

`X-Velexis-Bff-Key` is on the logger's redaction list. A wrong key is logged as a warning (without the value) and treated like a missing one.

## 4. Data access

- One `pg.Pool` with role `velexis_platform_app` (`DATABASE_URL`). Short platform transactions through `platformDb` ([ADR-0005](../../docs/mvp/adr/0005-data-access-kysely-sql-migrations.md)). No access to tenant schemas: the role has no privileges there.
- Every state change writes its `platform_audit_log` row **in the same transaction**, and publishes `vx:invalidate` and enqueues jobs **after** commit.
- Mutable aggregates use the `version` column; PATCH operations take `If-Match`.
- **Lock order of billing** (FIX-W30-PLATFORM, [billing flow §D](flows/subscription-billing.md#d-processing-worker-platform-stripe-events-concurrency-2)): a transaction that locks a tenant's row and its subscription rows locks the **tenant's row first**: billing sync (after the Redis lock of its Stripe subscription, taken before any transaction), the platform admin's manual subscription edit and, since FIX-W31-PLATFORM, the Checkout's start (`CheckoutService.start`, which records its Session on the pending row), so none of them waits for another in a circle.
- Secrets are envelope-encrypted with `@velexis/crypto`. The associated data is `"platform.<table>.<column>:<row id>"` ([ADR-0010](../../docs/mvp/adr/0010-secrets-envelope-encryption.md)).

## 5. Worker: queues and schedules

BullMQ prefix `vx` ([ADR-0009](../../docs/mvp/adr/0009-background-jobs-bullmq.md)). Messages carry ids only; never secrets, tokens or card data. Defaults: `attempts: 5`, exponential backoff from 30 s, failed jobs kept 30 days.

| Queue | Producer → consumer | Jobs | Concurrency |
|---|---|---|---|
| `ota-tenant-ops` | Platform API and worker → **OTA worker** | `tenant.provision`, `tenant.migrate`, `tenant.suspend`, `tenant.resume` | (OTA side) |
| `platform-tenant-events` | **OTA worker** → platform worker | `tenant.provisioned`, `tenant.provision_failed`, `tenant.migrated`, `tenant.migration_failed`, `tenant.suspended`, `tenant.resumed` | 4 |
| `platform-emails` | API, worker → worker | `email.send {emailId}`; `email.sweep` (its own scheduler, every minute: re-enqueues `pending` rows older than 2 minutes whose job is missing, [PADR-0013](adr/0013-platform-email-outbox.md) item 2) | 4 |
| `platform-stripe-events` | Webhook receivers → worker | `stripe.event {eventId}` (job id = Stripe event id) | 2 |
| `platform-domains` | API, schedulers → worker | `domain.verify`, `domain.recheck`, `domain.tls_probe` `{domainId}` | 4 |
| `platform-connections` | API, admin → worker | `amadeus_account.verify {amadeusAccountId}`, `credentials.verify {submissionId}`; `credentials.sweep` (its own scheduler, every 5 minutes: queues `credentials.verify` again for `pending` submissions older than 10 minutes whose job is missing or finished, and fails `verifying` ones unchanged for 1 hour with `PROVIDER_UNAVAILABLE`, their secrets erased; 2026-10-31, lead decision (2f), FIX-W38-PLATFORM) | 2 |
| `platform-settlements` | Scheduler, admin → worker | `settlement.generate {periodStart, tenantId?}` | 1 |
| `platform-maintenance` | Schedulers → worker | The schedules below | 1 |

BullMQ gives any job of a queue to any of its workers, so `platform-maintenance` has exactly one processor (`common/queues/maintenance.processor.ts`): it runs each job with the `@MaintenanceJob("<schedule id>")` handler of the module that owns the schedule, and completes a job whose schedule has no handler yet without doing anything.

| Scheduler (`upsertJobScheduler`) | When (UTC) | Does | Milestone |
|---|---|---|---|
| `provisioning.reconcile` | every 5 min | Dispatch due `queued` jobs whose gate is open; re-dispatch `running` jobs past `locked_until` whose BullMQ job is gone or failed | M1 |
| `api_keys.flush_usage` | every 5 min | Move `apikey:used:<keyId>` counters into `api_keys.last_used_at` / `last_used_ip` | M1 |
| `invitations.expire` | hourly | Pending invitations past `expires_at` → `expired` | M1 |
| `provisioning.purge_reveals` | hourly | Erase reveal-once key ciphertext older than 24 h | M1 |
| `purge.daily` | 02:50 | Consumed or expired `account_tokens` > 7 days, `account_sessions` expired > 30 days, sent `email_outbox` > 30 days, processed `stripe_events` > 90 days, final `credential_submissions` > 90 days; `failed` custom `tenant_domains` > 7 days after their failure, each audited `domain.removed` and invalidated (M5, 2026-11-02, lead decision (2g), FIX-W39-PLATFORM; [PADR-0004](adr/0004-custom-domain-verification.md) item 4) | M1, M5 |
| `amadeus.pool_level` | 06:55 | E-mail ops when fewer than 3 `available` offices remain per environment | M1 |
| `domains.verify_pending` | every 5 min | `domain.verify` for each pending custom domain; `failed` past the 72 h deadline | M5 |
| `domains.recheck_verified` | 04:10 | `domain.recheck` for each verified custom domain | M5 |
| `domains.tls_probe` | 04:40 | `domain.tls_probe` for every storefront host | M5 |
| `stripe_events.sweep` | every 5 min | Enqueue `received` or retryable `failed` inbox rows older than 2 minutes, and `processing` rows unchanged for 10 minutes, whose BullMQ job is missing | M5 |
| `billing.abandoned_checkouts` | 03:20 | Tenants `provisioning` with an `incomplete` subscription older than 48 h → `failed` | M5 |
| `billing.manual_trials` | 08:10 | Trial-ending notices and suspension of manual trials | M5 |
| `settlements.monthly` | 05:00 on day 3 | `settlement.generate` for the previous month | M5 |

## 6. Integration with the OTA backend

There is **no synchronous HTTP** between the backends ([ADR-0003](../../docs/mvp/adr/0003-six-components-two-nestjs-backends.md)). The contract below lives in `@velexis/api-types/jobs` (queue messages and invalidation events) and changes backward-compatibly for one release.

### 6.1 Queue messages

Every message: `v` (contract version, `1`), `jobId` (`job_…`, the `provisioning_jobs.id`; `null` only for deploy fan-out events), `tenantId`, `requestedAt`, `requestId`. The BullMQ job id is `<jobId>-<attempt>`, so a re-dispatch after a failure is a new BullMQ job while a duplicate dispatch of the same attempt is a no-op.

| Message | Direction | Extra fields | OTA worker does / platform does |
|---|---|---|---|
| `tenant.provision` | → OTA | — | Reads the tenant row (read-only), runs `create_schema`, `run_migrations`, `seed_defaults` in one transaction as `velexis_provisioner` (db README §3, [ADR-0004](../../docs/mvp/adr/0004-postgresql-schema-per-tenant.md)), grants `velexis_ota_app`. |
| `tenant.migrate` | → OTA | `targetVersion` (optional) | Applies pending tenant migrations to that schema. |
| `tenant.suspend` | → OTA | `reason` | Housekeeping only (expire open checkouts and void their authorisations, deny staff refresh). Traffic is already blocked by `tenants.status`. No-op if the tenant is no longer suspended. |
| `tenant.resume` | → OTA | — | Re-enables tenant schedulers. No-op if the tenant is not active. |
| `tenant.provisioned` | ← OTA | `schemaName`, `schemaVersion`, `migrations[] {version, checksum, phase, appliedAt, durationMs}`, `steps[]` | Platform mirrors the ledger and runs the post-steps of [PADR-0001](adr/0001-tenant-provisioning-orchestration.md). |
| `tenant.provision_failed` | ← OTA | `error {code, message}`, `retryable`, `steps[]` | Platform re-dispatches with backoff or fails the job and the tenant. |
| `tenant.migrated` / `tenant.migration_failed` | ← OTA | `schemaVersion`, `migrations[]` / `version`, `error` | Platform mirrors `tenant_schema_migrations` and `tenants.schema_version`; a failure alerts ops. Also sent by the deploy fan-out with `jobId = null`. |
| `tenant.suspended` / `tenant.resumed` | ← OTA | — | Platform marks the job `succeeded`. |

Handlers on both sides are idempotent and act on the **current** state, not on message order.

### 6.2 Platform tables the OTA backend reads

`velexis_ota_app` has `SELECT` on: `tenants`, `tenant_domains`, `api_keys`, `api_key_tenant_grants`, `tenant_memberships`, `accounts` (identity and MFA columns), `plans`, `supplier_connections`, `payment_provider_connections`, `amadeus_accounts`, `amadeus_offices`, and on listed columns of the supply registry: `supplier_environments` (`supplier_id`, `environment`, `sales_enabled`), `supply_sources` (`id`, `supplier_id`, `environment`, `credential_source`, `tenant_id`, `sales_stop`) and `supply_source_ids` (`supply_id`, `supply_source_id`, `retired_at`) ([ADR-0004](../../docs/mvp/adr/0004-postgresql-schema-per-tenant.md), dated note of 2026-11-27), and on listed columns of Velexis's supplier accounts: `supplier_accounts` (`id`, `supplier_id`, `environment`, `host`, `partner_id`, `partner_key_ciphertext`, `signature_key_id`, `signature_secret_ciphertext`, `encryption_key_id`, `status`, `wallet_currency`, `supply_source_id`) (ADR-0004, dated note of 2026-11-28), and on three tables of Velexis's supply rules: `supply_rules`, `supply_rule_sources` and `supply_rule_tenants` (ADR-0004, dated note of 2026-12-01; PBE-088). It has **no** privilege on the other platform tables (billing, settlements, payout accounts, sessions, tokens, outbox, events, submissions, `suppliers`, `supplier_wallet_readings`, `supply_rule_versions`) or on the other columns of the registry (who set a stop, when and why; row versions and times) and of the supplier accounts (the floor, the warning level, the verification's details). Migration `0002` grants the two new Amadeus tables, `0005` the registry's columns (PBE-078; [`data-model.md`](data-model.md) §4.11) and `0006` the supplier accounts' columns (PBE-079; `data-model.md` §4.12); `R__ota_read_access.sql` grants the three rule tables with their only reader (PBE-088; `data-model.md` §4.15).

What the OTA backend relies on, by column:

| Column | Meaning for the OTA backend |
|---|---|
| `tenants.status`, `storefront_environment`, `key`, `schema_name`, `billing_notice` | Serve only `active`; hosted storefront environment; billing banner in the OTA admin |
| `tenant_domains` (`hostname`, `kind`, `purpose`, `verification_status`) | Host → tenant for edge requests (verified rows only) |
| `api_keys` (`prefix`, `key_hash`, `kind`, `environment`, `scopes`, `allowed_origins`, `revoked_at`, `expires_at`) | Key verification |
| `supplier_connections` (`credential_source`, `amadeus_account_id`, offices, defaults) + `amadeus_accounts` + `amadeus_offices` | Amadeus credential resolution. Orders owned by an office in status `assigned` **or** `releasing` for the tenant use the Velexis account ([PADR-0012](adr/0012-amadeus-office-pool.md)). |
| `supplier_connections` (`provider`, `supply_source_id`, `sales_enabled`) + `supplier_environments` + `supply_sources` + `supply_source_ids` | Which source sells and which serves (OBE-146, from PBE-078): the supplier's global switch in the environment, the tenant's switch and status, the source's stop, and the source of a supply id, current or old. The OTA backend reads them through its platform cache and never writes them. |
| `supplier_accounts` (`host`, `partner_id`, the key and the Signature V2 pair as ciphertexts with their `encryption_key_id`, `status`, `wallet_currency`, `supply_source_id`) | Velexis's account behind a source of a supplier other than Amadeus (OBE-146, from PBE-079): the host and the credentials an adapter signs with, decrypted in memory only (OBE-159), and the wallet's currency, in which OBE-165 prices the expected debit and OBE-177 counts the daily limit. Never the floor, the warning level or a balance. |
| `supply_rules` (`id`, `version`, `hook`, `conditions`, `effect`, `priority`, `active_from`, `active_until`, filtered on `environment`, `state` and `all_tenants`) + `supply_rule_sources` + `supply_rule_tenants` | Velexis's supply rules of one environment that apply to a tenant, each with the sources of its current version (PBE-088), cached under `supply:rules:<tenantId>:<env>` and handed to the rule parser of OBE-189; nothing applies them before OBE-190 to OBE-193. Never the versions' authors, times and reasons, and never another OTA's name |
| `payment_provider_connections` (`account_mode`, `account_reference`, `publishable_key`, secrets, `status`, `statement_descriptor_suffix`) | Stripe gateway configuration per environment |
| `tenant_memberships`, `accounts` | Staff sign-in, roles, MFA flags |
| `plans.limits`, `plans.features` | Plan-gated OTA features |

### 6.3 Cache invalidation (`vx:invalidate`)

The platform publishes JSON `{ "v": 1, "type": …, …ids }` on the Redis channel `vx:invalidate` after the commit of every change to a row the OTA caches.

| `type` | Fields | Published when |
|---|---|---|
| `tenant` | `id` | Status, plan, `storefront_environment`, profile change |
| `domain` | `hostname` | Domain verified, failed, removed, primary changed; `tls_status` changed by the TLS probe (the OTA backend links a custom domain only once its certificate is issued; 2026-11-02, lead decision (2d), PBE-051) |
| `api_key` | `prefix` | Key revoked, expiry set, origins changed |
| `connection` | `tenantId` | Any change to the tenant's supplier or payment connection, its per-tenant supply switch included (PBE-082) |
| `membership` | `accountId`, `tenantId` | Role, status, removal |
| `account` | `accountId` | Account disabled, locked, MFA changed, password changed (new in this document) |
| `amadeus_account` | `id` | Shared credentials rotated or disabled; office status changed (new) |
| `plan` | `code` | Plan limits or features changed (new) |
| `supplier` | `supplierId`, `environment` | A supplier's global state in one environment changed (`supplier_environments`; PBE-081) |
| `supplier_account` | `id` (`sac_…`) | A Velexis supplier account was created or changed (`supplier_accounts`; PBE-084) |
| `supply_source` | `id` (`ssr_…`) | A source's stop was set or lifted (PBE-081's stop function, which PBE-087, PBE-107 and X-066 call too), or its current id was rotated (PBE-080) |
| `supply_rule` | `id` (`rul_…`) | A supply rule of Velexis was created, changed or switched (PBE-089); no rule value travels. The OTA backend deletes the cached rules of every tenant and environment, `supply:rules:*`, by `SCAN` (PBE-088) |

*2026-11-30 (PBE-089):* `supply_rule` is the twelfth type, the block's name (plan A27), accepted with the owner's go for wave 77; its field `id` is Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it. 2026-12-01: accepted with the owner's go for wave 78. `invalidation-coverage.int.test.ts` covers it with the change and the switch of a rule; `supply-rules.int.test.ts` proves the one event of a new rule.

The three new types extend the list of [`docs/mvp/architecture.md` §4](../../docs/mvp/architecture.md#redis-keys-shared-between-the-backends); the OTA plan adds their handlers. Lost messages are covered by the 60 s TTLs.

2026-11-28 (X-061): the last three types are the events of the supply registry (§6.2). An event carries the ids of the changed row only: the supplier's id (as `platform.suppliers.id`) and the environment, or the row's own id, never a supply id (`sup_…`). The OTA backend deletes the one key of each (§6.4), and on `connection` also the tenant's `conn:supply:` keys. No mutation publishes them yet: `test/integration/common/invalidation-coverage.int.test.ts` lists each as pending with the task that adds its first row (`supply_source` PBE-080, `supplier` PBE-081, `supplier_account` PBE-084), and fails for a listed type that has a row. The field names `supplierId` and `environment` of `supplier`, and `id` of the other two, and the patterns of `supplierId` (the CHECK of `platform.suppliers.id`) and `environment` (`test` or `live`), are Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals").

### 6.4 Redis keys shared with the OTA backend

| Key | Written by | Read by | TTL | Purpose |
|---|---|---|---|---|
| `ptk:<sha256(token)>` | Platform API | OTA API (`GETDEL`) | 60 s | One-time portal token: `{v, accountId, tenantId, membershipId, role, mfa, issuedAt, requestId}` ([PADR-0007](adr/0007-portal-to-ota-admin-sso-token.md)) |
| `staffdeny:acct:<accountId>` | Platform API | OTA API (staff guard and refresh) | 30 days | Epoch ms cut-off: staff families created before it are revoked. Written on sign out everywhere, password change or reset, MFA reset, account disable (new; refines `staffdeny:<familyId>`), and since PBE-091 the revoke of the reconciliation role (`adminRevokeReconciliationRole`), before its transaction. |
| `apikey:used:<keyId>` | OTA API | Platform worker (`GETDEL`) | 1 day | `{at, ip}` of the last use, flushed every 5 minutes |
| `conn:supply:<tenantId>:<env>` | OTA backend (cache fill) | OTA backend | 60 s | A tenant's supply rows of one environment; deleted on `connection` (X-061) |
| `supplier:<supplierId>:<env>` | OTA backend (cache fill) | OTA backend | 60 s | A supplier's global state in one environment; deleted on `supplier` (X-061) |
| `supply:src:<sourceId>` | OTA backend (cache fill) | OTA backend | 60 s | A supply source with its current id and its stop; deleted on `supply_source` (X-061) |
| `supplier:acct:<id>` | OTA backend (cache fill, ciphertext stays encrypted) | OTA backend | 60 s | A Velexis supplier account, the columns of §6.2; deleted on `supplier_account` (X-061) |
| `supply:id:<supplyId>` | OTA backend (cache fill) | OTA backend | 60 s | The source of a supply id, current or old; never invalidated, because an id belongs to one source for ever (X-061) |
| `supply:rules:<tenantId>:<env>` | OTA backend (cache fill) | OTA backend | 60 s | Velexis's supply rules of one environment that apply to a tenant, each with the sources of its current version (PBE-088); deleted for every tenant on `supply_rule` |

The last six rows are caches of the platform's rows in the OTA backend; the platform never writes them, and its events of §6.3 delete all of them but `supply:id:`. OBE-146 adds their readers. Their key texts are Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals"). 2026-12-01 (PBE-088): `supply:rules:` with 60 s is the block's step 3, accepted with the owner's go for wave 78; the key's full text and the `supply_rule` event's deletion of every tenant's keys by `SCAN` (`supply:rules:*`) are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the owner's go for wave 79.

Platform-only keys: `vx:idem:*` (idempotency, 24 h), `vx:stripe:sub:<sub_…>:lock` (the lock of one Stripe subscription's sync, held by the billing event that re-fetches and writes it, 15 s renewed every 5 s while it runs, FIX-W30-PLATFORM, [PADR-0002](adr/0002-stripe-billing-integration.md) item 5), `mfach:<sha256>` (MFA challenge, 5 min), `mfach:<sha256>:attempts` (codes tried against a challenge, 5 min), `mfasetup:<accountId>` (pending TOTP secret, encrypted, 10 min), `mfastep:<accountId>` (last TOTP time step the account used, so each code works once, 90 s), `stripe:oauth:<sha256(state)>` (Connect OAuth state, 10 min), `tlsask:<host>` (positive `ask` answer only, 60 s; negative answers stay in a bounded in-process cache, [PADR-0004](adr/0004-custom-domain-verification.md) item 6), `rl:*` (throttler). All have a TTL, as `noeviction` requires.

## 7. External services

| Service | Used for | Rules |
|---|---|---|
| Stripe (Velexis account) | Billing (customers, Checkout, Customer Portal, subscriptions, invoices), Connect OAuth and account retrieval, balance transactions for settlements, verification of OTA API keys | Node SDK with `apiVersion` pinned in code; an idempotency key on every POST (`<purpose>:<row id>`); 10 s timeout; webhooks verified on the raw body and stored in `stripe_events` before processing |
| Amadeus | OAuth token request only, to verify the Velexis shared credentials and OTA-owned credentials | `POST {baseUrl}/v1/security/oauth2/token` with `client_credentials`; the token is discarded; 10 s timeout. Flight APIs are called by the OTA backend only. |
| PKFare | WalletBalance only: the balance of Velexis's main PKFare wallet (`PkfareBalanceGateway`, PBE-083), for the verification of a Velexis PKFare account (PBE-084) and the wallet watch (PBE-087), which are to call it | `POST {baseUrl}/json/walletBalance` with the body `{"authentication":{"partnerId":…,"sign":…}}`; the sign (the MD5 of the partner id and the partner key, PKF-004) is worth as much as the key: built at send time, never logged, stored or returned; 10 s timeout for connection and body; redirects never followed; at most 64 KiB of the answer read. Outcomes `balance` (the available balance as a decimal text of at most 2 decimals, and its currency), `rejected` (a redirect, a 4xx other than 408 and 429, B002, B003, B207, an answer it cannot read) and `unavailable` (5xx, 408, 429, a timeout, a network error, another code), with PKFare's code kept on a refusal by code. Tested on the WalletBalance answer written from PKFare's page (X-076) by the owner's word of 2026-12-30, which the owner rechecks before production; in a deployed environment PKFare's sandbox answers B207 (PKF-059), so the pilot's PKFare bookings paid from the wallet wait (the owner's answer of 2027-01-01, "Run the rest, wallet waits (Recommended)"). Every other PKFare API is called by the OTA backend only. |
| DNS | Custom domain verification | `node:dns` `Resolver` with `DNS_RESOLVERS` (public resolvers, not the VM's cache) |
| SMTP | Platform e-mails | Nodemailer; Mailpit in development ([ADR-0017](../../docs/mvp/adr/0017-email-documents-storage.md)) |
| Caddy | TLS `ask` | `GET 127.0.0.1:3100/internal/tls/ask?domain=` |

## 8. Security notes specific to the platform

- **Redaction list additions** (in `@velexis/logger`, with tests): `secretKey`, `webhookSecret`, `iban`, `accountNumber`, `bic`, `routingNumber` (and their snake_case spellings; `bic` and `routingNumber` since FIX-W35-PLATFORM, lead decision (2h) of 2026-10-30), `recoveryCode`, `recoveryCodes`, `totpSecret`, `otpauthUrl`, `mfaChallengeToken`, `invitationToken`, `secretData` (the secret variables of a platform e-mail, PBE-011) and the links with tokens it holds (`verifyUrl`, `resetUrl`, `acceptUrl`; every secret variable of a template is on the list), and `code` and `state` anywhere under an MFA or OAuth body. `clientSecret`, `token`, `password` and `portalToken` are already on the list.
- **Sensitive actions** need a recent MFA step-up (§3 item 7): entering Amadeus or Stripe credentials, Connect OAuth start, live secret keys, payout account, go-live, granting owner, disabling MFA.
- **Platform admin** host is separate, MFA mandatory, optionally IP-restricted in Caddy; every admin call is audited ([PADR-0006](adr/0006-platform-admin-access-and-audit.md)).
- **Portal CSP** adds `form-action 'self' https://admin.ota.example.com` for the SSO hand-off, and `https://checkout.stripe.com`, `https://billing.stripe.com`, `https://connect.stripe.com` as navigation targets (redirects, not frames).
- **Tenant probing**: tenant-scoped endpoints answer `404` to non-members.

## 9. Failure behaviour

| Failure | Platform behaviour |
|---|---|
| OTA worker down | Provisioning jobs stay `running` at the same attempt, and the portal keeps showing progress. Their message (`tenant.provision`, or the `migrate`, `suspend` or `resume` one) waits in `ota-tenant-ops`, so the reconciler (every 5 min) finds it still pending when the lease ends (`locked_until`, 15 min after the dispatch) and extends the lease by another 15 min instead of re-dispatching; when that extended lease ends too, the job has stayed `running` across two leases: ops get one `ops.alert` e-mail (stuck) per attempt, and the lease keeps being extended. Starting the OTA worker continues the job from its waiting message. Only an attempt whose message is gone, or ended without an answer, is retried (a lost attempt, with the backoff) or, after the last attempt, failed (`reconciler.scheduler.ts`). Note (2026-11-21, KI-016, approved by the owner; FIX-W68-PLATFORM): this row said the reconciler re-dispatches after `locked_until`, which it does only for a lost attempt. |
| Redis down | API answers `503` on endpoints that need Redis (sign-in challenges, console tokens, idempotent creates). Webhooks are still stored in `stripe_events` and answered `200`; the `stripe_events.sweep` scheduler enqueues them when Redis is back. Portal tokens and MFA challenges are lost (users retry). Provisioning resumes through the reconciler. |
| Stripe down | Create OTA still commits (M5) and offers "continue to payment" later; webhooks are delayed by Stripe; settlement generation retries. |
| SMTP down | `email_outbox` rows stay `pending` and retry; no request fails. |
| Platform API down | Portal and admin down; Caddy's `ask` fails, so **no new certificates**; OTA traffic is unaffected. |
