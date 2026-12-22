// Unit tests of the PKFare adapter's pure Penalty request and the reading of its answer (OBE-164 steps 2 to 4;
// penalty.ts) over X-057's recorded answers (tools/pkfare-stub/fixtures/precise-pricing/success.json, which prices
// solution 1 of the main Shopping answer, AK892, and penalty/success.json, Penalty's answer for that offer, PKF-115): the
// request from the confirmed copy's price reference, the texts Velexis keeps (as answered, in order; none empty or
// naming the supplier), which answers can be read under the owner's answer of 2026-12-21 ("(i) Readable, terms unknown
// (Recommended)"), and the call log's copy of an answer (the number of its texts, never a text). The answers derived here
// are named as derived; the recorded files are read, never written.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../../../config";
import {
  keptPenaltyTexts,
  PKFARE_PENALTY_PATH,
  penaltyRequestOf,
  readablePenaltyTexts,
  recordedPenaltyData,
} from "./penalty";
import { priceReferenceOf } from "./price-reference";
import { storedPricingAnswerOf } from "./priced-offer-reader";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures");

type JsonObject = Record<string, unknown>;

/** A recorded file's header and body (a fresh copy for each call). */
function recorded(
  folder: string,
  scenario: string,
): {
  fixture: { path: string };
  body: { errorCode: string; data: JsonObject };
} {
  return JSON.parse(readFileSync(join(FIXTURES, folder, `${scenario}.json`), "utf8")) as {
    fixture: { path: string };
    body: { errorCode: string; data: JsonObject };
  };
}

/** The confirmed copy's solution of the recorded PrecisePricing answer, and its price reference. */
function confirmed() {
  const data = recorded("precise-pricing", "success").body.data;
  const solution = storedPricingAnswerOf(data)?.solution;
  const reference = priceReferenceOf(solution);
  if (solution === undefined || reference === undefined) {
    throw new Error("the recorded answer cannot be read");
  }
  return { data, solution, reference };
}

describe("the Penalty request [OBE-164]", () => {
  it("goes to the recorded set's path", () => {
    expect(PKFARE_PENALTY_PATH).toBe(recorded("penalty", "success").fixture.path);
  });

  it("names the confirmed solution by its solutionId and its segments' nine members, in the page's order, and nothing else", () => {
    const { data, reference } = confirmed();
    const request = penaltyRequestOf(reference, data["solution"]);

    expect(Object.keys(request)).toEqual(["penalty"]);
    expect(Object.keys(request.penalty)).toEqual(["solutionId", "journeys"]);
    expect(request.penalty.solutionId).toBe((data["solution"] as JsonObject)["solutionId"]);
    expect(request.penalty.journeys).toEqual({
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
    });
    expect(Object.keys(request.penalty.journeys["journey_0"]?.[0] ?? {})).toEqual([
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
  });

  it("adds brandFare when the answered solution carries a text, and the tags' codes when the copy carries tags (derived)", () => {
    const { reference } = confirmed();
    // Derived here: tags in the reference (no recorded answer carries any), and a brand fare.
    const tagged = { ...reference, multiTags: { ContentSource: ["GDS"], Product: ["A", "B"] } };

    expect(penaltyRequestOf(tagged, { brandFare: "SAVER" }).penalty).toMatchObject({
      brandFare: "SAVER",
      multiTags: { ContentSource: [{ tagCode: "GDS" }], Product: [{ tagCode: "A" }, { tagCode: "B" }] },
    });
    for (const answered of [undefined, null, "SAVER", { brandFare: "" }, { brandFare: 7 }, {}]) {
      expect(penaltyRequestOf(reference, answered).penalty, JSON.stringify(answered)).not.toHaveProperty(
        "brandFare",
      );
    }
  });
});

describe("the reading of a Penalty answer [OBE-164]", () => {
  it("reads the recorded answer: its one text, as answered (PKF-115)", () => {
    const { body } = recorded("penalty", "success");
    expect(readablePenaltyTexts(body.errorCode, body.data)).toEqual(["Be subjected to airline rules.;"]);
  });

  it("keeps the texts as answered and in order; leaves out empty texts, texts of white space, texts naming the supplier and what is not a text", () => {
    expect(
      keptPenaltyTexts([
        " Refund: see the airline's rules. ",
        "",
        "Changes: PKFare decides.",
        "\t\n",
        "pkfare",
        1,
        null,
        { text: "a text" },
        "Change: permitted.",
      ]),
    ).toEqual([" Refund: see the airline's rules. ", "Change: permitted."]);
    for (const nothing of [undefined, null, "Be subjected to airline rules.;", {}, 1]) {
      expect(keptPenaltyTexts(nothing)).toEqual([]);
    }
  });

  it("reads no answer whose code is not 0, or without a kept text (derived)", () => {
    const { body } = recorded("penalty", "success");
    for (const code of ["S001", "P001", "B002", "B003", "B023", "B999", null]) {
      expect(readablePenaltyTexts(code, body.data), String(code)).toBeUndefined();
    }
    for (const data of [
      undefined,
      [],
      {},
      { penalties: [] },
      { penalties: "Be subjected to airline rules.;" },
      { penalties: [" "] },
      { penalties: ["PKFARE"] },
      { remark: "Be subjected to airline rules." },
    ]) {
      expect(readablePenaltyTexts("0", data), JSON.stringify(data)).toBeUndefined();
    }
  });

  it("keeps in the call log the number of an answer's texts, never a text", () => {
    const { body } = recorded("penalty", "success");
    expect(recordedPenaltyData(body.data)).toEqual({ penalties: 1 });
    expect(JSON.stringify(recordedPenaltyData(body.data))).not.toContain("airline");
    expect(recordedPenaltyData({ penalties: ["a", "b", 3], remark: "x" })).toEqual({ penalties: 2 });
    for (const nothing of [undefined, "x", {}, { penalties: "a" }]) {
      expect(recordedPenaltyData(nothing)).toEqual({ penalties: 0 });
    }
  });
});
