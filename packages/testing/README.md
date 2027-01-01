# `@velexis/testing`

Shared test support for every package and app ([ADR-0022](../../docs/mvp/adr/0022-shared-test-support-package.md), [ADR-0015](../../docs/mvp/adr/0015-testing-strategy.md)):

- **test databases**: one migrated template database per Vitest run, cloned once per test file, with `tenant_alpha` and `tenant_beta` for isolation tests;
- **Redis**: one database per Vitest worker, emptied when a file starts;
- **`FakeClock`**, the clock tests inject instead of the backends' `Clock`;
- **`defineBuilder`**, typed factories for test rows and payloads;
- **`expectResponseToMatch`**, the OpenAPI response check of every integration test that calls an endpoint ([ADR-0006](../../docs/mvp/adr/0006-contract-first-openapi.md));
- **Mailpit** (`@velexis/testing/mailpit`): `waitForMessage`, `uniqueEmail` and `extractLinks` over Mailpit's API, for the e-mails the code under test sends ([ADR-0015](../../docs/mvp/adr/0015-testing-strategy.md) "E-mail", [ADR-0017](../../docs/mvp/adr/0017-email-documents-storage.md));
- **Amadeus stub** (`@velexis/testing/amadeus`): `startAmadeusStub` runs the stub of [`tools/amadeus-stub`](../../tools/amadeus-stub/README.md) in the test's own process on a free port, and `stubScenario` builds the header that picks a scenario ([ADR-0022](../../docs/mvp/adr/0022-shared-test-support-package.md) item 5);
- **PKFare fake** (`@velexis/testing/pkfare`): `startPkfareFake` runs the fake of [`tools/pkfare-stub`](../../tools/pkfare-stub/README.md) (X-058) in the test's own process on a free port, with its scripts, and `withAddedFixtures` serves answers a test derives from the recorded set beside it ([PKFare fake](#pkfare-fake-velexistestingpkfare), OBE-160);
- **Stripe** (`@velexis/testing/stripe`): `signedStripeEvent` signs a synthetic webhook event fixture, with the test's overrides, exactly as Stripe signs a delivery, for the webhook endpoints of both backends ([ADR-0015](../../docs/mvp/adr/0015-testing-strategy.md) "Stripe").
- **supply rows**: `insertVelexisAmadeusAccount`, `insertVelexisSupplierAccount`, `insertConnectionWithSource` and `switchConnectionSource` write the platform's Velexis Amadeus and PKFare accounts and supplier connections with their supply source and supply id, as the platform writes them since PBE-078 and PBE-080, for both backends' tests, the load test and the end-to-end harness ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 3, 11 and 15; [Supply rows](#supply-rows)).

> **devDependency only.** List `@velexis/testing` under `devDependencies`, never under `dependencies` or `peerDependencies` ([ADR-0022](../../docs/mvp/adr/0022-shared-test-support-package.md) item 2). [`tools/ci/check-package-json.mjs`](../../tools/ci/check-package-json.mjs) fails CI otherwise (X-019), and `pnpm deploy --prod` would leave it out of a release anyway. Nothing in an app's `src/` outside its tests may import it.

| Part | Task | State |
|---|---|---|
| Test databases, Redis, `FakeClock`, builders, `expectResponseToMatch`, the Vitest global setup, [`deploy/postgres/schemas.sql`](../../deploy/postgres/schemas.sql) | [X-015](../../docs/mvp/plans/foundation-tasks.md) | Done (this page) |
| `@velexis/testing/mailpit` | [X-025](../../docs/mvp/plans/foundation-tasks.md) | Done (this page) |
| `@velexis/testing/amadeus` (starts `tools/amadeus-stub` in-process) | [X-027](../../docs/mvp/plans/foundation-tasks.md) | Done (this page) |
| `@velexis/testing/stripe` (signed webhook events) and the fixtures of [`fixtures/stripe/`](fixtures/README.md) | [X-028](../../docs/mvp/plans/foundation-tasks.md) | Done (this page) |
| `@velexis/testing/pkfare` (starts the PKFare fake of `tools/pkfare-stub` in-process) | [OBE-160](../../ota/docs/plans/agent-tasks.md) | This page |
| The supply rows of [`src/supply-rows.ts`](src/supply-rows.ts) (accounts, connections and switches with their supply source) | [X-075](../../docs/mvp/plans/foundation-tasks.md) | Done (this page) |

## Use it in a package or app

```jsonc
// package.json
"devDependencies": { "@velexis/testing": "workspace:*" },
"scripts": { "test:int": "vitest run --config vitest.int.config.ts" }
```

```ts
// vitest.int.config.ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/integration/**/*.int.test.ts"],
    globalSetup: ["@velexis/testing/vitest-global-setup"], // builds the template once per run
  },
});
```

```ts
// test/integration/bookings.int.test.ts
import { createTestDatabase, expectResponseToMatch, FakeClock, useRedis,
         type TestDatabase, type TestRedis } from "@velexis/testing";

let db: TestDatabase;
let redis: TestRedis;
beforeAll(async () => {
  db = await createTestDatabase();   // this file's own clone, well under 1 s
  redis = await useRedis();          // this worker's Redis database, flushed
  app = await startApi({ env: { DATABASE_URL: db.urlFor("ota"), REDIS_URL: redis.url } });
});
afterAll(async () => {
  await app.close();
  await redis.close();
  await db.drop();                   // also works while pools are still open
});

it("returns the booking", async () => {
  const res = await request(app.server).get(`/v1/bookings/${id}`).set(headers);
  expectResponseToMatch("getBooking", res); // status and body against the OTA document
});
```

The packages of this repository are CommonJS, so test files have no top-level `await`: create databases and Redis clients in `beforeAll`. `@velexis/testing` is built to `dist/` like every package; Turborepo builds it before the tests of the packages that depend on it.

## Test databases

```ts
const db = await createTestDatabase();
db.name;               // "velexis_test_<runId>_<random>"
db.urlFor("ota");      // DSN of velexis_ota_app on this database; also "migrator", "provisioner", "platform"
await db.drop();       // DROP DATABASE … WITH (FORCE); idempotent
```

### The template (once per run)

`@velexis/testing/vitest-global-setup` runs once per Vitest run, in the main process, and builds `velexis_test_tpl_<runId>` as `TEST_DATABASE_ADMIN_URL` (role `velexis_test_admin`: `LOGIN CREATEDB`, member of `velexis_migrator`, created by [`dev-setup.sh`](../../deploy/scripts/dev-setup.sh) and the CI bootstrap, never on the VM):

1. `CREATE DATABASE … OWNER velexis_migrator` (UTF-8, `C.UTF-8`, from `template0`) with the database-level grants of [`bootstrap.sql`](../../deploy/postgres/bootstrap.sql): nothing for `PUBLIC`, `CONNECT` and `TEMPORARY` for `velexis_platform_app` and `velexis_ota_app`, `CREATE` as well for `velexis_provisioner`, everything for `velexis_migrator`;
2. [`deploy/postgres/schemas.sql`](../../deploy/postgres/schemas.sql) as `velexis_migrator`: `public` closed, the `platform` and `reference` schemas, their `USAGE` grants and default privileges;
3. the platform and reference sets with `runMigrations`, and `tenant_alpha` and `tenant_beta` with `migrateTenantSchema({ create: true })`: the real runner of [`@velexis/db/migrate`](../db/README.md), as `velexis_migrator`, from `platform/backend/migrations/` and `ota/backend/migrations/tenant/`;
4. the reference fixture `REFERENCE_FIXTURE` as `velexis_platform_app` (the role of `pnpm db:seed:reference`): 3 currencies (EUR, GBP, USD), 3 countries (FR, GB, US), 5 airports (CDG, ORY, LHR, JFK, LAX) and 3 airlines (AF, BA, AA). Cities and time zones stay empty, so `city_code` and `time_zone` are `NULL`;
5. a throwaway `CREATE DATABASE velexis_test_tpl_<runId>_flush TEMPLATE template0` and its `DROP DATABASE` (`flushTemplateFiles`): the drop forces a checkpoint, which flushes and fsyncs the template's files (about 1,210) now, in the global setup, which Vitest does not time-bound, instead of in the `afterAll` of the run's first test file (FIX-W60-TESTS).

It provides the template's name to the test files with Vitest's `provide` and `inject`. When the run ends it drops the clones of this run that are still there (`velexis_test_<runId>_*`, left by a test file that crashed before its `afterAll`, or whose drop still runs after its hook timed out; `dropRunClones`), then the template. Building it takes about 1 s locally, plus about 0.5 s for the throwaway database of step 5.

### One clone per test file

`createTestDatabase()` runs `CREATE DATABASE velexis_test_<runId>_<random> TEMPLATE velexis_test_tpl_<runId> OWNER velexis_migrator` and then the database-level grants again: PostgreSQL copies everything **inside** a database (schemas, tables, rows, grants, default privileges) but not the database's own ACL (`pg_database.datacl`), which a clone gets as the default, where `PUBLIC` may connect. A clone takes 0.1 to 0.4 s locally (16 MB, `STRATEGY WAL_LOG`, the default), so test files run in parallel, each on its own data.

`urlFor(role)` takes host and port from `TEST_DATABASE_ADMIN_URL` and the login from [`src/roles.ts`](src/roles.ts):

| Role | User | Password (test-only) | Same as |
|---|---|---|---|
| `migrator` | `velexis_migrator` | `dev_migrator` | `DATABASE_MIGRATOR_URL` of the root `.env.example` |
| `provisioner` | `velexis_provisioner` | `dev_provisioner` | `DATABASE_PROVISIONER_URL` of the root `.env.example` |
| `platform` | `velexis_platform_app` | `dev_platform` | `DATABASE_URL` of `platform/backend/.env.example` |
| `ota` | `velexis_ota_app` | `dev_ota` | `DATABASE_URL` of `ota/backend/.env.example` |

These are the development values that `dev-setup.sh` and the CI bootstrap set, never production passwords ([ADR-0010](../../docs/mvp/adr/0010-secrets-envelope-encryption.md)); `roles.test.ts` fails when they and the `.env.example` files differ. The URLs carry the password: never log them.

### `drop()` with connections still open

`velexis_test_admin` may terminate only the sessions of roles it is a member of (`velexis_migrator`, and through it `velexis_provisioner`), not those of `velexis_platform_app` or `velexis_ota_app`, nor an autovacuum worker, which has no role and enters a database whatever `ALLOW_CONNECTIONS` says: `DROP DATABASE … WITH (FORCE)` alone would fail with `permission denied to terminate process` (SQLSTATE `42501`) while an app pool is open or an autovacuum worker is in the database. `drop()` (and `dropDatabase(adminUrl, name)`) therefore:

1. sets `ALLOW_CONNECTIONS false`, so pools cannot reconnect;
2. logs in as each app role that still has sessions there (to the maintenance database of `TEST_DATABASE_ADMIN_URL`, `postgres`) and terminates that role's own sessions, which every role may do, waiting until each has exited (`pg_terminate_backend(pid, 5000)`): `WITH (FORCE)` refuses while a session it may not signal is still listed, even one that is already exiting;
3. runs `DROP DATABASE … WITH (FORCE)`, which ends the remaining sessions and waits for them. When that is refused with `42501` (an autovacuum worker in the database, or an app session that is still exiting), it terminates, on the same connection, the sessions of the roles `velexis_test_admin` has the privileges of (`pg_terminate_backend(pid, 5000)`: those `WITH (FORCE)` would have ended) and runs a plain `DROP DATABASE IF EXISTS`, which stops an autovacuum worker itself and waits up to 5 s for a session that is still exiting (FIX-W94-TEST-DROP, after LOOK-Z8 of wave 93 reproduced a teardown's `permission denied to terminate process` with an autovacuum worker in the database; the `42501` case of [`test-database.test.ts`](src/test-database.test.ts));
4. retries a few times, after a short pause, if a session slipped in meanwhile, each time on a connection of its own.

Close your pools first when you can; `drop()` copes when you cannot (a failed test, a pool held by the app under test).

PostgreSQL 16 marks a database invalid (`pg_database.datconnlimit` = -2) while it drops it, and for good when that drop is interrupted; nobody can connect to it, and `ALTER DATABASE` refuses it with a FATAL `55000` that also closes the session. `drop()` reads `datconnlimit` with its existence check: an invalid database gets step 3 alone, whose `DROP DATABASE IF EXISTS … WITH (FORCE)` waits for the running drop and then finds nothing, or removes what an interrupted one left; and a `55000` (another drop marked it invalid between the check and the `ALTER`) is retried on a new connection. So the global teardown no longer stops before the template when a file's `afterAll` timed out and its clone's drop still runs (lead decision (29g) of 2026-11-18, FIX-W60-TESTS; `the global setup's teardown while a clone's drop still runs` in [`test-database.int.test.ts`](test/integration/test-database.int.test.ts), and the `dropDatabase` cases of [`test-database.test.ts`](src/test-database.test.ts) with a fake `pg`, because `velexis_test_admin` cannot make an invalid database itself).

Every `DROP DATABASE` waits for a checkpoint and then removes the database's files. Unloaded a clone's drop takes under a second; beside four busy loops on four CPUs, the first drop of a run (`tenant-0002.int.test.ts` alone, three runs each) took 13.7 to 15.0 s when its checkpoint still had to flush the template's files, and 9.9 to 10.2 s since the global setup flushes them (step 5 of the template, whose own drop took 2.5 to 4.3 s there): still about Vitest's default hook budget of 10 s. A file that may drop first in a loaded run gives the `afterAll` that calls `drop()` the exported budget `TEST_DATABASE_DROP_BUDGET_MS` (60 s; `ota/backend/test/integration/migrations/tenant-0002.int.test.ts`), with a comment saying why: a hook budget with its reason, never a test's own timeout or a config-level `hookTimeout` (AGENTS.md §7).

### After an interrupted run

A run stopped with Ctrl-C, or by a machine that stopped, may leave `velexis_test_*` databases behind, because the teardown never ran (a test file that crashed is covered: the teardown drops its clone). So may a drop that gave up after its last attempt, which leaves its database with `ALLOW_CONNECTIONS false`: before FIX-W94-TEST-DROP, the clean-ups of four load runs left their templates (`velexis_test_tpl_load_*`) so, each after five `permission denied to terminate process` (LOOK-Z8 of wave 93). The next run does not remove them: its set-up builds a template under a run id of its own, and its teardown drops only that run's clones. A drop that was interrupted leaves its database marked invalid (`datconnlimit` -2), which a `DROP DATABASE` still removes. They are harmless; to remove them:

```bash
psql "$TEST_DATABASE_ADMIN_URL" -At -c "SELECT datname FROM pg_database WHERE datname LIKE 'velexis\_test\_%'"
psql "$TEST_DATABASE_ADMIN_URL" -c 'DROP DATABASE "velexis_test_…"'   # one by one, when no run is active
```

The plain `DROP DATABASE` stops an autovacuum worker that is in the database itself, where `… WITH (FORCE)` fails with `permission denied to terminate process` (`42501`): a leftover's tables draw autovacuum workers, which can stay for seconds on a load template's large tables. `ALLOW_CONNECTIONS false` does not keep such a worker out; a database marked invalid draws none (nobody can connect to it). If the DROP answers `database "…" is being accessed by other users` (`55006`, after waiting 5 s), a session is still open there: a run, or a process of one, still holds it. *2026-12-25, FIX-W94-TEST-DROP:* the second line was `DROP DATABASE "velexis_test_…" WITH (FORCE)` until then; the note below stands.

*Note (2026-11-19, lead decision (30e) of 2026-11-19, approved by the owner; FIX-W61-SHARED).* No automatic clean-up of an interrupted run's leftovers for now: neither the set-up nor the teardown removes another run's `velexis_test_*` databases, and the manual steps above stand. `TEST_DATABASE_DROP_BUDGET_MS` stays the budget of `tenant-0002.int.test.ts`'s file-level `afterAll` alone, the one hook with a measured slow drop; no other hook takes it.

### `deploy/postgres/schemas.sql`

The in-database part of [`bootstrap.sql`](../../deploy/postgres/bootstrap.sql), from `REVOKE ALL ON SCHEMA public FROM PUBLIC;` to the end, byte for byte and without psql meta-commands. `bootstrap.sql` stays whole because [`provision-vm.sh`](../../deploy/scripts/provision-vm.sh) feeds it to psql on stdin, where `\ir schemas.sql` would not resolve. [`src/schemas-sql.test.ts`](src/schemas-sql.test.ts) fails when `bootstrap.sql` does not end with `schemas.sql` verbatim, when `bootstrap.sql` has a statement after `\connect :db_name` that `schemas.sql` lacks, or when `schemas.sql` holds a meta-command or a psql variable. **Change both files in the same commit.**

## Redis

```ts
const redis = await useRedis();
redis.db;       // 1 + (VITEST_POOL_ID % 15): 1 to 15, never 0 (the developer's pnpm dev)
redis.url;      // REDIS_URL with that database as its path, for the code under test
redis.client;   // a connected ioredis client on that database
await redis.close();
```

`useRedis()` runs `FLUSHDB` when it connects, so call it once per test file, in `beforeAll`. A Vitest worker runs its files one after another, so two files never share a database at the same time (up to 15 workers). Other test runs on the same Redis server (another checkout, another agent) use the same 15 databases: keep Redis assertions to what the file itself wrote.

## `FakeClock`

```ts
const clock = new FakeClock();                  // 2026-01-15T10:00:00.000Z, or new FakeClock("2026-10-12T09:00:00Z")
clock.now();                                    // a new Date, the same instant until the clock moves
clock.advance(15 * 60 * 1000);                  // forward only; returns the new instant
clock.set("2026-12-24T18:00:00Z");              // jump, forwards or backwards
Test.createTestingModule({ ... }).overrideProvider(Clock).useValue(clock);
```

It has the shape of the backends' injectable `Clock` (`now(): Date`, [conventions §2](../../docs/mvp/conventions.md)), so expiry, deadlines and retries are tested without waiting. It does not touch Vitest's fake timers; use `vi.useFakeTimers()` for code that waits on `setTimeout`.

## `defineBuilder`

```ts
const buildPlan = defineBuilder<PlanRow>((n) => ({ code: `plan_${n}`, name: `Plan ${n}`, monthly_price: "10.00" }));
buildPlan();                                   // { code: "plan_1", ... }
buildPlan({ name: "Starter" });                // shallow overrides; code "plan_2"
buildPlan((n) => ({ code: `custom_${n}` }));   // overrides from the sequence number
buildPlan.many(3);                             // three rows, plan_4 to plan_6
buildPlan.reset();                             // the sequence starts at 1 again
```

Defaults are a value (deep-copied with `structuredClone` on every build) or a function of the sequence number. Builders only build values; inserting them, as the right role and through `tenantTx` for tenant tables, is the test's job.

## Supply rows

Since PBE-078 every supplier connection sells through a supply source (`platform.supply_sources`, an `ssr_` id) and every source has a current supply id (`platform.supply_source_ids`, a `sup_` id); since PBE-080 a Velexis Amadeus account has its own `velexis` source, and migration `0008_guard_supply_sources` guards them with four triggers. [`src/supply-rows.ts`](src/supply-rows.ts) writes the rows of a test as the platform writes them, on a `pg` pool or client of the caller's role (`velexis_platform_app` in the platform's tests, `velexis_migrator` in the OTA backend's, the load test and the end-to-end harness), so no test writes a connection or an account without its source (the lead's ruling S18; the grep of X-075's Verify):

```ts
import { insertConnectionWithSource, insertVelexisAmadeusAccount, switchConnectionSource } from "@velexis/testing";

const account = await insertVelexisAmadeusAccount(pool, { id, name: "Velexis test", environment: "test", base_url, client_id,
  client_secret_ciphertext, encryption_key_id, status: "active" });
await insertConnectionWithSource(pool, { id: connectionId, tenant_id, environment: "test", credential_source: "velexis",
  amadeus_account_id: account.id, office_ids: [office], default_office_id: office, status: "active" });
await switchConnectionSource(pool, { connectionId, to: "tenant",
  credentials: { base_url, client_id, client_secret_ciphertext, encryption_key_id }, set: { last_verified_at: new Date() } });
```

| Export | Does |
|---|---|
| `insertVelexisAmadeusAccount(db, row)` | Writes the account `row` (as `platform.amadeus_accounts` takes it, without `supply_source_id`) on a new `velexis` source of `amadeus` in its environment with the source's first supply id, in one statement, and returns the stored row. Throws a `TypeError`, before it writes anything, for a row that names a source or has no environment |
| `insertVelexisSupplierAccount(db, row)` | Writes Velexis's account of a supplier other than Amadeus (`row`, as `platform.supplier_accounts` takes it, without `supply_source_id`: PKFare's partner id, the partner key's ciphertext that the caller encrypted as the platform does, the host, the wallet's currency) on a new `velexis` source of its supplier in its environment with the source's first supply id, in one statement, and returns `{ account, sourceId, supplyId }`. Throws a `TypeError`, before it writes anything, for a row that names a source or has no supplier or environment. An OTA's connection to it is `insertConnectionWithSource` with `provider`, `credential_source: "velexis"` and `supply_source_id` set to that source (OBE-159) |
| `insertConnectionWithSource(db, row)` | Writes the connection `row` on its source and returns the stored row: `provider` is `amadeus` and `sales_enabled` true unless the row says otherwise; a `velexis` row with an `amadeus_account_id` shares its account's source (read in the same statement); a `tenant` row gets a new `tenant` source of its OTA, supplier and environment with its first supply id, in the same statement. A `velexis` row without an account is written as it is, for the database's CHECKs to answer. A row that gives `supply_source_id` is written exactly as given and no source is written; `null` leaves the column out (a row as a writer that sets no source writes it, also on a database before migration `0005`) |
| `switchConnectionSource(db, change)` | Switches the connection `change.connectionId` in one `UPDATE` with `change.set`, `version + 1` and `updated_at = now()`: `to: "velexis"` points it at the account `amadeusAccountId` and its source; `to: "tenant"` sets the `credentials` and keeps the row's own source when it is a `tenant` row with one, else writes a new `tenant` source and supply id in the same statement. `ifVersion` and `ifCredentialSource` make it a no-op on any other row. Returns the row, or `undefined` when no row matched (nothing is written). A switch changes the connection's source, never a source |
| `insertSupplySource(db, { supplierId, environment, credentialSource, tenantId })` | A source and its first supply id in one statement, for a test that names the source of its row itself; returns `{ sourceId, supplyId }` |
| `newSupplySourceId(time)`, `newSupplyId()`, `SUPPLY_SOURCE_ID_PATTERN`, `SUPPLY_ID_PATTERN` | The ids: `ssr_` and a ULID (the contract's `SupplySourceId`, `^ssr_[0-9A-HJKMNP-TV-Z]{26}$`, stricter than the CHECK `ssr\_%` of migration `0005`) and `sup_` and 16 Crockford base-32 characters (`0005`'s CHECK `^sup_[0-9A-HJKMNP-TV-Z]{16}$`), with random bits from `node:crypto`. This package cannot import the platform's id generator or `PLATFORM_ID_PREFIXES` |
| `SupplyQueryable`, `AmadeusAccountInsert`, `AmadeusAccountRecord`, `SupplierAccountInsert`, `SupplierAccountRecord`, `WrittenSupplierAccount`, `SupplierConnectionInsert`, `SupplierConnectionRecord`, `SupplyCredentialSource`, `SupplySourceInput`, `WrittenSupplySource`, `OwnConnectionCredentials`, `ConnectionSwitchColumns`, `SwitchToVelexis`, `SwitchToTenant`, `ConnectionSwitch` | The types: a `pg`-style client (`query(text, values)`), and the rows as the generated table types of `@velexis/db` take and return them |

Every value is a bind parameter, table and column names are checked and quoted, `undefined` leaves a column out and the `jsonb` columns are sent as JSON text. Each function writes its source, the source's supply id and the row that points at it in one statement, so a refused row leaves nothing behind on a pool. What the rows respect is migration `0008`'s: a `tenant` connection sells through its own OTA's source; an account's source is a `velexis` source of `amadeus`; a source never changes its supplier, environment, credential source or OTA; the id history only grows (nothing here deletes or updates a supply id, and a source that has one is never deleted, so a test or the harness that deletes an account keeps its source). Since OBE-159, `insertVelexisSupplierAccount` writes Velexis's PKFare account and its source (before, no `supplier_accounts` row was written here); X-065's seed and the later PKFare tests use it. The builders over these functions are the platform's [`test/builders/platform-rows.ts`](../../platform/backend/test/builders/platform-rows.ts) (`insertAmadeusAccount`, `insertSupplierConnection`, with defaults) and the OTA backend's [`test/builders/platform-rows.ts`](../../ota/backend/test/builders/platform-rows.ts) (`insertAmadeusAccountRow`, `insertSupplierConnectionRow`, `switchSupplierConnection`, on `velexis_migrator`'s pool, Kysely or transaction). Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it: the names of these functions and types. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").

## `expectResponseToMatch`

```ts
expectResponseToMatch("getBooking", res);                         // OTA document (default)
expectResponseToMatch("listPlans", res, { document: "platform" }); // platform document (from M1)
```

`res` is anything with `status` and `body`: a Supertest response, or `{ status, body }` built from `fetch`. It throws `ResponseMismatchError` unless:

1. **the status is documented** for the operation: the exact code, else its range (`4XX`), else `default`;
2. **the body matches** that response:
   - a response documented without `content` must have no body (`undefined`, `null`, `""` or `{}`, which Supertest gives for an empty body);
   - otherwise the body of the `application/json` (or `…+json`) content must validate against its schema. Content without a JSON media type (a PDF download) cannot be checked this way, and says so.

The message names the operation, the status and every failing path, without the failing values (a body may hold personal data or tokens):

```text
getBooking (GET /v1/bookings/{bookingId}): the 200 response does not match the OTA document, 26 problems:
  - /id: required property is missing
  - /reference: required property is missing
  …
```

The error's `problems` lists every `{ path, keyword, message }`; the message shows the first 40. The `operationId` argument is typed (`OtaOperationId`, `PlatformOperationId` from `@velexis/api-types/operations`), so a misspelt id does not compile.

How it validates:

- The documents are read from the repository ([`ota/backend/openapi/`](../../ota/backend/openapi/), and `platform/backend/openapi/` once the platform plan creates it in M1), the paths that [`packages/api-types/redocly.yaml`](../api-types/redocly.yaml) lists, and parsed once per process (about 0.5 s for the OTA document).
- OpenAPI 3.1 schemas are JSON Schema draft 2020-12: **Ajv 2020** with **ajv-formats** (all formats; `date-time` requires an offset, RFC 3339). `components.schemas` becomes the `$defs` of one Ajv schema, the `#/components/schemas/` references are rewritten to it, and each response schema is compiled once, on first use.
- Ajv runs in **strict mode** for unknown keywords, so a misspelt keyword in a document fails the check instead of being ignored. The OpenAPI annotations `discriminator`, `example`, `xml` and `externalDocs` and every `x-*` extension are declared as annotation keywords. `strictTypes` and `strictRequired` are off: they judge how a schema is written (`properties` without `type: object`, `required` in another `allOf` branch), not what it accepts, and the schemas copied from the Amadeus specifications use both.
- `createResponseChecker(document, { label })` builds the same checker for any parsed OpenAPI 3.1 document (fixtures, tools), and `responseChecker("ota")` returns the cached one.

**Amadeus local date-times:** Amadeus sends local date-times such as `2026-11-01T10:00:00`, without an offset, which RFC 3339's `date-time` (and so ajv-formats) refuses. The OTA document describes those seven fields with a local date-time pattern instead of `format: date-time` since OBE-010 ([change log](../../ota/backend/openapi/README.md#6-change-log)), and the backend's `response-conformance.contract.test.ts` replays every response example of the document through this check, so the document and the check agree.

## Mailpit: `@velexis/testing/mailpit`

Development and CI send e-mail to [Mailpit](https://mailpit.axllent.org/) (SMTP on `127.0.0.1:1025`, UI and API on `:8025`; [`local-development.md`](../../docs/mvp/local-development.md) §4). Integration and end-to-end tests read what the code under test sent through Mailpit's API v1 at `MAILPIT_API_URL`, with `fetch` only ([ADR-0015](../../docs/mvp/adr/0015-testing-strategy.md) "E-mail"):

```ts
import { extractLinks, mailpit, uniqueEmail } from "@velexis/testing/mailpit";

it("sends the verification e-mail", async () => {
  const email = uniqueEmail("signup");                                  // signup+<uuid>@example.com
  await request(app.server).post("/v1/auth/sign-up").send({ email, password });
  const message = await mailpit.waitForMessage({ to: email, subject: /Verify/ });
  const [link] = extractLinks(message).filter((url) => url.includes("/verify-email"));
  expect(link).toBeDefined();
});
```

**One recipient per test.** Test files run in parallel against one Mailpit, and other runs (another checkout, another agent, the end-to-end suite) may share it. Every test sends to its own `uniqueEmail(label)` address and looks for mail by that address only, so it never reads another test's e-mail. Nothing in a test empties Mailpit: `clear()` would delete the other files' mail while they wait for it.

| Export | Does |
|---|---|
| `mailpit.waitForMessage({ to, subject, timeoutMs = 5000 })` (also exported as `waitForMessage`) | Checks Mailpit at once, then every 100 ms, until a message to `to` with `subject` is there, and returns the newest such message in full (`get`). No fixed sleep: it returns as soon as the message is there. After `timeoutMs` it throws a `MailpitTimeoutError` that lists the messages to `to` it did see (subject, time and ID; never the content) |
| `mailpit.search({ to, subject })` | `GET /api/v1/search?query=…`: the matching messages (headers and a snippet), the newest first, at most 50 |
| `mailpit.get(id)` | `GET /api/v1/message/{id}`: the whole message, with `Text` and `HTML` (Mailpit marks it read) |
| `mailpit.clear()` | `DELETE /api/v1/messages`: **every** message in that Mailpit. For a manual reset or a suite that runs alone, never in a test file that runs next to others |
| `uniqueEmail(label)` | `label+<uuid>@example.com`. The label (1 to 27 of `a-z`, `0-9`, `.`, `_`, `-`, starting and ending with a letter or a digit, no `..`; lower case, so a backend that lower-cases addresses keeps them equal) shows in Mailpit's UI what the address was for. `example.com` is reserved (RFC 2606) |
| `extractLinks(message)` | The `href`s of the `<a>` elements of the HTML part (character references such as `&amp;` decoded), then the `http(s)` URLs of the text part (without the `.`, `,`, `)` … that end a sentence), each once, in that order |
| `createMailpitClient({ apiUrl, fetch, timer })` | A client for another Mailpit; `fetch` and `timer` are for unit tests |

How it matches:

- **`to`** is a recipient in the To header, compared in full and case-insensitively. Mailpit's own `to:` search matches a substring (`to:a@example.com` also finds `aa@example.com`), so the client sends `to:"…"` to narrow the list and then keeps the exact matches. Cc and Bcc recipients are not searched; `waitForMessage` requires `to`. Each check of `waitForMessage` reads the newest 50 messages to `to` only, which a `uniqueEmail` address never exceeds.
- **`subject`**: a string must equal the decoded subject; a `RegExp` must match it (the `g` and `y` flags are ignored, so a pattern reused across checks still matches). A string goes to Mailpit as `subject:"…"` (its longest part without a double quote); a `RegExp` is matched in the client only, so `search` needs `to` or a string `subject`.
- Messages are `MailpitMessageSummary` (search) and `MailpitMessage` (get), with Mailpit's field names (`ID`, `MessageID`, `From`, `To`, `Subject`, `Created`, `Text`, `HTML`, …). The lists Mailpit sends as `null` when empty (`To`, `Cc`, `Bcc`, `ReplyTo`, `Tags`) are empty arrays.

A timeout reads:

```text
waitForMessage: no message to signup+0d3c…@example.com with a subject matching /Verify/ arrived within 5000 ms (Mailpit at http://127.0.0.1:8025, 51 checks).
Messages to that address it did see (1):
  - "Welcome to Velexis", received 2026-10-14T06:37:57.896Z, ID ZVXC4iXLkfGYhmpVxh7K2w
```

Other failures throw a `MailpitError` that names the call and the cause: Mailpit not running (`ECONNREFUSED`, with a pointer to `local-development.md` §4), no answer within 5 s, an error status, or an answer that is not Mailpit's (`MAILPIT_API_URL` pointing at the SMTP port, for example). A user and password in `MAILPIT_API_URL` (Mailpit's `--ui-auth-file`) are sent as a Basic `Authorization` header and never appear in `apiUrl` or in an error; a path (`--webroot`) is kept.

`waitForMessage` waits in real time: it keeps the real `setTimeout` and `performance.now` from when the module loads, so a test that turned on `vi.useFakeTimers()` does not stall it. Mailpit tags every message sent to a `+` address with the part after the `+` (plus-address tags); the UUID tags of `uniqueEmail` are harmless.

## Amadeus stub: `@velexis/testing/amadeus`

Tests never call Amadeus ([ADR-0015](../../docs/mvp/adr/0015-testing-strategy.md) "Amadeus stub server"). They start the stub of [`tools/amadeus-stub`](../../tools/amadeus-stub/README.md) (`@velexis/amadeus-stub`) in their own process, on a free port of `127.0.0.1`, and point the code under test at it. The stub validates every request against the Amadeus specifications, issues tokens and answers from fixtures; its README lists the routes, scenarios and error codes.

```ts
import { startAmadeusStub, stubScenario, type AmadeusStub } from "@velexis/testing/amadeus";

let stub: AmadeusStub;
beforeAll(async () => {
  stub = await startAmadeusStub();                                 // http://127.0.0.1:<free port>, well under 1 s
  app = await startApi({ env: { AMADEUS_BASE_URL_TEST: stub.url } });
});
afterAll(async () => {
  await app.close();
  await stub.stop();                                               // frees the port
});

it("maps an Amadeus server error", async () => {
  // The OTA backend's Amadeus client forwards X-Stub-Scenario outside production (OBE-018).
  await request(app.server).post("/v1/flight-searches").set(stubScenario("server-error")).send(simpleSearch);
  expect(stub.requests().at(-1)).toMatchObject({ operation: "getFlightOffers", scenario: "server-error", status: 500 });
});
```

| Export | Does |
|---|---|
| `startAmadeusStub({ port = 0, defaultScenario, credentials, clock, timers })` | Starts the stub (`createStubServer` of `@velexis/amadeus-stub`) and resolves when it listens. `port: 0` (the default) picks a free port, so test files run in parallel. The other options go to the stub unchanged: `defaultScenario` (default `success`), `credentials` (only this `{ clientId, clientSecret }` gets a token; default any non-empty pair), `clock` (token expiry and `receivedAt`; the `FakeClock` above fits) and `timers` (the `timeout` scenario's 30 s hold, so a test fires it itself) |
| `stub.url`, `stub.port` | `http://127.0.0.1:<port>`: the value of `AMADEUS_BASE_URL_TEST` for the code under test (any dummy client id and secret works) |
| `stub.requests()` | The recorded requests, oldest first, at most the last 1000 (`AmadeusStubRequest`): `method`, `path` (no query string), `query`, `headers` (lower-case names; `authorization`, `proxy-authorization` and `cookie` are `[REDACTED]`), `operation` (`oauth2Token`, the `AmadeusClient` method name such as `getFlightOffers`, or `undefined` for a 404), `scenario`, `status` (`undefined` while held or when the client went away), `receivedAt`, `durationMs`. Bodies are never recorded, so a client secret or a token never lands in a test's output. `stub.clearRequests()` empties it |
| `stub.setDefaultScenario(name)` | The scenario of every request without the header from now on, token requests included; `"success"` goes back to normal |
| `stub.orders` | The flight orders the stub stored (`list()`, `reset()`) and, since OBE-045, what the airline does to one, which every later read of the order answers: `changeSegment(id, segmentId, { departureAt?, arrivalAt?, bookingStatus? })` (a schedule change) and `cancelByAirline(id)` (every segment `CANCELLED`, the order still readable); the stub's README, [Orders](../../tools/amadeus-stub/README.md#orders) |
| `stub.stop()` | Stops listening, drops the responses the `timeout` scenario holds and every open connection, and resolves when the port is free. Idempotent. Call it in `afterAll`; a stub left running keeps its port until the worker exits |
| `stubScenario(name)` | `{ "X-Stub-Scenario": name }` for `fetch` headers or Supertest's `.set()`. `name` is the stub's `StubScenario` (`success`, `server-error`, `rate-limited`, `timeout`, `sold-out` and `price-changed` of pricing and upsell since OBE-019, and `ticketing-failed`, `version-conflict` and `timeout-lost` of the order operations since OBE-041), so a misspelt name does not compile, and throws a `TypeError` at run time |
| `STUB_SCENARIOS`, `SCENARIO_HEADER`, `OAUTH_TOKEN_PATH`, `TOKEN_OPERATION`, `TOKEN_EXPIRES_IN`, `TIMEOUT_HOLD_MS`, `NO_OFFERS_DESTINATION`, and the types `StubScenario`, `StubCredentials`, `StubClock`, `StubTimers`, `StubOrders`, `StoredOrder`, `AirlineSegmentChange` | Re-exported from the stub, so a package that uses `@velexis/testing/amadeus` does not list `@velexis/amadeus-stub` itself |

Each stub has its own tokens, request log and default scenario: a token of one stub is `401` (code 38190) at another, as a revoked token would be at Amadeus. A header beats the default scenario, so `stubScenario("success")` lets one request opt out of `setDefaultScenario("rate-limited")`. Code under test that does not forward the header (the platform's credential check of PBE-020, for example) is driven with `setDefaultScenario` instead.

`@velexis/amadeus-stub` is a **devDependency** of this package ([ADR-0022](../../docs/mvp/adr/0022-shared-test-support-package.md) item 2; [`tools/ci/check-package-json.mjs`](../../tools/ci/check-package-json.mjs) enforces it), like `@velexis/testing` is of its users. pnpm installs the dev dependencies of every workspace package, so `@velexis/testing/amadeus` finds the stub through this package's own `node_modules`. Turborepo builds the stub before this package (`^build`). The stub loads the specifications of `docs/amadeus-api/` once per process, on the first `startAmadeusStub`.

## PKFare fake: `@velexis/testing/pkfare`

Tests never call PKFare ([ADR-0015](../../docs/mvp/adr/0015-testing-strategy.md); multi-supplier plan §4.15). They start the fake of [`tools/pkfare-stub`](../../tools/pkfare-stub/README.md) (X-058) in their own process, on a free port of `127.0.0.1`, and point the code under test at it. The fake answers PKFare's search, pricing, fare rules and extras pricing from the set the recorder wrote, at the paths the set recorded (`/json/shoppingV10` for Shopping), checks the legacy signature with its own synthetic partner id and key, and never invents a PKFare answer: what no file holds and no test scripted gets the fake's own error, which carries no PKFare code. Its README lists the routes, the scripts and the fake's errors. 2026-12-23 (the wave-92 records): since X-064's order part (`4ee2bbd5`) the fake also answers PKFare's five order operations from its order store, and since OBE-169 (`62601edb`) this package passes `scriptBooking`, `clearOrderScripts`, `orders`, `orderCounts` and `resetOrders` through, with the order side's types; WalletBalance stays the fake's `501` until X-076. 2027-01-01 (the wave-99 records): since X-076 (`06558f03`) the fake answers WalletBalance: with a wallet that a test sets, from a file written from PKFare's page and marked as documentation ([ADR-0015](../../docs/mvp/adr/0015-testing-strategy.md)'s exception), and Ticketing then debits the answer's `payAmount` or, on a shorter balance, answers the documented refusal B022; with none set, PKFare's recorded refusal B207, and Ticketing pays without a balance; only ModifyOrderStatus keeps the fake's `501`. This package does not pass the wallet's methods through yet (`src/pkfare.ts`, in OBE-170's Files). 2027-01-01 (OBE-170): it does: `setWallet`, `clearWallet`, `wallet`, `walletCounts`, `resetWallet` and `scriptWallet` pass through, with the types `FakeWallet` and `FakeWalletCounts` (the table below), so an OTA test sets the balance Check payable reads and counts its reads.

```ts
import { startPkfareFake, type PkfareFake } from "@velexis/testing/pkfare";

let fake: PkfareFake;
beforeAll(async () => {
  fake = await startPkfareFake();                                   // http://127.0.0.1:<free port>
  app = await startApi({ env: { PKFARE_BASE_URL_TEST: fake.url } }); // the host override of OBE-159
});
afterAll(async () => {
  await app.close();
  await fake.stop();                                                // frees the port
});

it("answers PKFare's refusal B009 as the source's failure", async () => {
  fake.script("Shopping", { kind: "refusal", code: "B009" }, { times: 1 });
  // … search …
  expect(fake.requests().at(-1)).toMatchObject({ operation: "Shopping", outcome: "refusal", errorCode: "B009" });
});
```

The test's Velexis PKFare account carries the fake's `FAKE_PARTNER_ID` and its partner key `FAKE_PARTNER_KEY`, encrypted as the platform encrypts it, so the client's legacy `sign` passes the fake's check.

| Export | Does |
|---|---|
| `startPkfareFake({ port = 0, clock, fixtureDir, fixtures })` | Starts the fake (`createPkfareFake` of the fake's package) on the loopback and resolves when it listens. `port: 0` (the default) picks a free port, so test files run in parallel. `clock` is the time and the timers of held answers (default the system clock; a `ManualClock` holds a slow answer or a time-out until the test moves it); `fixtureDir` another fixtures folder, `fixtures` a loaded set (it wins) |
| `fake.url`, `fake.port`, `fake.fixtures` | `http://127.0.0.1:<port>`, the value of `PKFARE_BASE_URL_TEST`; the set served |
| `fake.requests()`, `fake.clearRequests()` | The requests, oldest first, at most the last 1000 (`PkfareFakeRequest`): `method`, `path` (a run of 13 or more digits masked), `operation`, `outcome` (`fixture`, `refusal`, `timeout`, `drop`, `fake-error`), `scenario`, `errorCode`, `status`, `receivedAt`, `durationMs`. Headers and bodies are never kept, so a partner id or a sign never lands in a test's output |
| `fake.script(operation, script, { times })`, `fake.clearScripts(operation?)` | What an operation answers from now on, or for the next `times` requests: a recorded file by its scenario (`{ kind: "fixture", scenario }`), PKFare's refusal by code (`{ kind: "refusal", code }`: the recorded file where the set holds that code, else the code with the fake's own message), a slow answer (`{ kind: "slow", delayMs }`), a time-out (`{ kind: "timeout" }`: the connection is held `TIMEOUT_HOLD_MS`, then dropped) or a dropped connection (`{ kind: "drop" }`). A script it cannot play throws a `TypeError` |
| `fake.scriptBooking(script, { times })`, `fake.clearOrderScripts(orderNum?)` | X-064's order side (OBE-169): what PreciseBooking's next requests answer (replacing the current script), a recorded file by its scenario (`{ kind: "fixture", scenario }`), PKFare's refusal by code, a slow answer or a lost answer before or after the fake's write (`afterWrite`); `{ times }` limits it, and a script it cannot play throws a `TypeError`. `clearOrderScripts` forgets the scripts and pending status changes of one order, or of every order and PreciseBooking |
| `fake.orders()`, `fake.orderCounts()`, `fake.resetOrders()` | The orders of the fake's store, oldest first (copies: `FakeOrder`, its number, status, amounts and hold end); the requests per order and operation and those that named no order of the store (`FakeOrderCounts`); and the store emptied (every order, its scripts and counters, and PreciseBooking's script; numbers are not reused) |
| `fake.setWallet({ currency, available })`, `fake.clearWallet()`, `fake.wallet()` | X-076's wallet (OBE-170): the balance WalletBalance answers from its documented file and an accepted Ticketing debits (`available` a decimal text of at most two decimals, the currency three capital letters, else a `TypeError`); `clearWallet` forgets it, so WalletBalance answers PKFare's recorded B207 again; `wallet()` is a copy, or `undefined` while none is set (`FakeWallet`) |
| `fake.walletCounts()`, `fake.resetWallet()`, `fake.scriptWallet(script, { times })` | WalletBalance's reads that passed the fake's checks, the debits and the refusals of a short balance (`FakeWalletCounts`, `{ reads, debits, refusals }`); `resetWallet` forgets the balance, WalletBalance's script and the counts; `scriptWallet` sets WalletBalance's script, played as `script()`'s (a time-out or a dropped connection, for example) |
| `fake.stop()` | Stops listening, drops held answers and every open connection, and resolves when the port is free. Idempotent. Call it in `afterAll` |
| `withAddedFixtures(set, added)` | The set with the fixtures of `added` beside its own, for answers a test derives at run time from the recorded ones (an answer without solutions, a solution without a member a reader needs). Each goes on its operation's recorded path, under a scenario of its own, with no manifest entry, and is never the operation's default answer; a test scripts it by its scenario and names it as derived. Nothing is written under the fake's `fixtures/` |
| `loadFixtureSet(dir?)`, `FIXTURE_DIR`, `fakeAuthentication()`, `FAKE_PARTNER_ID`, `FAKE_PARTNER_KEY`, `ManualClock`, `SERVED_OPERATIONS`, `TIMEOUT_HOLD_MS`, and the types `FakeScript`, `FakeScriptKind`, `FakeOutcome`, `FakeClock`, `FixtureSet`, `RecordedFixture`, `ScriptOptions`, `ServedOperation`, `PkfareOperation`, the order side's `FakeOrder`, `FakeOrderCounts`, `OrderOperationCounts`, `OrderScript`, `OrderScriptKind`, `OrderScriptOptions` (OBE-169) and the wallet's `FakeWallet`, `FakeWalletCounts` (OBE-170) | Re-exported from the fake, so a package that uses `@velexis/testing/pkfare` does not list the fake itself |

`@velexis/pkfare-stub` is a **devDependency** of this package ([ADR-0022](../../docs/mvp/adr/0022-shared-test-support-package.md) item 2; [`tools/ci/check-package-json.mjs`](../../tools/ci/check-package-json.mjs) enforces it), like the Amadeus stub, and [`tsconfig.json`](tsconfig.json) references it, so `tsc -b` builds it first. An app never names the fake's package, in its code or its comments: the fake's own test `[X-058 AC4]` (`tools/pkfare-stub/test/cli.test.ts`) fails on it; an app's test reaches the fake through `@velexis/testing/pkfare` only (the OTA backend's [`pkfare-search.int.test.ts`](../../ota/backend/test/integration/supply/pkfare-search.int.test.ts)). The helper's own tests: [`pkfare.int.test.ts`](test/integration/pkfare.int.test.ts).

## Stripe: `@velexis/testing/stripe`

Tests never call Stripe and never run the Stripe CLI ([ADR-0015](../../docs/mvp/adr/0015-testing-strategy.md) "Stripe"). A webhook test takes the synthetic event of [`fixtures/stripe/`](fixtures/README.md), changes what it is about, signs it with a secret of its own, and posts the exact signed body, as Stripe would:

```ts
import { randomBytes } from "node:crypto";
import { signedStripeEvent, STRIPE_SIGNATURE_HEADER } from "@velexis/testing/stripe";

const whsec = `whsec_${randomBytes(24).toString("base64url")}`;   // this test's secret, never a committed value
app = await startApi({ env: { STRIPE_WEBHOOK_SECRET_VELEXIS_TEST: whsec } });

it("stores a captured payment once", async () => {
  const { payload, header, event } = signedStripeEvent(
    "payment_intent.succeeded",
    { data: { object: { metadata: { payment_id: paymentId } } } },    // deep-merged into the fixture
    whsec,
  );
  await request(app.server).post("/webhooks/stripe/velexis/test")
    .set(STRIPE_SIGNATURE_HEADER, header).set("Content-Type", "application/json")
    .send(payload)                                                     // the signed string, byte for byte
    .expect(200);
  // event.id is "evt_test_pi_succeeded": send the same payload again to test de-duplication.
});
```

| Export | Does |
|---|---|
| `signedStripeEvent(type, overrides, secret, { timestamp })` | Deep-merges `overrides` into a fresh copy of the fixture of `type`, serialises the event **once** (`JSON.stringify(event, null, 2)`, the way Stripe formats deliveries) and returns `{ payload, header, event }`: the body, the `Stripe-Signature` header from `stripe.webhooks.generateTestHeaderString` (`t=<unix seconds>,v1=<HMAC-SHA256 of "t.payload">`), and the signed event parsed back (a copy). `timestamp` is Unix seconds or a `Date`, default now (`Date.now()`, so Vitest's fake timers move it). Throws a `TypeError` for an unknown type, an empty secret or overrides that are not a plain object, and a `RangeError` for a bad timestamp; no message repeats the secret |
| `stripeFixture(type)` | The unsigned fixture, a fresh copy on every call (the file is read once per process): for example the object a mocked `stripe.paymentIntents.retrieve` returns when the processor re-fetches it |
| `stripeFixturePath(type)`, `STRIPE_FIXTURES_DIR` | The fixture files, `fixtures/stripe/<type>.json` |
| `STRIPE_FIXTURE_EVENT_TYPES`, `StripeFixtureEventType` | The ten event types with a fixture: every event type of the webhook table in [`architecture.md`](../../docs/mvp/architecture.md#d-stripe-webhooks-platform-billing-vs-ota-payments) §5 (d) |
| `StripeFixtureEvent<T>`, `StripeEventOverrides<T>` | The `stripe` type of an event of type `T` (`Stripe.PaymentIntentSucceededEvent`, …), and the overrides it accepts, so a misspelt field or a wrong status does not compile |
| `STRIPE_TEST_TENANT_ID`, `STRIPE_TEST_ACCOUNT_ID`, `STRIPE_SIGNATURE_HEADER` | `ten_test_alpha` (the fixtures' tenant), `acct_test_alpha` (the Connect fixtures' account), `Stripe-Signature` |
| `scanStripeFixture(text)` | The checks every committed fixture passes: no Stripe API key or `whsec_` secret, no `@` outside `example.com`, no run of 13 or more digits (card numbers, also grouped with spaces or dashes), no `"livemode": true`. Returns the findings (kind, line, column), never the values |

**Overrides.** A plain object is merged key by key, at any depth; any other value (a string, a number, `null`, an array) replaces the fixture's value, so an array is always given whole; `undefined` removes the key (`{ data: { object: { metadata: { velexis_tenant_id: undefined } } } }` for an event without a tenant). Typical changes: `id` for a second, distinct event; `livemode: true` for a live event on a test endpoint; `account: "acct_…"` for the Connect endpoints; `data.object.status` for a stale event body. A key named `__proto__` is kept as data.

**Send `payload` as it is.** The header signs that exact string. A receiver that parses JSON before verifying, or a test that sends `event` (Supertest re-serialises objects), fails verification, which is what `constructEvent` must do on a changed body. To test a forged or tampered delivery, change `payload` after signing, or sign with another secret.

`stripe` is a **devDependency** of this package (18.x, exact, as [`tech-stack.md`](../../docs/mvp/tech-stack.md) pins it), like the Amadeus stub: `@velexis/testing/stripe` finds it in this package's own `node_modules`, and the backends list their own runtime `stripe`. The fixtures carry the API version of that `stripe` (`Stripe.API_VERSION`); when it moves, refresh them ([`fixtures/README.md`](fixtures/README.md#refreshing-a-fixture-from-stripe-trigger)). For webhooks from a real Stripe test account during development, see `tools/dev/stripe-listen.sh` ([`local-development.md`](../../docs/mvp/local-development.md) §6).

## Environment

| Variable | Used by | From |
|---|---|---|
| `TEST_DATABASE_ADMIN_URL` | the global setup, `createTestDatabase`, `drop()` | the environment (CI services), else the `.env.local` files of the package under test and of the repository root (`loadDevEnvFiles`, never in production) |
| `REDIS_URL` | `useRedis` | the same |
| `MAILPIT_API_URL` | `mailpit` and `waitForMessage`, read on first use (`http://127.0.0.1:8025` in the root `.env.example`) | the same |
| `SMTP_URL` | this package's Mailpit integration tests, which send with nodemailer (`smtp://127.0.0.1:1025`) | the same |
| `VITEST_POOL_ID` | `useRedis` | set by Vitest in every worker |

All are read through [`@velexis/config`](../config/README.md); values are never printed. Turborepo passes all but `VITEST_POOL_ID` through to `pnpm test:int` (`turbo.json`). The role passwords are not variables: see the table above.

## Commands

| Command | Does |
|---|---|
| `pnpm --filter @velexis/testing build` | `tsc -b` to `dist/` |
| `pnpm --filter @velexis/testing test` | Unit tests (no PostgreSQL, Redis or Mailpit): the response check on the OTA document and on fixtures, `schemas.sql`, roles, clock, builders, Redis indexes, the Mailpit client against a fake Mailpit and a fake timer, the signed Stripe fixtures and their scan, the supply rows' ids and statements against a recording client |
| `pnpm --filter @velexis/testing test:int` | Integration tests on PostgreSQL 16, Redis 7, Mailpit, the in-process Amadeus stub and (OBE-160) the in-process PKFare fake (`vitest.int.config.ts`, with the package's own global setup), and the supply rows on a clone as `velexis_platform_app` and `velexis_migrator`. Build the workspace first (`pnpm build`): the tests load `@velexis/db`, `@velexis/amadeus-stub` and `@velexis/pkfare-stub` from their `dist/` (`pnpm test:int` at the root builds them through Turborepo) |
| `pnpm --filter @velexis/testing typecheck` / `lint` | `tsc --noEmit` (sources and `test/`) / ESLint |

`turbo.json` gives this package's `test` task its own inputs (`@velexis/testing#test`): the OpenAPI documents, `redocly.yaml`, `deploy/postgres/*.sql`, the `.env.example` files, the migration folders and `docs/mvp/architecture.md` (the webhook table the Stripe fixtures must cover), so a change there reruns the tests instead of replaying a cached pass.

## Tests of X-015

| Acceptance criterion | Test |
|---|---|
| AC1: two integration test files running in parallel each get their own database with `tenant_alpha` and `tenant_beta`, and changes in one are invisible to the other | [`test-database.int.test.ts`](test/integration/test-database.int.test.ts) and [`test-database-parallel.int.test.ts`](test/integration/test-database-parallel.int.test.ts): both files clone, write customers into both tenants through `tenantTx` as `velexis_ota_app`, meet at a barrier ([`parallel-isolation.ts`](test/integration/parallel-isolation.ts)) so they provably run at the same time, and each finds only its own rows. Also: the clone's schemas, owners, ledgers and grants, every role's login, and two concurrent clones in one file |
| AC2: the template is built once per run; each clone takes less than 1 s locally | `builds the template once per run and clones it in less than 1 s` (one template per run id; four clones timed) |
| AC3: `drop()` removes the database even while connections are open | `drop() removes the database while connections of every role are open (WITH (FORCE))`: one open session per role, one of them in a transaction |
| AC4: `expectResponseToMatch("getBooking", { status: 200, body: { foo: 1 } })` fails naming the missing required properties | [`openapi-response.test.ts`](src/openapi-response.test.ts): every `required` property of `Booking` is named as `/<property>: required property is missing`; the document's own `BookingExample` passes |
| AC5: `schemas-sql.test.ts` fails when the files differ and passes on the committed files | [`schemas-sql.test.ts`](src/schemas-sql.test.ts): the committed files, then changed, dropped and added statements, comments, whitespace and meta-commands |

The integration config runs the files in parallel in four forked workers (`maxWorkers: 4`): each file gets a fresh fork, and Vitest 4's own pool starts the next queued file whenever fewer than four files run, so a file that waits for its partner never keeps the partner queued (PBE-070). Under Vitest 3, Tinypool also needed `minForks: 4`: with `minForks: 2`, the fast files could end while two files waited for their queued partners (two busy forks, two queued files), so no fork was started until the waiting files gave up (found with X-027's sixth file). The barrier waits at most 60 s for the other file, so run the two `test-database` files together (`pnpm test:int` does).

## Tests of X-025

| Acceptance criterion | Test |
|---|---|
| AC1: an integration test sends one e-mail with `nodemailer` to Mailpit and finds it with `waitForMessage` by recipient and subject regex, with its verification link extracted | [`mailpit.int.test.ts`](test/integration/mailpit.int.test.ts) `finds an e-mail sent with nodemailer by recipient and subject regex, with its link`: nodemailer to `SMTP_URL`, `waitForMessage({ to: uniqueEmail("verify"), subject: /^Verify your e-mail/ })` returns the e-mail with nodemailer's Message-ID, and `extractLinks` gives the link of the HTML and text parts once; `search` and `get` find the same e-mail |
| AC2: `waitForMessage` for a recipient that never gets mail fails after the timeout with a readable message | [`mailpit.int.test.ts`](test/integration/mailpit.int.test.ts): `fails after the timeout with a readable message for a recipient that never gets mail` (a `MailpitTimeoutError` after 300 ms, not before, with the message above) and `lists the messages to the recipient that it did see when none has the subject`; [`mailpit.test.ts`](src/mailpit.test.ts) checks the exact message, the 100 ms polling, the default 5 s and the last wait cut to the deadline on a fake timer |
| AC3: two parallel test files using `uniqueEmail` never see each other's messages | [`mailpit.int.test.ts`](test/integration/mailpit.int.test.ts) and [`mailpit-parallel.int.test.ts`](test/integration/mailpit-parallel.int.test.ts): each file sends to its own `uniqueEmail("parallel")` address with the **same** subject, waits until the other file's e-mail is in Mailpit too (the subject carries the run id, so Mailpit is the meeting point and the files provably run at the same time; [`mailpit-isolation.ts`](test/integration/mailpit-isolation.ts)), and then finds only its own e-mail by its address, with `waitForMessage` and `search` |

The unit tests ([`mailpit.test.ts`](src/mailpit.test.ts)) also cover the exact recipient and subject matching over Mailpit's substring search, the query and path of each call, credentials and `--webroot` in the URL, the errors for a Mailpit that is down, slow or not Mailpit, `uniqueEmail`'s labels, `extractLinks` on every way of writing a link, `waitForMessage` under `vi.useFakeTimers()`, and the `./mailpit` export. Like the `test-database` files, run the two `mailpit` files together: each waits at most 60 s for the other (`pnpm test:int` does).

## Tests of X-027

| Acceptance criterion | Test |
|---|---|
| AC1: an integration test starts the stub on a random port, gets a token, runs a search with and without `stubScenario("server-error")`, and asserts on `requests()` | [`amadeus.int.test.ts`](test/integration/amadeus.int.test.ts) `starts the stub on a random port, gets a token and searches with and without stubScenario("server-error"), asserting on requests()`: `startAmadeusStub()` on port 0, a client-credentials token, `GET /v2/shopping/flight-offers` answered `200` with two offers (`max=2`), the same search with `stubScenario("server-error")` answered `500` code 141, and `requests()` holding the three requests with method, path, query, redacted `authorization`, the scenario header, operation, scenario and status, and neither the token nor the client secret |
| AC2: `stop()` frees the port, so the same test can run twice in one process | [`amadeus.int.test.ts`](test/integration/amadeus.int.test.ts) `stop() frees the port, so the same test runs twice in one process`: runs the AC1 steps, holds a token request with the `timeout` scenario, stops (twice: idempotent), sees the held request dropped, nothing listening and the port free (a plain `net` server listens on it), then runs the AC1 steps again on a new stub on **that** port, where the first stub's token is `401` code 38190, and stops it too |

The same file also checks `setDefaultScenario` (token requests included, and the header winning), that `defaultScenario`, `credentials`, `clock` (token expiry on a `FakeClock`, code 38192) and `timers` (a manual timer fires the 30 s hold, `504`) reach the stub, `stubScenario` for every scenario (a misspelt name fails `tsc` through `@ts-expect-error`, and throws at run time), the `./amadeus` export, the re-exported names, and that the stub is a devDependency only.

## Tests of X-028

| Acceptance criterion | Test |
|---|---|
| AC1: `stripe.webhooks.constructEvent(payload, header, secret)` accepts every fixture, and rejects a payload changed after signing | [`stripe.test.ts`](src/stripe.test.ts) `constructEvent accepts the signed <type> fixture` (each of the ten types; also as a `Buffer`, and the verified event equals the fixture) and `constructEvent rejects the <type> fixture when the payload is changed after signing` (each type: one value changed, the id changed, whitespace appended, re-serialised without indentation, one byte removed); `constructEvent rejects another secret, a changed timestamp and a timestamp outside the tolerance` |
| AC2: the fixtures cover every event type of the webhook table, and none contains a real key, e-mail address or card number (a scan for `sk_live`, `@` outside `example.com` and 13–19 digit runs) | [`stripe.test.ts`](src/stripe.test.ts) `cover every event type of the webhook table in architecture.md §5 (d), one file per type` (parses the table, so a new row without a fixture fails), `<type> contains no real key, e-mail address or card number` (each type), and `the scan fails on a fixture copy with a live key, a real-looking e-mail address and a card number` |
| AC3: `shellcheck -S style tools/dev/stripe-listen.sh` is clean | Run by hand with ShellCheck 0.9.0 (the CI runner's version) and 0.11.0; no CI job runs it yet ([`local-development.md`](../../docs/mvp/local-development.md) §7) |

The same file also checks the signature scheme against an independent HMAC-SHA256, the deep merge (siblings kept, arrays and scalars replaced, an expanded object over an id, `null` over an object, `undefined` removes, `__proto__` stays data), that the fixture never changes, the timestamp option and fake timers, the errors, the override types (`@ts-expect-error`), that every fixture is a test-mode event of `Stripe.API_VERSION` whose ids are all `<prefix>_test_…`, where each fixture carries its tenant, and the `./stripe` export.

## Tests of X-075

| Acceptance criterion | Test |
|---|---|
| AC1: every connection and Velexis Amadeus account that a test, the load test or a seed writes has its supply source (an `ssr_` id) and a `sup_` supply id, and every such connection names its `provider`; a `velexis` connection shares its account's source, a `tenant` one has its own | [`supply-rows.test.ts`](src/supply-rows.test.ts): `newSupplySourceId` against the contract's `SupplySourceId` pattern and `0005`'s CHECK `ssr\_%`, `newSupplyId` against `0005`'s CHECK `^sup_[0-9A-HJKMNP-TV-Z]{16}$` (each pattern also read from the platform document and from `0005` itself, so a changed source fails the test), and the statement of each function; [`supply-rows.int.test.ts`](test/integration/supply-rows.int.test.ts): the account's `velexis` source of `amadeus` and its one current supply id (as both roles, and live), a `velexis` connection on its account's source, a `tenant` one on a new source of its own OTA, the switches `velexis` → `tenant` → `tenant` → `velexis` → `tenant` with no source ever changed, nothing written for a refused row, and what `0008` keeps (a source with a supply id is never deleted, supply ids are never deleted, a source keeps its owner, an account's source is a `velexis` source of `amadeus`, a `tenant` row on another OTA's source is refused). The OTA backend's builders: [`ota/backend/test/integration/supply/platform-rows.int.test.ts`](../../ota/backend/test/integration/supply/platform-rows.int.test.ts). The seeds' and the harness's own tests: [`platform/backend/test/integration/dev/dev-seed.int.test.ts`](../../platform/backend/test/integration/dev/dev-seed.int.test.ts) (the account's source and supply id written in the transaction of its audit row `amadeus_account.created`), [`ota/backend/test/integration/dev/dev-seed.int.test.ts`](../../ota/backend/test/integration/dev/dev-seed.int.test.ts), [`tools/e2e/test/seed.test.ts`](../../tools/e2e/test/seed.test.ts) and [`tools/e2e/test/ota.test.ts`](../../tools/e2e/test/ota.test.ts) |
| AC2: outside the two row builders, no test or end-to-end harness file inserts a `platform.supplier_connections` or `platform.amadeus_accounts` row | The `! grep` clause of X-075's Verify over `ota/backend/test`, `platform/backend/test` and `tools/e2e/support` |
| AC3: no assertion of a moved file changes | The OTA integration files and the load test change setup lines only; both backends' `test:int` run the same tests |
| AC4: a second run of each `dev:seed` changes nothing | Both `dev-seed.int.test.ts` files: the sources and supply ids are counted after a second run |

## Dependencies

| Package | Version | Why |
|---|---|---|
| `@velexis/config`, `@velexis/db`, `@velexis/api-types` | workspace | Environment, the migration runner and `tenantTx`, the typed `operationId`s |
| `pg` | 8.23.1 | Creating, cloning and dropping databases (as in `@velexis/db`) |
| `ioredis` | 5.11.1 | `useRedis` (as in the backends, [`tech-stack.md`](../../docs/mvp/tech-stack.md)) |
| `ajv`, `ajv-formats` | 8.20.0, 3.0.1 | Response validation ([`tech-stack.md`](../../docs/mvp/tech-stack.md) §2, ADR-0006) |
| `yaml` | 2.9.1 | Parsing the OpenAPI documents |
| `vitest` | 3.2.7 (peer and dev) | `inject` for the template's name. A peer, so the test files and this package share one Vitest; it is ESM-only, so this CommonJS package loads it with `import()` |
| `@velexis/amadeus-stub` | workspace (dev) | The Amadeus stub that `@velexis/testing/amadeus` starts ([ADR-0022](../../docs/mvp/adr/0022-shared-test-support-package.md) item 5); a devDependency only (item 2) |
| `@velexis/pkfare-stub` | workspace (dev) | The PKFare fake that `@velexis/testing/pkfare` starts (OBE-160; [ADR-0022](../../docs/mvp/adr/0022-shared-test-support-package.md) item 5); a devDependency only (item 2) |
| `nodemailer` | 10.6.0 (dev; 10.5.0 until Dependabot PR #54, merged 2026-11-20; 10.3.1 until Dependabot PR #42, merged 2026-11-19) | Sending the e-mails of this package's Mailpit integration tests, as the backends send theirs ([`tech-stack.md`](../../docs/mvp/tech-stack.md): `nodemailer` 10.x, OBE-093). It ships its own type declarations, so there is no `@types/nodemailer`. `@velexis/testing/mailpit` itself needs no library: Node's `fetch` |
| `stripe` | 18.5.0 (dev) | `stripe.webhooks.generateTestHeaderString` for `@velexis/testing/stripe`, and the event types ([`tech-stack.md`](../../docs/mvp/tech-stack.md): `stripe` 18.x); a devDependency only, like the Amadeus stub |
