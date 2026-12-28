// Unit tests of the PKFare adapter's priced-offer reader (OBE-162 step 5; priced-offer-reader.ts) over the two recorded
// PrecisePricing answers of X-057's set (tools/pkfare-stub/fixtures/precise-pricing/success.json and order-c.json, which
// price solution 1 of the main Shopping answer, AK892): the copy a priced offer stores (an allow-list copy, the
// `solutionId` whole, no mini rules, `baggages` or extras availability), that copy read back as the stored offer reader
// reads a stored offer (the price, the traveller, the segment, the cabin and booking code, the content type, no last
// ticketing date), the lenient reply, and the confirmation of the requested offer: by its segments, its travellers and
// its currency, with the booking code and the price free to change. The answers derived here (another flight, another
// currency, another booking code, two solutions) are named as derived; the recorded files are read, never written.
// 2026-12-18 (OBE-163): the reply's case pins PreciseBooking's requirements in place of OBE-162's none (an updated
// expectation); booking-requirements.test.ts tests the requirements themselves.
// 2026-12-22 (OBE-164 steps 2 and 3): the reply answers the fare rules' texts of the copy (`fareRuleTexts`), none for a
// copy without Penalty's texts, so the reply's case expects that member too (an updated expectation); added: the copy
// with Penalty's kept texts (`withStoredPenalty`) and their lenient reading.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../../../config";
import type { RequestedOffer } from "../../interface";
import { readPkfareOffer, shoppingIndexOf, storedSolutionOf } from "./offer-reader";
import { decodePkfarePriceReference } from "./price-reference";
import {
  confirmedPkfareOffersOf,
  confirmsOffer,
  PKFARE_PRICED_OFFER_READER,
  readPkfarePricingReply,
  storedPricingAnswerOf,
  withStoredPenalty,
} from "./priced-offer-reader";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures");

type JsonObject = Record<string, unknown>;

/** The `data` of a recorded answer (a fresh copy for each call). */
function recorded(folder: string, scenario: string): JsonObject {
  const file = JSON.parse(readFileSync(join(FIXTURES, folder, `${scenario}.json`), "utf8")) as {
    body: { errorCode: string; data: JsonObject };
  };
  expect(file.body.errorCode).toBe("0");
  return file.body.data;
}

/** The stored reference of solution `index` of the main recorded Shopping answer, as the search stores it. */
function shoppingReference(index: number): string {
  const data = recorded("shopping", "success");
  const solution = (data["solutions"] as unknown[])[index];
  const reference = readPkfareOffer(storedSolutionOf(solution, shoppingIndexOf(data)))?.supplierOfferRef;
  if (reference === undefined) {
    throw new Error("the recorded solution cannot be read");
  }
  return reference;
}

/** The requested offer: solution 1 of the main search (AK892), the one the recorded answers price. */
const requested = (overrides: Partial<RequestedOffer> = {}): RequestedOffer => ({
  id: "off_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
  supplierOfferRef: shoppingReference(1),
  currency: "USD",
  ...overrides,
});

/** The stored copy of a recorded answer, through JSON as the `jsonb` column gives it back. */
function storedCopy(scenario: string): { solution: JsonObject } {
  const stored = storedPricingAnswerOf(recorded("precise-pricing", scenario));
  return JSON.parse(JSON.stringify(stored)) as { solution: JsonObject };
}

describe("the copy a PKFare priced offer stores [OBE-162]", () => {
  it.each([
    ["success", "65.42", "13.8"],
    ["order-c", "64.09", "13.53"],
  ] as const)(
    "%s: an allow-list copy of the answer's solution, read as a stored offer (%s USD)",
    (scenario, total, fare) => {
      const data = recorded("precise-pricing", scenario);
      const stored = storedPricingAnswerOf(data);
      const solution = data["solution"] as JsonObject;

      expect(Object.keys(stored ?? {})).toEqual(["solution"]);
      // The solutionId whole: the single-use price reference OBE-169 books with.
      expect(stored?.solution["solutionId"]).toBe(solution["solutionId"]);
      expect(stored?.solution["solutionKey"]).toBe(solution["solutionKey"]);
      for (const member of ["miniRuleMap", "baggages", "bookingWithoutCard", "ancillaryAvailability"]) {
        expect(stored?.solution).not.toHaveProperty(member);
      }
      expect(stored).not.toHaveProperty("ancillaryAvailability");
      expect(stored?.solution["baggageMap"]).toBeDefined();
      // Its flights and segments inside its journey, the segments by PrecisePricing's `segmentIds`.
      expect(stored?.solution["journeys"]).toEqual([
        {
          flights: [
            expect.objectContaining({
              flightId: expect.any(String),
              segments: [expect.objectContaining({ airline: "AK", flightNum: "892", bookingCode: "X" })],
            }),
          ],
        },
      ]);

      const offer = readPkfareOffer(storedCopy(scenario).solution);
      expect(offer).toMatchObject({
        source: "OTHER",
        price: { currency: "USD", total, base: fare, grandTotal: total, fees: [] },
        validatingAirlineCodes: ["AK"],
        lastTicketingDate: null,
        lastTicketingDateTime: null,
        refundable: null,
        changeable: null,
      });
      expect(offer?.travelerPricings).toEqual([
        expect.objectContaining({
          travelerId: "1",
          travelerType: "ADULT",
          total,
          fareDetails: [expect.objectContaining({ cabin: "ECONOMY", bookingClass: "X" })],
        }),
      ]);
      expect(offer?.itineraries[0]?.segments).toEqual([
        expect.objectContaining({
          carrierCode: "AK",
          number: "892",
          departure: expect.objectContaining({ iataCode: "KUL", at: "2027-02-16T16:45:00" }),
          arrival: expect.objectContaining({ iataCode: "DMK", at: "2027-02-16T18:05:00" }),
        }),
      ]);
      // The copy names the solution's reference, whole.
      expect(decodePkfarePriceReference(offer?.supplierOfferRef)?.solutionId).toBe(solution["solutionId"]);
    },
  );

  it("copies nothing of an answer without a solution, or whose solution names a flight or segment it lacks", () => {
    const data = recorded("precise-pricing", "success");
    for (const nothing of [undefined, null, "x", [], {}, { ...data, solution: undefined }]) {
      expect(storedPricingAnswerOf(nothing)).toBeUndefined();
    }
    expect(storedPricingAnswerOf({ ...data, flights: [] })).toBeUndefined();
    expect(storedPricingAnswerOf({ ...data, segments: [] })).toBeUndefined();
  });
});

describe("the reply of a stored copy [OBE-162]", () => {
  // 2026-12-18 (OBE-163): the reply carries PreciseBooking's requirements (booking-requirements.ts), where OBE-162's
  // reply had none; its other members are as before.
  it("reads the copy's solution as its one confirmed payload, with PreciseBooking's requirements and no dictionaries, warnings or extras [OBE-163]", () => {
    const copy = storedCopy("success");
    expect(readPkfarePricingReply({ ...copy, velexis: { version: 2 } })).toEqual({
      data: { solution: copy.solution },
      flightOffers: [copy.solution],
      bookingRequirements: {
        emailAddressRequired: false,
        mobilePhoneNumberRequired: false,
        travelerRequirements: [
          { travelerId: "1", dateOfBirthRequired: true, genderRequired: true, documentRequired: true },
        ],
      },
      included: {},
      dictionaries: undefined,
      warnings: undefined,
      // OBE-164: a copy without Penalty's texts has none.
      fareRuleTexts: [],
    });
    expect(PKFARE_PRICED_OFFER_READER.readPricingReply).toBe(readPkfarePricingReply);
    expect(PKFARE_PRICED_OFFER_READER).not.toHaveProperty("extraChargesOf");
    expect(PKFARE_PRICED_OFFER_READER).not.toHaveProperty("carriesExtra");
  });

  it("reads anything else leniently, never throwing: nothing to confirm", () => {
    for (const nothing of [
      undefined,
      null,
      "x",
      [],
      {},
      { solution: "x" },
      { data: { flightOffers: [{}] } },
    ]) {
      expect(readPkfarePricingReply(nothing)).toMatchObject({
        data: {},
        flightOffers: [],
        included: {},
        fareRuleTexts: [],
      });
    }
  });
});

describe("the copy with Penalty's kept texts [OBE-164]", () => {
  const TEXT = "Be subjected to airline rules.;";

  it("stores the texts beside the solution's copy, and nothing else of Penalty's answer", () => {
    const copy = storedCopy("success");
    const stored = withStoredPenalty(copy, [TEXT]);

    expect(stored).toEqual({ solution: copy.solution, penalty: { penalties: [TEXT] } });
    expect(Object.keys(stored)).toEqual(["solution", "penalty"]);
    // The solution's copy of a PrecisePricing answer alone stays `{ solution }`.
    expect(Object.keys(storedPricingAnswerOf(recorded("precise-pricing", "success")) ?? {})).toEqual([
      "solution",
    ]);
  });

  it("reads them back, through JSON as the jsonb column gives them, as the fare rules' texts, the rest of the reply unchanged", () => {
    const copy = storedCopy("success");
    const stored = JSON.parse(
      JSON.stringify({ ...withStoredPenalty(copy, [TEXT, "Change: permitted."]), velexis: { version: 2 } }),
    ) as unknown;

    const reply = readPkfarePricingReply(stored);

    expect(reply.fareRuleTexts).toEqual([TEXT, "Change: permitted."]);
    expect({ ...reply, fareRuleTexts: [] }).toEqual(
      readPkfarePricingReply({ ...copy, velexis: { version: 2 } }),
    );
    expect(
      PKFARE_PRICED_OFFER_READER.confirmedOffers([requested()], reply)?.map((offer) => offer.payload),
    ).toEqual([copy.solution]);
  });

  it("reads them leniently: only texts it keeps, never throwing (derived)", () => {
    const copy = storedCopy("success");
    for (const [penalty, texts] of [
      [undefined, []],
      ["x", []],
      [{}, []],
      [{ penalties: TEXT }, []],
      [{ penalties: [TEXT, "", 1, "pkfare"] }, [TEXT]],
    ] as const) {
      expect(readPkfarePricingReply({ ...copy, penalty }).fareRuleTexts, JSON.stringify(penalty)).toEqual(
        texts,
      );
    }
  });
});

describe("the confirmation of the requested offer [OBE-162]", () => {
  it.each(["success", "order-c"])(
    "%s confirms the requested offer, which keeps its own reference",
    (scenario) => {
      const copy = storedCopy(scenario);
      const offer = requested();
      const confirmed = PKFARE_PRICED_OFFER_READER.confirmedOffers([offer], readPkfarePricingReply(copy));

      expect(confirmed).toEqual([
        {
          offerId: offer.id,
          supplierOfferRef: offer.supplierOfferRef,
          payload: copy.solution,
          parsed: readPkfareOffer(copy.solution),
        },
      ]);
    },
  );

  it("confirms an answer whose booking code changed (derived), and refuses another flight, currency or travellers", () => {
    const copy = storedCopy("success");
    const offer = requested();
    /** The copy with `change` applied to its one segment: an answer derived here. */
    const derived = (change: (segment: JsonObject) => void): JsonObject => {
      const solution = structuredClone(copy.solution);
      const journeys = solution["journeys"] as Array<{ flights: Array<{ segments: JsonObject[] }> }>;
      const segment = journeys[0]?.flights[0]?.segments[0];
      if (segment !== undefined) {
        change(segment);
      }
      return solution;
    };

    // The booking code may change: the offer is the same flight.
    expect(
      confirmedPkfareOffersOf(
        [offer],
        [
          derived((segment) => {
            segment["bookingCode"] = "Y";
          }),
        ],
      ),
    ).toHaveLength(1);
    // Another flight number, another departure time or another airport is another offer.
    for (const change of [
      (segment: JsonObject) => (segment["flightNum"] = "893"),
      (segment: JsonObject) => (segment["strDepartureTime"] = "17:45"),
      (segment: JsonObject) => (segment["arrival"] = "BKK"),
      (segment: JsonObject) => (segment["airline"] = "FD"),
    ]) {
      expect(confirmedPkfareOffersOf([offer], [derived(change)])).toBeUndefined();
    }
    // Another currency, other travellers, another requested offer (solution 0, AK880), two solutions, two offers.
    expect(confirmedPkfareOffersOf([{ ...offer, currency: "EUR" }], [copy.solution])).toBeUndefined();
    expect(confirmedPkfareOffersOf([offer], [{ ...copy.solution, currency: "EUR" }])).toBeUndefined();
    expect(confirmedPkfareOffersOf([offer], [{ ...copy.solution, adults: 2 }])).toBeUndefined();
    expect(
      confirmedPkfareOffersOf([requested({ supplierOfferRef: shoppingReference(0) })], [copy.solution]),
    ).toBeUndefined();
    expect(confirmedPkfareOffersOf([offer], [copy.solution, copy.solution])).toBeUndefined();
    expect(confirmedPkfareOffersOf([offer, offer], [copy.solution])).toBeUndefined();
    expect(confirmedPkfareOffersOf([offer], [])).toBeUndefined();
    // A requested reference that cannot be read back, and an answer that cannot be read.
    expect(confirmedPkfareOffersOf([{ ...offer, supplierOfferRef: "1" }], [copy.solution])).toBeUndefined();
    expect(confirmedPkfareOffersOf([offer], [{ ...copy.solution, currency: undefined }])).toBeUndefined();
  });

  it("compares segments, journeys and counts; the booking code is free", () => {
    const reference = decodePkfarePriceReference(shoppingReference(1));
    if (reference === undefined) {
      throw new Error("no reference");
    }
    const segment = reference.journeys["journey_0"]?.[0];
    if (segment === undefined) {
      throw new Error("no segment");
    }
    expect(confirmsOffer(reference, reference)).toBe(true);
    expect(
      confirmsOffer(reference, { ...reference, journeys: { journey_0: [{ ...segment, bookingCode: "Y" }] } }),
    ).toBe(true);
    expect(
      confirmsOffer(reference, {
        ...reference,
        journeys: { journey_0: [{ ...segment, departureDate: "2027-02-17" }] },
      }),
    ).toBe(false);
    expect(confirmsOffer(reference, { ...reference, journeys: { journey_0: [segment, segment] } })).toBe(
      false,
    );
    expect(confirmsOffer(reference, { ...reference, journeys: { journey_1: [segment] } })).toBe(false);
    expect(
      confirmsOffer(reference, { ...reference, journeys: { journey_0: [segment], journey_1: [segment] } }),
    ).toBe(false);
    expect(confirmsOffer(reference, { ...reference, children: 1 })).toBe(false);
    expect(confirmsOffer(reference, { ...reference, infants: 1 })).toBe(false);
  });
});
