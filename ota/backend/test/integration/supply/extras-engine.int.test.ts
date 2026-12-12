// The extras through the ingestion engine against PostgreSQL 16, Redis 7 and the Amadeus stub (OBE-130, its step 5;
// multi-supplier plan §4.1, the row "Price, extras", §4.2, the capability "Extras", and §4.11, plan key E3-07). The
// catalogue's later load (flights.getAncillaries) and the price with selections go through the engine to the source of
// the priced offer's row, today the tenant's Amadeus connection: this file pins the load's request and the price with
// selections' request as they were sent before the engine (their bytes are pinned by extras-call.test.ts), with their
// call log rows, and proves that a source whose declaration sells no extras gets no extras step: an empty catalogue
// with no adapter call and no `supplier_requests` row, `422 ANCILLARY_NOT_AVAILABLE` for a selection, and an engine
// that refuses its price with selections before any call. The declaration is the only thing the test changes (the
// registered Amadeus adapter's `capabilities`, put back after each test): the code tests no supplier's name.
// checkout.setAncillaries and checkout.complete with extras stay pinned by
// test/integration/checkout/ancillaries.int.test.ts and test/integration/bookings/complete-stripe.int.test.ts,
// unchanged. 2026-12-01 (OBE-130's review): the catalogue's load is proven to be the adapter's extras catalogue (a spy
// on it), and the price with selections of checkout.setAncillaries asks for the base's `fareRules` and the child priced
// offer keeps them.
//
// The platform rows (the Velexis test Amadeus account, the tenant alpha, its connection, its key) are written in one
// setup function, `writePlatformRows`, with X-075's builder (`insertAmadeusAccountRow`) and `setAmadeusConnection` of
// test/helpers (the lead's ruling S18), as in price-engine.int.test.ts.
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
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { newId } from "../../../src/common/ids";
import { jobTenant } from "../../../src/jobs/fan-out";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { AmadeusAdapter } from "../../../src/supply/adapters/amadeus/amadeus.adapter";
import { SupplyEngine, type ExtrasPriceAnswer } from "../../../src/supply/engine";
import type { ExtrasPriceQuery } from "../../../src/supply/interface";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** A one-way SIMPLE search Madrid → Paris Orly for one adult. */
const SIMPLE = Object.freeze({
  mode: "simple",
  originLocationCode: "MAD",
  destinationLocationCode: "ORY",
  departureDate: "2027-01-15",
  adults: 1,
});

/**
 * The last ticketing day of the offers the tests price, 60 days ahead: the stub echoes the posted offers, whose fixture
 * date would bound a priced offer's expiry (as in pricing.int.test.ts).
 */
const LAST_TICKETING_DATE = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
let alphaId: string;
let alphaSk: string;

/** Issues a secret test key of a tenant as the platform does. */
async function issueKey(tenantId: string): Promise<string> {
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
    })
    .execute();
  return key;
}

/**
 * Every platform row of the file, in one place (the lead's ruling S18): the Velexis test Amadeus account with the
 * stub's credentials, the tenant alpha of the template's schema, its connection on that account
 * (`setAmadeusConnection`) and its secret key.
 */
async function writePlatformRows(clientId: string, secret: string): Promise<void> {
  const accountId = newId("ama");
  const { ciphertext, kekId } = await encryptValue(secret, {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${accountId}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id: accountId,
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: clientId,
    client_secret_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
  });
  alphaId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: alphaId, key: "alpha", name: "alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  await setAmadeusConnection(
    { migrator, publisher: redis.client },
    { tenantId: alphaId, source: "velexis", amadeusAccountId: accountId, officeIds: [office] },
  );
  alphaSk = await issueKey(alphaId);
}

const idempotencyKey = (): string => randomBytes(16).toString("hex");

const price = (body: unknown, headers: Readonly<Record<string, string>> = {}) =>
  request(api.server)
    .post("/v1/priced-offers")
    .set({ "X-Api-Key": alphaSk, "Idempotency-Key": idempotencyKey(), ...headers })
    .send(body as object);

const read = (path: string) => request(api.server).get(path).set({ "X-Api-Key": alphaSk });

const pricingCalls = () =>
  stub.requests().filter((entry) => entry.operation === "quoteAirOffers" && entry.status !== undefined);

/** Offer 2 of a new search of alpha and the ids of the search's offers by Amadeus id (a new day for each search). */
let searchCount = 0;
async function offerToPrice(): Promise<{ searchId: string; offerId: string; others: Map<string, string> }> {
  searchCount += 1;
  const date = new Date(Date.UTC(2027, 2, 1) + searchCount * 86_400_000).toISOString().slice(0, 10);
  const res = await request(api.server)
    .post("/v1/flight-searches")
    .set({ "X-Api-Key": alphaSk, "Idempotency-Key": idempotencyKey() })
    .send({ ...SIMPLE, departureDate: date });
  expect(res.status).toBe(201);
  const searchId = (res.body as { id: string }).id;
  const rows = await tenantTx(tenantDb, "tenant_alpha", async (trx) => {
    await trx
      .updateTable("flight_offers")
      .set({
        payload: sql`jsonb_set(payload, '{lastTicketingDate}', to_jsonb(${LAST_TICKETING_DATE}::text))`,
        last_ticketing_date: LAST_TICKETING_DATE,
      })
      .where("search_id", "=", searchId)
      .execute();
    return await trx
      .selectFrom("flight_offers")
      .select(["id", "amadeus_offer_id"])
      .where("search_id", "=", searchId)
      .$narrowType<{ amadeus_offer_id: string }>()
      .execute();
  });
  const others = new Map(rows.map((row) => [row.amadeus_offer_id, row.id]));
  const offerId = others.get("2") ?? "";
  expect(offerId).toMatch(/^off_/);
  return { searchId, offerId, others };
}

/** The stored offer's payload, as the adapter sends it. */
async function storedPayload(offerId: string): Promise<unknown> {
  const row = await tenantTx(tenantDb, "tenant_alpha", (trx) =>
    trx.selectFrom("flight_offers").select("payload").where("id", "=", offerId).executeTakeFirstOrThrow(),
  );
  return row.payload;
}

/** The call log rows of alpha of `operation`, oldest first. */
async function callsOf(operation: string) {
  return await tenantTx(tenantDb, "tenant_alpha", (trx) =>
    trx
      .selectFrom("supplier_requests")
      .select(["operation", "search_id", "booking_id", "amadeus_operation_id", "request_body", "outcome"])
      .where("operation", "=", operation)
      .orderBy("created_at")
      .execute(),
  );
}

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operationId, statuses] of [
    ["createFlightSearch", [201]],
    ["priceFlightOffers", [201]],
    ["getPricedOfferAncillaries", [200]],
    ["createCheckout", [201]],
    ["setCheckoutAncillaries", [200, 422]],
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
  const clientId = `velexis-test-${randomBytes(4).toString("hex")}`;
  const secret = randomBytes(24).toString("base64url");
  await writePlatformRows(clientId, secret);
  await tenantTx(tenantDb, "tenant_alpha", async (trx) => {
    await seedStorefrontSettings(trx, { name: "Alpha Travel", defaultCurrency: "EUR", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
  });
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret: secret } });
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
  stub.clearRequests();
});

/** The Amadeus adapter the registry holds, and its declaration as the code states it. */
function amadeusAdapter(): AmadeusAdapter {
  return api.app.get(AmadeusAdapter, { strict: false });
}

/** Runs `work` with the Amadeus adapter declaring no extras (neither bags nor seats), and puts the declaration back. */
async function withoutExtras<T>(work: () => Promise<T>): Promise<T> {
  const adapter = amadeusAdapter();
  const declared = adapter.capabilities;
  Object.defineProperty(adapter, "capabilities", {
    value: { ...declared, extras: { bags: false, seats: false, afterBooking: false } },
    configurable: true,
    writable: true,
  });
  try {
    return await work();
  } finally {
    Object.defineProperty(adapter, "capabilities", { value: declared, configurable: true, writable: true });
  }
}

/** Prices offer 2 of a new search of alpha with `include` empty, so that no catalogue is stored with it. */
async function pricedWithoutCatalogue(): Promise<{
  pricedOfferId: string;
  offerId: string;
  searchId: string;
}> {
  const { searchId, offerId } = await offerToPrice();
  const res = await price({ offerIds: [offerId], include: [], fareRules: false });
  expect(res.status).toBe(201);
  return { pricedOfferId: (res.body as { id: string }).id, offerId, searchId };
}

/** The price with selections as checkout.setAncillaries asks it, through the API's engine in a tenant context of alpha. */
async function priceWithExtras(query: ExtrasPriceQuery, searchId: string): Promise<ExtrasPriceAnswer> {
  const tenant = await api.app.get(PlatformCache, { strict: false }).tenantById(alphaId);
  if (tenant === null) {
    throw new Error("alpha is not readable");
  }
  const requestId = `extras-engine-${randomBytes(4).toString("hex")}`;
  return await api.app
    .get(TenantContext, { strict: false })
    .run(jobTenant(tenant, { id: requestId, name: "extras-engine" }), () =>
      api.app.get(SupplyEngine, { strict: false }).priceWithExtras(
        {
          tenantId: alphaId,
          environment: "test",
          operation: "checkout.setAncillaries",
          requestId,
          searchId,
          signal: new AbortController().signal,
        },
        { supplier: "amadeus" },
        query,
      ),
    );
}

/** The price with one 23 kg checked bag for traveller "1" on the first segment of the stored offer `offerId`. */
async function bagQuery(
  offerId: string,
): Promise<{ query: ExtrasPriceQuery; payload: Record<string, unknown> }> {
  const payload = (await storedPayload(offerId)) as Record<string, unknown>;
  const pricing = (
    payload["travelerPricings"] as Array<{
      travelerId: string;
      fareDetailsBySegment: Array<{ segmentId: string }>;
    }>
  )[0];
  const segmentId = pricing?.fareDetailsBySegment[0]?.segmentId ?? "";
  return {
    payload,
    query: {
      offers: [
        {
          id: offerId,
          supplierOfferRef: String(payload["id"]),
          payload,
          travelerIds: [pricing?.travelerId ?? ""],
          currency: "EUR",
        },
      ],
      extras: [
        {
          index: 0,
          type: "CHECKED_BAGS",
          supplierOfferRef: String(payload["id"]),
          travelerId: pricing?.travelerId ?? "",
          segmentIds: [segmentId],
          quantity: 1,
          weight: 23,
          weightUnit: "KG",
          serviceName: null,
          seatNumber: null,
        },
      ],
      travelers: [],
      fareRules: false,
      forceClass: false,
    },
  };
}

describe("the extras catalogue through the engine", () => {
  it("loads the catalogue through the engine with the load's request of before, one call and its call log row [OBE-130 AC3]", async () => {
    const { pricedOfferId, offerId, searchId } = await pricedWithoutCatalogue();
    const payload = await storedPayload(offerId);
    stub.clearRequests();
    // The load is the source's extras catalogue (the engine's extrasCatalogue), not a plain Price of the same request.
    const catalogueCall = vi.spyOn(amadeusAdapter().extras, "catalogue");

    let res: Awaited<ReturnType<typeof read>>;
    let catalogueCalls: number;
    try {
      res = await read(`/v1/priced-offers/${pricedOfferId}/ancillaries`);
    } finally {
      // Counted before the restore, which clears the spy's calls.
      catalogueCalls = catalogueCall.mock.calls.length;
      catalogueCall.mockRestore();
    }

    expect(res.status).toBe(200);
    expectResponseToMatch("getPricedOfferAncillaries", res);
    // OBE-185 (ruling T; the contract's AncillaryCatalogue.checkedBags: "For a Velexis source this list is empty, …"):
    // this tenant's source is Velexis's, so the loaded options are counted in `extras`, where they were in `checkedBags`.
    expect((res.body as { checkedBags: unknown[] }).checkedBags).toEqual([]);
    expect((res.body as { extras: unknown[] }).extras.length).toBeGreaterThan(0);
    expect(catalogueCalls).toBe(1);
    expect(pricingCalls()).toHaveLength(1);
    const logged = (await callsOf("flights.getAncillaries")).filter((row) => row.search_id === searchId);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ amadeus_operation_id: "quoteAirOffers", outcome: "success" });
    // The call log row holds the request as sent (jsonb keeps no key order; extras-call.test.ts pins the bytes).
    expect(logged[0]?.request_body).toEqual({
      data: {
        type: "flight-offers-pricing",
        flightOffers: [payload],
        additionalInformation: { fareRules: false },
      },
    });
  });

  it("answers an empty catalogue with no adapter call and no call log row for a source that sells no extras [OBE-130 AC1]", async () => {
    const { pricedOfferId, searchId } = await pricedWithoutCatalogue();
    stub.clearRequests();

    const res = await withoutExtras(() => read(`/v1/priced-offers/${pricedOfferId}/ancillaries`));

    expect(res.status).toBe(200);
    expectResponseToMatch("getPricedOfferAncillaries", res);
    expect(res.body).toMatchObject({
      pricedOfferId,
      checkedBags: [],
      cabinBags: [],
      otherServices: [],
      seats: [],
      seatsSupported: false,
      // OBE-185: the neutral list is empty too, so the storefront skips the extras step.
      extras: [],
    });
    expect((res.body as { segments: unknown[] }).segments.length).toBeGreaterThan(0);
    expect(pricingCalls()).toHaveLength(0);
    expect((await callsOf("flights.getAncillaries")).filter((row) => row.search_id === searchId)).toEqual([]);
    // With the declaration back, the same priced offer loads its catalogue: the declaration alone decided.
    expect((await read(`/v1/priced-offers/${pricedOfferId}/ancillaries`)).status).toBe(200);
    expect(pricingCalls()).toHaveLength(1);
  });

  it("answers a selection for such a source 422 ANCILLARY_NOT_AVAILABLE before any price call [OBE-130 AC1]", async () => {
    const { pricedOfferId } = await pricedWithoutCatalogue();
    const created = await request(api.server)
      .post("/v1/checkouts")
      .set({ "X-Api-Key": alphaSk, "Idempotency-Key": idempotencyKey() })
      .send({ pricedOfferId });
    expect(created.status).toBe(201);
    stub.clearRequests();

    const res = await withoutExtras(() =>
      request(api.server)
        .put(`/v1/checkouts/${(created.body as { id: string }).id}/ancillaries`)
        .set({ "X-Api-Key": alphaSk })
        .send({ selections: [{ type: "CHECKED_BAGS", travelerId: "1", quantity: 1 }] }),
    );

    expect(res.status).toBe(422);
    expectResponseToMatch("setCheckoutAncillaries", res);
    expect(res.body).toMatchObject({
      error: { code: "ANCILLARY_NOT_AVAILABLE", details: { selectionIndex: 0, reason: "unknown_option" } },
    });
    expect(pricingCalls()).toHaveLength(0);
  });
});

describe("the price with selections through the engine", () => {
  it("sends today's request to the row's source and logs it with the search; extras-call.test.ts pins its bytes [OBE-130 AC3]", async () => {
    const { offerId, searchId } = await pricedWithoutCatalogue();
    const { query, payload } = await bagQuery(offerId);
    stub.clearRequests();

    const answer = await priceWithExtras(query, searchId);

    expect(answer.outcome).toBe("priced");
    expect(pricingCalls()).toHaveLength(1);
    const offer = structuredClone(payload) as {
      travelerPricings: Array<{ fareDetailsBySegment: Array<Record<string, unknown>> }>;
    };
    for (const pricing of offer.travelerPricings) {
      for (const detail of pricing.fareDetailsBySegment) {
        delete detail["additionalServices"];
      }
    }
    const first = offer.travelerPricings[0]?.fareDetailsBySegment[0];
    if (first !== undefined) {
      first["additionalServices"] = { chargeableCheckedBags: { quantity: 1, weight: 23, weightUnit: "KG" } };
    }
    const sent = {
      data: {
        type: "flight-offers-pricing",
        flightOffers: [offer],
        additionalInformation: { fareRules: false },
      },
    };
    const logged = (await callsOf("checkout.setAncillaries")).filter((row) => row.search_id === searchId);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ amadeus_operation_id: "quoteAirOffers", outcome: "success" });
    // jsonb keeps no key order: the row equals the request as sent; extras-call.test.ts pins its bytes.
    expect(logged[0]?.request_body).toEqual(sent);
    if (answer.outcome === "priced") {
      expect(answer.storedRequest).toEqual(sent);
    }
  });

  it("asks for the base's fareRules through checkout.setAncillaries and keeps them on the child priced offer [OBE-130]", async () => {
    const { offerId, searchId } = await offerToPrice();
    const priced = await price({ offerIds: [offerId], include: ["bags", "other-services"], fareRules: true });
    expect(priced.status).toBe(201);
    const pricedOfferId = (priced.body as { id: string }).id;
    const catalogue = await read(`/v1/priced-offers/${pricedOfferId}/ancillaries`);
    expect(catalogue.status).toBe(200);
    // OBE-185 (ruling T; AncillaryCatalogue.checkedBags, rule 3.4's sentence): the bag is the first option of `extras`,
    // where it was the first of `checkedBags` (a Velexis source's lists are empty).
    const [bag] = (catalogue.body as { extras: Array<{ id: string; kind: string }> }).extras;
    expect(bag?.kind).toBe("bag");
    expect(bag?.id).toMatch(/^anc_/);
    const created = await request(api.server)
      .post("/v1/checkouts")
      .set({ "X-Api-Key": alphaSk, "Idempotency-Key": idempotencyKey() })
      .send({ pricedOfferId });
    expect(created.status).toBe(201);
    stub.clearRequests();

    const res = await request(api.server)
      .put(`/v1/checkouts/${(created.body as { id: string }).id}/ancillaries`)
      .set({ "X-Api-Key": alphaSk })
      .send({ selections: [{ optionId: bag?.id, travelerId: "1" }] });

    expect(res.status).toBe(200);
    expectResponseToMatch("setCheckoutAncillaries", res);
    expect(pricingCalls()).toHaveLength(1);
    const logged = (await callsOf("checkout.setAncillaries")).filter((row) => row.search_id === searchId);
    expect(logged).toHaveLength(1);
    expect(logged[0]?.request_body).toMatchObject({ data: { additionalInformation: { fareRules: true } } });
    const childId = (res.body as { pricedOfferId: string }).pricedOfferId;
    const child = await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx
        .selectFrom("priced_offers")
        .select([
          "parent_priced_offer_id as parent",
          sql<unknown>`amadeus_request #> '{data,additionalInformation,fareRules}'`.as("asked"),
          sql<unknown>`response #> '{velexis,fareRules}'`.as("kept"),
        ])
        .where("id", "=", childId)
        .executeTakeFirstOrThrow(),
    );
    expect(child).toEqual({ parent: pricedOfferId, asked: true, kept: true });
  });

  it("refuses the price with selections of a source that sells no extras before any call [OBE-130 AC1]", async () => {
    const { offerId, searchId } = await pricedWithoutCatalogue();
    const { query } = await bagQuery(offerId);
    stub.clearRequests();

    await expect(withoutExtras(() => priceWithExtras(query, searchId))).rejects.toThrow("declares no extras");

    expect(pricingCalls()).toHaveLength(0);
    expect((await callsOf("checkout.setAncillaries")).filter((row) => row.search_id === searchId)).toEqual(
      [],
    );
  });
});
