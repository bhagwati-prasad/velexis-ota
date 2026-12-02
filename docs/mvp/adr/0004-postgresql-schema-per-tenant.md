# ADR-0004: PostgreSQL schema per tenant

**Status:** Accepted
**Date:** 2026-10-12
**Deciders:** Product owner (schema per OTA, ownership), lead architect (roles and MVP simplifications)
**Revisions:** 2026-10-12 (planning review): a fourth role, `velexis_provisioner`, takes tenant provisioning away from `velexis_migrator`; the `accounts` columns readable by the OTA role are listed explicitly and exclude every secret and hash. 2026-11-27 (PBE-078): the OTA role also reads listed columns of the supply registry (dated note under Database roles). 2026-11-28 (PBE-079): the OTA role also reads listed columns of Velexis's supplier accounts (dated note under Database roles). 2026-11-29 (PBE-080): a supply id is the one id that is no prefixed ULID (dated note under "Kept from the reference design"). 2026-12-01 (PBE-088): the OTA role reads three of the four tables of Velexis's supply rules (`supply_rules`, `supply_rule_sources`, `supply_rule_tenants`), granted by `R__ota_read_access.sql` with their only reader.

## Context

[`decisions.md`](../decisions.md) §5 chooses one PostgreSQL schema per OTA (`tenant_<key>`) as designed in [`docs/velexis-sdk/db/README.md`](../../velexis-sdk/db/README.md). That design was validated on PostgreSQL 16 with the baseline DDL in `platform.sql` (16 tables), `reference.sql` (7) and `tenant.sql` (42). It covers provisioning, the migration runner, request routing with `SET LOCAL search_path`, background jobs, backups and security.

The design assumes one NestJS app with DML on everything. The MVP has two backends with split ownership and runs on a single VM ([ADR-0003](0003-six-components-two-nestjs-backends.md), [ADR-0007](0007-single-vm-without-docker.md)). This ADR records what we keep, what we change, and the database roles.

## Decision

### Kept from the reference design

- Schemas `platform`, `reference` and one `tenant_<key>` per OTA, no foreign key across schemas, prefixed ULID ids, `text` + `CHECK` statuses, `version` columns for optimistic locking.

  **2026-11-29 (PBE-080; [ADR-0030](0030-suppliers-supply-sources-and-ingestion-engine.md) item 15, Proposed (lead); accepted with the owner's go for wave 71 on 2026-11-27 (ADR-0030 item 26)):** one id is not a prefixed ULID. A supply id (`platform.supply_source_ids.supply_id`) is `sup_` plus 16 random Crockford base32 characters, with no time part, hash or counter: a ULID would show an OTA when a source was created. Its CHECK is a pattern (migration `0005`). It is unique for ever: the platform draws again while the table holds the id, and since migration `0008` the table's history is append-only (a source with ids is never deleted, and `velexis_platform_app` may only set an id's `retired_at`). A source's own id stays a prefixed ULID (`ssr_`). [`conventions.md`](../conventions.md) §1 has the same note.
- Routing as in db README §5: resolve the tenant, load it from Redis, run the use case in one transaction that first calls `SELECT set_config('search_path', '<schema>, reference', true)`. No identifier is concatenated into SQL. The schema name is validated against `^tenant_[a-z][a-z0-9_]{1,39}$`.
- Leak guards: session-level `SET search_path` is forbidden (CI grep outside `packages/db`), `ALTER ROLE velexis_ota_app SET search_path = pg_catalog`, a pool `release` hook assertion in dev and test, and an integration test that runs two tenants through a pool of size 1.
- Redis keys for tenant state are namespaced `t:<tenantId>:<env>:…`.

### Changed for the MVP

| Reference design | MVP |
|---|---|
| One app role `velexis_app` with DML on all schemas | Four login roles, one per responsibility (below) |
| Provisioning steps run by one worker that writes `platform` and the tenant schema | The platform backend writes the platform rows; the OTA worker runs `create_schema`, `run_migrations` and `seed_defaults`; results come back through a queue ([ADR-0009](0009-background-jobs-bullmq.md)) |
| Several clusters, PgBouncer, per-tenant roles | One local PostgreSQL 16, one database `velexis`, `pg.Pool` per app without PgBouncer, **no per-tenant roles** |
| Default sub-domain `<key>.velexis.app` | `<key>.ota.example.com` ([`decisions.md`](../decisions.md) §4) |
| pgBackRest WAL archiving | Nightly logical dumps copied off the VM ([ADR-0007](0007-single-vm-without-docker.md)) |

The `region` and `cluster` columns of `platform.tenants` stay, with one constant value, so a second cluster later is a data change, not a schema change.

### Database roles

| Role | Used by | Privileges |
|---|---|---|
| `velexis_migrator` | `velexis-deploy` (platform and reference migrations, tenant fan-out) and the local migration commands only. Its DSN is in the root-only `migrator.env`; no running app has it. | Owns the database, `platform` and `reference`. Member of `velexis_provisioner`: the tenant fan-out runs each schema with `SET LOCAL ROLE velexis_provisioner`, so tenant objects keep one owner. Runs DDL only. Never used to serve requests. |
| `velexis_provisioner` | OTA worker: tenant provisioning (`create_schema`, `run_migrations`, `seed_defaults`) | `CREATE` on the database, owner of every `tenant_<key>` it creates, nothing on `platform` or `reference`. It cannot touch `platform.accounts`, the platform audit log or the reference data, so a compromised worker stays inside the tenant schemas. Never used to serve requests. |
| `velexis_platform_app` | Platform backend API and worker | DML on `platform`, DML on `reference` (reference data loaders). **No privileges on tenant schemas.** |
| `velexis_ota_app` | OTA backend API and worker | DML on tenant schemas (granted per schema during provisioning, with default privileges for future tables). `SELECT` on `reference`. `SELECT` only on the platform tables it needs: `tenants`, `tenant_domains`, `api_keys`, `api_key_tenant_grants`, `tenant_memberships`, `plans`, `supplier_connections`, `payment_provider_connections`, the shared Amadeus account tables of [ADR-0012](0012-amadeus-account-model.md), and on `accounts` only the columns `id`, `email`, `email_verified_at`, `full_name`, `locale`, `time_zone`, `mfa_enabled`, `status`, `deleted_at`, `version`. **Secrets and hashes are never granted**: not `password_hash`, `mfa_secret_ciphertext`, `encryption_key_id`, `failed_login_count`, `locked_until` or `is_platform_admin`. Default `search_path = pg_catalog`. |

**2026-11-27 (PBE-078; [ADR-0030](0030-suppliers-supply-sources-and-ingestion-engine.md) items 2, 3 and 11, the owner's decisions; the registry of [PADR-0020](../../../platform/docs/adr/0020-supplier-registry-switches-and-suppliers-page.md) item 7, Proposed (lead); accepted with the owner's go for wave 71 on 2026-11-27 (ADR-0030 item 26)):** platform migration `0005_add_supplier_registry.sql` adds the supply registry, and `velexis_ota_app` gets `SELECT` on what the OTA backend reads of it to decide which source sells and which serves, column by column, as on `accounts`: `supplier_environments` (`supplier_id`, `environment`, `sales_enabled`), `supply_sources` (`id`, `supplier_id`, `environment`, `credential_source`, `tenant_id`, `sales_stop`) and `supply_source_ids` (`supply_id`, `supply_source_id`, `retired_at`). It reads nothing of `suppliers`, and not who set a stop, when or why. The new columns of `supplier_connections` and `amadeus_accounts` (the supply source and the per-tenant switch) fall under the table-level `SELECT` it already has. The list of the table above is otherwise unchanged; `packages/db/test/integration/baselines.int.test.ts` proves each grant and each denial ([`platform/docs/data-model.md`](../../../platform/docs/data-model.md) §4.11).

**2026-11-28 (PBE-079; [ADR-0030](0030-suppliers-supply-sources-and-ingestion-engine.md) item 5, the owner's decision; Velexis's supplier accounts of [PADR-0020](../../../platform/docs/adr/0020-supplier-registry-switches-and-suppliers-page.md) item 13 and the currency column of the multi-supplier plan's ruling S14, Proposed (lead); accepted with the owner's go for wave 72 on 2026-11-28 (ADR-0030 item 26)):** platform migration `0006_add_supplier_accounts.sql` adds `supplier_accounts`, Velexis's own account with each supplier other than Amadeus, and `supplier_wallet_readings`, the balance reads of its wallet. `velexis_ota_app` gets `SELECT` on what the OTA backend needs of an account, column by column, as on `accounts`: `id`, `supplier_id`, `environment`, `host`, `partner_id`, `partner_key_ciphertext`, `signature_key_id`, `signature_secret_ciphertext`, `encryption_key_id`, `status`, `wallet_currency` and `supply_source_id`. These are what an adapter needs to sign a request, which account serves a source and its status, and the wallet's currency, in which the expected debit is priced and the daily limit counted. As for the shared Amadeus account of ADR-0012, the OTA backend decrypts the key in memory to sign; the secrets are envelope ciphertexts, and the OTA role never receives a plaintext from the platform. It never reads the floor, the warning level, the verification's details or a balance, and nothing of `supplier_wallet_readings`; it writes neither table. The Signature V2 pair in the grant is Proposed (lead) in PBE-079's note of 2026-11-28, made after the owner's go for wave 72 and named in the wave's report, where the owner may change it. 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals"). The list of the table above is otherwise unchanged; `packages/db/test/integration/baselines.int.test.ts` proves each grant and each denial ([`platform/docs/data-model.md`](../../../platform/docs/data-model.md) §4.12).

**2026-12-01 (PBE-088; [ADR-0030](0030-suppliers-supply-sources-and-ingestion-engine.md) items 3, 13 and 20, the owner's decisions; the lead's ruling S16, Proposed (lead); accepted with the owner's go for wave 78 on 2026-12-01 (ADR-0030 item 26)):** the OTA role also reads three of the four tables of Velexis's supply rules that platform migration `0010` adds (PBE-089): `supply_rules`, `supply_rule_sources` and `supply_rule_tenants`, with a table-level `SELECT` and nothing else. `R__ota_read_access.sql` grants them, not the numbered file, because the grant merges with its only reader (`PlatformReadRepository.velexisSupplyRules` of the OTA backend), so the role holds no grant that nothing reads. The OTA backend reads, for one tenant and one environment, the rules that are on and are for every OTA or name the tenant, with the sources and OTAs of each rule's current version; it never reads `supply_rule_versions` (who wrote a version, when and why) and writes none of the four. `packages/db/test/integration/baselines.int.test.ts` proves the grant and every denial; it replaces PBE-089's check that the role had no privilege on the four tables, by design. The read's name and shape, and that the grant is table-level, are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the owner's go for wave 79.

Passwords are in the apps' environment files on the VM ([ADR-0010](0010-secrets-envelope-encryption.md)). PostgreSQL listens on `127.0.0.1` only and requires `scram-sha-256`.

The OTA backend never verifies portal passwords or TOTP codes: staff reach the OTA admin through the platform's one-time console token, and the platform enforces the MFA policy when it issues that token. If a password grant for third-party consoles is built later, the platform verifies the credentials, not the OTA backend ([ADR-0008](0008-identity-accounts-customers-sessions.md)).

### Migration ownership

- `platform/backend/migrations/platform/` and `platform/backend/migrations/reference/`: schema-qualified SQL, applied once, by the platform deploy step.
- `ota/backend/migrations/tenant/`: unqualified SQL, applied to every tenant schema by the OTA provisioning job (as `velexis_provisioner`) and by the tenant fan-out on deploy (as `velexis_migrator` with `SET LOCAL ROLE velexis_provisioner`).
- `0001_baseline.sql` of each set is the corresponding file from `docs/velexis-sdk/db/`, unchanged ([ADR-0005](0005-data-access-kysely-sql-migrations.md)).

## Consequences

### Positive

- The database itself enforces "the platform never writes tenant schemas" and "the OTA reads platform tables read-only".
- A compromised OTA process (the internet-facing API that handles airline cards, or the worker) can read neither password hashes nor TOTP seeds, and cannot change platform tables or the platform audit log.
- Each OTA can be dumped, restored or erased on its own (`pg_dump -n`, `DROP SCHEMA … CASCADE`).
- The reference design, its DDL and its checks are reused instead of redone.

### Negative

- The catalog grows by about 320 relations per tenant. That is fine for hundreds of tenants on one VM; db README §9 gives the limits.
- Tenant migrations fan out over every schema at deploy time, so deploys get slower as tenants grow.
- Without per-tenant roles, a bug that schema-qualifies another tenant's table is not stopped by the database. The `search_path` routing, the code review rule "no schema-qualified tenant SQL" and the isolation test cover it.

### Follow-ups

- Decided during planning; revisit per-tenant roles when an enterprise plan requires them, PgBouncer when the apps together hold more than about 80 connections, and a second cluster or a managed database when the VM's disk or IOPS become the bottleneck.

## Alternatives considered

- **Shared tables with `tenant_id` and row-level security.** Rejected in db README §1: one missing predicate leaks data, and per-tenant export and erasure are harder.
- **Database per tenant.** Stronger isolation but one pool per tenant. Too heavy for a single VM.
- **One app role for both backends.** Simpler, but loses the ownership boundary that `decisions.md` §5 asks for.

## References

- [`../decisions.md`](../decisions.md) §3, §5
- [`../../velexis-sdk/db/README.md`](../../velexis-sdk/db/README.md), [`dictionary.json`](../../velexis-sdk/db/dictionary.json), [`er/`](../../velexis-sdk/db/er/)
- [`../../velexis-sdk/db/platform.sql`](../../velexis-sdk/db/platform.sql), [`reference.sql`](../../velexis-sdk/db/reference.sql), [`tenant.sql`](../../velexis-sdk/db/tenant.sql)
- [ADR-0005](0005-data-access-kysely-sql-migrations.md), [ADR-0009](0009-background-jobs-bullmq.md)
