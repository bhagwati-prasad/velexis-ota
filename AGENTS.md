# AGENTS.md: operating manual for AI coding agents

This file tells an AI coding agent how to work in the Velexis repository:

- what to read, and in which order;
- how to pick the next task from the plans;
- how to do it in one branch and one pull request;
- what "done" means;
- the rules that are never broken (contracts first, tests never weakened, no secrets, no card data or tokens in logs, tenant isolation);
- the commands to use.

Humans should read it too. It is the short version of [`docs/mvp/conventions.md`](docs/mvp/conventions.md) and [ADR-0020](docs/mvp/adr/0020-ai-agent-development-workflow.md).

## 1. The project in five lines

Velexis is a multi-tenant OTA platform. A person signs up on the **portal**, subscribes, and gets their own **OTA** (a tenant with its own PostgreSQL schema `tenant_<key>`). The OTA sells **Amadeus Enterprise** flights through a hosted **storefront** and runs operations in the **OTA admin**. There are six components in two groups (`platform/`, `ota/`), a vanilla JS **SDK** (`ota/sdk`), shared packages (`packages/`), and everything runs on **one VM without Docker**.

**Suppliers (the owner's decisions of 2026-11-24, 2026-11-25 and 2026-11-26, not built yet).** [`docs/mvp/decisions.md`](docs/mvp/decisions.md) now says that the OTA sells flights from one or more suppliers (Amadeus Enterprise first, PKFare second), through one ingestion engine with supplier adapters. The code still knows only Amadeus, and this file describes the code. [ADR-0030](docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) says what is decided and what is only proposed. The work is planned in the three task files as milestone **M7** (169 tasks, before the launch: the engine with its adapters, PKFare, the hidden supplier, the Amadeus tools hidden, the rules at the hooks, the daily limit and reconciliation) and milestone **M8** (17 tasks, after the launch: an OTA's own supplier accounts and the contract steps of M7's new columns), from the [multi-supplier plan](docs/mvp/plans/multi-supplier-plan.md) as re-scoped in its section 0. Each block's **Read first** names the record items it builds and which of them are still proposed. 2026-11-27: wave 71 built the first parts: the platform's supplier registry, with PKFare switched off in both environments (PBE-078), and the OTA backend's supplier interface, which nothing uses yet (OBE-110); only Amadeus sells.

Status: **453 of the plans' 549 tasks were done on 2027-01-02**. Every open task of M0–M6 waits on a human step, a nightly run with the Stripe test secrets or the launch; the 176 tasks of M7 run before the launch, except X-073, PKFare's live step, which as the lead reads the owner's decision (44b) of 2026-11-26 is a named launch exception that may stay open after it, and the 17 of M8 run after it; `node tools/plan-lint/plan-lint.mjs` prints the live count (updated 2026-11-26, the owner's decisions of 2026-11-25 and 2026-11-26; the count updated 2026-12-08, after wave 81, which also added OBE-217 to M7; the count updated 2026-12-09, after wave 82, whose records also added OBE-218 to M7; the count updated 2026-12-10, after wave 83, whose records also added OBE-219 to M7; the count updated 2026-12-12, after wave 84, whose records also added SDK-022 to M7; the count updated 2026-12-13, after wave 85, which merged SDK-022 and four fix tasks without a plan block; the count updated 2026-12-15, after wave 86, which merged X-058, X-059 and a fix task without a plan block; the count updated 2026-12-16, after wave 87, which merged OBE-160 and six fix tasks without a plan block; the count updated 2026-12-18, after wave 88, which merged OBE-161, OBE-162, OBE-163 and four fix tasks without a plan block; the count updated 2026-12-18, after wave 89, which merged OBE-165 and a fix task without a plan block; the count updated 2026-12-20, after wave 90, which merged OBE-192, OBE-194 and two fix tasks without a plan block, and whose records of the owner's answer of 2026-12-20 also added OBE-220 to M7; the count updated 2026-12-21, after wave 91, which merged OBE-220 and a fix task without a plan block; the count updated 2026-12-23, after wave 92, which merged OBE-164, X-064's order part, OBE-221, OBE-166, OBE-169, OBE-188 and OBE-167, and whose prep also added X-076 and OBE-221 to M7; the count unchanged on 2026-12-24, after wave 93, which merged four fix tasks without a plan block; the count unchanged on 2026-12-25, after wave 94, which merged four fix tasks without a plan block; the count unchanged on 2026-12-26, after wave 95, which merged four fix tasks without a plan block; the count updated 2026-12-27, when the lead added X-077, the Google Cloud deployment guide, to M0 at the owner's request: 448 of the plans' 548 tasks are done, and X-077 waits for its dependencies' VM steps and is built by id; the count updated 2026-12-28, when X-077 merged outside a wave, `2aeffa5d`; the count updated 2026-12-28, when the lead added X-078, the minimal toy-VM Google Cloud guide, to M0 at the owner's request: 449 of the plans' 549 tasks are done, and X-078 waits for X-020's and X-023's human steps and is built by id; the count updated 2026-12-29, when X-078 merged outside a wave, `de8b8900`; the count updated 2027-01-01, after wave 99, which merged X-076 and PBE-083; the count updated 2027-01-02, after wave 100, which merged OBE-170).

## 2. Read order

Read these before your first change in a session:

1. **This file.**
2. [`docs/mvp/decisions.md`](docs/mvp/decisions.md): the product owner's decisions. **They win over everything.**
3. [`docs/mvp/README.md`](docs/mvp/README.md): the document index and the shared milestones M0–M8.
4. [`docs/mvp/architecture.md`](docs/mvp/architecture.md): components, ports, data ownership, request flows.
5. [`docs/mvp/conventions.md`](docs/mvp/conventions.md): how code is organised and written.
6. Your task's **Read first** list, and the ADRs it names ([`docs/mvp/adr/`](docs/mvp/adr/README.md)).
7. Only then the code you will touch.

**Reference material: search it, do not read it whole.**

| File | Size | Use it for |
|---|---|---|
| `docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml` | ~40k lines | Grep for the `operationId` or `x-sdk-method` you implement, then read that operation and its schemas |
| `docs/velexis-sdk/sdk/src/api-types.d.ts` | ~16k lines | Generated types. Grep for the schema name. |
| `docs/velexis-sdk/sdk/src/*.d.ts` (other files) | 60–1,650 lines | The SDK contract. Read the namespace you implement. |
| `docs/velexis-sdk/db/README.md` | 45 KB | Tenancy design. Read the section your task names. |
| `docs/velexis-sdk/db/*.sql`, `dictionary.json` | large | Grep for the table |
| `docs/amadeus-api/*.json` | 20–540 KB each | Grep for the path or schema |
| `docs/ota-build/*.html`, `docs/ota-architecture-review.html`, `docs/velexis-sdk/*.html` | very large | Background only. Do not load. |

## 3. Picking the next task

The plans are Markdown files of task blocks (`### OBE-014 · Title` with Component, Milestone, Depends on, Size, Read first, Files, Steps, Acceptance, Verify):

- `docs/mvp/plans/foundation-tasks.md`: `X-` tasks (M0 and shared work)
- `platform/docs/plans/agent-tasks.md`: `PBE-`, `PFE-`, `PAD-`
- `ota/docs/plans/agent-tasks.md`: `OBE-`, `OFE-`, `OAD-`, `SDK-`

If you were given a task id, do that task. Otherwise pick one like this:

1. Take the **lowest milestone** that still has open tasks (M0 → M6). Finish foundation (`X-`) tasks of a milestone before component tasks that depend on them. **M7** (since 2026-11-25, the owner's decision, [ADR-0025](docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 3): its tasks may start while every open task of M0–M6 waits on a human step, a nightly run or the launch; take them in the order of their phases (A to L). `node tools/plan-lint/plan-lint.mjs --remaining` lists them in a second block after the lowest open milestone's: M7's ready tasks, then those that wait for a dependency (X-053). **M8** starts after the launch; the second block never lists it.
2. Keep only tasks whose **Depends on** tasks are all **merged** into `main`. A task is merged when, on `main`, its heading ends with ` ✅` and its status says `done (PR #n)` ([ADR-0025](docs/mvp/adr/0025-roadmap-scheduling-and-tracking.md) item 6).
3. Drop tasks that are **claimed**: a status `in progress`, an open PR, or an existing branch `task/<ID>-*`.
4. Prefer tasks on the **critical path**. `node tools/plan-lint/plan-lint.mjs` prints it.
5. Prefer tasks whose **Files** do not overlap with tasks in progress, so parallel agents do not collide. Registry files (`pending-operations.ts`, `config.ts`, module and scheduler registries, `cli.ts`, `package.json`, `.env.example` files, OpenAPI documents, CI workflows, Markdown sections) and folder entries do not count as overlap: add only your own entries and rebase ([ADR-0020](docs/mvp/adr/0020-ai-agent-development-workflow.md), Parallel agents).
6. If nothing qualifies, stop and report which dependencies block progress.

## 4. Doing a task: one task = one branch = one PR

1. Create the branch `task/<ID>-<short-slug>` from the latest `main`.
2. Set the task's status to `in progress (PR #n)` in its plan once the PR exists. If the task block has no Status line, add `- **Status:** in progress (PR #n)` under the heading (plan-lint accepts extra fields).
3. **Contract first** (§6). Then implement the steps.
4. Change only the files listed in **Files**, plus their tests and generated files. If something else must change, keep it minimal and explain it in the PR.
5. Write tests that prove each **Acceptance** criterion. End the test name with `[<ID> AC<n>]`.
6. Run the task's **Verify** command and the checks in §5.
7. Update docs that your change makes stale. In the PR's last commit, set the plan status to `done (PR #n)` **and** end the task's heading with ` ✅` (`### X-012 · Title ✅`). Both become true when the developer merges; the roadmap counts done tasks by the ` ✅`.
8. Commit with Conventional Commits (`feat(ota-backend): add API key guard`, footer `Task: OBE-014`) and open **one PR** using the template. Its title is `<type>(<scope>): <title> [<ID>]`.
9. **Do not merge into `main` and never merge a pull request**: only the wave integrator squash-merges task branches into the integration branch (lead decision (24d) of 2026-11-15). The developer reviews and merges.

*Note (2026-11-15, lead decisions (23i), (23j) and (23k), approved by the owner; FIX-W54-DOCS; with lead decisions (24d), (24f) and (24g) of the same day, approved by the owner, FIX-W55-DOCS).* How work reaches `main` ([ADR-0028](docs/mvp/adr/0028-how-work-reaches-main.md), which since 2026-11-15 replaces the points of [ADR-0020](docs/mvp/adr/0020-ai-agent-development-workflow.md) on merging and approvals, step 6 and "Gates and permissions"):

- The integration branch `claude/intelligent-bardeen-90hhu7` is merged into `main` once with a **merge commit, not a squash**, so every task commit with its `Task:` footer stays in `main`'s history (the ancestry check of precondition P21 in [`ota/docs/runbooks/airline-card-go-live.md`](ota/docs/runbooks/airline-card-go-live.md) works as written). `main` then becomes the repository's default branch, so the nightly E2E schedule and Dependabot run on it.
- In a later wave each task still has its own branch, which the integrator squash-merges into the integration branch; the integration branch reaches `main` as **one PR per wave**, which the developer reviews and merges with a merge commit. A task done outside a wave still opens its own PR (items 1 to 9).
- `main`'s protection allows merge commits and squash merging (a wave's PR is merged with a merge commit, a single task's PR is squash-merged; decision (24f)), does not require linear history, keeps blocking force pushes and keeps the six required checks ([`tools/ci/README.md`](tools/ci/README.md#human-steps-the-developer)). It requires **no approval** while the developer is the only person with write access, because GitHub does not let a PR's author approve it: the required checks and, where the runbook asks for one, the second-agent review comment below are the review record. It requires one approval once a second person with write access joins. *Note (2026-11-20, lead decisions (32b), (32c) and (32g), approved by the owner; FIX-W63-DOCS):* branches must be up to date before merging (decision (31j)) on `main` and on the integration branch; `main` is protected before the first merge and binds the developer too, and the integration branch's ruleset requires the checks only, with the developer's admin bypass, so the integrator's direct pushes to it still work. If GitHub ever refuses an integrator push because of a rule, the bypass is gone: stop and ask, never work around it ([`tools/ci/README.md`](tools/ci/README.md#human-steps-the-developer), "Protect `main`" and "Protect the integration branch"). *Note (2026-11-20, lead decision (33h), approved by the owner; FIX-W64-DOCS):* corrects the note above. The integration branch keeps the admin bypass because each squash commit the integrator pushes has no check results until after the push (`ci.yml` runs on that branch only when dispatched), so a rule that requires the checks refuses the push for anyone not on the bypass list. **Restrict deletions** and **Block force pushes** are ticked on both branches; on the integration branch, with the bypass, they bind neither the developer nor the integrator pushing as the developer: agents still never force-push or delete a branch. Switching the default branch is not affected by that ruleset, which is disabled, not deleted, once `main` is the default branch. The integrator's pull request into `main` is a draft, which the developer marks **Ready for review** and then merges with a merge commit. If GitHub refuses an integrator push after the ruleset exists, the integrator stops, reports GitHub's exact message and asks, never works around the rule; the developer then adds their own user to the ruleset's bypass list. *Note (2026-11-20, lead decisions (34b), (34c) and (34f), approved by the owner; FIX-W65-DOCS):* corrects the note above. In a classic branch protection rule on `main`, **Allow force pushes** and **Allow deletions** stay off. The developer's adding their own user to the bypass list is withdrawn (GitHub's **Add bypass** dialog offers roles, teams and apps, not individual users, and the owner of a personal repository already holds the Repository admin role): after a refused integrator push, the integrator stops and reports GitHub's exact message, never working around the rule; the developer checks that the bypass list holds Repository admin set to **Always allow** (not **For pull requests only**) and corrects it if not, and if it does, sends GitHub's message to the lead, who decides. The developer merges the pull request into `main` by choosing **Create a merge commit** in the merge button's menu, then **Merge pull request** and **Confirm merge**.
- *Note (2026-11-16, lead decision (26e) of 2026-11-16, approved by the owner; FIX-W57-DOCS):* once `main` is the default branch, the developer squash-merges Dependabot's pull requests on `main`, and at the start of each wave the wave integrator takes in what landed there by merging `main` into the integration branch **with a merge commit, never a rebase**, so the task commits keep their hashes and `Task:` footers ([ADR-0028](docs/mvp/adr/0028-how-work-reaches-main.md) item 7, [conventions §11](docs/mvp/conventions.md#11-git-workflow)).
- *Note (2026-12-08, the owner's word):* every task of a wave is merged into the integration branch `claude/intelligent-bardeen-90hhu7` by the wave's end, so the branch holds all of the wave's work, and a task branch is deleted once it is merged. From wave 82 the task branches stay local: the integrator deletes each task's local branch and worktree right after its merge. Deleting a branch on GitHub is the owner's, since the agents' session cannot delete remote branches. A branch that still exists marks a claimed task (§3 item 3), so a merged task keeps none.
- *Note (2026-12-09, the wave-82 records):* the owner's words of 2026-12-08 are that every task merges by the wave's end and that a task branch is deleted once merged; the rest of the note above (the branches stay local, the integrator deletes the local branch and worktree, the remote deletion is the owner's) is Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it. So is this: a task that stops before its merge keeps its local branch until it merges or the owner drops it. 2026-12-09: accepted with the owner's go for wave 83. At the end of wave 82 no task branch is left locally; six remote task branches pushed before wave 82 wait on origin for the owner, since the session cannot delete them (the proxy answers `403`): `task/OAD-025-neutral-console`, `task/OAD-027-open-cases-page`, `task/OBE-128-create-order-engine`, `task/OBE-157-customer-leak-walk`, `task/OBE-186-ticketless-bookings` and `task/OBE-193-merge-rules`, whose tasks are all merged. `supplier-amadeus` is not a task branch. 2026-12-10, the wave-83 records: wave 83's eight task branches stayed local and are deleted after their merges; the same six remote task branches still wait on origin for the owner (`git ls-remote`). 2026-12-12, the wave-84 records: wave 84's eight task branches and the fix's branch stayed local and are deleted after their merges; the same six remote task branches still wait on origin for the owner (H-75).

**Second-agent review.** For the deep-review PRs of M3 (money and card code), and for other PRs when the developer asks, a fresh, read-only agent session without secrets reviews the PR before the developer does, and its findings are posted as one PR comment ([`docs/mvp/runbooks/second-agent-review.md`](docs/mvp/runbooks/second-agent-review.md)). Every high finding is fixed or answered before the merge. If you are started as that reviewing session, follow [`docs/mvp/runbooks/second-agent-review-prompt.md`](docs/mvp/runbooks/second-agent-review-prompt.md) as it is on `main`: read only, never push commits, never change anything on GitHub.

Discovered extra work becomes a **new task** in the right plan (next free id, all fields, `node tools/plan-lint/plan-lint.mjs` passes). It is not done silently inside this task.

## 5. Definition of done

A task is done only when **all** of these hold:

- [ ] Every **Acceptance** criterion is met and mapped to a named test in the PR description.
- [ ] The task's **Verify** command passes.
- [ ] `pnpm lint`, `pnpm typecheck` and `pnpm test` pass. `pnpm test:int` passes when backend, database or queue code changed.
- [ ] Contract checks pass: generated types are up to date, route parity holds, and the SDK contract check passes.
- [ ] No test was deleted, skipped, loosened or given a longer timeout to make it pass (§7).
- [ ] Migrations, if any, follow [`conventions.md` §9](docs/mvp/conventions.md#9-database-migrations), run from scratch and as an upgrade, and the regenerated table types are committed.
- [ ] Docs are updated: README or docs files affected by the change, the [configuration matrix](docs/mvp/architecture.md#6-configuration-matrix), `.env.example` and the `deploy/env` template for new variables (with the human step "add it to `/etc/velexis` before the next deploy" in the PR), and an **ADR** for any new or changed decision (status `Proposed`).
- [ ] The guidebook is current: a change to a screen, endpoint, table, flow or term also updates [`guidebook/content`](guidebook/README.md) and rebuilds the bundle (`node guidebook/tools/build.mjs`), a fixed known issue updates or removes its entry in `guidebook/content/issues/issues.json`, and `node --test guidebook/tools/guidebook.test.mjs` passes, as CI runs it (lead decisions (35d) and (35e) of 2026-11-20, approved by the owner; FIX-W66-DOCS).
- [ ] The plan status is set to `done (PR #n)`, the task heading ends with ` ✅`, and `node tools/plan-lint/plan-lint.mjs` passes.
- [ ] The security checklist in [`conventions.md` §12](docs/mvp/conventions.md#12-security-checklist-every-pr) is ticked.
- [ ] M3 deep-review PRs: the [second-agent review](docs/mvp/runbooks/second-agent-review.md) comment is linked in the PR, and every high finding is fixed or answered.
- [ ] One PR, with the template filled in, and CI green.

## 6. Contract first

- **API changes start in the OpenAPI document**:
  - OTA: `ota/backend/openapi/` (moved from `docs/velexis-sdk/openapi/` in M0);
  - platform: `platform/backend/openapi/`.
- Then run `pnpm contracts:lint` and `pnpm contracts:generate`, then write the handler, then the SDK method. Never hand-write request or response types that the document defines ([ADR-0006](docs/mvp/adr/0006-contract-first-openapi.md)).
- **Queue messages between backends** change in `@velexis/api-types/jobs` first, backward compatible for one release ([ADR-0009](docs/mvp/adr/0009-background-jobs-bullmq.md)).
- **The SDK's JSDoc types must match the contract** in `docs/velexis-sdk/sdk/src/*.d.ts`. Additions are allowed. Removing or narrowing anything is not. **Never edit the contract files** to make the SDK pass ([ADR-0019](docs/mvp/adr/0019-vanilla-js-sdk-jsdoc.md)).
- **Database changes are new numbered migrations.** Never edit a merged migration. Never edit `docs/velexis-sdk/db/*.sql`, because the baselines are copies of them.

## 7. Tests are never weakened

- Never delete, skip (`.skip`, `xit`), focus (`.only`), loosen (weaker matchers, broader snapshots) or slow down (longer timeouts) a test to make CI green. If a test is wrong, say so in the PR, explain why, and fix it as a visible, separate change.
- Never change CI configuration, lint rules or type-check strictness to get your change through.
- A bug fix starts with a failing test.
- Tests are deterministic: no real network (use the Amadeus stub, Stripe fixtures, Mailpit), no sleeping (use fake timers), and no dependence on order.

## 8. Security rules (never broken)

- **No secrets in code**, tests, fixtures, logs or commits: no keys, passwords, tokens, real customer data or real card numbers. Use `.env.example` with dummy values. Test cards are Stripe's documented test numbers only.
- **Never log card data, tokens, passwords, document numbers or decrypted secrets.** Use the injected logger, never `console`. Never log request or response bodies. Add every new sensitive field to the redaction list in `@velexis/logger`, with a test ([ADR-0016](docs/mvp/adr/0016-observability.md)).
- **Card data** (airline-card payments) lives only in memory for one request. It is never stored, queued, cached or logged ([ADR-0011](docs/mvp/adr/0011-payments-stripe-and-airline-card.md)).
- **Tenant isolation:**
  - tenant data only through `tenantTx` (which sets `search_path` with `set_config(…, true)`);
  - never session-level `SET search_path`, never schema-qualified tenant SQL;
  - check the token's `tid` against the resolved tenant;
  - add an isolation test for every new tenant repository ([ADR-0004](docs/mvp/adr/0004-postgresql-schema-per-tenant.md)).
- **Ownership boundaries:**
  - the platform backend never touches tenant schemas;
  - the OTA backend never writes platform tables;
  - they talk only through queues, read-only data and Redis handoffs ([ADR-0003](docs/mvp/adr/0003-six-components-two-nestjs-backends.md)).
- **No tokens in browser JavaScript.** Next.js apps keep tokens in httpOnly cookies on the server. The storefront uses the SDK's cookie mode with CSRF ([ADR-0008](docs/mvp/adr/0008-identity-accounts-customers-sessions.md)).
- **Secrets at rest** use `@velexis/crypto` envelope encryption only ([ADR-0010](docs/mvp/adr/0010-secrets-envelope-encryption.md)).
- **Webhooks** verify signatures on the raw body and de-duplicate by event id.
- **No production access.** Never SSH to the VM, use production or live credentials, run deploys, or change branch protection.

## 9. When to stop and ask

Stop and write your question (in the PR under "Questions", or in your final message) instead of guessing when:

- the task conflicts with `decisions.md`, an ADR or the contract;
- the task is ambiguous, or the acceptance criteria cannot be tested as written;
- the change needs files far outside the task's **Files** list;
- a dependency task is not actually done.

If a decision is unavoidable, take the conservative, simple option for a solo developer on a single VM, and record it in a `Proposed` ADR ([ADR-0001](docs/mvp/adr/0001-record-architecture-decisions.md)).

## 10. Commands cheat sheet

The root scripts below exist in the root `package.json`: most came with the monorepo bootstrap that X-001 checked, and X-056 and X-058 added `pnpm pkfare:record` and `pnpm stub:pkfare`. If a script name differs in `package.json`, `package.json` wins and this table is fixed in the same PR.

| Command | What it does |
|---|---|
| `pnpm install` | Install all workspace dependencies (Node 24, pnpm 9) |
| `pnpm build` | Build every package and app (Turborepo, cached) |
| `pnpm dev` | Run every app in development mode |
| `pnpm --filter @velexis/ota-backend dev` | Run one app (any `@velexis/*` name) |
| `pnpm lint` / `pnpm lint:fix` | ESLint (flat config) |
| `pnpm format` / `pnpm format:check` | Prettier |
| `pnpm typecheck` | `tsc --noEmit` everywhere, including the SDK's `checkJs` |
| `pnpm test` | Unit, contract and UI tests (Vitest) |
| `pnpm test:int` | Integration tests (needs PostgreSQL 16, Redis 7 and Mailpit; the Amadeus stub starts in-process) |
| `pnpm test:e2e` | Playwright end-to-end suite (`tools/e2e`) |
| `pnpm --filter <pkg> test -- <pattern>` | One package, matching tests only |
| `pnpm contracts:lint` | Lint the OpenAPI documents (Redocly) |
| `pnpm contracts:generate` | Regenerate `@velexis/api-types` from the OpenAPI documents |
| `pnpm db:migrate` | Apply platform and reference migrations |
| `pnpm db:migrate:tenants` | Apply tenant migrations to every tenant schema |
| `pnpm db:codegen` | Regenerate Kysely table types |
| `pnpm db:seed:reference` | Load the vendored reference data (airports, airlines, countries, currencies) into `reference` |
| `pnpm dev:keys` | Create local key files in `.local/keys/` |
| `pnpm stub:amadeus` | Start the Amadeus stub on `127.0.0.1:4900` |
| `pnpm stub:pkfare` | Start the PKFare fake on `127.0.0.1:4950`: it answers from the recorded fixtures of `tools/pkfare-stub` and never runs in production |
| `pnpm pkfare:record <operation> …` | Record one answer of PKFare's sandbox as a scrubbed fixture in `tools/pkfare-stub/fixtures/`: it calls PKFare's sandbox host only, with a developer's own sandbox credentials from the shell or a git-ignored `.env.local`, and refuses to run when `CI` is set, in production, without a credential or off that host ([`tools/pkfare-stub/README.md`](tools/pkfare-stub/README.md)) |
| `node tools/plan-lint/plan-lint.mjs` (or `pnpm plan:lint`) | Validate the task plans and print the critical path (`--graph` for a Mermaid graph) |
| `node guidebook/tools/build.mjs` | Validate the guidebook's content and rebuild its bundle `guidebook/dist/content.js` (`--check --strict` only checks that the bundle is up to date, with no error and no warning; [`guidebook/README.md`](guidebook/README.md)) |
| `node --test guidebook/tools/guidebook.test.mjs` | The guidebook's tests, as CI's `build-test` runs them: they fail on a stale bundle or a broken reference |
| `stripe listen --forward-to localhost:4000/webhooks/stripe/velexis/test` | Forward Stripe test webhooks to the local OTA backend |
| `stripe listen --forward-to localhost:3100/webhooks/stripe/billing` | Forward Stripe billing webhooks to the local platform backend |

Local services: PostgreSQL `127.0.0.1:5432`, Redis `127.0.0.1:6379`, Mailpit SMTP `1025` and UI `http://127.0.0.1:8025`. Ports of the apps are in [`docs/mvp/architecture.md` §3](docs/mvp/architecture.md#3-hosts-ports-and-the-vm).

## 11. Repository map

| Path | What |
|---|---|
| `platform/backend`, `platform/frontend`, `platform/admin` | Platform API (NestJS), portal and platform admin (Next.js) |
| `ota/backend`, `ota/frontend`, `ota/admin`, `ota/sdk` | OTA API (NestJS), hosted storefront (vanilla), OTA admin (Next.js), JS SDK |
| `packages/*` | `config`, `logger`, `db`, `crypto`, `errors`, `api-types`, `testing` (devDependency only) |
| `deploy/` | Caddyfile, systemd units, VM, deploy and backup scripts, env templates |
| `tools/` | `plan-lint`, `reference-data`, `amadeus-stub`, `pkfare-stub` (PKFare's sandbox recorder, the recorded fixtures and the PKFare fake), `e2e`, `ci` (the CI checks and their tests), `dev` (local development helpers), `perf` (performance smoke tests and their helpers) |
| `guidebook/` | The Velexis guidebook: a static HTML guide to every app (usage and architecture, journeys, known issues, glossary), its content in `guidebook/content` ([`guidebook/README.md`](guidebook/README.md)) |
| `docs/mvp/` | Decisions, architecture, conventions, tech stack, ADRs, plans, runbooks |
| `docs/velexis-sdk/`, `docs/amadeus-api/` | Reference contracts and designs (reuse, do not redo, do not edit) |
