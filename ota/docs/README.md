# OTA documentation index

This page lists every document of the Velexis OTA group (OTA backend, hosted storefront, OTA admin, JS SDK) with one line on what it is for. These documents refine the cross-cutting MVP documents in [`docs/mvp/`](../../docs/mvp/README.md) for the data plane and must never contradict them. Precedence is [`decisions.md`](../../docs/mvp/decisions.md) → [cross-cutting ADRs](../../docs/mvp/adr/README.md) → [OTA ADRs](adr/README.md) → plans → code ([ADR-0001](../../docs/mvp/adr/0001-record-architecture-decisions.md)).

When you add, rename or remove an OTA document, update this index in the same pull request.

Related: [`../README.md`](../README.md) (what the OTA group is), [platform docs](../../platform/docs/README.md).

## Read order for a new agent session

1. [`../../AGENTS.md`](../../AGENTS.md) and [`../../docs/mvp/decisions.md`](../../docs/mvp/decisions.md)
2. [`../README.md`](../README.md) (the four OTA parts)
3. [`scope.md`](scope.md) (what the MVP contains, which operations are MVP)
4. [`architecture.md`](architecture.md) (backend modules, request pipeline, workers)
5. The flow, API change, data-model section and OADRs your task names

## Core documents

| Document | One line |
|---|---|
| [`scope.md`](scope.md) | MVP scope per OTA part (in, out, later), roles and permissions, and every one of the 96 contract operations marked MVP (with milestone) or deferred. |
| [`architecture.md`](architecture.md) | NestJS modules of `ota/backend`, the request pipeline (edge, keys, service key, cookies), data access, Amadeus and Stripe integration, workers, queues, schedulers, Redis keys, failure behaviour. |
| [`architecture-booking.md`](architecture-booking.md) | Booking orchestration: sequence diagrams for Stripe and airline-card bookings, the `SUPPLIER_TIMEOUT` recovery, and how idempotency works end to end. |
| [`api-changes.md`](api-changes.md) | Spec-first deltas to the OTA OpenAPI document, part 1: cookie session mode and CSRF, airline-card payment, payment account modes in the storefront config, the OTA admin service credential. |
| [`api-changes-console-and-internal.md`](api-changes-console-and-internal.md) | Part 2: console settings (markups, fees, storefront settings, pages, assets, templates), console payments (capture, refund, list), public storefront pages and assets, internal endpoints (health, webhooks, files). |
| [`data-model.md`](data-model.md) | How the backend uses the tenant schema (links to the DDL and ER), every delta of tenant migration `0002` and why it is needed. |
| [`data-model-migration-0002.md`](data-model-migration-0002.md) | The exact SQL of `ota/backend/migrations/tenant/0002_add_mvp_tenant_deltas.sql`. |
| [`security-review.md`](security-review.md) | The OTA backend's security review before launch (OBE-084): the authentication matrix of every operation, the rate limits, response headers and redaction coverage, the dependency audit and secret scan, and the findings with their severity, status and tasks. |
| [`performance.md`](performance.md) | Measured figures of the OTA backend, each run with its date, commit and machine, and the decisions taken from them: the M2 search load test and the Amadeus buckets (OBE-028). |
| [`storefront-accessibility.md`](storefront-accessibility.md) | The hosted storefront's accessibility and performance pass (OFE-024): axe on every page and state, the findings and fixes, the manual screen-reader script and record, Lighthouse's mobile figures with their follow-ups, and the font budget. |

## PCI evidence pack

The evidence for Velexis's PCI DSS v4.0.1 self-assessment (SAQ D for Service Providers) of the airline-card path ([ADR-0011](../../docs/mvp/adr/0011-payments-stripe-and-airline-card.md) §C, [ADR-0027](../../docs/mvp/adr/0027-pci-scope-and-vm-controls.md); task OBE-085).

| Document | One line |
|---|---|
| [`pci/README.md`](pci/README.md) | The pack's index: scope, the calendar of scans, tests and reviews with their records, how its references to code are checked, the developer's review record, the malware evaluation (5.2.3) and the open questions. |
| [`pci/data-flow.md`](pci/data-flow.md) | The card from the storefront page through Caddy, the OTA API and the Amadeus client to the airline (Mermaid diagram), what exists where (memory only), and every control of ADR-0011 §C mapped to code, tests and VM settings and checks. |
| [`pci/script-inventory.md`](pci/script-inventory.md) | Every storefront page and its scripts, Stripe.js with its justification, how each script is authorised and checked daily (6.4.3, 11.6.1), and the residual risk of the shared origin (OADR-0017). |
| [`pci/incident-response.md`](pci/incident-response.md) | The incident response plan: roles, detection, containment (the airline card off, rollback, evidence), card data found where it must not be, the Stripe, Amadeus and OTA notifications, recovery and yearly test. |
| [`pci/responsibility-matrix.md`](pci/responsibility-matrix.md) | Velexis versus the OTA for each requirement of the SAQ D (and Appendix A1), with the controls of ADR-0027, and the third-party service providers. |

## Suppliers

What the OTA backend relies on from its suppliers other than Amadeus (milestone M7, [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md)).

| Document | One line |
|---|---|
| [`suppliers/pkfare-facts.md`](suppliers/pkfare-facts.md) | Every PKFare fact the multi-supplier plan and its task blocks rely on, with its source in the owner's [`docs/pkfare/`](../../docs/pkfare/README.md) (page and line) or the workflow image, its status (stated, observed, assumed) and the plan sections and tasks that rely on it; the API versions of the image and of the pages; the questions for PKFare. Since 2026-12-02 and 2026-12-15 also PKFare's sandbox times and limits (section 14, OBE-108), and since 2026-12-15 the exit of phase P1: A6, A8 and A9 checked, and the facts still assumed with their questions (section 15, X-059). Task blocks that build on PKFare read it first (OBE-107). |

## Runbooks

What to do when something goes wrong in operation, and the launch checklist (task OBE-089; the go-live gate of the airline card is OBE-086's). Each runbook names the signals (log lines, `/health/ready`, the health check's e-mails, the OTA admin's views, the staff alerts), the commands and the escalation.

| Document | One line |
|---|---|
| [`runbooks/README.md`](runbooks/README.md) | The runbooks' index: which runbook for which incident, where the signals are (health, logs, the OTA admin, the platform admin, staff alerts), the escalation levels, and Redis lost or restarted without its data (staff sign in again). |
| [`runbooks/supplier-timeout-and-reconciliation.md`](runbooks/supplier-timeout-and-reconciliation.md) | Amadeus slow or down, bookings whose order may exist after `504 SUPPLIER_TIMEOUT` and their reconciliation, the bookings it hands to the staff, orphan PNRs on the booking queue. |
| [`runbooks/ticketing-failures.md`](runbooks/ticketing-failures.md) | Ticketing given up, issuances failing for many bookings, airline-card bookings in manual review, bookings near their ticketing deadline. |
| [`runbooks/stripe-incidents.md`](runbooks/stripe-incidents.md) | Stripe down or slow, a webhook backlog (deliveries failing, refused or not processed), voids, captures and refunds that fail, authorisations about to lapse, disputes. |
| [`runbooks/tenant-migration-failures.md`](runbooks/tenant-migration-failures.md) | Tenant schemas that fail in the deploy's fan-out or in a `tenant.migrate` job: the signals, the errors and their fixes, running the migration again, a lost report. |
| [`runbooks/launch-checklist.md`](runbooks/launch-checklist.md) | The OTA launch checklist: every item with its owner and its check, the go/no-go, the developer's walk-through record and the restore drill record. |
| [`runbooks/airline-card-go-live.md`](runbooks/airline-card-go-live.md) | The gate before `AIRLINE_CARD_ENABLED=true` in production (OBE-086). |

## Flows

Each flow has a Mermaid sequence diagram, numbered steps, failure handling, the tables it touches and the SDK methods it uses.

| Flow | Milestones | One line |
|---|---|---|
| [`flows/search-and-price.md`](flows/search-and-price.md) | M2 | Storefront bootstrap, search, results, offer details, branded-fare upsell, pricing, ancillaries and fare rules. |
| [`flows/checkout-stripe.md`](flows/checkout-stripe.md) | M3 | Checkout data, Stripe PaymentIntent with 3-D Secure, completion, order, capture, issue. |
| [`flows/checkout-airline-card.md`](flows/checkout-airline-card.md) | M3, M6 | Airline-card payment: net pricing, the dedicated completion call, card in memory only, create order with issue. |
| [`flows/ticketing-and-documents.md`](flows/ticketing-and-documents.md) | M3 | Ticketing policies, issuance retries until the deadline, booking sync, e-mails, itinerary and e-ticket PDFs, signed downloads. |
| [`flows/my-bookings-and-guest-lookup.md`](flows/my-bookings-and-guest-lookup.md) | M3 | Customer sign-up and sign-in in cookies, upcoming / past / cancelled bookings, guest lookup by reference and last name. |
| [`flows/change-and-cancel.md`](flows/change-and-cancel.md) | M3 | Change contacts, cancellation quote, release / void / request-only cancellation, refunds and voids. |
| [`flows/console-operations.md`](flows/console-operations.md) | M4 | Staff SSO, bookings list, retrieve, patch, issue, cancel, notes, PNR lookup and import, queues, payments, settings. |
| [`flows/tenant-provisioning-worker.md`](flows/tenant-provisioning-worker.md) | M1, M2+ | `tenant.provision`, `tenant.migrate`, deploy fan-out, `tenant.suspend` / `tenant.resume` handling in the OTA worker. |
| [`flows/amadeus-connection-and-tokens.md`](flows/amadeus-connection-and-tokens.md) | M2, M5 | Connection resolution (Velexis shared office or OTA credentials), OAuth tokens, rate limits, timeouts, retries, logging. |

## OTA ADRs

The index with status and one-line summaries is in [`adr/README.md`](adr/README.md). OTA ADRs are numbered `OADR-NNNN` so they never clash with the cross-cutting `ADR-NNNN` or the platform `PADR-NNNN`.

## Component specifications

| Document | One line |
|---|---|
| [`../backend/README.md`](../backend/README.md) | Folder and module tree, environment variables, processes and workers, commands, the Amadeus stub, test layout. |
| [`../backend/.env.example`](../backend/.env.example) | Every OTA backend variable with a dummy value. |
| [`../frontend/README.md`](../frontend/README.md) | Hosted storefront pages, modules, SDK cookie mode, CSP rules. |
| [`../admin/README.md`](../admin/README.md) | OTA admin route map, SSO, server actions through the SDK. |
| [`../sdk/README.md`](../sdk/README.md) | SDK layout, session modes, bundles, contract check. |

## Plans

| Plan | Style | One line |
|---|---|---|
| `plans/agent-tasks.md` | Agent tasks (`OBE-`, `OFE-`, `OAD-`, `SDK-`) | Small verifiable tasks for the OTA backend, storefront, OTA admin and SDK, M0–M8. |
| `plans/` | Solo developer, week by week | The order in which the developer drives and reviews the OTA tasks. |

## Reference material used here (reuse, do not redo)

| Path | Used for |
|---|---|
| [`../../docs/velexis-sdk/db/tenant.sql`](../../docs/velexis-sdk/db/tenant.sql) | Tenant migration `0001_baseline` (42 tables) |
| [`../../docs/velexis-sdk/db/README.md`](../../docs/velexis-sdk/db/README.md) | Provisioning (§3), migration runner (§4), routing (§5), jobs (§6), security and redaction (§8), API areas ↔ tables (§10) |
| [`../../docs/velexis-sdk/db/dictionary.json`](../../docs/velexis-sdk/db/dictionary.json), [`er/er-tenant.mmd`](../../docs/velexis-sdk/db/er/er-tenant.mmd) | Column meanings and the tenant ER diagram |
| [`../../docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml`](../../docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml) | The frozen original of the OTA contract (96 operations); the working copy is `ota/backend/openapi/velexis-ota-booking-api.openapi.yaml` |
| [`../../docs/velexis-sdk/sdk/src/`](../../docs/velexis-sdk/sdk/src/), [`sdk/docs/`](../../docs/velexis-sdk/sdk/docs/) | SDK contract and guides B1–B4 |
| [`../../docs/velexis-sdk/examples/next-storefront/`](../../docs/velexis-sdk/examples/next-storefront/) | Reference storefront and console flows (Next.js; post-MVP reference) |
| [`../../docs/amadeus-api/`](../../docs/amadeus-api/) | The 9 Amadeus specifications (12 operations) behind the Amadeus client and the stub |
