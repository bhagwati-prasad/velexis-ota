# Velexis MVP documentation index

This page lists every document of the Velexis MVP with one line on what it is for: cross-cutting documents, architecture decision records, platform and OTA component documents, the plans, and the reference material they build on. It also defines the **shared milestones M0–M8** that every plan uses. Start with [`decisions.md`](decisions.md), then [`architecture.md`](architecture.md), then the roadmap and the plans. AI agents start with [`AGENTS.md`](../../AGENTS.md).

When you add, rename or remove an MVP document, update this index in the same pull request.

## 1. Shared milestones

Every plan uses exactly these ids and meanings.

| Id | Name | Scope |
|---|---|---|
| **M0** | Foundations | Monorepo, shared packages, CI, database baseline migrations (platform, reference, tenant), single VM provisioned with Caddy, PostgreSQL and Redis, and a hello-world deploy. |
| **M1** | Platform core | Portal sign-up, sign-in and MFA; create OTA; the provisioning job creates the tenant schema; API keys; the default Velexis Amadeus test office assigned; platform admin basics (tenants, provisioning jobs, audit). |
| **M2** | Search & price | OTA backend tenancy, Amadeus client and shopping endpoints; SDK core plus the flights, reference and storefront namespaces; hosted storefront (search, results, offer details, upsell, pricing, ancillaries) on `<key>.ota.example.com`. |
| **M3** | Book & pay | Checkout; customer auth (cookie sessions); Stripe payments on the Velexis account; airline-card payment through Amadeus; create order; issue; e-mails and documents; my bookings (upcoming, past, cancelled); guest lookup; change contacts; cancel. |
| **M4** | OTA admin | OTA admin app (SSO from the portal); bookings console (retrieve, patch, issue, cancel, notes); PNR lookup and import; queues; Stripe capture and refund; customers; markups and fees; storefront settings and branding; templates. |
| **M5** | Monetisation & self-service | Stripe Billing subscriptions; the OTA's own Stripe (Connect Standard or API keys); Velexis-account settlements; the OTA's own Amadeus credentials (behind `FEATURE_OWN_AMADEUS`, which stays off at the launch since 2026-11-25); custom domains with on-demand TLS; live environment switch. |
| **M6** | Hardening & launch | Security review and PCI controls for the airline-card flow; backups and a restore drill; monitoring and alerting; end-to-end test suite; performance sanity; launch checklist. |
| **M7** | Multi-supplier engine | The supplier ingestion engine with supplier adapters (Amadeus, then PKFare); supply sources with opaque supplier ids, the supplier switches and Velexis's supplier accounts in the platform admin; the supplier hidden from an OTA on Velexis supply; the Amadeus tools hidden; rules at the hooks with Velexis's rules screen; the daily limit per OTA; reconciliation (role, ledger, cases, export, statements); proof and launch readiness. Before the launch: the launch go/no-go of M6 waits for M7 ([ADR-0030](adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 19 to 23). |
| **M8** | Own supplier accounts (after the launch) | An OTA's own Amadeus account beside Velexis supply, with the Amadeus tools back; an OTA's own PKFare account (after the launch by the owner's decision of 2026-11-26, [ADR-0030](adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 30); an OTA's own rules; the work the [plan](plans/multi-supplier-plan.md) called "Later". A release after the launch ([ADR-0030](adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 21 and 30). |

## 2. Cross-cutting documents (`docs/mvp/`)

| Document | One line |
|---|---|
| [`decisions.md`](decisions.md) | The product owner's decisions: components, hosting, payments, supplier and Stripe models, placeholder hosts, cross-cutting rules. **Binding for everything below.** |
| [`architecture.md`](architecture.md) | System context and containers, hosts and ports, data ownership, request flows (sign-up, booking, SSO, webhooks, custom domains), configuration matrix, failure domains. |
| [`tech-stack.md`](tech-stack.md) | Versions and libraries per component with a one-line reason each, and what we deliberately do not use. |
| [`conventions.md`](conventions.md) | Code organisation (NestJS, Next.js, vanilla storefront, SDK), error model, logging, configuration, migrations, testing, git workflow, security checklist. |
| [`plans/roadmap.md`](plans/roadmap.md) | Master roadmap: calendars with and without agents, batches, review gates, demos, go/no-go criteria, critical path, risks and progress tracking. |
| [`deployment-single-vm.md`](deployment-single-vm.md) | Operations guide for the single VM: sizing, hardening, process layout, PostgreSQL, Redis, Caddy and TLS, secrets, deploy and rollback, migrations, backups and restore drill, logs, monitoring, capacity, the path to managed services. |
| [`local-development.md`](local-development.md) | Local development runbook: prerequisites, one-time setup, daily commands, Mailpit, Stripe CLI, Amadeus stub, tests, troubleshooting. |
| [`runbooks/second-agent-review.md`](runbooks/second-agent-review.md) | Second-agent review of a pull request: when it is required (the M3 deep-review PRs), how the developer runs a fresh read-only session without secrets, its one-comment output, and what happens to each finding before the merge. |
| [`runbooks/second-agent-review-prompt.md`](runbooks/second-agent-review-prompt.md) | The reviewing session's prompt: limits, checks for card data, idempotent writes, webhooks, timeout paths, tenant isolation and tokens, severities, comment format. |
| [`runbooks/master-key-rotation.md`](runbooks/master-key-rotation.md) | Master-key (KEK) rotation on the VM: the new key in both zone folders, the switch, both backends' `secrets:rewrap`, the Amadeus token flush, removing the old key, and the order after a suspected compromise. |
| [`runbooks/restore-drill.md`](runbooks/restore-drill.md) | The restore drill on a scratch VM (M6, then quarterly): its isolation from Amadeus, Stripe and the backup bucket, the timed steps and the RTO, a failed `db --replace-live`, the restore of one tenant, the outbound evidence, the drill log. |
| [`runbooks/ssh-access.md`](runbooks/ssh-access.md) | SSH access to the VM (X-037, PCI DSS 8.4.2 and 8.6): the admin's second factor (FIDO2 keys, or an SSH key and a TOTP code), how `provision-vm.sh` avoids a lockout, a second, lost or new key, break-glass, the `deploy` user as a system account, and the checks. |
| [`runbooks/outbound-allow-list.md`](runbooks/outbound-allow-list.md) | The VM's outbound allow-list (X-041, PCI DSS 11.5.1.1): the nftables table and the list of hosts `velexis-egress` enforces, adding or removing a host, reading a refusal, the time-limited emergency opening, and the checks. |
| [`runbooks/node-upgrade.md`](runbooks/node-upgrade.md) | Moving to a new Node.js major ([ADR-0029](adr/0029-nodejs-24-runtime.md), 22 → 24): what decides the version, the trial on the new major (X-046), the one switch commit and its proof (X-048), the developer's machine, the VM checklist, and rollback. |
| [`privacy/README.md`](privacy/README.md) | Privacy pack for the owner's counsel on hidden suppliers (X-052): the follow-up questions of ADR-0030 questions 19 and 20 with the facts counsel needs, and four drafts for counsel (the disclosure procedure, the notice text block, the template of the dated recipients list, the clause for the OTA terms). Drafts only: nothing in it is in force, and no app publishes it. |
| [`adr/README.md`](adr/README.md) | Index of the cross-cutting architecture decision records. |
| [`plans/`](plans/README.md) | The plans index, the master roadmap and the foundation agent tasks (§5). |

## 3. Architecture decision records (`docs/mvp/adr/`)

| ADR | One line |
|---|---|
| [0001](adr/0001-record-architecture-decisions.md) Record architecture decisions | Format, location, precedence and the change process for decisions. |
| [0002](adr/0002-monorepo-pnpm-turborepo.md) Monorepo with pnpm and Turborepo | Workspace layout, package names, module formats, dependency rules. |
| [0003](adr/0003-six-components-two-nestjs-backends.md) Six components, two NestJS backends | Responsibilities, API + worker processes, how the backends may interact. |
| [0004](adr/0004-postgresql-schema-per-tenant.md) PostgreSQL schema per tenant | What we keep from the db design, MVP simplifications, the four database roles. |
| [0005](adr/0005-data-access-kysely-sql-migrations.md) Kysely and SQL migrations | Query layer, generated types, migration runner and baselines. |
| [0006](adr/0006-contract-first-openapi.md) Contract first with OpenAPI | Document locations, generation, runtime validation, CI parity checks. |
| [0007](adr/0007-single-vm-without-docker.md) Single VM without Docker | Host, users, directories, systemd units, deploy and backups. |
| [0008](adr/0008-identity-accounts-customers-sessions.md) Identity, accounts, customers, sessions | Identity realms, tokens, MFA, portal-token SSO, cookie mode and CSRF, first-party credentials. |
| [0009](adr/0009-background-jobs-bullmq.md) Background jobs with BullMQ | Queues between and inside the backends, durability, retries, payload rules. |
| [0010](adr/0010-secrets-envelope-encryption.md) Secrets with envelope encryption | AES-256-GCM envelopes, key files on the VM, rotation, who decrypts what. |
| [0011](adr/0011-payments-stripe-and-airline-card.md) Payments: Stripe and airline card | Stripe account modes, settlements, the airline-card path, PCI DSS scope and controls. |
| [0012](adr/0012-amadeus-account-model.md) Amadeus account model | Shared account with office per OTA, own credentials later, isolation and rate limits. |
| [0013](adr/0013-subscription-billing-stripe-billing.md) Subscription billing | Stripe Checkout, Customer Portal, webhook sync, suspension, the pre-M5 manual path. |
| [0014](adr/0014-frontend-stack-nextjs-tailwind.md) Frontend stack | Next.js BFF pattern for three apps, vanilla storefront rules. |
| [0015](adr/0015-testing-strategy.md) Testing strategy | Test levels, Amadeus stub, Stripe test mode, contract tests, rules for agents. |
| [0016](adr/0016-observability.md) Observability | Logs, redaction, health endpoints, uptime and on-VM alerting. |
| [0017](adr/0017-email-documents-storage.md) E-mail, documents, storage | Nodemailer and templates, pdfmake, the storage adapter and signed URLs. |
| [0018](adr/0018-hosted-storefront-custom-domains.md) Hosted storefront and custom domains | Caddy configuration, `ask` endpoint, edge credential, custom domain lifecycle. |
| [0019](adr/0019-vanilla-js-sdk-jsdoc.md) Vanilla JS SDK with JSDoc | Source layout, type checking against the contract, session modes, bundles. |
| [0020](adr/0020-ai-agent-development-workflow.md) AI-agent development workflow | Plans, task format, one task per PR, review gates, parallel agents. |
| [0021](adr/0021-migration-cli-and-repeatable-grants.md) Migration CLI and repeatable grants | One migrate CLI for every caller; idempotent `R__*.sql` files for the OTA read grants. |
| [0022](adr/0022-shared-test-support-package.md) Shared test-support package | `@velexis/testing`: test databases, Redis, clock, response checks, Mailpit, Stripe and Amadeus stub helpers. |
| [0023](adr/0023-release-artefact-and-deploy-user.md) Release artefact and deploy user | Release folder layout, separate build and deploy jobs, the `deploy` user's single sudo command, root-owned scripts, rollback with the release's own units. |
| [0024](adr/0024-reference-data-sources-and-loader.md) Reference data sources and loader | OpenTravelData and CLDR snapshots, vendored and loaded idempotently. |
| [0025](adr/0025-roadmap-scheduling-and-tracking.md) Roadmap scheduling and tracking | Calendars with and without agents, batches and gates, launch exceptions, the ` ✅` status rule, where demos run. |
| [0026](adr/0026-system-users-per-trust-zone.md) System users per trust zone | One OS user per backend zone and per Next.js app, per-zone key folders, env files read by systemd only. |
| [0027](adr/0027-pci-scope-and-vm-controls.md) PCI DSS scope and controls on the single VM | The whole VM is the CDE; each applicable requirement with its control and owning task. |
| [0028](adr/0028-how-work-reaches-main.md) How work reaches main | The integration branch's one merge into `main` with a merge commit, one pull request per wave, squash merging for a single task's pull request, approvals and the review record, who may merge what; supersedes ADR-0020's points on merging and approvals; since 2026-11-16 the integration branch takes in `main` with a merge commit, never a rebase. |
| [0029](adr/0029-nodejs-24-runtime.md) Node.js 24 LTS as the runtime of Velexis | The move from Node 22 to Node 24 (the owner's request of 2026-11-15, approved 2026-11-16): one major kept in step, the switch in one change before the first VM step, the VM's way back, the SDK's supported versions, Node 26 later. |
| [0030](adr/0030-suppliers-supply-sources-and-ingestion-engine.md) Suppliers, supply sources and the ingestion engine | Proposed. The owner's thirteen supplier decisions of 2026-11-24 in the owner's words (in force through `decisions.md`), the record that details each (OADR-0019, OADR-0020, PADR-0020, PADR-0021), the lead's cross-cutting proposals (supply source, id format, the engine's place, `FlightOffer.source`, hiding rules) and the open questions for the owner. Since 2026-11-25 also the owner's seven decisions of that day (items 19 to 25), among them M7 before the launch and the Amadeus tools hidden until a release after it, and a sixth proposal (item 26: how the Proposed items are confirmed). Since 2026-11-26 also the owner's four decisions of that day (items 27 to 30), among them that no ticket is paid from the wallet until staff set a limit, and that PKFare stays off in production until it is certified without the launch waiting; counsel's answer to question 4, as relayed by the owner; and questions 14 to 20. 2026-11-27: questions 21 and 22, on PKFare's API versions and on the owner's `docs/pkfare/`. 2026-11-27: the owner's go for wave 71 accepted the six proposals (items 14 to 18 and 26) and the draft of question 9. 2026-11-28: the owner's go for wave 72 accepted the recommendation of question 8 (staff Shopping hidden with PNR lookup, Queues and Supplier log). 2026-11-28: the owner's go for wave 73, the third under item 26, accepted the lead's proposals of wave 72 and the proposals that its seven tasks name, among them PADR-0021 items 6 and 8 (the ledger and cases) and the parts of the rulings S1 and S12 that hold for `bookings`; it answered no question. 2026-11-29: the owner's go for wave 74, the fourth under item 26, accepted the lead's proposals of wave 73 and the proposals that its eight tasks name, among them PADR-0020 item 10 (the two controls), OADR-0019 items 11, 12 and 14 (what a hook may do, rules as data, the hooks on money actions) and the recommendation of question 17 (only no post-merge, with no rule bound to the pre-action point of Create order at the launch); it answered no other question. 2026-11-29: the owner's go for wave 75, the fifth under item 26, accepted the lead's proposals of wave 74 but OBE-127's test of a supplier's name, which stays for the owner, and the proposals that its eight tasks name, among them PADR-0020 item 11 (the Suppliers page) and the plan's assumptions A27, A2 and A20; it answered no question. 2026-11-30: the owner's go for wave 76, the sixth under item 26, accepted the lead's proposals of wave 75 but OBE-127's test of a supplier's name, which stays for the owner, and the proposals that its eight tasks name, among them the narrowing of two portal operations (PADR-0016 item 1, PFE-032), OADR-0020 items 5 and 9 in part (the write-aheads and the open-case mark, OBE-168), parts of the rulings S6, S9 and S14 and the plan's assumptions A17 (equal shares) and A5; it answered no question. 2026-11-30: the owner's go for wave 77, the seventh under item 26, accepted the lead's proposals of wave 76 and the proposals that its six tasks name, among them OADR-0019 item 13 in its Velexis part (Velexis staff write Velexis's rules in the platform admin, PBE-089), a further part of OADR-0020 item 9 (the watchdog after N minutes and the daily alert, OBE-175), the PBE-089 sentence of the ruling S14 and the plan's assumptions A17 (its second half) and A18 (OBE-117), A14 (its second sentence) and A21 (its first) (PBE-089), A34 (its watchdog half) and A32 (as named constants only; the values stay the owner's) (OBE-175); OBE-127's test of a supplier's name and the MFA point stay the owner's, and it answered no question. 2026-12-01: the owner's go for wave 78 ("Start wave 79", which the lead reads as wave 78) accepted the lead's proposals of wave 77 and the proposals that its eight tasks name: OADR-0020 item 11 in part (the held-back confirmation, OBE-143), the other half of the plan's assumption A34 (OBE-143), so A34 is accepted in full, the PBE-088 sentence of the ruling S16 (the OTA role's read of Velexis's rules, PBE-088) and the two OBE-149 parts of the ruling S14 (the PNR lookup refused without an own active Amadeus connection, and no read-time filter for rows stored before phase G); OBE-127's test of a supplier's name and the MFA point stay the owner's, and it answered no question. 2026-12-02: the owner's go for wave 79 ("Start wave 79.  Go through following prior to it"), the ninth under item 26, accepted the lead's proposals of wave 78 and no further record item, since the items that its seven tasks name were accepted by earlier goes; OBE-127's test of a supplier's name and the MFA point stay the owner's, and it answered no question. |

## 4. Component documents

Each group keeps its own documents next to its code. They refine the cross-cutting documents and must not contradict them.

| Location | Contains |
|---|---|
| [`platform/docs/`](../../platform/docs/) | Platform backend, portal and platform admin: component architecture, platform API outline, platform schema deltas, screens, component ADRs named PADR-NNNN ([`platform/docs/adr/`](../../platform/docs/adr/README.md)), plans (`platform/docs/plans/`). |
| [`ota/docs/`](../../ota/docs/) | OTA backend, storefront, OTA admin and SDK: component architecture, OTA API extensions, tenant schema deltas, Amadeus integration, pages and screens, component ADRs named OADR-NNNN ([`ota/docs/adr/`](../../ota/docs/adr/README.md)), plans (`ota/docs/plans/`). |

## 5. Plans

There are two plan styles ([ADR-0020](adr/0020-ai-agent-development-workflow.md)). Agent task plans are validated by [`tools/plan-lint/plan-lint.mjs`](../../tools/plan-lint/plan-lint.mjs).

| Plan | Style | Task ids | One line |
|---|---|---|---|
| [`plans/README.md`](plans/README.md) | Index | — | Every plan file, the question it answers, how the plans relate, the rules they share. |
| [`plans/roadmap.md`](plans/roadmap.md) | Master plan | references all ids | One calendar with and without agents, batches, review gates, demos, go/no-go criteria, critical path, risks, status and change log. |
| [`plans/foundation-tasks.md`](plans/foundation-tasks.md) | Agent tasks | `X-` | Monorepo, shared packages, CI, baseline migrations, VM and deploy (M0), and the shared work of M1–M7 (stub, backups, monitoring, PCI controls; in M7, since 2026-11-25, the plan and contract tooling, the PKFare fixtures and fake, and the proofs of launch readiness). |
| [`../../platform/docs/plans/implementation-plan.md`](../../platform/docs/plans/implementation-plan.md) | Implementation plan | references `PBE-`, `PFE-`, `PAD-` | Platform goals, epics, demos, exit criteria, interfaces with the OTA group and risks per milestone. |
| [`../../platform/docs/plans/agent-tasks.md`](../../platform/docs/plans/agent-tasks.md) | Agent tasks | `PBE-`, `PFE-`, `PAD-` | Platform backend, portal and platform admin tasks, M0–M8. |
| [`../../platform/docs/plans/solo-developer-plan.md`](../../platform/docs/plans/solo-developer-plan.md) | Solo developer | references platform ids | The platform group week by week without agents (37 weeks: Weeks 1–31, the security review's follow-up Weeks 30a and 30b, added 2026-11-06, Weeks 30c and 30d, added 2026-11-11, Week 30e, added 2026-11-13, and Week 30f, added 2026-11-16 for the move to Node.js 24; since 2026-11-25 also M7's 42 days, by phase, in the roadmap's calendar weeks C87–C133, and M8's 6 days after the launch). |
| [`../../ota/docs/plans/implementation-plan.md`](../../ota/docs/plans/implementation-plan.md) | Implementation plan | references `OBE-`, `OFE-`, `OAD-`, `SDK-` | OTA goals, epics, demos, exit criteria, interfaces with the platform group and risks per milestone. |
| [`../../ota/docs/plans/agent-tasks.md`](../../ota/docs/plans/agent-tasks.md) | Agent tasks | `OBE-`, `OFE-`, `OAD-`, `SDK-` | OTA backend, storefront, OTA admin and SDK tasks, M0–M8. |
| [`../../ota/docs/plans/solo-developer-plan.md`](../../ota/docs/plans/solo-developer-plan.md) | Solo developer | references OTA ids | The OTA group week by week without agents (46 weeks: Weeks 1–40, the follow-up Week 39a, added 2026-11-06, Weeks 39b, 39c and 39d, added 2026-11-11, Week 39e, added 2026-11-13, and Week 39f, added 2026-11-16 for the move to Node.js 24; since 2026-11-25 also M7's 128.5 days, by phase, in the roadmap's calendar weeks C87–C133, and M8's 15 days after the launch). |
| [`plans/multi-supplier-plan.md`](plans/multi-supplier-plan.md) | Plan (Proposed on 2026-11-24; **in force for milestone M7 since 2026-11-25**, as re-scoped in its [section 0](plans/multi-supplier-plan.md#0-re-scope-of-2026-11-25); [ADR-0030](adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 19 to 25). The owner's decisions it lists were recorded on 2026-11-25 | real ids since 2026-11-25: `X-051` … `X-075`, `PBE-078` … `PBE-107`, `PFE-032` … `PFE-034`, `PAD-018` … `PAD-025`, `OBE-106` … `OBE-216`, `OFE-033`, `OAD-024` … `OAD-029`, `SDK-020` … `SDK-021` | What milestone M7 builds before the launch (ingestion engine, supplier adapters, PKFare as the second supplier, supply sources and switches, the Amadeus tools hidden, rules at the hooks, the daily limit, the reconciliation role) and M8 after it (an OTA's own supplier accounts), in which phases and for how many agent-hours and review weeks. The task blocks in the three task files are the source for the work; the plan's assumptions and proposals stay proposals. |

## 6. Repository-level documents

| Document | One line |
|---|---|
| [`README.md`](../../README.md) | Repository map, what each component is, where to start, status. |
| [`AGENTS.md`](../../AGENTS.md) | Operating manual for AI coding agents: read order, picking tasks, definition of done, rules, commands. |
| [`CLAUDE.md`](../../CLAUDE.md) | Pointer to `AGENTS.md` and the five most important rules. |

## 7. Reference material (reuse, do not redo)

| Path | One line |
|---|---|
| [`../velexis-sdk/README.md`](../velexis-sdk/README.md) | Overview of the validated database, API and SDK design. |
| [`../velexis-sdk/db/README.md`](../velexis-sdk/db/README.md) | Tenancy design: provisioning, migration runner, routing with `SET LOCAL search_path`, jobs, backups, security, scaling. |
| [`../velexis-sdk/db/platform.sql`](../velexis-sdk/db/platform.sql), [`reference.sql`](../velexis-sdk/db/reference.sql), [`tenant.sql`](../velexis-sdk/db/tenant.sql) | Baseline DDL (16 + 7 + 42 tables), migration `0001` of each schema. |
| [`../velexis-sdk/db/dictionary.json`](../velexis-sdk/db/dictionary.json), [`er/`](../velexis-sdk/db/er/) | Description of every table and column, and the ER diagrams. |
| [`../velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml`](../velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml) | The OTA booking API: 96 operations with `x-sdk-method`, `x-amadeus`, `x-tenant-tables`, `x-scope`, and the error catalogue. |
| [`../velexis-sdk/sdk/src/`](../velexis-sdk/sdk/src/) | SDK contract (`index`, `shared`, `identity`, `flights`, `bookings`, `console`; `next` and `react` are post-MVP). |
| [`../velexis-sdk/sdk/docs/`](../velexis-sdk/sdk/docs/) | SDK developer guides B1–B4 and the Next.js guide. |
| [`../velexis-sdk/examples/next-storefront/`](../velexis-sdk/examples/next-storefront/) | Reference storefront and console flows written against the SDK. |
| [`../amadeus-api/`](../amadeus-api/) | The 9 Amadeus Enterprise specifications (12 operations). |
| [`../pkfare/`](../pkfare/README.md) | PKFare's Flight Buyer API pages (146 pages, indexed by its `README.md`), committed by the owner on 2026-11-27. Reference material, read only; the facts the plans take from it are in [`ota/docs/suppliers/pkfare-facts.md`](../../ota/docs/suppliers/pkfare-facts.md). Whether it joins [`decisions.md`](decisions.md) §3 is [ADR-0030](adr/0030-suppliers-supply-sources-and-ingestion-engine.md) question 22. |
| [`../ota-build/ota-model-1-b2c-essentials.html`](../ota-build/ota-model-1-b2c-essentials.html) | The broader B2C essentials plan. Background only. |
