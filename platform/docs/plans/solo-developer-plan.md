# Platform solo developer plan

This plan lays out the platform group's MVP work (platform backend, portal, platform admin) for one developer working without AI agents, week by week: what to build each week, in which order, what is delivered and demonstrated on Friday, and where the buffer sits. It uses exactly the tasks of [`agent-tasks.md`](agent-tasks.md) (it references their ids, it does not redefine them) and the milestones and exit criteria of [`implementation-plan.md`](implementation-plan.md). It covers only the platform group's share; the combined schedule with the OTA group is in `docs/mvp/plans/roadmap.md` (written after this plan), and the weeks that share calendar time with OTA work are marked below.

Related: [`implementation-plan.md`](implementation-plan.md), [`agent-tasks.md`](agent-tasks.md), [`../../../docs/mvp/plans/foundation-tasks.md`](../../../docs/mvp/plans/foundation-tasks.md), [`../../../docs/mvp/README.md`](../../../docs/mvp/README.md#1-shared-milestones), [`../../../docs/mvp/local-development.md`](../../../docs/mvp/local-development.md), [`../../../AGENTS.md`](../../../AGENTS.md) (definition of done applies to the developer too).

## 1. Assumptions

| Assumption | Value |
|---|---|
| People | One developer, no agents, five working days a week |
| Effort per task size | S = ½ day, M = 1 day, L = 2 days, including tests, docs and self-review against the definition of done |
| Platform work | 166 tasks = 201.5 days since 2026-11-25: M0 3, M1 79, M2 1.5, M3 1.5, M4 4, M5 42, M6 22.5, M7 42 and M8 6 (§6). PBE-064's 1 day and M8's 6 days fall after the launch. Until 2026-11-25: 125 tasks = 153.5 days (M0 3, M1 79, M2 1.5, M3 1.5, M4 4, M5 42, M6 22.5, of which PBE-064's 1 day falls after the launch; M0's 3 days are the scaffolds' 2.5 and, since 2026-11-16, PBE-077's ½ day, which carries the M0 tag but runs in Week 30f; M6's 22.5 days are the first plan's 7.5, the security review's follow-ups, 9.5 days, in Weeks 30a and 30b since 2026-11-06, PBE-072 and PBE-073, 2 days, in Week 30c and PBE-074, 1 day, in Week 30d since 2026-11-11, PBE-075, 1 day, in Week 30e since 2026-11-13, PFE-031, ½ day, in Week 30e since 2026-11-15, and PBE-076, 1 day, in Week 30f since 2026-11-16, §4) |
| Buffer | 11.5 days inside platform weeks (Weeks 1, 17, 29, 30b, 30e, 31; 12 from 2026-11-13 until PFE-031 took ½ day of Week 30e's on 2026-11-15). Since 2026-11-25 M7's 42 platform days have no buffer of their own here: the roadmap gives M7 as a whole 41 days of buffer, shared by the three groups, by the lead's choice of that day (§6) |
| Planning-review shift | The planning review split PBE-007 into PBE-007 and PBE-066 (2 more days) and resized PBE-035 from S to M (½ day more, taken from Week 12's buffer). Every task from PBE-008 in Week 3 to PAD-010 in Week 16 therefore starts two working days later than its week shows. Week 17's buffer drops from five to three days, and the M1 exit week does not move. |
| Length | **37 platform weeks**: Weeks 1–31, the follow-up Weeks 30a and 30b (added 2026-11-06), the follow-up Weeks 30c and 30d (added 2026-11-11), the follow-up Week 30e (added 2026-11-13) and the follow-up Week 30f (added 2026-11-16, §4), of which seven are split weeks: Weeks 18–20 hold 7 platform days, Week 30c 2, Week 30d 1, Week 30e 2.5 (1½ task days and 1 day of buffer since 2026-11-15; 1 task day and 1½ days of buffer before) and Week 30f 1½. Since 2026-11-25 M7 adds 42 platform days (8.4 weeks of five days) after these 37 weeks, and M8 6 days after the launch. They have no week numbers: §6 lists them by phase, and the roadmap places the phases in its calendar weeks (M7 in C87–C133, the platform's phases in C97–C125; M8 in C134–C139) |
| Start | Week 1 starts when the foundation tasks `X-001` to `X-016` are merged (the foundation's own weekly plan schedules them) |
| Week numbers | Platform-plan weeks. The roadmap maps them to calendar weeks; between Weeks 17 and 21 it places several OTA-only weeks. M7 and M8 have no platform-plan weeks (since 2026-11-25): §6 maps their phases to calendar weeks |

**How a day works.** Morning: pick the next task from this plan, read its **Read first**, write the contract or the failing test first. Afternoon: implement until **Acceptance** and **Verify** pass, open the PR, run the checklist of [`conventions.md` §12](../../../docs/mvp/conventions.md#12-security-checklist-every-pr), merge, append ` ✅` to the task heading. **Friday afternoon** is the weekly demo (recorded in a short note in the PR of the last task) and a re-plan if the week slipped.

## 2. Overview

| Week | Milestone | Goal | Tasks | Overlap with the OTA group |
|---|---|---|---|---|
| 1 | M0 → M1 | Scaffolds, job contracts, migration `0002` | PBE-001, PFE-001, PAD-001, PBE-004, PBE-002 | Runs after foundation M0; OTA scaffolds may sit in the same calendar weeks |
| 2 | M1 | Data proven, first contract slices | PBE-003, PBE-005, PBE-006 | Platform only |
| 3 | M1 | Admin contract (two slices), HTTP pipeline, audit; two days spill into Week 4 (§1) | PBE-007, PBE-066, PBE-008, PBE-010 | Platform only |
| 4 | M1 | Redis, queues, guards, outbox start | PBE-009, PBE-012, PBE-011 (1/2) | Platform only |
| 5 | M1 | Sign-up and sign-in API, portal client | PBE-011 (2/2), PBE-013, PBE-014, PFE-002 (1/2) | Platform only |
| 6 | M1 | MFA, portal shell and sign-up pages | PFE-002 (2/2), PBE-015, PFE-003, PFE-005 | Platform only |
| 7 | M1 (checkpoint M1a) | Identity complete, tenant reads | PBE-016, PFE-006, PFE-007, PBE-017 | Platform only |
| 8 | M1 | Create OTA, dispatch, API keys | PBE-018, PBE-019, PBE-021 | Platform only |
| 9 | M1 | Office pool, post-steps, reconciler start | PBE-020, PBE-022, PBE-023 (1/2) | Platform only |
| 10 | M1 | Portal wizard and setup page | PBE-023 (2/2), PFE-004, PFE-008, PFE-009, PBE-024 | **Overlap:** the OTA provisioning worker (OF-11) must be built in this calendar window (roadmap inserts its OTA days around Weeks 10–11) |
| 11 | M1 | Team, reads, OTA dashboard, keys page | PBE-025, PBE-026, PBE-027, PFE-010, PFE-011 | **Overlap:** as Week 10 |
| 12 | M1 (checkpoint M1b) | Real provisioning, e2e harness | PFE-012, PFE-013, PBE-034, PBE-035, PFE-014 | Gate: OF-11 merged before PBE-035 |
| 13 | M1 (checkpoint M1c) | Portal journeys, admin sign-in | PFE-015, PBE-028, PAD-002 | Platform only |
| 14 | M1 | Admin tenants, lifecycle, jobs | PBE-029, PBE-030, PBE-031, PAD-003, PAD-004 (1/2) | Platform only |
| 15 | M1 | Admin pages, accounts and audit API | PAD-004 (2/2), PAD-005, PAD-006, PBE-032 | Platform only |
| 16 | M1 (checkpoint M1d) | Plans, pool, accounts pages, admin journeys | PBE-033, PAD-007, PAD-008, PAD-009, PAD-010 | Platform only |
| 17 | M1 exit | Shift absorbed, buffer, deploy, M1 demo | — (two days absorb the shift of Weeks 3–16, three days buffer) | Platform only |
| 18 | M2 | Cross-backend proof | PBE-036, PAD-011 | **Split week** inside OTA M2: 1.5 platform days, 3.5 OTA days; needs OF-01 |
| 19 | M3 | Statement descriptor | PBE-037, PBE-038, PFE-016 | **Split week** inside OTA M3: 1.5 platform days, 3.5 OTA days |
| 20 | M4 | Console SSO, Amadeus settings | PBE-039, PBE-040, PFE-017, PFE-018, PFE-019 | **Split week** inside OTA M4: 4 platform days, 1 OTA day; needs OF-09 |
| 21 | M5 | M5 contracts, Stripe inbox | PBE-041, PBE-042, PBE-043 | **Overlap:** OTA M5 (OF-12) runs in the same calendar months |
| 22 | M5 | Checkout and billing events | PBE-044, PBE-045, PBE-046 | Overlap with OTA M5 |
| 23 | M5 | Billing schedules, admin billing, billing UI | PBE-047, PBE-048, PFE-020, PFE-021, PAD-012 | Overlap with OTA M5 |
| 24 | M5 | Custom domains, credential framework | PBE-049, PBE-050, PBE-051, PFE-022, PBE-052 | Overlap with OTA M5 |
| 25 | M5 | Own Amadeus, live offices, payout accounts | PBE-053, PBE-054, PFE-023, PAD-014, PBE-058 | Overlap with OTA M5 (releasing-office rule) |
| 26 | M5 | Stripe Connect and API keys | PBE-055, PBE-056, PBE-057, PFE-024 (1/2) | Overlap with OTA M5 (Connect webhooks) |
| 27 | M5 | Settlements | PFE-024 (2/2), PBE-059, PBE-060 | Overlap with OTA M5 |
| 28 | M5 | Settlement UI, go-live | PFE-025, PAD-013, PBE-061, PFE-026 | Overlap with OTA M5 (live environment) |
| 29 | M5 exit | M5 journeys, buffer | PFE-027, PAD-015 | OTA M5 must be done before switches go on |
| 30 | M6 | Security review, performance, runbooks | PBE-062, PBE-063, PBE-065, PFE-028 (1/2) | **Overlap:** shared hardening (OTA M6, X-029 … X-032) |
| 30a | M6 | Security review follow-ups: tokens, dependencies, zod | PBE-067, PBE-068, PBE-069, PFE-029, PAD-017, PBE-071 (1/2) | Shared hardening with OTA M6; PBE-069 needs OBE-094 (the root multer override) |
| 30b | M6 | Security review follow-ups: MFA for live OTAs, test tooling | PBE-071 (2/2), PFE-030, PBE-070 | Shared hardening with OTA M6 (PBE-070 upgrades the test tooling of both groups) |
| 30c | M6 | `secrets:rewrap` for the master-key rotation; the breached-password list | PBE-072, PBE-073 | **Split week** (2 platform days) with OTA Week 39c and X-041 (added 2026-11-11; roadmap C78) |
| 30d | M6 | The official Amadeus hosts in production | PBE-074 | **Split week** (1 platform day) with OTA Week 39d (added 2026-11-11, second set; roadmap C79) |
| 30e | M6 | Velexis's production demo OTA with its reserved key; since 2026-11-15 the approved terms of service and privacy notice | PBE-075, PFE-031 | **Split week** (1½ platform days and 1 day of buffer; 1 platform day and 1½ days of buffer until PFE-031 of 2026-11-15) with OTA Week 39e (added 2026-11-13; roadmap C80) |
| 30f | M0 and M6 | Node.js 24: host names whose punycode labels do not decode refused (before the switch); the platform API and worker measured on Node.js 24 (after it) | PBE-077, PBE-076 | **Split week** (1½ platform days) in the roadmap's Node.js 24 block: PBE-077 in C81, before the switch X-048 (C82), and PBE-076 in C83, with OTA Week 39f (added 2026-11-16) |
| 31 | M6 exit | E2E suites, launch (since 2026-11-25 M6's exit only: the launch follows M7, §6) | PFE-028 (2/2), PAD-016 (PBE-064 runs after the launch) | Shared launch week |
| M7 (§6) | M7 | Since 2026-11-25, by phase: registry, switches, Velexis accounts, wallet and Suppliers page (F); Velexis's rules (J); reconciliation (K); the security review of the supply modules (L); then M7's buffer and the launch | 35 tasks, 42 days (§6) | The phases' weeks hold the foundation's and the OTA's M7 days too (roadmap C87–C133) |
| M8 (§6) | M8 | Since 2026-11-25, after the launch: an OTA's own supplier accounts | 6 tasks, 6 days (§6) | Beside the OTA's M8 tasks (roadmap C134–C139) |

```mermaid
timeline
  title Platform weeks (combined calendar in roadmap.md)
  section Platform-led
    Weeks 1-2 : M0 scaffolds : migration 0002 : first contracts
    Weeks 3-9 : M1 backend core : identity : create OTA and provisioning
    Weeks 10-12 : M1 portal : real provisioning (OTA OF-11 overlap)
    Weeks 13-17 : M1 portal journeys : admin : M1 exit
  section Split weeks inside OTA milestones
    Week 18 : M2 cross-backend proof
    Week 19 : M3 statement descriptor
    Week 20 : M4 console SSO
  section Platform-led again
    Weeks 21-29 : M5 billing : domains : Amadeus : payments : settlements : go-live
  section Shared
    Weeks 30-31 : M6 hardening (Week 30) : security review follow-ups (Weeks 30a and 30b) : secrets#58;rewrap and the breached list (Week 30c) : the Amadeus hosts (Week 30d) : the demo OTA and the final terms (Week 30e) : Node.js 24 (Week 30f, in the Node.js 24 block) : M6 exit (Week 31)
  section Multi-supplier, by phase (since 2026-11-25)
    M7 phases F, J, K and L : registry, switches, accounts and the Suppliers page : Velexis rules : reconciliation : security review : buffer and launch
    M8 after the launch : own supplier accounts
```

## 3. Weeks 1 and 2, day by day

### Week 1 — M0 scaffolds, then the first M1 data and contracts

**Before Monday:** foundation tasks `X-001` to `X-016` are merged: config, logger, crypto, api-types, errors, db, migration runner, baselines, tenant runner, codegen, `@velexis/testing` and local setup. `pnpm db:migrate` works locally.

| Day | Work | Done when |
|---|---|---|
| Monday | **PBE-001** (M): package, three entry points, `config.ts`, health module, integration test; the `ref:load` shortcut for `pnpm db:seed:reference` | `pnpm --filter @velexis/platform-backend build` and `test:int` pass; `/health/ready` answers 503 with Redis stopped |
| Tuesday | **PFE-001** (M): portal package, Tailwind, shadcn/ui, config, health routes | `.next/standalone` builds; health tests pass |
| Wednesday | Morning **PAD-001** (S): admin package with `noindex`. Afternoon: **M0 check**, run `deploy/scripts/pack-release.sh` locally and confirm the three apps are in the release; start **PBE-004** (queue names, message schemas) | Release contains `dist/main.js`, `dist/worker.js`, `dist/cli.js` and both standalone outputs |
| Thursday | Morning: finish **PBE-004** (fixtures, `validateJob`, type tests). Afternoon: start **PBE-002**, concatenate the three SQL blocks into `0002_add_mvp_platform_deltas.sql` | `pnpm --filter @velexis/api-types test` passes |
| Friday | Morning: finish **PBE-002** (contract parity test, upgrade test, `pnpm db:codegen`). Afternoon: **demo** and half a day of buffer | `pnpm db:migrate` applies `0002`; the generated types contain the new tables |

**Deliverables:** three scaffolded apps (M0 done for the platform), job message contracts, migration `0002` with generated types.
**Demo:** the three apps start and answer health checks; `psql` shows the `0002` ledger row and the 11 new tables; a fixture message validates and a tampered one fails.

### Week 2 — M1 data proven and the first contract slices

| Day | Work | Done when |
|---|---|---|
| Monday | **PBE-003** (M): builders for platform rows, one test per constraint of `0002`, the privilege matrix for the three roles | Every constraint test asserts its constraint name; the OTA role cannot read settlements |
| Tuesday | **PBE-005** (L, day 1): document skeleton, components, error envelope, `x-error-catalogue` | `pnpm contracts:lint` passes with the catalogue |
| Wednesday | **PBE-005** (L, day 2): the 24 identity, plan, internal and health operations with `x-scope` and the other `x-` flags; regenerate types and errors | `PlatformErrorCode` and the operations index are generated and stable |
| Thursday | **PBE-006** (L, day 1): tenant and lifecycle operations, team operations | Lint clean |
| Friday | **PBE-006** (L, day 2): API keys and the M1 reads; regenerate. Afternoon: **demo** | 27 more operations in the index; no secret or ciphertext field in any response |

**Deliverables:** `0002` proven by tests; the platform OpenAPI document with 51 operations; generated `@velexis/api-types/platform` and platform error codes.
**Demo:** browse the document in Redocly's preview; show the generated `paths` for `createTenant` and the error codes used by the portal.

## 4. Weeks 3 to 31

Each week lists its goal, the tasks in order with their days, the deliverables, the Friday demo and the overlap with OTA work.

### Week 3 — M1: admin contract, HTTP pipeline, audit

- **Tasks:** PBE-007 (2 days), PBE-066 (2 days), PBE-008 (first day). PBE-008's second day and PBE-010 (1 day) run on Monday and Tuesday of Week 4, and every later M1 week starts two days late until Week 17 absorbs it (§1).
- **Deliverables:** the M1 contract complete (98 operations, the admin part in two slices of 21 and 26); validation interceptor, error filter, ids, `createTestApp()`, the route parity test with every M1 operation pending; `AuditService` and the platform redaction paths.
- **Demo:** a request with an unknown field answers `VALIDATION_FAILED` without echoing the value; the parity test fails when a fake route is added.
- **Overlap:** none.

### Week 4 — M1: Redis, queues, guards, start of the outbox

- **Tasks:** PBE-009 (2 days), PBE-012 (2 days), PBE-011 (first day).
- **Deliverables:** Redis key helpers with TTLs, invalidation publisher after commit, the eight queues and the scheduler registry, idempotency and throttling; token service, all guards, the six milestone switches in config and env templates.
- **Demo:** two identical idempotent requests give one effect; a portal token is refused on an admin test route; a disabled switch answers `FEATURE_DISABLED`.
- **Overlap:** none.

### Week 5 — M1: sign-up and sign-in API, portal client

- **Tasks:** PBE-011 (second day), PBE-013 (1 day), PBE-014 (2 days), PFE-002 (first day).
- **Deliverables:** e-mail outbox with M1 templates and secret purge; sign-up, verification, resend; sign-in, lockout, refresh rotation, sign-out everywhere with `staffdeny`.
- **Demo:** sign up with `curl`, read the e-mail in Mailpit, verify, sign in, lock the account with five wrong passwords.
- **Overlap:** none.

### Week 6 — M1: MFA, portal shell and sign-up pages

- **Tasks:** PFE-002 (second day), PBE-015 (2 days), PFE-003 (1 day), PFE-005 (1 day).
- **Deliverables:** MFA set-up, challenge, recovery codes and step-up; the portal API client, session cookies with single-flight refresh, middleware and CSP; the app shell, shared components; sign-up, check-e-mail, verify-email handler, verify-pending page.
- **Demo:** sign up in the browser and verify through the Mailpit link.
- **Overlap:** none.

### Week 7 — M1 checkpoint M1a: identity complete, tenant reads

- **Tasks:** PBE-016 (1 day), PFE-006 (1 day), PFE-007 (1 day), PBE-017 (2 days).
- **Deliverables:** password reset and change, profile and sessions; sign-in with MFA, reset and sign-out pages; account and security pages with QR set-up; tenant key rules, `TenantRoleGuard`, tenant reads and update, plans and subscription reads.
- **Demo (M1a):** the full identity journey in the browser: sign up, verify, enable MFA, sign in with TOTP, reset the password, sign out everywhere.
- **Overlap:** none.

### Week 8 — M1: create OTA, dispatch, API keys

- **Tasks:** PBE-018 (2 days), PBE-019 (1 day), PBE-021 (2 days).
- **Deliverables:** `createTenant` in one idempotent transaction with the sub-domain and the queued job; dispatch with the gate and attempt-suffixed BullMQ ids; the fake OTA worker; the API key generator, rules, endpoints and usage flush.
- **Demo:** create an OTA with `curl` and see the `tenant.provision` message (validated) on `ota-tenant-ops`; create, roll and revoke a key and see the `api_key` invalidation.
- **Overlap:** none.

### Week 9 — M1: office pool, post-steps, reconciler start

- **Tasks:** PBE-020 (2 days), PBE-022 (2 days), PBE-023 (first day).
- **Deliverables:** Velexis Amadeus accounts verified against the stub, the office pool and assignment; the tenant-events consumer and the six post-steps; failure handling of `tenant.provision_failed`.
- **Demo:** with the fake worker, a new OTA becomes `active` with a test office, a Velexis test payment connection and two keys; with an empty pool it is still active and ops get an e-mail.
- **Overlap:** none.

### Week 10 — M1: portal wizard and setup page

- **Tasks:** PBE-023 (second day), PFE-004 (½ day), PFE-008 (2 days), PFE-009 (1 day), PBE-024 (½ day).
- **Deliverables:** the reconciler, owner retry and one-time key reveal; landing, pricing and legal pages; the dashboard and create-OTA wizard with live key availability; the setup page with polling, retry and reveal; the onboarding checklist API (PADR-0018).
- **Demo:** create an OTA in the browser and watch it become active (fake worker); reveal the keys once.
- **Overlap:** the OTA provisioning worker (OF-11) is built in this calendar window by the same developer, as scheduled by the roadmap, so that Week 12 can use it.

### Week 11 — M1: team, reads, OTA dashboard, keys page

- **Tasks:** PBE-025 (1 day), PBE-026 (1 day), PBE-027 (1 day), PFE-010 (1 day), PFE-011 (1 day).
- **Deliverables:** members and the role matrix; invitations with seats and e-mail matching; domain and connection reads and the TLS `ask` endpoint; the OTA dashboard with banners, checklist and settings; the API keys page.
- **Demo:** invite a teammate by e-mail, accept in a second browser, change the role; `curl 127.0.0.1:3100/internal/tls/ask?domain=acme.ota.example.com` answers 200.
- **Overlap:** as Week 10 (OF-11).

### Week 12 — M1 checkpoint M1b: real provisioning and the end-to-end harness

- **Tasks:** PFE-012 (1 day), PFE-013 (1 day), PBE-034 (1 day), PBE-035 (1 day: the cross-backend harness, the provisioning test and the CI step after `Build`), PFE-014 (1 day).
- **Deliverables:** team and invitation pages; read-only domains, Amadeus, payments and billing pages; daily purge and `dev:seed`; the cross-backend provisioning test in CI; `tools/e2e` with the smoke spec and the nightly workflow.
- **Demo (M1b):** an OTA created in the portal becomes active through the **real** OTA worker; `psql` shows `tenant_acme` with the same migrations as the platform mirror.
- **Overlap:** gate of PBE-035, OF-11 merged. If it is late, do Week 13's PBE-028 and PAD-002 first and come back to PBE-035.

### Week 13 — M1 checkpoint M1c: portal journeys and admin sign-in

- **Tasks:** PFE-015 (2 days), PBE-028 (1 day), PAD-002 (2 days).
- **Deliverables:** the four portal journeys green in the `e2e` workflow; admin sign-in with TOTP, refresh within the admin audience, `admin:grant` and `admin:reset-mfa`; the admin API client, session and sign-in pages.
- **Demo (M1c):** the portal journey end to end in Playwright's trace viewer; an admin signs in with TOTP.
- **Overlap:** none.

### Week 14 — M1: admin tenants, lifecycle and jobs

- **Tasks:** PBE-029 (1 day), PBE-030 (1 day), PBE-031 (1 day), PAD-003 (1 day), PAD-004 (first day).
- **Deliverables:** admin dashboard and tenant views; suspend, resume, migrate and connection status, with the event handling; jobs and queue inspection; the admin shell with reason and step-up dialogs.
- **Demo:** suspend a tenant with `curl` as an admin and see the `tenant.suspend` message and the owner e-mail.
- **Overlap:** none.

### Week 15 — M1: admin pages, accounts and audit API

- **Tasks:** PAD-004 (second day), PAD-005 (1 day), PAD-006 (1 day), PBE-032 (2 days).
- **Deliverables:** dashboard, tenant list and detail; tenant actions; jobs and queues pages; accounts support, platform admins, audit search and CSV export.
- **Demo:** in the admin, find Acme by its owner's e-mail, suspend and resume it, retry a failed job.
- **Overlap:** none.

### Week 16 — M1 checkpoint M1d: plans, pool and accounts pages, admin journeys

- **Tasks:** PBE-033 (1 day), PAD-007 (1 day), PAD-008 (1 day), PAD-009 (1 day), PAD-010 (1 day).
- **Deliverables:** admin plans and manual subscriptions; Amadeus accounts and pool pages; plans and subscriptions pages; accounts, admins and audit pages; the four admin journeys.
- **Demo (M1d):** add offices in bulk and assign one to a pending tenant; filter the audit log and download it.
- **Overlap:** none.

### Week 17 — M1 exit: buffer, deploy and demo

- **Work:** the first two days finish the work shifted from Weeks 3–16 (§1); then catch up on any slipped task; run the full M1 exit list of [`implementation-plan.md`](implementation-plan.md#m1--platform-core); deploy the release to the VM with the Deploy workflow; grant the first admin with `node dist/cli.js admin:grant`; check the backups (X-024).
- **Demo:** the M1 demo script of the implementation plan, on the real hosts `https://platform.example.com` and `https://admin.platform.example.com`.
- **Overlap:** none. After this week the roadmap moves to OTA M2 for several weeks.

### Week 18 — M2: cross-backend proof (split week)

- **Tasks:** PBE-036 (1 day), PAD-011 (½ day). The other 3.5 days of the calendar week belong to OTA M2.
- **Deliverables:** the invalidation coverage test; a portal key accepted and then refused by the OTA API; a suspension visible on the storefront.
- **Demo:** `curl https://api.ota.example.com/v1/storefront` with a new key, revoke, repeat; the storefront follows a suspension.
- **Overlap:** inside OTA M2; needs OF-01 (tenancy and storefront).

### Week 19 — M3: statement descriptor (split week)

- **Tasks:** PBE-037 (½ day), PBE-038 (½ day), PFE-016 (½ day). The other 3.5 days belong to OTA M3.
- **Deliverables:** the M3–M4 contract slice; the descriptor update API and form.
- **Demo:** edit the suffix; an OTA test payment shows it in the Stripe test dashboard.
- **Overlap:** inside OTA M3 (Stripe gateway reads the suffix).

### Week 20 — M4: console SSO and Amadeus settings (split week)

- **Tasks:** PBE-039 (1 day), PBE-040 (½ day), PFE-017 (1 day), PFE-018 (½ day), PFE-019 (1 day). One day belongs to OTA M4.
- **Deliverables:** the one-time console token; Amadeus office settings; the launch handler and console picker; the SSO journey and cross-backend test.
- **Demo:** "Open console" lands on the OTA admin's bookings page of the right OTA; a reused token fails.
- **Overlap:** inside OTA M4; needs OF-09 (OTA admin `/sso` and the `portal_token` grant).

### Week 21 — M5: contracts and the Stripe inbox

- **Tasks:** PBE-041 (2 days), PBE-042 (1 day), PBE-043 (2 days).
- **Deliverables:** the M5 contract (43 operations, pending list updated); Stripe client, signature guard, inbox, billing webhook receiver, event processor skeleton and sweep.
- **Demo:** `stripe listen --forward-to localhost:3100/webhooks/stripe/billing` and `stripe trigger checkout.session.completed`: the event is stored once even when resent.
- **Overlap:** OTA M5 work (OF-12) shares these calendar months; the roadmap alternates them.

### Week 22 — M5: Checkout and billing events

- **Tasks:** PBE-044 (2 days), PBE-045 (2 days), PBE-046 (1 day).
- **Deliverables:** Stripe customers, Checkout on create OTA, Checkout for existing tenants, Customer Portal; event processing with re-fetch and status rules; invoices.
- **Demo:** with switches on, create an OTA, pay on Stripe Checkout (test card), see provisioning start on the webhook; mark the subscription `unpaid` in Stripe and see the tenant suspended for billing.
- **Overlap:** OTA M5.

### Week 23 — M5: billing schedules, admin billing and billing screens

- **Tasks:** PBE-047 (1 day), PBE-048 (1 day), PFE-020 (1 day), PFE-021 (1 day), PAD-012 (1 day).
- **Deliverables:** abandoned-Checkout and manual-trial schedulers; price links and checks, resync, Stripe events admin; wizard plan step and Checkout hand-off; billing page actions and invoices; admin billing pages.
- **Demo (billing part):** the full billing story in the browser, including the Customer Portal and a reprocessed failed event in the admin.
- **Overlap:** OTA M5.

### Week 24 — M5: custom domains and the credential framework

- **Tasks:** PBE-049 (1 day), PBE-050 (1 day), PBE-051 (1 day), PFE-022 (1 day), PBE-052 (1 day).
- **Deliverables:** host name rules, add, primary and removal; DNS verification and check now; TLS probe, three-strike re-check and admin domain endpoints; the domains page; credential submissions.
- **Demo (domains part):** add a domain, see the records, verify it with a real test domain and Let's Encrypt staging on a scratch host.
- **Overlap:** OTA M5 (custom domain resolution).

### Week 25 — M5: own Amadeus credentials, live offices, payout accounts

- **Tasks:** PBE-053 (1 day), PBE-054 (1 day), PFE-023 (1 day), PAD-014 (1 day), PBE-058 (1 day).
- **Deliverables:** own credentials applied with re-encryption and the office set `releasing`; live office requests and release; the portal Amadeus self-service; the admin domains page and live office workflow; payout accounts with admin review and reveal.
- **Demo (Amadeus part):** submit own credentials against the stub, see them applied; request a live office and assign it in the admin.
- **Overlap:** OTA M5 (credential resolver with the releasing-office rule).

### Week 26 — M5: Stripe Connect and API-key connections

- **Tasks:** PBE-055 (2 days), PBE-056 (1 day), PBE-057 (1 day), PFE-024 (first day).
- **Deliverables:** Connect Standard OAuth; Connect account events; API-key connections and the return to Velexis payments.
- **Demo:** connect a Stripe test account through OAuth and deauthorise it from the Stripe dashboard: the connection becomes disabled and the owner gets an e-mail.
- **Overlap:** OTA M5 (Connect and per-connection payment webhooks).

### Week 27 — M5: settlements

- **Tasks:** PFE-024 (second day), PBE-059 (2 days), PBE-060 (2 days).
- **Deliverables:** the payments page with Connect, API keys and switch-back; settlement generation from balance transactions; the review workflow and portal statements.
- **Demo:** generate a draft from Stripe test-mode balance transactions, approve and mark it paid with step-ups; the owner sees the statement and its CSV.
- **Overlap:** OTA M5.

### Week 28 — M5: settlement screens and go-live

- **Tasks:** PFE-025 (1 day), PAD-013 (2 days), PBE-061 (1 day), PFE-026 (1 day).
- **Deliverables:** payout account and settlements pages in the portal; settlements and payout pages in the admin; go-live with live keys; the go-live page.
- **Demo (go-live part):** the go-live page lists what is missing, then the switch succeeds and the storefront serves live within 60 seconds.
- **Overlap:** OTA M5 (live storefront environment).

### Week 29 — M5 exit: journeys and buffer

- **Tasks:** PFE-027 (1 day), PAD-015 (1 day); 3 days of buffer.
- **Work in the buffer:** the M5 exit list (empty pending list, every switch tested on and off, the nightly `portal-stripe` run), and a rehearsal of turning the switches on in production, one at a time, as their outside steps complete.
- **Demo:** the M5 demo script of the implementation plan.
- **Overlap:** the OTA M5 work must be merged before any switch is turned on in production.

### Week 30 — M6: security review, performance, runbooks

- **Tasks:** PBE-062 (2 days), PBE-063 (1 day), PBE-065 (½ day), PFE-028 (1½ days).
- **Deliverables:** `platform/docs/security-review.md` with the auth matrix, rate-limit tests and the secret scan; `platform/docs/performance.md`; the launch checklist and operations runbook; most of the portal end-to-end suite.
- **Demo:** the security review findings (each with a task id or "none") and the performance table against the VM budget.
- **Overlap:** shared hardening with OTA M6 and the foundation tasks X-029 … X-032.

*Note (2026-11-06, FIX-W45-PLATFORM, lead decision 9(a)).* The security review of Week 30 found work that the first plan did not hold: eight M6 tasks of 9.5 days in all, PBE-067 … PBE-071, PFE-029, PFE-030 and PAD-017 ([`implementation-plan.md`](implementation-plan.md#m6--hardening--launch), the M6 note of 2026-11-05). They take two weeks inserted after Week 30, numbered 30a and 30b so that Weeks 1–31 keep the numbers the roadmap's calendar and [ADR-0025](../../../docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 2 map (Week 31 stays the launch week). The roadmap's calendar ([`../../../docs/mvp/plans/roadmap.md`](../../../docs/mvp/plans/roadmap.md), C71–C76) does not place the two weeks yet: moving its M6 weeks is a re-baseline with a dated reason under ADR-0025 item 6, the owner's to make. *2026-11-06 (lead decision (11g), FIX-W46-SHARED):* the owner made that re-baseline: the roadmap's calendar places Weeks 30a and 30b in C75–C76, after the OTA's follow-up Week 39a (C74), whose OBE-094 PBE-069 needs, and before the launch block, now C77–C79 (roadmap §1.3 and §4.5). The plan therefore holds 118 tasks of 147.5 days (M6 17) in 33 weeks, and the buffer grows by the ½ day left in Week 30b to 10.5 days (§1, §5). The same check corrected §1's split weeks from 7.5 to 7 platform days (Weeks 18–20 hold 1.5, 1.5 and 4). The order follows the findings: the medium token finding first, then the production dependency advisories, then the MFA rule with its portal gate, and the test tooling last, so that every suite already written runs on the new tooling before the launch week.

### Week 30a — M6: security review follow-ups, tokens and dependencies (added 2026-11-06)

- **Tasks:** PBE-067 (1 day), PBE-068 (½ day), PBE-069 (½ day), PFE-029 (1 day), PAD-017 (½ day), PBE-071 (first 1½ days).
- **Deliverables:** the portal tokens of disabled and deleted accounts refused at once (F-1); nodemailer 10 in the platform backend (F-2); the multer override confirmed and no multipart route in the platform API (F-3); zod 4 in the portal and the platform admin, with every list a server action parses bounded before its items (F-4); the start of the MFA rule for the owners and admins of live OTAs ([PADR-0008](../adr/0008-email-verification-and-mfa-policy.md) revision of 2026-11-05).
- **Demo:** a disabled owner's unexpired portal token answers `401 UNAUTHENTICATED`; `pnpm audit --prod` lists no high advisory.
- **Overlap:** shared hardening with OTA M6; PBE-069 needs OBE-094 (the root `multer` override).

### Week 30b — M6: security review follow-ups, MFA for live OTAs and the test tooling (added 2026-11-06)

- **Tasks:** PBE-071 (last ½ day), PFE-030 (2 days), PBE-070 (2 days); ½ day of buffer.
- **Deliverables:** `403 MFA_REQUIRED` for an owner or admin of a live OTA without MFA on every portal operation but the enrolment ones, and the portal's enrolment page before any other page; the test and contract tooling past its critical and high advisories (F-5), with every suite green on the new versions.
- **Demo:** an admin of a live OTA without MFA signs in, sees only the enrolment page, enrols and reaches the page asked for; an agent of the same OTA is never asked.
- **Overlap:** shared hardening with OTA M6 (PBE-070 upgrades the test tooling of both groups).

*Note (2026-11-11, lead decisions (15a) and (15m), FIX-W48-SHARED).* PBE-072 (M, 1 day: the platform backend's `secrets:rewrap`, ADR-0010 item 3, without which a master-key rotation can never remove the old key; [`../runbooks/platform-operations.md`](../runbooks/platform-operations.md) §8) joins M6. It takes a split Week 30c inserted after Week 30b, so that Weeks 1–31 keep their numbers (Week 31 stays the launch week), with ½ day of buffer; the roadmap's re-baseline of 2026-11-11 puts Week 30c in C78 beside the OTA's Week 39c (OBE-100, the OTA's command) and X-041 ([`../../../docs/mvp/plans/roadmap.md`](../../../docs/mvp/plans/roadmap.md) §1.3). The plan therefore holds 119 tasks of 148.5 days (M6 18) in 34 weeks, with 11 days of buffer (§1, §5).

*Note (2026-11-11, lead decisions (17b) and (17k), approved by the owner; FIX-W49-SHARED).* PBE-073 (M, 1 day: portal passwords checked against the rule-meeting entries of a public list of about a million breached passwords) and PBE-074 (M, 1 day: with `APP_ENV=production`, no Velexis Amadeus account outside the official Amadeus hosts) join M6 ([`implementation-plan.md`](implementation-plan.md#m6--hardening--launch), the M6 note of the same day). PBE-073 takes Week 30c's ½ day of buffer and the ½ day of buffer of the OTA's Week 39c, which shares the calendar week C78, so Week 30c holds 2 days; PBE-074 takes a new split Week 30d, inserted after Week 30c so that Weeks 1–31 keep their numbers, beside the OTA's new Week 39d in C79 ([`../../../docs/mvp/plans/roadmap.md`](../../../docs/mvp/plans/roadmap.md) §1.3, the second re-baseline of 2026-11-11). The plan therefore holds 121 tasks of 150.5 days (M6 20) in 35 weeks, with 10.5 days of buffer (§1, §5).

*Note (2026-11-13, lead decisions (20a) and (20r), approved by the owner; FIX-W51-SHARED).* PBE-075 (M, 1 day: a platform command creates Velexis's production demo OTA with the reserved key `demo`, through `createTenant`'s own transaction and out of billing) joins M6 ([`implementation-plan.md`](implementation-plan.md#m6--hardening--launch), the M6 note of the same day). The launch block cannot hold it, so it takes a new split Week 30e, inserted after Week 30d so that Weeks 1–31 keep their numbers, beside the OTA's new Week 39e (SDK-017, OFE-032) in C80, with 1½ days of buffer ([`../../../docs/mvp/plans/roadmap.md`](../../../docs/mvp/plans/roadmap.md) §1.3, the re-baseline of 2026-11-13). The plan therefore holds 122 tasks of 151.5 days (M6 21) in 36 weeks, with 12 days of buffer (§1, §5).

*Note (2026-11-15, lead decision (23n), approved by the owner; FIX-W54-DOCS).* PFE-031 (S, ½ day: the product owner's approved terms of service and privacy notice replace the portal's placeholder text, under a new `termsVersion` that sign-up sends) joins M6 ([`implementation-plan.md`](implementation-plan.md#m6--hardening--launch), the M6 note of the same day). It takes ½ day of Week 30e's 1½ days of buffer, after nothing but PFE-004 (M1); it waits for the approved text, a human step of the product owner with legal counsel ([`../runbooks/launch-checklist.md`](../runbooks/launch-checklist.md) §5). The calendar does not change ([`../../../docs/mvp/plans/roadmap.md`](../../../docs/mvp/plans/roadmap.md) §1.3, note of 2026-11-15). The plan therefore holds 123 tasks of 152 days (M6 21.5) in 36 weeks, with 11.5 days of buffer (§1, §5).

*Note (2026-11-16, lead decisions (25a) and (25n), approved by the owner; FIX-W56-PLAN).* Two platform tasks of the move to Node.js 24 ([ADR-0029](../../../docs/mvp/adr/0029-nodejs-24-runtime.md)) join the plan ([`implementation-plan.md`](implementation-plan.md#m6--hardening--launch), the notes of the same day under M0 and M6): PBE-077 (S, ½ day: custom domains and API-key origins refuse host names whose punycode labels do not decode, on Node 22 and 24; M0 tag, so that agents take it before the switch, after PBE-021 of Week 8 and PBE-049 of Week 24) and PBE-076 (M, 1 day: the platform API and worker measured on Node.js 24 against Node 22 and the VM budget, with their share of time in garbage collection; after PBE-063 of Week 30 and the switch X-048). They take a split Week 30f, inserted after Week 30e so that Weeks 1–31 keep their numbers; it sits in the roadmap's Node.js 24 block, PBE-077 in C81 and PBE-076 in C83, beside the foundation's tasks and the OTA's Week 39f ([`../../../docs/mvp/plans/roadmap.md`](../../../docs/mvp/plans/roadmap.md) §1.3, re-baseline of 2026-11-16). The plan therefore holds 125 tasks of 153.5 days (M0 3, M6 22.5) in 37 weeks, with 11.5 days of buffer (§1, §5).

### Week 30c — M6: secrets:rewrap and the breached-password list (added 2026-11-11, split week)

- **Tasks:** PBE-072 (1 day), PBE-073 (1 day, since the second re-baseline of 2026-11-11, in what was the week's ½ day of buffer and the ½ day of buffer of OTA Week 39c).
- **Deliverables:** `node dist/cli.js secrets:rewrap` in the platform backend: every platform ciphertext moved to the current master key, with a dry run and the counts per key before and after; portal passwords checked against the rule-meeting entries of a public list of about a million breached passwords (PBE-073).
- **Demo:** a master-key rotation on the local stack, both backends' commands down to no value under the old key ([`master-key-rotation.md`](../../../docs/mvp/runbooks/master-key-rotation.md) §5); a rule-meeting breached password refused at sign-up.
- **Overlap:** shares its calendar week (roadmap C78) with OTA Week 39c (OBE-100) and X-041.

### Week 30d — M6: the official Amadeus hosts in production (added 2026-11-11, second set, split week)

- **Tasks:** PBE-074 (1 day).
- **Deliverables:** with `APP_ENV=production` a Velexis Amadeus account accepts only the official Amadeus host of its environment, as the outbound allow-list does.
- **Demo:** an account on another host refused with `APP_ENV=production`, and the platform admin's field error.
- **Overlap:** shares its calendar week (roadmap C79) with OTA Week 39d (SDK-016, OBE-102, OFE-031).

### Week 30e — M6: Velexis's production demo OTA (added 2026-11-13, split week)

- **Tasks:** PBE-075 (1 day); since 2026-11-15 PFE-031 (½ day, in what was ½ day of the week's buffer; it starts when the product owner hands over the approved text); 1 day of buffer.
- **Deliverables:** a platform command that creates the demo OTA with the reserved key `demo` for an existing portal account with MFA, through `createTenant`'s own transaction and with the portal path's audit rows and one naming the command, kept out of billing; the portal and `createTenant` still answer `409 TENANT_KEY_UNAVAILABLE` for `demo`. The platform launch checklist's demo OTA item runs it ([`../runbooks/launch-checklist.md`](../runbooks/launch-checklist.md) §6). Since 2026-11-15: the product owner's approved terms of service and privacy notice on `/legal/terms` and `/legal/privacy` under a new `termsVersion` that sign-up sends (PFE-031; the launch checklist's §5 item).
- **Demo:** the command creates `demo` with `APP_ENV=production` on the local stack and the OTA is provisioned, while creating an OTA with the key `demo` through the portal is still refused; the legal pages without placeholder text, and a sign-up that sends the new version (PFE-031).
- **Overlap:** shares its calendar week (roadmap C80) with OTA Week 39e (SDK-017, OFE-032 and, since 2026-11-15, SDK-018).

### Week 30f — Node.js 24: punycode labels, then the platform measured on Node 24 (added 2026-11-16, split week)

- **Tasks:** PBE-077 (½ day, M0 tag, before the switch X-048), PBE-076 (1 day, after X-048 and PBE-063).
- **Deliverables:** one exported check that every `xn--` label of a host name decodes and encodes back to itself, used by the custom-domain rules and the API-key origin rules, with the same results on Node 22 and 24 (PBE-077); the platform API's and worker's figures on Node.js 24 beside Node 22's, from one build and the units' flags, with their share of time in garbage collection, in [`../performance.md`](../performance.md) (PBE-076).
- **Demo:** `xn--zz.example.com` refused as a custom domain on both runtimes; both runtimes' p95 and peak RSS side by side.
- **Overlap:** the roadmap's Node.js 24 block: PBE-077 in C81 with X-046 and X-047, PBE-076 in C83 with OTA Week 39f (OBE-103, SDK-019 and, since 2026-11-18, OBE-104) and X-029 and X-032.

### Week 31 — M6 exit: suites, switch removal and launch

- **Tasks:** PFE-028 (last ½ day), PAD-016 (1 day); 3½ days of buffer for launch. PBE-064 (1 day) is not in this week: the switches stay off until their outside approvals, so it runs after the launch, in the first release after all six have been on in production for one release ([ADR-0025](../../../docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 4).
- **Deliverables:** three green nightly runs of the portal and admin projects; the launch checklist completed with the developer; PBE-064 scheduled after the launch.
- **Demo:** launch.
- **Overlap:** shared launch week with the OTA group.

*Note (2026-11-25, the owner's decision (43a) of 2026-11-25, [ADR-0030](../../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 19; [ADR-0025](../../../docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 3, note of 2026-11-25).* The launch waits for M7, the multi-supplier engine. Week 31 stays M6's exit week, with its tasks and its 3½ days of buffer, and ends with M6's go/no-go; its demo is that go/no-go, and the launch moves to the end of M7 (§6; in the roadmap's example calendar C133, 13 July 2029). `FEATURE_OWN_AMADEUS` stays off at launch, because the functionality for an OTA's own Amadeus account comes after the launch (ADR-0030 item 21). So PBE-064 waits for that later release, which the lead reads as M8 ([PADR-0015](../adr/0015-milestone-feature-switches.md), note of 2026-11-25).

## 5. Buffer and re-planning rules

| Rule | Why |
|---|---|
| Buffer is 11.5 days: ½ day in Week 1, 3 days in Week 17 (after absorbing the two-day shift of Weeks 3–16), 3 days in Week 29, ½ day in Week 30b (since 2026-11-06), 1 day in Week 30e (1½ days from 2026-11-13 until PFE-031 took ½ day on 2026-11-15), 3½ days in Week 31 (Week 30c's ½ day, new on 2026-11-11, went to PBE-073 the same day) | Placed at milestone exits, where integration surprises appear |
| A task more than one day late moves the next task of the same epic, never a task of another epic that is on time | Keeps checkpoints demonstrable |
| When a cross-group gate (OF-11, OF-01, OF-09, OF-12) is not met, do the next task without the gate and return to the gated one; never write a fake of the OTA side outside the test doubles of PADR-0017 | Keeps the platform moving without hiding integration risk |
| If a week slips by more than two days, re-plan on Friday: move the lowest-value task of the milestone (for example a non-critical admin page) after the exit demo, never a test or a security step | The exit criteria stay honest |
| Any new work found becomes a task in [`agent-tasks.md`](agent-tasks.md) with an id and a size before it is scheduled here | One source of truth for scope |

## 6. M7 and M8 by phase

*Re-baseline (2026-11-25; [ADR-0025](../../../docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 6; the owner's decisions of 2026-11-25, [ADR-0030](../../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 19 to 25).* The owner decided that M7, the multi-supplier engine, is built before the launch (item 19). The lead reads the later release for an OTA's own Amadeus account (item 21) as milestone M8, after the launch, and splits M7 into the phases A to L (the lead's re-scope, [multi-supplier plan](../../../docs/mvp/plans/multi-supplier-plan.md#0-re-scope-of-2026-11-25) §0). The platform has 35 M7 tasks of 42 days, in four of the twelve phases, and 6 M8 tasks of 6 days ([`implementation-plan.md`](implementation-plan.md#m7--multi-supplier-engine)).

These days get no week numbers. Without agents one developer builds M7 phase by phase, from A to L, and the platform's days of a phase share its calendar weeks with the foundation's and the OTA's days of the same phase. The roadmap's calendar without agents places M7 in C87–C133: 47 weeks from 24 July 2028 to 13 July 2029, with 194 task days and 41 days of buffer; its weeks skip the breaks of 7 to 19 August 2028 and of 25 December 2028 to 6 January 2029 ([roadmap](../../../docs/mvp/plans/roadmap.md) §1.3). Three choices behind that calendar are the lead's: M7 gets the buffer rule of the calendar with agents (task days times 1.2, rounded up to whole weeks) and the two breaks; M7 follows M6's weeks and the launch moves to the end of M7, while in fact M7's tasks start now; M8's weeks come after the launch and are not counted in the calendar's length.

| Phase | Tasks | Days | Calendar weeks | Example dates | In the same weeks |
|---|---|---|---|---|---|
| F. Platform: registry, switches, Velexis accounts, wallet, Suppliers page | PBE-078, PBE-079, PBE-080, PBE-081, PBE-082, PBE-083, PBE-084, PBE-085, PBE-086, PBE-087, PBE-105, PFE-032, PFE-033, PAD-018, PAD-019, PAD-020, PAD-025 | 19 | C97–C102 | 16 Oct 2028 – 24 Nov 2028 | Foundation X-061, X-062, X-075 (4 days); OTA OBE-146, OBE-147 (3 days) |
| J. Rules at the hooks and the platform screen | PBE-088, PBE-089, PAD-021 | 5 | C115–C117 | 5 Mar 2029 – 23 Mar 2029 | OTA OBE-189 … OBE-194 and, since 2026-12-20, OBE-220 (7 days; 6.5 before OBE-220) |
| K. Reconciliation | PBE-090, PBE-091, PBE-092, PBE-093, PBE-094, PBE-095, PBE-096, PBE-097, PBE-098, PBE-099, PBE-100, PAD-022, PAD-023, PAD-024 | 17 | C117–C123 | 19 Mar 2029 – 4 May 2029 | Foundation X-067, X-068 (3 days); OTA OBE-195 … OBE-200, OAD-028 (11 days) |
| L. Proof and launch readiness | PBE-101 | 1 | C123–C125 | 30 Apr 2029 – 18 May 2029 | Foundation X-069 … X-074 (4.5 days); OTA OBE-201 … OBE-206 (4.5 days) |
| **M7** | | **42** | C87–C133 | 24 Jul 2028 – 13 Jul 2029 | Phases A to E and G to I hold no platform task; C125–C133 hold M7's 41 days of buffer and the launch |
| After the launch (M8) | PBE-102, PBE-103, PBE-104, PBE-106, PBE-107, PFE-034 | 6 | C134–C139 | 16 Jul 2029 – 24 Aug 2029 | OTA M8 (15 days) |

Inside a phase the tasks follow their dependencies, in the order of the batch table of the roadmap's M7 section:

- **F (19 days).** PBE-078 first: it starts the remaining critical path. Then PBE-079, PBE-086 and PBE-105; then PBE-080, PBE-081 and PBE-082, which need the foundation's X-061, and PBE-083; then PBE-084, PBE-085 and PAD-019; then PBE-087, PFE-032, PAD-018 and PAD-025; last PFE-033 and PAD-020. The foundation's X-075 and the OTA's OBE-146 and OBE-147 sit between them, and the foundation's X-062 proves the phase last. *Delivered:* the registry with supply sources, supply ids and their history, the switches and stops, the daily limit, Velexis's supplier accounts with the wallet watch, the Suppliers page. *Demo:* switch a supplier off and on with a reason; rotate a supply id and resolve the old one; a wallet reading under the floor stops the source; the Suppliers page of an OTA on Velexis supply names no supplier. *2027-01-01:* PBE-083 is done (wave 99): the PKFare balance gateway, one WalletBalance read whose signature is never logged, tested on the foundation's X-076 documented answer.
- **J (5 days).** After the OTA's OBE-189 (the rule model): PBE-089, then PBE-088 and PAD-021. The OTA's OBE-190, OBE-193 and OBE-194 follow PBE-088. *Delivered:* Velexis's rules on the platform, their read by the OTA backend and the rules screen. *Demo:* a rule switched on in the rules screen skips a supplier in the next search.
- **K (17 days).** PBE-090, PBE-091, PAD-024 and PBE-099 first, and PBE-100 once counsel's text is there. After the foundation's X-067: PBE-092; then PBE-093, PBE-095 and PBE-096; then PBE-094 and PBE-097; then PBE-098, PAD-022 and PAD-023. PBE-098 and PAD-022 also wait for the OTA's OBE-198 and OBE-200, and PAD-022 for OBE-196 and OBE-197. The foundation's X-068 proves the phase last; it needs PBE-100. *Delivered:* the reconciliation role, the ledger, cases, the handoff to one booking, the export, the daily check, statements, alerts and disclosure on request. *Demo:* a role holder takes a case from the OTA side to its outcome; the ledger export; the daily check; a statement matched in three lists. 2026-11-26: counsel answered for Velexis supply, as relayed by the owner (ADR-0030 question 4), but counsel's text is not there yet (ADR-0030 question 19), so PBE-100 still waits for it.
- **L (1 day).** PBE-101 after the foundation's X-062 and X-068. *Delivered:* the security review of the platform supply modules. *Demo:* the review's section, with no open high finding.
- **M8 (6 days, after the launch).** PBE-102, PBE-106 and PBE-107 first; then PBE-103 (after the OTA's OBE-216) and PFE-034; last PBE-104. PBE-106 ships in a release after the one that holds X-075. No M8 task starts before the launch.

Three human steps can hold a task: the limit parts of PBE-082 and PAD-019 wait for the owner's answer to (44a), PBE-100 waits for counsel's approved notice text (43d), and PBE-097 waits for PKFare's statement sample in the fixture set of X-057. 2026-11-26: the owner answered (44a) (ADR-0030 item 27), so the limit parts no longer wait; counsel answered (43d) for Velexis supply, as relayed by the owner, but the notice text is still to come. When one holds, take the next task of the phase and come back to it, as §5 says for a cross-group gate. Weeks 1–31 and their buffer keep their numbers and days; Week 31 stays M6's exit week (its note of 2026-11-25).
