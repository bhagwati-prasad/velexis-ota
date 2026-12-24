# `@velexis/pkfare-stub`: the PKFare fake and PKFare's sandbox recorder

The PKFare tools of the [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) (§4.15, plan keys G1-02 and G1-05). The package holds two tools:

- **the fake** (task X-058): a server on `127.0.0.1` that answers PKFare's Shopping, PrecisePricing, Penalty and AncillaryPricing from the recorded fixtures, for tests and for the end-to-end stack ([below](#the-fake-server)), and, since task X-064, PKFare's five order operations from an order store in memory ([the order side](#the-order-side));
- **the recorder** `pnpm pkfare:record` (task X-056): it records one answer of PKFare's sandbox, scrubs it by allow-list and writes it as a fixture. X-057 recorded the fixture set with it ([`fixtures/README.md`](fixtures/README.md)).

The package is a development tool and a devDependency only ([ADR-0022](../../docs/mvp/adr/0022-shared-test-support-package.md) item 2, checked by [`check-package-json.mjs`](../ci/README.md)): no app imports it, and it never runs on the VM. The fake runs in tests and in CI's end-to-end stack; the recorder never runs in CI.

Every PKFare fact it relies on is a row of the facts file, [`ota/docs/suppliers/pkfare-facts.md`](../../ota/docs/suppliers/pkfare-facts.md) (OBE-107), cited below by its id (`PKF-001`, …). The facts file cites PKFare's own pages in [`docs/pkfare/`](../../docs/pkfare/README.md); this package copies no sample value from them (the facts file's rule 5).

## The fake server

`src/fake.ts` (task X-058; [ADR-0015](../../docs/mvp/adr/0015-testing-strategy.md)) is a plain Node HTTP server bound to `127.0.0.1` only. It answers from the files of the fixture set and **never invents a PKFare answer**: what no recorded file holds and no test scripted gets the fake's own error, which carries no PKFare `errorCode`.

```bash
pnpm stub:pkfare                        # the fake on 127.0.0.1:4950 (= pnpm --filter @velexis/pkfare-stub run start)
PKFARE_STUB_PORT=4951 pnpm stub:pkfare  # another port; change PKFARE_BASE_URL_TEST and _LIVE with it
```

The port comes from `PKFARE_STUB_PORT` (default `4950`, the port of `PKFARE_BASE_URL_TEST` and `_LIVE` in the `.env.example` files, where OBE-159's client looks for PKFare); the Amadeus stub's `STUB_PORT` stays that stub's. It refuses to start when `APP_ENV` or `NODE_ENV` is `production`. It prints one line when it listens and one per request (method, path, status, operation, outcome, PKFare's or the fake's code, duration), never a header, a body, a partner id or a sign. With `E2E_WITH_OTA=1` the end-to-end stack starts it from its build ([`tools/e2e/README.md`](../e2e/README.md#the-stack)).

A test starts it in-process on a free port:

```ts
import { createPkfareFake, FAKE_PARTNER_ID, FAKE_PARTNER_KEY, ManualClock } from "@velexis/pkfare-stub";

const clock = new ManualClock(new Date("2027-02-01T08:00:00Z"));
const fake = await createPkfareFake({ port: 0, clock });   // fake.url = http://127.0.0.1:<port>
// The client under test: PKFARE_BASE_URL_TEST = fake.url, its account's partner id and key = the two constants.
fake.script("PrecisePricing", { kind: "refusal", code: "B020" }, { times: 1 });
fake.script("Shopping", { kind: "slow", delayMs: 5_000 });  // held until clock.advance(5_000)
await fake.close();
```

**What it answers.** The fixture loader (`src/fixture-set.ts`) reads [`fixtures/manifest.json`](fixtures/manifest.json) (X-057) and every file it lists, and serves each file at the path the file recorded (`fixture.path`). It holds no path or version table of its own (it never reads the recorder's paths below) and maps no other version's path onto the recorded ones: the paths are the recorded set's, the recorder's defaults of the run of 2026-12-15 (PKF-113 to PKF-116, PKF-123). Which set Velexis certifies on is ADR-0030 question 21 (46a), open (PKF-124, assumed); another answer means recording the set again (the manifest's `versionSet`), and the fake then serves the new paths. 2026-12-16: the owner answered (46a) with the go for wave 87: the build uses this recorded set, so nothing is recorded again for it; the manifest's `versionSet`, which still calls it open, predates the answer, and the next recording rewrites it.

| Operation | Recorded path | Default answer (no script) | Other recorded files a test may pick by scenario |
|---|---|---|---|
| Shopping | `/json/shoppingV10` | `shopping/success.json` (the manifest entry "Shopping") | `tg-bkk-sin`, `uo-hkg-bkk-return`, `family-ak-kul-sin`, and the refusal `supplier-offline` (B009, PKF-125) |
| PrecisePricing | `/json/precisePricing_V12` | `precise-pricing/success.json` | `order-c` |
| Penalty | `/json/penaltyV4` | `penalty/success.json` | none |
| AncillaryPricing | `/json/ancillaryPricingV7` | `ancillary-pricing/ancillary-offline.json`: the recorded refusal B069 "AncillaryPricing is offline-1", HTTP 200 (PKF-126) | none |

By default an operation answers the file of its manifest entry of the same name; an operation without such an entry answers its only file; an operation with neither gets the fake's `no-fixture` error, which names it. Each answer has the recorded HTTP status and body, as JSON; the fake does not replay the recorded `durationMs` (a slow answer is a test's script).

**What it builds without (R1).** PKFare's sandbox refused every AncillaryPricing call with B069 on 2026-12-15 (PKF-126), and the manifest lists the entry "AncillaryPricing" (a success, or the answer when it offers no extras) as missing. So the fake answers AncillaryPricing only with that refusal, no test of the fake prices a bag or a seat, and a task that reads an AncillaryPricing answer with extras (OBE-180's readers) waits for a later recording, after PKFare enables the API. This is the lead's reading R1 of X-058, kept by the owner's go for wave 86, which the owner may still change. 2026-12-16: accepted with the owner's go for wave 87.

**Any other path.** A path that no file of the set recorded (another version's, such as the workflow image's `/json/shoppingV4`, or `/health/ready`) answers `404` `unknown-path`, naming the path and the paths served. The recorded paths of PreciseBooking, OrderPricing, Ticketing, OrderDetail and CancelOrder are the order side's ([below](#the-order-side)). The recorded paths of WalletBalance and ModifyOrderStatus answer `501` `not-served`, naming the operation and why: WalletBalance and the wallet are X-076's (the set holds only its refusal B207, PKF-059), and ModifyOrderStatus works in PKFare's sandbox only (PKF-104), so a test changes an order's status with `changeOrderStatus` instead.

**The signature.** A request must carry the legacy `sign` of PKF-004 in its body, `authentication: { partnerId, sign }`, with the fake's own synthetic partner id and key, `FAKE_PARTNER_ID` and `FAKE_PARTNER_KEY` (exported; `fakeAuthentication()` builds the object). They are no PKFare values and no sample of PKFare's pages (PKF-108): give them to the client under test as its account's partner id and key. This is the mode the sandbox accepted on both runs (PKF-007) and the only one OBE-159's client sends; Signature V2 (PKF-005) is not built into the fake. A missing or wrong `sign` or partner id answers `401` `signature-refused`, the fake's own error: no fact gives PKFare's answer to a wrong legacy `sign` (PKF-006 and PKF-008 give B003 for other cases), so the fake does not answer one. The answer never quotes what was sent.

**A test's script** (`fake.script(operation, script, { times })`, for the four operations of X-058; `times` plays it for that many requests, else until `clearScripts`). A request refused before the script (a wrong path, method, body or sign) does not use it up. The order operations have their own scripts ([below](#the-order-side)); `script()` refuses them.

| Script | What the fake does |
|---|---|
| `{ kind: "fixture", scenario, delayMs? }` | Answers another recorded file of the operation (`tg-bkk-sin`) |
| `{ kind: "refusal", code, message?, delayMs? }` | Answers a refusal in the envelope of the recorded refusals: HTTP 200 with `errorCode` and `errorMsg`. Where the set holds that code for the operation (B009 for Shopping, B069 for AncillaryPricing), the recorded file; otherwise `{ "errorCode": code, "errorMsg": message }`, the message being the test's or `pkfare-stub: refusal <code> scripted by the test`. The code is capital letters and digits, never `0` (a success) |
| `{ kind: "slow", delayMs }` | The default answer, held `delayMs` on the fake's clock |
| `{ kind: "timeout", holdMs? }` | No answer: the connection is held, then dropped after `holdMs` (default 90 s, longer than every time-out of OBE-159's client) |
| `{ kind: "drop" }` | The connection is dropped as soon as the request is read, with no answer |

**The clock.** `createPkfareFake({ clock })` takes a clock that gives the time (the `Date` header and the request log) and runs the timers of held answers. The process uses the system clock; a test passes a `ManualClock` and moves it with `set(date)` and `advance(ms)`, so a slow answer or a time-out ends when the test moves the clock, never by waiting.

**The fake's own errors** answer `{ "pkfareStub": { "error": "<code>", "message": "pkfare-stub: …" } }` with an HTTP error status, so a client never takes one for PKFare's business answer:

| Code | Status | When |
|---|---|---|
| `unknown-path` | 404 | No file of the set recorded the path |
| `not-served` | 501 | The path is WalletBalance's (X-076) or ModifyOrderStatus's (the sandbox's only, PKF-104) |
| `method-not-allowed` | 405 | Not a POST (with `Allow: POST`) |
| `payload-too-large` | 413 | A body over 1 MiB |
| `invalid-json` | 400 | A body that is not a JSON object |
| `signature-refused` | 401 | The legacy `sign` is missing or wrong |
| `no-fixture` | 501 | The operation has no default file (it names the operation and its recorded scenarios); for an order operation, the set holds no answer for the order's state (it names the gap) |
| `no-order-number` | 400 | An order operation's request without its order number (X-064) |
| `unknown-order` | 404 | An order number that names no order of the fake's store (X-064) |
| `invalid-target`, `internal-error` | 400, 500 | A request target that is not a URL; an unexpected failure |

**The request log** (`fake.requests()`, for assertions): method, path (a run of 13 or more digits masked to its last 4), operation, outcome (`fixture`, `refusal`, `timeout`, `drop`, `fake-error`), the scenario answered, PKFare's or the fake's code, status and times on the fake's clock. It never keeps a header or a body, so never a partner id or a sign.

Proposed (lead), made after the owner's go for wave 86 and named in the wave's report, where the owner may change it: the fake's error envelope, codes and statuses; the script kinds and their names; a scripted refusal with a code the set did not record, and its default message; the default hold of a time-out; the synthetic partner id and key; the routing by the recorded paths with one path per served operation; the default answer of each operation; the package's exports and the root script `stub:pkfare`. 2026-12-16: accepted with the owner's go for wave 87.

## The order side

`src/orders.ts` (task X-064; plan key BM7-02 without its wallet part, which is task X-076) keeps an order store in memory and answers PKFare's five order operations at their recorded paths: PreciseBooking `/json/preciseBooking_V8`, OrderPricing `/json/orderPricingV6`, Ticketing `/json/ticketing`, OrderDetail `/json/orderDetail/v14` and CancelOrder `/json/cancel`. Each request passes the checks of the four operations above (POST, a JSON object, the fake's legacy `sign`), and each answer is a recorded file of the set, filled with the order's values: the fake invents no PKFare answer. The rulings it follows are those of X-064's note of 2026-12-22 in [`foundation-tasks.md`](../../docs/mvp/plans/foundation-tasks.md).

```ts
const fake = await createPkfareFake({ port: 0, clock });   // orderHoldMs: the hold of a new order, default 2 h
// The client's PreciseBooking books an order; the answer carries the fake's order number in data.orderNum.
const [order] = fake.orders();                             // { orderNum, status: "TO_BE_PAID", holdEnd, amounts, … }
fake.scriptOrder(order.orderNum, "Ticketing", { kind: "refusal", code: "B022" }, { times: 1 });
fake.changeOrderStatus(order.orderNum, { to: "issued", afterReads: 2 });
expect(fake.orderCounts().orders[order.orderNum]?.Ticketing).toBe(1);   // no second Ticketing arrived
```

A request names its order where PKFare's pages put it: `orderPricing.orderNum`, `ticketing.orderNum`, `data.orderNum` (OrderDetail) and `cancel.orderNum`. Without one it gets the fake's `400` `no-order-number`; with a number the store does not hold, `404` `unknown-order`.

**The store.** An accepted PreciseBooking creates an order: the fake's own order number (18 digits, the length of every recorded `orderNum`, starting with 1, so the repository's card detector `holdsCardNumber` never takes it for a card number; a sequence per fake, never reused), the amounts of the recorded answer it served, the status `TO_BE_PAID`, and a hold end on the fake's clock: its creation plus `orderHoldMs`, two hours by default, the one observation (PKF-131; how long PKFare holds an unpaid order is assumed, PKF-044). Once the hold ends the fake does nothing by itself: what PKFare does then was never recorded, so a test scripts it.

**What each operation answers** without a script, by the order's state:

| Operation | TO_BE_PAID | ISS_PRC or ISSED (paid) | CNCL |
|---|---|---|---|
| PreciseBooking | Books a new order with `precise-booking/success.json` (the manifest entry "PreciseBooking"); a test picks `order-to-cancel` or `order-paid-cancel` by its scenario | | |
| OrderPricing | `order-pricing/success.json` | `no-fixture`: a paid order's B112 was never recorded (PKF-052) | `no-fixture` |
| Ticketing | Pays the order (ISS_PRC, its paid time) without a balance, as the sandbox did while WalletBalance answered B207 (PKF-127): `ticketing/unpaid-order.json` or `ticketing/order-paid-cancel.json` | The recorded B001, `ticketing/already-paid.json`, where PKFare's pages give B024 (PKF-128) | `no-fixture` |
| OrderDetail | `order-detail/to-be-paid.json` | `after-ticketing.json` or `after-paid-cancel.json` (ISS_PRC), `issued.json` (ISSED) | `order-detail/cancelled.json` |
| CancelOrder | Cancels the order (CNCL, PKF-045): `cancel-order/success.json` | The recorded B042, `cancel-order/paid-order.json` (PKF-129) | The recorded B041, `cancel-order/already-cancelled.json` |

The wallet is X-076's: until then the fake reads and debits no balance.

**Filled with the order's values.** In the recorded answer the fake writes the order's number over the recorded one, its status, its amounts, its hold end in `lastTktTime` (OrderPricing's and OrderDetail's; the booking answers hold none, PKF-131) and its paid time in OrderDetail's `paidTime`, as `yyyy-MM-dd HH:mm:ss` GMT (`pkfareTime`). Every other member stays as recorded and scrubbed (`createdTime`, `postingDate`, `refOrderNum`, the flights, the scrubbed names), and no member is added. The amounts are recorded values, never computed: those of the PreciseBooking answer that booked the order and, for the members it lacks (Ticketing's `orderAmount`, OrderDetail's `buyerAmount`), those of the recorded answers of the same recorded order, or of a recorded order booked at the same amounts. Where the set holds two answers for one state, the fake picks the same recorded order's: a default booking (the recording's first order) pays with `unpaid-order`, an order booked as `order-paid-cancel` with `order-paid-cancel`. So a test that prices `order-c` books with the scenario `order-paid-cancel` (PKF-132). The recorded order numbers (`orderNum`, OrderDetail's `curOrderNum`) stay in the fixtures: no answer, view or log line carries one. OrderDetail's `refOrderNum`, PKFare's main order number (16 digits in the recordings), is one of the members kept as recorded, so every order booked from the same recorded order shows the same one: a test tells its orders apart by `orderNum`.

**A test's scripts of the order side.** PreciseBooking's apply to its next requests (`fake.scriptBooking(script, { times })`), as `script()`'s do; the other four are set per order (`fake.scriptOrder(orderNum, operation, script, { times })`). A request refused before the script (a wrong path, method, body or sign) does not use it up.

| Script | What the fake does |
|---|---|
| `{ kind: "refusal", code, message?, delayMs? }` | A refusal in the envelope of the recorded refusals: the recorded file where the set holds that code for the operation (B011 for PreciseBooking, B001 for Ticketing, B041 and B042 for CancelOrder), else `{ "errorCode": code, "errorMsg": … }` with the test's code, such as B022 or B024. Nothing is written: no order is booked, paid or cancelled |
| `{ kind: "fixture", scenario, delayMs? }` | Another recorded file of the operation. It keeps its own status and amounts, so a test can make Ticketing report another amount than the order's (plan §4.10 rule 5), and gets the order's number and times; a success books, pays or cancels as the default answer does |
| `{ kind: "slow", delayMs }` | The answer of the order's state, held on the fake's clock; its write is applied when the request comes |
| `{ kind: "timeout", holdMs?, afterWrite? }` | A lost answer: the connection is held, then dropped. Without `afterWrite` nothing is written; with `afterWrite: true` the fake first books, pays or cancels as its answer would have (PreciseBooking, Ticketing and CancelOrder only) |
| `{ kind: "drop", afterWrite? }` | A lost answer: the connection is dropped as soon as the request is read; `afterWrite` as above |

A write is applied to a `TO_BE_PAID` order only, as the recordings show.

**Status changes** (`fake.changeOrderStatus(orderNum, { to, at?, afterReads? })`) apply at once, when the fake's clock reaches `at`, or after `afterReads` OrderDetail reads of the order (the reads before it show the old state). `to` names an OrderDetail scenario of the set (`issued`: ISSED with ticket numbers; `cancelled`: CNCL; or one a test added with `withAddedFixtures` of `@velexis/testing/pkfare`): the order takes its recorded status, its OrderDetail answers that file, and an unpaid order moved to a file that shows a paid time is paid at the change's time. Or `to` names a state that no recording shows, `issued-without-tickets` or `rejected` (RSV_FAIL or CNCL_REIMED, which the manifest lists as missing): every answer of the order is then `no-fixture`, naming the gap, the same on every run. **The end of the hold:** `fake.setOrderHoldEnd(orderNum, at)` sets the time that `lastTktTime` shows; past it a test scripts PKFare's answer (OrderPricing's B115, PKF-043, or a status change to `cancelled`).

**Views and counters.** `fake.orders()` and `fake.order(orderNum)` give copies of the orders: number, status (or the state no recording shows), the scenario it was booked as, creation, hold end, paid time and amounts. `fake.orderCounts()` counts, per order number and operation, the requests that passed the fake's checks (the PreciseBooking that created the order and every request that named it), and apart those that named no order of the store (a PreciseBooking that booked none, a missing or unknown order number), so a test can prove that no second booking, Ticketing or CancelOrder arrived. X-058's request log keeps every request beside them, with no order number. `fake.clearOrderScripts(orderNum?)` forgets scripts and pending status changes; `fake.resetOrders()` empties the store, its scripts and its counters (numbers are not reused).

Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it: the order side's names (`scriptBooking`, `scriptOrder`, `changeOrderStatus`, `setOrderHoldEnd`, `clearOrderScripts`, `orders`, `order`, `orderCounts`, `resetOrders`, the option `orderHoldMs`, `ORDER_OPERATIONS`, `UNRECORDED_ORDER_STATES`, `pkfareTime` and the types); the order number's form; the choice of a recorded file by recorded order and by booked amounts, and the amounts taken from the same recorded order's answers; that a scripted recorded file keeps its own status and amounts; `afterWrite`; that a write is applied to a `TO_BE_PAID` order only; that `afterReads` counts OrderDetail reads; that a status change to a file with a paid time pays an unpaid order; the targets `issued-without-tickets` and `rejected`; the errors `no-order-number` and `unknown-order`; and the counters' two parts. 2026-12-23: accepted with the owner's go for wave 93.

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

One table of operation and path, `PKFARE_OPERATIONS` in `src/record.ts`. Its default is the newest published set, because PKFare's UAT guide asks for the latest version unless PKFare confirms an exception (PKF-123). The default answers nothing: which set Velexis certifies on is ADR-0030 question 21 (46a) and PKF-124 (assumed; money path). 2026-12-16: the owner answered it with the go for wave 87: the build uses the recorded set (the manifest's `versionSet`). `--path` overrides the table for one run, so X-057's real runs can use the set that the answer names; that answer changes only the table. The fake never reads this table's paths: it serves the paths the recorded files carry ([above](#the-fake-server)).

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
| `src/cli.ts` | The process: loads the development env files, starts the fake (no command; `PKFARE_STUB_PORT`) or runs `record` |
| `src/index.ts` | The package's exports for tests: the fake, its clock, the fixture loader and the fake's partner id and key (X-058), and the order side's names (X-064) |
| `src/fake.ts` | The fake server: routing by the recorded paths, the signature check, the scripts, the request log, its own errors (X-058); the order operations' requests go to the order side (X-064) |
| `src/orders.ts` | The order side: the order store, the five order operations' answers by state, the fill with the order's values, the scripts, the status changes and the counters (X-064) |
| `src/fixture-set.ts` | The fake's loader of the manifest and its files, by recorded path, with each operation's default file (X-058) |
| `src/sign-check.ts` | The fake's synthetic partner id and key and its check of the legacy `sign` (X-058) |
| `src/clock.ts` | The fake's clock: the system clock, and `ManualClock`, which a test sets and moves (X-058) |
| `src/record.ts` | The command line, the variables, the operations table, the signatures, the synthetic travellers, the search and the writing |
| `src/scrub.ts` | The allow-lists and the scrubber |
| `test/record.test.ts` | The recorder against a server of the test on `127.0.0.1`, with made-up ids, keys and secrets |
| `test/scrub.test.ts` | The scrubber and the lists |
| `test/fixtures-scan.test.ts` | The scan of the committed fixtures for unscrubbed values (X-057; 2026-12-02, wave-79 records). 2026-12-15: since the owner's answer "Exempt, cross-checked" the rule `key-or-signature` leaves PKFare's flight and segment ids alone, an item of an id list only when it equals an id defined in the same answer ([`fixtures/README.md`](fixtures/README.md)) |
| `test/manifest.test.ts` | The manifest against the fixture files and the facts rows that cite them (X-057; 2026-12-02, wave-79 records) |
| `test/fake.test.ts` | The fake on `127.0.0.1`: the four operations from their files, the signature refusal, each script, the clock, the loopback bind, the paths it does not serve and its request log (X-058) |
| `test/orders.test.ts` | The order side: each operation's answer by state with the order's values, the signature check, each script, the status changes, the end of the hold, the same result on every run and the counters (X-064) |
| `test/fixture-set.test.ts` | The loader over the committed set and over broken copies in a temporary folder (X-058), and the order operations' one path each (X-064) |
| `test/cli.test.ts` | `pnpm stub:pkfare`'s port and log lines, the package's entry points, and no app that lists or imports the package (X-058) |
| `fixtures/` | The recorded files ([`fixtures/README.md`](fixtures/README.md)); X-057 commits the set. 2026-12-02 (wave-79 records): the set of 2026-12-02 is committed (X-057, the lead's sandbox run): two refusal fixtures, `shopping/supplier-offline.json` (`B009`) and `wallet-balance/wallet-not-activated.json` (`B207`), with `manifest.json`, which marks every other entry "missing" with its reason, and `README.md`; a person records the set again once PKFare's Shopping answers and the wallet is active. 2026-12-15: the set of 2026-12-15 is committed (X-057, the lead's second sandbox run, after the owner's message of that day): 27 fixtures, among them Shopping, PrecisePricing, Penalty, PreciseBooking, OrderPricing, Ticketing, OrderDetail in TO_BE_PAID, ISS_PRC, ISSED and CNCL, CancelOrder and ModifyOrderStatus, and the refusals B069 of AncillaryPricing and B207 of WalletBalance; `manifest.json` names 13 entries still missing, each with its reason (the wallet's, an AncillaryPricing answer, B024, the OrderDetail states not reached, notifications and the statement sample). The OrderDetail files were recorded at `/json/orderDetail/v14`, because the default of that day, `/json/orderDetail/V14`, answered HTTP 404; since the owner's answer of 2026-12-15 ("Fix it now") `v14` is the default ([below](#operations-and-versions)) |

The tests also read files outside this folder: the facts file `ota/docs/suppliers/pkfare-facts.md` (`manifest.test.ts`), the root `package.json` and `.env.example` (`cli.test.ts`: the script `stub:pkfare` and `PKFARE_BASE_URL_TEST`'s port), the `package.json` and the sources of every app under `platform/` and `ota/` (`cli.test.ts`: no app lists or imports this package) and the Amadeus scrubber `tools/amadeus-stub/src/scrub.ts` (`record.test.ts`: its synthetic family names are never sent). [`turbo.json`](../../turbo.json) lists them as inputs of `@velexis/pkfare-stub#test`, so a change to any of them re-runs the tests instead of replaying a cached pass.

## Commands

| Command | What |
|---|---|
| `pnpm stub:pkfare` | Start the fake on `127.0.0.1:4950` (root script; = `pnpm --filter @velexis/pkfare-stub run start`) |
| `pnpm pkfare:record <operation> …` | Record a fixture (root script; = `pnpm --filter @velexis/pkfare-stub run record …`) |
| `pnpm --filter @velexis/pkfare-stub build` | Build to `dist/` |
| `pnpm --filter @velexis/pkfare-stub test` | The tests: no credentials, no database, and nothing they send leaves the machine |
| `pnpm --filter @velexis/pkfare-stub typecheck` / `lint` | Type check and lint |
