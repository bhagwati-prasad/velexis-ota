// Unit tests of the Amadeus adapter's search request (OBE-115, its step 1; search-request.ts): flights.search bodies as
// the Flight Offers Search request. The tests of `buildAmadeusSearch` moved here unchanged from
// shopping/offers.mapper.test.ts with the function; they read the storefront defaults with the mapper's
// `parseSearchDefaults` and its limits, as before (an adapter's unit tests may import a business module, X-060). The
// tests below them hold the adapter's copies equal to the mapper's: the request type a search row stores and the bound
// of a console-scope search.
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  DEFAULT_OFFERS_PER_SEARCH,
  MAX_OFFERS_PER_SEARCH,
  parseSearchDefaults,
  type AmadeusSearchRequest as StoredAmadeusSearchRequest,
  type FlightSearchAdvancedRequest,
  type FlightSearchCreateRequest,
  type FlightSearchSimpleRequest,
  type OfferScope,
  type SearchDefaults,
} from "../../../shopping/offers.mapper";
import {
  buildAmadeusSearch,
  MAX_FLIGHT_OFFERS,
  offersBoundOf,
  type AmadeusSearchRequest,
} from "./search-request";

describe("buildAmadeusSearch", () => {
  const DEFAULTS = parseSearchDefaults({});
  const SIMPLE: FlightSearchSimpleRequest = {
    mode: "simple",
    originLocationCode: "PAR",
    destinationLocationCode: "NYC",
    departureDate: "2027-01-15",
    returnDate: "2027-01-22",
    adults: 2,
    children: 1,
    includedAirlineCodes: ["AF", "KL"],
    max: 300,
  };

  it("builds the GET query of a SIMPLE search with the currency and the storefront's limit", () => {
    expect(buildAmadeusSearch(SIMPLE, "EUR", DEFAULTS, "customer")).toEqual({
      operationId: "getFlightOffers",
      query: {
        originLocationCode: "PAR",
        destinationLocationCode: "NYC",
        departureDate: "2027-01-15",
        returnDate: "2027-01-22",
        adults: 2,
        children: 1,
        includedAirlineCodes: "AF,KL",
        currencyCode: "EUR",
        max: DEFAULT_OFFERS_PER_SEARCH,
      },
    });
    const defaults = parseSearchDefaults({ maxResults: 50, nonStop: true, cabin: "BUSINESS" });
    const { max: _max, ...withoutMax } = SIMPLE;
    expect(buildAmadeusSearch(withoutMax, "GBP", defaults, "customer")).toMatchObject({
      query: { travelClass: "BUSINESS", nonStop: true, currencyCode: "GBP", max: 50 },
    });
    expect(
      buildAmadeusSearch({ ...SIMPLE, nonStop: false, travelClass: "ECONOMY" }, "EUR", defaults, "customer"),
    ).toMatchObject({ query: { travelClass: "ECONOMY", nonStop: false } });
  });

  it("refuses SIMPLE criteria Amadeus would reject", () => {
    const problem = (request: FlightSearchCreateRequest) =>
      buildAmadeusSearch(request, "EUR", DEFAULTS, "customer") as { path?: string; kind?: string };
    expect(problem({ ...SIMPLE, adults: 5, children: 5 })).toMatchObject({
      path: "/children",
      kind: "validation",
    });
    expect(problem({ ...SIMPLE, adults: 1, children: 0, infants: 2 })).toMatchObject({ path: "/infants" });
    expect(problem({ ...SIMPLE, excludedAirlineCodes: ["IB"] })).toMatchObject({
      path: "/excludedAirlineCodes",
    });
    expect(problem({ ...SIMPLE, returnDate: "2027-01-14" })).toMatchObject({ path: "/returnDate" });
  });

  const ADVANCED: FlightSearchAdvancedRequest = {
    mode: "advanced",
    query: {
      originDestinations: [
        {
          id: "1",
          originLocationCode: "PAR",
          destinationLocationCode: "NYC",
          departureDateTimeRange: { date: "2027-01-15" },
        },
        {
          id: "2",
          originLocationCode: "NYC",
          destinationLocationCode: "MIA",
          departureDateTimeRange: { date: "2027-01-20" },
        },
      ],
      travelers: [
        { id: "1", travelerType: "ADULT" },
        { id: "2", travelerType: "HELD_INFANT", associatedAdultId: "1" },
      ],
      sources: ["GDS", "NDC"],
      searchCriteria: {
        maxFlightOffers: 400,
        additionalInformation: { fareRules: false },
        flightFilters: {
          cabinRestrictions: [
            { cabin: "BUSINESS", coverage: "MOST_SEGMENTS", originDestinationIds: ["1", "2"] },
          ],
          connectionRestriction: { maxNumberOfConnections: 0 },
        },
      },
    },
    resultOptions: { limit: 5 },
  };

  it("fills the POST body of an ADVANCED search: currency, sources, cap and information flags", () => {
    const built = buildAmadeusSearch(ADVANCED, "EUR", parseSearchDefaults({ sources: ["GDS"] }), "customer");
    expect(built).toMatchObject({
      operationId: "searchFlightOffers",
      body: {
        currencyCode: "EUR",
        sources: ["GDS"],
        searchCriteria: {
          maxFlightOffers: DEFAULT_OFFERS_PER_SEARCH,
          additionalInformation: { brandedFares: true, chargeableCheckedBags: true, fareRules: false },
        },
      },
    });
  });

  it("refuses sources the storefront does not allow, and negotiated fares in customer scope", () => {
    expect(
      buildAmadeusSearch(ADVANCED, "EUR", parseSearchDefaults({ sources: ["EAC"] }), "customer"),
    ).toMatchObject({
      kind: "sources",
      path: "/query/sources",
    });
    const negotiated: FlightSearchCreateRequest = {
      mode: "advanced",
      query: {
        ...ADVANCED.query,
        searchCriteria: { pricingOptions: { fareType: ["NEGOTIATED"] } },
      },
    };
    expect(buildAmadeusSearch(negotiated, "EUR", DEFAULTS, "customer")).toMatchObject({ kind: "negotiated" });
    expect(buildAmadeusSearch(negotiated, "EUR", DEFAULTS, "console")).toMatchObject({
      operationId: "searchFlightOffers",
    });
    const noOrigin: FlightSearchCreateRequest = {
      mode: "advanced",
      query: {
        originDestinations: [{ id: "1", destinationLocationCode: "NYC" }],
        travelers: [],
        sources: ["GDS"],
      },
    };
    expect(buildAmadeusSearch(noOrigin, "EUR", DEFAULTS, "console")).toMatchObject({
      kind: "validation",
      path: "/query/originDestinations/0/originLocationCode",
    });
  });

  it("refuses ADVANCED travellers Amadeus would refuse: more than 9 over two years old, more infants than adults", () => {
    const withTravelers = (types: readonly string[]): FlightSearchCreateRequest =>
      ({
        mode: "advanced",
        query: {
          ...ADVANCED.query,
          travelers: types.map((travelerType, index) => ({ id: String(index + 1), travelerType })),
        },
      }) as FlightSearchCreateRequest;
    const nine = Array.from({ length: 9 }, () => "ADULT");
    expect(
      buildAmadeusSearch(withTravelers([...nine, "HELD_INFANT"]), "EUR", DEFAULTS, "console"),
    ).toMatchObject({
      operationId: "searchFlightOffers",
    });
    expect(buildAmadeusSearch(withTravelers([...nine, "CHILD"]), "EUR", DEFAULTS, "console")).toMatchObject({
      kind: "validation",
      path: "/query/travelers",
      code: "range",
    });
    expect(
      buildAmadeusSearch(
        withTravelers(["ADULT", "HELD_INFANT", "SEATED_INFANT"]),
        "EUR",
        DEFAULTS,
        "console",
      ),
    ).toMatchObject({ kind: "validation", path: "/query/travelers", code: "range" });
  });

  describe("the offers a search asks for, per scope [OBE-096 AC2] [FIX-W48-OTA AC2]", () => {
    const { max: _max, ...withoutMax } = SIMPLE;
    const simpleMax = (request: FlightSearchCreateRequest, defaults: SearchDefaults, scope: OfferScope) =>
      (buildAmadeusSearch(request, "EUR", defaults, scope) as { query?: { max?: number } }).query?.max;
    const advancedMax = (asked: number | undefined, defaults: SearchDefaults, scope: OfferScope) => {
      const criteria = { additionalInformation: { fareRules: false } };
      const request: FlightSearchCreateRequest = {
        mode: "advanced",
        query: {
          ...ADVANCED.query,
          searchCriteria: asked === undefined ? criteria : { ...criteria, maxFlightOffers: asked },
        },
      };
      const built = buildAmadeusSearch(request, "EUR", defaults, scope) as {
        body?: { searchCriteria?: { maxFlightOffers?: number } };
      };
      return built.body?.searchCriteria?.maxFlightOffers;
    };
    const byDefault = parseSearchDefaults({});
    const own250 = parseSearchDefaults({ maxResults: 250 });
    const own40 = parseSearchDefaults({ maxResults: 40 });

    it("[FIX-W48-OTA AC2] bounds a customer-scope search by the storefront's limit, the default of 150 or its own", () => {
      expect(offersBoundOf(byDefault, "customer")).toBe(150);
      // No storefront limit of its own: 150, and a search may ask for fewer, never for more.
      expect(simpleMax(withoutMax, byDefault, "customer")).toBe(150);
      expect(simpleMax({ ...SIMPLE, max: 250 }, byDefault, "customer")).toBe(150);
      expect(simpleMax({ ...SIMPLE, max: 60 }, byDefault, "customer")).toBe(60);
      expect(advancedMax(undefined, byDefault, "customer")).toBe(150);
      expect(advancedMax(250, byDefault, "customer")).toBe(150);
      expect(advancedMax(60, byDefault, "customer")).toBe(60);
      // A storefront that sets 250 keeps it: 250 by default and at most.
      expect(simpleMax(withoutMax, own250, "customer")).toBe(250);
      expect(simpleMax({ ...SIMPLE, max: 300 }, own250, "customer")).toBe(250);
      expect(simpleMax({ ...SIMPLE, max: 200 }, own250, "customer")).toBe(200);
      expect(advancedMax(undefined, own250, "customer")).toBe(250);
      expect(advancedMax(400, own250, "customer")).toBe(250);
      // A lower limit of its own bounds both modes as before.
      expect(simpleMax(withoutMax, own40, "customer")).toBe(40);
      expect(simpleMax({ ...SIMPLE, max: 150 }, own40, "customer")).toBe(40);
      expect(advancedMax(undefined, own40, "customer")).toBe(40);
      expect(advancedMax(150, own40, "customer")).toBe(40);
    });

    it("[FIX-W48-OTA AC2] bounds a console-scope search by 250 whatever the storefront's limit, and asks for 250 when it names none", () => {
      for (const defaults of [byDefault, own250, own40]) {
        expect(offersBoundOf(defaults, "console")).toBe(MAX_OFFERS_PER_SEARCH);
        expect(simpleMax(withoutMax, defaults, "console")).toBe(250);
        expect(simpleMax({ ...SIMPLE, max: 300 }, defaults, "console")).toBe(250);
        expect(simpleMax({ ...SIMPLE, max: 200 }, defaults, "console")).toBe(200);
        // The OTA admin's shopping page asks for 50.
        expect(simpleMax({ ...SIMPLE, max: 50 }, defaults, "console")).toBe(50);
        expect(advancedMax(undefined, defaults, "console")).toBe(250);
        expect(advancedMax(400, defaults, "console")).toBe(250);
        expect(advancedMax(175, defaults, "console")).toBe(175);
      }
    });
  });
});

describe("the adapter's copies of the mapper's request type and bound", () => {
  it("builds the request type a search row stores, and bounds a console search by the offers a search stores", () => {
    expectTypeOf<AmadeusSearchRequest>().toEqualTypeOf<StoredAmadeusSearchRequest>();
    expect(MAX_FLIGHT_OFFERS).toBe(MAX_OFFERS_PER_SEARCH);
  });
});

describe("today's request problems [OBE-115]", () => {
  // The block's acceptance: a request that `buildAmadeusSearch` refused before the move gets the same code, path and
  // message. Each problem below is the one the code of shopping/offers.mapper.ts answered before OBE-115.
  const simple: FlightSearchSimpleRequest = {
    mode: "simple",
    originLocationCode: "MAD",
    destinationLocationCode: "ORY",
    departureDate: "2027-01-15",
    adults: 1,
  };
  const advanced = (query: Partial<FlightSearchAdvancedRequest["query"]>): FlightSearchCreateRequest =>
    ({
      mode: "advanced",
      query: {
        originDestinations: [
          {
            id: "1",
            originLocationCode: "MAD",
            destinationLocationCode: "PAR",
            departureDateTimeRange: { date: "2027-01-15" },
          },
        ],
        travelers: [{ id: "1", travelerType: "ADULT" }],
        sources: ["GDS"],
        ...query,
      },
    }) as FlightSearchCreateRequest;
  const travelers = (types: readonly string[]) =>
    types.map((travelerType, index) => ({
      id: String(index + 1),
      travelerType,
    })) as FlightSearchAdvancedRequest["query"]["travelers"];

  it.each([
    [
      "SIMPLE, more than 9 adults and children",
      { ...simple, adults: 5, children: 5 },
      "/children",
      "range",
      "Adults and children together may be at most 9.",
      "validation",
    ],
    [
      "SIMPLE, more infants than adults",
      { ...simple, infants: 2 },
      "/infants",
      "range",
      "Each infant travels on the lap of an adult: no more infants than adults.",
      "validation",
    ],
    [
      "SIMPLE, included and excluded airlines",
      { ...simple, includedAirlineCodes: ["AF"], excludedAirlineCodes: ["IB"] },
      "/excludedAirlineCodes",
      "conflict",
      "includedAirlineCodes and excludedAirlineCodes cannot be combined.",
      "validation",
    ],
    [
      "SIMPLE, a return before the departure",
      { ...simple, returnDate: "2027-01-14" },
      "/returnDate",
      "range",
      "The return date must be on or after the departure date.",
      "validation",
    ],
    [
      "ADVANCED, no origin",
      advanced({ originDestinations: [{ id: "1", destinationLocationCode: "PAR" }] }),
      "/query/originDestinations/0/originLocationCode",
      "required",
      "originLocationCode is required.",
      "validation",
    ],
    [
      "ADVANCED, no date",
      advanced({
        originDestinations: [{ id: "1", originLocationCode: "MAD", destinationLocationCode: "PAR" }],
      }),
      "/query/originDestinations/0/departureDateTimeRange",
      "required",
      "Each origin and destination needs a departure (or arrival) date.",
      "validation",
    ],
    [
      "ADVANCED, 10 travellers older than two",
      advanced({ travelers: travelers(Array.from({ length: 10 }, () => "ADULT")) }),
      "/query/travelers",
      "range",
      "At most 9 travellers older than two years.",
      "validation",
    ],
    [
      "ADVANCED, more infants than adults",
      advanced({ travelers: travelers(["ADULT", "HELD_INFANT", "SEATED_INFANT"]) }),
      "/query/travelers",
      "range",
      "Each infant travels with an adult: no more infants than adults.",
      "validation",
    ],
    [
      "ADVANCED, negotiated fares in customer scope",
      advanced({ searchCriteria: { pricingOptions: { fareType: ["NEGOTIATED"] } } }),
      "/query/searchCriteria/pricingOptions",
      "not_allowed",
      "Negotiated and corporate fares are not enabled for this storefront.",
      "negotiated",
    ],
    [
      "ADVANCED, no source the storefront allows",
      advanced({ sources: ["EAC"] }),
      "/query/sources",
      "not_allowed",
      "None of the requested sources is enabled.",
      "sources",
    ],
  ] as const)("%s", (_case, request, path, code, message, kind) => {
    const defaults = parseSearchDefaults({ sources: ["GDS"] });
    expect(buildAmadeusSearch(request as FlightSearchCreateRequest, "EUR", defaults, "customer")).toEqual({
      path,
      code,
      message,
      kind,
    });
  });
});
