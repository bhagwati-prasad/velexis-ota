// The price rules (OBE-192; multi-supplier plan §3, A15 and A20, §4.3 and §4.7, plan key E8-06; ADR-0030 items 13 and
// 20; OADR-0019 items 4, 11 and 13 in its Velexis part; OADR-0005 points 4 to 6): the third of the built-in handlers of
// plan §4.3's fixed order, bound at the post-action point of Search and of Price, and of no other point. Only the API's
// engine binds it (src/supply/engine/supply-engine.module.ts), after the carrier rules: Search and Price run in the API
// alone, and the worker's engine binds none.
//
// A Velexis price rule turns the supplier's net price into the OTA's cost price (A15): cost price = net price +
// adjustment. Without a rule with the effect "adjust the price" (`adjust_price`) the handler changes nothing, so the
// golden files of OBE-109 stay equal. It applies Velexis's rules only, to Velexis sources only (an OTA's own rules are
// milestone M8, OBE-207; OADR-0019 question 1 stays open).
//
// - The rules: `VelexisSupplyRulesReader.rules` for the call's tenant and environment (PBE-088), of which those bound
//   to the post-action hook with the effect `adjust_price`, read as the carrier rules read them.
// - The rule an offer takes (the block's note of 2026-11-25, accepted with the go for wave 90 by the lead's reading):
//   the rules that `matchSupplyRules(…, "adjust_price")` answers for the offer's facts (inside their window, every
//   condition matching, by priority, then id), of which the first that applies to the offer is its one rule. Price rules
//   do not stack: no other rule adds to it. A rule whose fixed amount is in a currency other than the offer's does not
//   apply to that offer (OADR-0005 point 6: nothing is converted), and the next matching rule is taken.
// - The facts of an offer are the carrier rules' (`offerRuleCodes`: the validating and marketing carriers, the first
//   itinerary's route and the first departure date) with the source's supply id. No other fact is added at post-action,
//   so a rule whose conditions name cabins, countries, traveller or trip types, content types or channels matches no
//   offer here: a rule is never applied more broadly than written.
// - The amount (`priceAdjustmentOf`): the rule's percentage of the offer's net `price.total` (the fare with its taxes
//   and the supplier's fees, without the additional services that `grandTotal` adds: A20, the fare and not the extras),
//   or its fixed amount, rounded half-up to the minor units of the offer's currency (OADR-0005 point 5), which the
//   pricing request names (`minorUnits` of the query; a rule that applies to an offer whose request names none is a
//   programming error, so the hook fails). An adjustment is floored so that no amount of the offer's price goes below 0
//   (at minus the smallest of `base`, `total` and `grandTotal`, as OADR-0005 point 4 floors the markup at minus the
//   net), so the cost price is never below 0. The handler adds it to `price.base`, `price.total` and
//   `price.grandTotal` of the offer it answers: the taxes and fees (`total − base − fees`) and the extras
//   (`grandTotal − total`) stay the supplier's, and the result stays inside the rows of Search and Price (checks.ts).
//   An adjustment of 0 changes nothing, and the offer names no rule.
// - What it answers: the offers with the adjusted prices, and the rule applied to each offer it changed (`rules`, the
//   text `rule:<id>@<version>`), which the engine answers beside the offer (`priceRule`) and the services store as the
//   adjustment and a priced offer's pins (tenant migration 0017). No rule's content leaves the handler: the rule's id
//   and version reach the stored row alone, and no answer of the API.
// - Ownership (`rule-ownership`): the source's owner is read by `velexisSupplyIdOf` (shared-facts.ts), as the other
//   handlers do. A Velexis rule adjusts the offers of Velexis sources only: the offers of a source of the OTA's own
//   account, of a source without a supply id and of one whose id names no Velexis source are never adjusted. The rules
//   are read before the owner, and no owner is read without a rule to apply. A rule that names no source matches every
//   Velexis source of the tenants it is for, and one that names sources matches a source by its current supply id.
// - On Search (`onSearch`), once per supplier result, and on Price (`onPrice`): for flights.price, the re-price of
//   checkout.complete, flights.upsell (the lead's ruling S14: an upsell runs the hooks of the Price row) and the extras
//   catalogue of checkout.setAncillaries. The two loads of a priced offer (`PRICED_OFFER_LOADS`, flights.getAncillaries
//   and flights.getFareRules) store and answer no fare price and are left as they are: no rule is read for them. The
//   price with selections runs no post-action point (OBE-130), so this handler does not run there; the child priced
//   offer with extras keeps its base's adjustment (shopping/priced-offers.service.ts `storeServicesPricing`).
// - The handler is bound to no money or servicing action: it never moves the expected debit of a source paid from a
//   supplier balance (OBE-165), which its price call computes before the post-action point.
// - A read that fails (the rules or the source's owner) throws, so the hook fails: Search, Price and the upsell fail
//   closed with `503 SERVICE_UNAVAILABLE` and a `supply.hook_failed` event that names the handler, never a rule
//   (OADR-0019 item 14). The handler writes no log line, and nothing here logs a rule's conditions, effect or amounts.
//
// Proposed (lead), made after the owner's go for wave 90 and named in the wave's report, where the owner may change it:
// the file, the class `PriceRules` with its `bindings`, `onSearch` and `onPrice`, the constant `PRICE_RULES`,
// `priceAdjustmentOf`, the rule of another currency skipped for the next one, the facts of the carrier rules and no
// other, the percentage of `price.total`, the floor at minus the smallest amount of the price, an adjustment of 0 that
// names no rule, and the loads left as they are.
// 2026-12-21: accepted with the owner's go for wave 91.
import { Injectable } from "@nestjs/common";
import { Clock } from "../../common/clock";
import { Money, type MoneyValue } from "../../pricing/pricing.types";
import { PlatformCache } from "../../tenancy/platform-cache";
import type {
  DeepReadonly,
  HookBinding,
  HookCall,
  HookPriceRule,
  HookSource,
  PricePostActionInput,
  PricePostActionResult,
  SearchPostActionInput,
  SearchPostActionResult,
} from "../engine/hooks";
import type { NeutralOffer, NeutralPrice } from "../interface";
import { offerRuleCodes, PRICED_OFFER_LOADS } from "./carrier-rules";
import { velexisSupplyIdOf } from "./shared-facts";
import { ruleSkipReason } from "./supplier-selection";
import { matchSupplyRules, supplyRuleFacts } from "./supply-rule-matcher";
import type { SupplyRule } from "./supply-rules.types";
import { VelexisSupplyRulesReader } from "./velexis-rules.reader";

/** The handler's name, for the engine's log (`supply.hook_failed`). */
export const PRICE_RULES = "price rules";

/** The decimal places of `amount` as the supplier wrote it. */
const placesOf = (amount: string): number => new Money(amount).decimalPlaces();

/**
 * The adjustment `rule` makes to an offer's net `price` (see the file header): its percentage of `price.total`, or its
 * fixed amount when it is in the price's currency, rounded half-up to `minorUnits` and floored at minus the smallest
 * amount of the price; `undefined` when the rule does not apply to the offer (not `adjust_price`, or a fixed amount in
 * another currency).
 */
export function priceAdjustmentOf(
  rule: Pick<SupplyRule, "effect">,
  price: DeepReadonly<NeutralPrice>,
  minorUnits: number,
): MoneyValue | undefined {
  const { effect } = rule;
  if (effect.kind !== "adjust_price") {
    return undefined;
  }
  let adjustment: MoneyValue;
  if (effect.percentage !== null) {
    adjustment = new Money(price.total).times(effect.percentage).dividedBy(100);
  } else if (effect.amount.currency === price.currency) {
    adjustment = new Money(effect.amount.amount);
  } else {
    return undefined;
  }
  const rounded = adjustment.toDecimalPlaces(minorUnits, Money.ROUND_HALF_UP);
  const floor = Money.min(price.base, price.total, price.grandTotal).negated();
  return rounded.lessThan(floor) ? floor : rounded;
}

/** `price` with `adjustment` added to its `base`, `total` and `grandTotal`, each keeping the supplier's precision. */
function adjustedPrice(
  price: DeepReadonly<NeutralPrice>,
  adjustment: MoneyValue,
  minorUnits: number,
): DeepReadonly<NeutralPrice> {
  const plus = (amount: string): string =>
    new Money(amount).plus(adjustment).toFixed(Math.max(minorUnits, placesOf(amount)));
  return { ...price, base: plus(price.base), total: plus(price.total), grandTotal: plus(price.grandTotal) };
}

@Injectable()
export class PriceRules {
  /** The bindings of the handler: the post-action points of Search and of Price. */
  readonly bindings: readonly HookBinding[];

  constructor(
    private readonly reader: VelexisSupplyRulesReader,
    private readonly cache: PlatformCache,
    private readonly clock: Clock,
  ) {
    this.bindings = Object.freeze([
      Object.freeze({
        name: PRICE_RULES,
        hook: "post-action",
        action: "search",
        run: (input: SearchPostActionInput) => this.onSearch(input),
      }),
      Object.freeze({
        name: PRICE_RULES,
        hook: "post-action",
        action: "price",
        run: (input: PricePostActionInput) => this.onPrice(input),
      }),
    ]);
  }

  /**
   * Search: the source's offers in their order, each a rule adjusts with its adjusted price, and the rule applied to
   * each; nothing when no rule adjusts one. A read that fails throws (see the file header).
   */
  async onSearch(input: SearchPostActionInput): Promise<SearchPostActionResult> {
    return await this.adjusted(input.call, input.source, input.offers, {
      currency: input.query.currency,
      minorUnits: input.query.minorUnits,
    });
  }

  /**
   * Price: the confirmed offers in their order, each a rule adjusts with its adjusted price, and the rule applied to
   * each; nothing when no rule adjusts one, and nothing for a load of a priced offer (`PRICED_OFFER_LOADS`). A read
   * that fails throws (see the file header).
   */
  async onPrice(input: PricePostActionInput): Promise<PricePostActionResult> {
    if (PRICED_OFFER_LOADS.has(input.call.operation)) {
      return undefined;
    }
    const currencies = new Set(input.query.offers.map((offer) => offer.currency));
    return await this.adjusted(input.call, input.source, input.offers, {
      currency: currencies.size === 1 ? [...currencies][0] : undefined,
      minorUnits: input.query.minorUnits,
    });
  }

  /**
   * The offers with the adjustments of the rules that apply to them and the rules applied, or `undefined` when none is
   * adjusted: no offer, no rule to apply, a source that is not Velexis's, or no rule that changes a price.
   */
  private async adjusted(
    call: HookCall,
    source: HookSource,
    offers: readonly DeepReadonly<NeutralOffer>[],
    request: { readonly currency: string | undefined; readonly minorUnits: number | undefined },
  ): Promise<
    | {
        readonly offers: readonly DeepReadonly<NeutralOffer>[];
        readonly rules: readonly HookPriceRule[];
      }
    | undefined
  > {
    if (offers.length === 0) {
      return undefined;
    }
    const { rules } = await this.reader.rules(call.tenantId, call.environment);
    const adjusting = rules.filter(
      (rule) => rule.hook === "post-action" && rule.effect.kind === "adjust_price",
    );
    if (adjusting.length === 0) {
      return undefined;
    }
    const supplyId = await velexisSupplyIdOf(this.cache, source, call.environment);
    if (supplyId === undefined) {
      return undefined;
    }
    const at = this.clock.now();
    const applied: HookPriceRule[] = [];
    const result = offers.map((offer) => {
      // An offer in another currency than the request's is not priced by it (the merge drops it): left as it is.
      if (offer.price.currency !== request.currency) {
        return offer;
      }
      const matched = matchSupplyRules(
        adjusting,
        supplyRuleFacts({ at, supplyId, ...offerRuleCodes(offer) }),
        "adjust_price",
      );
      for (const rule of matched) {
        const { minorUnits } = request;
        if (minorUnits === undefined) {
          throw new Error("The price rules need the minor units of the request's currency");
        }
        const adjustment = priceAdjustmentOf(rule, offer.price, minorUnits);
        if (adjustment === undefined) {
          continue; // A fixed amount in another currency: the next matching rule (see the file header).
        }
        if (adjustment.isZero()) {
          return offer;
        }
        // An offer is named once by its reference, as the engine keeps the rules (a reference twice in one answer is
        // the same offer twice, which the search stores once).
        if (!applied.some(({ supplierOfferRef }) => supplierOfferRef === offer.supplierOfferRef)) {
          applied.push({ supplierOfferRef: offer.supplierOfferRef, rule: ruleSkipReason(rule) });
        }
        return { ...offer, price: adjustedPrice(offer.price, adjustment, minorUnits) };
      }
      return offer;
    });
    return applied.length === 0 ? undefined : { offers: result, rules: applied };
  }
}
