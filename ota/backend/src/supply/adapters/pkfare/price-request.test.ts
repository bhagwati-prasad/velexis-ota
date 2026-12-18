// Unit tests of the PKFare adapter's pure price request (OBE-162 step 3; price-request.ts): PrecisePricing V12's
// `pricing` built from a stored offer's complete price reference alone (the recorded Shopping solutions of X-057's set,
// stored and read as the search stores them), in the page's order, with `cabin` "", the `solutionKey`, the tags with
// `constraintType` 1 when the solution has tags, and nothing of the flights.price body; two offers and a reference that
// cannot be read back are refused before any call. The recorded files are read, never written.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../../../config";
import { readPkfareOffer, shoppingIndexOf, storedSolutionOf } from "./offer-reader";
import { decodePkfarePriceReference } from "./price-reference";
import { PKFARE_PRECISE_PRICING_PATH, preparePkfarePricing, precisePricingOf } from "./price-request";

const SHOPPING = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures", "shopping");

type JsonObject = Record<string, unknown>;

/** The stored references of every solution of a recorded Shopping answer, as the search stores them. */
function storedReferences(scenario: string): string[] {
  const data = (
    JSON.parse(readFileSync(join(SHOPPING, `${scenario}.json`), "utf8")) as { body: { data: JsonObject } }
  ).body.data;
  const index = shoppingIndexOf(data);
  return (data["solutions"] as unknown[]).map((solution) => {
    const reference = readPkfareOffer(storedSolutionOf(solution, index))?.supplierOfferRef;
    if (reference === undefined) {
      throw new Error("a recorded solution cannot be read");
    }
    return reference;
  });
}

describe("the PrecisePricing request of a stored offer [OBE-162]", () => {
  it("names the recorded set's path", () => {
    expect(PKFARE_PRECISE_PRICING_PATH).toBe("/json/precisePricing_V12");
  });

  it('builds pricing from the stored reference alone, in the page\'s order, with cabin "" and the solutionKey', () => {
    // Solution 1 of the main recorded search: AK892, the offer the recorded PrecisePricing answers price.
    const stored = storedReferences("success")[1] ?? "";
    const reference = decodePkfarePriceReference(stored);
    const prepared = preparePkfarePricing([{ supplierOfferRef: stored }]);

    expect(prepared.kind).toBe("prepared");
    if (prepared.kind !== "prepared" || reference === undefined) {
      throw new Error("not prepared");
    }
    expect(prepared.reference).toEqual(reference);
    const { pricing } = prepared.request;
    expect(Object.keys(prepared.request)).toEqual(["pricing"]);
    expect(Object.keys(pricing)).toEqual([
      "journeys",
      "adults",
      "children",
      "infants",
      "solutionId",
      "cabin",
      "solutionKey",
    ]);
    expect(pricing).toEqual({
      journeys: {
        journey_0: [
          {
            airline: "AK",
            flightNum: "892",
            arrival: "DMK",
            arrivalDate: "2027-02-16",
            arrivalTime: "18:05",
            departure: "KUL",
            departureDate: "2027-02-16",
            departureTime: "16:45",
            bookingCode: "X",
          },
        ],
      },
      adults: 1,
      children: 0,
      infants: 0,
      solutionId: reference.solutionId,
      cabin: "",
      solutionKey: reference.solutionKey,
    });
    // Each segment's nine members in the page's order; no option of direct pricing and nothing of the body.
    expect(Object.keys(pricing.journeys["journey_0"]?.[0] ?? {})).toEqual([
      "airline",
      "flightNum",
      "arrival",
      "arrivalDate",
      "arrivalTime",
      "departure",
      "departureDate",
      "departureTime",
      "bookingCode",
    ]);
    for (const member of [
      "brandFare",
      "multiTags",
      "returnMultiTagPrice",
      "travelers",
      "payments",
      "fareRules",
    ]) {
      expect(pricing).not.toHaveProperty(member);
    }
  });

  it("sends a return's two journeys, and a tagged solution's tags with constraintType 1 (required match)", () => {
    const [returnRef] = storedReferences("uo-hkg-bkk-return");
    const returnPricing = precisePricingOf(decodePkfarePriceReference(returnRef) ?? fail());
    expect(Object.keys(returnPricing.journeys)).toEqual(["journey_0", "journey_1"]);
    // The first recorded return: out from Hong Kong, back to it (from Bangkok's Don Mueang).
    expect(returnPricing.journeys["journey_0"]?.[0]).toMatchObject({ departure: "HKG" });
    expect(returnPricing.journeys["journey_1"]?.at(-1)).toMatchObject({ arrival: "HKG" });

    const [tagged] = storedReferences("tg-bkk-sin");
    const reference = decodePkfarePriceReference(tagged) ?? fail();
    const pricing = precisePricingOf(reference);
    // Each tag type of the reference with its codes, each a required match.
    expect(pricing.multiTags).toEqual(
      Object.fromEntries(
        Object.entries(reference.multiTags ?? {}).map(([type, codes]) => [
          type,
          codes.map((tagCode) => ({ tagCode, constraintType: 1 })),
        ]),
      ),
    );
    expect(pricing.multiTags?.["ContentSource"]).toEqual([{ tagCode: "GDS", constraintType: 1 }]);
    expect(Object.keys(pricing).at(-1)).toBe("multiTags");
  });

  it("refuses two offers, no offer, and a reference that cannot be read back, before any call", () => {
    const [first, second] = storedReferences("success");
    expect(
      preparePkfarePricing([{ supplierOfferRef: first ?? "" }, { supplierOfferRef: second ?? "" }]),
    ).toEqual({
      kind: "not_combinable",
    });
    expect(preparePkfarePricing([])).toEqual({ kind: "not_combinable" });
    // A bare solutionId (a row stored before OBE-161), an Amadeus offer id, nothing, and the reference written another
    // way (a space after it): never guessed into a request.
    const reference = decodePkfarePriceReference(first) ?? fail();
    for (const unreadable of [reference.solutionId, "1", "", `${first ?? ""} `]) {
      expect(preparePkfarePricing([{ supplierOfferRef: unreadable }])).toEqual({
        kind: "unreadable_reference",
      });
    }
  });
});

function fail(): never {
  throw new Error("the recorded reference cannot be read");
}
