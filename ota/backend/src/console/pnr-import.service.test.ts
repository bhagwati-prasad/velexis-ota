// The pure rules of the console PNR lookup and import (OBE-064, pnr-import.service.ts): the office isolation of the
// shared Amadeus account (ADR-0012, OF-09 AC3), what the tenant's supplier log keeps of another office's order, the
// lookup's summary and booking link, the order an import takes, its status, net and selling amounts for the three
// pricing modes (OADR-0005 point 10) and its contact e-mail, and (with fakes) what the lookup and the import answer
// when Amadeus has no order for the record locator (lead decision (21f) of 2026-11-13). The orders are the Amadeus
// stub's synthetic fixture (test/builders/bookings.ts); the HTTP, database and Amadeus paths are in
// test/integration/console/pnr-import.int.test.ts.
import type { ConfigService } from "@nestjs/config";
import { isAppError } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { buildCreatedOrderBody } from "../../test/builders/bookings";
import type { AmadeusClient } from "../supply/adapters/amadeus/amadeus.client";
import type { ConnectionResolver } from "../supply/adapters/amadeus/connection-resolver";
import { mapAmadeusError } from "../supply/adapters/amadeus/error-mapper";
import { orderSegmentsOf } from "../bookings/order-diff";
import type { BookingsRepository } from "../bookings/bookings.repository";
import type { BookingTravelerDocuments } from "../bookings/order-recorder";
import { readCreatedOrder, type CreatedOrder } from "../supply/adapters/amadeus/order-reader";
import { hasSupplierOrder } from "../bookings/supplier-order";
import type { SharedConfig } from "../config";
import type { FeeRule, MarkupRule } from "../pricing/pricing.types";
import type { RulesRepository } from "../pricing/rules.repository";
import { AMADEUS_SOURCE } from "../shopping/offers.repository";
import { AmadeusToolCalls } from "../supply/tools/amadeus-tool-calls";
import type { PlatformCache } from "../tenancy/platform-cache";
import type { PlatformSupply } from "../tenancy/platform-read.types";
import type { RequestTenant, TenantContext } from "../tenancy/tenant-context";
import type { TenantTransaction, TenantTx } from "../tenancy/tenant-tx";
import {
  attachedBookingOf,
  chooseImportOrder,
  importableCustomer,
  importContactEmailOf,
  importCustomerUnavailable,
  importNetOf,
  importPricingOf,
  importSourceOf,
  importStateOf,
  isTenantOrder,
  noOrderFor,
  noOrderInAnswer,
  orderOfficeOf,
  partitionOrders,
  PnrImportService,
  pnrMatchOf,
  pnrSummaryOf,
  refuseImportRequest,
  storedDocumentOf,
  WITHHELD_ORDER,
  withheldBody,
  withheldResponseOf,
  type AttachedBooking,
  type ImportRulesContext,
  type PnrImportRepository,
} from "./pnr-import.service";

type JsonObject = Record<string, unknown>;

const OWN = "NCE1A0001";
const OWN_SECOND = "NCE1A0002";
const OTHER = "PAR1A0950";
const OFFICES = [OWN, OWN_SECOND];
const AT = new Date("2026-11-01T12:00:00.000Z");

/** The fixture's order (Madrid–Paris Orly, one adult, net 98.47 EUR) with `fields` over its data. */
function orderData(
  fields: JsonObject = {},
  options: Parameters<typeof buildCreatedOrderBody>[0] = {},
): JsonObject {
  const body = buildCreatedOrderBody(options);
  return { ...(body["data"] as JsonObject), ...fields };
}

/** The fixture's order as the record step reads it. */
function createdOrder(
  fields: JsonObject = {},
  options: Parameters<typeof buildCreatedOrderBody>[0] = {},
): CreatedOrder {
  const body = buildCreatedOrderBody(options);
  const order = readCreatedOrder({ ...body, data: { ...(body["data"] as JsonObject), ...fields } });
  if (order === undefined) {
    throw new Error("the fixture's order cannot be read");
  }
  return order;
}

/** The error a call throws, or a failure when it throws none. */
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected an error");
}

const codeOf = (error: unknown): unknown =>
  isAppError(error) ? [error.status, error.code, error.details] : error;

/** A percentage markup rule matching everything. */
function markupRule(id: string, percentage: string): MarkupRule {
  return {
    id,
    name: `Rule ${id}`,
    scope: {},
    calculation: "percentage",
    percentage,
    fixedAmount: null,
    fixedCurrency: null,
    appliesPer: "booking",
    minAmount: null,
    maxAmount: null,
    priority: 100,
    stackable: false,
    isDefault: false,
    isActive: true,
    activeFrom: null,
    activeUntil: null,
  };
}

/** A fixed fee per booking in EUR. */
function feeRule(id: string, feeType: FeeRule["feeType"], amount: string): FeeRule {
  return {
    id,
    name: `Fee ${id}`,
    label: `Label ${id}`,
    feeType,
    scope: {},
    calculation: "fixed",
    percentage: null,
    fixedAmount: amount,
    fixedCurrency: "EUR",
    appliesPer: "booking",
    minAmount: null,
    maxAmount: null,
    refundable: false,
    priority: 100,
    isActive: true,
    activeFrom: null,
    activeUntil: null,
  };
}

const NO_RULES: ImportRulesContext = {
  at: AT,
  minorUnits: 2,
  markupRules: [],
  feeRules: [],
  countryOf: () => null,
  cityOf: () => null,
};

describe("the office isolation of the shared account (ADR-0012)", () => {
  it("[OBE-064 AC1] takes the owner office, else the queuing office, as the office that holds an order", () => {
    expect(orderOfficeOf({ ownerOfficeId: OWN, queuingOfficeId: OTHER })).toBe(OWN);
    expect(orderOfficeOf({ queuingOfficeId: OTHER })).toBe(OTHER);
    expect(orderOfficeOf({ ownerOfficeId: "", queuingOfficeId: OWN })).toBe(OWN);
    expect(orderOfficeOf({})).toBeNull();
  });

  it("[OBE-064 AC1] keeps only the orders of the tenant's offices: another OTA's order is never the tenant's", () => {
    expect(isTenantOrder({ ownerOfficeId: OWN_SECOND }, OFFICES)).toBe(true);
    expect(isTenantOrder({ queuingOfficeId: OWN }, OFFICES)).toBe(true);
    // Owned by another office: queuing it at the tenant's office does not make it the tenant's.
    expect(isTenantOrder({ ownerOfficeId: OTHER, queuingOfficeId: OWN }, OFFICES)).toBe(false);
    expect(isTenantOrder({ queuingOfficeId: OTHER }, OFFICES)).toBe(false);
    expect(isTenantOrder({}, OFFICES)).toBe(false);

    const mine = { id: "a", ownerOfficeId: OWN };
    const theirs = { id: "b", queuingOfficeId: OTHER };
    expect(partitionOrders([theirs, mine], OFFICES)).toEqual({ allowed: [mine], withheld: [theirs] });
  });

  it("[OBE-064 AC1] keeps another office's order out of the tenant's supplier log, its id and a marker only", () => {
    const mine = orderData({ ownerOfficeId: OWN });
    const theirs = orderData({
      ownerOfficeId: OTHER,
      travelers: [{ id: "1", name: { firstName: "OTHERA", lastName: "TRAVELLER" } }],
    });
    const body = {
      data: [mine, theirs],
      included: { bags: { "1": { quantity: 1 } } },
      // The dictionaries describe every order of the answer: the other OTA's airports and carriers too.
      dictionaries: {
        locations: { BCN: { cityCode: "BCN", countryCode: "ES" } },
        carriers: { ZZ: "ZED AIR" },
      },
      warnings: [{ code: 1, title: "W" }],
    };

    const kept = withheldBody(body, [theirs]);

    expect(kept).toEqual({
      data: [mine, { type: "flight-order", id: theirs["id"], withheld: WITHHELD_ORDER }],
      warnings: [{ code: 1, title: "W" }],
    });
    // Quoted: a JSON key or value, never part of a base64url order id.
    for (const secret of ["TRAVELLER", '"BCN"', "ZED AIR"]) {
      expect(JSON.stringify(kept)).not.toContain(secret);
    }
    // Nothing withheld: the answer is kept whole.
    expect(withheldBody(body, [])).toEqual(body);
    // A Management GET answer (one order) is reduced the same way.
    expect(withheldBody({ data: theirs }, [theirs])).toEqual({
      data: { type: "flight-order", id: theirs["id"], withheld: WITHHELD_ORDER },
    });
  });

  it("[FIX-W32-OTA AC4] gives the client a recorded response that withholds another office's orders, and keeps every other answer", () => {
    const recorded = withheldResponseOf(OFFICES);
    const mine = orderData({ ownerOfficeId: OWN });
    const theirs = orderData({ ownerOfficeId: OTHER });
    const listed = { data: [mine, theirs], dictionaries: { carriers: { ZZ: "ZED AIR" } } };

    expect(recorded(listed)).toEqual(withheldBody(listed, [theirs]));
    expect(recorded({ data: theirs })).toEqual({
      data: { type: "flight-order", id: theirs["id"], withheld: WITHHELD_ORDER },
    });
    // The tenant's orders, an error answer, no answer: as they are.
    expect(recorded({ data: [mine], dictionaries: { carriers: { ZZ: "ZED AIR" } } })).toEqual({
      data: [mine],
      dictionaries: { carriers: { ZZ: "ZED AIR" } },
    });
    const error = { errors: [{ status: 404, code: 1797, title: "NOT FOUND" }] };
    expect(recorded(error)).toBe(error);
    expect(recorded(undefined)).toBeUndefined();
    expect(recorded("not json")).toBe("not json");
    // An order without any office is not the tenant's either.
    expect(recorded({ data: { type: "flight-order", id: "x" } })).toEqual({
      data: { type: "flight-order", id: "x", withheld: WITHHELD_ORDER },
    });
  });
});

describe("the lookup's answer", () => {
  it("summarises an order: records, travellers, flights, tickets, last ticketing date and grand total", () => {
    const order = orderData(
      {
        associatedRecords: [
          {
            reference: "SYN001",
            originSystemCode: "GDS",
            flightOfferId: "2",
            creationDate: "2026-10-15T09:00:00.000",
          },
          { reference: "8HJK2Q", originSystemCode: "IB" },
        ],
      },
      { tickets: "full" },
    );

    const summary = pnrSummaryOf(order);

    expect(summary.recordLocators).toEqual([
      {
        reference: "SYN001",
        originSystemCode: "GDS",
        flightOfferId: "2",
        creationDate: "2026-10-15T09:00:00.000",
        primary: true,
      },
      {
        reference: "8HJK2Q",
        originSystemCode: "IB",
        flightOfferId: null,
        creationDate: null,
        primary: false,
      },
    ]);
    expect(summary.travelers).toEqual([{ travelerId: "1", firstName: "ALEX", lastName: "TESTER" }]);
    expect(summary.segments).toHaveLength(1);
    expect(summary.segments[0]).toMatchObject({ segmentId: "3", originCode: "MAD", destinationCode: "ORY" });
    expect(summary.ticketNumbers).toEqual(["000-0000000001"]);
    expect(summary.queuingOfficeId).toBe("NCE1A0955");
    expect(summary.grandTotal).toEqual({ amount: "98.47", currency: "EUR" });
  });

  it("links an order to its booking by order id, else by a record, never to another order's booking", () => {
    const order = orderData();
    const id = order["id"] as string;
    const reference = (order["associatedRecords"] as JsonObject[])[0]?.["reference"] as string;
    const byId: AttachedBooking = {
      id: "bkg_1",
      reference: "VXAAAAAA",
      status: "confirmed",
      supplier: "amadeus",
      supplierOrderRef: null,
      amadeusOrderId: id,
      records: [],
    };
    const byRecord: AttachedBooking = {
      id: "bkg_2",
      reference: "VXBBBBBB",
      status: "failed",
      supplier: "amadeus",
      supplierOrderRef: null,
      amadeusOrderId: null,
      records: [`${reference}|GDS`],
    };
    const otherOrder: AttachedBooking = { ...byRecord, id: "bkg_3", amadeusOrderId: "another-order" };

    expect(attachedBookingOf(order, [byRecord, byId])?.id).toBe("bkg_1");
    expect(attachedBookingOf(order, [byRecord])?.id).toBe("bkg_2");
    expect(attachedBookingOf(order, [otherOrder])).toBeUndefined();

    const match = pnrMatchOf(order, [byId]);
    expect(match).toMatchObject({
      flightOrderId: id,
      bookingId: "bkg_1",
      bookingReference: "VXAAAAAA",
      bookingStatus: "confirmed",
      importable: false,
    });
    expect(pnrMatchOf(order, [])).toMatchObject({ bookingId: null, importable: true });
  });

  it("answers the order verbatim with its forms of payment through the shared redactor", () => {
    const order = orderData({
      formOfPayments: [{ creditCard: { brand: "VISA", number: "4111111111111111", flightOfferIds: ["2"] } }],
    });

    const match = pnrMatchOf(order, []);

    expect(JSON.stringify(match.amadeus)).not.toContain("4111111111111111");
    expect((match.amadeus as JsonObject)["travelers"]).toEqual(order["travelers"]);
  });
});

describe("the import's request and order", () => {
  it("refuses an override without its selling total, and a selling total without an override", () => {
    expect(
      codeOf(thrown(() => refuseImportRequest({ reference: "ABC123", pricing: { mode: "override" } }))),
    ).toEqual([400, "VALIDATION_FAILED", undefined]);
    const error = thrown(() =>
      refuseImportRequest({
        reference: "ABC123",
        pricing: { mode: "net", sellingTotal: { amount: "100.00", currency: "EUR" } },
      }),
    );
    expect(isAppError(error) && error.fieldErrors?.[0]?.path).toBe("/pricing/sellingTotal");
    expect(() => refuseImportRequest({ reference: "ABC123" })).not.toThrow();
  });

  it("[OBE-064 AC1] takes the tenant's only order, and refuses another office's even when named", () => {
    const mine = { id: "mine", ownerOfficeId: OWN };
    const second = { id: "second", ownerOfficeId: OWN };
    const theirs = { id: "theirs", ownerOfficeId: OTHER };

    expect(chooseImportOrder([mine], [theirs], undefined)).toBe(mine);
    expect(chooseImportOrder([mine, second], [], "second")).toBe(second);
    expect(codeOf(thrown(() => chooseImportOrder([mine], [theirs], "theirs")))).toEqual([
      403,
      "OFFICE_NOT_ALLOWED",
      undefined,
    ]);
    expect(codeOf(thrown(() => chooseImportOrder([], [theirs], undefined)))).toEqual([
      403,
      "OFFICE_NOT_ALLOWED",
      undefined,
    ]);
    // Several matches need an id; the ids offered are the tenant's only.
    expect(codeOf(thrown(() => chooseImportOrder([mine, second], [theirs], undefined)))).toEqual([
      422,
      "UNPROCESSABLE",
      { reason: "several_orders", flightOrderIds: ["mine", "second"] },
    ]);
    expect(codeOf(thrown(() => chooseImportOrder([mine], [], "unknown")))).toEqual([
      422,
      "UNPROCESSABLE",
      { reason: "flight_order_not_found", flightOrderIds: ["mine"] },
    ]);
  });

  it("imports an order without tickets for the staff to issue, and one with tickets as ticketed", () => {
    const pending = createdOrder();
    expect(importStateOf(pending, orderSegmentsOf(pending))).toEqual({
      status: "confirmed",
      ticketingStatus: "manual_review",
      ticketed: false,
      cancelled: false,
    });
    const issued = createdOrder({}, { tickets: "full" });
    expect(importStateOf(issued, orderSegmentsOf(issued))).toMatchObject({
      status: "ticketed",
      ticketingStatus: "issued",
    });
    const partly = createdOrder({}, { tickets: "partial", travelerIds: ["1", "2"] });
    expect(importStateOf(partly, orderSegmentsOf(partly))).toMatchObject({
      status: "partially_ticketed",
      ticketingStatus: "partially_issued",
    });
  });

  it("imports an order whose every segment the airline cancelled as cancelled", () => {
    const order = createdOrder();
    const cancelled = orderSegmentsOf(order).map((segment) => ({ ...segment, status: "CANCELLED" as const }));
    expect(importStateOf(order, cancelled)).toEqual({
      status: "cancelled",
      ticketingStatus: "not_applicable",
      ticketed: false,
      cancelled: true,
    });
  });

  it("splits the order's net price: services sold at net, taxes as the record step counts them", () => {
    const order = createdOrder();
    const [offer] = order.offers;
    if (offer === undefined) {
      throw new Error("no offer");
    }
    const withServices = { ...offer, price: { ...offer.price, grandTotal: "133.47" } };

    expect(importNetOf([withServices], 2)).toEqual({
      currency: "EUR",
      net: "133.47",
      flights: "98.47",
      base: "56.00",
      fees: "0.00",
      taxes: "42.47",
      services: "35.00",
    });
    expect(
      codeOf(thrown(() => importNetOf([offer, { ...offer, price: { ...offer.price, currency: "USD" } }], 2))),
    ).toEqual([422, "UNPROCESSABLE", { reason: "order_currencies" }]);
    expect(codeOf(thrown(() => importNetOf([offer], 0)))).toEqual([
      422,
      "UNPROCESSABLE",
      { reason: "order_amounts" },
    ]);
  });
});

describe("the import's selling price (OADR-0005 point 10)", () => {
  const order = createdOrder();
  const net = importNetOf(order.offers, 2);

  it("sells at net", () => {
    expect(importPricingOf({ mode: "net" }, order.offers, net, NO_RULES)).toEqual({
      pricingMode: "net",
      markup: "0.00",
      fees: "0.00",
      total: "98.47",
      markupRuleId: null,
    });
  });

  it("sells at an override, the difference stored as markup", () => {
    expect(
      importPricingOf(
        { mode: "override", sellingTotal: { amount: "120.00", currency: "EUR" } },
        order.offers,
        net,
        NO_RULES,
      ),
    ).toEqual({
      pricingMode: "override",
      markup: "21.53",
      fees: "0.00",
      total: "120.00",
      markupRuleId: null,
    });
  });

  it("refuses an override below net, in another currency or with more decimals than the currency", () => {
    const override =
      (amount: string, currency = "EUR") =>
      () =>
        importPricingOf(
          { mode: "override", sellingTotal: { amount, currency } },
          order.offers,
          net,
          NO_RULES,
        );
    expect(codeOf(thrown(override("98.46")))).toEqual([
      422,
      "UNPROCESSABLE",
      { reason: "selling_below_net", net: { amount: "98.47", currency: "EUR" } },
    ]);
    expect(codeOf(thrown(override("120.00", "USD")))).toEqual([
      422,
      "UNPROCESSABLE",
      { reason: "currency_mismatch", currency: "EUR" },
    ]);
    const precision = thrown(override("120.001"));
    expect(isAppError(precision) && [precision.code, precision.fieldErrors?.[0]?.path]).toEqual([
      "VALIDATION_FAILED",
      "/pricing/sellingTotal/amount",
    ]);
  });

  it("prices with the tenant's markup rules and the booking's fees, channel console (the default mode)", () => {
    const rules: ImportRulesContext = {
      ...NO_RULES,
      markupRules: [markupRule("mkr_ten", "10.0000")],
      feeRules: [
        feeRule("fee_service", "booking_service", "5.00"),
        feeRule("fee_card", "payment_card", "3.00"),
      ],
    };

    // 10 % of 98.47 = 9.847 → 9.85; the booking service fee 5.00; the card fee belongs to another step.
    expect(importPricingOf(undefined, order.offers, net, rules)).toEqual({
      pricingMode: "markup_rules",
      markup: "9.85",
      fees: "5.00",
      total: "113.32",
      markupRuleId: "mkr_ten",
    });
  });

  it("puts the markup on the flights only: booked services are sold at net", () => {
    const [offer] = order.offers;
    if (offer === undefined) {
      throw new Error("no offer");
    }
    const withServices = [{ ...offer, price: { ...offer.price, grandTotal: "133.47" } }];
    const rules: ImportRulesContext = { ...NO_RULES, markupRules: [markupRule("mkr_ten", "10.0000")] };

    expect(
      importPricingOf({ mode: "markup_rules" }, withServices, importNetOf(withServices, 2), rules),
    ).toEqual({
      pricingMode: "markup_rules",
      markup: "9.85",
      fees: "0.00",
      total: "143.32",
      markupRuleId: "mkr_ten",
    });
  });
});

describe("the import's contact, customer and documents", () => {
  const contacts = [
    { isPrimary: false, email: "invoice@example.com" },
    { isPrimary: true, email: "primary@example.com" },
  ];
  const travelers = [{ id: "1", contact: { emailAddress: "traveller@example.com" } }];

  it("takes the contact e-mail from the request, the order's contacts, a traveller or the customer", () => {
    const of = (input: Partial<Parameters<typeof importContactEmailOf>[0]>) =>
      importContactEmailOf({
        requested: undefined,
        orderContacts: [],
        travelers: [],
        customerEmail: null,
        ...input,
      });
    expect(of({ requested: "staff@example.com", orderContacts: contacts })).toBe("staff@example.com");
    expect(of({ orderContacts: contacts, travelers })).toBe("primary@example.com");
    expect(of({ orderContacts: [{ isPrimary: true, email: null }, contacts[0] ?? contacts[1]!] })).toBe(
      "invoice@example.com",
    );
    expect(of({ travelers, customerEmail: "customer@example.com" })).toBe("traveller@example.com");
    expect(of({ customerEmail: "customer@example.com" })).toBe("customer@example.com");
    expect(of({})).toBeUndefined();
  });

  it("refuses a deleted or disabled customer as a console checkout does", () => {
    const row = { id: "cus_1", email: "a@example.com", status: "active", deletedAt: null };
    expect(importableCustomer(row)).toBe(true);
    expect(importableCustomer({ ...row, status: "pending_verification" })).toBe(true);
    expect(importableCustomer(undefined)).toBe(false);
    expect(importableCustomer({ ...row, status: "disabled" })).toBe(false);
    expect(importableCustomer({ ...row, status: "deleted", deletedAt: AT })).toBe(false);
    expect(codeOf(importCustomerUnavailable({ ...row, status: "disabled" }))).toEqual([
      409,
      "CONFLICT",
      { reason: "customer_disabled" },
    ]);
    expect(codeOf(importCustomerUnavailable({ ...row, status: "deleted", deletedAt: AT }))).toEqual([
      409,
      "CONFLICT",
      { reason: "customer_deleted" },
    ]);
    expect(codeOf(importCustomerUnavailable(undefined))).toEqual([
      409,
      "CONFLICT",
      { reason: "customer_deleted" },
    ]);
  });

  it("seals an Amadeus document with its full number, and leaves out one without a number", () => {
    expect(
      storedDocumentOf({
        documentType: "PASSPORT",
        number: "X1234567",
        expiryDate: "2031-01-01",
        issuanceCountry: "ES",
        holder: true,
        unknown: "ignored",
      }),
    ).toEqual({
      documentType: "PASSPORT",
      number: "X1234567",
      expiryDate: "2031-01-01",
      issuanceCountry: "ES",
      holder: true,
    });
    expect(storedDocumentOf({ documentType: "PASSPORT" })).toBeUndefined();
    expect(storedDocumentOf({ documentType: "LIBRARY_CARD", number: "1" })).toBeUndefined();
  });
});

// ---- Amadeus without an order (lead decision (21f) of 2026-11-13) --------------------------------------------------

const TRX = {} as TenantTransaction;
const TENANT: RequestTenant = {
  tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U",
  key: "alpha",
  schemaName: "tenant_alpha" as RequestTenant["schemaName"],
  environment: "test",
  caller: { type: "service" } as unknown as RequestTenant["caller"],
  actor: { type: "staff", id: "stf_01JA4H1A3C5E7G9J1L3N5Q7S9U" } as RequestTenant["actor"],
  requestId: "req_01JA4H1A3C5E7G9J1L3N5Q7S9U",
};
const CUSTOMER_ID = "cus_01JA4H1A3C5E7G9J1L3N5Q7S9U";
const SUPPLIER_REQUEST_ID = "sreq_01JA4H1A3C5E7G9J1L3N5Q7S9U";

/**
 * The lookup and the import with fakes up to their Get Flight Order By Record Locator: no booking of the environment
 * holds the record locator, one active customer, the tenant's offices, and Amadeus answering `answer`: a `200` with this
 * body, or the client's error. Everything after the read is a throwing stand-in: these cases end at it.
 */
function lookupHarness(answer: { readonly body: unknown } | { readonly error: unknown }) {
  const getFlightOrderByReference = vi.fn(() =>
    "error" in answer
      ? Promise.reject(answer.error)
      : Promise.resolve({
          body: answer.body,
          call: {
            supplierRequestId: SUPPLIER_REQUEST_ID,
            officeId: OWN,
            status: 200,
            durationMs: 12,
            correlationId: "0005K2D7QX1JZT",
            attempts: 1,
          },
        }),
  );
  const repository = {
    attachedBookings: vi.fn(() => Promise.resolve([])),
    customer: vi.fn((_trx: unknown, id: string) =>
      Promise.resolve(
        id === CUSTOMER_ID ? { id, email: "a@example.com", status: "active", deletedAt: null } : undefined,
      ),
    ),
  };
  const tenantOffices = vi.fn(() =>
    Promise.resolve({
      connection: { officeIds: OFFICES, offices: { queuing: OWN, owner: OWN, queue: OWN, retrieval: OWN } },
      orderOfficeIds: OFFICES,
    }),
  );
  const unreached = new Proxy(
    {},
    {
      get: (_target, name) => {
        throw new Error(`not reached in these cases: ${String(name)}`);
      },
    },
  ) as never;
  const service = new PnrImportService(
    { run: (fn: (trx: TenantTransaction) => Promise<unknown>) => fn(TRX) } as unknown as TenantTx,
    repository as unknown as PnrImportRepository,
    unreached, // bookings
    unreached, // consoleBookings
    unreached, // travelerDocuments
    unreached, // recorder
    unreached, // rules
    // The Amadeus tools class (OBE-138) over the fake client and the fake resolver.
    new AmadeusToolCalls(
      { getFlightOrderByReference } as unknown as AmadeusClient,
      { tenantOffices } as unknown as ConnectionResolver,
      // The own-account guard's registry read (OBE-149): the gate asks it, the service never does.
      {} as PlatformCache,
    ),
    unreached, // cache: the supply row is read with the order to import, after these cases end
    unreached, // audit: no office refusal here
    unreached, // outbox
    { require: () => TENANT, requestId: () => undefined } as unknown as TenantContext,
    unreached, // ids
    unreached, // clock
    { get: () => "ota.example.com" } as unknown as ConfigService<SharedConfig, true>,
    { warn: vi.fn(), info: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
  );
  return { service, repository, getFlightOrderByReference };
}

/** What a `404` carries for the OTA admin: status, code, message, `error.supplier` and `details`. */
const notFoundOf = (error: unknown): unknown =>
  isAppError(error) ? [error.status, error.code, error.message, error.supplier, error.details] : error;

const MARKED_EMPTY = [
  404,
  "NOT_FOUND",
  "The supplier has no order with this record locator.",
  { provider: "amadeus", status: 200 },
  undefined,
];

describe("Amadeus without an order for the record locator (lead decision (21f) of 2026-11-13)", () => {
  it("[FIX-W52-OTA AC1] marks the empty answer as Amadeus's: 404 NOT_FOUND with error.supplier { provider: amadeus, status }", () => {
    expect(notFoundOf(noOrderInAnswer(200))).toEqual(MARKED_EMPTY);
    expect(notFoundOf(noOrderInAnswer(200, { supplierRequestId: SUPPLIER_REQUEST_ID, errors: [] }))).toEqual([
      ...MARKED_EMPTY.slice(0, 4),
      { supplierRequestId: SUPPLIER_REQUEST_ID, errors: [] },
    ]);
    // Without an issue (an unknown booking or customer would never use it) there is no marker.
    expect(notFoundOf(noOrderFor(undefined, { message: "The supplier no longer has this order." }))).toEqual([
      404,
      "NOT_FOUND",
      "The supplier no longer has this order.",
      undefined,
      undefined,
    ]);
  });

  it("[FIX-W52-OTA AC1] answers the lookup's 200 without an order with the marked 404, as Amadeus's own 404", async () => {
    for (const body of [{ data: [] }, { meta: { count: 0 } }, { data: ["not an order"] }]) {
      const h = lookupHarness({ body });

      const error = await h.service
        .findByRecordLocator({ reference: "ZZZZ99", originSystemCode: "GDS" })
        .catch((caught: unknown) => caught);

      expect(notFoundOf(error)).toEqual(MARKED_EMPTY);
      expect(h.getFlightOrderByReference).toHaveBeenCalledOnce();
    }
    // Amadeus's own 404 keeps its issue (1797), as before: the lookup runs on the OTA's own connection only (OBE-149),
    // whose calls carry the issue (OBE-151).
    const own404 = mapAmadeusError(
      "getFlightOrderByReference",
      {
        kind: "http",
        status: 404,
        issues: [{ status: 404, code: 1797, title: "NOT FOUND" }],
      },
      "tenant",
    );
    const h = lookupHarness({ error: own404 });
    const error = await h.service
      .findByRecordLocator({ reference: "ZZZZ99", originSystemCode: "GDS" })
      .catch((caught: unknown) => caught);
    expect(notFoundOf(error)).toEqual([
      404,
      "NOT_FOUND",
      "The supplier has no order with this record locator.",
      { provider: "amadeus", status: 404, code: 1797, title: "NOT FOUND" },
      undefined,
    ]);
  });

  it("[FIX-W52-OTA AC1] answers the import's 200 without an order with the marked 404, which an unknown customer's 404 never is", async () => {
    const h = lookupHarness({ body: { data: [] } });

    const empty = await h.service
      .import({ reference: "ZZZZ99", customerId: CUSTOMER_ID, pricing: { mode: "net" } })
      .catch((caught: unknown) => caught);
    const unknownCustomer = await h.service
      .import({ reference: "ZZZZ99", customerId: "cus_01JA4H1A3C5E7G9J1L3N5Q7S9V", pricing: { mode: "net" } })
      .catch((caught: unknown) => caught);

    expect(notFoundOf(empty)).toEqual(MARKED_EMPTY);
    // The customer's 404 comes before Amadeus is called, without error.supplier: the OTA admin tells them apart by it.
    expect(notFoundOf(unknownCustomer)).toEqual([
      404,
      "NOT_FOUND",
      "No customer with this id.",
      undefined,
      undefined,
    ]);
    expect(h.getFlightOrderByReference).toHaveBeenCalledOnce();
  });
});

/** The insert that stops `importHarness`'s import: everything after the booking's insert is not reached. */
class StopAfterInsert extends Error {}

/** The tenant's connection of `importHarness`: a Velexis connection unless the case names its credential source. */
const CONNECTION_ID = "sc_01JA4H1A3C5E7G9J1L3N5Q7S9U";
const SUPPLY_ID = "sup_7K2M4P6R8T0V2X4Z";

/** The tenant's Amadeus supply row of `credentialSource` on CONNECTION_ID, its source with SUPPLY_ID (OBE-147). */
function supplyOf(credentialSource: "velexis" | "tenant", connectionId = CONNECTION_ID): PlatformSupply {
  return {
    row: {
      connectionId,
      tenantId: TENANT.tenantId,
      environment: "test",
      supplier: "amadeus",
      credentialSource,
      supplySourceId: "ssr_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      salesEnabled: true,
      status: "active",
    },
    supplierSalesEnabled: true,
    source: {
      id: "ssr_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      supplier: "amadeus",
      environment: "test",
      credentialSource,
      tenantId: credentialSource === "tenant" ? TENANT.tenantId : null,
      salesStop: null,
      supplyId: SUPPLY_ID,
      supplierAccountId: null,
    },
  };
}

/**
 * The import with fakes up to the booking's insert (OBE-125): Amadeus answers the fixture's order, held by the
 * tenant's office (`office`, OWN unless given), by record locator and in full; no booking holds it; the traveller's
 * documents are sealed by a stand-in; `insertBooking` records what it is given and stops the import. The tenant's
 * connection is a Velexis one unless `credentialSource` says otherwise, and the cache answers `supply` as the tenant's
 * Amadeus supply row (none unless given; OBE-147).
 */
function importHarness(
  options: {
    readonly supply?: PlatformSupply | null;
    readonly credentialSource?: "velexis" | "tenant";
    readonly office?: string;
    readonly orderOfficeIds?: readonly string[];
    /** What the read of the complete order throws instead of answering (OBE-151). */
    readonly fullOrderError?: unknown;
  } = {},
) {
  const office = options.office ?? OWN;
  const orderOfficeIds = options.orderOfficeIds ?? OFFICES;
  const supplyRead = vi.fn((_tenantId: string, _environment: string, _supplier: string) =>
    Promise.resolve(options.supply ?? null),
  );
  const body = buildCreatedOrderBody();
  const data: JsonObject = {
    ...(body["data"] as JsonObject),
    queuingOfficeId: office,
    ownerOfficeId: office,
  };
  const call = {
    supplierRequestId: SUPPLIER_REQUEST_ID,
    officeId: OWN,
    status: 200,
    durationMs: 12,
    correlationId: "0005K2D7QX1JZT",
    attempts: 1,
  };
  const amadeus = {
    getFlightOrderByReference: vi.fn(() => Promise.resolve({ body: { data: [data] }, call })),
    getFlightOrder: vi.fn(() =>
      options.fullOrderError === undefined
        ? Promise.resolve({ body: { ...body, data }, call })
        : Promise.reject(options.fullOrderError),
    ),
  };
  const repository = {
    attachedBookings: vi.fn(() => Promise.resolve([])),
    airportPlaces: vi.fn(() => Promise.resolve(new Map())),
  };
  const insertBooking = vi.fn((_trx: unknown, _source: unknown, _row: Record<string, unknown>) =>
    Promise.reject(new StopAfterInsert("stop after the insert")),
  );
  const bookings = {
    settings: vi.fn(() => Promise.resolve({ timeZone: "Europe/Paris" })),
    airportTimeZones: vi.fn(() => Promise.resolve(new Map<string, string>())),
    instants: vi.fn((_trx: unknown, locals: readonly unknown[]) => Promise.resolve(locals.map(() => AT))),
    insertBooking,
  };
  const unreached = new Proxy(
    {},
    {
      get: (_target, name) => {
        throw new Error(`not reached in this case: ${String(name)}`);
      },
    },
  ) as never;
  let sequence = 0;
  const service = new PnrImportService(
    { run: (fn: (trx: TenantTransaction) => Promise<unknown>) => fn(TRX) } as unknown as TenantTx,
    repository as unknown as PnrImportRepository,
    bookings as unknown as BookingsRepository,
    unreached, // consoleBookings: after the insert
    {
      seal: vi.fn(() =>
        Promise.resolve({
          documentsCiphertext: null,
          discountEligibilityCiphertext: null,
          encryptionKeyId: null,
        }),
      ),
    } as unknown as BookingTravelerDocuments,
    unreached, // recorder: after the insert
    { currencyMinorUnits: vi.fn(() => Promise.resolve(2)) } as unknown as RulesRepository,
    // The Amadeus tools class (OBE-138) over the fake client and the fake resolver.
    new AmadeusToolCalls(
      amadeus as unknown as AmadeusClient,
      {
        tenantOffices: vi.fn(() =>
          Promise.resolve({
            connection: {
              connectionId: CONNECTION_ID,
              credentialSource: options.credentialSource ?? "velexis",
              officeIds: OFFICES,
              offices: { queuing: OWN, owner: OWN, queue: OWN, retrieval: OWN },
            },
            orderOfficeIds,
          }),
        ),
      } as unknown as ConnectionResolver,
      // The own-account guard's registry read (OBE-149): the gate asks it, the service never does.
      {} as PlatformCache,
    ),
    { supplyOf: supplyRead } as unknown as PlatformCache,
    unreached, // audit: no office refusal here
    unreached, // outbox: after the insert
    { require: () => TENANT, requestId: () => undefined } as unknown as TenantContext,
    { newId: (prefix: string) => `${prefix}_${String((sequence += 1)).padStart(26, "0")}` } as never,
    { now: () => AT } as never,
    { get: () => "ota.example.com" } as unknown as ConfigService<SharedConfig, true>,
    { warn: vi.fn(), info: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
  );
  return { service, insertBooking, supplyRead, orderId: String(data["id"]) };
}

describe("the import's booking (OBE-125)", () => {
  it("[OBE-125] inserts an Amadeus booking that holds the Flight Order id in amadeus_order_id and in supplier_order_ref", async () => {
    const h = importHarness();

    const error = await h.service
      .import({
        reference: "ZZZZ99",
        pricing: { mode: "net" },
        contactEmail: "traveller@example.com",
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(StopAfterInsert);
    expect(h.insertBooking).toHaveBeenCalledOnce();
    const [, source, row] = h.insertBooking.mock.calls[0] ?? [];
    // The supplier is named by the writer, never left to the column's default.
    expect(source).toEqual(AMADEUS_SOURCE);
    expect(row).toMatchObject({ amadeus_order_id: h.orderId, supplier_order_ref: h.orderId });
    expect(row).not.toHaveProperty("supplier");
    // The booking as written has its order by the rule, without the fallback to amadeus_order_id.
    expect(
      hasSupplierOrder({
        supplier: "amadeus",
        supplierOrderRef: (row?.["supplier_order_ref"] as string | undefined) ?? null,
        amadeusOrderId: null,
      }),
    ).toBe(true);
  });
});

describe("[OBE-151] the import's own answers name no supplier", () => {
  it("answers an order without an id or an office, and an order the supplier no longer has, in neutral words", async () => {
    const request = {
      reference: "ZZZZ99",
      pricing: { mode: "net" },
      contactEmail: "traveller@example.com",
    } as const;
    const unimportable: unknown = await importHarness({
      office: "NOT-AN-OFFICE",
      orderOfficeIds: ["NOT-AN-OFFICE"],
    })
      .service.import(request)
      .catch((caught: unknown) => caught);
    const notFound = mapAmadeusError(
      "getFlightOrder",
      { kind: "http", status: 404, issues: [{ status: 404, code: 1797, title: "NOT FOUND" }] },
      "tenant",
    );
    const gone: unknown = await importHarness({ fullOrderError: notFound })
      .service.import(request)
      .catch((caught: unknown) => caught);

    const answers = [unimportable, gone].map((error) =>
      isAppError(error) ? [error.status, error.code, error.message] : error,
    );
    expect(answers.map((answer) => (Array.isArray(answer) ? answer.slice(0, 2) : answer))).toEqual([
      [422, "UNPROCESSABLE"],
      [404, "NOT_FOUND"],
    ]);
    expect(
      answers.filter((answer) => Array.isArray(answer) && /amadeus|pkfare/i.test(String(answer[2]))),
    ).toEqual([]);
  });
});

describe("the import's supply id (OBE-147)", () => {
  /** The import of `importHarness(options)`, stopped at the insert: the source it inserted the booking with. */
  async function importedSource(options: Parameters<typeof importHarness>[0]): Promise<unknown> {
    const h = importHarness(options);
    const error = await h.service
      .import({ reference: "ZZZZ99", pricing: { mode: "net" }, contactEmail: "traveller@example.com" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StopAfterInsert);
    expect(h.supplyRead).toHaveBeenCalledExactlyOnceWith(TENANT.tenantId, "test", "amadeus");
    return h.insertBooking.mock.calls[0]?.[1];
  }

  it("[OBE-147 AC3] inserts the booking with the current supply id of the tenant's Amadeus supply row", async () => {
    // A Velexis connection: every office the import accepts is a Velexis office, the row's source.
    expect(await importedSource({ supply: supplyOf("velexis") })).toEqual({
      supplier: "amadeus",
      supplyId: SUPPLY_ID,
    });
    // The OTA's own connection, and an order of one of its offices.
    expect(await importedSource({ supply: supplyOf("tenant"), credentialSource: "tenant" })).toEqual({
      supplier: "amadeus",
      supplyId: SUPPLY_ID,
    });
  });

  it("[OBE-147 AC2] inserts no supply id for an order of the other source: a Velexis office that an own connection still serves", async () => {
    const releasing = "NCE1A0950";
    expect(
      await importedSource({
        supply: supplyOf("tenant"),
        credentialSource: "tenant",
        office: releasing,
        orderOfficeIds: [...OFFICES, releasing],
      }),
    ).toEqual(AMADEUS_SOURCE);
  });

  it("[OBE-147 AC3] names the row's supply id only for an order of the row's own source (importSourceOf)", () => {
    const velexis = { connectionId: CONNECTION_ID, credentialSource: "velexis" as const, officeIds: OFFICES };
    const own = { ...velexis, credentialSource: "tenant" as const };
    const withId = { supplier: "amadeus", supplyId: SUPPLY_ID };

    expect(importSourceOf(supplyOf("velexis"), velexis, OWN)).toEqual(withId);
    expect(importSourceOf(supplyOf("velexis"), velexis, "NCE1A0950")).toEqual(withId);
    expect(importSourceOf(supplyOf("tenant"), own, OWN_SECOND)).toEqual(withId);
    // Nothing is guessed: an office outside the own connection's, no office, no row, the row of another connection or
    // of the other credential source (a switch between the two reads), or a row whose source has no current id.
    expect(importSourceOf(supplyOf("tenant"), own, "NCE1A0950")).toEqual(AMADEUS_SOURCE);
    expect(importSourceOf(supplyOf("tenant"), own, null)).toEqual(AMADEUS_SOURCE);
    expect(importSourceOf(null, velexis, OWN)).toEqual(AMADEUS_SOURCE);
    expect(importSourceOf(supplyOf("velexis", "sc_01JA4H1A3C5E7G9J1L3N5Q7S9V"), velexis, OWN)).toEqual(
      AMADEUS_SOURCE,
    );
    expect(importSourceOf(supplyOf("tenant"), velexis, OWN)).toEqual(AMADEUS_SOURCE);
    const unnumbered = supplyOf("velexis");
    expect(
      importSourceOf(
        { ...unnumbered, source: unnumbered.source && { ...unnumbered.source, supplyId: null } },
        velexis,
        OWN,
      ),
    ).toEqual(AMADEUS_SOURCE);
  });
});
