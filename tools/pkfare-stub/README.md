# `@velexis/pkfare-stub`: PKFare's sandbox recorder

The PKFare tools of the [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) (§4.15, plan key G1-02). Today the package holds one tool, the recorder `pnpm pkfare:record` (task X-056). It records one answer of PKFare's sandbox, scrubs it by allow-list and writes it as a fixture. X-057 records the fixture set with it, and X-058 adds the fake server that answers from those fixtures. The package is a development tool: no app imports it, and it never runs on the VM or in CI.

Every PKFare fact it relies on is a row of the facts file, [`ota/docs/suppliers/pkfare-facts.md`](../../ota/docs/suppliers/pkfare-facts.md) (OBE-107), cited below by its id (`PKF-001`, …). The facts file cites PKFare's own pages in [`docs/pkfare/`](../../docs/pkfare/README.md); this package copies no sample value from them (the facts file's rule 5).

## Record a fixture from PKFare's sandbox

A person runs it on their own machine, with **sandbox credentials only**: the plan's row names them as a human step (plan §8), and only the real runs of X-057 and OBE-108 need them. It refuses to start when `CI` is set (to any non-empty value: an empty value counts as unset, as for every variable read through `@velexis/config`) and when `APP_ENV` or `NODE_ENV` is `production`.

```bash
# The variables below, in the git-ignored .env.local (root or tools/pkfare-stub) or exported by your shell;
# never typed on a command line, never in a committed file.
pnpm pkfare:record Shopping --request ~/pkfare/shopping.json
pnpm pkfare:record PreciseBooking --request ~/pkfare/booking.json --set 2
pnpm pkfare:record Ticketing --request ~/pkfare/ticketing.json --scenario balance-not-enough
pnpm pkfare:record WalletBalance
```

| Variable | Needed for | What |
|---|---|---|
| `PKFARE_RECORD_SIGNATURE` | both modes | `legacy` or `v2`. **No default**: PKFare sets the mode per Partner ID (PKF-006), and which mode Velexis's Partner ID has is not known (PKF-007, assumed) |
| `PKFARE_RECORD_PARTNER_ID` | both modes | Your sandbox Partner ID |
| `PKFARE_RECORD_BASE_URL` | both modes | `https://api.pkfare.com`, PKFare's sandbox host (PKF-001), and nothing else: no path, user, password, query or fragment |
| `PKFARE_RECORD_KEY` | `legacy` | Your sandbox partner key |
| `PKFARE_RECORD_KEY_ID` | `v2` | Your Signature V2 key id |
| `PKFARE_RECORD_SECRET` | `v2` | Your Signature V2 secret, the Base64 text that comes with the key by PKFare's one-time link (PKF-010); the HMAC key is its decoded bytes (PKF-005) |

The names follow the Amadeus recorder's `AMADEUS_RECORD_*`; the OTA backend's `PKFARE_BASE_URL_*` (OBE-159) are another thing. A missing or empty value stops the command, naming every missing variable and never a value. The partner id, the key and the key id must be printable ASCII without spaces, and the secret must be Base64.

**The host check stops a wrong host, not production credentials.** PKFare gives the production address only after testing (PKF-002) and its value is unknown (PKF-003), so the recorder cannot tell sandbox credentials from production ones: record with sandbox credentials only.

**Arguments.**

| Argument | What |
|---|---|
| `<operation>` | One of the [table below](#operations-and-versions), by its name (`OrderDetail`) or its fixture folder (`order-detail`) |
| `--request`, `-r` `<file.json>` | The request body without its `authentication` object, as a JSON file **outside the repository**, relative to the directory you started `pnpm` in. Required except for WalletBalance, whose body holds the credentials only |
| `--scenario`, `-s` `<name>` | The fixture's name, default `success`; lower-case words joined by hyphens (`balance-not-enough`, `issued`) |
| `--path`, `-p` `<path>` | Another version's path for this run, `/json/` and plain segments (`/json/shoppingV4`); the fixture's header records it |
| `--set` `<n>` | The synthetic travellers to send, 1 to 9 (default 1). PKFare refuses a second booking of the same traveller on the same flight (B029, PKF-034): cancel the first order, or book again with another set |

```json
{ "search": { "adults": 1, "children": 0, "infants": 0, "searchAirLegs": [{ "origin": "KUL", "destination": "BKK", "departureDate": "2027-03-01", "cabinClass": "" }] } }
```

```json
{ "booking": { "passengers": [{ "passengerIndex": 1, "psgType": "ADT", "sex": "F", "nationality": "MY", "cardType": "P", "cardNum": "any", "cardExpiredDate": "any", "firstName": "any", "lastName": "any", "birthday": "any" }], "solution": { "solutionId": "…", "adtFare": 0, "adtTax": 0 }, "contact": {} } }
```

**What it does, in order.** Anything that fails stops it with exit code 1 (2 for a command line it cannot use) and writes nothing.

1. Refuses when `CI` is set or in production; checks the arguments, the variables and the host.
2. Reads the request file. It refuses a file inside the repository, a file with an `authentication` object (the credentials come from the environment only), and a file with personal data it does not overwrite: a frequent flyer number, a known traveller number, a redress number, a name or a contact anywhere but where step 3 writes.
3. Overwrites each traveller of `booking.passengers` with its own synthetic set: the names, the birthday (fit for the traveller type: a child is 7, an infant 10 months), and, when the traveller has one, the document number and its expiry (six years ahead). The names of `booking.ancillary[].ancillaryPassenger` follow their traveller, and the contact of PreciseBooking and of Ticketing becomes `bookings@example.com` and `+44 7700 900123`, in Ofcom's drama range. Everything else of the request stays as you wrote it.
4. Signs the request in the mode `PKFARE_RECORD_SIGNATURE` names (below), serialises the body once and sends those bytes (PKF-009) to the sandbox host: one POST, no retry, no redirect, within 60 s.
5. Refuses an authentication refusal whatever the scenario: S201 to S207 and S001 for Signature V2 (PKF-012), B003 for a legacy `sign` in Signature mode (PKF-006, PKF-008). It reports the code and the HTTP status. Under the default scenario `success` it refuses any answer but HTTP 200 with `errorCode` `"0"`: record a refusal such as B022 under a name of its own.
6. Scrubs the answer by the operation's allow-list ([below](#scrubbing-by-allow-list)) and builds the fixture: its header, the HTTP status, the response time in milliseconds and the scrubbed answer ([`fixtures/README.md`](fixtures/README.md)).
7. Searches the whole file for the key, the legacy `sign`, the Signature V2 secret, the `X-PK-Signature` sent, the partner id, the key id, every document number it sent, and a card number (`holdsCardNumber` of `@velexis/logger`, the repository's one card detector). It compares in any letter case and also finds a value JSON-escaped or percent-encoded. A hit stops it, naming what it found and where (a JSON pointer; a key is named by its position), never the value: a field of the allow-list echoes it, so tell the lead rather than editing the answer by hand.
8. Writes `fixtures/<folder>/<scenario>.json`, replacing an existing file, and prints the status, PKFare's error code, the duration, the counts of kept and scrubbed values and the file.

It prints the operation, the path, the host, the mode, the traveller set, the status, PKFare's error code, durations, counts and file names. It never prints a credential, a signature, a header, a request or answer body, a value the search found, or an argument it did not understand. Exit codes: `0` written, `1` refused or failed, `2` usage.

After recording, read the file before you commit it. X-057 lists each fixture in its manifest and scans the set.

### The two signature modes

| Mode | What the recorder sends | Facts |
|---|---|---|
| `legacy` | `authentication: { partnerId, sign }` first in the body; `sign` is the lower-case hex MD5 of the partner id followed by the partner key | PKF-004 |
| `v2` | No `authentication` object (it is optional with Signature V2) and six headers: `X-PK-Auth-Version: 2`, `X-PK-Partner-Id`, `X-PK-Key-Id`, `X-PK-Timestamp` (Unix seconds), `X-PK-Request-Id` (a new random UUID) and `X-PK-Signature` | PKF-005, PKF-008 |

`X-PK-Signature` is the Base64 HMAC-SHA256, keyed with the decoded secret, of eight lines joined by a line feed with none after the last: `PK2-HMAC-SHA256`, the path, the query (always empty: the recorder sends none), the partner id, the key id, the timestamp, the request id, and the lower-case hex SHA-256 of the exact body bytes sent. The recorder sends one request, so one timestamp, request id and signature (PKF-005). The secret and the signature are never printed or written (PKF-009).

### Operations and versions

One table of operation and path, `PKFARE_OPERATIONS` in `src/record.ts`. Its default is the newest published set, because PKFare's UAT guide asks for the latest version unless PKFare confirms an exception (PKF-123). The default answers nothing: which set Velexis certifies on is ADR-0030 question 21 (46a) and PKF-124 (assumed; money path). `--path` overrides the table for one run, so X-057's real runs can use the set that the answer names; that answer changes only the table.

| Operation | Default path | Fixture folder | Fact |
|---|---|---|---|
| Shopping | `/json/shoppingV10` | `shopping` | PKF-113 |
| PrecisePricing | `/json/precisePricing_V12` | `precise-pricing` | PKF-114 |
| Penalty | `/json/penaltyV4` | `penalty` | PKF-115 |
| AncillaryPricing | `/json/ancillaryPricingV7` | `ancillary-pricing` | PKF-116 |
| PreciseBooking | `/json/preciseBooking_V8` | `precise-booking` | PKF-117 |
| OrderPricing | `/json/orderPricingV6` | `order-pricing` | PKF-118 |
| OrderDetail | `/json/orderDetail/v14` (its version table and the release note write `v14`, the page `V14`, which answered HTTP 404 in the sandbox on 2026-12-15; the owner's answer of 2026-12-15, "Fix it now") | `order-detail` | PKF-119 |
| CancelOrder | `/json/cancel` | `cancel-order` | PKF-121 |
| Ticketing | `/json/ticketing` | `ticketing` | PKF-122 |
| WalletBalance | `/json/walletBalance` | `wallet-balance` | PKF-059 |
| ModifyOrderStatus | `/json/buyer/fake/modifyOrder` | `modify-order-status` | PKF-104 |

**ModifyOrderStatus** works in the sandbox only: it moves a flight order that is "Paid, to be issued" to ISSED (PKF-104), so OrderDetail can be recorded in that state. The host check keeps it on the sandbox host.

**A push cannot be recorded.** TicketIssuanceNotify is PKFare's POST to a URL of ours (PKF-075), and how a push is registered and tested is not known (PKF-083). The recorder has no listener: X-057 marks "notifications" missing with that reason.

**The sandbox.** Sandbox content is limited, and PKFare recommends the airlines AK, UO and TG for tests (PKF-103). PreciseBooking refuses obviously fake names such as TEST, and names with characters other than English letters and spaces, with P008 (PKF-105): the synthetic names are plain names of English letters (`ALEX HARRISON`, …), and never the Amadeus scrubber's synthetic family names (`TESTER`, `SAMPLE`, `DUMMY`, …).

## Scrubbing by allow-list

`src/scrub.ts` holds one allow-list per operation, `ALLOW_LISTS`, written from the answers of the default versions. A field on the list keeps its recorded value. Every other field gets a fixed synthetic value of its type: a non-empty string becomes `"scrubbed"`, a number `0`, a boolean `false`; an empty string and `null` stay, because they hold nothing. Keys and array lengths stay, so a fixture still shows the answer's shape.

The lists keep what the tests and the fake need: airports, carriers, flight numbers, booking codes, fare bases, dates and times of travel, prices and currencies, the ids of offers, flights, segments and PKFare orders, order statuses, rules and error codes. Names, contacts, document numbers, dates of birth, card data and the signature are on no list (the lead's ruling G12), and neither are the record locators (`pnr`, `airPnr`), the ticket numbers, the payment serial numbers, the buyer codes, the nationalities, the sexes and the check-in mailbox. A field the lists miss, for example a field of another version, gets its synthetic value, so a stale list scrubs more, never less.

An entry names one leaf by its path from the answer's root: keys joined by dots, `[]` after a key whose value is an array, and `*` for any key of a map (`data.solutions[].journeys.*[]`, whose keys are `journey_0`, `journey_1`, …). `isAllowed(operation, path)` and `syntheticValueOf(value)` are exported for X-057's fixture scan.

## Files

| File | What |
|---|---|
| `src/cli.ts` | The process: loads the development env files, runs `record` |
| `src/record.ts` | The command line, the variables, the operations table, the signatures, the synthetic travellers, the search and the writing |
| `src/scrub.ts` | The allow-lists and the scrubber |
| `test/record.test.ts` | The recorder against a server of the test on `127.0.0.1`, with made-up ids, keys and secrets |
| `test/scrub.test.ts` | The scrubber and the lists |
| `test/fixtures-scan.test.ts` | The scan of the committed fixtures for unscrubbed values (X-057; 2026-12-02, wave-79 records). 2026-12-15: since the owner's answer "Exempt, cross-checked" the rule `key-or-signature` leaves PKFare's flight and segment ids alone, an item of an id list only when it equals an id defined in the same answer ([`fixtures/README.md`](fixtures/README.md)) |
| `test/manifest.test.ts` | The manifest against the fixture files and the facts rows that cite them (X-057; 2026-12-02, wave-79 records) |
| `fixtures/` | The recorded files ([`fixtures/README.md`](fixtures/README.md)); X-057 commits the set. 2026-12-02 (wave-79 records): the set of 2026-12-02 is committed (X-057, the lead's sandbox run): two refusal fixtures, `shopping/supplier-offline.json` (`B009`) and `wallet-balance/wallet-not-activated.json` (`B207`), with `manifest.json`, which marks every other entry "missing" with its reason, and `README.md`; a person records the set again once PKFare's Shopping answers and the wallet is active. 2026-12-15: the set of 2026-12-15 is committed (X-057, the lead's second sandbox run, after the owner's message of that day): 27 fixtures, among them Shopping, PrecisePricing, Penalty, PreciseBooking, OrderPricing, Ticketing, OrderDetail in TO_BE_PAID, ISS_PRC, ISSED and CNCL, CancelOrder and ModifyOrderStatus, and the refusals B069 of AncillaryPricing and B207 of WalletBalance; `manifest.json` names 13 entries still missing, each with its reason (the wallet's, an AncillaryPricing answer, B024, the OrderDetail states not reached, notifications and the statement sample). The OrderDetail files were recorded at `/json/orderDetail/v14`, because the default of that day, `/json/orderDetail/V14`, answered HTTP 404; since the owner's answer of 2026-12-15 ("Fix it now") `v14` is the default ([below](#operations-and-versions)) |

## Commands

| Command | What |
|---|---|
| `pnpm pkfare:record <operation> …` | Record a fixture (root script; = `pnpm --filter @velexis/pkfare-stub run record …`) |
| `pnpm --filter @velexis/pkfare-stub build` | Build to `dist/` |
| `pnpm --filter @velexis/pkfare-stub test` | The tests: no credentials, no network beyond the loopback |
| `pnpm --filter @velexis/pkfare-stub typecheck` / `lint` | Type check and lint |
