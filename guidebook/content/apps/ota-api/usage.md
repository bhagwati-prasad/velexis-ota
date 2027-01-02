---
id: usage
title: OTA API and worker — usage guide
summary: How to run, call and test the OTA booking API and its worker - every endpoint group, the jobs and CLI commands, what each call should answer, and which tenant tables, Redis keys, queues and e-mails to check.
---

## What it is

The OTA API is the data plane of Velexis (`repo:ota/backend`, package `@velexis/ota-backend`): everything a
traveller or an OTA's staff does with flights goes through it. It serves the storefront, third-party keys, the OTA
admin and, since OBE-196, the platform admin's [[support-caller]] (the table below), and keeps every OTA's data in its
own [[tenant-schema]] (`tenant_<key>`), reached only through [[tenant-tx]].

| Process | Entry | Port (127.0.0.1) | Does |
|---|---|---|---|
| API | `repo:ota/backend/src/main.ts` → `dist/main.js` | 4000 | 123 operations of the OpenAPI contract (+19 deferred that answer `501`), Stripe webhooks, signed file and image downloads, health |
| Worker | `repo:ota/backend/src/worker.ts` → `dist/worker.js` | 4001 (health only) | [[bullmq]] consumers and schedulers: provisioning, Stripe events, payments, booking sync and [[reconciliation]], ticketing, e-mails ([[outbox]]), PDFs, purges, queue polling |
| CLI | `repo:ota/backend/src/cli.ts` → `dist/cli.js` | — | `dev:seed`, `tenants:report-migrations`, `amadeus:ping`, `secrets:rewrap`, `tenants:scrub-card-copies`, `supply:backfill-ids` |

```diagram
neighbours
```

Who calls it:

| Caller | Credential | Scope | Typical use |
|---|---|---|---|
| Hosted [[app:storefront]] | [[edge-caller]]: Caddy adds `X-Velexis-Edge` + `X-Velexis-Host`; cookies `__Host-vx_at`/`_rt`/`_bt` + [[csrf-token]] | customer | Search, book, my trips; the only caller allowed to send an [[airline-card]] |
| Third-party site / server | [[publishable-key]] `pk_test_…` (origin allow-list) or [[secret-key]] `sk_…` scoped `storefront` | customer | Same operations with bearer tokens; `X-Velexis-End-User-IP` from servers |
| [[app:ota-admin]] server | [[service-key]] on a direct loopback connection + staff bearer token + `X-Velexis-Environment` | [[console-scope]] | Every `/v1/console/**` operation |
| Custom console / automation | `sk_…` scoped `console` + staff token, or `console:automation` + `X-Velexis-Scope: console` | console | Scripts, the SDK's server mode |
| [[app:platform-admin]] server (since OBE-196; nothing calls it yet, PAD-022 will) | [[support-caller]]: `X-Api-Key` = `PLATFORM_ADMIN_SERVICE_KEY` on a direct loopback connection + `X-Velexis-Environment` + the role holder's `X-Velexis-End-User-IP` and `X-Velexis-End-User-Agent` | support | The tag `Support` only: `redeemSupportHandoff` under `/internal/support/v1/` ([[support-handoff]]); every other operation answers it `403 SCOPE_NOT_ALLOWED` (`support_only`) |
| Stripe | Webhook signature | webhook | `/webhooks/stripe/**` |

The contract is `repo:ota/backend/openapi/velexis-ota-booking-api.openapi.yaml`; every operation names its SDK method
(`x-sdk-method`), the tenant tables it touches (`x-tenant-tables`), the Amadeus calls (`x-amadeus`) and its error codes.
`app.json` of this app lists all 142 operations.

## Before you start

Prerequisites: PostgreSQL 16, Redis 7, Mailpit, the [[amadeus-stub]] and the platform seed (the Velexis test Amadeus
account and its 40 test offices). The whole setup, step by step:

```diagram
flow-local-setup
```

```try
command: pnpm dev:keys && cp ota/backend/.env.example ota/backend/.env.local
command: pnpm db:migrate && pnpm db:seed:reference
command: pnpm stub:amadeus
command: pnpm --filter @velexis/platform-backend dev:seed && pnpm --filter @velexis/ota-backend dev:seed
command: pnpm --filter @velexis/ota-backend dev
url: http://localhost:4000/health/ready
expect: {"status":"ok","checks":{"postgres":"ok","redis":"ok"}}; http://127.0.0.1:4001/health/ready adds the queues and `oldestOpenCaseSeconds`
```

Seeded data (development only):

| What | Where it comes from | Notes |
|---|---|---|
| [[demo-ota]] `demo` ("Demo Travel", `tenant_demo`, storefront `test`) | `repo:ota/backend/src/dev/dev-seed.command.ts` | On `demo.ota.example.com`; Amadeus test connection through the Velexis account (an office `DEV1A00xx` of the [[office-pool]]); Stripe connection in `velexis` mode |
| Second test OTA `demoown` ("Demo Own Amadeus Travel", `tenant_demoown`, no storefront host, no payment connection; since X-055) | the same seed | Its own Amadeus test connection on the stub (`tenant`, `active`, office `OWN1A0001`) |
| Four test keys | the same seed, **printed once** | `Publishable test key` (`pk_test_…`, no origins), `Secret test key` (`sk_test_…`, scope `storefront`), `Console automation test key` (`sk_test_…`, `console:automation` + `amadeus:read`) of the demo OTA, and `Own Amadeus console automation test key` (`sk_test_…`, the same scopes) of the second OTA. Lost: delete the key rows locally and seed again |
| Tenant defaults | provisioning seeds `repo:ota/backend/src/provisioning/seeds/index.ts` | `storefront_settings` (`issue_after_payment`, booking queue 50/0, airline card off), Default markup rule 0 % priority 1000, notification templates |
| Staff | none for `demo` | Create your own OTA in the [[app:portal]] and "Open console" ([[sso]]) to get a staff session |
| Customers | none | Sign up on the storefront; verification links arrive in Mailpit http://127.0.0.1:8025 |

Development connection strings (from `.env.example`, development only): `psql
postgres://velexis_ota_app:dev_ota@127.0.0.1:5432/velexis` (DML on `tenant_*`), `redis-cli -a dev_redis`. Feature
switches that matter: `AIRLINE_CARD_ENABLED=true` in `.env.example`; Stripe needs your own **test** keys in
`ota/backend/.env.local` (`STRIPE_SECRET_KEY_TEST`, `STRIPE_PUBLISHABLE_KEY_TEST`, `STRIPE_WEBHOOK_SECRET_VELEXIS_TEST`)
and `stripe listen --forward-to localhost:4000/webhooks/stripe/velexis/test`. The card method is hidden while the
two key variables are empty, absent or a dummy that ends in `_replace_me`: the dummies copied from `.env.example`
(`sk_test_replace_me`, `pk_test_replace_me`, `whsec_replace_me`) count as unset (`isStripePlaceholder`,
`repo:ota/backend/src/config.ts`), so `storefront.get` lists no `card` and `checkout.createPayment` answers
`424 PAYMENT_PROVIDER_NOT_CONFIGURED` without calling Stripe.

```note
The stub picks a scenario per request from the header `X-Stub-Scenario` (`success`, `sold-out`, `price-changed`,
`ticketing-failed`, `version-conflict`, `cancel-refused`, `server-error`, `rate-limited`, `timeout`, `timeout-lost`;
an unknown name is a stub `400`), which the API forwards only when `APP_ENV` is not `production`. `timeout` holds the
answer 30 s, then the stub gives up with `504` (an order write is applied first); `timeout-lost` holds without
applying it. Destination `ZZZ` returns no offers; card `4000 0000 0000 0002` is declined. This is how you reproduce
most failure paths locally.
```

## Tour

The API has no screens: the tour walks every endpoint group of the contract with what to try and what should happen.
Error bodies are always `{error: {code, message, status, requestId, details?, fieldErrors?, supplier?}}`; supplier
details only in console scope. Every answer carries `X-Request-Id` ([[request-id]]). Since OBE-152 console scope
answers no verbatim supplier answer and no detail of the supplier's calls for a source Velexis supplies: no `amadeus`
member (since OBE-185 the extras options' too), no supplier warning, no search `diagnostics`; a booking's order id,
offices, call-log ids and wrapped order are `null` or empty and a supplier event's actor is `Supplier`;
`console.bookings.retrieve` answers `409 BOOKING_NOT_MODIFIABLE` (`not_supported`). `netPrice` and `net` are the
OTA's cost price (since OBE-192, 2026-12-19, the supplier's net plus the adjustment of a Velexis price rule, which no
answer shows apart). An OTA's own source answers as before.

### Storefront and reference — `repo:ota/backend/src/storefront`, `repo:ota/backend/src/reference`

| Endpoint | Try | Should happen |
|---|---|---|
| `GET /v1/storefront` | With `pk_test_…`; with a suspended tenant | `200` brand, locales, currencies, payment methods, legal versions, `environment`; edge callers also get the `__Host-vx_csrf` cookie. Cached per locale in `t:<tenantId>:<env>:sf:<locale>` (5 min). Suspended: `403 TENANT_SUSPENDED` |
| `GET /v1/storefront/pages`, `/pages/{slug}` | A draft page; a page in another locale | Only published pages; Markdown subset rendered to blocks; the default locale as fallback; cached in `t:…:pages:<locale>` |
| `GET /v1/assets/{tenantKey}/{assetId}.{ext}` | A deleted asset; 121 requests/min | Public immutable image (no key); `404`; `429` (`rl:ota_downloads`) |
| `GET /v1/reference/locations?keyword=par`, `/airports/{iata}`, `/airlines`, `/countries`, `/currencies` | Keyword of 1 letter; unknown IATA | Reads `reference.*` only; `400 VALIDATION_FAILED` with the field path; `404` |

### Customer auth and account — `repo:ota/backend/src/identity/auth.controller.ts`, `repo:ota/backend/src/account/account.controller.ts`

| Endpoint | Try | Should happen |
|---|---|---|
| `POST /v1/auth/sign-up` | Weak password; used e-mail; old `termsVersion` | `201` + session ([[customer-session]]); `422 PASSWORD_TOO_WEAK`; `409 EMAIL_ALREADY_REGISTERED`; `400` on `/termsVersion`. Customer accounts off → `403 FEATURE_DISABLED` |
| `POST /v1/auth/email-verification/confirm`, `/resend` | Use the Mailpit link twice | `200`, `email_verified_at` set, guest bookings of the address attached; second use `400 VERIFICATION_TOKEN_INVALID`; resend always `202` (5/h per IP, 3/h per address) |
| `POST /v1/auth/sign-in` | 5 wrong passwords | `401 INVALID_CREDENTIALS`, then `423 ACCOUNT_LOCKED` ([[account-lockout]], `t:…:authfail:<sha256(email)>`, 15 min); 10/min per IP |
| `POST /v1/auth/refresh` | Reuse a rotated refresh token | New pair; reuse → `401 REFRESH_TOKEN_REUSED` and the [[refresh-family]] revoked (`customer_sessions.revoked_at`) |
| `POST /v1/auth/sign-out` (`scope: current\|all`), `GET /v1/auth/session` | Sign out everywhere, then refresh elsewhere | `204`; other sessions fail on refresh |
| `POST /v1/auth/password-resets`, `/confirm`, `POST /v1/auth/password/change` | Unknown address; reuse the reset link | Always `202`; `auth.password_reset` e-mail; confirm revokes every session; second use `400 PASSWORD_RESET_TOKEN_INVALID`; change needs the current password (`422 CURRENT_PASSWORD_INCORRECT`) |
| `GET/PATCH /v1/account` | Change e-mail (needs `currentPassword`); wrong password; stale `If-Match` | New address becomes `pendingEmail` until its `auth.verify_email` link is used (sign-in keeps the old one); `account.email_changed` notice to the **current** address; `422 CURRENT_PASSWORD_INCORRECT`; `412 PRECONDITION_FAILED` |
| `POST /v1/account/deletion` | Delete, then use the old access token; delete with a booking that still waits for payment, tickets or a refund; `exportData: true` | `202` with `erasureDueBy` (+30 days); `account.deleted` e-mail; old token `401` (Redis `t:<tenantId>:<env>:cust:<id>` = `0`); [[customer-erasure]] 30 days later; `409 ACCOUNT_DELETION_BLOCKED` with `details.bookingIds`; `403 FEATURE_DISABLED` (`dataExports`); a `comment` that holds a card number answers `400 VALIDATION_FAILED` (`card_data` at `/comment`) before the idempotency key is claimed, and nothing changes |

### Shopping — `repo:ota/backend/src/shopping`

```diagram
seq-search-price
```

| Endpoint | Try | Should happen |
|---|---|---|
| `POST /v1/flight-searches` | `mode: simple` MAD→PAR; `ZZZ`; `resultOptions.async: true`; the same search twice within 30 s | Since OBE-115 through the [[ingestion-engine]], one `flight_search_sources` row per source (`SELECT supplier, outcome FROM tenant_demo.flight_search_sources WHERE search_id = 'srch_…';` → `amadeus`, `ok`); `201` [[flight-search]] with up to 150 offers (`search_defaults.maxResults` 1-250 overrides it; console scope always asks for 250; since OBE-116 the engine merges the sources' answers in the search's currency, an offer in another currency dropped, and shares that limit equally among the sources that answered; since OBE-117 it also removes like-for-like duplicates across sources, so with one source nothing changes); zero offers; `403 FEATURE_DISABLED`; the second answers the same search (single flight `t:…:search:<sha256>`); since OBE-190 a Velexis supply rule with the effect "exclude a source" that matches the search (first journey's origin, destination and date, the named airlines) removes its Velexis source before any call: that row is `skipped` with `skip_reason` `rule:<rule id>@<version>` (a text Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change it; 2026-12-02: accepted with the owner's go for wave 80), a search whose every source is removed answers `424 SUPPLIER_NOT_CONFIGURED`, and rules that cannot be read answer `503 SERVICE_UNAVAILABLE`; since OBE-191 a Velexis rule with the effect "block a carrier" drops each offer of a Velexis source that it matches (its carriers, route and first departure date) when that source answers: the offer is not stored and counts in that source's `offers_dropped` (a source whose every offer is dropped is `empty`); since OBE-192 (2026-12-19) a Velexis rule with the effect "adjust the price" adds its amount (a percentage of the fare's total or a fixed amount in the offer's currency) to each offer of a Velexis source it matches, only the first matching rule by priority, then id (no stacking), and the offer is stored at the OTA's cost price with the adjustment apart, the adjustment shown by no answer (`SELECT net_total, price_adjustment FROM tenant_<key>.flight_offers WHERE search_id = 'srch_…';`; `null` without a rule); since OBE-148 every offer carries `supplyId`, and console scope adds `supplyLabel` (`Velexis` or the own source's supplier); since OBE-150, when a source Velexis supplies took part, `criteria.amadeusQuery` and `criteria.amadeusBody` are `null` in both scopes (`amadeusOperationId` mirrors `mode`), and customer scope gets no offer's `amadeus` member and no supplier `warnings` (2026-12-03 (OBE-150): a search that also asked the OTA's own source drops that source's warnings too; Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it; 2026-12-03: accepted with the owner's go for wave 81). 2026-12-03 (OBE-150): whether a Velexis source took part is read from the search's source rows, so a search with none yet (a pending one, or one that failed in the engine before any row was written) keeps its echo. 2026-12-16 (OBE-160): for a tenant whose PKFare source sells, the same search also goes to PKFare's Shopping, and its row says how (`pkfare`, `ok`, `empty`, `failed`, `timed_out`, or `skipped` with `journeys`, `travellers`, `infants`, `unsupported_query` for an ADVANCED search or excluded airlines, `currency` for a currency other than USD, or `ticketing_policy` for an OTA on `manual_review`, since PKFare pays its tickets from a supplier balance); the search writes its sources' rows before the fan-out (`failed` until the answer replaces them), so a pending search now tells which sources take part; a PKFare offer stores its reference in `flight_offers.supplier_offer_ref` (since OBE-161 its complete price reference, `solutionId` whole among the members by which PrecisePricing names it) and, since OBE-161, the content type of its one `ContentSource` tag (`GDS` or `NDC`, else `OTHER`; never `LCC`: in the first release no offer is flagged low-cost, by the owner's answer of 2026-12-17 to ADR-0030 question 6), and has no upsell link; a search whose only source that is on is PKFare's stores no `amadeus_request` and its echo names no supplier request; the demo OTA has no PKFare connection, so its searches are unchanged (`SELECT supplier, outcome, skip_reason FROM tenant_<key>.flight_search_sources WHERE search_id = 'srch_…';`) |
| `GET /v1/flight-searches/{id}`, `/offers` | Filters `stops`, `carriers`, `maxPrice`, `departureWindow`, `refundable`, `sort`, `cursor` | SQL over stored offers, no Amadeus call; `/offers` answers `409 SEARCH_NOT_COMPLETED` for a pending or failed search and `410 SEARCH_EXPIRED` after `expires_at`, while `GET …/{id}` keeps answering `200` with `status: expired` |
| `GET /v1/flight-offers/{offerId}` | An expired offer | `200` [[flight-offer]] with selling prices only and, since OBE-148, its `supplyId` (console scope also `supplyLabel`); since OBE-150 no `amadeus` member in customer scope for a source Velexis supplies, and since OBE-152 none in console scope either, its `netPrice` the OTA's cost price (the price Velexis sets, never the supplier's net); `410 OFFER_EXPIRED` |
| `POST /v1/flight-offers/{offerId}/upsells` | Same body twice | [[branded-fare-upsell]] stored as offers `origin = upsell`; second answer `cached: true`; stub `sold-out` → `409 SOLD_OUT`; since OBE-121 through the [[ingestion-engine]] for a source that declares upsell (an `offer_upsells` row `no_upsell` without alternatives and no supplier call for one that does not); since OBE-148 each offer carries `supplyId` (console scope also `supplyLabel`); since OBE-191 an offer of a carrier that a Velexis rule blocks answers `409 SOLD_OUT`; since OBE-192 the upsold offers of a Velexis source are stored with a price rule's adjustment, as a search's are; since OBE-160 (the owner's answer of 2026-12-16, "Refuse it") offers of more than one supply source upsold together answer `422 OFFER_COMBINATION_INVALID` (`details.reason` `different_source`, `details.offerIds`) after the same-search check and before any supplier call, and a PKFare offer, whose source declares no upsell, answers `no_upsell` without alternatives |
| `POST /v1/priced-offers` | Two offers of different searches; two offers of different supply sources; `X-Stub-Scenario: price-changed` | `201` [[priced-offer]]; `422 OFFER_COMBINATION_INVALID` (`details.reason` `different_search`); since OBE-120 `422 OFFER_COMBINATION_INVALID` (`different_source`) before any supplier call; `priceChanged: true` with old and new totals; since OBE-148 the priced offer and each of its offers carry `supplyId` (console scope also `supplyLabel`); since OBE-150, for a source Velexis supplies, customer scope gets no `amadeus` member (the extras options kept theirs until OBE-185) and no supplier `warnings`, also in `fareRules` and `ancillaryCatalogue`, and since OBE-152 console scope neither; since OBE-191 a Velexis rule with the effect "block a carrier" that matches one of the offers refuses the whole priced offer with `409 SOLD_OUT`, and nothing is stored as priced; since OBE-192 (2026-12-19) a Velexis rule with the effect "adjust the price" adjusts each offer of a Velexis source it matches, and the priced offer stores the cost price with the adjustment apart and pins each rule's id and version, so a later change of the rule changes neither its amounts nor its answers (`SELECT net_total, price_adjustment, price_rule_versions FROM tenant_<key>.priced_offers WHERE id = 'prc_…';`; no answer holds the adjustment or the pins, and console scope's `netPrice` is the cost price); since OBE-160 a PKFare offer answered `503 SUPPLIER_UNAVAILABLE` and nothing was sent; since OBE-162 (2026-12-18) it is priced with PKFare's PrecisePricing through the engine: `201` with the priced offer (its source, supply id, a version 2 pricing snapshot, as every new priced offer has since then, and `supplier_valid_until`, 30 minutes from before the call: `SELECT supplier, supplier_valid_until, consumed_at FROM tenant_<key>.priced_offers WHERE id = 'prc_…';`), a changed price as for any source, and by PKFare's code `409 SOLD_OUT`, `502 SUPPLIER_ERROR`, `503 SUPPLIER_UNAVAILABLE` or `504 SUPPLIER_TIMEOUT` with nothing stored (`424 SUPPLIER_NOT_CONFIGURED` without a PKFare source that sells); two PKFare offers together answer `422 OFFER_COMBINATION_INVALID` (`details.reason` `not_combinable`) before any call; no PKFare name, code or payload is in any answer; since OBE-163 its `bookingRequirements` ask every traveller's date of birth, gender and identity document, and no contact field; since OBE-165 (2026-12-18) flights.price answers a PKFare offer `424 SUPPLIER_NOT_CONFIGURED` before PrecisePricing is sent when Velexis's PKFare account names no wallet currency or another one than the offers', and the priced offer stores its expected debit, that currency and PKFare's fee, which no answer returns (`SELECT expected_debit_amount, expected_debit_currency, supplier_fee_amount FROM tenant_<key>.priced_offers WHERE id = 'prc_…';`; `null` for an Amadeus priced offer); a debit that cannot be stored answers `502 SUPPLIER_ERROR` with nothing stored; since OBE-164 (2026-12-22) a PKFare offer is priced only with readable fare rules: after a PrecisePricing that confirms it, one Penalty call, and an answer without a readable text, a refusal, a failure or its time-out answers `409 SOLD_OUT` with nothing stored (`SELECT supplier_operation FROM tenant_<key>.supplier_requests ORDER BY created_at DESC LIMIT 2;` → `Penalty`, `PrecisePricing`); its `fareRules` are Penalty's texts, the summary unknown (`refundable` and `changeable` `null`) |
| `GET /v1/priced-offers/{id}`, `/ancillaries`, `/fare-rules` | Ancillaries for an expired priced offer | Bags/services catalogue and fare rules from the stored Flight Offers Price answer (since OBE-164, 2026-12-22, a PKFare priced offer's fare rules from its stored Penalty texts, in both scopes and whatever the pricing asked, with no supplier call; one stored without them answers `available: false`, also without a call; the supplier only when not stored; since OBE-130 the catalogue goes through the ingestion engine's extras to the priced offer's source, and a source that sells no extras gets an empty catalogue with no call); `410 OFFER_EXPIRED`; since OBE-191 the two loads `/ancillaries` and `/fare-rules` read no supply rule, so they never answer `409 SOLD_OUT` for a blocked carrier (and since OBE-192 adjust no price); since OBE-185 (2026-12-12) every catalogue (this one and a priced offer's `ancillaryCatalogue`) also answers each option in the neutral list `extras` (`ExtraOption`: no `amadeus` member, the same `anc_` id, `netPrice` in console scope only), and for a source Velexis supplies today's four lists are empty and `seatsSupported` false (ADR-0030 Annex A rule 3.4), so the options are in `extras` only; `checkout.setAncillaries` takes an `extras` option's id as `optionId` (the same id) |

### Checkout and payments — `repo:ota/backend/src/checkout/checkout.controller.ts`, `repo:ota/backend/src/payments/payments.controller.ts`

| Endpoint | Try | Should happen |
|---|---|---|
| `POST /v1/checkouts` | Guest checkout disabled; unverified customer with `require_email_verification` | `201` [[checkout]] `open` (`expires_at` = now + `checkout_ttl_minutes`); `403 FEATURE_DISABLED`; `403 EMAIL_NOT_VERIFIED`. A customer's other open checkout of the same priced offer becomes `abandoned`. Since OBE-163 a checkout of a PKFare priced offer requires every traveller's date of birth, gender and identity document (a passport on an international trip) and, of the contacts, the primary e-mail only, from the priced offer's [[booking-requirements]] as for any source; four of PreciseBooking's requirements (a nationality for every traveller, the gender M or F only, PKFare's name rules, a document's expiry six months after the last flight) are not asked: the owner decides how before OBE-169 (2026-12-22: the owner answered "(d) Checkout now, contract later (Recommended)", and since OBE-221 `PUT …/travelers` refuses them, below; the requirements themselves do not change) |
| `PUT /v1/checkouts/{id}/travelers`, `/contacts`, `/ancillaries`, `/remarks` | Stale `If-Match`; invalid passport date; a step while the booking is pending | `200` with new `version`; `412`; `422 TRAVELER_DATA_INVALID`; `409 CHECKOUT_BEING_COMPLETED`. Travellers' documents only in `documents_ciphertext` ([[envelope-encryption]]). Since OBE-221 (2026-12-22), for a PKFare priced offer, after today's checks and one error per path, `422 TRAVELER_DATA_INVALID` with today's field codes also for a gender other than `MALE` or `FEMALE` (`INVALID_FORMAT`), a name part with a character other than English letters and spaces (`INVALID_CHARACTERS`), a last name under 2 (`INVALID_FORMAT`) or over 30 characters, or a whole name over 40 (`NAME_TOO_LONG`), an identity document without its nationality or expiry date (`REQUIRED`), and one valid less than six months after the last flight's local departure date (`DOCUMENT_EXPIRES_BEFORE_RETURN`); the messages name no source; an Amadeus offer's travellers are checked as before. Since OBE-191 `PUT …/ancillaries` answers `409 SOLD_OUT` when a Velexis rule blocks a carrier of the offer (the extras catalogue it loads runs the carrier rules, and since OBE-192 the price rules); the price with the chosen extras (here and in checkout.complete) runs no post-action point (OBE-130), so the carrier rules do not run there |
| `POST /v1/checkouts/{id}/payments` | `method: card` without Stripe keys; with the `.env.example` dummies; `method: airline_card` | `424 PAYMENT_PROVIDER_NOT_CONFIGURED` (and `storefront.get` lists no card); `502 PAYMENT_PROVIDER_ERROR` (Stripe refuses the dummy key); airline card switches the checkout to `pricing_mode = net` ([[pricing-mode]]); since OBE-155 every checkout answer carries `paymentMethods` (the methods `storefront.get` answers the same caller, cut by the `paymentMethods` capability row of the priced offer's [[supply-source]]: `airlineCard` keeps `airline_card`, `collected` the others; empty when no method is left), and a method outside it answers `403 FEATURE_DISABLED` with `details.feature` the method and creates no payment (after the method's own refusals, before the card-fee quote and any Stripe or supplier call), so the fake source's checkout lists `["card"]` and refuses `airline_card` |
| `GET/PATCH /v1/payments/{paymentId}` | PATCH `{card: {brand, bin}}` | Re-quotes the [[card-fee]] (`card_fee_amount`, `card_fee_lines`); since OBE-131 through the ingestion engine's card-fee quote, only for a source that declares it (for Amadeus the same Flight Offers Price request), and a source without it adds no supplier fee |
| `POST /v1/checkouts/{id}/complete` | Twice with the same `Idempotency-Key`; before the card is confirmed; a wrong `expectedTotal`; with `X-Stub-Scenario: sold-out` / `server-error` | `201` CheckoutCompletion and a replay of it; `402 PAYMENT_REQUIRED` (declined: `402 PAYMENT_DECLINED`); `409 PRICE_CHANGED` (total above it) or `409 PAYMENT_AMOUNT_MISMATCH`; `409 SOLD_OUT` + void, checkout `open` again (since OBE-191 also when the re-price meets a carrier that a Velexis rule blocks; a completion with extras is priced with its selections, which runs no post-action point, OBE-130; since OBE-192 the re-price applies the price rules, and a priced offer with extras keeps its base's adjustment and pinned rules); `504 SUPPLIER_TIMEOUT {bookingId}` ([[supplier-timeout]]); since OBE-150 the completion of a booking of a source Velexis supplies answers none of the supplier's `warnings` (re-price, created order, issuance), Velexis's own stay; since OBE-128 the order is created through the [[ingestion-engine]] (the same answers: `created` records the booking, `rejected` fails it and voids the payment (an airline card fails its payment), `not_sent` fails it and voids nothing, `unknown` answers `504` and keeps it `pending`; since OBE-218 a throw of the source's send or an answer outside the four is `unknown` too, and an unknown outcome of a source the reconciliation cannot search goes to the staff's review at once); since OBE-142 a created order goes to the record step only when the source's [[check-payable]] answers `payable` (Amadeus always does, with no request), and otherwise the booking stays `pending` with its card hold, a staff alert and `504 SUPPLIER_TIMEOUT`; since OBE-132 the issue step asks the source through the engine (for Amadeus the same Flight Order Issue); since OBE-144 a checkout whose source is paid from a supplier balance, for an OTA whose [[ticketing-policy]] is `manual_review`, answers `422 UNPROCESSABLE` with `details.reason` `offer_not_bookable` in step 0, before the claim and any supplier or Stripe call (nothing changes in the checkout or the payment; OADR-0019 open question 2, confirmed by the owner on 2026-12-09), and under `issue_at_booking` such a source's order is created without the issue flag and ticketed after the capture; since OBE-162 (2026-12-18), until OBE-169 books with PreciseBooking, a checkout of a PKFare priced offer answers `422 UNPROCESSABLE` with `details.reason` `offer_not_bookable` from the PKFare Create order's placement, before the claim (no booking, nothing sent or charged, the checkout and the payment unchanged); since OBE-169 (2026-12-22) it books with one PreciseBooking on the [[pkfare-fake]]: without Velexis's contact (`PKFARE_CONTACT_EMAIL`, `PKFARE_CONTACT_PHONE`) or a PKFare source that sells `424 SUPPLIER_NOT_CONFIGURED` before the claim; the offer priced again and its new reference consumed once before the order (a used or expired one `503 SUPPLIER_UNAVAILABLE`, nothing sent); the order row and its write-ahead before PreciseBooking, so a replay, a second tab or a restart never sends a second order (`504 SUPPLIER_TIMEOUT`); PKFare's refusals B011 (`409 SOLD_OUT`), B017 (`409 PRICE_CHANGED`), B005 and B029 (`502 SUPPLIER_ERROR`) fail the booking and void the hold; and, until OBE-170 brings PKFare's Check payable, a created order leaves the booking `pending` with its card hold and `504 SUPPLIER_TIMEOUT` (`SELECT kind, supplier_order_ref IS NOT NULL FROM tenant_<key>.booking_supplier_orders WHERE booking_id = 'bkg_…';`); 2027-01-02: since OBE-170 (wave 100) PKFare's Check payable sends OrderPricing and then WalletBalance: a payable order is captured and confirmed, `201`, with its order pricing on the order row (`SELECT order_priced_at IS NOT NULL, hold_ends_at, currency FROM tenant_<key>.booking_supplier_orders WHERE booking_id = 'bkg_…';`) and, until OBE-172, `ticketing_status` `failed`; a refused OrderPricing or a hold that has ended, an amount above the expected debit or a short balance releases the order with one CancelOrder and, once PKFare cancels it, voids the hold, fails the booking and answers `502 SUPPLIER_ERROR`; with no wallet set on the fake, as under `pnpm stub:pkfare`, WalletBalance answers PKFare's recorded B207 and the booking stays `pending` with `504` |
| `POST /v1/checkouts/{id}/airline-card-completion` | From a `pk_` key; a Luhn-invalid number; 3 declines | `403 SCOPE_NOT_ALLOWED` (edge only); `400 VALIDATION_FAILED` (not counted); `402 PAYMENT_DECLINED` ×2 then `403 PAYMENT_ATTEMPTS_EXCEEDED`; since OBE-129 a checkout whose source does not take the [[airline-card]] (`paymentMethods.airlineCard`; only the Amadeus adapter takes it) answers `403 FEATURE_DISABLED` with `details.feature = "airlineCard"` before anything is claimed or sent, and a same-key replay of a booking whose supplier no adapter serves answers the stored `504` |

### Bookings for customers and guests — `repo:ota/backend/src/bookings/customer-bookings.controller.ts`, `repo:ota/backend/src/bookings/lookup.controller.ts`

| Endpoint | Try | Should happen |
|---|---|---|
| `GET /v1/bookings?timeframe=upcoming\|past\|cancelled` | As a guest | Customer session only; guest → `401`; since OBE-148 each booking of the list carries its `supplyId`; 2026-12-03 (OBE-154): a booking of a source Velexis supplies has the airline's reference, or `null`, as `recordLocator` |
| `GET /v1/bookings/{id}` (`?refresh=true`) | Another customer's booking; refresh twice within 60 s | `404`; second refresh throttled (`allowedActions.canRefresh` false, reason `throttled`); since OBE-148 the booking carries the `supplyId` it was written with (none for a row without one); since OBE-150, for a source Velexis supplies, `amadeus` is `null`, its fare rules have no `amadeus` member and a refresh answers none of the supplier's `warnings` (Velexis's own, such as the order not found, stay); 2026-12-03 (OBE-154): each record of `recordLocators` carries its `kind` (`airline` or `supplier`); for a source Velexis supplies only the airline's records are listed (the first `primary`) and `recordLocator` is that reference or `null`, never the supplier's locator or `supplier_order_ref`; 2026-12-08 (OBE-217, ADR-0030 Annex A rule 3.5): for a source Velexis supplies each segment's `flightOfferId`, each airline record's and each fare rule's (also in `getBookingFareRules` and the cancellation quote's `conditions`) is the offer's position in the order (`"1"`, `"2"`, … as the segments name the offers; a record of an offer outside the order `null`), never the source's own offer reference; the stored value is unchanged, and an own source answers it as before (on the stub a Velexis Amadeus booking now answers `"1"` where it answered the stored `"2"`); 2026-12-10 (OBE-156): `allowedActions` follow the capabilities of the booking's source: `canRefresh` false with the neutral reason `not_supported` for a source that cannot read its orders, `canAddAncillaries` with `not_supported` for one that sells no extras after booking (after the reasons of before: an Amadeus booking answers as before), `canCancel` false with `pending` from a ticketing request's write-ahead until its final status (a source that cancels only by request, or declares no cancel capability, keeps it true: the request-only path, by the owner's answer of 2026-12-10, which supersedes the task's "false without a cancel capability"); `ticketing.message` of a ticketing that `failed` reads "Your e-tickets are not issued. The travel agency's team is working on your booking.", and of `manual_review` "Your booking is confirmed. Our team will issue your e-tickets." |
| `PATCH /v1/bookings/{id}` | Contacts; travellers | Amadeus PATCH + `booking.updated` e-mails; travellers → `403 FEATURE_DISABLED` (`travelerChanges`); Amadeus 2552 → `409 VERSION_CONFLICT`; since OBE-137 the change goes through the [[ingestion-engine]]'s Update order (for Amadeus the same PATCH), and a source that declares no change of an order answers `409 BOOKING_NOT_MODIFIABLE` with `details.reason` `not_offered_by_airline` before any call (the reason and its place are Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it; 2026-12-10: accepted with the owner's go for wave 84; its words still name airlines, an open point) |
| `POST /v1/bookings/lookup` (reference or airline record locator + any traveller's last name) | Wrong name vs wrong reference | `200` + [[guest-token]] (`booking_access_tokens`, 24 h, cookie `__Host-vx_bt`); both wrong answers identical `404`; after 5 failures in 15 min (per IP, or per reference) the next lookup answers `429`; 2026-12-03 (OBE-154): the card answered for a source Velexis supplies has the airline's reference, or `null`, as `recordLocator`, while the match still compares the reference, `bookings.record_locator` and every associated record, so such a booking is still found by the supplier's record too (`guest-access.service.ts`; left for later by the owner's answer 14 of 2026-12-13, an open point) |
| `GET …/cancellation-quote`, `POST …/cancellation` | Within 3 h of departure; changed `expectedRefund` | [[cancellation-mode]] `not_allowed` (`too_close_to_departure`); `409 REFUND_AMOUNT_CHANGED`; release/void cancel the order; `request_only` → `202` and staff alert (for a booking a Velexis source supplies, its reason sends the staff to Velexis support with the booking reference: OAD-026, interim until OBE-198); since OBE-150 the quote of a booking of a source Velexis supplies has none of the supplier's `warnings` of its order's refresh (Velexis's own stay); since OBE-156, while a ticketing request of the booking's source is in flight (from its write-ahead until its final status), the quote answers `not_allowed` with `pending` and the cancellation `409 BOOKING_NOT_MODIFIABLE` with `pending`, before the quote and again under the claim's lock; a missing cancel capability alone never refuses it (the request-only path, the owner's answer of 2026-12-10) |
| `GET …/fare-rules`, `…/ticketing`, `…/events` | A guest token for another booking | Fare rules from the order; ticket status per traveller; customer-visible events only; wrong booking `404` |
| `GET …/documents`, `…/documents/{docId}/download-url`, `GET /v1/files/{storageKey}?exp=&sig=` | A document not rendered yet; a URL 6 minutes old; a changed `sig` | `409 DOCUMENT_NOT_READY`; [[signed-url]] valid 5 minutes; expired or altered → `403 FORBIDDEN` |

### Console auth — `repo:ota/backend/src/identity/staff/staff-auth.controller.ts`

| Endpoint | Try | Should happen |
|---|---|---|
| `POST /v1/console/auth/sign-in` | `grantType: password`; a used [[portal-token]]; a live OTA without MFA | `403 FEATURE_DISABLED` (`passwordGrant`); `401 PORTAL_TOKEN_INVALID`; `403 MFA_REQUIRED`; success writes `staff_actions` `staff.sign_in` and `staffsess:<familyId>` ([[staff-session]]) |
| `POST /v1/console/auth/refresh`, `/sign-out` (`scope: all`), `GET /v1/console/auth/me` | Role changed in the portal, then refresh | `401 REFRESH_TOKEN_INVALID` (sign in again); `scope: all` writes `staffdeny:member:<staffId>` ([[staff-deny-cut-off]]); `me` lists permissions, environments, `storefrontUrl`, `billingNotice` and, since OBE-106, `tenant.supplierTools` (`["amadeus"]` with an active Amadeus connection of the OTA's own, else `[]`; the sign-in and the refresh answer it too) |

### Console bookings — `repo:ota/backend/src/console/console-bookings.controller.ts`

| Endpoint | Permission | Try → should happen |
|---|---|---|
| `GET /v1/console/bookings` (filters `status`, `ticketingStatus`, `reconcileOutcome`, `cancellationRequested`, `q`, …) | `bookings:read` | Only the request's environment (`X-Velexis-Environment`); live rows never in test; since OBE-148 each row carries `supplyId` and `supplyLabel` (`Velexis` for a Velexis source, the supplier key such as `amadeus` for the OTA's own; no label when the source cannot be told); since FIX-W85-CONSOLE (2026-12-13) `recordLocator` and `q` find a booking that Velexis supplies by its airline records only, never by the supplier's record (the candidate sources are read in a short transaction before the list, so a Velexis booking whose record locator is written between the two reads can be matched once by the supplier's record, its answer still masked: an open point for the owner) |
| `GET /v1/console/bookings/{id}` | `bookings:read` | Net amounts, markup rule, payments, staff actions, `cancellationMode`, `canCloseReview`; since OBE-148 `supplyId` and `supplyLabel`; 2026-12-03 (OBE-154): each record carries its `kind`; since FIX-W84-CONSOLE (2026-12-11) a booking that Velexis supplies answers the airline records only, the airline's main locator or `null`, and OBE-217's neutral offer ids, here, in the list's rows and in the booking the console's writes answer; since OBE-156 `consoleActions` follow the source's capabilities, with the neutral reason `not_supported` for an action it cannot do (in place of every `no_amadeus_order` for a source Velexis supplies), and since OBE-152 a booking of a source Velexis supplies answers no order id, office, call-log id, `automatedProcess`, recent supplier call or wrapped order, the actor `Supplier`, and `canRetrieve` false with `not_supported`; since FIX-W85-CONSOLE (2026-12-13) such a booking's stored events answer without the supplier's record (a summary's "(record locator X)" left out, `data.recordLocator` `null`), the rows unchanged |
| `PATCH /v1/console/bookings/{id}` | `bookings:write` | Amadeus PATCH with `If-Match`; `notifyCustomer` sends `booking.updated`; since OBE-137 through the engine's Update order (the same PATCH for Amadeus), and a source without the capability `updateOrder` answers `409 BOOKING_NOT_MODIFIABLE` (`no_amadeus_order`) before any call |
| `POST …/issuance` | `bookings:issue` | Captures first, then issues; `allowUnpaid` owner/admin only; airline card only with `other` CASH/ACCOUNT; `409 BOOKING_NOT_MODIFIABLE` (`cancellation_pending`); since OBE-137 through the engine's Request ticketing with the staff's forms of payment (the resync before it through Read order): a source that accepts the request leaves the booking's ticketing `pending` with the event `booking.ticketing_accepted`, and a second issue of such a booking answers `409 BOOKING_NOT_MODIFIABLE` (`ticketing_in_progress`) before any call |
| `POST …/cancellation` | `bookings:cancel` | Release/void only; refund `none`/`full`/`amount`; a waiting customer request → `409` (`pending`) |
| `POST …/review-closure` | `bookings:cancel` | Closes a [[reconcile-outcome]] `manual_review`: order found (record locator must carry the [[velexis-remark]]) or not booked; since FIX-W85-CONSOLE (2026-12-13) a found order of a booking that Velexis supplies writes `booking.created` and the confirmation e-mail with the airline's locator or none, and staff give the airline's booking code (the owner's answer 11 of 2026-12-13, option (a): the OTA admin's dialog, the description of `recordLocator` and the runbook ask for it and name no office; the request and what it accepts are the same). `booking.reconcile_closed` and the staff action keep the found order's main record, for Amadeus the supplier's (hidden when answered). The Amadeus stub finds an order by its own locator only, so a closure by an airline's code is not proven on the stub |
| `POST …/resync`, `POST …/notes` | `bookings:write` | Flight Order Management GET (`429` within 10 s of the last refresh; since OBE-152 a booking of a source Velexis supplies gets none of the refresh's supplier warnings); note = `booking_events` row `staff.note`, staff-only unless `visibleToCustomer`; a text that holds a card number is refused (`400 VALIDATION_FAILED`, `card_data` at `/text`). Finance cannot add notes (`403`): the permission is `bookings:write`, as the contract's description says |
| `GET /v1/console/bookings/by-record-locator`, `POST …/imports`, `GET …/{id}/amadeus-order` | `bookings:read` / `bookings:write` | [[pnr-import]] with [[office-isolation]] (`403 OFFICE_NOT_ALLOWED`, `409 ORDER_ALREADY_IMPORTED`); verbatim order (audited `order.retrieve`; since OBE-137 read through the engine's Read order `verbatim`, an answer the order reader cannot parse being `502 SUPPLIER_ERROR`, and since OBE-152 a booking of a source Velexis supplies refused `409 BOOKING_NOT_MODIFIABLE` with `not_supported` before any supplier call); since OBE-106 the import answers `403 FEATURE_DISABLED` to an OTA without an active Amadeus connection of its own, before validation and before its `Idempotency-Key` is stored; since OBE-149 the lookup does too (it returns Amadeus orders verbatim), with a `denied` staff action; the order read does not (OBE-152) |

### Console queues, customers, supplier log, raw Amadeus — `repo:ota/backend/src/console`

| Endpoint | Permission | Should happen |
|---|---|---|
| `GET /v1/console/queues/{queueId}`, `GET /v1/console/queue-snapshots` | `queues:read` | Queue List of the tenant's office, stored as a [[queue-snapshot]], each PNR linked to its booking or shown as orphan; the [[queue-poller]] adds snapshots every 15 min; `latest=true` lists only the newest snapshot of each office, queue and category; both `403 FEATURE_DISABLED` without an active Amadeus connection of the OTA's own (OBE-106) |
| `GET /v1/console/customers`, `/{customerId}` | `customers:read` | Search by e-mail/name prefix; the detail is an audited read (`customer.view`); since OBE-148 the detail's recent bookings carry `supplyId` and `supplyLabel`, as the console's booking list does; since FIX-W85-CONSOLE (2026-12-13) a recent booking that Velexis supplies answers no `amadeusOrderId` and the airline's main locator or `null`, as the list does |
| `GET /v1/console/supplier-requests` | `supplier_requests:read` | The [[supplier-request]] log (redacted bodies with `includeBodies`); since OBE-149 only the calls of the OTA's own supply sources: each row stores the supply id of its call's source (`supplier_requests.supply_id`, tenant migration `0012`), so the demo OTA (Velexis supply) sees no call made since, while a row stored before `0012` (no supply id) is listed as before; since OBE-159 only Amadeus calls (`provider = 'amadeus'`), so a PKFare call (tenant migration `0013`) is stored but never listed; 2026-12-03 (OBE-159): the own sources are read by their current supply ids, so after a platform admin rotates an own source's id the calls stored under the old id are not listed (OBE-149's note of 2026-12-02 asks to keep them; no block carries that yet) |
| `/v1/console/amadeus/**` (8 read operations) | `amadeus:read` | [[raw-amadeus]] answers with net prices; foreign offices `403 OFFICE_NOT_ALLOWED`; each call audited `amadeus.<operationId>`; the four raw writes are deferred (`501`); since OBE-106 all twelve answer `403 FEATURE_DISABLED` (`details.feature = console.rawAmadeus`) to an OTA without an active Amadeus connection of its own (the demo OTA): the eight reads after the permission check, with a `denied` staff action, and the four writes before their `501` to a console credential, without one; `console.auth.me`'s `tenant.supplierTools` is `["amadeus"]` only with one (`demoown`). Since OBE-149 the rule reads the OTA's own active Amadeus source in the supply registry (a stopped own source keeps the tools), raw `amadeusFlightOffers` in a console `POST /v1/priced-offers` get the same `403` (the customer's `403 SCOPE_NOT_ALLOWED` and the own OTA's `422` stay), and without the tools `tenant.supplier` names no office (`officeIds` `[]`, both offices `null`, `connected` when a source sells) |

### Console payments and settings — `repo:ota/backend/src/console/console-payments.controller.ts`, `repo:ota/backend/src/settings`

| Endpoint | Permission | Should happen |
|---|---|---|
| `GET /v1/console/payments`, `/{id}` | `payments:read` | Payment with events and refunds |
| `POST …/capture` | `payments:capture` | Authorised Stripe payment only, else `409 CONFLICT` (`payment_not_capturable`) |
| `POST …/refunds` | `payments:refund` | `201` refund `pending`, sent by `refund.submit`; airline card → `422` (`refund_via_airline`) |
| `/v1/console/settings/markup-rules`, `/fee-rules` (CRUD) | `settings:read` / `settings:write` | [[markup-rule]] / [[fee-rule]] with `If-Match`; the Default rule cannot be deleted, narrowed or dated |
| `GET/PATCH /v1/console/settings/storefront` | same | [[storefront-settings]] (`version`), deletes `t:…:sf:*` and `t:…:pages:*` |
| `/v1/console/settings/pages`, `/assets` | same | [[content-page]] CRUD; [[storefront-asset]] upload (multipart, ≤ 1 MiB, sniffed: `422 ASSET_INVALID`); delete in use `409` |
| `/v1/console/settings/notification-templates/{key}/{channel}/{locale}` (+ `/preview`, `/reset`) | same | [[notification-template]] put with `If-Match`; `422 TEMPLATE_INVALID` with line errors; reset returns to the code default |

### Webhooks, health and deferred operations

| Endpoint | Should happen |
|---|---|
| `POST /webhooks/stripe/velexis/{environment}`, `/connect/{environment}`, `/c/{connectionId}` | Signature on the raw body, else `400`; `payment_events` row + `stripe.event` job; `200 {received: true}` ([[stripe-webhook]]) |
| `GET /health/live`, `/health/ready` | `200 {"status":"ok"}`; ready `503` when PostgreSQL or Redis is `down`/`timeout`; blocked by Caddy from outside |
| 19 deferred operations (saved travellers, preferences, data exports, post-booking ancillaries and payments, availability search, console bookings create, raw Amadeus writes, `storefront.resolve`) | `501 NOT_IMPLEMENTED` with `details.milestone` and `details.operationId` ([[deferred-operation]]); the body is not validated and only the caller guard runs (no tenant-guard, staff or permission check: a staff member of any role gets the `501`) |

### Support interface (since OBE-196) — `repo:ota/backend/src/support`

The tag `Support` (`x-scope: support`, `x-internal`, milestone M7, no SDK method) serves only the platform admin's
[[support-caller]]. Since OBE-197 it also has four reads of one booking, each with the support token of the
redeem in `Authorization: Bearer`. No app calls it yet: the platform API's handoff (`createSupportHandoff`, PBE-093)
and the platform admin's Reconciliation area (PAD-022) are planned. Until then a handoff exists only when you write
`support:handoff:<sha256 of the token>` into Redis yourself (its value is described in
`repo:ota/backend/src/support/support-sessions.ts`), as
`repo:ota/backend/test/integration/support/support-caller-route-fence.int.test.ts` does; call `127.0.0.1:4000` directly
with the dummy `PLATFORM_ADMIN_SERVICE_KEY` of the root `.env.example` (development only).

| Endpoint | Try | Should happen |
|---|---|---|
| `POST /internal/support/v1/tenants/{tenantId}/bookings/{bookingId}/sessions` (`redeemSupportHandoff`) | Body `{"handoffToken": "sho_…"}`, `X-Api-Key: <PLATFORM_ADMIN_SERVICE_KEY>`, `X-Velexis-Environment: test`, `X-Velexis-End-User-IP` | `200` with `token` (`sst_…`), `expiresAt` (15 minutes), `tenantId`, `environment`, `bookingId`, `Cache-Control: no-store`; one [[staff-action]] `support.handoff_redeemed` with the actor `platform_staff`. The handoff works once (`GETDEL` of `support:handoff:<sha256>`): an unknown, used or expired one, one of another OTA, environment or booking, or one issued before the account's cut-off all answer the same `401 UNAUTHENTICATED`; a booking the OTA does not have in that environment `404` |
| `GET /internal/support/v1/tenants/{tenantId}/bookings/{bookingId}` (`getSupportBooking`, since OBE-197) | The redeem's headers plus `Authorization: Bearer sst_…` | `200` `SupportBookingView`: reference, status, supply id, the supplier and its order number, flights, travellers' names, ticket numbers, deadlines, and each payment's status and amounts; never a document number, a contact or a card detail; one [[staff-action]] `support.booking_viewed` |
| `GET …/supplier-order` (`readSupportSupplierOrder`, since OBE-197) | The same headers | `200` `SupportSupplierRead`: one Read order through the ingestion engine, `outcome` `order` (cancelled, order number, record locators, ticket numbers, pay-by time), `not_found`, `unavailable` (with `errorCode`) or `no_order`; the booking is not changed; one row `support.supplier_order_read`, `failed` for every outcome but `order` |
| `GET …/supplier-requests` (`listSupportSupplierRequests`, since OBE-197) | The same headers, `?limit=` (up to 20) and `?cursor=` | `200`: the booking's [[supplier-request]] rows, newest first, with their bodies redacted again (redactor, contact masking, any card number `[REDACTED]`); one row `support.supplier_requests_listed`; 2026-12-03 (OBE-159): only rows that name both Amadeus columns are listed, so a PKFare call of the booking is not listed until a later block gives PKFare rows an answer of their own (Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it; 2026-12-03: accepted with the owner's go for wave 81) |
| `GET …/queue-snapshots` (`listSupportQueueSnapshots`, since OBE-197) | The same headers | `200`: the latest stored snapshot of each queue of the OTA's Velexis offices (never its own office), each PNR with its record locator, creation, segments and the OTA's booking; no traveller's name; one row `support.queue_snapshots_listed` |
| A support read without a token, or with a token of another booking, OTA or environment | — | `401 UNAUTHENTICATED`, one answer for every reason |
| A support read of a booking on the OTA's own account, or whose supply id is unknown or missing | A token redeemed for it | `404 NOT_FOUND`, the answer of an unknown booking; no supplier call, no row |
| The same path with any other caller (a secret key, the OTA admin's service key) | — | `403 SCOPE_NOT_ALLOWED`, `details.reason = support_operation` |
| Any other operation with the support caller's key, the `501` routes included | `GET /v1/console/bookings` | `403 SCOPE_NOT_ALLOWED`, `details.reason = support_only`; `/health/*` ignore the key |
| The key through Caddy (`api.ota.example.com` or a storefront's `/api/*`) | — | Caddy answers `404` for `/internal/*` and `/api/internal/*`; a request that still arrives with forwarded headers is not the support caller (`401`, logged `caller.support_key_not_direct` without the value) |

The path, the scope value `support`, the token formats (`sho_` and `sst_` with 43 base64url characters), the key
`support:session:` and its 15 minutes, the one `401` for every refused handoff and the actor's name "Velexis support"
are Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change
it. 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals"). The members of the support view (the
block's step 2) are accepted with the owner's go for wave 78 on 2026-12-01. The four reads' operation ids and paths,
the support token in `Authorization: Bearer` (the scheme `supportToken`), the schemas' names and their other members,
the outcome `no_order` and the `200` with an outcome for a failed read, the `404` for an unknown or missing supply id,
the four audit actions, the page size 20 and its cursor, the queue items' members and at most 100 snapshots per office
are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change
it. 2026-12-02: accepted with the owner's go for wave 79.

### Worker jobs and schedules — `repo:ota/backend/src/jobs/schedulers.ts`, `repo:ota/backend/src/common/queues/queue-names.ts`

| Queue (concurrency) | Jobs | Triggered by |
|---|---|---|
| `ota-tenant-ops` (2) | `tenant.provision`, `tenant.migrate`, `tenant.suspend`, `tenant.resume` | Platform worker ([[ota-tenant-ops]]); answers on [[platform-tenant-events]] |
| `ota-stripe-events` (4) | `stripe.event` | Webhook receiver |
| `ota-payments` (4) | `payment.void`, `payment.capture_retry`, `refund.submit` | API, schedulers |
| `ota-bookings` (4) | `booking.reconcile`, `booking.sync`, `booking.cancellation_check` | API, schedulers |
| `ota-ticketing` (2) | `ticketing.issue` | Scheduler, API |
| `ota-notifications` (4) | `notify {tenantId}` | After commit, sweep |
| `ota-documents` (2) | `document.render` | Booking events |
| `ota-maintenance` (2) | [[fan-out]] jobs of the schedules below | Job schedulers |

| Schedule (UTC) | Every | Does |
|---|---|---|
| `checkouts.expire` | 1 min | Expire open/payment_pending checkouts past `expires_at` (50 per job), void their authorisations |
| `bookings.reconcile_scan` | 1 min | Adopt stale claims (>2 min), run `booking.reconcile` for bookings with `reconcile_until`, re-add lost cancellation checks; since OBE-126 report each booking of an unknown supply source that is not final (error log `bookings.unknown_source`, one staff alert per booking and UTC day) |
| `notifications.sweep` | 1 min | `notify` for tenants with due outbox rows |
| `ticketing.scan` | 5 min | `ticketing.issue` for due retries and for abandoned `in_progress` claims; since OBE-133 each attempt reads the order through the engine first, sends one ticketing request at most and none after the source accepted one (then it only reads and records the tickets it shows) |
| `supply.paid_unticketed_watch` | 5 min | Since OBE-175 (M7), active and suspended tenants: a booking of a source that tickets later and is paid from a supplier balance (by capability) with captured money and no ticket 30 minutes (N, a named constant until the owner sets it) after the capture gets its open-case mark (`markOpenCase`) and one staff alert per UTC day; the tenant's oldest open case goes to `opencases:oldest`, which the worker's readiness reports as `oldestOpenCaseSeconds` |
| `refunds.sweep` | 5 min | Re-queue refunds still `pending` 5 min after their request |
| `bookings.sync_scan` | 10 min | [[booking-sync]]: the 20 oldest active bookings with an order whose trip is not over, not synced for 6 h (1 h in the 24 h before the ticketing deadline) nor claimed for 30 min |
| `offers.purge` | 15 min | Delete ≤ 500 expired searches (cascade) not backing a checkout |
| `queues.poll` | 15 min | Queue List of monitored queues (active tenants only) |
| `customers.erase` | hourly :50 | Erase customers deleted ≥ 30 days − 1 h 5 min ago |
| `retention.daily` | 03:35 | `supplier_requests` > 90 d, `queue_snapshots` > 30 d, expired idempotency keys, sessions/tokens expired > 7 d |
| `payments.authorisation_watch` | 06:15 | Alert staff on authorised payments older than 5 days |

Since OBE-126 the booking job queries (the ticketing, sync and reconcile scans, the sweep of lost cancellation
checks, the issuance after a late capture) take the bookings of their job's suppliers only, Amadeus alone today; a
booking whose `supplier` has no registered adapter (since OBE-160 `REGISTERED_SUPPLIERS` names `amadeus` and `pkfare`,
while the five job lists still name Amadeus alone; no PKFare booking can exist before OBE-169, since PKFare's Create
order, OBE-162's placeholder, refuses every order with `422 offer_not_bookable` until then; 2026-12-22: since OBE-169 a
PKFare booking can exist where PKFare sells, the [[pkfare-fake]] locally and in tests, and the five lists still name
Amadeus alone, so no job takes it) is taken by none of them
(`repo:ota/docs/architecture-booking.md`
§6). The reconcile scan then reports each such booking that is not final: one error log line `bookings.unknown_source`
with the booking's id and stored value only, and one [[staff-alert]] (`staff.manual_review`, a text that names no
supplier) per booking and UTC day. The five lists (`TICKETING_SUPPLIERS`, `BOOKING_SYNC_SUPPLIERS`,
`RECONCILE_SUPPLIERS`, `CANCELLATION_CHECK_SUPPLIERS`, `ISSUANCE_AFTER_PAYMENT_SUPPLIERS`), `REGISTERED_SUPPLIERS`,
the log line's name and the alert's kind, key and text are Proposed (lead), made after the owner's go for wave 74 and
named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 75 ("keep
the proposals"). Since OBE-145 the Amadeus ticketing retries and the reconciliation are fenced twice: the ticketing
scan's retry branch and the reconcile scan's adoption and bookings to decide carry an Amadeus predicate in their SQL,
which no supplier list widens, and tenant migration 0010's CHECK `bookings_supplier_fence_ck` refuses an Amadeus order
id, a retry time or a reconciliation window on a booking of any other supplier (`repo:ota/docs/data-model.md` §3.14).

Since OBE-175 the watchdog `supply.paid_unticketed_watch`
(`repo:ota/backend/src/bookings/paid-unticketed-watch.processor.ts`) watches captured money without a ticket for the
sources that ticket later and are paid from a supplier balance, by capability and never by a supplier's name: Amadeus
tickets at once and an Amadeus booking has no supplier order row, so it is never marked. The watch after N minutes and
the daily alert (OADR-0020 item 9, that part), the readiness member, the check in `healthcheck.sh`, the Redis store
and N and H as named constants are accepted with the owner's go for wave 77 on 2026-11-30; the values N = 30 minutes
and H = 24 hours stay the owner's to set, and which ticketing answers open a case at once stays proposed. The
schedule's pattern, the processor's name, the key `opencases:oldest`, the member `oldestOpenCaseSeconds` and the
check `open-case-age-<unit>` are Proposed (lead), made after the owner's go for wave 77 and named in the wave's
report, where the owner may change it. 2026-12-01: accepted with the owner's go for wave 78.

Since OBE-176 the console lists the open cases of the request's environment (`consoleListOpenCases`,
`console.bookings.listOpenCases`, `repo:ota/backend/src/console/open-cases.service.ts`): each item holds the booking's
id and reference, the case's kind, state, opening time and deadline (H after the capture, or after the opening for
`order_unknown`), and nothing of the supplier. A case the watchdog opens on a booking of a Velexis source is reported
to the platform once, after its commit, with `supply.case_opened` on [[platform-tenant-events]]
(`repo:ota/backend/src/bookings/supply-events.producer.ts`); a case on the OTA's own source is not reported. 2026-12-03 (OBE-176): a case whose report cannot be published (a platform read or Redis error after the commit) stays open and alerted; the run logs `bookings.case_opened_not_reported` with ids only, goes on with its other cases and does not try that report again (the log line's name and the missing retry are Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it; 2026-12-03: accepted with the owner's go for wave 81). The
operation's and the method's names and the platform's step are accepted with the owner's go for wave 80 on
2026-12-02; the other choices (the path, the names, the order and the message's members among them) are Proposed
(lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it.
2026-12-03: accepted with the owner's go for wave 81.

### CLI — `repo:ota/backend/src/cli.ts`

| Command | Should happen |
|---|---|
| `node dist/cli.js help` | Lists the commands; unknown command exit 1 |
| `pnpm --filter @velexis/ota-backend dev:seed` | Demo OTA and the second test OTA (above); `APP_ENV=production` exits 1 and writes nothing |
| `node dist/cli.js amadeus:ping --tenant demo --env test` | Resolves the connection, gets a token, one MAD-BCN search; last line `ok`, exit 0; failure prints the code (`SUPPLIER_NOT_CONFIGURED (credentials_refused)`; since OBE-146 the search also fails with `(supplier_off)`, `(connection_off)`, `(no_supply_source)` or `(source_stopped)` while the source does not sell) |
| `node dist/cli.js tenants:report-migrations --report <file>` | Publishes `tenant.migrated` / `tenant.migration_failed` per schema of a fan-out report |
| `node dist/cli.js secrets:rewrap [--tenant <key> \| --all] [--dry-run]` | Re-wraps every tenant ciphertext to `MASTER_KEY_CURRENT` (key rotation runbook) |
| `node dist/cli.js tenants:scrub-card-copies (--tenant <key> \| --all) [--batch-size <n>]` | One-off: drops the card holder and expiry from card copies stored before 2026-10-24 |
| `node dist/cli.js supply:backfill-ids (--tenant <key> \| --all) [--batch-size <n>]` | Gives the offers, priced offers and bookings written before OBE-147 the supply id of their source and copies `amadeus_order_id` into `supplier_order_ref`; lists each row it cannot map (run until the list is empty, before the contract step) |

The backfill (`repo:ota/backend/src/supply/backfill/supply-id-backfill.command.ts`) works per tenant schema in batches,
writes only rows still without a value and never a platform table; a row it cannot map keeps NULL and is listed with its
reason (`no_source`, `no_supply_id`, `several_sources`). The copy of `amadeus_order_id` into `supplier_order_ref` is
OBE-147's step 2, accepted with the owner's go for wave 77 on 2026-11-30. The command's name, its report and exit code,
the candidate rule and its reasons and the batch of 500 are Proposed (lead), made after the owner's go for wave 77 and
named in the wave's report, where the owner may change it. 2026-12-01: accepted with the owner's go for wave 78.

## How to …

### Search and price through the API

```diagram
flow-search-price-api
```

### Book with the airline card (no Stripe needed)

```diagram
flow-book-airline-card
```

### Book with a Stripe card

```diagram
flow-book-stripe
```

### Use a customer account (sign up → my trips → change → cancel)

```diagram
flow-customer-account
```

### Find a booking as a guest

```diagram
flow-guest-lookup
```

### Work bookings in the console (issue, cancel, notes)

```diagram
flow-console-bookings
```

### Look up and import a PNR

```diagram
flow-pnr-import
```

### Reproduce a lost order and close the review

```diagram
flow-reconciliation-review
```

### Capture and refund in the console

```diagram
flow-payments-console
```

### Change settings and watch the storefront follow

```diagram
flow-settings-effects
```

### Check the worker (queues, schedules, e-mails, PDFs)

```diagram
flow-worker-checks
```

## Roles and permissions

The [[staff-role]] of the membership decides the [[staff-permission]]s (`repo:ota/backend/src/common/auth/roles.ts`);
the API decides, the OTA admin only hides buttons.

| Permission | owner | admin | agent | finance | viewer |
|---|---|---|---|---|---|
| `bookings:read`, `customers:read`, `payments:read`, `settings:read` | ✓ | ✓ | ✓ | ✓ | ✓ |
| `bookings:write`, `bookings:issue`, `bookings:cancel`, `queues:read`, `amadeus:read` | ✓ | ✓ | ✓ | | |
| `supplier_requests:read`, `payments:capture` | ✓ | ✓ | ✓ | ✓ | |
| `payments:refund` | ✓ | ✓ | | ✓ | |
| `settings:write`, `amadeus:write` (raw writes deferred), `allowUnpaid` issuance | ✓ | ✓ | | | |
| Live environment (live OTA only) | ✓ | ✓ | ✓ | ✓ | test only |

A forbidden console call answers `403 FORBIDDEN` with `details.requiredPermission` (or `403 ENVIRONMENT_NOT_ALLOWED`,
`403 SCOPE_NOT_ALLOWED` for a key without `console:automation`) and writes a [[staff-action]] row with
`outcome = denied`. Customer scope never sees net amounts, markups or raw supplier errors; a customer or guest reaching
another booking gets `404`, never `403`.

Velexis staff with the reconciliation role are not OTA staff: no role of the table applies to them. Since OBE-196 their
way in is the platform admin's [[support-caller]], which reaches the tag `Support` only, for one booking at a time; each
of its actions writes a [[staff-action]] with the actor `platform_staff`, which the OTA's console shows as "Velexis
support" (the platform account as its id, no e-mail, no role).

## Bug-hunting checklist

```bug-hunt
**Money.** For a booking, check `total_amount = net_amount + markup_amount + fees_amount + card_fee_amount` (and
ancillaries) against what the page showed; `SELECT reference, status, net_amount, markup_amount, fees_amount,
card_fee_amount, total_amount, amount_paid, amount_refunded FROM tenant_demo.bookings ORDER BY created_at DESC LIMIT 5;`
Payments must keep `amount_refunded ≤ amount_captured ≤ amount`. Airline-card bookings have `pricing_mode = net` and
`markup_amount = 0`. Customer-scope answers must contain no `net*`, `markup*` or `margin*` keys.
```

```bug-hunt
**States.** After each step compare `bookings.status`, `ticketing_status`, `reconcile_outcome`, `checkouts.status`,
`payments.status` with the lifecycle diagrams of the architecture guide; every change must have its `booking_events` / `payment_events` row in
the same transaction (`SELECT type, actor_type, status_from, status_to, created_at FROM tenant_demo.booking_events WHERE
booking_id = 'bkg_…' ORDER BY created_at;`). A booking stuck `pending` without `reconcile_until` for more than 2 minutes
should be adopted by the scan.
```

```bug-hunt
**The supplier fence (OBE-145, tenant migration 0010).** On a local database only, try
`UPDATE tenant_demo.bookings SET supplier = 'fake' WHERE id = 'bkg_…';` on a booking that has an `amadeus_order_id`, a
`ticketing_next_attempt_at` or a `reconcile_until`: expect a check violation (`23514`) of `bookings_supplier_fence_ck`
and no change.
`SELECT conrelid::regclass, convalidated FROM pg_constraint WHERE conname = 'bookings_supplier_fence_ck';` lists every
tenant schema's `bookings`, validated. The ticketing scan's retry branch and the reconcile scan's adoption and bookings
to decide take a booking only when its `supplier` is `amadeus`, whatever list a job passes (the ticketing scan's branch
of abandoned claims keeps its supplier list alone).
```

```bug-hunt
**Time zones.** The void window is "issued today in `storefront_settings.time_zone`", not UTC: book late in the
evening UTC with a non-UTC OTA and check `cancellationMode` and `voidDeadlineAt`. Departure rules use UTC instants
(`departure_at`) while e-mails and PDFs show local times (`departure_local`). Schedules run in UTC.
```

```bug-hunt
**Tenancy isolation.** With two OTAs, every id of one (booking, checkout, payment, document storage key, asset) must
answer `404` through the other's key, cookie or staff token; console lists must never mix `test` and `live`
(`environment` column). Platform rows are never written by the OTA API (only `dev:seed` as migrator).
```

```bug-hunt
**E-mails (Mailpit).** One e-mail per event (`notifications.dedupe_key` unique): `auth.verify_email`,
`auth.password_reset`, `account.email_changed`, `account.deleted`, `booking.confirmed`, `booking.ticketed`,
`booking.ticketing_delayed`, `booking.cancelled`, `booking.cancellation_requested`, `booking.not_confirmed`,
`booking.updated`, `booking.confirmed_ticketless` (OBE-186: a [[ticketless-booking]], queued once in place of
`booking.ticketed`, with the airline's reference and no ticket or attachment), `booking.ticketing_problem` (OBE-187: a
paid booking without a ticket yet; tickets or a full refund by `case.deadlineAt`; nothing queues it before OBE-178), and
staff alerts
`staff.ticketing_failed`, `staff.manual_review`, `staff.airline_card_alert` (to `ops_alert_email`, else the owners,
else `OPS_ALERT_EMAIL`). Check brand name in From, Reply-To = support e-mail,
links pointing to the OTA's storefront host, attachments, and that `secret_payload_ciphertext` is NULL once `sent`.
```

```bug-hunt
**Card data (PCI).** After any airline-card attempt: no card number, last 12 digits, CVC, holder or expiry in any
tenant table, Redis key, BullMQ job or log line; `payments` keeps `card_brand`, `card_bin`, `card_last4` only;
`supplier_requests.request_body` shows the card as brand + last 4. The completion's body over 10 KB → `400 INVALID_REQUEST` (`body_too_large`) before anything is read.
```

```note
**Card numbers in free text are refused.** Every console note, reason, remark and tag, a markup rule's notes for staff,
and the customer's cancellation comment, account deletion comment, special requests and emergency-contact texts answer `400 VALIDATION_FAILED`
with `card_data` at their pointer ("A note never holds a card number: remove it.", or "A reason …" / "A remark …" /
"A comment …" / "An emergency contact's text …" / "A tag …") when it holds a card number (12 to 19 digits, grouped
by single spaces or dashes or not, that start with 2 to 6 and pass the Luhn check), before the idempotency key is claimed and before anything is stored or sent to Amadeus; the audit keeps one
`failed` row with the action and target only (`repo:ota/backend/src/common/http/card-free-text.ts`). The review-closure
note is checked with its outcome rules, after the key is claimed. Try `4111 1111 1111 1111` as a note: `400`, and
`SELECT summary FROM tenant_<key>.booking_events WHERE type = 'staff.note' ORDER BY created_at DESC LIMIT 1;` shows no
such row.
```

```bug-hunt
**The support caller's fence (OBE-196).** With `X-Api-Key: <PLATFORM_ADMIN_SERVICE_KEY>` on `127.0.0.1:4000`, every
operation outside the tag `Support` must answer `403 SCOPE_NOT_ALLOWED` (`support_only`), a deferred `501` route too;
with any other credential, `redeemSupportHandoff` must answer `support_operation`. The same key with an
`X-Forwarded-For` header must be refused as an unknown key (`401`) and logged once as `caller.support_key_not_direct`,
never with the value. The API must refuse to start when `PLATFORM_ADMIN_SERVICE_KEY` equals `OTA_ADMIN_SERVICE_KEY`.
A redeemed handoff must leave exactly one `staff_actions` row:
`SELECT action, actor_type, actor_id, account_id, staff_id, outcome FROM tenant_demo.staff_actions WHERE actor_type = 'platform_staff';`
→ `support.handoff_redeemed`, `platform_staff`, the same `acc_…` twice, `staff_id` NULL, `succeeded`.
```

```bug-hunt
**Queues and jobs.** `curl 127.0.0.1:4001/health/ready` shows `oldestWaitingSeconds` per queue: anything growing
means a stuck consumer. Since OBE-175 it also shows `oldestOpenCaseSeconds`, the age of the oldest open case (captured
money without a ticket), `null` while none is open; an Amadeus booking never opens one. Failed jobs:
`redis-cli -a dev_redis zrange vx:ota-<queue>:failed 0 -1`. A message that fails
validation is logged `queue.job_invalid` and fails at once. Check `refunds` never stay `pending` beyond the 5-minute
sweep and `notifications` never stay `pending` with `attempts` growing.
```

```bug-hunt
**Caches.** After a settings change the storefront must show it within 5 minutes (`t:<tenantId>:<env>:sf:*` deleted
at once; the storefront's own sessionStorage copy lives 5 min). Platform changes (suspension, keys, domains) reach the
OTA API through `vx:invalidate` within a second, else after the 60 s TTL of `tenant:*`, `apikey:*`, `host:*`.
```

```bug-hunt
**Idempotency and concurrency.** Send `checkout.complete` twice in parallel with the same `Idempotency-Key`: one
booking, one order (`bookings.checkout_id` unique), the second answer a replay. The same key with another body →
`409 IDEMPOTENCY_KEY_REUSED`. Stale `If-Match` everywhere → `412`. Cancelling while the ticketing job holds the
booking → `409 BOOKING_NOT_MODIFIABLE`.
```

```bug-hunt
**Validation and errors.** Every `400 VALIDATION_FAILED` must name field paths, never echo values (passwords, card
numbers). Unknown errors must be `500 INTERNAL_ERROR` with a `requestId` you can find in the logs. Rate limits answer
`429` with `Retry-After`; with Redis stopped, limited routes and every console/Amadeus call answer `503` while stored
bookings and searches stay readable.
```

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Process exits at start with `ConfigError` naming variables | Missing or invalid env value or key file (mode must be 0400/0600) | Compare `ota/backend/.env.local` with `.env.example`; rerun `pnpm dev:keys` |
| Every call `401 INVALID_API_KEY` | Key printed by a different seed run, or revoked | Delete the `dev:seed` key rows of `demo` locally and seed again (keys print only when created) |
| `403 TENANT_SUSPENDED` everywhere | Tenant not `active` (still `provisioning`, or suspended) | Check `platform.tenants.status`; rerun the OTA `dev:seed`; resume in the platform admin |
| Searches answer `424 SUPPLIER_NOT_CONFIGURED` | No active Amadeus connection, credentials refused (`amadeus:badcred:<credId>` for 5 min), or, since OBE-146, a source that does not sell: the supplier's global switch or the OTA's switch off, a stop, or no current supply id (the reason is in the log line's cause); since OBE-190 also a Velexis supply rule that removed every source (each row of `flight_search_sources` `skipped` with `rule:<rule id>@<version>`); since OBE-160 a PKFare source that sells but has no target (no Velexis PKFare account, or no host the guard lets through) or whose account's partner key is missing or cannot be read is `failed` with this code in its row and nothing is sent, and the search answers it only when no other source answered and no source before it in the registry's order (Amadeus's) failed or timed out | Start the stub (`pnpm stub:amadeus`); `node dist/cli.js amadeus:ping --tenant demo --env test`; for PKFare, check the Velexis PKFare account of the environment and `PKFARE_BASE_URL_TEST` (the [[pkfare-fake]] locally) |
| `503 SERVICE_UNAVAILABLE` on searches, sign-in, console | Redis down (limits and Amadeus buckets cannot be counted); on searches, since OBE-190, and on pricing (flights.price, flights.upsell, the re-price of checkout.complete, the extras catalogue of checkout.setAncillaries), since OBE-191, Velexis's supply rules could not be read (a `supply.hook_failed` log line naming the supplier selection, the carrier rules or, since OBE-192, the price rules) | Start Redis with the `dev_redis` password; check the platform database and the `supply:rules:<tenantId>:<env>` key |
| A source is missing from a search's offers | Since OBE-190 a Velexis rule with the effect "exclude a source" removed it: `SELECT supplier, supply_id, outcome, skip_reason FROM tenant_<key>.flight_search_sources WHERE search_id = 'srch_…';` shows `skipped` and `rule:<rule id>@<version>`. Since OBE-160 the same query shows why PKFare's offers are missing: `skipped` with `journeys`, `travellers`, `infants`, `unsupported_query`, `currency` or `ticketing_policy` (PKFare's limits, an ADVANCED search or excluded airlines, a currency other than USD, an OTA on `manual_review`), `failed` (PKFare's codes B009, S001, B024, B034, B035, B046, B013, B059 and B060 `503`, any other code `502`, no target or partner key `424`), `timed_out` past its deadline, or `empty`; no row for PKFare when the OTA has no PKFare source that sells | Read that rule with `GET /v1/admin/supply-rules` of the platform API (its version, window, OTAs and conditions; no screen shows it yet); a source of the OTA's own account is never removed. For PKFare, read the call's `supplier_requests` row (provider `pkfare`; the console's supplier log does not list it) |
| Pricing a PKFare offer answers `424 SUPPLIER_NOT_CONFIGURED` | No PKFare source that sells for the OTA, or, since OBE-165, Velexis's PKFare account names no wallet currency (`platform.supplier_accounts.wallet_currency`, which staff never type: it stays `null` until PBE-084's verification reads a balance) or another one than the offers'; nothing is sent to PKFare and no call-log row is written | Locally, the account row that holds the fake's two constants must also name the offers' currency (`USD` for the recorded answers). In a deployed environment every PKFare price answers this until PBE-084, while the search still lists PKFare offers: harmless while PKFare's switch stays off until OBE-169 (2026-12-22: OBE-169 has merged, and PKFare stays off in every deployed environment). Since OBE-169 (2026-12-22) checkout.complete of a PKFare offer answers it too, before the claim, when `PKFARE_CONTACT_EMAIL` or `PKFARE_CONTACT_PHONE` is unset: set both in the API's env file (locally the root `.env.example` holds placeholders) |
| Pricing a PKFare offer answers `409 SOLD_OUT`, `502 SUPPLIER_ERROR`, `503 SUPPLIER_UNAVAILABLE` or `504 SUPPLIER_TIMEOUT` | Since OBE-162 PrecisePricing's answer decides by the adapter's table: B016, B019, B020, B021 or B026 `409`; B002, B003, P001, P002, P004, P005, P009, B015, B018, B039 or B068, a success that cannot be read or does not confirm the offer, another HTTP error or an answer that is not JSON, `502`; S001, B013, B024, B035, B046, B121, any other code, no code, a network error or HTTP 502, 503 or 429 `503`; the client's 20 s or HTTP 504 `504`. Two PKFare offers together answer `422 OFFER_COMBINATION_INVALID` `not_combinable` | Read the call's `supplier_requests` row (provider `pkfare`, `supplier_operation` `PrecisePricing`: the request as sent, without a traveller, and the answer's code, references and counts, no amount); price one PKFare offer at a time |
| A checkout of a PKFare offer answers `422 UNPROCESSABLE` (`offer_not_bookable`) at completion | Since OBE-162 PKFare's Create order refuses every order until OBE-169 (PreciseBooking); the placement is asked before the claim, so nothing is booked, sent or charged | Expected until OBE-169; nothing switched PKFare's switch on in a deployed environment (when staff switch it on stays the owner's; the lead's proposal to keep it off until OBE-169 is accepted with the owner's go for wave 89, 2026-12-18). 2026-12-22: since OBE-169 PKFare's placement books, so a PKFare checkout no longer answers this for that reason (an OTA on `manual_review` still gets it, OBE-144); PKFare stays off in every deployed environment |
| A checkout of a PKFare offer answers `504 SUPPLIER_TIMEOUT` with its booking `pending`, or `502 SUPPLIER_ERROR` with its booking `failed` | Since OBE-170 (2027-01-02) PKFare's Check payable decides: `504` when OrderPricing or WalletBalance answers `unknown` (among them PKFare's recorded B207 of a fake with no wallet set, `pnpm stub:pkfare` and the e2e stack) or the release of a refused order is not confirmed, the hold kept and a staff alert `order_not_payable`; `502` when OrderPricing refuses the order (B026, B115) or its hold, the earliest `lastTktTime`, ends at or before the time asked, the order costs more than the expected debit, or the balance is short or its status not VALID: the order is released with one CancelOrder and the hold voided (`failure_code` `SUPPLIER_REJECTED`) | Read the booking's PKFare calls: `SELECT supplier_operation, response_body->>'errorCode' FROM tenant_<key>.supplier_requests WHERE booking_id = 'bkg_…' ORDER BY created_at;` (OrderPricing, WalletBalance, CancelOrder; never a balance). Only a test sets the fake's wallet (`setWallet` of `@velexis/testing/pkfare`), so locally the `504` is expected |
| A carrier's offers are missing from a search, or pricing one answers `409 SOLD_OUT` | Since OBE-191 a Velexis rule with the effect "block a carrier" matched the offer (its validating or marketing carrier, with the route and departure date the rule names): the offer was dropped and counted in `offers_dropped` of `flight_search_sources`, or the priced offer was refused | Read the rule with `GET /v1/admin/supply-rules` of the platform API; the offers of the OTA's own account are never blocked |
| A Velexis source's offer is stored and priced above (or below) the supplier's price, the console's `netPrice` included | Since OBE-192 (2026-12-19) a Velexis rule with the effect "adjust the price" matched it (its carriers, route and first departure date, and the source): the cost price is the supplier's net plus the rule's amount, stored apart (`SELECT net_total, price_adjustment FROM tenant_<key>.flight_offers WHERE id = 'off_…';`, and `price_rule_versions` on the priced offer), and a priced offer keeps the version it pinned | Read the rule with `GET /v1/admin/supply-rules` of the platform API; an OTA's own source is never adjusted, and without a rule nothing changes |
| Card method missing on the storefront | No Stripe test keys (empty, absent or the `_replace_me` dummies of `.env.example`), or `424 PAYMENT_PROVIDER_NOT_CONFIGURED` | Set the three `STRIPE_*_TEST` variables to your own test keys and restart both processes |
| Airline card missing | `AIRLINE_CARD_ENABLED` false, switch `airline_card_enabled_test` off, or suspended after 20 declines (`t:…:ac:suspended`, 1 h) | See the airline-card flow; delete the suspension key locally |
| No e-mails in Mailpit | Worker not running, or `SMTP_URL` wrong | Check port 4001 health; `notifications` rows `pending` with `last_error` |
| A booking that Velexis supplies shows no record locator | 2026-12-03 (OBE-154): for a source Velexis supplies, `recordLocator` is the airline's own reference, and `null` until the airline gives one; the supplier's own reference (its record and `supplier_order_ref`) is never shown in the customer answers, the storefront, the e-mails or the PDFs. Since FIX-W84-CONSOLE (2026-12-11) the console's bookings list and booking answers follow the same rule; since FIX-W85-CONSOLE (2026-12-13) so do a customer's recent bookings, the console's patch e-mail, the ticket issue's e-mail, the review closure's found order and the console's stored events (masked when answered) | Nothing to fix: the booking sync (also a refresh, `?refresh=true`) adds the airline's record once the order holds one; `SELECT reference, origin_system_code, is_primary FROM tenant_<key>.booking_associated_records WHERE booking_id = '<id>';` lists what is stored |
| Booking stays `pending` | Order outcome unknown, reconciler still looking (15 min; since OBE-128 only for an Amadeus booking: a source the reconciliation does not search gets no `reconcile_until` and no job, an open point for the owner); 2026-12-03 (OBE-154): also when the platform could not be read for the booking's source after the order existed (checkout completion answered `504 SUPPLIER_TIMEOUT`) | Watch `reconcile_attempts`; `reconcile_outcome = manual_review` → close the review in the console |
| `403 CSRF_TOKEN_INVALID` from the storefront | Cookie `__Host-vx_csrf` missing or `Origin` not the storefront host | Reload `storefront.get`; use the Vite dev server URL, not 127.0.0.1 mixed with localhost |

Runbooks: `repo:ota/docs/runbooks/README.md` (Redis lost, supplier timeouts, ticketing failures, Stripe incidents,
tenant migration failures, JWT key rotation, airline-card go-live).
