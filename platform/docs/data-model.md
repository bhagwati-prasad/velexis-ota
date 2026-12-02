# Platform data model

This document describes the `platform` and `reference` schemas as the platform backend uses them: which module owns which table, what the OTA backend may read, and every change that migration `0002` makes to the baseline, with the reason for each. The baseline is reused unchanged from [`docs/velexis-sdk/db/`](../../docs/velexis-sdk/db/README.md); the exact SQL of `0002` is printed in three parts: [part 1](data-model-migration-0002.md), [part 2](data-model-migration-0002-part2.md), [part 3](data-model-migration-0002-part3.md). It was applied to the baseline on PostgreSQL 16 and its constraints were exercised before publication.

Related: [`architecture.md`](architecture.md), [`api-inventory.md`](api-inventory.md), [ADR-0004](../../docs/mvp/adr/0004-postgresql-schema-per-tenant.md), [ADR-0005](../../docs/mvp/adr/0005-data-access-kysely-sql-migrations.md), [ADR-0010](../../docs/mvp/adr/0010-secrets-envelope-encryption.md).

## 1. Sources and migrations

| Item | Location |
|---|---|
| Baseline DDL (16 platform tables, 7 reference tables) | [`platform.sql`](../../docs/velexis-sdk/db/platform.sql), [`reference.sql`](../../docs/velexis-sdk/db/reference.sql), copied byte for byte as `0001_baseline.sql` |
| Column descriptions | [`dictionary.json`](../../docs/velexis-sdk/db/dictionary.json) |
| Baseline ER diagrams | [`er/er-platform.mmd`](../../docs/velexis-sdk/db/er/er-platform.mmd), [`er/er-reference.mmd`](../../docs/velexis-sdk/db/er/er-reference.mmd), [`er/er-overview.mmd`](../../docs/velexis-sdk/db/er/er-overview.mmd) |
| Design (provisioning, runner, routing, security) | [`db/README.md`](../../docs/velexis-sdk/db/README.md) §3, §4, §5, §8 |
| Platform migrations | `platform/backend/migrations/platform/0001_baseline.sql`, `0002_add_mvp_platform_deltas.sql`, and the deltas found during implementation: `0003_add_billing_customer_attempts.sql`, `0004_add_plan_price_warnings.sql`, `0005_add_supplier_registry.sql`, `0006_add_supplier_accounts.sql`, `0007_add_reconciliation_tables.sql`, `0009_add_tenant_supply_daily_limit.sql`, `0010_add_supply_rules.sql` (§4.10, §4.11, §4.12, §4.13, §4.14, §4.15; `0008` is PBE-080's of wave 74) |
| Reference migrations | `platform/backend/migrations/reference/0001_baseline.sql` (no delta in the MVP) |
| Reference data files and loader | `tools/reference-data/data/*.csv` (`@velexis/reference-data`), loaded by `pnpm db:seed:reference` with the `velexis_platform_app` role; the backend's `ref:load` script is only a shortcut for it ([ADR-0024](../../docs/mvp/adr/0024-reference-data-sources-and-loader.md)) |

`0002` is **one expand-phase migration** that lands with the first M1 backend task. It contains every delta decided during planning, including tables first used in M5, so later milestones need no schema work for what is planned here. Empty tables cost nothing. Deltas found during implementation become `0003` and later ([`conventions.md` §9](../../docs/mvp/conventions.md#9-database-migrations)).

## 2. Tables by owning module

"OTA reads" means `velexis_ota_app` has `SELECT` ([ADR-0004](../../docs/mvp/adr/0004-postgresql-schema-per-tenant.md)). Nothing else in the OTA backend touches platform tables.

| Table | Origin | Owning module | OTA reads | Milestone first written |
|---|---|---|---|---|
| `plans` | baseline + `0002` + `0004` | billing | ✓ | M1 (seed `early_access`) |
| `accounts` | baseline + `0002` | auth, accounts | ✓ (identity and MFA columns) | M1 |
| `account_sessions` | baseline + `0002` | auth | | M1 |
| `account_tokens` | **new** | auth | | M1 |
| `account_recovery_codes` | **new** | auth | | M1 |
| `tenants` | baseline + `0002` + `0009` | tenants, provisioning; the daily limit's column: supplier-connections (§4.14) | ✓ | M1 |
| `tenant_domains` | baseline + `0002` | domains | ✓ | M1 (sub-domain), M5 (custom) |
| `tenant_memberships` | baseline | memberships | ✓ | M1 |
| `tenant_invitations` | baseline | memberships | | M1 |
| `subscriptions` | baseline + `0002` | billing | | M1 (manual), M5 (Stripe) |
| `invoices` | baseline + `0002` | billing | | M5 |
| `billing_customers` | **new** | billing | | M5 |
| `billing_customer_attempts` | **new** (`0003`) | billing | | M5 |
| `stripe_events` | **new** | common (inbox), billing sync, payment-connections | | M5 |
| `api_keys` | baseline | api-keys | ✓ | M1 |
| `api_key_tenant_grants` | baseline | (unused in the MVP: hosting keys are later) | ✓ | — |
| `amadeus_accounts` | **new** + `0005` | supplier-connections | ✓ | M1 |
| `amadeus_offices` | **new** | supplier-connections | ✓ | M1 |
| `supplier_connections` | baseline + `0002` + `0005` | supplier-connections | ✓ | M1 |
| `suppliers` | **new** (`0005`) | supplier-connections | | M7 (seeded by `0005`) |
| `supplier_environments` | **new** (`0005`) | supplier-connections | ✓ (listed columns, §4.11) | M7 (seeded by `0005`) |
| `supply_sources` | **new** (`0005`) | supplier-connections | ✓ (listed columns, §4.11) | M7 (`0005` for the rows of its day) |
| `supply_source_ids` | **new** (`0005`) | supplier-connections | ✓ (listed columns, §4.11) | M7 (`0005` for the rows of its day) |
| `supplier_accounts` | **new** (`0006`) | supplier-connections | ✓ (listed columns, §4.12) | M7 (PBE-084) |
| `supplier_wallet_readings` | **new** (`0006`) | supplier-connections | | M7 (PBE-087) |
| `platform_staff_roles` | **new** (`0007`) | admin (the reconciliation role) | | M7 (PBE-091) |
| `supply_ledger` | **new** (`0007`) | reconciliation | | M7 (PBE-092) |
| `supply_cases` | **new** (`0007`) | reconciliation | | M7 (PBE-092, PBE-094) |
| `supply_case_events` | **new** (`0007`; append-only, §4.13) | reconciliation | | M7 (PBE-092, PBE-094) |
| `supply_rules` | **new** (`0010`) | supply-rules | ✓ (PBE-088) | M7 (PBE-089) |
| `supply_rule_versions` | **new** (`0010`; append-only, §4.15) | supply-rules | | M7 (PBE-089) |
| `supply_rule_sources` | **new** (`0010`; append-only, §4.15) | supply-rules | ✓ (PBE-088) | M7 (PBE-089) |
| `supply_rule_tenants` | **new** (`0010`; append-only, §4.15) | supply-rules | ✓ (PBE-088) | M7 (PBE-089) |
| `payment_provider_connections` | baseline + `0002` | payment-connections | ✓ | M1 |
| `credential_submissions` | **new** | supplier-connections, payment-connections | | M5 |
| `settlements` | **new** | settlements | | M5 |
| `settlement_lines` | **new** | settlements | | M5 |
| `tenant_payout_accounts` | **new** | settlements | | M5 |
| `tenant_schema_migrations` | baseline | provisioning | | M1 |
| `provisioning_jobs` | baseline + `0002` | provisioning | | M1 |
| `platform_audit_log` | baseline (privileges in `0002`) | audit | | M1 |
| `email_outbox` | **new** | notifications | | M1 |
| `reference.*` (7 tables) | baseline | none: written only by the `tools/reference-data` loader (ADR-0024); billing and settlements read `currencies` | ✓ | M0 |

## 3. New tables at a glance

```mermaid
erDiagram
  accounts ||--o{ account_tokens : "verification and reset"
  accounts ||--o{ account_recovery_codes : "MFA recovery"
  tenants ||--o| billing_customers : "Stripe customer"
  tenants ||--o| billing_customer_attempts : "Stripe customer attempt (0003)"
  tenants ||--o{ subscriptions : ""
  tenants ||--o{ supplier_connections : "per environment"
  amadeus_accounts ||--o{ amadeus_offices : "office pool"
  amadeus_accounts ||--o{ supplier_connections : "credential_source velexis"
  suppliers ||--o{ supplier_environments : "global switch per environment (0005)"
  suppliers ||--o{ supply_sources : "supplier (0005)"
  supply_sources ||--o{ supply_source_ids : "every supply id (0005)"
  supply_sources ||--o{ supplier_connections : "supply source (0005)"
  supply_sources ||--o| amadeus_accounts : "the account's source (0005)"
  supply_sources ||--o| supplier_accounts : "the account's source (0006)"
  suppliers ||--o{ supplier_accounts : "Velexis's account per environment (0006)"
  supplier_accounts ||--o{ supplier_wallet_readings : "balance reads (0006)"
  accounts ||--o{ platform_staff_roles : "staff roles (0007)"
  tenants ||--o{ supply_ledger : "one row per supplier order (0007)"
  supply_source_ids ||--o{ supply_ledger : "the order's supply id (0007)"
  tenants ||--o{ supply_cases : "supplier-side question on a booking (0007)"
  accounts ||--o{ supply_cases : "taken by (0007)"
  supply_cases ||--o{ supply_case_events : "append-only steps (0007)"
  tenants ||--o{ supply_sources : "own account (0005)"
  supply_rules ||--|{ supply_rule_versions : "every version (0010)"
  supply_rule_versions ||--o{ supply_rule_sources : "named sources (0010)"
  supply_sources ||--o{ supply_rule_sources : "kept as rows (0010)"
  supply_rule_versions ||--o{ supply_rule_tenants : "named OTAs (0010)"
  tenants ||--o{ supply_rule_tenants : "a rule is for (0010)"
  tenants ||--o{ amadeus_offices : "assigned_tenant_id"
  tenants ||--o{ payment_provider_connections : "per environment"
  tenants ||--o{ credential_submissions : "pending secrets"
  tenants ||--o{ settlements : "monthly statement"
  settlements ||--o{ settlement_lines : "balance transactions"
  tenants ||--o| tenant_payout_accounts : "bank details"
  tenants ||--o{ stripe_events : "resolved tenant"
  accounts ||--o{ email_outbox : "recipient"
```

## 4. Every delta of `0002` and why

### 4.1 Identity

| Change | Why |
|---|---|
| `accounts.terms_accepted_at`, `terms_version` | Sign-up records which terms the person accepted (legal evidence). |
| `accounts.mfa_enabled_at`, `password_changed_at` | Shown on the security page; `password_changed_at` drives the staff deny cut-off ([PADR-0007](adr/0007-portal-to-ota-admin-sso-token.md)). |
| `account_sessions.audience` (`portal`, `platform_admin`) | Portal and admin refresh tokens must never refresh each other ([PADR-0009](adr/0009-platform-api-surface-and-authentication.md)). |
| `account_sessions.family_expires_at` | Absolute lifetime of a refresh family (30 days portal, 12 hours admin); the baseline only has per-token expiry. |
| `account_sessions.mfa_verified_at` | Last TOTP verification in the family; copied into the access token as `mfa_at` for step-up checks ([PADR-0008](adr/0008-email-verification-and-mfa-policy.md)). |
| New `account_tokens` | ADR-0008 requires single-use hashed e-mail verification (24 h) and password reset (1 h) tokens; the baseline has no table for them. |
| New `account_recovery_codes` | ADR-0008 requires ten one-time MFA recovery codes stored hashed. |

### 4.2 Tenants and provisioning

| Change | Why |
|---|---|
| `tenants.storefront_environment` (`test`, `live`), `live_enabled_at`, `live_enabled_by_account_id` | ADR-0018 delta: the hosted storefront's environment is a per-tenant switch (M2 column, M5 switch), and the switch is audited by who and when. |
| `tenants.billing_notice` (`past_due`, `trial_ending`) | ADR-0013 shows a billing banner in the portal **and the OTA admin**. The OTA backend cannot read `subscriptions`, so billing sync copies the banner state onto the tenant row it already reads. |
| CHECK `tenants_key_dns_ck`: key matches `^[a-z][a-z0-9]{2,29}$` | The key is also a DNS label of `<key>.ota.example.com`. The baseline allows `_`, which is not valid in a host name and is refused by Let's Encrypt. |
| CHECK `tenants_suspension_reason_ck` | Suspension reasons drive automatic resume (only `billing` resumes on payment) ([PADR-0014](adr/0014-tenant-suspension-and-resume.md)). |
| `provisioning_jobs.reveal_ciphertext`, `reveal_encryption_key_id`, `revealed_at`, `revealed_by_account_id` | db README §3 step 5: the raw test keys created at provisioning are kept encrypted for one reveal within 24 h. A dedicated `bytea` column keeps ciphertext out of the `result` jsonb. |
| Index `provisioning_jobs_running_idx` on `locked_until` | The reconciler scans running jobs past their lease every 5 minutes. |

### 4.3 Domains

| Change | Why |
|---|---|
| `tenant_domains.verification_deadline_at`, `last_checked_at`, `check_failures`, `last_check_error`, `tls_checked_at`, `created_by_account_id` | The 72-hour verification window, the daily re-check with three-strike failure, the portal's "last checked" display and the TLS probe ([PADR-0004](adr/0004-custom-domain-verification.md)). |
| CHECK: custom domains have a `verification_token` | A custom domain cannot be verified without one. |

### 4.4 Amadeus

| Change | Why |
|---|---|
| New `amadeus_accounts` (one row per environment) | ADR-0012: Velexis's shared credentials live encrypted in the database, managed in the platform admin, not in environment files. |
| New `amadeus_offices` (pool, status `available`, `assigned`, `releasing`, `retired`) | ADR-0012: an office is assigned to at most one tenant; `releasing` keeps the assignment visible to the OTA backend while old orders still depend on it ([PADR-0012](adr/0012-amadeus-office-pool.md)). |
| `supplier_connections.credential_source` (`velexis`, `tenant`), `amadeus_account_id`; credentials and `base_url` nullable; CHECK per source; composite FK `(amadeus_account_id, environment)` | ADR-0012 delta. The composite foreign key makes it impossible to point a test connection at the live account. |
| New `credential_submissions` | Own Amadeus credentials and Stripe API keys are verified by a worker job before they replace a working connection. The secret must wait somewhere encrypted (never in a queue message), and is purged when the job ends ([PADR-0010](adr/0010-credential-submission-and-verification.md)). |

### 4.5 Payments and settlements

| Change | Why |
|---|---|
| `payment_provider_connections.account_mode` (`velexis`, `connect_standard`, `api_keys`) with a CHECK per mode | ADR-0011 delta. The planning brief called the first value `velexis_platform`; ADR-0011 fixes the stored value as `velexis`, and ADRs win. |
| `statement_descriptor_suffix` | ADR-0011: in `velexis` mode the card statement carries the OTA's brand. The platform derives it from the OTA name; owners can edit it. |
| `capabilities`, `connected_at`, `disconnected_at`, `last_error`, `created_by_account_id` | Connect account state from `account.updated` (`charges_enabled`, `payouts_enabled`, `details_submitted`) and the deauthorisation time ([PADR-0011](adr/0011-stripe-connect-standard-and-api-key-connections.md)). |
| Unique `(provider, environment, account_reference)` for `connect_standard` | Connect events are routed by `event.account`, so one connected account maps to one tenant. |
| New `settlements`, `settlement_lines` | ADR-0011: monthly statements of Velexis-collected payments built from Stripe balance transactions. A unique `balance_transaction_id` makes double settlement impossible ([PADR-0003](adr/0003-settlement-of-velexis-collected-payments.md)). |
| New `tenant_payout_accounts` | Manual payouts need the OTA's bank details. They are envelope-encrypted and only shown masked, except an audited reveal in the admin. |
| `plans.settlement_fee_bps` | The "Velexis fees" deducted in settlements are a per-plan rate in basis points (0 by default). |

### 4.6 Billing

| Change | Why |
|---|---|
| `plans.stripe_product_id`, `stripe_price_id_month`, `stripe_price_id_year` (unique) | ADR-0013 delta: plans map to Stripe prices; a price maps back to exactly one plan and interval. |
| `plans.trial_days` | Trial length per plan, passed to Checkout and used for manual trials. |
| Seed plan `early_access` | `tenants.plan_code` is `NOT NULL`; M1–M4 tenants need a plan before paid plans exist (ADR-0013 point 4). |
| New `billing_customers` | One Stripe Customer per tenant that outlives a canceled subscription, so re-subscribing and the Customer Portal reuse it instead of creating duplicates. |
| `subscriptions.status` CHECK adds `unpaid`, `incomplete_expired`; `subscriptions_current_uq` counts `unpaid` | These are Stripe statuses that ADR-0013 acts on; an `unpaid` subscription is still the tenant's current one. |
| `subscriptions.provider_price_id`, `checkout_session_id`, `provider_synced_at` | Map the subscribed price to a plan and interval, correlate the Checkout Session, and show when the row was last re-fetched. |
| `invoices.hosted_invoice_url`, `invoice_pdf_url`, `provider_synced_at` | ADR-0017: platform invoices are Stripe-hosted; `pdf_storage_key` stays null. |
| New `stripe_events` | ADR-0013: webhook inbox with the Stripe event id as primary key, for idempotency, replay and admin visibility. Stores ids and types only, no payload. |

### 4.7 E-mail and audit

| Change | Why |
|---|---|
| New `email_outbox` with `secret_payload_ciphertext` and a purge CHECK | Verification, reset and invitation links contain tokens. ADR-0009 forbids tokens in queue messages, so the worker reads them encrypted from the outbox and erases them when the row is final, mirroring the tenant `notifications` design ([PADR-0013](adr/0013-platform-email-outbox.md)). |
| `REVOKE UPDATE, DELETE, TRUNCATE ON platform_audit_log FROM velexis_platform_app`; index on `(target_type, target_id)` | The audit trail is append-only by privilege, not only by convention; the admin filters by target ([PADR-0006](adr/0006-platform-admin-access-and-audit.md)). |

### 4.8 Grants

`GRANT SELECT ON amadeus_accounts, amadeus_offices TO velexis_ota_app`, because the OTA backend resolves shared-account connections ([ADR-0012](../../docs/mvp/adr/0012-amadeus-account-model.md)). DML on every new table to `velexis_platform_app`. No other new table is readable by the OTA role.

### 4.9 Considered and not added

| Idea | Why not |
|---|---|
| `platform.portal_tokens` table for OTA admin SSO | ADR-0008 keeps the one-time token in Redis (`ptk:<sha256>`, 60 s, `GETDEL`). A table could not be marked consumed, because the OTA backend never writes platform tables. Issuance is recorded in `platform_audit_log` (`console.token_issued`). |
| A table for idempotency keys | [`conventions.md` §2](../../docs/mvp/conventions.md#rules) keeps platform idempotency in Redis for 24 h. |
| Columns for staff `last_active_at` updates | The OTA backend cannot write `tenant_memberships`; the portal does not show console activity in the MVP. |
| A `reference` delta | The baseline reference tables are enough for the MVP. |
| Per-tenant data keys | Out of the MVP ([ADR-0010](../../docs/mvp/adr/0010-secrets-envelope-encryption.md) follow-up). |

### 4.10 After `0002`

Deltas found during implementation, one numbered migration each ([`conventions.md` §9](../../docs/mvp/conventions.md#9-database-migrations)).

| Migration | Change | Why |
|---|---|---|
| `0003_add_billing_customer_attempts` (FIX-W29-PLATFORM) | New `billing_customer_attempts` (`tenant_id` primary key and foreign key, `attempt` from 1, `updated_at`), DML for `velexis_platform_app`, nothing for the OTA role | Stripe replays a stored 5xx for the same idempotency key for 24 hours, so the Customer creation of a tenant's Checkout moves to the key `customer:<tenantId>:<attempt>` after a failure that spent `customer:<tenantId>` (no row is attempt 0), and the next attempt first looks for a Customer the failed one made. It cannot live in `billing_customers`, whose rows exist only once a Customer does ([PADR-0002](adr/0002-stripe-billing-integration.md) item 3, revision of 2026-10-24). |
| `0004_add_plan_price_warnings` (FIX-W42-PLATFORM) | New column `plans.price_warnings` (`jsonb NOT NULL DEFAULT '[]'`, CHECK `plans_price_warnings_ck`: a JSON array) with its comment; no grant (the table-level privileges on `plans` cover it: the platform role writes it, the OTA role may read it with the rest of `plans`), no backfill | The warnings of a plan's last comparison with its linked Stripe prices (`AdminPlan.priceWarnings`, `[{field, expected, actual}]`), written by `adminUpdatePlan` and `adminCheckPlanPrices` under the plan's row lock and read by every admin read of a plan. PBE-048 read them back from the comparison's audit row, which a retention purge of `platform_audit_log` would take with it ([PADR-0006](adr/0006-platform-admin-access-and-audit.md), Audit items 3 and 4); the audit rows keep recording each comparison (lead decision (4c) of 2026-11-04, second set; [PADR-0002](adr/0002-stripe-billing-integration.md) item 2). A plan compared before the column shows its warnings again after its next comparison. |
| `0005_add_supplier_registry` (PBE-078) | New `suppliers`, `supplier_environments`, `supply_sources` and `supply_source_ids` (§4.11); `supplier_connections` gains `supply_source_id` (nullable) and `sales_enabled` (NOT NULL, default `true`), `provider` a foreign key to `suppliers` in place of its CHECK (its `DEFAULT 'amadeus'` stays), the unique key `supplier_connections_env_source_uq` (tenant, provider, environment, credential source) in place of `supplier_connections_env_uq`, and `supplier_connections_source_ck` rewritten for the other suppliers (`NOT VALID`, then validated); `amadeus_accounts` gains `supply_source_id`; the backfill of the rows of its day; DML on the four tables for `velexis_platform_app`, column grants for `velexis_ota_app` | The owner's decisions on suppliers as adapters, switches globally and per tenant, Velexis supply beside an OTA's own accounts, and an opaque id with a history table ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 1 to 3 and 11). The registry is [PADR-0020](adr/0020-supplier-registry-switches-and-suppliers-page.md) items 7 to 9 and ADR-0030 items 14 and 15: Proposed (lead); accepted with the owner's go for wave 71 on 2026-11-27 (ADR-0030 item 26). The new connection columns are nullable or have a default, so the previous release and today's test inserts keep writing; PBE-106 makes the source NOT NULL and drops the default of `provider` in a later release. |
| `0006_add_supplier_accounts` (PBE-079) | New `supplier_accounts` and `supplier_wallet_readings` (§4.12), with their CHECKs, the composite foreign key of an account on its supply source and one account per supplier and environment; DML on both for `velexis_platform_app`, a column grant on `supplier_accounts` for `velexis_ota_app`, nothing on the readings; no existing table changes and no row is written | Velexis's own account with each supplier other than Amadeus, and the wallet watch's readings ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 5; [PADR-0020](adr/0020-supplier-registry-switches-and-suppliers-page.md) items 6, 7 and 13; multi-supplier plan §4.6). PBE-084 writes the accounts and PBE-087 the readings; the OTA backend reads an account through OBE-146. |
| `0007_add_reconciliation_tables` (PBE-090) | New `platform_staff_roles`, `supply_ledger`, `supply_cases` and `supply_case_events` (§4.13), with their CHECKs and the unique keys of a current role, a supplier order, a case's opening and its `opened` event; DML for `velexis_platform_app` from the default privileges of `deploy/postgres/bootstrap.sql`, with `UPDATE`, `DELETE` and `TRUNCATE` revoked on `supply_case_events`; nothing for the OTA role (`R__ota_read_access.sql` does not change); no existing table changes and no row is written | The reconciliation role, the ledger and the cases ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 7, 8 and 22; [PADR-0021](adr/0021-reconciliation-role-ledger-and-cases.md) items 2, 4, 6 and 8; multi-supplier plan §4.12 and §4.13). PBE-091 writes the roles, PBE-092 the ledger and the cases as they arrive, PBE-094 the cases' steps. A later task that needs another column or table (the recovery mark, the top-ups, the statements, the disclosures) adds it in its own migration. |
| `0008_guard_supply_sources` (PBE-080) | Four checks that raise SQLSTATE `23514` with their names: the constraint triggers `supplier_connections_source_tenant_ck` (a `tenant` connection's source is its own OTA's) and `amadeus_accounts_source_kind_ck` (a Velexis Amadeus account's source is a `velexis` source of `amadeus`), and the triggers `supply_sources_owner_fixed_ck` (a source keeps its supplier, environment, credential source and OTA) and `supply_source_ids_history_ck` (an id keeps its source and issue time, and a retired id stays retired); `supply_source_ids_supply_source_fk` with `ON DELETE RESTRICT` in place of `0005`'s cascade; `velexis_platform_app` keeps only `SELECT`, `INSERT` and the `UPDATE` of `retired_at` on `supply_source_ids`; the accounts and `tenant` connections written since `0005` without a source get one with one supply id, and a `velexis` connection its account's (§4.11); no column, no comment and nothing for the OTA role changes | The three integrity gaps of `0005` (PBE-080's note of 2026-11-27): a `tenant` connection could point at another OTA's own source, an account's source was checked for its environment only, and the id history went with its source, so an id was unique for ever by randomness alone; the previous release writes accounts and own connections without a source. The migration's name, the four triggers, their names and the fixed columns of a source are Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals"); the comment of the applied `0008`, which words them so too, is never edited, so this row and §4.11 record it. |
| `0009_add_tenant_supply_daily_limit` (PBE-082) | `tenants` gains `supply_daily_limit_minor` (§4.14: `bigint NOT NULL DEFAULT 0`, CHECK `tenants_supply_daily_limit_minor_ck` from 0 to 9007199254740991) with its comment; no grant (the table-level privileges on `tenants` cover it, for `velexis_ota_app` too), no backfill, no row written | The owner's daily limit per OTA, 0 by default and set in the platform admin's OTA management ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 23 and 27; [PADR-0020](adr/0020-supplier-registry-switches-and-suppliers-page.md) items 17 and 18): "no ticket is paid from the wallet until staff set a limit." The number is the block's note of 2026-11-29: PBE-080 takes `0008` in the same wave, and the runner needs no unbroken sequence. The file's comment words the column, its name, its type and its bound as proposals of wave 74; 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals"); the applied file is never edited, so this row and §4.14 record it. |

### 4.11 The supply registry (`0005`)

A **supply source** is one supplier used through one account: one of Velexis's accounts, which serves every OTA that Velexis supplies, or an OTA's own ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 14). A source sells only when every level allows it: the supplier's global switch in that environment, the OTA's connection (its switch on and its status `active`), and no stop on the source ([PADR-0020](adr/0020-supplier-registry-switches-and-suppliers-page.md) item 9). "Off" leaves the source out of new searches, pricing and checkout; existing bookings are still served. The status `disabled` of a connection stays the emergency stop that serves nothing.

| Table | Columns | Rules |
|---|---|---|
| `suppliers` | `id` (a short lower-case name: `amadeus`, `pkfare`), `name`, `created_at`, `updated_at` | Seeded by `0005`. `supplier_connections.provider` and every source name one. The OTA role reads nothing of it: its adapters are registered under the same names in code. |
| `supplier_environments` | `supplier_id`, `environment`, `sales_enabled` (the global switch, default `false`), `version`, `created_at`, `updated_at`; primary key (supplier, environment) | Seeded by `0005`: Amadeus on in `test` and `live`, as it sells today; PKFare off in both, in `live` until PKFare certifies Velexis (ADR-0030 item 28) and in `test` until staff switch it on with a reason. PBE-081 writes it. |
| `supply_sources` | `id` (`ssr_` + ULID), `supplier_id`, `environment`, `credential_source` (`velexis` or `tenant`: whose account), `tenant_id` (the OTA of an own account; none for Velexis), `sales_stop` (who stopped the source: `staff`, `wallet_watch` or `balance_refusal`; none = no stop), `sales_stop_at`, `sales_stop_reason` (1 to 500 characters), `sales_stop_by_account_id` (the platform admin of a staff stop), `version`, `created_at`, `updated_at` | `supply_sources_owner_ck`: a `tenant` source has its OTA, a Velexis one none. `supply_sources_sales_stop_ck` lists who may set a stop, apart from `supply_sources_sales_stop_shape_ck`, so a later value (PBE-107's cap) rewrites the list alone: a stop has its time and reason, and only a staff stop names an account. A deleted OTA takes its own sources with it. PBE-081 sets and lifts the stop; PBE-087 and X-066 call it. |
| `supply_source_ids` | `supply_id` (primary key: `sup_` + 16 random Crockford base32 characters, a pattern CHECK and no ULID), `supply_source_id`, `issued_at`, `retired_at` (none while current) | Every id a source has had, unique for ever; one current id per source (`supply_source_ids_current_uq`). An OTA sees a source only through this id. PBE-080 generates, rotates and resolves ids. |

The connections and accounts:

- `supplier_connections.supply_source_id` is the source a row sells through: its account's for `velexis`, its own for `tenant`. The composite foreign key `supplier_connections_supply_source_fk` (source, provider, environment, credential source) keeps a row on a source of its own supplier, environment and credential source. It is nullable until every writer sets it (PBE-106). The connection repository names the supplier on every insert and points a `velexis` row at its account's source; an own connection's source comes with the verifier's apply (PBE-080).
- One write of the previous release fails on this schema: its switch of a `velexis` row to the OTA's own credentials (`switchToTenant`) keeps the row's source, and the composite foreign key refuses a `tenant` row on the Velexis source that the backfill gave it. So it can fail only between the migration and the restart of the apps (the deploy order). It needs an OTA's own credentials, behind `FEATURE_OWN_AMADEUS`, which stays off at launch (PADR-0020 item 16).
- `supplier_connections.sales_enabled` is the per-tenant switch: `true` by default, so a row written by the previous release or a test sells as before. PBE-082 writes it (§4.14).
- `supplier_connections_env_source_uq`: one row per tenant, supplier, environment and credential source, so an OTA can later hold a Velexis row and an own row of one supplier and environment (PBE-103). Nothing writes a second row before then.
- `supplier_connections_source_ck`, rewritten: a `tenant` row holds its own credentials and no Velexis account; a `velexis` row holds no credentials and names the Velexis Amadeus account for Amadeus, or no Amadeus account and its supply source for another supplier, whose Velexis account is reached through the source (`supplier_accounts`, PBE-079).
- `amadeus_accounts.supply_source_id` is the account's source (unique; same environment, composite foreign key), as `supplier_accounts` will hold its own (PBE-079).

The backfill of `0005` (platform rows, not tenant data, so in the migration): one source per Velexis Amadeus account and one per `tenant` connection, each with one supply id; a `velexis` connection shares its account's source, and every connection is switched on. The ids are drawn in SQL from `gen_random_uuid()` (core PostgreSQL 16; `pgcrypto` is not installed): the 80 random bits of a version 4 UUID around its version and variant digits, in Crockford base32, after the millisecond time for a ULID. The rows keep their `version` and `updated_at`. A last check stops the migration if a connection or an account is left without a source, or a source without exactly one current id.

*2026-11-29 (PBE-080, migration `0008`):* `0008` closes the three integrity gaps of `0005`. A constraint trigger `supplier_connections_source_tenant_ck` keeps a `tenant` connection on its own OTA's source, and a constraint trigger `amadeus_accounts_source_kind_ck` keeps a Velexis Amadeus account on a `velexis` source of `amadeus`. A trigger `supply_sources_owner_fixed_ck` keeps a source's supplier, environment, credential source and OTA as they were written. The id history is append-only: `supply_source_ids_supply_source_fk` is `ON DELETE RESTRICT` in place of the cascade, so a source with ids, and an OTA whose own source has ids, are never deleted; `velexis_platform_app` keeps only `SELECT`, `INSERT` and the `UPDATE` of `retired_at` on `supply_source_ids`; and a trigger `supply_source_ids_history_ck` keeps an id's source and issue time, and a retired id retired. Each check raises SQLSTATE `23514` with its name. `0008` also gives the accounts and `tenant` connections written since `0005` without a source their source and one supply id, as `0005` did, and a `velexis` connection its account's; it adds no column and changes no comment. The migration's name, the four triggers, their names and the fixed columns of a source are Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals"). The comment of `0008_guard_supply_sources.sql` words them as proposals of wave 74 too; an applied migration is never edited, so this section records their acceptance.

What the OTA role reads (the reads of OBE-146), column by column, so a column added later is not readable until a grant names it ([ADR-0004](../../docs/mvp/adr/0004-postgresql-schema-per-tenant.md), dated note of 2026-11-27):

| Table | `velexis_ota_app` may read | It may not read |
|---|---|---|
| `supplier_environments` | `supplier_id`, `environment`, `sales_enabled` | `version`, `created_at`, `updated_at` |
| `supply_sources` | `id`, `supplier_id`, `environment`, `credential_source`, `tenant_id`, `sales_stop` | who set a stop, when and why (`sales_stop_by_account_id`, `sales_stop_at`, `sales_stop_reason`), `version`, `created_at`, `updated_at` |
| `supply_source_ids` | `supply_id`, `supply_source_id`, `retired_at` | `issued_at` |
| `suppliers` | nothing | every column |

The new columns of `supplier_connections` and `amadeus_accounts` fall under the table-level `SELECT` the OTA role has on both tables. It writes none of the four tables.

### 4.12 Velexis's supplier accounts and the wallet readings (`0006`)

`supplier_accounts` holds Velexis's own account with a supplier other than Amadeus, one per supplier and environment: the main account, whose wallet serves every OTA that Velexis supplies (multi-supplier plan §4.6). `amadeus_accounts` stays for Amadeus. Sub-buyers are not modelled while PKF-063 of the [PKFare facts](../../ota/docs/suppliers/pkfare-facts.md) is assumed. `supplier_wallet_readings` holds one row per balance read of an account's wallet. PBE-084 writes the accounts (create, change, verify), PBE-087 the readings (the wallet watch), and the OTA backend reads an account through OBE-146.

| Table | Columns | Rules |
|---|---|---|
| `supplier_accounts` | `id` (`sac_` + ULID), `supplier_id`, `environment`, `credential_source` (always `velexis`), `host`, `partner_id`, `partner_key_ciphertext`, `signature_key_id`, `signature_secret_ciphertext`, `encryption_key_id`, `status` (as `amadeus_accounts.status`), `last_verified_at`, `last_error`, `wallet_currency`, `wallet_floor`, `wallet_warning_level` (`numeric(12,2)`, in the wallet's currency), `supply_source_id`, `version`, `created_at`, `updated_at` | `supplier_accounts_supplier_env_uq`: one account per supplier and environment. `supplier_accounts_not_amadeus_ck`: never `amadeus`. `supplier_accounts_supply_source_fk` (source, supplier, environment, credential source) on `supply_sources_connection_uq`, with `supplier_accounts_credential_source_ck` fixing the credential source to `velexis`: an account sells through a Velexis source of its own supplier and environment, never an OTA's own source, and no source has two accounts (`supplier_accounts_supply_source_uq`). The host is `https://…`, or the loopback fake in development (`supplier_accounts_host_ck`), with no fixed value per environment: PKFare gives the production address after testing (PKF-002) and its value is assumed (PKF-003); PBE-084 adds the official-host rule in production. The currency is three capital letters; the floor and the warning level are 0 or more. |
| `supplier_wallet_readings` | `id` (`swr_` + ULID), `supplier_account_id`, `read_at`, `outcome` (`balance`, `rejected`, `unavailable`: the three outcomes of PBE-083's gateway), `balance` (`numeric(12,2)`), `currency`, `created_at` | `supplier_wallet_readings_balance_ck`: a `balance` reading has its amount and its currency, a `rejected` or `unavailable` one neither. No column holds a request or answer body, a key or a signature. A balance may be negative. An account with readings is not deleted (`ON DELETE RESTRICT`): it is disabled. Index (`supplier_account_id`, `read_at DESC`) for an account's last readings. |

The credentials (the PKFare facts: PKF-004, PKF-005, PKF-007, PKF-010):

- The partner key signs the legacy `sign`, the MD5 of the partner id and the key (PKF-004). A Signature V2 key is a key id, not secret, and a Base64 secret (PKF-010); the secret keys the HMAC-SHA256 of `X-PK-Signature` (PKF-005).
- Which one an adapter signs with depends on the mode of Velexis's Partner ID, which is assumed (PKF-007), so the row holds either or both. The key and the V2 pair are nullable; `supplier_accounts_signature_pair_ck` keeps the V2 key id and its secret both set or both empty, and `supplier_accounts_credential_ck` requires the key, the pair or both. One stored pair is enough: a new V2 key replaces it within the old key's retirement period (PKF-010). Which credential an adapter signs with is OBE-159's and PBE-083's once PKF-007 is known.
- Both secrets are envelope ciphertexts under the row's one `encryption_key_id` (§5), so `secrets:rewrap` moves them together (`REWRAP_SOURCES`, [platform-operations.md](runbooks/platform-operations.md) §8).
- The wallet's currency is not secret and no balance, floor or warning level. Staff never type it: PBE-084 sets it from the balance answer when it verifies the account.
- A reading stores the balance PBE-083 reads. WalletBalance answers the wallet's currency, status and six balances (PKF-059); which one ticketing debits is assumed (PKF-060). Proposed: the available balance; the column's comment says that PKF-060 is assumed.

What the OTA role reads, column by column as on `accounts`, so a column added later is not readable until a grant names it ([ADR-0004](../../docs/mvp/adr/0004-postgresql-schema-per-tenant.md), dated note of 2026-11-28):

| Table | `velexis_ota_app` may read | It may not read |
|---|---|---|
| `supplier_accounts` | `id`, `supplier_id`, `environment`, `host`, `partner_id`, `partner_key_ciphertext`, `signature_key_id`, `signature_secret_ciphertext`, `encryption_key_id`, `status`, `wallet_currency`, `supply_source_id`: what an adapter needs to sign a request, which account serves a source and its status, and the wallet's currency, in which OBE-165 prices the expected debit and OBE-177 counts the daily limit | the floor and the warning level (`wallet_floor`, `wallet_warning_level`), the verification's details (`last_verified_at`, `last_error`), `credential_source`, `version`, `created_at`, `updated_at` |
| `supplier_wallet_readings` | nothing | every column: a balance is never readable by the OTA backend |

It writes neither table. The records: [PADR-0020](adr/0020-supplier-registry-switches-and-suppliers-page.md) item 13, the id prefix `sac_` (the lead's ruling S9) and the currency column (the lead's ruling S14) are Proposed (lead); accepted with the owner's go for wave 72 on 2026-11-28 (ADR-0030 item 26). The Signature V2 pair, the one main account per supplier and environment, the composite foreign key with `credential_source` fixed to `velexis`, the readings' three outcomes and the host column are Proposed (lead) in PBE-079's note of 2026-11-28, made after the owner's go for wave 72 and named in the wave's report, where the owner may change them (2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")); a change after the merge is a later migration (conventions §9). The readings' id prefix `swr_` is Proposed (lead) in PBE-079's pull request. 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals").

### 4.13 The reconciliation tables (`0007`)

The reconciliation role works the ledger and the cases ([PADR-0021](adr/0021-reconciliation-role-ledger-and-cases.md) items 2, 4, 6 and 8; multi-supplier plan §4.12 and §4.13). The four tables hold platform rows only: the facts and the case messages come from the OTA backend on the queue (PBE-092), and the booking's details come through the support interface (OBE-196). No platform column reaches a tenant schema: a booking is named by its id and reference, as values. No column holds a traveller's name, contact or document number.

| Table | Columns | Rules |
|---|---|---|
| `platform_staff_roles` | `id` (`psr_` + ULID), `account_id`, `role` (`reconciliation`), `granted_by_account_id`, `granted_at`, `grant_reason` (5 to 500 characters), `revoked_by_account_id`, `revoked_at` | One row per grant of a role to an account. A revoke ends the row, and no row is deleted, so the rows are the history of who held the role. `platform_staff_roles_current_uq` (account and role, while not revoked): an account holds a role at most once at a time, and may get it again after a revoke. A revoke has its account and its time, not before the grant. PBE-091 writes it, and its guard reads the current row on every request. |
| `supply_ledger` | `id` (`sld_` + ULID), `tenant_id`, `environment`, `booking_id`, `booking_reference`, `supply_id`, `supplier_order_ref` (the supplier's order number), `status`, `cost_price` (the OTA's cost price), `expected_debit`, `reported_debit` and `reimbursements`, each with its `…_currency`, the dates of the facts `ordered_at`, `paid_at`, `ticketed_at`, `cancelled_at` and `reimbursed_at`, `last_sequence` (the highest sequence applied), `version`, `created_at`, `updated_at` | One row per supplier order: `supply_ledger_order_uq` (tenant, environment, supplier order number) refuses a second row. The environment is in the key, as on the OTA's bookings (`bookings_amadeus_order_uq`), so a test order never shares a row with a live order of the same number. The status is the kind of the fact of `last_sequence` (`created`, `paid`, `ticketed`, `cancelled`, `reimbursed`), and that fact's date is set (`supply_ledger_status_date_ck`). An amount and its currency are both set or both empty; an amount is 0 or more, `numeric(12,2)` as the wallet's, and a currency is three capital letters. An amount that a source lacks stays empty (OBE-195). The supply id is one of `supply_source_ids` (foreign key), whose history names the supplier at any date. Index (tenant, booking) for the handoff's check (PBE-093) and a case's supplier order. PBE-092 upserts a row by tenant, environment and supplier order number, and changes it only for a higher sequence. |
| `supply_cases` | `id` (`scs_` + ULID), `tenant_id`, `environment`, `booking_id`, `kind`, `state`, `opened_at`, `due_at`, `taken_by_account_id`, `taken_at`, `escalated_at`, `order_outcome`, `supplier_order_ref`, `version`, `created_at`, `updated_at` | One supplier-side question on one booking. The kinds follow the table of plan §4.12: `paid_not_ticketed` (the ticket was rejected or not issued after the payment), `cancel_request`, `schedule_change`, `non_refundable` and `order_unknown`. The states are `open`, `taken`, `quoted`, `submitted`, `outcome_recorded` and `closed`; which steps a kind takes is PBE-094's. `supply_cases_opening_uq` (tenant, booking, kind, opening time): a second delivery of one `supply.case_opened` adds no case (PBE-092), and its index also serves a booking's cases. The due time stays empty until PBE-094 sets it. Who took the case and when are both set or both empty. A case finds its supplier order through the booking's ledger row; only a case `order_unknown` stores one, by its outcome: `found` with the order number, or `no_order` without one. `escalated_at` marks a case that is overdue for a second day (PBE-094). |
| `supply_case_events` | `id` (`sce_` + ULID), `supply_case_id`, `step`, `actor_type`, `actor_account_id`, `occurred_at`, `amount`, `currency`, `note` (1 to 2,000 characters), `created_at` | Append-only: one row per step of a case. The steps are `opened`, `taken`, `quoted`, `submitted`, `outcome_recorded`, `closed`, `note`, `overdue` and `escalated`. The actor is a platform account (`account`: the role holder), the platform itself (`system`: the overdue job) or the OTA backend (`ota`: the opening message); only `account` names an account. The amount of a step (a quote: what the supplier would return; an outcome: what it returned) has its currency, as on the ledger. One `opened` event per case (`supply_case_events_opened_uq`). A case with events is not deleted (`ON DELETE RESTRICT`). Index (case, time) for a case's history. A note that holds a card number is refused before it is stored (PBE-094). |

Privileges: `velexis_platform_app` gets `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the four tables from the default privileges of `deploy/postgres/bootstrap.sql`; the migration grants nothing itself. It revokes `UPDATE`, `DELETE` and `TRUNCATE` on `supply_case_events` from the platform role, as `0002` does on `platform_audit_log` (§4.7), so the steps of a case are append-only by privilege. `velexis_ota_app` has no privilege on any of the four tables, and `R__ota_read_access.sql` does not change: the platform tables of the ledger and the cases are written by the platform only (multi-supplier plan §4.13).

The records: PADR-0021 items 6 (the ledger) and 8 (the cases) are Proposed (lead); accepted with the owner's go for wave 73 on 2026-11-28 (ADR-0030 item 26). The column names and types, the id prefixes, the role's value, the ledger's statuses and its dates per fact, the kinds and states of a case, its opening key and its outcome values, the steps and actors of an event, the bounds of a reason and a note, the ledger's unique key (tenant, environment, supplier order number), and the CHECKs above are each Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals"). A change after the merge is a later migration (conventions §9).

### 4.14 The daily limit per OTA (`0009`) and the per-tenant switch (PBE-082)

`tenants.supply_daily_limit_minor` is an OTA's daily limit of tickets paid from Velexis's wallet ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 23 and 27; [PADR-0020](adr/0020-supplier-registry-switches-and-suppliers-page.md) items 17 and 18; multi-supplier plan §4.6). The owner's words: "Keep limit to 0. It should be configurable from Platform Admin's OTA management." and "no ticket is paid from the wallet until staff set a limit."

| Column | Type and rules | Meaning |
|---|---|---|
| `supply_daily_limit_minor` | `bigint NOT NULL DEFAULT 0`; CHECK `tenants_supply_daily_limit_minor_ck`: 0 to 9007199254740991, the largest integer a JSON number holds exactly | An amount in minor units of the currency of Velexis's PKFare wallet (`supplier_accounts.wallet_currency`, §4.12, which staff never type), per UTC calendar day, counting the sum of the expected debits of the OTA's orders whose payment was requested that day. 0 pays no ticket from the wallet. |

- The unit, the UTC calendar day and what the limit counts are the lead's ruling S8 and PBE-082 step 5: Proposed (lead); accepted with the owner's go for wave 74 on 2026-11-29 (ADR-0030 item 26).
- `adminSetSupplyDailyLimit` writes it with a reason and one `tenant.supply_daily_limit_changed` audit row, and publishes the `tenant` invalidation after the commit. It changes `updated_at` and keeps `version`: the limit is not part of `Tenant` or `AdminTenant`, so a pending profile edit keeps its `If-Match`. `adminGetTenant` answers it as `supplyDailyLimit`.
- The OTA backend reads it with the cached tenant row (`tenant:<tenantId>`) under the table-level `SELECT` it has on `tenants`, so `0009` grants nothing, and OBE-177 enforces it before the payment capture. Nothing enforces it before OBE-177. Whether it also counts tickets paid from the test wallet is ADR-0030 question 14.
- `SupplierConnectionsModule` (its `TenantSupplyRepository`) writes this one column of `tenants`, beside the per-tenant switch; the tenants module writes the rest of the row.

The per-tenant switch (`supplier_connections.sales_enabled`, §4.11) is written by `adminSetSupplySourceState`, with a reason, one `supply_source.tenant_state_changed` audit row and the `connection` invalidation after the commit. It changes `updated_at` and keeps the connection's `version`. A Velexis source of a supplier other than Amadeus reaches its account through the source, so an OTA has no connection on it until staff switch it on: the first switch inserts the OTA's `velexis` row on the source (`active`, no credentials, no Amadeus account, no office), and until then the source is off for the OTA. An OTA's Velexis Amadeus connection comes from the office pool (provisioning's test row, the live request, the admin's assignment), which keeps switching it on, so the rows that exist and the row provisioning creates keep selling; the switch only changes such a row.

The column's name, type and bound, the module that writes it, that neither write changes a `version`, and the shape of the inserted connection are Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals"). The comment of `0009_add_tenant_supply_daily_limit.sql` words the column, its name, its type and its bound as proposals of wave 74 too; an applied migration is never edited, so this section and the `0009` row of §2 record their acceptance. A change after the merge is a later migration (conventions §9).

### 4.15 Velexis's supply rules (`0010`)

A supply rule is data that the engine's hooks apply to Velexis sources (multi-supplier plan §4.3 and A2; [ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 20; OADR-0019 items 12 and 13). Velexis staff write Velexis's rules through the platform admin's four operations, with a reason (PBE-089); an OTA never sees them (A14, second sentence). The owner's go for wave 77 on 2026-11-30 accepted the Velexis part of OADR-0019 item 13 that this builds (no rule crosses ownership), the sentence of the lead's ruling S14 that a Velexis rule carries an environment column, keeps its sources as `supply_sources` rows and that the API takes and answers current supply ids, and the first sentence of A21: the rules reach the OTA backend by a read grant on this table, which PBE-088 adds with its reader. Nothing applies a rule yet: PBE-088 hands the stored rules to the parser of OBE-189, and OBE-190 to OBE-193 bind the handlers.

| Table | Columns | Rules |
|---|---|---|
| `supply_rules` | `id` (`rul_` + ULID), `environment`, `state` (`on` or `off`, `off` for a new rule), `version` (the current one, from 1), `hook` (`pre-action`, `post-action`, `post-merge`), `conditions` and `effect` (JSON objects), `priority` (0 to 100000), `active_from`, `active_until`, `all_tenants`, `updated_by_account_id`, `created_at`, `updated_at` | One row per rule, with its current version's content. The environment never changes: it is the environment whose Velexis sources the rule may name and whose OTAs it applies to. A switch changes `state` and keeps `version`. `supply_rules_window_ck`: a window's start comes before its end. The platform role may not delete or truncate it: no operation deletes a rule. |
| `supply_rule_versions` | `supply_rule_id`, `version`, `hook`, `conditions`, `effect`, `priority`, `active_from`, `active_until`, `all_tenants`, `changed_by_account_id`, `reason` (5 to 500 characters), `created_at`; primary key (rule, version) | Every version of a rule, the current one included, with who wrote it, when and why. A change adds the next version and keeps this one; the platform role may only read and insert it. |
| `supply_rule_sources` | `supply_rule_id`, `version`, `role` (`condition` or `preferred`), `supply_source_id`; primary key (rule, version, role, source) | The sources a version names, as `supply_sources` rows: `condition` for each source of `conditions.supplyIds`, `preferred` for the source of the effect `prefer_source` (one per version, `supply_rule_sources_preferred_uq`). A source a version names is never deleted (`ON DELETE RESTRICT`). Append-only. |
| `supply_rule_tenants` | `supply_rule_id`, `version`, `tenant_id`; primary key (rule, version, OTA) | The OTAs a version is for when `all_tenants` is false. A deleted OTA leaves the versions that named it (`ON DELETE CASCADE`); a rule that named only that OTA then applies to none. Append-only. |

The stored shapes are those of the rule model of the OTA backend (OBE-189, `ota/backend/src/supply/rules/supply-rules.types.ts`): `conditions` holds the condition fields but `supplyIds`, which the `condition` rows hold, and `effect` holds the one effect with its values but the `supplyId` of `prefer_source`, which the `preferred` row holds. The API takes and answers each source as its current supply id (`supply_source_ids`), so a rotated id (PBE-080) changes nothing a rule matches. The current version's sources and OTAs are the rows of `supply_rules.version`.

What the platform admin's service checks before it writes (PBE-089 steps 3 and 4), with a `400 VALIDATION_FAILED` field error each: exactly one effect, one that fits its hook (`exclude_source` and `set_deadline` pre-action, `block_carrier` and `adjust_price` post-action, `prefer_source` and `set_share` post-merge), the numbers inside the model's bounds, the dates, days and window in order, `block_carrier` only with carriers, every source the current supply id of a Velexis source of the rule's environment, and every named OTA one that exists. The CHECKs hold what one row can: the hooks, states and environments, the bounds of the version and the priority, the window in order, JSON objects, and a reason of 5 to 500 characters.

Privileges: `velexis_platform_app` keeps `SELECT`, `INSERT` and `UPDATE` on `supply_rules` and only `SELECT` and `INSERT` on the three tables of the versions (`0010` revokes the rest of bootstrap's default privileges, as `0007` does on `supply_case_events`). `velexis_ota_app` has no privilege on any of the four: PBE-088 grants its `SELECT` with its only reader (the lead's ruling S16), and `R__ota_read_access.sql` does not change here. 2026-12-01 (PBE-088): `R__ota_read_access.sql` now grants `velexis_ota_app` a table-level `SELECT` on `supply_rules`, `supply_rule_sources` and `supply_rule_tenants`, with its only reader (`PlatformReadRepository.velexisSupplyRules`), and nothing on `supply_rule_versions`; the role writes none of the four. The OTA backend reads, for one tenant and one environment, the rules that are `on` and have `all_tenants` or a `supply_rule_tenants` row of the tenant, with the `supply_rule_sources` rows, both of the rule's current version (joined on `supply_rules.version`), never an older version's. The grant on these three tables is the lead's ruling S16 with the note of 2026-12-01 after PBE-089, accepted with the owner's go for wave 78 on 2026-12-01 (ADR-0030 item 26). The read's name, its join on the current version, the table-level form of the grant and the cache key's full text are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the owner's go for wave 79.

The table names, columns and types, the prefix's table (`rul_` itself is the block's, accepted with the owner's go for wave 77), the state values and that a new rule starts `off`, `all_tenants`, the roles `condition` and `preferred`, the CHECKs, the cascade of a deleted OTA and the privileges are Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it. 2026-12-01: accepted with the owner's go for wave 78. The header comment of the applied migration `0010_add_supply_rules.sql` words the same choices as proposals of wave 77, with the file's number `0010` and its phase; those are accepted too, and this note records it, since an applied migration is never edited. A change after the merge is a later migration (conventions §9).

## 5. Encrypted columns and their associated data

Every ciphertext uses the envelope of ADR-0010 with associated data `"platform.<table>.<column>:<row id>"`.

| Column | Holds | Decrypted by |
|---|---|---|
| `accounts.mfa_secret_ciphertext` | TOTP secret | Platform API (sign-in), OTA API (password grant only) |
| `amadeus_accounts.client_secret_ciphertext` | Velexis Amadeus secret | Platform worker (verify), OTA backend (calls) |
| `supplier_connections.client_secret_ciphertext` | OTA-owned Amadeus secret | Platform worker (re-encrypt on apply), OTA backend |
| `payment_provider_connections.secret_ciphertext`, `webhook_secret_ciphertext` | OTA-owned Stripe keys (`api_keys` mode) | OTA backend |
| `credential_submissions.secret_ciphertext`, `webhook_secret_ciphertext` | Pending secrets, purged at the end | Platform worker |
| `tenant_payout_accounts.bank_details_ciphertext` | IBAN or account and routing numbers | Platform API (admin reveal, audited) |
| `provisioning_jobs.reveal_ciphertext` | Raw test keys for one reveal | Platform API (reveal), then erased |
| `email_outbox.secret_payload_ciphertext` | Links with tokens | Platform worker (render), then erased |
| `supplier_accounts.partner_key_ciphertext`, `signature_secret_ciphertext` | Velexis's partner key and Signature V2 secret with a supplier other than Amadeus (§4.12) | Platform worker (verify, wallet watch: PBE-084, PBE-087), OTA backend (signing: OBE-159) |

When a secret moves from a submission to a connection, the worker decrypts it and encrypts it again with the connection's associated data, because a ciphertext copied between rows does not decrypt ([ADR-0010](../../docs/mvp/adr/0010-secrets-envelope-encryption.md)).

2026-11-28 (PBE-079): `velexis_ota_app` reads the two ciphertexts of `supplier_accounts` and their `encryption_key_id` by a column grant of `0006`, as it reads `amadeus_accounts.client_secret_ciphertext`, because the OTA backend signs each supplier request with the decrypted key in memory (multi-supplier plan §9.4). It never reads the floor, the warning level or a balance (§4.12).

## 6. Status values used by the platform

A value marked **reserved** is one the column's CHECK constraint allows (and, where the API names the column, its enum) but that no MVP code writes: nothing may rely on it, and no platform admin filter offers it. The values stay valid, so no migration removes them; a task that starts writing one moves it out of "Reserved" here. Note (2026-11-21, KI-014 and KI-015, approved by the owner; FIX-W68-PLATFORM): every writer of these columns was checked against this table on 2026-11-21; `accounts`, `tenant_memberships` and `tenant_schema_migrations` were added, `supplier_connections.status` `invalid_credentials` was found unwritten as well, and the manual subscriptions' `active` was added.

| Column | Values and meaning |
|---|---|
| `accounts.status` | `pending_verification` (signed up, address not verified), `active`, `disabled` (by Velexis staff; enabling goes back to `active`, or to `pending_verification` without a verified address). Reserved: `locked`, `deleted`. The sign-in lockout writes `locked_until` (five wrong passwords, 15 minutes) and leaves `status` alone, so the platform admin shows a `pending_verification` or `active` account whose `locked_until` is in the future as `locked`, and its `status=locked` filter finds exactly those (`adminListAccounts`; a `disabled` account stays `disabled`). No MVP code erases an account. |
| `tenants.status` | `provisioning` (created, schema not ready), `active`, `suspended`, `failed` (setup failed or Checkout abandoned). Reserved: `deprovisioning`, `deleted` (post-MVP; the API's `TenantStatus` does not name them). |
| `tenant_memberships.status` | `active`, `removed` (taken off the team, or left it; the row stays). Reserved: `suspended`. |
| `provisioning_jobs.status` | `queued` (waiting for dispatch or its gate), `running` (dispatched, lease in `locked_until`), `succeeded`, `failed`, `canceled`. |
| `tenant_schema_migrations.status` | `applied` (the provisioning post-step mirrors each migration the OTA worker applied to the tenant's schema). Reserved: `pending`, `running`, `failed`, `rolled_back`. |
| `subscriptions.status` | Stripe's statuses; `billing_provider = 'manual'` rows use `trialing`, `active` (paid outside Stripe, set by an admin), `past_due` and `canceled` only. |
| `supplier_connections.status` | `pending_verification` (no office yet, or credentials not verified), `active`, `disabled`. Reserved: `invalid_credentials` (the OTA's own credentials are verified in `credential_submissions` before they replace a connection's, so a refusal leaves the connection as it was; `amadeus_accounts.status` does write `invalid_credentials`). |
| `payment_provider_connections.status` | `pending` (Connect account cannot charge yet), `active`, `disabled` (deauthorised or switched off by an admin). Reserved: `error`. |
| `amadeus_offices.status` | `available`, `assigned`, `releasing`, `retired`. |
| `supply_sources.sales_stop` | None (the source has no stop). Reserved until PBE-081, PBE-087 and X-066 write them: `staff`, `wallet_watch`, `balance_refusal`. 2026-11-29: PBE-081 writes the stop through one function, `SupplySourceStops` of `SupplierConnectionsModule`: `staff` from `adminSetSupplySourceStop`. PBE-087 (`wallet_watch`) and X-066 (`balance_refusal`) are still to come, and they call the same function. |
| `supplier_accounts.status` | As `amadeus_accounts.status`. Reserved until PBE-084 writes them: `pending_verification` (created, or credentials changed), `active` (a verification read a balance; a `live` account needs a floor), `invalid_credentials` (the supplier refused the read), `disabled` (by staff). |
| `supplier_wallet_readings.outcome` | Reserved until PBE-087 writes them: `balance` (the supplier answered a balance, stored with its currency), `rejected` (the credentials or the host were refused, a redirect included), `unavailable` (a time-out, a network or a server error). |
| `platform_staff_roles.role` | Reserved until PBE-091 writes it: `reconciliation` (the reconciliation role, PADR-0021 item 2). |
| `supply_ledger.status` | The kind of the fact of `last_sequence`. Reserved until PBE-092 writes them: `created`, `paid`, `ticketed`, `cancelled` (cancelled or released), `reimbursed`. |
| `supply_cases.kind` | Reserved until PBE-092 writes them: `paid_not_ticketed`, `cancel_request`, `schedule_change`, `non_refundable`, `order_unknown`. |
| `supply_cases.state` | Reserved until PBE-092 and PBE-094 write them: `open` (arrived), `taken`, `quoted`, `submitted`, `outcome_recorded`, `closed`. |
| `supply_cases.order_outcome` | None (no outcome yet, or another kind). Reserved until PBE-094 writes them: `found` (with the order number), `no_order`. |
| `supply_case_events.step` | Reserved until PBE-092 and PBE-094 write them: `opened`, `taken`, `quoted`, `submitted`, `outcome_recorded`, `closed`, `note`, `overdue`, `escalated`. |
| `supply_case_events.actor_type` | Reserved until PBE-092 and PBE-094 write them: `account` (a platform account, the role holder), `system` (a platform job), `ota` (the OTA backend's message). |
| `credential_submissions.status` | `pending`, `verifying`, `applied`, `failed`, `superseded`. |
| `settlements.status` | `draft`, `approved` (to be paid), `paid`, `carried_forward` (net ≤ 0, rolled into the next statement), `void` (drafts only). |
| `stripe_events.status` | `received`, `processing`, `processed`, `ignored` (no tenant, or a type we do not handle), `failed`. |
| `email_outbox.status` | `pending`, `sending`, `sent`, `failed`. Reserved: `canceled`. |
