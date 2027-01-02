---
id: architecture
title: OTA API and worker — architecture guide
summary: How ota/backend is built - processes, NestJS modules, the request pipeline, tenant schemas and tenantTx, Redis keys and BullMQ queues, the booking orchestration and every lifecycle, integrations, security, configuration, tests and where to change things.
---

## At a glance

| Item | Value |
|---|---|
| Package | `@velexis/ota-backend` (`repo:ota/backend/package.json`), CommonJS, TypeScript 5.6 strict, Node 24 |
| Framework | NestJS 11 on Express 5; `nestjs-pino`, `nestjs-cls`, `@nestjs/bullmq`, `@nestjs/throttler`, `helmet`, `cookie-parser` |
| API | `repo:ota/backend/src/main.ts` + `repo:ota/backend/src/app.module.ts` → `dist/main.js`, `127.0.0.1:4000` |
| Worker | `repo:ota/backend/src/worker.ts` + `repo:ota/backend/src/worker.module.ts` → `dist/worker.js`, health on `127.0.0.1:4001` |
| CLI | `repo:ota/backend/src/cli.ts` → `dist/cli.js` |
| Contract | `repo:ota/backend/openapi/velexis-ota-booking-api.openapi.yaml` (142 operations: 123 implemented, 19 deferred → `501`) |
| Data | PostgreSQL 16: one [[tenant-schema]] `tenant_<key>` per OTA (role `velexis_ota_app`), `reference` (read), selected `platform` tables (read, cached); Redis 7 (caches, limits, sessions, BullMQ `vx`) |
| Units on the VM | `velexis-ota-api.service`, `velexis-ota-worker.service`; env `/etc/velexis/ota-backend.env` (+ `ota-worker.env` with the provisioner DSN, worker only) |
| Build / test | `pnpm --filter @velexis/ota-backend build`, `test` (unit + contract), `test:int` (PostgreSQL, Redis, Mailpit), `test:xb` (both backends built) |

The build is plain `tsc` plus copies of the e-mail templates, the breached-password list and the PDF fonts into
`dist/`; the script fails when an entry point is missing.

## Components

```diagram
components
```

| Module (`src/…`) | Job | Main tenant tables | Process |
|---|---|---|---|
| `common` | Guards, OpenAPI validation and idempotency interceptors, error filter, cookie writer, CORS, Redis keys, queue names, Clock, ids | `idempotency_keys` | both |
| `tenancy` | Caller and tenant resolution, read-only platform repository and 60 s caches, `vx:invalidate` subscriber, `TenantContext`, [[tenant-tx]] | — (platform read) | both |
| `identity` (+ `identity/staff`) | Customer sign-up/verification/sign-in/sessions/password reset; console sign-in by [[portal-token]], [[staff-session]]s in Redis | `customers`, `customer_identities`, `customer_sessions`, `customer_password_resets`, `customer_consents` | API |
| `account` | Profile, deletion; [[customer-erasure]] job | `customers` and children | API; erasure in worker |
| `storefront` | `storefront.get`, published pages, public images | `storefront_settings`, `storefront_pages`, `storefront_assets` | API |
| `reference` | Airports, airlines, countries, currencies | `reference.*` | API |
| `shopping` | Search, results/facets, offers, upsell, priced offers, ancillaries, fare rules, purge | `flight_searches`, `flight_search_sources` (0007), `flight_offers`, `offer_upsells`, `priced_offers` | API (+ purge in worker) |
| `pricing` | Markup and fee engine, card fees | `markup_rules`, `fee_rules` | both |
| `checkout` | Checkout aggregate, expiry job | `checkouts`, `checkout_*` | both |
| `payments` | [[payment-gateway]] (Stripe in three [[account-mode]]s, airline card), webhooks, Stripe events, capture/void/refund jobs, authorisation watch | `payments`, `payment_events`, `refunds` | both |
| `bookings` | Orchestration, ticketing, [[booking-sync]], [[reconciliation]], change and cancel, my bookings, guest lookup; since OBE-168 the repository of `booking_supplier_orders` (`supplier-orders.repository.ts`, provided in both processes; since OBE-175 the watchdog `supply.paid_unticketed_watch` reads it and sets the open-case mark through `markOpenCase`; nothing adds a row yet, OBE-169 to OBE-174 write it; 2026-12-22 (OBE-169): the first writer is checkout.complete for a source paid from a supplier balance, which inserts the booking's flight order and sets its order write-ahead (`insertOrder`, `setOrderWriteAhead`) in one transaction under the booking's lock before the order request leaves, and `recordOrderRef` writes a created order's number once; a lost answer leaves the number empty) | `bookings`, `booking_*` | both |
| `documents` | Itinerary and e-ticket receipt PDFs, [[signed-url]] downloads | `booking_documents` | both |
| `notifications` | [[outbox]], templates, renderer, SMTP mailer, [[staff-alert]] recipients | `notifications`, `notification_templates` | both (send: worker) |
| `supply` | The ingestion engine's first parts, the door between business code and the suppliers: `supply/interface/` (types and constants only, OBE-110); the supply registry `supply/registry/supply-registry.ts` (OBE-112: the sources that are on for a tenant and an environment, until OBE-146 the tenant's Amadeus connection while its row was `active`, read through the platform cache, and since OBE-146 the sources that sell, below; the adapter of a supplier, an unknown supplier being a typed failure; a source's capabilities), provided by `SupplyModule` (`supply/supply.module.ts`, on the API's `TenancyModule.forApi()` and, since OBE-115, `AmadeusModule`; since OBE-134 also its worker twin `SupplyWorkerModule` on `TenancyModule.forWorker()` and `AmadeusWorkerModule`), which only the engine's modules imported (`SupplyEngineModule`, and `SupplyEngineWorkerModule` its twin) until OBE-138 (below); the offer readers `supply/readers/` (OBE-118: the payload of a stored `flight_offers` or `priced_offers` row is read by the offer reader of the row's `supplier`, a supplier without a reader being an internal error); the common call log `supply/supplier-requests.repository.ts` (OBE-111); the engine core `supply/engine/` (OBE-114: the action table, the three hooks with their checks, routing by the row's source, one pipeline for every action; a failing hook fails Search, Price and Create order closed, lets the six other actions go on and writes one error log event `supply.hook_failed`, never a staff alert of the OTA), provided by `SupplyEngineModule`, with no handler bound until OBE-190, which binds the supplier selection at Search's pre-action in the API (the worker twin binds none), and which no business module imported before OBE-115: `ShoppingModule` imports it since OBE-115 (Search, and since OBE-120 Price) and `BookingsModule` since OBE-134 (Read order), and the worker's `BookingsWorkerModule` imports its twin `SupplyEngineWorkerModule`; the other Amadeus calls (since OBE-131 not the card fee re-quote, since OBE-128 not Create order and since OBE-132 not the issue step of checkout completion, since OBE-133 not the ticketing job and since OBE-137 not the contact change and the console's booking actions, below) still go to the Amadeus client until their tasks move them (after wave 83 no business service calls the client for an order: the console's Amadeus-only tools reach it through the tools class, OBE-138, and the orchestrator keeps only an unused `AmadeusClient` constructor parameter, for OBE-141), and since OBE-130 the extras catalogue and the price with extras (checkout.setAncillaries, the re-price of checkout.complete) go through the engine's extras (`SupplyEngine.extrasCatalogue`, `SupplyEngine.priceWithExtras`) to the source of the priced offer's row, for a source whose capability "Extras" sells bags or seats; a source that sells none gets an empty catalogue with no call, and `CheckoutModule` imports `SupplyEngineModule` (the names are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it; 2026-12-02: accepted with the owner's go for wave 79); the supply rules `supply/rules/` (OBE-189; plan A2 and A20, accepted with the owner's go for wave 75 on 2026-11-29: a rule is data, with a hook, conditions, exactly one effect of a fixed list, a priority, an active window and a version; a parser that refuses an unknown field, a second effect, an effect that does not fit its hook, a value outside its bounds and any stored code, and a matcher; pure; since OBE-190 the supplier selection (`supply/rules/supplier-selection.ts`) applies Velexis's rules with the effect "exclude a source" at Search's pre-action, since OBE-191 the carrier rules (`supply/rules/carrier-rules.ts`) apply those with the effect "block a carrier" at the post-action points of Search (the offers are dropped) and Price (`409 SOLD_OUT`), both reading a source's owner through one function (`supply/rules/shared-facts.ts`), since OBE-193 the settings resolver (below) applies the effects "set a deadline", "set a share" and "prefer a source", and since OBE-192 (2026-12-19) the price rules (`supply/rules/price-rules.ts`) apply those with the effect "adjust the price" at the post-action points of Search and Price (below); reusing the markup scope parser and matcher of `pricing/rule-matcher.ts`; ADR-0030 question 16, (45c), stays open, so no effect was added for it; since PBE-088 the folder also holds the reader of Velexis's supply rules, `supply/rules/velexis-rules.reader.ts` (`VelexisSupplyRulesReader`), which takes the rules that apply to a tenant in one environment from the platform cache, writes their sources back as current supply ids (since FIX-W90-RULES-MEMO, 2026-12-20, looking each source up at most once per read, the read's rules sharing that answer, nothing kept across reads, and a look-up that fails still failing the read), parses each with that parser and skips a refused one, logged by its id and reason, and `supply/rules/platform-contract.ts`, which fails the type check unless the hooks, effects and condition fields equal the platform's generated types; nothing called the reader until OBE-190 (below), and its names are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it; 2026-12-02: accepted with the owner's go for wave 79). The module on `TenancyModule.forApi()` only, the names and files of OBE-112's declaration and OBE-118's readers, and the mapper keeping `parseOffer` until OBE-119 are Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change it; 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals"); the engine's names, its module and the event's fields are Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it; 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals"). 2026-11-29 (OBE-119): the readers also hold each supplier's priced-offer reader (`pricedOfferReaderOf`: a priced offer's answer, stored or fresh, is read by the reader of the priced offer's supplier, a supplier without one being an internal error), the offers of a priced offer are matched by their supplier offer reference, and the mapper no longer exports `parseOffer`; the pricing snapshot is read in version 1 and version 2 and was still written in version 1 until OBE-162 (2026-12-18), since when every new priced offer, an Amadeus one included, is written in version 2. The name `pricedOfferReaderOf` and the file `priced-offer-reader.ts` are Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals"). 2026-11-29 (OBE-115): `flights.search` runs through the engine: `ShoppingModule` imports `SupplyEngineModule`, so the engine and the registry are in the API's graph, still with no handler bound, and `SupplyModule` imports `AmadeusModule` for the adapter's Search call. The engine prepares each source (the sources that are not on included, so request problems and the single-flight key stay as before), sends every source that is on at once, each within its own deadline (the adapter's, for Amadeus the client's 30 s; 30 s without one), answers `timed_out` itself at the deadline, and fails a search only when no called source answers. The engine's Search names, the deadlines and the failure rule's error are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave"). 2026-11-29 (OBE-120): `ShoppingModule` imports `SupplyEngineModule` and `SupplyModule` imports `AmadeusModule`, so the API loads the registry and the engine (the worker does not, until OBE-134 below); the three Flight Offers Price calls of `shopping/priced-offers.service.ts` (flights.price, the re-price of checkout.complete, the later loads of a priced offer) go through the engine's Price action (`SupplyEngine.price`) to the source their rows name, and flights.price refuses offers of more than one source (`422 OFFER_COMBINATION_INVALID`, `details.reason` `different_source`) before any call (the value `different_source` was accepted with the owner's go for wave 75 on 2026-11-29). The names `PriceAnswer`, `PriceSupplement` (`storedRequest`) and `PriceCallContext` (`bookingId`) are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave"). 2026-11-29 (OBE-134): the booking sync and the refreshes read an order through the engine's Read order (`SupplyEngine.readOrder`: `order`, `not_found` or `unavailable`, by the booking row's supplier; its hooks observe only), so the registry and the engine are loaded in both processes: `BookingsModule` imports `SupplyEngineModule`, `BookingsWorkerModule` its worker twin `SupplyEngineWorkerModule` on `SupplyWorkerModule` (the worker's tenancy module and Amadeus client), and `SupplyModule` imports `AmadeusModule`, whose client the Amadeus adapter takes. The readers also hold each supplier's reader of a booking's stored order snapshot (`orderSnapshotReaderOf`: a supplier without one is an internal error, and a reader reads no other supplier's snapshot). The worker twins, `SupplyEngine.readOrder`, the interface's Read order names and `orderSnapshotReaderOf` are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave"). 2026-11-30 (OBE-146): the registry takes its sources from the supply source resolver `supply/registry/supply-source-resolver.ts` (a provider of both supply modules, not exported), which reads the platform's supply registry through `PlatformCache`: a source is on only while it sells (its supplier switched on in the environment, the OTA's row switched on and `active`, the source without a stop and with a current supply id), and each source carries its supply id, which flights.search stores. The Amadeus connection resolver applies the same rule at the call (`supplyRefusal` of `tenancy/platform-read.types.ts`): a new sale (the office roles `shopping` and `create`: a search, a pricing, an upsell, Create order) needs a source that sells and is refused otherwise with `424 SUPPLIER_NOT_CONFIGURED`, while existing offers and bookings are served whatever the switches and the stop as long as the OTA's row is `active`. The host guard `supply/registry/supply-host-guard.ts` gives every supplier one host order (the environment's override, then the account's host, then the supplier's official host), never lets a `test` source reach a production host and, with `APP_ENV=production`, passes only the official host; no caller uses it yet (the PKFare client of OBE-159 will be the first; 2026-12-03 (OBE-159): the PKFare client takes its host only from the guard's answer, through `SupplierHostResolver` in the same file, but no module provides the resolver or binds the client until OBE-160, which does since 2026-12-16), and the Amadeus client keeps its connection resolver's own order, without the production rule. The host order and the production rule (the OTA part of the lead's ruling S6, OBE-146 step 4) are accepted with the owner's go for wave 76 on 2026-11-30; the rule's place in `tenancy`, the names and reasons of the resolver and the guard, and the resolver left unexported are Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77"). 2026-11-30 (OBE-116): the engine merges a search's answers before the post-merge hooks (`supply/engine/merge.ts`, a pure function): one currency and no conversion (a source whose adapter declares currencies without the search's is skipped with the reason `currency` before any call, and an offer in another currency is dropped and counted for its source), and at most the search's limit, which `SearchesService` gives, shared equally among the sources that answered, the remainder to the first in the registry's order and a short source's rest passing to the others; with one source the merged list is today's cut. Equal shares (half of the plan's assumption A17) and the settings object with its defaults in code (OBE-116's note of 2026-11-25) are accepted with the owner's go for wave 76 on 2026-11-30; `merge.ts` and its names, among them `MergeSettings` and `DEFAULT_MERGE_SETTINGS`, are Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77"). 2026-11-30 (OBE-117): the merge also removes like-for-like duplicates across sources, after the currency and before the shares (`removeDuplicates`, `likeForLikeKey`): offers of two sources with the same flights, cabins, included checked bags and change and refund conditions keep one source's, chosen by the settings' preferred source (a supply id) and minimum saving, by default the cheaper with a tie to the first source in the registry's order; an offer with an unknown condition always stays, and a removed offer is not stored and counts as dropped for its source. The defaults, the unknown condition, the total compared and the second half of A17 and A18 are accepted with the owner's go for wave 77 on 2026-11-30; the names and the finer rules of the winner are Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it. 2026-12-01: accepted with the owner's go for wave 78. 2026-11-30 (OBE-121): upsell is a capability, the declaration's sixth row `upsell` after the plan's five, and flights.upsell goes through the engine's Upsell (`capabilitiesOf`, `prepareUpsell`, `upsell`) to the source of the base offer's row, with the hooks of Price, failing closed as Price does; a source that does not declare it is not called, and its upsell answers `no_upsell` without alternatives. The row's name, values and place and the engine's Upsell names are Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77"). The hooks of Price around the upsell and its closed failure (the lead's ruling S14, its upsell sentence, and OBE-121's note of 2026-11-25) are accepted with the owner's go for wave 76 on 2026-11-30. The effect codes, the stored shape, the bounds and the names of `supply/rules/` are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave"). 2026-11-30 (OBE-138): the Amadeus tools class `supply/tools/amadeus-tool-calls.ts` (`AmadeusToolCalls`) is the one door from business code to the Amadeus client for the Amadeus-only tools: one method per call line of the raw reads, the PNR lookup and import, `console.queues.list` and the queue poller, and the own-account guard `ownAccount`, which the gate of the 15 tool operations and `ConsoleTenant.supplierTools` ask; the class refuses nothing by itself (the queue poller polls every OTA, as the block's step 3 says; the PNR lookup by record locator stays served for every OTA until OBE-149, the part of OBE-138's note of 2026-11-25 that it builds, accepted with the owner's go for wave 76 on 2026-11-30). Both supply modules provide it and export it beside the registry, so the engine's modules are no longer their only importers: the global `ConsoleModule` imports `SupplyModule` and re-exports it, and `JobsModule` imports `SupplyWorkerModule`, which also imports `AmadeusToolsResolverWorkerModule` for the worker's connection resolver. The class, its file, its method names and re-exports, the worker's resolver module and the re-export of the whole `SupplyModule` are Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77"). 2026-11-30 (OBE-136): Cancel or release joins the interface and the engine (`SupplyEngine.cancelOrRelease`, by the booking row's supplier, its hooks observe only): bookings.cancel and console.bookings.cancel send their cancellation through it and take each of its six outcomes on today's path, the worker's check of a cancellation without an answer reads the order with Read order, and the mode of the quote, of the staff cancellation's step and of console.bookings.get's `cancellationMode` weighs the capability "Cancel, void, refund, change" of the booking's source (`servicedModeOf` of `bookings/cancellation-mode.ts`): by API today's rule, by request or missing a `request_only` with nothing sent (`ConsoleBookingsService` reads the declaration from the registry). The engine's method, the interface's Cancel or release names and the operation each mode asks are Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it. 2026-12-01: accepted with the owner's go for wave 78. 2026-12-01 (OBE-135): the reconciliation's search for a lost order and the review closure's read of a record locator go through the engine's Find order (`SupplyEngine.findOrder`: `found`, `absent` or `incomplete`, by the booking row's supplier; no hook), whose Amadeus call (`supply/adapters/amadeus/find-order-call.ts`) holds the queue-and-remark search moved from `reconcile.service.ts`; only `absent` lets the reconciliation fail a booking, and a source whose capability "Find order" is `none` is never searched, its booking going to the staff's review. `ConsoleModule` imports `SupplyEngineModule` for the closure. The method, the gap `not_searchable` and the module import are Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it. 2026-12-01: accepted with the owner's go for wave 78. 2026-12-01 (OBE-131): the card-fee quote is a capability, the declaration's seventh row `cardFeeQuote` after the upsell, and `CardFees.quote` (`payments/card-fees.ts`) asks it of the priced offer's source and, with it, quotes through the engine (`SupplyEngine.quoteCardFee`, by the priced offer's row, no hook), whose Amadeus call (`supply/adapters/amadeus/card-fee-call.ts`, with `cardFeeRequest`, `quotedCardFee` and `changedFares` moved into `card-fee-request.ts`) sends the request of before; a source without it is not called and adds no supplier fee. `PaymentsModule` imports `SupplyEngineModule` for it. The row's name, the engine's method and the module import are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the owner's go for wave 79. 2026-12-01 (OBE-139): the interface gains two optional members, the service request and the notification, and the engine an entry for each, which no business code calls yet: `SupplyEngine.serviceRequest` asks a source for a void, a refund or a change (a quote or the request itself), by the booking row's supplier, and calls only an adapter that declares the kind by API or by request and has the member (the Amadeus adapter has neither member); its hooks observe only. `SupplyEngine.notification` reads a source's inbound message into its trigger, our reference of the order alone, and its only reaction is Read order of the booking its caller finds by it; a message that names no known booking of the source is dropped and counted (`supply.notification_dropped`, counts and ids only). The endpoint for notifications is OBE-182's. The names are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the owner's go for wave 79. 2026-12-02 (OBE-148): offers, priced offers and bookings answer the supply id their row was written with (`supplyId`, in every scope; a row without one answers without it), and console scope adds `supplyLabel`, `Velexis` for a Velexis source and the supplier for the OTA's own: `supply/registry/supply-label.ts` holds plain functions (no provider, so `SupplyModule` is unchanged) that tell a supply id's source, current or retired, through `PlatformCache` by the rule of OBE-197's support check, and `supply/registry/supply-label.interceptor.ts` (`SupplyLabelInterceptor`, on the shopping controllers and the console's booking and customer controllers) adds the label to a console-scope answer after the request's tenant transaction. The functions' and the interceptor's names and place, the label added after the transaction without the row's supplier, and the own source's label as the source row's supplier are Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the owner's go for wave 80. A platform that cannot be read while labelling answers `503 SERVICE_UNAVAILABLE`, as every other platform read of a console call does, which is Proposed (lead) too, made after the owner's go for wave 79 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the owner's go for wave 80. 2026-12-02 (OBE-190): the supplier selection (`supply/rules/supplier-selection.ts`) is the first bound handler. The API's `SupplyEngineModule` binds it at Search's pre-action and at no other point, and provides `VelexisSupplyRulesReader` and the handler (importing `TenancyModule.forApi()` for the platform cache); the worker twin keeps `NO_HOOK_BINDINGS`, since Search runs in the API only. It reads Velexis's rules of the tenant and environment and keeps those of the pre-action hook with the effect "exclude a source", matched by the first journey's origin, destination and departure date and by the airlines the search names. For each Velexis source (its supply id names a source with the credential source `velexis`, no tenant, the search's environment and the source's supplier) the first matching rule by priority, then id, that names the source or no source removes it: no adapter call, and its `flight_search_sources` row is `skipped` with the skip reason `rule:<rule id>@<version>`. A source of the OTA's own account, one without a supply id and one whose id names no Velexis source are never removed. A rule that removes every source answers `424 SUPPLIER_NOT_CONFIGURED` (the search `failed`); a rule read that fails makes the search fail closed with `503 SERVICE_UNAVAILABLE` (one `supply.hook_failed` naming the handler, never a rule). The file and the handler's names, the skip reason's text, the facts read from the search and the binding in `SupplyEngineModule` alone are Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the owner's go for wave 80. 2026-12-03 (OBE-191): the carrier rules (`supply/rules/carrier-rules.ts`) are the second bound handler: `apiHookBindings` binds them after the supplier selection at the post-action points of Search and Price, and the worker twin still keeps `NO_HOOK_BINDINGS` (Search and Price run in the API only). They read an offer's carriers (the validating airlines and every segment's marketing carrier), its route (the first itinerary's first departure and last arrival airports), its first departure date and the source's supply id; a rule that also names cabins, countries, traveller or trip types, content types or channels matches no offer at this point. At Price a match refuses the whole priced offer with `409 SOLD_OUT` (flights.price, flights.upsell, the re-price of checkout.complete and the extras catalogue of checkout.setAncillaries), while the two loads of a priced offer (flights.getAncillaries and flights.getFareRules, `PRICED_OFFER_LOADS`) read no rule. A priced offer whose offers have different supply ids has none, so no rule applies (flights.price refuses offers of two sources today). The price with selections (checkout.setAncillaries, and checkout.complete with extras) runs no post-action point (OBE-130), so a carrier blocked after the extras were chosen is still sold through a checkout with extras: a gap named for OBE-130's point. An OTA's own source is never touched. The file, the class `CarrierRules`, the constant `CARRIER_RULES` ("carrier rules"), the facts read, the whole priced offer refused, the loads left unrefused, `supply/rules/shared-facts.ts` and the binding after the selection are Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it. 2026-12-03: accepted with the owner's go for wave 81. 2026-12-19 (OBE-192): the price rules (`supply/rules/price-rules.ts`) are the third bound handler: `apiHookBindings` binds them after the carrier rules at the post-action points of Search and Price, and the worker twin still keeps `NO_HOOK_BINDINGS` (Search, Price and the upsell run in the API only). For each offer of a Velexis source they apply the first matching Velexis rule with the effect "adjust the price" by priority, then id, with no stacking, read by the carrier rules' facts and the source's supply id, and add its amount to the offer's `base`, `total` and `grandTotal` (Key flows, below). A post-action result of Search and Price may name, beside its offers, the rule applied to each offer whose price it changed (`rules`, `HookPriceRule`, the text `rule:<id>@<version>`), checked as the pre-action's skip reasons are (`KeptOffers` in `supply/engine/checks.ts`); the engine answers each such offer with `priceRule` (`OfferPriceRule`: the rule and the source's own `grandTotal`) inside the backend only, which the services store as the adjustment and the pins, and passes the expected debit on unchanged; `SearchQuery`, `PriceQuery`, `UpsellQuery` and `ExtrasCatalogueQuery` gain the optional `minorUnits`, which no adapter reads. The file, the class `PriceRules`, the constant `PRICE_RULES` ("price rules"), the binding after the carrier rules and these names are Proposed (lead), made after the owner's go for wave 90 and named in the wave's report, where the owner may change it. 2026-12-21: accepted with the owner's go for wave 91. 2026-12-03 (OBE-159): the PKFare client (`supply/adapters/pkfare/pkfare.client.ts`) sends every PKFare call as one JSON POST signed with PKFare's legacy MD5 sign (`signature.ts`). It takes its host from `SupplierHostResolver`, decrypts the partner key of Velexis's [[supplier-account]] in memory and never caches, stores or logs it, follows no redirect, keeps each operation within its time-out (`limits.ts`), never sends a request twice, and writes one `supplier_requests` row per call (provider `pkfare`, tenant migration `0013`). No module provides it yet: the PKFare adapter of OBE-160 is its first caller (2026-12-16: since OBE-160 both supply modules provide it, below). Its names, shapes and log events are Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it. 2026-12-03: accepted with the owner's go for wave 81; (46a), which version set the calls from OBE-160 on use, stays open (2026-12-16: the owner answered it with the go for wave 87, "build on the recorded set", so OBE-160's Shopping calls `/json/shoppingV10`). 2026-12-08 (OBE-193): stored rules set each source's search deadline, its share of the limit, and the preferred source with its minimum saving. The settings resolver (`supply/rules/search-settings.ts`, `SearchSettingsRules`) is no hook binding: it is the engine's optional fourth constructor parameter (`SEARCH_SETTINGS_RESOLVER`), which `SupplyEngineModule` provides in the API and the worker twin does not, so `apiHookBindings` and its order stay as they were and an engine without it keeps the defaults in code. The engine asks it once per search, after the pre-action point and before the fan-out, with the sources to call; it reads the rules once more and, per setting, takes the first matching rule by priority, else the default. A rule's deadline replaces the declared one at `deadlineOf`; the shares (`RuleShares`, `ruleShares` of `engine/merge.ts`: a share's place, the rest equally to the sources without one, the unused part passed on) and the preferred source go to the merge. A deadline or share applies to a Velexis source only, and a search that calls the OTA's own source keeps the merge's defaults. A rule read that fails closes the search with `503` and one `supply.hook_failed` event naming the resolver. The names, the one call per search and these readings are Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the owner may change it. 2026-12-08: accepted with the owner's go for wave 82. 2026-12-17 (FIX-W88-ENGINE-DEADLINE): the engine applies a search deadline only up to `MAX_SEARCH_DEADLINE_MS`, 2^31 − 1 ms, the longest delay Node's `setTimeout` keeps (a longer one fired at once): at `deadlineOf` a rule's deadline above it counts as none, so the declared one applies, and a declared one above it counts as none, so the default 30 000 ms applies; the resolver's check of a rule's shape is unchanged, and no deadline in use is near the bound (a rule's lies between 1 000 and 30 000 ms). The constant's name and place, the bound at `deadlineOf` only and the three unit cases are Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it. 2026-12-18: accepted with the owner's go for wave 89. 2026-12-16 (OBE-160): the registry holds a second adapter, PKFare's (`supply/adapters/pkfare/pkfare.adapter.ts`), registered after Amadeus's in `SupplyModule` and `SupplyWorkerModule` (`REGISTERED_SUPPLIERS` names `amadeus` and `pkfare`, so a tenant without a PKFare connection has PKFare's `no_connection` among its sources that are not on), and both modules now provide the PKFare client, `SupplierRequestsRepository`, `SupplierHostResolver` and the target of the adapter's calls (`PKFARE_TARGETS`: the tenant's PKFare source that sells, through the supply source resolver, and its guarded host and Velexis account, through `SupplierHostResolver`), with the client's fetch and key providers in the adapter's folder (`providers.ts`); `supply/readers/` reads a stored PKFare offer with the adapter's offer reader (completed by OBE-161 on 2026-12-17: the complete price reference, the content type and the bags) and, since OBE-162 (2026-12-18), a PKFare priced offer with the adapter's priced-offer reader (`priced-offer-reader.ts`); PKFare has no reader of a booking's snapshot yet (PKFare bookings are OBE-169's; 2026-12-22: since OBE-169 the adapter's snapshot reader `order-reader.ts`, `PKFARE_ORDER_SNAPSHOT_READER`, below). The adapter had its declaration, its search call and a price call that answered `503 SUPPLIER_UNAVAILABLE` and sent nothing; since OBE-162 the price call prices with PrecisePricing, and the adapter also has a Create order (`create-order-call.ts`) whose placement refuses every order with `422 UNPROCESSABLE` `offer_not_bookable` before anything is sent, until OBE-169 replaces it, so no PKFare booking can exist before then (the search and price flow under Key flows). Its names, the declaration's values, the error table, the stored copy and the `503` it answered before OBE-162 are Proposed (lead), made after the owner's go for wave 87 and named in the wave's report, where the owner may change it. 2026-12-17: accepted with the owner's go for wave 88. Since OBE-165 (2026-12-18) the price call also answers, for a pricing stored as a priced offer, its expected debit (`expectedDebit`, an optional member of the priced answer of `PriceCallResult` in `supply/interface/adapter.ts`, which the engine passes on unchanged), and the adapter's target names the account's wallet currency (`walletCurrency`, required). Since OBE-164 (2026-12-22) the price call asks Penalty after a PrecisePricing that confirms the offer (`penalty.ts`) and never prices a PKFare offer without readable fare rules. Since OBE-221 (2026-12-22) the priced-offer reader also carries PKFare's rules on the travellers (`travellerRules`, the interface's optional `TravellerRules`), which checkout.setTravelers applies. Since OBE-169 (2026-12-22) the Create order books with one PreciseBooking (`create-order-call.ts`, `precise-booking.ts`) with Velexis's contact of the configuration, the placement answers `pricesAgainBeforeOrder` (the interface's optional `OrderPlacement` member), and `supply/readers/` reads a PKFare booking's snapshot with the adapter's snapshot reader (`order-reader.ts`) under `pkfare`, so a PKFare booking can exist where PKFare sells (the [[pkfare-fake]], locally and in tests); Check payable is OBE-170's, so until then a created PKFare order leaves its booking `pending` (Key flows; 2027-01-02: since OBE-170, merged in wave 100, the adapter's Check payable, `check-payable-call.ts`, sends OrderPricing and then, only after a payable answer, WalletBalance, and its Cancel or release, `cancel-order-call.ts`, sends CancelOrder for an order that Check payable refused, so a created PKFare order is captured, released or left `pending` by their answers; with no wallet set on the fake, PKFare's recorded B207 still leaves it `pending`). Since OBE-167 (2026-12-23) its search deadline is 8200 ms, provisional until PKFare confirms it. PKFare stays off in every deployed environment. | `supplier_requests` | both (the API loads the registry and the engine since OBE-115 and OBE-120, the worker since OBE-134; the tools class in both since OBE-138) |
| `supply/adapters/amadeus` | The only Amadeus caller (the folder `src/amadeus` until OBE-111): connection resolver, token provider, [[rate-limit-bucket]]s, timeouts, error mapper; the adapter's capability declaration `amadeus.adapter.ts` (OBE-112) and its offer reader `offer-reader.ts` (`parseOffer` and its helpers, moved there from `shopping/offers.mapper.ts` by OBE-118; the mapper's own `parseOffer` only asks that reader through `supply/readers/` until OBE-119), its priced-offer reader `priced-offer-reader.ts` (`readPricingReply` and `confirmedOffersOf`, moved there from `shopping/priced-offers.mapper.ts` by OBE-119, when the mapper's `parseOffer` went), its Search request and call (`search-request.ts`, `buildAmadeusSearch`, the adapter's pure `prepare`, moved there from `shopping/offers.mapper.ts`, and `search-call.ts`, `AmadeusSearchCall`, which sends it within the engine's deadline and reads the answer; OBE-115), its order reader `order-reader.ts` (`readCreatedOrder`, moved there from `bookings/order-recorder.ts`, which re-exported it until OBE-141 removed the re-export, and `neutralOrderOf`, which redacts the order into the neutral order the record step stores as given; OBE-127; the file `order-reader.ts` and the name `neutralOrderOf` are Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it; 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals"); the record step (`bookings/order-recorder.ts`) writes `amadeus_order_id` only when the booking's supplier is `amadeus`, a test of a supplier's name that is also Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it; 2026-11-29: not settled by the owner's go for wave 75; the test of a supplier's name stays for the owner (plan §4.2); 2026-11-30: not settled by the go for wave 76 either; 2026-11-30: nor by the go for wave 77; 2026-12-01: not settled by the owner's go for wave 78; stays for the owner; 2026-12-02: not settled by the owner's go for wave 79; stays for the owner; 2026-12-02: not settled by the owner's go for wave 80; stays for the owner; 2026-12-03: not settled by the owner's go for wave 81 either); its price call `price-call.ts` (`AmadeusPriceCall`, OBE-120: the request built by `buildPricingRequest`, moved with its helpers from `shopping/priced-offers.mapper.ts` to `price-request.ts`, then `quoteAirOffers`, the answer classified as `priced`, `sold_out`, `refused` or `unavailable` with today's error; the adapter's one constructor parameter is the client; the class and file names, the supplement `storedRequest`, the outcome of each client error, an unconfirmed answer as `unavailable` and the client's timeout as Price's only deadline are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it; 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave")), and since OBE-134 its Read order call `read-order-call.ts` (Flight Order Management GET for the booking sync and the refreshes, on the client that is the adapter's one constructor parameter) and the reader of an Amadeus booking's stored order snapshot (`AMADEUS_ORDER_SNAPSHOT_READER` in `order-reader.ts`; the files `read-order-call.ts` and `supplier.ts` and these names are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it; 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave")), and since OBE-121 its upsell call `upsell-call.ts` (`AmadeusUpsellCall`: today's `buildUpsellRequest`, moved to `upsell-request.ts`, then Branded Fares Upsell; the class and file names are Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it; 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77")), and since OBE-136 its Cancel or release call `cancel-order-call.ts` (`AmadeusCancelOrderCall`: Flight Order Management DELETE, its failures classified by `deleteFailureOf`, which moved unchanged from `bookings/cancellation.service.ts` into `order-failures.ts` with `createFailureKind`, which `bookings/booking-orchestrator.service.ts` imports from there and re-exports; the class and file names are Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it; 2026-12-01: accepted with the owner's go for wave 78), and since OBE-135 its Find order call `find-order-call.ts` (`AmadeusFindOrderCall`: the reconciliation's queue-and-remark search, moved from `bookings/reconcile.service.ts`, and the review closure's read by record locator, moved from `console/review-closure.service.ts`; only an order that carries the booking's remark `VELEXIS <reference>` is `found`, and a search that could not read every PNR that may be the order is `incomplete`; the class and file names are Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it; 2026-12-01: accepted with the owner's go for wave 78); each call writes a [[supplier-request]] row through the common call log `supply/supplier-requests.repository.ts` | `supplier_requests` | both |
| `console` | Console bookings, [[pnr-import]], queues, customers, supplier log, [[raw-amadeus]], payments; the Amadeus tools gate (`amadeus-tools.guard.ts`, OBE-106); [[staff-action]] writer; review closure; [[queue-poller]]. Since OBE-138 the raw reads, the PNR lookup and import, the queues and the poller reach Amadeus through the tools class `supply/tools/amadeus-tool-calls.ts`, and the global `ConsoleModule` imports and re-exports `SupplyModule`; the staff cancellation goes through `CancellationService` and the engine's Cancel or release since OBE-136; since OBE-135 the review closure finds an order through the engine's Find order; since OBE-137 the other booking actions go through the engine too (console.bookings.patch through Update order, the retrieve, the resync before an issue and the read after an unknown issue through Read order, console.bookings.issue through Request ticketing), and every console operation refuses a source without the capability by one rule (`consoleSourceRefusalOf`) before any call; since OBE-156 the booking's action list (`consoleActions`) takes the source's capabilities and answers the neutral reason `not_supported`, and since OBE-152 console scope answers no verbatim supplier detail for a source Velexis supplies (below) | `staff_actions`, `queue_snapshots` | API (+ poller in worker) |
| `support` | The support interface of the platform admin's [[support-caller]] (OBE-196, the tag `Support`): `redeemSupportHandoff` takes a one-time [[support-handoff]] from Redis and opens a support token; since OBE-197 four reads of the booking with that token (`repo:ota/backend/src/support/support-reads.service.ts`: the view, a fresh Read order through the engine, the call log, the queue snapshots of the OTA's Velexis offices), each audited, `404` for a booking on an own account; no app calls it yet (PAD-022) | `staff_actions` (actor `platform_staff`) | API |
| `settings` | Markup and fee rules, storefront settings, pages, assets, templates | settings tables | API |
| `provisioning` | [[ota-tenant-ops]] consumer, seeds, [[platform-tenant-events]] producer | whole schema (DDL as `velexis_provisioner`) | worker |
| `jobs` | Schedulers, per-tenant [[fan-out]], retention; provides the [[queue-poller]], which since OBE-138 reads Amadeus through the tools class of `SupplyWorkerModule`, which `JobsModule` imports | many | worker |
| `health` | `/health/live`, `/health/ready`; the worker's readiness adds its queues and, since OBE-175, `oldestOpenCaseSeconds` (from `opencases:oldest`) | — | both |

Rules: a controller calls one service method; services own transactions; only `supply/adapters/amadeus`, `payments`,
`notifications` and `documents` talk to the outside; `storefront` never depends on `settings` (a source scan,
`repo:ota/backend/src/storefront/module-direction.test.ts`, guards it). Since X-060 three ESLint rules of
`repo:eslint.config.mjs` hold the supplier boundary for the production code of `src/`: business code imports nothing
from `src/supply/adapters/` (until OBE-141 except the files of `ADAPTER_IMPORT_LIST`, a list that only shrank until phase
E ended; since OBE-141 without exception, below); an
adapter imports no business module (`shopping`, `checkout`, `bookings`, `payments`, `console`, `pricing`); and only
the adapters call `fetch` or an HTTP client. `repo:ota/backend/src/lint-rules.test.ts` proves each rule. The list's
name and form, the three tasks that remove the orchestrator's entry, the rules' messages and the exception of an
adapter's unit tests are Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where
the owner may change it. 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals"). Since OBE-115,
OBE-120 and OBE-134 the list no longer holds `shopping/searches.service.ts`, `shopping/priced-offers.service.ts` or
`bookings/booking-sync.service.ts`: search, pricing and the booking sync reach Amadeus through the engine. Since
OBE-121 it no longer holds `shopping/upsell.service.ts` either: the upsell reaches its source through the engine.
Since OBE-138 it no longer holds the gate `console/amadeus-tools.guard.ts`, the four tool files
(`console/raw-amadeus.service.ts`, `console/pnr-import.service.ts`, `console/queues.service.ts`,
`console/queue-poller.processor.ts`) or `identity/staff/staff-auth.service.ts`: the Amadeus tools reach the client
through the tools class `supply/tools/amadeus-tool-calls.ts`, whose file re-exports the names they need;
`console/console.module.ts` and `jobs/jobs.module.ts` keep their entries until OBE-141. Since OBE-136 it no longer
holds `bookings/cancellation.service.ts`: bookings.cancel, console.bookings.cancel and the worker's check of a
cancellation reach the supplier through the engine. Since OBE-135 it no longer holds
`console/review-closure.service.ts`: the review closure finds an order through the engine's Find order. Since
OBE-130 it no longer holds `checkout/ancillaries.service.ts`: the extras catalogue and the price with extras reach
their source through the engine; `checkout/checkout.module.ts` keeps its entry until OBE-141, and
`bookings/booking-orchestrator.service.ts` keeps its entry, which still names OBE-128, OBE-130 and OBE-132: since
OBE-128 its Create order reaches the source through the engine, but the file keeps adapter imports (among them the
re-export of `createFailureKind` for its two callers) until OBE-132. Since OBE-132 its Flight Order Issue goes through
the engine too; its adapter imports left are the re-export of `createFailureKind` and the `AmadeusClient` type of a
constructor parameter that is no longer used (a test outside OBE-132's files builds the orchestrator with it), so the
entry stays: OBE-137 left it, with that parameter, for OBE-141 (the lead's recommendation, needing no word). Since
OBE-137 the list no longer holds `bookings/booking-changes.service.ts` or `console/console-booking-actions.service.ts`,
and since OBE-133 no longer `bookings/ticketing.service.ts`: the contact change, the console's booking actions and the
ticketing job reach their source through the engine. Since OBE-128 `bookings/order-request.builder.ts`
has an entry too, for its re-export of `buildCreateOrderRequest` and the names that moved with it until OBE-141. Since OBE-131 it no longer holds
`payments/card-fees.ts`: the card-fee quote reaches its source through the engine; `payments/payments.module.ts` keeps
its entry until OBE-141.
`bookings/reconcile.service.ts` keeps its entry until OBE-141, for its re-export of `RECONCILE_QUEUE_LIST_MAX` and of
`queueRecordLocatorOf`, which `console/queues.service.ts` reads from it.
Since OBE-141 (the proof of phase E) the list is deleted and rule 1 has no exception: the six Nest modules (`bookings`,
`checkout`, `console`, `jobs`, `payments`, `shopping`) import `SupplyModule` or `SupplyWorkerModule` instead of the
Amadeus modules, `cli.ts` loads `amadeus:ping` through `amadeusPingCommand()` of `supply/supply.module.ts`, the
orchestrator lost its unused `AmadeusClient` parameter and its re-export of `createFailureKind`, and the three
re-exports are gone: business code reads the Amadeus order names it still needs through `supply/readers/amadeus.ts`
(tests import the adapter files), and the extras' payload reading moved into the Amadeus priced-offer reader
(`extraChargesOf`, `carriesExtra`). `repo:ota/backend/src/lint-rules.test.ts` proves that the config exports no list
and that no file of `src/` outside `src/supply/` imports an adapter. The nine booking integration files differ from
before phase E in import paths only (the owner's answer 5 of 2026-12-10 reads the acceptance as phase E's own changes;
OBE-150's and OBE-154's hunks in them are outside phase E), and the tests that build the orchestrator pass one
`amadeus` argument fewer (answer 2). Two 30-minute booking-load runs (`booking-load.mjs`, before phase E and after
OBE-141; `repo:ota/docs/performance.md` §13) both met every budget of §6 with like figures (4 620 journeys each, API
memory peak 371 and 380 MiB of 768, search p95 106 and 109 ms). The reader file, its names, the loader and the
reader's two members are Proposed (lead), made after the owner's go for wave 84 and named in the wave's report, where
the owner may change it. 2026-12-13: accepted with the owner's go for wave 85. Open points, named in the wave's report:
the `ota-bookings` queue's longest wait (about 16 s)
is about twice §6's figure on both sides, a quarter of its budget and not explained by the runs; the runs do not
isolate phase E's cost; the orchestrator's header keeps a dated sentence of wave 82 that says the constructor keeps its
`AmadeusClient` parameter (a later dated paragraph records the removal; OBE-178's block).

## Data

```diagram
er-shopping-booking
```

```diagram
er-customers-settings-ops
```

- **Tenancy.** Every OTA has a schema `tenant_<key>` with the same 46 tables (42 of the baseline + `storefront_assets`
  and `storefront_pages` of `0002` + `flight_search_sources` of `0007` + `booking_supplier_orders` of `0011`), created
  by the OTA worker on `tenant.provision`. Tenant data is read and written
  only through [[tenant-tx]] (`repo:ota/backend/src/tenancy/tenant-tx.ts`): one transaction that first runs
  `set_config('search_path', '<schema>, reference', true)` and a 15 s `statement_timeout`; the schema name comes from
  the cached tenant row and is checked against `^tenant_[a-z][a-z0-9_]{1,39}$`. SQL never names a tenant schema.
- **One transaction per step.** No transaction stays open across an Amadeus or Stripe call; multi-row locks follow
  the order checkout → booking → payment → refund (`repo:ota/backend/test/helpers/lock-order.ts` checks it).
- **Platform reads** (`repo:ota/backend/src/tenancy/platform-read.repository.ts`): `tenants`, `tenant_domains`,
  `api_keys`, `tenant_memberships`, `accounts`, `supplier_connections`, `amadeus_accounts`, `amadeus_offices`,
  `payment_provider_connections` and, since OBE-146, the supply registry (`supplier_environments`, `supply_sources`,
  `supply_source_ids` and the granted columns of `supplier_accounts`, read through `PlatformCache` for the selling and
  servicing rule); cached 60 s in Redis and deleted on `vx:invalidate` ([[vx-invalidate]]). The OTA backend reads no
  `subscriptions` or `plans` row (the event `plan` deletes nothing). Since PBE-088 it also reads Velexis's supply rules
  (`supply_rules`, `supply_rule_sources` and `supply_rule_tenants`, never `supply_rule_versions`): the rules of one
  environment that apply to the tenant, with the sources of each rule's current version, cached 60 s under
  `supply:rules:<tenantId>:<env>`, whose keys of every tenant the `supply_rule` event deletes; the reader of
  `supply/rules/` parses them, and since OBE-190 the supplier selection applies those with the effect "exclude a
  source" at Search's pre-action; since OBE-191 the carrier rules apply those with the effect "block a carrier" at the
  post-action points of Search and Price; since OBE-192 (2026-12-19) the price rules apply those with the effect
  "adjust the price" (`adjust_price`) at the same two points, after the carrier rules. Since FIX-W90-RULES-MEMO
  (2026-12-20) one read of the rules looks each source its rules name up at most once (`supply:src:`), the rules of
  that read sharing the answer, and keeps nothing for the next read; a look-up that fails still fails the read. The OTA role
  cannot write any of these platform tables;
  only the development `dev:seed` writes them, as migrator.
- **Migrations** `repo:ota/backend/migrations/tenant`: `0001_baseline` (byte copy of the reference DDL), `0002` MVP
  deltas (airline card, pricing mode, reconciliation columns, settings columns, assets, pages), `0003` sync claim,
  `0004` card fee lines, `0005` cancellation claim + calling-code CHECKs, `0006` reserved for OBE-105 (M6; on an
  existing schema it applies after `0007` and the later files), `0007` the supply source of offers and priced offers and
  the table `flight_search_sources` (OBE-113), `0008` the `staff_actions` actor `platform_staff` of the support
  interface (OBE-196: both actor CHECKs replaced, added `NOT VALID` and then validated), `0009` the supply source of a
  booking (`supplier`, `supply_id`, `supplier_order_ref`; OBE-125), `0010` the supplier fence of the bookings (the CHECK
  `bookings_supplier_fence_ck`: a booking of any supplier but Amadeus holds no `amadeus_order_id`,
  `ticketing_next_attempt_at` or `reconcile_until`; OBE-145; the fence is the plan's step 3, accepted with the owner's
  go for wave 75 on 2026-11-29, while the file's number and name and the job predicates' bound value `AMADEUS_SUPPLIER`
  are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change
  it; 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave")), and `0011` the table
  `booking_supplier_orders` (OBE-168: one row per supplier order of a booking whose source is paid from a supplier
  balance, with its write-aheads, the hold end, the last order pricing, the capture deadline, the expected and the
  reported debit, the supplier's last status and the open-case mark; the unique key on the booking and the kind; the
  file's number and name and the column names are Proposed (lead), made after the owner's go for wave 76 and named in
  the wave's report, where the owner may change it; 2026-11-30: accepted with the owner's go for wave 77 ("and then
  start wave 77"); the order's kind and the unique key on the booking and the kind (OBE-168's note of 2026-11-25), the
  write-aheads set once and the one writer of the open-case mark (OADR-0020 items 5 and 9, in part) are accepted with
  the owner's go for wave 76 on 2026-11-30), and `0012` the column `supplier_requests.supply_id` (OBE-149: the supply id
  of the source each supplier call was made through, nullable, with a `CHECK` on the `sup_` form; a row stored before
  has none, and the console's supplier log lists only the calls of the OTA's own sources; the nullable column is
  OBE-149's note, accepted with the owner's go for wave 78 on 2026-12-01, while the file's name, the `CHECK` and the
  column's comment are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the
  owner may change it; 2026-12-02: accepted with the owner's go for wave 79), and `0013` opens `supplier_requests` to
  PKFare (OBE-159: the provider `CHECK` allows `pkfare`, `amadeus_api` and `amadeus_operation_id` are nullable behind a
  `CHECK` that keeps them on Amadeus rows, and the nullable `supplier_operation` names a PKFare call's operation; the
  console's supplier log and a booking's recent calls list Amadeus rows only; the file's, column's and constraints'
  names are Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may
  change it; 2026-12-03: accepted with the owner's go for wave 81), and `0014` lets `flight_offers.source` hold the offer's content type with `LCC` and `OTHER` (OBE-153: the
  `CHECK` of the seven values of `FlightOfferSource` replaces the baseline's, added `NOT VALID` and validated, no row
  rewritten; a Velexis source's offer is stored as `GDS`, `NDC`, `LCC` or `OTHER`, an own source's as its supplier's
  value; the file's and the constraint's names are Proposed (lead), made after the owner's go for wave 80 and named in
  the wave's report, where the owner may change it; 2026-12-03: accepted with the owner's go for wave 81; 2026-12-17:
  in the first release no offer of a Velexis source is stored as `LCC`, by the owner's answer to ADR-0030 question 6
  ("First release without low-cost"), and a PKFare offer takes `GDS` or `NDC` from its one `ContentSource` tag, else
  `OTHER`), and `0015` the two nullable columns `priced_offers.supplier_valid_until` and `consumed_at` (OBE-162: until
  when a source's single-use price reference holds and when it was used; no default, `CHECK` or index, no row
  rewritten; a priced offer written before, and every Amadeus priced offer, has neither, so its reference is never
  consumed; the file name and the column comments are Proposed (lead), made after the owner's go for wave 88 and named
  in the wave's report, where the owner may change it; 2026-12-18: accepted with the owner's go for wave 89), and `0016`
  the three nullable columns `priced_offers.expected_debit_amount`, `expected_debit_currency` and `supplier_fee_amount`
  (OBE-165: what a source paid from a supplier balance is expected to debit from Velexis's wallet for the priced offer,
  the wallet's currency, which is the priced offer's, and the supplier's fee inside the debit; `numeric(12,2)`,
  `char(3)` and `numeric(12,2)`, no default, `CHECK` or index, no row rewritten; a priced offer written before, and
  every Amadeus priced offer, has none, and no answer returns them; the file name, the column names and their comments
  are Proposed (lead), made after the owner's go for wave 89 and named in the wave's report, where the owner may change
  it; 2026-12-19: accepted with the owner's go for wave 90), and `0017` the adjustment of Velexis's price rules as its
  own amount (OBE-192: `flight_offers.price_adjustment` and `priced_offers.price_adjustment`, `numeric(12,2)`, the
  adjustment inside `net_total`, which holds the supplier's net plus it, the OTA's cost price, and
  `priced_offers.price_rule_versions`, `jsonb`, the id and version of each rule a priced offer applied; nullable, no
  default, `CHECK` or index, no row rewritten; a row written before, a row of an OTA's own source and an offer no rule
  adjusted have none, and no answer returns them; the file name, the column names and their comments are Proposed
  (lead), made after the owner's go for wave 90 and named in the wave's report, where the owner may change it;
  2026-12-21: accepted with the owner's go for wave 91). The next free tenant number is `0018`. Each schema keeps its own `schema_migrations`; the platform mirrors it from
  `tenant.provisioned` / `tenant.migrated`.
- **Ids** are [[prefixed-id]]s with a CSPRNG ULID (`bkg_`, `chk_`, `pay_`, …); `srch_`, `off_`, `prc_`, `chk_`, `pay_`
  are capability ids for guests. **Money** is `numeric(12,2)` + `char(3)`, computed with decimal.js
  ([[money-decimal]]); [[net-and-selling-amounts]] are separate columns.
- **Encrypted columns** ([[envelope-encryption]], associated data `tenant_<key>.<table>.<column>:<id>`): traveller
  `documents_ciphertext`, `discount_eligibility_ciphertext`, `notifications.secret_payload_ciphertext`,
  `idempotency_keys.response_ciphertext`, saved-traveller documents.
- **Redis keys** are built only in `repo:ota/backend/src/common/redis/redis.keys.ts` (every key has a TTL; Redis runs
  `noeviction`; tenant data keys start with `t:<tenantId>:<env>:`). Main ones: `tenant:*`, `tenantkey:*`, `host:*`,
  `apikey:*`, `member:*`, `conn:*` (60 s); the supply registry's `conn:supply:<tenantId>:<env>`,
  `supplier:<supplierId>:<env>`, `supply:src:<sourceId>`, `supplier:acct:<id>` and `supply:id:<supplyId>` (60 s;
  X-061; [[vx-invalidate]] deletes them, except `supply:id:`, which only its TTL ends; since OBE-146 `PlatformCache` reads them for the supply source resolver and the Amadeus connection resolver (since OBE-148 also for the console's supply label, since OBE-190 for the supplier selection's check of a Velexis source, and since OBE-150 for the customer answers of a source Velexis supplies): a source sells only while its supplier, its row and its source allow it, and serves existing bookings whatever the switches and the stop;
  their key texts are Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the
  owner may change it; 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals"));
  `supply:rules:<tenantId>:<env>` (60 s, since PBE-088: Velexis's supply rules that apply to one tenant in one
  environment, an empty list included; the `supply_rule` event deletes the keys of every tenant by SCAN of
  `supply:rules:*`; the prefix with its 60 s is PBE-088's step 3, accepted with the owner's go for wave 78 on
  2026-12-01, while the key's full text, caching the empty list and the SCAN deletion are Proposed (lead), made after
  the owner's go for wave 78 and named in the wave's report, where the owner may change it; 2026-12-02: accepted with the owner's go for wave 79;
  since FIX-W90-RULES-MEMO, 2026-12-20, one read of these rules looks each source they name up in `supply:src:` at most
  once and keeps nothing for the next read);
  `amadeus:token:<credId>:<env>`, `amadeus:tokenlock:*`, `amadeus:badcred:*`,
  `rl:amadeus:cred|ten:*`; `t:…:sf:<locale>`, `t:…:pages:<locale>` (5 min); `t:…:search:<sha256>` (30 s); `t:…:cxq:<bookingId>` (10 min); `t:…:ac:chk:*`, `ac:declines`, `ac:suspended`; `t:…:authfail:*`;
  `t:…:cust:<id>`; `staffsess:*`, `staffdeny:*`, `ptk:*`, `apikey:used:*`; `support:handoff:<sha256>` (60 s, taken
  with `GETDEL`) and `support:session:<sha256>` (15 min) of the support interface (OBE-196; the key
  `support:session:` and its 15 minutes are Proposed (lead), made after the owner's go for wave 72 and named in the
  wave's report, where the owner may change it; 2026-11-28: accepted with the owner's go for wave 73
  ("keep the proposals")); `opencases:oldest` (since OBE-175: one sorted set, a tenant id per member with the opening
  time of its oldest open case, written by the watchdog `supply.paid_unticketed_watch` again on every run with a 24 h
  lifetime and read by the worker's readiness; no booking data; the key's text and its 24 h lifetime are Proposed
  (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it; 2026-12-01: accepted with the owner's go for wave 78);
  `rl:ota_*` (throttler).
- **Queues** (`repo:ota/backend/src/common/queues/queue-names.ts`, prefix `vx`, 5 attempts with exponential backoff
  from 30 s, failed jobs kept 30 days, completed 1 day / 1 hour for `ota-maintenance`): `ota-tenant-ops`,
  `platform-tenant-events` (produced), `ota-stripe-events`, `ota-payments`, `ota-bookings`, `ota-ticketing`,
  `ota-notifications`, `ota-documents`, `ota-maintenance`. Payloads carry ids only.
- **Retention**: searches/offers until expiry (unless a checkout references them), `supplier_requests` 90 days,
  `queue_snapshots` 30 days, idempotency keys 24 h, expired sessions and tokens + 7 days; bookings, payments, refunds,
  events and staff actions are kept.

## Key flows

The request pipeline every call passes: Express middleware, then all guards in order (caller, tenant, scope, customer, staff, CSRF, rate limit, permission), then the OpenAPI validation and idempotency interceptors around the controller. The 501 routes of deferred operations bind no operation, so the tenant, scope, customer, staff, CSRF and permission guards let them through (only the caller guard applies). Since OBE-106 the 15 Amadeus tool operations add one guard after these, `AmadeusToolsGuard` (`repo:ota/backend/src/console/amadeus-tools.guard.ts`): `403 FEATURE_DISABLED` before validation unless the OTA has an active Amadeus connection of its own; on the 501 routes of the four deferred raw writes it runs too, for a console credential only:

```diagram
seq-request-pipeline
```

Search and price (`repo:ota/backend/src/shopping`):

```diagram
seq-search-price
```

Since OBE-160 (2026-12-16; multi-supplier plan §4.1, §4.2 and §4.10, plan key BM6-03) PKFare is the engine's second
source (`repo:ota/backend/src/supply/adapters/pkfare/pkfare.adapter.ts`), searched beside Amadeus for a tenant whose
PKFare source sells. Its declaration names at most 2 journeys and 9 travellers with a seat (PKF-015), the currency USD
(the sandbox's; PKF-017 assumed), Find order `none`, tickets `later` and paid from the supplier balance (so an OTA on
`manual_review` gets none of its content: the engine leaves it out with `ticketing_policy`, OBE-144), no extras and no
upsell. Its pure `prepare` (`search-request.ts`) answers no request problem: it skips the source with `journeys` or
`travellers` over those limits, with `infants` for more infants than adults (PKF-015), and with `unsupported_query` for
every ADVANCED search and a SIMPLE one that excludes airlines; the engine skips a search in another currency with
`currency` before `prepare` (2026-12-22: since OBE-166 `prepare` itself skips it too, with `currency` after the limits
and before `unsupported_query`, which the conformance suite's capability case found; the engine's skip stays); and a search that the Amadeus adapter's `prepare` refuses still answers its `400` first,
before any row or call. Otherwise `prepare` answers Shopping V10's request, with the merge's limit as `solutions`, so
the limit is part of what the source prepared. The search call (`search-call.ts`) sends it to `/json/shoppingV10` (the
recorded set, by the owner's answer to (46a)) through the PKFare client to the tenant's PKFare source that sells, whose
guarded host and Velexis account `SupplierHostResolver` gives (none: `failed` with `424 SUPPLIER_NOT_CONFIGURED`,
nothing sent), within `PKFARE_SEARCH_DEADLINE_MS`, 30 000 ms, the engine's default and never later than the client's
Shopping time-out, until OBE-167 fixes the number (the adoption of 8041 ms stays open; 2026-12-23: OBE-167 fixed it at
8200 ms from its timed runs, `repo:ota/docs/performance.md` §15, provisional until PKFare confirms it, and 8041 ms was
not adopted). A late answer is `timed_out`
(`504 SUPPLIER_TIMEOUT`); a failure is `failed`, with `503 SUPPLIER_UNAVAILABLE` for a network error, HTTP 502, 503 or
429 and PKFare's codes B009, S001, B024, B034, B035, B046, B013, B059 and B060, and `502 SUPPLIER_ERROR` for any other;
no solution is `empty`. The offer reader (`offer-reader.ts`) reads each solution into a neutral offer: its reference,
stored in `flight_offers.supplier_offer_ref` (an Amadeus offer keeps `amadeus_offer_id`), an allow-list copy as its
payload, change and refund conditions unknown (so the merge never removes it as a duplicate); an unreadable solution is
dropped and counted, never guessed. OBE-160's first reader kept `solutionId` alone as the reference and gave every offer
the content type `OTHER`. Since OBE-161 (2026-12-17; plan key BM6-04) the reference is the complete price reference
(`price-reference.ts`): one JSON text of the members by which PrecisePricing names the offer, `solutionId` whole among
them with `solutionKey`, the traveller counts, each segment's nine required members and the `multiTags` (the tag types
in the order of their names, so a stored row and its reading on a page give one text), whose pure decoder refuses any
other text (a row stored before OBE-161 keeps its bare `solutionId`, which is refused and never rewritten), and a
solution without a member PrecisePricing requires is unreadable. The content type comes from the solution's one
`ContentSource` tag: `GDS` or `NDC` gives that value, any other code, several tags or none give `OTHER`, and never `LCC`:
under the owner's answer of 2026-12-17 to ADR-0030 question 6 ("First release without low-cost") no offer is flagged
low-cost, the neutral offer has no low-cost flag and no offer is dropped for lacking a mark; so an OTA rule scoped to
`GDS` now matches a PKFare offer tagged `GDS` (what the tags mean is PKFare's question Q45, open). The included bags,
checked and cabin, come from Shopping's `baggageMap` per traveller type and segment, for reference only (whether they
bind is Q18, open); a value that is not a whole number of pieces, kilograms or pounds leaves its member `null`, and no
entry or several leave the bags `null`. The change and refund conditions stay `null`, so the merge removes no PKFare
duplicate of an Amadeus offer and a merged search can list one flight from both sources (OBE-160's open point (c), which
still holds; 2026-12-22: the owner's answer "Accept for first release" keeps both offers in the results for the first
release, and C10 is to be revisited after the launch). Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may
change it: OBE-161's readings (the complete reference and its members' order, the content type from the one tag, the
bags and the forms read, the conditions left `null`) and its names. 2026-12-18: accepted with the owner's go for wave
89. The search row's
`amadeus_request` holds the request prepared for the Amadeus source among the sources that are on (with none on,
Amadeus's as before), so a search whose only source that is on is PKFare's stores none and its echo names no supplier
request, in both scopes; the search writes its sources' `flight_search_sources` rows before the fan-out (`skipped` with
the reason, or `failed` until the answer's rows replace them), so a pending search tells which sources take part; and
only Amadeus offers have upsell links. flights.upsell refuses a set of offers from more than one supply source with `422
OFFER_COMBINATION_INVALID` (`details.reason` `different_source`) before the capability is asked or any adapter called,
as flights.price does since OBE-120: the owner's answer of 2026-12-16 ("Refuse it"), for which the error catalogue's
description of `OFFER_COMBINATION_INVALID` lost "(pricing only)" (no code, reason, field or operation added). Until
OBE-162 flights.price answered a PKFare offer `503 SUPPLIER_UNAVAILABLE` and sent nothing; since OBE-162 it is priced
(below). Proposed (lead), made after the owner's go for wave 87 and named in the wave's report, where the owner may
change it: the go note's rulings as the check refined them (the merge's limit in PKFare's request with the single-flight
key unchanged, the merge's check or fallback not built, Find order `none`, the bindings in `supply.module.ts`, the
source rows before the fan-out without a migration, the stored `amadeus_request` rule, the deadline from the engine's
default, the first reader, the price's `503`, the infant case shown by unit tests, the derived test answers) and the
task's own choices (the currency, the skips of excluded airlines, the cabin's default `Economy`, the error table, the
deadline never later than the client's time-out, the stored copy, the price's fees, the reference columns chosen by the
column's own supplier). 2026-12-17: accepted with the owner's go for wave 88. PKFare's global switch is off by default
(platform migration `0005`). OBE-160's open point said no deployed environment turns it on before OBE-162 makes its
offers priceable: OBE-162 has merged and nothing switched it on; when staff switch it on stays the owner's, and the lead
proposes to keep it off in every deployed environment until OBE-169, since a PKFare offer can now be priced but not
booked (Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may
change it; 2026-12-18: accepted with the owner's go for wave 89). 2026-12-22: OBE-169 has merged and a PKFare offer can
be booked on the fake, and PKFare stays off in every deployed environment: the go-live gate of 2026-12-08 holds (no
real order at a supplier before OBE-173 and OBE-198), and so does the gap to OBE-179 the owner accepted (below).

Since OBE-162 (2026-12-18; plan key BM6-05; ADR-0030 items 4 and 13) flights.price, the re-price of checkout.complete
and a load of a PKFare priced offer reach the PKFare adapter's price call (`price-call.ts`), since the engine's Price
goes to the source the offers' rows name. Its pure request (`price-request.ts`) is PrecisePricing V12's `pricing`, built
from the stored complete price reference alone, never from a Shopping answer or a cache: the reference's journeys,
counts and `solutionId`, `cabin` "" so that each segment's booking code decides, `solutionKey`, no `brandFare`,
`multiTags` with `constraintType` 1 only when the reference holds tags, and nothing of the request's body (travellers,
payments, fare rules), which the pricing snapshot keeps. Two PKFare offers priced together are refused with `422
OFFER_COMBINATION_INVALID` and `details.reason` `not_combinable` before any call (PrecisePricing prices one solution),
and a stored reference that cannot be read back (a row stored before OBE-161) is an internal error, never guessed. The
call goes once to `/json/precisePricing_V12` (the recorded set) through the PKFare client to the tenant's PKFare source
that sells (none: `424 SUPPLIER_NOT_CONFIGURED`, nothing sent), within the client's PrecisePricing time-out of 20 s
(Price has no deadline of its own), with no repeat by "direct pricing" (PKF-027) and no serialisation of two requests
(PKF-029); its `supplier_requests` row keeps the request as sent, which holds no traveller, and of the answer its code,
`solutionId`, `solutionKey` and the number of its flights and segments, no amount. The outcome follows the adapter's
table of PrecisePricing's codes: `priced` for code 0 with a readable solution that confirms the offer (the same segments
in the same journeys for the same traveller counts, in the offer's currency; the booking code and the price may change,
and a changed price is answered as for any source); `sold_out` (`409 SOLD_OUT`) for B016, B019, B020, B021 and B026;
`refused` (`502 SUPPLIER_ERROR`) for B002, B003, P001, P002, P004, P005, P009, B015, B018, B039 and B068; `unavailable`
with `503 SUPPLIER_UNAVAILABLE` for S001, B013, B024, B035, B046, B121, any other code, an answer without a code, a
network error or HTTP 502, 503 or 429, with `504 SUPPLIER_TIMEOUT` for the client's time-out or HTTP 504, and with `502
SUPPLIER_ERROR` for a success whose solution cannot be read or confirms another offer, another HTTP error, a redirect or
an answer that is not JSON. No PKFare code or text reaches an answer (2026-12-22: since OBE-164 a PKFare priced offer's
fare rules are Penalty's texts as answered, a text that names the supplier left out; below). A priced PKFare offer
stores, beside its pricing snapshot, the answer's allow-list copy `{ solution }` (no `miniRuleMap`, baggages, ancillary
availability or traveller; since OBE-164 `{ solution, penalty }`, so that `priced_offers.response` with the snapshot is `{ solution, penalty, velexis }`), which the priced-offer reader (`priced-offer-reader.ts`, looked up under `pkfare` in `supply/readers/`) reads back as
the offer reader reads a stored offer. Every new priced offer, an Amadeus one included, now writes its pricing snapshot
in version 2, each offer named by its supplier offer reference; `snapshotOf` still reads version 1, and no row is
rewritten. The price reference holds 30 minutes from the time flights.price or the re-price asked, read before
PrecisePricing is sent (`PKFARE_REFERENCE_VALIDITY_MS`; PreciseBooking must follow within 30 minutes, PKF-025), never
later than the earliest `latestTktTime` of the answer's flights when one comes (none came in the recorded answers; Q42
open), with no margin: `priced_offers.supplier_valid_until` (tenant migration `0015`), `null` for an Amadeus priced
offer and when a `latestTktTime` cannot be read (a load, whose answer is not stored as a priced offer, gives none). It
is used once per priced offer: `PricedOffersRepository.consumePriceReference`, one `UPDATE` under the caller's
`tenantTx`, sets `consumed_at` only while it is `null` and before `supplier_valid_until`, so of two callers one gets it,
and a consumed, expired or unknown reference is refused; its callers are the order steps of OBE-169 onward, and none
exists yet. Until OBE-169 (PKFare's PreciseBooking) a checkout can be opened on a PKFare priced offer and its payment
authorised, but checkout.complete answers `422 UNPROCESSABLE` with `details.reason` `offer_not_bookable` from the PKFare
Create order's placement (`create-order-call.ts`), before the claim: no booking, nothing sent to PKFare, the checkout
and its payment unchanged. 2026-12-22: since OBE-169 the completion prices the offer again before every PKFare order
and consumes the re-priced offer's reference once before anything is sent, and the placeholder is replaced by one
PreciseBooking (the PKFare order, below). Open points, named in the wave's report and none answered: flights.getFareRules on a PKFare
priced offer priced without `detailed-fare-rules` reloads it through one more PrecisePricing, which gives no rules
(OBE-164's Penalty bears on it; 2026-12-22: since OBE-164 flights.getFareRules answers the stored Penalty texts with no
supplier call, below); `priced_offers.supplier_offer_ref` stays empty on a PKFare priced offer, whose answer's
`solutionId` is in the stored copy (Q43, OBE-169's; 2026-12-22: OBE-169 builds PreciseBooking from the re-priced offer's
stored solution, and Q43 stays PKFare's question); `FareRuleSet.raw` is empty for PKFare (G7); Q42, Q44, Q18 and Q19
stay PKFare's questions. Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where
the owner may change it: the go note's rulings as built (the release order, read as met because no release lies between
OBE-119's reader of both snapshot versions and this writer; the request's options; the code table, with unknown codes
and an answer without a code `503`; the stored copy and the confirmation by segments, counts and currency; the 30
minutes from the time asked with no margin, and single use per priced offer; the Create order placeholder) and the
task's own choices (the time base `PriceQuery.askedAt`, an unreadable `latestTktTime` leaving the validity unknown,
`updated_at` set with `consumed_at`, the names). 2026-12-18: accepted with the owner's go for wave 89.

Since OBE-165 (2026-12-18; plan key BM6-08; OADR-0020 items 1 and 2) a PKFare priced offer stores its expected debit:
what PKFare is expected to debit from Velexis's wallet, which pays PKFare's tickets (PKF-055). For a pricing stored as a
priced offer (a query with `askedAt`: flights.price, and the checkout's re-price, which a PKFare checkout cannot reach
before OBE-169; 2026-12-22: since OBE-169 it reaches it before every PKFare order) the price call answers, beside the confirmed offer, `expectedDebit` (`{ amount, currency, fee }` as
exact decimal strings, an optional member of the interface's priced answer that the engine passes on unchanged),
computed by `expectedDebitOf` with decimal.js from the confirmed answer's allow-list copy: the fee is the solution's
`merchantFee`, the order amount is fare plus tax plus `tktFee` times the count for each traveller type the solution
counts, plus `platformServiceFee`, and the debit is their sum (PKF-056's total), computed apart from the price so that
a later price rule (OBE-192) cannot move it: since OBE-192 (2026-12-19) a price rule moves the cost price and never the
debit. Nothing is converted: before PrecisePricing is sent, such a pricing is
refused `unavailable` with `424 SUPPLIER_NOT_CONFIGURED`, nothing sent and no call-log row, when Velexis's PKFare
account names no wallet currency (`walletCurrency`, PBE-079's column, now a required member of the adapter's target;
`null` until a verification reads a balance, PBE-084) or the offers are in another currency. A load (no `askedAt`)
answers no debit and is not refused. `PricedOffersService.store` writes the three columns of tenant migration `0016` in
the priced offer's minor units; a debit it cannot store (more decimal places than the currency has, negative, too
large, not a decimal, or in another currency than the priced offer's) is `502 SUPPLIER_ERROR`, never rounded, and
nothing is stored. `PricedOffersRepository.insert` takes, as a required fourth argument, whether the source is paid
from a supplier balance, by its declaration (`ticketing.payment` `supplier_balance`, never the supplier's name), and
refuses such a priced offer without the debit, its currency or the fee by throwing before any statement, still in the
caller's `tenantTx`; a child priced offer with extras of such a source is refused until OBE-180 (none is reached: PKFare
sells no extras through Velexis). The recorded answers give 65.42 and 64.09 USD, each with a fee of 0, the debits
Ticketing recorded for the same orders; an answer derived with fees stores 69.19 USD with a fee of 2.29. The cost price
stays `net_total`, which console scope answers as `netPrice` (OBE-152) and which equals the debit until OBE-192 adds an
adjustment (since OBE-192, 2026-12-19, a priced offer that a Velexis price rule adjusted stores the debit as before and
`net_total` as the debit plus the adjustment: in `supply-net-leak.int.test.ts` a debit of 65.42 USD, `net_total` 73.19
and an adjustment of 7.77). No answer carries the debit, its currency or the fee as a member of its own: no read of `priced_offers`
selects the three columns (2027-01-02: since OBE-170 one read selects the debit and its currency,
`PricedOffersRepository.expectedDebitOf`, for the completion's Check payable alone, which compares them with PKFare's
order pricing and stores the debit on the booking's order row; still no answer carries them). The merchant fee also
stays in the offer's price as a fee of the type `form_of_payment`, as
the offer reader puts it there. That is option (A), built meanwhile: to the lead's question of 2026-12-18 on PKFare's
merchant fee the owner answered "Ask PKFare about fee", which keeps the price as it is and asks PKFare first; option
(B), the fee kept out of the OTA's price (Velexis pays it from the wallet and recovers it outside the booking), is not
built, and the choice between (A) and (B) stays open until PKFare answers Q53, which the lead added to the draft of the
message to PKFare, beside Q25. The owner sends that message; until the owner says it is sent, nothing is sent (2026-12-25: the message is recorded as sent by the owner's answer "Sent already"; the day it went is not known). In a
deployed environment the wallet's currency stays `null` until PBE-084, so a PKFare price there answers `424` while the
search still lists PKFare offers: harmless while PKFare's switch stays off until OBE-169 (2026-12-22: OBE-169 has merged,
and PKFare stays off in every deployed environment). Open points, named in the
wave's report and none answered: Q53 and the choice of (A) or (B); the OTA document's `424` descriptions, which do not
name the new cause (contract text, for the owner's word; 2026-12-24: they do since FIX-W93-API-TEXT, `316eca5b`, by the
owner's pack "API description wording (2–3 h)": `FailedDependency` and `PaymentFailedDependency` name it, by the
example of flights.price and checkout.complete, as a source paid from a supplier balance whose currency is not known
yet or is not the offers' currency, with no supplier's name, and `PaymentFailedDependency` no longer says "no active
Amadeus connection"; descriptions only, no operation, field or value changed, and the words are Proposed (lead), made
after the owner's go for wave 93 and named in the wave's report, where the owner may change it; 2026-12-25: accepted
with the owner's go for wave 94); OBE-170 (OrderPricing
against the debit; 2027-01-02: built, merged in wave 100, with the wallet balance, Key flows), OBE-172 (Ticketing's
reported debit), OBE-177 (the daily limit in the wallet's currency), OBE-180 (the debit with extras) and OBE-192 (an
adjustment, after which debit and cost price differ; built on 2026-12-19, below). Proposed (lead), made after the
owner's go for wave 89 and named in the wave's report, where the owner may change it: the go note's rulings as built (the fee as `merchantFee` and the
order amount as the rest of PKF-056's total, the debit computed apart from the price; option (A) meanwhile; the
wallet's currency from the account, the `424` before sending and no refusal of a load; the refusal by the declaration,
the optional interface member, the repository's required argument and the child with extras refused until OBE-180; the
migration's form, file name, column names and comments) and the task's own choices (the names, a debit in another
currency answered `502`, the check before the pricing engine runs, the refusal's plain error, the test fake's debit
only for a query with `askedAt`). 2026-12-19: accepted with the owner's go for wave 90.

Since OBE-192 (2026-12-19; plan key E8-06; plan §3, A15 and A20; ADR-0030 items 13 and 20; OADR-0019 item 13 in its
Velexis part; built with the owner's go for wave 90, "Wave 90 with OBE-192") Velexis's price rules apply per supply
source. The price rules (`repo:ota/backend/src/supply/rules/price-rules.ts`, `PriceRules`) are the third bound
handler: the API's `SupplyEngineModule` binds them after the carrier rules at the post-action points of Search and of
Price, so flights.search, flights.price, the re-price of checkout.complete, flights.upsell and the extras catalogue of
checkout.setAncillaries run them; the worker's twin binds none, and no money or servicing action runs them. For each
offer of a Velexis source they take Velexis's rules with the effect "adjust the price" (`adjust_price`) that match the
carrier rules' facts (the carriers, the route, the first departure date) and the source's supply id, by priority, then
rule id: the first that applies is the offer's one rule, and no other adds to it (price rules do not stack; OBE-192's
note of 2026-11-25, accepted with the go for wave 90 by the lead's reading of the go, not by the owner's own words on
it). A rule whose fixed amount is in another currency than the offer's does not apply, and the next one is taken; a
rule that also names cabins, countries, traveller or trip types, content types or channels matches no offer at this
point. The adjustment is the rule's percentage of the offer's `price.total` (the fare with its taxes and the supplier's
fees, without the extras: A20) or its fixed amount, rounded half-up to the minor units of the request's currency and
floored so that no amount of the price goes below 0; it is added to `base`, `total` and `grandTotal`, so the taxes,
fees and extras stay the supplier's. The cost price is the supplier's net price plus the adjustment (A15): the search,
the upsell and the price store it as `net_total`, which the markup engine takes as net (both selling `CHECK`s hold),
and the adjustment as its own amount (`price_adjustment`, tenant migration `0017`); a priced offer also pins the id
and version of each rule it applied (`price_rule_versions`), so a later change of the rule changes neither its stored
amounts nor its answers, and a new pricing takes the rule's new version. The stored pricing snapshot gains no member
(version 2, each entry's `net` the cost price), the supplier's stored payload stays the supplier's, and a PKFare priced
offer's expected debit stays the supplier's amount (OBE-165). Reads fold the stored adjustment with the markup and read
no rule: an offer's answers (`offers.mapper.ts`) and a booking's net amounts (`booking-orchestrator.service.ts`, which
starts the net base at the priced offer's adjustment) add up to the stored totals, the two files that the owner's
answer "Yes, both (Recommended)" of 2026-12-19 added to the task; the SIMPLE `maxPrice` filter shares the adjustment
out with the markup; a child priced offer with extras keeps its base's adjustment and pins (the price with selections
runs no post-action point); and the two loads of a priced offer read no rule. No answer of either scope holds the
supplier's net price of an adjusted offer, the adjustment or a rule's id, conditions, effect or amounts; console
scope's `netPrice` and `net` are the cost price. Without such a rule nothing changes (the golden files of OBE-109 stay
equal), and an OTA's own source is never adjusted. A rule read that fails fails Search, Price and the upsell closed
with `503 SERVICE_UNAVAILABLE` and one `supply.hook_failed` naming the handler, never a rule. The airline card stays off
in the deployed environments (`AIRLINE_CARD_ENABLED=false` in the deploy template; the local `.env.example` turns it
on): its `net` pricing mode takes `net_total` as the airline's price, so how an offer of a
Velexis source that a Velexis price rule adjusted is paid by airline card is a condition to settle before the airline
card is ever switched on (the owner's answer "Decide before go-live (Recommended)" of 2026-12-19; the two other
options, "Refuse airline card" and "Airline price, no extra", stay the owner's, unanswered; OBE-086's note and §2.1 of
`repo:ota/docs/runbooks/airline-card-go-live.md`). Open points, named in the wave's report and none answered: the
merge of a search's answers now compares cost prices (the removal of duplicates and a preferred source's minimum
saving; search duplicates stay the owner's; 2026-12-22: by the owner's answer "Accept for first release" both offers of
a flight that both sources offer stay in the results in the first release, and C10 is to be revisited after the
launch); a child priced offer with extras whose supplier's fare moved keeps its
base's adjustment, which for a percentage rule differs from a fresh pricing (OBE-180); comments of
`priced-offers.mapper.ts`, `console-bookings.mapper.ts` and three test files that still speak of the time until
OBE-192 (a later task's); OADR-0019 question 1 (whether an OTA's own rule may adjust a price, milestone M8). Proposed (lead), made after
the owner's go for wave 90 and named in the wave's report, where the owner may change it: the go note's rulings as
built (the adjustment and the pins in their own columns only, the snapshot gaining no member; acceptance 2's debit proved in
`supply-net-leak`; no post-action point for the price with selections, the child carrying its base's adjustment; the
first matching rule with no stacking, a fixed amount in another currency skipped, the carrier rules' facts only; the
amount, half-up, with the minor units through optional query members; the rule named `rule:<id>@<version>` and the
engine's `priceRule`; migration `0017`'s form, file name, columns and comments; the two files added by the owner's
answer, as the prep's patches; the upsell adjusting what it stores and the loads left alone; console `netPrice` the
cost price; Velexis's rules on Velexis sources only), the task's own choices (the names, the floor at minus the
smallest amount of the price, an adjustment of 0 naming no rule, an offer in another currency than the request's left
as it is, the supplier's precision kept, the `maxPrice` filter with the adjustment, `PricedOfferRow.priceAdjustment`
optional, the engine's index re-exporting `HookPriceRule` and `AppliedPriceRule`), the review's operations added to the
walk, and the lead's reading that let the task change the header comments, and nothing else, of
`velexis-rules-read.int.test.ts`. 2026-12-21: accepted with the owner's go for wave 91.

Since FIX-W90-RULES-MEMO (2026-12-20; a fix task without a plan block, outside the plan's hours, after the owner's
answer "Fix reader, then OBE-194 (Recommended)" to OBE-194's first stop) the reader of Velexis's rules
(`repo:ota/backend/src/supply/rules/velexis-rules.reader.ts`) looks each supply source up at most once per read
(`PlatformCache.supplySource`, `supply:src:`): when the first rule that needs it asks, the read's later rules sharing
that answer. The memo (`SourceLookups`, the look-ups' promises) lives in one call of `VelexisSupplyRulesReader.rules`
and is never kept on the reader or across reads, so the read after a rotation's event sees the change; a look-up that
fails still fails the read, so the calling hook still fails closed; the same rules come back in the same order, with
the same refusals and the same `supply_rules.rule_refused` line. A search of one source reads the rules four times (the
supplier selection, the settings resolver, the carrier rules, the price rules) and a price twice; at 100 stored rules naming one
source, one look-up per rule per read had cost about 612 more Redis GETs per journey (a search and its price), and the
fix's trial counted about 18 more. The memo per call of `rules()` rather than per request, the memo holding each look-up's
promise, the names `SourceLookups` and `sourceOf` and the commit's type `perf(supply)` are Proposed (lead), made after
the owner's go for wave 90 and named in the wave's report, where the owner may change it. 2026-12-21: accepted with the owner's go for wave 91.
Open: the reader's header still says that nothing calls it, stale since OBE-190 (a later task's comment). 2026-12-24:
FIX-W93-STALE-CODE (`3d36c92b`) dated it: the header now says that the supplier selection, the carrier rules, the
price rules and the search settings read `rules`, and that `currentSupplyIdOf` still has no production caller. What
Velexis's rules cost a search after the fix is recorded in `repo:ota/docs/performance.md` §14 (OBE-220, 2026-12-21;
under Testing), and what a second source costs a search in §15 (OBE-167, 2026-12-23; under Testing too).

Since OBE-163 (2026-12-18; plan key BM6-06) the PKFare priced-offer reader also answers the priced offer's
`bookingRequirements` (`booking-requirements.ts`), in the member names of the contract's `PricingBookingRequirements`,
from PreciseBooking V8's page (PKF-134): every traveller's date of birth, gender and identity document required (the
document whatever PrecisePricing's `bookingWithoutCard` says, because a document is the checkout's only carrier of a
nationality), no contact flag (PreciseBooking requires no contact member; the checkout still requires the primary
contact's e-mail, as for any source) and no 3-D Secure requirement, each traveller by the offer reader's id.
flights.price's answer, `priced_offers.booking_requirements` and checkout.create carry the same, and the checkout
derives its requirements from them as for any source (`requirementsOf`, which tests no supplier's name; the documents it
accepts follow the trip, a passport for an international one); `requirements.ts`, the contract and `packages/api-types`
did not change (2026-12-24: since FIX-W93-API-TEXT, `316eca5b`, the OTA document's descriptions of
`PricingBookingRequirements`, `PricingTravelerRequirement`, `CheckoutRequirements`, `CheckoutContactRequirements` and
`CheckoutTravelerRequirement` no longer call a requirement, a flag or a traveller id Amadeus's; descriptions only, no
field changed; 2026-12-25: since FIX-W94-API-TEXT, `97c137f3`, by the owner's pack "API wording (2.5–3.5 h)", the
document's other traveller ids and types, those of the offers, the checkout, the booking, the ancillaries, the
remarks, the tickets and the refund lines and the Checkout tag's **Traveller ids.**, say the traveller's id or type
in the offer or order (or point to `Traveler.travelerId`), which a PKFare offer numbers from "1" and the checkout and the booking keep, and only the PNR
lookup's `PnrOrderSummary`, an order of the OTA's own Amadeus connection, keeps "Amadeus traveller id"; and
`PaymentThreeDSecure.required` says what the payment sets, the storefront's `require_3ds` when the payment was
created, never the priced offer's `bookingRequirements`, and false for an airline-card payment; descriptions only, no
operation, field or value changed, and the words are Proposed (lead), made after the owner's go for wave 94 and
named in the wave's report, where the owner may change them; 2026-12-26: accepted with the owner's go for wave 95,
except `PaymentThreeDSecure.required`'s words, which FIX-W95-API-TEXT, `09b0aae7`, rewrote by the owner's pick "API
wording (1.5–3 h)": it now also says that the flag stays as it was set when checkout.createPayment uses again a
payment whose provider call failed; since that task `PaymentThreeDSecure`'s own description says that
`payments.three_ds` holds only whether 3-D Secure was asked for, the provider's outcome and the protocol version, and
reaches no supplier, and checkout.createPayment's 3-D Secure sentence says that it is asked for on every card payment
while the storefront's `require_3ds` is on, otherwise only when the provider needs it, never from the priced offer's
`bookingRequirements`; `CheckoutRequirements.threeDomainSecureRequired` keeps its words by the owner's "(b) Leave it
for later", and making the 3-D Secure rule follow Amadeus's answer stays open, a plan task not written; the words
FIX-W95-API-TEXT wrote are Proposed (lead), made after the owner's go for wave 95 and named in the wave's report,
where the owner may change them; 2026-12-27: accepted with the owner's go for wave 96). Four requirements of PreciseBooking that the checkout's shape cannot express are not carried: a
nationality for every traveller; the gender M or F only; names of English letters and spaces only, within PKFare's
lengths (B062, B064); and, when a document is needed, its expiry at least six months after the last flight and its
nationality (B065). How they are expressed is the owner's open question, to be answered before OBE-169 starts (the
owner's answer of 2026-12-17, "Merge OBE-163, decide later (Recommended)"); nothing here answers it, and no test pins
any of them. 2026-12-22: the owner answered "(d) Checkout now, contract later (Recommended)", and since OBE-221 the
checkout refuses them with today's field codes (below); the priced offer's `bookingRequirements` still carry none of
the four, and the contract's part waits for a later release. Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may
change it: the three traveller flags for every traveller, the document whatever `bookingWithoutCard` says, the contact
flags `false`, no 3-D Secure requirement, the ids built from the stored counts, the four carried to OBE-169, and the
names. 2026-12-18: accepted with the owner's go for wave 89; the four carried to OBE-169 then went to OBE-221 by the
owner's answer (d) of 2026-12-22.

Since OBE-164 (2026-12-22; plan key BM6-07; ADR-0030 items 4 and 12; `repo:ota/docs/flows/search-and-price.md` §2) a
PKFare offer is never sold without readable fare rules. A pricing stored as a priced offer (flights.price and the
re-price of checkout.complete; a load asks none) asks Penalty V4 (`/json/penaltyV4`, `penalty.ts`) right after a
PrecisePricing that confirms the offer and gives its debit: once, through the same client and target, within its
time-out of 20 s, with the confirmed answer's `solutionId` and segments, `brandFare` and the tags when the solution
carries them, and nothing of the travellers; its `supplier_requests` row keeps the request and, of the answer, its code
and the number of its texts, never a text. An answer of code 0 with at least one text that holds more than white space
and does not name the supplier is readable (the owner's answer of 2026-12-21, "(i) Readable, terms unknown
(Recommended)"): those texts are kept as answered, in their order, and stored beside the solution's copy
(`priced_offers.response` is `{ solution, penalty, velexis }`; no column, no migration). Anything else (a refusal by any
code, no code or no such text, a network error, a dropped connection, any HTTP error, the client's time-out, the
engine's abort) answers `409 SOLD_OUT`, which flights.price lists today, with no PKFare code or text, and nothing is
stored as priced; the call-log rows of PrecisePricing and Penalty stay. The neutral pricing reply's optional member
`fareRuleTexts` (`supply/interface/offers.ts`), which only the PKFare priced-offer reader fills, gives such a priced
offer's fare rules (`priced-offers.mapper.ts`, told by what the reply carries, never by a supplier's name): the summary
unknown whatever the texts say (`refundable` and `changeable` `null`, no penalty, `source` `unknown`), no category, one
fare component per text, `raw` empty, the priced offer's currency and no warning. flights.price and
flights.getPricedOffer embed the set when fare rules are asked, where they answered `fareRules: null` before, and
flights.getFareRules answers it from the stored copy in both scopes, whatever the pricing's `include`, with no supplier
call, no call-log row and no load stored; a PKFare priced offer stored without Penalty's texts (none is deployed) answers
`available: false`, also without a call. Every Amadeus answer is as before. The block's low-cost parts (the fixed block
"no change, no refund" for a low-cost offer, its test and the first sentence of its acceptance 3) are recorded for the
later release that brings low-cost content and are not built (the owner's answer of 2026-12-22, "(α) Not built now
(Recommended)"), and the merge is unchanged (search duplicates, "Accept for first release"). The worst case of one
PKFare price is two client time-outs in a row (PrecisePricing 20 s, then Penalty 20 s). The outcome `refused` with
`409 SOLD_OUT` and no contract change before the launch is the block's note of 2026-11-25, accepted with the owner's go
for wave 92 as the lead reads it. Proposed (lead), made after the owner's go for wave 92 and named in the wave's report,
where the owner may change it: that reading; Penalty at once after PrecisePricing and only for a pricing stored as a
priced offer; what is readable, a text naming the supplier left out (ADR-0030 Annex A rule 1.1); the stored copy; the
member `fareRuleTexts` and the set's members, the summary unknown for every text; the answer without a call for a priced
offer stored without texts; and the file `penalty.ts` and its names. 2026-12-23: accepted with the owner's go for
wave 93. Open, named in the wave's report and none
answered: `FareRuleSet.raw` for a Velexis source (G7); PKF-019 (Q18) and Q49, in the PKFare message, drafted and not
sent until the owner says so (2026-12-25: the message is recorded as sent by the owner's answer "Sent already"; the day it went is not known); C10 after the launch; the OTA document's descriptions of `FareRuleSet` and
`PricedOffer.fareRules`, which still name Amadeus (N2, C6; 2026-12-24: since FIX-W93-API-TEXT, `316eca5b`, they say
what a source that answers its fare rules as texts gives, one fare component per text and no category, and that
flights.getFareRules answers the rules the source gave with the price or loads them with one more call; `raw` keeps
"Verbatim Amadeus fare rules", now saying that it is empty for such a source, while G7 stays open; 2026-12-25: since
FIX-W94-API-TEXT, `97c137f3`, `FareRuleSet.warnings`, `FareRuleCategory`, `FareRuleComponent` and
`FareRuleText.descriptionType` name Amadeus only for an OTA's own Amadeus source, `BookingFareRules` and
`BookingFareRule` describe the read of the booking's order at its source, and the descriptions of flights.price and
checkout.create and flights.getFareRules' paragraph on where the rules come from describe any supply source;
`FareRuleRaw` keeps its words while G7 stays open, and the rest of the Amadeus flow's wording, among it
`AncillaryCatalogue.warnings`, stays open; descriptions only, and the words are Proposed (lead), made after the
owner's go for wave 94 and named in the wave's report, where the owner may change them; 2026-12-26: accepted with the
owner's go for wave 95, except the words that FIX-W95-API-TEXT, `09b0aae7`, rewrote by the owner's picks "API wording
(1.5–3 h)" and "(a) Describe the code (Recommended)": flights.price's **Response.** paragraph, whose confirmed price
now holds no ancillaries, which flights.price does not price, and whose `selectedAncillaries` are empty, since a
non-empty `additionalServices` and raw `amadeusFlightOffers` are refused before any supplier call (see the operation),
and `BookingFareRules.loadedAt`, which now also names a read that another change of the booking overtook; since that
task the rest of the Amadeus flow's wording is done for the pack's parts, `AncillaryCatalogue.warnings` (the source's
warnings of the answer that gave the catalogue) and the shared `Warning` (a source's warning or one of Velexis's own)
among them, while `FareRuleRaw` and `FareRuleSet.raw` (G7), the stored search's other Amadeus words, the other
`warnings` members and the Amadeus-named descriptions outside the pack stay open; the words FIX-W95-API-TEXT wrote
are Proposed (lead), made after the owner's go for wave 95 and named in the wave's report, where the owner may change
them; 2026-12-27: accepted with the owner's go for wave 96).

Since OBE-221 (2026-12-22; the owner's answer (d) of 2026-12-22, "Checkout now, contract later (Recommended)") the
checkout refuses, for a PKFare priced offer, the travellers that PreciseBooking would refuse, with today's field codes
and no contract change. A source's priced-offer reader may carry rules on the travellers of its offers beyond the
requirements (`TravellerRules`, the optional member `travellerRules` of `supply/interface/adapter.ts`). PKFare's
(`PKFARE_TRAVELLER_RULES` of `booking-requirements.ts`) take the genders `MALE` and `FEMALE`; English letters and spaces
in a name; a last name of 2 to 30 characters and a whole name (the last name, "/" and the first name) of at most 40;
and an identity document sent with its nationality and its expiry date, valid at least six calendar months after the
last flight's local departure date. checkout.setTravelers reads them through `pricedOfferReaderOf` by the priced offer's
row's supplier and passes them to `travelerErrors` (`repo:ota/backend/src/checkout/requirements.ts`); after today's
checks, with one error per path, they answer `422 TRAVELER_DATA_INVALID` with today's codes: `INVALID_FORMAT` (another
gender; a last name too short), `INVALID_CHARACTERS`, `NAME_TOO_LONG`, `REQUIRED` (a document without its nationality
or expiry date) and `DOCUMENT_EXPIRES_BEFORE_RETURN`; the messages name no source and hold no submitted value. So a
complete PKFare traveller has a nationality and a document valid six months after the last flight. A source whose reader
sets none (Amadeus, the tests' fake supplier) is checked as before, and the priced offer's `bookingRequirements`,
`progress.missing`, `missingFields`, the completeness check, the OTA document and the SDK do not change: the contract's
part is a later release's task, not written. Tests: `booking-requirements.test.ts`,
`repo:ota/backend/src/checkout/requirements.test.ts` and `pkfare-checkout-requirements.int.test.ts`. Proposed (lead),
made after the owner's go for wave 92 and named in the wave's report, where the owner may change it: the rules' names and
members, these checks at checkout.setTravelers only, and their order. 2026-12-23: accepted with the owner's go for
wave 93. Open, named in the wave's report: the
storefront's own words for these field codes (a possible small fix before PKFare is switched on; no task proposed;
2026-12-24: they stay as they are for now, by the owner's "(c) Leave for now (Recommended)", to change before PKFare
is switched on in any deployed environment, the pilot's included), and
B062's 40 characters and P008, points of the PKFare message.

Since OBE-169 (2026-12-22; multi-supplier plan §4.9 and §4.10, money rules 1 and 2, plan key BM7-03; OADR-0002 point 4,
OADR-0019 items 8 and 9, OADR-0020 item 5; `repo:ota/docs/architecture-booking.md` §9) a PKFare checkout books with one
PreciseBooking V8 (`/json/preciseBooking_V8`; `create-order-call.ts`, `precise-booking.ts`), which replaces OBE-162's
placeholder. Step 2 of the orchestration runs two money rules, each by what the source declares or answers, never by a
supplier's name. Rule 1, a price reference used once: PKFare's placement answers `pricesAgainBeforeOrder`, so the
completion prices the offer again before every order (`repriceIfNeeded`), and `recordSending` consumes the re-priced
offer's reference once (`consumePriceReference`) in its transaction, under the booking's lock, before anything is sent;
a used, expired or undated reference is never sent: the booking fails with the authorisation kept, one error line
`bookings.price_reference_not_consumed` and `503 SUPPLIER_UNAVAILABLE`. Rule 2, one order per booking: for a source paid
from a supplier balance `recordSending` commits the booking's `booking_supplier_orders` row and its order write-ahead in
the same transaction before the request leaves; a booking whose write-ahead is set never sends again (`504
SUPPLIER_TIMEOUT`, `bookings.order_written_ahead`), a restart, a replay or a second tab meets the checkout's booking
first, and a created order's number goes to the row at once (`recordOrderRef`), before Check payable. The placement
needs Velexis's contact of the configuration (`PKFARE_CONTACT_EMAIL` and `PKFARE_CONTACT_PHONE`, plan A35; Configuration,
below) and the tenant's PKFare source that sells; without either it answers `424 SUPPLIER_NOT_CONFIGURED` before the
claim. The request is built from the re-priced offer's stored solution, the travellers (the name as OBE-221 counts it;
a passport sent as `P`, any other identity document as `O`, never `N`) and the booking's reference, with Velexis's
contact, and sent once within the client's 60 s; its call-log copy holds nothing personal and no contact value, and the
logger censors the passengers' `cardNum` too (`@velexis/logger`). The code table: `created` (code 0 with an order
number); `rejected` (B011 `409 SOLD_OUT`, B005 and B029 `502 SUPPLIER_ERROR`, B017 `409 PRICE_CHANGED`: the hold is voided
and the booking fails); `not_sent` only for the client's refusal before sending (or a request this process cannot
build); and `unknown` for everything else (B012, B028, B006, any other code, a time-out, a reset, an unreadable answer), which takes OBE-218's path: `pending` with its
hold and the staff's review at once. The neutral order holds the order number, no record locator, a pay-by time from
`lastTktTime` when the answer holds one (none did in the sandbox), and the snapshot `{ orderNum, solution }`, which the
adapter's snapshot reader (`order-reader.ts`, `PKFARE_ORDER_SNAPSHOT_READER`, under `pkfare` in `supply/readers/`)
reads back, so bookings.get, console.bookings.get and the cancellation's read open a PKFare booking; a pending booking's
snapshot `{}` names no order, and no verbatim order of a Velexis source reaches an answer. Until OBE-170 the adapter has
no Check payable, so a created PKFare order is read as `unknown` there: the booking stays `pending` with its card hold,
nothing captured, the alert `order_not_payable` and `504 SUPPLIER_TIMEOUT` (2027-01-02: OBE-170 merged in wave 100,
and the adapter has its Check payable, the next paragraph; a created PKFare order still ends at this path when no
wallet is set on the fake, as under `pnpm stub:pkfare`, since WalletBalance then answers PKFare's recorded B207).
Until OBE-179 merges, closing the staff
review of a PKFare booking whose order answer was lost answers `500` for "order found" and releases the hold for "not
booked" although an order may exist: the owner accepted that gap on 2026-12-22 ("Accept the gap (Recommended)"), PKFare
stays off in every deployed environment meanwhile, and the go-live gate of 2026-12-08 holds (no real order at a
supplier before OBE-173 and OBE-198). Tests, against the [[pkfare-fake]]'s order side (X-064):
`repo:ota/backend/test/integration/supply/pkfare-one-order-per-checkout.int.test.ts` (two tabs, two idempotency keys, a
restart after the write-ahead, a lost answer before and after the fake's write, the guest's read of a pending booking),
`repo:ota/backend/test/integration/supply/pkfare-price-reference-once.int.test.ts`, `create-order-call.test.ts`,
`precise-booking.test.ts`, `booking-orchestrator.service.test.ts`, `supply/readers/index.test.ts` and
`bookings.mapper.test.ts`; since its second commit a PKFare checkout without Velexis's contact answers `424` in
`pkfare-pricing.int.test.ts`. Proposed (lead), made after the owner's go for wave 92 and named in the wave's report,
where the owner may change it: the placement's member `pricesAgainBeforeOrder`; the write-ahead before the consume; the
`503` of a reference not consumed; the order number written before Check payable, and once; the public error of each
row of the code table; the document type `P` or `O`; the two configuration entries' names, the phone's form and the
patterns; and the snapshot reader's names and the one form it reads. 2026-12-23: accepted with the owner's go for
wave 93. Open, named in the wave's report: no test pins
`lastTktTime` to the neutral order's pay-by time (the audit's surviving mutation; no task proposed; 2026-12-24: it
rides OBE-170, by the owner's "(a) Ride OBE-170 (Recommended)": OBE-170, the first task that reads the pay-by time,
adds that test, with a derived deadline unless a new recording brings one; 2027-01-02: OBE-170 added it, a case of
`precise-booking.test.ts` that pins the earliest `lastTktTime` to the created order's pay-by time, on an answer
derived at run time and named as derived); OBE-170's Check
payable and X-076's wallet (2026-12-25: X-076 and everything after it wait for the wallet and B022; if PKFare
switches the wallet on but B022 cannot be produced, PBE-083, PBE-084, PBE-087 and the five tasks after them start on
the recorded balance after a new prep of the lead, by the owner's "(a) Balance alone starts (Recommended)";
2026-12-30: by the owner's word of that day, "Implement the wallet apis and assume them to be correct for now. I'd
recheck them after I move on to product.", the fake's wallet and B022 are answered from PKFare's pages, not recorded,
so X-076 and everything after it no longer wait for a recording; 2027-01-01: X-076 merged in wave 99 (beside PBE-083),
and OBE-170 is ready; `@velexis/testing/pkfare` does not pass the fake's wallet through yet, which is in OBE-170's
Files; 2027-01-02: OBE-170 merged in wave 100, and the helper passes the wallet's six methods through); the
PKFare message's points (among them Q10, Q42, Q43 and whether PreciseBooking takes `O` for an identity card of a
country other than China), drafted and not sent until the owner says so (2026-12-25: the message is recorded as sent by the owner's answer "Sent already"; the day it went is not known).

Since OBE-170 (2027-01-02, merged in wave 100; multi-supplier plan §4.9, step 4 of the flow, and §4.10, money rule 3,
plan key BM7-04; A21; OADR-0020 items 4 and 6, proposed; `repo:ota/docs/architecture-booking.md` §10) the card hold of
a created PKFare order is captured only once PKFare confirms the order payable. For a source paid from a supplier
balance the completion asks [[check-payable]] with, beside the created order, the re-priced offer's stored expected
debit and its currency (OBE-165's columns, read by `PricedOffersRepository.expectedDebitOf`) and the time it asked
(`askedAt`), two optional members of the query, whose `payable` answer gains a third, `orderPricing`
(`supply/interface/adapter.ts`), by the owner's answer "Add all three files (Recommended)" of 2027-01-01 (header
"Wallet check"), so the Amadeus adapter and every other caller stay as they are. The PKFare adapter's Check payable
(`repo:ota/backend/src/supply/adapters/pkfare/check-payable-call.ts`) sends OrderPricing V6 (`/json/orderPricingV6`,
within 30 s) once: B026 and B115 are `refused`; every other code, a lost answer or one it cannot read `unknown`; on
code 0 the hold end is the earliest `lastTktTime` of the answer's flights (none `unknown`, at or before the time asked
`refused`) and the amount is read by OBE-165's rule, exactly (another currency `unknown`, above the expected debit
`higher_amount`). Only after a payable OrderPricing it sends WalletBalance (`/json/walletBalance`, within 15 s, a read
that the client's table gains) once per completion: B207 and every other code `unknown`; exactly one main wallet, else
`unknown`; a status other than VALID (compared without case) or an `availableBalance` below the expected debit
`balance_short`; another currency `unknown`; else `payable`, with what OrderPricing priced. A query without the
expected debit or the time asked sends nothing and is `unknown`. On `payable` the record step's transaction also
writes the order pricing on the booking's order row (`SupplierOrdersRepository.recordOrderPricing`: `order_priced_at`,
the time asked, `order_priced_amount`, `currency`, `hold_ends_at` and `expected_debit_amount`), and the capture
follows. `refused`, `higher_amount` and `balance_short` release the order, for every source, through the engine's
Cancel or release with the created order's number: for PKFare one CancelOrder
(`repo:ota/backend/src/supply/adapters/pkfare/cancel-order-call.ts`, `/json/cancel`, within 30 s: 0 and B041
`cancelled`, B010 and B037 `order_not_found`, B009 and B042 `refused`, the rest `unknown`). A release answered
`cancelled` or `order_not_found` voids the card hold (never an airline-card payment's), fails the booking with
`SUPPLIER_REJECTED` and answers `502 SUPPLIER_ERROR` in neutral words, with no staff alert of its own
(`bookings.order_released`); any other answer of the release, or a throw, takes the path of `unknown`
(`bookings.order_release_failed`). The declaration does not change: bookings.cancel and the console's cancellation
still ask staff and never send CancelOrder. The wallet balance is never stored, logged or returned: WalletBalance's
call-log row keeps an empty request and PKFare's code only. With no wallet set on the [[pkfare-fake]] (`pnpm stub:pkfare`,
the e2e stack) WalletBalance answers PKFare's recorded B207, so the booking stays `pending` as before; only a test
sets a wallet (`setWallet`, which `@velexis/testing/pkfare` now passes through), so the wallet check is tested against
X-076's [[documented-answer]], not a recording, by the owner's word of 2026-12-30. Until OBE-172 the PKFare adapter
has no Request ticketing, so a `payable` PKFare completion is captured and confirmed and its ticketing request fails
(`ticketing_status` `failed`, no Ticketing sent): captured money without a ticket, on the fake only, since PKFare
stays off in every deployed environment. Tests:
`repo:ota/backend/test/integration/supply/pkfare-capture-needs-payable-order.int.test.ts` (8: payable at and below the
expected debit, `higher_amount`, `balance_short`, `refused`, `unknown` by B207 and by a dropped WalletBalance, and a
scan that finds no balance in any answer, log line or row), `check-payable-call.test.ts` (42),
`cancel-order-call.test.ts` (16), the orchestrator's release cases and the repository's read of the debit; changed by
design, OBE-142's three refusals in `booking-orchestrator.service.test.ts` and `check-payable.int.test.ts` now expect
the release (in the integration test the Amadeus order's DELETE, and a same-key replay that answers `402 PAYMENT_REQUIRED`),
and OBE-169's two files' fake clock starts at the system time, with OrderPricing and WalletBalance in their exact
lists. Proposed (lead), made after the owner's word of 2026-12-30 and named in the wave's report, where the owner may
change it, and not accepted, since the word accepts no proposal: the go note's rulings as built beyond what the option
text of "Add all three files (Recommended)" names (the members' names and types, `expectedDebitOf`), the two code
tables, the hold checked in the adapter, WalletBalance read only after a payable OrderPricing, B207 `unknown`, a
status other than VALID `balance_short` (so "valid " with a trailing space releases the order), the public errors, the
release for every source with no alert of its own, the stored values in the record step's transaction, the `402` of a
same-key replay after a release, and the names. Open, named in the wave's report: PKF-060 and PKF-017, assumed on the
money path, block going live, and PKF-061, PKF-044, PKF-111, PKF-053, Q17, Q24, Q25, Q51 and Q53 are in the owner's
recheck before production, with the one main wallet (PKFare's page does not say whether an account has more) and the
OrderPricing codes that no facts row states; `order_priced_amount` and `expected_debit_amount` are `numeric(12,2)`, so
an OrderPricing amount with more than two decimals would be rounded when stored while Check payable compares it
exactly; the precision of a balance past 15 significant digits; no test asserts the release's `payment.voided` event
or its offices; OBE-169's AC1 test title still ends "until OBE-170"; and the state until OBE-172.

The booking orchestration in five steps — claim, call, record, money, issue
(`repo:ota/backend/src/bookings/booking-orchestrator.service.ts`):

```diagram
seq-checkout-stripe
```

Since OBE-120 and OBE-130 the re-price of checkout.complete (Price, or the price with extras for a checkout with
extras) goes through the ingestion engine. Since OBE-128 Create Orders does too: the engine asks the source's adapter
where the order goes (the connection and its offices, stored by the claim), then sends a neutral query, and the adapter
answers `created`, `rejected`, `not_sent` or `unknown`, each taking its path of OADR-0003 point 9 (an adapter that does
not classify a failure answers `unknown`; an unknown outcome of a source the reconciliation cannot search writes no
`reconcile_until` and queues no job, and the booking still answers `504`; since OBE-218 it goes to the staff's review at
once, below). The airline card is the Amadeus adapter's own
extension, and `repo:ota/backend/src/supply/adapters/amadeus/create-order-call.ts` is the only reader of the full card
(OADR-0004 point 2). An error the engine throws before any request (an unknown source, no Create order, a card without
the extension) is `not_sent`, as the earlier `createFailureKind` answered for any error that is not an `AppError`. That
reading, the names of the interface's Create order types and the engine's `orderPlacement` and `createOrder`, the two
Amadeus files and the placement asked once before the claim are Proposed (lead), made after the owner's go for wave 81
and named in the wave's report, where the owner may change it. 2026-12-08: accepted with the owner's go for wave 82,
except the parts that the owner's picks of 2026-12-08 replace (1B and 2B, below). The owner settled OBE-128's two open
points on 2026-12-08 by picking from the lead's options, and OBE-218 (merged 2026-12-09) built them. 1B (OADR-0003 point 9): after the engine's pre-action point nothing throws; a throw
of the adapter's send and an answer outside the four outcomes are `unknown` (one error line `supply.create_order_unknown`
with the source and the error's name only), and the Amadeus adapter answers its own errors raised before the request
left as `not_sent` with `500 INTERNAL_ERROR`. 2B (OADR-0003 point 5): an unknown outcome of a source the reconciliation
cannot search goes to the staff's review at once, in the same transaction (`reconcile_outcome` and `ticketing_status`
`manual_review`, the event `booking.reconcile_manual_review`, one neutral staff alert), with no migration; no source
other than Amadeus creates orders before OBE-173 and OBE-198 are merged (2026-12-22: since OBE-169 PKFare's Create order
creates orders where PKFare sells, the [[pkfare-fake]] locally and in tests, and its `unknown` outcome takes this path;
PKFare stays off in every deployed environment, so the gate holds for real orders). The console's close-review settles such a booking:
`not_booked` fails it, voids the authorisation and e-mails `booking.not_confirmed`, whose flights are read with the
offer reader of the booking's own supplier (2026-12-09, the owner's word). The proof of the review is `repo:ota/backend/test/integration/supply/unknown-outcome-review.int.test.ts`. 1B and 2B are
the owner's decisions; the engine's log line `supply.create_order_unknown` with its fields (`source`, `failure` `threw`
or `outside_row`, `errorName`), the alert's kind (`reconcile_manual_review`, one per booking), the review event's words
and the test's name are Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it. 2026-12-09: accepted with the owner's go for wave 83. Open points of
OBE-218, named in the wave's report: `create-order-call.test.ts`'s test "throws any other error of the client: a defect"
resolved `not_sent` while its title said "throws", and the engine's new exports (`CREATE_ORDER_UNKNOWN_EVENT`,
`CreateOrderUnknownFailure`) were not in `supply/engine/index.ts` (both done by OBE-137 in wave 83: the title now says
"answers any other error of the client not_sent with INTERNAL_ERROR", and the index exports both); the reconcile test's module mock
still maps a reader that `offersOfPricedOffer` no longer reaches (OBE-198); the review's new titles of the two reconcile
tests [OBE-118 AC1] and [OBE-119 AC1] go beyond the owner's word of 2026-12-09, which changed only their expected value.

The proof of Create order is the stub's, `repo:ota/backend/test/integration/supply/create-order-engine.int.test.ts` (7 tests); the proof
on the real Amadeus test environment has not run, since no office id for the test application was given and the backend
books only with a connection's offices (ADR-0012).

Since OBE-132 the issue step of checkout.complete goes through the ingestion engine as well: the engine's Request
ticketing asks the booking's source, routed by its row, and the Amadeus adapter sends the Flight Order Issue of before,
byte-equal (`repo:ota/backend/src/supply/adapters/amadeus/request-ticketing-call.ts`, its builder in `issue-request.ts`).
The source answers `issued` (the tickets recorded as before), `accepted` (a source that tickets later: no ticket row, the
booking stays `confirmed` with its ticketing `pending`, and the staff-only event `booking.ticketing_accepted`, which the
claim reads so no second request leaves; `recordTicketingAccepted` of `bookings/ticketing.service.ts` stores it, and
OBE-133 reuses it), or `rejected`, `balance_refused` or `unknown`. For Amadeus those failures keep the failure path and
the retry schedule of before; for a source paid from a supplier balance, or any source the ticketing job does not
serve, they write no next attempt (the CHECK `bookings_supplier_fence_ck` would refuse one) and raise a
[[staff-alert]] in neutral words, and nothing is sent again. The proof is the stub's,
`repo:ota/backend/test/integration/supply/request-ticketing.int.test.ts`. OADR-0020 items 4, 5 and 9 in the part this
builds (for a source paid from a supplier balance: one request and no re-send, a neutral staff alert, the acceptance kept
as a booking event) are accepted with the owner's go for wave 82 on 2026-12-08; the other readings and the names are
Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it. 2026-12-09: accepted with the owner's go for wave 83. Open points, named in
the wave's report: the record step's own failed issue (`OrderRecorder.record` in `order-recorder.ts`, an order created
with `issue` whose tickets are missing) still writes a next attempt whatever the source, which the CHECK would refuse for
a source other than Amadeus (OBE-178 changes it); the ticketing job and the console's issue (`console.bookings.issue`)
called the Amadeus client's Flight Order Issue directly until OBE-133 and OBE-137 (both in wave 83: the ticketing job
below; since OBE-137 a staff issue of a booking whose request was `accepted` is refused with `409
BOOKING_NOT_MODIFIABLE`, `ticketing_in_progress`, before any call); the orchestrator's unused `AmadeusClient`
constructor parameter and its X-060 entry stay, for OBE-141 since OBE-137 (above); since OBE-141 both are gone.

Since OBE-133 the ticketing job goes through the ingestion engine too (`repo:ota/backend/src/bookings/ticketing.service.ts`,
which imports nothing from `supply/adapters/` any more and left X-060's list): each attempt reads the order with the
engine's Read order and asks for the tickets with its Request ticketing, routed by the claimed booking's row, and the
Amadeus adapter sends the Flight Order Management GET and the Flight Order Issue of before, byte for byte, with the
job's operation `ticketing.issue`. Every attempt reads first (tickets the read shows are recorded and nothing is
requested; a read that answers `not_found` or `unavailable` sends nothing), sends one request at most, and never one
after the source accepted the request: the claim reads `booking.ticketing_accepted` after its lock, and from then on an
attempt (an abandoned claim included) only reads the order and records the tickets it shows, or puts the booking back to
`pending` to wait for them. `recordIssuedTickets` records the neutral order as the engine answered it, its snapshot and
ticket details as the adapter redacted them. For Amadeus the retry schedule, the 8 attempts, the deadline rule and the
give-up alert stay; a failed attempt of a source paid from a supplier balance, or of a source other than Amadeus, writes
no next attempt and raises the same [[staff-alert]] as the completion's issue step. The proofs are
`repo:ota/backend/src/bookings/ticketing.service.test.ts` (the fake source) and
`repo:ota/backend/test/integration/supply/ticketing-job.int.test.ts` (PostgreSQL and the stub). OADR-0020 items 5 and 8 in
the part this builds are accepted with the owner's go for wave 83 on 2026-12-09; the job's new outcomes and the accepted
booking's read without a ticket going back to `pending` without an event are Proposed (lead), made after the owner's go
for wave 83 and named in the wave's report, where the owner may change it; so are an error the engine throws read as a
failed attempt with its code, the log lines `bookings.ticketing_not_resent`, `bookings.ticketing_accepted` and
`bookings.ticketing_awaiting_tickets`, and a not-re-sent source's unreadable request answer keeping the job's code
`SUPPLIER_ERROR` (the completion's issue step stores `TICKETING_FAILED` for it). 2026-12-10: accepted with the owner's
go for wave 84. Open points, named in the wave's report:
a fenced `recordAccepted` whose claim was taken over after the 5-minute TTL while the request was in flight stores no
acceptance, so a later attempt reads first and may request again (the job's claim-TTL limit, kept as the task's "as
today" asks); two comments of `bookings.module.ts` (lines 40 and 63) still say that the ticketing service and the
orchestrator keep the Amadeus client (OBE-141 corrected them, its note of 2026-12-10, accepted with the owner's go for
wave 84); OBE-132's open point above stays with OBE-178.

Since OBE-137 the contact change and the console's booking actions go through the ingestion engine as well. The engine
has an optional operation, Update order (`applied`, `refused`, `version_conflict`, `not_sent`, `unknown`), with the
ninth capability row `updateOrder` (`refuse_change` when missing) and observe-only hooks that see the order's
references and the names of the changed elements, never a contact or a request text; the Amadeus adapter builds the
Flight Order Management PATCH bodies of before (`repo:ota/backend/src/supply/adapters/amadeus/update-order-request.ts`)
and classifies its failures (`update-order-call.ts`). `bookings.update` and `console.bookings.patch` go through Update
order (a source without the capability: the customer's `409 BOOKING_NOT_MODIFIABLE` with `not_offered_by_airline`, the
console's with `no_amadeus_order`, before any call); Read order may ask the source's answer `verbatim` (console scope
only, nothing stores or logs it), which the console's retrieve, its resync before an issue and its read after an
unknown issue use; `console.bookings.issue` goes through Request ticketing with the staff's forms of payment, records an
`accepted` issuance with `recordTicketingAccepted`, and refuses a staff issue of a booking whose request was accepted
with `ticketing_in_progress`. Every console operation refuses a source without the capability by one rule
(`consoleSourceRefusalOf`: a patch needs `updateOrder`, an issue, a resync and a retrieve a known source). The proofs are
`repo:ota/backend/test/integration/supply/console-actions.int.test.ts` (the stub: the PATCH of before in key order) and
the services' unit tests over the fake source. Update order, its capability and the console's reason `no_amadeus_order`
for a missing capability are accepted with the owner's go for wave 83 on 2026-12-09 (OADR-0019 item 9); the interface
names, the hooks' view, the kept call-log copy for the console's element changes only, the customer's reason
`not_offered_by_airline` and both reasons' places, a known source as the capability of issue, resync and retrieve, a
retrieve of an order the reader cannot parse answered `502 SUPPLIER_ERROR` (before, an answer with `data` was read
leniently; the owner may prefer that), the ticketless issue told apart by its call record and `TICKETING_FAILED`, the
resync-before-issue answers and the accepted issuance's staff action and refusal reason are Proposed (lead), made after
the owner's go for wave 83 and named in the wave's report, where the owner may change it. 2026-12-10: accepted with the
owner's go for wave 84. Open points, named in the wave's report: Update order has no conformance case (OBE-184); the console operations' own refusals keep
`no_amadeus_order`, also for a source Velexis supplies, while the action list answers `not_supported` since OBE-156
(OBE-179); `not_offered_by_airline` is still worded for airlines; the customer leak walk's reason for the stub's
contact change is stale (below).

Since OBE-142 a step of its own runs between the created order and the record step, for every source and both
completions: [[check-payable]], the engine's Check payable, asks the booking's source whether the created order may be
paid now (`repo:ota/backend/src/supply/engine/supply-engine.ts`, `checkPayable`). The Amadeus adapter answers `payable`
from the created order without a request (`repo:ota/backend/src/supply/adapters/amadeus/check-payable-call.ts`), so an
Amadeus completion sends the requests and writes the `supplier_requests` rows of before. Only `payable` goes on to the
record step, the capture and the issue. After `refused`, `higher_amount`, `balance_short` or `unknown` (or an error the
engine throws) nothing is recorded, captured or voided and no confirmation leaves: the booking stays `pending` with its
card hold and no reconciliation window, with the staff-only event `booking.order_not_payable` and a [[staff-alert]]
(kind `order_not_payable`) in neutral words, and the API answers `504 SUPPLIER_TIMEOUT`. The release of a refused order
and the void of its hold are OBE-170's; until then the three refusals take the path of `unknown` (2027-01-02: since
OBE-170, merged in wave 100, they release the order through the engine's Cancel or release with the created order's
number; a release answered `cancelled` or `order_not_found` voids the card hold, never an airline-card payment's,
fails the booking with `SUPPLIER_REJECTED` and answers `502 SUPPLIER_ERROR`, with no alert of its own, and any other
answer of the release or a throw takes the path of `unknown`; the Amadeus adapter still answers only `payable`, and
PKFare's Check payable is the paragraph of OBE-170 above). The proof is the
stub's, `repo:ota/backend/test/integration/supply/check-payable.int.test.ts`. OADR-0020 items 4 and 6 in the part this
builds (the step between Create order and the record step, and no capture after any outcome but `payable`) and the
refusals taking the path of `unknown` until OBE-170 are accepted with the owner's go for wave 82 on 2026-12-08; the other
readings and the names (the step for the airline-card completion too, an engine error read as `unknown`, the event, the
alert, no reconciliation window, the `504`) are Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it. 2026-12-09: accepted with the owner's go for wave 83. Open points, named in the wave's report: the reconcile scan's stale-claim
adoption can still adopt an Amadeus booking that this step left `pending` (only through an engine error) and then record
and capture it, as before (OBE-198); the `pending` booking stores no `supplier_order_ref`, so staff find the order
through its Create order `supplier_requests` row, while OBE-170's release needs the order number (2027-01-02: the
release takes it from the created order in hand; 2026-12-22: since
OBE-169 a PKFare order's number goes to its `booking_supplier_orders` row before Check payable, `recordOrderRef`); no test drives the
airline-card completion through Check payable (only Amadeus takes the airline card, and it always answers `payable`);
the warning `bookings.source_not_read` in `notPayable` logs the platform-read error object, not only its name
(OBE-170; 2027-01-02: since OBE-170 it logs the error's name only).

Since OBE-129 the other completion entries dispatch by the source too. A [[supply-source]]'s capability declaration has
an eighth row, `paymentMethods` (`collected`, a payment the OTA collects through its provider, and `airlineCard`, the
card paid to the airline), after the card-fee quote: the Amadeus adapter declares both, the fake source the collected
payment only. checkout.completeWithAirlineCard reads the source of the checkout's priced offer and its declaration in
step 0, before the claim and any supplier call, and a source without the [[airline-card]] answers `403
FEATURE_DISABLED` with `details.feature = "airlineCard"`, the answer of the method switched off; the engine's own
refusal of a card for an adapter without the airline-card extension stays behind it. The same-key replay of both
completions reads the booking's `supplier` with its row: a booking whose supplier no adapter serves answers the stored
`504` and logs its id at error level, never read as Amadeus; otherwise it answers as before, from the stored rows,
calling no adapter. The proof is `repo:ota/backend/test/integration/supply/completion-entries.int.test.ts`. The row
itself is accepted with the owner's go for wave 82; its name and values, the check's place and the replay's answer are
Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it.
2026-12-09: accepted with the owner's go for wave 83. Open point, named in the wave's report: `paymentMethods.collected` was declared but read by nothing;
since OBE-155 the checkout's payment methods read it (below), but checkout.complete still does not refuse a source with
`collected: false` (the list and `checkout.createPayment`'s refusal keep such a checkout from a card payment).

Since OBE-155 every checkout answer carries `paymentMethods`: the methods `storefront.get` answers the same caller,
cut by the `paymentMethods` row of the priced offer's source (`airline_card` needs `airlineCard`, every other method
`collected`; `repo:ota/backend/src/checkout/checkout.mapper.ts`), empty when no method is left (no OTA method for the
caller, or a source that is not known). `checkout.createPayment` answers a method outside the list `403
FEATURE_DISABLED` with `details.feature` the method, in both paths, after the method's own refusals and before the
card-fee quote, the payment row and any provider or supplier call (log line `payments.method_not_listed`), so the fake
source's checkout lists `["card"]` and refuses `airline_card`; the storefront's checkout page offers exactly the listed
methods. The proofs are `repo:ota/backend/src/checkout/checkout.mapper.test.ts` and
`repo:ota/backend/test/integration/payments/create-payment.int.test.ts`. The member's name stays the block's proposal
(plan A27), and OADR-0020 item 4's sentence "A source other than Amadeus takes Stripe only", built further here, was not
put to the owner and stays proposed. The contract's and the docs' words, the empty list, the method-to-row table, the
OTA's methods composed in the checkout from `storefront.get`'s reads (repeating `StorefrontService`'s account and
suspension reads and `storefront.mapper.ts`'s account-method list, which the mapper's unit test pins), the airline
card's tenant switch read with one direct query, the methods computed in the checkout and not in the storefront's
cache, and the refusal's place after each method's own refusals (the note put it before the dispatch by method, which
would change answers that tests that stay equal pin), its message and log line are Proposed (lead), made after the
owner's go for wave 83 and named in the wave's report, where the owner may change it. 2026-12-10: accepted with the
owner's go for wave 84. Open points, named in the wave's report: removing the repeated reads and list needs `storefront.module.ts`, which no task's Files hold; every checkout
answer now reads the platform payment account (and, for the edge with the airline card on, Redis) inside the tenant
transaction it answers from, the locked steps included (small, and failing soft); the card-fee labels were not neutral
(`card-fees.ts`, `pricing-mode.ts` and the stored `source: "amadeus"`; added by the wave-83 records), which OBE-219
settled on 2026-12-10 (below); the storefront's checkout end-to-end specs were not run at the merge (the wave's final
local CI runs them).

Since OBE-219 (2026-12-10) the [[card-fee]]'s labels name no supplier: the quote's `amadeusFee` is `supplierFee`
(`repo:ota/backend/src/payments/card-fees.ts`, `cardFeeTotal` too) and its source `amadeus` is `supplier_quote`
(`priced_offer` and `skipped` stay); the event `payment.amount_updated` written from then on names `supplierCardFee`, and
its `cardFeeSource` and the log lines `payments.created` and `payments.amount_updated` carry `supplier_quote`. No amount
changes. The stored line of the supplier's fee in `payments.card_fee_lines` keeps `source: "amadeus"`, whatever the
source (a dated note in `data-model.md` §3.8, no migration). The `payment_card` step matches the OTA's fee rules with the
content type each offer's `flight_offers` row stores (OBE-153), read by `PaymentsRepository.offerSources` in the
caller's tenant transaction, as `PricedOffersService.priceConfirmed` does, so an Amadeus offer of an OTA's own source
gets the same lines as before and a Velexis source's LCC offer meets the OTA's LCC rule (in the first release no
offer of a Velexis source is `LCC`: the owner's answer of 2026-12-17 to ADR-0030 question 6). The names `supplierFee`,
`supplier_quote` and `supplierCardFee`, the stored value kept and the match by the stored content type are accepted with
the owner's go for wave 84 on 2026-12-10; the method `offerSources` (read by the snapshot's offer ids, matched to the
answer's offers by their supplier offer reference), the optional member `storedSourceOf` of `pricingInputOfOffers`'s
context and the answer's value kept where no value of the seven is stored are Proposed (lead), made after the owner's
go for wave 84 and named in the wave's report, where the owner may change it. 2026-12-13: accepted with the owner's go
for wave 85. Open points, named in the wave's report: payment events written before OBE-219 keep `amadeusCardFee` and
`cardFeeSource: "amadeus"`, and the console's payment answer shows them as stored (no migration; the owner's word); no
test pins the new event payload names.

Since OBE-143 the record step has an option for a source that tickets later and is paid from a supplier
balance (its ticketing capability: `issuance` `later`, `payment` `supplier_balance`): it writes the booking as before
but queues no `booking.confirmed` and writes no `booking.created` until ticketing is accepted, when
`OrderRecorder.releaseConfirmation` does both once; meanwhile the booking's ticketing message reads "We are finalising
your booking." (`ticketingMessageOf`). Nothing sets the option yet (OBE-178 will), and Amadeus, which tickets at once,
never does, so its bookings are unchanged. The held-back confirmation and the "finalising" text (OADR-0020 item 11 in
part) and the other half of the plan's assumption A34 are accepted with the owner's go for wave 78 on 2026-12-01; the
reading of the held fact, the option as the ticketing capability, the second entry's name and its refusal for a booking
that is `pending`, `failed` or `cancelled`, and the sentence's wording with its full stop for a recorded booking whatever
its ticketing status are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the
owner may change it. 2026-12-02: accepted with the owner's go for wave 79.

Since OBE-144 the OTA's [[ticketing-policy]] applies by the source's ticketing capability, never by a supplier's name
(OADR-0019 open question 2, confirmed by the owner on 2026-12-09; OADR-0008 point 1 and its dated note). One pure rule,
`repo:ota/backend/src/supply/engine/ticketing-policy.ts` (`ticketingPolicyOf`), decides it for a source whose
declaration says `payment` `supplier_balance`: for an OTA on `manual_review` such a source is not offered, and
`issue_at_booking` runs as `issue_after_payment`; a source paid by the agency (Amadeus) keeps every policy. The search
reads the OTA's policy with its settings and hands it to the engine, whose pre-action point of Search leaves such a
source out first, before any handler and with no adapter call: its `flight_search_sources` row says `skipped` with the
engine's own reason `ticketing_policy`. checkout.complete reads the declaration of the priced offer's source in step 0,
right after OBE-129's check, and refuses such a checkout for an OTA on `manual_review` before the claim and any supplier
or Stripe call: `422 UNPROCESSABLE` with the neutral `details.reason` `offer_not_bookable`, the one reason of every
completion refusal the traveller did not cause (the lead's ruling S16; OBE-177's refusals before the capture will answer
it too, and since OBE-162, 2026-12-18, the PKFare Create order's refusal of every order until OBE-169 answers it;
2026-12-22: since OBE-169 that placement books, so it answers it no more);
nothing is claimed and the checkout and the payment stay as they were. Under `issue_at_booking`
`issueAtCreate` takes the capability, so the order is created without the issue flag, and the issue step requests
ticketing after the capture. The answer's ticketing `policy` stays the OTA's own setting, and
checkout.completeWithAirlineCard is not changed (the card paid to the airline pays its order, never a supplier balance).
The proof is the stub's, `repo:ota/backend/test/integration/supply/ticketing-policy.int.test.ts`, with a fake source
paid from a supplier balance for the three policies. The rule, the refusal's code and reason and the admin's note are
accepted with the owner's go for wave 83 on 2026-12-09; the names, the refusal's words, the leaving out before the
handlers and the note's words are Proposed (lead), made after the owner's go for wave 83 and named in the wave's report,
where the owner may change it; so are the answer's `policy` kept as the OTA's setting and `instantTicketingRequired`
still setting the issue flag for such a source. 2026-12-10: accepted with the owner's go for wave 84. Open points, named in the wave's report: the search's single-flight hash
does not include the policy, so a search made after a policy change can join an identical one still running (harmless
once it ends; checkout still refuses; OBE-160, which kept it on 2026-12-16: the key gains no ticketing policy); a search that a pre-action hook or the settings resolver closes answers
`failed` for every source, one already left out for `ticketing_policy` included, not `skipped` (OBE-160 kept it too,
the closing rows replacing the ones it writes before the fan-out); the replay path still
reads the OTA's policy without the capability rule (no answer changes); the SDK's `@throws` of `checkout.complete` does
not name `offer_not_bookable` (`ota/sdk/src/namespaces/checkout.js` was in none of SDK-021's Files, so it stays after
SDK-021's merge of 2026-12-12; no block's Files hold it).

Since OBE-156 a booking's allowed actions follow the capabilities of its source (`repo:ota/backend/src/bookings/allowed-actions.ts`,
the declaration read through the engine by `repo:ota/backend/src/bookings/source-capabilities.ts`): `canRefresh` is false
with the neutral reason `not_supported` for a source without a declaration, `canAddAncillaries` for a source that sells
no extras after booking (after `disabled_by_ota`, so it cannot be reached while post-booking sales are off), and
`canCancel` is false with `pending` from a ticketing request's write-ahead until its final status
(`BookingRow.ticketingInFlight`: a `booking_supplier_orders` row with `ticketing_write_ahead_at` and a supplier status
other than `issued`, `rejected` or `cancelled`), where the quote answers `not_allowed` with `pending` and
`bookings.cancel` `409 BOOKING_NOT_MODIFIABLE` with `pending`, before the quote and again under the claim's lock. Each
capability rule comes after the rules of before, so an Amadeus booking answers as before. A source that cancels only
by request, or declares no cancel capability, keeps `canCancel` true: the request-only path stays, by the owner's answer
of 2026-12-10 (OBE-136's rule, OADR-0019 item 9), which supersedes the task's wording "false without a cancel
capability"; no quote reason was added. The console's action list answers `not_supported` where OBE-137 answered
`no_amadeus_order` for a missing capability, and in place of every `no_amadeus_order` for a source Velexis supplies.
`ticketingMessageOf` answers "Your e-tickets are not issued. The travel agency's team is working on your booking." for
`failed` and "Your booking is confirmed. Our team will issue your e-tickets." for `manual_review`. The proof is
`repo:ota/backend/test/integration/supply/allowed-actions.int.test.ts` (the fake source in each state, both scopes).
The neutral value `not_supported` and the two ticketing sentences' content are accepted with the owner's go for wave 83
on 2026-12-09; OADR-0020 item 13, built here in one part (`canCancel` false while ticketing is in flight), stays
proposed. The sentences' exact words, a declaration counting as the capability of a refresh, each capability rule last
among its action's rules, the members `capabilities`, `ticketingInFlight` and `velexisSource`, the reading of "in
flight", the file `source-capabilities.ts`, the console mapping the reason in its list only and `not_supported` for a
Velexis booking without a supplier order are Proposed (lead), made after the owner's go for wave 83 and named in the
wave's report, where the owner may change it. 2026-12-10: accepted with the owner's go for wave 84 (OADR-0020 item 13
itself was not named by that go either and stays proposed). Open points, named in the wave's report: a staff cancellation while
ticketing is in flight is not refused by this rule (OBE-179); the OTA admin has no text of its own for `not_supported`
(OAD-028), while the storefront has one since OFE-033 ("This booking cannot be cancelled online."); a refresh of a
source without an adapter is refused by the engine's routing, not by `canRefresh`; `order-recorder.ts`'s private
`allowedActionsOf` (the answer of `checkout.complete`) is unchanged; the `canAddAncillaries` rule needs a test once
post-booking sales can be switched on.

Since OBE-152 console scope answers no verbatim supplier answer and no detail of the supplier's calls for an offer, a
priced offer, a search or a booking of a source Velexis supplies (ADR-0030 item 17, Annex A rule 3.2; the code map
below): no `amadeus` member (since OBE-185 the extras options' too), no supplier warning, no search
`diagnostics`, a booking's order id, offices, call-log ids, `automatedProcess`, recent calls and wrapped order empty,
the actor "Supplier", `console.bookings.retrieve` refused `409 BOOKING_NOT_MODIFIABLE` with `not_supported` after the
transaction and before any supplier call, and a resync passing on none of the refresh's supplier warnings; `netPrice`
is the OTA's cost price (since OBE-192, 2026-12-19, the supplier's net plus the adjustment of a Velexis price rule,
never answered apart). An OTA's own source answers as before. The proof is
`repo:ota/backend/test/integration/supply/console-scope-velexis.int.test.ts`; the golden files of the Velexis tenant's
console search and price lost their `amadeus` members and `diagnostics` by the owner's answer of 2026-12-10 (deletions
only; the golden test itself is unchanged). The actor "Supplier" and the warnings left out are accepted with the owner's
go for wave 83; the mappers' `velexisSource` members, the events' call-log id `null`, the empty `automatedProcess`, the
retrieve's reason, message and place, resync leaving out the warnings and the integration test's scenarios are Proposed
(lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it.
2026-12-10: accepted with the owner's go for wave 84. Open points, named in the wave's report: the console's record
locators and offer ids were unchanged (FIX-W84-CONSOLE below settles them; OBE-154's three other console files stayed
open until FIX-W85-CONSOLE, below); `console.customers.get` (`recentBookings`, one of those files) answered a Velexis
booking's `amadeusOrderId` until FIX-W85-CONSOLE (2026-12-13, below); `FareRuleSet.raw` (the verbatim fare rules text)
is still answered in both scopes (OBE-158's walk and X-063's journey found no supplier word in it, with the stub's data
only; it stays open); dropping a refresh's warnings
in `console.bookings.get` has no test that reaches it.

2026-12-11 (FIX-W84-CONSOLE, the owner's answer 7 of 2026-12-11, after OBE-158's console leak walk found the
supplier's record and offer id in the console's booking answers): every console answer of a booking of a source
Velexis supplies passes the source on. `console.bookings.get` builds its customer-shaped base after the transaction,
once OBE-148's helper told the source (`toConsoleBase` in `repo:ota/backend/src/console/console-bookings.mapper.ts`:
`toCustomerBooking` in console scope with `velexisSource`, and the fare rules with the source and the booking's
segments), so `recordLocators` holds the airline records only, `recordLocator` is the first of them or `null`
(`repo:ota/backend/src/bookings/record-locators.ts`), and every offer id is OBE-217's neutral one, as customer scope
answers them; the console-only `formOfPayments[].flightOfferIds` and `formOfIdentifications[].flightOfferIds` are
numbered the same way (`toConsoleBooking` with the booking's segments; an id outside the order is left out). `console.bookings.list` reads each row's stored records (`storedLocatorsOf`) and answers the airline's
main locator or `null` (`summaryLocatorOf`). The booking that patch, issue, cancel, resync and the review closure answer
is `console.bookings.get`'s, so it follows with no change in their files. This settles "whether the console answers
OBE-217's neutral offer id": yes. An OTA's own source answers as before. `console.customers.get`'s recent bookings and
OBE-154's three other console files stayed open (FIX-W85-CONSOLE closed them, below). The OTA admin's **Sync from the supplier** shows for every
Velexis-supplied booking that is not cancelled or pending, with or without a record locator (the owner's answer 10 of
2026-12-11, which replaced wave 83's "Velexis label plus a record locator"; the OTA admin's booking page), and the
reconciliation review's end-to-end spec checks "Record locator None yet" in place of the supplier's locator (the
owner's answer 11 of 2026-12-12). The names `ConsoleBaseInput` and `toConsoleBase`, the member
`segments` of `ConsoleDetailsInput`, the neutral ids of the forms of payment and of identification, and leaving out an
id outside the order are Proposed (lead), made after the owner's go for wave 84 and named in the wave's report, where
the owner may change it. 2026-12-13: accepted with the owner's go for wave 85. Open points, named in the wave's report
(all settled by FIX-W85-CONSOLE, below): the stored events were answered with their summaries and data as written (a
found order's `booking.created` written before 2026-12-13 names the supplier's record locator, and
`booking.reconcile_closed` keeps the found order's main record in `data.recordLocator`; OBE-154 chose no filter at
read time, and the walk's word list holds no record locator); the list's filters `recordLocator` and `q` matched the
supplier's record; the review closure asked staff for the supplier's record locator, which the console no longer shows
(`review-closure.service.ts`, one of OBE-154's open files).

2026-12-13 (FIX-W85-CONSOLE, the owner's answer 2 of 2026-12-13, which applies answer 7's console rule to the rest of
the console, and answer 11, option (a), for the review closure's prompt): for a booking of a source Velexis supplies,
`console.customers.get`'s recent bookings answer as `console.bookings.list` does (the airline's main locator or `null`,
no `amadeusOrderId`; `repo:ota/backend/src/console/customers.service.ts` answers a draft finished after the
transaction). The stored events are answered without the supplier's record, at read time: the stored main record, when
the base lists it as no airline record, is left out of a summary's " (record locator X)" and a `data.recordLocator`
that names it is `null` (`maskedRecordOf` and `toConsoleEvent` in `repo:ota/backend/src/console/console-bookings.mapper.ts`);
no row is rewritten, and a staff note is answered as written. The list's `recordLocator` and `q` match such a booking by
an airline's record only: the service reads the candidate sources first in a short transaction of their own, tells them
after it, and passes the Velexis ones to the list and the count (`locatorSources`, `recordKindOf` in SQL;
`repo:ota/backend/src/console/console-bookings.repository.ts`); the cursor's fingerprint is unchanged. The traveller's
e-mails that `console.bookings.patch` with `notifyCustomer` and `console.bookings.issue` queue, and those of the review
closure's `order_found` (with its `booking.created`), name the helper's main locator: the source is told outside any
transaction, after T1, after the claim or before Find order
(`repo:ota/backend/src/console/console-booking-actions.service.ts`,
`repo:ota/backend/src/console/review-closure.service.ts`). The closure's `booking.reconcile_closed` and staff action
keep the found order's main record, for Amadeus the supplier's whatever locator staff gave (hidden when answered). For
such a booking the OTA admin's "Close the review" dialog and the page's review banner ask for the airline's booking
code and send the staff to Velexis support, and two of the dialog's refusals (`remark_mismatch` and an order not found)
say "Check the airline's booking code.", naming no queuing office; the OpenAPI description of
`ConsoleBookingReviewClosureRequest.recordLocator` and the runbook's §4.3 say the same; what the API accepts and
refuses is unchanged and no refusal is added (OBE-179 and OBE-198 own those). OBE-158's walk covers the customers area.
The Amadeus stub finds an order by its own record locator only, so a closure by an airline's code is not proven on the
stub (answer 11's limit, not faked: the end-to-end spec still types the stub's locator, which the API accepts). The
masking rule, the stored closure event left as written, the candidates' pre-read, where each source is told, the
walk's new area by tag and the texts of option (a) with the dialog's hidden `velexisSupplied` are Proposed (lead), made
after the owner's go for wave 85 and named in the wave's report, where the owner may change it. 2026-12-15: accepted
with the owner's go for wave 86. Open points, named in
the wave's report, for the owner: the candidates' pre-read leaves a short race (a Velexis booking whose record locator
is written between the pre-read and the list, or whose `(supplier, supply_id)` pair no other matching booking holds,
can be matched once by the supplier's record, while the answer stays masked; reading every distinct pair of the
environment's bookings, or failing closed, would close it); for such a booking the `OFFICE_NOT_ALLOWED` refusal ("an
office outside this OTA's offices") and the "Outcome unknown, reconciling" banner ("looks for it in the queuing
office") still name an office, outside answer 11's list; the guest lookup
(`repo:ota/backend/src/bookings/guest-access.service.ts`) still matches a Velexis-supplied booking by the supplier's
record, left for later by the owner's answer 14 of 2026-12-13; customer scope's stored `booking.created` rows and the
e-mails sent before keep their text (OBE-154's accepted note; information unless the owner says otherwise).

Since OBE-185 (2026-12-12; ADR-0030 item 17 and Annex A rule 3.4) the extras have a neutral list: every catalogue
(`flights.getAncillaries` and a priced offer's `ancillaryCatalogue`) also answers each option in `extras`
(`ExtraOption`: `id`, `kind`, `bagType`, `label`, `offerId`, `travelerIds`, `segmentIds`, `price`, `maxQuantity`,
`requiresSeatNumber` and the optional `descriptions`; no `amadeus` member; the same `anc_` id as in today's lists; `netPrice`, the OTA's cost price, in
console scope only), checked bags first, then cabin bags, the other services and the seats (`extraOptionOf` in
`repo:ota/backend/src/shopping/priced-offers.mapper.ts`). Which lists a client sees depends on the source, as OBE-148's
helper tells it after the tenant transaction (`catalogueBySource`): for a source Velexis supplies today's four lists are
empty and `seatsSupported` is false, in both scopes, and `flights.getAncillaries` answers `warnings: []`; an OTA's own
source keeps its lists beside `extras`. The checkout plans a selection against the full catalogue
(`ancillariesForCheckout`), so `checkout.setAncillaries` takes an `extras` option's id as `optionId` (the same `anc_` id
as in today's lists). The two leak walks lost their one allowance,
and the storefront's price page and checkout read `extras` (the storefront's pages). `ExtraOption` and the optional
lists are additive and the empty lists a changed meaning (the minor SDK version 1.1.0, `api-changes.md` §11). The proof
is `repo:ota/backend/test/integration/supply/neutral-extras.int.test.ts`; by the owner's answer 13 of 2026-12-12
`golden-booking`'s re-price scenario takes its bag from `extras` (its golden files byte-equal), and by answer 14 of
2026-12-12 OBE-185, merged after SDK-021 by a slip in the run order, took the next free section of `api-changes.md`
and gave the build-your-own-frontend guide's §14 a dated update. The by-source helper (step 3) is accepted with the
owner's go for wave 84 on 2026-12-10; the member names beyond the block's and the `bao_` prefix of the id pattern, the
same id in both lists, the console's `netPrice`, the order of `extras`, the names `extraOptionOf` and
`catalogueBySource`, the cut in both answers with `ancillaries` read before it, `warnings: []` and the words are
Proposed (lead), made after the owner's go for wave 84 and named in the wave's report, where the owner may change it.
2026-12-13: accepted with the owner's go for wave 85. Paid bags after ticketing come later, in M8 (OBE-213), by the
owner's answer 1 of 2026-12-10 (OADR-0020 question 2 and ADR-0030 question 7 for this wave):
`BookingAncillaryOptions.extras` is in the contract, but no handler fills it before OBE-213 (`getBookingAncillaries`
and `addBookingAncillaries` still answer `501`). The Verify step's Stripe end-to-end run (`checkout-stripe.e2e.ts`
still books an extra) was not run here, by the owner's answer 3 of 2026-12-10: its proof is left to the GitHub or
nightly E2E run after the push. Open point, named in the wave's report: the mapper's header of
2026-12-02 still says the options keep their `amadeus` mapping until OBE-185 (a dated line below it records the
change; OBE-164's block). 2026-12-22: closed by OBE-164, whose rider gave that sentence a dated clause of its own.

2026-12-03 (OBE-154): the record step reads the booking's source (OBE-148's helper) inside its `try`, after the
supplier order exists. A platform that cannot be read there counts as a failed record step (`record_failed`):
checkout completion answers `504 SUPPLIER_TIMEOUT` and the booking stays `pending` with its claim until the
[[reconciliation]] finds the order. For a source Velexis supplies, the `booking.created` event it writes (the held one
of OBE-143 too) names the airline's reference as the main locator, or no locator while the airline has given none.
The source read, the main locator and their names are Proposed (lead), made after the owner's go for wave 80 and
named in the wave's report, where the owner may change it. 2026-12-03: accepted with the owner's go for wave 81.

2026-12-03 (OBE-186): a [[ticketless-booking]] is `ticketed` without an e-ticket row (`isTicketless`). Its answer
carries `ticketing.ticketless: true` and a line that names the airline's reference (the main locator), and its
`booking.ticketed` event queues `booking.confirmed_ticketless` once, in place of the e-ticket e-mail
(`OrderRecorder.event`); the itinerary shows the airline's reference and no ticket number, and no receipt is rendered.
Every path that makes a booking `ticketed` today (the record step, the ticketing job, the sync, a PNR import, the
console's issue) asks for every traveller's e-ticket and writes the rows in the same step, so no booking is ticketless
before OBE-181. The member and the template key are additive (the minor SDK version 1.1.0). OADR-0020 item 12 in the
part this builds (a `ticketed` booking without e-ticket numbers answered `ticketless: true` and worded, rendered and
e-mailed as `booking.confirmed_ticketless`) and item 11 in the part the storefront builds (the "finalising" state) are
accepted with the owner's go for wave 81 on 2026-12-03. The rule (an e-ticket row, not any ticket row), the names, the
dedupe key and the words are Proposed (lead), made after the owner's go for wave 81 and named in the wave's report,
where the owner may change it. 2026-12-08: accepted with the owner's go for wave 82; OBE-186's open points (the
storefront's My bookings and the chips' colours) are deferred for later by the owner.

The airline-card path (PCI, edge only; `repo:ota/backend/src/payments/airline-card`):

```diagram
seq-checkout-airline-card
```

When Amadeus does not answer Flight Create Orders ([[supplier-timeout]]):

```diagram
seq-supplier-timeout
```

Cancellation (`repo:ota/backend/src/bookings/cancellation.service.ts`):

```diagram
seq-cancel-booking
```

Console sign-in and a staff action (`repo:ota/backend/src/identity/staff/staff-auth.service.ts`,
`repo:ota/backend/src/console/console-booking-actions.service.ts`):

```diagram
seq-console-sso-issue
```

The support interface (OBE-196, `repo:ota/backend/src/support/support.service.ts`): the platform admin's
[[support-caller]] trades a one-time [[support-handoff]] for a support token of one booking, which the four support reads
of OBE-197 take as `Authorization: Bearer`. Nothing calls it yet:

```diagram
seq-support-redeem
```

Stripe webhooks (`repo:ota/backend/src/payments/webhooks/webhook-receiver.service.ts`):

```diagram
seq-stripe-webhook
```

E-mails, PDFs and downloads (`repo:ota/backend/src/notifications`, `repo:ota/backend/src/documents`):

```diagram
seq-emails-documents
```

Tenant provisioning by the worker (`repo:ota/backend/src/provisioning/tenant-ops.processor.ts`):

```diagram
seq-provisioning
```

## Lifecycles

Booking status (`bookings.status`):

```diagram
booking-states
```

Ticketing status (`bookings.ticketing_status`), driven by the [[ticketing-policy]]:

```diagram
ticketing-states
```

Checkout status:

```diagram
checkout-states
```

Payment status (Stripe and airline card):

```diagram
payment-states
```

Refund status:

```diagram
refund-states
```

Flight search and offers:

```diagram
search-states
```

Customer account:

```diagram
customer-states
```

E-mail outbox (as the code uses it):

```diagram
notification-states
```

Booking documents:

```diagram
document-states
```

Idempotency records:

```diagram
idempotency-states
```

The OTA's own lifecycle (provisioning, active, suspended) belongs to the platform; the OTA worker only acts on the
messages: `tenant.suspend` expires open checkouts, voids their authorisations and writes
`staffdeny:tenant:<tenantId>`; `tenant.resume` deletes it. See the platform's diagram:

```diagram
platform-api/tenant-states
```

## Integrations

| System | Where | How |
|---|---|---|
| [[amadeus-enterprise]] | `repo:ota/backend/src/supply/adapters/amadeus/amadeus.client.ts` | 12 operations over `fetch` (types generated in `src/supply/adapters/amadeus/generated` from `docs/amadeus-api/*.json`); credentials from the tenant's [[supplier-connection]] (Velexis shared account office or OTA-owned), OAuth token cached encrypted (`amadeus:token:*`, single flight `amadeus:tokenlock:*`); token buckets per credential set and per tenant with a background reserve; per-operation timeouts (`repo:ota/backend/src/supply/adapters/amadeus/limits.ts`); retries only for reads and token requests; errors mapped in `error-mapper.ts`; every call one redacted `supplier_requests` row; [[office-isolation]] on imports and raw reads; since OBE-146 the connection resolver applies the selling rule of the [[supply-source]] to a new sale and the servicing rule to the other calls (`424 SUPPLIER_NOT_CONFIGURED` otherwise) |
| PKFare (search since OBE-160, price since OBE-162, fare rules since OBE-164, an order since OBE-169, Check payable and the release since OBE-170) | `repo:ota/backend/src/supply/adapters/pkfare/pkfare.client.ts`, `repo:ota/backend/src/supply/adapters/pkfare/search-call.ts`, `repo:ota/backend/src/supply/adapters/pkfare/price-call.ts`, `repo:ota/backend/src/supply/adapters/pkfare/penalty.ts`, `repo:ota/backend/src/supply/adapters/pkfare/booking-requirements.ts`, `repo:ota/backend/src/supply/adapters/pkfare/create-order-call.ts`, `repo:ota/backend/src/supply/adapters/pkfare/precise-booking.ts`, `repo:ota/backend/src/supply/adapters/pkfare/check-payable-call.ts`, `repo:ota/backend/src/supply/adapters/pkfare/cancel-order-call.ts` | Shopping V10 at `/json/shoppingV10` and, since OBE-162 (2026-12-18), PrecisePricing V12 at `/json/precisePricing_V12` (the recorded set: the owner's answer to (46a) of 2026-12-16), each one JSON POST with the legacy MD5 `sign` of the partner id and key of Velexis's [[supplier-account]] (the key decrypted in memory, never cached, stored or logged), to the host `SupplierHostResolver` gives (the environment's `PKFARE_BASE_URL_TEST`/`_LIVE`, else the account's host, else PKFare's official host; with `APP_ENV=production` only the official one); sent once, no redirect followed, within the client's time-out (`limits.ts`: Shopping 30 s, PrecisePricing 20 s) and, for a search, the search's deadline (`PKFARE_SEARCH_DEADLINE_MS`, 30 000 ms until OBE-167; since OBE-167, 2026-12-23, 8200 ms from its timed runs, provisional until PKFare confirms it); every call one `supplier_requests` row (provider `pkfare`, PKFare's operation in `supplier_operation`; a PrecisePricing row holds no traveller and no amount), which the console's supplier log does not list. No order or ticket call yet: until OBE-169 a PKFare order's placement is refused with `422 UNPROCESSABLE` `offer_not_bookable` before anything is sent (`create-order-call.ts`). Since OBE-163 a PKFare priced offer's booking requirements come from PreciseBooking V8's page (`booking-requirements.ts`); four of its requirements wait for the owner's word before OBE-169 (2026-12-22: the owner answered (d), and since OBE-221 the checkout refuses them with today's field codes). Since OBE-164 (2026-12-22) Penalty V4 at `/json/penaltyV4` follows a PrecisePricing that confirms the offer, for a pricing stored as a priced offer (its time-out 20 s; its row keeps the code and the number of texts, never a text). Since OBE-169 (2026-12-22) PreciseBooking V8 at `/json/preciseBooking_V8` creates a PKFare order, once per booking behind a write-ahead, with Velexis's contact (`PKFARE_CONTACT_EMAIL`, `PKFARE_CONTACT_PHONE`; without both `424 SUPPLIER_NOT_CONFIGURED` before the claim) within the client's 60 s; its row holds nothing personal and no contact value. PKFare's other order calls (OrderPricing, Ticketing, OrderDetail, CancelOrder) are not sent yet (2027-01-02: since OBE-170 OrderPricing V6 at `/json/orderPricingV6` and, only after a payable answer, WalletBalance at `/json/walletBalance` are each sent once inside a PKFare completion's Check payable, within 30 s and 15 s, and CancelOrder at `/json/cancel` once, within 30 s, to release an order that Check payable refused; OrderPricing's row keeps the order number, the solution's amounts, counts and currency and the flights' `lastTktTime`, nothing of a traveller, WalletBalance's PKFare's code only and never the balance, and CancelOrder's the order number and the answer's code; Ticketing and OrderDetail are not sent yet). Since OBE-165 (2026-12-18) a PrecisePricing whose answer is stored as a priced offer is sent only when the account's wallet currency (`wallet_currency`, `null` until PBE-084's verification reads a balance) is the offers' currency, else `424 SUPPLIER_NOT_CONFIGURED` with nothing sent, and its answer gives the priced offer's expected debit, never answered. PKFare's global switch is off by default and nothing switched it on in a deployed environment (when staff switch it on stays the owner's; the lead's proposal to keep it off until OBE-169 is accepted with the owner's go for wave 89, 2026-12-18; 2026-12-22: OBE-169 has merged, and PKFare stays off in every deployed environment); locally and in tests the [[pkfare-fake]] answers, since X-064 its order side too |
| Stripe | `repo:ota/backend/src/payments/stripe/stripe.gateway.ts` | PaymentIntents with manual capture ([[payment-intent]]); account modes `velexis` (Velexis account), `connect_standard` (`Stripe-Account` header), `api_keys` (OTA's own keys, decrypted only here); idempotency keys `pi:create:<pay_id>`, `pi:update:<pay_id>:<version>`, `pi:capture:<pay_id>:<amount>` (`…:cancellation:<amount>` for a cancellation's kept amount), `pi:cancel:<pay_id>`, `refund:<rfd_id>`; webhooks on three endpoints. Both test keys must be set (or both empty): the `.env.example` dummies count as set |
| SMTP | `repo:ota/backend/src/notifications/mailer.gateway.ts` | Nodemailer from the worker only; `From: "<brand>" <MAIL_FROM>`, `Reply-To` support e-mail; Mailpit locally |
| Storage | `@velexis/db/storage` (local disk under `STORAGE_DIR`) | `tenant_<key>/…` keys; PDFs downloaded through HMAC-signed URLs (`DOCUMENT_URL_KEY_FILE`, 5 min); images public and immutable |
| Platform | `repo:ota/backend/src/tenancy`, `repo:ota/backend/src/provisioning` | No HTTP: read-only tables, `vx:invalidate`, `ota-tenant-ops` / `platform-tenant-events`, `ptk:*`, `staffdeny:acct:*`, `apikey:used:*` |
| Apps | [[app:storefront]], [[app:ota-admin]], [[app:sdk]] | The SDK maps every operation by `x-sdk-method`; the OTA admin consumes the SDK server side |

## Security

- **Callers** (`repo:ota/backend/src/tenancy/caller-resolver.ts`, `repo:ota/backend/src/common/auth`): the
  [[edge-secret]] and the [[service-key]] are compared in constant time before any lookup; the service key is accepted
  only on a direct loopback connection without `X-Forwarded-For`; the platform admin's `PLATFORM_ADMIN_SERVICE_KEY`
  ([[support-caller]], OBE-196) the same way, and it opens the tag `Support` and nothing else
  (`403 SCOPE_NOT_ALLOWED`, `support_only`, from the caller guard, before any other guard), while the scope guard
  refuses every other caller the tag (`support_operation`); a request with both an edge header and an API key is
  refused; [[publishable-key]]s answer CORS only for their allowed origins, except their `403 ORIGIN_NOT_ALLOWED`,
  which is opened to the refused origin so that a browser page can read it (`allowCorsRefusal` in
  `repo:ota/backend/src/common/http/cors.ts`; an unknown, revoked or expired key's `401` stays closed); [[key-scope]]s
  decide customer vs console scope.
- **Tokens** (`repo:ota/backend/src/identity/token.service.ts`, `jwt-keys.ts`): EdDSA JWTs signed with the OTA's own
  Ed25519 key (`kid` = JWK thumbprint); customer access 15 min, refresh 12 h (30 days with remember me) rotating in
  `customer_sessions` with reuse detection ([[refresh-family]]); staff refresh families in Redis with four deny keys;
  [[guest-token]]s hashed in `booking_access_tokens`. During a key rotation `JWT_PREVIOUS_PUBLIC_KEY_FILE` verifies
  old tokens for 15 minutes.
- **Cookies and CSRF**: `__Host-vx_at`, `__Host-vx_rt`, `__Host-vx_bt` are HttpOnly [[host-cookie]]s; only
  `__Host-vx_csrf` is readable, and every edge write must echo it in `X-CSRF-Token` with a matching `Origin`
  ([[csrf-token]], `repo:ota/backend/src/common/auth/csrf.guard.ts`).
- **Passwords**: argon2id, breached-password list (`repo:ota/backend/src/identity/breached-passwords.txt`), lockout
  after 5 failures for 15 min ([[account-lockout]]).
- **Rate limits** (`repo:ota/backend/src/common/http/rate-limits.ts`): sign-in 10/min/IP; sign-up, reset, resend
  5/h/IP and 3/h/address; shopping 30/min/IP (edge, `pk_`); lookup 5 failures/15 min per IP and reference; checkout
  payment/complete 10/min/IP; airline card 5/min/IP, 3 per checkout, 60/h per tenant, suspension after 20 declines/h;
  console 600/min per session or key; downloads 120/min/IP. A limit that cannot be counted (Redis down) answers `503`,
  never skipped.
- **PCI scope** ([[pci-scope]], [[sensitive-card]]): the airline card is accepted only from the storefront edge, lives
  in memory for one request, is never logged, queued or stored; only brand, BIN and last 4 persist. Since OBE-129 it
  reaches the Amadeus adapter only: step 0 reads the declaration of the checkout's source, and every other source
  (PKFare, the fake, later ones) is answered `403 FEATURE_DISABLED` before the claim and any supplier call; since
  OBE-202 the PCI pack says so (`repo:ota/docs/pci/data-flow.md`, the PKFare row of
  `repo:ota/docs/pci/responsibility-matrix.md`, no card data on PKFare's connection), and the scope confirmation
  (12.5.2, the README's §2 row and date) stays the developer's human step. Both units run with
  `LimitCORE=0` and no swap. `test/integration/payments/pan-absence.int.test.ts` scans every table, Redis key, job and
  log line after each path.
- **Redaction**: every stored payload copy passes the shared redactor of `@velexis/logger` (supplier bodies, order
  snapshots, events, staff actions, idempotency bodies, notification payloads); identity document numbers keep their
  last 4. Request bodies are never logged.
- **Audit**: one [[staff-action]] row per state-changing or refused console call and per audited read
  (`repo:ota/backend/src/console/staff-actions.writer.ts`). Every free-text field the OTA stores or forwards (the
  console's notes, reasons, remarks, process and emergency-contact texts, tags and a markup rule's notes for staff; the
  customer's cancellation comment, account deletion comment, special requests and emergency-contact texts) refuses a card number in the request
  validation, before the idempotency key is claimed and before any booking write or supplier call (`400
  VALIDATION_FAILED`, field code `card_data`; `holdsCardNumber` of `@velexis/logger`,
  `repo:ota/backend/src/common/http/card-free-text.ts`); a console refusal's audit row holds the action and target only;
  text that arrives from Amadeus is not checked (KI-045). The review-closure note keeps its own check
  (`repo:ota/backend/src/console/review-closure.service.ts`).
- **Tenancy**: only `active` tenants are served (`403 TENANT_SUSPENDED`); every repository has a two-tenant isolation
  test. Review: `repo:ota/docs/security-review.md`.

## Configuration

Validated by `repo:ota/backend/src/config.ts` (one `ConfigError` naming every bad variable, never a value; exit 1).
The API and the worker validate separate schemas. Template: `repo:ota/backend/.env.example`.

| Variable | Process | Purpose |
|---|---|---|
| `APP_ENV`, `LOG_LEVEL`, `PORT` (4000), `HEALTH_PORT` (4001), `TRUST_PROXY` | both / API / worker | Environment, logging, ports, client IPs from Caddy |
| `DATABASE_URL` | both | `velexis_ota_app` |
| `DATABASE_PROVISIONER_URL` | worker | `velexis_provisioner` for tenant DDL (the API cannot read it) |
| `REDIS_URL` | both | Caches, limits, sessions, queues |
| `MASTER_KEY_DIR`, `MASTER_KEY_CURRENT` | both | Envelope encryption keys (`local:v<N>`) |
| `API_KEY_PEPPER_FILE`, `JWT_PRIVATE_KEY_FILE`, `JWT_PREVIOUS_PUBLIC_KEY_FILE`, `DOCUMENT_URL_KEY_FILE` | API | Key HMAC pepper, Ed25519 signing key (+ previous public key during rotation), signed-URL key; files mode 0400/0600 |
| `VELEXIS_EDGE_SECRET`, `OTA_ADMIN_SERVICE_KEY` | API | Storefront edge credential (same as Caddy), OTA admin service key |
| `PLATFORM_ADMIN_SERVICE_KEY` | API | The platform admin's key of the support interface ([[support-caller]], OBE-196): the rules of `OTA_ADMIN_SERVICE_KEY`, a different value (the API refuses to start on equal keys; that refusal and the key form `sk_pad_` are Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change it; 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")), the same value as `platform-admin.env` |
| `PUBLIC_OTA_API_URL`, `PUBLIC_OTA_ADMIN_URL`, `STOREFRONT_BASE_DOMAIN` | API / worker | Absolute URLs, staff alert links, `<key>.<base>` hosts |
| `SMTP_URL`, `MAIL_FROM`, `OPS_ALERT_EMAIL` | worker (ops: both) | E-mail sending and the last-resort alert address |
| `STRIPE_SECRET_KEY_TEST\|LIVE`, `STRIPE_PUBLISHABLE_KEY_TEST\|LIVE` | both | Velexis Stripe account per environment (empty: no card method) |
| `STRIPE_WEBHOOK_SECRET_VELEXIS_TEST\|LIVE`, `STRIPE_WEBHOOK_SECRET_CONNECT_TEST\|LIVE` | API | Webhook signing secrets |
| `AMADEUS_BASE_URL_TEST\|LIVE` | both | Override of the Amadeus host (the stub `http://127.0.0.1:4900` locally) |
| `PKFARE_BASE_URL_TEST\|LIVE` | API | Since OBE-159: override of the PKFare host (both `.env.example` files name the [[pkfare-fake]] `http://127.0.0.1:4950`, `pnpm stub:pkfare` since X-058, and the e2e stack sets both to it with `E2E_WITH_OTA=1`; empty in the deploy template, so the host of Velexis's PKFare account serves, then PKFare's official host); with `APP_ENV=production` the host guard passes only PKFare's official host |
| `PKFARE_CONTACT_EMAIL`, `PKFARE_CONTACT_PHONE` | API | Since OBE-169 (2026-12-22; plan A35): Velexis's contact of every PKFare order, a Velexis mailbox and number that PreciseBooking sends as the order's and the buyer's contact, never a traveller's. Optional, no default: the mailbox takes letters, digits, `.`, `_` and `-` only, the number is written `+<country calling code> <number>`; the root `.env.example` holds placeholders on reserved names, the deploy template leaves both empty until staff fill them in on the VM, and without both a PKFare checkout.complete answers `424 SUPPLIER_NOT_CONFIGURED` before the claim. Neither is a secret, and neither reaches a log line or the call log. The deploy refuses a release whose env file lacks the two lines (an empty value is fine) |
| `AIRLINE_CARD_ENABLED` | both | Global kill switch of the airline card |
| `STORAGE_DRIVER`, `STORAGE_DIR` | both | Document and image storage |
| `SENTRY_DSN` | — | Not read: error tracking is not implemented yet (M6), and the env templates no longer list it (KI-043) |
| `TEST_DATABASE_ADMIN_URL`, `MAILPIT_API_URL` | tests | Integration harness |

Never in environment variables: Amadeus credentials, Velexis's PKFare credentials (since OBE-159) and OTA Stripe keys (encrypted in platform rows), card data.
Timeouts and batch sizes are constants (`repo:ota/backend/src/supply/adapters/amadeus/limits.ts`, `repo:ota/backend/src/supply/adapters/pkfare/limits.ts` since OBE-159, and since OBE-160 PKFare's search deadline `PKFARE_SEARCH_DEADLINE_MS` in `repo:ota/backend/src/supply/adapters/pkfare/search-call.ts` (8200 ms since OBE-167, 2026-12-23, provisional until PKFare confirms it), since OBE-162 the 30 minutes a PKFare price reference holds, `PKFARE_REFERENCE_VALIDITY_MS`, in `repo:ota/backend/src/supply/adapters/pkfare/price-call.ts`, `repo:ota/backend/src/jobs/limits.ts`). Since FIX-W88-ENGINE-DEADLINE (2026-12-17) the engine's `MAX_SEARCH_DEADLINE_MS` (2^31 − 1 ms, `repo:ota/backend/src/supply/engine/supply-engine.ts`) bounds every search deadline: a longer one, a rule's or a declared one, counts as none, so the next one applies (the declared deadline, then the default 30 000 ms), since Node's timer fires a longer delay at once.

## Testing

| Level | Where | Run one |
|---|---|---|
| Unit | `src/**/*.test.ts` (pricing tables, error mapper, guards, `SensitiveCard`, Markdown parser, Redis key builders, redaction) | `pnpm --filter @velexis/ota-backend test -- src/pricing` |
| Contract | `repo:ota/backend/test/contract` (route parity with `x-milestone`, response conformance, migration `0002` byte check, redaction coverage) | `pnpm --filter @velexis/ota-backend test -- contract` |
| Integration | `repo:ota/backend/test/integration` (every endpoint: success, validation, auth, two-tenant isolation; PAN absence) | `pnpm --filter @velexis/ota-backend test:int -- test/integration/bookings/cancel.int.test.ts` |
| Cross-backend | `repo:ota/backend/test/cross-backend/m5.xb.test.ts` (built platform + OTA processes) | `pnpm --filter @velexis/ota-backend test:xb` after building both backends |
| Load (by hand) | `repo:ota/backend/test/load/README.md` (`search-load.mjs`, `booking-load.mjs`; since OBE-194, 2026-12-20, `search-load.mjs --rules <n>` writes n Velexis rules, 0 to 1000, before the API starts, its section "The cost of rules (OBE-194)", since FIX-W93-STALE-DOCS (2026-12-24) "The cost of rules (OBE-194, OBE-220)"; the timed proof of the 500 ms budget with rules is OBE-220's, done on 2026-12-21, whose series and Verify run 1000 searches since the owner's answers of that day; since OBE-167, 2026-12-23, `search-load.mjs --pkfare-delay-ms <n>` searches the [[pkfare-fake]] beside the Amadeus stub, behind a proxy that holds every answer n ms, and `--pkfare-switched-off` sets the same side up with every tenant's PKFare connection off, both with `APP_ENV` `test` and USD, its section "Two sources (OBE-167)") | See its README; results in `repo:ota/docs/performance.md` (with rules: §14, OBE-220; within 500 ms at 1000 searches, the count the owner chose after the results were known; at 200 searches 3 of 9 runs, and 4 of 9 with a longer warm-up, above it; with two sources: §15, OBE-167, every counted run within 500 ms at 1000 searches, the highest 490.6 ms; since 2026-12-24 §16, the read-only looks of wave 93: at 200 searches with no rules three runs with p95s of 363.4 to 386.5 ms, none above 500 ms, a measurement and no verdict on the budget, which the owner judges at 1000 searches) |
| End to end | `repo:tools/e2e/specs/storefront`, `repo:tools/e2e/specs/ota-admin` | `E2E_WITH_OTA=1 pnpm test:e2e -- --project=storefront specs/storefront/search.e2e.ts` |

Test names end with the plan's task id and criterion (`… [OBE-031 AC2]`), which is the fastest way to find the test of
a behaviour you suspect.

Since FIX-W88-TURBO-PLAN (2026-12-17) `repo:ota/backend/turbo.json` lists, as inputs of `@velexis/ota-backend#test`
beside the package's own files, every file outside the package that its unit tests read and nothing else hashes (the
root's global dependencies and the dependency builds cover the rest): the root `.env.example`, the deploy env templates
of the OTA backend, the OTA worker and the platform backend, the API's systemd unit, the multi-supplier plan (read by
the capability, outcome and engine-action tests), the OTA task file (read by the route-parity contract test), the
frozen OTA document in `docs/velexis-sdk/openapi/`, `ota/docs/api-changes-console-and-internal.md`,
`ota/docs/data-model-migration-0002.md`, `ota/docs/scope.md`, the storefront's `fonts.css`, and the SDK's
`docs/extensions.md`, `src/**/*.js` and `test/contract/pending-namespaces.js`. A change of one of them re-runs the
package's unit tests instead of replaying a cached result (a change of the SDK's code now re-runs them too, about two
minutes). The scope (the plan file and eight further inputs), the SDK's glob and no README paragraph are Proposed
(lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it.
2026-12-18: accepted with the owner's go for wave 89.

Since X-075 the tests write the platform's supplier rows (the Velexis test Amadeus account, the connections and their
switches) only through `repo:ota/backend/test/builders/platform-rows.ts`, on the shared supply rows of
`@velexis/testing` (`repo:packages/testing/src/supply-rows.ts`, which the load test's seeding calls itself), so each row
gets its [[supply-source]] and supply id as the platform writes them. The supply tests use a fake source (`repo:ota/backend/test/supply/fake-adapter.ts`). The
builders' names are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the
owner may change it. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").

Since OBE-122 the adapter conformance suite, part 1 (`repo:ota/backend/test/supply/conformance/part-1.ts`), is one
function that runs the same eleven cases against any adapter through a harness: the capability values and nothing done
that the declaration says is missing, a pure `prepare`, the Search outcomes and neutral offers, an unreadable offer
counted and left out, the readers reading back what the adapter stored and refusing another supplier's data, the four
Price outcomes, the Search and Price deadlines, redaction, and no supplier name in neutral output.
`repo:ota/backend/test/integration/supply/conformance-amadeus.int.test.ts` runs it against the Amadeus adapter with its
stub, and `repo:ota/backend/test/integration/supply/conformance-fake.int.test.ts` against the fake, where each of
thirteen broken fakes (`repo:ota/backend/test/supply/conformance/broken-fakes.ts`) must fail its matching case. A new
adapter joins by running the suite with its own harness (OBE-166 for PKFare; part 2 is OBE-140). Run both files with
`pnpm --filter @velexis/ota-backend test:int supply/conformance`. 2026-12-22: since OBE-166 (plan key BM6-09) a third
file, `repo:ota/backend/test/integration/supply/conformance-pkfare.int.test.ts`, runs part 1 against the PKFare adapter
and the [[pkfare-fake]] of `@velexis/testing/pkfare`, the same cases as for Amadeus and none left out, and the same
command runs the three. Its harness builds the adapter in an API of `createTestApp`, shortens the client's time-outs of
Shopping and PrecisePricing through `PKFARE_LIMITS` (two seconds), answers each search scenario's query in USD, the one
currency PKFare's declaration names, takes its scenarios from the fake's scripts and from Shopping answers derived at
run time from the recorded ones and named as derived (`withAddedFixtures`), lists PKFare's error codes among
`supplierTexts`, and writes its request ids without a digit, in FIX-W91-REQUEST-ID's letters form. No case and no member
of the harness changed for it; the one defect the suite found, a search in a currency the declaration does not name
prepared, was fixed in the adapter (PKFare's `prepare` skips it with `currency`, Key flows). Part 2 against PKFare is
OBE-184's, which extends this harness. The harness's scripts and derived answers, its two-second time-outs and the place
of the currency skip are Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where
the owner may change it. 2026-12-23: accepted with the owner's go for wave 93, whose
"(a) Yes, derived and named (Recommended)" keeps these derived answers and also allows, at run time, answers derived
for order states the sandbox never showed. The folder's file names, the harness, case and
broken-fake names, the base query and the deadlines of the fake are Proposed (lead), made after the owner's
go for wave 76 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's
go for wave 77 ("and then start wave 77").

Since OBE-140 part 2 (`repo:ota/backend/test/supply/conformance/part-2.ts`, `conformancePart2`) runs beside part 1 in
both files and proves the order calls: the four Create order outcomes and `create-order-lost-answer` (an order created
whose answer is lost gives `unknown`, with no second request), Find order (`found` only for this booking's order,
`absent` only after a complete search, and `find-order-incomplete-never-absent`: a cut list, a failed read or an
unreadable entry gives `incomplete`), ticketing now (`issued` with ticket numbers) and later (`accepted`, sent once),
Read order, Cancel or release, the service requests and the notifications (every outcome the supplier can produce and
none outside the set; a malformed, empty or foreign message is read as none without throwing, and one notification
leads to one Read order), and the redaction of the order snapshot (no document number, card number or secret in an
order, call-log row, log line or error, and no contact value in a call-log row, log line or error). A case runs only
for an adapter that declares its capability, else it is skipped with the reason: against Amadeus the service request
and notification cases are skipped. Nineteen broken fakes of part 2 must each fail their matching case. The part's
names, the planted values, the reading of the redaction step and the skipped cases are Proposed (lead), made after the
owner's go for wave 83 and named in the wave's report, where the owner may change it. 2026-12-10: accepted with the
owner's go for wave 84. Open points, named in the wave's report: the task's step 6 says no contact value in any snapshot, but the contract keeps the order's contacts in
`bookings.order_snapshot` (the db README's §8), so part 2 looks for a contact value in call-log rows, log lines and
errors only, and removing contacts from the snapshot needs a code and contract change in another task (the owner's
word); Update order (OBE-137) has no case yet (OBE-184 adds one when PKFare declares it); every `test:int` reports the
two Amadeus cases skipped.

Since OBE-160 the PKFare search has its proof: the unit tests of `repo:ota/backend/src/supply/adapters/pkfare/`
(`search-request.test.ts`, `search-call.test.ts` with the outcome table, `offer-reader.test.ts`, `pkfare.adapter.test.ts`
with the declaration) and `repo:ota/backend/test/integration/supply/pkfare-search.int.test.ts`, which searches through
the engine with Velexis's Amadeus and PKFare accounts against the Amadeus stub and the [[pkfare-fake]] started through
`@velexis/testing/pkfare`: `ok`, `empty`, `failed` (the recorded refusal B009) and `timed_out` while the other source
still answers, each skip with its stored reason and no PKFare call, an unreadable offer counted as dropped, the client
reached through `SupplierHostResolver` (the fake's request log and the call's `supplier_requests` row), the source rows
written before the fan-out, a search served by PKFare alone with its pages and echo in both scopes, the upsell links of
the Amadeus offers, an upsell and a price of offers of both sources refused with `different_source`, and a PKFare
offer's price (its `503` until OBE-162; since then priced: `201`, the fake's one PrecisePricing request and its row in
the call log, the priced offer stored with its supplier, supply id, validity and version 2 snapshot, no PKFare value in
the answer). Its empty answer and its unreadable offer are derived at run time from the recorded
`shopping/success.json` and named as derived (`withAddedFixtures`). Since FIX-W88-DEADLINE-INT (2026-12-17) the file
also proves that the engine's own deadline ends a held Shopping call before a longer client time-out: a second API,
whose client waits `PKFARE_SEARCH_DEADLINE_MS` + 10 s for Shopping, answers the PKFare source `timed_out` at the
deadline and the search with the Amadeus offers, one Shopping request sent. The case imports the constant, so it waits
about 30 s in real time (the file 48 to 60 s, against about 14 s before) until OBE-167 sets a smaller deadline (8041 ms
proposed, not adopted; 2026-12-23: OBE-167 set 8200 ms, provisional, and the case, which follows the constant, now waits
about 8.2 s; 8041 ms was not adopted). The case's reading of AGENTS.md §7 (it calls no sleep and waits on the engine's real timer, as
`[OBE-160 AC3]` waits 2 s), the second API, the held answer and the bounds are Proposed (lead), made after the owner's
go for wave 88 and named in the wave's report, where the owner may change it. 2026-12-18: accepted with the owner's go
for wave 89. Since OBE-161 the unit tests read every
recorded solution's complete price reference, content type and bags (`price-reference.test.ts`,
`offer-reader.test.ts`), and the integration file stores and answers the recorded TG search on beta as `GDS`, with its
complete references and included bags, in both scopes and with no PKFare value in any answer. Since OBE-162
`price-request.test.ts`, `price-call.test.ts` (the code table), `priced-offer-reader.test.ts` and
`repo:ota/backend/src/shopping/priced-offers.repository.test.ts` prove the price unit by unit, and
`repo:ota/backend/test/integration/supply/pkfare-pricing.int.test.ts` prices through the engine against the fake: the
recorded answer stores a priced offer with its supplier, supply id, validity and version 2 snapshot, answered in both
scopes with no PKFare value; the recorded changed price; `sold_out`, `refused` and `unavailable` from refusals the file
scripts on the fake by code (no PrecisePricing refusal is recorded), an unknown code, a time-out and a dropped
connection, each with its error and nothing stored; two PKFare offers refused with `not_combinable`; one of two callers
getting the reference, and an expired one refused; and checkout.complete's `422 offer_not_bookable` before the claim
(2026-12-22: since OBE-169's second commit that case is a PKFare checkout without Velexis's contact of the
configuration, which answers `424 SUPPLIER_NOT_CONFIGURED` from the placement before the claim, with no booking and
nothing sent or charged; OBE-162's placeholder is gone).
`repo:ota/backend/test/integration/migrations/tenant-0015.int.test.ts` proves migration `0015` on an empty and a
populated schema. Since OBE-163 `booking-requirements.test.ts` and
`repo:ota/backend/test/integration/supply/pkfare-checkout-requirements.int.test.ts` prove the requirements: answered in
the contract's shape with no PKFare name or member, a traveller without a required field reported in
`progress.missing` as for Amadeus, the contacts completed with an e-mail alone, and an identity card on an international
trip refused with `422 TRAVELER_DATA_INVALID`. Since OBE-165 `price-call.test.ts` proves the expected debit of both
recorded answers, of a derived answer with fees and of every traveller type, an unreadable member, no wallet currency
or another one (the `424` before sending) and a load (no debit, no refusal);
`repo:ota/backend/src/shopping/priced-offers.repository.test.ts` the repository's refusal and that no file of `src/`
but the repository and the service that builds the row names the three columns; `priced-offers.service.test.ts` the
columns written and a debit that cannot be stored; `repo:ota/backend/test/integration/migrations/tenant-0016.int.test.ts`
migration `0016` on an empty and a populated schema, with the previous release's writer beside the new one and the
repository's refusal through `tenantTx`; and `repo:ota/backend/test/integration/supply/pkfare-expected-debit.int.test.ts`
stores the recorded answer's debit (65.42 USD, a fee of 0.00) and a derived answer's (69.19 USD, a fee of 2.29, served
by the fake under `derived-fees` through `withAddedFixtures` and named as derived), walks the answers of both scopes to
find the debit's value only as console scope's `netPrice` and the fee's only as the price's `form_of_payment` fee, and
proves the `424` before sending. The test fake (`repo:ota/backend/test/supply/fake-adapter.ts`) answers a debit for a
source declared `supplier_balance` to a price query with `askedAt`, so `ticketing-policy.int.test.ts` passes unchanged.
Since OBE-164 (2026-12-22) `penalty.test.ts`, `price-call.test.ts`, `priced-offer-reader.test.ts` and
`repo:ota/backend/src/shopping/priced-offers.mapper.test.ts` prove the fare rules unit by unit, and
`repo:ota/backend/test/integration/supply/pkfare-fare-rules.int.test.ts` prices against the fake: PrecisePricing then
Penalty (the recorded `penalty/success.json`), the stored copy with Penalty's kept text and Penalty's call-log row (the
request as sent, the code and the number of texts, never a text); flights.getFareRules in both scopes answering the
stored text as one fare component, the summary unknown and `raw` empty, with no supplier call, call-log row, load or
supplier word; flights.price and flights.getPricedOffer embedding the same set; a priced offer stored without Penalty's
texts (derived) answering `available: false` without a call; and a Penalty refused by scripted codes (B023, S001, P001,
B003), held past its time-out, dropped, or answering no text that can be read (two answers derived at run time)
answering `409 SOLD_OUT` with nothing stored; `pkfare-search.int.test.ts` and `pkfare-pricing.int.test.ts` pin the
Penalty request after PrecisePricing and the stored copy's members. 2026-12-24 (FIX-W93-CHECKER-HOOK, OBE-164's notes of
that day): the first `[OBE-164 AC1]` case of `priced-offers.mapper.test.ts` ("answers the recorded text as one fare
component, …") timed out after 5 s (about 5.8 s) in GitHub's "Build and test" of CI run 51669287311 on `cb7d3e8b` (on
wave 92's head it took about 3.2 s), so that job's later steps did not run. It was the first test of its file to call
`responseChecker("ota")`, so it parsed the OTA document inside the test, while every package's tests ran at once. A
`beforeAll` hook of its `describe` block now makes that first call, as the OTA backend's other unit test files that
check answers against the OTA document do, with the 60 s budget `OPENAPI_SETUP_TIMEOUT_MS`, which only stops a hang; no
assertion, test name or time limit changed (one test file). Proposed (lead), a fix task after wave 93; no go has
accepted it yet. 2026-12-25: accepted, as it was, with the owner's go for wave 94; on GitHub the test passed in CI
run 51688478218 on `df388c37` (344 ms; the lead's own dispatch of the next run cancelled that run after "Build and
test" had passed all 22 of its steps) and in CI run 51690701367 on `e2a7f0a5`, which passed all nine jobs, "Build
and test" with every step (the test not named among the slow ones, so 300 ms or less). Since OBE-221 (2026-12-22)
`pkfare-checkout-requirements.int.test.ts` also proves the traveller rules of a PKFare offer, with today's field codes.
Since OBE-169 (2026-12-22) `pkfare-one-order-per-checkout.int.test.ts` and `pkfare-price-reference-once.int.test.ts`
prove the PKFare order (Key flows). Since OBE-170 (2027-01-02) `pkfare-capture-needs-payable-order.int.test.ts` proves
its Check payable and the release on the fake's wallet (8 cases, Key flows), and OBE-169's two files' fake clock
starts at the system time, since a fixed clock of 2027-01-01 00:00 ended every two-hour hold before Check payable
asks. Run the PKFare files with
`pnpm --filter @velexis/ota-backend test:int pkfare`. PKFare does not join the conformance suite here: that is
OBE-166 (2026-12-22: done, above; the same filter does not select `merged-search.int.test.ts`, which
`pnpm --filter @velexis/ota-backend test:int merged-search` runs).

Since OBE-166 (2026-12-22) `repo:ota/backend/test/integration/supply/merged-search.int.test.ts` proves flights.search of
one OTA with two sources, the Amadeus stub (through a relay that names its offers in USD) and the [[pkfare-fake]]: both
answer; PKFare fails or is held past its deadline, and the search still answers the Amadeus offers with PKFare's
`flight_search_sources` row `failed` or `timed_out`; both fail, and the search fails; a PKFare source that is off at any
level of OBE-146 (the OTA's switch, the global switch, a stop) gets no request. No case asserts that a flight both
sources offer is removed or kept (the owner's answer of 2026-12-22, "Accept for first release").

Since OBE-157 the customer leak walk (`repo:ota/backend/test/integration/supply/customer-leak-walk.int.test.ts`) runs
every customer operation of shopping, checkout and bookings, taken from `otaOperations` by tag, for two OTAs on
Velexis supply: one on the Velexis Amadeus account with the Amadeus stub, and one on a stub source that the fake
adapter serves (Create order through the engine, OBE-128, and a ticketless booking, OBE-186). It calls them as the
storefront edge, with a publishable key and with a secret key, walks a supplier outage, a refusal and a time-out, and
checks each answer against the OTA document and with `customerScopeLeaks` of `repo:ota/backend/test/support/json-walk.ts`
in its Velexis mode: no `amadeus` member that is not `null` (no allowance since OBE-185, which removed the one for
the extras options' mapping), no supplier word (names, office ids, hosts, supplier-side record locators and order
references), no record locator that is not the airline's and no Amadeus search echo. An operation of these areas that
is neither walked nor on its short list of deferred operations fails the test, and a positive control on an OTA's own
Amadeus connection (X-055) must find each kind of leak. Run it after `no-net-amounts` with
`pnpm --filter @velexis/ota-backend test:int customer-leak-walk no-net-amounts`. Since OBE-217 the walk passes: it
stopped in wave 81 on a booking segment's `flightOfferId` that carried the stub source's own offer reference, and a
Velexis source's segments, airline records and fare rules now answer the offer's position in the order. The set-up and the supplier words are Proposed (lead), made after the owner's go for wave 81
and named in the wave's report, where the owner may change it. 2026-12-08: accepted with the owner's go for wave 82.
OBE-157 merged on 2026-12-08, after OBE-217; the sentence on the walk passing is Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it. 2026-12-09: accepted with the owner's go for wave 83. Open points, named in the wave's
report: since OBE-129 the stub source's `completeCheckoutWithAirlineCard` answers `403 FEATURE_DISABLED`, but the reason
of its entry in the walk's `NOT_A_SUCCESS` list still said "500 INTERNAL_ERROR" (closed in wave 83: by the owner's
answer of 2026-12-09 OBE-155 made the walk pay the stub tenant's checkout by card and the reason true); the supplier
words hold no offer reference, so OBE-217's own test checks the offer ids by value; the stub's `updateBooking` answer
`424 SUPPLIER_NOT_CONFIGURED` was OBE-137's, and since OBE-137 the fake declares `updateOrder`, so that entry's reason
is stale (the walk only exempts it and passes; the next task whose Files hold the walk updates it). A watch item: the
walk's "[OBE-157 AC1]" case failed once in a whole `test:int` run at OBE-155's merge that the session's time limit cut
off while two builds ran beside it, and passed alone and in every later run (no cause found). It failed once more in
X-063's audit on 2026-12-12 (`supplier_word` at `/contacts/0/id` of a checkout's answers) and passed on two re-runs: the
audit's reading is that the walk takes every supplier reference of the run of three or more characters as a word and
matches substrings in any letter case, so a short reference can occur by chance in a random contact id (a watch item in
OBE-157's block). It did not occur in wave 85 (the whole `test:int` runs of 2026-12-13 passed it); its fix is left to a
later task, not wave 85's.

Since OBE-158 the console leak walk (`repo:ota/backend/test/integration/supply/console-leak-walk.int.test.ts`) runs
every console operation of session, shopping, bookings and supplier log, taken from `otaOperations` by tag, for an OTA
on the Velexis Amadeus account, as a staff member through the OTA admin and as a `console:automation` key, with the
booking page's reads (`console.bookings.get` with and without `refresh`, `console.payments.get`, the refused
`console.bookings.retrieve`, `console.auth.me`), the booking's console actions and a supplier outage, refusal and
time-out. It checks each answer against the OTA document and with `consoleScopeLeaks` of
`repo:ota/backend/test/support/json-walk.ts`: no `amadeus` member that is not `null` (no allowance since OBE-185),
no `diagnostics`, `error.supplier`, office id, `amadeusOrderId`, call-log id or
Amadeus search echo, no supplier word, and the supplier's net amount only in the cost-price members (`netPrice`, `net`
and the pricing's net parts: until a Velexis price rule applies, OBE-192, the cost price is the supplier's net; the
walk's tenant has no rule, and since OBE-192 `supply-net-leak`, below, walks the answers of adjusted offers). It also
compares each booking's offer ids with OBE-217's neutral numbering, which the word list cannot see. The supplier log is
empty, and a positive control on an OTA's own Amadeus connection (X-055) must find each kind of leak. Run it after
`no-net-amounts` with `pnpm --filter @velexis/ota-backend test:int console-leak-walk no-net-amounts`. Its first run
in wave 84 met two points the owner then answered on 2026-12-11: the console's booking answers carried the supplier's
record locator and the stored Amadeus offer id, which FIX-W84-CONSOLE fixed (every console booking answer of a Velexis
source now answers the airline records only and OBE-217's neutral offer ids); and the session answers list the
permissions `amadeus:read` and `amadeus:write` and the PNR tools' `403 FEATURE_DISABLED` names the feature
`console.rawAmadeus`. These three values are contract identifiers, not leaks: the walk allows exactly them, at exactly
those places (`ALLOWED_IDENTIFIERS`: the session's `permissions`, the refusal's `error.details.feature`), and any other
supplier word still fails (the owner's answer 8 of 2026-12-11). By the owner's answer 6 of 2026-12-10 a walk that
meets a known leak stops and reports: this one stopped on the first point (leak (a)), and the owner's answers 7 and 8
followed. It met none of the other known leaks: `FareRuleSet.raw` (`getPricedOfferFareRules`) holds no supplier word
with the stub's data, the card-fee events carry `supplier_quote` since OBE-219, no console operation refused a Velexis
booking with `no_amadeus_order` (the Velexis Amadeus source declares the capabilities, so patch, issue, cancel and
resync succeed and only the retrieve is refused, with `not_supported`), and `console.customers.get` was not in a walked
area (it is since FIX-W85-CONSOLE, 2026-12-13). The net amounts in the cost-price members until OBE-192 (step 2) are
accepted with the owner's go for wave 84 on 2026-12-10; since OBE-192 (2026-12-19) those members hold the cost price
with a rule's adjustment, and the walk's allowance is unchanged (the walk's tenant has no rule). The set-up, the callers and the lists are Proposed (lead),
made after the owner's go for wave 84 and named in the wave's report, where the owner may change it; so are the areas
by tag with `console.payments.get` added, the expected refusals and provoked answers, the net amounts compared (the
stored net totals, the card fee left out), the offer-id comparison (`offerIdLeaksOf`), the test tenant's 10 % markup
and `manual_review` policy, the names `consoleScopeLeaks`, `ConsoleLeakReason`, `ConsoleScopeOptions` and
`ConsoleLeak`, and the allowance's form (matched on operation, status, error code, JSON pointer and exact value).
2026-12-13: accepted with the owner's go for wave 85. Open points, named in the wave's report:
`console.customers.get`'s recent bookings were not walked and OBE-154's three other console files stayed open, until
FIX-W85-CONSOLE (2026-12-13, the owner's answer 2) added "Console customers" to the walked areas, with no allowance,
and closed those files; `FareRuleSet.raw` for a Velexis source is shown absent with the stub's data only;
`offerIdLeaksOf` sees a stored id only where it differs from its neutral position (the walk books the stub's offer
`"2"`, so it catches the leak today); `golden-booking`'s "[OBE-124 AC3]" case failed once at OBE-158's merge (a run's
random credential reported as "holds a card number"), as it had at OBE-153's (wave 80), and passed in the whole run
and alone. 2026-12-13 (FIX-W85-GOLDEN-AC3, the owner's answer 2 of 2026-12-13): the flake is fixed. Its root cause:
`expectNoSecrets` of `repo:ota/backend/test/integration/supply/golden-booking.int.test.ts` stops at its first match and
looked for a card number (`holdsCardNumber`: a run of 12 to 19 digits that starts with 2 to 6 and passes the Luhn
check) before the set-up's credentials, and the run's random Stripe test secret key (`sk_test_` and 40 hex characters)
holds such a run in about one run in 490, so a credential was named as a card number. The fix looks for the
credentials (`setUpCredentials()`) first, as `golden-shopping` (OBE-109) does, and a new case "[FIX-W85-GOLDEN-AC3]"
proves that a card-shaped credential is named as a credential; the five checks and every existing assertion stay, and
no golden file changes. The remedy (the credential check first, in place of drawing credentials that cannot hold such a
run, OBE-153's option) is Proposed (lead), made after the owner's go for wave 85 and named in the wave's report, where
the owner may change it. 2026-12-15: accepted with the owner's go for wave 86. A watch item, named in the wave's
report: `entry-points`' set-up takes 22 to 24 s of its 30 s
and timed out once under another run's load (no time-out was raised).

Since OBE-192 (2026-12-19) `repo:ota/backend/src/supply/rules/price-rules.test.ts` proves the price rules (the amount,
the order with no stacking, the sources and their owner, the currency, the rounding and the floor, the loads left alone,
a failing read, the engine with the fake source, the debit unchanged and the checks of a result's rules), and
`repo:ota/backend/test/integration/supply/supply-net-leak.int.test.ts` proves them end to end for two tenants on Velexis
sources, one on Velexis's test Amadeus account with a percentage rule on one carrier and a second matching rule of a
lower priority, one on Velexis's PKFare account with a fixed amount in USD: no answer of search, results, offer, upsell,
price, priced offer and checkout, in customer or console scope, holds the supplier's net price of an adjusted offer, an
adjustment or a rule; console `netPrice` is the cost price and every answered price adds up; the offer and the priced
offer store the adjustment and the cost price, the PKFare debit stays the supplier's (65.42 USD, `net_total` 73.19), a
priced offer keeps its amounts and pins after a new version of its rule, and an upsold offer carries the adjustment.
`repo:ota/backend/test/integration/migrations/tenant-0017.int.test.ts` proves migration `0017` on an empty and a
populated schema, and `priced-offers.service.test.ts`, `offers.mapper.test.ts` and
`booking-orchestrator.service.test.ts` gain the cases of the stored and folded amounts. Without a rule no price changes,
and the golden files of OBE-109 stay equal; beyond those cases, the earlier tests that OBE-192 changed took updated
expectations only (the bound handlers and the rule reads of `supply-engine.module.test.ts`, the bound handlers of
`search-engine.int.test.ts` and `price-engine.int.test.ts`, the lists of tenant migrations and of their columns, and the
header of `velexis-rules-read.int.test.ts`), none deleted, skipped or weakened. Since FIX-W90-RULES-MEMO (2026-12-20)
`repo:ota/backend/src/supply/rules/velexis-rules.reader.test.ts` proves one look-up of each source per read (100 rules
naming one source; two sources in the rules' order; a refused source shared by three rules; a failing look-up that fails
the read and is looked up again on the next one). Since OBE-194 (2026-12-20; plan key E8-08; merged by the owner's
answer "Merge tests, time later") two files prove the rules with rules stored as the platform writes them:
`repo:ota/backend/test/integration/supply/rule-ownership.int.test.ts` (Velexis's rules apply to the OTAs they are for
and to Velexis sources only: one OTA's rules of the effects an answer shows remove, block and adjust that OTA's answers
alone, a rule row naming an OTA's own source is refused by the reader, logged by its id and reason, and applies to no
one, and no answer of either scope holds a rule's id, conditions, effect or amounts; the other direction, an OTA's own
rules, is milestone M8's, named as pending for OBE-207 with no skipped test) and
`repo:ota/backend/test/integration/supply/hooks-with-stored-rules.int.test.ts` (OBE-114's three tests with stored rules
and the API's real bindings: rules that match a booked offer, written after its price was stored, change none of the
booking's amounts, and every binding is at Search or Price, none at a money action; a rule read that fails fails Search,
Price and the upsell closed with `503`, nothing stored and one `supply.hook_failed`; and a failing read never blocks a
servicing action (Check payable inside the completion, Read order, Update order, Request ticketing, Cancel or release),
which reads no rule and writes no event or staff alert of its own). Run them with
`pnpm --filter @velexis/ota-backend test:int rule-ownership hooks-with-stored-rules supply-net-leak`. The load test's
`--rules <n>` (OBE-194) writes the rules a run measures. Both of OBE-194's timed rounds, at 200 searches, missed the
500 ms budget at 100 rules (8 of 10 timed runs in the first, before FIX-W90-RULES-MEMO; all three of the second's
series and its review's run, after it, on a machine whose runs without rules were also slower), and the timed proof
with rules became OBE-220's (below). Proposed (lead), made after the owner's go for wave 90 and
named in the wave's report, where the owner may change it: `supply-net-leak`'s tenants, rules, walks and sums; OBE-194's
go-note rulings as built (the tenants of `rule-ownership`, its rules and the walk's words and markers; the M8 direction
named pending with no test; the hook tests on the API's bindings, reader and cache, with failures by spies and the
servicing event on an engine the file builds; `--rules` from 0 to 1000 with the six effects in turn, naming the run's
source and matching no search; the series' method, now OBE-220's) and its builders' and reviewers' own; and, for
FIX-W90-RULES-MEMO, the tests' shapes beyond its brief. 2026-12-21: accepted with the owner's go for wave 91; the
count of the series, now OBE-220's step 1, then changed to 1000 searches by the owner's answers of 2026-12-21, its
method unchanged. Open point, named in the wave's report: the deadline marker `27913` of `rule-ownership`'s walk is
digits only and could match an answer by chance (well under 1 % a run).

Since OBE-220 (2026-12-21; OBE-194's step 5 as a task of its own, built with the owner's go for wave 91)
`repo:ota/docs/performance.md` §14 holds the runs with rules. It measured first, under the go's option (B) and with no
code change: on one build, three series of nine `search-load.mjs` runs at 0, 10 and 100 rules in turn, three times (at
200 searches; at 200 searches with five warm-up journeys per visitor; at 1000 searches), each series with a calibration
of the machine before and after, and the start-time breakdown of every run, wave 90's 29 included. Then, by the owner's
answers of 2026-12-21, "(D) Change the count (Recommended)" and "All of 1000 searches (Recommended)", the 500 ms p95 of
`flights.search` (without the stub delay) counts all of 1000 searches, the start included, and the Verify is
`node ota/backend/test/load/search-load.mjs --visitors 10 --searches 1000 --offers 150 --rules 100`; the count was
changed after the results were known, as the chosen option's own text says. At 1000 searches every run was within the
budget: the nine of the series (165.2 to 408.2 ms) and both Verify runs at 100 rules (the builder's 200.6 ms and the
reviewer's 197.3 ms), so OBE-220 is done under the count the owner chose. At 200 searches 3 of 9 runs, and 4 of 9 with
the longer warm-up (2 of them with no rules), were above 500 ms: in all 18 runs at 200 searches every search at or above
the p95 started in the first 2 s of the measured phase, where the ten visitors' first searches start at the same
instant, so the start of each run sets that p95. At 100 rules against none, the medians of three rose by 12.1 to
15.9 ms of API CPU per journey (a search, its first results page and the price of its first offer) and by 13.8 to
15.7 ms at a search's p50. The budget is unchanged, and the load README's series command runs 1000
searches too (the owner's answer "Yes, widen to the README (Recommended)"). The lead's readings of the answers
(OBE-220's step 1 at the Verify's count; the 1000-search series counted as step 1's series, so no new series was taken;
two Verify runs, the builder's and the reviewer's, OBE-220 done only if both are within 500 ms) are Proposed (lead),
made after the owner's answers of 2026-12-21 and named in the wave's report, where the owner may change it (2026-12-22:
accepted with the owner's go for wave 92); the go
note's rulings for the measuring, the reading that the measuring is OBE-220's first part, the measuring tools' design
and the builders', checkers' and reviewers' own choices are Proposed (lead), made after the owner's go for wave 91 and
named in the wave's report, where the owner may change it. 2026-12-22: accepted with the owner's go for wave 92. Open, named in the wave's report and shown by no run, since
no profile was taken: why the first searches are slow, where the rules' CPU goes, why one 100-rule run at 1000 searches
had slow searches mid-run, and why the machine was slower than on 2026-12-19; and, for the owner, the 500 ms budget at
200 searches without any rule (two of the three 0-rule runs with the longer warm-up were above it; no task is proposed).
2026-12-24: LOOK-Y6, a read-only look of wave 93 (`repo:ota/docs/performance.md` §16), ran 200 searches with no rules
three times on the 2.10 GHz machine, on the wave's head after its four merges: the three p95s of `flights.search`
without the stub delay were 363.4, 386.5 and 366.3 ms, none above 500 ms, and one run of 1000 searches gave 161.3 ms;
these are measurements on one machine, not a verdict on the budget, which the owner judges at 1000 searches. The runs
support that the slow first searches are a queue of the searches that start together (the first wave's median grows with
the visitors that start it: 112.3 to 117.8 ms at 1 visitor, 273.5 to 285.6 ms at 5, 364.5 to 398.1 ms at 10); the JIT,
the pools, cold tenant caches and the Amadeus buckets are ruled out as its cause, and which shared part they queue on is
not shown, since again no profile was taken. The look's choices (among them `--rules 0`, its set-ups and its readings of
the JIT and the tenant caches as ruled out) are Proposed (lead), made after the owner's go for wave 93 and named in the
wave's report, where the owner may change it. 2026-12-25: accepted with the owner's go for wave 94; what the runs do
not show (which shared part the first searches queue on, the 26 to 31 ms start effect of a lone visitor's first
search and the time spent in garbage collection; `repo:ota/docs/performance.md` §16) stays open for OBE-201 by the
owner's "(a) Leave to OBE-201 (Recommended)" (header "First search" of the lead's wave-94 questions), and nothing is
built now. These points and the others stay open.

Since OBE-167 (2026-12-23; plan key BM6-10; built with the owner's go for wave 92) `repo:ota/docs/performance.md` §15
holds the load test of the merged search of two sources and the PKFare search deadline fixed from it. By the owner's
answer of 2026-12-21, "(A) All of 1000 searches (Recommended)", its 500 ms p95 counts all of 1000 searches, the start
included, the count chosen after the 200-search results of §14 were known, and the budget stays 500 ms; the Verify is
`node --check ota/backend/test/load/booking-load.mjs && node --test tools/perf/*.test.mjs && node
ota/backend/test/load/search-load.mjs --visitors 10 --searches 1000 --offers 150 --pkfare-delay-ms 300 && pnpm
--filter @velexis/ota-backend lint`. Five set-ups ran at the Verify's options, in rounds of N, A, M, P and H, under the
search deadline then in force, 30 000 ms: N, the script as before (one source); A, Amadeus alone in the set-up of the
runs with PKFare (`--pkfare-switched-off`); M and P, both sources, PKFare held at the sandbox's median (1262 ms) and
95th percentile (8041 ms) of Shopping; and H, PKFare held past its deadline (35 000 ms). A restart of the machine cut
round 3 during its P run, and the machine came back with another CPU model string (2.10 GHz instead of 2.30 GHz) and a
slower calibration; by the owner's answer of 2026-12-23, "Keep the runs so far (Recommended)", the runs that count are
the 13 taken before the restart, all on the 2.30 GHz machine of §14: three each of N, A and M and two each of P and H.
Each of the 13 had a `flights.search` p95 without the suppliers' delays within 500 ms (148.3 to 490.6 ms; the highest
H-2's 490.6 ms, 9.4 ms below the budget). Step 4's number is the smallest multiple of 100 ms at or above the slowest
PKFare `flight_search_sources` row of P-1 and P-2, 8148 ms (the median of their 2000 pooled rows 8055 ms):
`PKFARE_SEARCH_DEADLINE_MS` is 8200 ms, marked provisional until PKFare confirms it, and the facts row PKF-014 stays
assumed (the owner's answer of 2026-12-22, "Assumed, number provisional (Recommended)"); 8041 ms itself was not adopted
(the owner's "(ii) Leave it to OBE-167 (Recommended)" of 2026-12-22). The rounds ran before the number, so no run of H
was taken at 8200 ms. The two Verify runs, the builder's VB (236.9 ms) and the reviewer's VR (266.6 ms), ran on the
2.10 GHz machine after the restart, each within 500 ms with its line exiting 0, so OBE-167's proof is met at 1000
searches; §15 compares only runs of one machine. The runs show the cost of a second source to Velexis, not PKFare's times: in H every PKFare row was `timed_out`
and every search answered the Amadeus offers. Proposed (lead), made after the owner's go for wave 92 and named in the
wave's report, where the owner may change it: the go note's rulings for the runs and the number, the derived
PrecisePricing answer `derived-load-first-offer` that confirms the page's first PKFare offer, the JSON's row durations,
the lead's rulings for the counted runs and for §15 on two machines, and the builders', reviewers' and integrators' own
choices. 2026-12-23: accepted with the owner's go for wave 93, whose "(a) Yes, derived and named (Recommended)" keeps
these derived answers and also allows, at run time, answers derived for order states the sandbox never showed; whether
20822 ms is adopted stays open, by "(a) Leave it open (Recommended)". Open, named in the
wave's report and shown by no run: whether 20822 ms is adopted; the search budget at 200 searches and why the first
searches are slow; why the machine slowed and restarted; PKFare's real times and rate limits (PKF-014, Q28) and its
currencies (PKF-017, Q17). 2026-12-24: LOOK-Y6 measured the search at 200 searches and its first searches (OBE-220's
paragraph above). LOOK-Z7, a read-only look of wave 93 (§16 too), compared the OTA backend's whole `test:int` runs of
waves 89 to 92: on 2026-12-22 the runs on the 2.30 GHz machine from 19:00 UTC took on average 223.12 s (24.2 %)
longer than those before, on the same CPU model string, boot and code, none of it from new files and every part of
the run grown together, and what made them slower is not shown; the 2.10 GHz runs of 2026-12-23 took on average
264.91 s (28.8 %) longer than the runs before 19:00, of which the CPU ratio of the calibrations explains about 206 s;
the machine restarted three times on 2026-12-22, at times that do not line up with that step. The look's choices
(among them its reference runs, its rule for the fixed waits and its one calibration, taken outside its load condition
and marked so) are Proposed (lead), made after the owner's go for wave 93 and named in the wave's report, where the
owner may change it. 2026-12-25: accepted with the owner's go for wave 94; the open points stay open by the owner's
"(a) Leave it (Recommended)" (header "Slow machine" of the lead's wave-94 questions), and no look runs. Each of
these points stays open.

In OBE-194's first round (2026-12-19) `[OBE-140 AC1]` of the Amadeus conformance suite failed once in a full run
(`expectNoCardNumber` found a Luhn-valid run of digits in the Request ticketing call's call-log row and log line, line
337 in that run: the case's log mark plus 4, 336 or 337 by run) and passed three re-runs at once, and GitHub's CI on
wave 90's head (2026-12-20) failed `[OBE-122 AC1]` once the same way, in the `priced` Price call's row and line (its
one re-run passed). OBE-140's note of 2026-12-20 put the run of digits in the stub's random data; it was the harness's random
request id (traced, 99.8 %: the request id or, far less likely, the call's `sreq_` id): `conformance-` and 12 hex
characters, which in about 1 draw in 5,629 are all digits, start with 2 to 6 and pass the Luhn check. No card number
reached a call-log row or a log line. Since FIX-W91-REQUEST-ID (2026-12-21; a fix task without a plan block, built with
the owner's go for wave 91, which named the request-id test fix; one test file,
`repo:ota/backend/test/integration/supply/conformance-amadeus.int.test.ts`) the harness writes its request ids as
letters: `conformance-` and 12 of the letters g to v, the same 48 random bits, so an id never holds a digit and cannot
look like a card number. A new case, `[FIX-W91-REQUEST-ID]`, checks a real id of the harness and all 256 byte values; no
check, scanned place or detector changed. Its choices (the id and the tag, the letters g to v, the comments' wording,
the case in this file and its check of a real id, no change to the suite's harnesses) are Proposed (lead), made after
the owner's go for wave 91 and named in the wave's report, where the owner may change it. 2026-12-22: accepted with the
owner's go for wave 92. Since OBE-166 (2026-12-22; its rider Y4, by the owner's "Riders on wave-92 tasks
(Recommended)") the PKFare harness, `repo:ota/backend/test/integration/supply/conformance-pkfare.int.test.ts`, writes its
request ids in the same letters form, with a case of its own (`[OBE-166]`). Kept on purpose: the API's own
ids in the same rows and lines (the ULIDs `sreq_`, `sup_`, `ten_` and `bkg_`) can still read as a card number by chance,
about 5 times in a million runs of the file, so that the test checks the ids the API really writes. Open, named in the
wave's report: the same generator in the fake's harness and a sentence in the suite's `harness.ts` for a later adapter's
harness (option 3 of the failures' trace), and a caller's own `X-Request-Id`, which ADR-0016 keeps as sent and which
could carry a card-shaped number into the logs (a change needs ADR-0016 and the owner's word; no task is proposed).

A flaw of the same kind sat in the API's own request id. GitHub's CI run 52273326441 on `4a900a27` (2026-12-28, the
head after X-077's merge) failed `[FIX-W67-KI001 AC5]` of
`repo:ota/backend/test/integration/console/issue-cancel.int.test.ts` once, in the job "Integration tests"
(`not to contain '4111'`; the job's one re-run passed): the `400` `card_data` answer held no card number, but its
`requestId`, the random version-4 UUID the API draws for a call without a valid `X-Request-Id`, was
`2f67ab2f-88b1-4111-8813-7c7ab53e5066`. Such a UUID spells "4111" in about 1 id in 2,114, so the 12 places where a test
scans a refused call's answer for "4111" (14 answers, in 9 integration test files) made about 1 CI run in 76 fail. Since
FIX-W98-REQID-CARD (2026-12-28; a fix task without a plan block, planned by the owner's "Plan the fix task." and built
with the owner's go "Build both fixes" of the same day; 13 files, all of them tests but two pages of the PCI pack, whose
3 links moved by one line) each of those calls sends a request id of the new helper
`repo:ota/backend/test/helpers/request-id.ts`: `letterRequestId()` gives `vxt-` and 32 of the letters g to v
(FIX-W91-REQUEST-ID's alphabet, 128 random bits, 36 characters like a UUID, never a digit), which the API keeps as sent.
Just before each unchanged negative check, one check per answer asks that its `X-Request-Id` header and its body's
`requestId` are that id, and a new pure case, `[FIX-W98-REQID-CARD]`, checks a real id, all 256 byte values and the
CI's id's 16 bytes as the helper writes them. The two `not.toContain("2098")` checks of
`repo:ota/backend/src/supply/adapters/amadeus/create-order-call.test.ts` had the same flaw without a request id: the
request they scan keeps the test traveller's random passport number (`X` and 8 random digits; about 1 unit run in 978),
so both requests now carry a traveller with the passport number `XNODIGITS`, with one check each that it is there. No
assertion, scanned text, detector, time-out or production file changed. The task's choices (the id and the tag, the
helper and its names, the letters g to v and the id's form, one check per answer, the new case in the CI's failing
file, `create-order-call.test.ts` in the task, the 3 PCI moves in its own commit, the comments' wording and the merged
note in OBE-063's block only) are Proposed (lead), named in the report of the go that builds it, where the owner may
change it. Open, named in OBE-063's merged note: the same kind of check on "2098" in
`create-order-engine.int.test.ts` (about 1 CI run in 4,350), on "1414" in `stripe.gateway.test.ts` and on "88231" in
the platform's `admin-domains.int.test.ts` (each about 5 in 100,000 CI runs); a product finding for the owner, not the
task's: `holdsCardNumber` reads about 1 random version-4 UUID in 369 as a card number, so a staff text that holds a
pasted UUID is refused as `card_data` at that rate (a change needs the owner's word; no task is proposed); and a later
test that scans an answer for a card number's digits pins its id the same way (`repo:ota/backend/README.md` §8).

Since X-063 two end-to-end specs check the same promise from the browser. `repo:tools/e2e/specs/ota-admin/no-supplier-crawl.e2e.ts`
crawls the OTA admin of an OTA on Velexis supply (every menu entry and link, each page once, up to 150 pages), opens
each dialog of three bookings' pages (ticketed, ticketing failed, lost) and fails on a supplier word in a title, a
page's text or a dialog, or on an error page. `repo:tools/e2e/specs/storefront/no-supplier-journey.e2e.ts` walks the
storefront from search to cancellation with an airline-card payment and checks every page text, every `/api/` answer
body (string values only), each e-mail of the traveller in Mailpit (subject, text, HTML) and the text of each PDF,
downloaded or attached. The words live in `repo:tools/e2e/support/supplier-words.ts`: the supplier names, the stack's
office ids, the supplier hosts and the run's own supplier references (record locators, Amadeus order ids, supplier
order references read from the tenant's bookings). A positive control crawls an OTA with its own Amadeus connection
(X-055) and must find a word. The crawl opens every closed disclosure (`<details>`) before it reads a page, so the
booking page's JSON views are read too, and the journey reads each API answer inside the storefront's route and fails
on an answer it could not read. At the merge (2026-12-12) neither met a supplier word: the crawl read 87 pages, 11
dialogs and 134 disclosures, the journey 58 API answers, 20 page texts and 4 PDFs, and the positive control found
"Amadeus" on the own-connection OTA's PNR page; the three specs ran again after OBE-185's merge, as X-063's note asks
(28 passed). The page limit, the step budget, what counts as an error page, the word list and turning
self-service cancellation on through the OTA admin are Proposed (lead), made after the owner's go for wave 84 and named
in the wave's report, where the owner may change it; so are the OTA's own offices matched by a pattern, the run's
supplier references read from the tenant's bookings as words, opening the disclosures and reading the answers inside
the route. 2026-12-13: accepted with the owner's go for wave 85.

## Where to change things

| To change … | Look at |
|---|---|
| An endpoint's shape, status codes, error codes, SDK method | `repo:ota/backend/openapi/velexis-ota-booking-api.openapi.yaml` first, then `pnpm contracts:generate`, then the controller |
| Which caller/key is accepted, tenant resolution, CORS for `pk_` keys | `repo:ota/backend/src/tenancy/caller-resolver.ts`, `repo:ota/backend/src/tenancy/tenant-resolver.ts`, `repo:ota/backend/src/tenancy/api-key.verifier.ts`, `repo:ota/backend/src/common/http/cors.ts` |
| Console permissions per role, live environment rule | `repo:ota/backend/src/common/auth/roles.ts`, `repo:ota/backend/src/common/auth/permission.guard.ts` |
| Rate limits | `repo:ota/backend/src/common/http/rate-limits.ts` |
| Redis key names and TTLs | `repo:ota/backend/src/common/redis/redis.keys.ts` |
| Error envelope, unknown errors | `repo:ota/backend/src/common/http/error.filter.ts` |
| Idempotency behaviour | `repo:ota/backend/src/common/http/idempotency.service.ts` |
| Customer sign-up, sign-in, sessions, lockout, password rules | `repo:ota/backend/src/identity/sign-up.service.ts`, `repo:ota/backend/src/identity/sign-in.service.ts`, `repo:ota/backend/src/identity/sessions.service.ts`, `repo:ota/backend/src/identity/lockout.ts`, `repo:ota/backend/src/identity/password-policy.ts` |
| Staff console sign-in and sessions | `repo:ota/backend/src/identity/staff/staff-auth.service.ts`, `repo:ota/backend/src/identity/staff/staff-sessions.ts` |
| Account deletion and erasure | `repo:ota/backend/src/account/account.service.ts`, `repo:ota/backend/src/account/erasure.service.ts` |
| Search, result filters, facets, offers per search | `repo:ota/backend/src/shopping/searches.service.ts`, `repo:ota/backend/src/shopping/facets.ts`, `repo:ota/backend/src/shopping/offers.mapper.ts` |
| How a search reaches its sources (preparation, the deadline per source and its bound `MAX_SEARCH_DEADLINE_MS`, the failure rule, the merge: one currency and shares of the limit, `flight_search_sources`) | `repo:ota/backend/src/supply/engine/supply-engine.ts`, `repo:ota/backend/src/supply/engine/merge.ts`, `repo:ota/backend/src/supply/adapters/amadeus/search-request.ts`, `repo:ota/backend/src/supply/adapters/amadeus/search-call.ts`, `repo:ota/docs/flows/search-and-price.md` §2 |
| How a price reaches its source (the Price action, the price call, offers of two sources refused with `different_source`) | `repo:ota/backend/src/shopping/priced-offers.service.ts`, `repo:ota/backend/src/supply/engine/supply-engine.ts`, `repo:ota/backend/src/supply/adapters/amadeus/price-request.ts`, `repo:ota/backend/src/supply/adapters/amadeus/price-call.ts` |
| How a cancellation reaches its source (the engine's Cancel or release, its six outcomes, the mode by the capability "Cancel, void, refund, change") | `repo:ota/backend/src/bookings/cancellation.service.ts`, `repo:ota/backend/src/bookings/cancellation-mode.ts`, `repo:ota/backend/src/supply/engine/supply-engine.ts`, `repo:ota/backend/src/supply/adapters/amadeus/cancel-order-call.ts`, `repo:ota/backend/src/supply/adapters/amadeus/order-failures.ts` |
| How an upsell reaches its source (the capability `upsell`, the skip for a source without it, the engine's Upsell with the hooks of Price; since OBE-160 offers of two sources refused with `different_source`) | `repo:ota/backend/src/shopping/upsell.service.ts`, `repo:ota/backend/src/supply/engine/supply-engine.ts`, `repo:ota/backend/src/supply/adapters/amadeus/upsell-call.ts` |
| Which source takes the airline card, and how a completion's same-key replay reads the booking's source (the capability `paymentMethods`, OBE-129) | `repo:ota/backend/src/supply/interface/capabilities.ts`, `repo:ota/backend/src/bookings/booking-orchestrator.service.ts`, `repo:ota/backend/src/payments/airline-card/airline-card-completion.service.ts` |
| How a stored offer is read (the reader of its supplier, `parseOffer`) | `repo:ota/backend/src/supply/readers/index.ts`, `repo:ota/backend/src/supply/adapters/amadeus/offer-reader.ts`, `repo:ota/backend/src/supply/adapters/pkfare/offer-reader.ts` |
| How a priced offer's answer and its pricing snapshot are read (the priced-offer reader of its supplier, snapshot versions 1 and 2, written in version 2 since OBE-162) | `repo:ota/backend/src/supply/readers/index.ts`, `repo:ota/backend/src/supply/adapters/amadeus/priced-offer-reader.ts`, `repo:ota/backend/src/supply/adapters/pkfare/priced-offer-reader.ts`, `repo:ota/backend/src/shopping/priced-offers.mapper.ts` |
| How a booking's stored order snapshot is read (the snapshot reader of its supplier; PKFare's since OBE-169) | `repo:ota/backend/src/supply/readers/index.ts`, `repo:ota/backend/src/supply/adapters/amadeus/order-reader.ts`, `repo:ota/backend/src/supply/adapters/pkfare/order-reader.ts` |
| Which supply sources are on, a supplier's adapter and capabilities | `repo:ota/backend/src/supply/registry/supply-registry.ts`, `repo:ota/backend/src/supply/adapters/amadeus/amadeus.adapter.ts`, `repo:ota/backend/src/supply/supply.module.ts` |
| PKFare's search and price (OBE-160 to OBE-163 and OBE-165): its declaration, `prepare` and its skips, Shopping V10's request, the outcome table of PKFare's codes, the deadline, the offer reader and the stored copy, the complete price reference, the content type and the bags (OBE-161), PrecisePricing's request, its code table and the reference's validity, the priced-offer reader and its stored copy, the Create order that refuses until OBE-169 (OBE-162), the booking requirements (OBE-163), the expected debit and the wallet's currency (OBE-165), the target of its calls and the bindings; since OBE-164 the fare rules through Penalty (`penalty.ts`, the reply's `fareRuleTexts`, the mapper's set); since OBE-166 the currency skip in `prepare`; since OBE-167 the deadline of 8200 ms, provisional; since OBE-221 the traveller rules | `repo:ota/backend/src/supply/adapters/pkfare/pkfare.adapter.ts`, `repo:ota/backend/src/supply/adapters/pkfare/search-request.ts`, `repo:ota/backend/src/supply/adapters/pkfare/search-call.ts`, `repo:ota/backend/src/supply/adapters/pkfare/offer-reader.ts`, `repo:ota/backend/src/supply/adapters/pkfare/price-reference.ts`, `repo:ota/backend/src/supply/adapters/pkfare/price-request.ts`, `repo:ota/backend/src/supply/adapters/pkfare/price-call.ts`, `repo:ota/backend/src/supply/adapters/pkfare/penalty.ts`, `repo:ota/backend/src/supply/adapters/pkfare/priced-offer-reader.ts`, `repo:ota/backend/src/supply/adapters/pkfare/booking-requirements.ts`, `repo:ota/backend/src/supply/adapters/pkfare/create-order-call.ts`, `repo:ota/backend/src/supply/adapters/pkfare/targets.ts`, `repo:ota/backend/src/supply/supply.module.ts`, `repo:ota/backend/src/shopping/priced-offers.mapper.ts`, `repo:ota/backend/test/integration/supply/pkfare-search.int.test.ts`, `repo:ota/backend/test/integration/supply/pkfare-pricing.int.test.ts`, `repo:ota/backend/test/integration/supply/pkfare-fare-rules.int.test.ts`, `repo:ota/backend/test/integration/supply/pkfare-checkout-requirements.int.test.ts` |
| PKFare's order (OBE-169): the placement with Velexis's contact and `pricesAgainBeforeOrder`, the price reference consumed once before the order (rule 1), the order row and its write-ahead before PreciseBooking (rule 2), PreciseBooking's request and code table, the order number on the order row, the neutral order and the snapshot reader | `repo:ota/backend/src/supply/adapters/pkfare/create-order-call.ts`, `repo:ota/backend/src/supply/adapters/pkfare/precise-booking.ts`, `repo:ota/backend/src/supply/adapters/pkfare/order-reader.ts`, `repo:ota/backend/src/bookings/booking-orchestrator.service.ts`, `repo:ota/backend/src/bookings/supplier-orders.repository.ts`, `repo:ota/backend/src/config.ts`, `repo:ota/backend/test/integration/supply/pkfare-one-order-per-checkout.int.test.ts`, `repo:ota/backend/test/integration/supply/pkfare-price-reference-once.int.test.ts`, `repo:ota/docs/architecture-booking.md` §9 |
| PKFare's Check payable and the release (OBE-170): OrderPricing and WalletBalance against the stored expected debit and the time asked, their code tables, the order pricing on the order row, CancelOrder and the release of a refused order | `repo:ota/backend/src/supply/adapters/pkfare/check-payable-call.ts`, `repo:ota/backend/src/supply/adapters/pkfare/cancel-order-call.ts`, `repo:ota/backend/src/supply/adapters/pkfare/limits.ts`, `repo:ota/backend/src/supply/interface/adapter.ts`, `repo:ota/backend/src/bookings/booking-orchestrator.service.ts`, `repo:ota/backend/src/bookings/supplier-orders.repository.ts`, `repo:ota/backend/src/shopping/priced-offers.repository.ts`, `repo:ota/backend/test/integration/supply/pkfare-capture-needs-payable-order.int.test.ts`, `repo:ota/docs/architecture-booking.md` §10 |
| A priced offer's price reference: until when it holds and its single use (`supplier_valid_until`, `consumed_at`, `consumePriceReference`; OBE-162) | `repo:ota/backend/src/shopping/priced-offers.repository.ts`, `repo:ota/backend/migrations/tenant/0015_add_priced_offer_reference_columns.sql`, `repo:ota/backend/src/supply/adapters/pkfare/price-call.ts`, `repo:ota/backend/test/integration/migrations/tenant-0015.int.test.ts` |
| A priced offer's expected debit, its currency and the supplier's fee, which no answer returns (`expected_debit_amount`, `expected_debit_currency`, `supplier_fee_amount`; `PriceCallResult.expectedDebit` and `expectedDebitOf`, the `424` without the wallet's currency, the service's `502` for a debit it cannot store, the repository's required `PricedOfferPayment` and its refusal; OBE-165) | `repo:ota/backend/src/shopping/priced-offers.repository.ts`, `repo:ota/backend/src/shopping/priced-offers.service.ts`, `repo:ota/backend/migrations/tenant/0016_add_priced_offer_expected_debit.sql`, `repo:ota/backend/src/supply/adapters/pkfare/price-call.ts`, `repo:ota/backend/src/supply/interface/adapter.ts`, `repo:ota/backend/test/supply/fake-adapter.ts`, `repo:ota/backend/test/integration/migrations/tenant-0016.int.test.ts`, `repo:ota/backend/test/integration/supply/pkfare-expected-debit.int.test.ts` |
| Which source sells and which serves (the supplier's switch, the OTA's switch and status, the stop, the current supply id; `424 SUPPLIER_NOT_CONFIGURED` at the client's call, OBE-146), and which host a source may call | `repo:ota/backend/src/supply/registry/supply-source-resolver.ts`, `repo:ota/backend/src/tenancy/platform-read.types.ts` (`supplyRefusal`), `repo:ota/backend/src/tenancy/platform-cache.ts`, `repo:ota/backend/src/supply/adapters/amadeus/connection-resolver.ts`, `repo:ota/backend/src/supply/registry/supply-host-guard.ts` |
| The supply id of an offer, a priced offer or a booking, and its console label (`supplyId`, `supplyLabel`, OBE-148) | `repo:ota/backend/src/supply/registry/supply-label.ts`, `repo:ota/backend/src/supply/registry/supply-label.interceptor.ts`, `repo:ota/backend/src/shopping/offers.mapper.ts`, `repo:ota/backend/src/console/console-bookings.mapper.ts`, `repo:ota/backend/test/integration/supply/supply-id-surface.int.test.ts` |
| What a customer answer of a source Velexis supplies leaves out (no `amadeus` member, the extras options' included since OBE-185, no supplier warning, the search echo `null` in both scopes; OBE-150), asked of OBE-148's helper after the tenant transaction | `repo:ota/backend/src/shopping/velexis-supply.ts`, `repo:ota/backend/src/shopping/offers.mapper.ts`, `repo:ota/backend/src/shopping/priced-offers.mapper.ts`, `repo:ota/backend/src/bookings/bookings.mapper.ts`, `repo:ota/backend/test/integration/supply/customer-scope-velexis.int.test.ts` |
| Which record locators a booking answer shows and its main locator (OBE-154): each record's `kind` (`supplier` for the record copied into `bookings.record_locator`, `airline` for every other), a Velexis source's airline records only (the first `primary`), the main locator of the customer answers, e-mails, staff alerts, PDFs and new events, the storefront's choice by `kind` with the `1A` fall-back; since FIX-W84-CONSOLE (2026-12-11) the console's booking answers too (`toConsoleBase`, `summaryLocatorOf`), and since FIX-W85-CONSOLE (2026-12-13) a customer's recent bookings, the stored events (masked when answered), the list's `recordLocator` and `q` (airline records only) and the console actions' e-mails; the guest lookup still matches a Velexis-supplied booking by the supplier's record too (`guest-access.service.ts`), left for later by the owner's answer 14 of 2026-12-13 | `repo:ota/backend/src/bookings/record-locators.ts`, `repo:ota/backend/src/bookings/bookings.mapper.ts`, `repo:ota/backend/src/bookings/guest-access.service.ts`, `repo:ota/backend/src/documents/documents.repository.ts`, `repo:ota/frontend/src/pages/confirmation.js`, `repo:ota/frontend/src/pages/booking.js`, `repo:ota/backend/test/integration/bookings/complete-stripe.int.test.ts` |
| What a console answer of a source Velexis supplies leaves out (OBE-152, ADR-0030 item 17 and Annex A rule 3.2): no `amadeus` member (the extras options' included since OBE-185), no supplier warning, no search `diagnostics`; a booking's `amadeusOrderId`, offices, call-log ids, `automatedProcess`, recent calls and wrapped order; the actor `Supplier`; the retrieve refused `409` `not_supported`; `netPrice` the OTA's cost price (since OBE-192 with a Velexis price rule's adjustment, never answered apart). Since FIX-W84-CONSOLE (2026-12-11, the owner's answer 7) the airline records only, the airline's main locator or `null` and OBE-217's neutral offer ids in every console booking answer (`toConsoleBase`); since FIX-W85-CONSOLE (2026-12-13, the owner's answer 2) a customer's recent bookings, the stored events and the list's filters too, and OBE-154's three other console files are closed | `repo:ota/backend/src/console/console-bookings.mapper.ts`, `repo:ota/backend/src/console/console-bookings.service.ts`, `repo:ota/backend/src/console/console-bookings.repository.ts`, `repo:ota/backend/src/console/customers.service.ts`, `repo:ota/backend/src/console/console-booking-actions.service.ts`, `repo:ota/backend/src/console/review-closure.service.ts`, `repo:ota/backend/src/shopping/offers.mapper.ts`, `repo:ota/backend/src/shopping/priced-offers.mapper.ts`, `repo:ota/backend/src/shopping/searches.service.ts`, `repo:ota/backend/test/integration/supply/console-scope-velexis.int.test.ts` |
| A Velexis source's offer ids in customer answers, and in console answers since FIX-W84-CONSOLE (OBE-217, ADR-0030 Annex A rule 3.5): `BookingSegment.flightOfferId`, the airline records' and the fare rules' (the cancellation quote's conditions included) answer the offer's position in the order, numbered as the booking's segments name the offers (`orderOfferIdsOf`), `null` for a record of an offer outside the order; the stored `booking_segments.amadeus_flight_offer_id` and its readers are unchanged; an own source answers the stored id, and the console answered it too until FIX-W84-CONSOLE (2026-12-11), since which it answers the neutral id for a Velexis source (the owner's answer 7 of 2026-12-11). Rule 3.5 is accepted with the owner's go for wave 82 (2026-12-08); the names (`OrderOfferIds`, `orderOfferIdsOf`) and the words are Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it (2026-12-09: accepted with the owner's go for wave 83); option (b), a contract change, stays the owner's, and whether the console answers the neutral id too was settled by answer 7: yes. On the stub a Velexis Amadeus booking answered the stored `"2"` before OBE-217 and its position `"1"` since. `BookingSegment.id` and `BookingFareRule.segmentIds` are not neutralised (the adapter's numbering inside the order), so OBE-161 numbers PKFare's segments the same way | `repo:ota/backend/src/bookings/order-recorder.ts`, `repo:ota/backend/src/bookings/record-locators.ts`, `repo:ota/backend/src/bookings/bookings.mapper.ts`, `repo:ota/backend/src/bookings/cancellation.service.ts`, `repo:ota/backend/src/console/console-bookings.mapper.ts`, `repo:ota/backend/test/integration/supply/velexis-offer-ids.int.test.ts` |
| What every adapter must prove (the adapter conformance suite, part 1, OBE-122, and part 2, OBE-140); since FIX-W91-REQUEST-ID (2026-12-21) the Amadeus harness's request ids, written as letters so that none reads as a card number; since OBE-166 (2026-12-22) part 1 against the PKFare adapter, its harness's request ids in the same letters, and the merged search of two sources | `repo:ota/backend/test/supply/conformance/part-1.ts`, `repo:ota/backend/test/supply/conformance/part-2.ts`, `repo:ota/backend/test/supply/conformance/harness.ts`, `repo:ota/backend/test/supply/conformance/broken-fakes.ts`, `repo:ota/backend/test/integration/supply/conformance-amadeus.int.test.ts`, `repo:ota/backend/test/integration/supply/conformance-fake.int.test.ts`, `repo:ota/backend/test/integration/supply/conformance-pkfare.int.test.ts`, `repo:ota/backend/test/integration/supply/merged-search.int.test.ts` |
| What each hook may do on each action, routing by row, a failing hook (`supply.hook_failed`); since OBE-194 (2026-12-20) OBE-114's three hook tests with stored rules and the API's real bindings | `repo:ota/backend/src/supply/engine/actions.ts`, `repo:ota/backend/src/supply/engine/checks.ts`, `repo:ota/backend/src/supply/engine/supply-engine.ts`, `repo:ota/backend/test/integration/supply/hooks-with-stored-rules.int.test.ts` |
| Velexis's supply rules read by the OTA backend (the read repository, the cache key `supply:rules:` and its deletion on `supply_rule`, the reader and its refusals, the tie of the lists to the platform's generated types; PBE-088); since FIX-W90-RULES-MEMO (2026-12-20) one look-up of each source per read; since OBE-194 (2026-12-20) who Velexis's rules apply to (the OTAs they are for, Velexis sources only, a rule naming an OTA's own source refused) and that no answer returns them, the other direction (an OTA's own rules, M8) pending for OBE-207 | `repo:ota/backend/src/tenancy/platform-read.repository.ts` (`velexisSupplyRules`), `repo:ota/backend/src/tenancy/platform-cache.ts`, `repo:ota/backend/src/supply/rules/velexis-rules.reader.ts`, `repo:ota/backend/src/supply/rules/velexis-rules.reader.test.ts`, `repo:ota/backend/src/supply/rules/platform-contract.ts`, `repo:platform/backend/migrations/platform/R__ota_read_access.sql`, `repo:ota/backend/test/integration/supply/rule-ownership.int.test.ts` |
| The supplier selection at Search's pre-action: which Velexis rule removes which source, the skip reason `rule:<id>@<version>`, the API-only binding (OBE-190) | `repo:ota/backend/src/supply/rules/supplier-selection.ts`, `repo:ota/backend/src/supply/engine/supply-engine.module.ts` (`apiHookBindings`), `repo:ota/backend/src/supply/engine/checks.ts`, `repo:ota/backend/test/integration/supply/rules-selection.int.test.ts` |
| The carrier rules at the post-action points of Search and Price: which Velexis rule blocks which offer, the facts read from an offer, the `409 SOLD_OUT` at Price and the loads it leaves alone, the shared owner rule (OBE-191) | `repo:ota/backend/src/supply/rules/carrier-rules.ts`, `repo:ota/backend/src/supply/rules/shared-facts.ts`, `repo:ota/backend/src/supply/engine/supply-engine.module.ts` (`apiHookBindings`), `repo:ota/backend/test/integration/supply/rules-carriers.int.test.ts` |
| The price rules at the post-action points of Search and Price (OBE-192): which Velexis rule adjusts which offer (the first match by priority, then id, no stacking; a fixed amount in another currency skipped), the amount (a percentage of `price.total` or a fixed amount, half-up, floored), what is stored (`net_total` the cost price, `price_adjustment`, a priced offer's `price_rule_versions`; tenant migration `0017`), the folds on read (the offers' answers, a booking's net base, the `maxPrice` filter), the upsell, the loads and the child with extras | `repo:ota/backend/src/supply/rules/price-rules.ts`, `repo:ota/backend/src/supply/engine/supply-engine.module.ts` (`apiHookBindings`), `repo:ota/backend/src/supply/engine/checks.ts`, `repo:ota/backend/src/shopping/searches.service.ts`, `repo:ota/backend/src/shopping/priced-offers.service.ts`, `repo:ota/backend/src/shopping/offers.mapper.ts`, `repo:ota/backend/src/bookings/booking-orchestrator.service.ts`, `repo:ota/backend/migrations/tenant/0017_add_offer_price_adjustment.sql`, `repo:ota/backend/test/integration/supply/supply-net-leak.int.test.ts` |
| Supply rules as data: the effects and the hook each fits, what the parser refuses, how a rule matches | `repo:ota/backend/src/supply/rules/supply-rules.types.ts`, `repo:ota/backend/src/supply/rules/supply-rule-parser.ts`, `repo:ota/backend/src/supply/rules/supply-rule-matcher.ts` |
| Which files may import an adapter, where HTTP calls may be made | `repo:eslint.config.mjs` (rule 1, without exception since OBE-141), `repo:ota/backend/src/lint-rules.test.ts` |
| Which files outside the package re-run the OTA backend's unit tests (Turborepo inputs, FIX-W88-TURBO-PLAN) | `repo:ota/backend/turbo.json` |
| How the extras reach their source (the capability "Extras", the catalogue and the price with extras through the engine, the skip for a source that sells none; OBE-130) | `repo:ota/backend/src/checkout/ancillaries.service.ts`, `repo:ota/backend/src/supply/engine/supply-engine.ts` (`extrasCatalogue`, `priceWithExtras`), `repo:ota/backend/src/supply/adapters/amadeus/extras-call.ts`, `repo:ota/backend/src/supply/adapters/amadeus/services-request.ts` |
| The neutral extras list (OBE-185, ADR-0030 item 17 and Annex A rule 3.4): flights.getAncillaries and a priced offer's catalogue answer every option again in `extras` (`ExtraOption`, no `amadeus` member, the same `anc_` id, `netPrice` in console scope); by OBE-148's helper a Velexis source answers today's four lists empty and `seatsSupported` false, an own source keeps them; checkout.setAncillaries takes an `extras` option's id as `optionId`, the same id (the checkout reads the full catalogue); `BookingAncillaryOptions.extras` waits for OBE-213 | `repo:ota/backend/src/shopping/priced-offers.mapper.ts`, `repo:ota/backend/src/shopping/priced-offers.service.ts`, `repo:ota/backend/src/checkout/ancillaries.service.ts`, `repo:ota/backend/test/integration/supply/neutral-extras.int.test.ts` |
| How the card fee reaches its source (the capability `cardFeeQuote`, the quote through the engine, a source without it adding no supplier fee; OBE-131), its neutral labels (`supplierFee`, `supplier_quote`) and the `payment_card` rules matched by the stored content type (OBE-219) | `repo:ota/backend/src/payments/card-fees.ts`, `repo:ota/backend/src/payments/payments.repository.ts` (`offerSources`), `repo:ota/backend/src/supply/engine/supply-engine.ts` (`quoteCardFee`), `repo:ota/backend/src/supply/interface/capabilities.ts`, `repo:ota/backend/src/supply/adapters/amadeus/card-fee-call.ts`, `repo:ota/backend/src/supply/adapters/amadeus/card-fee-request.ts` |
| A source's service request and notification (the optional members, the kind served by the capability, the steps `quote` and `submit`, a dropped notification; OBE-139; no caller yet) | `repo:ota/backend/src/supply/interface/adapter.ts`, `repo:ota/backend/src/supply/engine/supply-engine.ts` (`serviceRequest`, `notification`) |
| Pricing, upsell, fare rules, ancillaries | `repo:ota/backend/src/shopping/priced-offers.service.ts`, `repo:ota/backend/src/shopping/upsell.service.ts`, `repo:ota/backend/src/checkout/ancillaries.service.ts` |
| Markups and fees (selling prices) | `repo:ota/backend/src/pricing/pricing-engine.ts`, `repo:ota/backend/src/pricing/rule-matcher.ts`, `repo:ota/backend/src/payments/card-fees.ts` |
| Checkout steps, traveller validation, expiry; a priced offer's booking requirements, which its source's priced-offer reader gives (PKFare's since OBE-163); since OBE-221 a source's rules on the travellers beyond them (`TravellerRules`, `travellerRules`; PKFare's `PKFARE_TRAVELLER_RULES`), applied by checkout.setTravelers with today's field codes | `repo:ota/backend/src/checkout/checkout.service.ts`, `repo:ota/backend/src/checkout/requirements.ts`, `repo:ota/backend/src/supply/interface/adapter.ts`, `repo:ota/backend/src/supply/adapters/pkfare/booking-requirements.ts`, `repo:ota/backend/src/checkout/traveler-documents.ts`, `repo:ota/backend/src/checkout/checkout-expiry.processor.ts` |
| Payment creation, Stripe calls, payment state rules | `repo:ota/backend/src/payments/payments.service.ts`, `repo:ota/backend/src/payments/stripe/stripe.gateway.ts`, `repo:ota/backend/src/payments/payment-state.ts` |
| Airline card validation, limits, completion | `repo:ota/backend/src/payments/airline-card/airline-card-completion.service.ts`, `repo:ota/backend/src/payments/airline-card/card-validation.ts`, `repo:ota/backend/src/payments/airline-card/abuse-limits.ts` |
| Stripe webhooks and their processing | `repo:ota/backend/src/payments/webhooks/webhook-receiver.service.ts`, `repo:ota/backend/src/payments/stripe-events.processor.ts` |
| Capture retry, void, refunds jobs | `repo:ota/backend/src/payments/payments.processor.ts`, `repo:ota/backend/src/payments/refunds-sweep.processor.ts` |
| Booking creation (claim, order, record, capture, issue) | `repo:ota/backend/src/bookings/booking-orchestrator.service.ts`, `repo:ota/backend/src/bookings/order-request.builder.ts`, `repo:ota/backend/src/supply/adapters/amadeus/create-order-call.ts`, `repo:ota/backend/src/supply/adapters/amadeus/create-order-request.ts`, `repo:ota/backend/src/bookings/order-recorder.ts`, `repo:ota/backend/src/supply/interface/orders.ts`, `repo:ota/backend/src/supply/adapters/amadeus/order-reader.ts` |
| Booking reference format, VELEXIS remark | `repo:ota/backend/src/bookings/booking-reference.ts` |
| Whether a booking has an order at its supplier (`supplier_order_ref`, else an Amadeus booking's `amadeus_order_id`) | `repo:ota/backend/src/bookings/supplier-order.ts` (`hasSupplierOrder`, OBE-125) |
| Which suppliers each booking job serves, and the report of a booking of an unknown source | `repo:ota/docs/architecture-booking.md` §6; `repo:ota/backend/src/bookings/reconcile.processor.ts` (`reportUnknownSources`, OBE-126); `REGISTERED_SUPPLIERS` in `repo:ota/backend/src/supply/registry/supply-registry.ts` |
| The supplier fence of the Amadeus retries and reconciliation (the CHECK `bookings_supplier_fence_ck` and the jobs' Amadeus predicates, OBE-145) | `repo:ota/backend/migrations/tenant/0010_add_booking_supplier_fence.sql`, `repo:ota/backend/src/bookings/ticketing.service.ts` (`dueBookingIds`), `repo:ota/backend/src/bookings/reconcile.service.ts` (`adoptStaleClaims`, `dueBookingIds`), `repo:ota/docs/data-model.md` §3.14 |
| The orders of a source paid from a supplier balance: the write-aheads set once and the one writer of the open-case mark (`booking_supplier_orders`, OBE-168) | `repo:ota/backend/migrations/tenant/0011_add_booking_supplier_orders.sql`, `repo:ota/backend/src/bookings/supplier-orders.repository.ts` (`setOrderWriteAhead`, `setTicketingWriteAhead`, `markOpenCase`), `repo:ota/docs/data-model.md` §3.15 |
| The watchdog of captured money without a ticket: open-case mark, daily alert, oldest open case in the readiness (`supply.paid_unticketed_watch`, OBE-175); since OBE-176 the report of a case it opens on a booking of a Velexis source (`supply.case_opened`) | `repo:ota/backend/src/bookings/paid-unticketed-watch.processor.ts`, `repo:ota/backend/src/bookings/supply-events.producer.ts`, `repo:ota/backend/src/health/queue-age.ts`, `repo:deploy/scripts/healthcheck.sh` (`OPEN_CASE_AGE_MAX`) |
| The confirmation held back for a source that tickets later and is paid from a supplier balance: the record step's option, the second entry at "ticketing accepted", the stored fact and the "We are finalising your booking." sentence (OBE-143) | `repo:ota/backend/src/bookings/order-recorder.ts` (`holdsConfirmation`, `releaseConfirmation`, `ticketingMessageOf`), `repo:ota/backend/src/bookings/bookings.repository.ts` (`confirmationHeld`), `repo:ota/docs/flows/ticketing-and-documents.md` §3 step 7 |
| The ticketing policy by capability: the rule, the search's leaving out at pre-action, the completion's `offer_not_bookable` and `issue_at_booking` run as `issue_after_payment` for a source paid from a supplier balance (OBE-144) | `repo:ota/backend/src/supply/engine/ticketing-policy.ts`, `repo:ota/backend/src/supply/engine/supply-engine.ts` (`searchPreAction`), `repo:ota/backend/src/bookings/booking-orchestrator.service.ts` (`offerNotBookable`, `runsUnder`), `repo:ota/backend/src/bookings/order-request.builder.ts` (`issueAtCreate`) |
| A ticketless booking: its answer, its line and its e-mail `booking.confirmed_ticketless` (OBE-186) | `repo:ota/backend/src/bookings/order-recorder.ts` (`isTicketless`, `TICKETLESS_EMAIL`, `ticketingMessageOf`, `OrderRecorder.event`), `repo:ota/backend/src/bookings/bookings.mapper.ts` (`toTicketingStatus`), `repo:ota/backend/src/documents/renderers/itinerary.renderer.ts` (`isTicketlessDocument`) |
| Ticketing retries and deadlines; since OBE-133 the job's read first, one request and no repeat after `accepted`, through the engine | `repo:ota/backend/src/bookings/ticketing.service.ts`, `repo:ota/backend/src/bookings/ticketing-schedule.ts`, `repo:ota/backend/test/integration/supply/ticketing-job.int.test.ts` |
| The contact change and the console's booking actions through the engine: Update order, the `verbatim` read, the staff's issue through Request ticketing, the one console refusal rule (OBE-137) | `repo:ota/backend/src/bookings/booking-changes.service.ts`, `repo:ota/backend/src/console/console-booking-actions.service.ts` (`consoleSourceRefusalOf`), `repo:ota/backend/src/supply/adapters/amadeus/update-order-request.ts`, `repo:ota/backend/src/supply/adapters/amadeus/update-order-call.ts`, `repo:ota/backend/test/integration/supply/console-actions.int.test.ts` |
| Allowed actions by the source's capabilities, `not_supported`, `canCancel` `pending` while ticketing is in flight, the ticketing sentences (OBE-156) | `repo:ota/backend/src/bookings/allowed-actions.ts`, `repo:ota/backend/src/bookings/source-capabilities.ts`, `repo:ota/backend/src/bookings/cancellation-mode.ts`, `repo:ota/backend/src/console/console-bookings.mapper.ts`, `repo:ota/backend/src/bookings/order-recorder.ts` (`ticketingMessageOf`), `repo:ota/backend/test/integration/supply/allowed-actions.int.test.ts` |
| A checkout's payment methods cut by its source and the refusal of a method outside them (OBE-155) | `repo:ota/backend/src/checkout/checkout.mapper.ts`, `repo:ota/backend/src/checkout/checkout.service.ts`, `repo:ota/backend/src/payments/payments.service.ts` (`refuseOutsideList`), `repo:ota/backend/test/integration/payments/create-payment.int.test.ts`, `repo:ota/frontend/src/pages/checkout.js` |
| Reconciliation after a timeout | `repo:ota/backend/src/bookings/reconcile.service.ts`, `repo:ota/backend/src/console/review-closure.service.ts`, `repo:ota/backend/src/supply/adapters/amadeus/find-order-call.ts` |
| Booking sync and schedule changes | `repo:ota/backend/src/bookings/booking-sync.service.ts`, `repo:ota/backend/src/bookings/order-diff.ts`, `repo:ota/backend/src/bookings/sync-schedule.ts`, `repo:ota/backend/src/supply/adapters/amadeus/read-order-call.ts` |
| Which self-service buttons a booking shows | `repo:ota/backend/src/bookings/allowed-actions.ts` |
| Cancellation modes, refund estimate, money step | `repo:ota/backend/src/bookings/cancellation-mode.ts`, `repo:ota/backend/src/bookings/cancellation.service.ts`, `repo:ota/backend/src/bookings/cancellation-state.ts` |
| Contact changes and their e-mails | `repo:ota/backend/src/bookings/booking-changes.service.ts`, `repo:ota/backend/src/bookings/booking-updated-emails.ts` |
| Guest lookup and booking tokens | `repo:ota/backend/src/bookings/guest-access.service.ts` |
| What customers / console see of a booking | `repo:ota/backend/src/bookings/bookings.mapper.ts`, `repo:ota/backend/src/console/console-bookings.mapper.ts` |
| Console issue, cancel, patch, resync, notes | `repo:ota/backend/src/console/console-booking-actions.service.ts` |
| The support interface: the redeem of a handoff (OBE-196) and the four support reads of one booking, each audited, `404` for a booking on an own account (OBE-197) | `repo:ota/backend/src/support/support.service.ts`, `repo:ota/backend/src/support/support-reads.service.ts`, `repo:ota/backend/src/support/support-reads.mapper.ts`, `repo:ota/backend/src/support/support-reads.repository.ts`, `repo:ota/backend/src/console/supplier-log.repository.ts` (`bookingPage`) |
| PNR lookup and import, office isolation | `repo:ota/backend/src/console/pnr-import.service.ts`, `repo:ota/backend/src/console/raw-amadeus.service.ts` |
| Queues view and poller | `repo:ota/backend/src/console/queues.service.ts`, `repo:ota/backend/src/console/queue-poller.processor.ts` |
| The Amadeus tools' one door to the Amadeus client (the twelve call lines of the raw reads, PNR lookup and import, queues and poller) and the own-account guard of the gate and `supplierTools` (OBE-138) | `repo:ota/backend/src/supply/tools/amadeus-tool-calls.ts`, `repo:ota/backend/src/console/amadeus-tools.guard.ts` |
| Console payments (capture, refund) | `repo:ota/backend/src/console/console-payments.service.ts` |
| Audit rows | `repo:ota/backend/src/console/staff-actions.writer.ts` |
| Storefront settings, pages, assets, templates (console) | `repo:ota/backend/src/settings/storefront-settings.service.ts`, `repo:ota/backend/src/settings/pages.service.ts`, `repo:ota/backend/src/settings/assets.service.ts`, `repo:ota/backend/src/settings/templates.service.ts`, `repo:ota/backend/src/settings/pricing-rules.service.ts` |
| `storefront.get` answer and its cache | `repo:ota/backend/src/storefront/storefront.service.ts`, `repo:ota/backend/src/storefront/storefront.mapper.ts` |
| Content page Markdown subset | `repo:ota/backend/src/storefront/markdown-subset.parser.ts` |
| E-mail texts (code defaults), allowed variables | `repo:ota/backend/src/notifications/templates`, `repo:ota/backend/src/notifications/templates/registry.ts` |
| E-mail rendering, sending, recipients of staff alerts | `repo:ota/backend/src/notifications/renderer.ts`, `repo:ota/backend/src/notifications/notifications.processor.ts`, `repo:ota/backend/src/notifications/staff-recipients.ts` |
| PDF layout | `repo:ota/backend/src/documents/renderers/itinerary.renderer.ts`, `repo:ota/backend/src/documents/renderers/e-ticket-receipt.renderer.ts` |
| Signed download URLs | `repo:ota/backend/src/documents/signed-url.ts`, `repo:ota/backend/src/documents/files.controller.ts` |
| Amadeus timeouts, buckets, retries, error mapping | `repo:ota/backend/src/supply/adapters/amadeus/limits.ts`, `repo:ota/backend/src/supply/adapters/amadeus/rate-limiter.ts`, `repo:ota/backend/src/supply/adapters/amadeus/error-mapper.ts`, `repo:ota/backend/src/supply/adapters/amadeus/token-provider.ts`, `repo:ota/backend/src/supply/adapters/amadeus/connection-resolver.ts` |
| Schedules (cron, statuses), batch sizes | `repo:ota/backend/src/jobs/schedulers.ts`, `repo:ota/backend/src/jobs/limits.ts`, `repo:ota/backend/src/jobs/fan-out.ts` |
| Retention purges | `repo:ota/backend/src/jobs/retention.repository.ts`, `repo:ota/backend/src/shopping/offers-purge.processor.ts` |
| Provisioning, tenant seeds (default settings, markup, templates) | `repo:ota/backend/src/provisioning/provisioning.service.ts`, `repo:ota/backend/src/provisioning/seeds/storefront-settings.seed.ts`, `repo:ota/backend/src/provisioning/seeds/markup-rules.seed.ts`, `repo:ota/backend/src/provisioning/seeds/templates.seed.ts` |
| Suspend / resume behaviour | `repo:ota/backend/src/provisioning/housekeeping.service.ts` |
| A tenant table or column (DB fix) | a new file in `repo:ota/backend/migrations/tenant` (never edit a merged one; read `repo:ota/backend/migrations/README.md`), then `pnpm db:migrate:tenants` and `pnpm db:codegen` |
| Demo data | `repo:ota/backend/src/dev/dev-seed.command.ts` |
| Environment variables | `repo:ota/backend/src/config.ts`, `repo:ota/backend/.env.example` |

## Further reading

- Component spec: `repo:ota/backend/README.md`; contract change logs `repo:ota/docs/api-changes.md`,
  `repo:ota/docs/api-changes-console-and-internal.md`
- Design: `repo:ota/docs/architecture.md`, `repo:ota/docs/architecture-booking.md`, `repo:ota/docs/data-model.md`,
  `repo:ota/docs/scope.md`, `repo:ota/docs/security-review.md`, `repo:ota/docs/performance.md`
- Flows: `repo:ota/docs/flows/search-and-price.md`, `repo:ota/docs/flows/checkout-stripe.md`,
  `repo:ota/docs/flows/checkout-airline-card.md`, `repo:ota/docs/flows/ticketing-and-documents.md`,
  `repo:ota/docs/flows/change-and-cancel.md`, `repo:ota/docs/flows/my-bookings-and-guest-lookup.md`,
  `repo:ota/docs/flows/console-operations.md`, `repo:ota/docs/flows/amadeus-connection-and-tokens.md`,
  `repo:ota/docs/flows/tenant-provisioning-worker.md`
- Runbooks: `repo:ota/docs/runbooks/README.md`, `repo:ota/docs/runbooks/supplier-timeout-and-reconciliation.md`,
  `repo:ota/docs/runbooks/ticketing-failures.md`, `repo:ota/docs/runbooks/stripe-incidents.md`,
  `repo:ota/docs/runbooks/tenant-migration-failures.md`, `repo:ota/docs/runbooks/jwt-key-rotation.md`
- ADRs: `repo:ota/docs/adr/README.md` (OADR-0001 Amadeus client … OADR-0020), platform-wide
  `repo:docs/mvp/adr/0004-postgresql-schema-per-tenant.md`, `repo:docs/mvp/adr/0009-background-jobs-bullmq.md`,
  `repo:docs/mvp/adr/0011-payments-stripe-and-airline-card.md`; database conventions `repo:docs/velexis-sdk/db/README.md`
