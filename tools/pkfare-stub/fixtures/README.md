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
| `wallet-balance/wallet-not-activated.json` | WalletBalance (`/json/walletBalance`) | refused: B207, HTTP 200 (recorded again on 2026-12-15, below) | PKF-007, PKF-059 |

Both were signed with the legacy `sign` (their header `fixture.signature` is `legacy`), and the sandbox accepted it: PKF-007 is observed for the sandbox only, while the mode in production and Signature V2 stay assumed. Their `durationMs` are single refusals, not measurements (OBE-108 measures). Every other entry of the set is "missing" in the manifest, with its reason:

- Shopping and every step after it (the main request and the three other planned requests: TG BKK-SIN, UO HKG-BKK return and a family of three; PrecisePricing, Penalty, AncillaryPricing, PreciseBooking, OrderPricing, OrderDetail of an unpaid order, CancelOrder and its refusal B041, Ticketing of the unpaid order): Shopping answered B009.
- The money path (WalletBalance, Ticketing and its refusals B022 and B024, the states of a paid order, ModifyOrderStatus, the cancel of a paid order): PKFare answers B207 "wallet not activated" (PKF-059), and the owner deferred the wallet's activation and testing by about two weeks on 2026-12-02.
- The OrderDetail states that no recorder operation reaches (HOLD, UNDER_REVIEW, RSV_FAIL, CLOSED): a run records them only if it meets them by chance.
- Notifications: the recorder has no listener, and how a push URL is registered and tested is not known (PKF-083).
- A statement sample: no recorder operation produces one (PKF-101).

The version set is the recorder's default, the newest published set (PKF-123). Which set Velexis certifies on is ADR-0030 question 21 (46a), still open (PKF-124); another answer means recording again.

## The set of 2026-12-15

On 2026-12-15 the owner wrote "PKFare is working, except the wallet functionality. I'll paste the sandbox credentials, use them and run PKFare record." and sent the sandbox credentials to the lead. The lead recorded the set again in PKFare's sandbox, outside every agent's worktree, from the lead's cloud container through the session's HTTPS proxy, and timed the operations in the same run (OBE-108; the timing calls wrote throwaway files, which are not here). X-057 copied the recorded files byte for byte (their sha256 sums match the lead's) and called no PKFare host. The set now holds 27 fixtures: the Shopping refusal of 2026-12-02 and the 26 files below.

The run made 85 calls from 07:22:39 to 07:30:44 UTC, 32 of them to record the set. Every file was signed with the legacy `sign` (`fixture.signature` is `legacy`), and the sandbox accepted it (PKF-007). The paths are the recorder's defaults, the newest set (PKF-123), but for OrderDetail: the default of that day, `/json/orderDetail/V14`, answered HTTP 404 without PKFare's `errorCode`, and `/json/orderDetail/v14`, as the page's version table writes it, answered; so every OrderDetail file was recorded with `--path /json/orderDetail/v14` (PKF-119). The 404 answer was not kept. The owner's answer of 2026-12-15, "Fix it now", made `/json/orderDetail/v14` the recorder's default (`src/record.ts`).

Shopping answered every call: the B009 of 2026-12-02 was gone (PKF-125). The flow then ran on three orders of 1 adult each, with the recorder's synthetic travellers, on solution 1 of `shopping/success.json` (AK892, KUL to DMK on 2027-02-16):

- **Order A** was priced, booked, checked with OrderPricing and read (TO_BE_PAID), paid by Ticketing (ISS_PRC), paid a second time (refused: B001, PKF-128), moved to ISSED by ModifyOrderStatus (PKF-104) and read again.
- **Order B** was booked, cancelled (CNCL) and cancelled a second time (refused: B041, PKF-045).
- **Order C** was priced again, booked, paid by Ticketing with no OrderPricing call before it, then cancelled (refused: B042, PKF-129) and read: it stays ISS_PRC.

Solution 0 (AK880, booking code K) was priced, but AncillaryPricing answered B069 for it (PKF-126) and PreciseBooking answered B011 to both calls (PKF-130). WalletBalance answered B207 to both reads (PKF-059), while Ticketing paid orders A and C (PKF-127). `wallet-balance/wallet-not-activated.json` was recorded again and replaces the file of 2026-12-02.

| File | Operation | State or case | Facts |
|---|---|---|---|
| `shopping/success.json` | Shopping (`/json/shoppingV10`) | success: AK KUL-BKK 2027-02-16, 1 adult (8 solutions, all AK KUL-DMK) | PKF-007, PKF-113, PKF-125 |
| `shopping/tg-bkk-sin.json` | Shopping | success: TG BKK-SIN 2027-02-23, 1 adult (8 solutions) | PKF-007, PKF-113, PKF-125 |
| `shopping/uo-hkg-bkk-return.json` | Shopping | success: return, UO HKG-BKK 2027-03-02 and BKK-HKG 2027-03-09, 1 adult (35 solutions) | PKF-007, PKF-113, PKF-125 |
| `shopping/family-ak-kul-sin.json` | Shopping | success: AK KUL-SIN 2027-02-16, 1 adult, 1 child and 1 infant (2 solutions) | PKF-007, PKF-113, PKF-125 |
| `precise-pricing/success.json` | PrecisePricing (`/json/precisePricing_V12`) | success: solution 1 (AK892), for order A | PKF-007, PKF-087, PKF-114, PKF-131, PKF-132 |
| `precise-pricing/order-c.json` | PrecisePricing | success: the same offer again, for order C | PKF-007, PKF-087, PKF-114, PKF-131, PKF-132 |
| `penalty/success.json` | Penalty (`/json/penaltyV4`) | success: solution 1 (AK892) | PKF-007, PKF-115 |
| `ancillary-pricing/ancillary-offline.json` | AncillaryPricing (`/json/ancillaryPricingV7`) | refused: B069, HTTP 200 (solution 0, AK880) | PKF-007, PKF-116, PKF-126 |
| `precise-booking/fare-unavailable.json` | PreciseBooking (`/json/preciseBooking_V8`) | refused: B011, HTTP 200 (solution 0, AK880) | PKF-007, PKF-117, PKF-130 |
| `precise-booking/success.json` | PreciseBooking | success: order A, unpaid | PKF-007, PKF-030, PKF-056, PKF-117, PKF-131, PKF-132 |
| `precise-booking/order-to-cancel.json` | PreciseBooking | success: order B, unpaid | PKF-007, PKF-030, PKF-117, PKF-131, PKF-132 |
| `precise-booking/order-paid-cancel.json` | PreciseBooking | success: order C, unpaid | PKF-007, PKF-030, PKF-056, PKF-117, PKF-131, PKF-132 |
| `order-pricing/success.json` | OrderPricing (`/json/orderPricingV6`) | success: order A, unpaid | PKF-007, PKF-118, PKF-131 |
| `order-detail/to-be-paid.json` | OrderDetail (`/json/orderDetail/v14`) | order A: TO_BE_PAID | PKF-007, PKF-065, PKF-069, PKF-071, PKF-086, PKF-119, PKF-131 |
| `order-detail/after-ticketing.json` | OrderDetail | order A after Ticketing: ISS_PRC | PKF-007, PKF-055, PKF-065, PKF-069, PKF-071, PKF-086, PKF-104, PKF-119, PKF-127 |
| `order-detail/issued.json` | OrderDetail | order A after ModifyOrderStatus: ISSED | PKF-007, PKF-055, PKF-065, PKF-069, PKF-071, PKF-086, PKF-104, PKF-119 |
| `order-detail/cancelled.json` | OrderDetail | order B after CancelOrder: CNCL | PKF-007, PKF-045, PKF-065, PKF-069, PKF-071, PKF-086, PKF-119 |
| `order-detail/after-paid-cancel.json` | OrderDetail | order C after the refused cancel: ISS_PRC | PKF-007, PKF-055, PKF-065, PKF-069, PKF-071, PKF-086, PKF-119, PKF-127, PKF-129 |
| `ticketing/unpaid-order.json` | Ticketing (`/json/ticketing`) | success: order A paid | PKF-007, PKF-055, PKF-056, PKF-057, PKF-122, PKF-127 |
| `ticketing/already-paid.json` | Ticketing | refused: B001, HTTP 200 (order A, paid a second time) | PKF-007, PKF-122, PKF-128 |
| `ticketing/order-paid-cancel.json` | Ticketing | success: order C paid, with no OrderPricing call before it | PKF-007, PKF-055, PKF-056, PKF-057, PKF-122, PKF-127 |
| `cancel-order/success.json` | CancelOrder (`/json/cancel`) | success: order B, unpaid | PKF-007, PKF-045, PKF-121 |
| `cancel-order/already-cancelled.json` | CancelOrder | refused: B041, HTTP 200 (order B, cancelled a second time) | PKF-007, PKF-045, PKF-121 |
| `cancel-order/paid-order.json` | CancelOrder | refused: B042, HTTP 200 (order C, paid) | PKF-007, PKF-121, PKF-129 |
| `modify-order-status/success.json` | ModifyOrderStatus (`/json/buyer/fake/modifyOrder`) | success: order A, ISS_PRC to ISSED (the sandbox only) | PKF-007, PKF-104 |
| `wallet-balance/wallet-not-activated.json` | WalletBalance (`/json/walletBalance`) | refused: B207, HTTP 200 (the second of two reads) | PKF-007, PKF-059, PKF-127 |

Their `durationMs` are single times, not measurements (OBE-108 measures). Every other entry of the set is "missing" in the manifest, with its reason:

- AncillaryPricing with extras: it answered B069 "AncillaryPricing is offline-1", which PKFare's page explains as "The AncillaryPricing API is offline, please contact PKFARE to enable it." (PKF-126).
- WalletBalance with a balance, and the refusal B022: WalletBalance answered B207 (PKF-059), and Ticketing paid every order it was asked to pay (PKF-127).
- The refusal B024: the case was reached, but PKFare answered B001 (PKF-128).
- The OrderDetail states CNCL_TO_BE_REIM and CNCL_REIMED (no recorder operation makes an issue fail), VOID (the recorder has no void operation), and HOLD, UNDER_REVIEW, RSV_FAIL and CLOSED (only a run that meets them by chance records them).
- Notifications (PKF-083) and a statement sample (PKF-101), as on 2026-12-02.

The version set is the recorder's default, with the OrderDetail path that is its default since the owner's answer above; which set Velexis certifies on is ADR-0030 question 21 (46a), still open (PKF-124). Proposed (lead), made after the owner's message of 2026-12-15 and named in the lead's report, where the owner may change it: which file records which entry of the set (order A's Ticketing records "Ticketing of the unpaid order", whose case expected B207, and order C's records "Ticketing"; order C's refused cancel records "CancelOrder of a paid order"; "refusal B024" stays missing because PKFare answered B001), the texts of the cases and reasons, and the citations in the facts file (every fixture in PKF-007; each operation's fixtures in its row of section 12).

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
| `key-or-signature` | The shape of a key or a signature: 32 or 64 hex digits (the legacy `sign` is an MD5, PKF-004), 43 Base64 characters and `=` (an HMAC-SHA256 of Signature V2, or a 32-byte secret, PKF-005), `PK2-HMAC-SHA256` or an `X-PK-` header name. PKFare's own ids that the allow-lists keep (`solutionId`, `solutionKey`, `searchKey`, `shoppingKey`, `ancillaryKey`, `segmentKey`) are exempt: PKFare writes them as 32 hex digits. Since 2026-12-15 (the owner's answer "Exempt, cross-checked"), so are the flight and segment ids: the value of a `flightId` or `segmentId` field (each defines an id), and an item of the id lists `segmengtIds` and `segmentIds` or of a `journeys` map's `journey_<n>` array only when it equals a `flightId` or `segmentId` defined in the same fixture's `body`; any other value of that shape in a list is a finding |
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
