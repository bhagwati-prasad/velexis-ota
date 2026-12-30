# R3: every code and test site a card-fee currency fix would touch (repository at 2cec5e1d, read only)

Nothing in the repository was changed, no worktree was made, no test was run (a map needs none). No Amadeus, PKFare or
Stripe host was called. The local secrets folder and the proof folders were not read. Line numbers are at 2cec5e1d.

## 0. Short answer

- **The rule lives in two pure functions.**
  - `quotedCardFee` (`ota/backend/src/supply/adapters/amadeus/card-fee-request.ts` lines 41-65; the test at line 59).
    Its only caller is `AmadeusCardFeeCall.send` (`card-fee-call.ts` lines 71-84).
  - `pricedOfferCardFee` (`ota/backend/src/payments/card-fees.ts` lines 157-173, the test at line 167). Its only caller
    is `CardFees.prepare` (line 334).
  - The 502 text itself is in one place: `card-fee-call.ts` line 81.
- **Everything else carries it.**
  - `CardFees.quote` throws any outcome but `priced` (line 388-390).
  - Its three callers are in `PaymentsService`:
    - `create` (line 495);
    - `createAirlineCard` (line 920);
    - `update` (line 1219).
  - The interface says it in words: `CardFeeQuery.currency`, "a fee in another one cannot be used"
    (`supply/interface/adapter.ts` line 1275).
- **The live contract is `ota/backend/openapi/velexis-ota-booking-api.openapi.yaml`.**
  - It is not the `docs/velexis-sdk/` copy that report A cited. ADR-0006 line 18 freezes that copy.
  - updatePayment is at lines 8095-8260. Its text "Amadeus errors / timeouts → `502` / `503` / `504` (nothing changed,
    retry)" is at line 8128.
  - The text has no word on currency. A fix that only changes when a fee is usable needs no contract change. A new
    reason, code or completion refusal does.
- **Tests that pin today's currency rule.** There are exactly five unit assertions in three files:
  - `card-fee-request.test.ts` line 35;
  - `card-fee-call.test.ts` lines 138-145 and 147-158;
  - `card-fees.test.ts` lines 125 and 386-408.
  - No integration, golden or E2E test asserts the currency 502 (grep). Every one of them runs in EUR against the stub's
    EUR fees.
- **Option F has the widest test reach: checkout.complete requiring a quoted fee.** 20 integration test files (grep,
  §4.3) create a Stripe card payment and complete a checkout; 12 of them never send a card hint at all. The booking
  golden files would gain a Flight Offers Price row.
- **Two traps for F:**
  1. The gateway maps every Stripe `visa` to `VISA` (`stripe.gateway.ts` lines 283-293). A payment quoted as
     `VISA_DEBIT` (accepted-brands mapping, verify.md correction 2) would fail a strict brand-equality check.
  2. A PKFare source declares no card-fee quote (`pkfare.adapter.ts` line 102). It needs a rule of its own.
- **The PCI pack cites these files by line.** The links are `payments.service.ts:565`,
  `booking-orchestrator.service.ts:876/1124/2280`, `amadeus.adapter.ts:308`, `supply-engine.ts:1705`,
  `fake-adapter.ts:214`, `create-payment.int.test.ts:1204`, `supply-engine.test.ts:2556`,
  `booking-orchestrator.service.test.ts:2365` and `checkout-pay-airline.js:432/977/1053/1259`. An edit above a cited
  line moves it: run `node tools/ci/fix-pci-refs.mjs`.
- **The deploy guides do not move.** `deploy/gcp-deployment/index.html` cites none of the code files: its only cites
  near this area are ADR-0030 line 46 and OADR-0010 line 45. `gcp-minimal.html` cites `i18n.js`, `checkout-stripe.md`
  and OADR-0010 as whole files, with no lines, so nothing there moves.

## 1. The options this map is written for (working letters)

The computed brief names "option A, B, C, D, E or F" without defining them, and no other file of
`support2/` (in this task's folder) defines them for the card fee. This report uses the letters below. If the
lead's letters differ, map them. F is independent and combines with any of A-E.

| Letter | What it does | Exists today? |
|---|---|---|
| **A** "zero is zero" | A matching entry whose amount is a decimal equal to 0 counts as 0 whatever its currency. A non-zero entry in another currency still answers `unavailable` (502). | No |
| **B** "skip and warn" | An entry of the brand in another currency is left out, as a brand with no entry is. The supplier fee is 0, with a warning (log line, `cardFeeSource` value). Sub-choice: the airline-card (`net`) path keeps the 502 or not (see §2, OADR-0004). | No |
| **C** "convert" | The fee is converted into the checkout currency with an exchange rate. | No FX source exists. A grep for `exchange_rate`, `fx_rate`, `exchangeRate` or `fxRate` in `ota/backend/src`, the migrations and `docs/velexis-sdk/db` finds nothing. `reference.currencies` gives minor units only. |
| **D** "fail closed, say so" | Keep refusing, but with a distinct, final, actionable answer. For example `422 UNPROCESSABLE` with a new `details.reason` (such as `card_fee_unavailable`), or `502 SUPPLIER_ERROR` with a reason. The storefront then shows "try another card" and no futile "Try again". | No |
| **E** "a switch" | An OTA setting (`storefront_settings`) or an environment variable turns an unusable supplier fee into 0, or skips the quote. | No (verify.md §5: "no platform-admin, env or per-source switch for the card fee exists"; no `CARD_FEE` in `config.ts`) |
| **F** "completion requires the quote" | `checkout.complete` refuses a Stripe card payment whose supplier card fee was never quoted for the card it was confirmed with, as `checkAirlinePayment` already does for the airline card (`card_changed`). | Only for the airline card (`booking-orchestrator.service.ts` lines 1274-1282) |

One fix does not exist and is not lettered: asking Amadeus for the fee in the checkout currency. Flight Offers Price
takes only `priceFlightOffersBody` (body), `include` (query) and `forceClass` (query)
(`docs/amadeus-api/FlightOffersPrice_v1_Version_1.15_swagger_specification.json`, path
`/shopping/flight-offers/pricing`). `currencyCode` occurs once in that file, in the `ElementaryPrice` definition, never
as a request parameter. The search already sends the selling currency: `search-request.ts` line 141,
`query["currencyCode"] = currency`.

## 2. Decisions and records that constrain the fix (exact text)

| Source | Exact text | Constrains |
|---|---|---|
| `docs/mvp/decisions.md` line 36 | "**One ingestion engine with supplier adapters.** The booking flow uses one interface and is the same for every supplier." | Every option. The rule change stays behind `CardFeeQuoteCall` (adapter) or in `CardFees` (neutral), and never tests a supplier's name. |
| `docs/mvp/decisions.md` line 54 | "The OTA backend API contract: 96 operations (storefront, auth, account, reference, flights, checkout, bookings, console). Implement it, extend it spec-first." | D, E and F (contract changes first) |
| `docs/mvp/decisions.md` line 74 | "**Contracts first**: API changes start in an OpenAPI document." | D, E, F |
| `docs/mvp/decisions.md` line 30 | "The existing TypeScript declarations in `docs/velexis-sdk/sdk/src/` are the **contract** that the JSDoc types must match." | D and F. A new error code is not added to the SDK's `ErrorCode` union (`ota/sdk/src/shared.js` lines 15-35 mirror `docs/velexis-sdk/sdk/src/shared.d.ts` lines 19-33, which end in `(string & {})`). `CHECKOUT_BEING_COMPLETED` set the precedent: it is in the catalogue (12 occurrences in the live document) and in neither union. |
| `docs/mvp/decisions.md` line 76 | "Raw card data is never stored or logged." | B and E log lines: brand, offer and currencies only, never the BIN with anything more (the BIN is already stored, ADR-0011 §B.5) |
| `docs/mvp/decisions.md` line 32 | "(b) **Credit card passed to the airline through Amadeus**: the card goes into `formOfPayments` (CREDIT_CARD) on Flight Create Orders / Issue and the airline charges it." | B, C and E on the airline-card path: the airline, not the OTA, charges that card |
| `docs/mvp/adr/0006-contract-first-openapi.md` line 18 | "Moved from `docs/velexis-sdk/openapi/` in M0. The copy under `docs/velexis-sdk/` is frozen as the original design and is no longer edited." | Edit only `ota/backend/openapi/…yaml` |
| ADR-0006 line 24 | "Edit the OpenAPI document. Additive changes only, unless a new ADR approves a breaking change." | D and F: a new refusal of an existing call. A new `details.reason` value is additive under the line 73 note. A refusal that did not exist before (F) breaks API clients that complete without a hint today: owner question (§7). |
| ADR-0006 line 73 | "Response enumerations of the OTA document are open: a response enumeration may gain values, and a new value is an additive change … Request enumerations stay closed" | D (new reason or code), B (new `cardFeeSource` value, if it is ever in a response) |
| `docs/mvp/adr/0030-…engine.md` line 19 (item 1) | "I want to use suppliers as an adapter, so that the booking flow is agnostic to the supplier. I need a common interface, which works independently and an adapter which implements the interfaces." | A, B and C belong in the adapter's reader or the neutral `CardFees`, not in `PaymentsService` |
| ADR-0030 line 22 (item 4) | "The flow for all of the suppliers should remain the same." | F's rule for PKFare (no capability) |
| `ota/docs/adr/0019-…adapters.md` line 23 (item 9) | "An adapter declares what it can do … The flow skips a step whose capability is missing and never tests a supplier's name." | E must not be built by flipping `cardFeeQuote`. F must ask `capabilitiesOf`, never a name. |
| `docs/mvp/plans/multi-supplier-plan.md` line 270 | "\| Price, extras \| `priced`, `sold_out`, `refused`, `unavailable` \| pre, post \|" | No new outcome. B, if it needs to tell the caller "skipped by currency", adds a member to the `priced` result, not an outcome. |
| multi-supplier plan line 286 | "It declares its **capabilities** in code. The flow skips a step whose capability is missing and never tests a supplier's name." | E |
| `ota/docs/adr/0005-markup-and-fee-engine.md` line 26 (point 6) | "A fixed amount is applied only when `fixed_currency` (or `fee_rules.currency`) equals the offer currency; otherwise the rule's fixed part is skipped and the percentage part (if any) still applies. … No FX conversion in the MVP." | C conflicts: it needs decisions.md, then OADR-0005, changed first (decisions.md line 3, "To change a decision, edit this file first, then the ADR that records it, then the plans."). B has a precedent here (skip what is in another currency). |
| OADR-0005 line 57 | "Fixed amounts in a foreign currency are silently skipped (with an admin warning) until FX is added." | B's warning |
| OADR-0005 line 34 (point 7) | "\| Card brand known (`checkout.updatePayment`) \| Amadeus credit-card fee + `payment_card` rules matching `cardBrands` \|" | Every option keeps this sum |
| OADR-0005 line 44 (point 9) | "With `pricing_mode = 'net'` the engine is bypassed: selling equals net, fees are only the Amadeus card fee" | B, C, E on the airline card |
| `ota/docs/adr/0004-airline-card-data-handling.md` line 40 | "The airline charges its own fare: the Amadeus total of the order, plus the airline's card fee where applicable. OTA markup and OTA fees cannot be collected on this path in the MVP." | B and E on the airline card. A fee taken as 0 there means the total the traveller confirms (`checkAirlinePayment`) is lower than the airline then charges. This is an owner question, not answered here. |
| `ota/docs/adr/0017-airline-card-form-isolation.md` line 45 | "send only the brand (detected locally from the first digits) and the first six digits (BIN) to `checkout.updatePayment`, for the card-fee quote" | No option may send more |
| `ota/backend/src/payments/card-fees.ts` lines 11-13 | "A brand the answer lists no fee for costs nothing. … An answer in another currency cannot be used (`502 SUPPLIER_ERROR`)." | A, B, C, E change this accepted sentence |
| `ota/backend/src/supply/adapters/amadeus/amadeus.adapter.ts` lines 216-222 | "an entry of the brand in another currency or form `unavailable` with today's `502 SUPPLIER_ERROR` … Proposed (lead) … an unreadable fee as `unavailable`, and `cardFeeQuote: true` with the code behind it. 2026-12-02: accepted with the owner's go for wave 79." | A, B, C, E revise an owner-accepted design. The block must say so, and the owner's later go accepts it. |
| `ota/docs/flows/checkout-stripe.md` line 53 | "answers today's `409 PRICE_CHANGED` for a fare that moved and `502 SUPPLIER_ERROR` for a fee it cannot read" | A, B, C, D, E (doc text) |
| `ota/docs/plans/agent-tasks.md` OBE-131 block (lines 4073-4095), Acceptance | "For Amadeus nothing changes: the payments integration tests pass unchanged, and the quote's request body is byte-equal to today's." | Historical acceptance. A new task says it changes this on purpose. Every option keeps the request body byte-equal: none needs another request. |
| `AGENTS.md` line 117 | "Never delete, skip (`.skip`, `xit`), focus (`.only`), loosen (weaker matchers, broader snapshots) or slow down (longer timeouts) a test to make CI green. If a test is wrong, say so in the PR, explain why, and fix it as a visible, separate change." | §4: the pinned assertions change by design and are named, never deleted |
| `AGENTS.md` line 119 | "A bug fix starts with a failing test." | Each option's first test: a USD checkout against an EUR (or zero) fee entry |
| Platform PADRs | None mentions the card fee (grep `card fee`, `card-fee`, `credit-card fee` in `platform/docs/adr/`: no file). The fix is OTA-only. | — |

## 3. Code sites, with what each option needs

Legend: "—" means no change.

### 3.1 The Amadeus reader and call (`ota/backend/src/supply/adapters/amadeus/`)

| Site | Today | A | B | C | D | E | F |
|---|---|---|---|---|---|---|---|
| `card-fee-request.ts` `quotedCardFee` lines 41-65 (rule at line 59; JSDoc lines 36-40 "An entry in another currency … cannot be used: `undefined`") | `undefined` for a matching entry with a non-decimal amount or another currency. It returns at the first such entry (line 60). | Line 59: let a zero amount pass whatever its currency. Fix the JSDoc. | Line 59: skip (`continue`) an entry in another currency. Keep `undefined` for a non-decimal amount. Return what was skipped (a new return shape), so the call can say so. Fix the JSDoc. | Needs the rate as input. A pure function cannot fetch it. | — (or return why it is unusable, so the call can name a reason) | Needs the switch as input (a `CardFeeQuery` member, §3.3) | — |
| `card-fee-call.ts` `AmadeusCardFeeCall.send` lines 29-86; the 502 at lines 78-84 | `unavailable` + `AppError("SUPPLIER_ERROR", { message: "The supplier's card fee could not be read." })` | — | Pass "skipped by currency" up (a new member of the `priced` result, §3.3). | Convert here or in `CardFees` | Change the error: a code, a message and `details.reason` | Read the switch | — |
| `card-fee-call.ts` header lines 1-6, `amadeus.adapter.ts` header "Card-fee quote" lines 199-222 (and the capability table, line 50) | Describe the 502 | Text | Text | Text | Text | Text | — |
| `amadeus.adapter.ts` line 307 `cardFeeQuote: true` | Constant | — | — | — | — | Must stay a constant (OADR-0019 item 9) | — |
| `price-call.ts` `failedPrice` lines 50-58 (client errors) | Untouched by the currency rule | — | — | — | — | — | — |

### 3.2 The neutral card-fee module (`ota/backend/src/payments/card-fees.ts`)

| Site | Today | A | B | C | D | E | F |
|---|---|---|---|---|---|---|---|
| Header lines 1-58 (currency sentence at lines 11-13; OBE-131 at lines 20-42 "`502 SUPPLIER_ERROR` for a fee that cannot be read") | Accepted text | Text and a dated note | Text and a dated note | Text and a dated note | Text and a dated note | Text and a dated note | — |
| `pricedOfferCardFee` lines 157-173 (currency test at line 167; JSDoc lines 153-156) | Another currency gives `undefined`, so the fee is quoted again (an extra Flight Offers Price), not a 502 | The same zero rule, for symmetry (else one redundant call) | The same skip | The same conversion | — | — | — |
| `CardFeeQuote.source` line 122 (`"priced_offer" \| "supplier_quote" \| "skipped"`) | Three values | — | A fourth value, or a flag (for example `currency_skipped`). It goes into the events' `cardFeeSource` and the log lines. | Maybe a value | — | A value for "waived" | — |
| `CardFeePlan.query.currency` lines 342-352, `currency: row.currency` lines 331 and 349 | The priced offer row's currency | — | — | Plus the rate | — | Plus the switch | — |
| `CardFees.quote` lines 362-392 (capability at line 372, priced offer at line 375, engine at line 387, `throw answer.error` at line 389) | Throws every outcome but `priced` | — | Map the new `priced` member to the new `source` value | Convert | — (the adapter's error travels as is) | Read the setting in `prepare` (it holds `trx`) and pass it on | — |
| `keptCardFeeOf` lines 405-424 | Reads `card_fee_lines` | — | — | Reads the line's amount only (unchanged if the line stays in the checkout currency) | — | — | — |

### 3.3 The supply interface and engine (`ota/backend/src/supply/`)

| Site | Today | A | B | C | D | E | F |
|---|---|---|---|---|---|---|---|
| `interface/adapter.ts` header lines 83-96 (OBE-131: "`sold_out` and `unavailable` (an answer whose fee cannot be read among them) with the public error … accepted with the owner's go for wave 79") | Accepted interface text | Text | Text | Text | Text | Text | — |
| `interface/adapter.ts` `CardFeeQuery` lines 1271-1281 (`currency` at line 1276: "a fee in another one cannot be used"); `CardFeeHint` line 1254; `CardFeeOffer` line 1262 | Neutral query | JSDoc of `currency` | JSDoc of `currency` | Gains the rate, or a way to read it | — | Gains the switch | — |
| `interface/adapter.ts` `CardFeeQuoteCallResult` lines 1284-1297 | `priced { fee, call }` or an error outcome | — | Gains a member on `priced` (for example the skipped entries' currencies). That is an interface change. | Maybe the original amount and currency, for the stored line | — | — | — |
| `interface/outcomes.ts` line 37 `PRICE_OUTCOMES` | Four outcomes | — | — (plan line 270: no new outcome) | — | — | — | — |
| `interface/capabilities.ts` lines 25-38, 85, 106, 174 (`cardFeeQuote` row, `skip_step`) | Capability row | — | — | — | — | Must not change by OTA | — |
| `engine/supply-engine.ts` header lines 181-195; `quoteCardFee` lines 1970-1994; `capabilitiesOf` lines 1595-1597 | Passes the adapter's answer through; outcome check at lines 1988-1992 | — | — (it passes a new member through untouched) | — | — | — | F calls `capabilitiesOf` from the orchestrator (already exported) |
| `ota/backend/test/supply/fake-adapter.ts` header lines 57-61; `FakeCardFeeStep` line 403; `scriptCardFeeQuote` line 864; `sendCardFeeQuote` lines 1186-1195; capability line 213; PCI-cited `paymentMethods` line 214 | Fake for the engine and the `CardFees` tests | — | Script the new `priced` member | Maybe | — | — | — |

### 3.4 The payments service (`ota/backend/src/payments/payments.service.ts`)

| Site | Today | A | B | C | D | E | F |
|---|---|---|---|---|---|---|---|
| Header lines 7-31 (createPayment step 2: "a card hint's brand must be accepted (`422 UNPROCESSABLE`) and its fee is quoted"), lines 52-74 (airline card step 2), lines 81-94 (updatePayment) | Text | — | Text, if `cardFeeSource` gains a value | Text | Text: the new refusal | Text | — |
| `create` lines 459-555: quote at lines 492-495 (only with `body.card`, lines 475-476); `prepareCreate` lines 795-819 (`checkBrand` at line 811, `prepare` at line 817); `insertPayment` (`cardFeeFor` at line 619, `card_fee_lines` at line 668, event `cardFeeSource` at line 696); log `payments.created` lines 543-552 | The error passes up unchanged | — | The log and event carry the new `source` | — | — | — | — |
| `createAirlineCard` lines 880-952: quote at lines 917-920; `insertAirlinePayment` lines 959-1020 (`cardFeeFor("net", …)` at line 972, lines at line 992, event at lines 1008-1013) | The same | — | **Decide**: keep the 502 on the `net` path (OADR-0004 line 40). That needs the mode passed into `CardFees.quote` (it does not have it today). | Same question | — | Same question | — |
| `update` lines 1159-1300: `checkBrand` at line 1200; same hint, no quote, line 1202; `prepare` at line 1208; **quote at line 1219**; `cardFeeFor` at line 1220; `gateway.updateAmount` at line 1229 (after the quote, so a failed quote never reaches Stripe); stored lines at line 1255; event `payment.amount_updated` lines 1262-1275 (`supplierCardFee` at line 1271, `cardFeeSource` at line 1272); log lines 1289-1293 | This is the owner's 502 site | — | Event and log carry the new `source`. Mode question as above (`pricingModeOf(row.method)` at line 1205 is in scope). | — | — | — | — |
| `checkBrand` lines 1475-1482 (`422 UNPROCESSABLE`, `card_brand_not_accepted`) | Model for D if D uses 422 | — | — | — | D's 422 must use another `details.reason` so that the storefront's `UNPROCESSABLE` branch (§3.7) does not show "We cannot take this card" for the wrong cause | — | — |
| `refuseOutsideList` line 565 | PCI-cited line (§5) | Moves if lines above change | Moves | Moves | Moves | Moves | — |
| `ota/backend/src/payments/stripe/stripe.gateway.ts` `AMADEUS_BRANDS` / `amadeusBrandOf` lines 283-293 | `visa` always maps to `VISA`, whatever was quoted | — | — | — | — | — | **Trap**: a payment quoted as `VISA_DEBIT` or `MASTERCARD_DEBIT` (accepted-brands mapping) confirms as `VISA` or `MASTERCARD`. A strict `state.card.brand === payment.cardBrand` would refuse it. |

### 3.5 The stored fee lines

| Site | Today | A | B | C | D | E | F |
|---|---|---|---|---|---|---|---|
| `ota/backend/src/checkout/pricing-mode.ts` header lines 17-27; `CardFeeParts` lines 84-90; `cardFeeFor` lines 93-98; `CardFeeLine` lines 101-113 (`source: "amadeus" \| "fee_rule"`, `amount` in the payment's currency, no currency member); `cardFeeLinesFor` lines 129-157 | The supplier line's amount is the quote's `supplierFee` | — (a 0 line, as for an unlisted brand) | — (a 0 line). The skip is visible in events, not lines. | Probably gains the original amount and currency on the supplier line (JSONB: no column change). | — | — (a 0 line) | — |
| `ota/backend/migrations/tenant/0004_add_payment_card_fee_lines.sql` lines 10-13 (CHECK an array; COMMENT `[{source: amadeus \| fee_rule, ruleId, amount, refundable}]`) | Column and comment | — | — | A new migration only if the comment is updated (comments are migration-owned; tenant SQL is never edited after merge) | — | E (OTA setting) needs a `storefront_settings` column, so a new tenant migration | — |
| `ota/docs/data-model.md` §3.8 lines 166-174 | Documents the line shape | — | — | New members | — | §3 entry for the new setting column | — |

### 3.6 checkout.complete (`ota/backend/src/bookings/booking-orchestrator.service.ts`)

| Site | Today | A-E | F |
|---|---|---|---|
| `complete` lines 1007-1025 (`checkPaymentState` at line 1022) | Refreshes the PaymentIntent, then checks it | — | Unchanged call |
| `checkPaymentState` lines 1286-1320: status (lines 1289-1294), brand comparison and log `bookings.card_brand_differs_from_hint` (lines 1295-1298, comment "the amount is what decides"), amount against `checkout.totalAmount` (lines 1299-1309), `expectedTotal` (lines 1310 on) | Never asks whether a fee was quoted | — | Add the refusal, after the amount check, so a wrong amount keeps its current answer. The rule: `payment.cardBrand === null` (no hint ever) for a source whose `capabilitiesOf(...).cardFeeQuote` is true. Whether a differing brand also refuses is an owner question (the trap in §3.4). PKFare (`cardFeeQuote: false`) must pass unhinted, or every PKFare test helper changes (§4.3). |
| `checkAirlinePayment` lines 1248-1283 (`card_changed` at lines 1274-1282, messages at lines 1276-1279) | The model: `409 PAYMENT_AMOUNT_MISMATCH`, `details.reason: "card_changed"` | — | Reuse the code and reason (no catalogue change), or a new reason (additive) |
| `ota/backend/README.md` line 457 ("an unreadable answer `502 SUPPLIER_ERROR`") and line 466 (**Not yet**: "the amount authorised is what it checks") | Backend README | Text at line 457 (A-E) | Line 466 |
| Contract completeCheckout §3 "Payment", live YAML lines 8285-8292 ("It must be `authorized` … for exactly `totals.total` (`409 PAYMENT_AMOUNT_MISMATCH` otherwise)") and `x-error-codes` at line 8432 | No fee condition | — | Add the condition. `PAYMENT_AMOUNT_MISMATCH` is already listed. |
| Storefront `checkout-complete.js` line 525 (`PAYMENT_AMOUNT_MISMATCH` → `complete-amount-mismatch`; i18n `stateHint.complete-amount-mismatch` line 878 "Nothing was charged. Start the payment again from the payment step.") | Existing handling | — | Probably enough for a storefront that always reviews. A new reason may want its own text. |

### 3.7 The storefront (`ota/frontend/src/`)

| Site | Today | A, B, C, E | D | F |
|---|---|---|---|---|
| `pages/checkout-pay-card.js` `failUpdate` lines 705-767. `SUPPLIER_ERROR` falls to the generic branch at lines 750-766: message `state.message` = i18n `state.supplier-error`, Retry (`onRetry: () => el.reviewButton.click()`, line 764) because `supplier-error` is not in `FINAL_STATES` (lines 92-101), no request id (line 763). `UNPROCESSABLE` at lines 738-741 shows the brand message. | "The airline could not complete this request" + "Try again" | — (the 502 no longer comes for this cause) | A branch for the new reason or code: a text that says to pay with another card, no Retry (or a Retry that clears the card), focus and announce as today | — |
| `pages/checkout-pay-card.js` `submitReview` line 784, `updatePayment` call lines 824-827 (`{ paymentId, card: { brand: brand.amadeus } }`) | Brand only, no BIN | — | — | — |
| `pages/checkout-pay-airline.js` `failQuote` lines 859-905: `SUPPLIER_ERROR` gives `quote-failed` with Retry (lines 896-905) | Airline page | — | The same branch (PCI-cited file: the links at lines 977, 1053 and 1259 sit below the edit and move) | — |
| `lib/errors.js` lines 65-66 (`SUPPLIER_ERROR`/`SUPPLIER_REJECTED` → `supplier-error`), `pageStateFor` lines 144-156 | Mapping | — | A new code needs a mapping (D's reason on an existing code does not) | — |
| `lib/i18n.js`: `app.retry` line 19; `payCard.reviewing` line 468; `payCard.brandNotAccepted` lines 472-473; `payCard.providerError` line 483; `state.supplier-error` line 835; no `stateHint.supplier-error` key (only `stateHint.supplier-not-configured`, line 857); `stateHint.complete-amount-mismatch` line 878 | English only: no other catalogue holds `payCard.reviewing` (grep) | — | New key(s) | — |
| `ota/frontend/docs/pages.md` §8 state table, lines 195-205 (no row for `502 SUPPLIER_ERROR` on updatePayment) | Page spec | — | A row | — |
| Payment-page script inventory (`ota/frontend/scripts/payment-page-inventory.mjs`, `ota/docs/pci/script-inventory.md` §3 lines 58-66) | The bundle hash is computed per build; nothing committed | — | A change to `checkout-pay-card.js` or `checkout-pay-airline.js` is a payment-page script change: authorised by the reviewed PR (script-inventory.md line 63). No file to update. | — |

### 3.8 Contract, generated types, SDK, error catalogue

| Site | Today | A | B | C | D | E | F |
|---|---|---|---|---|---|---|---|
| Live contract `ota/backend/openapi/velexis-ota-booking-api.openapi.yaml`, updatePayment lines 8095-8260 (Fee at lines 8113-8121, "Amadeus errors / timeouts → `502` …" at line 8128, airline card at lines 8131-8136, `x-error-codes` at lines 8178-8204, responses `502: PaymentProviderError` at lines 8253-8254) | No currency words | — (optional sentence) | A sentence on a fee in another currency (zero, skipped) | A sentence | The new refusal and its `details.reason`; a `422` or `502` response example | E (OTA setting) needs the console settings schema and operation (`console.settings.storefront…`) | — |
| Live contract createCheckoutPayment lines 7746 on ("**Credit-card fee.**" at lines 7769-7777; airline card's "Amadeus card fee once the brand is known" at line 7804) | — | — | A sentence | A sentence | The same refusal when `card` is sent | — | — |
| `CheckoutTotals.cardFee` lines 38134-38141; `Payment.cardFee` lines 39190-39196 ("Amadeus credit-card-fees for that brand (+ BIN) plus OTA card surcharges … Null while no card is known or when none applies") | — | — | "or zero when the supplier's fee is in another currency" | — | — | — | — |
| `PaymentProviderError` response line 25518 (codes and examples) | Lists `SUPPLIER_ERROR` "(Amadeus returned an error that could not be mapped …)" | — | — | — | If D stays on 502, describe the reason here | — | — |
| `x-error-catalogue` line 53829 (source of `packages/errors/src/generated/catalogue.ts`, `SUPPLIER_ERROR` at line 338, status 502) | — | — | — | — | Only if D adds a code. Then `pnpm contracts:generate` regenerates `catalogue.ts`, and the SDK union stays as it is (§2). | — | — |
| `packages/api-types/src/generated/ota.ts` (createCheckoutPayment description from line 1276; updatePayment "**Provider call.**" at line 1328; completeCheckout "**3. Payment.**" at line 1356; `CreditCardFee` at line 9060) | Generated, committed; CI fails on drift (`packages/errors/README.md` line 83) | Only if the YAML changes | Regenerate | Regenerate | Regenerate | Regenerate | Regenerate |
| `docs/velexis-sdk/openapi/…yaml` lines 6866-6900, and `docs/velexis-sdk/sdk/src/*.d.ts` | Frozen contract files (ADR-0006 line 18, CLAUDE.md rule 3) | Never edited | Never edited | Never edited | Never edited | Never edited | Never edited |
| `ota/sdk/src/namespaces/checkout.js` updatePayment JSDoc lines 450-474 (`@throws {SupplierError} … SUPPLIER_ERROR (502) …; nothing changed`) and createPayment around line 435 | — | — | — | — | The new reason (as `ValidationError` 422 or `SupplierError` 502) | — | complete's JSDoc: the new `PAYMENT_AMOUNT_MISMATCH` cause |
| `ota/docs/api-changes.md` §3.1 (line 100) | Delta log of spec-first changes | — | An entry if the YAML changes | An entry | An entry | An entry | An entry |

## 4. Tests that pin today's behaviour, and what each option does to them

"Ruling T" in the tables is the repository's practice: an expected value that changes by design is changed in place and
named in the task, never deleted or loosened. See, for example, the header of `card-fees.test.ts` lines 12-15 and
AGENTS.md line 117.

### 4.1 Unit tests

| Test | What it pins | A | B | C | D | E | F |
|---|---|---|---|---|---|---|---|
| `ota/backend/src/supply/adapters/amadeus/card-fee-request.test.ts` lines 32-47, "is zero when the answer lists no fee for the brand, and unusable in another currency or form" (line 35: EUR entries against `"USD"` give `undefined`; lines 36-46: `"1,20"` gives `undefined`) | The currency rule | Line 35 stays (1.20 is not zero). Add a zero case: `"0.00"` EUR against USD gives `"0.00"`. | Line 35 changes by design (USD: the VISA entries skipped, fee `"0.00"`). Ruling T, plus the new return member. | Changes | — (stays) | — | — |
| `card-fee-call.test.ts` lines 138-145, "checks the fare before the fee" (a USD entry plus a moved fare gives `PRICE_CHANGED`) | Fare check first | Still holds | Still holds (the fare check is first) | Holds | Holds | Holds | — |
| `card-fee-call.test.ts` lines 147-158, "answers unavailable with today's 502 SUPPLIER_ERROR for a fee it cannot read" (a USD 1.20 entry against an EUR query; message "The supplier's card fee could not be read.") | The owner's exact error | Stays (non-zero) | Changes by design: a non-zero entry in another currency becomes `priced` 0 with the new member; keep an `unavailable` case for `"1,20"` | Changes | The error's code, message and reason change (Ruling T) | Stays when the switch is off; a new case when it is on | — |
| `card-fee-call.test.ts` lines 108-122 (priced and zero) | Zero for an unlisted brand | — | — | — | — | — | — |
| `ota/backend/src/payments/card-fees.test.ts` lines 122-127, "must be quoted when an offer has no entry of the brand, or one in another currency" (line 125: `pricedOfferCardFee(fees, "VISA", ["off_A"], "USD", 2)` is `undefined`) | `pricedOfferCardFee`'s currency rule | Stays (1.20); add a zero case | Changes if B is applied here too | Changes | — | — | — |
| `card-fees.test.ts` lines 386-408, "answers 409 PRICE_CHANGED when the fare moved, and 502 for a fee it cannot read" (USD 1.20 entry; expects `SUPPLIER_ERROR`) | End to end through `CardFees.quote` and the Amadeus adapter | Stays | Changes by design | Changes | Code or reason changes | Stays when off | — |
| `card-fees.test.ts` lines 539-553, "answers the error of each outcome but priced" (fake `unavailable` gives `SUPPLIER_ERROR`) | Outcome pass-through | — | — (plus a test of the new `source`) | — | — | — | — |
| `card-fees.test.ts` lines 454-505 (`skipped`, line 489: the `[OBE-219]` line stored as `amadeus`) | The `skipped` source | — | The new `source` value beside it | — | — | E's waived value | — |
| `ota/backend/src/supply/engine/supply-engine.test.ts` lines 2972-3060, "the card-fee quote through the engine [OBE-131]" (outcome pass-through; refuses an answer outside Price's outcomes, lines 3037-3041) | Engine contract | — | A case for the new `priced` member passing through | — | — | — | — |
| `ota/backend/src/supply/interface/fake-adapter.test.ts` lines 717-766 | The fake's card-fee script | — | The new member | — | — | — | — |
| `ota/backend/src/supply/interface/capabilities.test.ts` lines 105, 150, 193-195, 205 | Capability row | — | — | — | — | Stays (proves E did not flip it) | — |
| `ota/backend/src/checkout/pricing-mode.test.ts` | Lines shape | — | — | Changes if the line gains members | — | — | — |
| `ota/backend/src/bookings/booking-orchestrator.service.test.ts` (2855 lines) | Has no case for `checkPaymentState` (grep: no `PAYMENT_AMOUNT_MISMATCH`, `PAYMENT_REQUIRED` or `card_changed`); its PCI-cited case at line 2365 | — | — | — | — | — | New unit cases. Inserting above line 2365 moves a PCI link. |
| `ota/frontend/test/pay-card.test.js` (no `SUPPLIER_ERROR` case today; the model is "[OFE-012] 502 PAYMENT_PROVIDER_ERROR offers Retry, which reviews the card again" at line 822; the brand-refused case at line 1122) | Card page | — | — | — | New case: the new reason shows its text with no Retry | — | — |
| `ota/frontend/test/pay-airline.test.js` (PCI-cited at lines 526, 652, 668, 874) | Airline page | — | — | — | A case for `failQuote`. Moves PCI links if inserted above them. | — | — |
| `ota/frontend/test/errors.test.js` line 118 (`SUPPLIER_ERROR` gives `supplier-error`) | Mapping | — | — | — | A new code needs a new line | — | — |
| `ota/frontend/test/i18n.test.js` | Catalogue checks | — | — | — | Covers the new key | — | — |

### 4.2 Integration tests (`ota/backend/test/integration/`)

- No integration test asserts the currency 502 or the message.
  - `grep -rn "could not be read"` finds only `card-fee-call.ts` and its unit test.
  - Every card fee in these tests is the stub's EUR fee in an EUR checkout.
- `payments/create-payment.int.test.ts`, describe "the card fee and the payment's state" (lines 777-1040):
  - line 778, "quotes the Amadeus card fee with the OTA's surcharge …";
  - the `[FIX-W28-CANCEL AC2]` lines case at line 849.
  - These pin VISA 1.70 (1.20 + 0.50) and MASTERCARD 1.50 in EUR. A, B, C, D and E leave them unchanged.
  - A new case belongs here for the chosen option, which needs a stub scenario (§4.4).
  - Adding cases above line 1204 moves the PCI links to `create-payment.int.test.ts:1204`.
- `payments/airline-card-payment.int.test.ts` and `payments/airline-card-completion.int.test.ts`:
  - The `card_changed` cases at lines 1180-1190 and 1391-1403 are F's model.
  - B's airline sub-choice needs a case here.
- `shopping/pricing.int.test.ts` lines 850-860: the priced offer's `creditCardFees` VISA 1.20 EUR. Unchanged by all
  options.
- `bookings/complete-stripe.int.test.ts`: the amount mismatch case at lines 1955-1964; `payCheckout` at lines 300-315
  posts `{ method: "card", termsAccepted: true }` with no hint. F breaks every completion here unless the helper sends a
  hint first (§4.3).

### 4.3 What F does to the integration suite

Files that create a Stripe card payment with `method: "card"` and call `/complete` (grep at 2cec5e1d, counted by file;
a heuristic, the builder runs the whole `test:int`):

- `bookings/`: `complete-stripe`, `guest-access`, `reconcile`, `identification-numbers`
- `supply/`: `golden-booking`, `check-payable`, `ticketing-policy`, `hooks-with-stored-rules`, `unknown-outcome-review`,
  `velexis-offer-ids`, `customer-leak-walk`, `console-leak-walk`, `pkfare-pricing`, `pkfare-price-reference-once`,
  `pkfare-one-order-per-checkout`
- `payments/account-modes`, `console/review-closure`, `tenancy/live-environment`, `m3/cookie-mode`,
  `m3/customer-isolation`

The three `pkfare-*` files are a PKFare source (no card-fee capability). 12 of the 20 files never send a card hint (no
`card: {` in the file): `live-environment`, `guest-access`, `reconcile`, `identification-numbers`, `pkfare-pricing`,
`unknown-outcome-review`, `pkfare-price-reference-once`, `pkfare-one-order-per-checkout`, `ticketing-policy`,
`check-payable`, `golden-booking`, `hooks-with-stored-rules`. The other 8 send a hint for some payment, not
necessarily for the one they complete.

- **With a rule "a hint is required only where the source declares `cardFeeQuote`":**
  - the PKFare files are untouched;
  - each Amadeus-source helper gains an `updatePayment` (or `card` on create) before the Stripe confirmation, with the
    confirmed amount including the stub's fee;
  - the booking golden files (`ota/backend/test/supply/golden/booking/complete/*.json`, compared at
    `golden-booking.int.test.ts` line 1189 with "the Amadeus requests and the new `supplier_requests` rows") gain a
    Flight Offers Price request and row. That is a regeneration by design, to be named in the task.
- **With "a hint is required for every source":** the PKFare files change too.
- No shared "paid checkout" helper exists: `buildStripeConfirmation` is in `ota/backend/test/builders/bookings.ts`, and
  each file builds its own payment. So F touches each file.

### 4.4 The Amadeus stub (`tools/amadeus-stub/`)

- `src/handlers/pricing.ts`, `creditCardFeesFor` lines 190-217:
  - one entry per posted brand and offer;
  - an unlisted brand gives `"0.00"` in the fixture's currency;
  - every fee is in the fixture's currency (EUR) whatever the offer's.
- It is called from `quoteAirOffersHandler` lines 248-253, under `include=credit-card-fees`.
- `fixtures/flight-offers-price/credit-card-fees.json` (`"source": "synthetic"`): VISA 1.20, MASTERCARD 1.50,
  AMERICAN_EXPRESS 3.95, all EUR.
- `test/shopping.test.ts` lines 265-310 pin the fixture body and the fee map.
- Scenarios: `src/scenarios.ts` (`STUB_SCENARIOS`, `price-changed` at lines 41 and 199), the README scenario table
  (lines 275-289), and `docs/mvp/local-development.md` §5, which the README says lists them.
- For a test of A, B, C, D or E against the stub:
  - Add an operation-specific scenario (for example a fee in another currency, or a zero fee in another currency) to
    `quoteAirOffersHandler`.
  - Add it to `STUB_SCENARIOS`, the README table, `local-development.md` §5 and a stub test.
  - This is additive: the existing fixture and tests stay.
  - A unit test alone (card-fee-call with a client double, as today) is enough to prove the rule. The scenario is needed
    only for an integration or E2E proof.
- F needs no stub change.

### 4.5 Golden files

- Price: `ota/backend/test/supply/golden/price/card-hints-and-travelers.json` (VISA 1.20 EUR at lines 469-475, and in
  the stored `included` at lines 1023 and 1382). The other price goldens have `creditCardFees: []`.
  - Unchanged by A, B, C, D and E: an EUR fee in an EUR offer. That holds as long as `creditCardFeesOf`
    (`ota/backend/src/shopping/priced-offers.mapper.ts` lines 751-777, which keeps any valid currency) is not changed.
  - C, if it also converted the priced offer's published `creditCardFees`, would change them. Not recommended: the
    published entry is Amadeus's, with its own currency.
- Booking: see §4.3, F only.
- No golden covers `checkout.updatePayment`.

### 4.6 E2E (`tools/e2e/`)

- Specs that pass "Review total" against the stub's EUR fees, none of which asserts a 502:
  - `specs/storefront/checkout-stripe.e2e.ts` lines 195-220 ("Review total", "Your final total", `^Pay €`);
  - `specs/ota-admin/payments.e2e.ts` lines 268-275;
  - the airline-card specs (`checkout-airline-card.e2e.ts` line 59, `VISA_CARD_FEE = "€1.20"`);
  - `keyboard-checkout.e2e.ts` line 457;
  - `no-supplier-journey.e2e.ts` line 409;
  - `a11y-pages.e2e.ts` line 732.
- Options A-E change none of them.
- D could add a spec with the new scenario.
- F changes none: the storefront always reviews before paying (`submitPay` returns without a review, verify.md §2).
  `support/ota.ts` (lines 667-781) quotes the airline card through `updatePayment` already.
- `test/supplier-words.test.ts` lines 117 and 142-143 ("Card fee (supplier quote) €1.20", `cardFeeSource:
  "supplier_quote"`) change only if B's new `source` value is shown by the OTA admin.

## 5. PCI pack and deploy-guide line citations

- `ota/docs/pci/` links by line into the files above (`data-flow.md` lines 103-105 and 121-125,
  `responsibility-matrix.md` lines 21 and 41):

  | Cited target | Piece | Moved by |
  |---|---|---|
  | `ota/backend/src/payments/payments.service.ts#L565` | `private refuseOutsideList(view: Checkout` | Any option editing the header (lines 1-94) or `create`/`prepareCreate` above line 565 |
  | `ota/backend/src/bookings/booking-orchestrator.service.ts#L876`, `#L1124`, `#L2280` | `export function airlineCardNotTaken`, `!this.takesAirlineCard(priced.row)`, `card_bin: card.bin()` | F: its edit at lines 1286-1320 moves L2280 only; a header edit moves all three |
  | `ota/backend/src/supply/adapters/amadeus/amadeus.adapter.ts#L308` | `paymentMethods: Object.freeze({ collected: true, airlineCard: true })` | A, B, C, D, E (header lines 199-222 are above it) |
  | `ota/backend/src/supply/engine/supply-engine.ts#L1705` | `takes no airline card` | Any edit of the header (lines 181-195), for example a dated note |
  | `ota/backend/test/supply/fake-adapter.ts#L214` | `paymentMethods: Object.freeze({ collected: true, airlineCard: false })` | B (header lines 57-61, types at line 403) |
  | `ota/backend/src/supply/engine/supply-engine.test.ts#L2556` | `rejects.toThrow("takes no airline card")` | Only a case inserted above line 2556 (the card-fee cases are at lines 2972 and on) |
  | `ota/backend/test/integration/payments/create-payment.int.test.ts#L1204` (twice) | `refuses its airline card with 403 FEATURE_DISABLED, creating no payment` and `lists card only for the fake source's checkout` | New card-fee cases at lines 777-1040 |
  | `ota/backend/src/bookings/booking-orchestrator.service.test.ts#L2365` (twice) | `refuses a checkout of the fake source 403 FEATURE_DISABLED …` | F, if unit cases are inserted above it |
  | `ota/frontend/src/pages/checkout-pay-airline.js#L432`, `#L977`, `#L1053`, `#L1259` | (airline page pieces) | D's `failQuote` edit (lines 859-905) moves L977, L1053 and L1259 |
  | `ota/frontend/test/pay-airline.test.js#L526`, `#L652`, `#L668`, `#L874` | (tests) | D's new case, if inserted above them |
  | `ota/sdk/src/internal/operations.js#L688` | `retry: "never"` | Not touched by any option |

  Routine: after the edits, `node tools/ci/check-pci-refs.mjs`, then `node tools/ci/fix-pci-refs.mjs --dry-run` and
  without `--dry-run`, then check again (`tools/ci/README.md` lines 74-86; `ota/docs/pci/README.md` lines 89-92). The
  wave integrator runs it after the squash (as in the OBE-188 and OBE-167 integrations).
- `deploy/gcp-deployment/index.html` (`data-src` notes, `node tools/ci/gcp-deployment.test.mjs --refs`, `tools/ci/README.md`
  lines 87-98): it cites no file of §3. Its two nearby cites:
  - `ota/docs/adr/0010-stripe-gateway-and-payment-webhooks.md:45` (point 5);
  - `docs/mvp/adr/0030-…engine.md:46` (item 28).
  They move only if the fix's records insert lines above them in those ADRs. A dated note under OADR-0005 or OADR-0019
  moves nothing there. The routine is `--refs`, then `--refs --fix`, after any edit of a cited file.
- `deploy/gcp-deployment/gcp-minimal.html` cites `ota/frontend/src/lib/i18n.js` (lines 817 and 1785),
  `ota/docs/flows/checkout-stripe.md` (line 1884) and OADR-0010 (line 801) as whole files: no line numbers, nothing moves.
  Its step 20 (lines 1859-1860, "choose **Pay**") is the one the owner found misleading (verify.md missing point 6). That
  is not this fix's file unless the lead adds it.

## 6. Docs and records each option touches (beyond the code)

- **All of A-E:**
  - the `card-fees.ts` header;
  - `amadeus.adapter.ts` "Card-fee quote" with a dated note;
  - `interface/adapter.ts` OBE-131 paragraph;
  - `ota/docs/flows/checkout-stripe.md` line 53 (and `checkout-airline-card.md` §3 step 2, line 71, when the airline path
    changes);
  - `ota/backend/README.md` line 457.
  - The task block in `ota/docs/plans/agent-tasks.md`, with a note under the OBE-131 block that its Acceptance "For
    Amadeus nothing changes" is changed on purpose.
  - The guidebook pages that restate it: `guidebook/content/apps/ota-api/architecture.md` lines 45 and 872;
    `journeys/book-with-stripe.json` line 42, in the wave's guidebook step.
- **B and E:** a dated note under OADR-0005 point 6 or 7 (the skip rule extended to the supplier's fee), and a decision
  on the airline card under OADR-0004.
- **C:** decisions.md first, then OADR-0005 point 6 ("No FX conversion in the MVP"), then the FX source: new reference
  data or a provider, which may mean a new outbound host (`deploy/egress/allowed-hosts.conf`) and a platform-owned table.
  The platform owns `reference` (decisions.md line 73).
- **D:**
  - the live contract and the regenerated types;
  - `ota/sdk/src/namespaces/checkout.js` JSDoc;
  - `ota/frontend/docs/pages.md` §8;
  - `ota/docs/api-changes.md`;
  - `ota/sdk/CHANGELOG.md` (it exists; whether it records a new response reason was not checked).
- **E:**
  - for an OTA setting: a tenant migration, `data-model.md`, the console settings contract, `ota/admin` (settings
    sections) and `storefront-settings.mapper.ts` / `storefront-settings.service.ts`;
  - for an environment switch: `ota/backend/src/config.ts`, `deploy/env/ota-backend.env.example` (cited by the gcp
    guides, so run the `--refs` routine).
- **F:**
  - the contract's completeCheckout §3;
  - the backend README line 466;
  - the docs that name `PAYMENT_AMOUNT_MISMATCH` today: `ota/docs/api-changes.md` and
    `ota/docs/flows/checkout-airline-card.md` (the airline model). `checkout-stripe.md` §2 step 5 gains the new
    refusal; `architecture-booking.md` has no such text (grep);
  - the PCI `data-flow.md` row only if its wording claims what completion checks (it does not today).

## 7. What needs the owner (not answered here)

1. Which option, or which combination (for example A or B with F).
2. B, C and E on the airline-card path. The airline charges its own fee (OADR-0004 line 40). Is a fee taken as 0 there
   acceptable, or does that path keep the 502?
3. C contradicts OADR-0005 point 6 ("No FX conversion in the MVP"). It needs the owner's change of decision first.
4. F changes what an API client may do today: complete a Stripe card payment without a fee quote. Is this a breaking
   change that needs an ADR (ADR-0006 line 24)? And does it apply to every source, or only to sources with the card-fee
   capability?
5. F with debit brands. A card quoted as `VISA_DEBIT` confirms at Stripe as `visa` → `VISA` (`stripe.gateway.ts` lines
   283-293). Should a brand that differs from the quoted one refuse completion, or only a missing quote?
6. Whether the accepted wave-79 design ("an unreadable fee as `unavailable`", `amadeus.adapter.ts` lines 216-222) may be
   revised in this fix.

## Open (not settled by the repository)

- Which field of the real Amadeus entry fails: currency, a missing amount, or the amount's form. No recorded answer is
  committed; only the VM's `supplier_requests` row shows it. A, B and C fix only the currency case; D covers all three.
- Whether a real Amadeus answer lists an entry for every posted brand (as the stub does) and in which currency (offer
  or office).
- The exact count of integration files F touches. §4.3 is a grep heuristic; only a run of `test:int` with F in place
  settles it.
- Whether `ota/sdk/CHANGELOG.md` records contract additions such as a new response reason (the file exists; its
  conventions were not read).
