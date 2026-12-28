// The engine's checks of a hook's result against its row (OBE-114, its step 3; multi-supplier plan §4.3, the columns
// "May" and "May never"), and the read-only copies the hooks get. Pure: no I/O, no clock.
//
// A result outside its row is never applied in part: the engine treats it as a failing hook (`outside_row`), which
// fails Search, Price and Create order closed. So a pre-action hook cannot add a source (a source not among those it
// got, a switched-off one included) or hand back a changed query; a post-action hook cannot change a flight, add an
// offer, reorder offers or change a currency; a post-merge hook cannot change a price or add an offer. Proposed (lead),
// made after the owner's go for wave 74 and named in the wave's report, where the owner may change it: a result
// outside its row as a failing hook, and "a price" as the `price` member of the neutral offer alone (same currency,
// decimal strings), which OBE-192 may widen to the travellers' amounts. 2026-11-29: accepted with the owner's go for
// wave 75 ("keep the proposals").
//
// A result is read once, and what the engine keeps of it is its own: an offer the handler was given stays that frozen
// object, and any other offer is replaced by a frozen copy before it is checked. So neither the next handler nor the
// handler itself, which still holds what it handed back, can change a checked offer afterwards. Proposed (lead), made
// after the owner's go for wave 74 and named in the wave's report, where the owner may change it: the frozen copies of
// a handler's offers, and a result that throws when the engine reads it as outside its row (supply-engine.ts).
// 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").
//
// 2026-12-19 (OBE-192): the price rules change the `price` member alone (its `base`, `total` and `grandTotal`), so "a
// price" stays the `price` member and the check is not widened to the travellers' amounts: the services fold the
// adjustment into the answers instead (shopping/offers.mapper.ts). A post-action result of Search and of Price may name
// the rule applied to each offer whose price it changed (`rules`, hooks.ts), each a kept offer by its supplier offer
// reference whose price differs from the one it was given, none twice, each rule of `PRE_ACTION_SKIP_REASON`'s
// pattern; anything else in it is outside the row. The checked value carries them (`KeptOffers`).
import { AppError } from "@velexis/errors";
import { isDeepStrictEqual } from "node:util";
import type { NeutralOffer, NeutralPrice } from "../interface";
import {
  PRE_ACTION_SKIP_REASON,
  type AppliedPriceRule,
  type DeepReadonly,
  type HookSource,
  type MergedHookOffer,
  type PreActionSkipReason,
} from "./hooks";

/** What the engine does with a checked result. */
export type Checked<T> =
  | { readonly kind: "unchanged" }
  | { readonly kind: "changed"; readonly value: T }
  | { readonly kind: "refused"; readonly error: AppError }
  | { readonly kind: "outside_row" };

const UNCHANGED = Object.freeze({ kind: "unchanged" as const });
const OUTSIDE_ROW = Object.freeze({ kind: "outside_row" as const });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** True when `value` is an object with exactly the keys `keys`. */
function hasExactly(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => key in value);
}

/** A refusal (`{ refuse: AppError }`), or `undefined` when `value` is not one. Its member is read once. */
function refusalOf(value: unknown): AppError | undefined {
  if (!hasExactly(value, "refuse")) {
    return undefined;
  }
  const refusal = value["refuse"];
  return refusal instanceof AppError ? refusal : undefined;
}

/** The list of a result that has the one member `key` (read once, and copied), or `undefined`. */
function listOf(value: unknown, key: string): readonly unknown[] | undefined {
  return hasExactly(value, key) ? copyOfList(value[key]) : undefined;
}

/** A copy of `list` when it is an array, else `undefined`. */
function copyOfList(list: unknown): readonly unknown[] | undefined {
  return Array.isArray(list) ? [...(list as unknown[])] : undefined;
}

/** `kept` with each item that is not one of `given` replaced by its frozen copy (see the file header). */
function ownCopies(given: readonly unknown[], kept: readonly unknown[]): readonly unknown[] {
  const known = new Set(given);
  return kept.map((item) => (known.has(item) ? item : readOnlyCopy(item)));
}

/**
 * A deep, frozen copy of `value` for a hook: arrays and objects are copied and frozen, so writing to the copy throws
 * in strict code and never reaches the action. An object that is not plain (an error, a date) is copied as a plain
 * object of its own enumerable members.
 */
export function readOnlyCopy<T>(value: T): DeepReadonly<T> {
  return copy(value, new Map()) as DeepReadonly<T>;
}

function copy(value: unknown, seen: Map<object, unknown>): unknown {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const known = seen.get(value);
  if (known !== undefined) {
    return known;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) {
      out.push(copy(item, seen));
    }
    return Object.freeze(out);
  }
  if (value instanceof Date) {
    return Object.freeze(new Date(value.getTime()));
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [key, item] of Object.entries(value)) {
    out[key] = copy(item, seen);
  }
  return Object.freeze(out);
}

// ---- Pre-action ----------------------------------------------------------------------------------------------------

/**
 * What the engine keeps of a pre-action result of Search: the sources kept, and the reasons of removed ones (OBE-190).
 * Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change it:
 * the name `KeptSources`, and a `reasons` member that names a source twice, a kept one or one not given as outside the
 * row. 2026-12-02: accepted with the owner's go for wave 80.
 */
export interface KeptSources {
  readonly sources: readonly HookSource[];
  readonly reasons: ReadonlyMap<HookSource, PreActionSkipReason>;
}

/**
 * Search's pre-action: nothing, `{ sources }` with some of `given` (the same objects, none twice), or a refusal. Any
 * other source, a switched-off one included, is outside the row: no hook adds a source. 2026-12-02 (OBE-190): the
 * result may also hold `reasons`, a list of `{ source, reason }`: each source one of `given` that it removes, none
 * twice, each reason a `PreActionSkipReason` (its pattern); anything else in it is outside the row too.
 */
export function checkSearchPreAction(given: readonly HookSource[], result: unknown): Checked<KeptSources> {
  if (result === undefined) {
    return UNCHANGED;
  }
  const refusal = refusalOf(result);
  if (refusal !== undefined) {
    return { kind: "refused", error: refusal };
  }
  const withReasons = hasExactly(result, "sources", "reasons");
  const kept = withReasons ? copyOfList(result["sources"]) : listOf(result, "sources");
  if (kept === undefined || !isSubset(given, kept)) {
    return OUTSIDE_ROW;
  }
  const sources = given.filter((source) => kept.includes(source));
  const reasons = withReasons
    ? reasonsOf(given, sources, result["reasons"])
    : new Map<HookSource, PreActionSkipReason>();
  return reasons === undefined ? OUTSIDE_ROW : { kind: "changed", value: { sources, reasons } };
}

/**
 * The reasons of a pre-action result (read once): each a removed source of `given` with a reason of its pattern, none
 * twice; `undefined` when one is not.
 */
function reasonsOf(
  given: readonly HookSource[],
  kept: readonly HookSource[],
  value: unknown,
): ReadonlyMap<HookSource, PreActionSkipReason> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const reasons = new Map<HookSource, PreActionSkipReason>();
  for (const item of [...(value as unknown[])]) {
    if (!hasExactly(item, "source", "reason")) {
      return undefined;
    }
    const { source, reason } = item;
    if (
      !given.includes(source as HookSource) ||
      kept.includes(source as HookSource) ||
      reasons.has(source as HookSource) ||
      typeof reason !== "string" ||
      !PRE_ACTION_SKIP_REASON.test(reason)
    ) {
      return undefined;
    }
    reasons.set(source as HookSource, reason as PreActionSkipReason);
  }
  return reasons;
}

/** A pre-action that may refuse only (Price, Create order): nothing, or a refusal. */
export function checkRefusal(result: unknown): Checked<never> {
  if (result === undefined) {
    return UNCHANGED;
  }
  const refusal = refusalOf(result);
  return refusal === undefined ? OUTSIDE_ROW : { kind: "refused", error: refusal };
}

// ---- Post-action ---------------------------------------------------------------------------------------------------

/**
 * What the engine keeps of a post-action result of Search or Price: the offers, and the rule applied to each offer
 * whose price the result changed, by its supplier offer reference (OBE-192; empty when the result names none).
 * Proposed (lead), made after the owner's go for wave 90 and named in the wave's report, where the owner may change it:
 * the name `KeptOffers` and its members.
 * 2026-12-21: accepted with the owner's go for wave 91.
 */
export interface KeptOffers {
  readonly offers: readonly DeepReadonly<NeutralOffer>[];
  readonly rules: ReadonlyMap<string, AppliedPriceRule>;
}

/** The offers of a post-action result, read once and copied, and its `rules` member when it has one. */
function postActionListsOf(
  result: unknown,
): { readonly listed: readonly unknown[]; readonly rules: unknown } | undefined {
  if (hasExactly(result, "offers", "rules")) {
    const listed = copyOfList(result["offers"]);
    return listed === undefined ? undefined : { listed, rules: result["rules"] };
  }
  const listed = listOf(result, "offers");
  return listed === undefined ? undefined : { listed, rules: [] };
}

/**
 * The rules of a post-action result (read once): each names, by its supplier offer reference, a kept offer whose price
 * differs from the offer it was given (`changed`), none twice, with a rule of `PRE_ACTION_SKIP_REASON`'s pattern;
 * `undefined` when one does not.
 */
function appliedRulesOf(
  changed: ReadonlySet<string>,
  value: unknown,
): ReadonlyMap<string, AppliedPriceRule> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const rules = new Map<string, AppliedPriceRule>();
  for (const item of [...(value as unknown[])]) {
    if (!hasExactly(item, "supplierOfferRef", "rule")) {
      return undefined;
    }
    const { supplierOfferRef: ref, rule } = item;
    if (
      typeof ref !== "string" ||
      !changed.has(ref) ||
      rules.has(ref) ||
      typeof rule !== "string" ||
      !PRE_ACTION_SKIP_REASON.test(rule)
    ) {
      return undefined;
    }
    rules.set(ref, rule as AppliedPriceRule);
  }
  return rules;
}

/** The kept value of a post-action result, or outside the row when its rules are not of the row (OBE-192). */
function keptOffersOf(
  pairs: ReadonlyArray<readonly [DeepReadonly<NeutralOffer>, unknown]>,
  kept: readonly unknown[],
  value: unknown,
): Checked<KeptOffers> {
  const changed = new Set(
    pairs
      .filter(
        ([before, after]) => !isDeepStrictEqual(before.price, (after as DeepReadonly<NeutralOffer>).price),
      )
      .map(([before]) => before.supplierOfferRef),
  );
  const rules = appliedRulesOf(changed, value);
  return rules === undefined
    ? OUTSIDE_ROW
    : { kind: "changed", value: { offers: kept as readonly DeepReadonly<NeutralOffer>[], rules } };
}

/**
 * Search's post-action: nothing, or `{ offers }`, some of `given` in their order, each the same offer as given but
 * for its price. A new offer, a changed flight or another order is outside the row. The changed value holds the
 * engine's own frozen copies of the offers that are not given ones. 2026-12-19 (OBE-192): the result may also hold
 * `rules` (see the file header).
 */
export function checkSearchPostAction(
  given: readonly DeepReadonly<NeutralOffer>[],
  result: unknown,
): Checked<KeptOffers> {
  if (result === undefined) {
    return UNCHANGED;
  }
  const lists = postActionListsOf(result);
  if (lists === undefined) {
    return OUTSIDE_ROW;
  }
  const kept = ownCopies(given, lists.listed);
  const pairs: Array<readonly [DeepReadonly<NeutralOffer>, unknown]> = [];
  let next = 0;
  for (const offer of kept) {
    // Each kept offer is the next given offer with its reference: dropping keeps the order, and nothing is added.
    const ref = isRecord(offer) ? offer["supplierOfferRef"] : undefined;
    while (next < given.length && given[next]?.supplierOfferRef !== ref) {
      next += 1;
    }
    const before = given[next];
    if (before === undefined || !sameButPrice(before, offer)) {
      return OUTSIDE_ROW;
    }
    pairs.push([before, offer]);
    next += 1;
  }
  return keptOffersOf(pairs, kept, lists.rules);
}

/**
 * Price's post-action: nothing, every offer of `given` in its order with at most another price, or a refusal. An
 * offer left out is outside the row: Price drops an offer by refusing. The changed value holds the engine's own
 * frozen copies of the offers that are not given ones. 2026-12-19 (OBE-192): the result may also hold `rules` (see the
 * file header).
 */
export function checkPricePostAction(
  given: readonly DeepReadonly<NeutralOffer>[],
  result: unknown,
): Checked<KeptOffers> {
  if (result === undefined) {
    return UNCHANGED;
  }
  const refusal = refusalOf(result);
  if (refusal !== undefined) {
    return { kind: "refused", error: refusal };
  }
  const lists = postActionListsOf(result);
  if (lists === undefined) {
    return OUTSIDE_ROW;
  }
  const offers = ownCopies(given, lists.listed);
  if (offers.length !== given.length || given.some((before, index) => !sameButPrice(before, offers[index]))) {
    return OUTSIDE_ROW;
  }
  return keptOffersOf(
    given.map((before, index) => [before, offers[index]] as const),
    offers,
    lists.rules,
  );
}

// ---- Post-merge ----------------------------------------------------------------------------------------------------

/**
 * Search's post-merge: nothing, or `{ offers }`, some of `given` in any order (the same objects, none twice). An
 * offer with another price, or one not given, is outside the row: post-merge never changes a price.
 */
export function checkPostMerge(
  given: readonly MergedHookOffer[],
  result: unknown,
): Checked<readonly MergedHookOffer[]> {
  if (result === undefined) {
    return UNCHANGED;
  }
  const kept = listOf(result, "offers");
  return kept !== undefined && isSubset(given, kept)
    ? { kind: "changed", value: kept as readonly MergedHookOffer[] }
    : OUTSIDE_ROW;
}

// ---- Helpers -------------------------------------------------------------------------------------------------------

/** True when every item of `kept` is an item of `given` (the same object) and none is there twice. */
function isSubset(given: readonly unknown[], kept: readonly unknown[]): boolean {
  return new Set(kept).size === kept.length && kept.every((item) => given.includes(item));
}

const DECIMAL = /^\d+(\.\d+)?$/;
const isDecimal = (value: unknown): boolean => typeof value === "string" && DECIMAL.test(value);

/** True when `after` is `before` but for its `price`, which is a well-formed price in `before`'s currency. */
function sameButPrice(before: DeepReadonly<NeutralOffer>, after: unknown): boolean {
  if (!isRecord(after)) {
    return false;
  }
  const { price: priceBefore, ...restBefore } = before;
  const { price: priceAfter, ...restAfter } = after;
  return isDeepStrictEqual(restBefore, restAfter) && isPriceLike(priceAfter, priceBefore);
}

/** True when `value` has the members of `before`, its currency, and decimal strings for its amounts. */
function isPriceLike(value: unknown, before: DeepReadonly<NeutralPrice>): value is NeutralPrice {
  if (!hasExactly(value, ...Object.keys(before)) || value["currency"] !== before.currency) {
    return false;
  }
  const fees = value["fees"];
  return (
    isDecimal(value["total"]) &&
    isDecimal(value["base"]) &&
    isDecimal(value["grandTotal"]) &&
    Array.isArray(fees) &&
    fees.every((fee) => isRecord(fee) && typeof fee["type"] === "string" && isDecimal(fee["amount"]))
  );
}
