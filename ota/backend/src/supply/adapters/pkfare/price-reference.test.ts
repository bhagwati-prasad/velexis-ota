// Unit tests of the complete price reference of a PKFare offer (OBE-161 step 3 and acceptance 1; price-reference.ts):
// built from a stored row alone, for every solution of the four recorded Shopping answers of X-057's set
// (tools/pkfare-stub/fixtures/shopping/), it names what PrecisePricing names the offer by, as the recorded answer states
// it, and the solution that the recorded PrecisePricing answer priced; it reads back from its text, and any other text is
// refused. The answers derived here (a member removed or changed) are named as derived; the recorded files are read,
// never written.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../../../config";
import { readPkfareOffer, shoppingIndexOf, storedSolutionOf } from "./offer-reader";
import {
  decodePkfarePriceReference,
  encodePkfarePriceReference,
  priceReferenceOf,
  type PkfarePriceReference,
} from "./price-reference";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures");

type JsonObject = Record<string, unknown>;

/** The `data` of a recorded answer (a fresh copy for each call). */
function recorded(path: string): JsonObject {
  const file = JSON.parse(readFileSync(join(FIXTURES, path), "utf8")) as {
    body: { errorCode: string; data: JsonObject };
  };
  expect(file.body.errorCode).toBe("0");
  return file.body.data;
}

const SCENARIOS = ["success", "tg-bkk-sin", "uo-hkg-bkk-return", "family-ak-kul-sin"] as const;

const solutionsOf = (data: JsonObject): JsonObject[] => data["solutions"] as JsonObject[];

/**
 * What PrecisePricing names `solution` by, read from the recorded answer `data` (its flights and segments) the test's own
 * way: the expected reference, never the code under test.
 */
function recordedReference(data: JsonObject, solution: JsonObject): PkfarePriceReference {
  const flights = data["flights"] as JsonObject[];
  const segments = data["segments"] as JsonObject[];
  const journeys = Object.entries(solution["journeys"] as Record<string, string[]>)
    .sort(([a], [b]) => Number(a.slice("journey_".length)) - Number(b.slice("journey_".length)))
    .map(([name, flightIds]) => [
      name,
      flightIds
        .map((flightId) => flights.find((flight) => flight["flightId"] === flightId) ?? {})
        // `segmengtIds` as Shopping spells it, `segmentIds` as PrecisePricing does.
        .flatMap((flight) => (flight["segmengtIds"] ?? flight["segmentIds"]) as string[])
        .map((segmentId) => segments.find((segment) => segment["segmentId"] === segmentId) ?? {})
        .map((segment) => ({
          airline: segment["airline"],
          flightNum: segment["flightNum"],
          arrival: segment["arrival"],
          arrivalDate: segment["strArrivalDate"],
          arrivalTime: segment["strArrivalTime"],
          departure: segment["departure"],
          departureDate: segment["strDepartureDate"],
          departureTime: segment["strDepartureTime"],
          bookingCode: segment["bookingCode"],
        })),
    ]);
  const tags = solution["multiTags"] as Record<string, Array<{ tagCode: string }>> | null | undefined;
  return {
    solutionId: solution["solutionId"] as string,
    solutionKey: solution["solutionKey"] as string,
    adults: solution["adults"] as number,
    children: solution["children"] as number,
    infants: solution["infants"] as number,
    journeys: Object.fromEntries(journeys) as PkfarePriceReference["journeys"],
    ...(tags === null || tags === undefined
      ? {}
      : {
          multiTags: Object.fromEntries(
            Object.entries(tags).map(([type, entries]) => [type, entries.map((tag) => tag.tagCode)]),
          ),
        }),
  };
}

/**
 * `value` as PostgreSQL's `jsonb` gives it back: each object's members in jsonb's own order (a shorter name first, then
 * by bytes), never in the order they were written; arrays keep theirs.
 */
function asJsonb(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(asJsonb);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const byJsonb = ([a]: [string, unknown], [b]: [string, unknown]): number =>
    a.length - b.length || Buffer.compare(Buffer.from(a), Buffer.from(b));
  return Object.fromEntries(
    Object.entries(value)
      .sort(byJsonb)
      .map(([name, member]) => [name, asJsonb(member)]),
  );
}

/**
 * The row a search stores of each solution of a recorded answer, as PostgreSQL gives it back: `supplier_offer_ref` (a
 * `text` column) as the search wrote it, and the payload (a `jsonb` column) with its members in jsonb's order.
 */
function storedRows(
  data: JsonObject,
): Array<{ supplier: string; supplier_offer_ref: string; payload: unknown }> {
  const index = shoppingIndexOf(data);
  return solutionsOf(data).map((solution) => {
    const payload = storedSolutionOf(solution, index);
    const offer = readPkfareOffer(payload);
    expect(offer).toBeDefined();
    return {
      supplier: "pkfare",
      supplier_offer_ref: offer?.supplierOfferRef ?? "",
      payload: asJsonb(JSON.parse(JSON.stringify(payload))),
    };
  });
}

describe("the complete price reference of a stored PKFare offer [OBE-161]", () => {
  it.each(SCENARIOS)(
    "%s: builds the PrecisePricing reference of each solution from its stored row alone [OBE-161 AC1]",
    (scenario) => {
      const data = recorded(`shopping/${scenario}.json`);
      const rows = storedRows(data);
      expect(rows).toHaveLength(solutionsOf(data).length);
      rows.forEach((row, position) => {
        const solution = solutionsOf(data)[position] as JsonObject;
        const expected = recordedReference(data, solution);
        // From the column alone: no Shopping answer, no cache.
        expect(decodePkfarePriceReference(row.supplier_offer_ref)).toEqual(expected);
        // From the payload alone, as jsonb gives it back: the same reference, the same text (a stored row and its
        // reading on a page agree, whatever the order of the payload's members).
        expect(priceReferenceOf(row.payload)).toEqual(expected);
        expect(readPkfareOffer(row.payload)?.supplierOfferRef).toBe(row.supplier_offer_ref);
        // solutionId is kept whole (PKF-022), and every recorded solution has a solutionKey.
        expect(expected.solutionId).toBe(solution["solutionId"]);
        expect(expected.solutionKey).toMatch(/^[0-9a-f]{32}$/);
      });
    },
  );

  it("names the solution that the recorded PrecisePricing answer priced, as that answer names it [OBE-161 AC1]", () => {
    const shopping = recorded("shopping/success.json");
    const pricing = recorded("precise-pricing/success.json");
    const priced = pricing["solution"] as JsonObject;
    // The recorded PrecisePricing answer priced the main search's solution at position 1.
    const row = storedRows(shopping)[1];
    const reference = decodePkfarePriceReference(row?.supplier_offer_ref);
    expect(reference?.solutionId).toBe(priced["solutionId"]);
    expect(reference).toEqual(recordedReference(pricing, priced));
  });

  it("writes the members in PrecisePricing's order, the tags' codes per type, and reads one text back the same [OBE-161 AC1]", () => {
    const data = recorded("shopping/tg-bkk-sin.json");
    const connection = storedRows(data)[4]?.supplier_offer_ref ?? "";
    const parsed = JSON.parse(connection) as JsonObject;
    expect(Object.keys(parsed)).toEqual([
      "solutionId",
      "solutionKey",
      "adults",
      "children",
      "infants",
      "journeys",
      "multiTags",
    ]);
    const journeys = parsed["journeys"] as Record<string, JsonObject[]>;
    expect(Object.keys(journeys)).toEqual(["journey_0"]);
    expect(journeys["journey_0"]?.map((segment) => Object.keys(segment))).toEqual(
      Array.from({ length: 2 }, () => [
        "airline",
        "flightNum",
        "arrival",
        "arrivalDate",
        "arrivalTime",
        "departure",
        "departureDate",
        "departureTime",
        "bookingCode",
      ]),
    );
    expect(journeys["journey_0"]?.map((segment) => segment["airline"])).toEqual(["TG", "EK"]);
    expect(parsed["multiTags"]).toEqual({
      IssueTimeLimit: ["30M"],
      SplitOrder: ["NO"],
      IssueInfo: ["EMAIL", "PHONE"],
      ContentSource: ["GDS"],
    });
    // The tag types in the order of their names, whatever order the answer or jsonb gives them in; each type's codes
    // in the answer's order.
    expect(Object.keys(parsed["multiTags"] as JsonObject)).toEqual([
      "ContentSource",
      "IssueInfo",
      "IssueTimeLimit",
      "SplitOrder",
    ]);
    const decoded = decodePkfarePriceReference(connection);
    expect(decoded === undefined ? undefined : encodePkfarePriceReference(decoded)).toBe(connection);
    // A return names its journeys in order; an untagged solution has no multiTags member.
    const ret = JSON.parse(
      storedRows(recorded("shopping/uo-hkg-bkk-return.json"))[0]?.supplier_offer_ref ?? "{}",
    ) as {
      journeys: Record<string, unknown>;
    };
    expect(Object.keys(ret.journeys)).toEqual(["journey_0", "journey_1"]);
    expect(ret).not.toHaveProperty("multiTags");
    // The family's counts.
    expect(
      decodePkfarePriceReference(
        storedRows(recorded("shopping/family-ak-kul-sin.json"))[0]?.supplier_offer_ref,
      ),
    ).toMatchObject({ adults: 1, children: 1, infants: 1 });
  });
});

describe("the decoder refuses any other text [OBE-161]", () => {
  /** The reference of the main search's first solution, as stored. */
  function reference(): JsonObject {
    const row = storedRows(recorded("shopping/success.json"))[0];
    return JSON.parse(row?.supplier_offer_ref ?? "{}") as JsonObject;
  }
  const segmentOf = (value: JsonObject): JsonObject =>
    ((value["journeys"] as Record<string, JsonObject[]>)["journey_0"] ?? [])[0] ?? {};

  it("refuses an Amadeus offer id, a bare solutionId (a row stored before OBE-161), and what is no reference [OBE-161 AC1]", () => {
    const solutionId = reference()["solutionId"];
    for (const text of [
      "1",
      solutionId,
      "",
      "null",
      "[]",
      "{}",
      "42",
      '"{}"',
      "{not json",
      undefined,
      null,
      42,
      reference(),
    ]) {
      expect(decodePkfarePriceReference(text)).toBeUndefined();
    }
  });

  it.each([
    ["written with spaces", (value: JsonObject) => JSON.stringify(value, null, 1)],
    [
      "with its members in another order",
      (value: JsonObject) => {
        const { solutionId, ...rest } = value;
        return JSON.stringify({ ...rest, solutionId });
      },
    ],
    ["without its solutionId", (value: JsonObject) => JSON.stringify({ ...value, solutionId: undefined })],
    ["with an empty solutionId", (value: JsonObject) => JSON.stringify({ ...value, solutionId: "" })],
    ["with an empty solutionKey", (value: JsonObject) => JSON.stringify({ ...value, solutionKey: "" })],
    ["with another member", (value: JsonObject) => JSON.stringify({ ...value, cabin: "" })],
    ["without its adults", (value: JsonObject) => JSON.stringify({ ...value, adults: 0 })],
    ["with more infants than adults", (value: JsonObject) => JSON.stringify({ ...value, infants: 2 })],
    ["with a count that is no count", (value: JsonObject) => JSON.stringify({ ...value, children: 0.5 })],
    ["without journeys", (value: JsonObject) => JSON.stringify({ ...value, journeys: {} })],
    [
      "naming its journey journey_1",
      (value: JsonObject) => JSON.stringify({ ...value, journeys: { journey_1: [segmentOf(value)] } }),
    ],
    [
      "with a journey without segments",
      (value: JsonObject) => JSON.stringify({ ...value, journeys: { journey_0: [] } }),
    ],
    [
      "with a segment without its booking code",
      (value: JsonObject) => {
        const { bookingCode: _code, ...segment } = segmentOf(value);
        return JSON.stringify({ ...value, journeys: { journey_0: [segment] } });
      },
    ],
    [
      "with a segment of another member",
      (value: JsonObject) =>
        JSON.stringify({ ...value, journeys: { journey_0: [{ ...segmentOf(value), cabinClass: "Y" }] } }),
    ],
    [
      "with a segment on no real day",
      (value: JsonObject) =>
        JSON.stringify({
          ...value,
          journeys: { journey_0: [{ ...segmentOf(value), departureDate: "2027-02-30" }] },
        }),
    ],
    [
      "with a segment at no real time",
      (value: JsonObject) =>
        JSON.stringify({
          ...value,
          journeys: { journey_0: [{ ...segmentOf(value), arrivalTime: "24:00" }] },
        }),
    ],
    [
      "with a carrier that is no code",
      (value: JsonObject) =>
        JSON.stringify({ ...value, journeys: { journey_0: [{ ...segmentOf(value), airline: "ak" }] } }),
    ],
    ["with empty tags", (value: JsonObject) => JSON.stringify({ ...value, multiTags: {} })],
    [
      "with its tag types in another order than their names'",
      (value: JsonObject) =>
        JSON.stringify({ ...value, multiTags: { SplitOrder: ["NO"], ContentSource: ["GDS"] } }),
    ],
    [
      "with a tag type without codes",
      (value: JsonObject) => JSON.stringify({ ...value, multiTags: { ContentSource: [] } }),
    ],
    [
      "with a tag that is no code",
      (value: JsonObject) => JSON.stringify({ ...value, multiTags: { ContentSource: [{ tagCode: "GDS" }] } }),
    ],
  ] as const)("refuses the reference (derived) %s [OBE-161 AC1]", (_name, change) => {
    const value = reference();
    // The text as stored reads; the derived text does not.
    expect(decodePkfarePriceReference(JSON.stringify(value))).toBeDefined();
    expect(decodePkfarePriceReference(change(value))).toBeUndefined();
  });
});

describe("a solution without a member PrecisePricing requires has no reference [OBE-161]", () => {
  /** The stored payload of the main search's first solution with `change` applied to a copy (derived). */
  function derived(change: (solution: JsonObject, data: JsonObject) => void): JsonObject | undefined {
    const data = recorded("shopping/success.json");
    const solution = solutionsOf(data)[0] as JsonObject;
    change(solution, data);
    return storedSolutionOf(solution, shoppingIndexOf(data));
  }

  it.each([
    [
      "a segment without its booking code",
      (_solution: JsonObject, data: JsonObject) => {
        for (const segment of data["segments"] as JsonObject[]) {
          delete segment["bookingCode"];
        }
      },
    ],
    [
      "a segment with an empty booking code",
      (_solution: JsonObject, data: JsonObject) => {
        for (const segment of data["segments"] as JsonObject[]) {
          segment["bookingCode"] = "";
        }
      },
    ],
    [
      "a tag without its code",
      (solution: JsonObject) => {
        solution["multiTags"] = { ContentSource: [{ tagName: "GDS" }] };
      },
    ],
    ["no counts", (solution: JsonObject) => delete solution["children"]],
  ] as const)("%s (derived): no reference, and the offer is unreadable [OBE-161 AC1]", (_name, change) => {
    const payload = derived(change);
    expect(payload).toBeDefined();
    expect(priceReferenceOf(payload)).toBeUndefined();
    expect(readPkfareOffer(payload)).toBeUndefined();
  });

  it("a solution without a solutionKey (derived) keeps a complete reference without it: PrecisePricing only recommends it [OBE-161 AC1]", () => {
    const payload = derived((solution) => delete solution["solutionKey"]);
    const reference = priceReferenceOf(payload);
    expect(reference).toBeDefined();
    expect(reference).not.toHaveProperty("solutionKey");
    const text = readPkfareOffer(payload)?.supplierOfferRef;
    expect(decodePkfarePriceReference(text)).toEqual(reference);
  });

  it("a tag type without tags (derived) is left out of the reference [OBE-161 AC1]", () => {
    const payload = derived((solution) => {
      solution["multiTags"] = {
        ContentSource: [],
        SplitOrder: [{ tagCode: "NO", tagName: "split not allowed" }],
      };
    });
    expect(priceReferenceOf(payload)?.multiTags).toEqual({ SplitOrder: ["NO"] });
  });
});
