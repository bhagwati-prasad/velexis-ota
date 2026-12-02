// support-own-source-404 (OBE-197 AC2, its step 6; plan §4.13 and A7: the reconciliation role sees Velexis-supplied
// bookings only, never a booking on an OTA's own supplier account), through the API's whole pipeline against
// PostgreSQL 16, Redis 7 and the Amadeus stub:
//   - OTA beta has its own active Amadeus connection on the stub (X-055's setAmadeusConnection, source `tenant`), and a
//     booking ordered from that own source (its supply id), with a supplier order, a call log row and a stored queue
//     snapshot of its own office;
//   - with a support token redeemed for that booking, each of the four support reads answers `404 NOT_FOUND`, as for
//     an unknown booking, and the supplier stub receives no call; no read writes a staff_actions row;
//   - a booking whose supply id is missing answers the same, and so does an unknown booking of the OTA.
// Platform rows go through X-075's builders (the lead's ruling S18); the tenant itself is inserted inline.
import { randomBytes, randomUUID } from "node:crypto";
import { generateToken, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
  type TenantSchema,
} from "@velexis/db";
import {
  createTestDatabase,
  expectResponseToMatch,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import type { OtaOperationId } from "@velexis/api-types/operations";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { newId } from "../../../src/common/ids";
import { redisKeys } from "../../../src/common/redis/redis.keys";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

const SCHEMA = "tenant_beta" as TenantSchema;

let db: TestDatabase;
let redis: TestRedis;
let stub: AmadeusStub;
let api: TestApp;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;

let tenantId = "";
let office = "";
let ownSupplyId = "";

let ipCounter = 0;
const supportHeaders = (token?: string): Record<string, string> => {
  ipCounter += 1;
  return {
    "X-Api-Key": testApiCredentials().supportKey,
    "X-Velexis-End-User-IP": `198.51.100.${ipCounter % 250}`,
    "X-Velexis-End-User-Agent": "Mozilla/5.0 (platform admin, support own-source test)",
    "X-Velexis-Environment": "test",
    ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
  };
};

const base = (bookingId: string): string => `/internal/support/v1/tenants/${tenantId}/bookings/${bookingId}`;

/** The four reads of a booking: operation id and path. */
const reads = (bookingId: string): (readonly [OtaOperationId, string])[] => [
  ["getSupportBooking", base(bookingId)],
  ["readSupportSupplierOrder", `${base(bookingId)}/supplier-order`],
  ["listSupportSupplierRequests", `${base(bookingId)}/supplier-requests`],
  ["listSupportQueueSnapshots", `${base(bookingId)}/queue-snapshots`],
];

/** A handoff for `bookingId`, as the platform writes it; resolves to the handoff token and its account. */
async function storeHandoff(
  bookingId: string,
): Promise<{ readonly handoff: string; readonly accountId: string }> {
  const { token, hash } = generateToken("sho", 32);
  const accountId = newId("acc");
  const key = redisKeys.supportHandoff(hash);
  await redis.client.set(
    key.key,
    JSON.stringify({
      v: 1,
      tenantId,
      environment: "test",
      bookingId,
      accountId,
      reason: `Supplier asks about order ${randomBytes(3).toString("hex")}`,
      requestId: `req_${randomUUID()}`,
      issuedAt: new Date().toISOString(),
    }),
    "EX",
    key.ttlSeconds,
    "NX",
  );
  return { handoff: token, accountId };
}

/** A support token for `bookingId`: the redeem of OBE-196 checks the booking, not its source. */
async function openSupportToken(
  bookingId: string,
): Promise<{ readonly token: string; readonly accountId: string }> {
  const { handoff, accountId } = await storeHandoff(bookingId);
  const res = await request(api.server)
    .post(`${base(bookingId)}/sessions`)
    .set(supportHeaders())
    .send({ handoffToken: handoff });
  expect(res.status).toBe(200);
  return { token: String(res.body.token), accountId };
}

/** A booking of beta with a supplier order on the stub, ordered from `supplyId`, and its call log and queue rows. */
async function insertBooking(supplyId: string | null): Promise<string> {
  const id = newId("bkg");
  const departure = new Date(Date.now() + 30 * 86_400_000);
  const orderId = `eJzT${randomBytes(8).toString("hex")}`;
  await tenantTx(tenantDb, SCHEMA, async (trx) => {
    await trx
      .insertInto("bookings")
      .values({
        id,
        environment: "test",
        reference: newBookingReference(),
        status: "confirmed",
        ticketing_status: "pending",
        trip_type: "one_way",
        origin_iata: "MAD",
        destination_iata: "ORY",
        first_departure_at: departure,
        last_arrival_at: new Date(departure.getTime() + 2 * 3_600_000),
        travelers_count: 1,
        currency: "EUR",
        net_amount: "98.47",
        total_amount: "110.47",
        contact_email: "anna.berg@example.com",
        lead_last_name: "BERG",
        supplier: "amadeus",
        supply_id: supplyId,
        supplier_order_ref: orderId,
        amadeus_order_id: orderId,
        owner_office_id: office,
        queuing_office_id: office,
      })
      .execute();
    await trx
      .insertInto("supplier_requests")
      .values({
        id: newId("sreq"),
        environment: "test",
        operation: "bookings.sync",
        amadeus_api: "FlightOrderManagement",
        amadeus_operation_id: "getFlightOrder",
        http_method: "GET",
        path: `/v1/booking/flight-orders/${orderId}`,
        office_id: office,
        http_status: 200,
        outcome: "success",
        booking_id: id,
      })
      .execute();
  });
  return id;
}

function staffRows(accountId: string) {
  return tenantTx(tenantDb, SCHEMA, (trx) =>
    trx.selectFrom("staff_actions").selectAll().where("actor_id", "=", accountId).execute(),
  );
}

beforeAll(async () => {
  preloadOpenApiDocument();
  [db, redis] = await Promise.all([createTestDatabase(), useRedis()]);
  keys = await testKeyProvider();
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-reader",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  const credentials = {
    clientId: `own-${randomBytes(4).toString("hex")}`,
    clientSecret: randomBytes(24).toString("base64url"),
  };
  stub = await startAmadeusStub({ credentials });

  // OTA beta on its own Amadeus credentials (the stub's, as its own) with its own office (X-055).
  tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({
      id: tenantId,
      key: "beta",
      name: "beta Travel",
      status: "active",
      plan_code: "early_access",
      time_zone: "Europe/Madrid",
      storefront_environment: "test",
    })
    .execute();
  office = `BCN1A${randomBytes(2).toString("hex").toUpperCase()}`;
  const connectionId = await setAmadeusConnection(
    { migrator, publisher: redis.client, keys },
    { tenantId, source: "tenant", officeIds: [office], own: { baseUrl: stub.url, ...credentials } },
  );
  const own = await migrator
    .selectFrom("platform.supplier_connections as c")
    .innerJoin("platform.supply_source_ids as i", "i.supply_source_id", "c.supply_source_id")
    .select("i.supply_id")
    .where("c.id", "=", connectionId)
    .where(sql<boolean>`i.retired_at IS NULL`)
    .executeTakeFirstOrThrow();
  ownSupplyId = own.supply_id;

  api = await createTestApp({ database: db, redis });
  await tenantTx(tenantDb, SCHEMA, (trx) =>
    trx
      .insertInto("queue_snapshots")
      .values({
        id: newId("qsn"),
        environment: "test",
        office_id: office,
        queue_id: 50,
        category: 0,
        max_requested: null,
        item_count: 0,
        response: JSON.stringify({ data: [] }),
        fetched_by_staff_id: null,
        supplier_request_id: null,
        fetched_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute(),
  );
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await stub?.stop();
  await redis?.close();
  await migratorPool?.end();
  await otaPool?.end();
  await db?.drop();
});

describe("support-own-source-404", () => {
  it("[OBE-197 AC2] answers 404 on all four reads for a booking on the OTA's own source, and the supplier stub receives no call", async () => {
    const bookingId = await insertBooking(ownSupplyId);
    const { token, accountId } = await openSupportToken(bookingId);
    stub.clearRequests();

    const errors: unknown[] = [];
    for (const [operationId, path] of reads(bookingId)) {
      const res = await request(api.server).get(path).set(supportHeaders(token));
      expect([operationId, res.status, res.body?.error?.code]).toEqual([operationId, 404, "NOT_FOUND"]);
      expectResponseToMatch(operationId, res);
      errors.push({ code: res.body?.error?.code, message: res.body?.error?.message });
    }

    expect(stub.requests()).toEqual([]);
    // Only the redeem's row: a refused read writes none.
    expect((await staffRows(accountId)).map((row) => row.action)).toEqual(["support.handoff_redeemed"]);
    // The answer of an unknown booking: an unknown booking gets no token (the redeem answers it 404 NOT_FOUND), and
    // the own source's 404 is that same answer, code and message.
    const unknownBooking = newId("bkg");
    const { handoff } = await storeHandoff(unknownBooking);
    const unknown = await request(api.server)
      .post(`${base(unknownBooking)}/sessions`)
      .set(supportHeaders())
      .send({ handoffToken: handoff });
    expect(unknown.status).toBe(404);
    const unknownError = { code: unknown.body?.error?.code, message: unknown.body?.error?.message };
    expect(errors).toEqual(Array.from({ length: 4 }, () => unknownError));
    // A token of this booking is refused on another booking before any booking is read.
    const other = await request(api.server)
      .get(base(newId("bkg")))
      .set(supportHeaders(token));
    expect([other.status, other.body?.error?.code]).toEqual([401, "UNAUTHENTICATED"]);
  });

  it("[OBE-197 AC2] answers the same 404 for a booking whose supply id is missing, with no supplier call", async () => {
    const bookingId = await insertBooking(null);
    const { token } = await openSupportToken(bookingId);
    stub.clearRequests();

    for (const [operationId, path] of reads(bookingId)) {
      const res = await request(api.server).get(path).set(supportHeaders(token));
      expect([operationId, res.status, res.body?.error?.code]).toEqual([operationId, 404, "NOT_FOUND"]);
    }
    expect(stub.requests()).toEqual([]);
  });
});
