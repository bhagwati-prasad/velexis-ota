# OTA performance

This page records measured figures of the OTA backend and the decisions taken from them. Each run names its date, the code it ran, the machine and how busy that machine was.

- OBE-028 started the page with the M2 search load test and the decision on the Amadeus buckets.
- OBE-092 cut the API's CPU per search of 250 offers (§4).
- FIX-W46-SHARED gave the API a larger young generation, decision (a) of §4, and measured it (§4, Step 4).
- OBE-096 took decision (b) of §4: a storefront without its own `maxResults` asks Amadeus for 175 offers per search, the largest number measured within the search budget (§5).
- OBE-088 measured the API and the worker together under 30 minutes of mixed traffic against the VM's memory budget ([architecture §3](../../docs/mvp/architecture.md#3-hosts-ports-and-the-vm)) and the queue latency of [OADR-0014](adr/0014-per-tenant-workers-and-schedulers.md) (§6).
- OBE-101 keeps the completed jobs of `ota-maintenance` an hour instead of a day, so Redis no longer holds a day of every active tenant's scheduled jobs, and measured it (§7).
- OBE-102 keeps half of each Amadeus bucket for the calls a person waits for while the booking sync runs, and measured the shoppers' `429` answers in the sync's bursts before and after (§8).
- OBE-103 measured the API and the worker on Node.js 22 and 24 with the units' flags, for the move to Node.js 24 ([ADR-0029](../../docs/mvp/adr/0029-nodejs-24-runtime.md)), and added the time spent in garbage collection to the load tests' reports (§10).
- OBE-104 ran the API and the worker for three hours on Node.js 24, with every heap figure, a table per 30 minutes, least-squares slopes and a rule for whether their memory settles, compared heap snapshots of both, and found that every checkout keeps its search's offers for good (§11).
- OBE-123 proved phase D of the multi-supplier work: the golden comparison of search, price and upsell is byte-equal with its first recording, and the search load test ran three times before phase D and three times after it, through the ingestion engine (§12).
- OBE-141 proved phase E: the golden booking files are byte-equal with OBE-124's first recording, no business file imports a supplier adapter any more, and the booking load test ran before phase E and after it, through the ingestion engine, within every budget of §6 on both sides (§13).
- OBE-220 measured the cost of Velexis's rules on search first, with no code change (option (B) of the go for wave 91): three series of nine `search-load.mjs` runs with 0, 10 and 100 rules (200 searches, the count of OBE-220's step 1 before the owner's answers of 2026-12-21; 200 after a longer warm-up; 1 000 searches), a calibration of the machine before and after each, and the start-time breakdown of every run, wave 90's included (§14). The owner then chose "(D) Change the count (Recommended)" and "All of 1000 searches (Recommended)": OBE-220's 500 ms p95 counts every search of a run of 1 000 searches, the start included, a count changed after the results were known ("it changes the test after the results are known", the chosen option's own text). Under that count every run of the long series, at 0, 10 and 100 rules, and both Verify runs, the builder's and the reviewer's, were within 500 ms (the highest 408.2 ms); at 200 searches, the count of OBE-220's step 1 before that answer, 3 of the control series' 9 runs and 4 of the warm-up series' 9 were above it, and this page does not say that the budget is met at 200 searches. OBE-220's proof is met only if both Verify runs are within 500 ms at 1 000 searches; both were (200.6 and 197.3 ms), so it is met under the count the owner chose. The plan's Status of OBE-220 is the lead's records step after the merge.
- OBE-167 load-tested the merged search of two sources, PKFare's fake behind a delaying proxy beside the Amadeus stub (`search-load.mjs --pkfare-delay-ms <n>` and `--pkfare-switched-off`), in rounds of five set-ups of 1 000 searches each, every search counted, the start included, under the search deadline then in force (30 000 ms), and fixed the PKFare search deadline from its runs at 8200 ms, provisional until PKFare confirms it (§15). A restart of the machine cut its third round; by the owner's answer "Keep the runs so far (Recommended)" the 13 runs taken before it count, all on the 2.30 GHz machine of §14 (three each of N, A and M, two each of P and H), and each had a `flights.search` p95 without the suppliers' delays within 500 ms (148.3 to 490.6 ms; H, PKFare held past its deadline, 469.9 and 490.6 ms). OBE-167's proof is met only if both Verify runs, the builder's VB and the reviewer's VR, are within 500 ms at 1 000 searches and no run of M, P or H that counts is above it; both Verify runs were, on the 2.10 GHz machine after the restart and the code that holds the number (VB 236.9 ms and VR 266.6 ms, each line exit 0), and no such run was (the highest, H-2, 490.6 ms), so it is met. The plan's Status of OBE-167 is the lead's records step after the merge.
- Two read-only looks of wave 93, with no code change, measured the search at 200 searches with no rules on the 2.10 GHz machine (LOOK-Y6: Y200's three p95s 363.4, 386.5 and 366.3 ms and Y1000's 161.3 ms; the slow first searches are a queue of the searches that start together) and compared the OTA backend's `test:int` runs of waves 89 to 92 (LOOK-Z7: what made them about 20 to 24 % slower from 19:00 UTC on 2026-12-22 is not shown) (§16).

Related:

- [`../backend/test/load/README.md`](../backend/test/load/README.md): how to run the load tests and read their reports.
- [OADR-0001](adr/0001-amadeus-client-design.md): the Amadeus client and its buckets.
- [OADR-0002](adr/0002-offer-and-priced-offer-caching.md): offers in PostgreSQL.
- [ADR-0012](../../docs/mvp/adr/0012-amadeus-account-model.md): the shared Amadeus account.

## 1. How a run is recorded

- Run the load test as its README says, with `--json` to keep the figures.
- Add a row to the run table of its section. The row has:
  - the start time (UTC);
  - the code that ran;
  - the options;
  - the machine's 1-minute load average at the start and at the end. The test prints both; `uptime` and `nproc` before the run show the same.
- The runs below were made on a shared development machine while other test suites ran on it. A run is only comparable with runs on the same machine. When a bound is missed while the load average is high, run again later and record both runs.
- Times are in milliseconds unless a column says otherwise. Percentiles are nearest-rank, over the 2xx answers of the measured phase.

## 2. M2 search load test (OBE-028, 28 October 2026)

### Set-up

| Item | Value |
|---|---|
| Code | The API built from `526cf091709e`, the integration branch head this task started from, with `search-load.mjs` of this task. The script prints `526cf091709e+changes` for the later runs: that marks this task's documentation and comment edits, which were not committed yet. The API that ran is the same build. A3 ran the same API code with the committed task; its script differs only in how it cleans up after a signal. |
| Machine | 4 vCPUs (Intel Xeon @ 2.80 GHz), 15.7 GiB RAM, Linux 6.18 x64. Node 22.22.0, PostgreSQL 16.15, Redis 7.0.15 (a private instance for the runs). Run A3, the review's re-run of the Verify command at 08:08 UTC, ran after the machine had restarted on a slower host: 4 vCPUs (Intel Xeon @ 2.10 GHz), the same memory and versions. |
| API | The built API, started as systemd starts it on the VM: `NODE_ENV=production`, `--enable-source-maps`, `--max-old-space-size=640`. It has the pool of 20 connections and writes `LOG_LEVEL=info` to a file. |
| Amadeus | The stub behind the load test's proxy. Every answer is held 300 ms. A search answer has the stub's 5 offers, or `--offers` offers. |
| Tenants | `alpha` (net + 10 %) and `beta` (net + 5.00 EUR per booking), one office each, on the shared Velexis test account. `--tenants 8` adds six more tenants on the same account. |
| Visitors | Storefront visitors through the edge. Each journey has its own address and makes three calls: a search, its first results page (20 offers) and the price of its first offer. A `429` is retried after its `Retry-After`, at most twice, as the SDK does. There is no pause between calls unless the run says otherwise. |

### Runs

Each search answer has 5 offers unless the row says otherwise. Every run had 0 unexpected answers.

**Runs and latency.** "−delay" subtracts the 300 ms stub delay. "−Amadeus" subtracts the search row's `duration_ms`, which leaves the API's own time.

| Run | Started (UTC) | Options | Load avg start → end | Journeys completed / refused | search p50 / p95 | **search p95 −delay** | search p95 −Amadeus | listResults p95 | price p95 −delay |
|---|---|---|---|---|---|---|---|---|---|
| A1 | 04:12:08 | `--visitors 10 --searches 200` (the Verify command) | 0.25 → 0.79 | 189 / 11 | 352 / 512 | **212** | 203 | 91 | 164 |
| A2 | 04:25:24 | the same, final script | 0.76 → 1.09 | 184 / 16 | 359 / 505 | **205** | 199 | 72 | 160 |
| A3 | 08:08:53 | the same, the review's re-run on the 2.10 GHz host | 2.27 → 2.92 | 187 / 13 | 369 / 533 | **233** | 225 | 73 | 235 |
| B | 04:13:12 | `--offers 50` | 0.62 → 0.33 | 185 / 15 | 387 / 760 | **460** | 448 | 108 | 200 |
| C | 04:13:59 | `--offers 250` | 0.33 → 1.38 | 200 / 0 | 895 / 1 272 | **972** | 935 | 146 | 400 |
| D | 04:24:08 | `--visitors 1 --searches 50 --offers 250` | 2.39 → 1.16 | 50 / 0 | 466 / 514 | **214** | 204 | 39 | 70 |
| E | 04:14:57 | `--tenants 8` | 1.24 → 0.93 | 200 / 0 | 426 / 510 | **210** | 195 | 74 | 186 |
| F | 04:15:30 | `--think-ms 1000` | 0.93 → 0.36 | 200 / 0 | 358 / 413 | **113** | 108 | 35 | 87 |
| G | 04:16:59 | `--searches 1000` | 0.36 → 1.79 | 964 / 36 | 350 / 387 | **87** | 83 | 27 | 79 |
| H | 04:20:24 | `--searches 1000 --offers 250` | 1.79 → 2.89 | 995 / 5 | 801 / 1 245 | **945** | 884 | 138 | 584 |

The options of each run are added to `--visitors 10 --searches 200` unless they name `--visitors` or `--searches` themselves.

**Buckets and resources.** The 429 share is the share of attempts answered `429`. Calls per second are the search and price calls the buckets let through to Amadeus. In flight is the mean number of requests the visitors had open, with the most in brackets.

| Run | 429 share search / price | Amadeus calls/s mean / busiest second | Journeys/s | In flight mean (max) | Offer insert p50 / p95 (rows) | API RSS after start → peak (MiB) | Event-loop delay p99 / max | Pool wait max |
|---|---|---|---|---|---|---|---|---|
| A1 | 37.8 % / 36.1 % | 10.2 / 20 | 5.0 | 4.0 (10) | 1.7 / 5.7 (5) | 262 → 280 | 13 / 32 | 15 |
| A2 | 37.2 % / 37.0 % | 10.3 / 20 | 5.1 | 4.1 (10) | 1.8 / 5.8 (5) | 253 → 272 | 14 / 47 | 30 |
| A3 | 35.0 % / 37.5 % | 10.2 / 20 | 5.0 | 4.3 (10) | 1.8 / 7.1 (5) | 262 → 281 | 14 / 43 | 110 |
| B | 38.0 % / 33.2 % | 10.4 / 20 | 5.1 | 4.5 (10) | 8.3 / 22.8 (50) | 259 → 282 | 18 / 52 | 39 |
| C | 20.9 % / 13.8 % | 10.2 / 20 | 5.1 | 7.7 (10) | 45.3 / 113.1 (250) | 260 → 297 | 73 / 163 | 64 |
| D | 0 % / 0 % | 2.3 / 3 | 1.2 | 1.0 (1) | 29.0 / 45.5 (250) | 256 → 281 | 46 / 89 | 1 |
| E | 2.9 % / 7.0 % | 19.9 / 25 | 9.9 | 8.6 (10) | 2.5 / 6.8 (5) | 261 → 281 | 14 / 46 | 2 |
| F | 0 % / 0 % | 5.3 / 10 | 2.7 | 2.0 (10) | 2.0 / 4.4 (5) | 255 → 272 | 12 / 92 | 24 |
| G | 37.2 % / 40.3 % | 10.0 / 20 | 5.0 | 3.8 (10) | 1.5 / 4.0 (5) | 258 → 281 | 13 / 56 | 20 |
| H | 23.2 % / 13.6 % | 10.0 / 20 | 5.0 | 7.7 (10) | 47.2 / 110.4 (250) | 261 → 299 | 75 / 222 | 231 |

**Rows and table sizes after 1 000 searches.** These are runs G and H, with the warm-up's searches, over both tenants. "Per search" is the total size divided by the completed searches. A refused search attempt also stores a `failed` search (item 6 below).

| Table | G: rows | G: total MiB | G: KiB per search | H: rows | H: table / index / total MiB | H: KiB per search |
|---|---|---|---|---|---|---|
| `flight_searches` | 1 565 (987 completed) | 3.3 | 3.4 | 1 309 (1 007 completed) | 2.8 / 0.4 / 3.2 | 3.2 |
| `flight_offers` | 4 935 | 11.5 | 11.9 | 251 750 | 491.9 / 115.1 / 607.1 | 617.3 |
| `priced_offers` | 974 | 5.0 | 5.2 | 1 005 | 5.0 / 0.3 / 5.3 | 5.4 |
| `supplier_requests` | 1 961 | 7.8 | 8.1 | 2 012 | 12.0 / 1.0 / 13.0 | 13.2 |
| `idempotency_keys` | 1 961 | 9.5 | 9.8 | 2 012 | 9.0 / 0.7 / 9.7 | 9.9 |

### What the runs show

1. **The bound of OBE-028 holds for the planned set-up.** With the stub's answers and 10 concurrent visitors, the `flights.search` p95 without the stub delay was 212 ms and 205 ms (A1, A2), and 233 ms on the slower, busier host of A3. The budget is 500 ms. It was 210 ms with eight tenants (E), where the buckets let more through and the API had 8.6 requests in flight on average. The bursts set the p95: after a `429`, the visitors wait 1 s and come back together, and ten searches then share the event loop. The 1 000-search run (G) spreads them more and gives 87 ms.

2. **The size of the Amadeus answer decides the API's time.** At 10 visitors, the p95 without the stub delay is:
   - 205–212 ms with 5 offers per answer;
   - 460 ms with 50 offers (B);
   - 945–972 ms with 250 offers (C, H).

   A single visitor with 250 offers stays at 214 ms (D). So the time is CPU, not waiting: a 250-offer search costs the API about 150 ms of CPU, and ten of them queue on the one event loop (event-loop delay p99 73–75 ms in C and H). Amadeus answers up to 250 offers, and the API asked for 250 unless a storefront set a lower `maxResults` (175 by default since OBE-096, §5). With real answers of that size, 10 simultaneous searches therefore miss the budget. **Follow-up task OBE-092** in the plan (§7) covers it; §4 has its runs.

   This is where the CPU goes. The API was profiled with the inspector during 60 journeys of 2 visitors with 250 offers, 10.1 s of busy CPU in all. The shares overlap, because `decimal.js` runs inside the pricing engine and the facets.

   | Share | Where |
   |---|---|
   | 23 % | The `supplier_requests` copy of the search answer. The redactor and the contact masking walk the whole answer (about 300 KB with the stub's offers) before the row is cut to 64 KB ([OADR-0001](adr/0001-amadeus-client-design.md) point 9). |
   | 18 % | The database driver: Kysely compiling, `pg` serialising the 250-row insert, the protocol. |
   | 14 % | Facets and highlights. |
   | 13 % | `decimal.js`, in pricing and facets. |
   | 8 % | Garbage collection. |
   | 5 % | Offer parsing and summary columns. |
   | 4 % | The pricing engine itself. |
   | 3 % | Request validation and idempotency. |
   | 2.5 % | New ids. |
   | 2 % | Parsing the Amadeus answer. |

3. **The search insert is not the bottleneck.** The multi-row insert of a search's offers took these times:

   | Offers | Alone | 10 visitors |
   |---|---|---|
   | 5 | — | 1.5–2.5 ms (p50) |
   | 50 | — | 8.3 ms p50, 23 ms p95 |
   | 250 | 29 ms p50, 46 ms p95 (D) | 45–47 ms p50, 110–113 ms p95 (C, H) |

   Most of the 250-row figure under load is waiting for the event loop that also prices and maps the other searches. Partitioning `flight_offers` by day ([db README §9](../../docs/velexis-sdk/db/README.md), the OADR-0002 follow-up) is not needed for insert time.

4. **The tables stay small enough while the purge runs.** Offers are kept for the offer lifetime (30 minutes by default), and `offers.purge` runs every 15 minutes. So `flight_offers` holds at most about the last 45 minutes of searches. At 617 KiB per search with 250 offers (H), 1 000 searches an hour leave about 450 MiB of live offers; at 5 offers it is 12 KiB per search. The longer-lived rows per journey are:
   - `supplier_requests`: about 13 KiB, kept 90 days. That is about 1.1 GiB per 1 000 journeys a day.
   - `idempotency_keys`: about 10 KiB, kept 24 hours.

   OBE-088 checks these against the VM's disk and the PostgreSQL memory budget. Nothing here needs partitioning at MVP volumes. Revisit it if sustained traffic goes above about 2 000 searches an hour with large answers, which is about 1 GiB of live offers.

5. **Memory and connections are far from their limits.**
   - Memory: the API's RSS was 253–262 MiB after start and at most 299 MiB in every run. Its `MemoryMax` is 768 MiB, and the V8 heap limit 640 MB.
   - Connections: a wait for one of the 20 pooled connections was below 1 ms at p95 in every run. The longest wait, 231 ms in H, came at a burst when new connections were opened while the event loop was busy.

6. **A refused search still writes.** The pending `flight_searches` row is inserted before the Amadeus call, so a search the buckets refuse leaves a `failed` row with `RATE_LIMITED`, and a retry leaves another one. A2 stored 314 searches for 201 completed. The rows are small (a few KiB) and are purged with the other searches. This is noted, not a task: revisit it if the buckets refuse often in production.

## 3. The Amadeus buckets: kept

**Decision (OBE-028, 28 October 2026):** the bucket constants of [`ota/backend/src/supply/adapters/amadeus/limits.ts`](../backend/src/supply/adapters/amadeus/limits.ts) (in `src/amadeus/` until OBE-111) stay as they are:

- the credential set: 20 per second, burst 20;
- each tenant: 5 per second, burst 10.

The data did not show a reason to change them.

- **The tenant bucket refuses only what is above its rate.** With no pause between calls, the ten visitors of A, B and G asked for about 16 search and price calls a second, about 8 per tenant. The buckets let through 10 a second (5 per tenant), and 20 in the busiest second (both tenants' bursts). They answered `429` to 33–40 % of the attempts. With the SDK's two retries, 4–8 % of the journeys were still refused. That is the bucket's job: no OTA goes above 5 calls a second on the shared account.
- **The credential bucket paces the account when many tenants are busy.** With eight tenants (E), no tenant reached its own rate. The account's bucket let through 19.9 calls a second, and 25 in the busiest second (its burst of 20 plus the refill). It refused 3–7 % of the attempts, and no journey was refused in the end.
- **Real visitors stay well below the limits.** With a 1 s pause between calls (F), the same ten visitors made 5.3 calls a second and got no `429`. A storefront visitor makes about two Amadeus calls per search and price (three with an upsell), spread over tens of seconds. 5 calls a second per tenant is 300 a minute, about 150 search-and-price journeys a minute for one OTA. That is far above what an OTA of the MVP expects. The burst of 10 lets five visitors search and price in the same second.
- **A larger tenant bucket would weaken what it protects.** It would let one OTA take a larger share of the shared account's quota, which the tenant bucket exists to protect ([ADR-0012](../../docs/mvp/adr/0012-amadeus-account-model.md)). Where the API itself was the limit (250 offers: C, H), it slowed the visitors before the buckets did. The 429 share then fell to 14–23 %.
- **The credential set's 20 per second is a planning figure.** The stub cannot tell the real quota of the Velexis account. When Amadeus answers `429` before our buckets do, the client logs `amadeus.quota_exceeded`, and that is the signal to lower it. The comment at the constants in `limits.ts` says so.
- **The timeouts cannot be measured against the stub.** They stay as planned until the Amadeus test environment shows its latencies.

A refused visitor waits the full second of `Retry-After`, even though the tenant bucket has a token again within 200 ms. `Retry-After` is in whole seconds, at least 1 (`retryAfterSeconds` of the rate limiter), so this is not a bucket constant. It stays as it is.

## 4. Search CPU with answers of 250 offers (OBE-092, 6 November 2026)

OBE-092 cut the API's CPU per search without changing what any operation answers or what it stores in the offer tables. Offers stay in PostgreSQL only ([OADR-0002](adr/0002-offer-and-priced-offer-caching.md)), and every stored `supplier_requests` body still goes through the redactor and is cut to 64 KB ([OADR-0001](adr/0001-amadeus-client-design.md) point 9).

### Set-up

| Item | Value |
|---|---|
| Code | **Before:** the API built from `37d2b533aa63`, the integration branch head this task started from. **After:** the same build with this task's three source files (`supplier-requests.repository.ts`, `facets.ts`, `searches.service.ts`). The two builds were swapped between runs of the same `search-load.mjs`, so the script prints `37d2b533aa63+changes` for both; the tables name the build that ran. |
| Machine | 4 vCPUs (Intel Xeon @ 2.10 GHz), 15.7 GiB RAM, Linux 6.18 x64, Node 22.22.0, PostgreSQL 16.15, Redis 7.0.15 (a private instance). The machine is shared with other agents' builds and end-to-end runs: the paired runs below held the machine-wide end-to-end lock and started only once the 1-minute load average was below 1.0. |
| API, Amadeus, tenants, visitors | As in §2. |
| CPU time | For the paired runs, a copy of the script (not committed) also recorded the API process's CPU time (`process.cpuUsage()`, user and system) from the start to the end of the measured phase. The API itself ran unchanged. |

### Step 1: where the CPU went before

The API of `37d2b533aa63` was profiled with the inspector (sampling every 0.25 ms) during the measured phase of `--visitors 10 --searches 200 --offers 250`: 21.9 s of busy CPU over 192 searches, 192 results pages and 190 prices. The shares overlap: `decimal.js` runs inside the facets and the pricing engine.

| Share | Where | §2 (OBE-028) |
|---|---|---|
| 20.7 % | The `supplier_requests` copy of the search answer: the redactor 10.4 %, the contact masking 8.0 %, the JSON text and the cut the rest. | 23 % |
| 11.0 % | The database driver: Kysely 6.6 %, `pg` 4.4 %, over the 30 or so queries of a journey and the 250-row insert (compiling and serialising that insert alone takes about 2 ms). | 18 % |
| 13.0 % | Facets 6.8 % (at insert and on every results page), highlights 4.4 %, the best score 1.8 %. | 14 % |
| 11.6 % | `decimal.js`, 80 % of it called from `facets.ts` (a new `Money` per row, per filter group and per comparison of a sort), the rest from the pricing engine. | 13 % |
| 8.9 % | Garbage collection. | 8 % |
| 3.4 % | The pricing engine. | 4 % |
| 2.7 % | Logging. | – |
| 2.3 % | Offer parsing. | 5 % |
| 2.2 % | New ids. | 2.5 % |
| 1.7 % | Parsing the Amadeus answer. | 2 % |

This confirms the shares of §2. A micro-benchmark of the same functions on one 250-offer answer (315 KB of JSON, the load test's), one core, gave:

| Function, per search | Before | After |
|---|---|---|
| `supplierRequestBody` of the answer | 18.6 ms | 4.7 ms |
| `computeFacets` at insert (no filter) | 2.7 ms | 0.5 ms |
| `computeFacets` of a results page with filters | 3.7 ms | 0.5 ms |
| `highlightsOf` | 3.4 ms | 0.2 ms |
| `bestScores` | 2.1 ms | 0.7 ms |

Each function answers exactly what it answered before: the benchmark compared the stored body (but for the `bytes` of a truncated one, Step 2), the scores, both facets and the highlights of the two builds, and the unit tests compare them with the whole-body redaction, `matchesFilters` and the formulas.

### Step 2: what changed

- **The stored copy of a large body is built from its first part.** `supplierRequestBody` copies, in the order of the body's JSON text, a little more than the row keeps (72 KB: `firstPartOf`), runs the redactor and the contact masking on that copy only, and stores the first part of its JSON text as the preview. Both steps decide each value by the keys above it alone, so that text is the start of what the whole body would give: the preview is the same, and everything stored went through the redactor. When the redaction leaves the first part at 64 KB or less, the copy is taken again twice as long, up to the whole body. A body of at most 72 KB, or one JSON cannot write as it is (a cycle), is redacted whole as before.
  - The redactor now walks about 74 KB of a 315 KB answer instead of all of it.
  - The masking writes into the redactor's fresh copy instead of copying it again, skips the address expression in texts without an `@`, and caches normalised keys (those of up to 64 characters, 4096 at most). It writes the same text as the copying masking, a `Date` of the body included.
  - `bytes` of a truncated body is now the size of the body's JSON text as the client hands it over, not of its redacted copy, which is no longer built whole. It was always informative only; the preview, `truncated` and the 64 KB bound are unchanged.
- **Facets, highlights and the best score read each selling total once.** `computeFacets` parses each row's selling total once and checks its filters once, then counts each group from the checks the row failed, instead of a `matchesFilters` call (with its own `Money`) per row and group and a new `Money` per row and bucket. `highlightsOf` picks the first row by one scan over keys read once, instead of three sorts that built two `Money` values per comparison. `bestScores` computes each weighted part once per price and per duration, with the same operations.
- **A results page parses each offer once** for its codes and its upsell offers, instead of twice.

What is left is outside these files: the driver and Kysely for the 250-row insert, garbage collection, the pricing engine, new ids and logging.

### Step 3: the runs

Every run has `--visitors 10 --searches 200 --offers 250` (the Verify command) unless the row says otherwise, and 0 unexpected answers. K1 to K8, Y1, Y2, D1 and D2 held the end-to-end lock and started at a 1-minute load average below 1.0. K0 is the first run of this task. U1 and U2 ran without the lock while another agent's builds were starting. R1 is the second-agent review's run of the Verify command (the after build with the review's changes, which leave the answers and the work per search as they were): it held the lock and started at a 1-minute load average of 1.37, after a busier quarter of an hour (5-minute average 5.0). Y1 and Y2 ran the after build with `--max-semi-space-size=32` added to the API's start command (copy of the script only). D1 and D2 are one visitor, `--visitors 1 --searches 50 --offers 250`, as run D of §2.

| Run | Build | Started (UTC) | Load avg start → end | Journeys completed / refused | search p50 / p95 | **search p95 −delay** | search p95 −Amadeus | listResults p95 | price p95 −delay | API CPU (s) | CPU per journey (ms) | Event-loop delay p99 / max |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| K0 | before | 07:02:50 | 0.24 → 0.74 | 177 / 23 | 504 / 1 006 | **706** | 678 | 120 | 227 | – | – | 42 / 93 |
| K1 | before | 07:57:42 | 1.24 → 0.88 | 182 / 18 | 547 / 1 159 | **859** | 814 | 136 | 233 | 26.5 | 146 | 46 / 157 |
| K2 | after | 07:58:30 | 0.88 → 1.15 | 176 / 24 | 424 / 804 | **504** | 464 | 98 | 209 | 21.4 | 122 | 26 / 50 |
| K3 | before | 07:59:25 | 0.97 → 1.19 | 180 / 20 | 649 / 1 069 | **769** | 722 | 133 | 222 | 25.4 | 141 | 47 / 130 |
| K4 | after | 08:00:26 | 0.93 → 1.51 | 178 / 22 | 435 / 819 | **519** | 486 | 104 | 266 | 21.5 | 121 | 26 / 49 |
| K5 | before | 08:01:41 | 0.92 → 1.08 | 189 / 11 | 669 / 1 170 | **870** | 758 | 134 | 230 | 25.2 | 133 | 49 / 111 |
| K6 | after | 08:02:40 | 0.92 → 1.19 | 181 / 19 | 428 / 733 | **433** | 404 | 92 | 175 | 21.1 | 117 | 25 / 81 |
| K7 | after | 08:05:46 | 0.30 → 1.08 | 179 / 21 | 435 / 919 | **619** | 613 | 95 | 291 | 21.8 | 122 | 27 / 62 |
| K8 | after | 08:07:22 | 0.83 → 1.26 | 185 / 15 | 423 / 826 | **526** | 505 | 89 | 196 | 22.3 | 121 | 26 / 83 |
| U1 | after | 07:29:11 | 3.05 → 1.77 | 179 / 21 | 423 / 831 | **531** | 493 | 92 | 199 | – | – | 26 / 51 |
| U2 | after | 07:29:57 | 1.77 → 1.30 | 182 / 18 | 420 / 756 | **456** | 428 | 92 | 169 | – | – | 25 / 46 |
| Y1 | after, `--max-semi-space-size=32` | 08:06:37 | 0.99 → 0.83 | 179 / 21 | 431 / 809 | **509** | 471 | 90 | 174 | 20.3 | 113 | 25 / 70 |
| Y2 | after, `--max-semi-space-size=32` | 08:08:23 | 0.98 → 0.87 | 186 / 14 | 408 / 736 | **436** | 403 | 80 | 175 | 19.3 | 104 | 23 / 48 |
| D1 | before, one visitor | 08:10:16 | 0.47 → 0.60 | 50 / 0 | 421 / 454 | **154** | 147 | 27 | 58 | 8.9 | 178 | 31 / 55 |
| D2 | after, one visitor | 08:11:05 | 0.60 → 0.64 | 50 / 0 | 391 / 417 | **117** | 111 | 23 | 50 | 7.0 | 140 | 18 / 41 |
| R1 | after, with the review's changes | 11:23:00 | 1.37 → 1.41 | 180 / 20 | 431 / 811 | **511** | 458 | 87 | 196 | – | – | 26 / 60 |

The API's RSS was 252–258 MiB after start and at most 296 MiB in every run but Y1 and Y2, which started at 293–300 MiB and peaked at 330–337 MiB. The offer insert kept its time (p50 21–22 ms alone, D1 and D2). The profile of the after build (inspector, the same options, 17.3 s of busy CPU) is the second column below:

| Where | Before: busy CPU, share | After: busy CPU, share |
|---|---|---|
| The `supplier_requests` copy | 4.54 s, 20.7 % | 1.29 s, 7.5 % (the redactor 0.73 s; the JSON text of the whole body for `bytes` 0.45 s) |
| Facets, highlights, best score | 2.84 s, 13.0 % | 0.60 s, 3.5 % |
| `decimal.js` | 2.53 s, 11.6 % | 0.83 s, 4.8 % (now mostly the pricing engine) |
| The driver: Kysely and `pg` (every query and the 250-row insert) | 2.42 s, 11.0 % | 2.69 s, 15.6 % |
| Garbage collection | 1.95 s, 8.9 % | 1.63 s, 9.4 % |
| The pricing engine | 0.75 s, 3.4 % | 0.83 s, 4.8 % |
| Logging | 0.60 s, 2.7 % | 0.65 s, 3.8 % |
| Offer parsing | 0.50 s, 2.3 % | 0.46 s, 2.7 % |
| New ids | 0.47 s, 2.2 % | 0.48 s, 2.8 % |
| Parsing the Amadeus answer | 0.37 s, 1.7 % | 0.33 s, 1.9 % |

### What the runs show

1. **A search costs the API about 30 ms less.** Alone (D1 → D2), the `flights.search` time without the Amadeus call fell from 114 to 84 ms at p50 (147 to 111 ms at p95), and the API's CPU per journey from 178 to 140 ms. At 10 visitors the API's CPU per completed journey fell from 133–146 ms to 117–122 ms (means 140 and 120 ms, −14 %; the API's CPU per run −16 %), and the event-loop delay p99 from 42–49 ms to 25–27 ms.
2. **The p95 at 10 visitors fell by about 300 ms but is not reliably below the budget.** Without the stub delay it was 706–870 ms before (K0, K1, K3, K5) and 433–619 ms after (K2, K4, K6–K8, U1, U2; median 519 ms). Two of these seven runs were within the 500 ms budget, so the Verify command exits 1 in most runs. The review's run R1 gave 511 ms. As in §2 item 1, the bursts after a `429` set the p95: ten searches then share the event loop.
3. **Why not below 500 ms.** What is left of a search's CPU is spread over code these three files do not hold, with no share above 16 % (the table above): the driver for the 30 or so queries of a journey and the 250-row insert, garbage collection, the pricing engine, logging, new ids and the parsing of the answer. Removing the last part of the stored copy (the JSON text of the whole body that gives `bytes`, 2.6 %) would not change that.
4. **A larger young generation helps.** With `--max-semi-space-size=32` (Y1, Y2) the API spent 7–14 % less CPU per journey than K7 and K8 next to them (113 against 122 ms and 104 against 121 ms; garbage collection is 9 % of the CPU), and the p95 was 509 and 436 ms. The RSS grew by about 40 MiB, to a peak of 337 MiB of the unit's `MemoryMax` of 768 MiB.

**Decision needed (OBE-092 records it; the owner decides).** To meet the 500 ms p95 at 10 visitors with 250-offer answers reliably, in this order:

- **(a)** Start the OTA API with `--max-semi-space-size=32` (`deploy/systemd/velexis-ota-api.service`, and `search-load.mjs`, which starts the API as the VM does), then run the Verify command again. It changes no behaviour and costs about 40 MiB; OBE-088 checks it against the VM's memory budget.
- **(b)** If (a) is not enough: a lower default `maxResults` (for example 150). The API's time grows with the offers of an answer (§2 item 2), but a storefront then shows fewer offers.
- **(c)** Otherwise a second API process behind Caddy (twice the API's memory) or a worker thread for pricing, facets and the insert of a search.

*2026-11-06 (lead decision (11h)).* The owner took (a): the OTA API starts with `--max-semi-space-size=32` since FIX-W46-SHARED (Step 4). It is not enough on its own, so (b) is next: OBE-096.

*2026-11-10 (lead decision (13d)).* (b): the default number of offers per search is the largest measured number that meets the 500 ms p95 in three runs of three, and a storefront can still set up to 250. OBE-096 measured it: 175 (§5). (c) is not needed for the budget on a quiet machine; §5 item 3 says when to come back to it.

*2026-11-11 (OBE-098, lead decision (15j)).* A storefront sets its offers per search, up to 250, with `console.settings.storefront.update` (`consoleUpdateStorefrontSettings`): its section `search.maxResults`, a whole number from 1 to 250, or `null` for the default (150 since lead decision (15i), §5). `console.settings.storefront.get` answers it. The value is stored in `storefront_settings.search_defaults` and the storefront's next search asks Amadeus for it ([api-changes part 2 §2.3](api-changes-console-and-internal.md#23-storefront-settings-storefront_settings)); the OTA admin's screen for it is OAD-021. More offers cost every search of that storefront the CPU and time measured here and in §5.

### Step 4: a larger young generation (FIX-W46-SHARED, 10 November 2026)

Lead decision (11h) of 2026-11-06 carried out (a): `deploy/systemd/velexis-ota-api.service` starts the API with `NODE_OPTIONS=--max-old-space-size=640 --max-semi-space-size=32` (32 MiB per semi-space instead of V8's default of 16 MiB for this heap; the old generation keeps its 640 MiB, and V8's heap limit grows from 688 to 736 MiB, under the unit's `MemoryMax` of 768 MiB), and `search-load.mjs` starts it the same way. The runs below compare the two start commands on the same build.

| Item | Value |
|---|---|
| Code | The API built from `6d8ab821b324` (the integration branch head this fix started from); no source file of the API changed. **Before:** `--max-old-space-size=640` (the unit and `search-load.mjs` of `6d8ab821b324`). **After:** `--max-old-space-size=640 --max-semi-space-size=32` (this fix). The script prints `6d8ab821b324+changes` for both. As in Step 3, a copy of the script (not committed) also recorded the API process's CPU time over the measured phase (`process.cpuUsage()`, user and system); the API ran unchanged. |
| Machine | 4 vCPUs (`nproc` 4; Intel Xeon @ 2.10 GHz), 15.7 GiB RAM, Linux 6.18.44 x64, Node 22.23.4, PostgreSQL 16.15, Redis 7.0.15 (a private instance on its own port). The machine was replaced on 2026-11-06, so these runs compare only with each other. The six runs held the machine-wide end-to-end lock, ran back to back and alternated the two start commands; the machine was idle at the first (1-minute load average 0.02) and other agents' builds started during the fourth. |
| API, Amadeus, tenants, visitors | As in §2, with `--visitors 10 --searches 200 --offers 250` (the Verify command of OBE-092). |

| Run | Start command | Started (UTC) | Load avg start → end | Journeys completed / refused | search p50 / p95 | **search p95 −delay** | search p95 −Amadeus | listResults p95 | price p95 −delay | API CPU (s) | CPU per journey (ms) | RSS after start / peak (MiB) | Event-loop delay p99 / max |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| S1 | before | 10:04:48 | 0.02 → 0.39 | 174 / 26 | 438 / 817 | **517** | 486 | 107 | 202 | 21.1 | 121 | 260 / 294 | 26 / 61 |
| S2 | after | 10:05:33 | 0.39 → 0.60 | 179 / 21 | 424 / 775 | **475** | 443 | 80 | 165 | 20.1 | 112 | 306 / 343 | 25 / 71 |
| S3 | before | 10:06:19 | 0.60 → 0.70 | 174 / 26 | 436 / 807 | **507** | 479 | 107 | 179 | 20.6 | 118 | 259 / 299 | 28 / 46 |
| S4 | after | 10:07:03 | 0.70 → 1.47 | 180 / 20 | 433 / 807 | **507** | 473 | 71 | 143 | 19.5 | 108 | 309 / 343 | 26 / 99 |
| S5 | before | 10:07:48 | 1.47 → 2.08 | 173 / 27 | 449 / 799 | **499** | 466 | 75 | 194 | 20.4 | 118 | 259 / 293 | 31 / 78 |
| S6 | after | 10:08:33 | 2.08 → 1.45 | 189 / 11 | 424 / 835 | **535** | 457 | 92 | 182 | 20.1 | 106 | 299 / 336 | 25 / 45 |

Every run had 0 unexpected answers. The offer insert kept its time (p50 25–29 ms in every run).

**What the runs show.**

1. **CPU: about 9 % less per journey.** 106–112 ms after against 118–121 ms before (means 109 and 119 ms), with fewer refused journeys in the same phase; the event-loop delay p99 fell from 26–31 ms to 25–26 ms. This confirms Y1 and Y2 of Step 3.
2. **RSS: about 45 MiB more.** 299–309 MiB after start and a peak of 336–343 MiB, against 259–260 and 293–299 MiB before: less than half of the unit's `MemoryMax` of 768 MiB, and inside the API's line of the VM's memory budget ([architecture §3](../../docs/mvp/architecture.md#3-hosts-ports-and-the-vm)). OBE-088 checks it under mixed traffic.
3. **The 500 ms p95 is still not met reliably.** Without the stub delay the p95 was 475, 507 and 535 ms after (one run of three within the budget) and 517, 507 and 499 ms before (also one of three); the medians are equal (507 ms). The p95 comes from the bursts after a `429` (§2 item 1, Step 3 item 2): ten searches then share the event loop, and a run that refuses fewer journeys (S6: 11) has more of them. A young generation of 32 MiB per semi-space takes about 10 ms of CPU off a journey, which the bursts do not show.
4. **Kept.** The flag changes no behaviour and costs 45 MiB, and the CPU it saves is real, so the unit keeps it. The next step of the decision above, (b) a lower default `maxResults`, is task **OBE-096**; (c) stays the fallback.

*Note (2026-11-18, OBE-103; [ADR-0029](../../docs/mvp/adr/0029-nodejs-24-runtime.md) item 5).* The 16 MiB per semi-space this step calls V8's default for this heap was Node 22's default outside a memory limit, where these runs ran: the load test starts the API as a plain process on the agents' machine, without the unit's cgroup. Node sizes the young generation from the memory limit it sees, so under the unit's `MemoryMax` of 768 MiB it picks its own value: with `--max-old-space-size=640` alone, 4 MiB on Node 22.23.4 (V8's heap limit 652 MiB) and 16 MiB on Node 24.22.3 (688 MiB), as the study of ADR-0029 measured under a cgroup limit. Since X-050 every unit pins its young generation in its `NODE_OPTIONS`, so the VM no longer depends on that choice; the OTA API keeps the 32 MiB of this step (lead decision (11h)), and the load tests start it with the unit's own flags. §10 measures both runtimes with them.

## 5. Fewer offers per search by default (OBE-096, 10 November 2026)

Lead decision (13d) of 2026-11-10, which the owner approved, took the place of the owner's pick in OBE-096's step 3: a storefront without a `maxResults` of its own asks Amadeus for the largest number of offers per search that the runs below measured within the 500 ms p95 of `flights.search` without the stub delay, at 10 visitors, in three runs of three. A storefront can still set up to 250 in its search defaults (with `console.settings.storefront.update`, `search.maxResults`, since OBE-098: §4), and 250 stays the bound of what a search stores ([OADR-0002](adr/0002-offer-and-priced-offer-caching.md) point 1).

### Set-up

| Item | Value |
|---|---|
| Code | **Step 2:** the API built from `f8c3c8bb45ef`, the integration branch head this task started from. That API asks Amadeus for 250 offers per search. The runs used this task's `search-load.mjs`, so the script prints `f8c3c8bb45ef+changes`. **Step 4:** the same build with this task's `offers.mapper.ts`, which asks for 175. |
| Machine | 4 vCPUs (`nproc` 4; Intel Xeon @ 2.10 GHz), 15.7 GiB RAM, Linux 6.18.44 x64, Node 22.23.4, PostgreSQL 16.15, Redis 7.0.15 (a private instance on its own port). The machine is shared with other agents' builds and test suites. |
| The lock and the load | Every run held the machine-wide end-to-end lock. The Q and V runs started only once the 1-minute load average was below 1.0, as OBE-092's paired runs did; they waited for that without holding the lock. The R runs ran back to back while another agent's integration suite ran on the same machine (1-minute load average 1.3 to 2.7). |
| API, Amadeus, tenants, visitors | As in §2, with `--visitors 10 --searches 200` and `--offers` 250, 200, 175, 150, 125 or 100. The proxy answers no more offers than a search asks for (Step 1). In Step 2 the API asked for 250, so every answer had the `--offers` offers. |
| CPU time | The script's preload now reads the API process's CPU time over the measured phase (`process.cpuUsage()`, user and system). Steps 3 and 4 of §4 took it from a copy of the script that was not committed. "CPU per journey" divides it by the completed journeys, as there. |

### Step 1: the proxy answers no more offers than asked for

Before this task, `search-load.mjs` already cut a stretched answer to the search's `max` or `maxFlightOffers`. It did not cut the stub's own 5 offers (`--offers 0`), and it read a missing or malformed value as no limit.

- **The bound.** The proxy now answers a search with at most the offers it asked for, as Amadeus does: `max` of a GET search, `searchCriteria.maxFlightOffers` of a POST search. When the search names neither, or a value Amadeus would refuse, the bound is 250, Amadeus's most and its default.
- **The report.** It gives the offers the searches asked for and the offers the proxy answered (p50 and maximum). An answer with more offers than asked for counts as an unexpected answer, so the run exits 1.
- **The runs.** In every run below that count was 0. Every answer had the smaller of `--offers` and what the search asked for.

### Step 2: the runs

Every run has `--visitors 10 --searches 200` and 0 unexpected answers. A run's name is its round and its offers per answer. "−delay" subtracts the 300 ms stub delay; "−Amadeus" subtracts the search row's `duration_ms`.

| Run | Offers per answer | Started (UTC) | Load avg start → end | Journeys completed / refused | search p50 / p95 | **search p95 −delay** | search p95 −Amadeus | listResults p95 | price p95 −delay | API CPU (s) | CPU per journey (ms) | RSS after start / peak (MiB) | Event-loop delay p99 / max |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Q1-250 | 250 | 20:18:30 | 0.99 → 1.43 | 180 / 20 | 430 / 805 | **505** | 440 | 81 | 165 | 20.8 | 115 | 296 / 333 | 25 / 63 |
| Q2-250 | 250 | 20:27:51 | 0.93 → 1.49 | 185 / 15 | 435 / 818 | **518** | 483 | 90 | 177 | 21.1 | 114 | 305 / 342 | 26 / 94 |
| Q3-250 | 250 | 20:34:32 | 0.98 → 0.86 | 179 / 21 | 431 / 788 | **488** | 456 | 88 | 179 | 20.0 | 112 | 295 / 335 | 26 / 46 |
| Q1-200 | 200 | 20:19:47 | 0.93 → 1.00 | 186 / 14 | 403 / 814 | **514** | 463 | 75 | 162 | 19.0 | 102 | 308 / 342 | 21 / 63 |
| Q2-200 | 200 | 20:26:59 | 0.85 → 1.01 | 187 / 13 | 418 / 808 | **508** | 471 | 81 | 176 | 19.9 | 106 | 308 / 342 | 24 / 53 |
| Q3-200 | 200 | 20:36:04 | 0.88 → 0.67 | 179 / 21 | 403 / 777 | **477** | 441 | 85 | 186 | 19.0 | 106 | 307 / 344 | 22 / 44 |
| Q1-175 | 175 | 20:20:38 | 0.92 → 0.72 | 185 / 15 | 409 / 764 | **464** | 451 | 89 | 180 | 19.1 | 103 | 297 / 329 | 20 / 59 |
| Q2-175 | 175 | 20:26:13 | 0.97 → 0.85 | 184 / 16 | 394 / 753 | **453** | 423 | 81 | 211 | 18.8 | 102 | 296 / 329 | 20 / 71 |
| Q3-175 | 175 | 20:29:04 | 0.98 → 1.32 | 187 / 13 | 399 / 757 | **457** | 411 | 76 | 174 | 18.2 | 97 | 306 / 339 | 20 / 56 |
| Q1-150 | 150 | 20:21:25 | 0.72 → 0.52 | 183 / 17 | 393 / 748 | **448** | 425 | 84 | 196 | 17.2 | 94 | 307 / 340 | 19 / 40 |
| Q2-150 | 150 | 20:25:26 | 0.95 → 0.97 | 188 / 12 | 392 / 713 | **413** | 394 | 79 | 166 | 18.4 | 98 | 299 / 331 | 18 / 60 |
| Q3-150 | 150 | 20:36:51 | 0.67 → 1.05 | 183 / 17 | 401 / 765 | **465** | 443 | 93 | 183 | 18.2 | 99 | 305 / 339 | 19 / 52 |
| Q1-125 | 125 | 20:22:11 | 0.52 → 0.85 | 186 / 14 | 387 / 655 | **355** | 347 | 75 | 149 | 16.0 | 86 | 309 / 336 | 16 / 43 |
| Q2-125 | 125 | 20:24:30 | 0.65 → 1.13 | 178 / 22 | 394 / 669 | **369** | 356 | 84 | 182 | 16.3 | 92 | 309 / 336 | 17 / 34 |
| Q3-125 | 125 | 20:33:46 | 0.98 → 0.98 | 183 / 17 | 393 / 698 | **398** | 369 | 90 | 231 | 16.9 | 93 | 298 / 329 | 18 / 35 |
| Q1-100 | 100 | 20:22:58 | 0.86 → 0.85 | 179 / 21 | 385 / 629 | **329** | 309 | 82 | 180 | 15.2 | 85 | 297 / 324 | 15 / 32 |
| Q2-100 | 100 | 20:23:44 | 0.85 → 0.65 | 186 / 14 | 381 / 684 | **384** | 366 | 83 | 165 | 15.9 | 86 | 295 / 322 | 16 / 37 |
| Q3-100 | 100 | 20:35:18 | 0.86 → 0.87 | 181 / 19 | 388 / 737 | **437** | 411 | 91 | 206 | 16.6 | 92 | 297 / 323 | 17 / 45 |
| R1-250 | 250 | 20:01:14 | 1.30 → 1.76 | 180 / 20 | 427 / 904 | **604** | 535 | 90 | 162 | 19.3 | 107 | 301 / 337 | 27 / 58 |
| R2-250 | 250 | 20:06:43 | 2.37 → 2.60 | 181 / 19 | 428 / 821 | **521** | 487 | 101 | 181 | 18.8 | 104 | 298 / 336 | 26 / 68 |
| R3-250 | 250 | 20:09:03 | 1.67 → 2.27 | 177 / 23 | 442 / 968 | **668** | 635 | 100 | 218 | 22.0 | 124 | 300 / 346 | 28 / 93 |
| R1-200 | 200 | 20:02:00 | 1.76 → 2.41 | 180 / 20 | 423 / 880 | **580** | 564 | 85 | 183 | 19.3 | 107 | 303 / 340 | 24 / 59 |
| R2-200 | 200 | 20:05:55 | 2.31 → 2.32 | 180 / 20 | 430 / 904 | **604** | 561 | 96 | 188 | 18.4 | 102 | 301 / 332 | 24 / 86 |
| R3-200 | 200 | 20:07:29 | 2.60 → 2.27 | 177 / 23 | 428 / 878 | **578** | 552 | 91 | 185 | 19.2 | 108 | 302 / 335 | 24 / 81 |
| R1-150 | 150 | 20:02:47 | 2.41 → 2.67 | 182 / 18 | 410 / 730 | **430** | 409 | 73 | 193 | 17.8 | 98 | 300 / 332 | 19 / 54 |
| R2-150 | 150 | 20:05:10 | 1.96 → 2.31 | 174 / 26 | 409 / 827 | **527** | 474 | 77 | 202 | 17.2 | 99 | 300 / 329 | 20 / 91 |
| R3-150 | 150 | 20:09:51 | 2.27 → 2.45 | 175 / 25 | 409 / 733 | **433** | 409 | 77 | 182 | 17.8 | 102 | 298 / 331 | 20 / 36 |
| R1-100 | 100 | 20:03:35 | 2.67 → 2.45 | 186 / 14 | 396 / 723 | **423** | 400 | 84 | 196 | 15.6 | 84 | 298 / 326 | 18 / 46 |
| R2-100 | 100 | 20:04:23 | 2.58 → 1.96 | 184 / 16 | 384 / 668 | **368** | 355 | 79 | 165 | 15.2 | 82 | 301 / 330 | 17 / 31 |
| R3-100 | 100 | 20:08:16 | 2.27 → 1.73 | 185 / 15 | 388 / 650 | **350** | 325 | 73 | 168 | 16.7 | 90 | 300 / 333 | 17 / 36 |

**Per number of offers.** The Q runs, with the R runs in brackets:

| Offers per answer | search p95 −delay | Runs within 500 ms | CPU per journey (ms) | RSS peak (MiB) | Offer insert p50 (ms) |
|---|---|---|---|---|---|
| 250 | 488–518 (521–668) | 1 of 3 (0 of 3) | 112–115 | 333–342 | 26–28 |
| 200 | 477–514 (578–604) | 1 of 3 (0 of 3) | 102–106 | 342–344 | 20–21 |
| **175** | **453–464** | **3 of 3** | 97–103 | 329–339 | 17–19 |
| 150 | 413–465 (430–527) | 3 of 3 (2 of 3) | 94–99 | 331–340 | 15–17 |
| 125 | 355–398 | 3 of 3 | 86–93 | 329–336 | 13–14 |
| 100 | 329–437 (350–423) | 3 of 3 (3 of 3) | 85–92 | 322–324 | 11–12 |

The RSS after start was 295–309 MiB in every run.

### What the runs show

1. **175 offers is the largest number within the budget in three runs of three.** On the quiet machine (Q runs):
   - 175 offers per answer gave 453–464 ms;
   - 200 gave 477–514 ms, one run of three within the budget;
   - 250 gave 488–518 ms, one run of three within, as in Step 4 of §4.

   Every number from 175 down met the budget in its three runs.
2. **The API's CPU per journey falls with the offers.** It falls by about 0.17 ms per offer: from 112–115 ms at 250 offers to 85–92 ms at 100. The offer insert falls from 26–28 ms to 11–12 ms at p50. What is left at 100 offers is the results page, the price and the parts of the search that do not grow with the answer. The RSS hardly changes: its peak was 322–344 MiB, against the unit's `MemoryMax` of 768 MiB.
3. **A busy machine takes the margin away.** The R runs shared the 4 vCPUs with another agent's integration suite (load average 1.3–2.7):
   - only 100 offers met the budget in three runs of three;
   - 150 missed it once (527 ms);
   - 200 and 250 missed it in every run.

   As in §2 item 1, the bursts after a `429` set the p95: ten searches then share the event loop, and a busy machine gives that event loop less CPU. On the VM the API shares its vCPUs with the worker, PostgreSQL, Redis and Caddy. OBE-088 measures that mixed traffic. If it shows the same, the owner can lower the default (`DEFAULT_OFFERS_PER_SEARCH`, one constant), or take decision (c) of §4: a worker thread for the pricing, facets and insert of a search, or a second API process behind Caddy.

### Step 4: the default of 175 offers

**What changed.** `parseSearchDefaults` ([`offers.mapper.ts`](../backend/src/shopping/offers.mapper.ts)) answers `DEFAULT_OFFERS_PER_SEARCH`, 175, when `storefront_settings.search_defaults` has no valid `maxResults`. A valid one, a whole number from 1 to 250, is kept.

- **The cap.** A search's `max` (SIMPLE) and `maxFlightOffers` (ADVANCED) are capped by that limit as before, and `MAX_OFFERS_PER_SEARCH` (250) stays the bound of what a search stores.
- **The hosted storefront.** It sends no `max`, so it now gets up to 175 offers per search, nine results pages of 20.
- **The console.** Its searches read the same settings row, so a console-scope search of an OTA without its own `maxResults` asks for at most 175 offers too, also when it sends a larger `max` or `maxFlightOffers`. The OTA admin's shopping page asks for 50. (Since lead decision (15i) of 2026-11-11 a console-scope search is bounded by 250 instead: see the last part of this section.)
- **More offers.** An OTA that wants more sets `maxResults`, up to 250, in `storefront_settings.search_defaults`. No console screen or operation wrote that column then; since OBE-098 `console.settings.storefront.update` does (`search.maxResults`, 1 to 250 or `null` for the default; §4).
- **The contract.** The OpenAPI document did not change: it says that the storefront limit caps `max` and `maxFlightOffers`. It still names 250 as their default when a search omits them, the value the storefront limit then caps to 175.

**The Verify command.** The task's Verify command ran three times with the default of 175 (V runs), each under the lock and started at a load average below 1.0. The Verify command is the unit tests of `offers.mapper` and `search-load.mjs --visitors 10 --searches 200 --offers 250`. The API asked for 175 offers and the proxy answered 175.

| Run | Offers per answer | Started (UTC) | Load avg start → end | Journeys completed / refused | search p50 / p95 | **search p95 −delay** | search p95 −Amadeus | listResults p95 | price p95 −delay | API CPU (s) | CPU per journey (ms) | RSS after start / peak (MiB) | Event-loop delay p99 / max |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| V1 | 175 | 20:38:23 | 0.84 → 0.98 | 186 / 14 | 405 / 770 | **470** | 433 | 69 | 178 | 18.6 | 100 | 299 / 332 | 21 / 50 |
| V2 | 175 | 20:39:13 | 0.98 → 0.88 | 186 / 14 | 406 / 740 | **440** | 413 | 83 | 163 | 18.4 | 99 | 297 / 328 | 20 / 42 |
| V3 | 175 | 20:40:08 | 0.89 → 0.81 | 177 / 23 | 409 / 744 | **444** | 418 | 83 | 188 | 18.9 | 107 | 299 / 331 | 21 / 44 |

The p95 without the stub delay was 470, 440 and 444 ms: within the budget in three runs of three. The Verify command exited 0 each time, with the 51 unit tests its filter `offers.mapper` selects (`offers.mapper.test.ts` and `priced-offers.mapper.test.ts`) passing. Every search asked for 175 offers and got 175, and no answer had more than asked for. The CPU per journey (99–107 ms), the RSS and the offer insert (p50 18–19 ms) are those of the Q runs of 175.

**The review's re-runs.** The second-agent review ran the Verify command six more times on the committed task (`aa0ca4c387ad`; the script prints `+changes` for the review's test edit, which leaves the API as it was), each under the lock:

- RV1 to RV3 started at a 1-minute load average below 1.0, as the V runs, but after a busy quarter of an hour (5-minute load average 2.3–2.8);
- RW1 to RW3 started once the 1-minute load average was below 1.0 and the 5-minute below 1.5.

| Run | Offers per answer | Started (UTC) | Load avg start → end | Journeys completed / refused | search p50 / p95 | **search p95 −delay** | search p95 −Amadeus | listResults p95 | price p95 −delay | API CPU (s) | CPU per journey (ms) | RSS after start / peak (MiB) | Event-loop delay p99 / max |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| RV1 | 175 | 22:35:16 | 0.95 → 0.96 | 183 / 17 | 391 / 826 | **526** | 482 | 87 | 168 | 17.4 | 95 | 307 / 339 | 19 / 52 |
| RV2 | 175 | 22:36:04 | 0.96 → 1.14 | 183 / 17 | 392 / 765 | **465** | 410 | 76 | 155 | 17.3 | 95 | 305 / 337 | 19 / 43 |
| RV3 | 175 | 22:37:03 | 0.97 → 1.12 | 187 / 13 | 405 / 799 | **499** | 473 | 74 | 158 | 17.1 | 92 | 297 / 328 | 18 / 61 |
| RW1 | 175 | 22:39:37 | 0.18 → 0.77 | 192 / 8 | 397 / 765 | **465** | 450 | 88 | 145 | 18.2 | 95 | 299 / 333 | 19 / 51 |
| RW2 | 175 | 22:40:26 | 0.79 → 1.16 | 185 / 15 | 406 / 756 | **456** | 410 | 81 | 185 | 17.7 | 96 | 297 / 330 | 20 / 52 |
| RW3 | 175 | 22:41:30 | 1.05 → 0.88 | 188 / 12 | 394 / 713 | **413** | 374 | 76 | 180 | 17.7 | 94 | 308 / 339 | 20 / 55 |

RV1 missed the budget at 526 ms, and RV3 met it by 1 ms. The other runs were within it, RW1 to RW3 in three runs of three. So 175 offers met the budget in 8 of the 9 Verify runs, with a margin from 87 ms (RW3) down to 1 ms (RV3). RV1 spent no more CPU per journey than the others (95 ms) and its p90 was 269 ms: as in item 3 above, its p95 came from the bursts after a `429`, which a machine that has just been busy serves more slowly.

### Lead decision (15i) of 2026-11-11: 150 offers by default, 250 for the console

Lead decision (15i) of 2026-11-11, which the owner approved, changed two things of Step 4 (FIX-W48-OTA, no new runs):

- **The default is 150.** `DEFAULT_OFFERS_PER_SEARCH` ([`offers.mapper.ts`](../backend/src/shopping/offers.mapper.ts)) is 150 instead of 175, so a storefront without a `maxResults` of its own asks Amadeus for at most 150 offers per search, eight results pages of 20. The runs above are the reason: 175 met the budget in three runs of three on the quiet machine (Q, V) but by 1 ms in RV3 and not at all in RV1, after a busy quarter of an hour, while 150 met it in three runs of three on the quiet machine (Q1-150 to Q3-150, 413–465 ms) and in two of three on the busy one (R1-150 to R3-150, 430–527 ms), and spends 94–99 ms of CPU per journey against 97–103 ms. A storefront can still set 1 to 250 in its search defaults (`console.settings.storefront.update`, `search.maxResults`, since OBE-098).
- **The console keeps 250.** A console-scope search (the OTA admin, a `console:automation` key) is bounded by `MAX_OFFERS_PER_SEARCH`, 250, and asks for 250 when it names no `max` or `maxFlightOffers`; the storefront limit no longer applies to it (`offersBoundOf`). The OTA admin's shopping page still asks for 50. Customer-scope searches (the hosted storefront and API keys) keep the storefront limit, as Step 4 describes.
- **The contract.** `FlightSearchSimpleRequest.max` and `FlightSearchAdvancedCriteria.maxFlightOffers` name the storefront default (150 unless the search defaults set 1 to 250) and the console's bound of 250 instead of "Default 250" ([change log](../backend/openapi/README.md#6-change-log), FIX-W48-OTA).

OBE-088 measures the VM's mixed traffic with the default of 150; this section's figures stay those of OBE-096.

## 6. Mixed traffic with the worker against the VM's memory budget (OBE-088, 11 November 2026)

OBE-088 ran the API and the worker together, each as its systemd unit starts it, under 30 minutes of mixed traffic on five tenants: storefront searches and prices, checkouts paid by airline card against the stub, and console list calls, while the worker ran the booking sync, ticketing, the reconciliation of a lost answer, documents, e-mails and every scheduler. It measures what [architecture §3](../../docs/mvp/architecture.md#3-hosts-ports-and-the-vm) budgets for the OTA: the RSS of each process against its unit's `MemoryMax`, PostgreSQL connections, Redis memory, and the queue latency per queue, the follow-up of [OADR-0014](adr/0014-per-tenant-workers-and-schedulers.md). The test is [`booking-load.mjs`](../backend/test/load/booking-load.mjs); its README says how it runs and what each figure is.

### Set-up

| Item | Value |
|---|---|
| Code | The API and the worker built from the backend's sources at `ad5e6662e8cd`, the integration branch head this task started from (the task changes no backend source), with one local change that was not committed: `DEFAULT_OFFERS_PER_SEARCH` 150 instead of 175 in `offers.mapper.ts`, lead decision (15i) of 2026-11-11, which FIX-W48-OTA commits. So every storefront search asked Amadeus for 150 offers, and the proxy answered 150. **V2**, the run of record, ran this task's final scripts (it printed `f7177ba8a1b7+changes`: the review's changes to the scripts before they were folded into the task's commit, and the 150). **V1** and **S1** ran the task's first script. Its sync fixture aged `last_synced_at` only, so each scan found only the bookings made since the scan before: a booking claimed by a sync in the last 30 minutes is not due (`BOOKING_SYNC_RETRY_MS`). It counted every process of the database, autovacuum included, as a connection, and it had no Redis breakdown by job name (V1 had none by kind of key either). |
| Machine | 4 vCPUs (`nproc` 4; Intel Xeon @ 2.10 GHz), 15.7 GiB RAM, Linux 6.18.44 x64, Node 22.23.4. PostgreSQL 16.15 with the development defaults (`shared_buffers` 128 MB, `max_connections` 100; the VM has 1.5 GB of shared buffers). Redis 7.0.15, an instance of the runs' own started as the VM's Redis (`maxmemory 512mb`, `noeviction`; the VM runs 7.4). The test and its stub, proxy and SMTP sink ran on the same machine, so their CPU is in the load average. |
| The lock and the load | Every recorded run held the machine-wide end-to-end lock, so no end-to-end suite shared the machine; other agents' builds and tests may have. V2 started once the 1-minute load average was below 3 (it was 14.7 four minutes before, from another agent's `pnpm test`). Each table below names its runs' `nproc` and 1-minute load average (mean and maximum over the phase); the timeline gives them per 5 minutes. |
| API and worker | `APP_ENV` and `NODE_ENV` `production`, `--enable-source-maps`; the API with `--max-old-space-size=640 --max-semi-space-size=32` (pool of 20 connections), the worker with `--max-old-space-size=400` (pool of 10), as `deploy/systemd/velexis-ota-api.service` and `velexis-ota-worker.service` start them. `LOG_LEVEL=info` to a file. The worker sent its e-mails to the test's SMTP sink and wrote its documents to the run's folder. |
| Tenants | `alpha` to `epsilon`, as `search-load.mjs` writes them, with the Velexis Stripe test connection, two staff members each (`agent`, MFA on) and, in the storefront settings, the airline card on for the test environment, an alert address and a booking queue. |
| Traffic | The defaults of `booking-load.mjs`, the tenants in turn, each journey starting at its own fixed rate whatever the answers took: **120 shopper journeys a minute** (search, first results page, price: 2 searches a second with the bookers), **4 booker journeys a minute** (the shopper's three calls, the checkout with traveller, contact, airline-card payment, card fee, completion and the guest's booking: 240 bookings an hour, under the airline card's limit of 60 an hour per tenant), **30 staff journeys a minute** (bookings list and detail, payments list, Amadeus calls list), 1 s between two calls of a journey, the stub holding every answer 300 ms. 1 booking in 4 came back without tickets, and 1 in 25 lost its Create Orders answer (the stub's `timeout`: a 504 after 30 s, the order written). |
| Fixtures | Once a minute the run made every booking with an order look last synchronised, and last claimed by a sync, 7 hours ago (V1 and S1: last synchronised only), so each `bookings.sync_scan` enqueued every such booking, at most 20 `booking.sync` per tenant. It also rewrote each booking without tickets as a card-paid booking whose issuance failed after the capture, so the next `ticketing.scan` enqueued its `ticketing.issue`. The run cannot reach Stripe, and an airline-card booking without tickets goes to the staff, never to the ticketing job; this is the work the card path gives `ota-ticketing` (the test's README, step 6). Both write as `velexis_ota_app` through `tenantTx`. |

### The runs

| Run | Started (UTC) | Options | Load avg 1 min: start → end (mean / max over the phase), `nproc` 4 | Journeys completed / started | Bookings: issued at once / by the worker / reconciled | Exit |
|---|---|---|---|---|---|---|
| **V2** | 14:10:34 | `--tenants 5 --minutes 30` (the Verify command), the final script | 2.76 → 0.22 (1.4 / 6.9) | 4 620 / 4 620 (3 600 shoppers, 120 bookers, 900 staff) | 87 / 29 / 4 | 0 |
| V1 | 03:59:26 | `--tenants 5 --minutes 30`, the first script | 1.57 → 5.27 (1.4 / 6.0) | 4 620 / 4 620 | 87 / 29 / 4 | 0 |
| S1 | 04:32:54 | `--tenants 5 --minutes 10`, the first script | 1.15 → 0.43 (0.6 / 1.4) | 1 540 / 1 540 (1 200, 40, 300) | 29 / 10 / 1 | 0 |

In V2 every answer was an expected one. Two `flights.search` and two `flights.price` calls got a `429 RATE_LIMITED` (V1 and S1 none), all four in the minute of a sync burst (item 2); each was retried after its `Retry-After`, as the SDK does, and then answered. The four lost Create Orders answers were `504 SUPPLIER_TIMEOUT` as asked. No journey was skipped or still running at the end, and none started more than 11 ms after its time (at most 12 were in flight). At the end 124 bookings were ticketed: 120 at once or by the ticketing job, and 4 found by the reconciliation. One waited for the next `ticketing.scan` when the run ended; in V1 none did, and in S1 four. The SMTP sink took 278 e-mails (9.4 MiB). The Amadeus side had 4.1 search and price calls a second on average (6 in the busiest second), 209 `get-order` calls of the sync and the ticketing job's resync (V1: 152), and 28 Flight Order Issue calls.

**Latency of the expected answers (V2, ms; `nproc` 4, load average 1.4 mean, 6.9 max).** Client-side, from sending to the last byte; the stub holds every Amadeus answer 300 ms. The last column is V1's p95 (load average 1.4 mean, 6.0 max).

| Operation | Count | p50 | p95 | p99 | max | V1 p95 |
|---|---|---|---|---|---|---|
| `flights.search` | 3 720 | 386 | **419** | 483 | 1 487 | 394 |
| `flights.search` without the stub delay | 3 720 | 86 | **119** | 183 | 1 187 | 94 |
| `flights.listResults` | 3 720 | 17 | 28 | 41 | 153 | 23 |
| `flights.price` | 3 720 | 344 | 366 | 429 | 1 154 | 354 |
| `checkout.create` | 120 | 26 | 37 | 49 | 294 | 34 |
| `checkout.setTravelers` | 120 | 21 | 30 | 65 | 107 | 26 |
| `checkout.setContacts` | 120 | 19 | 27 | 32 | 80 | 20 |
| `checkout.createPayment` | 120 | 40 | 58 | 64 | 126 | 42 |
| `checkout.updatePayment` (card fee: Flight Offers Price) | 120 | 341 | 365 | 415 | 637 | 351 |
| `checkout.get` | 120 | 15 | 24 | 45 | 45 | 24 |
| `checkout.completeWithAirlineCard` | 116 | 424 | **493** | 522 | 575 | 445 |
| `checkout.completeWithAirlineCard`, lost answer (`504` as asked) | 4 | 30 387 | 30 392 | 30 392 | 30 392 | 30 361 |
| `bookings.get` (the guest's cookie) | 116 | 24 | 44 | 62 | 77 | 37 |
| `console.bookings.list` | 900 | 12 | 19 | 28 | 42 | 15 |
| `console.bookings.get` | 900 | 30 | 42 | 61 | 133 | 33 |
| `console.payments.list` | 900 | 14 | 32 | 52 | 97 | 18 |
| `console.supplierRequests.list` | 900 | 10 | 28 | 41 | 94 | 14 |
| `console.auth.refresh` | 20 | 12 | 19 | 21 | 21 | 15 |

The three answers above 1 s came in the first minute of the phase. The p95 was highest in the 15th to 20th minute, when the load average reached 6.9 (timeline below).

**Processes, connections and Redis (`nproc` 4; load average V2 1.4 mean, 6.9 max; V1 1.4, 6.0).** RSS at the start of the phase (after the warm-up) → peak → end of the phase, sampled every 5 s and by each process's own peak.

| Figure | V2 | V1 | Budget |
|---|---|---|---|
| API RSS (MiB) | 329 → **347** → 205 | 323 → 341 → 206 | `MemoryMax` 768: peak 45 % |
| API CPU, share of one core | 22.5 % (406 s) | 18.6 % (336 s) | — |
| API heap used, peak (MiB) | 160 | 148 | V8 limit 736 |
| API event-loop delay p99 / max (ms) | 18 / 112 | 16 / 101 | — |
| Worker RSS (MiB) | 185 → **211** → 174 | 183 → 213 → 155 | `MemoryMax` 512: peak 41 % |
| Worker CPU, share of one core | 3.9 % (69 s) | 3.4 % (61 s) | — |
| Worker heap used, peak (MiB) | 96 | 96 | V8 limit 400 + young generation |
| Worker event-loop delay p99 / max (ms) | 12 / 223 | 11 / 144 | — |
| Client connections to the database, most at once | 14. The most per application, at different times: API 7, worker 9, worker health 1, the run's fixture 1 (its sampling connection not counted) | 17, every process counted: API 10, worker 9, worker health 1, fixture 1, and 1 of PostgreSQL's own processes without a name (autovacuum) | pools API 20, worker 10; `max_connections` 100 |
| Pool waits p95 / max (ms) | API 0.1 / 32; worker 13 / 282 (at most 5 waiting) | API 0.1 / 30; worker 11 / 134 (4) | — |
| Redis used memory (MiB) | 2.6 → 6.4 → 6.3; RSS peak 12.7 | 2.3 → 5.7 → 5.8; RSS peak 11.7 | `maxmemory` 512 |
| Redis keys of the run, end | 2 199 | 2 023 | — |

**Queue latency (V2; `nproc` 4, load average 1.4 mean, 6.9 max).** From the moment a job was due (added, or its delay over) to the start of its first attempt; every job the worker took during the phase. No attempt failed and no job was retried. The health columns are the worker's own `/health/ready`, sampled every 5 s. The last column is V1's longest wait.

| Queue (concurrency) | Jobs | Wait p50 / p95 / max (ms) | Run p95 / max (ms) | Health: waiting max, oldest wait max (s) | V1 wait max (ms) |
|---|---|---|---|---|---|
| `ota-ticketing` (2): `ticketing.issue` | 28 | 656 / 1 606 / **1 829** | 1 006 / 1 179 | 0, 0 | 1 560 (29 jobs) |
| `ota-bookings` (4): `booking.sync` | 221 | 3 018 / 6 078 / **6 770** | 519 / 714 | 55, 3 | 3 423 (133 jobs) |
| `ota-bookings` (4): `booking.reconcile` | 6 | 3 / 23 / 23 | 796 / 796 | (with the sync) | 59 |
| `ota-notifications` (4): `notify` | 422 | 2 / 91 / 308 | 223 / 328 | 0, 0 | 184 |
| `ota-documents` (2): `document.render` | 267 | 2 / 68 / 352 | 281 / 460 | 0, 0 | 174 |
| `ota-maintenance` (2): the 11 schedules' fan-outs and per-tenant jobs | 672 | 33 / 144 / 275 | 21 / 73 | 0, 0 | 164 |
| `ota-payments`, `ota-stripe-events`, `ota-tenant-ops` | 0 | — | — | 0, 0 | — |

The sync's three scans of V2 enqueued about 40, 80 and 100 `booking.sync` jobs at once (in the 9th, 19th and 29th minute: the bookings made by then, at most 20 per tenant, so the last scan enqueued its most). The health report saw 17, 55 and 46 of them waiting. V1's scans enqueued about 44 each: only the bookings made since the scan before, because its fixture left the sync's 30-minute claim in place.

**Timeline (V2).** Per 5 minutes: the journeys completed that started in the window, the p95 of the main operations (ms), the most RSS (MiB), client connections and Redis memory (MiB), the longest wait of the main queues (ms), and the 1-minute load average (mean / max; `nproc` 4).

| Minutes | Journeys | Search p95 | Price p95 | Completion p95 | Console list p95 | API RSS | Worker RSS | Conns | Redis | `ota-ticketing` | `ota-bookings` | `ota-notifications` | `ota-documents` | `ota-maintenance` | Load avg |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0–5 | 770 | 408 | 359 | 473 | 18 | 338 | 193 | 14 | 3.3 | 746 | – | 308 | 237 | 189 | 0.9 / 2.3 |
| 5–10 | 770 | 412 | 362 | 522 | 19 | 341 | 205 | 14 | 4.0 | 1 573 | 3 571 | 117 | 283 | 123 | 0.4 / 0.9 |
| 10–15 | 770 | 411 | 360 | 458 | 18 | 342 | 207 | 11 | 4.5 | 1 422 | 23 | 101 | 169 | 129 | 1.6 / 5.1 |
| 15–20 | 770 | 461 | 409 | 495 | 25 | 343 | 211 | 14 | 5.1 | 1 829 | 6 770 | 162 | 352 | 275 | 3.1 / 6.9 |
| 20–25 | 770 | 413 | 361 | 454 | 19 | 343 | 207 | 10 | 5.6 | 1 606 | – | 99 | 255 | 107 | 1.8 / 6.3 |
| 25–30 | 770 | 413 | 359 | 449 | 18 | 344 | 204 | 14 | 6.3 | 848 | 6 082 | 102 | 14 | 104 | 0.4 / 1.0 |

The minutes after the 30th (the journeys still in flight, 2.5 s) are in the totals above, not in this table.

**What the tables grew by (V2, all five tenants; `nproc` 4, load average 1.4 mean, 6.9 max).** After the 30 minutes the database had grown from 37 to 1 422 MiB, and the worker had stored 277 documents (6.5 MiB). V1 gave the same figures within 1 %.

| Table | Rows at the end | Grew by (MiB) | Per search | Kept |
|---|---|---|---|---|
| `flight_offers` | 558 600 | 1 268 | 0.34 MiB (150 offers) | the offer lifetime (30 min), purged every 15 min |
| `supplier_requests` | 7 949 | 45 | 12 KiB | 90 days |
| `idempotency_keys` | 7 865 | 37 | 10 KiB | 24 hours |
| `priced_offers` | 3 730 | 19 | 5 KiB | with their search |
| `flight_searches` | 3 726 | 10 | 3 KiB | with their offers |
| `bookings` and their children, `notifications`, `payments` | 125 bookings | about 4 | — | the financial records: never purged |

**Redis by kind of key (V2, `MEMORY USAGE` of every key of the run at the end).** 1 647 BullMQ job hashes held 2.2 MiB, **1 399 bytes a job** on average (S1: 1 383). By job name, the per-tenant jobs of the schedules and their fan-outs held 1 304 to 1 400 bytes each, `notify` 1 256, `booking.sync` 1 518 and `document.render` 1 610. The queues' events streams held 1.0 MiB (BullMQ caps each at about 10 000 events), the queues' other keys 0.3 MiB, and the application's keys (caches, tokens, limits, all with a TTL) almost nothing. The worker completed 54 jobs a minute, most of them the schedulers': 31 per tenant in 30 minutes for each schedule that runs every minute. A day of completed jobs at that rate holds about 103 MiB.

### What the runs show

1. **Memory: both processes stay well within their `MemoryMax`.** The API peaked at 347 MiB, 45 % of its 768 MiB, and the worker at 211 MiB, 41 % of its 512 MiB (V1: 341 and 213 MiB). Neither grew over the 30 minutes: the API's RSS stayed within 338–344 MiB in every 5 minutes, and the worker's within 193–211 MiB, with its documents rendered and its e-mails sent. The heaps used at most 160 MiB (API) and 96 MiB (worker). The API line of architecture §3 holds, and the worker's leaves room for more tenants' jobs.
2. **Queue latency: no booking-critical job waited longer than 6.8 s, and no queue held another back, so the worker stays one process.** The longest wait of an `ota-ticketing` job was 1.8 s (V1: 1.6 s), and of an `ota-bookings` job 6.8 s (V1: 3.4 s), against the 60 s of the plan. These waits come from each queue's own bursts, not from another queue. A `ticketing.scan` enqueues every due booking of its tenant at once for the queue's 2 workers. A `bookings.sync_scan` enqueues up to 20 bookings per tenant for the queue's 4 workers: in V2, 100 at once with five tenants, which they worked through in about 6 s (6.1 s, load average 0.4), and 80 in 6.8 s while the load average reached 6.9. A `booking.reconcile` shares `ota-bookings` with the sync and waits behind a burst: in V2 at most 23 ms, as no reconciliation fell into one. Meanwhile `ota-notifications`, `ota-documents` and `ota-maintenance` kept their longest waits at 352 ms or less in every 5 minutes, also while a sync burst ran. The OADR-0014 follow-up's split into booking-critical and housekeeping processes is therefore not needed. The on-VM check's 10-minute threshold is far away.

   The sync's wait grows with the jobs one scan enqueues, divided among the queue's 4 workers, each taking its Amadeus call's time (the stub's 300 ms here). A tenant has 20 bookings due at one scan only with about 720 active bookings with an order (each is due every 6 hours, so every 36th scan). At these volumes the 60 s budget is far away.

   The sync's calls take their tokens from the same Amadeus buckets as the storefront's searches and prices: the tenant's (5 a second, burst 10) and the shared account's (20 a second for every OTA on it; [OADR-0001](adr/0001-amadeus-client-design.md) point 6). The four `429 RATE_LIMITED` answers of V2 came in the 19th and 29th minute, the minutes of the two largest sync bursts, while 4 workers sent up to about 12 order reads a second (about 330 ms each) on top of the storefront's 4 calls a second. The SDK's retry after `Retry-After` hid them from the shoppers. With more OTAs on the shared account, a burst of the background sync takes a larger share of the account's 20 calls a second from every OTA's shoppers. This needs no task at the tested load, but it is a decision for the lead (whether the sync, which can wait, should keep part of the buckets free for shopping). **Decided (2026-11-11, lead decision (17g), approved by the owner): follow-up task OBE-102** (§9): the background sync keeps a share of the tenant's and the shared account's buckets free for shopping, proposed in a dated revision of OADR-0001 point 6 and measured with `booking-load.mjs`. **Done (§8):** since the revision of 2026-11-12 the sync's order read leaves half of each burst to the calls a person waits for, and waits for its token inside the job.
3. **Connections: 14 at most, but the worker's pool is nearly full during the bursts.** The API used 7 of its 20 connections (V1: 10) and the worker 9 of its 10, against `max_connections` 100 and the ~50 pooled of [deployment §14](../../docs/mvp/deployment-single-vm.md#14-capacity-limits-of-one-vm). The queues' concurrencies add up to 24 against the worker's pool of 10. A job holds a connection only for its transactions, never during an Amadeus call. So the jobs waited for a connection at most 282 ms (5 waiting at most) while a sync burst, documents and e-mails ran together (V1: 134 ms). That is harmless here, and the first place to look if the worker's queues slow down with more tenants. No task; [OADR-0014](adr/0014-per-tenant-workers-and-schedulers.md) point 3 records it in a dated note (lead decision (17h) of 2026-11-11).
4. **Redis: 6 MiB after 30 minutes, but the completed jobs grow with the tenants.** Every job the worker completes stays in Redis for a day (`KEEP_COMPLETED_JOBS`, ADR-0009 item 7), at 1 304 to 1 400 bytes for the schedules' jobs (V2). The schedulers alone give each active tenant about 5 260 jobs a day (three schedules every minute, two every 5 minutes, and the rest): about 7 MiB a day. Their own fan-out jobs add another 7 MiB, and the run's traffic (e-mails, documents, the sync, ticketing) about 61 MiB a day at its rate. So Redis's `maxmemory` of 512 MiB, with `noeviction`, holds the completed jobs of about 60 active tenants, not the ~300 tenants of deployment §14. Past that, Redis refuses writes and BullMQ cannot add jobs. Five tenants need about 100 MiB. **Follow-up task OBE-101** (§9) bounds what the completed jobs keep, before the tenants grow; it needs a dated revision of ADR-0009 item 7. **Done (§7):** since 2026-11-11 the completed jobs of `ota-maintenance` are kept an hour, about 0.3 MiB per active tenant.
5. **Disk and PostgreSQL: §2 item 4's tables fit the VM at MVP volumes.** A search with 150 offers stores 0.34 MiB of offers, which stay at most 45 minutes (lifetime and purge). It also stores 12 KiB of `supplier_requests`, kept 90 days, and 10 KiB of `idempotency_keys`, kept a day. With the 160 GB disk and its 70 % resize rule:
   - `supplier_requests` hold about 1.05 GiB for every 1 000 search journeys a day, over their 90 days (§2 item 4 gave 1.1 GiB). 20 000 journeys a day keep 21 GiB. The run's rate kept up for a whole day (about 179 000 journeys) would need about 190 GiB, more than the disk.
   - The live offers are about 0.34 MiB × the searches of the last 45 minutes: 1.9 GiB at the run's 2 searches a second. That is more than the VM's 1.5 GB of shared buffers, so at that rate the results pages and prices of older searches read from the disk cache. 1 search a second keeps them at about 0.9 GiB.

   Nothing here is a task at MVP volumes. Revisit `supplier_requests`' retention or what a search stores in it if the searches stay above about 20 000 a day on average.
6. **CPU: the API takes about a fifth of a core at this load, the worker 4 %.** 2 searches a second, 4 bookings and 30 console journeys a minute cost the API 22.5 % of one core (V1: 18.6 %; the shopper journey is the most of it, as in §5) and the worker 3.9 %. The search's p95 without the stub delay was 119 ms (V1: 94 ms), far from the 500 ms budget of §2, because the arrivals are spread: §5's budget is about 10 visitors searching at once without a pause.

**No decision is needed.** The worker stays one process, and the memory lines of architecture §3 hold. OBE-101 is the one follow-up.

*Note (2026-11-18, OBE-103; [ADR-0029](../../docs/mvp/adr/0029-nodejs-24-runtime.md) item 5).* This run's worker had 16 MiB semi-spaces: its unit then set `--max-old-space-size=400` alone, and Node 22 outside a memory limit, where the load test starts it, picks 16 MiB for that heap. The VM's worker has 1 MiB: Node picks it under the unit's `MemoryMax` of 512 MiB on Node 22 and 24 alike, and since X-050 the unit pins it (`--max-semi-space-size=1`), which the load tests read from the unit file. A smaller young generation means more, shorter scavenges and objects promoted to the old generation sooner. §10 measures the worker with the unit's 1 MiB on both runtimes, with the time it spends in garbage collection.

## 7. Redis's completed jobs with a bound (OBE-101, 11 November 2026)

§6 item 4 found that the completed jobs Redis keeps grow with the active tenants: the schedulers give every active tenant 5 258 per-tenant jobs a day, and each stayed a day. Since the dated revision of [ADR-0009](../../docs/mvp/adr/0009-background-jobs-bullmq.md) item 7 that OBE-101 proposes under lead decision (17f) of 2026-11-11, every job of `ota-maintenance` is kept an hour once completed (`KEEP_COMPLETED_MAINTENANCE_JOBS`): the schedulers' `fan-out` jobs, the per-tenant jobs and their continuations. The other queues keep their completed jobs a day, and every queue keeps its failed jobs 30 days, as before. The ADR's note gives the reasons for the hour. An iteration's retries, which build the same per-tenant ids again, come within 47.5 minutes: 7.5 minutes of backoffs and four waits below the on-VM check's 10-minute alert. So the deduplication of those ids stays.

### Set-up

| Item | Value |
|---|---|
| Code | **B1** (before) ran the API and the worker built from `bab91a14b1a2`, the integration branch head this task started from. **A1** and **A8** (after) ran them built with this task's change. Every run used this task's `booking-load.mjs` (it printed `bab91a14b1a2+changes`). The script reads the retention each queue's kept jobs carry (the shortest `removeOnComplete.age` of their options) and reports what the completed jobs hold at the run's rate ([its README](../backend/test/load/README.md)). |
| Machine | As in §6: 4 vCPUs (`nproc` 4; Intel Xeon @ 2.10 GHz), 15.7 GiB RAM, Linux 6.18.44 x64, Node 22.23.4, PostgreSQL 16.15 with the development defaults. Redis 7.0.15 ran as an instance of the runs' own, started as the VM's Redis (`maxmemory 512mb`, `noeviction`). B1's instance also held 0.3 MiB of keys that another process wrote while it used the same port and password; they count in B1's used memory, not in its breakdown by key. A1 and A8 ran on an instance with a password of its own. |
| The lock and the load | Every run held the machine-wide end-to-end lock. The run table gives the 1-minute load average with `nproc` 4. |
| Traffic | The defaults of `booking-load.mjs` (§6's set-up) for 10 minutes: B1 and A1 ran the Verify command `--tenants 5 --minutes 10`, A8 ran `--tenants 8 --minutes 10`. |

### The runs

| Run | Started (UTC) | Options | Load avg 1 min: start → end (mean / max over the phase), `nproc` 4 | Journeys completed / started | Exit |
|---|---|---|---|---|---|
| **A1** | 22:04:37 | `--tenants 5 --minutes 10` (the Verify command), with the bound | 0.67 → 0.18 (0.5 / 1.5) | 1 540 / 1 540 (1 200 shoppers, 40 bookers, 300 staff) | 0 |
| B1 | 21:51:44 | `--tenants 5 --minutes 10`, before the bound | 0.43 → 0.18 (0.6 / 1.5) | 1 540 / 1 540 | 0 |
| A8 | 22:16:14 | `--tenants 8 --minutes 10`, with the bound | 0.34 → 0.27 (0.5 / 1.9) | 1 540 / 1 540 | 0 |

Every answer was an expected one in all three runs, and no job attempt failed. The bound changed nothing else. The worker's RSS peaked at 207 MiB in A1 and A8 and 210 MiB in B1. The `flights.search` p95 was 393 ms in A1, 394 ms in A8 and 408 ms in B1. The longest wait of an `ota-maintenance` job was 157 ms in A1, 206 ms in A8 and 160 ms in B1.

**Redis (`nproc` 4; load average A1 0.5 mean, 1.5 max; B1 0.6, 1.5; A8 0.5, 1.9).** `MEMORY USAGE` of the run's keys at the end, and what the completed jobs hold at the run's rate, each queue's jobs for the retention they carry. The per-tenant jobs are the schedules' jobs of `ota-maintenance`, every name but `fan-out`.

| Figure | A1 | B1 | A8 |
|---|---|---|---|
| Redis used memory: start → peak → end (MiB) | 2.5 → 3.8 → 3.8 | 2.6 → 3.9 → 3.8 (0.3 of it another process's) | 2.7 → 4.2 → 4.1 |
| BullMQ job hashes kept at the end, of them `ota-maintenance`'s | 556, 263 | 554, 269 | 640, 353 |
| Retention of the kept `ota-maintenance` jobs | **3 600 s** (the shortest; every one in the check while it ran, the `fan-out` jobs included) | 86 400 s | 3 600 s |
| Bytes of one job: per-tenant jobs, `fan-out` | 1 354, 1 317 | 1 303, 1 320 | 1 366, 1 311 |
| `ota-maintenance` jobs completed a minute (per tenant) | 25.1 (4.2) | 23.9 (4.0) | 34.1 (3.8) |
| What they hold at this rate | **1.9 MiB** (an hour; a day: 46.4 MiB) | 42.9 MiB (a day) | **2.6 MiB** (an hour; a day: 63.5 MiB) |
| The per-tenant jobs, per tenant | **0.3 MiB** (a day of them: 7.8 MiB) | 7.1 MiB | **0.3 MiB** (a day of them: 7.1 MiB) |
| The other queues' completed jobs, a day each | 52.3 MiB | 49.0 MiB | 48.8 MiB |
| All completed jobs at this rate | **54.3 MiB** (a day of each: 98.8 MiB) | 91.9 MiB | **51.5 MiB** (a day of each: 112.4 MiB) |

**A 10-minute run removes no job, so its used memory does not show the bound.** No job is an hour old before the run ends. So B1 and A1 ended with the same used memory, 3.8 MiB. The bound shows in two places:

- The retention every `ota-maintenance` job carries. The report reads it from the options of the kept jobs: the shortest was 3 600 s in A1 and A8, 86 400 s in B1. A check of A1's Redis while it ran found every `ota-maintenance` job with `"removeOnComplete":{"age":3600}`: the `fan-out` jobs and the jobs of every schedule.
- What that retention holds at the run's rate.

The removal itself is BullMQ's rule (`moveToFinished`): a job that completes removes the queue's completed jobs older than its own `removeOnComplete.age`, at most 1 000 at a time. A probe against a scratch Redis confirmed it with ages of seconds. A job kept 2 s removed, when it completed, a job kept a day that had completed 4 s before it. A job whose id was still held was not added again, and the removed id was. `fan-out.test.ts` shows the same with the fan-out: a retry 47.5 minutes after the jobs completed adds none of them again, and after an hour the queue holds an hour of jobs. The review of OBE-101 (12 November) watched the plateau itself with a second probe: BullMQ 5.81.5 on a scratch Redis, the queue's defaults, the worker's options and `tenantJob` as built from this change, 4 per-tenant jobs a minute for each tenant over 90 minutes, with the client's clock (BullMQ trims by its timestamps) moved a minute at a time. The completed set grew to an hour of jobs and stayed there: 1 200 jobs at 60 and at 75 minutes with 5 tenants, 4 800 with 20. Every job carried `removeOnComplete: {age: 3600}`. An iteration's ids added again 48 minutes after they completed ran none of them; added again 65 minutes after, they all ran a second time.

### What the completed jobs hold per tenant

At the bound, an active tenant keeps an hour of its scheduled jobs. The schedules' patterns give 5 258 per-tenant jobs a day, 3.65 a minute on average. A 10-minute window measured 4.0 to 4.2, because it caught iterations of the 15-minute schedules. An hour of them is 219 jobs at 1 300 to 1 400 bytes: **about 0.3 MiB per tenant** (0.27 to 0.28 MiB at the patterns' average, 0.33 MiB at A1's rate), where a day of them held 6.5 to 7.8 MiB. The `fan-out` jobs add 219 jobs in all, 0.28 MiB, whatever the number of tenants (6.6 MiB for a day). The table takes the patterns' 5 258 jobs a day and 1 350 bytes a job.

| Active tenants | Completed `ota-maintenance` jobs, a day (before) | An hour (OBE-101) |
|---|---|---|
| 5 (the runs) | 41 MiB | 1.7 MiB |
| 8 (A8) | 61 MiB | 2.5 MiB |
| 60 | 415 MiB | 17 MiB |
| 300 ([deployment §14](../../docs/mvp/deployment-single-vm.md#14-capacity-limits-of-one-vm)) | 2.0 GiB | 85 MiB |

The other queues' completed jobs follow the traffic, not the number of tenants. At the runs' traffic they hold 49 to 52 MiB for a day: 4 bookings a minute (5 760 a day), with their e-mails, documents and ticketing, and a sync of every booking with an order every 10 minutes from the fixture. That is about 9 KiB per booking of the last day. So 300 tenants with 5 760 bookings a day keep about 140 MiB of completed jobs. That is a quarter of `maxmemory`, under the on-VM check's alert at 70 % (358 MiB). With 300 tenants, the traffic's jobs reach that alert at about 30 000 bookings a day.

### What the runs show

1. **Bounded per tenant.** What a day of completed jobs holds no longer grows with a day of each active tenant's scheduled jobs. It holds an hour of them, about 0.3 MiB per tenant, against about 7 MiB before (A1 against B1). A8, with 8 tenants, kept the same 0.3 MiB per tenant: its `ota-maintenance` jobs held 2.6 MiB against A1's 1.9 MiB, 0.23 MiB more per added tenant, where a day of them grew by 5.7 MiB per tenant. So Redis's `maxmemory` holds the completed jobs of the ~300 tenants of deployment §14 (85 MiB), where it held those of about 60 before.
2. **The deduplication stays, and failed jobs are kept as before.** The hour is longer than the 47.5 minutes in which an iteration's retries come before the on-VM check alerts. Failed jobs stay 30 days in every queue, for the platform admin's failed-job view, `/health/ready` and the on-VM check. The other queues' fixed ids (Stripe events, payments, notifications) keep their day.
3. **Nothing else changed.** Latency, RSS and queue waits stayed within the runs' noise.

**No decision is needed.** If the bookings ever approach 30 000 a day, the traffic queues' day of completed jobs is the next figure to bound, in the same way.

## 8. A share of the Amadeus buckets for shopping while the sync runs (OBE-102, 12 November 2026)

§6 item 2 found that the booking sync's order reads take their tokens from the buckets the storefront's searches and prices use: the tenant's (5 a second, burst 10) and the shared account's (20 a second for every OTA on it). All four `429` answers to shoppers of OBE-088's run V2 came in the minutes of its two largest sync bursts. Since the dated revision of [OADR-0001](adr/0001-amadeus-client-design.md) point 6 that OBE-102 proposes under lead decision (17g) of 2026-11-11, the sync's order read is a *background* call:

- It takes a token only while the tenant's bucket keeps 5 of its 10 tokens and the shared account's 10 of its 20 (`AMADEUS_BACKGROUND_RESERVE` in `limits.ts`), in the same atomic step of the buckets' script as before.
- When the buckets refuse it, the job waits their own wait and reads again, up to 10 seconds of waits per job, all its reads together (`BOOKING_SYNC_RATE_LIMIT_BUDGET_MS`). Before, a refused read was recorded as `sync_error` `RATE_LIMITED`, and the booking was due again only 30 minutes after its claim.

Shopping, checkout, the bookings' refreshes and the console still use the whole bucket.

### Set-up

| Item | Value |
|---|---|
| Code | **B30** (before) ran the API and the worker built from `08836fde68f2`, the integration branch head this task started from. **A30** and **A10** (after) ran them built with this task's change (the script printed `08836fde68f2+changes`). Every run used `booking-load.mjs` unchanged. A scratch monitor read the result of every `booking.sync` job from the run's Redis every 10 s: its outcome, the code of a failed read, and its waits ([load README](../backend/test/load/README.md), the OBE-102 section). |
| Machine | As in §6 and §7: 4 vCPUs (`nproc` 4; Intel Xeon @ 2.10 GHz), 15.7 GiB RAM, Linux 6.18.44 x64, Node 22.23.4, PostgreSQL 16.15 with the development defaults. Redis 7.0.15 ran as an instance of the runs' own, with a password of its own, started as the VM's Redis (`maxmemory 512mb`, `noeviction`). |
| The lock and the load | Every run held the machine-wide end-to-end lock. Other agents' builds and unit tests still ran on the machine at times: B30's 1-minute load average reached 16.2 in its first 5 minutes, through its first burst, and A30's 8.5 in its first minute (this task's own unit tests ended as it started). Both stayed at 1.5 or below from the 10th minute on, through their two larger bursts. The run table gives the load average with `nproc` 4. |
| Traffic | The defaults of `booking-load.mjs` (§6's set-up): 120 shopper journeys, 4 bookings and 30 staff journeys a minute, and the sync fixture once a minute. B30 and A30 ran 30 minutes, as V2 did. A10 ran the Verify command, 10 minutes. |
| The bursts | `bookings.sync_scan` runs at every 10th minute of the clock, so each run has its bursts in other minutes of its phase: B30 in the 4th, 14th and 24th, A30 in the 7th, 17th and 27th. A scan enqueues the bookings made by then, at most 20 per tenant, so a run's last scan enqueues its most. |

### The runs

| Run | Started (UTC) | Options | Load avg 1 min: start → end (mean / max over the phase), `nproc` 4 | Journeys completed / started | Bookings: issued at once / by the worker / reconciled | Exit |
|---|---|---|---|---|---|---|
| **A30** | 16:52:47 | `--tenants 5 --minutes 30`, with the reserve | 8.19 → 0.48 (0.8 / 8.5) | 4 620 / 4 620 (3 600 shoppers, 120 bookers, 900 staff) | 87 / 29 / 4 | 0 |
| B30 | 16:15:56 | `--tenants 5 --minutes 30`, before the reserve | 0.10 → 0.37 (2.0 / 16.2) | 4 620 / 4 620 | 87 / 29 / 4 | 0 |
| A10 | 17:25:17 | `--tenants 5 --minutes 10` (the Verify command), with the reserve | 2.05 → 0.47 (0.6 / 2.6) | 1 540 / 1 540 (1 200, 40, 300) | 29 / 10 / 1 | 0 |

Every answer was an expected one in every run, and no job attempt failed. No booking failed: at the end every booking was ticketed or, for the deferred ones the last `ticketing.scan` had not reached yet, confirmed and due for issuance (B30 2, A30 4, as in §6).

### The sync bursts and the shoppers' `429` answers

Per scan: the `booking.sync` jobs it enqueued and their outcomes; the reads the buckets refused (B30: each one a failed sync; A30: each one a wait inside the job); how long the scan took, from the jobs' adding to the end of the last one; the longest wait of one of its jobs for a worker (the queue latency); and the shoppers' `429` answers in the scan's minutes. `nproc` 4; the 1-minute load average was at most 1.5 in the 5 minutes of each run's two larger bursts, and up to 16.2 in those of B30's first.

| Run, scan (minute) | Jobs: synced / skipped / failed `RATE_LIMITED` | Reads refused by the buckets | Scan took | Longest wait of a job | Shoppers' `429` in its minutes |
|---|---|---|---|---|---|
| B30, 4th | 16: 15 / 1 / 0 | 0 | 2.4 s | 1.5 s | 0 |
| B30, 14th | 56: 51 / 5 / 0 | 0 | 4.5 s | 4.2 s | 0 |
| B30, 24th | 97: 65 / 5 / **27** | 27, each a failed sync | 5.9 s | 5.6 s | **1** (`flights.search`, in the burst) |
| A30, 7th | 29: 26 / 3 / 0 | 5 waits of 3 jobs, 0.6 s in all | 3.0 s | 2.7 s | 0 |
| A30, 17th | 69: 64 / 5 / 0 | 68 waits of 28 jobs, 10.8 s in all | 8.2 s | 7.6 s | 0 |
| A30, 27th | 100: 99 / 1 / **0** | 179 waits of 59 jobs, 30.9 s in all (at most 11 waits, 2.2 s, for one job) | 16.2 s | 15.4 s | **0** |

**Queue latency of `ota-bookings` (`nproc` 4; load average B30 2.0 mean, 16.2 max; A30 0.8, 8.5).** From due to the first attempt; every job the worker took during the phase.

| Figure | A30 | B30 | V2 (§6) |
|---|---|---|---|
| `booking.sync`: jobs, wait p50 / p95 / max (ms) | 198: 4 213 / 13 419 / **15 383** | 169: 2 400 / 5 291 / 5 582 | 221: 3 018 / 6 078 / 6 770 |
| `booking.sync`: run p95 / max (ms) | 1 401 / 2 493 | 505 / 865 | 519 / 714 |
| `booking.reconcile`: jobs, wait max (ms) | 6: 311 | 6: 53 | 6: 23 |
| Health: waiting max, oldest wait max (s) | 88, 11 | 46, 3 | 55, 3 |
| Shoppers' `429` answers in the whole run | **0** | 1 | 4 |
| `flights.search` p95, without the stub delay (ms) | 391, 91 | 403, 103 | 419, 119 |
| Worker RSS peak (MiB), CPU share of one core | 210, 3.4 % | 214, 3.1 % | 211, 3.9 % |

A10, the Verify command: every answer was an expected one and no shopper got a `429` (`nproc` 4, load average 0.6 mean, 2.6 max). Its one scan, in the 5th minute, enqueued 21 jobs (18 synced, 3 skipped), which found both buckets above the reserve and never waited; it took 2.0 s, its jobs waited at most 1.6 s for a worker, and the search's p95 was 395 ms. The run exited 0.

The task's review (12 November 2026) made the 10 s of waits a budget per job, all its reads together, instead of one per read: a job reads up to 3 times when other writers move the booking, so a budget per read let it hold a worker for 30 s of waits. No job of these runs waited more than 2.2 s, so no figure above changes. The Verify command ran again with the budget per job, under the lock with a Redis of its own: every answer was an expected one and no shopper got a `429` (1 240 searches, p95 395 ms); its scan's 45 `booking.sync` jobs waited at most 3.5 s for a worker and ran at most 931 ms; the run exited 0 (`nproc` 4, load average 2.0 mean, 6.0 max).

### What the runs show

1. **No shopper was refused in a sync burst.** A30's three bursts, the largest with 100 jobs, gave the shoppers no `429` at all. B30, the same traffic before the reserve, answered one `flights.search` with `429` in the middle of its largest burst, and V2 four in its two largest (§6 item 2). The shoppers keep 5 of each tenant's tokens and 10 of the account's whatever the sync does: a background read only gets the tokens above the reserve, so the sync can no longer empty a bucket. So with more OTAs on the shared account, one OTA's sync burst no longer takes the account's last tokens from the others' shoppers.
2. **The sync no longer fails when the buckets are busy, and no booking failed.** Before the reserve the sync refused itself: in B30's largest burst 27 of its 97 reads found a bucket empty, so 27 bookings kept `sync_error` `RATE_LIMITED` (the console's sync status `failed`) and were due again only 30 minutes after their claim. With the reserve, 90 of A30's 198 jobs waited, 252 times and 42 s in all, at most 2.2 s for one job, far from the 10 s budget of a job, and all of them synced. No sync failed and no booking's status changed for a wait.
3. **The scans take longer, and the queue stays far within its 60 s.** The sync now gets about the refill the shoppers leave, close to the tenant's 5 a second, where before it took up to 12 a second until the bucket was empty. A scan's jobs come per tenant, so the 4 workers mostly read for the same tenant: the scan of 100 jobs took 16.2 s instead of B30's 5.9 s for 97, and its last job waited 15.4 s for a worker, against the plan's 60 s and the on-VM check's 10 minutes. A tenant has 20 bookings due at one scan only with about 720 active bookings with an order (§6 item 2), and every tenant's 20 at once is the run's worst case. A `booking.reconcile` waited at most 311 ms, behind the waiting syncs: it has no BullMQ priority, so it takes the next free worker, and a sync job holds one for at most its reads and 10 s of waits.
4. **Nothing else changed.** Latency, RSS, CPU and the other queues stayed within the runs' noise. The search's p95 was 391 ms in A30 and 403 ms in B30, whose first minutes were busier. The worker peaked at 210 MiB against 214 MiB, and the `ota-ticketing` jobs waited at most 1.4 s in B30 and 1.5 s in A30.

**No decision is needed.** The reserve and the wait are in place, with their dated revision of OADR-0001 point 6. If the scans' waits ever approach the 60 s of the queue, the first thing to look at is the order of a scan's jobs (one tenant's after another's), not the reserve.

## 9. Follow-ups

| Task | What |
|---|---|
| OBE-092 (M6) | Added by OBE-028. Cut the API's CPU per search so that answers of 250 offers meet the 500 ms p95 at 10 concurrent visitors. The largest shares are the `supplier_requests` copy of the whole answer, facets, `decimal.js` and the driver (§2 item 2). If it cannot be met, this page records the decision needed: a lower default `maxResults`, a worker thread or a second API process. **Done (§4):** about 30 ms of CPU less per search; the p95 is 433–619 ms, so §4 records the decision needed (a larger young generation first). |
| OBE-096 (M6) | Added by FIX-W46-SHARED (Step 4): `--max-semi-space-size=32` takes about 9 % of the API's CPU per journey off but leaves the p95 at 475–535 ms. Measure the search budget with fewer offers per answer and, once the owner picks the default number of offers a storefront asks for, set it; if no default the owner accepts meets the budget, record the decision for a worker thread or a second API process. **Done (§5):** lead decision (13d) of 2026-11-10 set the rule, and the runs set the default: a storefront without its own `maxResults` asks for 175 offers per search, and the Verify command met the budget in three runs of three (440–470 ms). The review's six re-runs met it five times (413–499 ms) and missed it once at 526 ms, after a busy quarter of an hour. A storefront can still set up to 250. On a busy machine the margin is gone (§5 item 3); OBE-088 measures the VM's mixed traffic. |
| OBE-088 (M6) | Mixed traffic on five tenants for 30 minutes with the worker running; the API's and the worker's RSS against `MemoryMax`, PostgreSQL connections, Redis memory, queue latency; the table growth of §2 item 4 against the VM's disk. **Done (§6):** the API peaked at 347 MiB of its 768 MiB and the worker at 211 MiB of its 512 MiB; the longest wait of an `ota-ticketing` job was 1.8 s and of an `ota-bookings` job 6.8 s, with the sync scans enqueueing their most, so the worker stays one process; the disk holds §2 item 4's tables at MVP volumes (§6 item 5). Redis's completed jobs grow with the tenants: **OBE-101**. |
| OBE-101 (M6) | Added by OBE-088 (§6 item 4). Every per-tenant job of the schedulers stays in Redis for a day after it completed (ADR-0009 item 7): about 7 MiB a day per active tenant, measured at 1.3 to 1.4 KB a job, so Redis's `maxmemory` of 512 MiB holds those of about 60 tenants, not the ~300 of the capacity table ([deployment §14](../../docs/mvp/deployment-single-vm.md#14-capacity-limits-of-one-vm)). Bound what the completed jobs keep, for example how long the scheduled per-tenant jobs stay, without losing the deduplication their deterministic ids get from the completed jobs, with the dated revision of ADR-0009 item 7 it needs, and measure it with `booking-load.mjs`. **Done (§7):** the completed jobs of `ota-maintenance` are kept an hour (ADR-0009 item 7, revision of 2026-11-11), about 0.3 MiB per active tenant instead of 7 MiB, so 300 tenants keep about 85 MiB; failed jobs stay 30 days and the other queues' completed jobs a day. |
| OBE-102 (M6) | Added by FIX-W49-SHARED (lead decision (17g) of 2026-11-11, from §6 item 2). The booking sync's order reads take their tokens from the buckets the storefront's searches and prices use (the tenant's 5 a second, burst 10, and the shared account's 20 a second, OADR-0001 point 6), so a sync burst refused shoppers: all four storefront `429` answers of V2 came in the minutes of the two largest bursts. Keep a share of both buckets free for the calls a person waits for (a background call takes a token only while the reserve stays), with the dated revision of OADR-0001 point 6 it needs, and measure it with `booking-load.mjs`: fewer storefront `429`s in the sync bursts, no booking failed by the sync's waits, the `ota-bookings` queue latency within 60 s. **Done (§8):** the sync's order read leaves half of each burst to the calls a person waits for and waits for its token inside the job (OADR-0001 point 6, revision of 2026-11-12). In 30 minutes of the same traffic the shoppers got no `429` (before: 1; V2: 4), none of the sync's reads failed (before: 27 in the largest burst), and the jobs of the largest scan waited at most 15.4 s for a worker. |
| OBE-103 (M6) | Added by the lead for the move to Node.js 24 ([ADR-0029](../../docs/mvp/adr/0029-nodejs-24-runtime.md) items 3 and 5). Measure the API and the worker on Node 22 and 24 with one build and the units' flags (the young generation pinned since X-050), with the time each spends in garbage collection; a p95 more than 10 % worse on 24, less than 64 MiB under a `MemoryMax` or more than 5 % of a process's time in garbage collection stops for a lead decision. **Done (§10):** Node 24 met all three. Its p95s were lower but one (`checkout.get`, +0.5 %), with 13 to 33 % less CPU; the API peaked 14 MiB higher and the worker 33 MiB higher, at least 297 MiB under their limits; garbage collection took at most 2.1 % of the API's time and 0.3 % of the worker's. No follow-up task: the throwaway VM's checks of [`node-upgrade.md`](../../docs/mvp/runbooks/node-upgrade.md) §5 measure the units' memory under their real limits. |
| OBE-104 (M6) | Added by the lead on 2026-11-18 (decision (29c)), from §10: run the API and the worker for three hours on Node.js 24 and show whether their memory settles (an RSS slope below 0.02 MiB a minute over minutes 90–180, the heap used's not above it); for a process that does not, compare two heap snapshots 30 minutes apart. **Done (§11):** by the rule neither settles. The API's RSS does (+0.017 MiB a minute) but its heap-used slope (+0.025, r² 0.00) is above the bound; the worker's RSS rises +0.024 MiB a minute (r² 0.94), down from +0.111 in minutes 30–90. Heap snapshots of both at minutes 30 and 60 of a second run show no growing object but V8's compiled code (worker +1.06 of +1.36 MiB, API +0.43 of +0.61 MiB); the rest of the worker's growth is outside its JS heap. **Decided by the lead on 2026-11-19** (§11, decisions (30a) to (30d), approved by the owner): the memory is accepted as measured with no new task now, and the throwaway VM's checks gain a run of the units of at least 8 hours, up to 24 ([`node-upgrade.md`](../../docs/mvp/runbooks/node-upgrade.md) §5 step 9; a process still rising after 8 hours becomes a follow-up task then); a later re-check judges the JS heap by its floor after the collections, the least heap used of each 5 minutes, whose slope over minutes 90–180 must not be above 0.02 MiB a minute (re-judged so, R180's API fails on its floor, +0.035 with r² 0.08, and the worker on its RSS; by lead decision (31a) of the same day the API's verdict is recorded as inconclusive by measurement noise, a standard error of 0.029 against the bound of 0.02, and the VM's run of step 9 decides); OBE-104's second criterion is met by its alternative; and the offers every checkout keeps for good in `flight_offers` (about 0.34 to 0.48 MiB per checkout) get a bound in **OBE-105**. The units' flags did not change. |
| OBE-105 (M6, after the launch) | Added by the lead on 2026-11-19 (decision (30d)), from §11's offers finding: every checkout keeps its search's 150 to 250 offers in `flight_offers` for good, about 0.34 to 0.48 MiB per checkout, 12 to 17 GiB a year at 100 checkouts a day. It lets `offers.purge` delete the offers no checkout references, per [OADR-0002](adr/0002-offer-and-priced-offer-caching.md) point 6's revision of 2026-11-19. A launch exception under [ADR-0025](../../docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 4; until it runs, [deployment §14](../../docs/mvp/deployment-single-vm.md#14-capacity-limits-of-one-vm)'s capacity watch includes the size of `flight_offers`. |
| OBE-123 (M7) | From the [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) (plan key E2-16, the exit of P2, phase D of the task files): the golden comparison of OBE-109 stays byte-equal, and the search load test is repeated through the ingestion engine, before and after phase D, against the 500 ms budget; a budget met before and missed after stops for the lead. **Done (§12):** the 40 golden files are byte-equal with OBE-109's first recording. In three runs each of `9fb19a9a` (before) and `764873f9` (after), the `flights.search` p95 without the stub delay was 272–345 ms before and 364–400 ms after (medians 308 and 375 ms, +21.7 %); the review's six re-runs gave 286–340 and 378–411 ms (+30.9 %). The API's CPU per journey did not change beyond the spread between runs (+12.4 % in the medians of the first series, −1.6 % in the review's). The budget holds on both sides, with at least 89 ms to spare after in the twelve runs (56 ms in the review's Verify run on a busier machine), so no decision is needed. |
| OBE-141 (M7) | From the [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) (plan key E3-18, the exit of P3, phase E of the task files): the golden booking comparison of OBE-124 stays byte-equal, no file of `ota/backend/src` outside `src/supply/` imports an adapter (X-060's list deleted), and `booking-load.mjs` is repeated before and after phase E against the budgets of §6; a budget met before and missed after stops for the lead. **Done (§13):** the booking golden files are byte-equal with OBE-124's recording (`b45d01fd`). One 30-minute run each of `04f59f12` (before) and the task's head (after: the wave-84 base `a6fde4c9` with the task's code) met every budget on both sides: API RSS peak 371 and 380 MiB of 768, worker 208 and 210 MiB of 512 (at least 302 MiB of headroom), longest `ota-ticketing` wait 1.6 and 1.5 s and `ota-bookings` 15.9 and 15.7 s against 60 s, garbage collection at most 0.75 %, 17 connections, Redis 6.1 MiB, and `flights.search` p95 without the stub delay 106 and 109 ms. No decision is needed. |
| OBE-220 (M7) | Added by the lead on 2026-12-20 from OBE-194's step 5, by the owner's answer "Merge tests, time later" ("becomes its own task, still with the 500 ms budget"): the `flights.search` p95 without the stub delay with 0, 10 and 100 of Velexis's rules against the 500 ms budget. **Measured first (§14), option (B) of the go for wave 91, no code change:** in the medians of three at 0, 10 and 100 rules, C (`--searches 200`, step 1's command before the owner's answers of 2026-12-21) gave 403.4, 473.0 and 508.0 ms (+69.6 and +104.6 against 0 rules), W (`--warmup 5`) 518.8, 465.1 and 497.0 ms (−53.7 and −21.8), and L (`--searches 1000`) 188.0, 189.2 and 219.5 ms (+1.2 and +31.5); 3 of C's 9 runs, 4 of W's 9 and none of L's had a p95 above 500 ms. In every run of C and W, every search at or above the p95 started in the first 2 s; the p95 of the searches that started from 2 s on was 193.1–319.2 ms in them, and the median of the ten that started first 341.6–650.1 ms. The calibrations' least integer part was 10.5–10.8 ms (none above 11.7 ms) and the steal 0.52–0.59 % per series. **The owner's answers of 2026-12-21:** "(D) Change the count (Recommended)" and "All of 1000 searches (Recommended)": the Verify is the same command with `--searches 1000`, and its p95 counts every search, the start included, with the 500 ms budget unchanged; the count was changed after the results were known ("it changes the test after the results are known"), and L counts as step 1's series (the lead's reading). **Met at 1000 searches (§14):** under the count the owner chose, all of 1000 searches, L's nine runs at 0, 10 and 100 rules (165.2–408.2 ms, the highest 91.8 ms below the budget) and both Verify runs, the builder's (200.6 ms) and the reviewer's (197.3 ms), were within 500 ms; at 200 searches, the count of step 1 before those answers, 3 of C's 9 runs and 4 of W's 9 were above it, and no pass at 200 searches is claimed. OBE-220's proof is met only if both Verify runs are within 500 ms at 1000 searches; both were, so it is met. The plan's Status of OBE-220 is the lead's records step after the merge. |
| OBE-167 (M7) | From the [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) (plan key BM6-10, §4.1, §9.2 and §9.6 item 5): `search-load.mjs` searches PKFare's fake beside the Amadeus stub against the 500 ms budget, and the PKFare search deadline becomes one number from the runs; a miss with two sources stops for the lead. **Measured (§15):** rounds of N (one source, as before), A (Amadeus alone in the set-up of the runs with PKFare), M and P (PKFare held 1262 and 8041 ms, the sandbox's median and 95th percentile of Shopping) and H (held past the deadline), 1000 searches each, every search counted, the start included (the owner's answer of 2026-12-21, "(A) All of 1000 searches (Recommended)"), under the deadline then in force, 30 000 ms. A restart cut round 3; by the owner's answer of 2026-12-23, "Keep the runs so far (Recommended)", the 13 runs before it count, all on the 2.30 GHz machine: the `flights.search` p95 without the suppliers' delays was 185.4–206 ms in N (median 196.3), 188.6–208.4 in A (202.5), 148.3–220.2 in M (200), 281.1–326.6 in P (303.85) and 469.9–490.6 in H (480.25), none above 500 ms; in both H runs every search answered the Amadeus offers. **The deadline:** 8200 ms, the smallest multiple of 100 ms at or above the slowest PKFare row of P-1 and P-2 (8148 ms; median 8055 ms over the 2000 rows), provisional until PKFare confirms it, PKF-014 left `assumed` (the owner's answers "(ii) Leave it to OBE-167 (Recommended)" and "Assumed, number provisional (Recommended)"); `PKFARE_SEARCH_DEADLINE_MS` holds it. **Done (§15):** OBE-167's proof is met only if both Verify runs, VB and VR, are within 500 ms at 1000 searches and no run of M, P or H that counts is above it; both Verify runs were, on the 2.10 GHz machine after the restart (VB 236.9 ms and VR 266.6 ms, each line exit 0), and no such run was (the highest, H-2, 490.6 ms), so it is met. The plan's Status of OBE-167 is the lead's records step after the merge. |
| LOOK-Y6, LOOK-Z7 (wave 93) | Read-only looks of the owner's pack "Read-only looks" (the go for wave 93), no plan block and no code change: the search budget at 200 searches with no rules and why the first searches are slow (LOOK-Y6), and why the OTA backend's `test:int` grew (LOOK-Z7). **Recorded (§16):** Y200's three `flights.search` p95s without the stub delay 363.4, 386.5 and 366.3 ms, none above 500 ms, and Y1000's 161.3 ms, a measurement, since the owner judges the budget at 1000 searches; the first searches queue when they start together, and which part they queue on is not shown (no profile); what made the run +223.12 s slower from 19:00 UTC on 2026-12-22, on the same model string, boot and code, is not shown. Both stay open. |

## 10. Node.js 24 (OBE-103, 18 November 2026)

[ADR-0029](../../docs/mvp/adr/0029-nodejs-24-runtime.md) moves Velexis to Node.js 24 LTS. Its items 3 and 5 have the OTA API and the worker measured again on both majors, with one build and the units' own flags, once the repository runs 24 (X-048). The records of §4 and §6 cannot serve as the Node 22 side: they ran other flags (16 MiB semi-spaces outside a memory limit; the dated notes under §4 Step 4 and §6). So both runtimes ran here, side by side, on the same build. No source of the backend changed.

### Set-up

| Item | Value |
|---|---|
| Code | One build: the API and the worker built from `581f39702061`, the integration branch head this task started from (CI run 44018344028 and E2E run 44018347540 green on Node 24), on Node v24.22.3 (`pnpm build --filter=@velexis/ota-backend... --force`: 11 tasks, none from the cache). Both runtimes ran that build. The scripts are this task's: they print `581f39702061+changes` (the garbage-collection measurement, the `MemoryMax` read from the units and the report's new figures, not yet committed while the runs ran); the API and the worker ran unchanged. The measuring preload and the traffic were the same in all eight runs. Two changes to the booking report came after B22, neither to what it measures: before B24, its timeline left out the garbage-collection share of a last window shorter than 30 s (below the timeline); after the runs, the task's review made each window's share count only the window's whole minutes of the phase, which gives B22's and B24's six 5-minute rows as recorded and leaves out the same last row. |
| Runtimes | **Node 22:** `/opt/node22`, v22.23.4, the installed one, not updated first (ADR-0029, the open questions settled on 2026-11-16). **Node 24:** `/opt/node24`, the official v24.22.3, checked against nodejs.org's `SHASUMS256.txt`. Each was first on `PATH` for the whole run: the test ran on it, and so did the API, the worker, the stub's proxy and the SMTP sink, which the test starts with its own executable. Each report prints its `node --version`. |
| Flags | The units' `NODE_OPTIONS`, read from `deploy/systemd` (X-050): the API `--max-old-space-size=640 --max-semi-space-size=32` under `MemoryMax=768M`, the worker `--max-old-space-size=400 --max-semi-space-size=1` under `MemoryMax=512M`. The `MemoryMax` values come from the same files since this task (lead decision (27g)). With both flags set, V8's heap limit is old + 3 × semi on both majors: 736 MiB for the API and 403 MiB for the worker. The processes ran outside a cgroup, as in every earlier run; with the young generation pinned, that no longer changes their heap. |
| Machine | 4 vCPUs (`nproc` 4; Intel Xeon @ 2.10 GHz), 15.7 GiB RAM, Linux 6.18.44 x64, PostgreSQL 16.15 with the development defaults, Redis 7.0.15 as an instance of the runs' own, started as the VM's (`maxmemory 512mb`, `noeviction`, a port and a password of its own). The machine is shared with other agents' builds and tests. |
| The lock and the load | Every run held the machine-wide end-to-end lock, so no integration or end-to-end suite shared the CPUs; other agents' builds and unit tests could. Before it asked for the lock, each series waited, without it, for a 1-minute load average below 1.0; B24 then waited for the lock itself (below). The six search runs ran back to back with the runtimes in turn (22, 24, 22, 24, 22, 24); the two booking runs ran once each, Node 22 first. The tables give `nproc` and the 1-minute load average at the start, the middle and the end of each run, sampled every 5 s beside it. No run passed a load average of 6, above which it would have been run again. |
| Garbage collection | New in the measuring preload: a `PerformanceObserver` on Node's `gc` entries adds up the main-thread pause of each collection (from V8's GC prologue to its epilogue) per minute and by kind. Its share of the phase's wall time is the figure the task bounds at 5 % ("its time"). Its share of the process's CPU time is given beside it; that CPU time includes V8's helper threads, whose concurrent marking and sweeping are not in the pauses. In the booking runs both shares reach from the reset at the phase's start to the report's snapshot of the processes, which comes once the fixtures' last pause has ended, up to a minute after the phase: about 31 minutes in B22 and B24. Over the phase's 30 whole minutes alone the share of the time is 0.65 % (API) and 0.31 % (worker) on Node 22 and 0.45 % and 0.21 % on Node 24, against the 0.63 %, 0.31 %, 0.44 % and 0.20 % below. |

### The search runs: `search-load.mjs`, three per runtime

OBE-096's settings, `--visitors 10 --searches 200 --offers 250` on two tenants. The API asks Amadeus for the storefront default of 150 offers (lead decision (15i)), so every answer had 150. Every run had 0 unexpected answers and exited 0: each was within the 500 ms budget of §2. "−delay" subtracts the stub's 300 ms; "−Amadeus" subtracts the search row's `duration_ms`. A run's phase took 36 to 37 s, so its worst minute is its whole phase.

| Run | Node | Started (UTC) | Load avg 1 min: start / middle / end (`nproc` 4) | Journeys completed / refused | search p50 / p95 | **search p95 −delay** | search p95 −Amadeus | listResults p95 | **price p95 −delay** | API CPU (s) | CPU per journey (ms) | RSS after start / peak (MiB) | Under 768 MiB at the peak (MiB) | GC pauses (collections) | **GC share of the phase** / of the CPU | Event-loop delay p99 / max |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| S22-1 | 22.23.4 | 01:48:50 | 0.91 / 0.79 / 1.11 | 181 / 19 | 389 / 699 | **399** | 380 | 69 | **143** | 14.9 | 82 | 304 / 334 | 434 | 568 ms (161) | **1.58 %** / 3.8 % | 17 / 59 |
| S24-1 | 24.22.3 | 01:49:35 | 1.11 / 0.98 / 0.91 | 183 / 17 | 394 / 633 | **333** | 309 | 58 | **121** | 13.1 | 72 | 302 / 349 | 419 | 535 ms (155) | **1.47 %** / 4.1 % | 19 / 36 |
| S22-2 | 22.23.4 | 01:50:20 | 0.91 / 0.79 / 1.00 | 188 / 12 | 382 / 700 | **400** | 382 | 68 | **149** | 14.9 | 79 | 301 / 333 | 435 | 541 ms (167) | **1.45 %** / 3.6 % | 18 / 55 |
| S24-2 | 24.22.3 | 01:51:06 | 1.00 / 2.14 / 3.28 | 181 / 19 | 394 / 661 | **361** | 347 | 59 | **108** | 13.2 | 73 | 302 / 348 | 420 | 764 ms (156) | **2.11 %** / 5.8 % | 20 / 68 |
| S22-3 | 22.23.4 | 01:51:53 | 4.14 / 3.50 / 2.94 | 189 / 11 | 381 / 689 | **389** | 372 | 68 | **139** | 15.5 | 82 | 300 / 332 | 437 | 588 ms (164) | **1.59 %** / 3.8 % | 18 / 58 |
| S24-3 | 24.22.3 | 01:52:41 | 2.94 / 2.55 / 2.24 | 186 / 14 | 385 / 631 | **331** | 302 | 57 | **109** | 13.0 | 70 | 300 / 346 | 422 | 574 ms (161) | **1.57 %** / 4.4 % | 17 / 26 |

**Per runtime.** The three runs of each, their range and median; the last column compares the medians.

| Figure | Node 22.23.4 | Node 24.22.3 | Node 24 against 22 |
|---|---|---|---|
| `flights.search` p95 −delay (ms) | 389–400, median 399 | 331–361, median 333 | **−16.5 %** |
| `flights.search` p95 −Amadeus (ms) | 372–382, median 380 | 302–347, median 309 | −18.6 % |
| `flights.search` p95 (ms) | 689–700, median 699 | 631–661, median 633 | −9.4 % |
| `flights.listResults` p95 (ms) | 68–69, median 68 | 57–59, median 58 | **−15.4 %** |
| `flights.price` p95 −delay (ms) | 139–149, median 143 | 108–121, median 109 | **−24.3 %** |
| `flights.price` p95 (ms) | 439–449, median 443 | 408–421, median 409 | −7.8 % |
| API CPU per completed journey (ms) | 79–82, median 82 | 70–73, median 72 | −12.6 % |
| API RSS after start / peak (MiB) | 300–304 / 332–334 | 300–302 / 346–349 | peak +14 MiB |
| Under the API's `MemoryMax` of 768 MiB at the peak (MiB) | 434–437 | 419–422 | at least 64: met |
| GC: share of the phase | 1.45–1.59 % | 1.47–2.11 % | at most 5 %: met |
| GC: share of the API's CPU time | 3.6–3.8 % | 4.1–5.8 % | — |
| GC pauses per run: minor / major and incremental (ms) | 474–515 / 67–73 | 434–637 / 85–127 | — |
| Collections per run: minor / major / incremental | 143–149 / 9 / 9 | 137–141 / 9–10 / 9–10 | — |
| `429` share of the search attempts | 37.0–37.8 % | 36.8–41.8 % | — |

### The booking runs: `booking-load.mjs --tenants 5 --minutes 30`, one per runtime

The defaults of `booking-load.mjs`, as in §6 and §8: 120 shopper journeys, 4 bookings and 30 staff journeys a minute on five tenants, with the sync and ticketing fixtures once a minute. B24 is the task's Verify command (`node --check` of both scripts, then this run, on Node 24).

| Run | Node | Started (UTC) | Load avg 1 min: start / middle / end (mean / max over the phase), `nproc` 4 | Journeys completed / started | Bookings: issued at once / by the worker / reconciled | Exit |
|---|---|---|---|---|---|---|
| **B24** | 24.22.3 | 02:31:53 | 5.80 / 0.35 / 0.10 (0.7 / 4.3) | 4 620 / 4 620 (3 600 shoppers, 120 bookers, 900 staff) | 87 / 26 / 4 | 0 |
| B22 | 22.23.4 | 01:54:18 | 0.98 / 0.50 / 0.08 (0.7 / 2.6) | 4 620 / 4 620 | 87 / 29 / 4 | 0 |

B24 waited 6 minutes for the lock while another agent's run held it, and started as that run ended: the 5.80 is the load that run left, sampled before B24's set-up. Over B24's phase the 1-minute load average was 4.3 at most, in its first 10 minutes, and at most 1.2 from the 10th minute on. In both runs every answer was an expected one, and no journey was skipped or still running at the end; no shopper got a `429`. Each made the same 120 bookings: 29 came back without tickets and the fixture made them card-paid issuance retries. B22's worker issued all 29; B24's issued 26, and 3 were waiting for the next `ticketing.scan` when the run ended (the scans run every 5 minutes of the clock, as in §8). Each found the 4 lost Create Orders answers by reconciliation.

**Latency of the expected answers (ms).** Client-side, from sending to the last byte; the stub holds every Amadeus answer 300 ms.

| Operation | Count | Node 22: p50 / **p95** / p99 | Node 24: p50 / **p95** / p99 | p95, Node 24 against 22 |
|---|---|---|---|---|
| `flights.search` | 3 720 | 364 / **388** / 405 | 359 / **381** / 398 | −1.8 % |
| `flights.search` without the stub delay | 3 720 | 64 / **88** / 105 | 59 / **81** / 98 | −7.8 % |
| `flights.listResults` | 3 720 | 13 / **21** / 32 | 11 / **18** / 26 | −16.9 % |
| `flights.price` | 3 720 | 333 / **347** / 360 | 329 / **341** / 357 | −1.8 % |
| `checkout.create` | 120 | 20 / **28** / 32 | 17 / **23** / 29 | −17.1 % |
| `checkout.setTravelers` | 120 | 16 / **22** / 27 | 14 / **21** / 23 | −5.5 % |
| `checkout.setContacts` | 120 | 14 / **19** / 22 | 11 / **15** / 17 | −20.6 % |
| `checkout.createPayment` | 120 | 29 / **39** / 49 | 25 / **35** / 46 | −11.5 % |
| `checkout.updatePayment` (card fee: Flight Offers Price) | 120 | 331 / **345** / 354 | 330 / **342** / 350 | −1.0 % |
| `checkout.get` | 120 | 13 / **20.0** / 22 | 11 / **20.1** / 35 | **+0.5 %** |
| `checkout.completeWithAirlineCard` | 116 | 381 / **407** / 432 | 370 / **394** / 425 | −3.2 % |
| `checkout.completeWithAirlineCard`, lost answer (`504` as asked) | 4 | 30 361 / **30 371** | 30 363 / **30 369** | 0.0 % |
| `bookings.get` (the guest's cookie) | 116 | 16 / **27** / 41 | 13 / **23** / 37 | −14.8 % |
| `console.bookings.list` | 900 | 9 / **14** / 17 | 8 / **11** / 15 | −19.4 % |
| `console.bookings.get` | 900 | 21 / **31** / 35 | 18 / **27** / 34 | −12.1 % |
| `console.payments.list` | 900 | 10 / **15** / 20 | 8 / **12** / 18 | −20.3 % |
| `console.supplierRequests.list` | 900 | 6 / **10** / 17 | 5 / **8** / 15 | −21.0 % |
| `console.auth.refresh` | 20 | 10 / **14** / 15 | 8 / **11** / 12 | −27.1 % |

**Processes, connections and Redis.** RSS at the start of the phase (after the warm-up) → peak → end, sampled every 5 s and by each process's own peak; the headroom is what is left under the unit's `MemoryMax` at the peak.

| Figure | Node 22 (B22) | Node 24 (B24) | Budget or bound |
|---|---|---|---|
| API RSS (MiB) | 323 → **341** → 208 | 338 → **355** → 355 | `MemoryMax` 768 |
| API headroom at the peak (MiB) | **427** | **413** | at least 64 |
| API CPU, share of one core | 18.7 % (337 s) | 14.3 % (258 s) | — |
| API heap used, peak (MiB) | 148 | 156 | V8 limit 736 |
| API event-loop delay p99 / max (ms) | 15 / 60 | 15 / 33 | — |
| API garbage collection: pauses (minor / major / incremental collections) | 11.8 s (2 933 / 319 / 319) | 8.2 s (2 834 / 128 / 128) | — |
| API garbage collection: **share of the phase** (worst minute) | **0.63 %** (0.90 %) | **0.44 %** (0.68 %) | at most 5 % |
| API garbage collection: share of its CPU time | 3.5 % | 3.2 % | — |
| Worker RSS (MiB) | 156 → **183** → 157 | 172 → **215** → 215 | `MemoryMax` 512 |
| Worker headroom at the peak (MiB) | **329** | **297** | at least 64 |
| Worker CPU, share of one core | 3.5 % (63 s) | 2.3 % (42 s) | — |
| Worker heap used, peak (MiB) | 86 | 77 | V8 limit 403 |
| Worker event-loop delay p99 / max (ms) | 11 / 145 | 11 / 140 | — |
| Worker garbage collection: pauses (minor / major / incremental collections) | 5.8 s (7 687 / 158 / 158) | 3.7 s (6 221 / 109 / 109) | — |
| Worker garbage collection: **share of the phase** (worst minute) | **0.31 %** (0.96 %) | **0.20 %** (0.58 %) | at most 5 % |
| Worker garbage collection: share of its CPU time | 9.2 % | 8.8 % | — |
| Client connections to the database, most at once | 17. The most per application, at different times: API 10, worker 9, worker health 1, the run's fixture 1 | 17. API 10, worker 8, worker health 1, the run's fixture 1 | pools API 20, worker 10; `max_connections` 100 |
| Pool waits p95 / max (ms) | API 0.1 / 27; worker 9.9 / 222 (at most 4 waiting) | API 0.1 / 26; worker 7.4 / 105 (at most 5 waiting) | — |
| Redis used memory (MiB) | 2.4 → 6.0 → 5.9; RSS peak 12.1 | 2.5 → 6.1 → 6.0; RSS peak 12.3 | `maxmemory` 512 |
| Redis keys of the run, end | 2 140 | 2 191 | — |

**Queue latency.** From the moment a job was due to the start of its first attempt; every job the worker took during the phase. No attempt failed and no job was retried in either run.

| Queue: job | Node 22: jobs, wait p50 / p95 / **max** (ms) | Node 24: jobs, wait p50 / p95 / **max** (ms) |
|---|---|---|
| `ota-ticketing`: `ticketing.issue` | 29: 650 / 1 423 / **1 822** | 26: 641 / 1 387 / **1 398** |
| `ota-bookings`: `booking.sync` | 190: 4 771 / 13 955 / **15 724** | 206: 4 352 / 13 812 / **16 178** |
| `ota-bookings`: `booking.reconcile` | 6: 4 / 46 / **46** | 6: 2 / 34 / **34** |
| `ota-notifications`: `notify` | 426: 1 / 89 / **239** | 417: 1 / 35 / **179** |
| `ota-documents`: `document.render` | 269: 1 / 127 / **338** | 263: 1 / 116 / **229** |
| `ota-maintenance`: the schedules' fan-outs and per-tenant jobs | 684: 36 / 114 / **202** | 678: 21 / 75 / **102** |
| Health of `ota-bookings`: waiting max, oldest wait max | 69, 14 s | 81, 13 s |

**Timeline.** Per 5 minutes: the `flights.search` p95 (ms), the most RSS (MiB), the share of the window each process spent in garbage collection, and the 1-minute load average (mean / max; `nproc` 4). Node 22, then Node 24.

| Minutes | Search p95 | API RSS | Worker RSS | API GC | Worker GC | Load avg |
|---|---|---|---|---|---|---|
| 0–5 | 392, 382 | 331, 346 | 157, 198 | 0.7 %, 0.5 % | 0.3 %, 0.2 % | 1.1 / 1.7, 1.0 / 4.3 |
| 5–10 | 393, 386 | 335, 349 | 175, 211 | 0.7 %, 0.5 % | 0.4 %, 0.2 % | 0.8 / 2.6, 1.7 / 3.9 |
| 10–15 | 386, 379 | 336, 352 | 179, 212 | 0.6 %, 0.4 % | 0.3 %, 0.2 % | 0.5 / 1.2, 0.4 / 1.0 |
| 15–20 | 387, 379 | 337, 353 | 181, 214 | 0.6 %, 0.5 % | 0.3 %, 0.2 % | 0.3 / 0.5, 0.6 / 1.2 |
| 20–25 | 387, 378 | 337, 354 | 183, 214 | 0.7 %, 0.4 % | 0.3 %, 0.2 % | 1.1 / 2.2, 0.2 / 0.5 |
| 25–30 | 379, 378 | 338, 355 | 179, 215 | 0.6 %, 0.4 % | 0.3 %, 0.2 % | 0.2 / 0.5, 0.3 / 0.8 |

The 2.4 s after the 30th minute (the journeys still in flight) are in the totals above, not in this table. B22's report gave that last, short row a garbage-collection share over its 2.4 s that also held the collections after the phase (API 1.7 %, worker 6.7 %); the script leaves it out since this task, and B24's report already did.

### What the runs show

1. **Node 24 is not slower; it is faster.** With the same build and flags, every p95 of the search runs was lower on Node 24: the `flights.search` p95 without the stub delay by 16.5 % (median 333 against 399 ms), `flights.listResults` by 15.4 % and `flights.price` without the stub delay by 24.3 %, with 12.6 % less of the API's CPU per journey (72 against 82 ms). In the booking run every p95 but one was lower on Node 24, by 1.0 % to 27.1 % (the lost Create Orders answers waited the stub's 30 s on both); `checkout.get` was 0.1 ms higher (20.1 against 20.0 ms over 120 calls, +0.5 %). Over the 30 minutes the API used 24 % less CPU (14.3 % of one core against 18.7 %) and the worker 33 % less (2.3 % against 3.5 %). The `flights.search` p95 of each 5 minutes stayed within 378 to 393 ms on both runtimes.
2. **Memory: more RSS on Node 24, far from either limit.** The API peaked at 346–355 MiB on Node 24 against 332–341 MiB on Node 22 (about 14 MiB more), the worker at 215 against 183 MiB (33 MiB more), while their heaps used about as much (API 156 against 148 MiB, worker 77 against 86 MiB): the difference is Node's own memory, not the application's objects. On Node 24 the worker's RSS rose by 4 MiB over the last 20 minutes (211 to 215 MiB) and the API's by 5 MiB (349 to 355 MiB). The least headroom under a `MemoryMax` was the worker's 297 MiB on Node 24, against the 64 MiB the task requires. These processes ran outside a cgroup; the throwaway VM measures each unit's `MemoryPeak` under its real `MemoryMax` ([`node-upgrade.md`](../../docs/mvp/runbooks/node-upgrade.md) §5).
3. **Garbage collection: at most 2.1 % of the API's time and 0.3 % of the worker's.** The API's collections took 1.45–1.59 % of a search run on Node 22 and 1.47–2.11 % on Node 24, and 0.63 % (Node 22) and 0.44 % (Node 24) of the 30-minute run; the worker's 0.31 % and 0.20 %. No minute of the booking runs passed 1 %. The worker's pinned young generation of 1 MiB gives it many short scavenges: 7 687 (Node 22) and 6 221 (Node 24) in 30 minutes, 4.3 and 3.5 a second at about 0.6 and 0.5 ms each. Their pauses are 9.2 % and 8.8 % of the worker's CPU time, but the worker is idle most of the time (2.3–3.5 % of one core), so they are 0.2–0.3 % of its time. The API's pauses are 3.2–5.8 % of its CPU time. Node 24 collected less often in the whole heap (128 major collections of the API against 319 in the booking run).
4. **Queues, connections and Redis did not change.** The longest wait of an `ota-ticketing` job was 1.4 s (Node 24) and 1.8 s (Node 22), of an `ota-bookings` job 16.2 s and 15.7 s, against the 60 s of the plan: the sync's bursts with the reserve of §8. The database had 17 client connections at most in both runs, and Redis used 6 MiB.

*2026-11-18 (lead decisions (29b) and (29d) of 2026-11-18, approved by the owner; FIX-W60-SHARED):* the 5 % bound is the main-thread garbage-collection pause time over the process's elapsed (wall-clock) time, which the "Garbage collection" row at the top of this section calls its "share of the phase's wall time", while the shares of CPU time (the worker's 9.2 % and 8.8 %, the API's up to 5.8 % in S24-2) are information only and no bound, and the runs are accepted as recorded, with B24's start at a 1-minute load average of 5.80, the report-only change of `booking-load.mjs` between B22 and B24, and the two small single-process checks another agent ran beside B24 (a typecheck of `ota/backend` and an ESLint run on one file, about 02:47 and 02:48 UTC, while B24's 1-minute load average stayed below 1.0).

**The thresholds of the task (step 4), on Node 24:**

| Threshold | Figure | Met |
|---|---|---|
| Every p95 within 10 % of Node 22's | Search runs (medians of three): −7.8 % to −24.3 % for every p95 of the table above. Booking run: −27.1 % to −1.0 %, and `checkout.get` +0.5 % | Yes |
| At least 64 MiB between a peak RSS and its `MemoryMax` | API: 412.6 MiB (booking run) and 419–422 MiB (search runs) under 768 MiB; worker: 296.8 MiB under 512 MiB | Yes |
| At most 5 % of its time in garbage collection, with the pinned semi-space | API: 1.47–2.11 % (search runs), 0.44 % (booking run, worst minute 0.68 %); worker: 0.20 % (worst minute 0.58 %) | Yes |

**No decision is needed.** Neither the units' flags nor the VM's memory lines change; the follow-ups of the move are the throwaway VM's checks of [`node-upgrade.md`](../../docs/mvp/runbooks/node-upgrade.md) §5.

## 11. Three hours on Node.js 24 (OBE-104, 19 November 2026)

In OBE-103's 30-minute run B24 on Node 24 (§10), the worker's RSS only ever rose, in steps after each 5-minute scan, while its JS heap stayed flat, and the API's RSS rose about 0.23 MiB a minute. Thirty minutes cannot tell memory that settles from a slow leak, and the VM's `MemoryPeak` check takes one reading. So the lead added this task (decision (29c) of 2026-11-18): one run of 180 minutes on Node 24 with every heap figure of `process.memoryUsage()` sampled, a table per 30 minutes, least-squares slopes, and a rule for whether each process's memory settles. No source of the backend changed; `booking-load.mjs` gained the figures, the table, the slopes and the verdict ([`../backend/test/load/README.md`](../backend/test/load/README.md#three-hours-on-nodejs-24-obe-104)).

### Set-up

| Item | Value |
|---|---|
| Code | One build of the integration branch head this task started from, `8d14323f0c3a` (CI run 44248907754 and E2E run 44248911084 green on Node 24): `pnpm build` in this task's worktree on 18 November at 16:30 UTC, 19 tasks, none from the cache, with Node 24 first on `PATH`. The SHA-256 of every file in `ota/backend/dist` was recorded during the run; a recompilation of `ota/backend/src` on Node v24.22.3 into a scratch folder afterwards gave the same 277 JavaScript files byte for byte (the source maps differ only in their path to the sources). The scripts are this task's (`8d14323f0c3a+changes`), as committed but for `--heap-snapshots`, added after this run for the second one (it changes nothing when not given); the API and the worker ran unchanged. |
| Runtime | `/opt/node24`, the official v24.22.3, first on `PATH` for the whole run: the test ran on it, and so did the API, the worker, the stub's proxy and the SMTP sink. The report prints `Node v24.22.3`. |
| Flags | The units' `NODE_OPTIONS`, read from `deploy/systemd` as in §10: the API `--max-old-space-size=640 --max-semi-space-size=32` under `MemoryMax=768M`, the worker `--max-old-space-size=400 --max-semi-space-size=1` under `MemoryMax=512M`; V8's heap limit is 736 MiB for the API and 403 MiB for the worker. The processes ran outside a cgroup, as in every earlier run. |
| Traffic | `--tenants 5 --minutes 180` with the defaults of §6, §8 and §10: 120 shopper journeys, 4 bookings and 30 staff journeys a minute on five tenants (2.07 searches a second, 150 offers each), the sync and ticketing fixtures once a minute. |
| Machine | 4 vCPUs (`nproc` 4; Intel Xeon @ 2.10 GHz), 15.7 GiB RAM, Linux 6.18.44 x64, PostgreSQL 16.15 with the development defaults (autovacuum's scale factor 0.2 and nap time 60 s, against the VM's 0.05 and 30 s in `deploy/postgres/velexis.conf`), Redis 7.0.15 as an instance of the run's own, started as the VM's (`maxmemory 512mb`, `noeviction`, a port and a password of its own), a scratch database dropped at the end. |
| The lock and the load | The run measures memory, not latency, so it held the machine's soak lock (`/home/user/wt/soak.lock`), not the end-to-end lock: other agents' builds and tests could run beside it, and this task's own `pnpm lint`, `pnpm typecheck` and an uncached `pnpm test` ran in its minutes 2 to 11. The 1-minute load average, sampled every 5 s and printed with `nproc` every 5 minutes, was 6.0 on average and 22.4 at most in minutes 0–30, 3.0 and 15.6 in minutes 30–60 (another agent's work at minute 55), and from minute 60 on at most 2.8 (minutes 60–90) and 1.4 (minutes 90–180). |
| Samples | Every 5 s, the measuring preload's `process.memoryUsage()` of each process: RSS, heap used, heap total, external and array buffers. With every sample the run takes the preloads' recordings of pool waits and jobs out of the processes, so the measurement's own records do not grow the heaps it measures (README step 7). Beside the run, read-only samplers of the wrapper read `/proc/<pid>/status` of both processes every minute (`VmRSS`, `RssAnon`, `RssFile`), their `smaps` every 5 minutes, and `flight_offers` every 5 minutes (below). |
| A first run, lost | A first run (M180, phase from 16:46 UTC on 18 November) was lost at its 78th minute when the machine stopped; it wrote no JSON and is not used here. Its progress lines (one sample every 5 minutes) showed the API at 347.6 MiB at minute 5 and 358.6 MiB at minute 75, and the worker at 202.8 and 237.0 MiB; its 1-minute load average reached 19.1 at minute 40 (other work on the machine). Incomplete, it decides nothing. |

### The run

| Run | Node | Started (UTC) | Load avg 1 min: start / end (mean / max over the phase), `nproc` 4 | Journeys completed / started | Bookings: issued at once / by the worker / reconciled | Exit |
|---|---|---|---|---|---|---|
| **R180** | 24.22.3 | 06:42:45 | 0.68 / 0.53 (1.8 / 22.4) | 27 720 / 27 720 (21 600 shoppers, 720 bookers, 5 400 staff) | 519 / 169 of the 173 deferred / 28 | 0 |

The phase took 10 802.5 s. Every answer was an expected one, no journey was skipped or still running at the end, and no shopper got a `429`. The longest wait of an `ota-ticketing` job was 1.8 s and of an `ota-bookings` job 16.8 s (the sync's bursts with the reserve of §8), against the 60 s of the plan. Garbage collection took 0.64 % of the API's phase (worst minute 3.07 %, in the busy first quarter of an hour) and 0.29 % of the worker's. The API peaked at 357.3 MiB, 410.7 MiB under its `MemoryMax`, and the worker at 222.1 MiB, 289.9 MiB under its own. Redis's used memory rose from 2.3 to 19.3 MiB, the traffic queues' completed jobs, which stay a day (§7).

### Memory per 30 minutes

Each figure's mean / most / last sample in MiB over the row's 5-second samples (about 360), and the share of the row's whole minutes spent in garbage collection. The last row also holds the run's last sample, 2.5 s after minute 180.

**API**

| Minutes | RSS | Heap used | Heap total | External | Array buffers | GC | Least heap used |
|---|---|---|---|---|---|---|---|
| 0–30 | 347.7 / 352.3 / 352.0 | 119.7 / 151.1 / 124.1 | 193.3 / 201.5 / 183.3 | 7.2 / 11.0 / 7.5 | 3.2 / 6.9 / 3.5 | 0.85 % | 88.2 |
| 30–60 | 353.4 / 354.8 / 354.1 | 122.8 / 160.8 / 121.6 | 197.5 / 205.3 / 201.4 | 7.2 / 10.1 / 6.4 | 3.1 / 6.1 / 2.3 | 0.74 % | 89.4 |
| 60–90 | 354.5 / 355.4 / 355.0 | 123.0 / 151.8 / 114.5 | 198.7 / 205.2 / 198.7 | 7.2 / 9.4 / 6.3 | 3.1 / 5.3 / 2.3 | 0.55 % | 89.7 |
| 90–120 | 355.3 / 356.1 / 355.6 | 123.6 / 158.6 / 121.4 | 199.5 / 206.0 / 197.7 | 7.2 / 9.5 / 7.7 | 3.1 / 5.4 / 3.6 | 0.55 % | 90.2 |
| 120–150 | 355.9 / 356.5 / 356.0 | 124.5 / 156.6 / 135.5 | 200.1 / 207.9 / 200.9 | 7.1 / 9.6 / 7.8 | 3.0 / 5.3 / 3.8 | 0.58 % | 94.0 |
| 150–180 | 356.3 / 356.9 / 356.3 | 124.8 / 158.0 / 104.8 | 200.2 / 208.3 / 203.2 | 7.1 / 10.1 / 5.7 | 3.0 / 6.1 / 1.6 | 0.58 % | 91.5 |

**Worker**

| Minutes | RSS | Heap used | Heap total | External | Array buffers | GC | Least heap used |
|---|---|---|---|---|---|---|---|
| 0–30 | 207.3 / 214.1 / 214.1 | 66.5 / 78.8 / 65.5 | 78.6 / 88.6 / 79.9 | 5.6 / 9.6 / 5.6 | 1.8 / 5.6 / 1.6 | 0.35 % | 58.1 |
| 30–60 | 215.7 / 218.3 / 218.3 | 68.8 / 93.3 / 67.3 | 82.2 / 100.7 / 81.7 | 5.8 / 10.1 / 5.6 | 1.8 / 6.1 / 1.6 | 0.31 % | 64.2 |
| 60–90 | 219.3 / 220.1 / 220.1 | 70.5 / 86.3 / 67.9 | 84.3 / 93.7 / 82.7 | 5.8 / 10.3 / 5.6 | 1.8 / 6.3 / 1.6 | 0.26 % | 66.3 |
| 90–120 | 220.6 / 220.9 / 220.9 | 70.7 / 86.6 / 67.9 | 85.1 / 93.9 / 82.2 | 5.8 / 10.2 / 5.6 | 1.8 / 6.2 / 1.7 | 0.26 % | 66.7 |
| 120–150 | 221.4 / 221.8 / 221.8 | 71.5 / 87.6 / 68.4 | 85.8 / 95.4 / 82.9 | 5.9 / 10.3 / 5.6 | 1.9 / 6.3 / 1.6 | 0.27 % | 67.1 |
| 150–180 | 222.0 / 222.1 / 222.1 | 71.3 / 86.3 / 73.1 | 85.7 / 97.2 / 85.7 | 5.8 / 9.5 / 6.1 | 1.8 / 5.5 / 2.1 | 0.27 % | 67.6 |

The last column, the least heap used of the row's samples (the heap just after a collection), is not in the report; it comes from the samples of the JSON, as do the standard errors below.

**Outside the JS heap.** `/proc/<pid>/status` at the 30-minute marks, in MiB (`VmRSS` / `RssAnon` / `RssFile`): the API 352.0 / 291.8 / 60.1 at minute 30, 355.1 / 295.0 / 60.1 at minute 90 and 356.6 / 296.5 / 60.1 at minute 180; the worker 214.6 / 154.4 / 60.2, 220.5 / 160.4 / 60.2 and 222.5 / 162.4 / 60.2. All the growth is anonymous memory; the mapped files stay. In the worker's `smaps` from minute 90 to minute 180, the main allocator arena (`[heap]`) grew by 0.5 MiB (15.0 to 15.5 MiB) and the other anonymous mappings (V8's pages, the other allocator arenas, the thread stacks) by 1.5 MiB (145.0 to 146.5 MiB), while its least heap used rose by about 1 MiB (66.7 to 67.6 over the rows above). In the API the main arena stayed at 18.6 MiB and the other anonymous mappings grew by 1.7 MiB.

### The slopes

The least-squares slope of each figure over its 5-second samples, in MiB per minute, with r² in brackets; minutes of the phase. A slope with r² near 0 is the saw-tooth of the collections around a flat line, not a trend.

| Process | Window (samples) | RSS | Heap used | Heap total | External | Array buffers |
|---|---|---|---|---|---|---|
| API | 30–90 (719) | +0.0432 (0.79) | +0.0176 (0.00) | +0.0603 (0.05) | +0.0000 (0.00) | −0.0004 (0.00) |
| API | **90–180** (1 079) | **+0.0166** (0.83) | **+0.0250** (0.00) | +0.0157 (0.01) | −0.0009 (0.00) | −0.0008 (0.00) |
| API | last 60: 120–180 (719) | +0.0141 (0.62) | +0.0219 (0.00) | +0.0188 (0.01) | −0.0001 (0.00) | −0.0001 (0.00) |
| Worker | 30–90 (719) | +0.1112 (0.95) | +0.0512 (0.07) | +0.0692 (0.19) | +0.0006 (0.00) | +0.0006 (0.00) |
| Worker | **90–180** (1 079) | **+0.0241** (0.94) | **+0.0100** (0.01) | +0.0113 (0.01) | +0.0001 (0.00) | +0.0001 (0.00) |
| Worker | last 60: 120–180 (719) | +0.0207 (0.87) | −0.0049 (0.00) | +0.0008 (0.00) | −0.0006 (0.00) | −0.0006 (0.00) |

Over minutes 90–180 the standard error of the API's heap-used slope is 0.016 MiB a minute (the slope is 1.5 of them from 0), and the slope of its least heap used per 5 minutes is +0.035 ± 0.029 (r² 0.08). The worker's RSS slope has a standard error of 0.0002, its heap-used slope 0.004, and the slope of its least heap used per 5 minutes is +0.011 ± 0.002 (r² 0.61).

### The verdict (step 4)

A process's memory settles if its RSS slope over minutes 90–180 is below 0.02 MiB a minute and its heap used's slope over the same window is not above that. (Since lead decision (30b) of 2026-11-19 the heap's test judges its floor after the collections instead; R180 judged so is [below](#what-the-lead-decided-2026-11-19).)

| Process | RSS slope, 90–180 | Heap used slope, 90–180 | Settles |
|---|---|---|---|
| API | +0.0166: below 0.02 | +0.0250: above 0.02 (r² 0.00) | **No**, on its heap slope |
| Worker | +0.0241: above 0.02 (r² 0.94) | +0.0100: not above | **No**, on its RSS slope |

By the rule neither process settles, so step 4's heap snapshots follow (below). The two cases differ:

- **The API's RSS settles; its heap slope is noise.** Its RSS slope fell from 0.043 (minutes 30–90) to 0.017 (90–180) and 0.014 (the last hour), about 1 MiB an hour. Its heap used swings between about 90 and 160 MiB with each collection, and the fit's r² of 0.00 and its standard error of 0.016 say the +0.025 is not a trend. Its least heap used per 30 minutes stayed within 88 to 94 MiB.
- **The worker grows slowly and slows down.** Its RSS slope fell from 0.111 to 0.024 and 0.021 MiB a minute (1.4 and 1.2 MiB an hour), with r² 0.87 to 0.95: a real rise, about half of it in its JS heap (its least heap used rose 1 MiB in the last 90 minutes) and half outside it. At the 90–180 rate the worker would use its 289.9 MiB of headroom in about 8 days, if it never slowed further and never restarted; every deploy restarts the units.

### Heap snapshots (step 4)

A second run, **D65b** (`--tenants 5 --minutes 65 --heap-snapshots api,worker`, phase 10:38–11:43 UTC, the same build, flags and Redis, exit 0, every answer expected), took a heap snapshot of both processes at minutes 30 and 60 of its phase (`--heapsnapshot-signal`). A heap snapshot collects the whole heap first, so it holds only live objects. A small script beside the run's outputs compared each pair by constructor: the objects' count, their own size and their retained size (the DevTools Summary's grouping, with retained sizes from the dominator tree of the snapshot's strong edges).

| Process | Live heap at minute 30 → 60 | Largest growers (minute 30 → 60) |
|---|---|---|
| Worker | 65.6 → 67.0 MiB (+1.36 MiB) | `(compiled code)` 166 410 → 169 839 objects, +1.06 MiB; `(hidden)` +0.13 MiB; `(array)` +0.12 MiB; `Object` +520 objects (+24 KiB own size); `PerformanceResourceTiming` 195 → 251 (+6 KiB: `fetch`'s resource timings, which Node keeps in a buffer of 250 by default); pdfmake's font objects (`TTFGlyph` 119 → 122) |
| API | 89.5 → 90.1 MiB (+0.61 MiB) | `(compiled code)` 201 321 → 202 193 objects, +0.43 MiB; `(hidden)` +0.17 MiB; then nothing above 2.3 KiB: `AbortSignal` and `Listener` +24 each, `WeakRef` +48, `Map` +24, the `pg` `Client`s 8 → 11 (connections the pool had open at that moment) |

By retained size the same: in the worker `(compiled code)` +1.09 MiB, the closures that hold it +0.91 MiB, `Object` +0.68 MiB and pdfmake's printer and fonts +0.15 MiB; in the API `(compiled code)` +0.44 MiB and its closures +0.32 MiB. No class of the application, of BullMQ, `ioredis`, `pg` or pino grew. What grows inside both heaps is V8's compiled code: functions compiled or optimised for the first time as the traffic reaches them, which the code that exists bounds. So the heap snapshots show no leak in the JS heap of either process. The rest of the worker's RSS growth is outside V8's heap (anonymous memory, above), which a heap snapshot cannot show.

Two lessons for such runs, now in [`../backend/test/load/README.md`](../backend/test/load/README.md): a first attempt (D65, from 09:50 UTC) sent `SIGUSR2`, which Nest's `enableShutdownHooks()` also takes as a shutdown signal: the worker closed itself at the first snapshot, and the run was stopped and discarded at minute 41. The script now sends `SIGWINCH`, and a 3-minute check (D3) showed both processes keep running with one snapshot per signal. And a snapshot costs memory the process keeps: after two, D65b's worker peaked at 456.3 MiB (55.7 MiB under its `MemoryMax`) and the API at 625.4 MiB. On the VM, under the units' limits, two snapshots of the worker would come close to its `MemoryMax`.

### What the run shows

1. **Neither process settles by the rule, and neither leaks in its JS heap.** The API's RSS settles (+0.017 MiB a minute over minutes 90–180, +0.014 over the last hour); its heap-used slope of +0.025 (r² 0.00) is the collections' saw-tooth, its least heap used stayed within 88 to 94 MiB, and its live heap grew 0.6 MiB in 30 minutes, almost all of it compiled code. The worker's RSS rose +0.024 MiB a minute over minutes 90–180 (r² 0.94) and +0.021 over the last hour, down from +0.111 over minutes 30–90; about half of it was its JS heap, which the snapshots show to be compiled code, and half anonymous memory outside it.
2. **Both stay far from their limits.** The API peaked at 357.3 MiB (410.7 MiB under its `MemoryMax`) and the worker at 222.1 MiB (289.9 MiB under). At the worker's rate over minutes 90–180, never slowing and never restarted, its headroom would last about 8 days; every deploy restarts both units.
3. **External memory and array buffers are flat** (slopes within ±0.001 MiB a minute): no `Buffer` or array buffer piles up. RSS, heap and garbage collection (0.64 % and 0.29 % of the phase) match §10's 30-minute run on Node 24.
4. **The run found one unbounded table instead:** `flight_offers` keeps every checkout's search (below).

### What the lead decided (2026-11-19)

Lead decisions (30a), (30b) and (30c) of 2026-11-19, approved by the owner with "yes to all"; recorded by FIX-W61-MEMORY. No unit's flags change.

- **(30a) The memory is accepted as measured; no new task now.** By step 4's rule neither process settles, but the API's RSS meets it (+0.017 MiB a minute), the worker's RSS rises +0.024 MiB a minute (about 1.4 MiB an hour), the heap snapshots show only V8's compiled code growing, and both stay far under their `MemoryMax`. Three hours cannot show whether the worker levels off, so the throwaway VM's checks of [`node-upgrade.md`](../../docs/mvp/runbooks/node-upgrade.md) §5 (the owner's rehearsal of X-020 and X-021) gain a step, step 9: the OTA worker and the API beside it run for at least 8 hours, up to 24, under traffic, with their memory sampled every minute and judged by the rule below; a process still rising by it after 8 hours becomes a follow-up task then. On the VM the step reads the units' RSS only: a unit's JS heap cannot be read without changing the unit (the runbook says why), so there the RSS part of the rule decides.
- **(30b) A later re-check judges the JS heap by its floor after the collections.** The floor is the least heap used of each window of 5 minutes, and its least-squares slope over the same minutes as the RSS rule (90–180) must not be above 0.02 MiB a minute; RSS keeps step 4's rule (a slope below 0.02 MiB a minute over minutes 90–180). The heap used's own slope stays in the report for information. `booking-load.mjs` computes it since FIX-W61-MEMORY (`--floor-minutes`, 5 by default; [`../backend/test/load/README.md`](../backend/test/load/README.md#three-hours-on-nodejs-24-obe-104)). *The window.* A floor window must hold at least one collection of the old generation, or its least sample is only the young generation's low point. In R180 the heap used fell between two 5-second samples in 44.5 % of the API's intervals and 36.6 % of the worker's, and over minutes 90–180 the least sample of every window of a minute or more came right after such a fall in both processes. The worker's falls are mostly its scavenges' (563 of its 789 falls were under 1.5 MiB, with its semi-space of 1 MiB) or of 2 MiB and more (213, its mark-compacts'), with 13 between; over minutes 90–180 those above 2 MiB came at most 2.0 minutes apart, as did those above 1.5 MiB. A sample cannot tell the API's scavenges (a semi-space of 32 MiB, and its large objects) from its mark-compacts, of which its garbage-collection observer counted 783 in the 180 minutes (the worker's 641), one every 14 seconds on average; its largest falls, above 32 MiB (up to 50 MiB in minutes 90–180, 51 MiB over the run), came at most 3.8 minutes apart over minutes 90–180. So every 5-minute window of minutes 90–180 held one of each, while one of the API's 3-minute windows held none (and over the whole run one of its 5-minute windows, minutes 15–20 in the busy first quarter of an hour, held none either). Five minutes is the fewest whole minutes that divide the rule's 90 and do so, and it leaves 18 floors to fit.
- **(30c) OBE-104's second acceptance criterion is met by its alternative** (§11 names the processes that do not settle, the heap-snapshot comparison and the follow-ups), so OBE-104 stays done.

**R180 re-judged by the heap floor.** A scratch script imported the new functions of `booking-load.mjs` and gave them R180's 2 159 raw samples from the run's JSON; the table and the slopes of the report came back unchanged, and the floors and the verdict below are new. Slopes in MiB a minute over minutes 90–180, r² in brackets:

| Process | RSS | Heap floor per 5 min (18 floors) | Heap used, for information | Settles by (30b) |
|---|---|---|---|---|
| API | +0.0166 (0.83): below 0.02 | +0.0351 (0.08), floors 90.2 to 102.6 MiB: above 0.02 | +0.0250 (0.00) | **No**, on its heap floor; recorded as inconclusive by measurement noise (lead decision (31a), below) |
| Worker | +0.0241 (0.94): not below 0.02 | +0.0112 (0.61), floors 66.7 to 68.2 MiB: not above | +0.0100 (0.01) | **No**, on its RSS |

By (30b)'s rule neither process settles either, each on one test:

- **The worker** fails on its RSS alone. Its heap floor rises a steady +0.011 MiB a minute (standard error 0.002; about 0.7 MiB an hour), under the bound: the part of its RSS rise that is its JS heap, which the heap snapshots show to be compiled code. Over the last hour its floor rose +0.0101 (r² 0.38), and over minutes 30–90 +0.0532 (r² 0.95), so it slows. The slope barely depends on the window: +0.010 to +0.013 for floor windows of 1 to 15 minutes.
- **The API** fails on its heap floor, whose slope (+0.035, standard error 0.029) is noise at the size of the bound: each 5-minute floor is the heap at the quietest collection of those 5 minutes, which depends on the requests in flight then (90 to 103 MiB). Over the last hour its floor rose +0.0141 (r² 0.01), and with floor windows of 1 to 15 minutes the slope over minutes 90–180 ranges from +0.009 to +0.068: with r² of at most 0.21 for windows of up to 11 minutes, while the windows of 12 to 14 minutes, which leave 6 or 7 floors and leave out the last 6 to 12 minutes, give +0.061 to +0.063 with r² 0.58 to 0.61 (15 minutes: +0.029, r² 0.19). Ninety minutes of the API's floors cannot resolve a slope of 0.02 MiB a minute; the VM's run of step 9 judges its RSS over 8 hours or more.

*Note (2026-11-19, lead decision (31a), approved by the owner, FIX-W62-DOCS):* the API's verdict by (30b) is recorded as **inconclusive by measurement noise**, not as memory that does not settle. With 5-minute floor windows its floor slope over minutes 90–180 is +0.0351 MiB a minute with r² 0.08 and a standard error of 0.029, larger than the 0.02 bound itself, and with floor windows of 1 to 15 minutes it ranges from +0.009 to +0.068, so ninety minutes of the API's floors cannot resolve the bound. The rule of (30b) and its 5-minute window stay as they are. The throwaway VM's run of 8 to 24 hours ([`node-upgrade.md`](../../docs/mvp/runbooks/node-upgrade.md) §5 step 9, judged on RSS) decides the API's memory, as it does the worker's.

The second run D65b (65 minutes, two heap snapshots) does not reach minute 90 and is not judged; its floors over its last 60 minutes (5–65) rose +0.0475 MiB a minute (r² 0.05) in the API and +0.0003 (r² 0.00) in the worker. Its JSON was written by the script as it stood during the run, before OBE-104's commit gave a run that is not a multiple of `--table-minutes` a shorter last row (`60-end`), so only its 30-minute rows differ when its samples are fed to the current functions; its slopes come back unchanged.

### A finding for the lead: `flight_offers` and the purge

Asked for by the lead on 2026-11-19, with no code change. Read-only samplers beside the run, as the test admin role, read `flight_offers` of the five tenant schemas every 5 minutes: the live rows (`pg_stat_user_tables`), the size of the table with its indexes and TOAST, the database's size, the searches and the expired ones still there; at each 30-minute mark also the exact `count(*)`; and the dead rows and autovacuum's runs.

| Minute | Rows (exact) | Searches (expired, not yet deleted) | `flight_offers` with indexes (MiB) | Database (MiB) |
|---|---|---|---|---|
| 0 | 1 500 | 11 (0) | 4.2 | 37.1 |
| 30 | 559 650 | 3 731 (17) | 1 284.4 | 1 434.4 |
| 60 | 813 150 | 5 421 (1 709) | 1 961.4 | 2 213.4 |
| 90 | 831 900 | 5 547 (1 834) | 2 037.8 | 2 377.9 |
| 120 | 848 550 | 5 657 (1 946) | 2 090.2 | 2 516.6 |
| 150 | 865 800 | 5 772 (2 061) | 2 139.6 | 2 651.4 |
| 180 | 884 100 | 5 894 (2 187) | 2 189.1 | 2 789.9 |

The 30-minute marks fall 13 minutes after a purge and 2 minutes before the next, so they show each cycle near its most rows; 3 minutes after each purge from minute 50 on the table held about 625 000 to 700 000. A search stores 150 offers, 0.344 MiB of `flight_offers` with its indexes (1 070.4 MiB for the first 3 110 searches, before any purge). At the end the table held 2 189 MiB of the database's 2 790 MiB; the rest is mostly `supplier_requests` (279 MiB, kept 90 days) and `idempotency_keys` (220 MiB, kept a day), as §6 item 5 expects. Autovacuum ran on the five tables 150 times and no sample found a dead row, so each purge's space was reused.

**Whether the OTA purges expired offers: yes.** The schedule `offers.purge` ([`jobs/schedulers.ts`](../backend/src/jobs/schedulers.ts), pattern `*/15 * * * *`, OBE-024) adds a `fan-out` job to the queue `ota-maintenance` every 15 minutes of the clock; the fan-out ([`jobs/fan-out.ts`](../backend/src/jobs/fan-out.ts)) adds one `offers.purge` job per active or suspended tenant to the same queue; `OffersPurgeProcessor` ([`shopping/offers-purge.processor.ts`](../backend/src/shopping/offers-purge.processor.ts)) deletes up to 500 of the tenant's expired searches, oldest first (`JOB_BATCH_LIMITS.searchPurge`, [`jobs/limits.ts`](../backend/src/jobs/limits.ts)), and the foreign keys cascade each delete to the search's offers (`flight_offers.search_id … ON DELETE CASCADE`), upsells and priced offers. A full batch enqueues the job again, at most 20 times a run (`MAX_CONTINUATIONS`): up to 10 500 searches per tenant every 15 minutes. A search expires `offer_ttl_minutes` after it was made (30 by default, 5 to 240 per storefront), so its offers live 30 to 45 minutes. In the run the 60 `offers.purge` jobs, about 370 searches each, took at most 1.6 s.

**What the purge keeps: the whole answer behind every checkout, for good.** A search stays while a checkout references one of its priced offers (`checkouts.priced_offer_id` and `base_priced_offer_id`, `ON DELETE RESTRICT`; [OADR-0002](adr/0002-offer-and-priced-offer-caching.md) point 6, [data model §6](data-model.md)), and no job deletes checkouts: `retention.daily` ([`jobs/retention.processor.ts`](../backend/src/jobs/retention.processor.ts)) purges `supplier_requests`, `queue_snapshots`, `idempotency_keys` and expired sessions, reset tokens and booking access tokens, and keeps bookings with their checkouts as financial records. So every checkout, paid or abandoned, keeps all 150 offers of its search (up to 250), though it bought one. At minute 175 the tenants held 1 614 expired searches; 587 of them were held by a checkout, and the 527 that had expired more than 15 minutes earlier (which the purge at 09:30 UTC had passed) held 79 050 offers. That is why the table kept growing from minute 60 to minute 180: by about 590 rows a minute (70 950 in 120 minutes, about 473 searches' offers), the run's 4 checkouts a minute × 150 offers, and by 1.9 MiB a minute (228 MiB in 120 minutes), 0.48 MiB per search it kept. That is more than the 1.4 MiB a minute that 0.344 MiB per search would give: the rows kept took 3.3 KiB each with the indexes, against 2.35 KiB in the first 25 minutes, before any purge, so the space the purges freed was not refilled as densely. Without them, the table would have stayed at the size of the last 30 to 45 minutes of searches, about 2 GiB at the run's 2 searches a second (§6 item 5 counted only that part).

**What it means for a real VM's disk.** The live offers stay bounded by the search rate, as §6 item 5 says: about 0.34 MiB × the searches of the last 45 minutes (0.9 GiB at one search a second). The offers kept by checkouts grow with the checkouts and are never deleted: about 0.34 GiB per 1 000 checkouts at the density of the first fill and 0.47 GiB at the rate this run's table grew (0.56 and 0.78 GiB with 250 offers per search). At 100 checkouts a day that is about 12 to 17 GiB a year; at 1 000 a day about 120 to 170 GiB a year, more than the 112 GB at which [deployment §14](../../docs/mvp/deployment-single-vm.md#14-capacity-limits-of-one-vm) resizes the 160 GB disk; at the run's rate (5 760 a day) about 1.9 to 2.7 GiB a day. So nothing breaks at launch: at 100 checkouts a day the disk holds years of it. But of the three lines (the live offers, `supplier_requests`' 90 days and these), it is the only one without a bound, and it grows with the bookings the OTAs want. It was a decision for the lead, not a change of this task: for example, keep only the offer and priced offers a checkout references and let the purge delete the rest of its search, or end the hold for checkouts that never became bookings after a while. The development PostgreSQL ran autovacuum less often than the VM's (see Set-up); with the purge's space reused either way, that does not change the growth.

**Decided** (lead decision (30d) of 2026-11-19, approved by the owner; recorded by FIX-W61-MEMORY): the offers a checkout keeps for good get a bound. A follow-up task, **OBE-105** (M6, after the launch, a launch exception under [ADR-0025](../../docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 4), applies the dated revision of [OADR-0002](adr/0002-offer-and-priced-offer-caching.md) point 6 of 2026-11-19: it lets `offers.purge` delete the offers no checkout references, also in an expired search that checkouts hold. Until OBE-105 runs, the capacity watch of [deployment §14](../../docs/mvp/deployment-single-vm.md#14-capacity-limits-of-one-vm) includes the size of `flight_offers` (§9).

## 12. Search through the ingestion engine: before and after phase D (OBE-123, 1 December 2026)

Phase D of the multi-supplier work (OBE-115 to OBE-122, after OBE-109's golden baseline) moved `flights.search`, `flights.price` and `flights.upsell` behind the ingestion engine and the Amadeus adapter ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 13; [OADR-0019](adr/0019-supplier-ingestion-engine-and-adapters.md) items 1 and 3). The exit of that phase is a golden comparison that stays byte-equal and the search load test repeated through the engine ([multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.2 and §6, plan key E2-16). This section records both. No source of the backend changed.

### Set-up

| Item | Value |
|---|---|
| Code | **Before:** `9fb19a9a`, the parent of OBE-109's commit `39a3cba9`: the code whose answers the golden baseline recorded, before any task of phase D. **After:** `764873f9`, the base of wave 78, with every task of phase D merged; its backend source is that of `3f42c7fd`. The after code holds more than phase D: 38 of the 78 commits between the two touch `ota/backend/src`, among them the source columns and the table `flight_search_sources` (OBE-113), the engine (OBE-114), the supply registry read from the platform (OBE-146) and the supply ids (OBE-147). Each side ran its own `search-load.mjs`; the two differ only in how they write the platform rows of the run (X-075's builders after), not in what they measure. |
| Builds | Each side in a worktree of its own, with its own install (`pnpm install --frozen-lockfile --offline`, the same third-party versions) and build (`pnpm build --filter=@velexis/ota-backend... --force`: 11 tasks, none from the cache), on Node v24.22.3. The API ran with the unit's `NODE_OPTIONS` (`--max-old-space-size=640 --max-semi-space-size=32`) and its `MemoryMax=768M`, which the script reads from `deploy/systemd/velexis-ota-api.service`; that file and `tools/perf` are the same in both commits. |
| Machine | 4 vCPUs (`nproc` 4; Intel Xeon @ 2.30 GHz), 15.7 GiB RAM, Linux 6.18.44 x64, PostgreSQL 16.15 with the development defaults, the shared development Redis 7.0.15 (the script's database 14). The machine is shared with another agent's builds and tests. |
| The lock and the load | The series waited until no other agent held the end-to-end lock and the 1-minute load average was below 1.0 (0.70 at 16:48:43 UTC). Then it held that lock and ran the six runs back to back, before and after in turn (B1, A1, B2, A2, B3, A3), in 4.5 minutes. The lock of the root test suites was free at the start of each run. The 1-minute load average, sampled every 5 s beside the runs, stayed between 0.51 and 1.85. Each run's report and JSON were saved outside the repository as the run ended. |

### The golden comparison (step 1)

`golden-shopping.int.test.ts` passes at `764873f9` (37 tests), and its 40 golden files under `ota/backend/test/supply/golden/` are byte-equal with their first recording in OBE-109's commit `39a3cba9`: `git diff 39a3cba9 764873f9 -- ota/backend/test/supply/golden/` prints nothing. So the Amadeus request bodies, the `supplier_requests`, `flight_offers` and `priced_offers` rows and the API answers of search, price and upsell are those of before phase D. Since `39a3cba9` the test file changed only in its set-up: X-075's builders write its platform rows, and OBE-113 narrowed the type of a row it reads. A one-character change of a golden file (the `max` in the query of the SIMPLE search) failed the test, and the file was restored. The rows are compared on the columns OBE-109 recorded, so the supply ids that OBE-147's writers set are outside the comparison.

### The runs: `search-load.mjs --visitors 10 --searches 200 --offers 250`, three per side

The task's Verify run, as in §10, on two tenants. The API asks Amadeus for the storefront default of 150 offers (lead decision (15i)), so every answer had 150. Every run had 0 unexpected answers and exited 0. "−delay" subtracts the stub's 300 ms; "−Amadeus" subtracts the search row's `duration_ms`. A run's phase took 35.5 to 37.2 s. "CPU per journey" is the script's figure for the CPU of a search: a journey is one search, its first results page and the price of its first offer, as in §4, §5 and §10.

| Run | Code | Started (UTC) | Load avg 1 min: start / middle / end (`nproc` 4) | Journeys completed / refused | search p50 / p95 | search p50 −delay | **search p95 −delay** | search p95 −Amadeus | listResults p95 | price p95 −delay | API CPU (s) | CPU per journey (ms) | RSS after start / peak (MiB) | GC share of the phase | Event-loop delay p99 / max |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| B1 | `9fb19a9a` | 16:48:43 | 0.70 / 0.78 / 0.51 | 188 / 12 | 379 / 608 | 79 | **308** | 284 | 49 | 114 | 13.1 | 69 | 304 / 347 | 1.49 % | 16 / 67 |
| A1 | `764873f9` | 16:49:29 | 0.51 / 1.39 / 1.12 | 185 / 15 | 370 / 675 | 70 | **375** | 341 | 57 | 112 | 14.4 | 78 | 306 / 353 | 1.68 % | 17 / 51 |
| B2 | `9fb19a9a` | 16:50:14 | 1.12 / 0.79 / 0.79 | 181 / 19 | 367 / 572 | 67 | **272** | 250 | 45 | 100 | 12.3 | 68 | 304 / 343 | 1.43 % | 17 / 31 |
| A2 | `764873f9` | 16:50:59 | 0.79 / 1.85 / 1.67 | 182 / 18 | 392 / 664 | 92 | **364** | 345 | 67 | 128 | 13.4 | 74 | 304 / 352 | 2.17 % | 18 / 37 |
| B3 | `9fb19a9a` | 16:51:44 | 1.67 / 1.65 / 1.25 | 185 / 15 | 378 / 645 | 78 | **345** | 315 | 80 | 157 | 14.5 | 79 | 304 / 352 | 1.61 % | 18 / 39 |
| A3 | `764873f9` | 16:52:29 | 1.25 / 0.88 / 0.94 | 185 / 15 | 387 / 700 | 87 | **400** | 382 | 69 | 152 | 15.0 | 81 | 305 / 349 | 1.79 % | 17 / 74 |

**Per side.** The three runs of each, their range and median; the last column compares the medians before they are rounded.

| Figure | Before (`9fb19a9a`) | After (`764873f9`) | After against before |
|---|---|---|---|
| `flights.search` p95 −delay (ms), the budget's figure | 272–345, median 308 | 364–400, median 375 | **+21.7 %**; within 500 ms on both sides |
| `flights.search` p50 −delay (ms) | 67–79, median 78 | 70–92, median 87 | +12.0 % |
| `flights.search` p95 −Amadeus (ms) | 250–315, median 284 | 341–382, median 345 | +21.3 % |
| `flights.search` p95 (ms) | 572–645, median 608 | 664–700, median 675 | +11.0 % |
| `flights.listResults` p95 (ms) | 45–80, median 49 | 57–69, median 67 | +36.6 % |
| `flights.price` p95 −delay (ms) | 100–157, median 114 | 112–152, median 128 | +12.3 % |
| API CPU per completed journey (ms) | 68–79, median 69 | 74–81, median 78 | **+12.4 %** |
| API RSS after start / peak (MiB) | 304 / 343–352 | 304–306 / 349–353 | peak +5 MiB in the medians |
| Under the API's `MemoryMax` of 768 MiB at the peak (MiB) | 416–425 | 415–419 | — |
| GC: share of the phase | 1.43–1.61 % | 1.68–2.17 % | — |
| `429` share of the search attempts | 36.5–38.3 % | 34.9–39.7 % | — |
| `flight_offers` per completed search (KiB) | 352 | 352 | — |

### The review's re-runs

The task's review ran the six runs again, the same way, at 17:42–17:47 UTC: `9fb19a9a` in a worktree of its own with the same install and build, and the task's branch head `3828b716`, whose backend source and load script are those of `764873f9` (it changes only this page), in turn, back to back under the end-to-end lock. The series started at a 1-minute load average of 0.92 with the lock of the root test suites free. Another agent took that lock as RA1 started, and the load average stayed between 1.05 and 2.10 from RB1's end to RA2's middle; RB3 and RA3 ran at 0.55 to 0.83. Every run had 0 unexpected answers and exited 0. The raw reports are outside the repository, as for the six runs above.

| Run | Code | Started (UTC) | Load avg 1 min: start / middle / end (`nproc` 4) | Journeys completed / refused | search p50 / p95 | search p50 −delay | **search p95 −delay** | search p95 −Amadeus | listResults p95 | price p95 −delay | API CPU (s) | CPU per journey (ms) | RSS after start / peak (MiB) | GC share of the phase | Event-loop delay p99 / max |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| RB1 | `9fb19a9a` | 17:42:09 | 0.92 / 0.73 / 1.36 | 181 / 19 | 379 / 640 | 79 | **340** | 318 | 61 | 130 | 13.8 | 76 | 300 / 377 | 1.85 % | 18 / 56 |
| RA1 | `3828b716` | 17:42:54 | 2.05 / 1.96 / 1.85 | 189 / 11 | 404 / 678 | 104 | **378** | 353 | 57 | 146 | 14.9 | 79 | 302 / 347 | 2.34 % | 19 / 55 |
| RB2 | `9fb19a9a` | 17:43:41 | 1.85 / 1.50 / 1.49 | 187 / 13 | 392 / 586 | 92 | **286** | 276 | 61 | 122 | 15.6 | 83 | 301 / 370 | 1.82 % | 19 / 50 |
| RA2 | `3828b716` | 17:44:27 | 1.49 / 1.05 / 0.81 | 187 / 13 | 379 / 711 | 79 | **411** | 371 | 82 | 143 | 15.4 | 82 | 304 / 348 | 1.71 % | 17 / 38 |
| RB3 | `9fb19a9a` | 17:45:13 | 0.81 / 0.59 / 0.57 | 180 / 20 | 384 / 601 | 84 | **301** | 281 | 64 | 118 | 15.1 | 84 | 304 / 347 | 1.63 % | 18 / 38 |
| RA3 | `3828b716` | 17:45:57 | 0.57 / 0.70 / 0.57 | 180 / 20 | 391 / 694 | 91 | **394** | 354 | 62 | 141 | 15.9 | 88 | 304 / 348 | 1.85 % | 18 / 49 |

| Figure (the review's runs) | Before (`9fb19a9a`) | After (`3828b716`) | After against before |
|---|---|---|---|
| `flights.search` p95 −delay (ms), the budget's figure | 286–340, median 301 | 378–411, median 394 | **+30.9 %**; within 500 ms on both sides |
| `flights.search` p50 −delay (ms) | 79–92, median 84 | 79–104, median 91 | +7.6 % |
| `flights.search` p95 −Amadeus (ms) | 276–318, median 281 | 353–371, median 354 | +26.0 % |
| `flights.price` p95 −delay (ms) | 118–130, median 122 | 141–146, median 143 | +17.7 % |
| API CPU per completed journey (ms) | 76–84, median 83 | 79–88, median 82 | **−1.6 %** |
| API RSS peak (MiB) | 347–377 | 347–348 | — |

### What the runs show

1. **The budget is met before and after.** The `flights.search` p95 without the stub delay was 272–345 ms before phase D and 364–400 ms after it, against the 500 ms of OBE-028 (§2). The slowest run, A3, kept 100 ms of it. In the review's re-runs it was 286–340 ms before and 378–411 ms after; the slowest, RA2, kept 89 ms. The review's run of the Verify command on the final tree, outside the series and on a busier machine (1-minute load average 1.25 at its start, 5-minute 4.63), gave 444 ms. So step 5's stop (met before, missed after) does not apply, and no decision is needed.
2. **A search takes longer after.** In the medians of three, the p95 without the stub delay rose by 21.7 % (375 against 308 ms) and the p50 by 12.0 % (87 against 78 ms). Every after run had a higher search p95 than every before run (the ranges do not overlap), at 1-minute load averages between 0.5 and 1.9 on both sides. The review's re-runs show the same: +30.9 % in the medians of the p95 (394 against 301 ms), again with ranges that do not overlap. The price rose in both series, with ranges that overlap in the first and not in the review's; the results page rose in the first and barely changed in the review's (+1.6 % in the medians).
3. **The API's CPU per journey did not change beyond the spread between runs.** It was 12.4 % higher after in the medians of the first series (78 against 69 ms), with ranges that overlap (68–79 and 74–81 ms), and 1.6 % lower after in the review's (82 against 83 ms), with ranges that overlap too. So the runs show the search taking longer, not a measured rise of the API's CPU.
4. **The runs do not say which change costs what.** The after code holds every task merged since `9fb19a9a` (Set-up), not phase D alone, and the script does not split the API's CPU between them. The after code also writes one `flight_search_sources` row per search, which the script's statement timer does not list (`MEASURED_TABLES` of `search-load.mjs`).
5. **Memory, garbage collection and storage barely changed.** RSS after start was 304–306 MiB on both sides and its peak 343–352 MiB before against 349–353 MiB after, 414.6 MiB or more under the unit's `MemoryMax`; in the review's re-runs the peak was 347–377 MiB before and 347–348 MiB after. Garbage collection took 1.43–1.61 % of a phase before and 1.68–2.17 % after. A completed search stored 352 KiB of `flight_offers` on both sides, and the Amadeus buckets refused about the same share of the searches (35 to 40 %).

## 13. Booking through the ingestion engine: before and after phase E (OBE-141, 10 December 2026)

Phase E of the multi-supplier work moved the booking flow behind the ingestion engine and the Amadeus adapter: Create order, Check payable, Request ticketing, Read order, Update order, Cancel or release and Find order ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 13 and 19; [OADR-0019](adr/0019-supplier-ingestion-engine-and-adapters.md) items 1 and 2). The exit of that phase is a golden booking comparison that stays byte-equal, the end of the business modules' adapter imports, and the booking load test of §6 repeated through the engine ([multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.2 and §6, plan key E3-18). OBE-141 took the last adapter imports out of `ota/backend/src` outside `src/supply/` and deleted X-060's exception list (`eslint.config.mjs`; [backend README](../backend/README.md), the supplier boundary).

### Set-up

| Item | Value |
|---|---|
| Code | **Before:** `04f59f12`, the merge base of OBE-124's commit `b45d01fd`: the code whose requests and rows the golden booking files recorded. It already holds the phase-E tasks that merged before OBE-124 (OBE-130, OBE-131, OBE-135, OBE-136, OBE-138 and OBE-139: the extras, the card-fee quote, Find order, Cancel or release, the Amadeus tools class and the optional members), but not the order steps: OBE-124 to OBE-128, OBE-132 to OBE-134, OBE-137, OBE-140, OBE-142 and OBE-144 merged between the two. **After:** the task's head, its steps 2 and 3 on top of the wave-84 base `a6fde4c9`, with every task of phase E merged: built from the task branch's first commit (`fb6c2968`, local, folded into OBE-141's one commit by its review, which changed only comments, unit tests and type-only imports after the run). The after code holds more than phase E: 31 of the 145 commits between `04f59f12` and the wave-84 base touch `ota/backend/src` (OBE-141's own beside them), among them phase G's console and customer answers for a Velexis source (OBE-150 to OBE-156), the supply rules bound to the engine (OBE-190, OBE-191, OBE-193) and the PKFare client (OBE-159). `booking-load.mjs`, `tools/perf` and the two systemd units are the same in both commits, so each side ran its own copy of one script. |
| Builds | Each side in a worktree of its own, with its own install (`pnpm install --frozen-lockfile`, the same third-party versions) and build (`pnpm build --filter=@velexis/ota-backend... --force`: 11 tasks, none from the cache), on Node v24.23.0. The API and the worker ran with their units' flags and `MemoryMax`, which the script reads from `deploy/systemd/`. |
| Machine | 4 vCPUs (`nproc` 4; Intel Xeon @ 2.30 GHz), 15.7 GiB RAM, Linux 6.18.44 x64, PostgreSQL 16.16 with the development defaults (`max_connections` 400 here, 100 on the VM), Redis 7.0.15: an instance of the runs' own on port 6391, started as the VM's (`maxmemory 512mb`, `noeviction`) before each run and shut down after it. The machine is shared with other agents' builds and tests. |
| The lock and the load | Both runs held the machine-wide end-to-end lock, back to back (before, then after), and each started once the 1-minute load average was below 2.0: 1.83 at 22:01:21 UTC (before) and 0.35 at 22:32:44 UTC (after), `nproc` 4. The lock of the root test suites was not held: other agents' tests could run beside them. During the before run's 18th to 24th minute another agent's work raised the 1-minute load average to 16.7 (the timeline below); the after run's highest was 5.6. Each run's report, JSON and `uptime` before and after were saved outside the repository as it ended. |

### The golden comparison (step 1)

`golden-booking.int.test.ts` passes on the task's head, and the golden booking files under `ota/backend/test/supply/golden/booking/` (cancel, complete, reconcile, refresh, sync, ticketing, update) are byte-equal with their first recording in OBE-124's commit `b45d01fd`: `git diff b45d01fd HEAD -- ota/backend/test/supply/golden/booking/` prints nothing, and the run leaves them unchanged. So the Amadeus request bodies and the `supplier_requests` rows of the booking flow are those of before phase E. The nine booking integration files pass too; phase E changed them in import paths only (OBE-141's commit body names the hunks of OBE-150 and OBE-154 in three of them, which are not phase E's).

### The runs: `booking-load.mjs --tenants 5 --minutes 30`, one per side

The task's Verify run, with the defaults of §6 (120 shopper, 4 booker and 30 staff journeys a minute; the stub holding every answer 300 ms; 1 booking in 4 issued by the worker, 1 in 25 with a lost answer for the reconciliation). Both exited 0: every answer was an expected one (no `429` on either side), no journey was skipped or still running at the end, and 4 620 of 4 620 journeys completed (3 600 shoppers, 120 bookers, 900 staff) with 87 bookings issued at once, 29 deferred to the worker and 4 reconciled.

| Run | Code | Started (UTC) | Load avg 1 min: start → end (mean / max over the phase), `nproc` 4 | Journeys | Exit |
|---|---|---|---|---|---|
| B | `04f59f12` | 22:01:21 | 1.83 → 0.29 (3.5 / 16.7) | 4 620 / 4 620 | 0 |
| A | OBE-141's head | 22:32:44 | 0.35 → 1.34 (1.7 / 5.6) | 4 620 / 4 620 | 0 |

**The figures of §6 against their budgets.** RSS at the start of the phase (after the warm-up) → peak → end.

| Figure | Before (B) | After (A) | Budget |
|---|---|---|---|
| API RSS (MiB) | 346 → **371** → 215 | 357 → **380** → 218 | `MemoryMax` 768: peak 48.4 % and 49.5 % |
| API headroom under `MemoryMax` at the peak (MiB) | 396.7 | 387.9 | at least 64 (ADR-0029) |
| API heap used, peak (MiB) | 159 | 161 | V8 limit 736 |
| API CPU, share of one core | 18.4 % (331 s) | 18.2 % (329 s) | — |
| API garbage collection, share of the phase | 0.75 % | 0.68 % | at most 5 % (ADR-0029) |
| API event-loop delay p99 / max (ms) | 16 / 100 | 15.5 / 57 | — |
| Worker RSS (MiB) | 168 → **208** → 180 | 190 → **210** → 172 | `MemoryMax` 512: peak 40.6 % and 40.9 % |
| Worker headroom under `MemoryMax` at the peak (MiB) | 304.1 | 302.4 | at least 64 (ADR-0029) |
| Worker heap used, peak (MiB) | 84 | 85 | V8 limit 400 + young generation |
| Worker CPU, share of one core | 3.4 % (61 s) | 3.2 % (59 s) | — |
| Worker garbage collection, share of the phase | 0.35 % | 0.31 % | at most 5 % (ADR-0029) |
| Client connections to the run's database, most at once | 17 (API 10, worker 7, worker health 1, fixture 1) | 17 (API 10, worker 8, worker health 1, fixture 1) | pools API 20, worker 10; `max_connections` 100 on the VM |
| Pool waits p95 / max (ms) | API 0.1 / 55; worker 13 / 121 (at most 4 waiting) | API 0.1 / 34; worker 11 / 47 (4) | — |
| Redis used memory (MiB) | 2.2 → **6.1** → 6.0; RSS peak 12.2 | 2.3 → **6.1** → 5.9; RSS peak 12.6 | `maxmemory` 512 |
| `ota-ticketing` (`ticketing.issue`): jobs, wait p95 / **max** (ms) | 27, 1 565 / **1 579** | 25, 1 525 / **1 549** | 60 s (`--queue-budget-s`) |
| `ota-bookings` (`booking.sync`, `booking.reconcile`): jobs, wait p95 / **max** (ms) | 220, 13 882 / **15 949** | 204, 13 682 / **15 687** | 60 s |
| `flights.search` p95 without the stub delay (ms) | **106** | **109** | 500 (§2) |

**Latency of the expected answers (ms, p95; B and A).** Client-side, from sending to the last byte; the stub holds every Amadeus answer 300 ms.

| Operation | Count | B p50 / p95 | A p50 / p95 |
|---|---|---|---|
| `flights.search` | 3 720 | 375 / 406 | 373 / 409 |
| `flights.listResults` | 3 720 | 17 / 32 | 16 / 30 |
| `flights.price` | 3 720 | 341 / 363 | 339 / 360 |
| `checkout.create` | 120 | 27 / 40 | 30 / 48 |
| `checkout.updatePayment` (card fee: Flight Offers Price) | 120 | 343 / 357 | 337 / 359 |
| `checkout.completeWithAirlineCard` | 116 | 449 / 502 | 429 / 479 |
| `checkout.completeWithAirlineCard`, lost answer (`504` as asked) | 4 | 30 422 / 30 428 | 30 369 / 30 403 |
| `bookings.get` (the guest's cookie) | 116 | 25 / 39 | 25 / 44 |
| `console.bookings.list` | 900 | 12 / 19 | 12 / 21 |
| `console.bookings.get` | 900 | 31 / 45 | 30 / 46 |
| `console.payments.list` | 900 | 14 / 35 | 14 / 36 |
| `console.supplierRequests.list` | 900 | 11 / 32 | 11 / 29 |

### What the runs show

1. **Every budget of §6 is met before and after.** Both processes stayed under half of their `MemoryMax` (API peak 371 and 380 MiB of 768, worker 208 and 210 MiB of 512), more than 300 MiB above ADR-0029's 64 MiB of headroom; no booking-critical job waited longer than 16 s against the 60 s of OADR-0014's follow-up; garbage collection took at most 0.75 % of a phase; 17 connections at most, within both pools; Redis used 6.1 MiB of its 512; and the search's p95 without the stub delay was 106 and 109 ms against 500 ms. So step 5's stop (met before, missed after) does not apply, and no decision is needed.
2. **The booking flow through the engine costs nothing the runs can see.** The completion's p95 was 502 ms before and 479 ms after, the API's CPU 331 and 329 s, the worker's 61 and 59 s, and the queue waits within 0.3 s of each other. The API's RSS was about 9 MiB higher after from the start of the phase to its end, and the worker's at the start (190 against 168 MiB) with the same peak; one run per side cannot tell that from the spread between runs (§6's V1 and V2 differed by 6 MiB).
3. **The sync's longest wait is twice §6's, on both sides.** `ota-bookings` waited at most 15.9 s before and 15.7 s after, against §6's 6.8 s, with about as many `booking.sync` jobs (214 and 198 against §6's 221). Each sync job ran longer: its run p95 was 1.6 s before and 1.4 s after, against §6's 0.5 s, so the queue's 4 workers took longer to work through a scan's burst. The runs do not show why a sync job runs longer than on 11 November; it is the same before and after phase E, and the longest wait is a quarter of the budget.
4. **The runs do not say which change costs what.** The after code holds every task merged since `04f59f12`, not phase E alone (Set-up). The before run met a burst of another agent's work (1-minute load average up to 16.7 in its 18th to 24th minute); its completion p95 of that window (744 ms) is the one figure it moved.

## 14. The cost of Velexis's rules on search: measured first, then within the 500 ms budget at 1000 searches (OBE-220, 21 December 2026)

OBE-194 added `--rules <n>` to `search-load.mjs`; its timed series of step 5 became OBE-220 (§9). Wave 90 took that series twice (OBE-194's notes of 2026-12-20 in the agent task plan): on OBE-192's merge, 8 of 10 runs at 100 rules missed the 500 ms budget; on FIX-W90-RULES-MEMO's merge all three 100-rule runs and the review's Verify run did, while the 0-rule runs had grown slower. The owner's go for wave 91 chose option (B): measure first, with no code change, then choose (A), (C), (D) or (E). This section records that measurement: three series, a calibration of the machine before and after each, and the start-time breakdown of every run of wave 90 and of this section. The measurement changed no code and claimed nothing about the budget: only OBE-220's step 1, under the owner's choice, could. On 2026-12-21 the owner then chose "(D) Change the count (Recommended)", "All of 1000 searches (Recommended)", "Yes, merge the record (Recommended)" and "Yes, widen to the README (Recommended)": OBE-220's Verify runs 1000 searches and its p95 counts every search, the start included, with the 500 ms budget unchanged; this record merges; and the load README's series command runs 1000 searches. The last subsection quotes the answers, gives the lead's readings of them and records the Verify runs taken under them.

### Set-up

| Item | Value |
|---|---|
| Code | `03d29cda02db`, the dev tip after FIX-W91-REQUEST-ID's merge, with OBE-194 (`d19d71cb`) and FIX-W90-RULES-MEMO (`f8afcf5e`). Its load path is that of wave 90's round 2: `search-load.mjs` is the same file, and `ota/backend/src` differs from round 2's by four comment lines (`git diff --stat b46dad55 03d29cda -- ota/backend/src ota/backend/test/load tools/perf tools/amadeus-stub packages deploy/systemd` prints nothing). Every run printed `03d29cda02db` without `+changes`: the series ran before this page was touched. |
| Build | One forced build at 13:29 UTC (`pnpm build --filter=@velexis/ota-backend... --force`: 12 tasks, none from the cache, 21.4 s), on Node v24.23.0, before the first series; no `db:migrate` and no `dev:keys` (the script builds its own database and key files). The API ran with the unit's `NODE_OPTIONS` (`--max-old-space-size=640 --max-semi-space-size=32`) and `MemoryMax=768M`, read from `deploy/systemd/velexis-ota-api.service`. |
| Machine | 4 vCPUs (`nproc` 4; Intel Xeon Processor @ 2.30 GHz, every CPU at 2300 MHz in `/proc/cpuinfo` at every calibration), 15.7 GiB RAM, Linux 6.18.44 x64, up since about 10:55 UTC; PostgreSQL 16.16 and Redis 7.4.12 in containers (the script's database 14), as every run's JSON names them. Wave 90's 29 runs named 2.10 GHz in their CPU model, so this section's own 0-rule runs and calibrations are its baseline, and wave 90's figures are context. |
| Calibration | Before and after each series, without a lock and outside the timed runs (about 3 s): `nproc`, the CPU model and the MHz of every CPU (`/proc/cpuinfo`), `uptime`, `/proc/loadavg`, the first line of `/proc/stat`, and the command below three times, in three processes. Each process runs one untimed and nine timed repeats of the same work in one JavaScript thread (an integer hash loop of 10 million steps, then 200 JSON round trips of 150 offer-like objects and 60 sorts of 2 000 numbers from a fixed seed) and prints the median of the nine, the medians of the integer part and of the JSON-and-sort part, and a check value that is the same on every run. The calibration gives two readings: the least of the three medians, and the least integer part, the core's speed alone. Only a least integer part above about 11.7 ms (10 % above the 10.6 ms of the prep's trial) reads as a change of the machine. The least of the three is reported but never used alone as evidence: in the prep's 30 calibrations on this machine, quiet and without a lock, it was 67.6 to 94.3 ms while the least integer part stayed at 10.5 to 10.9 ms, because the JSON-and-sort part of one process can take much longer than another's seconds apart (57.0 to 107.4 ms in the prep's first ten calibrations). The steal share of a series is the steal ticks over the ticks of fields 2 to 9 of `/proc/stat`'s `cpu` line, from the calibration before to the one after; a run's own share is taken the same way around it. |
| The lock and the load | Each series first waited, without the locks, for a 1-minute load average below 1.0, polled every 10 s; each wait ended at its first poll (C at 0.76 at 13:29:55, W at 0.39 at 13:38:04, L at 0.49 at 13:46:43 UTC). Then it took the lock of the root test suites and the end-to-end lock, at once each time, and ran the calibration, its nine runs back to back and the calibration again in one command, with the load average sampled every 5 s beside it; the locks were released between the series. No other agent's heavy work ran during a series. The most sampled 1-minute load average of a run, from 5 s before its start to its end, was 1.07 to 1.59 in C, 0.62 to 1.63 in W and 0.80 to 2.03 in L. No run passed a load average of 6, above which it would have been run again, and no run failed, so none was run again. |
| Options | All: `node ota/backend/test/load/search-load.mjs --visitors 10 --offers 150 --rules <n> --json <file>` from the worktree's root, n = 0, 10 and 100 in turn, three times (0, 10, 100, 0, 10, 100, 0, 10, 100), the other options at their defaults (2 tenants, the stub's 300 ms, no think time, 2 retries, `APP_ENV` `production`, Redis database 14, the 500 ms budget). **C** (control): `--searches 200` with the default warm-up of one journey per visitor (10 in all): the method and command of OBE-220's step 1 before the owner's answers of 2026-12-21, with `--json`, and its 100-rule runs are OBE-220's Verify command before those answers, with `--json`. **W** (warm-up): `--searches 200 --warmup 5` (50 warm-up journeys), then the same 3 s pause and the same start of all ten visitors at once. **L** (long): `--searches 1000` with the default warm-up. Series in that order: C at 13:29:55 to 13:36:49, W at 13:38:04 to 13:46:01, L at 13:46:43 to 14:15:49 UTC. A run's measured phase took 34.6 to 37.0 s in C, 34.0 to 37.2 s in W and 179.7 to 186.0 s in L. `--offers 150` gives the answers of `--offers 250` (§10, §12). The JSON names no warm-up, so each file name carries its series' letter. |

The calibration's command (Node.js 24):

```bash
node -e 'const o=[];for(let i=0;i<150;i++)o.push({id:"off_"+i,price:{total:(i*7.31+40).toFixed(2),currency:"EUR"},legs:[{from:"MAD",to:"ORY",day:i%28+1,carrier:"IB"},{from:"ORY",to:"MAD",day:i%28+3,carrier:"IB"}]});const now=()=>Number(process.hrtime.bigint())/1e6,w=[],a=[],b=[],c=[];let x=0;for(let r=0;r<10;r++){const t=now(),u=process.cpuUsage();let h=2166136261;for(let i=0;i<1e7;i++)h=Math.imul(h^i,16777619)>>>0;const m=now();for(let k=0;k<200;k++)x=(x+JSON.parse(JSON.stringify(o)).length)>>>0;let s=7;for(let k=0;k<60;k++){const q=[];for(let i=0;i<2000;i++){s=(Math.imul(s,1103515245)+12345)>>>0;q.push(s)}q.sort((p,v)=>p-v);x=(x+q[999])>>>0}x=(x^h)>>>0;const e=now(),d=process.cpuUsage(u);w.push(e-t);a.push(m-t);b.push(e-m);c.push((d.user+d.system)/1e3)}const md=v=>{v.shift();v.sort((p,q)=>p-q);return v};md(w);md(a);md(b);md(c);console.log("calibration: median "+w[4].toFixed(1)+" ms (least "+w[0].toFixed(1)+", most "+w[8].toFixed(1)+") of 9 repeats, integer part "+a[4].toFixed(1)+" ms, JSON and sort part "+b[4].toFixed(1)+" ms, CPU median "+c[4].toFixed(1)+" ms, node "+process.version+", check "+x)'
```

### The calibrations

Times in ms. The two readings are in bold: the least of the three medians and the least integer part. Every calibration printed the check value `503474076` in all three processes. The steal over a series is on its first row.

| Series | Calibration | Time (UTC) | Load avg 1 min | MHz (4 CPUs) | Three medians (ms) | **Least of the three** (ms) | Integer parts (ms) | **Least integer part** (ms) | JSON and sort parts (ms) | Check | Steal over the series |
|---|---|---|---|---|---|---|---|---|---|---|---|
| C | before | 13:29:55 | 0.76 | 2300 | 95.0 / 93.6 / 68.9 | **68.9** | 11.0 / 11.0 / 10.5 | **10.5** | 83.6 / 79.3 / 58.1 | 503474076 | 0.57 % (933 of 164170 ticks) |
| C | after | 13:36:46 | 1.09 | 2300 | 82.5 / 99.7 / 77.8 | **77.8** | 10.8 / 10.8 / 11.0 | **10.8** | 72.0 / 88.9 / 66.7 | 503474076 |  |
| W | before | 13:38:04 | 0.39 | 2300 | 72.5 / 107.5 / 107.7 | **72.5** | 10.7 / 10.9 / 10.8 | **10.7** | 61.9 / 96.0 / 96.9 | 503474076 | 0.52 % (974 of 189074 ticks) |
| W | after | 13:45:58 | 1.04 | 2300 | 69.1 / 93.7 / 69.2 | **69.1** | 10.6 / 10.9 / 10.5 | **10.5** | 58.4 / 81.2 / 58.7 | 503474076 |  |
| L | before | 13:46:43 | 0.49 | 2300 | 99.4 / 68.5 / 74.5 | **68.5** | 10.8 / 10.5 / 10.8 | **10.5** | 88.7 / 57.6 / 63.7 | 503474076 | 0.59 % (4061 of 692389 ticks) |
| L | after | 14:15:46 | 1.10 | 2300 | 95.8 / 80.2 / 101.7 | **80.2** | 10.7 / 10.7 / 11.1 | **10.7** | 85.0 / 68.7 / 89.7 | 503474076 |  |

### The runs: C, `--searches 200` (the method of OBE-220's step 1)

Each figure is a `flights.search` time without the stub delay in ms unless the column says otherwise. "From 2 s": the searches that started 2 s or more into the measured phase. "First ten": the median of the ten searches that started first (in every run of this section all ten started within 5.1 ms of the phase's start). "After 5 s": the median of those that started 5 s or more in. "At or above the p95": of the searches at or above the p95, how many started in the first 2 s. The load averages are the run's own at its start and end, the sample nearest its middle, and the most sampled from 5 s before its start to its end. "Steal": the run's own steal share. Under each table, the range and median of the three runs of each rule count.

| Run | Rules | Started (UTC) | Load avg 1 min: start / middle / end; most sampled | Journeys completed / refused / failed | search p50 −delay | **search p95 −delay** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | price p95 −delay | CPU per journey (ms) | GC share of the phase | `429` share of the search attempts | Steal | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| C-rules-0-1 | 0 | 13:29:58 | 0.78 / 0.7 / 0.87; 1.12 | 179 / 21 / 0 | 117 | **338.5** | 199.5 | 341.6 | 107.7 | 10 of 10 | 200.9 | 102.1 | 2.0 % | 38.9 % | 0.56 % | 0 |
| C-rules-10-1 | 10 | 13:30:44 | 0.87 / 0.76 / 0.98; 1.07 | 174 / 26 / 0 | 118.3 | **473** | 200.8 | 500.4 | 114.4 | 10 of 10 | 193.5 | 114 | 2.4 % | 40.3 % | 0.58 % | 0 |
| C-rules-100-1 | 100 | 13:31:28 | 0.98 / 1 / 1.21; 1.21 | 173 / 27 / 0 | 127.8 | **489.6** | 267.1 | 475.6 | 114.3 | 10 of 10 | 176.7 | 111.4 | 2.2 % | 40.6 % | 0.61 % | 0 |
| C-rules-0-2 | 0 | 13:32:12 | 1.19 / 1.5 / 1.46; 1.59 | 181 / 19 / 0 | 110.3 | **415.1** | 219.4 | 420.0 | 100.2 | 10 of 10 | 171.7 | 99.3 | 1.9 % | 40.1 % | 0.49 % | 0 |
| C-rules-10-2 | 10 | 13:32:58 | 1.46 / 1.19 / 1.20; 1.59 | 177 / 23 / 0 | 124.3 | **522.4** | 242.4 | 534.4 | 113.8 | 10 of 10 | 158.6 | 107.7 | 2.1 % | 41.1 % | 0.53 % | 1 |
| C-rules-100-2 | 100 | 13:33:43 | 1.20 / 1 / 1.10; 1.24 | 182 / 18 / 0 | 137.4 | **582.5** | 270.5 | 603.1 | 122.6 | 10 of 10 | 183.4 | 110.6 | 2.2 % | 38.3 % | 0.43 % | 1 |
| C-rules-0-3 | 0 | 13:34:29 | 1.10 / 0.99 / 1.06; 1.17 | 185 / 15 / 0 | 114 | **403.4** | 214.8 | 429.3 | 101.9 | 10 of 10 | 196.6 | 97.1 | 1.9 % | 36.4 % | 0.60 % | 0 |
| C-rules-10-3 | 10 | 13:35:16 | 1.06 / 0.82 / 0.99; 1.15 | 182 / 18 / 0 | 119.8 | **393.2** | 207.1 | 349.2 | 111.7 | 10 of 10 | 158.8 | 105.1 | 1.9 % | 37.8 % | 0.67 % | 0 |
| C-rules-100-3 | 100 | 13:36:02 | 0.99 / 0.92 / 1.09; 1.11 | 171 / 29 / 0 | 121.1 | **508** | 213.6 | 479.4 | 112.2 | 10 of 10 | 161.7 | 115.1 | 2.2 % | 42.7 % | 0.67 % | 1 |

| Series | Rules | Runs | search p95 −delay: range, median | CPU per journey: range, median |
|---|---|---|---|---|
| C | 0 | 3 | 338.5–415.1, median 403.4 | 97.1–102.1, median 99.3 |
| C | 10 | 3 | 393.2–522.4, median 473 | 105.1–114, median 107.7 |
| C | 100 | 3 | 489.6–582.5, median 508 | 110.6–115.1, median 111.4 |

### The runs: W, `--searches 200 --warmup 5`

| Run | Rules | Started (UTC) | Load avg 1 min: start / middle / end; most sampled | Journeys completed / refused / failed | search p50 −delay | **search p95 −delay** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | price p95 −delay | CPU per journey (ms) | GC share of the phase | `429` share of the search attempts | Steal | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| W-rules-0-1 | 0 | 13:38:08 | 0.44 / 0.47 / 0.48; 0.62 | 182 / 18 / 0 | 104.2 | **372.5** | 201.2 | 387.4 | 95.5 | 10 of 10 | 152.8 | 90.4 | 1.8 % | 38.7 % | 0.56 % | 0 |
| W-rules-10-1 | 10 | 13:39:01 | 0.48 / 0.8 / 1.30; 1.06 | 185 / 15 / 0 | 128 | **465.1** | 275.8 | 476.6 | 117.4 | 10 of 10 | 180 | 103.1 | 1.9 % | 40.6 % | 0.63 % | 0 |
| W-rules-100-1 | 100 | 13:39:53 | 1.30 / 0.98 / 1.25; 1.36 | 166 / 34 / 0 | 128.3 | **491.4** | 209.2 | 504.8 | 120.1 | 10 of 10 | 146.4 | 117.3 | 2.2 % | 37.1 % | 0.51 % | 0 |
| W-rules-0-2 | 0 | 13:40:44 | 1.25 / 1.25 / 1.05; 1.61 | 176 / 24 / 0 | 118.5 | **518.8** | 193.1 | 539.6 | 106.2 | 10 of 10 | 139.4 | 103.6 | 2.0 % | 35.1 % | 0.55 % | 1 |
| W-rules-10-2 | 10 | 13:41:35 | 1.05 / 1.38 / 1.27; 1.63 | 183 / 17 / 0 | 121.8 | **444.9** | 237.5 | 453.8 | 112.1 | 10 of 10 | 177.4 | 104.5 | 2.0 % | 38.2 % | 0.59 % | 0 |
| W-rules-100-2 | 100 | 13:42:28 | 1.27 / 0.98 / 0.78; 1.38 | 176 / 24 / 0 | 126.9 | **583.2** | 295.0 | 532.3 | 115.0 | 10 of 10 | 208.2 | 113.2 | 2.2 % | 37.3 % | 0.48 % | 1 |
| W-rules-0-3 | 0 | 13:43:21 | 0.78 / 1.43 / 1.38; 1.43 | 186 / 14 / 0 | 112.9 | **535.5** | 196.2 | 554.8 | 106.6 | 10 of 10 | 196.1 | 97.3 | 1.9 % | 38.5 % | 0.36 % | 1 |
| W-rules-10-3 | 10 | 13:44:15 | 1.38 / 1.04 / 0.92; 1.38 | 174 / 26 / 0 | 138 | **625.7** | 319.2 | 650.1 | 123.2 | 10 of 10 | 192.4 | 114.1 | 2.2 % | 39.0 % | 0.43 % | 1 |
| W-rules-100-3 | 100 | 13:45:07 | 0.92 / 0.91 / 1.04; 1.17 | 176 / 24 / 0 | 132.3 | **497** | 269.0 | 480.8 | 119.2 | 10 of 10 | 179.6 | 112.3 | 2.2 % | 42.3 % | 0.53 % | 0 |

| Series | Rules | Runs | search p95 −delay: range, median | CPU per journey: range, median |
|---|---|---|---|---|
| W | 0 | 3 | 372.5–535.5, median 518.8 | 90.4–103.6, median 97.3 |
| W | 10 | 3 | 444.9–625.7, median 465.1 | 103.1–114.1, median 104.5 |
| W | 100 | 3 | 491.4–583.2, median 497 | 112.3–117.3, median 113.2 |

### The runs: L, `--searches 1000`

| Run | Rules | Started (UTC) | Load avg 1 min: start / middle / end; most sampled | Journeys completed / refused / failed | search p50 −delay | **search p95 −delay** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | price p95 −delay | CPU per journey (ms) | GC share of the phase | `429` share of the search attempts | Steal | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| L-rules-0-1 | 0 | 13:46:46 | 0.49 / 0.56 / 0.67; 0.8 | 896 / 104 / 0 | 100.9 | **188** | 176.8 | 399.6 | 99.3 | 20 of 48 | 108.2 | 92.3 | 1.8 % | 40.8 % | 0.54 % | 0 |
| L-rules-10-1 | 10 | 13:49:59 | 0.67 / 0.99 / 0.95; 1.25 | 907 / 93 / 0 | 100.2 | **189.2** | 173.8 | 584.1 | 98.8 | 20 of 48 | 107.7 | 93.1 | 1.7 % | 40.5 % | 0.49 % | 0 |
| L-rules-100-1 | 100 | 13:53:15 | 0.95 / 1.06 / 0.85; 1.55 | 913 / 87 / 0 | 96.3 | **165.2** | 155.4 | 396.2 | 95.5 | 20 of 49 | 99.5 | 93.2 | 1.7 % | 40.3 % | 0.51 % | 0 |
| L-rules-0-2 | 0 | 13:56:29 | 0.86 / 1.48 / 0.87; 1.82 | 906 / 94 / 0 | 100.7 | **179.7** | 166.1 | 382.2 | 100.1 | 20 of 48 | 106.1 | 90.1 | 1.7 % | 40.2 % | 0.52 % | 0 |
| L-rules-10-2 | 10 | 13:59:43 | 0.87 / 1.16 / 1.21; 1.56 | 893 / 107 / 0 | 105.8 | **201.8** | 184.7 | 426.7 | 104.1 | 20 of 48 | 114.1 | 97.4 | 1.8 % | 41.8 % | 0.58 % | 0 |
| L-rules-100-2 | 100 | 14:02:55 | 1.21 / 1.3 / 1.09; 1.53 | 874 / 126 / 0 | 118.9 | **408.2** | 293.6 | 512.7 | 116.5 | 20 of 47 | 162.5 | 111.9 | 2.0 % | 41.2 % | 0.55 % | 0 |
| L-rules-0-3 | 0 | 14:06:05 | 1.09 / 0.81 / 1.08; 1.23 | 899 / 101 / 0 | 103.3 | **209.2** | 188.3 | 542.1 | 102.3 | 20 of 48 | 116.4 | 98.5 | 1.9 % | 40.9 % | 0.75 % | 0 |
| L-rules-10-3 | 10 | 14:09:19 | 0.99 / 1.42 / 1.69; 1.83 | 892 / 108 / 0 | 112.1 | **185.4** | 179.0 | 500.8 | 110.9 | 20 of 48 | 114.2 | 103.5 | 1.9 % | 39.6 % | 0.83 % | 0 |
| L-rules-100-3 | 100 | 14:12:34 | 1.69 / 1.64 / 1.10; 2.03 | 888 / 112 / 0 | 116.6 | **219.5** | 200.3 | 468.0 | 115.1 | 20 of 48 | 120.1 | 106 | 2.0 % | 39.4 % | 0.52 % | 0 |

| Series | Rules | Runs | search p95 −delay: range, median | CPU per journey: range, median |
|---|---|---|---|---|
| L | 0 | 3 | 179.7–209.2, median 188 | 90.1–98.5, median 92.3 |
| L | 10 | 3 | 185.4–201.8, median 189.2 | 93.1–103.5, median 97.4 |
| L | 100 | 3 | 165.2–408.2, median 219.5 | 93.2–111.9, median 106 |

### The start-time breakdown

The medians of each series and rule count (`breakdown.py` over the 56 runs: this section's 27 and wave 90's 29 from their saved JSONs: round 1's build on `450c4d1f` and its review on `acc6c337`, both on OBE-192's merge `a08f4619`; FIX-W90-RULES-MEMO's trial on `634f680e` with round 1's commit; round 2 on `051996b1`, on `f8afcf5e`). Nearest-rank percentiles over the 2xx answers, as §1, computed from each JSON's records; the p95 of all 56 runs equals the p95 of the run's own JSON. The medians of two or four runs are the mean of the middle two. Wave 90's figures ran on the 2.10 GHz machine and are context.

| Series | Rules | Runs | p95 (all) | p95 from 2 s | First ten (median) | After 5 s (median) | p50 | CPU per journey | Runs whose top all started in the first 2 s |
|---|---|---|---|---|---|---|---|---|---|
| C | 0 | 3 | 403.4 | 214.8 | 420.0 | 101.9 | 114.0 | 99.3 | 3 of 3 |
| C | 10 | 3 | 473.0 | 207.1 | 500.4 | 113.8 | 119.8 | 107.7 | 3 of 3 |
| C | 100 | 3 | 508.0 | 267.1 | 479.4 | 114.3 | 127.8 | 111.4 | 3 of 3 |
| W | 0 | 3 | 518.8 | 196.2 | 539.6 | 106.2 | 112.9 | 97.3 | 3 of 3 |
| W | 10 | 3 | 465.1 | 275.8 | 476.6 | 117.4 | 128.0 | 104.5 | 3 of 3 |
| W | 100 | 3 | 497.0 | 269.0 | 504.8 | 119.2 | 128.3 | 113.2 | 3 of 3 |
| L | 0 | 3 | 188.0 | 176.8 | 399.6 | 100.1 | 100.9 | 92.3 | 0 of 3 |
| L | 10 | 3 | 189.2 | 179.0 | 500.8 | 104.1 | 105.8 | 97.4 | 0 of 3 |
| L | 100 | 3 | 219.5 | 200.3 | 468.0 | 115.1 | 116.6 | 106.0 | 0 of 3 |
| r1-build | 0 | 3 | 356.6 | 172.6 | 354.4 | 85.6 | 89.3 | 80.4 | 3 of 3 |
| r1-build | 10 | 3 | 409.5 | 201.0 | 412.6 | 105.9 | 114.3 | 89.9 | 3 of 3 |
| r1-build | 100 | 3 | 501.3 | 243.0 | 507.4 | 143.3 | 153.0 | 117.4 | 3 of 3 |
| r1-review | 0 | 3 | 377.4 | 188.9 | 390.6 | 99.3 | 108.1 | 94.5 | 3 of 3 |
| r1-review | 100 | 4 | 654.5 | 535.0 | 603.5 | 207.3 | 223.6 | 143.2 | 2 of 4 |
| trial | 0 | 2 | 408.1 | 191.6 | 415.0 | 112.1 | 121.0 | 104.0 | 2 of 2 |
| trial | 100 | 2 | 477.2 | 297.8 | 455.2 | 117.0 | 125.5 | 118.7 | 2 of 2 |
| r2 | 0 | 3 | 469.6 | 275.1 | 465.9 | 129.1 | 137.5 | 121.6 | 3 of 3 |
| r2 | 10 | 3 | 498.6 | 298.3 | 494.1 | 129.9 | 139.6 | 126.7 | 3 of 3 |
| r2 | 100 | 3 | 557.2 | 291.3 | 570.3 | 135.6 | 140.8 | 128.4 | 3 of 3 |

The changes against the series' own 0-rule medians:

| Series | Rules | p95 (all): change against 0 rules | p95 from 2 s: change against 0 rules | first ten: change against 0 rules | after 5 s: change against 0 rules | p50: change against 0 rules | CPU per journey: change against 0 rules |
|---|---|---|---|---|---|---|---|
| C | 10 | +69.6 | -7.7 | +80.4 | +11.9 | +5.8 | +8.4 |
| C | 100 | +104.6 | +52.3 | +59.4 | +12.4 | +13.8 | +12.1 |
| W | 10 | -53.7 | +79.6 | -63.1 | +11.2 | +15.1 | +7.2 |
| W | 100 | -21.8 | +72.8 | -34.9 | +13.0 | +15.4 | +15.9 |
| L | 10 | +1.2 | +2.2 | +101.2 | +4.0 | +4.9 | +5.1 |
| L | 100 | +31.5 | +23.5 | +68.4 | +15.1 | +15.7 | +13.7 |
| r1-build | 10 | +52.9 | +28.4 | +58.2 | +20.3 | +25.0 | +9.5 |
| r1-build | 100 | +144.7 | +70.4 | +153.0 | +57.7 | +63.7 | +37.0 |
| r1-review | 100 | +277.1 | +346.1 | +212.9 | +108.0 | +115.5 | +48.8 |
| trial | 100 | +69.1 | +106.3 | +40.2 | +4.9 | +4.5 | +14.6 |
| r2 | 10 | +29.0 | +23.2 | +28.2 | +0.8 | +2.1 | +5.1 |
| r2 | 100 | +87.6 | +16.2 | +104.4 | +6.4 | +3.3 | +6.8 |

The per-run breakdown of wave 90's 29 runs (this section's 27 are in the run tables above):

| Series | Run | Started (UTC) | Rules | 2xx searches | **p95** | p95 from 2 s | First ten (median) | After 5 s (median) | p50 | At or above the p95, started in the first 2 s | CPU per journey |
|---|---|---|---|---|---|---|---|---|---|---|---|
| r1-build | rules-0-1 | 19:56:05 | 0 | 191 | **334.9** | 141.5 | 344.9 | 82.9 | 88.0 | 10 of 10 | 78.0 |
| r1-build | rules-10-1 | 19:56:50 | 10 | 191 | **371.7** | 171.9 | 390.3 | 98.9 | 102.1 | 10 of 10 | 83.1 |
| r1-build | rules-100-1 | 19:57:35 | 100 | 193 | **523.1** | 360.9 | 516.0 | 164.1 | 193.9 | 10 of 10 | 117.4 |
| r1-build | rules-0-2 | 19:58:21 | 0 | 190 | **364.1** | 180.7 | 367.4 | 85.6 | 89.3 | 10 of 10 | 83.3 |
| r1-build | rules-10-2 | 19:59:07 | 10 | 196 | **409.5** | 208.8 | 412.6 | 105.9 | 114.3 | 10 of 10 | 89.9 |
| r1-build | rules-100-2 | 19:59:53 | 100 | 181 | **487.2** | 206.4 | 491.4 | 143.3 | 153.0 | 10 of 10 | 124.3 |
| r1-build | rules-0-3 | 20:00:35 | 0 | 190 | **356.6** | 172.6 | 354.4 | 92.8 | 96.6 | 10 of 10 | 80.4 |
| r1-build | rules-10-3 | 20:01:20 | 10 | 186 | **437.7** | 201.0 | 443.6 | 107.9 | 115.4 | 10 of 10 | 96.7 |
| r1-build | rules-100-3 | 20:02:04 | 100 | 180 | **501.3** | 243.0 | 507.4 | 140.2 | 150.5 | 10 of 10 | 113.8 |
| r1-review | rules-0-1 | 20:36:14 | 0 | 185 | **519.4** | 188.9 | 529.5 | 99.3 | 108.1 | 10 of 10 | 94.5 |
| r1-review | rules-100-1 | 20:36:59 | 100 | 193 | **619.6** | 560.7 | 607.6 | 218.5 | 233.6 | 8 of 10 | 142.1 |
| r1-review | rules-100-2 | 20:37:45 | 100 | 193 | **689.4** | 689.4 | 599.5 | 220.1 | 243.2 | 1 of 10 | 144.6 |
| r1-review | rules-100-3 | 20:38:33 | 100 | 192 | **715.4** | 509.2 | 730.9 | 196.2 | 213.6 | 10 of 10 | 144.4 |
| r1-review | rules-0-2 | 20:39:57 | 0 | 188 | **377.4** | 189.1 | 390.6 | 103.6 | 110.0 | 10 of 10 | 97.1 |
| r1-review | rules-100-4 | 20:40:41 | 100 | 175 | **529.0** | 326.3 | 534.6 | 143.6 | 150.6 | 9 of 9 | 121.2 |
| r1-review | rules-0-3 | 20:41:23 | 0 | 192 | **361.9** | 145.7 | 375.9 | 87.2 | 91.4 | 10 of 10 | 80.5 |
| trial | run-1-rules-0 | 04:38:14 | 0 | 193 | **423.5** | 191.3 | 433.9 | 111.2 | 120.3 | 10 of 10 | 102.5 |
| trial | run-2-rules-100 | 04:39:02 | 100 | 175 | **470.1** | 280.9 | 433.8 | 115.3 | 122.8 | 9 of 9 | 116.1 |
| trial | run-3-rules-0 | 04:39:44 | 0 | 192 | **392.7** | 191.8 | 396.0 | 113.0 | 121.7 | 10 of 10 | 105.6 |
| trial | run-4-rules-100 | 04:40:29 | 100 | 185 | **484.4** | 314.8 | 476.7 | 118.7 | 128.2 | 10 of 10 | 121.3 |
| r2 | rules-0-1 | 06:01:04 | 0 | 187 | **478.8** | 266.0 | 443.1 | 129.1 | 137.5 | 10 of 10 | 131.5 |
| r2 | rules-10-1 | 06:01:49 | 10 | 187 | **445.6** | 234.4 | 449.1 | 135.4 | 140.7 | 10 of 10 | 135.7 |
| r2 | rules-100-1 | 06:02:34 | 100 | 184 | **561.5** | 369.2 | 576.4 | 153.5 | 179.7 | 10 of 10 | 128.4 |
| r2 | rules-0-2 | 06:03:19 | 0 | 181 | **450.4** | 325.3 | 465.9 | 135.3 | 152.0 | 10 of 10 | 121.6 |
| r2 | rules-10-2 | 06:04:04 | 10 | 176 | **499.1** | 325.9 | 494.1 | 129.9 | 139.6 | 9 of 9 | 126.7 |
| r2 | rules-100-2 | 06:04:47 | 100 | 186 | **557.2** | 291.3 | 570.3 | 135.6 | 140.8 | 10 of 10 | 134.1 |
| r2 | rules-0-3 | 06:05:33 | 0 | 191 | **469.6** | 275.1 | 484.2 | 128.3 | 137.5 | 10 of 10 | 120.7 |
| r2 | rules-10-3 | 06:06:19 | 10 | 178 | **498.6** | 298.3 | 505.4 | 122.5 | 131.9 | 9 of 9 | 118.5 |
| r2 | rules-100-3 | 06:07:03 | 100 | 192 | **522.8** | 277.1 | 504.8 | 115.2 | 122.1 | 10 of 10 | 115.2 |

### What the runs show

1. **The p95 at 0, 10 and 100 rules.** The `flights.search` p95 without the stub delay was, at 0, 10 and 100 rules, in C (the method and command of OBE-220's step 1 before the owner's answers of 2026-12-21): 338.5–415.1 ms (median 403.4), 393.2–522.4 ms (473.0) and 489.6–582.5 ms (508.0); in W: 372.5–535.5 ms (518.8), 444.9–625.7 ms (465.1) and 491.4–583.2 ms (497.0); in L: 179.7–209.2 ms (188.0), 185.4–201.8 ms (189.2) and 165.2–408.2 ms (219.5).
2. **The runs above 500 ms.** 3 of C's 9 runs had a p95 above 500 ms: none of the three at 0 rules, one at 10 (C-rules-10-2, 522.4 ms) and two at 100 (C-rules-100-2, 582.5 ms; C-rules-100-3, 508.0 ms); each of the three exited 1. 4 of W's 9 did: two at 0 rules (W-rules-0-2, 518.8 ms; W-rules-0-3, 535.5 ms), one at 10 (W-rules-10-3, 625.7 ms) and one at 100 (W-rules-100-2, 583.2 ms). None of L's 9 did; its highest was 408.2 ms (L-rules-100-2). All 27 runs had 0 unexpected answers and no failed journey, and all ran at a 1-minute load average of at most 2.03.
3. **Where the slowest searches started.** In each of the 27 runs, 20 searches started in the first 2 s of the measured phase. In all 18 runs of C and W, every search at or above the p95 (10 of 10) started in those 2 s, as in 27 of wave 90's 29 runs. The p95 of the searches that started 2 s or more in was 199.5–270.5 ms in C and 193.1–319.2 ms in W; the median of the ten that started first was 341.6–603.1 ms in C and 387.4–650.1 ms in W; the median of the searches that started 5 s or more in was 100.2–122.6 ms in C and 95.5–123.2 ms in W. In L, the p95 is the 47th or 48th slowest of 934 to 957 searches (47 to 49 searches were at or above it: in L-rules-100-1 a second search had the p95's 165.2 ms), and in every run all 20 searches of the first 2 s were at or above it; the median of L's first ten was 382.2–584.1 ms.
4. **The changes against 0 rules** (medians of three, at 10 and at 100 rules). C: the p95 +69.6 and +104.6 ms; the p95 from 2 s −7.7 and +52.3; the first ten +80.4 and +59.4; after 5 s +11.9 and +12.4; the p50 +5.8 and +13.8; the CPU per journey +8.4 and +12.1. W: the p95 −53.7 and −21.8 ms (its 0-rule median, 518.8 ms, is above its 10- and 100-rule medians); from 2 s +79.6 and +72.8; the first ten −63.1 and −34.9; after 5 s +11.2 and +13.0; the p50 +15.1 and +15.4; the CPU +7.2 and +15.9. L: the p95 +1.2 and +31.5 ms; from 2 s +2.2 and +23.5; the first ten +101.2 and +68.4; after 5 s +4.0 and +15.1; the p50 +4.9 and +15.7; the CPU +5.1 and +13.7.
5. **L against C.** L's p95 medians (188.0, 189.2 and 219.5 ms) were 215.4, 283.8 and 288.5 ms below C's at 0, 10 and 100 rules, and below C's medians of the p95 from 2 s (214.8, 207.1 and 267.1 ms). L's medians of the first ten (399.6, 500.8 and 468.0 ms) were within 20.4 ms of C's (420.0, 500.4 and 479.4); its medians after 5 s (100.1, 104.1 and 115.1 ms) within 9.7 ms of C's; its p50 medians (100.9, 105.8 and 116.6 ms) 11.2 to 14.0 ms below C's; and its CPU per journey (92.3, 97.4 and 106.0 ms) 5.4 to 10.3 ms below C's. One L run, L-rules-100-2, had a p95 of 408.2 ms and L's highest p95 from 2 s (293.6 ms), p50 (118.9 ms) and CPU per journey (111.9 ms); of its 47 searches at or above the p95, 20 started in the first 2 s, 14 at 3.65 to 5.01 s and 13 at 18.63 to 21.54 s into the phase, the slowest at 1 084.9 ms (from its JSON's records).
6. **W against C.** With five warm-up journeys per visitor (50 in all) instead of one, W's medians of the first ten were 539.6, 476.6 and 504.8 ms at 0, 10 and 100 rules, against C's 420.0, 500.4 and 479.4, and its p95 medians 518.8, 465.1 and 497.0 ms against C's 403.4, 473.0 and 508.0. Its medians after 5 s were 3.6 to 4.9 ms above C's, its p50 medians within 8.2 ms of C's and its CPU per journey within 3.2 ms of C's.
7. **C against wave 90** (context: another CPU model string). C's 0-rule medians, a p95 of 403.4 ms and 99.3 ms of CPU per journey, lie between round 1's build (356.6 and 80.4) and round 2 (469.6 and 121.6); at 100 rules C's 508.0 ms lies between round 1's build's 501.3 (before FIX-W90-RULES-MEMO) and round 2's 557.2. From 0 to 100 rules, C's medians changed by +104.6 ms at the p95, +12.4 after 5 s, +13.8 at the p50 and +12.1 of CPU per journey, against round 2's +87.6, +6.4, +3.3 and +6.8.
8. **The calibrations and the steal.** In all six calibrations every CPU read 2300 MHz in `/proc/cpuinfo`. The least integer part was 10.5 and 10.8 ms around C, 10.7 and 10.5 around W and 10.5 and 10.7 around L: none above the 11.7 ms that would read as a change of the machine. The least of the three was 68.9 and 77.8 ms around C, 72.5 and 69.1 around W and 68.5 and 80.2 around L, within the 67.6–94.3 ms of the prep's 30 calibrations. The 18 single medians were 68.5–107.7 ms (11 above 80 ms), with integer parts of 10.5–11.1 ms and JSON-and-sort parts of 57.6–96.9 ms. The steal was 0.57 % over C, 0.52 % over W and 0.59 % over L, and 0.36–0.83 % per run. The calibrations give the machine's speed around each series, not the cause of any run's figure.
9. **What the runs do not show.** No profile of the API was taken (`search-load.mjs` passes no profiling flag), so the runs do not show where the API spends the first searches' time or the rules' CPU per journey, nor why the searches of L-rules-100-2 that started 3.65 to 5.01 s and 18.63 to 21.54 s in were slow.

### The owner's answers (2026-12-21) and the Verify runs

After the three series and the check of their figures, the lead asked the owner four questions on 2026-12-21, three in one decision dialog and one in a second; each time the owner chose an offered option and wrote no text of their own. The questions, the options chosen and their texts, verbatim (OBE-220's note of 2026-12-21 in the agent task plan also names the options not chosen):

1. Question 1, header "OBE-220": "OBE-220's 27 timed runs are done, with no code change. Step 1's own command missed 500 ms in 3 of 9 runs. With a longer warm-up, 4 of 9 missed, 2 of them with no rules. At 1000 searches, 0 of 9 missed. Every miss came from the 10 searches that start at the same instant. How should OBE-220 go on?" The owner chose "(D) Change the count (Recommended)", whose text was "Keep the 500 ms budget but change what its p95 counts (the next question picks how). It is your word on what the budget means, and it changes the test after the results are known. The data points this way: 100 rules add only about 12–15 ms per search, and the misses come from the start."
2. Question 2, header "If (D)": "If you choose (D) for OBE-220: what should its 500 ms p95 count? (Ignored if you choose (A), (C) or (E).)" The owner chose "All of 1000 searches (Recommended)", whose text was "The Verify becomes the same command with 1000 searches instead of 200, and every search counts, the start included. Today: 9 of 9 runs within 500 ms (165–408 ms). No code change. One fresh Verify run would finish OBE-220 in this wave."
3. Question 3, header "Record": "Should today's OBE-220 measurements merge into the dev branch now, as a new §14 of ota/docs/performance.md? It holds facts only, and OBE-220 stays open unless it passes." The owner chose "Yes, merge the record (Recommended)", whose text was "The 27 runs, the machine speed checks and the start-time breakdown go into performance.md, and its §9 row says OBE-220 is not done. Under (D) with 1000 searches, this record merges anyway as OBE-220's proof."
4. Question 4, header "README": "One file outside OBE-220's Files goes out of date with your 1000-search answer. The load tests' README (ota/backend/test/load/README.md, section "The cost of rules") still gives OBE-220's series as --searches 200. May OBE-220 also change that paragraph and its command to 1000 searches?" The owner chose "Yes, widen to the README (Recommended)", whose text was "OBE-220's Files gain ota/backend/test/load/README.md. Only the paragraph and the command of its series change, to 1000 searches, in the same merge as performance.md. No code changes."

**What the answers change.** OBE-220's Verify is now `node ota/backend/test/load/search-load.mjs --visitors 10 --searches 1000 --offers 150 --rules 100`, the earlier command with `--searches 1000` for `--searches 200`, as the second answer's text says. The budget stays 500 ms, and the p95 it bounds is the script's own, unchanged: nearest-rank over every 2xx `flights.search` of the measured phase, without the stub delay (§1), the first searches of the run included. OBE-220's Files gain the load README, whose series command now runs 1000 searches (the fourth answer), and this section merges with OBE-220 (the third). No code and no script changed.

**The lead's readings** (each Proposed (lead), made after the owner's answers of 2026-12-21 and named in the wave's report, where the owner may change it; OBE-220's note of 2026-12-21 gives them in full):

- **Step 1 at the Verify's count.** OBE-220's step 1 takes its series at the Verify's count, `search-load.mjs --visitors 10 --searches 1000 --offers 150 --rules <n>` (the lead's reading of "every search counts"); its method is unchanged. Step 3's stop stays, at that count: a run of step 1's series or a Verify run whose `flights.search` p95 without the stub delay is above 500 ms within §1's load rule stops OBE-220 for the lead.
- **Series L is step 1's series.** L followed step 1's method (one forced build; the wait without the locks for a 1-minute load average below 1.0; the nine runs at 0, 10 and 100 rules, three times, in one command under both locks, with the load sampled) at `--searches 1000`, which is step 1's command under the reading above, with `--json` and a calibration before and after. The chosen option's text named its result ("Today: 9 of 9 runs within 500 ms (165–408 ms).") and said "One fresh Verify run would finish OBE-220 in this wave.", so no new series was taken. C and W stay above as recorded facts.
- **Two Verify runs.** The builder takes one Verify run (VB) and the reviewer one of its own (VR), the standard re-run of the Verify, each alone and by the series' method; OBE-220 is done only if both are within 500 ms. The chosen option's text named one fresh Verify run; both are recorded here.

The Verify runs' set-up, where it differs from the series' (Set-up above):

| Item | Value |
|---|---|
| Code | VB printed `0f08b971982c` without `+changes`: `03d29cda` with only this section's first draft added (`git diff --stat 03d29cda 0f08b971` names only `ota/docs/performance.md`). VR printed `dc2a492b06b0` without `+changes`: `03d29cda` with this section's second draft and the load README's change (`git diff --stat 03d29cda dc2a492b` names only `ota/backend/test/load/README.md` and `ota/docs/performance.md`, both Markdown). So the code both runs ran is the series' code. |
| Build | One forced build before each run (`pnpm build --filter=@velexis/ota-backend... --force`: 12 tasks, none from the cache), on Node v24.23.0, then `ensure-services.sh`: before VB from 15:46:45 to 15:47:04 UTC (18.9 s), before VR from 16:07:25 to 16:07:46 UTC (21.1 s); no `db:migrate` and no `dev:keys`. |
| Machine | As the series': 4 vCPUs (Intel Xeon Processor @ 2.30 GHz, every CPU at 2300 MHz at each of the four calibrations), 15.7 GiB RAM, Linux 6.18.44 x64, PostgreSQL 16.16 and Redis 7.4.12, as VB's and VR's JSONs name them. The machine had restarted after the series, at 15:21:59 UTC, and not again before VR. |
| The lock and the load | Each wait without the locks ended at its first poll (VB's at 0.38 at 15:47:14 UTC; VR's at 0.91 at 16:07:51 UTC, 5 s after its forced build ended); both locks were then taken at once each time, and the calibration, the one run and the calibration again ran in one command, the load average sampled every 5 s beside it. The most sampled 1-minute load average was 1.22 in VB and 2.05 in VR; neither passed a load average of 6 or failed, so neither was run again. |
| Command | `node ota/backend/test/load/search-load.mjs --visitors 10 --searches 1000 --offers 150 --rules 100 --json <file>` from the worktree's root: the Verify with `--json`. VB's measured phase took 182.6 s and VR's 180.5 s. |

The calibrations around the Verify runs (columns as in the series' calibration table):

| Series | Calibration | Time (UTC) | Load avg 1 min | MHz (4 CPUs) | Three medians (ms) | **Least of the three** (ms) | Integer parts (ms) | **Least integer part** (ms) | JSON and sort parts (ms) | Check | Steal over the series |
|---|---|---|---|---|---|---|---|---|---|---|---|
| VB | before | 15:47:14 | 0.38 | 2300 | 68.0 / 90.4 / 68.0 | **68.0** | 10.6 / 10.8 / 10.5 | **10.5** | 56.8 / 77.3 / 56.4 | 503474076 | 0.27 % (214 of 78159 ticks) |
| VB | after | 15:50:30 | 1.20 | 2300 | 93.0 / 65.7 / 66.9 | **65.7** | 10.7 / 10.5 / 10.6 | **10.5** | 72.1 / 55.1 / 55.3 | 503474076 |  |
| VR | before | 16:07:51 | 0.91 | 2300 | 88.8 / 94.0 / 78.2 | **78.2** | 10.7 / 10.8 / 10.7 | **10.7** | 70.5 / 80.0 / 61.3 | 503474076 | 0.27 % (204 of 76745 ticks) |
| VR | after | 16:11:04 | 1.81 | 2300 | 65.1 / 66.2 / 66.4 | **65.1** | 10.5 / 10.5 / 10.5 | **10.5** | 53.5 / 55.7 / 54.9 | 503474076 |  |

In both of VB's calibrations the least integer part was 10.5 ms, none above the 11.7 ms that would read as a change of the machine. The least of the three was 68.0 and 65.7 ms; 65.7 ms is below the least of the prep's 30 calibrations (67.6 ms), and the least of the three is never used alone as evidence. The six single medians were 65.7–93.0 ms (two above 80 ms), with integer parts of 10.5–10.8 ms and JSON-and-sort parts of 55.1–77.3 ms. The steal was 0.27 % from the calibration before to the one after and 0.28 % around the run. Around VR the least integer part was 10.7 and 10.5 ms, none above 11.7 ms either. The least of the three was 78.2 and 65.1 ms: 78.2 ms, in the calibration that began 5 s after VR's forced build ended, is within the prep's 67.6–94.3 ms, and 65.1 ms is below the prep's least, as VB's 65.7 ms was. The six single medians were 65.1–94.0 ms (two above 80 ms), with integer parts of 10.5–10.8 ms and JSON-and-sort parts of 53.5–80.0 ms. The steal was 0.27 % from the calibration before to the one after and 0.27 % around the run.

The Verify runs (columns as in the series' run tables):

| Run | Rules | Started (UTC) | Load avg 1 min: start / middle / end; most sampled | Journeys completed / refused / failed | search p50 −delay | **search p95 −delay** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | price p95 −delay | CPU per journey (ms) | GC share of the phase | `429` share of the search attempts | Steal | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| VB-rules-100-1 | 100 | 15:47:17 | 0.43 / 0.98 / 1.20; 1.22 | 892 / 108 / 0 | 112.1 | **200.6** | 183.2 | 517.6 | 110.5 | 20 of 48 | 119.1 | 107.2 | 2.0 % | 40.8 % | 0.28 % | 0 |
| VR-rules-100-1 | 100 | 16:07:54 | 0.92 / 1.83 / 1.81; 2.05 | 871 / 129 / 0 | 112 | **197.3** | 183.3 | 400.1 | 110.3 | 20 of 47 | 115.3 | 108 | 2 % | 40.4 % | 0.27 % | 0 |

Of VB's 942 searches answered 2xx, 20 started in the first 2 s of the measured phase, the first ten within 4.5 ms of its start. The p95, 200.6 ms, is the 48th slowest. The 48 searches at or above it hold all 20 of the first 2 s, as in every run of L, 8 that started at 2.84 to 2.87 s and 20 that started at 6.43 to 174.90 s. The median of the ten that started first was 517.6 ms and the p95 of the searches that started from 2 s on 183.2 ms. 16 searches took more than 500 ms: 15 started in the first 2 s and one at 2.87 s; the slowest took 546.3 ms. VB's p95 and its CPU per journey (107.2 ms) lie within the ranges of L's three 100-rule runs (165.2–408.2 and 93.2–111.9 ms).

Of VR's 937 searches answered 2xx, 20 started in the first 2 s of the measured phase, the first ten within 4.3 ms of its start. The p95, 197.3 ms, is the 47th slowest. The 47 searches at or above it hold all 20 of the first 2 s, 11 that started at 2.45 to 4.61 s, 3 at 7.61 to 7.62 s and 13 at 55.64 to 169.59 s. The median of the ten that started first was 400.1 ms and the p95 of the searches that started from 2 s on 183.3 ms. No search took more than 500 ms; the slowest took 458.6 ms (started at 1.21 s). VR's p95 and its CPU per journey (108 ms) lie within the ranges of L's three 100-rule runs (165.2–408.2 and 93.2–111.9 ms).

**The result.**

1. Under the count the owner chose on 2026-12-21, all of 1000 searches (every search counted, the start included), every run at 1000 searches was within 500 ms: L's nine runs at 0, 10 and 100 rules (165.2–408.2 ms; medians 188.0, 189.2 and 219.5 ms) and both Verify runs, the builder's VB (200.6 ms) and the reviewer's VR (197.3 ms).
2. At 200 searches, the count of OBE-220's step 1 before that answer, 3 of C's 9 runs and 4 of W's 9 had a p95 above 500 ms (items 1 and 2 above). This section does not say that the budget is met at 200 searches.
3. The count was changed after these results were known, as the chosen option's own text says: "it changes the test after the results are known".
4. The room left: the highest p95 at 1000 searches was L-rules-100-2's 408.2 ms, 91.8 ms below the budget; VB's 200.6 ms was 299.4 ms below it and VR's 197.3 ms 302.7 ms.
5. L-rules-100-2 had slow searches mid-run whose cause is not shown: of its 47 searches at or above its p95, 14 started 3.65 to 5.01 s and 13 started 18.63 to 21.54 s into the phase, the slowest at 1 084.9 ms (items 5 and 9 above); no profile was taken.
6. OBE-220's proof is met only if both Verify runs are within 500 ms at 1000 searches (the lead's reading above); VB and VR both were, so it is met under the count the owner chose. The plan's Status of OBE-220 is the lead's records step after the merge, not this section's.

## 15. Two sources: the merged search under load and the PKFare search deadline (OBE-167, 22 and 23 December 2026)

OBE-167 added `--pkfare-delay-ms <n>` and `--pkfare-switched-off` to `search-load.mjs` (the load README, section "Two sources (OBE-167)"): PKFare's fake, behind a proxy that holds every answer n ms, is searched beside the Amadeus stub for every tenant of the run, and the 500 ms budget judges the `flights.search` p95 without the suppliers' delays. This section records the task's timed runs and the PKFare search deadline fixed from them. Five set-ups ran at the Verify's options, 1000 searches each, every search counted, the start included (the owner's answer of 2026-12-21, quoted in the last subsections): N, the script as before (one source, the link to §14); A, Amadeus alone in the set-up of the runs with PKFare; M and P, both sources, PKFare held at the sandbox's median (1262 ms) and 95th percentile (8041 ms) of Shopping ([`pkfare-facts.md`](suppliers/pkfare-facts.md) 14.1); and H, PKFare held past its deadline. They ran in rounds of N, A, M, P and H, back to back, under the search deadline then in force, 30 000 ms. Rounds 1 and 2 ended. A restart of the machine cut round 3 during its P run, and the machine came back with another CPU model string (2.10 GHz instead of 2.30 GHz) and a slower calibration. By the owner's answer of 2026-12-23, "Keep the runs so far (Recommended)", the runs that count are the 13 taken before the restart, all on the 2.30 GHz machine of §14: three each of N, A and M and two each of P and H. Each of the 13 had a p95 within 500 ms (148.3 to 490.6 ms). From the two P runs the PKFare search deadline is fixed at **8200 ms**, provisional until PKFare confirms it. The Verify runs, the builder's VB and the reviewer's VR, ran on the machine that was there at the time, the 2.10 GHz one; the last three subsections record VB, VR and the result: both were within 500 ms (236.9 and 266.6 ms).

### Set-up

| Item | Value |
|---|---|
| Code | `ced5a9e13b08` (`ced5a9e13b08c631094e729886d8f30cea492595`): the dev tip after OBE-169's and OBE-188's merges (`d9f6bbc1952f`) with this task's first part, the load script's PKFare side, the load README's section and the facts file's riders, committed and reviewed before the rounds. Every run printed `ced5a9e13b08` without `+changes`. The search deadline in force was 30 000 ms: every JSON of A, M, P and H read `PKFARE_SEARCH_DEADLINE_MS` from the built adapter as 30000 (`load.pkfare.searchDeadlineMs`). The number of step 4, its tests, the facts file's step-4 paragraphs and this section came after the rounds, on the same branch. |
| Build | One forced build before round 1, ended at 22:49:34 UTC on 2026-12-22 (`pnpm build --filter=@velexis/ota-backend... --force`: 12 tasks, none from the cache, 17.9 s), on Node v24.23.0, then `ensure-services.sh`; no `db:migrate` and no `dev:keys` (the script builds its own database and key files). The API ran with the unit's `NODE_OPTIONS` (`--max-old-space-size=640 --max-semi-space-size=32`) and `MemoryMax=768M`, read from `deploy/systemd/velexis-ota-api.service`. |
| Machine of the rounds | 4 vCPUs (`nproc` 4; "Intel(R) Xeon(R) Processor @ 2.30GHz", every CPU at 2300 MHz in `/proc/cpuinfo` at each of the rounds' five calibrations), 15.7 GiB RAM, Linux 6.18.44 x64, PostgreSQL 16.16 and Redis 7.4.12 in containers (the script's database 14), as every run's JSON names them; up since about 17:19 UTC on 2026-12-22 (`uptime` read 5:31 at 22:50:38 UTC). The CPU model string is that of §14's runs. |
| The restart | Round 3 took N-3, A-3 and M-3; P-3 started at 01:46:45 UTC on 2026-12-23 and was cut by a restart of the machine between 02:00:07 UTC, the last load sample of round 3, and about 02:00:09 UTC (at 02:00:34 UTC the system's first process was 25 s old). `P-3.txt` holds only the run's two set-up lines, with no JSON and no `.meta`, so it is no run; H-3 and round 3's calibration after never ran, and round 3's log has no end. Nothing of this section offers a cause for the restart or for the slower machine. Every file of round 3 is kept with the runs, outside the repository. |
| Machine after the restart | 4 vCPUs, "Intel(R) Xeon(R) Processor @ 2.10GHz", 2100 MHz on each of the 4 CPUs. The lead's calibration at 02:06:05 UTC (the table below) read a least integer part of 12.3 ms, above the 11.7 ms that reads as a change of the machine, and a least of the three medians of 78.3 ms, against 67.0 to 68.7 ms in the rounds. No run that counts comes from this machine; VB and VR ran on it. |
| Calibration | §14's command (§14's Set-up), three processes, under the rounds' locks before and after each round; the same two readings (the least of the three medians, and the least integer part, where only a least integer part above about 11.7 ms reads as a change of the machine) and the same steal share. |
| The mode and the currency | N: `APP_ENV` `production` (the script's default), EUR, one source, the script's routes as before. A, M, P and H: `APP_ENV` `test` and USD, as both options set them (the load README's "Two sources (OBE-167)": the host guard refuses the fake's loopback host in production mode, and PKFare's declaration names USD only); every search from Madrid to ORY, LHR, JFK and LAX, the warm-up's to Paris CDG (the owner's answer of 2026-12-22, "Keep Madrid routes (Recommended)"), and the pick of the first offer from the searched origin (the owner's answer of 2026-12-22, "Amadeus's offer (Recommended)"), else the page's first, a PKFare offer priced through the derived PrecisePricing answer `derived-load-first-offer`. Test mode adds the development checks and is not `NODE_ENV=production`. |
| The lock and the load | Each round first waited, without the locks, for a 1-minute load average below 1.0, polled every 10 s; each wait ended at its first poll (round 1 at 0.42 at 22:50:38, round 2 at 0.05 at 00:15:36, round 3 at 0.01 at 01:37:00 UTC). Then it took the lock of the root test suites and the end-to-end lock, at once each time, and ran the calibration, its five runs back to back and the calibration again in one command, with the load average sampled every 5 s beside it. No other agent's heavy work ran during a round. The most sampled 1-minute load average of a run, from 5 s before its start to its end, was 1.05 to 2.18 (N 1.05–2.18, A 1.16–2.07, M 1.21–1.91, P 1.05–1.3, H 1.07–1.2). No run passed a load average of 6 and no run failed, so none was run again or retried. |
| Options | All: `node ota/backend/test/load/search-load.mjs --visitors 10 --searches 1000 --offers 150 <set-up> --json <file>` from the worktree's root, the other options at their defaults (2 tenants, the stub's 300 ms, no think time, 2 retries, one warm-up journey per visitor, Redis database 14, the 500 ms budget). N: no option. A: `--pkfare-switched-off`. M: `--pkfare-delay-ms 1262`. P: `--pkfare-delay-ms 8041`. H: `--pkfare-delay-ms 35000`. Round 1 ran from 22:50:38 to 00:07:23 UTC and round 2 from 00:15:36 to 01:32:26 UTC (76.75 and 76.8 minutes, against ruling (h)'s estimate of about 79); round 3 from 01:37:00 UTC until the restart. A run's measured phase took 182.0 to 186.6 s in N, 182.4 to 183.4 s in A, 188.0 to 192.2 s in M, 867.4 to 868.4 s in P and 3090.4 to 3091.8 s in H. |

### Which runs count

| Round | Locks taken (UTC) | N | A | M | P | H | Calibration after | End |
|---|---|---|---|---|---|---|---|---|
| 1 | 2026-12-22 22:50:38 | N-1 | A-1 | M-1 | P-1 | H-1 | 00:07:21 | 00:07:23, nothing to stop for |
| 2 | 2026-12-23 00:15:36 | N-2 | A-2 | M-2 | P-2 | H-2 | 01:32:23 | 01:32:26, nothing to stop for |
| 3 | 2026-12-23 01:37:00 | N-3 | A-3 | M-3 | P-3 cut by the restart: no run | not run | not taken | cut by the restart |

The runs that count are exactly N-1, N-2, N-3, A-1, A-2, A-3, M-1, M-2, M-3, P-1, P-2, H-1 and H-2, each on its first try (no `-again` or `-retry` run): three each of N, A and M, two each of P and H, by the owner's answer of 2026-12-23 quoted below. All 13 ran on the 2.30 GHz machine.

### The calibrations

Times in ms. The two readings are in bold: the least of the three medians and the least integer part. Every calibration printed the check value `503474076` in all three processes. The steal over a round is on its first row; round 3 has none, since its calibration after was never taken.

| Machine | Calibration | Time (UTC) | Load avg 1 min | MHz (4 CPUs) | Three medians (ms) | **Least of the three** (ms) | Integer parts (ms) | **Least integer part** (ms) | JSON and sort parts (ms) | Check | Steal over the round |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2.30 GHz | round 1, before | 2026-12-22 22:50:38 | 0.42 | 2300 | 68.5 / 84.0 / 68.8 | **68.5** | 10.5 / 10.8 / 10.5 | **10.5** | 57.8 / 59.7 / 58.0 | 503474076 | 0.06 % (1147 of 1835311 ticks) |
| 2.30 GHz | round 1, after | 2026-12-23 00:07:21 | 0.24 | 2300 | 68.5 / 68.0 / 67.7 | **67.7** | 10.5 / 10.6 / 10.5 | **10.5** | 58.0 / 57.1 / 57.0 | 503474076 |  |
| 2.30 GHz | round 2, before | 2026-12-23 00:15:36 | 0.05 | 2300 | 67.3 / 67.0 / 67.3 | **67.0** | 10.6 / 10.6 / 10.6 | **10.6** | 56.3 / 56.3 / 56.7 | 503474076 | 0.05 % (1004 of 1836985 ticks) |
| 2.30 GHz | round 2, after | 2026-12-23 01:32:23 | 0.79 | 2300 | 68.7 / 68.3 / 102.9 | **68.3** | 10.6 / 10.6 / 11.4 | **10.6** | 58.1 / 57.7 / 90.1 | 503474076 |  |
| 2.30 GHz | round 3, before | 2026-12-23 01:37:00 | 0.01 | 2300 | 70.7 / 68.7 / 68.8 | **68.7** | 11.1 / 10.5 / 10.6 | **10.5** | 58.6 / 57.8 / 58.3 | 503474076 | none |
| 2.10 GHz | the lead's, after the restart | 2026-12-23 02:06:05 | 0.05 | 2100 | 79.9 / 78.3 / 81.0 | **78.3** | 12.3 / 12.4 / 12.5 | **12.3** | 67.5 / 65.9 / 68.3 | 503474076 |  |

### The runs

Columns as in §14's run tables. "−delays": each search less the hold it waited for, the stub's 300 ms for N ("without the stub delay", §14's figure), and for A, M, P and H the suppliers' delays, max(stub delay, min(n, D)) with D the deadline the run read (300, 1262, 8041 and 30000 ms); the budget judges this p95. "price p95 −delay": Amadeus's `flights.price` less the stub's hold. The second table of each set-up gives the per-source figures of the JSON: "search p95 without the sources' calls" is each search less the longest `duration_ms` of its source rows; a PKFare price is less 2 × n (PrecisePricing, then Penalty). Under the tables, the figures per set-up.

**N** (no option):

| Run | Started (UTC) | Load avg 1 min: start / middle / end; most sampled | Journeys completed / refused / failed | search p50 −delays | **search p95 −delays** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | price p95 −delay | CPU per journey (ms) | GC share of the phase | `429` share of the search attempts | Steal | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| N-1 | 22:50:40 | 0.47 / 0.84 / 0.68; 1.12 | 893 / 107 / 0 | 102.3 | **196.3** | 175.2 | 403.7 | 100.9 | 20 of 47 | 102.3 | 96.1 | 1.75 % | 42.0 % | 0.21 % | 0 |
| N-2 | 00:15:39 | 0.12 / 0.51 / 0.74; 1.05 | 920 / 80 / 0 | 94.3 | **185.4** | 170.9 | 325.15 | 92.9 | 20 of 48 | 99.2 | 93.3 | 2.08 % | 39.6 % | 0.16 % | 0 |
| N-3 | 01:37:03 | 0.09 / 0.81 / 2.07; 2.18 | 900 / 100 / 0 | 106.4 | **206** | 186.2 | 281.1 | 105.8 | 20 of 48 | 108.4 | 97.2 | 1.65 % | 41.1 % | 0.14 % | 0 |

**A** (`--pkfare-switched-off`):

| Run | Started (UTC) | Load avg 1 min: start / middle / end; most sampled | Journeys completed / refused / failed | search p50 −delays | **search p95 −delays** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | price p95 −delay | CPU per journey (ms) | GC share of the phase | `429` share of the search attempts | Steal | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| A-1 | 22:53:52 | 0.68 / 0.82 / 1.11; 1.61 | 894 / 106 / 0 | 104.2 | **202.5** | 185.4 | 470.3 | 102.8 | 20 of 48 | 120.7 | 92.8 | 1.71 % | 40.2 % | 0.17 % | 0 |
| A-2 | 00:18:54 | 0.74 / 0.94 / 0.68; 1.16 | 897 / 103 / 0 | 94.3 | **188.6** | 167.7 | 353.5 | 93.1 | 20 of 48 | 97.4 | 83.8 | 1.57 % | 39.6 % | 0.17 % | 0 |
| A-3 | 01:40:16 | 2.07 / 1.63 / 0.74; 2.07 | 889 / 111 / 0 | 106.5 | **208.4** | 195.4 | 409.1 | 105.7 | 20 of 48 | 118.6 | 96 | 1.77 % | 40.3 % | 0.16 % | 0 |

| Run | Mode, currency | PKFare held / deadline D / off each search (ms) | search p95 without the sources' calls | Amadeus rows: outcomes; share of the merged list; duration p50 / slowest | PKFare rows: outcomes; share; duration p50 / slowest | price p95 −delays, Amadeus (priced) | price p95 −delays, PKFare (priced) | Picks: from the searched origin / the page's first | PKFare calls at its proxy (closed by the API before the held answer) |
|---|---|---|---|---|---|---|---|---|---|
| A-1 | test, USD | switched off / 30000 / 300 | 164.9 | 1583 rows: failed 637, ok 946; 100 %; 318 / 497 | 0 rows: none; 0 %; - / - | 120.7 (894) | - (0) | 946 / 0 | none |
| A-2 | test, USD | switched off / 30000 / 300 | 153.5 | 1568 rows: failed 621, ok 947; 100 %; 316 / 453 | 0 rows: none; 0 %; - / - | 97.4 (897) | - (0) | 947 / 0 | none |
| A-3 | test, USD | switched off / 30000 / 300 | 167.4 | 1577 rows: failed 635, ok 942; 100 %; 317 / 432 | 0 rows: none; 0 %; - / - | 118.6 (889) | - (0) | 942 / 0 | none |

**M** (`--pkfare-delay-ms 1262`):

| Run | Started (UTC) | Load avg 1 min: start / middle / end; most sampled | Journeys completed / refused / failed | search p50 −delays | **search p95 −delays** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | price p95 −delay | CPU per journey (ms) | GC share of the phase | `429` share of the search attempts | Steal | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| M-1 | 22:57:05 | 1.11 / 1.19 / 0.7; 1.91 | 1000 / 0 / 0 | 112.4 | **220.2** | 215.4 | 261.7 | 111.8 | 10 of 51 | 130.5 | 81.2 | 1.69 % | 0.0 % | 0.17 % | 0 |
| M-2 | 00:22:07 | 0.68 / 1.12 / 0.64; 1.21 | 1000 / 0 / 0 | 111.5 | **200** | 194.4 | 213.75 | 109.8 | 14 of 51 | 132.3 | 73.6 | 1.59 % | 0.0 % | 0.14 % | 0 |
| M-3 | 01:43:29 | 0.74 / 1.26 / 0.95; 1.5 | 1000 / 0 / 0 | 72.7 | **148.3** | 132.1 | 293.35 | 72 | 12 of 51 | 86.3 | 68 | 1.48 % | 0.0 % | 0.09 % | 0 |

| Run | Mode, currency | PKFare held / deadline D / off each search (ms) | search p95 without the sources' calls | Amadeus rows: outcomes; share of the merged list; duration p50 / slowest | PKFare rows: outcomes; share; duration p50 / slowest | price p95 −delays, Amadeus (priced) | price p95 −delays, PKFare (priced) | Picks: from the searched origin / the page's first | PKFare calls at its proxy (closed by the API before the held answer) |
|---|---|---|---|---|---|---|---|---|---|
| M-1 | test, USD | 1262 / 30000 / 1262 | 193.2 | 1000 rows: failed 44, ok 956; 94.4 %; 329 / 453 | 1000 rows: ok 1000; 5.6 %; 1274 / 1371 | 130.5 (956) | 121 (44) | 956 / 44 | Shopping 1000 (0), PrecisePricing 44 (0), Penalty 44 (0) |
| M-2 | test, USD | 1262 / 30000 / 1262 | 182.5 | 1000 rows: failed 46, ok 954; 94.4 %; 328 / 432 | 1000 rows: ok 1000; 5.6 %; 1273 / 1341 | 132.3 (954) | 129.2 (46) | 954 / 46 | Shopping 1000 (0), PrecisePricing 46 (0), Penalty 46 (0) |
| M-3 | test, USD | 1262 / 30000 / 1262 | 133.3 | 1000 rows: failed 59, ok 941; 94.4 %; 319 / 428 | 1000 rows: ok 1000; 5.6 %; 1270 / 1337 | 86.3 (941) | 71.3 (59) | 941 / 59 | Shopping 1000 (0), PrecisePricing 59 (0), Penalty 59 (0) |

**P** (`--pkfare-delay-ms 8041`):

| Run | Started (UTC) | Load avg 1 min: start / middle / end; most sampled | Journeys completed / refused / failed | search p50 −delays | **search p95 −delays** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | price p95 −delay | CPU per journey (ms) | GC share of the phase | `429` share of the search attempts | Steal | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| P-1 | 23:00:27 | 0.7 / 0.28 / 0.63; 1.3 | 1000 / 0 / 0 | 150.8 | **326.6** | 326.6 | 297.6 | 148.8 | 1 of 51 | 163.4 | 99.8 | 0.5 % | 0.0 % | 0.09 % | 0 |
| P-2 | 00:25:28 | 0.67 / 0.68 / 0.57; 1.05 | 1000 / 0 / 0 | 177.2 | **281.1** | 272 | 367.65 | 175.75 | 10 of 52 | 178.8 | 96.6 | 0.5 % | 0.0 % | 0.06 % | 0 |

| Run | Mode, currency | PKFare held / deadline D / off each search (ms) | search p95 without the sources' calls | Amadeus rows: outcomes; share of the merged list; duration p50 / slowest | PKFare rows: outcomes; share; duration p50 / slowest | price p95 −delays, Amadeus (priced) | price p95 −delays, PKFare (priced) | Picks: from the searched origin / the page's first | PKFare calls at its proxy (closed by the API before the held answer) |
|---|---|---|---|---|---|---|---|---|---|
| P-1 | test, USD | 8041 / 30000 / 8041 | 298.4 | 1000 rows: ok 1000; 94.7 %; 339 / 549 | 1000 rows: ok 1000; 5.3 %; 8054 / 8148 | 163.4 (1000) | - (0) | 1000 / 0 | Shopping 1000 (0) |
| P-2 | test, USD | 8041 / 30000 / 8041 | 255.4 | 1000 rows: ok 1000; 94.7 %; 349 / 451 | 1000 rows: ok 1000; 5.3 %; 8055 / 8112 | 178.8 (1000) | - (0) | 1000 / 0 | Shopping 1000 (0) |

**H** (`--pkfare-delay-ms 35000`):

| Run | Started (UTC) | Load avg 1 min: start / middle / end; most sampled | Journeys completed / refused / failed | search p50 −delays | **search p95 −delays** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | price p95 −delay | CPU per journey (ms) | GC share of the phase | `429` share of the search attempts | Steal | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| H-1 | 23:15:12 | 0.63 / 0.04 / 0.24; 1.07 | 1000 / 0 / 0 | 364.7 | **469.9** | 470.7 | 373.05 | 364.45 | 0 of 51 | 225.6 | 155.5 | 0.32 % | 0.0 % | 0.03 % | 0 |
| H-2 | 00:40:13 | 0.61 / 0.14 / 0.79; 1.2 | 1000 / 0 / 0 | 367.7 | **490.6** | 490.6 | 442.3 | 367.4 | 1 of 51 | 232.7 | 157 | 0.33 % | 0.0 % | 0.03 % | 0 |

| Run | Mode, currency | PKFare held / deadline D / off each search (ms) | search p95 without the sources' calls | Amadeus rows: outcomes; share of the merged list; duration p50 / slowest | PKFare rows: outcomes; share; duration p50 / slowest | price p95 −delays, Amadeus (priced) | price p95 −delays, PKFare (priced) | Picks: from the searched origin / the page's first | PKFare calls at its proxy (closed by the API before the held answer) |
|---|---|---|---|---|---|---|---|---|---|
| H-1 | test, USD | 35000 / 30000 / 30000 | 465.9 | 1000 rows: ok 1000; 100 %; 401 / 517 | 1000 rows: timed_out 1000; 0 %; 30003 / 30036 | 225.6 (1000) | - (0) | 1000 / 0 | Shopping 1000 (1000) |
| H-2 | test, USD | 35000 / 30000 / 30000 | 485.9 | 1000 rows: ok 1000; 100 %; 405 / 576 | 1000 rows: timed_out 1000; 0 %; 30003 / 30029 | 232.7 (1000) | - (0) | 1000 / 0 | Shopping 1000 (1000) |

**Per set-up**, over the runs that count:

| Set-up | Runs that count | search p95 −delays: range, median | price p95 −delay, Amadeus: range, median | price p95 −delays, PKFare: range, median | CPU per journey: range, median | `429` share: range, median | Runs above 500 ms |
|---|---|---|---|---|---|---|---|
| N | 3 | 185.4–206, median 196.3 | 99.2–108.4, median 102.3 | - | 93.3–97.2, median 96.1 | 39.6–42.0 %, median 41.1 % | none |
| A | 3 | 188.6–208.4, median 202.5 | 97.4–120.7, median 118.6 | - | 83.8–96, median 92.8 | 39.6–40.3 %, median 40.2 % | none |
| M | 3 | 148.3–220.2, median 200 | 86.3–132.3, median 130.5 | 71.3–129.2, median 121 | 68–81.2, median 73.6 | 0.0 % | none |
| P | 2 | 281.1–326.6, median 303.85 | 163.4–178.8, median 171.1 | - | 96.6–99.8, median 98.2 | 0.0 % | none |
| H | 2 | 469.9–490.6, median 480.25 | 225.6–232.7, median 229.15 | - | 155.5–157, median 156.25 | 0.0 % | none |

**The visitors' search times at M, P and H**, `flights.search` as the visitors timed it, the holds included (ms):

| Run | p50 / p95 / max | p95 −delays | PKFare rows: duration p50 / slowest |
|---|---|---|---|
| M-1 | 1374.4 / 1482.2 / 1569.4 | 220.2 | 1274 / 1371 |
| M-2 | 1373.5 / 1462 / 1533.1 | 200 | 1273 / 1341 |
| M-3 | 1334.7 / 1410.3 / 1584.3 | 148.3 | 1270 / 1337 |
| P-1 | 8191.8 / 8367.6 / 8526.2 | 326.6 | 8054 / 8148 |
| P-2 | 8218.2 / 8322.1 / 8457.8 | 281.1 | 8055 / 8112 |
| H-1 | 30364.7 / 30469.9 / 30613.6 | 469.9 | 30003 / 30036 |
| H-2 | 30367.7 / 30490.6 / 30617 | 490.6 | 30003 / 30029 |

### The PKFare search deadline (step 4)

The deadline lets an answer at the sandbox's 95th percentile of Shopping through with Velexis's own time on top (the go note's ruling (i)): the smallest multiple of 100 ms at or above the slowest `duration_ms` of the PKFare `flight_search_sources` rows of the P runs that count, whose proxy held every PKFare answer 8041 ms (14.1 of the facts file). By the owner's answer of 2026-12-23 those are the two P runs, P-1 and P-2.

```text
deadline = the smallest multiple of 100 ms at or above the slowest duration_ms of the PKFare rows of P-1 and P-2
         = ⌈8148 / 100⌉ × 100 ms   (P-1: 1000 rows, all ok, the slowest 8148 ms; P-2: 1000 rows, all ok, the slowest 8112 ms)
         = 8200 ms
```

- **The rows.** The 2000 rows were all `ok`, from 8047 to 8148 ms: the 8041 ms hold plus 6 to 107 ms of the fake's, the proxy's and Velexis's own time. The median over the 2000 pooled rows was **8055 ms** (nearest-rank, as the script's own median); the median of the two runs' medians (8054 and 8055 ms) is 8054.5 ms. The 95th percentile of the pooled rows was 8079 ms (P-1's 8084, P-2's 8075).
- **Not taken** (the go note's ruling (i) names them): 8041 ms itself, which every one of the 2000 rows exceeded, so an answer at the 95th percentile would have missed by Velexis's own time; the 95th percentile of the durations, 8079 ms, which 93 of the 2000 rows exceeded (63 of P-1's, 30 of P-2's); and a round number with a margin. Rounded up to 100 ms from the slowest, 8200 ms leaves 52 ms above P-1's slowest row; at 8100 ms, 24 of the rows (22 of P-1's, 2 of P-2's) would have taken longer than the deadline.
- **In the code.** `PKFARE_SEARCH_DEADLINE_MS` (`ota/backend/src/supply/adapters/pkfare/search-call.ts`) is 8200 ms, marked provisional; the search's deadline is the smaller of it and the client's time-out of Shopping, which stays 30 s (`limits.ts`), so 8200 ms. `search-call.test.ts`'s deadline case pins the number and that it is below the engine's default (30 000 ms) and above 8041 ms; `supply-registry.test.ts` reads the constant (the owner's answer of 2026-12-22 on that file); `pkfare-search.int.test.ts`'s FIX-W88-DEADLINE-INT case follows the constant, so it waits about 8.2 s in real time instead of about 30 s.
- **Provisional.** The number rests on the sandbox's times of 2026-12-15 (one first call at 8041 ms among 21 successes, 14.1) and on the fake's and the agents' machine's times, not on production times (plan §9.2); it stays provisional until PKFare confirms it (PKF-014, Q28), and PKF-014 stays `assumed` (the facts file's rule 4, 14.3 and 14.4, by the owner's answer of 2026-12-22 on the evidence rule).
- **The rounds ran before the number.** M, P and H ran with D = 30 000 ms. P's hold, 8041 ms, is below both deadlines, so P's figures do not depend on which one was in force. H held every answer past both (35 000 ms): it ran with every search waiting 30 000 ms for PKFare, and with 8200 ms a search of H would wait about 8.2 s; no run of H was taken at 8200 ms.

### What the runs show

All runs below are from one machine, the 2.30 GHz machine of the rounds. VB and VR ran on the 2.10 GHz machine after the restart and are not compared with them.

1. **Every run that counts was within 500 ms.** The `flights.search` p95 without the suppliers' delays (N: without the stub delay) was 185.4–206 ms in N (median 196.3), 188.6–208.4 ms in A (202.5), 148.3–220.2 ms in M (200), 281.1–326.6 ms in P (303.85) and 469.9–490.6 ms in H (480.25). The highest was H-2's 490.6 ms, 9.4 ms below the budget. Every run had 0 unexpected answers, no failed journey and exit code 0, and ran at a most sampled 1-minute load average of at most 2.18.
2. **A against N.** A's median was 6.2 ms above N's (202.5 against 196.3 ms), its CPU per journey 3.3 ms below (92.8 against 96.1 ms) and its Amadeus price p95 16.3 ms above (118.6 against 102.3 ms); its `429` share was 40.2 % against 41.1 %. A differs from N in its mode (test against production), its currency (USD against EUR), its routes (from Madrid), the pick and PKFare's side set up with its connections switched off; A's searches reached no PKFare: 0 PKFare rows, no request at the proxy.
3. **M, P and H against A** (medians). The p95 without the suppliers' delays: M −2.5 ms (200 against 202.5), P +101.35 ms (303.85), H +277.75 ms (480.25). The Amadeus price p95: M +11.9 ms (130.5), P +52.5 ms (171.1), H +110.55 ms (229.15). The CPU per journey: M −19.2 ms (73.6), P +5.4 ms (98.2), H +63.45 ms (156.25). The search p95 without the sources' calls (each search less its longest source row) was 133.3–193.2 ms in M, 255.4–298.4 ms in P and 465.9–485.9 ms in H, against 153.5–167.4 ms in A.
4. **The `429` share and the pace.** N and A had 39.6 to 42.0 % of their search attempts refused `429` (80 to 111 journeys refused after their retries); M, P and H had none, and every journey completed. Their journeys per second were 4.9 in N and A, 5.2 to 5.3 in M, 1.2 in P and 0.3 in H, and the Amadeus calls the buckets let through came at a mean of 9.9 to 10.1 a second in N, A and M, 2.3 in P and 0.6 in H (each search of M, P and H waits for PKFare's held answer or the deadline).
5. **PKFare's side.** In M and P every search had one PKFare row, `ok`, with 8 offers received and kept (5.6 % of the merged list in M, 5.3 % in P); the PKFare rows took 1266 to 1371 ms in M (the medians 1270–1274 ms) and 8054–8055 ms in P (the slowest 8112–8148 ms). In M, Amadeus's row failed in 44, 46 and 59 searches; those searches answered PKFare's offers alone, and their journeys priced the page's first offer, a PKFare offer (PrecisePricing and Penalty each 44, 46 and 59 times at the proxy), with a PKFare price p95 without its delays of 121, 129.2 and 71.3 ms. In P and H every journey priced Amadeus's offer from the searched origin. In H every PKFare row was `timed_out`, after 29999 to 30036 ms (the median 30003 ms in both runs), the API closed all 1000 held Shopping calls before the answer, and every search answered with Amadeus's offers (Amadeus 100 % of the merged list), so acceptance 2's "every search still answers the Amadeus offers" held in both H runs.
6. **Where the slowest searches started.** In N and A 20 searches started in the first 2 s of the measured phase, and all 20 were at or above the p95 (20 of 47 or 48, the p95 the 47th or 48th slowest of 938 to 958 searches answered 2xx). In M 12 to 14 searches started in the first 2 s, and 10, 14 and 12 of the 51 at or above the p95 did; in P and H 10 started there, and of the searches at or above the p95 1 of 51 did in P-1, 10 of 52 in P-2, 0 of 51 in H-1 and 1 of 51 in H-2. In H 21 (H-1) and 43 (H-2) searches took more than 500 ms without the suppliers' delays, the slowest 613.6 and 617.0 ms, started 278.5 and 804.0 s into the phase; one of H-2's 43 started in the first 2 s. In N, M and P no search took more than 500 ms; in A one did (A-1, 527.8 ms, in the first 2 s).
7. **N against §14's long series** (the same CPU model string; another code, §14's `03d29cda02db` against this section's `ced5a9e13b08`). N's p95 median, 196.3 ms, was 8.3 ms above that of §14's L runs at 0 rules (188.0 ms; 179.7–209.2), and its CPU per journey, 96.1 ms, 3.8 ms above (92.3 ms; 90.1–98.5).
8. **M-3.** M-3's p95 (148.3 ms), p50 (72.7 ms), median after 5 s (72.0 ms), Amadeus price p95 (86.3 ms) and CPU per journey (68 ms) were the lowest of M's three and below A's three; its PKFare rows took as long as M-1's and M-2's (1270 ms at the median). This section gives no cause.
9. **The calibrations and the steal.** In the rounds' five calibrations every CPU read 2300 MHz; the least integer part was 10.5 or 10.6 ms (none above 11.7 ms) and the least of the three 67.0 to 68.7 ms. The steal was 0.06 % over round 1 and 0.05 % over round 2, and 0.03 to 0.21 % per run. After the restart the lead's calibration read 2100 MHz, a least integer part of 12.3 ms (above 11.7 ms: a change of the machine) and a least of the three of 78.3 ms; that comparison of two machines is the only one this list makes, and it is of the calibrations, not of runs.
10. **What the runs do not show.** No profile of the API was taken, so the runs do not show where the API spends the first searches' time, why M-3 ran faster than M-1 and M-2, or why some of H's searches took more than 500 ms mid-run. The fake and its proxy stand in for PKFare: the runs show the cost of a second source to Velexis, not PKFare's times. Why the machine restarted and why it came back slower is not shown.

### The owner's answers

The lead asked the owner seven dialogs of questions with fixed options for wave 92 (2026-12-21 to 2026-12-23); each time the owner chose an offered option and wrote no text of their own. The questions and the options chosen for this task, with their texts, verbatim (OBE-167's notes in the agent task plan also name the options not chosen):

1. Dialog 1 (2026-12-21), question 3, header "OBE-167": "OBE-167 (PKFare searched beside Amadeus; it fixes PKFare's search deadline) stops if the search p95 misses 500 ms, and its Verify runs 200 searches. On today's machine, 2 of 6 runs at 200 searches missed 500 ms with no rules at all; at 1000 searches every run was within. What should OBE-167's 500 ms p95 count?" The owner chose "(A) All of 1000 searches (Recommended)", whose text was "As you chose for OBE-220: its Verify and timed runs at 1000 searches, every search counted, the start included; the budget stays 500 ms. No extra agent-hours, about 2 to 4 hours of machine time. It is again a count chosen after the 200-search results are known, which its record will say." So the count was chosen after the 200-search results of §14 were known, as the chosen option's own text says, and this section claims nothing at 200 searches.
2. Dialog 2 (2026-12-22), question 4, header "Deadline": "OBE-167 fixes PKFare's search deadline as one number from its own timed runs. The sandbox's 95th percentile was 8041 ms; today's code waits 30 s. Should 8041 ms be adopted now, before OBE-167?" The owner chose "(ii) Leave it to OBE-167 (Recommended)", whose text was "OBE-167's step 4 sets the number from its own runs, provisional, in this wave. No extra task."
3. Dialog 3 (2026-12-22), question 3, header "Evidence": "OBE-167 will mark PKFare's search deadline in the PKFare facts file. The sandbox's search times exist only as timing lines in committed run logs; no PKFare document states them. How should a row backed only by such timings be marked?" The owner chose "Assumed, number provisional (Recommended)", whose text was "The row stays assumed and the deadline is marked provisional until PKFare confirms it. The lead's reading; OBE-167's step 4 already calls the number provisional."
4. Dialog 4 (2026-12-22), question 4, header "OBE-167 file": "OBE-167 sets PKFare's search deadline to one measured number. A unit test outside its files, supply-registry.test.ts (lines 701-702), expects today's 30 000 ms, so it fails once the number changes. May OBE-167 change those two lines to read the new constant?" The owner chose "Yes, OBE-167's files (Recommended)", whose text was "The test joins OBE-167's files for those two lines only. OBE-167 also updates the comment in pkfare-search.int.test.ts that says '30 s today; OBE-167 fixes the number'."
5. Dialog 5 (2026-12-22), question 2, header "OBE-167": the owner chose "Amadeus's offer (Recommended)", whose text was "In the PKFare runs the visitor prices the first offer from the searched origin, which is always Amadeus's. If Amadeus refused the search, it prices PKFare's offer through an answer derived from the recorded one. This measures what was planned, in about 4 hours of machine time, for about 0.5 to 1 agent-hour more."
6. Dialog 6 (2026-12-22), question 2, header "OBE-167": the owner chose "Keep Madrid routes (Recommended)", whose text was "The runs with PKFare search from Madrid. Nothing else changes, and the about 4 hours of timed runs start after OBE-169 and OBE-188 have merged."
7. Dialog 7 (2026-12-23), question 1, header "OBE-167": "OBE-167 (load test with both suppliers): the machine restarted during round 3 and came back as a different, slower one (2.10 GHz instead of 2.30 GHz). Its calibration is about 15% slower, which the plan's own test reads as a change of machine. The plan asks for three runs of each set-up on one machine. Before the restart every run was within 500 ms: N, A and M three times each, P and H twice (H's highest was 490.6 ms). OBE-169 and OBE-188 are merged and audited; OBE-167 is not merged. How should OBE-167 go on?" The owner chose "Keep the runs so far (Recommended)", whose text was "Every counted run stays on the first machine, the one performance.md's earlier figures come from: N, A and M three times, P and H twice. The deadline comes from the two P runs: their slowest PKFare answer, 8148 ms, gives 8200 ms. Only the two Verify runs remain, about 20 minutes on the new machine. Section 15 names both machines."

**What the answers settle here.** The budget stays 500 ms, over every search of a run of 1000 searches, the start included; the number is OBE-167's own, provisional, with PKF-014 left `assumed`; the registry test reads the constant; the runs with PKFare search from Madrid and price Amadeus's offer from the searched origin; and step 3's "Three runs each" and the go note's "the three P runs" of step 4 are read, by the owner's choice of dialog 7, as the runs so far: three each of N, A and M, two each of P and H, all on the 2.30 GHz machine (OBE-167's note of 2026-12-23). The option's "about 20 minutes on the new machine" is an estimate, not a measurement.

### The builder's Verify run VB

After the step-4 commit, on it, the builder took VB: the block's Verify line exactly as written, with `--json <file>` added to its search-load command only, alone on the machine and by the rounds' method (the go note's ruling (k)), on the machine that was there at the time (the lead's ruling 28), the 2.10 GHz one.

| Item | Value |
|---|---|
| Code | VB printed `bcc4c896c60e` (`bcc4c896c60e64978b136f7f0be9a08eee5db9f4`) without `+changes`: this task's commit with step 4 and this section up to the subsection before this one. Its JSON read `PKFARE_SEARCH_DEADLINE_MS` from the built adapter as 8200 (`load.pkfare.searchDeadlineMs`). The amend after VB added this subsection and the lines that give VB's result, all in this page. |
| Build | One forced build before it, from 06:54:03 to 06:54:26 UTC on 2026-12-23 (`pnpm build --filter=@velexis/ota-backend... --force`: 12 tasks, none from the cache, 21.9 s), on Node v24.23.0, then `ensure-services.sh`; no `db:migrate` and no `dev:keys`. |
| Machine | 4 vCPUs (`nproc` 4; "Intel(R) Xeon(R) Processor @ 2.10GHz", every CPU at 2100 MHz at both calibrations), 15.7 GiB RAM, Linux 6.18.44 x64 (`6.18.44-fc-v5705`, where the rounds' JSONs named `6.18.44-fc-v4990`), PostgreSQL 16.16 and Redis 7.4.12, as VB's JSON names them; up since about 05:34 UTC (`uptime` read 1:20 at 06:54:37 UTC), so it had restarted again after the lead's calibration of 02:06:05 UTC, when it had been up 5 minutes. |
| The lock and the load | The wait without the locks ended at its first poll (0.83 at 06:54:37 UTC); both locks were then taken at once, and the calibration, the line once and the calibration again ran in one command, the load average sampled every 5 s beside it. No other agent's heavy work ran. The most sampled 1-minute load average of the search-load command was 1.81; it passed no load of 6 and did not fail, so it was not run again. |
| The line | `node --check ota/backend/test/load/booking-load.mjs && node --test tools/perf/*.test.mjs && node ota/backend/test/load/search-load.mjs --visitors 10 --searches 1000 --offers 150 --pkfare-delay-ms 300 && pnpm --filter @velexis/ota-backend lint`, with `--json <file>` after `--pkfare-delay-ms 300`, from 06:54:41 to 06:57:53 UTC: exit 0. In turn: `node --check` exit 0; `tools/perf` 66 of 66; the search-load command from 06:54:42 to 06:56:55 UTC, its measured phase 123.4 s, exit 0; the backend's lint exit 0. The search-load command ran both sources with every PKFare answer held 300 ms, in test mode and USD, from Madrid with the pick, D = 8200 ms, and took 300 ms off each search. |

VB's calibrations (columns as in the calibration table above):

| Machine | Calibration | Time (UTC) | Load avg 1 min | MHz (4 CPUs) | Three medians (ms) | **Least of the three** (ms) | Integer parts (ms) | **Least integer part** (ms) | JSON and sort parts (ms) | Check | Steal over the run |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2.10 GHz | VB, before | 2026-12-23 06:54:37 | 0.83 | 2100 | 136.3 / 103.7 / 87.0 | **87.0** | 13.8 / 13.5 / 13.4 | **13.4** | 123.1 / 80.8 / 73.1 | 503474076 | 0.30 % (241 of 79936 ticks) |
| 2.10 GHz | VB, after | 2026-12-23 06:57:53 | 1.45 | 2100 | 83.2 / 85.2 / 84.8 | **83.2** | 13.2 / 13.4 / 12.8 | **12.8** | 69.9 / 71.8 / 70.1 | 503474076 |  |

Both least integer parts, 13.4 and 12.8 ms, are above 11.7 ms, as the lead's 12.3 ms after the restart was: by §14's reading this is not the rounds' machine. The least of the three was 87.0 and 83.2 ms, against the lead's 78.3 ms at 02:06:05 UTC on the same CPU model string.

VB (columns as in the run tables above):

| Run | Started (UTC) | Load avg 1 min: start / middle / end; most sampled | Journeys completed / refused / failed | search p50 −delays | **search p95 −delays** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | price p95 −delay | CPU per journey (ms) | GC share of the phase | `429` share of the search attempts | Steal | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| VB-1 | 06:54:42 | 0.85 / 1.29 / 1.31; 1.81 | 935 / 65 / 0 | 115.8 | **236.9** | 192.7 | 686.65 | 113.3 | 20 of 51 | 145 | 79.9 | 2.03 % | 0.0 % | 0.39 % | 0 |

| Run | Mode, currency | PKFare held / deadline D / off each search (ms) | search p95 without the sources' calls | Amadeus rows: outcomes; share of the merged list; duration p50 / slowest | PKFare rows: outcomes; share; duration p50 / slowest | price p95 −delays, Amadeus (priced) | price p95 −delays, PKFare (priced) | Picks: from the searched origin / the page's first | PKFare calls at its proxy (closed by the API before the held answer) |
|---|---|---|---|---|---|---|---|---|---|
| VB-1 | test, USD | 300 / 8200 / 300 | 185.3 | 1000 rows: failed 347, ok 653; 92.1 %; 325 / 565 | 1000 rows: ok 1000; 7.9 %; 313 / 553 | 145 (588) | 121.5 (347) | 653 / 347 | Shopping 1000 (0), PrecisePricing 347 (0), Penalty 347 (0) |

All 1000 of VB's searches answered 201; 20 started in the first 2 s of the measured phase, the first ten within 3.7 ms of each other, and all 20 were at or above the p95, the 51st slowest. 35 searches took more than 500 ms without the suppliers' delays (the slowest 750.1 ms), all of them started in the first 4.52 s of the phase, 17 of them in the first 2 s. In 347 searches Amadeus's row failed and the search answered PKFare's offers alone; those journeys priced the page's first offer, a PKFare offer (PrecisePricing and Penalty 347 times each at the proxy), and the other 653 priced Amadeus's offer from the searched origin. Of the 1301 price attempts 366 were refused `429` (the search's `429` share was 0.0 %), and 65 journeys were refused at the price after their retries. The visitors timed the search at 415.8 ms at the median, 536.9 ms at the p95 and 1050.1 ms at the most, the 300 ms hold included. VB ran on another machine than the rounds' runs and is not compared with them (the lead's ruling 28).

**VB's result.** VB's `flights.search` p95 without the suppliers' delays was 236.9 ms, within 500 ms (263.1 ms below it), and its Verify line exited 0, so VB passed.

### The reviewer's Verify run VR

After VB and the reviewer's checks of this section, on the same commit's code, the reviewer took VR in the same way: the block's Verify line exactly as written, with `--json <file>` added to its search-load command only, alone on the machine and by the rounds' method (the go note's ruling (k)), on the machine that was there at the time (the lead's ruling 28), the 2.10 GHz one.

| Item | Value |
|---|---|
| Code | VR printed `c6eacfe42cf1` (`c6eacfe42cf1e9495b5dd5f761c422855386980a`) without `+changes`: this task's commit with step 4, this section and VB's subsection. Its JSON read `PKFARE_SEARCH_DEADLINE_MS` from the built adapter as 8200 (`load.pkfare.searchDeadlineMs`). The code is that of VB's commit: the amends between them changed only this page. The amend after VR added this subsection, the next one and the lines that give VR's result, all in this page. |
| Build | One forced build before it, from 07:47:25 to 07:47:49 UTC on 2026-12-23 (`pnpm build --filter=@velexis/ota-backend... --force`: 12 tasks, none from the cache, 23.5 s), on Node v24.23.0, after `ensure-services.sh`; no `db:migrate` and no `dev:keys`. |
| Machine | 4 vCPUs (`nproc` 4; "Intel(R) Xeon(R) Processor @ 2.10GHz", every CPU at 2100 MHz at both calibrations), 15.7 GiB RAM, Linux 6.18.44 x64 (`6.18.44-fc-v5705`), PostgreSQL 16.16 and Redis 7.4.12, as VR's JSON names them; up since about 05:34 UTC (`uptime` read 2:14 at 07:48:08 UTC), so with no restart since VB. |
| The lock and the load | The wait without the locks ended at its second poll (1.05 at 07:47:58 UTC, then 0.89 at 07:48:08 UTC); both locks were then taken at once, and the calibration, the line once and the calibration again ran in one command, the load average sampled every 5 s beside it. No other agent's heavy work ran. The most sampled 1-minute load average of the search-load command was 1.51; it passed no load of 6 and did not fail, so it was not run again. |
| The line | `node --check ota/backend/test/load/booking-load.mjs && node --test tools/perf/*.test.mjs && node ota/backend/test/load/search-load.mjs --visitors 10 --searches 1000 --offers 150 --pkfare-delay-ms 300 && pnpm --filter @velexis/ota-backend lint`, with `--json <file>` after `--pkfare-delay-ms 300`, from 07:48:11 to 07:51:52 UTC: exit 0. In turn: `node --check` exit 0; `tools/perf` 66 of 66; the search-load command from 07:48:12 to 07:50:29 UTC, its measured phase 125.6 s, exit 0; the backend's lint exit 0. The search-load command ran both sources with every PKFare answer held 300 ms, in test mode and USD, from Madrid with the pick, D = 8200 ms, and took 300 ms off each search. |

VR's calibrations (columns as in the calibration table above):

| Machine | Calibration | Time (UTC) | Load avg 1 min | MHz (4 CPUs) | Three medians (ms) | **Least of the three** (ms) | Integer parts (ms) | **Least integer part** (ms) | JSON and sort parts (ms) | Check | Steal over the run |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2.10 GHz | VR, before | 2026-12-23 07:48:08 | 0.89 | 2100 | 125.8 / 92.9 / 87.3 | **87.3** | 13.2 / 13.4 / 13.1 | **13.1** | 112.5 / 79.2 / 73.7 | 503474076 | 0.28 % (261 of 92247 ticks) |
| 2.10 GHz | VR, after | 2026-12-23 07:51:52 | 1.39 | 2100 | 118.9 / 130.7 / 136.0 | **118.9** | 13.5 / 13.7 / 13.6 | **13.5** | 105.2 / 116.8 / 122.5 | 503474076 |  |

Both least integer parts, 13.1 and 13.5 ms, are above 11.7 ms: by §14's reading this is not the rounds' machine. The calibration after VR was slower than the one before it (the least of the three 118.9 against 87.3 ms, with a 1-minute load average of 1.39 against 0.89); this section offers no cause.

VR (columns as in the run tables above):

| Run | Started (UTC) | Load avg 1 min: start / middle / end; most sampled | Journeys completed / refused / failed | search p50 −delays | **search p95 −delays** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | price p95 −delay | CPU per journey (ms) | GC share of the phase | `429` share of the search attempts | Steal | Exit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| VR-1 | 07:48:13 | 0.9 / 1.07 / 1.28; 1.51 | 965 / 35 / 0 | 134.3 | **266.6** | 240.3 | 569.3 | 132.45 | 20 of 51 | 150.1 | 85.2 | 2.18 % | 0.0 % | 0.25 % | 0 |

| Run | Mode, currency | PKFare held / deadline D / off each search (ms) | search p95 without the sources' calls | Amadeus rows: outcomes; share of the merged list; duration p50 / slowest | PKFare rows: outcomes; share; duration p50 / slowest | price p95 −delays, Amadeus (priced) | price p95 −delays, PKFare (priced) | Picks: from the searched origin / the page's first | PKFare calls at its proxy (closed by the API before the held answer) |
|---|---|---|---|---|---|---|---|---|---|
| VR-1 | test, USD | 300 / 8200 / 300 | 207.7 | 1000 rows: failed 350, ok 650; 92 %; 328 / 522 | 1000 rows: ok 1000; 8 %; 315 / 492 | 150.1 (615) | 153.8 (350) | 650 / 350 | Shopping 1000 (0), PrecisePricing 350 (0), Penalty 350 (0) |

All 1000 of VR's searches answered 201; 20 started in the first 2 s of the measured phase, the first ten within 4.5 ms of each other, and all 20 were at or above the p95, the 51st slowest. 14 searches took more than 500 ms without the suppliers' delays (the slowest 615.8 ms), all of them started in the first 1.48 s of the phase. In 350 searches Amadeus's row failed and the search answered PKFare's offers alone; those journeys priced the page's first offer, a PKFare offer (PrecisePricing and Penalty 350 times each at the proxy), and the other 650 priced Amadeus's offer from the searched origin. Of the 1283 price attempts 318 were refused `429` (the search's `429` share was 0.0 %), and 35 journeys were refused at the price after their retries. The visitors timed the search at 434.3 ms at the median, 566.6 ms at the p95 and 915.8 ms at the most, the 300 ms hold included. VR ran on another machine than the rounds' runs and is not compared with them (the lead's ruling 28).

**VR's result.** VR's `flights.search` p95 without the suppliers' delays was 266.6 ms, within 500 ms (233.4 ms below it), and its Verify line exited 0, so VR passed.

### The result

OBE-167's proof is met only if both Verify runs, VB and VR, are within 500 ms at 1000 searches with their lines exiting 0 (the go note's ruling (k)), and no run of M, P or H that counts is above 500 ms (step 5 and the go note's ruling (j)). Both Verify runs were within it, VB at 236.9 ms and VR at 266.6 ms, each line with exit 0, both on the 2.10 GHz machine after the restart; and no run of M, P or H that counts was above it (the highest, H-2, 490.6 ms, on the 2.30 GHz machine). So OBE-167's proof is met, at 1000 searches, every search counted, the start included, the count the owner chose. The plan's Status of OBE-167 is the lead's records step after the merge, not this section's.

## 16. Read-only looks of wave 93: LOOK-Y6 and LOOK-Z7 (2026-12-24)

Two read-only looks of wave 93 (the pack "Read-only looks" of the owner's go for wave 93, "Go: fixes, then what frees (Recommended)") measured the search at 200 searches with no rules (LOOK-Y6) and compared the OTA backend's whole `test:int` runs of waves 89 to 92 (LOOK-Z7). Neither committed anything or changed code, a test, the load script or the budget. This section records their figures as the looks' reports give them. The owner judges the 500 ms budget at 1000 searches (§14 and §15), so a figure at 200 searches is a measurement here, not a verdict. §14 and §15 are not edited.

### The machine

| Item | Value |
|---|---|
| Machine | 4 vCPUs (`nproc` 4), "Intel(R) Xeon(R) Processor @ 2.10GHz", 2100 MHz on each CPU, 16087 MiB RAM, no swap, kernel `6.18.44-fc-v5705`, up since 10:01:23 UTC on 2026-12-24, with no restart during either look. PostgreSQL 16.16 and Redis 7.4.12 in containers. |
| A stray process | From 10:21:35 to about 16:24 UTC on 2026-12-24 one orphaned `python3` process, left by a prep agent's text comparison whose stop command missed it, held one of the four CPUs at about 100 %. It ran beside every timed figure taken in that window (the wave's fix tasks' test runs, LOOK-Z8's runs and LOOK-Z7's one calibration) and kept the 1-minute load at or above 1.00, so LOOK-Y6's first attempt (15:12 to 16:18 UTC) timed out in its 60-minute wait for a load below 1.0 and took no figure. The lead stopped the process at about 16:24 UTC, by its pid. LOOK-Y6's second attempt ran from 16:28 UTC, with no process above 5 % CPU but its own. No tool or test of the repository was involved. |
| LOOK-Y6's calibrations | §14's command, under both locks. Before the series (16:29:31 UTC, load 0.27): medians 79.9 / 80.1 / 81.6 ms, **least of the three 79.9 ms**; integer parts 12.4 / 12.4 / 12.4 ms, **least integer part 12.4 ms**. After it (16:38:53 UTC, load 0.86): 79.9 / 79.9 / 79.7 ms, **79.7 ms**; 12.4 / 12.4 / 12.6 ms, **12.4 ms**. Check `503474076` in all six processes; steal 0.05 % over the series. |
| LOOK-Z7's calibration | At 14:58:55 UTC, outside the look's load condition (load 1.01, the stray process busy): **least of the three 81.0 ms**, **least integer part 12.5 ms**. |

### LOOK-Y6: the set-ups

On `68690f547250`, the dev tip after the wave's four merges, under the lock of the root test suites and the end-to-end lock (16:29:31 to 16:38:56 UTC), after a wait without the locks that ended at its first poll (load 0.27): `node ota/backend/test/load/search-load.mjs --visitors <v> --searches <n> --offers 150 --rules 0 --json <file>` from the worktree's root, the other options at their defaults (2 tenants, the stub's 300 ms, no think time, 2 retries, a warm-up of `max(visitors, tenants)` journeys, `APP_ENV` production, the 500 ms budget). Y200: 10 visitors, 200 searches, three runs. V1: 1 visitor, 50 searches, three runs (tenant alpha only). V5: 5 visitors, 100 searches, three runs. Y1000: 10 visitors, 1000 searches, one run. Order: calibration, Y200-1, V1-1, V5-1, Y200-2, V1-2, V5-2, Y200-3, V1-3, V5-3, Y1000-1, calibration. Every run printed `68690f547250` without `+changes` and exited 0; the 1-minute load sampled every 5 s was at most 1.61.

### LOOK-Y6: the runs

Columns as in §14's run tables; "−delay" is without the stub's 300 ms.

| Run | Started (UTC) | Journeys completed / refused / failed | search p50 −delay | **search p95 −delay** | p95 from 2 s | First ten (median) | After 5 s (median) | At or above the p95, started in the first 2 s | CPU per journey (ms) | `429` share of the search attempts |
|---|---|---|---|---|---|---|---|---|---|---|
| Y200-1 | 16:29:34 | 184 / 16 / 0 | 105 | **363.4** | 153.1 | 364.5 | 98.5 | 10 of 10 | 97.6 | 40.8 % |
| Y200-2 | 16:31:35 | 180 / 20 / 0 | 111 | **386.5** | 174.8 | 398.1 | 105.5 | 11 of 11 | 93.7 | 39.5 % |
| Y200-3 | 16:33:35 | 188 / 12 / 0 | 106.4 | **366.3** | 167.9 | 367.3 | 102.3 | 10 of 10 | 92.4 | 40.1 % |
| Y1000-1 | 16:35:37 | 919 / 81 / 0 | 97.3 | **161.3** | 152.9 | 374.8 | 96.9 | 20 of 49 | 88.4 | 40.4 % |
| V1-1 | 16:30:19 | 50 / 0 / 0 | 87.1 | **112.3** | 103.5 | 100.3 | 86.2 | 2 of 3 | 111.2 | 0.0 % |
| V1-2 | 16:32:20 | 50 / 0 / 0 | 87.8 | **108.8** | 96.6 | 96.7 | 86.9 | 2 of 3 | 109.2 | 0.0 % |
| V1-3 | 16:34:22 | 50 / 0 / 0 | 88.8 | **112.7** | 95.4 | 93.9 | 86.8 | 3 of 3 | 111.5 | 0.0 % |
| V5-1 | 16:31:06 | 100 / 0 / 0 | 159.6 | **262.7** | 207.9 | 254.2 | 140.6 | 5 of 6 | 95.8 | 4.8 % |
| V5-2 | 16:33:06 | 100 / 0 / 0 | 135.9 | **246.9** | 228.5 | 256.1 | 131.0 | 5 of 6 | 94.7 | 7.4 % |
| V5-3 | 16:35:08 | 100 / 0 / 0 | 138.4 | **239.1** | 219.1 | 242.9 | 118.8 | 5 of 6 | 92.6 | 5.7 % |

### LOOK-Y6: what the runs show

1. **The figure at 200 searches.** Y200's three p95s without the stub delay were 363.4, 386.5 and 366.3 ms (median 366.3); none was above 500 ms, the least margin 113.5 ms. Y1000's p95 was 161.3 ms. This is a measurement on one machine; it judges nothing about the budget, which the owner judges at 1000 searches.
2. **Where the p95 comes from.** At 200 searches the p95 is the 10th slowest of the 188 to 191 searches answered, and all 10, 11 and 10 searches at or above it started in the first 2 s, where 20 answered searches started in every 10-visitor run. At 1000 searches the p95 is the 49th slowest of 960, 20 of those 49 started there, and later searches set it (the p95 from 2 s 152.9 ms).
3. **The first searches queue.** The first wave's median grows with the visitors that start it: 112.3 to 117.8 ms at 1 visitor, 273.5 to 285.6 ms at 5 and 364.5 to 398.1 ms at 10 (374.8 ms in Y1000), and the searches of one wave take about as long as each other. So the slow first searches are a queue of the searches that start together.
4. **Ruled out as the cause of the slow first wave:** the JIT (a lone visitor's first search only 26.1 to 31.0 ms above its median from 5 s), the pools (V1's pool wait at most 0.4 ms), cold tenant caches (both tenants' first searches in the first wave and alike) and the Amadeus buckets (no `429` search attempt in the first 2 s).
5. **What the runs do not show.** No profile of the API was taken, so the runs do not show which shared part the first searches queue on (the API's event loop and CPU, or the database), what the 26 to 31 ms start effect of a lone visitor's first search is, or the time spent in garbage collection by time (the JSON gives it for the whole phase and per minute only). A profile needs a change of `search-load.mjs` and a Files decision. An independent check re-derived every figure from the saved runs: "the measurements stand". 2026-12-25: these points stay open for OBE-201 by the owner's "(a) Leave to OBE-201 (Recommended)" (header "First search" of the lead's wave-94 questions); nothing is built now (OBE-201's note of 2026-12-25).
6. **Context only.** §14's runs and the 13 runs that count in §15 ran on the 2.30 GHz machine (least integer parts 10.5 to 10.8 ms), not this one. §15's Verify runs VB and VR ran on the 2.10 GHz machine (least integer parts 12.8 to 13.5 ms, within 10 % of this look's 12.4 ms) but in another set-up (two sources, PKFare held 300 ms, `APP_ENV` test, 1000 searches). No p95 here is compared with theirs as faster or slower.

### LOOK-Z7: the growth of the OTA backend's `test:int`

From the saved logs of 36 whole runs (wave 92's 18, its final CI among them, the final CIs of waves 89 to 91, and 15 earlier runs of waves 90 and 91 as context) and the four final CIs' per-file figures. The CPU ratio is §14's least integer part between the runs' own boots; fixed waits (25 tests in 13 files, 7 fixed-wait files, and the PKFare deadline case) are kept out of it.

| Comparison | Growth | New and changed files | CPU ratio | Left |
|---|---|---|---|---|
| A. 2.30 GHz before 19:00 UTC → from 19:00 (2026-12-22; the same model string, boot and code) | 921.03 → 1144.14 s (means), +223.12 s (+24.2 %) | 0 s | 0 s | +223.12 s |
| B. 2.30 GHz before 19:00 → 2.10 GHz (2026-12-23) | 921.03 → 1185.93 s (means), +264.91 s (+28.8 %) | −21.79 s (OBE-167's shorter PKFare deadline) | +206.20 s | +80.49 s |
| C. Final CI, wave 91 (2.30 GHz) → wave 92 (2.10 GHz) | 911.63 → 1182.82 s, +271.19 s (+29.7 %) | +26.37 s (the five files added in wave 92, 48.16 s; the deadline, −21.79 s); other fixed waits +0.79 s | +203.95 s | +40.09 s |

What it shows and does not show:

1. **A.** The step at 19:00 is not the new files, the CPU model string or a restart, and every part of the run grew together (transform ×1.37, import ×1.30, tests ×1.23); what made it slower is not shown.
2. **B and C.** The CPU ratio explains about 206 s of B's 265 s and about 204 s of C's 271 s, and the files about 26 s of C; about 80 s (B) and 40 s (C) are left, and why import and transform grew more than any calibration ratio is not shown.
3. **The fixed waits and the restarts.** The fixed waits cannot make a run 20 % slower. The machine restarted three times on 2026-12-22 (about 06:25, 14:12 and 17:19 UTC); the restarts do not line up with the step at 19:00. The look's step 6, a timed five-file run, was not run: no run now can measure the step of 2026-12-22, and the machine was not quiet.
4. **The lead's check, as the lead's.** In the lead's session transcripts, the only commands moved to the background by the 120 s time-out between 17:30 and 22:30 UTC on 2026-12-22 were a text comparison at 17:38, stopped the same minute (its output ends "Terminated"), and three sleep-and-poll commands that ended; so no stray process like that of 2026-12-24 is shown in that window. Commands started in the background on purpose were not checked.
5. **Open.** What made the whole run about 20 to 24 % slower from 19:00 UTC on 2026-12-22 on the same model string, boot and code; why the machine restarts and came back on another CPU model string; whether the calibration's slow allocation-heavy part at 22:28 to 22:31 UTC held during 19:00 to 21:22; why import and transform grew more than any calibration ratio; the 40 s (C) and 80 s (B) left. 2026-12-25: they stay open by the owner's "(a) Leave it (Recommended)" (header "Slow machine" of the lead's wave-94 questions); no look runs.

The looks' own choices (LOOK-Y6's `--rules 0`, its set-ups V1, V5 and one Y1000, its reading of "the same machine", and its readings of the JIT and the tenant caches as ruled out with the start effect not shown; LOOK-Z7's reference runs, its fixed-wait rule, its calibration taken outside its condition and marked so, and step 6 not run) and the lead's stop of the stray process and LOOK-Y6's second attempt are Proposed (lead), made after the owner's go for wave 93 and named in the wave's report, where the owner may change it.
