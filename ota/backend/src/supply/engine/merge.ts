// The merge of a search (OBE-116; multi-supplier plan §4.1 and §4.3, plan key E2-09; ADR-0030 item 13; OADR-0019
// items 3, 8 and 11): a pure function the engine runs at the post-merge point, before the post-merge hooks. Its input
// is each source that answered (`ok` or `empty`), in the registry's order, with its offers in the order of its answer
// (after its post-action hooks), the limit of the merged list and the search's one currency; its output is the kept
// offers and, per source, the offers kept and dropped.
//
//   1. One currency, no conversion: an offer in another currency than the search's is dropped and counted for its
//      source (`otherCurrency`). A source whose declared currencies lack the search's currency is never called: the
//      engine skips it before any call with the reason `currency` (`quotesCurrency`, supply-engine.ts).
//   2. Shares of the limit, equal by default (the half of the plan's assumption A17 that the owner's go for wave 76
//      accepted): the limit is divided among the sources that answered, the remainder to the first of them in the
//      registry's order. A source with fewer offers than its share keeps them all and passes the rest on: the rest of
//      the limit is divided again among the sources that still have offers, in the same way. So the merged list never
//      exceeds the limit, and a source keeps fewer than its share only when it has no more. A source that failed, timed
//      out or was skipped answered nothing and gets no share: its share is the others'.
//   3. The order: inside a source the order of its answer decides which offers it keeps (the first ones); the merged
//      list holds the sources one after the other in the registry's order, as before the merge. The merge adds no
//      order across sources.
//
// With one source the merged list is the source's list cut at the limit: today's cut. The engine's caller gives the
// limit (SearchesService: what the search asks for, bounded as the adapter's request is); without one the merge keeps
// every offer in the search's currency.
//
// The settings (`MergeSettings`) are a typed object of the engine with their defaults in code
// (`DEFAULT_MERGE_SETTINGS`): no table, no API member, no environment variable. OBE-117's removal of duplicates is to
// run before the shares, and OBE-193 puts stored rules behind the settings. 2026-11-30: the settings object with its
// defaults in code (the block's note of 2026-11-25) is accepted with the owner's go for wave 76 (ADR-0030 item 26).
//
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// the file's name; the names `mergeOffers`, `MergeSource`, `MergeTerms`, `MergeResult`, `SourceMerge` (with `kept`,
// `dropped` and `otherCurrency`), `MergeSettings` (with `shares`), `ShareRule` (`"equal"`), `DEFAULT_MERGE_SETTINGS`,
// `equalShares` and `quotesCurrency`; how a short source's rest passes on with three sources or more (divided again
// among the sources that still have offers, the remainder to the first of them); a source that answered with no offer
// in the search's currency counted as a source with no offers; and no limit when the caller gives none. 2026-11-30:
// accepted with the owner's go for wave 77 ("and then start wave 77").
//
// 2026-11-30 (OBE-117; plan §4.1 and §4.3, plan key E2-10; the plan's assumptions A17, its second half, and A18): the
// removal of like-for-like duplicates across sources runs here, between step 1 and step 2: after the currency filter,
// before the shares and the limit, so at post-merge and in the fixed order of plan §4.3 (hooks.ts). It is no hook
// binding.
//   - Like for like (`likeForLikeKey`, a pure function of a neutral offer; A18): the same flights (each segment's
//     marketing carrier and flight number, its airports and its local departure and arrival times, the itineraries as
//     the offer splits them), the same cabin and the same included checked bags (quantity, weight and unit) on each
//     segment for each traveller type, and the same change and refund conditions. The price is not compared. An offer
//     whose change or refund condition is unknown (`null`) has no key: it is like no other offer and always stays.
//   - Only offers of different sources are compared. Among the sources holding offers of one key, one source wins and
//     keeps its offers of that key; the offers of that key of every other source are removed. Two offers of one source
//     are never compared, and offers of two sources are never joined into one.
//   - The winner (`MergeSettings.preferredSource` and `minimumSaving`): the total compared is each source's cheapest
//     offer of the key, `price.grandTotal` of the neutral offer as the merge gets it (the supplier's net total in the
//     search's currency, after the source's post-action hooks; the markup comes later). With a preferred source,
//     named by its supply id (`SupplySource.supplyId`), among the sources of the key, its offers stay unless another
//     source's offer is cheaper than its offer by at least the minimum saving (in the search's currency) and cheaper at
//     all: then the cheapest of the others wins. Otherwise the cheapest offer wins, and a tie keeps the first source
//     in the registry's order. The defaults are no preferred source and a minimum saving of 0, so the cheaper offer
//     wins and a tie keeps the first source.
//   - A removed offer is not stored and counts in its source's `dropped`; its source has one offer fewer for the shares,
//     so the place it would have taken passes on as step 2 says.
// With one source nothing is removed. The settings' defaults, an unknown condition never a duplicate, the total
// compared at post-merge, a losing duplicate not stored (A17's second half) and what like for like compares (A18):
// Proposed (lead); accepted with the owner's go for wave 77 on 2026-11-30 (ADR-0030 item 26). Proposed (lead), made
// after the owner's go for wave 77 and named in the wave's report, where the owner may change it: from the block's note
// of 2026-11-30, the removal inside `mergeOffers`, after the currency filter and before `equalShares`, as no hook
// binding, so that the place of a removed offer passes on; the loser counted in its source's `dropped`; the total
// compared being `price.grandTotal`, the supplier's net total in the search's currency; the preferred source named by
// its supply id and the minimum saving read in the search's currency; and from this task, the names `likeForLikeKey`,
// `removeDuplicates`, `preferredSource` and `minimumSaving` (a decimal string, `"0"` by default), and the export of the
// first two from the engine's index; the carrier compared being the marketing carrier (`carrierCode`), and the
// itineraries kept apart (the same segments split otherwise into itineraries are not like for like); the minimum
// saving compared only against an offer of the preferred source (without one among the key's sources the cheapest
// wins, whatever the minimum saving); each source represented by its cheapest offer of the key, and the winner keeping
// all its offers of the key; the cabin and the bags compared for each traveller type, as values (an unknown cabin or
// allowance equals another unknown one); an offer whose total is no decimal string never a duplicate; and a minimum
// saving that is no decimal string, or is negative, refused as a plain `Error`. 2026-12-01: accepted with the owner's
// go for wave 78.
//
// 2026-12-08 (OBE-193; plan §4.3, plan key E8-07): stored rules set the settings per search. The engine asks its
// optional settings resolver (`SearchSettingsResolver`, supply-engine.ts; the API's is src/supply/rules/
// search-settings.ts) once per search, before the fan-out, and hands the merge what it answers; without a resolver, or
// when no rule applies, the merge keeps the defaults above. Two settings change shape:
//   - `shares` is `"equal"` or the shares a rule sets per source (`RuleShares`: whole percent of the limit, by the
//     source's supply id). The merge applies them over the sources that answered (`ruleShares`): a source with a share
//     first keeps up to its percent of the limit (rounded down); the sources without one divide the rest of the limit
//     equally (the remainder to the first of them in the registry's order); a source with fewer offers than its place
//     keeps them all. Then whatever of the limit is still unused (a short source's place, shares that add up to less
//     than 100 percent, the rounding) passes on as step 2 has it: divided again among the sources that still have
//     offers, the remainder to the first of them. Shares that add up to more than 100 percent are cut in the registry's
//     order, so the merged list never exceeds the limit. Without a limit every offer stays, whatever the shares.
//   - `preferredSource` and `minimumSaving` keep their meaning; a rule sets them (`prefer_source`), and the removal of
//     duplicates applies them before the shares, in the order of plan §4.3.
// The merge never changes a price and adds no source and no order across sources, whatever the settings.
// Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the owner may change it:
// the names `RuleShares` and `ruleShares`; a rule's share as a guaranteed place of its percent of the limit, rounded
// down, with the rest divided equally among the sources without a share; the unused part passed on by step 2's rule
// (a source whose share is 0 percent included); and shares above 100 percent in all cut in the registry's order.
// 2026-12-08: accepted with the owner's go for wave 82.
import { Decimal } from "decimal.js";
import type { NeutralOffer, SearchLimits } from "../interface";
import type { SupplySource } from "../registry/supply-registry";
import type { MergedOffer, RankedOffer } from "./supply-engine";

/**
 * The shares a stored rule sets (OBE-193): a whole percent from 0 to 100 of the limit per source, by the source's supply
 * id. A source that is not named has no share of its own (see the file header).
 */
export interface RuleShares {
  readonly percents: ReadonlyMap<string, number>;
}

/**
 * How the limit is shared among the sources that answered: equal shares (step 2 of the file header), or the shares
 * rules set (OBE-193).
 */
export type ShareRule = "equal" | RuleShares;

/** The settings of the merge (see the file header). */
export interface MergeSettings {
  readonly shares: ShareRule;
  /**
   * The supply id (`sup_…`) of the source whose like-for-like offer stays unless another source's is cheaper by at
   * least `minimumSaving` (OBE-117); `null` for none.
   */
  readonly preferredSource: string | null;
  /** A decimal string in the search's currency, not negative (OBE-117). */
  readonly minimumSaving: string;
}

/** The defaults in code: equal shares, no preferred source and a minimum saving of 0. */
export const DEFAULT_MERGE_SETTINGS: MergeSettings = Object.freeze({
  shares: "equal",
  preferredSource: null,
  minimumSaving: "0",
});

/** An amount the removal of duplicates reads: digits with an optional fraction, never negative, no exponent. */
const AMOUNT = /^[0-9]+(?:\.[0-9]+)?$/;

/** Decimal arithmetic for the amounts compared, wide enough that no total or saving is rounded. */
const Amount = Decimal.clone({ precision: 50 });

/** One source that answered, with its offers in the order of its answer. */
export interface MergeSource {
  readonly source: SupplySource;
  readonly offers: readonly RankedOffer[];
}

/** The limit of the merged list (a whole number, or `Infinity` for none) and the search's one currency. */
export interface MergeTerms {
  readonly limit: number;
  readonly currency: string;
}

/** What the merge kept and dropped of one source's offers. */
export interface SourceMerge {
  readonly source: SupplySource;
  /** Offers in the merged list. */
  readonly kept: number;
  /**
   * Offers left out: in another currency, beyond what the source's share let it keep, or (OBE-117) removed as a
   * like-for-like duplicate of another source's offer.
   */
  readonly dropped: number;
  /** The part of `dropped` in another currency than the search's (no conversion). */
  readonly otherCurrency: number;
}

/** The answer of the merge: the kept offers, and one count per source given, in the order given. */
export interface MergeResult {
  readonly offers: readonly MergedOffer[];
  readonly counts: readonly SourceMerge[];
}

/** True when a source that declares `limits` can quote `currency`. */
export function quotesCurrency(limits: SearchLimits, currency: string): boolean {
  return limits.currencies === "any" || limits.currencies.includes(currency);
}

/**
 * The offers each source keeps under equal shares of `limit` (step 2 of the file header), for sources with
 * `available` offers each, in the registry's order.
 */
export function equalShares(limit: number, available: readonly number[]): number[] {
  const kept = available.map(() => 0);
  const rest = (index: number): number => (available[index] ?? 0) - (kept[index] ?? 0);
  let left = limit;
  for (;;) {
    const open = available.flatMap((_, index) => (rest(index) > 0 ? [index] : []));
    if (left <= 0 || open.length === 0) {
      return kept;
    }
    const share = Math.floor(left / open.length);
    // A source that cannot use a full share keeps all it has; the others share the rest of the limit again.
    const short = open.filter((index) => rest(index) <= share);
    if (short.length > 0) {
      for (const index of short) {
        left -= rest(index);
        kept[index] = available[index] ?? 0;
      }
      continue;
    }
    for (const index of open) {
      kept[index] = (kept[index] ?? 0) + share;
    }
    left -= share * open.length;
    // The remainder goes to the first source in the registry's order (each open source had more than its share).
    const first = open[0] as number;
    const extra = Math.min(left, rest(first));
    kept[first] = (kept[first] ?? 0) + extra;
    left -= extra;
  }
}

/** True for a share a rule may set: a whole percent from 0 to 100. */
const isPercent = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;

/**
 * The offers each source keeps under the shares rules set (OBE-193; see the file header), for sources with `available`
 * offers each and the share `percents` of each (`undefined` for none), in the registry's order. Without any share it is
 * `equalShares`.
 */
export function ruleShares(
  limit: number,
  available: readonly number[],
  percents: readonly (number | undefined)[],
): number[] {
  if (percents.every((percent) => percent === undefined)) {
    return equalShares(limit, available);
  }
  if (limit === Number.POSITIVE_INFINITY) {
    return [...available];
  }
  // The places: a share's percent of the limit, rounded down; the rest divided equally among the sources without one.
  const places = percents.map((percent) => (percent === undefined ? 0 : Math.floor((limit * percent) / 100)));
  const unshared = percents.flatMap((percent, index) => (percent === undefined ? [index] : []));
  const rest = Math.max(0, limit - places.reduce((sum, place) => sum + place, 0));
  unshared.forEach((index, order) => {
    places[index] = Math.floor(rest / unshared.length) + (order === 0 ? rest % unshared.length : 0);
  });
  // Each source keeps up to its place; places beyond the limit are cut in the registry's order.
  let left = limit;
  const kept = available.map((count, index) => {
    const keeps = Math.min(count, places[index] ?? 0, left);
    left -= keeps;
    return keeps;
  });
  // What is still unused passes on (step 2): divided again among the sources that still have offers.
  const passed = equalShares(
    left,
    available.map((count, index) => count - (kept[index] ?? 0)),
  );
  return kept.map((keeps, index) => keeps + (passed[index] ?? 0));
}

/** The shares of `sources` under `rule`, or a plain `Error` for a rule the merge does not know. */
function sharesOf(
  rule: ShareRule,
  limit: number,
  sources: readonly SupplySource[],
  available: readonly number[],
): number[] {
  if (rule === "equal") {
    return equalShares(limit, available);
  }
  const percents: unknown = typeof rule === "object" && rule !== null ? rule.percents : undefined;
  if (!(percents instanceof Map) || ![...percents.values()].every(isPercent)) {
    throw new Error(`Unknown share rule ${JSON.stringify(rule)}`);
  }
  const shares = percents as ReadonlyMap<string, number>;
  return ruleShares(
    limit,
    available,
    sources.map(({ supplyId }) => (supplyId === null ? undefined : shares.get(supplyId))),
  );
}

/**
 * What makes two offers like for like (OBE-117; A18): the flights of each itinerary (marketing carrier, flight number,
 * airports, local departure and arrival times), the cabin and the included checked bags of each segment for each
 * traveller type, and the change and refund conditions; not the price. `null` when a change or refund condition is
 * unknown: such an offer is like no other offer. Segments and travellers are read by their place, never by the ids
 * the supplier numbers them with, so two sources' readings of one flight have one key.
 */
export function likeForLikeKey(offer: NeutralOffer): string | null {
  if (offer.refundable === null || offer.changeable === null) {
    return null;
  }
  const itineraries = offer.itineraries.map(({ segments }) =>
    segments.map((segment) => {
      // Each traveller's cabin and checked bags on this segment, as a sorted list (the order of the travellers and
      // their ids are the supplier's).
      const fares = offer.travelerPricings
        .map((pricing) => {
          const detail = pricing.fareDetails.find(({ segmentId }) => segmentId === segment.id);
          const bags = detail?.checkedBags ?? null;
          return JSON.stringify([
            pricing.travelerType,
            detail?.cabin ?? null,
            bags === null ? null : [bags.quantity, bags.weight, bags.weightUnit],
          ]);
        })
        .sort();
      return [
        segment.carrierCode,
        segment.number,
        segment.departure.iataCode,
        segment.departure.at,
        segment.arrival.iataCode,
        segment.arrival.at,
        fares,
      ];
    }),
  );
  return JSON.stringify([itineraries, offer.refundable, offer.changeable]);
}

/** An offer's key and the total compared (`price.grandTotal`), or `null` when it has no key or no decimal total. */
function comparable(offer: NeutralOffer): { readonly key: string; readonly total: Decimal } | null {
  const total = offer.price.grandTotal;
  const key = AMOUNT.test(total) ? likeForLikeKey(offer) : null;
  return key === null ? null : { key, total: new Amount(total) };
}

/**
 * The removal of like-for-like duplicates across sources (OBE-117; the file header says how the winner is chosen):
 * for each source, in the order given (the registry's), its offers that stay, in their order. Offers are compared
 * only with other sources' offers; one with no key (`likeForLikeKey`) or no decimal total always stays.
 */
export function removeDuplicates(
  sources: readonly MergeSource[],
  settings: Pick<MergeSettings, "preferredSource" | "minimumSaving"> = DEFAULT_MERGE_SETTINGS,
): RankedOffer[][] {
  const { preferredSource, minimumSaving } = settings;
  if (!AMOUNT.test(minimumSaving)) {
    throw new Error(
      `The minimum saving is a decimal string that is not negative, not ${String(minimumSaving)}`,
    );
  }
  const saving = new Amount(minimumSaving);
  const read = sources.map(({ offers }) => offers.map(({ offer }) => comparable(offer)));
  // Per key, the cheapest total of each source that holds an offer of it.
  const cheapest = new Map<string, Map<number, Decimal>>();
  read.forEach((offers, index) => {
    for (const entry of offers) {
      if (entry === null) {
        continue;
      }
      const totals = cheapest.get(entry.key) ?? new Map<number, Decimal>();
      cheapest.set(entry.key, totals);
      const known = totals.get(index);
      if (known === undefined || entry.total.lt(known)) {
        totals.set(index, entry.total);
      }
    }
  });
  // Per key that two sources or more hold, the one source whose offers of it stay.
  const winners = new Map<string, number>();
  for (const [key, totals] of cheapest) {
    if (totals.size < 2) {
      continue;
    }
    const held = [...totals].sort(([left], [right]) => left - right);
    // The cheapest; a tie keeps the first source in the order given.
    const [lowest, lowestTotal] = held.reduce((best, entry) => (entry[1].lt(best[1]) ? entry : best));
    const preferred =
      preferredSource === null
        ? undefined
        : held.find(([index]) => sources[index]?.source.supplyId === preferredSource);
    // Another source wins over the preferred one only when it is cheaper by at least the minimum saving.
    const keepsPreferred =
      preferred !== undefined &&
      !(lowestTotal.lt(preferred[1]) && preferred[1].minus(lowestTotal).gte(saving));
    winners.set(key, preferred !== undefined && keepsPreferred ? preferred[0] : lowest);
  }
  return sources.map(({ offers }, index) =>
    offers.filter((_, place) => {
      const entry = read[index]?.[place] ?? null;
      const winner = entry === null ? undefined : winners.get(entry.key);
      return winner === undefined || winner === index;
    }),
  );
}

/** The merge of a search (see the file header). */
export function mergeOffers(
  sources: readonly MergeSource[],
  { limit, currency }: MergeTerms,
  settings: MergeSettings = DEFAULT_MERGE_SETTINGS,
): MergeResult {
  if (limit !== Number.POSITIVE_INFINITY && !(Number.isInteger(limit) && limit >= 0)) {
    throw new Error(`The limit of a merged list is a whole number, not ${String(limit)}`);
  }
  if (settings.shares !== "equal" && (typeof settings.shares !== "object" || settings.shares === null)) {
    throw new Error(`Unknown share rule ${JSON.stringify(settings.shares)}`);
  }
  const quoted = sources.map(({ offers }) =>
    offers.filter((offer) => offer.offer.price.currency === currency),
  );
  // The removal of like-for-like duplicates across sources (OBE-117): before the shares, so a removed offer takes no
  // place in its source's share.
  const unique = removeDuplicates(
    sources.map(({ source }, index) => ({ source, offers: quoted[index] ?? [] })),
    settings,
  );
  const shares = sharesOf(
    settings.shares,
    limit,
    sources.map(({ source }) => source),
    unique.map((offers) => offers.length),
  );
  const offers: MergedOffer[] = [];
  const counts = sources.map(({ source, offers: given }, index): SourceMerge => {
    const kept = (unique[index] ?? []).slice(0, shares[index] ?? 0);
    offers.push(...kept.map((offer) => ({ ...offer, source })));
    return {
      source,
      kept: kept.length,
      dropped: given.length - kept.length,
      otherCurrency: given.length - (quoted[index]?.length ?? 0),
    };
  });
  return { offers, counts };
}
