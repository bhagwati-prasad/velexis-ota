// The Amadeus adapter's pure search request (OBE-115, its step 1; multi-supplier plan §4.1 and §4.2, plan key E2-08;
// ADR-0030 items 1 and 13, OADR-0019 items 1 and 3): a flights.search body as the Flight Offers Search request, the
// `prepare` step of the adapter's search call (amadeus.adapter.ts). `buildAmadeusSearch` and the types and helpers that
// only it uses moved here from shopping/offers.mapper.ts unchanged, but for their types, which are the interface's
// (`SearchDefaults`, `SearchRequestProblem`, `SearchScope`), and the bound of a console-scope search, the adapter's own
// copy of the 250 offers a search stores (`MAX_FLIGHT_OFFERS`; search-request.test.ts holds it equal to the mapper's
// MAX_OFFERS_PER_SEARCH). Their unit tests moved with them, unchanged (search-request.test.ts).
//
// Pure: no I/O, no clock, no injection. It imports the interface and the contract's types and nothing else of the app:
// no business module (X-060 step 2). The traveller types and the airport code pattern are its own copies; the mapper
// keeps those it still needs for the trip summary (`searchSummaryOf`) and the price shares. The mapper keeps its own
// `AmadeusSearchRequest` too, the type of the request a search row stores, which `searchCriteriaOf` echoes; the two are
// equal (search-request.test.ts). Proposed (lead), made after the owner's go for wave 75 and named in the wave's
// report, where the owner may change it: the file's name and the name `MAX_FLIGHT_OFFERS`. 2026-11-30: accepted with
// the owner's go for wave 76 ("start the next development wave").
import type { components } from "@velexis/api-types";
import type { SearchDefaults, SearchRequestProblem, SearchScope } from "../../interface";

type Schemas = components["schemas"];
type FlightSearchCreateRequest = Schemas["FlightSearchCreateRequest"];
type FlightSearchSimpleRequest = Schemas["FlightSearchSimpleRequest"];
type FlightSearchAdvancedQuery = Schemas["FlightSearchAdvancedQuery"];
/** Who reads the answer: customer scope or console scope (the mapper's `OfferScope`). */
type OfferScope = SearchScope;

/**
 * The most offers a console-scope search asks Amadeus for (`maxFlightOffers` ≤ 250): the most offers a search stores
 * (OADR-0002 point 1), the mapper's MAX_OFFERS_PER_SEARCH.
 */
export const MAX_FLIGHT_OFFERS = 250;

/** Traveller types that count as adults (the mapper's copy serves the trip summary). */
const ADULT_TYPES: ReadonlySet<string> = new Set(["ADULT", "SENIOR", "YOUNG", "STUDENT"]);
const INFANT_TYPES: ReadonlySet<string> = new Set(["HELD_INFANT", "SEATED_INFANT"]);
const IATA_LOCATION = /^[A-Z]{3}$/;

/**
 * The most offers a search of `scope` asks Amadeus for, and what it asks for when it names none (`max` of SIMPLE,
 * `searchCriteria.maxFlightOffers` of ADVANCED): in customer scope (the storefront, key callers) the storefront limit,
 * `defaults.maxResults` (the mapper's DEFAULT_OFFERS_PER_SEARCH unless `search_defaults` sets 1 to 250); in console
 * scope (the OTA admin, a `console:automation` key) MAX_FLIGHT_OFFERS, whatever the storefront limit (lead decision
 * (15i) of 2026-11-11, FIX-W48-OTA: console searches keep 250 as their bound).
 */
export function offersBoundOf(defaults: SearchDefaults, scope: OfferScope): number {
  return scope === "console" ? MAX_FLIGHT_OFFERS : defaults.maxResults;
}

/** The Amadeus request of a search: the GET query (SIMPLE) or the POST body (ADVANCED), defaults applied. */
export type AmadeusSearchRequest =
  | {
      readonly operationId: "getFlightOffers";
      readonly query: Readonly<Record<string, string | number | boolean>>;
    }
  | { readonly operationId: "searchFlightOffers"; readonly body: FlightSearchAdvancedQuery };

/** The most travellers older than two years one search may hold (Amadeus; SIMPLE `adults + children`). */
const MAX_SEATED_TRAVELERS = 9;

/** The fare types and codes a customer-scope ADVANCED search may not send (negotiated fares are not enabled). */
const NEGOTIATED_FARE_TYPES: ReadonlySet<string> = new Set(["NEGOTIATED", "CORPORATE"]);

/**
 * The Amadeus request of `request` in `currency`, or the first problem: SIMPLE checks the traveller counts, the
 * airline lists and the dates; ADVANCED fills `currencyCode`, intersects `sources` with the storefront's, and defaults
 * the three `additionalInformation` flags to `true`; customer scope may not send corporate codes or negotiated fare
 * types. Both modes cap `max` / `maxFlightOffers` by the scope's bound and fill it when absent (`offersBoundOf`).
 */
export function buildAmadeusSearch(
  request: FlightSearchCreateRequest,
  currency: string,
  defaults: SearchDefaults,
  scope: OfferScope,
): AmadeusSearchRequest | SearchRequestProblem {
  if (request.mode === "simple") {
    return simpleQuery(request, currency, defaults, scope);
  }
  return advancedBody(request.query, currency, defaults, scope);
}

function problem(path: string, code: string, message: string): SearchRequestProblem {
  return { path, code, message, kind: "validation" };
}

function simpleQuery(
  request: FlightSearchSimpleRequest,
  currency: string,
  defaults: SearchDefaults,
  scope: OfferScope,
): AmadeusSearchRequest | SearchRequestProblem {
  const children = request.children ?? 0;
  const infants = request.infants ?? 0;
  if (request.adults + children > MAX_SEATED_TRAVELERS) {
    return problem("/children", "range", "Adults and children together may be at most 9.");
  }
  if (infants > request.adults) {
    return problem(
      "/infants",
      "range",
      "Each infant travels on the lap of an adult: no more infants than adults.",
    );
  }
  if (request.includedAirlineCodes !== undefined && request.excludedAirlineCodes !== undefined) {
    return problem(
      "/excludedAirlineCodes",
      "conflict",
      "includedAirlineCodes and excludedAirlineCodes cannot be combined.",
    );
  }
  if (request.returnDate !== undefined && request.returnDate < request.departureDate) {
    return problem("/returnDate", "range", "The return date must be on or after the departure date.");
  }
  const query: Record<string, string | number | boolean> = {
    originLocationCode: request.originLocationCode,
    destinationLocationCode: request.destinationLocationCode,
    departureDate: request.departureDate,
    adults: request.adults,
  };
  if (request.returnDate !== undefined) {
    query["returnDate"] = request.returnDate;
  }
  if (children > 0) {
    query["children"] = children;
  }
  if (infants > 0) {
    query["infants"] = infants;
  }
  const travelClass = request.travelClass ?? defaults.cabin;
  if (travelClass !== undefined) {
    query["travelClass"] = travelClass;
  }
  if (request.includedAirlineCodes !== undefined) {
    query["includedAirlineCodes"] = request.includedAirlineCodes.join(",");
  }
  if (request.excludedAirlineCodes !== undefined) {
    query["excludedAirlineCodes"] = request.excludedAirlineCodes.join(",");
  }
  const nonStop = request.nonStop ?? defaults.nonStop;
  if (nonStop !== undefined) {
    query["nonStop"] = nonStop;
  }
  query["currencyCode"] = currency;
  if (request.maxPrice !== undefined) {
    query["maxPrice"] = request.maxPrice;
  }
  const bound = offersBoundOf(defaults, scope);
  query["max"] = Math.min(request.max ?? bound, bound);
  return { operationId: "getFlightOffers", query };
}

function advancedBody(
  query: FlightSearchAdvancedQuery,
  currency: string,
  defaults: SearchDefaults,
  scope: OfferScope,
): AmadeusSearchRequest | SearchRequestProblem {
  for (const [index, od] of query.originDestinations.entries()) {
    const date = od.departureDateTimeRange?.date ?? od.arrivalDateTimeRange?.date;
    for (const field of ["originLocationCode", "destinationLocationCode"] as const) {
      const code = od[field];
      if (code === undefined || !IATA_LOCATION.test(code)) {
        return problem(`/query/originDestinations/${index}/${field}`, "required", `${field} is required.`);
      }
    }
    if (date === undefined) {
      return problem(
        `/query/originDestinations/${index}/departureDateTimeRange`,
        "required",
        "Each origin and destination needs a departure (or arrival) date.",
      );
    }
  }
  // Amadeus: at most 9 travellers older than two, and one infant per adult (the 18 of `maxItems`). The search row's
  // traveller counts (`smallint`, 0–9 each) hold every request that passes.
  const infants = query.travelers.filter((traveler) => INFANT_TYPES.has(traveler.travelerType)).length;
  const adults = query.travelers.filter((traveler) => ADULT_TYPES.has(traveler.travelerType)).length;
  if (query.travelers.length - infants > MAX_SEATED_TRAVELERS) {
    return problem("/query/travelers", "range", "At most 9 travellers older than two years.");
  }
  if (infants > adults) {
    return problem(
      "/query/travelers",
      "range",
      "Each infant travels with an adult: no more infants than adults.",
    );
  }
  const criteria = query.searchCriteria ?? {};
  const pricing = criteria.pricingOptions;
  if (
    scope === "customer" &&
    ((pricing?.corporateCodes?.length ?? 0) > 0 ||
      (pricing?.fareType ?? []).some((type) => NEGOTIATED_FARE_TYPES.has(type)))
  ) {
    return {
      path: "/query/searchCriteria/pricingOptions",
      code: "not_allowed",
      message: "Negotiated and corporate fares are not enabled for this storefront.",
      kind: "negotiated",
    };
  }
  const allowed = defaults.sources;
  const sources =
    allowed === undefined ? query.sources : query.sources.filter((source) => allowed.includes(source));
  if (sources.length === 0) {
    return {
      path: "/query/sources",
      code: "not_allowed",
      message: "None of the requested sources is enabled.",
      kind: "sources",
    };
  }
  const information = criteria.additionalInformation ?? {};
  const bound = offersBoundOf(defaults, scope);
  return {
    operationId: "searchFlightOffers",
    body: {
      ...query,
      currencyCode: query.currencyCode ?? currency,
      sources,
      searchCriteria: {
        ...criteria,
        maxFlightOffers: Math.min(criteria.maxFlightOffers ?? bound, bound),
        additionalInformation: {
          ...information,
          brandedFares: information.brandedFares ?? true,
          chargeableCheckedBags: information.chargeableCheckedBags ?? true,
          fareRules: information.fareRules ?? true,
        },
      },
    },
  };
}
