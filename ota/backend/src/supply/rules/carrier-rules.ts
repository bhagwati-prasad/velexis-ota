// The carrier rules (OBE-191; multi-supplier plan §3, A9, §4.3 and §4.11, plan key E8-05; ADR-0030 items 13 and 20;
// OADR-0019 items 4, 11 and 13 in its Velexis part): the second of the built-in handlers of plan §4.3's fixed order,
// bound at the post-action point of Search and of Price, and of no other point. Only the API's engine binds it
// (src/supply/engine/supply-engine.module.ts), after the supplier selection: Search and Price run in the API alone, and
// the worker's engine binds none.
//
// Every carrier is on until a rule blocks it: without a rule with the effect "block a carrier" (`block_carrier`) the
// handler changes nothing, so the golden files of OBE-109 stay equal. It applies Velexis's rules only: before the
// launch only Velexis's rules exist, and an OTA's own rules are milestone M8 (OBE-207).
//
// - The rules: `VelexisSupplyRulesReader.rules` for the call's tenant and environment (PBE-088), of which those bound
//   to the post-action hook with the effect `block_carrier`. The reader skips a refused rule (logged by its id and the
//   parser's reason), and the platform's read keeps only the rules that are on, of the environment, and for every OTA
//   or for this one. The parser refuses `block_carrier` without the condition `carriers` (OBE-189), so every applied
//   rule names at least one carrier.
// - The facts of an offer (`offerRuleCodes`), read from the neutral offer the hook gets: its carriers as the markup
//   rules compare them (`offerFacts` of pricing/rule-matcher.ts: the validating airlines and the marketing carrier of
//   every segment of every itinerary; the matcher's "any of", so one of them is enough), its route (the first
//   itinerary's first departure airport and last arrival airport, as the offer's stored `origin_iata` and
//   `destination_iata`), and its first departure date (the matcher's travel date, also counted in days before
//   departure). With the source's supply id these are the facts of the condition lists `carriers`, `origins` and
//   `destinations` and of `supplyIds`, `travelDateFrom`, `travelDateTo`, `minDaysBeforeDeparture` and
//   `maxDaysBeforeDeparture`. No other condition list has a fact at this point (cabins, countries, traveller types,
//   trip types, content types, channels), so a rule with one of them matches no offer here: a rule is never applied
//   more broadly than written.
// - Ownership (`rule-ownership`): the source's owner is read by `velexisSupplyIdOf` (shared-facts.ts), the function the
//   supplier selection calls too, so both handlers answer the same for the same supply id. A Velexis rule applies to
//   Velexis sources only: the offers of a source of the OTA's own account, of a source without a supply id and of one
//   whose id names no Velexis source are never touched. The rules are read before the owner, and no owner is read
//   without a rule to apply. A rule that names sources matches a source by its current supply id, as the reader writes
//   a rule's sources.
// - On Search (`onSearch`), once per supplier result: each offer that a matching rule blocks is dropped. It is not
//   stored and counts as dropped for its source (the engine's `dropped`, the `offers_dropped` of the search's
//   `flight_search_sources` row); a source whose every offer is dropped answers `empty`.
// - On Price (`onPrice`): when a matching rule blocks one of the confirmed offers, the action answers `refused` with
//   `409 SOLD_OUT`, an error that flights.price lists today, and nothing is stored as priced. So a carrier blocked
//   after the search is not sold: the point also runs for flights.upsell, the extras catalogue of
//   checkout.setAncillaries and the re-price of checkout.complete, which list `409 SOLD_OUT` too (a re-price refused so
//   voids the payment's authorisation, as a fare gone does). The two loads of a priced offer that run the point and
//   list no `409` (flights.getAncillaries and flights.getFareRules, `PRICED_OFFER_LOADS`) sell nothing and are left as
//   they are: no rule is read for them. The price with selections (checkout.setAncillaries, and checkout.complete with
//   extras) runs no post-action point (OBE-130), so this handler does not run there.
// - The handler changes no flight, price or traveller, and the refusal names no rule, carrier or condition. It is bound
//   to no money or servicing action: a booking of a blocked carrier is still ticketed and serviced.
// - A read that fails (the rules or the source's owner) throws, so the hook fails: Search and Price fail closed with
//   `503 SERVICE_UNAVAILABLE` and a `supply.hook_failed` event for each point that failed (on Search, each source's),
//   which names the handler, never a rule (`hook-failure-fails-closed`, OADR-0019 item 14). The handler writes no log
//   line, and nothing here logs a rule's conditions or effect.
//
// Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it:
// the file, the class `CarrierRules` with its `bindings`, `onSearch` and `onPrice`, the constant `CARRIER_RULES`,
// `offerRuleCodes` and the facts it reads (the validating and marketing carriers, the first itinerary's route, the
// first departure date, no other list), a whole priced offer refused when one of its offers is blocked, and the loads
// of a priced offer left unrefused (`PRICED_OFFER_LOADS`). 2026-12-03: accepted with the owner's go for wave 81.
import { Injectable } from "@nestjs/common";
import { AppError } from "@velexis/errors";
import { Clock } from "../../common/clock";
import { PlatformCache } from "../../tenancy/platform-cache";
import type {
  DeepReadonly,
  HookBinding,
  HookCall,
  HookSource,
  PricePostActionInput,
  PricePostActionResult,
  SearchPostActionInput,
  SearchPostActionResult,
} from "../engine/hooks";
import type { NeutralOffer } from "../interface";
import { calendarDate, velexisSupplyIdOf } from "./shared-facts";
import { matchSupplyRules, supplyRuleFacts } from "./supply-rule-matcher";
import type { SupplyRuleFactsInput } from "./supply-rules.types";
import { VelexisSupplyRulesReader } from "./velexis-rules.reader";

/** The handler's name, for the engine's log (`supply.hook_failed`). */
export const CARRIER_RULES = "carrier rules";

/**
 * The operations that run Price's post-action point to load a priced offer and list no `409 SOLD_OUT`: they sell
 * nothing, and the handler leaves them as they are (see the file header).
 */
export const PRICED_OFFER_LOADS: ReadonlySet<string> = Object.freeze(
  new Set(["flights.getAncillaries", "flights.getFareRules"]),
);

/**
 * The facts of an offer that the rules match at post-action (see the file header): its validating and marketing
 * carriers, the first itinerary's first departure and last arrival airports, and its first departure date.
 */
export function offerRuleCodes(
  offer: DeepReadonly<NeutralOffer>,
): Pick<SupplyRuleFactsInput, "codes" | "departureDate"> {
  const outbound = offer.itineraries[0]?.segments ?? [];
  const first = outbound[0];
  const last = outbound.at(-1);
  const marketing = offer.itineraries.flatMap((itinerary) =>
    itinerary.segments.map((segment) => segment.carrierCode),
  );
  return {
    codes: {
      origins: [first?.departure.iataCode ?? null],
      destinations: [last?.arrival.iataCode ?? null],
      carriers: [...offer.validatingAirlineCodes, ...marketing],
    },
    departureDate: calendarDate(first?.departure.at.slice(0, 10)),
  };
}

@Injectable()
export class CarrierRules {
  /** The bindings of the handler: the post-action points of Search and of Price. */
  readonly bindings: readonly HookBinding[];

  constructor(
    private readonly reader: VelexisSupplyRulesReader,
    private readonly cache: PlatformCache,
    private readonly clock: Clock,
  ) {
    this.bindings = Object.freeze([
      Object.freeze({
        name: CARRIER_RULES,
        hook: "post-action",
        action: "search",
        run: (input: SearchPostActionInput) => this.onSearch(input),
      }),
      Object.freeze({
        name: CARRIER_RULES,
        hook: "post-action",
        action: "price",
        run: (input: PricePostActionInput) => this.onPrice(input),
      }),
    ]);
  }

  /**
   * Search: the source's offers without those a rule blocks, in their order (the same objects); nothing when no rule
   * blocks one. A read that fails throws (see the file header).
   */
  async onSearch(input: SearchPostActionInput): Promise<SearchPostActionResult> {
    const blocked = await this.blocked(input.call, input.source, input.offers);
    if (blocked === undefined) {
      return undefined;
    }
    return { offers: input.offers.filter((_, index) => !blocked[index]) };
  }

  /**
   * Price: `409 SOLD_OUT` when a rule blocks one of the confirmed offers; nothing otherwise, and nothing for a load of
   * a priced offer (`PRICED_OFFER_LOADS`). A read that fails throws (see the file header).
   */
  async onPrice(input: PricePostActionInput): Promise<PricePostActionResult> {
    if (PRICED_OFFER_LOADS.has(input.call.operation)) {
      return undefined;
    }
    const blocked = await this.blocked(input.call, input.source, input.offers);
    return blocked === undefined ? undefined : { refuse: new AppError("SOLD_OUT") };
  }

  /**
   * For each offer whether a matching rule blocks it, or `undefined` when none is blocked: no offer, no rule to apply,
   * or a source that is not Velexis's.
   */
  private async blocked(
    call: HookCall,
    source: HookSource,
    offers: readonly DeepReadonly<NeutralOffer>[],
  ): Promise<readonly boolean[] | undefined> {
    if (offers.length === 0) {
      return undefined;
    }
    const { rules } = await this.reader.rules(call.tenantId, call.environment);
    const blocking = rules.filter(
      (rule) => rule.hook === "post-action" && rule.effect.kind === "block_carrier",
    );
    if (blocking.length === 0) {
      return undefined;
    }
    const supplyId = await velexisSupplyIdOf(this.cache, source, call.environment);
    if (supplyId === undefined) {
      return undefined;
    }
    const at = this.clock.now();
    const blocked = offers.map(
      (offer) =>
        matchSupplyRules(
          blocking,
          supplyRuleFacts({ at, supplyId, ...offerRuleCodes(offer) }),
          "block_carrier",
        ).length > 0,
    );
    return blocked.includes(true) ? blocked : undefined;
  }
}
