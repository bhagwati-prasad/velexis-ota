# Documented PKFare answers

PKFare answers **written by hand from PKFare's own pages** under [`docs/pkfare/`](../../../../docs/pkfare/README.md), for what PKFare's sandbox could not produce: the wallet (task X-076). They are **not recorded**. PKFare's sandbox answered WalletBalance with B207 "PKFARE wallet not activated" only (PKF-059), and no balance could be made too short for Ticketing's B022 (PKF-058, PKF-127). The owner's word of 2026-12-30: "The PKFare wallet doesn't work in sandbox environment. Implement the wallet apis and assume them to be correct for now. I'd recheck them after I move on to product." So these files are **assumed correct** until a recording replaces them, or until the owner's recheck before production.

The recorded set is [`../../fixtures/`](../../fixtures/README.md), written by the recorder only. Nothing here is ever written there, and its manifest keeps the entries "WalletBalance" and "refusal B022" as missing, with their reasons.

## The rule

The PKFare fake answers from the recorded fixtures only, and its own error names any gap, with one exception ([ADR-0015](../../../../docs/mvp/adr/0015-testing-strategy.md), its exception of 2026-12-30, by the owner's word of that day): for the wallet, WalletBalance with a balance and Ticketing's refusal B022 for a short balance, it answers the files of this folder, written from PKFare's own pages and marked as documentation, until a recording of the same manifest entry replaces each of them. 2027-01-01: by the owner's answer of that day, "Yes, same as the wallet (Recommended)" (its text, the lead's: "OBE-180 joins the waves; its answers are marked as documentation until a recording replaces them."), the exception also covers an AncillaryPricing answer with extras, which task OBE-180 adds to this folder, marked the same way. Nothing else is answered from a page.

## The files

| File | Stands for (missing entry of `fixtures/manifest.json`) | Written from | What |
|---|---|---|---|
| `wallet-balance/main-wallet.json` | "WalletBalance" | `WalletBalance.md:21-26, 66-135, 183-198` | The success answer: one `data.mainWallet` item, `VALID`, in USD with the balance 2500.75. The fake fills it with the wallet a test sets |
| `ticketing/balance-not-enough.json` | "refusal B022" | `Ticketing.md:64, 190-207` | The refusal `{ "errorCode": "B022", "errorMsg": "Ticketing failed" }`, HTTP 200, the envelope of the page's error schema |
| `manifest.json` | | | One entry per file: `file`, `operation`, `case`, `doc`, `standsFor`, `date`, `facts` |

The pages are those of `docs/pkfare/API Docs/API Reference/Air ticket booking APIs/`. They are reference material, read only, never edited (the facts file's rule 5).

## The format and its markings

A file has the recorded files' form (`fixture`, `status`, `body`; [`fixtures/README.md`](../../fixtures/README.md#file-format)) with these differences, so that nothing here passes for PKFare's recorded answer:

- the header's `source` is `"documentation"`, never `"recorded"`, so the recorded loader (`src/fixture-set.ts`) refuses it;
- the header's `doc` names the page and lines the file was written from, the same text as its manifest entry's `doc`;
- the `description` starts "Written by hand from PKFare's page" and says "not recorded" and "Assumed correct";
- there is no `signature` and no `durationMs`: nothing was signed or timed;
- the body holds only members that the page names, and only values that the page states (the codes and messages of its error tables, the status `VALID`) or the fake's own (USD, 2500.75): never a sample value of a page (the package README's rule). `buyerCode` is `"scrubbed"`, the value the recorder writes for a member off its allow-list, and each body is a fixed point of the recorder's scrub;
- the fake's request log names the outcome `documented` and the scenario of the file it answered.

`test/documented.test.ts` checks each point, and it fails while a recorded and a documented answer stand for the same manifest entry. It reads only this package's files: the review reads each cited page and line by hand.

## What the pages leave open

The pages' own defects, which these files do not copy:

1. WalletBalance's schema names the credentials `Authentication` (`WalletBalance.md:36`), its example `authentication` (`:62`).
2. The sub-buyers' descriptions of `creditBalance` and `cashBalance` are swapped (`:150-159`).
3. The sub-buyers' examples write `status: Valid` (`:230`, `:250`), outside the stated values "INVALID/VALID" (`:146`).
4. The error table writes the success message as "ok" (`:25`); the examples write another (`:209`, `:236`, `:256`). The files hold the table's "ok".
5. Example '3' has no `mainWallet` (`:252-265`), which the schema requires (`:186-187`), and example '4' has no `data` (`:266-270`), which it requires too (`:195-198`).
6. The page gives `mainWallet` as an array with no word on how many items there can be.

The assumptions the fake makes where the pages are silent (the lead's, from the research of 2026-12-30, r2 §4), each in the owner's recheck before production:

| # | The gap | The assumption |
|---|---|---|
| G4 | Which balance covers an order | `availableBalance` alone: the fake reads and debits it |
| G5 | Whether the balance includes credit | `availableBalance` already counts whatever PKFare lets Ticketing spend; the fake answers `withdrawableBalance` and `cashBalance` equal to it and the credit, temporary credit and deposit balances 0 |
| G16 | Which member of Ticketing's answer is the debit | `payAmount`, "actual payment amount" (`Ticketing.md:160-162`), which is `orderAmount` plus `transactionExpense` in the page's example |
| G20 | B022's message | A reader decides on `errorCode` alone: the file holds the page's "Ticketing failed", while the sandbox's one recorded Ticketing refusal wrote "Ticketing fail:…" (PKF-128) |
| G22 | The order after B022 | It stays TO_BE_PAID, nothing is debited and the balance is unchanged |
| G23 | Whether an equal balance pays | A `payAmount` above `availableBalance` is B022; equal is paid |

## Replace before production

Once the owner records a WalletBalance answer with a balance, or a B022, with `pnpm pkfare:record` ([the recorder](../../README.md#record-a-fixture-from-pkfares-sandbox); the human-tasks page's H-68 step 10), the recorded file and its manifest entry go into `fixtures/`, and the lead's records step deletes the documented file and its entry here in the same commit (or the next). Until then `test/documented.test.ts` fails, naming the file to delete; the fake already answers the recording, which always wins. The owner's recheck before production covers these files as a whole: PKF-017 and PKF-060 are "assumed; money path" and block going live (the facts file's rule 3), and PKF-061 and the questions Q17, Q24, Q25, Q51 and Q53 are in the recheck too.
