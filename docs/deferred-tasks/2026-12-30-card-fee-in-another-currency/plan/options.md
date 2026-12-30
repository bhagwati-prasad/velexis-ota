# Card fee in another currency: the options for the fix task (plan only)

Written 2026-12-29, read-only against `2cec5e1d` on `claude/intelligent-bardeen-90hhu7`. Nothing in the repository was
changed, no worktree was made, no test was run, and no Amadeus, PKFare or Stripe host was called.
The local secrets folder and the proof folders were not read. Placeholders: `<OTA key>`, `<requestId>`.

Sources: the four research reports in this folder (`r1-decisions.md`, `r2-amadeus.md`, `r3-code.md`,
`r4-fx-and-gap.md`), `../support2/verify.md`, and the code at `2cec5e1d`. Every claim cites file and function or line.
The brief of the recommended option is `brief-draft.md` in this folder.

The owner's words (2026-12-29), to the lead's question "Should I plan a fix task so a card fee in another currency
stops blocking checkout?": **"Plan the fix task"**. This is a plan only. Nothing is built until the owner's later go.

## 0. Short answer

- **Recommended: A + C on the card path, plus one warning log line** (§3).
  - A zero fee in any currency counts as zero.
  - On a Stripe card payment, an offer whose supplier fee comes only in another currency adds no supplier fee. A
    warning line is logged. The OTA's own `payment_card` fees still apply.
  - The airline card keeps today's `502 SUPPLIER_ERROR` for a non-zero fee in another currency.
  - An unreadable fee keeps today's `502` on both paths.
  - Nothing is converted.
- **Size:** M, about 7 agent-hours, 24 Files (`brief-draft.md`).
- **It needs the owner's word (Q1).** A non-zero fee stops being charged on the card path. That changes an accepted lead
  rule, and it is a money choice.
- **The complete-without-fee gap** should be a separate task after this one (Q3). Fixing it first would close the only
  developer path to a test booking on the owner's VM (verify.md, missing point 4).
- **Unknown, and settled only on the VM:** which field of the stored answer failed. The fix unblocks the VM only if
  the cause is the currency (Q4).

## 1. What is established (from the research, checked)

1. **The 502 has one source.** `AmadeusCardFeeCall.send` answers `unavailable` with
   `AppError("SUPPLIER_ERROR", { message: "The supplier's card fee could not be read." })` when `quotedCardFee` returns
   `undefined`.
   - The 502 is at `ota/backend/src/supply/adapters/amadeus/card-fee-call.ts` lines 78-84.
   - The rule is in `quotedCardFee`, `ota/backend/src/supply/adapters/amadeus/card-fee-request.ts` lines 41-65, test at
     line 59. A matching brand-and-offer entry gives `undefined` when its `amount` is not a string matching
     `/^\d+(?:\.\d+)?$/`, or when its `currency` is not the query's currency. This check runs before the sum, so even
     `"0.00"` in another currency fails.
   - verify.md §1 confirms it.
2. **The check runs on every "Review total".**
   - The storefront prices without card hints (`ota/frontend/src/pages/offer.js` `PRICE_INCLUDE`, line 59). So
     `pricedOfferCardFee` (`ota/backend/src/payments/card-fees.ts` lines 157-173) returns `undefined`.
   - `CardFees.quote` (lines 362-392) then calls the engine and throws every outcome but `priced` (lines 388-390).
   - The caller is `PaymentsService.update`, `ota/backend/src/payments/payments.service.ts` line 1219.
   - Nothing is held or charged. The quote throws before `gateway.updateAmount` (line 1229). The owner's payment JSON
     shows `amountAuthorized 0.00`.
3. **The checkout currency is the search currency.**
   - `CardFees.prepare` sets `currency: row.currency` (card-fees.ts lines 331 and 349).
   - The owner's checkout is in USD. The stub answers fees only in EUR (`tools/amadeus-stub/src/handlers/pricing.ts`
     `creditCardFeesFor`, lines 190-217). No real Amadeus card-fee answer was ever recorded: fixture
     `credit-card-fees.json` is `"source": "synthetic"`.
4. **Amadeus cannot be asked for another currency.**
   - Flight Offers Price v1.15 takes only the body, `include` and `forceClass`
     (`docs/amadeus-api/FlightOffersPrice_v1_Version_1.15_swagger_specification.json`, path
     `/shopping/flight-offers/pricing`).
   - `CreditCardFee` has its own `currency`, with no description of which currency it is (r2 §2.2).
5. **No exchange rate exists anywhere in the repository** (r4 §1.1). `reference.currencies` has no rate column
   (`platform/backend/migrations/reference/0001_baseline.sql` lines 14-23).
6. **On the Stripe path Amadeus never sees a card.** Create Orders pays with `other.method` `ACCOUNT`:
   - `ota/backend/src/supply/adapters/amadeus/create-order-request.ts` lines 22-23: "the traveller pays the OTA through
     Stripe; Amadeus never sees a card on this path";
   - `ORDER_FORM_OF_PAYMENT = "ACCOUNT"`, lines 38-43.

   **The repository does not say whether an airline bills a card fee on such an order** (r1 §2).
7. **On the airline-card path the fee is real.** OADR-0004 point 4: the airline charges "the airline's card fee where
   applicable" (quoted in §2).
8. **The gap.** `checkout.complete` does not require a quoted card fee for a Stripe card payment.
   - `checkPaymentState`, `ota/backend/src/bookings/booking-orchestrator.service.ts` lines 1286-1328, checks status and
     amount only. A brand that differs from the hint is only logged (line 1297).
   - The "no fee quoted, refused" rule exists only in `checkAirlinePayment` (lines 1248-1284, test at line 1274).
   - No decision requires a fee on the Stripe path (r4 §2.3).

## 2. The decisions that constrain the fix (exact text)

### `docs/mvp/decisions.md` (wins over everything)

**It holds no text on a supplier card fee, on a currency or on conversion.** A grep finds only the payments row.

- Line 3: "To change a decision, edit this file first, then the ADR that records it, then the plans."
- Line 32: "**Two methods.** (a) **Stripe**: online card payment with 3-D Secure. (b) **Credit card passed to the
  airline through Amadeus**: the card goes into `formOfPayments` (CREDIT_CARD) on Flight Create Orders / Issue and the
  airline charges it."
- Line 34: "An OTA is not shown which supplier Velexis uses: it sees an opaque id, and it may ask."
- Line 36: "**One ingestion engine with supplier adapters.** The booking flow uses one interface and is the same for
  every supplier."
- Line 74: "**Contracts first**: API changes start in an OpenAPI document."
- Line 76: "Raw card data is never stored or logged."

### ADRs and OADRs

- **ADR-0030 item 1** (`docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md` line 19), Decided (owner,
  2026-11-24): "I want to use suppliers as an adapter, so that the booking flow is agnostic to the supplier. I need a
  common interface, which works independently and an adapter which implements the interfaces."
- **ADR-0030 item 4** (line 22), Decided: "The flow for all of the suppliers should remain the same."
- **ADR-0030 item 6** (line 24), Decided: "The OTA need not to know the supplier. They should focus on selling only."
- **ADR-0030 item 7** (line 25), Decided: "I will do it offline. I would reconcile with OTA later." The record adds:
  "This answers how the ticket cost comes back from OTAs."
- **ADR-0030 item 18** (line 36), Proposed (lead), accepted: "for a Velexis source, Amadeus included, the OTA never sees
  the supplier's name, payload, error codes, call log or order reference."
- **ADR-0030 item 26** (line 44), Proposed (lead), accepted: "When the lead proposes a wave, the lead lists the Proposed
  items that the wave's tasks name, and the owner's go for the wave accepts them."
- **OADR-0019 item 9** (`ota/docs/adr/0019-supplier-ingestion-engine-and-adapters.md` line 23): "An adapter declares
  what it can do: search limits, extras, find order, ticketing, and cancel, void, refund and change. The flow skips a
  step whose capability is missing and never tests a supplier's name."
- **OADR-0019 item 14** (line 28): "On a money action no hook changes an amount or the supplier".
- **OADR-0005 point 6** (`ota/docs/adr/0005-markup-and-fee-engine.md` line 26): "**Currency.** A fixed amount is
  applied only when `fixed_currency` (or `fee_rules.currency`) equals the offer currency; otherwise the rule's fixed
  part is skipped and the percentage part (if any) still applies. The OTA admin warns about rules whose fixed currency
  differs from the default currency. No FX conversion in the MVP."
- **OADR-0005 line 5** (Deciders): "revisit when OTAs need currency conversion of fixed amounts, per-customer pricing,
  or a pricing simulator in the OTA admin."
- **OADR-0005 line 57**: "Fixed amounts in a foreign currency are silently skipped (with an admin warning) until FX is
  added."
- **OADR-0005 point 7**, its table row (line 34): "| Card brand known (`checkout.updatePayment`) | Amadeus credit-card fee
  + `payment_card` rules matching `cardBrands` |".
- **OADR-0005 point 9** (line 44): "**Airline card.** With `pricing_mode = 'net'` the engine is bypassed: selling equals
  net, fees are only the Amadeus card fee".
- **OADR-0004 point 4** (`ota/docs/adr/0004-airline-card-data-handling.md` line 40): "The airline charges its own fare:
  the Amadeus total of the order, plus the airline's card fee where applicable. OTA markup and OTA fees cannot be
  collected on this path in the MVP."
- **OADR-0004, 2026-10-23 note** (line 51): "... or any card while no card fee was quoted (no brand yet: the total holds
  no card fee), is refused with `409 PAYMENT_AMOUNT_MISMATCH` (`details.reason = "card_changed"`) before it is sent, so
  the airline never charges a fee the traveller did not see."
- **OADR-0010 point 7** (`ota/docs/adr/0010-stripe-gateway-and-payment-webhooks.md` line 64): "it is not forwarded to
  Amadeus (the OTA-merchant model uses `other` forms of payment)."
- **ADR-0006 line 18** (`docs/mvp/adr/0006-contract-first-openapi.md`): "The copy under `docs/velexis-sdk/` is frozen as
  the original design and is no longer edited."
- **ADR-0006 line 25**: "1. Edit the OpenAPI document. Additive changes only, unless a new ADR approves a breaking
  change."
- **Platform PADRs:** none mentions a card fee (r3 §2). PADR-0003 item 4 (settlements in the balance currency) records
  Stripe's conversion after a charge settles. It gives no rate before a payment (r4 §1.1).

### Plan and accepted lead rules

- **Multi-supplier plan** (`docs/mvp/plans/multi-supplier-plan.md`):
  - line 270: "| Price, extras | `priced`, `sold_out`, `refused`, `unavailable` | pre, post |". No new outcome may be
    added.
  - line 281: "One currency per search and no conversion: a source that cannot quote it is skipped."
  - line 286: an adapter "reads answers into neutral objects, classifies failures".
  - line 625: "work in no phase: currency conversion".
- **The rule that answers 502 today is a lead rule, not an owner decision.** The owner accepted it with the go for wave
  79:
  - `ota/backend/src/payments/card-fees.ts` lines 12-13 (OBE-038): "An answer in another currency cannot be used (`502
    SUPPLIER_ERROR`)."
  - `ota/backend/src/supply/adapters/amadeus/amadeus.adapter.ts` lines 214-222: "an entry of the brand in another
    currency or form `unavailable` with today's `502 SUPPLIER_ERROR`", then "Proposed (lead) ... an unreadable fee as
    `unavailable` ... 2026-12-02: accepted with the owner's go for wave 79."
  - `ota/docs/flows/checkout-stripe.md` §2 step 4 (line 53): "answers today's `409 PRICE_CHANGED` for a fare that moved
    and `502 SUPPLIER_ERROR` for a fee it cannot read".
  - OBE-131's Acceptance (`ota/docs/plans/agent-tasks.md` block at line 4073): "For Amadeus nothing changes".
- **Repository rules:**
  - `AGENTS.md` line 117: "Never delete, skip (`.skip`, `xit`), focus (`.only`), loosen (weaker matchers, broader
    snapshots) or slow down (longer timeouts) a test to make CI green. If a test is wrong, say so in the PR, explain
    why, and fix it as a visible, separate change."
  - `AGENTS.md` line 119: "A bug fix starts with a failing test."
- **The OTA contract's change rule** (`ota/backend/openapi/README.md` §4, lines 68-80):
  - additive: "A clearer description that does not change behaviour";
  - breaking: "Changing the meaning of an existing field, parameter or code".

## 3. The options

Letters follow r1 (A to F). r3 used other letters for the same ideas:

| This file | r1 | r3 | Idea |
|---|---|---|---|
| A | A | A | a zero fee counts as zero, whatever its currency |
| B | B | C | convert with an exchange rate |
| C | C | B | a fee only in another currency counts as zero (not charged), logged |
| D | D | E (OTA setting) | a per-OTA setting not to pass the supplier's card fee on |
| E | E | (none) | ask Amadeus for the fee in the checkout currency |
| F | F | D | keep refusing, with a clear, final refusal |
| G | (new) | (new) | no supplier card-fee quote on the Stripe path at all |
| H | (new) | E (environment) | C, but only in the test environment |
| W | (new) | (none) | no code: sell in the fee's currency (operations) |
| Gap-1 to Gap-4 | (§4) | F | `checkout.complete` refuses a card payment without a quoted fee |

"Traveller" means the person paying on the storefront. "Card path" means a Stripe card payment
(`pricing_mode = markup_rules`). "Airline card" means an airline-card payment (`pricing_mode = net`, off today:
`AIRLINE_CARD_ENABLED=false`, `ota/backend/src/config.ts` lines 444-448).

### A. A zero fee counts as zero, whatever its currency

- **Traveller sees:** no 502 when the fee entry is `"0.00"` in another currency; the total holds no supplier fee. A
  non-zero fee in another currency still gives "The airline could not complete this request" and "Try again".
- **OTA charges and bears:** nothing changes in money; zero is zero.
- **Decisions:**
  - It keeps OADR-0005 point 6: nothing is converted.
  - It keeps every owner decision.
  - It revises the accepted lead rule "An answer in another currency cannot be used" (card-fees.ts lines 12-13) for
    zero only. That goes as Proposed (lead), accepted with the owner's go (ADR-0030 item 26).
- **Risk:** low. It fixes the owner's VM only if the stored entry is a zero fee. That is unknown (Q4).
- **Size:** S, about 2-3 agent-hours.
- **Files** (about 9):
  - `card-fee-request.ts` (`quotedCardFee`, line 59) and its test;
  - `card-fee-call.test.ts`; `card-fees.test.ts`;
  - optionally `card-fees.ts` `pricedOfferCardFee` (line 167);
  - the `card-fees.ts` and `amadeus.adapter.ts` headers, `checkout-stripe.md`;
  - `ota/docs/pci/data-flow.md` (the `amadeus.adapter.ts#L308` link moves with the header).
- **Tests:** new cases only. Every pinned non-zero case stays unchanged (fees 1.20, 0.30, 1.50, 9.99, 0.80; r1 §1.15).

### B. Convert the fee with an exchange rate

- **Traveller sees:** the fee converted into the checkout currency.
- **OTA charges and bears:** the converted fee. The OTA (or Velexis) carries the exchange risk between the converted
  fee and what the supplier bills.
- **Decisions:**
  - It contradicts OADR-0005 point 6 ("No FX conversion in the MVP.").
  - It contradicts plan line 625 ("work in no phase: currency conversion").
  - decisions.md line 3 orders the change: decisions.md first, then the ADR, then the plans.
- **Risk:** high. No rate source exists. It needs:
  - a new outside host on `deploy/egress/allowed-hosts.conf` (PCI DSS 11.5.1.1 control);
  - a platform-owned `reference` table and job (decisions.md line 73);
  - a home for a paid API's key (decisions.md line 76 names only supplier and Stripe credentials);
  - rate age and rounding rules;
  - a migration for the original amount on `CardFeeLine` (r4 §1.3).
- **Size:** L, 20 or more agent-hours. This is a feature, not a fix.
- **Files:** platform, OTA, deploy and records (r4 §1.3). Not planned here.
- **Tests:** a rate double and a stub answer in a second currency, plus every converted amount.

### C. A fee only in another currency counts as zero, logged (scoped to the card path)

- **Traveller sees** on a Stripe card payment: no 502. "Review total" shows a card fee of the OTA's `payment_card` fees
  alone, then "Pay {price}".
- **OTA charges and bears:**
  - The traveller is not charged the supplier fee.
  - Who pays it, if the airline ever bills it to the agency on an `ACCOUNT` order, is unknown (Q2).
  - Today the card fee the traveller pays lands on the OTA's statement (ADR-0011 Settlements step 1, line 43:
    "captured amounts, minus refunds, disputes, Stripe fees and Velexis fees"). So the OTA receives less.
- **Decisions:**
  - It keeps OADR-0005 point 6 (nothing converted), and follows its precedent: a fixed amount in another currency "is
    skipped", not refused.
  - It changes the accepted lead rule (card-fees.ts lines 12-13; amadeus.adapter.ts lines 214-222) for the card path.
    It is a money choice no record makes, so it needs the owner's word (Q1).
  - Scoped to the card path, it keeps OADR-0004 point 4 and its 2026-10-23 note: the airline card keeps refusing.
  - It keeps ADR-0030 items 1 and 4, and OADR-0019 item 9:
    - the adapter reports the entry as a neutral fact;
    - the neutral `CardFees` decides by payment mode, never by supplier name;
    - no outcome is added (plan line 270).
- **Risk:** medium.
  - If an airline does bill a card fee on an `ACCOUNT` order, the OTA (or Velexis) absorbs it unseen, unless it is
    logged.
  - It does not unblock the VM if the cause is the amount's form (Q4).
- **Size:** M, about 6 agent-hours alone. With A it is the recommended option, about 7 agent-hours.
- **Files:** the 24 of `brief-draft.md`.
- **Tests that change by the owner's decision:**
  - `card-fee-request.test.ts` line 35;
  - `card-fee-call.test.ts` lines 147-158;
  - `card-fees.test.ts` lines 386-408 (the `unreadable` part).

  `brief-draft.md` "Tests changed by the owner's decision" lists each one, with the decision quoted.

### D. A per-OTA setting not to pass the supplier's card fee on

- **Traveller sees:** for an OTA with the setting on, no supplier fee and no Flight Offers Price call at "Review
  total". For the others, as today.
- **OTA charges and bears:** the OTA chooses to absorb the supplier fee.
- **Decisions:**
  - It changes OADR-0005 point 7's row (Accepted) for those OTAs.
  - It makes an OTA decide about a supplier fee, though "The OTA need not to know the supplier" (ADR-0030 item 6).
  - It must not be a hook effect (OADR-0019 item 14), and must not flip `cardFeeQuote` per OTA (OADR-0019 item 9).
  - It must not apply to the airline card (OADR-0004 point 4).
  - The contract already words the fee as conditional: "and the storefront passes card fees on" (live OpenAPI line
    7772). No such setting exists today.
- **Risk:** medium-high. It does not fix an OTA that keeps passing the fee on, and the owner's VM would need the
  setting turned on.
- **Size:** M-L, about 10-14 agent-hours. The work, contract first:
  - a new `StorefrontSettings` member;
  - a tenant migration;
  - a console section and its strings;
  - the mapper and service;
  - tests.
- **Files:** about 20 (contract, generated types, migration, `data-model.md`, settings service and mapper, `ota/admin`
  section, card-fees, tests).
- **Tests:** new cases. Pinned tests stay as long as the setting is off.

### E. Ask Amadeus for the fee in the checkout currency

- Not possible with the documented API. Flight Offers Price takes only the body, `include` and `forceClass`, and
  `FlightOfferPricingIn` has no currency member (r2 §2.1 and §2.3).
- The posted offers already carry `price.currency` in USD (r2 §3).
- Whether an Amadeus office or account setting changes the fee's currency is outside the repository.
- No size and no Files. It is a fact question for Amadeus.

### F. Keep refusing, with a clear, final refusal

- **Traveller sees:** a neutral, final message instead of "Try again". For example: "This card cannot be used for this
  booking. Try another card." There is no Retry, because the Retry sends the same request (verify.md §3).
- **OTA charges and bears:** nothing changes.
- **Decisions:** it keeps every decision.
  - It is contract first: a `details.reason` on `SUPPLIER_ERROR`, or a new code. ADR-0006 line 73 says "Response
    enumerations of the OTA document are open".
  - The wording must stay neutral (ADR-0030 item 18; decisions.md line 34).
- **Risk:** low, but **it does not unblock the owner's checkout.** It also touches the PCI-scoped airline-card page
  (`ota/frontend/src/pages/checkout-pay-airline.js` `failQuote`, lines 859-905, PCI links at L977, L1053, L1259).
- **Size:** M, about 5-7 agent-hours.
- **Files** (about 12):
  - the contract, generated types and OpenAPI README;
  - `card-fee-call.ts`;
  - `checkout-pay-card.js` `failUpdate` (lines 705-767), `checkout-pay-airline.js`, `i18n.js`;
  - `ota/frontend/docs/pages.md` §8;
  - SDK JSDoc (`ota/sdk/src/namespaces/checkout.js` lines 450-474);
  - `pay-card.test.js`, `pay-airline.test.js`;
  - PCI pages.
- **Tests:** `card-fee-call.test.ts` lines 147-158 change their code or reason, as Ruling T. Plus new storefront cases.

### G. No supplier card-fee quote on the Stripe path at all (new)

The research shows the reason for quoting the airline's card fee on the Stripe path is recorded nowhere (r1 §2). On
that path the airline is paid on `ACCOUNT` and "Amadeus never sees a card".

- **Traveller sees:** on a card payment, only the OTA's `payment_card` fees, with no Flight Offers Price call at "Review
  total". The airline card is unchanged.
- **OTA charges and bears:** the traveller never pays the supplier's card fee on the card path. If the airline bills
  one, the OTA or Velexis bears it (Q2).
- **Decisions:**
  - It changes OADR-0005 point 7's row for the card path.
  - It drops the fee the contract describes for createPayment and updatePayment ("Credit-card fee", line 7769 on).
  - The owner's word is needed.
- **Risk:** high blast radius. Every pinned EUR fee on the card path changes:
  - `create-payment.int.test.ts` "VISA: the stub's Amadeus fee 1.20 plus alpha's 0.50 surcharge" (line 783);
  - E2E `checkout-stripe.e2e.ts` lines 195-220;
  - `payments.e2e.ts` lines 268-275;
  - `test/supplier-words.test.ts` lines 117 and 142-143 (r3 §4.6).
- **Size:** L, about 10-12 agent-hours, with many test expectations changed by decision.
- **Files:** about 20 or more.
- Not recommended before Q2's fact (does the airline bill a card fee on `ACCOUNT`?) is known.

### H. C, but only in the test environment (new; r3's environment switch)

- **Traveller sees:** C's behaviour in test mode. Live keeps the 502.
- **OTA charges and bears:** test money only.
- **Decisions:** the same accepted lead rule changes, for test only.
- **Risk:** medium.
  - Test and live behave differently, so a test checkout no longer proves the live path.
  - Live would block the same way the first time a live fee comes in another currency.
  - The flow would branch on `context.environment`, a new kind of rule for money.
- **Size:** about 6 agent-hours (C plus an environment test).
- **Files:** as C.

### W. No code: sell in the fee's currency (operations)

- Set the OTA's "Default currency" to the fee entry's currency (Settings, Storefront, "Locales and markets",
  "Currencies"; verify.md §5), then search again.
- A workaround only. It needs the fee's currency first (Q4), and it changes the storefront's selling currency. The portal
  says that currency "cannot be changed later" (`platform/frontend/src/lib/strings.ts` line 660), though the console
  allows it (verify.md §5).
- It is not a fix. Not planned.

## 4. The complete-without-fee gap

From r4 §2.5. Sizes are agent-hours.

| Option | What | Traveller / API client sees | Decisions | Size |
|---|---|---|---|---|
| Gap-1 (r4 G-a2) | `checkPaymentState` refuses `409 PAYMENT_AMOUNT_MISMATCH`, with a new `details.reason`, when `checkouts.payment_brand` is null, for a source whose `capabilitiesOf(...).cardFeeQuote` is true | The storefront: nothing (it always reviews). An API client must send `updatePayment` before confirming. | A new rule and a contract change for API clients; no decision requires it (r4 §2.3). Proposed (lead), the owner's go. | M, 6-8 h; about 11 integration test setups change |
| Gap-2 (r4 G-a1) | The same for every Stripe card payment, PKFare included | The same; it also enforces the OTA's own `payment_card` fees for PKFare | The same | M, 7-9 h; about 13 setups |
| Gap-3 (r4 G-b) | Also refuse a confirmed card whose brand family differs from the hint | A traveller who switches cards after "Review total" is refused | Reverses the README **Not yet** at `ota/backend/README.md` line 466. It needs a brand-family map: `stripe.gateway.ts` lines 283-293 map `visa` to `VISA` only. | +3 h |
| Gap-4 (r4 G-c) | Re-quote at completion | An extra Flight Offers Price per completion | Adds a failure point; today's currency bug would block completion too | M |
| (r4 G-d) | Require `card` on createPayment | | Contradicts the contract ("`card` is optional", line 7769) | not viable |

**Why a separate task, after this one** (r4 §2.6):

- The two share no code file.
- They are bound by different texts: OADR-0005 point 6 and the card-fees header here; the completeCheckout contract, the
  README **Not yet** and OADR-0004's airline-only rule there.
- The gap fix is a contract change for API clients.
- The order matters. While the currency bug stands, the gap is the only developer path to a test booking on the
  owner's VM (verify.md missing point 4).

## 5. The lead's recommendation

**A + C on the card path, with one warning log line, as one task: FIX-W99-CARD-FEE-CURRENCY** (`brief-draft.md`).
Reasons:

1. **It answers the owner's question as asked.** A card fee in another currency stops blocking a card checkout,
   whether the fee is zero or not. A alone does not.
2. **It keeps every owner decision and OADR-0005 point 6.** Nothing is converted. It follows OADR-0005's own precedent:
   a fixed amount in another currency "is skipped", not refused (line 26, line 57).
3. **It keeps the airline card safe.** On that path the airline charges the card. OADR-0004 point 4 and its note ("so
   the airline never charges a fee the traveller did not see") keep their refusal.
4. **It keeps the engine rules.**
   - The adapter reads its answer "into neutral objects" (plan line 286): the fee in the checkout currency, plus the
     offers whose fee is only in another currency.
   - The neutral `CardFees` decides by payment mode (ADR-0030 items 1 and 4).
   - It never tests a supplier's name (OADR-0019 item 9), and adds no outcome (plan line 270).
5. **The money risk is bounded and visible.**
   - On the card path "Amadeus never sees a card" (`create-order-request.ts` lines 22-23).
   - Each uncharged fee is logged (`payments.card_fee_other_currency`, warn), and the supplier's answer is stored in
     `supplier_requests` as today.
   - Who bears such a fee stays the owner's question (Q2), with the data to answer it.
6. **No migration, no setting, no new error code, no storefront change.** The contract changes in descriptions only.
7. **It also fixes verify.md missing point 8.** An answer that lists the brand in the checkout currency and in another
   currency is used, instead of refused.

What it does not do:

- It does not unblock the VM if the stored entry's amount is unreadable (Q4).
- It does not convert.
- It does not touch the gap (Q3).

## 6. Questions only the owner can answer

Each has the recommended choice first.

**Q1. A supplier card fee that comes only in another currency than the checkout's: what should checkout do?**
(Nothing can be converted: OADR-0005 point 6, "No FX conversion in the MVP." Conversion is not offered here. If the
owner wants it, it is a feature and a change of that decision, option B.)

- (a) **Recommended.**
  - On a Stripe card payment, count it as zero and log a warning; the OTA's own card fees still apply.
  - On an airline card, keep refusing.
  - A zero fee counts as zero everywhere.
- (b) Count only a zero fee as zero (option A). A non-zero fee keeps today's refusal on both paths.
- (c) Count it as zero in the test environment only (option H). Live keeps refusing.
- (d) Keep refusing everywhere, with a clear, final message to the traveller (option F).

**Q2. If an airline ever bills a card fee for an order paid on account, who bears a fee the traveller was not
charged?**

- (a) **Recommended.** Decide later, with facts. The lead drafts a question to Amadeus support ("does a card fee apply
  to an order paid with `other.method` `ACCOUNT`?") for the owner to send. Meanwhile each case is logged and its
  answer stored.
- (b) The OTA bears it: Velexis recovers it with the ticket cost, offline (ADR-0030 item 7).
- (c) Velexis bears it for Velexis supply; the OTA bears it for its own source.

**Q3. The gap: `checkout.complete` accepts a Stripe card payment whose card fee was never quoted.**

- (a) **Recommended.** A separate fix task, planned after this one merges: refuse completion for a source that quotes a
  supplier fee (Gap-1).
- (b) A separate task after this one, for every source, PKFare included (Gap-2).
- (c) In this same task.
- (d) Leave it as documented ("the amount authorised is what it checks", `ota/backend/README.md` line 466).

**Q4. Before the build, will the owner read the one stored answer of the failed call on the VM?** This is a read-only
SQL query, r2 §7.1. Give the lead only three values: the fee entry's currency, its amount as stored, and the offer's
currency. No ids.

- (a) **Recommended.** Yes, before the build. It confirms that the fix unblocks the VM. If the amount is the cause, the
  brief gains a reader change instead.
- (b) No. Build as planned; the new warning line and the stored row show the next case.

**Q5. The refusal that remains** (an unreadable fee, or an airline card with a fee in another currency) still shows
"The airline could not complete this request" with a "Try again" that repeats the same request.

- (a) **Recommended.** Leave it in this task. A later small task (option F) if the owner wants it.
- (b) Add a final, neutral message in this task (contract first; storefront and i18n; about +4 hours and about +8 Files,
  PCI-scoped airline page included).

## 7. Open (the repository cannot settle)

- Which field of the stored answer failed: the currency, a missing amount, or the amount's form (`quotedCardFee`
  line 59). Only the VM's `supplier_requests` row shows it (r2 §7).
- The currency Amadeus test uses for `CreditCardFee`, and whether it follows `billedPrice.currency` (r2 §2.4).
- Whether Amadeus lists an entry for every posted brand, and whether test fees are zero.
- Whether an airline bills a card fee on an `ACCOUNT` order (Q2).
- Documentation points outside this fix, for the lead:
  - two contract texts promise conversion that no code does (ancillaries around OpenAPI line 6659, penalties around
    line 6777);
  - updatePayment's "stores the new priced offer" (line 8116) does not match `CardFees.quote`, which stores none.
