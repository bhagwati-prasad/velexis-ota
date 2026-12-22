// Unit tests of the PKFare adapter's pure `prepare` (OBE-160 steps 2, 3 and 8; search-request.ts): each skip reason
// and each limit of the facts file (PKF-015: 2 journeys, 9 travellers with a seat, no more infants than adults), the
// advanced body skipped `unsupported_query` after the limits, the Shopping request of a SIMPLE search, the merge's
// limit carried in what it prepares by the rule of `mergeLimitOf`, and purity (no problem ever, the same answer for the
// same query). The currency is the engine's skip (supply-engine.ts `quotesCurrency`), shown in pkfare.adapter.test.ts.
// 2026-12-22 (OBE-166, ruling (c) of its block's note of 2026-12-22): `prepare` also skips a search in a currency the
// declaration does not name, `currency`, after the three limits and before `unsupported_query`; the engine's skip
// before `prepare` stays (pkfare.adapter.test.ts).
import { describe, expect, it } from "vitest";
import { MAX_OFFERS_PER_SEARCH, parseSearchDefaults } from "../../../shopping/offers.mapper";
import { mergeLimitOf } from "../../../shopping/searches.service";
import type { SearchQuery } from "../../interface";
import {
  PKFARE_MAX_JOURNEYS,
  PKFARE_MAX_SEATED_TRAVELLERS,
  PKFARE_SEARCH_CURRENCIES,
  PKFARE_SHOPPING_PATH,
  PKFARE_SOLUTIONS_BOUND,
  preparePkfareShopping,
  solutionsOf,
} from "./search-request";

type Request = SearchQuery["request"];

const SIMPLE = {
  mode: "simple",
  originLocationCode: "KUL",
  destinationLocationCode: "BKK",
  departureDate: "2027-02-16",
  adults: 1,
} as Request;

const query = (
  request: Request = SIMPLE,
  options: { scope?: SearchQuery["scope"]; defaults?: unknown; currency?: string } = {},
): SearchQuery => ({
  request,
  currency: options.currency ?? "USD",
  defaults: parseSearchDefaults(options.defaults ?? {}),
  scope: options.scope ?? "customer",
});

/** An ADVANCED search of `journeys` origin-destinations and `travelers` of the given types. */
function advanced(journeys: number, travelers: readonly string[], maxFlightOffers?: number): Request {
  return {
    mode: "advanced",
    query: {
      originDestinations: Array.from({ length: journeys }, (_, index) => ({
        id: String(index + 1),
        originLocationCode: index % 2 === 0 ? "KUL" : "BKK",
        destinationLocationCode: index % 2 === 0 ? "BKK" : "KUL",
        departureDateTimeRange: { date: `2027-02-${String(16 + index).padStart(2, "0")}` },
      })),
      travelers: travelers.map((travelerType, index) => ({
        id: String(index + 1),
        travelerType,
        ...(travelerType === "HELD_INFANT" ? { associatedAdultId: "1" } : {}),
      })),
      ...(maxFlightOffers === undefined ? {} : { searchCriteria: { maxFlightOffers } }),
    },
  } as unknown as Request;
}

describe("the PKFare search limits of the facts file [OBE-160]", () => {
  it("declares PKF-015's limits, the sandbox's currency and Shopping V10's recorded path", () => {
    expect(PKFARE_MAX_JOURNEYS).toBe(2);
    expect(PKFARE_MAX_SEATED_TRAVELLERS).toBe(9);
    expect(PKFARE_SEARCH_CURRENCIES).toEqual(["USD"]);
    expect(Object.isFrozen(PKFARE_SEARCH_CURRENCIES)).toBe(true);
    expect(PKFARE_SHOPPING_PATH).toBe("/json/shoppingV10");
    // The adapter's own copy of the most offers a search stores.
    expect(PKFARE_SOLUTIONS_BOUND).toBe(MAX_OFFERS_PER_SEARCH);
  });

  it("skips a search of 3 journeys with `journeys`, and serves 2 [OBE-160 AC1]", () => {
    expect(preparePkfareShopping(query(advanced(3, ["ADULT"])))).toEqual({
      kind: "skipped",
      reason: "journeys",
    });
    // 2 journeys are within the limit: an ADVANCED one is still not served (`unsupported_query`), a SIMPLE return is.
    expect(preparePkfareShopping(query(advanced(2, ["ADULT"])))).toEqual({
      kind: "skipped",
      reason: "unsupported_query",
    });
    expect(preparePkfareShopping(query({ ...SIMPLE, returnDate: "2027-02-23" } as Request)).kind).toBe(
      "prepared",
    );
  });

  it("skips a search of 10 travellers with a seat with `travellers`, and serves 9 [OBE-160 AC1]", () => {
    // 9 travellers older than two and a seated infant: 10 seats (the Amadeus adapter's limit passes it).
    const ten = advanced(1, [...Array.from({ length: 9 }, () => "ADULT"), "SEATED_INFANT"]);
    expect(preparePkfareShopping(query(ten))).toEqual({ kind: "skipped", reason: "travellers" });
    // A held infant takes no seat: 9 adults and one infant on a lap are 9 seats.
    const nine = advanced(1, [...Array.from({ length: 9 }, () => "ADULT"), "HELD_INFANT"]);
    expect(preparePkfareShopping(query(nine))).toEqual({ kind: "skipped", reason: "unsupported_query" });
    // SIMPLE: adults and children take a seat.
    expect(preparePkfareShopping(query({ ...SIMPLE, adults: 6, children: 4 } as Request))).toEqual({
      kind: "skipped",
      reason: "travellers",
    });
    expect(preparePkfareShopping(query({ ...SIMPLE, adults: 5, children: 4 } as Request)).kind).toBe(
      "prepared",
    );
  });

  it("skips a search with more infants than adults with `infants`, and serves as many [OBE-160 AC1]", () => {
    expect(preparePkfareShopping(query({ ...SIMPLE, adults: 1, infants: 2 } as Request))).toEqual({
      kind: "skipped",
      reason: "infants",
    });
    expect(preparePkfareShopping(query(advanced(1, ["ADULT", "HELD_INFANT", "HELD_INFANT"])))).toEqual({
      kind: "skipped",
      reason: "infants",
    });
    expect(preparePkfareShopping(query({ ...SIMPLE, adults: 2, infants: 2 } as Request)).kind).toBe(
      "prepared",
    );
  });

  it("checks the limits in the order journeys, travellers, infants, before the advanced body", () => {
    const all = advanced(3, [...Array.from({ length: 10 }, () => "CHILD"), "HELD_INFANT"]);
    expect(preparePkfareShopping(query(all))).toEqual({ kind: "skipped", reason: "journeys" });
    const travellersAndInfants = advanced(1, [...Array.from({ length: 10 }, () => "CHILD"), "HELD_INFANT"]);
    expect(preparePkfareShopping(query(travellersAndInfants))).toEqual({
      kind: "skipped",
      reason: "travellers",
    });
  });

  it("skips a search in a currency the declaration does not name with `currency`, after the limits and before `unsupported_query` [OBE-166]", () => {
    for (const currency of ["EUR", "GBP", "usd"]) {
      const other = { currency };
      expect(preparePkfareShopping(query(SIMPLE, other)), currency).toEqual({
        kind: "skipped",
        reason: "currency",
      });
      // Before `unsupported_query`: an ADVANCED search within the limits, a SIMPLE one that excludes airlines.
      expect(preparePkfareShopping(query(advanced(1, ["ADULT"]), other)), currency).toEqual({
        kind: "skipped",
        reason: "currency",
      });
      expect(
        preparePkfareShopping(query({ ...SIMPLE, excludedAirlineCodes: ["AK"] } as Request, other)),
        currency,
      ).toEqual({ kind: "skipped", reason: "currency" });
      // After the limits: the reason of a search over a limit stays that limit's.
      expect(preparePkfareShopping(query(advanced(3, ["ADULT"]), other))).toEqual({
        kind: "skipped",
        reason: "journeys",
      });
      expect(preparePkfareShopping(query({ ...SIMPLE, adults: 9, children: 1 } as Request, other))).toEqual({
        kind: "skipped",
        reason: "travellers",
      });
      expect(preparePkfareShopping(query({ ...SIMPLE, adults: 1, infants: 2 } as Request, other))).toEqual({
        kind: "skipped",
        reason: "infants",
      });
    }
    // Every currency the declaration names is prepared.
    for (const currency of PKFARE_SEARCH_CURRENCIES) {
      expect(preparePkfareShopping(query(SIMPLE, { currency })).kind).toBe("prepared");
    }
  });

  it("skips every ADVANCED search within the limits and a SIMPLE search that excludes airlines with `unsupported_query`", () => {
    expect(preparePkfareShopping(query(advanced(1, ["ADULT", "CHILD"])))).toEqual({
      kind: "skipped",
      reason: "unsupported_query",
    });
    expect(preparePkfareShopping(query({ ...SIMPLE, excludedAirlineCodes: ["AK"] } as Request))).toEqual({
      kind: "skipped",
      reason: "unsupported_query",
    });
  });
});

describe("the Shopping request of a SIMPLE search [OBE-160]", () => {
  it("is Shopping V10's search: the travellers, non-stop, airlines, solutions and one leg per journey", () => {
    const prepared = preparePkfareShopping(
      query({
        ...SIMPLE,
        returnDate: "2027-02-23",
        adults: 2,
        children: 1,
        infants: 1,
        travelClass: "BUSINESS",
        nonStop: true,
        includedAirlineCodes: ["AK", "TG"],
        max: 20,
        maxPrice: 500,
        currencyCode: "USD",
      } as Request),
    );
    expect(prepared).toEqual({
      kind: "prepared",
      request: {
        search: {
          adults: 2,
          children: 1,
          infants: 1,
          nonstop: 1,
          airline: "AK,TG",
          solutions: 20,
          searchAirLegs: [
            { cabinClass: "Business", origin: "KUL", destination: "BKK", departureDate: "2027-02-16" },
            { cabinClass: "Business", origin: "BKK", destination: "KUL", departureDate: "2027-02-23" },
          ],
        },
      },
    });
  });

  it("fills the storefront's defaults, else Shopping's: any airline, not only non-stop, Economy", () => {
    const plain = preparePkfareShopping(query());
    expect(plain).toEqual({
      kind: "prepared",
      request: {
        search: {
          adults: 1,
          children: 0,
          infants: 0,
          nonstop: 0,
          airline: "",
          solutions: 150,
          searchAirLegs: [
            { cabinClass: "Economy", origin: "KUL", destination: "BKK", departureDate: "2027-02-16" },
          ],
        },
      },
    });
    const defaults = preparePkfareShopping(
      query(SIMPLE, { defaults: { cabin: "PREMIUM_ECONOMY", nonStop: true, maxResults: 40 } }),
    );
    expect(defaults.kind === "prepared" ? defaults.request.search : undefined).toMatchObject({
      nonstop: 1,
      solutions: 40,
      searchAirLegs: [{ cabinClass: "PremiumEconomy" }],
    });
    for (const [travelClass, cabinClass] of [
      ["ECONOMY", "Economy"],
      ["FIRST", "First"],
    ] as const) {
      const prepared = preparePkfareShopping(query({ ...SIMPLE, travelClass } as Request));
      expect(prepared.kind === "prepared" ? prepared.request.search.searchAirLegs[0]?.cabinClass : "").toBe(
        cabinClass,
      );
    }
  });

  it("is pure: the same query gives the same answer, and no query gives a problem", () => {
    const one = query({ ...SIMPLE, returnDate: "2027-02-23" } as Request);
    expect(preparePkfareShopping(one)).toEqual(preparePkfareShopping(one));
    for (const request of [SIMPLE, advanced(1, ["ADULT"]), advanced(6, ["ADULT"])]) {
      expect(preparePkfareShopping(query(request)).kind).not.toBe("problem");
    }
  });
});

describe("the merge's limit in what the source prepares (the note of 2026-11-30, point (1)) [OBE-160]", () => {
  it.each([
    ["customer, none named", SIMPLE, "customer", {}],
    ["customer, under the storefront limit", { ...SIMPLE, max: 20 }, "customer", {}],
    ["customer, over the storefront limit", { ...SIMPLE, max: 240 }, "customer", { maxResults: 30 }],
    ["console, none named", SIMPLE, "console", {}],
    ["console, over the bound", { ...SIMPLE, max: 900 }, "console", {}],
    ["a fraction", { ...SIMPLE, max: 12.7 }, "customer", {}],
    ["below 1", { ...SIMPLE, max: 0.5 }, "customer", {}],
    ["advanced", advanced(1, ["ADULT"], 75), "customer", {}],
  ] as const)("%s: the rule of mergeLimitOf", (_name, request, scope, defaults) => {
    const searched = query(request as Request, { scope, defaults });
    expect(solutionsOf(searched)).toBe(mergeLimitOf(searched));
  });

  it("puts the limit into the prepared request, so two searches with other limits prepare other requests", () => {
    const twenty = preparePkfareShopping(query({ ...SIMPLE, max: 20 } as Request));
    const thirty = preparePkfareShopping(query({ ...SIMPLE, max: 30 } as Request));
    expect(twenty.kind === "prepared" ? twenty.request.search.solutions : 0).toBe(20);
    expect(thirty.kind === "prepared" ? thirty.request.search.solutions : 0).toBe(30);
    expect(twenty).not.toEqual(thirty);
  });
});
