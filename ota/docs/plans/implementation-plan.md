# OTA implementation plan

This plan explains how the OTA group (OTA backend, hosted storefront, OTA admin and JS SDK) delivers its MVP scope across the shared milestones M0–M8 (since 2026-11-25: M7 before the launch, and M8, a release after it). For each milestone it gives the goal, the epics in scope, the demo at the end, the exit criteria, what is needed from and given to the platform group, and the risks with their mitigations. It ends with a traceability table from every scope item to its epic and tasks, an operation-coverage table showing that every MVP operation has a backend task, an SDK task and (where people use it) a storefront or OTA admin task, and the alignments made while planning. The tasks themselves, small enough for an AI coding agent, are in [`agent-tasks.md`](agent-tasks.md); the week-by-week order for one developer is in [`solo-developer-plan.md`](solo-developer-plan.md). Everything here follows [`decisions.md`](../../../docs/mvp/decisions.md), the [cross-cutting ADRs](../../../docs/mvp/adr/README.md) and the [OTA ADRs](../adr/README.md).

Related: [`../scope.md`](../scope.md) (features OF-01 … OF-12, the 96 operations), [`../architecture.md`](../architecture.md), [`../architecture-booking.md`](../architecture-booking.md), [`../api-changes.md`](../api-changes.md) and [part 2](../api-changes-console-and-internal.md), [`../data-model.md`](../data-model.md), [flows](../README.md#flows), [`../../../docs/mvp/README.md`](../../../docs/mvp/README.md#1-shared-milestones) (milestone definitions), [`../../../docs/mvp/plans/foundation-tasks.md`](../../../docs/mvp/plans/foundation-tasks.md) (`X-` tasks), [`../../../platform/docs/plans/implementation-plan.md`](../../../platform/docs/plans/implementation-plan.md) (the platform group's plan); since 2026-11-25 also the [multi-supplier plan](../../../docs/mvp/plans/multi-supplier-plan.md) (the design of M7 and M8) and [ADR-0030](../../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) (the owner's supplier decisions).

## 1. How the plan is built

| Item | Value |
|---|---|
| Agent tasks | 304: 220 backend (`OBE-`), 33 storefront (`OFE-`), 29 OTA admin (`OAD-`), 22 SDK (`SDK-`), of which 114 in M7 and 11 in M8 since 2026-12-20, when the records of the owner's answer on OBE-194's second stop added OBE-220 to M7 (303 and 113 in M7 from 2026-12-12, when the wave-84 records added SDK-022, to it; 302 and 112 in M7 from 2026-12-10, when the wave-83 records added OBE-219, to SDK-022; 301 and 111 in M7 from 2026-12-09, when the wave-82 records added OBE-218, to OBE-219; 300 and 110 in M7 from 2026-12-08, when the wave-81 records added OBE-217, to OBE-218; 299 and 109 in M7 from 2026-11-25 to OBE-217; §4 M7 and M8); 179 until 2026-11-25, and 151 until the M6 follow-ups (§4 M6, notes of 2026-11-06, 2026-11-10, 2026-11-11, 2026-11-13, 2026-11-15, 2026-11-16, 2026-11-18 and 2026-11-19) |
| Estimate | 1,374 agent-hours by the plan-lint sizes (S 2 h, M 4 h, L 8 h, review included); 343.5 developer-days without agents (S ½ day, M 1 day, L 2 days); of them M7 530 agent-hours and 132.5 days, and M8 60 and 15 (since 2026-12-20, with OBE-220; 1,372 and 343, M7 528 and 132, from 2026-12-12, with SDK-022, to it; 1,370 and 342.5, M7 526 and 131.5, from 2026-12-10, with OBE-219, to SDK-022; 1,366 and 341.5, M7 522 and 130.5, from 2026-12-09, with OBE-218, to it; 1,362 and 340.5, M7 518 and 129.5, from 2026-12-08, with OBE-217, to OBE-218; 1,358 and 339.5, M7 514 and 128.5, from 2026-11-25 to OBE-217); 784 and 196 until 2026-11-25, and 684 and 171 until the M6 follow-ups |
| Foundation dependencies | `X-001` … `X-030` ([`foundation-tasks.md`](../../../docs/mvp/plans/foundation-tasks.md)); the OTA plan never re-does them and adds the 11 Amadeus stub operations X-026 leaves to it. Since 2026-11-25 M7 and M8 also depend on M7's foundation tasks, named in **Depends on**: among them X-054 (`x-milestone` takes `M7` and `M8`), X-055 (a test OTA with its own Amadeus connection), X-057, X-058 and X-064 (PKFare's recorded fixtures and fake) and X-075 (test and seed connections with their supply source) |
| Platform dependencies | PBE-002, PBE-004, PBE-034, PFE-014, PFE-017, PBE-053, PBE-055, PBE-057, PBE-061 (named in **Depends on**); the platform gates PBE-035, PBE-036, PAD-011 and PFE-019 on OTA features. Since 2026-11-25 M7 needs PBE-078, PBE-079, PBE-080, PBE-082, PBE-088, PBE-089, PBE-101, PFE-032, PAD-018 and PAD-019, and M8 PBE-089, PBE-092, PBE-102 and PBE-103 (§4 M7 and M8) |
| Validation | `node tools/plan-lint/plan-lint.mjs docs/mvp/plans/foundation-tasks.md platform/docs/plans/agent-tasks.md ota/docs/plans/agent-tasks.md` (0 errors) |
| Reference material reused | Tenant baseline [`tenant.sql`](../../../docs/velexis-sdk/db/tenant.sql) as `0001` (X-012) and the exact `0002` SQL of [`../data-model-migration-0002.md`](../data-model-migration-0002.md); the [OpenAPI contract](../../../docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml) (96 operations with `x-sdk-method`, `x-amadeus`, `x-tenant-tables`, `x-scope`); the [SDK contract](../../../docs/velexis-sdk/sdk/src/) and guides B1–B4; the [Next.js example](../../../docs/velexis-sdk/examples/next-storefront/) as reference flows; the [Amadeus specifications](../../../docs/amadeus-api/) for the client, its generated types and the stub |

Rules that shape the order of the tasks:

- **Contract first, per milestone.** Each milestone that changes the OTA contract starts with a spec task: OBE-009 (M2: edge and cookie mode, `x-milestone`), OBE-029 (M3: airline card, payment account modes), OBE-058, OBE-090 and OBE-091 (M4: console permissions and settings; console payments, health and the M5 webhooks; with the public endpoints), OBE-076 (M5: billing notice). Operations without a handler are listed in `pending-operations.ts` and answer `501`; the list holds only `deferred` operations and the two M5 webhooks after M4, and only `deferred` ones after M5 ([ADR-0006](../../../docs/mvp/adr/0006-contract-first-openapi.md)).
- **One tenant migration for all deltas.** `0002_add_mvp_tenant_deltas.sql` lands once, in M2 before the first shopping endpoint (OBE-008), copied verbatim from the data-model document with a test that keeps the two identical ([`../data-model.md`](../data-model.md) §1).
- **Backend, then SDK, then pages.** Every storefront or OTA admin task depends on the backend task of its operations and on the SDK namespace that exposes them. The SDK is the only way to the API for both UIs ([`decisions.md`](../../../docs/mvp/decisions.md) §1).
- **Proof tasks close each milestone.** OBE-026 (M2), OBE-057 (M3), OBE-075 (M4) and OBE-083 (M5) prove the OTA features of [`../scope.md`](../scope.md) §4 with integration tests; OFE-008, OFE-017 … OFE-019, OFE-022, OAD-016, OAD-017 prove them in a browser.
- **Cross-group work is a dependency or a gate, never a fake.** OTA tasks name the platform tasks they need. Tests may stand in for the platform only with real rows written by the test as migrator, never with a fake platform service.
- **M7 in phases, M8 after the launch** (since 2026-11-25). M7's tasks run in the order of the lead's phases A to L ([multi-supplier plan](../../../docs/mvp/plans/multi-supplier-plan.md) §0.2): the SDK 1.0.0 notes first (SDK-020), then the Amadeus tools hidden (OBE-106, OAD-024), the PKFare facts, the engine with the Amadeus adapter, the platform's supplier registry and the hidden supplier, before PKFare's search and booking, the rules, reconciliation and the proof. They may start while every open task of M0–M6 waits on a human step, a nightly run or the launch ([ADR-0025](../../../docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 3, note of 2026-11-25; [`AGENTS.md`](../../../AGENTS.md) §3). A task that adds an operation with `x-milestone: M7` or `M8` depends on X-054. Each block names in **Read first** the record items it builds and which of them are still Proposed; the lead proposes that the owner's go for a wave accepts the Proposed items its tasks name ([ADR-0030](../../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 26). No M8 task starts before the launch.

## 2. Epics

| Epic | Name | What it delivers | Tasks |
|---|---|---|---|
| OE1 | Scaffolds and contracts | The four OTA packages, the OpenAPI extensions per milestone, generated types and error codes, route parity with the `501` list | OBE-001, OFE-001, OAD-001, SDK-001, OBE-009, OBE-010, OBE-029, OBE-058, OBE-090, OBE-091, OBE-076 |
| OE2 | Tenant lifecycle | Provisioning worker, tenant migrations and the deploy report, seeds, `dev:seed`, migration `0002`, suspend and resume | OBE-002 … OBE-008, OBE-074 |
| OE3 | Tenancy and request pipeline | Caller and tenant resolution, platform caches and invalidation, scope and CSRF guards, rate limits, idempotency, isolation proof | OBE-011 … OBE-014, OBE-026 |
| OE4 | Amadeus integration | Connection resolver, tokens, buckets, timeouts, error mapping, `supplier_requests`, the 11 stub operations, fixtures, own credentials | OBE-017 … OBE-019, OBE-027, OBE-041, OBE-079 |
| OE5 | Shopping and pricing | Reference data, `storefront.get`, markup and fee engine, search, offers, upsell, pricing, purge, schedulers, load test | OBE-015, OBE-016, OBE-020 … OBE-025, OBE-028 |
| OE6 | Customer identity | Tokens, cookie sessions, sign-up, verification, sign-in, lockout, refresh, password reset, account, cookie-mode proof, erasure | OBE-031 … OBE-035, OBE-057, OBE-087 |
| OE7 | Checkout and payments | Checkout aggregate, extras, Stripe gateway and webhooks, voids, captures, refunds, airline card, account modes, Connect webhooks | OBE-036 … OBE-040, OBE-050 … OBE-052, OBE-077, OBE-078 |
| OE8 | Booking orchestration and after-sales | Create order, reconciliation, ticketing, sync, my bookings, guest access, change contacts, cancellation, expiry and retention | OBE-042 … OBE-049, OBE-056 |
| OE9 | Notifications and documents | Outbox, templates, mailer, PDFs, signed downloads, e-mail links to the primary host | OBE-030, OBE-053 … OBE-055, OBE-080 |
| OE10 | Console API | Staff SSO and sessions, service key and environments, permissions, `staff_actions`, bookings, PNR import, queues, customers, supplier log, raw reads, payments, billing notice | OBE-059 … OBE-068, OBE-075, OBE-082 |
| OE11 | Settings and content | Markup and fee rules, storefront settings, assets, content pages, templates | OBE-069 … OBE-073 |
| OE12 | JS SDK | Route table, core, session modes, all namespaces, contract and parity tests, bundles, smoke tests, npm release; one refresh for the clients derived from one cookie-mode client (SDK-016, lead decision (17d) of 2026-11-11); one refresh per refresh token in token and server mode, and the shared cookie-mode refresh with the root client's settings (SDK-017, lead decision (20f) of 2026-11-13); the family's newest tokens of the session in what `onSessionRefreshed` (and, after an automatic staff refresh, `onStaffSessionRefreshed`) gets whenever the result's refresh token has been rotated by the time the hook is called, and an empty refresh token counted as none (SDK-018, lead decisions (24l) and (24m) of 2026-11-15, and (25k) and (26j) of 2026-11-16, FIX-W56-SDK and FIX-W57-SDK); the Node.js versions the SDK supports, declared in `engines` and tested on the oldest (SDK-019, lead decision (25n) of 2026-11-16) | SDK-002 … SDK-019 |
| OE13 | Hosted storefront | Shared modules, theming, search-to-price pages, checkout and payment pages, accounts, bookings, lookup, content pages, live mode | OFE-002 … OFE-016, OFE-020, OFE-021, OFE-023 |
| OE14 | OTA admin | Server-side SDK client and sessions, SSO, shell, dashboard, bookings, PNR, queues, shopping, payments, customers, settings, live and billing banner; the booking page's last action message after a re-render (OAD-023, lead decision (20l) of 2026-11-13, after the launch) | OAD-002 … OAD-015, OAD-018, OAD-023 |
| OE15 | Self-service and live | Account modes, Connect webhooks, own Amadeus, custom domains, live environment, cross-backend proof | OBE-076 … OBE-083, OAD-018, OFE-021, OFE-022 |
| OE16 | Quality, security and launch | Journeys, security review and its follow-ups, PCI evidence and the airline-card live gate, performance and its follow-up, runbooks, accessibility and its follow-ups, guide, stable nightly suites | OFE-008, OFE-017 … OFE-019, OFE-022, OFE-024 … OFE-026, OAD-016, OAD-017, OAD-019, OBE-084 … OBE-086, OBE-088, OBE-089, SDK-015; the M6 follow-ups (2026-11-06, FIX-W46-SHARED): OBE-092 … OBE-096, OAD-020, OFE-027, OFE-028; OFE-029 (2026-11-10, OFE-027); OFE-030 (2026-11-10, lead decision (13a)); since 2026-11-11 (FIX-W48-SHARED): OBE-097 (CORS, lead decision (15h)), OBE-098 and OAD-021 (a storefront's offers per search, (15j)), OBE-099 and OAD-022 (closing a Reconciliation review, (15l)), OBE-100 (`secrets:rewrap`, (15m)); OBE-101 (the completed jobs Redis keeps, 2026-11-11, OBE-088); from the lead's second set of decisions of 2026-11-11 (FIX-W49-SHARED): OBE-102 (the Amadeus buckets kept for shopping during the sync, (17g)) and OFE-031 (a signed-in customer's phone page, the search form's fallback, the OTA's full name in the footer, (17l)); OFE-032 (the compact signed-in account menu up to the large breakpoint, lead decision (20h) of 2026-11-13, FIX-W51-SHARED); OBE-103 (the OTA API and worker measured on Node.js 24, lead decision (25n) of 2026-11-16, FIX-W56-PLAN); OBE-104 (the OTA API and worker for three hours on Node.js 24, whether their memory settles, lead decision (29c) of 2026-11-18); OBE-105 (the offer purge deletes what no checkout or booking needs of the searches they hold, after the launch, lead decision (30d) of 2026-11-19) |
| OE17 | M7 A. Notes, packs and tooling | The SDK 1.0.0 documentation notes: open enumerations, `amadeus` members that may be missing, Amadeus console operations that may be refused (ADR-0030 item 24) | SDK-020 |
| OE18 | M7 B. Amadeus tools hidden | The 15 Amadeus tool operations answer `403 FEATURE_DISABLED` without an own active Amadeus connection, `ConsoleTenant.supplierTools`, and the OTA admin without the tool screens | OBE-106, OAD-024 |
| OE19 | M7 C. PKFare facts, sandbox and fixtures | The PKFare facts file, the question list and the index of the saved reference; PKFare's sandbox times and limits; the exit of phase P1 in the facts file (since 2026-12-15, the foundation's X-059; phase C done in wave 86) | OBE-107, OBE-108 |
| OE20 | M7 D. Engine and interface, Amadeus search and pricing | The golden baseline, the supplier adapter interface and its neutral types, the Amadeus client as an adapter, the supply registry, the source columns of offers, the engine core with the three hooks, search with a deadline per source, the merge and its de-duplication, stored offers, pricing and upsell through the engine, conformance part 1, the golden comparison | OBE-109 … OBE-123 |
| OE21 | M7 E. Amadeus adapter for booking | The source columns of bookings, the booking jobs by supplier, the order created, completed, ticketed, read, found, cancelled and changed through the engine, extras and the card-fee quote as capabilities, the tools class with the own-account guard, notifications, conformance part 2, Check payable, the confirmation held back until ticketing is accepted, the ticketing policy by capability, the fence of the Amadeus jobs, the golden comparison | OBE-124 … OBE-145 |
| OE22 | M7 F. Platform: registry, switches, Velexis accounts, wallet, Suppliers page | The OTA's side: the supply registry read from the platform, the source that sells and the one that serves, `supply_id` written on offers, priced offers and bookings, with old rows filled | OBE-146, OBE-147 |
| OE23 | M7 G. The supplier hidden | `supplyId` and `supplyLabel`, the tools guard keyed to supply sources, no `amadeus` member, verbatim supplier detail or supplier code for a Velexis source, the offer source as a content type, airline record locators, payment methods by source, true allowed actions, neutral texts on the storefront and in the OTA admin, the leak walks, the SDK's notes for 1.1.0, staff sent to Velexis support; neutral offer ids and card-fee labels (since 2026-12-08 and 2026-12-10); counsel's wording for integrators in the SDK guide (since 2026-12-13) | OBE-148 … OBE-158, OBE-217, OBE-219, OFE-033, OAD-025, OAD-026, SDK-021, SDK-022 |
| OE24 | M7 H. PKFare search and pricing | The PKFare client, search, stored offers, pricing with a single-use price reference, traveller requirements, fare rules, the expected debit and the cost price, conformance part 1, the merged search's load test and deadline (2026-12-16: OBE-160, PKFare's search through the engine, done in wave 87; 2026-12-18: OBE-161, OBE-162 and OBE-163, the reader of stored offers, pricing with a single-use price reference and the traveller requirements, done in wave 88; 2026-12-18: OBE-165, the expected debit and the cost price stored on a PKFare priced offer, never returned, done in wave 89; 2026-12-22 and 2026-12-23: OBE-164, OBE-166 and OBE-167, fare rules through Penalty, conformance part 1 with the merged search proven, and the merged search's load test with PKFare's search deadline at 8200 ms, provisional, done in wave 92, so the phase is done) | OBE-159 … OBE-167 |
| OE25 | M7 I. PKFare booking, extras and low-cost | Supplier orders, the order, Check payable, the capture deadline, one ticketing request, the follow-up job, tickets, the watchdog, open cases in the console and the OTA admin, the completion stops (sales stop, open-case cap, daily limit), ticketing problems, the console guards, bags and seats, low-cost bookings (2026-12-17: in a later release, by the owner's answer to ADR-0030 question 6), the notification endpoint, the failure matrix, conformance part 2, the neutral extras, ticketless bookings, `SupplierIssue.provider`, and since 2026-12-22 the checkout's refusal of the travellers that PreciseBooking would refuse (OBE-221, added by the wave-92 prep) (2026-12-22: OBE-221, OBE-169, the PKFare order, and OBE-188, `SupplierIssue.provider` opened, done in wave 92) | OBE-168 … OBE-188, OBE-221, OAD-027 |
| OE26 | M7 J. Rules at the hooks and the platform screen | The rule model and its matcher, supplier selection at pre-action, carrier rules at post-action, Velexis's price rules per supply source, shares, deadlines and preferences set by stored rules, the proof of the rules, and since 2026-12-20 the timed proof of the cost of rules on search (2026-12-19: OBE-192, Velexis's price rules per supply source with the adjustment stored as its own amount, done in wave 90; 2026-12-20: OBE-194, the proof of the rules' ownership and of the three hook tests with stored rules, done in wave 90; OBE-220, the timed proof of the cost of rules within the 500 ms budget, added by the owner's answer "Merge tests, time later", todo; 2026-12-21: OBE-220 done in wave 91, within the 500 ms budget at 1000 searches, the count the owner chose) | OBE-189 … OBE-194, OBE-220 |
| OE27 | M7 K. Reconciliation | The supply fact outbox, the support caller and the handoff redeem, the support reads and actions, cases for cancel requests, schedule changes and lost order answers, the console side of a case, cases in the OTA admin | OBE-195 … OBE-200, OAD-028 |
| OE28 | M7 L. Proof and launch readiness | The final load and soak test with two sources, the PCI pack for supplier sources, the security review of the supply modules, the export for PKFare's certification, the supplier pilot plan and the supplier go-live runbook | OBE-201 … OBE-206 |
| OE29 | M8 Own supplier accounts (after the launch) | An OTA's own rules (table, console operations, OTA admin screen), PKFare's void and refund requests, cases driven by the adapter, the one clear case closed automatically, paid bags after ticketing, `supply_id` NOT NULL, an OTA's own Amadeus connection beside Velexis's | OBE-207 … OBE-216, OAD-029 |

Some tasks belong to two epics (for example OBE-079 in OE4 and OE15); the table lists them where they matter most. Since 2026-11-25 the epics OE17 to OE28 are M7's phases A to L, the lead's re-scope of the multi-supplier plan (its §0), and OE29 is M8.

## 3. Milestones at a glance

| Milestone | OTA goal | Tasks | Agent-hours | Solo days | What the platform group does in the same milestone |
|---|---|---|---|---|---|
| M0 Foundations | Four OTA packages scaffolded and in the release | 4 | 14 | 3.5 | Platform scaffolds; foundation work is shared (`X-` tasks) |
| M1 Platform core | Provisioning worker (OF-11) | 6 | 26 | 6.5 | Sign-up to active OTA, keys, team, admin basics; PBE-035 gated on OF-11 |
| M2 Search & price | Tenancy, Amadeus, shopping, SDK core, storefront search to price (OF-01, OF-02) | 34 | 158 | 39.5 | Cross-backend proof of keys and invalidation (PBE-036, PAD-011), gated on OF-01 |
| M3 Book & pay | Checkout, cookie accounts, Stripe, airline card (test), orders, tickets, e-mails, bookings, cancel (OF-03 … OF-08) | 43 | 222 | 55.5 | Statement descriptor (PBE-037, PBE-038, PFE-016) |
| M4 OTA admin | Console API, `console` SDK, OTA admin, settings, content pages (OF-09, OF-10) | 41 | 180 | 45 | Console token and Open console (PBE-039, PFE-017 … PFE-019), gated on OF-09 |
| M5 Monetisation & self-service | Gateways and resolver that follow the platform's data, custom domains, live (OF-12) | 11 | 38 | 9.5 | Billing, own Stripe, settlements, own Amadeus, domains, go-live |
| M6 Hardening & launch | Security review and its follow-ups, PCI evidence, airline-card live gate, erasure, performance, runbooks, SDK 1.0.0; CORS, offers per search and review closure in the console, `secrets:rewrap`, Redis's completed jobs; the SDK's shared refresh, the Amadeus buckets kept for shopping, a signed-in customer's phone page; one refresh per refresh token in the SDK, the compact account menu up to the large breakpoint; the booking page's last action message (OAD-023, after the launch); the family's newest tokens of the session in what the SDK's session hooks get whenever the result's refresh token has been rotated, and an empty refresh token counted as none (SDK-018); since 2026-11-16, after the switch to Node.js 24, the OTA backend measured on it (OBE-103) and the SDK's supported Node.js versions (SDK-019); since 2026-11-18 three hours of the OTA API and worker on Node.js 24 (OBE-104); since 2026-11-19 the offer purge's bound on what a checkout keeps of its search (OBE-105, after the launch) | 40 | 146 | 36.5 | Platform security review and its follow-ups, performance, suites, switch removal; foundation monitoring and restore drill |
| M7 Multi-supplier engine | Since 2026-11-25, before the launch: the supply engine with the Amadeus and PKFare adapters, the Amadeus tools hidden, the supplier hidden from an OTA on Velexis supply, PKFare bookings with extras and low-cost content (2026-12-17: low-cost content in a later release, by the owner's answer to ADR-0030 question 6), the rules at the three hooks, the OTA side of reconciliation, proof and launch readiness (phases A to L); the launch follows M7 | 110 | 518 | 129.5 | The supplier registry, supply ids, switches, Velexis's supplier accounts, the daily limit per OTA, the wallet watch and the Suppliers page (phase F); Velexis's rules and their screen (J); the reconciliation role, ledger, cases, export and statements (K); the platform's supply review (L); foundation: the plan and contract tooling, PKFare's recordings and fake, the proofs and the live step X-073 |
| M8 Own supplier accounts (after the launch) | Since 2026-11-25, a release after the launch: an OTA's own rules, PKFare's void and refund requests driving the cases, paid bags after ticketing, `supply_id` NOT NULL, an OTA's own Amadeus connection beside Velexis's | 11 | 60 | 15 | An OTA's own PKFare account and own Amadeus account beside Velexis supply, the OTA's supplier selection and the PKFare section of the Suppliers page, the supply source NOT NULL on connections, the cap of open cases per supply source (PBE-102 … PBE-104, PBE-106, PBE-107, PFE-034) |
| **Total** | | **300** | **1,362** | **340.5** | |

```mermaid
flowchart LR
  F["Foundation<br/>X-001…X-030"] --> M0["M0<br/>4 scaffolds"]
  M0 --> M1["M1<br/>provisioning worker<br/>6 tasks"]
  P4(["PBE-004 job schemas<br/>PBE-002 platform deltas"]) -.-> M1
  M1 -. OF-11 opens PBE-035 .-> PM1(["platform M1 exit"])
  M1 --> M2["M2 search & price<br/>34 tasks"]
  PM1 --> M2
  M2 -. OF-01 opens PBE-036 and PAD-011 .-> PM2(["platform M2"])
  M2 --> M3["M3 book & pay<br/>43 tasks"]
  M3 --> M4["M4 OTA admin<br/>41 tasks"]
  PF17(["PFE-017 Open console"]) -.-> M4
  M4 -. OF-09 opens PFE-019 .-> PM4(["platform M4"])
  M4 --> M5["M5 self-service<br/>11 tasks"]
  PM5(["PBE-053, PBE-055,<br/>PBE-057, PBE-061"]) -.-> M5
  M5 --> M6["M6 hardening<br/>40 tasks"]
  X48(["X-048 Node.js 24 switch"]) -.-> M6
  M6 --> M7["M7 multi-supplier engine<br/>109 tasks"]
  PM7(["platform M7: registry, switches,<br/>accounts, rules, reconciliation"]) -.-> M7
  M7 --> L(["launch"])
  L --> M8["M8 own supplier accounts<br/>11 tasks"]
```

The critical path printed by plan-lint runs through the foundation database tasks, PBE-002, the tenancy and Amadeus tasks (OBE-011 → OBE-018), shopping and checkout (OBE-021 → OBE-038), the orchestrator and after-sales (OBE-042 → OBE-049), console issue and cancel (OBE-063) and the OTA admin journeys (OAD-008 → OAD-019, OFE-026). *Since the second re-baseline of 2026-11-11* it ends with the storefront instead: after OBE-049, my bookings and the storefront journeys (OFE-015 → OFE-019) and the M6 storefront chain (OFE-024 → OFE-028 → OFE-030 → OFE-031), 166 h over 30 tasks, because OFE-031 is an L task; since the re-baseline of 2026-11-13 OFE-032 follows OFE-031 at its end, 168 h over 31 tasks ([roadmap](../../../docs/mvp/plans/roadmap.md) §3.1). *Since the re-baseline of 2026-11-25* the critical path over all tasks is the same 168 h over 31 tasks. The longest chain inside M7 is 152 h over 26 tasks, 17 of them OTA backend tasks: from the platform's supplier registry (PBE-078 → PBE-079 → X-061 → PBE-080 → X-075) through the OTA's source resolution (OBE-146), the supply ids on stored rows and in the answers (OBE-147 → OBE-148), the offer source as a content type (OBE-153), PKFare's stored offers, pricing and traveller requirements (OBE-161 → OBE-163), its booking and ticketing (OBE-169 → OBE-174), the supply facts and the support actions (OBE-195 → OBE-200), the platform's Reconciliation area and the proof of the cases (PAD-022 → X-068), the operations pack (X-072) and the pilot plan and go-live runbook (OBE-205 → OBE-206) to PKFare's live step (X-073). The remaining critical path, 166 h over 28 tasks, is the same chain up to OBE-206, followed by M8's OBE-209 → OBE-211 → OBE-212 ([roadmap](../../../docs/mvp/plans/roadmap.md) §3.1).

## 4. Milestones in detail

### M0 — Foundations

**Goal.** The OTA backend, storefront, OTA admin and SDK exist as workspace packages that build, answer health checks (backend, admin), respect their budgets (storefront) and type-check (SDK), and are packed into the release by the foundation pipeline.

**Scope.** OE1 (scaffolds only): OBE-001, OFE-001, OAD-001, SDK-001. The OpenAPI copy (X-006), generated types (X-008, X-009), database baselines including the tenant `0001` (X-012), the tenant runner (X-013), Caddy, systemd and deploy (X-020 … X-023) are foundation work.

**Demo.** `pnpm build` builds the four packages; the backend answers `/health/live` on 4000 and 4001 and `/health/ready` reports PostgreSQL and Redis; the OTA admin answers `/health/live` on 3002; `vite build` writes the storefront `dist/` with no inline script and within budget; the SDK type-checks with `checkJs`; `pack-release.sh` puts `ota-backend/`, the admin standalone output and `storefront/` in the release.

**Exit criteria.**
- OBE-001, OFE-001, OAD-001 and SDK-001 are merged with CI green.
- The backend `/health/ready` answers 503 when Redis is down; the API refuses the migrator DSN.
- No `process.env` outside `@velexis/config`, no `NEXT_PUBLIC_` variable, no SDK runtime dependency.

**Dependencies on the platform group.** None. Both groups depend on the same foundation tasks.

**Risks and mitigations.**

| Risk | Mitigation |
|---|---|
| Entry points or output folders differ from what the units and the release expect | OBE-001 builds `dist/main.js`, `dist/worker.js`, `dist/cli.js`; OFE-001 builds `dist/`; OAD-001 builds `.next/standalone/ota/admin/server.js` (`outputFileTracingRoot` = repository root, the path `pack-release.sh` checks), as [ADR-0023](../../../docs/mvp/adr/0023-release-artefact-and-deploy-user.md) and the units name them |
| The storefront build injects inline code that the CSP blocks only in production | OFE-001 disables the module-preload polyfill and asset inlining, greps `dist/` and compares the preview CSP with the Caddyfile |

### M1 — Platform core

**Goal.** A tenant created in the portal is provisioned by the real OTA worker: the schema, all migrations, the grants for the application role and the seeds in one transaction, reported back on `platform-tenant-events`, so platform task PBE-035 can prove the whole flow.

**Scope.** OE2: OBE-002 (Redis, queue names, job validation), OBE-003 (read-only platform repository), OBE-004 (seeds), OBE-005 (`tenant.provision`), OBE-006 (`tenant.migrate`, failure classes), OBE-007 (deploy report and `dev:seed`).

**Demo.** With the platform backend running, create OTA "Acme" in the portal; the OTA worker logs `tenant.provision`, `tenant_acme` appears with the `0001` ledger row, `velexis_ota_app` can write its tables, the settings row and the default markup rule exist, and the platform shows the tenant active. Re-sending the message changes nothing. `dev:seed` creates the demo tenant used by every later demo.

**Exit criteria.**
- OF-11 AC1 and AC2 are proven by OBE-005's integration tests; failure classification is proven by OBE-006.
- The platform's cross-backend test PBE-035 passes with the real OTA worker.
- `tenants:report-migrations` publishes deploy fan-out results with `jobId = null`, and `velexis-deploy` runs it after the fan-out (OBE-007, `deploy.test.sh`).

**Dependencies on the platform group.**

| Needs from the platform group | For | Task |
|---|---|---|
| `tenant.*` message schemas and fixtures, `OTA_QUEUES` list to extend | OBE-002, OBE-005 | PBE-004 |
| Platform `0002` columns and read grants | OBE-003 | PBE-002 |
| Velexis test Amadeus account and offices in development | OBE-007 | PBE-034 |

| Gives to the platform group | Task |
|---|---|
| The `tenant.provision` and `tenant.migrate` consumer and the events (gate of PBE-035) | OBE-005, OBE-006 |
| The OTA worker build used by the cross-backend stack | OBE-001 |

**Risks and mitigations.**

| Risk | Mitigation |
|---|---|
| A half-created schema after a crash or a retry | One migrator transaction with an advisory lock; "foreign content" is never dropped; tests inject a crash before commit ([OADR-0007](../adr/0007-tenant-migration-runner-and-provisioning-worker.md)) |
| Tables of later migrations without grants | Default privileges for `velexis_migrator`; OBE-008 proves a `0002` table is writable without a `GRANT` |
| OF-11 arrives after platform checkpoint M1b | The solo plan places OBE-002 … OBE-006 in the calendar window of platform Weeks 10–11; the platform keeps working with its fake worker until then |

### M2 — Search & price

**Goal.** A traveller on the hosted storefront (`demo.ota.example.com` in development, `<key>.ota.example.com` on the VM) searches flights from the Amadeus stub, filters and sorts results, opens an offer, picks a branded fare and prices it with bags, services and fare rules, at the OTA's selling prices. Third parties can do the same with keys and the SDK.

**Scope.**

| Epic | Tasks |
|---|---|
| OE1 contracts and pipeline | OBE-009 (edge and cookie mode, `x-milestone`), OBE-010 (pipeline, route parity) |
| OE2 data | OBE-008 (migration `0002`), OBE-007 used for the demo tenant |
| OE3 tenancy | OBE-011 … OBE-014, OBE-026 |
| OE4 Amadeus | OBE-017, OBE-018, OBE-019, OBE-027 |
| OE5 shopping | OBE-015, OBE-016, OBE-020 … OBE-025, OBE-028 |
| OE12 SDK | SDK-002 … SDK-007 |
| OE13 storefront | OFE-002 … OFE-007 |
| OE16 journey | OFE-008 |

**Demo.**
1. Open `http://localhost:5173` (or the VM's demo host): branding from `storefront.get`, the test-mode banner, the CSRF cookie and nothing else in `document.cookie`.
2. Search Paris → New York, filter non-stop, sort by price, load more; reload the page and see no new search.
3. Open an offer, choose a fare family, price it: the breakdown shows fee labels, `priceChanged` with the stub scenario, an expiry countdown.
4. `curl` the same flow with the `sk_test` key from `dev:seed`; tenant B gets 404 for tenant A's ids.
5. Suspend the tenant in the platform admin: the storefront shows "temporarily unavailable" within a second.

**Exit criteria.**
- Tests prove OF-01 AC1–AC3 (OBE-012, OBE-026; OBE-031 repeats AC2 for customer tokens in M3) and OF-02 AC1–AC2 (OBE-021, OBE-023, OBE-026); the `storefront` journey of OFE-008 is green.
- Every operation with `x-milestone: M2` has a handler; the SDK's M2 namespaces pass the contract test; the ESM bundle is within 25 KB.
- `0002` is applied by provisioning and by the tenant fan-out; generated types are committed.
- `ota/docs/performance.md` holds the first search figures; the Amadeus error table is confirmed (or corrected) against the test environment.

**Dependencies on the platform group.**

| Needs from the platform group | For | Task |
|---|---|---|
| Rows the OTA reads (tenants, sub-domains, keys, connections) and `vx:invalidate` events | OBE-011, OBE-012, OBE-017 | PBE-002, PBE-009, PBE-018, PBE-021, PBE-022 (M1) |
| The `tools/e2e` harness | OFE-008 | PFE-014 |

| Gives to the platform group | Task |
|---|---|
| Key verification, tenant resolution, the invalidation subscriber, `apikey:used:<keyId>` counters (gate of PBE-036) | OBE-011, OBE-012, OBE-013 |
| The hosted storefront and its `storefront` Playwright project (gate of PAD-011) | OFE-003, OFE-008 |

**Risks and mitigations.**

| Risk | Mitigation |
|---|---|
| Amadeus behaviour differs from the stub (errors, offices, queue) | OBE-027 records scrubbed fixtures with the developer's test credentials and confirms the error table and the booking-queue convention; the stub validates requests against the specifications |
| Eight Amadeus specifications are Swagger 2.0, which `openapi-typescript` 7 cannot read | OBE-017 converts them in memory in the generator (`swagger2openapi`, devDependency justified in the PR) and commits deterministic output |
| The shared Amadeus quota is exhausted by one OTA or a scan | Two token buckets per call, single flight for identical searches, IP rate limits, negative caching of unknown hosts and keys; OBE-028 measures them |
| Search writes large rows and bloats tables | Multi-row inserts capped at 250, 15-minute purge, figures recorded in `performance.md` ([OADR-0002](../adr/0002-offer-and-priced-offer-caching.md)) |
| Net prices or supplier details leak to customer scope | Mapper rewrites prices, error filter hides `supplier`, OBE-026 walks every customer response |
| The storefront drifts from production headers | E2E runs against `vite preview` with the Caddyfile CSP; guards fail on CSP violations and third-party requests |

### M3 — Book & pay

**Goal.** Travellers book and pay: as a guest or a customer signed in with httpOnly cookies, by Stripe with 3-D Secure on the Velexis account, or by card passed to the airline through Amadeus (test environment only). The order is created once, paid, ticketed (with retries), confirmed by e-mail with PDFs, visible in my bookings or through guest lookup, and can be changed (contacts) or cancelled with the money handled once.

**Scope.**

| Epic | Tasks |
|---|---|
| OE1 contract | OBE-029 |
| OE6 identity | OBE-031 … OBE-035, OBE-057 |
| OE7 checkout and payments | OBE-036 … OBE-040, OBE-050 … OBE-052 |
| OE8 orchestration and after-sales | OBE-041 (stub orders), OBE-042 … OBE-049, OBE-056 |
| OE9 notifications and documents | OBE-030, OBE-053 … OBE-055 |
| OE12 SDK | SDK-008 … SDK-010 |
| OE13 storefront | OFE-009 … OFE-016 |
| OE16 journeys | OFE-017 … OFE-019 |

**Demo.**
1. Guest checkout with Stripe's 3-D Secure test card: confirmation with tickets, the e-mail with the itinerary in Mailpit, the booking page opened through the guest cookie, PDFs downloaded through signed URLs.
2. The same with the airline card (test): the airline's price and notice, a decline, the attempt limit; the PAN-absence test output.
3. Stub `timeout` at order creation: "we are confirming your booking", then confirmed after reconciliation; `timeout-lost`: "not booked, not charged".
4. Sign up, verify, sign in, see upcoming bookings, change contacts, cancel with the refund preview, see the cancelled tab; guest lookup with a wrong and a right name.

**Exit criteria.**
- Tests prove OF-03 AC1–AC2, OF-04 AC1–AC3, OF-05 AC1–AC3 (test environment), OF-06 AC1–AC2, OF-07 AC1–AC2, OF-08 AC1–AC2.
- The journeys of OFE-017 (nightly `storefront-stripe`), OFE-018 and OFE-019 are green; the PAN-absence test runs in every CI build.
- `AIRLINE_CARD_ENABLED` stays `false` in production; the tenant live switch is refused.
- Every operation with `x-milestone: M3` has a handler and an SDK method; the parity pending list holds only `console`.

**Dependencies on the platform group.**

| Needs from the platform group | For | Task |
|---|---|---|
| A `velexis` test payment connection per tenant with its statement descriptor suffix | OBE-038 | PBE-022 (M1), PBE-038 (M3) |
| Owners' e-mails (read-only) for staff alerts when `ops_alert_email` is empty | OBE-055 | PBE-025 (M1) |

| Gives to the platform group | Task |
|---|---|
| Payments on the Velexis account with `metadata.velexis_tenant_id`, the input of the platform's settlements in M5 | OBE-038, OBE-039 |

**Risks and mitigations.**

| Risk | Mitigation |
|---|---|
| A lost Amadeus answer creates a duplicate order or charges twice | Claim row with a unique `checkout_id`, no retry of order creation, `VELEXIS <reference>` remark and booking queue, 15-minute reconciliation, idempotent replay of the `504` ([OADR-0003](../adr/0003-booking-orchestration-and-supplier-timeout-recovery.md)) |
| Card data reaches a log, a table, Redis or a queue | `SensitiveCard`, a dedicated route with its own parser, redaction paths, the database CHECK on airline payments, and OBE-052 scanning every store after every path ([OADR-0004](../adr/0004-airline-card-data-handling.md)) |
| Stripe events arrive out of order or twice | Payment row before the PaymentIntent, unique `provider_event_id`, re-fetch on processing, idempotency keys on every Stripe write ([OADR-0010](../adr/0010-stripe-gateway-and-payment-webhooks.md)) |
| Tickets issued twice after a timeout | Resync before every retry, booking claims, bounded schedule ([OADR-0008](../adr/0008-ticketing-policy.md)) |
| Tokens readable by storefront JavaScript | Cookie mode only in the storefront; SDK refuses tokens; OBE-057 checks every operation in both modes |
| M3 is the largest OTA milestone (55.5 developer-days) | The solo plan splits it into weekly demos (identity, checkout, payments, orders, after-sales, airline card, documents, pages); proof tasks close each part |

### M4 — OTA admin

**Goal.** Staff open the OTA admin from the portal without a second password and run their day: needs-attention bookings, retrieve, patch, issue, cancel with refunds, resync, notes, PNR lookup and import, queues, shopping on behalf (read-only), payments capture and refund, customers, supplier log, and the settings that shape the storefront (markups, fees, branding, assets, content pages, templates).

**Scope.**

| Epic | Tasks |
|---|---|
| OE1 contract | OBE-058, OBE-090, OBE-091 |
| OE10 console API | OBE-059 … OBE-068, OBE-075 |
| OE11 settings | OBE-069 … OBE-073 |
| OE2 suspend and resume | OBE-074 |
| OE12 SDK | SDK-011 … SDK-014 |
| OE14 OTA admin | OAD-002 … OAD-015 |
| OE13 storefront content | OFE-020 |
| OE16 journeys | OAD-016, OAD-017 |

**Demo.**
1. In the portal, "Open console" for Acme: land on `https://admin.ota.example.com/bookings`; reposting the captured form fails.
2. Issue a manual-review booking (capture then issue), cancel another with a partial refund, import a PNR of the tenant's office (and fail for another tenant's office), read a queue with an orphan PNR.
3. Change a markup rule and see the next storefront search priced with it; upload a logo, change the primary colour and add a "Terms" page; see them on the storefront; refuse a broken template.
4. Switch a viewer in: read-only, no LIVE switch.

**Exit criteria.**
- Tests prove OF-09 AC1–AC3 and OF-10 AC1–AC3 (OBE-075, OBE-069, OBE-070, OBE-073, OAD-017).
- The `ota-admin` journeys of OAD-016 and OAD-017 are green; the platform's PFE-019 passes against them.
- `pending-operations.ts` holds only the 19 deferred operations and the two M5 webhooks; the SDK parity pending list is empty and the bundle size is recorded.
- `tenant.suspend` and `tenant.resume` are consumed; platform suspend jobs end `succeeded`.

**Dependencies on the platform group.**

| Needs from the platform group | For | Task |
|---|---|---|
| One-time console tokens in `ptk:<sha256>`, `staffdeny:acct:<id>`, membership invalidations | OBE-059 (format), OAD-016 (real flow) | PBE-039, PBE-014, PBE-016, PBE-032 |
| The portal's "Open console" launch handler | OAD-016 | PFE-017 |
| Monitored queues and office settings on `supplier_connections` | OBE-065 | PBE-040 |

| Gives to the platform group | Task |
|---|---|
| `/sso`, the `portal_token` grant, the staff guard with deny checks, and the `ota-admin` Playwright project (gate of PFE-019) | OBE-059, OAD-003, OAD-016 |
| The `tenant.suspend` / `tenant.resume` consumer (PADR-0014 follow-up) | OBE-074 |

**Risks and mitigations.**

| Risk | Mitigation |
|---|---|
| Parallel Next.js requests reuse a rotated staff refresh token and revoke the family | Refresh only where cookies can be written, de-duplicated per token in the single admin process ([OADR-0018](../adr/0018-ota-admin-consumes-the-sdk-server-side.md)) |
| A console path routes card numbers outside the storefront route | `creditCard` refused in console form-of-payment; no card field in the admin (test greps the build) |
| Staff permissions drift from the matrix | One `roles.ts` constant, permission guard from `x-permission`, table-driven test over every console operation and role |
| Settings break the storefront CSP or rendering | No SVG or CSS uploads, same-origin immutable assets, Markdown subset parsed to blocks on the server, fuzz test of the parser |
| Office isolation broken on the shared Amadeus account | Offices injected by the client, caller offices checked, two-tenant tests for import, queues and raw reads |

### M5 — Monetisation & self-service

**Goal.** Without any per-tenant code path, the OTA backend follows what the platform configures: an OTA's own Stripe account (Connect Standard or API keys) with its webhooks, the OTA's own Amadeus credentials with old orders still served by a releasing Velexis office, verified custom domains, and the live environment after go-live. The OTA admin shows the live switch and the platform's billing notice.

**Scope.** OE15 and OE1: OBE-076 (contract), OBE-077, OBE-078 (Stripe modes and webhooks), OBE-079 (own Amadeus), OBE-080 (custom domains, primary host), OBE-081 (live environment), OBE-082 (billing notice), OBE-083 (cross-backend proof), OAD-018 (admin), OFE-021, OFE-022 (storefront and journey).

**Demo.**
1. Submit own Amadeus test credentials in the portal: the next search uses them; an old booking still syncs through the Velexis account.
2. Connect a Stripe test account: the next PaymentIntent carries `Stripe-Account`; a webhook from that account is processed.
3. Add and verify `travel.acme.com` (staging certificate on the VM); the storefront answers on it and e-mails link to it.
4. Go live in the portal: the storefront drops the test banner within a second; staff switch the OTA admin to LIVE; a `past_due` subscription shows the billing banner.

**Exit criteria.**
- Tests prove OF-12 AC1–AC2 (OBE-077, OBE-079, OBE-083); the `live-and-domains` and `live-environment` journeys are green.
- `pending-operations.ts` holds only the 19 deferred operations.
- No OTA code branches on a tenant id or key (review checklist item in OBE-083's PR).

**Dependencies on the platform group.**

| Needs from the platform group | For | Task |
|---|---|---|
| Payment connections in `connect_standard` and `api_keys` modes with secrets, the Connect webhook secret | OBE-077, OBE-078 | PBE-055, PBE-057 |
| `credential_source = tenant` connections and `releasing` offices | OBE-079 | PBE-053, PBE-054 |
| Verified custom domains and `storefront_environment = live` with invalidations | OBE-080, OBE-081 | PBE-050, PBE-061 |
| `tenants.billing_notice` | OBE-082 | PBE-045, PBE-047 |

| Gives to the platform group | Task |
|---|---|
| Gateways and resolver that follow the data, Connect and per-connection webhooks, the live storefront and the billing banner (needed before the platform switches go on) | OBE-077 … OBE-082, OAD-018 |

**Risks and mitigations.**

| Risk | Mitigation |
|---|---|
| A mode or credential switch moves an existing payment or order to the wrong account | Payments keep their creation mode; orders of `assigned` or `releasing` Velexis offices use the Velexis account ([PADR-0012](../../../platform/docs/adr/0012-amadeus-office-pool.md)); cross-backend test |
| Decrypted OTA secrets leak | Decryption only inside the gateway and resolver, associated data per row, redaction and secret-scan in OBE-084 |
| Sessions do not follow a new primary domain | Auth pages redirect to the primary host before a session exists (OFE-021, OADR-0006 follow-up) |

### M6 — Hardening & launch

**Goal.** The OTA group is reviewed for security, the airline-card path has its PCI evidence and a documented gate for live payments, deleted customers are erased after 30 days, performance and memory are measured against the VM budget, operations have runbooks, the storefront and OTA admin suites are complete and stable, and the SDK is published as 1.0.0.

**Scope.** OE16 and OE6: OBE-084 (security review), OFE-023 (payment-page inventory), OBE-085 (PCI pack), OBE-086 (airline-card live gate), OBE-087 (erasure), OBE-088 (performance), OBE-089 (runbooks, launch checklist), OFE-024 (accessibility and Lighthouse), OFE-025 (build-your-own guide), OAD-019 (admin suite), SDK-015 (npm), OFE-026 (stable nightly suites). Foundation X-029 … X-032 run in the same milestone; X-030 reads OFE-023's inventory.

*Note (2026-11-06, FIX-W46-SHARED, lead decision (11g)).* The M6 reviews found work that the first plan did not hold, and the milestone's count and hours in §1 and §3 include it since (20 tasks, 68 agent-hours, 17 solo days; 12, 46 and 11.5 before): OBE-092 (the API's CPU per search of 250 offers, from OBE-028's load test; [`../performance.md`](../performance.md) §4), OBE-093 (nodemailer), OBE-094 (the multer override and the backend's vulnerable transitive packages), OBE-095 (the generic refusals of every operation in `x-error-codes`) and OAD-020 (zod in the OTA admin), all four from the security review OBE-084 ([`../security-review.md`](../security-review.md)), OFE-027 (the results page without layout shifts on phones) and OFE-028 (the test banner without moving the page), from OFE-024's Lighthouse pass, and OBE-096 (fewer offers per search by default, or the owner's decision for a worker thread or a second API process), added by FIX-W46-SHARED when the larger young generation of decision (11h) left the search p95 above 500 ms ([`../performance.md`](../performance.md) §4, Step 4). They belong to OE16 (§2, §6). The [solo plan](solo-developer-plan.md) places the first seven in Week 39a and OBE-096 in Week 40, and the roadmap's calendar puts Week 39a in its own week before the platform's Weeks 30a and 30b ([`../../../docs/mvp/plans/roadmap.md`](../../../docs/mvp/plans/roadmap.md) §1.3, re-baseline of 2026-11-06).

*Note (2026-11-10, wave 46).* OFE-027's measurement found that most of the shift OFE-024 put on the test banner is the header growing when the configuration arrives, and added OFE-029 (the header's final shape from the first paint; S, 2 h, ½ solo day), so M6 holds 21 tasks, 70 agent-hours and 17.5 solo days. It belongs to OE16; the solo plan places it in Week 39a's ½ day of buffer.

*Note (2026-11-10, lead decision (13a), FIX-W47-SHARED).* OFE-029 is done: OFE-028's header change met its acceptance figures (CLS home 0.040 and results 0.027 in each of three runs, [`../storefront-accessibility.md`](../storefront-accessibility.md) §3.6). OFE-030 (M, 4 h, 1 solo day) takes the shifts OFE-028 found left (the search form's enhancement, also on a 360 px phone, the footer of short pages, a long OTA name at 640 px and wider, the taller currency selector) and the first axe pass at phone width, so M6 holds 22 tasks, 74 agent-hours and 18.5 solo days. It belongs to OE16; the solo plan places it in Week 40's buffer day.

*Note (2026-11-11, lead decisions (15a), (15h), (15j), (15l) and (15m), FIX-W48-SHARED).* Six more OTA tasks join M6, so it holds 28 tasks, 98 agent-hours and 24.5 solo days: OBE-097 (CORS answers for browsers that call the API with a publishable key, found by OFE-025; M, planned by the lead in ad5e666), OBE-098 and OAD-021 (a storefront's offers per search in the console, so the owner's decision (13d) that a storefront can still set up to 250 holds; S each), OBE-099 and OAD-022 (closing a booking in Reconciliation review in the console, OADR-0003's follow-up, which removes the known limitation of the reconciliation runbook §4.3 and launch checklist D3; L and M) and OBE-100 (the OTA backend's `secrets:rewrap`, ADR-0010 item 3; M). They belong to OE16 (§2, §6); `console.bookings.closeReview` joins the operation coverage (§7). The [solo plan](solo-developer-plan.md) places them in Weeks 39b and 39c (with OFE-030, moved there from Week 40's buffer day), and the roadmap's re-baseline of 2026-11-11 gives those weeks calendar weeks of their own ([`../../../docs/mvp/plans/roadmap.md`](../../../docs/mvp/plans/roadmap.md) §1.3).

*Note (2026-11-11, OBE-088).* OBE-088's measurement found that the completed jobs Redis keeps for a day grow with the active tenants (about 7 MiB a day per tenant, [`../performance.md`](../performance.md) §6), and added OBE-101 (a bound that keeps the deduplication the deterministic job ids rely on; M, 1 solo day), so M6 holds 29 tasks, 102 agent-hours and 25.5 solo days. It belongs to OE16; the [solo plan](solo-developer-plan.md) places it in Week 40's day of buffer, so the calendar does not change.

*Note (2026-11-11, lead decisions (17d), (17g) and (17l), approved by the owner; FIX-W49-SHARED).* Three more OTA tasks join M6, so it holds 32 tasks, 118 agent-hours and 29.5 solo days: SDK-016 (the SDK clients a page derives with `withOptions` share one refresh in cookie mode, so the storefront's fare-rules and currency clients never present one refresh cookie twice, which revokes the session's family; M, OE12), OBE-102 (a share of the tenant's and the shared account's Amadeus buckets kept free for shopping while the booking sync runs, from OBE-088's four storefront `429`s in its sync bursts, [`../performance.md`](../performance.md) §6 item 2; M, OE16) and OFE-031 (a signed-in customer's account links behind one compact account-menu button on phones, so the page does not move when `auth.getSession` answers, the search form's plain form when its module has not mounted a few seconds after load, and the OTA's full name in the footer, [`../storefront-accessibility.md`](../storefront-accessibility.md) §2 finding 5 and §3.7; L, OE16). OFE-031, after OFE-030, makes the storefront chain of the plan-lint critical path 4 h longer, so the critical path is 166 h over 30 tasks ([`../../../docs/mvp/plans/roadmap.md`](../../../docs/mvp/plans/roadmap.md) §3.1). The [solo plan](solo-developer-plan.md) places them in a new split Week 39d, and the roadmap's second re-baseline of 2026-11-11 gives it a calendar week (C79) with the platform's Week 30d.

*Note (2026-11-13, lead decisions (20f), (20h), (20l) and (20r), approved by the owner; FIX-W51-SHARED).* Three more OTA tasks join M6, so it holds 35 tasks, 126 agent-hours and 31.5 solo days: SDK-017 (in token and server mode, SDK clients that hold the same refresh token share one refresh, keyed by that token and never across tokens or users, and in cookie mode the shared refresh and CSRF fetch go out with the transport settings of the family's root client, with the `onSessionExpired` of the client whose call started the refresh called once; before SDK-015 publishes 1.0.0; M, OE12), OFE-032 (the compact signed-in account menu applies below the large breakpoint (1024 px) instead of below md, so a long first name never wraps the header row, [`../storefront-accessibility.md`](../storefront-accessibility.md) §3.8; S, OE16) and OAD-023 (the booking page keeps the last action's success message and the API's warnings after it re-renders, for Issue, Cancel and Close the review; S, OE14), which runs after the launch, a named launch exception ([ADR-0025](../../../docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 4). OFE-032, after OFE-031, ends the plan-lint critical path, now 168 h over 31 tasks ([`../../../docs/mvp/plans/roadmap.md`](../../../docs/mvp/plans/roadmap.md) §3.1). The [solo plan](solo-developer-plan.md) places SDK-017 and OFE-032 in a new split Week 39e, which the roadmap's re-baseline of 2026-11-13 puts in a calendar week (C80) with the platform's Week 30e, and OAD-023 after the launch.

*Note (2026-11-15, lead decisions (24l) and (24m), approved by the owner; FIX-W55-DOCS).* SDK-018 (S, OE12) joins M6, so it holds 36 tasks, 128 agent-hours and 32 solo days: when `adopt` keeps newer tokens the client already follows (decision (23g)), `onSessionRefreshed` gets a session with those tokens instead of the result's already-rotated ones, with an errata candidate recorded because the contract's `identity.d.ts` says the hook gets `result.session` and stays unedited, and a refresh token that is an empty string counts as no refresh token everywhere, as (23h) made an empty access token count; cookie mode keeps refusing every token option that is set (decision (24n)). It comes before SDK-015 publishes 1.0.0. The [solo plan](solo-developer-plan.md) places it in ½ day of Week 39e's buffer, in the roadmap's C80; the plan-lint critical path does not change.

*Note (2026-11-16, lead decisions (25a) and (25n), approved by the owner; FIX-W56-PLAN).* Two OTA tasks of the move to Node.js 24 ([ADR-0029](../../../docs/mvp/adr/0029-nodejs-24-runtime.md), the owner's request of 2026-11-15) join M6, so it holds 38 tasks, 134 agent-hours and 33.5 solo days: OBE-103 (the OTA API and worker measured on Node.js 24 against Node 22 and the VM budget, from one build and the units' flags, with their share of time in garbage collection; M, OE16) and SDK-019 (the Node.js versions the SDK supports, 22.12 and later and 24, stated the same way everywhere, declared in `engines` and tested on Node 22.12.0 by a non-required CI job whose lines the owner approved; S, OE12). Both wait for the switch, X-048 (foundation, M0), and SDK-019 comes before SDK-015 publishes 1.0.0. The [solo plan](solo-developer-plan.md) places them in a split Week 39f, in the roadmap's Node.js 24 block (C83); the plan-lint critical path does not change.

*Note (2026-11-18, lead decision (29c), approved by the owner).* OBE-104 (M, OE16; after OBE-103) joins M6, so it holds 39 tasks, 138 agent-hours and 34.5 solo days: the OTA API and the worker run for three hours on Node.js 24, with heapTotal, external and arrayBuffers beside RSS and heapUsed in the load test's samples, a table per 30 minutes and the least-squares slopes of each figure, and the verdict whether their memory settles, because OBE-103's 30-minute run on Node 24 could not tell memory that settles from a slow leak ([`../performance.md`](../performance.md) §10 and §11). The [solo plan](solo-developer-plan.md) places it in Week 39f after OBE-103; the plan-lint critical path does not change, and the 4 h are added to M6 without a new re-baseline ([roadmap](../../../docs/mvp/plans/roadmap.md) §4.5).

*Note (2026-11-19, lead decision (30d), approved by the owner; FIX-W61-PLAN).* OBE-105 (L, OE16; after OBE-024 and OBE-104) joins M6, so it holds 40 tasks, 146 agent-hours and 36.5 solo days: the offer purge trims an expired search that a checkout or a booking holds, once every checkout that holds it is final, deleting its offers, upsells and priced offers that no checkout or booking needs and keeping the search row and every row that a reader of a checkout or a booking needs, by the dated revision of [OADR-0002](../adr/0002-offer-and-priced-offer-caching.md) point 6 (decided 2026-11-19), because OBE-104 found that every checkout keeps its search's whole answer for good ([`../performance.md`](../performance.md) §11: 0.34 to 0.48 MiB of `flight_offers` per checkout). It runs after the launch, a named launch exception ([ADR-0025](../../../docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 4); until then [deployment §14](../../../docs/mvp/deployment-single-vm.md#14-capacity-limits-of-one-vm) watches the size of `flight_offers`. The [solo plan](solo-developer-plan.md) places it after the launch; the plan-lint critical path does not change, and neither calendar changes length (the roadmap's re-baseline of 2026-11-19, [roadmap](../../../docs/mvp/plans/roadmap.md) §4.5).

*Note (2026-11-25, the owner's decision (43a) of 2026-11-25, [ADR-0030](../../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 19; the roadmap's re-baseline of the same day).* M6 keeps its 40 tasks, 146 agent-hours and 36.5 solo days, its demo and its exit criteria, but the launch no longer follows it: M7 is built before the launch, and the launch go/no-go waits for M7 too ([ADR-0025](../../../docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 3, note of 2026-11-25; §4 M7). M6's go/no-go closes M6. The walk-through of the OTA launch checklist, OBE-089's human step, comes with the launch at the end of M7, and the checklist's item A1 counts the M7 tasks among "every task".

**Demo.** Walk through `ota/docs/security-review.md`, the PCI pack and `ota/docs/performance.md`; show three consecutive green nightly runs of `storefront`, `storefront-stripe` and `ota-admin`; install `@velexis/ota-sdk@1.0.0` in an empty project and run the guide's sample; walk through the OTA launch checklist.

**Exit criteria.**
- The security review lists no open high finding; `pnpm audit --prod` is clean of high and critical issues.
- The PCI pack maps every ADR-0011 §C control to evidence; the airline-card go-live runbook exists. Live airline-card payments are enabled only when it is fully checked (it may stay off at launch).
- Memory and latency budgets are met or have tasks; the launch checklist is checked by the developer.

**Dependencies on the platform group.** Shared: the restore drill, monitoring and on-VM checks (foundation), the `tools/e2e` workflow. The platform's own review (PBE-062) and switch removal (PBE-064) are independent.

**Risks and mitigations.**

| Risk | Mitigation |
|---|---|
| The penetration test or ASV scan finds issues late | The airline card stays off in production until OBE-086 is fully checked; Stripe remains available |
| The 8 GB VM is too small under load | OBE-088 measures RSS and queue latency; a worker split is a prepared follow-up ([OADR-0014](../adr/0014-per-tenant-workers-and-schedulers.md)) |
| Flaky journeys block the launch | Stripe journeys in their own nightly project; three consecutive green runs required; flaky tests are fixed, never skipped |

### M7 — Multi-supplier engine

*Added 2026-11-25, with the task blocks of M7 and the roadmap's re-baseline of the same day.*

**Goal.** The booking flow runs through one ingestion engine with supplier adapters and is the same for every supplier: Amadeus first, then PKFare, whose tickets Velexis pays from its PKFare wallet. An OTA on Velexis supply sees an opaque supply id, never the supplier, and the Amadeus tools are hidden for an OTA without its own Amadeus connection. Velexis's rules act at the three hooks, extras and low-cost content are in, and Velexis's reconciliation role works Velexis-supplied bookings, with the reconciliation process ready from the platform at the launch. The owner decided these on 2026-11-24 and 2026-11-25 ([ADR-0030](../../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 1 to 13 and 19 to 23), and that M7 is built before the launch, so the launch waits for it. That a booking that needs a person opens a case is the lead's proposal ([PADR-0021](../../../platform/docs/adr/0021-reconciliation-role-ledger-and-cases.md) item 8). The phases A to L are the lead's re-scope ([multi-supplier plan](../../../docs/mvp/plans/multi-supplier-plan.md) §0), and each task block names, in **Read first**, the record items it builds and which of them are still Proposed. 2026-12-17: the owner's answer to ADR-0030 question 6 changed item 12 in part: the extras are in, and low-cost content comes in a later release.

**Scope.** Twelve phases in this order, the epics OE17 to OE28 (§2). The foundation's X-051 … X-075 and the platform's PBE-078 … PBE-101, PBE-105, PFE-032, PFE-033 and PAD-018 … PAD-025 belong to the same phases ([platform plan](../../../platform/docs/plans/implementation-plan.md), M7).

| Phase (epic) | OTA tasks | Tasks | Agent-hours | Solo days |
|---|---|---|---|---|
| A. Notes, packs and tooling (OE17) | SDK-020 | 1 | 2 | 0.5 |
| B. Amadeus tools hidden (OE18) | OBE-106, OAD-024 | 2 | 8 | 2 |
| C. PKFare facts, sandbox and fixtures (OE19) | OBE-107, OBE-108 | 2 | 6 | 1.5 |
| D. Engine and interface, Amadeus search and pricing (OE20) | OBE-109 … OBE-123 | 15 | 66 | 16.5 |
| E. Amadeus adapter for booking (OE21) | OBE-124 … OBE-145 | 22 | 106 | 26.5 |
| F. Platform: registry, switches, Velexis accounts, wallet, Suppliers page (OE22) | OBE-146, OBE-147 | 2 | 12 | 3 |
| G. The supplier hidden (OE23) | OBE-148 … OBE-158, OFE-033, OAD-025, OAD-026, SDK-021 | 15 | 64 | 16 |
| H. PKFare search and pricing (OE24) | OBE-159 … OBE-167 | 9 | 44 | 11 |
| I. PKFare booking, extras and low-cost (OE25) | OBE-168 … OBE-188, OAD-027 | 22 | 118 | 29.5 |
| J. Rules at the hooks and the platform screen (OE26) | OBE-189 … OBE-194 | 6 | 26 | 6.5 |
| K. Reconciliation (OE27) | OBE-195 … OBE-200, OAD-028 | 7 | 44 | 11 |
| L. Proof and launch readiness (OE28) | OBE-201 … OBE-206 | 6 | 18 | 4.5 |
| **M7** | | **109** | **514** | **128.5** |

Phase A runs first and never holds the SDK 1.0.0 publish (SDK-020; ADR-0030 item 24). Phase B hides the Amadeus tools on today's connection model, as the lead reads item 21: an OTA whose Amadeus connection is Velexis's gets no tool, an OTA with its own active connection keeps them, and no test is deleted, because the tool suites move to the test OTA of X-055. Phase G keys that guard to supply sources (OBE-149). Two parts wait for the owner: the daily-limit part of OBE-177 and the caps of OBE-206 wait for the meaning of a limit of 0 (question (44a)), and as proposed in PADR-0021 item 11, no supplier is hidden in live use before counsel's answer (43d) is recorded (the after-sales gate of X-074). 2026-11-26: the owner answered (44a) (ADR-0030 item 27), so the first part no longer waits. Counsel's answer for Velexis supply, as relayed by the owner, is recorded with that date (ADR-0030 question 4); X-074's item still needs counsel's own date (ADR-0030 question 19).

**Demo.**
- *On the VM* (the test environment, with Amadeus test credentials): the demo OTA's storefront searches through the engine, and every offer carries its supply id and no supplier name; in the OTA admin of an OTA on Velexis supply the Amadeus screens are not shown, and a tool operation answers `403 FEATURE_DISABLED`; in the platform admin a supplier switched off for that OTA stops selling to it, while its bookings are still served; a reconciliation role holder opens a booking with a reason and sees its redacted view.
- *Local stack* (the Amadeus stub, the PKFare fake `tools/pkfare-stub`, Stripe test mode): a merged search with both sources; a PKFare booking from checkout to tickets, with a bag and a seat; a low-cost booking without ticket numbers (2026-12-17: in a later release, by the owner's answer to ADR-0030 question 6); a refused ticketing request that opens a case, shown in the OTA admin's open cases and in the platform's Reconciliation area, worked to its outcome and the refund proposal; a rule set on the platform's rules screen that changes the next search; the leak walks green.

**Exit criteria.**
- Every M7 task of this plan is done. The launch go/no-go needs every M7 task of the three task files: X-073, PKFare's live step, may stay open at the launch only if the owner accepts the lead's proposal (question (44b) of ADR-0030), and PKFare stays switched off in production until PKFare certifies. 2026-11-26: the owner answered (44b) (ADR-0030 item 28), and by the lead's reading of that answer X-073 is a named exception.
- The golden comparisons are equal: today's Amadeus search, pricing and booking calls answer the same through the engine (OBE-123, OBE-141), and the search and booking load tests run through it.
- The adapter conformance suites pass for the Amadeus adapter, the PKFare adapter and the fake (OBE-122, OBE-140, OBE-166, OBE-184).
- For an OTA on Velexis supply no customer or console answer names a supplier (OBE-157, OBE-158), and the Amadeus tool operations answer `403 FEATURE_DISABLED` without an own active Amadeus connection (OBE-106, OBE-149; ADR-0030 item 18, proposed).
- The PKFare failure matrix passes with its fourteen assertions, and the fake counts no second PreciseBooking, Ticketing or CancelOrder (OBE-183); captured money without a ticket gives an open case and a daily alert (OBE-175).
- Every operation with `x-milestone: M7` has a handler and every console one its SDK method; route parity and SDK parity pass.
- The load and soak test with two sources records a measured value and a verdict for each budget (OBE-201); the review of the supply modules has no open high finding and `pnpm audit --prod` shows no high or critical issue (OBE-203); the PCI pack names the PKFare source and says that it receives no card data (OBE-202).
- The certification record, the pilot plan and the supplier go-live runbook exist (OBE-204, OBE-205, OBE-206).

**Dependencies on the platform group.**

| Needs from the platform group | For | Task |
|---|---|---|
| The supplier registry and supply sources, and Velexis's supplier accounts with column grants for the OTA role | OBE-146, OBE-159, OBE-165, OBE-177 | PBE-078, PBE-079 |
| Supply ids and their rotation | OBE-147, OBE-148 | PBE-080 |
| The per-tenant supply switch and the daily limit per OTA, default 0 | OBE-177 | PBE-082 |
| Velexis's supply rules, kept on the platform and read by the OTA backend through a grant, a cache key and an invalidation | OBE-190, OBE-193, OBE-194 | PBE-088, PBE-089 |
| The portal's Suppliers page, which the OTA admin's portal link opens | OAD-025 | PFE-032 |
| The platform's supply review, the Suppliers area and the tenant page's switch and daily limit, for the go-live runbook | OBE-206 | PBE-101, PAD-018, PAD-019 |

| Gives to the platform group | Task |
|---|---|
| The PKFare facts file, which the platform's balance gateway, Velexis accounts, wallet watch, ledger check and statement match read (PBE-083, PBE-084, PBE-087, PBE-096, PBE-097) | OBE-107 |
| The rule model, which the platform's rules table and validation follow (PBE-089), and the supply-id look-up that the OTA's reader of Velexis's rules uses (PBE-088) | OBE-189, OBE-146 |
| `supply.case_opened` and the supply facts on `platform-tenant-events`, in the envelope of X-067, for the platform's ledger and cases (PBE-092) | OBE-176, OBE-195 |
| The support interface (the tag `Support`): the support caller and the handoff redeem, the redacted reads and the actions on a case, which the platform admin's Reconciliation area calls (PAD-022) | OBE-196, OBE-197, OBE-200 |
| The staff alerts and case texts that the platform's test of OTA-facing texts reads for supplier words (PBE-098) | OBE-178, OBE-198, OBE-200 |

**Risks and mitigations.**

| Risk | Mitigation |
|---|---|
| The engine changes what today's Amadeus flow does | Golden baselines recorded before the move and compared byte for byte at the end of phases D and E (OBE-109, OBE-123, OBE-124, OBE-141); the existing tests keep every assertion |
| PKFare behaves otherwise than the plan assumes | The facts file and the question list come first (OBE-107, OBE-108); every PKFare block reads it and stops when a fact differs; recorded fixtures and a fake that invents no answer (X-057, X-058, X-064) (X-058 done on 2026-12-15, in wave 86) (2026-12-22: X-064's order part done in wave 92; its wallet part is X-076, todo; 2027-01-01: X-076 done in wave 99, its WalletBalance and B022 answered from PKFare's pages and marked as documentation, by ADR-0015's exception to a fake that invents no answer, until a recording replaces them; 2027-01-02: OBE-170 done in wave 100, its Check payable and release tested against that documented WalletBalance answer) |
| A supplier shows through to an OTA on Velexis supply | Neutral shapes and texts (OBE-150 … OBE-156, OFE-033, OAD-025), leak walks over every customer and console answer (OBE-157, OBE-158) and the end-to-end proof X-063 |
| Money is captured without a ticket, or an order is requested twice | Write-ahead rows and one request per step, the capture deadline, the follow-up job and the watchdog (OBE-169 … OBE-175), the failure matrix (OBE-183), the sales stop, the open-case cap and the daily limit (OBE-177), and cases worked by the reconciliation role (OBE-198 … OBE-200) |
| Two sources slow the search or fill the VM | A deadline per source and a share of the limit (OBE-115, OBE-116), the merged search's load test and deadline (OBE-167), the final load and soak test with go or no-go numbers (OBE-201) |
| An open question or a Proposed record item holds a task | Each block names its Proposed items, and the lead proposes that the owner's go for a wave accepts those its tasks name (ADR-0030 item 26); the daily-limit parts wait for (44a), and the hooks keep their names until (44c). 2026-11-26: both are answered (ADR-0030 items 27 and 29) |
| PKFare's certification comes late | PKFare stays switched off in production until PKFare certifies; the launch needs M7 proven on the fake and in PKFare's sandbox; that X-073 may then stay open at the launch is the lead's proposal (44b). 2026-11-26: the owner answered (44b) (ADR-0030 item 28), and X-073 is a named exception by the lead's reading of that answer |

### M8 — Own supplier accounts (after the launch)

*Added 2026-11-25. No M8 task starts before the launch.*

**Goal.** In a release after the launch, an OTA can use its own supplier accounts beside Velexis supply, and the Amadeus tools come back with an OTA's own Amadeus account, as the owner decided on 2026-11-25 ([ADR-0030](../../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 21). An OTA keeps its own rules for its own sources, and the work that the multi-supplier plan called "Later" follows: PKFare's void and refund requests drive the cases, the one clear case closes by itself, and paid bags can be added after ticketing. That this release is milestone M8, and that it holds an OTA's own PKFare account too, is the lead's reading (plan §0.2; question (44d)). 2026-11-26: the owner answered (44d): "Yes." (ADR-0030 item 30), so an OTA's own PKFare account comes after the launch too; that the release is M8 stays the lead's reading.

**Scope.** OE29 (§2).

| Part | Tasks |
|---|---|
| An OTA's own rules: table, console operations, OTA admin screen | OBE-207, OBE-208, OAD-029 |
| PKFare's void and refund requests, cases driven by the adapter, the one clear case closed automatically | OBE-209 … OBE-212 |
| Paid bags after ticketing, for the OTA and in PKFare's adapter | OBE-213, OBE-214 |
| `supply_id` NOT NULL on offers and bookings; an OTA's own Amadeus connection beside Velexis's | OBE-215, OBE-216 |
| **M8** | **11** tasks, **60** agent-hours, **15** solo days |

The platform's M8 tasks are PBE-102 … PBE-104, PBE-106, PBE-107 and PFE-034.

**Demo.**
- *On the VM*: an OTA with its own Amadeus test account beside Velexis supply sees the Amadeus tools for its own source only, and its own rule changes its next search.
- *Local stack*: on the PKFare fake, an order voided and a refund quoted and requested through the adapter; a case closed by itself when the supplier shows the order cancelled and never paid; bags added to a ticketed booking with a second payment.

**Exit criteria.**
- Every M8 task is done, in a release after the launch.
- With two active Amadeus connections in one environment, each offer and booking is served by the connection of its supply source, and the tools reach the own connection alone (OBE-216).
- An OTA's own rules apply to its own sources only; a rule that names a Velexis source is refused (OBE-207, OBE-208).
- OBE-215's human step is recorded for every deployed environment before its migration: OBE-147's batched job left no unmapped row.

**Dependencies on the platform group.**

| Needs from the platform group | For | Task |
|---|---|---|
| An OTA's own PKFare account, and an own Amadeus account beside Velexis supply | OBE-207 | PBE-102, PBE-103 |
| Velexis's rules on the platform, the model an OTA's own rules follow | OBE-207 | PBE-089 |
| The ledger that the adapter's reimbursements reach | OBE-211 | PBE-092 |

| Gives to the platform group | Task |
|---|---|
| Two Amadeus connections served in one environment, which PBE-103 needs before it creates the second (with the engine tasks OBE-126 … OBE-138) | OBE-216 |
| The source resolution that the OTA's own choice of supply builds on (PBE-104) | OBE-146 (M7) |
| The count of open cases per tenant, which PBE-107 counts per supply source on the platform | OBE-177 (M7) |

The switch `FEATURE_OWN_AMADEUS` stays off until this release, so the platform's PBE-064, which removes the six milestone switches, waits for it ([PADR-0015](../../../platform/docs/adr/0015-milestone-feature-switches.md), note of 2026-11-25).

**Risks and mitigations.**

| Risk | Mitigation |
|---|---|
| With two Amadeus connections a call is served by the wrong one | Each call is served by its supply source's connection, a call without a source is refused with `424` when the tenant has two, and `m5.xb.test.ts` gains a side-by-side case (OBE-216) |
| The contract step of the new columns meets an unmapped row | OBE-215's human step comes first, and its migration stops, naming the table, the column and the count |
| An OTA's own rule acts on Velexis supply | A rule that names a Velexis source is refused (OBE-208); the rule-ownership test of OBE-194 |

## 5. Interface with the platform group

| What | Direction | Milestone | OTA task | Platform task |
|---|---|---|---|---|
| `tenant.provision`, `tenant.migrate` and their answers | both | M1 | OBE-002, OBE-005, OBE-006 | PBE-004, PBE-019, PBE-022, PBE-035 (gate OF-11) |
| Deploy fan-out results with `jobId = null` | OTA → platform | M1 | OBE-007 | PBE-030 |
| `tenant.suspend`, `tenant.resume` | both | M4 | OBE-074 | PBE-030 |
| Read-only platform tables and columns ([platform architecture §6.2](../../../platform/docs/architecture.md#62-platform-tables-the-ota-backend-reads)) | platform → OTA | M1 → M2 | OBE-003, OBE-011, OBE-012, OBE-017 | PBE-002, PBE-018, PBE-021, PBE-022 |
| `vx:invalidate` handlers for all eight types | platform → OTA | M2 | OBE-012 | PBE-009, PBE-036 (gate OF-01) |
| `apikey:used:<keyId>` counters | OTA → platform | M2 | OBE-013 | PBE-021 |
| Hosted storefront and its Playwright project | OTA → platform | M2 | OFE-003, OFE-008 | PAD-011 (gate OF-01) |
| `ptk:<sha256>`, `staffdeny:acct:<id>`, membership state | platform → OTA | M4 | OBE-059, OBE-060 | PBE-039, PBE-014, PBE-016, PBE-032 |
| OTA admin `/sso` and the `ota-admin` project | OTA → platform | M4 | OAD-003, OAD-016 | PFE-017, PFE-019 (gate OF-09) |
| Payment connection modes and secrets, Amadeus credential source, releasing offices | platform → OTA | M5 | OBE-077 … OBE-079 | PBE-053 … PBE-057 |
| Verified custom domains, `storefront_environment`, `billing_notice` | platform → OTA | M5 | OBE-080 … OBE-082, OAD-018 | PBE-045, PBE-050, PBE-061 |
| `tools/e2e` harness | shared | M1 → M6 | OFE-008, OFE-017, OAD-016, OFE-026 add the OTA projects | PFE-014 |
| `OTA_QUEUES` in `@velexis/api-types/jobs` (platform admin queue view) | OTA → platform | M1 | OBE-002 | PBE-004, PBE-031 |
| The supplier registry, supply sources, supply ids and Velexis's supplier accounts, read with the invalidation events and keys of X-061 (since 2026-11-25) | platform → OTA | M7 | OBE-146, OBE-147, OBE-148, OBE-159, OBE-165 | PBE-078, PBE-079, PBE-080 |
| The per-tenant supply switch and the daily limit per OTA | platform → OTA | M7 | OBE-177 | PBE-082 |
| The PKFare facts file | OTA → platform | M7 | OBE-107 | PBE-083, PBE-084, PBE-087, PBE-096, PBE-097 |
| Velexis's supply rules: the OTA's rule model, the platform's rules table and its read grant, cache key and invalidation | both | M7 | OBE-189, OBE-190, OBE-193, OBE-194 | PBE-088, PBE-089, PAD-021 |
| `supply.case_opened` and the supply facts on `platform-tenant-events` (envelope of X-067) | OTA → platform | M7 | OBE-176, OBE-195 | PBE-092 |
| The support interface (tag `Support`): handoff, redacted reads, case actions | platform → OTA (calls) | M7 | OBE-196, OBE-197, OBE-200 | PBE-093, PBE-094, PAD-022 |
| Neutral staff alerts and case texts | OTA → platform | M7 | OBE-178, OBE-198, OBE-200 | PBE-098 |
| An OTA's own PKFare and Amadeus accounts, a second Amadeus connection, the OTA's own choice of supply, the open-case count per source | both | M8 | OBE-207, OBE-216, OBE-146, OBE-177 | PBE-102, PBE-103, PBE-104, PBE-107 |

## 6. Traceability

Every feature of [`../scope.md`](../scope.md) §4, every part of §2, the contract and data-model deltas and the ADR follow-ups, with the epic and the tasks that deliver and prove them. Backend tasks implement and integration-test; SDK tasks expose and contract-test; storefront and OTA admin tasks build the pages with unit or component tests; the journeys prove them in a browser.

| Scope item | Milestone | Epic | Tasks |
|---|---|---|---|
| OF-01 Tenant resolution | M2 | OE3 | OBE-011, OBE-012, OBE-013, OBE-026, OBE-031 (customer tokens), OFE-003 (suspended and unknown-host states), OFE-008 |
| OF-02 Search and price | M2 | OE4, OE5 | OBE-015 … OBE-024, OBE-026, OBE-028, SDK-005, OFE-004 … OFE-008 |
| OF-03 Customer auth in cookies | M3 | OE6 | OBE-013 (CSRF), OBE-031 … OBE-034, OBE-057, SDK-004, SDK-008, OFE-009, OFE-019 |
| OF-04 Stripe checkout | M3 | OE7, OE8 | OBE-036 … OBE-043, SDK-009, OFE-011 … OFE-013, OFE-017 |
| OF-05 Airline-card checkout | M3, M6 | OE7, OE16 | OBE-050 … OBE-052, SDK-009, OFE-014, OFE-018; live gate: OFE-023, OBE-085, OBE-086 |
| OF-06 Ticketing | M3 | OE8 | OBE-042, OBE-044, OBE-045, OBE-055 |
| OF-07 My bookings and guest access | M3 | OE8 | OBE-046, OBE-047, SDK-010, OFE-013, OFE-015, OFE-016, OFE-019 |
| OF-08 Change and cancel | M3 | OE8 | OBE-048, OBE-049, OBE-040 (refunds), SDK-010, OFE-015, OFE-019 |
| OF-09 Console | M4 | OE10 | OBE-059 … OBE-068, OBE-075, SDK-011, OAD-002 … OAD-012, OAD-016, OAD-017 |
| OF-10 Settings | M4 | OE11 | OBE-069 … OBE-073, SDK-012, OAD-013 … OAD-015, OFE-020, OAD-017 |
| OF-11 Provisioning worker | M1 | OE2 | OBE-002 … OBE-007; suspend and resume: OBE-074 |
| OF-12 Own Stripe and own Amadeus | M5 | OE15 | OBE-076 … OBE-083, OAD-018, OFE-021, OFE-022 |
| §2.1 Backend: tenancy, auth, shopping, checkout, orchestration, documents, console, provisioning | M1 – M4 | OE2 … OE11 | as the rows above; documents and e-mails: OBE-030, OBE-053 … OBE-055 |
| §2.2 Storefront: pages M2–M4, English UI, currencies, branding, test banner | M2 – M5 | OE13 | OFE-001 … OFE-021; accessibility and budgets: OFE-024 |
| §2.3 OTA admin: SSO, test/live, every listed area | M4, M5 | OE14 | OAD-001 … OAD-018; the booking page's last action message (2026-11-13, after the launch): OAD-023 (M6) |
| §2.4 SDK: core, cookie and token mode, namespaces, bundles, contract check, npm (M6) | M2 – M6 | OE12 | SDK-001 … SDK-015; the shared refresh: SDK-016 (cookie mode, 2026-11-11) and SDK-017 (per refresh token, 2026-11-13); the family's newest tokens of the session in what the session hooks get whenever the result's refresh token has been rotated, and an empty refresh token counted as none: SDK-018 (2026-11-15; the newest tokens since 2026-11-16); the supported Node.js versions: SDK-019 (2026-11-16) (M6) |
| §3 Deferred operations answer `501` and keep their SDK method | M2 → M4 | OE1, OE12 | OBE-009 (`x-milestone`), OBE-010 (`pending-operations.ts`), OBE-075 (only `deferred` and the two M5 webhooks left at M4), OBE-078 (only `deferred` at M5), SDK-005, SDK-008, SDK-010, SDK-011 |
| §3 Parts switched off answer `403 FEATURE_DISABLED` | M2 – M4 | — | async search OBE-021; traveller changes OBE-048; airline card OBE-050, OBE-051; password grant OBE-059; console card payment OBE-062, OBE-063; `pay_later` OBE-070 |
| §1.3 Roles and permissions | M4 | OE10 | OBE-058 (`StaffPermission`, `x-permission`), OBE-060 (`roles.ts`), OBE-075, OAD-002 (`can()`), OAD-017 |
| Account deletion and 30-day erasure | M3, M6 | OE6 | OBE-035, OBE-087 |
| Tenant migration `0002` ([`../data-model.md`](../data-model.md) §3, [exact SQL](../data-model-migration-0002.md)) | M2 | OE2 | OBE-008 (file, parity test, all §3 tests, codegen); used by OBE-016, OBE-042, OBE-050, OBE-070 … OBE-072 |
| API changes part 1 ([`../api-changes.md`](../api-changes.md)) §2, §5, §6 | M2 | OE1 | OBE-009 |
| API changes part 1 §3, §4 | M3 | OE1 | OBE-029 |
| API changes part 2 ([`../api-changes-console-and-internal.md`](../api-changes-console-and-internal.md)) §1–§4, §5 (health; the M5 webhooks documented early) | M4 | OE1 | OBE-058, OBE-090, OBE-091 |
| API changes part 2 §5 (Velexis webhooks, file download) | M3 | OE7, OE9 | OBE-039, OBE-054 |
| API changes part 2 §5 (Connect and connection webhooks: implemented), billing notice | M5 | OE15 | OBE-078 (webhooks), OBE-076, OBE-082 (billing notice) |
| Workers and schedulers ([`../architecture.md`](../architecture.md) §6) | M2 – M4 | OE5, OE8 | OBE-024 (framework, `offers.purge`), OBE-040, OBE-043, OBE-044, OBE-045, OBE-030 (`notifications.sweep`), OBE-056 (`checkouts.expire`, `retention.daily`), OBE-065 (`queues.poll`), OBE-025 (queue ages) |
| Amadeus stub operations left by X-026 | M2, M3 | OE4 | OBE-019 (price, upsell, availability), OBE-041 (orders, issue, management, by-reference, queue) |
| OADR-0001 / OADR-0003 follow-ups (fixtures, error table, booking queue, load test) | M2 | OE4 | OBE-027, OBE-028 |
| OADR-0003 follow-up (booking-queue view for orphan PNRs) | M4 | OE10 | OBE-065, OAD-009 |
| OADR-0015 follow-ups (Caddy `/p/*` rewrite, font enum, e-mail link paths) | M3, M4 | OE13, OE9 | OFE-020, OBE-058, OBE-030, OBE-055 |
| OADR-0017 follow-ups (path CSP for the airline-card page, integrity check, review) | M3, M6 | OE13, OE16 | OFE-014, OFE-023, OBE-085, OBE-086 |
| OADR-0018 follow-up (refuse `creditCard` in console form of payment) | M4 | OE10 | OBE-058, OBE-062, OBE-063 |
| ADR-0011 §C PCI controls and documentation | M3, M6 | OE7, OE16 | OBE-050 … OBE-052, OBE-084, OBE-085, OBE-086 |
| Security checklist, performance, operations | M6 | OE16 | OBE-084, OBE-088, OBE-089, OFE-024, OAD-019, OFE-026; the M6 follow-ups (2026-11-06, FIX-W46-SHARED): OBE-092 and OBE-096 (search CPU), OBE-093 … OBE-095 and OAD-020 (security review), OFE-027, OFE-028, OFE-029 and OFE-030 (accessibility and Lighthouse; OFE-029 and OFE-030 since 2026-11-10); since 2026-11-11: OBE-097 (CORS), OBE-098 and OAD-021 (offers per search), OBE-099 and OAD-022 (OADR-0003's follow-up: closing a Reconciliation review), OBE-100 (`secrets:rewrap`); OBE-101 (Redis's completed jobs, from OBE-088); SDK-016 (the shared refresh of cookie mode), OBE-102 (the Amadeus buckets kept for shopping) and OFE-031 (a signed-in customer's phone page; lead decisions (17d), (17g) and (17l)); since 2026-11-13: SDK-017 (one refresh per refresh token), OFE-032 (the compact account menu up to the large breakpoint) and OAD-023 (the booking page's last action message, after the launch; lead decisions (20f), (20h) and (20l)); since 2026-11-15: SDK-018 (the family's newest tokens of the session in what the session hooks get whenever the result's refresh token has been rotated; lead decisions (24l) and (24m), and (25k) and (26j) of 2026-11-16); since 2026-11-16: OBE-103 (the OTA backend measured on Node.js 24) and SDK-019 (the SDK's supported Node.js versions; lead decision (25n)); since 2026-11-18: OBE-104 (three hours on Node.js 24, whether the memory settles; lead decision (29c)); since 2026-11-19: OBE-105 (the offer purge's bound on what a checkout keeps, after the launch; lead decision (30d)) |
| ADR-0030 items 1, 4 and 13 (the owner, 2026-11-24): one ingestion engine with supplier adapters; the same booking flow for every supplier | M7 | OE20, OE21 | OBE-109 … OBE-145; proved by OBE-122, OBE-123, OBE-140 and OBE-141 |
| Item 2: several suppliers, PKFare first, switched on and off globally and per tenant | M7 | OE19, OE22, OE24, OE25 | PKFare: OBE-107, OBE-108, OBE-159 … OBE-188; the switches read and applied: OBE-146 |
| Items 3, 9 and 11: an opaque id identifies the supplier on the OTA's side, the search carries it, and a changed id stays known | M7 | OE22, OE23 | OBE-146, OBE-147, OBE-148 … OBE-158, OFE-033, OAD-025, OAD-026, SDK-021 |
| Item 5: OTAs pay through Velexis's PKFare wallet | M7 | OE24, OE25 | OBE-165, OBE-170, OBE-172, OBE-177 |
| Items 6 and 21 (2026-11-24 and 2026-11-25): the Amadeus tools hidden now; back after the launch with an OTA's own Amadeus account | M7, M8 | OE18, OE21, OE23, OE29 | OBE-106, OAD-024, OBE-138, OBE-149; after the launch: OBE-216 |
| Items 7, 8 and 22: offline reconciliation, a reconciliation role with a reference to OTA bookings, the process ready from the platform at the launch | M7 | OE25, OE27 | OBE-175, OBE-176, OAD-027, OBE-195 … OBE-200, OAD-028 |
| Item 12: extras and low-cost content in the first release; a booking without extras skips the step; 2026-12-17: low-cost content in a later release, by the owner's answer to ADR-0030 question 6 | M7 | OE21, OE25 | OBE-130, OBE-180, OBE-181, OBE-185, OBE-186 |
| Items 13 and 20: the three hooks and the base rule engine before the launch | M7, M8 | OE20, OE26, OE29 | OBE-114, OBE-189 … OBE-194; an OTA's own rules after the launch: OBE-207, OBE-208, OAD-029 |
| Item 19: M7 before the launch | M7 | OE17 … OE28 | every M7 task; the OTA launch checklist's item A1 counts them |
| Item 23: the daily limit per OTA, 0 by default, set in the platform admin's OTA management | M7 | OE25, OE28 | OBE-177 (its daily-limit part waits for the owner's answer to (44a)); the caps of the go-live runbook: OBE-206; 2026-11-26: answered (ADR-0030 item 27) |
| Item 24: the SDK 1.0.0 documentation notes | M7 | OE17 | SDK-020 |
| §3 Parts switched off answer `403 FEATURE_DISABLED`, since 2026-11-25 | M7, M8 | OE18, OE21, OE23, OE29 | the 15 Amadeus tool operations without an own active Amadeus connection: OBE-106, keyed to supply sources by OBE-149, which also refuses the PNR lookup; the airline-card completion for a source without that method: OBE-129; an OTA's own rules without an own supplier account (M8): OBE-208 |

Each block of M7 and M8 names, in **Read first**, the record items it builds and which of them are still Proposed (for example ADR-0030 item 18, the hiding rules); a block that rests on an open question, such as (44a) or (44c), says so in a note. 2026-11-26: (44a) to (44d) are answered (ADR-0030 items 27 to 30), and each such block has a dated note after its note.

## 7. Operation coverage

Every MVP operation of [`../scope.md`](../scope.md) §3 (77 contract operations plus the 32 MVP additions with an SDK method; since 2026-11-11 also OBE-099's `console.bookings.closeReview`, FIX-W48-SHARED; since 2026-11-25 also the operations that the M7 blocks add, and those of M8 after the launch) with the task that implements it, the SDK task that exposes it and the page task that uses it. "API only" marks operations that no Velexis page calls (they serve third-party frontends and custom consoles) and that are proven by integration and SDK tests.

| Operations (`x-sdk-method`) | Backend | SDK | Storefront / OTA admin |
|---|---|---|---|
| `storefront.get` | OBE-016 (payment config OBE-038, OBE-050, OBE-077; assets OBE-071) | SDK-005 | OFE-003 |
| `storefront.listPages`, `storefront.getPage` | OBE-072 | SDK-012 | OFE-020 (footer in OFE-003) |
| `reference.locations.search`, `.airports.get` | OBE-015 | SDK-005 | OFE-004 |
| `reference.airlines.list`, `.airlines.get` | OBE-015 | SDK-005 | OFE-005 (carrier filter names) |
| `reference.countries.list` | OBE-015 | SDK-005 | OFE-011 |
| `reference.currencies.list` | OBE-015 | SDK-005 | OFE-003 (currency selector) |
| `auth.signUp`, `.verifyEmail`, `.resendVerification` | OBE-032 | SDK-008 | OFE-009 (resend also OFE-011) |
| `auth.signIn`, `.refresh`, `.signOut`, `.getSession` | OBE-033 | SDK-004, SDK-008 | OFE-009, OFE-003 (session menu) |
| `auth.requestPasswordReset`, `.resetPassword` | OBE-034 | SDK-008 | OFE-009 |
| `auth.changePassword` | OBE-034 | SDK-008 | OFE-010 |
| `account.get`, `.update`, `.delete` | OBE-035 | SDK-008 | OFE-010 |
| `flights.search`, `.getSearch`, `.listResults` | OBE-021 | SDK-005 | OFE-005 |
| `flights.getOffer`, `.upsell` | OBE-022 | SDK-005 | OFE-006 |
| `flights.price` | OBE-023 | SDK-005 | OFE-006 |
| `flights.getPricedOffer`, `.getAncillaries`, `.getFareRules` | OBE-023 | SDK-005 | OFE-007, OFE-011 |
| `checkout.create` | OBE-036 | SDK-009 | OFE-011 (from the price page) |
| `checkout.get`, `.setTravelers`, `.setContacts`, `.setRemarks` | OBE-036 | SDK-009 | OFE-011 |
| `checkout.setAncillaries` | OBE-037 | SDK-009 | OFE-011 |
| `checkout.createPayment`, `.getPayment`, `.updatePayment` | OBE-038 (card), OBE-050 (airline card) | SDK-009 | OFE-011, OFE-012, OFE-013, OFE-014 |
| `checkout.complete` | OBE-042, OBE-043 | SDK-009 | OFE-013 |
| `checkout.completeWithAirlineCard` | OBE-051 | SDK-009 | OFE-014 |
| `bookings.list` | OBE-046 | SDK-010 | OFE-015 |
| `bookings.get`, `.getTicketingStatus` | OBE-046 | SDK-010 | OFE-013, OFE-015 |
| `bookings.listEvents`, `.getFareRules` | OBE-046 | SDK-010 | OFE-015 |
| `bookings.lookup` | OBE-047 | SDK-010 | OFE-016 |
| `bookings.update` | OBE-048 | SDK-010 | OFE-015 |
| `bookings.quoteCancellation`, `.cancel` | OBE-049 | SDK-010 | OFE-015 |
| `bookings.listDocuments`, `.getDocumentDownloadUrl` | OBE-054 | SDK-010 | OFE-015 |
| `console.auth.signIn`, `.refresh`, `.signOut` | OBE-059 | SDK-011 | OAD-003 |
| `console.auth.me` | OBE-059, OBE-082 | SDK-011 | OAD-002, OAD-004, OAD-018 |
| `console.bookings.list`, `.get` | OBE-061 | SDK-011 | OAD-005, OAD-006, OAD-007, OAD-012 |
| `console.bookings.retrieve` | OBE-062 | SDK-011 | OAD-007 |
| `console.bookings.patch`, `.resync`, `.addNote` | OBE-062 | SDK-011 | OAD-008 |
| `console.bookings.issue`, `.cancel` | OBE-063 | SDK-011 | OAD-008 |
| `console.bookings.closeReview` (since 2026-11-11) | OBE-099 (and its SDK method) | OBE-099 | OAD-022 |
| `console.bookings.findByRecordLocator`, `.import` | OBE-064 | SDK-011 | OAD-009 |
| `console.queues.list`, `.listSnapshots` | OBE-065 | SDK-011 | OAD-009, OAD-005 |
| `console.customers.list`, `.get` | OBE-066 | SDK-011 | OAD-012 |
| `console.supplierRequests.list` | OBE-066 | SDK-011 | OAD-012 |
| `console.amadeus.searchFlightOffers`, `.searchFlightAvailabilities`, `.upsellAirOffers`, `.quoteAirOffers` | OBE-067 | SDK-011 | OAD-010 |
| `console.amadeus.getFlightOrder`, `.getFlightOrderByReference` | OBE-067 | SDK-011, SDK-014 (smoke) | OAD-010 (the `/pnr` Advanced panel's raw order reads; 2026-10-31, lead decision (2g), FIX-W37-OTA: until then listed as API only) |
| `console.amadeus.getFlightOffers`, `.getQueue` | OBE-067 | SDK-011, SDK-014 (smoke) | API only (custom consoles) |
| `console.payments.list`, `.get` | OBE-068 | SDK-012 | OAD-011, OAD-005, OAD-007 |
| `console.payments.capture`, `.refund` | OBE-068 | SDK-012 | OAD-011, OAD-008 |
| `console.settings.markupRules.*` (5), `.feeRules.*` (5) | OBE-069 | SDK-012 | OAD-013 |
| `console.settings.storefront.get`, `.update` | OBE-070 | SDK-012 | OAD-014 |
| `console.settings.assets.list`, `.upload`, `.delete` | OBE-071 | SDK-012 | OAD-014 |
| `console.settings.pages.*` (5) | OBE-072 | SDK-012 | OAD-015 |
| `console.settings.templates.*` (5) | OBE-073 | SDK-012 | OAD-015 |
| Internal: `healthLive`, `healthReady` | OBE-001, OBE-025 (documented OBE-090) | — | — |
| Internal: `receiveStripeVelexisWebhook` | OBE-039 | — | — |
| Internal: `receiveStripeConnectWebhook`, `receiveStripeConnectionWebhook` | OBE-078 (documented OBE-090) | — | — |
| `downloadFile`, `getPublicAsset` (`x-sdk-exclude`) | OBE-054, OBE-071 | — | OFE-015 (downloads), OFE-003 and OFE-020 (images) |
| The 19 deferred operations | `501` through OBE-010 | SDK-005, SDK-008, SDK-010, SDK-011 | — |
| `console.bookings.listOpenCases` (name proposed; since 2026-11-25, M7) | OBE-176 (the cases of OBE-198; the quote, outcome and refund proposal of OBE-199) | OBE-176 | OAD-027, OAD-028 |
| The console's two case operations: confirm a case's quote, record the traveller's choice after a schedule change (names proposed; since 2026-11-25, M7) | OBE-199 | OBE-199 | OAD-028 |
| Internal: the supplier notification receiver under `/webhooks/`, whose path and name hold no supplier's name (since 2026-11-25, M7) | OBE-182 | — | — |
| Internal, tag `Support`, no SDK method, called by the platform admin's Reconciliation area (PAD-022) (since 2026-11-25, M7): the handoff redeem; the booking view, the fresh supplier read, the booking's call log and the queue snapshots; record a quote, mark submitted, record the outcome, record the order number or "no order", add a note | OBE-196; OBE-197; OBE-200 | — | — |
| The console's four operations for an OTA's own supply rules: list, create, change, switch off (names proposed; M8, after the launch) | OBE-208 | OBE-208 | OAD-029 |
| Paid bags after ticketing (M8, after the launch): the deferred `getBookingAncillaries`, `addBookingAncillaries` and `createBookingPayment` if their schemas take the neutral extras without a breaking change, else new additive operations (the lead's ruling S9) | OBE-213 | OBE-213 | OBE-213 (the storefront's booking page) |

*Since 2026-11-25 (M7).* The rows above keep their tasks, and the M7 blocks change, contract first, what some of their operations answer. The 15 Amadeus tool operations (the 12 `console.amadeus.*`, `console.queues.list`, `.listSnapshots` and `console.bookings.import`) answer `403 FEATURE_DISABLED` without an own active Amadeus connection (OBE-106), and the OTA admin hides their screens (OAD-024); OBE-149 keys that guard to supply sources, refuses `console.bookings.findByRecordLocator` in the same way and limits `console.supplierRequests.list` to the OTA's own sources; OBE-152 answers `console.bookings.retrieve` with `409 BOOKING_NOT_MODIFIABLE` for a Velexis-supplied booking. Offers, priced offers and bookings carry `supplyId` (OBE-148), `flights.getAncillaries` answers the neutral `extras` (OBE-185), and `checkout.complete` refuses before the capture on a sales stop, the open-case cap or the daily limit (OBE-177). The list of 15 operations and the answer `403 FEATURE_DISABLED` are ADR-0030 item 18, still proposed.

The check is mechanical: the runtime route-parity test (OBE-010, final state asserted by OBE-075) fails for any MVP operation without a handler, and the SDK parity test (SDK-006, strict from SDK-013) fails for any `x-sdk-method` without an SDK method.

## 8. Decisions and alignments made while planning

None of these changes a decision of [`decisions.md`](../../../docs/mvp/decisions.md) or an ADR; they fix how the plan applies them.

| Topic | Alignment | Where |
|---|---|---|
| Contract rollout | The OTA document grows in four milestone slices (M2 OBE-009; M3 OBE-029; M4 OBE-058, OBE-090, OBE-091, which complete it at 135 operations; M5 OBE-076, one field); spec tasks regenerate the SDK route table and list new methods of an implemented namespace as pending SDK methods; unimplemented operations are listed with their task id in `pending-operations.ts` and answer `501`, as ADR-0006 asks; the SDK's parity test uses a parallel `pending-namespaces.js` until M4 | OBE-010, SDK-006, SDK-013 |
| Amadeus types | Eight of the nine Amadeus files are Swagger 2.0; the generator converts them in memory with `swagger2openapi` (a generation-time devDependency, justified in the PR as tech-stack.md asks; not a new kind of dependency) before `openapi-typescript` | OBE-017 |
| Amadeus stub | The OTA plan adds the 11 operations that X-026 leaves unstubbed, shopping in M2 and orders in M3, with the scenarios the flows name and in-memory orders for reconciliation tests | OBE-019, OBE-041 |
| Template seeds | Seeds write template rows only for code defaults that exist; tenants provisioned before M3 use the code fallback of OADR-0013, so no backfill is ever needed | OBE-004, OBE-030, OBE-055 |
| `dev:seed` | The OTA `dev:seed` of the backend README writes the demo tenant's platform rows through the migrator DSN in development only (refused when `APP_ENV=production`) and then calls the real provisioning function; the runtime rule "the OTA backend never writes platform tables" is unchanged | OBE-007 |
| Service key | The `X-Velexis-Environment` parameter lands in the M2 contract slice (api-changes §1 order), but the service-key branch of the caller guard is built in M4 with the first console operations | OBE-009, OBE-060 |
| SSO landing page | `/sso` answers `303 See Other` to `/bookings`, as architecture flow (c), platform task PFE-019 and the OTA admin README §3 say | OAD-003 |
| Billing notice in the OTA admin | The platform's `tenants.billing_notice` reaches the OTA admin as the additive, nullable `ConsoleStaffSession.tenant.billingNotice`, because the admin reads only through the SDK (OADR-0018) | OBE-076, OBE-082, OAD-018 |
| Suspend and resume | The OTA consumer of `tenant.suspend` and `tenant.resume` lands in M4, inside the "M4/M5" window the platform plan expects | OBE-074 |
| Stripe in end-to-end tests | Journeys that need Stripe test mode run in a `storefront-stripe` project that runs nightly and on demand (the run before each deploy, and since 2026-11-11 the E2E run the Deploy workflow calls), never on a pull request, mirroring the platform's `portal-stripe` (PADR-0017); other journeys use the airline-card path in test or seeded bookings. *2026-11-11 (lead decision (15b), FIX-W48-SHARED):* "nightly-only" corrected; OFE-026 added the on-demand run | OFE-017, OAD-017, OFE-026 |
| Caddy follow-ups | The path-specific CSP of the airline-card page and the `/p/*` rewrite are added to `deploy/caddy/Caddyfile` by the storefront tasks that need them, each with a `caddy-smoke.sh` assertion | OFE-014, OFE-020 |
| Payment-page integrity | The storefront build emits `dist/payment-page-inventory.json` for every page of the origin (any script there could imitate the card form, OADR-0017 point 8), the file X-030's daily check compares with the live pages | OFE-023 |
| Service caller | The service key counts only on a direct loopback connection without `X-Forwarded-For` (Caddy reaches the API from `127.0.0.1` too), and the OTA admin forwards the staff member's IP and user agent for throttling and audit (OADR-0009, OADR-0011) | OBE-060, OAD-002, OBE-084 |
| Stripe webhook tenants | Each webhook endpoint resolves the tenant by its own rule; metadata and `livemode` are cross-checked (OADR-0010 point 4) | OBE-039, OBE-078 |
| `storefront.get` cache | Only the caller-independent part is cached; asset URLs and the edge-only airline-card fields are added per request (OADR-0012 point 7) | OBE-016, OBE-050 |
| Deploy fan-out report | `velexis-deploy` runs `tenants:report-migrations` through `velexis-run ota` right after the fan-out, with the release paths of `deploy.sh` (OADR-0007 item 7) | OBE-007 |
| No OTA milestone switches | M5 behaviour follows platform data (`account_mode`, `credential_source`, verified domains, `storefront_environment`), so the OTA backend needs no `FEATURE_*` switches; the platform's switches gate the data | OBE-077 … OBE-081 |
| Airline card at launch | Built and tested in M3 for the test environment; production keeps `AIRLINE_CARD_ENABLED=false` until the go-live runbook of OBE-086 is fully checked, which may be after launch | OBE-050, OBE-086 |
