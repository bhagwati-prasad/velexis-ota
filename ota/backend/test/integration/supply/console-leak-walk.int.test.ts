// OBE-158 (multi-supplier plan §4.3, §4.7, §4.8 and §9.3, plan key OS-16; ADR-0030 items 3, 6, 17 and 18; OADR-0019
// item 13): no console answer of session, shopping, bookings or supplier log names the supplier of a source Velexis
// supplies, walked with `consoleScopeLeaks` of test/support/json-walk.ts, against PostgreSQL 16, Redis 7, the Amadeus
// stub and the fake Stripe API.
//
// The tenant, alpha, is on a Velexis Amadeus source (the Velexis test Amadeus account, on the stub), written through
// X-075's builders (test/builders/platform-rows.ts; the lead's ruling S18) before the first request. The set-up is
// copied from customer-leak-walk.int.test.ts (OBE-157), whose set-up is file-local; that file is not changed. Its
// bookings are made as the storefront makes them: a customer with a secret key shops, checks out, pays by card on the
// fake Stripe API and completes (customer scope, not walked here).
//
// Two console callers walk every console operation of these areas (`otaOperations`, the tags of `WALKED_TAGS`), each on
// a booking of its own: a staff member signed in through the OTA admin (its service key and the staff token of a portal
// token; the service key calls console operations only, so the staff member shops through the console key with its
// staff token), and a secret key in console scope (`console:automation` and every permission, `X-Velexis-Scope:
// console`), whose session operations use the staff token a portal token gives it. In order: the session (signIn,
// refresh, me); shopping (search, its results, an offer, its upsell, the price, the priced offer, its extras and fare
// rules); the bookings (the list, the booking with and without `refresh` and with its fare rules, each payment of its
// Payments tab (`console.payments.get`), the open cases, the refusals of OBE-149 and OBE-152: the PNR lookup, the
// import and the retrieve) and the supplier log, then the booking's writes (a note, a patch, a resync, the issuance,
// the review closure and the cancellation) and the sign-out. These are the booking page's reads
// (ota/admin/src/app/(console)/bookings/[bookingId]/page.tsx, its header): console.bookings.get with and without
// `refresh`, console.payments.get, console.bookings.retrieve and console.auth.me. An operation of these areas that is
// neither walked nor on `NOT_WALKED` with its reason fails the test; a deferred one is on the list as deferred.
//
// Error answers of a supplier failure are walked too (step 4): an outage and a time-out of the search, a refusal of the
// pricing, and an outage of a booking read with `refresh`.
//
// Every answer matches the OTA document (`expectResponseToMatch`) and has no leak by `consoleScopeLeaks`. The supplier
// words are the supplier names, the tenant's office ids, the hosts of its source and the supplier record locators and
// order references of its bookings (`supplierWordsOf`, read after the journeys from the platform rows and the tenant's
// tables), as OBE-157's. The supplier's net amounts are the stub's own figures, the net totals the tenant stored for its
// offers, priced offers and bookings; the payment events' card fee is not one of them (OBE-219's neutral labels).
// While no Velexis price rule applies to the source (OBE-192), the OTA's cost price equals the supplier's net, so a net
// amount is allowed in the cost-price members only (`COST_PRICE_MEMBERS`; OBE-192's supply-net-leak.int.test.ts proves
// the case with a rule). The `amadeus` mapping of today's extras options was json-walk.ts's one allowance by schema
// path, shared with OBE-157's walk, until OBE-185 removed it (2026-12-12).
//
// Positive control: the same reads on alpha with its own Amadeus connection (X-055's helper `setAmadeusConnection`),
// after the walk, trip each kind of leak the check knows; and a made-up answer shows every kind at its pointer.
//
// The word list cannot see a stored Amadeus offer id (`"2"`), so each booking's `flightOfferId` values are compared with
// OBE-217's neutral numbering too (`offerIdLeaksOf`; the note of 2026-12-10's leak (a)).
//
// At the task's first stop in wave 84 (the owner's answer 6 of 2026-12-10) two cases failed: the console's booking
// answers carried the supplier's record locator and the stored Amadeus offer id, and the session answers listed the
// permissions `amadeus:read` and `amadeus:write` while the PNR tools' refusal named the feature `console.rawAmadeus`.
// The owner's answers of 2026-12-11 settle both: answer 7's fix (FIX-W84-CONSOLE) makes every console booking answer of
// a Velexis source pass the Velexis flag (the airline records only, OBE-217's neutral offer ids), and answer 8 names the
// three values contract identifiers, not leaks: `ALLOWED_IDENTIFIERS` allows exactly these three at exactly their places
// (the session's `/permissions/N`, the PNR tools' `/error/details/feature`), and any other supplier word still fails.
//
// 2026-12-13 (FIX-W85-CONSOLE, the owner's answer 2 of 2026-12-13, which applies answer 7's console rule to a customer's
// recent bookings): the walk covers the customers area too (`"Console customers"` in `WALKED_TAGS`): each caller lists
// the customers and opens its booking's customer (`console.customers.get`, whose `recentBookings` answered the
// supplier's order id and record locator of a Velexis booking until this fix). No allowance is added for it.
//
// Proposed (lead), made after the owner's go for wave 84 and named in the wave's report, where the owner may change it:
// the offer-id comparison, the 10 % markup that keeps selling amounts apart from the net, the `manual_review` ticketing
// policy that lets the staff's issuance succeed, the two callers and their bookings, the areas by tag with
// `console.payments.get` added as the booking page's read, the list `NOT_WALKED`, the refusals `EXPECTED_REFUSALS` and
// the provoked errors `PROVOKED_ANSWERS`, the supplier words, the net amounts (the stored net totals, the card fee left
// out) and the cost-price members `COST_PRICE_MEMBERS`.
// 2026-12-13: accepted with the owner's go for wave 85.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import { otaOperations, type OtaOperationId } from "@velexis/api-types/operations";
import { encryptValue, hashApiKey, sha256Hex, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
} from "@velexis/db";
import {
  createTestDatabase,
  expectResponseToMatch,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, stubScenario, type AmadeusStub } from "@velexis/testing/amadeus";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { recordKindOf } from "../../../src/bookings/record-locators";
import { redisKeys } from "../../../src/common/redis/redis.keys";
import { newId } from "../../../src/common/ids";
import { hashCustomerPassword } from "../../../src/identity/sign-in.service";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { ConnectionResolver } from "../../../src/supply/adapters/amadeus/connection-resolver";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import type { TenantTransaction } from "../../../src/tenancy/tenant-tx";
import { buildStripeConfirmation } from "../../builders/bookings";
import {
  buildContactInput,
  buildRemarkInput,
  buildTravelerInput,
  dateFromToday,
} from "../../builders/checkouts";
import { insertAmadeusAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { setAmadeusConnection, type AmadeusConnectionWriter } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { startFakeStripe, stripeEndpointModule, type FakeStripe } from "../../helpers/fake-stripe";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import { consoleScopeLeaks, type ConsoleLeak, type ConsoleLeakReason } from "../../support/json-walk";

/**
 * Cloning the template, hashing the test password (Argon2id), starting the stub, the fake Stripe API and the API's
 * graph: a few seconds alone, more on a busy CI runner. The bound only stops a start that hangs.
 */
const SETUP_TIMEOUT_MS = Math.max(OPENAPI_SETUP_TIMEOUT_MS, 90_000);
/**
 * The journeys: two bookings through the stub and the fake Stripe API, every console read and write of both callers
 * and the error answers: seconds locally; the bound allows for CI load and only stops a hook that hangs.
 */
const JOURNEYS_TIMEOUT_MS = 240_000;

/**
 * The tags of the OTA document's areas this walk covers: session, shopping, bookings and supplier log, and since
 * FIX-W85-CONSOLE the customers (a customer's recent bookings).
 */
const WALKED_TAGS: ReadonlySet<string> = new Set([
  "Console auth",
  "Flight search",
  "Flight offers",
  "Flight availability",
  "Flight pricing",
  "Console bookings",
  "Console supplier log",
  "Console customers",
]);

/** The console operations of those areas: every operation a console-scope caller may call there. */
const AREA_OPERATIONS: readonly OtaOperationId[] = otaOperations
  .filter(
    (operation) =>
      !operation.internal &&
      operation.scope !== "customer" &&
      operation.tags.some((tag) => WALKED_TAGS.has(tag)),
  )
  .map((operation) => operation.operationId);

/** The operations only console scope may call (`x-scope: console`). */
const CONSOLE_OPERATIONS: ReadonlySet<OtaOperationId> = new Set(
  otaOperations
    .filter((operation) => operation.scope === "console")
    .map((operation) => operation.operationId),
);

/** The reads of the booking page outside those areas: each payment of its Payments tab. */
const BOOKING_PAGE_READS: readonly OtaOperationId[] = ["consoleGetPayment"];

/** The operations of those areas the walk does not call, each with its reason. */
const NOT_WALKED: ReadonlyMap<OtaOperationId, string> = new Map<OtaOperationId, string>([
  ["searchFlightAvailabilities", "deferred"],
  ["consoleCreateBooking", "deferred"],
]);

/**
 * The walked operations that answer a refusal by design for a Velexis source, each with its status and code: walked as
 * they answer (the leak check and the contract hold for them as for every answer). Every other answer outside the
 * provoked errors is a success, so no walked operation passes by an error answer that carries less.
 */
const EXPECTED_REFUSALS: ReadonlyMap<OtaOperationId, readonly [number, string]> = new Map<
  OtaOperationId,
  readonly [number, string]
>([
  // OBE-149: the PNR lookup and the PNR import are Amadeus tools, refused without an own active Amadeus source.
  ["consoleFindBookingByRecordLocator", [403, "FEATURE_DISABLED"]],
  ["consoleImportBooking", [403, "FEATURE_DISABLED"]],
  // OBE-152: the verbatim order of a booking a Velexis source supplies.
  ["consoleRetrieveFlightOrder", [409, "BOOKING_NOT_MODIFIABLE"]],
  // OBE-099: the booking is not in Reconciliation review.
  ["consoleCloseBookingReview", [409, "CONFLICT"]],
]);

/** The status and error code of each provoked supplier error (step 4), in order. */
const PROVOKED_ANSWERS: ReadonlyArray<readonly [Provoked, number, string]> = [
  ["outage", 502, "SUPPLIER_ERROR"],
  ["time-out", 504, "SUPPLIER_TIMEOUT"],
  ["price refused", 409, "SOLD_OUT"],
  ["refresh outage", 502, "SUPPLIER_ERROR"],
];

/**
 * The cost-price members (step 2; ADR-0030 item 17, Annex A part 3): `netPrice` of `FlightOffer`, `PricedOffer` and
 * `AncillaryOption`, `ConsoleBookingSummary.net`, and `ConsoleBookingPricing` with `net`, `netBase`, `netTaxes`,
 * `netFees` and `netServices`. They answer the OTA's cost price; until a Velexis price rule applies to the source
 * (OBE-192), the cost price equals the supplier's net, so the supplier's net amount is allowed here and nowhere else.
 * OBE-192's supply-net-leak.int.test.ts proves the case with a rule.
 */
const COST_PRICE_MEMBERS: readonly string[] = [
  "netPrice",
  "net",
  "netBase",
  "netTaxes",
  "netFees",
  "netServices",
];

/** A contract identifier that holds a supplier word and is allowed at exactly one place (`ALLOWED_IDENTIFIERS`). */
interface AllowedIdentifier {
  /** The operations whose answer holds it. */
  readonly operations: readonly OtaOperationId[];
  /** The answer's status. */
  readonly status: number;
  /** The answer's error code, for an error answer. */
  readonly code?: string;
  /** The JSON pointer of the value in the answer. */
  readonly pointer: RegExp;
  /** The value itself, exactly. */
  readonly value: string;
}

/**
 * The owner's answer of 2026-12-11 (answer 8, asked by the lead after OBE-158 stopped): the session's permissions
 * `amadeus:read` and `amadeus:write` (`StaffPermission`, common/auth/roles.ts) and the feature name `console.rawAmadeus`
 * in the PNR tools' `403 FEATURE_DISABLED` (`AMADEUS_TOOLS_FEATURE`, console/amadeus-tools.guard.ts) are contract
 * identifiers, not leaks. These three values, and only at these places, are allowed; any other supplier word still
 * fails, these values anywhere else too. No contract change.
 */
const ALLOWED_IDENTIFIERS: readonly AllowedIdentifier[] = [
  ...["amadeus:read", "amadeus:write"].map((value): AllowedIdentifier => ({
    operations: ["consoleSignIn", "consoleRefreshSession", "consoleGetMe"],
    status: 200,
    pointer: /^\/permissions\/\d+$/,
    value,
  })),
  {
    operations: ["consoleFindBookingByRecordLocator", "consoleImportBooking"],
    status: 403,
    code: "FEATURE_DISABLED",
    pointer: /^\/error\/details\/feature$/,
    value: "console.rawAmadeus",
  },
];

/** The value at a JSON pointer of `value` (RFC 6901), or `undefined`. */
function valueAtPointer(value: unknown, pointer: string): unknown {
  let current = value;
  for (const segment of pointer.split("/").slice(1)) {
    if (typeof current !== "object" || current === null) {
      return undefined;
    }
    const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/**
 * Whether `leak` of the answer `body` of `operationId` with `status` is one of `ALLOWED_IDENTIFIERS`: a supplier word
 * that is exactly an allowed value, at its pointer, in an answer of its operations, status and code.
 */
function isAllowedIdentifier(
  operationId: OtaOperationId,
  status: number,
  body: unknown,
  leak: ConsoleLeak,
): boolean {
  if (leak.reason !== "supplier_word") {
    return false;
  }
  const found = valueAtPointer(body, leak.pointer);
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  return ALLOWED_IDENTIFIERS.some(
    (allowed) =>
      allowed.operations.includes(operationId) &&
      allowed.status === status &&
      (allowed.code === undefined || allowed.code === code) &&
      allowed.pointer.test(leak.pointer) &&
      found === allowed.value,
  );
}

/** The client's timeout of Flight Offers Search here, so the stub's `timeout` scenario (30 s) is a 1 s time-out. */
const SEARCH_TIMEOUT_MS = 1_000;

/** The Amadeus client's limits of this file: buckets for the whole file, and the short search time-out. */
const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  timeoutMs: Object.freeze({
    ...DEFAULT_AMADEUS_LIMITS.timeoutMs,
    getFlightOffers: SEARCH_TIMEOUT_MS,
    searchFlightOffers: SEARCH_TIMEOUT_MS,
  }),
  credentialBucket: Object.freeze({ ratePerSecond: 20, burst: 500 }),
  tenantBucket: Object.freeze({ ratePerSecond: 5, burst: 500 }),
});

/** A global module that provides LIMITS to the API's Amadeus client and rate limiter. */
function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class ConsoleLeakWalkLimitsModule {}
  return {
    module: ConsoleLeakWalkLimitsModule,
    providers: [{ provide: AMADEUS_LIMITS, useValue: LIMITS }],
    exports: [AMADEUS_LIMITS],
    global: true,
  };
}

const FLIGHT_DATE = dateFromToday(60);
const LAST_TICKETING_DATE = dateFromToday(30);
const TERMS_VERSION = "2026-09-01";
const PRIVACY_VERSION = "2026-08-15";

/** The password of every inserted customer, made up for this run, and its Argon2id hash (made once). */
const PASSWORD = `Fjord-${randomBytes(9).toString("base64url")}`;
let passwordHash = "";

/** The Velexis account's Stripe test keys of this run: Stripe's shapes, random, never a real key. */
const STRIPE_SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
const STRIPE_PUBLISHABLE_KEY = `pk_test_${randomBytes(20).toString("hex")}`;

/** Test data only: Visa's documented test PAN, its BIN for the payment's card hint. */
const TEST_PAN = "4111111111111111";

const quietPoolLogger = { error: (): void => undefined };

/** The console callers: a staff member through the OTA admin, and a secret key in console scope. */
type Mode = "staff" | "key";
const MODES: readonly Mode[] = ["staff", "key"];

/** The tenant on the Velexis Amadeus source. */
const alpha = {
  name: "alpha",
  schema: "tenant_alpha",
  id: "",
  office: "",
  /** A secret key for the customers' checkouts (customer scope). */
  sk: "",
  /** A secret key with `console:automation` and every permission (console scope). */
  consoleKey: "",
  /** The staff member's platform account and membership. */
  accountId: "",
  staffId: "",
};

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let stripe: FakeStripe;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
let amadeusAccountId: string;
let ownCredentials: { readonly clientId: string; readonly clientSecret: string };

const inTenant = <T>(fn: (trx: TenantTransaction) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, alpha.schema, fn);

// ---- What the walk read --------------------------------------------------------------------------------------------

/** One console answer, with who asked and in which step. */
interface Walked {
  readonly mode: Mode;
  readonly step: string;
  readonly operationId: OtaOperationId;
  readonly res: Response;
}

/** Every console answer of the walk, in order. */
const walked: Walked[] = [];
/** Every console answer of the positive control (alpha on its own connection). */
const control: Walked[] = [];

/** The supplier errors step 4 provokes. */
type Provoked = "outage" | "time-out" | "price refused" | "refresh outage";
/** Each provoked error's answer, by caller, in order (also in `walked`). */
const provoked: Array<{ readonly mode: Mode; readonly kind: Provoked; readonly res: Response }> = [];

// ---- Platform rows -------------------------------------------------------------------------------------------------

/** Inserts the Velexis test Amadeus account with `secret` encrypted as the platform encrypts it. */
async function insertAmadeusAccount(clientId: string, secret: string): Promise<string> {
  const id = newId("ama");
  const { ciphertext, kekId } = await encryptValue(secret, {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${id}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id,
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: clientId,
    client_secret_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
  });
  return id;
}

/** Issues a secret test key of alpha as the platform does, with `scopes` (none: a customer-scope key). */
async function issueKey(scopes: readonly string[]): Promise<string> {
  const key = newApiKey("sk");
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: alpha.id,
      name: scopes.length === 0 ? "Server (test)" : "Console automation (test)",
      kind: "secret",
      environment: "test",
      prefix: key.slice(0, 14),
      key_hash: hashApiKey(key, testApiCredentials().pepper),
      last4: key.slice(-4),
      ...(scopes.length === 0 ? {} : { scopes: [...scopes] }),
    })
    .execute();
  return key;
}

/**
 * Alpha's platform rows (the tenant, its connection on the Velexis Amadeus account, Stripe, keys, its owner staff
 * member) and its seeded settings.
 */
async function insertTenant(): Promise<void> {
  alpha.id = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({
      id: alpha.id,
      key: alpha.name,
      name: "alpha Travel",
      status: "active",
      plan_code: "early_access",
    })
    .execute();
  alpha.office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: alpha.id,
    environment: "test",
    credential_source: "velexis",
    amadeus_account_id: amadeusAccountId,
    office_ids: [alpha.office],
    default_office_id: alpha.office,
    queuing_office_id: alpha.office,
    owner_office_id: alpha.office,
    status: "active",
  });
  await migrator
    .insertInto("platform.payment_provider_connections")
    .values({
      id: newId("ppc"),
      tenant_id: alpha.id,
      provider: "stripe",
      environment: "test",
      account_mode: "velexis",
      capture_mode: "manual",
      is_default: true,
      status: "active",
      statement_descriptor_suffix: "ALPHA TRAVEL",
    })
    .execute();
  alpha.sk = await issueKey([]);
  alpha.consoleKey = await issueKey([
    "console:automation",
    "bookings:read",
    "bookings:write",
    "bookings:issue",
    "bookings:cancel",
    "customers:read",
    "queues:read",
    "supplier_requests:read",
    "amadeus:read",
    "settings:read",
    "payments:read",
  ]);
  alpha.accountId = newId("acc");
  await migrator
    .insertInto("platform.accounts")
    .values({
      id: alpha.accountId,
      email: `staff.${randomBytes(4).toString("hex")}@example.com`,
      full_name: "Maria Lopez",
      status: "active",
      email_verified_at: new Date(),
      locale: "en-GB",
      time_zone: "Europe/Paris",
      mfa_enabled: true,
    })
    .execute();
  alpha.staffId = newId("stf");
  await migrator
    .insertInto("platform.tenant_memberships")
    .values({
      id: alpha.staffId,
      tenant_id: alpha.id,
      account_id: alpha.accountId,
      role: "owner",
      status: "active",
    })
    .execute();
  await inTenant(async (trx) => {
    await seedStorefrontSettings(trx, { name: "alpha Travel", defaultCurrency: "EUR", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
    // A 10 % markup over the default rule, so that no selling amount equals the supplier's net (step 2's check).
    await trx
      .insertInto("markup_rules")
      .values({
        id: newId("mkr"),
        name: "Ten percent",
        scope: JSON.stringify({}),
        calculation: "percentage",
        percentage: "10",
        priority: 10,
        stackable: false,
        is_default: false,
        is_active: true,
      })
      .execute();
    await trx
      .updateTable("storefront_settings")
      // The staff issue the tickets (console.bookings.issue), so the issuance is walked as a success.
      .set({
        terms_version: TERMS_VERSION,
        privacy_version: PRIVACY_VERSION,
        ticketing_policy: "manual_review",
      })
      .execute();
  });
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Stores a portal token for alpha's staff member as the platform's API does (PADR-0007 item 1). */
async function portalToken(): Promise<string> {
  const token = `ptk_${Array.from({ length: 43 }, () => BASE62.charAt(randomInt(BASE62.length))).join("")}`;
  const value = JSON.stringify({
    v: 1,
    accountId: alpha.accountId,
    tenantId: alpha.id,
    membershipId: alpha.staffId,
    role: "owner",
    mfa: true,
    issuedAt: new Date().toISOString(),
    requestId: randomUUID(),
  });
  await redis.client.set(redisKeys.portalToken(sha256Hex(token)).key, value, "EX", 60, "NX");
  return token;
}

// ---- Callers -------------------------------------------------------------------------------------------------------

type Method = "get" | "post" | "put" | "patch";

let ipCounter = 0;
const newIp = (): string => {
  ipCounter += 1;
  return `198.51.100.${String((ipCounter % 250) + 1)}`;
};

/** A required value of an answer; throws with the step's status and body when it is missing. */
function required(res: Response, operationId: OtaOperationId, value: unknown): string {
  if (typeof value !== "string" || value === "") {
    throw new Error(
      `${operationId} answered ${String(res.status)}: ${JSON.stringify(res.body).slice(0, 600)}`,
    );
  }
  return value;
}

/** One console caller: the OTA admin's staff member, or the console key (see the file header). */
class ConsoleCaller {
  readonly ip = newIp();
  readonly userAgent = `Mozilla/5.0 (console leak walk ${randomBytes(3).toString("hex")})`;
  /** The staff token (the staff member, and the key's session operations). */
  accessToken: string | undefined;
  refreshToken: string | undefined;
  /** Where the answers go: the walk or the positive control. */
  sink: Walked[] = walked;
  step = "journey";

  constructor(readonly mode: Mode) {}

  /**
   * The headers of a request of `operationId`; `session` sends the key's staff token too (its session operations). The
   * OTA admin's service key calls console operations only (`service_console_only`), so the staff member shops through
   * the console key with its staff token, in console scope.
   */
  headers(operationId: OtaOperationId, session = false): Record<string, string> {
    const user = { "X-Velexis-End-User-IP": this.ip, "X-Velexis-End-User-Agent": this.userAgent };
    const staff = this.mode === "staff";
    const bearer =
      this.accessToken !== undefined && (staff || session)
        ? { Authorization: `Bearer ${this.accessToken}` }
        : {};
    if (staff && CONSOLE_OPERATIONS.has(operationId)) {
      return {
        "X-Api-Key": testApiCredentials().serviceKey,
        "X-Velexis-Environment": "test",
        ...user,
        ...bearer,
      };
    }
    return { "X-Api-Key": alpha.consoleKey, "X-Velexis-Scope": "console", ...user, ...bearer };
  }

  /** Sends one request of `operationId` and records its answer. */
  async call(
    operationId: OtaOperationId,
    method: Method,
    path: string,
    body?: unknown,
    headers: Readonly<Record<string, string>> = {},
    session = false,
  ): Promise<Response> {
    const sent = request(api.server)
      [method](path)
      .set({
        ...this.headers(operationId, session),
        ...(method === "post" ? { "Idempotency-Key": randomUUID() } : {}),
        ...headers,
      });
    const res = method === "get" ? await sent : await sent.send((body ?? {}) as object);
    this.sink.push({ mode: this.mode, step: this.step, operationId, res });
    return res;
  }

  /** The session: sign-in with a portal token, refresh, me (console.auth). */
  async signIn(): Promise<void> {
    const signedIn = await this.call(
      "consoleSignIn",
      "post",
      "/v1/console/auth/sign-in",
      { grantType: "portal_token", portalToken: await portalToken() },
      {},
      true,
    );
    const session = (signedIn.body as { session?: { accessToken?: string; refreshToken?: string } }).session;
    this.accessToken = required(signedIn, "consoleSignIn", session?.accessToken);
    this.refreshToken = required(signedIn, "consoleSignIn", session?.refreshToken);
    const refreshed = await this.call(
      "consoleRefreshSession",
      "post",
      "/v1/console/auth/refresh",
      { refreshToken: this.refreshToken },
      {},
      true,
    );
    const rotated = (refreshed.body as { session?: { accessToken?: string; refreshToken?: string } }).session;
    this.accessToken = required(refreshed, "consoleRefreshSession", rotated?.accessToken);
    this.refreshToken = required(refreshed, "consoleRefreshSession", rotated?.refreshToken);
    await this.me();
  }

  async me(): Promise<Response> {
    return await this.call("consoleGetMe", "get", "/v1/console/auth/me", undefined, {}, true);
  }

  async signOut(): Promise<void> {
    await this.call("consoleSignOut", "post", "/v1/console/auth/sign-out", {}, {}, true);
  }
}

/** The amount in minor units of a decimal string. */
const minorUnits = (amount: string): number => Math.round(Number(amount) * 100);

// ---- The customer's booking (customer scope, not walked) -----------------------------------------------------------

/** Inserts an active, verified customer of alpha with a password identity (PASSWORD); its address. */
async function insertCustomer(label: string): Promise<string> {
  const id = newId("cus");
  const email = `${label}-${randomBytes(4).toString("hex")}@example.com`;
  await inTenant(async (trx) => {
    await trx
      .insertInto("customers")
      .values({
        id,
        email,
        status: "active",
        first_name: "Anna",
        last_name: "Sample",
        email_verified_at: new Date(),
      })
      .execute();
    await trx
      .insertInto("customer_identities")
      .values({
        id: newId("cid"),
        customer_id: id,
        provider: "password",
        provider_subject: email,
        password_hash: passwordHash,
        email,
        email_verified_at: new Date(),
      })
      .execute();
  });
  return email;
}

let searchCount = 0;

/** A one-way search Madrid → Paris Orly for one adult, each on a day of its own. */
function searchBody(): Record<string, unknown> {
  searchCount += 1;
  return {
    mode: "simple",
    originLocationCode: "MAD",
    destinationLocationCode: "ORY",
    departureDate: dateFromToday(60 + searchCount),
    adults: 1,
    resultOptions: { view: "full" },
  };
}

/** The stub's offer 2 of `searchId`, its flight moved to FLIGHT_DATE as a priced offer must still be sellable. */
async function bookableOffer(searchId: string): Promise<string> {
  return await inTenant(async (trx) => {
    await trx
      .updateTable("flight_offers")
      .set({
        payload: sql`jsonb_set(jsonb_set(jsonb_set(payload,
          '{itineraries,0,segments,0,departure,at}', to_jsonb(${`${FLIGHT_DATE}T07:15:00`}::text)),
          '{itineraries,0,segments,0,arrival,at}', to_jsonb(${`${FLIGHT_DATE}T09:20:00`}::text)),
          '{lastTicketingDate}', to_jsonb(${LAST_TICKETING_DATE}::text))`,
        last_ticketing_date: LAST_TICKETING_DATE,
      })
      .where("search_id", "=", searchId)
      .execute();
    const row = await trx
      .selectFrom("flight_offers")
      .select("id")
      .where("search_id", "=", searchId)
      .where("amadeus_offer_id", "=", "2")
      .executeTakeFirstOrThrow();
    return row.id;
  });
}

/** What a customer's booking left: the ids the console's steps need. */
interface Booked {
  readonly bookingId: string;
  readonly paymentId: string;
}

/** A customer's whole checkout with a secret key (customer scope): search, price, checkout, card payment, completion. */
async function customerBooking(label: string): Promise<Booked> {
  const email = await insertCustomer(label);
  const ip = newIp();
  const base = {
    "X-Api-Key": alpha.sk,
    "X-Velexis-End-User-IP": ip,
    "X-Velexis-End-User-Agent": "Mozilla/5.0 (console leak walk customer)",
  };
  let token = "";
  const send = async (operationId: OtaOperationId, method: Method, path: string, body?: unknown) => {
    const sent = request(api.server)
      [method](path)
      .set({
        ...base,
        ...(token === "" ? {} : { Authorization: `Bearer ${token}` }),
        ...(method === "post" ? { "Idempotency-Key": randomUUID() } : {}),
      });
    const res = method === "get" ? await sent : await sent.send((body ?? {}) as object);
    if (res.status >= 300) {
      throw new Error(
        `${operationId} answered ${String(res.status)}: ${JSON.stringify(res.body).slice(0, 600)}`,
      );
    }
    return res;
  };
  const signedIn = await send("signIn" as OtaOperationId, "post", "/v1/auth/sign-in", {
    email,
    password: PASSWORD,
  });
  token = required(
    signedIn,
    "signIn" as OtaOperationId,
    (signedIn.body as { session?: { accessToken?: string } }).session?.accessToken,
  );
  const searched = await send("createFlightSearch", "post", "/v1/flight-searches", searchBody());
  const offerId = await bookableOffer(
    required(searched, "createFlightSearch", (searched.body as { id?: unknown }).id),
  );
  const priced = await send("priceFlightOffers", "post", "/v1/priced-offers", { offerIds: [offerId] });
  const pricedOfferId = required(priced, "priceFlightOffers", (priced.body as { id?: unknown }).id);
  const created = await send("createCheckout", "post", "/v1/checkouts", { pricedOfferId });
  const checkout = `/v1/checkouts/${required(created, "createCheckout", (created.body as { id?: unknown }).id)}`;
  await send("setCheckoutTravelers", "put", `${checkout}/travelers`, { travelers: [buildTravelerInput()] });
  await send("setCheckoutContacts", "put", `${checkout}/contacts`, { contacts: [buildContactInput()] });
  await send("setCheckoutRemarks", "put", `${checkout}/remarks`, { remarks: [buildRemarkInput()] });
  const paid = await send("createCheckoutPayment", "post", `${checkout}/payments`, {
    method: "card",
    termsAccepted: true,
  });
  const payment = paid.body as {
    id?: string;
    amount?: { amount: string };
    providerPaymentId?: string | null;
  };
  const paymentId = required(paid, "createCheckoutPayment", payment.id);
  // The card hint can change the total (a card fee): the payment's amount is read after it.
  const hinted = await send("updatePayment", "patch", `/v1/payments/${paymentId}`, {
    card: { brand: "VISA", bin: TEST_PAN.slice(0, 6) },
  });
  const amount =
    (hinted.body as { amount?: { amount?: string } }).amount?.amount ?? payment.amount?.amount ?? "0";
  stripe.update(payment.providerPaymentId ?? "", buildStripeConfirmation(minorUnits(amount)));
  const completed = await send("completeCheckout", "post", `${checkout}/complete`, {});
  const booking = (completed.body as { booking?: { id?: string } }).booking;
  return { bookingId: required(completed, "completeCheckout", booking?.id), paymentId };
}

// ---- The console's journeys ----------------------------------------------------------------------------------------

/** Shopping in console scope: search, results, offer, upsell, price, the priced offer, its extras and fare rules. */
async function shop(caller: ConsoleCaller): Promise<{ offerId: string }> {
  const searched = await caller.call("createFlightSearch", "post", "/v1/flight-searches", searchBody());
  const searchId = required(searched, "createFlightSearch", (searched.body as { id?: unknown }).id);
  const offerId = await bookableOffer(searchId);
  await caller.call("getFlightSearch", "get", `/v1/flight-searches/${searchId}`);
  await caller.call("listFlightSearchResults", "get", `/v1/flight-searches/${searchId}/offers?view=full`);
  await caller.call("getFlightOffer", "get", `/v1/flight-offers/${offerId}`);
  await caller.call("upsellFlightOffer", "post", `/v1/flight-offers/${offerId}/upsells`, {});
  const priced = await caller.call("priceFlightOffers", "post", "/v1/priced-offers", { offerIds: [offerId] });
  const pricedOfferId = required(priced, "priceFlightOffers", (priced.body as { id?: unknown }).id);
  await caller.call("getPricedOffer", "get", `/v1/priced-offers/${pricedOfferId}`);
  await caller.call("getPricedOfferAncillaries", "get", `/v1/priced-offers/${pricedOfferId}/ancillaries`);
  await caller.call("getPricedOfferFareRules", "get", `/v1/priced-offers/${pricedOfferId}/fare-rules`);
  return { offerId };
}

/**
 * The booking page's reads, the bookings area's other reads, the customers (FIX-W85-CONSOLE) and the supplier log, as
 * `caller`.
 */
async function bookingReads(caller: ConsoleCaller, booked: Booked): Promise<void> {
  const booking = `/v1/console/bookings/${booked.bookingId}`;
  await caller.call("consoleListBookings", "get", "/v1/console/bookings?limit=50");
  const opened = await caller.call("consoleGetBooking", "get", booking);
  await caller.call("consoleGetBooking", "get", `${booking}?refresh=true`);
  await caller.call("consoleGetBooking", "get", `${booking}?fareRules=refunds`);
  const payments = (opened.body as { payments?: Array<{ id?: unknown }> }).payments ?? [];
  const paymentIds = new Set([booked.paymentId, ...payments.map((payment) => String(payment.id))]);
  for (const paymentId of paymentIds) {
    await caller.call("consoleGetPayment", "get", `/v1/console/payments/${paymentId}`);
  }
  await caller.call("consoleRetrieveFlightOrder", "get", `${booking}/amadeus-order?updateSnapshot=false`);
  const locator =
    (opened.body as { recordLocator?: unknown }).recordLocator ??
    randomBytes(3).toString("hex").toUpperCase();
  await caller.call(
    "consoleFindBookingByRecordLocator",
    "get",
    `/v1/console/bookings/by-record-locator?recordLocator=${String(locator)}`,
  );
  await caller.call("consoleImportBooking", "post", "/v1/console/bookings/imports", {
    reference: String(locator),
  });
  await caller.call("consoleListOpenCases", "get", "/v1/console/open-cases");
  // FIX-W85-CONSOLE: the customers area, the booking's customer with its recent bookings.
  await caller.call("consoleListCustomers", "get", "/v1/console/customers?limit=50");
  const customerId = (opened.body as { customer?: { id?: unknown } | null }).customer?.id;
  await caller.call(
    "consoleGetCustomer",
    "get",
    `/v1/console/customers/${required(opened, "consoleGetBooking", customerId)}`,
  );
  await caller.call("consoleListSupplierRequests", "get", "/v1/console/supplier-requests?limit=50");
  await caller.call(
    "consoleListSupplierRequests",
    "get",
    `/v1/console/supplier-requests?bookingId=${booked.bookingId}`,
  );
  await caller.me();
}

/**
 * Moves the last synchronisation of `bookingId` two minutes back, as if staff came back to the booking a while later:
 * the one order read per booking and minute is not throttled then.
 */
async function aWhileLater(bookingId: string): Promise<void> {
  const before = new Date(Date.now() - 2 * 60_000);
  await inTenant((trx) =>
    trx
      .updateTable("bookings")
      .set({ last_synced_at: before, sync_claimed_at: null })
      .where("id", "=", bookingId)
      .execute(),
  );
}

/** The current ETag of the booking, read again (not walked: the walked reads are above). */
async function etagOf(caller: ConsoleCaller, bookingId: string): Promise<string> {
  const res = await request(api.server)
    .get(`/v1/console/bookings/${bookingId}`)
    .set(caller.headers("consoleGetBooking"));
  return typeof res.headers["etag"] === "string" ? res.headers["etag"] : '"1"';
}

/** The booking's writes as `caller`, the cancellation last. */
async function bookingWrites(caller: ConsoleCaller, booked: Booked): Promise<void> {
  const booking = `/v1/console/bookings/${booked.bookingId}`;
  await caller.call("consoleAddBookingNote", "post", `${booking}/notes`, {
    text: "Called the traveller about the seat request.",
  });
  await caller.call(
    "consolePatchBooking",
    "patch",
    booking,
    {
      contacts: [
        {
          addresseeName: { firstName: "TESTA", lastName: "SAMPLE" },
          purpose: "STANDARD",
          emailAddress: "new-phone@example.com",
          phones: [{ deviceType: "MOBILE", countryCallingCode: "46", number: "709876543" }],
          language: "en",
        },
      ],
      reason: "The traveller's new phone number.",
    },
    { "If-Match": await etagOf(caller, booked.bookingId) },
  );
  await aWhileLater(booked.bookingId);
  await caller.call("consoleResyncBooking", "post", `${booking}/resync`, {});
  await caller.call(
    "consoleIssueBooking",
    "post",
    `${booking}/issuance`,
    { reason: "Issued at the traveller's request." },
    { "If-Match": await etagOf(caller, booked.bookingId) },
  );
  await caller.call(
    "consoleCloseBookingReview",
    "post",
    `${booking}/review-closure`,
    { outcome: "not_booked", note: "Looked for the order." },
    { "If-Match": await etagOf(caller, booked.bookingId) },
  );
  await caller.call("consoleGetBooking", "get", booking);
  await caller.call(
    "consoleCancelBooking",
    "post",
    `${booking}/cancellation`,
    { reasonCode: "customer_request", reason: "The traveller cancelled." },
    { "If-Match": await etagOf(caller, booked.bookingId) },
  );
  await caller.call("consoleGetBooking", "get", booking);
}

/** The error answers of a supplier failure (step 4) as `caller`. */
async function errorAnswers(caller: ConsoleCaller, booked: Booked): Promise<void> {
  caller.step = "errors";
  const answered = (kind: Provoked, res: Response): void => {
    provoked.push({ mode: caller.mode, kind, res });
  };
  answered(
    "outage",
    await caller.call(
      "createFlightSearch",
      "post",
      "/v1/flight-searches",
      searchBody(),
      stubScenario("server-error"),
    ),
  );
  answered(
    "time-out",
    await caller.call(
      "createFlightSearch",
      "post",
      "/v1/flight-searches",
      searchBody(),
      stubScenario("timeout"),
    ),
  );
  const { offerId } = await shop(caller);
  answered(
    "price refused",
    await caller.call(
      "priceFlightOffers",
      "post",
      "/v1/priced-offers",
      { offerIds: [offerId] },
      stubScenario("sold-out"),
    ),
  );
  await aWhileLater(booked.bookingId);
  answered(
    "refresh outage",
    await caller.call(
      "consoleGetBooking",
      "get",
      `/v1/console/bookings/${booked.bookingId}?refresh=true`,
      undefined,
      stubScenario("server-error"),
    ),
  );
  caller.step = "journey";
}

/** Every console journey of `mode` on a booking of its own. */
async function journey(mode: Mode): Promise<void> {
  const booked = await customerBooking(`walk-${mode}`);
  const caller = new ConsoleCaller(mode);
  await caller.signIn();
  await shop(caller);
  await bookingReads(caller, booked);
  await errorAnswers(caller, booked);
  await bookingWrites(caller, booked);
  await caller.signOut();
}

// ---- The supplier words and net amounts ----------------------------------------------------------------------------

/**
 * The supplier words of alpha (see the file header): the supplier names (ids and names of `platform.suppliers`), its
 * office ids, the hosts of its source (the Amadeus account's, the stub's), and the supplier record locators and order
 * references of its bookings.
 */
async function supplierWordsOf(): Promise<string[]> {
  const suppliers = await migrator.selectFrom("platform.suppliers").select(["id", "name"]).execute();
  const offices = await migrator
    .selectFrom("platform.supplier_connections")
    .select("office_ids")
    .where("tenant_id", "=", alpha.id)
    .execute();
  const locators = await inTenant(async (trx) => {
    const records = await trx
      .selectFrom("booking_associated_records")
      .innerJoin("bookings", "bookings.id", "booking_associated_records.booking_id")
      .select([
        "booking_associated_records.reference",
        "booking_associated_records.origin_system_code",
        "booking_associated_records.is_primary",
        "bookings.record_locator",
        "bookings.origin_system_code as booking_system",
      ])
      .execute();
    const orders = await trx
      .selectFrom("bookings")
      .select(["amadeus_order_id", "supplier_order_ref"])
      .execute();
    return [
      ...records
        .filter(
          (record) =>
            recordKindOf(
              { recordLocator: record.record_locator, originSystemCode: record.booking_system },
              {
                reference: record.reference,
                originSystemCode: record.origin_system_code,
                isPrimary: record.is_primary,
              },
            ) === "supplier",
        )
        .map((record) => record.reference),
      ...orders.flatMap((order) => [order.amadeus_order_id, order.supplier_order_ref]),
    ];
  });
  return [
    ...suppliers.flatMap((supplier) => [supplier.id, supplier.name]),
    ...offices.flatMap((row) => row.office_ids ?? []),
    new URL(stub.url).host,
    "test.travel.api.amadeus.com",
    ...locators.filter((value): value is string => typeof value === "string" && value.length >= 3),
  ];
}

/** The supplier's net amounts: the net totals alpha stored for its offers, priced offers and bookings (step 2). */
async function netAmountsOf(): Promise<string[]> {
  return await inTenant(async (trx) => {
    const offers = await trx.selectFrom("flight_offers").select("net_total").execute();
    const priced = await trx.selectFrom("priced_offers").select("net_total").execute();
    const bookings = await trx.selectFrom("bookings").select("net_amount").execute();
    return [
      ...new Set(
        [
          ...offers.map((row) => row.net_total),
          ...priced.map((row) => row.net_total),
          ...bookings.map((row) => row.net_amount),
        ].filter((value): value is string => typeof value === "string"),
      ),
    ];
  });
}

/** The body of an answer as the walk reads it: JSON as parsed, any other body as its text. */
function bodyOf(res: Response): unknown {
  return typeof res.text === "string" &&
    (res.body === undefined || Object.keys(res.body as object).length === 0)
    ? res.text
    : res.body;
}

// ---- Set-up --------------------------------------------------------------------------------------------------------

beforeAll(async () => {
  preloadOpenApiDocument();
  [db, redis, keys, stripe, passwordHash] = await Promise.all([
    createTestDatabase(),
    useRedis(),
    testKeyProvider(),
    startFakeStripe(),
    hashCustomerPassword(PASSWORD),
  ]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: quietPoolLogger,
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: quietPoolLogger,
    max: 3,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  const clientId = `velexis-test-${randomBytes(4).toString("hex")}`;
  const clientSecret = randomBytes(24).toString("base64url");
  ownCredentials = { clientId, clientSecret };
  // Every platform row is written before the first request (as OBE-157's walk: the lead's note of 2026-12-03).
  amadeusAccountId = await insertAmadeusAccount(clientId, clientSecret);
  await insertTenant();
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret } });
  api = await createTestApp({
    database: db,
    redis,
    imports: [stripeEndpointModule(stripe.endpoint), amadeusLimitsModule()],
    env: {
      AMADEUS_BASE_URL_TEST: stub.url,
      STRIPE_SECRET_KEY_TEST: STRIPE_SECRET_KEY,
      STRIPE_PUBLISHABLE_KEY_TEST: STRIPE_PUBLISHABLE_KEY,
    },
  });
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await stub?.stop();
  await stripe?.close();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

// ---- The walk ------------------------------------------------------------------------------------------------------

interface Facts {
  words: string[];
  netAmounts: string[];
}

/**
 * The offer ids of a booking that are not OBE-217's neutral numbering (ADR-0030 Annex A rule 3.5): for a Velexis source
 * `BookingSegment.flightOfferId` and `BookingRecordLocator.flightOfferId` answer the 1-based position of the offer in the
 * order, the offers numbered in the order their ids first appear in the segments. The word list cannot see a stored
 * Amadeus offer id (`"2"`): this compares each value with its position instead. `[pointer, answered, position]`.
 */
function offerIdLeaksOf(booking: unknown, at = ""): Array<[string, unknown, string | null]> {
  if (typeof booking !== "object" || booking === null) {
    return [];
  }
  const body = booking as {
    itineraries?: Array<{ segments?: Array<{ flightOfferId?: unknown }> }>;
    recordLocators?: Array<{ flightOfferId?: unknown }>;
  };
  const positions = new Map<unknown, string>();
  const segments = (body.itineraries ?? []).flatMap((itinerary, i) =>
    (itinerary.segments ?? []).map((segment, s) => ({
      pointer: `${at}/itineraries/${String(i)}/segments/${String(s)}/flightOfferId`,
      value: segment.flightOfferId,
    })),
  );
  // The stored ids in the order they first appear: an answer of the neutral numbering is its own position.
  for (const { value } of segments) {
    if (!positions.has(value)) {
      positions.set(value, String(positions.size + 1));
    }
  }
  const records = (body.recordLocators ?? []).map((record, r) => ({
    pointer: `${at}/recordLocators/${String(r)}/flightOfferId`,
    value: record.flightOfferId,
  }));
  const expected = (value: unknown): string | null =>
    value === null || value === undefined ? null : (positions.get(value) ?? null);
  return [...segments, ...records]
    .filter(({ value }) => value !== null && value !== undefined && value !== expected(value))
    .map(({ pointer, value }): [string, unknown, string | null] => [pointer, value, expected(value)]);
}

/** The booking an answer holds: the booking itself, or `booking` of a resync's answer. */
function bookingIn(answer: Walked): unknown {
  const body = answer.res.body as { booking?: unknown; itineraries?: unknown } | undefined;
  return body?.itineraries !== undefined ? body : body?.booking;
}

/**
 * `[mode step operation status, leaks]` of every answer of `answers` that leaks by `consoleScopeLeaks`, the allowed
 * identifiers of the owner's answer of 2026-12-11 (`ALLOWED_IDENTIFIERS`) left out.
 */
function leaksOf(answers: readonly Walked[], facts: Facts): Array<[string, ConsoleLeak[]]> {
  return answers
    .map((answer): [string, ConsoleLeak[]] => {
      const body = bodyOf(answer.res);
      return [
        `${answer.mode} ${answer.step} ${answer.operationId} ${String(answer.res.status)}`,
        consoleScopeLeaks(body, {
          supplierWords: facts.words,
          netAmounts: facts.netAmounts,
          costPriceMembers: COST_PRICE_MEMBERS,
        }).filter((leak) => !isAllowedIdentifier(answer.operationId, answer.res.status, body, leak)),
      ];
    })
    .filter(([, leaks]) => leaks.length > 0);
}

const facts: Facts = { words: [], netAmounts: [] };

describe("the console answers of a source Velexis supplies [OBE-158]", () => {
  beforeAll(async () => {
    for (const mode of MODES) {
      await journey(mode);
    }
    facts.words = await supplierWordsOf();
    facts.netAmounts = await netAmountsOf();
  }, JOURNEYS_TIMEOUT_MS);

  it("walks every console operation of session, shopping, bookings and supplier log, or names why not [OBE-158 step 3]", () => {
    for (const mode of MODES) {
      const own = new Set(
        walked.filter((answer) => answer.mode === mode).map((answer) => answer.operationId),
      );
      const missing = [...AREA_OPERATIONS, ...BOOKING_PAGE_READS].filter(
        (operationId) => !own.has(operationId) && !NOT_WALKED.has(operationId),
      );
      expect([mode, missing]).toEqual([mode, []]);
    }
    for (const [operationId, reason] of NOT_WALKED) {
      expect(AREA_OPERATIONS).toContain(operationId);
      const operation = otaOperations.find((entry) => entry.operationId === operationId);
      if (reason === "deferred") {
        expect([operationId, operation?.milestone]).toEqual([operationId, "deferred"]);
      }
    }
  });

  it("answers as the OTA document says, every step as it should [OBE-158 AC1]", () => {
    for (const answer of walked) {
      expectResponseToMatch(answer.operationId, answer.res);
    }
    for (const answer of walked) {
      if (answer.step === "errors") {
        continue;
      }
      const refusal = EXPECTED_REFUSALS.get(answer.operationId);
      const label = `${answer.mode} ${answer.step} ${answer.operationId}`;
      const got =
        answer.res.status >= 200 && answer.res.status < 300
          ? "success"
          : [answer.res.status, (answer.res.body as { error?: { code?: unknown } }).error?.code];
      expect([label, got]).toEqual([label, refusal === undefined ? "success" : [...refusal]]);
    }
  });

  it("walks the error answers of a supplier failure as errors [OBE-158 step 4]", () => {
    for (const mode of MODES) {
      const answers = provoked
        .filter((answer) => answer.mode === mode)
        .map((answer) => [
          answer.kind,
          answer.res.status,
          (answer.res.body as { error?: { code?: unknown } }).error?.code,
        ]);
      expect([mode, answers]).toEqual([mode, PROVOKED_ANSWERS.map((entry) => [...entry])]);
    }
    expect(provoked.every((answer) => walked.some((entry) => entry.res === answer.res))).toBe(true);
  });

  it("answers an empty supplier log [OBE-158 AC1]", () => {
    const logs = walked.filter((answer) => answer.operationId === "consoleListSupplierRequests");
    expect(logs).toHaveLength(MODES.length * 2);
    for (const answer of logs) {
      expect((answer.res.body as { data?: unknown }).data).toEqual([]);
    }
  });

  it("leaks no supplier and no net amount outside the cost-price members in any console answer [OBE-158 AC1, AC2]", () => {
    expect(facts.netAmounts.length).toBeGreaterThan(0);
    expect(leaksOf(walked, facts)).toEqual([]);
  });

  it("answers no supplier offer id in a booking, as OBE-217 numbers them [OBE-158 step 5, the note's leak (a)]", () => {
    const bookings = walked.filter(
      (answer) => answer.res.status >= 200 && answer.res.status < 300 && bookingIn(answer) !== undefined,
    );
    expect(bookings.length).toBeGreaterThan(0);
    expect(
      bookings
        .map((answer): [string, Array<[string, unknown, string | null]>] => [
          `${answer.mode} ${answer.step} ${answer.operationId} ${String(answer.res.status)}`,
          offerIdLeaksOf(bookingIn(answer)),
        ])
        .filter(([, leaks]) => leaks.length > 0),
    ).toEqual([]);
  });
});

describe("an own source: the walk's positive control [OBE-158 AC3]", () => {
  it(
    "trips every kind of leak the console check knows on alpha's own Amadeus connection",
    async () => {
      const writer: AmadeusConnectionWriter = { migrator, publisher: redis.client, keys };
      const resolver = api.app.get(ConnectionResolver, { strict: false });
      await setAmadeusConnection(writer, {
        tenantId: alpha.id,
        source: "tenant",
        officeIds: [alpha.office],
        own: { baseUrl: stub.url, ...ownCredentials },
      });
      await vi.waitFor(
        async () => {
          expect((await resolver.resolve(alpha.id, "test")).credentialSource).toBe("tenant");
        },
        { timeout: 5000, interval: 20 },
      );
      const booked = await customerBooking("control");
      const caller = new ConsoleCaller("staff");
      caller.sink = control;
      await caller.signIn();
      await shop(caller);
      await caller.call("consoleGetBooking", "get", `/v1/console/bookings/${booked.bookingId}`);
      await caller.call("consoleListSupplierRequests", "get", "/v1/console/supplier-requests?limit=50");
      await caller.call(
        "createFlightSearch",
        "post",
        "/v1/flight-searches",
        searchBody(),
        stubScenario("server-error"),
      );
      const own: Facts = { words: await supplierWordsOf(), netAmounts: await netAmountsOf() };
      const found = new Set<ConsoleLeakReason>(
        leaksOf(control, own).flatMap(([, leaks]) => leaks.map((leak) => leak.reason)),
      );
      expect([...found].sort()).toEqual([
        "amadeus_member",
        "call_log_id",
        "diagnostics",
        "net_amount",
        "office_id",
        "order_id",
        "search_echo",
        "supplier_error",
        "supplier_word",
      ]);
    },
    JOURNEYS_TIMEOUT_MS,
  );

  // OBE-185 step 7 (2026-12-12): json-walk.ts has no allowance any more, so the `amadeus` mapping of today's extras
  // options is a leak like any other; a Velexis source answers its options in the neutral list `extras` (ADR-0030
  // Annex A rule 3.4), whose `ExtraOption` has no `amadeus` member.
  it("names each kind of leak at its pointer, the extras options' mapping included; the cost-price members are allowed", () => {
    const answer = {
      criteria: { mode: "simple", amadeusQuery: { originLocationCode: "MAD" }, amadeusBody: null },
      diagnostics: { amadeusOperationId: "getFlightOffers" },
      offers: [
        {
          id: "off_1",
          amadeus: { id: "2" },
          carrier: "Sold by AMADEUS",
          netPrice: { amount: "98.47", currency: "EUR" },
          price: { total: { amount: "98.47", currency: "EUR" } },
          ancillaryCatalogue: { checkedBags: [{ id: "anc_1", amadeus: { bags: 1 } }] },
        },
      ],
      tenant: {
        supplier: { officeIds: ["X"], defaultOfficeId: "X", connected: true },
      },
      booking: {
        amadeus: null,
        amadeusOrderId: "eJzT0001",
        queuingOfficeId: "X",
        ownerOfficeId: null,
        pricing: { net: { amount: "98.47" }, netBase: { amount: "98.47" } },
        supplierSync: { lastSupplierRequestId: "sreq_1" },
        events: [{ supplierRequestId: "sreq_2" }, { supplierRequestId: null }],
      },
      error: { code: "SUPPLIER_ERROR", supplier: { status: 500 } },
      empty: { officeIds: [], error: { supplier: null }, diagnostics: null },
    };
    expect(
      consoleScopeLeaks(answer, {
        supplierWords: ["amadeus"],
        netAmounts: ["98.47"],
        costPriceMembers: COST_PRICE_MEMBERS,
      }),
    ).toEqual([
      { pointer: "/criteria/amadeusQuery", reason: "search_echo" },
      { pointer: "/diagnostics", reason: "diagnostics" },
      { pointer: "/offers/0/amadeus", reason: "amadeus_member" },
      { pointer: "/offers/0/carrier", reason: "supplier_word" },
      { pointer: "/offers/0/price/total/amount", reason: "net_amount" },
      { pointer: "/offers/0/ancillaryCatalogue/checkedBags/0/amadeus", reason: "amadeus_member" },
      { pointer: "/tenant/supplier/officeIds", reason: "office_id" },
      { pointer: "/tenant/supplier/defaultOfficeId", reason: "office_id" },
      { pointer: "/booking/amadeusOrderId", reason: "order_id" },
      { pointer: "/booking/queuingOfficeId", reason: "office_id" },
      { pointer: "/booking/supplierSync/lastSupplierRequestId", reason: "call_log_id" },
      { pointer: "/booking/events/0/supplierRequestId", reason: "call_log_id" },
      { pointer: "/error/supplier", reason: "supplier_error" },
    ]);
    // Without the cost-price members a net amount is a leak there too.
    expect(
      consoleScopeLeaks(
        { netPrice: { amount: "98.47" }, pricing: { net: { amount: "98.47" } } },
        { supplierWords: ["amadeus"], netAmounts: ["98.47"] },
      ),
    ).toEqual([
      { pointer: "/netPrice/amount", reason: "net_amount" },
      { pointer: "/pricing/net/amount", reason: "net_amount" },
    ]);
    expect(() => consoleScopeLeaks(answer, { supplierWords: ["1A"] })).toThrow(/consoleScopeLeaks.*shorter/);
    // A booking's offer ids: the stored Amadeus id is caught where the word list cannot see it; positions are not.
    const stored = {
      itineraries: [{ segments: [{ flightOfferId: "2" }, { flightOfferId: "2" }] }],
      recordLocators: [{ flightOfferId: "2" }, { flightOfferId: null }],
    };
    expect(offerIdLeaksOf(stored)).toEqual([
      ["/itineraries/0/segments/0/flightOfferId", "2", "1"],
      ["/itineraries/0/segments/1/flightOfferId", "2", "1"],
      ["/recordLocators/0/flightOfferId", "2", "1"],
    ]);
    const neutral = {
      itineraries: [{ segments: [{ flightOfferId: "1" }, { flightOfferId: "2" }] }],
      recordLocators: [{ flightOfferId: "2" }, { flightOfferId: null }],
    };
    expect(offerIdLeaksOf(neutral)).toEqual([]);
  });

  it("allows the three identifiers of the owner's answer of 2026-12-11 at their places only; any other supplier word fails", () => {
    const words = ["amadeus"];
    const allowedOf = (operationId: OtaOperationId, status: number, body: unknown): ConsoleLeak[] =>
      consoleScopeLeaks(body, { supplierWords: words }).filter(
        (leak) => !isAllowedIdentifier(operationId, status, body, leak),
      );
    const session = { permissions: ["bookings:read", "amadeus:read", "amadeus:write", "amadeus:admin"] };
    // The permissions are allowed in the session's three answers; another permission with the word is not.
    for (const operationId of ["consoleSignIn", "consoleRefreshSession", "consoleGetMe"] as const) {
      expect(allowedOf(operationId, 200, session)).toEqual([
        { pointer: "/permissions/3", reason: "supplier_word" },
      ]);
    }
    // Elsewhere, or under another member, or with another status, the same values are leaks.
    expect(allowedOf("consoleGetBooking", 200, session)).toHaveLength(3);
    expect(allowedOf("consoleGetMe", 201, session)).toHaveLength(3);
    expect(allowedOf("consoleGetMe", 200, { staff: { permissions: ["amadeus:read"] } })).toEqual([
      { pointer: "/staff/permissions/0", reason: "supplier_word" },
    ]);
    expect(allowedOf("consoleGetMe", 200, { permissions: "amadeus:read" })).toEqual([
      { pointer: "/permissions", reason: "supplier_word" },
    ]);
    // The feature name is allowed in the PNR tools' 403 FEATURE_DISABLED only, at `/error/details/feature`.
    const refusal = {
      error: {
        code: "FEATURE_DISABLED",
        message: "Not enabled.",
        details: { feature: "console.rawAmadeus" },
      },
    };
    for (const operationId of ["consoleFindBookingByRecordLocator", "consoleImportBooking"] as const) {
      expect(allowedOf(operationId, 403, refusal)).toEqual([]);
    }
    expect(allowedOf("consoleRetrieveFlightOrder", 403, refusal)).toHaveLength(1);
    expect(
      allowedOf("consoleImportBooking", 403, { error: { ...refusal.error, code: "FORBIDDEN" } }),
    ).toHaveLength(1);
    expect(
      allowedOf("consoleImportBooking", 403, {
        error: { ...refusal.error, details: { feature: "console.rawAmadeus", supplier: "Amadeus" } },
      }),
    ).toEqual([{ pointer: "/error/details/supplier", reason: "supplier_word" }]);
    expect(
      allowedOf("consoleImportBooking", 403, {
        error: { ...refusal.error, message: "console.rawAmadeus is off." },
      }),
    ).toEqual([{ pointer: "/error/message", reason: "supplier_word" }]);
    // Only supplier words are allowed, never another reason at the same place.
    expect(
      isAllowedIdentifier("consoleGetMe", 200, session, { pointer: "/permissions/1", reason: "net_amount" }),
    ).toBe(false);
  });
});
