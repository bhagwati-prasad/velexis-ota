---
id: usage
title: Shared packages and tools — usage guide
summary: How to use and test the foundation of every Velexis app — config, logging and redaction, envelope encryption, tenantTx and migrations, the error catalogue, the API contract types, the test harness — and the tools around it (Amadeus stub, PKFare fake and recorder, Playwright stack, reference data, CI checks, plan-lint, perf, dev keys), with what to check in PostgreSQL, Redis and Mailpit.
---

## What it is

Two halves, one guide:

- **Half A — shared packages (`repo:packages`).** Seven TypeScript libraries that the backends (and partly the
  Next.js apps) import. They own the cross-cutting rules: typed configuration ([[define-config]]), logging and
  redaction ([[redact-paths]], [[redact-payload]]), secrets at rest ([[envelope-encryption]]), tenant isolation
  ([[tenant-tx]], [[platform-db]]) and migrations ([[migration-runner]]), one error model ([[error-catalogue]],
  [[app-error]], [[error-envelope]]), the API contract types ([[operations-index]], [[job-envelope]]) and test support
  ([[test-template-database]]).
- **Half B — tools (`repo:tools`).** The [[amadeus-stub]] (a fake Amadeus on port 4900), the [[pkfare-fake]] (a
  fake PKFare on port 4950 that answers from recorded fixtures, `pnpm stub:pkfare`, X-058), the [[pkfare-recorder]]
  (`pnpm pkfare:record`, PKFare's sandbox, X-056), the Playwright
  [[e2e-stack]], the [[reference-data-snapshot]] and its [[reference-loader]], CI's own checks
  ([[check-package-json]], [[check-no-hardcoded-hosts]], [[repository-guards]], [[pci-refs-checker]]),
  [[plan-lint]], the [[platform-smoke]] performance test and [[dev-keys]].

None of this has screens of its own. Bugs found while walking through the apps often land here: a wrong error
message (catalogue), a leaked value in a log line (redaction), a "relation does not exist" (tenantTx / search_path), a
missing airport (reference data), a migration that did not run (ledger), a flaky journey (e2e harness).

```diagram
neighbours
```

| Package / tool | Folder | One-line job | Runs on the VM? |
|---|---|---|---|
| `@velexis/config` | `repo:packages/config` | Validate env vars and key files at start; the only reader of `process.env` | Inside every Node app |
| `@velexis/logger` | `repo:packages/logger` | pino JSON lines, request ids, the single redaction list | Inside every Node app |
| `@velexis/crypto` | `repo:packages/crypto` | Envelope encryption, KEK files, re-wrap, tokens, API-key HMAC, signed URLs, ids | Inside both backends |
| `@velexis/db` | `repo:packages/db` | Pools, `platformDb`, `tenantTx`, migration runner + `migrate.js`, storage, table types | Inside both backends; `migrate.js` at deploy |
| `@velexis/errors` | `repo:packages/errors` | Generated error catalogue, `AppError`, `toErrorEnvelope` | Inside backends and Next.js apps |
| `@velexis/api-types` | `repo:packages/api-types` | Types generated from both OpenAPI documents, operations index, queue messages | Inside every app (types erased) |
| `@velexis/testing` | `repo:packages/testing` | Test databases, Redis, clock, builders, response check, Mailpit, stub, PKFare fake (since OBE-160), Stripe | Never (devDependency only) |
| `@velexis/amadeus-stub` | `repo:tools/amadeus-stub` | Amadeus OAuth + 12 operations from fixtures, scenarios | Never (refuses production) |
| `@velexis/pkfare-stub` | `repo:tools/pkfare-stub` | The PKFare fake `pnpm stub:pkfare` on 127.0.0.1:4950, which answers search, pricing, fare rules and extras pricing from the recorded fixtures (X-058) and, since X-064's order part (2026-12-22), PKFare's five order operations from an order store in memory; the PKFare sandbox recorder `pnpm pkfare:record` (X-056) and its committed fixtures with their manifest (X-057) | Never (the fake refuses production; the recorder refuses CI and production) |
| `@velexis/e2e` | `repo:tools/e2e` | Playwright journeys against the built stack | Never |
| `@velexis/reference-data` | `repo:tools/reference-data` | Vendored airports/airlines/… CSVs + loader | Loader runs at deploy |
| `tools/ci`, `tools/plan-lint` | `repo:tools/ci`, `repo:tools/plan-lint` | CI checks, plan validation and progress | Never |
| `tools/perf`, `tools/dev` | `repo:tools/perf`, `repo:tools/dev` | Perf smoke test, GC observer, unit heap flags; local keys, Stripe forwarding | Never |

## Before you start

Everything here is local development. Passwords below are the **committed development values** of
`repo:.env.example` and `repo:deploy/scripts/dev-setup.sh` — development only, never production.

```try
command: pnpm install && cp .env.example .env.local && bash deploy/scripts/dev-setup.sh && pnpm dev:keys
expect: roles velexis_migrator/dev_migrator, velexis_provisioner/dev_provisioner, velexis_platform_app/dev_platform, velexis_ota_app/dev_ota, velexis_test_admin/dev_test_admin; database velexis; .local/keys/ with five files (mode 0600)
```

```try
command: pnpm build && pnpm db:migrate && pnpm db:seed:reference
expect: one JSON line per applied migration file (none on a second run), then one reference.loaded line
```

```try
command: pnpm stub:amadeus
url: http://127.0.0.1:4900
expect: "amadeus-stub: listening on http://127.0.0.1:4900 (ready in … ms …"; GET / answers 404 code 38196 (no route) — that is normal
```

```try
command: pnpm stub:pkfare
url: http://127.0.0.1:4950
expect: "pkfare-stub: listening on http://127.0.0.1:4950 (27 recorded files; serves Shopping /json/shoppingV10, …" (since X-064 the line also names the order operations' paths after "; orders"); GET /health/ready answers the fake's own 404 unknown-path (no health route) — that is normal; start it for PKFare work only
```

```try
command: mailpit --smtp 127.0.0.1:1025 --listen 127.0.0.1:8025
url: http://127.0.0.1:8025
expect: Mailpit UI; integration and e2e tests send here
```

```diagram
flow-local-setup
```

Prerequisites: Node 24 (`.nvmrc`), pnpm, PostgreSQL 16, Redis 7 (password `dev_redis`), Mailpit. Use
`REDISCLI_AUTH=dev_redis redis-cli` (not `redis-cli -u`) to look into Redis. The one-click tour of the whole stack is
[[journey:run-the-stack]]; the system overview is [[page:getting-started]].

## Tour

### Half A — the shared packages

#### `@velexis/config` — typed configuration

| What to try | Command / action | What should happen |
|---|---|---|
| Unit tests | `pnpm --filter @velexis/config test` | Green, including type tests (`expectTypeOf`) |
| Missing variable | Start a backend with `DATABASE_URL` removed from `.env.local` | Start-up stops with `ConfigError: Invalid configuration (1 problem):` (or `(N problems)`) and the line `  - DATABASE_URL is required but missing` — **never a value** |
| Loose key file | `chmod 644 .local/keys/api-key-pepper` then start the platform API | `  - API_KEY_PEPPER_FILE must name a valid key file: the file is accessible by group or others (mode 0644); restrict it to mode 0400 or 0600`. `pnpm dev:keys` fixes it and prints `kept     .local/keys/api-key-pepper (mode 644 tightened to 600)` |
| Empty optional | `SENTRY_DSN=` | Counts as unset (feature off), not an error |
| Production guard | `APP_ENV=production` with only `.env.local` | `loadDevEnvFiles` reads nothing; every required variable is reported missing |

Precedence (code, `repo:packages/config/src/dev-env-files.ts`): the real environment, then `<app>/.env.local`,
then the root `.env.local` (each file only fills variables still unset).

#### `@velexis/logger` — logs and redaction

| What to try | Command / action | What should happen |
|---|---|---|
| Tests | `pnpm --filter @velexis/logger test` | `redaction.test.ts`, `redact-payload.test.ts` and `card-number.test.ts` green |
| Request id | `curl -si -H 'X-Request-Id: bughunt-0001' http://127.0.0.1:4000/v1/storefront` (OTA API running) | Response header `X-Request-Id: bughunt-0001`; one log line with `requestId":"bughunt-0001"`, `route`, `status`, `durationMs` |
| Invalid request id | `-H 'X-Request-Id: x'` (shorter than 8) | Replaced by a UUID in the response header and the log |
| Health is quiet | `curl http://127.0.0.1:4000/health/ready` | No request log line |
| Secrets censored | Any log line that would carry `password`, `token`, `authorization`, `cookie`, `card`, `cvc`, `iban`… | `[REDACTED]`; bodies, headers and query strings never appear |

#### `@velexis/crypto` — secrets at rest, tokens, ids

| What to try | Command / action | What should happen |
|---|---|---|
| Tests | `pnpm --filter @velexis/crypto test` | Round trip, tampering, AAD, rotation, key files, "no third-party crypto" |
| Stored ciphertext | `psql postgres://velexis_platform_app:dev_platform@127.0.0.1:5432/velexis -c "SELECT id, encryption_key_id, length(client_secret_ciphertext) FROM platform.amadeus_accounts"` (after the platform `dev:seed`) | `encryption_key_id = local:v1`; length = secret length + 98 bytes (90 bytes of envelope + the 8 characters of `local:v1`); never plaintext |
| Signed document URL | Download a booking document from the storefront; edit `exp` or `sig` in the URL | Always the same `403` whatever the reason ([[signed-url]]) |
| Ids | Any new row id | `<prefix>_<26 Crockford base32>` (e.g. `bkg_01J…`); never sequential within a millisecond |

#### `@velexis/db` — pools, tenancy, migrations, storage

| What to try | Command / action | What should happen |
|---|---|---|
| Unit tests | `pnpm --filter @velexis/db test` | Statement order of `tenantTx`, parsers, file rules |
| Integration tests | `pnpm --filter @velexis/db test:int` | 50 interleaved transactions of `tenant_alpha`/`tenant_beta` on a pool of size 1 never see each other's rows |
| Migrate | `pnpm db:migrate` twice | First run: JSON lines `"status":"applied"`; second run: nothing, exit 0 |
| Tenant fan-out | `pnpm db:migrate:tenants` (after the OTA `dev:seed` created `tenant_demo`) | Applies `ota/backend/migrations/tenant/*` to every tenant schema; exit 0 |
| One schema | `node packages/db/dist/cli/migrate.js tenant --schema tenant_demo --dir ota/backend/migrations/tenant` | Nothing pending → no output |
| Bad schema name | `… tenant --schema tenant_a …` | Refused before any connection (`tenant_` + at least 2 characters) |
| Table types | `pnpm db:codegen` | `unchanged` for the three files when nothing changed |
| OTA role search_path | `psql postgres://velexis_ota_app:dev_ota@127.0.0.1:5432/velexis -c 'SHOW search_path'` | `pg_catalog` — an unqualified query outside `tenantTx` must fail with `relation "bookings" does not exist` |

CLI exit codes: `0` ok, `1` error, `2` checksum mismatch of an applied file, `3` too many tenant schemas failed.

#### `@velexis/errors` — one error model

| What to try | Command / action | What should happen |
|---|---|---|
| Tests | `pnpm --filter @velexis/errors test` | Envelopes validate against the OTA `ErrorResponse` schema |
| A known error | `curl -s http://127.0.0.1:4000/v1/flight-searches/srch_doesnotexist -H 'X-Api-Key: <pk_test key from dev:seed>'` | `{ "error": { "code": …, "message": …, "status": 404, "requestId": … } }` — status from the catalogue |
| An unexpected error | Any bug that throws a `TypeError` | `500 INTERNAL_ERROR`, message "Unexpected error; quote the requestId to support.", **no stack** |
| Field errors | Sign up with a weak password on the storefront | `PASSWORD_TOO_WEAK` (or `VALIDATION_FAILED`) with `fieldErrors[{ path: "/password", code, message }]` |

The catalogue is generated: 74 OTA codes plus 29 platform-only codes (52 in the platform document).

#### `@velexis/api-types` — the contract in TypeScript

| What to try | Command | What should happen |
|---|---|---|
| Lint the documents | `pnpm contracts:lint` | No errors; no network calls (telemetry off) |
| Regenerate | `pnpm contracts:generate` | `unchanged` for every generated file on a clean tree |
| Tests | `pnpm --filter @velexis/api-types test` | Generator determinism, 96 frozen SDK operations present, job fixtures valid |
| Counts | `grep -c '^  { operationId' packages/api-types/src/generated/operations.ts` | 301 (142 OTA + 159 platform) since OBE-176 added 1 OTA operation (300 after OBE-197 added 4 OTA operations; 296 after PBE-089 added 4 platform operations; 292 since PBE-085; 291 after wave 74: PBE-080, PBE-082, PBE-081 and PBE-091 added 9 platform operations; 282 after OBE-196 and PBE-105, 280 at HEAD a68a8cd8); the file's header comment names both counts |

#### `@velexis/testing` — test support (dev only)

| What to try | Command | What should happen |
|---|---|---|
| Unit tests | `pnpm --filter @velexis/testing test` | No PostgreSQL, Redis or Mailpit needed |
| Integration tests | `pnpm --filter @velexis/testing test:int` (after `pnpm build`) | Two files run in parallel, each on its own clone with `tenant_alpha` and `tenant_beta`; two Mailpit files never see each other's e-mail |
| Leftovers | `psql "$TEST_DATABASE_ADMIN_URL" -At -c "SELECT datname FROM pg_database WHERE datname LIKE 'velexis\_test\_%'"` | Empty after a normal run. Drop a leftover by hand with a plain `DROP DATABASE "velexis_test_…"`, one at a time when no run is active, as `velexis_test_admin` (no superuser needed): the testing README's manual way since FIX-W94-TEST-DROP (2026-12-25), because `… WITH (FORCE)` fails with `42501` while an autovacuum worker is in the database (`repo:packages/testing/README.md`, "After an interrupted run"; the manual way is Proposed (lead), made after the owner's go for wave 94 and named in the wave's report, where the owner may change it; 2026-12-26: accepted with the owner's go for wave 95, and since FIX-W95-DROP-WORDS, `d3f6de5c`, the manual drops of `repo:tools/e2e/README.md` and `repo:tools/perf/README.md` are the same plain `DROP DATABASE` and cite it, in words that are Proposed (lead), made after the owner's go for wave 95 and named in the wave's report, where the owner may change them; 2026-12-27: accepted with the owner's go for wave 96) |

Helpers you will meet in every backend test: [[test-roles]] (`db.urlFor("ota")`), [[use-redis]] (Redis database
`1 + VITEST_POOL_ID % 15`), [[fake-clock]], `defineBuilder`, [[expect-response-to-match]], [[mailpit]]
(`waitForMessage`, `uniqueEmail`), `startAmadeusStub` + `stubScenario`, since OBE-160 `startPkfareFake` +
`withAddedFixtures` (`@velexis/testing/pkfare`, the [[pkfare-fake]] below), [[signed-stripe-event]], and since X-075 the
supply rows (`insertVelexisAmadeusAccount`, `insertConnectionWithSource`, `switchConnectionSource`,
`insertSupplySource`, and since OBE-159 `insertVelexisSupplierAccount` for Velexis's PKFare account): no test or end-to-end harness file writes `platform.amadeus_accounts` or
`platform.supplier_connections` inline any more, so each such row gets its [[supply-source]] and supply id as the
platform writes them (a platform test that pins a row without a source passes `supply_source_id: null` to its
builder).

### Half B — the tools

#### Amadeus stub (`pnpm stub:amadeus`, port 4900)

Every route of the stub, what to try and what should happen (fixtures under `repo:tools/amadeus-stub/fixtures`):

| Route | Try | Expected |
|---|---|---|
| `POST /v1/security/oauth2/token` | `-d 'grant_type=client_credentials&client_id=x&client_secret=y'` | `200`, `expires_in: 1799`; no `grant_type` → `400` 38187; empty secret → `401 invalid_client`; started with `AMADEUS_STUB_CLIENT_ID` and `AMADEUS_STUB_CLIENT_SECRET`, any other pair → `401 invalid_client` |
| `GET /v2/shopping/flight-offers` | `?originLocationCode=MAD&destinationLocationCode=PAR&departureDate=2027-01-15&adults=1&max=2` | `200`, 2 offers; destination `ZZZ` → `meta.count: 0` |
| `POST /v2/shopping/flight-offers` | body with `searchCriteria.maxFlightOffers`, header `X-HTTP-Method-Override: GET` | Same fixture, cut to the max |
| `POST /v1/shopping/availability/flight-availabilities` | any valid body | Seats by class; `ZZZ` → none |
| `POST /v1/shopping/flight-offers/upselling` | offer 2 of the search | BASIC 98.47, CLASSIC 126.47, FLEXIBLE 189.47 EUR |
| `POST /v1/shopping/flight-offers/pricing` | `?include=bags,detailed-fare-rules,credit-card-fees` | Offers echoed + `bookingRequirements`; card fees VISA 1.20, MASTERCARD 1.50, AMEX 3.95 EUR; `price-changed` → +10.00 per traveller pricing and warning 37200 |
| `POST /v1/booking/flight-orders` | priced offer + traveller | `201`, 6-character record locator; card `4000000000000002` → `400` 1304, nothing stored |
| `POST …/{id}/issuance` | issue twice | First `200` with e-tickets `000-0000000001…`; second `400` 9112 |
| `GET / PATCH / DELETE …/{id}` | read, replace remarks, cancel | `200`/`200`/`204`; after DELETE every read `404` 1797 |
| `GET /v1/booking/flight-orders/by-reference` | `?reference=<locator>&originSystemCode=GDS` | `200` with `data: [order]`; another system code → `400` 4926 |
| `GET /v1/office/queues/{queue-id}` | after an order with `automatedProcess` queue placement | `pnrList` entries, oldest first |

[[stub-scenario]] header `X-Stub-Scenario`: `success`, `server-error` (500 141), `rate-limited` (429 38194), `timeout`
(30 s hold → 504), `timeout-lost` (504 **without** the write), `sold-out` (400 34651), `price-changed`,
`ticketing-failed` (9112), `version-conflict` (409 2552), `cancel-refused` (400 4926). The request log
(`stub.requests()` in tests, one line per request in the CLI) never holds a body, a token or a full card number.

```diagram
flow-drive-stub
```

#### PKFare fake (`pnpm stub:pkfare`, port 4950)

The [[pkfare-fake]] (`repo:tools/pkfare-stub/README.md`, X-058, merged on 2026-12-15 in wave 86) answers PKFare's
Shopping, PrecisePricing, Penalty and AncillaryPricing from the fixture set of the next section (and, since X-064's
order part, 2026-12-22, PKFare's five order operations, below, and, since X-076, 2027-01-01, WalletBalance and the
wallet's debit, below), on `127.0.0.1` only:
for tests, which start it in-process (`createPkfareFake`), and, with `E2E_WITH_OTA=1`, for the end-to-end stack, which
starts its build on port 4950, takes its own 404 on `/health/ready` as ready and points `PKFARE_BASE_URL_TEST` and
`_LIVE` of every process at it. It never invents a PKFare answer (since X-076, 2027-01-01, with ADR-0015's exception of
2026-12-30: the wallet's answers come from files written by hand from PKFare's own pages and marked as documentation,
"The wallet", below). It serves each file at the path the file recorded (the
recorder's defaults of 2026-12-15, the manifest's `versionSet`) and holds no path or version table of its own. Which
version set Velexis builds on was ADR-0030 question 21, (46a): 2026-12-16, the owner answered it with the go for wave
87, "build on the recorded set", so the fake's set is that set and nothing is recorded again (whether PKFare is asked
Q37 in parallel, and by whom, stays open; the manifest's own sentence that calls (46a) open predates the answer, and the
next recording rewrites it; 2026-12-17: the owner's answer "Draft it, I will send it": the lead drafted one plain
message to PKFare, Q37 among its questions, and the owner sends it from their own account; until the owner says it is
sent, nothing is sent (2026-12-25: the message is recorded as sent by the owner's answer "Sent already"; the day it went is not known), and who records after PKFare answers stays open; 2026-12-24: who records is the owner
("I record it myself": the wallet, B022 and, once PKFare switches it on, AncillaryPricing), who commits the files or
hands them to the lead). A request must carry, in its body, the legacy
`authentication` object (`partnerId` and `sign`) of the package's synthetic partner id and key (`FAKE_PARTNER_ID` and
`FAKE_PARTNER_KEY`, no PKFare values; give them to the client under test as its account's partner id and key); the fake
reads nothing else of the body, so a recorded answer comes back whatever was asked. In daily work start it for PKFare
work only: since OBE-160 (2026-12-16) the OTA API searches PKFare through the engine, and since OBE-162 (2026-12-18)
prices its offers with PrecisePricing (`/json/precisePricing_V12`), but only for a tenant whose PKFare source sells;
PKFare's global switch is off by default (platform migration `0005`), and no seed writes a PKFare account. Since
OBE-165 (2026-12-18) flights.price sends PrecisePricing only when that account's wallet currency is the offers'
(`USD` for every recorded answer), and otherwise answers `424 SUPPLIER_NOT_CONFIGURED` with nothing sent.

**In a test: `@velexis/testing/pkfare` (OBE-160).** A test of another package starts the fake through
`@velexis/testing/pkfare`, as `@velexis/testing/amadeus` starts the Amadeus stub: `startPkfareFake()` listens on a free
port of `127.0.0.1` and answers `url` (the value of `PKFARE_BASE_URL_TEST` for the code under test), `requests()`,
`script()`, `clearScripts()` and `stop()`; `withAddedFixtures(set, answers)` serves answers that a test derives at run
time from the recorded ones (an answer without solutions, a solution without a member a reader needs) beside the
recorded set, each under a scenario of its own on its operation's recorded path, never the default answer and never
written under `fixtures/`, and the test names them as derived. `@velexis/pkfare-stub` is a devDependency of
`@velexis/testing` (with a project reference), so a package that uses the module does not list the fake, and no app
names the fake's package (`[X-058 AC4]` of `cli.test.ts`). The OTA backend's PKFare search is proven this way
(`repo:ota/backend/test/integration/supply/pkfare-search.int.test.ts`), since OBE-162 its price
(`repo:ota/backend/test/integration/supply/pkfare-pricing.int.test.ts`) and since OBE-163 a checkout's requirements on a
PKFare priced offer (`repo:ota/backend/test/integration/supply/pkfare-checkout-requirements.int.test.ts`), since
OBE-165 the expected debit a PKFare priced offer stores
(`repo:ota/backend/test/integration/supply/pkfare-expected-debit.int.test.ts`, with an answer derived from the recorded
`precise-pricing/success.json` with fees under the scenario `derived-fees`, named as derived), since OBE-192 a Velexis
price rule on Velexis's PKFare source, whose adjustment leaves that debit the supplier's
(`repo:ota/backend/test/integration/supply/supply-net-leak.int.test.ts`, on the recorded answers only), since OBE-164
(2026-12-22) a PKFare offer's fare rules through Penalty
(`repo:ota/backend/test/integration/supply/pkfare-fare-rules.int.test.ts`), since OBE-166 (2026-12-22) part 1 of the
conformance suite and the merged search of two sources
(`repo:ota/backend/test/integration/supply/conformance-pkfare.int.test.ts`,
`repo:ota/backend/test/integration/supply/merged-search.int.test.ts`), since OBE-169 (2026-12-22) the PKFare order on
the fake's order side (`repo:ota/backend/test/integration/supply/pkfare-one-order-per-checkout.int.test.ts`,
`repo:ota/backend/test/integration/supply/pkfare-price-reference-once.int.test.ts`), since OBE-170 (2027-01-02) its
Check payable and the release on the fake's wallet
(`repo:ota/backend/test/integration/supply/pkfare-capture-needs-payable-order.int.test.ts`), and since OBE-167
(2026-12-23)
the load test's PKFare side (`repo:ota/backend/test/load/search-load.mjs`), and the
module's own test is `repo:packages/testing/test/integration/pkfare.int.test.ts`. Proposed (lead), made after the
owner's go for wave 87 and named in the wave's report, where the owner may change it: the names of the module's exports,
`withAddedFixtures` and its checks, and the re-exports beside those OBE-160's block lists. 2026-12-17: accepted with the
owner's go for wave 88.

| Path (POST only) | Default answer | A test may pick instead |
|---|---|---|
| `/json/shoppingV10` (Shopping) | `shopping/success.json` | `tg-bkk-sin`, `uo-hkg-bkk-return`, `family-ak-kul-sin`, and the recorded refusal B009 (`supplier-offline`) |
| `/json/precisePricing_V12` (PrecisePricing) | `precise-pricing/success.json` | `order-c` |
| `/json/penaltyV4` (Penalty) | `penalty/success.json`, with the one Penalty text "Be subjected to airline rules.;" | none |
| `/json/ancillaryPricingV7` (AncillaryPricing) | `ancillary-pricing/ancillary-offline.json`: the recorded refusal B069 "AncillaryPricing is offline-1", HTTP 200 (PKF-126) | none |
| `/json/walletBalance` (WalletBalance, since X-076, 2027-01-01) | With no wallet set (the default, `pnpm stub:pkfare`'s and the end-to-end stack's): the recorded refusal B207 "PKFARE wallet not activated", `wallet-balance/wallet-not-activated.json`, HTTP 200 (PKF-059) | A wallet that the test sets (the option `wallet`, `fake.setWallet`): the documented `wallet-balance/main-wallet.json` of `src/documented/`, filled with it; a script by `fake.scriptWallet` |
| The recorded paths of PreciseBooking, OrderPricing, OrderDetail, CancelOrder, Ticketing, WalletBalance and ModifyOrderStatus | `501` `not-served`, naming the operation: the order operations are X-064's (2026-12-22: since X-064's order part PreciseBooking, OrderPricing, Ticketing, OrderDetail and CancelOrder are the order side's, below; WalletBalance, the wallet's and X-076's, and ModifyOrderStatus, which works in PKFare's sandbox only, still answer `501` `not-served`, naming the operation and why; 2027-01-01: since X-076 WalletBalance is the wallet's, the row above, and only ModifyOrderStatus answers `501` `not-served`, its message naming WalletBalance (X-076) among the operations the fake answers) | none |
| Any other path (another version's, such as `/json/shoppingV4`, or `/health/ready`) | `404` `unknown-path`, naming the path and the paths served | none |

**What it builds without (R1).** PKFare's sandbox refused every AncillaryPricing call with B069 on 2026-12-15, and the
manifest lists the entry "AncillaryPricing" as missing, so no answer with extras exists: no test of the fake prices a
bag or a seat, and OBE-180's readers wait for a later recording, after PKFare enables the API (who asks PKFare and who
records afterwards is open; 2026-12-17: the owner's answer "Draft it, I will send it": the lead drafted one plain
message to PKFare and the owner sends it from their own account; until the owner says it is sent, nothing is sent (2026-12-25: the message is recorded as sent by the owner's answer "Sent already"; the day it went is not known), and
who records after PKFare answers stays open; 2026-12-24: who records is the owner ("I record it myself": the wallet,
B022 and, once PKFare switches it on, AncillaryPricing), who commits the files or hands them to the lead). R1 is the
lead's reading of X-058, Proposed (lead), kept by the owner's go
for wave 86. 2026-12-16: accepted with the owner's go for wave 87, as one of the proposals the wave-86 report named ("R1
kept").

**A test's script** (`fake.script(operation, script, { times })`, for the four operations; `times` plays it for that
many requests, else until `clearScripts`). A request that the fake refuses first (a wrong path, method, body or `sign`)
uses up no script. Since X-064 the order operations have their own scripts (below), and `script()` refuses them. Since
X-076 (2027-01-01) WalletBalance's is `fake.scriptWallet(script, { times })`, with the same kinds (below).

| Script | What the fake does |
|---|---|
| `fixture` | Answers another recorded file of the operation, by its scenario |
| `refusal` | Answers PKFare's refusal envelope as the set recorded it, HTTP 200 with `errorCode` and `errorMsg`: the recorded file where the set holds that code for the operation (B009 for Shopping, B069 for AncillaryPricing), otherwise the test's code (capital letters and digits, never `0`, a success) with the test's message or `pkfare-stub: refusal <code> scripted by the test` |
| `slow` | The default answer, held `delayMs` on the fake's clock |
| `timeout` | No answer: the connection is held, then dropped after `holdMs` (default 90 s, longer than every time-out of OBE-159's client) |
| `drop` | The connection is dropped as soon as the request is read, with no answer |

Held answers wait on the fake's clock: a test passes a `ManualClock` and moves it (`set`, `advance`), so it never
waits. The fake's own errors answer `{ "pkfareStub": { "error", "message" } }` and never an `errorCode`, so a client
cannot take one for PKFare's answer: `400` `invalid-target` or `invalid-json`, `401` `signature-refused`, `404`
`unknown-path`, `405` `method-not-allowed` (with `Allow: POST`), `413` `payload-too-large` (over 1 MiB), `500`
`internal-error`, `501` `not-served` or `no-fixture` (an operation with no default file; it names the operation).
Since X-064 `no-fixture` also answers an order operation when the set holds no answer for the order's state (it names
the gap), and two errors are new: `400` `no-order-number` (an order operation's request without its order number) and
`404` `unknown-order` (a number that names no order of the fake's store).

**The order side (X-064, merged on 2026-12-22 in wave 92; the wallet part is X-076, merged on 2027-01-01 in wave 99,
below).** `repo:tools/pkfare-stub/src/orders.ts`
keeps an order store in memory and answers PKFare's five order operations at their recorded paths: PreciseBooking
`/json/preciseBooking_V8`, OrderPricing `/json/orderPricingV6`, Ticketing `/json/ticketing`, OrderDetail
`/json/orderDetail/v14` and CancelOrder `/json/cancel`, each after the checks of the four operations above, each answer
a recorded file of the set filled with the order's values: the fake invents no PKFare answer. An accepted PreciseBooking
creates an order with the fake's own order number (18 digits, starting with 1, so the repository's card detector never
takes it for a card number; a sequence per fake, never reused), the recorded answer's amounts, the status `TO_BE_PAID`
and a hold end on the fake's clock (two hours by default, `orderHoldMs`; how long PKFare holds an unpaid order is
assumed, PKF-044), after which the fake does nothing by itself. OrderPricing, Ticketing, OrderDetail and CancelOrder
answer by the order's state: Ticketing pays an unpaid order without a balance, as the sandbox did while WalletBalance
answered B207 (since X-076, 2027-01-01, so while no wallet is set; with a wallet set it pays only when the wallet
covers the answer's `payAmount`, which it debits, and a shorter balance gets the documented B022, below), and a paid
one gets the recorded B001 where PKFare's pages give B024; CancelOrder cancels an unpaid order
and answers the recorded B042 for a paid one and B041 for a cancelled one; a state the set holds no answer for gets
`no-fixture`. The fake writes the order's number, status, amounts, hold end (`lastTktTime`) and paid time over the
recorded ones and keeps every other member as recorded and scrubbed; the recorded order numbers stay in the fixtures, so
no answer, view or log line carries one. A test scripts PreciseBooking's next answers (`fake.scriptBooking`) and each
order's (`fake.scriptOrder(orderNum, operation, script, { times })`: `refusal` by code, another recorded `fixture`,
`slow`, and a lost answer, `timeout` or `drop`, with `afterWrite` to book, pay or cancel first), changes an order's
status at once, at a time or after a number of OrderDetail reads (`fake.changeOrderStatus`; to a recorded OrderDetail
scenario, or to `issued-without-tickets` or `rejected`, which no recording shows and so answer `no-fixture`), sets the
end of its hold (`fake.setOrderHoldEnd`), and reads copies of its orders (`fake.orders()`, `fake.order(orderNum)`) and
the counts of the requests per order and operation (`fake.orderCounts()`), so it can prove that no second booking,
Ticketing or CancelOrder arrived. `fake.resetOrders()` empties the store. `repo:tools/pkfare-stub/test/orders.test.ts`
proves the order side. `@velexis/testing/pkfare` passes the order side through since OBE-169 (2026-12-22), whose PKFare
order is proven against it. The order side's names, the order number's form, the choice of a recorded file by recorded
order and amounts, `afterWrite`, a write applied to a `TO_BE_PAID` order only, `afterReads` counting OrderDetail reads,
the targets `issued-without-tickets` and `rejected`, the two errors and the counters' two parts are Proposed (lead),
made after the owner's go for wave 92 and named in the wave's report, where the owner may change it. 2026-12-23:
accepted with the owner's go for wave 93.

**The wallet (X-076, merged on 2027-01-01 in wave 99).** `repo:tools/pkfare-stub/src/wallet.ts` (plan key BM7-02's
wallet part) gives the fake a balance, in a currency, that a test sets (the option `wallet` of `createPkfareFake`, or
`fake.setWallet({ currency, available })`; `fake.clearWallet()`, `fake.wallet()`, `fake.walletCounts()` with `reads`,
`debits` and `refusals`, `fake.resetWallet()` and `fake.scriptWallet`), answers WalletBalance at its recorded path
`/json/walletBalance` and decides every pay write of Ticketing. With no wallet set (the default, and the end-to-end
stack's and `pnpm stub:pkfare`'s, which have no option for one) WalletBalance answers the recorded B207 and Ticketing
pays without a balance, as before. With a wallet set, WalletBalance answers `wallet-balance/main-wallet.json` of
`src/documented/` (`repo:tools/pkfare-stub/src/documented/README.md`) filled with it (its currency;
`availableBalance`, `withdrawableBalance` and `cashBalance` the balance; the credit, temporary credit and deposit
balances 0), and Ticketing
of a `TO_BE_PAID` order debits the answer's `payAmount`, once per order and in whole minor units (`WALLET_DECIMALS`, 2),
when the wallet covers it (an equal balance pays and leaves `"0.00"`); a shorter balance gets the documented
`ticketing/balance-not-enough.json`, `{ "errorCode": "B022", "errorMsg": "Ticketing failed" }` with HTTP 200, and the
order stays `TO_BE_PAID` with the balance unchanged; an order in another currency, or a `payAmount` it cannot read, gets
the fake's `no-fixture`, naming the gap. Every path that pays asks the wallet (the default answer, a slow one, a
scripted recorded success and a lost answer with `afterWrite`) and never twice for one order; a refusal scripted by
code, B022 included, keeps X-064's envelope and debits nothing. Every WalletBalance request that passes the checks
counts one read; the request log names the outcome `documented` for an answer of `src/documented/` and keeps no body,
so never a balance. The two documented files are written by hand from PKFare's own pages (`WalletBalance.md` and
`Ticketing.md` of `docs/pkfare/`, whose lines each file's `doc` names), because PKFare's sandbox answered WalletBalance
with B207 only (PKF-059) and never met B022 (PKF-058, PKF-127): their header says `"source": "documentation"`, never
`"recorded"`, so the recorded loader refuses them, they carry no `signature` or `durationMs`, and their bodies hold
only members the page names, with the page's stated values or the fake's own (USD, 2500.75), never a page sample. Each
stands for an entry that the recorded set's manifest keeps missing ("WalletBalance", "refusal B022"); once a recording
of that entry exists the fake answers the recording, and `test/documented.test.ts` fails, naming the documented file,
until the lead's records step removes it. They are assumed correct by the owner's word of 2026-12-30 ("Implement the
wallet apis and assume them to be correct for now. I'd recheck them after I move on to product."), with the fake's
assumptions where the pages are silent (gaps G4, G5, G16, G20, G22 and G23 of the folder's README, among them that
`availableBalance` alone covers an order and is debited, the debit is `payAmount`, an equal balance pays, after B022
the order stays unpaid), and the owner rechecks them before production: PKF-017 and PKF-060 are "assumed; money path"
and block going live, and PKF-061 and the questions Q17, Q24, Q25, Q51 and Q53 are in that recheck. By the owner's
answer of 2027-01-01,
"Yes, same as the wallet (Recommended)", OBE-180 adds an AncillaryPricing answer with extras to the same folder, marked
the same way; none is there yet. `repo:tools/pkfare-stub/test/wallet.test.ts` (21 tests) and
`repo:tools/pkfare-stub/test/documented.test.ts` (13) prove it, reading only the package's own files; two pinned
expectations changed by design, `fake.test.ts`'s WalletBalance row of the `501` table, now its own case expecting the
recorded B207, and `cli.test.ts`'s listening line, which gains `wallet WalletBalance /json/walletBalance`.
`@velexis/testing/pkfare` does not pass the wallet's methods through yet (OBE-170's Files; 2027-01-02: since OBE-170,
merged in wave 100, it passes the six through, `setWallet`, `clearWallet`, `wallet`, `walletCounts`, `resetWallet` and
`scriptWallet`, with the types `FakeWallet` and `FakeWalletCounts`, and the OTA API's Check payable is proven against
the wallet). Proposed (lead), made after
the owner's word of 2026-12-30 and named in the wave's report, where the owner may change it: the folder
`src/documented/`, its files, manifest and markings; the names; the recorded B207 while no wallet is set; the balances
filled and the one debited; the debit of `payAmount`; that an equal balance pays; that another currency is a gap; the
debit rules; the two decimals; and the messages that name WalletBalance. The word accepts no proposal.

**What it never does.** It never invents a PKFare answer or a success and never calls PKFare (since X-076 the wallet's
answers are written from PKFare's pages, above, not invented). It never binds an
address but `127.0.0.1`, and `pnpm stub:pkfare` refuses to start with `APP_ENV` or `NODE_ENV` `production`, so it
never runs on the VM. It does not answer Signature V2
(not built), and it answers a wrong `sign` with its own 401, never PKFare's B003 (no fact gives PKFare's answer to a
wrong legacy `sign`). It does not replay a recorded `durationMs` (a slow answer is a test's script). Of a request, its
answers name the path at most (the 404 `unknown-path` and the 501 `not-served`; a plain path only, a run of 13 or more
digits masked to its last 4), never a header, a body, a partner id or a sign, and its request log (`fake.requests()`)
and its terminal lines keep none of these either.

Proposed (lead), made after the owner's go for wave 86 and named in the wave's report, where the owner may change it:
the routing by the recorded paths, one path per served operation, and each operation's default answer; the legacy `sign`
with synthetic constants and the fake's own 401; a scripted refusal by any code (the wave's question 5 for the owner,
option (a); under option (b), recorded refusals only, OBE-162's `sold_out` and `refused` would wait for a recorded
PrecisePricing refusal; 2026-12-18: OBE-162 proves them, and `unavailable`, with refusals that
`pkfare-pricing.int.test.ts` scripts by code, no PrecisePricing refusal being recorded); port 4950 on the loopback, the
stack's entry under `E2E_WITH_OTA=1` and the base URLs it sets on every process; the error envelope, codes and statuses;
the script kinds and `times`, a refused request using up no script, the 90 s hold and the clock's interface, the `Date`
header and the request log on the fake's clock; the request log's fields and the terminal line; the export names and the
root script `stub:pkfare`. 2026-12-16: accepted with the owner's go for wave 87, which kept the wave's question 5 at
option (a).

```diagram
flow-drive-pkfare-fake
```

#### PKFare recorder (`pnpm pkfare:record`)

The [[pkfare-recorder]] (`repo:tools/pkfare-stub/README.md`, X-056) records one answer of PKFare's sandbox as a
fixture. X-057 committed the set recorded on 2026-12-02 with its manifest (`repo:tools/pkfare-stub/fixtures/README.md`):
two refusals only, because the sandbox's Shopping answered B009 throughout and its WalletBalance B207 (the wallet is
not activated, and the owner deferred its testing), so every other entry is "missing" with its reason until a person
records again. The facts file cites each fixture (B009 on Shopping in row PKF-125, B207 on WalletBalance in row
PKF-059), and its section 14 records the sandbox measurements: none, since no call succeeded, the limits met (B009,
B207) and, still open, the two numbers it derives from the times (the PKFare search deadline and the server budget of
`checkout.complete`). The manifest's fields and entry names, the scan's rules, row PKF-125 and section 14's layout and
formulas are Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may
change it. 2026-12-02: accepted with the owner's go for wave 80.

2026-12-15: after the owner's message "PKFare is working, except the wallet functionality. I'll paste the sandbox
credentials, use them and run PKFare record.", the lead ran the recorder again, and X-057 committed the set of
2026-12-15: 27 fixtures, among them four Shopping searches, PrecisePricing, Penalty, three orders through
PreciseBooking, OrderPricing, Ticketing (two orders paid while WalletBalance still answered B207), OrderDetail in
TO_BE_PAID, ISS_PRC, ISSED and CNCL, CancelOrder and ModifyOrderStatus, with the refusals B069 (AncillaryPricing is
offline; PKFare's page says to contact PKFare to enable it), B011, B001, B041, B042 and B207. The manifest names 13
entries still missing, each with its reason: a WalletBalance answer with a balance and the refusal B022 (the wallet;
2027-01-01: still missing in the recorded set, where nothing changed, while since X-076 the fake answers both from the
documented files of `src/documented/`, each standing for its missing entry until a recording replaces it),
an AncillaryPricing answer, B024 (PKFare answered B001), the OrderDetail states not reached, notifications and the
statement sample. The facts file cites each fixture in the rows it shows (rows
PKF-126 to PKF-132 are new), and OBE-108 added the run to section 14: the times of 72 successful calls, the limits met
and the two derived numbers, the search deadline of 8041 ms and the server budget of 20822 ms plus the wallet balance
read, not measured (2026-12-23: 8041 ms was not adopted; OBE-167 fixed PKFare's search deadline at 8200 ms from its
timed runs, provisional until PKFare confirms it; whether 20822 ms is adopted stays open). The owner's answers of 2026-12-15: the scan leaves PKFare's flight and segment ids alone, an item
of an id list only when it equals an id defined in the same answer ("Exempt, cross-checked"), and the recorder's
default OrderDetail path is `/json/orderDetail/v14`, since the page's `V14` answered HTTP 404 ("Fix it now"). Which
file records which entry, rows PKF-126 to PKF-132 and the two numbers are Proposed (lead), made after the owner's
message of 2026-12-15 and named in the lead's report, where the owner may change it. 2026-12-15: accepted with the
owner's go for wave 86, the two numbers as proposals (whether they are adopted stays open). 2026-12-16: OBE-160 did
not start from 8041 ms, whose adoption the go for wave 87 left open: its search deadline starts from the engine's
default, 30 000 ms, and OBE-167 fixes the number (2026-12-23: OBE-167 fixed it at 8200 ms, provisional, from the
slowest PKFare answer of its two counted runs with every answer held 8041 ms, `repo:ota/docs/performance.md` §15). Since X-058 the [[pkfare-fake]] (above) serves this set. The tests
need no credentials and make no call off the machine: the recorder's run against a server of the test on
`127.0.0.1`, and the fake's loopback test only tries the machine's own other addresses, expecting none to connect: each
refuses or gives no answer within 1.5 s (FIX-W86-PKFARE-LOOPBACK, Proposed (lead); 2026-12-16: accepted with the
owner's go for wave 87, and the test passed on GitHub's runner in CI run 49704062896).

2026-12-15 (X-059, merged in wave 86): section 15 of the facts file (`repo:ota/docs/suppliers/pkfare-facts.md`), "Exit
of P1", checks the plan's assumptions A6, A8 and A9 against this set and decides nothing. Of the 21 facts they rest on,
7 hold, in the sandbox only, none does not hold and 14 are still assumed, among them the wallet's balance and the
refusal B022, which balance Ticketing debits, reimbursements, voids and refunds, the hold, an AncillaryPricing answer
with extras (B069) and a reliable mark for low-cost content (2026-12-17: the owner answered question 6, "First release
without low-cost": low-cost content comes in a later release, no offer is flagged low-cost and none is dropped for
lacking a mark; whether AirAsia-type orders get ticket numbers, Q14, stays open for PKFare). A8's "holds" rests on the
plan's own reading of "unticketed" (no Ticketing request sent): CancelOrder released an unpaid order, and refused one
that Ticketing had paid (B042). Its list of what is still assumed (15.5) holds the 37 rows whose status says `assumed`,
15 of them on the money path, each with its question to PKFare in section 13. It answers no open question: whether
PKFare's production answers as the sandbox did is not shown; the fixtures show no reliable mark for low-cost content,
which stays the owner's question (OADR-0020 question 1, ADR-0030 question 6; 2026-12-17: answered, above); (46a) stays
open and no version set is picked (2026-12-16: the owner answered (46a) with the go for wave 87, "build on the recorded
set"; row PKF-124 keeps its status, since an answer of the owner is neither a page nor a fixture, and PKFare's own word
on the set is Q37, whose sending stays open; 2026-12-17: the owner's answer "Draft it, I will send it": the lead drafted
one plain message to PKFare and the owner sends it from their own account; until the owner says it is sent, nothing is
sent (2026-12-25: the message is recorded as sent by the owner's answer "Sent already"; the day it went is not known), and who records after PKFare answers stays open; 2026-12-24: who records is the owner ("I record it myself": the
wallet, B022 and, once PKFare switches it on, AncillaryPricing), who commits the files or hands them to the lead); and
the owner's own parts of A6 (ADR-0030 items 5, 23 and 27)
and decision 12 are not checked. With X-058 and X-059, phase C (P1) of the multi-supplier plan is done. The section's
place and layout, the parts of each assumption, the wording of the verdicts, naming fields of the fixtures that no row
records, and resting A8's verdict on the plan's own reading of "unticketed" are Proposed (lead), made after the owner's
go for wave 86 and named in the wave's report, where the owner may change it. 2026-12-16: accepted with the owner's go
for wave 87.

2026-12-16 (wave 87, two fix tasks outside the plan's hours): FIX-W87-BOOKING-CODE added a dated paragraph at the end of
section 14.4 of the facts file: the offer that the set's three orders booked (solution 1 of the AK search, AK892 from
KUL to DMK, one `solutionId`; PKF-132) has booking code X in Shopping's answer and in both PrecisePricing answers, and
booking code Y in the three PreciseBooking answers, in OrderPricing's and in the five OrderDetail answers. That is
observed, in the sandbox only; why the code changed, and which of the two the airline holds, is not known, and the
paragraph says neither. It is a paragraph, not a row, because a row that names a fixture must be listed in that file's
manifest entry (`manifest.test.ts`), and the manifest is never edited; the `fareType` split in the same answers (PUBLIC
in Shopping's and both PrecisePricing answers, PRIVATE in the three PreciseBooking answers and OrderPricing's) is not
recorded. FIX-W87-FACTS-QUESTIONS added Q39 to Q52 to section 13, each in the group of its topic: they ask PKFare about
what its sandbox showed and its pages do not explain (rows PKF-126 to PKF-132, Penalty's one text, the values of the
ContentSource tags, `fareType`, `category`, `platingCarrier` and OrderDetail's `permitVoid` that no row records, and the
booking code of 14.4), and answer nothing; whether and by whom they, and Q37, are sent to PKFare stays open (2026-12-17:
the owner's answer "Draft it, I will send it": the lead drafted one plain message to PKFare and the owner sends it from
their own account; until the owner says it is sent, nothing is sent (2026-12-25: the message is recorded as sent by the owner's answer "Sent already"; the day it went is not known), and who records after PKFare answers
stays open; 2026-12-18: the draft also holds Q53, below; 2026-12-24: who records is the owner ("I record it myself": the wallet,
B022 and, once PKFare switches it on, AncillaryPricing), who commits the files or hands them to the lead).
Both changes are Proposed (lead), made after the owner's go for wave 87 and named in the wave's report, where the owner
may change it: the paragraph in place of a row and its place, and the fourteen questions, their numbers, groups and
wording. 2026-12-17: accepted with the owner's go for wave 88.

2026-12-18 (the wave-88 records): the facts file gained two rows, both `stated` from PKFare's pages: PKF-133,
PrecisePricing V12's request members (the nine of each segment, the counts, `solutionId`, and the options `cabin`,
`solutionKey`, `brandFare`, `multiTags` and `returnMultiTagPrice`) and its Error Code List: OBE-161 stores the members
that name an offer as its complete price reference, from which OBE-162 builds the request; and PKF-134, PreciseBooking
V8's required passenger members (date of birth, names, nationality, traveller type, sex M or F), the document's
condition (blank when PrecisePricing answers `bookingWithoutCard` 1; an expiry six months after the last flight), B062,
B064, B065 and a contact with no required member, which OBE-163 answers in the checkout's form. The observed part,
`bookingWithoutCard` 1 in both recorded PrecisePricing answers, is a dated sentence of PKF-114, whose fixtures the
manifest already lists for it, since a new row citing them would need a manifest change, which is never made.

2026-12-18 (the wave-89 records): section 13 gained Q53, in "Wallet and key" after Q51 and beside Q25 (the wallet's
debit), after the owner's answer of that day to the lead's question on PKFare's merchant fee, "Ask PKFare about fee". It
asks whether a prepaid buyer's PrecisePricing V12 answer can carry a `merchantFee` other than 0, whether Ticketing's
`orderAmount` then includes it or it comes as `transactionExpense`, whether it is debited from the wallet, and whether
`orderAmount` includes `tktFee` and `platformServiceFee`; the recorded fees are all 0, so the set cannot show it. Like
Q38 to Q52 it is no `assumed` row's question: it asks what the pages leave open about PKF-056 and PKF-057, answers
nothing and changes no row; row PKF-056 and the section's opening gained a dated sentence naming it. The lead's draft of
the message to PKFare on the wallet (B207), AncillaryPricing (B069) and the open questions also holds Q53, so it covers
Q12 to Q14, Q37 and Q39 to Q53. The owner sends it; until the owner says it is sent, nothing is sent (2026-12-25: the message is recorded as sent by the owner's answer "Sent already"; the day it went is not known), and
who records after PKFare answers stays open. OBE-165 built option (A) meanwhile (the merchant fee stays in a PKFare offer's price,
as the offer reader puts it); the choice of (A) or (B) waits for PKFare's answer. The question's wording, its group and
its number are Proposed (lead), made after the owner's go for wave 89 and named in the wave's report, where the owner
may change it. 2026-12-19: accepted with the owner's go for wave 90; the message is still the owner's to send, and
nothing is sent until the owner says so (2026-12-25: the message is recorded as sent by the owner's answer "Sent already"; the day it went is not known). 2026-12-24: the lead's message holds 56 questions since wave 92, when the lead
added Q54 to Q56 (`repo:ota/docs/suppliers/pkfare-facts.md` §13); it is the owner's to send
("Send it now (Recommended)"), from the owner's own account; until the owner says it is sent, nothing is sent, and no
agent sends it. Who records after PKFare answers is the owner ("I record it myself": the wallet, B022 and, once PKFare
switches it on, AncillaryPricing). 2026-12-25: to the lead's question whether the message had been sent (header
"PKFare msg"), the owner chose "Sent already", so the message is recorded as sent, dated by that answer; the day it
went is not known. PKFare's answer, the wallet and AncillaryPricing stay open. 2026-12-26: to the lead's question
whether PKFare had answered the message (header "PKFare reply") the owner chose "Not yet", and to its question on a
reminder (header "Reminder") "(c) I follow up myself": as of 2026-12-26 PKFare has not answered, as far as the owner
said, and the owner follows PKFare up another way; no reminder is drafted. 2026-12-27: to the lead's question whether PKFare had answered the message (header "PKFare reply") the owner chose "Not yet": as of 2026-12-27 PKFare has not answered, as far as the owner said; the owner's "(c) I follow up myself" of 2026-12-26 stands, and no reminder is drafted. In the second dialog of 2026-12-27 (answered at about 08:54 UTC) the owner chose "Not yet" again (header "PKFare reply"): PKFare has still not answered, as far as the owner said; "(c) I follow up myself" stands, and no reminder is drafted. If PKFare switches the wallet on but
B022 cannot be produced, PBE-083, PBE-084, PBE-087 and the five tasks after them (8 tasks) start on the recorded
balance after a new prep of the lead, and X-076 and everything after it wait for B022 (the owner's "(a) Balance alone
starts (Recommended)", header "No B022"). 2026-12-30: outside a dialog of the lead's questions the owner wrote "The
PKFare wallet doesn't work in sandbox environment. Implement the wallet apis and assume them to be correct for now. I'd
recheck them after I move on to product. Continue the waves which were blocked by PKFare wallet functionality." and,
later that day, "ok, continue with wave 99.". As the lead reads it, Proposed (lead), made after the owner's word of
2026-12-30 and named in the wave's report, where the owner may change it: "product" is production; "the wallet apis"
are WalletBalance and Ticketing's refusal B022 for a short balance, which the fake now answers from files written from
PKFare's own pages and marked as documentation, assumed correct until a recording replaces them (ADR-0015's exception of
2026-12-30; the fake's wallet, above); the word is the input that the go for wave 96 of 2026-12-27 ("Go when an input
arrives (Recommended)") waits for, and "Continue the waves" carries it to the waves that the wallet held, from wave
99, the owner's name for the first of them; and "I record it myself" stays who records, now as the owner's recheck
before production. So "X-076 and everything after it wait for the wallet and B022" and the start on the recorded
balance alone no longer hold for the build. 2027-01-01: to
the lead's questions the owner chose "Run the rest, wallet waits (Recommended)" (header "Pilot": the pilot runs
everything else, and its PKFare bookings paid from the wallet wait until PKFare's sandbox wallet works or production is
set up) and "Yes, same as the wallet (Recommended)" (header "Bags, seats": OBE-180 joins the waves, its AncillaryPricing
answer with extras marked as documentation until a recording replaces it, in wave 100). Wave 99 then merged X-076
(`06558f03`, the fake's wallet) and PBE-083 (`b26c6f80`, the platform's PKFare balance gateway, one WalletBalance read,
[[app:platform-api]]), both done, and OBE-170, PBE-084 and OBE-180 are ready. 2027-01-01, for wave 100: to the lead's
questions the owner chose "Add all three files (Recommended)" (header "Wallet check": OBE-170 also changes the shared
supplier interface, with three optional members so that Amadeus and every other caller stay as they are, and the
priced offers' repository, with one read of the stored debit and its own test), "Not active, with reason
(Recommended)" (header "Wallet B207"; the option's text, the lead's, says that when PKFare answers PBE-084's balance
read with B207 the account stays pending verification with the reason "wallet not activated", is never marked as
having invalid credentials and stores no wallet currency, and that a verification after PKFare switches the wallet on
makes it active) and "Keep both docs (Recommended)" (header "PBE-084 docs": PBE-084 updates the platform's
architecture and data-model docs in the same change); no text was typed under Other. 2027-01-02: wave 100 merged
OBE-170 (`96eb3c67`, `c1dea655`, `73f8ca8e` and `c8930cd8`, [[app:ota-api]]: the PKFare adapter's Check payable, one
OrderPricing against the expected debit stored on the re-priced offer with the hold still open and one WalletBalance
read that must cover that debit, tested against the fake's documented answer, and the release of a refused order with
one CancelOrder, the booking failed and the card hold voided), done; PBE-084 and OBE-180 stopped before their merges
and stay todo (PBE-084 on a test outside its Files, OBE-180 with its work not committed when its build ran out of its
session), so "Not active, with reason" and the AncillaryPricing answer with extras are not built yet; OBE-171 is
ready. The word accepts no proposal. PKFare's
answer to the message, whether and when PKFare activates the wallet or AncillaryPricing, and what PKFare does with an
order after B022 stay open, and PKFare's sandbox still answers WalletBalance with B207.

| What to try | Command | What should happen |
|---|---|---|
| The tests | `pnpm --filter @velexis/pkfare-stub test` | 7 files, 83 tests: the recorder against a server of the test on `127.0.0.1`, with made-up ids and keys, the scrubber, the fixture checks and, since X-058, the fake; no real call. Since X-064's order part (2026-12-22) 8 files and 103 tests, with the order side's `orders.test.ts`. Since X-076 (2027-01-01) 10 files and 138 tests, with the wallet's `wallet.test.ts` and the documented answers' `documented.test.ts`, which read only the package's own files. Since FIX-W87-TURBO-INPUTS (2026-12-16) `repo:turbo.json` lists the files outside the package that they read as inputs of `@velexis/pkfare-stub#test` (the facts file, the root `package.json` and `.env.example`, the Amadeus scrubber, and every app's `package.json` and sources), so `pnpm test` re-runs them after such a change instead of replaying a cached pass |
| The fixture checks | `pnpm --filter @velexis/pkfare-stub test fixtures-scan manifest` | No unscrubbed value in any fixture; every file has a manifest entry and a fact that cites it |
| Without credentials | `pnpm pkfare:record WalletBalance` | Exit 1, naming every missing `PKFARE_RECORD_*` variable and never a value |
| In CI | `CI=1 pnpm pkfare:record WalletBalance` | Refused at once (also when `APP_ENV` or `NODE_ENV` is `production`) |
| Another host | `PKFARE_RECORD_BASE_URL` anything but `https://api.pkfare.com` | Refused before any request |
| A request file inside the repository, or one with an `authentication` object | `--request ./x.json` | Refused: the credentials come from the environment only, and the request file stays outside the repository |

`PKFARE_RECORD_SIGNATURE` (`legacy` or `v2`) has no default, because the signature mode of Velexis's Partner ID is
known for the sandbox only: on 2026-12-02 the sandbox accepted `legacy`, while the mode in production and Signature V2
stay unknown (PKF-007 of `repo:ota/docs/suppliers/pkfare-facts.md`). Sandbox credentials only, in your git-ignored
`.env.local`: the host check stops a wrong host, not production credentials.

#### Playwright end-to-end harness (`pnpm test:e2e`)

| [[playwright-project]] | Specs | Base URL | Needs |
|---|---|---|---|
| `portal` | `specs/portal-*.e2e.ts`, `specs/console-*.e2e.ts`, smoke | http://127.0.0.1:3000 | built platform apps; `E2E_WITH_OTA=1` for journeys that provision an OTA |
| `platform-admin` | `specs/admin-*.e2e.ts`, smoke | http://127.0.0.1:3001 | built platform apps |
| `storefront` | `specs/storefront/**` (search, checkout with airline card, account and bookings, two tabs refreshing one session, content pages, a11y, live and domains, the no-supplier journey) | http://127.0.0.1:4173 | `E2E_WITH_OTA=1` |
| `ota-admin` | `specs/ota-admin/**` (SSO and bookings, PNR import, roles, settings effects, live environment, session expiry, reconciliation review, payments, a11y and headers, the no-supplier crawl) | http://127.0.0.1:3002 | `E2E_WITH_OTA=1` |
| `portal-stripe`, `storefront-stripe` | journeys tagged `@stripe` (`storefront-stripe` also runs `specs/ota-admin/payments.e2e.ts`) | 3000 / 4173 | `E2E_STRIPE=1` + test-mode Stripe keys + Stripe CLI; `storefront-stripe` also needs `E2E_WITH_OTA=1` (nightly and on demand) |

The 50 spec files (X-063 added `no-supplier-crawl` and `no-supplier-journey`) are the best step-by-step description of what each UI should do: read the spec before you test a
journey by hand (for example `repo:tools/e2e/specs/portal-signup.e2e.ts` or
`repo:tools/e2e/specs/storefront/checkout-airline-card.e2e.ts`).

#### Reference data (`pnpm db:seed:reference`)

| What to try | Command | What should happen |
|---|---|---|
| Offline check | `node tools/reference-data/scripts/fetch.mjs --check` | Exit 0 |
| Load | `pnpm db:seed:reference` | `reference.loaded` JSON line; second run all zeros |
| Look | `SELECT iata_code, name, city_code, time_zone, is_active FROM reference.airports WHERE iata_code IN ('CDG','LHR','JFK');` | Three active rows with city and IANA zone |
| Sizes | `SELECT count(*) FROM reference.airports;` | About 11 085 rows (≥ 8 000 required); cities ≈ 10 045, airlines ≈ 1 121, countries 250, currencies 307, time zones 599, aircraft 477 |

#### CI checks, plan-lint, perf, dev

| Command | What it checks / does | Expected |
|---|---|---|
| `pnpm plan:lint` | The three task plans (`### ID · Title` blocks, fields, done markers ` ✅`, dependencies, cycles) | `ERRORS: 0`, summary blocks |
| `node tools/plan-lint/plan-lint.mjs --remaining` | Ready tasks of the lowest open milestone, critical path first; while M7 has open tasks and is not that milestone, a second block with M7's ready and waiting tasks (X-053), never M8's | A short list or `remaining: none, every task is done` |
| `node tools/ci/check-package-json.mjs` | Exact versions, test packages dev-only, packages never depend on apps, actions pinned to SHAs | Silent, exit 0 |
| `node tools/ci/check-no-hardcoded-hosts.mjs` | No `localhost`, `127.0.0.1`, `:5432`, `:6379` in app/package code | Exit 0 |
| `node tools/ci/check-pci-refs.mjs` | Every reference of `ota/docs/pci/*.md` still points at its line | `… references checked, 0 problems` |
| `node tools/ci/gcp-deployment.test.mjs --refs` | Since X-077 (2026-12-28): every source note of the Google Cloud guide `repo:deploy/gcp-deployment/index.html` still has its piece on its cited lines; `--refs --fix [--dry-run]` moves the line numbers, with `CHECK` and `CANNOT PLACE` as `fix-pci-refs.mjs` prints them. Run by every task that changes a file the page cites and by the wave integrator after the merges, never by CI. The minimal guide `repo:deploy/gcp-deployment/gcp-minimal.html` (since X-078, 2026-12-29) cites files, never lines, and needs no such command | `… notes checked, 0 problems` |
| `node tools/perf/platform-smoke.mjs --help` | The platform performance smoke test (scratch stack only) | Usage text |
| `node tools/perf/unit-node-options.mjs deploy/systemd/velexis-platform-api.service` | Heap flags systemd gives a unit | `--max-old-space-size=640 --max-semi-space-size=16` |
| `pnpm dev:keys` | Local key files | `kept` for every existing file |
| `bash tools/dev/stripe-listen.sh` | Stripe CLI forwarding to the local APIs (needs your Stripe test login) | Prints the `whsec_` lines for `.env.local` |

## How to …

### Half A

#### … add a migration and see it applied

1. Write the next numbered file with its phase header (`-- velexis:phase expand`), never touching a merged file.
2. `pnpm db:migrate` (or `pnpm db:migrate:tenants` for the tenant set), then `pnpm db:codegen`.
3. Check the ledger: `SELECT id, phase, status, execution_ms FROM platform.schema_migrations ORDER BY id;`
4. Commit the file with the regenerated `packages/db/src/generated/*.ts`.

```diagram
flow-add-migration
```

#### … add an error code or change an API shape

```diagram
flow-change-contract
```

#### … add a sensitive field to the logs' redaction

```diagram
flow-add-redaction
```

#### … rotate the master key (KEK)

```diagram
flow-rotate-kek
```

#### … run the tests

```diagram
flow-run-tests
```

### Half B

#### … run the end-to-end journeys

```diagram
flow-run-e2e
```

#### … record a new Amadeus fixture

```diagram
flow-record-fixture
```

#### … record a PKFare fixture

1. Put your own PKFare **sandbox** credentials in the git-ignored `.env.local` (root or `tools/pkfare-stub`):
   `PKFARE_RECORD_SIGNATURE`, `PKFARE_RECORD_PARTNER_ID`, `PKFARE_RECORD_BASE_URL=https://api.pkfare.com`, and
   `PKFARE_RECORD_KEY` (legacy) or `PKFARE_RECORD_KEY_ID` + `PKFARE_RECORD_SECRET` (v2). Never on a command line,
   never in a committed file.
2. Write the request body, without its `authentication` object, to a JSON file outside the repository.
3. Run `pnpm pkfare:record <operation> --request <file> [--scenario <name>] [--set <n>]`, for example
   `pnpm pkfare:record Shopping --request ~/pkfare/shopping.json`.
4. Expect the operation, the host, the mode, the status, PKFare's error code, the duration, the counts of kept and
   scrubbed values and the file `tools/pkfare-stub/fixtures/<folder>/<scenario>.json`, and never a credential, a
   signature, a header or a body. A credential, a signature, a document number or a card number found in the answer
   stops it (exit 1, nothing written) and names where, never the value.
5. Read the file before you commit it. Add its entry to `tools/pkfare-stub/fixtures/manifest.json`, cite it in the rows of
   the facts file it shows, and run `pnpm --filter @velexis/pkfare-stub test fixtures-scan manifest`
   (`repo:tools/pkfare-stub/fixtures/README.md`).

#### … fix or refresh reference data

```diagram
flow-reference-data
```

#### … run CI's checks before pushing

```diagram
flow-ci-locally
```

#### … measure the platform API's performance

```diagram
flow-perf-smoke
```

## Roles and permissions

PostgreSQL roles are where these packages enforce tenancy (ADR-0004). Logins below are development values.

| Role (dev password) | Used by | May | Must fail (what you should see) |
|---|---|---|---|
| `velexis_migrator` (`dev_migrator`) | `migrate.js`, `db:codegen`, e2e harness | DDL on `platform` and `reference`; reads `platform.tenants` | — |
| `velexis_provisioner` (`dev_provisioner`) | OTA worker provisioning; runner via `SET LOCAL ROLE` | Owns `tenant_<key>` schemas | `INSERT INTO platform.…` → `permission denied` |
| `velexis_platform_app` (`dev_platform`) | Platform API/worker, reference loader | DML on `platform` and `reference` | Any `tenant_<key>` table → `permission denied for schema` |
| `velexis_ota_app` (`dev_ota`) | OTA API/worker | DML in tenant schemas (default privileges), SELECT on `reference` and listed platform tables | Unqualified query outside `tenantTx` → `relation … does not exist`; reference write → `42501` |
| `velexis_test_admin` (`dev_test_admin`) | `@velexis/testing`, e2e, codegen, perf (local/CI only) | `CREATEDB`, member of `velexis_migrator` | Never exists on the VM |

Who may run what: anyone may run tests and checks locally; only a developer records stub fixtures or refreshes
reference data (both refuse in CI or production); only the operator rotates keys on the VM.

## Bug-hunting checklist

```bug-hunt
**Tenancy isolation (`tenantTx`).** In `psql` as `velexis_ota_app`, `SHOW search_path` must be `pg_catalog`. Every
tenant schema must be owned by the provisioner:
`SELECT nspname, pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname LIKE 'tenant\_%';` → `velexis_provisioner`.
A `SearchPathLeakError` in an OTA log means some code ran a session-level `SET search_path` on the pool — a real bug.
Note the OTA backend's own `tenantTx` wrapper uses a 15 s statement timeout, not the package default of 5 s.
```

```bug-hunt
**Migrations and ledgers.** Compare files and ledgers:
`SELECT id, status, checksum FROM platform.schema_migrations ORDER BY id;` (expect 0001–0010 and
`R__ota_read_access`), `SELECT id FROM reference.schema_migrations;` (0001_baseline),
`SELECT id, status FROM tenant_demo.schema_migrations ORDER BY id;` (0001–0005 and 0007–0012; 0006 is reserved for
OBE-105). Every tenant schema should be at the same last id. A `status` other than `applied`, or an exit code `2` (checksum mismatch: someone edited a merged file),
is a finding. `platform.tenant_schema_migrations` is written by the platform worker from events, not by the runner:
if it lags behind the tenant ledgers, check the `platform-tenant-events` queue.
```

```bug-hunt
**A missing migrations folder is refused.** `migrate.js` answers a `--dir` that does not exist with exit 1 before it
reads the configuration or connects (`migrate: the platform migrations folder <dir> does not exist; nothing was applied
(check --dir)`, then the usage). `velexis-deploy` refuses a release with the migration CLI that lacks
`migrations/platform`, `migrations/reference` or `migrations/tenant` (a symbolic link counts as missing) before
anything changes, and `pack-release.sh` fails on a missing set folder. Try it:
`node packages/db/dist/cli/migrate.js platform --dir /tmp/nope; echo $?` prints `1`.
```

```bug-hunt
**Encryption.** Every `*_ciphertext` row must have an `encryption_key_id` (`SELECT count(*) FROM
platform.supplier_connections WHERE client_secret_ciphertext IS NOT NULL AND encryption_key_id IS NULL;` → 0; same for
`platform.accounts.mfa_secret_ciphertext`, `platform.amadeus_accounts`, `platform.supplier_accounts` (its key and its Signature V2 secret share one key id), `platform.payment_provider_connections`,
`platform.credential_submissions`, `platform.provisioning_jobs.reveal_encryption_key_id`, tenant `checkout_travelers`,
`booking_travelers`, `saved_travelers`, `saved_traveler_documents`, `notifications`). Copying a ciphertext to another
row must make it undecryptable (AAD). A decryption failure must never say why.
```

```bug-hunt
**Logs and persisted payloads.** `journalctl`/`test-results/stack/*.log` lines must never contain a card number,
CVC, password, token, `Authorization`/`Cookie` header, IBAN or MFA code; a 13–19 digit run is a red flag. Check
stored copies too: `SELECT order_snapshot FROM tenant_demo.bookings ORDER BY created_at DESC LIMIT 1;` and
`tenant_demo.supplier_requests`, `staff_actions`, `idempotency_keys`, `payment_events`, `notifications` — card
numbers must be last-4 only, CVC absent, holder and expiry dropped.
```

```bug-hunt
**Error envelopes.** Every API error body must have exactly `code`, `message`, `status`, `requestId` (+ optional
`details`, `fieldErrors`, `supplier`), the HTTP status must equal `status`, and `fieldErrors` may appear only for
`VALIDATION_FAILED`, `TRAVELER_DATA_INVALID`, `CONTACT_DATA_INVALID`, `CHECKOUT_INCOMPLETE`,
`EMAIL_ALREADY_REGISTERED`, `PASSWORD_TOO_WEAK`, `CURRENT_PASSWORD_INCORRECT`. A `500` must never echo an input value
or a stack. The portal and admins map codes to text: an unknown code showing raw (`SOME_CODE`) is a UI bug.
```

```bug-hunt
**Money and time types.** `numeric` and `int8` come back as **strings** ("12.30"), `timestamptz` as `Date`. A
price shown as `12.3`, `12.299999` or `NaN`, or a time off by the server's offset, usually means code converted a
string with `Number()` or formatted a `Date` in local time.
```

```bug-hunt
**Reference data.** Type a city in the storefront search (the OTA API answers from `reference.*` through
`GET /v1/reference/locations`): the suggestion order should follow `search_rank`, closed airports
(`is_active = false`) should not be offered, and a code removed from the snapshot must stay readable for old bookings. `SELECT code, is_active FROM reference.currencies WHERE code IN ('EUR','USD','XTS');` → XTS inactive.
Airlines spanning several countries have `country_code` NULL by design.
```

```bug-hunt
**Queues and cache events.** BullMQ keys are `vx:<queue>:…`: `REDISCLI_AUTH=dev_redis redis-cli --scan --pattern
'vx:ota-tenant-ops:*' | head`. A job id of a provisioning dispatch looks like `job_…-<attempt>`. Watch cache
invalidation with `REDISCLI_AUTH=dev_redis redis-cli SUBSCRIBE vx:invalidate` while you change a tenant, domain or API
key in the portal: one message per change with `v` (1), `type` and only the identifying field of that type (`id` for
`tenant`, `amadeus_account`, `supplier_account` and `supply_source`, `hostname`, `prefix`, `tenantId` for `connection`,
`accountId` (+ `tenantId` for `membership`), `code` for `plan`, `supplierId` and `environment` for `supplier`); never a
name, an e-mail or a secret. The field names of the supply registry's three events (X-061) are Proposed (lead), made
after the owner's go for wave 73 and named in the wave's report, where the owner may change it. 2026-11-29: accepted
with the owner's go for wave 74 ("keep the proposals"). Since PBE-080, `adminRotateSupplyId` publishes
`supply_source`; since PBE-081 the global switch of a supplier publishes `supplier` and the stop of a Velexis source
`supply_source`; no mutation publishes `supplier_account` yet. Since PBE-089 the platform admin's three supply-rule
writes (create, change, switch; not the list) publish `supply_rule` with the rule's `id`, and since PBE-088 the OTA
API deletes the cached rules of every tenant for it (`supply:rules:*`, by SCAN).
```

```bug-hunt
**Test harness hygiene.** After tests: no `velexis_test_%`, `velexis_e2e_%`, `velexis_codegen_%` or
`velexis_dbtest_%` databases left (`SELECT datname FROM pg_database WHERE datname ~ '^velexis_(test|e2e|codegen|dbtest)_';`).
The e2e stack empties Redis database 15 (`E2E_REDIS_DB`) at start and end. `useRedis` gives worker n database
`1 + n % 15`, so only a run with 14 or more workers reaches 15; today the backends' integration configs run one file at
a time and `@velexis/testing` four, so the ranges do not meet. Mailpit is shared: tests must use `uniqueEmail` and never
`clear()`.
```

```bug-hunt
**Amadeus stub realism.** A request the real Amadeus would reject must be rejected by the stub too (unknown body
field on pricing/booking → `400` 4926 naming `/data/…`). If the OTA backend shows "sold out" or a price change, check
whether an `X-Stub-Scenario` header (forwarded outside production) or a `setDefaultScenario` caused it:
`stub.requests()` shows the scenario of each request. A restarted stub forgets every order and token.
```

```bug-hunt
**Signed URLs.** A document link must stop working after its `exp` (5 minutes), with any changed character, and with
any extra query parameter — always the same `403`, never a hint of why.
```

## Troubleshooting

| Problem | Cause | Fix |
|---|---|---|
| `ConfigError: … is required but missing` | `.env.local` missing a value | Compare with `.env.example`; set it in `<app>/.env.local` |
| `… must name a valid key file …` | Key file missing or mode not 0400/0600 | `pnpm dev:keys` |
| `relation "bookings" does not exist` | Tenant query outside `tenantTx` | Use the OTA `TenantTx.run` / `tenantTx`; never set `search_path` |
| `SearchPathLeakError` | A session-level `SET search_path` on a pooled connection | Find and remove it (CI guards grep for it outside `packages/db`) |
| `InvalidTenantSchemaError` | Schema name not `tenant_<2–40 chars>` | Use the resolved tenant's `schema_name` |
| `migrate.js` exit 2 | A merged migration file was edited | Restore it; put the change in a new file |
| `migrate.js tenants` exit 3 | More than 10 % of schemas failed | Read the report's `failed[]` (file, SQLSTATE) |
| `permission denied for table …` as the OTA role | Read grant missing | `pnpm db:migrate` (re-applies `R__ota_read_access.sql`) |
| Stale types after a contract or migration change | Generated files not rebuilt | `pnpm contracts:generate`, `pnpm db:codegen`, `pnpm build` |
| Integration tests hang | PostgreSQL/Redis/Mailpit down or `TEST_DATABASE_ADMIN_URL` wrong | `pg_isready`, `REDISCLI_AUTH=dev_redis redis-cli ping`, Mailpit at :8025 |
| `MailpitError … ECONNREFUSED` | Mailpit not running | `mailpit --smtp 127.0.0.1:1025 --listen 127.0.0.1:8025` |
| `port 3000 (portal) is in use` (e2e) | `pnpm dev` or another run | Stop it; one e2e run per machine |
| `Project(s) "storefront" not found` | Project needs the OTA stack | `E2E_WITH_OTA=1 pnpm test:e2e -- --project=storefront` |
| Stub `401` 38190 | Token from another/restarted stub | Request a new token |
| Stub `400` 90001 | Misspelt `X-Stub-Scenario` | Use a name from the list above |
| PKFare fake `401` `signature-refused` | The client's partner id and key are not the fake's | Give the client `FAKE_PARTNER_ID` and `FAKE_PARTNER_KEY` of `@velexis/pkfare-stub` as its account's partner id and key |
| PKFare fake `404` `unknown-path` on a PKFare path | Another version's path, or a path no file of the set recorded | Call the recorded path the message names; another version set means recording again |
| `port 4950 (pkfare-stub) is in use` (e2e with `E2E_WITH_OTA=1`) | A `pnpm stub:pkfare` of your own | Stop it; the stack starts its own fake |
| `[X-058 AC4]` of `tools/pkfare-stub/test/cli.test.ts` fails after a change to an app | An app's `package.json` lists `@velexis/pkfare-stub` among its dependencies, or a file under its `src`, `test`, `app` or `lib` (a comment included) names it; since FIX-W87-TURBO-INPUTS every app change re-runs the check instead of replaying a cached pass | Start the fake through `@velexis/testing/pkfare` and never name the fake's package in an app |
| `pkfare-stub: tools/pkfare-stub/dist/cli.js` among the apps that are not built (e2e) | `E2E_WITH_OTA=1` needs the fake's build, which `pnpm test:e2e`'s `build:tools` does not make | `pnpm --filter @velexis/pkfare-stub build` (or `pnpm build`) |
| `reference.load_failed` with `42501` | Loader ran as `velexis_ota_app` | `DATABASE_URL` must be the platform role |
| `fetch.mjs --check` fails on SHA-256 | A CSV was edited by hand | Revert; use `data/overrides.csv` |
