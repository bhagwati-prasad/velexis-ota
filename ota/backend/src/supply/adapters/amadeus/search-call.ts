// The Amadeus adapter's search call (OBE-115; multi-supplier plan §4.1 and §4.2, plan key E2-08; ADR-0030 items 1 and
// 13, OADR-0019 items 1, 3 and 8): `prepare`, Flight Offers Search and the source's deadline, as the file header of
// amadeus.adapter.ts ("Search") describes them. The engine (src/supply/engine/) calls it through the adapter that the
// supply registry holds; no business module does. Like every file of the folder it imports no business module (X-060
// step 2).
import { AppError } from "@velexis/errors";
import type {
  SearchCall,
  SearchCallResult,
  SearchedOffer,
  SearchPreparation,
  SearchQuery,
  SupplyCallContext,
} from "../../interface";
import type { AmadeusClient, AmadeusResponse } from "./amadeus.client";
import type { AmadeusCallContext } from "./call-context";
import { AMADEUS_OFFER_READER } from "./offer-reader";
import { buildAmadeusSearch, type AmadeusSearchRequest } from "./search-request";

/** A one-way combination of the answer, by the supplier offer references of its offers. */
export interface AmadeusOneWayCombination {
  readonly originDestinationId: string;
  readonly offerRefs: readonly string[];
}

/** An offer of the answer with its rank in the answer (`flight_offers.position`). */
export type AmadeusSearchedOffer = SearchedOffer & { readonly position: number };

/**
 * What the search call answers beside the interface's members (see "Search" in the file header): the answer's
 * dictionaries and warnings as Amadeus sent them, which the search stores, its one-way combinations by offer reference,
 * and each offer's rank in the answer.
 */
export interface AmadeusSearchSupplement {
  readonly dictionaries: unknown;
  readonly warnings: unknown;
  readonly oneWayCombinations: readonly AmadeusOneWayCombination[];
}

/** The search call's answer: an outcome of the interface, with the supplement on an answer that came. */
export type AmadeusSearchAnswer =
  | (Omit<Extract<SearchCallResult, { outcome: "ok" }>, "offers"> & {
      readonly offers: readonly AmadeusSearchedOffer[];
    } & AmadeusSearchSupplement)
  | (Extract<SearchCallResult, { outcome: "empty" }> & AmadeusSearchSupplement)
  | Extract<SearchCallResult, { outcome: "failed" | "timed_out" }>;

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The airports of the answer's `dictionaries.locations` with their city code (the trip type). */
function cityOfAirportOf(dictionaries: unknown): Record<string, string> {
  const locations = isRecord(dictionaries) ? dictionaries["locations"] : undefined;
  if (!isRecord(locations)) {
    return {};
  }
  const cities: Record<string, string> = {};
  for (const [code, location] of Object.entries(locations)) {
    const cityCode = isRecord(location) ? location["cityCode"] : undefined;
    if (typeof cityCode === "string") {
      cities[code] = cityCode;
    }
  }
  return cities;
}

/** `meta.oneWayCombinations` of the answer: the entries with an `originDestinationId`, their offer ids as text. */
function oneWayCombinationsOf(meta: unknown): AmadeusOneWayCombination[] {
  const value = isRecord(meta) ? meta["oneWayCombinations"] : undefined;
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry: unknown) => {
    if (!isRecord(entry) || typeof entry["originDestinationId"] !== "string") {
      return [];
    }
    const ids = entry["flightOfferIds"];
    return [
      {
        originDestinationId: entry["originDestinationId"],
        offerRefs: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [],
      },
    ];
  });
}

/** The search call's outcome of a client error: its own timeout or Amadeus's (`504`) is `timed_out`, else `failed`. */
function failedSearch(error: AppError): AmadeusSearchAnswer {
  return { outcome: error.code === "SUPPLIER_TIMEOUT" ? "timed_out" : "failed", error, call: null };
}

/**
 * The Amadeus search call (see "Search" in the file header): the pure `prepare` step, Flight Offers Search through the
 * client, and the deadline the engine gives the call, the client's timeout of Flight Offers Search.
 */
export class AmadeusSearchCall implements SearchCall<AmadeusSearchRequest> {
  constructor(private readonly client: AmadeusClient) {}

  /** The source's deadline (milliseconds): the client's timeout of Flight Offers Search, GET and POST alike. */
  get deadlineMs(): number {
    return Math.max(
      this.client.timeoutMsOf("getFlightOffers"),
      this.client.timeoutMsOf("searchFlightOffers"),
    );
  }

  /** Pure: today's `buildAmadeusSearch` and its problems, unchanged. */
  prepare(query: SearchQuery): SearchPreparation<AmadeusSearchRequest> {
    const built = buildAmadeusSearch(query.request, query.currency, query.defaults, query.scope);
    return "kind" in built ? { kind: "problem", problem: built } : { kind: "prepared", request: built };
  }

  /** Flight Offers Search with the prepared request, its answer read by the adapter's offer reader. */
  async send(context: SupplyCallContext, request: AmadeusSearchRequest): Promise<AmadeusSearchAnswer> {
    const callContext: AmadeusCallContext = {
      tenantId: context.tenantId,
      environment: context.environment,
      operation: context.operation,
      requestId: context.requestId,
      ...(context.staffId === undefined ? {} : { staffId: context.staffId }),
      ...(context.searchId === undefined ? {} : { searchId: context.searchId }),
    };
    const options = { signal: context.signal };
    let reply: AmadeusResponse<unknown>;
    try {
      reply =
        request.operationId === "getFlightOffers"
          ? await this.client.getFlightOffers(
              callContext,
              { query: request.query as Parameters<AmadeusClient["getFlightOffers"]>[1]["query"] },
              options,
            )
          : await this.client.searchFlightOffers(
              callContext,
              {
                // The body was validated against FlightSearchAdvancedQuery, the document's copy of the Amadeus
                // getFlightOffersQuery; the generated Amadeus type differs only in how it spells the same fields.
                body: request.body as unknown as Parameters<AmadeusClient["searchFlightOffers"]>[1]["body"],
              },
              options,
            );
    } catch (error) {
      if (error instanceof AppError) {
        return failedSearch(error);
      }
      throw error;
    }
    return answerOf(reply);
  }
}

/** The answer of Flight Offers Search: its readable offers in order, the unreadable ones counted, and its supplement. */
function answerOf(reply: AmadeusResponse<unknown>): AmadeusSearchAnswer {
  const body = isRecord(reply.body) ? reply.body : {};
  const data: unknown[] = Array.isArray(body["data"]) ? body["data"] : [];
  const offers: AmadeusSearchedOffer[] = [];
  let unreadable = 0;
  data.forEach((payload, position) => {
    const offer = AMADEUS_OFFER_READER.readOffer(payload);
    if (offer === undefined) {
      unreadable += 1;
      return;
    }
    offers.push({ payload, offer, position });
  });
  const call = { supplierRequestId: reply.call.supplierRequestId, durationMs: reply.call.durationMs };
  const supplement: AmadeusSearchSupplement = {
    dictionaries: body["dictionaries"],
    warnings: body["warnings"],
    oneWayCombinations: oneWayCombinationsOf(body["meta"]),
  };
  return offers.length === 0
    ? { outcome: "empty", unreadable, call, ...supplement }
    : {
        outcome: "ok",
        offers,
        unreadable,
        cityOfAirport: cityOfAirportOf(body["dictionaries"]),
        call,
        ...supplement,
      };
}
