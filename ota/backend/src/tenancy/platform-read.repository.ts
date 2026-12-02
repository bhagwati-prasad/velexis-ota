// The read-only platform repository of the OTA backend (OADR-0009 points 4 and 5, platform architecture §6.2). The
// OTA backend reads the platform tables it needs as velexis_ota_app, which has SELECT on them and nothing else
// (ADR-0004), and never writes one (ADR-0003). Each method runs one short read-only transaction on `platformDb`, so
// a lookup holds no lock and no connection longer than its query; the tenancy caches (platform-cache.ts, OBE-012) sit
// in front of it, and when Redis is down the lookups come here directly. API keys joined in OBE-011 (`apiKeyByPrefix`,
// for the key verifier), verified storefront domains in OBE-012 (`tenantIdByStorefrontHost`, for the tenant
// resolver), the Amadeus connection and the shared Amadeus account in OBE-017 (`amadeusConnection`,
// `amadeusAccountById`, for the connection resolver of src/supply/adapters/amadeus/; since OBE-079 with the Velexis
// account of the connection's environment and the account's offices that serve a tenant, for the releasing-office
// rule of OTA-owned credentials), the tenants a scheduled job fans out to in
// OBE-024 (`tenantIdsByStatus`, for src/jobs/fan-out.ts), the default payment connection of an environment in OBE-038
// (`paymentConnection`, for the Stripe gateway of src/payments/), a staff member's membership with its account in
// OBE-059 (`staffMember`, for the staff sessions of src/identity/staff/), the account modes of a tenant's payment
// connections in OBE-068 (`paymentConnectionModes`, for console.payments of src/console/), the e-mail addresses of a
// tenant's owners in OBE-055 (`ownerEmails`, for the staff alerts of src/notifications/staff-recipients.ts), the
// monitored queues of a tenant's Amadeus connections in OBE-065 (`monitoredQueues`, for the queue poller of
// src/console/queue-poller.processor.ts), and the payment connection of a connected Stripe account and a connection
// with its webhook signing secret's ciphertext in OBE-078 (`connectPaymentConnection`, `paymentConnectionWebhook`, for
// the Connect and `c/<ppc_id>` receivers of src/payments/webhooks/), and a tenant's primary custom storefront host in
// OBE-080, which FIX-W38-OTA replaced with the tenant's verified storefront domains (`storefrontDomains`, for the
// links and storefront.get through src/notifications/storefront-host.ts) and the tenant of a storefront host whatever
// its verification state (`storefrontDomainTenantId`, for the `domain` invalidation of platform-cache.ts). Since PBE-088
// it reads Velexis's supply rules of a tenant and an environment (`velexisSupplyRules`, for the reader of
// src/supply/rules/ through platform-cache.ts), the only reader of the OTA role's SELECT on the rule tables.
import { Inject, Injectable } from "@nestjs/common";
import {
  assertTenantSchema,
  isTenantSchema,
  sql,
  type Kysely,
  type PlatformDatabase,
  type ReferenceDatabase,
  type Selectable,
  type Transaction,
} from "@velexis/db";
import {
  BILLING_NOTICES,
  STOREFRONT_ENVIRONMENTS,
  SUPPLY_SALES_STOPS,
  TENANT_STATUSES,
  UnexpectedPlatformValueError,
  type PlatformSupplierAccount,
  type PlatformSupplierState,
  type PlatformSupplyIdSource,
  type PlatformSupplyRow,
  type PlatformSupplyRule,
  type PlatformSupplySource,
  type PlatformTenant,
  type TenantStatus,
} from "./platform-read.types";

/** Kysely over the pool of velexis_ota_app for the schema-qualified platform and reference tables. */
export type PlatformDb = Kysely<PlatformDatabase & ReferenceDatabase>;

/** Injection token of the `PlatformDb` of `TenancyModule`. */
export const PLATFORM_DB = "PLATFORM_DB";

/**
 * `statement_timeout` of every platform read, in milliseconds (`set_config(…, true)`, so it ends with the transaction).
 * A primary-key or unique-key lookup takes well under a millisecond; one that waits longer, behind a lock or an
 * overloaded server, fails fast, and the request answers 503 instead of holding its connection.
 */
export const PLATFORM_READ_STATEMENT_TIMEOUT_MS = 2_000;

/** The columns of `platform.tenants` that `PlatformTenant` maps. */
const TENANT_COLUMNS = [
  "id",
  "key",
  "name",
  "status",
  "schema_name",
  "storefront_environment",
  "default_currency",
  "default_locale",
  "billing_notice",
] as const;

type TenantRow = Pick<Selectable<PlatformDatabase["platform.tenants"]>, (typeof TENANT_COLUMNS)[number]>;

/** `platform.api_keys.kind`: `pk_`, `sk_` and `hk_` keys (the CHECK of the baseline). */
export const API_KEY_KINDS = ["publishable", "secret", "hosting"] as const;
export type ApiKeyKind = (typeof API_KEY_KINDS)[number];

/** `platform.api_keys.environment`. */
export const API_KEY_ENVIRONMENTS = ["test", "live"] as const;
export type ApiKeyEnvironment = (typeof API_KEY_ENVIRONMENTS)[number];

/**
 * The visible prefix of an API key, its first 14 characters (`sk_test_Ab12Cd`, PADR-0005 item 2): what
 * `apiKeyByPrefix` looks up. The rule of `redis.keys.ts` (`apikey:<prefix>`).
 */
export const API_KEY_PREFIX_PATTERN = /^(?:pk|sk|hk)_(?:test|live)_[A-Za-z0-9]{6}$/;

/**
 * A row of `platform.api_keys`, as far as the key verifier relies on it: plain and JSON-safe, so the tenancy caches
 * can store it as it is (OADR-0009 point 4). `keyHash` is the HMAC of the full key with the server pepper (PADR-0005
 * item 3); the key itself is never stored anywhere.
 */
export interface PlatformApiKey {
  /** `key_` + ULID. */
  readonly id: string;
  /** The tenant the key resolves to; `null` only for hosting keys. */
  readonly tenantId: string | null;
  readonly kind: ApiKeyKind;
  readonly environment: ApiKeyEnvironment;
  readonly prefix: string;
  /** `hex(HMAC-SHA-256(pepper, key))`, 64 lower-case hex characters. */
  readonly keyHash: string;
  /** Exact browser origins (`https://travel.example.net`) of a publishable key; empty for the others. */
  readonly allowedOrigins: readonly string[];
  /** `ConsoleApiKeyScope` and `StaffPermission` values of the OTA document (secret keys). */
  readonly scopes: readonly string[];
  /** ISO 8601 instant after which the key is refused (a rolled key), or `null`. */
  readonly expiresAt: string | null;
  /** ISO 8601 instant of the revocation, or `null` while the key is valid. */
  readonly revokedAt: string | null;
}

/** The columns of `platform.api_keys` that `PlatformApiKey` maps. */
const API_KEY_COLUMNS = [
  "id",
  "tenant_id",
  "kind",
  "environment",
  "prefix",
  "key_hash",
  "allowed_origins",
  "scopes",
  "expires_at",
  "revoked_at",
] as const;

type ApiKeyRow = Pick<Selectable<PlatformDatabase["platform.api_keys"]>, (typeof API_KEY_COLUMNS)[number]>;

/** `platform.supplier_connections.environment` and `platform.amadeus_accounts.environment`. */
export const AMADEUS_ENVIRONMENTS = ["test", "live"] as const;
export type AmadeusEnvironment = (typeof AMADEUS_ENVIRONMENTS)[number];

/**
 * `platform.supplier_connections.credential_source` (ADR-0012): `velexis`, the Velexis shared account of the
 * environment through the tenant's assigned office; `tenant`, the OTA's own credentials (M5, OBE-079).
 */
export const CREDENTIAL_SOURCES = ["velexis", "tenant"] as const;
export type CredentialSource = (typeof CREDENTIAL_SOURCES)[number];

/** The `status` of a supplier connection and of a shared Amadeus account: the health of its credentials. */
export const AMADEUS_CREDENTIAL_STATUSES = [
  "pending_verification",
  "active",
  "invalid_credentials",
  "disabled",
] as const;
export type AmadeusCredentialStatus = (typeof AMADEUS_CREDENTIAL_STATUSES)[number];

/**
 * A tenant's Amadeus connection of one environment (`platform.supplier_connections`, provider `amadeus`), as far as
 * the connection resolver relies on it (OBE-017): plain and JSON-safe, so the `conn:amadeus:` cache stores it as it
 * is. The client secret stays the platform's envelope ciphertext, as base64 text; it is never decrypted to be read or
 * cached. With `credentialSource = velexis` the four credential fields are `null` and `amadeusAccountId` names the
 * shared account (the CHECK `supplier_connections_source_ck`); with `tenant` it is the other way round.
 */
export interface PlatformAmadeusConnection {
  /** `sc_` + ULID: the credential id of a `tenant` connection. */
  readonly id: string;
  readonly tenantId: string;
  readonly environment: AmadeusEnvironment;
  readonly credentialSource: CredentialSource;
  /** `ama_` + ULID, the shared account of the environment (`velexis` only). */
  readonly amadeusAccountId: string | null;
  /**
   * `ama_` + ULID: the Velexis shared account of the connection's environment (`amadeus_accounts_environment_uq`: at
   * most one), whatever the credential source, or `null` while there is none (OBE-079). After a switch to the OTA's own
   * credentials it is the account whose `assigned` or `releasing` offices still serve the tenant's existing orders
   * (PADR-0012 point 4); for a `velexis` connection it is `amadeusAccountId` (the composite foreign key).
   */
  readonly velexisAccountId: string | null;
  readonly baseUrl: string | null;
  readonly clientId: string | null;
  /** base64 of `client_secret_ciphertext` (`tenant` only). */
  readonly clientSecretCiphertext: string | null;
  /** The offices the connection may act for. */
  readonly officeIds: readonly string[];
  /** The office of queue reads and PNR retrieval when the caller names none. */
  readonly defaultOfficeId: string | null;
  /** `queuingOfficeId` of new flight orders. */
  readonly queuingOfficeId: string | null;
  /** `ownerOfficeId` of new flight orders. */
  readonly ownerOfficeId: string | null;
  readonly status: AmadeusCredentialStatus;
}

/** The columns of `platform.supplier_connections` that `PlatformAmadeusConnection` maps. */
const AMADEUS_CONNECTION_COLUMNS = [
  "id",
  "tenant_id",
  "environment",
  "credential_source",
  "amadeus_account_id",
  "base_url",
  "client_id",
  "client_secret_ciphertext",
  "office_ids",
  "default_office_id",
  "queuing_office_id",
  "owner_office_id",
  "status",
] as const;

type AmadeusConnectionRow = Pick<
  Selectable<PlatformDatabase["platform.supplier_connections"]>,
  (typeof AMADEUS_CONNECTION_COLUMNS)[number]
> & {
  /** The id of the Velexis account of the row's environment (a scalar subquery), or `null`. */
  readonly velexis_account_id: string | null;
};

/**
 * The statuses of `platform.amadeus_offices` in which an office serves a tenant (PADR-0012 points 1 and 4): `assigned`,
 * and `releasing` after the tenant switched to its own credentials, while its old orders may still need the office.
 * `assigned_tenant_id` is set exactly in these two (`amadeus_offices_assignment_ck`).
 */
export const SERVING_OFFICE_STATUSES = ["assigned", "releasing"] as const;
export type ServingOfficeStatus = (typeof SERVING_OFFICE_STATUSES)[number];

/** An office of the shared account's pool that serves a tenant (`platform.amadeus_offices`, OBE-079). */
export interface PlatformAmadeusAccountOffice {
  /** The Amadeus office id (`NCE1A0955`). */
  readonly officeId: string;
  /** `assigned_tenant_id`: the tenant the office serves. */
  readonly tenantId: string;
  readonly status: ServingOfficeStatus;
}

/**
 * The Velexis shared Amadeus account of one environment (`platform.amadeus_accounts`, ADR-0012), as the connection
 * resolver relies on it: plain and JSON-safe for the `amadeus:acct:` cache, the client secret as base64 ciphertext.
 * Since OBE-079 it carries the offices of its pool that serve a tenant, so the releasing-office rule reads them with
 * the account, and the platform's `amadeus_account` invalidation, which follows every change of the account's offices
 * (an assignment, the start of a release, a release, a retirement), drops both.
 */
export interface PlatformAmadeusAccount {
  /** `ama_` + ULID: the credential id of every connection on the shared account. */
  readonly id: string;
  readonly environment: AmadeusEnvironment;
  /** The Amadeus host (`https://…`), or the loopback stub in development. */
  readonly baseUrl: string;
  readonly clientId: string;
  /** base64 of `client_secret_ciphertext`, encrypted by the platform for `platform.amadeus_accounts.<column>:<id>`. */
  readonly clientSecretCiphertext: string;
  readonly status: AmadeusCredentialStatus;
  /** The account's `assigned` and `releasing` offices, in office id order. */
  readonly offices: readonly PlatformAmadeusAccountOffice[];
}

/** The columns of `platform.amadeus_accounts` that `PlatformAmadeusAccount` maps. */
const AMADEUS_ACCOUNT_COLUMNS = [
  "id",
  "environment",
  "base_url",
  "client_id",
  "client_secret_ciphertext",
  "status",
] as const;

type AmadeusAccountRow = Pick<
  Selectable<PlatformDatabase["platform.amadeus_accounts"]>,
  (typeof AMADEUS_ACCOUNT_COLUMNS)[number]
>;

/** The columns of `platform.amadeus_offices` that `PlatformAmadeusAccountOffice` maps (and the row id, for errors). */
type AmadeusOfficeRow = Pick<
  Selectable<PlatformDatabase["platform.amadeus_offices"]>,
  "id" | "office_id" | "assigned_tenant_id" | "status"
>;

/** A queue the queue poller reads (`platform.supplier_connections.monitored_queues`, the portal's list). */
export interface PlatformMonitoredQueue {
  /** The office whose queue is read (Queue List `officeId`). */
  readonly officeId: string;
  /** The queue number, 0–99 (Queue List `queue-id`). */
  readonly queueId: number;
  /** The category, 0–254 (Queue List `category`). */
  readonly category: number;
}

/** The monitored queues of one of a tenant's Amadeus connections (OBE-065, `monitoredQueues`). */
export interface PlatformMonitoredQueues {
  /** `sc_` + ULID. */
  readonly connectionId: string;
  readonly environment: AmadeusEnvironment;
  /** Only an `active` connection is polled (the connection resolver serves no other). */
  readonly status: AmadeusCredentialStatus;
  /** The well-formed entries of the list, each once, in the platform's order, at most MAX_MONITORED_QUEUES. */
  readonly queues: readonly PlatformMonitoredQueue[];
  /** Entries that are not a queue the poller can read (another shape or range), or beyond MAX_MONITORED_QUEUES. */
  readonly invalid: number;
}

/** How many queues of one connection are polled at most: the platform document's `maxItems` of `monitoredQueues`. */
export const MAX_MONITORED_QUEUES = 20;

/** An Amadeus office id (`NCE1A0955`), as the platform document's `AmadeusOfficeId` writes it. */
const OFFICE_ID_PATTERN = /^[A-Z0-9]{9}$/;
/** The largest queue number and category of Queue List, as the OTA document's console parameters bound them. */
const MAX_QUEUE_ID = 99;
const MAX_QUEUE_CATEGORY = 254;

const isIntegerIn = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;

/**
 * The queues of a `monitored_queues` value (`[{officeId, queueId, category}]`, jsonb): each well-formed entry once (an
 * office id, a queue 0–99, a category 0–254, no other field), in order, at most MAX_MONITORED_QUEUES; everything else
 * (a value that is not a list, an entry of another shape, a repeated or surplus entry) is counted as `invalid`.
 */
export function parseMonitoredQueues(value: unknown): {
  readonly queues: readonly PlatformMonitoredQueue[];
  readonly invalid: number;
} {
  if (!Array.isArray(value)) {
    return { queues: [], invalid: value === null || value === undefined ? 0 : 1 };
  }
  const queues: PlatformMonitoredQueue[] = [];
  const seen = new Set<string>();
  let invalid = 0;
  for (const entry of value as readonly unknown[]) {
    const fields =
      typeof entry === "object" && entry !== null && !Array.isArray(entry)
        ? (entry as Record<string, unknown>)
        : undefined;
    const officeId = fields?.["officeId"];
    const queueId = fields?.["queueId"];
    const category = fields?.["category"];
    if (
      fields === undefined ||
      Object.keys(fields).some((key) => key !== "officeId" && key !== "queueId" && key !== "category") ||
      typeof officeId !== "string" ||
      !OFFICE_ID_PATTERN.test(officeId) ||
      !isIntegerIn(queueId, MAX_QUEUE_ID) ||
      !isIntegerIn(category, MAX_QUEUE_CATEGORY)
    ) {
      invalid += 1;
      continue;
    }
    const key = `${officeId}/${queueId}/${category}`;
    if (seen.has(key) || queues.length >= MAX_MONITORED_QUEUES) {
      invalid += 1;
      continue;
    }
    seen.add(key);
    queues.push(Object.freeze({ officeId, queueId, category }));
  }
  return { queues: Object.freeze(queues), invalid };
}

/** `platform.payment_provider_connections.provider` (the baseline CHECK). */
export const PAYMENT_PROVIDERS = ["stripe", "adyen", "checkout_com", "paypal", "manual"] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

/**
 * `platform.payment_provider_connections.account_mode` (ADR-0011 (A)): whose Stripe account takes the payments, the
 * Velexis account (`velexis`, M3) or the OTA's own (`connect_standard`, `api_keys`, M5).
 */
export const PAYMENT_ACCOUNT_MODES = ["velexis", "connect_standard", "api_keys"] as const;
export type PaymentAccountMode = (typeof PAYMENT_ACCOUNT_MODES)[number];

/** `platform.payment_provider_connections.status`: the health of the connection. */
export const PAYMENT_CONNECTION_STATUSES = ["pending", "active", "disabled", "error"] as const;
export type PaymentConnectionStatus = (typeof PAYMENT_CONNECTION_STATUSES)[number];

/** `platform.payment_provider_connections.capture_mode`. */
export const PAYMENT_CAPTURE_MODES = ["automatic", "manual"] as const;
export type PaymentCaptureMode = (typeof PAYMENT_CAPTURE_MODES)[number];

/**
 * A tenant's default payment connection of one environment (`platform.payment_provider_connections`, OADR-0010 point
 * 1), as far as the payment gateway relies on it (OBE-038): plain and JSON-safe, so the `conn:payment:` cache stores it
 * as it is. The `velexis` and `connect_standard` modes use Velexis's keys from the environment file; the
 * `api_keys` mode's secret key stays the platform's envelope ciphertext, as base64 text (`secretCiphertext`), which
 * only the Stripe gateway decrypts, in memory, for one call (OBE-077), as the Amadeus client secret of
 * `PlatformAmadeusConnection`. The webhook signing secret (`webhook_secret_ciphertext`) is not selected.
 */
export interface PlatformPaymentConnection {
  /** `ppc_` + ULID. */
  readonly id: string;
  readonly tenantId: string;
  readonly provider: PaymentProvider;
  readonly environment: AmadeusEnvironment;
  readonly accountMode: PaymentAccountMode;
  /** The OTA's `acct_…` (`connect_standard`, `api_keys`); `null` in `velexis` mode. */
  readonly accountReference: string | null;
  /** The OTA's own publishable key (`api_keys` mode only). */
  readonly publishableKey: string | null;
  /** The methods enabled on the connection (`card`, …). */
  readonly supportedMethods: readonly string[];
  readonly captureMode: PaymentCaptureMode;
  readonly status: PaymentConnectionStatus;
  /** The card statement descriptor suffix with the OTA's brand (`velexis` mode), or `null`. */
  readonly statementDescriptorSuffix: string | null;
  /**
   * base64 of `secret_ciphertext` (`api_keys` mode only, else `null`): the OTA's secret or restricted key, encrypted by
   * the platform for `platform.payment_provider_connections.secret_ciphertext:<id>`.
   */
  readonly secretCiphertext: string | null;
}

/** The columns of `platform.payment_provider_connections` that `PlatformPaymentConnection` maps. */
const PAYMENT_CONNECTION_COLUMNS = [
  "id",
  "tenant_id",
  "provider",
  "environment",
  "account_mode",
  "account_reference",
  "publishable_key",
  "supported_methods",
  "capture_mode",
  "status",
  "statement_descriptor_suffix",
  "secret_ciphertext",
] as const;

type PaymentConnectionRow = Pick<
  Selectable<PlatformDatabase["platform.payment_provider_connections"]>,
  (typeof PAYMENT_CONNECTION_COLUMNS)[number]
>;

/**
 * A payment connection with the ciphertext of its webhook signing secret (OBE-078): what the receiver of
 * `/webhooks/stripe/c/<ppc_id>` (`api_keys` mode) checks a delivery's signature with. Read for each delivery and never
 * cached, so the signing secret's ciphertext stays out of the `conn:payment:` cache.
 */
export interface PlatformPaymentConnectionWebhook {
  readonly connection: PlatformPaymentConnection;
  /**
   * base64 of `webhook_secret_ciphertext` (`api_keys` mode only, else `null`): the OTA's signing secret, encrypted by
   * the platform for `platform.payment_provider_connections.webhook_secret_ciphertext:<id>`, decrypted only by the
   * webhook receiver.
   */
  readonly webhookSecretCiphertext: string | null;
}

/** `platform.tenant_memberships.role`: the console roles (scope §1.3), the contract's `StaffRole`. */
export const STAFF_ROLES = ["owner", "admin", "agent", "finance", "viewer"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/** `platform.tenant_memberships.status`. Only `active` members hold staff sessions (OADR-0011 point 3). */
export const MEMBERSHIP_STATUSES = ["active", "suspended", "removed"] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

/** `platform.accounts.status`. Only `active` accounts sign in to the console. */
export const ACCOUNT_STATUSES = ["pending_verification", "active", "locked", "disabled", "deleted"] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

/**
 * The portal account of a staff member (`platform.accounts`), as far as the console shows it. Only the columns
 * velexis_ota_app may read (R__ota_read_access.sql): never the password hash, the TOTP secret or the security counters.
 */
export interface PlatformStaffAccount {
  readonly email: string;
  readonly fullName: string;
  readonly locale: string;
  readonly timeZone: string;
  readonly mfaEnabled: boolean;
  readonly status: AccountStatus;
  /** ISO 8601 instant of the erasure, or `null`. */
  readonly deletedAt: string | null;
}

/**
 * A staff member of one tenant (`platform.tenant_memberships` with its `platform.accounts` row) and the tenant's
 * business time zone (`platform.tenants.time_zone`, which `PlatformTenant` does not carry), as the staff sessions rely
 * on them (OBE-059): plain and JSON-safe, so the `member:<accountId>:<tenantId>` cache stores it as it is. The
 * `membership` and `account` invalidations delete that entry; a time zone change of the tenant shows within the
 * cache's 60 s.
 */
export interface PlatformStaffMember {
  /** `stf_` + ULID: the subject of the staff tokens. */
  readonly id: string;
  readonly tenantId: string;
  readonly accountId: string;
  readonly role: StaffRole;
  readonly status: MembershipStatus;
  /** ISO 8601 instant of the last console activity the platform recorded, or `null`. */
  readonly lastActiveAt: string | null;
  /** ISO 8601 instant of the membership's creation. */
  readonly createdAt: string;
  readonly account: PlatformStaffAccount;
  /** `platform.tenants.time_zone`, an IANA zone (`ConsoleTenant.timeZone`). */
  readonly tenantTimeZone: string;
}

/** The row `staffMember` reads: the membership, its account's readable columns and the tenant's time zone. */
interface StaffMemberRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly account_id: string;
  readonly role: string;
  readonly status: string;
  readonly last_active_at: Date | null;
  readonly created_at: Date;
  readonly email: string;
  readonly full_name: string;
  readonly locale: string;
  readonly account_time_zone: string;
  readonly mfa_enabled: boolean;
  readonly account_status: string;
  readonly deleted_at: Date | null;
  readonly tenant_time_zone: string;
}

/** An owner of a tenant who gets its staff alerts (`ownerEmails`). */
export interface PlatformOwnerEmail {
  /** `acc_` + ULID. */
  readonly accountId: string;
  /** `platform.accounts.email`, as the platform stores it. */
  readonly email: string;
}

/** The account statuses whose owners get staff alerts: signed-in accounts and accounts locked for a while. */
const ALERTED_ACCOUNT_STATUSES: readonly AccountStatus[] = Object.freeze(["active", "locked"]);

/** A tenant id as the platform writes it (`ten_` and a ULID); anything else is unknown without a query. */
const TENANT_ID_PATTERN = /^ten_[0-9A-Za-z]{1,60}$/;
/** An account id (`acc_` and a ULID). */
const ACCOUNT_ID_PATTERN = /^acc_[0-9A-Za-z]{1,60}$/;
/** A shared Amadeus account id (`ama_` and a ULID). */
const AMADEUS_ACCOUNT_ID_PATTERN = /^ama_[0-9A-Za-z]{1,60}$/;
/** A supplier id, as the CHECK `suppliers_id_ck` of platform migration 0005 writes it (`amadeus`, `pkfare`). */
const SUPPLIER_ID_PATTERN = /^[a-z][a-z0-9]{1,31}$/;
/** A supply source id (`ssr_` and a ULID, PBE-078). */
const SUPPLY_SOURCE_ID_PATTERN = /^ssr_[0-9A-Za-z]{1,60}$/;
/** A supplier account id (`sac_` and a ULID, PBE-079). */
const SUPPLIER_ACCOUNT_ID_PATTERN = /^sac_[0-9A-Za-z]{1,60}$/;
/** A supply id, as the CHECK of `platform.supply_source_ids.supply_id` writes it. */
const SUPPLY_ID_PATTERN = /^sup_[0-9A-HJKMNP-TV-Z]{16}$/;
/** A payment connection id (`ppc_` and a ULID). */
const PAYMENT_CONNECTION_ID_PATTERN = /^ppc_[0-9A-Za-z]{1,60}$/;
/** A Stripe account (`acct_` and letters and digits, the platform's CHECK `payment_provider_connections_mode_ck`). */
const STRIPE_ACCOUNT_PATTERN = /^acct_[0-9A-Za-z]{1,255}$/;

/**
 * A host name as `platform.tenant_domains.hostname` stores it (PADR-0004 item 1, the rule of `redis.keys.ts`): lower
 * case, labels of letters, digits and inner hyphens, at least two labels, no trailing dot, not an IP address.
 */
export const STOREFRONT_HOST_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** `platform.tenant_domains.kind` (the baseline CHECK): the Velexis sub-domain or a domain the OTA owns. */
export const DOMAIN_KINDS = ["subdomain", "custom"] as const;
export type DomainKind = (typeof DOMAIN_KINDS)[number];

/**
 * `platform.tenant_domains.tls_status` (the baseline CHECK): the platform's TLS probe's last answer for the host
 * (PADR-0004 item 7), `pending` until the first probe.
 */
export const TLS_STATUSES = ["pending", "issued", "failed", "expired"] as const;
export type TlsStatus = (typeof TLS_STATUSES)[number];

/**
 * A verified storefront domain of a tenant (`platform.tenant_domains` with `purpose = storefront` and
 * `verification_status = verified`), as notifications/storefront-host.ts decides from it which host the tenant's
 * links and storefront.get name (FIX-W38-OTA, lead decisions (2e) and (2g) of 2026-10-31, second batch).
 */
export interface PlatformStorefrontDomain {
  /** Lower case, a host the tenant resolver accepts (`STOREFRONT_HOST_PATTERN`). */
  readonly hostname: string;
  readonly kind: DomainKind;
  /** The tenant's primary host of the storefront purpose (`tenant_domains_primary_uq`: at most one). */
  readonly isPrimary: boolean;
  readonly tlsStatus: TlsStatus;
  /**
   * ISO 8601 instant of the DNS verification (`verified_at`; the row's `updated_at` for a verified row written
   * without one, which the platform's rules never write).
   */
  readonly verifiedAt: string;
}

/** The columns of `platform.tenant_domains` that `PlatformStorefrontDomain` maps. */
const STOREFRONT_DOMAIN_COLUMNS = [
  "id",
  "hostname",
  "kind",
  "is_primary",
  "tls_status",
  "verified_at",
  "updated_at",
] as const;

type StorefrontDomainRow = Pick<
  Selectable<PlatformDatabase["platform.tenant_domains"]>,
  (typeof STOREFRONT_DOMAIN_COLUMNS)[number]
>;

@Injectable()
export class PlatformReadRepository {
  constructor(@Inject(PLATFORM_DB) private readonly db: PlatformDb) {}

  /** The tenant with this id (`ten_…`), or `null` when there is none. */
  async tenantById(id: string): Promise<PlatformTenant | null> {
    const row = await this.read((trx) =>
      trx.selectFrom("platform.tenants").select(TENANT_COLUMNS).where("id", "=", id).executeTakeFirst(),
    );
    return row === undefined ? null : toPlatformTenant(row);
  }

  /**
   * The business time zone of the tenant with this id (`platform.tenants.time_zone`, read as `tenant_time_zone` as
   * `staffMember` reads it; an IANA zone of `reference.time_zones`), or `null` when there is none. `PlatformTenant`
   * does not carry it (the tenant cache stays as it is): provisioning reads it once to seed the storefront settings'
   * `time_zone` (lead decision (2a) of 2026-10-30, FIX-W35-OTA). A value that cannot be a tenant id is unknown without
   * a query.
   */
  async tenantTimeZone(id: string): Promise<string | null> {
    if (!TENANT_ID_PATTERN.test(id)) {
      return null;
    }
    const row = await this.read((trx) =>
      trx
        .selectFrom("platform.tenants")
        .select("time_zone as tenant_time_zone")
        .where("id", "=", id)
        .executeTakeFirst(),
    );
    return row?.tenant_time_zone ?? null;
  }

  /**
   * The tenant with this key, or `null` when there is none. A value that cannot be a key, because `tenant_<value>`
   * would not be a valid schema name (a host label with upper case or a dot, an empty string), is unknown without a
   * query.
   */
  async tenantByKey(key: string): Promise<PlatformTenant | null> {
    if (!isTenantSchema(`tenant_${key}`)) {
      return null;
    }
    const row = await this.read((trx) =>
      trx.selectFrom("platform.tenants").select(TENANT_COLUMNS).where("key", "=", key).executeTakeFirst(),
    );
    return row === undefined ? null : toPlatformTenant(row);
  }

  /**
   * The ids of the tenants whose status is one of `statuses`, in id order: the targets of the worker's scheduled
   * fan-outs (OADR-0014 point 1, OBE-024), which resolve each tenant through the cache afterwards. No status, no
   * query; a status outside the CHECK list of `platform.tenants.status` is a programming error (TypeError).
   */
  async tenantIdsByStatus(statuses: readonly TenantStatus[]): Promise<string[]> {
    const wanted = [...new Set(statuses)];
    const unknown = wanted.find((status) => !isOneOf(status, TENANT_STATUSES));
    if (unknown !== undefined) {
      throw new TypeError(`tenantIdsByStatus: ${JSON.stringify(unknown)} is not a tenant status`);
    }
    if (wanted.length === 0) {
      return [];
    }
    const rows = await this.read((trx) =>
      trx.selectFrom("platform.tenants").select("id").where("status", "in", wanted).orderBy("id").execute(),
    );
    return rows.map((row) => row.id);
  }

  /**
   * The API key with this prefix (`sk_test_Ab12Cd`), or `null` when there is none. The prefix is unique (PADR-0005
   * item 2). A value that cannot be a prefix is unknown without a query. The row is returned whatever its state:
   * revocation, expiry, origins and scopes are the verifier's checks.
   */
  async apiKeyByPrefix(prefix: string): Promise<PlatformApiKey | null> {
    if (!API_KEY_PREFIX_PATTERN.test(prefix)) {
      return null;
    }
    const row = await this.read((trx) =>
      trx
        .selectFrom("platform.api_keys")
        .select(API_KEY_COLUMNS)
        .where("prefix", "=", prefix)
        .executeTakeFirst(),
    );
    return row === undefined ? null : toPlatformApiKey(row);
  }

  /**
   * The tenant id of a storefront host: a `platform.tenant_domains` row with this host name, `purpose = storefront`
   * and `verification_status = verified` (OADR-0009 point 2), or `null`. A pending or failed domain, one of another
   * purpose, and an unknown one are all `null`; the tenant's status is the resolver's check. A value that cannot be a
   * stored host name is unknown without a query.
   */
  async tenantIdByStorefrontHost(hostname: string): Promise<string | null> {
    if (!STOREFRONT_HOST_PATTERN.test(hostname)) {
      return null;
    }
    const row = await this.read((trx) =>
      trx
        .selectFrom("platform.tenant_domains")
        .select("tenant_id")
        .where("hostname", "=", hostname)
        .where("purpose", "=", "storefront")
        .where("verification_status", "=", "verified")
        .executeTakeFirst(),
    );
    return row === undefined ? null : row.tenant_id;
  }

  /**
   * The tenant's verified storefront domains (FIX-W38-OTA, lead decisions (2e) and (2g) of 2026-10-31, second batch;
   * ADR-0018 "Custom domain lifecycle" steps 4 and 5, PADR-0004 items 7 and 8): its `platform.tenant_domains` rows
   * with `purpose = storefront` and `verification_status = verified`, the sub-domain and the custom domains, primary
   * or not, whatever their TLS status, in host name order (one indexed query, `tenant_domains_tenant_idx`). A row
   * whose host name the tenant resolver would refuse (`STOREFRONT_HOST_PATTERN`) is left out: only a host the edge
   * serves is ever linked. Which of them the links and storefront.get name, and which is the primary origin (a custom
   * domain that is primary and whose certificate is `issued`), is notifications/storefront-host.ts's rule; the
   * tenant's status is the caller's check. Not cached here: the e-mails and the console read it once per e-mail batch
   * and per console sign-in, refresh or me (lead decision (1g) of 2026-10-31, second batch), and storefront.get once
   * per fill of its cache entry, which a `domain` invalidation drops (platform-cache.ts). A value that cannot be a
   * tenant id is unknown without a query. A kind or TLS status outside the CHECK lists throws
   * `UnexpectedPlatformValueError`.
   */
  async storefrontDomains(tenantId: string): Promise<PlatformStorefrontDomain[]> {
    if (!TENANT_ID_PATTERN.test(tenantId)) {
      return [];
    }
    const rows = await this.read((trx) =>
      trx
        .selectFrom("platform.tenant_domains")
        .select(STOREFRONT_DOMAIN_COLUMNS)
        .where("tenant_id", "=", tenantId)
        .where("purpose", "=", "storefront")
        .where("verification_status", "=", "verified")
        .orderBy("hostname")
        .execute(),
    );
    return rows.filter((row) => STOREFRONT_HOST_PATTERN.test(row.hostname)).map(toPlatformStorefrontDomain);
  }

  /**
   * The tenant id of storefront host `hostname` whatever its verification status (a `platform.tenant_domains` row
   * with this host name, unique, and `purpose = storefront`), or `null` when there is none (a removed domain, an
   * unknown host): the tenant whose storefront.get entries a `domain` invalidation of the host drops when the
   * `host:<hostname>` cache cannot name it (FIX-W38-OTA, platform-cache.ts). A value that cannot be a stored host
   * name is unknown without a query.
   */
  async storefrontDomainTenantId(hostname: string): Promise<string | null> {
    if (!STOREFRONT_HOST_PATTERN.test(hostname)) {
      return null;
    }
    const row = await this.read((trx) =>
      trx
        .selectFrom("platform.tenant_domains")
        .select("tenant_id")
        .where("hostname", "=", hostname)
        .where("purpose", "=", "storefront")
        .executeTakeFirst(),
    );
    return row === undefined ? null : row.tenant_id;
  }

  /**
   * The tenant's Amadeus connection of `environment` (`platform.supplier_connections`, one row per tenant, provider
   * and environment), whatever its status, or `null` when there is none: status and credential source are the
   * connection resolver's checks (OBE-017). Since OBE-079 the row comes with the id of the Velexis shared account of
   * its environment (`velexisAccountId`, a scalar subquery on `amadeus_accounts_environment_uq`), whose offices serve
   * the tenant's existing orders after a switch to its own credentials. A value that cannot be a tenant id or an
   * environment is unknown without a query.
   */
  async amadeusConnection(
    tenantId: string,
    environment: AmadeusEnvironment,
  ): Promise<PlatformAmadeusConnection | null> {
    if (!TENANT_ID_PATTERN.test(tenantId) || !isOneOf(environment, AMADEUS_ENVIRONMENTS)) {
      return null;
    }
    const row = await this.read((trx) =>
      trx
        .selectFrom("platform.supplier_connections")
        .select(AMADEUS_CONNECTION_COLUMNS)
        .select((eb) =>
          eb
            .selectFrom("platform.amadeus_accounts")
            .select("platform.amadeus_accounts.id")
            .whereRef(
              "platform.amadeus_accounts.environment",
              "=",
              "platform.supplier_connections.environment",
            )
            .as("velexis_account_id"),
        )
        .where("tenant_id", "=", tenantId)
        .where("provider", "=", "amadeus")
        .where("environment", "=", environment)
        .executeTakeFirst(),
    );
    return row === undefined ? null : toPlatformAmadeusConnection(row);
  }

  /**
   * The Velexis shared Amadeus account with this id (`ama_…`), whatever its status, with the offices of its pool that
   * serve a tenant (`assigned` or `releasing`, PADR-0012; OBE-079), read in the same read-only transaction, or `null`
   * when there is none. A value that cannot be an account id is unknown without a query. An office status outside
   * `SERVING_OFFICE_STATUSES` throws `UnexpectedPlatformValueError`.
   */
  async amadeusAccountById(id: string): Promise<PlatformAmadeusAccount | null> {
    if (!AMADEUS_ACCOUNT_ID_PATTERN.test(id)) {
      return null;
    }
    const found = await this.read(async (trx) => {
      const account = await trx
        .selectFrom("platform.amadeus_accounts")
        .select(AMADEUS_ACCOUNT_COLUMNS)
        .where("id", "=", id)
        .executeTakeFirst();
      if (account === undefined) {
        return undefined;
      }
      const offices = await trx
        .selectFrom("platform.amadeus_offices")
        .select(["id", "office_id", "assigned_tenant_id", "status"])
        .where("amadeus_account_id", "=", id)
        .where("status", "in", [...SERVING_OFFICE_STATUSES])
        .orderBy("office_id")
        .execute();
      return { account, offices };
    });
    return found === undefined ? null : toPlatformAmadeusAccount(found.account, found.offices);
  }

  /**
   * The queues the queue poller reads for tenant `tenantId` (OBE-065): one entry per Amadeus connection of the tenant
   * (`platform.supplier_connections`, provider `amadeus`, whatever its status), test before live, with its status and
   * the well-formed entries of its `monitored_queues` (`parseMonitoredQueues`). Nothing else of the connection is
   * read: the calls resolve it through the connection resolver. A value that cannot be a tenant id is unknown without
   * a query. An environment or status outside the CHECK lists throws `UnexpectedPlatformValueError`.
   */
  async monitoredQueues(tenantId: string): Promise<PlatformMonitoredQueues[]> {
    if (!TENANT_ID_PATTERN.test(tenantId)) {
      return [];
    }
    const rows = await this.read((trx) =>
      trx
        .selectFrom("platform.supplier_connections")
        .select(["id", "environment", "status", "monitored_queues"])
        .where("tenant_id", "=", tenantId)
        .where("provider", "=", "amadeus")
        .orderBy("environment", "desc")
        .execute(),
    );
    const column = (name: string) => `platform.supplier_connections.${name}`;
    return rows.map((row) =>
      Object.freeze({
        connectionId: row.id,
        environment: oneOf(row.environment, AMADEUS_ENVIRONMENTS, column("environment"), row.id),
        status: oneOf(row.status, AMADEUS_CREDENTIAL_STATUSES, column("status"), row.id),
        ...parseMonitoredQueues(row.monitored_queues),
      }),
    );
  }

  /**
   * The tenant's default payment connection of `environment` (`platform.payment_provider_connections`, `is_default`:
   * one per tenant and environment, `payment_provider_connections_default_uq`), whatever its provider, mode and status,
   * or `null` when there is none: those are the payment gateway's checks (OBE-038). The secret key's ciphertext is read
   * as base64 text and never decrypted here (OBE-077); the webhook signing secret is not read. A value that cannot be a
   * tenant id or an environment is unknown without a query.
   */
  async paymentConnection(
    tenantId: string,
    environment: AmadeusEnvironment,
  ): Promise<PlatformPaymentConnection | null> {
    if (!TENANT_ID_PATTERN.test(tenantId) || !isOneOf(environment, AMADEUS_ENVIRONMENTS)) {
      return null;
    }
    const row = await this.read((trx) =>
      trx
        .selectFrom("platform.payment_provider_connections")
        .select(PAYMENT_CONNECTION_COLUMNS)
        .where("tenant_id", "=", tenantId)
        .where("environment", "=", environment)
        .where("is_default", "=", true)
        .executeTakeFirst(),
    );
    return row === undefined ? null : toPlatformPaymentConnection(row);
  }

  /**
   * The one Stripe connection of `environment` whose `account_reference` is `accountReference`, in any mode, whatever
   * its tenant, default flag and status, or `null` when there is none or there are several (a connection holds one
   * account per tenant and environment, `payment_provider_connections_uq`, so several are several OTAs): the only
   * source of the tenant on the Connect webhook endpoint (OBE-078, OADR-0010 point 4). Until FIX-W37-OTA (lead decision
   * (2l) of 2026-10-31) only the `connect_standard` connection (`payment_provider_connections_connect_uq`: at most one)
   * counted; now an OTA that moved its connected account to its own keys (`api_keys`) still receives that account's
   * Connect events, and an account two OTAs hold is no one's. A value that cannot be a Stripe account or an
   * environment is unknown without a query. The webhook signing secret is not read.
   */
  async connectPaymentConnection(
    environment: AmadeusEnvironment,
    accountReference: string,
  ): Promise<PlatformPaymentConnection | null> {
    if (!STRIPE_ACCOUNT_PATTERN.test(accountReference) || !isOneOf(environment, AMADEUS_ENVIRONMENTS)) {
      return null;
    }
    // Two rows are enough to know there is more than one.
    const rows = await this.read((trx) =>
      trx
        .selectFrom("platform.payment_provider_connections")
        .select(PAYMENT_CONNECTION_COLUMNS)
        .where("provider", "=", "stripe")
        .where("environment", "=", environment)
        .where("account_reference", "=", accountReference)
        .orderBy("id")
        .limit(2)
        .execute(),
    );
    const [row, other] = rows;
    return row === undefined || other !== undefined ? null : toPlatformPaymentConnection(row);
  }

  /**
   * Payment connection `id` with the ciphertext of its webhook signing secret (`PlatformPaymentConnectionWebhook`),
   * whatever its tenant, provider, mode, default flag and status, or `null` (OBE-078): the only source of the tenant on
   * the `c/<ppc_id>` webhook endpoint, whose receiver checks the mode (OADR-0010 point 4). Both ciphertexts are read as
   * base64 text and never decrypted here. A value that cannot be a connection id is unknown without a query.
   */
  async paymentConnectionWebhook(id: string): Promise<PlatformPaymentConnectionWebhook | null> {
    if (!PAYMENT_CONNECTION_ID_PATTERN.test(id)) {
      return null;
    }
    const row = await this.read((trx) =>
      trx
        .selectFrom("platform.payment_provider_connections")
        .select([...PAYMENT_CONNECTION_COLUMNS, "webhook_secret_ciphertext"])
        .where("id", "=", id)
        .executeTakeFirst(),
    );
    if (row === undefined) {
      return null;
    }
    const { webhook_secret_ciphertext: webhookSecret, ...connection } = row;
    return Object.freeze({
      connection: toPlatformPaymentConnection(connection),
      webhookSecretCiphertext: webhookSecret === null ? null : webhookSecret.toString("base64"),
    });
  }

  /**
   * The account mode of each of the tenant's payment connections `ids` (`platform.payment_provider_connections`,
   * whatever their status or default flag), by id (OBE-068: `ConsolePayment.providerConnection` of the connection a
   * payment was created with). A connection of another tenant, an unknown id or a value that cannot be a connection id
   * is left out; nothing but the id and the mode is read. A mode outside the CHECK list throws
   * `UnexpectedPlatformValueError`.
   */
  async paymentConnectionModes(
    tenantId: string,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, PaymentAccountMode>> {
    const wanted = [...new Set(ids)].filter((id) => PAYMENT_CONNECTION_ID_PATTERN.test(id));
    if (!TENANT_ID_PATTERN.test(tenantId) || wanted.length === 0) {
      return new Map();
    }
    const rows = await this.read((trx) =>
      trx
        .selectFrom("platform.payment_provider_connections")
        .select(["id", "account_mode"])
        .where("tenant_id", "=", tenantId)
        .where("id", "in", wanted)
        .execute(),
    );
    return new Map(
      rows.map((row) => [
        row.id,
        oneOf(
          row.account_mode,
          PAYMENT_ACCOUNT_MODES,
          "platform.payment_provider_connections.account_mode",
          row.id,
        ),
      ]),
    );
  }

  /**
   * The membership of account `accountId` in tenant `tenantId` (`tenant_memberships_tenant_account_uq`: at most one)
   * with its account and the tenant's time zone, whatever their states, or `null` when there is none: status, role and
   * account checks are the staff sessions' (OBE-059). A value that cannot be an account or tenant id is unknown
   * without a query. Only the `accounts` columns granted to velexis_ota_app are named.
   */
  async staffMember(accountId: string, tenantId: string): Promise<PlatformStaffMember | null> {
    if (!ACCOUNT_ID_PATTERN.test(accountId) || !TENANT_ID_PATTERN.test(tenantId)) {
      return null;
    }
    const row: StaffMemberRow | undefined = await this.read((trx) =>
      trx
        .selectFrom("platform.tenant_memberships as m")
        .innerJoin("platform.accounts as a", "a.id", "m.account_id")
        .innerJoin("platform.tenants as t", "t.id", "m.tenant_id")
        .select([
          "m.id",
          "m.tenant_id",
          "m.account_id",
          "m.role",
          "m.status",
          "m.last_active_at",
          "m.created_at",
          "a.email",
          "a.full_name",
          "a.locale",
          "a.time_zone as account_time_zone",
          "a.mfa_enabled",
          "a.status as account_status",
          "a.deleted_at",
          "t.time_zone as tenant_time_zone",
        ])
        .where("m.account_id", "=", accountId)
        .where("m.tenant_id", "=", tenantId)
        .executeTakeFirst(),
    );
    return row === undefined ? null : toPlatformStaffMember(row);
  }

  /**
   * The e-mail addresses of the owners of tenant `tenantId` who get its staff alerts when the OTA has no
   * `ops_alert_email` (OADR-0013 item 5, OBE-055): `active` memberships with the role `owner` whose account is
   * `active` or `locked`, has a verified e-mail address and is not erased; the oldest membership (the founder) first,
   * at most `limit`. Only the membership's and the account's readable columns are named. A value that cannot be a
   * tenant id is unknown without a query.
   */
  async ownerEmails(tenantId: string, limit = 10): Promise<PlatformOwnerEmail[]> {
    if (!TENANT_ID_PATTERN.test(tenantId) || !Number.isSafeInteger(limit) || limit < 1) {
      return [];
    }
    const rows = await this.read((trx) =>
      trx
        .selectFrom("platform.tenant_memberships as m")
        .innerJoin("platform.accounts as a", "a.id", "m.account_id")
        .select(["a.id as account_id", "a.email"])
        .where("m.tenant_id", "=", tenantId)
        .where("m.role", "=", "owner")
        .where("m.status", "=", "active")
        .where("a.status", "in", [...ALERTED_ACCOUNT_STATUSES])
        .where("a.email_verified_at", "is not", null)
        .where("a.deleted_at", "is", null)
        .orderBy("m.created_at")
        .orderBy("m.id")
        .limit(limit)
        .execute(),
    );
    return rows.map((row) => Object.freeze({ accountId: row.account_id, email: row.email }));
  }

  // ---- The supply registry (OBE-146) -------------------------------------------------------------------------------
  // The columns the OTA role may read (platform migrations 0005 and 0006), each in one read-only transaction, for the
  // caches of platform-cache.ts. A value that cannot be an id of its kind, or an environment, is unknown without a
  // query; a value outside a CHECK list throws `UnexpectedPlatformValueError`.

  /** A supplier's global state in `environment` (`platform.supplier_environments`), or `null` when it has none. */
  async supplierState(
    supplierId: string,
    environment: AmadeusEnvironment,
  ): Promise<PlatformSupplierState | null> {
    if (!SUPPLIER_ID_PATTERN.test(supplierId) || !isOneOf(environment, AMADEUS_ENVIRONMENTS)) {
      return null;
    }
    const row = await this.read((trx) =>
      trx
        .selectFrom("platform.supplier_environments")
        .select(["supplier_id", "environment", "sales_enabled"])
        .where("supplier_id", "=", supplierId)
        .where("environment", "=", environment)
        .executeTakeFirst(),
    );
    if (row === undefined) {
      return null;
    }
    const rowId = `${row.supplier_id}:${row.environment}`;
    return Object.freeze({
      supplierId: row.supplier_id,
      environment: oneOf(
        row.environment,
        AMADEUS_ENVIRONMENTS,
        "platform.supplier_environments.environment",
        rowId,
      ),
      salesEnabled: row.sales_enabled,
    });
  }

  /**
   * The tenant's supply rows of `environment` (`platform.supplier_connections`, every provider), in provider order:
   * the per-tenant switch, the status and the source of each, and nothing of its credentials. An empty list when the
   * tenant has none.
   */
  async supplyRows(tenantId: string, environment: AmadeusEnvironment): Promise<PlatformSupplyRow[]> {
    if (!TENANT_ID_PATTERN.test(tenantId) || !isOneOf(environment, AMADEUS_ENVIRONMENTS)) {
      return [];
    }
    const rows = await this.read((trx) =>
      trx
        .selectFrom("platform.supplier_connections")
        .select([
          "id",
          "tenant_id",
          "environment",
          "provider",
          "credential_source",
          "supply_source_id",
          "sales_enabled",
          "status",
        ])
        .where("tenant_id", "=", tenantId)
        .where("environment", "=", environment)
        .orderBy("provider")
        .execute(),
    );
    return rows.map((row) => {
      const column = (name: string) => `platform.supplier_connections.${name}`;
      return Object.freeze({
        connectionId: row.id,
        tenantId: row.tenant_id,
        environment: oneOf(row.environment, AMADEUS_ENVIRONMENTS, column("environment"), row.id),
        supplier: row.provider,
        credentialSource: oneOf(
          row.credential_source,
          CREDENTIAL_SOURCES,
          column("credential_source"),
          row.id,
        ),
        supplySourceId: row.supply_source_id,
        salesEnabled: row.sales_enabled,
        status: oneOf(row.status, AMADEUS_CREDENTIAL_STATUSES, column("status"), row.id),
      });
    });
  }

  /**
   * The supply source `sourceId` (`platform.supply_sources`) with its current supply id (`supply_source_ids`,
   * `retired_at` NULL) and the id of the Velexis supplier account that serves it (`supplier_accounts`), read in one
   * read-only transaction, or `null` when there is none.
   */
  async supplySource(sourceId: string): Promise<PlatformSupplySource | null> {
    if (!SUPPLY_SOURCE_ID_PATTERN.test(sourceId)) {
      return null;
    }
    const found = await this.read(async (trx) => {
      const source = await trx
        .selectFrom("platform.supply_sources")
        .select(["id", "supplier_id", "environment", "credential_source", "tenant_id", "sales_stop"])
        .where("id", "=", sourceId)
        .executeTakeFirst();
      if (source === undefined) {
        return undefined;
      }
      const current = await trx
        .selectFrom("platform.supply_source_ids")
        .select("supply_id")
        .where("supply_source_id", "=", sourceId)
        .where("retired_at", "is", null)
        .executeTakeFirst();
      const account = await trx
        .selectFrom("platform.supplier_accounts")
        .select("id")
        .where("supply_source_id", "=", sourceId)
        .executeTakeFirst();
      return { source, supplyId: current?.supply_id ?? null, accountId: account?.id ?? null };
    });
    if (found === undefined) {
      return null;
    }
    const { source } = found;
    const column = (name: string) => `platform.supply_sources.${name}`;
    return Object.freeze({
      id: source.id,
      supplier: source.supplier_id,
      environment: oneOf(source.environment, AMADEUS_ENVIRONMENTS, column("environment"), source.id),
      credentialSource: oneOf(
        source.credential_source,
        CREDENTIAL_SOURCES,
        column("credential_source"),
        source.id,
      ),
      tenantId: source.tenant_id,
      salesStop:
        source.sales_stop === null
          ? null
          : oneOf(source.sales_stop, SUPPLY_SALES_STOPS, column("sales_stop"), source.id),
      supplyId: found.supplyId,
      supplierAccountId: found.accountId,
    });
  }

  /**
   * The Velexis supplier account `accountId` (`platform.supplier_accounts`, PBE-079), the columns the OTA role may
   * read, or `null` when there is none. The ciphertexts become base64 text; nothing is decrypted.
   */
  async supplierAccount(accountId: string): Promise<PlatformSupplierAccount | null> {
    if (!SUPPLIER_ACCOUNT_ID_PATTERN.test(accountId)) {
      return null;
    }
    const row = await this.read((trx) =>
      trx
        .selectFrom("platform.supplier_accounts")
        .select([
          "id",
          "supplier_id",
          "environment",
          "host",
          "partner_id",
          "partner_key_ciphertext",
          "signature_key_id",
          "signature_secret_ciphertext",
          "encryption_key_id",
          "status",
          "wallet_currency",
          "supply_source_id",
        ])
        .where("id", "=", accountId)
        .executeTakeFirst(),
    );
    if (row === undefined) {
      return null;
    }
    const column = (name: string) => `platform.supplier_accounts.${name}`;
    return Object.freeze({
      id: row.id,
      supplier: row.supplier_id,
      environment: oneOf(row.environment, AMADEUS_ENVIRONMENTS, column("environment"), row.id),
      host: row.host,
      partnerId: row.partner_id,
      partnerKeyCiphertext:
        row.partner_key_ciphertext === null ? null : row.partner_key_ciphertext.toString("base64"),
      signatureKeyId: row.signature_key_id,
      signatureSecretCiphertext:
        row.signature_secret_ciphertext === null ? null : row.signature_secret_ciphertext.toString("base64"),
      encryptionKeyId: row.encryption_key_id,
      status: oneOf(row.status, AMADEUS_CREDENTIAL_STATUSES, column("status"), row.id),
      walletCurrency: row.wallet_currency,
      supplySourceId: row.supply_source_id,
    });
  }

  /** The source of the supply id `supplyId`, current or old (`platform.supply_source_ids`), or `null` for none. */
  async supplySourceOfId(supplyId: string): Promise<PlatformSupplyIdSource | null> {
    if (!SUPPLY_ID_PATTERN.test(supplyId)) {
      return null;
    }
    const row = await this.read((trx) =>
      trx
        .selectFrom("platform.supply_source_ids")
        .select(["supply_id", "supply_source_id", "retired_at"])
        .where("supply_id", "=", supplyId)
        .executeTakeFirst(),
    );
    return row === undefined
      ? null
      : Object.freeze({
          supplyId: row.supply_id,
          supplySourceId: row.supply_source_id,
          current: row.retired_at === null,
        });
  }

  // ---- Velexis's supply rules (PBE-088) -----------------------------------------------------------------------------
  // The tables of platform migration 0010 that R__ota_read_access.sql lets the OTA role read (supply_rules,
  // supply_rule_sources, supply_rule_tenants; never supply_rule_versions), in one statement, so the rules, their OTAs
  // and their sources come from one snapshot.

  /**
   * The Velexis supply rules of `environment` that apply to `tenantId`: each rule that is `on`, of that environment and
   * for every OTA or naming the tenant at its current version, with the sources of its current version (both joined on
   * `supply_rules.version`, never an older version's rows), in evaluation order (priority, then id). An empty list
   * when none applies, or for a value that cannot be a tenant id or an environment (no query).
   */
  async velexisSupplyRules(tenantId: string, environment: AmadeusEnvironment): Promise<PlatformSupplyRule[]> {
    if (!TENANT_ID_PATTERN.test(tenantId) || !isOneOf(environment, AMADEUS_ENVIRONMENTS)) {
      return [];
    }
    const rows = await this.read((trx) =>
      trx
        .selectFrom("platform.supply_rules as r")
        .leftJoin("platform.supply_rule_sources as s", (join) =>
          join.onRef("s.supply_rule_id", "=", "r.id").onRef("s.version", "=", "r.version"),
        )
        .select([
          "r.id",
          "r.version",
          "r.hook",
          "r.conditions",
          "r.effect",
          "r.priority",
          "r.active_from",
          "r.active_until",
          "s.role",
          "s.supply_source_id",
        ])
        .where("r.environment", "=", environment)
        .where("r.state", "=", "on")
        .where((eb) =>
          eb.or([
            eb("r.all_tenants", "=", true),
            eb.exists(
              eb
                .selectFrom("platform.supply_rule_tenants as t")
                .select("t.tenant_id")
                .whereRef("t.supply_rule_id", "=", "r.id")
                .whereRef("t.version", "=", "r.version")
                .where("t.tenant_id", "=", tenantId),
            ),
          ]),
        )
        .orderBy("r.priority")
        .orderBy("r.id")
        .orderBy("s.role")
        .orderBy("s.supply_source_id")
        .execute(),
    );
    const rules = new Map<
      string,
      { rule: Omit<PlatformSupplyRule, "sources">; sources: PlatformSupplyRule["sources"][number][] }
    >();
    for (const row of rows) {
      let entry = rules.get(row.id);
      if (entry === undefined) {
        entry = {
          rule: {
            id: row.id,
            version: row.version,
            hook: row.hook,
            conditions: row.conditions,
            effect: row.effect,
            priority: row.priority,
            activeFrom: row.active_from === null ? null : row.active_from.toISOString(),
            activeUntil: row.active_until === null ? null : row.active_until.toISOString(),
          },
          sources: [],
        };
        rules.set(row.id, entry);
      }
      if (row.role !== null && row.supply_source_id !== null) {
        entry.sources.push(Object.freeze({ role: row.role, supplySourceId: row.supply_source_id }));
      }
    }
    return [...rules.values()].map(({ rule, sources }) =>
      Object.freeze({ ...rule, sources: Object.freeze(sources) }),
    );
  }

  /**
   * Runs `query` in its own read-only transaction (`START TRANSACTION READ ONLY`) with the short statement timeout.
   * Rows are mapped after the commit, so a refused row never keeps the transaction open.
   */
  private read<T>(query: (trx: Transaction<PlatformDatabase & ReferenceDatabase>) => Promise<T>): Promise<T> {
    return this.db
      .transaction()
      .setAccessMode("read only")
      .execute(async (trx) => {
        await sql`SELECT set_config('statement_timeout', ${String(PLATFORM_READ_STATEMENT_TIMEOUT_MS)}, true)`.execute(
          trx,
        );
        return await query(trx);
      });
  }
}

/**
 * Maps a `platform.tenants` row. The schema name is checked with `assertTenantSchema` first: a malformed one throws
 * `InvalidTenantSchemaError`, so no caller ever gets it to pass to `tenantTx` or to any other SQL. A status,
 * environment or billing notice outside the CHECK lists throws `UnexpectedPlatformValueError`.
 */
function toPlatformTenant(row: TenantRow): PlatformTenant {
  const schemaName = row.schema_name;
  assertTenantSchema(schemaName);
  const column = (name: string) => `platform.tenants.${name}`;
  return Object.freeze({
    id: row.id,
    key: row.key,
    name: row.name,
    status: oneOf(row.status, TENANT_STATUSES, column("status"), row.id),
    schemaName,
    storefrontEnvironment: oneOf(
      row.storefront_environment,
      STOREFRONT_ENVIRONMENTS,
      column("storefront_environment"),
      row.id,
    ),
    defaultCurrency: row.default_currency,
    defaultLocale: row.default_locale,
    billingNotice:
      row.billing_notice === null
        ? null
        : oneOf(row.billing_notice, BILLING_NOTICES, column("billing_notice"), row.id),
  });
}

/**
 * Maps a `platform.api_keys` row. A kind or environment outside the CHECK lists throws `UnexpectedPlatformValueError`;
 * the timestamps become ISO strings and the arrays frozen copies.
 */
function toPlatformApiKey(row: ApiKeyRow): PlatformApiKey {
  const column = (name: string) => `platform.api_keys.${name}`;
  return Object.freeze({
    id: row.id,
    tenantId: row.tenant_id,
    kind: oneOf(row.kind, API_KEY_KINDS, column("kind"), row.id),
    environment: oneOf(row.environment, API_KEY_ENVIRONMENTS, column("environment"), row.id),
    prefix: row.prefix,
    keyHash: row.key_hash,
    allowedOrigins: Object.freeze([...row.allowed_origins]),
    scopes: Object.freeze([...row.scopes]),
    expiresAt: row.expires_at === null ? null : row.expires_at.toISOString(),
    revokedAt: row.revoked_at === null ? null : row.revoked_at.toISOString(),
  });
}

/**
 * Maps a `platform.supplier_connections` row. An environment, credential source or status outside the CHECK lists
 * throws `UnexpectedPlatformValueError`; the ciphertext becomes base64 text, the office list a frozen copy.
 */
function toPlatformAmadeusConnection(row: AmadeusConnectionRow): PlatformAmadeusConnection {
  const column = (name: string) => `platform.supplier_connections.${name}`;
  return Object.freeze({
    id: row.id,
    tenantId: row.tenant_id,
    environment: oneOf(row.environment, AMADEUS_ENVIRONMENTS, column("environment"), row.id),
    credentialSource: oneOf(row.credential_source, CREDENTIAL_SOURCES, column("credential_source"), row.id),
    amadeusAccountId: row.amadeus_account_id,
    velexisAccountId: row.velexis_account_id,
    baseUrl: row.base_url,
    clientId: row.client_id,
    clientSecretCiphertext:
      row.client_secret_ciphertext === null ? null : row.client_secret_ciphertext.toString("base64"),
    officeIds: Object.freeze([...row.office_ids]),
    defaultOfficeId: row.default_office_id,
    queuingOfficeId: row.queuing_office_id,
    ownerOfficeId: row.owner_office_id,
    status: oneOf(row.status, AMADEUS_CREDENTIAL_STATUSES, column("status"), row.id),
  });
}

/**
 * Maps a `platform.amadeus_accounts` row and its serving offices, as `toPlatformAmadeusConnection` does. An office
 * without a tenant (the CHECK `amadeus_offices_assignment_ck` forbids it in these statuses) serves no one and is left
 * out.
 */
function toPlatformAmadeusAccount(
  row: AmadeusAccountRow,
  officeRows: readonly AmadeusOfficeRow[],
): PlatformAmadeusAccount {
  const column = (name: string) => `platform.amadeus_accounts.${name}`;
  const offices = officeRows.flatMap((office) =>
    office.assigned_tenant_id === null
      ? []
      : [
          Object.freeze({
            officeId: office.office_id,
            tenantId: office.assigned_tenant_id,
            status: oneOf(
              office.status,
              SERVING_OFFICE_STATUSES,
              "platform.amadeus_offices.status",
              office.id,
            ),
          }),
        ],
  );
  return Object.freeze({
    id: row.id,
    environment: oneOf(row.environment, AMADEUS_ENVIRONMENTS, column("environment"), row.id),
    baseUrl: row.base_url,
    clientId: row.client_id,
    clientSecretCiphertext: row.client_secret_ciphertext.toString("base64"),
    status: oneOf(row.status, AMADEUS_CREDENTIAL_STATUSES, column("status"), row.id),
    offices: Object.freeze(offices),
  });
}

/**
 * Maps a `platform.payment_provider_connections` row. A provider, environment, mode, capture mode or status outside the
 * CHECK lists throws `UnexpectedPlatformValueError`; the method list becomes a frozen copy, the secret key's ciphertext
 * base64 text.
 */
function toPlatformPaymentConnection(row: PaymentConnectionRow): PlatformPaymentConnection {
  const column = (name: string) => `platform.payment_provider_connections.${name}`;
  return Object.freeze({
    id: row.id,
    tenantId: row.tenant_id,
    provider: oneOf(row.provider, PAYMENT_PROVIDERS, column("provider"), row.id),
    environment: oneOf(row.environment, AMADEUS_ENVIRONMENTS, column("environment"), row.id),
    accountMode: oneOf(row.account_mode, PAYMENT_ACCOUNT_MODES, column("account_mode"), row.id),
    accountReference: row.account_reference,
    publishableKey: row.publishable_key,
    supportedMethods: Object.freeze([...row.supported_methods]),
    captureMode: oneOf(row.capture_mode, PAYMENT_CAPTURE_MODES, column("capture_mode"), row.id),
    status: oneOf(row.status, PAYMENT_CONNECTION_STATUSES, column("status"), row.id),
    statementDescriptorSuffix: row.statement_descriptor_suffix,
    secretCiphertext: row.secret_ciphertext === null ? null : row.secret_ciphertext.toString("base64"),
  });
}

/**
 * Maps a `platform.tenant_domains` row of `storefrontDomains`. A kind or TLS status outside the CHECK lists throws
 * `UnexpectedPlatformValueError`; the verification time becomes an ISO string.
 */
function toPlatformStorefrontDomain(row: StorefrontDomainRow): PlatformStorefrontDomain {
  const column = (name: string) => `platform.tenant_domains.${name}`;
  return Object.freeze({
    hostname: row.hostname,
    kind: oneOf(row.kind, DOMAIN_KINDS, column("kind"), row.id),
    isPrimary: row.is_primary,
    tlsStatus: oneOf(row.tls_status, TLS_STATUSES, column("tls_status"), row.id),
    verifiedAt: (row.verified_at ?? row.updated_at).toISOString(),
  });
}

/**
 * Maps a membership row. A role or a membership or account status outside the CHECK lists throws
 * `UnexpectedPlatformValueError`; the timestamps become ISO strings.
 */
function toPlatformStaffMember(row: StaffMemberRow): PlatformStaffMember {
  const membership = (name: string) => `platform.tenant_memberships.${name}`;
  return Object.freeze({
    id: row.id,
    tenantId: row.tenant_id,
    accountId: row.account_id,
    role: oneOf(row.role, STAFF_ROLES, membership("role"), row.id),
    status: oneOf(row.status, MEMBERSHIP_STATUSES, membership("status"), row.id),
    lastActiveAt: row.last_active_at === null ? null : row.last_active_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    account: Object.freeze({
      email: row.email,
      fullName: row.full_name,
      locale: row.locale,
      timeZone: row.account_time_zone,
      mfaEnabled: row.mfa_enabled,
      status: oneOf(row.account_status, ACCOUNT_STATUSES, "platform.accounts.status", row.account_id),
      deletedAt: row.deleted_at === null ? null : row.deleted_at.toISOString(),
    }),
    tenantTimeZone: row.tenant_time_zone,
  });
}

function isOneOf<T extends string>(value: string, allowed: readonly T[]): value is T {
  return (allowed as readonly string[]).includes(value);
}

function oneOf<T extends string>(value: string, allowed: readonly T[], column: string, rowId: string): T {
  if (isOneOf(value, allowed)) {
    return value;
  }
  throw new UnexpectedPlatformValueError(column, rowId, value, allowed);
}
