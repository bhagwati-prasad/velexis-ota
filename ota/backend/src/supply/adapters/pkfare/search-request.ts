// The PKFare adapter's pure search request (OBE-160 steps 2 and 3; multi-supplier plan §4.1, §4.2 and §9.1, plan key
// BM6-03; ADR-0030 items 1 and 13; OADR-0019 items 1 and 3): a flights.search body as PKFare's Shopping request, or
// `skipped` with the reason the source is not called. It is the `prepare` step of the adapter's search call
// (search-call.ts): pure, no I/O, no clock, no injection, and it answers no request problem (the Amadeus adapter's
// `prepare` answers the request's validation errors; this one never does).
//
// The limits are the facts of ota/docs/suppliers/pkfare-facts.md, read in step 1 (no fact differs from the block):
//   - at most 2 journeys (PKF-015, B066), skipped `journeys`;
//   - at most 9 travellers with a seat (PKF-015, P004): a SIMPLE search's adults and children, an ADVANCED search's
//     travellers but its held infants (a seated infant takes a seat), skipped `travellers`;
//   - no more infants than adults (PKF-015, P009): a SIMPLE search's `infants`, which travel on a lap, against its adults;
//     an ADVANCED search's held infants against its travellers of the adult types; skipped `infants`;
//   - the currency: a Shopping request names none and each solution carries its own (PKF-016); which currencies
//     Velexis's account quotes is assumed (PKF-017, Q17), so the declaration names the sandbox's one currency
//     (PKFARE_SEARCH_CURRENCIES), and the engine skips a search in another currency `currency` before `prepare` runs
//     (supply-engine.ts, `quotesCurrency`). 2026-12-22 (OBE-166, ruling (c) of its block's note of 2026-12-22): the
//     interface lists `currency` among the skip reasons "as `prepare` answers it" (src/supply/interface/adapter.ts), so
//     `prepare` itself skips a search in a currency the declaration does not name, `currency`, after the three limits
//     above and before `unsupported_query`; the engine's skip before `prepare` stays, so the engine still never calls
//     `prepare` for such a search (pkfare.adapter.test.ts). The conformance suite's capability case found it (a query in
//     EUR was prepared).
// Then what PKFare's Shopping cannot serve, skipped `unsupported_query` after the limits and the currency (so the reason
// of a search over a limit is that limit's): every ADVANCED search (plan §9.1, row A5: a source that cannot serve the
// advanced body is skipped; Shopping takes no time windows, connection rules, cabin restrictions per leg, sources or
// pricing options), and a SIMPLE search that excludes airlines (Shopping names airlines to search, `airline`, never
// airlines to leave out).
//
// The request is Shopping V10's `search` (`API Docs/API Reference/Air ticket booking APIs/Shopping V10.md`, its request
// schema, and the example of tools/pkfare-stub/README.md, "Arguments"): `adults`, `children`, `infants`, `nonstop` (1 or
// 0), `airline` (the included airlines, comma-separated, or empty), `solutions` and `searchAirLegs` of `cabinClass`,
// `origin`, `destination` and `departureDate`, one leg per journey (a return is its second). The cabin is the search's
// (or the storefront's default cabin) in PKFare's words, else the page's default, Economy. `solutions` is the merge's
// limit (`mergeLimitOf` of shopping/searches.service.ts, whose rule PKFARE_SOLUTIONS_BOUND and `solutionsOf` copy, as
// the Amadeus adapter's request carries `max`), so the limit is part of what the source prepared and of the search's
// single-flight key (the block's note of 2026-11-30, point (1), and point (3) (a) of its note of 2026-12-16). The
// authentication is the client's (pkfare.client.ts); the set records answers, not requests, so no test compares this body
// with a recorded one.
//
// Proposed (lead), made after the owner's go for wave 87 and named in the wave's report, where the owner may change it:
// the currency `USD` (the sandbox's), the SIMPLE search that excludes airlines skipped `unsupported_query`, the cabin's
// default `Economy`, `nonstop` and `airline` always sent (the page lists them as required), `solutions` as the merge's
// limit, and the names of this file.
// 2026-12-17: accepted with the owner's go for wave 88.
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// the currency skip in `prepare`, its place after the limits and before `unsupported_query`, and the name
// `otherCurrency`. 2026-12-23: accepted with the owner's go for wave 93.
import type { components } from "@velexis/api-types";
import type { SearchPreparation, SearchQuery } from "../../interface";

type Schemas = components["schemas"];
type FlightSearchSimpleRequest = Schemas["FlightSearchSimpleRequest"];
type FlightSearchAdvancedQuery = Schemas["FlightSearchAdvancedQuery"];

/** Shopping V10's path of the recorded set (PKF-113; the owner's answer to (46a), 2026-12-16). */
export const PKFARE_SHOPPING_PATH = "/json/shoppingV10";

/** The most journeys of one Shopping request (PKF-015, B066). */
export const PKFARE_MAX_JOURNEYS = 2;

/** The most travellers with a seat of one Shopping request (PKF-015, P004). */
export const PKFARE_MAX_SEATED_TRAVELLERS = 9;

/** The currencies the declaration names: the sandbox's (PKF-016; PKF-017 assumed, Q17). See the file header. */
export const PKFARE_SEARCH_CURRENCIES: readonly string[] = Object.freeze(["USD"]);

/**
 * The most solutions one search asks for: the most offers a search stores (MAX_OFFERS_PER_SEARCH of
 * shopping/offers.mapper.ts, OADR-0002 point 1), this folder's own copy (search-request.test.ts holds them equal).
 */
export const PKFARE_SOLUTIONS_BOUND = 250;

/** PKFare's cabin words (Shopping V10's `cabinClass`) for the contract's cabins. */
const CABINS: Readonly<Record<string, string>> = Object.freeze({
  ECONOMY: "Economy",
  PREMIUM_ECONOMY: "PremiumEconomy",
  BUSINESS: "Business",
  FIRST: "First",
});

/** The cabin Shopping searches when the search names none: the page's default. */
const DEFAULT_CABIN = "Economy";

const ADULT_TYPES: ReadonlySet<string> = new Set(["ADULT", "SENIOR", "YOUNG", "STUDENT"]);

/** One leg of Shopping's `searchAirLegs`. */
export interface PkfareSearchAirLeg {
  readonly cabinClass: string;
  readonly origin: string;
  readonly destination: string;
  readonly departureDate: string;
}

/** Shopping V10's `search` (see the file header). */
export interface PkfareShoppingSearch {
  readonly adults: number;
  readonly children: number;
  readonly infants: number;
  /** 1: non-stop flights only; 0: any. */
  readonly nonstop: 0 | 1;
  /** The airlines to search, comma-separated; empty for any. */
  readonly airline: string;
  /** How many solutions to answer: the merge's limit. */
  readonly solutions: number;
  readonly searchAirLegs: readonly PkfareSearchAirLeg[];
}

/** The request the adapter prepares and its call sends as Shopping's body (the client adds `authentication`). */
export interface PkfareShoppingRequest {
  readonly search: PkfareShoppingSearch;
}

/**
 * The merge's limit of a search, by the rule of `mergeLimitOf` (shopping/searches.service.ts), which this folder may not
 * import (X-060's rule 2): what the search asks for (`max` of SIMPLE, `searchCriteria.maxFlightOffers` of ADVANCED),
 * bounded by the storefront limit in customer scope and by PKFARE_SOLUTIONS_BOUND in console scope, or that bound when
 * the search names none (search-request.test.ts holds the two equal).
 */
export function solutionsOf(query: SearchQuery): number {
  const bound = Math.min(
    query.scope === "console" ? PKFARE_SOLUTIONS_BOUND : query.defaults.maxResults,
    PKFARE_SOLUTIONS_BOUND,
  );
  const named =
    query.request.mode === "simple" ? query.request.max : query.request.query.searchCriteria?.maxFlightOffers;
  const asked =
    typeof named === "number" && Number.isFinite(named) && named >= 1 ? Math.floor(named) : undefined;
  return Math.min(asked ?? bound, bound);
}

/** What the limits read of a search: its journeys, its travellers with a seat, its infants and its adults. */
interface Counts {
  readonly journeys: number;
  readonly seated: number;
  readonly infants: number;
  readonly adults: number;
}

function simpleCounts(request: FlightSearchSimpleRequest): Counts {
  const adults = request.adults;
  return {
    journeys: request.returnDate === undefined ? 1 : 2,
    seated: adults + (request.children ?? 0),
    infants: request.infants ?? 0,
    adults,
  };
}

function advancedCounts(query: FlightSearchAdvancedQuery): Counts {
  const held = query.travelers.filter((traveler) => traveler.travelerType === "HELD_INFANT").length;
  return {
    journeys: query.originDestinations.length,
    seated: query.travelers.length - held,
    infants: held,
    adults: query.travelers.filter((traveler) => ADULT_TYPES.has(traveler.travelerType)).length,
  };
}

/** The skip of a search over one of the limits of the file header, or `undefined`. */
function overLimit(counts: Counts): SearchPreparation<PkfareShoppingRequest> | undefined {
  if (counts.journeys > PKFARE_MAX_JOURNEYS) {
    return { kind: "skipped", reason: "journeys" };
  }
  if (counts.seated > PKFARE_MAX_SEATED_TRAVELLERS) {
    return { kind: "skipped", reason: "travellers" };
  }
  if (counts.infants > counts.adults) {
    return { kind: "skipped", reason: "infants" };
  }
  return undefined;
}

/**
 * OBE-166: the skip of a search in a currency the declaration does not name (PKFARE_SEARCH_CURRENCIES), or `undefined`
 * (see the file header).
 */
function otherCurrency(query: SearchQuery): SearchPreparation<PkfareShoppingRequest> | undefined {
  return PKFARE_SEARCH_CURRENCIES.includes(query.currency)
    ? undefined
    : { kind: "skipped", reason: "currency" };
}

/**
 * The Shopping request of `query`, or `skipped` with its reason (see the file header). Pure: the same query always gives
 * the same answer, and it never answers a problem.
 */
export function preparePkfareShopping(query: SearchQuery): SearchPreparation<PkfareShoppingRequest> {
  const { request } = query;
  if (request.mode !== "simple") {
    return (
      overLimit(advancedCounts(request.query)) ??
      otherCurrency(query) ?? { kind: "skipped", reason: "unsupported_query" }
    );
  }
  const limited = overLimit(simpleCounts(request)) ?? otherCurrency(query);
  if (limited !== undefined) {
    return limited;
  }
  if ((request.excludedAirlineCodes ?? []).length > 0) {
    return { kind: "skipped", reason: "unsupported_query" };
  }
  const travelClass = request.travelClass ?? query.defaults.cabin;
  const cabinClass = (travelClass === undefined ? undefined : CABINS[travelClass]) ?? DEFAULT_CABIN;
  const legs: PkfareSearchAirLeg[] = [
    {
      cabinClass,
      origin: request.originLocationCode,
      destination: request.destinationLocationCode,
      departureDate: request.departureDate,
    },
  ];
  if (request.returnDate !== undefined) {
    legs.push({
      cabinClass,
      origin: request.destinationLocationCode,
      destination: request.originLocationCode,
      departureDate: request.returnDate,
    });
  }
  return {
    kind: "prepared",
    request: {
      search: {
        adults: request.adults,
        children: request.children ?? 0,
        infants: request.infants ?? 0,
        nonstop: (request.nonStop ?? query.defaults.nonStop) === true ? 1 : 0,
        airline: (request.includedAirlineCodes ?? []).join(","),
        solutions: solutionsOf(query),
        searchAirLegs: legs,
      },
    },
  };
}
