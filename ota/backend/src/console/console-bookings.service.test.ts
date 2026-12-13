// console.bookings.get over fakes (OBE-137 step 5): the console view of a booking follows the declaration that the
// supply registry holds for the booking's own `supplier`, never the Amadeus adapter's. The source here is the fake
// (test/supply/fake-adapter.ts) registered under the booking's supplier with a declaration Amadeus does not make: it
// cancels by request, so console.bookings.cancel's expected mode is `request_only` (Amadeus releases such an order by
// API), and it does not change an order (Update order missing), so the console offers no patch (`no_amadeus_order`
// until OBE-156, the neutral `not_supported` since: two expectations changed, ruling T class 2).
// A `servicingOf` or a `capabilitiesOf` that read the Amadeus declaration instead would fail here. The rows are made up
// on the spot; the database is a fake that answers every query with nothing.
//
// The last case (review of OBE-137) books the order with the fake's own supplier, beside an Amadeus-like source in the
// same registry, so that a `servicingOf` or a `capabilitiesOf` that read the supplier `amadeus` instead of the booking's
// fails too. console.bookings.get reads a stored order with its supplier's snapshot reader, which only Amadeus has (the
// console scope stays OBE-154's question), so this file lends the fake's supplier the Amadeus snapshot reader; every
// other supplier keeps its own lookup.
import { describe, expect, it, vi } from "vitest";
import { FAKE_SUPPLIER, FakeAdapter } from "../../test/supply/fake-adapter";
import type { BookingTravelerDocuments } from "../bookings/order-recorder";
import type { BookingsRepository } from "../bookings/bookings.repository";
import type { CustomerBookingsService } from "../bookings/customer-bookings.service";
import type { StaffContext } from "../common/auth/staff.guard";
import type { PaymentsRepository } from "../payments/payments.repository";
import { AMADEUS_SUPPLIER } from "../supply/readers";
import type * as Readers from "../supply/readers";

vi.mock("../supply/readers", async (importOriginal) => {
  const actual = await importOriginal<typeof Readers>();
  return {
    ...actual,
    orderSnapshotReaderOf: (supplier: string) =>
      actual.orderSnapshotReaderOf(supplier === "fake" ? actual.AMADEUS_SUPPLIER : supplier),
  };
});
import type { SupplySourceResolver } from "../supply/registry/supply-source-resolver";
import { SupplyRegistry } from "../supply/registry/supply-registry";
import type { PlatformCache } from "../tenancy/platform-cache";
import type { PlatformReadRepository } from "../tenancy/platform-read.repository";
import type { CallerContext } from "../tenancy/caller-resolver";
import type { RequestTenant, TenantContext } from "../tenancy/tenant-context";
import type { TenantTx } from "../tenancy/tenant-tx";
import type { Clock } from "../common/clock";
import type { ConsoleBookingDetailsRow, ConsoleBookingsRepository } from "./console-bookings.repository";
import { consoleListFingerprint, decodeConsoleCursor } from "./console-bookings.mapper";
import { ConsoleBookingsService, filtersOf } from "./console-bookings.service";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = new Date("2027-01-10T09:00:00.000Z");
const at = (offsetMs: number): Date => new Date(NOW.getTime() + offsetMs);

const TENANT = {
  tenantId: "ten_01JA2Z9W5K7Q3M8N4P6R2T0V1A",
  schemaName: "tenant_alpha",
  environment: "test",
  actor: { type: "staff", id: "stf_01JA2Z9W5K7Q3M8N4P6R2T0V1D" },
  requestId: "req-console-get-1",
} as unknown as RequestTenant;

/** A confirmed Amadeus booking with an order and no ticket, a month ahead. */
const BOOKING = {
  id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  environment: "test",
  reference: "VXK7M2Q9",
  channel: "console",
  customerId: null,
  status: "confirmed",
  supplier: AMADEUS_SUPPLIER,
  supplyId: null,
  supplierOrderRef: null,
  amadeusOrderId: "eJzTd9f",
  recordLocator: "QX8P4T",
  originSystemCode: "1A",
  ownerOfficeId: "NCE1A0950",
  queuingOfficeId: "NCE1A0950",
  contactEmail: "contact@example.com",
  lastTicketingDate: null,
  ticketingDeadlineAt: at(20 * DAY),
  lastArrivalAt: at(37 * DAY),
  issuedAt: null,
  tripType: "one_way",
  ticketingStatus: "pending",
  ticketingNextAttemptAt: null,
  ticketingAttempts: 0,
  currency: "EUR",
  pricingMode: "markup",
  netAmount: "200.00",
  netBaseAmount: "180.00",
  netFeesAmount: "20.00",
  markupAmount: "20.90",
  feesAmount: "0.00",
  cardFeeAmount: "0.00",
  ancillariesAmount: "0.00",
  taxesAmount: "20.00",
  totalAmount: "220.90",
  amountPaid: "0.00",
  amountRefunded: "0.00",
  metadata: {},
  lastSyncedAt: null,
  cancelledAt: null,
  version: 3,
  createdAt: at(-DAY),
  updatedAt: at(-HOUR),
  confirmationHeld: false,
  checkoutId: null,
  pricedOfferId: null,
  issueRequested: false,
};

/** The console-only columns of the booking. */
const DETAILS: ConsoleBookingDetailsRow = {
  environment: "test",
  createdByStaffId: null,
  netServicesAmount: null,
  markupRuleId: null,
  markupRuleName: null,
  ticketingAgreement: null,
  automatedProcess: null,
  formOfPayments: null,
  commissions: null,
  formOfIdentifications: null,
  failureCode: null,
  failureMessage: null,
  tags: [],
  paymentStatus: "unpaid",
  customerEmail: null,
  customerFirstName: null,
  customerLastName: null,
  customerStatus: null,
  reconcileOutcome: null,
};

/** A database that answers every query with nothing (no event, no payment, no claim). */
function emptyDatabase(): unknown {
  const query: unknown = new Proxy(
    {},
    {
      get: (_target, property) => {
        if (property === "then") {
          return undefined;
        }
        if (property === "execute") {
          return () => Promise.resolve([]);
        }
        if (property === "executeTakeFirst") {
          return () => Promise.resolve(undefined);
        }
        return () => query;
      },
    },
  );
  return query;
}

/** The service over fakes, its registry holding `adapters` as the only sources, for `booking`. */
function serviceOver(
  adapter: FakeAdapter | readonly FakeAdapter[],
  booking: Readonly<Record<string, unknown>> = BOOKING,
): ConsoleBookingsService {
  const registry = new SupplyRegistry(
    {} as PlatformCache,
    {} as PlatformReadRepository,
    Array.isArray(adapter) ? [...adapter] : [adapter],
    {} as SupplySourceResolver,
  );
  return new ConsoleBookingsService(
    { run: (work: (trx: unknown) => Promise<unknown>) => work(emptyDatabase()) } as unknown as TenantTx,
    {
      environmentOf: () => Promise.resolve("test"),
      details: () => Promise.resolve(DETAILS),
      lastOrderRead: () => Promise.resolve(null),
      events: () => Promise.resolve([]),
      supplierRequests: () => Promise.resolve([]),
      staffActions: () => Promise.resolve([]),
    } as unknown as ConsoleBookingsRepository,
    {
      booking: () => Promise.resolve(booking),
      bookingDetails: () =>
        Promise.resolve({
          orderSnapshot: null,
          orderDictionaries: null,
          orderIncluded: null,
          syncError: null,
          syncChanges: null,
          lastRefreshAt: null,
          syncClaimedAt: null,
          cancelledBy: null,
          cancelReason: null,
        }),
      children: () =>
        Promise.resolve({
          travelers: [],
          contacts: [],
          segments: [
            {
              id: "seg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
              amadeusFlightOfferId: "1",
              amadeusSegmentId: "1",
              itineraryIndex: 0,
              segmentIndex: 0,
              carrierCode: "AF",
              flightNumber: "6",
              operatingCarrierCode: null,
              aircraftCode: null,
              departureIata: "CDG",
              departureTerminal: null,
              departureLocal: "2027-02-09T10:00:00",
              departureAt: at(30 * DAY),
              arrivalIata: "JFK",
              arrivalTerminal: null,
              arrivalLocal: "2027-02-09T12:35:00",
              arrivalAt: at(30 * DAY + 8 * HOUR),
              durationMinutes: 515,
              numberOfStops: 0,
              cabin: "ECONOMY",
              bookingClass: "Y",
              fareBasis: null,
              brandedFare: null,
              includedCheckedBags: null,
              status: "HK",
              isFlown: false,
            },
          ],
          tickets: [],
          remarks: [],
          associatedRecords: [],
        }),
      customerSettings: () => Promise.resolve({ timeZone: "Europe/Paris", features: {} }),
      paymentIdsOf: () => Promise.resolve([]),
      currentDocuments: () => Promise.resolve([]),
      ancillaries: () => Promise.resolve([]),
      refundsOf: () => Promise.resolve([]),
    } as unknown as BookingsRepository,
    { currencyMinorUnits: () => Promise.resolve(2) } as unknown as PaymentsRepository,
    {} as BookingTravelerDocuments,
    {} as CustomerBookingsService,
    { require: () => TENANT } as unknown as TenantContext,
    { get: () => ({ member: { role: "owner" } }) } as unknown as StaffContext,
    {} as CallerContext,
    { now: () => NOW } as unknown as Clock,
    registry,
  );
}

describe("ConsoleBookingsService.get: the declaration of the booking's own source [OBE-137]", () => {
  it("expects request_only from a source that cancels by request, and offers no patch to one without Update order", async () => {
    const byRequest = new FakeAdapter({
      supplier: AMADEUS_SUPPLIER,
      capabilities: {
        servicing: { cancel: "request", void: "request", refund: "request", change: "request" },
        updateOrder: false,
      },
    });

    const booking = await serviceOver(byRequest).get(BOOKING.id, { refresh: false });

    expect(booking.cancellationMode).toEqual({ mode: "request_only", voidDeadlineAt: null });
    expect([booking.consoleActions.canPatch, booking.consoleActions.reasons["canPatch"]]).toEqual([
      false,
      "not_supported",
    ]);
    // The source is known: the operations that need a declaration only are offered.
    expect(booking.consoleActions.canRetrieve).toBe(true);
  });

  it("expects a release, and offers the patch, from a source that cancels by API and changes an order", async () => {
    const byApi = new FakeAdapter({ supplier: AMADEUS_SUPPLIER });

    const booking = await serviceOver(byApi).get(BOOKING.id, { refresh: false });

    expect(booking.cancellationMode).toEqual({ mode: "release", voidDeadlineAt: null });
    expect(booking.consoleActions.canPatch).toBe(true);
  });

  it("reads the declaration of the booking's own supplier, never the supplier amadeus beside it", async () => {
    const amadeusLike = new FakeAdapter({ supplier: AMADEUS_SUPPLIER });
    const byRequest = new FakeAdapter({
      supplier: FAKE_SUPPLIER,
      capabilities: {
        servicing: { cancel: "request", void: "request", refund: "request", change: "request" },
        updateOrder: false,
      },
    });

    const booking = await serviceOver([amadeusLike, byRequest], {
      ...BOOKING,
      supplier: FAKE_SUPPLIER,
      // Another supplier's order is named by `supplier_order_ref` (supplier-order.ts).
      supplierOrderRef: BOOKING.amadeusOrderId,
      amadeusOrderId: null,
    }).get(BOOKING.id, { refresh: false });

    expect(booking.cancellationMode).toEqual({ mode: "request_only", voidDeadlineAt: null });
    expect([booking.consoleActions.canPatch, booking.consoleActions.reasons["canPatch"]]).toEqual([
      false,
      "not_supported",
    ]);
  });
});

// FIX-W84-CONSOLE (the owner's answer 7 of 2026-12-11): every console answer of a booking of a source Velexis supplies
// passes the source on, so console.bookings.get (whose answer patch, issue, cancel, resync and the review closure give
// back) and console.bookings.list answer the airline records only, the airline's main locator or `null`
// (record-locators.ts, OBE-154's rule) and OBE-217's neutral offer ids (order-recorder.ts `orderOfferIdsOf`), in the
// segments, the records and the fare rules; an OTA's own source answers its stored records and offer ids, as before.
// The booking is the one above, whose stored offer id is the supplier's "2"; its supply id is a Velexis source's in a
// fake platform (the helper of OBE-148 reads it after the transaction), or none for an own source. The database fake
// answers the list's reads of each booking's records (record-locators.ts `storedLocatorsOf`) by table.
describe("console scope of a Velexis source's records and offer ids [FIX-W84-CONSOLE]", () => {
  const VELEXIS_SUPPLY = "sup_0123456789ABCDEF";
  const SUPPLIER_RECORD = BOOKING.recordLocator;
  const AIRLINE_RECORD = "AFX7Y2";
  const STORED_OFFER_ID = "2";
  const supplierRecord = {
    reference: SUPPLIER_RECORD,
    originSystemCode: "1A",
    creationDate: null,
    flightOfferId: STORED_OFFER_ID,
    isPrimary: true,
  };
  const airlineRecord = {
    reference: AIRLINE_RECORD,
    originSystemCode: "AF",
    creationDate: null,
    flightOfferId: STORED_OFFER_ID,
    isPrimary: false,
  };
  const segment = {
    id: "seg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
    amadeusFlightOfferId: STORED_OFFER_ID,
    amadeusSegmentId: "1",
    itineraryIndex: 0,
    segmentIndex: 0,
    carrierCode: "AF",
    flightNumber: "6",
    operatingCarrierCode: null,
    aircraftCode: null,
    departureIata: "CDG",
    departureTerminal: null,
    departureLocal: "2027-02-09T10:00:00",
    departureAt: at(30 * DAY),
    arrivalIata: "JFK",
    arrivalTerminal: null,
    arrivalLocal: "2027-02-09T12:35:00",
    arrivalAt: at(30 * DAY + 8 * HOUR),
    durationMinutes: 515,
    numberOfStops: 0,
    cabin: "ECONOMY",
    bookingClass: "Y",
    fareBasis: null,
    brandedFare: null,
    includedCheckedBags: null,
    status: "HK",
    isFlown: false,
  };
  /** The stored fare rules of the order (`order_included.fareRules`), under the supplier's offer id. */
  const orderIncluded = {
    fareRules: {
      loadedAt: "2027-01-09T09:00:00.000Z",
      types: ["refunds"],
      offers: [
        {
          flightOfferId: STORED_OFFER_ID,
          fareRules: { currency: "EUR", rules: [{ category: "REFUND", notApplicable: false }] },
        },
      ],
    },
  };
  /** The platform's reads (OBE-148's helper): VELEXIS_SUPPLY is the current id of a Velexis source in `test`. */
  const platform = {
    supplySourceOfId: (supplyId: string) =>
      Promise.resolve(
        supplyId === VELEXIS_SUPPLY ? { supplyId, supplySourceId: "ssr_velexis", current: true } : null,
      ),
    supplySource: () =>
      Promise.resolve({
        id: "ssr_velexis",
        supplier: AMADEUS_SUPPLIER,
        environment: "test",
        credentialSource: "velexis",
        tenantId: null,
        salesStop: null,
        supplyId: VELEXIS_SUPPLY,
        supplierAccountId: null,
      }),
  };
  /** A database that answers the reads of `tables` by table, and every other query with nothing. */
  function tablesDatabase(tables: Readonly<Record<string, readonly unknown[]>>): unknown {
    const queryOf = (rows: readonly unknown[]): unknown => {
      const query: unknown = new Proxy(
        {},
        {
          get: (_target, property) => {
            if (property === "then") {
              return undefined;
            }
            if (property === "execute") {
              return () => Promise.resolve([...rows]);
            }
            if (property === "executeTakeFirst") {
              return () => Promise.resolve(rows[0]);
            }
            return () => query;
          },
        },
      );
      return query;
    };
    return new Proxy(
      {},
      {
        get: (_target, property) => {
          if (property === "then") {
            return undefined;
          }
          if (property === "selectFrom") {
            return (table: string) => queryOf(tables[table] ?? []);
          }
          return () => queryOf([]);
        },
      },
    );
  }

  /** The service over fakes for `booking` with `records`, and the list's `listRows` whose records `tables` answer. */
  function sourcedServiceOver(options: {
    readonly booking?: Readonly<Record<string, unknown>>;
    readonly records?: readonly unknown[];
    readonly listRows?: readonly unknown[];
    readonly tables?: Readonly<Record<string, readonly unknown[]>>;
    readonly details?: ConsoleBookingDetailsRow;
    /** The refresh's outcome (CustomerBookingsService.refresh), for console.bookings.get with `refresh`. */
    readonly refreshed?: Awaited<ReturnType<CustomerBookingsService["refresh"]>>;
  }): ConsoleBookingsService {
    const booking = options.booking ?? BOOKING;
    const registry = new SupplyRegistry(
      {} as PlatformCache,
      {} as PlatformReadRepository,
      [new FakeAdapter({ supplier: AMADEUS_SUPPLIER })],
      {} as SupplySourceResolver,
    );
    const service = new ConsoleBookingsService(
      {
        run: (work: (trx: unknown) => Promise<unknown>) => work(tablesDatabase(options.tables ?? {})),
      } as unknown as TenantTx,
      {
        environmentOf: () => Promise.resolve("test"),
        details: () => Promise.resolve(options.details ?? DETAILS),
        lastOrderRead: () => Promise.resolve(null),
        events: () => Promise.resolve([]),
        supplierRequests: () => Promise.resolve([]),
        staffActions: () => Promise.resolve([]),
        list: () => Promise.resolve([...(options.listRows ?? [])]),
        count: () => Promise.resolve(options.listRows?.length ?? 0),
      } as unknown as ConsoleBookingsRepository,
      {
        booking: () => Promise.resolve(booking),
        bookingDetails: () =>
          Promise.resolve({
            orderSnapshot: null,
            orderDictionaries: null,
            orderIncluded,
            syncError: null,
            syncChanges: null,
            lastRefreshAt: null,
            syncClaimedAt: null,
            cancelledBy: null,
            cancelReason: null,
          }),
        children: () =>
          Promise.resolve({
            travelers: [],
            contacts: [],
            segments: [segment],
            tickets: [],
            remarks: [],
            associatedRecords: [...(options.records ?? [])],
          }),
        customerSettings: () => Promise.resolve({ timeZone: "Europe/Paris", features: {} }),
        paymentIdsOf: () => Promise.resolve([]),
        currentDocuments: () => Promise.resolve([]),
        ancillaries: () => Promise.resolve([]),
        refundsOf: () => Promise.resolve([]),
      } as unknown as BookingsRepository,
      { currencyMinorUnits: () => Promise.resolve(2) } as unknown as PaymentsRepository,
      {} as BookingTravelerDocuments,
      {
        refresh: () => Promise.resolve(options.refreshed ?? { kind: "skipped" }),
      } as unknown as CustomerBookingsService,
      { require: () => TENANT } as unknown as TenantContext,
      { get: () => ({ member: { role: "owner" } }) } as unknown as StaffContext,
      {} as CallerContext,
      { now: () => NOW } as unknown as Clock,
      registry,
    );
    // The property OBE-156 injects (console-bookings.service.ts `platform`).
    Object.assign(service, { platform });
    return service;
  }

  const velexisBooking = { ...BOOKING, supplyId: VELEXIS_SUPPLY };
  const get = (service: ConsoleBookingsService) =>
    service.get(BOOKING.id, { refresh: false, fareRules: ["refunds"] });

  it("answers a Velexis booking's airline records only, the airline's main locator and the neutral offer ids", async () => {
    const booking = await get(
      sourcedServiceOver({ booking: velexisBooking, records: [supplierRecord, airlineRecord] }),
    );

    expect(booking.recordLocator).toBe(AIRLINE_RECORD);
    expect(booking.recordLocators).toEqual([
      {
        reference: AIRLINE_RECORD,
        originSystemCode: "AF",
        flightOfferId: "1",
        creationDate: null,
        primary: true,
        kind: "airline",
      },
    ]);
    expect(
      booking.itineraries.flatMap((itinerary) => itinerary.segments.map((s) => s.flightOfferId)),
    ).toEqual(["1"]);
    expect(booking.fareRules?.rules.map((rule) => rule.flightOfferId)).toEqual(["1"]);
    expect(booking.fareRules).not.toHaveProperty("amadeus");
    // Neither the supplier's record nor its offer id is anywhere in the answer.
    expect(JSON.stringify(booking)).not.toContain(SUPPLIER_RECORD);
    expect(JSON.stringify(booking)).not.toContain(`"flightOfferId":"${STORED_OFFER_ID}"`);
  });

  it("answers null as a Velexis booking's main locator while the airline has given no record", async () => {
    const booking = await get(sourcedServiceOver({ booking: velexisBooking, records: [supplierRecord] }));

    expect(booking.recordLocator).toBeNull();
    expect(booking.recordLocators).toEqual([]);
    expect(JSON.stringify(booking)).not.toContain(SUPPLIER_RECORD);
  });

  it("answers a Velexis booking's airline records and neutral offer ids after a refresh too, an own source's as stored", async () => {
    const refreshed = { kind: "refreshed", warnings: [] } as const;
    const refresh = (service: ConsoleBookingsService) =>
      service.get(BOOKING.id, { refresh: true, fareRules: ["refunds"] });

    const details: ConsoleBookingDetailsRow = {
      ...DETAILS,
      formOfPayments: [{ other: { method: "ACCOUNT", flightOfferIds: [STORED_OFFER_ID] } }],
    };
    const velexis = await refresh(
      sourcedServiceOver({
        booking: velexisBooking,
        records: [supplierRecord, airlineRecord],
        details,
        refreshed,
      }),
    );
    const velexisWithout = await refresh(
      sourcedServiceOver({ booking: velexisBooking, records: [supplierRecord], refreshed }),
    );
    const own = await refresh(sourcedServiceOver({ records: [supplierRecord, airlineRecord], refreshed }));

    expect(velexis.supplierSync.status).toBe("refreshed");
    expect(velexis.recordLocator).toBe(AIRLINE_RECORD);
    expect(velexis.recordLocators.map((record) => [record.reference, record.flightOfferId])).toEqual([
      [AIRLINE_RECORD, "1"],
    ]);
    expect(velexis.itineraries[0]?.segments[0]?.flightOfferId).toBe("1");
    expect(velexis.fareRules?.rules.map((rule) => rule.flightOfferId)).toEqual(["1"]);
    expect(velexis.formOfPayments.map((entry) => entry.flightOfferIds)).toEqual([["1"]]);
    expect(JSON.stringify(velexis)).not.toContain(SUPPLIER_RECORD);
    expect(velexisWithout.recordLocator).toBeNull();
    expect(velexisWithout.recordLocators).toEqual([]);
    expect(own.supplierSync.status).toBe("refreshed");
    expect(own.recordLocator).toBe(SUPPLIER_RECORD);
    expect(own.recordLocators.map((record) => [record.reference, record.flightOfferId])).toEqual([
      [SUPPLIER_RECORD, STORED_OFFER_ID],
      [AIRLINE_RECORD, STORED_OFFER_ID],
    ]);
    expect(own.itineraries[0]?.segments[0]?.flightOfferId).toBe(STORED_OFFER_ID);
  });

  it("answers an own source's stored records and offer ids, as before", async () => {
    const booking = await get(sourcedServiceOver({ records: [supplierRecord, airlineRecord] }));

    expect(booking.recordLocator).toBe(SUPPLIER_RECORD);
    expect(
      booking.recordLocators.map((record) => [record.reference, record.kind, record.flightOfferId]),
    ).toEqual([
      [SUPPLIER_RECORD, "supplier", STORED_OFFER_ID],
      [AIRLINE_RECORD, "airline", STORED_OFFER_ID],
    ]);
    expect(booking.itineraries[0]?.segments[0]?.flightOfferId).toBe(STORED_OFFER_ID);
    expect(booking.fareRules?.rules.map((rule) => rule.flightOfferId)).toEqual([STORED_OFFER_ID]);
    expect(booking.fareRules?.amadeus?.map((rules) => rules.flightOfferId)).toEqual([STORED_OFFER_ID]);
  });

  it("numbers the offer ids of a Velexis booking's forms of payment and of identification as its segments, an own source's as stored", async () => {
    const details: ConsoleBookingDetailsRow = {
      ...DETAILS,
      formOfPayments: [{ other: { method: "ACCOUNT", flightOfferIds: [STORED_OFFER_ID] } }],
      formOfIdentifications: [
        { identificationType: "PASSPORT", number: "123456789", flightOfferIds: [STORED_OFFER_ID] },
      ],
    };

    const velexis = await get(sourcedServiceOver({ booking: velexisBooking, details }));
    const own = await get(sourcedServiceOver({ details }));

    expect(velexis.formOfPayments.map((entry) => entry.flightOfferIds)).toEqual([["1"]]);
    expect(velexis.formOfIdentifications.map((entry) => entry.flightOfferIds)).toEqual([["1"]]);
    expect(own.formOfPayments.map((entry) => entry.flightOfferIds)).toEqual([[STORED_OFFER_ID]]);
    expect(own.formOfIdentifications.map((entry) => entry.flightOfferIds)).toEqual([[STORED_OFFER_ID]]);
  });

  it("lists a Velexis booking with the airline's main locator or null, and an own source's with its own", async () => {
    const row = (id: string, supplyId: string | null) => ({
      id,
      reference: "VXK7M2Q9",
      status: "confirmed",
      channel: "storefront",
      environment: "test",
      recordLocator: SUPPLIER_RECORD,
      supplier: AMADEUS_SUPPLIER,
      supplierOrderRef: null,
      amadeusOrderId: "eJzTd9f",
      customerId: null,
      customerEmail: null,
      customerFirstName: null,
      customerLastName: null,
      customerStatus: null,
      leadTravelerName: "TESTA SAMPLE",
      leadLastName: "SAMPLE",
      travelersCount: 1,
      tripType: "one_way",
      originIata: "CDG",
      destinationIata: "JFK",
      firstDepartureLocal: "2027-02-09T10:00:00",
      returnLocal: null,
      validatingCarrier: "AF",
      ticketingStatus: "pending",
      ticketingDeadlineAt: null,
      paymentStatus: "unpaid",
      currency: "EUR",
      totalAmount: "220.90",
      netAmount: "200.00",
      markupAmount: "20.90",
      lastSyncedAt: null,
      syncError: null,
      hasScheduleChange: false,
      tags: [],
      createdByStaffId: null,
      createdAt: at(-DAY),
      cancelledAt: null,
      sortKey: at(-DAY).toISOString(),
      supplyId,
    });
    const withAirline = "bkg_01JA4CG3S8W1Z4C7F0H3L6P9V1";
    const withoutAirline = "bkg_01JA4CG3S8W1Z4C7F0H3L6P9V2";
    const own = "bkg_01JA4CG3S8W1Z4C7F0H3L6P9V3";
    const service = sourcedServiceOver({
      listRows: [row(withAirline, VELEXIS_SUPPLY), row(withoutAirline, VELEXIS_SUPPLY), row(own, null)],
      tables: {
        bookings: [withAirline, withoutAirline, own].map((id) => ({
          id,
          recordLocator: SUPPLIER_RECORD,
          originSystemCode: "1A",
        })),
        booking_associated_records: [
          { bookingId: withAirline, ...supplierRecord },
          { bookingId: withAirline, ...airlineRecord },
          { bookingId: withoutAirline, ...supplierRecord },
          { bookingId: own, ...supplierRecord },
          { bookingId: own, ...airlineRecord },
        ],
      },
    });

    const page = await service.list({});

    expect(page.data.map((summary) => [summary.id, summary.recordLocator, summary.amadeusOrderId])).toEqual([
      [withAirline, AIRLINE_RECORD, null],
      [withoutAirline, null, null],
      [own, SUPPLIER_RECORD, "eJzTd9f"],
    ]);
  });

  // FIX-W85-CONSOLE (the owner's answer 2 of 2026-12-13): with `recordLocator` or `q` the list reads the candidate
  // sources first (the repository's `locatorSources`, in a transaction of its own), tells them with OBE-148's helper and
  // passes the Velexis ones to the list and the count; without either it reads none. The sources are no filter, so the
  // cursor's fingerprint is the filters' alone and a cursor pages as before.
  it("[FIX-W85-CONSOLE] list tells the sources only for recordLocator and q, and passes the Velexis ones to the list and the count", async () => {
    const OWN_SUPPLY = "sup_0123456789OWNSRC";
    const listRow = (id: string) => ({
      id,
      reference: "VXK7M2Q9",
      status: "confirmed",
      channel: "storefront",
      environment: "test",
      recordLocator: AIRLINE_RECORD,
      supplier: AMADEUS_SUPPLIER,
      supplierOrderRef: null,
      amadeusOrderId: null,
      customerId: null,
      customerEmail: null,
      customerFirstName: null,
      customerLastName: null,
      customerStatus: null,
      leadTravelerName: "TESTA SAMPLE",
      leadLastName: "SAMPLE",
      travelersCount: 1,
      tripType: "one_way",
      originIata: "CDG",
      destinationIata: "JFK",
      firstDepartureLocal: "2027-02-09T10:00:00",
      returnLocal: null,
      validatingCarrier: "AF",
      ticketingStatus: "pending",
      ticketingDeadlineAt: null,
      paymentStatus: "unpaid",
      currency: "EUR",
      totalAmount: "220.90",
      netAmount: "200.00",
      markupAmount: "20.90",
      lastSyncedAt: null,
      syncError: null,
      hasScheduleChange: false,
      tags: [],
      createdByStaffId: null,
      createdAt: at(-DAY),
      cancelledAt: null,
      sortKey: "2027-01-09T09:00:00.000000",
      supplyId: null,
    });
    const rows = [listRow("bkg_01JA4CG3S8W1Z4C7F0H3L6P9W1"), listRow("bkg_01JA4CG3S8W1Z4C7F0H3L6P9W2")];
    const candidates = [
      { supplier: AMADEUS_SUPPLIER, supplyId: VELEXIS_SUPPLY },
      { supplier: AMADEUS_SUPPLIER, supplyId: OWN_SUPPLY },
    ];
    const locatorSources = vi.fn((..._args: unknown[]) => Promise.resolve(candidates));
    const list = vi.fn((..._args: unknown[]) => Promise.resolve(rows));
    const count = vi.fn((..._args: unknown[]) => Promise.resolve(rows.length));
    const service = sourcedServiceOver({});
    Object.assign(service, { repository: { locatorSources, list, count } });
    const velexis = [{ supplier: AMADEUS_SUPPLIER, supplyId: VELEXIS_SUPPLY }];

    await service.list({ status: ["confirmed"] });
    expect(locatorSources).not.toHaveBeenCalled();
    expect(list.mock.lastCall?.[2]).toEqual([]);
    expect(count.mock.lastCall?.[3]).toEqual([]);

    for (const query of [{ recordLocator: SUPPLIER_RECORD }, { q: "L2P" }]) {
      locatorSources.mockClear();
      const page = await service.list({ ...query, limit: 1 });
      expect(locatorSources).toHaveBeenCalledOnce();
      expect(locatorSources.mock.lastCall?.slice(1)).toEqual(["test", filtersOf(query)]);
      expect(list.mock.lastCall?.[2]).toEqual(velexis);
      expect(count.mock.lastCall?.[2]).toEqual(filtersOf(query));
      expect(count.mock.lastCall?.[3]).toEqual(velexis);
      // The fingerprint is the filters' alone: the cursor decodes with it and pages on.
      const cursor = page.page.nextCursor ?? "";
      expect(
        decodeConsoleCursor(cursor, consoleListFingerprint("test", "-created", filtersOf(query)), "-created"),
      ).toEqual({ key: rows[0]?.sortKey, id: rows[0]?.id });
      const next = await service.list({ ...query, limit: 1, cursor });
      expect(list.mock.lastCall?.[1]).toMatchObject({ after: { key: rows[0]?.sortKey, id: rows[0]?.id } });
      expect(next.data).toHaveLength(1);
    }

    // No candidate with a supply id: the helper is not asked, the list matches every booking as before.
    locatorSources.mockResolvedValueOnce([]);
    await service.list({ q: "L2P" });
    expect(list.mock.lastCall?.[2]).toEqual([]);
  });
});
