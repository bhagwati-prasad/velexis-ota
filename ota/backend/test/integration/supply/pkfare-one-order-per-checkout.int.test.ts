// checkout.complete of a PKFare priced offer creates at most one PKFare order per checkout (OBE-169 steps 3 to 7;
// multi-supplier plan §4.10, money rule 2, plan key BM7-03; OADR-0020 item 5), against PostgreSQL 16, Redis 7, the PKFare
// fake with X-064's order side and the fake Stripe API, through the API in process (createTestApp). This file pins:
//   - one completion: the order row (`booking_supplier_orders`, kind `flight`) with its write-ahead committed before
//     PreciseBooking left, one PreciseBooking at the fake, the fake's order number on the row; until OBE-170 the order is
//     not confirmed as payable (the PKFare adapter has no Check payable: point 3 (h) of the block's go note), so the
//     answer is the pending booking's `504 SUPPLIER_TIMEOUT` with the card hold kept and nothing captured or voided;
//     2027-01-01 (OBE-170): Check payable sends OrderPricing and WalletBalance, and with no wallet set the fake answers
//     PKFare's recorded B207, which Check payable reads as `unknown`, so the answer stays that `504`; the fake now starts
//     at the system time (the API's clock), so the order's two-hour hold is open when Check payable asks;
//   - two tabs (two completions at once, two idempotency keys), two keys one after the other and the same key again:
//     one booking, one PreciseBooking;
//   - a lost answer, before the fake's write (the connection dropped as the request is read) and after it (the order
//     booked, the answer held until the client's time-out): `unknown`, the booking `pending` with its hold, the staff's
//     review at once (OBE-218), no order number, and no second request whatever the caller does;
//   - a restart after the write-ahead: the rows a process leaves that stopped right after its write-ahead (the booking
//     pending and undecided, the write-ahead set, no number; derived from a lost answer by setting back the two columns
//     only the surviving process writes after the send), then a new API process on the same database, Redis and fake: the
//     same key, a new key and two tabs send nothing;
//   - a pending booking read back (the owner's word on this task's Files gap, wave 92): the guest's bookings.get with
//     the booking token of the `504` answers 200 in the getBooking schema, `pending`, its order not recorded yet, read
//     through the PKFare snapshot reader (src/supply/adapters/pkfare/order-reader.ts), and no log line names a missing
//     snapshot reader;
//   - acceptance 3: no call-log row, log line or stored order snapshot holds the signature, a contact value or a
//     document number.
//
// The rows are those of pkfare-pricing.int.test.ts (X-075's and OBE-159's builders), copied here because the helpers are
// outside the block's Files: Velexis's PKFare account with the fake's synthetic partner id and its partner key sealed
// as the platform seals it, PKFare's global switch on in `test` (PBE-081), beta's PKFare connection, its wallet in USD
// (OBE-165) and its payments on Velexis's Stripe account on the fake Stripe API; the account's own host is a loopback
// port where nothing listens, so the environment's override (the fake) wins and nothing leaves the machine. The API gets
// Velexis's contact (A35, made-up values on reserved names) and short PKFare time-outs (`PKFARE_LIMITS`). Every pricing
// is the recorded success answer and every booking the fake's default (its recorded success), the matching pair (the
// lead's ruling 9 of wave 92); the lost answers are scripted on the fake and named so. The travellers are the builder's:
// a nationality, the gender FEMALE, names of English letters within B062 and B064, a passport valid five years.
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
import { NOT_PAYABLE_EVENT } from "../../../src/bookings/booking-orchestrator.service";
import { RECONCILE_MANUAL_REVIEW_EVENT } from "../../../src/bookings/reconcile.service";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import {
  DEFAULT_PKFARE_LIMITS,
  PKFARE_LIMITS,
  type PkfareLimits,
} from "../../../src/supply/adapters/pkfare/limits";
import { legacySign } from "../../../src/supply/adapters/pkfare/signature";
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
const OPS_EMAIL = "ops@one-order.example";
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
  class PkfareOneOrderLimitsModule {}
  return {
    module: PkfareOneOrderLimitsModule,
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
let pkfareSupplyId: string;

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
  pkfareSupplyId = pkfare.supplyId;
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

/** A checkout of the offer the recorded pricing answers price, its traveller and contact set, paid and confirmed. */
async function paidCheckout(): Promise<{
  readonly checkoutId: string;
  readonly paymentId: string;
  readonly providerPaymentId: string;
  readonly documentNumber: string;
}> {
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
  // Position 1: the solution both recorded PrecisePricing answers price (AK892).
  const priced = await post("/v1/priced-offers", { offerIds: [offers[1]?.id] });
  expect(priced.status).toBe(201);
  const created = await post("/v1/checkouts", { pricedOfferId: (priced.body as { id: string }).id });
  expect(created.status).toBe(201);
  const checkoutId = (created.body as { id: string }).id;
  const passport = buildPassport();
  for (const [path, body] of [
    ["travelers", { travelers: [buildTravelerInput({ documents: [passport] })] }],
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
  return { checkoutId, paymentId: payment.id, providerPaymentId, documentNumber: String(passport.number) };
}

/** checkout.complete of `checkoutId` with the idempotency key `key` (a new one by default). */
const complete = (checkoutId: string, key: string = randomUUID()) =>
  post(`/v1/checkouts/${checkoutId}/complete`, {}, key);

/** The bookings of a checkout (a failed one releases its `checkout_id`, so every booking of the file is read). */
const bookingsOf = (checkoutId: string) =>
  inBeta((trx) =>
    trx
      .selectFrom("bookings")
      .select(["id", "status", "reconcile_outcome", "ticketing_status", "reconcile_until", "checkout_id"])
      .where("checkout_id", "=", checkoutId)
      .execute(),
  );

/** The booking's order rows. */
const ordersOf = (bookingId: string) =>
  inBeta((trx) =>
    trx
      .selectFrom("booking_supplier_orders")
      .select(["supplier", "supply_id", "kind", "supplier_order_ref", "order_write_ahead_at"])
      .where("booking_id", "=", bookingId)
      .execute(),
  );

/** The booking's call-log rows, oldest first. */
const callsOf = (bookingId: string) =>
  inBeta((trx) =>
    trx
      .selectFrom("supplier_requests")
      .select(["supplier_operation", "request_body", "response_body", "outcome"])
      .where("booking_id", "=", bookingId)
      .orderBy("created_at")
      .orderBy("id")
      .execute(),
  );

/** The booking's event types. */
const eventTypesOf = async (bookingId: string): Promise<string[]> =>
  (
    await inBeta((trx) =>
      trx.selectFrom("booking_events").select("type").where("booking_id", "=", bookingId).execute(),
    )
  ).map((event) => event.type);

/** The PreciseBooking requests that reached the fake. */
const bookingRequests = () => fake.requests().filter((entry) => entry.operation === "PreciseBooking");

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

/**
 * Acceptance 3: nothing the file can read (the booking's call-log rows, its order snapshot, every log line) holds the
 * signature, a contact value or the document number.
 */
async function expectNothingSensitive(bookingId: string, documentNumber: string): Promise<void> {
  const sign = legacySign(FAKE_PARTNER_ID, Buffer.from(FAKE_PARTNER_KEY));
  const snapshot = await inBeta((trx) =>
    trx.selectFrom("bookings").select("order_snapshot").where("id", "=", bookingId).executeTakeFirstOrThrow(),
  );
  const stored = JSON.stringify([await callsOf(bookingId), snapshot]);
  const logged = api.sink.lines.join("\n");
  for (const value of [sign, FAKE_PARTNER_KEY, CONTACT.email, CONTACT.mobile, documentNumber]) {
    expect(stored, "a stored row").not.toContain(value);
    expect(logged, "a log line").not.toContain(value);
  }
}

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operation, statuses] of [
    ["createFlightSearch", [201]],
    ["priceFlightOffers", [201]],
    ["createCheckout", [201]],
    ["createCheckoutPayment", [201]],
    ["completeCheckout", [504]],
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

describe("one PKFare order per checkout (OBE-169 steps 3 to 6)", () => {
  it("[OBE-169 AC1] commits the order row and its write-ahead, sends one PreciseBooking, keeps the order number, and leaves the booking pending with its hold until OBE-170", async () => {
    const { checkoutId, paymentId, providerPaymentId, documentNumber } = await paidCheckout();
    fake.clearRequests();
    stripe.reset();

    const res = await complete(checkoutId);

    const bookingId = expectPending(res);
    // One PreciseBooking, one order at the fake.
    expect(bookingRequests()).toHaveLength(1);
    const [order] = fake.orders();
    expect(fake.orders()).toHaveLength(1);
    expect(order?.bookedAs).toBe("success");
    expect(fake.orderCounts().orders[order?.orderNum ?? ""]?.PreciseBooking).toBe(1);
    expect(fake.orderCounts().withoutOrder.PreciseBooking).toBe(0);
    // The order row: its source, the write-ahead and the fake's order number.
    const [row] = await ordersOf(bookingId);
    expect(row).toMatchObject({
      supplier: "pkfare",
      supply_id: pkfareSupplyId,
      kind: "flight",
      supplier_order_ref: order?.orderNum,
      order_write_ahead_at: expect.any(Date),
    });
    expect(await ordersOf(bookingId)).toHaveLength(1);
    // The call log: the re-price (PrecisePricing, Penalty), then PreciseBooking, then Check payable's OrderPricing and
    // WalletBalance (OBE-170), each once, all naming the booking.
    const calls = await callsOf(bookingId);
    expect(calls.map((call) => call.supplier_operation)).toEqual([
      "PrecisePricing",
      "Penalty",
      "PreciseBooking",
      "OrderPricing",
      "WalletBalance",
    ]);
    expect(calls[2]?.response_body).toMatchObject({ errorCode: "0", data: { orderNum: order?.orderNum } });
    // Until OBE-170 (no Check payable): pending, its hold kept, nothing captured or voided, no reconciliation window.
    // 2027-01-01 (OBE-170): the same, as Check payable reads the fake's B207 (no wallet set) as `unknown`.
    expect(await bookingsOf(checkoutId)).toEqual([
      expect.objectContaining({ id: bookingId, status: "pending", reconcile_until: null }),
    ]);
    expect(await eventTypesOf(bookingId)).toContain(NOT_PAYABLE_EVENT);
    expect(stripe.requests.filter((call) => /capture|cancel/.test(call.path))).toEqual([]);
    expect(stripe.intents.get(providerPaymentId)?.status).toBe("requires_capture");
    const payment = await inBeta((trx) =>
      trx
        .selectFrom("payments")
        .select(["booking_id", "amount_captured"])
        .where("id", "=", paymentId)
        .executeTakeFirstOrThrow(),
    );
    expect(payment).toMatchObject({ booking_id: bookingId });
    expect(Number(payment.amount_captured)).toBe(0);
    await expectNothingSensitive(bookingId, documentNumber);
  });

  it("[OBE-169 AC1] sends one PreciseBooking for two tabs, two idempotency keys one after the other, and the same key again", async () => {
    const { checkoutId, documentNumber } = await paidCheckout();
    fake.clearRequests();

    // Two tabs: two completions at once, each with its own key.
    const tabs = await Promise.all([complete(checkoutId), complete(checkoutId)]);
    const bookingId = expectPending(tabs[0] as request.Response);
    expectPending(tabs[1] as request.Response, bookingId);
    // A third key later, then the first tab's key again.
    expectPending(await complete(checkoutId), bookingId);
    const key = randomUUID();
    expectPending(await complete(checkoutId, key), bookingId);
    expectPending(await complete(checkoutId, key), bookingId);

    expect(await bookingsOf(checkoutId)).toHaveLength(1);
    expect(bookingRequests()).toHaveLength(1);
    expect(fake.orders()).toHaveLength(1);
    expect(await ordersOf(bookingId)).toHaveLength(1);
    expect(
      (await callsOf(bookingId)).filter((call) => call.supplier_operation === "PreciseBooking"),
    ).toHaveLength(1);
    await expectNothingSensitive(bookingId, documentNumber);
  });
});

describe("a lost PreciseBooking answer (OBE-169 steps 5 and 6)", () => {
  /** A completion whose answer is lost as `script` says, and the booking it leaves. */
  async function lostAnswer(script: Parameters<PkfareFake["scriptBooking"]>[0]) {
    const paid = await paidCheckout();
    fake.clearRequests();
    stripe.reset();
    fake.scriptBooking(script, { times: 1 });
    const key = randomUUID();
    const res = await complete(paid.checkoutId, key);
    return { ...paid, key, bookingId: expectPending(res) };
  }

  /** The booking of a lost answer: pending, its hold kept, in the staff's review, no number, no window. */
  async function expectUnknown(
    checkoutId: string,
    bookingId: string,
    providerPaymentId: string,
  ): Promise<void> {
    expect(await bookingsOf(checkoutId)).toEqual([
      {
        id: bookingId,
        status: "pending",
        reconcile_outcome: "manual_review",
        ticketing_status: "manual_review",
        reconcile_until: null,
        checkout_id: checkoutId,
      },
    ]);
    const types = await eventTypesOf(bookingId);
    expect(types).toContain("booking.supplier_timeout");
    expect(types).toContain(RECONCILE_MANUAL_REVIEW_EVENT);
    const [row] = await ordersOf(bookingId);
    expect(row).toMatchObject({ order_write_ahead_at: expect.any(Date), supplier_order_ref: null });
    expect(stripe.requests.filter((call) => /capture|cancel/.test(call.path))).toEqual([]);
    expect(stripe.intents.get(providerPaymentId)?.status).toBe("requires_capture");
  }

  it("[OBE-169 AC2] answers unknown for a connection dropped before the fake's write: pending with its hold, no second request", async () => {
    const lost = await lostAnswer({ kind: "drop" });

    await expectUnknown(lost.checkoutId, lost.bookingId, lost.providerPaymentId);
    // The fake booked nothing: one PreciseBooking that named no order.
    expect(fake.orders()).toEqual([]);
    expect(fake.orderCounts().withoutOrder.PreciseBooking).toBe(1);
    // The same key, a new key and two tabs: the pending booking's 504 each time, nothing sent.
    expectPending(await complete(lost.checkoutId, lost.key), lost.bookingId);
    for (const res of await Promise.all([complete(lost.checkoutId), complete(lost.checkoutId)])) {
      expectPending(res, lost.bookingId);
    }
    expect(bookingRequests()).toHaveLength(1);
    await expectNothingSensitive(lost.bookingId, lost.documentNumber);
  });

  it("[OBE-169 AC2] answers unknown for an answer lost after the fake's write (held until the client's time-out): pending with its hold, the order once at the fake", async () => {
    const lost = await lostAnswer({ kind: "timeout", afterWrite: true });

    await expectUnknown(lost.checkoutId, lost.bookingId, lost.providerPaymentId);
    const [order] = fake.orders();
    expect(fake.orders()).toHaveLength(1);
    expect(fake.orderCounts().orders[order?.orderNum ?? ""]?.PreciseBooking).toBe(1);
    expect(fake.orderCounts().withoutOrder.PreciseBooking).toBe(0);
    // The call log names the time-out; the order's number is not known to the booking.
    const calls = await callsOf(lost.bookingId);
    expect(calls.at(-1)).toMatchObject({ supplier_operation: "PreciseBooking", outcome: "timeout" });
    expectPending(await complete(lost.checkoutId, lost.key), lost.bookingId);
    expectPending(await complete(lost.checkoutId), lost.bookingId);
    expect(bookingRequests()).toHaveLength(1);
    await expectNothingSensitive(lost.bookingId, lost.documentNumber);
  });
});

describe("a restart after the write-ahead (OBE-169 step 3)", () => {
  it("[OBE-169 AC1] sends nothing again from a new process: the same key, a new key and two tabs meet the booking with its write-ahead", async () => {
    const paid = await paidCheckout();
    fake.clearRequests();
    fake.scriptBooking({ kind: "timeout", afterWrite: true }, { times: 1 });
    const key = randomUUID();
    const bookingId = expectPending(await complete(paid.checkoutId, key));
    // Derived: the rows of a process that stopped right after its write-ahead. Only the surviving process writes the
    // unknown outcome's two columns after the send, so they are set back; the write-ahead stays and no number is known.
    await inBeta((trx) =>
      trx
        .updateTable("bookings")
        .set({ reconcile_outcome: null, ticketing_status: "pending" })
        .where("id", "=", bookingId)
        .execute(),
    );
    expect(await ordersOf(bookingId)).toEqual([
      expect.objectContaining({ order_write_ahead_at: expect.any(Date), supplier_order_ref: null }),
    ]);

    // The restart: a new API process on the same database, Redis and fake.
    await api.close();
    api = await startApi();
    await redis.client.flushdb();

    expectPending(await complete(paid.checkoutId, key), bookingId);
    expectPending(await complete(paid.checkoutId), bookingId);
    for (const res of await Promise.all([complete(paid.checkoutId), complete(paid.checkoutId)])) {
      expectPending(res, bookingId);
    }
    expect(await bookingsOf(paid.checkoutId)).toEqual([
      expect.objectContaining({ id: bookingId, status: "pending", reconcile_outcome: null }),
    ]);
    expect(bookingRequests()).toHaveLength(1);
    expect(fake.orders()).toHaveLength(1);
    expect(await ordersOf(bookingId)).toHaveLength(1);
    await expectNothingSensitive(bookingId, paid.documentNumber);
  });
});

describe("a pending PKFare booking read back (OBE-169, the owner's word on its Files gap, wave 92)", () => {
  it("[OBE-169] answers bookings.get of the pending booking with the guest's token, its order not recorded yet", async () => {
    const { checkoutId } = await paidCheckout();
    const res = await complete(checkoutId);
    const details = (res.body as { error: { details: { bookingId: string; bookingToken: string | null } } })
      .error.details;
    expect(details.bookingToken).toEqual(expect.any(String));

    const read = await request(api.server)
      .get(`/v1/bookings/${details.bookingId}`)
      .set({ "X-Api-Key": betaKey, "X-Booking-Token": details.bookingToken ?? "" });

    expect(read.status).toBe(200);
    expectResponseToMatch("getBooking", read);
    expect(read.body).toMatchObject({ id: details.bookingId, status: "pending" });
    expect(api.sink.lines.join("\n")).not.toContain("no order snapshot reader");
  });
});
