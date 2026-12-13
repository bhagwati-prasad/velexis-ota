// The console booking actions (OBE-062): the rules of console.bookings.patch (card data, elements, read-only fields,
// the merges of travellers, contacts and remarks), the projection of an order's remarks and contacts on a booking, the
// differences a resync answers and the retrieve's answer, then ConsoleBookingActionsService over fakes: a refused patch
// reaches neither the database nor Amadeus, a stale If-Match makes no Amadeus call, a timed-out PATCH is followed by a
// resync before its 504 and e-mails nothing, and a `tags`/`metadata` patch with `notifyCustomer` sends nothing and
// warns (FIX-W28-NOTIFY); since OBE-063 the rules of console.bookings.issue (card data, `allowUnpaid`, an airline
// card's settlement, how the booking's payments pay it, the resync before the issuance, the answers of a failed
// issuance). Against PostgreSQL and the Amadeus stub: test/integration/console/bookings-actions.int.test.ts and
// issue-cancel.int.test.ts. Every number here is made up on the spot. Since OBE-137 the service reaches the source
// through the engine: over the Amadeus adapter around the fake client (the assertions as before), and over the fake
// source (test/supply/fake-adapter.ts) for the outcomes of Update order, Read order and Request ticketing and for the
// refusal of an operation whose capability the source lacks, before any call. Since OBE-152 a retrieve of a booking of a
// source Velexis supplies (OBE-148's helper over fake registry reads) is refused with `409 BOOKING_NOT_MODIFIABLE` and
// `not_supported` before any call, and a booking of the OTA's own source is read as before; a resync of such a booking
// passes none of the supplier's warnings on (OBE-152's review). Since FIX-W85-CONSOLE (the owner's answer 2 of
// 2026-12-13) the traveller's e-mails of a patch with `notifyCustomer` and of an issuance, through each of its three
// paths (the issuance, the resync before it, the read after an unknown outcome), name the helper's main locator for a
// booking of a source Velexis supplies (`velexisSource: true`, told after T1 or after the claim) and are as before for an
// own source; a platform that cannot be read releases the claim before anything is sent.
import { AppError } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { AmadeusAdapter } from "../supply/adapters/amadeus/amadeus.adapter";
import type { AmadeusClient } from "../supply/adapters/amadeus/amadeus.client";
import { AmadeusCallError } from "../supply/adapters/amadeus/error-mapper";
import type {
  BookingChildren,
  BookingRemarkRow,
  BookingRow,
  BookingsRepository,
} from "../bookings/bookings.repository";
import type { BookingSyncService } from "../bookings/booking-sync.service";
import type { BookingUpdatedEmails } from "../bookings/booking-updated-emails";
import type { CustomerBookingsService } from "../bookings/customer-bookings.service";
import type { CancellationService } from "../bookings/cancellation.service";
import type { BookingTravelerDocuments, OrderRecorder } from "../bookings/order-recorder";
import type { TicketingRepository } from "../bookings/ticketing.service";
import type { StaffContext } from "../common/auth/staff.guard";
import { Clock } from "../common/clock";
import { IdGenerator } from "../common/ids";
import type { PaymentsRepository } from "../payments/payments.repository";
import type { RequestTenant, TenantContext } from "../tenancy/tenant-context";
import type { TenantSchema } from "@velexis/db";
import type { TenantTx } from "../tenancy/tenant-tx";
import { SupplyEngine } from "../supply/engine";
import { UnknownSupplierError, type RegisteredAdapter } from "../supply/registry/supply-registry";
import { FakeAdapter, fakeOrder, fakeTicket } from "../../test/supply/fake-adapter";
import {
  canonicalJson,
  carriesCardData,
  ConsoleBookingActionsService,
  consoleOrderReplyOf,
  consoleSyncChanges,
  contactValuesOf,
  flightOfferRefsOf,
  issueAnswerOf,
  issuedBeforeIssue,
  issuePaymentOf,
  issueResyncAnswerOf,
  keptOrderDataOf,
  mergeContacts,
  mergeRemarks,
  mergeTraveler,
  NOTIFICATION_NOT_SENT_WARNING,
  orderRemarksOf,
  patchElementsOf,
  planRemarks,
  refuseAirlineCardIssue,
  refuseIssueRequest,
  refusePatchRequest,
  type ConsoleIssueRequest,
  type ConsolePatchRequest,
} from "./console-booking-actions.service";
import type { ConsoleBooking } from "./console-bookings.mapper";
import type { ConsoleBookingsRepository } from "./console-bookings.repository";
import type { ConsoleBookingsService } from "./console-bookings.service";
import type { ConsolePaymentsService } from "./console-payments.service";
import type { StaffActionsWriter } from "./staff-actions.writer";

type JsonObject = Record<string, unknown>;

/** The AppError a call throws (or fails the test). */
function errorOf(run: () => unknown): AppError {
  try {
    run();
  } catch (error) {
    if (error instanceof AppError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected an AppError");
}

async function rejectionOf(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected an AppError");
}

// Stripe's documented Visa test number.
const TEST_CARD = "4242424242424242";

describe("refusePatchRequest", () => {
  it("[OBE-062 AC1] refuses a creditCard form of payment, and a B2B wallet's virtual card, as consoleCardPayment", () => {
    const card = errorOf(() =>
      refusePatchRequest({
        formOfPayments: [{ other: { method: "CASH" } }, { creditCard: { brand: "VISA", number: TEST_CARD } }],
      } as ConsolePatchRequest),
    );
    const virtualCard = errorOf(() =>
      refusePatchRequest({
        formOfPayments: [{ b2bWallet: { virtualCreditCardDetails: { number: TEST_CARD } } }],
      } as unknown as ConsolePatchRequest),
    );

    for (const error of [card, virtualCard]) {
      expect([error.code, error.details]).toEqual(["FEATURE_DISABLED", { feature: "consoleCardPayment" }]);
      expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(TEST_CARD);
    }
    expect(carriesCardData([{ other: { method: "ACCOUNT" } }, { b2bWallet: { cardId: "1" } }])).toBe(false);
  });

  it("refuses the elements the MVP does not patch, the ticketing agreement's outputs and a body without an element", () => {
    const services = errorOf(() =>
      refusePatchRequest({ flightOffers: [{}], tickets: [{}] } as unknown as ConsolePatchRequest),
    );
    const readOnly = errorOf(() =>
      refusePatchRequest({ ticketingAgreement: { option: "CONFIRM", segmentIds: ["1"] } }),
    );
    const empty = errorOf(() => refusePatchRequest({ reason: "Nothing", notifyCustomer: true }));

    expect([services.code, services.details]).toEqual([
      "FEATURE_DISABLED",
      { feature: "consolePatchElements", elements: ["flightOffers", "tickets"] },
    ]);
    expect([readOnly.code, readOnly.fieldErrors]).toEqual([
      "VALIDATION_FAILED",
      [expect.objectContaining({ path: "/ticketingAgreement/segmentIds", code: "read_only" })],
    ]);
    expect(empty.code).toBe("VALIDATION_FAILED");
    expect(() => refusePatchRequest({ tags: [] })).not.toThrow();
    expect(patchElementsOf({ contacts: [{}], tags: ["vip"], ownerOfficeId: "NCE1A0950" })).toEqual({
      amadeus: ["contacts", "ownerOfficeId"],
      local: ["tags"],
      unsupported: [],
    });
  });
});

describe("the merges of a patch", () => {
  const standard = { purpose: "STANDARD", emailAddress: "old@example.com" };
  const invoice = { purpose: "INVOICE", emailAddress: "billing@example.com" };

  it("replaces the stored contact of each purpose sent and keeps the others, or sends the list as given", () => {
    const sent = [{ emailAddress: "new@example.com" }];

    expect(mergeContacts([standard, invoice], sent, true)).toEqual([
      { emailAddress: "new@example.com" },
      invoice,
    ]);
    expect(mergeContacts([invoice], sent, true)).toEqual([invoice, { emailAddress: "new@example.com" }]);
    expect(mergeContacts([standard, invoice], sent, false)).toEqual(sent);
  });

  it("adds the remarks sent to the stored ones without duplicates, keeps both lists and always the Velexis remark", () => {
    const stored = {
      general: [
        { subType: "GENERAL_MISCELLANEOUS", text: "VEGETARIAN MEAL PLEASE" },
        { subType: "BACKOFFICE", text: "VELEXIS VXK7M2Q9" },
      ],
      airline: [{ subType: "OTHER_SERVICE_INFORMATION", airlineCode: "IB", text: "UMNR" }],
    };

    const merged = mergeRemarks(
      stored,
      {
        general: [
          { subType: "GENERAL_MISCELLANEOUS", text: "vegetarian meal please" },
          { subType: "CONFIDENTIAL", text: "CALL FIRST" },
        ],
      },
      true,
      "VXK7M2Q9",
    );
    const replaced = mergeRemarks(
      stored,
      { general: [{ subType: "CONFIDENTIAL", text: "ONLY" }] },
      false,
      "VXK7M2Q9",
    );
    const fromNothing = mergeRemarks(undefined, { general: [] }, false, "VXK7M2Q9");

    expect(merged).toEqual({
      general: [...stored.general, { subType: "CONFIDENTIAL", text: "CALL FIRST" }],
      airline: stored.airline,
    });
    // The list sent replaces its kind; the airline remarks stay; the Velexis remark is kept.
    expect(replaced).toEqual({
      general: [
        { subType: "CONFIDENTIAL", text: "ONLY" },
        { subType: "BACKOFFICE", text: "VELEXIS VXK7M2Q9" },
      ],
      airline: stored.airline,
    });
    expect(fromNothing).toEqual({ general: [{ subType: "BACKOFFICE", text: "VELEXIS VXK7M2Q9" }] });
  });

  it("merges a traveller field by field: a document sent without a number keeps the stored one's", () => {
    const stored = {
      id: "1",
      name: { firstName: "TESTA", lastName: "SAMPLE" },
      dateOfBirth: "1988-04-12",
      documents: [
        { documentType: "PASSPORT", number: "PX1234567", expiryDate: "2030-01-01", issuanceCountry: "SE" },
        { documentType: "VISA", number: "V998877" },
      ],
    };

    const merged = mergeTraveler(
      stored,
      {
        id: "1",
        name: { lastName: "SAMPLE-JONES" },
        documents: [{ documentType: "PASSPORT", expiryDate: "2034-06-30" }],
      },
      true,
    );
    const asSent = mergeTraveler(stored, { id: "1", documents: [{ documentType: "IDENTITY_CARD" }] }, false);

    expect(merged.missing).toEqual([]);
    expect(merged.traveler).toEqual({
      id: "1",
      name: { firstName: "TESTA", lastName: "SAMPLE-JONES" },
      dateOfBirth: "1988-04-12",
      documents: [
        { documentType: "PASSPORT", number: "PX1234567", expiryDate: "2034-06-30", issuanceCountry: "SE" },
        { documentType: "VISA", number: "V998877" },
      ],
    });
    expect(asSent.missing).toEqual([{ index: 0 }]);
    expect(asSent.traveler).toEqual({ id: "1", documents: [] });
  });

  it("names the order's flight offers by id only", () => {
    const children = {
      segments: [{ amadeusFlightOfferId: "2" }, { amadeusFlightOfferId: "2" }],
    } as unknown as Pick<BookingChildren, "segments">;

    expect(flightOfferRefsOf({ flightOffers: [{ id: "1", price: {} }, { id: "3" }] }, children)).toEqual([
      { type: "flight-offer", id: "1" },
      { type: "flight-offer", id: "3" },
    ]);
    expect(flightOfferRefsOf({}, children)).toEqual([{ type: "flight-offer", id: "2" }]);
  });
});

describe("the projection of an order", () => {
  const row = (
    id: string,
    kind: string,
    subType: string,
    text: string,
    extra: Partial<BookingRemarkRow> = {},
  ) =>
    ({
      id,
      kind,
      subType,
      text,
      travelerIds: [],
      visibleToCustomer: false,
      createdByStaffId: null,
      createdAt: new Date(0),
      ...extra,
    }) as BookingRemarkRow;

  it("keeps the remarks the order has, adds the new ones, removes the others but never the Velexis remark", () => {
    const rows = [
      row("rmk_1", "general", "GENERAL_MISCELLANEOUS", "VEGETARIAN MEAL PLEASE", { visibleToCustomer: true }),
      row("rmk_2", "general", "BACKOFFICE", "VELEXIS VXK7M2Q9"),
      row("rmk_3", "general", "CONFIDENTIAL", "OLD NOTE"),
    ];
    const order = orderRemarksOf({
      general: [
        { subType: "GENERAL_MISCELLANEOUS", text: "Vegetarian meal please" },
        { subType: "QUALITY_CONTROL", text: "CHECKED" },
        { subType: "NOT_A_TYPE", text: "SKIPPED" },
      ],
      airline: [{ subType: "OTHER_SERVICE_INFORMATION", text: "UMNR", travelerIds: ["2"] }],
    });

    const plan = planRemarks(rows, order);

    expect(order.map((entry) => [entry.kind, entry.subType, entry.airlineCode])).toEqual([
      ["general", "GENERAL_MISCELLANEOUS", null],
      ["general", "QUALITY_CONTROL", null],
      ["airline", "OTHER_SERVICE_INFORMATION", "YY"],
    ]);
    expect(plan.insert.map((entry) => entry.text)).toEqual(["CHECKED", "UMNR"]);
    expect(plan.remove.map((entry) => entry.id)).toEqual(["rmk_3"]);
  });

  it("makes the first contact of the old primary's purpose with an e-mail the primary one", () => {
    const contacts = contactValuesOf(
      [
        { purpose: "INVOICE", emailAddress: "billing@example.com" },
        { purpose: "BOGUS", addresseeName: { firstName: "TESTA" }, phones: [{ number: "701234567" }] },
        { emailAddress: "new@example.com" },
      ],
      "STANDARD",
    );

    expect(contacts.map((contact) => [contact.purpose, contact.isPrimary, contact.email])).toEqual([
      ["INVOICE", false, "billing@example.com"],
      ["STANDARD", false, null],
      ["STANDARD", true, "new@example.com"],
    ]);
    expect(contacts[1]?.firstName).toBe("TESTA");
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe(canonicalJson({ a: [{ c: 3, d: 2 }], b: 1 }));
  });
});

describe("consoleOrderReplyOf", () => {
  it("[FIX-W33-OTA] [OBE-061] passes the answer through, card numbers cut to their last 4 and every dictionary with the key its schema requires", () => {
    const reply = consoleOrderReplyOf({
      data: {
        id: "eJzT",
        travelers: [{ documents: [{ number: "PX1234567" }] }],
        formOfPayments: [{ creditCard: { number: TEST_CARD, securityCode: "123" } }],
      },
      dictionaries: {
        locations: { MAD: { cityCode: "MAD" }, CDG: { cityCode: "PAR", countryCode: "FR" } },
        carriers: { IB: "IBERIA" },
        currencies: { EUR: "EURO" },
      },
      included: { bags: {} },
    });

    expect(reply).toEqual({
      data: {
        id: "eJzT",
        travelers: [{ documents: [{ number: "PX1234567" }] }],
        formOfPayments: [{ creditCard: { number: TEST_CARD.slice(-4) } }],
      },
      // `locations` and `currencies` keep every code, with the `key` of AmadeusLocationEntry and AmadeusCurrencyEntry
      // taken from their own first code (FIX-W33-OTA; they were left out before).
      dictionaries: {
        carriers: { IB: "IBERIA" },
        locations: { key: "MAD", MAD: { cityCode: "MAD" }, CDG: { cityCode: "PAR", countryCode: "FR" } },
        currencies: { key: "EUR", EUR: "EURO" },
      },
      included: { bags: {} },
    });
  });
});

describe("keptOrderDataOf", () => {
  it("cuts document and form of identification numbers to their last 4 and drops card data, leaving the input alone", () => {
    const data = {
      id: "eJzT",
      travelers: [{ id: "1", documents: [{ documentType: "PASSPORT", number: "PX1234567" }] }],
      formOfIdentifications: [{ identificationType: "PASSPORT", number: "XN0019390", travelerIds: ["1"] }],
      formOfPayments: [{ creditCard: { number: TEST_CARD, securityCode: "123" } }],
    };

    const kept = keptOrderDataOf(data);

    expect(kept).toEqual({
      id: "eJzT",
      travelers: [{ id: "1", documents: [{ documentType: "PASSPORT", number: "4567" }] }],
      formOfIdentifications: [{ identificationType: "PASSPORT", number: "9390", travelerIds: ["1"] }],
      formOfPayments: [{ creditCard: { number: TEST_CARD.slice(-4) } }],
    });
    expect(data.formOfIdentifications[0]?.number).toBe("XN0019390");
    expect(keptOrderDataOf({ id: "eJzT" })).toEqual({ id: "eJzT" });
  });
});

describe("consoleSyncChanges", () => {
  const view = (overrides: JsonObject): ConsoleBooking =>
    ({
      status: "confirmed",
      ticketing: { status: "pending" },
      tickets: [],
      itineraries: [
        {
          segments: [
            {
              id: "3",
              flightOfferId: "2",
              flightNumber: "IB3436",
              status: "CONFIRMED",
              isFlown: false,
              departure: { at: "2027-01-15T07:15:00" },
              arrival: { at: "2027-01-15T09:15:00" },
            },
          ],
        },
      ],
      recordLocators: [{ reference: "QX8P4L", originSystemCode: "GDS" }],
      contacts: [{ id: "bco_1", purpose: "STANDARD", isPrimary: true, emailAddress: "old@example.com" }],
      remarks: [],
      ticketingAgreement: null,
      automatedProcess: [],
      formOfPayments: [],
      queuingOfficeId: "NCE1A0950",
      ownerOfficeId: "NCE1A0950",
      ...overrides,
    }) as unknown as ConsoleBooking;

  it("lists what changed as JSON pointers into the booking, and nothing for an unchanged booking", () => {
    const before = view({});
    const after = view({
      status: "ticketed",
      ticketing: { status: "issued" },
      tickets: [
        { documentType: "ETICKET", documentNumber: "000-0000000001", status: "ISSUED", travelerId: "1" },
      ],
      itineraries: [
        {
          segments: [
            {
              id: "3",
              flightOfferId: "2",
              flightNumber: "IB3436",
              status: "CONFIRMED",
              isFlown: false,
              departure: { at: "2027-01-15T08:05:00" },
              arrival: { at: "2027-01-15T09:15:00" },
            },
          ],
        },
      ],
      contacts: [{ id: "bco_2", purpose: "STANDARD", isPrimary: true, emailAddress: "old@example.com" }],
    });

    expect(consoleSyncChanges(before, before)).toEqual([]);
    expect(consoleSyncChanges(before, after)).toEqual([
      { path: "/status", label: "Booking status", before: "confirmed", after: "ticketed" },
      { path: "/ticketing/status", label: "Ticketing status", before: "pending", after: "issued" },
      {
        path: "/tickets/0",
        label: "Ticket 000-0000000001",
        before: null,
        after: {
          documentType: "ETICKET",
          documentNumber: "000-0000000001",
          status: "ISSUED",
          travelerId: "1",
        },
      },
      {
        path: "/itineraries/0/segments/0/departure/at",
        label: "IB3436 departure time",
        before: "2027-01-15T07:15:00",
        after: "2027-01-15T08:05:00",
      },
    ]);
  });
});

// ---- The service over fakes -----------------------------------------------------------------------------------------

const TENANT: RequestTenant = {
  tenantId: "ten_01JA2Z9W5K7Q3M8N4P6R2T0V1A",
  key: "alpha",
  schemaName: "tenant_alpha" as TenantSchema,
  environment: "test",
  caller: { type: "service", id: "service" },
  actor: { type: "staff", id: "stf_01JA2Z9W5K7Q3M8N4P6R2T0V1D" },
  requestId: "req-console-actions-1",
} as unknown as RequestTenant;

const BOOKING = {
  id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  environment: "test",
  reference: "VXK7M2Q9",
  status: "confirmed",
  supplier: "amadeus",
  supplierOrderRef: null,
  amadeusOrderId: "eJzTd9f",
  ownerOfficeId: "NCE1A0950",
  queuingOfficeId: "NCE1A0950",
  lastTicketingDate: null,
  metadata: {},
  version: 3,
} as unknown as BookingRow;

/** The engine over one adapter, with no supplier connection (OBE-137). */
function engineOf(adapter: RegisteredAdapter): SupplyEngine {
  return new SupplyEngine(
    {
      sources: () => Promise.resolve({ sources: [], notOn: [] }),
      adapter: (supplier: string) => {
        if (supplier !== adapter.supplier) {
          throw new UnknownSupplierError(supplier);
        }
        return adapter;
      },
    },
    [],
    { info: vi.fn(), warn: vi.fn(), error: vi.fn(), setContext: vi.fn() } as unknown as PinoLogger,
  );
}

/**
 * The service over fakes: one booking, an Amadeus client that answers `patch` as told, and recorded calls. The engine
 * routes to the Amadeus adapter around that client, or to `adapter` when given (OBE-137).
 */
function setup(
  patch: () => Promise<unknown> = () => Promise.resolve({ body: {}, call: {} }),
  adapter?: RegisteredAdapter,
  booking: BookingRow = BOOKING,
) {
  const transactions: string[] = [];
  const amadeus = { patchFlightOrder: vi.fn(patch), getFlightOrder: vi.fn(), issueFlightOrder: vi.fn() };
  const refresh = vi.fn(() => Promise.resolve({ kind: "not_found" as const }));
  const emails = { send: vi.fn(() => Promise.resolve({ updated: true, notice: false })) };
  const consoleGet = vi.fn(() =>
    Promise.resolve({ id: BOOKING.id, warnings: [] } as unknown as ConsoleBooking),
  );
  const service = new ConsoleBookingActionsService(
    {
      run: (work: (trx: unknown) => Promise<unknown>) => {
        transactions.push("run");
        return work({});
      },
    } as unknown as TenantTx,
    {
      booking: () => Promise.resolve(booking),
      bookingDetails: () => Promise.resolve({ orderSnapshot: { flightOffers: [{ id: "2" }] } }),
      children: () =>
        Promise.resolve({
          travelers: [],
          contacts: [],
          segments: [],
          tickets: [],
          remarks: [],
          associatedRecords: [],
        }),
      updateBooking: vi.fn(() => Promise.resolve()),
    } as unknown as BookingsRepository,
    {
      details: () => Promise.resolve({ tags: [], ticketingAgreement: null }),
    } as unknown as ConsoleBookingsRepository,
    {} as BookingTravelerDocuments,
    { refresh } as unknown as CustomerBookingsService,
    { get: consoleGet } as unknown as ConsoleBookingsService,
    engineOf(adapter ?? new AmadeusAdapter(amadeus as unknown as AmadeusClient)),
    { record: vi.fn() } as unknown as StaffActionsWriter,
    { require: () => TENANT, requestId: () => TENANT.requestId } as unknown as TenantContext,
    { get: () => undefined } as unknown as StaffContext,
    new IdGenerator(new Clock()),
    new Clock(),
    { info: vi.fn(), warn: vi.fn() } as unknown as PinoLogger,
    {} as BookingSyncService,
    emails as unknown as BookingUpdatedEmails,
    {} as TicketingRepository,
    {} as OrderRecorder,
    {} as PaymentsRepository,
    {} as ConsolePaymentsService,
    {} as CancellationService,
  );
  return { service, amadeus, refresh, transactions, emails };
}

describe("ConsoleBookingActionsService.retrieve", () => {
  it("answers a client error the operation does not document as 502 SUPPLIER_ERROR, and those it documents as mapped", async () => {
    const { service, amadeus } = setup();
    amadeus.getFlightOrder
      .mockRejectedValueOnce(new AppError("OFFICE_NOT_ALLOWED"))
      .mockRejectedValueOnce(new AppError("SUPPLIER_TIMEOUT"));

    const office = await rejectionOf(service.retrieve(BOOKING.id, {}));
    const timeout = await rejectionOf(service.retrieve(BOOKING.id, {}));

    expect([office.code, office.cause]).toEqual(["SUPPLIER_ERROR", expect.any(AppError)]);
    expect(timeout.code).toBe("SUPPLIER_TIMEOUT");
  });
});

describe("ConsoleBookingActionsService.retrieve and resync of a source Velexis supplies [OBE-152]", () => {
  const SUPPLY_ID = "sup_0123456789ABCDEF";
  const booking = { ...BOOKING, supplyId: SUPPLY_ID } as unknown as BookingRow;

  /** The service over a booking with a supply id, the registry reads telling its source as `credentialSource`'s. */
  function sourced(credentialSource: "velexis" | "tenant") {
    const fixture = setup(undefined, undefined, booking);
    const reads = {
      supplySourceOfId: vi.fn(() => Promise.resolve({ supplySourceId: "src_1" })),
      supplySource: vi.fn(() =>
        Promise.resolve({
          environment: "test",
          supplier: "amadeus",
          credentialSource,
          tenantId: credentialSource === "velexis" ? null : TENANT.tenantId,
        }),
      ),
    };
    Object.assign(fixture.service, { platform: reads });
    return { ...fixture, reads };
  }

  it("[OBE-152 AC2] refuses the booking with 409 BOOKING_NOT_MODIFIABLE and not_supported, before any call", async () => {
    const { service, amadeus, reads } = sourced("velexis");

    const error = await rejectionOf(service.retrieve(BOOKING.id, {}));

    expect([error.code, error.details]).toEqual(["BOOKING_NOT_MODIFIABLE", { reason: "not_supported" }]);
    expect(error.message).not.toMatch(/amadeus/i);
    expect(reads.supplySourceOfId).toHaveBeenCalledWith(SUPPLY_ID);
    expect(amadeus.getFlightOrder).not.toHaveBeenCalled();
  });

  it("[OBE-152 AC3] reads an own source's order as before", async () => {
    const { service, amadeus } = sourced("tenant");
    amadeus.getFlightOrder.mockRejectedValueOnce(new AppError("SUPPLIER_TIMEOUT"));

    const error = await rejectionOf(service.retrieve(BOOKING.id, {}));

    expect(error.code).toBe("SUPPLIER_TIMEOUT");
    expect(amadeus.getFlightOrder).toHaveBeenCalledOnce();
  });

  /** A resync whose refresh answers the supplier's warning, its record step left out (OBE-152's review). */
  async function resynced(credentialSource: "velexis" | "tenant") {
    const { service, reads } = sourced(credentialSource);
    const warning = { code: 4242, title: "SUPPLIER NOTICE", detail: "Made up on the spot." };
    const refresh = vi.fn(() => Promise.resolve({ kind: "refreshed" as const, warnings: [warning] }));
    // The console view before and after: as little as the resync's comparison reads.
    const view = {
      id: BOOKING.id,
      status: "confirmed",
      ticketing: { status: "pending" },
      tickets: [],
      itineraries: [],
      recordLocators: [],
      contacts: [],
      remarks: [],
      warnings: [],
      supplierSync: { status: "synced" },
    } as unknown as ConsoleBooking;
    Object.assign(service, {
      sync: { refresh },
      recordResync: vi.fn(() => Promise.resolve()),
      consoleBookings: { get: vi.fn(() => Promise.resolve(view)) },
    });
    const result = await service.resync(BOOKING.id, {});
    return { result, refresh, reads, warning };
  }

  it("[OBE-152 AC1] a resync passes none of the supplier's warnings on; an own source's are passed on as before", async () => {
    const velexis = await resynced("velexis");
    const own = await resynced("tenant");

    expect(velexis.refresh).toHaveBeenCalledOnce();
    expect(velexis.reads.supplySourceOfId).toHaveBeenCalledWith(SUPPLY_ID);
    expect(velexis.result.booking.warnings).toEqual([]);
    expect(velexis.result.booking.syncStatus).toBe("refreshed");
    expect(own.result.booking.warnings).toEqual([own.warning]);
  });
});

describe("ConsoleBookingActionsService.patch", () => {
  it("[OBE-062 AC1] refuses a creditCard before it opens a transaction or calls Amadeus", async () => {
    const { service, amadeus, transactions } = setup();

    const error = await rejectionOf(
      service.patch(BOOKING.id, '"3"', {
        formOfPayments: [{ creditCard: { brand: "VISA", number: TEST_CARD } }],
      } as ConsolePatchRequest),
    );

    expect(error.code).toBe("FEATURE_DISABLED");
    expect(transactions).toEqual([]);
    expect(amadeus.patchFlightOrder).not.toHaveBeenCalled();
  });

  it("[OBE-062 AC1] answers 412 for a stale If-Match without calling Amadeus", async () => {
    const { service, amadeus } = setup();

    const error = await rejectionOf(
      service.patch(BOOKING.id, '"2"', { contacts: [{ emailAddress: "new@example.com" }] }),
    );

    expect(error.code).toBe("PRECONDITION_FAILED");
    expect(amadeus.patchFlightOrder).not.toHaveBeenCalled();
  });

  it("resyncs after a timed-out PATCH, without the throttle, then answers the 504", async () => {
    const { service, amadeus, refresh } = setup(() => Promise.reject(new AppError("SUPPLIER_TIMEOUT")));

    const error = await rejectionOf(
      service.patch(BOOKING.id, 'W/"3"', { contacts: [{ emailAddress: "new@example.com" }] }),
    );

    expect(error.code).toBe("SUPPLIER_TIMEOUT");
    expect(amadeus.patchFlightOrder).toHaveBeenCalledOnce();
    const sent = amadeus.patchFlightOrder.mock.calls[0] as unknown as [
      unknown,
      { body: { data: JsonObject } },
    ];
    expect(sent[1].body.data).toEqual({
      type: "flight-order",
      id: "eJzTd9f",
      flightOffers: [{ type: "flight-offer", id: "2" }],
      contacts: [{ emailAddress: "new@example.com" }],
    });
    expect(refresh).toHaveBeenCalledWith(TENANT, BOOKING.id, "console.bookings.patch", {}, { throttleMs: 0 });
  });

  it("[FIX-W28-NOTIFY AC1] e-mails nothing after a timed-out PATCH, even with notifyCustomer", async () => {
    const { service, emails } = setup(() => Promise.reject(new AppError("SUPPLIER_TIMEOUT")));

    const error = await rejectionOf(
      service.patch(BOOKING.id, '"3"', {
        contacts: [{ emailAddress: "new@example.com" }],
        notifyCustomer: true,
      }),
    );

    expect(error.code).toBe("SUPPLIER_TIMEOUT");
    expect(emails.send).not.toHaveBeenCalled();
  });

  it("[FIX-W28-NOTIFY AC1] sends nothing for a tags patch with notifyCustomer, and says so in a warning", async () => {
    const { service, emails, amadeus } = setup();

    const booking = await service.patch(BOOKING.id, '"3"', { tags: ["vip"], notifyCustomer: true });
    const quiet = await service.patch(BOOKING.id, '"3"', { tags: ["vip"] });

    expect(amadeus.patchFlightOrder).not.toHaveBeenCalled();
    expect(emails.send).not.toHaveBeenCalled();
    expect(booking.warnings).toEqual([NOTIFICATION_NOT_SENT_WARNING]);
    expect(quiet.warnings).toEqual([]);
  });
});

describe("console.bookings.issue's rules (OBE-063)", () => {
  it("[OBE-063 AC2] refuses card data, and allowUnpaid but to an owner or an admin (a console key has no role)", () => {
    expect(
      errorOf(() =>
        refuseIssueRequest(
          { formOfPayments: [{ creditCard: { brand: "VISA", number: TEST_CARD } }] },
          "owner",
        ),
      ),
    ).toMatchObject({ code: "FEATURE_DISABLED", details: { feature: "consoleCardPayment" } });
    for (const role of ["agent", "finance", "viewer", undefined] as const) {
      expect(errorOf(() => refuseIssueRequest({ allowUnpaid: true }, role))).toMatchObject({
        code: "FORBIDDEN",
        details: { option: "allowUnpaid", allowedRoles: ["owner", "admin"], role: role ?? null },
      });
    }
    for (const role of ["owner", "admin"] as const) {
      expect(() => refuseIssueRequest({ allowUnpaid: true }, role)).not.toThrow();
    }
    expect(() => refuseIssueRequest({ allowUnpaid: false }, "agent")).not.toThrow();
  });

  it("issues an airline-card booking with `other` CASH or ACCOUNT only", () => {
    const cash = { other: { method: "CASH", flightOfferIds: ["1"] } };
    expect(() => refuseAirlineCardIssue([cash, { other: { method: "ACCOUNT" } }])).not.toThrow();
    expect(errorOf(() => refuseAirlineCardIssue(undefined)).fieldErrors).toEqual([
      expect.objectContaining({ path: "/formOfPayments", code: "required" }),
    ]);
    expect(
      errorOf(() =>
        refuseAirlineCardIssue([
          cash,
          { other: { method: "CHECK" } },
          { b2bWallet: { cardId: "1" } },
          { ...cash, b2bWallet: { cardId: "1" } },
        ]),
      ).fieldErrors?.map((error) => error.path),
    ).toEqual(["/formOfPayments/1", "/formOfPayments/2", "/formOfPayments/3"]);
  });

  it("[OBE-063 AC1] captures an authorised Stripe payment first, needs none for a console booking, and else allowUnpaid", () => {
    const pay = (status: string, provider = "stripe") => ({
      id: `pay_${status}`,
      provider,
      status,
      providerPaymentId: provider === "stripe" ? "pi_1" : null,
    });
    expect(
      issuePaymentOf({ channel: "storefront", payments: [pay("authorized")], capturePayment: true }),
    ).toEqual({ kind: "capture", paymentId: "pay_authorized" });
    expect(
      issuePaymentOf({ channel: "storefront", payments: [pay("authorized")], capturePayment: false }),
    ).toEqual({ kind: "unpaid" });
    expect(
      issuePaymentOf({
        channel: "storefront",
        payments: [pay("failed"), pay("captured")],
        capturePayment: true,
      }),
    ).toEqual({ kind: "paid" });
    expect(
      issuePaymentOf({
        channel: "storefront",
        payments: [pay("processing", "airline")],
        capturePayment: true,
      }),
    ).toEqual({ kind: "unpaid" });
    expect(issuePaymentOf({ channel: "storefront", payments: [], capturePayment: true })).toEqual({
      kind: "unpaid",
    });
    for (const channel of ["console", "import"]) {
      expect(issuePaymentOf({ channel, payments: [], capturePayment: true })).toEqual({
        kind: "not_applicable",
      });
    }
  });

  it("answers a failed issuance in the operation's codes", () => {
    for (const code of [
      "TICKETING_FAILED",
      "SUPPLIER_REJECTED",
      "VERSION_CONFLICT",
      "SUPPLIER_TIMEOUT",
    ] as const) {
      expect((issueAnswerOf(new AppError(code)) as AppError).code).toBe(code);
    }
    expect((issueAnswerOf(new AppError("TRAVELER_DATA_INVALID")) as AppError).code).toBe("SUPPLIER_REJECTED");
    expect((issueAnswerOf(new AppError("OFFICE_NOT_ALLOWED")) as AppError).code).toBe("SUPPLIER_ERROR");
  });

  it("records the tickets the resync before an issuance finds instead of issuing again (OADR-0008 point 4)", () => {
    expect(issuedBeforeIssue("confirmed", "full")).toBe(true);
    expect(issuedBeforeIssue("confirmed", "partial")).toBe(true);
    expect(issuedBeforeIssue("confirmed", "none")).toBe(false);
    // A partially ticketed booking's own tickets are no reason to skip the issuance of the others.
    expect(issuedBeforeIssue("partially_ticketed", "partial")).toBe(false);
    expect(issuedBeforeIssue("partially_ticketed", "full")).toBe(true);
  });

  it("answers a failed resync before an issuance without a 504: nothing was sent for issuance", () => {
    const amadeus404 = new AppError("SUPPLIER_ERROR", {
      cause: new AmadeusCallError("getFlightOrder", { kind: "http", status: 404, issues: [] }),
    });
    // The engine's Read order tells an order the source no longer has as `not_found` (OBE-137).
    expect((issueResyncAnswerOf(amadeus404, "not_found") as AppError).code).toBe("SUPPLIER_REJECTED");
    expect((issueResyncAnswerOf(new AppError("SUPPLIER_TIMEOUT")) as AppError).code).toBe(
      "SUPPLIER_UNAVAILABLE",
    );
    for (const code of ["SUPPLIER_UNAVAILABLE", "SUPPLIER_ERROR", "RATE_LIMITED"] as const) {
      expect((issueResyncAnswerOf(new AppError(code)) as AppError).code).toBe(code);
    }
    expect((issueResyncAnswerOf(new AppError("OFFICE_NOT_ALLOWED")) as AppError).code).toBe("SUPPLIER_ERROR");
  });
});

// ---- The source through the engine (OBE-137) -------------------------------------------------------------------------

describe("ConsoleBookingActionsService through the engine, with the fake source [OBE-137]", () => {
  /** A fake source that answers for the booking's supplier, with its declaration changed by `capabilities`. */
  const fakeAmadeus = (capabilities: { readonly updateOrder?: boolean } = {}) =>
    new FakeAdapter({ supplier: "amadeus", capabilities });

  it("refuses a patch, before any call, when the source does not declare Update order", async () => {
    const fake = fakeAmadeus({ updateOrder: false });
    const { service, refresh } = setup(undefined, fake);

    const error = await rejectionOf(
      service.patch(BOOKING.id, '"3"', { contacts: [{ emailAddress: "new@example.com" }] }),
    );

    expect([error.status, error.code, error.details]).toEqual([
      409,
      "BOOKING_NOT_MODIFIABLE",
      { reason: "no_amadeus_order" },
    ]);
    expect(fake.calls).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("refuses a retrieve, a patch and a resync, before any call, when no source answers for the booking's supplier", async () => {
    const fake = new FakeAdapter();
    const { service } = setup(undefined, fake);

    const retrieve = await rejectionOf(service.retrieve(BOOKING.id, {}));
    const patch = await rejectionOf(
      service.patch(BOOKING.id, '"3"', { contacts: [{ emailAddress: "new@example.com" }] }),
    );
    const resync = await rejectionOf(service.resync(BOOKING.id, {}));

    for (const error of [retrieve, patch, resync]) {
      expect([error.code, error.details]).toEqual(["BOOKING_NOT_MODIFIABLE", { reason: "no_amadeus_order" }]);
    }
    expect(fake.calls).toEqual([]);
  });

  it("sends the patch as Update order's `elements` change and answers each failed outcome in the operation's codes", async () => {
    const fake = fakeAmadeus().scriptUpdateOrder(
      { outcome: "refused" },
      { outcome: "version_conflict" },
      { outcome: "not_sent" },
    );
    const { service, refresh } = setup(undefined, fake);
    const patch = () =>
      rejectionOf(service.patch(BOOKING.id, '"3"', { contacts: [{ emailAddress: "new@example.com" }] }));

    const codes = [(await patch()).code, (await patch()).code, (await patch()).code];

    expect(codes).toEqual(["SUPPLIER_REJECTED", "VERSION_CONFLICT", "SUPPLIER_UNAVAILABLE"]);
    const [sent] = fake.callsOf("updateOrder.update");
    expect(sent?.query).toMatchObject({
      supplierOrderRef: "eJzTd9f",
      ownerOfficeId: "NCE1A0950",
      queuingOfficeId: "NCE1A0950",
      reference: "VXK7M2Q9",
      change: { kind: "elements", elements: { contacts: [{ emailAddress: "new@example.com" }] } },
    });
    // Neither a refusal, nor a conflict, nor a call that never left changed anything at the source: no resync.
    expect(refresh).not.toHaveBeenCalled();
  });

  it("resyncs after an unknown Update order (a timeout, an answer it cannot read) before it answers", async () => {
    const fake = fakeAmadeus().scriptUpdateOrder(
      { outcome: "unknown" },
      { outcome: "unknown", unreadable: true },
    );
    const { service, refresh, emails } = setup(undefined, fake);
    const patch = () =>
      rejectionOf(
        service.patch(BOOKING.id, '"3"', {
          contacts: [{ emailAddress: "new@example.com" }],
          notifyCustomer: true,
        }),
      );

    const timeout = await patch();
    const unreadable = await patch();

    expect([timeout.code, unreadable.code]).toEqual(["SUPPLIER_TIMEOUT", "SUPPLIER_ERROR"]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledWith(TENANT, BOOKING.id, "console.bookings.patch", {}, { throttleMs: 0 });
    expect(emails.send).not.toHaveBeenCalled();
  });

  it("answers a retrieve of an order the source no longer has with 404, and an answer without the source's reply with 502", async () => {
    const fake = fakeAmadeus().scriptReadOrder({ outcome: "not_found" }, { outcome: "order" });
    const { service } = setup(undefined, fake);

    const gone = await rejectionOf(service.retrieve(BOOKING.id, {}));
    const bare = await rejectionOf(service.retrieve(BOOKING.id, {}));

    expect([gone.status, gone.code]).toEqual([404, "NOT_FOUND"]);
    expect(bare.code).toBe("SUPPLIER_ERROR");
    expect(fake.callsOf("readOrder.read").map((call) => call.query)).toEqual([
      expect.objectContaining({ supplierOrderRef: "eJzTd9f", ownerOfficeId: "NCE1A0950", verbatim: true }),
      expect.objectContaining({ supplierOrderRef: "eJzTd9f", verbatim: true }),
    ]);
  });
});

describe("ConsoleBookingActionsService.issue through the engine, with the fake source [OBE-137]", () => {
  const NOW = new Date("2027-01-10T09:00:00.000Z");
  const ROW = {
    id: BOOKING.id,
    environment: "test",
    supplier: "amadeus",
    supplierOrderRef: null,
    amadeusOrderId: "eJzTd9f",
    reference: "VXK7M2Q9",
    status: "confirmed",
    ownerOfficeId: "NCE1A0950",
    queuingOfficeId: "NCE1A0950",
    ticketingStatus: "pending",
    ticketingAttempts: 0,
    ticketingLastAttemptAt: null,
    ticketingNextAttemptAt: null,
    issuedAt: null,
    version: 3,
    paidByAirlineCard: false,
    cancellationClaimedAt: null,
    cancellationUndecided: false,
  };

  /** The service over fakes for an issuance: the booking locked, claimed, and fenced by the claim. */
  function issueSetup(adapter: RegisteredAdapter, options: { readonly accepted?: boolean } = {}) {
    let claimed = false;
    const lock = vi.fn(() => {
      const row = claimed ? { ...ROW, ticketingStatus: "in_progress", ticketingLastAttemptAt: NOW } : ROW;
      claimed = true;
      return Promise.resolve(row);
    });
    const query = {
      select: () => query,
      where: () => query,
      limit: () => query,
      executeTakeFirst: () => Promise.resolve(options.accepted === true ? { id: "evt_1" } : undefined),
    };
    const trx = { selectFrom: () => query };
    const updateBooking = vi.fn(() => Promise.resolve());
    const event = vi.fn(() => Promise.resolve());
    const ticketRows = vi.fn(() => []);
    const record = vi.fn(() => Promise.resolve());
    const consoleGet = vi.fn(() =>
      Promise.resolve({ id: BOOKING.id, warnings: [] } as unknown as ConsoleBooking),
    );
    const service = new ConsoleBookingActionsService(
      { run: (work: (trx: unknown) => Promise<unknown>) => work(trx) } as unknown as TenantTx,
      {
        booking: () => Promise.resolve({ ...BOOKING, channel: "console" }),
        bookingDetails: () => Promise.resolve({ orderSnapshot: { flightOffers: [{ id: "1" }] } }),
        children: () => Promise.resolve({ travelers: [], contacts: [], segments: [], tickets: [] }),
        paymentIdsOf: () => Promise.resolve([]),
        travelerIds: () => Promise.resolve(new Map()),
        insertTickets: vi.fn(() => Promise.resolve()),
        updateBooking,
      } as unknown as BookingsRepository,
      {} as ConsoleBookingsRepository,
      {} as BookingTravelerDocuments,
      {} as CustomerBookingsService,
      { get: consoleGet } as unknown as ConsoleBookingsService,
      engineOf(adapter),
      { record } as unknown as StaffActionsWriter,
      { require: () => TENANT, requestId: () => TENANT.requestId } as unknown as TenantContext,
      { get: () => undefined } as unknown as StaffContext,
      new IdGenerator(new Clock()),
      { now: () => NOW } as unknown as Clock,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
      {} as BookingSyncService,
      {} as BookingUpdatedEmails,
      { lock } as unknown as TicketingRepository,
      { event, ticketRows } as unknown as OrderRecorder,
      {} as PaymentsRepository,
      {} as ConsolePaymentsService,
      {} as CancellationService,
    );
    return { service, updateBooking, event, ticketRows, record, consoleGet };
  }

  it("refuses a staff issue of a booking whose ticketing request the source accepted, before any call", async () => {
    const fake = new FakeAdapter({ supplier: "amadeus" });
    const { service, updateBooking } = issueSetup(fake, { accepted: true });

    const error = await rejectionOf(service.issue(BOOKING.id, '"3"', {}));

    expect([error.status, error.code, error.details]).toEqual([
      409,
      "BOOKING_NOT_MODIFIABLE",
      { reason: "ticketing_in_progress" },
    ]);
    expect(fake.calls).toEqual([]);
    expect(updateBooking).not.toHaveBeenCalled();
  });

  it("refuses an issue, before any call, when no source answers for the booking's supplier", async () => {
    const fake = new FakeAdapter();
    const { service, updateBooking } = issueSetup(fake);

    const error = await rejectionOf(service.issue(BOOKING.id, '"3"', {}));

    expect([error.code, error.details]).toEqual(["BOOKING_NOT_MODIFIABLE", { reason: "no_amadeus_order" }]);
    expect(fake.calls).toEqual([]);
    expect(updateBooking).not.toHaveBeenCalled();
  });

  it("reads the order first, then requests ticketing with the source's default form of payment, and records the tickets", async () => {
    const fake = new FakeAdapter({ supplier: "amadeus" });
    const { service, ticketRows, event, consoleGet } = issueSetup(fake);

    await service.issue(BOOKING.id, '"3"', {});

    expect(fake.calls.map((call) => call.action)).toEqual(["readOrder.read", "requestTicketing.request"]);
    const [request] = fake.callsOf("requestTicketing.request");
    expect(request?.query).toEqual({
      supplierOrderRef: "eJzTd9f",
      supplierOfferRefs: ["1"],
      ownerOfficeId: "NCE1A0950",
      queuingOfficeId: "NCE1A0950",
    });
    expect(ticketRows).toHaveBeenCalledOnce();
    expect(event).toHaveBeenCalledWith(
      expect.anything(),
      BOOKING.id,
      expect.objectContaining({ type: "booking.ticketed" }),
    );
    expect(consoleGet).toHaveBeenCalledOnce();
  });

  it("passes the request's forms of payment to Request ticketing", async () => {
    const fake = new FakeAdapter({ supplier: "amadeus" });
    const { service } = issueSetup(fake);
    const formOfPayments = [{ other: { method: "CASH", flightOfferIds: ["1"] } }];

    await service.issue(BOOKING.id, '"3"', { formOfPayments } as ConsoleIssueRequest);

    expect(fake.callsOf("requestTicketing.request")[0]?.query.formsOfPayment).toEqual(formOfPayments);
  });

  it("records an accepted request as the ticketing step's acceptance and answers the booking, with no ticket", async () => {
    const fake = new FakeAdapter({ supplier: "amadeus" }).scriptRequestTicketing({ outcome: "accepted" });
    const { service, updateBooking, event, ticketRows, record, consoleGet } = issueSetup(fake);

    await service.issue(BOOKING.id, '"3"', {});

    expect(updateBooking).toHaveBeenLastCalledWith(
      expect.anything(),
      BOOKING.id,
      expect.objectContaining({ ticketing_status: "pending", ticketing_next_attempt_at: null }),
    );
    expect(event).toHaveBeenCalledWith(
      expect.anything(),
      BOOKING.id,
      expect.objectContaining({ type: "booking.ticketing_accepted", visibleToCustomer: false }),
    );
    expect(ticketRows).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ after: expect.objectContaining({ accepted: true, tickets: 0 }) }),
    );
    expect(consoleGet).toHaveBeenCalledOnce();
  });

  it("releases the claim of a refused request with the refusal's code", async () => {
    const fake = new FakeAdapter({ supplier: "amadeus" }).scriptRequestTicketing({
      outcome: "rejected",
      error: new AppError("SUPPLIER_REJECTED"),
    });
    const { service, updateBooking } = issueSetup(fake);

    const error = await rejectionOf(service.issue(BOOKING.id, '"3"', {}));

    expect(error.code).toBe("SUPPLIER_REJECTED");
    expect(updateBooking).toHaveBeenLastCalledWith(
      expect.anything(),
      BOOKING.id,
      expect.objectContaining({ ticketing_status: "pending", ticketing_error_code: "SUPPLIER_REJECTED" }),
    );
  });

  it("reads the order back after an unknown request, never requests again, and releases a claim whose order holds no ticket", async () => {
    const fake = new FakeAdapter({ supplier: "amadeus" }).scriptRequestTicketing({ outcome: "unknown" });
    const { service, ticketRows, updateBooking } = issueSetup(fake);

    const error = await rejectionOf(service.issue(BOOKING.id, '"3"', {}));

    expect(error.code).toBe("SUPPLIER_TIMEOUT");
    expect(fake.calls.map((call) => call.action)).toEqual([
      "readOrder.read",
      "requestTicketing.request",
      "readOrder.read",
    ]);
    expect(ticketRows).not.toHaveBeenCalled();
    expect(updateBooking).toHaveBeenLastCalledWith(
      expect.anything(),
      BOOKING.id,
      expect.objectContaining({ ticketing_error_code: "SUPPLIER_TIMEOUT" }),
    );
  });

  it("releases the claim of an answer without a ticket at once: 502 TICKETING_FAILED, no read back (review of OBE-137)", async () => {
    const fake = new FakeAdapter({ supplier: "amadeus" }).scriptRequestTicketing({
      outcome: "unknown",
      error: new AppError("TICKETING_FAILED"),
      answered: true,
    });
    const { service, ticketRows, updateBooking } = issueSetup(fake);

    const error = await rejectionOf(service.issue(BOOKING.id, '"3"', {}));

    expect([error.code, error.message]).toEqual([
      "TICKETING_FAILED",
      "Flight Order Issue answered without a ticket.",
    ]);
    expect(fake.calls.map((call) => call.action)).toEqual(["readOrder.read", "requestTicketing.request"]);
    expect(ticketRows).not.toHaveBeenCalled();
    expect(updateBooking).toHaveBeenLastCalledWith(
      expect.anything(),
      BOOKING.id,
      expect.objectContaining({ ticketing_error_code: "TICKETING_FAILED" }),
    );
  });

  it("reads back an answered unknown request whose error is not the ticketless one (review of OBE-137)", async () => {
    const fake = new FakeAdapter({ supplier: "amadeus" }).scriptRequestTicketing({
      outcome: "unknown",
      error: new AppError("SUPPLIER_ERROR"),
      answered: true,
    });
    const { service, updateBooking } = issueSetup(fake);

    const error = await rejectionOf(service.issue(BOOKING.id, '"3"', {}));

    expect(error.code).toBe("SUPPLIER_ERROR");
    expect(fake.calls.map((call) => call.action)).toEqual([
      "readOrder.read",
      "requestTicketing.request",
      "readOrder.read",
    ]);
    expect(updateBooking).toHaveBeenLastCalledWith(
      expect.anything(),
      BOOKING.id,
      expect.objectContaining({ ticketing_error_code: "SUPPLIER_ERROR" }),
    );
  });

  it("records the tickets the read after an unknown request finds instead of issuing again", async () => {
    const placed = fakeOrder({ supplierOrderRef: "eJzTd9f" });
    const ticketed = { ...placed, tickets: placed.travelerIds.map((travelerId) => fakeTicket(travelerId)) };
    const fake = new FakeAdapter({ supplier: "amadeus" })
      .scriptReadOrder({ outcome: "order" }, { outcome: "order", order: ticketed })
      .scriptRequestTicketing({ outcome: "unknown", unreadable: true });
    const { service, ticketRows, event, consoleGet } = issueSetup(fake);

    await service.issue(BOOKING.id, '"3"', {});

    expect(fake.callsOf("requestTicketing.request")).toHaveLength(1);
    expect(ticketRows).toHaveBeenCalledWith(
      BOOKING.id,
      {
        tickets: ticketed.tickets.map(({ details, ...ticket }) => ({ ...ticket, raw: details })),
        offers: ticketed.offers,
      },
      expect.any(Map),
      NOW,
    );
    expect(event).toHaveBeenCalledWith(
      expect.anything(),
      BOOKING.id,
      expect.objectContaining({ type: "booking.ticketed" }),
    );
    expect(consoleGet).toHaveBeenCalledOnce();
  });

  it("answers a resync before the issuance that finds no order with 422, and requests nothing", async () => {
    const fake = new FakeAdapter({ supplier: "amadeus" }).scriptReadOrder({ outcome: "not_found" });
    const { service, updateBooking } = issueSetup(fake);

    const error = await rejectionOf(service.issue(BOOKING.id, '"3"', {}));

    expect(error.code).toBe("SUPPLIER_REJECTED");
    expect(fake.callsOf("requestTicketing.request")).toEqual([]);
    expect(updateBooking).toHaveBeenLastCalledWith(
      expect.anything(),
      BOOKING.id,
      expect.objectContaining({ ticketing_error_code: "NOT_FOUND" }),
    );
  });
});

// ---- FIX-W85-CONSOLE: the source of the traveller's e-mails ----------------------------------------------------------

describe("ConsoleBookingActionsService: the traveller's e-mails by the booking's source [FIX-W85-CONSOLE]", () => {
  const SUPPLY_ID = "sup_0123456789ABCDEF";
  const NOW = new Date("2027-01-10T09:00:00.000Z");

  /** The registry reads of OBE-148's helper: SUPPLY_ID is a source of `credentialSource`'s (fake reads, as OBE-152's). */
  function readsOf(credentialSource: "velexis" | "tenant") {
    return {
      supplySourceOfId: vi.fn(() => Promise.resolve({ supplySourceId: "src_1" })),
      supplySource: vi.fn(() =>
        Promise.resolve({
          environment: "test",
          supplier: "amadeus",
          credentialSource,
          tenantId: credentialSource === "velexis" ? null : TENANT.tenantId,
        }),
      ),
    };
  }

  /** The service over fakes for a patch that Update order applies, its record step's projection left out. */
  function patchSetup(booking: BookingRow, reads?: ReturnType<typeof readsOf>) {
    const send = vi.fn(() => Promise.resolve({ updated: true, notice: false, refused: [] }));
    const service = new ConsoleBookingActionsService(
      { run: (work: (trx: unknown) => Promise<unknown>) => work({}) } as unknown as TenantTx,
      {
        booking: () => Promise.resolve(booking),
        bookingDetails: () => Promise.resolve({ orderSnapshot: { flightOffers: [{ id: "2" }] } }),
        children: () =>
          Promise.resolve({
            travelers: [],
            contacts: [],
            segments: [],
            tickets: [],
            remarks: [],
            associatedRecords: [],
          }),
        updateBooking: vi.fn(() => Promise.resolve()),
        insertEvent: vi.fn(() => Promise.resolve()),
      } as unknown as BookingsRepository,
      {
        details: () => Promise.resolve({ tags: [], ticketingAgreement: null }),
      } as unknown as ConsoleBookingsRepository,
      {} as BookingTravelerDocuments,
      { refresh: vi.fn() } as unknown as CustomerBookingsService,
      {
        get: vi.fn(() => Promise.resolve({ id: BOOKING.id, warnings: [] } as unknown as ConsoleBooking)),
      } as unknown as ConsoleBookingsService,
      engineOf(new FakeAdapter({ supplier: "amadeus" })),
      { record: vi.fn() } as unknown as StaffActionsWriter,
      { require: () => TENANT, requestId: () => TENANT.requestId } as unknown as TenantContext,
      { get: () => undefined } as unknown as StaffContext,
      new IdGenerator(new Clock()),
      new Clock(),
      { info: vi.fn(), warn: vi.fn() } as unknown as PinoLogger,
      {} as BookingSyncService,
      { send } as unknown as BookingUpdatedEmails,
      {} as TicketingRepository,
      {} as OrderRecorder,
      {} as PaymentsRepository,
      {} as ConsolePaymentsService,
      {} as CancellationService,
    );
    // The record step's projection and the travellers' rows are the patch's own tests' (bookings-actions.int).
    Object.assign(service, {
      projectOrder: vi.fn(() => Promise.resolve({ values: {}, changed: ["contacts"] })),
      storeTravelers: vi.fn(() => Promise.resolve(undefined)),
      ...(reads === undefined ? {} : { platform: reads }),
    });
    return { service, send };
  }

  const patchBody = { contacts: [{ emailAddress: "new@example.com" }], notifyCustomer: true };

  it("[FIX-W85-CONSOLE] the patch's e-mail of a booking a Velexis source supplies names the helper's main locator; an own source's as before", async () => {
    const velexisReads = readsOf("velexis");
    const velexis = patchSetup({ ...BOOKING, supplyId: SUPPLY_ID } as unknown as BookingRow, velexisReads);
    const tenantSource = patchSetup(
      { ...BOOKING, supplyId: SUPPLY_ID } as unknown as BookingRow,
      readsOf("tenant"),
    );
    const own = patchSetup(BOOKING);

    for (const { service } of [velexis, tenantSource, own]) {
      await service.patch(BOOKING.id, '"3"', patchBody);
    }

    expect(velexisReads.supplySourceOfId).toHaveBeenCalledWith(SUPPLY_ID);
    expect(velexis.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ velexisSource: true }),
    );
    expect(tenantSource.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ velexisSource: false }),
    );
    expect(own.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ velexisSource: false }),
    );
  });

  it("[FIX-W85-CONSOLE] a patch without notifyCustomer asks the platform nothing and e-mails nothing", async () => {
    const reads = readsOf("velexis");
    const { service, send } = patchSetup({ ...BOOKING, supplyId: SUPPLY_ID } as unknown as BookingRow, reads);

    await service.patch(BOOKING.id, '"3"', { contacts: [{ emailAddress: "new@example.com" }] });

    expect(reads.supplySourceOfId).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  const ROW = {
    id: BOOKING.id,
    environment: "test",
    supplier: "amadeus",
    supplierOrderRef: null,
    amadeusOrderId: "eJzTd9f",
    reference: "VXK7M2Q9",
    status: "confirmed",
    ownerOfficeId: "NCE1A0950",
    queuingOfficeId: "NCE1A0950",
    ticketingStatus: "pending",
    ticketingAttempts: 0,
    ticketingLastAttemptAt: null,
    ticketingNextAttemptAt: null,
    issuedAt: null,
    version: 3,
    paidByAirlineCard: false,
    cancellationClaimedAt: null,
    cancellationUndecided: false,
  };

  /** The service over fakes for an issuance of `row` (as OBE-137's issue cases build it), with `reads` as its platform. */
  function issueSetup(adapter: RegisteredAdapter, row: Record<string, unknown>, reads?: unknown) {
    let claimed = false;
    const lock = vi.fn(() => {
      const locked = claimed ? { ...row, ticketingStatus: "in_progress", ticketingLastAttemptAt: NOW } : row;
      claimed = true;
      return Promise.resolve(locked);
    });
    const query = {
      select: () => query,
      where: () => query,
      limit: () => query,
      executeTakeFirst: () => Promise.resolve(undefined),
    };
    const trx = { selectFrom: () => query };
    const updateBooking = vi.fn(() => Promise.resolve());
    const event = vi.fn(() => Promise.resolve());
    const service = new ConsoleBookingActionsService(
      { run: (work: (trx: unknown) => Promise<unknown>) => work(trx) } as unknown as TenantTx,
      {
        booking: () => Promise.resolve({ ...BOOKING, channel: "console" }),
        bookingDetails: () => Promise.resolve({ orderSnapshot: { flightOffers: [{ id: "1" }] } }),
        children: () => Promise.resolve({ travelers: [], contacts: [], segments: [], tickets: [] }),
        paymentIdsOf: () => Promise.resolve([]),
        travelerIds: () => Promise.resolve(new Map()),
        insertTickets: vi.fn(() => Promise.resolve()),
        updateBooking,
      } as unknown as BookingsRepository,
      {} as ConsoleBookingsRepository,
      {} as BookingTravelerDocuments,
      {} as CustomerBookingsService,
      {
        get: vi.fn(() => Promise.resolve({ id: BOOKING.id, warnings: [] } as unknown as ConsoleBooking)),
      } as unknown as ConsoleBookingsService,
      engineOf(adapter),
      { record: vi.fn(() => Promise.resolve()) } as unknown as StaffActionsWriter,
      { require: () => TENANT, requestId: () => TENANT.requestId } as unknown as TenantContext,
      { get: () => undefined } as unknown as StaffContext,
      new IdGenerator(new Clock()),
      { now: () => NOW } as unknown as Clock,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
      {} as BookingSyncService,
      {} as BookingUpdatedEmails,
      { lock } as unknown as TicketingRepository,
      { event, ticketRows: vi.fn(() => []) } as unknown as OrderRecorder,
      {} as PaymentsRepository,
      {} as ConsolePaymentsService,
      {} as CancellationService,
    );
    if (reads !== undefined) {
      Object.assign(service, { platform: reads });
    }
    return { service, event, updateBooking };
  }

  /** An order whose every traveller holds a ticket. */
  const ticketed = () => {
    const placed = fakeOrder({ supplierOrderRef: "eJzTd9f" });
    return { ...placed, tickets: placed.travelerIds.map((travelerId) => fakeTicket(travelerId)) };
  };

  /** The three paths of `recordIssue`: the issuance, the resync before it, the read after an unknown outcome. */
  const PATHS: ReadonlyArray<readonly [string, () => RegisteredAdapter]> = [
    ["the issuance", () => new FakeAdapter({ supplier: "amadeus" })],
    [
      "the resync before it",
      () => new FakeAdapter({ supplier: "amadeus" }).scriptReadOrder({ outcome: "order", order: ticketed() }),
    ],
    [
      "the read after an unknown outcome",
      () =>
        new FakeAdapter({ supplier: "amadeus" })
          .scriptReadOrder({ outcome: "order" }, { outcome: "order", order: ticketed() })
          .scriptRequestTicketing({ outcome: "unknown", unreadable: true }),
    ],
  ];

  it("[FIX-W85-CONSOLE] the issue's ticketed e-mail of a booking a Velexis source supplies names the helper's main locator, through each of its three paths", async () => {
    for (const [path, adapter] of PATHS) {
      const reads = readsOf("velexis");
      const { service, event } = issueSetup(adapter(), { ...ROW, supplyId: SUPPLY_ID }, reads);

      await service.issue(BOOKING.id, '"3"', {});

      expect([path, reads.supplySourceOfId.mock.calls]).toEqual([path, [[SUPPLY_ID]]]);
      expect([path, event.mock.calls.length]).toEqual([path, 1]);
      expect(event).toHaveBeenCalledWith(
        expect.anything(),
        BOOKING.id,
        expect.objectContaining({ type: "booking.ticketed", velexisSource: true }),
      );
    }
  });

  it("[FIX-W85-CONSOLE] the issue's ticketed e-mail of an own source is as before, through each of its three paths", async () => {
    for (const [path, adapter] of PATHS) {
      for (const [row, reads] of [
        [ROW, undefined],
        [{ ...ROW, supplyId: SUPPLY_ID }, readsOf("tenant")],
      ] as const) {
        const { service, event } = issueSetup(adapter(), row, reads);

        await service.issue(BOOKING.id, '"3"', {});

        expect([path, event.mock.calls.length]).toEqual([path, 1]);
        expect(event).toHaveBeenCalledWith(
          expect.anything(),
          BOOKING.id,
          expect.objectContaining({ type: "booking.ticketed", velexisSource: false }),
        );
      }
    }
  });

  it("[FIX-W85-CONSOLE] releases the claim and sends nothing when the platform cannot tell the booking's source", async () => {
    const fake = new FakeAdapter({ supplier: "amadeus" });
    const reads = readsOf("velexis");
    reads.supplySourceOfId.mockRejectedValueOnce(new AppError("SERVICE_UNAVAILABLE"));
    const { service, event, updateBooking } = issueSetup(fake, { ...ROW, supplyId: SUPPLY_ID }, reads);

    const error = await rejectionOf(service.issue(BOOKING.id, '"3"', {}));

    expect(error.code).toBe("SERVICE_UNAVAILABLE");
    expect(fake.calls).toEqual([]);
    expect(updateBooking).toHaveBeenLastCalledWith(
      expect.anything(),
      BOOKING.id,
      expect.objectContaining({ ticketing_status: "pending", ticketing_error_code: "SERVICE_UNAVAILABLE" }),
    );
    expect(event).toHaveBeenCalledWith(
      expect.anything(),
      BOOKING.id,
      expect.objectContaining({ type: "booking.ticketing_failed", visibleToCustomer: false }),
    );
  });
});
