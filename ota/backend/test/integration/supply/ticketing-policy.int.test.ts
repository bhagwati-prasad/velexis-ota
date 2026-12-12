// OBE-144 (multi-supplier plan §4.9, its last bullet, plan key BM3-03; OADR-0019 open question 2, confirmed by the owner
// on 2026-12-09; OADR-0008 point 1 and its dated note of 2026-12-09): the OTA's ticketing policy applies by the ticketing
// capability "paid from a supplier balance", never by a supplier's name (src/supply/engine/ticketing-policy.ts). Against
// PostgreSQL 16, Redis 7, the Amadeus stub and the fake Stripe API, through the API in process (createTestApp).
//
// Two tenants on Velexis supply, each with a secret test key:
//   - beta on a Velexis source that the fake adapter serves (test/supply/fake-adapter.ts), the stub source, declared
//     paid from a supplier balance (FAKE_BALANCE_TICKETING), set up as unknown-outcome-review.int.test.ts sets it up:
//     its platform rows written as velexis_migrator before the first request (the supplier and its switch inline,
//     Velexis's account of it and beta's connection through X-075's builders, the lead's ruling S18), two spies on the
//     API's registry (`SupplyRegistry.adapter` answers the fake for its supplier, `SupplyRegistry.sources` adds the
//     fake's source as the supply source resolver reads it from those rows) and a mock of src/supply/readers that
//     answers the fake's readers for its supplier. For the three policies:
//       - `manual_review`: the search leaves the source out at the engine's pre-action point, with no search call, and
//         stores its `flight_search_sources` row `skipped` with the reason `ticketing_policy` (beta has no other source,
//         so the search answers as a search without one, `SUPPLIER_NOT_CONFIGURED`); a checkout of the source, paid
//         while beta was on `issue_after_payment`, is refused at completion with `422 UNPROCESSABLE` and
//         `details.reason` `offer_not_bookable`, in words that name no policy, before the claim and any supplier or
//         Stripe call: no booking, the checkout and the payment unchanged; the same checkout completes once beta is
//         back on `issue_after_payment`.
//       - `issue_at_booking`: the source is searched; the order is created without the issue flag
//         (`issue_requested` false), the payment is captured, and ticketing is requested after the capture.
//       - `issue_after_payment`: the same, as before.
//   - alpha on the Velexis Amadeus source (the Velexis test Amadeus account, on the stub), paid by the agency: on
//     `manual_review` its search calls Amadeus as before (its row `ok`). The Amadeus booking flows stay pinned by the
//     nine booking integration files, unchanged.
// Every answer matches the OTA document.
//
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it:
// this file's journeys and the copy of unknown-outcome-review's set-up of the stub source (test/helpers/ is not in
// OBE-144's Files).
// 2026-12-10: accepted with the owner's go for wave 84.
import { randomBytes, randomUUID } from "node:crypto";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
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
import { OFFER_NOT_BOOKABLE } from "../../../src/bookings/booking-orchestrator.service";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { TICKETING_POLICY_SKIP_REASON, type TicketingPolicy } from "../../../src/supply/engine";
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
import { FAKE_BALANCE_TICKETING, FakeAdapter, fakeOffer, type FakeCall } from "../../supply/fake-adapter";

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
/** One journey: a search, a priced offer, a paid checkout and its completions. */
const JOURNEY_TIMEOUT_MS = 60_000;

const FLIGHT_DATE = dateFromToday(60);
const LAST_TICKETING_DATE = dateFromToday(30);
const OPS_EMAIL = "ops@ticketing-policy.example";

/** The Velexis account's Stripe test keys of this run: Stripe's shapes, random, never a real key. */
const STRIPE_SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
const STRIPE_PUBLISHABLE_KEY = `pk_test_${randomBytes(20).toString("hex")}`;

/** The stub source: a fake adapter paid from a supplier balance, which the API's registry answers for its supplier. */
const stubSource = new FakeAdapter({ capabilities: { ticketing: FAKE_BALANCE_TICKETING } });
stubReaders.current = stubSource.readers;
/** The stub source's supplier: the fake adapter's, with an adapter in the tests only. */
const STUB_SUPPLIER = stubSource.supplier;
/** The stub source's display name in the platform rows. */
const STUB_NAME = "Stub Balance Air Supply";

/** Words a refusal at completion never says: the cause on the OTA's side (the block's step 1). */
const CAUSE_WORDS = /policy|manual|review|balance|wallet|supplier|stop|cap\b|limit/i;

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
    partner_id: "made-up-partner-144",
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
    await trx.updateTable("storefront_settings").set({ ops_alert_email: OPS_EMAIL }).execute();
  });
}

/** Sets the tenant's ticketing policy (`storefront_settings.ticketing_policy`), as the console's settings save it. */
async function setPolicy(tenant: Tenant, policy: TicketingPolicy): Promise<void> {
  await inTenant(tenant, (trx) =>
    trx.updateTable("storefront_settings").set({ ticketing_policy: policy }).execute(),
  );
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

/** The stub source's calls since `from` (its index in `calls`), by action. */
const callsSince = (from: number): FakeCall[] => stubSource.calls.slice(from);
const actionsSince = (from: number): string[] => callsSince(from).map((call) => call.action);

// ---- The journey ---------------------------------------------------------------------------------------------------

const idempotencyKey = (): string => randomUUID();
const headers = (tenant: Tenant): Record<string, string> => ({ "X-Api-Key": tenant.sk });

let searchCount = 0;

/** A flights.search of `tenant`, Madrid–Paris Orly, on a date of its own. */
async function search(tenant: Tenant) {
  searchCount += 1;
  return await request(api.server)
    .post("/v1/flight-searches")
    .set({ ...headers(tenant), "Idempotency-Key": idempotencyKey() })
    .send({
      mode: "simple",
      originLocationCode: "MAD",
      destinationLocationCode: "ORY",
      departureDate: dateFromToday(60 + searchCount),
      adults: 1,
    });
}

/** The `flight_search_sources` rows of the tenant's last search, with the search's status. */
async function lastSearchSources(tenant: Tenant) {
  return await inTenant(tenant, async (trx) => {
    const last = await trx
      .selectFrom("flight_searches")
      .select(["id", "status"])
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    const sources = await trx
      .selectFrom("flight_search_sources")
      .select(["supplier", "outcome", "skip_reason"])
      .where("search_id", "=", last.id)
      .orderBy("supplier")
      .execute();
    return { status: last.status, sources };
  });
}

/** A paid guest checkout of beta's stub source: search, price, checkout, traveller, contact, card payment confirmed. */
async function paidCheckout(): Promise<{
  readonly checkoutId: string;
  readonly paymentId: string;
  readonly providerPaymentId: string;
}> {
  stubSource.scriptSearch({ outcome: "ok", offers: [stubOffer(), stubOffer()] });
  const searched = await search(beta);
  expect([searched.status, (searched.body as Partial<ErrorBody>).error?.code]).toEqual([201, undefined]);
  const offer = await inTenant(beta, (trx) =>
    trx
      .selectFrom("flight_offers")
      .select("id")
      .where("search_id", "=", (searched.body as { id: string }).id)
      .orderBy("id")
      .executeTakeFirstOrThrow(),
  );
  const priced = await request(api.server)
    .post("/v1/priced-offers")
    .set({ ...headers(beta), "Idempotency-Key": idempotencyKey() })
    .send({ offerIds: [offer.id] });
  expect([priced.status, (priced.body as Partial<ErrorBody>).error?.code]).toEqual([201, undefined]);
  const created = await request(api.server)
    .post("/v1/checkouts")
    .set({ ...headers(beta), "Idempotency-Key": idempotencyKey() })
    .send({ pricedOfferId: (priced.body as { id: string }).id });
  expect(created.status).toBe(201);
  const checkoutId = (created.body as { id: string }).id;
  for (const [path, body] of [
    ["travelers", { travelers: [buildTravelerInput()] }],
    ["contacts", { contacts: [buildContactInput()] }],
  ] as const) {
    const res = await request(api.server)
      .put(`/v1/checkouts/${checkoutId}/${path}`)
      .set(headers(beta))
      .send(body);
    expect(res.status).toBe(200);
  }
  const paid = await request(api.server)
    .post(`/v1/checkouts/${checkoutId}/payments`)
    .set({ ...headers(beta), "Idempotency-Key": idempotencyKey() })
    .send({ method: "card", termsAccepted: true });
  expect(paid.status).toBe(201);
  const payment = paid.body as { id: string; amount: { amount: string }; providerPaymentId: string | null };
  const providerPaymentId = payment.providerPaymentId ?? "";
  stripe.update(providerPaymentId, buildStripeConfirmation(Math.round(Number(payment.amount.amount) * 100)));
  return { checkoutId, paymentId: payment.id, providerPaymentId };
}

const complete = (checkoutId: string, key: string = idempotencyKey()) =>
  request(api.server)
    .post(`/v1/checkouts/${checkoutId}/complete`)
    .set({ ...headers(beta), "Idempotency-Key": key })
    .send({});

// ---- Rows ----------------------------------------------------------------------------------------------------------

async function bookingRow(bookingId: string) {
  return await inTenant(beta, (trx) =>
    trx
      .selectFrom("bookings")
      .select(["status", "supplier", "issue_requested", "ticketing_status", "ticketing_next_attempt_at"])
      .where("id", "=", bookingId)
      .executeTakeFirstOrThrow(),
  );
}

async function bookingsOfCheckout(checkoutId: string): Promise<string[]> {
  const rows = await inTenant(beta, (trx) =>
    trx.selectFrom("bookings").select("id").where("checkout_id", "=", checkoutId).execute(),
  );
  return rows.map((row) => row.id);
}

async function paymentRow(paymentId: string) {
  return await inTenant(beta, (trx) =>
    trx
      .selectFrom("payments")
      .select(["status", "booking_id", "amount_captured"])
      .where("id", "=", paymentId)
      .executeTakeFirstOrThrow(),
  );
}

async function checkoutRow(checkoutId: string) {
  return await inTenant(beta, (trx) =>
    trx
      .selectFrom("checkouts")
      .select(["status", "priced_offer_id", "updated_at"])
      .where("id", "=", checkoutId)
      .executeTakeFirstOrThrow(),
  );
}

const stripePosts = (suffix: string) =>
  stripe.requests.filter((req) => req.method === "POST" && req.path.endsWith(suffix));

// ---- Set-up --------------------------------------------------------------------------------------------------------

beforeAll(async () => {
  preloadOpenApiDocument();
  // The response validators of these operations compile on their first check: here, with every status checked below.
  const checker = responseChecker("ota");
  for (const status of [201, 422]) {
    checker.check("completeCheckout", { status, body: {} });
  }
  for (const status of [201, 424]) {
    checker.check("createFlightSearch", { status, body: {} });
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
  await setPolicy(alpha, "issue_after_payment");
  await setPolicy(beta, "issue_after_payment");
}, 30_000);

// ---- manual_review -------------------------------------------------------------------------------------------------

describe("an OTA on manual_review and a source paid from a supplier balance [OBE-144]", () => {
  it(
    "leaves the source out of the search at pre-action: no search call, its row skipped with its own reason [OBE-144 AC1]",
    async () => {
      registerStubSource();
      await setPolicy(beta, "manual_review");
      const from = stubSource.calls.length;

      const res = await search(beta);

      // Beta's one source is left out, so the search answers as a search without a source.
      expect((res.body as Partial<ErrorBody>).error?.code).toBe("SUPPLIER_NOT_CONFIGURED");
      expectResponseToMatch("createFlightSearch", res);
      expect(actionsSince(from)).not.toContain("search.send");
      expect(await lastSearchSources(beta)).toEqual({
        status: "failed",
        sources: [{ supplier: STUB_SUPPLIER, outcome: "skipped", skip_reason: TICKETING_POLICY_SKIP_REASON }],
      });
      expect(TICKETING_POLICY_SKIP_REASON).toBe("ticketing_policy");
    },
    JOURNEY_TIMEOUT_MS,
  );

  it(
    "keeps a source paid by the agency (Amadeus) in the search: alpha's search calls it as before [OBE-144 AC3]",
    async () => {
      registerStubSource();
      await setPolicy(alpha, "manual_review");

      const res = await search(alpha);

      expect([res.status, (res.body as Partial<ErrorBody>).error?.code]).toEqual([201, undefined]);
      expectResponseToMatch("createFlightSearch", res);
      expect(await lastSearchSources(alpha)).toEqual({
        status: "completed",
        sources: [{ supplier: "amadeus", outcome: "ok", skip_reason: null }],
      });
    },
    JOURNEY_TIMEOUT_MS,
  );

  it(
    "refuses the checkout at completion before the claim and any supplier call: 422 UNPROCESSABLE, offer_not_bookable [OBE-144 AC1]",
    async () => {
      registerStubSource();
      // A checkout of the source, paid while beta was on issue_after_payment; then beta moves to manual_review.
      const { checkoutId, paymentId, providerPaymentId } = await paidCheckout();
      await setPolicy(beta, "manual_review");
      const checkoutBefore = await checkoutRow(checkoutId);
      const paymentBefore = await paymentRow(paymentId);
      stripe.reset();
      const from = stubSource.calls.length;
      const logsBefore = api.sink.lines.length;

      const res = await complete(checkoutId);

      expect(res.status).toBe(422);
      expectResponseToMatch("completeCheckout", res);
      const error = (res.body as ErrorBody).error;
      expect([error.code, error.details]).toEqual(["UNPROCESSABLE", { reason: OFFER_NOT_BOOKABLE }]);
      expect(OFFER_NOT_BOOKABLE).toBe("offer_not_bookable");
      // Neutral words: no policy, stop, cap or limit, and no supplier.
      expect(error.message).not.toMatch(CAUSE_WORDS);
      expect(JSON.stringify(res.body)).not.toContain(STUB_SUPPLIER);
      expect(JSON.stringify(res.body)).not.toContain(STUB_NAME);
      // Nothing claimed, nothing sent: no booking, no placement or order asked, no Stripe call; the checkout and the
      // payment as they were.
      expect(await bookingsOfCheckout(checkoutId)).toEqual([]);
      expect(callsSince(from)).toEqual([]);
      expect(stripe.requests).toEqual([]);
      expect(stripe.intents.get(providerPaymentId)?.status).toBe("requires_capture");
      expect(await checkoutRow(checkoutId)).toEqual(checkoutBefore);
      expect(await paymentRow(paymentId)).toEqual(paymentBefore);
      // One info line names the checkout, never the source.
      const lines = api.sink
        .records()
        .slice(logsBefore)
        .filter((line) => line["msg"] === "bookings.offer_not_bookable");
      expect(lines).toEqual([expect.objectContaining({ checkoutId })]);
      expect(JSON.stringify(lines)).not.toContain(STUB_SUPPLIER);

      // The checkout was left as it was: once beta is back on issue_after_payment it completes.
      await setPolicy(beta, "issue_after_payment");
      const again = await complete(checkoutId);
      expect([again.status, (again.body as Partial<ErrorBody>).error?.code]).toEqual([201, undefined]);
      expectResponseToMatch("completeCheckout", again);
    },
    JOURNEY_TIMEOUT_MS,
  );
});

// ---- issue_at_booking and issue_after_payment ----------------------------------------------------------------------

/**
 * A completion of the stub source under `policy`: searched, the order created without the issue flag, captured, and
 * ticketing requested once, after the capture.
 */
async function expectTicketingAfterCapture(
  policy: "issue_at_booking" | "issue_after_payment",
): Promise<void> {
  registerStubSource();
  await setPolicy(beta, policy);
  const searchFrom = stubSource.calls.length;
  const { checkoutId, paymentId, providerPaymentId } = await paidCheckout();
  // The source took part in the search: its policy offers it.
  expect(actionsSince(searchFrom).filter((action) => action === "search.send")).toHaveLength(1);
  stripe.reset();
  const capturesAtTicketing: number[] = [];
  const requestTicketing = stubSource.requestTicketing.request.bind(stubSource.requestTicketing);
  vi.spyOn(stubSource.requestTicketing, "request").mockImplementation((context, query) => {
    capturesAtTicketing.push(stripePosts("/capture").length);
    return requestTicketing(context, query);
  });
  const from = stubSource.calls.length;

  const res = await complete(checkoutId);

  expect([res.status, (res.body as Partial<ErrorBody>).error?.code], policy).toEqual([201, undefined]);
  expectResponseToMatch("completeCheckout", res);
  const bookingId = (res.body as { booking: { id: string } }).booking.id;
  // The order was created without the issue flag.
  const created = callsSince(from).filter((call) => call.action === "createOrder.create");
  expect(
    created.map((call) => (call.action === "createOrder.create" ? call.query.issue : undefined)),
    policy,
  ).toEqual([false]);
  // Captured, then ticketing requested once, after the capture.
  expect(stripePosts("/capture"), policy).toHaveLength(1);
  expect(stripe.intents.get(providerPaymentId)?.status, policy).toBe("succeeded");
  expect(capturesAtTicketing, policy).toEqual([1]);
  expect(
    actionsSince(from).filter((action) => action === "requestTicketing.request"),
    policy,
  ).toHaveLength(1);
  expect(await bookingRow(bookingId), policy).toEqual({
    status: "ticketed",
    supplier: STUB_SUPPLIER,
    issue_requested: false,
    ticketing_status: "issued",
    ticketing_next_attempt_at: null,
  });
  expect((await paymentRow(paymentId)).status, policy).toBe("captured");
}

describe("issue_at_booking and issue_after_payment for a source paid from a supplier balance [OBE-144]", () => {
  it(
    "runs issue_at_booking as issue_after_payment: the order without the issue flag, ticketing after the capture [OBE-144 AC2]",
    async () => {
      await expectTicketingAfterCapture("issue_at_booking");
    },
    JOURNEY_TIMEOUT_MS,
  );

  it(
    "runs issue_after_payment as before: the order without the issue flag, ticketing after the capture [OBE-144 AC2]",
    async () => {
      await expectTicketingAfterCapture("issue_after_payment");
    },
    JOURNEY_TIMEOUT_MS,
  );
});
