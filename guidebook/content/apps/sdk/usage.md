---
id: usage
title: JS SDK (@velexis/ota-sdk) — usage guide
summary: How to try the OTA booking API's JavaScript client in its three session modes, every namespace and command, what each should do, and what to check in the database, Redis, cookies and Mailpit when hunting bugs.
---

## What it is

`@velexis/ota-sdk` (`repo:ota/sdk`) is the [[velexis-sdk|JavaScript client]] of the OTA booking API: vanilla ES2022
modules with JSDoc types and **no runtime dependencies**, one method per OpenAPI operation that has an
[[x-sdk-method]] (130 methods in 8 namespaces: 96 from the frozen [[contract-declarations]] plus 34
[[mvp-addition|MVP additions]]). It has no screens, no server and no tables of its own: it runs inside its callers and
talks only to the [[app:ota-api]]. Every row it causes to change is written by the API.

```diagram
neighbours
```

Who uses it, and how ([[cookie-mode]], [[token-mode]], [[server-mode]] are chosen once, when the client is created):

| Caller | Mode | Client options | Credentials on the wire | Code |
|---|---|---|---|---|
| Hosted [[app:storefront]] (browser) | cookie | `{ baseUrl: "/api", session: "cookie" }` | Session cookies + `X-CSRF-Token`; Caddy adds the [[edge-caller]] credential | `repo:ota/frontend/src/lib/client.js` |
| Third-party browser app | token | `{ publishableKey: "pk_…", baseUrl }` (+ tokens) | `X-Api-Key: pk_…`, `Authorization: Bearer`, `X-Booking-Token`; `credentials: "omit"` | build-your-own-frontend guide |
| Third-party server / custom console | server | `{ secretKey: "sk_…", baseUrl, endUser }` (+ tokens per request) | `X-Api-Key: sk_…`, Bearer, `X-Velexis-End-User-IP` / `-Agent` | `repo:ota/sdk/test/smoke/server-mode.smoke.test.js` |
| [[app:ota-admin]] server | server, staff | `{ secretKey: OTA_ADMIN_SERVICE_KEY, sessionKind: "staff", environment, accessToken }` | [[service-key]], [[staff-session|staff]] Bearer, [[x-velexis-environment]] | `repo:ota/admin/src/lib/velexis.ts` |

Status (2026-11-20): version **1.0.0 prepared but not published**. `package.json` is `"private": true` with licence
`UNLICENSED`; the npm publish workflow is a draft waiting for the owner's approval
(`repo:ota/sdk/release/sdk-publish.draft.yml`). Inside the monorepo the storefront and the OTA admin use it as
`workspace:*`. The changelog's section 1.1.0 (unreleased; `VERSION` stays `1.0.0` until it ships) gathers the minor changes of
the multi-supplier work: since the wave-80 records `FlightOffer.source` as the content type (OBE-153) and
`BookingRecordLocator.kind` (OBE-154), and since the wave-81 records the optional `BookingTicketing.ticketless` and the
template key `booking.confirmed_ticketless` of a [[ticketless-booking]] (OBE-186), and since the wave-82 records the
changed meaning of the three `flightOfferId` members of a booking a Velexis source supplies (the offer's position in the
order, OBE-217; the types do not change), and since the wave-83 records the optional `Checkout.paymentMethods` and
`checkout.createPayment`'s `403 FEATURE_DISABLED` for a method outside it (OBE-155), `checkout.complete`'s `422`
reason `offer_not_bookable` (OBE-144; the `@throws` of `complete` in `ota/sdk/src/namespaces/checkout.js` does not name
it yet, and SDK-021 did not hold that file, so it stays an open point), the reason value
`not_supported` of both allowed-actions lists (OBE-156) and the console scope of a Velexis source (OBE-152), and since OBE-187 (wave 84) the template key
`booking.ticketing_problem` (the traveller's e-mail of a paid booking without a ticket yet), and since SDK-021 (wave 84,
2026-12-12) the rest of phase G's changes: the optional `supplyId` and the console's `supplyLabel` (OBE-148), customer
answers of a Velexis source that name no supplier (OBE-150), error texts that say "the supplier" (OBE-151), the console's
refusals for an OTA without an Amadeus connection of its own (OBE-149), the console booking answers of a Velexis source
(FIX-W84-CONSOLE) and the changed meanings of Annex A rule 4.2, and since OBE-185 (wave 84, 2026-12-12) the optional neutral
extras list `extras` of the new `ExtraOption` on `AncillaryCatalogue` (answered by `flights.getAncillaries` and a
priced offer's `ancillaryCatalogue`) and on `BookingAncillaryOptions` (which no handler answers before OBE-213, M8) with
the changed meaning of today's four extras lists, empty for a source Velexis supplies (Annex A rule 3.4), and since
OBE-188 (wave 92, 2026-12-22; the CHANGELOG's line since the wave-92 records of 2026-12-23) `SupplierIssue.provider`
(`error.supplier`, console scope only) no longer a closed list, `amadeus` today with new values possible later, which
code treats as opaque, and its new optional text member `providerCode` (an opened response enumeration and a new
response member, Annex A rule 4.1; every answer today still gives `amadeus` and no `providerCode`); the SDK's
methods do not change (`repo:ota/sdk/CHANGELOG.md`; `repo:ota/docs/api-changes.md` §10 for SDK-021's rows of the customer API (its console rows are §11 of
`repo:ota/docs/api-changes-console-and-internal.md`) and §11 for OBE-185's, by the owner's answer 14 of 2026-12-12, since SDK-021 merged before OBE-185 by a slip in the run order; §12 for OBE-188's). The
build-your-own-frontend guide's §14 explains these changes to integrators
(`repo:ota/frontend/docs/build-your-own-frontend.md`; its extras bullet has a dated update of 2026-12-12 for OBE-185).
SDK-021 landed its steps 2 to 6 only, by the owner's answer 4 of 2026-12-10, and its sentences gated on counsel's
wording went to the block SDK-022. Since SDK-022 (wave 85, 2026-12-13) §14 has counsel's wording for integrators,
relayed by the owner on 2026-12-13 (the owner's answer 7), word for word but for counsel's "it's", which became "its"
(answer 8). Its first sentence, "Velexis does not name the supplier behind its offers and bookings.", opens §14.2, and
its second, "An OTA can provide a booking ID to Velexis and ask for its supplier over an email.", is the new §14.4
"Asking which supplier served a booking". One technical line follows it, on what to send (the booking's `reference`, its `supplyId` and the date it was
booked; answer 10), which is not legal wording and does not restate counsel's. §14.4 names no e-mail address yet, as
Velexis has no support mailbox (answer 9). §14's technical sentences about suppliers are kept, and SDK-022 left the
SDK's README §9 and its changelog as they were (no method or type changes). This answers ADR-0030 question 19 in its
integrator-wording part only. The place of both sentences, §14.4's number and title, its technical line's words, the
§14 introduction's clause that names §14.4 and leaving the README and the changelog as they are are Proposed (lead),
made after the owner's go for wave 85 and named in the wave's report, where the owner may change it. 2026-12-15:
accepted with the owner's go for wave 86. Open points, named in the wave's report,
for the owner: the support address; how an OTA asks, "over an email" as counsel's sentence says or on the portal's
Suppliers page as the multi-supplier plan's §4.14, PADR-0021 item 10, the privacy pack's disclosure procedure and the
platform task PBE-100 (not built) say; which id, counsel's "booking ID" against the technical line's `reference` and
the contract's `Booking.id`; and question 19's other parts (counsel's date and written source, Velexis's own role,
what "on request" covers, the traveller notice, the OTA terms clause, the wording for sending a stored answer by
hand). SDK-021's chapter place and words, the four sentences of §6, §7.1, §7.3 and §13 that now say "the OTA's supply
sources", the sections' layout and the dated FIX-W84-CONSOLE sentences are Proposed (lead), made after the owner's go
for wave 84 and named in the wave's report, where the owner may change it. 2026-12-13: accepted with the owner's go for
wave 85.

```note
The repository's `docs/velexis-sdk/` folder is the original **reference design** (contract `.d.ts`, guides B1–B4 and a
Next.js example). The example imports `@velexis/ota-sdk/next` and `@velexis/ota-sdk/react`, which are **deferred**
(post-MVP): they do not exist in `ota/sdk`. For a working custom storefront follow
`repo:ota/frontend/docs/build-your-own-frontend.md` instead.
```

## Before you start

The SDK needs nothing running for its own checks. To try it against a real API you need the OTA stack of
[[app:ota-api]] (PostgreSQL, Redis, Mailpit, the [[amadeus-stub]], both [[dev-seed]] commands) — see
[[journey:run-the-stack]].

```try
command: pnpm --filter @velexis/api-types build
command: pnpm --filter @velexis/ota-sdk typecheck && pnpm --filter @velexis/ota-sdk test
command: pnpm --filter @velexis/ota-sdk build
expect: Unit + contract tests green; dist/velexis-sdk.mjs, dist/velexis-sdk.iife.js and dist/types/; the size check prints about 15.8 KB min+gzip (budget 25 KB)
```

```try
command: pnpm --filter @velexis/ota-backend dev:seed
command: SDK_SMOKE_PUBLISHABLE_KEY=pk_test_… SDK_SMOKE_SECRET_KEY=sk_test_… SDK_SMOKE_CONSOLE_KEY=sk_test_… SDK_SMOKE_OWN_CONSOLE_KEY=sk_test_… pnpm --filter @velexis/ota-sdk test:smoke
url: http://127.0.0.1:4000/health/live
expect: Both smoke files pass against the demo OTA (tenant_demo), the second test OTA (tenant_demoown, for the raw Amadeus reads) and the Amadeus stub
```

Development data (development only):

| What | Where | Notes |
|---|---|---|
| Three test keys of the [[demo-ota]] | printed **once** by `pnpm --filter @velexis/ota-backend dev:seed` (`repo:ota/backend/src/dev/dev-seed.command.ts`) | `Publishable test key` (`pk_test_…`, no allowed origins), `Secret test key` (`sk_test_…`, scope `storefront`), `Console automation test key` (`sk_test_…`, scopes `console:automation`, `amadeus:read`) |
| Console key of the second test OTA `demoown` (since X-055) | printed **once** by the same `dev:seed` as `Own Amadeus console automation test key` | `sk_test_…`, the same scopes; the smoke test's raw Amadeus reads (`SDK_SMOKE_OWN_CONSOLE_KEY`) |
| OTA admin service key | `ota/admin/.env.example` and `ota/backend/.env.example`: `OTA_ADMIN_SERVICE_KEY=sk_dev_ota_admin_service_key_change_me` | Development only; only the OTA admin's server uses it |
| Smoke settings | `OTA_API_URL` (default `http://127.0.0.1:4000`), `SDK_SMOKE_*`, `REDIS_URL`, `DATABASE_MIGRATOR_URL` | Read by `repo:ota/sdk/test/smoke/smoke-env.js` from the environment, then `.env.local` of `ota/sdk` and the root; never printed |

A browser page on another origin needs a publishable key whose **allowed origins** list that origin (create one in
the [[app:portal]], API keys page): the seeded `pk_test_` key has none, so it only works from Node.js (no `Origin`).

## Tour

A library has no screens; its "areas" are the namespaces of a client and the package scripts. Every method takes
`(params, options?)`; `options` are the [[request-options|RequestOptions]] (`signal`, `idempotencyKey`,
`timeoutMs`, `headers`, `accessToken`, `bookingToken`, `locale`, `currency`, `next`, `cache`, `endUser`, `host`).

### Namespaces

| Namespace | Methods (deferred) | File | What to try | What should happen | Tables the API touches |
|---|---|---|---|---|---|
| `storefront` | 4 (`resolve`) | `repo:ota/sdk/src/namespaces/storefront.js` | `storefront.get()`, `get({ locale: "fr" })`, `listPages()`, `getPage({ slug })`, `resolve({ host })` | `StorefrontConfig` (name, branding, locales, currencies, features, `legal.termsVersion`, payment public config); `locale` becomes `Accept-Language`; pages `{ data: [...] }`; `resolve` → `ServerError 501 NOT_IMPLEMENTED`. No `cache: "no-store"` by default (cacheable) | `storefront_settings`, `storefront_assets`, `storefront_pages` |
| `reference` | 6 | `repo:ota/sdk/src/namespaces/reference.js` | `reference.locations.search({ keyword: "par", limit: 3 })`, `airports.get({ iataCode: "CDG" })`, `airlines.list()`, `countries.list()`, `currencies.list()` | Lists resolve as a [[cursor-pagination|Page]] (`data`, `page.nextCursor`, `next()`, `for await`); `PAR` (city) first for "par" | `reference.*` (shared, read-only) |
| `flights` | 10 (`availability`) | `repo:ota/sdk/src/namespaces/flights.js` | `search` → `listResults({ searchId, sort, stops, limit })` → `getOffer` → `upsell` → `price({ offerIds })` → `getPricedOffer`, `getAncillaries`, `getFareRules` | `srch_…` (201; `resultOptions.async` answers `403 FEATURE_DISABLED` in the MVP), `prc_…` active; `PriceChangedError` carries `newPrice`, `oldPrice`, `pricedOfferId`. 60 s timeout for `search`, `upsell`, `price`; `availability` is console-scoped and deferred | `flight_searches`, `flight_offers`, `offer_upsells`, `priced_offers`, `supplier_requests`, `idempotency_keys` |
| `checkout` | 11 | `repo:ota/sdk/src/namespaces/checkout.js` | `create({ pricedOfferId })`, `setTravelers` / `setContacts` / `setAncillaries` / `setRemarks` (optional `ifMatch`), `createPayment`, `updatePayment`, `getPayment`, `complete`, `completeWithAirlineCard` | `chk_…` open (guest when no customer token); `complete` 90 s, retried only with the same [[idempotency-key]]; `completeWithAirlineCard` is hosted-storefront only, never retried, errors scrubbed of the card | `checkouts`, `checkout_*`, `payments`, `payment_events`, `bookings`, `booking_*`, `booking_access_tokens`, `idempotency_keys` |
| `bookings` | 14 (`addAncillaries`, `createPayment`, `getAncillaries`) | `repo:ota/sdk/src/namespaces/bookings.js` | `list({ timeframe })`, `get`, `lookup({ bookingReference, lastName })`, `update({ ifMatch })`, `quoteCancellation`, `cancel({ ifMatch })`, `getFareRules`, `listDocuments`, `getDocumentDownloadUrl`, `listEvents`, `getTicketingStatus` | `update`, `cancel`, `addAncillaries` without `ifMatch` → `TypeError` before any request; `lookup` resolves `bookingToken: null` in cookie mode; guest calls send the [[guest-token]] as `options.bookingToken` (`X-Booking-Token`) | `bookings`, `booking_*`, `booking_access_tokens`, `payments`, `refunds`, `notifications` |
| `auth` | 10 | `repo:ota/sdk/src/namespaces/auth.js` | `signUp`, `verifyEmail`, `resendVerification`, `signIn`, `refresh`, `signOut`, `requestPasswordReset`, `resetPassword`, `changePassword`, `getSession` | Token/server mode: `signIn` / `refresh` / `changePassword` results become the client's session ([[session-result]]). Cookie mode: results come back **without** `accessToken` / `refreshToken`, `signUp` / `resetPassword` with `session: null`; `refreshToken` in `refresh` / `signOut` params → `TypeError` | `customers`, `customer_identities`, `customer_sessions`, `customer_password_resets`, `notifications` (e-mails) |
| `account` | 12 (9: `preferences.*`, `savedTravelers.*`, `dataExports.*`) | `repo:ota/sdk/src/namespaces/account.js` | `get`, `update({ ifMatch, … })`, `delete`, any deferred method | `update()` without `ifMatch` → `TypeError` naming "the account version"; deferred → `501 NOT_IMPLEMENTED` (`retryable: false`) | `customers`, `customer_consents`, `customer_sessions`, deletion fan-out |
| `console` | 63 (5: `bookings.create`, 4 raw Amadeus writes) | `repo:ota/sdk/src/namespaces/console.js` | `auth.signIn({ grantType: "portal_token", portalToken })` ([[portal-token]]), `auth.me`, `bookings.list/get/findByRecordLocator/retrieve/import/patch/issue/cancel/closeReview/listOpenCases/resync/addNote` (`listOpenCases` since OBE-176), `queues.*`, `customers.*`, `supplierRequests.list`, `amadeus.*`, `settings.*` (25), `payments.*` (4) | Needs a secret key not scoped `storefront` (else `403 SCOPE_NOT_ALLOWED`) and a staff token or a [[console-automation-key]]; with `environment` every call carries `X-Velexis-Environment`; `findByRecordLocator` / `getFlightOrderByReference` default `originSystemCode: "GDS"`; `settings.assets.upload` sends `multipart/form-data` | `bookings`, `staff_actions`, `supplier_requests`, `queue_snapshots`, `markup_rules`, `fee_rules`, `storefront_*`, `notification_templates`, `payments`, `refunds` |

The client itself also offers `withOptions(overrides)` (a derived client in the same [[client-family]]) and
`request(method, path, init)` (the [[request-escape-hatch]] for any `/v1/…` path). All 130 operations with their HTTP
method and path are in this app's facts card (endpoints).

### Package scripts

Run as `pnpm --filter @velexis/ota-sdk <script>` (`repo:ota/sdk/package.json`):

| Script | Does | Expect |
|---|---|---|
| `generate` | `scripts/generate-operations.mjs`: OpenAPI → `src/internal/operations.js` + `test/contract/methods.generated.ts` | No diff on a clean tree (CI fails on a stale table) |
| `typecheck` | `tsc -p tsconfig.json` over `src/**/*.js` ([[jsdoc-types]]) | Exit 0 |
| `test` | Vitest: `test/unit/**`, `test/contract/**` (fake fetch, no network) | Green; includes parity, `@throws`, bundle and pack tests |
| `test:contract` | Declaration build + `tsc -p test/contract/tsconfig.json` | Exit 0 (run `build` again before packing) |
| `test:smoke` | [[sdk-smoke-tests]] against `OTA_API_URL` | Both files pass; fails fast with what to start when the API is down |
| `build` | `scripts/build.mjs` (esbuild ESM + IIFE, declarations, API types copy) then `scripts/check-size.mjs` | `dist/…`; fails above the 25 KB [[size-budget]] |
| `lint` | ESLint | No errors |
| `clean` | Removes `dist` and `coverage` | — |

## How to …

### Check the SDK offline

```diagram
flow-offline-checks
```

### Run the smoke tests against the local stack

```diagram
flow-smoke-tests
```

### Try token mode from a browser page

```diagram
flow-token-mode-browser
```

### Use server mode from a Node.js script

```diagram
flow-server-mode
```

### Watch cookie mode in the hosted storefront

```diagram
flow-cookie-mode-storefront
```

### Add or change an operation

```diagram
flow-add-operation
```

### Review and release 1.0.0 (owner)

After 1.0.0 every version is published with npm [[trusted-publishing]] only.

```diagram
flow-release
```

## Roles and permissions

The SDK enforces only what it can check locally; everything else is the API's decision and comes back as a typed
error ([[velexis-error]]).

| Who | Can | Refused locally (`TypeError`, before any request) | Refused by the API |
|---|---|---|---|
| Cookie-mode page | Customer operations on its own origin; the only caller of `checkout.completeWithAirlineCard` | Any key, `accessToken` / `refreshToken` / `bookingToken` (option or per call), `X-Api-Key` / `Authorization` headers; no `document`; `withOptions` to another mode | `console.*` → `403 SCOPE_NOT_ALLOWED`; a missing CSRF cookie is fixed automatically, a second `403 CSRF_TOKEN_INVALID` is thrown |
| [[publishable-key]] (`pk_`) | Customer-scope operations from listed origins | A key with the wrong prefix, two keys at once | `403 ORIGIN_NOT_ALLOWED` (origin not listed), `403 SCOPE_NOT_ALLOWED` (`console_operation`, `edge_only`) |
| [[secret-key]] scoped `storefront` | Customer operations for any visitor (`endUser`) | `secretKey` in a page with `document` | `403 SCOPE_NOT_ALLOWED` (`storefront_key`) on every console operation |
| `sk_` with the [[key-scope]] `console:automation` | Console operations listed in its own scopes; with a staff token, what the staff member's role allows | — | `403 FORBIDDEN` with `details.requiredPermission` |
| [[service-key]] (OTA admin) | Console operations with a staff token and `X-Velexis-Environment` | — | `403 SCOPE_NOT_ALLOWED` (`service_console_only`) on customer operations; `403 ENVIRONMENT_NOT_ALLOWED` for `live` without a live OTA or with role `viewer` |
| [[hosting-key]] (`hk_`) | Nothing yet: the option exists (contract), the client runs in server mode | — | Every call `401 INVALID_API_KEY`: the API does not serve hosting keys in the MVP (`repo:ota/backend/src/tenancy/caller-resolver.ts`); `storefront.resolve` is deferred too |

A forbidden action looks like this from the SDK: the promise rejects with `PermissionError`, `status 403`, `code`
(`SCOPE_NOT_ALLOWED`, `FORBIDDEN`, `ORIGIN_NOT_ALLOWED`, `TENANT_SUSPENDED`, `EMAIL_NOT_VERIFIED`, `FEATURE_DISABLED`,
…), `details.reason` or `details.requiredPermission`, a `requestId`, and `retryable: false`.

## Bug-hunting checklist

```bug-hunt
**Option validation.** `createVelexisClient({ publishableKey: "sk_test_x" })`, `{ timeoutMs: 0 }`, `{ currency: "eur" }`,
`{ baseUrl: "//evil.example.com" }`, `{ baseUrl: "https://u:p@api.ota.example.com" }`, an unknown option, two keys:
each must throw a `TypeError` whose message names the option and **never** contains its value. Per call:
`{ idempotencyKey: "short" }` (needs 16–128 visible ASCII). A client with **no key at all** is accepted (token mode,
no `X-Api-Key`) and every call is refused by the API with `401 INVALID_API_KEY`, as README §4 documents; it is not
refused at construction. An `Idempotency-Key` in `options.headers` or the client's `headers` (any letter case) meets
the same 16–128 check (`{ headers: { "Idempotency-Key": "short" } }` is a `TypeError` before any request), and
`client.request("GET", "/../v1/storefront")`, also `/%2e%2e/…`, is a `TypeError` like a method param of `.` or `..`;
`/v1/files/a.b` and dots in the query still pass.
```

```bug-hunt
**Idempotency.** In the Network tab every state-changing POST that the document marks with `Idempotency-Key` carries a
UUID v4, the **same** one on its automatic retries and on the resend after `TOKEN_EXPIRED` / `CSRF_TOKEN_INVALID`;
`completeWithAirlineCard` gets a new one per call and is never resent. Reusing a key with another body →
`409 IDEMPOTENCY_KEY_REUSED`. DB: `SELECT key, status, response_status, request_path FROM tenant_demo.idempotency_keys
ORDER BY created_at DESC LIMIT 5;` (one row per key, `completed` after success).
```

```bug-hunt
**Retries and timeouts.** Only GET / PUT / DELETE, calls with an `Idempotency-Key` and `x-idempotent-by-design` POSTs
are retried, at most `maxRetries` (2) times, on 429, 503, 504 and network errors; a PATCH is never retried. Use the stub's
`X-Stub-Scenario: server-error` / `rate-limited` / `timeout` (non-production only) through `options.headers` and check
the attempts in `onResponse`. A `Retry-After` above 30 s ends the call at once. A custom `fetch` that throws synchronously (a programming
error) has its error rethrown as it is, at once, never retried; a `fetch` that rejects is a
`ConnectionError NETWORK_ERROR`, retried like a network failure. `flights.search` / `upsell` / `price`
and the long console actions time out at 60 s, `checkout.complete*` at 90 s, everything else at 30 s.
```

```bug-hunt
**Errors.** Each status maps to its class: 400/422 `ValidationError` (`fieldErrors` with JSON pointers; every error has the [[request-id]]), 401
`AuthenticationError`, 402 `PaymentError`, 403 `PermissionError`, 404 `NotFoundError`, 409 `ConflictError`
(`PRICE_CHANGED` → `PriceChangedError` with `newPrice`, `SOLD_OUT` → `SoldOutError`), 410 `ExpiredError`, 429
`RateLimitError` (`retryAfterSeconds`), 424/502/504 and `SUPPLIER_UNAVAILABLE` `SupplierError`, 5xx `ServerError`,
412/423 plain `VelexisError`. A proxy's HTML 502 must become `ServerError` `SERVICE_UNAVAILABLE`, never
`SupplierError`, and its body must not reach `message`. `JSON.stringify(error)` must never show a key, a Bearer token
or a JWT (`eyJ…`), nor `details.bookingToken`.
```

```bug-hunt
**Cookie mode and tokens.** In the storefront no request carries `X-Api-Key` or `Authorization`; `__Host-vx_at`,
`__Host-vx_rt` and `__Host-vx_bt` are httpOnly; `auth.signIn` / `refresh` answers seen by page code have no token
fields; `bookings.lookup` and `checkout.complete` resolve `bookingToken: null` (the SDK forces `null` for `lookup`
only; for `checkout.complete*` it relies on the API's edge answer, so a token there is an API bug). A page with the
currency switcher and fare rules open (three clients of one family) must send **one** `POST /api/v1/auth/refresh` per
expiry ([[customer-session]] rotation), never two with the same refresh cookie: two would show up as
`customer_sessions.revoke_reason = 'rotation_reuse'` and a signed-out customer. **Two tabs are two families**, but their
cookie refreshes run one at a time under the origin's Web Lock `velexis-sdk:cookie-refresh`. Sign one customer in on
two tabs, delete `__Host-vx_at` once in DevTools (the cookie jar is shared) and reload both tabs at the same moment:
only one `POST /api/v1/auth/refresh` goes out and the customer stays signed in. While the first tab refreshes,
`navigator.locks.query()` in the second tab shows its pending request.
```

```bug-hunt
**Refresh rotation (token/server mode).** One [[single-flight-refresh|refresh per expiry]] per family. After a refresh, `customer_sessions` shows the old row `rotated_at` +
`replaced_by_id` and a new row with the same `family_id`; `onSessionRefreshed` receives the **newest** pair. A rotated
refresh token presented more than 10 s later by a client that did not hold it → `401 REFRESH_TOKEN_REUSED`, the whole
[[refresh-family]] revoked (by design). Staff sessions live in Redis: `redis-cli -a dev_redis --scan --pattern 'staffsess:*'`
(development password).
```

```bug-hunt
**[[airline-card|Airline card]].** Trigger a decline (card `4000 0000 0000 0002` on the stub) and a validation error: the thrown error,
its `toJSON()`, `onResponse` and any log must not contain the card number (with or without spaces), its last 12
digits, the CVC or the holder name; `fieldErrors` keep `path` and `code` only. From a key caller the method answers
`403 SCOPE_NOT_ALLOWED` (`edge_only`). Three declines → `403 PAYMENT_ATTEMPTS_EXCEEDED`.
```

```bug-hunt
**If-Match and versions.** `bookings.update`, `bookings.cancel`, `account.update`, the console `bookings.patch/issue/
cancel/closeReview`, settings updates/deletes and `payments.capture` without `ifMatch` → `TypeError` naming whose
version; with a stale version → `409 VERSION_CONFLICT` (or `412 PRECONDITION_FAILED`, a plain `VelexisError`). A number
is sent as `If-Match: "<n>"`, a string as it is. Compare with the row's `version` column.
```

```bug-hunt
**Pagination.** `for await (const b of await client.console.bookings.list({ limit: 2 }))` fetches page after page
only as you iterate and stops at `nextCursor: null`; extra fields (`totalCount`, `facets`, `snapshot`, `warnings`) stay
on each page; `JSON.stringify(page)` shows data, never a function. A list answer without `page.limit` would not be
wrapped in a `Page` (then `next` is missing).
```

```bug-hunt
**Tenancy and rate limits.** Keys of one OTA never reach another (`401 INVALID_API_KEY`, `401 UNAUTHENTICATED` for a
token of another tenant). Sign-ups are limited to 5 per hour per end-user IP: token-mode calls from Node count as
127.0.0.1; server-mode calls with `endUser.ip` count per visitor. Counters: `redis-cli -a dev_redis --scan --pattern
'rl:*'`. Key usage: `apikey:used:<keyId>` then `platform.api_keys.last_used_at` after the platform worker's flush.
```

```bug-hunt
**E-mails.** `auth.signUp`, `resendVerification`, `requestPasswordReset` and booking completion queue e-mails: open
Mailpit http://127.0.0.1:8025 and check the recipient, the OTA's branding and the link host; `requestPasswordReset`
always resolves `202 accepted` (no account enumeration) even for an unknown address, and sends nothing then (at most
three reset e-mails per customer per hour). Queue rows: `SELECT template_key, status, created_at FROM
tenant_demo.notifications ORDER BY created_at DESC LIMIT 5;`.
```

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `TypeError: Velexis SDK: session "cookie" needs a browser page (document)` | Cookie mode in Node.js or a worker | Use a key (token or server mode) outside a page |
| `TypeError: … "secretKey" belongs on servers only` | `secretKey` in a page (or a test environment with `document`, such as happy-dom) | Move the call to server code; in tests use the Node environment |
| `TypeError: … this runtime has no global fetch` | Old runtime | Pass `fetch` or run Node.js 22.12+ / 24 |
| Every call `401 INVALID_API_KEY` | Wrong, revoked or expired key; key of another environment; no key at all, or a `hostingKey` (README §4) | `SELECT prefix, revoked_at, expires_at FROM platform.api_keys WHERE prefix = '<first 14 chars>';` |
| `PermissionError 403 ORIGIN_NOT_ALLOWED` in a browser page | Page origin not in the publishable key's `allowed_origins` (the API opens this refusal to the page's origin, so the SDK reads it after one request) | Add the origin in the portal (API keys) |
| `403 SCOPE_NOT_ALLOWED` on `console.*` | `pk_` key, or `sk_` scoped `storefront` | Use a `console:automation` key or the OTA admin |
| `ServerError 501 NOT_IMPLEMENTED` | A [[deferred-operation]] | Expected in the MVP; `details.milestone = "deferred"` |
| Smoke run stops at once | API not reachable on `OTA_API_URL` within 3 s, or a missing `SDK_SMOKE_*` | Start `pnpm --filter @velexis/ota-backend dev`; set the four keys (since X-055 also `SDK_SMOKE_OWN_CONSOLE_KEY`, the second test OTA's console key) |
| Smoke sign-up `RateLimitError` | Sixth token-mode run within an hour (127.0.0.1) | Wait an hour or empty the API's Redis locally |
| `generate` changes `operations.js` | OpenAPI document changed without regenerating | Commit the regenerated table and fix the namespace and `@throws` |
| `build` fails on size | ESM bundle above 25 KB min+gzip | Split `console` into its own entry (ADR-0019 follow-up) |
| Lost the seeded keys | `dev:seed` prints them once | Delete the demo OTA's `platform.api_keys` rows locally and seed again |
