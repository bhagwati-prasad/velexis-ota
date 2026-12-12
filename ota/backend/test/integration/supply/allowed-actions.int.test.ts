// The allowed actions and the ticketing sentence of a booking of the fake source in each state (OBE-156; multi-supplier
// plan §4.2, §4.10 and §4.12, plan key OS-11) against PostgreSQL 16 and Redis 7, in the API's module graph on a clone
// of the @velexis/testing template (`tenant_alpha` provisioned):
//   - bookings.get (CustomerBookingsService, with the booking access of a guest token) of a pending, confirmed,
//     ticketed, failed and cancelled booking: `pending` only for the pending one, the state for the failed and the
//     cancelled ones; the sentence of each ticketing state, a `failed` ticketing never "E-tickets are being issued";
//   - the capabilities of the booking's source, read by its supplier: a source without a declaration cannot be
//     refreshed (`not_supported`), a source that sells no extras after booking refuses them with a reason that is not
//     `pending`; the fake's full declaration allows what an Amadeus booking allows;
//   - from a ticketing request's write-ahead until its final status nobody cancels (canCancel `pending`; the quote
//     and bookings.cancel refuse by the same rule, bookings.cancel before the order is read again), and the final
//     status ends it;
//   - console.bookings.get (ConsoleBookingsService, as a signed-in owner) answers `not_supported` for a missing
//     capability, and for a booking of a source Velexis supplies never `no_amadeus_order`.
// The fake source is test/supply/fake-adapter.ts. The platform's registry knows the suppliers `amadeus` and `pkfare`
// only, so a spy on `SupplyRegistry.adapter` answers the fake for its suppliers here (as open-cases.int.test.ts does),
// and the readers' module answers the fake's snapshot reader for its supplier (as customer-leak-walk.int.test.ts does).
// No platform row is written: whether a supply id is Velexis's is told by OBE-148's helper over two spied registry
// reads of `PlatformCache` (the id's source, then the source), which answer a Velexis source for this file's id only.
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it:
// this file's name, its cases and the spies.
// 2026-12-10: accepted with the owner's go for wave 84.
import { randomBytes } from "node:crypto";
import { createPool, createTenantDb, sql, tenantTx, type TenantDb, type TenantSchema } from "@velexis/db";
import {
  createTestDatabase,
  TEST_DATABASE_DROP_BUDGET_MS,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { CancellationService } from "../../../src/bookings/cancellation.service";
import { CustomerBookingsService } from "../../../src/bookings/customer-bookings.service";
import { SupplierOrdersRepository } from "../../../src/bookings/supplier-orders.repository";
import { BookingAccessContext } from "../../../src/common/auth/booking-access.guard";
import { StaffContext, type StaffPrincipal } from "../../../src/common/auth/staff.guard";
import { newId } from "../../../src/common/ids";
import { ConsoleBookingsService } from "../../../src/console/console-bookings.service";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import type { SupplierReaders } from "../../../src/supply/interface";
import type * as ReadersModule from "../../../src/supply/readers";
import { SupplyRegistry } from "../../../src/supply/registry/supply-registry";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { TenantContext, type RequestTenant } from "../../../src/tenancy/tenant-context";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { FAKE_SUPPLIER, FakeAdapter } from "../../supply/fake-adapter";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** The fake's readers, which the mock of the readers' module answers for its supplier (see the file header). */
const fakeReaders = vi.hoisted(() => ({ current: [] as SupplierReaders[] }));

vi.mock("../../../src/supply/readers", async (importOriginal) => {
  const original = await importOriginal<typeof ReadersModule>();
  return {
    ...original,
    orderSnapshotReaderOf: (supplier: string) =>
      fakeReaders.current.find((readers) => readers.supplier === supplier)?.order ??
      original.orderSnapshotReaderOf(supplier),
  };
});

const SCHEMA = "tenant_alpha" as TenantSchema;
const DAY_MS = 24 * 60 * 60_000;
/** The fake with its full declaration: every capability, as an Amadeus booking has its own. */
const FULL = new FakeAdapter();
/** The fake that sells no extras after booking. */
const NO_EXTRAS = new FakeAdapter({
  supplier: "fake_no_extras",
  capabilities: { extras: { bags: true, seats: true, afterBooking: false } },
});
/** A supplier the registry has no adapter for: no declaration. */
const UNDECLARED = "fake_undeclared";
fakeReaders.current = [FULL.readers, NO_EXTRAS.readers, new FakeAdapter({ supplier: UNDECLARED }).readers];
/** The supply id this file's spied registry reads answer as a Velexis source's. */
const VELEXIS_SUPPLY_ID = `sup_${randomBytes(8).toString("hex")}`;
const VELEXIS_SOURCE_ID = `ssr_${randomBytes(8).toString("hex")}`;

const BEING_ISSUED = "Your booking is confirmed. E-tickets are being issued.";

let db: TestDatabase;
let redis: TestRedis;
let otaPool: ReturnType<typeof createPool>;
let tenantDb: TenantDb;
let api: TestApp;
const tenantId = newId("ten");
const orders = new SupplierOrdersRepository();

/** The tenant of a request of `tenant_alpha`, as the tenant guard sets it. */
function tenantOf(requestId: string): RequestTenant {
  return {
    tenantId,
    key: "alpha",
    schemaName: SCHEMA,
    environment: "test",
    caller: { type: "anonymous", id: "anonymous" },
    actor: { type: "system", id: null },
    requestId,
  };
}

/** `run` in a request context of `tenant_alpha`. */
function inRequest<T>(run: () => Promise<T>): Promise<T> {
  return api.app
    .get(TenantContext, { strict: false })
    .run(tenantOf(`obe156-${randomBytes(4).toString("hex")}`), run);
}

/** A booking's state as this file writes it. */
interface BookingState {
  readonly status: string;
  readonly ticketingStatus: string;
  readonly supplier?: string;
  /** The order at the supplier (`null`: none); a new reference when left out. */
  readonly orderRef?: string | null | undefined;
  readonly supplyId?: string | null;
}

/** A one-way booking of the fake source 30 days ahead, with its one segment, in `state`. */
async function insertBooking(state: BookingState): Promise<string> {
  const id = newId("bkg");
  const departure = new Date(Date.now() + 30 * DAY_MS);
  const arrival = new Date(departure.getTime() + 8 * 60 * 60_000);
  await tenantTx(tenantDb, SCHEMA, async (trx) => {
    await trx
      .insertInto("bookings")
      .values({
        id,
        environment: "test",
        reference: newBookingReference(),
        status: state.status,
        ticketing_status: state.ticketingStatus,
        supplier: state.supplier ?? FAKE_SUPPLIER,
        supply_id: state.supplyId ?? null,
        supplier_order_ref:
          state.orderRef === undefined ? `FAKE-${randomBytes(4).toString("hex")}` : state.orderRef,
        trip_type: "one_way",
        origin_iata: "LHR",
        destination_iata: "JFK",
        first_departure_at: departure,
        last_arrival_at: arrival,
        currency: "EUR",
        net_amount: "100.00",
        total_amount: "115.00",
        amount_paid: "0.00",
        contact_email: `traveller-${randomBytes(4).toString("hex")}@example.com`,
        lead_last_name: "SAMPLE",
        cancelled_at: state.status === "cancelled" ? new Date() : null,
      })
      .execute();
    await trx
      .insertInto("booking_segments")
      .values({
        id: newId("seg"),
        booking_id: id,
        amadeus_segment_id: "1",
        itinerary_index: 0,
        segment_index: 0,
        carrier_code: "ZZ",
        flight_number: "100",
        departure_iata: "LHR",
        arrival_iata: "JFK",
        departure_at: departure,
        arrival_at: arrival,
        departure_local: departure,
        arrival_local: arrival,
      })
      .execute();
  });
  return id;
}

/** bookings.get of the booking, with the booking access of a guest token: its allowed actions and sentence. */
async function customerView(bookingId: string) {
  return await inRequest(async () => {
    api.app.get(BookingAccessContext, { strict: false }).set({ bookingId, via: "booking_token" });
    const booking = await api.app
      .get(CustomerBookingsService, { strict: false })
      .get(bookingId, { refresh: false });
    return { actions: booking.allowedActions, message: booking.ticketing.message };
  });
}

/** bookings.cancel of the booking, with the booking access of a guest token: the error it is refused with. */
async function cancelRefusal(bookingId: string): Promise<unknown> {
  return await inRequest(async () => {
    api.app.get(BookingAccessContext, { strict: false }).set({ bookingId, via: "booking_token" });
    return await api.app
      .get(CancellationService, { strict: false })
      .cancel(bookingId, "*", { reasonCode: "change_of_plans" })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
  });
}

/** bookings.quoteCancellation of the booking, with the booking access of a guest token. */
async function cancellationQuote(bookingId: string) {
  return await inRequest(async () => {
    api.app.get(BookingAccessContext, { strict: false }).set({ bookingId, via: "booking_token" });
    return await api.app.get(CancellationService, { strict: false }).quote(bookingId);
  });
}

/** console.bookings.get of the booking by a signed-in owner: its console actions. */
async function consoleActions(bookingId: string) {
  return await inRequest(async () => {
    api.app
      .get(StaffContext, { strict: false })
      .set({ member: { role: "owner" } } as unknown as StaffPrincipal);
    const booking = await api.app
      .get(ConsoleBookingsService, { strict: false })
      .get(bookingId, { refresh: false });
    return booking.consoleActions;
  });
}

beforeAll(async () => {
  preloadOpenApiDocument();
  [db, redis] = await Promise.all([createTestDatabase(), useRedis()]);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  await tenantTx(tenantDb, SCHEMA, async (trx) => {
    await seedStorefrontSettings(trx, { name: "Alpha Travel", defaultCurrency: "EUR", defaultLocale: "en" });
    // Self-service cancellation and extra bags switched on, so the capabilities decide what is left.
    await sql`UPDATE storefront_settings SET features = features || '{"selfServiceCancellation": true, "ancillaries": true}'::jsonb`.execute(
      trx,
    );
  });
  api = await createTestApp({ database: db, redis });
}, OPENAPI_SETUP_TIMEOUT_MS);

beforeEach(() => {
  // restoreMocks undoes the spies after every test.
  const registry = api.app.get(SupplyRegistry, { strict: false });
  const registered = registry.adapter.bind(registry);
  vi.spyOn(registry, "adapter").mockImplementation((supplier) =>
    supplier === FULL.supplier ? FULL : supplier === NO_EXTRAS.supplier ? NO_EXTRAS : registered(supplier),
  );
  const cache = api.app.get(PlatformCache, { strict: false });
  vi.spyOn(cache, "supplySourceOfId").mockImplementation((supplyId) =>
    Promise.resolve(
      supplyId === VELEXIS_SUPPLY_ID ? { supplyId, supplySourceId: VELEXIS_SOURCE_ID, current: true } : null,
    ),
  );
  vi.spyOn(cache, "supplySource").mockImplementation((sourceId) =>
    Promise.resolve(
      sourceId === VELEXIS_SOURCE_ID
        ? {
            id: VELEXIS_SOURCE_ID,
            supplier: FAKE_SUPPLIER,
            environment: "test",
            credentialSource: "velexis",
            tenantId: null,
            salesStop: null,
            supplyId: VELEXIS_SUPPLY_ID,
            supplierAccountId: null,
          }
        : null,
    ),
  );
});

afterAll(async () => {
  await api?.close();
  await redis?.close();
  await otaPool?.end();
  await db?.drop();
}, TEST_DATABASE_DROP_BUDGET_MS);

describe("bookings.get of a booking of the fake source in each state (OBE-156)", () => {
  it("[OBE-156 AC1] answers pending only for the pending booking, and each state's own reason otherwise", async () => {
    const pending = await customerView(
      await insertBooking({ status: "pending", ticketingStatus: "pending", orderRef: null }),
    );
    expect(new Set(Object.values(pending.actions.reasons))).toEqual(new Set(["pending"]));
    expect(pending.message).toBe("We are confirming your booking with the airline.");

    for (const status of ["failed", "cancelled"] as const) {
      const view = await customerView(
        await insertBooking({
          status,
          ticketingStatus: "not_applicable",
          orderRef: status === "failed" ? null : undefined,
        }),
      );
      expect([status, new Set(Object.values(view.actions.reasons))]).toEqual([status, new Set([status])]);
      expect(view.message).toBeNull();
    }

    const confirmed = await customerView(
      await insertBooking({ status: "confirmed", ticketingStatus: "pending" }),
    );
    expect(confirmed.actions).toMatchObject({
      canCancel: true,
      canModifyContacts: true,
      canAddRemarks: true,
      canRefresh: true,
      canAddAncillaries: false,
    });
    expect(Object.values(confirmed.actions.reasons)).not.toContain("pending");
    expect(confirmed.message).toBe(BEING_ISSUED);
  });

  it("[OBE-156 AC2] reads the sentence of each ticketing state: a failed ticketing never reads 'E-tickets are being issued'", async () => {
    const sentences: ReadonlyArray<readonly [string, string, string]> = [
      ["confirmed", "pending", BEING_ISSUED],
      [
        "confirmed",
        "failed",
        "Your e-tickets are not issued. The travel agency's team is working on your booking.",
      ],
      ["confirmed", "manual_review", "Your booking is confirmed. Our team will issue your e-tickets."],
      ["confirmed", "issued", "Your booking is confirmed and your e-tickets are issued."],
    ];
    for (const [status, ticketingStatus, sentence] of sentences) {
      const view = await customerView(await insertBooking({ status, ticketingStatus }));
      expect([status, ticketingStatus, view.message]).toEqual([status, ticketingStatus, sentence]);
    }
    const failed = await customerView(
      await insertBooking({ status: "confirmed", ticketingStatus: "failed" }),
    );
    expect(failed.message).not.toMatch(/being issued/i);
  });

  it("[OBE-156 AC1] refuses a refresh of a source without a declaration and extras of one that sells none, never with pending", async () => {
    const undeclared = await customerView(
      await insertBooking({ status: "confirmed", ticketingStatus: "pending", supplier: UNDECLARED }),
    );
    expect([undeclared.actions.canRefresh, undeclared.actions.reasons["canRefresh"]]).toEqual([
      false,
      "not_supported",
    ]);
    expect(undeclared.actions.canAddAncillaries).toBe(false);
    expect(undeclared.actions.reasons["canAddAncillaries"]).not.toBe("pending");

    const noExtras = await customerView(
      await insertBooking({ status: "confirmed", ticketingStatus: "pending", supplier: NO_EXTRAS.supplier }),
    );
    expect(noExtras.actions.canAddAncillaries).toBe(false);
    expect(noExtras.actions.reasons["canAddAncillaries"]).not.toBe("pending");
    expect(noExtras.actions.canRefresh).toBe(true);
  });

  it("[OBE-156] refuses cancelling from a ticketing request's write-ahead until its final status", async () => {
    const bookingId = await insertBooking({ status: "confirmed", ticketingStatus: "pending" });
    const orderRef = `FAKE-${randomBytes(4).toString("hex")}`;
    const now = new Date();
    await tenantTx(tenantDb, SCHEMA, async (trx) => {
      await orders.insertOrder(trx, {
        bookingId,
        supplier: FAKE_SUPPLIER,
        supplyId: null,
        kind: "flight",
        now,
      });
      await trx
        .updateTable("booking_supplier_orders")
        .set({ supplier_order_ref: orderRef, ticketing_write_ahead_at: now, supplier_status: "in_progress" })
        .where("booking_id", "=", bookingId)
        .execute();
    });

    const inFlight = await customerView(bookingId);
    expect([inFlight.actions.canCancel, inFlight.actions.reasons["canCancel"]]).toEqual([false, "pending"]);
    // The order row holds the confirmation back too (OBE-143): the booking is being finalised.
    expect(inFlight.message).toBe("We are finalising your booking.");
    expect(inFlight.actions).toMatchObject({ canModifyContacts: true, canRefresh: true });
    // The operation refuses by the same rule, before the quote: the order is not even read again.
    const refresh = vi.spyOn(api.app.get(CustomerBookingsService, { strict: false }), "refresh");
    expect(await cancelRefusal(bookingId)).toMatchObject({
      code: "BOOKING_NOT_MODIFIABLE",
      details: { reason: "pending", action: "canCancel" },
    });
    expect(refresh).not.toHaveBeenCalled();
    // The quote answers it too.
    expect(await cancellationQuote(bookingId)).toMatchObject({
      mode: "not_allowed",
      notAllowedReason: "pending",
    });

    await tenantTx(tenantDb, SCHEMA, (trx) =>
      trx
        .updateTable("booking_supplier_orders")
        .set({ supplier_status: "issued" })
        .where("booking_id", "=", bookingId)
        .execute(),
    );
    expect((await customerView(bookingId)).actions.canCancel).toBe(true);
  });
});

describe("console.bookings.get of a booking of the fake source (OBE-156)", () => {
  it("[OBE-156 AC2] answers not_supported for a missing capability", async () => {
    const actions = await consoleActions(
      await insertBooking({ status: "confirmed", ticketingStatus: "pending", supplier: UNDECLARED }),
    );
    for (const action of ["canIssue", "canPatch", "canResync", "canRetrieve"] as const) {
      expect([action, actions[action], actions.reasons[action]]).toEqual([action, false, "not_supported"]);
    }
    expect(Object.values(actions.reasons)).not.toContain("no_amadeus_order");
  });

  it("[OBE-156 AC2] never answers no_amadeus_order for a booking of a source Velexis supplies", async () => {
    const velexis = await consoleActions(
      await insertBooking({
        status: "confirmed",
        ticketingStatus: "pending",
        orderRef: null,
        supplyId: VELEXIS_SUPPLY_ID,
      }),
    );
    expect(Object.values(velexis.reasons)).not.toContain("no_amadeus_order");
    for (const action of ["canIssue", "canPatch", "canCancel", "canResync", "canRetrieve"] as const) {
      expect([action, velexis[action], velexis.reasons[action]]).toEqual([action, false, "not_supported"]);
    }

    // The same booking of the OTA's own source (no Velexis supply id) keeps the reason of before.
    const own = await consoleActions(
      await insertBooking({ status: "confirmed", ticketingStatus: "pending", orderRef: null }),
    );
    expect(own.reasons["canRetrieve"]).toBe("no_amadeus_order");

    // A Velexis booking with its order and the fake's full declaration is offered what it can do. Since OBE-152 (ruling
    // T, class 2: only the expectation changes) the verbatim order is not among them: canRetrieve is false with
    // not_supported, as console scope never answers a Velexis source's order.
    const live = await consoleActions(
      await insertBooking({ status: "confirmed", ticketingStatus: "pending", supplyId: VELEXIS_SUPPLY_ID }),
    );
    expect(live).toMatchObject({
      canIssue: true,
      canPatch: true,
      canCancel: true,
      canRetrieve: false,
      reasons: { canRetrieve: "not_supported" },
    });
  });
});
