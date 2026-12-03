# PKFare fixtures

The answers of PKFare's sandbox that [`pnpm pkfare:record`](../README.md#record-a-fixture-from-pkfares-sandbox) recorded and scrubbed (task X-056). X-057 records the set, adds its manifest and the fixture scan, and X-058's fake server answers from it. A file here is written by the recorder only: never by hand, never edited after recording.

## Layout

```text
fixtures/
  <folder>/               the operation's fixture folder: shopping, precise-pricing, penalty, ancillary-pricing,
                          precise-booking, order-pricing, order-detail, cancel-order, ticketing, wallet-balance,
                          modify-order-status
    <scenario>.json       success, or the name given with --scenario (balance-not-enough, issued, …)
  manifest.json           the set: one entry per file, and one per entry the sandbox could not produce (X-057)
  README.md               this page
```

The folder of each operation is in `PKFARE_OPERATIONS` (`src/record.ts`) and the [package README](../README.md#operations-and-versions).

## File format

```json
{
  "fixture": {
    "operation": "shopping",
    "scenario": "success",
    "source": "recorded",
    "date": "2027-01-02",
    "scrubbed": true,
    "path": "/json/shoppingV10",
    "signature": "legacy",
    "description": "Recorded with Shopping (POST /json/shoppingV10) from api.pkfare.com and scrubbed by the allow-list of src/scrub.ts."
  },
  "status": 200,
  "durationMs": 812,
  "body": { "errorCode": "0", "errorMsg": "ok", "data": { … } }
}
```

| Field | Rule |
|---|---|
| `fixture.operation` | The folder name |
| `fixture.scenario` | The file name without `.json` |
| `fixture.source` | Always `recorded` |
| `fixture.date` | The day it was recorded, in UTC, `YYYY-MM-DD` |
| `fixture.scrubbed` | Always `true`: only the fields of the operation's allow-list keep their value |
| `fixture.path` | The path the request went to: the version recorded |
| `fixture.signature` | The signature mode of the run, `legacy` or `v2`: which mode the sandbox accepted (PKF-007) |
| `status` | The answer's HTTP status |
| `durationMs` | The response time in milliseconds, from sending to the end of the answer |
| `body` | The answer after scrubbing: a field off the allow-list holds `"scrubbed"`, `0` or `false`; an empty string and `null` stay |

No file holds a key, a sign, a secret, a signature, a partner id, a key id, a document number, a card number or a real traveller's name or contact: the recorder searches the file before it writes it, and the travellers it sent were synthetic (the lead's ruling G12).

`.prettierignore` lists this folder beside the Amadeus stub's fixtures, so that every file stays exactly as recorded. To change a fixture, record it again. If a test below finds an unscrubbed value, tell the lead, with the file and the JSON pointer the test prints; never scrub a file by hand.

## The set of 2026-12-02

The lead recorded the set on 2026-12-02 in PKFare's sandbox, with the owner's sandbox credentials, outside every agent's worktree (X-057's note of 2026-12-02). No task agent saw the credentials: X-057 received the scrubbed files and the recorder's output lines only. A person records the set again later.

Shopping answered B009 "Supplier is offline." to every call: 9 calls from 10:31 to 11:54 UTC, with the airlines AK, TG and UO, one-way and return, and one search with no airline filter (PKF-125). Every later step needs a Shopping answer, so the run produced two refusals only:

| File | Operation | State or case | Facts |
|---|---|---|---|
| `shopping/supplier-offline.json` | Shopping (`/json/shoppingV10`) | refused: B009, HTTP 200, no data | PKF-007, PKF-113, PKF-125 |
| `wallet-balance/wallet-not-activated.json` | WalletBalance (`/json/walletBalance`) | refused: B207, HTTP 200 | PKF-007, PKF-059 |

Both were signed with the legacy `sign` (their header `fixture.signature` is `legacy`), and the sandbox accepted it: PKF-007 is observed for the sandbox only, while the mode in production and Signature V2 stay assumed. Their `durationMs` are single refusals, not measurements (OBE-108 measures). Every other entry of the set is "missing" in the manifest, with its reason:

- Shopping and every step after it (the main request and the three other planned requests: TG BKK-SIN, UO HKG-BKK return and a family of three; PrecisePricing, Penalty, AncillaryPricing, PreciseBooking, OrderPricing, OrderDetail of an unpaid order, CancelOrder and its refusal B041, Ticketing of the unpaid order): Shopping answered B009.
- The money path (WalletBalance, Ticketing and its refusals B022 and B024, the states of a paid order, ModifyOrderStatus, the cancel of a paid order): PKFare answers B207 "wallet not activated" (PKF-059), and the owner deferred the wallet's activation and testing by about two weeks on 2026-12-02.
- The OrderDetail states that no recorder operation reaches (HOLD, UNDER_REVIEW, RSV_FAIL, CLOSED): a run records them only if it meets them by chance.
- Notifications: the recorder has no listener, and how a push URL is registered and tested is not known (PKF-083).
- A statement sample: no recorder operation produces one (PKF-101).

The version set is the recorder's default, the newest published set (PKF-123). Which set Velexis certifies on is ADR-0030 question 21 (46a), still open (PKF-124); another answer means recording again.

## The manifest

[`manifest.json`](manifest.json) lists the set (X-057, steps 3 and 4).

| Field | What |
|---|---|
| `description` | What the file is |
| `versionSet` | The API versions recorded |
| `fixtures[]` | One entry per file: `file` (below this folder), `operation`, `case` (the state or case), `date` (the fixture's own `fixture.date`), `entry` (the entry of the set it records, or `null` for a case outside the set, such as a refusal) and `facts` (the ids of the rows of the facts file that cite the file) |
| `missing[]` | One entry per entry of the set that has no fixture: `entry`, `operation` (`null` when there is no API operation), `case`, `reason` and `facts` (the rows the reason rests on) |

The entries of the set are those of X-057's step 3, as its note of 2026-12-02 amends it, with one entry per OrderDetail state of PKF-065, and the cases the lead planned for the run of 2026-12-02 (three more Shopping requests, Ticketing of the unpaid order and the refusal B041 of CancelOrder). Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change it: the manifest's fields, the names of its entries, and the scan's rules below. 2026-12-02: accepted with the owner's go for wave 80.

## The tests

`pnpm --filter @velexis/pkfare-stub test fixtures-scan manifest` runs both. They read the committed files only: no credentials, no network.

`test/fixtures-scan.test.ts` fails on an unscrubbed value in any fixture. A finding names the file, a JSON pointer and a rule, never the value:

| Rule | Finds |
|---|---|
| `off-allow-list` | A field of `body` off the operation's allow-list (`src/scrub.ts`) whose value is not its synthetic value (`syntheticValueOf`) |
| `file-shape` | A field or a header value the recorder never writes, or a folder that names no operation |
| `key-or-signature` | The shape of a key or a signature: 32 or 64 hex digits (the legacy `sign` is an MD5, PKF-004), 43 Base64 characters and `=` (an HMAC-SHA256 of Signature V2, or a 32-byte secret, PKF-005), `PK2-HMAC-SHA256` or an `X-PK-` header name. PKFare's own ids that the allow-lists keep (`solutionId`, `solutionKey`, `searchKey`, `shoppingKey`, `ancillaryKey`, `segmentKey`) are exempt: PKFare writes them as 32 hex digits |
| `document-number` | A document field (`cardNum`) that holds a value, or a passport number in free text, unless it is one of the recorder's synthetic numbers (`X` and eight digits) |
| `card-number` | A card number, by `holdsCardNumber` of `@velexis/logger` |
| `email` | An e-mail address outside example.com |

Each rule has a test that plants a made-up value in a copy of this folder, or in a fixture built in the test, and checks that the scan fails.

`test/manifest.test.ts` fails when a file here has no manifest entry, when no row of the facts file cites a fixture, when an entry's `facts` differ from the rows that cite its file, when an `observed` row names no fixture that exists, and when an entry of the set is neither a fixture nor missing with a reason. The facts file cites a fixture by its path in the repository (`tools/pkfare-stub/fixtures/<folder>/<file>.json`).

## Adding or replacing a fixture

1. Record it with `pnpm pkfare:record` ([the package README](../README.md#record-a-fixture-from-pkfares-sandbox)), with sandbox credentials only, never in CI.
2. Read the file before you commit it.
3. Add or change its entry in `manifest.json`, and remove the "missing" entry it replaces.
4. In the facts file, cite the file in each row it shows and set that row to `observed` (rule 2 of the facts file).
5. Run both tests and `pnpm format:check`.
