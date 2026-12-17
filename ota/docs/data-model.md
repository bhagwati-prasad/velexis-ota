# OTA data model

This document describes how the OTA backend uses its data: the tenant schema (one `tenant_<key>` per OTA, owned by the OTA backend), the `reference` schema it reads, and the platform tables it reads through its read-only role. It links the validated baseline DDL and ER diagrams instead of repeating them, lists which module owns which tenant table, and explains every change of tenant migration `0002` and why the MVP needs it. The exact SQL of `0002` is in [`data-model-migration-0002.md`](data-model-migration-0002.md).

Related: [db README](../../docs/velexis-sdk/db/README.md) (tenancy design), [ADR-0004](../../docs/mvp/adr/0004-postgresql-schema-per-tenant.md), [ADR-0005](../../docs/mvp/adr/0005-data-access-kysely-sql-migrations.md), [ADR-0021](../../docs/mvp/adr/0021-migration-cli-and-repeatable-grants.md), [platform data model](../../platform/docs/data-model.md), [`architecture.md`](architecture.md) §4, [`api-changes.md`](api-changes.md).

## 1. Sources and migrations

| What | Where |
|---|---|
| Baseline DDL (42 tables), validated on PostgreSQL 16 | [`docs/velexis-sdk/db/tenant.sql`](../../docs/velexis-sdk/db/tenant.sql) |
| Column meanings | [`dictionary.json`](../../docs/velexis-sdk/db/dictionary.json) (generated from the DDL comments) |
| ER diagram | [`er/er-tenant.mmd`](../../docs/velexis-sdk/db/er/er-tenant.mmd), [`er/er-tenant.svg`](../../docs/velexis-sdk/db/er/er-tenant.svg); overview [`er/er-overview.svg`](../../docs/velexis-sdk/db/er/er-overview.svg) |
| Status machines, money and id conventions | [db README §2.1](../../docs/velexis-sdk/db/README.md) |
| Which API area uses which table | [db README §10](../../docs/velexis-sdk/db/README.md) and each operation's `x-tenant-tables` |
| Tenant migrations | `ota/backend/migrations/tenant/` |

| File | Content | Lands in |
|---|---|---|
| `0001_baseline.sql` | Byte-for-byte copy of `tenant.sql` (a unit test compares checksums) | M0 (X-012) |
| `0002_add_mvp_tenant_deltas.sql` | All MVP deltas below, phase `expand` | M2, one task, before the first shopping endpoint |
| `0003_add_booking_sync_claim.sql` | `bookings.sync_claimed_at` and `bookings.sync_changes` (§3.7), phase `expand` | M3 (FIX-W27-SYNC, lead decision (3) of 2026-10-23) |
| `0004_add_payment_card_fee_lines.sql` | `payments.card_fee_lines` (§3.8), phase `expand` | M3 (FIX-W28-CANCEL, lead decision (2) of 2026-10-23, second batch) |
| `0005_add_cancellation_claim_tighten_calling_codes.sql` | `bookings.cancellation_claimed_at` and the calling-code CHECKs of `customers` and `saved_travelers` narrowed to one to three digits (§3.9), phase `contract` | M3 (FIX-W31-OTA, lead decision (1) of 2026-10-27) |
| `0006_…` | Reserved for OBE-105 (the offers a checkout keeps), which runs after the launch: on an existing schema it applies after `0007` and the later files of M7 | M6, after the launch |
| `0007_add_offer_source_columns.sql` | The supply source of stored offers and priced offers (`supplier`, `supply_id`, `supplier_offer_ref`), their Amadeus columns nullable but required of an Amadeus row, and the table `flight_search_sources` (§3.10), phase `expand` | M7 (OBE-113) |
| `0008_allow_platform_staff_actor.sql` | The `staff_actions` actor `platform_staff` of the support interface (§3.11), phase `expand` | M7 (OBE-196) |
| `0009_add_booking_source_columns.sql` | The supply source of a booking (`supplier`, `supply_id`, `supplier_order_ref`) and the rule `hasSupplierOrder` (§3.12), phase `expand` | M7 (OBE-125) |
| `0010_add_booking_supplier_fence.sql` | The supplier fence of the bookings: the CHECK `bookings_supplier_fence_ck`, added `NOT VALID` and then validated (§3.14), phase `expand` | M7 (OBE-145) |
| `0011_add_booking_supplier_orders.sql` | The table `booking_supplier_orders`: one row per supplier order of a booking whose source is paid from a supplier balance, with its write-aheads, deadlines, debits and open-case mark (§3.15), phase `expand` | M7 (OBE-168) |
| `0012_add_supplier_request_supply_id.sql` | The supply id of each supplier call: the nullable `supplier_requests.supply_id` with the `sup_` prefix CHECK, which the console's supplier log reads to list the OTA's own sources (§3.17), phase `expand` | M7 (OBE-149) |
| `0013_allow_pkfare_supplier_requests.sql` | PKFare calls in `supplier_requests`: the provider CHECK gains `pkfare`, `amadeus_api` and `amadeus_operation_id` nullable behind a CHECK for Amadeus rows, the nullable `supplier_operation` (§3.18), phase `expand` | M7 (OBE-159) |
| `0014_allow_offer_content_types.sql` | The content type of a stored offer: the CHECK of `flight_offers.source` takes `LCC` and `OTHER` beside Amadeus's five values, added `NOT VALID` and then validated (§3.19), phase `expand` | M7 (OBE-153) |
| `0015_…` and later | Later changes | When needed |

One file for all MVP deltas avoids number clashes between agents working in parallel; the columns used only in M3 or M4 are nullable or have safe defaults, so they cost nothing earlier. The cross-cutting [schema delta table](../../docs/mvp/architecture.md#schema-deltas-named-by-the-cross-cutting-adrs) lists `payments.provider` adding `airline` under M3; shipping it in `0002` during M2 meets that milestone early, as the platform plan does with its own `0002`. Rules for every tenant migration ([`conventions.md` §9](../../docs/mvp/conventions.md#9-database-migrations)): unqualified names, no `search_path`, no other schema except `reference` by value, `text` + `CHECK` statuses, `COMMENT ON` for every new table and column, CHECK lists extended with `NOT VALID` then `VALIDATE`, and the code works with schema versions N-1 and N. New tables need no `GRANT`: provisioning sets default privileges for `velexis_ota_app` in each schema ([OADR-0007](adr/0007-tenant-migration-runner-and-provisioning-worker.md)).

## 2. Tenant tables by owning module

Every table belongs to exactly one module, which owns its repository. Other modules call that module's service.

| Module | Tables |
|---|---|
| `provisioning` | `schema_migrations` (through the runner) |
| `identity` | `customers`, `customer_identities`, `customer_sessions`, `customer_password_resets`, `customer_consents` |
| `account` | `customer_preferences`, `customer_data_exports`, `saved_travelers`, `saved_traveler_documents` (deferred operations; tables stay empty in the MVP) |
| `storefront` + `settings` | `storefront_settings`, `storefront_pages` (new), `storefront_assets` (new) |
| `pricing` + `settings` | `markup_rules`, `fee_rules` |
| `shopping` | `flight_searches`, `flight_offers`, `offer_upsells`, `priced_offers`, `flight_search_sources` (new, `0007`) |
| `checkout` | `checkouts`, `checkout_travelers`, `checkout_contacts`, `checkout_ancillaries`, `checkout_remarks` |
| `payments` | `payments`, `payment_events`, `refunds` |
| `bookings` | `bookings`, `booking_associated_records`, `booking_travelers`, `booking_contacts`, `booking_segments`, `booking_tickets`, `booking_ancillaries`, `booking_remarks`, `booking_events`, `booking_access_tokens`, `booking_supplier_orders` (new, `0011`) |
| `documents` | `booking_documents` |
| `notifications` + `settings` | `notifications`, `notification_templates` |
| `amadeus` | `supplier_requests` |
| `console` | `staff_actions`, `queue_snapshots` |
| `common` | `idempotency_keys` |

### 2.1 Platform and reference data read

- **Platform** (read-only, cached 60 s, invalidated by `vx:invalidate`): `tenants`, `tenant_domains`, `api_keys`, `tenant_memberships`, `accounts` (identity and MFA columns), `plans`, `supplier_connections`, `payment_provider_connections`, `amadeus_accounts`, `amadeus_offices`. The columns the OTA relies on are listed in [platform architecture §6.2](../../platform/docs/architecture.md#62-platform-tables-the-ota-backend-reads).
- **Reference** (read through the `search_path`): `airports`, `cities`, `airlines`, `countries`, `currencies`, `time_zones`, `aircraft`. Time zones convert Amadeus local times to UTC for `first_departure_at`, `last_arrival_at` and `ticketing_deadline_at`.

### 2.2 The provider account a payment was created on (OBE-077)

The platform updates a tenant's `payment_provider_connections` row in place when the OTA changes its Stripe account mode ([PADR-0011](../../platform/docs/adr/0011-stripe-connect-standard-and-api-key-connections.md) point 1), so `payments.provider_connection_id` alone does not say where a PaymentIntent lives. checkout.createPayment therefore records the account with the Stripe payment row it inserts, in the existing `payments.metadata` column (no migration): `{"connection": {"accountMode": "velexis" | "connect_standard" | "api_keys", "accountReference": "acct_…" | null}}`, a mode and an account id, never a key. Every later Stripe call for the payment (the payment steps, checkout.complete, the payments queue, cancellations, the reconciliation, the console) is made on that account (`recordedPaymentAccount`, `src/payments/payment-gateway.ts`; PADR-0011 point 7): a mode switch never moves a payment. The console shows that mode as the payment's `providerConnection.accountMode`. Payments written before OBE-077 have `{}` and are `velexis` ones, the only mode served before (the console shows their connection's mode); airline-card payments keep `{}`.

## 3. Every delta of `0002` and why

### 3.1 Payments: the airline-card method

| Change | Why |
|---|---|
| `payments.provider` CHECK adds `airline` | [ADR-0011](../../docs/mvp/adr/0011-payments-stripe-and-airline-card.md) names this delta: an airline-card payment has no PSP; the airline charges the card. |
| `payments.method` CHECK adds `airline_card` | The API exposes the method as `airline_card` ([`api-changes.md`](api-changes.md) §3) so the console and reports can tell it from a Stripe `card`. |
| CHECK `payments_airline_card_ck`: `provider = 'airline'` exactly when `method = 'airline_card'`, and then no `provider_payment_id`, no `provider_customer_id`, no expiry month or year, no `three_ds`, no `next_action`, `capture_method = 'automatic'` | ADR-0011 keeps only brand, BIN, last 4 and the outcome. The database refuses any other card attribute on these rows, so a coding mistake cannot store more. The PAN and security code have no column anywhere. |

### 3.2 Checkouts: pricing mode

| Change | Why |
|---|---|
| `checkouts.pricing_mode` (`markup_rules` default, `net`) | The airline charges its own price (Amadeus total plus its card fee), so OTA markup and fees cannot be collected on that path. Choosing `airline_card` switches the checkout to `net` and its totals to the Amadeus amounts; choosing Stripe switches back. The existing CHECK `total = offer + ancillaries + fees` still holds. `bookings.pricing_mode` already allows `net` ([OADR-0004](adr/0004-airline-card-data-handling.md)). |

### 3.3 Bookings: reconciliation after a timeout

| Change | Why |
|---|---|
| `bookings.create_order_started_at` | Set at the claim, just before Flight Create Orders. The reconciler looks for PNRs created around this instant, and adopts a `pending` booking without `reconcile_until` once this instant is more than 2 minutes old (a stale claim: `reconcile_until = now + 15 min`; [OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) point 4). |
| `bookings.reconcile_until`, `reconcile_attempts`, `reconcile_outcome` (`found`, `not_found`, `manual_review`) | The contract promises a decision within 15 minutes after `504 SUPPLIER_TIMEOUT`. These columns hold the deadline, the progress and the result, so the idempotent replay and the console can show them ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md)). `manual_review` means the staff decide: an airline-card order that was not found, or, since FIX-W25-BOOKINGS, a search still incomplete at `reconcile_until` (the booking stays `pending` with its authorisation; OADR-0003 points 4 and 5). |
| Partial index `bookings_reconcile_idx` on `reconcile_until` where `status = 'pending'` | The scan runs every minute and must touch only pending rows. The table is small when `0002` runs (M2), so a plain `CREATE INDEX` in the transaction is fine. |

### 3.4 Storefront settings

| Change | Why |
|---|---|
| `legal_name`, `time_zone` | `StorefrontConfig.legalName` and `timeZone` are in the contract but have no column. The time zone also drives support hours and e-mail dates. |
| `default_market`, `markets` (jsonb) | `StorefrontConfig.defaultMarket` and `markets[]` have no column. |
| `support_details` (jsonb: hours, help centre URL, emergency phone) | `StorefrontSupport` has more than the existing `support_email` and `support_phone`. |
| `seo`, `consent` (jsonb) | `StorefrontSeo` and `StorefrontConsent` have no column. Kept as validated jsonb because the storefront only reads them as a whole. |
| `terms_version`, `privacy_version` | Sign-up records the accepted versions in `customer_consents`, and `StorefrontLegalLinks` returns them. |
| `airline_card_enabled_test`, `airline_card_enabled_live` (default `false`) | ADR-0011: the airline card is off by default and enabled **per OTA and environment**. The settings row is shared by both environments, hence two columns. Live stays refused while the global `AIRLINE_CARD_ENABLED` switch is off. |
| `booking_queue_number`, `booking_queue_category` | Every create-order request queues the PNR to this queue of the queuing office (`automatedProcess`), so a timed-out order can be found ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md)). Provisioning seeds the default of [OADR-0007](adr/0007-tenant-migration-runner-and-provisioning-worker.md). |
| `ops_alert_email` | Recipient of staff alerts (ticketing failed, manual review, airline-card abuse). Falls back to the owners' e-mails from the platform when empty. |
| `logo_asset_id`, `logo_dark_asset_id`, `logo_square_asset_id`, `favicon_asset_id`, `og_image_asset_id` → `storefront_assets` (RESTRICT) | The hosted storefront's CSP allows images from its own origin only ([ADR-0018](../../docs/mvp/adr/0018-hosted-storefront-custom-domains.md)), so brand images are uploaded and served by the backend. Foreign keys stop deleting an image in use. The baseline `logo_url` and `favicon_url` stay for compatibility but are not used by the MVP (contract phase later). |

Branding colours keep using `primary_color`, `secondary_color` and `theme` (fonts, radius, extra colours), as the baseline intended.

### 3.5 New tables

| Table | Why |
|---|---|
| `storefront_assets` (`ast_`) | Uploaded logos, favicon, Open Graph image and page images: type, size, dimensions, storage key, SHA-256. Immutable rows; a new upload is a new row. No SVG, no CSS ([OADR-0012](adr/0012-storefront-settings-assets-and-pages.md)). |
| `storefront_pages` (`stp_`) | OTAs without their own website need hosted terms, privacy, FAQ and "about" pages on the one static storefront. One row per slug and locale, Markdown subset, published flag, version for `If-Match`. |

```mermaid
erDiagram
  storefront_settings ||--o| storefront_assets : "logo, favicon, og image (RESTRICT)"
  storefront_pages }o..o{ storefront_assets : "page_image by id in Markdown"
  checkouts ||--o{ payments : "pricing_mode net when airline_card"
  bookings ||--o{ payments : "provider airline"
  bookings {
    timestamptz create_order_started_at
    timestamptz reconcile_until
    smallint reconcile_attempts
    text reconcile_outcome
  }
  storefront_assets {
    text id PK
    text kind
    text content_type
    text storage_key
    text content_hash
  }
  storefront_pages {
    text id PK
    text slug
    text locale
    text kind
    boolean is_published
  }
```

### 3.6 Considered and not added

| Idea | Why not |
|---|---|
| A column for the CSRF value or cookie sessions | The CSRF token is double-submit and stateless; cookie sessions reuse `customer_sessions` ([OADR-0006](adr/0006-storefront-cookie-sessions-and-csrf.md)). |
| A Stripe webhook inbox table | ADR-0011 de-duplicates on `payment_events.provider_event_id` (unique); the receiver stores the event as a `payment_events` row before acknowledging. |
| Card expiry or holder name on airline payments | ADR-0011 keeps brand, BIN and last 4 only; the new CHECK enforces it. |
| A table for staff sessions | Staff sessions live in Redis ([ADR-0008](../../docs/mvp/adr/0008-identity-accounts-customers-sessions.md)). |
| Default template rows for keys added later | The notification service falls back to code defaults when a tenant has no row, so new keys need no data backfill ([OADR-0013](adr/0013-notifications-and-booking-documents.md)). |
| Per-tenant roles or data keys | Not in the MVP ([ADR-0004](../../docs/mvp/adr/0004-postgresql-schema-per-tenant.md), [ADR-0010](../../docs/mvp/adr/0010-secrets-envelope-encryption.md)). |

### 3.7 The deltas of `0003`: the booking sync's claim and last changes

`ota/backend/migrations/tenant/0003_add_booking_sync_claim.sql` (FIX-W27-SYNC, lead decision (3) of 2026-10-23; [OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) follow-ups, [OADR-0014](adr/0014-per-tenant-workers-and-schedulers.md) point 6):

| Change | Why |
|---|---|
| `bookings.sync_claimed_at timestamptz` (nullable) | The claim of a synchronisation with Flight Order Management (the background sync's and the refreshes'): the sync skips a booking claimed in the last 30 minutes, a refresh is throttled by it. It replaces the staff-only `booking.sync_requested` events, about four a day per upcoming booking and one an hour near the ticketing deadline, which filled the console's timeline of 100 events. The events written before stay; no backfill (conventions §9: backfills are jobs), so a claim recorded as an event in the half hour before the upgrade is not seen and the booking may be synchronised once more. |
| `bookings.sync_changes jsonb NOT NULL DEFAULT '[]'` with `bookings_sync_changes_ck` (an array) | What the last recorded synchronisation changed, whichever path read the order (`[{path, label, before, after}]`, JSON pointers into the booking): the console's `ConsoleSupplierSync.differences`. Empty when it changed nothing. |

### 3.8 The delta of `0004`: the card fee's lines

`ota/backend/migrations/tenant/0004_add_payment_card_fee_lines.sql` (FIX-W28-CANCEL, lead decision (2) of 2026-10-23, second batch; [OADR-0005](adr/0005-markup-and-fee-engine.md) point 7, [OADR-0010](adr/0010-stripe-gateway-and-payment-webhooks.md) point 6):

| Change | Why |
|---|---|
| `payments.card_fee_lines jsonb NOT NULL DEFAULT '[]'` with `payments_card_fee_lines_ck` (an array) | The lines of `card_fee_amount` when the fee was quoted (checkout.createPayment, checkout.updatePayment): `[{source, ruleId, amount, refundable}]`, the Amadeus credit-card fee (`source: amadeus`, never refundable) and each OTA `payment_card` fee rule (`source: fee_rule`, its rule's `refundable` flag at that moment). A cancellation keeps the card fee unless its line is refundable; the rule can change or be deleted after the payment, so the flag travels with the payment. Payments written before the column keep an empty list, which counts as nothing refundable (no backfill: conventions §9). |

2026-12-10 (OBE-219; [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.7 to §4.9, plan key OS-10; [ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 4 and 6): the stored value `amadeus` of a line's `source` means the supplier's credit-card fee of the payment's source, whatever the source (the fee the priced offer held, the one the source's card-fee quote answered through the ingestion engine, or zero for a source that declares no card-fee quote, OBE-131), never refundable. The code names that fee neutrally (`supplierFee`, the quote's source `supplier_quote`, the payment event `payment.amount_updated`'s `supplierCardFee`), but the stored value keeps its name, which the column comment of `0004` names (`amadeus | fee_rule`): stored payments and the refund rule (`fee_rule` lines only) read as before, and no migration is added. A later migration may rename it (not OBE-219's). The `payment_events` rows written before OBE-219 keep `cardFeeSource: "amadeus"` and the payload member `amadeusCardFee`; the event rows are append-only and are not rewritten.

### 3.9 The deltas of `0005`: a cancellation's claim and the stored calling codes

`ota/backend/migrations/tenant/0005_add_cancellation_claim_tighten_calling_codes.sql` (FIX-W31-OTA, lead decision (1) of 2026-10-27; [OADR-0014](adr/0014-per-tenant-workers-and-schedulers.md) point 6, [OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) follow-up of 2026-10-26). Phase `contract`: it narrows two CHECKs, which the code of the previous release already respects (it stores one to three digits since FIX-W30-OTA), and adds a nullable column the previous release does not write.

| Change | Why |
|---|---|
| `bookings.cancellation_claimed_at timestamptz` (nullable) | The claim of a cancellation (T1 of bookings.cancel and console.bookings.cancel) for its Flight Order Management DELETE: written by the claim, cleared by every outcome step (the cancellation recorded, a request for the staff, the flag of a DELETE without an answer, the release of a DELETE that applied nothing), each its own claim's value only since FIX-W32-OTA. While it is less than 5 minutes old, the ticketing job skips the booking, console.bookings.issue refuses it and checkout.complete's own issuance leaves it to the job (FIX-W32-OTA), so no Flight Order Issue goes to an order being deleted, and bookings.cancel and console.bookings.cancel refuse a second cancellation (`409 BOOKING_NOT_MODIFIABLE`, `pending`, FIX-W32-OTA), so no second DELETE is sent; older, it is a request that stopped mid-DELETE and holds nothing back. No backfill (conventions §9): a cancellation in flight during the upgrade is not held, as before the column. |
| `customers_phone_country_code_check` → `customers_phone_country_code_ck`, `saved_travelers_phone_country_code_check` → `saved_travelers_phone_country_code_ck`: `phone_country_code ~ '^[0-9]{1,3}$'` instead of the baseline's `'^[0-9]{1,4}$'` | An ITU-T E.164 country calling code has one to three digits, and the API takes one to three since FIX-W30-OTA (`AmadeusPhone.countryCallingCode` `^\+?[0-9]{1,3}$`; account.update stores the digits without the `+`, the only writer of `customers.phone_country_code`; saved travellers have no writer in the MVP), so the database now holds what the API accepts. The migration first counts, per table, the rows a new CHECK would refuse; any such row stops it with an exception naming the table, the column and the count (`customers.phone_country_code: 2 row(s) hold a calling code of more than three digits; …`), the schema's transaction rolls back, and nothing is rewritten: the rows are corrected by hand, then the migration runs again. The new CHECK is added `NOT VALID`, the old one dropped, then the new one validated. The emergency contacts (`emergency_contact` of `saved_travelers`, `checkout_travelers` and `booking_travelers`) are `jsonb` without a CHECK, and the `reference.countries.calling_code` CHECK (`^[0-9]{1,4}$`, the platform's reference schema) is unchanged: the vendored snapshot holds the leading country code of every country (`1` for the NANP countries, never an area code such as `1268`), and the storefront offers no calling code from it (the traveller types one). |

### 3.10 The deltas of `0007`: the supply source of offers and priced offers, and `flight_search_sources`

`ota/backend/migrations/tenant/0007_add_offer_source_columns.sql` (OBE-113; [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.1 and §4.4, plan key E2-06; [ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 3, 9 and 14, [OADR-0019](adr/0019-supplier-ingestion-engine-and-adapters.md) items 3 and 8; the lead's rulings S1, S2, S12 and S16 of plan Annex D). Phase `expand`. `0006` is reserved for OBE-105, which runs after the launch. No row is rewritten or filled: a column added with a constant default rewrites nothing, and the old rows are Amadeus rows.

| Change | Why |
|---|---|
| `flight_offers.supplier`, `priced_offers.supplier`: `text NOT NULL DEFAULT 'amadeus'`, no CHECK of the suppliers | The supplier of the supply source a row came from (ADR-0030 item 14), the adapter's name. A row that the previous release inserts during the deploy fan-out names no supplier and is an Amadeus row, as every existing row is. No CHECK lists the suppliers: the registry refuses an unknown supplier (OBE-112), and the fake source and the unknown-source cases must be storable (S12). Every writer of this release names the supplier itself; the contract step OBE-215 (M8) drops the default (S1, S2). |
| `flight_offers.supply_id`, `priced_offers.supply_id`: `text`, nullable, `LIKE 'sup\_%'` | The supply id (`sup_` …) of the source, by value. Nullable now: OBE-147 makes the writers set it and fills the old rows in a batched job (conventions §9: no fill inside a migration), and OBE-215 makes it NOT NULL. The prefix CHECK refuses the supply source's own `ssr_` id, the one a writer could take by mistake. |
| `flight_offers.supplier_offer_ref`, `priced_offers.supplier_offer_ref`: `text`, nullable | The supplier's own reference of the offer or of the priced offer, opaque to the engine (the neutral offer's `supplierOfferRef`). It is kept whole: no length limit and no pattern CHECK, as PKFare's `solutionId` is opaque, may hold "+", "/" and "=" and is stored whole ([pkfare-facts.md](suppliers/pkfare-facts.md) PKF-022); what else it holds is OBE-161's. An Amadeus row leaves it empty and keeps its offer id in `amadeus_offer_id`. 2026-12-17 (OBE-161): a PKFare offer's `flight_offers.supplier_offer_ref` holds its complete price reference, one JSON text of what PrecisePricing names the offer by (`solutionId` whole, `solutionKey`, the counts, each journey's segments with their carrier, flight number, airports, local dates and times and booking code, and the solution's tags' codes; `ota/backend/src/supply/adapters/pkfare/price-reference.ts`), which a pure decoder reads back and which refuses any other text. |
| `flight_offers.amadeus_offer_id` and `priced_offers.amadeus_request` nullable, with `flight_offers_amadeus_offer_id_ck` and `priced_offers_amadeus_request_ck` (`supplier <> 'amadeus' OR … IS NOT NULL`, added `NOT VALID` and then validated) | Another supplier's offer has no Amadeus offer id and its pricing no Amadeus request; an Amadeus row keeps both, the default supplier included. |
| `flight_searches.amadeus_request` and `offer_upsells.amadeus_request` nullable, without a CHECK | A search or an upsell that sent no Amadeus request (one served by another source alone) has none; neither table names a supplier. |
| New table `flight_search_sources` (`fss_` ids): `search_id` (`ON DELETE CASCADE`), `supplier` (NOT NULL, no default, no CHECK of the suppliers), `supply_id` (nullable), `outcome` (`ok`, `empty`, `failed`, `timed_out`, `skipped`), `skip_reason` (set exactly when the outcome is `skipped`), `offers_received`, `offers_kept`, `offers_dropped` (NOT NULL, default 0), `duration_ms` (nullable), `created_at` | One row per search and supply source: the source's Search outcome of plan §4.1, why it was skipped (text, as a pre-action rule names its id and version, OBE-190), the offers it gave and those the search kept or dropped, and its duration. It goes with its search (the purge deletes it with the search). Its `supply_id` stays nullable: OBE-147 makes the row's writer set it, and OBE-215 does not touch it (S16). The helper `SearchesRepository.insertSearchSources` writes it; the fan-out of OBE-115 is its first caller. 2026-12-02 (wave-79 records): since OBE-190 a source that a Velexis rule removes at Search's pre-action is `skipped` with `skip_reason` `rule:<rul_…>@<version>` (the rule's id and version), and one removed without a reason keeps `pre_action`; the text is written as the engine gives it, with no migration. |

**The writers.** `SearchesRepository.insertOffers`, `OffersRepository.insertOffers` (the upsell) and `PricedOffersRepository.insert` take the source (`SupplySourceRef`: supplier and supply id) as an argument of their own and write `supplier` and `supply_id` from it on every row (`offers.repository.ts` `sourceColumns`, which refuses a source without a supplier), so no offer or priced offer is inserted without its source. `SearchesService`, `UpsellService` and `PricedOffersService` pass `AMADEUS_SOURCE` (`amadeus`, no supply id yet). Tenant data only through `tenantTx`. 2026-12-01 (OBE-147): the writers set `supply_id`; see §3.16.

**The readers that assume an Amadeus column.** They answer an Amadeus row as before. A row without the column (another supplier's, as the CHECKs keep it on every Amadeus row) is an internal error (`500 INTERNAL_ERROR`), never a guessed value, until OBE-160 makes them serve a search or an offer without it:

| Reader | Column | Without it |
|---|---|---|
| `SearchesRepository.searchById` | `flight_searches.amadeus_request` | answers it as stored (`null`); its user `SearchesService.searchResponse` needs it |
| `SearchesService.searchResponse` (the criteria echo, `amadeusRequestOf`) | `flight_searches.amadeus_request` | internal error |
| `SearchesRepository.offerSummaries` (facets, `upsellOfferIds`) | `flight_offers.amadeus_offer_id` | internal error (`requiredAmadeusOfferId`) |
| `OffersRepository` `OFFER_COLUMNS` (`offersByIds`, `upsellOffers`) | `flight_offers.amadeus_offer_id` | internal error |
| `OffersRepository.searchOfferIds` (`upsellFlightOfferIds`) | `flight_offers.amadeus_offer_id` | internal error |
| `OffersRepository.reusableUpsell` | `offer_upsells.amadeus_request` | never matches (`NULL = …` is not true): the upsell is called again |

2026-12-16 (OBE-160, its step 6; the lead's ruling S12 and the owner's answers of 2026-12-16 on its Files): the readers serve a search or an offer without the column, PKFare's being the first. A PKFare offer is stored with its reference (`solutionId`, whole) in `supplier_offer_ref` and no `amadeus_offer_id`; an Amadeus offer keeps its id in `amadeus_offer_id` as before. 2026-12-17 (OBE-161): the reference is the complete price reference, `solutionId` whole among its members (the column's row above); a row stored before OBE-161 keeps a bare `solutionId`, which the decoder refuses and nothing rewrites (PKFare stays off in deployed environments until OBE-162, and the offers expire with their search). A search that called no Amadeus source stores no `amadeus_request`: the column holds the Amadeus source's prepared request only. The treatment of each reader since then:

| Reader | Column | Without it, since OBE-160 |
|---|---|---|
| `SearchesRepository.searchById` | `flight_searches.amadeus_request` | answers it as stored (`null`) |
| `SearchesService.searchResponse` (the criteria echo) | `flight_searches.amadeus_request` | the echo without a supplier request (`searchCriteriaOf`: `amadeusQuery` and `amadeusBody` `null`, `amadeusOperationId` mirroring `mode`), as for a search a Velexis source took part in (OBE-150); `amadeusRequestOf` is asked only of a row that holds one |
| `SearchesRepository.offerSummaries` (facets, `upsellOfferIds`) | `flight_offers.amadeus_offer_id` | the offer keeps its place in the facets with `amadeusOfferId` `null`, and has no upsell link (`upsellLinkIdOf`); a row that names neither reference is still an internal error |
| `OffersRepository` `OFFER_COLUMNS` (`offersByIds`, `upsellOffers`) | `flight_offers.amadeus_offer_id` | the row's `amadeusOfferId` holds `supplier_offer_ref` (`requiredOfferRef`), the reference flights.price and flights.upsell send; a row that names neither is still an internal error |
| `OffersRepository.searchOfferIds` (`upsellFlightOfferIds`) | `flight_offers.amadeus_offer_id` | left out: it has no upsell link (`upsellLinkIdOf`); a row that names neither is still an internal error |
| `OffersRepository.reusableUpsell` | `offer_upsells.amadeus_request` | unchanged: never matches; a PKFare base offer's upsell is skipped by capability and stored without a request |

The search writes its sources' `flight_search_sources` rows before the fan-out too (OBE-160; the block's note of 2026-12-03): one per source of the plan, in the transaction that inserts the pending search, `skipped` with its reason for a source its `prepare` skipped and `failed` with no offers and no duration for every other, which the answer's rows replace (`SearchesRepository.insertSearchSources` deletes the search's earlier rows in its transaction). A pending search, or one that failed in the engine before an answer, so tells which sources take part. No migration: the outcome's CHECK holds the five outcomes, and `duration_ms` is nullable.

### 3.11 The delta of `0008`: the actor `platform_staff` of `staff_actions`

Tenant migration `0008_allow_platform_staff_actor.sql` (OBE-196, phase `expand`; [PADR-0021](../../platform/docs/adr/0021-reconciliation-role-ledger-and-cases.md) items 2, 4 and 5). The number follows OBE-113's `0007`; `0006` is reserved for OBE-105, and the runner orders the files by number and needs no unbroken sequence. No table and no column: two CHECKs of `staff_actions` are replaced, each added `NOT VALID`, the old one dropped and the new one validated in the schema's one transaction ([conventions §9](../../docs/mvp/conventions.md#9-database-migrations)).

- `staff_actions.actor_type` takes `platform_staff` beside `staff`, `api_key` and `system`: a holder of the reconciliation role of Velexis staff acting on a booking through the support interface (the tag `Support`, [`api-changes-console-and-internal.md`](api-changes-console-and-internal.md) §9). The inline CHECK `staff_actions_actor_type_check` of the baseline becomes the named `staff_actions_actor_type_ck`.
- `staff_actions_actor_ck` gains the branch of that actor: `actor_id` is the platform account (`acc_…`) by value and equals `account_id`, both `NOT NULL` (a CHECK passes on NULL, so the branch names them); `staff_id` and `staff_role` are `NULL`, because the role holder is no member of the OTA. The four branches of before are unchanged.
- The console shows the row among the booking's staff actions (`ConsoleActor.type` `platform_staff`, the name `Velexis support`, the account's id; that name and form are Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change it; 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")). The first writer is `redeemSupportHandoff` (`support.handoff_redeemed`, with the handoff's reason); the support reads of OBE-197 write theirs.
- The Kysely types keep their shapes: `actor_type` is `text`. `pnpm db:codegen` adds only the comments of `actor_type` and `actor_id` (the `COMMENT ON` lines of `0008`) to `packages/db/src/generated/tenant.ts`. Tests: [`../backend/test/integration/migrations/tenant-0008.int.test.ts`](../backend/test/integration/migrations/tenant-0008.int.test.ts).

### 3.12 The deltas of `0009`: the supply source of a booking and `hasSupplierOrder`

`ota/backend/migrations/tenant/0009_add_booking_source_columns.sql` (OBE-125; [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.1, §4.4 and §4.9, plan key E3-02; [ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 3, 9 and 14, [OADR-0019](adr/0019-supplier-ingestion-engine-and-adapters.md) items 2 and 8; the lead's rulings S1, S2 and S12 of plan Annex D). Phase `expand`. The number follows OBE-196's `0008`; `0006` is reserved for OBE-105. The number `0009` (this block's note of 2026-11-28) is Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals"). No row is rewritten or filled: a column added with a constant default rewrites nothing, and the old bookings are Amadeus bookings.

| Change | Why |
|---|---|
| `bookings.supplier`: `text NOT NULL DEFAULT 'amadeus'`, no CHECK of the suppliers | The supplier of the supply source the booking was ordered from, as on the offers and priced offers since `0007` (S1, S12). A booking that the previous release inserts during the deploy fan-out names no supplier and is an Amadeus booking, as every existing one is. No CHECK lists the suppliers: the registry refuses an unknown supplier, and OBE-126 and OBE-145 store bookings of the fake source and of an unknown supplier. The contract step OBE-215 (M8) drops the default. |
| `bookings.supply_id`: `text`, nullable, `LIKE 'sup\_%'` | The supply id of the source, by value, with the prefix CHECK of the offers' column (`0007`). Nullable now: OBE-147 makes the writers set it and fills the old rows in a batched job, and OBE-215 makes it NOT NULL. The prefix CHECK is Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals"). |
| `bookings.supplier_order_ref`: `text`, nullable | The supplier's own reference of the booking's order, opaque and kept whole: no length limit and no pattern CHECK, like `supplier_offer_ref` (OBE-113's note); this type is Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change it (this block's note of 2026-11-28). 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals"). For an Amadeus booking it is the Flight Order id, which `amadeus_order_id` also holds. |

**The writers.** Both inserts of a booking, the orchestrator's claim and the PNR import, go through `BookingsRepository.insertBooking`, which takes the source (`SupplySourceRef`) as an argument of its own and writes `supplier` and `supply_id` from it; a source without a supplier is refused, so no writer of this release relies on the default. The claim passes the priced offer's supplier (`priced_offers.supplier`, read by `BookingsRepository.pricedOfferSupplier`), the PNR import `amadeus`; both pass no supply id yet (OBE-147). 2026-12-01 (OBE-147): both pass a supply id now, and a batched job fills the old rows and copies `amadeus_order_id` into `supplier_order_ref`; see §3.16. Both writers of `amadeus_order_id`, `OrderRecorder.record` and the PNR import, also write `supplier_order_ref` (`supplier-order.ts` `amadeusOrderColumns`). Tenant data only through `tenantTx`.

**`hasSupplierOrder`.** The migration fills no old row (conventions §9), and the previous release still writes `amadeus_order_id` alone. So the rule of `ota/backend/src/bookings/supplier-order.ts`, the one place of it, reads `supplier_order_ref`, or, for an Amadeus booking without it, `amadeus_order_id`: `hasSupplierOrder` and `supplierOrderRefOf` for a row, `hasSupplierOrderSql` as a query fragment. A booking of another supplier never falls back to `amadeus_order_id`. It replaces the null tests of `amadeus_order_id` in the bookings and console modules: the customer's and the console's actions, the cancellation mode and checks, the refreshes and the sync claim, the ticketing claim, the console's sync state and issuance, booking changes and the PNR import's match. The four job queries keep their own test until OBE-126: the ticketing scan, the sync scan, the undecided cancellations (`cancellation-state.ts`) and the issuance after a late capture (`payments.repository.ts`). The batched job of OBE-147 copies `amadeus_order_id` into `supplier_order_ref` of the old Amadeus bookings, and the contract step OBE-215 (M8) removes the fallback: from then on the rule reads `supplier_order_ref` alone. Where a replaced site then calls Amadeus, it sends the order reference that `supplierOrderRefOf` gives, which for every booking of this release is the Flight Order id; and the PNR import attaches an order to no booking that has another order by the rule. Both are Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change them. 2026-11-29: accepted with the owner's go for wave 74 ("keep the proposals").

The Kysely types gain the three columns (`pnpm db:codegen`, with the `COMMENT ON` lines). Tests: [`../backend/test/integration/migrations/tenant-0009.int.test.ts`](../backend/test/integration/migrations/tenant-0009.int.test.ts) and `ota/backend/src/bookings/supplier-order.test.ts`; the writers' unit tests show the claim's supplier (`booking-orchestrator.service.test.ts`), the record step's two order columns (`order-recorder.test.ts`) and the PNR import's source and columns (`pnr-import.service.test.ts`).

### 3.13 The pricing snapshot of `priced_offers.response`: version 2, read and not yet written (OBE-119)

No migration and no column: the pricing snapshot is the `velexis` member of the jsonb `priced_offers.response`, beside the supplier's answer ([OADR-0005](adr/0005-markup-and-fee-engine.md) point 8, dated note of 2026-11-29; [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.1 and §4.2, plan key E2-12).

| Version | An offer entry (`offers[]`) | The fare-rules load (`loads.fareRules.fareRules`) | Written by |
|---|---|---|---|
| 1 | `offerId`, `amadeusOfferId`, `net`, `markup`, `selling`, `markupRuleId`, `markupRuleName`, `markupLines` | keyed by the Amadeus offer id | this release, every priced offer (an Amadeus one) |
| 2 | the same members, `supplierOfferRef` in place of `amadeusOfferId` | keyed by the supplier offer reference | no release yet: OBE-162 is its first writer, in a later release |

The other members (`searchId`, `customerId`, `channel`, `include`, `fareRules`, `forceClass`, `minorUnits`, `resultsTotal`, `feeLines`, `optionIds`, `loads`, and `extras` of a child priced offer) are the same in both. `priced-offers.mapper.ts` `snapshotOf` reads both versions into one shape keyed by the supplier offer reference: a version 1 snapshot is an Amadeus priced offer's, and its `amadeusOfferId` is the reference (the Amadeus offer id, as `flight_offers.amadeus_offer_id` holds it). A version 2 entry without a text `offerId` and `supplierOfferRef`, and any other version, is refused as an internal error (`500 INTERNAL_ERROR`). The cancellation quote reads only `feeLines` and `extras.feeLines`, which both versions store alike (`cancellation-mode.ts` `keptFeesOf`), without looking at the version, as before. A stored response is never rewritten: the loads of flights.getAncillaries and flights.getFareRules are written into the row's snapshot as it is (`PricedOffersRepository.storeLoad`), so the row keeps its version. The writer, `storedSnapshotOf`, writes version 1 (conventions §9: a row never gets its new reader and its new writer in one release, so a rollback to the release before this one still reads every priced offer). Tests: `ota/backend/src/shopping/priced-offers.mapper.test.ts` and [`../backend/test/integration/supply/pricing-snapshot.int.test.ts`](../backend/test/integration/supply/pricing-snapshot.int.test.ts). The member name `supplierOfferRef` of a version 2 entry, the refusal of a version 2 entry without a text `offerId` and `supplierOfferRef`, and the refusal of an unknown version with the message of a missing snapshot are Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").

### 3.14 The delta of `0010`: the supplier fence of the bookings

`ota/backend/migrations/tenant/0010_add_booking_supplier_fence.sql` (OBE-145; [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.9, plan key BM3-04: "Each background job query names the supplier it serves. The Amadeus retry and reconciliation jobs select Amadeus rows only; a database CHECK and fence tests hold this"; [ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 4 and 5, [OADR-0019](adr/0019-supplier-ingestion-engine-and-adapters.md) item 2). Phase `expand`. No table and no column. The number `0010` (the block's note of 2026-11-29) is Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it; `0006` stays reserved for OBE-105, and the next free tenant number is `0011`. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave"). 2026-11-30: OBE-168 took `0011` (§3.15), so the next free tenant number is `0012`.

| Change | Why |
|---|---|
| `bookings_supplier_fence_ck`: `CHECK (supplier = 'amadeus' OR (amadeus_order_id IS NULL AND ticketing_next_attempt_at IS NULL AND reconcile_until IS NULL))`, with a `COMMENT ON CONSTRAINT` | A booking of any supplier but Amadeus holds no Amadeus order id, no ticketing retry time and no reconciliation window, so none of these columns can bring it to an Amadeus job: the ticketing job retries a booking by its `ticketing_next_attempt_at`, and the reconciliation looks for an order until `reconcile_until`. The predicate is the block's step 3: Proposed (lead); accepted with the owner's go for wave 75 on 2026-11-29 (ADR-0030 item 26). It names no list of suppliers: it holds for every supplier but Amadeus, so a new supplier needs no migration. It names `amadeus` once, as the plan asks for a database CHECK; it neither settles nor depends on the owner's word on OBE-127's test of a supplier's name in the record step. |

**How it is added.** `ADD CONSTRAINT … NOT VALID`, then `VALIDATE CONSTRAINT`, in the schema's one transaction ([conventions §9](../../docs/mvp/conventions.md#9-database-migrations)): the validation reads the existing rows and rewrites none. Outside the tests every booking is an Amadeus booking (no other supplier has an adapter in this release or the one before), so the validation passes, and the previous release, which serves during the deploy fan-out, writes no row that the CHECK refuses. A schema that holds another supplier's booking with one of the three columns stops at `0009`: the validation fails with SQLSTATE `23514` and the constraint's name, and the schema's transaction rolls back.

**The fence in the job queries.** Beside the CHECK, three job queries carry an Amadeus predicate of their own in their SQL, next to the supplier lists of OBE-126, so no list that a caller passes widens them: the retry branch of the ticketing scan (`TicketingRepository.dueBookingIds`: `pending` or `failed` with the retry time reached) and the reconcile scan's adoption of stale claims and its bookings to decide (`ReconcileRepository.adoptStaleClaims` and `dueBookingIds`). The abandoned-claim branch of the ticketing scan (`in_progress`, older than the claim's TTL) keeps OBE-126's list alone, as the block's step 1 names the retry branch. On a schema at `0009`, during the deploy fan-out, the predicates hold the fence alone. A writer that would give another supplier's booking one of the three columns now fails on the CHECK: for example the issuance after a late capture (`PaymentsRepository.requestIssuanceAfterPayment`) with a list that names another supplier. The checkout's unknown create-order outcome (`reconcile_until`) and its failed issuance (`ticketing_next_attempt_at`) write those columns without looking at the supplier; today they only ever write them on Amadeus bookings, as no other supplier has an adapter, and a supplier paid from a balance is to keep its order state in rows of its own (`booking_supplier_orders`, OBE-168, not built yet). 2026-11-30: OBE-168 built that table, tenant migration `0011` (§3.15).

The Kysely types do not change (`pnpm db:codegen` leaves no diff: a CHECK has no type). Tests: [`../backend/test/integration/migrations/tenant-0010.int.test.ts`](../backend/test/integration/migrations/tenant-0010.int.test.ts) (an empty and a populated schema, the refusal of each column, an Amadeus booking kept, a schema stopped at `0009`) and [`../backend/test/integration/supply/job-fence.int.test.ts`](../backend/test/integration/supply/job-fence.int.test.ts) (a booking of the fake source in every state these queries select is never selected, adopted, retried or reconciled, on a schema of this release and on one at `0009`). Since this file, `job-sources.int.test.ts` (OBE-126) provisions its schemas at `0009`, as its rows hold states that `0010` refuses, and expects no booking of the fake source from the three fenced queries. Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it: the file's name `0010_add_booking_supplier_fence.sql`, the reading that the abandoned-claim branch keeps OBE-126's list alone, the predicates written as the bound value `AMADEUS_SUPPLIER`, and that change of `job-sources.int.test.ts`. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").

### 3.15 The table of `0011`: `booking_supplier_orders`

`ota/backend/migrations/tenant/0011_add_booking_supplier_orders.sql` (OBE-168; [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.10, plan key BM7-01: the three terms and the eight money rules, and §4.11, BM7-16, a later order of the kind `extras`; [ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 4 and 5; [OADR-0020](adr/0020-suppliers-paid-from-a-balance.md) items 5 to 9). Phase `expand`: a new table, no row rewritten, and the previous release neither reads nor writes it. The number `0011` is the block's note of 2026-11-30: Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77"). `0006` stays reserved for OBE-105, and the next free tenant number is `0012`. 2026-12-02 (wave-78 records): OBE-149 took `0012` (§3.17), so the next free tenant number is `0013`.

A source paid from a supplier balance (PKFare, paid from Velexis's wallet) orders after the card hold and tickets after the capture, so the money rules need a state per supplier order that the booking row does not hold. One row per supplier order of such a booking; an Amadeus booking has none, and its order state stays on `bookings`, which `0010` keeps to Amadeus. No name, contact, document number or payload.

| Column | What |
|---|---|
| `id` (`bso_` + ULID), `booking_id` (`ON DELETE CASCADE`), `supplier` (NOT NULL, no CHECK of the suppliers), `supply_id` (nullable, `sup_` prefix CHECK) | The order's booking and the supply source it is placed with. |
| `kind` (`flight`, a CHECK) | What the order buys; only `flight` in this release. |
| `supplier_order_ref` | The supplier's order number, opaque and kept whole; NULL until known (a lost order answer leaves it NULL). |
| `order_write_ahead_at`, `ticketing_write_ahead_at` | The write-aheads of money rules 2 and 5: each a time, committed once before its request leaves. |
| `hold_ends_at` | The end of the hold (the life of the unpaid order), when the supplier gives one. |
| `order_priced_at`, `order_priced_amount` | The time and amount of the last order pricing (rules 3 to 5), set together. |
| `capture_deadline_at` | The capture deadline of rule 4. |
| `currency`, `expected_debit_amount`, `reported_debit_amount` | The expected debit (the order amount plus the supplier's fee) and the debit the supplier reported, with the one currency of the row's amounts (rules 3 and 5). |
| `supplier_status` (`in_progress`, `issued`, `rejected`, `cancelled`), `supplier_status_read_at` | The supplier's last order status as a neutral state, and when it was read (rule 6). |
| `open_case_kind` (`paid_unticketed`, `order_unknown`), `open_case_opened_at`, `open_case_last_alert_at` | The open-case mark: captured money without a ticket (rule 7), or an order whose answer was lost; when it opened and when staff were last alerted. |
| `created_at`, `updated_at` | Row times. |

**The keys and CHECKs.** The unique key `booking_supplier_orders_booking_kind_uq` on the booking and the kind allows one `flight` order per booking, so rule 2 ("never a second order request") also holds in the database, and the later order of the kind `extras` (OBE-213, M8) needs no new key and no new column, only a wider CHECK of the kind. The kind and the unique key are the block's note of 2026-11-25: Proposed (lead); accepted with the owner's go for wave 76 on 2026-11-30 (ADR-0030 item 26). `booking_supplier_orders_ticketing_write_ahead_ck` lets a ticketing write-ahead exist only with an order number (the block's step 3). The other CHECKs keep the row whole: the open-case kind only with its opening time and an alert only on an open case (`booking_supplier_orders_open_case_ck`), the order pricing's time with its amount, a currency with any amount, amounts not negative.

**The repository.** `SupplierOrdersRepository` (`ota/backend/src/bookings/supplier-orders.repository.ts`) uses `tenantTx` only and is provided in both `BookingsModule` and `BookingsWorkerModule`, where its callers run. `insertOrder` adds an order; `order` and `orderOfBooking` read one (2026-12-01, wave-77 records: this `orderOfBooking` is the repository's read of a booking's order row; the reconciliation's function of the same name, which accepts an Amadeus order only with this booking's remark, moved with OBE-135 from `reconcile.service.ts` into `ota/backend/src/supply/adapters/amadeus/find-order-call.ts`). Each write-ahead, `setOrderWriteAhead` and `setTicketingWriteAhead`, is one atomic UPDATE that sets the time only where it is still NULL and says whether this caller set it, so of two concurrent callers exactly one sets it (OADR-0020 item 5, the set-once write-ahead per order step: Proposed (lead); accepted with the owner's go for wave 76 on 2026-11-30 (ADR-0030 item 26)). `markOpenCase` is the one function that sets the open-case mark (OADR-0020 item 9, in part: Proposed (lead); accepted with the owner's go for wave 76 on 2026-11-30 (ADR-0030 item 26)): it locks the row, sets the kind and the opening time once, records the last alert on every call and says whether this call opened the case. OBE-171, OBE-172, OBE-173 and OBE-175 call it and never write those columns themselves; OBE-198 later inserts its case row in the same transaction, inside it. Items 6 to 8 of OADR-0020 stay Proposed: this table only stores their values, and their writers come with OBE-169 to OBE-175. 2026-12-02 (wave-78 records): since OBE-143 a row of this table is also half of a fact that no column holds: a booking's confirmation is held back while it has a row here and none of its `booking_events` is a `booking.created` event visible to the customer (`BookingsRepository.booking` derives it as `BookingRow.confirmationHeld`; the record step's option for a source whose ticketing is issuance later with the payment `supplier_balance`, and `releaseConfirmation`, in [`flows/ticketing-and-documents.md`](flows/ticketing-and-documents.md)). The part of OADR-0020 item 11 that OBE-143 builds was accepted with the owner's go for wave 78 on 2026-12-01; this reading of the fact and the member's name are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the owner's go for wave 79.

Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it: the file name, the column names and types, the `bso_` ids, the values of `supplier_status` (the neutral order states that OBE-173 names) and of `open_case_kind`, the one currency of the row's amounts, `ON DELETE CASCADE` from the booking, the nullable `supply_id` with its prefix CHECK, the CHECKs beyond the kind, the unique key and the ticketing write-ahead, and the repository's method names, `markOpenCase` included. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77"). The comment of the applied migration `0011_add_booking_supplier_orders.sql` words the same names as proposals of wave 76; an applied migration is never edited, so this section records their acceptance. 2026-12-01 (wave-77 records): since OBE-175 the watch `supply.paid_unticketed_watch` (`PaidUnticketedWatchProcessor`) writes the open-case mark of kind `paid_unticketed` only through `markOpenCase`, still the one writer of those columns, and finds its cases through three new reads of the repository (`paidUnticketedSuppliers`, `paidUnticketedOrders` and `oldestOpenCase`), which write nothing.

The Kysely types gain the table (`pnpm db:codegen`, with the `COMMENT ON` lines). Tests: [`../backend/test/integration/migrations/tenant-0011.int.test.ts`](../backend/test/integration/migrations/tenant-0011.int.test.ts) (an empty schema, a populated schema at `0010` upgraded by the deploy fan-out with no booking rewritten and the catalogue of a fresh schema, each CHECK) and [`../backend/test/integration/supply/supplier-orders.int.test.ts`](../backend/test/integration/supply/supplier-orders.int.test.ts) (the repository's steps on an order of the fake source, two callers of each write-ahead and of the open-case mark, isolation between two tenants, a booking of the fake source that writes none of the three columns of `bookings_supplier_fence_ck`, and a scan of `src/` that finds no writer of the open-case mark but `markOpenCase`).

### 3.16 The supply ids: their writers and the backfill (OBE-147)

No migration ([multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.4 and §5, plan key ED4-01; [ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 3, 11 and 14). Since OBE-147 every writer of `flight_offers`, `priced_offers`, `bookings` and `flight_search_sources` sets `supply_id`, and the command `supply:backfill-ids` fills the rows written before ([`../backend/README.md`](../backend/README.md) §5). The columns stay nullable until OBE-215 (M8), the contract step, which a person starts once the command's report lists no unmapped row in any environment.

**The writers.** A writer takes the supply id from the stored row it reads, or from the registry's sources; the supply source resolver stays unexported, and no writer injects the registry.

| Writer | Its supply id |
|---|---|
| The search (`SearchesService`: `flight_offers`, `flight_search_sources` of each called or skipped source) | The registry's source that answered or was skipped, its current id (OBE-146; unchanged) |
| flights.price and a re-price of checkout.complete (`PricedOffersService.store`: `priced_offers`) | The stored offers it prices (`OfferRow.supplyId`, `sourceOfRows`): their supplier and the supply id they share |
| checkout.setAncillaries (`storeServicesPricing`: the child `priced_offers` row) | The base priced offer's stored offers, as above |
| The upsell (`UpsellService`: the upsold `flight_offers`) | The base offer's row |
| The orchestrator's claim (`bookings`) | The priced offer's row (`BookingsRepository.pricedOfferSource`) |
| The PNR import (`bookings`) | No sale: the current id of the tenant's Amadeus supply row (`PlatformCache.supplyOf`), when the order is that row's source's: on a Velexis connection, or on an own connection when the order's office is one of the connection's. The order of a Velexis office that an own connection still serves is the other source's: no supply id, and the backfill maps it by its office |

The id is the one that was current when the search stored the offer: after a rotation an older id, which still names its source (`supplySourceOfId`). A row written from rows stored without one (an offer before OBE-146, a priced offer before OBE-147) gets none, and the backfill fills it; rows that name two supply ids give none. `order-recorder.ts` writes no supply id: the booking row is written at the claim.

**The backfill** (`src/supply/backfill/`). Per tenant schema, in batches (500 rows by default), each row without a `supply_id` gets the supply id of the tenant's source of its supplier and environment (`supply-id-sources.ts`). The candidates are the source of the tenant's supply row; the OTA's other own sources of that supplier and environment; and, once the tenant has an own source of them (an OTA starts on Velexis supply), the Velexis source too: for Amadeus the environment's Velexis account's source, for another supplier each Velexis source of it. A tenant without an own source has the Velexis source only. With one candidate, its current id. With several (a tenant that has had two sources), a booking's office decides: its owner office, else its queuing office, among the offices of each candidate (the connection's `office_ids`; the Velexis account's offices `assigned` or `releasing` for the tenant; none known for another own source or another supplier's Velexis source, which so never takes a row by its office). A priced offer takes the supply id of the bookings ordered from it or from a child priced offer of it, and an offer that of the priced offers that priced it, when those name exactly one; else the rule of the candidates. Bookings go first, then priced offers, then offers. Then `amadeus_order_id` is copied into `supplier_order_ref` of the bookings that hold the one and not the other: the selection is `amadeus_order_id IS NOT NULL` and names no supplier, as `bookings_supplier_fence_ck` (§3.14) keeps that column to Amadeus bookings (step 2 of the block, Proposed (lead); accepted with the owner's go for wave 77 on 2026-11-30, ADR-0030 item 26). `flight_search_sources.supply_id` stays nullable and its old rows are left as they are (the lead's ruling S16). A row with no source (`no_source`), whose source has no current id (`no_supply_id`), or with more than one candidate that nothing decides (`several_sources`) keeps NULL and is listed in the report with the tenant, the table, the row id and the reason; nothing is guessed. Every update names `supply_id IS NULL` (or `supplier_order_ref IS NULL`), no other column changes, and a second run writes nothing. Tenant data only through `tenantTx`; the platform is read, never written.

The candidates, the office rule, the order of the passes, the reasons and the command's name are Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it. 2026-12-01: accepted with the owner's go for wave 78. Tests: [`../backend/test/integration/supply/supply-id-backfill.int.test.ts`](../backend/test/integration/supply/supply-id-backfill.int.test.ts) and the writers' unit tests.


### 3.17 The delta of `0012`: the supply id of a supplier call (OBE-149)

`ota/backend/migrations/tenant/0012_add_supplier_request_supply_id.sql` (OBE-149 step 5; [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.7, plan key OS-04, its second part; [ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 14 and 18; the lead's ruling S14, the parts this task builds, accepted with the owner's go for wave 78 on 2026-12-01). For a Velexis source the OTA never sees the supplier's call log, so a call row names the source it was made through, by value, as a stored offer, a priced offer and a booking do since `0007` and `0009`.

| Change | Why |
|---|---|
| `supplier_requests.supply_id` (`text`, nullable, no default, `CHECK (supply_id LIKE 'sup\_%')`, with a `COMMENT ON COLUMN`) | The common call log (`SupplierRequestsRepository.insert`, OBE-111) writes the supply id of each call's source, through `tenantTx`: for an Amadeus call the current supply id of the tenant's supply row when that row is the call's connection (the connection resolver's `supplyId`); `NULL` when the call names none, such as an own row's old order that the releasing-office rule serves through the Velexis account. `console.supplierRequests.list` (`SupplierLogRepository.page`) keeps a row whose supply id is a current supply id of one of the OTA's own sources, or that has none |

**How it is added.** A nullable column without a default rewrites no row, and nothing is filled ([conventions §9](../../docs/mvp/conventions.md#9-database-migrations)). The previous release, which serves during the deploy fan-out, inserts without the column, and its rows have no supply id, as every row stored before `0012`: those rows keep their supplier details and are listed as before, and no read-time filter is built for them (the lead's ruling S14; OBE-154's note of 2026-11-25). Before the launch only test tenants hold such rows. A booking's recent calls (`ConsoleBookingsRepository.supplierRequests`) are not narrowed here: OBE-159 adds its `provider = 'amadeus'` filter there and on the log, and whichever of the two merges later keeps both filters of `SupplierLogRepository.page`.

The file name and the prefix CHECK, the filter on the own sources' current supply ids (an id a platform admin retired from an own source is not among them, so the calls stored under it drop out of the log), and `NULL` for a call served through the Velexis account for an own row are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it. 2026-12-02: accepted with the owner's go for wave 79. The comment of the applied migration `0012_add_supplier_request_supply_id.sql` words the file name and the prefix CHECK as proposals of wave 78; an applied migration is never edited, so this section records their acceptance. `pnpm db:codegen` adds the column to `packages/db/src/generated/tenant.ts`. Tests: [`../backend/test/integration/migrations/tenant-0012.int.test.ts`](../backend/test/integration/migrations/tenant-0012.int.test.ts) (an empty and a populated schema, the previous release's writer beside the new one), [`../backend/test/integration/console/customers-supplier-log.int.test.ts`](../backend/test/integration/console/customers-supplier-log.int.test.ts) and [`../backend/test/integration/console/amadeus-tools-own-account.int.test.ts`](../backend/test/integration/console/amadeus-tools-own-account.int.test.ts).

### 3.18 The delta of `0013`: PKFare calls in the call log (OBE-159)

`ota/backend/migrations/tenant/0013_allow_pkfare_supplier_requests.sql` (OBE-159 step 5; [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.6 and §4.15, plan key BM6-01; [ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 5 and 10; the block's note of 2026-11-25, the expand migration the lead accepted). The PKFare client writes each call through the common call log (`SupplierRequestsRepository.insert`, OBE-111), whose table allowed Amadeus rows only.

| Change | Why |
|---|---|
| The provider CHECK: `supplier_requests_provider_ck`, `CHECK (provider IN ('amadeus','pkfare'))`, added `NOT VALID` and then validated; the baseline's inline `supplier_requests_provider_check` dropped | A PKFare row is stored. The CHECK on the provider stays, as OBE-111 keeps it (the block's note of 2026-11-25; the lead's rule of no CHECK on a supplier list, S1, covers the new `supplier` columns, not this one) |
| `amadeus_api` and `amadeus_operation_id` nullable; `supplier_requests_amadeus_columns_ck`, `CHECK (provider <> 'amadeus' OR (amadeus_api IS NOT NULL AND amadeus_operation_id IS NOT NULL))`, added `NOT VALID` and then validated | A PKFare call has no Amadeus API or operation id; an Amadeus row keeps both, as before |
| `supplier_operation` (`text`, nullable, no default) | PKFare's operation of a PKFare call (`Shopping`, `PreciseBooking`, …, the names of PKFare's pages); `NULL` on an Amadeus row, which names its operation in `amadeus_operation_id` |

Each change has its `COMMENT ON` (the three columns, the provider column and both constraints). PKFare's codes are text, so `error_codes` (Amadeus's numbers) stays empty on a PKFare row, and the allow-list copy of the answer keeps PKFare's `errorCode`.

**How it is added.** Dropping `NOT NULL` and adding a nullable column without a default rewrite no row; each new CHECK is added `NOT VALID` and then validated, in the schema's one transaction ([conventions §9](../../docs/mvp/conventions.md#9-database-migrations)): the validation reads the existing rows and rewrites none. Amadeus rows are written as before, with both Amadeus columns and no `supplier_operation`, so the previous release, which serves during the deploy fan-out, keeps writing beside the new one (N-1 and N).

**The readers of the Amadeus columns** (OBE-159 step 7: the four the block names, and the support reads' booking log of OBE-197, which reads the same columns). Each one sees Amadeus rows only, so no PKFare row reaches an answer that the contract describes with an Amadeus API:

| Reader | How it keeps to Amadeus rows |
|---|---|
| `SearchesRepository.latestSupplierRequest` (the search diagnostics) | Filters by `amadeus_api = 'FlightOffersSearch'` already; since `0013` its answer is narrowed to a non-null operation id in the types |
| `ConsoleBookingsRepository.lastOrderRead` (a booking's last order read) | Filters by `amadeus_api = 'FlightOrderManagement'` already |
| `SupplierLogRepository.page` (`console.supplierRequests.list`) | `provider = 'amadeus'`, beside OBE-149's filter on the OTA's own sources (§3.17); both are kept |
| `ConsoleBookingsRepository.supplierRequests` (a booking's recent calls on `console.bookings.get`) | `provider = 'amadeus'` |
| `SupplierLogRepository.bookingPage` (the support reads' log of one booking, `listSupportSupplierRequests`, OBE-197) | Keeps the rows that name both Amadeus columns (`amadeus_api IS NOT NULL AND amadeus_operation_id IS NOT NULL`, which every Amadeus row does under `supplier_requests_amadeus_columns_ck`); it reads no column of `0013` |

A PKFare row reaches the support reads once a later block gives it an answer of its own. These filters and the CHECK for Amadeus rows test the call log's provider column, as the block prescribes; they are not a flow branch on a supplier's name (plan §4.2; the block's note of 2026-12-02).

OBE-149's note of 2026-12-02 asked this task to keep the calls stored under an own source's old supply id (rotated by `adminRotateSupplyId`) in the OTA's log, resolving old ids through `PlatformCache.supplySourceOfId`, or to name the block that does. This task does not: the controller that builds the own sources' ids (`supplier-log.controller.ts`) is outside its files, and `supplier_requests.supply_id` has no index. No block covers it yet; the wave's report names it for the lead. *2026-12-03 (wave-80 records):* still open, and no block carries it; OBE-149's note of 2026-12-03 records it, and the wave's report names it as an open point for the owner.

The file name, the column name `supplier_operation`, the constraint names, the `provider = 'amadeus'` wording of the two console filters and the two Amadeus columns' test that keeps `bookingPage` to Amadeus rows are Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it. 2026-12-03: accepted with the owner's go for wave 81, and with it the same proposal in the comment of `0013`, which stays as it is, since an applied migration is never edited. `pnpm db:codegen` makes the two Amadeus columns nullable and adds `supplier_operation` in `packages/db/src/generated/tenant.ts`. Tests: [`../backend/test/integration/migrations/tenant-0013.int.test.ts`](../backend/test/integration/migrations/tenant-0013.int.test.ts) (an empty and a populated schema, the previous release's writer beside the new one), [`../backend/test/integration/supply/pkfare-client.int.test.ts`](../backend/test/integration/supply/pkfare-client.int.test.ts) (the stored rows, none in the console's log) and `src/supply/supplier-requests.repository.test.ts`.

### 3.19 The delta of `0014`: the content type of a stored offer (OBE-153)

`ota/backend/migrations/tenant/0014_allow_offer_content_types.sql` (OBE-153 step 2; [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.8, A10 and A28, plan key OS-08; [ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 17 and its Annex A part 2, accepted with the owner's go for wave 71). `flight_offers.source` held Amadeus's five values (`GDS`, `LTC`, `PYTON`, `EAC`, `NDC`). Since OBE-153 it holds the offer's content type, whatever the supplier: the contract's `FlightOfferSource`, which adds `LCC` for low-cost content and `OTHER` for any other content.

| Change | Why |
|---|---|
| The CHECK of `flight_offers.source`: `flight_offers_source_ck`, `CHECK (source IN ('GDS','LTC','PYTON','EAC','NDC','LCC','OTHER'))`, added `NOT VALID` and then validated; the baseline's inline `flight_offers_source_check` dropped. The column keeps its type, `NOT NULL` and `DEFAULT 'GDS'`, and gains a `COMMENT ON` | A Velexis source's offer is stored as `GDS`, `NDC`, `LCC` or `OTHER`, never as Amadeus's own `EAC`, `LTC` or `PYTON`; an OTA's own source's offer keeps its supplier's value |

**How it is added.** The new CHECK is added `NOT VALID`, the old one dropped and the new one validated, in the schema's one transaction ([conventions §9](../../docs/mvp/conventions.md#9-database-migrations)): the validation reads the existing rows and rewrites none, and every stored value is one of the five that the new CHECK keeps. The previous release, which serves during the deploy fan-out, writes only those five values, so it keeps writing beside the new one (N-1 and N).

**Who writes the value.** The search and the upsell give each offer its content type before they price and store it (`src/supply/registry/content-type.ts`): they read the owner of each source that answered with OBE-148's helper (`supplySourceLabelOf`), outside the tenant transaction, and a Velexis source's offer gets the mapping of Annex A rule 2.4 (the supplier's low-cost mark `LCC`, then `GDS`, `NDC`, and `OTHER` for anything else), while an OTA's own source's offer keeps its supplier's value. `toFlightOffer` answers the column, and a pricing matches the rules with the value of the offer's row, so the column, `FlightOffer.source` and the rule matcher see one value. Rows stored before `0014` keep their value: before the launch only test tenants hold rows of a Velexis source.

The file name and the constraint name are Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it. 2026-12-03: accepted with the owner's go for wave 81, and with it the same proposal in the comment of `0014`, which stays as it is, since an applied migration is never edited. `pnpm db:codegen` adds the column's comment to `packages/db/src/generated/tenant.ts`; the column's type does not change. Tests: [`../backend/test/integration/migrations/tenant-0014.int.test.ts`](../backend/test/integration/migrations/tenant-0014.int.test.ts) (an empty and a populated schema, the previous release's writer beside the new one, every value of the CHECK stored and any other refused).

## 4. Encrypted columns

Envelope encryption of [ADR-0010](../../docs/mvp/adr/0010-secrets-envelope-encryption.md), associated data `"tenant_<key>.<table>.<column>:<row id>"`, so a ciphertext copied to another row or tenant does not decrypt.

| Column | Holds | Written by | Decrypted by |
|---|---|---|---|
| `checkout_travelers.documents_ciphertext`, `discount_eligibility_ciphertext` | Identity documents, discount cards | `checkout` | `bookings` (create order) |
| `booking_travelers.documents_ciphertext`, `discount_eligibility_ciphertext` | Same, after booking | `bookings` | `bookings` (patch), `console` (retrieve) |
| `idempotency_keys.response_ciphertext` | Replays carrying tokens or full documents | `common` | `common` |
| `notifications.secret_payload_ciphertext` | Links with tokens, guest booking tokens | `identity`, `bookings` | `notifications` (then purged) |

No card data is encrypted anywhere, because none is stored.

The OTA backend also decrypts the platform ciphertexts it reads (never writes), in memory, for one call, and caches them only as ciphertext: the Amadeus client secrets (`platform.amadeus_accounts`, `platform.supplier_connections.client_secret_ciphertext`; `amadeus`, OBE-017) and, since OBE-077, the OTA's own Stripe secret key of an `api_keys` connection (`platform.payment_provider_connections.secret_ciphertext`, associated data `platform.payment_provider_connections.secret_ciphertext:<ppc_id>`; `payments`, `src/payments/stripe/stripe-client.factory.ts`), and, since OBE-159, Velexis's PKFare partner key (`platform.supplier_accounts.partner_key_ciphertext`, associated data `platform.supplier_accounts.partner_key_ciphertext:<sac_id>`; `src/supply/adapters/pkfare/pkfare.client.ts`), wiped once the call's legacy `sign` is built; neither the key nor the sign is stored or logged.

## 5. Status values and MVP restrictions

The status machines are those of [db README §2.1](../../docs/velexis-sdk/db/README.md). The MVP restricts some values in the application (the CHECK lists stay as they are):

| Column | MVP values | Refused in the MVP |
|---|---|---|
| `storefront_settings.payment_timing` | `authorize_before_booking` | `capture_before_booking`, `pay_later` ([OADR-0008](adr/0008-ticketing-policy.md)) |
| `storefront_settings.ticketing_policy` | `issue_after_payment` (default), `issue_at_booking`, `manual_review` | — |
| `payments.provider` | `stripe`, `airline` | `manual` (no operation records manual payments in the MVP), `adyen`, `checkout_com`, `paypal` |
| `payments.method` | `card`, `airline_card` | Wallets as separate methods, `paypal`, offline methods in the storefront |
| `bookings.channel` | `storefront`, `import` | `console` (console bookings deferred) |
| `notification_templates.channel` | `email` | `sms` |
| `booking_documents.kind` | `itinerary`, `e_ticket_receipt` | `invoice`, `credit_note`, `emd_receipt` ([OADR-0013](adr/0013-notifications-and-booking-documents.md)) |

## 6. Retention

| Data | Kept | Purged by |
|---|---|---|
| Searches (with their `flight_search_sources` rows, §3.10), offers, upsells, priced offers | Until `expires_at`, unless a checkout references them | `offers.purge` every 15 min |
| `supplier_requests` | 90 days | `retention.daily` |
| `queue_snapshots` | 30 days | `retention.daily` |
| `idempotency_keys` | 24 hours | `retention.daily` |
| Expired customer sessions, reset tokens, booking access tokens | Until expiry + 7 days | `retention.daily` |
| Bookings, payments, refunds, events, documents, staff actions | Kept (financial and audit records) | Tenant deletion (post-MVP) |
| Deleted customers | Soft-deleted at once (account.delete); erased by the first hourly run at or after 30 days less one hour and five minutes from the deletion, so before the `erasureDueBy` the deletion answered even when the run starts a few minutes late (db README §7): the customer row, its identities, sessions, reset tokens, consents, preferences, data exports and saved travellers deleted; its checkouts, bookings and payments detached (`customer_id` NULL), each booking with a `customer.erased` event; the travellers, contacts and special requests (`checkout_remarks`) of its checkouts that never became bookings deleted and those checkouts' `ip_address` and `metadata` cleared; its account e-mails left without address, variables or subject; bookings, payments and refunds keep their amounts, references, travellers and contacts | `customers.erase` hourly (OBE-087, FIX-W43-OTA, FIX-W44-OTA) |

**2026-11-05 (lead decisions (5f), (5g) and (5h), FIX-W43-OTA).** The erasure of a deleted customer (`account/erasure.service.ts`):

- **When.** `customers.erase` runs every hour (minute 50, UTC) for `active` and `suspended` tenants, and a customer is due once its `deleted_at` is at least 30 days less one hour before the job's instant. The first run that finds it due therefore comes within the hour before the `erasureDueBy` that account.delete answered (deletion + 30 days; the `account.deleted` e-mail gives the same date, [OADR-0013](adr/0013-notifications-and-booking-documents.md) point 4), where the daily run of OBE-087 could land up to a day after it. A customer deleted 29 days ago is untouched. The per-tenant job, its batches of 100, oldest deletion first, and one transaction per customer stay as OBE-087 built them.
- **Account e-mails.** Its `notifications` rows of the customer templates (`auth.verify_email`, `auth.password_reset`, `account.email_changed`, `account.deleted`: every key of the `customer` audience) keep the template, the status, the times and the provider's id as the record that an e-mail was sent, and lose everything of the person: `recipient` becomes the neutral placeholder `erased@erased.invalid` (the column is NOT NULL), `payload` `{}`, `subject` NULL (a tenant's template may name the customer), any secret still held is purged, and a row still `pending` becomes `cancelled`, so nothing is ever sent to the placeholder. Booking e-mails stay with their bookings (their recipient is the booking's contact address, kept with the booking).
- **Checkouts that never became bookings.** Of the customer's checkouts that no `bookings` row names (abandoned or expired), the `checkout_travelers` (names, contact details, encrypted documents and discount cards; their ancillary selections go with them by ON DELETE CASCADE) and the `checkout_contacts` are deleted; the checkout rows stay, detached, with their amounts. A checkout that became a booking keeps its travellers and contacts, as the booking keeps its own: the financial record db README §7 keeps.
- **Never re-attached.** Each booking the erasure detaches gets a `booking_events` row `customer.erased` (`actor_type` system, no actor, `data` `{}`, not visible to customers): a marker without personal data within the reference schema (no new column). auth.verifyEmail's claim of guest bookings (`identity/customers.repository.ts` `claimGuestBookings`) skips every booking that carries it, so a new account that verifies the erased customer's former address gets none of its bookings, while ordinary guest bookings of that address are still claimed.

**2026-11-05 (lead decisions (7a) and (7b) of 2026-11-05, second set, FIX-W44-OTA).** Two changes to the erasure above:

- **The request data of checkouts that never became bookings** (7a). Besides their travellers and contacts, the erasure deletes the `checkout_remarks` of those checkouts (the special requests of checkout.setRemarks, free text the customer or staff typed, which may name a traveller or a need) and clears the checkout rows' own request data: `ip_address` (nullable `inet`) becomes `NULL` and `metadata` (`jsonb NOT NULL DEFAULT '{}'`) becomes `{}`, on the rows that hold either; status, amounts, `version` and times stay. The columns are the reference schema's (no change to it). A checkout that became a booking keeps its special requests (they became the booking's `booking_remarks`), IP address and metadata, as it keeps its travellers and contacts. The job's counts and its `customer.erased` log line gain `checkoutRemarks` and `checkoutsCleared`. Idempotent like the rest: an erased customer has no row, so a later run clears nothing more.
- **A five-minute margin** (7b). The cut-off is 30 days less one hour and five minutes (`ERASURE_CUTOFF_AFTER_MS` = `erasureDueBy`'s 30 days less one run interval and `ERASURE_MARGIN_MS`, `account/erasure.service.ts`), where (5f) set 30 days less one hour. The first hourly run that finds a customer due therefore starts more than five minutes before its `erasureDueBy`, so a run that starts late (a busy `ota-maintenance` queue, a worker restart) or works through a full batch and its continuations slowly still erases before the promised date. A customer deleted 29 days ago is untouched, as before.

A `supplier_requests` row that `retention.daily` deletes is unlinked from the booking events (and queue snapshots) that named it: their `supplier_request_id` becomes `NULL` (the baseline's `ON DELETE SET NULL`), and the events stay (accepted as built, lead decision (3) of 2026-10-27).
