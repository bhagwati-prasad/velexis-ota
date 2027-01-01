// checkout.complete of a PKFare priced offer prices it again before the order, and the order consumes the new price
// reference once (OBE-169 steps 2 and 7; multi-supplier plan §4.10, money rule 1, plan key BM7-03; OADR-0019 items 8 and
// 9; OADR-0020 item 5), against PostgreSQL 16, Redis 7, the PKFare fake with X-064's order side and the fake Stripe API,
// through the API in process (createTestApp). This file pins:
//   - every completion prices again, however fresh the checkout's priced offer is (the PKFare placement asks for it),
//     and books the re-priced offer: its reference consumed once (`consumed_at`), before PreciseBooking left, and the
//     PreciseBooking's call-log row carries the `solutionId` of that offer's stored answer; the checkout's own priced
//     offer is never consumed or sent, and a consumed reference is refused to any later caller (OBE-162's atomic step);
//   - two checkouts of one offer: two re-prices, two consumed references, two PreciseBookings, each after its own
//     booking's PrecisePricing, no priced offer sent twice. The fake answers every PrecisePricing with the same recorded
//     `solutionId` (as the sandbox did, PKF-132) and does not show which reference each PreciseBooking carried, so "no
//     price reference is sent twice" is proven from our side, the consumed priced offers and the call log, with the
//     fake's PreciseBooking counter (the lead's ruling (b) of the block's go note of 2026-12-22);
//   - a re-price that fails (a fare gone, scripted by its code B020; fare rules refused, Penalty scripted S001) sends no
//     PreciseBooking and consumes nothing: the booking fails, `409 SOLD_OUT`;
//   - a re-price at the recorded lower price (precise-pricing/order-c.json) books that reference, with the fake's
//     matching PreciseBooking scenario (order-paid-cancel, the lead's ruling 9 of wave 92), and the order's amounts are
//     the re-priced ones.
// A reference that is used, expired or without a validity is never sent (recordSending's consume answers `false`):
// booking-orchestrator.service.test.ts proves it, since no answer of the API can make the re-priced reference used or
// expired before the order (no answer is derived here). Until OBE-170 every created order ends pending (`504`, the hold
// kept): the PKFare adapter has no Check payable (point 3 (h) of the go note). 2027-01-01 (OBE-170): Check payable sends
// OrderPricing and WalletBalance after PreciseBooking, and with no wallet set the fake answers PKFare's recorded B207,
// which Check payable reads as `unknown`, so every created order still ends pending; PreciseBooking's call-log row is
// read by its operation, and the fake starts at the system time (the API's clock), so the order's two-hour hold is open
// when Check payable asks.
//
// The rows and the API's set-up are those of pkfare-one-order-per-checkout.int.test.ts (see its header), copied here
// because the helpers are outside the block's Files. The scripted refusals and the second recorded pricing are named so.
import { randomBytes, randomUUID } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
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
import {
  FAKE_PARTNER_ID,
  FAKE_PARTNER_KEY,
  ManualClock,
  startPkfareFake,
  type PkfareFake,
} from "@velexis/testing/pkfare";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { PricedOffersRepository } from "../../../src/shopping/priced-offers.repository";
import {
  DEFAULT_PKFARE_LIMITS,
  PKFARE_LIMITS,
  type PkfareLimits,
} from "../../../src/supply/adapters/pkfare/limits";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { buildStripeConfirmation } from "../../builders/bookings";
import { buildContactInput, buildPassport, buildTravelerInput } from "../../builders/checkouts";
import { insertSupplierAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { startFakeStripe, stripeEndpointModule, type FakeStripe } from "../../helpers/fake-stripe";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** The client's time-out of PreciseBooking in this file (limits.ts gives 60 s): a held answer ends at it. */
const PRECISE_BOOKING_TIMEOUT_MS = 2_000;
const SCHEMA = "tenant_beta";
const OPS_EMAIL = "ops@reference-once.example";
const STRIPE_SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
const STRIPE_PUBLISHABLE_KEY = `pk_test_${randomBytes(20).toString("hex")}`;
/** Velexis's contact of PKFare orders (A35): made-up values on reserved names (example.com, Ofcom's drama range). */
const CONTACT = { email: "bookings@ota.example.com", phone: "+44 7700900123", mobile: "7700900123" } as const;

const PKFARE: PkfareLimits = Object.freeze({
  timeoutMs: Object.freeze({
    ...DEFAULT_PKFARE_LIMITS.timeoutMs,
    Shopping: 5_000,
    PrecisePricing: 5_000,
    Penalty: 5_000,
    PreciseBooking: PRECISE_BOOKING_TIMEOUT_MS,
  }),
});

/** A global module that provides the PKFare client's limits to the API. */
function limitsModule(): DynamicModule {
  @Global()
  @Module({})
  class PkfareReferenceOnceLimitsModule {}
  return {
    module: PkfareReferenceOnceLimitsModule,
    providers: [{ provide: PKFARE_LIMITS, useValue: PKFARE }],
    exports: [PKFARE_LIMITS],
    global: true,
  };
}

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let fake: PkfareFake;
let stripe: FakeStripe;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
/** beta's secret key. */
let betaKey = "";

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

/** Every platform row of the file (see the file header). */
async function writePlatformRows(): Promise<void> {
  const pkfareAccountId = newId("sac");
  const sealedKey = await encryptValue(FAKE_PARTNER_KEY, {
    aad: `platform.supplier_accounts.partner_key_ciphertext:${pkfareAccountId}`,
    keys,
  });
  const pkfare = await insertSupplierAccountRow(migrator, {
    id: pkfareAccountId,
    supplier_id: "pkfare",
    environment: "test",
    // Nothing listens there: the environment's override (the fake) wins, and nothing leaves the machine.
    host: "http://127.0.0.1:9",
    partner_id: FAKE_PARTNER_ID,
    partner_key_ciphertext: sealedKey.ciphertext,
    encryption_key_id: sealedKey.kekId,
    status: "active",
    wallet_currency: "USD",
  });
  await migrator
    .updateTable("platform.supplier_environments")
    .set({ sales_enabled: true })
    .where("supplier_id", "=", "pkfare")
    .where("environment", "=", "test")
    .execute();
  const tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: tenantId, key: "beta", name: "Beta Trips", status: "active", plan_code: "early_access" })
    .execute();
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: tenantId,
    provider: "pkfare",
    environment: "test",
    credential_source: "velexis",
    supply_source_id: pkfare.sourceId,
    status: "active",
  });
  await migrator
    .insertInto("platform.payment_provider_connections")
    .values({
      id: newId("ppc"),
      tenant_id: tenantId,
      provider: "stripe",
      environment: "test",
      account_mode: "velexis",
      capture_mode: "manual",
      is_default: true,
      status: "active",
      statement_descriptor_suffix: "BETA TRIPS",
    })
    .execute();
  betaKey = await issueKey(tenantId);
}

/** The API process: on the file's database, Redis and fakes, with Velexis's contact (A35) and the short time-outs. */
async function startApi(): Promise<TestApp> {
  return await createTestApp({
    database: db,
    redis,
    env: {
      PKFARE_BASE_URL_TEST: fake.url,
      PKFARE_CONTACT_EMAIL: CONTACT.email,
      PKFARE_CONTACT_PHONE: CONTACT.phone,
      STRIPE_SECRET_KEY_TEST: STRIPE_SECRET_KEY,
      STRIPE_PUBLISHABLE_KEY_TEST: STRIPE_PUBLISHABLE_KEY,
    },
    imports: [limitsModule(), stripeEndpointModule(stripe.endpoint)],
  });
}

const post = (path: string, body: unknown, key: string = randomUUID()) =>
  request(api.server)
    .post(path)
    .set({ "X-Api-Key": betaKey, "Idempotency-Key": key })
    .send(body as object);

/** Work in beta's schema as the application does it: through tenantTx, as velexis_ota_app. */
const inBeta = <T>(work: (trx: Transaction<TenantDatabase>) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, SCHEMA, work);

/** A one-way SIMPLE search Kuala Lumpur → Bangkok for one adult, in USD, on a day of its own. */
let day = 0;
function simple(): Record<string, unknown> {
  day += 1;
  return {
    mode: "simple",
    originLocationCode: "KUL",
    destinationLocationCode: "BKK",
    departureDate: new Date(Date.UTC(2027, 1, 1) + day * 86_400_000).toISOString().slice(0, 10),
    adults: 1,
  };
}

/** A search of beta on the fake, and the offer the recorded PrecisePricing answers price (position 1, AK892). */
async function searchedOffer(): Promise<string> {
  const searched = await post("/v1/flight-searches", simple());
  expect(searched.status).toBe(201);
  const searchId = (searched.body as { id: string }).id;
  const offers = await inBeta((trx) =>
    trx
      .selectFrom("flight_offers")
      .select("id")
      .where("search_id", "=", searchId)
      .orderBy("position")
      .execute(),
  );
  const offerId = offers[1]?.id;
  if (offerId === undefined) {
    throw new Error("the search stored no second offer");
  }
  return offerId;
}

/**
 * A checkout of `offerId` (by default the offer of a new search) priced by flights.price, its traveller and contact set,
 * paid and confirmed.
 */
async function paidCheckout(offerId?: string): Promise<{
  readonly checkoutId: string;
  readonly pricedOfferId: string;
  readonly paymentId: string;
  readonly providerPaymentId: string;
  readonly total: string;
}> {
  const priced = await post("/v1/priced-offers", { offerIds: [offerId ?? (await searchedOffer())] });
  expect(priced.status).toBe(201);
  const pricedOfferId = (priced.body as { id: string }).id;
  const created = await post("/v1/checkouts", { pricedOfferId });
  expect(created.status).toBe(201);
  const checkoutId = (created.body as { id: string }).id;
  for (const [path, body] of [
    ["travelers", { travelers: [buildTravelerInput({ documents: [buildPassport()] })] }],
    ["contacts", { contacts: [buildContactInput()] }],
  ] as const) {
    const res = await request(api.server)
      .put(`/v1/checkouts/${checkoutId}/${path}`)
      .set({ "X-Api-Key": betaKey })
      .send(body);
    expect(res.status, path).toBe(200);
  }
  const paid = await post(`/v1/checkouts/${checkoutId}/payments`, { method: "card", termsAccepted: true });
  expect(paid.status).toBe(201);
  const payment = paid.body as { id: string; amount: { amount: string }; providerPaymentId: string | null };
  const providerPaymentId = payment.providerPaymentId ?? "";
  stripe.update(providerPaymentId, buildStripeConfirmation(Math.round(Number(payment.amount.amount) * 100)));
  return {
    checkoutId,
    pricedOfferId,
    paymentId: payment.id,
    providerPaymentId,
    total: payment.amount.amount,
  };
}

/** checkout.complete of `checkoutId` with the idempotency key `key` (a new one by default). */
const complete = (checkoutId: string, key: string = randomUUID()) =>
  post(`/v1/checkouts/${checkoutId}/complete`, {}, key);

/** The bookings of a checkout that holds it (a failed booking releases its `checkout_id`). */
const bookingsOf = (checkoutId: string) =>
  inBeta((trx) =>
    trx
      .selectFrom("bookings")
      .select(["id", "status", "priced_offer_id", "total_amount", "failure_code"])
      .where("checkout_id", "=", checkoutId)
      .execute(),
  );

/** The booking's call-log rows, oldest first. */
const callsOf = (bookingId: string) =>
  inBeta((trx) =>
    trx
      .selectFrom("supplier_requests")
      .select(["supplier_operation", "request_body", "response_body", "outcome", "created_at"])
      .where("booking_id", "=", bookingId)
      .orderBy("created_at")
      .orderBy("id")
      .execute(),
  );

/** The 504 of a pending booking: its code and booking id. */
function expectPending(res: request.Response, bookingId?: string): string {
  expect(res.status).toBe(504);
  expectResponseToMatch("completeCheckout", res);
  const error = (res.body as { error: { code: string; details: { bookingId: string } } }).error;
  expect(error.code).toBe("SUPPLIER_TIMEOUT");
  if (bookingId !== undefined) {
    expect(error.details.bookingId).toBe(bookingId);
  }
  return error.details.bookingId;
}

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operation, statuses] of [
    ["createFlightSearch", [201]],
    ["priceFlightOffers", [201]],
    ["createCheckout", [201]],
    ["createCheckoutPayment", [201]],
    ["completeCheckout", [409, 504]],
  ] as const) {
    for (const status of statuses) {
      checker.check(operation, { status, body: {} });
    }
  }
  [db, redis, keys, stripe] = await Promise.all([
    createTestDatabase(),
    useRedis(),
    testKeyProvider(),
    startFakeStripe(),
  ]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 4,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  await writePlatformRows();
  await inBeta(async (trx) => {
    await seedStorefrontSettings(trx, { name: "Beta Trips", defaultCurrency: "USD", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
    await trx.updateTable("storefront_settings").set({ ops_alert_email: OPS_EMAIL }).execute();
  });
  fake = await startPkfareFake({ clock: new ManualClock(new Date()) });
  api = await startApi();
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await fake?.stop();
  await stripe?.close();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(async () => {
  // No single-flight key and no cached platform row from the test before; the fake answers its defaults again.
  await redis.client.flushdb();
  fake.clearScripts();
  fake.clearOrderScripts();
  fake.clearRequests();
  fake.resetOrders();
});

const repository = new PricedOffersRepository();

/** A stored priced offer's columns this file reads. */
const pricedRow = (id: string) =>
  inBeta((trx) =>
    trx
      .selectFrom("priced_offers")
      .select([
        "id",
        "parent_priced_offer_id",
        "consumed_at",
        "supplier_valid_until",
        "response",
        "selling_total",
      ])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );

/** The solution a stored pricing answer holds (`priced_offers.response.solution`, the adapter's allow-list copy). */
const storedSolutionOf = (response: unknown): Record<string, unknown> =>
  (response as { solution: Record<string, unknown> }).solution;

/** The solutionId that a PreciseBooking call-log row sent. */
const sentSolutionIdOf = (body: unknown): unknown =>
  (body as { booking: { solution: { solutionId: unknown } } }).booking.solution.solutionId;

/** The booking's row this file reads. */
const bookingRow = (id: string) =>
  inBeta((trx) =>
    trx
      .selectFrom("bookings")
      .select(["id", "status", "priced_offer_id", "total_amount", "failure_code"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );

/** Every priced offer of beta whose reference was consumed. */
const consumedIds = async (): Promise<string[]> =>
  (
    await inBeta((trx) =>
      trx.selectFrom("priced_offers").select("id").where("consumed_at", "is not", null).execute(),
    )
  ).map((row) => row.id);

describe("every completion prices again and consumes the new reference once (OBE-169 step 2)", () => {
  it("[OBE-169 AC1] prices a fresh priced offer again and books the re-priced reference once; the checkout's own priced offer is never consumed or sent", async () => {
    const paid = await paidCheckout();
    // flights.price just stored it: fresh, and before OBE-169 a completion would not have priced it again.
    const first = await pricedRow(paid.pricedOfferId);
    expect(first.consumed_at).toBeNull();
    fake.clearRequests();
    const consumedBefore = await consumedIds();

    const bookingId = expectPending(await complete(paid.checkoutId));

    // The re-price first (PrecisePricing and its fare rules), then one PreciseBooking, then Check payable's OrderPricing
    // and WalletBalance (OBE-170).
    expect(fake.requests().map((entry) => entry.operation)).toEqual([
      "PrecisePricing",
      "Penalty",
      "PreciseBooking",
      "OrderPricing",
      "WalletBalance",
    ]);
    const booking = await bookingRow(bookingId);
    expect(booking.priced_offer_id).not.toBe(paid.pricedOfferId);
    const repriced = await pricedRow(booking.priced_offer_id ?? "");
    expect(repriced.parent_priced_offer_id).toBe(paid.pricedOfferId);
    // Consumed once, while its reference held, before PreciseBooking left (its call-log row is written after it).
    const consumedAt = repriced.consumed_at;
    expect(consumedAt).toEqual(expect.any(Date));
    expect(consumedAt!.getTime()).toBeLessThan(repriced.supplier_valid_until!.getTime());
    const calls = await callsOf(bookingId);
    // OBE-170: PreciseBooking's row is read by its operation (Check payable's rows follow it).
    expect(calls.map((call) => call.supplier_operation)).toEqual([
      "PrecisePricing",
      "Penalty",
      "PreciseBooking",
      "OrderPricing",
      "WalletBalance",
    ]);
    const sent = calls.find((call) => call.supplier_operation === "PreciseBooking");
    expect(sent?.supplier_operation).toBe("PreciseBooking");
    expect(consumedAt!.getTime()).toBeLessThanOrEqual(sent!.created_at.getTime());
    // The PreciseBooking carries the re-priced offer's reference, as its stored answer holds it.
    expect(sentSolutionIdOf(sent?.request_body)).toBe(storedSolutionOf(repriced.response)["solutionId"]);
    // The checkout's own priced offer: never consumed, and no PreciseBooking was sent for it.
    expect((await pricedRow(paid.pricedOfferId)).consumed_at).toBeNull();
    expect((await consumedIds()).filter((id) => !consumedBefore.includes(id))).toEqual([repriced.id]);
    // OBE-162's atomic step refuses the consumed reference to any later caller.
    expect(await inBeta((trx) => repository.consumePriceReference(trx, repriced.id, new Date()))).toBe(false);
    expect((await pricedRow(repriced.id)).consumed_at).toEqual(consumedAt);
  });

  it("[OBE-169 AC1] sends no price reference twice: two checkouts of one offer, two re-prices, two consumed references, one PreciseBooking each", async () => {
    const offerId = await searchedOffer();
    const [a, b] = [await paidCheckout(offerId), await paidCheckout(offerId)];
    fake.clearRequests();
    const consumedBefore = await consumedIds();

    const answers = await Promise.all([complete(a.checkoutId), complete(b.checkoutId)]);

    const bookingIds = answers.map((res) => expectPending(res));
    const bookings = await Promise.all(bookingIds.map(bookingRow));
    const references = bookings.map((booking) => booking.priced_offer_id ?? "");
    // Two re-priced offers, each the child of its own checkout's priced offer, each consumed once.
    expect(new Set(references).size).toBe(2);
    expect(references).not.toContain(a.pricedOfferId);
    expect(references).not.toContain(b.pricedOfferId);
    expect((await consumedIds()).filter((id) => !consumedBefore.includes(id)).sort()).toEqual(
      [...references].sort(),
    );
    for (const [index, reference] of references.entries()) {
      const row = await pricedRow(reference);
      expect(row.parent_priced_offer_id).toBe([a, b][index]?.pricedOfferId);
      // Each booking's own PrecisePricing came before its one PreciseBooking, which sent its own re-priced reference;
      // then Check payable's OrderPricing and WalletBalance (OBE-170).
      const calls = await callsOf(bookingIds[index] ?? "");
      expect(calls.map((call) => call.supplier_operation)).toEqual([
        "PrecisePricing",
        "Penalty",
        "PreciseBooking",
        "OrderPricing",
        "WalletBalance",
      ]);
      expect(sentSolutionIdOf(calls[2]?.request_body)).toBe(storedSolutionOf(row.response)["solutionId"]);
    }
    // The fake's counters: two PreciseBookings, one per order, none without an order.
    expect(fake.requests().filter((entry) => entry.operation === "PreciseBooking")).toHaveLength(2);
    expect(fake.orders()).toHaveLength(2);
    for (const order of fake.orders()) {
      expect(fake.orderCounts().orders[order.orderNum]?.PreciseBooking).toBe(1);
    }
    expect(fake.orderCounts().withoutOrder.PreciseBooking).toBe(0);
  });

  it("[OBE-169] sends no PreciseBooking and consumes nothing when the re-price fails: a fare gone, or fare rules refused", async () => {
    // Scripted refusals by their codes (no PrecisePricing or Penalty refusal is recorded): B020 "no price" (sold out)
    // and Penalty's S001 (the offer's fare rules cannot be read: never sold, OBE-164).
    for (const [operation, code] of [
      ["PrecisePricing", "B020"],
      ["Penalty", "S001"],
    ] as const) {
      const paid = await paidCheckout();
      fake.clearRequests();
      stripe.reset();
      const consumedBefore = await consumedIds();
      fake.script(operation, { kind: "refusal", code }, { times: 1 });

      const res = await complete(paid.checkoutId);

      expect(res.status, code).toBe(409);
      expectResponseToMatch("completeCheckout", res);
      expect((res.body as { error: { code: string } }).error.code, code).toBe("SOLD_OUT");
      expect(
        fake.requests().filter((entry) => entry.operation === "PreciseBooking"),
        code,
      ).toEqual([]);
      expect(await consumedIds(), code).toEqual(consumedBefore);
      // The booking failed and released the checkout; the hold was voided (a fare that is gone).
      expect(await bookingsOf(paid.checkoutId), code).toEqual([]);
      expect(
        stripe.requests.filter((call) => call.path.endsWith("/cancel")),
        code,
      ).toHaveLength(1);
    }
  });

  it("[OBE-169] books the re-priced reference at the recorded lower price, with the fake's matching PreciseBooking scenario (ruling 9)", async () => {
    const paid = await paidCheckout();
    fake.clearRequests();
    // The second recorded pricing of the same solution, at another fare (precise-pricing/order-c.json, PKF-132), goes
    // with the recorded booking of that order (precise-booking/order-paid-cancel.json).
    fake.script("PrecisePricing", { kind: "fixture", scenario: "order-c" }, { times: 1 });
    fake.scriptBooking({ kind: "fixture", scenario: "order-paid-cancel" }, { times: 1 });

    const bookingId = expectPending(await complete(paid.checkoutId));

    const booking = await bookingRow(bookingId);
    const repriced = await pricedRow(booking.priced_offer_id ?? "");
    expect(repriced.consumed_at).toEqual(expect.any(Date));
    // A lower price is accepted: the booking holds the re-priced total.
    expect(Number(booking.total_amount)).toBeLessThan(Number(paid.total));
    const solution = storedSolutionOf(repriced.response);
    const [order] = fake.orders();
    expect(order?.bookedAs).toBe("order-paid-cancel");
    expect([order?.amounts["adtFare"], order?.amounts["adtTax"]]).toEqual([
      solution["adtFare"],
      solution["adtTax"],
    ]);
    const calls = await callsOf(bookingId);
    // OBE-170: PreciseBooking's row is read by its operation (Check payable's rows follow it).
    expect(calls.map((call) => call.supplier_operation)).toEqual([
      "PrecisePricing",
      "Penalty",
      "PreciseBooking",
      "OrderPricing",
      "WalletBalance",
    ]);
    expect(calls.find((call) => call.supplier_operation === "PreciseBooking")?.request_body).toMatchObject({
      booking: { solution: { adtFare: solution["adtFare"], adtTax: solution["adtTax"] } },
    });
    expect(await consumedIds()).toContain(repriced.id);
  });
});
