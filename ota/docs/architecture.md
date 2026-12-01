# OTA backend architecture

This document describes how `ota/backend` is built: its processes, its NestJS modules and their responsibilities, the request pipeline that resolves the caller and the tenant, how data is accessed per tenant, how Amadeus and Stripe are integrated, the workers, queues and schedulers, the Redis keys, the rate limits and the failure behaviour. Booking orchestration, with its sequence diagrams, the `SUPPLIER_TIMEOUT` recovery and idempotency, is in [`architecture-booking.md`](architecture-booking.md). Everything here follows the cross-cutting [architecture](../../docs/mvp/architecture.md), [conventions](../../docs/mvp/conventions.md) and [ADRs](../../docs/mvp/adr/README.md).

Related: [`scope.md`](scope.md), [`data-model.md`](data-model.md), [`api-changes.md`](api-changes.md), [`../backend/README.md`](../backend/README.md) (folder tree, variables, commands), [OTA ADRs](adr/README.md), [db README](../../docs/velexis-sdk/db/README.md).

## 1. Processes

| Process | Entry | Port (127.0.0.1) | systemd unit | Does |
|---|---|---|---|---|
| API | `dist/main.js` | 4000 | `velexis-ota-api.service` | The OTA booking API, Stripe webhook receivers, health, signed file and asset downloads |
| Worker | `dist/worker.js` | 4001 (health only) | `velexis-ota-worker.service` | BullMQ processors and schedulers: provisioning, tenant migrations, Stripe events, ticketing, sync, reconciliation, notifications, documents, purges, queue polling |
| CLI | `dist/cli.js` | none | none | Development seeding of a demo tenant, one-off repairs (refused in production unless named safe) |

Only the worker reads `DATABASE_PROVISIONER_URL` (role `velexis_provisioner`, tenant schemas only); the API unit cannot read that file, and no app process holds `DATABASE_MIGRATOR_URL`, which is for deploys and `pnpm db:migrate` ([ADR-0004](../../docs/mvp/adr/0004-postgresql-schema-per-tenant.md), `deploy/env/ota-worker.env.example`). Both processes use `velexis_ota_app` for everything else.

## 2. Modules

### 2.1 Module list

The contexts follow [`conventions.md` §2](../../docs/mvp/conventions.md#2-nestjs-backends), with one addition, `pricing`, so the markup and fee engine has one home shared by shopping, checkout and the console.

| Module | Responsibility | Main tenant tables | External | Process | Milestone |
|---|---|---|---|---|---|
| `common` | Guards, interceptors (OpenAPI validation, idempotency), error filter, cookie writer, Redis client, queue producers, `Clock`, id generator | `idempotency_keys` | — | both | M2 |
| `tenancy` | Resolve caller and tenant (edge, keys, service key), read-only platform repository, Redis caches, `vx:invalidate` subscriber, tenant context, `tenantTx` wrapper ([OADR-0009](adr/0009-caller-and-tenant-resolution.md)) | — | PostgreSQL `platform` (read) | both | M2 |
| `identity` | Customer sign-up, verification, sign-in, sessions (cookie and bearer), password reset; staff sign-in by portal token, staff sessions in Redis ([OADR-0006](adr/0006-storefront-cookie-sessions-and-csrf.md), [OADR-0011](adr/0011-console-access-staff-sessions-and-environments.md)) | `customers`, `customer_identities`, `customer_sessions`, `customer_password_resets`, `customer_consents` | Redis `ptk:*` | API | M3, M4 |
| `account` | Customer profile, deletion; the erasure of deleted customers within 30 days (`customers.erase`, hourly, run by the worker through `jobs`, OBE-087, FIX-W43-OTA) | `customers`, `customer_sessions`; the erasure also `customer_*`, `saved_travelers`, `saved_traveler_documents`, the `customer_id` of `checkouts`, `bookings`, `payments`, the travellers, contacts and special requests (`checkout_remarks`) of checkouts that never became bookings and those checkouts' IP address and metadata, the account e-mails in `notifications` and a `customer.erased` row in `booking_events` | — | API; erasure: worker | M3, M6 |
| `storefront` | `storefront.get` (settings + platform data), content pages, public assets | `storefront_settings`, `storefront_pages`, `storefront_assets` | storage | API | M2, M4 |
| `reference` | Locations, airports, airlines, countries, currencies | `reference.*` (read) | — | API | M2 |
| `amadeus` (`supply/adapters/amadeus/` since OBE-111) | The only Amadeus caller: connection resolver, OAuth tokens, rate limits, timeouts, retries, error mapping, redaction ([OADR-0001](adr/0001-amadeus-client-design.md)); each call writes its `supplier_requests` row through the common call log of `supply` | `supplier_requests` (through `supply`'s call log) | Amadeus | both | M2 |
| `supply` | The ingestion engine, which becomes the only door between the booking flow and the suppliers ([OADR-0019](adr/0019-supplier-ingestion-engine-and-adapters.md)). So far: `supply/interface/`, the adapter interface, the capability declaration, the outcome set of every action and the neutral offer types, types and constants with no provider and no supplier's name (OBE-110); the common call log `supply/supplier-requests.repository.ts`, which writes one `supplier_requests` row per supplier call and takes the supplier from the record's required `provider` (OBE-111); and `supply/adapters/amadeus/`, the Amadeus client of the row above, moved there with only its import paths changed (OBE-111). Since OBE-112: `supply/registry/`, the supply registry (the sources that are on for a tenant and an environment, today the tenant's Amadeus connection when its row is `active`, read through `PlatformCache` with the connection resolver's own read; the adapter registered for a supplier, an unknown supplier being a typed failure; the capability declaration of a source's adapter), the Amadeus adapter's declaration (`supply/adapters/amadeus/amadeus.adapter.ts`), and `SupplyModule`, which provides the registry and which no business module imports yet (2026-11-30: none imports it directly; `SupplyEngineModule` imports it, and `SupplyEngineWorkerModule` its worker twin `SupplyWorkerModule`, below). Since OBE-114: `supply/engine/`, the engine core (the action table of plan §4.1, the three hooks with the checks of §4.3, routing by the row's source with `unknown-source-refused`, and one pipeline for every action; a failing hook fails Search, Price and Create order closed, lets the six other actions go on, and writes one error log event `supply.hook_failed` without payload, which reaches Velexis staff through the log review and never `StaffAlerts`), provided by `SupplyEngineModule` with no handler bound, which no module imports yet. 2026-11-30: since the merges of wave 75, `ShoppingModule` imports `SupplyEngineModule` for Search (OBE-115) and Price (OBE-120), `BookingsModule` imports it for Read order (OBE-134), and `BookingsWorkerModule` imports its worker twin `SupplyEngineWorkerModule`, which builds on `SupplyWorkerModule`, the worker twin of `SupplyModule` (OBE-134); so the registry and the engine are loaded in both processes, still with no handler bound. The twins are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave"). 2026-11-30 (OBE-146): the registry takes its sources from `supply/registry/supply-source-resolver.ts`, which reads the platform's supply registry through `PlatformCache` (the readers of the keys below): a source sells only when the supplier is on in the environment, the tenant's row is on and `active` and the source has no stop, and it carries its current supply id; an existing offer or booking keeps its source whatever the switches and the stop, while `disabled` serves nothing. Both rules are one function of `tenancy/platform-read.types.ts` (`supplyRefusal`), which the Amadeus connection resolver applies on the adapter's call path too: a call of the office roles `shopping` and `create` needs a source that sells, the others one that serves, and a refused call answers `424 SUPPLIER_NOT_CONFIGURED`. `supply/registry/supply-host-guard.ts` holds the order of a source's hosts (override, account's host, official host; one official-host constant per supplier, `PKFARE_OFFICIAL_BASE_URLS` empty so far) with its two refusals: a `test` source never on a production supplier host, and with `APP_ENV=production` only the official host. Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it: the rule's place in `tenancy/`, the reasons and the guard's names. 2026-11-30 (OBE-138, its merge): `supply/tools/amadeus-tool-calls.ts`, the Amadeus tools class (`AmadeusToolCalls`), is the one door from the console's Amadeus-only tools (the raw reads, the PNR lookup and import, the queues and the queue poller) to the Amadeus client, with the own-account guard of their gate; `SupplyModule` and `SupplyWorkerModule` provide and export it beside the registry, so business modules now import them: the global `ConsoleModule` imports `SupplyModule` and re-exports it, and `JobsModule` imports `SupplyWorkerModule`. The class, its names and this wiring are Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it. 2026-11-30 (wave-76 records): so "which no business module imports yet" above no longer holds. Nest re-exports an imported module, not one of its providers, so the global `ConsoleModule` re-exports the whole of `SupplyModule`: `SupplyRegistry` is injectable in the whole API graph, though nothing outside the engine injects it. `supply/registry/supply-source-resolver.ts` stays a provider of both modules, unexported. And since OBE-121 the upsell of `ShoppingModule` goes through the engine too, so no shopping provider calls the Amadeus client. Since OBE-189: `supply/rules/`, the supply rule model (a rule is data: a hook, conditions, exactly one effect of plan §4.3's fixed list, a priority, an active window and a version; no stored code), its parser, which refuses an unknown field, a second effect, an effect that does not fit its hook and a value outside its bounds, and its matcher; pure, with no provider, bound to nothing yet, and reusing the markup scope parser and matcher of `pricing/rule-matcher.ts`. The adapters' calls follow | `supplier_requests` | — | both | M7 |
| `pricing` | Markup and fee engine, card fees, selling prices ([OADR-0005](adr/0005-markup-and-fee-engine.md)) | `markup_rules`, `fee_rules` | — | both | M2 |
| `shopping` | Search, results, offers, upsell, pricing, ancillaries, fare rules, offer expiry ([OADR-0002](adr/0002-offer-and-priced-offer-caching.md)); availability search is deferred (`501`) | `flight_searches`, `flight_offers`, `offer_upsells`, `priced_offers` | via `amadeus` | API | M2 |
| `checkout` | Checkout aggregate: travellers (documents encrypted), contacts, ancillaries, remarks, totals, expiry | `checkouts`, `checkout_*` | — | both | M3 |
| `payments` | `PaymentGateway` with `StripeGateway` (three account modes) and `AirlineCardGateway`, payment and refund rows, Stripe webhooks, captures and voids ([OADR-0010](adr/0010-stripe-gateway-and-payment-webhooks.md), [OADR-0004](adr/0004-airline-card-data-handling.md)) | `payments`, `payment_events`, `refunds` | Stripe | both | M3, M5 |
| `bookings` | Booking orchestration (create order, capture, issue, sync, reconcile, cancel), customer bookings, guest lookup and tokens ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md), [OADR-0008](adr/0008-ticketing-policy.md)) | `bookings`, `booking_*` | via `amadeus`, `payments` | both | M3 |
| `documents` | Itinerary and e-ticket receipt PDFs (pdfmake), signed download URLs ([OADR-0013](adr/0013-notifications-and-booking-documents.md)) | `booking_documents` | storage | both | M3 |
| `notifications` | Outbox, templates (rows or code defaults), rendering, SMTP | `notifications`, `notification_templates` | SMTP | both | M3 |
| `console` | Console controllers: bookings, PNR import, queues, customers, supplier log, read-only raw Amadeus, payments; `staff_actions` writer and the audit interceptor (one row per state-changing or refused console call and per successful read of one person's personal data or a supplier record that its handler opts in with `@AuditedRead`; no row for other reads or a `429`, [OADR-0011](adr/0011-console-access-staff-sessions-and-environments.md) point 8; OBE-060, FIX-W25-AUDIT). 2026-11-30 (wave-76 records): since OBE-138 the Amadeus-only tools (the raw reads, the PNR lookup and import, the queues) reach the client through `supply/tools/amadeus-tool-calls.ts`, which `SupplyModule` provides and this module imports and re-exports; the booking actions keep `amadeus` until OBE-137 and the review closure until OBE-135 (X-060's list) | `staff_actions`, `queue_snapshots` + the above | via `amadeus`, `payments` | API | M4 |
| `settings` | Markup and fee rules, storefront settings, pages, asset uploads, templates ([OADR-0012](adr/0012-storefront-settings-assets-and-pages.md)) | `markup_rules`, `fee_rules`, `storefront_settings`, `storefront_pages`, `storefront_assets`, `notification_templates` | storage | API | M4 |
| `provisioning` | `ota-tenant-ops` consumer: provision, migrate, suspend, resume; seeds; `platform-tenant-events` producer ([OADR-0007](adr/0007-tenant-migration-runner-and-provisioning-worker.md)) | whole schema (DDL as provisioner) | — | worker | M1 |
| `jobs` | Schedulers and per-tenant fan-out, retention purges, queue poller, the customer erasure's handler ([OADR-0014](adr/0014-per-tenant-workers-and-schedulers.md)). 2026-11-30 (wave-76 records): since OBE-138 the queue poller reads Amadeus through the worker's Amadeus tools class (`SupplyWorkerModule`, which this module imports) | many | — | worker | M2–M4, M6 |
| `health` | `/health/live`, `/health/ready`; the worker's readiness also reports its queues (OBE-025) and, from OBE-175, the age of the oldest open case (`oldestOpenCaseSeconds`, read from `opencases:oldest`, §7) | — | PostgreSQL, Redis | both | M0 |

### 2.2 Dependencies between modules

```mermaid
flowchart TB
  subgraph http["HTTP edge"]
    common["common<br/>guards, validation, idempotency"]
    tenancy["tenancy<br/>caller + tenant"]
  end
  identity --> tenancy
  storefront --> tenancy
  storefront --> payments
  shopping --> amadeus
  shopping --> pricing
  checkout --> shopping
  checkout --> pricing
  payments --> checkout
  payments --> shopping
  payments --> pricing
  payments --> amadeus
  bookings --> checkout
  bookings --> payments
  bookings --> amadeus
  bookings --> notifications
  bookings --> documents
  console --> bookings
  console --> payments
  console --> amadeus
  settings --> pricing
  settings --> storefront
  jobs --> bookings
  jobs --> checkout
  jobs --> shopping
  jobs --> notifications
  jobs --> console
  jobs --> account
  provisioning --> tenancy
  amadeus --> tenancy
  payments --> tenancy
  supply --> amadeus
  supply --> pricing
  supply --> tenancy
  shopping --> supply
  bookings --> supply
  payments --> supply
```

Rules: controllers call one service method; services own transactions; only `amadeus`, `payments` (gateways), `notifications` (mailer) and `documents` (storage) talk to the outside ([`conventions.md` §2](../../docs/mvp/conventions.md#rules)). Arrows never point from `amadeus` or `payments` back to business modules, nor from `storefront` to `settings`: the settings context edits what the storefront reads, and the storefront's public reads (`getPublicAsset`, the content pages) have services of their own in `src/storefront` (lead decision (2a) of 2026-10-30, FIX-W34-OTA; a source scan, `src/storefront/module-direction.test.ts`, guards it). `src/supply/interface/` (OBE-110) is types and constants only and imports no module's code, so the graph has no `supply` arrow yet: the engine (OBE-114) and the registry (OBE-112) bring them. Its test double, the fake adapter, lives in `test/supply/`, outside the build. *2026-11-28 (OBE-111):* the node `amadeus` of the graph is the folder `src/supply/adapters/amadeus/`. Its arrows do not change: business modules still import the client, at its new path, until phases D and E of the [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) move them onto the engine, and the rule on `fetch` and the HTTP clients now allows them in `src/supply/adapters/amadeus/` only. The call log that `amadeus` writes through, `src/supply/supplier-requests.repository.ts`, imports only the types of the Amadeus adapter's error mapper and limits. *2026-11-28 (OBE-112):* the registry brings the node `supply` and its first two arrows: `supply --> amadeus` (the registry reads the tenant's Amadeus connection with the connection resolver's own read and registers the Amadeus adapter's declaration) and `supply --> tenancy` (the read goes through `PlatformCache`). No arrow points to `supply` yet: no business module imports `SupplyModule` until the engine (OBE-114) and phases D and E move them onto it. Of the backend's own code, the adapter's file imports only `src/supply/interface/`, and no file of `src/supply/adapters/` imports a business module (X-060 step 2; `amadeus.adapter.test.ts`). *2026-11-29 (OBE-118, X-060):* three arrows now point to `supply`: `shopping`, `bookings` and `payments` read stored offers through the pure look-up of `src/supply/readers/` (plain functions, not `SupplyModule`), which hands them the Amadeus adapter's offer reader. Since X-060 the rule on `fetch` and the HTTP clients allows them anywhere under `src/supply/adapters/`, in every adapter's folder, and business code imports an adapter only in the files of the shrinking list `ADAPTER_IMPORT_LIST` (`eslint.config.mjs`: 26 files of `shopping`, `checkout`, `payments`, `bookings`, `console`, `identity`, `jobs` and `cli.ts` at X-060's merge, each with the tasks that remove it). *2026-11-29 (OBE-189):* the arrow `supply --> pricing`: the supply rules (`src/supply/rules/`) reuse the pure scope parser and matcher of `src/pricing/rule-matcher.ts` (its "any of" lists, the validity window and the evaluation order) and the decimals of `pricing.types.ts`. `pricing` imports nothing of `supply`, so the arrow makes no cycle.

## 3. Request pipeline

Every request passes the same chain. The order matters: tenant and caller are known before validation errors are rendered, and idempotency wraps only the controller.

| Step | Component | Does |
|---|---|---|
| 1 | Request context (`nestjs-cls`) | Reads or creates `X-Request-Id`, starts the per-request context |
| 2 | Body parsing | Raw body on `/webhooks/*`; JSON limit 256 KB elsewhere (10 KB on the airline-card route); multipart only on asset upload |
| 3 | `helmet`, CORS (`Vary: Origin`, preflights), `cookie-parser`, `trust proxy loopback` | Security headers; every answer but the edge's varies by `Origin`, whatever answers it (FIX-W49-OTA, lead decision (17e) of 2026-11-11), and a browser's CORS preflight (`OPTIONS` with `Origin` and `Access-Control-Request-Method`, any path, not through the edge) answers `204` here (`common/http/cors.ts`, OBE-097); cookies, client IP from Caddy |
| 4 | `CallerGuard` (tenancy) | Classifies the caller (table below), verifies the credential in constant time; opens the answer to the request's `Origin` (CORS headers) for a publishable key that lists it (OBE-097), and the `403 ORIGIN_NOT_ALLOWED` of a publishable key that does not list it to that `Origin` when it is a serialized origin (KI-034, lead decision (39u) of 2026-11-23, FIX-W70-API: `allowCorsRefusal`); every other refusal of the credential stays closed |
| 5 | `TenantGuard` (tenancy) | Loads the tenant from Redis or the platform tables; only `active` is served (`403 TENANT_SUSPENDED`), except the worker paths of [PADR-0014](../../platform/docs/adr/0014-tenant-suspension-and-resume.md) |
| 6 | OpenAPI validation interceptor | Ajv on path, query, headers, body; `400 VALIDATION_FAILED` with field paths, never values |
| 7 | `ScopeGuard` | Compares the caller with the operation's `x-scope` and the MVP extensions (`x-edge-only`, console permissions) |
| 8 | Session guards | Customer (cookie or bearer; the token's customer must still be allowed to hold a session, neither deleted nor disabled: `t:<tenantId>:<env>:cust:<customerId>` of §7, else the database, `401 UNAUTHENTICATED` on every customer-scope operation, FIX-W29-SECURITY; account.delete's idempotent replay still answers the stored deletion), staff (bearer + Redis family + the four deny keys `staffdeny:<familyId>`, `staffdeny:acct:*`, `staffdeny:tenant:*`, `staffdeny:member:*` of [OADR-0011](adr/0011-console-access-staff-sessions-and-environments.md) point 3; a verified token whose membership is inactive is `403 STAFF_MEMBERSHIP_INACTIVE` with a denied `staff_actions` row of the token's staff member), booking token (cookie or header); `tid` must equal the tenant |
| 9 | `CsrfGuard` | Edge callers on `POST`, `PUT`, `PATCH`, `DELETE`: `X-CSRF-Token` equals `__Host-vx_csrf`, and `Origin` matches the verified host |
| 10 | Throttler, then `PermissionGuard` | Redis-backed limits of §8. Then, in console scope (OBE-060): the OTA admin's `live` needs a live tenant and a viewer never acts in `live` (`403 ENVIRONMENT_NOT_ALLOWED`), a key-only call on a `console` operation needs `console:automation` (`403 SCOPE_NOT_ALLOWED`), and the staff member's role ([`scope.md`](scope.md) §1.3, `roles.ts`) or the key's scopes must hold the operation's `x-permission` (`403 FORBIDDEN`, `details.requiredPermission`); each refusal writes a `staff_actions` row with `outcome = denied`, whose target is a path value only when it passes that parameter's schema (the guards run before validation). A `429 RATE_LIMITED` writes no row: the throttler logs `rate_limit.exceeded` with the staff member or key, the operation and the limit ([OADR-0011](adr/0011-console-access-staff-sessions-and-environments.md) point 8) |
| 11 | Idempotency interceptor | Store and replay of state-changing calls ([`architecture-booking.md`](architecture-booking.md) §4) |
| 12 | Controller → service | Use case in `tenantTx`; external calls between transactions |
| 13 | Error filter | One envelope; unknown errors become `500 INTERNAL_ERROR`; supplier details only in console scope |

### 3.1 Callers

| Caller | Recognised by | Tenant from | Environment from | Scope |
|---|---|---|---|---|
| Storefront edge | `X-Velexis-Edge` equals `VELEXIS_EDGE_SECRET` | `X-Velexis-Host` → verified `tenant_domains` row (purpose `storefront`) or `<key>.ota.example.com` | `tenants.storefront_environment` | customer |
| OTA admin server | `X-Api-Key` equals `OTA_ADMIN_SERVICE_KEY` on a direct loopback connection: socket peer on loopback and no `X-Forwarded-For` / `X-Forwarded-Host` (so never through Caddy) | Staff token `tid` (redeemed portal token on sign-in; the refresh token's family on refresh and on a sign-out without an access token) | `X-Velexis-Environment` (live needs a live tenant and a live-capable role) | console |
| Platform admin server (support, OBE-196) | `X-Api-Key` equals `PLATFORM_ADMIN_SERVICE_KEY` (a different value from the OTA admin's; the API refuses to start otherwise) on a direct loopback connection, as the OTA admin server; through Caddy the key is unknown (`401`, logged as `caller.support_key_not_direct` without the value). The role holder's `X-Velexis-End-User-IP` (required) and `X-Velexis-End-User-Agent` are the request's end user | The path's `tenantId` (active only); the support token or the handoff must name it | `X-Velexis-Environment` (required) | support: the operations of the tag `Support` only (`x-scope: support`, paths under `/internal/support/v1/`); the caller guard refuses it every other route, the 501 ones included (`403 SCOPE_NOT_ALLOWED`, `support_only`), and the scope guard every other caller the tag (`support_operation`); [OADR-0009](adr/0009-caller-and-tenant-resolution.md) rule 1.2b. The path, the scope value `support` and the refusal to start are Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change it. 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals"). |
| Publishable key | `X-Api-Key` `pk_…` (prefix → Redis → HMAC compare) | The key's tenant | The key | customer, origin allow-list |
| Secret key | `X-Api-Key` `sk_…` | The key's tenant | The key | customer, or console per key scopes |
| Stripe | Path `/webhooks/stripe/…` + signature | Event metadata or connection | Path or event | webhook only |
| Public download | Path `/v1/files/…` (signature) or `/v1/assets/{tenantKey}/…` | Signed key or tenant key | — | none |

The edge secret and the service key are checked **before** any platform lookup, so an attacker cannot use them to probe keys. A request with both an edge header and an API key is refused (`400 INVALID_REQUEST`). Caddy proxies `api.ota.example.com` and the storefront `/api/*` to `127.0.0.1:4000`, so the loopback address alone proves nothing; the absent `X-Forwarded-For` (which Caddy always sets) is what marks a direct call, as in the platform's `InternalOnlyGuard` ([OADR-0009](adr/0009-caller-and-tenant-resolution.md) rule 1.2). The service caller must also send `X-Velexis-End-User-IP` (`400 VALIDATION_FAILED` without a valid address) and `X-Velexis-End-User-Agent` (the staff member's, forwarded by the OTA admin), which become the request-context IP and user agent of the rate limits, the staff sessions and `staff_actions`. The service key arriving any other way is logged as a security event without its value and answered as an unknown key; the service caller is refused anything but console operations (`403 SCOPE_NOT_ALLOWED`), and every console operation but the four staff-session ones without a staff token (`401 UNAUTHENTICATED`). Its sign-in reads the portal token's tenant with `GET` and takes the token with `GETDEL` in the handler, after the rate limit; a credential that names no tenant is answered as an unknown one (OBE-060).

### 3.2 Tokens

| Token | Format | Lifetime | Stored |
|---|---|---|---|
| Customer access | EdDSA JWT, `typ: customer`, `sub: cus_…`, `tid`, `sid` | 15 min | Cookie `__Host-vx_at` (edge) or bearer |
| Customer refresh | 256-bit opaque, rotating | 12 h family, 30 days with `rememberMe` | `customer_sessions` (hash); cookie `__Host-vx_rt` (edge) |
| Staff access | EdDSA JWT, `typ: staff`, `sub: stf_…`, `tid`, `roles`, `sid` | 15 min | OTA admin server cookies |
| Staff refresh | 256-bit opaque, rotating | 12 h family | Redis `staffsess:<familyId>` |
| Guest booking token | 256-bit opaque | As the contract (24 h after lookup; trip end after booking) | `booking_access_tokens` (hash); cookie `__Host-vx_bt` (edge) |

The OTA backend signs with its own Ed25519 key (`JWT_PRIVATE_KEY_FILE`) and `kid` headers ([ADR-0008](../../docs/mvp/adr/0008-identity-accounts-customers-sessions.md)). During a rotation of that key it also verifies, for one token lifetime, the customer and staff tokens whose `kid` is that of the previous key, whose public half the optional `JWT_PREVIOUS_PUBLIC_KEY_FILE` names; it signs with the current key only ([ADR-0010](../../docs/mvp/adr/0010-secrets-envelope-encryption.md) "Rotation"; FIX-W48-OTA, lead decision (15f) of 2026-11-11; [`runbooks/jwt-key-rotation.md`](runbooks/jwt-key-rotation.md)).

## 4. Data access

- **Tenant data** only through `tenantTx(fn)` from `@velexis/db`: one transaction that first runs `SELECT set_config('search_path', '<schema>, reference', true)` and `set_config('statement_timeout', '15s', true)`. The schema name comes from the cached tenant row and is checked against `^tenant_[a-z][a-z0-9_]{1,39}$` ([ADR-0004](../../docs/mvp/adr/0004-postgresql-schema-per-tenant.md), [db README §5](../../docs/velexis-sdk/db/README.md)).
- **One transaction per use-case step.** A request that only touches the database runs in one transaction. A request that calls Amadeus or Stripe commits before the call and opens a new transaction after it; no transaction stays open across an external call, including order creation ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md)).
- **Platform data** through `platformDb` with schema-qualified `SELECT`s, in short separate transactions, cached in Redis for 60 s. The OTA role cannot write platform tables.
- **Aggregates** use `version` for optimistic locking; `If-Match` maps to it (`412 PRECONDITION_FAILED`).
- **Encryption.** Traveller documents, discount eligibility, idempotent replay bodies and notification secrets use the envelope of [ADR-0010](../../docs/mvp/adr/0010-secrets-envelope-encryption.md) with associated data `"tenant_<key>.<table>.<column>:<row id>"`. Amadeus and Stripe secrets from platform rows are decrypted only inside `amadeus` and `payments`.
- **Redaction.** Every persisted payload copy passes the shared redactor of `@velexis/logger` (db README §8): `supplier_requests`, `order_snapshot`, `booking_events.data`, `staff_actions`, `idempotency_keys.response_body`, `payment_events.payload`, `notifications.payload`, `priced_offers.amadeus_request`. Besides the fields db README §8 lists, it cuts the numbers of an Amadeus order's forms of identification (`formOfIdentifications[].number`: passport, identity card and driving licence numbers) to their last 4 characters like `documents[].number`, so every stored copy of an order (the record step, the ticketing job, the customer and console refreshes, console.bookings.retrieve and patch) keeps no full number (FIX-W26-SECURITY; the log redaction paths censor them at the depths of `documents[*].number`).

## 5. External integrations

| System | Module | Summary | Details |
|---|---|---|---|
| Amadeus Enterprise | `amadeus` | 12 operations over `fetch`; credentials per connection (Velexis shared account office or OTA-owned); encrypted token cache; token buckets per credential set and per tenant; per-operation timeouts; retries only for reads and token requests | [OADR-0001](adr/0001-amadeus-client-design.md), [`flows/amadeus-connection-and-tokens.md`](flows/amadeus-connection-and-tokens.md) |
| Stripe | `payments` | PaymentIntents with manual capture; account modes `velexis` (M3), `connect_standard`, `api_keys` (M5); webhooks verified on the raw body, stored as `payment_events`, processed in `ota-stripe-events` | [OADR-0010](adr/0010-stripe-gateway-and-payment-webhooks.md), [ADR-0011](../../docs/mvp/adr/0011-payments-stripe-and-airline-card.md) |
| SMTP | `notifications` | Nodemailer from the worker only; Mailpit in development | [ADR-0017](../../docs/mvp/adr/0017-email-documents-storage.md) |
| Storage | `documents`, `settings`, `storefront` (reads the assets) | `StorageAdapter` (local disk), keys `tenant_<key>/…`, HMAC-signed URLs for documents, immutable public URLs for storefront assets | [OADR-0012](adr/0012-storefront-settings-assets-and-pages.md), [OADR-0013](adr/0013-notifications-and-booking-documents.md) |
| Platform backend | `tenancy`, `provisioning`, `identity` | No HTTP. Read-only tables, `vx:invalidate`, `ota-tenant-ops` / `platform-tenant-events`, `ptk:*`, `staffdeny:acct:*`, `apikey:used:*` | [platform architecture §6](../../platform/docs/architecture.md#6-integration-with-the-ota-backend) |

### 5.1 The payment gateway

```ts
interface PaymentGateway {
  createSession(ctx, payment, checkout): Promise<GatewaySession>;   // Stripe: PaymentIntent (manual capture)
  refresh(ctx, payment): Promise<GatewayState>;                       // re-read provider state
  capture(ctx, payment, amount): Promise<GatewayState>;
  void(ctx, payment): Promise<GatewayState>;
  refund(ctx, refund): Promise<GatewayState>;
}
```

`StripeGateway` implements it for all three account modes; the mode only changes the API key and the `Stripe-Account` header. `AirlineCardGateway` implements only `createSession` (no provider call) and is otherwise inert: the card goes to Amadeus inside the booking orchestration, and refunds of airline-card payments are done by the airline ([OADR-0004](adr/0004-airline-card-data-handling.md)).

## 6. Workers, queues and schedulers

BullMQ prefix `vx`, defaults of [ADR-0009](../../docs/mvp/adr/0009-background-jobs-bullmq.md) (`attempts: 5`, exponential backoff from 30 s, failed jobs kept 30 days). Payloads carry ids only. Per-tenant work is one small job per tenant ([OADR-0014](adr/0014-per-tenant-workers-and-schedulers.md)).

| Queue | Producer → consumer | Jobs (payload) | Concurrency |
|---|---|---|---|
| `ota-tenant-ops` | platform → OTA worker | `tenant.provision`, `tenant.migrate`, `tenant.suspend`, `tenant.resume` | 2 |
| `platform-tenant-events` | OTA worker → platform | `tenant.provisioned`, `tenant.provision_failed`, `tenant.migrated`, `tenant.migration_failed`, `tenant.suspended`, `tenant.resumed` | (platform) |
| `ota-stripe-events` | webhook receiver → worker | `stripe.event {tenantId, paymentEventId}` | 4 |
| `ota-payments` | API, schedulers → worker | `payment.void`, `payment.capture_retry`, `refund.submit` `{tenantId, id}` | 4 |
| `ota-bookings` | API, schedulers → worker | `booking.reconcile`, `booking.sync`, `booking.cancellation_check` (OBE-049) `{tenantId, bookingId}` | 4 |
| `ota-ticketing` | API, schedulers → worker | `ticketing.issue {tenantId, bookingId}` | 2 |
| `ota-notifications` | API (after commit), sweep → worker | `notify {tenantId}` drains that tenant's outbox | 4 |
| `ota-documents` | bookings → worker | `document.render {tenantId, bookingId, kind, bookingVersion[, ticketId]}` | 2 |
| `ota-maintenance` | schedulers → worker | Fan-out and purge jobs below | 2 |

| Scheduler | Every (UTC) | Fans out to | Milestone |
|---|---|---|---|
| `checkouts.expire` | 1 min | Per tenant: expire `open`/`payment_pending` checkouts past `expires_at`, enqueue `payment.void`; a checkout whose booking is `pending` is skipped, its authorisation left to the reconciliation ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) point 10) | M3 |
| `bookings.reconcile_scan` | 1 min | Adopts `pending` bookings without `reconcile_until` claimed more than 2 minutes ago (`reconcile_until = now + 15 min`), then `booking.reconcile` for `pending` bookings with `reconcile_until` set | M3 |
| `ticketing.scan` | 5 min | `ticketing.issue` for bookings with `ticketing_next_attempt_at` due; deadline alerts | M3 |
| `supply.paid_unticketed_watch` | 5 min | Per tenant (`active` and `suspended`), a scheduler of its own: a booking of a source that tickets later and is paid from a supplier balance (the adapter's capability, never the supplier's name) with captured money and no ticket N minutes after the capture gets its open-case mark (kind `paid_unticketed`, through `SupplierOrdersRepository.markOpenCase`, the one writer) and a staff alert once per case and UTC day while it lasts (100 per job); the opening time of the tenant's oldest open case goes to the Redis sorted set `opencases:oldest` (§7), which the worker's `/health/ready` reports as `oldestOpenCaseSeconds`. N is 30 minutes, a named constant until the owner sets it (multi-supplier plan A32 and §8). OBE-175, `bookings/paid-unticketed-watch.processor.ts`. The Redis store is Proposed (lead); accepted with the owner's go for wave 77 on 2026-11-30 (ADR-0030 item 26) (the block's note of 2026-11-25); the pattern and the batch are Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it | M7 |
| `bookings.sync_scan` | 10 min | `booking.sync` for the oldest synced active bookings (20 per tenant per run): an order, the trip not over, not synced for 6 h (1 h in the 24 h before the ticketing deadline of one that waits for tickets) nor claimed for 30 min, paid ones only for a suspended tenant; BullMQ priority 10, after the queue's `booking.reconcile` jobs (OBE-045, `bookings/booking-sync.service.ts`) | M3 |
| `notifications.sweep` | 1 min | `notify` for tenants with due outbox rows | M3 |
| `refunds.sweep` | 5 min | `refund.submit` for the refunds still `pending` and never claimed 5 minutes after their request, an enqueue lost after the commit (100 per job, a full batch continuing with the next), with the producers' job id `refund-submit-<rfd_id>`, so a refund whose job BullMQ holds and will still run gets no second one, and one whose job finished without claiming it (failed for good before its claim, or completed without one) is queued again under the same id once its finished job is removed (FIX-W28-FOLLOWUPS); never one being sent, sent or released after an unknown outcome (FIX-W27-FOLLOWUPS, `payments/refunds-sweep.processor.ts`) | M3 |
| `offers.purge` | 15 min | Delete expired searches, offers, upsells, priced offers not referenced by a checkout | M2 |
| `queues.poll` | 15 min | Queue List for each monitored queue (`supplier_connections.monitored_queues`, test and live) of active tenants (paused while suspended), one `queue_snapshots` row per queue, 5 queues per job; a connection that timed out or was unavailable is not read again in the job, its other queues skipped and logged (OBE-065, FIX-W32-OTA, `console/queue-poller.processor.ts`) | M4 |
| `customers.erase` | hourly (minute 50) | Per tenant (`active` and `suspended`): erase the customers deleted 30 days less one hour and five minutes ago or more, so before the `erasureDueBy` account.delete answered even when a run starts a few minutes late (lead decisions (5f) of 2026-11-05, FIX-W43-OTA, and (7b), second set, FIX-W44-OTA), 100 per job, oldest deletion first, one transaction each: their checkouts, bookings and payments detached (`customer_id` NULL, amounts and references kept; each booking marked `customer.erased`, so no e-mail verification attaches it again), the travellers, contacts and special requests of their checkouts that never became bookings deleted and those checkouts' IP address and metadata cleared (lead decision (7a)), their account e-mails left without address, variables or subject, their identities, sessions, reset tokens, consents, preferences, data exports and saved travellers deleted with the customer row ([db README §7](../../docs/velexis-sdk/db/README.md), [data model §6](data-model.md#6-retention), OBE-087, `account/erasure.service.ts`) | M6 |
| `payments.authorisation_watch` | 06:15 daily | Alert staff about authorised, uncaptured payments older than 5 days | M3 |
| `retention.daily` | 03:35 daily | `supplier_requests` > 90 d, `queue_snapshots` > 30 d, `idempotency_keys` expired, sessions, reset and booking tokens expired | M3 |

## 7. Redis keys

Shared keys follow the [cross-cutting table](../../docs/mvp/architecture.md#redis-keys-shared-between-the-backends) and [platform §6.4](../../platform/docs/architecture.md#64-redis-keys-shared-with-the-ota-backend). Every key has a TTL, because Redis runs with `noeviction`. Every key that holds tenant data starts with `t:<tenantId>:<env>:` ([db README §5](../../docs/velexis-sdk/db/README.md)); the only tenant-related keys without it are the shared ones of those two tables. All keys are built in `redis.keys.ts`, and its test fails on a tenant-data builder without the prefix (OBE-002). 2026-12-01 (OBE-175): `opencases:oldest` (below) is one more key without the prefix that names tenants: its members are tenant ids and its scores times, with no booking data, so `redis.keys.ts` builds it as a shared key (the block's step 5: one sorted set by tenant id).

| Key | TTL | Purpose |
|---|---|---|
| `tenant:<id>`, `tenantkey:<key>`, `host:<hostname>`, `apikey:<prefix>`, `member:<accountId>:<tenantId>` | 60 s | Platform row caches, deleted on `vx:invalidate` |
| `conn:amadeus:<tenantId>:<env>`, `conn:payment:<tenantId>:<env>`, `amadeus:acct:<id>` | 60 s | Connection caches; ciphertext stays encrypted |
| `conn:supply:<tenantId>:<env>`, `supplier:<supplierId>:<env>`, `supply:src:<sourceId>`, `supplier:acct:<id>`, `supply:id:<supplyId>` | 60 s | The supply registry's platform rows (X-061; OBE-146 reads them): a tenant's supply rows of one environment, a supplier's global state in one environment, a source with its current id and its stop, a Velexis supplier account (ciphertext stays encrypted), and the source of a supply id, current or old. 2026-11-30 (OBE-146): `PlatformCache` reads each through `PlatformReadRepository` (the OTA role's granted columns only) and caches no "not found"; `supply:src:` also names the Velexis supplier account of the source. Deleted on `vx:invalidate`: `connection` (both environments), `supplier`, `supply_source`, `supplier_account`. `supply:id:` is never invalidated, because an id belongs to one source for ever. The key texts are Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change it (2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals")) |
| `amadeus:token:<credId>:<env>` | `expires_in` − 60 s | Encrypted OAuth access token ([ADR-0012](../../docs/mvp/adr/0012-amadeus-account-model.md)) |
| `amadeus:tokenlock:<credId>:<env>` | 10 s | Single flight for token refresh |
| `amadeus:badcred:<credId>` | 5 min | Credentials refused by Amadeus: calls answer `424` without retrying the token request |
| `rl:amadeus:cred:<credId>:<env>`, `rl:amadeus:ten:<tenantId>:<env>` | 2 s | Token buckets |
| `t:<tenantId>:<env>:sf:<locale>` | 5 min | Caller-independent part of `storefront.get` (asset ids, airline-card flag); asset URLs and `airline_card` are added per request for the caller ([OADR-0012](adr/0012-storefront-settings-assets-and-pages.md) point 7). One entry per supported locale; the default locale's entry is `sf:und` and carries the supported locales that `Accept-Language` is matched against (OBE-016). Deleted by a settings change (OBE-070) and, since it names the tenant's storefront hosts, by the platform's `domain` invalidation of any host of the tenant, both environments (FIX-W38-OTA) |
| `t:<tenantId>:<env>:pages:<locale>` | 5 min | The published content pages of one supported locale (OBE-072, [OADR-0012](adr/0012-storefront-settings-assets-and-pages.md) point 7): a hash with the field `list` (storefront.listPages, each slug with the locale it serves, the default locale's as fallback) and a field `page:<slug>` per page read since (its blocks, images as asset ids; the URLs are added per request for the caller). The list fill writes `DEL`, `HSET list`, `EXPIRE` in one `MULTI`; a page field is added with `EXPIRE … NX`, so the hash keeps its list's expiry; only slugs of published pages get a field. Deleted for every supported locale in both environments on each console page change and storefront settings change |
| `t:<tenantId>:<env>:search:<sha256>` | 30 s | Single flight for identical concurrent searches |
| `t:<tenantId>:<env>:cxq:<bookingId>` | 10 min | Cancellation quote (the contract text calls it `cxq:{bookingId}`; the OTA keeps it under the tenant prefix) |
| `t:<tenantId>:<env>:ac:chk:<checkoutId>` | 2 h | Airline-card attempts of one checkout (max 3; a declined card counts, OBE-051) |
| `t:<tenantId>:<env>:ac:declines` | 1 h | Airline-card declines of the tenant and environment in the hour since the first; the 20th sets the next key and drops this one (OBE-051) |
| `t:<tenantId>:<env>:ac:suspended` | 1 h | The airline card suspended for the tenant and environment after 20 declines within an hour (`403 FEATURE_DISABLED`, `details.reason = "suspended"`; OADR-0004 point 6) |
| `staffsess:<familyId>`, `staffdeny:<familyId>` | family lifetime | Staff refresh families (`asn_…`, JSON with the SHA-256 of the current refresh token and of the rotated ones) and revocations |
| `staffdeny:member:<staffId>` | family lifetime | Epoch-ms cut-off of `console.auth.signOut` with `scope: all`: the membership's families created before it are refused (OBE-059) |
| `staffdeny:acct:<accountId>` (read) | 30 days | Platform's cross-boundary revocation ([PADR-0007](../../platform/docs/adr/0007-portal-to-ota-admin-sso-token.md)) |
| `staffdeny:tenant:<tenantId>` | 30 days | Written on `tenant.suspend`: staff families of the tenant created before it are refused |
| `ptk:<sha256>` (GETDEL) | 60 s | Portal token for staff SSO |
| `support:handoff:<sha256>` (GETDEL) | 60 s | The platform's one-time support handoff of one booking to a holder of the reconciliation role (PBE-093 writes it; the lead's ruling S17); `redeemSupportHandoff` takes it (OBE-196) |
| `support:session:<sha256>` | 15 min | A support token bound to one OTA, environment, booking and platform account, opened by the redeem; every support call checks it and `staffdeny:acct:<accountId>` (OBE-196; the token itself is never stored). The key, the `sst_` token and its 15 minutes are Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change it. 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals"). |
| `apikey:used:<keyId>` (write) | 1 day | Last use, flushed by the platform worker |
| `opencases:oldest` | 1 day, renewed by every run of the watch | One sorted set for every tenant (OBE-175): member a tenant id, score the opening time (epoch ms) of its oldest open case (captured money without a ticket); no booking data. `supply.paid_unticketed_watch` writes it (a tenant without an open case, or gone, has no member); the worker's readiness reads the lowest score with one command, on the queue report's connection. The store, one sorted set by tenant id without booking data, is Proposed (lead); accepted with the owner's go for wave 77 on 2026-11-30 (ADR-0030 item 26) (the block's note of 2026-11-25); the key's text and its lifetime are Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it |
| `t:<tenantId>:<env>:authfail:<sha256(email)>` | 15 min | Customer sign-in lockout counter |
| `t:<tenantId>:<env>:cust:<customerId>` | 1 min | Whether a signed-in customer may still act ([ADR-0008](../../docs/mvp/adr/0008-identity-accounts-customers-sessions.md) note of 2026-10-24, FIX-W29-SECURITY): `1` when the database said so at most a minute ago (the customer guard writes it with `NX`); `0` written for both environments after the commit of account.delete (and of any path that disables a customer), so the guard reads the customer from the database on every request while it lives and caches nothing over it. A missing key, a `0` or a Redis error read `customers` (`status`, `deleted_at`); a deleted or disabled customer's still valid access token is `401 UNAUTHENTICATED` |
| `rl:*` | window | Throttler storage |

## 8. Rate limits

| Route | Limit | Reason |
|---|---|---|
| `auth.signIn`, `console.auth.signIn` | 10 per minute per end-user IP; lockout after 5 failures per identity for 15 min | [ADR-0008](../../docs/mvp/adr/0008-identity-accounts-customers-sessions.md) |
| `auth.signUp`, `auth.requestPasswordReset`, `auth.resendVerification` | 5 per hour per IP, 3 per hour per e-mail | Abuse and e-mail cost |
| `flights.search`, `flights.upsell`, `flights.price` | 30 per minute per IP (edge, `pk_`), plus the Amadeus buckets | Shared Amadeus quota |
| `bookings.lookup` | 5 failures per 15 min per IP and per reference | Contract |
| `checkout.createPayment`, `checkout.complete` | 10 per minute per IP | Card testing |
| `checkout.completeWithAirlineCard` | 5 per minute per IP, 3 attempts per checkout, 60 per hour per tenant; 20 declines per tenant and hour suspend the method for an hour | [ADR-0011](../../docs/mvp/adr/0011-payments-stripe-and-airline-card.md), [OADR-0004](adr/0004-airline-card-data-handling.md) point 6 |
| Console operations | 600 per minute per staff session or key | Runaway scripts |
| `/v1/assets/*`, `/v1/files/*` | 120 per minute per IP | Scraping |

"IP" is the request-context IP: Caddy's client address for the edge and public calls; `X-Velexis-End-User-IP` for secret-key servers, as the contract says, and for the OTA admin's service caller, which must send it ([OADR-0011](adr/0011-console-access-staff-sessions-and-environments.md) points 8–9). Without that header every OTA's staff sign-ins would share the admin server's `127.0.0.1` bucket.

## 9. Security notes specific to the OTA backend

- **Redaction list additions** (`@velexis/logger`, with tests): `holderName`, `expiryMonth`, `expiryYear`, the whole `card` object of the airline-card body, `x-velexis-edge`, `x-csrf-token`, `x-booking-token`, `stripe-signature`; Amadeus's `holder` and `expiryDate` (FIX-W29-SECURITY). `number`, `securityCode`, `cookie`, `authorization`, `clientSecret`, `bookingToken` are already listed ([ADR-0016](../../docs/mvp/adr/0016-observability.md)).
- **Stored card copies** (FIX-W29-SECURITY, [OADR-0004](adr/0004-airline-card-data-handling.md) point 2): a card's holder and expiry are dropped by the shared redactor (`redactPayload`) in a card object and anywhere below `formOfPayments`, so `supplier_requests`, `bookings.form_of_payments`, `order_snapshot`, `idempotency_keys` and the logs keep at most the brand, BIN and last 4 of an airline card, also of what Amadeus echoes; `SensitiveCard.toRedactedCreditCard()` keeps the brand and the last 4 only.
- **Request body logging is off everywhere**, and the airline-card route is excluded from `pino-http` body serialisers and from Sentry breadcrumbs.
- **Customer scope never sees net amounts** or raw supplier errors; console scope does.
- **Office isolation**: every Amadeus call carries the tenant's own offices; imports and raw calls for other offices answer `403 OFFICE_NOT_ALLOWED`.
- **Two-tenant tests**: every tenant repository has an isolation test, and the pool-of-one test of db README §5 runs in CI.

## 10. Failure behaviour

| Failure | OTA backend behaviour |
|---|---|
| Amadeus slow or down | `504 SUPPLIER_TIMEOUT` / `503 SUPPLIER_UNAVAILABLE`; reads retried once; order creation reconciled, never retried blindly; stored bookings and documents stay readable |
| Stripe down | `502 PAYMENT_PROVIDER_ERROR` on payment creation; captures and voids retried by `ota-payments`; webhooks arrive later and are re-fetched |
| Redis down | `/health/ready` fails; cached platform reads fall back to PostgreSQL, and so does the customer guard's check that a token's customer may still act; every rate-limited route, every console call and every Amadeus call refuse with `503 SERVICE_UNAVAILABLE` (the note below); staff sessions lost; queues pause and resume |
| PostgreSQL down | `503 SERVICE_UNAVAILABLE`; workers pause |
| Platform worker down | Provisioning events wait in `platform-tenant-events`; OTA traffic unaffected |
| OTA worker down | No e-mails, documents, ticketing retries, sync or reconciliation; API keeps booking; jobs resume from Redis |
| Tenant suspended | All requests `403 TENANT_SUSPENDED`; workers keep ticketing, sync, refunds and transactional e-mails for paid bookings ([PADR-0014](../../platform/docs/adr/0014-tenant-suspension-and-resume.md)) |
| Bad tenant migration | The fan-out records the failed schema and continues; code works with schema N-1 and N ([OADR-0007](adr/0007-tenant-migration-runner-and-provisioning-worker.md)) |

*Note (2026-11-11, lead decision (15n), FIX-W48-OTA): what answers `503` while Redis is down.* The "Redis down" row named only sign-in and the airline card. From the code, a request answers `503 SERVICE_UNAVAILABLE` as soon as it needs Redis for a limit, a revocation or the Amadeus quota, because none of them is ever skipped:

- **Every rate-limited route**, for the callers its limit counts ([§8](#8-rate-limits); [`rate-limits.ts`](../backend/src/common/http/rate-limits.ts), [`throttler-storage.ts`](../backend/src/common/redis/throttler-storage.ts), logged as `throttler.store_unavailable`): auth.signIn and console.auth.signIn; auth.signUp, auth.requestPasswordReset and auth.resendVerification; the storefront's shopping, flights.search, flights.upsell and flights.price from the hosted storefront and publishable keys; checkout.createPayment, checkout.complete and checkout.completeWithAirlineCard; every console operation (the `console` limit of the OTA admin's service caller and of secret keys); the signed document downloads (`/v1/files/*`) and the public images (`/v1/assets/*`). The counters with keys of their own refuse too: the customer sign-in lockout ([`lockout.ts`](../backend/src/identity/lockout.ts)), which auth.signIn counts and against which auth.changePassword, the e-mail change of account.update and account.delete verify the current password ([`password.service.ts`](../backend/src/identity/password.service.ts), [`account.service.ts`](../backend/src/account/account.service.ts)), bookings.lookup's failure counters ([`guest-access.service.ts`](../backend/src/bookings/guest-access.service.ts)) and the airline card's limits and suspension flag ([`abuse-limits.ts`](../backend/src/payments/airline-card/abuse-limits.ts): checkout.createPayment with `airline_card` and the completion answer `503`; storefront.get leaves the method out).
- **Every console call**, whatever its limit: the staff guard reads the staff session's family, its deny key and the three cut-offs in Redis, and console.auth.signIn, refresh and signOut read or write them and the portal token ([`staff-sessions.ts`](../backend/src/identity/staff/staff-sessions.ts)); a revocation that cannot be checked is never skipped. The OTA admin cannot be used until Redis answers, and the staff sign in again if Redis lost its data ([runbooks README §4](runbooks/README.md#4-redis-lost-or-restarted-without-its-data)).
- **Every Amadeus call**, of any caller and either process: the buckets of the shared account and of the tenant and the access-token cache are in Redis ([`rate-limiter.ts`](../backend/src/supply/adapters/amadeus/rate-limiter.ts), [`token-provider.ts`](../backend/src/supply/adapters/amadeus/token-provider.ts)), and unlimited calls could exhaust the shared account's quota. So, for example, a secret key's flights.search, the console's searches, PNR imports and raw reads, bookings.get with `refresh: true`, bookings.update, bookings.cancel, checkout's orders and fare rules that are not stored yet answer `503` too.
- **Stripe's webhooks**: a delivery whose event cannot be queued answers `503`, and Stripe sends it again ([`webhook-receiver.service.ts`](../backend/src/payments/webhooks/webhook-receiver.service.ts)).

What keeps working reads PostgreSQL alone: storefront.get and the published pages, the caller, tenant and permission checks (cached platform reads fall back to PostgreSQL), auth.refresh, auth.signOut, auth.getSession, account.get and an account.update without a new e-mail address, the stored bookings and their documents list, events and tickets (bookings.get without `refresh`), checkout reads, and the stored searches' results (flights.getSearch, flights.listResults).
