// Unit tests of the PKFare adapter's first offer reader (OBE-160 steps 5 and 8; offer-reader.ts) over the four recorded
// Shopping answers of X-057's set (tools/pkfare-stub/fixtures/shopping/): every solution becomes a stored payload, an
// allow-list copy with its flights and segments, and that payload reads back into a neutral offer with PKFare's
// `solutionId` as its reference, the price of PKF-056, the travellers of each type, its segments numbered inside the
// offer, and no change or refund condition, so the merge never removes it as a duplicate. A solution without a member
// the reader needs, or another supplier's payload, is unreadable: never guessed. The answers derived here (a member
// removed) are named as derived; the recorded files are read, never written.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../../../config";
import { likeForLikeKey } from "../../engine/merge";
import {
  readPkfareOffer,
  shoppingIndexOf,
  storedSolutionOf,
  PKFARE_OFFER_READER,
  PKFARE_SUPPLIER,
} from "./offer-reader";

const SHOPPING = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures", "shopping");

type JsonObject = Record<string, unknown>;

/** The `data` of a recorded Shopping answer (a fresh copy for each call). */
function recorded(scenario: string): JsonObject {
  const file = JSON.parse(readFileSync(join(SHOPPING, `${scenario}.json`), "utf8")) as {
    body: { errorCode: string; data: JsonObject };
  };
  expect(file.body.errorCode).toBe("0");
  return file.body.data;
}

/** The stored payloads of every solution of `data`, in the answer's order. */
function payloads(data: JsonObject): Array<JsonObject | undefined> {
  const index = shoppingIndexOf(data);
  return (data["solutions"] as unknown[]).map((solution) => storedSolutionOf(solution, index));
}

const solutionsOf = (data: JsonObject): JsonObject[] => data["solutions"] as JsonObject[];

describe("the recorded Shopping answers, read [OBE-160]", () => {
  it.each([
    ["success", 8, 1],
    ["tg-bkk-sin", 8, 1],
    ["uo-hkg-bkk-return", 35, 2],
    ["family-ak-kul-sin", 2, 1],
  ] as const)(
    "%s: each of its %i solutions is stored and read, in %i journeys",
    (scenario, solutions, journeys) => {
      const data = recorded(scenario);
      const stored = payloads(data);
      expect(stored).toHaveLength(solutions);
      stored.forEach((payload, position) => {
        const solution = solutionsOf(data)[position] as JsonObject;
        const offer = readPkfareOffer(payload);
        expect(offer).toBeDefined();
        // The reference is PKFare's solutionId, whole (PKF-022), and the content type OTHER (no supplier value).
        expect(offer?.supplierOfferRef).toBe(solution["solutionId"]);
        expect(offer?.source).toBe("OTHER");
        expect(offer?.price.currency).toBe("USD");
        expect(offer?.itineraries).toHaveLength(journeys);
        expect(offer?.validatingAirlineCodes).toEqual([solution["platingCarrier"]]);
        // Segments are numbered inside the offer, never by PKFare's segmentId (a hash).
        const segments = offer?.itineraries.flatMap((itinerary) => itinerary.segments) ?? [];
        expect(segments.map((segment) => segment.id)).toEqual(segments.map((_, index) => String(index + 1)));
        // Unknown conditions: such an offer has no like-for-like key, so the merge never removes it (OBE-117).
        expect(offer?.refundable).toBeNull();
        expect(offer?.changeable).toBeNull();
        expect(offer === undefined ? "" : likeForLikeKey(offer)).toBeNull();
        // No last ticketing date (PKF-026, PKF-131), even where a flight names a `lastTktTime` (the TG search).
        expect(offer?.lastTicketingDate).toBeNull();
        expect(offer?.lastTicketingDateTime).toBeNull();
        expect(offer?.upsellFlightOfferIds).toEqual([]);
      });
    },
  );

  it("reads the first solution of the main search as its segment, its price and its traveller", () => {
    const data = recorded("success");
    const offer = readPkfareOffer(payloads(data)[0]);
    const solution = solutionsOf(data)[0] as JsonObject;
    const flightId = (solution["journeys"] as Record<string, string[]>)["journey_0"]?.[0];
    const flight = (data["flights"] as JsonObject[]).find((entry) => entry["flightId"] === flightId);
    const segmentId = (flight?.["segmengtIds"] as string[])[0];
    const segment =
      (data["segments"] as JsonObject[]).find((entry) => entry["segmentId"] === segmentId) ?? {};
    expect(offer?.itineraries[0]?.segments[0]).toEqual({
      id: "1",
      departure: {
        iataCode: segment["departure"],
        terminal: segment["departureTerminal"] ?? null,
        at: `${String(segment["strDepartureDate"])}T${String(segment["strDepartureTime"])}:00`,
      },
      arrival: {
        iataCode: segment["arrival"],
        terminal: segment["arrivalTerminal"] ?? null,
        at: `${String(segment["strArrivalDate"])}T${String(segment["strArrivalTime"])}:00`,
      },
      carrierCode: segment["airline"],
      number: segment["flightNum"],
      operatingCarrier: null,
      aircraft: segment["equipment"],
      duration: expect.stringMatching(/^PT/),
      durationMinutes: segment["flightTime"],
      numberOfStops: 0,
      stops: [],
      co2Emissions: [],
      blacklistedInEU: undefined,
    });
    expect(offer?.itineraries[0]?.durationMinutes).toBe(flight?.["journeyTime"]);
    // PKF-056: fare plus tax, no fee in the answer; one adult.
    const total = (Number(solution["adtFare"]) * 100 + Number(solution["adtTax"]) * 100) / 100;
    expect(Number(offer?.price.total)).toBe(total);
    expect(offer?.price).toEqual({
      currency: "USD",
      total: offer?.price.total,
      base: String(solution["adtFare"]),
      grandTotal: offer?.price.total,
      fees: [],
    });
    expect(offer?.price.total).toMatch(/^\d+(\.\d+)?$/);
    expect(offer?.travelerPricings).toEqual([
      {
        travelerId: "1",
        travelerType: "ADULT",
        fareOption: "STANDARD",
        associatedAdultId: null,
        total: offer?.price.total,
        base: String(solution["adtFare"]),
        taxes: [],
        fareDetails: [
          {
            segmentId: "1",
            cabin: "ECONOMY",
            fareBasis: segment["fareBasis"],
            brandedFare: null,
            brandedFareLabel: null,
            bookingClass: segment["bookingCode"],
            isAllotment: undefined,
            checkedBags: null,
            cabinBags: null,
            amenities: [],
          },
        ],
      },
    ]);
  });

  it("reads the family search's adult, child and infant, each with its type's fare and tax, the infant with its adult", () => {
    const data = recorded("family-ak-kul-sin");
    const solution = solutionsOf(data)[0] as JsonObject;
    const offer = readPkfareOffer(payloads(data)[0]);
    expect(
      offer?.travelerPricings.map(({ travelerId, travelerType, associatedAdultId }) => ({
        travelerId,
        travelerType,
        associatedAdultId,
      })),
    ).toEqual([
      { travelerId: "1", travelerType: "ADULT", associatedAdultId: null },
      { travelerId: "2", travelerType: "CHILD", associatedAdultId: null },
      { travelerId: "3", travelerType: "HELD_INFANT", associatedAdultId: "1" },
    ]);
    const cents = (member: string): number => Math.round(Number(solution[member]) * 100);
    expect(offer?.travelerPricings.map((pricing) => Math.round(Number(pricing.total) * 100))).toEqual([
      cents("adtFare") + cents("adtTax"),
      cents("chdFare") + cents("chdTax"),
      cents("infFare") + cents("infTax"),
    ]);
    expect(Math.round(Number(offer?.price.total) * 100)).toBe(
      cents("adtFare") +
        cents("adtTax") +
        cents("chdFare") +
        cents("chdTax") +
        cents("infFare") +
        cents("infTax"),
    );
    expect(Math.round(Number(offer?.price.base) * 100)).toBe(
      cents("adtFare") + cents("chdFare") + cents("infFare"),
    );
  });

  it("reads a return as two itineraries, the second's segments numbered after the first's", () => {
    const offer = readPkfareOffer(payloads(recorded("uo-hkg-bkk-return"))[0]);
    expect(offer?.itineraries.map((itinerary) => itinerary.segments.map((segment) => segment.id))).toEqual([
      ["1"],
      ["2"],
    ]);
    expect(offer?.itineraries[0]?.segments[0]?.departure.iataCode).toBe("HKG");
    expect(offer?.itineraries[1]?.segments[0]?.arrival.iataCode).toBe("HKG");
  });

  it("stores an allow-list copy: the named members only, the flights and segments the solution names", () => {
    const data = recorded("tg-bkk-sin");
    const solution = solutionsOf(data)[0] as JsonObject;
    const stored = payloads(data)[0] ?? {};
    expect(Object.keys(stored).sort()).toEqual(
      [
        "solutionId",
        "solutionKey",
        "fareType",
        "currency",
        "platingCarrier",
        "adults",
        "children",
        "infants",
        "adtFare",
        "adtTax",
        "chdFare",
        "chdTax",
        "tktFee",
        "platformServiceFee",
        "merchantFee",
        "qCharge",
        "journeys",
        "baggageMap",
        "multiTags",
      ].sort(),
    );
    // Shopping's mini rules are for reference only (PKF-018): not kept.
    expect(stored).not.toHaveProperty("miniRuleMap");
    expect(stored["solutionId"]).toBe(solution["solutionId"]);
    const [journey] = stored["journeys"] as Array<{ flights: Array<{ segments: JsonObject[] }> }>;
    const [segment] = journey?.flights[0]?.segments ?? [];
    expect(Object.keys(segment ?? {})).not.toContain("departureDate");
    expect(segment).toHaveProperty("segmentId");
    // The copy is JSON: what the column stores reads back the same.
    expect(readPkfareOffer(JSON.parse(JSON.stringify(stored)))).toEqual(readPkfareOffer(stored));
  });
});

describe("an unreadable solution is dropped, never guessed [OBE-160]", () => {
  /** The main search's first solution with `change` applied to a copy: an answer derived here, not PKFare's. */
  function derived(change: (solution: JsonObject, data: JsonObject) => void): JsonObject | undefined {
    const data = recorded("success");
    const solution = solutionsOf(data)[0] as JsonObject;
    change(solution, data);
    const payload = storedSolutionOf(solution, shoppingIndexOf(data));
    return payload === undefined ? undefined : (readPkfareOffer(payload) as JsonObject | undefined);
  }

  it.each([
    ["without its solutionId", (solution: JsonObject) => delete solution["solutionId"]],
    ["without its currency", (solution: JsonObject) => delete solution["currency"]],
    ["in a currency that is no code", (solution: JsonObject) => (solution["currency"] = "dollars")],
    ["without its adults' fare", (solution: JsonObject) => delete solution["adtFare"]],
    ["with a negative tax", (solution: JsonObject) => (solution["adtTax"] = -1)],
    ["without its ticketing fee", (solution: JsonObject) => delete solution["tktFee"]],
    [
      "counting a child without the child's fare",
      (solution: JsonObject) => {
        solution["children"] = 1;
        delete solution["chdFare"];
      },
    ],
    [
      "with more infants than adults",
      (solution: JsonObject) => {
        solution["infants"] = 2;
        solution["infFare"] = 1;
        solution["infTax"] = 1;
      },
    ],
    ["without adults", (solution: JsonObject) => (solution["adults"] = 0)],
    ["without journeys", (solution: JsonObject) => delete solution["journeys"]],
    [
      "naming a flight the answer lacks",
      (solution: JsonObject) => {
        solution["journeys"] = { journey_0: ["no-such-flight"] };
      },
    ],
    [
      "naming a segment the answer lacks",
      (_solution: JsonObject, data: JsonObject) => {
        for (const flight of data["flights"] as JsonObject[]) {
          flight["segmengtIds"] = ["no-such-segment"];
        }
      },
    ],
    [
      "with a segment without its airport",
      (_solution: JsonObject, data: JsonObject) => {
        for (const segment of data["segments"] as JsonObject[]) {
          delete segment["departure"];
        }
      },
    ],
    [
      "with a segment at no real time",
      (_solution: JsonObject, data: JsonObject) => {
        for (const segment of data["segments"] as JsonObject[]) {
          segment["strDepartureTime"] = "24:00";
        }
      },
    ],
    [
      "with a segment without its flight number",
      (_solution: JsonObject, data: JsonObject) => {
        for (const segment of data["segments"] as JsonObject[]) {
          segment["flightNum"] = "";
        }
      },
    ],
  ] as const)("a solution %s", (_name, change) => {
    expect(derived(change)).toBeUndefined();
  });

  it("reads no other supplier's payload: an Amadeus offer, or none at all", () => {
    const amadeus = {
      type: "flight-offer",
      id: "1",
      source: "GDS",
      itineraries: [],
      price: { currency: "USD", total: "1.00", base: "1.00" },
    };
    for (const payload of [amadeus, null, "solution", [], {}]) {
      expect(PKFARE_OFFER_READER.readOffer(payload)).toBeUndefined();
    }
    expect(PKFARE_SUPPLIER).toBe("pkfare");
  });

  it("names the fees of PKF-056 in the price when the answer charges them", () => {
    const data = recorded("success");
    const solution = solutionsOf(data)[0] as JsonObject;
    // Derived: the recorded answers charge no fee.
    solution["tktFee"] = 2.5;
    solution["platformServiceFee"] = 1;
    solution["merchantFee"] = 0.75;
    solution["qCharge"] = 9;
    const offer = readPkfareOffer(storedSolutionOf(solution, shoppingIndexOf(data)));
    const fare = Math.round(Number(solution["adtFare"]) * 100) + Math.round(Number(solution["adtTax"]) * 100);
    // qCharge is for reference only; tktFee is per traveller.
    expect(Math.round(Number(offer?.price.total) * 100)).toBe(fare + 250 + 100 + 75);
    expect(offer?.price.fees).toEqual([
      { type: "TICKETING", amount: "2.5" },
      { type: "SUPPLIER", amount: "1" },
      { type: "FORM_OF_PAYMENT", amount: "0.75" },
    ]);
    expect(offer?.travelerPricings[0]?.total).toBe(offer === undefined ? "" : String(fare / 100));
  });
});
