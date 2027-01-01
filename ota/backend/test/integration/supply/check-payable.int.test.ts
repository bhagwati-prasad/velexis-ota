// Check payable between Create order and the record step (OBE-142, its steps 3 to 5; multi-supplier plan §4.1, the row
// "Check payable", and §4.9, step 4 of the flow, plan key BM3-01; OADR-0020 items 4 and 6 in the part OBE-142 builds)
// against PostgreSQL 16, Redis 7, the Amadeus stub and the fake Stripe API of test/helpers/fake-stripe.ts, through the
// API in process (createTestApp), as test/integration/bookings/complete-stripe.int.test.ts runs checkout.complete: the
// template clone (tenant_alpha), alpha on the Velexis test Amadeus account (the stub) with its Velexis-mode Stripe
// connection and a secret test key, the storefront settings and the default markup rule as provisioning seeds them, and
// a guest checkout of a priced offer of the stub's offer 2 with its traveller, contact and special request, paid with a
// card payment confirmed on the fake.
//
//   - With the Amadeus adapter, a completion (issue_after_payment) sends the requests of before: the Amadeus requests
//     the stub received (method, path, query) and the `supplier_requests` rows written (operation, method, status,
//     outcome) are those of the golden file `complete/issue-after-payment.json` of OBE-124, in order. The adapter's
//     Check payable answered `payable` once, with no call record, and the booking is recorded, captured and ticketed as
//     before. golden-booking.int.test.ts keeps comparing the bodies byte for byte.
//   - An outcome other than `payable` (the engine's answer, a spy of `SupplyEngine.checkPayable`, since the Amadeus
//     adapter never answers one; OBE-170 brings a source that does): `refused`, `higher_amount`, `balance_short` and
//     `unknown` each answer the `504 SUPPLIER_TIMEOUT` of a pending booking; the booking stays `pending` with its
//     checkout and no `reconcile_until`; nothing is captured or voided at Stripe and no `payment.void` is queued; no
//     Flight Order Issue leaves; no confirmation (no `booking.confirmed` e-mail, no `booking.created` event); one staff
//     alert (`staff.manual_review`, kind `order_not_payable`) in the outbox in neutral words, and the staff-only event
//     `booking.order_not_payable`. A same-key retry answers the same `504`, replayed.
//     2027-01-01 (OBE-170; plan §4.9, "Check payable refused, or the capture deadline passed: the order is released
//     and the card hold is voided"): `unknown` keeps that path; `refused`, `higher_amount` and `balance_short` release
//     the order instead, their case changed by design (the block's step 6; AGENTS.md §7): one Flight Order Management
//     DELETE of the created order after Flight Create Orders, one Stripe `/cancel` and no capture, the booking
//     `failed`, the payment `canceled`, the checkout `open`, no staff alert and no confirmation, and the answer
//     `502 SUPPLIER_ERROR` in neutral words; a same-key retry answers `402 PAYMENT_REQUIRED` (the payment is canceled,
//     as after a rejected order) and sends nothing more.
//
// The platform rows are written through X-075's builders (test/builders/platform-rows.ts; the lead's ruling S18).
// Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it:
// this file's two parts, and the engine's answer as a spy for the outcomes the Amadeus adapter never answers.
// 2026-12-09: accepted with the owner's go for wave 83.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getQueueToken } from "@nestjs/bullmq";
import { AppError } from "@velexis/errors";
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
import type { Queue } from "bullmq";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_PAYABLE, NOT_PAYABLE_EVENT } from "../../../src/bookings/booking-orchestrator.service";
import { newId } from "../../../src/common/ids";
import { OTA_QUEUE } from "../../../src/common/queues/queue-names";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { AmadeusCheckPayableCall } from "../../../src/supply/adapters/amadeus/check-payable-call";
import { SupplyEngine } from "../../../src/supply/engine";
import type { CheckPayableCallResult } from "../../../src/supply/interface";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import type { TenantTransaction } from "../../../src/tenancy/tenant-tx";
import { buildStripeConfirmation } from "../../builders/bookings";
import { buildContactInput, buildTravelerInput, dateFromToday } from "../../builders/checkouts";
import { insertAmadeusAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { startFakeStripe, stripeEndpointModule, type FakeStripe } from "../../helpers/fake-stripe";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

const FLIGHT_DATE = dateFromToday(60);
const LAST_TICKETING_DATE = dateFromToday(30);
const OPS_EMAIL = "ops@alpha-travel.example";
/** The golden file of OBE-124 that holds the requests of an issue_after_payment completion. */
const GOLDEN = join(__dirname, "../../supply/golden/booking/complete/issue-after-payment.json");

/** The Velexis account's test keys of this run: Stripe's shapes, random, never a real key. */
const SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
const PUBLISHABLE_KEY = `pk_test_${randomBytes(20).toString("hex")}`;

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
let alphaSk: string;

/** The platform rows of the file, in one place (ruling S18): the account, alpha with its connections, its key. */
async function seedPlatformRows(clientId: string, secret: string): Promise<void> {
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
  const tenantId = newId("ten");
  const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  await migrator
    .insertInto("platform.tenants")
    .values({ id: tenantId, key: "alpha", name: "alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: tenantId,
    environment: "test",
    credential_source: "velexis",
    amadeus_account_id: accountId,
    office_ids: [office],
    default_office_id: office,
    queuing_office_id: office,
    owner_office_id: office,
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
      statement_descriptor_suffix: "ALPHA TRAVEL",
    })
    .execute();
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
  alphaSk = key;
}

const idempotencyKey = (): string => randomBytes(16).toString("hex");
const headers = (): Record<string, string> => ({ "X-Api-Key": alphaSk });
const alphaTx = <T>(run: (trx: TenantTransaction) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, "tenant_alpha", run);

interface Money {
  readonly amount: string;
  readonly currency: string;
}

interface CheckoutBody {
  readonly id: string;
  readonly totals: { readonly total: Money };
}

interface PaymentBody {
  readonly id: string;
  readonly providerPaymentId: string | null;
}

interface ErrorBody {
  readonly error: { readonly code: string; readonly details?: Record<string, unknown> };
}

let searchCount = 0;

/** A paid guest checkout of alpha for the stub's offer 2 of a new search, its flight moved 60 days ahead. */
async function paidCheckout(): Promise<{ readonly checkout: CheckoutBody; readonly payment: PaymentBody }> {
  searchCount += 1;
  const searched = await request(api.server)
    .post("/v1/flight-searches")
    .set({ ...headers(), "Idempotency-Key": idempotencyKey() })
    .send({
      mode: "simple",
      originLocationCode: "MAD",
      destinationLocationCode: "ORY",
      departureDate: dateFromToday(60 + searchCount),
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
    .set({ ...headers(), "Idempotency-Key": idempotencyKey() })
    .send({ offerIds: [offerId] });
  expect(priced.status).toBe(201);
  const created = await request(api.server)
    .post("/v1/checkouts")
    .set({ ...headers(), "Idempotency-Key": idempotencyKey() })
    .send({ pricedOfferId: (priced.body as { id: string }).id });
  expect(created.status).toBe(201);
  const checkoutId = (created.body as CheckoutBody).id;
  for (const [path, body] of [
    ["travelers", { travelers: [buildTravelerInput()] }],
    ["contacts", { contacts: [buildContactInput()] }],
    ["remarks", { remarks: [{ text: "Vegetarian meal please", travelerIds: ["1"] }] }],
  ] as const) {
    const res = await request(api.server)
      .put(`/v1/checkouts/${checkoutId}/${path}`)
      .set(headers())
      .send(body);
    expect(res.status).toBe(200);
  }
  const checkout = (await request(api.server).get(`/v1/checkouts/${checkoutId}`).set(headers()))
    .body as CheckoutBody;
  const paid = await request(api.server)
    .post(`/v1/checkouts/${checkoutId}/payments`)
    .set({ ...headers(), "Idempotency-Key": idempotencyKey() })
    .send({ method: "card", termsAccepted: true });
  expect(paid.status).toBe(201);
  const payment = paid.body as PaymentBody;
  stripe.update(
    payment.providerPaymentId ?? "",
    buildStripeConfirmation(Math.round(Number(checkout.totals.total.amount) * 100)),
  );
  return { checkout, payment };
}

const complete = (checkoutId: string, key: string = idempotencyKey()) =>
  request(api.server)
    .post(`/v1/checkouts/${checkoutId}/complete`)
    .set({ ...headers(), "Idempotency-Key": key })
    .send({});

async function bookingRow(bookingId: string) {
  return await alphaTx((trx) =>
    trx
      .selectFrom("bookings")
      .select([
        "status",
        "ticketing_status",
        "checkout_id",
        "record_locator",
        "supplier_order_ref",
        "reconcile_until",
        sql<string>`amount_paid::text`.as("paid"),
      ])
      .where("id", "=", bookingId)
      .executeTakeFirstOrThrow(),
  );
}

async function eventsOf(bookingId: string) {
  return await alphaTx((trx) =>
    trx
      .selectFrom("booking_events")
      .select(["type", "data", "visible_to_customer"])
      .where("booking_id", "=", bookingId)
      .orderBy("created_at")
      .execute(),
  );
}

async function notificationsOf(bookingId: string) {
  return await alphaTx((trx) =>
    trx
      .selectFrom("notifications")
      .select(["template_key", "dedupe_key", "recipient", "payload"])
      .where("booking_id", "=", bookingId)
      .orderBy("template_key")
      .execute(),
  );
}

async function paymentRow(paymentId: string) {
  return await alphaTx((trx) =>
    trx
      .selectFrom("payments")
      .select(["status", "booking_id", sql<string>`amount_captured::text`.as("captured")])
      .where("id", "=", paymentId)
      .executeTakeFirstOrThrow(),
  );
}

async function checkoutStatus(checkoutId: string): Promise<string> {
  const row = await alphaTx((trx) =>
    trx.selectFrom("checkouts").select("status").where("id", "=", checkoutId).executeTakeFirstOrThrow(),
  );
  return row.status;
}

/** The `supplier_requests` rows of a booking, in order, on the columns the comparison reads. */
async function supplierRequestsOf(bookingId: string) {
  return await alphaTx((trx) =>
    trx
      .selectFrom("supplier_requests")
      .select(["operation", "amadeus_operation_id", "http_method", "http_status", "outcome"])
      .where("booking_id", "=", bookingId)
      .orderBy("created_at")
      .execute(),
  );
}

/** The Amadeus requests the stub received since the last clear, the token request left out, order ids masked. */
function amadeusRequests(): Array<{
  readonly method: string;
  readonly path: string;
  readonly query: string;
}> {
  const orders = new Map<string, string>();
  return stub
    .requests()
    .filter((entry) => entry.operation !== "oauth2Token")
    .map((entry) => {
      const path = entry.path.replace(
        /^(\/v1\/booking\/flight-orders\/)([^/]+)/,
        (_all, prefix: string, id: string) => {
          const placeholder = orders.get(id) ?? `<order-${orders.size + 1}>`;
          orders.set(id, placeholder);
          return `${prefix}${placeholder}`;
        },
      );
      const query = new URLSearchParams(
        Object.entries(entry.query).flatMap(([name, value]) =>
          (typeof value === "string" ? [value] : [...value]).map((one): [string, string] => [name, one]),
        ),
      ).toString();
      return { method: entry.method, path, query };
    });
}

const stripePosts = (suffix: string) =>
  stripe.requests.filter((req) => req.method === "POST" && req.path.endsWith(suffix));

/** The `payment.void` job of a payment on `ota-payments`, if one was queued. */
async function queuedVoid(paymentId: string) {
  const queue = api.app.get<Queue>(getQueueToken(OTA_QUEUE.payments), { strict: false });
  return (await queue.getJob(`payment-void-${paymentId}`)) ?? undefined;
}

beforeAll(async () => {
  preloadOpenApiDocument();
  // The response validators of these operations compile on their first check: here, with every status checked below.
  const checker = responseChecker("ota");
  for (const status of [201, 402, 502, 504]) {
    checker.check("completeCheckout", { status, body: {} });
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
    max: 3,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  const clientId = `velexis-test-${randomBytes(4).toString("hex")}`;
  const secret = randomBytes(24).toString("base64url");
  await seedPlatformRows(clientId, secret);
  await alphaTx(async (trx) => {
    await seedStorefrontSettings(trx, { name: "Alpha Travel", defaultCurrency: "EUR", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
    await trx
      .updateTable("storefront_settings")
      .set({
        ops_alert_email: OPS_EMAIL,
        time_zone: "Europe/Madrid",
        ticketing_policy: "issue_after_payment",
      })
      .execute();
  });
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret: secret } });
  api = await createTestApp({
    database: db,
    redis,
    imports: [stripeEndpointModule(stripe.endpoint)],
    env: {
      AMADEUS_BASE_URL_TEST: stub.url,
      STRIPE_SECRET_KEY_TEST: SECRET_KEY,
      STRIPE_PUBLISHABLE_KEY_TEST: PUBLISHABLE_KEY,
    },
  });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await stub?.stop();
  await stripe?.close();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

/** The budget of the hook that opens each test: a flush and a reset. */
const SETUP_TIMEOUT_MS = 30_000;

beforeEach(async () => {
  // Full Amadeus buckets, rate limits and no cached rows or jobs from the previous test.
  await redis.client.flushdb();
  stripe.reset();
  vi.restoreAllMocks();
}, SETUP_TIMEOUT_MS);

describe("Check payable with the Amadeus adapter, in a completion on the stub [OBE-142]", () => {
  it("sends the Amadeus requests and writes the supplier_requests rows of before: the golden file of the completion [OBE-142 AC]", async () => {
    const check = vi.spyOn(AmadeusCheckPayableCall.prototype, "check");
    const { checkout, payment } = await paidCheckout();
    stub.clearRequests();

    const res = await complete(checkout.id);

    expect(res.status).toBe(201);
    expectResponseToMatch("completeCheckout", res);
    const bookingId = (res.body as { booking: { id: string } }).booking.id;
    // The adapter answered `payable` once, from the created order, with no call record.
    expect(check).toHaveBeenCalledOnce();
    expect(await check.mock.results[0]?.value).toEqual({ outcome: "payable", call: null });
    const [context, query] = check.mock.calls[0] ?? [];
    expect(context).toMatchObject({ operation: "checkout.complete", bookingId });
    expect(query?.order.supplierOrderRef).toBe((await bookingRow(bookingId)).supplier_order_ref);

    // The requests of before, in order: Flight Create Orders, then Flight Order Issue, and nothing else.
    const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as {
      amadeus: Array<{ method: string; path: string; query: string }>;
      supplierRequests: Array<Record<string, unknown>>;
    };
    expect(amadeusRequests()).toEqual(
      golden.amadeus.map(({ method, path, query }) => ({ method, path, query })),
    );
    expect(await supplierRequestsOf(bookingId)).toEqual(
      golden.supplierRequests.map((row) => ({
        operation: row["operation"],
        amadeus_operation_id: row["amadeus_operation_id"],
        http_method: row["http_method"],
        http_status: row["http_status"],
        outcome: row["outcome"],
      })),
    );

    // Recorded, captured and ticketed as before.
    expect(await bookingRow(bookingId)).toMatchObject({
      status: "ticketed",
      ticketing_status: "issued",
      paid: checkout.totals.total.amount,
    });
    expect(stripePosts("/capture")).toHaveLength(1);
    expect(stripePosts("/cancel")).toHaveLength(0);
    expect(await paymentRow(payment.id)).toMatchObject({ status: "captured" });
    expect((await notificationsOf(bookingId)).map((row) => row.template_key)).toContain("booking.confirmed");
  });
});

/**
 * A completion whose Check payable answers `outcome` (the engine's answer, spied): the `504` of a pending booking with
 * its checkout and no `reconcile_until`, nothing captured or voided, no Flight Order Issue, no confirmation, one staff
 * alert in neutral words and the staff-only event; a same-key retry answers the same `504`, replayed. `unknown` keeps
 * this path; OBE-170 gives the three refusals the release path, so their case below changes and this helper and the
 * case of `unknown` stay as they are.
 */
async function expectPendingForStaff(
  outcome: "refused" | "higher_amount" | "balance_short" | "unknown",
): Promise<void> {
  const answer: CheckPayableCallResult = {
    outcome,
    error: new AppError(outcome === "unknown" ? "SUPPLIER_TIMEOUT" : "SUPPLIER_REJECTED"),
    call: null,
  };
  const checked = vi.spyOn(SupplyEngine.prototype, "checkPayable").mockResolvedValueOnce(answer);
  const { checkout, payment } = await paidCheckout();
  stub.clearRequests();
  stripe.reset();
  const key = idempotencyKey();

  const res = await complete(checkout.id, key);

  expect(res.status, outcome).toBe(504);
  expectResponseToMatch("completeCheckout", res);
  const error = (res.body as ErrorBody).error;
  expect(error.code, outcome).toBe("SUPPLIER_TIMEOUT");
  const bookingId = String(error.details?.["bookingId"]);
  expect(checked, outcome).toHaveBeenCalledOnce();
  expect(checked.mock.calls[0]?.[0], outcome).toMatchObject({ bookingId });

  // The order was created and nothing was sent after it: no Flight Order Issue.
  expect(
    amadeusRequests().map(({ method, path }) => `${method} ${path}`),
    outcome,
  ).toEqual(["POST /v1/booking/flight-orders"]);
  // Pending, with its checkout and no reconciliation window; nothing recorded.
  expect(await bookingRow(bookingId), outcome).toEqual({
    status: "pending",
    ticketing_status: "pending",
    checkout_id: checkout.id,
    record_locator: null,
    supplier_order_ref: null,
    reconcile_until: null,
    paid: "0.00",
  });
  // Nothing captured, nothing voided: the card hold is kept.
  expect(stripePosts("/capture"), outcome).toHaveLength(0);
  expect(stripePosts("/cancel"), outcome).toHaveLength(0);
  expect(stripe.intents.get(payment.providerPaymentId ?? "")?.status, outcome).toBe("requires_capture");
  expect(await paymentRow(payment.id), outcome).toEqual({
    status: "authorized",
    booking_id: bookingId,
    captured: "0.00",
  });
  expect(await queuedVoid(payment.id), outcome).toBeUndefined();
  expect(await checkoutStatus(checkout.id), outcome).toBe("payment_pending");
  // No confirmation: no booking.confirmed e-mail, no customer-visible event; one staff alert in neutral words.
  const notifications = await notificationsOf(bookingId);
  expect(
    notifications.map((row) => [row.template_key, row.dedupe_key, row.recipient]),
    outcome,
  ).toEqual([["staff.manual_review", `staff.manual_review:${bookingId}:${NOT_PAYABLE}`, OPS_EMAIL]]);
  const alert = JSON.stringify(notifications[0]?.payload);
  expect(alert, outcome).toContain("could not be confirmed as payable");
  expect(alert, outcome).not.toMatch(/refused|higher|balance|short|unknown|amadeus/i);
  const events = await eventsOf(bookingId);
  expect(
    events.map((event) => event.type),
    outcome,
  ).toEqual(["booking.create_order_started", NOT_PAYABLE_EVENT]);
  expect(
    events.every((event) => !event.visible_to_customer),
    outcome,
  ).toBe(true);
  expect(events[1]?.data, outcome).toEqual({ checkoutId: checkout.id });

  // The same key answers the same 504, replayed, while the booking is pending; nothing more is sent.
  const replay = await complete(checkout.id, key);
  expect(replay.status, outcome).toBe(504);
  expectResponseToMatch("completeCheckout", replay);
  expect((replay.body as ErrorBody).error.details, outcome).toMatchObject({ bookingId, replayed: true });
  expect(amadeusRequests(), outcome).toHaveLength(1);
  expect(stripePosts("/capture"), outcome).toHaveLength(0);
}

describe("an outcome of Check payable other than payable, in a completion on the stub [OBE-142]", () => {
  // One test per outcome, so that each starts with full rate limits and buckets (the file's beforeEach).
  it("captures, voids and confirms nothing for unknown: the booking stays pending with a staff alert [OBE-142 AC]", async () => {
    await expectPendingForStaff("unknown");
  });

  // OBE-170's release path (plan §4.9), changed by design from the path of unknown that this case pinned until OBE-170
  // (the block's step 6; AGENTS.md §7).
  it.each(["refused", "higher_amount", "balance_short"] as const)(
    "releases the order for %s: one DELETE of the created order, the hold voided, the booking failed, 502 [OBE-142 AC; OBE-170 AC2]",
    async (outcome) => {
      await expectReleased(outcome);
    },
  );
});

/**
 * A completion whose Check payable answers `outcome`, one of the three refusals (the engine's answer, spied; OBE-170):
 * the order released through the Amadeus adapter's Cancel or release (a DELETE of the created order), the hold voided,
 * the booking failed with the check's code, no staff alert and no confirmation, and `502 SUPPLIER_ERROR` in neutral
 * words; a same-key retry answers `402 PAYMENT_REQUIRED` and sends nothing more.
 */
async function expectReleased(outcome: "refused" | "higher_amount" | "balance_short"): Promise<void> {
  const answer: CheckPayableCallResult = { outcome, error: new AppError("SUPPLIER_REJECTED"), call: null };
  const checked = vi.spyOn(SupplyEngine.prototype, "checkPayable").mockResolvedValueOnce(answer);
  const { checkout, payment } = await paidCheckout();
  stub.clearRequests();
  stripe.reset();
  const key = idempotencyKey();

  const res = await complete(checkout.id, key);

  expect(res.status, outcome).toBe(502);
  expectResponseToMatch("completeCheckout", res);
  const error = (res.body as ErrorBody).error;
  expect(error.code, outcome).toBe("SUPPLIER_ERROR");
  expect(JSON.stringify(res.body), outcome).not.toMatch(/refused|higher|balance|short|amadeus/i);
  expect(checked, outcome).toHaveBeenCalledOnce();
  // The order was created, then released: one DELETE of it, and no Flight Order Issue.
  expect(
    amadeusRequests().map(({ method, path }) => `${method} ${path}`),
    outcome,
  ).toEqual(["POST /v1/booking/flight-orders", "DELETE /v1/booking/flight-orders/<order-1>"]);
  const bookingId = String((await paymentRow(payment.id)).booking_id);
  expect(await bookingRow(bookingId), outcome).toMatchObject({
    status: "failed",
    checkout_id: null,
    supplier_order_ref: null,
    paid: "0.00",
  });
  // The hold voided at Stripe, nothing captured; the checkout open again.
  expect(stripePosts("/capture"), outcome).toHaveLength(0);
  expect(stripePosts("/cancel"), outcome).toHaveLength(1);
  expect(stripe.intents.get(payment.providerPaymentId ?? "")?.status, outcome).toBe("canceled");
  expect(await paymentRow(payment.id), outcome).toMatchObject({ status: "canceled", captured: "0.00" });
  expect(await checkoutStatus(checkout.id), outcome).toBe("open");
  // No confirmation and no staff alert; the booking's events end with its failure.
  expect(await notificationsOf(bookingId), outcome).toEqual([]);
  const events = await eventsOf(bookingId);
  expect(
    events.map((event) => event.type),
    outcome,
  ).toEqual(["booking.create_order_started", "booking.failed"]);

  // The same key sends nothing more: the payment is canceled.
  const replay = await complete(checkout.id, key);
  expect(replay.status, outcome).toBe(402);
  expectResponseToMatch("completeCheckout", replay);
  expect((replay.body as ErrorBody).error.code, outcome).toBe("PAYMENT_REQUIRED");
  expect(amadeusRequests(), outcome).toHaveLength(2);
  expect(stripePosts("/cancel"), outcome).toHaveLength(1);
}
