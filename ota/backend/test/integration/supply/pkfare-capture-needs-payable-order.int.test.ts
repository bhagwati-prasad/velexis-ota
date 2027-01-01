// checkout.complete of a PKFare priced offer captures the card hold only after Check payable answered `payable`
// (OBE-170 steps 2 to 6; multi-supplier plan §4.9, step 4 of the flow, and §4.10, money rule 3, plan key BM7-04;
// OADR-0020 items 4 and 6), against PostgreSQL 16, Redis 7, the PKFare fake with X-064's order side and X-076's wallet,
// and the fake Stripe API, through the API in process (createTestApp). This file pins the five outcomes:
//   - payable: OrderPricing answers the order at the re-priced offer's stored expected debit or below it, with its hold
//     open, and WalletBalance a balance that covers the debit (equal included): one OrderPricing, one WalletBalance, one
//     Stripe capture, no CancelOrder; the booking's order row holds the time asked, the pricing's amount and currency,
//     the hold end and the expected debit; WalletBalance's call-log row keeps PKFare's code only. Until OBE-172 the
//     PKFare adapter has no Request ticketing, so the booking is confirmed and captured and its ticketing request fails
//     (not sent again for a source paid from a supplier balance; asserted and named below);
//   - higher_amount, balance_short and refused: the order is released (one CancelOrder, the fake's order CNCL), the
//     booking `failed`, the card hold voided at Stripe (the payment `canceled`, the checkout `open` again) and the answer
//     `502 SUPPLIER_ERROR` in neutral words (a same-key replay answers `402 PAYMENT_REQUIRED`: the payment is canceled, as
//     after an order the source rejected); `higher_amount` and `refused` read no balance, `balance_short` reads it once;
//   - unknown: no wallet set (PKFare's recorded B207) or a dropped WalletBalance: the pending booking's `504`, the hold
//     kept, no CancelOrder, no void, the staff alert `order_not_payable`;
//   - the balance is never stored, logged or returned (distinctive balances, scanned in every answer body, API log line,
//     call-log row, booking event, outbox row and order row), and a same-key replay of each case reads no balance and
//     sends no second OrderPricing or CancelOrder.
//
// The drivers are recorded and documented answers only (the lead's ruling (t) of the block's go note of 2027-01-01):
// every pricing is the recorded PrecisePricing `success` (65.42 USD) and every booking the fake's default, its recorded
// `success` (65.42), unless a case scripts the re-price at the recorded `order-c` (64.09, for `higher_amount`) or the
// booking at the recorded `order-paid-cancel` (64.09, below the debit); WalletBalance answers X-076's documented
// `main-wallet.json` filled from `setWallet`, or PKFare's recorded B207 with none; the passed hold is the fake's own
// clock set three hours before the system time, so the order's recorded hold of two hours has ended when the adapter
// asks. No answer is derived here. The fake's clock is set to the system time before each case (the API runs on the
// system clock).
//
// The rows are those of pkfare-one-order-per-checkout.int.test.ts (X-075's and OBE-159's builders), copied here because
// its helpers are in that file: Velexis's PKFare account with the fake's synthetic partner id and its partner key sealed
// as the platform seals it, PKFare's global switch on in `test` (PBE-081), beta's PKFare connection, its wallet in USD
// (OBE-165) and its payments on Velexis's Stripe account on the fake Stripe API; the account's own host is a loopback
// port where nothing listens, so the environment's override (the fake) wins and nothing leaves the machine. The API gets
// Velexis's contact (A35, made-up values on reserved names) and short PKFare time-outs (`PKFARE_LIMITS`).
//
// Proposed (lead), made after the owner's word of 2026-12-30 and named in the wave's report, where the owner may change
// it: this file's cases and drivers.
import { randomBytes, randomUUID } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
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
import {
  FAKE_PARTNER_ID,
  FAKE_PARTNER_KEY,
  ManualClock,
  startPkfareFake,
  type PkfareFake,
} from "@velexis/testing/pkfare";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NOT_PAYABLE, NOT_PAYABLE_EVENT } from "../../../src/bookings/booking-orchestrator.service";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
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

const SCHEMA = "tenant_beta";
const OPS_EMAIL = "ops@payable-order.example";
const STRIPE_SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
const STRIPE_PUBLISHABLE_KEY = `pk_test_${randomBytes(20).toString("hex")}`;
/** Velexis's contact of PKFare orders (A35): made-up values on reserved names (example.com, Ofcom's drama range). */
const CONTACT = { email: "bookings@ota.example.com", phone: "+44 7700900123" } as const;
/** The expected debit of the recorded PrecisePricing `success` answer, and of its booking (OBE-165's rule). */
const DEBIT = "65.42";
/** The recorded PrecisePricing `order-c` and PreciseBooking `order-paid-cancel` answers' amount. */
const LOWER = "64.09";
/** The order's hold at the fake: its creation plus two hours (DEFAULT_ORDER_HOLD_MS). */
const HOLD_MS = 2 * 60 * 60 * 1000;

const PKFARE: PkfareLimits = Object.freeze({
  timeoutMs: Object.freeze({
    ...DEFAULT_PKFARE_LIMITS.timeoutMs,
    Shopping: 5_000,
    PrecisePricing: 5_000,
    Penalty: 5_000,
    PreciseBooking: 5_000,
    OrderPricing: 5_000,
    WalletBalance: 5_000,
    CancelOrder: 5_000,
  }),
});

/** A global module that provides the PKFare client's limits to the API. */
function limitsModule(): DynamicModule {
  @Global()
  @Module({})
  class PkfarePayableOrderLimitsModule {}
  return {
    module: PkfarePayableOrderLimitsModule,
    providers: [{ provide: PKFARE_LIMITS, useValue: PKFARE }],
    exports: [PKFARE_LIMITS],
    global: true,
  };
}

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let fake: PkfareFake;
let clock: ManualClock;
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
    departureDate: new Date(Date.UTC(2027, 2, 1) + day * 86_400_000).toISOString().slice(0, 10),
    adults: 1,
  };
}

/** A checkout of the offer the recorded pricing answers price, its traveller and contact set, paid and confirmed. */
async function paidCheckout(): Promise<{
  readonly checkoutId: string;
  readonly paymentId: string;
  readonly providerPaymentId: string;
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
  return { checkoutId, paymentId: payment.id, providerPaymentId };
}

/** checkout.complete of `checkoutId` with the idempotency key `key` (a new one by default). */
const complete = (checkoutId: string, key: string = randomUUID()) =>
  post(`/v1/checkouts/${checkoutId}/complete`, {}, key);

/** The booking of a completion: its id from the answer (a failed one releases its `checkout_id`). */
function bookingIdOf(res: request.Response): string {
  const body = res.body as { booking?: { id: string }; error?: { details?: { bookingId?: string } } };
  const id = body.booking?.id ?? body.error?.details?.bookingId;
  expect(id, JSON.stringify(res.body)).toEqual(expect.stringMatching(/^bkg_/));
  return String(id);
}

async function bookingRow(bookingId: string) {
  return await inBeta((trx) =>
    trx
      .selectFrom("bookings")
      .select(["status", "ticketing_status", "checkout_id", "failure_code", "reconcile_until"])
      .where("id", "=", bookingId)
      .executeTakeFirstOrThrow(),
  );
}

/** The booking's order row, amounts as text. */
async function orderRow(bookingId: string) {
  return await inBeta((trx) =>
    trx
      .selectFrom("booking_supplier_orders")
      .select([
        "supplier_order_ref",
        "order_priced_at",
        sql<string | null>`order_priced_amount::text`.as("order_priced_amount"),
        "hold_ends_at",
        sql<string | null>`expected_debit_amount::text`.as("expected_debit_amount"),
        sql<string | null>`currency::text`.as("currency"),
      ])
      .where("booking_id", "=", bookingId)
      .where("kind", "=", "flight")
      .executeTakeFirstOrThrow(),
  );
}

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

async function paymentRow(paymentId: string) {
  return await inBeta((trx) =>
    trx
      .selectFrom("payments")
      .select(["status", "booking_id", sql<string>`amount_captured::text`.as("captured")])
      .where("id", "=", paymentId)
      .executeTakeFirstOrThrow(),
  );
}

async function checkoutStatus(checkoutId: string): Promise<string> {
  const row = await inBeta((trx) =>
    trx.selectFrom("checkouts").select("status").where("id", "=", checkoutId).executeTakeFirstOrThrow(),
  );
  return row.status;
}

/** The booking's events and outbox rows (notifications), every column the scan reads. */
async function eventsAndOutbox(bookingId: string) {
  return await inBeta(async (trx) => ({
    events: await trx
      .selectFrom("booking_events")
      .select(["type", "summary", "data"])
      .where("booking_id", "=", bookingId)
      .orderBy("created_at")
      .execute(),
    outbox: await trx
      .selectFrom("notifications")
      .select(["template_key", "dedupe_key", "payload"])
      .where("booking_id", "=", bookingId)
      .execute(),
  }));
}

/** The requests of `operation` that reached the fake. */
const sent = (operation: string) => fake.requests().filter((entry) => entry.operation === operation);

const stripePosts = (suffix: string) =>
  stripe.requests.filter((req) => req.method === "POST" && req.path.endsWith(suffix));

/** The fake's one order (this file books one per case). */
function theOrder() {
  const orders = fake.orders();
  expect(orders).toHaveLength(1);
  const [order] = orders;
  if (order === undefined) {
    throw new Error("the fake holds no order");
  }
  return order;
}

/** The hold end as OrderPricing writes it: `lastTktTime`, to the second (pkfareTime). */
const toSecond = (at: Date): number => Math.floor(at.getTime() / 1000) * 1000;

/**
 * A released order (OBE-170 AC2): one CancelOrder, the fake's order CNCL, the booking `failed` with the check's code,
 * one Stripe `/cancel` and no capture, the payment `canceled`, the checkout `open`, no staff alert, and the answer
 * `502 SUPPLIER_ERROR` in neutral words; `reads` WalletBalance's requests. A same-key replay sends nothing more.
 */
async function expectReleased(
  res: request.Response,
  paid: Awaited<ReturnType<typeof paidCheckout>>,
  key: string,
  reads: number,
): Promise<void> {
  expect(res.status, JSON.stringify(res.body)).toBe(502);
  expectResponseToMatch("completeCheckout", res);
  const error = (res.body as { error: { code: string; message: string } }).error;
  expect(error.code).toBe("SUPPLIER_ERROR");
  expect(JSON.stringify(res.body)).not.toMatch(/refused|higher|balance|short|wallet|pkfare|\d+\.\d{2}/i);
  const order = theOrder();
  expect(order.status).toBe("CNCL");
  expect(sent("OrderPricing")).toHaveLength(1);
  expect(sent("CancelOrder")).toHaveLength(1);
  expect(fake.walletCounts()).toEqual({ reads, debits: 0, refusals: 0 });
  const payment = await paymentRow(paid.paymentId);
  const bookingId = String(payment.booking_id);
  expect(await bookingRow(bookingId)).toMatchObject({
    status: "failed",
    checkout_id: null,
    failure_code: "SUPPLIER_REJECTED",
  });
  expect(stripePosts("/capture")).toHaveLength(0);
  expect(stripePosts("/cancel")).toHaveLength(1);
  expect(stripe.intents.get(paid.providerPaymentId)?.status).toBe("canceled");
  expect(payment).toMatchObject({ status: "canceled", captured: "0.00" });
  expect(await checkoutStatus(paid.checkoutId)).toBe("open");
  const { events, outbox } = await eventsAndOutbox(bookingId);
  expect(events.map((event) => event.type)).toContain("booking.failed");
  expect(events.map((event) => event.type)).not.toContain(NOT_PAYABLE_EVENT);
  expect(outbox.map((row) => row.template_key)).not.toContain("staff.manual_review");
  // The call log: the re-price, the order, OrderPricing, WalletBalance when read, then CancelOrder.
  expect((await callsOf(bookingId)).map((call) => call.supplier_operation)).toEqual([
    "PrecisePricing",
    "Penalty",
    "PreciseBooking",
    "OrderPricing",
    ...(reads === 1 ? ["WalletBalance"] : []),
    "CancelOrder",
  ]);

  // Once per completion: the same key sends nothing more. The failed answer is not kept for a replay and the payment is
  // canceled, so the same key answers 402 PAYMENT_REQUIRED, as after an order the source rejected.
  const replay = await complete(paid.checkoutId, key);
  expect(replay.status).toBe(402);
  expect((replay.body as { error: { code: string } }).error.code).toBe("PAYMENT_REQUIRED");
  expect(sent("OrderPricing")).toHaveLength(1);
  expect(sent("CancelOrder")).toHaveLength(1);
  expect(fake.walletCounts().reads).toBe(reads);
  expect(stripePosts("/cancel")).toHaveLength(1);
}

/**
 * A created order that Check payable did not prove payable (OBE-170 AC3): the pending booking's `504`, the hold kept,
 * no CancelOrder, no void or capture, the staff alert `order_not_payable`; WalletBalance read once. A same-key replay
 * answers the same `504` and sends nothing more.
 */
async function expectPending(
  res: request.Response,
  paid: Awaited<ReturnType<typeof paidCheckout>>,
  key: string,
): Promise<void> {
  expect(res.status, JSON.stringify(res.body)).toBe(504);
  expectResponseToMatch("completeCheckout", res);
  expect((res.body as { error: { code: string } }).error.code).toBe("SUPPLIER_TIMEOUT");
  const bookingId = bookingIdOf(res);
  expect(await bookingRow(bookingId)).toMatchObject({ status: "pending", checkout_id: paid.checkoutId });
  expect(theOrder().status).toBe("TO_BE_PAID");
  expect(sent("OrderPricing")).toHaveLength(1);
  expect(sent("WalletBalance")).toHaveLength(1);
  expect(sent("CancelOrder")).toHaveLength(0);
  expect(stripePosts("/capture")).toHaveLength(0);
  expect(stripePosts("/cancel")).toHaveLength(0);
  expect(stripe.intents.get(paid.providerPaymentId)?.status).toBe("requires_capture");
  expect(await paymentRow(paid.paymentId)).toMatchObject({ status: "authorized", captured: "0.00" });
  const { events, outbox } = await eventsAndOutbox(bookingId);
  expect(events.map((event) => event.type)).toContain(NOT_PAYABLE_EVENT);
  expect(outbox.map((row) => row.dedupe_key)).toContain(`staff.manual_review:${bookingId}:${NOT_PAYABLE}`);
  // Nothing of the order pricing is stored on the row of an order that is not payable.
  expect(await orderRow(bookingId)).toMatchObject({ order_priced_at: null, hold_ends_at: null });

  const replay = await complete(paid.checkoutId, key);
  expect(replay.status).toBe(504);
  expect(sent("OrderPricing")).toHaveLength(1);
  expect(sent("WalletBalance")).toHaveLength(1);
  expect(sent("CancelOrder")).toHaveLength(0);
}

/**
 * Whether any text the file can read of the booking holds `values` (a balance's text or its minor units as a number of
 * its own): the answers, every API log line, the call-log rows, the booking's events and outbox rows, its order row.
 */
async function expectNowhere(
  bookingId: string,
  answers: readonly string[],
  values: readonly string[],
): Promise<void> {
  const stored = JSON.stringify([
    await callsOf(bookingId),
    await eventsAndOutbox(bookingId),
    await orderRow(bookingId),
    await inBeta((trx) => trx.selectFrom("bookings").selectAll().where("id", "=", bookingId).execute()),
  ]);
  const logged = api.sink.lines.join("\n");
  for (const value of values) {
    const pattern = new RegExp(`(?<![0-9A-Za-z])${value.replace(".", "\\.")}(?![0-9A-Za-z])`);
    expect(stored, `a stored row holds ${value}`).not.toMatch(pattern);
    expect(logged, `a log line holds ${value}`).not.toMatch(pattern);
    for (const answer of answers) {
      expect(answer, `an answer holds ${value}`).not.toMatch(pattern);
    }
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
    ["completeCheckout", [201, 402, 502, 504]],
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
  clock = new ManualClock(new Date());
  fake = await startPkfareFake({ clock });
  api = await createTestApp({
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
  // No single-flight key and no cached platform row from the test before; the fake answers its defaults again, on the
  // system time, with no wallet.
  await redis.client.flushdb();
  clock.set(new Date());
  fake.clearScripts();
  fake.clearOrderScripts();
  fake.resetOrders();
  fake.resetWallet();
  fake.clearRequests();
  stripe.reset();
  api.sink.lines.length = 0;
});

describe("a PKFare order is captured only once Check payable answered payable (OBE-170)", () => {
  it("[OBE-170 AC1] captures after one OrderPricing at the debit and one WalletBalance equal to it, and stores the order pricing on the order row", async () => {
    fake.setWallet({ currency: "USD", available: DEBIT });
    const paid = await paidCheckout();
    fake.clearRequests();
    stripe.reset();
    const key = randomUUID();
    const before = Date.now();

    const res = await complete(paid.checkoutId, key);

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expectResponseToMatch("completeCheckout", res);
    const bookingId = bookingIdOf(res);
    const order = theOrder();
    expect(sent("OrderPricing")).toHaveLength(1);
    expect(sent("WalletBalance")).toHaveLength(1);
    expect(sent("CancelOrder")).toHaveLength(0);
    expect(fake.walletCounts()).toEqual({ reads: 1, debits: 0, refusals: 0 });
    // One capture at Stripe, after payable.
    expect(stripePosts("/capture")).toHaveLength(1);
    expect(stripePosts("/cancel")).toHaveLength(0);
    expect(await paymentRow(paid.paymentId)).toMatchObject({ status: "captured", booking_id: bookingId });
    // The order row: the time asked, the pricing's amount and currency, the hold end and the expected debit.
    const row = await orderRow(bookingId);
    expect(row).toMatchObject({
      supplier_order_ref: order.orderNum,
      order_priced_amount: DEBIT,
      expected_debit_amount: DEBIT,
      currency: "USD",
    });
    expect(row.hold_ends_at?.getTime()).toBe(toSecond(order.holdEnd));
    expect(row.order_priced_at?.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(row.order_priced_at?.getTime()).toBeLessThanOrEqual(Date.now());
    // The call log: the re-price, the order, OrderPricing, then WalletBalance with PKFare's code only.
    const calls = await callsOf(bookingId);
    expect(calls.map((call) => call.supplier_operation)).toEqual([
      "PrecisePricing",
      "Penalty",
      "PreciseBooking",
      "OrderPricing",
      "WalletBalance",
    ]);
    expect(calls[4]).toMatchObject({
      request_body: {},
      response_body: { errorCode: "0" },
      outcome: "success",
    });
    expect(Object.keys(calls[4]?.response_body as object)).toEqual(["errorCode"]);
    expect(calls[3]?.response_body).toMatchObject({
      errorCode: "0",
      data: { orderNum: order.orderNum, solution: { currency: "USD" } },
    });
    // Until OBE-172 the PKFare adapter has no Request ticketing: confirmed and captured, its ticketing failed and not
    // sent again (a source paid from a supplier balance).
    expect(await bookingRow(bookingId)).toMatchObject({ status: "confirmed", ticketing_status: "failed" });
    expect(sent("Ticketing")).toHaveLength(0);

    // Once per completion: the same key reads no balance and sends no second OrderPricing.
    const replay = await complete(paid.checkoutId, key);
    expect(replay.status).toBe(201);
    expect(sent("OrderPricing")).toHaveLength(1);
    expect(fake.walletCounts().reads).toBe(1);
    expect(stripePosts("/capture")).toHaveLength(1);
  });

  it("[OBE-170 AC1] captures an order priced below the expected debit (booked at the recorded order-paid-cancel): the row keeps both amounts", async () => {
    fake.setWallet({ currency: "USD", available: DEBIT });
    const paid = await paidCheckout();
    fake.clearRequests();
    fake.scriptBooking({ kind: "fixture", scenario: "order-paid-cancel" }, { times: 1 });

    const res = await complete(paid.checkoutId);

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const bookingId = bookingIdOf(res);
    expect(theOrder().bookedAs).toBe("order-paid-cancel");
    expect(await orderRow(bookingId)).toMatchObject({
      order_priced_amount: LOWER,
      expected_debit_amount: DEBIT,
      currency: "USD",
    });
    expect(stripePosts("/capture")).toHaveLength(1);
    expect(sent("CancelOrder")).toHaveLength(0);
    expect(fake.walletCounts()).toEqual({ reads: 1, debits: 0, refusals: 0 });
  });
});

describe("the three refusals release the order (OBE-170)", () => {
  it("[OBE-170 AC2] releases an order priced above the re-priced offer's debit (higher_amount), reading no balance", async () => {
    fake.setWallet({ currency: "USD", available: "7319.46" });
    const paid = await paidCheckout();
    fake.clearRequests();
    stripe.reset();
    // The re-price answers the recorded order-c (64.09); the booking the recorded success (65.42).
    fake.script("PrecisePricing", { kind: "fixture", scenario: "order-c" }, { times: 1 });
    const key = randomUUID();

    const res = await complete(paid.checkoutId, key);

    await expectReleased(res, paid, key, 0);
    expect(theOrder().bookedAs).toBe("success");
  });

  it("[OBE-170 AC2] releases an order whose balance is one minor unit short of the debit (balance_short), reading it once", async () => {
    fake.setWallet({ currency: "USD", available: "65.41" });
    const paid = await paidCheckout();
    fake.clearRequests();
    stripe.reset();
    const key = randomUUID();

    const res = await complete(paid.checkoutId, key);

    await expectReleased(res, paid, key, 1);
  });

  it("[OBE-170 AC2] releases an order whose hold ended before the completion asked (refused), reading no balance", async () => {
    fake.setWallet({ currency: "USD", available: "7319.46" });
    const paid = await paidCheckout();
    fake.clearRequests();
    stripe.reset();
    // The fake's clock three hours behind: the order's two-hour hold has ended when the adapter asks.
    clock.set(new Date(Date.now() - 3 * 60 * 60 * 1000));
    const key = randomUUID();

    const res = await complete(paid.checkoutId, key);

    expect(theOrder().holdEnd.getTime()).toBeLessThan(Date.now());
    expect(theOrder().holdEnd.getTime() - theOrder().createdAt.getTime()).toBe(HOLD_MS);
    await expectReleased(res, paid, key, 0);
  });
});

describe("nothing proves the order payable: it stays pending for the staff (OBE-170)", () => {
  it("[OBE-170 AC3] keeps the booking pending with its hold when WalletBalance answers PKFare's B207 (no wallet set)", async () => {
    const paid = await paidCheckout();
    fake.clearRequests();
    stripe.reset();
    const key = randomUUID();

    const res = await complete(paid.checkoutId, key);

    await expectPending(res, paid, key);
    expect(fake.requests().filter((entry) => entry.operation === "WalletBalance")).toEqual([
      expect.objectContaining({ errorCode: "B207" }),
    ]);
  });

  it("[OBE-170 AC3] keeps the booking pending with its hold when WalletBalance's connection drops", async () => {
    fake.setWallet({ currency: "USD", available: "7319.46" });
    fake.scriptWallet({ kind: "drop" }, { times: 1 });
    const paid = await paidCheckout();
    fake.clearRequests();
    stripe.reset();
    const key = randomUUID();

    const res = await complete(paid.checkoutId, key);

    await expectPending(res, paid, key);
    expect(fake.walletCounts().reads).toBe(1);
  });
});

describe("the wallet balance is never stored, logged or returned (OBE-170 AC4)", () => {
  it("[OBE-170 AC4] holds neither a covering balance (7319.46) nor a short one (65.41) in any answer, log line or row", async () => {
    fake.setWallet({ currency: "USD", available: "7319.46" });
    const covered = await paidCheckout();
    const payable = await complete(covered.checkoutId);
    expect(payable.status, JSON.stringify(payable.body)).toBe(201);
    const payableId = bookingIdOf(payable);

    fake.setWallet({ currency: "USD", available: "65.41" });
    const short = await paidCheckout();
    const released = await complete(short.checkoutId);
    expect(released.status, JSON.stringify(released.body)).toBe(502);
    const releasedId = String((await paymentRow(short.paymentId)).booking_id);

    const answers = [payable.text, released.text];
    for (const bookingId of [payableId, releasedId]) {
      await expectNowhere(bookingId, answers, ["7319.46", "731946", "65.41", "6541"]);
    }
    expect(fake.walletCounts()).toEqual({ reads: 2, debits: 0, refusals: 0 });
  });
});
