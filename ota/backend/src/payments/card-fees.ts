// The credit-card fee of a checkout payment (ota/docs/flows/checkout-stripe.md §2 step 4, OADR-0005 point 7; OBE-038):
// the Amadeus credit-card fee of the card's brand for the offers being bought, plus the OTA's own `payment_card` fee
// rules on the amount charged before the fee (`offer + ancillaries`). The sum is the checkout's `fees_amount`
// (`totals.cardFee`) and the payment's `card_fee_amount`, both in the checkout currency and its minor units.
//
// The Amadeus fee comes from the priced offer when its pricing answer has a `credit-card-fees` entry of that brand for
// every offer (flights.price with card hints); otherwise Flight Offers Price is called once more with the priced
// offer's confirmed Amadeus offers, `include=credit-card-fees` and `data.payments = [{brand, binNumber,
// flightOfferIds}]` (`quote`, outside any transaction), and the brand's fees of the answer are summed. A brand the
// answer lists no fee for costs nothing. An answer whose offers have another grand total than the priced ones means the
// fare moved: `409 PRICE_CHANGED`, and nothing is changed (checkout.complete re-prices, OBE-042). An answer in another
// currency cannot be used (`502 SUPPLIER_ERROR`).
//
// The `payment_card` rules are matched with the facts of the priced offer's offers together, exactly as the priced
// offer's own `booking_service` fees were (the shopping context's engine input, OADR-0005 point 2), with the card
// brand of the hint. Pure functions apart from `CardFees`, which loads the rules and the airports' countries in the
// caller's transaction and calls Amadeus between transactions; money is decimal.js, never a JavaScript number.
//
// 2026-12-01 (OBE-131; multi-supplier plan §4.1 and §4.2, plan key E3-08; ADR-0030 items 1 and 4, OADR-0019 items 2
// and 9): the supplier's card-fee quote is a capability (supply/interface/capabilities.ts, the row `cardFeeQuote`) and
// goes through the ingestion engine (supply/engine/, "The card-fee quote through the engine"); this file imports
// nothing from supply/adapters/.
//   - `quote` asks the capability of the priced offer's source first (`SupplyEngine.capabilitiesOf`, routed by the
//     priced offer's row: a row without a known source is refused there, `unknown-source-refused`). It never tests a
//     supplier's name.
//   - Without the capability the step is skipped: no adapter call, no `supplier_requests` row, and a supplier fee of
//     zero (`amadeusFee` "0" in the currency's minor units, `source` `skipped`); the OTA's own `payment_card` fee lines
//     apply as before. A fee that the priced offer holds is not used for such a source either.
//   - With it, a fee that the priced offer holds is taken as before (`pricedOfferCardFee` sums `creditCardFees`, which
//     the priced offer's answer gives through the priced-offer reader of its source, OBE-119); otherwise the engine's
//     card-fee quote (`SupplyEngine.quoteCardFee`) goes to the source of the priced offer's row, with the plan's
//     neutral query (the confirmed offers as the stored answer holds them, each with its priced grand total, the card
//     hint, the currency and its minor units, the forced class). Its outcome other than `priced` answers its error,
//     which is today's: `409 PRICE_CHANGED` (`fare_changed`) for a fare that moved, `502 SUPPLIER_ERROR` for a fee that
//     cannot be read, and the client's own error of a failed call. For Amadeus the request (`cardFeeRequest`, moved
//     with `quotedCardFee` and `changedFares` into supply/adapters/amadeus/card-fee-request.ts), the call and the answers
//     are those of before.
// Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it:
// the capability asked before the fee that the priced offer holds, the value `skipped` of `CardFeeQuote.source`, the
// plan's member `query` (in place of the Amadeus request and the Amadeus offer ids and grand totals), and the call's
// context (the search's id, a signal that nothing aborts). 2026-12-02: accepted with the owner's go for wave 79.
import { Injectable } from "@nestjs/common";
import type { components } from "@velexis/api-types";
import { priceOffer } from "../pricing/pricing-engine";
import {
  Money,
  PricingInputError,
  type FeeLine,
  type PricingChannel,
  type PricingInput,
} from "../pricing/pricing.types";
import { RulesRepository } from "../pricing/rules.repository";
import {
  netTotalOf,
  offerColumns,
  pricingInputOf,
  tripTypeOf,
  type ParsedOffer,
} from "../shopping/offers.mapper";
import { snapshotOf } from "../shopping/priced-offers.mapper";
import type { CheckoutPricedOffer } from "../shopping/priced-offers.service";
import { SupplyEngine } from "../supply/engine";
import type { CardFeeQuery, SupplyCallContext } from "../supply/interface";
import { offerReaderOf, pricedOfferReaderOf } from "../supply/readers";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import type { GatewayContext } from "./payment-gateway";
import { PaymentsRepository } from "./payments.repository";

type CreditCardFee = components["schemas"]["CreditCardFee"];
type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const distinct = <T>(values: Iterable<T>): T[] => [...new Set(values)];

/** The card hint a fee is quoted for (PaymentCardHint). */
export interface CardHint {
  /** Amadeus PaymentBrand (`VISA`). */
  readonly brand: string;
  /** The first six digits, or `undefined`. */
  readonly bin?: string | undefined;
}

/** A quoted card fee. */
export interface CardFeeQuote {
  readonly brand: string;
  readonly bin: string | null;
  /**
   * The Amadeus credit-card fee of the brand for the offers, in the checkout currency: the supplier's fee, zero when the
   * source declares no card-fee quote (OBE-131).
   */
  readonly amadeusFee: string;
  /** The OTA's `payment_card` fee lines. */
  readonly feeLines: readonly FeeLine[];
  /** `amadeusFee + Σ feeLines`: `totals.cardFee`. */
  readonly total: string;
  /**
   * Where the Amadeus fee came from: the priced offer, the source's quote through the engine, or nowhere, the step
   * being skipped for a source that declares no card-fee quote (OBE-131).
   */
  readonly source: "priced_offer" | "amadeus" | "skipped";
}

/** Everything a quote needs, prepared in a transaction (`CardFees.prepare`). */
export interface CardFeePlan {
  /**
   * The supplier of the priced offer: its priced-offer reader reads the quote's answer, which prices that priced
   * offer's offers (OBE-119). Proposed (lead), made after the owner's go for wave 74 and named in the wave's report,
   * where the owner may change it: this member. 2026-11-29: accepted with the owner's go for wave 75 ("keep the
   * proposals").
   */
  readonly supplier: string;
  readonly hint: CardHint;
  readonly currency: string;
  readonly minorUnits: number;
  /** The `payment_card` fees of the rules on `baseAmount`. */
  readonly feeLines: readonly FeeLine[];
  /** The Amadeus fee from the priced offer, when it has one for every offer. */
  readonly pricedOfferFee: string | undefined;
  /**
   * What the source's card-fee quote asks (OBE-131): the priced offer's confirmed offers as its stored answer holds
   * them, in its order, each with its priced `price.grandTotal`, the hint, the currency and its minor units, and the
   * forced class.
   */
  readonly query: CardFeeQuery;
  /** The search the priced offer belongs to (the `supplier_requests` link). */
  readonly searchId: string;
}

// ---- The Amadeus fee ---------------------------------------------------------------------------------------------

/**
 * The Amadeus fee of `brand` from a priced offer's `creditCardFees`: the sum over `offerIds` when every one of them
 * has an entry of the brand in `currency`, else `undefined` (the fee has to be quoted).
 */
export function pricedOfferCardFee(
  fees: readonly CreditCardFee[],
  brand: string,
  offerIds: readonly string[],
  currency: string,
  minorUnits: number,
): string | undefined {
  let total = new Money(0);
  for (const offerId of offerIds) {
    const fee = fees.find((entry) => entry.offerId === offerId && entry.brand === brand);
    if (fee === undefined || fee.amount.currency !== currency) {
      return undefined;
    }
    total = total.plus(fee.amount.amount);
  }
  return offerIds.length === 0 ? undefined : total.toFixed(minorUnits);
}

// ---- The OTA's payment_card fees ---------------------------------------------------------------------------------

/**
 * The engine input of the priced offer's offers together, as the shopping context prices a priced offer's fees: one
 * offer's own facts, or for several the net totals summed, the first offer's route, travellers and source, the
 * carriers, cabins and segments of all of them and the trip type of all their itineraries. `undefined` for an offer
 * the engine cannot price.
 */
export function pricingInputOfOffers(
  offers: readonly ParsedOffer[],
  context: {
    readonly at: Date;
    readonly minorUnits: number;
    readonly channel: PricingChannel;
    readonly countryOf: (code: string) => string | null;
    readonly cityOf: (code: string) => string | null;
  },
): PricingInput | undefined {
  const inputs: PricingInput[] = [];
  for (const offer of offers) {
    const netTotal = netTotalOf(offer, context.minorUnits);
    if (netTotal === undefined) {
      return undefined;
    }
    inputs.push(
      pricingInputOf(offer, offerColumns(offer, context.cityOf), {
        at: context.at,
        minorUnits: context.minorUnits,
        netTotal,
        channel: context.channel,
        countryOf: context.countryOf,
      }),
    );
  }
  const first = inputs[0];
  if (first === undefined || inputs.length === 1) {
    return first;
  }
  const itineraries = offers.flatMap((offer) =>
    offer.itineraries.map((itinerary) => ({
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
    tripType: tripTypeOf(itineraries, context.cityOf),
  };
}

/** `amadeusFee + Σ lines`, with the currency's minor units. */
export function cardFeeTotal(amadeusFee: string, lines: readonly FeeLine[], minorUnits: number): string {
  return lines.reduce((total, line) => total.plus(line.amount), new Money(amadeusFee)).toFixed(minorUnits);
}

@Injectable()
export class CardFees {
  constructor(
    private readonly engine: SupplyEngine,
    private readonly rules: RulesRepository,
    private readonly repository: PaymentsRepository,
  ) {}

  /**
   * Step 1, in the caller's transaction: the `payment_card` fee lines of the rules for the hint's brand on
   * `baseAmount`, the Amadeus fee when the priced offer has it, and what quotes it otherwise (since OBE-131 the neutral
   * query of the source's card-fee quote, `query`, in place of the Amadeus request). The reader of the priced offer's
   * supplier reads its offers; a supplier without a reader is an internal error (OBE-118). Since OBE-119 its
   * priced-offer reader reads the stored answer too, and the plan names the supplier for the quote's answer (since
   * OBE-131 the source that the engine routes the quote to, which reads its own answer).
   */
  async prepare(
    trx: TenantTransaction,
    priced: CheckoutPricedOffer,
    hint: CardHint,
    baseAmount: string,
    now: Date,
  ): Promise<CardFeePlan> {
    const { row, pricedOffer, minorUnits } = priced;
    const reader = offerReaderOf(row.supplier);
    const snapshot = snapshotOf(row.response);
    const reply = pricedOfferReaderOf(row.supplier).readPricingReply(row.response);
    const parsed: ParsedOffer[] = [];
    for (const payload of reply.flightOffers) {
      const offer = reader.readOffer(payload);
      if (offer === undefined) {
        throw new Error("a stored priced offer has an offer that cannot be read");
      }
      parsed.push(offer);
    }
    const dictionaries = isRecord(reply.dictionaries) ? reply.dictionaries : {};
    const locations = isRecord(dictionaries["locations"]) ? dictionaries["locations"] : {};
    const cityOf = (code: string): string | null => {
      const location = locations[code];
      return isRecord(location) ? (text(location["cityCode"]) ?? null) : null;
    };
    const codes = distinct(
      parsed.flatMap((offer) =>
        offer.itineraries.flatMap((itinerary) =>
          itinerary.segments.flatMap((segment) => [segment.departure.iataCode, segment.arrival.iataCode]),
        ),
      ),
    );
    const countries = await this.repository.airportCountries(trx, codes);
    const input = pricingInputOfOffers(parsed, {
      at: now,
      minorUnits,
      channel: snapshot.channel,
      countryOf: (code) => countries.get(code) ?? null,
      cityOf,
    });
    if (input === undefined) {
      throw new Error("a stored priced offer cannot be priced again");
    }
    const active = await this.rules.loadActiveRules(trx);
    let feeLines: readonly FeeLine[];
    try {
      feeLines = priceOffer(input, active.markupRules, active.feeRules, {
        kind: "payment_card",
        cardBrand: hint.brand,
        baseAmount,
      }).feeLines;
    } catch (error) {
      if (error instanceof PricingInputError) {
        throw new Error("the card fee of a stored priced offer cannot be priced", { cause: error });
      }
      throw error;
    }
    return {
      supplier: row.supplier,
      hint,
      currency: row.currency,
      minorUnits,
      feeLines,
      pricedOfferFee: pricedOfferCardFee(
        pricedOffer.creditCardFees,
        hint.brand,
        pricedOffer.offerIds,
        row.currency,
        minorUnits,
      ),
      // Each answered offer verbatim, as before the engine: `parsed` reads `reply.flightOffers` one for one.
      query: {
        offers: parsed.map((offer, index) => ({
          supplierOfferRef: offer.supplierOfferRef,
          payload: reply.flightOffers[index],
          grandTotal: offer.price.grandTotal,
        })),
        card: hint,
        currency: row.currency,
        minorUnits,
        forceClass: row.forceClass,
      },
      searchId: row.searchId,
    };
  }

  /**
   * Step 2, outside any transaction: the quote, with one call of the source's card-fee quote through the engine when the
   * priced offer has no fee of the brand (`operation` is the SDK method it belongs to, for `supplier_requests`); a
   * supplier fee of zero, with no call, for a source that declares no card-fee quote (see the file header).
   */
  async quote(ctx: GatewayContext, plan: CardFeePlan, operation: string): Promise<CardFeeQuote> {
    const done = (amadeusFee: string, source: CardFeeQuote["source"]): CardFeeQuote => ({
      brand: plan.hint.brand,
      bin: plan.hint.bin ?? null,
      amadeusFee,
      feeLines: plan.feeLines,
      total: cardFeeTotal(amadeusFee, plan.feeLines, plan.minorUnits),
      source,
    });
    // The capability of the priced offer's source, never its name (OBE-131): without it the step is skipped.
    if (!this.engine.capabilitiesOf({ supplier: plan.supplier }).cardFeeQuote) {
      return done(new Money(0).toFixed(plan.minorUnits), "skipped");
    }
    if (plan.pricedOfferFee !== undefined) {
      return done(plan.pricedOfferFee, "priced_offer");
    }
    const context: SupplyCallContext = {
      tenantId: ctx.tenantId,
      environment: ctx.environment,
      operation,
      requestId: ctx.requestId,
      searchId: plan.searchId,
      signal: new AbortController().signal,
    };
    // The source of the priced offer's row; each outcome but `priced` carries today's error.
    const answer = await this.engine.quoteCardFee(context, { supplier: plan.supplier }, plan.query);
    if (answer.outcome !== "priced") {
      throw answer.error;
    }
    return done(answer.fee, "amadeus");
  }
}

// ---- What a cancellation keeps of the card fee ------------------------------------------------------------------

/**
 * The part of a payment's card fee a cancellation keeps (lead decision (2) of 2026-10-23, second batch;
 * FIX-W28-CANCEL): `card_fee_amount` less its refundable lines (`payments.card_fee_lines`, checkout/pricing-mode.ts
 * `CardFeeLine`: an OTA `payment_card` fee whose rule was `refundable` when it was quoted), never below 0. The Amadeus
 * credit-card fee is never refundable, whatever its line says; a line that cannot be read, and a payment without lines
 * (written before tenant migration 0004), count as not refundable: the whole fee is kept.
 */
export function keptCardFeeOf(
  payment: { readonly cardFeeAmount: string; readonly cardFeeLines?: unknown },
  minorUnits: number,
): string {
  const fee = new Money(payment.cardFeeAmount);
  let refundable = new Money(0);
  for (const line of Array.isArray(payment.cardFeeLines) ? (payment.cardFeeLines as unknown[]) : []) {
    const amount = isRecord(line) ? text(line["amount"]) : undefined;
    if (
      isRecord(line) &&
      line["source"] === "fee_rule" &&
      line["refundable"] === true &&
      amount !== undefined &&
      /^\d+(?:\.\d+)?$/.test(amount)
    ) {
      refundable = refundable.plus(amount);
    }
  }
  return Money.max(fee.minus(refundable), 0).toFixed(minorUnits);
}
