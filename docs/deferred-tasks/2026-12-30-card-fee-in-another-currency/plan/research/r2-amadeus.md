# r2: Amadeus facts for the card-fee currency fix (repository at 2cec5e1d, read only)

Scope: TOPIC 2 of the plan task, the Amadeus facts. Sources: the specification files in `docs/amadeus-api/`, the
repository's code, fixtures, plans and records. Nothing in the repository was changed, no worktree was made, no
Amadeus, PKFare or Stripe host was called, the local secrets folder and the proof folders were not read.
Placeholders: `<OTA key>`, `<requestId>` (the `requestId` of the owner's 502 answer). Office ids, keys and real
domains are left out on purpose.

Marks: FACT (the file says exactly this), INFERENCE (follows from facts, not stated anywhere), NOT IN THE REPOSITORY.

## 1. Short answers

1. The fee's currency. FACT: `CreditCardFee` is `{brand, amount, currency, flightOfferId}`, `currency` a plain string
   with example `"USD"`, no description. NOT IN THE REPOSITORY: any sentence that says which currency the fee is in
   (the offer's price currency, the requested currency, the billing currency, the office's, the card's).
2. Can the request name a currency? FACT: no. Flight Offers Price takes only the query parameters `include` and
   `forceClass` and the body `data` (`type`, `flightOffers`, `payments`, `travelers`, `additionalInformation`). No
   `currencyCode` or similar exists in query, header or body. The only currencies in the request are inside the posted
   offers (`price.currency`, as searched).
3. The spec does separate two currencies. FACT: `price.billingCurrency` and `billedPrice.currency` are both
   "Currency of the payment. It may be different than the requested currency". The spec does not tie the card fee to
   either. FACT: the backend never reads `billedPrice` or `billingCurrency` (0 hits outside the generated types).
4. `data.payments`. FACT: at most 6 items; each item `brand` (enum `PaymentBrand`, 13 values), `binNumber` ("The first
   6 digits of the credit card", integer, pattern `[0-9]{6}`), `flightOfferIds` ("Id of the flightOffers to pay",
   1 to 6). Nothing is required; there is no currency, amount or card country. The repository posts one item: the
   hint's brand, `binNumber` only with a BIN (the Stripe page sends none), and every offer id of the priced offer.
5. Test environment. NOT IN THE REPOSITORY: any text on test-environment behaviour of card fees. The spec's `host` is
   the Enterprise test host, nothing more. No real Amadeus card-fee answer, and no recorded Amadeus fixture of any
   kind, is committed (7 fixtures, all `synthetic`, all EUR).
6. The search currency. FACT: the adapter always sends the search currency as `currencyCode` (SIMPLE and ADVANCED);
   the merge keeps only offers in that currency; the priced offer must stay in the stored currency; the card-fee query
   carries the priced offer row's currency. INFERENCE: since the owner's checkout exists in USD, Amadeus test answered
   both Flight Offers Search and Flight Offers Price with `price.currency` `USD`, and the card-fee answer kept the
   priced `grandTotal` (otherwise 409, not 502). So the price is in USD while the fee entry failed the USD check, or
   its amount was unreadable.
7. Earlier observations of Amadeus fees in another currency: NOT IN THE REPOSITORY. The only related text is the
   contract's ancillary note "currency-converted only if Amadeus returns another currency", which the code does not
   do (it drops such entries).
8. What settles it: one read of the stored `supplier_requests` row of the failed call (§7). It shows the fee entry
   next to the offer's `price.currency`, `billingCurrency` and `billedPrice` of the same answer.

## 2. Flight Offers Price v1, the file the repository holds

File: `docs/amadeus-api/FlightOffersPrice_v1_Version_1.15_swagger_specification.json` (swagger 2.0, `info.version`
`1.15.0`, `host` the Enterprise test host at line 49, `basePath` `/v1`, one path `/shopping/flight-offers/pricing`,
`operationId` `quoteAirOffers`).

### 2.1 The `include=credit-card-fees` parameter

- Line 300-311, query parameter `include`, `collectionFormat: csv`, enum `credit-card-fees`, `bags`,
  `other-services`, `detailed-fare-rules`. Its text: "**credit-card-fees** to get the credit card fee applied on the
  booking" (line 301).
- Line 316, query parameter `forceClass` (boolean, default false).
- There is no third query parameter. The operation's parameters are exactly `priceFlightOffersBody` (body),
  `include` and `forceClass` (read from `paths./shopping/flight-offers/pricing.post.parameters`). The generated type
  agrees: `query?: { include?: …; forceClass?: boolean }`, `header?: never`
  (`ota/backend/src/supply/adapters/amadeus/generated/flight-offers-price.ts` lines 2462-2478). The release note of
  1.10.0 says "Remove required parameter X-HTTP-Method-Override".

### 2.2 The answer: `included["credit-card-fees"]` and `CreditCardFee`

- Line 3449-3454: `included` → `credit-card-fees`: "Map of fee applied by credit card brand", `additionalProperties`
  `$ref CreditCardFee`. The map's keys are not described.
- Line 2174-2195, `CreditCardFee` (title `creditCardFee`, type object, no `required`):
  - `brand`: `$ref PaymentBrand`;
  - `amount`: `type: string`, `example: "1"` (no description, no pattern);
  - `currency`: `type: string`, `example: "USD"` (no description, no pattern);
  - `flightOfferId`: "Id of the flightOffer concerned by the credit card fee", string.
- Line 2196: `PaymentBrand`, "credit card brand": `VISA`, `AMERICAN_EXPRESS`, `MASTERCARD`, `VISA_ELECTRON`,
  `VISA_DEBIT`, `MASTERCARD_DEBIT`, `MAESTRO`, `DINERS`, `MASTERCARD_IXARIS`, `VISA_IXARIS`, `MASTERCARD_AIRPLUS`,
  `UATP_AIRPLUS`, `PYTON`.
- The operation's request and response examples carry no `payments` and no `credit-card-fees`. The word "credit"
  occurs only in the parameter text, the `payments` and `binNumber` texts, `CreditCardFee` and the `included` map.
- The same `CreditCardFee` schema is copied, unreferenced, into the Upsell, Order Management, Issue, Get Order by
  Record Locator and Availabilities files (no definition references it there). Only Flight Offers Price uses it.

### 2.3 The request: `data.payments`

`FlightOfferPricingIn` (around line 1960-2030), required `type` and `flightOffers`:

- `flightOffers`: 1 to 6 `FlightOffer`.
- `payments` (line 1979): "payment information for retrieve eventual credit card fees", array, `maxItems: 6`. Item
  `Payment` with:
  - `brand`: `PaymentBrand`;
  - `binNumber` (line 1990): "The first 6 digits of the credit card", `type: integer`, `example: 123456`,
    `pattern: [0-9]{6}`;
  - `flightOfferIds` (line 1996): "Id of the flightOffers to pay", array of strings, 1 to 6.
  - No member is required. No currency, amount, country or issuer member exists.
- `travelers` (at most 18) and `additionalInformation.fareRules`.

What the repository sends (FACT):

- `cardFeeRequest` (`ota/backend/src/supply/adapters/amadeus/card-fee-request.ts` lines 86-108): `data.type`
  `flight-offers-pricing`, `flightOffers` = the priced offer's confirmed offers verbatim from the stored pricing
  answer, one `payments` item `{brand: hint.brand, binNumber?: Number(hint.bin), flightOfferIds: all Amadeus offer
  ids}`, query `{include: ["credit-card-fees"], forceClass}`.
- `CardFees.prepare` builds the query with `payload: reply.flightOffers[index]` and `currency: row.currency`
  (`ota/backend/src/payments/card-fees.ts` lines 342-350).
- The Stripe card page sends `{ brand: brand.amadeus }` only, so no `binNumber` is posted (verify.md §1, citing
  `checkout-pay-card.js` lines 824-827 and `card-fee-request.ts` line 100).
- The storefront's own `flights.price` sends no card hints: `PRICE_INCLUDE = ["bags", "other-services",
  "detailed-fare-rules"]` (`ota/frontend/src/pages/offer.js` lines 59 and 591-592). So the priced offer holds no
  `creditCardFees`, `pricedOfferCardFee` returns `undefined` and every "Review total" sends the quote.

### 2.4 Currency text in the specification

Every schema member with "currenc" in its name or text (the examples left aside):

| Member | Line | Text |
|---|---|---|
| `Price.currency` | 729ff | `type: string`, example `USD`, no description |
| `Extended_Price.billingCurrency` | 828-829 | "Currency of the payment. It may be different than the requested currency. DEPRECATED. Please use billedPrice/currency." |
| `BilledPrice.currency` | 857-866 | "Currency of the payment. It may be different than the requested currency" |
| `BilledPrice.grandTotal` | 857ff | "Total amount expected by the airline provider in billingCurrency." |
| `FlightOffer.billedPrice` | 1354 | `$ref BilledPrice` (also on each traveller pricing, line 1439) |
| `CreditCardFee.currency` | 2174ff | `type: string`, example `USD`, no description |
| `ElementaryPrice.currencyCode` | 2294 | "Currency type of the fare." (answer only: bags, other services) |
| `FareRules.currency` | | "The currency of the penalties" |
| `Dictionaries.currencies` | | `CurrencyEntry` map |

- Release note 1.10.0: "Add BilledPrice model in Flight-Offer, which has currency and grandTotal attributes."
- FACT: none of these is a request parameter. "The requested currency" is not defined in this file; the only place a
  currency is requested is Flight Offers Search's `currencyCode` (§3).
- NOT IN THE REPOSITORY: whether `CreditCardFee.currency` follows `price.currency`, `billedPrice.currency`, the
  office, the point of sale or the card. INFERENCE (a hypothesis, not a fact): a payment-side amount in the billing
  currency would fit the wording "Currency of the payment", but nothing says so.

### 2.5 Fee type `FORM_OF_PAYMENT`

- `FeeType` (line 889-896): `TICKETING`, `FORM_OF_PAYMENT`, `SUPPLIER`. The answer example's `price.fees` has
  `{"amount": "0.00", "type": "FORM_OF_PAYMENT"}` and `"billingCurrency": "USD"`.
- The spec does not relate `price.fees[FORM_OF_PAYMENT]` to `credit-card-fees`. The Amadeus reader keeps such a fee
  in the offer's price (`offer-reader.ts` `parsePrice` lines 268-290; type map `FORM_OF_PAYMENT: "form_of_payment"`,
  `shopping/offers.mapper.ts` line 186). If the card fee were folded into `grandTotal`, the code would answer 409
  `PRICE_CHANGED` (`changedFares`), not 502.

### 2.6 Test-environment behaviour

- NOT IN THE REPOSITORY. The file's only test-related text is its `host` and the example `links` URLs. Nothing on test
  data, simulated fees, or which brands answer an entry.

## 3. Flight Offers Search: `currencyCode` as the repository sends it

Spec `docs/amadeus-api/FlightOffersSearch_v2_Version_1.0_swagger_specification.json` (`info.version` 2.17.0):

- GET query `currencyCode` (lines 184-190): "the preferred currency for the flight offers. Currency is specified in the
  ISO 4217 format, e.g. EUR for Euro", optional, pattern `[A-Z]{3}`.
- POST body `GetFlightOffersQuery.currencyCode` (lines 2013-2016): "The currency code, as defined in ISO 4217, to
  reflect the currency in which this amount is expressed."
- The same `billingCurrency` and `BilledPrice.currency` text: "Currency of the payment. It may be different than the
  requested currency" (lines 711-712 and 748).

The repository (FACT):

- The search currency is `requested ?? currencyHeader ?? settings.defaultCurrency`
  (`ota/backend/src/shopping/searches.service.ts` `prepare`, lines 406 and 412), checked against
  `reference.currencies` (at most 2 minor units).
- SIMPLE: `query["currencyCode"] = currency`, always (`ota/backend/src/supply/adapters/amadeus/search-request.ts`
  `simpleQuery`, line 141).
- ADVANCED: `currencyCode: query.currencyCode ?? currency` (`advancedBody`, line 217); `requestedCurrencyOf` makes the
  search currency the body's own when it has one (`shopping/offers.mapper.ts` lines 1106-1108), so the two are equal.
- The adapter declares `searchLimits.currencies: "any"` (`amadeus.adapter.ts` line 301; header lines 21-23: "the search
  checks the currency itself … not per source").

Does each later step keep that currency? (FACT)

| Step | Rule | Place |
|---|---|---|
| Merge | "an offer in another currency than the search's is dropped and counted for its source (`otherCurrency`)" | `supply/engine/merge.ts` header lines 7-9; filter line 397 |
| Stored offer | `currency: offer.price.currency` | `shopping/offers.mapper.ts` line 459 |
| Priced offer | `confirmedOffersOf` refuses an answer that "prices it in another currency" (`match.parsed.price.currency !== offer.currency`) | `supply/adapters/amadeus/priced-offer-reader.ts` lines 54-77 |
| Priced offer row | `currency: first.currency` (the stored offers') | `shopping/priced-offers.service.ts` line 655 |
| Card-fee query | `currency: row.currency` (priced offer row) | `payments/card-fees.ts` lines 331 and 349 |
| Card-fee answer | fare check only on `price.grandTotal`, not on its currency | `card-fee-request.ts` `changedFares` lines 68-83 |
| Card-fee entry | `text(fee["currency"]) !== currency` gives `undefined` (502), checked before the sum, so `"0.00"` in another currency also fails | `card-fee-request.ts` `quotedCardFee` line 59 |
| Priced-offer fee | `fee.amount.currency !== currency` gives `undefined` | `payments/card-fees.ts` `pricedOfferCardFee` line 167 |
| `billedPrice`, `billingCurrency` | never read | grep of `ota/backend/src`, `ota/frontend/src`, `ota/admin/src` outside `generated/`: 0 hits |

INFERENCE from these rows and the owner's payment (amount in USD): Amadeus test honoured `currencyCode=USD` for search
and pricing (`price.currency` `USD`), and the card-fee answer repeated the priced `grandTotal`. The 502 therefore
comes from the `CreditCardFee` entry: its `currency` is not `USD`, or its `amount` is not a plain decimal string.

The office (FACT):

- `quoteAirOffers` is office kind `shopping` (`supply/adapters/amadeus/limits.ts` lines 135-143). Its prepared request
  sets `officeId: connection.offices.queue` for the log and the row (`amadeus.client.ts` lines 1021-1027); verify.md §1
  confirms no office is sent for it.
- NOT IN THE REPOSITORY: any office currency. `platform.amadeus_offices` has no currency column
  (`platform/backend/migrations/platform/0002_add_mvp_platform_deltas.sql` lines 160-175); no doc mentions an office's
  currency or point-of-sale currency.
- The OBE-128 merged note records, for the lead's Enterprise test credentials on 2026-12-03, "the access-token request
  and a read-only search both answered HTTP 200, but no office id was given (the token answer's `guest_office_id` is
  empty)" (`ota/docs/plans/agent-tasks.md` line 4019). Which point of sale Amadeus uses for these office-less shopping
  calls is not recorded.

## 4. What the repository records about Amadeus card fees (earlier observations)

Searched: `credit-card-fees`, `creditCardFees`, `cardFee`, `card fee`, `card-fee`, with and near "currency", in
`docs/` (the specs aside) and `ota/docs/`, plus fixtures, golden files and tests.

- No earlier observation of an Amadeus fee in another currency exists. No Amadeus facts file exists
  (`ota/docs/suppliers/` holds only `pkfare-facts.md`).
- Fixtures: 7 under `tools/amadeus-stub/fixtures/`, all `"source": "synthetic"`, every money member in EUR.
  `flight-offers-price/credit-card-fees.json`: VISA 1.20, MASTERCARD 1.50, AMERICAN_EXPRESS 3.95, all EUR, offer 2
  (`fixtures/README.md` line 67).
- The stub: `creditCardFeesFor` answers one entry per posted brand and offer, `"0.00"` for an unlisted brand, and the
  fixture's currency for every entry, whatever the offer's currency
  (`tools/amadeus-stub/src/handlers/pricing.ts` lines 190-216; README line 199). The stub never reads `currencyCode`
  (no hit in `tools/amadeus-stub/src/` outside `pricing.ts`), so a USD search on the stub returns EUR offers, which the
  merge drops: the stub cannot reproduce a USD checkout today.
- Golden files: `ota/backend/test/supply/golden/price/*.json` are EUR only; `card-hints-and-travelers.json` has VISA
  1.20 EUR.
- Tests in another currency: only the 502 cases, a USD entry against an EUR checkout
  (`card-fee-request.test.ts` line 35; `card-fee-call.test.ts` lines 147-158). No integration test of card fees uses
  USD.
- Tasks that would record real answers: OBE-027 step 1 records "search, price, upsell and the error cases" and asks
  about queue 50 (`agent-tasks.md` lines 606-617); it has no Status line and names no card-fee call. The OBE-128 proof
  on the real test environment "did not run" (line 4019).
- The recorder cannot run on the owner's VM: it "refuses to start when `CI` is set … and, like the stub, when
  `APP_ENV` or `NODE_ENV` is `production`" (`tools/amadeus-stub/README.md` lines 66-68). It is a developer's step with
  the developer's own test credentials.
- One related contract sentence, for extras, not card fees: "Ancillary selling price = Amadeus price
  (`included.*.price`, currency-converted only if Amadeus returns another currency)"
  (`docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml` lines 5639-5640, `getPricedOfferAncillaries`). The
  code converts nothing: `elementaryAmount` returns `undefined` when `currencyCode !== currency`
  (`shopping/priced-offers.mapper.ts` lines 809-812). The contract text and the code disagree; the text shows the
  authors expected Amadeus could answer `included` amounts in another currency.
- The contract's `CreditCardFee` of a priced offer is `{brand, amount: Money, offerId}`; `creditCardFeesOf` keeps an
  entry in any valid ISO currency (`priced-offers.mapper.ts` lines 751-777;
  `velexis-ota-booking-api.openapi.yaml` lines 28461-28478). So a `flights.price` with `payments` hints would show the
  fee's own currency to an API client (§7.3).

## 5. Decisions and records that constrain the fix (exact text)

`docs/mvp/decisions.md` (77 lines): no row on currencies, conversion or card fees (`grep -i currenc` finds nothing).
Line 32, "Customer payments": "**Two methods.** (a) **Stripe**: online card payment with 3-D Secure. (b) **Credit card
passed to the airline through Amadeus** …". It does not decide the fee's currency.

1. OADR-0005 point 6 (`ota/docs/adr/0005-markup-and-fee-engine.md` line 26): "**Currency.** A fixed amount is applied
   only when `fixed_currency` (or `fee_rules.currency`) equals the offer currency; otherwise the rule's fixed part is
   skipped and the percentage part (if any) still applies. The OTA admin warns about rules whose fixed currency
   differs from the default currency. No FX conversion in the MVP."
2. OADR-0005 point 7, its table row (line 34): "| Card brand known (`checkout.updatePayment`) | Amadeus credit-card fee
   + `payment_card` rules matching `cardBrands` |".
3. OADR-0005 point 2 (line 15): "**Inputs** are taken from the Amadeus offer: net total and base, taxes, currency, …".
4. Multi-supplier plan §4.1 (`docs/mvp/plans/multi-supplier-plan.md` line 281): "One currency per search and no
   conversion: a source that cannot quote it is skipped." Built as the merge's step 1 (`merge.ts` header lines 7-9:
   "One currency, no conversion: an offer in another currency than the search's is dropped …"). The rule is the plan's
   text; the file's own proposals (its settings and names) were accepted with the owner's goes for waves 76 and 77
   (`merge.ts` header lines 24-36).
5. ADR-0030 item 1 (`docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md` line 19), decided (owner,
   2026-11-24): "I want to use suppliers as an adapter, so that the booking flow is agnostic to the supplier. I need a
   common interface, which works independently and an adapter which implements the interfaces." Item 4 (line 22): "The
   flow for all of the suppliers should remain the same."
6. OADR-0019 item 9 (`ota/docs/adr/0019-supplier-ingestion-engine-and-adapters.md` line 23), accepted with the go for
   wave 71: "An adapter declares what it can do … The flow skips a step whose capability is missing and never tests a
   supplier's name." With items 5 and 6: the reading of an Amadeus fee entry belongs in the adapter
   (`card-fee-request.ts`), not in `payments/`.
7. The accepted adapter proposal (`ota/backend/src/supply/adapters/amadeus/amadeus.adapter.ts` lines 214-222): "an
   entry of the brand in another currency or form `unavailable` with today's `502 SUPPLIER_ERROR`" and "Proposed
   (lead) … a moved fare as `refused` and an unreadable fee as `unavailable`, and `cardFeeQuote: true` with the code
   behind it. 2026-12-02: accepted with the owner's go for wave 79."
8. The OBE-038 text in `ota/backend/src/payments/card-fees.ts` lines 12-13: "An answer in another currency cannot be
   used (`502 SUPPLIER_ERROR`)." The OBE-131 paragraph (lines 19-41) keeps "today's" answers and was accepted with the
   owner's go for wave 79 (line 41).
9. The OTA-merchant form of payment: OADR-0010 point 7 (`ota/docs/adr/0010-stripe-gateway-and-payment-webhooks.md`
   line 64): "… it is not forwarded to Amadeus (the OTA-merchant model uses `other` forms of payment)." Code:
   `ORDER_FORM_OF_PAYMENT: OtherPaymentMethod = "ACCOUNT"`, "the OTA settles with the airline on its account"
   (`create-order-request.ts` lines 38-43). The spec describes the fee as "the credit card fee applied on the booking"
   (§2.1). Whether an airline applies it to an order paid on account is NOT IN THE REPOSITORY (open point O6).

## 6. What the repository cannot settle

- Which of the three failing conditions fired: currency not `USD`, `amount` not a string, or `amount` not a plain
  decimal (`quotedCardFee` line 59).
- The currency Amadeus test uses for `CreditCardFee`, and whether it equals `price.currency`, `billingCurrency`,
  `billedPrice.currency`, an office or point-of-sale currency, or the card's.
- Whether Amadeus test lists an entry for every posted brand (the stub's design assumes so), and whether the amount is
  usually `"0.00"` there.
- Whether the answer can list the same brand and offer twice, in two currencies (the code stops at the first unusable
  entry, verify.md missing point 8).
- Whether live Amadeus behaves like test, or differs by carrier, route, office or card.
- Whether a BIN changes the answer (none is posted today).

## 7. What one recording on the owner's VM would settle

### 7.1 The stored row of the failed call

FACT basis: the card-fee call stores the whole redacted answer (`amadeus.client.ts` lines 751-759; verify.md §8); the
row's `request_id` is the error JSON's `requestId`; `request_body` is `{data: …}`; brands, amounts and currencies are
not redacted (`packages/logger/src/redact-payload.ts`); a body over 64 KB is replaced by a preview (`truncated`).
Columns per `ota/backend/migrations/tenant/0001_baseline.sql` lines 1082-1107. Access `sudo -u postgres psql -d
velexis` (`deploy/README.md` line 141). Read-only; `office_id` is left out on purpose. Not run here (no database).

```sql
SELECT created_at, operation, http_status, outcome, truncated,
       request_body->'data'->'payments'                                       AS posted_payments,
       response_body->'included'->'credit-card-fees'                          AS fees,
       response_body->'data'->'flightOffers'->0->'price'->>'currency'         AS offer_currency,
       response_body->'data'->'flightOffers'->0->'price'->>'grandTotal'       AS offer_grand_total,
       response_body->'data'->'flightOffers'->0->'price'->>'billingCurrency'  AS billing_currency,
       response_body->'data'->'flightOffers'->0->'billedPrice'                AS billed_price,
       response_body->'data'->'flightOffers'->0->'price'->'fees'              AS price_fees,
       response_body->'warnings'                                              AS warnings
FROM tenant_<OTA key>.supplier_requests
WHERE request_id = '<requestId>'
  AND amadeus_operation_id = 'quoteAirOffers';
```

Optional second read, every call of the same search (the requested currency of the search, and the billing currency
of the earlier pricing without card hints; a search answer may be `truncated`, then its price is empty):

```sql
SELECT created_at, operation, amadeus_operation_id, http_status, outcome, truncated,
       request_body->>'currencyCode'                                          AS requested_currency,
       COALESCE(response_body->'data'->'flightOffers'->0->'price',
                response_body->'data'->0->'price')                            AS first_price,
       COALESCE(response_body->'data'->'flightOffers'->0->'billedPrice',
                response_body->'data'->0->'billedPrice')                      AS first_billed_price
FROM tenant_<OTA key>.supplier_requests
WHERE search_id = (SELECT search_id FROM tenant_<OTA key>.supplier_requests
                   WHERE request_id = '<requestId>' AND amadeus_operation_id = 'quoteAirOffers' LIMIT 1)
ORDER BY created_at;
```

### 7.2 What each result would settle

| What the row shows | Settles | Fix direction it points to (for the lead and owner, not chosen here) |
|---|---|---|
| `fees` has the brand's entry with `currency` ≠ `USD`, amount `"0.00"` | the cause is the currency of a zero fee | a zero fee needs no conversion; "no entry" already costs 0 (`card-fees.ts` lines 10-11) |
| same, amount > 0 | the cause is a non-zero fee in another currency | OADR-0005 point 6 forbids conversion; needs an owner decision (refuse, drop, sell in that currency, or another rule) |
| entry `currency` equals `billing_currency` or `billed_price.currency`, both ≠ `USD` | the fee follows the billing currency, at least on test for this office-less call | a fix could read the billed currency; still no conversion source in the repository |
| entry `currency` is `USD`, amount not a plain decimal (`"1,20"`, a letter, a number type) | the cause is the amount's form | a reader change in `card-fee-request.ts` only |
| no `credit-card-fees`, or no entry of the brand | contradicts the 502 (that gives 0) | look for another source of the message (there is none, verify.md §1) |
| `truncated` true | nothing; the body is a preview | the next try needs the log lines of verify.md §8 and a new read |
| `posted_payments` | which brand was posted (and that no `binNumber` was) | none |
| `first_price.currency` `USD` and `requested_currency` `USD` | Amadeus honoured `currencyCode` | none |

### 7.3 What one recording would not settle

- Other brands: only the posted brand is in the answer. Each extra "Review total" with another brand stores its own
  row (verify.md missing point 3 lists the brand tries), so a few tries give a few rows.
- Other carriers, routes, dates, live behaviour, a BIN's effect: one row is one answer.
- Another way to see the fee's currency on the VM, per the contract and not run: `flights.price` with `payments:
  [{brand}]` answers `creditCardFees[].amount.currency` (§4). It is a new Amadeus call made by the owner's OTA, so it is
  the owner's step.

## 8. Facts the fix's tests will meet

- The stub answers every card fee in the fixture's currency (EUR) and ignores `currencyCode`; testing a USD checkout
  end to end needs a stub change or a fixture in USD, or unit tests with a hand-written answer
  (`card-fee-request.test.ts`, `card-fee-call.test.ts` already build such answers).
- A recorded Amadeus answer would be the first `recorded` fixture; the recorder is developer-only and refuses
  `APP_ENV=production`.
- `pricedOfferCardFee` (`card-fees.ts` lines 157-173) applies the same strict rule as `quotedCardFee`; a fix of one
  without the other leaves the two paths different (the storefront never takes the priced-offer path today, §2.3).

## 9. Open (needs the owner, or a recording)

- O1. Which condition fired, and the fee entry's currency and amount: only the row of §7.1 shows it. Running it is the
  owner's step on the VM.
- O2. Whether the fee follows the billing currency (`billedPrice.currency`): the spec does not say; §7.1 shows one case.
- O3. Whether Amadeus test lists an entry for every posted brand, and whether test fees are zero.
- O4. Whether live Amadeus behaves like test.
- O5. What a fee in another currency should do, given OADR-0005 point 6 "No FX conversion in the MVP" and the accepted
  wave-79 behaviour (502): an owner decision, not answered here.
- O6. Whether the Amadeus card fee applies at all to a Stripe-collected booking whose Amadeus form of payment is
  `ACCOUNT` (OADR-0010 point 7; OADR-0005 point 7 orders it charged): not in the repository; a question for the owner
  and possibly Amadeus support.
- O7. The contract's ancillary sentence "currency-converted only if Amadeus returns another currency" disagrees with
  the code and with OADR-0005 point 6; whether to correct it is outside this fix unless the owner says otherwise.
- O8. Who records a real Amadeus card-fee answer for the stub, with whose test credentials (OBE-027's credentials
  question; the OBE-128 note says whose credentials they are "stays open").
