// OBE-185 (multi-supplier plan §4.7, §4.8 and §4.11, plan key OS-19; ADR-0030 item 17, proposed, and Annex A of X-051,
// part 3): the neutral extras list `extras` of flights.getAncillaries, by source, against PostgreSQL 16, Redis 7, the
// Amadeus stub and the fake adapter (test/supply/fake-adapter.ts, OBE-110, unchanged).
//
// The contract (AncillaryCatalogue): `extras` answers every option of today's four lists under the same id, as an
// `ExtraOption` that names no supplier (no `amadeus` member). For an OTA's own Amadeus source today's lists keep their
// options with the required `amadeus` mapping; for a source Velexis supplies, Amadeus included, rule 3.4 holds: "For a
// Velexis source this list is empty, `AncillaryCatalogue.seatsSupported` is false, and the options are in the neutral
// list `extras` of the same object." The source is told by OBE-148's helper; no code tests a supplier's name.
//
// Two tenants on Velexis supply, so the test proves the rule and not one adapter:
//   - alpha on a Velexis Amadeus source (the Velexis test Amadeus account, on the stub), written with X-075's builder
//     (`insertAmadeusAccountRow`) and X-055's `setAmadeusConnection`; later on its own Amadeus connection (X-055), the
//     own source, and back;
//   - beta on a Velexis source that the fake adapter serves, registered as customer-leak-walk.int.test.ts registers it:
//     the supplier and its switch inline (no builder writes them), Velexis's account of it through
//     `insertSupplierAccountRow`, beta's connection through `insertSupplierConnectionRow`, two spies on the API's
//     registry and a mock of src/supply/readers that answers the fake's own readers for its supplier.
//
// A selection by the id of an `ExtraOption` (OBE-185 step 4) is priced as the same option chosen by type, today's
// request that names no list id. The booking with it is proven where the booking flow is: complete-stripe.int.test.ts
// books its extras by their `ExtraOption` id since OBE-185 (ruling T). bookings.getAncillaries stays deferred
// (OBE-213, milestone M8): `BookingAncillaryOptions.extras` is in the contract, and no handler fills it.
//
// Every answer is checked against the OTA document and, for a Velexis source, walked in the Velexis mode of
// test/support/json-walk.ts, which has no allowance since OBE-185 (its step 7).
import { randomBytes } from "node:crypto";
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
  responseChecker,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import type { NeutralOffer, SupplierReaders } from "../../../src/supply/interface";
import type * as ReadersModule from "../../../src/supply/readers";
import { SupplyRegistry, type SupplySource } from "../../../src/supply/registry/supply-registry";
import { SupplySourceResolver } from "../../../src/supply/registry/supply-source-resolver";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import {
  insertAmadeusAccountRow,
  insertSupplierAccountRow,
  insertSupplierConnectionRow,
} from "../../builders/platform-rows";
import { dateFromToday } from "../../builders/checkouts";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import { customerScopeLeaks } from "../../support/json-walk";
import { FakeAdapter, fakeOffer } from "../../supply/fake-adapter";

/** The fake source's readers, which the mock of the readers' module answers for its supplier (see the file header). */
const fakeReaders = vi.hoisted(() => ({ current: undefined as SupplierReaders | undefined }));

vi.mock("../../../src/supply/readers", async (importOriginal) => {
  const original = await importOriginal<typeof ReadersModule>();
  const fakeOf = (supplier: string): SupplierReaders | undefined =>
    fakeReaders.current !== undefined && supplier === fakeReaders.current.supplier
      ? fakeReaders.current
      : undefined;
  const offerReaderOf = (supplier: string) => fakeOf(supplier)?.offer ?? original.offerReaderOf(supplier);
  return {
    ...original,
    offerReaderOf,
    readStoredOffer: (row: { readonly supplier: string; readonly payload: unknown }) =>
      offerReaderOf(row.supplier).readOffer(row.payload),
    pricedOfferReaderOf: (supplier: string) =>
      fakeOf(supplier)?.pricedOffer ?? original.pricedOfferReaderOf(supplier),
    orderSnapshotReaderOf: (supplier: string) =>
      fakeOf(supplier)?.order ?? original.orderSnapshotReaderOf(supplier),
  };
});

/** The day of the priced flight (the stored offers are moved there) and its last ticketing day. */
const FLIGHT_DATE = dateFromToday(60);
const LAST_TICKETING_DATE = dateFromToday(30);

/** The fake source: the adapter the API's registry answers for its supplier. */
const fakeSource = new FakeAdapter();
fakeReaders.current = fakeSource.readers;
const FAKE_SUPPLIER = fakeSource.supplier;
/** The fake source's supplier as the platform names it to Velexis staff (made up). */
const FAKE_SUPPLIER_NAME = "Neutral Extras Air Supply";
/** The host of Velexis's account with the fake source's supplier (made up; nothing listens). */
const FAKE_SUPPLIER_HOST = "neutral-extras-supplier.example.test";

/**
 * One checked bag of the fake source's extras catalogue, as the engine's neutral pricing reply carries it (`included`
 * of OBE-130): for every traveller and segment of the offer, 25.00 EUR.
 */
const FAKE_BAG = Object.freeze({
  quantity: 1,
  name: "CHECKED_BAG",
  price: { amount: "25.00", currencyCode: "EUR" },
  bookableByItinerary: false,
});

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
let accountId: string;
let alphaId: string;
let alphaOffice: string;
let alphaSk: string;
/** A secret key of alpha with the console scope (`console:automation` and a permission, as pricing.int.test.ts's). */
let alphaConsole: string;
let betaSk: string;
let stubCredentials: { readonly clientId: string; readonly clientSecret: string };

interface MoneyBody {
  readonly amount: string;
  readonly currency: string;
}

/** An `ExtraOption` (OBE-185). */
interface ExtraBody {
  readonly id: string;
  readonly kind: "bag" | "seat" | "other";
  readonly bagType: "checked" | "cabin" | null;
  readonly label: string;
  readonly offerId: string;
  readonly travelerIds: string[];
  readonly segmentIds: string[];
  readonly price: MoneyBody | null;
  readonly netPrice?: MoneyBody | null;
  readonly maxQuantity: number;
  readonly requiresSeatNumber: boolean;
}

/** An `AncillaryOption` of today's lists. */
interface OptionBody {
  readonly id: string;
  readonly type: string;
  readonly label: string;
  readonly price: MoneyBody | null;
  readonly amadeus: unknown;
}

interface CatalogueBody {
  readonly checkedBags: OptionBody[];
  readonly cabinBags: OptionBody[];
  readonly otherServices: OptionBody[];
  readonly seats: OptionBody[];
  readonly seatsSupported: boolean;
  readonly extras?: ExtraBody[];
  readonly warnings: unknown[];
}

interface CheckoutBody {
  readonly id: string;
  readonly totals: { readonly offer: MoneyBody; readonly ancillaries: MoneyBody; readonly total: MoneyBody };
  readonly ancillaries: Array<Record<string, unknown>>;
}

const idempotencyKey = (): string => randomBytes(16).toString("hex");

/** The four lists of today, in the order of `extras`. */
const listsOf = (catalogue: CatalogueBody): OptionBody[] => [
  ...catalogue.checkedBags,
  ...catalogue.cabinBags,
  ...catalogue.otherServices,
  ...catalogue.seats,
];

// ---- Platform rows -------------------------------------------------------------------------------------------------

/** Issues a secret test key of a tenant as the platform does. */
async function issueKey(tenantId: string, scopes: readonly string[] = []): Promise<string> {
  const key = newApiKey("sk");
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: tenantId,
      name: "Server (test)",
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

/** A tenant of a provisioned test schema. */
async function insertTenant(key: "alpha" | "beta"): Promise<string> {
  const id = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id, key, name: `${key} Travel`, status: "active", plan_code: "early_access" })
    .execute();
  return id;
}

/**
 * Every platform row of the file, before the first request: the Velexis test Amadeus account with the stub's
 * credentials and alpha's connection on it; the fake source's supplier, its switch in the test environment and
 * Velexis's account of it, and beta's connection on that source; both tenants' keys.
 */
async function writePlatformRows(): Promise<void> {
  accountId = newId("ama");
  const sealed = await encryptValue(stubCredentials.clientSecret, {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${accountId}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id: accountId,
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: stubCredentials.clientId,
    client_secret_ciphertext: sealed.ciphertext,
    encryption_key_id: sealed.kekId,
    status: "active",
  });
  alphaId = await insertTenant("alpha");
  alphaOffice = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  await setAmadeusConnection(
    { migrator, publisher: redis.client },
    { tenantId: alphaId, source: "velexis", amadeusAccountId: accountId, officeIds: [alphaOffice] },
  );
  alphaSk = await issueKey(alphaId);
  alphaConsole = await issueKey(alphaId, ["console:automation", "queues:read"]);

  await migrator
    .insertInto("platform.suppliers")
    .values({ id: FAKE_SUPPLIER, name: FAKE_SUPPLIER_NAME })
    .execute();
  await migrator
    .insertInto("platform.supplier_environments")
    .values({ supplier_id: FAKE_SUPPLIER, environment: "test", sales_enabled: true })
    .execute();
  const sacId = newId("sac");
  const partnerKey = await encryptValue(`made-up-partner-key-${randomBytes(4).toString("hex")}`, {
    aad: `platform.supplier_accounts.partner_key_ciphertext:${sacId}`,
    keys,
  });
  const written = await insertSupplierAccountRow(migrator, {
    id: sacId,
    supplier_id: FAKE_SUPPLIER,
    environment: "test",
    host: `https://${FAKE_SUPPLIER_HOST}`,
    partner_id: "made-up-partner-185",
    partner_key_ciphertext: partnerKey.ciphertext,
    encryption_key_id: partnerKey.kekId,
    status: "active",
    wallet_currency: "EUR",
  });
  const betaId = await insertTenant("beta");
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: betaId,
    provider: FAKE_SUPPLIER,
    environment: "test",
    credential_source: "velexis",
    supply_source_id: written.sourceId,
    status: "active",
  });
  betaSk = await issueKey(betaId);
}

/**
 * Registers the fake source in the API's registry (see the file header): `adapter` answers the fake for its supplier,
 * and `sources` adds the fake's source as the resolver reads it. The spies are restored after each test
 * (`restoreMocks`), so `beforeEach` registers them again.
 */
function registerFakeSource(): void {
  const registry = api.app.get(SupplyRegistry, { strict: false });
  const resolver = api.app.get(SupplySourceResolver, { strict: false });
  // The prototype's methods, so a second registration does not call the first one's spies.
  const adapter = (supplier: string) => SupplyRegistry.prototype.adapter.call(registry, supplier);
  const sources = (tenantId: string, environment: "test" | "live") =>
    SupplyRegistry.prototype.sources.call(registry, tenantId, environment);
  vi.spyOn(registry, "adapter").mockImplementation((supplier) =>
    supplier === FAKE_SUPPLIER ? fakeSource : adapter(supplier),
  );
  vi.spyOn(registry, "sources").mockImplementation(async (tenantId, environment) => {
    const registered = await sources(tenantId, environment);
    const resolution = await resolver.resolve(tenantId, environment, FAKE_SUPPLIER, "sell");
    if (!resolution.ok) {
      return registered;
    }
    const { supplier, supplyId, connectionId } = resolution.source;
    const source: SupplySource = Object.freeze({ supplier, supplyId, tenantId, environment, connectionId });
    return Object.freeze({
      sources: Object.freeze([...registered.sources, source]),
      notOn: registered.notOn,
    });
  });
}

/** The fake source's offer of a search: Madrid–Paris Orly on FLIGHT_DATE, as its adapter reads it. */
function fakeSourceOffer(): NeutralOffer {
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
        segments: [
          {
            ...segment,
            departure: { iataCode: "MAD", terminal: null, at: `${FLIGHT_DATE}T07:15:00` },
            arrival: { iataCode: "ORY", terminal: null, at: `${FLIGHT_DATE}T09:20:00` },
          },
        ],
      },
    ],
    lastTicketingDate: LAST_TICKETING_DATE,
  });
}

/** The fake source's extras catalogue answers one checked bag (FAKE_BAG) for the next loads. */
function fakeCatalogueWithBag(): void {
  const answer = fakeSource.extras.catalogue;
  vi.spyOn(fakeSource.extras, "catalogue").mockImplementation(async (context, query) => {
    const result = await answer(context, query);
    if (result.outcome !== "priced") {
      return result;
    }
    const { reply } = result.pricedOffer;
    return {
      ...result,
      pricedOffer: { ...result.pricedOffer, reply: { ...reply, included: { bags: { "1": FAKE_BAG } } } },
    };
  });
}

// ---- Callers -------------------------------------------------------------------------------------------------------

let searchCount = 0;

/**
 * A priced offer of a new search with `sk` (the stub's offer 2 moved to FLIGHT_DATE, or the fake source's first offer);
 * `include` is the pricing's (the defaults when omitted). The pricing's answer.
 */
async function pricedOffer(
  sk: string,
  schema: "tenant_alpha" | "tenant_beta",
  include?: readonly string[],
): Promise<Response> {
  searchCount += 1;
  if (schema === "tenant_beta") {
    fakeSource.scriptSearch({ outcome: "ok", offers: [fakeSourceOffer(), fakeSourceOffer()] });
  }
  const searched = await request(api.server)
    .post("/v1/flight-searches")
    .set({ "X-Api-Key": sk, "Idempotency-Key": idempotencyKey() })
    .send({
      mode: "simple",
      originLocationCode: "MAD",
      destinationLocationCode: "ORY",
      departureDate: dateFromToday(60 + searchCount),
      adults: 1,
    });
  expect(searched.status).toBe(201);
  const searchId = (searched.body as { id: string }).id;
  const offerId = await tenantTx(tenantDb, schema, async (trx) => {
    if (schema === "tenant_beta") {
      const row = await trx
        .selectFrom("flight_offers")
        .select("id")
        .where("search_id", "=", searchId)
        .orderBy("id")
        .executeTakeFirstOrThrow();
      return row.id;
    }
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
  const priced = await request(api.server)
    .post("/v1/priced-offers")
    .set({ "X-Api-Key": sk, "Idempotency-Key": idempotencyKey() })
    .send({ offerIds: [offerId], ...(include === undefined ? {} : { include }) });
  expect(priced.status).toBe(201);
  expectResponseToMatch("priceFlightOffers", priced);
  return priced;
}

/** flights.getAncillaries of `pricedOfferId` with `sk`, checked against the document. */
async function ancillaries(
  sk: string,
  pricedOfferId: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<CatalogueBody> {
  const res = await request(api.server)
    .get(`/v1/priced-offers/${pricedOfferId}/ancillaries`)
    .set({ "X-Api-Key": sk, ...headers });
  expect(res.status).toBe(200);
  expectResponseToMatch("getPricedOfferAncillaries", res);
  return res.body as CatalogueBody;
}

/** Runs `run` with alpha on its own Amadeus connection (X-055), the stub's credentials as its own, and puts it back. */
async function withOwnConnection<T>(run: () => Promise<T>): Promise<T> {
  const writer = { migrator, publisher: redis.client, keys };
  await setAmadeusConnection(writer, {
    tenantId: alphaId,
    source: "tenant",
    officeIds: [alphaOffice],
    own: { baseUrl: stub.url, ...stubCredentials },
  });
  await redis.client.flushdb();
  try {
    return await run();
  } finally {
    await setAmadeusConnection(writer, {
      tenantId: alphaId,
      source: "velexis",
      amadeusAccountId: accountId,
      officeIds: [alphaOffice],
    });
    await redis.client.flushdb();
  }
}

// ---- Set-up --------------------------------------------------------------------------------------------------------

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operationId, statuses] of [
    ["createFlightSearch", [201]],
    ["priceFlightOffers", [201]],
    ["getPricedOfferAncillaries", [200]],
    ["createCheckout", [201]],
    ["setCheckoutAncillaries", [200]],
    ["getBookingAncillaries", [501]],
  ] as const) {
    for (const status of statuses) {
      checker.check(operationId, { status, body: {} });
    }
  }
  [db, redis, keys] = await Promise.all([createTestDatabase(), useRedis(), testKeyProvider()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  stubCredentials = {
    clientId: `velexis-test-${randomBytes(4).toString("hex")}`,
    clientSecret: randomBytes(24).toString("base64url"),
  };
  stub = await startAmadeusStub({ credentials: stubCredentials });
  await writePlatformRows();
  for (const [schema, name] of [
    ["tenant_alpha", "Alpha Travel"],
    ["tenant_beta", "Beta Trips"],
  ] as const) {
    await tenantTx(tenantDb, schema, async (trx) => {
      await seedStorefrontSettings(trx, { name, defaultCurrency: "EUR", defaultLocale: "en" });
      await seedDefaultMarkupRule(trx);
    });
  }
  api = await createTestApp({ database: db, redis, env: { AMADEUS_BASE_URL_TEST: stub.url } });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await stub?.stop();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(async () => {
  // Full Amadeus buckets and no single-flight keys from the previous test; the stub answers normally.
  await redis.client.flushdb();
  stub.setDefaultScenario("success");
  registerFakeSource();
});

// ---- The tests -----------------------------------------------------------------------------------------------------

describe("flights.getAncillaries of a Velexis Amadeus source [OBE-185 AC1]", () => {
  it("answers today's lists empty, seatsSupported false and the options in extras, naming no supplier", async () => {
    const priced = await pricedOffer(alphaSk, "tenant_alpha");
    const pricedOfferId = (priced.body as { id: string }).id;

    const catalogue = await ancillaries(alphaSk, pricedOfferId);

    // The contract's AncillaryCatalogue.checkedBags, cabinBags, otherServices and seats: "For a Velexis source this list
    // is empty, `AncillaryCatalogue.seatsSupported` is false, and the options are in the neutral list `extras` of the
    // same object."
    expect(catalogue).toMatchObject({ checkedBags: [], cabinBags: [], otherServices: [], seats: [] });
    expect(catalogue.seatsSupported).toBe(false);
    const extras = catalogue.extras ?? [];
    // The stub's options: one bag for 30.00, two bags for 65.00 and priority boarding for 9.00 EUR.
    expect(extras.map((extra) => [extra.kind, extra.bagType, extra.maxQuantity])).toEqual([
      ["bag", "checked", 1],
      ["bag", "checked", 2],
      ["other", null, 1],
    ]);
    for (const extra of extras) {
      expect(extra.id).toMatch(/^anc_/);
      expect(extra).not.toHaveProperty("amadeus");
      expect(extra).not.toHaveProperty("netPrice");
      expect(extra).toMatchObject({ travelerIds: ["1"], segmentIds: ["3"], requiresSeatNumber: false });
      expect(extra.label).toContain("MAD–ORY");
    }
    expect(extras.map((extra) => extra.price?.amount)).toEqual(["30.00", "65.00", "9.00"]);
    expect(catalogue.warnings).toEqual([]);
    // No supplier anywhere, with no allowance (json-walk.ts since OBE-185).
    expect(customerScopeLeaks(catalogue, { velexis: { supplierWords: ["amadeus", alphaOffice] } })).toEqual(
      [],
    );

    // The priced offer's own catalogue is cut the same way; its availability still shows what the source sells.
    const body = priced.body as {
      ancillaryCatalogue: CatalogueBody | null;
      ancillaries: Record<string, unknown>;
    };
    expect(body.ancillaryCatalogue).toMatchObject({
      checkedBags: [],
      otherServices: [],
      seatsSupported: false,
    });
    expect(body.ancillaryCatalogue?.extras?.map((extra) => extra.id)).toEqual(
      extras.map((extra) => extra.id),
    );
    expect(body.ancillaries).toMatchObject({ loaded: true, checkedBags: true, otherServices: true });
  });

  it("answers the cost price of each option in console scope, still without the mapping", async () => {
    const priced = await pricedOffer(alphaSk, "tenant_alpha");
    const pricedOfferId = (priced.body as { id: string }).id;

    const catalogue = await ancillaries(alphaConsole, pricedOfferId, { "X-Velexis-Scope": "console" });

    expect(catalogue).toMatchObject({ checkedBags: [], cabinBags: [], otherServices: [], seats: [] });
    expect(catalogue.seatsSupported).toBe(false);
    const extras = catalogue.extras ?? [];
    expect(extras).toHaveLength(3);
    for (const extra of extras) {
      expect(extra).not.toHaveProperty("amadeus");
      expect(extra.netPrice).toEqual(extra.price);
    }
    expect(JSON.stringify(catalogue)).not.toMatch(/amadeus/i);
  });
});

describe("flights.getAncillaries of a Velexis source the fake adapter serves [OBE-185 AC1]", () => {
  it("answers an empty extras list when the source's catalogue has no option", async () => {
    const priced = await pricedOffer(betaSk, "tenant_beta");
    const pricedOfferId = (priced.body as { id: string }).id;

    const catalogue = await ancillaries(betaSk, pricedOfferId);

    expect(catalogue).toMatchObject({
      checkedBags: [],
      cabinBags: [],
      otherServices: [],
      seats: [],
      seatsSupported: false,
      extras: [],
    });
  });

  it("answers the source's options in extras and today's lists empty, naming no supplier", async () => {
    fakeCatalogueWithBag();
    // Priced without bags and other services, so flights.getAncillaries loads the catalogue from the source.
    const priced = await pricedOffer(betaSk, "tenant_beta", []);
    const pricedOfferId = (priced.body as { id: string }).id;

    const catalogue = await ancillaries(betaSk, pricedOfferId);

    expect(fakeSource.calls.filter((call) => call.action === "extras.catalogue")).not.toHaveLength(0);
    expect(catalogue).toMatchObject({ checkedBags: [], cabinBags: [], otherServices: [], seats: [] });
    expect(catalogue.seatsSupported).toBe(false);
    expect(catalogue.extras).toEqual([
      {
        id: expect.stringMatching(/^anc_/) as unknown,
        kind: "bag",
        bagType: "checked",
        label: expect.stringContaining("MAD–ORY") as unknown,
        descriptions: [],
        offerId: expect.stringMatching(/^off_/) as unknown,
        travelerIds: ["1"],
        segmentIds: ["1"],
        price: { amount: "25.00", currency: "EUR" },
        maxQuantity: 1,
        requiresSeatNumber: false,
      },
    ]);
    expect(
      customerScopeLeaks(catalogue, {
        velexis: { supplierWords: ["amadeus", FAKE_SUPPLIER_NAME, FAKE_SUPPLIER_HOST] },
      }),
    ).toEqual([]);
  });
});

describe("flights.getAncillaries of an OTA's own Amadeus source [OBE-185 AC1]", () => {
  it("keeps today's lists with their mapping and answers the same options in extras, under the same ids", () =>
    withOwnConnection(async () => {
      const priced = await pricedOffer(alphaSk, "tenant_alpha");
      const pricedOfferId = (priced.body as { id: string }).id;

      const catalogue = await ancillaries(alphaSk, pricedOfferId);

      const lists = listsOf(catalogue);
      expect(catalogue.checkedBags).toHaveLength(2);
      expect(catalogue.otherServices).toHaveLength(1);
      for (const option of lists) {
        expect(option.amadeus).toEqual(expect.any(Object));
      }
      const extras = catalogue.extras ?? [];
      expect(extras.map((extra) => [extra.id, extra.label, extra.price])).toEqual(
        lists.map((option) => [option.id, option.label, option.price]),
      );
      for (const extra of extras) {
        expect(extra).not.toHaveProperty("amadeus");
      }
    }));
});

describe("a selection by the id of an ExtraOption [OBE-185 AC2]", () => {
  /** A checkout of a new priced offer of alpha (Velexis source) and its catalogue's extras. */
  async function newCheckout(): Promise<{ checkoutId: string; extras: ExtraBody[] }> {
    const priced = await pricedOffer(alphaSk, "tenant_alpha");
    const pricedOfferId = (priced.body as { id: string }).id;
    const catalogue = await ancillaries(alphaSk, pricedOfferId);
    const created = await request(api.server)
      .post("/v1/checkouts")
      .set({ "X-Api-Key": alphaSk, "Idempotency-Key": idempotencyKey() })
      .send({ pricedOfferId });
    expect(created.status).toBe(201);
    return { checkoutId: (created.body as { id: string }).id, extras: catalogue.extras ?? [] };
  }

  const setAncillaries = (checkoutId: string, body: object) =>
    request(api.server)
      .put(`/v1/checkouts/${checkoutId}/ancillaries`)
      .set({ "X-Api-Key": alphaSk })
      .send(body);

  it("is priced as the same option chosen by type, today's request that names no list id", async () => {
    const byId = await newCheckout();
    const byType = await newCheckout();
    const bag = byId.extras.find((extra) => extra.kind === "bag" && extra.maxQuantity === 1);
    const priority = byId.extras.find((extra) => extra.kind === "other");
    if (bag === undefined || priority === undefined) {
      throw new Error("the stub's catalogue lacks the bag and the service of the fixture");
    }

    const chosenById = await setAncillaries(byId.checkoutId, {
      selections: [
        { optionId: bag.id, travelerId: "1" },
        { optionId: priority.id, travelerId: "1" },
      ],
    });
    const chosenByType = await setAncillaries(byType.checkoutId, {
      selections: [
        { type: "CHECKED_BAGS", travelerId: "1", quantity: 1 },
        { type: "OTHER_SERVICES", serviceName: "PRIORITY_BOARDING", travelerId: "1", segmentIds: ["3"] },
      ],
    });

    expect(chosenById.status).toBe(200);
    expectResponseToMatch("setCheckoutAncillaries", chosenById);
    expect(chosenByType.status).toBe(200);
    const one = chosenById.body as CheckoutBody;
    const other = chosenByType.body as CheckoutBody;
    expect(one.totals).toEqual(other.totals);
    expect(one.totals.ancillaries.amount).not.toBe("0.00");
    const lines = (body: CheckoutBody) =>
      body.ancillaries.map(({ optionId, type, label, travelerId, segmentIds, quantity, price }) => ({
        optionId,
        type,
        label,
        travelerId,
        segmentIds,
        quantity,
        price,
      }));
    expect(lines(one).map((line) => line["optionId"])).toEqual([bag.id, priority.id]);
    expect(lines(one).map(({ optionId: _optionId, ...rest }) => rest)).toEqual(
      lines(other).map(({ optionId: _optionId, ...rest }) => rest),
    );
    expect(lines(one).map((line) => line["label"])).toEqual([bag.label, priority.label]);
  });
});

describe("bookings.getAncillaries [OBE-185]", () => {
  it("stays deferred: BookingAncillaryOptions.extras is in the contract and no handler fills it before OBE-213", async () => {
    const res = await request(api.server)
      .get(`/v1/bookings/${newId("bkg")}/ancillaries`)
      .set({ "X-Api-Key": alphaSk });

    expect([res.status, (res.body as { error: { code: string } }).error.code]).toEqual([
      501,
      "NOT_IMPLEMENTED",
    ]);
  });
});
