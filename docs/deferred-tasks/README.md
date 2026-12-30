# Deferred tasks

This folder holds work the owner stopped on purpose, to come back to later, and the findings left open with it. The
owner created it on 2026-12-30: "create a directory for deferred tasks. Put the current task in that directory, it
should include all of the task information and context in a directory along with today's date and title of the task. I
would revisit them in future and do them, stop doing it for now. Within the directory of deferred tasks create an
index of all deferred tasks along with their progress status (is it started, how far along is it done, is it done
completely etc.) and impact note."

A deferred task is not a plan task. Deferring one changes no plan Status, and its folder does not override the plans
or the decisions. `docs/mvp/decisions.md` and the ADRs still win (CLAUDE.md rule 1). A task taken up again re-checks
its facts against the current code first, because every `file:line` in its folder is from the day it was written.

## Index

| Deferred on | Task | Status | How far along | Impact note |
|---|---|---|---|---|
| 2026-12-30 | [Card fee in another currency blocks card checkout](2026-12-30-card-fee-in-another-currency/README.md) (proposed `FIX-W99-CARD-FEE-CURRENCY`) | **Started, planning only. Not done.** | Planning is about 60% done by step count (4 of 7 steps, which differ in size): the diagnosis, the research, the options, the draft brief and its adversarial check. Still open: the owner's answers to four questions, applying the check's corrections, the plan's proof run and the planning records. The build is at 0%, and no code changed. | A card checkout on Amadeus supply fails with `502 SUPPLIER_ERROR` at "Review total" when the airline's card fee is quoted in another currency than the checkout's. So no booking with payment has been made on the owner's test VM, and no after-sale flow has been tried there. No-code workarounds may help, depending on the stored answer. It fails closed: nothing is charged. Live, it would block the affected routes the same way. Effort left: about 2 hours of the plan's proof run, plus the corrections and the records (not sized), then about 7.5-8 agent-hours to build the recommended option. |
| 2026-12-30 | [Checkout completes without a quoted card fee](2026-12-30-card-fee-in-another-currency/README.md#7-the-related-gap-checkout-completes-without-a-quoted-card-fee) (found in the diagnosis of 2026-12-29 and researched while planning the task above; no ID yet) | **Not started.** | Found and sketched only: four variants in that folder's `plan/options.md` §4. There is no brief yet. The owner's choice (Q3 in that folder's §6) is open. | A traveller can confirm a Stripe card payment from the browser without "Review total", and so skip the supplier's card fee and the OTA's own card surcharge. The gap exists today, whatever the task above does. The fix is a contract change for API clients, about 6-9 agent-hours. |

## Status words

- **Not started.** Only the idea or the finding is recorded.
- **Started.** Some work is done. "How far along" says which steps are finished and which remain.
- **Done.** The work was finished later. The row stays, with the date and the commit that finished it.
- **Dropped.** The owner decided it will not be done. The row stays, with the owner's words.

## Adding a task

1. Make a folder named `YYYY-MM-DD-<short-title>` (the day it was deferred, and a title in lower case with hyphens).
2. Write a `README.md` in it with these parts:
   - the owner's words, verbatim and dated;
   - the problem and what is established;
   - the options and the recommendation, if any;
   - a progress table;
   - the open questions;
   - how to resume;
   - an impact note;
   - a list of the folder's files.
3. Copy the working files into the folder. Before you commit, remove secrets, ids, card data, personal details and the
   owner's domain, or replace them with placeholders.
4. Add a row to the index above. Update the row whenever the task's status changes.
