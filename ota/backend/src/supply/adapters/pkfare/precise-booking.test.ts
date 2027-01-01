// The PKFare adapter's pure PreciseBooking step (OBE-169 steps 4 to 6; precise-booking.ts): the request built from the
// consumed price reference (the stored copy of the recorded PrecisePricing answer, tools/pkfare-stub/fixtures/
// precise-pricing/success.json, the price of the search), the travellers and the booking's reference; the call log's
// copies of the request and of the answer; the code table of the answers (step 5); and the neutral order of the
// recorded answer that booked an order (precise-booking/success.json, step 6). The recorded files are read, never
// written; an answer or a solution changed here (a `lastTktTime`, an infant, no order number) is derived from a recorded
// one and named so. The travellers are synthetic: names of English letters and spaces within B062 and B064, a
// nationality, the gender `MALE` or `FEMALE` and a document valid six months after the last flight (point 3 (a) of the
// block's go note of 2026-12-22); their document numbers are made-up test values.
// 2027-01-01 (OBE-170, the B4 rider of the block's note of 2026-12-24): the created order's pay-by time is pinned on a
// derived answer with two `lastTktTime`s, the earlier of which it takes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../../../config";
import type { CreateOrderQuery, OrderTravelDocument, OrderTraveler } from "../../interface";
import { readPkfareOffer } from "./offer-reader";
import {
  bookingDocumentOf,
  bookingPayByOf,
  bookingRefusalOf,
  createdPkfareOrderOf,
  PKFARE_BOOKING_REJECTED_CODES,
  PKFARE_PRECISE_BOOKING_PATH,
  preciseBookingOf,
  recordedBookingData,
  recordedBookingRequest,
  type PkfareContact,
} from "./precise-booking";
import { priceReferenceOf } from "./price-reference";
import { storedPricingAnswerOf } from "./priced-offer-reader";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures");

type JsonObject = Record<string, unknown>;

/** The body of a recorded answer (a fresh copy for each call). */
function recordedBody(folder: string, scenario: string): { errorCode: string; data: JsonObject } {
  return (
    JSON.parse(readFileSync(join(FIXTURES, folder, `${scenario}.json`), "utf8")) as {
      body: { errorCode: string; data: JsonObject };
    }
  ).body;
}

/** The stored copy of the recorded PrecisePricing answer's solution: the re-priced offer's consumed reference. */
function pricedSolution(): JsonObject {
  const stored = storedPricingAnswerOf(recordedBody("precise-pricing", "success").data);
  if (stored === undefined) {
    throw new Error("the recorded pricing answer cannot be stored");
  }
  return stored.solution;
}

/** A made-up contact on reserved names: a mailbox of example.com and a number of Ofcom's drama range. */
const CONTACT: PkfareContact = { email: "bookings@ota.example.com", telCode: "44", mobile: "7700900123" };

/** Made-up document numbers (test values). */
const PASSPORT_NUMBER = "PX73920418";
const CARD_NUMBER = "IDK4417203";

const passport = (overrides: Partial<OrderTravelDocument> = {}): OrderTravelDocument => ({
  documentType: "PASSPORT",
  number: PASSPORT_NUMBER,
  expiryDate: "2031-05-01",
  issuanceCountry: "SE",
  nationality: "SE",
  holder: true,
  ...overrides,
});

const identityCard = (overrides: Partial<OrderTravelDocument> = {}): OrderTravelDocument => ({
  documentType: "IDENTITY_CARD",
  number: CARD_NUMBER,
  expiryDate: "2031-05-01",
  issuanceCountry: "MY",
  nationality: "MY",
  holder: true,
  ...overrides,
});

/** `document` without its member `member` (a document sent without it). */
function withoutMember(
  document: OrderTravelDocument,
  member: "nationality" | "expiryDate",
): OrderTravelDocument {
  return Object.fromEntries(
    Object.entries(document).filter(([key]) => key !== member),
  ) as unknown as OrderTravelDocument;
}

/** A checkout traveller as the completion opens it (in memory only). */
function traveller(overrides: Partial<OrderTraveler> = {}): OrderTraveler {
  return {
    travelerId: "1",
    firstName: "Alex",
    middleName: null,
    lastName: "Harrison",
    secondLastName: null,
    dateOfBirth: "1990-04-12",
    gender: "MALE",
    contact: null,
    documents: [passport()],
    discounts: [],
    loyaltyPrograms: null,
    emergencyContact: null,
    ...overrides,
  };
}

/** The Create order query of one offer, the stored `solution`, for `travelers`. */
function query(
  travelers: readonly OrderTraveler[],
  solution: JsonObject = pricedSolution(),
): CreateOrderQuery {
  return {
    offers: [{ supplierOfferRef: readPkfareOffer(solution)?.supplierOfferRef ?? "", payload: solution }],
    travelers,
    contacts: [],
    remarks: [],
    reference: "VXK7M2Q9",
    queue: null,
    queuingOfficeId: null,
    ownerOfficeId: null,
    issue: false,
  };
}

/** The request of `travelers`, which must be built. */
function built(travelers: readonly OrderTraveler[], solution?: JsonObject) {
  const prepared = preciseBookingOf(query(travelers, solution), CONTACT);
  if (prepared.kind !== "prepared") {
    throw new Error(`no request: ${prepared.reason}`);
  }
  return prepared;
}

describe("PreciseBooking's request (OBE-169 step 4)", () => {
  it("[OBE-169] books the consumed reference: its solutionId, fares and journeys, the travellers and our booking reference, with Velexis's contact", () => {
    const solution = pricedSolution();
    const reference = priceReferenceOf(solution);
    const { request } = built([traveller()], solution);

    expect(PKFARE_PRECISE_BOOKING_PATH).toBe("/json/preciseBooking_V8");
    expect(Object.keys(request.booking)).toEqual(["passengers", "solution", "buyerOrder", "contact"]);
    expect(request.booking.passengers).toEqual([
      {
        passengerIndex: 1,
        birthday: "1990-04-12",
        cardType: "P",
        cardNum: PASSPORT_NUMBER,
        cardExpiredDate: "2031-05-01",
        firstName: "ALEX",
        lastName: "HARRISON",
        nationality: "SE",
        psgType: "ADT",
        sex: "M",
      },
    ]);
    // The reference's solutionId and journeys as the re-price answered them, and the fares of that answer (PKF-033).
    expect(request.booking.solution).toEqual({
      solutionId: reference?.solutionId,
      fareType: solution["fareType"],
      adtFare: solution["adtFare"],
      adtTax: solution["adtTax"],
      chdFare: solution["chdFare"],
      chdTax: solution["chdTax"],
      journeys: reference?.journeys,
    });
    expect(request.booking.solution).not.toHaveProperty("multiTags");
    expect(request.booking.buyerOrder).toBe("VXK7M2Q9");
    // A35: Velexis's mailbox and number in every contact member; no name, postcode or address.
    expect(request.booking.contact).toEqual({
      email: "bookings@ota.example.com",
      telCode: "44",
      mobile: "7700900123",
      buyerEmail: "bookings@ota.example.com",
      buyerTelCode: "44",
      buyerMobile: "7700900123",
    });
  });

  it("[OBE-169] sends the name as OBE-221 counts it: the second last and the middle name after one space, in capitals; FEMALE as F", () => {
    const { request } = built([
      traveller({
        firstName: "Mary",
        middleName: "Ann",
        lastName: "Lopez",
        secondLastName: "Garcia",
        gender: "FEMALE",
      }),
    ]);
    expect(request.booking.passengers[0]).toMatchObject({
      firstName: "MARY ANN",
      lastName: "LOPEZ GARCIA",
      sex: "F",
    });
  });

  it("[OBE-169] sends a passport as P and any other identity document as O, the passport and the holder's first, never N (the lead's ruling 8)", () => {
    const of = (documents: OrderTravelDocument[]) =>
      built([traveller({ documents })]).request.booking.passengers[0];
    expect(of([identityCard()])).toMatchObject({ cardType: "O", cardNum: CARD_NUMBER, nationality: "MY" });
    expect(of([identityCard(), passport()])).toMatchObject({ cardType: "P", cardNum: PASSPORT_NUMBER });
    expect(of([passport({ number: "PX00000001", holder: false }), passport()])).toMatchObject({
      cardNum: PASSPORT_NUMBER,
    });
    // A document that is not an identity document is never sent.
    expect(bookingDocumentOf([{ ...passport(), documentType: "VISA" }])).toBeUndefined();
    for (const documents of [[passport()], [identityCard()], [identityCard(), passport()]]) {
      expect(bookingDocumentOf(documents)?.cardType).not.toBe("N");
    }
  });

  it("[OBE-169] numbers an adult and its infant as the offer reader does, the infant with its adult's index (B078, B079)", () => {
    // Derived from the recorded solution: one adult and one held infant (no recorded answer priced an infant).
    const solution = { ...pricedSolution(), infants: 1, infFare: 1.5, infTax: 0 };
    const { request } = built(
      [
        traveller({ travelerId: "2", firstName: "Sam", dateOfBirth: "2026-03-01", gender: "FEMALE" }),
        traveller(),
      ],
      solution,
    );
    expect(request.booking.passengers.map((passenger) => passenger.psgType)).toEqual(["ADT", "INF"]);
    expect(request.booking.passengers[0]).not.toHaveProperty("associatedPassengerIndex");
    expect(request.booking.passengers[1]).toMatchObject({
      passengerIndex: 2,
      associatedPassengerIndex: 1,
      firstName: "SAM",
      birthday: "2026-03-01",
    });
    expect(request.booking.solution).toMatchObject({ infFare: 1.5, infTax: 0 });
  });

  it("[OBE-169] builds no request that PreciseBooking would refuse or that guesses: one offer, a readable solution, every traveller complete", () => {
    const reason = (q: CreateOrderQuery) => {
      const prepared = preciseBookingOf(q, CONTACT);
      return prepared.kind === "unbuildable" ? prepared.reason : prepared.kind;
    };
    const one = query([traveller()]);
    expect(reason({ ...one, offers: [] })).toBe("not_one_offer");
    expect(reason({ ...one, offers: [...one.offers, ...one.offers] })).toBe("not_one_offer");
    expect(reason({ ...one, offers: [{ supplierOfferRef: "x", payload: { solutionId: "x" } }] })).toBe(
      "unreadable_solution",
    );
    expect(reason(query([traveller({ travelerId: "2" })]))).toBe("traveller_missing");
    for (const incomplete of [
      traveller({ gender: "UNSPECIFIED" }),
      traveller({ gender: null }),
      traveller({ firstName: " " }),
      traveller({ lastName: null }),
      traveller({ dateOfBirth: null }),
      traveller({ documents: [withoutMember(passport(), "nationality")] }),
      traveller({ documents: [withoutMember(passport(), "expiryDate")] }),
      traveller({ documents: [passport({ number: "" })] }),
    ]) {
      expect(reason(query([incomplete]))).toBe("traveller_incomplete");
    }
    expect(reason(query([traveller({ documents: [] })]))).toBe("no_identity_document");
  });

  it("[OBE-169 AC3] keeps in the call log's copy of the request nothing personal and no contact value", () => {
    const { request, recorded } = built([
      traveller({ middleName: "Ann", documents: [passport(), identityCard()] }),
    ]);
    expect(recorded).toEqual(recordedBookingRequest(request));
    expect(recorded).toEqual({
      booking: {
        passengers: [{ passengerIndex: 1, psgType: "ADT" }],
        solution: request.booking.solution,
        buyerOrder: "VXK7M2Q9",
      },
    });
    const text = JSON.stringify(recorded);
    for (const value of [
      PASSPORT_NUMBER,
      CARD_NUMBER,
      "ALEX",
      "HARRISON",
      "1990-04-12",
      "2031-05-01",
      "bookings@ota.example.com",
      "7700900123",
      "nationality",
      "contact",
      "cardNum",
    ]) {
      expect(text, value).not.toContain(value);
    }
  });
});

describe("PreciseBooking's code table (OBE-169 step 5)", () => {
  it("[OBE-169] answers rejected for the refusals that created no order, each with its public error", () => {
    expect(PKFARE_BOOKING_REJECTED_CODES).toEqual({
      B011: "SOLD_OUT",
      B005: "SUPPLIER_ERROR",
      B017: "PRICE_CHANGED",
      B029: "SUPPLIER_ERROR",
    });
    for (const [code, error] of Object.entries(PKFARE_BOOKING_REJECTED_CODES)) {
      expect(bookingRefusalOf(code), code).toEqual({ outcome: "rejected", code: error });
    }
    // The recorded refusal (PKF-130): B011.
    expect(bookingRefusalOf(recordedBody("precise-booking", "fare-unavailable").errorCode)).toEqual({
      outcome: "rejected",
      code: "SOLD_OUT",
    });
  });

  it("[OBE-169 AC2] answers unknown for the GDS's time-outs, B006, an unknown code and an answer without a code: the order may exist", () => {
    expect(bookingRefusalOf("B012")).toEqual({ outcome: "unknown", code: "SUPPLIER_TIMEOUT" });
    expect(bookingRefusalOf("B028")).toEqual({ outcome: "unknown", code: "SUPPLIER_TIMEOUT" });
    for (const code of [
      "B006",
      "B062",
      "B064",
      "B065",
      "B087",
      "P001",
      "P002",
      "S001",
      "B035",
      "ZZ99",
      // An unknown code that names a member every object inherits is no row of the table either (the review of
      // 2026-12-22).
      "constructor",
      "toString",
      "__proto__",
      "hasOwnProperty",
      null,
    ]) {
      expect(bookingRefusalOf(code), String(code)).toEqual({ outcome: "unknown", code: "SUPPLIER_ERROR" });
    }
  });
});

describe("PreciseBooking's created order (OBE-169 step 6)", () => {
  it("[OBE-169] reads the recorded answer that booked an order into the neutral order: its number, the booked offer, no locator, no ticket", () => {
    const data = recordedBody("precise-booking", "success").data;
    const order = createdPkfareOrderOf(data);
    const stored = storedPricingAnswerOf(data);

    expect(order).toEqual({
      supplierOrderRef: data["orderNum"],
      recordLocator: null,
      offers: [readPkfareOffer(stored?.solution)],
      travelerIds: ["1"],
      tickets: [],
      // No recorded answer holds `lastTktTime` (PKF-131): no pay-by time.
      payBy: null,
      snapshot: { orderNum: data["orderNum"], solution: stored?.solution },
      warnings: [],
    });
    // The snapshot is the allow-list copy: no `pnr` and no member of the answer beyond its order number and solution.
    expect(Object.keys(order?.snapshot ?? {})).toEqual(["orderNum", "solution"]);
    expect(Object.keys(data)).toContain("pnr");
  });

  it("[OBE-169] takes the earliest readable lastTktTime as the pay-by instant, and none when no flight names one (PKF-043)", () => {
    // Derived from the recorded answer: its flights with a latest ticketing time, as the page gives it (GMT).
    const data = recordedBody("precise-booking", "success").data;
    const flights = data["flights"] as JsonObject[];
    const withTimes = (...times: unknown[]): JsonObject => ({
      ...data,
      flights: times.map((lastTktTime, index) => ({ ...flights[0], flightId: `f${index}`, lastTktTime })),
    });
    expect(bookingPayByOf(withTimes("2027-02-16 23:59:00", "2027-02-15 08:30:00"))).toEqual({
      kind: "instant",
      at: "2027-02-15T08:30:00Z",
    });
    expect(bookingPayByOf(withTimes("2027-02-16 23:59"))).toEqual({
      kind: "instant",
      at: "2027-02-16T23:59:00Z",
    });
    expect(bookingPayByOf(withTimes("not a time", "2027-02-16 23:59:00"))).toEqual({
      kind: "instant",
      at: "2027-02-16T23:59:00Z",
    });
    expect(bookingPayByOf(withTimes("not a time"))).toBeNull();
    expect(bookingPayByOf(data)).toBeNull();
  });

  it("[OBE-170 B4] gives the created order the earliest lastTktTime of its answer's flights as its pay-by instant (a derived answer)", () => {
    // Derived at run time, never saved under fixtures/ (the block's note of 2026-12-24, points (2) and (3)): the
    // recorded answer that booked an order (precise-booking/success.json holds no lastTktTime, PKF-131) with its flight
    // given a latest ticketing time and a second flight, a copy of it under another id, given an earlier one (GMT, as
    // the page gives it). OBE-169's surviving mutation B4 (`payBy` dropped from the neutral order) fails here.
    const data = recordedBody("precise-booking", "success").data;
    const [flight] = data["flights"] as JsonObject[];
    const derived: JsonObject = {
      ...data,
      flights: [
        { ...flight, lastTktTime: "2027-02-16 23:59:00" },
        { ...flight, flightId: "derived-second-flight", lastTktTime: "2027-02-15 08:30:00" },
      ],
    };

    const order = createdPkfareOrderOf(derived);

    expect(order?.supplierOrderRef).toBe(data["orderNum"]);
    expect(order?.payBy).toEqual({ kind: "instant", at: "2027-02-15T08:30:00Z" });
  });

  it("[OBE-169 AC2] reads no order from an answer without an order number or a readable solution: the order may exist", () => {
    const data = recordedBody("precise-booking", "success").data;
    expect(createdPkfareOrderOf({ ...data, orderNum: "" })).toBeUndefined();
    expect(createdPkfareOrderOf({ ...data, orderNum: undefined })).toBeUndefined();
    expect(createdPkfareOrderOf({ ...data, solution: {} })).toBeUndefined();
    expect(createdPkfareOrderOf(undefined)).toBeUndefined();
  });

  it("[OBE-169 AC3] keeps in the call log's copy of the answer the order number, the solution's id and counts only", () => {
    const data = recordedBody("precise-booking", "success").data;
    const recorded = recordedBookingData(data);
    expect(recorded).toEqual({
      orderNum: data["orderNum"],
      solutionId: (data["solution"] as JsonObject)["solutionId"],
      flights: (data["flights"] as unknown[]).length,
      segments: (data["segments"] as unknown[]).length,
    });
    expect(recorded).not.toHaveProperty("pnr");
    expect(recordedBookingData(undefined)).toEqual({});
  });
});
