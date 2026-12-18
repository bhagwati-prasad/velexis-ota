// The pricing snapshot in version 1 and version 2, against PostgreSQL 16, Redis 7 and the Amadeus stub (OBE-119;
// multi-supplier plan §4.1 and §4.2, plan key E2-12; OADR-0005 point 8, dated note of 2026-11-29; conventions §9).
// This release writes version 2 (`response.velexis`, each offer entry and the fare-rules load named by the supplier
// offer reference; OBE-162, its first writer) and reads version 1 (each offer named by its Amadeus offer id, as the
// releases before OBE-162 wrote it) and version 2 alike. The file proves it through the API:
//   - a priced offer as today's code writes it (flights.price, version 2), and a copy of the same row whose snapshot is
//     stored in version 1 (the same offers, the entries renamed back), are answered alike by flights.getPricedOffer,
//     flights.getAncillaries, flights.getFareRules (both load from the stub, then read their load), checkout.get of a
//     checkout opened on each, and the re-price of checkout.setAncillaries with a bag;
//   - the loads are stored without rewriting the snapshot: each row keeps its version, and the fare-rules load is keyed
//     by the offer's reference;
//   - the child priced offer of each re-price holds version 2;
//   - a snapshot of an unknown version is refused (`500 INTERNAL_ERROR`).
// 2026-12-17 (OBE-162 step 1; the owner's "Yes, all of them" of 2026-12-17 puts this file in its Files for updated
// expectations): the writer switched to version 2, so the row the API writes is the version 2 one and its copy is
// rewritten into version 1 (`asVersion1`, the inverse of the earlier `asVersion2`); both versions are still read alike
// through every operation of the file, and each row keeps its version.
// The set-up is that of test/integration/checkout/ancillaries.int.test.ts: the template clone, alpha on the Velexis
// test Amadeus account with a secret key, its storefront settings and default markup rule, and the stub's Madrid–Paris
// Orly offer 2 moved to a day 60 days from today, priced without `include` members so that the ancillaries and the fare
// rules are loaded later. Every answer is checked against the OTA document (`expectResponseToMatch`).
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
  type TenantDatabase,
  type TenantDb,
  type Transaction,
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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertAmadeusAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { dateFromToday } from "../../builders/checkouts";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** The day of the priced flight (the stored offer is moved there) and its last ticketing day. */
const FLIGHT_DATE = dateFromToday(60);
const LAST_TICKETING_DATE = dateFromToday(30);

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
let alphaSk: string;

/** Inserts the Velexis test Amadeus account with `secret` encrypted as the platform encrypts it. */
async function insertAccount(clientId: string, secret: string): Promise<string> {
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

/** Inserts alpha, a tenant of the provisioned test schema, and its connection on the shared account. */
async function insertAlpha(): Promise<string> {
  const id = newId("ten");
  const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  await migrator
    .insertInto("platform.tenants")
    .values({ id, key: "alpha", name: "alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: id,
    environment: "test",
    credential_source: "velexis",
    amadeus_account_id: accountId,
    office_ids: [office],
    default_office_id: office,
    queuing_office_id: office,
    owner_office_id: office,
    status: "active",
  });
  return id;
}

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

const idempotencyKey = (): string => randomBytes(16).toString("hex");
const alpha = (extra: Readonly<Record<string, string>> = {}) => ({ "X-Api-Key": alphaSk, ...extra });
const alphaTx = <T>(run: (trx: Transaction<TenantDatabase>) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, "tenant_alpha", run);

/** The number of Flight Offers Price calls the stub answered so far. */
const pricingCalls = (): number =>
  stub.requests().filter((entry) => entry.operation === "quoteAirOffers").length;

/** A priced offer of alpha as today's code writes it: offer 2 of a new search, priced with no `include` member. */
async function pricedAsWritten(): Promise<string> {
  const searched = await request(api.server)
    .post("/v1/flight-searches")
    .set(alpha({ "Idempotency-Key": idempotencyKey() }))
    .send({
      mode: "simple",
      originLocationCode: "MAD",
      destinationLocationCode: "ORY",
      departureDate: dateFromToday(61),
      adults: 1,
    });
  expect(searched.status).toBe(201);
  const searchId = (searched.body as { id: string }).id;
  const offerId = await alphaTx(async (trx) => {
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
    .set(alpha({ "Idempotency-Key": idempotencyKey() }))
    .send({ offerIds: [offerId], include: [] });
  expect(priced.status).toBe(201);
  return (priced.body as { id: string }).id;
}

type JsonObject = Record<string, unknown>;

/** The stored pricing snapshot of a priced offer (`response.velexis`). */
async function storedSnapshot(pricedOfferId: string): Promise<JsonObject> {
  return await alphaTx(async (trx) => {
    const row = await trx
      .selectFrom("priced_offers")
      .select(sql<JsonObject>`response -> 'velexis'`.as("snapshot"))
      .where("id", "=", pricedOfferId)
      .executeTakeFirstOrThrow();
    return row.snapshot;
  });
}

/**
 * A copy of a stored priced offer under a new id, with its snapshot rewritten by `rewrite`: every other column and the
 * rest of the stored answer as they are. Answers the new id.
 */
async function copyWithSnapshot(
  pricedOfferId: string,
  rewrite: (snapshot: JsonObject) => JsonObject,
): Promise<string> {
  const id = newId("prc");
  await alphaTx(async (trx) => {
    const row = await trx
      .selectFrom("priced_offers")
      .select("response")
      .where("id", "=", pricedOfferId)
      .executeTakeFirstOrThrow();
    const response = row.response as JsonObject;
    const rewritten = { ...response, velexis: rewrite(response["velexis"] as JsonObject) };
    await sql`
      INSERT INTO priced_offers
      SELECT (jsonb_populate_record(
        NULL::priced_offers,
        to_jsonb(p) || jsonb_build_object('id', ${id}::text, 'response', ${JSON.stringify(rewritten)}::jsonb)
      )).*
      FROM priced_offers p
      WHERE p.id = ${pricedOfferId}
    `.execute(trx);
  });
  return id;
}

/**
 * Version 2's snapshot as version 1 stored it (the releases before OBE-162): each offer entry named by its Amadeus offer
 * id, the supplier offer reference of an Amadeus offer.
 */
function asVersion1(snapshot: JsonObject): JsonObject {
  const offers = snapshot["offers"] as Array<JsonObject>;
  return {
    ...snapshot,
    version: 1,
    offers: offers.map(({ supplierOfferRef, ...entry }) => ({ ...entry, amadeusOfferId: supplierOfferRef })),
  };
}

/**
 * An answer with what differs from one row to the other replaced: the generated ids (`prc_`, `anc_`, `chk_`, …,
 * numbered by first appearance, so a reference keeps its placeholder; the stored offers' ids are the same in both and
 * keep theirs in the same places), and the times with a zone (loads and checkouts are made at different instants).
 */
function comparable(body: unknown): unknown {
  const seen = new Map<string, string>();
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      const id = /^([a-z]+)_[0-9A-Z]{26}$/.exec(value);
      if (id !== null) {
        const known = seen.get(value) ?? `<${id[1] ?? ""} ${String(seen.size + 1)}>`;
        seen.set(value, known);
        return known;
      }
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) ? "<time>" : value;
    }
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
    }
    return value;
  };
  return walk(body);
}

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operationId, statuses] of [
    ["createFlightSearch", [201]],
    ["priceFlightOffers", [201]],
    ["getPricedOffer", [200, 500]],
    ["getPricedOfferAncillaries", [200]],
    ["getPricedOfferFareRules", [200]],
    ["createCheckout", [201]],
    ["getCheckout", [200]],
    ["setCheckoutAncillaries", [200]],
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
  accountId = await insertAccount(clientId, secret);
  alphaSk = await issueKey(await insertAlpha());
  await alphaTx(async (trx) => {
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
  // Full Amadeus buckets and rate limits, and no single-flight keys from the previous test.
  await redis.client.flushdb();
});

describe("a priced offer stored with a version 1 or a version 2 pricing snapshot (OBE-119)", () => {
  /** The priced offer as written (version 2), and its copy whose snapshot is stored in version 1. */
  let written: string;
  let version1: string;
  /** The checkouts opened on each. */
  const checkouts = new Map<string, { id: string; version: number }>();
  /** The bag option of each priced offer's loaded catalogue. */
  const bags = new Map<string, string>();

  beforeAll(async () => {
    written = await pricedAsWritten();
    version1 = await copyWithSnapshot(written, asVersion1);
  }, 30_000);

  it("is written in version 2 by today's code, each offer named by its supplier offer reference [OBE-119 AC2] [OBE-162 AC2]", async () => {
    const snapshot = await storedSnapshot(written);
    expect(snapshot["version"]).toBe(2);
    expect(snapshot["offers"]).toEqual([expect.objectContaining({ supplierOfferRef: "2" })]);
    expect((snapshot["offers"] as JsonObject[])[0]).not.toHaveProperty("amadeusOfferId");
    const copy = await storedSnapshot(version1);
    expect(copy["version"]).toBe(1);
    expect(copy["offers"]).toEqual([expect.objectContaining({ amadeusOfferId: "2" })]);
    expect((copy["offers"] as JsonObject[])[0]).not.toHaveProperty("supplierOfferRef");
  });

  it("answers flights.getPricedOffer alike for both versions [OBE-119 AC2, AC3]", async () => {
    const answers = [];
    for (const id of [written, version1]) {
      const res = await request(api.server).get(`/v1/priced-offers/${id}`).set(alpha());
      expect(res.status, id).toBe(200);
      expectResponseToMatch("getPricedOffer", res);
      expect((res.body as { id: string }).id).toBe(id);
      answers.push(comparable(res.body));
    }
    expect(answers[1]).toEqual(answers[0]);
  });

  it("loads flights.getAncillaries alike for both and stores the load without rewriting the version [OBE-119 AC2, AC3]", async () => {
    const calls = pricingCalls();
    const answers = [];
    for (const id of [written, version1]) {
      const loaded = await request(api.server).get(`/v1/priced-offers/${id}/ancillaries`).set(alpha());
      expect(loaded.status, id).toBe(200);
      expectResponseToMatch("getPricedOfferAncillaries", loaded);
      // The second call answers from the stored load: the same options, no other Flight Offers Price call.
      const again = await request(api.server).get(`/v1/priced-offers/${id}/ancillaries`).set(alpha());
      expect(again.status, id).toBe(200);
      expect(again.body).toEqual(loaded.body);
      // OBE-185 (ruling T; the contract's AncillaryCatalogue.checkedBags: "For a Velexis source this list is empty, …"):
      // this tenant's source is Velexis's, so the one-bag option is read from `extras`, where it was in `checkedBags`.
      const bag = (
        loaded.body as {
          extras: Array<{ id: string; kind: string; bagType: string | null; maxQuantity: number }>;
        }
      ).extras.find(
        (option) => option.kind === "bag" && option.bagType === "checked" && option.maxQuantity === 1,
      );
      expect(bag, id).toBeDefined();
      bags.set(id, bag?.id ?? "");
      answers.push(comparable(loaded.body));
    }
    expect(pricingCalls()).toBe(calls + 2);
    expect(answers[1]).toEqual(answers[0]);
    expect((await storedSnapshot(written))["version"]).toBe(2);
    const copy = await storedSnapshot(version1);
    expect(copy["version"]).toBe(1);
    expect(copy["offers"]).toEqual([expect.objectContaining({ amadeusOfferId: "2" })]);
    expect(copy["loads"]).toEqual({
      ancillaries: expect.objectContaining({ optionIds: expect.any(Object) }),
    });
  });

  it("loads flights.getFareRules alike for both, the load keyed by the offer's reference [OBE-119 AC2, AC3]", async () => {
    const calls = pricingCalls();
    const answers = [];
    for (const id of [written, version1]) {
      const loaded = await request(api.server).get(`/v1/priced-offers/${id}/fare-rules`).set(alpha());
      expect(loaded.status, id).toBe(200);
      expectResponseToMatch("getPricedOfferFareRules", loaded);
      const again = await request(api.server).get(`/v1/priced-offers/${id}/fare-rules`).set(alpha());
      expect(again.status, id).toBe(200);
      expect(again.body).toEqual(loaded.body);
      answers.push(comparable(loaded.body));
    }
    expect(pricingCalls()).toBe(calls + 2);
    expect(answers[1]).toEqual(answers[0]);
    for (const [id, version] of [
      [written, 2],
      [version1, 1],
    ] as const) {
      const snapshot = await storedSnapshot(id);
      expect(snapshot["version"], id).toBe(version);
      expect((snapshot["loads"] as JsonObject)["fareRules"], id).toEqual(
        expect.objectContaining({ fareRules: expect.any(Object) }),
      );
    }
  });

  it("reads a fare-rules load keyed by the offer's reference alike in both versions [OBE-119 AC2, AC3]", async () => {
    // The stub's answers hold no `fareRules` per offer: the load is given one, keyed by the offer's reference "2".
    const rules = { rules: [{ category: "REFUND", notApplicable: true }] };
    const withRules = (snapshot: JsonObject): JsonObject => {
      const loads = snapshot["loads"] as { fareRules: JsonObject };
      return {
        ...snapshot,
        loads: { ...loads, fareRules: { ...loads.fareRules, fareRules: { "2": rules } } },
      };
    };
    const offerId = ((await storedSnapshot(written))["offers"] as JsonObject[])[0]?.["offerId"];
    const answers = [];
    for (const id of [
      await copyWithSnapshot(written, withRules),
      await copyWithSnapshot(version1, withRules),
    ]) {
      const res = await request(api.server).get(`/v1/priced-offers/${id}/fare-rules`).set(alpha());
      expect(res.status, id).toBe(200);
      expectResponseToMatch("getPricedOfferFareRules", res);
      const body = res.body as { summary: { refundable: boolean | null }; raw: { fareRules: unknown } };
      expect(body.raw.fareRules, id).toEqual([{ offerId, fareRules: rules }]);
      expect(body.summary.refundable, id).toBe(false);
      answers.push(comparable(res.body));
    }
    expect(answers[1]).toEqual(answers[0]);
  });

  it("answers checkout.get alike for a checkout opened on each [OBE-119 AC2, AC3]", async () => {
    const answers = [];
    for (const id of [written, version1]) {
      const created = await request(api.server)
        .post("/v1/checkouts")
        .set(alpha({ "Idempotency-Key": idempotencyKey() }))
        .send({ pricedOfferId: id });
      expect(created.status, id).toBe(201);
      const checkout = created.body as { id: string; version: number };
      checkouts.set(id, checkout);
      const res = await request(api.server).get(`/v1/checkouts/${checkout.id}`).set(alpha());
      expect(res.status, id).toBe(200);
      expectResponseToMatch("getCheckout", res);
      answers.push(comparable(res.body));
    }
    expect(answers[1]).toEqual(answers[0]);
  });

  it("re-prices both alike with a bag (checkout.setAncillaries), each child written in version 2 [OBE-119 AC2, AC3] [OBE-162 AC2]", async () => {
    const answers = [];
    for (const id of [written, version1]) {
      const checkout = checkouts.get(id);
      expect(checkout, id).toBeDefined();
      const res = await request(api.server)
        .put(`/v1/checkouts/${checkout?.id ?? ""}/ancillaries`)
        .set(alpha({ "If-Match": `"${String(checkout?.version ?? 0)}"` }))
        .send({ selections: [{ optionId: bags.get(id), travelerId: "1" }] });
      expect(res.status, id).toBe(200);
      expectResponseToMatch("setCheckoutAncillaries", res);
      const body = res.body as { pricedOfferId: string; basePricedOfferId: string };
      expect(body.basePricedOfferId).toBe(id);
      expect(body.pricedOfferId).not.toBe(id);
      const child = await storedSnapshot(body.pricedOfferId);
      expect(child["version"], id).toBe(2);
      expect(child["offers"], id).toEqual([expect.objectContaining({ supplierOfferRef: "2" })]);
      expect((child["offers"] as JsonObject[])[0], id).not.toHaveProperty("amadeusOfferId");
      answers.push(comparable(res.body));
    }
    expect(answers[1]).toEqual(answers[0]);
    // The base priced offers keep the version they were stored with.
    expect((await storedSnapshot(written))["version"]).toBe(2);
    expect((await storedSnapshot(version1))["version"]).toBe(1);
  });

  it("refuses a priced offer whose snapshot has an unknown version [OBE-119 AC2]", async () => {
    // Today's version 2 entries under a version no release writes.
    const unknown = await copyWithSnapshot(written, (snapshot) => ({ ...snapshot, version: 3 }));

    const res = await request(api.server).get(`/v1/priced-offers/${unknown}`).set(alpha());

    expect(res.status).toBe(500);
    expectResponseToMatch("getPricedOffer", res);
    expect((res.body as { error: { code: string } }).error.code).toBe("INTERNAL_ERROR");
  });
});
