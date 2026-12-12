// OBE-157 (multi-supplier plan §4.7, §4.8 and §9.3, plan key OS-15; ADR-0030 items 3, 6 and 18): no customer answer of
// shopping, checkout or bookings names the supplier of a source Velexis supplies, walked in the Velexis mode of
// test/support/json-walk.ts (`customerScopeLeaks` with `velexis`), against PostgreSQL 16, Redis 7, the Amadeus stub and
// the fake Stripe API.
//
// Two tenants on Velexis supply, so the walk proves the rule and not one adapter:
//   - alpha on a Velexis Amadeus source (the Velexis test Amadeus account, on the stub), written through X-075's
//     builders (test/builders/platform-rows.ts; the lead's ruling S18);
//   - beta on a Velexis source that the fake adapter serves (test/supply/fake-adapter.ts, OBE-110, unchanged), the stub
//     source: its platform rows are written as velexis_migrator before the first request, the supplier and its switch
//     in the test environment inline (no builder writes them), Velexis's account of it with its `velexis` source and
//     supply id through `insertSupplierAccountRow`, and beta's connection on that source through
//     `insertSupplierConnectionRow`. Only the Amadeus adapter and its readers ship, so the test registers the fake as
//     paid-unticketed-watchdog.int.test.ts registers it in the worker: two spies on the API's registry
//     (`SupplyRegistry.adapter` answers the fake for its supplier, `SupplyRegistry.sources` adds the fake's source as
//     the supply source resolver reads it from those rows), and a mock of src/supply/readers that answers the fake's
//     own readers for its supplier. The rows, the resolver, the cache, the engine, the services and every answer are
//     the real ones.
//
// Every customer operation of shopping, checkout and bookings (`otaOperations`, the tags of `WALKED_TAGS`) runs for both
// tenants as the storefront edge (a browser's cookies), with a publishable key (its storefront origin) and with a plain
// secret key, each as a signed-in customer, in the storefront's order: search, results, offer, upsell, price, priced
// offer, extras and fare rules; checkout, travellers, contacts, extras, remarks, card payment, its update and read, and
// the completion; the booking list, the booking, its update, fare rules, ticketing state, documents with a download URL
// and the file, events, the guest lookup, the cancellation quote and the cancellation. The edge also completes a
// checkout with the airline card, the one edge-only operation. An operation of these areas that is neither walked nor on
// `NOT_WALKED` with its reason fails the test; a deferred operation is on the list as deferred.
//
// The stub source's checkouts complete as a success answer through its Create order (OBE-128): the fake answers an
// order with its own record (`1S`, the main one), the airline's (`IB`) and an issued e-ticket, so the booking is
// ticketed. Each mode also books a ticketless booking of the stub source (OBE-186) and reads it: no path records one
// before OBE-181 (OBE-186's note (c)), so its e-ticket rows are removed after the completion, as OBE-181's record step
// will leave such a booking. The stub source answers whatever it is asked of a booking that the engine routes to it;
// what the services answer without it (an update of the booking's contacts, the airline card without the adapter's
// extension) is walked as it is.
//
// Error answers are walked too: a supplier outage, a refusal and a time-out for each tenant (search, pricing and the
// completion), each after the search's source rows exist or on a step after the search; no failed search is read again
// (the lead's note of 2026-12-03). Each tenant has one source, so no search is mixed.
//
// Every answer matches the OTA document (`expectResponseToMatch`; the file of downloadFile by its content type) and has
// no leak in the Velexis mode. The supplier words of a tenant are the supplier names, its office ids, the hosts of its
// sources and the supplier record locators and order references of its bookings (`supplierWordsOf`, read after the
// journeys from the platform rows and the tenant's tables). json-walk.ts had one allowance by schema path, the `amadeus`
// mapping of today's extras options, until OBE-185 removed it (2026-12-12): a Velexis source answers its extras in the
// neutral list `extras` only.
//
// Positive control: the same journey on alpha with its own Amadeus connection (X-055's helper `setAmadeusConnection`),
// after the walk, trips each kind of leak the mode knows; and a made-up answer shows every kind at its pointer.
//
// Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the owner may change it:
// the stub source's registration (the spies and the readers' mock), its orders, the ticketless booking by removing its
// e-ticket rows, the supplier words, the areas by tag, the list `NOT_WALKED`, and the list `NOT_A_SUCCESS` with the
// statuses and codes of the provoked errors (`PROVOKED_ANSWERS`), which keep a walked operation from passing by an error
// answer.
// 2026-12-08: accepted with the owner's go for wave 82.
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import { otaOperations, type OtaOperationId } from "@velexis/api-types/operations";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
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
import { LocalDiskStorage } from "@velexis/db/storage";
import { AppError } from "@velexis/errors";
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
import { STOREFRONT_COOKIES } from "../../../src/common/http/cookie-writer";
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
import type { NeutralOffer, NeutralOrder, SupplierReaders } from "../../../src/supply/interface";
import type * as ReadersModule from "../../../src/supply/readers";
import { SupplyRegistry, type SupplySource } from "../../../src/supply/registry/supply-registry";
import { SupplySourceResolver } from "../../../src/supply/registry/supply-source-resolver";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import type { TenantTransaction } from "../../../src/tenancy/tenant-tx";
import { buildStripeConfirmation } from "../../builders/bookings";
import {
  buildContactInput,
  buildRemarkInput,
  buildTravelerInput,
  dateFromToday,
} from "../../builders/checkouts";
import {
  insertAmadeusAccountRow,
  insertSupplierAccountRow,
  insertSupplierConnectionRow,
} from "../../builders/platform-rows";
import { setAmadeusConnection, type AmadeusConnectionWriter } from "../../helpers/amadeus-connection";
import {
  edgeHeaders,
  newApiKey,
  newCsrfToken,
  TEST_STOREFRONT_BASE_DOMAIN,
  testApiCredentials,
  testKeyProvider,
} from "../../helpers/api-env";
import { startFakeStripe, stripeEndpointModule, type FakeStripe } from "../../helpers/fake-stripe";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import { customerScopeLeaks, type JsonLeak, type LeakReason } from "../../support/json-walk";
import { FakeAdapter, fakeOffer, fakeOrder } from "../../supply/fake-adapter";

/** The stub source's readers, which the mock of the readers' module answers for its supplier (see the file header). */
const stubReaders = vi.hoisted(() => ({ current: undefined as SupplierReaders | undefined }));

vi.mock("../../../src/supply/readers", async (importOriginal) => {
  const original = await importOriginal<typeof ReadersModule>();
  const stubOf = (supplier: string): SupplierReaders | undefined =>
    stubReaders.current !== undefined && supplier === stubReaders.current.supplier
      ? stubReaders.current
      : undefined;
  const offerReaderOf = (supplier: string) => stubOf(supplier)?.offer ?? original.offerReaderOf(supplier);
  return {
    ...original,
    offerReaderOf,
    readStoredOffer: (row: { readonly supplier: string; readonly payload: unknown }) =>
      offerReaderOf(row.supplier).readOffer(row.payload),
    pricedOfferReaderOf: (supplier: string) =>
      stubOf(supplier)?.pricedOffer ?? original.pricedOfferReaderOf(supplier),
    orderSnapshotReaderOf: (supplier: string) =>
      stubOf(supplier)?.order ?? original.orderSnapshotReaderOf(supplier),
  };
});

/**
 * Cloning the template, hashing the test password (Argon2id), starting the stub, the fake Stripe API and the API's
 * graph: a few seconds alone, more on a busy CI runner. The bound only stops a start that hangs.
 */
const SETUP_TIMEOUT_MS = Math.max(OPENAPI_SETUP_TIMEOUT_MS, 90_000);
/**
 * One tenant's journeys: three whole checkouts with every booking operation, the airline card and the error answers,
 * through the stub, the fake source and the fake Stripe API: seconds locally; the bound allows for CI load and only stops
 * a hook that hangs.
 */
const JOURNEYS_TIMEOUT_MS = 240_000;

/** The tags of the OTA document's areas this walk covers: shopping, checkout and bookings. */
const WALKED_TAGS: ReadonlySet<string> = new Set([
  "Flight search",
  "Flight offers",
  "Flight pricing",
  "Checkout",
  "Payments",
  "Bookings",
  "Booking documents",
]);

/** The customer operations of those areas: every operation a customer-scope caller may call there. */
const AREA_OPERATIONS: readonly OtaOperationId[] = otaOperations
  .filter(
    (operation) =>
      !operation.internal &&
      operation.scope !== "console" &&
      operation.tags.some((tag) => WALKED_TAGS.has(tag)),
  )
  .map((operation) => operation.operationId);

/** The operations of those areas the walk does not call, each with its reason. */
const NOT_WALKED: ReadonlyMap<OtaOperationId, string> = new Map<OtaOperationId, string>([
  ["getBookingAncillaries", "deferred"],
  ["addBookingAncillaries", "deferred"],
  ["createBookingPayment", "deferred"],
]);

/**
 * The operations of the journeys that a source's tenant does not answer with a success, each with why: walked as they
 * answer (the leak check and the contract hold for them as for every answer), but not taken as the success answer they
 * would be on the other source. Every other answer outside the error answers of step 5 is a success, so no walked
 * operation passes the walk by an error answer that carries less.
 */
const NOT_A_SUCCESS: ReadonlyMap<`${Tenant["supply"]} ${OtaOperationId}`, string> = new Map<
  `${Tenant["supply"]} ${OtaOperationId}`,
  string
>([
  ["stub updateBooking", "a booking change reaches no source but Amadeus yet: 424 SUPPLIER_NOT_CONFIGURED"],
  [
    "stub completeCheckoutWithAirlineCard",
    "the fake source takes no airline card: 403 FEATURE_DISABLED (OBE-129), its checkout paid by card (OBE-155)",
  ],
]);

/** The status and error code each provoked supplier error answers (step 5), by source. */
const PROVOKED_ANSWERS: Readonly<Record<Tenant["supply"], ReadonlyArray<readonly [string, number, string]>>> =
  {
    amadeus: [
      ["outage", 502, "SUPPLIER_ERROR"],
      ["time-out", 504, "SUPPLIER_TIMEOUT"],
      ["price refused", 409, "SOLD_OUT"],
      ["order refused", 409, "SOLD_OUT"],
    ],
    stub: [
      ["outage", 503, "SUPPLIER_UNAVAILABLE"],
      ["time-out", 504, "SUPPLIER_TIMEOUT"],
      ["price refused", 422, "SUPPLIER_REJECTED"],
      ["order refused", 409, "SOLD_OUT"],
    ],
  };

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
  class LeakWalkLimitsModule {}
  return {
    module: LeakWalkLimitsModule,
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

/** Test data only: Visa's documented test PAN and a made-up security code, three years ahead. */
const TEST_PAN = "4111111111111111";
const airlineCard = (): Record<string, unknown> => ({
  brand: "VISA",
  holderName: "Anna Berg",
  number: TEST_PAN,
  expiryMonth: 12,
  expiryYear: new Date().getUTCFullYear() + 3,
  securityCode: "123",
});

/** The stub source's supplier: the fake adapter's, with an adapter in the tests only. */
const STUB_SUPPLIER = new FakeAdapter().supplier;
/** The stub source's supplier as the platform names it to Velexis staff (made up). */
const STUB_SUPPLIER_NAME = "Stub Source Air Supply";
/** The host of Velexis's account with the stub source's supplier (made up; nothing listens). */
const STUB_SUPPLIER_HOST = "stub-supplier.example.test";

const quietPoolLogger = { error: (): void => undefined };

/** Customer-scope callers: the edge, a publishable key from its storefront origin, a secret key. */
type Mode = "edge" | "publishable" | "secret";
const MODES: readonly Mode[] = ["edge", "publishable", "secret"];

interface Tenant {
  readonly name: "alpha" | "beta";
  readonly schema: "tenant_alpha" | "tenant_beta";
  readonly host: string;
  /** Which Velexis source the tenant is on: the Velexis Amadeus account, or the stub source. */
  readonly supply: "amadeus" | "stub";
  id: string;
  /** Alpha's Amadeus office; none for beta. */
  office: string;
  sk: string;
  pk: string;
}

const alpha: Tenant = {
  name: "alpha",
  schema: "tenant_alpha",
  host: `alpha.${TEST_STOREFRONT_BASE_DOMAIN}`,
  supply: "amadeus",
  id: "",
  office: "",
  sk: "",
  pk: "",
};
const beta: Tenant = {
  name: "beta",
  schema: "tenant_beta",
  host: `beta.${TEST_STOREFRONT_BASE_DOMAIN}`,
  supply: "stub",
  id: "",
  office: "",
  sk: "",
  pk: "",
};
const TENANTS: readonly Tenant[] = [alpha, beta];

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
let storageDir: string;
let storage: LocalDiskStorage;
let accountId: string;
let ownCredentials: { readonly clientId: string; readonly clientSecret: string };
/** The stub source: the fake adapter the API's registry answers for STUB_SUPPLIER. */
const stubSource = new FakeAdapter();
stubReaders.current = stubSource.readers;

const inTenant = <T>(tenant: Tenant, fn: (trx: TenantTransaction) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, tenant.schema, fn);

// ---- What the walk read --------------------------------------------------------------------------------------------

/** One answer of a customer operation, with who asked and in which step. */
interface Walked {
  readonly tenant: Tenant;
  readonly mode: Mode;
  readonly step: string;
  readonly operationId: OtaOperationId;
  readonly res: Response;
}

/** Every answer of the Velexis-mode journeys, in order. */
const walked: Walked[] = [];
/** Every answer of the positive control (alpha on its own connection). */
const control: Walked[] = [];

/** The supplier errors step 5 provokes: an outage, a time-out and the refusals of pricing and of the completion. */
type Provoked = "outage" | "time-out" | "price refused" | "order refused";
/** Each provoked error's answer, by tenant, in order (also in `walked`). */
const provoked: Array<{ readonly tenant: Tenant; readonly kind: Provoked; readonly res: Response }> = [];

// ---- Callers -------------------------------------------------------------------------------------------------------

type Method = "get" | "post" | "put" | "patch";

let ipCounter = 0;
const newIp = (): string => {
  ipCounter += 1;
  return `198.51.100.${String((ipCounter % 250) + 1)}`;
};

const cookieHeader = (jar: ReadonlyMap<string, string>): string =>
  [...jar].map(([name, value]) => `${name}=${value}`).join("; ");

/** One customer of a tenant in one mode: the headers of its requests and the tokens or cookies it holds. */
class Customer {
  /** The storefront's cookies (edge). */
  readonly jar = new Map<string, string>([[STOREFRONT_COOKIES.csrf, newCsrfToken()]]);
  readonly ip = newIp();
  /** The customer's access token (keys, bearer mode). */
  accessToken: string | undefined;
  /** Where the answers go: the walk or the positive control. */
  sink: Walked[] = walked;
  step = "journey";

  constructor(
    readonly tenant: Tenant,
    readonly mode: Mode,
  ) {}

  private headers(method: Method): Record<string, string> {
    const write = method !== "get";
    if (this.mode === "edge") {
      return {
        ...edgeHeaders(this.tenant.host),
        "X-Forwarded-For": this.ip,
        "User-Agent": "Mozilla/5.0 (leak walk)",
        Cookie: cookieHeader(this.jar),
        ...(write
          ? {
              Origin: `https://${this.tenant.host}`,
              "X-CSRF-Token": this.jar.get(STOREFRONT_COOKIES.csrf) ?? "",
            }
          : {}),
      };
    }
    return {
      "X-Api-Key": this.mode === "publishable" ? this.tenant.pk : this.tenant.sk,
      ...(this.mode === "publishable"
        ? { Origin: `https://${this.tenant.host}`, "X-Forwarded-For": this.ip }
        : { "X-Velexis-End-User-IP": this.ip, "X-Velexis-End-User-Agent": "Mozilla/5.0 (leak walk)" }),
      ...(this.accessToken === undefined ? {} : { Authorization: `Bearer ${this.accessToken}` }),
    };
  }

  /** Keeps the cookies an answer set: one with `Max-Age=0` is removed, as a browser does. */
  private remember(res: Response): void {
    const header = res.headers["set-cookie"] as unknown;
    for (const line of Array.isArray(header) ? (header as string[]) : []) {
      const [pair = "", ...attributes] = line.split("; ");
      const index = pair.indexOf("=");
      if (attributes.includes("Max-Age=0")) {
        this.jar.delete(pair.slice(0, index));
      } else {
        this.jar.set(pair.slice(0, index), pair.slice(index + 1));
      }
    }
  }

  /** Sends one request of `operationId` and records its answer. */
  async call(
    operationId: OtaOperationId,
    method: Method,
    path: string,
    body?: unknown,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<Response> {
    const sent = request(api.server)
      [method](path)
      .set({
        ...this.headers(method),
        ...(method === "post" ? { "Idempotency-Key": randomUUID() } : {}),
        ...headers,
      });
    const res = method === "get" ? await sent : await sent.send((body ?? {}) as object);
    if (this.mode === "edge") {
      this.remember(res);
    }
    this.sink.push({ tenant: this.tenant, mode: this.mode, step: this.step, operationId, res });
    return res;
  }
}

/** A value of an answer the next step needs; throws with the step's status and error code when it is missing. */
function required(res: Response, operationId: OtaOperationId, value: unknown): string {
  if (typeof value !== "string" || value === "") {
    throw new Error(
      `${operationId} answered ${String(res.status)}: ${JSON.stringify(res.body).slice(0, 600)}`,
    );
  }
  return value;
}

/** The amount in minor units of a decimal string. */
const minorUnits = (amount: string): number => Math.round(Number(amount) * 100);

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

/**
 * The stub source's platform rows, as the platform writes them: the supplier and its switch on in the test environment
 * (inline: no builder writes them), and Velexis's account of it with its `velexis` source and supply id (X-075's
 * builder); the source's id.
 */
async function insertStubSupplier(): Promise<string> {
  await migrator
    .insertInto("platform.suppliers")
    .values({ id: STUB_SUPPLIER, name: STUB_SUPPLIER_NAME })
    .execute();
  await migrator
    .insertInto("platform.supplier_environments")
    .values({ supplier_id: STUB_SUPPLIER, environment: "test", sales_enabled: true })
    .execute();
  const id = newId("sac");
  const key = await encryptValue(`made-up-partner-key-${randomBytes(4).toString("hex")}`, {
    aad: `platform.supplier_accounts.partner_key_ciphertext:${id}`,
    keys,
  });
  const written = await insertSupplierAccountRow(migrator, {
    id,
    supplier_id: STUB_SUPPLIER,
    environment: "test",
    host: `https://${STUB_SUPPLIER_HOST}`,
    partner_id: "made-up-partner-157",
    partner_key_ciphertext: key.ciphertext,
    encryption_key_id: key.kekId,
    status: "active",
    wallet_currency: "EUR",
  });
  return written.sourceId;
}

/** Issues a test key of `tenant` as the platform does: secret, or publishable for its storefront. */
async function issueKey(tenant: Tenant, kind: "pk" | "sk"): Promise<string> {
  const key = newApiKey(kind);
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: tenant.id,
      name: kind === "pk" ? "Storefront (test)" : "Server (test)",
      kind: kind === "pk" ? "publishable" : "secret",
      environment: "test",
      prefix: key.slice(0, 14),
      key_hash: hashApiKey(key, testApiCredentials().pepper),
      last4: key.slice(-4),
      ...(kind === "pk" ? { allowed_origins: [`https://${tenant.host}`] } : {}),
    })
    .execute();
  return key;
}

/** A tenant's platform rows (tenant, its Velexis source's connection, Stripe, keys) and its seeded settings. */
async function insertTenant(tenant: Tenant, stubSourceId: string): Promise<void> {
  tenant.id = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({
      id: tenant.id,
      key: tenant.name,
      name: `${tenant.name} Travel`,
      status: "active",
      plan_code: "early_access",
    })
    .execute();
  if (tenant.supply === "amadeus") {
    tenant.office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
    await insertSupplierConnectionRow(migrator, {
      id: newId("sc"),
      tenant_id: tenant.id,
      environment: "test",
      credential_source: "velexis",
      amadeus_account_id: accountId,
      office_ids: [tenant.office],
      default_office_id: tenant.office,
      queuing_office_id: tenant.office,
      owner_office_id: tenant.office,
      status: "active",
    });
  } else {
    await insertSupplierConnectionRow(migrator, {
      id: newId("sc"),
      tenant_id: tenant.id,
      provider: STUB_SUPPLIER,
      environment: "test",
      credential_source: "velexis",
      supply_source_id: stubSourceId,
      status: "active",
    });
  }
  await migrator
    .insertInto("platform.payment_provider_connections")
    .values({
      id: newId("ppc"),
      tenant_id: tenant.id,
      provider: "stripe",
      environment: "test",
      account_mode: "velexis",
      capture_mode: "manual",
      is_default: true,
      status: "active",
      statement_descriptor_suffix: `${tenant.name.toUpperCase()} TRAVEL`,
    })
    .execute();
  tenant.sk = await issueKey(tenant, "sk");
  tenant.pk = await issueKey(tenant, "pk");
  await inTenant(tenant, async (trx) => {
    await seedStorefrontSettings(trx, {
      name: `${tenant.name} Travel`,
      defaultCurrency: "EUR",
      defaultLocale: "en",
    });
    await seedDefaultMarkupRule(trx);
    await trx
      .updateTable("storefront_settings")
      .set({
        terms_version: TERMS_VERSION,
        privacy_version: PRIVACY_VERSION,
        airline_card_enabled_test: true,
        airline_card_enabled_live: true,
        features: sql`features || '{"selfServiceCancellation": true}'::jsonb`,
        ...(tenant.supply === "stub" ? { ticketing_policy: "issue_at_booking" } : {}),
      })
      .execute();
  });
}

/** Inserts an active, verified customer of `tenant` with a password identity (PASSWORD); its address. */
async function insertCustomer(tenant: Tenant, label: string): Promise<string> {
  const id = newId("cus");
  const email = `${label}-${randomBytes(4).toString("hex")}@example.com`;
  await inTenant(tenant, async (trx) => {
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

/** A customer of `tenant` signed in in `mode`: the edge's cookies, or a key's bearer token. */
async function signedIn(tenant: Tenant, mode: Mode): Promise<Customer> {
  const email = await insertCustomer(tenant, `${tenant.name}-${mode}`);
  const customer = new Customer(tenant, mode);
  customer.sink = [];
  const res = await customer.call("signIn" as OtaOperationId, "post", "/v1/auth/sign-in", {
    email,
    password: PASSWORD,
  });
  customer.sink = walked;
  if (mode === "edge") {
    required(res, "signIn" as OtaOperationId, customer.jar.get(STOREFRONT_COOKIES.accessToken));
  } else {
    const session = (res.body as { session?: { accessToken?: string } }).session;
    customer.accessToken = required(res, "signIn" as OtaOperationId, session?.accessToken);
  }
  return customer;
}

// ---- The stub source -----------------------------------------------------------------------------------------------

/**
 * Registers the stub source in the API's registry (see the file header): `adapter` answers the fake for its supplier,
 * and `sources` adds the fake's source as the resolver reads it. The spies are restored after each test
 * (`restoreMocks`), so each hook and test that calls the API registers them again.
 */
function registerStubSource(): void {
  const registry = api.app.get(SupplyRegistry, { strict: false });
  const resolver = api.app.get(SupplySourceResolver, { strict: false });
  // The prototype's methods, so a second registration does not call the first one's spies.
  const adapter = (supplier: string) => SupplyRegistry.prototype.adapter.call(registry, supplier);
  const sources = (tenantId: string, environment: "test" | "live") =>
    SupplyRegistry.prototype.sources.call(registry, tenantId, environment);
  vi.spyOn(registry, "adapter").mockImplementation((supplier) =>
    supplier === STUB_SUPPLIER ? stubSource : adapter(supplier),
  );
  vi.spyOn(registry, "sources").mockImplementation(async (tenantId, environment) => {
    const registered = await sources(tenantId, environment);
    const resolution = await resolver.resolve(tenantId, environment, STUB_SUPPLIER, "sell");
    if (!resolution.ok) {
      return Object.freeze({
        sources: registered.sources,
        notOn: Object.freeze([
          ...registered.notOn,
          Object.freeze({ supplier: STUB_SUPPLIER, reason: resolution.reason }),
        ]),
      });
    }
    const { supplier, supplyId, connectionId } = resolution.source;
    const source: SupplySource = Object.freeze({ supplier, supplyId, tenantId, environment, connectionId });
    return Object.freeze({
      sources: Object.freeze([...registered.sources, source]),
      notOn: registered.notOn,
    });
  });
}

/** The stub source's offer of a search: Madrid–Paris Orly on FLIGHT_DATE, as its adapter reads it. */
function stubOffer(): NeutralOffer {
  const offer = fakeOffer();
  const [itinerary] = offer.itineraries;
  const [segment] = itinerary?.segments ?? [];
  if (itinerary === undefined || segment === undefined) {
    throw new Error("fakeOffer has no segment");
  }
  return fakeOffer({
    itineraries: [
      {
        ...itinerary,
        duration: "PT2H5M",
        durationMinutes: 125,
        segments: [
          {
            ...segment,
            departure: { iataCode: "MAD", terminal: null, at: `${FLIGHT_DATE}T07:15:00` },
            arrival: { iataCode: "ORY", terminal: null, at: `${FLIGHT_DATE}T09:20:00` },
            carrierCode: "IB",
            number: "3436",
            duration: "PT2H5M",
            durationMinutes: 125,
          },
        ],
      },
    ],
    validatingAirlineCodes: ["IB"],
    lastTicketingDate: LAST_TICKETING_DATE,
  });
}

/**
 * The stub source's order of a completion, as its adapter reads it for the record step: the booked flight, its own
 * record (the main one, `1S`) and the airline's (`IB`), and one issued e-ticket for the traveller.
 */
function stubOrder(): NeutralOrder {
  const supplierOrderRef = `stub-order-${randomBytes(6).toString("hex")}`;
  const supplierLocator = `S${randomBytes(3).toString("hex").toUpperCase()}`;
  const airlineLocator = `A${randomBytes(3).toString("hex").toUpperCase()}`;
  return fakeOrder({
    supplierOrderRef,
    recordLocator: { reference: supplierLocator, originSystemCode: "1S" },
    associatedRecords: [
      { reference: supplierLocator, originSystemCode: "1S", creationDate: null, flightOfferId: null },
      { reference: airlineLocator, originSystemCode: "IB", creationDate: null, flightOfferId: null },
    ],
    offers: [stubOffer()],
    tickets: [
      {
        documentType: "ETICKET",
        documentNumber: `075${String(randomInt(1_000_000_000, 10_000_000_000))}`,
        documentStatus: "ISSUED",
        travelerId: "1",
        segmentIds: ["1"],
        details: {},
      },
    ],
    snapshot: stubSource.snapshotOf(supplierOrderRef),
  });
}

/**
 * Makes `bookingId` a ticketless booking, as OBE-181's record step will leave one: ticketed with no e-ticket row
 * (OBE-186; no path writes one before OBE-181, OBE-186's note (c)).
 */
async function makeTicketless(tenant: Tenant, bookingId: string): Promise<void> {
  await inTenant(tenant, async (trx) => {
    await trx.deleteFrom("booking_tickets").where("booking_id", "=", bookingId).execute();
  });
}

/** The stub source's orders, by their reference, as it answers a read of one (its order is what it created). */
const stubOrders = new Map<string, NeutralOrder>();

/** The stub source's next order read answers the booking's order as it was created (the fake's default is another). */
async function readsSameOrder(tenant: Tenant, bookingId: string): Promise<void> {
  if (tenant.supply !== "stub") {
    return;
  }
  const row = await inTenant(tenant, (trx) =>
    trx
      .selectFrom("bookings")
      .select("supplier_order_ref")
      .where("id", "=", bookingId)
      .executeTakeFirstOrThrow(),
  );
  const order = stubOrders.get(row.supplier_order_ref ?? "");
  if (order === undefined) {
    throw new Error(`no stub order ${String(row.supplier_order_ref)}`);
  }
  stubSource.scriptReadOrder({ outcome: "order", order });
}

/**
 * Moves the last synchronisation of `bookingId` (the record step's) two minutes back, as if the customer opened the
 * fare rules a while after booking: the one order read per booking and minute is not throttled then (cookie-mode's).
 */
async function aWhileLater(tenant: Tenant, bookingId: string): Promise<void> {
  const before = new Date(Date.now() - 2 * 60_000);
  await inTenant(tenant, (trx) =>
    trx
      .updateTable("bookings")
      .set({ last_synced_at: before, sync_claimed_at: null })
      .where("id", "=", bookingId)
      .execute(),
  );
}

// ---- The journeys --------------------------------------------------------------------------------------------------

let searchCount = 0;

/** A one-way search Madrid → Paris Orly for one adult, each on a day of its own (no single flight). */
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

/** The offer of `searchId` a journey books: the stub's offer 2 (moved to FLIGHT_DATE), or the stub source's first. */
async function bookableOffer(tenant: Tenant, searchId: string): Promise<string> {
  return await inTenant(tenant, async (trx) => {
    if (tenant.supply === "stub") {
      const row = await trx
        .selectFrom("flight_offers")
        .select("id")
        .where("search_id", "=", searchId)
        .orderBy("id")
        .executeTakeFirstOrThrow();
      return row.id;
    }
    // The stub's flights moved 60 days ahead, as a priced offer must still be sellable.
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

/** What the shopping and the checkout of one journey left: the ids the later steps need. */
interface Booked {
  readonly checkoutId: string;
  readonly paymentId: string;
  readonly bookingId: string;
  readonly reference: string;
}

/** A search as `customer`: the stub source answers its offer; the search's id. */
async function search(customer: Customer, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  if (customer.tenant.supply === "stub") {
    stubSource.scriptSearch({ outcome: "ok", offers: [stubOffer(), stubOffer()] });
  }
  return await customer.call("createFlightSearch", "post", "/v1/flight-searches", searchBody(), headers);
}

/** Shopping: search, results, offer, upsell, price, the priced offer, its extras and fare rules; the priced offer. */
async function shop(
  customer: Customer,
): Promise<{ offerId: string; pricedOfferId: string; catalogue: unknown }> {
  const searched = await search(customer);
  const searchId = required(searched, "createFlightSearch", (searched.body as { id?: unknown }).id);
  const offerId = await bookableOffer(customer.tenant, searchId);
  await customer.call("getFlightSearch", "get", `/v1/flight-searches/${searchId}`);
  await customer.call("listFlightSearchResults", "get", `/v1/flight-searches/${searchId}/offers?view=full`);
  await customer.call("getFlightOffer", "get", `/v1/flight-offers/${offerId}`);
  await customer.call("upsellFlightOffer", "post", `/v1/flight-offers/${offerId}/upsells`, {});
  const priced = await customer.call("priceFlightOffers", "post", "/v1/priced-offers", {
    offerIds: [offerId],
  });
  const pricedOfferId = required(priced, "priceFlightOffers", (priced.body as { id?: unknown }).id);
  await customer.call("getPricedOffer", "get", `/v1/priced-offers/${pricedOfferId}`);
  const catalogue = await customer.call(
    "getPricedOfferAncillaries",
    "get",
    `/v1/priced-offers/${pricedOfferId}/ancillaries`,
  );
  await customer.call("getPricedOfferFareRules", "get", `/v1/priced-offers/${pricedOfferId}/fare-rules`);
  return { offerId, pricedOfferId, catalogue: catalogue.body };
}

/** Checkout of a priced offer up to its card payment, confirmed on the fake Stripe API; the checkout and payment. */
async function checkoutUpToPayment(
  customer: Customer,
  pricedOfferId: string,
): Promise<{ checkoutId: string; paymentId: string; total: string }> {
  const created = await customer.call("createCheckout", "post", "/v1/checkouts", { pricedOfferId });
  const checkoutId = required(created, "createCheckout", (created.body as { id?: unknown }).id);
  const checkout = `/v1/checkouts/${checkoutId}`;
  await customer.call("getCheckout", "get", checkout);
  await customer.call("setCheckoutTravelers", "put", `${checkout}/travelers`, {
    travelers: [buildTravelerInput()],
  });
  await customer.call("setCheckoutContacts", "put", `${checkout}/contacts`, {
    contacts: [buildContactInput()],
  });
  await customer.call("setCheckoutAncillaries", "put", `${checkout}/ancillaries`, { selections: [] });
  await customer.call("setCheckoutRemarks", "put", `${checkout}/remarks`, { remarks: [buildRemarkInput()] });
  const paid = await customer.call("createCheckoutPayment", "post", `${checkout}/payments`, {
    method: "card",
    termsAccepted: true,
  });
  const payment = paid.body as {
    id?: string;
    amount?: { amount: string };
    providerPaymentId?: string | null;
  };
  const paymentId = required(paid, "createCheckoutPayment", payment.id);
  await customer.call("updatePayment", "patch", `/v1/payments/${paymentId}`, {
    card: { brand: "VISA", bin: TEST_PAN.slice(0, 6) },
  });
  const read = await customer.call("getPayment", "get", `/v1/payments/${paymentId}`);
  const amount =
    (read.body as { amount?: { amount?: string } }).amount?.amount ?? payment.amount?.amount ?? "0";
  stripe.update(payment.providerPaymentId ?? "", buildStripeConfirmation(minorUnits(amount)));
  return { checkoutId, paymentId, total: amount };
}

/** A whole checkout of `customer`, paid by card and completed. */
async function book(customer: Customer): Promise<Booked> {
  const { pricedOfferId } = await shop(customer);
  const { checkoutId, paymentId } = await checkoutUpToPayment(customer, pricedOfferId);
  if (customer.tenant.supply === "stub") {
    const order = stubOrder();
    stubOrders.set(order.supplierOrderRef, order);
    stubSource.scriptCreateOrder({ outcome: "created", order });
  }
  const completed = await customer.call(
    "completeCheckout",
    "post",
    `/v1/checkouts/${checkoutId}/complete`,
    {},
  );
  const booking = (completed.body as { booking?: { id?: string; reference?: string } }).booking;
  return {
    checkoutId,
    paymentId,
    bookingId: required(completed, "completeCheckout", booking?.id),
    reference: required(completed, "completeCheckout", booking?.reference),
  };
}

/** A ready itinerary of the booking, as the document render writes it (the row and its file); its id. */
async function insertItinerary(tenant: Tenant, bookingId: string): Promise<string> {
  const id = newId("doc");
  const storageKey = `${tenant.schema}/documents/${bookingId}/${id}.pdf`;
  const bytes = Buffer.concat([Buffer.from("%PDF-1.7\n"), randomBytes(64), Buffer.from("\n%%EOF\n")]);
  await storage.put(storageKey, bytes, "application/pdf");
  await inTenant(tenant, (trx) =>
    trx
      .insertInto("booking_documents")
      .values({
        id,
        booking_id: bookingId,
        kind: "itinerary",
        status: "ready",
        locale: "en",
        file_name: "itinerary.pdf",
        content_type: "application/pdf",
        size_bytes: bytes.length,
        storage_key: storageKey,
        content_hash: createHash("sha256").update(bytes).digest("hex"),
        generated_by: "system",
      })
      .execute(),
  );
  return id;
}

/** Every booking operation on `booked` as `customer`, the cancellation last. */
async function bookingOperations(customer: Customer, booked: Booked): Promise<void> {
  const booking = `/v1/bookings/${booked.bookingId}`;
  await customer.call("listBookings", "get", "/v1/bookings");
  const opened = await customer.call("getBooking", "get", booking);
  const etag = typeof opened.headers["etag"] === "string" ? opened.headers["etag"] : '"1"';
  await customer.call(
    "updateBooking",
    "patch",
    booking,
    { contacts: [buildContactInput()] },
    { "If-Match": etag },
  );
  await aWhileLater(customer.tenant, booked.bookingId);
  await readsSameOrder(customer.tenant, booked.bookingId);
  await customer.call("getBookingFareRules", "get", `${booking}/fare-rules`);
  await customer.call("getBookingTicketingStatus", "get", `${booking}/ticketing`);
  const documentId = await insertItinerary(customer.tenant, booked.bookingId);
  await customer.call("listBookingDocuments", "get", `${booking}/documents`);
  const link = await customer.call(
    "getBookingDocumentDownloadUrl",
    "get",
    `${booking}/documents/${documentId}/download-url`,
  );
  // The edge gets a same-origin `/api/v1/files/…` URL, which Caddy forwards without `/api`; a key an absolute one.
  const url = required(link, "getBookingDocumentDownloadUrl", (link.body as { url?: unknown }).url);
  const file = url.startsWith("/api/")
    ? url.slice("/api".length)
    : `${new URL(url).pathname}${new URL(url).search}`;
  await customer.call("downloadFile", "get", file);
  await customer.call("listBookingEvents", "get", `${booking}/events`);
  await customer.call("lookupBooking", "post", "/v1/bookings/lookup", {
    bookingReference: booked.reference,
    lastName: "Sample",
  });
  const quote = await customer.call("quoteBookingCancellation", "get", `${booking}/cancellation-quote`);
  const refund = (quote.body as { estimatedRefund?: unknown }).estimatedRefund ?? null;
  // The booking's current version: an update the source refused changed none.
  const current = String((await customer.call("getBooking", "get", booking)).headers["etag"]);
  await customer.call(
    "cancelBooking",
    "post",
    `${booking}/cancellation`,
    { reasonCode: "change_of_plans", expectedRefund: refund },
    { "If-Match": current },
  );
}

/** The edge's checkout completed with the airline card (the one edge-only operation). */
async function airlineCardCompletion(customer: Customer): Promise<void> {
  const { pricedOfferId } = await shop(customer);
  const created = await customer.call("createCheckout", "post", "/v1/checkouts", { pricedOfferId });
  const checkoutId = required(created, "createCheckout", (created.body as { id?: unknown }).id);
  const checkout = `/v1/checkouts/${checkoutId}`;
  await customer.call("setCheckoutTravelers", "put", `${checkout}/travelers`, {
    travelers: [buildTravelerInput()],
  });
  await customer.call("setCheckoutContacts", "put", `${checkout}/contacts`, {
    contacts: [buildContactInput()],
  });
  // A source that takes no airline card (the stub's fake, OBE-129) leaves `airline_card` out of its checkouts'
  // `paymentMethods`, and createPayment refuses it (OBE-155): its checkout is paid by card, and the completion with
  // the airline card is refused for its source (NOT_A_SUCCESS).
  const paid = await customer.call("createCheckoutPayment", "post", `${checkout}/payments`, {
    method: customer.tenant.supply === "stub" ? "card" : "airline_card",
    termsAccepted: true,
  });
  const paymentId = required(paid, "createCheckoutPayment", (paid.body as { id?: unknown }).id);
  const hinted = await customer.call("updatePayment", "patch", `/v1/payments/${paymentId}`, {
    card: { brand: "VISA", bin: TEST_PAN.slice(0, 6) },
  });
  await customer.call("completeCheckoutWithAirlineCard", "post", `${checkout}/airline-card-completion`, {
    paymentId,
    expectedTotal: (hinted.body as { amount?: unknown }).amount,
    card: airlineCard(),
  });
}

/** The error answers of `customer`'s tenant: a supplier outage, a refusal and a time-out (see the file header). */
async function errorAnswers(customer: Customer): Promise<void> {
  customer.step = "errors";
  const { tenant } = customer;
  const answered = (kind: Provoked, res: Response): void => {
    provoked.push({ tenant, kind, res });
  };
  if (tenant.supply === "amadeus") {
    answered("outage", await search(customer, stubScenario("server-error")));
    answered("time-out", await search(customer, stubScenario("timeout")));
    const { offerId } = await shop(customer);
    answered(
      "price refused",
      await customer.call(
        "priceFlightOffers",
        "post",
        "/v1/priced-offers",
        { offerIds: [offerId] },
        stubScenario("sold-out"),
      ),
    );
    const { pricedOfferId } = await shop(customer);
    const { checkoutId } = await checkoutUpToPayment(customer, pricedOfferId);
    answered(
      "order refused",
      await customer.call(
        "completeCheckout",
        "post",
        `/v1/checkouts/${checkoutId}/complete`,
        {},
        stubScenario("sold-out"),
      ),
    );
  } else {
    stubSource.scriptSearch({ outcome: "failed" });
    answered(
      "outage",
      await customer.call("createFlightSearch", "post", "/v1/flight-searches", searchBody()),
    );
    stubSource.scriptSearch({ outcome: "timed_out" });
    answered(
      "time-out",
      await customer.call("createFlightSearch", "post", "/v1/flight-searches", searchBody()),
    );
    const { offerId } = await shop(customer);
    stubSource.scriptPrice({ outcome: "refused" });
    answered(
      "price refused",
      await customer.call("priceFlightOffers", "post", "/v1/priced-offers", { offerIds: [offerId] }),
    );
    const { pricedOfferId } = await shop(customer);
    const { checkoutId } = await checkoutUpToPayment(customer, pricedOfferId);
    stubSource.scriptCreateOrder({
      outcome: "rejected",
      error: new AppError("SOLD_OUT"),
    });
    answered(
      "order refused",
      await customer.call("completeCheckout", "post", `/v1/checkouts/${checkoutId}/complete`, {}),
    );
  }
  customer.step = "journey";
}

/** A ticketless booking of the stub source (OBE-186) and every read of it. */
async function ticketlessReads(customer: Customer): Promise<void> {
  customer.step = "ticketless";
  const booked = await book(customer);
  await makeTicketless(customer.tenant, booked.bookingId);
  const booking = `/v1/bookings/${booked.bookingId}`;
  await customer.call("listBookings", "get", "/v1/bookings");
  await customer.call("getBooking", "get", booking);
  await customer.call("getBookingTicketingStatus", "get", `${booking}/ticketing`);
  await customer.call("listBookingDocuments", "get", `${booking}/documents`);
  await customer.call("listBookingEvents", "get", `${booking}/events`);
  await customer.call("lookupBooking", "post", "/v1/bookings/lookup", {
    bookingReference: booked.reference,
    lastName: "Sample",
  });
  customer.step = "journey";
}

/** Every journey of `tenant`: one per mode, the edge's airline card, and the error answers. */
async function journeys(tenant: Tenant): Promise<void> {
  registerStubSource();
  for (const mode of MODES) {
    const customer = await signedIn(tenant, mode);
    const booked = await book(customer);
    await bookingOperations(customer, booked);
    if (tenant.supply === "stub") {
      await ticketlessReads(customer);
    }
    if (mode === "edge") {
      await airlineCardCompletion(customer);
    }
    if (mode === "secret") {
      await errorAnswers(customer);
    }
  }
}

// ---- The supplier words --------------------------------------------------------------------------------------------

/**
 * The supplier words of `tenant` (see the file header): the supplier names (ids and names of `platform.suppliers`), its
 * office ids, the hosts of its sources (the Amadeus account's and the stub's, the stub source's account), and the
 * supplier record locators and order references of its bookings.
 */
async function supplierWordsOf(tenant: Tenant): Promise<string[]> {
  const suppliers = await migrator.selectFrom("platform.suppliers").select(["id", "name"]).execute();
  const offices = await migrator
    .selectFrom("platform.supplier_connections")
    .select("office_ids")
    .where("tenant_id", "=", tenant.id)
    .execute();
  const locators = await inTenant(tenant, async (trx) => {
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
    STUB_SUPPLIER_HOST,
    ...locators.filter((value): value is string => typeof value === "string" && value.length >= 3),
  ];
}

/** The body of an answer as the walk reads it: JSON as parsed, any other body as its text. */
function bodyOf(res: Response): unknown {
  if (Buffer.isBuffer(res.body)) {
    return res.body.toString("latin1");
  }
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
  storageDir = mkdtempSync(join(tmpdir(), "velexis-ota-leak-walk-"));
  storage = new LocalDiskStorage(storageDir);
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
  // Every platform row is written before the first request (the lead's note of 2026-12-03).
  accountId = await insertAmadeusAccount(clientId, clientSecret);
  const stubSourceId = await insertStubSupplier();
  for (const tenant of TENANTS) {
    await insertTenant(tenant, stubSourceId);
  }
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret } });
  api = await createTestApp({
    database: db,
    redis,
    imports: [stripeEndpointModule(stripe.endpoint), amadeusLimitsModule()],
    env: {
      AMADEUS_BASE_URL_TEST: stub.url,
      STRIPE_SECRET_KEY_TEST: STRIPE_SECRET_KEY,
      STRIPE_PUBLISHABLE_KEY_TEST: STRIPE_PUBLISHABLE_KEY,
      AIRLINE_CARD_ENABLED: "true",
      STORAGE_DIR: storageDir,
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
  if (storageDir !== undefined) {
    rmSync(storageDir, { recursive: true, force: true });
  }
});

// ---- The walk ------------------------------------------------------------------------------------------------------

/** `[step mode operation status, leaks]` of every answer of `answers` that leaks in the Velexis mode. */
function leaksOf(
  answers: readonly Walked[],
  words: ReadonlyMap<Tenant, string[]>,
): Array<[string, JsonLeak[]]> {
  return answers
    .map((answer): [string, JsonLeak[]] => [
      `${answer.tenant.name} ${answer.mode} ${answer.step} ${answer.operationId} ${String(answer.res.status)}`,
      customerScopeLeaks(bodyOf(answer.res), { velexis: { supplierWords: words.get(answer.tenant) ?? [] } }),
    ])
    .filter(([, leaks]) => leaks.length > 0);
}

const words = new Map<Tenant, string[]>();

describe("the customer answers of a source Velexis supplies [OBE-157]", () => {
  beforeAll(async () => {
    for (const tenant of TENANTS) {
      await journeys(tenant);
    }
    for (const tenant of TENANTS) {
      words.set(tenant, await supplierWordsOf(tenant));
    }
  }, JOURNEYS_TIMEOUT_MS * 2);

  it("walks every customer operation of shopping, checkout and bookings, or names why not [OBE-157 AC2]", () => {
    const answered = new Set(walked.map((answer) => answer.operationId));
    const missing = AREA_OPERATIONS.filter(
      (operationId) => !answered.has(operationId) && !NOT_WALKED.has(operationId),
    );
    expect(missing).toEqual([]);
    for (const [operationId, reason] of NOT_WALKED) {
      expect(AREA_OPERATIONS).toContain(operationId);
      const operation = otaOperations.find((entry) => entry.operationId === operationId);
      if (reason === "deferred") {
        expect([operationId, operation?.milestone]).toEqual([operationId, "deferred"]);
      }
    }
    // Every walked operation for both tenants and, but the edge-only one, in every mode.
    for (const tenant of TENANTS) {
      for (const mode of MODES) {
        const own = new Set(
          walked
            .filter((answer) => answer.tenant === tenant && answer.mode === mode)
            .map((answer) => answer.operationId),
        );
        const expected = AREA_OPERATIONS.filter(
          (operationId) =>
            !NOT_WALKED.has(operationId) &&
            (mode === "edge" || operationId !== "completeCheckoutWithAirlineCard"),
        );
        expect([tenant.name, mode, expected.filter((operationId) => !own.has(operationId))]).toEqual([
          tenant.name,
          mode,
          [],
        ]);
      }
    }
  });

  it("answers as the OTA document says, every step as it should [OBE-157 AC1]", () => {
    for (const answer of walked) {
      if (answer.operationId === "downloadFile" && answer.res.status === 200) {
        // The file itself: no JSON answer (the document's `application/pdf`).
        expect(answer.res.headers["content-type"]).toMatch(/^application\/pdf/);
      } else {
        expectResponseToMatch(answer.operationId, answer.res);
      }
    }
    // The stub source's checkouts complete through its Create order (OBE-128): ticketed, or ticketless (OBE-186).
    const stubCompletions = walked.filter(
      (answer) =>
        answer.tenant === beta && answer.step !== "errors" && answer.operationId === "completeCheckout",
    );
    expect(stubCompletions.map((answer) => answer.res.status)).toEqual(MODES.flatMap(() => [201, 201]));
    for (const answer of stubCompletions) {
      expect((answer.res.body as { booking?: { status?: unknown } }).booking?.status).toBe("ticketed");
    }
    const ticketless = walked.filter(
      (answer) =>
        answer.tenant === beta && answer.step === "ticketless" && answer.operationId === "getBooking",
    );
    expect(ticketless).toHaveLength(MODES.length);
    for (const answer of ticketless) {
      expect((answer.res.body as { ticketing?: { ticketless?: unknown } }).ticketing?.ticketless).toBe(true);
    }
  });

  it("walks success answers, and the supplier errors it provokes as errors [OBE-157 steps 4 and 5]", () => {
    for (const answer of walked) {
      if (answer.step === "errors" || NOT_A_SUCCESS.has(`${answer.tenant.supply} ${answer.operationId}`)) {
        continue;
      }
      expect([
        `${answer.tenant.name} ${answer.mode} ${answer.step} ${answer.operationId}`,
        answer.res.status >= 200 && answer.res.status < 300 ? "success" : answer.res.status,
      ]).toEqual([`${answer.tenant.name} ${answer.mode} ${answer.step} ${answer.operationId}`, "success"]);
    }
    for (const tenant of TENANTS) {
      const answers = provoked
        .filter((answer) => answer.tenant === tenant)
        .map((answer) => [
          answer.kind,
          answer.res.status,
          (answer.res.body as { error?: { code?: unknown } }).error?.code,
        ]);
      expect([tenant.name, answers]).toEqual([tenant.name, PROVOKED_ANSWERS[tenant.supply]]);
    }
    expect(provoked.every((answer) => walked.some((entry) => entry.res === answer.res))).toBe(true);
  });

  it("leaks no supplier in any answer, for the Velexis Amadeus source and for the stub source [OBE-157 AC1]", () => {
    expect(leaksOf(walked, words)).toEqual([]);
  });
});

describe("an own source: the walk's positive control [OBE-157 AC2]", () => {
  it(
    "trips every kind of leak the Velexis mode knows on alpha's own Amadeus connection",
    async () => {
      registerStubSource();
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
      const customer = await signedIn(alpha, "secret");
      customer.sink = control;
      const booked = await book(customer);
      await customer.call("getBooking", "get", `/v1/bookings/${booked.bookingId}`);
      const ownWords = new Map([[alpha, await supplierWordsOf(alpha)]]);
      const found = new Set<LeakReason>(
        leaksOf(control, ownWords).flatMap(([, leaks]) => leaks.map((leak) => leak.reason)),
      );
      expect([...found].sort()).toEqual(
        expect.arrayContaining(["amadeus_member", "search_echo", "supplier_locator", "supplier_word"]),
      );
    },
    JOURNEYS_TIMEOUT_MS,
  );

  // OBE-185 step 7 (2026-12-12): json-walk.ts has no allowance any more, so the `amadeus` mapping of today's extras
  // options is a leak like any other; a Velexis source answers its options in the neutral list `extras` (ADR-0030
  // Annex A rule 3.4), whose `ExtraOption` has no `amadeus` member.
  it("names each kind of leak at its pointer, the extras options' mapping included (no allowance since OBE-185)", () => {
    const answer = {
      criteria: { mode: "simple", amadeusQuery: { originLocationCode: "MAD" }, amadeusBody: null },
      offers: [{ id: "off_1", amadeus: { id: "2" }, carrier: "Sold by AMADEUS" }],
      recordLocators: [
        { reference: "QWE123", originSystemCode: "IB", primary: true, kind: "airline" },
        { reference: "ZXC987", originSystemCode: "1A", primary: false, kind: "supplier" },
      ],
      ancillaryCatalogue: { checkedBags: [{ id: "anc_1", amadeus: { bags: 1 } }] },
      checkedBags: [{ id: "anc_2", amadeus: { bags: 1 } }],
      nested: { checkedBags: [{ amadeus: { bags: 1 } }] },
      order: { amadeus: null, office: "on nce1a0001" },
    };
    expect(
      customerScopeLeaks(answer, { velexis: { supplierWords: ["amadeus", "NCE1A0001", "ZXC987"] } }),
    ).toEqual([
      { pointer: "/criteria/amadeusQuery", reason: "search_echo" },
      { pointer: "/offers/0/amadeus", reason: "amadeus_member" },
      { pointer: "/offers/0/carrier", reason: "supplier_word" },
      { pointer: "/recordLocators/1", reason: "supplier_locator" },
      { pointer: "/recordLocators/1/reference", reason: "supplier_word" },
      { pointer: "/ancillaryCatalogue/checkedBags/0/amadeus", reason: "amadeus_member" },
      { pointer: "/checkedBags/0/amadeus", reason: "amadeus_member" },
      { pointer: "/nested/checkedBags/0/amadeus", reason: "amadeus_member" },
      { pointer: "/order/office", reason: "supplier_word" },
    ]);
    // The booking's extras options are leaks too, at the root or below another member, and a record locator without a
    // kind is not the airline's.
    const options = {
      options: [{ id: "anc_3", amadeus: { bags: 1 } }],
      ancillaryCatalogue: { options: [{ amadeus: { bags: 1 } }] },
      recordLocators: [{ reference: "QWE123", originSystemCode: "IB", primary: true }],
    };
    expect(customerScopeLeaks(options, { velexis: { supplierWords: ["amadeus"] } })).toEqual([
      { pointer: "/options/0/amadeus", reason: "amadeus_member" },
      { pointer: "/ancillaryCatalogue/options/0/amadeus", reason: "amadeus_member" },
      { pointer: "/recordLocators/0", reason: "supplier_locator" },
    ]);
    // Without the option the walk is as before OBE-157.
    expect(customerScopeLeaks(answer)).toEqual([]);
    expect(() => customerScopeLeaks(answer, { velexis: { supplierWords: ["1A"] } })).toThrow(/shorter/);
  });
});
