# R1: the decisions that govern the supplier card fee and currency at checkout

Repository `/home/user/velexis-ota`, branch `claude/intelligent-bardeen-90hhu7` at `2cec5e1d`, read only. Nothing in the
repository was changed. No worktree was made, no test was run, and no Amadeus, PKFare or Stripe host was called.
The local secrets folder and the proof folders were not read. The base is
`support2/verify.md` (in this task's folder), the checked version of the support research.

Placeholders: `<checkout id>`, `<payment id>`, `<storefront host>`. No credential, office id or real domain appears here.

## 0. Short answers

1. **`decisions.md` says nothing about a supplier card fee or about currency.** Its only payment text is the two payment
   methods and whose Stripe account (§1.1 below). The card-fee and currency rules are in ADRs, the plan, the flow, the
   contract and code headers.
2. **The 502 for a fee in another currency is a recorded, accepted lead rule, not an owner decision.**
   - Its text is in the `card-fees.ts` header (OBE-038's text).
   - It is also in the `amadeus.adapter.ts` header "Card-fee quote" (OBE-131), "accepted with the owner's go for wave
     79" under ADR-0030 item 26.
   - It is repeated in `checkout-stripe.md` §2 step 4 and in OBE-131's step 3 and Acceptance.
   - No owner "Decided" item names it.
3. **"Nothing is converted" is the rule everywhere money meets currency.** It is in:
   - OADR-0005 point 6: "No FX conversion in the MVP.";
   - multi-supplier plan §4.1: "One currency per search and no conversion";
   - plan §7: "work in no phase: currency conversion";
   - the OTA contract's 424 texts: "nothing is converted";
   - code comments: "the MVP has no exchange rates".

   Two contract descriptions still speak of conversion, for ancillaries and penalties. No code converts (§1.14).
4. **Why the fee is quoted on the Stripe path.** No decision or design text gives a reason.
   - What the texts do say: the fee is passed on to the traveller. It is `totals.cardFee`, part of the Stripe amount, and
     "Credit-card fee charged to the customer" in the schema.
   - The OTA keeps it on cancellation ("the Amadeus credit-card fee is never refundable").
   - On this path Create Orders pays the airline with `other.method` `ACCOUNT`: "Amadeus never sees a card on this path".
   - The repository does not say whether an airline applies its card fee to an order paid that way.
   - The reference contract makes the fee conditional ("and the storefront passes card fees on"). No such setting exists.
   - On the airline-card path the fee is real: "the airline charges its own fare ... plus the airline's card fee where
     applicable" (OADR-0004 point 4).
5. **Who bears the fee if it is not charged: no record says.** This is an open owner question (§5).
6. **Options against the decisions** (details in §3):

   | Option | What it contradicts |
   |---|---|
   | (B) exchange rate | OADR-0005 point 6 and the plan's no-conversion rules. Needs the owner's word. |
   | (C) fee 0 and alert | The accepted fail-closed rule, the tests that pin it, and OADR-0004 on the airline-card path. It is also a money choice (who absorbs the fee). Needs the owner's word. |
   | (D) per-OTA "do not pass on" setting | Changes OADR-0005 point 7 (accepted), needs a contract and schema change, and makes the OTA choose about a supplier fee (ADR-0030 item 6). Who absorbs the fee is again the owner's choice. Needs the owner's word. |
   | (A) zero in any currency counts as zero | No owner decision and no "no conversion" rule, since nothing is converted. It changes the accepted lead rule, so it goes as a Proposed (lead) item accepted by the owner's go (ADR-0030 item 26). |
   | (F) clearer refusal | Nothing. It keeps every decision. Contract first. The neutral wording follows ADR-0030 item 18. |
   | (E) fee in the checkout currency | Nothing, but Flight Offers Price v1.15 has no currency parameter. It cannot be done with the documented API. |

7. **Second finding** (`checkout.complete` does not require a quoted fee for a Stripe card): no decision requires a fee
   on the Stripe path.
   - The contract makes `card` optional and applies the fee only "When `card.brand` is given".
   - The README documents a card confirmed without a hint "with neither" hint nor fee.
   - The rule "no fee quoted means refused" exists only for the airline card (OADR-0004 note of 2026-10-23).
   - Closing the gap would be a contract change and a new lead proposal (§4).

## 1. The texts, quoted, by source

### 1.1 `docs/mvp/decisions.md` (wins over everything)

- A grep for card fee, surcharge, currency, conversion and exchange finds only the "Customer payments" row. Nothing on a
  supplier card fee or a currency exists in this file.
- Line 32, "Customer payments": "**Two methods.** (a) **Stripe**: online card payment with 3-D Secure. (b) **Credit card
  passed to the airline through Amadeus**: the card goes into `formOfPayments` (CREDIT_CARD) on Flight Create Orders /
  Issue and the airline charges it. ... Velexis pays PKFare for Velexis-supplied tickets from its PKFare wallet and
  recovers the cost from the OTA offline."
- Line 33, "Whose Stripe account": "**Velexis's Stripe account by default** for quick onboarding. Velexis then settles to
  the OTA."
- Line 34, "Whose supplier account": "An OTA is not shown which supplier Velexis uses: it sees an opaque id, and it may
  ask." This constrains any new error text or setting: see ADR-0030 items 6 and 18 below.
- Line 36, "Supplier engine": "The booking flow uses one interface and is the same for every supplier."

### 1.2 ADR-0030 (`docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md`, Status Proposed; the "Decided" items are in force)

- Item 1 (line 19), Decided: "I want to use suppliers as an adapter, so that the booking flow is agnostic to the
  supplier. I need a common interface, which works independently and an adapter which implements the interfaces."
- Item 4 (line 22), Decided: "The flow for all of the suppliers should remain the same."
- Item 6 (line 24), Decided: "The OTA need not to know the supplier. They should focus on selling only. ..."
- Item 7 (line 25), Decided: "I will do it offline. I would reconcile with OTA later." The record adds: "This answers
  how the ticket cost comes back from OTAs."
- Item 18 (line 36), Proposed (lead), accepted 2026-11-27: "for a Velexis source, Amadeus included, the OTA never sees the
  supplier's name, payload, error codes, call log or order reference."
- Item 26 (line 44), Proposed (lead), accepted 2026-11-27. It is how a lead's change is confirmed: "When the lead
  proposes a wave, the lead lists the Proposed items that the wave's tasks name, and the owner's go for the wave accepts
  them."
- **No ADR-0030 item is about card fees.** Fee texts appear only in the running notes:
  - OBE-219's neutral card-fee labels (line 44: "the names `supplierFee`, `supplier_quote` and `supplierCardFee`").
  - PKFare's merchant fee (line 7 and line 44). The lead asked: "Should I ask PKFare about the merchant fee first, or
    keep the fee out of the OTA's price?" The buttons were "Ask PKFare about fee" and "Fee out of OTA price", and the
    owner pressed "Ask PKFare about fee". Option (A) or (B) still "waits on PKFare's answer to Q53".
  - This is the only recorded case of a supplier payment fee put to the owner. There, whether the fee stays in a price
    was left to the owner.

### 1.3 OADR-0019 (`ota/docs/adr/0019-supplier-ingestion-engine-and-adapters.md`)

- Item 1 (line 15), Decided: the same words as ADR-0030 item 1.
- Item 2 (line 16), Decided, "One flow": "The flow for all of the suppliers should remain the same."
- Item 9 (line 23), "Capabilities", accepted 2026-11-27: "An adapter declares what it can do: search limits, extras, find
  order, ticketing, and cancel, void, refund and change. The flow skips a step whose capability is missing and never
  tests a supplier's name."
- Item 14 (line 28), "Hooks on money actions", accepted 2026-11-29: "On a money action no hook changes an amount or the
  supplier". So a fix must not be built as a rule effect at a hook; see option (D). The card-fee quote runs no hook point
  (OBE-131's merged note, `agent-tasks.md` line 4094).

### 1.4 OADR-0005 (`ota/docs/adr/0005-markup-and-fee-engine.md`, Status Accepted)

- Deciders (line 5): "OTA backend tech lead. Decided during planning; revisit when OTAs need currency conversion of fixed
  amounts, per-customer pricing, or a pricing simulator in the OTA admin."
- Point 6, "Currency" (line 26): "A fixed amount is applied only when `fixed_currency` (or `fee_rules.currency`) equals
  the offer currency; otherwise the rule's fixed part is skipped and the percentage part (if any) still applies. The OTA
  admin warns about rules whose fixed currency differs from the default currency. No FX conversion in the MVP."
- Consequences (line 57): "Fixed amounts in a foreign currency are silently skipped (with an admin warning) until FX is
  added."
- Follow-ups (line 62): "Later: ... FX for fixed amounts."
- Point 7, "Fees by step" (line 34), the row: "Card brand known (`checkout.updatePayment`) | Amadeus credit-card fee +
  `payment_card` rules matching `cardBrands`".
- Point 7, dated note of 2026-10-23 (line 40): "The card fee of a payment (the Amadeus credit-card fee plus the
  `payment_card` rules of the brand) ... the Amadeus fee never refundable".
- Point 9 (line 44): "**Airline card.** With `pricing_mode = 'net'` the engine is bypassed: selling equals net, fees are
  only the Amadeus card fee".
- Note the precedent in point 6: an OTA's own fixed fee in another currency is skipped (0), not refused. The supplier's
  card fee in another currency is refused (502). The two rules differ, and no record says why.

### 1.5 OADR-0004 (`ota/docs/adr/0004-airline-card-data-handling.md`, Status Accepted): the airline-card path

- Point 4 (line 40): "The airline charges its own fare: the Amadeus total of the order, plus the airline's card fee where
  applicable. OTA markup and OTA fees cannot be collected on this path in the MVP."
- Line 42: "`fees_amount` (Amadeus credit-card fee for the brand and BIN once known)".
- Note of 2026-10-23 (line 51): "A card of another brand than the one the Amadeus card fee was quoted for ..., or any
  card while no card fee was quoted (no brand yet: the total holds no card fee), is refused with `409
  PAYMENT_AMOUNT_MISMATCH` (`details.reason = "card_changed"`) before it is sent, so the airline never charges a fee the
  traveller did not see."
- Code: `checkAirlinePayment` (`ota/backend/src/bookings/booking-orchestrator.service.ts` lines 1255-1283) enforces it.
  `AIRLINE_CARD_ENABLED=false` (verify.md §2).

### 1.6 OADR-0010 (`ota/docs/adr/0010-stripe-gateway-and-payment-webhooks.md`, Accepted), point 6, dated note "Card fees" (line 54)

"each line of a payment's card fee is stored with the payment when the fee is quoted (`payments.card_fee_lines`, tenant
migration `0004`): the Amadeus credit-card fee, never refundable, and each OTA `payment_card` fee with its rule's
`refundable` flag at that moment ... An airline-card payment is unchanged: the airline holds the money and reverses its
charge."

### 1.7 ADR-0011 (`docs/mvp/adr/0011-payments-stripe-and-airline-card.md`, Accepted)

- **No text on a card fee for Stripe payments.** It has no "fee" rule for method (a).
- Line 27 (mode `velexis`): "Land on Velexis's Stripe balance. Velexis settles to the OTA."
- Settlements step 1 (line 43): "a monthly statement per OTA from **Stripe balance transactions** ...: captured amounts,
  minus refunds, disputes, Stripe fees and Velexis fees." So the Stripe processing fee is deducted from the OTA's
  statement, and a card fee captured from the traveller is part of "captured amounts".
- B.5 (line 60): "only brand, BIN (first 6), last 4 and the outcome". OADR-0017 line 45 cites it for the card-fee quote.

### 1.8 ADR-0012 (`docs/mvp/adr/0012-amadeus-account-model.md`, Accepted)

- **No text on a card fee or a currency.**
- Line 74: "**Velexis is the contracting and, for live ticketing, the accredited party on the shared account.**
  Commercial and IATA/ARC terms with Amadeus and with each OTA must be settled before live sales (follow-up)."
- This bears on who pays the airline for Velexis supply. See §2.

### 1.9 Other currency texts in ADRs

- OADR-0020 header (line 7), for PKFare: "a pricing stored as a priced offer is refused with `424` before sending when the
  account's wallet currency is unknown or another".
- PADR-0003 item 4 (`platform/docs/adr/0003-settlement-of-velexis-collected-payments.md` line 18): "One statement per
  tenant and **balance currency** (the currency of Velexis's Stripe balance in which the transaction settled). The
  charge's original currency and amount are kept on the line for reference." Its line 19 adds: at most 2 minor units.
- No ADR, OADR or PADR defines a "selling currency" rule or an exchange-rate source. A grep for conversion, FX, exchange
  rate, selling currency and settlement currency over the three ADR folders finds only OADR-0005 and PADR-0003.

### 1.10 Multi-supplier plan (`docs/mvp/plans/multi-supplier-plan.md`)

- §4.1 (line 263): "Business code calls an engine **action** and reacts to a fixed set of **outcomes**".
- §4.1 table (line 270): "| Price, extras | `priced`, `sold_out`, `refused`, `unavailable` | pre, post |". The card-fee
  quote uses this set (OBE-131 step 2).
- §4.1 (line 281): "One currency per search and no conversion: a source that cannot quote it is skipped."
- §4.2 (line 286): "It declares its **capabilities** in code. The flow skips a step whose capability is missing and never
  tests a supplier's name."
- §4.2 table: "| Search limits | journeys, travellers, currencies | the source is skipped for that query |". Amadeus
  declares `currencies: "any"` (`amadeus.adapter.ts` `AMADEUS_CAPABILITIES`, line 301).
- §7 (line 625): "work in no phase: currency conversion, ...".
- §9.2 (line 685): "conversion is in no phase".
- Neither §4.1 nor §4.2 mentions an unreadable fee, a fee currency or a fallback.

### 1.11 `ota/docs/flows/checkout-stripe.md` §2 step 4 (line 53)

- "When the Payment Element reports the brand and BIN, the storefront calls `checkout.updatePayment`; the backend quotes
  the Amadeus credit-card fee (Flight Offers Price `include=credit-card-fees`) plus `payment_card` fee rules, updates the
  totals and the PaymentIntent amount, and stores the fee's lines with the payment".
- 2026-12-01 (OBE-131): "whose Amadeus adapter sends the same Flight Offers Price request as before and answers today's
  `409 PRICE_CHANGED` for a fare that moved and `502 SUPPLIER_ERROR` for a fee it cannot read. The backend asks the
  capability first: for a source without it the step is skipped, with no supplier call and a supplier fee of zero, and
  only the OTA's `payment_card` fee lines apply." The choices are marked "Proposed (lead) ... 2026-12-02: accepted with
  the owner's go for wave 79."
- Step 6: "Flight Create Orders with `formOfPayments` from the storefront settings (OTA-merchant model:
  `other.method`)".

### 1.12 The task blocks in `ota/docs/plans/agent-tasks.md`

- **OBE-038** (line 1060, done).
  - Step 4 (line 1072): "`checkout.updatePayment {card: {brand, bin}}`: quote the Amadeus credit-card fee
    (`include=credit-card-fees`) plus `payment_card` rules, update totals and the PaymentIntent amount".
  - **Its Acceptance (lines 1074-1077) says nothing about the 502, the fee or its currency.** The currency rule is the
    code header it wrote (§1.13).
- **OBE-131** (line 4073, done).
  - Step 3 (line 4084): "`CardFees.quote` (line 373) asks the capability of the priced offer's source. With it, it calls
    the engine and maps each outcome to the error of today. Without it, the step is skipped: no adapter call, no
    `supplier_requests` row and a supplier fee of zero".
  - Acceptance (lines 4088-4090):
    - "For a priced offer whose source declares no card-fee quote, `CardFees.quote` makes no adapter call and answers
      the OTA's fee lines with a supplier fee of zero."
    - "For Amadeus nothing changes: the payments integration tests pass unchanged, and the quote's request body is
      byte-equal to today's."
    - "No test is deleted or weakened."
  - The merged note (line 4094) says its choices are "Proposed (lead) ... 2026-12-02: accepted with the owner's go for
    wave 79". That note also says "the card-fee quote runs no hook point".
- No payments integration test asserts the card-fee 502. The 502 is pinned by unit tests only (§1.15).

### 1.13 Code headers that record the rule

- `ota/backend/src/payments/card-fees.ts` lines 7-13 (OBE-038): "A brand the answer lists no fee for costs nothing. An
  answer whose offers have another grand total than the priced ones means the fare moved: `409 PRICE_CHANGED` ... An
  answer in another currency cannot be used (`502 SUPPLIER_ERROR`)."
- Same file, lines 20-40 (OBE-131): "Its outcome other than `priced` answers its error, which is today's: `409
  PRICE_CHANGED` (`fare_changed`) for a fare that moved, `502 SUPPLIER_ERROR` for a fee that cannot be read".
  - Lines 39-42: "the capability asked before the fee that the priced offer holds, the value `skipped` ... 2026-12-02:
    accepted with the owner's go for wave 79."
- `ota/backend/src/supply/adapters/amadeus/amadeus.adapter.ts` lines 199-222, "Card-fee quote" (OBE-131):
  - "an entry of the brand in another currency or form `unavailable` with today's `502 SUPPLIER_ERROR`, and otherwise
    `priced` with the brand's fee summed over the offers, zero when the answer lists none."
  - The marking: "Proposed (lead), made after the owner's go for wave 78 ...: ... a moved fare as `refused` and an
    unreadable fee as `unavailable`, and `cardFeeQuote: true` with the code behind it. 2026-12-02: accepted with the
    owner's go for wave 79."
- `ota/backend/src/supply/adapters/amadeus/card-fee-request.ts` lines 36-40 (`quotedCardFee` JSDoc): "An entry in another
  currency, or with an amount that is not a decimal, cannot be used: `undefined`." The check is at line 59.
- `ota/backend/src/payments/card-fees.ts` `pricedOfferCardFee` (lines 152-173): "else `undefined` (the fee has to be
  quoted)". The check is `fee.amount.currency !== currency`.
- `ota/backend/src/supply/adapters/amadeus/create-order-request.ts`:
  - Lines 22-23: "`formOfPayments`: the OTA-merchant model, `other.method` for every offer (the traveller pays the OTA
    through Stripe; Amadeus never sees a card on this path)."
  - Lines 38-43: "The form of payment of the OTA-merchant model: the OTA settles with the airline on its account (contract
    step 5: `other.method` ACCOUNT, CASH or NONREFUNDABLE). The storefront settings have no column for it yet, so it is
    this constant." The constant is `ORDER_FORM_OF_PAYMENT: OtherPaymentMethod = "ACCOUNT"`.
- No-conversion comments in code:
  - `ota/backend/src/supply/interface/adapter.ts` line 480: "a source that cannot quote it is skipped, nothing is
    converted";
  - `supply/engine/merge.ts` line 7: "One currency, no conversion";
  - `console/customers.repository.ts` line 13: "the MVP has no exchange rates";
  - `supply/rules/search-settings.ts` line 39: "there are no exchange rates".

### 1.14 The OpenAPI document (`ota/backend/openapi/velexis-ota-booking-api.openapi.yaml`)

`checkout.updatePayment` (`operationId: updatePayment`, line 8095):

- Line 8099: "re-quotes the credit-card fee and updates the amount of the **same** provider payment, so the fee always
  follows the card the customer actually entered."
- Lines 8113-8117, "**Fee.**": "the fee for that brand comes from the priced offer's `creditCardFees`; if not loaded for
  it, NestJS calls **Flight Offers Price** ... and stores the new priced offer; the OTA card surcharge (`fee_rules`) is
  added. `checkout.totals.cardFee`, `totals.total` and `checkouts.version` are updated."
  - Note: the text says "stores the new priced offer". `CardFees.quote` (`card-fees.ts` lines 362-392) returns the
    quote and stores no priced offer. This is a contract-versus-code difference, not a decision.
- Line 8128: "Provider errors → `502 PAYMENT_PROVIDER_ERROR` (nothing changed); Amadeus errors / timeouts → `502` /
  `503` / `504` (nothing changed, retry)." The reference copy is
  `docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml` line 6900.
  - **The contract does not name an unreadable fee, or a fee in another currency.** "Amadeus errors" is the nearest
    text. "retry" does not help when the cause is a currency: the retry sends the same request.
- "**Airline card**": "The Amadeus credit-card fee for the brand and BIN is quoted exactly as above, without OTA card
  surcharges".
- `x-error-codes` lists `SUPPLIER_ERROR`. The 502 response is `PaymentProviderError` (line 25518): "SUPPLIER_ERROR (the
  supplier returned an error that could not be mapped to a more specific code; any authorisation was voided)".
- The catalogue: `SUPPLIER_ERROR: { status: 502, ... "The supplier returned an error that could not be mapped to a more
  specific code." }` (`packages/errors/src/generated/catalogue.ts` line 338).

`checkout.createPayment` (`operationId: createCheckoutPayment`, line 7746):

- Lines 7769-7777, "**Credit-card fee.**": "`card` is optional ... create the payment without `card` and send the hint
  with **checkout.updatePayment** ... When `card.brand` is given (here or later) **and the storefront passes card fees
  on**: the fee comes from the priced offer's `creditCardFees` ... and sets `totals.cardFee` (Amadeus fee plus
  `fee_rules` card surcharges)".
- **No storefront setting "passes card fees on" exists.** A grep finds the phrase only in the two OpenAPI copies (line
  7772; reference line 6631) and the generated types. verify.md §5 confirms there is no such switch.

Schemas:

- `CheckoutTotals` (line 38110): "`total = offer + ancillaries + cardFee` (a null cardFee counts as 0). ... the
  credit-card fee depends on the card and is always the separate `cardFee`".
- `CheckoutTotals.cardFee` (line 38139): "Credit-card fee of the card hint given to createPayment / updatePayment:
  Amadeus credit-card-fees for that brand (+ BIN) plus OTA card surcharges from fee_rules. Null while no card is known or
  when none applies."
- `BookingTotals.cardFee` (line 39990): "Credit-card fees charged (sum of Payment.cardFee of the captured payments, =
  CheckoutTotals.cardFee at booking time)".
- `PricedOffer.creditCardFees` (line 36854): "Fee per card brand (include credit-card-fees); not part of price.total."

"Nothing is converted" in the contract:

- `FailedDependency` (lines 23455-23459): "SUPPLIER_NOT_CONFIGURED (for example, flights.price answers it for offers of a
  source paid from a supplier balance while that balance's currency is not known yet or is not the offers' currency:
  nothing is converted)."
- `PaymentFailedDependency` (lines 25483-25490) says the same for checkout.complete.

Inconsistency found (no decision): two contract descriptions describe conversion that no code does.

- Line 6659, ancillaries: "Ancillary selling price = Amadeus price (`included.*.price`, currency-converted only if
  Amadeus returns another currency)".
- Line 6777: "Penalties are the airline's maximum amounts converted to the search currency when needed".
- A grep of `ota/backend/src` finds no exchange rate or conversion code.

Schema (reference DDL, copied as tenant migration `0001`): `bookings.card_fee_amount`, "Credit-card fee charged to the
customer (payments.card_fee_amount of the booking's payment)" (`ota/backend/migrations/tenant/0001_baseline.sql` line
705; `docs/velexis-sdk/db/tenant.sql` line 705).

### 1.15 Repository rules (`CLAUDE.md`) that bind any fix

- Rule 1: "If a task conflicts with them, stop and ask."
- Rule 3: "Change the OpenAPI document and regenerate types before writing handlers." ADR-0006 line 25: "Additive
  changes only, unless a new ADR approves a breaking change."
- Rule 4: "**Never delete, skip or weaken a test** to get green." These tests pin today's refusal:
  - `card-fee-call.test.ts` lines 147-158: "answers unavailable with today's 502 SUPPLIER_ERROR for a fee it cannot
    read", a USD 1.20 entry against an EUR query.
  - `card-fee-request.test.ts` lines 32-45: `quotedCardFee(included, "VISA", ["2"], "USD", 2)` is undefined, and
    `"1,20"` is undefined.
  - `card-fees.test.ts` line 122-126: `pricedOfferCardFee(fees, "VISA", ["off_A"], "USD", 2)` is undefined.

  Every fixture fee in them is non-zero (1.20, 0.30, 1.50, 9.99, 0.80). So option (A) needs no existing expectation
  changed. Option (C) changes the expectation of `card-fee-call.test.ts` lines 147-158. That is only allowed once the
  decision is changed, with a test that pins the new rule.
- Rule 5: "The platform never touches tenant schemas, and the OTA backend never writes platform tables." This bounds where
  an alert for Velexis staff (option C) can be written.

## 2. Why Velexis quotes the airline's card fee when Stripe charges the card

What the records say the fee is:

- It is passed on to the traveller.
  - OADR-0005 point 7 applies "Amadeus credit-card fee + `payment_card` rules" when the brand is known.
  - The contract puts it in `totals.cardFee` and in the Stripe amount: `total = offer + ancillaries + cardFee`.
  - The schema calls it "Credit-card fee charged to the customer".
  - The contract's purpose sentence is "so the fee always follows the card the customer actually entered" (line 8099).
- The OTA keeps it on cancellation: "the Amadeus fee never refundable" (OADR-0005 point 7 note; OADR-0010 point 6).

What no record says:

- **No decision, ADR or plan gives the reason to pass an airline card fee on to the traveller on the Stripe path.**
  - On that path the airline is paid by the agency. Create Orders sends `other.method` `ACCOUNT`, "the OTA settles with
    the airline on its account" and "Amadeus never sees a card on this path" (`create-order-request.ts` lines 22-23,
    38-43).
  - The Amadeus capability says `ticketing.payment: "agency"` (`amadeus.adapter.ts` line 304).
  - The Amadeus specification describes the sub-resource as "**credit-card-fees** to get the credit card fee applied on
    the booking" (`FlightOffersPrice_v1_Version_1.15_swagger_specification.json` line 301). It describes `payments` as
    "payment information for retrieve eventual credit card fees" (line 1980).
  - **The repository does not say whether an airline applies that fee to an order paid with `other.method`.**
- The reference contract foresaw two forms of payment for a provider payment (reference OpenAPI lines 7065-7069):
  - the "OTA-merchant model: `other.method` (ACCOUNT / CASH / NONREFUNDABLE) or `b2bWallet`";
  - the "card pass-through model (Amadeus `paymentCardRequired`, PSP card forwarding): `creditCard`".

  The pass-through model has the airline charge the card, so its fee would apply there. Only the OTA-merchant model is
  built for Stripe. The fee also depends on "the storefront passes card fees on" (createPayment), and that setting does
  not exist. The built code always passes the fee on when a brand is sent.
- The best reading (an inference, not a record) is this. The contract was written for both models, and the built
  OTA-merchant path kept the airline-card fee step without a decision that the fee applies to it.

Who bears the fee if it is not charged:

- **No record says.** The texts that touch it:
  - On the Stripe path in `velexis` mode the captured amount goes to the OTA's statement less "Stripe fees and Velexis
    fees" (ADR-0011 Settlements step 1). So today the traveller's card fee is money the OTA receives, and Stripe's own
    fee is a cost the OTA bears either way.
  - For Velexis supply, Velexis is "the accredited party on the shared account" (ADR-0012 line 74). The ticket cost
    comes back from the OTA "offline" (ADR-0030 item 7).
  - If an airline did charge a card-related amount to the agency, the repository does not say whether it would be part
    of the ticket cost Velexis recovers, or Velexis's own cost.
- On the airline-card path the answer is clear: the airline charges the fee to the traveller's card itself. Not showing
  it would break OADR-0004 point 4 and its 2026-10-23 note ("so the airline never charges a fee the traveller did not
  see").

## 3. The six options against the decisions

| Option | Contradicts a decision? | Texts it meets | Owner's word needed? |
|---|---|---|---|
| (A) An entry of fee zero, in any currency, counts as zero | No owner decision and no "no conversion" rule (zero needs no rate). It does change the accepted lead rule: "An answer in another currency cannot be used (`502 SUPPLIER_ERROR`)" (`card-fees.ts` lines 12-13); "an entry of the brand in another currency or form `unavailable`" (`amadeus.adapter.ts` lines 214-215, accepted with the go for wave 79); `checkout-stripe.md` §2 step 4. | OADR-0005 point 6's spirit (a foreign-currency fixed amount is skipped, not refused) supports it. No existing test expectation changes (every fixture fee is non-zero). It helps only if the real answer is `"0.00"` in another currency. The stub answers `"0.00"` in EUR for an unlisted brand (`tools/amadeus-stub/src/handlers/pricing.ts` lines 190-216), and no real answer was recorded (fixture `"source": "synthetic"`). | Not as an owner decision: a Proposed (lead) item accepted with the owner's go for its wave (ADR-0030 item 26, line 44). |
| (B) Convert a foreign-currency fee with an exchange rate | **Yes.** OADR-0005 point 6: "No FX conversion in the MVP." Plan §4.1: "One currency per search and no conversion". Plan §7: "work in no phase: currency conversion". Contract 424 texts: "nothing is converted". | No rate source exists ("the MVP has no exchange rates", `customers.repository.ts` line 13). It would need a new outside host, a new dependency and a rate policy. OADR-0005's Deciders line names FX as a trigger to revisit the record. | **Yes**, and an OADR-0005 revision. |
| (C) A foreign-currency or unreadable fee: charge no supplier fee (0), record and alert | **Yes, for the accepted rule.** The texts of (A), plus OBE-131 step 3 ("maps each outcome to the error of today") and the pinned test (`card-fee-call.test.ts` lines 147-158). **On the airline-card path it contradicts OADR-0004** point 4 and its 2026-10-23 note: the airline would charge a fee the traveller did not see. | It is a money choice no record makes (who absorbs the fee, §2). Precedent: the owner kept the parallel PKFare question as the owner's own decision (ADR-0030, Q53). An OTA-side alert must not name the supplier or its codes (ADR-0030 item 18). A Velexis-staff alert must not make the OTA backend write platform tables (`CLAUDE.md` rule 5). The contract's "Null ... when none applies" (line 38140) could carry a zero supplier fee. OBE-131 already accepted "a supplier fee of zero" for a source without the capability. | **Yes** (money; replaces a pinned behaviour). If chosen, scope it to the Stripe (collected) path only and keep the refusal for the airline card. |
| (D) A per-OTA setting not to pass on the supplier's card fee (skip the quote) | Not `decisions.md`. It changes OADR-0005 point 7's row (Accepted): "Card brand known ... Amadeus credit-card fee + `payment_card` rules". The contract already words the fee as conditional ("and the storefront passes card fees on", line 7772), so the change fits the contract's own idea. | Contract first: a new storefront-settings member in the OpenAPI, a tenant migration and a console section (ADR-0006 line 25, additive). It must not be a rule effect at a hook (OADR-0019 item 14; items 11-12 fix the effects). It must not test a supplier's name (OADR-0019 item 9). It asks the OTA to decide about a supplier fee though "The OTA need not to know the supplier" (ADR-0030 item 6). It must not apply to the airline card (OADR-0004 point 4). It does not help an OTA that keeps passing the fee on. | **Yes** (money: who absorbs a fee the OTA does not pass on; and whether an OTA on Velexis supply may decide it). |
| (E) Ask Amadeus for the fee in the checkout currency | No decision is contradicted. **The documented API does not allow it.** Flight Offers Price v1.15 takes only the body, `include` and `forceClass` (spec lines 300 and 316). `FlightOfferPricingIn` has `type`, `flightOffers`, `payments`, `travelers` and `additionalInformation`, and no currency member. | The posted offers already carry the checkout currency in `price.currency`: a pricing answer in another currency is refused (`priced-offer-reader.ts` line 56). The spec does not say which currency a fee is in. Only Flight Offers Search takes a `currencyCode`. Whether an office or account setting at Amadeus changes the fee's currency is outside the repository. | No decision needed. It is a fact question for Amadeus, outside the repository. |
| (F) Keep refusing, with a clear specific error and storefront text | **No.** It keeps every rule above. | Contract first: a `details.reason` on `SUPPLIER_ERROR`, or a new code in the error catalogue (generated from the OpenAPI), then the storefront mapping (`errors.js` line 65) and a new i18n text. Today there is only the title "The airline could not complete this request" (`i18n.js` line 835), no `stateHint.supplier-error` key, and "Try again" repeats the same request (verify.md §3). Neutral wording: no supplier name, payload or error code for a Velexis source (ADR-0030 item 18), and nothing that reveals the supplier (`decisions.md` line 34). It does not unblock the owner's test checkout. | Not as an owner decision: a Proposed (lead) item under ADR-0030 item 26. |

Combinations are possible, for example (A) with (F). The choice among them is the owner's and is not made here.

## 4. The second finding against the decisions

- What the code does:
  - `checkPaymentState` (`booking-orchestrator.service.ts` lines 1286-1310) checks the PaymentIntent's status and held
    amount against the checkout total, and `expectedTotal`.
  - A brand that differs from the hint only logs `bookings.card_brand_differs_from_hint` (line 1297).
  - Nothing requires a quoted fee.
- What the texts say:
  - The contract makes the hint optional. createPayment: "`card` is optional"; the fee applies "When `card.brand` is
    given (here or later) and the storefront passes card fees on" (lines 7769-7777).
  - `cardFee` is "Null while no card is known or when none applies" (line 38140).
  - `ota/backend/README.md` line 457: "`cardHint` and `cardFee` of a payment name an Amadeus brand only: a card confirmed
    without a hint keeps the provider's brand in `card` (`JCB`), with neither."
  - Line 466 (**Not yet**): "the amount authorised is what it checks."
- **No decision requires a quoted card fee for a Stripe card payment.** The "no quote, no payment" rule exists only for
  the airline card (OADR-0004 note of 2026-10-23; `checkAirlinePayment`).
- So the hosted storefront refuses a payment that any API client can complete without the fee. Closing the gap would add
  a refusal to `checkout.complete`. That is a contract change, and it is not covered by any record.
- It bears on the options:
  - (C) and (D) make the gap matter less, because zero becomes an allowed outcome.
  - (A) and (F) leave it as it is.

## 5. Open: needs the owner, or the repository cannot settle

1. **Who bears the airline's card fee when it is not passed on** (options C and D), on Velexis supply and on an OTA's own
   source. No record answers it. ADR-0030 item 7 (the "offline" recovery of ticket cost) does not say whether it covers
   such a fee.
2. **Whether the airline applies its card fee at all to an order paid with `other.method` `ACCOUNT`** (the Stripe path).
   If not, the fee passed on today is a charge with no matching airline cost. The repository cannot settle this; only
   Amadeus or the airline can.
3. **Whether an OTA on Velexis supply may choose to pass the supplier's card fee on or not** (D), given ADR-0030 item 6
   ("The OTA need not to know the supplier").
4. **Which fallback, if any, the owner wants:**
   - (C), charging zero and alerting, against today's accepted fail-closed rule;
   - or keeping the refusal, (A) and/or (F).
5. **Whether the second finding should be closed** (`checkout.complete` refusing a Stripe card without a quoted fee).
   This is a contract change no record covers. Not proposed here.
6. **Which field of the owner's stored answer failed** (currency, missing amount, or amount form). Only the
   `supplier_requests` row on the VM shows it (verify.md "Open"). If it is a non-zero fee in another currency, (A) does
   not help.
7. **Whether Amadeus Enterprise test answers a fee entry for every posted brand, and in which currency** (offer currency
   or office currency). No recording exists, and the specification does not say.
8. **The two contract descriptions that speak of conversion** (ancillaries line 6659, penalties line 6777) disagree with
   the no-conversion rule and the code. This is a documentation point for the lead, not for this fix.
9. **The contract's "and stores the new priced offer"** (updatePayment, line 8114) does not match the code, which stores
   no priced offer for a quote (`CardFees.quote`, `card-fees.ts` lines 362-392). This is a documentation point.
