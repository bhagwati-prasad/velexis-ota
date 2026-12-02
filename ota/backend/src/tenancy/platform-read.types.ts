// What the OTA backend reads from the platform tables (platform architecture §6.2, ota/docs/data-model.md §2.1): plain,
// JSON-safe objects that the tenancy caches (OADR-0009 point 4) can store as they are. The value lists are the CHECK
// lists of platform.tenants (platform migrations 0001 and 0002); a value outside them is refused, never passed on.
import type { TenantSchema } from "@velexis/db";

/** `platform.tenants.status`. Only `active` tenants are served (OADR-0009 point 2, PADR-0014). */
export const TENANT_STATUSES = [
  "provisioning",
  "active",
  "suspended",
  "deprovisioning",
  "deleted",
  "failed",
] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

/** `platform.tenants.storefront_environment`: the environment of the hosted storefront and its edge requests. */
export const STOREFRONT_ENVIRONMENTS = ["test", "live"] as const;
export type StorefrontEnvironment = (typeof STOREFRONT_ENVIRONMENTS)[number];

/** `platform.tenants.billing_notice`: the billing banner of the OTA admin; `null` when there is none. */
export const BILLING_NOTICES = ["past_due", "trial_ending"] as const;
export type BillingNotice = (typeof BILLING_NOTICES)[number];

/** A row of `platform.tenants`, as far as the OTA backend relies on it. */
export interface PlatformTenant {
  /** `ten_` + ULID. */
  readonly id: string;
  /** The immutable short key: the `<key>.ota.example.com` sub-domain and the schema name's suffix. */
  readonly key: string;
  /** The OTA's display name. */
  readonly name: string;
  readonly status: TenantStatus;
  /** `tenant_<key>`, checked with `assertTenantSchema` before it is returned: the only schema name `tenantTx` gets. */
  readonly schemaName: TenantSchema;
  readonly storefrontEnvironment: StorefrontEnvironment;
  /** ISO 4217 code, such as `EUR`. */
  readonly defaultCurrency: string;
  /** BCP 47 locale, such as `en`. */
  readonly defaultLocale: string;
  readonly billingNotice: BillingNotice | null;
}

/**
 * A platform row holds a value the OTA backend does not know, for example a status that a newer platform migration
 * added. The row is refused, as one with a malformed schema name is (`InvalidTenantSchemaError` of `@velexis/db`).
 */
export class UnexpectedPlatformValueError extends Error {
  override readonly name = "UnexpectedPlatformValueError";

  constructor(
    /** The column, schema-qualified: `platform.tenants.status`. */
    readonly column: string,
    /** The id of the row. */
    readonly rowId: string,
    value: unknown,
    allowed: readonly string[],
  ) {
    super(`${column} of ${rowId} is ${describe(value)}, not one of ${allowed.join(", ")}`);
  }
}

const MAX_SHOWN = 64;

/** The refused value for the message: a quoted, shortened string, or its type. These columns hold no personal data. */
function describe(value: unknown): string {
  if (typeof value !== "string") {
    return value === null ? "null" : `a ${typeof value}`;
  }
  return JSON.stringify(value.length > MAX_SHOWN ? `${value.slice(0, MAX_SHOWN)}…` : value);
}

// ---- The supply registry (OBE-146) ---------------------------------------------------------------------------------
//
// What the OTA backend reads of the platform's supply registry (PBE-078, PBE-079; ADR-0030 items 2 and 14, PADR-0020
// items 7, 9 and 10), column by column as the OTA role's grants of platform migrations 0005 and 0006 allow, and the
// rules that read it (multi-supplier plan §4.4):
//
//   - the selling rule: a source sells only when every level allows it: the supplier is on in that environment
//     (`supplier_environments.sales_enabled`), the tenant's row is on (`supplier_connections.sales_enabled`) and
//     `active`, and the source has no stop (`supply_sources.sales_stop`);
//   - the servicing rule: an existing offer or booking keeps its source whatever the switches and the stop, so a source
//     that is off or stopped still serves ticketing, polling, sync and servicing; the row's status rules as today
//     (`active` serves; `disabled`, the emergency stop, serves nothing, nor does a row that is not `active`).
//
// Both rules are the one function `supplyRefusal`, here beside the rows they read, so that the supply registry's
// SupplySourceResolver (src/supply/registry/supply-source-resolver.ts) and the Amadeus connection resolver on the
// adapter's call path (src/supply/adapters/amadeus/connection-resolver.ts) apply the same function: an adapter imports
// its own folder, src/supply/interface/, the call log, common, config, tenancy and cli, never the registry (X-060's
// rule 2), and the registry imports the adapter's folder, so a rule in either folder would make the other import it.
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change
// it: the place of the rule in this file, the names `supplyRefusal`, `SupplyNeed` (`sell`, `serve`) and
// `SupplyRefusal` with its values, the shapes of the rows below, the current supply id that a sale needs
// (`no_supply_source`), and that a row neither `active` nor `disabled` (`pending_verification`, `invalid_credentials`)
// serves nothing either, as today: OBE-146 step 3 names `disabled` only, and such a row has no verified credentials or
// no office to serve with. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").

/** `platform.supply_sources.sales_stop`: who stopped a source's sales for every OTA (PBE-078); `null` = no stop. */
export const SUPPLY_SALES_STOPS = ["staff", "wallet_watch", "balance_refusal"] as const;
export type SupplySalesStop = (typeof SUPPLY_SALES_STOPS)[number];

/** A supplier's global state in one environment (`platform.supplier_environments`, the global switch). */
export interface PlatformSupplierState {
  readonly supplierId: string;
  readonly environment: "test" | "live";
  /** `sales_enabled`: false leaves every source of the supplier in the environment out of new sales. */
  readonly salesEnabled: boolean;
}

/**
 * One of a tenant's supply rows of one environment (`platform.supplier_connections`, any provider): the per-tenant
 * switch, the row's status and the source it sells through. The credentials stay in the supplier's own read
 * (`amadeusConnection` for Amadeus).
 */
export interface PlatformSupplyRow {
  /** `sc_` + ULID. */
  readonly connectionId: string;
  readonly tenantId: string;
  readonly environment: "test" | "live";
  /** `provider`: the supplier of the row. */
  readonly supplier: string;
  readonly credentialSource: "velexis" | "tenant";
  /** `supply_source_id` (`ssr_…`), or `null` for a row written before its writer set it (PBE-106). */
  readonly supplySourceId: string | null;
  /** `sales_enabled`: the per-tenant switch. */
  readonly salesEnabled: boolean;
  /** `status`: the health of the row's credentials, as `PlatformAmadeusConnection.status`. */
  readonly status: string;
}

/**
 * A supply source with its current supply id and its stop (`platform.supply_sources` and `supply_source_ids`), and
 * the Velexis supplier account that serves it, if one does (`platform.supplier_accounts.supply_source_id`; Amadeus's
 * accounts are `amadeus_accounts`, which name no source here). Never who set a stop, when or why: the OTA role reads
 * none of them.
 */
export interface PlatformSupplySource {
  /** `ssr_` + ULID: never shown to an OTA. */
  readonly id: string;
  readonly supplier: string;
  readonly environment: "test" | "live";
  readonly credentialSource: "velexis" | "tenant";
  /** The OTA whose own account this is (`tenant`); `null` for a Velexis source. */
  readonly tenantId: string | null;
  readonly salesStop: SupplySalesStop | null;
  /** The current supply id (`sup_…`, `retired_at` NULL), or `null` while the source has none. */
  readonly supplyId: string | null;
  /** `sac_` + ULID: the Velexis supplier account of the source, or `null`. */
  readonly supplierAccountId: string | null;
}

/**
 * A Velexis supplier account of a supplier other than Amadeus (`platform.supplier_accounts`, PBE-079), the columns the
 * OTA role may read: what an adapter needs to sign a request, the account's status and the wallet's currency. The
 * ciphertexts stay the platform's envelope ciphertext (base64 text); never the floor, the warning level or a balance.
 */
export interface PlatformSupplierAccount {
  /** `sac_` + ULID. */
  readonly id: string;
  readonly supplier: string;
  readonly environment: "test" | "live";
  /** The supplier API host (`https://…`), or the loopback fake in development. */
  readonly host: string;
  readonly partnerId: string;
  readonly partnerKeyCiphertext: string | null;
  readonly signatureKeyId: string | null;
  readonly signatureSecretCiphertext: string | null;
  readonly encryptionKeyId: string;
  readonly status: string;
  readonly walletCurrency: string | null;
  readonly supplySourceId: string;
}

/** The source a supply id names (`platform.supply_source_ids`), current or old. */
export interface PlatformSupplyIdSource {
  readonly supplyId: string;
  readonly supplySourceId: string;
  /** `retired_at` IS NULL: the source's current id. */
  readonly current: boolean;
}

/** What the rules read of one supplier's row of a tenant in one environment. */
export interface PlatformSupply {
  readonly row: PlatformSupplyRow;
  /** The supplier's global switch in the row's environment; `false` when the platform has no state row for it. */
  readonly supplierSalesEnabled: boolean;
  /**
   * The row's source, when it names one that is of the row's supplier, environment, credential source and owner; else
   * `null`.
   */
  readonly source: PlatformSupplySource | null;
}

/** What a call needs of a source: a new sale (`sell`), or the service of an existing offer or booking (`serve`). */
export type SupplyNeed = "sell" | "serve";

/** Why a source does not sell (or, for `connection_not_active`, does not serve either). */
export type SupplyRefusal =
  "connection_not_active" | "supplier_off" | "connection_off" | "no_supply_source" | "source_stopped";

/**
 * The selling and servicing rules (see above): `null` when `supply` meets `need`, else the first level that refuses
 * it. Both need the row `active`; a sale also needs the supplier on, the row on, a source of the row with its current
 * supply id, and no stop.
 */
export function supplyRefusal(supply: PlatformSupply, need: SupplyNeed): SupplyRefusal | null {
  if (supply.row.status !== "active") {
    return "connection_not_active";
  }
  if (need === "serve") {
    return null;
  }
  if (!supply.supplierSalesEnabled) {
    return "supplier_off";
  }
  if (!supply.row.salesEnabled) {
    return "connection_off";
  }
  if (supply.source === null || supply.source.supplyId === null) {
    return "no_supply_source";
  }
  if (supply.source.salesStop !== null) {
    return "source_stopped";
  }
  return null;
}

// ---- Velexis's supply rules (PBE-088) ------------------------------------------------------------------------------
//
// What the OTA backend reads of Velexis's supply rules (PBE-089's tables of platform migration 0010; multi-supplier
// plan §4.3; ADR-0030 item 20; OADR-0019 item 13 in its Velexis part), as the OTA role's SELECT of
// R__ota_read_access.sql allows (PBE-088): for one tenant and one environment, each rule that is `on`, of that
// environment and for every OTA or naming the tenant, with the sources of its current version (the
// `supply_rule_sources` rows of `supply_rules.version`). Nothing else: not the state, the environment or `all_tenants`
// (the read filters on them), not the other OTAs a rule names, and nothing of `supply_rule_versions` (who wrote a
// version, when and why), which the role may not read. The hook, the conditions and the effect are passed on as the
// platform stored them; the parser of OBE-189 (src/supply/rules/) checks them, so a row it refuses is skipped there
// and logged by its id, and never fails the read of the others. Proposed (lead), made after the owner's go for wave 78
// and named in the wave's report, where the owner may change it: the shapes and names below. 2026-12-02: accepted with
// the owner's go for wave 79.

/** A source that the current version of a rule names (`platform.supply_rule_sources`). */
export interface PlatformSupplyRuleSource {
  /** `condition` (a source of `conditions.supplyIds`) or `preferred` (the source of `prefer_source`), as stored. */
  readonly role: string;
  /** `ssr_` + ULID: the `supply_sources` row; never shown to an OTA. */
  readonly supplySourceId: string;
}

/**
 * A Velexis supply rule that applies to one tenant in one environment (`platform.supply_rules`, the current version's
 * content): plain and JSON-safe, so `PlatformCache` stores it as it is.
 */
export interface PlatformSupplyRule {
  /** `rul_` + ULID. */
  readonly id: string;
  /** The current version (a priced offer pins it with the id, A20). */
  readonly version: number;
  /** `pre-action`, `post-action` or `post-merge`, as stored. */
  readonly hook: string;
  /** The stored conditions, a JSON object without `supplyIds` (the `condition` sources hold them). */
  readonly conditions: unknown;
  /** The stored effect, a JSON object; `prefer_source` without its `supplyId` (the `preferred` source holds it). */
  readonly effect: unknown;
  readonly priority: number;
  /** ISO 8601 instant of the window's start (inclusive), or `null` for an open start. */
  readonly activeFrom: string | null;
  /** ISO 8601 instant of the window's end (exclusive), or `null` for an open end. */
  readonly activeUntil: string | null;
  /** The sources of the current version, by role and then id. */
  readonly sources: readonly PlatformSupplyRuleSource[];
}
