// OBE-217 (ADR-0030 item 18 and Annex A rule 3.5, accepted with the owner's go for wave 82): for a booking of a source
// Velexis supplies, no customer answer of checkout, the booking reads or the cancellation carries the offer reference
// that the record step stores in `booking_segments.amadeus_flight_offer_id`; `BookingSegment.flightOfferId`,
// `BookingRecordLocator.flightOfferId` and `BookingFareRule.flightOfferId` answer the offer's position in the order
// (`"1"`), a record of an offer outside the order `null`. Against PostgreSQL 16, Redis 7, the Amadeus stub and the fake
// Stripe API.
//
// Two tenants on Velexis supply, each signed in as a customer with a secret test key:
//   - beta on a Velexis source that the fake adapter serves (test/supply/fake-adapter.ts, OBE-110, unchanged), the stub
//     source, set up in this file as OBE-157's walk sets it up: its platform rows written as velexis_migrator before the
//     first request (the supplier and its switch inline, Velexis's account of it and beta's connection through X-075's
//     builders, the lead's ruling S18), two spies on the API's registry (`SupplyRegistry.adapter` answers the fake for
//     its supplier, `SupplyRegistry.sources` adds the fake's source as the supply source resolver reads it from those
//     rows) and a mock of src/supply/readers that answers the fake's readers for its supplier. Its checkout completes
//     through Create order (OBE-128) with an order whose offer reference is the fake's own (`fake-<n>`), its records the
//     supplier's (`1S`), the airline's for that offer (`IB`) and the airline's for an offer outside the order; the
//     fare rules come from a read of that order, with a rule of an offer outside it listed first. The whole journey: search, price, checkout, card payment, completion,
//     the booking list, the booking (with its fare rules), the fare rules, the guest lookup, the cancellation quote and
//     the cancellation; no answer holds the stored offer reference, by value;
//   - alpha on the Velexis Amadeus source (the Velexis test Amadeus account, on the stub): its booking answers `"1"`.
//     The stub's order names its offer `"2"` (flight-create-orders/success.json), which is stored as it is and was
//     answered before this task; its position in the order is `"1"`.
// The positive control: alpha on its own Amadeus connection (X-055's helper `setAmadeusConnection`) answers the stored
// id `"2"`, as before. Every answer matches the OTA document.
//
// Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it:
// this file's journeys, the stub source's orders and fare rules, and the copy of OBE-157's set-up (OBE-157's
// test/integration/supply/customer-leak-walk.int.test.ts is not on this task's base, and test/helpers/ and
// test/supply/fake-adapter.ts are not in its Files).
// 2026-12-09: accepted with the owner's go for wave 83.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import type { OtaOperationId } from "@velexis/api-types/operations";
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
import {
  createTestDatabase,
  expectResponseToMatch,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
import { buildContactInput, buildTravelerInput, dateFromToday } from "../../builders/checkouts";
import {
  insertAmadeusAccountRow,
  insertSupplierAccountRow,
  insertSupplierConnectionRow,
} from "../../builders/platform-rows";
import { setAmadeusConnection, type AmadeusConnectionWriter } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { startFakeStripe, stripeEndpointModule, type FakeStripe } from "../../helpers/fake-stripe";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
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
/** The journeys of both tenants through the stub, the fake source and the fake Stripe API; the bound stops a hang. */
const JOURNEYS_TIMEOUT_MS = 120_000;

/** The Amadeus client's limits of this file: buckets for the whole file. */
const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  credentialBucket: Object.freeze({ ratePerSecond: 20, burst: 500 }),
  tenantBucket: Object.freeze({ ratePerSecond: 5, burst: 500 }),
});

/** A global module that provides LIMITS to the API's Amadeus client and rate limiter. */
function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class OfferIdsLimitsModule {}
  return {
    module: OfferIdsLimitsModule,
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

/** Test data only: the first six digits of Visa's documented test PAN. */
const TEST_BIN = "411111";

/** The stub source's supplier: the fake adapter's, with an adapter in the tests only. */
const STUB_SUPPLIER = new FakeAdapter().supplier;
/** An offer reference of the stub source that is not in the booked order (an airline record names it). */
const OUTSIDE_OFFER_REF = `stub-outside-${randomBytes(4).toString("hex")}`;

const quietPoolLogger = { error: (): void => undefined };

interface Tenant {
  readonly name: "alpha" | "beta";
  readonly schema: "tenant_alpha" | "tenant_beta";
  /** Which Velexis source the tenant is on: the Velexis Amadeus account, or the stub source. */
  readonly supply: "amadeus" | "stub";
  id: string;
  /** Alpha's Amadeus office; none for beta. */
  office: string;
  sk: string;
}

const alpha: Tenant = {
  name: "alpha",
  schema: "tenant_alpha",
  supply: "amadeus",
  id: "",
  office: "",
  sk: "",
};
const beta: Tenant = { name: "beta", schema: "tenant_beta", supply: "stub", id: "", office: "", sk: "" };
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
let accountId: string;
let ownCredentials: { readonly clientId: string; readonly clientSecret: string };
/** The stub source: the fake adapter the API's registry answers for STUB_SUPPLIER. */
const stubSource = new FakeAdapter();
stubReaders.current = stubSource.readers;

const inTenant = <T>(tenant: Tenant, fn: (trx: TenantTransaction) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, tenant.schema, fn);

// ---- Callers -------------------------------------------------------------------------------------------------------

type Method = "get" | "post" | "put" | "patch";

/** One answer of a customer operation. */
interface Answer {
  readonly operationId: OtaOperationId;
  readonly res: Response;
}

let ipCounter = 0;

/** A signed-in customer of a tenant with its secret key; every answer it gets is kept in `answers`. */
class Customer {
  readonly ip = `198.51.100.${String((ipCounter += 1))}`;
  accessToken: string | undefined;
  readonly answers: Answer[] = [];

  constructor(readonly tenant: Tenant) {}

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
        "X-Api-Key": this.tenant.sk,
        "X-Velexis-End-User-IP": this.ip,
        "X-Velexis-End-User-Agent": "Mozilla/5.0 (offer ids)",
        ...(this.accessToken === undefined ? {} : { Authorization: `Bearer ${this.accessToken}` }),
        ...(method === "post" ? { "Idempotency-Key": randomUUID() } : {}),
        ...headers,
      });
    const res = method === "get" ? await sent : await sent.send((body ?? {}) as object);
    this.answers.push({ operationId, res });
    return res;
  }
}

/** A value of an answer the next step needs; throws with the step's status and body when it is missing. */
function required(res: Response, operationId: string, value: unknown): string {
  if (typeof value !== "string" || value === "") {
    throw new Error(
      `${operationId} answered ${String(res.status)}: ${JSON.stringify(res.body).slice(0, 600)}`,
    );
  }
  return value;
}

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
 * The stub source's platform rows: the supplier and its switch on in the test environment (inline: no builder writes
 * them), and Velexis's account of it with its `velexis` source and supply id (X-075's builder); the source's id.
 */
async function insertStubSupplier(): Promise<string> {
  await migrator
    .insertInto("platform.suppliers")
    .values({ id: STUB_SUPPLIER, name: "Stub Source Air Supply" })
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
    host: "https://stub-supplier.example.test",
    partner_id: "made-up-partner-217",
    partner_key_ciphertext: key.ciphertext,
    encryption_key_id: key.kekId,
    status: "active",
    wallet_currency: "EUR",
  });
  return written.sourceId;
}

/** A tenant's platform rows (tenant, its Velexis source's connection, Stripe, a secret key) and seeded settings. */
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
  const key = newApiKey("sk");
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: tenant.id,
      name: "Server (test)",
      kind: "secret",
      environment: "test",
      prefix: key.slice(0, 14),
      key_hash: hashApiKey(key, testApiCredentials().pepper),
      last4: key.slice(-4),
    })
    .execute();
  tenant.sk = key;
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
        features: sql`features || '{"selfServiceCancellation": true}'::jsonb`,
        ...(tenant.supply === "stub" ? { ticketing_policy: "issue_at_booking" } : {}),
      })
      .execute();
  });
}

/** An active, verified customer of `tenant` with a password identity, signed in with the tenant's secret key. */
async function signedIn(tenant: Tenant): Promise<Customer> {
  const id = newId("cus");
  const email = `${tenant.name}-${randomBytes(4).toString("hex")}@example.com`;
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
  const customer = new Customer(tenant);
  const res = await customer.call("signIn" as OtaOperationId, "post", "/v1/auth/sign-in", {
    email,
    password: PASSWORD,
  });
  customer.answers.length = 0;
  customer.accessToken = required(
    res,
    "signIn",
    (res.body as { session?: { accessToken?: string } }).session?.accessToken,
  );
  return customer;
}

// ---- The stub source -----------------------------------------------------------------------------------------------

/**
 * Registers the stub source in the API's registry (see the file header). The spies are restored before each test
 * (`restoreMocks`), so each hook and test that calls the API registers them again.
 */
function registerStubSource(): void {
  const registry = api.app.get(SupplyRegistry, { strict: false });
  const resolver = api.app.get(SupplySourceResolver, { strict: false });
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

/** The stub source's offer of a search: Madrid–Paris Orly on FLIGHT_DATE, with its own reference (`fake-<n>`). */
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
 * The stub source's order of a completion: the booked offer (its own reference), the supplier's record (the main one,
 * `1S`, naming no offer), the airline's record of that offer (`IB`) and an airline record of an offer outside the
 * order, and one issued e-ticket.
 */
function stubOrder(): NeutralOrder {
  const supplierOrderRef = `stub-order-${randomBytes(6).toString("hex")}`;
  const supplierLocator = `S${randomBytes(3).toString("hex").toUpperCase()}`;
  const offer = stubOffer();
  return fakeOrder({
    supplierOrderRef,
    recordLocator: { reference: supplierLocator, originSystemCode: "1S" },
    associatedRecords: [
      { reference: supplierLocator, originSystemCode: "1S", creationDate: null, flightOfferId: null },
      {
        reference: `A${randomBytes(3).toString("hex").toUpperCase()}`,
        originSystemCode: "IB",
        creationDate: null,
        flightOfferId: offer.supplierOfferRef,
      },
      {
        reference: `B${randomBytes(3).toString("hex").toUpperCase()}`,
        originSystemCode: "IB",
        creationDate: null,
        flightOfferId: OUTSIDE_OFFER_REF,
      },
    ],
    offers: [offer],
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
 * The fare rules the stub source answers with its order: first a cancellation rule of an offer outside the order, then
 * a chargeable refund and an exchange of the booked offer. The booking's segments number the booked offer `"1"` and the
 * outside offer after it (`"2"`), so an answer numbered from the stored rules' order alone (`"1"` for the outside
 * offer) fails.
 */
const stubFareRules = (order: NeutralOrder) => [
  {
    supplierOfferRef: OUTSIDE_OFFER_REF,
    fareRules: {
      currency: "EUR",
      rules: [{ category: "CANCELLATION", maxPenaltyAmount: "60.00", isChargeable: true }],
    },
  },
  ...order.offers.map((offer) => ({
    supplierOfferRef: offer.supplierOfferRef,
    fareRules: {
      currency: "EUR",
      rules: [
        { category: "REFUND", maxPenaltyAmount: "40.00", isChargeable: true },
        { category: "EXCHANGE", maxPenaltyAmount: "25.00", isChargeable: true },
      ],
    },
  })),
];

/** The stub source's orders, by their reference, as it answers a read of one (its order is what it created). */
const stubOrders = new Map<string, NeutralOrder>();

/**
 * The next order read answers the booking's order as it was created, with its fare rules; and the last
 * synchronisation (the record step's) moves two minutes back, so that read is not throttled.
 */
async function readsSameOrderLater(tenant: Tenant, bookingId: string): Promise<void> {
  const row = await inTenant(tenant, async (trx) => {
    await trx
      .updateTable("bookings")
      .set({ last_synced_at: new Date(Date.now() - 2 * 60_000), sync_claimed_at: null })
      .where("id", "=", bookingId)
      .execute();
    return await trx
      .selectFrom("bookings")
      .select("supplier_order_ref")
      .where("id", "=", bookingId)
      .executeTakeFirstOrThrow();
  });
  if (tenant.supply !== "stub") {
    return;
  }
  const order = stubOrders.get(row.supplier_order_ref ?? "");
  if (order === undefined) {
    throw new Error(`no stub order ${String(row.supplier_order_ref)}`);
  }
  stubSource.scriptReadOrder({ outcome: "order", order, fareRules: stubFareRules(order) });
}

// ---- The journeys --------------------------------------------------------------------------------------------------

let searchCount = 0;

/** The offer of a search a journey books: the stub's offer 2 (moved to FLIGHT_DATE), or the stub source's first. */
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

/** A whole checkout of `customer`: search, price, checkout, card payment and completion; the booking's id. */
async function book(customer: Customer): Promise<{ bookingId: string; reference: string }> {
  if (customer.tenant.supply === "stub") {
    stubSource.scriptSearch({ outcome: "ok", offers: [stubOffer(), stubOffer()] });
  }
  searchCount += 1;
  const searched = await customer.call("createFlightSearch", "post", "/v1/flight-searches", {
    mode: "simple",
    originLocationCode: "MAD",
    destinationLocationCode: "ORY",
    departureDate: dateFromToday(60 + searchCount),
    adults: 1,
  });
  const searchId = required(searched, "createFlightSearch", (searched.body as { id?: unknown }).id);
  const offerId = await bookableOffer(customer.tenant, searchId);
  const priced = await customer.call("priceFlightOffers", "post", "/v1/priced-offers", {
    offerIds: [offerId],
  });
  const pricedOfferId = required(priced, "priceFlightOffers", (priced.body as { id?: unknown }).id);
  const created = await customer.call("createCheckout", "post", "/v1/checkouts", { pricedOfferId });
  const checkoutId = required(created, "createCheckout", (created.body as { id?: unknown }).id);
  const checkout = `/v1/checkouts/${checkoutId}`;
  await customer.call("setCheckoutTravelers", "put", `${checkout}/travelers`, {
    travelers: [buildTravelerInput()],
  });
  await customer.call("setCheckoutContacts", "put", `${checkout}/contacts`, {
    contacts: [buildContactInput()],
  });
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
    card: { brand: "VISA", bin: TEST_BIN },
  });
  // The card's fee changes the amount: the payment as it is now.
  const read = await customer.call("getPayment", "get", `/v1/payments/${paymentId}`);
  const amount =
    (read.body as { amount?: { amount?: string } }).amount?.amount ?? payment.amount?.amount ?? "0";
  stripe.update(payment.providerPaymentId ?? "", buildStripeConfirmation(Math.round(Number(amount) * 100)));
  if (customer.tenant.supply === "stub") {
    const order = stubOrder();
    stubOrders.set(order.supplierOrderRef, order);
    stubSource.scriptCreateOrder({ outcome: "created", order });
  }
  const completed = await customer.call("completeCheckout", "post", `${checkout}/complete`, {});
  const booking = (completed.body as { booking?: { id?: string; reference?: string } }).booking;
  return {
    bookingId: required(completed, "completeCheckout", booking?.id),
    reference: required(completed, "completeCheckout", booking?.reference),
  };
}

/** The booking reads, the cancellation quote and the cancellation of `bookingId` as `customer`. */
async function bookingAnswers(customer: Customer, bookingId: string, reference: string): Promise<void> {
  const booking = `/v1/bookings/${bookingId}`;
  await customer.call("listBookings", "get", "/v1/bookings");
  await customer.call("getBooking", "get", booking);
  await readsSameOrderLater(customer.tenant, bookingId);
  await customer.call("getBookingFareRules", "get", `${booking}/fare-rules`);
  await customer.call("getBooking", "get", `${booking}?fareRules=refunds`);
  await customer.call("lookupBooking", "post", "/v1/bookings/lookup", {
    bookingReference: reference,
    lastName: "Sample",
  });
  const quote = await customer.call("quoteBookingCancellation", "get", `${booking}/cancellation-quote`);
  const refund = (quote.body as { estimatedRefund?: unknown }).estimatedRefund ?? null;
  const current = String((await customer.call("getBooking", "get", booking)).headers["etag"]);
  await customer.call(
    "cancelBooking",
    "post",
    `${booking}/cancellation`,
    { reasonCode: "change_of_plans", expectedRefund: refund },
    { "If-Match": current },
  );
}

/** The offer ids stored with a booking's segments (the record step's column, unchanged by OBE-217). */
async function storedOfferIds(tenant: Tenant, bookingId: string): Promise<string[]> {
  const rows = await inTenant(tenant, (trx) =>
    trx
      .selectFrom("booking_segments")
      .select("amadeus_flight_offer_id")
      .where("booking_id", "=", bookingId)
      .orderBy("itinerary_index")
      .orderBy("segment_index")
      .execute(),
  );
  return rows.map((row) => row.amadeus_flight_offer_id);
}

/** Every `flightOfferId` member of an answer body, with its JSON pointer. */
function offerIdsIn(value: unknown, pointer = ""): Array<[string, unknown]> {
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => offerIdsIn(entry, `${pointer}/${String(index)}`));
  }
  if (typeof value !== "object" || value === null) {
    return [];
  }
  return Object.entries(value).flatMap(([key, entry]): Array<[string, unknown]> =>
    key === "flightOfferId" ? [[`${pointer}/${key}`, entry]] : offerIdsIn(entry, `${pointer}/${key}`),
  );
}

const segmentOfferIds = (booking: unknown): unknown[] =>
  (
    (booking as { itineraries?: Array<{ segments?: Array<{ flightOfferId?: unknown }> }> }).itineraries ?? []
  ).flatMap((itinerary) => (itinerary.segments ?? []).map((segment) => segment.flightOfferId));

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
  // Every platform row is written before the first request.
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

// ---- The answers ---------------------------------------------------------------------------------------------------

describe("the offer ids a Velexis source's customer answers name [OBE-217]", () => {
  const journeys = new Map<Tenant, { customer: Customer; bookingId: string; stored: string[] }>();

  beforeAll(async () => {
    registerStubSource();
    for (const tenant of TENANTS) {
      const customer = await signedIn(tenant);
      const { bookingId, reference } = await book(customer);
      const stored = await storedOfferIds(tenant, bookingId);
      await bookingAnswers(customer, bookingId, reference);
      journeys.set(tenant, { customer, bookingId, stored });
    }
  }, JOURNEYS_TIMEOUT_MS);

  const journeyOf = (tenant: Tenant) => {
    const journey = journeys.get(tenant);
    if (journey === undefined) {
      throw new Error(`no journey of ${tenant.name}`);
    }
    return journey;
  };

  it("answers every step with success, as the OTA document says [OBE-217 step 6]", () => {
    for (const tenant of TENANTS) {
      for (const { operationId, res } of journeyOf(tenant).customer.answers) {
        expect([
          tenant.name,
          operationId,
          res.status >= 200 && res.status < 300 ? "success" : res.body,
        ]).toEqual([tenant.name, operationId, "success"]);
        expectResponseToMatch(operationId, res);
      }
    }
  });

  it("[OBE-217 AC1] holds the stub source's stored offer reference in no answer, and names the offer by its position", () => {
    const { customer, stored } = journeyOf(beta);
    // The record step stored the supplier's own reference, as before.
    expect(stored).toHaveLength(1);
    const [offerRef = ""] = stored;
    expect(offerRef).toMatch(/^fake-\d+$/);
    for (const { operationId, res } of customer.answers) {
      expect([operationId, JSON.stringify(res.body).includes(offerRef)]).toEqual([operationId, false]);
      expect([operationId, JSON.stringify(res.body).includes(OUTSIDE_OFFER_REF)]).toEqual([
        operationId,
        false,
      ]);
    }
    const answered = (operationId: OtaOperationId) =>
      customer.answers
        .filter((answer) => answer.operationId === operationId)
        .map((answer) => answer.res.body);
    // Checkout, the booking reads and the cancellation: each segment's offer is "1".
    const bookings = [
      ...answered("completeCheckout").map((body) => (body as { booking: unknown }).booking),
      ...answered("getBooking"),
      ...answered("cancelBooking").map((body) => (body as { booking: unknown }).booking),
    ];
    expect(bookings).toHaveLength(5);
    for (const booking of bookings) {
      expect(segmentOfferIds(booking)).toEqual(["1"]);
      // The airline's records: its record of the booked offer names "1", its record of another offer null; the
      // supplier's record is not listed (OBE-154).
      expect(
        (
          (booking as { recordLocators: Array<{ originSystemCode: string; flightOfferId: unknown }> })
            .recordLocators ?? []
        )
          .map((record) => [record.originSystemCode, record.flightOfferId])
          .sort(([, a], [, b]) => String(a).localeCompare(String(b))),
      ).toEqual([
        ["IB", "1"],
        ["IB", null],
      ]);
    }
    // The fare rules, in their own answer, in the booking and in the cancellation quote's conditions: the booked
    // offer "1", the outside offer of the stored rules after it ("2", see `stubFareRules`).
    const [fareRules] = answered("getBookingFareRules") as Array<{ rules: Array<{ flightOfferId: string }> }>;
    expect(fareRules?.rules.map((rule) => rule.flightOfferId)).toEqual(["2", "1", "1"]);
    const withRules = answered("getBooking").find(
      (body) =>
        (body as { fareRules?: unknown }).fareRules !== null &&
        (body as { fareRules?: unknown }).fareRules !== undefined,
    ) as { fareRules: { rules: Array<{ flightOfferId: string }> } } | undefined;
    expect(withRules?.fareRules.rules.map((rule) => rule.flightOfferId)).toEqual(["2", "1", "1"]);
    const [quote] = answered("quoteBookingCancellation") as Array<{
      conditions: Array<{ flightOfferId: string }>;
    }>;
    expect(quote?.conditions.map((rule) => rule.flightOfferId)).toEqual(["2", "1"]);
    // Every offer id of every answer is a position or null.
    for (const { operationId, res } of customer.answers) {
      for (const [pointer, value] of offerIdsIn(res.body)) {
        expect([operationId, pointer, value === "1" || value === "2" || value === null]).toEqual([
          operationId,
          pointer,
          true,
        ]);
      }
    }
  });

  it('[OBE-217 AC1] answers "1" for the Velexis Amadeus source, whose stored offer id is the stub\'s "2"', () => {
    const { customer, stored } = journeyOf(alpha);
    expect(stored).toEqual(["2"]);
    const bookings = customer.answers
      .filter(({ operationId }) => ["completeCheckout", "getBooking", "cancelBooking"].includes(operationId))
      .map(({ operationId, res }) =>
        operationId === "getBooking" ? res.body : (res.body as { booking: unknown }).booking,
      );
    expect(bookings).toHaveLength(5);
    for (const booking of bookings) {
      expect(segmentOfferIds(booking)).toEqual(["1"]);
    }
    // No answer of checkout's completion, the booking reads or the cancellation names the stored "2": every offer id
    // is the position "1" or null. (The priced offer's `amadeus` ancillary mapping is OBE-185's, not this task's.)
    const bookingOperations: readonly OtaOperationId[] = [
      "completeCheckout",
      "listBookings",
      "getBooking",
      "getBookingFareRules",
      "lookupBooking",
      "quoteBookingCancellation",
      "cancelBooking",
    ];
    const read = customer.answers.filter(({ operationId }) => bookingOperations.includes(operationId));
    expect(new Set(read.map(({ operationId }) => operationId)).size).toBe(bookingOperations.length);
    for (const { operationId, res } of read) {
      for (const [pointer, value] of offerIdsIn(res.body)) {
        expect([operationId, pointer, value === "1" || value === null]).toEqual([operationId, pointer, true]);
      }
    }
  });
});

describe("an own source answers the stored offer ids as before [OBE-217 AC1]", () => {
  it(
    "answers the stub's \"2\" on alpha's own Amadeus connection",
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
      const customer = await signedIn(alpha);
      const { bookingId } = await book(customer);
      const opened = await customer.call("getBooking", "get", `/v1/bookings/${bookingId}`);
      expect(opened.status).toBe(200);
      expectResponseToMatch("getBooking", opened);
      expect(await storedOfferIds(alpha, bookingId)).toEqual(["2"]);
      expect(segmentOfferIds(opened.body)).toEqual(["2"]);
      const completed = customer.answers.find(({ operationId }) => operationId === "completeCheckout");
      expect(segmentOfferIds((completed?.res.body as { booking: unknown }).booking)).toEqual(["2"]);
    },
    JOURNEYS_TIMEOUT_MS,
  );
});
