// Price and re-price through the ingestion engine against PostgreSQL 16, Redis 7 and the Amadeus stub (OBE-120, its
// step 6; multi-supplier plan §4.1, plan key E2-13; ota/docs/flows/search-and-price.md §2 step 7). The three calls of
// Flight Offers Price of priced-offers.service.ts (flights.price, the re-price of checkout.complete and the later loads
// of a priced offer) go through the engine's Price action to the source of their rows, today the tenant's Amadeus
// connection, and the Amadeus adapter's price call builds the request as before and classifies the answer. This file
// pins each outcome as the API answers it: `priced` (stored as before: the request the adapter sent, the supplier's
// answer and price, with no hook handler bound, `NO_HOOK_BINDINGS`), `sold_out` (`409 SOLD_OUT`; a load `410
// OFFER_EXPIRED`), `refused` (a request the adapter cannot build: today's `400 VALIDATION_FAILED`, nothing sent) and
// `unavailable` (Amadeus's server error: `502 SUPPLIER_ERROR`); the re-price; the refusal of offers of two supply
// sources (`422 OFFER_COMBINATION_INVALID`, `details.reason` `different_source`) before any supplier call; and a
// re-price or a load of a priced offer whose row names another source, refused before any call. The flows of before the
// engine stay pinned by test/integration/shopping/pricing.int.test.ts and the golden comparison
// (golden-shopping.int.test.ts), unchanged.
//
// The platform rows (the Velexis test Amadeus account, the tenant alpha, its connection, its key) are written in one
// setup function, `writePlatformRows`: the account with X-075's builder (`insertAmadeusAccountRow` of
// test/builders/platform-rows.ts) and alpha's connection with `setAmadeusConnection` of test/helpers, which writes
// through the same builders (the lead's ruling S18, applied at the merge). The re-price is called on the API's
// `PricedOffersService` in a tenant context, as checkout.complete calls it (the booking orchestrator).
//
// 2026-12-02 (OBE-190; ruling T): the API's engine binds one handler, the supplier selection at Search's pre-action;
// no handler is bound to a point of Price, and this file writes no rule, so every assertion holds as before. Only the
// first test's expected bindings change by design.
// 2026-12-02 (OBE-191; ruling T): the API's engine also binds the carrier rules at the post-action points of Search and
// of Price; this file writes no rule, so every carrier is on, the handler changes no answer, and every assertion holds
// as before. Only the first test's expected bindings change by design again.
// 2026-12-19 (OBE-192; ruling T; the owner's yes of 2026-12-19 puts this file in its Files, gap A): the API's engine
// also binds the price rules after the carrier rules, at the post-action points of Search and of Price; this file
// writes no rule, so no price is adjusted, the stored answer and its snapshot (version 2) are as before, and every
// assertion holds. Only the first test's two expected lists of bindings change by design.
// 2026-12-17 (OBE-162; ruling T; its step 1, the lead's ruling S12): every new priced offer, an Amadeus one included,
// holds a pricing snapshot in version 2, so the stored answer's snapshot version is 2; every other assertion holds as
// before.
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
import { startAmadeusStub, stubScenario, type AmadeusStub } from "@velexis/testing/amadeus";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { newId } from "../../../src/common/ids";
import { jobTenant } from "../../../src/jobs/fan-out";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { PricedOffersService } from "../../../src/shopping/priced-offers.service";
import { NO_HOOK_BINDINGS, SUPPLY_HOOK_BINDINGS, type HookBinding } from "../../../src/supply/engine";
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

/** The net grand total of the search fixture's offer 2, the offer the tests price (no markup rule but the default). */
const NET = "98.47";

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

/** The priced offers of alpha that priced `offerId`, oldest first. */
async function pricedRowsOf(offerId: string) {
  return await tenantTx(tenantDb, "tenant_alpha", (trx) =>
    trx
      .selectFrom("priced_offers")
      .select([
        "id",
        "supplier",
        "parent_priced_offer_id",
        "amadeus_request",
        "response",
        "net_total",
        "selling_total",
      ])
      .where("offer_id", "=", offerId)
      .orderBy("created_at")
      .execute(),
  );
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

/** Re-prices the priced offer `pricedOfferId` as checkout.complete does, in a tenant context of alpha. */
async function reprice(pricedOfferId: string) {
  const tenant = await api.app.get(PlatformCache, { strict: false }).tenantById(alphaId);
  if (tenant === null) {
    throw new Error("alpha is not readable");
  }
  const requestId = `price-engine-${randomBytes(4).toString("hex")}`;
  return await api.app
    .get(TenantContext, { strict: false })
    .run(jobTenant(tenant, { id: requestId, name: "price-engine" }), () =>
      api.app
        .get(PricedOffersService, { strict: false })
        .repriceForCheckout({ pricedOfferId, bookingId: newId("bkg") }),
    );
}

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operationId, statuses] of [
    ["createFlightSearch", [201]],
    ["priceFlightOffers", [201, 400, 409, 422, 502]],
    ["getPricedOfferAncillaries", [200, 410]],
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

describe("flights.price through the engine", () => {
  it("prices through the engine with no rule written, so no bound hook changes it, and stores what the source sent and answered, as before [OBE-120 AC1]", async () => {
    // No handler is bound to any hook point of Price: the engine passes the adapter's answer on as it came. Ruling T
    // (OBE-190's note of 2026-12-02): until OBE-190 the API bound no handler at all; it now binds the supplier
    // selection, at Search's pre-action alone, and this file writes no rule. Ruling T (OBE-191's note of 2026-12-02):
    // since OBE-191 the carrier rules are bound at Price's post-action too; with no rule they change no answer, so the
    // adapter's answer is still passed on as it came (the assertions below). Ruling T (OBE-192, 2026-12-19): and the
    // price rules after them, at the post-action points of Search and of Price; with no rule they change no price.
    const bindings = api.app.get<readonly HookBinding[]>(SUPPLY_HOOK_BINDINGS, { strict: false });
    expect(
      bindings.filter(({ action }) => action === "price").map(({ name, hook }) => `${name} ${hook}`),
    ).toEqual(["carrier rules post-action", "price rules post-action"]);
    expect(bindings.map(({ hook, action }) => `${action} ${hook}`)).toEqual([
      "search pre-action",
      "search post-action",
      "price post-action",
      "search post-action",
      "price post-action",
    ]);
    expect(NO_HOOK_BINDINGS).toEqual([]);
    const { searchId, offerId } = await offerToPrice();
    const payload = await storedPayload(offerId);
    stub.clearRequests();

    const res = await price({ offerIds: [offerId], include: [], fareRules: false });

    expect(res.status).toBe(201);
    expectResponseToMatch("priceFlightOffers", res);
    expect(pricingCalls()).toHaveLength(1);
    const [row] = await pricedRowsOf(offerId);
    // The request the adapter built from the stored offer and the body, as buildPricingRequest built it before.
    const sent = {
      data: {
        type: "flight-offers-pricing",
        flightOffers: [payload],
        additionalInformation: { fareRules: false },
      },
    };
    expect(row?.amadeus_request).toEqual(sent);
    // The supplier's answer, with the pricing snapshot beside it, and the supplier's price: nothing adjusted it.
    expect(row?.response).toMatchObject({ data: { flightOffers: [{ price: { grandTotal: NET } }] } });
    expect(row?.response).toHaveProperty("velexis.version", 2);
    expect(row?.net_total).toBe(NET);
    const [logged] = await callsOf("flights.price");
    expect(logged).toMatchObject({
      search_id: searchId,
      amadeus_operation_id: "quoteAirOffers",
      outcome: "success",
    });
    expect(logged?.request_body).toEqual(sent);
  });

  it("answers sold_out with today's 409 SOLD_OUT and stores nothing [OBE-120 AC1]", async () => {
    const { offerId } = await offerToPrice();
    stub.clearRequests();

    const res = await price({ offerIds: [offerId] }, stubScenario("sold-out"));

    expect(res.status).toBe(409);
    expectResponseToMatch("priceFlightOffers", res);
    expect(res.body).toMatchObject({ error: { code: "SOLD_OUT" } });
    expect(pricingCalls()).toHaveLength(1);
    expect(await pricedRowsOf(offerId)).toEqual([]);
  });

  it("answers refused with today's error for a request the adapter cannot build, and sends nothing [OBE-120 AC1]", async () => {
    const { offerId } = await offerToPrice();
    stub.clearRequests();

    const res = await price({ offerIds: [offerId], travelers: [{ id: "7", dateOfBirth: "1990-02-15" }] });

    expect(res.status).toBe(400);
    expectResponseToMatch("priceFlightOffers", res);
    expect(res.body).toMatchObject({
      error: {
        code: "VALIDATION_FAILED",
        fieldErrors: [{ path: "/travelers/0/id", code: "unknown_traveler" }],
      },
    });
    expect(pricingCalls()).toEqual([]);
    expect(await pricedRowsOf(offerId)).toEqual([]);
  });

  it("answers unavailable with today's 502 SUPPLIER_ERROR for Amadeus's server error, and stores nothing [OBE-120 AC1]", async () => {
    const { offerId } = await offerToPrice();
    stub.clearRequests();

    const res = await price({ offerIds: [offerId] }, stubScenario("server-error"));

    expect(res.status).toBe(502);
    expectResponseToMatch("priceFlightOffers", res);
    expect(res.body).toMatchObject({ error: { code: "SUPPLIER_ERROR" } });
    expect(pricingCalls().length).toBeGreaterThan(0);
    expect(await pricedRowsOf(offerId)).toEqual([]);
  });

  it("refuses offers of two supply sources of one search with 422 OFFER_COMBINATION_INVALID, different_source, before any supplier call [OBE-120 AC3]", async () => {
    const { offerId, others } = await offerToPrice();
    const otherSource = others.get("3") ?? "";
    // One search may hold the offers of several sources (OBE-115); the second offer's row names another one.
    await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx.updateTable("flight_offers").set({ supplier: "fake" }).where("id", "=", otherSource).execute(),
    );
    stub.clearRequests();

    const res = await price({ offerIds: [offerId, otherSource] });

    expect(res.status).toBe(422);
    expectResponseToMatch("priceFlightOffers", res);
    expect(res.body).toMatchObject({
      error: {
        code: "OFFER_COMBINATION_INVALID",
        details: { offerIds: [offerId, otherSource], reason: "different_source" },
      },
    });
    expect(pricingCalls()).toEqual([]);
    expect(await pricedRowsOf(offerId)).toEqual([]);
  });
});

describe("the re-price and the later loads through the engine", () => {
  it("re-prices a priced offer as a child, through the engine to the priced offer's source [OBE-120 AC1]", async () => {
    const { offerId } = await offerToPrice();
    const priced = await price({ offerIds: [offerId], include: [] });
    expect(priced.status).toBe(201);
    const pricedOfferId = (priced.body as { id: string }).id;
    const payload = await storedPayload(offerId);
    stub.clearRequests();

    const repriced = await reprice(pricedOfferId);

    expect(repriced.previous.row.id).toBe(pricedOfferId);
    expect(pricingCalls()).toHaveLength(1);
    const rows = await pricedRowsOf(offerId);
    expect(rows).toHaveLength(2);
    const child = rows[1];
    expect(child).toMatchObject({ id: repriced.current.row.id, parent_priced_offer_id: pricedOfferId });
    // The request of before the engine: the stored offer, no travellers, the snapshot's fareRules.
    expect(child?.amadeus_request).toEqual({
      data: {
        type: "flight-offers-pricing",
        flightOffers: [payload],
        additionalInformation: { fareRules: true },
      },
    });
    expect(child?.net_total).toBe(NET);
    expect(await callsOf("checkout.complete")).toMatchObject([
      { amadeus_operation_id: "quoteAirOffers", outcome: "success" },
    ]);
  });

  it("answers a re-price whose fare is gone with today's 409 SOLD_OUT, and stores no child [OBE-120 AC1]", async () => {
    const { offerId } = await offerToPrice();
    const priced = await price({ offerIds: [offerId], include: [] });
    expect(priced.status).toBe(201);
    const pricedOfferId = (priced.body as { id: string }).id;
    // The re-price runs outside an HTTP request: the stub's default scenario answers it.
    stub.setDefaultScenario("sold-out");

    await expect(reprice(pricedOfferId)).rejects.toMatchObject({ code: "SOLD_OUT", status: 409 });

    expect(await pricedRowsOf(offerId)).toHaveLength(1);
  });

  it("loads the ancillaries of a priced offer through the engine, and answers a gone fare with 410 OFFER_EXPIRED [OBE-120 AC1]", async () => {
    const { offerId } = await offerToPrice();
    const priced = await price({ offerIds: [offerId], include: [] });
    expect(priced.status).toBe(201);
    const pricedOfferId = (priced.body as { id: string }).id;
    const { offerId: goneOfferId } = await offerToPrice();
    const gone = await price({ offerIds: [goneOfferId], include: [] });
    expect(gone.status).toBe(201);
    stub.clearRequests();

    const loaded = await read(`/v1/priced-offers/${pricedOfferId}/ancillaries`);
    stub.setDefaultScenario("sold-out");
    const expired = await read(`/v1/priced-offers/${(gone.body as { id: string }).id}/ancillaries`);

    expect(loaded.status).toBe(200);
    expectResponseToMatch("getPricedOfferAncillaries", loaded);
    // OBE-185 (ruling T; the contract's AncillaryCatalogue.checkedBags: "For a Velexis source this list is empty, …"):
    // this tenant's source is Velexis's, so the loaded options are counted in `extras`, where they were in `checkedBags`.
    expect((loaded.body as { checkedBags: unknown[] }).checkedBags).toEqual([]);
    expect((loaded.body as { extras: unknown[] }).extras.length).toBeGreaterThan(0);
    expect(expired.status).toBe(410);
    expectResponseToMatch("getPricedOfferAncillaries", expired);
    expect(expired.body).toMatchObject({ error: { code: "OFFER_EXPIRED" } });
    expect(pricingCalls()).toHaveLength(2);
    expect(await callsOf("flights.getAncillaries")).toHaveLength(2);
  });

  it("refuses a re-price and a load of a priced offer whose row names another source, before any supplier call: the call follows the row [OBE-120 AC1]", async () => {
    const { offerId } = await offerToPrice();
    const priced = await price({ offerIds: [offerId], include: [] });
    expect(priced.status).toBe(201);
    const pricedOfferId = (priced.body as { id: string }).id;
    // The priced offer's row names a source this release has no reader or adapter for.
    await tenantTx(tenantDb, "tenant_alpha", (trx) =>
      trx.updateTable("priced_offers").set({ supplier: "fake" }).where("id", "=", pricedOfferId).execute(),
    );
    stub.clearRequests();

    await expect(reprice(pricedOfferId)).rejects.toThrow(/"fake"/);
    const loaded = await read(`/v1/priced-offers/${pricedOfferId}/ancillaries`);

    expect(loaded.status).toBe(500);
    expect(loaded.body).toMatchObject({ error: { code: "INTERNAL_ERROR" } });
    expect(stub.requests()).toEqual([]);
    expect(await pricedRowsOf(offerId)).toHaveLength(1);
  });
});
