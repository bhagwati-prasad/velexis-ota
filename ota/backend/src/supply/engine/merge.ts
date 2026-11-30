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
// in the search's currency counted as a source with no offers; and no limit when the caller gives none.
import type { SearchLimits } from "../interface";
import type { SupplySource } from "../registry/supply-registry";
import type { MergedOffer, RankedOffer } from "./supply-engine";

/** How the limit is shared among the sources that answered: equal shares (step 2 of the file header). */
export type ShareRule = "equal";

/** The settings of the merge (see the file header). */
export interface MergeSettings {
  readonly shares: ShareRule;
}

/** The defaults in code: equal shares. */
export const DEFAULT_MERGE_SETTINGS: MergeSettings = Object.freeze({ shares: "equal" });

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
  /** Offers left out: in another currency, or beyond what the source's share let it keep. */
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

/** The merge of a search (see the file header). */
export function mergeOffers(
  sources: readonly MergeSource[],
  { limit, currency }: MergeTerms,
  settings: MergeSettings = DEFAULT_MERGE_SETTINGS,
): MergeResult {
  if (limit !== Number.POSITIVE_INFINITY && !(Number.isInteger(limit) && limit >= 0)) {
    throw new Error(`The limit of a merged list is a whole number, not ${String(limit)}`);
  }
  if (settings.shares !== "equal") {
    throw new Error(`Unknown share rule ${JSON.stringify(settings.shares)}`);
  }
  const quoted = sources.map(({ offers }) =>
    offers.filter((offer) => offer.offer.price.currency === currency),
  );
  const shares = equalShares(
    limit,
    quoted.map((offers) => offers.length),
  );
  const offers: MergedOffer[] = [];
  const counts = sources.map(({ source, offers: given }, index): SourceMerge => {
    const kept = (quoted[index] ?? []).slice(0, shares[index] ?? 0);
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
