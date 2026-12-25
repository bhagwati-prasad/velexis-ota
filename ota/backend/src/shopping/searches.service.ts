// The flight search use cases (OBE-021; ota/docs/flows/search-and-price.md §2 steps 2–5, OADR-0002, OADR-0005):
// `flights.search` (createFlightSearch), `flights.getSearch` (getFlightSearch) and `flights.listResults`
// (listFlightSearchResults).
//
// flights.search, synchronous only (OADR-0002 point 7: `resultOptions.async: true` is 403 FEATURE_DISABLED):
//   1. settings (`storefront_settings`: default currency, offer TTL, `search_defaults`) and the currency (body →
//      X-Currency → default; a currency of `reference.currencies` with at most 2 minor units, which the numeric(12,2)
//      columns hold), then the Amadeus request (offers.mapper.ts `buildAmadeusSearch`);
//   2. single flight (OADR-0002 point 2): `t:<tenantId>:<env>:search:<sha256>` of the normalised criteria (the Amadeus
//      request, the channel and the customer) for 30 s. The first request sets it (`SET NX`) and runs the search; an
//      identical request meanwhile waits up to 30 s for the search id the first one writes there after its commit
//      (in place of its own value, keeping the key's expiry), and answers with that search. When the first one fails
//      it deletes the key and a waiting request runs the search itself. Without Redis there is no single flight (and
//      the Amadeus buckets answer 503);
//   3. the search row is inserted `pending` in a short transaction of its own (so the client's `supplier_requests` row
//      links to it), then Amadeus is called outside any transaction (AmadeusClient: rate limits, timeouts, retries,
//      error mapping). A failed call marks the row `failed` with the public error code and the error is answered;
//   4. one transaction prices every offer with the engine (step `search`: markup only), drops offers over the SIMPLE
//      `maxPrice` per traveller (selling) and offers that cannot be read or priced, keeps at most 250, computes the
//      best scores, facets and highlights, inserts the `flight_offers` rows with their source (Amadeus, OBE-113) and
//      completes the search (`expires_at = now + offer_ttl_minutes`). When it fails the row is marked `failed` too:
//      none stays `pending`. 2026-11-30 (OBE-116): the offers it prices are the engine's merged list, which holds
//      offers in the search's currency only and at most the search's limit (`mergeLimitOf`), each source within its
//      share; with one source that is the source's list cut at the limit, as before;
//   5. the answer is the search with the first page (resultOptions: limit, sort, view) read back like listResults.
//
// Reads: a search is readable in the request's environment only; a search bound to a customer only by that customer
// and in console scope (`404` otherwise). getSearch answers `status: "expired"` after `expires_at` (the document's
// getFlightSearch has no 410); listResults answers `410 SEARCH_EXPIRED`, `409 SEARCH_NOT_COMPLETED` for a pending or
// failed search, and pages in SQL (searches.repository.ts) with facets over the summary columns (facets.ts).
//
// 2026-12-02 (OBE-150): the answers are built after the tenant transaction from what it read (`SupplyDraft`), once
// OBE-148's helper has told, outside the transaction, which of the search's sources and offers' rows are of a source
// Velexis supplies (velexis-supply.ts). When such a source took part in the search (`flight_search_sources`, any outcome
// but `skipped`) the criteria echo names no supplier request, in both scopes, and customer scope gets none of the
// suppliers' `warnings`; an offer of such a source has no `amadeus` member in customer scope (offers.mapper.ts).
// 2026-12-10 (OBE-152; ADR-0030 Annex A rule 1.1, plan key OS-07): console scope gets none of the suppliers' `warnings`
// and no `diagnostics` (the supplier call's details) either when such a source took part, and its offers have no
// `amadeus` member there too. A search of an OTA's own sources only answers as before.
//
// Dictionaries come from the reference schema, completed by the Amadeus dictionaries of the search. The verbatim
// Amadeus dictionaries (`dictionaries.amadeus`, console scope) are left out: the document's AmadeusDictionaries
// requires a property literally named `key` in `locations` and `currencies` (a defect of the merged Amadeus
// definition), which no Amadeus answer has, so no answer carrying them could match the document.
//
// 2026-12-09 (OBE-144; multi-supplier plan §4.9, its last bullet, plan key BM3-03; OADR-0019 open question 2, confirmed
// by the owner on 2026-12-09): step 1 also reads the OTA's `ticketing_policy`, which the search hands to the engine
// (`SearchOptions`): for an OTA on `manual_review` the engine leaves a source paid from a supplier balance out at its
// pre-action point, with no adapter call, and the search stores its `flight_search_sources` row `skipped` with the
// engine's reason `ticketing_policy` (supply/engine/ticketing-policy.ts). A search whose every source is left out answers
// as a search without a source does (`SUPPLIER_NOT_CONFIGURED`, searchFailureOf).
//
// 2026-12-16 (OBE-160; multi-supplier plan §4.1, plan key BM6-03; the lead's ruling S12 and its block's notes): the
// engine's second source is PKFare's (src/supply/adapters/pkfare/), whose offers are stored like any source's, under
// their source, with their reference in `supplier_offer_ref` and no `amadeus_offer_id` (an Amadeus offer keeps its id
// there, as before). The search row's `amadeus_request` holds the Amadeus source's prepared request only
// (`storedRequestOf`): none for a search that called other sources but not Amadeus's, whose criteria echo then names no
// supplier request (`searchCriteriaOf` without one, OBE-150's form), in both scopes. `run` writes the plan's sources
// before the fan-out, in the transaction that inserts the pending search (`plannedRecords`: a source its `prepare`
// skipped `skipped` with its reason, every other `failed` until its answer); `complete` and `fail` replace them with
// the answer's, so a pending search, or one that failed in the engine before an answer, tells which sources took part
// (OBE-150's echo, the block's note of 2026-12-03). The upsell links of a page (`offerIdsOf`) name Amadeus offers only:
// another supplier's offer has none and is left out. The merge's limit stays out of the single-flight key: PKFare's
// prepared request carries it, as Amadeus's carries `max` (the block's note of 2026-11-30, point (1)). The two points of
// the note of 2026-12-10 stay as they are: the key gains no ticketing policy, and a search that a hook or the settings
// resolver closes answers `failed` for every source, `fail`'s rows replacing the plan's. 2026-12-24
// (FIX-W93-STALE-CODE): `amadeus_request` goes by the plan's sources, not by what the search called: a search that
// called other sources but not Amadeus's stores none only when no source of its plan (a source that is on) is an
// Amadeus source with a prepared request, and stores that request even when the pre-action left the source out
// (`storedRequestOf`).
//
// 2026-12-19 (OBE-192; plan A15 and A20; tenant migration 0017): the search's query names the minor units of its
// currency (`SearchQuery.minorUnits`), which the price rules at Search's post-action point round an adjustment to. An
// offer that a Velexis price rule adjusted comes with its hooks' reading (the supplier's net plus the adjustment) and
// the rule (`priceRule`, supply/engine): `netTotalOf` gives the cost price, which `net_total` stores and the markup
// engine takes as net (`priceOffer` is unchanged, and both selling CHECKs hold), and the offer stores the adjustment as
// its own amount (`price_adjustment`, the net total less the source's own `grandTotal`: `storedPriceAdjustment`), null
// without a rule. The stored payload stays the supplier's. The single-flight key is unchanged (the plan's
// preparations): two identical searches price with the same rules. No answer returns the adjustment or the rule.
import { createHash } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { components } from "@velexis/api-types";
import { AppError, isErrorCode, toErrorEnvelope, type ErrorCode } from "@velexis/errors";
import type { Redis } from "ioredis";
import { PinoLogger } from "nestjs-pino";
import { Clock } from "../common/clock";
import { RequestContext } from "../common/http/request-context";
import { IdGenerator } from "../common/ids";
import { redisKeys, type RedisKey } from "../common/redis/redis.keys";
import { REDIS_CLIENT } from "../common/redis/redis.module";
import { priceOffer } from "../pricing/pricing-engine";
import { Money, PricingInputError, type PricingResult } from "../pricing/pricing.types";
import { RulesRepository } from "../pricing/rules.repository";
import { PlatformCache } from "../tenancy/platform-cache";
import { displayLanguage, ReferenceNames } from "../reference/reference.mapper";
import { TenantContext, type RequestTenant } from "../tenancy/tenant-context";
import { TenantTx, type TenantTransaction } from "../tenancy/tenant-tx";
import {
  bestScores,
  computeFacets,
  decodeCursor,
  emptyFacets,
  encodeCursor,
  highlightsOf,
  parseResultFilters,
  resultFingerprint,
  type FacetRow,
  type Facets,
  type FlightSearchHighlights,
  type ResultFilters,
  type ResultQuery,
  type ResultSort,
} from "./facets";
import {
  codesOf,
  criteriaRequestOf,
  leadPricing,
  MAX_OFFERS_PER_SEARCH,
  netTotalOf,
  offerColumns,
  parseSearchDefaults,
  pricingInputOf,
  requestedCurrencyOf,
  searchCriteriaOf,
  searchSummaryOf,
  toFlightOffer,
  travelerMarkupShares,
  type AmadeusSearchRequest,
  type DisplayNames,
  type FlightOffer,
  type FlightSearchCreateRequest,
  type LocationInfo,
  type OfferScope,
  type OfferView,
  type ParsedOffer,
} from "./offers.mapper";
import {
  answered,
  searchFailureOf,
  SupplyEngine,
  ticketingPolicyFrom,
  type PlannedPreparation,
  type SearchAnswer,
  type SearchPlan,
  type SearchSourceAnswer,
  type TicketingPolicy,
} from "../supply/engine";
import type {
  OfferPriceRule,
  SearchQuery,
  SearchRequestProblem,
  SupplyCallContext,
} from "../supply/interface";
import { AMADEUS_SUPPLIER, readStoredOffer } from "../supply/readers";
import { sourceOwnersOf, withContentType } from "../supply/registry/content-type";
import type { SupplySource } from "../supply/registry/supply-registry";
import type { SupplySourceRef } from "./offers.repository";
import {
  finishDraft,
  velexisSupplyOf,
  type SupplyDraft,
  type SupplyRow,
  type VelexisSupply,
} from "./velexis-supply";
import {
  SearchesRepository,
  sortKeysOf,
  validCursorKeys,
  type ListedOffer,
  type SearchRow,
  type SearchSourceRecord,
} from "./searches.repository";

type Schemas = components["schemas"];
export type FlightSearch = Schemas["FlightSearch"];
export type FlightSearchResultsPage = Schemas["FlightSearchResultsPage"];
type Dictionaries = Schemas["Dictionaries"];
type DictionaryLocation = Schemas["DictionaryLocation"];
type Warning = Schemas["Warning"];
type OneWayCombination = Schemas["FlightSearchOneWayCombination"];
type MoneyAmount = Schemas["Money"];

/** The input of flights.search. */
export interface CreateSearchInput {
  readonly body: FlightSearchCreateRequest;
  /** `X-Currency`. */
  readonly currencyHeader?: string | undefined;
  /** `Accept-Language`: the language of the dictionaries' country and currency names. */
  readonly acceptLanguage?: string | undefined;
}

/** The names of facet labels stored with a search: the reference data's English names. */
const STORED_NAMES = new ReferenceNames(undefined);

/** The created search and its `Location`. */
export interface CreatedSearch {
  readonly search: FlightSearch;
  readonly location: string;
}

/** The query of flights.listResults (the filters of ResultQuery plus paging). */
export interface ListResultsQuery extends ResultQuery {
  readonly sort?: ResultSort | undefined;
  readonly view?: OfferView | undefined;
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}

/** Defaults of the result options and of listResults (the document's `limit` default). */
const DEFAULT_PAGE_LIMIT = 20;
const DEFAULT_SORT: ResultSort = "best";
const DEFAULT_VIEW: OfferView = "summary";
/** Seconds a client waits before polling a pending search again. */
const PENDING_RETRY_SECONDS = 1;
/** How often a request waiting for an identical search checks the single-flight key. */
export const SINGLE_FLIGHT_POLL_MS = 100;
/** The value of the single-flight key while the first request runs (then the search id). */
const RUNNING = "running:";
const SEARCH_ID = /^srch_[0-9A-Za-z]{16,40}$/;
/** The minor units the money columns (`numeric(12,2)`) can hold. */
const MAX_MINOR_UNITS = 2;

/** ioredis statuses in which the command client cannot answer. */
const REDIS_DOWN: ReadonlySet<string> = new Set(["reconnecting", "close", "end"]);

/** Deletes the key only while it still holds the caller's value (another request may own it after expiry). */
const DELETE_IF_UNCHANGED = `if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end
return 0`;

/**
 * Replaces the caller's value with the search id, keeping the key's expiry: the key lives 30 s from the first request
 * (OADR-0002 point 2, no result cache beyond it), and a key another request took after expiry is left alone.
 */
const REPLACE_IF_UNCHANGED = `if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("SET", KEYS[1], ARGV[2], "KEEPTTL") end
return 0`;

const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON with object keys sorted at every level: equal criteria give equal text, whatever the key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The Amadeus dictionaries of a search answer (`locations`, `carriers`, `aircraft`, `currencies`). */
export interface AmadeusDictionaries {
  readonly locations: Readonly<Record<string, { readonly cityCode?: string; readonly countryCode?: string }>>;
  readonly carriers: Readonly<Record<string, string>>;
  readonly aircraft: Readonly<Record<string, string>>;
  readonly currencies: Readonly<Record<string, string>>;
}

function stringMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

/** The Amadeus dictionaries of an answer (search or upsell), read leniently. */
export function amadeusDictionaries(value: unknown): AmadeusDictionaries {
  const raw = isRecord(value) ? value : {};
  const locations: Record<string, { cityCode?: string; countryCode?: string }> = {};
  if (isRecord(raw["locations"])) {
    for (const [code, location] of Object.entries(raw["locations"])) {
      if (isRecord(location)) {
        const cityCode = location["cityCode"];
        const countryCode = location["countryCode"];
        locations[code] = {
          ...(typeof cityCode === "string" ? { cityCode } : {}),
          ...(typeof countryCode === "string" ? { countryCode } : {}),
        };
      }
    }
  }
  return {
    locations,
    carriers: stringMap(raw["carriers"]),
    aircraft: stringMap(raw["aircraft"]),
    currencies: stringMap(raw["currencies"]),
  };
}

/** Display names and the response's Dictionaries, from the reference schema and the Amadeus dictionaries. */
export interface NameSet {
  readonly names: DisplayNames;
  readonly dictionaries: Dictionaries;
}

/** The codes a response needs names for. */
export interface CodeSet {
  readonly locations: Set<string>;
  readonly carriers: Set<string>;
  readonly aircraft: Set<string>;
  readonly currencies: Set<string>;
}

export function emptyCodes(): CodeSet {
  return { locations: new Set(), carriers: new Set(), aircraft: new Set(), currencies: new Set() };
}

export function addOfferCodes(codes: CodeSet, offer: ParsedOffer): void {
  const found = codesOf(offer);
  found.locations.forEach((code) => codes.locations.add(code));
  found.carriers.forEach((code) => codes.carriers.add(code));
  found.aircraft.forEach((code) => codes.aircraft.add(code));
}

/** A logo URL the document's `format: uri` accepts. */
const ABSOLUTE_URL = /^https?:\/\/[^\s]+$/;

@Injectable()
export class SearchesService {
  constructor(
    private readonly tx: TenantTx,
    private readonly tenants: TenantContext,
    private readonly requestContext: RequestContext,
    private readonly repository: SearchesRepository,
    private readonly rules: RulesRepository,
    private readonly engine: SupplyEngine,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly logger: PinoLogger,
    /**
     * The owners of the sources (OBE-148's helper), for the offers' content type (OBE-153), and the registry reads
     * that `finish` and `supplyOf` tell the rows' sources with (OBE-150).
     */
    private readonly platform: PlatformCache,
  ) {
    logger.setContext(SearchesService.name);
  }

  /** The answer of a draft, its rows' sources told by OBE-148's helper after the transaction (velexis-supply.ts). */
  async finish<T>(draft: SupplyDraft<T>): Promise<T> {
    return await finishDraft(this.platform, this.tenants.require(), draft);
  }

  /** OBE-148's helper's answers for `rows`, in the request's tenant and environment; never inside a transaction. */
  async supplyOf(rows: Iterable<SupplyRow>): Promise<VelexisSupply> {
    return await velexisSupplyOf(this.platform, this.tenants.require(), rows);
  }

  // ---- flights.search ----------------------------------------------------------------------------------------------

  /** Runs (or joins) a synchronous search and answers it with its first page. */
  async create(input: CreateSearchInput): Promise<CreatedSearch> {
    const tenant = this.tenants.require();
    const scope = this.scope();
    const body = input.body;
    if (body.resultOptions?.async === true) {
      throw new AppError("FEATURE_DISABLED", {
        message: "Asynchronous search is not available: search synchronously.",
        details: { feature: "asyncSearch" },
      });
    }
    const prepared = await this.prepare(tenant, body, input.currencyHeader, scope);
    const key = redisKeys.search(tenant.tenantId, tenant.environment, prepared.criteriaHash);
    const searchId = await this.singleFlight(key, () => this.run(tenant, prepared));
    const options = body.resultOptions ?? {};
    const draft = await this.tx.run(async (trx) => {
      const row = await this.repository.searchById(trx, searchId);
      if (row === undefined) {
        throw new Error("a completed search is not readable in its own tenant");
      }
      return await this.searchResponse(
        trx,
        row,
        scope,
        {
          limit: options.limit ?? DEFAULT_PAGE_LIMIT,
          sort: options.sort ?? DEFAULT_SORT,
          view: options.view ?? DEFAULT_VIEW,
        },
        new ReferenceNames(displayLanguage(input.acceptLanguage)),
      );
    });
    return { search: await this.finish(draft), location: `/v1/flight-searches/${searchId}` };
  }

  /**
   * The request, checked, with its settings, currency, the engine's plan (what each source prepared) and the
   * single-flight hash.
   */
  private async prepare(
    tenant: RequestTenant,
    body: FlightSearchCreateRequest,
    currencyHeader: string | undefined,
    scope: OfferScope,
  ): Promise<PreparedSearch> {
    const requested = requestedCurrencyOf(body);
    const loaded = await this.tx.run(async (trx) => {
      const settings = await this.repository.settings(trx);
      if (settings === undefined) {
        return undefined;
      }
      const currency = requested ?? currencyHeader ?? settings.defaultCurrency;
      const [row] = await this.repository.currencies(trx, [currency]);
      return { settings, currency, minorUnits: row?.minorUnits };
    });
    if (loaded === undefined) {
      this.logger.warn({ tenantId: tenant.tenantId }, "search.settings_missing");
      throw new AppError("TENANT_SUSPENDED", { message: "The storefront of this OTA is not ready yet." });
    }
    const { settings, currency, minorUnits } = loaded;
    if (minorUnits === undefined || minorUnits > MAX_MINOR_UNITS) {
      const path =
        requested !== undefined
          ? body.mode === "simple"
            ? "/currencyCode"
            : "/query/currencyCode"
          : currencyHeader !== undefined
            ? "/header/X-Currency"
            : undefined;
      if (path === undefined) {
        throw new AppError("UNPROCESSABLE", {
          message: "The storefront's default currency cannot be searched in.",
        });
      }
      throw new AppError("VALIDATION_FAILED", {
        fieldErrors: [{ path, code: "unsupported", message: "This currency is not supported." }],
      });
    }
    const defaults = parseSearchDefaults(settings.searchDefaults);
    // OBE-192: with the currency's minor units, for the price rules at Search's post-action point.
    const query: SearchQuery = { request: body, currency, defaults, scope, minorUnits };
    const plan = await this.engine.prepareSearch(tenant, query);
    if (plan.kind === "problem") {
      throw problemError(plan.problem);
    }
    const channel = scope === "console" ? "console" : "storefront";
    const customerId = tenant.actor.type === "customer" ? tenant.actor.id : null;
    return {
      request: criteriaRequestOf(body),
      query,
      plan,
      storedRequest: storedRequestOf(plan),
      currency,
      minorUnits,
      offerTtlMinutes: settings.offerTtlMinutes,
      ticketingPolicy: ticketingPolicyFrom(settings.ticketingPolicy),
      channel,
      customerId,
      criteriaHash: singleFlightHashOf(plan.preparations, channel, customerId),
      maxPrice: body.mode === "simple" ? body.maxPrice : undefined,
    };
  }

  /**
   * Runs `search` once per key at a time (OADR-0002 point 2) and returns its search id. A request that finds the key
   * taken waits for the id; when the key disappears without one (the first search failed) it takes the key itself.
   */
  private async singleFlight(key: RedisKey, search: () => Promise<string>): Promise<string> {
    const token = `${RUNNING}${this.ids.newId("srch")}`;
    // An elapsed-time bound (the key's lifetime), not a business time: the monotonic clock, not `Clock`.
    const deadline = performance.now() + key.ttlSeconds * 1000;
    while (performance.now() < deadline) {
      const acquired = await this.tryRedis(() => this.redis.set(key.key, token, "EX", key.ttlSeconds, "NX"));
      if (acquired === undefined) {
        return await search(); // Redis cannot answer: no single flight.
      }
      if (acquired === "OK") {
        try {
          const searchId = await search();
          await this.tryRedis(() => this.redis.eval(REPLACE_IF_UNCHANGED, 1, key.key, token, searchId));
          return searchId;
        } catch (error) {
          await this.tryRedis(() => this.redis.eval(DELETE_IF_UNCHANGED, 1, key.key, token));
          throw error;
        }
      }
      const joined = await this.waitForSearch(key, deadline);
      if (joined !== undefined) {
        this.logger.info({ searchId: joined }, "search.single_flight_joined");
        return joined;
      }
    }
    return await search();
  }

  /** The search id the running request writes under `key`, or `undefined` when the key goes away or time runs out. */
  private async waitForSearch(key: RedisKey, deadline: number): Promise<string | undefined> {
    while (performance.now() < deadline) {
      const value = await this.tryRedis(() => this.redis.get(key.key));
      if (value === undefined || value === null) {
        return undefined;
      }
      if (SEARCH_ID.test(value)) {
        return value;
      }
      await sleep(SINGLE_FLIGHT_POLL_MS);
    }
    return undefined;
  }

  /** A Redis command, or `undefined` when Redis cannot answer (logged once per failure). */
  private async tryRedis<T>(command: () => Promise<T>): Promise<T | undefined> {
    if (REDIS_DOWN.has(this.redis.status)) {
      return undefined;
    }
    try {
      return await command();
    } catch (error) {
      this.logger.warn({ err: error }, "search.single_flight_unavailable");
      return undefined;
    }
  }

  /**
   * Inserts the pending search, searches its sources through the engine and stores the results; returns the search id.
   * The search fails only when no called source answers (`searchFailureOf`), with the error of today when it has one
   * source.
   */
  private async run(tenant: RequestTenant, prepared: PreparedSearch): Promise<string> {
    const searchId = this.ids.newId("srch");
    const createdAt = this.clock.now();
    const summary = searchSummaryOf(prepared.request);
    const [outbound, inbound] = summary.legs;
    await this.tx.run(async (trx) => {
      await this.repository.insertSearch(trx, {
        id: searchId,
        environment: tenant.environment,
        kind: "offers",
        mode: prepared.request.mode,
        channel: prepared.channel,
        customer_id: prepared.customerId,
        criteria: JSON.stringify(prepared.request),
        amadeus_request: prepared.storedRequest === null ? null : JSON.stringify(prepared.storedRequest),
        origin_iata: outbound?.originCode ?? null,
        destination_iata: outbound?.destinationCode ?? null,
        departure_date: outbound?.departureDate ?? null,
        return_date: summary.tripType === "round_trip" ? (inbound?.departureDate ?? null) : null,
        adults: summary.travelers.adults,
        children: summary.travelers.children,
        infants: summary.travelers.infants,
        cabin: summary.travelClass ?? null,
        currency: prepared.currency,
        status: "pending",
        expires_at: addMinutes(createdAt, prepared.offerTtlMinutes),
        created_at: createdAt,
        updated_at: createdAt,
      });
      // OBE-160: the plan's sources before the fan-out, so a pending search tells which sources take part (OBE-150's
      // echo); `complete` and `fail` replace them with the answer's.
      await this.repository.insertSearchSources(trx, searchId, this.plannedRecords(prepared.plan), createdAt);
    });
    const context: SupplyCallContext = {
      tenantId: tenant.tenantId,
      environment: tenant.environment,
      operation: "flights.search",
      requestId: this.tenants.requestId() ?? tenant.requestId,
      searchId,
      // Nothing cancels a search but its sources' deadlines, which the engine owns.
      signal: new AbortController().signal,
    };
    const started = performance.now();
    let answer: SearchAnswer;
    try {
      answer = await this.engine.search(
        context,
        prepared.query,
        prepared.plan,
        mergeLimitOf(prepared.query),
        {
          ticketingPolicy: prepared.ticketingPolicy,
        },
      );
    } catch (error) {
      await this.fail(searchId, error, Math.round(performance.now() - started), "search.failed", []);
      throw error;
    }
    if (answer.kind === "problem") {
      // A planned search answers no problem: its sources' preparations are the plan's.
      const error = problemError(answer.problem);
      await this.fail(searchId, error, Math.round(performance.now() - started), "search.failed", []);
      throw error;
    }
    const failure = searchFailureOf(answer.sources);
    if (failure !== undefined) {
      await this.fail(
        searchId,
        failure,
        Math.round(performance.now() - started),
        "search.failed",
        answer.sources,
      );
      throw failure;
    }
    try {
      await this.complete(tenant, searchId, prepared, answer);
    } catch (error) {
      // The offers could not be priced or stored (their transaction rolled back): the search must not stay `pending`.
      await this.fail(searchId, error, durationOf(answer.sources), "search.store_failed", answer.sources);
      throw error;
    }
    return searchId;
  }

  /**
   * Marks a pending search `failed` with the public code of `error`, with one `flight_search_sources` row per source of
   * the engine's answer, none of them with a stored offer (its own transaction; never throws).
   */
  private async fail(
    searchId: string,
    error: unknown,
    durationMs: number,
    event: string,
    sources: readonly SearchSourceAnswer[],
  ): Promise<void> {
    const code = error instanceof AppError ? error.code : "INTERNAL_ERROR";
    const now = this.clock.now();
    await this.tx
      .run(async (trx) => {
        await this.repository.failSearch(trx, searchId, code, durationMs, now);
        await this.repository.insertSearchSources(trx, searchId, this.sourceRecords(sources, new Map()), now);
      })
      .catch((failure: unknown) => this.logger.error({ err: failure, searchId }, "search.fail_not_recorded"));
    this.logger.warn({ searchId, errorCode: code, durationMs }, event);
  }

  /**
   * One `flight_search_sources` row per source of the plan before the fan-out (OBE-160): a source its `prepare` skipped
   * `skipped` with its reason, every other one `failed` with no offers and no duration until its answer replaces it.
   */
  private plannedRecords(plan: Extract<SearchPlan, { kind: "planned" }>): SearchSourceRecord[] {
    return plan.sources.map(({ source, preparation }) => ({
      id: this.ids.newId("fss"),
      source: sourceRefOf(source),
      outcome: preparation.kind === "skipped" ? "skipped" : "failed",
      skipReason: preparation.kind === "skipped" ? preparation.reason : null,
      ...NO_OFFERS,
      durationMs: null,
    }));
  }

  /** One `flight_search_sources` row per source of the answer, with the offers the search stored of each (`kept`). */
  private sourceRecords(
    sources: readonly SearchSourceAnswer[],
    kept: ReadonlyMap<SupplySource, number>,
  ): SearchSourceRecord[] {
    return sources.map((answer): SearchSourceRecord => {
      const record = {
        id: this.ids.newId("fss"),
        source: sourceRefOf(answer.source),
        outcome: answer.outcome,
      };
      if (answer.outcome === "skipped") {
        return { ...record, skipReason: answer.reason, ...NO_OFFERS, durationMs: null };
      }
      if (!answered(answer)) {
        return { ...record, skipReason: null, ...NO_OFFERS, durationMs: answer.elapsedMs ?? null };
      }
      const received =
        (answer.outcome === "ok" ? answer.offers.length : 0) + answer.unreadable + answer.dropped;
      const stored = kept.get(answer.source) ?? 0;
      return {
        ...record,
        skipReason: null,
        offersReceived: received,
        offersKept: stored,
        offersDropped: received - stored,
        durationMs: answer.elapsedMs,
      };
    });
  }

  /**
   * Prices and stores the merged offers of the engine's answer, each under the source that answered it (OBE-113's
   * insert helper), writes one `flight_search_sources` row per source and completes the search, in one transaction.
   * The offers are read: the adapter of each source read its answer into neutral offers. Before that transaction each
   * offer gets its content type by the owner of its source (OBE-153, supply/registry/content-type.ts): a Velexis
   * source's offer `GDS`, `NDC`, `LCC` or `OTHER`, an own source's offer its supplier's value, so the stored `source`,
   * `toFlightOffer` and the rule matcher see one value. A read of an owner that fails fails the search (`run`).
   */
  private async complete(
    tenant: RequestTenant,
    searchId: string,
    prepared: PreparedSearch,
    answer: Extract<SearchAnswer, { kind: "searched" }>,
  ): Promise<void> {
    const answering = answer.sources.filter(answered);
    const dictionaries = mergedDictionaries(answering);
    const amadeusDictionary = amadeusDictionaries(dictionaries);
    const cities = new Map(
      answering.flatMap((entry) =>
        entry.outcome === "ok" ? [[entry.source, entry.cityOfAirport] as const] : [],
      ),
    );
    const owners = await sourceOwnersOf(
      this.platform,
      tenant,
      answer.offers.map((offer) => offer.source),
    );
    const seen = new Map<SupplySource, Set<string>>();
    const offers: Array<{
      readonly payload: unknown;
      readonly parsed: ParsedOffer;
      readonly position: number | null;
      readonly source: SupplySource;
      readonly priceRule: OfferPriceRule | undefined;
    }> = [];
    // Offers that could not be read, that came twice from one source, or in another currency (no conversion). Since
    // OBE-116 the engine's merge drops an offer in another currency and counts it for its source (`answer.merge`), so
    // every merged offer is in the search's currency; this count still holds it.
    let unreadable =
      answering.reduce((count, entry) => count + entry.unreadable, 0) +
      (answer.merge ?? []).reduce((count, entry) => count + entry.otherCurrency, 0);
    for (const offer of answer.offers) {
      const refs = seen.get(offer.source) ?? new Set<string>();
      seen.set(offer.source, refs);
      if (refs.has(offer.offer.supplierOfferRef)) {
        unreadable += 1;
        continue;
      }
      refs.add(offer.offer.supplierOfferRef);
      offers.push({
        payload: offer.payload,
        parsed: withContentType(offer.offer, owners.get(offer.source) ?? null),
        position: offer.position ?? null,
        source: offer.source,
        priceRule: offer.priceRule,
      });
    }
    const received = answering.reduce(
      (count, entry) => count + (entry.outcome === "ok" ? entry.offers.length : 0) + entry.unreadable,
      0,
    );
    const durationMs = durationOf(answer.sources);
    const now = this.clock.now();
    const expiresAt = addMinutes(now, prepared.offerTtlMinutes);
    const stored = await this.tx.run(async (trx) => {
      const rules = await this.rules.loadActiveRules(trx);
      if (rules.invalidRules.length > 0) {
        this.logger.warn(
          {
            searchId,
            invalidRules: rules.invalidRules.map(({ table, id, reason }) => ({ table, id, reason })),
          },
          "search.pricing_rules_skipped",
        );
      }
      const codes = emptyCodes();
      offers.forEach(({ parsed }) => addOfferCodes(codes, parsed));
      const nameSet = await this.names(trx, codes, amadeusDictionary, STORED_NAMES);
      const countryOf = (code: string): string | null => nameSet.names.location(code)?.countryCode ?? null;
      const rows: StoredCandidate[] = [];
      let unpriced = 0;
      for (const { payload, parsed, position, source, priceRule } of offers) {
        const cityOfAirport = cities.get(source) ?? {};
        const columns = offerColumns(parsed, (code) => cityOfAirport[code] ?? null);
        const netTotal = netTotalOf(parsed, prepared.minorUnits);
        if (netTotal === undefined) {
          unpriced += 1;
          continue;
        }
        let result: PricingResult;
        try {
          result = priceOffer(
            pricingInputOf(parsed, columns, {
              at: now,
              minorUnits: prepared.minorUnits,
              netTotal,
              channel: prepared.channel,
              countryOf,
            }),
            rules.markupRules,
            rules.feeRules,
            { kind: "search" },
          );
        } catch (error) {
          if (!(error instanceof PricingInputError)) {
            throw error;
          }
          unpriced += 1;
          continue;
        }
        if (
          prepared.maxPrice !== undefined &&
          exceedsMaxPrice(
            parsed,
            result,
            prepared,
            storedPriceAdjustment(result.net, priceRule, prepared.minorUnits),
          )
        ) {
          continue;
        }
        rows.push({
          id: this.ids.newId("off"),
          payload,
          parsed,
          position,
          source,
          columns,
          result,
          priceRule,
        });
        if (rows.length === MAX_OFFERS_PER_SEARCH) {
          break;
        }
      }
      if (unreadable + unpriced > 0) {
        this.logger.warn({ searchId, unreadable, unpriced }, "search.offers_skipped");
      }
      const scores = bestScores(
        rows.map((row) => ({
          id: row.id,
          sellingTotal: row.result.selling,
          totalDurationMinutes: row.columns.totalDurationMinutes,
          maxStops: row.columns.maxStops,
        })),
      );
      const money = this.moneyOf(prepared.currency, prepared.minorUnits);
      const facetRows = rows.map((row) => facetRowOf(row));
      const brandLabels = new Map<string, string>();
      for (const row of rows) {
        for (const detail of leadPricing(row.parsed)?.fareDetails ?? []) {
          if (detail.brandedFare !== null && detail.brandedFareLabel !== null) {
            brandLabels.set(detail.brandedFare, detail.brandedFareLabel);
          }
        }
      }
      const facets = computeFacets(
        facetRows,
        {},
        {
          money,
          carrierLabel: (code) => nameSet.names.carrierName(code),
          brandedFareLabel: (code) => brandLabels.get(code) ?? null,
        },
      );
      const highlights = highlightsOf(
        facetRows.map((row) => ({ ...row, bestScore: scores.get(row.id) ?? "1" })),
        money,
      );
      const kept = new Map<SupplySource, number>();
      for (const [source, group] of bySource(rows)) {
        kept.set(source, group.length);
        await this.repository.insertOffers(
          trx,
          sourceRefOf(source),
          group.map((row) => ({
            id: row.id,
            environment: tenant.environment,
            origin: "search",
            search_id: searchId,
            // OBE-160: an Amadeus offer's reference is its Amadeus offer id; another supplier's is `supplier_offer_ref`
            // (tenant migration 0007's CHECK keeps `amadeus_offer_id` on Amadeus rows only).
            ...offerRefColumns(source, row.parsed.supplierOfferRef),
            source: row.parsed.source,
            position: row.position,
            payload: JSON.stringify(row.payload),
            currency: prepared.currency,
            net_total: row.result.net,
            markup_amount: row.result.markupTotal,
            selling_total: row.result.selling,
            // OBE-192: the adjustment of a Velexis price rule inside `net_total`, null without one.
            price_adjustment: storedPriceAdjustment(row.result.net, row.priceRule, prepared.minorUnits),
            markup_rule_id: row.result.markupRuleId,
            validating_carrier: row.columns.validatingCarrier,
            marketing_carriers: [...row.columns.marketingCarriers],
            origin_iata: row.columns.originIata,
            destination_iata: row.columns.destinationIata,
            first_departure_local: row.columns.firstDepartureLocal,
            last_arrival_local: row.columns.lastArrivalLocal,
            itinerary_departure_minutes: [...row.columns.departureMinutes],
            itinerary_arrival_minutes: [...row.columns.arrivalMinutes],
            itinerary_duration_minutes: [...row.columns.durationMinutes],
            max_stops: row.columns.maxStops,
            total_duration_minutes: row.columns.totalDurationMinutes,
            main_cabin: row.columns.mainCabin,
            min_checked_bags: row.columns.minCheckedBags,
            refundable: row.columns.refundable,
            changeable: row.columns.changeable,
            branded_fares: [...row.columns.brandedFares],
            best_score: scores.get(row.id) ?? null,
            bookable_seats: row.columns.bookableSeats,
            last_ticketing_date: row.columns.lastTicketingDate,
            instant_ticketing_required: row.columns.instantTicketingRequired,
            expires_at: expiresAt,
            created_at: now,
            updated_at: now,
          })),
        );
      }
      await this.repository.insertSearchSources(trx, searchId, this.sourceRecords(answer.sources, kept), now);
      await this.repository.completeSearch(trx, searchId, {
        resultCount: rows.length,
        dictionaries,
        warnings: answering.flatMap((entry) => (Array.isArray(entry.warnings) ? entry.warnings : [])),
        facets,
        highlights,
        oneWayCombinations: oneWayCombinationsOf(answering, rows),
        durationMs,
        expiresAt,
        completedAt: now,
      });
      return rows.length;
    });
    this.logger.info(
      { searchId, resultCount: stored, offersReceived: received, durationMs },
      "search.completed",
    );
  }

  // ---- flights.getSearch -------------------------------------------------------------------------------------------

  /** The search without offers; `expired` after `expires_at`. */
  async get(searchId: string, acceptLanguage?: string): Promise<FlightSearch> {
    const scope = this.scope();
    const language = new ReferenceNames(displayLanguage(acceptLanguage));
    const draft = await this.tx.run(async (trx) => {
      const row = await this.readable(trx, searchId, scope);
      return await this.searchResponse(trx, row, scope, undefined, language);
    });
    return await this.finish(draft);
  }

  // ---- flights.listResults -----------------------------------------------------------------------------------------

  /** One page of the offers of a search with filters, sort and facets. */
  async listResults(
    searchId: string,
    query: ListResultsQuery,
    acceptLanguage?: string,
  ): Promise<FlightSearchResultsPage> {
    const scope = this.scope();
    const language = new ReferenceNames(displayLanguage(acceptLanguage));
    const sort = query.sort ?? DEFAULT_SORT;
    const view = query.view ?? DEFAULT_VIEW;
    const limit = query.limit ?? DEFAULT_PAGE_LIMIT;
    const filters = parseResultFilters(query);
    const fingerprint = resultFingerprint(searchId, filters, sort);
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    if (
      query.cursor !== undefined &&
      (after === undefined || after.fingerprint !== fingerprint || !validCursorKeys(sort, after.keys))
    ) {
      throw new AppError("INVALID_REQUEST", {
        message:
          "The cursor belongs to other filters or another sort, or was changed: start again without a cursor.",
        details: { reason: "cursor_mismatch" },
      });
    }
    const draft = await this.tx.run(async (trx): Promise<SupplyDraft<FlightSearchResultsPage>> => {
      const row = await this.readable(trx, searchId, scope);
      const now = this.clock.now();
      if (row.status === "pending") {
        throw new AppError("SEARCH_NOT_COMPLETED", {
          details: { status: "pending", retryAfterSeconds: PENDING_RETRY_SECONDS },
        });
      }
      if (row.status === "failed") {
        throw new AppError("SEARCH_NOT_COMPLETED", {
          details: { status: "failed", errorCode: row.errorCode },
        });
      }
      if (row.expiresAt.getTime() <= now.getTime()) {
        throw new AppError("SEARCH_EXPIRED");
      }
      const currency = row.currency ?? "";
      const minorUnits = await this.minorUnits(trx, currency);
      const money = this.moneyOf(currency, minorUnits);
      const summaries = await this.repository.offerSummaries(trx, searchId);
      const storedFacets = isRecord(row.facets) ? (row.facets as unknown as Facets) : emptyFacets();
      const labels = facetLabels(storedFacets);
      const page = await this.page(trx, row, scope, {
        filters,
        sort,
        view,
        limit,
        after,
        fingerprint,
        minorUnits,
      });
      const codes = page.codes;
      const facets = computeFacets(summaries, filters, {
        money,
        carrierLabel: (code) => labels.carriers.get(code) ?? null,
        brandedFareLabel: (code) => labels.brandedFares.get(code) ?? null,
      });
      facets.carriers.forEach((bucket) => codes.carriers.add(bucket.value));
      codes.currencies.add(currency);
      const nameSet = await this.names(trx, codes, amadeusDictionaries(row.dictionaries), language);
      return {
        rows: page.rows,
        finish: (supply) => ({
          data: page.map(nameSet.names, supply),
          page: { nextCursor: page.nextCursor, limit },
          searchId,
          currency,
          total: facets.total,
          sort,
          facets,
          dictionaries: nameSet.dictionaries,
          expiresAt: row.expiresAt.toISOString(),
        }),
      };
    });
    return await this.finish(draft);
  }

  // ---- Shared reads ------------------------------------------------------------------------------------------------

  /** The scope of the request: console after the scope guard marked it, else customer. */
  private scope(): OfferScope {
    return this.requestContext.isConsoleScope() ? "console" : "customer";
  }

  /** The search, if the request may read it: same environment, and a customer's search only for them or console. */
  private async readable(trx: TenantTransaction, searchId: string, scope: OfferScope): Promise<SearchRow> {
    const tenant = this.tenants.require();
    const row = await this.repository.searchById(trx, searchId);
    const ownCustomer =
      row?.customerId === null ||
      scope === "console" ||
      (tenant.actor.type === "customer" && tenant.actor.id === row?.customerId);
    if (row === undefined || row.environment !== tenant.environment || !ownCustomer) {
      throw new AppError("NOT_FOUND", { message: "No flight search with this id." });
    }
    return row;
  }

  private async minorUnits(trx: TenantTransaction, currency: string): Promise<number> {
    const [row] = await this.repository.currencies(trx, [currency]);
    return row?.minorUnits ?? MAX_MINOR_UNITS;
  }

  private moneyOf(currency: string, minorUnits: number): (amount: string) => MoneyAmount {
    return (amount) => ({ amount: new Money(amount).toFixed(minorUnits), currency });
  }

  /**
   * A page of offers: `limit` rows after `after`, read with one more to know whether a next page exists. Returns the
   * codes the page needs names for, the page's rows, and a function that maps the rows once the names are loaded and
   * the rows' sources are told (after the transaction, OBE-150).
   */
  private async page(
    trx: TenantTransaction,
    search: SearchRow,
    scope: OfferScope,
    options: {
      readonly filters: ResultFilters;
      readonly sort: ResultSort;
      readonly view: OfferView;
      readonly limit: number;
      readonly after: { readonly keys: readonly (string | number)[]; readonly id: string } | undefined;
      readonly fingerprint: string;
      readonly minorUnits: number;
    },
  ): Promise<{
    codes: CodeSet;
    nextCursor: string | null;
    rows: readonly SupplyRow[];
    map: (names: DisplayNames, supply: VelexisSupply) => FlightOffer[];
  }> {
    const codes = emptyCodes();
    if (options.limit === 0) {
      return { codes, nextCursor: null, rows: [], map: () => [] };
    }
    const listed = await this.repository.listOffers(
      trx,
      search.id,
      options.filters,
      options.sort,
      options.after,
      options.limit + 1,
    );
    const rows = listed.slice(0, options.limit);
    const last = rows.at(-1);
    const nextCursor =
      listed.length > options.limit && last !== undefined
        ? encodeCursor({
            fingerprint: options.fingerprint,
            keys: sortKeysOf(last, options.sort),
            id: last.id,
          })
        : null;
    // Each payload of the page is parsed once here for its codes and its upsell offers (OBE-092), by the reader of the
    // row's supplier: a supplier without a reader is an internal error (OBE-118).
    let upsells = false;
    for (const row of rows) {
      const parsed = readStoredOffer(row);
      if (parsed !== undefined) {
        addOfferCodes(codes, parsed);
        upsells ||= parsed.upsellFlightOfferIds.length > 0;
      }
    }
    const offerIds = upsells ? await this.offerIdsOf(trx, search) : new Map<string, string>();
    const amadeusDictionary = amadeusDictionaries(search.dictionaries);
    const highlights = isRecord(search.highlights) ? (search.highlights as FlightSearchHighlights) : null;
    const now = this.clock.now();
    return {
      codes,
      nextCursor,
      rows,
      map: (names, supply) =>
        rows.flatMap(
          (row: ListedOffer) =>
            toFlightOffer(row, {
              scope,
              view: options.view,
              now,
              minorUnits: options.minorUnits,
              highlights,
              offerIds,
              names,
              cityOf: (code) => amadeusDictionary.locations[code]?.cityCode ?? null,
              supply,
            }) ?? [],
        ),
    };
  }

  /**
   * Amadeus offer id → `off_…` of the search, for a page whose rows name upsell offers; an offer without an Amadeus offer
   * id (another supplier's, OBE-160) has no upsell link and is left out.
   */
  private async offerIdsOf(trx: TenantTransaction, search: SearchRow): Promise<ReadonlyMap<string, string>> {
    const summaries = await this.repository.offerSummaries(trx, search.id);
    return new Map(
      summaries.flatMap((summary) =>
        summary.amadeusOfferId === null ? [] : [[summary.amadeusOfferId, summary.id] as const],
      ),
    );
  }

  /**
   * FlightSearch of a row, with the first page when `firstPage` is given (the create response), as a draft: the search's
   * sources and the page's rows, whose sources the answer is built from after the transaction (OBE-150).
   */
  private async searchResponse(
    trx: TenantTransaction,
    row: SearchRow,
    scope: OfferScope,
    firstPage: { readonly limit: number; readonly sort: ResultSort; readonly view: OfferView } | undefined,
    language: ReferenceNames,
  ): Promise<SupplyDraft<FlightSearch>> {
    const now = this.clock.now();
    const request = row.criteria as FlightSearchCreateRequest;
    const sources = await this.repository.sourcesTaken(trx, row.id);
    const summary = searchSummaryOf(request);
    const currency = row.currency ?? "";
    const minorUnits = await this.minorUnits(trx, currency);
    const completed = row.status === "completed";
    const status: FlightSearch["status"] =
      completed && row.expiresAt.getTime() <= now.getTime()
        ? "expired"
        : (row.status as FlightSearch["status"]);
    const facets = completed && isRecord(row.facets) ? (row.facets as unknown as Facets) : emptyFacets();
    const highlights: FlightSearchHighlights =
      completed && isRecord(row.highlights)
        ? (row.highlights as FlightSearchHighlights)
        : { cheapest: null, fastest: null, best: null };
    const codes = emptyCodes();
    for (const leg of summary.legs) {
      codes.locations.add(leg.originCode);
      codes.locations.add(leg.destinationCode);
    }
    facets.carriers.forEach((bucket) => codes.carriers.add(bucket.value));
    codes.currencies.add(currency);
    let page: Awaited<ReturnType<SearchesService["page"]>> | undefined;
    if (firstPage !== undefined && completed) {
      const filters: ResultFilters = {};
      page = await this.page(trx, row, scope, {
        filters,
        sort: firstPage.sort,
        view: firstPage.view,
        limit: firstPage.limit,
        after: undefined,
        fingerprint: resultFingerprint(row.id, parseResultFilters({}), firstPage.sort),
        minorUnits,
      });
      page.codes.locations.forEach((code) => codes.locations.add(code));
      page.codes.carriers.forEach((code) => codes.carriers.add(code));
      page.codes.aircraft.forEach((code) => codes.aircraft.add(code));
    }
    const nameSet = await this.names(trx, codes, amadeusDictionaries(row.dictionaries), language);
    const diagnostics = scope === "console" ? await this.diagnosticsOf(trx, row) : undefined;
    return {
      rows: [...sources, ...(page?.rows ?? [])],
      finish: (supply) => {
        // OBE-150: a source Velexis supplies took part, so the echo names no supplier request (both scopes) and no scope
        // gets the suppliers' warnings, which the search stored mixed (console scope since OBE-152), nor console scope
        // the diagnostics of the supplier's call (OBE-152).
        const velexis = sources.some((source) => supply.isVelexis(source));
        const search: FlightSearch = {
          id: row.id,
          status,
          mode: request.mode,
          customerId: row.customerId,
          // OBE-160: a search whose row holds no Amadeus request (`storedRequestOf`) takes the same branch.
          criteria: searchCriteriaOf(
            request,
            velexis || row.amadeusRequest === null ? undefined : amadeusRequestOf(row),
          ),
          summary,
          currency,
          resultCount: completed ? row.resultCount : 0,
          highlights,
          oneWayCombinations: Array.isArray(row.oneWayCombinations)
            ? (row.oneWayCombinations as OneWayCombination[])
            : [],
          facets,
          dictionaries: nameSet.dictionaries,
          warnings: velexis ? [] : warningsOf(row.warnings),
          retryAfterSeconds: row.status === "pending" ? PENDING_RETRY_SECONDS : null,
          error: row.status === "failed" ? this.publicError(row.errorCode) : null,
          createdAt: row.createdAt.toISOString(),
          completedAt: completed ? row.updatedAt.toISOString() : null,
          expiresAt: row.expiresAt.toISOString(),
          ...(diagnostics === undefined || velexis ? {} : { diagnostics }),
        };
        if (firstPage !== undefined) {
          search.offers = page?.map(nameSet.names, supply) ?? [];
          search.page = { nextCursor: page?.nextCursor ?? null, limit: firstPage.limit };
        }
        return search;
      },
    };
  }

  /** The console diagnostics of a search: its latest Flight Offers Search call. */
  private async diagnosticsOf(trx: TenantTransaction, row: SearchRow): Promise<FlightSearch["diagnostics"]> {
    const call = await this.repository.latestSupplierRequest(trx, row.id);
    if (
      call === undefined ||
      (call.amadeusOperationId !== "getFlightOffers" && call.amadeusOperationId !== "searchFlightOffers") ||
      (call.environment !== "test" && call.environment !== "live")
    ) {
      return undefined;
    }
    return {
      supplierRequestId: call.id,
      amadeusOperationId: call.amadeusOperationId,
      environment: call.environment,
      durationMs: call.durationMs ?? 0,
    };
  }

  /** The public error of a failed search (no supplier details: they were never stored). */
  private publicError(errorCode: string | null): NonNullable<FlightSearch["error"]> {
    const code: ErrorCode = isErrorCode(errorCode) ? errorCode : "INTERNAL_ERROR";
    const requestId = this.requestContext.requestId() ?? this.tenants.require().requestId;
    return toErrorEnvelope(new AppError(code), requestId, { exposeSupplier: false }).body.error;
  }

  /**
   * Names and dictionaries for `codes`: the reference schema first, the Amadeus dictionaries for the rest. Country and
   * currency names follow `language` (`Accept-Language`) where ICU has them, as in the reference operations. Public for
   * the offer and upsell answers of the same module (OBE-022), which carry the same dictionaries.
   */
  async names(
    trx: TenantTransaction,
    codes: CodeSet,
    amadeus: AmadeusDictionaries,
    language: ReferenceNames,
  ): Promise<NameSet> {
    const locationCodes = [...codes.locations].filter((code) => /^[A-Z]{3}$/.test(code)).sort();
    const carrierCodes = [...codes.carriers].filter((code) => /^[A-Z0-9]{2}$/.test(code)).sort();
    const aircraftCodes = [...codes.aircraft].filter((code) => /^[A-Z0-9]{3}$/.test(code)).sort();
    const currencyCodes = [...codes.currencies].filter((code) => /^[A-Z]{3}$/.test(code)).sort();
    const airports = await this.repository.airports(trx, locationCodes);
    const airportCodes = new Set(airports.map((airport) => airport.iataCode));
    const cityCodes = [
      ...new Set([
        ...locationCodes.filter((code) => !airportCodes.has(code)),
        ...airports.flatMap((airport) => airport.cityCode ?? []),
      ]),
    ].sort();
    const [cities, airlines, aircraft, currencies] = [
      await this.repository.cities(trx, cityCodes),
      await this.repository.airlines(trx, carrierCodes),
      await this.repository.aircraft(trx, aircraftCodes),
      await this.repository.currencies(trx, currencyCodes),
    ];
    const cityRows = new Map(cities.map((city) => [city.iataCode, city]));
    const locations = new Map<string, LocationInfo>();
    for (const airport of airports) {
      const city = airport.cityCode === null ? undefined : cityRows.get(airport.cityCode);
      locations.set(airport.iataCode, {
        cityCode: airport.cityCode ?? amadeus.locations[airport.iataCode]?.cityCode ?? null,
        countryCode: airport.countryCode,
        airportName: airport.name,
        cityName: city?.name ?? airport.cityName,
        countryName: language.country(airport.countryCode, airport.countryName),
        timeZone: airport.timeZone,
      });
    }
    for (const code of locationCodes) {
      if (locations.has(code)) {
        continue;
      }
      const city = cityRows.get(code);
      const fallback = amadeus.locations[code];
      if (city !== undefined) {
        locations.set(code, {
          cityCode: city.iataCode,
          countryCode: city.countryCode,
          airportName: null,
          cityName: city.name,
          countryName: language.country(city.countryCode, city.countryName),
          timeZone: city.timeZone,
        });
      } else if (fallback?.countryCode !== undefined) {
        locations.set(code, {
          cityCode: fallback.cityCode ?? null,
          countryCode: fallback.countryCode,
          airportName: null,
          cityName: null,
          countryName: null,
          timeZone: null,
        });
      }
    }
    const airlineRows = new Map(airlines.map((airline) => [airline.iataCode, airline]));
    const carrierName = (code: string): string | null =>
      airlineRows.get(code)?.name ?? amadeus.carriers[code] ?? null;
    const aircraftRows = new Map(aircraft.map((row) => [row.iataCode, row.name]));
    const aircraftName = (code: string): string | null =>
      aircraftRows.get(code) ?? amadeus.aircraft[code] ?? null;

    const dictionaryLocations: Record<string, DictionaryLocation> = {};
    for (const code of locationCodes) {
      const location = locations.get(code);
      if (
        location?.countryCode !== null &&
        location !== undefined &&
        /^[A-Z]{2}$/.test(location.countryCode)
      ) {
        dictionaryLocations[code] = {
          cityCode: location.cityCode,
          countryCode: location.countryCode,
          airportName: location.airportName,
          cityName: location.cityName,
          countryName: location.countryName,
          timeZone: location.timeZone,
        };
      }
    }
    const dictionaryCarriers: Dictionaries["carriers"] = {};
    for (const code of carrierCodes) {
      const name = carrierName(code);
      if (name !== null) {
        const logo = airlineRows.get(code)?.logoUrl;
        dictionaryCarriers[code] = {
          name,
          logoUrl: logo !== null && logo !== undefined && ABSOLUTE_URL.test(logo) ? logo : null,
        };
      }
    }
    const dictionaryAircraft: Record<string, string> = {};
    for (const code of aircraftCodes) {
      const name = aircraftName(code);
      if (name !== null) {
        dictionaryAircraft[code] = name;
      }
    }
    const currencyNames = new Map(
      currencies.map((currency) => [currency.code, language.currency(currency.code, currency.name)]),
    );
    const dictionaryCurrencies: Record<string, string> = {};
    for (const code of currencyCodes) {
      const name = currencyNames.get(code) ?? amadeus.currencies[code];
      if (name !== undefined) {
        dictionaryCurrencies[code] = name;
      }
    }
    return {
      names: { location: (code) => locations.get(code), carrierName, aircraftName },
      dictionaries: {
        locations: dictionaryLocations,
        carriers: dictionaryCarriers,
        aircraft: dictionaryAircraft,
        currencies: dictionaryCurrencies,
      },
    };
  }
}

/** A search request checked and completed with what the search needs. */
interface PreparedSearch {
  readonly request: FlightSearchCreateRequest;
  /** What the engine's sources prepare from (`SearchQuery`). */
  readonly query: SearchQuery;
  /** The engine's plan: what each source prepared. */
  readonly plan: Extract<SearchPlan, { kind: "planned" }>;
  /**
   * The request the search row stores (`flight_searches.amadeus_request`): the Amadeus source's prepared request, or
   * `null` (OBE-160, `storedRequestOf`).
   */
  readonly storedRequest: unknown;
  readonly currency: string;
  readonly minorUnits: number;
  readonly offerTtlMinutes: number;
  /** The OTA's ticketing policy (OBE-144), which the engine applies at Search's pre-action point. */
  readonly ticketingPolicy: TicketingPolicy | undefined;
  readonly channel: "storefront" | "console";
  readonly customerId: string | null;
  readonly criteriaHash: string;
  /** SIMPLE `maxPrice`: the highest selling price per traveller, in whole currency units. */
  readonly maxPrice: number | undefined;
}

/** An offer about to be stored, with the source that answered it. */
interface StoredCandidate {
  readonly id: string;
  readonly payload: unknown;
  readonly parsed: ParsedOffer;
  /** Its rank in its source's answer; `null` when the adapter gives none. */
  readonly position: number | null;
  readonly source: SupplySource;
  readonly columns: ReturnType<typeof offerColumns>;
  readonly result: PricingResult;
  /** The Velexis price rule that adjusted its price at Search's post-action point (OBE-192); none without one. */
  readonly priceRule: OfferPriceRule | undefined;
}

/**
 * The adjustment of a Velexis price rule inside an offer's stored net total (OBE-192, tenant migration 0017): the net
 * total (the cost price) less the source's own `grandTotal`, in the currency's minor units; `null` for an offer no rule
 * adjusted, which stores none.
 */
export function storedPriceAdjustment(
  netTotal: string,
  priceRule: OfferPriceRule | undefined,
  minorUnits: number,
): string | null {
  return priceRule === undefined
    ? null
    : new Money(netTotal).minus(priceRule.sourceGrandTotal).toFixed(minorUnits);
}

/** The offer counts of a source the search did not call, or that answered no offer. */
const NO_OFFERS = Object.freeze({ offersReceived: 0, offersKept: 0, offersDropped: 0 });

/** The public error of a request problem that a source's `prepare` found (today's codes, paths and messages). */
function problemError(problem: SearchRequestProblem): AppError {
  if (problem.kind === "sources") {
    return new AppError("FEATURE_DISABLED", { message: problem.message, details: { feature: "sources" } });
  }
  if (problem.kind === "negotiated") {
    return new AppError("SCOPE_NOT_ALLOWED", {
      message: problem.message,
      details: { reason: "negotiated_fares" },
    });
  }
  return new AppError("VALIDATION_FAILED", {
    fieldErrors: [{ path: problem.path, code: problem.code, message: problem.message }],
  });
}

const isPrepared = (
  preparation: PlannedPreparation,
): preparation is Extract<PlannedPreparation, { kind: "prepared" }> => preparation.kind === "prepared";

/**
 * The single-flight hash of a search (OADR-0002 point 2): SHA-256 of the canonical JSON of what the sources of the
 * registry prepared, the channel and the customer. With one source the member `amadeus` holds that source's one
 * preparation, its prepared request, as before the engine (OBE-115): the Redis key of a search does not change. With
 * several it holds the list of their preparations in the plan's order, a skipped source as `{ skipped: reason }`.
 * Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change
 * it: the value of a search with no source or several. 2026-11-30: accepted with the owner's go for wave 76 ("start the
 * next development wave").
 */
export function singleFlightHashOf(
  preparations: readonly PlannedPreparation[],
  channel: "storefront" | "console",
  customerId: string | null,
): string {
  const prepared = preparations.map((preparation) =>
    isPrepared(preparation) ? preparation.request : { skipped: preparation.reason },
  );
  return createHash("sha256")
    .update(canonicalJson({ amadeus: prepared.length === 1 ? prepared[0] : prepared, channel, customerId }))
    .digest("hex");
}

/**
 * The limit of a search's merged list (OBE-116, its step 2): what the search asks for (`max` of SIMPLE,
 * `searchCriteria.maxFlightOffers` of ADVANCED), bounded by the storefront limit (`defaults.maxResults`) in customer
 * scope and by MAX_OFFERS_PER_SEARCH in console scope, or that bound when the search names none; never above
 * MAX_OFFERS_PER_SEARCH. The rule of the Amadeus adapter's `offersBoundOf`, which this module may not import (X-060's
 * rule 1), from what the search already holds. The document lets ADVANCED's `maxFlightOffers` be any number: a
 * fraction counts as its whole part, and a number below 1 as none (the adapter's request still sends it as it came).
 * Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change
 * it: the function's name and the reading of a `maxFlightOffers` that is not a whole number of at least 1. 2026-11-30:
 * accepted with the owner's go for wave 77 ("and then start wave 77").
 */
export function mergeLimitOf(query: SearchQuery): number {
  const bound = Math.min(
    query.scope === "console" ? MAX_OFFERS_PER_SEARCH : query.defaults.maxResults,
    MAX_OFFERS_PER_SEARCH,
  );
  const named =
    query.request.mode === "simple" ? query.request.max : query.request.query.searchCriteria?.maxFlightOffers;
  const asked =
    typeof named === "number" && Number.isFinite(named) && named >= 1 ? Math.floor(named) : undefined;
  return Math.min(asked ?? bound, bound);
}

/**
 * The request a search row stores in `flight_searches.amadeus_request` (OBE-160; point (3) (i) of its block's note of
 * 2026-12-16, as the check of that day refined it): the preparation of the plan's source whose supplier is Amadeus, the
 * column's own supplier, none when it prepared none, whether or not the search then calls it (the pre-action may leave
 * it out); none when the plan's sources, the sources that are on, are others only; and when no source is on, Amadeus's
 * preparation as before, the plan's first (`prepareSearch` lists the sources that are on, then the others in the
 * registry's order, Amadeus's first).
 */
function storedRequestOf(plan: Extract<SearchPlan, { kind: "planned" }>): unknown {
  const amadeus = plan.sources.find(({ source }) => source.supplier === AMADEUS_SUPPLIER);
  if (amadeus !== undefined) {
    return isPrepared(amadeus.preparation) ? amadeus.preparation.request : null;
  }
  if (plan.sources.length > 0) {
    return null;
  }
  const [first] = plan.preparations;
  return first !== undefined && isPrepared(first) ? first.request : null;
}

/**
 * The reference columns of a stored offer of `source` (OBE-160): an Amadeus offer's in `amadeus_offer_id`, another
 * supplier's in `supplier_offer_ref` (PKFare's complete price reference since OBE-161, one JSON text with `solutionId`
 * whole among its members: src/supply/adapters/pkfare/price-reference.ts; PKF-022).
 */
function offerRefColumns(
  source: SupplySource,
  ref: string,
): { amadeus_offer_id: string | null; supplier_offer_ref: string | null } {
  return source.supplier === AMADEUS_SUPPLIER
    ? { amadeus_offer_id: ref, supplier_offer_ref: null }
    : { amadeus_offer_id: null, supplier_offer_ref: ref };
}

/** The source a stored row names (OBE-113): its supplier and supply id. */
function sourceRefOf(source: SupplySource): SupplySourceRef {
  return { supplier: source.supplier, supplyId: source.supplyId };
}

/** The search's duration: the longest call of the sources that answered (the one source's call, as before). */
function durationOf(sources: readonly SearchSourceAnswer[]): number {
  return sources.filter(answered).reduce((longest, entry) => Math.max(longest, entry.call.durationMs), 0);
}

/**
 * The dictionaries the search stores and names its offers from: those of the one source that answered, as it gave
 * them; with several, their members merged, a code's first entry in the registry's order kept. Proposed (lead), made
 * after the owner's go for wave 75 and named in the wave's report, where the owner may change it: the merge.
 * 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").
 */
function mergedDictionaries(
  sources: ReadonlyArray<Extract<SearchSourceAnswer, { outcome: "ok" | "empty" }>>,
): JsonObject {
  const given = sources.map(({ dictionaries }) => (isRecord(dictionaries) ? dictionaries : {}));
  if (given.length === 1) {
    return given[0] as JsonObject;
  }
  const merged: Record<string, unknown> = {};
  for (const dictionary of given) {
    for (const [member, entries] of Object.entries(dictionary)) {
      const known = merged[member];
      merged[member] = isRecord(known) && isRecord(entries) ? { ...entries, ...known } : (known ?? entries);
    }
  }
  return merged;
}

/** The stored rows of the search grouped by their source, in the order of the rows. */
function bySource(rows: readonly StoredCandidate[]): Map<SupplySource, StoredCandidate[]> {
  const groups = new Map<SupplySource, StoredCandidate[]>();
  for (const row of rows) {
    groups.set(row.source, [...(groups.get(row.source) ?? []), row]);
  }
  return groups;
}

function addMinutes(at: Date, minutes: number): Date {
  return new Date(at.getTime() + minutes * 60_000);
}

/**
 * The Amadeus request of a search, which the criteria echo reads (`searchCriteriaOf`). `flight_searches.amadeus_request`
 * is nullable since tenant migration 0007 (OBE-113); since OBE-160 a search may store none (`storedRequestOf` says
 * when), and the echo asks this only of a row that holds one (`searchResponse`), so a row without one is still an
 * internal error here.
 */
export function amadeusRequestOf(row: Pick<SearchRow, "id" | "amadeusRequest">): AmadeusSearchRequest {
  if (row.amadeusRequest === null || row.amadeusRequest === undefined) {
    throw new Error(`the search ${row.id} has no Amadeus request`);
  }
  return row.amadeusRequest as AmadeusSearchRequest;
}

function facetRowOf(row: StoredCandidate): FacetRow {
  return {
    id: row.id,
    sellingTotal: row.result.selling,
    maxStops: row.columns.maxStops,
    marketingCarriers: row.columns.marketingCarriers,
    departureMinutes: row.columns.departureMinutes,
    arrivalMinutes: row.columns.arrivalMinutes,
    durationMinutes: row.columns.durationMinutes,
    totalDurationMinutes: row.columns.totalDurationMinutes,
    mainCabin: row.columns.mainCabin,
    minCheckedBags: row.columns.minCheckedBags,
    refundable: row.columns.refundable,
    changeable: row.columns.changeable,
    brandedFares: row.columns.brandedFares,
  };
}

/**
 * True when a traveller's selling price is above the SIMPLE `maxPrice` (whole units per traveller): Amadeus applied it
 * to the net fare, Velexis also drops offers whose selling price per traveller exceeds it.
 */
function exceedsMaxPrice(
  offer: ParsedOffer,
  result: PricingResult,
  prepared: PreparedSearch,
  adjustment: string | null,
): boolean {
  const limit = new Money(prepared.maxPrice ?? 0);
  // OBE-192: the travellers' amounts stay the supplier's, so a Velexis price rule's adjustment is shared out with the
  // markup, as the answer folds it (offers.mapper.ts `sellingPriceOf`).
  const shares = travelerMarkupShares(
    offer,
    new Money(result.markupTotal).plus(adjustment ?? 0),
    prepared.minorUnits,
  );
  if (offer.travelerPricings.length === 0) {
    return new Money(result.selling).gt(limit);
  }
  return offer.travelerPricings.some((pricing, index) =>
    new Money(pricing.total ?? 0).plus(shares[index] ?? 0).gt(limit),
  );
}

/**
 * The one-way combinations of the answering sources with offer ids: each source's combinations name its own offers by
 * their supplier offer reference, and an offer that was not stored is cut.
 */
function oneWayCombinationsOf(
  sources: ReadonlyArray<Extract<SearchSourceAnswer, { outcome: "ok" | "empty" }>>,
  rows: readonly StoredCandidate[],
): OneWayCombination[] {
  return sources.flatMap((entry) => {
    const ids = new Map(
      rows.filter((row) => row.source === entry.source).map((row) => [row.parsed.supplierOfferRef, row.id]),
    );
    return (entry.oneWayCombinations ?? []).map(({ originDestinationId, offerRefs }) => ({
      originDestinationId,
      offerIds: offerRefs.flatMap((ref) => ids.get(ref) ?? []),
    }));
  });
}

/** Amadeus warnings as the document's Warning (title required). */
export function warningsOf(value: unknown): Warning[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry: unknown) => {
    if (!isRecord(entry) || typeof entry["title"] !== "string") {
      return [];
    }
    const warning: Warning = { title: entry["title"] };
    if (Number.isInteger(entry["code"])) {
      warning.code = entry["code"] as number;
    }
    if (typeof entry["detail"] === "string") {
      warning.detail = entry["detail"];
    }
    const source = entry["source"];
    if (isRecord(source)) {
      const copy: NonNullable<Warning["source"]> = {};
      for (const field of ["parameter", "pointer", "example"] as const) {
        const value = source[field];
        if (typeof value === "string") {
          copy[field] = value;
        }
      }
      warning.source = copy;
    }
    return [warning];
  });
}

/** The carrier and branded-fare labels of the stored (unfiltered) facets. */
function facetLabels(facets: Facets): {
  readonly carriers: ReadonlyMap<string, string>;
  readonly brandedFares: ReadonlyMap<string, string>;
} {
  const labels = (buckets: Facets["carriers"] | undefined): Map<string, string> =>
    new Map(
      (buckets ?? []).flatMap((bucket) =>
        typeof bucket.label === "string" ? [[bucket.value, bucket.label] as const] : [],
      ),
    );
  return { carriers: labels(facets.carriers), brandedFares: labels(facets.brandedFares) };
}
