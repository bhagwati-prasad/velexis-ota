// The customer bookings answers (OBE-046, bookings.mapper.ts): the Amadeus order as customer scope sees it (no net
// price, office, card, staff remark or full document number), fare rules without the net refund preview, events
// without their actor, list cards and tabs, the ticketing status's polling, and the keyset cursors. Pure functions over
// the Amadeus stub's synthetic order (test/builders/bookings.ts); no service is called.
//
// OBE-186: a ticketless booking built from rows (`ticketed`, no e-ticket row): its answer (`ticketing.ticketless`, the
// line that names the airline's reference), its ticketing status, and the e-mail its `booking.ticketed` event queues
// (OrderRecorder.event around stand-ins of the repository, the outbox and the document requests:
// `booking.confirmed_ticketless` once, in place of `booking.ticketed`). No booking is ticketless before OBE-181, so the
// rows are built here.
//
// OBE-217: a Velexis source's fare rules name each offer by its position in the order, numbered by the booking's
// segments (`toBookingFareRules` with `segments`), never by the supplier's offer reference; an own source as before.
// The two tests of OBE-150 and OBE-154 that answered a Velexis source's stored offer id changed with it, visibly: the
// fare rules of OBE-150's test answer the position "1" where the stored id is "2", and OBE-154's booking has the
// segment of the offer its records name (a booking with records and no segment is not one the record step writes).
import type { ConfigService } from "@nestjs/config";
import { isAppError } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import type { IdGenerator } from "../common/ids";
import type { SharedConfig } from "../config";
import type { DocumentRequests } from "../documents/documents.processor";
import type { OutboxService } from "../notifications/outbox.service";
import { TEMPLATE_KEYS } from "../notifications/templates/registry";
import type { TenantContext } from "../tenancy/tenant-context";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import { buildCreatedOrderBody } from "../../test/builders/bookings";
import { newDocumentNumber } from "../../test/builders/checkouts";
import { FAKE_SUPPLIER, FakeAdapter, fakeOffer } from "../../test/supply/fake-adapter";
import { AMADEUS_SUPPLIER } from "../supply/readers";
import type {
  BookingChildren,
  BookingEventRow,
  BookingListRow,
  BookingRefundRow,
  BookingRow,
  BookingSegmentRow,
  BookingSettingsRow,
  BookingsRepository,
  SummarySegmentRow,
} from "./bookings.repository";
import {
  cancellationOf,
  cancelReasonParts,
  customerOrderOf,
  customerTicketsOf,
  decodeListCursor,
  encodeListCursor,
  listFingerprint,
  orderRecordsOf,
  pageOf,
  pollAfterSecondsOf,
  snapshotOffersOf,
  timeframeOf,
  toBookingEvent,
  toBookingFareRules,
  toBookingSummary,
  toCustomerBooking,
  toTicketingStatus,
  type CancellationInput,
  type CustomerBookingInput,
  type StoredFareRules,
} from "./bookings.mapper";
import {
  isTicketless,
  OrderRecorder,
  TICKETED_EVENT,
  TICKETLESS_EMAIL,
  ticketingMessageOf,
  type BookingTravelerDocuments,
} from "./order-recorder";
import {
  CANCELLATION_EVENTS,
  cancellationStateOf,
  type CancellationEventRow,
  type CancellationFacts,
} from "./cancellation-state";

type JsonObject = Record<string, unknown>;

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const now = new Date();
const at = (offsetMs: number): Date => new Date(now.getTime() + offsetMs);

/** A stored order snapshot: the stub's order of offer 2 with everything customer scope must not see added. */
function snapshotWith(documentNumber: string, cardNumber: string): JsonObject {
  const data = buildCreatedOrderBody({ tickets: "full" })["data"] as JsonObject;
  data["ownerOfficeId"] = "NCE1A0955";
  data["commissions"] = [{ controls: ["MANUAL"], values: [{ commissionType: "NEW", percentage: 5 }] }];
  data["formOfPayments"] = [
    { other: { method: "ACCOUNT", flightOfferIds: ["2"] } },
    { creditCard: { brand: "VISA", holder: "ALEX TESTER", number: cardNumber, expiryDate: "2099-12" } },
  ];
  data["remarks"] = {
    general: [
      { subType: "GENERAL_MISCELLANEOUS", text: "VEGETARIAN MEAL PLEASE" },
      { subType: "BACKOFFICE", text: "VELEXIS VX7K2M9Q" },
    ],
    airline: [{ subType: "OTHER_SERVICE_INFORMATION", airlineCode: "IB", text: "STAFF ONLY" }],
  };
  data["formOfIdentifications"] = [
    { identificationType: "PASSPORT", number: documentNumber, travelerIds: ["1"] },
  ];
  const travelers = data["travelers"] as JsonObject[];
  travelers[0] = {
    ...travelers[0],
    documents: [
      {
        documentType: "PASSPORT",
        number: documentNumber,
        expiryDate: "2099-01-01",
        issuanceCountry: "SE",
        nationality: "SE",
        holder: true,
      },
    ],
  };
  const offer = (data["flightOffers"] as JsonObject[])[0] as JsonObject;
  offer["fareRules"] = {
    currency: "EUR",
    rules: [
      {
        category: "REFUND",
        notApplicable: false,
        maxPenaltyAmount: "40.00",
        refundingPreview: { totalRefund: { amount: "58.47", currencyCode: "EUR" } },
      },
    ],
  };
  return data;
}

describe("the Amadeus order in customer scope", () => {
  const documentNumber = newDocumentNumber();
  const cardNumber = "4111111111111111";

  it("folds the markup into the prices and drops offices, commissions, cards, staff remarks and full numbers", () => {
    const amadeus = customerOrderOf(
      {
        snapshot: snapshotWith(documentNumber, cardNumber),
        dictionaries: {
          locations: { MAD: { cityCode: "MAD", countryCode: "ES" } },
          carriers: { IB: "IBERIA" },
          currencies: { EUR: "EURO" },
        },
        markupAmount: "12.00",
        minorUnits: 2,
        visibleRemarks: ["Vegetarian meal please"],
      },
      AMADEUS_SUPPLIER,
    );

    expect(amadeus).not.toBeNull();
    const order = amadeus?.order as unknown as JsonObject;
    const offer = (order["flightOffers"] as JsonObject[])[0] as JsonObject;
    // Net 98.47 plus the markup, as a priced offer shows it.
    expect(offer["price"]).toMatchObject({ base: "68.00", total: "110.47", grandTotal: "110.47" });
    const pricing = (offer["travelerPricings"] as JsonObject[])[0] as JsonObject;
    expect(pricing["price"]).toMatchObject({ total: "110.47" });
    for (const field of ["queuingOfficeId", "ownerOfficeId", "automatedProcess", "commissions"]) {
      expect(order).not.toHaveProperty(field);
    }
    expect(order["formOfPayments"]).toEqual([
      { other: { method: "ACCOUNT", flightOfferIds: ["2"] } },
      { creditCard: { brand: "VISA" } },
    ]);
    expect(order["remarks"]).toEqual({
      general: [{ subType: "GENERAL_MISCELLANEOUS", text: "VEGETARIAN MEAL PLEASE" }],
    });
    const rule = ((offer["fareRules"] as JsonObject)["rules"] as JsonObject[])[0];
    expect(rule).not.toHaveProperty("refundingPreview");
    const text = JSON.stringify(amadeus);
    expect(text).not.toContain(documentNumber);
    expect(text).toContain(documentNumber.slice(-4));
    expect(text).not.toContain(cardNumber.slice(0, 12));
    expect(text).not.toContain("98.47");
    expect(amadeus?.flightOrderId).toBe(order["id"]);
    // Only the maps the document's AmadeusDictionaries can validate (its location and currency entries require `key`).
    expect(amadeus?.dictionaries).toEqual({ carriers: { IB: "IBERIA" } });
  });

  it("shows no order rather than one whose offer cannot be read (its price could not be made a selling price)", () => {
    const snapshot = snapshotWith(documentNumber, cardNumber);
    (snapshot["flightOffers"] as JsonObject[]).push({ id: "3", price: { total: "10.00" } });

    expect(
      customerOrderOf(
        { snapshot, dictionaries: null, markupAmount: "1.00", minorUnits: 2, visibleRemarks: [] },
        AMADEUS_SUPPLIER,
      ),
    ).toBeNull();
    expect(
      customerOrderOf(
        { snapshot: {}, dictionaries: null, markupAmount: "0", minorUnits: 2, visibleRemarks: [] },
        AMADEUS_SUPPLIER,
      ),
    ).toBeNull();
  });
});

// 2026-11-29 (OBE-134): the snapshot is read by the snapshot reader of the booking's supplier (supply/readers
// `orderSnapshotReaderOf`), so the fake supplier, which has no reader in the look-up, is refused with the look-up's
// message instead of the Amadeus-only guard's (ruling T: the expected message changes by design; the refusal stays).
// 2026-12-22 (OBE-169, the owner's word on its second Files gap, wave 92): the PKFare snapshot reader joins the
// look-up, so `pkfare` leaves the list of suppliers without a reader below, by design: a mis-cased `"PKFare"` takes its
// place, as in supply/readers/index.test.ts, and a PKFare booking's reader finds no order and no offer in an Amadeus
// snapshot.
describe("the offers of a stored order, read for their caller's supplier", () => {
  const snapshot = buildCreatedOrderBody()["data"];
  const input = { snapshot, dictionaries: null, markupAmount: "0.00", minorUnits: 2, visibleRemarks: [] };

  it("customer scope reads an Amadeus order, and refuses the fake supplier's [OBE-118 AC1]", () => {
    expect(customerOrderOf(input, AMADEUS_SUPPLIER)).not.toBeNull();
    expect(() => customerOrderOf(input, FAKE_SUPPLIER)).toThrow(
      'no order snapshot reader reads the supplier "fake"',
    );
  });

  it("the snapshot's offers are read as Amadeus offers, and the fake supplier's are refused [OBE-118 AC1]", () => {
    expect(snapshotOffersOf(snapshot, AMADEUS_SUPPLIER).map((offer) => offer.supplierOfferRef)).toEqual([
      "2",
    ]);
    expect(() => snapshotOffersOf(snapshot, FAKE_SUPPLIER)).toThrow(
      'no order snapshot reader reads the supplier "fake"',
    );
  });

  it("[OBE-134] reads an Amadeus booking's snapshot through the Amadeus reader and refuses another supplier's", () => {
    // The fake source's snapshot under an Amadeus booking: the Amadeus reader finds no order and no offer in it.
    const fake = new FakeAdapter();
    const fakeSnapshot = fake.snapshotOf("fake-order-1", [fakeOffer()]);
    expect(snapshotOffersOf(fakeSnapshot, AMADEUS_SUPPLIER)).toEqual([]);
    expect(customerOrderOf({ ...input, snapshot: fakeSnapshot }, AMADEUS_SUPPLIER)).toBeNull();
    // An unknown supplier is refused whatever its snapshot, never read with the Amadeus reader.
    for (const supplier of ["PKFare", "", "Amadeus"]) {
      expect(() => snapshotOffersOf(snapshot, supplier)).toThrow(
        `no order snapshot reader reads the supplier ${JSON.stringify(supplier)}`,
      );
      expect(() => customerOrderOf(input, supplier)).toThrow("no order snapshot reader");
    }
    // A PKFare booking (OBE-169) is read by the PKFare reader, which finds no order and no offer in this snapshot.
    expect(snapshotOffersOf(snapshot, "pkfare")).toEqual([]);
    expect(customerOrderOf(input, "pkfare")).toBeNull();
  });
});

describe("the fare rules of a booking", () => {
  it("lists the rules and never the net refund preview or an amount taken from it", () => {
    const snapshot = snapshotWith(newDocumentNumber(), "4111111111111111");
    const offer = (snapshot["flightOffers"] as JsonObject[])[0] as JsonObject;
    const stored: StoredFareRules = {
      loadedAt: now.toISOString(),
      types: ["rebooks", "refunds"],
      offers: [{ flightOfferId: "2", fareRules: offer["fareRules"] }],
    };

    const rules = toBookingFareRules({
      booking: { id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2", currency: "EUR" },
      stored,
      offers: snapshotOffersOf(snapshot, AMADEUS_SUPPLIER),
      minorUnits: 2,
    });

    expect(rules).toMatchObject({
      bookingId: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
      currency: "EUR",
      available: true,
      types: ["rebooks", "refunds"],
      summary: {
        refundable: true,
        refundPenalty: { amount: "40.00", currency: "EUR" },
        source: "fare_rules",
      },
      rules: [
        {
          flightOfferId: "2",
          category: "REFUND",
          applicable: true,
          maxPenalty: { amount: "40.00", currency: "EUR" },
          refundEstimate: null,
        },
      ],
      loadedAt: now.toISOString(),
    });
    expect(JSON.stringify(rules)).not.toContain("refundingPreview");
    expect(JSON.stringify(rules)).not.toContain("58.47");
  });

  it("is unavailable when the airline returned no rule", () => {
    const rules = toBookingFareRules({
      booking: { id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2", currency: "EUR" },
      stored: { loadedAt: now.toISOString(), types: ["refunds"], offers: [] },
      offers: [],
      minorUnits: 2,
    });

    expect(rules).toMatchObject({ available: false, rules: [], amadeus: [], summary: { source: "unknown" } });
  });

  it("leaves the amadeus member out for a source Velexis supplies, and keeps it for an own source [OBE-150 AC1, AC3]", () => {
    const snapshot = snapshotWith(newDocumentNumber(), "4111111111111111");
    const offer = (snapshot["flightOffers"] as JsonObject[])[0] as JsonObject;
    const fareRules = (velexisSource: boolean | undefined) =>
      toBookingFareRules({
        booking: { id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2", currency: "EUR" },
        stored: {
          loadedAt: now.toISOString(),
          types: ["refunds"],
          offers: [{ flightOfferId: "2", fareRules: offer["fareRules"] }],
        },
        offers: snapshotOffersOf(snapshot, AMADEUS_SUPPLIER),
        minorUnits: 2,
        velexisSource,
      });

    const velexis = fareRules(true);
    expect(velexis).not.toHaveProperty("amadeus");
    const { amadeus, ...rest } = fareRules(false);
    expect(amadeus).toHaveLength(1);
    // OBE-217: the same rules, each naming its offer by its position in the order ("1"), not the stored id ("2").
    expect(rest.rules.map((rule) => rule.flightOfferId)).toEqual(["2"]);
    expect(velexis).toEqual({ ...rest, rules: rest.rules.map((rule) => ({ ...rule, flightOfferId: "1" })) });
    expect(fareRules(undefined).amadeus).toEqual(amadeus);
  });

  describe("the offer ids of a Velexis source's rules (OBE-217)", () => {
    // Two offers of the supplier's own references priced together; the stored rules name both and one more.
    const OUTBOUND_REF = "stub-offer-7f3a9c";
    const RETURN_REF = "stub-offer-2b81d4";
    const rule = (category: string) => ({
      rules: [{ category, maxPenaltyAmount: "40.00", isChargeable: true }],
    });
    const stored: StoredFareRules = {
      loadedAt: now.toISOString(),
      types: ["refunds"],
      offers: [
        { flightOfferId: RETURN_REF, fareRules: rule("REFUND") },
        { flightOfferId: OUTBOUND_REF, fareRules: rule("REFUND") },
        { flightOfferId: "stub-offer-elsewhere", fareRules: rule("CANCELLATION") },
      ],
    };
    const segments = [OUTBOUND_REF, OUTBOUND_REF, RETURN_REF].map((amadeusFlightOfferId) => ({
      amadeusFlightOfferId,
    }));
    const fareRules = (velexisSource: boolean | undefined, withSegments = true) =>
      toBookingFareRules({
        booking: { id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2", currency: "EUR" },
        stored,
        offers: [],
        minorUnits: 2,
        velexisSource,
        ...(withSegments ? { segments } : {}),
      });

    it("[OBE-217 AC1] numbers each rule's offer as the segments do, an offer they do not name after them", () => {
      const velexis = fareRules(true);
      expect(velexis.rules.map((entry) => [entry.flightOfferId, entry.category])).toEqual([
        ["2", "REFUND"],
        ["1", "REFUND"],
        ["3", "CANCELLATION"],
      ]);
      expect(velexis).not.toHaveProperty("amadeus");
      const text = JSON.stringify(velexis);
      for (const ref of [OUTBOUND_REF, RETURN_REF, "stub-offer-elsewhere"]) {
        expect(text).not.toContain(ref);
      }
    });

    it("[OBE-217 AC1] numbers the rules' own offers in their order when no segment is given, never their references", () => {
      expect(fareRules(true, false).rules.map((entry) => entry.flightOfferId)).toEqual(["1", "2", "3"]);
    });

    it("[OBE-217 AC1] an own source's rules and amadeus member name the stored offer ids as before", () => {
      for (const velexisSource of [false, undefined]) {
        const own = fareRules(velexisSource);
        expect(own.rules.map((entry) => entry.flightOfferId)).toEqual([
          RETURN_REF,
          OUTBOUND_REF,
          "stub-offer-elsewhere",
        ]);
        expect(own.amadeus?.map((entry) => entry.flightOfferId)).toEqual([
          RETURN_REF,
          OUTBOUND_REF,
          "stub-offer-elsewhere",
        ]);
      }
    });
  });
});

describe("the associated records of a refreshed order", () => {
  it("keeps the records that can be stored, and a creation time only in the Amadeus form", () => {
    const records = orderRecordsOf({
      associatedRecords: [
        {
          reference: "QX8P4L",
          originSystemCode: "GDS",
          creationDate: "2026-01-02T03:04:05.000",
          flightOfferId: "1",
        },
        { reference: "K7M2PQ", originSystemCode: "IB", creationDate: "yesterday" },
        { reference: "not a locator", originSystemCode: "IB" },
        { reference: "ZZ9Y8X" },
        "QX8P4L",
      ],
    });

    expect(records).toEqual([
      {
        reference: "QX8P4L",
        originSystemCode: "GDS",
        creationDate: "2026-01-02T03:04:05.000",
        flightOfferId: "1",
      },
      { reference: "K7M2PQ", originSystemCode: "IB", creationDate: null, flightOfferId: null },
    ]);
    expect(orderRecordsOf(undefined)).toEqual([]);
  });
});

describe("the events of a booking", () => {
  it("shows the actor's type only, and the event's data through the shared redactor", () => {
    const row: BookingEventRow = {
      id: "evt_01JA4CG9E9H2L5P8S1W4Z7C0F3",
      bookingId: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
      type: "booking.ticketed",
      actorType: "system",
      statusFrom: "confirmed",
      statusTo: "ticketed",
      summary: null,
      data: { tickets: ["057-2412345678"], bookingToken: "should-never-show" },
      createdAt: now,
      sortKey: "2026-01-01T00:00:00.000000",
    };

    const event = toBookingEvent(row);

    expect(event).toEqual({
      id: row.id,
      bookingId: row.bookingId,
      type: "booking.ticketed",
      actorType: "system",
      summary: "booking.ticketed",
      statusFrom: "confirmed",
      statusTo: "ticketed",
      data: { tickets: ["057-2412345678"], bookingToken: "[REDACTED]" },
      createdAt: now.toISOString(),
    });
  });
});

describe("the list cards", () => {
  const base: BookingListRow = {
    id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
    reference: "VX7K2Q9M",
    status: "ticketed",
    recordLocator: "QX8P4L",
    supplier: "amadeus",
    tripType: "round_trip",
    originIata: "MAD",
    destinationIata: "ORY",
    firstDepartureAt: at(10 * DAY),
    lastArrivalAt: at(17 * DAY),
    firstDepartureLocal: "2030-01-10T07:15:00",
    travelersCount: 2,
    currency: "EUR",
    totalAmount: "220.9",
    ticketingStatus: "issued",
    leadLastName: "SAMPLE",
    hasScheduleChange: false,
    createdAt: at(-DAY),
    cancelledAt: null,
    sortKey: "2030-01-10T06:15:00.000000",
  };
  const segments: SummarySegmentRow[] = [
    {
      bookingId: base.id,
      itineraryIndex: 0,
      departureIata: "MAD",
      arrivalIata: "ORY",
      departureLocal: "2030-01-10T07:15:00",
      arrivalLocal: "2030-01-10T09:20:00",
      carrierCode: "IB",
    },
    {
      bookingId: base.id,
      itineraryIndex: 1,
      departureIata: "ORY",
      arrivalIata: "BCN",
      departureLocal: "2030-01-17T10:00:00",
      arrivalLocal: "2030-01-17T11:30:00",
      carrierCode: "VY",
    },
    {
      bookingId: base.id,
      itineraryIndex: 1,
      departureIata: "BCN",
      arrivalIata: "MAD",
      departureLocal: "2030-01-17T13:00:00",
      arrivalLocal: "2030-01-17T14:20:00",
      carrierCode: "IB",
    },
  ];

  it("answers the row's supply id, and nothing for a row without one [OBE-148 AC1]", () => {
    const card = (supplyId: string | null) =>
      toBookingSummary({
        row: { ...base, supplyId },
        segments,
        lead: { firstName: "TESTA", lastName: "SAMPLE" },
        cityName: "Paris",
        minorUnits: 2,
        now,
      });
    expect(card("sup_0123456789ABCDEF").supplyId).toBe("sup_0123456789ABCDEF");
    expect(card(null)).not.toHaveProperty("supplyId");
    expect(card("sup_0123456789ABCDEF")).not.toHaveProperty("supplyLabel");
  });

  it("shows the bounds, the return, the lead traveller and the selling total", () => {
    const card = toBookingSummary({
      row: base,
      segments,
      lead: { firstName: "TESTA", lastName: "SAMPLE" },
      cityName: "Paris",
      minorUnits: 2,
      now,
    });

    expect(card).toMatchObject({
      timeframe: "upcoming",
      originCode: "MAD",
      destinationCode: "ORY",
      destinationCityName: "Paris",
      departureAt: "2030-01-10T07:15:00",
      returnAt: "2030-01-17T10:00:00",
      leadTravelerName: "TESTA SAMPLE",
      total: { amount: "220.90", currency: "EUR" },
      legs: [
        { originCode: "MAD", destinationCode: "ORY", stops: 0, carrierCodes: ["IB"] },
        { originCode: "ORY", destinationCode: "MAD", stops: 1, carrierCodes: ["VY", "IB"] },
      ],
    });
  });

  it("shows a pending booking without segments by its stored trip and lead last name", () => {
    const card = toBookingSummary({
      row: { ...base, status: "pending", tripType: null, ticketingStatus: "pending" },
      segments: [],
      lead: undefined,
      cityName: undefined,
      minorUnits: 2,
      now,
    });

    expect(card).toMatchObject({
      tripType: "one_way",
      departureAt: base.firstDepartureLocal,
      returnAt: null,
      legs: [],
      leadTravelerName: "SAMPLE",
      destinationCityName: null,
    });
  });

  it("answers a Velexis source's airline reference as the card's locator, or null, never the supplier's [OBE-154 AC1]", () => {
    const supplierRecord = {
      reference: "QX8P4L",
      originSystemCode: "1A",
      creationDate: null,
      flightOfferId: "1",
      isPrimary: true,
    };
    const airlineRecord = {
      ...supplierRecord,
      reference: "IBK2M7",
      originSystemCode: "IB",
      isPrimary: false,
    };
    const booking = { recordLocator: "QX8P4L", originSystemCode: "1A" };
    const card = (velexisSource: boolean | undefined, records: (typeof supplierRecord)[] | undefined) =>
      toBookingSummary({
        row: base,
        segments,
        lead: { firstName: "TESTA", lastName: "SAMPLE" },
        cityName: "Paris",
        minorUnits: 2,
        now,
        velexisSource,
        locators: records === undefined ? undefined : { booking, records },
      }).recordLocator;

    expect(card(true, [supplierRecord, airlineRecord])).toBe("IBK2M7");
    // Without an airline record, or with its records unread: none, never the supplier's.
    expect(card(true, [supplierRecord])).toBeNull();
    expect(card(true, undefined)).toBeNull();
    // The OTA's own source keeps the row's main locator, as before.
    expect(card(false, [supplierRecord, airlineRecord])).toBe("QX8P4L");
    expect(card(undefined, undefined)).toBe("QX8P4L");
  });

  it("puts a booking on the tab db README §10 gives it", () => {
    expect(timeframeOf("confirmed", at(HOUR), now)).toBe("upcoming");
    expect(timeframeOf("confirmed", now, now)).toBe("upcoming");
    expect(timeframeOf("ticketed", at(-HOUR), now)).toBe("past");
    expect(timeframeOf("cancelled", at(DAY), now)).toBe("cancelled");
  });
});

describe("toCustomerBooking supply members [OBE-148 AC1, AC2]", () => {
  const SUPPLY_ID = "sup_0123456789ABCDEF";
  const booking = {
    id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T3",
    environment: "test",
    reference: "VX7K2Q9N",
    channel: "storefront",
    customerId: null,
    status: "confirmed",
    supplier: AMADEUS_SUPPLIER,
    recordLocator: "QX8P4M",
    lastTicketingDate: null,
    ticketingDeadlineAt: null,
    issuedAt: null,
    ticketingStatus: "pending",
    tripType: "one_way",
    currency: "EUR",
    netBaseAmount: "180.00",
    netFeesAmount: "20.00",
    markupAmount: "20.90",
    feesAmount: "0.00",
    cardFeeAmount: "0.00",
    ancillariesAmount: "0.00",
    taxesAmount: "20.00",
    totalAmount: "220.90",
    amountPaid: "220.90",
    amountRefunded: "0.00",
    metadata: {},
    lastSyncedAt: null,
    cancelledAt: null,
    version: 1,
    createdAt: at(-DAY),
    updatedAt: at(-DAY),
    confirmationHeld: false,
  } as unknown as BookingRow;
  const input = (row: BookingRow, scope: "customer" | "console"): CustomerBookingInput => ({
    booking: row,
    children: { travelers: [], contacts: [], segments: [], tickets: [], remarks: [], associatedRecords: [] },
    travelers: [],
    payments: [],
    policy: "issue_after_payment",
    minorUnits: 2,
    now,
    allowedActions: {} as CustomerBookingInput["allowedActions"],
    ancillaries: [],
    refunds: [],
    documents: [],
    cancelledBy: null,
    cancelReason: null,
    cancellationFacts: {
      cancelled: undefined,
      state: { kind: "none" },
      claimPending: false,
      payments: new Map(),
    },
    scope,
    amadeus: null,
    fareConditions: null,
    fareRules: null,
    syncStatus: "fresh",
    warnings: [],
  });

  it.each(["customer", "console"] as const)(
    "answers the row's supply id in %s scope, and never a label",
    (scope) => {
      const answer = toCustomerBooking(input({ ...booking, supplyId: SUPPLY_ID }, scope));
      expect(answer.supplyId).toBe(SUPPLY_ID);
      expect(answer).not.toHaveProperty("supplyLabel");
    },
  );

  it.each([null, undefined])("answers no supply id for a row without one (%s)", (supplyId) => {
    const answer = toCustomerBooking(input({ ...booking, supplyId }, "console"));
    expect(answer.id).toBe(booking.id);
    expect(answer).not.toHaveProperty("supplyId");
  });
});

describe("toCustomerBooking for a source Velexis supplies [OBE-150]", () => {
  const order = {
    order: { type: "flight-order", id: "eJzTd9cPNg" },
  } as unknown as CustomerBookingInput["amadeus"];
  const booking = {
    id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T4",
    environment: "test",
    reference: "VX7K2Q9P",
    channel: "storefront",
    customerId: null,
    status: "confirmed",
    supplier: AMADEUS_SUPPLIER,
    supplyId: "sup_0123456789ABCDEF",
    recordLocator: "QX8P4N",
    lastTicketingDate: null,
    ticketingDeadlineAt: null,
    issuedAt: null,
    tripType: "one_way",
    ticketingStatus: "issued",
    currency: "EUR",
    netBaseAmount: "180.00",
    netFeesAmount: "20.00",
    markupAmount: "20.90",
    feesAmount: "0.00",
    cardFeeAmount: "0.00",
    ancillariesAmount: "0.00",
    taxesAmount: "20.00",
    totalAmount: "220.90",
    amountPaid: "220.90",
    amountRefunded: "0.00",
    metadata: {},
    lastSyncedAt: null,
    cancelledAt: null,
    version: 1,
    createdAt: at(-DAY),
    updatedAt: at(-DAY),
    confirmationHeld: false,
  } as unknown as BookingRow;
  const ticket = {
    id: "tkt_01JA4CG3S8W1Z4C7F0H3L6P9T5",
    documentType: "ETICKET",
    documentNumber: "0571234567890",
    status: "ISSUED",
    amadeusTravelerId: "1",
    segmentIds: ["1"],
    issuedAt: at(-HOUR),
  } as unknown as CustomerBookingInput["children"]["tickets"][number];
  const input = (
    scope: "customer" | "console",
    velexisSource: boolean | undefined,
  ): CustomerBookingInput => ({
    booking,
    children: {
      travelers: [],
      contacts: [],
      segments: [],
      tickets: [ticket],
      remarks: [],
      associatedRecords: [],
    },
    travelers: [],
    payments: [],
    policy: "issue_after_payment",
    minorUnits: 2,
    now,
    allowedActions: {} as CustomerBookingInput["allowedActions"],
    ancillaries: [],
    refunds: [],
    documents: [],
    cancelledBy: null,
    cancelReason: null,
    cancellationFacts: {
      cancelled: undefined,
      state: { kind: "none" },
      claimPending: false,
      payments: new Map(),
    },
    scope,
    amadeus: order,
    fareConditions: null,
    fareRules: null,
    syncStatus: "fresh",
    warnings: [],
    velexisSource,
  });

  it("answers amadeus null in customer scope, and the order for an own source [OBE-150 AC1, AC3]", () => {
    expect(toCustomerBooking(input("customer", true)).amadeus).toBeNull();
    expect(toCustomerBooking(input("customer", false)).amadeus).toEqual(order);
    expect(toCustomerBooking(input("customer", undefined)).amadeus).toEqual(order);
  });

  it("keeps the order in console scope, which is OBE-152's", () => {
    expect(toCustomerBooking(input("console", true)).amadeus).toEqual(order);
  });

  it("answers tickets without an amadeus member for either kind of source [OBE-150 AC1]", () => {
    for (const velexisSource of [true, false]) {
      const answer = toCustomerBooking(input("customer", velexisSource));
      expect(answer.tickets).toHaveLength(1);
      expect(answer.tickets[0]).not.toHaveProperty("amadeus");
    }
    const tickets = customerTicketsOf([ticket], []);
    expect(tickets[0]).not.toHaveProperty("amadeus");
  });
});

describe("toCustomerBooking record locators by source [OBE-154]", () => {
  // A booking as its rows hold it: the supplier's record copied into bookings.record_locator (stored is_primary), the
  // airline's own reference stored as an airline record of its own, and the supplier's order number in
  // bookings.supplier_order_ref (OBE-125).
  const SUPPLIER_RECORD = "QX8P4R";
  const AIRLINE_RECORD = "AFX7Y2";
  const SUPPLIER_ORDER_REF = "SORD7731";
  const booking = {
    id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T6",
    environment: "test",
    reference: "VX7K2Q9R",
    channel: "storefront",
    customerId: null,
    status: "confirmed",
    supplier: AMADEUS_SUPPLIER,
    supplyId: "sup_0123456789ABCDEF",
    supplierOrderRef: SUPPLIER_ORDER_REF,
    recordLocator: SUPPLIER_RECORD,
    originSystemCode: "1A",
    lastTicketingDate: null,
    ticketingDeadlineAt: null,
    issuedAt: null,
    tripType: "one_way",
    ticketingStatus: "pending",
    currency: "EUR",
    netBaseAmount: "180.00",
    netFeesAmount: "20.00",
    markupAmount: "20.90",
    feesAmount: "0.00",
    cardFeeAmount: "0.00",
    ancillariesAmount: "0.00",
    taxesAmount: "20.00",
    totalAmount: "220.90",
    amountPaid: "220.90",
    amountRefunded: "0.00",
    metadata: {},
    lastSyncedAt: null,
    cancelledAt: null,
    version: 1,
    createdAt: at(-DAY),
    updatedAt: at(-DAY),
    confirmationHeld: false,
  } as unknown as BookingRow;
  const supplierRecord = {
    reference: SUPPLIER_RECORD,
    originSystemCode: "1A",
    creationDate: "2026-12-01T10:00:00.000",
    flightOfferId: "1",
    isPrimary: true,
  };
  const airlineRecord = {
    reference: AIRLINE_RECORD,
    originSystemCode: "AF",
    creationDate: "2026-12-01T10:00:05.000",
    flightOfferId: "1",
    isPrimary: false,
  };
  // The booking's flight, of the offer its records name (OBE-217: a Velexis source's records answer its position).
  const segment = {
    id: "seg_01JA4CG3S8W1Z4C7F0H3L6P9T7",
    amadeusFlightOfferId: "1",
    amadeusSegmentId: "1",
    itineraryIndex: 0,
    segmentIndex: 0,
    carrierCode: "AF",
    flightNumber: "1001",
    operatingCarrierCode: null,
    aircraftCode: null,
    departureIata: "CDG",
    departureTerminal: null,
    departureLocal: "2027-03-01T10:00:00",
    departureAt: new Date("2027-03-01T09:00:00Z"),
    arrivalIata: "NCE",
    arrivalTerminal: null,
    arrivalLocal: "2027-03-01T11:35:00",
    arrivalAt: new Date("2027-03-01T10:35:00Z"),
    durationMinutes: 95,
    numberOfStops: 0,
    cabin: "ECONOMY",
    bookingClass: "Y",
    fareBasis: null,
    brandedFare: null,
    includedCheckedBags: null,
    status: "confirmed",
    isFlown: false,
  } satisfies BookingSegmentRow;
  const input = (
    scope: "customer" | "console",
    velexisSource: boolean | undefined,
    associatedRecords: CustomerBookingInput["children"]["associatedRecords"],
  ): CustomerBookingInput => ({
    booking,
    children: {
      travelers: [],
      contacts: [],
      segments: [segment],
      tickets: [],
      remarks: [],
      associatedRecords,
    },
    travelers: [],
    payments: [],
    policy: "issue_after_payment",
    minorUnits: 2,
    now,
    allowedActions: {} as CustomerBookingInput["allowedActions"],
    ancillaries: [],
    refunds: [],
    documents: [],
    cancelledBy: null,
    cancelReason: null,
    cancellationFacts: {
      cancelled: undefined,
      state: { kind: "none" },
      claimPending: false,
      payments: new Map(),
    },
    scope,
    amadeus: null,
    fareConditions: null,
    fareRules: null,
    syncStatus: "fresh",
    warnings: [],
    velexisSource,
  });

  it("an own source lists every record with its kind and keeps its main locator [OBE-154 AC1]", () => {
    for (const velexisSource of [false, undefined]) {
      const answer = toCustomerBooking(input("customer", velexisSource, [supplierRecord, airlineRecord]));
      expect(answer.recordLocator).toBe(SUPPLIER_RECORD);
      expect(answer.recordLocators).toEqual([
        {
          reference: SUPPLIER_RECORD,
          originSystemCode: "1A",
          flightOfferId: "1",
          creationDate: "2026-12-01T10:00:00.000",
          primary: true,
          kind: "supplier",
        },
        {
          reference: AIRLINE_RECORD,
          originSystemCode: "AF",
          flightOfferId: "1",
          creationDate: "2026-12-01T10:00:05.000",
          primary: false,
          kind: "airline",
        },
      ]);
    }
  });

  it("a Velexis source lists the airline record only, as its main locator, in both scopes [OBE-154 AC1]", () => {
    for (const scope of ["customer", "console"] as const) {
      const answer = toCustomerBooking(input(scope, true, [supplierRecord, airlineRecord]));
      expect(answer.recordLocator).toBe(AIRLINE_RECORD);
      expect(answer.recordLocators).toEqual([
        {
          reference: AIRLINE_RECORD,
          originSystemCode: "AF",
          flightOfferId: "1",
          creationDate: "2026-12-01T10:00:05.000",
          primary: true,
          kind: "airline",
        },
      ]);
      // Neither the supplier's record nor its order number is anywhere in the answer.
      const text = JSON.stringify(answer);
      expect(text).not.toContain(SUPPLIER_RECORD);
      expect(text).not.toContain(SUPPLIER_ORDER_REF);
    }
  });

  it("a Velexis source before the airline gave its reference answers no main locator, never the supplier's", () => {
    const answer = toCustomerBooking(input("customer", true, [supplierRecord]));
    expect(answer.recordLocator).toBeNull();
    expect(answer.recordLocators).toEqual([]);
    expect(JSON.stringify(answer)).not.toContain(SUPPLIER_RECORD);
  });
});

describe("a ticketless booking built from rows [OBE-186]", () => {
  // The supplier's record copied into bookings.record_locator, and the airline's own reference as a record of its own.
  const SUPPLIER_RECORD = "QX8P4T";
  const AIRLINE_RECORD = "AFX7Y3";
  const booking = {
    id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T7",
    environment: "test",
    reference: "VX7K2Q9S",
    channel: "storefront",
    customerId: null,
    status: "ticketed",
    supplier: AMADEUS_SUPPLIER,
    supplyId: "sup_0123456789ABCDEF",
    recordLocator: SUPPLIER_RECORD,
    originSystemCode: "1A",
    contactEmail: "contact@example.com",
    lastTicketingDate: null,
    ticketingDeadlineAt: null,
    issuedAt: at(-HOUR),
    tripType: "one_way",
    ticketingStatus: "issued",
    ticketingNextAttemptAt: null,
    ticketingAttempts: 0,
    currency: "EUR",
    netBaseAmount: "180.00",
    netFeesAmount: "20.00",
    markupAmount: "20.90",
    feesAmount: "0.00",
    cardFeeAmount: "0.00",
    ancillariesAmount: "0.00",
    taxesAmount: "20.00",
    totalAmount: "220.90",
    amountPaid: "220.90",
    amountRefunded: "0.00",
    metadata: {},
    lastSyncedAt: null,
    cancelledAt: null,
    version: 3,
    createdAt: at(-DAY),
    updatedAt: at(-HOUR),
    confirmationHeld: false,
  } as unknown as BookingRow;
  const supplierRecord = {
    reference: SUPPLIER_RECORD,
    originSystemCode: "1A",
    creationDate: "2026-12-01T10:00:00.000",
    flightOfferId: "1",
    isPrimary: true,
  };
  const airlineRecord = {
    reference: AIRLINE_RECORD,
    originSystemCode: "AF",
    creationDate: "2026-12-01T10:00:05.000",
    flightOfferId: "1",
    isPrimary: false,
  };
  type TicketRow = BookingChildren["tickets"][number];
  const eTicket = {
    id: "tkt_01JA4CG3S8W1Z4C7F0H3L6P9T7",
    documentType: "ETICKET",
    documentNumber: "0571234567891",
    status: "ISSUED",
    amadeusTravelerId: "1",
    segmentIds: ["1"],
    issuedAt: at(-HOUR),
  } as unknown as TicketRow;
  const emd = {
    ...eTicket,
    id: "tkt_01JA4CG3S8W1Z4C7F0H3L6P9T8",
    documentType: "EMD",
  } as unknown as TicketRow;
  const children = (
    tickets: readonly TicketRow[],
    associatedRecords: BookingChildren["associatedRecords"] = [supplierRecord, airlineRecord],
  ): BookingChildren =>
    ({
      travelers: [{ amadeusTravelerId: "1", firstName: "ALEX", lastName: "TESTER" }],
      contacts: [
        { isPrimary: true, email: "alex@example.com", firstName: "Alex", lastName: "Tester", language: "en" },
      ],
      segments: [
        {
          departureIata: "CDG",
          arrivalIata: "JFK",
          departureLocal: "2027-03-01T10:00:00",
          arrivalLocal: "2027-03-01T12:35:00",
          carrierCode: "AF",
          flightNumber: "6",
        },
      ],
      tickets,
      remarks: [],
      associatedRecords,
    }) as unknown as BookingChildren;
  const input = (
    row: BookingRow,
    rows: BookingChildren,
    velexisSource: boolean | undefined = undefined,
  ): CustomerBookingInput => ({
    booking: row,
    // The answer's itineraries are not what these tests read: no segment rows.
    children: { ...rows, segments: [] },
    travelers: [],
    payments: [],
    policy: "issue_after_payment",
    minorUnits: 2,
    now,
    allowedActions: {} as CustomerBookingInput["allowedActions"],
    ancillaries: [],
    refunds: [],
    documents: [],
    cancelledBy: null,
    cancelReason: null,
    cancellationFacts: {
      cancelled: undefined,
      state: { kind: "none" },
      claimPending: false,
      payments: new Map(),
    },
    scope: "customer",
    amadeus: null,
    fareConditions: null,
    fareRules: null,
    syncStatus: "fresh",
    warnings: [],
    velexisSource,
  });
  const sentence = (reference: string) =>
    `Your booking is confirmed. The airline issues no e-ticket for it: use the airline reference ${reference} to check in.`;
  const noReference =
    "Your booking is confirmed. The airline issues no e-ticket for it: you check in with the airline's booking reference.";

  it("is ticketed without an e-ticket row, and nothing else is [OBE-186 step 2]", () => {
    expect(isTicketless("ticketed", [])).toBe(true);
    expect(isTicketless("ticketed", [emd])).toBe(true);
    expect(isTicketless("ticketed", [eTicket])).toBe(false);
    expect(isTicketless("ticketed", [emd, eTicket])).toBe(false);
    for (const status of ["pending", "confirmed", "partially_ticketed", "cancelled", "failed"]) {
      expect(isTicketless(status, [])).toBe(false);
    }
  });

  it("answers ticketless true and a line that names the main locator, an own source's record locator [OBE-186 AC1]", () => {
    for (const tickets of [[], [emd]]) {
      const answer = toCustomerBooking(input(booking, children(tickets)));
      expect(answer.status).toBe("ticketed");
      expect(answer.ticketing.ticketless).toBe(true);
      expect(answer.ticketing.message).toBe(sentence(SUPPLIER_RECORD));
      expect(answer.tickets.filter((ticket) => ticket.documentType === "ETICKET")).toEqual([]);
    }
  });

  it("names the airline's reference of a Velexis source, never the supplier's, and none before the airline gave one [OBE-186 step 2]", () => {
    const answer = toCustomerBooking(input(booking, children([]), true));
    expect(answer.ticketing).toMatchObject({ ticketless: true, message: sentence(AIRLINE_RECORD) });
    expect(JSON.stringify(answer)).not.toContain(SUPPLIER_RECORD);

    const before = toCustomerBooking(input(booking, children([], [supplierRecord]), true));
    expect(before.ticketing).toMatchObject({ ticketless: true, message: noReference });
    expect(JSON.stringify(before)).not.toContain(SUPPLIER_RECORD);
  });

  it("answers a booking with tickets as today, without the member [OBE-186 AC2]", () => {
    const answer = toCustomerBooking(input(booking, children([eTicket])));
    expect(answer.ticketing).not.toHaveProperty("ticketless");
    expect(answer.ticketing.message).toBe("Your booking is confirmed and your e-tickets are issued.");
    for (const status of ["confirmed", "partially_ticketed", "pending"]) {
      const other = toCustomerBooking(
        input({ ...booking, status, ticketingStatus: "pending" } as BookingRow, children([])),
      );
      expect(other.ticketing).not.toHaveProperty("ticketless");
    }
  });

  it("keeps OBE-143's held check before the ticketless line, and the returns for a pending, failed or cancelled booking before both [OBE-186 step 2]", () => {
    const held = toCustomerBooking(input({ ...booking, confirmationHeld: true } as BookingRow, children([])));
    expect(held.ticketing.message).toBe("We are finalising your booking.");
    const ticketless = { airlineReference: "AFX7Y3" };
    expect(ticketingMessageOf("ticketed", "issued", true, ticketless)).toBe(
      "We are finalising your booking.",
    );
    expect(ticketingMessageOf("pending", "pending", false, ticketless)).toBe(
      "We are confirming your booking with the airline.",
    );
    expect(ticketingMessageOf("failed", "not_applicable", false, ticketless)).toBeNull();
    expect(ticketingMessageOf("cancelled", "issued", false, ticketless)).toBeNull();
    // Only a ticketed booking reads the ticketless line.
    expect(ticketingMessageOf("confirmed", "pending", false, ticketless)).toBe(
      "Your booking is confirmed. E-tickets are being issued.",
    );
    expect(ticketingMessageOf("ticketed", "issued", false, ticketless)).toBe(sentence("AFX7Y3"));
  });

  it("gives the ticketing status the line without a reference, never the stored record locator [OBE-186 step 2]", () => {
    const status = (tickets: Parameters<typeof toTicketingStatus>[0]["tickets"]) =>
      toTicketingStatus({
        booking,
        policy: "issue_after_payment",
        requestedAt: null,
        lastAttemptAt: null,
        errorCode: null,
        tickets,
      });
    expect(status([]).message).toBe(noReference);
    expect(JSON.stringify(status([]))).not.toContain(SUPPLIER_RECORD);
    const issued = customerTicketsOf([eTicket], []);
    expect(status(issued).message).toBe("Your booking is confirmed and your e-tickets are issued.");
  });

  /** OrderRecorder.event around stand-ins: the repository answers the rows given, the outbox records its calls. */
  function eventHarness(row: BookingRow, rows: BookingChildren) {
    const enqueue = vi.fn((_trx: TenantTransaction, _message: Record<string, unknown>) => Promise.resolve());
    const insertEvent = vi.fn((_trx: TenantTransaction, _event: Record<string, unknown>) =>
      Promise.resolve(),
    );
    const afterBookingEvent = vi.fn(() => Promise.resolve());
    const settings: BookingSettingsRow = {
      ticketingPolicy: "issue_after_payment",
      paymentTiming: "pay_now",
      timeZone: "Europe/Paris",
      bookingQueueNumber: null,
      bookingQueueCategory: 0,
      defaultLocale: "en",
    };
    const recorder = new OrderRecorder(
      {
        insertEvent,
        booking: vi.fn(() => Promise.resolve(row)),
        children: vi.fn(() => Promise.resolve(rows)),
        settings: vi.fn(() => Promise.resolve(settings)),
      } as unknown as BookingsRepository,
      {} as BookingTravelerDocuments,
      { enqueue } as unknown as OutboxService,
      { newId: (prefix: string) => `${prefix}_${"1".padStart(26, "0")}` } as unknown as IdGenerator,
      { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
      { get: () => "example.test" } as unknown as ConfigService<SharedConfig, true>,
      { afterBookingEvent } as unknown as DocumentRequests,
      { require: () => ({ key: "alpha" }) } as unknown as TenantContext,
    );
    return { recorder, enqueue, insertEvent, afterBookingEvent };
  }

  /** A transaction whose one read, the booking's stored records (record-locators.ts), answers `records`. */
  const recordsTrx = (records: readonly Record<string, unknown>[]): TenantTransaction => {
    const query = {
      select: () => query,
      where: () => query,
      orderBy: () => query,
      execute: () => Promise.resolve(records.map((record) => ({ bookingId: booking.id, ...record }))),
    };
    return { selectFrom: () => query } as unknown as TenantTransaction;
  };

  const ticketedEvent = (extra: Record<string, unknown> = {}) => ({
    type: TICKETED_EVENT,
    actor: { type: "system", id: null },
    statusFrom: "confirmed",
    statusTo: "ticketed",
    summary: "Booking VX7K2Q9S ticketed.",
    visibleToCustomer: true,
    requestId: "req_01JA4CG3S8W1Z4C7F0H3L6P9T7",
    now,
    ...extra,
  });

  it("queues booking.confirmed_ticketless once, in place of booking.ticketed, with the airline's reference and no ticket [OBE-186 AC1]", async () => {
    const h = eventHarness(booking, children([]));

    await h.recorder.event({} as TenantTransaction, booking.id, ticketedEvent());

    expect(h.insertEvent).toHaveBeenCalledOnce();
    expect(h.afterBookingEvent).toHaveBeenCalledWith({}, booking.id, TICKETED_EVENT);
    expect(h.enqueue).toHaveBeenCalledOnce();
    expect(h.enqueue.mock.calls[0]?.[1]).toEqual({
      templateKey: "booking.confirmed_ticketless",
      to: "alex@example.com",
      locale: "en",
      customerId: null,
      bookingId: booking.id,
      // Once per booking: no version in the key.
      dedupeKey: `booking.confirmed_ticketless:${booking.id}`,
      data: {
        booking: {
          reference: "VX7K2Q9S",
          recordLocator: SUPPLIER_RECORD,
          url: `https://alpha.example.test/booking.html?id=${booking.id}`,
          total: { amount: "220.90", currency: "EUR" },
          contact: { firstName: "Alex", lastName: "Tester" },
          travellers: [{ firstName: "ALEX", lastName: "TESTER" }],
          segments: [
            {
              origin: "CDG",
              destination: "JFK",
              departureAt: "2027-03-01T10:00:00",
              arrivalAt: "2027-03-01T12:35:00",
              carrierCode: "AF",
              flightNumber: "6",
            },
          ],
        },
      },
    });
    expect(TICKETLESS_EMAIL).toBe("booking.confirmed_ticketless");
    expect(TEMPLATE_KEYS).toContain(TICKETLESS_EMAIL);
  });

  it("names a Velexis source's airline reference in the e-mail, never the supplier's [OBE-186 step 4]", async () => {
    const h = eventHarness(booking, children([]));

    await h.recorder.event(recordsTrx([supplierRecord, airlineRecord]), booking.id, {
      ...ticketedEvent(),
      velexisSource: true,
    });

    expect(h.enqueue.mock.calls.map(([, message]) => message["templateKey"])).toEqual([TICKETLESS_EMAIL]);
    expect(h.enqueue.mock.calls[0]?.[1]).toMatchObject({
      data: { booking: { recordLocator: AIRLINE_RECORD } },
    });
    expect(JSON.stringify(h.enqueue.mock.calls)).not.toContain(SUPPLIER_RECORD);
  });

  it("queues booking.ticketed for a booking with e-tickets as before, and nothing for one that is not ticketed [OBE-186 AC2]", async () => {
    const withTickets = eventHarness(booking, children([eTicket]));
    await withTickets.recorder.event({} as TenantTransaction, booking.id, ticketedEvent());
    expect(withTickets.enqueue).toHaveBeenCalledOnce();
    expect(withTickets.enqueue.mock.calls[0]?.[1]).toMatchObject({
      templateKey: "booking.ticketed",
      dedupeKey: `booking.ticketed:${booking.id}:v3`,
      data: { tickets: [{ number: "0571234567891", travellerName: "ALEX TESTER" }] },
    });

    for (const status of ["confirmed", "partially_ticketed"]) {
      const h = eventHarness({ ...booking, status } as BookingRow, children([]));
      await h.recorder.event({} as TenantTransaction, booking.id, ticketedEvent({ statusTo: status }));
      expect(h.enqueue).not.toHaveBeenCalled();
    }
  });

  it("queues no e-mail when the event asks for none, and none for another event [OBE-186 step 4]", async () => {
    const silent = eventHarness(booking, children([]));
    await silent.recorder.event(
      {} as TenantTransaction,
      booking.id,
      ticketedEvent({ notifyCustomer: false }),
    );
    expect(silent.enqueue).not.toHaveBeenCalled();
    expect(silent.afterBookingEvent).toHaveBeenCalledOnce();

    const other = eventHarness(booking, children([]));
    await other.recorder.event(
      {} as TenantTransaction,
      booking.id,
      ticketedEvent({ type: "booking.synced" }),
    );
    expect(other.enqueue).not.toHaveBeenCalled();
  });
});

describe("the ticketing status", () => {
  it("polls every 10 s while the create-order outcome is unknown, every 5 s while ticketing runs, never when final", () => {
    expect(pollAfterSecondsOf("pending", "pending")).toBe(10);
    expect(pollAfterSecondsOf("confirmed", "pending")).toBe(5);
    expect(pollAfterSecondsOf("confirmed", "in_progress")).toBe(5);
    expect(pollAfterSecondsOf("ticketed", "issued")).toBeNull();
    expect(pollAfterSecondsOf("confirmed", "manual_review")).toBeNull();
    expect(pollAfterSecondsOf("failed", "not_applicable")).toBeNull();
  });

  it("gives a failed booking's failure code and no polling", () => {
    const booking = {
      id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
      status: "failed",
      ticketingStatus: "not_applicable",
      ticketingDeadlineAt: null,
      issuedAt: null,
      ticketingNextAttemptAt: null,
      ticketingAttempts: 0,
      failureCode: "SUPPLIER_ERROR",
      lastSyncedAt: null,
    } as unknown as BookingRow;

    expect(
      toTicketingStatus({
        booking,
        policy: "issue_after_payment",
        requestedAt: null,
        lastAttemptAt: null,
        errorCode: null,
        tickets: [],
      }),
    ).toMatchObject({
      bookingStatus: "failed",
      status: "not_applicable",
      failureCode: "SUPPLIER_ERROR",
      pollAfterSeconds: null,
    });
  });
});

describe("the list cursors", () => {
  const fingerprint = listFingerprint({ list: "bookings", timeframe: "past", sort: "-departure" });
  const rows = [
    { id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2", sortKey: "2026-01-02T03:04:05.123456" },
    { id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T3", sortKey: "2026-01-01T03:04:05.000001" },
  ];

  it("starts the next page after the last row of this one, for the same filters only", () => {
    const { rows: page, page: info } = pageOf(rows, 1, fingerprint);

    expect(page).toEqual([rows[0]]);
    expect(info.limit).toBe(1);
    const cursor = info.nextCursor ?? "";
    expect(decodeListCursor(cursor, fingerprint)).toEqual({
      fingerprint,
      key: rows[0]?.sortKey,
      id: rows[0]?.id,
    });
    expect(pageOf(rows, 2, fingerprint).page.nextCursor).toBeNull();

    const other = listFingerprint({ list: "bookings", timeframe: "upcoming", sort: "departure" });
    for (const bad of [
      cursor,
      "",
      "not a cursor",
      Buffer.from("[1]").toString("base64url"),
      encodeListCursor({ fingerprint, key: "2026-01-01", id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2" }),
    ]) {
      const check = () => decodeListCursor(bad, bad === cursor ? other : fingerprint);
      expect(check).toThrow();
      try {
        check();
      } catch (error) {
        expect(isAppError(error) && error.code).toBe("VALIDATION_FAILED");
      }
    }
  });
});

describe("the cancellation of a booking (FIX-W28-CANCEL)", () => {
  const BOOKING_ID = "bkg_01JA4CG3S8W1Z4C7F0H3M6P9T2";
  const cancelledAt = at(-HOUR);
  const requestedAt = at(-HOUR - 60_000).toISOString();
  const event = (type: string, data: JsonObject, offsetMs = 0): CancellationEventRow => ({
    type,
    actorType: "customer",
    actorId: "cus_1",
    data,
    createdAt: at(-HOUR + offsetMs),
  });
  const refund = (patch: Partial<BookingRefundRow>): BookingRefundRow => ({
    id: "rfd_01JA4CG3S8W1Z4C7F0H3M6P9T2",
    paymentId: "pay_1",
    currency: "EUR",
    amount: "100.47",
    penaltyAmount: "25.00",
    reason: "customer_request",
    status: "succeeded",
    createdAt: cancelledAt,
    processedAt: cancelledAt,
    ...patch,
  });
  const facts = (patch: Partial<CancellationFacts> = {}): CancellationFacts => ({
    cancelled: undefined,
    state: { kind: "none" },
    claimPending: false,
    payments: new Map(),
    ...patch,
  });
  const input = (patch: Partial<CancellationInput> = {}): CancellationInput => ({
    booking: { id: BOOKING_ID, status: "cancelled", cancelledAt, amountPaid: "0.00" },
    cancelledBy: "customer",
    cancelReason: "illness",
    tickets: [],
    refunds: [],
    minorUnits: 2,
    facts: facts(),
    scope: "customer",
    ...patch,
  });
  /** The `booking.cancelled` event of a customer's cancellation that captured the kept amount of `pay_1`. */
  const captured = (extra: JsonObject = {}): CancellationEventRow =>
    event(CANCELLATION_EVENTS.cancelled, {
      cancelledBy: "customer",
      mode: "release",
      reasonCode: "illness",
      comment: "Sick",
      requestedAt,
      ticketsVoided: false,
      estimatedRefund: { amount: "100.47", currency: "EUR" },
      refundStatus: "pending",
      capturePaymentId: "pay_1",
      captureAmount: "25.00",
      releaseAmount: "100.47",
      ...extra,
    });

  it("[FIX-W28-CANCEL AC3] shows the customer's typed reason, comment, request time and estimate", () => {
    expect(cancellationOf(input({ facts: facts({ cancelled: captured() }) }))).toMatchObject({
      bookingId: BOOKING_ID,
      status: "cancelled",
      cancelledBy: "customer",
      reasonCode: "illness",
      comment: "Sick",
      requestedAt,
      cancelledAt: cancelledAt.toISOString(),
      estimatedRefund: { amount: "100.47", currency: "EUR" },
    });
    // An airline cancellation: its reason is the airline's (cancel_reason holds a text, not a code), no comment.
    expect(
      cancellationOf(
        input({
          cancelledBy: "airline",
          cancelReason: "Every segment of the order was cancelled by the airline.",
          facts: facts({ cancelled: event(CANCELLATION_EVENTS.cancelled, { cancelledBy: "airline" }) }),
        }),
      ),
    ).toMatchObject({ cancelledBy: "airline", reasonCode: "airline_request", comment: null, refund: null });
    expect(cancellationOf(input({ cancelReason: null }))?.reasonCode).toBe("other");
  });

  it("[FIX-W28-CANCEL AC1] shows a kept amount's capture pending, then the release as a succeeded refund", () => {
    const authorised = new Map([["pay_1", { status: "authorized", captureReviewed: false }]]);
    // Queued: pending, no refund yet.
    expect(
      cancellationOf(input({ facts: facts({ cancelled: captured(), payments: authorised }) })),
    ).toMatchObject({ refund: null, refundStatus: "pending" });
    // The payments queue gave up and alerted the staff.
    expect(
      cancellationOf(
        input({
          facts: facts({
            cancelled: captured(),
            payments: new Map([["pay_1", { status: "authorized", captureReviewed: true }]]),
          }),
        }),
      )?.refundStatus,
    ).toBe("manual_review");
    // Captured and released: the release is the refund, succeeded.
    const done = cancellationOf(
      input({
        refunds: [refund({})],
        facts: facts({
          cancelled: captured(),
          payments: new Map([["pay_1", { status: "captured", captureReviewed: false }]]),
        }),
      }),
    );
    expect(done).toMatchObject({
      refundStatus: "succeeded",
      refund: {
        id: "rfd_01JA4CG3S8W1Z4C7F0H3M6P9T2",
        paymentId: "pay_1",
        amount: { amount: "100.47", currency: "EUR" },
        penalty: { amount: "25.00", currency: "EUR" },
        status: "succeeded",
      },
    });
    // The authorisation lapsed or was cancelled before any capture: nothing was captured.
    expect(
      cancellationOf(
        input({
          facts: facts({
            cancelled: captured(),
            payments: new Map([["pay_1", { status: "canceled", captureReviewed: false }]]),
          }),
        }),
      )?.refundStatus,
    ).toBe("authorization_voided");
    // The whole authorisation kept: nothing goes back.
    expect(
      cancellationOf(input({ facts: facts({ cancelled: captured({ releaseAmount: "0.00" }) }) }))
        ?.refundStatus,
    ).toBe("not_applicable");
  });

  it("[FIX-W28-CANCEL AC1] says authorization_voided only once a void of an authorisation that kept nothing happened", () => {
    const voided = event(CANCELLATION_EVENTS.cancelled, {
      cancelledBy: "customer",
      reasonCode: "change_of_plans",
      refundStatus: "pending",
      voidPaymentId: "pay_2",
    });
    expect(
      cancellationOf(
        input({
          facts: facts({
            cancelled: voided,
            payments: new Map([["pay_2", { status: "canceled", captureReviewed: false }]]),
          }),
        }),
      ),
    ).toMatchObject({ refund: null, refundStatus: "authorization_voided" });
    expect(
      cancellationOf(
        input({
          facts: facts({
            cancelled: voided,
            payments: new Map([["pay_2", { status: "authorized", captureReviewed: false }]]),
          }),
        }),
      )?.refundStatus,
    ).toBe("pending");
  });

  it("[FIX-W28-CANCEL AC3] shows a request waiting for the staff and an undecided cancellation as pending", () => {
    const request = event(CANCELLATION_EVENTS.requested, {
      mode: "request_only",
      cause: "request_only",
      reasonCode: "duplicate_booking",
      comment: "Booked twice",
      requestedAt,
      amountPaid: "125.47",
      estimatedRefund: { amount: "0.00", currency: "EUR" },
    });
    const live = { id: BOOKING_ID, status: "ticketed", cancelledAt: null, amountPaid: "125.47" };
    expect(
      cancellationOf(
        input({ booking: live, cancelReason: null, facts: facts({ state: cancellationStateOf([request]) }) }),
      ),
    ).toEqual({
      bookingId: BOOKING_ID,
      status: "pending",
      requestedAt,
      cancelledAt: null,
      cancelledBy: "customer",
      reasonCode: "duplicate_booking",
      comment: "Booked twice",
      ticketsVoided: false,
      estimatedRefund: { amount: "0.00", currency: "EUR" },
      refund: null,
      refundStatus: "manual_review",
    });
    const flag = event(CANCELLATION_EVENTS.timeout, {
      mode: "release",
      reasonCode: "illness",
      comment: "Sick",
      estimate: { amountPaid: "125.47", estimatedRefund: "100.47", penalty: "0.00", otaFee: "25.00" },
      currency: "EUR",
      requestedAt,
      until: at(10 * 60_000).toISOString(),
      actor: { type: "customer", id: "cus_1" },
      requestId: "req_1",
    });
    expect(
      cancellationOf(input({ booking: live, facts: facts({ state: cancellationStateOf([flag]) }) })),
    ).toMatchObject({
      status: "pending",
      reasonCode: "illness",
      comment: "Sick",
      estimatedRefund: { amount: "100.47", currency: "EUR" },
      refundStatus: "pending",
    });
    // Nothing requested, or a DELETE the airline did not apply: no cancellation.
    expect(cancellationOf(input({ booking: live }))).toBeNull();
    expect(
      cancellationOf(
        input({
          booking: live,
          facts: facts({
            state: cancellationStateOf([event(CANCELLATION_EVENTS.notApplied, {}, 1), flag]),
          }),
        }),
      ),
    ).toBeNull();
  });

  it("[FIX-W36-OTA AC2] shows a staff member's request to the airline (request_only, no DELETE) as pending by the staff", () => {
    const request = event(CANCELLATION_EVENTS.requested, {
      mode: "request_only",
      cause: "request_only",
      cancelledBy: "staff",
      reasonCode: "customer_request",
      requestedAt,
      amountPaid: "125.47",
      estimatedRefund: { amount: "0.00", currency: "EUR" },
    });
    const live = { id: BOOKING_ID, status: "ticketed", cancelledAt: null, amountPaid: "125.47" };
    for (const scope of ["customer", "console"] as const) {
      expect(
        cancellationOf(
          input({
            booking: live,
            cancelReason: null,
            scope,
            facts: facts({ state: cancellationStateOf([request]) }),
          }),
        ),
      ).toEqual({
        bookingId: BOOKING_ID,
        status: "pending",
        requestedAt,
        cancelledAt: null,
        cancelledBy: "staff",
        reasonCode: "customer_request",
        comment: null,
        ticketsVoided: false,
        estimatedRefund: { amount: "0.00", currency: "EUR" },
        refund: null,
        refundStatus: "manual_review",
      });
    }
  });

  it("[FIX-W28-CANCEL AC3] never shows staff text in customer scope, and shows a staff member's reason in console scope", () => {
    const staff = event(CANCELLATION_EVENTS.cancelled, {
      cancelledBy: "staff",
      reason: "Duplicate of another booking (internal note)",
    });
    const base = {
      cancelledBy: "staff",
      cancelReason: "duplicate",
      facts: facts({ cancelled: staff }),
    } as const;
    expect(cancellationOf(input(base))).toMatchObject({ reasonCode: "duplicate", comment: null });
    expect(cancellationOf(input({ ...base, scope: "console" }))?.comment).toBe(
      "Duplicate of another booking (internal note)",
    );
  });

  it("[OBE-063 AC3] reads a staff cancellation's `<reasonCode>: <reason>`: the code everywhere, the text in console scope only", () => {
    const staff = {
      cancelledBy: "staff",
      cancelReason: "fraud: Card reported stolen by the issuer",
      // The customer-visible event names the code and never the staff member's text.
      facts: facts({
        cancelled: event(CANCELLATION_EVENTS.cancelled, { cancelledBy: "staff", reasonCode: "fraud" }),
      }),
    } as const;
    expect(cancellationOf(input(staff))).toMatchObject({
      cancelledBy: "staff",
      reasonCode: "fraud",
      comment: null,
    });
    expect(cancellationOf(input({ ...staff, scope: "console" }))).toMatchObject({
      reasonCode: "fraud",
      comment: "Card reported stolen by the issuer",
    });
    expect(cancelReasonParts("no_payment: Unpaid after 3 reminders")).toEqual({
      code: "no_payment",
      text: "Unpaid after 3 reminders",
    });
    expect(cancelReasonParts("illness")).toEqual({ code: "illness", text: null });
    expect(cancelReasonParts("Every segment was cancelled: by the airline")).toEqual({
      code: null,
      text: "Every segment was cancelled: by the airline",
    });
    expect(cancelReasonParts(null)).toEqual({ code: null, text: null });
  });

  it("shows an undecided staff cancellation (a DELETE without an answer) as the staff's, without its text", () => {
    const live = { id: BOOKING_ID, status: "ticketed", cancelledAt: null, amountPaid: "125.47" };
    const flag = event(CANCELLATION_EVENTS.timeout, {
      mode: "void",
      reasonCode: "fraud",
      estimate: { amountPaid: "125.47", estimatedRefund: "125.47", penalty: "0.00", otaFee: "0.00" },
      currency: "EUR",
      requestedAt,
      until: at(10 * 60_000).toISOString(),
      actor: { type: "staff", id: "stf_1" },
      requestId: "req_1",
      cancelledBy: "staff",
      staff: { reason: "Card reported stolen", refundMode: "full", notifyCustomer: true },
    });
    for (const scope of ["customer", "console"] as const) {
      const pending = cancellationOf(
        input({ booking: live, scope, facts: facts({ state: cancellationStateOf([flag]) }) }),
      );
      expect(pending).toMatchObject({
        status: "pending",
        cancelledBy: "staff",
        reasonCode: "fraud",
        comment: null,
      });
      expect(JSON.stringify(pending)).not.toContain("Card reported stolen");
    }
  });
});
