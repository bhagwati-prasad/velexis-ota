// OBE-218 (the owner's picks 1B and 2B for OBE-128's two open points, 2026-12-08; OADR-0003 points 5 and 9 and their
// notes of 2026-12-08): checkout.complete of a source the reconciliation cannot search, whose Create order throws after
// the engine's pre-action point or answers outside its four outcomes, against PostgreSQL 16, Redis 7, the Amadeus stub
// and the fake Stripe API, through the API in process (createTestApp).
//
// Two tenants on Velexis supply, each with a secret test key and a guest checkout paid with a card confirmed on the fake:
//   - beta on a Velexis source that the fake adapter serves (test/supply/fake-adapter.ts, unchanged), the stub source,
//     set up in this file as OBE-217's velexis-offer-ids.int.test.ts sets it up: its platform rows written as
//     velexis_migrator before the first request (the supplier and its switch inline, Velexis's account of it and beta's
//     connection through X-075's builders, the lead's ruling S18), two spies on the API's registry
//     (`SupplyRegistry.adapter` answers the fake for its supplier, `SupplyRegistry.sources` adds the fake's source as
//     the supply source resolver reads it from those rows) and a mock of src/supply/readers that answers the fake's
//     readers for its supplier. The fake is outside RECONCILE_SUPPLIERS. A spy on its `createOrder.send` throws once
//     (with a message that holds a card-like value and a marker), and in a second checkout answers an outcome outside
//     the four. Each time the engine answers `unknown`, and the completion answers `504 SUPPLIER_TIMEOUT`: the booking
//     stays `pending` with `reconcile_outcome` and `ticketing_status` `manual_review` and no `reconcile_until`, holds
//     the events `booking.supplier_timeout` and `booking.reconcile_manual_review`, and the outbox one
//     `staff.manual_review` row with the neutral text of `notSearchableReason` and no supplier name; no reconcile job is
//     queued and nothing is voided. The checkout stays locked: a second completion with another key answers the same
//     `504` with `details.bookingId` (the orchestrator's step 0), a change to it `409 CHECKOUT_BEING_COMPLETED`, and the
//     spied `send` ran once. Then the console's close-review with `not_booked` (OBE-099) fails the booking, queues the
//     void and the e-mail `booking.not_confirmed`, whose flights the stub source's own offer reader read.
//   - alpha on the Velexis Amadeus source (the Velexis test Amadeus account, on the stub): a client error that is not an
//     `AppError` (a spy on the API's AmadeusClient) still answers `500 INTERNAL_ERROR`, the booking fails with that
//     code and the authorisation is kept, as before.
// No thrown message reaches a log line or a stored row.
//
// Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it:
// this file's name, its journeys and the copy of OBE-217's set-up of the stub source (test/helpers/ and
// test/supply/fake-adapter.ts are not in OBE-218's Files).
// 2026-12-09: accepted with the owner's go for wave 83.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { getQueueToken } from "@nestjs/bullmq";
import { encryptValue, hashApiKey, sha256Hex, type KeyProvider } from "@velexis/crypto";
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
import { NOT_SEARCHABLE_REVIEW } from "../../../src/bookings/booking-orchestrator.service";
import {
  notSearchableReason,
  RECONCILE_MANUAL_REVIEW_EVENT,
  RECONCILE_SUPPLIERS,
  reconcileJobId,
} from "../../../src/bookings/reconcile.service";
import { newId } from "../../../src/common/ids";
import { OTA_QUEUE } from "../../../src/common/queues/queue-names";
import { redisKeys } from "../../../src/common/redis/redis.keys";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { AmadeusClient } from "../../../src/supply/adapters/amadeus/amadeus.client";
import { CREATE_ORDER_UNKNOWN_EVENT } from "../../../src/supply/engine/supply-engine";
import type { NeutralOffer, SupplierReaders } from "../../../src/supply/interface";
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
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { startFakeStripe, stripeEndpointModule, type FakeStripe } from "../../helpers/fake-stripe";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import { FakeAdapter, fakeOffer } from "../../supply/fake-adapter";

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

/** Cloning the template, starting the stub, the fake Stripe API and the API's graph; the bound stops a hang. */
const SETUP_TIMEOUT_MS = Math.max(OPENAPI_SETUP_TIMEOUT_MS, 90_000);
/** One journey: a search, a priced offer, a paid checkout, two completions, a change, the staff's closure. */
const JOURNEY_TIMEOUT_MS = 60_000;

const FLIGHT_DATE = dateFromToday(60);
const LAST_TICKETING_DATE = dateFromToday(30);
const OPS_EMAIL = "ops@unknown-review.example";

/** The Velexis account's Stripe test keys of this run: Stripe's shapes, random, never a real key. */
const STRIPE_SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
const STRIPE_PUBLISHABLE_KEY = `pk_test_${randomBytes(20).toString("hex")}`;

/** Test data only: Visa's documented test PAN, in a thrown message that must reach no log line or stored row. */
const TEST_PAN = "4111111111111111";
/** A marker of this run in every thrown message. */
const MARKER = `thrown-${randomBytes(6).toString("hex")}`;

/** The stub source's supplier: the fake adapter's, with an adapter in the tests only. */
const STUB_SUPPLIER = new FakeAdapter().supplier;
/** The stub source's display name in the platform rows: no customer or staff text may hold it. */
const STUB_NAME = "Stub Source Air Supply";

const quietPoolLogger = { error: (): void => undefined };

interface Tenant {
  readonly name: "alpha" | "beta";
  readonly schema: "tenant_alpha" | "tenant_beta";
  /** Which Velexis source the tenant is on: the Velexis Amadeus account, or the stub source. */
  readonly supply: "amadeus" | "stub";
  id: string;
  sk: string;
}

const alpha: Tenant = { name: "alpha", schema: "tenant_alpha", supply: "amadeus", id: "", sk: "" };
const beta: Tenant = { name: "beta", schema: "tenant_beta", supply: "stub", id: "", sk: "" };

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
/** The stub source: the fake adapter the API's registry answers for STUB_SUPPLIER. */
const stubSource = new FakeAdapter();
stubReaders.current = stubSource.readers;

const inTenant = <T>(tenant: Tenant, fn: (trx: TenantTransaction) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, tenant.schema, fn);

interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly status: number;
    readonly message: string;
    readonly details?: Record<string, unknown>;
  };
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
  await migrator.insertInto("platform.suppliers").values({ id: STUB_SUPPLIER, name: STUB_NAME }).execute();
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
    partner_id: "made-up-partner-218",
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
    const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
    await insertSupplierConnectionRow(migrator, {
      id: newId("sc"),
      tenant_id: tenant.id,
      environment: "test",
      credential_source: "velexis",
      amadeus_account_id: accountId,
      office_ids: [office],
      default_office_id: office,
      queuing_office_id: office,
      owner_office_id: office,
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
        ops_alert_email: OPS_EMAIL,
        ...(tenant.supply === "stub" ? { ticketing_policy: "issue_at_booking" } : {}),
      })
      .execute();
  });
}

// ---- The stub source -----------------------------------------------------------------------------------------------

/**
 * Registers the stub source in the API's registry (see the file header). The spies are restored before each test
 * (`restoreMocks`), so each test that calls the API registers them again.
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

// ---- The checkout --------------------------------------------------------------------------------------------------

const idempotencyKey = (): string => randomUUID();
const headers = (tenant: Tenant): Record<string, string> => ({ "X-Api-Key": tenant.sk });

let searchCount = 0;

/** The offer of a search to book: the stub source's first, or the stub's offer 2 moved to FLIGHT_DATE. */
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

/** A paid guest checkout of `tenant`: search, price, checkout, traveller, contact, card payment confirmed. */
async function paidCheckout(
  tenant: Tenant,
): Promise<{ readonly checkoutId: string; readonly paymentId: string; readonly providerPaymentId: string }> {
  if (tenant.supply === "stub") {
    stubSource.scriptSearch({ outcome: "ok", offers: [stubOffer(), stubOffer()] });
  }
  searchCount += 1;
  const searched = await request(api.server)
    .post("/v1/flight-searches")
    .set({ ...headers(tenant), "Idempotency-Key": idempotencyKey() })
    .send({
      mode: "simple",
      originLocationCode: "MAD",
      destinationLocationCode: "ORY",
      departureDate: dateFromToday(60 + searchCount),
      adults: 1,
    });
  expect([searched.status, (searched.body as Partial<ErrorBody>).error?.code]).toEqual([201, undefined]);
  const offerId = await bookableOffer(tenant, (searched.body as { id: string }).id);
  const priced = await request(api.server)
    .post("/v1/priced-offers")
    .set({ ...headers(tenant), "Idempotency-Key": idempotencyKey() })
    .send({ offerIds: [offerId] });
  expect([priced.status, (priced.body as Partial<ErrorBody>).error?.code]).toEqual([201, undefined]);
  const created = await request(api.server)
    .post("/v1/checkouts")
    .set({ ...headers(tenant), "Idempotency-Key": idempotencyKey() })
    .send({ pricedOfferId: (priced.body as { id: string }).id });
  expect(created.status).toBe(201);
  const checkoutId = (created.body as { id: string }).id;
  for (const [path, body] of [
    ["travelers", { travelers: [buildTravelerInput()] }],
    ["contacts", { contacts: [buildContactInput()] }],
  ] as const) {
    const res = await request(api.server)
      .put(`/v1/checkouts/${checkoutId}/${path}`)
      .set(headers(tenant))
      .send(body);
    expect(res.status).toBe(200);
  }
  const paid = await request(api.server)
    .post(`/v1/checkouts/${checkoutId}/payments`)
    .set({ ...headers(tenant), "Idempotency-Key": idempotencyKey() })
    .send({ method: "card", termsAccepted: true });
  expect(paid.status).toBe(201);
  const payment = paid.body as { id: string; amount: { amount: string }; providerPaymentId: string | null };
  const providerPaymentId = payment.providerPaymentId ?? "";
  stripe.update(providerPaymentId, buildStripeConfirmation(Math.round(Number(payment.amount.amount) * 100)));
  return { checkoutId, paymentId: payment.id, providerPaymentId };
}

const complete = (tenant: Tenant, checkoutId: string, key: string = idempotencyKey()) =>
  request(api.server)
    .post(`/v1/checkouts/${checkoutId}/complete`)
    .set({ ...headers(tenant), "Idempotency-Key": key })
    .send({});

// ---- Rows ----------------------------------------------------------------------------------------------------------

async function bookingRow(tenant: Tenant, bookingId: string) {
  return await inTenant(tenant, (trx) =>
    trx
      .selectFrom("bookings")
      .select([
        "status",
        "reference",
        "supplier",
        "checkout_id",
        "reconcile_until",
        "reconcile_outcome",
        "ticketing_status",
        "ticketing_next_attempt_at",
        "failure_code",
      ])
      .where("id", "=", bookingId)
      .executeTakeFirstOrThrow(),
  );
}

async function bookingsOfCheckout(tenant: Tenant, checkoutId: string): Promise<string[]> {
  const rows = await inTenant(tenant, (trx) =>
    trx.selectFrom("bookings").select("id").where("checkout_id", "=", checkoutId).execute(),
  );
  return rows.map((row) => row.id);
}

async function eventsOf(tenant: Tenant, bookingId: string) {
  return await inTenant(tenant, (trx) =>
    trx
      .selectFrom("booking_events")
      .select(["type", "data", "summary", "visible_to_customer"])
      .where("booking_id", "=", bookingId)
      .orderBy("created_at")
      .orderBy("id")
      .execute(),
  );
}

async function notificationsOf(tenant: Tenant, bookingId: string) {
  return await inTenant(tenant, (trx) =>
    trx
      .selectFrom("notifications")
      .select(["template_key", "dedupe_key", "recipient", "payload"])
      .where("booking_id", "=", bookingId)
      .orderBy("template_key")
      .execute(),
  );
}

async function paymentRow(tenant: Tenant, paymentId: string) {
  return await inTenant(tenant, (trx) =>
    trx
      .selectFrom("payments")
      .select(["status", "booking_id"])
      .where("id", "=", paymentId)
      .executeTakeFirstOrThrow(),
  );
}

async function checkoutStatus(tenant: Tenant, checkoutId: string): Promise<string> {
  const row = await inTenant(tenant, (trx) =>
    trx.selectFrom("checkouts").select("status").where("id", "=", checkoutId).executeTakeFirstOrThrow(),
  );
  return row.status;
}

/** Every value of the booking's rows that a thrown message could reach, as text. */
async function storedTextOf(tenant: Tenant, bookingId: string): Promise<string> {
  const rows = await inTenant(tenant, async (trx) => ({
    booking: await trx.selectFrom("bookings").selectAll().where("id", "=", bookingId).execute(),
    events: await trx.selectFrom("booking_events").selectAll().where("booking_id", "=", bookingId).execute(),
    notifications: await trx
      .selectFrom("notifications")
      .selectAll()
      .where("booking_id", "=", bookingId)
      .execute(),
    requests: await trx
      .selectFrom("supplier_requests")
      .selectAll()
      .where("booking_id", "=", bookingId)
      .execute(),
    idempotency: await sql<{ row: unknown }>`SELECT to_jsonb(k) AS row FROM idempotency_keys k`.execute(trx),
  }));
  return JSON.stringify(rows);
}

const stripePosts = (suffix: string) =>
  stripe.requests.filter((req) => req.method === "POST" && req.path.endsWith(suffix));

const queueOf = (name: string) => api.app.get<Queue>(getQueueToken(name), { strict: false });

/** The `payment.void` job of a payment on `ota-payments`, if one was queued. */
async function queuedVoid(paymentId: string) {
  return (await queueOf(OTA_QUEUE.payments).getJob(`payment-void-${paymentId}`)) ?? undefined;
}

/** The first `booking.reconcile` job of a booking on `ota-bookings`, if one was queued. */
async function queuedReconcile(bookingId: string) {
  return (await queueOf(OTA_QUEUE.bookings).getJob(reconcileJobId(bookingId, "first"))) ?? undefined;
}

// ---- The console ---------------------------------------------------------------------------------------------------

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let ipCounter = 0;

/** A staff member of beta with the agent role, signed in through the OTA admin (its service key, the test environment). */
async function signedInAgent(): Promise<Record<string, string>> {
  const accountId = newId("acc");
  await migrator
    .insertInto("platform.accounts")
    .values({
      id: accountId,
      email: `staff.${randomBytes(4).toString("hex")}@example.com`,
      full_name: "Maria Lopez",
      status: "active",
      email_verified_at: new Date(),
      locale: "en-GB",
      time_zone: "Europe/Paris",
      mfa_enabled: true,
    })
    .execute();
  const membershipId = newId("stf");
  await migrator
    .insertInto("platform.tenant_memberships")
    .values({ id: membershipId, tenant_id: beta.id, account_id: accountId, role: "agent", status: "active" })
    .execute();
  let token = "ptk_";
  for (let index = 0; index < 43; index += 1) {
    token += BASE62[randomInt(BASE62.length)];
  }
  const value = JSON.stringify({
    v: 1,
    accountId,
    tenantId: beta.id,
    membershipId,
    role: "agent",
    mfa: true,
    issuedAt: new Date().toISOString(),
    requestId: randomUUID(),
  });
  expect(await redis.client.set(redisKeys.portalToken(sha256Hex(token)).key, value, "EX", 60, "NX")).toBe(
    "OK",
  );
  ipCounter += 1;
  const session: Record<string, string> = {
    "X-Api-Key": testApiCredentials().serviceKey,
    "X-Velexis-End-User-IP": `198.51.100.${String(ipCounter)}`,
    "X-Velexis-End-User-Agent": "Mozilla/5.0 (OTA admin test, unknown outcome review)",
    "X-Velexis-Environment": "test",
  };
  const res = await request(api.server)
    .post("/v1/console/auth/sign-in")
    .set({ ...session, "Idempotency-Key": randomUUID() })
    .send({ grantType: "portal_token", portalToken: token });
  expect([res.status, (res.body as Partial<ErrorBody>).error?.code]).toEqual([200, undefined]);
  return {
    ...session,
    Authorization: `Bearer ${(res.body as { session: { accessToken: string } }).session.accessToken}`,
  };
}

// ---- Set-up --------------------------------------------------------------------------------------------------------

beforeAll(async () => {
  preloadOpenApiDocument();
  // The response validators of these operations compile on their first check: here, with every status checked below.
  const checker = responseChecker("ota");
  for (const status of [500, 504]) {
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
  // Every platform row is written before the first request.
  accountId = await insertAmadeusAccount(clientId, clientSecret);
  const stubSourceId = await insertStubSupplier();
  for (const tenant of [alpha, beta]) {
    await insertTenant(tenant, stubSourceId);
  }
  stub = await startAmadeusStub({ credentials: { clientId, clientSecret } });
  api = await createTestApp({
    database: db,
    redis,
    imports: [stripeEndpointModule(stripe.endpoint)],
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

beforeEach(async () => {
  // Full Amadeus buckets, rate limits and no cached rows or jobs from the previous test.
  await redis.client.flushdb();
  stripe.reset();
}, 30_000);

// ---- The stub source: the staff's review at once -------------------------------------------------------------------

/**
 * A completion of the stub source whose Create order `send` fails after the engine's hook as `failure` says: the
 * `504` of a pending booking in the staff's review at once, the checkout locked, and the console's `not_booked`.
 */
async function expectReviewAtOnce(failure: "threw" | "outside_row"): Promise<void> {
  expect(RECONCILE_SUPPLIERS).not.toContain(STUB_SUPPLIER);
  registerStubSource();
  const { checkoutId, paymentId, providerPaymentId } = await paidCheckout(beta);
  const send = vi.spyOn(stubSource.createOrder, "send");
  if (failure === "threw") {
    send.mockRejectedValueOnce(new TypeError(`${MARKER} card ${TEST_PAN} payload {"fake":true}`));
  } else {
    send.mockResolvedValueOnce({ outcome: "cancelled", note: MARKER } as never);
  }
  stripe.reset();
  const logsBefore = api.sink.lines.length;

  const res = await complete(beta, checkoutId);

  expect(res.status, failure).toBe(504);
  expectResponseToMatch("completeCheckout", res);
  const error = (res.body as ErrorBody).error;
  expect(error.code, failure).toBe("SUPPLIER_TIMEOUT");
  const bookingId = String(error.details?.["bookingId"]);
  expect(await bookingsOfCheckout(beta, checkoutId), failure).toEqual([bookingId]);
  expect(send, failure).toHaveBeenCalledOnce();

  // Pending, in the staff's review at once: both columns, no window, no next attempt, no job.
  const booking = await bookingRow(beta, bookingId);
  expect(booking, failure).toEqual({
    status: "pending",
    reference: expect.any(String),
    supplier: STUB_SUPPLIER,
    checkout_id: checkoutId,
    reconcile_until: null,
    reconcile_outcome: "manual_review",
    ticketing_status: "manual_review",
    ticketing_next_attempt_at: null,
    failure_code: null,
  });
  expect(await queuedReconcile(bookingId), failure).toBeUndefined();
  // Nothing voided or captured: the card hold is kept.
  expect(stripePosts("/cancel"), failure).toHaveLength(0);
  expect(stripePosts("/capture"), failure).toHaveLength(0);
  expect(stripe.intents.get(providerPaymentId)?.status, failure).toBe("requires_capture");
  expect(await paymentRow(beta, paymentId), failure).toEqual({ status: "authorized", booking_id: bookingId });
  expect(await queuedVoid(paymentId), failure).toBeUndefined();
  expect(await checkoutStatus(beta, checkoutId), failure).toBe("payment_pending");

  // The two staff-only events, and one neutral staff alert. The two events share the transaction's time, so their
  // order in the table is not read here (the unit test of the orchestrator shows the review's event written second).
  const events = await eventsOf(beta, bookingId);
  expect(events.map((event) => event.type).sort(), failure).toEqual(
    ["booking.create_order_started", RECONCILE_MANUAL_REVIEW_EVENT, "booking.supplier_timeout"].sort(),
  );
  const eventOf = (type: string) => events.find((event) => event.type === type);
  expect(eventOf("booking.supplier_timeout")?.data, failure).toEqual({
    checkoutId,
    reason: "SUPPLIER_ERROR",
    reconcileUntil: null,
  });
  expect(eventOf(RECONCILE_MANUAL_REVIEW_EVENT)?.data, failure).toEqual({
    reconcileOutcome: "manual_review",
    reason: "SUPPLIER_ERROR",
  });
  expect(
    events.every((event) => !event.visible_to_customer),
    failure,
  ).toBe(true);
  const notifications = await notificationsOf(beta, bookingId);
  expect(
    notifications.map((row) => [row.template_key, row.dedupe_key, row.recipient]),
    failure,
  ).toEqual([
    ["staff.manual_review", `staff.manual_review:${bookingId}:${NOT_SEARCHABLE_REVIEW}`, OPS_EMAIL],
  ]);
  const alert = JSON.stringify(notifications[0]?.payload);
  expect(alert, failure).toContain(JSON.stringify(notSearchableReason(booking.reference)).slice(1, -1));
  expect(alert, failure).not.toContain(STUB_SUPPLIER);
  expect(alert, failure).not.toContain(STUB_NAME);

  // The engine's one error line names the source, the failure and the error's name; nothing of the message.
  const records = api.sink.records().slice(logsBefore);
  expect(
    records.filter((line) => line["msg"] === CREATE_ORDER_UNKNOWN_EVENT),
    failure,
  ).toEqual([
    expect.objectContaining({
      source: STUB_SUPPLIER,
      failure,
      errorName: failure === "threw" ? "TypeError" : null,
    }),
  ]);
  const logged = api.sink.lines.slice(logsBefore).join("\n");
  expect(logged, failure).not.toContain(MARKER);
  expect(logged, failure).not.toContain(TEST_PAN);

  // The checkout stays locked: another key answers the same 504 (step 0), a change answers 409, no second order.
  const again = await complete(beta, checkoutId);
  expect(again.status, failure).toBe(504);
  expectResponseToMatch("completeCheckout", again);
  expect((again.body as ErrorBody).error, failure).toMatchObject({
    code: "SUPPLIER_TIMEOUT",
    details: { bookingId },
  });
  const changed = await request(api.server)
    .put(`/v1/checkouts/${checkoutId}/travelers`)
    .set(headers(beta))
    .send({ travelers: [buildTravelerInput()] });
  expect(changed.status, failure).toBe(409);
  expectResponseToMatch("setCheckoutTravelers", changed);
  expect((changed.body as ErrorBody).error, failure).toMatchObject({
    code: "CHECKOUT_BEING_COMPLETED",
    details: { bookingId },
  });
  expect(send, failure).toHaveBeenCalledOnce();
  expect(await bookingsOfCheckout(beta, checkoutId), failure).toEqual([bookingId]);
  expect(await storedTextOf(beta, bookingId), failure).not.toContain(MARKER);

  // The staff settle it with the console's close-review: not booked fails it, queues the void and the e-mail.
  const agent = await signedInAgent();
  const opened = await request(api.server).get(`/v1/console/bookings/${bookingId}`).set(agent);
  expect([opened.status, (opened.body as Partial<ErrorBody>).error?.code], failure).toEqual([200, undefined]);
  expect(opened.body, failure).toMatchObject({ consoleActions: { canCloseReview: true } });
  const closed = await request(api.server)
    .post(`/v1/console/bookings/${bookingId}/review-closure`)
    .set({ ...agent, "If-Match": String(opened.headers["etag"]), "Idempotency-Key": randomUUID() })
    .send({ outcome: "not_booked", note: "Checked with Velexis support: no order was created." });
  expect([closed.status, (closed.body as Partial<ErrorBody>).error?.code], failure).toEqual([200, undefined]);
  expectResponseToMatch("consoleCloseBookingReview", closed);
  expect(closed.body, failure).toMatchObject({ status: "failed", failure: { code: "SUPPLIER_TIMEOUT" } });
  expect(await bookingRow(beta, bookingId), failure).toMatchObject({
    status: "failed",
    reconcile_outcome: "not_found",
    failure_code: "SUPPLIER_TIMEOUT",
    checkout_id: null,
  });
  expect(await queuedVoid(paymentId), failure).toBeDefined();
  expect(
    (await notificationsOf(beta, bookingId)).map((row) => [row.template_key, row.dedupe_key]),
    failure,
  ).toEqual(expect.arrayContaining([["booking.not_confirmed", `booking.not_confirmed:${bookingId}`]]));
  // The e-mail's flights are read with the offer reader of the booking's own supplier (offersOfPricedOffer).
  const notConfirmed = (await notificationsOf(beta, bookingId)).find(
    (row) => row.template_key === "booking.not_confirmed",
  );
  expect(
    (notConfirmed?.payload as { booking?: { segments?: unknown } } | undefined)?.booking?.segments,
    failure,
  ).toEqual([
    expect.objectContaining({ origin: "MAD", destination: "ORY", carrierCode: "IB", flightNumber: "3436" }),
  ]);
  expect(send, failure).toHaveBeenCalledOnce();
}

describe("an unknown Create order of a source the reconciliation cannot search goes to the staff's review [OBE-218]", () => {
  it(
    "[OBE-218 AC1 AC3] reads a throw of the source's send after the hook as unknown: 504, pending in the review at once, settled by not_booked",
    async () => {
      await expectReviewAtOnce("threw");
    },
    JOURNEY_TIMEOUT_MS,
  );

  it(
    "[OBE-218 AC1 AC3] reads an answer outside the four outcomes as unknown: 504, pending in the review at once, settled by not_booked",
    async () => {
      await expectReviewAtOnce("outside_row");
    },
    JOURNEY_TIMEOUT_MS,
  );
});

// ---- Amadeus: as before ----------------------------------------------------------------------------------------------

describe("an Amadeus client error that is not an AppError answers as before [OBE-218]", () => {
  it(
    "[OBE-218 AC2] answers 500 INTERNAL_ERROR: the booking fails with that code and the authorisation is kept",
    async () => {
      const { checkoutId, paymentId, providerPaymentId } = await paidCheckout(alpha);
      const client = api.app.get(AmadeusClient, { strict: false });
      const createFlightOrders = vi
        .spyOn(client, "createFlightOrders")
        .mockRejectedValueOnce(new TypeError(`${MARKER} card ${TEST_PAN}`));
      stub.clearRequests();
      stripe.reset();
      const logsBefore = api.sink.lines.length;

      const res = await complete(alpha, checkoutId);

      expect(res.status).toBe(500);
      expectResponseToMatch("completeCheckout", res);
      expect((res.body as ErrorBody).error.code).toBe("INTERNAL_ERROR");
      expect(createFlightOrders).toHaveBeenCalledOnce();
      expect(stub.requests().filter((entry) => entry.operation === "createFlightOrders")).toEqual([]);
      // The booking failed and freed the checkout; its authorisation is kept (nothing voided), as before.
      const payment = await paymentRow(alpha, paymentId);
      expect(payment.status).toBe("authorized");
      const decided = await inTenant(alpha, (trx) =>
        trx
          .selectFrom("bookings")
          .select(["status", "failure_code", "reconcile_until", "reconcile_outcome"])
          .where("id", "=", String(payment.booking_id))
          .executeTakeFirstOrThrow(),
      );
      expect(decided).toEqual({
        status: "failed",
        failure_code: "INTERNAL_ERROR",
        reconcile_until: null,
        reconcile_outcome: null,
      });
      expect(stripePosts("/cancel")).toHaveLength(0);
      expect(stripe.intents.get(providerPaymentId)?.status).toBe("requires_capture");
      expect(await queuedVoid(paymentId)).toBeUndefined();
      const logged = api.sink.lines.slice(logsBefore).join("\n");
      expect(
        api.sink
          .records()
          .slice(logsBefore)
          .filter((line) => line["msg"] === CREATE_ORDER_UNKNOWN_EVENT),
      ).toEqual([]);
      expect(logged).not.toContain(MARKER);
      expect(logged).not.toContain(TEST_PAN);
    },
    JOURNEY_TIMEOUT_MS,
  );
});
