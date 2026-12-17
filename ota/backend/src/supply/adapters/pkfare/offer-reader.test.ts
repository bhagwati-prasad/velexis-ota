// Unit tests of the PKFare adapter's first offer reader (OBE-160 steps 5 and 8; offer-reader.ts) over the four recorded
// Shopping answers of X-057's set (tools/pkfare-stub/fixtures/shopping/): every solution becomes a stored payload, an
// allow-list copy with its flights and segments, and that payload reads back into a neutral offer with PKFare's
// `solutionId` as its reference, the price of PKF-056, the travellers of each type, its segments numbered inside the
// offer, and no change or refund condition, so the merge never removes it as a duplicate. A solution without a member
// the reader needs, or another supplier's payload, is unreadable: never guessed. The answers derived here (a member
// removed) are named as derived; the recorded files are read, never written.
//
// 2026-12-17 (OBE-161; the lead's rulings in its block's note of 2026-12-17, point 3, after the owner's answer to
// question 6, "First release without low-cost"): the reader completes, so three expectations of OBE-160's cases change
// by design, each checking no less: the reference is the complete price reference, read back with PKFare's `solutionId`
// whole (price-reference.ts); the content type is the TG search's `GDS` (its one ContentSource tag) and `OTHER`
// elsewhere; and the first solution's fare detail has its cabin bags. OBE-161 adds the table of the content types,
// carriers, cabins and bags of the 53 recorded solutions (never `LCC`, no low-cost flag), OBE-117's like-for-like
// values, and the cases no recorded answer holds, on copies derived here (mixed cabins, other bag forms, other tags).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../../../config";
import { likeForLikeKey } from "../../engine/merge";
import type { NeutralBags, NeutralOffer } from "../../interface";
import {
  readPkfareOffer,
  shoppingIndexOf,
  storedSolutionOf,
  PKFARE_OFFER_READER,
  PKFARE_SUPPLIER,
} from "./offer-reader";
import { decodePkfarePriceReference } from "./price-reference";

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
    ["success", 8, 1, "OTHER"],
    ["tg-bkk-sin", 8, 1, "GDS"],
    ["uo-hkg-bkk-return", 35, 2, "OTHER"],
    ["family-ak-kul-sin", 2, 1, "OTHER"],
  ] as const)(
    "%s: each of its %i solutions is stored and read, in %i journeys",
    (scenario, solutions, journeys, source) => {
      const data = recorded(scenario);
      const stored = payloads(data);
      expect(stored).toHaveLength(solutions);
      stored.forEach((payload, position) => {
        const solution = solutionsOf(data)[position] as JsonObject;
        const offer = readPkfareOffer(payload);
        expect(offer).toBeDefined();
        // The reference is the complete price reference, with PKFare's solutionId whole (PKF-022) and its solutionKey
        // among its members; the content type the one ContentSource tag's GDS, else OTHER (OBE-161).
        expect(decodePkfarePriceReference(offer?.supplierOfferRef)).toMatchObject({
          solutionId: solution["solutionId"],
          solutionKey: solution["solutionKey"],
        });
        expect(offer?.source).toBe(source);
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
            // OBE-161: the recorded baggageMap names no checked bags of this solution ("baggageAmount" null) and one
            // cabin bag of 7 kg ("1PC", "7KG").
            checkedBags: null,
            cabinBags: { quantity: 1, weight: 7, weightUnit: "KG" },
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

// ---- OBE-161: the content type, the carriers, the cabins and the bags --------------------------------------------

/** Every member of the neutral offer, named once: it fails to compile when a member is added (a low-cost flag too). */
const OFFER_MEMBERS: { readonly [K in keyof Required<NeutralOffer>]: true } = {
  supplierOfferRef: true,
  source: true,
  itineraries: true,
  travelerPricings: true,
  price: true,
  validatingAirlineCodes: true,
  lastTicketingDate: true,
  lastTicketingDateTime: true,
  numberOfBookableSeats: true,
  instantTicketingRequired: true,
  paymentCardRequired: true,
  oneWay: true,
  isUpsellOffer: true,
  upsellFlightOfferIds: true,
  refundable: true,
  changeable: true,
};

/** Bags of `quantity` pieces, no weight. */
const pieces = (quantity: number): NeutralBags => ({ quantity, weight: null, weightUnit: null });
/** Bags of `quantity` pieces and `weight` kilograms. */
const kilos = (quantity: number, weight: number): NeutralBags => ({ quantity, weight, weightUnit: "KG" });

/** What the table expects of one recorded solution. */
interface Expected {
  readonly source: "GDS" | "OTHER";
  readonly plating: string;
  /** Each segment's marketing carrier, in order. */
  readonly carriers: readonly string[];
  /** Each traveller type's checked and cabin bags per segment, the same on every segment of these answers. */
  readonly checked: NeutralBags | null;
  readonly cabin: NeutralBags | null;
}

/** The UO return's solutions without tags (their inbound flight is SL's, their cabin bag "0PC" and "0KG"). */
const UO_UNTAGGED: ReadonlySet<number> = new Set([0, 5, 6, 7, 10, 11, 13, 17, 23, 25]);

/** The table of the 53 recorded solutions, by the recorded answers (ruling 3 (b) and (c) of the block's note). */
const TABLE: ReadonlyArray<{
  readonly scenario: string;
  readonly solutions: number;
  readonly types: readonly string[];
  readonly expected: (position: number) => Expected;
}> = [
  {
    // AK, Kuala Lumpur to Don Mueang: no tag; the checked bags unknown (null) but at position 5 ("0PC").
    scenario: "success",
    solutions: 8,
    types: ["ADULT"],
    expected: (position) => ({
      source: "OTHER",
      plating: "AK",
      carriers: ["AK"],
      checked: position === 5 ? pieces(0) : null,
      cabin: position === 5 ? kilos(0, 0) : kilos(1, 7),
    }),
  },
  {
    // TG and EK, Bangkok to Singapore: every solution tagged ContentSource GDS; the two connections plated by EK.
    scenario: "tg-bkk-sin",
    solutions: 8,
    types: ["ADULT"],
    expected: (position) =>
      position === 4 || position === 7
        ? { source: "GDS", plating: "EK", carriers: ["TG", "EK"], checked: pieces(2), cabin: kilos(1, 7) }
        : { source: "GDS", plating: "TG", carriers: ["TG"], checked: pieces(1), cabin: kilos(1, 7) },
  },
  {
    // UO, a return Hong Kong to Bangkok: 25 solutions tagged ContentSource WEBSITE, 10 without tags.
    scenario: "uo-hkg-bkk-return",
    solutions: 35,
    types: ["ADULT"],
    expected: (position) =>
      UO_UNTAGGED.has(position)
        ? { source: "OTHER", plating: "UO", carriers: ["UO", "SL"], checked: pieces(0), cabin: kilos(0, 0) }
        : { source: "OTHER", plating: "UO", carriers: ["UO", "UO"], checked: pieces(0), cabin: pieces(0) },
  },
  {
    // AK, Kuala Lumpur to Singapore, an adult, a child and an infant: no tag; "0PC" checked for each type.
    scenario: "family-ak-kul-sin",
    solutions: 2,
    types: ["ADULT", "CHILD", "HELD_INFANT"],
    expected: () => ({
      source: "OTHER",
      plating: "AK",
      carriers: ["AK"],
      checked: pieces(0),
      cabin: kilos(1, 7),
    }),
  },
];

describe("the recorded Shopping answers: content type, carriers, cabins and bags [OBE-161]", () => {
  it("covers the 53 recorded solutions", () => {
    expect(TABLE.reduce((sum, { solutions }) => sum + solutions, 0)).toBe(53);
  });

  it.each(TABLE)(
    "$scenario: each offer's content type is GDS or OTHER as its ContentSource tag says, never LCC, with no low-cost flag [OBE-161 AC3]",
    ({ scenario, solutions, expected }) => {
      const stored = payloads(recorded(scenario));
      expect(stored).toHaveLength(solutions);
      stored.forEach((payload, position) => {
        const offer = readPkfareOffer(payload);
        expect(offer?.source).toBe(expected(position).source);
        expect(["GDS", "NDC", "LCC", "OTHER"]).toContain(offer?.source);
        expect(offer?.source).not.toBe("LCC");
        // No low-cost flag: the offer has the neutral offer's members and no other (the owner's answer to question 6).
        expect(Object.keys(offer ?? {}).sort()).toEqual(Object.keys(OFFER_MEMBERS).sort());
        expect(offer).not.toHaveProperty("lowCost");
      });
    },
  );

  it("reads the UO return's 25 WEBSITE tags and the TG search's 8 GDS tags from the stored copy [OBE-161 AC3]", () => {
    const tagsOf = (scenario: string): Array<string | undefined> =>
      payloads(recorded(scenario)).map((payload) => {
        const tags = (payload?.["multiTags"] as Record<string, Array<{ tagCode: string }>> | undefined)?.[
          "ContentSource"
        ];
        return tags?.map((tag) => tag.tagCode).join(",");
      });
    const uo = tagsOf("uo-hkg-bkk-return");
    expect(uo.filter((code) => code === "WEBSITE")).toHaveLength(25);
    expect(uo.filter((code) => code === undefined)).toHaveLength(10);
    expect(tagsOf("tg-bkk-sin")).toEqual(Array.from({ length: 8 }, () => "GDS"));
    expect(tagsOf("success").every((code) => code === undefined)).toBe(true);
    expect(tagsOf("family-ak-kul-sin").every((code) => code === undefined)).toBe(true);
  });

  it.each(TABLE)(
    "$scenario: reads each offer's carriers, cabins and included bags as the recorded answer states them [OBE-161 AC2]",
    ({ scenario, types, expected }) => {
      payloads(recorded(scenario)).forEach((payload, position) => {
        const offer = readPkfareOffer(payload);
        const want = expected(position);
        const segments = offer?.itineraries.flatMap((itinerary) => itinerary.segments) ?? [];
        expect({ position, plating: offer?.validatingAirlineCodes }).toEqual({
          position,
          plating: [want.plating],
        });
        expect({ position, carriers: segments.map((segment) => segment.carrierCode) }).toEqual({
          position,
          carriers: want.carriers,
        });
        expect(offer?.travelerPricings.map((pricing) => pricing.travelerType)).toEqual(types);
        for (const pricing of offer?.travelerPricings ?? []) {
          expect({ position, type: pricing.travelerType, details: pricing.fareDetails }).toEqual({
            position,
            type: pricing.travelerType,
            details: segments.map((segment) =>
              expect.objectContaining({
                segmentId: segment.id,
                cabin: "ECONOMY",
                checkedBags: want.checked,
                cabinBags: want.cabin,
              }),
            ),
          });
        }
      });
    },
  );

  it("gives OBE-117's like-for-like key every value it compares; the conditions stay unknown, so the key stays null [OBE-161 AC2]", () => {
    const data = recorded("tg-bkk-sin");
    const offer = readPkfareOffer(payloads(data)[4]);
    expect(offer).toBeDefined();
    if (offer === undefined) {
      return;
    }
    // As read: Shopping's mini rules are for reference only (PKF-018), so no condition and no key.
    expect([offer.refundable, offer.changeable, likeForLikeKey(offer)]).toEqual([null, null, null]);
    // A test copy with both conditions set: the key holds each segment's carrier, number, airports and local times, and
    // the traveller's cabin and checked bags, as the recorded answer states them.
    const solution = solutionsOf(data)[4] as JsonObject;
    const flightIds = (solution["journeys"] as Record<string, string[]>)["journey_0"] ?? [];
    const recordedSegments = flightIds
      .flatMap(
        (flightId) =>
          (data["flights"] as JsonObject[]).find((flight) => flight["flightId"] === flightId)?.[
            "segmengtIds"
          ] as string[],
      )
      .map((segmentId) =>
        (data["segments"] as JsonObject[]).find((segment) => segment["segmentId"] === segmentId),
      );
    const key = likeForLikeKey({ ...offer, refundable: false, changeable: true });
    expect(JSON.parse(key ?? "null")).toEqual([
      [
        recordedSegments.map((segment) => [
          segment?.["airline"],
          segment?.["flightNum"],
          segment?.["departure"],
          `${String(segment?.["strDepartureDate"])}T${String(segment?.["strDepartureTime"])}:00`,
          segment?.["arrival"],
          `${String(segment?.["strArrivalDate"])}T${String(segment?.["strArrivalTime"])}:00`,
          [JSON.stringify(["ADULT", "ECONOMY", [2, null, null]])],
        ]),
      ],
      false,
      true,
    ]);
    // The bags take part: the same flights with one checked bag fewer have another key.
    const fewer: NeutralOffer = {
      ...offer,
      refundable: false,
      changeable: true,
      travelerPricings: offer.travelerPricings.map((pricing) => ({
        ...pricing,
        fareDetails: pricing.fareDetails.map((detail) => ({ ...detail, checkedBags: pieces(1) })),
      })),
    };
    expect(likeForLikeKey(fewer)).not.toBe(key);
  });
});

describe("the cases no recorded answer holds, on copies derived here [OBE-161]", () => {
  /** The stored payload of the recorded solution at `position` of `scenario`, with `change` applied to a copy. */
  function derived(
    scenario: string,
    position: number,
    change: (solution: JsonObject, data: JsonObject) => void,
  ): NeutralOffer | undefined {
    const data = recorded(scenario);
    const solution = solutionsOf(data)[position] as JsonObject;
    change(solution, data);
    return readPkfareOffer(storedSolutionOf(solution, shoppingIndexOf(data)));
  }

  /** The recorded segment of `data` that the flight of `solution`'s first journey names at `index`. */
  function segmentAt(data: JsonObject, solution: JsonObject, index: number): JsonObject | undefined {
    const [flightId] = (solution["journeys"] as Record<string, string[]>)["journey_0"] ?? [];
    const flight = (data["flights"] as JsonObject[]).find((entry) => entry["flightId"] === flightId);
    const segmentId = (flight?.["segmengtIds"] as string[] | undefined)?.[index];
    return (data["segments"] as JsonObject[]).find((entry) => entry["segmentId"] === segmentId);
  }

  it("mixed cabins (derived: a TG connection with its second segment in BUSINESS) are read per segment [OBE-161 AC2]", () => {
    const recordedOffer = readPkfareOffer(payloads(recorded("tg-bkk-sin"))[4]);
    const offer = derived("tg-bkk-sin", 4, (solution, data) => {
      const second = segmentAt(data, solution, 1);
      if (second !== undefined) {
        second["cabinClass"] = "BUSINESS";
      }
    });
    expect(offer?.travelerPricings[0]?.fareDetails.map((detail) => detail.cabin)).toEqual([
      "ECONOMY",
      "BUSINESS",
    ]);
    // The cabin is no member of the price reference: it names the same offer.
    expect(offer?.supplierOfferRef).toBe(recordedOffer?.supplierOfferRef);
  });

  it.each([
    ["Business", "BUSINESS"],
    ["PREMIUM ECONOMY", "PREMIUM_ECONOMY"],
    ["first", "FIRST"],
    ["Super", null],
    ["", null],
  ] as const)("a cabin word %s (derived) is read as %s, never guessed [OBE-161 AC2]", (word, cabin) => {
    const offer = derived("success", 0, (solution, data) => {
      const segment = segmentAt(data, solution, 0);
      if (segment !== undefined) {
        segment["cabinClass"] = word;
      }
    });
    expect(offer).toBeDefined();
    expect(offer?.travelerPricings[0]?.fareDetails[0]?.cabin).toBe(cabin);
  });

  it.each([
    [
      "checked pieces and a weight in kilograms",
      { baggageAmount: "2PC", baggageWeight: "23KG" },
      { quantity: 2, weight: 23, weightUnit: "KG" },
      kilos(1, 7),
    ],
    [
      "a weight in pounds alone",
      { baggageWeight: "50LB" },
      { quantity: null, weight: 50, weightUnit: "LB" },
      kilos(1, 7),
    ],
    ["a weight in the pieces' member", { baggageAmount: "20KG" }, null, kilos(1, 7)],
    ["pieces with a space", { baggageAmount: "1 PC" }, null, kilos(1, 7)],
    ["pieces in small letters", { baggageAmount: "1pc" }, null, kilos(1, 7)],
    ["a weight that is no number", { baggageAmount: "1PC", baggageWeight: "heavy" }, pieces(1), kilos(1, 7)],
    ["a cabin weight in small letters", { carryOnWeight: "7 kg" }, null, pieces(1)],
    ["a cabin weight that is no whole number", { carryOnWeight: "7.5KG" }, null, pieces(1)],
    ["no cabin bag value", { carryOnAmount: null, carryOnWeight: null }, null, null],
  ] as const)(
    "bags (derived: %s) are read in the forms of the answer only, else null [OBE-161 AC2]",
    (_name, entry, checked, cabin) => {
      const offer = derived("success", 0, (solution) => {
        const map = solution["baggageMap"] as Record<string, JsonObject[]>;
        Object.assign(map["ADT"]?.[0] ?? {}, entry);
      });
      expect(offer).toBeDefined();
      expect(offer?.travelerPricings[0]?.fareDetails[0]).toMatchObject({
        checkedBags: checked,
        cabinBags: cabin,
      });
    },
  );

  it.each([
    [
      "two entries name the segment",
      (map: Record<string, JsonObject[]>) => {
        map["ADT"]?.push({ ...map["ADT"]?.[0], baggageAmount: "2PC" });
      },
    ],
    [
      "no entry names the segment",
      (map: Record<string, JsonObject[]>) => {
        for (const entry of map["ADT"] ?? []) {
          entry["segmentIndexList"] = [2];
        }
      },
    ],
    [
      "the traveller type has no entry",
      (map: Record<string, JsonObject[]>) => {
        delete map["ADT"];
      },
    ],
  ] as const)(
    "when %s (derived), the bags are unknown and the offer is read [OBE-161 AC2]",
    (_name, change) => {
      const offer = derived("success", 0, (solution) =>
        change(solution["baggageMap"] as Record<string, JsonObject[]>),
      );
      expect(offer).toBeDefined();
      expect(offer?.travelerPricings[0]?.fareDetails[0]).toMatchObject({
        checkedBags: null,
        cabinBags: null,
      });
    },
  );

  it("an answer without baggageMap (derived) is read with unknown bags [OBE-161 AC2]", () => {
    const offer = derived("success", 0, (solution) => delete solution["baggageMap"]);
    expect(offer?.travelerPricings[0]?.fareDetails[0]).toMatchObject({ checkedBags: null, cabinBags: null });
  });

  it.each([
    ["one tag NDC", "NDC", [{ tagCode: "NDC", tagName: "NDC" }]],
    ["one tag GDS", "GDS", [{ tagCode: "GDS", tagName: "GDS" }]],
    ["one tag LCC", "OTHER", [{ tagCode: "LCC", tagName: "LCC" }]],
    ["one tag THIRD_API", "OTHER", [{ tagCode: "THIRD_API", tagName: "third" }]],
    ["one tag WEBSITE", "OTHER", [{ tagCode: "WEBSITE", tagName: "website" }]],
    ["one tag gds in small letters", "OTHER", [{ tagCode: "gds", tagName: "gds" }]],
    [
      "two tags GDS and NDC",
      "OTHER",
      [
        { tagCode: "GDS", tagName: "GDS" },
        { tagCode: "NDC", tagName: "NDC" },
      ],
    ],
    ["no tag", "OTHER", []],
  ] as const)(
    "a ContentSource of %s (derived) gives %s, never LCC, and drops no offer [OBE-161 AC3]",
    (_name, source, tags) => {
      const offer = derived("success", 0, (solution) => {
        solution["multiTags"] = { ContentSource: tags.map((tag) => ({ ...tag })) };
      });
      expect(offer).toBeDefined();
      expect(offer?.source).toBe(source);
      expect(offer).not.toHaveProperty("lowCost");
    },
  );

  it("other tag types (derived) leave the content type OTHER [OBE-161 AC3]", () => {
    const offer = derived("success", 0, (solution) => {
      solution["multiTags"] = { SplitOrder: [{ tagCode: "NO", tagName: "split not allowed" }] };
    });
    expect(offer?.source).toBe("OTHER");
  });
});

describe("the reader refuses a row of another supplier [OBE-161 AC4]", () => {
  it("reads no recorded Amadeus offer, and a PKFare payload's reference names PKFare's solution only [OBE-161 AC4]", () => {
    const amadeus = (
      JSON.parse(
        readFileSync(
          join(
            APP_DIR,
            "..",
            "..",
            "tools",
            "amadeus-stub",
            "fixtures",
            "flight-offers-search",
            "success.json",
          ),
          "utf8",
        ),
      ) as { body: { data: unknown[] } }
    ).body.data;
    expect(amadeus.length).toBeGreaterThan(0);
    for (const payload of amadeus) {
      expect(PKFARE_OFFER_READER.readOffer(payload)).toBeUndefined();
    }
    // An Amadeus offer id is no PKFare reference.
    expect(decodePkfarePriceReference("1")).toBeUndefined();
  });
});
