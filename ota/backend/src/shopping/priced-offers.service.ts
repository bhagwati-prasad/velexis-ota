// `flights.price`, `flights.getPricedOffer`, `flights.getAncillaries` and `flights.getFareRules` (priceFlightOffers,
// getPricedOffer, getPricedOfferAncillaries, getPricedOfferFareRules; OBE-023; ota/docs/flows/search-and-price.md §2
// steps 7–8 and §3, OADR-0002 point 3, OADR-0005 points 5, 7 and 8).
//
// flights.price:
//   1. one transaction reads and checks: `offerIds` as flights.getOffer reads them (`404`, `410 OFFER_EXPIRED`), all of
//      one search (`422 OFFER_COMBINATION_INVALID`, `details.reason` `different_search`, `duplicate` or
//      `travelers_mismatch`), then builds the Amadeus request (priced-offers.mapper.ts `buildPricingRequest`) with the
//      `include` of the request or the defaults (`pricingIncludeOf`). Raw `amadeusFlightOffers` are console scope only
//      (`403 SCOPE_NOT_ALLOWED`) and not priced yet (`422 UNPROCESSABLE`, `raw_offers_not_supported`), and re-pricing
//      with `additionalServices` is the checkout's (`422 UNPROCESSABLE`, `additional_services_not_supported`;
//      checkout.setAncillaries, OBE-037);
//   2. Amadeus Flight Offers Price is called outside any transaction (AmadeusClient: rate limits, timeout, one retry of
//      this read, error mapping: error 34651 is `409 SOLD_OUT`); its `supplier_requests` row links to the search;
//   3. one transaction prices the confirmed offers with the engine (each offer's markup at step `search`, in the
//      search's channel, as the results priced it, so with the same rules an unchanged net keeps its markup; the
//      booking's `booking_service` and `ticketing` fees once, at step `pricing`, for the offers together) and inserts the
//      `priced_offers` row: the redacted request, the verbatim answer with the pricing snapshot, the booking
//      requirements, `price_changed`, the amounts (`selling = net + markup + fees`) and `expires_at = min(now +
//      offer_ttl_minutes, end of the earliest lastTicketingDate)`. The answer is read back from the stored row, as
//      flights.getPricedOffer reads it. With `expectedTotal`, a confirmed total that differs answers `409
//      PRICE_CHANGED` (`details.oldPrice`, `newPrice`, `pricedOfferId`) after the priced offer is stored.
//
// For checkout.setAncillaries (OBE-037): `ancillariesForCheckout` loads a checkout's base catalogue as getAncillaries
// does, without the reader's access and expiry checks (the checkout applied its own); `storeServicesPricing` stores
// the answer of Flight Offers Price for the base priced offer with the selected extras as a child priced offer
// (`parent_priced_offer_id`) whose amounts are those of the flights only, the extras being the checkout's.
//
// Reads (getPricedOffer, getAncillaries, getFareRules): a priced offer is readable in its own environment; one with an
// owner (priced by a signed-in customer, or of a customer's search) only by that customer and in console scope;
// anything else, another tenant's id included, is `404`. After `expires_at` it is `410 OFFER_EXPIRED`. PostgreSQL
// only: the document's "Redis (`prc:{id}`)" predates OADR-0002 point 1, which keeps no offer data in Redis.
//
// getAncillaries (customer scope needs the storefront feature `ancillaries`, `403 FEATURE_DISABLED`) and getFareRules
// answer from the pricing answer when it included what they need (`bags` and `other-services`; `detailed-fare-rules`
// with `fareRules`), else from what an earlier call loaded, else they call Flight Offers Price once more for the
// same Amadeus offers with that `include` and store the result in the snapshot (the first load wins, so `anc_` ids
// never change once answered). A fare that is gone by then (`SOLD_OUT`) answers `410 OFFER_EXPIRED`: price again.
//
// repriceForCheckout (OBE-042): checkout.complete prices the offers of an old priced offer again (or one whose
// travellers carry discount data) and stores the answer as a child priced offer with the same `store` step. A checkout
// with extras is priced again with them instead (FIX-W22): the orchestrator sends the base priced offer's offers with
// the same `additionalServices` as checkout.setAncillaries and stores the answer with `storeServicesPricing`, so the
// new priced offer, the totals and the order keep the extras.
//
// 2026-11-29 (OBE-120; multi-supplier plan §4.1, plan key E2-13; ADR-0030 items 1, 4 and 13, OADR-0019 item 8): the
// three calls of Flight Offers Price (flights.price, repriceForCheckout and the later loads, `reload`) go through the
// ingestion engine's Price action (src/supply/engine/ `SupplyEngine.price`), and this file imports nothing from
// src/supply/adapters/ (X-060). Each call names the source it read from its rows: flights.price the offers' supplier, a
// re-price and a load the priced offer's own; a row whose supplier has no adapter is refused before any call
// (`unknown-source-refused`, an internal error, `500`). The engine runs the hooks of Price (none is bound yet,
// `NO_HOOK_BINDINGS`) and the Amadeus adapter's price call builds the request as before (`buildPricingRequest`, which
// moved to the adapter's price-request.ts), sends it, reads the answer and answers an outcome with today's error:
// `priced` is stored as before; `sold_out`, `refused` and `unavailable` answer their error (`409 SOLD_OUT`, the
// request's `422 OFFER_COMBINATION_INVALID` or `400 VALIDATION_FAILED`, the client's errors, `502 SUPPLIER_ERROR` for
// an answer that does not confirm the offers), and for a load `sold_out` is `410 OFFER_EXPIRED` as before. Step 1 of
// flights.price also refuses offers of more than one supply source (`422 OFFER_COMBINATION_INVALID`, `details.reason`
// `different_source`), after `different_search` and before any supplier call. With no hook bound nothing adjusts a
// price, so the stored answer and the priced offer's amounts are the supplier's, as before. A call gets no deadline of
// its own: its signal is never aborted, and the client's timeout of Flight Offers Price applies, as before the engine.
// Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it:
// the refusal's message, the refusal after `different_search` and by the rows' `supplier`, a load's answer that does
// not confirm the offers answered as `502 SUPPLIER_ERROR` like flights.price's, and no deadline of Price's own.
// 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave").
//
// 2026-12-01 (OBE-147; ADR-0030 items 3, 11 and 14): a new priced offer names the source of the stored offers it was
// priced from, their supplier and supply id (`sourceOfRows`), where `AMADEUS_SOURCE` stood: flights.price's and a
// re-price's (`store`), and checkout.setAncillaries' (`storeServicesPricing`). Offers stored without a supply id (before
// OBE-146) give a priced offer without one, which the batched job of supply/backfill/ fills. The check of
// `different_source` stays on the rows' supplier alone (OBE-120's choice, accepted with the owner's go for wave 76).
//
// 2026-12-02 (OBE-191): the engine's Price calls (flights.price, the re-price, the loads and the extras catalogue) name
// the supply id of their rows beside the supplier (the offers' shared one, `sourceOfRows`, or the priced offer's), so
// the hooks of Price see the source's supply id and the carrier rules (src/supply/rules/carrier-rules.ts) can tell a
// Velexis source; the routing stays by the supplier alone, and no answer changes without a rule. Proposed (lead), made
// after the owner's go for wave 80 and named in the wave's report, where the owner may change it: the supply id given
// with the row. 2026-12-03: accepted with the owner's go for wave 81.
//
// 2026-12-01 (OBE-130; multi-supplier plan §4.1, the row "Price, extras", §4.2 and §4.11, plan key E3-07; ADR-0030 items 4
// and 12, OADR-0019 items 2 and 6): the catalogue (`ancillaries`, `ancillariesForCheckout`) asks the capability of the
// priced offer's source first (`SupplyEngine.capabilitiesOf`, `sellsExtras`), after the storefront feature and the
// priced offer's read: a source that sells no extras (neither bags nor seats) answers an empty catalogue (its
// travellers and segments, no option, `loadedAt` the priced offer's creation), with no adapter call and no
// `supplier_requests` row. Otherwise a catalogue the pricing answer or an earlier load holds is answered as before, and
// a later load goes through the engine's extras catalogue (`SupplyEngine.extrasCatalogue`), whose Amadeus call is the
// load's Flight Offers Price of before (`include=bags,other-services`, `fareRules` false); `sold_out` stays `410
// OFFER_EXPIRED`. `storeServicesPricing` takes the request and the answer of the price with extras as the source gave
// them (redacted, opaque), stores them redacted as before, and takes `fareRules` from the base's snapshot, which the
// request carried. Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the
// owner may change it: the empty catalogue's `loadedAt` and the capability asked after the feature and the read.
// 2026-12-02: accepted with the owner's go for wave 79.
//
// 2026-12-01 (OBE-149 step 3; multi-supplier plan §4.7 and §4.8, plan key OS-04; ADR-0030 items 18 and 21): raw
// `amadeusFlightOffers` are an Amadeus tool. In console scope an OTA without its own active Amadeus source in the
// request's environment is refused them with the Amadeus tools' `403 FEATURE_DISABLED` (`details.feature`
// `console.rawAmadeus`; `AmadeusTools.assertOpen` of console/amadeus-tools.guard.ts, the own-account guard of the tools
// class), before the body's other checks and before any supplier call; with one, today's checks stand (both members
// given is `400 VALIDATION_FAILED`, raw offers `422 UNPROCESSABLE`). In customer scope the `403 SCOPE_NOT_ALLOWED`
// comes first, as before, and a body of `offerIds` is not affected. `AmadeusTools` comes from the global ConsoleModule
// (console/console.module.ts). Proposed (lead), made after the owner's go for wave 78 and named in the wave's report,
// where the owner may change it: the new constructor parameter `tools` and the refusal before the body's other checks
// (also before the `400` for both members). 2026-12-02: accepted with the owner's go for wave 79.
// 2026-12-02 (OBE-150): flights.price and flights.getPricedOffer build their answer after the transaction (a
// `SupplyDraft`, velexis-supply.ts), once OBE-148's helper has told whether the priced offer's and its offers' sources
// are Velexis's (priced-offers.mapper.ts leaves the members and warnings out in customer scope); flights.getAncillaries
// and flights.getFareRules drop the supplier's warnings in customer scope for such a source. The checkout's own read
// (`forCheckout`) answers none of them, so it asks nothing.
// 2026-12-12 (OBE-185; ADR-0030 item 17 and Annex A rule 3.4, plan key OS-19): flights.getAncillaries answers the
// catalogue cut by its source (priced-offers.mapper.ts `catalogueBySource`), OBE-148's helper asked once after the
// transaction: for a source Velexis supplies today's four lists are empty, `seatsSupported` is false and the options
// are in `extras` only, with no supplier warning; an OTA's own source answers today's lists and `extras`. The look-up
// is made for every answer now (no platform read for a priced offer without a supply id; the registry reads' cache
// otherwise). `ancillariesForCheckout` keeps the whole catalogue, which checkout.setAncillaries plans from (an
// ExtraOption has the id of its option, so a selection by either id finds it) and never answers.
//
// 2026-12-17 (OBE-162; multi-supplier plan §4.1 and §4.10, plan key BM6-05; ADR-0030 items 4 and 13): every new priced
// offer, an Amadeus one included, stores its pricing snapshot in version 2 (priced-offers.mapper.ts `storedSnapshotOf`;
// the lead's ruling S12), and a PKFare offer is priced through the engine as any offer is: the PKFare adapter's price
// call (PrecisePricing) answers the confirmed offer and the allow-list copy of its answer, stored beside the snapshot
// as an Amadeus answer is, read back by the PKFare priced-offer reader (the adapter's priced-offer-reader.ts, which the
// look-up of src/supply/readers/ answers under `pkfare`). flights.price and the re-price name the time they asked
// (`PriceQuery.askedAt`, this file's Clock, read before the call), and `store` writes until when the source's price
// reference holds (`supplier_valid_until`, null for an Amadeus priced offer); the atomic step that uses the reference
// once is PricedOffersRepository's (`consumePriceReference`), which OBE-169's order calls. The outcomes of the PKFare
// call use only the errors flights.price lists today, and no PKFare name, code or payload reaches an answer.
// 2026-12-24 (FIX-W93-STALE-CODE): OBE-169 has merged; that call is `recordSending`'s, in
// bookings/booking-orchestrator.service.ts, once per order, after pricing the offer again.
//
// 2026-12-18 (OBE-165 steps 3 and 5; multi-supplier plan §4.10, plan key BM6-08; OADR-0020 items 1, 2 and 9; tenant
// migration 0016): `store` writes the expected debit of the source's priced answer (`expectedDebit`, which a source paid
// from a supplier balance answers: the PKFare adapter's price call) into the priced offer, its amount and fee in the
// priced offer's minor units (`expected_debit_amount`, `supplier_fee_amount`) and its currency
// (`expected_debit_currency`), each `null` when the source answered none (an Amadeus priced offer). An amount with more
// decimal places than the currency's minor units, a negative or too large one, or a debit in another currency than the
// priced offer's cannot be stored: `502 SUPPLIER_ERROR`, as a net total that cannot (`netTotalOf`), never rounded, and
// nothing is stored. Both inserts pass the repository whether the source is paid from a supplier balance, by its
// declaration (`SupplyEngine.capabilitiesOf`, `paidFromSupplierBalance`), and the repository refuses such a priced
// offer without its debit (priced-offers.repository.ts). `storeServicesPricing` passes the base's source and no debit:
// a child priced offer with extras of a source paid from a balance is refused until OBE-180 prices its debit with the
// extras (none is reached: such a source sells no extras through Velexis today). The cost price stays `net_total`, which
// console scope answers as `netPrice` (OBE-152); no answer reads the three columns. Proposed (lead), made after the
// owner's go for wave 89 and named in the wave's report, where the owner may change it: a debit in another currency
// answered as unreadable, the check before the pricing engine runs, and the child's refusal until OBE-180.
// 2026-12-19: accepted with the owner's go for wave 90.
//
// 2026-12-19 (OBE-192 steps 2 to 4; plan A15 and A20, plan key E8-06; tenant migration 0017): the price rules at
// Price's post-action point adjust the fare of each confirmed offer of a Velexis source that a Velexis rule matches, so
// the confirmed offers come with the hooks' reading (the supplier's net plus the adjustment) and the rule
// (`priceRule`). `priceConfirmed` takes the cost price from that reading (`netTotalOf`), as `net_total` and each
// snapshot entry's `net` hold it, and gives it to the markup engine as net: `priceOffer` is unchanged and both selling
// CHECKs hold. `store` writes the adjustment as its own amount (`price_adjustment`, each adjusted offer's `net` less the
// source's own `grandTotal`, summed) and pins the id and version of each rule applied (`price_rule_versions`), null
// both without a rule (`priceRuleColumnsOf`); the snapshot gains no member and keeps version 2. flights.price and the
// re-price name the currency's minor units (`PriceQuery.minorUnits`) for the rules, and so does the extras catalogue;
// the two loads of a priced offer name none and the rules leave them as they are. A priced offer keeps its adjustment
// and its pins: its reads fold the stored amounts (`pricedParts` hands each part the markup plus its offer's
// adjustment, the snapshot entry's `net` less the supplier's fare net, `offerAdjustmentsOf`, so the answered prices add
// up to the selling total and none is the supplier's own) and read no rule, also after a rule changed; a re-price of
// checkout.complete is a new pricing with the rules of that moment. The child priced offer with extras
// (`storeServicesPricing`) runs no post-action point (OBE-130): it adds its base's adjustment of each offer to the
// offer's fare net before it compares the fare and prices it, and stores the base's adjustment and pins; no rule is read
// again. The expected debit stays the supplier's amount (OBE-165): it is computed by the source's price call before the
// post-action point, and the cost price differs from it by the adjustment. No answer returns the adjustment or a pin.
// Proposed (lead), made after the owner's go for wave 90 and named in the wave's report, where the owner may change it:
// `priceRuleColumnsOf`, `offerAdjustmentsOf` and the fold through the parts' `markup`, the pins as the distinct rules
// in the order of the offers, and the child copying its base's pins.
// 2026-12-21: accepted with the owner's go for wave 91.
//
// 2026-12-22 (OBE-164 steps 2 to 4; multi-supplier plan §4.8, §4.10 and §4.11, plan key BM6-07; the lead's rulings (d)
// and (g) of the block's note of 2026-12-22): a PKFare offer priced by flights.price (or re-priced) is priced only with
// readable fare rules: its adapter asks Penalty after PrecisePricing and answers `refused` with `409 SOLD_OUT`, an error
// flights.price lists today, when they cannot be read, and nothing is stored (`store` is not reached); otherwise the
// stored answer holds Penalty's kept texts beside the solution's copy (`{ solution, penalty, velexis }`; no column, no
// migration). flights.getFareRules answers a priced offer whose stored reply carries the texts of the fare rules its
// source answered with it (`NeutralPricingReply.fareRuleTexts`, told by what the reply carries) from those texts alone
// (`fareRulesSourceOf`), whatever the pricing's `include`, with no supplier call and no load stored; such a reply
// without texts (a PKFare priced offer stored before OBE-164; none is deployed) answers `available: false` with the
// summary unknown, also without a call. Every other priced offer's path (the pricing answer, an earlier load, else one
// more call) is unchanged, and the service gains no constructor parameter. Proposed (lead), made after the owner's go
// for wave 92 and named in the wave's report, where the owner may change it: the texts answered whatever the `include`,
// and `available: false` without a call for a reply without texts.
// 2026-12-23: accepted with the owner's go for wave 93.
import { Injectable } from "@nestjs/common";
import type { components } from "@velexis/api-types";
import { AppError } from "@velexis/errors";
import { redactPayload } from "@velexis/logger";
import { PinoLogger } from "nestjs-pino";
import { Clock } from "../common/clock";
import { IdGenerator } from "../common/ids";
import { priceOffer } from "../pricing/pricing-engine";
import {
  Money,
  PricingInputError,
  type FeeLine,
  type MoneyValue,
  type PricingChannel,
  type PricingExtra,
  type PricingInput,
  type PricingResult,
} from "../pricing/pricing.types";
import { RulesRepository } from "../pricing/rules.repository";
import { displayLanguage, ReferenceNames } from "../reference/reference.mapper";
import { DEFAULT_FEATURES } from "../storefront/storefront.mapper";
import { AmadeusTools } from "../console/amadeus-tools.guard";
import { TenantContext, type RequestTenant } from "../tenancy/tenant-context";
import { TenantTx, type TenantTransaction } from "../tenancy/tenant-tx";
import {
  netTotalOf,
  offerColumns,
  offerSourceOf,
  pricingInputOf,
  tripTypeOf,
  type FlightOffer,
  type OfferScope,
  type ParsedOffer,
} from "./offers.mapper";
import { OffersRepository, sourceOfRows, type OfferRow } from "./offers.repository";
import { OffersService, offerDictionaries, parsedOfferOf, toOfferResponse } from "./offers.service";
import type { SupplyDraft, VelexisSupply } from "./velexis-supply";
import {
  ancillaryCatalogueOf,
  ancillaryOptionKeys,
  catalogueBySource,
  earliestTicketingDate,
  fareRuleSetOf,
  keptOptionIds,
  pricedOfferExpiry,
  pricingIncludeOf,
  snapshotOf,
  SNAPSHOT_KEY,
  storedSnapshotOf,
  toPricedOffer,
  type AncillaryCatalogue,
  type AncillaryLoad,
  type CatalogueSource,
  type ConfirmedOffer,
  type FareRuleSet,
  type FareRulesLoad,
  type FareRulesSource,
  type OfferPricingSnapshot,
  type PricedOffer,
  type PricedOfferPart,
  type PricingInclude,
  type PricingReply,
  type PricingRequest,
  type PricingSnapshot,
  type PricingSnapshotV2,
  type StoredPricedOffer,
} from "./priced-offers.mapper";
import {
  PricedOffersRepository,
  type PricedOfferInsert,
  type PricedOfferRow,
} from "./priced-offers.repository";
import {
  addOfferCodes,
  amadeusDictionaries,
  emptyCodes,
  SearchesService,
  type AmadeusDictionaries,
} from "./searches.service";
import {
  paidFromSupplierBalance,
  sellsExtras,
  SupplyEngine,
  type PriceAnswer,
  type PriceCallContext,
} from "../supply/engine";
import type {
  ExpectedDebit,
  NeutralPricedOffer,
  NeutralPricingReply,
  PriceOffer,
  PriceQuery,
  StoredPricedOfferReader,
} from "../supply/interface";
import { pricedOfferReaderOf } from "../supply/readers";

/** The input of flights.price. */
export interface PriceInput {
  readonly body: PricingRequest;
  /** `Accept-Language`: the language of the dictionaries' country and currency names. */
  readonly acceptLanguage?: string | undefined;
}

/** The created priced offer and its `Location`. */
export interface CreatedPricedOffer {
  readonly pricedOffer: PricedOffer;
  readonly location: string;
}

/** A stored priced offer as the checkout module reads it (`PricedOffersService.forCheckout`). */
export interface CheckoutPricedOffer {
  readonly row: PricedOfferRow;
  /** The customer who priced it, else the customer of its search; `null` for a guest. */
  readonly owner: string | null;
  /** The minor units of its currency, as its amounts are rounded. */
  readonly minorUnits: number;
  /** The priced offer in customer scope: selling amounts only. */
  readonly pricedOffer: PricedOffer;
}

/** A re-pricing of checkout.complete (`PricedOffersService.repriceForCheckout`). */
export interface RepricedOffer {
  /** The priced offer the checkout was buying. */
  readonly previous: CheckoutPricedOffer;
  /** The new priced offer, a child of `previous`. */
  readonly current: CheckoutPricedOffer;
  /** The Amadeus `warnings` of the pricing answer. */
  readonly warnings: unknown;
}

type AmadeusTraveler = components["schemas"]["AmadeusTraveler"];

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The `include` of the later ancillary and fare-rule loads. Since OBE-130 the source's extras catalogue sends its own,
 * and the ancillary load keeps these members of the answer's `included`.
 */
const ANCILLARY_INCLUDE: readonly PricingInclude[] = Object.freeze(["bags", "other-services"]);
const FARE_RULES_INCLUDE: readonly PricingInclude[] = Object.freeze(["detailed-fare-rules"]);

/** True when the storefront's `features` jsonb leaves ancillaries on (the default). */
function ancillariesEnabled(features: unknown): boolean {
  const value = isRecord(features) ? features["ancillaries"] : undefined;
  return typeof value === "boolean" ? value : DEFAULT_FEATURES.ancillaries;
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

const distinct = <T>(values: Iterable<T>): T[] => [...new Set(values)];

/** The engine's priced answer: the confirmed offers, the answer to store and the request as sent (OBE-120). */
type Priced = Extract<PriceAnswer, { outcome: "priced" }> & { readonly pricedOffer: NeutralPricedOffer };

/** The priced answer of the engine's Price action, or its error: `sold_out`, `refused` and `unavailable` carry it. */
function pricedOf(result: PriceAnswer): Priced {
  if (result.outcome !== "priced") {
    throw result.error;
  }
  return result;
}

/** The amounts `priced_offers` stores (`numeric(12,2)`) stay below this, as `netTotalOf`'s (offers.mapper.ts). */
const MAX_STORED_AMOUNT = new Money("1e10");

/** The expected-debit columns of a priced offer (OBE-165): all `null` for a source that answered no debit. */
interface ExpectedDebitColumns {
  readonly expected_debit_amount: string | null;
  readonly expected_debit_currency: string | null;
  readonly supplier_fee_amount: string | null;
}

const NO_EXPECTED_DEBIT: ExpectedDebitColumns = Object.freeze({
  expected_debit_amount: null,
  expected_debit_currency: null,
  supplier_fee_amount: null,
});

/** `value` in `minorUnits`, or `undefined` if it is no decimal, finer, negative or too large (never rounded). */
function storedAmountOf(value: string, minorUnits: number): string | undefined {
  let amount: MoneyValue;
  try {
    amount = new Money(value);
  } catch {
    return undefined;
  }
  return !amount.isFinite() ||
    amount.decimalPlaces() > minorUnits ||
    amount.isNegative() ||
    amount.gte(MAX_STORED_AMOUNT)
    ? undefined
    : amount.toFixed(minorUnits);
}

/**
 * The columns of the source's expected debit (OBE-165; see the file header) in the priced offer's currency and minor
 * units, or `undefined` when they cannot be stored.
 */
function expectedDebitColumnsOf(
  debit: ExpectedDebit | undefined,
  currency: string,
  minorUnits: number,
): ExpectedDebitColumns | undefined {
  if (debit === undefined) {
    return NO_EXPECTED_DEBIT;
  }
  const amount = storedAmountOf(debit.amount, minorUnits);
  const fee = storedAmountOf(debit.fee, minorUnits);
  return debit.currency !== currency || amount === undefined || fee === undefined
    ? undefined
    : { expected_debit_amount: amount, expected_debit_currency: debit.currency, supplier_fee_amount: fee };
}

/** A stored offer as the engine's Price action takes it: its id, reference, payload, travellers and currency. */
function priceOfferOf(row: OfferRow): PriceOffer {
  return {
    id: row.id,
    supplierOfferRef: row.amadeusOfferId,
    payload: row.payload,
    travelerIds: parsedOfferOf(row).travelerPricings.map((pricing) => pricing.travelerId),
    currency: row.currency,
  };
}

/** The checked input of a pricing. */
interface PreparedPricing {
  /** The offers in the order of `offerIds`. */
  readonly offers: readonly OfferRow[];
  /**
   * The supplier of the priced offer, whose adapter the engine routes the call to and whose reader reads the answer
   * (OBE-119, OBE-120): the offers' supplier for flights.price, the priced offer's own for a re-price.
   */
  readonly supplier: string;
  /** What the engine's Price action sends: the offers, the body's options, `include` and `forceClass` (OBE-120). */
  readonly query: PriceQuery;
  readonly include: readonly PricingInclude[];
  readonly forceClass: boolean;
  readonly fareRules: boolean;
  readonly currency: string;
  readonly minorUnits: number;
  readonly offerTtlMinutes: number;
  readonly channel: PricingChannel;
  readonly customerId: string | null;
}

/** The engine's view of the confirmed offers: per offer its markup, and the fees of the offers together. */
interface PricingOutcome {
  readonly offers: readonly OfferPricingSnapshot[];
  readonly fees: PricingResult;
  readonly taxes: string;
  readonly net: string;
  readonly markup: string;
  readonly selling: string;
}

/** The input of `storeServicesPricing` (checkout.setAncillaries, OBE-037). */
export interface ServicesPricingInput {
  /** The checkout's base priced offer (`forCheckout(…).row`). */
  readonly base: PricedOfferRow;
  /**
   * The request of the price with the extras as the source sent it, which the child stores redacted (since OBE-130 the
   * source's own, opaque: the source redacted it already).
   */
  readonly request: unknown;
  readonly include: readonly PricingInclude[];
  /** Its answer (its body; the call's facts are the caller's), which the base's reader reads and the child stores. */
  readonly reply: { readonly body: unknown };
  /** The selected extras with their net amounts: one `ancillary_service` fee each (OADR-0005 point 7). */
  readonly extras: readonly PricingExtra[];
  /** `Accept-Language`: the names of the child as `forCheckout` reads it. */
  readonly acceptLanguage?: string | undefined;
}

/** A child priced offer stored by `storeServicesPricing`. */
export interface ServicesPricing {
  /** The child, as `forCheckout` reads it. */
  readonly priced: CheckoutPricedOffer;
  /** Whether Amadeus moved a flight's net total (the flights were then priced again with today's rules). */
  readonly fareChanged: boolean;
  /** The `ancillary_service` fee lines of the extras, `extraRef` naming each line's extra. */
  readonly extraFeeLines: readonly FeeLine[];
}

/** The extras a child priced offer was priced with and their fees, stored beside its pricing snapshot's members. */
interface ServicesExtras {
  readonly extras: readonly PricingExtra[];
  readonly feeLines: readonly FeeLine[];
}

@Injectable()
export class PricedOffersService {
  constructor(
    private readonly tx: TenantTx,
    private readonly tenants: TenantContext,
    private readonly offers: OffersService,
    private readonly offerRows: OffersRepository,
    private readonly repository: PricedOffersRepository,
    private readonly searches: SearchesService,
    private readonly rules: RulesRepository,
    private readonly engine: SupplyEngine,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly logger: PinoLogger,
    private readonly tools: AmadeusTools,
  ) {
    logger.setContext(PricedOffersService.name);
  }

  // ---- flights.price -----------------------------------------------------------------------------------------------

  /** Prices the offers through the engine and stores the priced offer; `409 PRICE_CHANGED` after storing it (above). */
  async price(input: PriceInput): Promise<CreatedPricedOffer> {
    const tenant = this.tenants.require();
    const scope = this.offers.scope();
    const body = input.body;
    if (body.amadeusFlightOffers !== undefined && scope === "console") {
      // The Amadeus tools' refusal (OBE-149; see the file header), before the body's other checks.
      await this.tools.assertOpen({ tenantId: tenant.tenantId, environment: tenant.environment });
    }
    const offerIds = this.checkBody(body, scope);
    const language = new ReferenceNames(displayLanguage(input.acceptLanguage));
    const prepared = await this.tx.run((trx) => this.prepare(trx, tenant, offerIds, body, scope));
    const first = prepared.offers[0] as OfferRow;
    // The source of the offers' rows (one, `prepare` refused offers of more than one source).
    const priced = pricedOf(
      await this.engine.price(
        this.callContext(tenant, "flights.price", { searchId: first.searchId }),
        { supplier: prepared.supplier, supplyId: sourceOfRows(prepared.offers).supplyId },
        prepared.query,
      ),
    );
    const pricedOffer = await this.searches.finish(
      await this.tx.run((trx) => this.store(trx, tenant, prepared, priced, scope, language)),
    );
    this.logger.info(
      {
        pricedOfferId: pricedOffer.id,
        offerCount: pricedOffer.offerIds.length,
        priceChanged: pricedOffer.priceChange.changed,
        durationMs: priced.call.durationMs,
      },
      "pricing.completed",
    );
    const expected = body.expectedTotal;
    if (
      expected !== undefined &&
      (expected.currency !== pricedOffer.price.total.currency ||
        !new Money(expected.amount).equals(pricedOffer.price.total.amount))
    ) {
      throw new AppError("PRICE_CHANGED", {
        message: "The confirmed total differs from the expected total; the priced offer was stored.",
        details: {
          oldPrice: { amount: expected.amount, currency: expected.currency },
          newPrice: pricedOffer.price.total,
          pricedOfferId: pricedOffer.id,
        },
      });
    }
    return { pricedOffer, location: `/v1/priced-offers/${pricedOffer.id}` };
  }

  /** The offer ids to price, after the checks of the body that need no data. */
  private checkBody(body: PricingRequest, scope: OfferScope): readonly string[] {
    if (body.amadeusFlightOffers !== undefined) {
      if (scope !== "console") {
        throw new AppError("SCOPE_NOT_ALLOWED", {
          message: "Raw supplier offers can only be priced in console scope.",
          details: { reason: "console_only" },
        });
      }
      if (body.offerIds !== undefined) {
        throw new AppError("VALIDATION_FAILED", {
          fieldErrors: [
            {
              path: "/amadeusFlightOffers",
              code: "oneOf",
              message: "Give either offerIds or amadeusFlightOffers, not both.",
            },
          ],
        });
      }
      throw new AppError("UNPROCESSABLE", {
        message: "Raw supplier offers cannot be priced yet: search and price their off_ ids.",
        details: { reason: "raw_offers_not_supported" },
      });
    }
    if (body.offerIds === undefined) {
      throw new AppError("VALIDATION_FAILED", {
        fieldErrors: [{ path: "/offerIds", code: "required", message: "The offers to price are required." }],
      });
    }
    if ((body.additionalServices?.length ?? 0) > 0) {
      throw new AppError("UNPROCESSABLE", {
        message: "Extras are priced by the checkout (checkout.setAncillaries), not by flights.price.",
        details: { reason: "additional_services_not_supported" },
      });
    }
    return body.offerIds;
  }

  /** Step 1: the checks and the Amadeus request. */
  private async prepare(
    trx: TenantTransaction,
    tenant: RequestTenant,
    offerIds: readonly string[],
    body: PricingRequest,
    scope: OfferScope,
  ): Promise<PreparedPricing> {
    const settings = await this.repository.settings(trx);
    if (settings === undefined) {
      this.logger.warn({ tenantId: tenant.tenantId }, "pricing.settings_missing");
      throw new AppError("TENANT_SUSPENDED", { message: "The storefront of this OTA is not ready yet." });
    }
    const offers = await this.offers.readable(trx, offerIds, scope);
    if (offers.length !== offerIds.length) {
      throw new AppError("NOT_FOUND", { message: "No flight offer with this id." });
    }
    const now = this.clock.now();
    if (offers.some((row) => row.expiresAt.getTime() <= now.getTime())) {
      throw new AppError("OFFER_EXPIRED");
    }
    const first = offers[0] as OfferRow;
    if (offers.some((row) => row.searchId !== first.searchId || row.currency !== first.currency)) {
      throw new AppError("OFFER_COMBINATION_INVALID", {
        message: "Only offers of the same search can be priced together.",
        details: { offerIds: [...offerIds], reason: "different_search" },
      });
    }
    // One search may hold the offers of several sources; Price has one source (OBE-120). Refused before any supplier
    // call, by the rows' supplier; the priced offer names the supply id its offers share (`sourceOfRows`, OBE-147).
    if (offers.some((row) => row.supplier !== first.supplier)) {
      throw new AppError("OFFER_COMBINATION_INVALID", {
        message: "Only offers of the same supply source can be priced together.",
        details: { offerIds: [...offerIds], reason: "different_source" },
      });
    }
    const include = pricingIncludeOf(body, scope === "console" || ancillariesEnabled(settings.features));
    const forceClass = body.forceClass ?? false;
    const minorUnits = await this.offers.minorUnits(trx, first.currency);
    return {
      offers,
      supplier: first.supplier,
      // The adapter builds the request from the offers and the body as before the engine, and answers today's error
      // for a request it cannot build (a duplicate offer, other travellers, a card or traveller of no offer).
      query: {
        offers: offers.map(priceOfferOf),
        body: {
          ...(body.payments === undefined ? {} : { payments: body.payments }),
          ...(body.travelers === undefined ? {} : { travelers: body.travelers }),
          ...(body.fareRules === undefined ? {} : { fareRules: body.fareRules }),
        },
        include,
        forceClass,
        // OBE-162: when this pricing was asked, before the call; a source whose price reference holds for a time counts
        // it from then.
        askedAt: now,
        // OBE-192: the currency's minor units, for the price rules at Price's post-action point.
        minorUnits,
      },
      include,
      forceClass,
      fareRules: body.fareRules ?? true,
      currency: first.currency,
      minorUnits,
      offerTtlMinutes: settings.offerTtlMinutes,
      channel: first.searchChannel === "console" ? "console" : "storefront",
      customerId: tenant.actor.type === "customer" ? tenant.actor.id : first.searchCustomerId,
    };
  }

  /**
   * Step 3: prices the confirmed offers, stores the priced offer, and answers it as stored. `priced` is the engine's
   * priced answer: the source's adapter read the answer and confirmed the offers (an answer that does not confirm them
   * is `502 SUPPLIER_ERROR` there, as it was here).
   */
  private async store(
    trx: TenantTransaction,
    tenant: RequestTenant,
    prepared: PreparedPricing,
    priced: Priced,
    scope: OfferScope,
    language: ReferenceNames,
    parentPricedOfferId: string | null = null,
  ): Promise<SupplyDraft<PricedOffer>> {
    const answer = priced.pricedOffer.reply;
    const confirmed = priced.pricedOffer.offers;
    const now = this.clock.now();
    // OBE-165: the source's expected debit as the priced offer stores it, or the answer cannot be stored.
    const debit = expectedDebitColumnsOf(priced.expectedDebit, prepared.currency, prepared.minorUnits);
    if (debit === undefined) {
      throw new AppError("SUPPLIER_ERROR", { message: "The supplier's pricing answer could not be read." });
    }
    const dictionaries = mergeDictionaries(
      offerDictionaries(prepared.offers),
      amadeusDictionaries(answer.dictionaries),
    );
    const outcome = await this.priceConfirmed(trx, prepared, confirmed, dictionaries, now);
    // OBE-192: the adjustment of Velexis's price rules and the rules applied, null both without a rule.
    const priceRules = priceRuleColumnsOf(confirmed, outcome.offers, prepared.minorUnits);
    const id = this.ids.newId("prc");
    const lastTicketingDate = earliestTicketingDate(confirmed);
    const bagsOrServices = prepared.include.includes("bags") || prepared.include.includes("other-services");
    const resultsTotal = prepared.offers
      .reduce((total, row) => total.plus(row.sellingTotal), new Money(0))
      .toFixed(prepared.minorUnits);
    const snapshot = storedSnapshotOf({
      searchId: (prepared.offers[0] as OfferRow).searchId,
      customerId: prepared.customerId,
      channel: prepared.channel,
      include: [...prepared.include],
      fareRules: prepared.fareRules,
      forceClass: prepared.forceClass,
      minorUnits: prepared.minorUnits,
      resultsTotal,
      offers: outcome.offers,
      feeLines: outcome.fees.feeLines,
      optionIds: bagsOrServices
        ? this.optionIds(answer.included, confirmed, prepared.currency, prepared.minorUnits)
        : {},
      loads: {},
    });
    const oldPrice = new Money(resultsTotal).plus(outcome.fees.feeTotal);
    // OBE-165: whether the source is paid from a supplier balance, by its declaration, for the repository's refusal.
    const payment = {
      paidFromSupplierBalance: paidFromSupplierBalance(
        this.engine.capabilitiesOf({ supplier: prepared.supplier }).ticketing,
      ),
    };
    const values: PricedOfferInsert = {
      id,
      environment: tenant.environment,
      offer_id: (prepared.offers[0] as OfferRow).id,
      parent_priced_offer_id: parentPricedOfferId,
      offer_ids: prepared.offers.map((row) => row.id),
      include_credit_card_fees: prepared.include.includes("credit-card-fees"),
      include_bags: prepared.include.includes("bags"),
      include_other_services: prepared.include.includes("other-services"),
      include_detailed_fare_rules: prepared.include.includes("detailed-fare-rules"),
      force_class: prepared.forceClass,
      // The request as the source sent it, redacted there (db README §8: travellers' documents and loyalty or discount
      // numbers masked, the card hints are brand and BIN); `null` for a source that stores none.
      amadeus_request: priced.storedRequest === undefined ? null : JSON.stringify(priced.storedRequest),
      // OBE-162: until when the source's price reference holds (a PKFare `solutionId`); `null` for a source that names
      // no such time (Amadeus), whose reference is never consumed.
      supplier_valid_until: priced.supplierValidUntil ?? null,
      // OBE-165: the expected debit, its currency and the supplier's fee; `null` each for a source the agency pays.
      ...debit,
      ...priceRules,
      // The answer as received, redacted by the source's adapter (the redactor changes nothing in offers and only
      // guards against an answer that would echo a traveller's document or a card), with the pricing snapshot.
      response: JSON.stringify({
        ...(isRecord(priced.response) ? priced.response : {}),
        [SNAPSHOT_KEY]: snapshot,
      }),
      booking_requirements:
        answer.bookingRequirements === undefined ? null : JSON.stringify(answer.bookingRequirements),
      price_changed: !oldPrice.equals(outcome.selling),
      currency: prepared.currency,
      net_total: outcome.net,
      taxes_total: outcome.taxes,
      markup_amount: outcome.markup,
      fee_amount: outcome.fees.feeTotal,
      selling_total: outcome.selling,
      markup_rule_id: outcome.offers[0]?.markupRuleId ?? null,
      last_ticketing_date: lastTicketingDate,
      expires_at: pricedOfferExpiry(now, prepared.offerTtlMinutes, lastTicketingDate),
      created_at: now,
      updated_at: now,
    };
    // The source of the offers it priced: their supplier and supply id (OBE-147).
    await this.repository.insert(trx, sourceOfRows(prepared.offers), values, payment);
    const row = await this.repository.byId(trx, id);
    if (row === undefined) {
      throw new Error("a stored priced offer is not readable in its own tenant");
    }
    return await this.answer(trx, row, scope, language, now);
  }

  /**
   * The engine on the confirmed offers (OADR-0005 point 7): each offer's markup at step `search`, as its results price
   * was computed; the fees at step `pricing` once, for the offers together (net totals summed, the carriers, cabins and
   * segments of all of them), so per-booking fees count once. One offer gives exactly the engine's `pricing` step.
   * With `extras` (checkout.setAncillaries) the fees also hold one `ancillary_service` line per extra, and `selling`
   * counts them. Each offer's rules are matched with the content type its row stores (OBE-153), which the search gave
   * it, not the supplier's value of the pricing answer, so a Velexis source's offer is matched as `GDS`, `NDC`, `LCC`
   * or `OTHER` here too.
   */
  private async priceConfirmed(
    trx: TenantTransaction,
    prepared: Omit<PreparedPricing, "query">,
    confirmed: readonly ConfirmedOffer[],
    dictionaries: AmadeusDictionaries,
    now: Date,
    extras: readonly PricingExtra[] = [],
  ): Promise<PricingOutcome> {
    const rules = await this.rules.loadActiveRules(trx);
    if (rules.invalidRules.length > 0) {
      this.logger.warn(
        { invalidRules: rules.invalidRules.map(({ table, id, reason }) => ({ table, id, reason })) },
        "pricing.pricing_rules_skipped",
      );
    }
    const codes = emptyCodes();
    confirmed.forEach((offer) => addOfferCodes(codes, offer.parsed));
    const countries = await this.searches.names(trx, codes, dictionaries, new ReferenceNames(undefined));
    const countryOf = (code: string): string | null => countries.names.location(code)?.countryCode ?? null;
    const cityOf = (code: string): string | null => dictionaries.locations[code]?.cityCode ?? null;
    const unreadable = (cause?: unknown): AppError =>
      new AppError("SUPPLIER_ERROR", {
        message: "The supplier's pricing answer could not be priced.",
        cause,
      });
    const stored = new Map(prepared.offers.map((row) => [row.id, offerSourceOf(row.source)]));
    try {
      const inputs: PricingInput[] = confirmed.map((offer) => {
        const netTotal = netTotalOf(offer.parsed, prepared.minorUnits);
        if (netTotal === undefined) {
          throw unreadable();
        }
        const parsed = { ...offer.parsed, source: stored.get(offer.offerId) ?? offer.parsed.source };
        return pricingInputOf(parsed, offerColumns(parsed, cityOf), {
          at: now,
          minorUnits: prepared.minorUnits,
          netTotal,
          channel: prepared.channel,
          countryOf,
        });
      });
      const ruleNames = new Map(rules.markupRules.map((rule) => [rule.id, rule.name]));
      const offers = confirmed.map((offer, index): OfferPricingSnapshot => {
        const result = priceOffer(inputs[index] as PricingInput, rules.markupRules, rules.feeRules, {
          kind: "search",
        });
        return {
          offerId: offer.offerId,
          supplierOfferRef: offer.supplierOfferRef,
          net: result.net,
          markup: result.markupTotal,
          selling: result.selling,
          markupRuleId: result.markupRuleId,
          markupRuleName: result.markupRuleId === null ? null : (ruleNames.get(result.markupRuleId) ?? null),
          markupLines: result.markupLines,
        };
      });
      const fees = priceOffer(combinedInput(inputs, confirmed, cityOf), rules.markupRules, rules.feeRules, {
        kind: "pricing",
        ...(extras.length === 0 ? {} : { extras }),
      });
      const net = offers.reduce((total, offer) => total.plus(offer.net), new Money(0));
      const markup = offers.reduce((total, offer) => total.plus(offer.markup), new Money(0));
      const taxes = confirmed.reduce(
        (total, offer) =>
          total
            .plus(offer.parsed.price.total)
            .minus(offer.parsed.price.base)
            .minus(offer.parsed.price.fees.reduce((sum, fee) => sum.plus(fee.amount), new Money(0))),
        new Money(0),
      );
      const units = prepared.minorUnits;
      return {
        offers,
        fees,
        taxes: taxes.toFixed(units),
        net: net.toFixed(units),
        markup: markup.toFixed(units),
        selling: net.plus(markup).plus(fees.feeTotal).toFixed(units),
      };
    } catch (error) {
      if (error instanceof PricingInputError) {
        throw unreadable(error);
      }
      throw error;
    }
  }

  /**
   * An `anc_` id for every option of the catalogue built from `included` and the confirmed offers: the id the
   * catalogue embedded at pricing gave the same option (`earlier`, `keptOptionIds`), else a new one.
   */
  private optionIds(
    included: JsonObject,
    confirmed: readonly ConfirmedOffer[],
    currency: string,
    minorUnits: number,
    earlier?: { readonly included: JsonObject; readonly optionIds: Readonly<Record<string, string>> },
  ): Record<string, string> {
    const keys = ancillaryOptionKeys(included, confirmed, currency, minorUnits);
    const kept = earlier === undefined ? {} : keptOptionIds(earlier, included, keys);
    return Object.fromEntries(keys.map((key) => [key, kept[key] ?? this.ids.newId("anc")]));
  }

  // ---- flights.getPricedOffer ----------------------------------------------------------------------------------------

  /** The stored priced offer, as flights.price answered it. */
  async get(pricedOfferId: string, acceptLanguage?: string): Promise<PricedOffer> {
    const scope = this.offers.scope();
    const language = new ReferenceNames(displayLanguage(acceptLanguage));
    const draft = await this.tx.run(async (trx) => {
      const now = this.clock.now();
      const row = await this.readable(trx, pricedOfferId, scope, now);
      return await this.answer(trx, row, scope, language, now);
    });
    return await this.searches.finish(draft);
  }

  // ---- flights.getAncillaries ----------------------------------------------------------------------------------------

  /** The ancillary catalogue: from the pricing answer, an earlier load, or one more Flight Offers Price call. */
  async ancillaries(pricedOfferId: string): Promise<AncillaryCatalogue> {
    const scope = this.offers.scope();
    const { row, catalogue } = await this.catalogue(
      { scope, view: scope, operation: "flights.getAncillaries" },
      (trx) => this.readable(trx, pricedOfferId, scope, this.clock.now()),
    );
    // OBE-185: the catalogue by its source, told by OBE-148's helper after the transaction (and OBE-150's and OBE-152's
    // rule: no supplier warning for a source Velexis supplies).
    const supply = await this.searches.supplyOf([row]);
    const velexis = supply.isVelexis(row);
    return catalogueBySource(velexis ? { ...catalogue, warnings: [] } : catalogue, velexis);
  }

  /**
   * OBE-150 and OBE-152: the answer without the supplier's warnings, in customer and console scope, when the priced
   * offer's source is one Velexis supplies, as OBE-148's helper tells it after the tenant transaction (no look-up when
   * there is no warning).
   */
  private async withoutSupplierWarnings<T extends { readonly warnings?: readonly unknown[] | undefined }>(
    row: PricedOfferRow,
    answer: T,
  ): Promise<T> {
    if ((answer.warnings ?? []).length === 0) {
      return answer;
    }
    const supply = await this.searches.supplyOf([row]);
    return supply.isVelexis(row) ? { ...answer, warnings: [] } : answer;
  }

  /**
   * The catalogue of `read`'s priced offer in the `view` scope, as flights.getAncillaries answers it; the storefront
   * feature `ancillaries` is checked first in customer `scope`, and a load is a call of `operation`.
   */
  private async catalogue(
    options: { readonly scope: OfferScope; readonly view: OfferScope; readonly operation: string },
    read: (trx: TenantTransaction) => Promise<PricedOfferRow>,
  ): Promise<{ readonly row: PricedOfferRow; readonly catalogue: AncillaryCatalogue }> {
    const first = await this.tx.run(async (trx) => {
      if (options.scope === "customer") {
        await this.checkAncillariesFeature(trx);
      }
      const row = await read(trx);
      const priced = await this.pricedParts(trx, row);
      // The capability first (OBE-130): a source that sells no extras has an empty catalogue, with no adapter call.
      if (!sellsExtras(this.engine.capabilitiesOf({ supplier: row.supplier }))) {
        return {
          kind: "ready" as const,
          row,
          catalogue: catalogueOf(row, priced, noCatalogue(row), options.view),
        };
      }
      const source = catalogueSourceOf(row, priced.snapshot, priced.reply.included);
      return source === undefined
        ? { kind: "load" as const, row, priced }
        : { kind: "ready" as const, row, catalogue: catalogueOf(row, priced, source, options.view) };
    });
    if (first.kind === "ready") {
      return { row: first.row, catalogue: first.catalogue };
    }
    // The answer as the priced offer's source read it (OBE-130: the engine's extras catalogue).
    const answer = await this.loadCatalogue(
      first.row,
      first.priced.offerRows,
      options.operation,
      first.priced.snapshot.minorUnits,
    );
    return await this.tx.run(async (trx) => {
      const now = this.clock.now();
      const included: JsonObject = {};
      for (const name of ANCILLARY_INCLUDE) {
        if (answer.included[name] !== undefined) {
          included[name] = answer.included[name];
        }
      }
      const { snapshot, reply: pricing } = first.priced;
      const load: AncillaryLoad = {
        loadedAt: now.toISOString(),
        included,
        warnings: answer.warnings ?? [],
        // An option the pricing answer embedded already (only bags or only other services were included) keeps its id.
        optionIds: this.optionIds(included, first.priced.confirmed, first.row.currency, snapshot.minorUnits, {
          included: pricing.included,
          optionIds: snapshot.optionIds,
        }),
      };
      const stored = await this.storedLoad(trx, first.row, "ancillaries", load, now);
      const source: CatalogueSource = {
        included: stored.included,
        optionIds: stored.optionIds,
        loadedAt: new Date(stored.loadedAt),
        warnings: stored.warnings,
      };
      return { row: first.row, catalogue: catalogueOf(first.row, first.priced, source, options.view) };
    });
  }

  /** `403 FEATURE_DISABLED` while the storefront sells no ancillaries (the feature `ancillaries`, on by default). */
  private async checkAncillariesFeature(trx: TenantTransaction): Promise<void> {
    const settings = await this.repository.settings(trx);
    if (!ancillariesEnabled(settings?.features)) {
      throw new AppError("FEATURE_DISABLED", {
        message: "Ancillaries are not enabled for this storefront.",
        details: { feature: "ancillaries" },
      });
    }
  }

  // ---- flights.getFareRules ------------------------------------------------------------------------------------------

  /**
   * The fare rules: those its source answered with the priced offer (OBE-164), else from the pricing answer, an earlier
   * load, or one more Flight Offers Price call.
   */
  async fareRules(pricedOfferId: string): Promise<FareRuleSet> {
    const scope = this.offers.scope();
    const first = await this.tx.run(async (trx) => {
      const row = await this.readable(trx, pricedOfferId, scope, this.clock.now());
      const priced = await this.pricedParts(trx, row);
      const source = fareRulesSourceOf(row, priced);
      return source === undefined
        ? { kind: "load" as const, row, priced }
        : { kind: "ready" as const, row, rules: fareRuleSetOf(row.id, row.currency, source) };
    });
    if (first.kind === "ready") {
      return await this.withoutSupplierWarnings(first.row, first.rules);
    }
    // The answer as the priced offer's source read it (OBE-120: through the engine).
    const answer = await this.reload(first.row, first.priced.offerRows, "flights.getFareRules", {
      include: FARE_RULES_INCLUDE,
      fareRules: true,
    });
    const rules = await this.tx.run(async (trx) => {
      const now = this.clock.now();
      // Keyed by the offer's id in the answer: an Amadeus offer's supplier offer reference.
      const fareRules: Record<string, unknown> = {};
      for (const payload of answer.flightOffers) {
        if (isRecord(payload) && typeof payload["id"] === "string" && payload["fareRules"] !== undefined) {
          fareRules[payload["id"]] = payload["fareRules"];
        }
      }
      const load: FareRulesLoad = {
        loadedAt: now.toISOString(),
        fareRules,
        detailedFareRules: answer.included["detailed-fare-rules"] ?? {},
        warnings: answer.warnings ?? [],
      };
      const stored = await this.storedLoad(trx, first.row, "fareRules", load, now);
      return fareRuleSetOf(first.row.id, first.row.currency, fareRulesFromLoad(first.priced.parts, stored));
    });
    return await this.withoutSupplierWarnings(first.row, rules);
  }

  // ---- For checkout.setAncillaries (OBE-037) -------------------------------------------------------------------------

  /**
   * The ancillary catalogue of a checkout's base priced offer, loaded as flights.getAncillaries loads it (`403
   * FEATURE_DISABLED` in customer scope while the storefront sells no ancillaries), without the reader's access and
   * expiry checks: the checkout applied its own, and a checkout may outlive its base priced offer's `expires_at`. In the
   * console view (`netPrice` included): the checkout never answers it as it is.
   */
  async ancillariesForCheckout(pricedOfferId: string): Promise<AncillaryCatalogue> {
    const { catalogue } = await this.catalogue(
      { scope: this.offers.scope(), view: "console", operation: "checkout.setAncillaries" },
      async (trx) => {
        const row = await this.repository.byId(trx, pricedOfferId);
        if (row === undefined) {
          throw new Error("the priced offer of a checkout is missing");
        }
        return row;
      },
    );
    return catalogue;
  }

  /**
   * The feature check of `ancillariesForCheckout` without the catalogue (`403 FEATURE_DISABLED` in customer scope while
   * the storefront sells no ancillaries): checkout.setAncillaries without selections needs no catalogue, so it never
   * loads one from Amadeus.
   */
  async checkAncillariesForCheckout(): Promise<void> {
    if (this.offers.scope() === "customer") {
      await this.tx.run((trx) => this.checkAncillariesFeature(trx));
    }
  }

  /**
   * Stores the answer of Flight Offers Price for a checkout's base priced offer re-priced with the selected extras as a
   * child priced offer (`parent_priced_offer_id` = the base), in the caller's transaction.
   *
   * The child's amounts are those of the flights only (its `selling_total` is what the checkout pays before its
   * extras, as the base's): per offer the confirmed `grandTotal` minus the answer's `price.additionalServices`. When
   * every offer's flight net is the base's, the base's markups and booking fees are kept, so a rule changed since the
   * base pricing does not move a priced flight; otherwise the flights are priced again as flights.price prices them,
   * with today's rules. The extras get their `ancillary_service` fee lines from the same engine run; the lines are kept
   * in the child's snapshot (`extras`) and answered, never added to the child's amounts. The stored answer keeps the
   * confirmed offers with their `additionalServices`, from which the order is created.
   */
  async storeServicesPricing(trx: TenantTransaction, input: ServicesPricingInput): Promise<ServicesPricing> {
    const tenant = this.tenants.require();
    const base = input.base;
    const now = this.clock.now();
    const settings = await this.repository.settings(trx);
    if (settings === undefined) {
      this.logger.warn({ tenantId: tenant.tenantId }, "pricing.settings_missing");
      throw new AppError("TENANT_SUSPENDED", { message: "The storefront of this OTA is not ready yet." });
    }
    const priced = await this.pricedParts(trx, base);
    const { snapshot } = priced;
    const units = snapshot.minorUnits;
    // The answer re-prices the base's offers: the base priced offer's supplier reads it.
    const reader = pricedOfferReaderOf(base.supplier);
    const answer = reader.readPricingReply(input.reply.body);
    const unreadable = (): AppError =>
      new AppError("SUPPLIER_ERROR", { message: "The supplier's pricing answer could not be read." });
    const confirmed = reader.confirmedOffers(
      priced.offerRows.map((row) => ({
        id: row.id,
        supplierOfferRef: row.amadeusOfferId,
        currency: base.currency,
      })),
      answer,
    );
    if (confirmed === undefined) {
      throw unreadable();
    }
    // The flights as the engine prices them: the net without the extras. 2026-12-19 (OBE-192): plus the base's
    // adjustment of each offer by Velexis's price rules, so the fare net is the cost price, as the base's `net` holds it
    // (no post-action point runs here, and no rule is read again).
    const flights = confirmed.map((offer): ConfirmedOffer => {
      const net = flightNetOf(offer, units, reader);
      if (net === undefined) {
        throw unreadable();
      }
      const adjustment = priced.adjustments.get(offer.offerId);
      const cost = adjustment === undefined ? net : new Money(net).plus(adjustment).toFixed(units);
      return { ...offer, parsed: { ...offer.parsed, price: { ...offer.parsed.price, grandTotal: cost } } };
    });
    const fareKept = flights.every((offer) => {
      const before = snapshot.offers.find((entry) => entry.offerId === offer.offerId);
      return before !== undefined && new Money(before.net).equals(offer.parsed.price.grandTotal);
    });
    // No engine call here: the caller sent the request (checkout.setAncillaries, the booking orchestrator).
    const prepared: Omit<PreparedPricing, "query"> = {
      offers: priced.offerRows,
      supplier: base.supplier,
      include: input.include,
      forceClass: base.forceClass,
      // The request asked for the base's `fareRules` (OBE-130: the base's snapshot says it, as the request did).
      fareRules: snapshot.fareRules,
      currency: base.currency,
      minorUnits: units,
      offerTtlMinutes: settings.offerTtlMinutes,
      channel: snapshot.channel,
      customerId: snapshot.customerId,
    };
    const dictionaries = mergeDictionaries(
      offerDictionaries(priced.offerRows),
      amadeusDictionaries(answer.dictionaries),
    );
    const outcome = await this.priceConfirmed(trx, prepared, flights, dictionaries, now, input.extras);
    const extraFeeLines = outcome.fees.feeLines.filter((line) => line.extraRef !== null);
    const offers = fareKept ? snapshot.offers : outcome.offers;
    const feeLines = fareKept
      ? snapshot.feeLines
      : outcome.fees.feeLines.filter((line) => line.extraRef === null);
    const total = (values: readonly string[]): MoneyValue =>
      values.reduce((sum, value) => sum.plus(value), new Money(0));
    const net = total(offers.map((offer) => offer.net));
    const markup = total(offers.map((offer) => offer.markup));
    const fee = total(feeLines.map((line) => line.amount));
    const selling = net.plus(markup).plus(fee);
    const id = this.ids.newId("prc");
    const lastTicketingDate = earliestTicketingDate(confirmed);
    const bagsOrServices = input.include.includes("bags") || input.include.includes("other-services");
    const earlier = catalogueSourceOf(base, snapshot, priced.reply.included);
    const childSnapshot: PricingSnapshotV2 & { readonly extras: ServicesExtras } = {
      ...storedSnapshotOf({
        searchId: snapshot.searchId,
        customerId: snapshot.customerId,
        channel: snapshot.channel,
        include: [...input.include],
        fareRules: prepared.fareRules,
        forceClass: base.forceClass,
        minorUnits: units,
        resultsTotal: snapshot.resultsTotal,
        offers,
        feeLines,
        // The options the base's catalogue has keep their `anc_` ids.
        optionIds: bagsOrServices
          ? this.optionIds(answer.included, confirmed, base.currency, units, earlier)
          : {},
        loads: {},
      }),
      extras: { extras: input.extras, feeLines: extraFeeLines },
    };
    // OBE-165: the base's source, by its declaration; the child names no debit, so a source paid from a supplier
    // balance is refused here until OBE-180 prices the debit with the extras (see the file header).
    const payment = {
      paidFromSupplierBalance: paidFromSupplierBalance(
        this.engine.capabilitiesOf({ supplier: base.supplier }).ticketing,
      ),
    };
    // OBE-192: the rules the base pinned, which the child copies; read only for a base that a rule adjusted.
    const basePins =
      base.priceAdjustment === null || base.priceAdjustment === undefined
        ? null
        : await this.repository.priceRuleVersions(trx, base.id);
    const values: PricedOfferInsert = {
      id,
      environment: tenant.environment,
      offer_id: base.offerId,
      parent_priced_offer_id: base.id,
      offer_ids: [...base.offerIds],
      include_credit_card_fees: input.include.includes("credit-card-fees"),
      include_bags: input.include.includes("bags"),
      include_other_services: input.include.includes("other-services"),
      include_detailed_fare_rules: input.include.includes("detailed-fare-rules"),
      force_class: base.forceClass,
      amadeus_request: JSON.stringify(redactPayload(input.request)),
      ...NO_EXPECTED_DEBIT,
      // OBE-192: the base's adjustment and pins, which the child's flights keep (see above); none without them.
      price_adjustment: base.priceAdjustment ?? null,
      price_rule_versions: basePins === null ? null : JSON.stringify(basePins),
      response: JSON.stringify({
        ...redactPayload(isRecord(input.reply.body) ? input.reply.body : {}),
        [SNAPSHOT_KEY]: childSnapshot,
      }),
      booking_requirements:
        answer.bookingRequirements === undefined ? null : JSON.stringify(answer.bookingRequirements),
      price_changed: !new Money(snapshot.resultsTotal).plus(fee).equals(selling),
      currency: base.currency,
      net_total: net.toFixed(units),
      taxes_total: outcome.taxes,
      markup_amount: markup.toFixed(units),
      fee_amount: fee.toFixed(units),
      selling_total: selling.toFixed(units),
      markup_rule_id: offers[0]?.markupRuleId ?? null,
      last_ticketing_date: lastTicketingDate,
      expires_at: pricedOfferExpiry(now, settings.offerTtlMinutes, lastTicketingDate),
      created_at: now,
      updated_at: now,
    };
    // The source of the base's offers that the child prices again: their supplier and supply id (OBE-147).
    await this.repository.insert(trx, sourceOfRows(priced.offerRows), values, payment);
    const child = await this.forCheckout(trx, id, input.acceptLanguage);
    if (child === undefined) {
      throw new Error("a stored priced offer is not readable in its own tenant");
    }
    this.logger.info(
      {
        pricedOfferId: id,
        parentPricedOfferId: base.id,
        extras: input.extras.length,
        fareChanged: !fareKept,
      },
      "pricing.services_priced",
    );
    return { priced: child, fareChanged: !fareKept, extraFeeLines };
  }

  // ---- For the checkout (OBE-036) ------------------------------------------------------------------------------------

  /**
   * A stored priced offer as the checkout module reads it, in the caller's transaction: the row, its owner (the
   * snapshot's customer, `null` for a guest), the currency's minor units, and the PricedOffer in customer scope (a
   * checkout never shows net amounts, in console scope either). No access or expiry check: checkout.create applies
   * them, and a checkout stays readable after its priced offer's `expires_at`. `undefined` for an unknown id.
   */
  async forCheckout(
    trx: TenantTransaction,
    pricedOfferId: string,
    acceptLanguage?: string,
  ): Promise<CheckoutPricedOffer | undefined> {
    const row = await this.repository.byId(trx, pricedOfferId);
    if (row === undefined) {
      return undefined;
    }
    const snapshot = snapshotOf(row.response);
    const language = new ReferenceNames(displayLanguage(acceptLanguage));
    // The checkout reads the priced offer in its own transaction for its own use and never answers its `amadeus`
    // members or warnings (checkout.mapper.ts), so no source is looked up here (OBE-150).
    const pricedOffer = (await this.answer(trx, row, "customer", language, this.clock.now())).finish(
      CHECKOUT_READ,
    );
    return { row, owner: snapshot.customerId, minorUnits: snapshot.minorUnits, pricedOffer };
  }

  /**
   * For checkout.complete (OBE-042, contract step 4): prices the Amadeus offers of a stored priced offer again (Flight
   * Offers Price outside any transaction, with `travelers` when the checkout's travellers carry discount data) and
   * stores the confirmed price as a new priced offer, a child of the old one (`parent_priced_offer_id`), priced with
   * the same channel, owner, include flags and today's rules exactly as flights.price prices one. Answers both, as
   * `forCheckout` reads them, and the Amadeus warnings of the call. A fare that is gone is `409 SOLD_OUT`.
   */
  async repriceForCheckout(input: {
    readonly pricedOfferId: string;
    readonly travelers?: readonly AmadeusTraveler[] | undefined;
    readonly bookingId: string;
    readonly acceptLanguage?: string | undefined;
  }): Promise<RepricedOffer> {
    const tenant = this.tenants.require();
    const language = new ReferenceNames(displayLanguage(input.acceptLanguage));
    const first = await this.tx.run(async (trx) => {
      const row = await this.repository.byId(trx, input.pricedOfferId);
      const settings = await this.repository.settings(trx);
      if (row === undefined || settings === undefined) {
        throw new Error("the priced offer of a checkout is missing");
      }
      const priced = await this.pricedParts(trx, row);
      const travelers = input.travelers ?? [];
      const prepared: PreparedPricing = {
        offers: priced.offerRows,
        // The answer re-prices this priced offer's offers: the engine routes the call to its own source.
        supplier: row.supplier,
        // The stored offers as first sent, the travellers when they carry discount data, the snapshot's `fareRules`:
        // the adapter builds the request of before the engine from them.
        query: {
          offers: priced.offerRows.map(priceOfferOf),
          body: {
            ...(travelers.length === 0 ? {} : { travelers: [...travelers] }),
            fareRules: priced.snapshot.fareRules,
          },
          include: priced.snapshot.include,
          forceClass: row.forceClass,
          // OBE-162: when the re-price was asked, before the call (see `prepare`).
          askedAt: this.clock.now(),
          // OBE-192: the currency's minor units, for the price rules (see `prepare`).
          minorUnits: priced.snapshot.minorUnits,
        },
        include: priced.snapshot.include,
        forceClass: row.forceClass,
        fareRules: priced.snapshot.fareRules,
        currency: row.currency,
        minorUnits: priced.snapshot.minorUnits,
        offerTtlMinutes: settings.offerTtlMinutes,
        channel: priced.snapshot.channel,
        customerId: priced.snapshot.customerId,
      };
      return { row, prepared };
    });
    // The source of the priced offer's row; the call log row names the booking, as before the engine.
    const repriced = pricedOf(
      await this.engine.price(
        this.callContext(tenant, "checkout.complete", { bookingId: input.bookingId }),
        { supplier: first.prepared.supplier, supplyId: first.row.supplyId ?? null },
        first.prepared.query,
      ),
    );
    // The answer re-prices this priced offer's offers: its source's adapter read it, warnings included.
    const warnings = repriced.pricedOffer.reply.warnings;
    return await this.tx.run(async (trx) => {
      // Only its id is read here: the checkout answers neither its `amadeus` members nor its warnings (OBE-150).
      const stored = (
        await this.store(trx, tenant, first.prepared, repriced, "customer", language, first.row.id)
      ).finish(CHECKOUT_READ);
      const previous = await this.forCheckout(trx, first.row.id, input.acceptLanguage);
      const current = await this.forCheckout(trx, stored.id, input.acceptLanguage);
      if (previous === undefined || current === undefined) {
        throw new Error("a re-priced offer is not readable in its own tenant");
      }
      this.logger.info(
        { pricedOfferId: current.row.id, parentPricedOfferId: previous.row.id, bookingId: input.bookingId },
        "pricing.repriced",
      );
      return { previous, current, warnings };
    });
  }

  // ---- Shared ------------------------------------------------------------------------------------------------------

  /**
   * The priced offer if the request may read it: its environment, and its owner's customer or console scope (`404`
   * otherwise, another tenant's id included); `410 OFFER_EXPIRED` after `expires_at`.
   */
  private async readable(
    trx: TenantTransaction,
    pricedOfferId: string,
    scope: OfferScope,
    now: Date,
  ): Promise<PricedOfferRow> {
    const tenant = this.tenants.require();
    const row = await this.repository.byId(trx, pricedOfferId);
    const owner = row === undefined ? null : snapshotOf(row.response).customerId;
    if (
      row === undefined ||
      row.environment !== tenant.environment ||
      row.searchEnvironment !== tenant.environment ||
      (owner !== null &&
        scope !== "console" &&
        !(tenant.actor.type === "customer" && tenant.actor.id === owner))
    ) {
      throw new AppError("NOT_FOUND", { message: "No priced offer with this id." });
    }
    if (row.expiresAt.getTime() <= now.getTime()) {
      throw new AppError("OFFER_EXPIRED");
    }
    return row;
  }

  /** The stored answer of a priced offer: its offers' rows, the confirmed offers with their markups. */
  private async pricedParts(trx: TenantTransaction, row: PricedOfferRow): Promise<PricedParts> {
    const snapshot = snapshotOf(row.response);
    const reader = pricedOfferReaderOf(row.supplier);
    const reply = reader.readPricingReply(row.response);
    const found = new Map(
      (await this.offerRows.offersByIds(trx, row.offerIds)).map((offer) => [offer.id, offer]),
    );
    const offerRows = row.offerIds.map((id) => {
      const offer = found.get(id);
      if (offer === undefined) {
        throw new Error("an offer of a stored priced offer is missing");
      }
      return offer;
    });
    const confirmed = reader.confirmedOffers(
      offerRows.map((offer) => ({
        id: offer.id,
        supplierOfferRef: offer.amadeusOfferId,
        currency: row.currency,
      })),
      reply,
    );
    if (confirmed === undefined) {
      throw new Error("a stored priced offer cannot be read");
    }
    const adjustments = offerAdjustmentsOf(row, snapshot, confirmed, reader);
    const parts = confirmed.map((offer): PricedOfferPart => {
      const pricing = snapshot.offers.find((entry) => entry.offerId === offer.offerId);
      if (pricing === undefined) {
        throw new Error("a stored priced offer has no pricing of one of its offers");
      }
      // OBE-192: the amount the mapper folds over the supplier's reading (priced-offers.mapper.ts reads a part's
      // `markup` only to fold it): the markup plus the offer's adjustment of Velexis's price rules, so the answered
      // amounts add up to the selling total; the markup alone for an offer without one.
      const adjustment = adjustments.get(offer.offerId);
      return {
        ...offer,
        markup:
          adjustment === undefined
            ? pricing.markup
            : new Money(pricing.markup).plus(adjustment).toFixed(snapshot.minorUnits),
      };
    });
    return { snapshot, reply, offerRows, confirmed, parts, adjustments };
  }

  /**
   * The PricedOffer of a stored row, as a draft: the priced offer's row and its offers' rows, whose sources the answer
   * is built from after the transaction (OBE-150).
   */
  private async answer(
    trx: TenantTransaction,
    row: PricedOfferRow,
    scope: OfferScope,
    language: ReferenceNames,
    now: Date,
  ): Promise<SupplyDraft<PricedOffer>> {
    const priced = await this.pricedParts(trx, row);
    const { snapshot, reply, offerRows, confirmed } = priced;
    const dictionaries = mergeDictionaries(
      offerDictionaries(offerRows),
      amadeusDictionaries(reply.dictionaries),
    );
    const codes = emptyCodes();
    confirmed.forEach((offer) => addOfferCodes(codes, offer.parsed));
    codes.currencies.add(row.currency);
    const nameSet = await this.searches.names(trx, codes, dictionaries, language);
    const upsellIds = confirmed.some((offer) => offer.parsed.upsellFlightOfferIds.length > 0)
      ? await this.offerRows.searchOfferIds(trx, row.searchId)
      : new Map<string, string>();
    const offersOf = (supply: VelexisSupply): FlightOffer[] =>
      offerRows.map((offerRow, index) => {
        const pricing = snapshot.offers.find(
          (entry) => entry.offerId === offerRow.id,
        ) as OfferPricingSnapshot;
        return toOfferResponse(
          {
            ...offerRow,
            payload: (confirmed[index] as ConfirmedOffer).payload,
            netTotal: pricing.net,
            markupAmount: pricing.markup,
            // OBE-192: the offer's adjustment of Velexis's price rules inside `netTotal`, folded with the markup.
            priceAdjustment: priced.adjustments.get(offerRow.id) ?? null,
            sellingTotal: pricing.selling,
            markupRuleId: pricing.markupRuleId,
            markupRuleName: pricing.markupRuleName,
          },
          {
            scope,
            view: "full",
            now,
            minorUnits: snapshot.minorUnits,
            names: nameSet.names,
            dictionaries,
            offerIds: upsellIds,
            supply,
          },
        );
      });
    const stored: StoredPricedOffer = {
      id: row.id,
      searchId: row.searchId,
      offerIds: row.offerIds,
      currency: row.currency,
      netTotal: row.netTotal,
      markupAmount: row.markupAmount,
      feeAmount: row.feeAmount,
      sellingTotal: row.sellingTotal,
      markupRuleId: row.markupRuleId,
      lastTicketingDate: row.lastTicketingDate,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      snapshot,
      reply,
      supplyId: row.supplyId,
    };
    return {
      rows: [row, ...offerRows],
      finish: (supply) =>
        toPricedOffer(stored, {
          scope,
          velexisSource: supply.isVelexis(row),
          now,
          parts: priced.parts,
          offers: offersOf(supply),
          dictionaries: nameSet.dictionaries,
        }),
    };
  }

  /**
   * One more Price of the priced offer's offers (the stored offers, as first sent) through the engine, outside any
   * transaction, routed to the priced offer's own source: the answer as its adapter read it. A fare that is gone
   * (`sold_out`, `409 SOLD_OUT`) means the priced offer cannot be used any more: `410 OFFER_EXPIRED`, price again; any
   * other outcome answers its error.
   */
  private async reload(
    row: PricedOfferRow,
    offerRows: readonly OfferRow[],
    operation: string,
    options: { readonly include: readonly PricingInclude[]; readonly fareRules: boolean },
  ): Promise<NeutralPricingReply> {
    const tenant = this.tenants.require();
    const result = await this.engine.price(
      this.callContext(tenant, operation, { searchId: row.searchId }),
      { supplier: row.supplier, supplyId: row.supplyId ?? null },
      {
        offers: offerRows.map(priceOfferOf),
        body: { fareRules: options.fareRules },
        include: options.include,
        forceClass: row.forceClass,
      },
    );
    if (result.outcome === "sold_out") {
      throw new AppError("OFFER_EXPIRED", {
        message: "The priced fare is no longer available: price the offer again.",
        cause: result.error,
      });
    }
    return pricedOf(result).pricedOffer.reply;
  }

  /**
   * The extras catalogue of the priced offer's offers (the stored offers, as first sent) through the engine (OBE-130),
   * outside any transaction, routed to the priced offer's own source, which the caller found selling extras: the answer
   * as its adapter read it. A fare that is gone (`sold_out`) is `410 OFFER_EXPIRED`, as for `reload`; any other outcome
   * answers its error.
   */
  private async loadCatalogue(
    row: PricedOfferRow,
    offerRows: readonly OfferRow[],
    operation: string,
    minorUnits: number,
  ): Promise<NeutralPricingReply> {
    const tenant = this.tenants.require();
    const result = await this.engine.extrasCatalogue(
      this.callContext(tenant, operation, { searchId: row.searchId }),
      { supplier: row.supplier, supplyId: row.supplyId ?? null },
      // OBE-192: with the currency's minor units, for the price rules at Price's post-action point.
      { offers: offerRows.map(priceOfferOf), forceClass: row.forceClass, minorUnits },
    );
    if (result.outcome === "sold_out") {
      throw new AppError("OFFER_EXPIRED", {
        message: "The priced fare is no longer available: price the offer again.",
        cause: result.error,
      });
    }
    return pricedOf(result).pricedOffer.reply;
  }

  /** The context of an engine call of this request: its ids, and no deadline of its own (see the file header). */
  private callContext(
    tenant: RequestTenant,
    operation: string,
    belongsTo: { readonly searchId: string } | { readonly bookingId: string },
  ): PriceCallContext {
    return {
      tenantId: tenant.tenantId,
      environment: tenant.environment,
      operation,
      requestId: this.tenants.requestId() ?? tenant.requestId,
      ...belongsTo,
      signal: new AbortController().signal,
    };
  }

  /** Stores a load, unless one of its kind is stored already; answers the load that is stored. */
  private async storedLoad<K extends "ancillaries" | "fareRules">(
    trx: TenantTransaction,
    row: PricedOfferRow,
    kind: K,
    load: NonNullable<PricingSnapshot["loads"][K]>,
    now: Date,
  ): Promise<NonNullable<PricingSnapshot["loads"][K]>> {
    if (await this.repository.storeLoad(trx, row.id, kind, JSON.stringify(load), now)) {
      return load;
    }
    // Another request stored its load first: answer that one, so the ids stay those already answered.
    const current = await this.repository.byId(trx, row.id);
    if (current === undefined) {
      // The purge removed it meanwhile: it had expired.
      throw new AppError("OFFER_EXPIRED");
    }
    const earlier = snapshotOf(current.response).loads[kind];
    if (earlier === undefined) {
      throw new Error("a priced offer's load was neither stored nor found");
    }
    return earlier as NonNullable<PricingSnapshot["loads"][K]>;
  }
}

/** A stored priced offer read for an answer. */
interface PricedParts {
  readonly snapshot: PricingSnapshot;
  readonly reply: PricingReply;
  /** The offers' rows, in the order of `offer_ids`. */
  readonly offerRows: readonly OfferRow[];
  readonly confirmed: readonly ConfirmedOffer[];
  readonly parts: readonly PricedOfferPart[];
  /** Each offer's adjustment of Velexis's price rules, by offer id (OBE-192, `offerAdjustmentsOf`); empty without one. */
  readonly adjustments: ReadonlyMap<string, string>;
}

/**
 * What a priced offer stores of Velexis's price rules (OBE-192, tenant migration 0017): the adjustment inside its net
 * total (each adjusted offer's snapshot `net`, the cost price, less the source's own `grandTotal`, summed) and the pins
 * (the distinct rules of its offers in their order, as `[{ id, version }]`); both null when no rule adjusted an offer.
 */
export function priceRuleColumnsOf(
  confirmed: readonly ConfirmedOffer[],
  offers: readonly OfferPricingSnapshot[],
  minorUnits: number,
): { readonly price_adjustment: string | null; readonly price_rule_versions: string | null } {
  let adjustment: MoneyValue | undefined;
  const pins: Array<{ readonly id: string; readonly version: number }> = [];
  for (const offer of confirmed) {
    const { priceRule } = offer;
    const entry = offers.find((candidate) => candidate.offerId === offer.offerId);
    if (priceRule === undefined || entry === undefined) {
      continue;
    }
    adjustment = (adjustment ?? new Money(0)).plus(entry.net).minus(priceRule.sourceGrandTotal);
    const at = priceRule.rule.lastIndexOf("@");
    const pin = {
      id: priceRule.rule.slice("rule:".length, at),
      version: Number(priceRule.rule.slice(at + 1)),
    };
    if (!pins.some((known) => known.id === pin.id && known.version === pin.version)) {
      pins.push(pin);
    }
  }
  return adjustment === undefined
    ? { price_adjustment: null, price_rule_versions: null }
    : { price_adjustment: adjustment.toFixed(minorUnits), price_rule_versions: JSON.stringify(pins) };
}

/**
 * Each offer's adjustment of Velexis's price rules inside its snapshot `net` of a stored priced offer (OBE-192), by
 * offer id: the entry's `net` (the cost price) less the supplier's fare net of its confirmed offer (`flightNetOf`: the
 * reading's `grandTotal` without the extras a child priced offer bought, so the reading's `grandTotal` itself for a
 * priced offer without extras). Empty for a priced offer that stores no adjustment (`price_adjustment` null), which
 * answers as before; an offer whose adjustment is 0 has none.
 */
function offerAdjustmentsOf(
  row: Pick<PricedOfferRow, "priceAdjustment">,
  snapshot: PricingSnapshot,
  confirmed: readonly ConfirmedOffer[],
  reader: Pick<StoredPricedOfferReader, "extraChargesOf">,
): ReadonlyMap<string, string> {
  const adjustments = new Map<string, string>();
  if (row.priceAdjustment === null || row.priceAdjustment === undefined) {
    return adjustments;
  }
  for (const offer of confirmed) {
    const entry = snapshot.offers.find((candidate) => candidate.offerId === offer.offerId);
    const fareNet = flightNetOf(offer, snapshot.minorUnits, reader);
    if (entry === undefined || fareNet === undefined) {
      throw new Error("a stored priced offer has no adjustment of one of its offers");
    }
    const adjustment = new Money(entry.net).minus(fareNet);
    if (!adjustment.isZero()) {
      adjustments.set(offer.offerId, adjustment.toFixed(snapshot.minorUnits));
    }
  }
  return adjustments;
}

/**
 * The engine input of the offers together: net totals summed, the first offer's route, travellers and source, the
 * carriers, cabins and segments of all of them, and the trip type of all their itineraries.
 */
function combinedInput(
  inputs: readonly PricingInput[],
  confirmed: readonly ConfirmedOffer[],
  cityOf: (code: string) => string | null,
): PricingInput {
  const first = inputs[0] as PricingInput;
  if (inputs.length === 1) {
    return first;
  }
  const itineraries = confirmed.flatMap((offer) =>
    offer.parsed.itineraries.map((itinerary) => ({
      origin: itinerary.segments[0]?.departure.iataCode ?? "",
      destination: itinerary.segments.at(-1)?.arrival.iataCode ?? "",
    })),
  );
  return {
    ...first,
    netTotal: inputs
      .reduce((total, input) => total.plus(input.netTotal), new Money(0))
      .toFixed(first.minorUnits),
    validatingCarriers: distinct(inputs.flatMap((input) => input.validatingCarriers)),
    marketingCarriers: distinct(inputs.flatMap((input) => input.marketingCarriers)),
    cabins: distinct(inputs.flatMap((input) => input.cabins)),
    segmentCount: inputs.reduce((total, input) => total + input.segmentCount, 0),
    tripType: tripTypeOf(itineraries, cityOf),
  };
}

/**
 * The catalogue source of a priced offer without a call: the pricing answer when it included both `bags` and
 * `other-services`, else what flights.getAncillaries loaded earlier, else `undefined`.
 */
function catalogueSourceOf(
  row: PricedOfferRow,
  snapshot: PricingSnapshot,
  included: JsonObject,
): CatalogueSource | undefined {
  if (snapshot.include.includes("bags") && snapshot.include.includes("other-services")) {
    return {
      included,
      optionIds: snapshot.optionIds,
      loadedAt: row.createdAt,
      warnings: pricedOfferReaderOf(row.supplier).readPricingReply(row.response).warnings,
    };
  }
  const load = snapshot.loads.ancillaries;
  return load === undefined
    ? undefined
    : {
        included: load.included,
        optionIds: load.optionIds,
        loadedAt: new Date(load.loadedAt),
        warnings: load.warnings,
      };
}

/**
 * The sources of the priced offer the checkout reads for its own use (`forCheckout`): it never answers the `amadeus`
 * members or the warnings, so every row is built as before (OBE-150).
 */
const CHECKOUT_READ: VelexisSupply = Object.freeze({ isVelexis: () => false });

/**
 * The catalogue source of a priced offer whose source sells no extras (OBE-130): no option, as of the priced offer's
 * pricing, without warnings.
 */
function noCatalogue(row: PricedOfferRow): CatalogueSource {
  return { included: {}, optionIds: {}, loadedAt: row.createdAt, warnings: [] };
}

function catalogueOf(
  row: PricedOfferRow,
  priced: PricedParts,
  source: CatalogueSource,
  scope: OfferScope,
): AncillaryCatalogue {
  return ancillaryCatalogueOf(source, {
    pricedOfferId: row.id,
    currency: row.currency,
    minorUnits: priced.snapshot.minorUnits,
    scope,
    expiresAt: row.expiresAt,
    offers: priced.confirmed,
  });
}

/**
 * The fare-rule source of a priced offer without a call: the texts of the fare rules its source answered with the
 * priced offer, when its stored reply carries them (OBE-164: whatever the pricing asked, and none when none was
 * stored), else the pricing answer when it asked for detailed fare rules and `fareRules`, else what flights.getFareRules
 * loaded earlier, else `undefined`.
 */
function fareRulesSourceOf(row: PricedOfferRow, priced: PricedParts): FareRulesSource | undefined {
  const { snapshot, reply, parts } = priced;
  const offers = parts.map((part) => ({
    offerId: part.offerId,
    fareRules: isRecord(part.payload) ? part.payload["fareRules"] : undefined,
    parsed: part.parsed,
  }));
  if (reply.fareRuleTexts !== undefined) {
    return {
      offers,
      detailedFareRules: undefined,
      loadedAt: row.createdAt,
      warnings: [],
      fareRuleTexts: reply.fareRuleTexts,
    };
  }
  if (snapshot.include.includes("detailed-fare-rules") && snapshot.fareRules) {
    return {
      offers,
      detailedFareRules: reply.included["detailed-fare-rules"],
      loadedAt: row.createdAt,
      warnings: reply.warnings,
    };
  }
  const load = snapshot.loads.fareRules;
  return load === undefined ? undefined : fareRulesFromLoad(parts, load);
}

function fareRulesFromLoad(parts: readonly PricedOfferPart[], load: FareRulesLoad): FareRulesSource {
  return {
    offers: parts.map((part) => ({
      offerId: part.offerId,
      fareRules: load.fareRules[part.supplierOfferRef],
      parsed: part.parsed,
    })),
    detailedFareRules: load.detailedFareRules,
    loadedAt: new Date(load.loadedAt),
    warnings: load.warnings,
  };
}

/** The amounts `priced_offers.net_total` (`numeric(12,2)`) holds stay below this. */
const MAX_NET = new Money("1e10");

/**
 * What a confirmed offer charges for the extras of the request, summed by type (`CHECKED_BAGS`, `SEATS`, …), as the
 * priced-offer reader of its supplier reads them (`extraChargesOf`; for Amadeus its `price.additionalServices`). Since
 * OBE-141 the reader reads the payload (its block's note of 2026-12-02): this function sums. A reader that reads no
 * charges gives none.
 */
export function additionalServiceAmounts(
  payload: unknown,
  reader: Pick<StoredPricedOfferReader, "extraChargesOf">,
): Map<string, MoneyValue> {
  const amounts = new Map<string, MoneyValue>();
  for (const { type, amount } of reader.extraChargesOf?.(payload) ?? []) {
    amounts.set(type, (amounts.get(type) ?? new Money(0)).plus(amount));
  }
  return amounts;
}

/**
 * The net total of a confirmed offer's flights: `grandTotal` (which includes the extras of the request) minus what it
 * charges for them (`additionalServiceAmounts`, read by `reader`, the priced-offer reader of the offer's supplier), in
 * the currency's minor units; `undefined` when negative, finer or too large to store.
 */
export function flightNetOf(
  offer: { readonly payload: unknown; readonly parsed: ParsedOffer },
  minorUnits: number,
  reader: Pick<StoredPricedOfferReader, "extraChargesOf">,
): string | undefined {
  const extras = [...additionalServiceAmounts(offer.payload, reader).values()].reduce(
    (sum, amount) => sum.plus(amount),
    new Money(0),
  );
  const net = new Money(offer.parsed.price.grandTotal).minus(extras);
  return net.isNegative() || net.decimalPlaces() > minorUnits || net.gte(MAX_NET)
    ? undefined
    : net.toFixed(minorUnits);
}
