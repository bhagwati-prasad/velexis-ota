// The calls of the console's booking actions and of the customer's contact change through the ingestion engine
// (OBE-137, its steps 1 to 3 and 5; plan key E3-14) against PostgreSQL 16, Redis 7 and the Amadeus stub only, in the
// worker's module graph (`WorkerModule`, as request-ticketing.int.test.ts): the engine that `SupplyEngineWorkerModule`
// builds on the worker's Amadeus client reaches a booking's order through the Amadeus adapter, by the row's supplier.
//   - Update order, the customer's kind (`contacts_and_requests`): the Flight Order Management PATCH of before the
//     engine (`{type, id, flightOffers, contacts, remarks}`, in that order) with the call's ids and the booking's order
//     office, the stub's order changed, `applied` with the redacted order and its `supplier_requests` row.
//   - Update order, the console's kind (`elements`): the elements as given in the PATCH, and in the call log the copy as
//     Velexis keeps an order (a passport number cut to its last 4).
//   - Update order's failures: the stub's `version-conflict` answers `version_conflict`, a server error `unknown`, an
//     order gone `refused`, each with the client's error and no call record.
//   - Read order with `verbatim`: the stub's answer as it came (console scope only) and the call's facts as
//     console.bookings.retrieve answers them, next to the neutral order.
//   - Request ticketing with the staff's forms of payment: the Flight Order Issue carries them instead of the default,
//     and the stub's order then holds them.
//   - A row of a supplier without an adapter is refused before any call.
// The console's operations themselves stay pinned by test/integration/console/bookings-actions.int.test.ts and
// issue-cancel.int.test.ts, the customer's by test/integration/bookings/update.int.test.ts, unchanged.
//
// The platform rows (the tenant and its connection, the OTA's own credentials on the stub) are written in one setup
// function, `seedPlatformRows`, with `setAmadeusConnection` of test/helpers, which writes through X-075's builders
// (test/builders/platform-rows.ts; the lead's ruling S18). Proposed (lead), made after the owner's go for wave 83 and
// named in the wave's report, where the owner may change it: this file's name, its module graph and its cases.
// 2026-12-10: accepted with the owner's go for wave 84.
import { randomBytes } from "node:crypto";
import { Module, type INestApplicationContext } from "@nestjs/common";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
} from "@velexis/db";
import { createTestDatabase, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { newId } from "../../../src/common/ids";
import { loadWorkerConfig } from "../../../src/config";
import { jobTenant } from "../../../src/jobs/fan-out";
import { AmadeusClient } from "../../../src/supply/adapters/amadeus/amadeus.client";
import { SupplyEngine, UnknownSourceError } from "../../../src/supply/engine";
import type {
  CreateOrderCallResult,
  ReadOrderCallResult,
  RequestTicketingCallResult,
  RequestTicketingQuery,
  UpdateOrderCallResult,
  UpdateOrderQuery,
} from "../../../src/supply/interface";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext } from "../../../src/tenancy/tenant-context";
import { createWorkerApp, createWorkerLogger, WorkerModule } from "../../../src/worker.module";
import { buildOrderContact, buildOrderTraveler, pricedFlightOffer } from "../../builders/bookings";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { journeyAmadeusLimitsModule } from "../../helpers/amadeus-limits";
import { testKeyProvider, testWorkerVariables } from "../../helpers/api-env";
import { MemorySink } from "../../helpers/log-sink";
import { useNextApplicationLoggerOutsideRequests } from "../../helpers/nest-pino";

type JsonObject = Record<string, unknown>;

const SETUP_TIMEOUT_MS = 30_000;
const quietPoolLogger = { error: (): void => undefined };
/** The tenant schema of the test database's template (@velexis/testing), whose key is `alpha`. */
const SCHEMA = "tenant_alpha";
/** A traveller's passport number, made up here: the call log keeps its last 4 only. */
const PASSPORT = `P${randomBytes(5).toString("hex").toUpperCase()}`;

let db: TestDatabase;
let redis: TestRedis;
let stub: AmadeusStub;
let app: INestApplicationContext;
let migratorPool: ReturnType<typeof createPool>;
let migrator: Kysely<PlatformDatabase>;
let otaPool: ReturnType<typeof createPool>;
let tenantDb: TenantDb;
let tenant: { id: string; office: string };

/**
 * The platform rows of the file, in one place (ruling S18): the tenant `alpha` and its Amadeus connection of `test`, on
 * the OTA's own credentials at the stub (test/helpers/amadeus-connection.ts), written as the platform writes them.
 */
async function seedPlatformRows(credentials: { clientId: string; clientSecret: string }): Promise<void> {
  const id = newId("ten");
  const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  await migrator
    .insertInto("platform.tenants")
    .values({ id, key: "alpha", name: "Alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  await setAmadeusConnection(
    { migrator, publisher: redis.client, keys: await testKeyProvider() },
    { tenantId: id, source: "tenant", officeIds: [office], own: { baseUrl: stub.url, ...credentials } },
  );
  tenant = { id, office };
}

/** Runs `call` in a job context of the tenant, as a worker job does. */
async function asTenant<T>(call: (requestId: string) => Promise<T>): Promise<T> {
  const row = await app.get(PlatformCache, { strict: false }).tenantById(tenant.id);
  if (row === null) {
    throw new Error("the tenant is not readable");
  }
  const requestId = `console-actions-${randomBytes(4).toString("hex")}`;
  return await app
    .get(TenantContext, { strict: false })
    .run(jobTenant(row, { id: requestId, name: "test" }), () => call(requestId));
}

/** The call context of the booking `bookingId`, for `operation`, by a staff member. */
const callContext = (requestId: string, bookingId: string, operation: string) => ({
  tenantId: tenant.id,
  environment: "test" as const,
  operation,
  requestId,
  bookingId,
  signal: new AbortController().signal,
});

const engine = (): SupplyEngine => app.get(SupplyEngine, { strict: false });

/** A confirmed Amadeus booking in tenant_alpha (the call log's rows name it); answers its id and reference. */
async function booking(): Promise<{ readonly id: string; readonly reference: string }> {
  const id = newId("bkg");
  const reference = newBookingReference();
  const departure = new Date(Date.now() + 30 * 24 * 60 * 60_000);
  await tenantTx(tenantDb, SCHEMA, (trx) =>
    trx
      .insertInto("bookings")
      .values({
        id,
        environment: "test",
        reference,
        status: "confirmed",
        ticketing_status: "pending",
        supplier: "amadeus",
        first_departure_at: departure,
        last_arrival_at: new Date(departure.getTime() + 3 * 60 * 60_000),
        currency: "EUR",
        net_amount: "400.00",
        total_amount: "440.00",
        contact_email: "traveller@example.com",
        lead_last_name: "SAMPLE",
        customer_id: null,
        create_order_started_at: new Date(Date.now() - 60_000),
      })
      .execute(),
  );
  return { id, reference };
}

/** An order of the stub's priced offer 2 for one traveller, created through the worker's engine. */
async function createdOrder(bookingId: string, reference: string): Promise<string> {
  const offer = pricedFlightOffer();
  const answer: CreateOrderCallResult = await asTenant((requestId) =>
    engine().createOrder(
      callContext(requestId, bookingId, "checkout.complete"),
      { supplier: "amadeus" },
      {
        offers: [{ supplierOfferRef: String(offer["id"]), payload: offer }],
        travelers: [buildOrderTraveler({ travelerId: "1" })],
        contacts: [buildOrderContact()],
        remarks: [],
        reference,
        queue: null,
        queuingOfficeId: tenant.office,
        ownerOfficeId: tenant.office,
        issue: false,
      },
    ),
  );
  if (answer.outcome !== "created") {
    throw new Error(`the stub did not create the order: ${answer.outcome}`);
  }
  return answer.order.supplierOrderRef;
}

/** The query of an update of `orderId` by `change`, with the booking's offices and no stored snapshot. */
const updateQuery = (
  orderId: string,
  reference: string,
  change: UpdateOrderQuery["change"],
): UpdateOrderQuery => ({
  supplierOrderRef: orderId,
  ownerOfficeId: tenant.office,
  queuingOfficeId: tenant.office,
  reference,
  snapshot: { flightOffers: [{ id: "2" }] },
  segmentOfferRefs: ["2"],
  change,
});

/** Update order through the worker's engine, for the row's `supplier`. */
async function updateOrder(
  bookingId: string,
  query: UpdateOrderQuery,
  operation: string,
  supplier = "amadeus",
): Promise<UpdateOrderCallResult> {
  return await asTenant((requestId) =>
    engine().updateOrder(callContext(requestId, bookingId, operation), { supplier }, query),
  );
}

/** The `supplier_requests` row `id` of tenant_alpha. */
async function supplierRequest(id: string) {
  return await tenantTx(tenantDb, SCHEMA, (trx) =>
    trx
      .selectFrom("supplier_requests")
      .select(["booking_id", "operation", "amadeus_operation_id", "request_body", "http_status"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );
}

/** The operations the stub answered since the last clear, the token requests left out. */
const operations = (): unknown[] =>
  stub
    .requests()
    .map((entry) => entry.operation)
    .filter((operation) => operation !== "oauth2Token");

beforeAll(async () => {
  [db, redis] = await Promise.all([createTestDatabase(), useRedis()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: quietPoolLogger,
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-app",
    logger: quietPoolLogger,
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  const credentials = {
    clientId: `ota-own-${randomBytes(4).toString("hex")}`,
    clientSecret: randomBytes(24).toString("base64url"),
  };
  stub = await startAmadeusStub({ credentials });
  await seedPlatformRows(credentials);

  const config = loadWorkerConfig({
    ...testWorkerVariables(),
    APP_ENV: "test",
    DATABASE_URL: db.urlFor("ota"),
    DATABASE_PROVISIONER_URL: db.urlFor("provisioner"),
    REDIS_URL: redis.url,
  });
  @Module({
    imports: [
      // The file's calls, one after the other, would empty the default tenant bucket (test/helpers).
      journeyAmadeusLimitsModule(),
      WorkerModule.forRoot(config, { logger: createWorkerLogger(config, new MemorySink()) }),
    ],
  })
  class WorkerRootModule {}
  useNextApplicationLoggerOutsideRequests();
  app = await createWorkerApp(WorkerRootModule);
  await app.init();
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await app?.close();
  await stub?.stop();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(() => {
  stub.setDefaultScenario("success");
  stub.clearRequests();
  vi.restoreAllMocks();
});

describe("Update order through the worker's engine, on the Amadeus stub [OBE-137]", () => {
  it("sends the customer's change as the PATCH of before the engine and answers applied with the changed order and its call log row", async () => {
    const { id: bookingId, reference } = await booking();
    const orderId = await createdOrder(bookingId, reference);
    const sent = vi.spyOn(app.get(AmadeusClient, { strict: false }), "patchFlightOrder");
    stub.clearRequests();

    const answer = await updateOrder(
      bookingId,
      updateQuery(orderId, reference, {
        kind: "contacts_and_requests",
        contacts: [{ emailAddress: "changed@example.com" }],
        specialRequests: { stored: {}, added: [{ text: "Window seat, please.", travelerIds: [] }] },
      } as unknown as UpdateOrderQuery["change"]),
      "bookings.update",
    );

    expect(answer.outcome).toBe("applied");
    if (answer.outcome !== "applied") {
      return;
    }
    expect(operations()).toEqual(["patchFlightOrder"]);
    expect(sent).toHaveBeenCalledOnce();
    const [context, input, ...rest] = sent.mock.calls[0] ?? [];
    expect(context).toMatchObject({
      tenantId: tenant.id,
      operation: "bookings.update",
      bookingId,
      orderOffice: tenant.office,
    });
    expect(context).not.toHaveProperty("signal");
    // The customer's update stores the request through the client's own redaction, as before: no copy of its own.
    expect(rest).toEqual([]);
    const data = (input as { body: { data: JsonObject } }).body.data;
    expect(Object.keys(data)).toEqual(["type", "id", "flightOffers", "contacts", "remarks"]);
    expect(data).toMatchObject({
      type: "flight-order",
      id: orderId,
      flightOffers: [{ type: "flight-offer", id: "2" }],
      contacts: [expect.objectContaining({ emailAddress: "changed@example.com" })],
      // The special request added, and the Velexis remark the order holds from then on.
      remarks: {
        general: expect.arrayContaining([expect.objectContaining({ text: "Window seat, please." })]),
      },
    });
    expect(JSON.stringify(answer.order.snapshot)).toContain("changed@example.com");
    const supplierRequestId = answer.call.supplierRequestId;
    expect(await supplierRequest(supplierRequestId ?? "")).toMatchObject({
      booking_id: bookingId,
      operation: "bookings.update",
      amadeus_operation_id: "patchFlightOrder",
      http_status: 200,
    });
  });

  it("sends the console's elements as given, and logs the copy as Velexis keeps an order", async () => {
    const { id: bookingId, reference } = await booking();
    const orderId = await createdOrder(bookingId, reference);
    const sent = vi.spyOn(app.get(AmadeusClient, { strict: false }), "patchFlightOrder");
    const identifications = [{ identificationType: "PASSPORT", number: PASSPORT, travelerIds: ["1"] }];

    const answer = await updateOrder(
      bookingId,
      updateQuery(orderId, reference, {
        kind: "elements",
        elements: {
          contacts: [{ emailAddress: "staff-changed@example.com" }],
          formOfIdentifications: identifications,
        },
      } as unknown as UpdateOrderQuery["change"]),
      "console.bookings.patch",
    );

    expect(answer.outcome).toBe("applied");
    if (answer.outcome !== "applied") {
      return;
    }
    const [, input, options] = sent.mock.calls[0] ?? [];
    expect((input as { body: { data: JsonObject } }).body.data).toEqual({
      type: "flight-order",
      id: orderId,
      flightOffers: [{ type: "flight-offer", id: "2" }],
      contacts: [{ emailAddress: "staff-changed@example.com" }],
      formOfIdentifications: identifications,
    });
    expect(JSON.stringify(options)).not.toContain(PASSPORT);
    const row = await supplierRequest(answer.call.supplierRequestId ?? "");
    expect(row).toMatchObject({
      operation: "console.bookings.patch",
      amadeus_operation_id: "patchFlightOrder",
    });
    expect(JSON.stringify(row.request_body)).not.toContain(PASSPORT);
    expect(JSON.stringify(row.request_body)).toContain(PASSPORT.slice(-4));
  });

  it("answers version_conflict, unknown and refused with the client's error and no call record", async () => {
    const { id: bookingId, reference } = await booking();
    const orderId = await createdOrder(bookingId, reference);
    const change = {
      kind: "contacts_and_requests",
      contacts: [{ emailAddress: "again@example.com" }],
    } as unknown as UpdateOrderQuery["change"];

    stub.setDefaultScenario("version-conflict");
    const conflict = await updateOrder(bookingId, updateQuery(orderId, reference, change), "bookings.update");
    stub.setDefaultScenario("server-error");
    const failed = await updateOrder(bookingId, updateQuery(orderId, reference, change), "bookings.update");
    stub.setDefaultScenario("success");
    const gone = await updateOrder(
      bookingId,
      updateQuery("eJzNoSuchOrder", reference, change),
      "bookings.update",
    );

    expect(conflict).toMatchObject({
      outcome: "version_conflict",
      error: { code: "VERSION_CONFLICT" },
      call: null,
    });
    expect(failed).toMatchObject({ outcome: "unknown", call: null });
    expect(gone).toMatchObject({ outcome: "refused", call: null });
  });

  it("refuses a row of a supplier without an adapter before any call", async () => {
    const { id: bookingId, reference } = await booking();
    stub.clearRequests();

    await expect(
      updateOrder(
        bookingId,
        updateQuery("eJzAnyOrder", reference, {
          kind: "elements",
          elements: {},
        } as UpdateOrderQuery["change"]),
        "console.bookings.patch",
        "no-such-supplier",
      ),
    ).rejects.toBeInstanceOf(UnknownSourceError);
    expect(operations()).toEqual([]);
  });
});

describe("the console's Read order and Request ticketing through the worker's engine [OBE-137]", () => {
  it("answers a verbatim read with the stub's answer as it came and the call's facts, next to the redacted order", async () => {
    const { id: bookingId, reference } = await booking();
    const orderId = await createdOrder(bookingId, reference);
    // A change the read then answers, as the stub holds the order now.
    await updateOrder(
      bookingId,
      updateQuery(orderId, reference, {
        kind: "elements",
        elements: { contacts: [{ emailAddress: "reader@example.com" }] },
      } as unknown as UpdateOrderQuery["change"]),
      "console.bookings.patch",
    );

    const answer: ReadOrderCallResult = await asTenant((requestId) =>
      engine().readOrder(
        callContext(requestId, bookingId, "console.bookings.retrieve"),
        { supplier: "amadeus" },
        {
          supplierOrderRef: orderId,
          ownerOfficeId: tenant.office,
          queuingOfficeId: tenant.office,
          include: ["bags"],
          fareRules: [],
          verbatim: true,
        },
      ),
    );

    expect(answer.outcome).toBe("order");
    if (answer.outcome !== "order") {
      return;
    }
    const body = answer.verbatim?.body as { data: JsonObject } | undefined;
    expect(body?.data["id"]).toBe(orderId);
    expect(JSON.stringify(body)).toContain("reader@example.com");
    expect(answer.verbatim?.call).toMatchObject({
      officeId: tenant.office,
      httpStatus: 200,
      api: "FlightOrderManagement",
      operationId: "getFlightOrder",
      method: "GET",
      path: `/v1/booking/flight-orders/${encodeURIComponent(orderId)}?include=bags`,
    });
    expect(answer.order.supplierOrderRef).toBe(orderId);
    expect(answer.call.supplierRequestId).toEqual(expect.any(String));
  });

  it("issues with the staff's forms of payment instead of the default, which the stub's order then holds", async () => {
    const { id: bookingId, reference } = await booking();
    const orderId = await createdOrder(bookingId, reference);
    const sent = vi.spyOn(app.get(AmadeusClient, { strict: false }), "issueFlightOrder");
    const formsOfPayment = [{ other: { method: "CASH", flightOfferIds: ["2"] } }];

    const answer: RequestTicketingCallResult = await asTenant((requestId) =>
      engine().requestTicketing(
        callContext(requestId, bookingId, "console.bookings.issue"),
        { supplier: "amadeus" },
        {
          supplierOrderRef: orderId,
          supplierOfferRefs: ["2"],
          ownerOfficeId: tenant.office,
          queuingOfficeId: tenant.office,
          formsOfPayment,
        } satisfies RequestTicketingQuery,
      ),
    );

    expect(answer.outcome).toBe("issued");
    if (answer.outcome !== "issued") {
      return;
    }
    const [, input] = sent.mock.calls[0] ?? [];
    expect(JSON.stringify(input)).toBe(
      JSON.stringify({ flightOrderId: orderId, body: { data: { formOfPayments: formsOfPayment } } }),
    );
    expect(answer.order.tickets).toEqual([
      expect.objectContaining({ documentType: "ETICKET", documentStatus: "ISSUED", travelerId: "1" }),
    ]);
    expect(JSON.stringify(answer.order.formsOfPayment)).toContain("CASH");
  });
});
