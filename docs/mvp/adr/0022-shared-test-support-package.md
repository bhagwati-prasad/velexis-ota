# ADR-0022: Shared test-support package `@velexis/testing`

**Status:** Accepted
**Date:** 2026-10-12
**Deciders:** Platform/DevOps engineer (foundation plan). Decided during planning; revisit when the package grows beyond test helpers, or when the two backends need test tooling that cannot be shared.
**Revisions:** 2026-10-12 (planning review): X-027 (Amadeus stub helpers) is tagged M1; test databases also carry the `velexis_provisioner` role's database grants ([ADR-0004](0004-postgresql-schema-per-tenant.md)). 2026-12-15 (X-058; the owner's go for wave 86): the PKFare fake's package is a devDependency only, like the Amadeus stub's (dated note under Decision).

## Context

[ADR-0015](0015-testing-strategy.md) asks for the same test machinery in every backend and in `@velexis/db`:

- a fresh database per test file, built from the real migrations, with two tenant schemas (`tenant_alpha`, `tenant_beta`) for isolation tests;
- Redis with a per-worker database index;
- Mailpit assertions, signed Stripe webhook events, the Amadeus stub with scenarios;
- Ajv response checks against the OpenAPI documents (`expectResponseToMatch`), and a fake clock.

[ADR-0002](0002-monorepo-pnpm-turborepo.md) lists the workspace packages but has no place for these helpers. If each app writes its own, the platform and OTA suites drift, and agents copy code between them.

## Decision

1. Add **`packages/testing`**, published in the workspace as **`@velexis/testing`**. It follows the rules of every shared package ([`packages/README.md`](../../../packages/README.md)).
2. It is a **devDependency only**. No package or app may list it in `dependencies`; CI checks the `package.json` files (task X-019), and the release packer would fail anyway because `pnpm deploy --prod` leaves dev dependencies out.
3. **Subpaths:** `.` (test databases, Redis, clock, builders, `expectResponseToMatch`), `./vitest-global-setup`, `./mailpit`, `./stripe`, `./amadeus`.
4. **Test databases** use a migrated **template**:
   - the Vitest global setup creates `velexis_test_tpl_<run>` once, as `velexis_test_admin`, and migrates it with the real runner ([ADR-0021](0021-migration-cli-and-repeatable-grants.md));
   - each test file clones it with `CREATE DATABASE … TEMPLATE …` and drops it afterwards.

   `velexis_test_admin` is a local and CI-only role with `CREATEDB` and membership in `velexis_migrator`. It is created by `dev-setup.sh` and the CI workflow, never on the VM.
5. The **Amadeus stub server** stays in `tools/amadeus-stub` (`@velexis/amadeus-stub`, ADR-0015). `@velexis/testing/amadeus` only starts it in-process and builds scenario headers.
6. The OpenAPI contract types package keeps the name **`@velexis/api-types`** ([ADR-0006](0006-contract-first-openapi.md)). The SDK contract already imports that module name, so the planning brief's working name "`@velexis/contracts`" is not used.

*Note (2026-12-15, X-058; the owner's go for wave 86, "Start wave 86 with A", under [ADR-0030](0030-suppliers-supply-sources-and-ingestion-engine.md) item 26).* The PKFare fake of [ADR-0015](0015-testing-strategy.md)'s dated note lives in its own tool, as item 5 keeps the Amadeus stub: `tools/pkfare-stub` (`@velexis/pkfare-stub`), beside PKFare's sandbox recorder (X-056). Item 2 holds for it: it is a devDependency only, `tools/ci/check-package-json.mjs` fails when it is listed anywhere else (its `DEV_ONLY` set names it beside `@velexis/testing` and `@velexis/amadeus-stub`), and no app imports it. Its package exports `createPkfareFake`, its clock and its synthetic partner id and key for tests that start it in-process. Item 3's subpaths are unchanged today: `@velexis/testing/pkfare`, the counterpart of `./amadeus` that starts the fake in-process, comes with OBE-160 (its step 7), the first task whose tests call PKFare through the OTA backend. 2026-12-16: OBE-160 added it (`packages/testing/src/pkfare.ts`, the export `./pkfare`: `startPkfareFake`, `withAddedFixtures` and the fake's re-exports), with `@velexis/pkfare-stub` a devDependency of `@velexis/testing` and a project reference of its `tsconfig.json`; no app imports the fake's package.

## Consequences

### Positive

- Isolation tests, response conformance checks and fixtures behave the same in both backends.
- Cloning a template database takes about 100 ms, instead of seconds to migrate, so integration test files can run in parallel.
- One place to fix a flaky helper.

### Negative

- One more workspace package (16 in total) to build before tests run. Turborepo caches it.
- The template approach needs the `CREATEDB` test role, which differs slightly from production privileges. The application roles themselves are the production ones.

### Follow-ups

- X-015 creates the package (databases, Redis, clock, builders, Ajv helper). X-025, X-027 and X-028 add the Mailpit, Amadeus and Stripe helpers when their milestones need them.

## Alternatives considered

- **Helpers inside each backend's `test/` folder.** Duplicated and drifting; packages such as `@velexis/db` could not use them.
- **Testcontainers.** Needs Docker on developer machines, while the project uses native services everywhere ([ADR-0007](0007-single-vm-without-docker.md)).
- **One shared database with transactions rolled back per test.** Fast, but it cannot test code that commits, such as outbox and provisioning jobs, or `search_path` across pooled connections.

## References

- [ADR-0002](0002-monorepo-pnpm-turborepo.md), [ADR-0015](0015-testing-strategy.md), [ADR-0021](0021-migration-cli-and-repeatable-grants.md)
- [`../../../packages/README.md`](../../../packages/README.md), [`../local-development.md`](../local-development.md) §7
