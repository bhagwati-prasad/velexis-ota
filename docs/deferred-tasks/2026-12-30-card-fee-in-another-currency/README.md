# Card fee in another currency blocks card checkout

| | |
|---|---|
| **Deferred on** | 2026-12-30, by the owner |
| **Proposed task ID** | `FIX-W99-CARD-FEE-CURRENCY`: a fix task. It has no plan block yet, and no plan Status was changed. |
| **Status** | **Started, planning only.** Planning is about 60% done by step count (4 of 7 steps in §5). The steps differ in size, and step 1 came before the go to plan. The build has not started (0%). Nothing in the code changed. |
| **Next step** | Get the owner's answers to the four open questions (§6). Then apply `plan/verify.md`'s corrections to the brief and to `plan/options.md` §6 (§8 step 4). |
| **Base of every `file:line`** | Commit `2cec5e1d` on `claude/intelligent-bardeen-90hhu7`. Check the lines again before you use them (§8 step 2). |

## 1. The owner's words (verbatim, dated)

- **2026-12-29, the report.** "After putting in a dummy card for payment. I get following error
  `{"error":{"code":"SUPPLIER_ERROR","message":"The supplier's card fee could not be read.","status":502,"requestId":"<requestId>"}}`
  The message on screen is "The airline could not complete this request" along with "Try again" button. What is
  causing this error. How to test one complete booking with payment so that I can test cancellation and other
  processes." Here the request id is replaced by a placeholder, and the JSON is set in code format.
- **2026-12-29, the go to plan.** The lead asked: "Should I plan a fix task so a card fee in another currency stops
  blocking checkout?" The owner answered: **"Plan the fix task"**. That asks for a plan only. Nothing is built until the
  owner gives a later go.
- **2026-12-30, the deferral.** "create a directory for deferred tasks. Put the current task in that directory, it
  should include all of the task information and context in a directory along with today's date and title of the task.
  I would revisit them in future and do them, stop doing it for now. …" The owner sent this instead of answering the
  questions in §6. The full text is in `../README.md`.

## 2. The problem

- **Where it happened.** The owner's toy Google Cloud VM, installed with `deploy/gcp-deployment/gcp-minimal.html`
  (X-078), runs `APP_ENV=production`. On it, the OTA is in test mode on Velexis's Amadeus test account.
- **What happens.**
  1. At "Review total" on a Stripe card payment, the storefront sends `checkout.updatePayment` with the card brand.
  2. The backend asks Amadeus for the airline's credit-card fee, and Amadeus answers.
  3. The backend cannot use the fee entry for the card's brand, so it answers the storefront with
     `502 SUPPLIER_ERROR`, "The supplier's card fee could not be read.".
  4. The traveller sees "The airline could not complete this request" and a "Try again" button. That button sends the
     same request again.
- **Nothing is charged.** The owner's payment record showed `requires_payment_method`, `amountAuthorized 0.00` and
  `cardFee null`. The quote fails before the amount is held.
- **What it blocks.** Card checkout stops at "Review total" with this 502. So no booking with payment has been made on
  the VM, and no after-sale flow (cancellation, refund, capture) can be tried there yet. The no-code workarounds in §9
  may help, depending on what the stored answer holds (Q4).

## 3. The cause (established, see `plan/options.md` §1)

1. **One place gives this message.** `AmadeusCardFeeCall.send`
   (`ota/backend/src/supply/adapters/amadeus/card-fee-call.ts` lines 78-84) answers `unavailable` with that error
   whenever `quotedCardFee` (`card-fee-request.ts` lines 41-65) returns `undefined`. A failed Amadeus call is
   classified elsewhere, so this message always means an answer was received.
2. **What `quotedCardFee` refuses.** It checks each entry that matches the brand and an offer before adding it, and
   returns `undefined` at the first one whose `amount` is not a plain decimal string or whose `currency` is not the
   checkout's currency (line 59). So even `"0.00"` in another currency is refused.
3. **This rule is the lead's, not the owner's.**
   - OBE-038 wrote it (`card-fees.ts` lines 12-13).
   - OBE-131 carried it into the Amadeus adapter as a Proposed (lead) item, which was accepted with the owner's go for
     wave 79 (`amadeus.adapter.ts` lines 214-216 and 219-222).
   - No line of `docs/mvp/decisions.md` covers a supplier card fee or currency conversion.
4. **The checkout currency is the search currency** (`card-fees.ts` lines 331 and 349). The owner's checkout was in USD.
5. **Amadeus cannot be asked for another currency through the documented API.** Flight Offers Price v1.15 takes only
   the body, `include` and `forceClass`. Its `CreditCardFee.currency` has no description (`docs/amadeus-api/`).
   Whether an Amadeus office or account setting changes the fee's currency is outside the repository.
6. **The repository has no exchange-rate source** in code, migrations or packages. OADR-0005 point 6 says: "No FX
   conversion in the MVP."
7. **On the Stripe path Amadeus never sees a card.** The order is paid on `ACCOUNT`
   (`create-order-request.ts` lines 22-23 and 38-43). The repository does not say whether an airline bills a card fee
   on such an order.
8. **Not settled.** Which field of the stored answer failed: its currency, a missing amount, or the amount's format.
   - Only the `supplier_requests` row on the VM shows it. The read-only SQL is in `plan/research/r2-amadeus.md` §7.1.
   - The currency is the likely cause, but that is an inference. The stub answers fees in EUR only, from a synthetic
     fixture, and no real Amadeus card-fee answer was ever recorded.

## 4. The options (full text in `plan/options.md` §3)

| | Idea | Money effect | Size |
|---|---|---|---|
| **A** | A zero fee counts as zero, whatever its currency | None | S, 2-3 h |
| **B** | Convert with an exchange rate | The OTA or Velexis carries the exchange risk. Against OADR-0005 point 6 and the plan. No rate source exists. | L, 20+ h |
| **C** | On a card payment, a fee given only in another currency counts as zero and a warning is logged | The traveller pays that much less. The OTA collects that much less. | M, ~6 h |
| **D** | A per-OTA setting not to pass the supplier's fee on | The OTA chooses to absorb it | M-L, 10-14 h |
| **E** | Ask Amadeus for the fee in the checkout currency | Not possible with the documented API | none |
| **F** | Keep refusing, with a clear, final message | None. Such checkouts stay blocked. | M, 5-7 h |
| **G** | No supplier card-fee quote on the card path at all | The traveller never pays the supplier fee | L, 10-12 h |
| **H** | C, but only in the OTA's test environment | Test money only. Live keeps refusing. | ~6-7 h alone, about 7.5 h on this brief |
| **W** | No code: sell in the fee's currency | None. It changes the selling currency. | operations |

**The lead's recommendation is A + C on the card path, with one warning log line.**

- A zero fee counts as zero everywhere.
- On a Stripe card payment, a fee given only in another currency adds no supplier fee and is logged as
  `payments.card_fee_other_currency`. The OTA's own `payment_card` fees still apply.
- An airline-card payment keeps refusing such a fee, so the airline never charges a fee the traveller did not see
  (OADR-0004).
- An unreadable fee keeps today's 502 on both paths.
- Nothing is converted.
- Size: M, about 7.5-8 agent-hours with the corrections (`plan/verify.md`, Sizes).
- The brief is `plan/brief-draft.md`.

## 5. Progress

| # | Step | State |
|---|---|---|
| 1 | Diagnose the owner's 502 (`support2/`, 2026-12-29, before the go to plan) | Done |
| 2 | Research: decisions, Amadeus facts, code and test sites, FX and the gap (`plan/research/r1`-`r4`) | Done |
| 3 | Options and the lead's recommendation (`plan/options.md`) | Done |
| 4 | Draft brief for the recommended option (`plan/brief-draft.md`), and an adversarial check of both (`plan/verify.md`) | Done. **The check found that the brief does not build as written.** Its 16 "corrections the brief needs" gather its 10 corrections and 9 of its 10 missing points. Missing point 10 is extra. Corrections 8-10 concern the owner questions: they shaped the questions asked on 2026-12-30 (§6), but they are not in `plan/options.md`. **None was applied to the files.** |
| 5 | The owner's answers to Q1-Q4 (§6) | Asked on 2026-12-30, **not answered**. The owner deferred the task instead. |
| 6 | Apply the corrections, missing point 10 and the answers (§8 step 4). Then the plan's check (about 2 h, `plan/brief-draft.md` Size): write a draft patch in a scratch worktree and prove the Verify block. | Not started |
| 7 | Planning records: a dated note in the affected plan blocks, modelled on commit `702eaa66` (FIX-W98-REQID-CARD). Then the checks, a commit and a push. | Not started |
| - | **Build** after the owner's go, then review, integrate, audit, records and guidebook | Not started (0%) |
| - | The owner's check on the VM after the deploy (the brief's Acceptance 17) | Not started |

## 6. The open owner questions (as asked on 2026-12-30, not answered)

**This section replaces `plan/options.md` §6,** which was written before `plan/verify.md`. In the version here:

- Q1 names G and D, and gives both precedents;
- Q2 cites ADR-0012;
- Q3's recommendation changed from Gap-1 (Amadeus only) to Gap-2 (all sources). The lead changed it after
  `plan/verify.md` corrections 9 and 10, because the gap also lets a traveller skip the OTA's own surcharge.

In each question the recommended choice comes first. Q5 was not asked. Its recommended default is `plan/options.md` §6
Q5 (a).

**Q1. The rule.** When Amadeus quotes the airline's card fee only in another currency than the checkout's, what
should checkout do? Nothing can be converted. Two records point in opposite directions:

- an OTA's own fixed fee in another currency is skipped (OADR-0005 point 6);
- a PKFare price in another wallet currency is refused with 424 (OADR-0020, its "What is in force" paragraph, line 7).

The choices:

- **(a) Zero it on card payments (recommended).** This is A + C, about 8 agent-hours.
- **(b) Only a zero fee counts.** This is A alone. The VM stays blocked if its fee is not zero. About 2-3 h.
- **(c) Zero it in test only.** This is H. It applies while the OTA is in its test environment (Stripe test keys),
  whatever `APP_ENV` says. About 6-7 h. The brief's "Waits for the owner" gives about 7.5 h for (c) built on this
  brief.
- **(d) Keep refusing, clearer.** This is F. About 5-7 h.

Two larger choices were named but not offered as buttons: G (about 10-12 h) and D (about 10-14 h, with a migration and
a console section).

**Q2. Who bears the fee.** If an airline ever bills its card fee for an order paid on the agency's account, who bears a
fee the traveller was not charged? No record decides this for Amadeus. ADR-0012 (line 74) says Velexis is the
contracting party and, for live ticketing, the accredited party on the shared account. The terms with Amadeus and with
each OTA are a follow-up before live sales. The choices:

- **(a) Decide later, with facts (recommended).** The lead drafts a question to Amadeus support for the owner to send:
  "Does a card fee apply to an order paid with `other.method` `ACCOUNT`?" Until then, every zeroed fee is logged and the
  supplier's answer is stored.
- **(b) The OTA bears it.**
- **(c) Velexis bears it for Velexis supply.** An OTA bears it for its own source.

**Q3. The gap.** See §7. The choices:

- **(a) A separate task after this one, for all sources, PKFare included (recommended).**
- **(b) A separate task, for Amadeus only.**
- **(c) In this same task.**
- **(d) Leave it as documented.**

**Q4. Check first.** Before the build, will the owner run the read-only SQL of `plan/research/r2-amadeus.md` §7.1 on the
VM? The owner would send three values, with no ids: the fee entry's currency, its amount as stored, and the offer's
currency.

- **(a) Yes, before the build (recommended).** If the amount's format turns out to be the cause, the brief gets a reader
  change instead.
- **(b) No.**

**Q5. The refusal that remains** (an unreadable fee, or an airline card with a fee in another currency). It still shows
"Try again", which repeats the same request. The recommended default is to leave it for a later small task (option F).
The other choice is to add a final, neutral message in this task. That would be about 4 more hours and about 8 more
Files, including the airline-card page, which is in PCI scope. This size was not counted: `plan/verify.md` marks it
UNSURE.

## 7. The related gap: checkout completes without a quoted card fee

It was found in the diagnosis of 2026-12-29 (`support2/verify.md`, missing point 4) and researched in
`plan/research/r4-fx-and-gap.md`.

- **The gap.** `checkPaymentState` (`ota/backend/src/bookings/booking-orchestrator.service.ts` lines 1287-1325) checks
  only the status and the amount. The rule "no fee quoted, refused" exists only for the airline card
  (`checkAirlinePayment`).
- **Who can use it.** createPayment returns the PaymentIntent's client secret to the browser. A traveller can confirm
  the payment from the browser console without "Review total". That skips both the supplier fee and the OTA's own card
  surcharge.
- **Decisions.** No decision requires a quoted fee on the Stripe path. The contract says "`card` is optional".
- **The proposal.** A separate fix task after this one (Q3). `plan/options.md` §4 sketches four variants:
  - Gap-2 covers every source and also enforces the OTA's own surcharge for PKFare (about 7-9 h);
  - Gap-1 covers only the sources that quote a supplier fee (about 6-8 h).

  Either is a contract change for API clients. The gap has no brief yet.

## 8. How to resume

1. **Read.** Start with this file. Then read `plan/verify.md` ("Corrections the brief needs"), `plan/brief-draft.md` and
   `plan/options.md`. The questions are §6 here, not `plan/options.md` §6.
2. **Re-base.** Every `file:line` is at `2cec5e1d`. From the repository root, run:

       git diff --stat 2cec5e1d HEAD -- $(cat docs/deferred-tasks/2026-12-30-card-fee-in-another-currency/plan/files24.txt) \
         ota/backend/src/supply/interface/index.ts ota/docs/adr/README.md
       git diff --stat 2cec5e1d HEAD -- ota/backend/src/bookings/booking-orchestrator.service.ts \
         ota/backend/src/supply/adapters/amadeus/create-order-request.ts ota/backend/src/supply/engine/supply-engine.ts \
         ota/frontend/src/pages/offer.js ota/docs/adr/0004-airline-card-data-handling.md \
         ota/docs/adr/0020-suppliers-paid-from-a-balance.md docs/mvp/adr/0012-amadeus-account-model.md docs/mvp/decisions.md

   The first command covers the brief's Files. The second covers the other files this record cites. Any output means a
   file changed, so re-check the cited lines in it. Also re-open any other file a report cites before you rely on it.
3. **Ask.** Ask the owner Q1-Q4, and Q5 too if the owner wants a say on it. Record the answers verbatim.
4. **Correct.**
   - Apply corrections 1-7 and 11-16 of `plan/verify.md` "Corrections the brief needs" to the brief.
   - Apply corrections 8-10 to `plan/options.md` §6, or point it to §6 here.
   - Apply missing point 10: name the warning `payments.card_fee_other_currency` for the operator in the OBE-131 note, or
     add a runbook sentence as one more File.
   - Apply the owner's answers.
   - The Files become 26, not the 24 of `files24.txt` (`plan/verify.md`, "Corrections the brief needs" 5).
5. **Prove.** This is the plan's check: a draft patch in a scratch worktree, the Verify block proven, and the counts and
   mutation lines fixed. Rebuild the Amadeus stub and `@velexis/testing` after every stub edit (`plan/verify.md`
   correction 4).
6. **Record.** Write the planning records note (model `702eaa66`), run the checks, commit and push.
7. **Build.** Wait for the owner's go. Only then build.

**Notes on the files here.**

- **The two `verify.md` files.**
  - `plan/verify.md` is the check of the plan. `support2/verify.md` is the checked diagnosis of the 502.
  - `plan/options.md`, `plan/brief-draft.md`, `plan/verify.md` and the research cite `support2/verify.md` as bare
    "verify.md" (for example "verify.md missing point 4"), or as "../support2/verify.md".
  - In this README, "verify.md" always appears as `plan/verify.md` or `support2/verify.md`.
- **Local helpers.** The brief's Steps and Verify block use the writing session's helpers
  (`/home/user/wt/tools/mkwt.sh`, `/home/user/wt/test-env.sh`, `/home/user/wt/ensure-services.sh`,
  `/home/user/wt/root-tests.lock`). They are not in the repository. A new session replaces them with its own worktree,
  Node 24 setup and services.
- **`<scratch>`** stands for that session's scratch folder.
- **The commit footer.** In `plan/brief-draft.md` Steps 10, the footer lines are those of the session that builds it.
- **Sources not kept.** Two sources are cited but were not copied:
  - "support1 `verify.md`", an earlier report on the 424 `SUPPLIER_NOT_CONFIGURED` (the office pool), not this task;
  - the `vchk/` scratch copies that `plan/verify.md` used to check prettier and the mutation lines.

## 9. Impact note

- **What is blocked now.** Card checkouts on Amadeus supply, whenever the fee entry's currency differs from the
  checkout's (or its amount cannot be read).
  - On the owner's VM no booking with payment has been made, so no after-sale flow has been tried there.
  - In live sales it would block the affected routes and markets the same way. How many is unknown, since no real
    answer was ever recorded.
- **Money safety while deferred.** It fails closed: nothing is charged, and no wrong amount is taken.
- **Ways around it while deferred, with no code** (`support2/c-workaround.md`, `support2/verify.md`):
  - Sell in the fee's currency. In the console, open Settings, Storefront, "Locales and markets", "Currencies". Set
    "Default currency" to the fee's currency, save, then search again: the currency is fixed at search.
  - Try another card brand (Mastercard, Amex).
  - Both depend on what the stored answer holds (Q4).
  - A real booking also needs a real test office, because Create Orders names its queue.
- **A risk that exists today, whatever this task does.** The gap in §7 lets a traveller skip the supplier fee and the
  OTA's own card surcharge.
- **Effort left.**
  - Planning: about 2 hours for the plan's check (`plan/brief-draft.md`, Size), plus applying the corrections and
    writing the planning records. Those two steps are not sized.
  - Build: about 7.5-8 agent-hours for the recommended option. A alone is about 2-3 hours.

## 10. Files in this folder

| File | What it is |
|---|---|
| `README.md` | This record |
| `plan/options.md` | The facts, the decisions quoted exactly, options A-H and W, the gap options, the recommendation and the owner questions. Its §6 is replaced by §6 here. |
| `plan/brief-draft.md` | The draft brief for A + C: Goal, Design, Files, Steps, Acceptance, Verify (with mutations), Records, Proposed defaults, Waits for the owner, Size. **Not yet corrected** (see `plan/verify.md`). |
| `plan/verify.md` | The adversarial check of the options and the brief, with the corrections the brief needs |
| `plan/files24.txt` | The brief's 24 Files (26 after `plan/verify.md`, "Corrections the brief needs" 5) |
| `plan/research/r1-decisions.md` | Which decisions and records bind the fix, quoted exactly |
| `plan/research/r2-amadeus.md` | What the Amadeus documents say about the fee and its currency, and the read-only SQL for the VM (§7.1) |
| `plan/research/r3-code.md` | Every code, test, PCI and reference site the fix touches |
| `plan/research/r4-fx-and-gap.md` | Exchange-rate sources (there are none), and the complete-without-fee gap |
| `support2/a-cardfee.md`, `b-booking.md`, `c-workaround.md`, `verify.md` | The diagnosis of the owner's 502, the booking and after-sale steps, the workarounds, and their check (2026-12-29) |

- **How the copied files were written.** They were all written read-only. No supplier or payment host was called, and
  no secret was read.
- **What was removed or replaced.** Ids, keys, the owner's domain and local paths are left out or replaced by
  placeholders. The placeholders include `<OTA key>`, `<requestId>`, `<domain>` and `<scratch>`, plus the host and id
  placeholders that each file's header lists.
- **Test cards.** The card numbers in `support2/` are Stripe's published test cards, which AGENTS.md allows.
