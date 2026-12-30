# FIX-W99-CARD-FEE-CURRENCY · A supplier card fee that comes only in another currency no longer blocks a card checkout; the airline card keeps refusing it

Plan brief (draft), 2026-12-29. Written read-only against `2cec5e1d` on `claude/intelligent-bardeen-90hhu7`. Every
`file:line` below is at `2cec5e1d`. CLAUDE.md and the lead's hard rules bind this task.

This is a fix task without a plan block, outside the plan's hours. **It is planned, not built.** The owner asked for the
plan. The build waits for the owner's go and for the answer to Q1 (Goal). It is written for the **recommended option**
of `options.md` in this folder: A + C on the card path, with one warning log line.

Markers: **[Q1]** to **[Q5]** mark each place where an owner's answer changes this brief. The questions are in
`options.md` §6, and "Waits for the owner" below says what each answer changes.

**No draft patch exists, and nothing below was run** ("Not checked here"). After the owner answers Q1, the plan's check
writes the draft in a scratch worktree and proves the Verify block, as FIX-W98-REQID-CARD's check did.
`df -h /` showed 2.1 GB free on 2026-12-29, close to the 1.5 GB floor.

## Goal

The owner's words of 2026-12-29, verbatim: **"Plan the fix task"**. They answer the lead's question "Should I plan a fix
task so a card fee in another currency stops blocking checkout?". They ask for a plan. Nothing is built, committed to
the dev branch or merged now. This brief is what the builder builds **after the owner's go**, a later word that this
brief does not presume.

The task:

- **Card path.** On a Stripe card payment (`pricing_mode = markup_rules`), an offer whose supplier card fee the answer
  gives only in another currency than the checkout's adds no supplier fee. Nothing is converted. The OTA's own
  `payment_card` fees still apply, and a warning line is logged.
- **Airline card.** An airline-card payment (`pricing_mode = net`) keeps refusing such a fee with `502 SUPPLIER_ERROR`,
  now with its own message. Nothing changes there.
- **Zero.** A zero fee in any currency counts as zero, on both paths.
- **Unreadable.** A fee whose amount or currency cannot be read keeps today's `502 SUPPLIER_ERROR` on both paths.
- **Same currency.** An offer that has an entry in the checkout currency uses it, and its entries in other currencies
  are left out (verify.md missing point 8).
- **Tests.** The Amadeus stub gains a scenario that answers the fees in another currency, so the owner's failure is
  reproduced and covered end to end.
- **Contract.** The OTA contract says all this, in descriptions only.

It changes no request sent to Amadeus. The quote's body stays byte-equal: `card-fee-call.test.ts` lines 62-89 stay
unchanged. It adds no outcome, setting, migration, error code or storefront file, and converts nothing.

## Background (at 2cec5e1d)

**The failure.** On the owner's toy VM (`APP_ENV=production`, the OTA in test mode on Velexis's Amadeus test account,
Stripe test keys), the storefront's "Review total" calls `checkout.updatePayment`. It answers `502 SUPPLIER_ERROR`,
"The supplier's card fee could not be read.", for a checkout in USD. The payment the owner posted shows
`status requires_payment_method`, `amountAuthorized 0.00`, `cardFee null`: nothing was held or charged.

**The code path** (verify.md §1 and §2, checked):

- `PaymentsService.update` (`ota/backend/src/payments/payments.service.ts` lines 1159-1300) prepares the plan
  (`CardFees.prepare`, line 1208) and quotes (`CardFees.quote`, line 1219) before `gateway.updateAmount` (line 1229).
- `CardFees.quote` (`ota/backend/src/payments/card-fees.ts` lines 362-392):
  - asks the capability (line 372);
  - takes a fee the priced offer holds (line 375). The storefront's `flights.price` sends no card hints
    (`ota/frontend/src/pages/offer.js` `PRICE_INCLUDE`, line 59), so it holds none;
  - calls `SupplyEngine.quoteCardFee` (line 387), which passes the adapter's answer through unchanged
    (`ota/backend/src/supply/engine/supply-engine.ts` lines 1973-1993);
  - throws every outcome but `priced` (lines 388-390).
- `AmadeusCardFeeCall.send` (`ota/backend/src/supply/adapters/amadeus/card-fee-call.ts` lines 29-86) answers
  `unavailable` with the 502 when `quotedCardFee` returns `undefined` (lines 71-84).
- `quotedCardFee` (`ota/backend/src/supply/adapters/amadeus/card-fee-request.ts` lines 41-65) returns `undefined` at
  line 60 for a matching brand-and-offer entry when either holds (line 59):
  - its `amount` is not a decimal string;
  - its `currency` is not the query's.

  The check runs before the sum, so `"0.00"` in another currency fails too.
- The query's currency is the priced offer row's: `currency: row.currency` (card-fees.ts lines 331 and 349). That is
  the search currency (r2 §3).

**Why it is probably the currency** (verify.md missing point 1; r2 §3). This is inferred, not settled:

- The owner's checkout is in USD.
- A moved fare would answer `409`, so the answer kept the priced USD `grandTotal`, and the entry failed the USD check or
  the amount check.
- No real Amadeus card-fee answer was ever recorded: fixture `credit-card-fees.json` is `"source": "synthetic"`.
- The stub answers fees only in its fixture's EUR (`tools/amadeus-stub/src/handlers/pricing.ts` `creditCardFeesFor`,
  lines 190-217).
- Only the VM's `supplier_requests` row shows which field failed (r2 §7.1). **[Q4]**

**Nothing can convert and nothing can be asked.**

- Flight Offers Price takes only the body, `include` and `forceClass` (r2 §2.1).
- No exchange rate exists anywhere in the repository (r4 §1.1).

**On the card path Amadeus never sees a card.**
`ota/backend/src/supply/adapters/amadeus/create-order-request.ts` lines 22-23 say: "the traveller pays the OTA through
Stripe; Amadeus never sees a card on this path". `ORDER_FORM_OF_PAYMENT = "ACCOUNT"` is at lines 38-43. Whether an
airline bills a card fee on such an order is not in the repository. **[Q2]**

## The decisions that bind this task (exact text)

**`docs/mvp/decisions.md`** has no text on a supplier card fee, on currency or on conversion (r1 §1.1). Its lines that
bind the task:

- line 36: "The booking flow uses one interface and is the same for every supplier.";
- line 74: "**Contracts first**: API changes start in an OpenAPI document.";
- line 76: "Raw card data is never stored or logged.";
- line 34: "An OTA is not shown which supplier Velexis uses".

**Kept by this task:**

- ADR-0030 item 1 (`docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md` line 19): "I want to use
  suppliers as an adapter, so that the booking flow is agnostic to the supplier. I need a common interface, which works
  independently and an adapter which implements the interfaces."
- ADR-0030 item 4 (line 22): "The flow for all of the suppliers should remain the same."
- ADR-0030 item 18 (line 36): "for a Velexis source, Amadeus included, the OTA never sees the supplier's name, payload,
  error codes, call log or order reference." The new message names no supplier, and the warning goes to the VM's log
  only.
- OADR-0019 item 9 (`ota/docs/adr/0019-supplier-ingestion-engine-and-adapters.md` line 23): "The flow skips a step
  whose capability is missing and never tests a supplier's name." The flow decides by pricing mode, never by supplier.
  `cardFeeQuote` stays a constant (`amadeus.adapter.ts` line 307).
- OADR-0019 item 14 (line 28): "On a money action no hook changes an amount or the supplier". No hook is involved: the
  card-fee quote runs no hook point (OBE-131's merged note, `ota/docs/plans/agent-tasks.md` line 4094).
- Multi-supplier plan (`docs/mvp/plans/multi-supplier-plan.md`):
  - line 270: "| Price, extras | `priced`, `sold_out`, `refused`, `unavailable` | pre, post |". No outcome is added: a
    member is added to `priced`;
  - line 286: an adapter "reads answers into neutral objects, classifies failures";
  - line 281: "One currency per search and no conversion".
- OADR-0005 point 6 (`ota/docs/adr/0005-markup-and-fee-engine.md` line 26): "... otherwise the rule's fixed part is
  skipped and the percentage part (if any) still applies. ... No FX conversion in the MVP." Nothing is converted. A fee
  in another currency is skipped on the card path, as point 6 skips a fixed amount, with a warning, as line 57 has one:
  "Fixed amounts in a foreign currency are silently skipped (with an admin warning) until FX is added."
- OADR-0004 point 4 (`ota/docs/adr/0004-airline-card-data-handling.md` line 40): "The airline charges its own fare: the
  Amadeus total of the order, plus the airline's card fee where applicable."
- OADR-0004, its 2026-10-23 note (line 51): "... so the airline never charges a fee the traveller did not see." This is
  why the airline card keeps refusing.
- ADR-0006 line 18 (`docs/mvp/adr/0006-contract-first-openapi.md`): "The copy under `docs/velexis-sdk/` is frozen as
  the original design and is no longer edited."
- ADR-0006 line 25: "1. Edit the OpenAPI document. Additive changes only, unless a new ADR approves a breaking change."
  This task changes descriptions only (Proposed default 12).
- `AGENTS.md` line 117: "Never delete, skip (`.skip`, `xit`), focus (`.only`), loosen (weaker matchers, broader
  snapshots) or slow down (longer timeouts) a test to make CI green. If a test is wrong, say so in the PR, explain why,
  and fix it as a visible, separate change."
- `AGENTS.md` line 119: "A bug fix starts with a failing test."

**Changed by this task, only with the owner's answer (a) to Q1.** This is the accepted lead rule, "accepted with the
owner's go for wave 79". It is not an owner decision.

- `ota/backend/src/payments/card-fees.ts` lines 12-13 (OBE-038): "An answer in another currency cannot be used (`502
  SUPPLIER_ERROR`)."
- `ota/backend/src/supply/adapters/amadeus/amadeus.adapter.ts` lines 214-215: "an entry of the brand in another currency
  or form `unavailable` with today's `502 SUPPLIER_ERROR`". Lines 219-222: "Proposed (lead) ... an unreadable fee as
  `unavailable`, and `cardFeeQuote: true` with the code behind it. 2026-12-02: accepted with the owner's go for wave
  79."
- `ota/docs/flows/checkout-stripe.md` §2 step 4 (line 53): "answers today's `409 PRICE_CHANGED` for a fare that moved and
  `502 SUPPLIER_ERROR` for a fee it cannot read".
- `ota/backend/src/supply/interface/adapter.ts` `CardFeeQuery.currency` (line 1276): "a fee in another one cannot be
  used".
- OBE-131's Acceptance (`ota/docs/plans/agent-tasks.md`, block at line 4073) says "For Amadeus nothing changes: the
  payments integration tests pass unchanged, and the quote's request body is byte-equal to today's." This task keeps
  both halves: the integration tests are only added to, and the request is unchanged. Only the reading of the answer
  changes, on purpose.
- OADR-0005 point 7's row (line 34): "| Card brand known (`checkout.updatePayment`) | Amadeus credit-card fee +
  `payment_card` rules matching `cardBrands` |". It keeps its words. A dated note under it records that a supplier fee
  only in another currency is zero on the card path, with the owner's words.

## Design

### 1. The reader (`card-fee-request.ts`)

The adapter reads its answer into neutral facts. The fee in the query's currency is one fact. Each offer whose fee of
the brand comes only in another currency is another. The lines quoted here are exact: the Verify's mutations match
them. If the builder words a line differently, the builder changes the mutation line in the same commit and says so.

```ts
const DECIMAL = /^\d+(?:\.\d+)?$/;
const CURRENCY_CODE = /^[A-Z]{3}$/;

/** One entry of the brand for an offer of the quote, read. */
interface BrandEntry {
  readonly offerId: string;
  readonly amount: string;
  readonly currency: string;
}

/** The entries of `brand` for `amadeusOfferIds` in the answer; `undefined` when one of them cannot be read. */
function brandEntries(included: JsonObject, brand: string, amadeusOfferIds: readonly string[]): BrandEntry[] | undefined {
  // body: the loop of today's quotedCardFee (lines 48-57), then for a matching entry:
  //   const amount = text(fee["amount"]);
  //   const currency = text(fee["currency"]);
  //   if (amount === undefined || !DECIMAL.test(amount) || currency === undefined || !CURRENCY_CODE.test(currency)) {
  //     return undefined;
  //   }
  //   entries.push({ offerId, amount, currency });
}

export function quotedCardFee(included, brand, amadeusOfferIds, currency, minorUnits): string | undefined {
  const entries = brandEntries(included, brand, amadeusOfferIds);
  if (entries === undefined) {
    return undefined;
  }
  return entries
    .filter((entry) => entry.currency === currency)
    .reduce((total, entry) => total.plus(entry.amount), new Money(0))
    .toFixed(minorUnits);
}

export function otherCurrencyCardFees(included, brand, amadeusOfferIds, currency): CardFeeInOtherCurrency[] {
  const entries = brandEntries(included, brand, amadeusOfferIds) ?? [];
  const inCurrency = new Set(entries.filter((entry) => entry.currency === currency).map((entry) => entry.offerId));
  return entries
    .filter((entry) => entry.currency !== currency && !inCurrency.has(entry.offerId))
    .map((entry) => ({ supplierOfferRef: entry.offerId, amount: entry.amount, currency: entry.currency }));
}
```

The JSDoc of `quotedCardFee` (lines 36-40) changes: "An entry in another currency ... cannot be used: `undefined`"
becomes "an entry in another currency is not summed (`otherCurrencyCardFees`); an entry whose amount is not a decimal
or whose currency is not an ISO code cannot be used: `undefined`".

### 2. The interface (`supply/interface/adapter.ts`)

```ts
/** An offer's card fee that the source answers only in another currency than the query's (FIX-W99-CARD-FEE-CURRENCY). */
export interface CardFeeInOtherCurrency {
  readonly supplierOfferRef: string;
  /** A decimal string in `currency`, as the source answered it: nothing is converted. */
  readonly amount: string;
  readonly currency: string;
}
```

- `CardFeeQuoteCallResult`'s `priced` branch (lines 1286-1291) gains
  `readonly otherCurrency?: readonly CardFeeInOtherCurrency[];`. Its JSDoc: "the offers of the query whose fee of the
  card the source answers only in another currency, not in `fee`; absent when none".
- `CardFeeQuery.currency`'s JSDoc (line 1276) becomes "a fee answered only in another one is not in `fee`: the answer
  lists it in `otherCurrency`".
- The OBE-131 paragraph of the header (lines 83-96) gains a dated note.

### 3. The call (`card-fee-call.ts`)

After the unchanged `fee === undefined` branch (lines 78-84):

```ts
    const otherCurrency = otherCurrencyCardFees(answer.included, query.card.brand, amadeusOfferIds, query.currency);
    return { outcome: "priced", fee, call, ...(otherCurrency.length === 0 ? {} : { otherCurrency }) };
```

The member is absent when there is none. So `card-fee-call.test.ts` lines 114-118 (`toEqual`) stay as they are.

### 4. The flow (`payments/card-fees.ts`)

- `CardFeePlan` gains `readonly mode: PricingMode;` (`import type { PricingMode } from "../checkout/pricing-mode"`).
  Its JSDoc: "the checkout's pricing mode the fee is for: `net` (the airline charges the card) refuses a supplier fee
  answered only in another currency".
- `CardFees.prepare` gains its last parameter `mode: PricingMode` and returns it in the plan. The query is unchanged,
  so `card-fees.test.ts`'s `toEqual` on `plan.query` holds.
- `CardFeeQuote` gains `readonly otherCurrency?: readonly { readonly amount: string; readonly currency: string }[];`:
  "the supplier's non-zero fees answered only in another currency, not charged (a card payment); absent when none".
- In `CardFees.quote`, after `if (answer.outcome !== "priced") { throw answer.error; }` (lines 388-390):

```ts
    // Nothing is converted (OADR-0005 point 6): a supplier fee answered only in another currency is not charged on a
    // card payment; the airline card refuses it, since the airline charges the card (OADR-0004 point 4).
    const uncharged = (answer.otherCurrency ?? [])
      .filter((entry) => !new Money(entry.amount).isZero())
      .map((entry) => ({ amount: entry.amount, currency: entry.currency }));
    if (uncharged.length > 0 && plan.mode === "net") {
      throw new AppError("SUPPLIER_ERROR", {
        message: "The supplier's card fee is in another currency than the checkout's.",
      });
    }
    return done(answer.fee, "supplier_quote", uncharged);
```

`done` gains its third parameter and spreads `...(uncharged.length === 0 ? {} : { otherCurrency: uncharged })`. It
imports `AppError` from `@velexis/errors`.

**[Q1]** With answer (b), this section is replaced by the A-only variant ("Waits for the owner").

### 5. The service (`payments.service.ts`)

- `prepareCreate` passes its `mode` (line 817):
  `cardPlan: await this.cardFees.prepare(trx, priced, hint, baseTotalOf(amounts), now, mode),`.
- `update` passes its `mode` (line 1205 computes it; line 1208):
  `const plan = await this.cardFees.prepare(trx, priced, hint, baseTotalOf(amounts), now, mode);`.
- A private method after `update`:

  ```ts
  /** The warning of a supplier card fee answered only in another currency and not charged (FIX-W99-CARD-FEE-CURRENCY). */
  private warnOtherCurrency(
    quote: CardFeeQuote | undefined,
    ids: { readonly paymentId: string; readonly checkoutId: string; readonly currency: string },
  ): void {
    if (quote?.otherCurrency === undefined) {
      return;
    }
    this.logger.warn(
      { ...ids, cardBrand: quote.brand, otherCurrency: quote.otherCurrency },
      "payments.card_fee_other_currency",
    );
  }
  ```

  It is called after the `payments.created` line of `create` (lines 543-552) and after the `payments.amount_updated`
  line of `update` (lines 1289-1293). It logs brand, currencies and amounts only: no BIN, no card data (decisions.md
  line 76). The header (lines 1-94) is unchanged.
- `createAirlineCard` needs no change: it passes `"net"` through `prepareCreate` (line ~911), and the quote refuses
  before anything is stored.

### 6. The stub (`tools/amadeus-stub/`)

- A new operation-specific scenario, `card-fee-other-currency`, appended last to `STUB_SCENARIOS`
  (`src/scenarios.ts` lines 30-41). With it, Flight Offers Price answers every `credit-card-fees` entry in another
  currency than the posted offers': USD for an offer in EUR, EUR for any other. The fixture's amounts are kept (VISA
  1.20, MASTERCARD 1.50, AMERICAN_EXPRESS 3.95, an unlisted brand 0.00). Every other route, and every other
  `included` member, answers as for `success`.
- In `src/handlers/pricing.ts`, `quoteAirOffersHandler` passes the other currency to `creditCardFeesFor` under the
  scenario. Exact line: `const otherCurrency = offerCurrency === "EUR" ? "USD" : "EUR";`. `offerCurrency` is the first
  posted offer's `price.currency`.
- The header comment of `scenarios.ts` (lines 9-24) gains one sentence for it.

### 7. The contract (descriptions only)

In `ota/backend/openapi/velexis-ota-booking-api.openapi.yaml`, four descriptions each gain one sentence:

- updatePayment's **Fee.** paragraph (lines 8113-8119): "Nothing is converted: an offer whose supplier fee for the
  brand comes only in another currency than the checkout's adds no supplier fee to a card payment (the OTA card
  surcharge still applies)."
- updatePayment's **Airline card** paragraph (lines 8131-8136): "a supplier fee that comes only in another currency is
  refused with `502 SUPPLIER_ERROR` (nothing changed), since the airline would charge a fee the traveller did not
  see."
- createPayment's **Credit-card fee.** paragraph (lines 7769-7777): "A supplier fee only in another currency counts as
  in checkout.updatePayment."
- `CheckoutTotals.cardFee` (lines 38134-38141): "a supplier fee answered only in another currency than the checkout's
  counts as zero".

Then:

- `pnpm contracts:generate` regenerates the doc comments of `packages/api-types/src/generated/ota.ts`;
- one row is added to §6 of `ota/backend/openapi/README.md`, in the form of FIX-W95-API-TEXT's row (line 194);
- the frozen copy under `docs/velexis-sdk/` is not edited (ADR-0006 line 18);
- no SDK method or type changes, so the SDK JSDoc (`ota/sdk/src/namespaces/checkout.js` lines 450-474, which already
  lists `SUPPLIER_ERROR (502)`) and `ota/sdk/CHANGELOG.md` stay as they are.

## Files

Exactly these 24. Any other file is a Files gap: stop and report it with a patch. **[Q1] [Q3] [Q5]** change this list
("Waits for the owner").

Contract (first):

1. `ota/backend/openapi/velexis-ota-booking-api.openapi.yaml`: four descriptions.
2. `packages/api-types/src/generated/ota.ts`: regenerated doc comments only.
3. `ota/backend/openapi/README.md`: one §6 row.

Supply:

4. `ota/backend/src/supply/interface/adapter.ts`: `CardFeeInOtherCurrency`, `priced.otherCurrency`, two JSDocs, a
   header note.
5. `ota/backend/src/supply/adapters/amadeus/card-fee-request.ts`: `brandEntries`, `quotedCardFee`,
   `otherCurrencyCardFees`, header and JSDoc.
6. `ota/backend/src/supply/adapters/amadeus/card-fee-request.test.ts`.
7. `ota/backend/src/supply/adapters/amadeus/card-fee-call.ts`: the `priced` answer, header lines 1-6.
8. `ota/backend/src/supply/adapters/amadeus/card-fee-call.test.ts`.
9. `ota/backend/src/supply/adapters/amadeus/amadeus.adapter.ts`: a dated note under "Card-fee quote" (lines 199-222)
   only.

Payments:

10. `ota/backend/src/payments/card-fees.ts`: `CardFeePlan.mode`, `prepare`'s parameter, `CardFeeQuote.otherCurrency`,
    the rule in `quote`, header note.
11. `ota/backend/src/payments/card-fees.test.ts`.
12. `ota/backend/src/payments/payments.service.ts`: two `prepare` calls, `warnOtherCurrency` and its two calls.

Integration:

13. `ota/backend/test/integration/payments/create-payment.int.test.ts`: one new `describe` at the end of the file.
14. `ota/backend/test/integration/payments/airline-card-payment.int.test.ts`: one new case in "an airline-card payment"
    (line 701).

Stub:

15. `tools/amadeus-stub/src/scenarios.ts`.
16. `tools/amadeus-stub/src/handlers/pricing.ts`.
17. `tools/amadeus-stub/test/shopping.test.ts`.
18. `tools/amadeus-stub/README.md`: one row of the scenario table (around line 275).

Docs:

19. `docs/mvp/local-development.md`: the scenario list of §5 (line 132).
20. `ota/docs/flows/checkout-stripe.md`: a dated note in §2 step 4 (line 53).
21. `ota/docs/flows/checkout-airline-card.md`: a dated note in §3 step 2 (line 71).
22. `ota/docs/adr/0005-markup-and-fee-engine.md`: a dated note under point 7, after the 2026-10-23 note (line 40). It
    names point 6 and quotes the owner's answer to Q1.
23. `ota/backend/README.md`: the **Card fee** bullet (line 457), one sentence.

PCI:

24. `ota/docs/pci/data-flow.md`: link line numbers only. Today it links `payments.service.ts#L565`, which moves with the
    call in `create`, and `amadeus.adapter.ts#L308`, which moves with the header note above it. The values are written
    by `node tools/ci/fix-pci-refs.mjs`.

**Checked, not needed:**

- `ota/docs/data-model.md`: `CardFeeLine` (`ota/backend/src/checkout/pricing-mode.ts` lines 101-113) keeps its shape.
  The supplier line holds `"0.00"`, as for an unlisted brand. No column, no migration.
- `ota/backend/test/supply/fake-adapter.ts` and `supply-engine.test.ts`: the engine passes the answer through unchanged
  (`supply-engine.ts` lines 1986-1992). `card-fees.test.ts` proves the pass-through over the real engine and the Amadeus
  adapter (`engineOver`, `amadeusWith`). Editing the fake would move its PCI link `fake-adapter.ts#L214`
  (Proposed default 15).
- `ota/docs/pci/responsibility-matrix.md`: it links `create-payment.int.test.ts#L1204`, and the new describe goes after
  line 1300, so the link does not move.
- No storefront, admin, SDK, migration, `.github/`, `deploy/` or `platform/` file changes.
- `deploy/gcp-deployment/index.html` and `gcp-minimal.html` cite no File by line. `gcp-minimal.html` cites
  `checkout-stripe.md` as a whole file (r3 §5), so `node tools/ci/gcp-deployment.test.mjs --refs` must report 0
  problems.
- `agent-tasks.md` is linked by line from no PCI page and no deploy guide, so the planning records move nothing.

## Steps

1. **Worktree.** Check `df -h /` first, and stop below 1.5 GB free.

       bash /home/user/wt/tools/mkwt.sh /home/user/wt/w99-fix-cardfee task/FIX-W99-CARD-FEE-CURRENCY-card-zero <dev tip>
       cd /home/user/wt/w99-fix-cardfee; source /home/user/wt/test-env.sh; export TURBO_TELEMETRY_DISABLED=1
       L=<scratch>/w99/logs/FIX-W99-CARD-FEE-CURRENCY; mkdir -p "$L"
       T=<scratch>/w85/trash/FIX-W99-CARD-FEE-CURRENCY; mkdir -p "$T"

2. **Base.** `git diff --stat 2cec5e1d HEAD -- <the 24 Files>` must print nothing. The planning records write only
   `ota/docs/plans/agent-tasks.md`. If a File moved, stop and report: the line numbers here would be stale.
3. **A failing test first** (AGENTS.md line 119).
   - Add the stub scenario (Files 15-16) and the new case of `create-payment.int.test.ts` (File 13).
   - Run it on the base code. It must fail with `502` and "The supplier's card fee could not be read.": the owner's
     failure, reproduced on the stub.
   - Keep the log as `$L/0-reproduced.log`.
4. **Contract first** (CLAUDE.md rule 3).
   - Edit the four descriptions (File 1).
   - Run `pnpm contracts:generate` (File 2) and `pnpm contracts:lint`.
   - Add the README §6 row (File 3).
   - `git diff -U0 -- <File 1>` must touch description lines only.
5. **Interface, reader, call** (Files 4, 5, 7), as Design §1-§3. Then their tests (Files 6, 8): "Tests changed by the
   owner's decision" and the new cases of Acceptance 2-3.
6. **Flow and service** (Files 10, 12), as Design §4-§5. Then `card-fees.test.ts` (File 11):
   - the plan helpers at lines 307, 432 and 810 gain `mode: "markup_rules"`;
   - the `prepare` calls at lines 584, 613, 667 and 718 gain the argument `"markup_rules"`;
   - Acceptance 4-8 cases.

   Fixture and argument changes only: no assertion changes there.
7. **Stub tests and docs** (Files 17-18): the new case, and the pinned list at `shopping.test.ts` lines 640-651 gains
   `"card-fee-other-currency"` as its last value. That list is added to by design, as OBE-049 added `"cancel-refused"`.
   Then the airline-card case (File 14).
8. **Docs** (Files 19-23). Each dated note says "2026-12-.. (FIX-W99-CARD-FEE-CURRENCY)", what changed, and the Proposed
   (lead) items, in the form of the OBE-131 notes. The OADR-0005 note quotes the owner's answer to Q1 from the go note.
   **[Q1]**
9. **PCI.**
   - `node tools/ci/check-pci-refs.mjs` (it reports the moved links);
   - `node tools/ci/fix-pci-refs.mjs --dry-run`, then without `--dry-run`;
   - check again: 0 problems;
   - `node tools/ci/gcp-deployment.test.mjs --refs`: 0 problems.
10. **Commit once** on START.
    - Message: `fix(ota-backend): a supplier card fee only in another currency no longer blocks a card checkout [FIX-W99-CARD-FEE-CURRENCY]`.
    - The body:
      - quotes the owner's words of the Goal and the go, and the owner's answer to Q1;
      - gives the facts: the VM's 502 at "Review total", `quotedCardFee` line 59, and the reproduction on the stub;
      - names the three tests changed by the owner's decision and the decision;
      - lists the Proposed (lead) defaults with "Proposed (lead), named in the report of the go that builds it, where the
        owner may change it", and What stays open.
    - It ends with the two attribution footer lines that the building session is given (a `Co-Authored-By` line and a
      `Claude-Session` link).
11. **Verify, then the checks** (Acceptance 16). Logs go in `$L`.

## Tests changed by the owner's decision

These three pin today's 502 for a fee in another currency. **They are changed only if the owner answers Q1 with
(a).** That answer changes the accepted lead rule "An answer in another currency cannot be used (`502
SUPPLIER_ERROR`)" (`card-fees.ts` lines 12-13) and "an entry of the brand in another currency or form `unavailable`
with today's `502 SUPPLIER_ERROR`" (`amadeus.adapter.ts` lines 214-215; "2026-12-02: accepted with the owner's go for
wave 79", line 222). The commit and the PR quote the owner's answer next to each change. With any other answer to Q1,
none of the three changes.

1. `ota/backend/src/supply/adapters/amadeus/card-fee-request.test.ts`:
   - line 35: `expect(quotedCardFee(included, "VISA", ["2"], "USD", 2)).toBeUndefined();` becomes `.toBe("0.00")`. The
     VISA entries of offer 2 are in EUR, so nothing is summed in USD. The new case of Acceptance 2 pins that the entry
     is now listed.
   - The case's title (line 32) becomes "is zero when the answer lists no fee for the brand, or only one in another
     currency, and unusable in another form".
   - Lines 33-34 and 36-46 stay. The `"1,20"` case still gives `undefined`.
2. `ota/backend/src/supply/adapters/amadeus/card-fee-call.test.ts` lines 147-158, "answers unavailable with today's 502
   SUPPLIER_ERROR for a fee it cannot read":
   - its fixture `usd` (a USD 1.20 entry against an EUR query) becomes
     `unreadable = { "1": { brand: "VISA", amount: "1,20", currency: "EUR", flightOfferId: "2" } }`. That is a fee it
     cannot read under the new rule too;
   - its three `expect` lines are unchanged, message included;
   - the USD entry moves to Acceptance 3's new case, with its new answer.
3. `ota/backend/src/payments/card-fees.test.ts` lines 386-408, "answers 409 PRICE_CHANGED when the fare moved, and 502
   for a fee it cannot read":
   - its `unreadable` answer (a USD 1.20 entry) becomes the `"1,20"` EUR entry;
   - its `expect` lines are unchanged;
   - the USD entry moves to Acceptance 4 (card path: zero) and Acceptance 5 (airline card: still 502).

Not changed, checked:

- `card-fee-call.test.ts` lines 138-145. It uses a USD entry, and it still answers `PRICE_CHANGED`, because the fare is
  checked first.
- `card-fees.test.ts` line 125 (`pricedOfferCardFee` with USD): `pricedOfferCardFee` is unchanged (Proposed default 9).
- Every integration, golden and E2E test. None asserts the currency 502 (r3 §4.2), and all run in EUR against EUR fees.

The only removed line that holds `expect` is line 35 of item 1 (Acceptance 12).

## Acceptance

Each item names its test and a scratch mutation that must make it fail. The Verify block reverts the mutation. The
counts are the base's, counted with grep and not run:

- `card-fee-request.test.ts`: 4;
- `card-fee-call.test.ts`: 12 (7 cases and 5 `it.each` rows);
- `card-fees.test.ts`: 23;
- the stub's `shopping.test.ts`: 24;

plus the cases this task adds. The plan's check fixes the exact numbers.

1. **Contract first, descriptions only.**
   - `pnpm contracts:lint` is clean.
   - After `pnpm contracts:generate`, `git diff --exit-code packages/api-types/src/generated/ota.ts` is clean.
   - `git diff -U0 START -- ota/backend/openapi/velexis-ota-booking-api.openapi.yaml` changes only lines inside the four
     descriptions. No `type`, `$ref`, `enum`, `required`, status, `x-error-codes` or `example` line changes.
   - `docs/velexis-sdk/` is unchanged.
   - The OTA contract tests pass: `pnpm --filter @velexis/ota-backend test test/contract`.
   - *Mutation:* a hand edit of one generated comment makes the `git diff --exit-code` after regenerating fail.
2. **The reader.** New cases in `card-fee-request.test.ts`, tag `[FIX-W99-CARD-FEE-CURRENCY]`:
   - `otherCurrencyCardFees(included, "VISA", ["2", "3"], "USD")` is
     `[{ supplierOfferRef: "2", amount: "1.20", currency: "EUR" }, { supplierOfferRef: "3", amount: "0.30", currency: "EUR" }]`;
     with `"EUR"` it is `[]`;
   - an offer with a VISA entry in EUR (1.20) and one in USD (1.10): with `"EUR"`, `quotedCardFee` gives `"1.20"` and
     the list is `[]`; with `"USD"`, `"1.10"` and `[]`;
   - a `"0.00"` entry in USD against `"EUR"`: `"0.00"`, and the list names it with `"0.00"`;
   - an entry whose currency is `"eur"`, `""` or missing: `quotedCardFee` gives `undefined`, as today.

   *Mutations:*
   - M1a, today's rule restored: `if (entries === undefined || entries.some((entry) => entry.currency !== currency)) {`.
     Line 35 (changed) and the new cases fail.
   - M1b, the currency filter dropped: `.filter((entry) => entry.currency === currency || true)`. Line 35 gives
     `"1.20"`, and it fails.
   - M5, entries listed even when the offer has one in the checkout currency:
     `.filter((entry) => entry.currency !== currency)`. The mixed case fails.
3. **The call.** A new case in `card-fee-call.test.ts`: a USD 1.20 entry against the EUR query answers
   `toEqual({ outcome: "priced", fee: "0.00", otherCurrency: [{ supplierOfferRef: "2", amount: "1.20", currency: "USD" }], call: { supplierRequestId: "sreq_1", durationMs: 7 } })`.
   - The case at lines 108-122 stays and proves the member is absent when there is none.
   - Lines 147-158 (changed) keep the 502 for `"1,20"`.

   *Mutations:*
   - M6, the member always present: `...(otherCurrency.length === 0 ? {} : { otherCurrency })` becomes
     `otherCurrency`. Lines 114-118 fail.
   - M7, an amount that is not a decimal let through: `amount === undefined || !DECIMAL.test(amount) || ` becomes
     `amount === undefined || `. The 502 case at lines 147-158 fails.
4. **The card path, through `CardFees` and the engine.** A new describe in `card-fees.test.ts`, "a supplier fee only in
   another currency [FIX-W99-CARD-FEE-CURRENCY]", over `feesWith` (the Amadeus adapter on a client double and the real
   engine). With `mode: "markup_rules"` and a USD 1.20 entry against the EUR plan, the quote is
   `toEqual({ brand: "VISA", bin: "424242", supplierFee: "0.00", feeLines: [FEE_LINE], total: "1.70", source: "supplier_quote", otherCurrency: [{ amount: "1.20", currency: "USD" }] })`.
   *Mutation M2:* refused on every path, `uncharged.length > 0 && plan.mode === "net"` becomes `uncharged.length > 0`.
   This case fails with `SUPPLIER_ERROR`.
5. **The airline card keeps refusing.** The same answer with `mode: "net"` rejects with an `AppError`, code
   `SUPPLIER_ERROR`, message "The supplier's card fee is in another currency than the checkout's.". *Mutation M3:* the
   refusal dropped, the condition becomes `uncharged.length < 0`. This case fails.
6. **Zero is zero.** A `"0.00"` USD entry, in both modes, gives
   `toEqual({ brand: "VISA", bin: "424242", supplierFee: "0.00", feeLines: [FEE_LINE], total: "1.70", source: "supplier_quote" })`.
   There is no `otherCurrency` key and no refusal in `net`. `total` is the quote's own sum; `cardFeeFor` applies the
   mode later. *Mutation M4:* the zero filter dropped,
   `.filter((entry) => !new Money(entry.amount).isZero())` becomes `.filter(() => true)`. The `net` assertion fails.
7. **The checkout currency first.** An offer with an EUR 1.20 entry and a USD 9.99 entry, in `net` mode, gives
   `supplierFee: "1.20"`, no `otherCurrency` and no refusal. *Mutation M5* (item 2) also fails here.
8. **The plan carries the mode.** In "the plan's reading of the priced offer", `prepare(..., "net")` gives
   `plan.mode === "net"` and `prepare(..., "markup_rules")` gives `"markup_rules"`. `plan.query` is unchanged: its
   `toEqual` at the case near line 667 holds. *Mutation:* `prepare` returns `mode: "markup_rules"` whatever it is
   given. This assertion fails.
9. **End to end, card path.** The new describe at the end of `create-payment.int.test.ts`, "a supplier card fee in
   another currency [FIX-W99-CARD-FEE-CURRENCY]". `stub.setDefaultScenario("card-fee-other-currency")` is set inside
   `try`, and `finally` sets `"success"` again.
   - createPayment with VISA (BIN 424242) gives `201`:
     - `cardFee` `{ amount: "0.50", currency: "EUR" }` (alpha's 0.50 VISA surcharge alone);
     - `amount` = offer + 0.50;
     - the PaymentIntent's form `amount` in cents;
     - `card_fee_lines` `[{ source: "amadeus", ruleId: null, amount: "0.00", refundable: false }, { source: "fee_rule", …, amount: "0.50", … }]`.
   - updatePayment with MASTERCARD gives `200`: `cardFee` `{ amount: "0.00" }`, `amount` = offer, and the Stripe update
     to that amount.
   - `api.sink.records()` (`ota/backend/test/support/create-test-app.ts` lines 60 and 74-76) holds two lines with `msg`
     `payments.card_fee_other_currency` at level 40. They carry `cardBrand` VISA, then MASTERCARD, `currency: "EUR"`,
     and `otherCurrency` `[{ amount: "1.20", currency: "USD" }]`, then `[{ amount: "1.50", currency: "USD" }]`. No log
     line holds `424242` next to that `msg`.
   - On the base code this case fails with `502` and "The supplier's card fee could not be read." (step 3).

   *Mutations:*
   - M2 (item 4): the case fails with `502`.
   - M8, no warning: `if (quote?.otherCurrency === undefined) {` becomes `if (quote?.otherCurrency !== null) {`. The log
     assertion fails.
10. **End to end, airline card.** A new case at the end of "an airline-card payment" in
    `airline-card-payment.int.test.ts`, "refuses a supplier fee in another currency for the airline card, changing
    nothing [FIX-W99-CARD-FEE-CURRENCY]". Under the scenario, an airline-card payment's updatePayment with VISA answers
    `502`, and `expectResponseToMatch("updatePayment", …)` holds:
    - `code: "SUPPLIER_ERROR"`, with the message of item 5;
    - `paymentRows` unchanged: `cardBrand` null, `cardFee` `"0.00"`, `amount` = net total;
    - `pricingOf` still `net` with `fees: "0.00"`;
    - `stripe.requests` empty.

    *Mutations:*
    - M3 (item 5): the case answers `200` and fails.
    - M9, the mode ignored in update: `now, mode);` of the `const plan = await this.cardFees.prepare(` line becomes
      `now, "markup_rules");`. The case fails.
11. **The stub.**
    - A new case in `shopping.test.ts` (after line 310): with `X-Stub-Scenario: card-fee-other-currency`, pricing offer 2
      (EUR) with VISA, MASTERCARD and DINERS payments answers `included["credit-card-fees"]` entries in USD with
      amounts 1.20, 1.50 and 0.00. `bags` with it are unchanged, and `stub.requests().at(-1)` records the scenario.
    - The pinned list (lines 640-651) ends with `"card-fee-other-currency"`.

    *Mutation M10:* the scenario answers the offer's own currency, `offerCurrency === "EUR" ? "USD" : "EUR"` becomes
    `offerCurrency`. The new stub case fails, and item 9 then fails with the stub's EUR 1.20.
12. **Nothing weakened, only the Files.**
    - `git diff --numstat START` prints the 24 Files and nothing else.
    - `git diff -U0 START -- '*.test.ts' | grep -E '^-[^-]' | grep -c expect` prints `1`: line 35 of the first changed
      test.
    - Every test file keeps or raises its count of `expect(`.
    - The fixture lines changed in `card-fee-call.test.ts` and `card-fees.test.ts` are the two `usd`/`unreadable`
      answers of "Tests changed by the owner's decision", the plan helpers' `mode` and the `prepare` arguments.
13. **The request is unchanged.** `card-fee-call.test.ts` lines 62-89 and `card-fees.test.ts`'s "quotes the fee with
    Flight Offers Price" (byte-equal `JSON.stringify` of the body) are unchanged and pass. The payments integration
    tests that existed at START pass unchanged (OBE-131's Acceptance).
14. **The PCI pack and the deploy guides.**
    - With `ota/docs/pci/data-flow.md` as at START, `node tools/ci/check-pci-refs.mjs` reports exactly the moved links:
      `payments.service.ts#L565` and `amadeus.adapter.ts#L308`.
    - `fix-pci-refs.mjs --dry-run` moves exactly them.
    - With the task's page it reports 0 problems.
    - `node tools/ci/gcp-deployment.test.mjs --refs` reports 0 problems.
15. **Lint, format, types, whitespace, hosts.**
    - `pnpm exec eslint` on the code Files is clean;
    - `pnpm exec prettier --check` on all 24 is clean;
    - `pnpm --filter @velexis/ota-backend typecheck` and `pnpm --filter @velexis/amadeus-stub typecheck` pass;
    - `git diff --check START` is clean;
    - `node tools/ci/check-no-hardcoded-hosts.mjs` reports 0 problems.
16. **The whole suites**, each log in `$L`. A failure of another file is reported with its log, never hidden or re-run
    away.
    - `flock /home/user/wt/root-tests.lock pnpm --filter @velexis/ota-backend test:int` passes: the base's count plus 2.
    - Then `pnpm lint`, `pnpm typecheck`, `flock /home/user/wt/root-tests.lock pnpm test`, `pnpm format:check`,
      `pnpm contracts:lint` and `pnpm plan:lint` (an OADR changes).
    - Then `flock /home/user/wt/root-tests.lock node --test tools/ci/*.test.mjs`.
17. **After the merge and the deploy** (the owner's step, not the task's). On the owner's VM, "Review total" of a new USD
    checkout answers `200` when the stored fee was in another currency. The warning line names that currency.
    **[Q4]**: if the VM's row shows an unreadable amount instead, this item fails, and the brief needed the reader
    change of "Waits for the owner".

## Verify

Run from the worktree after `source /home/user/wt/test-env.sh`, `L`, `T` (step 1) and the task's commit. **Not
proven:** no draft exists. The plan's check writes the draft, runs this block, and replaces every "(expected)" with the
value it printed. The mutations use W91's and W98's restore method, `keep`/`back`. Never use `git stash`.

Short form, for the records and the go note:
`pnpm --filter @velexis/ota-backend test card-fee && pnpm --filter @velexis/amadeus-stub test shopping && pnpm --filter @velexis/ota-backend test:int payments/create-payment payments/airline-card-payment`

```
L=<scratch>/w99/logs/FIX-W99-CARD-FEE-CURRENCY; mkdir -p "$L"
T=<scratch>/w85/trash/FIX-W99-CARD-FEE-CURRENCY; mkdir -p "$T"
source /home/user/wt/test-env.sh; export TURBO_TELEMETRY_DISABLED=1
START=$(git merge-base HEAD claude/intelligent-bardeen-90hhu7)
A=ota/backend/src/supply/adapters/amadeus
RQ=$A/card-fee-request.ts; CL=$A/card-fee-call.ts; CF=ota/backend/src/payments/card-fees.ts; PS=ota/backend/src/payments/payments.service.ts
PR=tools/amadeus-stub/src/handlers/pricing.ts
CP=ota/backend/test/integration/payments/create-payment.int.test.ts; AC=ota/backend/test/integration/payments/airline-card-payment.int.test.ts
unit() { flock /home/user/wt/root-tests.lock pnpm --filter @velexis/ota-backend test "$@"; }
int() { flock /home/user/wt/root-tests.lock pnpm --filter @velexis/ota-backend test:int "$@"; }
stubt() { flock /home/user/wt/root-tests.lock pnpm --filter @velexis/amadeus-stub test "$@"; }
sum() { sed 's/\x1b\[[0-9;]*m//g' "$1" | grep -E '^ +(Test Files|Tests) |AssertionError|Error:|\.test\.ts:[0-9]+:[0-9]+' | sort -u | cut -c1-200; }
keep() { for f in "$@"; do mkdir -p "$T/keep/$(dirname "$f")"; cp "$f" "$T/keep/$f"; done; }
back() { for f in "$@"; do cp "$T/keep/$f" "$f"; done; }
# mut <file> <sed expression> <label> <runner> <args...>: apply, show the hit count, run (expected exit 1), restore
mut() { local f="$1" e="$2" n="$3"; shift 3; sed -i "$e" "$f"; echo "$n hits: $(git diff --numstat -- "$f" | cut -f1)"; "$@" > "$L/$n.log" 2>&1; echo "$n exit=$? (1)"; sum "$L/$n.log"; back "$f"; }
bash /home/user/wt/ensure-services.sh && pnpm db:migrate > "$L/migrate.log" 2>&1; echo "migrate exit=$? (0)"
keep $RQ $CL $CF $PS $PR
# A. the changed files alone (Acceptance 2-11)
unit card-fee > "$L/a-unit.log" 2>&1; echo "A1 exit=$? (0)"; sum "$L/a-unit.log"
stubt shopping > "$L/a-stub.log" 2>&1; echo "A2 exit=$? (0)"; sum "$L/a-stub.log"
int payments/create-payment payments/airline-card-payment > "$L/a-int.log" 2>&1; echo "A3 exit=$? (0)"; sum "$L/a-int.log"
# B. the owner's failure on the base code: the base's reader, call and flow with the task's stub and tests (Acceptance 9)
for f in $RQ $CL $CF; do git show "$START:$f" > "$f"; done
int payments/create-payment > "$L/b-base.log" 2>&1; echo "B exit=$? (1)"; sum "$L/b-base.log"; back $RQ $CL $CF
# C. mutations (each must fail; each restores its file)
mut $RQ 's/  if (entries === undefined) {/  if (entries === undefined || entries.some((entry) => entry.currency !== currency)) {/' M1a unit card-fee-request
mut $RQ 's/\.filter((entry) => entry\.currency === currency)$/.filter((entry) => entry.currency === currency || true)/' M1b unit card-fee-request
mut $RQ 's/entry\.currency !== currency && !inCurrency\.has(entry\.offerId)/entry.currency !== currency/' M5 unit card-fee
mut $CL 's/\.\.\.(otherCurrency\.length === 0 ? {} : { otherCurrency })/otherCurrency/' M6 unit card-fee-call
mut $RQ 's/amount === undefined || !DECIMAL\.test(amount) || /amount === undefined || /' M7 unit card-fee
mut $CF 's/uncharged\.length > 0 && plan\.mode === "net"/uncharged.length > 0/' M2 unit card-fees
mut $CF 's/uncharged\.length > 0 && plan\.mode === "net"/uncharged.length < 0/' M3 unit card-fees
mut $CF 's/\.filter((entry) => !new Money(entry\.amount)\.isZero())/.filter(() => true)/' M4 unit card-fees
mut $CF 's/uncharged\.length > 0 && plan\.mode === "net"/uncharged.length > 0/' M2int int payments/create-payment
mut $PS 's/    if (quote?\.otherCurrency === undefined) {/    if (quote?.otherCurrency !== null) {/' M8 int payments/create-payment
mut $CF 's/uncharged\.length > 0 && plan\.mode === "net"/uncharged.length < 0/' M3int int payments/airline-card-payment
mut $PS 's/^\(      const plan = await this\.cardFees\.prepare(trx, priced, hint, baseTotalOf(amounts), now, \)mode);/\1"markup_rules");/' M9 int payments/airline-card-payment
mut $PR 's/offerCurrency === "EUR" ? "USD" : "EUR"/offerCurrency/' M10 stubt shopping
git diff --numstat "$START" | wc -l
# D. contract (Acceptance 1)
pnpm contracts:lint > "$L/d-lint.log" 2>&1; echo "D1 exit=$? (0)"
pnpm contracts:generate > "$L/d-gen.log" 2>&1; git diff --exit-code packages/api-types/src/generated/ota.ts && echo "generated: no drift"
git diff -U0 "$START" -- ota/backend/openapi/velexis-ota-booking-api.openapi.yaml | grep -E '^[-+] ' | grep -cE '^\S+\s+(type|\$ref|enum|required|example|x-error-codes):'
git diff --stat "$START" -- docs/velexis-sdk | tail -1
unit test/contract > "$L/d-contract.log" 2>&1; echo "D2 exit=$? (0)"; sum "$L/d-contract.log"
# E. PCI and the deploy guides (Acceptance 14)
git show "$START:ota/docs/pci/data-flow.md" > ota/docs/pci/data-flow.md; node tools/ci/check-pci-refs.mjs | cut -c1-170; node tools/ci/fix-pci-refs.mjs --dry-run; git checkout -- ota/docs/pci/data-flow.md
node tools/ci/check-pci-refs.mjs | tail -1
node tools/ci/gcp-deployment.test.mjs --refs | tail -1
# F. lint, format, types, whitespace, hosts (Acceptance 15)
pnpm exec eslint $RQ $CL $CF $PS $PR ota/backend/src/supply/interface/adapter.ts $A/amadeus.adapter.ts $A/card-fee-request.test.ts $A/card-fee-call.test.ts ota/backend/src/payments/card-fees.test.ts $CP $AC tools/amadeus-stub/src/scenarios.ts tools/amadeus-stub/test/shopping.test.ts && echo "eslint clean"
git diff --name-only "$START" | xargs pnpm exec prettier --check
pnpm --filter @velexis/ota-backend typecheck > "$L/f-tc.log" 2>&1; echo "F1 exit=$? (0)"
pnpm --filter @velexis/amadeus-stub typecheck > "$L/f-tc-stub.log" 2>&1; echo "F2 exit=$? (0)"
git diff --check "$START" && echo "diff --check clean"
node tools/ci/check-no-hardcoded-hosts.mjs | tail -1
# G. only the Files, nothing weakened (Acceptance 12)
git diff --numstat "$START"
git diff -U0 "$START" -- '*.test.ts' | grep -E '^-[^-]' | grep -c expect
for f in $(git diff --name-only "$START" -- '*.test.ts'); do echo "$f $(git show "$START:$f" 2>/dev/null | grep -c 'expect(') -> $(grep -c 'expect(' "$f")"; done
```

Expected, by section:

- **Set-up:** `services ready`; `migrate exit=0 (0)`.
- **A:** `A1`, `A2` and `A3` `exit=0 (0)`, each with its count (the base's plus the new cases).
- **B:** `B exit=1 (1)`. The new card-path case fails with `502` and "The supplier's card fee could not be read.": the
  owner's failure, on the stub.
- **C:** for each of M1a, M1b, M2-M10 (M2 and M3 also as `M2int` and `M3int`), a hit count of 1 and `exit=1 (1)`, with
  the failing assertion of its Acceptance item. Then `24`: the Files are the task's again.
- **D:**
  - `D1 exit=0 (0)`; `generated: no drift`;
  - `0`: no structural line of the YAML changed;
  - an empty stat for `docs/velexis-sdk`;
  - `D2 exit=0 (0)`.
- **E:**
  - the two `PROBLEM …` lines (`payments.service.ts#L565`, `amadeus.adapter.ts#L308`) and `… 2 problems`;
  - the two moves;
  - `… 0 problems`, twice.
- **F:** `eslint clean`; `All matched files use Prettier code style!`; `F1` and `F2` `exit=0 (0)`;
  `diff --check clean`; `… 0 problem(s)`.
- **G:** the 24 lines of Files; `1`; each test file's `expect(` count equal or higher.

If the block stops in B or C, a file may be left as the base's or a mutated one. Put it back with
`back $RQ $CL $CF $PS $PR`, and check that `git diff --numstat "$START"` prints the 24 lines before anything else.

Then the remaining checks (Acceptance 16):

- `flock /home/user/wt/root-tests.lock pnpm --filter @velexis/ota-backend test:int`: about 20 minutes;
- `pnpm lint`, `pnpm typecheck`, `flock /home/user/wt/root-tests.lock pnpm test`, `pnpm format:check`,
  `pnpm contracts:lint`, `pnpm plan:lint`;
- `flock /home/user/wt/root-tests.lock node --test tools/ci/*.test.mjs`.
- Not needed: a guidebook rebuild (no guidebook file) and the E2E. The storefront and the stub's default answers are
  unchanged.

## Docs to update (in Files)

- **`card-fees.ts` header**: a dated note after the OBE-219 paragraph (line 58), saying:
  - the OBE-038 sentence "An answer in another currency cannot be used (`502 SUPPLIER_ERROR`)" now holds only for the
    airline card;
  - on a card payment, a supplier fee answered only in another currency is not charged and is logged;
  - zero is zero;
  - the owner's answer to Q1 and the Proposed (lead) items.

  The OBE-038 and OBE-131 text above it stays, as history.
- **`amadeus.adapter.ts` "Card-fee quote"** (lines 199-222): a dated note. The reader answers `priced` with the fee in
  the query's currency and `otherCurrency`, and `unavailable` only for an entry it cannot read.
- **`card-fee-call.ts` header** (lines 1-6) and **`card-fee-request.ts` header** (lines 1-7): one sentence each.
- **`supply/interface/adapter.ts`**: the OBE-131 header paragraph (lines 83-96), a dated note.
- **`ota/docs/flows/checkout-stripe.md`** §2 step 4 (line 53), a dated note after "2026-12-10 (OBE-219)…". **`ota/docs/flows/checkout-airline-card.md`** §3 step 2 (line 71): one sentence on the refusal.
- **`ota/docs/adr/0005-markup-and-fee-engine.md`**: a dated note under point 7, after line 40. It holds the rule, its
  tie to point 6 ("No FX conversion in the MVP", kept) and to OADR-0004 point 4, and the owner's words. The record is
  OADR-0005 because its point 7 row names the fee. **[Q1]**
- **`ota/backend/README.md`** line 457, "**Card fee**": one sentence after "an unreadable answer `502 SUPPLIER_ERROR`".
- **`tools/amadeus-stub/README.md`** scenario table, and **`docs/mvp/local-development.md`** §5 line 132.
- **Not changed:** `ota/docs/data-model.md`, since `CardFeeLine` keeps its shape and the supplier line holds `"0.00"`.
  The OADR-0004 text keeps its rule, and the flow note covers it (Proposed default 14).

## Records

**Planning records** (the lead's records step after this brief, as `702eaa66` did for FIX-W98-REQID-CARD; not this
task's Files). No Status changes.

- OBE-131's block (`ota/docs/plans/agent-tasks.md` line 4073, the owner of `card-fee-call.ts`): the main note "Note
  (2026-12-29, the card-fee 502 at Review total on the owner's VM, and FIX-W99-CARD-FEE-CURRENCY planned)". It holds:
  - the facts of Background;
  - the owner's words;
  - the recommended option and Q1-Q5;
  - the fix as planned (24 Files, brief and options in the lead's scratch, no build until the owner's go);
  - what stays open.
- OBE-038's block (line 1060, the owner of the `card-fees.ts` currency sentence): one pointer note to OBE-131's.

**After the merge** (the lead's records step; the integrator writes no note):

- OBE-131's block: ONE dated merged note, "Note (<date>, FIX-W99-CARD-FEE-CURRENCY, merged)", with the merge commit,
  the change, its checks, the owner's answers, the defaults and What stays open.
- The roadmap (`docs/mvp/plans/roadmap.md` §4.5): one dated sentence.
- The guidebook (the lead's guidebook step; `guidebook/` is not in Files). These pages restate the card-fee answer:
  - `guidebook/content/apps/ota-api/architecture.md`, lines 45 and 872;
  - `journeys/book-with-stripe.json` line 42;
  - the scenario lists in `guidebook/content/apps/packages/usage.md`, `apps/ota-api/usage.md`, `apps/storefront/usage.md`
    and `pages/bug-hunting.md`.

  `grep -rn "fee it cannot read\|price-changed" guidebook/content` finds them.
- If the owner answers Q3 (a) or (b), a block or a brief for the gap task (Gap-1 or Gap-2 of `options.md` §4).

## Proposed (lead) defaults

Each is "Proposed (lead), named in the report of the go that builds it, where the owner may change it" (ADR-0030
item 26).

1. **The id `FIX-W99-CARD-FEE-CURRENCY`** and the branch `task/FIX-W99-CARD-FEE-CURRENCY-card-zero`. Alternative:
   `FIX-W99-CARD-FEE`.
2. **The split.** The adapter reports the fact (`otherCurrency`), and the neutral `CardFees` decides by pricing mode.
   This is plan line 286, "reads answers into neutral objects".
   - Alternative: a `CardFeeQuery` member that tells the adapter what to do. That puts a payment rule in the adapter.
3. **The names:** `otherCurrencyCardFees`, `CardFeeInOtherCurrency`, `priced.otherCurrency`, `CardFeeQuote.otherCurrency`,
   `CardFeePlan.mode`, `warnOtherCurrency`, and the log event `payments.card_fee_other_currency`.
4. **Per offer.** An offer with an entry in the checkout currency uses it, and its entries in other currencies are left
   out. This fixes verify.md missing point 8. Alternative: list them too.
5. **A currency must be three capital letters** to be another currency. Anything else is unreadable and gets today's
   502. Alternative: any string.
6. **The airline card's message** "The supplier's card fee is in another currency than the checkout's." It names no
   supplier (ADR-0030 item 18). Alternative: keep today's "The supplier's card fee could not be read.".
7. **Zero entries** are neither refused nor logged.
8. **The warning**, at warn level from `PaymentsService` (create and update), with brand, checkout currency and the
   uncharged amounts: no BIN, no event payload member. Alternatives:
   - a `payment_events` payload member (tenant data, which the OTA admin may show; ADR-0030 item 18);
   - a staff alert (the OTA backend never writes platform tables, CLAUDE.md rule 5).
9. **`pricedOfferCardFee` unchanged.** A priced offer's entry in another currency still means "quote it", and the
   quote applies the rule. Alternative: apply the rule there too, which saves one call for API clients that price with
   card hints. The storefront never does.
10. **The stub scenario `card-fee-other-currency` and the two integration cases.** Alternative: unit tests only, which
    drops Files 13-19 and about 1.5 hours, with no end-to-end proof and no local reproduction.
11. **The new integration describe at the end of `create-payment.int.test.ts`**, so its PCI link `#L1204` does not
    move.
12. **The contract: descriptions only**, four of them, with a README §6 row. The lead reads this as not breaking under
    README §4: no type, member, status, error code, enumeration or example changes, and `cardFee` keeps its meaning
    ("Null while no card is known or when none applies"). A request refused before is now answered. Alternative: no
    contract change, since the contract says nothing on currency today.
13. **The PCI moves in the task's own commit**, so `check-pci-refs` passes on the branch. Alternative: the
    integrator's pass, which drops File 24.
14. **The record of the owner's answer** goes in a dated note under OADR-0005 point 7 and the go note in OBE-131's
    block. No `decisions.md` row, because decisions.md holds no card-fee or currency row. Alternative: a new
    decisions.md row, if the owner wants the rule there. OADR-0004 gains no note: its rule is kept.
15. **No engine test and no fake change.** The pass-through is proven through `card-fees.test.ts` over the real engine.
    Alternative: a fake step with `otherCurrency` and an engine case, which adds 2 Files and moves `fake-adapter.ts#L214`.
16. **`local-development.md`: only the new name is added.** That list also lacks `cancel-refused` today, which is left
    for the records step.

## Waits for the owner

Each question is in `options.md` §6, with its choices. What each answer does to this brief:

- **Q1** (the rule).
  - **(a)**, recommended: this brief as written.
  - **(b)**, zero only: the A-only variant.
    - Design §2-§5 drop, and the reader keeps `undefined` for a non-zero fee in another currency (only `"0.00"` passes
      line 59's currency check).
    - Files: 1-3 (one sentence), 5-6, 8 (new case only), 9, 10 (header only), 11 (new case only), 15-20, 24. That is
      about 16, or about 9 without the stub scenario and the contract sentence.
    - **The three tests of "Tests changed by the owner's decision" do not change.**
    - Size S, about 3 hours.
  - **(c)**, test environment only: Design §4's condition becomes
    `uncharged.length > 0 && (plan.mode === "net" || <live>)`, and the plan carries the environment. A case per
    environment is added. Same Files. Size about 7.5 hours.
  - **(d)**, keep refusing: this brief is void. Option F needs its own brief (about 12 Files, contract and storefront).
  - Conversion is not a choice here (OADR-0005 point 6). It needs that decision changed first.
- **Q2** (who bears). The code does not change. The OADR-0005 note records the answer, or records it as open with the
  Amadeus question.
- **Q3** (the gap). (a) or (b): this brief is unchanged, and a second brief follows after the merge. (c), the same task:
  Files grow by about 15 (the orchestrator, the completeCheckout contract text, about 11 to 13 integration test setups,
  README line 466), and the size becomes L. Not recommended. (d): What stays open records it.
- **Q4** (the VM's stored answer).
  - Currency, zero or not: as written.
  - An amount that is not a decimal string: the brief gains a reader change instead. For example, a JSON number would
    be read, with the owner's word, since the specification says `amount` is a string. Acceptance 17 changes.
  - Unknown: as written. Acceptance 17 stays the owner's check after the deploy.
- **Q5** (the refusal that remains). (a): as written. (b): about 8 Files more (the contract reason, `checkout-pay-card.js`
  `failUpdate`, `checkout-pay-airline.js` `failQuote` with its PCI links L977/L1053/L1259, `i18n.js`, `pages.md` §8,
  two storefront tests), about +4 hours.

## What stays open

1. **Which field of the VM's stored answer failed** **[Q4]**. Only the `supplier_requests` row shows it (r2 §7.1, the
   read-only SQL). Until then, that this fix unblocks the VM is an inference.
2. **Whether an airline bills a card fee on an order paid on `ACCOUNT`** **[Q2]**: a question for Amadeus.
3. **The complete-without-fee gap** **[Q3]** (`checkPaymentState`, `booking-orchestrator.service.ts` lines 1286-1328).
   It stays open until its own task. It is today the only developer path to a test booking on the VM (verify.md missing
   point 4).
4. **The refusal the traveller still sees** for an unreadable fee or an airline card: "The airline could not complete
   this request" with a futile "Try again" (`checkout-pay-card.js` `failUpdate`, lines 705-767). **[Q5]**
5. **No real Amadeus card-fee answer is recorded.** OBE-027 names no card-fee call (verify.md correction 3). The
   recorder refuses `APP_ENV=production`.
6. **Contract texts outside this fix:**
   - the conversion promised for ancillaries (around OpenAPI line 6659) and penalties (around line 6777), which no code
     does;
   - updatePayment's "stores the new priced offer" (line 8116), which `CardFees.quote` does not do.
7. **`local-development.md` §5 lacks `cancel-refused`** (Proposed default 16).

## Overlaps

No open task's Files name a File of this task other than through a folder or a shared document. None is in a wave now
(the grep of the open blocks' Files on 2026-12-29).

| Task | Status | Its Files that hold this task's | What to do |
|---|---|---|---|
| OBE-085 (PCI evidence pack) | in progress (human review) | `ota/docs/pci/data-flow.md` | Line numbers only; whichever merges later runs `fix-pci-refs`. |
| OBE-177, OBE-180 | todo | `ota/docs/flows/checkout-stripe.md`; OBE-177 also the contract, `ota/backend/openapi/README.md`, `ota.ts` | A later builder rebases; separate paragraphs. |
| OBE-179, OBE-181, OBE-182, OBE-198, OBE-199, OBE-200, OBE-208, OBE-213 | todo | the contract, its README, `ota.ts`; some `src/supply/` (folder) | As above. |
| OBE-172, OBE-203, OBE-211, OBE-212, OBE-216 | todo | `src/supply/` or `src/supply/adapters/amadeus/` (folders) | Directory entries only. |
| OBE-195 | todo | `src/payments/` (folder) | As above. |
| OBE-105, OBE-183, OBE-184, OBE-204 | todo | `ota/backend/README.md` | Different bullets. |
| OBE-215 | todo | `ota/backend/test/integration/` (folder) | As above. |

## Size

M, about 7 agent-hours, outside the plan's hours.

- The build is about 3.5 hours:
  - reader, call and interface, 0.75;
  - flow and service, 0.75;
  - stub, 0.5;
  - unit and integration tests, 1.0;
  - contract and docs, 0.5.
- The Verify block takes about 0.75 hours (13 mutation runs, 4 of them integration).
- The full `test:int` takes about 20 minutes under the lock, and the root checks about 0.5 hours.
- The report takes 0.5 hours, with 0.75 hours of slack.
- The plan's check before the build (draft and proof) is the lead's, about 2 hours more.

## Branch and worktree

`task/FIX-W99-CARD-FEE-CURRENCY-card-zero`, `/home/user/wt/w99-fix-cardfee`, based on the dev tip of
`claude/intelligent-bardeen-90hhu7` at the owner's go. Local only, never pushed.

## Not checked here

- **No draft patch, no worktree, no run.** Every expected value of the Verify block is a design target. The plan's check
  writes the draft, runs the block, and fixes the counts and the mutation lines.
- The test counts are from `grep -c` of `it(` lines (Acceptance header), not from runs.
- The exact new line numbers of the PCI links.
- Whether `stubScenario` of `@velexis/testing` needs anything. It loops over `STUB_SCENARIOS`
  (`packages/testing/test/integration/amadeus.int.test.ts` lines 291-297), so the new name should pass unchanged.
- Whether real Amadeus answers the case this fix is for. That is Q4, the owner's read of the VM.
