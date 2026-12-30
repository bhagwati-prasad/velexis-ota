# R4: exchange rates, and checkout.complete without a card fee (repository at 2cec5e1d, read only)

Every claim below comes from reading the cited file at 2cec5e1d. Nothing in the repository was changed, no worktree was
made and no test was run. No Amadeus, PKFare or Stripe host was called. The local secrets folder and the proof folders
were not read. No credential, office id, token or real domain appears here.

## Summary

- (a) **No exchange-rate source and no currency conversion exist anywhere in `platform/`, `ota/`, `packages/` or
  `tools/`.** Every code hit says the opposite: there is no conversion. The only conversions in the system happen
  outside it:
  - Amadeus prices fares in the search's currency (`currencyCode`).
  - Stripe converts a charge into Velexis's balance currency after the fact. The platform's settlements record that
    conversion. They do not compute it.
  - OADR-0005 point 6 says "No FX conversion in the MVP." The multi-supplier plan puts "currency conversion" under
    "work in no phase".
  - Adding conversion would be a feature, not a fix. It needs:
    - a revision of OADR-0005 point 6;
    - a rate source, a new outside host on the VM's egress allow-list, a job and a `reference` table owned by the
      platform;
    - decisions on rate age, rounding and who carries the exchange risk.
- (b) **The gap is confirmed.**
  - `checkout.complete` for a Stripe card payment checks only the PaymentIntent's status and that the amount held
    equals the checkout total (`checkPaymentState`). It never checks that a card fee was quoted.
  - The "no quoted fee is refused" rule exists only for the airline card (`checkAirlinePayment`, the
    `checkout.paymentBrand` test).
  - No decision requires a card fee on every Stripe card payment. The contract makes `card` optional and calls the fee
    conditional ("When `card.brand` is given (here or later)").
  - Any caller that holds the client secret can skip both the supplier fee and the OTA's own `payment_card` fees. That
    includes a traveller on the hosted storefront using the browser console, because `createPayment` returns the client
    secret to the browser.
  - No test asserts this behaviour as its subject. About 15 integration test files depend on it: they create a payment
    without `card`, confirm it on the fake Stripe for the hint-free total, and complete.
  - **Correction to the brief's suggested fix:** `payments.card_brand` is not a usable "stored hint". `stateValues`
    writes the provider's brand into it when no hint was sent. The usable signals are `checkouts.payment_brand` (what
    `checkAirlinePayment` uses) or a non-empty `payments.card_fee_lines`.
  - **Recommendation: a separate fix task, sequenced after the currency fix.** The two share no code file and no
    decision. The gap fix also changes the contract and closes the only developer path to a test booking on the
    owner's VM today (verify.md, missing point 4).

## 1. (a) Exchange rates and currency conversion

### 1.1 What the search found

Command: `grep -rniE` over `platform/`, `ota/`, `packages/`, `tools/` and the docs. The terms were exchange rate, fx rate,
currency conversion, convert, conversion rate, the two rate providers the brief names, forex, the bare word "fx" and the
word "rate" near currency, money or amount. `node_modules` and generated files were left out. Every hit falls into one of
these groups.

**Code that says there is no conversion:**

| Where | What it says or does |
|---|---|
| `ota/backend/src/supply/engine/merge.ts` lines 7-8 | "One currency, no conversion: an offer in another currency than the search's is dropped". The test is `merge.test.ts` line 241, "converts no amount [OBE-116 AC3]". |
| `ota/backend/src/supply/rules/search-settings.ts` line 39 | "does not apply: there are no exchange rates". |
| `ota/backend/src/supply/rules/price-rules.ts` lines 214 and 230 | A fixed amount in another currency is skipped for the next rule. |
| `ota/backend/src/pricing/pricing.types.ts` line 110 | "only when it equals the offer currency (OADR-0005 point 6: no FX in the MVP)". |
| `ota/backend/src/console/customers.repository.ts` line 13 | "payments in another currency are not converted (the MVP has no exchange rates)". |
| `ota/backend/src/shopping/priced-offers.mapper.ts` | Line 1134 says "(no FX in the MVP)". Line 1429 (`fareRuleSetOf`) says "Penalties are in the currency of the offer's `fareRules` (no FX in the MVP)". `elementaryAmount` (lines 808-820) gives `undefined` for an extra priced in another currency, so the extra is left out. |
| `ota/backend/src/supply/adapters/amadeus/card-fee-request.ts` `quotedCardFee` (lines 41-65) | An entry in another currency gives `undefined`. |
| `ota/backend/src/payments/card-fees.ts` `pricedOfferCardFee` (lines 156-172) | An entry in another currency gives `undefined`. |
| `ota/backend/src/supply/adapters/pkfare/price-call.ts` line 417 | "priced in the wallet's currency only, nothing converted". The test is `ota/backend/test/integration/supply/pkfare-expected-debit.int.test.ts` line 621. |
| `ota/docs/suppliers/pkfare-facts.md` PKF-054 | PKFare's own exchange rate is "not supported yet". |

**The data model:** `reference.currencies` has code, numeric code, name, symbol, `minor_units`, `is_active` and
timestamps, and no rate column (`platform/backend/migrations/reference/0001_baseline.sql` lines 14-23). No other rate table
exists.

**Conversion done by the supplier, not by the repository:**

- The Amadeus search sends the search's currency (`ota/backend/src/supply/adapters/amadeus/search-request.ts` line 141,
  `query["currencyCode"] = currency`). The spec defines that parameter as "the preferred currency for the flight offers"
  (`docs/amadeus-api/FlightOffersSearch_v2_Version_1.0_swagger_specification.json`).
- Flight Offers Price takes only the body, `include` and `forceClass`, so it has no currency parameter.
- Its `CreditCardFee` has its own `currency` member, with "USD" as the example
  (`docs/amadeus-api/FlightOffersPrice_v1_Version_1.15_swagger_specification.json`).
- So nothing in the request can ask Amadeus for the card fee in the checkout currency. Whether Amadeus answers it in the
  offer's currency or the office's is not recorded: the only fixture, `credit-card-fees.json`, is synthetic (verify.md,
  correction 3).

**The platform's settlements record Stripe's own conversion after the fact:**

- `platform/backend/src/settlements/settlement-generator.ts` `resolveTransaction`, lines 364-381: `converted =
  originalCurrency !== currency`, with `originalAmount` and `originalCurrency` kept on the line.
- PADR-0003 item 4 (`platform/docs/adr/0003-settlement-of-velexis-collected-payments.md` line 18): "One statement per
  tenant and **balance currency** (the currency of Velexis's Stripe balance in which the transaction settled). The
  charge's original currency and amount are kept on the line for reference."
- This conversion is a fact about a charge that has already settled, once a month. It gives no rate before a payment,
  and the OTA backend never reads it.
- No Stripe currency feature is used anywhere. A search for `presentment`, `adaptive_pricing`, `fx_quote`, `FxQuote`,
  `exchange_rate` and `exchangeRate` in code finds nothing. The Stripe fixtures under `packages/testing/fixtures/stripe/`
  hold `"exchange_rate": null` and `"currency_conversion": null`, and no code reads either field.

**False positives:**

- `tools/reference-data/data/airlines.csv` line 1013: an airline's ICAO code.
- `platform/backend/test/integration/auth/sign-up.int.test.ts`: the variable `forExisting`.
- `ota/docs/adr/0005-markup-and-fee-engine.md`, `ota/docs/flows/search-and-price.md` line 76 and
  `docs/mvp/plans/multi-supplier-plan.md` line 625: text saying there is no conversion (quoted in 1.2).

**Contract text that promises conversion the code does not do.** This is not this fix's scope, but a later task should
know about it:

- `getPricedOfferAncillaries` says "Ancillary selling price = Amadeus price (`included.*.price`, currency-converted only
  if Amadeus returns another currency)". See `ota/backend/openapi/velexis-ota-booking-api.openapi.yaml` around line 6659,
  repeated in `packages/api-types/src/generated/ota.ts` line 1036. The code leaves such an extra out (`elementaryAmount`).
- `getPricedOfferFareRules` says "Penalties are the airline's maximum amounts converted to the search currency when
  needed" (same file, around line 6777). The code keeps the penalties in their own currency (`fareRuleSetOf`).

### 1.2 Decisions and plan text that constrain conversion

- **OADR-0005 point 6** (`ota/docs/adr/0005-markup-and-fee-engine.md` line 26): "**Currency.** A fixed amount is applied
  only when `fixed_currency` (or `fee_rules.currency`) equals the offer currency; otherwise the rule's fixed part is
  skipped and the percentage part (if any) still applies. The OTA admin warns about rules whose fixed currency differs
  from the default currency. No FX conversion in the MVP."
- **OADR-0005 Deciders line** (line 5): "revisit when OTAs need currency conversion of fixed amounts, per-customer
  pricing, or a pricing simulator in the OTA admin."
- **OADR-0005 Consequences** (line 57): "Fixed amounts in a foreign currency are silently skipped (with an admin warning)
  until FX is added."
- **OADR-0005 Follow-ups** (line 62): "Later: a pricing simulator endpoint for the OTA admin (net amount + attributes →
  lines), and FX for fixed amounts."
- **Multi-supplier plan** (`docs/mvp/plans/multi-supplier-plan.md` line 625). This is a plan, not a decision: "work in no
  phase: currency conversion, a neutral multi-city request, …".
- **decisions.md** has no row on currencies or exchange rates. It does constrain where a rate source would live:
  - Line 73: "The **platform backend owns `platform` and `reference`**."
  - Line 76: "**Secrets**: supplier credentials (Amadeus, PKFare) and Stripe credentials are envelope-encrypted in the
    database …".
  - Line 77: "**Single VM**: no Docker …".

### 1.3 What adding conversion would need (none of it exists)

1. **A decision.** OADR-0005 point 6 must be revised by the lead and the owner, and the plan's "work in no phase" entry
   moved into a task. This is new scope, not a bug fix.
2. **A source and an outside host.**
   - Reference data today is fetched by hand by the developer and committed as CSV. ADR-0024 line 41: "a `fetch` script
     that the developer runs by hand. It downloads, filters … and normalises the sources into compact CSV files under
     `tools/reference-data/data/`". The VM fetches nothing for it at run time.
   - A daily rate needs a fetch at run time, so a new line in `deploy/egress/allowed-hosts.conf`. The format is
     `<host> <port> <proto> <used-by> <reason>` (header lines 11-23). Today the file lists no rate provider.
   - The procedure is `docs/mvp/runbooks/outbound-allow-list.md` §2:
     1. a pull request with the reason;
     2. the Deploy workflow;
     3. `provision-vm.sh --steps egress`;
     4. `check-vm.sh --only firewall`.
   - The list is the PCI DSS 11.5.1.1 control (ADR-0027 row 11.5, dated note of 2026-11-10).
   - A paid rate API also brings a new kind of credential. decisions.md line 76 names only supplier and Stripe
     credentials, so where its key is kept must be decided.
3. **Storage and ownership.**
   - A new `reference` table needs a platform migration and a platform worker job (decisions.md line 73).
   - The OTA backend would read it with its read-only role and the platform cache, as it reads `reference.currencies`.
4. **Money rules.**
   - Rate age and source, and the rounding (OADR-0005 point 5 rounds each line half-up).
   - Who carries the gap between the converted fee and what the supplier bills.
   - The stored fee lines: `CardFeeLine` (`ota/backend/src/checkout/pricing-mode.ts` lines 101-114) holds `{source,
     ruleId, amount, refundable}` only, with no original amount or currency. Keeping the supplier's amount and currency
     would be a tenant migration (data-model.md §3.8).
   - The cancellation keeps the supplier fee as never refundable (OADR-0005, dated note under point 7).
5. **A domain question the repository cannot settle.** On the Stripe path Amadeus never sees a card:
   - `create-order-request.ts` lines 22-23: "`formOfPayments`: the OTA-merchant model, `other.method` for every offer
     (the traveller pays the OTA through Stripe; Amadeus never sees a card on this path)".
   - `ORDER_FORM_OF_PAYMENT = "ACCOUNT"` (line 43).
   - OADR-0010 point 7 (`ota/docs/adr/0010-stripe-gateway-and-payment-webhooks.md` line 64): "it is not forwarded to
     Amadeus (the OTA-merchant model uses `other` forms of payment)".
   - So whether the airline bills the quoted card fee at all on an `ACCOUNT` order is not recorded. If it does not,
     converting the fee only changes what the traveller pays the OTA.
6. **Tests.** The Amadeus stub answers card fees in its fixture's currency only (`tools/amadeus-stub/src/handlers/
   pricing.ts` lines 190-216, verify.md missing point 1). Tests would need a rate double and a stub answer in a second
   currency.

## 2. (b) checkout.complete without a quoted card fee

### 2.1 The code path (confirmed)

**`BookingOrchestrator.complete`** (`ota/backend/src/bookings/booking-orchestrator.service.ts` lines 1007-1024):

- It re-reads the PaymentIntent (`gateway.refresh`) and calls `checkPaymentState(prepared, state, request)`.
- It calls nothing else on the payment before the claim.

**`checkPaymentState`** (lines 1286-1328, doc comment "The PaymentIntent must hold the checkout total (step 0)") checks,
in this order:

1. `state.status === "failed"` gives `402 PAYMENT_DECLINED`.
2. Any status but `authorized` or `captured` gives `402 PAYMENT_REQUIRED`.
3. A confirmed card brand that differs from `payment.cardBrand` only logs `bookings.card_brand_differs_from_hint`
   (line 1297), with the comment "The card fee was quoted for the hint's brand …; the amount is what decides".
4. The amount held (`amountCapturable` or `amountReceived`) must equal `checkout.totalAmount`, otherwise
   `409 PAYMENT_AMOUNT_MISMATCH`.
5. A total above `expectedTotal` (or in another currency) gives `409 PRICE_CHANGED`.

It reads no capability, and it never looks at `checkout.paymentBrand`, `payment.cardFeeAmount` or
`payment.cardFeeLines`.

**`checkAirlinePayment`** (lines 1248-1284) is the only place with the rule:

- Doc comment: "A total without a quoted fee (no brand yet) holds no card fee, while the airline charges the fee of the
  card's brand: refused too."
- Line 1274: `if (checkout.paymentBrand !== card.brand())` gives `409 PAYMENT_AMOUNT_MISMATCH` with the message "The card
  fee was not quoted for this card yet. Update the payment with this card and review the total." and
  `details.reason: "card_changed"`.
- It is called only from `completeWithAirlineCard` (line 1043).

**Why the total then holds no fee:**

1. `PaymentsService.create` quotes only when `body.card` is present (`ota/backend/src/payments/payments.service.ts`
   lines 475-476, and `prepareCreate` lines 808-810: `if (hint === undefined) return { settings, amounts }`).
2. Without a quote, `cardFeeFor` gives `0` (`ota/backend/src/checkout/pricing-mode.ts` lines 93-96) and `cardFeeLinesFor`
   gives `[]` (lines 134-136).
3. `insertPayment` stores the payment and sets the checkout's `fees_amount` and `total_amount` to that fee-free total,
   with `payment_brand: brand`, where `brand = quote?.brand ?? null` (`payments.service.ts` lines 621, 703-713).
4. The PaymentIntent is created for that amount.
5. So a PaymentIntent confirmed for the payment's amount passes step 4 of `checkPaymentState`, and the booking goes on to
   Create Orders and the capture.

**The end-to-end path already runs against the fake Stripe.** Every test that uses `payCheckout` in
`ota/backend/test/integration/bookings/complete-stripe.int.test.ts` (lines 300-315) does it:

- it creates the payment with `.send({ method: "card", termsAccepted: true })`;
- it confirms it with `buildStripeConfirmation` for `checkout.totals.total.amount`;
- it completes with `201`.

### 2.2 What a caller can do with it

`completeCheckout` is `x-scope: both` (openapi line 8469). `createCheckoutPayment` returns `clientSecret` and
`providerPublicKey`, as the owner's posted payment JSON shows. So:

1. **A publishable-key or secret-key client** (an OTA's own frontend built with the SDK, decisions.md "OTAs may also
   build and deploy their own frontend with the SDK") can:
   - create the payment without `card`;
   - confirm the PaymentIntent with Stripe.js for the payment's amount;
   - call `checkout.complete`, with or without `expectedTotal`.

   The booking is made with a card fee of 0. The SDK guide calls the hint step "From the provider form's brand / BIN
   event" (`docs/velexis-sdk/sdk/docs/B3.md` lines 199-235), which is advice, not a check.
2. **A traveller on the hosted storefront** can do the same from the browser console: the client secret is on the card
   page. Then they open the complete page, which calls `checkout.complete` with `expectedTotal: payment.amount`
   (`ota/frontend/src/pages/checkout-complete.js` lines 9-12, verify.md missing point 4).
   - The hosted page itself never skips the fee. `submitReview` always sends `updatePayment({ paymentId, card: { brand:
     brand.amadeus } })` and refuses an unaccepted brand in the browser (`ota/frontend/src/pages/checkout-pay-card.js`
     lines 815-827, `acceptedBrand` lines 183-193).
   - This route is read from the code and was not tried against real Stripe.
3. **A related form of the gap: hint one brand, pay with another.** A client can send a hint whose fee is lower (a brand
   Amadeus lists no fee for, or one without OTA `payment_card` rules) and confirm another card.
   - `checkPaymentState` only logs `bookings.card_brand_differs_from_hint`.
   - The backend README documents this as **Not yet** (`ota/backend/README.md` line 466): "… `payments.card_brand` is the
     hint's brand once a hint was sent, so a card confirmed with another brand than its hint shows the hint's brand in
     `card` and was charged the hint's fee …; the amount authorised is what it checks."
   - The confirmed card's brand is not checked against `accepted_card_brands` at completion either.

**What is skipped:**

- The supplier's card fee. Whether it is owed on an `ACCOUNT` order is open (1.3, item 5).
- **The OTA's own `payment_card` fee lines, for every source, PKFare included.** `CardFees.quote` adds them only when a
  hint exists (`card-fees.ts` lines 362-392; OADR-0005 point 7, row "Card brand known").

Nothing is lost on cancellation: no card fee was charged and the payment's lines are `[]`.

### 2.3 What the decisions say

No decision requires a card fee on every Stripe card payment. The constraining texts:

- **decisions.md line 32 ("Customer payments"):** "(a) **Stripe**: online card payment with 3-D Secure." Nothing on fees.
- **ADR-0011 §A** (`docs/mvp/adr/0011-payments-stripe-and-airline-card.md`) has no card-fee rule for Stripe. Its only
  "fee" text is the settlement's "Stripe fees and Velexis fees" (line 43).
- **OADR-0005 point 7, the table row** (line 34): "| Card brand known (`checkout.updatePayment`) | Amadeus credit-card fee
  + `payment_card` rules matching `cardBrands` |". It says which fees apply once the brand is known. It does not say the
  brand must be known.
- **OADR-0004, lead decision (2) of 2026-10-24** (`ota/docs/adr/0004-airline-card-data-handling.md` line 52): "… and any
  card before a card fee was quoted is refused unsent." This is airline card only.
- **The contract, `createCheckoutPayment` "Credit-card fee."** (openapi lines 7769-7777): "`card` is optional: … create
  the payment without `card` and send the hint with **checkout.updatePayment** as soon as the form reports it, before
  confirming. When `card.brand` is given (here or later) and the storefront passes card fees on: the fee comes from …".
  A payment without a fee is a case the contract describes. No setting named "passes card fees on" exists in the code.
- **The contract, `completeCheckout` "3. Payment."** (openapi line 8285): "It must be `authorized` (manual capture) or
  `captured` (`capture_before_booking`) for exactly `totals.total` (`409 PAYMENT_AMOUNT_MISMATCH` otherwise)". It says
  nothing about the fee. `PAYMENT_AMOUNT_MISMATCH` is already in its `x-error-codes` (line 8451).
- **The flow** (`ota/docs/flows/checkout-stripe.md` §2 step 4): "When the Payment Element reports the brand and BIN, the
  storefront calls `checkout.updatePayment`". This describes the storefront and is not enforced.
- **ADR-0030 item 26** (`docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md` line 44): "When the lead
  proposes a wave, the lead lists the Proposed items that the wave's tasks name, and the owner's go for the wave accepts
  them."

So requiring a fee is a **new rule** and a **contract change** (CLAUDE.md rule 3: change the OpenAPI document and
regenerate before the handler). It needs the lead's proposal and the owner's go, recorded as Proposed (lead) until the
wave's go accepts it.

### 2.4 Tests that pin today's behaviour

- **No test asserts completion without a fee as its subject.**
- **No test covers `bookings.card_brand_differs_from_hint`.** A grep finds it only at
  `booking-orchestrator.service.ts` line 1297. `checkPaymentState` has no unit test in
  `booking-orchestrator.service.test.ts`.
- **Many integration tests depend on it.** A text scan (not run) found files that create a payment with `{ method:
  "card", termsAccepted: true }`, confirm on the fake Stripe and complete, with no `updatePayment` on that path:
  - Amadeus stub source (`cardFeeQuote: true`, `amadeus.adapter.ts` lines 300-310):
    - `ota/backend/test/integration/bookings/complete-stripe.int.test.ts` (`payCheckout`, used by `paidCheckout()` and
      most of the file's tests);
    - `bookings/guest-access.int.test.ts` (line 460);
    - `bookings/reconcile.int.test.ts`;
    - `bookings/identification-numbers.int.test.ts`;
    - `supply/golden-booking.int.test.ts` (line 544);
    - `supply/unknown-outcome-review.int.test.ts`;
    - `supply/ticketing-policy.int.test.ts`;
    - `supply/check-payable.int.test.ts`;
    - `supply/hooks-with-stored-rules.int.test.ts`;
    - `tenancy/live-environment.int.test.ts` (line 491);
    - `m3/customer-isolation.int.test.ts`.
  - PKFare source (`cardFeeQuote: false`, `pkfare.adapter.ts` line 102):
    - `supply/pkfare-one-order-per-checkout.int.test.ts` (line 280);
    - `supply/pkfare-price-reference-once.int.test.ts`.
  - `payments/account-modes.int.test.ts` and `console/review-closure.int.test.ts` mix paths with and without the hint.
  - Tests that already send the hint are unaffected, for example `supply/velexis-offer-ids.int.test.ts` lines 667-684.
  - The storefront's own flow always sends a hint, so the browser end-to-end path is unaffected.
- **A fix changes these setups.** Each must add an `updatePayment` before confirming, and confirm for the updated amount.
  That is setup, not a weakened assertion, but it puts about 13 test files in the task's Files (or 11 if the rule is
  limited to sources with `cardFeeQuote`).

### 2.5 The smallest fix, and the alternatives

**G-a (smallest): refuse a completion whose payment had no quoted fee.** Mirror `checkAirlinePayment` in
`checkPaymentState`:

- **Where:** after the two status checks, so an unconfirmed payment still answers `402 PAYMENT_REQUIRED` and can still be
  updated.
- **Condition:** refuse when `checkout.paymentBrand === null`.
  - `checkouts.payment_brand` is written only by `createPayment` (from the hint, or `null` without one) and by
    `updatePayment` (`payments.service.ts` lines 711, 1026, 1282). The refresh never writes it.
  - A non-empty `payment.cardFeeLines` is equivalent: `cardFeeLinesFor` always stores the supplier line when a quote
    exists.
- **Do not use `payment.cardBrand`.** `stateValues` fills `card_brand` with the provider's brand when no hint was sent
  (`payments.service.ts` lines 390-394, "the provider's names the card when there was no hint"; constant comment lines
  250-252). Any `getPayment` or webhook before `complete` makes it non-null, so the check would pass. A test must pin
  this: `getPayment` before `complete` must still be refused.
- **Answer:** `409 PAYMENT_AMOUNT_MISMATCH`, already in the operation's codes, with a new `details.reason`, for example
  `card_fee_not_quoted` (the name is open).
- **Message:** an authorised payment can no longer be updated (`PAYMENT_NOT_UPDATABLE`), so the message must say "start
  the payment again".
- **Effect of the refusal:** this is step 0, so nothing is claimed or voided. The recovery works today: a new
  `createPayment` replaces and voids the authorised payment (`payments.service.ts` line 37 header, line 760, `replaceOpen`
  over `REPLACEABLE_STATUSES` plus `authorized`). Otherwise the checkout expiry's `payment.void` releases it.
- **Scope choice:**
  - G-a1, every Stripe card payment: no capability read, and it also enforces the OTA's `payment_card` lines for PKFare.
  - G-a2, only when `engine.capabilitiesOf({ supplier: priced.row.supplier, supplyId: priced.row.supplyId ?? null
    }).cardFeeQuote`, as the orchestrator already reads `ticketing` at line 1137.
  - The hosted storefront sends a hint for every source, so it behaves the same under both.

**G-b (optional, on top of G-a): refuse a confirmed card whose brand differs from the hint.**

- It would replace the warning at line 1297 and reverse the documented **Not yet** (README line 466).
- It needs a brand-family map. The gateway maps Stripe brands to the main Amadeus brand only (`amadeusBrandOf`,
  `stripe.gateway.ts` lines 279-294: `visa` → `VISA`). The hint can be `VISA_DEBIT`, `VISA_ELECTRON`,
  `MASTERCARD_DEBIT` or `MAESTRO` through the OTA's accepted brands (verify.md correction 2).
- A plain equality test would refuse correct storefront payments.

**G-c (not the smallest): re-quote at completion.**

- Quote the fee again at step 0 for the confirmed card's brand and compare it with the amount held.
- Costs an extra Flight Offers Price call on every completion, adds latency and a new failure point at completion, and
  makes today's currency bug block completion as well.

**G-d (not viable): require `card` on `createPayment`.** It contradicts the contract ("`card` is optional") and the Stripe
flow: the Payment Element reports the brand only after the payment exists.

**Files a G-a task would touch (sketch; the lead fixes the list):**

- **Contract:** `ota/backend/openapi/velexis-ota-booking-api.openapi.yaml`, the `completeCheckout` "3. Payment."
  paragraph and the `createCheckoutPayment` "Credit-card fee." sentence. The frozen copy under `docs/velexis-sdk/` is not
  edited.
- **Generated:** the files the regenerate step rewrites, `packages/api-types/src/generated/ota.ts` and its copies
  (comment text only).
- **Code:** `ota/backend/src/bookings/booking-orchestrator.service.ts` (`checkPaymentState` and the header's step 0).
- **Tests:**
  - A unit or integration test of the refusal.
  - The pin that `getPayment` before `complete` is still refused.
  - A recovery test: a new payment with a hint completes.
  - The integration setups listed in 2.4.
- **Docs:**
  - `ota/backend/README.md`: the payments **Not yet** bullet at line 466 and the bookings "Read (T0)" bullet.
  - `ota/docs/flows/checkout-stripe.md` §2 step 5.
  - `ota/docs/architecture-booking.md` §2.
  - A dated note under OADR-0005 point 7 or OADR-0010.
  - The SDK CHANGELOG and the guidebook.

### 2.6 Same task as the currency fix, or a separate one?

**Separate.** The reasons:

- **No shared code file.**
  - The currency fix lives in `ota/backend/src/supply/adapters/amadeus/card-fee-request.ts` (`quotedCardFee`),
    `ota/backend/src/payments/card-fees.ts` (`pricedOfferCardFee`, header lines 12-13), their tests, and probably the
    stub `tools/amadeus-stub/src/handlers/pricing.ts`.
  - The gap fix lives in `booking-orchestrator.service.ts`, the contract and about 13 integration test files.
  - Only docs overlap: `ota/backend/README.md` and the flow file.
- **Different constraining texts.**
  - The currency fix: OADR-0005 point 6 ("No FX conversion in the MVP") and the `card-fees.ts` header sentence "An
    answer in another currency cannot be used (`502 SUPPLIER_ERROR`)". That sentence sits in the OBE-038 part of the
    header. The wave-79 acceptance (header lines 39-42) names the OBE-131 items: the capability asked first, `skipped`,
    `query`, and the call's context. The OBE-131 note (lines 34-35) keeps "`502 SUPPLIER_ERROR` for a fee that cannot be
    read" as "today's".
  - The gap fix: the `completeCheckout` contract text, OADR-0005 point 7's table, OADR-0004's airline-only rule and the
    README **Not yet**.
- **Different kind of change.** The gap fix is a new rule and a contract change for API clients (a client that never
  sends a hint breaks). That needs an owner's go as a Proposed (lead) item. The currency fix is a bug fix with a choice
  of meaning.
- **Order matters.**
  - If the gap fix lands while the currency bug stands, the owner's VM has no way left to make a test booking. Today's
    developer path (verify.md missing point 4) is exactly this gap.
  - So the gap fix should come **after** the currency fix, or in the same wave behind it.
  - CLAUDE.md rule 2 ("One task = one branch … one PR. Touch only the task's **Files**") argues against merging two
    unrelated file sets into one task.

## Open

**Needs the owner (questions not answered here):**

1. Should every Stripe card payment carry a quoted card fee before `checkout.complete` (G-a1), only payments of a source
   that quotes a supplier fee (G-a2), or neither (keep today's "the amount authorised is what it checks")? Either rule is
   a contract change for API clients.
2. Should a confirmed card whose brand family differs from the hint be refused (G-b)? This reverses a documented
   **Not yet**.
3. Should exchange-rate conversion be added at all? That means a revision of OADR-0005 point 6, a rate source, an outside
   host and who carries the exchange risk. Or does the currency fix stay within "no conversion"?
4. The order: is the gap fix planned after the currency fix (recommended above), and in which wave?

**Not settled by the repository:**

5. Whether the airline bills the Amadeus card fee on an order paid with `other.method: ACCOUNT` (the Stripe path). This
   decides what the quoted fee is for and what skipping it costs.
6. Which currency Amadeus Enterprise test answers `credit-card-fees` in. No recording exists.
7. Whether the route from the hosted storefront's browser console (2.2, item 2) works against real Stripe. Only the
   fake-Stripe integration tests show the API path. Nothing was run here.
8. The exact list of integration test files the gap fix must change comes from a text scan, not a run.
9. The new `details.reason` value and the refusal's wording are the lead's to propose.
