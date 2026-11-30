# Tenant migrations

The SQL migrations of the tenant schemas. Every OTA has its own schema `tenant_<key>`, and every tenant schema gets the same files, in the same order, from `0001`. The migration runner of `@velexis/db` applies them ([`packages/db/README.md`](../../../packages/db/README.md#migrations-velexisdbmigrate-and-migratejs)). The `platform` and `reference` schemas have their own sets in [`platform/backend/migrations/`](../../../platform/backend/migrations/README.md).

Design: [ADR-0004](../../../docs/mvp/adr/0004-postgresql-schema-per-tenant.md) (schema per tenant, roles, migration ownership), [ADR-0005](../../../docs/mvp/adr/0005-data-access-kysely-sql-migrations.md) (plain SQL, baselines, runner), [ADR-0021](../../../docs/mvp/adr/0021-migration-cli-and-repeatable-grants.md) (CLI), [OADR-0007](../../docs/adr/0007-tenant-migration-runner-and-provisioning-worker.md) (provisioning worker), [db README §3–§4](../../../docs/velexis-sdk/db/README.md), [`conventions.md` §9](../../../docs/mvp/conventions.md#9-database-migrations), [`../../docs/data-model.md`](../../docs/data-model.md).

## Files

| File | What |
|---|---|
| `tenant/0001_baseline.sql` | Byte-for-byte copy of [`docs/velexis-sdk/db/tenant.sql`](../../../docs/velexis-sdk/db/tenant.sql): the 42 tenant tables, including the schema's own ledger `schema_migrations` |
| `tenant/0002_add_mvp_tenant_deltas.sql` | All MVP tenant deltas, phase `expand` (OBE-008): the SQL block of [`data-model-migration-0002.md`](../../docs/data-model-migration-0002.md) §2, byte for byte (airline-card payments, checkout pricing mode, booking reconciliation, storefront settings columns, the tables `storefront_assets` and `storefront_pages`); the reasons are in [`data-model.md`](../../docs/data-model.md) §3 |
| `tenant/0003_add_booking_sync_claim.sql` | `bookings.sync_claimed_at` (the claim of the booking sync and the refreshes, instead of `booking.sync_requested` events) and `bookings.sync_changes` (what the last synchronisation changed), phase `expand` (FIX-W27-SYNC, lead decision (3) of 2026-10-23); the reasons are in [`data-model.md`](../../docs/data-model.md) §3.7 |
| `tenant/0004_add_payment_card_fee_lines.sql` | `payments.card_fee_lines` (the card fee's lines, each with whether a cancellation refunds it), phase `expand` (FIX-W28-CANCEL, lead decision (2) of 2026-10-23, second batch); the reasons are in [`data-model.md`](../../docs/data-model.md) §3.8 |
| `tenant/0005_add_cancellation_claim_tighten_calling_codes.sql` | `bookings.cancellation_claimed_at` (a cancellation's claim, which holds the ticketing claims back until its outcome) and the calling-code CHECKs of `customers` and `saved_travelers` narrowed to one to three digits (counted first: a row of four digits stops the migration with the table, the column and the count, nothing rewritten), phase `contract` (FIX-W31-OTA, lead decision (1) of 2026-10-27); the reasons are in [`data-model.md`](../../docs/data-model.md) §3.9 |
| `tenant/0006_…` | Reserved for OBE-105 (milestone M6, after the launch): on an existing schema it applies after `0007` and the later files of M7 |
| `tenant/0007_add_offer_source_columns.sql` | The supply source of a stored offer and a priced offer (`supplier` NOT NULL with `DEFAULT 'amadeus'`, no CHECK of the suppliers; `supply_id` and `supplier_offer_ref` nullable), the Amadeus columns nullable with a CHECK that keeps them on an Amadeus row, and the table `flight_search_sources` (one row per search and source), phase `expand` (OBE-113; the lead's rulings S1, S2, S12 and S16). No row is rewritten or filled: OBE-147's batched job fills `supply_id`, and OBE-215 (M8) is the contract step; the reasons are in [`data-model.md`](../../docs/data-model.md) §3.10 |
| `tenant/0008_allow_platform_staff_actor.sql` | The `staff_actions` actor `platform_staff` (a holder of the reconciliation role of Velexis staff, through the support interface): `actor_type` and `staff_actions_actor_ck` take it with the platform account's id by value (`actor_id = account_id = acc_…`, no staff id or role), each CHECK added `NOT VALID`, the old one dropped and the new one validated, phase `expand` (OBE-196). Numbered after OBE-113's `0007`; `0006` is reserved for OBE-105, and the runner needs no unbroken sequence. The reasons are in [`data-model.md`](../../docs/data-model.md) §3.11 |
| `tenant/0009_add_booking_source_columns.sql` | The supply source of a booking: `supplier` NOT NULL with `DEFAULT 'amadeus'` and no CHECK of the suppliers, `supply_id` nullable (the `sup_` prefix CHECK of `0007`), and `supplier_order_ref` nullable with no length limit and no pattern, phase `expand` (OBE-125; the lead's rulings S1, S2 and S12; the number `0009` and that type of `supplier_order_ref` are Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change it; 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals")). No row is rewritten or filled: `hasSupplierOrder` (`src/bookings/supplier-order.ts`) reads `supplier_order_ref` or, for an Amadeus booking without it, `amadeus_order_id`; OBE-147's batched job fills the old rows, and OBE-215 (M8) is the contract step. The reasons are in [`data-model.md`](../../docs/data-model.md) §3.12 |
| `tenant/0010_add_booking_supplier_fence.sql` | The supplier fence of the bookings: the CHECK `bookings_supplier_fence_ck` (a booking of any supplier but Amadeus holds no `amadeus_order_id`, no `ticketing_next_attempt_at` and no `reconcile_until`; no list of suppliers), added `NOT VALID` and then validated, phase `expand` (OBE-145; plan key BM3-04). The number `0010` is Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it; `0006` stays reserved for OBE-105, and the next free number is `0011`. The CHECK's predicate is the block's step 3, accepted with the owner's go for wave 75 on 2026-11-29 (ADR-0030 item 26). No row is rewritten; the reasons are in [`data-model.md`](../../docs/data-model.md) §3.14 |

The file and its document never drift apart: change both in the same commit, before the file is merged (never after). Changes found later take the next free number (`0003_…`).

The ledger of each schema is its own `schema_migrations` table, created by the baseline: one row per applied file (the file name without `.sql`, the description, the SHA-256 of the file, the phase, the status and the timing). It is the source of truth and travels with the schema in dumps. The platform keeps a mirror in `platform.tenant_schema_migrations`, fed by the OTA worker's `tenant.provisioned` and `tenant.migrated` events ([OADR-0007](../../docs/adr/0007-tenant-migration-runner-and-provisioning-worker.md)); the OTA backend never writes it.

## Naming

- `NNNN_verb_object.sql`: four digits and a snake_case name, with the next free number of the set (`0002_add_mvp_tenant_deltas.sql`). Files are applied in name order. Two files with the same number fail the run.
- There are **no repeatable files** (`R__…`) in the tenant set: the runner rejects them. Tenant privileges are granted per schema by provisioning, not by migrations.
- Any other `.sql` name is an error. Other files are ignored.

## Headers

Every file starts with its phase and a one-line description:

```sql
-- velexis:phase expand
-- Add the MVP tenant deltas
```

- The phase is `expand`, `migrate` or `contract` (below). It is stored in the ledger.
- Add `-- velexis:no-transaction` to the header for `CREATE INDEX CONCURRENTLY`. The runner then runs the statements one by one outside the schema's transaction and records the file afterwards, so write them idempotently (`IF NOT EXISTS`).
- Any other `-- velexis:` line in the header is an error. A file never contains `BEGIN`, `COMMIT`, `ROLLBACK` or another transaction statement: the runner owns the transaction.
- `0001_baseline.sql` is the exception: it is a byte copy of the reference DDL, so it has **no** header and counts as `expand`.

## Writing a migration

- **Unqualified names** (`bookings`, not `tenant_acme.bookings`). The runner sets the schema with `set_config('search_path', '<schema>, reference', true)` for the transaction. A migration never sets `search_path` itself, never names another schema except `reference`, and only refers to `reference` rows by value: no foreign key leaves the tenant schema.
- **No grants.** Tables belong to `velexis_provisioner`, and provisioning sets default privileges that give `velexis_ota_app` `SELECT, INSERT, UPDATE, DELETE` on every table, and access to every sequence, created later. A migration never names a role.
- It must run on an **empty** schema (a new OTA) and on a **populated** one (an OTA with bookings).
- Statuses are `text` + `CHECK`, never PostgreSQL enums. Every new table and column gets a `COMMENT ON`, in the style of the reference DDL.
- **Expand / migrate / contract.** The fan-out runs while the previous release still serves requests, so the code must work with schema versions N-1 and N:
  - *expand*: add nullable columns, tables and indexes (`CONCURRENTLY` on large tables); extend a CHECK list by adding the new constraint `NOT VALID`, then `VALIDATE CONSTRAINT`;
  - *migrate*: the code writes both shapes; backfills of tenant data run as batched jobs per tenant, **not** inside the migration;
  - *contract*: drop old columns or constraints in a **later release**, once every tenant reports the version.
- **Never edit a merged file.** The runner verifies the checksum of every applied file. An edited file fails that schema: provisioning reports it as non-retryable, and the fan-out counts the schema as failed. Fix forward with a new file.
- **Never edit the baseline** or `docs/velexis-sdk/db/tenant.sql`. The unit test `packages/db/src/migrate/baselines.test.ts` and the CI guard (`cmp`) fail when the baseline differs from its reference file by one byte.

## How they are applied

Each schema is migrated in **one transaction** of its own (ADR-0005, db README §4); only a `no-transaction` file runs outside it (Headers above):

1. `SET LOCAL ROLE velexis_provisioner`, so every tenant object has one owner whoever connects (ADR-0021);
2. `SET LOCAL lock_timeout = '5s'`, `SET LOCAL statement_timeout = '10min'`;
3. `pg_advisory_xact_lock(hashtext(schema))`;
4. `set_config('search_path', schema || ', reference', true)`;
5. verify the checksums of the applied files, apply the pending ones, insert their ledger rows, `COMMIT`.

A new OTA's schema is created in the same transaction (`CREATE SCHEMA … AUTHORIZATION velexis_provisioner`, then the grants and default privileges for `velexis_ota_app`), so a schema is complete or absent.

| Command | Does |
|---|---|
| `pnpm db:migrate:tenants` | Applies the pending files to every tenant schema whose tenant is `provisioning`, `active` or `suspended`, 4 schemas at a time. It continues past a failed schema and exits `3` when more than 10 % fail. |
| `node dist/cli/migrate.js tenants --dir <release>/migrations/tenant` | The same fan-out, run by `velexis-deploy` after the platform and reference sets and before the apps restart |
| `node dist/cli/migrate.js tenant --schema tenant_<key> --dir … [--create]` | One schema: provisioning, tests, repairs |

The `tenants` and `tenant` commands call the library functions `migrateTenants` and `migrateTenantSchema` ([`packages/db/README.md`](../../../packages/db/README.md#tenant-schemas-migratetenantschema-and-migratetenants), X-013). The OTA worker calls `migrateTenantSchema` with `DATABASE_PROVISIONER_URL` when it provisions an OTA; the CLI connects with `DATABASE_MIGRATOR_URL` only. Run `pnpm db:migrate` (platform and reference) first.

Every migration pull request runs `pnpm db:migrate:tenants` on a fresh schema and on one at the previous version, commits the regenerated table types (`pnpm db:codegen`) and adds or updates an integration test that uses the change ([`conventions.md` §9](../../../docs/mvp/conventions.md#9-database-migrations)).

## Tests

- `packages/db/src/migrate/baselines.test.ts`: the baseline has the SHA-256 of `tenant.sql`, and the runner accepts the folder.
- `packages/db/test/integration/baselines.int.test.ts`: applied to `tenant_alpha` on a fresh database, the set gives the 42 tables of the baseline, the 2 of `0002` and the one of `0007` (`0008`, `0009` and `0010` add none), owned by `velexis_provisioner`, and their ledger rows; with the provisioning grants `velexis_ota_app` writes and reads a tenant table, and `velexis_platform_app` has no privilege at all on the schema. The grants and default privileges of provisioning itself are tested with `migrateTenantSchema` in `packages/db/test/integration/tenants.int.test.ts` (X-013).
- [`../test/contract/migration-0002.contract.test.ts`](../test/contract/migration-0002.contract.test.ts) (`pnpm --filter @velexis/ota-backend test`): `0002` is the SQL block of its document byte for byte (it fails on a one-character difference and names the line), starts with `-- velexis:phase expand`, ends with one newline, is read by the runner as a transactional `expand` file, follows the rules above (no `GRANT` or role, no `search_path`, no other schema, no transaction statement, expand only: an allow-list of statement kinds on unqualified names, a default for every `NOT NULL` column it adds, nothing dropped but the replaced CHECKs, every new CHECK validated; a `COMMENT ON` for every new table and column), and the generated table types contain its tables and columns.
- [`../test/integration/migrations/tenant-0002.int.test.ts`](../test/integration/migrations/tenant-0002.int.test.ts) (`pnpm --filter @velexis/ota-backend test:int`): the tests of [`data-model-migration-0002.md`](../../docs/data-model-migration-0002.md) §3 (from scratch against the generated types; the upgrade of a schema at N-1 with rows by the deploy fan-out, which ends with the catalogue of a fresh schema; the airline-card CHECK; the `RESTRICT` asset references; page uniqueness and `published_at`; the ledger row), and a tenant provisioned by the worker after it, whose `velexis_ota_app` writes `storefront_assets` and `storefront_pages` through the default privileges of provisioning; the columns of `0003` and `0004`; and `0005` (FIX-W31-OTA) on a schema at version N-1, with calling codes of one to three digits (the CHECKs replaced, the rows kept, four digits refused afterwards) and with four-digit ones (the exception names the table, the column and the count, the schema stays at `0004`, nothing rewritten).
- [`../test/integration/migrations/tenant-0007.int.test.ts`](../test/integration/migrations/tenant-0007.int.test.ts) (`pnpm --filter @velexis/ota-backend test:int`): `0007` (OBE-113) on an empty schema (every new column with its type, NOT NULL and default, the two Amadeus CHECKs validated, a comment on each) and on a populated schema at `0005` upgraded by the deploy fan-out (no table or row rewritten, every row an Amadeus row, an insert of the previous release still one, the catalogue of a fresh schema); a row of another supplier stored as given with its reference kept whole; the CHECKs; the outcome set and the cascade of `flight_search_sources`; and the insert helpers and readers of the shopping repositories.
- [`../test/integration/migrations/tenant-0008.int.test.ts`](../test/integration/migrations/tenant-0008.int.test.ts) (`pnpm --filter @velexis/ota-backend test:int`): `0008` (OBE-196) on a schema at the previous version with a row of every actor the console writes (expand, one transaction, the rows kept, both CHECKs validated, the old inline CHECK of `actor_type` gone), and the rule of the actor `platform_staff` (`actor_id` equals `account_id`, an `acc_` id, no staff id or role), the four actors of before taken as before.
- [`../test/integration/migrations/tenant-0009.int.test.ts`](../test/integration/migrations/tenant-0009.int.test.ts) (`pnpm --filter @velexis/ota-backend test:int`): `0009` (OBE-125) on an empty schema (the three columns with their type, NOT NULL, default and no length limit, the prefix CHECK of `supply_id`, no CHECK of the suppliers, a comment on each) and on a populated schema at `0008` upgraded by the deploy fan-out (no table or row rewritten, every booking an Amadeus booking, an insert of the previous release still one, the catalogue of a fresh schema); `hasSupplierOrder` as a row and as a query fragment (true for an Amadeus booking with only `amadeus_order_id` and for one with only `supplier_order_ref`, false for neither and for another supplier's with only `amadeus_order_id`); and `BookingsRepository.insertBooking`, which writes the source it is given and refuses one without a supplier. Its rule's rows are stored on a schema at `0009`, as `0010` refuses another supplier's booking that holds `amadeus_order_id`.
- [`../test/integration/migrations/tenant-0010.int.test.ts`](../test/integration/migrations/tenant-0010.int.test.ts) (`pnpm --filter @velexis/ota-backend test:int`): `0010` (OBE-145) on an empty schema (the CHECK validated, with its comment, naming Amadeus once and no list of suppliers) and on a populated schema at `0009` upgraded by the deploy fan-out (no table or row rewritten, the catalogue of a fresh schema); an insert or an update that gives a booking of the fake source or of an unknown supplier any one of the three columns fails on the CHECK, an Amadeus booking keeps all three; and a schema at `0009` that holds such a row stops there, nothing changed. [`../test/integration/supply/job-fence.int.test.ts`](../test/integration/supply/job-fence.int.test.ts) tests the fence of the job queries.
