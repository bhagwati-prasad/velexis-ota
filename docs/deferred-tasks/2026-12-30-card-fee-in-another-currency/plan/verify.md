# Adversarial verification of options.md and brief-draft.md (FIX-W99-CARD-FEE-CURRENCY), repository at 2cec5e1d

Read-only. Nothing in the repository was changed; no worktree was made; no test of the repository ran. The only
runs were prettier and sed on hand-made copies of the design's code in a scratch folder `vchk/` (not kept), and
`node tools/ci/check-pci-refs.mjs` and `node tools/ci/gcp-deployment.test.mjs --refs` on the clean tree (both report
0 problems at base). No Amadeus, PKFare or Stripe host was called. The local secrets folder and the proof folders
were not read.

Marks: CONFIRMED (the file says exactly this), WRONG (correction and evidence follow), UNSURE (the repository cannot
settle it), IMPRECISE (the point stands, a detail is off).

## Corrections first (the brief does not build or prove as written)

1. WRONG, Verify M7 hits 0 lines. Acceptance 15 requires a prettier-clean file, and prettier (printWidth 110,
   `.prettierrc`) wraps the design's `if (amount === undefined || !DECIMAL.test(amount) || currency === undefined ||
   !CURRENCY_CODE.test(currency)) {` into five lines (checked: `vchk/rq.ts`). The sed
   `s/amount === undefined || !DECIMAL\.test(amount) || /…/` then matches nothing, the run exits 0, and the
   "exit=1 (1)" expectation fails. Working form, checked on the prettier-formatted copy (1 line, keeps a `+` line so
   `mut`'s numstat hit count is 1): `s/^\(      \)!DECIMAL\.test(amount) ||$/\1false ||/`.
2. WRONG, Verify M9 hits 0 lines. In `PaymentsService.update` the line `const plan = await this.cardFees.prepare(...)`
   is indented 8 spaces (`payments.service.ts` line 1208, inside `this.tx.run(async (trx) => {` inside the `for`
   loop); the sed anchors `^` plus 6 spaces. Working form (checked on `vchk/ps.ts`):
   `s/^\(        const plan = await this\.cardFees\.prepare(trx, priced, hint, baseTotalOf(amounts), now, \)mode);/\1"markup_rules");/`.
   The line stays one line under prettier (101 characters). The other nine mutation seds hit exactly 1 line each on
   prettier-formatted copies (M1a, M1b, M5, M6, M2, M3, M4, M8, M10). So the claim "every mutation sed was checked
   against the design's exact lines" holds only for unformatted lines.
3. WRONG by omission, the stub does not typecheck as designed. `applyScenario` (`tools/amadeus-stub/src/scenarios.ts`
   lines 195-212) is a `switch (scenario)` over `StubScenario` with no `default`, return type `ScenarioOutcome`, under
   `strict` and `noImplicitReturns` (`tsconfig.base.json` lines 17, 21). Appending a name to `STUB_SCENARIOS` without a
   `case "card-fee-other-currency":` beside `case "cancel-refused":` (line 203, `return { kind: "continue" }`) fails
   `pnpm --filter @velexis/amadeus-stub typecheck` (TS2366). Same File (15); Design §6 must name it.
4. WRONG by omission, the integration tests and the backend typecheck read the stub's `dist/`.
   - `@velexis/testing` exports `./amadeus` as `./dist/amadeus.js` (`packages/testing/package.json` exports), which
     imports `@velexis/amadeus-stub`, whose `main` is `./dist/index.js` (`tools/amadeus-stub/package.json`); `dist/` is
     git-ignored (`.gitignore` line 6).
   - `pnpm --filter @velexis/ota-backend test:int` is plain `vitest run --config vitest.int.config.ts` (no `^build`;
     only turbo's `test:int`, `turbo.json` line 157-158, builds dependencies). `mkwt.sh` builds the packages once, from
     the base.
   - So after editing `tools/amadeus-stub/src/`, `stub.setDefaultScenario("card-fee-other-currency")` throws
     `TypeError("Unknown stub scenario; use one of: …")` from the stale dist (`server.ts` lines 294-297), and
     `pnpm --filter @velexis/ota-backend typecheck` (`tsc --noEmit`, no project references) rejects the literal
     against the stale `dist/*.d.ts`.
   - Effect: step 3 ("must fail with 502 … the owner's failure, reproduced on the stub") fails for the wrong reason;
     A3, B, M2int, M8, M3int, M9 and F1 are wrong too.
   - Fix: after Files 15-16 and before any backend run, `pnpm --filter @velexis/amadeus-stub build` (the stub README's
     own command, line 383: "tsc -b to dist/"), then `pnpm --filter @velexis/testing build`; repeat after any later
     stub edit. Put it in Steps 3 and 7 and at the top of the Verify block.
5. WRONG, Files gap: `ota/backend/src/supply/interface/index.ts`. The index re-exports named types one by one
   (`type CardFeeQuery`, `type CardFeeQuoteCallResult`, lines 25-27); it has no `export *`. Every adapter imports from
   `"../../interface"` (no file imports `interface/adapter` directly). Design §1 types `otherCurrencyCardFees` as
   `CardFeeInOtherCurrency[]` in `card-fee-request.ts`, which needs `type CardFeeInOtherCurrency` in the index. Add
   it as File 25 (or the design must not name the type outside `adapter.ts`). `interface.test.ts` scans the folder for
   supplier names (lines 16-17, 32-40): the new JSDoc names none, as written.
6. WRONG by omission, ADR-0001 item 4 governs the OADR-0005 change and the brief does not follow it.
   - `docs/mvp/adr/0001-record-architecture-decisions.md` item 4, refinement exception: "An accepted ADR may be
     revised in place when the revision records a decision of the lead (or of the product owner) that refines the ADR
     without reversing it … The revision adds a dated line to the ADR's **Revisions** field that names the decision and
     the points it changed, and the changed points say what holds now. Reversing a decision, that is replacing what an
     ADR chose with something else, still needs a new ADR that supersedes it."
   - OADR-0005 is `Status: Accepted`, `Deciders: OTA backend tech lead` (lines 3-5), and its line 6 lists every dated
     note (FIX-W28-CANCEL, FIX-W34-OTA, OBE-119, OBE-162, OBE-192).
   - File 22 must also add a dated entry to OADR-0005's **Revisions** line (line 6), and the brief must state the
     reading that the note refines point 7 (completes it for a supplier fee answered only in another currency) and
     does not reverse it.
   - ADR-0001 Follow-ups: "Every pull request that changes a recorded decision updates the ADR index". The OADR-0005
     row of `ota/docs/adr/README.md` (line 15) already carries FIX-W28-CANCEL's revision ("a cancellation keeps the
     card fee unless its stored line is refundable"). Add `ota/docs/adr/README.md` as File 26 (one clause in that row).
7. IMPRECISE, the "accepted lead rule". `card-fees.ts` lines 12-13 is OBE-038's own sentence. The wave-79 acceptance in
   that file (lines 39-42) names other items: the capability first, `skipped`, `query`, the call's context. The text
   accepted with the go for wave 79 that covers a fee in another currency is `amadeus.adapter.ts` lines 219-222 ("an
   unreadable fee as `unavailable`"), read with lines 214-215 ("an entry of the brand in another currency or form
   `unavailable`"). OBE-038's block (`agent-tasks.md` line 1060) has no Acceptance on currency. The conclusion stands:
   it is a lead rule, not an owner decision.
8. IMPRECISE, Q3's reason "today the gap is the only developer path to a test booking on the owner's VM".
   - Two other no-code paths exist in the earlier research: sell in the fee's currency (option W; verify.md missing
     point 1, "the likeliest fix with no code") and other brand ticks (verify.md missing point 3). Both depend on the
     stored answer (Q4), as the gap path depends on untested Stripe behaviour.
   - None of them books for real without a real test office: Create Orders names queue 50 of the queuing office
     (verify.md correction 1 and missing point 5).
   - Say "the only path that does not depend on the stored answer", or drop the reason.
9. IMPRECISE, the gap is wider than "an API client can skip the fee".
   - `checkPaymentState` (`booking-orchestrator.service.ts` lines 1287-1325) checks status and amount only.
   - createPayment answers `clientSecret` to the browser (the owner's posted payment JSON holds one).
   - So a traveller on the hosted storefront can confirm the PaymentIntent from the browser console without "Review
     total", and skips both the supplier fee and the OTA's own `payment_card` surcharge (r4 lines 29-31 say so).
   - Q3 must say this. It changes the owner's choice between (a), which is scoped to sources with `cardFeeQuote`, and
     (b), which also closes the OTA's own surcharge for PKFare checkouts.
10. IMPRECISE, Acceptance 8 names a mutation ("`prepare` returns `mode: "markup_rules"` whatever it is given") that the
    Verify block does not run. Section C has M1a, M1b, M2 to M10 only. Add its sed (e.g. on the plan literal's
    `mode,` line in `prepare`) or say it is not run.

## Claim by claim

### Established facts

- CONFIRMED: one source of the message. `card-fee-call.ts` lines 78-84 answer `unavailable` with
  `AppError("SUPPLIER_ERROR", { message: "The supplier's card fee could not be read." })` when `quotedCardFee` gives
  `undefined`.
- CONFIRMED: `quotedCardFee` (`card-fee-request.ts` lines 41-65) returns `undefined` at line 60 for a matching
  brand-and-offer entry whose `amount` fails `/^\d+(?:\.\d+)?$/` or whose `currency` is not the query's (line 59),
  before the sum. So `"0.00"` in another currency fails too.
- CONFIRMED: `pricedOfferCardFee` (`card-fees.ts` lines 157-173) has the same strict rule (line 167), and returns
  `undefined` ("the fee has to be quoted"). It does not answer 502.
- CONFIRMED: the query currency is `row.currency` (`card-fees.ts` lines 331, 349).
- CONFIRMED: the order in `PaymentsService.update`: `prepare` line 1208, `quote` line 1219, `gateway.updateAmount`
  line 1229. Nothing is held when the quote throws.
- CONFIRMED: `SupplyEngine.quoteCardFee` returns the adapter's answer object unchanged (`supply-engine.ts` lines
  1973-1993). An extra member of `priced` reaches `CardFees.quote` with no engine change.
- CONFIRMED: the stub answers fees in its fixture's EUR only.
  - `creditCardFeesFor` is at `tools/amadeus-stub/src/handlers/pricing.ts` lines 191-217.
  - The fixture `credit-card-fees.json` is `"source": "synthetic"`, with VISA 1.20, MASTERCARD 1.50 and
    AMERICAN_EXPRESS 3.95, all in EUR.
- CONFIRMED: the storefront prices without card hints (`offer.js` line 59, `PRICE_INCLUDE` = bags, other-services,
  detailed-fare-rules).
- CONFIRMED: Flight Offers Price v1.15 takes only `body`, `include` and `forceClass`; `FlightOfferPricingIn` has
  `type, flightOffers, payments, travelers, additionalInformation`; `CreditCardFee.currency` has no description,
  example "USD" (`docs/amadeus-api/FlightOffersPrice_v1_Version_1.15_swagger_specification.json`).
- IMPRECISE: "A moved fare would answer 409, so the answer kept the priced USD grandTotal". `changedFares`
  (`card-fee-request.ts` lines 68-83) compares the number only, never `price.currency`. The inference holds for the
  number.
- CONFIRMED: on the Stripe path Amadeus never sees a card. `create-order-request.ts` lines 22-23 ("the traveller
  pays the OTA through Stripe; Amadeus never sees a card on this path"); `ORDER_FORM_OF_PAYMENT = "ACCOUNT"`, with
  the JSDoc "the OTA settles with the airline on its account". OADR-0010 point 7 (line 64): "the OTA-merchant model
  uses `other` forms of payment".
- CONFIRMED: whether an airline bills a card fee on an `ACCOUNT` order is not in the repository (no text found).
- CONFIRMED, the gap: the "no fee quoted, refused" rule is only in `checkAirlinePayment` (lines 1255-1284). IMPRECISE:
  options §1.8 says "test at line 1274"; line 1274 is the code's `if (checkout.paymentBrand !== card.brand())`.

### No FX source

- CONFIRMED: no exchange rate in code, migrations or packages.
  - `reference.currencies` has `code, numeric_code, name, symbol, minor_units, is_active` and timestamps only
    (`platform/backend/migrations/reference/0001_baseline.sql` lines 13-22; it is the only reference migration).
  - `git grep exchange_rate` finds only a Stripe dispute fixture (`packages/testing/fixtures/stripe/...`).
  - FX appears only in background designs (`docs/ota-architecture-review.html`, `docs/ota-build/`), which
    decisions.md §3 line 58 calls "Background only".
  - The code says "no FX in the MVP" in several places: `pricing.types.ts` line 110, `priced-offers.mapper.ts` lines
    1134 and 1429, `customers.repository.ts` line 13 ("the MVP has no exchange rates").
- CONFIRMED: PADR-0003 item 4 (line 18) keeps the charge's original currency on a settlement line after Stripe
  settles it. It gives no rate before a payment.

### What the fee is for and who bears it

- CONFIRMED: the fee is the Amadeus (airline) credit-card fee.
  - OADR-0004 point 4 (line 40): "the airline's card fee where applicable" on the airline-card path.
  - OADR-0005 point 7 row (line 34): it is charged at "Card brand known" on the card path too.
- CONFIRMED with a nuance, no recorded reason for the card-path fee. The only purpose text is the frozen design's
  condition "and the storefront passes card fees on" (`docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml`
  line 6631; live line 7772). It speaks of passing a fee on; no setting of that name exists (options D says so).
- IMPRECISE: "the card fee the traveller pays lands on the OTA's statement (ADR-0011 line 43)". That holds in
  `velexis` mode. With Connect or the OTA's own keys (decisions.md line 33) the money is in the OTA's own Stripe
  account. Either way the OTA receives it, so "the OTA receives less" under C stands.
- MISSING from Q2: ADR-0012 line 74. "**Velexis is the contracting and, for live ticketing, the accredited party on
  the shared account.** Commercial and IATA/ARC terms with Amadeus and with each OTA must be settled before live sales
  (follow-up)." For Velexis supply on Amadeus, an airline's bill would reach Velexis's accredited office first, and the
  terms with the OTA are an open follow-up. Q2 must cite it.
- IMPRECISE: Q2 (b) cites ADR-0030 item 7, "I will do it offline. I would reconcile with OTA later." ADR-0011's
  2026-11-25 note (line 49) ties item 7 to the PKFare wallet ("Velexis pays PKFare … and recovers the cost from the OTA
  offline"; items 5 and 7). It does not decide Amadeus ticket costs.

### Decision quotes (each re-opened; all exact unless marked)

- CONFIRMED exact: decisions.md line 3 ("To change a decision, edit this file first, then the ADR that records it,
  then the plans."), line 32 (two methods), line 34, line 36, line 74, line 76. decisions.md has no card-fee, currency
  or conversion row (grep of fee/currenc/convers/FX/surcharge/card finds lines 32 and 76 only).
- CONFIRMED exact: ADR-0030 items 1 (line 19), 4 (22), 6 (24), 7 (25), 18 (36), 26 (44).
- CONFIRMED exact: OADR-0019 item 9 (line 23), item 14 (line 28).
- CONFIRMED exact: OADR-0005 line 5 (Deciders), point 6 (line 26), point 7 row (line 34), point 9 (line 44), line 57.
- CONFIRMED exact: OADR-0004 point 4 (line 40) and the 2026-10-23 note (line 51); OADR-0010 point 7 (line 64).
- CONFIRMED exact: ADR-0006 lines 18, 25 and 73.
- CONFIRMED exact: multi-supplier plan lines 270, 281, 286 and 625.
- CONFIRMED exact: `ota/backend/openapi/README.md` §4 rows (lines 68-80).
- CONFIRMED exact: AGENTS.md lines 117 and 119.
- CONFIRMED exact: OBE-131 Acceptance (`agent-tasks.md` block line 4073, item at 4089).
- CONFIRMED exact: `checkout-stripe.md` line 53.
- CONFIRMED exact: `amadeus.adapter.ts` lines 214-215 and 219-222; `card-fees.ts` lines 12-13.
- IMPRECISE: `adapter.ts` "line 1276". The JSDoc "a fee in another one cannot be used" is line 1275; the member is
  line 1276.
- IMPRECISE: "OADR-0005 point 6 … follows its precedent". Point 6 governs the `fixed_currency` of the OTA's own
  markup and fee rules, not a supplier's fee. It is an analogy, not the governing text. The governing "no conversion"
  texts for a supplier amount are plan lines 281 and 625 and point 6's last sentence.
- MISSING counter-precedent (needed for a neutral Q1): OADR-0020 Revisions (line 7). A PKFare pricing "is refused with
  `424` before sending when the account's wallet currency is unknown or another". Where a supplier amount in another
  currency is a cost, the records refuse it rather than absorb it. Q1 should show both precedents.
- CONFIRMED: no PADR mentions a card fee (grep of `platform/docs/adr/`).
- CONFIRMED: nothing in decisions.md or an ADR forbids C, or requires F, as a code rule.
  - C keeps ADR-0030 items 1 and 4 and OADR-0019 items 9 and 14: the rule is by pricing mode, with no hook and no
    supplier name.
  - It needs ADR-0001 item 4's refinement procedure (correction 6) and the owner's word.
  - B (conversion) contradicts plan line 625 and OADR-0005 point 6.

### Contract

- CONFIRMED: the four descriptions are where the brief says.
  - createPayment "Credit-card fee." is at lines 7769-7777.
  - updatePayment "Fee." is at lines 8113-8120.
  - The "Airline card" paragraph is at lines 8131-8136.
  - `CheckoutTotals.cardFee` is at lines 38134-38141.
- CONFIRMED: `updatePayment` already lists `SUPPLIER_ERROR` (x-error-codes).
- CONFIRMED: the SDK JSDoc lists `SUPPLIER_ERROR (502)` (`ota/sdk/src/namespaces/checkout.js` lines 448-474).
- CONFIRMED: the generated `ota.ts` carries those descriptions as doc comments (lines 1276, 1322, 1330, 9509).
- CONFIRMED: the SDK route generator carries no description (`ota/sdk/scripts/generate-operations.mjs`), so File 2
  is the only generated file.
- UNSURE, "descriptions only, not breaking" (Proposed default 12).
  - README §4's additive row reads "A clearer description that does not change behaviour". This change describes a
    behaviour change: a request answered 502 before now answers 200, with a `cardFee` that no longer holds a supplier
    fee answered only in another currency.
  - The breaking row reads "Changing the meaning of an existing field, parameter or code".
  - The lead's reading may stand, but the brief should quote both rows and say why `cardFee` keeps its meaning. A
    stricter reading needs an ADR (ADR-0006 line 25).
- CONFIRMED (worth adding to the description change): updatePayment line 8128 says "Amadeus errors / timeouts →
  `502` / `503` / `504` (nothing changed, retry)". The remaining refusal is not worth a retry (verify.md §3).

### Files, PCI and references

- CONFIRMED: the PCI links into the Files are `amadeus.adapter.ts#L308` and `payments.service.ts#L565`
  (`data-flow.md` line 103, one link each), and `create-payment.int.test.ts#L1204` (`data-flow.md` and
  `responsibility-matrix.md` line 41).
  - The header note above line 308 and the warning call in `create` (lines 543-553, before 565) move the first two.
  - A describe appended after line 1300 does not move the third, unless the builder adds an import line at the top of
    the file. The brief should forbid that or name `responsibility-matrix.md` as a fallback File.
- CONFIRMED: at base both checks report 0 problems: `check-pci-refs` "510 references checked, 0 problems" and
  `gcp-deployment.test.mjs --refs` "429 notes checked, 0 problems". The deploy guides cite none of the Files by line;
  they cite `deploy/README.md`, `platform/admin/README.md` and `tools/e2e/README.md`.
- CONFIRMED: no PCI page describes card-fee behaviour (no "fee" in `ota/docs/pci/*.md`).
- CONFIRMED: no other test constructs a `CardFeePlan` or calls `prepare`; the plan helpers are at `card-fees.test.ts`
  lines 307, 432, 810 and the `prepare` calls at 584, 613, 667, 718.
- CONFIRMED: `shopping.test.ts` lines 640-651 is the only exact pin of `STUB_SCENARIOS`. `orders.test.ts` line 1159
  uses `arrayContaining`; `server.test.ts` line 829 and `packages/testing` join the list.
- IMPRECISE: `scenarios.ts` locations. `STUB_SCENARIOS` is at lines 35-46 (not 30-41) and the header comment at lines
  1-26 (not 9-24).
- IMPRECISE: the stub README needs more than "one row of the scenario table (around line 275)". The table is at lines
  278-288, and two lists of the operation-specific scenarios repeat the names: line 247 (step 5) and line 290.
- CONFIRMED: no `fake-adapter.ts`, engine-test or `data-model.md` change is needed: the engine passes the answer
  through, and `CardFeeLine` keeps its shape.
- CONFIRMED: `local-development.md` line 132 is in §5 and lacks `cancel-refused`.
- IMPRECISE: the Records' guidebook grep. `grep "fee it cannot read"` finds nothing in `guidebook/content`; the
  pages are found by `price-changed`. `architecture.md` line 393's "another currency" sentence is PKFare's expected
  debit, not the card fee.
- CONFIRMED: `plan:lint` reads the three task files, AGENTS.md, CLAUDE.md and README.md
  (`tools/plan-lint/plan-lint.mjs` lines 41, 48). IMPRECISE: "`pnpm plan:lint` (an OADR changes)". It does not check
  an OADR. It is harmless to run, but it proves nothing about File 22.

### Tests changed by the owner's decision

- CONFIRMED: `card-fee-request.test.ts` line 35 is `quotedCardFee(included, "VISA", ["2"], "USD", 2)` against EUR
  entries. Under A + C it is `"0.00"`; under A alone (VISA 1.20 is non-zero) it stays `undefined`.
- CONFIRMED: `card-fee-call.test.ts` lines 147-158 and `card-fees.test.ts` lines 386-408 use a USD 1.20 entry. Under
  A alone both stay 502.
- CONFIRMED: Acceptance 12's count of 1 removed `expect` line holds. Line 584's change is not inside an `expect`; the
  multi-line `prepare` calls only gain lines; the `usd`/`unreadable` fixtures sit outside `expect` lines.
- MISSING: `card-fee-call.test.ts` lines 138-145, "checks the fare before the fee: a moved fare with an unreadable fee
  is still PRICE_CHANGED", uses a USD entry (line 140).
  - Under A + C a USD entry is no longer unreadable, so the title's premise becomes false.
  - The assertion still passes and still catches a reordering.
  - AGENTS.md line 117 ("If a test is wrong, say so … fix it as a visible, separate change"): change its fixture to the
    same `"1,20"` entry, as a fixture-only line, or record why it stays. The brief lists it as "not changed, checked"
    without noting the false title.
- CONFIRMED: base counts by grep: `card-fee-request.test.ts` 4; `card-fee-call.test.ts` 7 `it` plus 5 `it.each` rows
  = 12; `card-fees.test.ts` 23; `shopping.test.ts` 24.

### Acceptance and mutations

- CONFIRMED: Acceptance 2-7, 9 and 11 are testable, and their mutations (M1a, M1b, M5, M6, M2, M3, M4, M8, M10) fail
  the named assertion, by reading of the fixtures.
  - `FEE_LINE` is 1.70 (`card-fees.test.ts` line 302), so total "1.70" is right.
  - M6's `otherCurrency: []` breaks the `toEqual` at lines 114-118.
  - M7's let-through `"1,20"` makes `Money.plus` throw, so the 502 case fails, once the sed hits (correction 1).
- WRONG: M7 and M9 as written (corrections 1 and 2).
- IMPRECISE: M10's "and item 9 then fails with the stub's EUR 1.20" holds only after a rebuild of the stub's dist with
  the mutation. The Verify block runs M10 against the stub's own tests only.
- CONFIRMED: Acceptance 9's helpers exist: `api.sink.records()` (used the same way in
  `airline-card-completion.int.test.ts` line 1112), `stub.setDefaultScenario` (`packages/testing/src/amadeus.ts`
  line 87), and alpha's VISA 0.50 rule (`create-payment.int.test.ts` lines 445-459).
- CONFIRMED: payment `cardFee` is `{0.00}` when a brand is known (`payments.service.ts` line 305).
- CONFIRMED: Acceptance 10's helpers exist (`airline-card-payment.int.test.ts` lines 393, 413, 701).
- IMPRECISE: Acceptance 8's mutation is not in the Verify block (correction 10).

### Owner questions

- Q1, buildable: (a), (b), (c) and (d) can each be built.
  - (c) needs no new plan member: `quote(ctx, …)` already has `ctx.environment`.
  - (d) voids this brief.
- Q1, not neutral or complete on three points:
  - Options G (no supplier quote on the card path) and D (a per-OTA setting) are in options.md §3 but not among
    Q1's choices. List them, or say why they are not offered.
  - Q1 gives the money consequence of no choice. Under (a) the traveller pays less and the OTA collects less (options
    §3 C).
  - Q1 shows only the precedent that favours (a) (OADR-0005 point 6), not OADR-0020's 424.
- Q1 (c), ambiguous: "test environment" must say the OTA's test environment (Stripe test keys, tenant environment
  `test`), not `APP_ENV`. The owner's VM runs `APP_ENV=production` with the OTA in test mode.
- Q2, buildable (records only). Add ADR-0012 line 74 and correct the ADR-0030 item 7 citation (above).
- Q3, buildable. Correct its reason (correction 8) and its scope (correction 9). (c)'s size of "about 15 Files" is
  UNSURE; it was not counted here.
- Q4, buildable and neutral. The redactor keeps amounts and currencies (`packages/logger/src/redact-payload.ts` has no
  amount or currency key), so the three values are readable in the stored row.
- Q5, buildable. Its size, "+4 hours, +8 Files", is UNSURE; it was not counted.
- Proposed default 14 (the record goes in an OADR-0005 note, with no decisions.md row): CONFIRMED that decisions.md
  holds no card-fee row. Note that decisions.md line 3 makes it the home of the owner's answers. The owner may want a
  row; it is listed as an alternative, which is enough.

### Sizes

- UNSURE, but plausible: "M, about 7 agent-hours".
  - With corrections 3-6 and 10 it becomes 26 Files (24 + `supply/interface/index.ts` + `ota/docs/adr/README.md`).
  - It adds a stub build step, two fixed seds and one more mutation.
  - Estimate: about 7.5-8 agent-hours, still M.
- "24 Files" is WRONG: 26 (corrections 5 and 6).
- UNSURE: 2.1 GB free on `/` (checked again: 2.1 GB), close to the 1.5 GB floor. Several backend integration runs
  plus the full `test:int` may need a disk check between sections.

## Missing points (none of options.md or brief-draft.md says them)

1. ADR-0001 item 4 (refinement, Revisions line, ADR index), correction 6.
2. ADR-0012 line 74 (Velexis the accredited party; the terms with each OTA open) for Q2.
3. OADR-0020's 424 for a supplier amount in another currency, a counter-precedent for Q1.
4. `supply/interface/index.ts` named exports, correction 5.
5. The stub's `applyScenario` switch, correction 3, and the stub's `dist/` rebuild, correction 4.
6. Prettier reflows the design's reader condition, so line-based mutations must target prettier-formatted lines
   (correction 1). The same applies to `const otherCurrency = otherCurrencyCardFees(...)` in `card-fee-call.ts` and to
   `brandEntries`' signature, both wrapped by prettier (no mutation targets them today).
7. The gap reaches the hosted storefront's traveller and the OTA's own surcharge, correction 9.
8. `card-fee-call.test.ts` lines 138-145: the false premise in the title.
9. updatePayment's "retry" sentence (contract line 8128) and the README §4 classification (UNSURE above).
10. No runbook names the new warning `payments.card_fee_other_currency` (`ota/docs/runbooks/README.md` line 49 says how
    to read warnings; line 145 asks a task that "changes what an operator must do" to change the runbook). Q2 (a)
    relies on someone reading that line. Either name it in the OBE-131 note for the operator, or add a runbook
    sentence (one more File).

## Corrections the brief needs

1. Design §1 and Verify: replace M7's sed with `s/^\(      \)!DECIMAL\.test(amount) ||$/\1false ||/`, and write the
   reader's condition as prettier prints it (five lines).
2. Verify: M9's sed with 8 spaces (correction 2).
3. Design §6 and File 15: add `case "card-fee-other-currency":` to `applyScenario` (beside line 203, `continue`).
   State it in "Fixture and argument changes only" so the reviewer expects it.
4. Steps 3 and 7, and the top of the Verify block: `pnpm --filter @velexis/amadeus-stub build && pnpm --filter
   @velexis/testing build` after any stub edit, before backend `test:int` runs and before the backend typecheck. Add
   to "Expected": `build exit=0`.
5. Files: add `ota/backend/src/supply/interface/index.ts` (one `type CardFeeInOtherCurrency,` line) and
   `ota/docs/adr/README.md` (the OADR-0005 row). Write 26 everywhere 24 is written: Files, Acceptance 12 "the 24
   Files", Verify C's `24`, G, "Short form" note, Size.
6. File 22: a dated entry in OADR-0005's **Revisions** line (line 6), with ADR-0001 item 4 quoted, and the reading
   "refines point 7, reverses nothing".
7. "The decisions that bind this task": add ADR-0001 item 4, ADR-0012 line 74 and OADR-0020 line 7. Reword the
   card-fees.ts lines 12-13 entry to say the wave-79 acceptance is `amadeus.adapter.ts` lines 219-222's.
8. Q1 (options §6): add G and D as choices or as explicitly not offered, with reasons; one line of money effect per
   choice; both precedents; "the OTA's test environment, whatever APP_ENV" in (c).
9. Q2: add ADR-0012 line 74; replace (b)'s ADR-0030 item 7 basis (PKFare wallet) with "no record decides it for
   Amadeus".
10. Q3: the scope (a traveller from the browser console; the OTA's own surcharge too) and the reworded reason
    (correction 8).
11. Acceptance 8: add the mutation's sed to section C, or drop the mutation sentence.
12. "Tests changed by the owner's decision": add `card-fee-call.test.ts` line 140's fixture (to `"1,20"`) as a
    fixture-only change, or record why it stays with its now-false title.
13. Small locations: `STUB_SCENARIOS` lines 35-46; scenarios header lines 1-26; `adapter.ts` JSDoc line 1275; the stub
    README table lines 278-288 plus lines 247 and 290; options §1.8's "test at line 1274" is code. The guidebook grep
    should be `price-changed` only.
14. Verify "Then the remaining checks": drop "(an OADR changes)" after `pnpm plan:lint`, or replace it with a check
    that reads File 22 (e.g. `grep -c 'FIX-W99-CARD-FEE-CURRENCY' ota/docs/adr/0005-markup-and-fee-engine.md` ≥ 2:
    the note and the Revisions entry).
15. Proposed default 11: add "no import line is added at the top of `create-payment.int.test.ts`" (it keeps
    `#L1204`), or list `responsibility-matrix.md` as the fallback File.
16. Contract (Design §7): quote README §4's two rows and give the reading for `cardFee`. Consider one sentence on
    line 8128's "retry" for the remaining refusal (still a description).
