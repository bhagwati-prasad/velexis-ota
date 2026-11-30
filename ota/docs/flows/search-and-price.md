# Flow: search and price

This flow covers what a traveller does on the hosted storefront before checkout: the storefront loads its configuration, the traveller searches, filters and sorts results, opens an offer, optionally picks a branded fare, and prices the chosen offer with its bags and services and fare rules. It is milestone **M2**. The backend stores every search and offer with selling prices from the markup and fee engine, and hands out short-lived capability ids (`srch_`, `off_`, `prc_`) that the next steps use.

Related: [`../architecture.md`](../architecture.md), [OADR-0002](../adr/0002-offer-and-priced-offer-caching.md) (caching and expiry), [OADR-0005](../adr/0005-markup-and-fee-engine.md) (markups and fees), [OADR-0001](../adr/0001-amadeus-client-design.md) (Amadeus client), [SDK guide B2](../../../docs/velexis-sdk/sdk/docs/B2.md), contract operations `flights.*` in the [OpenAPI document](../../../docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml).

## 1. Sequence

```mermaid
sequenceDiagram
  autonumber
  actor T as Traveller
  participant B as Storefront page + SDK (cookie mode)
  participant C as Caddy (acme.ota.example.com)
  participant O as OTA API
  participant R as Redis
  participant D as tenant_acme
  participant A as Amadeus

  T->>C: GET /search.html with the search form fields
  B->>O: storefront.get (via /api, edge headers added by Caddy)
  O->>R: host + tenant cache (miss: platform read-only)
  O->>R: t:{id}:test:sf:und, the default locale (miss: storefront_settings + platform data)
  O-->>B: config (branding, currencies, features, payment config) + Set-Cookie __Host-vx_csrf
  B->>O: flights.search {mode: simple, …} (X-CSRF-Token)
  O->>R: rate limits (IP, Amadeus buckets), search single flight
  O->>A: Flight Offers Search (GET or POST + X-HTTP-Method-Override)
  O->>D: T: flight_searches, flight_offers (net + markup + fees → selling), supplier_requests
  O-->>B: srch_… with first page, facets, highlights
  B->>O: flights.listResults (filters, sort, cursor)
  O->>D: SQL on summary columns (no Amadeus call)
  T->>B: opens an offer
  B->>O: flights.getOffer {offerId}
  opt branded fares enabled
    B->>O: flights.upsell {offerId}
    O->>A: Branded Fares Upsell
    O->>D: offer_upsells, upsold flight_offers (origin upsell)
  end
  B->>O: flights.price {offerIds, include: [bags, other-services, detailed-fare-rules]}
  O->>A: Flight Offers Price
  O->>D: priced_offers (net, markup, fees, selling, booking requirements, expires_at)
  O-->>B: prc_… with price breakdown, requirements, ancillary catalogue
  B->>O: flights.getAncillaries / flights.getFareRules {pricedOfferId}
  O->>D: from priced_offers.response (Amadeus only if not included yet)
```

## 2. Steps

1. **Bootstrap.** Every page calls `storefront.get` once and caches it in `sessionStorage` for 5 minutes. In edge mode the response also sets the CSRF cookie that the SDK copies into `X-CSRF-Token` on POSTs ([OADR-0006](../adr/0006-storefront-cookie-sessions-and-csrf.md)). The test environment shows a permanent "Test mode" banner.
2. **Search.** The search form is a real `GET` form; the page script turns it into `flights.search` with `mode: simple` (one-way and return) or `advanced` (multi-city). Defaults come from `storefront_settings.search_defaults` and the connection's sources. Currency: body → `X-Currency` → default currency.
3. **Amadeus call.** The client resolves the tenant's connection and offices, takes tokens from both buckets, calls Flight Offers Search with a 30 s timeout and writes one `supplier_requests` row ([`amadeus-connection-and-tokens.md`](amadeus-connection-and-tokens.md)).

   *2026-11-29 (OBE-115):* `flights.search` runs through the ingestion engine (`src/supply/engine/`, [OADR-0019](../adr/0019-supplier-ingestion-engine-and-adapters.md)); `SearchesService` imports nothing from an adapter. The engine first prepares the search (`prepareSearch`): it reads the supply registry and runs the pure `prepare` of each source's adapter, the sources that are not on included. For Amadeus that is `buildAmadeusSearch`, moved unchanged into `src/supply/adapters/amadeus/search-request.ts`, so a request it refuses answers the same code, path and message as before, and the stored `amadeus_request` and the single-flight key do not change ([OADR-0002](../adr/0002-offer-and-priced-offer-caching.md) point 2). It then sends every source that is on at once, each within its own deadline: the one its adapter declares (for Amadeus the client's timeout of the operation, 30 s), else 30 s. At the deadline the engine aborts the call and answers `timed_out` with `504 SUPPLIER_TIMEOUT`; the Amadeus client stops the request there and sends no retry. A search fails only when no called source answers (`ok` or `empty`): it then answers the first failing source's error (with one source, the error of before), and `424 SUPPLIER_NOT_CONFIGURED` when no source was called, as for a tenant without an active connection. The transaction that completes or fails the search writes one `flight_search_sources` row per source the engine called or skipped: its supplier, no supply id yet (OBE-147), the outcome (`ok`, `empty`, `failed`, `timed_out`, or `skipped` with its reason), the offers received, kept and dropped, and the time the engine waited for it; a tenant without an active connection has no source and gets no row. Each offer is stored under the source that answered it, and no hook handler is bound yet, so the stored price is the one the source answered. No answer changes. Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it: the deadline the adapter declares and the 30 s without one, the first failing source's error, the preparation of the sources that are not on, no row for a registry entry that is not on, and `duration_ms` as the engine's wait. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").

   *2026-11-30 (OBE-116):* the engine merges the sources' answers at the post-merge point, before the post-merge hooks (`src/supply/engine/merge.ts`). One currency per search, and nothing is converted: a source whose adapter declares currencies (`searchLimits.currencies`) without the search's currency is not prepared and not called, and answers `skipped` with the reason `currency`, which its `flight_search_sources` row stores; an offer in another currency is dropped in the merge and counted for its source (before, `SearchesService` dropped it while storing). The merged list holds at most the search's limit: what the search asks for (`max` of SIMPLE, `searchCriteria.maxFlightOffers` of ADVANCED), bounded by the storefront limit in customer scope and by 250 in console scope, or that bound when the search names none (`mergeLimitOf` of `searches.service.ts`, the rule of the adapter's request). The limit is shared equally among the sources that answered (`ok` or `empty`), the remainder to the first in the registry's order; a source with fewer offers than its share keeps them all, and the rest of the limit is divided again among the sources that still have offers. Inside a source the order of its answer decides which offers it keeps; the merged list holds the sources one after the other in the registry's order, and the merge adds no order across sources. A source that failed, timed out or was skipped gets no share. The shares are a settings object of the engine with its defaults in code (equal shares; no table, no API member, no environment variable). With one source the merged list is the source's list cut at the limit, the number the adapter's request asks the source for (`max` or `maxFlightOffers`): an answer of no more offers than asked keeps all of them, as before (`search.int.test.ts` and the golden search pass unchanged). The source's row keeps OBE-115's counts: the offers received (its answer), kept (stored) and dropped (the rest, an offer in another currency or beyond the source's share included). Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it: the skip for the currency before `prepare`, how the rest of a short source's share is divided with three sources or more, the merge before the post-merge hooks, and the reading of a `maxFlightOffers` that is not a whole number of at least 1 (its whole part, or none below 1). The equal shares (the half of the plan's assumption A17 that this task builds) and the settings object with its defaults in code: Proposed (lead); accepted with the owner's go for wave 76 on 2026-11-30 (ADR-0030 item 26).

4. **Pricing and storage.** For each offer the engine picks the markup rule and fee rules, computes the selling amounts with `decimal.js`, and the backend inserts `flight_offers` rows with summary columns for filters (stops, carriers, times, duration, cabin, bags, refundability, branded fares). Customer scope sees selling prices only ([OADR-0005](../adr/0005-markup-and-fee-engine.md)).
5. **Results.** `flights.listResults` filters and sorts in SQL within the search (max 250 offers). Nothing is sent to Amadeus.
6. **Offer and upsell.** `flights.getOffer` reads the stored offer. `flights.upsell` calls Branded Fares Upsell and stores the brand alternatives as new offers (`origin = 'upsell'`).

   *2026-11-30 (OBE-121):* upsell is a capability of a supply source (`upsell` in its adapter's declaration, `src/supply/interface/capabilities.ts`, from the plan's key E2-14), and flights.upsell goes through the ingestion engine ([OADR-0019](../adr/0019-supplier-ingestion-engine-and-adapters.md) items 8, 9 and 14); `UpsellService` imports nothing from an adapter and tests no supplier's name. The storefront feature check stays first; after the reads and checks of the offers, the service asks the capability of the base offer's source, routed by the base offer's row (a row without a known source is refused, `unknown-source-refused`). Without the capability the upsell is skipped: no adapter call and no `supplier_requests` row; an `offer_upsells` row with the status `no_upsell` and no request (`amadeus_request` NULL, nullable since OBE-113) is stored, and the answer is today's `no_upsell`, an `UpsellResult` without alternatives. With the capability, the request is the source adapter's pure step (for Amadeus today's `buildUpsellRequest`, moved unchanged into `src/supply/adapters/amadeus/upsell-request.ts`), so a request it refuses answers as before and an identical request is answered again from `offer_upsells` as before; the call is the engine's Upsell, which answers the outcome set of the row "Price, extras" and runs the pre-action and post-action hooks of the Price row (the lead's ruling S14, its upsell sentence, accepted with the owner's go for wave 76): a hook may refuse the upsell or adjust the price of the offers it stores, and a failing hook fails the upsell closed with `503 SERVICE_UNAVAILABLE`, as it fails Price, and nothing is stored. No handler is bound yet, so for Amadeus the request, the call (Branded Fares Upsell, its `supplier_requests` row linked to the search), the stored rows and the answers do not change; an outcome other than `priced` answers the client's error as before (`409 SOLD_OUT` for error 34651). Since OBE-146 a call of a source that does not sell is refused at the call, as Price is; the upsell adds no refusal of its own. Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it: the capability asked after the reads and checks of the offers (a card hint is not checked for a source without it), the skipped upsell's row, which nothing answers again, the upsold offers stored under the base offer's source, and no refusal of the upsell's own for a source that does not sell (the block's note of 2026-11-30).
7. **Price.** `flights.price` calls Flight Offers Price with the chosen offers (up to 6) and the `include` flags. A price different from the offer sets `price_changed` and returns the new price; the storefront shows it before checkout. The priced offer expires at `min(now + offer_ttl_minutes, lastTicketingDate)` ([OADR-0002](../adr/0002-offer-and-priced-offer-caching.md)).

   *2026-11-29 (OBE-119):* a pricing answer, fresh or stored in `priced_offers.response`, is read by the priced-offer reader of the priced offer's supplier (`src/supply/readers/` `pricedOfferReaderOf`; the Amadeus one is the adapter's `priced-offer-reader.ts`), and the offers of a priced offer are matched by their supplier offer reference, which for an Amadeus offer is its Amadeus offer id. The pricing snapshot stored beside the answer (`response.velexis`, [OADR-0005](../adr/0005-markup-and-fee-engine.md) point 8) has two versions. Version 1 names each offer by its Amadeus offer id (`amadeusOfferId`); version 2 names each offer entry, and keys the fare-rules load of flights.getFareRules, by the supplier offer reference (`supplierOfferRef`). Every reader reads both alike and refuses any other version (`500 INTERNAL_ERROR`); a stored answer is never rewritten. This release still writes version 1, the child priced offer of checkout.setAncillaries and of a re-price included: version 2 is read, not written yet, and OBE-162 writes it first, in a later release. No answer changes.

   *2026-11-29 (OBE-120):* the three calls of Flight Offers Price (flights.price, the re-price of checkout.complete and the later loads of flights.getAncillaries and flights.getFareRules) go through the ingestion engine's Price action (`src/supply/engine/` `SupplyEngine.price`) to the source their rows name: the offers' `supplier` for flights.price, the priced offer's own for a re-price or a load. A row whose supplier has no adapter is refused before any call (`unknown-source-refused`, an internal error: `500 INTERNAL_ERROR`). The engine runs the hooks of Price (none is bound yet) and the Amadeus adapter's price call (`price-call.ts`) builds the request as before (`buildPricingRequest`, now in the adapter's `price-request.ts`), sends it and answers an outcome that keeps today's error: `priced` is stored as before; `sold_out` is `409 SOLD_OUT` (for a load `410 OFFER_EXPIRED`); `refused` is the request's `422 OFFER_COMBINATION_INVALID` or `400 VALIDATION_FAILED`, or a client error of the request; `unavailable` is the client's `5xx` or `429 RATE_LIMITED`, or `502 SUPPLIER_ERROR` for an answer that does not confirm the offers, which a load now answers too instead of storing it. Before any call, flights.price also refuses offers of more than one supply source of one search: `422 OFFER_COMBINATION_INVALID` with `details.reason` `different_source`, checked after `different_search` by the rows' `supplier`. With no hook bound nothing adjusts a price, so every stored answer and amount is the supplier's, as before. Price gets no deadline of its own: the client's timeout of Flight Offers Price applies, as before. Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it: the load's `502 SUPPLIER_ERROR`, the order of the two checks, the refusal's message and no deadline of Price's own. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").
8. **Extras and rules.** Bags and other services come from the priced offer's `included` data; detailed fare rules likewise. They are shown in the price summary; selection happens in checkout (`checkout.setAncillaries`, M3).

## 3. Failure handling

| Situation | Answer | Storefront shows |
|---|---|---|
| No offers | `201` with zero offers | "No flights found" with suggestions |
| Amadeus timeout (30 s) or `5xx` | `504 SUPPLIER_TIMEOUT` / `503 SUPPLIER_UNAVAILABLE`; the search row is `failed` | Retry button |
| Shared-quota bucket empty | `429 RATE_LIMITED` with `Retry-After` | "Busy, try again in a few seconds" |
| No active Amadeus connection | `424 SUPPLIER_NOT_CONFIGURED` | Maintenance message |
| Results older than their TTL | `410 SEARCH_EXPIRED` / `OFFER_EXPIRED` | Search again (the form is pre-filled) |
| Price changed at pricing | `200` with `priceChanged: true` and old and new totals | Price change notice |
| Offers from different searches priced together | `422 OFFER_COMBINATION_INVALID` | Not reachable from the storefront UI |
| Offers of different supply sources priced together (OBE-120) | `422 OFFER_COMBINATION_INVALID` with `details.reason` `different_source`, before any supplier call | Not reachable from the storefront UI |
| `resultOptions.async: true` | `403 FEATURE_DISABLED` (MVP is synchronous) | — |
| Missing or wrong CSRF header | `403 CSRF_TOKEN_INVALID` | The SDK reloads `storefront.get` once and retries |

## 4. Tables and data

| Table | Written | Read |
|---|---|---|
| `storefront_settings` | — | bootstrap, defaults, TTLs |
| `markup_rules`, `fee_rules` | — | pricing engine |
| `flight_searches`, `flight_offers`, `offer_upsells`, `priced_offers` | search, upsell, price | results, offer, ancillaries, fare rules |
| `supplier_requests` | every Amadeus call | console diagnostics |
| `reference.*` | — | dictionaries, autocomplete (`reference.locations.search`) |
| Platform: `tenants`, `tenant_domains`, `supplier_connections`, `amadeus_accounts`, `payment_provider_connections` | — | tenant, connection, payment config (cached) |

## 5. SDK methods

`storefront.get`, `reference.locations.search`, `reference.airports.get`, `reference.airlines.list`, `reference.airlines.get`, `reference.countries.list`, `reference.currencies.list`, `flights.search`, `flights.getSearch`, `flights.listResults`, `flights.getOffer`, `flights.upsell`, `flights.price`, `flights.getPricedOffer`, `flights.getAncillaries`, `flights.getFareRules`.

## 6. Tests

- Integration against the Amadeus stub: search simple and advanced, results filters, upsell, price with each `include`, price changed (`X-Stub-Scenario: price-changed`), timeout, `5xx`.
- Price through the engine (OBE-120): `test/integration/supply/price-engine.int.test.ts` covers each outcome of Price (`priced`, `sold_out`, `refused`, `unavailable`), the re-price, a load and the `different_source` refusal against the stub; `priced-offers.service.test.ts` prices offers of two fake sources and gets the refusal without an adapter call.
- Selling prices: no net amount in any customer-scope response (JSON walk asserting no `net*` field and `amadeus.price` rewritten).
- Expiry: a search past `expires_at` answers `410`; the purge job removes it unless a checkout references one of its priced offers.
- Tenant isolation: tenant B cannot read tenant A's `srch_`, `off_` or `prc_` ids (`404`).
