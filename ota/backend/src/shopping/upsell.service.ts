// `flights.upsell` (upsellFlightOffer; OBE-022; ota/docs/flows/search-and-price.md §2 step 6, OADR-0002 points 1, 3
// and 5, OADR-0005): the airline's other fare families on the same flights, from Amadeus Branded Fares Upsell, stored as
// new offers (`origin = 'upsell'`) priced like search results, with a side-by-side comparison for a fare-family picker.
//
//   1. one transaction reads and checks: the storefront feature `brandedFareUpsell` in customer scope (`403
//      FEATURE_DISABLED`, `details.feature`; console scope may always call it), the path offer and `combineWithOfferIds`
//      as flights.getOffer reads them (`404`, `410 OFFER_EXPIRED`), all of one search (`422 OFFER_COMBINATION_INVALID`),
//      then builds the Amadeus request: `data.flightOffers` = the stored Amadeus offers verbatim, `data.payments` = the
//      card hints (`bin` as the integer `binNumber`, `offerIds` as Amadeus ids, all offers by default). An identical
//      request (jsonb equality of that request: same offers, same payments) of an upsell that has not expired is
//      answered again from `offer_upsells` (same `ups_` and `off_` ids, `cached: true`) without calling Amadeus;
//   2. Amadeus is called outside any transaction (AmadeusClient: rate limits, timeout, one retry of this read, error
//      mapping: error 34651 is `409 SOLD_OUT`); its `supplier_requests` row links to the base offer's search;
//   3. one transaction prices every readable offer of the answer with the engine (step `search`: markup only, in the
//      search's channel, so the alternatives compare with the search price) and inserts the `offer_upsells` row
//      (`completed`, or `no_upsell` when nothing could be stored) and the upsold `flight_offers` (`search_id` of the
//      base offer's search, so they are read, expire and are purged with it). Everything shares the search's
//      `expires_at` (OADR-0002 point 3; the document's "min(search expiry, now + 30 min)" is the same thing with the
//      default 30-minute TTL), and the answer is built from the stored rows, as a cached answer is.
//
// The answer's offers are the summary view plus `travelerPricings` (selling amounts in customer scope, `netPrice` and
// `markup` in console scope). `oneWayUpselledCombinations` (two or more input offers) is rebuilt from the flights of
// the stored offers, an upsell offer replacing the input offer that flies the same segments, so a cached answer equals
// the first one: the Amadeus `meta` is kept nowhere.
//
// 2026-11-30 (OBE-121; multi-supplier plan §4.1 and §4.2, plan key E2-14; the lead's ruling S14, its upsell sentence):
// upsell is a capability (supply/interface/capabilities.ts, the row `upsell`), and the upsell goes through the
// ingestion engine (supply/engine/, "Upsell through the engine"); this file imports nothing from supply/adapters/.
//   - After the checks of step 1 that read the offers, the service asks the capability of the base offer's source
//     (`SupplyEngine.capabilitiesOf`, routed by the base offer's row: a row without a known source is refused there,
//     `unknown-source-refused`). The storefront feature check stays first. It never tests a supplier's name.
//   - Without the capability the step is skipped: no adapter call and no `supplier_requests` row. The upsell stores
//     an `offer_upsells` row with the status `no_upsell` and no request (`amadeus_request` NULL, nullable since
//     OBE-113), in the transaction of step 1, and answers it as today's `no_upsell`: an UpsellResult without
//     alternatives. A skipped upsell is never answered again from `offer_upsells`, as it has no request to match.
//   - With it, the request of step 1 is the source adapter's pure step (`SupplyEngine.prepareUpsell`; for Amadeus
//     today's `buildUpsellRequest`, moved unchanged into supply/adapters/amadeus/upsell-request.ts), its problems
//     answered as before; step 2 is the engine's `upsell` (the hooks of Price around the adapter's call; for Amadeus
//     Branded Fares Upsell as before), whose outcome other than `priced` answers its error, and whose failing hook
//     fails the upsell closed, as Price does; step 3 stores the readable offers the engine answers, with the prices
//     the hooks left, under the base offer's source. For Amadeus nothing changes: the request, the call, the rows and
//     the answers are those of before.
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// the capability asked after the reads and checks of step 1 and before the adapter's step (so a card hint is not
// checked for a source without the capability), the skipped upsell stored in the transaction of step 1 with `[]` as
// its warnings and `{}` as its dictionaries, the log event `upsell.skipped`, and the upsold offers stored under the
// base offer's supplier. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").
// 2026-12-01 (OBE-147; the lead's note of 2026-11-30 after OBE-121): the upsold offers also take the base offer's supply
// id (`sourceOfRows`), none for a base offer stored without one, which the batched job of supply/backfill/ fills.
// 2026-12-02 (OBE-150): the answer is built after the transaction (a `SupplyDraft`, velexis-supply.ts), once OBE-148's
// helper has told whether the rows' sources are Velexis's: in customer scope the upsell of a base offer of a source
// Velexis supplies answers none of the supplier's `warnings` (its listed offers carried no `amadeus` member before).
// 2026-12-16 (OBE-160; the owner's answer of 2026-12-16, "Refuse it"): since one search may hold the offers of two
// sources (Amadeus's and PKFare's), step 1 refuses a set whose offers come from more than one supply source with `422
// OFFER_COMBINATION_INVALID`, `details.reason` `different_source` and `details.offerIds`, after the same-search check and
// before the capability is asked or any adapter called, as flights.price refuses it (OBE-120): no offer of one source
// reaches another source's adapter. The contract's description says so (the catalogue's `OFFER_COMBINATION_INVALID` no
// longer limits `different_source` to pricing). A PKFare base offer alone is skipped by capability (`no_upsell`).
//
// 2026-12-19 (OBE-192; the lead's ruling S14; tenant migration 0017): the upsell runs the hooks of the Price row, so
// the price rules at Price's post-action point adjust the fare of each readable upsold offer of a Velexis source as a
// search result's, and nothing more; a rule read that fails fails the upsell closed, as Price. The query names the
// minor units of the offers' currency (`UpsellQuery.minorUnits`) for them; the adapter's `prepare` reads none, so the
// stored request and its reuse are unchanged. `store` writes the cost price as `net_total` (`netTotalOf` of the hooks'
// reading), which the markup engine takes as net, and the adjustment as `flight_offers.price_adjustment`
// (`storedPriceAdjustment`, null without a rule); an upsold offer pins no rule. No answer returns either.
import { Injectable } from "@nestjs/common";
import type { components } from "@velexis/api-types";
import { AppError } from "@velexis/errors";
import { PinoLogger } from "nestjs-pino";
import { Clock } from "../common/clock";
import { IdGenerator } from "../common/ids";
import { priceOffer } from "../pricing/pricing-engine";
import { Money, PricingInputError, type PricingResult } from "../pricing/pricing.types";
import { RulesRepository } from "../pricing/rules.repository";
import { displayLanguage, ReferenceNames } from "../reference/reference.mapper";
import { DEFAULT_FEATURES } from "../storefront/storefront.mapper";
import { TenantContext, type RequestTenant } from "../tenancy/tenant-context";
import { TenantTx, type TenantTransaction } from "../tenancy/tenant-tx";
import {
  MAX_OFFERS_PER_SEARCH,
  netTotalOf,
  offerColumns,
  pricingInputOf,
  TRAVEL_CLASSES,
  type FlightOffer,
  type OfferColumns,
  type OfferScope,
  type ParsedOffer,
} from "./offers.mapper";
import { SupplyEngine, type UpsellAnswer } from "../supply/engine";
import type { OfferPriceRule, PriceOffer, SupplyCallContext, UpsellQuery } from "../supply/interface";
import { withContentType } from "../supply/registry/content-type";
import { supplySourceLabelOf, type SupplySourceLabel } from "../supply/registry/supply-label";
import { PlatformCache } from "../tenancy/platform-cache";
import {
  OffersRepository,
  sourceOfRows,
  type OfferRow,
  type SupplySourceRef,
  type UpsellRow,
} from "./offers.repository";
import { OffersService, offerDictionaries, parsedOfferOf, toOfferResponse } from "./offers.service";
import type { SupplyDraft } from "./velexis-supply";
import {
  addOfferCodes,
  amadeusDictionaries,
  emptyCodes,
  SearchesService,
  storedPriceAdjustment,
  warningsOf,
  type AmadeusDictionaries,
} from "./searches.service";

type Schemas = components["schemas"];
export type UpsellResult = Schemas["UpsellResult"];
export type UpsellRequest = Schemas["UpsellRequest"];
type UpsellComparison = Schemas["UpsellComparison"];
type ComparisonColumn = Schemas["UpsellComparisonColumn"];
type ComparisonRow = Schemas["UpsellComparisonRow"];
type ComparisonCell = Schemas["UpsellComparisonCell"];
type OneWayCombination = Schemas["UpsellOneWayCombination"];
type BagAllowance = Schemas["BagAllowance"];
type AmenityType = Schemas["AmadeusAmenityType"];

/** The input of flights.upsell. */
export interface UpsellInput {
  readonly offerId: string;
  readonly body?: UpsellRequest | undefined;
  /** `Accept-Language`: the language of the dictionaries' country and currency names. */
  readonly acceptLanguage?: string | undefined;
}

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ---- One-way combinations ------------------------------------------------------------------------------------------

/** The flights of an offer: carrier, number and local departure of every segment, by itinerary. */
function flightsOf(offer: ParsedOffer): string {
  return offer.itineraries
    .map((itinerary) =>
      itinerary.segments
        .map(
          (segment) =>
            `${segment.carrierCode}${segment.number}@${segment.departure.iataCode}${segment.departure.at}`,
        )
        .join("+"),
    )
    .join("|");
}

/** For each input offer, the upsell offers that fly its segments (Amadeus `meta.oneWayUpselledCombinations`). */
export function oneWayUpselledCombinations(
  inputs: ReadonlyArray<{ readonly id: string; readonly offer: ParsedOffer }>,
  upsells: ReadonlyArray<{ readonly id: string; readonly offer: ParsedOffer }>,
): OneWayCombination[] {
  return inputs.map((input) => {
    const flights = flightsOf(input.offer);
    return {
      offerId: input.id,
      upsellOfferIds: upsells
        .filter((upsell) => flightsOf(upsell.offer) === flights)
        .map((upsell) => upsell.id),
    };
  });
}

// ---- The comparison ------------------------------------------------------------------------------------------------

type CellStatus = ComparisonCell["status"];
type KnownStatus = Exclude<CellStatus, "unknown">;

/** The normalised features, in the order of the rows; the first three always have a row. */
const FEATURES = Object.freeze([
  { key: "checked_bags", label: "Checked bags", amenityType: "BAGGAGE", always: true },
  { key: "cabin_bag", label: "Cabin bag", amenityType: "BAGGAGE", always: false },
  { key: "refund", label: "Refund", amenityType: null, always: true },
  { key: "change", label: "Change", amenityType: null, always: true },
  { key: "seat_selection", label: "Seat selection", amenityType: "PRE_RESERVED_SEAT", always: false },
  { key: "meal", label: "Meal", amenityType: "MEAL", always: false },
  { key: "lounge", label: "Lounge", amenityType: "LOUNGE", always: false },
  { key: "priority_boarding", label: "Priority boarding", amenityType: null, always: false },
  { key: "miles", label: "Miles", amenityType: "FREQUENT_FLYER", always: false },
] as const satisfies ReadonlyArray<{
  key: string;
  label: string;
  amenityType: AmenityType | null;
  always: boolean;
}>);
type FeatureKey = (typeof FEATURES)[number]["key"];

/** The normalised feature an amenity describes, or `undefined` (its row is then keyed by the amenity code). */
export function featureKeyOf(description: string, amenityType: AmenityType | null): FeatureKey | undefined {
  const text = description.toUpperCase();
  if (amenityType === "BAGGAGE" || /\b(?:BAGS?|BAGGAGE|LUGGAGE)\b/.test(text)) {
    return /\b(?:CABIN|CARRY[\s-]?ON|HAND|PERSONAL ITEM|UNDER ?SEAT)\b/.test(text)
      ? "cabin_bag"
      : "checked_bags";
  }
  if (/REFUND/.test(text)) {
    return "refund";
  }
  if (/CHANGE|EXCHANGE|REBOOK/.test(text)) {
    return "change";
  }
  if (amenityType === "PRE_RESERVED_SEAT" || amenityType === "SEAT" || /\bSEAT/.test(text)) {
    return "seat_selection";
  }
  if (amenityType === "MEAL" || /\b(?:MEALS?|SNACKS?|FOOD)\b/.test(text)) {
    return "meal";
  }
  if (amenityType === "LOUNGE" || /LOUNGE/.test(text)) {
    return "lounge";
  }
  if (/PRIORITY/.test(text)) {
    return "priority_boarding";
  }
  if (amenityType === "FREQUENT_FLYER" || /\b(?:MILES|MILEAGE|POINTS)\b/.test(text)) {
    return "miles";
  }
  return undefined;
}

/**
 * An amenity that says the feature is not part of the fare: `NON REFUNDABLE`, `NONREFUNDABLE`, `NO CHANGES`, `REFUND
 * NOT ALLOWED`.
 */
const NEGATED = /\bNON[\s-]?\w|\b(?:NO|NOT)\b[\s-]*\w|\w\s+NOT\b/i;

/** How strongly a status speaks against the feature: the strongest of an offer's mentions wins. */
const STATUS_RANK: Readonly<Record<KnownStatus, number>> = Object.freeze({
  included: 0,
  chargeable: 1,
  not_offered: 2,
});

/** What an offer's amenities say about one feature. */
interface Mention {
  readonly key: string;
  readonly label: string;
  readonly amenityType: AmenityType | null;
  readonly status: KnownStatus;
}

/** Traveller types that stand for the offer (FlightSearchSummary's adults; offers.mapper.ts `leadPricing`). */
const ADULT_TYPES: ReadonlySet<string> = new Set(["ADULT", "SENIOR", "YOUNG", "STUDENT"]);

/** The amenities of the offer's lead traveller over every segment, by row key, in the order they appear. */
function mentionsOf(offer: FlightOffer): Map<string, Mention> {
  const pricings = offer.travelerPricings ?? [];
  const lead = pricings.find((pricing) => ADULT_TYPES.has(pricing.travelerType)) ?? pricings[0];
  const mentions = new Map<string, Mention>();
  for (const segment of lead?.segments ?? []) {
    for (const amenity of segment.amenities ?? []) {
      const description = amenity.description.trim();
      if (description === "") {
        continue;
      }
      const amenityType = amenity.amenityType ?? null;
      const feature = featureKeyOf(description, amenityType);
      const key = feature ?? amenity.code ?? description.toLowerCase().replace(/[^a-z0-9]+/g, "_");
      const status: KnownStatus = NEGATED.test(description)
        ? "not_offered"
        : amenity.status === "chargeable"
          ? "chargeable"
          : "included";
      const known = mentions.get(key);
      mentions.set(key, {
        key,
        label: known?.label ?? FEATURES.find((entry) => entry.key === feature)?.label ?? description,
        amenityType: known?.amenityType ?? amenityType,
        status:
          known === undefined || STATUS_RANK[status] > STATUS_RANK[known.status] ? status : known.status,
      });
    }
  }
  return mentions;
}

/** `1 × 23 kg`, `2 pieces`, `20 kg`: a bag allowance for a cell. */
function bagDetail(bags: BagAllowance): string | null {
  const unit = (bags.weightUnit ?? "kg").toLowerCase();
  if (bags.quantity !== null && bags.quantity !== undefined && bags.quantity > 0) {
    return bags.weight !== null && bags.weight !== undefined && bags.weight > 0
      ? `${bags.quantity} × ${bags.weight} ${unit}`
      : `${bags.quantity} ${bags.quantity === 1 ? "piece" : "pieces"}`;
  }
  return bags.weight !== null && bags.weight !== undefined && bags.weight > 0
    ? `${bags.weight} ${unit}`
    : null;
}

/** One column of the comparison: the offer as answered and its main cabin. */
export interface ComparisonOffer {
  readonly offer: FlightOffer;
  readonly mainCabin: Exclude<ComparisonColumn["cabin"], undefined>;
}

/** A cell of a bag row: the allowance decides when it is known, the amenities otherwise. */
function bagCell(
  allowance: BagAllowance | null | undefined,
  mention: Mention | undefined,
  hasAmenities: boolean,
): Pick<ComparisonCell, "status" | "detail"> {
  if (allowance !== null && allowance !== undefined) {
    const detail = bagDetail(allowance);
    if (detail !== null) {
      return { status: "included", detail };
    }
    return { status: mention?.status === "chargeable" ? "chargeable" : "not_offered", detail: null };
  }
  return { status: mention?.status ?? (hasAmenities ? "not_offered" : "unknown"), detail: null };
}

/** A cell of the refund or change row: the amenities, else the offer's known refundability or changeability. */
function conditionCell(
  known: boolean | null | undefined,
  mention: Mention | undefined,
  hasAmenities: boolean,
): Pick<ComparisonCell, "status" | "detail"> {
  if (mention !== undefined) {
    return { status: mention.status, detail: null };
  }
  if (known === false) {
    return { status: "not_offered", detail: null };
  }
  if (known === true) {
    return { status: "included", detail: null };
  }
  return { status: hasAmenities ? "not_offered" : "unknown", detail: null };
}

/**
 * The side-by-side comparison of the base offer and its upsell offers: columns base first, then the upsell offers by
 * ascending selling price (ties in the answer's order); rows the normalised features (checked bags, refund and change
 * always, the others when an offer names them), then the other amenities by code, each with one cell per column. An
 * offer whose amenity list is published but lacks a feature does not offer it; without any amenities it is unknown.
 */
export function upsellComparison(
  base: ComparisonOffer,
  upsells: readonly ComparisonOffer[],
  minorUnits: number,
): UpsellComparison {
  const ordered = [
    base,
    ...[...upsells].sort((a, b) =>
      new Money(a.offer.price.total.amount).comparedTo(b.offer.price.total.amount),
    ),
  ];
  const baseTotal = new Money(base.offer.price.total.amount);
  const columns: ComparisonColumn[] = ordered.map((entry, index) => {
    const { offer } = entry;
    const outbound = offer.summary.brandedFares?.find((fare) => fare.itineraryIndex === 0);
    return {
      offerId: offer.id,
      isBaseOffer: index === 0,
      brandedFare: outbound?.code ?? null,
      brandedFareLabel: outbound?.label ?? null,
      cabin: entry.mainCabin,
      price: offer.price.total,
      priceDifference: {
        amount: new Money(offer.price.total.amount).minus(baseTotal).toFixed(minorUnits),
        currency: offer.price.total.currency,
      },
      includedCheckedBags: offer.summary.includedCheckedBags ?? null,
      refundable: offer.summary.refundable ?? null,
      changeable: offer.summary.changeable ?? null,
    };
  });
  const mentions = ordered.map((entry) => mentionsOf(entry.offer));
  const keys: string[] = FEATURES.filter(
    (feature) => feature.always || mentions.some((found) => found.has(feature.key)),
  ).map((feature) => feature.key);
  for (const found of mentions) {
    for (const key of found.keys()) {
      if (!keys.includes(key)) {
        keys.push(key);
      }
    }
  }
  const rows: ComparisonRow[] = keys.map((key) => {
    const feature = FEATURES.find((entry) => entry.key === key);
    const first = mentions.map((found) => found.get(key)).find((mention) => mention !== undefined);
    return {
      key,
      label: feature?.label ?? first?.label ?? key,
      amenityType: first?.amenityType ?? feature?.amenityType ?? null,
      values: ordered.map((entry, index) => {
        const mention = mentions[index]?.get(key);
        const hasAmenities = (mentions[index]?.size ?? 0) > 0;
        const summary = entry.offer.summary;
        const cell: Pick<ComparisonCell, "status" | "detail"> =
          key === "checked_bags"
            ? bagCell(summary.includedCheckedBags, mention, hasAmenities)
            : key === "cabin_bag"
              ? bagCell(summary.includedCabinBags, mention, hasAmenities)
              : key === "refund"
                ? conditionCell(summary.refundable, mention, hasAmenities)
                : key === "change"
                  ? conditionCell(summary.changeable, mention, hasAmenities)
                  : {
                      status: mention?.status ?? (hasAmenities ? "not_offered" : "unknown"),
                      detail: null,
                    };
        return { offerId: entry.offer.id, ...cell };
      }),
    };
  });
  return { columns, rows };
}

/** An upsell offer as the answer lists it: the summary view plus `travelerPricings` (no `amadeus`, no breakdown). */
function listedOffer(offer: FlightOffer): FlightOffer {
  const { amadeus: _amadeus, ...rest } = offer;
  const { breakdown: _breakdown, ...price } = rest.price;
  return { ...rest, price };
}

/** True when the storefront's `features` jsonb leaves Branded Fares Upsell on (the default). */
function upsellEnabled(features: unknown): boolean {
  const value = isRecord(features) ? features["brandedFareUpsell"] : undefined;
  return typeof value === "boolean" ? value : DEFAULT_FEATURES.brandedFareUpsell;
}

/** The Amadeus dictionaries of `a`, completed by those of `b`. */
function mergeDictionaries(a: AmadeusDictionaries, b: AmadeusDictionaries): AmadeusDictionaries {
  return {
    locations: { ...b.locations, ...a.locations },
    carriers: { ...b.carriers, ...a.carriers },
    aircraft: { ...b.aircraft, ...a.aircraft },
    currencies: { ...b.currencies, ...a.currencies },
  };
}

/** The checked input of an upsell that calls its source (through the engine). */
interface PreparedUpsell {
  readonly kind: "call";
  /** The path offer first, then `combineWithOfferIds`. */
  readonly inputs: readonly OfferRow[];
  /** What the engine's Upsell action takes: the offers and the card hints (OBE-121). */
  readonly query: UpsellQuery;
  /** The request the source's adapter prepared: sent, stored in `offer_upsells` and its key there. */
  readonly request: unknown;
  readonly requestJson: string;
  readonly minorUnits: number;
}

/** The engine's answer of an upsell that came: the readable offers, and the answer's dictionaries and warnings. */
type UpsoldAnswer = Extract<UpsellAnswer, { outcome: "priced" }>;

/** An upsell offer about to be stored. */
interface UpsellCandidate {
  readonly id: string;
  readonly payload: unknown;
  readonly parsed: ParsedOffer;
  readonly position: number;
  readonly columns: OfferColumns;
  readonly result: PricingResult;
  /** The Velexis price rule that adjusted its price at Price's post-action point (OBE-192); none without one. */
  readonly priceRule: OfferPriceRule | undefined;
}

/** A stored offer as the engine's Upsell action takes it, as Price takes it: id, reference, payload, travellers, currency. */
function upsellOfferOf(row: OfferRow): PriceOffer {
  return {
    id: row.id,
    supplierOfferRef: row.amadeusOfferId,
    payload: row.payload,
    travelerIds: parsedOfferOf(row).travelerPricings.map((pricing) => pricing.travelerId),
    currency: row.currency,
  };
}

@Injectable()
export class UpsellService {
  constructor(
    private readonly tx: TenantTx,
    private readonly tenants: TenantContext,
    private readonly offers: OffersService,
    private readonly repository: OffersRepository,
    private readonly searches: SearchesService,
    private readonly rules: RulesRepository,
    private readonly engine: SupplyEngine,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly logger: PinoLogger,
    /** The owner of the base offer's source (OBE-148's helper), for the upsold offers' content type (OBE-153). */
    private readonly platform: PlatformCache,
  ) {
    logger.setContext(UpsellService.name);
  }

  /** Upsells the offer (and the offers combined with it), or answers an identical earlier upsell again. */
  async upsell(input: UpsellInput): Promise<UpsellResult> {
    const tenant = this.tenants.require();
    const scope = this.offers.scope();
    const language = new ReferenceNames(displayLanguage(input.acceptLanguage));
    const prepared = await this.tx.run((trx) => this.prepare(trx, input, scope, language));
    if (prepared.kind === "cached") {
      const result = await this.searches.finish(prepared.result);
      this.logger.info({ upsellId: result.id, baseOfferId: result.baseOfferId }, "upsell.reused");
      return result;
    }
    if (prepared.kind === "skipped") {
      const result = await this.searches.finish(prepared.result);
      this.logger.info({ upsellId: result.id, baseOfferId: result.baseOfferId }, "upsell.skipped");
      return result;
    }
    const base = prepared.inputs[0] as OfferRow;
    const context: SupplyCallContext = {
      tenantId: tenant.tenantId,
      environment: tenant.environment,
      operation: "flights.upsell",
      requestId: this.tenants.requestId() ?? tenant.requestId,
      searchId: base.searchId,
      signal: new AbortController().signal,
    };
    // The source of the base offer's row; a failing hook fails the upsell closed, as it fails Price (OBE-121).
    const answer = await this.engine.upsell(
      context,
      // 2026-12-02 (OBE-191): with the row's supply id, so the hooks of Price see the source's (carrier rules).
      { supplier: base.supplier, supplyId: base.supplyId },
      prepared.query,
      prepared.request,
    );
    if (answer.outcome !== "priced") {
      throw answer.error;
    }
    // The owner of the base offer's source, read outside the tenant transaction (OBE-153): the upsold offers are stored
    // under that source, each with its content type (supply/registry/content-type.ts).
    const owner = await supplySourceLabelOf(this.platform, tenant.tenantId, {
      supplyId: base.supplyId,
      supplier: base.supplier,
      environment: tenant.environment,
    });
    const result = await this.searches.finish(
      await this.tx.run((trx) => this.store(trx, tenant, prepared, answer, owner, scope, language)),
    );
    this.logger.info(
      {
        upsellId: result.id,
        baseOfferId: result.baseOfferId,
        resultCount: result.offers.length,
        durationMs: answer.call.durationMs,
      },
      "upsell.completed",
    );
    return result;
  }

  /**
   * Step 1: the checks, the capability of the base offer's source (a skipped upsell is stored and answered here), the
   * source's request, and an identical earlier upsell when there is one.
   */
  private async prepare(
    trx: TenantTransaction,
    input: UpsellInput,
    scope: OfferScope,
    language: ReferenceNames,
  ): Promise<
    | PreparedUpsell
    | { readonly kind: "cached"; readonly result: SupplyDraft<UpsellResult> }
    | { readonly kind: "skipped"; readonly result: SupplyDraft<UpsellResult> }
  > {
    if (scope === "customer" && !upsellEnabled(await this.repository.features(trx))) {
      throw new AppError("FEATURE_DISABLED", {
        message: "Branded fare upsell is not enabled for this storefront.",
        details: { feature: "brandedFareUpsell" },
      });
    }
    const combine = input.body?.combineWithOfferIds ?? [];
    const repeated = combine.indexOf(input.offerId);
    if (repeated >= 0) {
      throw new AppError("VALIDATION_FAILED", {
        fieldErrors: [
          {
            path: `/combineWithOfferIds/${repeated}`,
            code: "duplicate",
            message: "The offer to upsell is already part of the request.",
          },
        ],
      });
    }
    const ids = [input.offerId, ...combine];
    const inputs = await this.offers.readable(trx, ids, scope);
    if (inputs.length !== ids.length) {
      throw new AppError("NOT_FOUND", { message: "No flight offer with this id." });
    }
    const now = this.clock.now();
    if (inputs.some((row) => row.expiresAt.getTime() <= now.getTime())) {
      throw new AppError("OFFER_EXPIRED");
    }
    const base = inputs[0] as OfferRow;
    if (inputs.some((row) => row.searchId !== base.searchId || row.currency !== base.currency)) {
      throw new AppError("OFFER_COMBINATION_INVALID", {
        message: "Only offers of the same search can be upsold together.",
      });
    }
    // OBE-160 (the owner's answer of 2026-12-16): one search may hold the offers of several sources, and an upsell goes to
    // the base offer's source alone, so a set from more than one source is refused before any adapter call, as
    // flights.price refuses it (OBE-120), by the rows' supplier: no offer of one source reaches another source's adapter.
    if (inputs.some((row) => row.supplier !== base.supplier)) {
      throw new AppError("OFFER_COMBINATION_INVALID", {
        message: "Only offers of the same supply source can be upsold together.",
        details: { offerIds: [...ids], reason: "different_source" },
      });
    }
    // The capability of the base offer's source, never its name (OBE-121): without it the upsell is skipped.
    if (!this.engine.capabilitiesOf({ supplier: base.supplier }).upsell) {
      const minorUnits = await this.offers.minorUnits(trx, base.currency);
      return {
        kind: "skipped",
        result: await this.storeSkipped(trx, inputs, { scope, language, minorUnits, now }),
      };
    }
    const minorUnits = await this.offers.minorUnits(trx, base.currency);
    // OBE-192: with the currency's minor units, for the price rules at Price's post-action point.
    const query: UpsellQuery = {
      offers: inputs.map(upsellOfferOf),
      payments: input.body?.payments,
      minorUnits,
    };
    const preparation = this.engine.prepareUpsell({ supplier: base.supplier }, query);
    if (preparation.kind === "problem") {
      const { problem } = preparation;
      if (problem.kind === "combination") {
        throw new AppError("OFFER_COMBINATION_INVALID", { message: problem.message });
      }
      throw new AppError("VALIDATION_FAILED", {
        fieldErrors: [{ path: problem.path, code: problem.code, message: problem.message }],
      });
    }
    const request = preparation.request;
    const requestJson = JSON.stringify(request);
    const reusable = await this.repository.reusableUpsell(trx, base.id, requestJson, now);
    if (reusable !== undefined) {
      const offers = await this.repository.upsellOffers(trx, reusable.id);
      return {
        kind: "cached",
        result: await this.answer(trx, reusable, inputs, offers, {
          scope,
          language,
          minorUnits,
          cached: true,
          now,
        }),
      };
    }
    return { kind: "call", inputs, query, request, requestJson, minorUnits };
  }

  /**
   * A skipped upsell (OBE-121): the `offer_upsells` row `no_upsell` without a request, which nothing answers again,
   * and today's `no_upsell` answer, without alternatives.
   */
  private async storeSkipped(
    trx: TenantTransaction,
    inputs: readonly OfferRow[],
    options: {
      readonly scope: OfferScope;
      readonly language: ReferenceNames;
      readonly minorUnits: number;
      readonly now: Date;
    },
  ): Promise<SupplyDraft<UpsellResult>> {
    const base = inputs[0] as OfferRow;
    const upsell: UpsellRow = {
      id: this.ids.newId("ups"),
      baseOfferId: base.id,
      amadeusRequest: null,
      warnings: [],
      dictionaries: {},
      status: "no_upsell",
      resultCount: 0,
      // OADR-0002 point 3: an upsell lives as long as the search of the offer it upsells.
      expiresAt: base.searchExpiresAt,
      createdAt: options.now,
    };
    await this.repository.insertUpsell(trx, {
      id: upsell.id,
      base_offer_id: upsell.baseOfferId,
      amadeus_request: null,
      warnings: JSON.stringify(upsell.warnings),
      dictionaries: JSON.stringify(upsell.dictionaries),
      status: upsell.status,
      result_count: upsell.resultCount,
      expires_at: upsell.expiresAt,
      created_at: options.now,
      updated_at: options.now,
    });
    return await this.answer(trx, upsell, inputs, [], { ...options, cached: false });
  }

  /**
   * Step 3: prices and stores the readable upsell offers the engine answered (with the prices its hooks left), under
   * the base offer's source, and answers from the stored rows. The answer was read by the adapter of the base offer's
   * source, which the engine routed the call to (OBE-121): an upsell of a source without an adapter is refused before
   * any call, and no answer is ever read as another supplier's data (OBE-118).
   */
  private async store(
    trx: TenantTransaction,
    tenant: RequestTenant,
    prepared: PreparedUpsell,
    answer: UpsoldAnswer,
    owner: SupplySourceLabel | null,
    scope: OfferScope,
    language: ReferenceNames,
  ): Promise<SupplyDraft<UpsellResult>> {
    const base = prepared.inputs[0] as OfferRow;
    const answerDictionaries = isRecord(answer.dictionaries) ? answer.dictionaries : {};
    const dictionaries = mergeDictionaries(
      offerDictionaries(prepared.inputs),
      amadeusDictionaries(answerDictionaries),
    );
    const cityOf = (code: string): string | null => dictionaries.locations[code]?.cityCode ?? null;
    const seen = new Set<string>();
    const readable: Array<{
      readonly payload: unknown;
      readonly parsed: ParsedOffer;
      readonly position: number;
      readonly priceRule: OfferPriceRule | undefined;
    }> = [];
    // The offers of the answer that the adapter could not read are skipped, as before the engine.
    let skipped = answer.unreadable;
    for (const { payload, offer: parsed, position, priceRule } of answer.offers) {
      if (seen.has(parsed.supplierOfferRef) || parsed.price.currency !== base.currency) {
        skipped += 1;
        continue;
      }
      seen.add(parsed.supplierOfferRef);
      readable.push({ payload, parsed: withContentType(parsed, owner), position, priceRule });
    }
    const now = this.clock.now();
    const rules = await this.rules.loadActiveRules(trx);
    if (rules.invalidRules.length > 0) {
      this.logger.warn(
        {
          baseOfferId: base.id,
          invalidRules: rules.invalidRules.map(({ table, id, reason }) => ({ table, id, reason })),
        },
        "upsell.pricing_rules_skipped",
      );
    }
    const codes = emptyCodes();
    readable.forEach(({ parsed }) => addOfferCodes(codes, parsed));
    const countries = await this.searches.names(trx, codes, dictionaries, new ReferenceNames(undefined));
    const countryOf = (code: string): string | null => countries.names.location(code)?.countryCode ?? null;
    const channel = base.searchChannel === "console" ? "console" : "storefront";
    const candidates: UpsellCandidate[] = [];
    for (const { payload, parsed, position, priceRule } of readable) {
      const columns = offerColumns(parsed, cityOf);
      const netTotal = netTotalOf(parsed, prepared.minorUnits);
      if (netTotal === undefined) {
        skipped += 1;
        continue;
      }
      try {
        const result = priceOffer(
          pricingInputOf(parsed, columns, {
            at: now,
            minorUnits: prepared.minorUnits,
            netTotal,
            channel,
            countryOf,
          }),
          rules.markupRules,
          rules.feeRules,
          { kind: "search" },
        );
        candidates.push({ id: this.ids.newId("off"), payload, parsed, position, columns, result, priceRule });
      } catch (error) {
        if (!(error instanceof PricingInputError)) {
          throw error;
        }
        skipped += 1;
      }
      if (candidates.length === MAX_OFFERS_PER_SEARCH) {
        break;
      }
    }
    if (skipped > 0) {
      this.logger.warn({ baseOfferId: base.id, skipped }, "upsell.offers_skipped");
    }
    const upsell: UpsellRow = {
      id: this.ids.newId("ups"),
      baseOfferId: base.id,
      amadeusRequest: prepared.request,
      warnings: Array.isArray(answer.warnings) ? answer.warnings : [],
      dictionaries: answerDictionaries,
      status: candidates.length > 0 ? "completed" : "no_upsell",
      resultCount: candidates.length,
      // OADR-0002 point 3: upsell offers live as long as the search of the offer they upsell.
      expiresAt: base.searchExpiresAt,
      createdAt: now,
    };
    await this.repository.insertUpsell(trx, {
      id: upsell.id,
      base_offer_id: upsell.baseOfferId,
      amadeus_request: prepared.requestJson,
      warnings: JSON.stringify(upsell.warnings),
      dictionaries: JSON.stringify(upsell.dictionaries),
      status: upsell.status,
      result_count: upsell.resultCount,
      expires_at: upsell.expiresAt,
      created_at: now,
      updated_at: now,
    });
    // The upsold offers come from the base offer's source (OBE-121), its supplier and supply id (OBE-147): none for a
    // base offer stored without one, which the batched job of supply/backfill/ fills.
    const source: SupplySourceRef = sourceOfRows([base]);
    await this.repository.insertOffers(
      trx,
      source,
      candidates.map((row) => ({
        id: row.id,
        environment: tenant.environment,
        origin: "upsell",
        search_id: base.searchId,
        upsell_id: upsell.id,
        amadeus_offer_id: row.parsed.supplierOfferRef,
        source: row.parsed.source,
        position: row.position,
        payload: JSON.stringify(row.payload),
        currency: base.currency,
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
        best_score: null,
        bookable_seats: row.columns.bookableSeats,
        last_ticketing_date: row.columns.lastTicketingDate,
        instant_ticketing_required: row.columns.instantTicketingRequired,
        expires_at: upsell.expiresAt,
        created_at: now,
        updated_at: now,
      })),
    );
    const offers = await this.repository.upsellOffers(trx, upsell.id);
    return await this.answer(trx, upsell, prepared.inputs, offers, {
      scope,
      language,
      minorUnits: prepared.minorUnits,
      cached: false,
      now,
    });
  }

  /** The UpsellResult of a stored upsell, its input offers (the path offer first) and its stored offers. */
  private async answer(
    trx: TenantTransaction,
    upsell: UpsellRow,
    inputs: readonly OfferRow[],
    offers: readonly OfferRow[],
    options: {
      readonly scope: OfferScope;
      readonly language: ReferenceNames;
      readonly minorUnits: number;
      readonly cached: boolean;
      readonly now: Date;
    },
  ): Promise<SupplyDraft<UpsellResult>> {
    const base = inputs[0] as OfferRow;
    const parsedInputs = inputs.map((row) => ({ id: row.id, row, offer: parsedOfferOf(row) }));
    const parsedOffers = offers.map((row) => ({ id: row.id, row, offer: parsedOfferOf(row) }));
    const codes = emptyCodes();
    [...parsedInputs, ...parsedOffers].forEach(({ offer }) => addOfferCodes(codes, offer));
    codes.currencies.add(base.currency);
    const dictionaries = mergeDictionaries(
      offerDictionaries([...inputs, ...offers]),
      amadeusDictionaries(upsell.dictionaries),
    );
    const nameSet = await this.searches.names(trx, codes, dictionaries, options.language);
    return {
      rows: [...inputs, ...offers],
      finish: (supply) => {
        const context = {
          scope: options.scope,
          view: "full" as const,
          now: options.now,
          minorUnits: options.minorUnits,
          names: nameSet.names,
          dictionaries,
          offerIds: new Map<string, string>(),
          supply,
        };
        const cityOf = (code: string): string | null => dictionaries.locations[code]?.cityCode ?? null;
        const comparisonOf = (entry: {
          readonly row: OfferRow;
          readonly offer: ParsedOffer;
        }): ComparisonOffer => {
          const cabin = offerColumns(entry.offer, cityOf).mainCabin;
          return {
            offer: toOfferResponse(entry.row, context),
            mainCabin: TRAVEL_CLASSES.find((travelClass) => travelClass === cabin) ?? null,
          };
        };
        const upsellOffers = parsedOffers.map(comparisonOf);
        const result: UpsellResult = {
          id: upsell.id,
          baseOfferId: base.id,
          offerIds: inputs.map((row) => row.id),
          offers: upsellOffers.map((entry) => listedOffer(entry.offer)),
          comparison: upsellComparison(
            comparisonOf({ row: base, offer: parsedOfferOf(base) }),
            upsellOffers,
            options.minorUnits,
          ),
          cached: options.cached,
          dictionaries: nameSet.dictionaries,
          // OBE-150 and OBE-152: the supplier's warnings are not passed on, in customer and console scope, for a base
          // offer of a source Velexis supplies (the upsell goes to the base offer's source, OBE-121).
          warnings: supply.isVelexis(base) ? [] : warningsOf(upsell.warnings),
          createdAt: upsell.createdAt.toISOString(),
          expiresAt: upsell.expiresAt.toISOString(),
        };
        if (inputs.length > 1) {
          result.oneWayUpselledCombinations = oneWayUpselledCombinations(parsedInputs, parsedOffers);
        }
        return result;
      },
    };
  }
}
