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
import { ConsoleBookingsService } from "./console-bookings.service";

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
