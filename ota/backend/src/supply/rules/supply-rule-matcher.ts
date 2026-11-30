// The matcher of the supply rules (OBE-189 step 6; plan §4.3): it answers the rules that match the facts of a search
// or of an offer, its source among them, in order: inside their active window, by priority, then id. Pure, and it
// evaluates no stored text: codes are compared as members of sets, dates as `YYYY-MM-DD` strings, numbers as numbers.
//
// - The "any of" lists are matched as the markup rules' (`listsMatch` of pricing/rule-matcher.ts): every non-empty
//   list must hold one of the facts' codes of its field; a fact without codes for a field matches no list of it.
// - `supplyIds`: the facts' supply id must be listed (exactly, never normalised); a source without a supply id matches
//   no rule that names sources. A rule that names no source matches every source.
// - `travelDateFrom` and `travelDateTo` bound the first departure date, `minDaysBeforeDeparture` and
//   `maxDaysBeforeDeparture` the days before it, all inclusive; facts without a departure date match no rule that has
//   one of them.
// - The window is the markup rules' (`isInsideWindow`: `activeFrom` inclusive, `activeUntil` exclusive), and the order
//   theirs (`compareRules`: priority ascending, then id).
//
// Which rule of the answer applies, and how, is the handlers' (OBE-190 to OBE-193); this file binds nothing to the
// engine.
//
// Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change
// it: the travel date is the first departure date, and the days before departure are counted from the UTC date of
// `at` to that date (a local date of the departure airport, as the search gives it), never below 0. 2026-11-30:
// accepted with the owner's go for wave 76 ("start the next development wave").
import { SCOPE_LIST_FIELDS, type ScopeListField } from "../../pricing/pricing.types";
import { compareRules, isInsideWindow, listsMatch, normaliseCode } from "../../pricing/rule-matcher";
import type {
  SupplyConditions,
  SupplyEffectKind,
  SupplyRule,
  SupplyRuleFacts,
  SupplyRuleFactsInput,
} from "./supply-rules.types";

const DAY_MS = 86_400_000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The UTC midnight of a `YYYY-MM-DD` date that exists, or `null`. */
function utcDay(date: string): number | null {
  const match = DATE.exec(date);
  if (match === null) {
    return null;
  }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const time = Date.UTC(year, month - 1, day);
  const check = new Date(time);
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day
    ? time
    : null;
}

/**
 * The facts of a search or an offer for matching: the codes normalised once, the days before departure counted. A
 * departure date that is not a date is a programming error of the caller and throws.
 */
export function supplyRuleFacts(input: SupplyRuleFactsInput): SupplyRuleFacts {
  const lists = {} as Record<ScopeListField, ReadonlySet<string>>;
  for (const field of SCOPE_LIST_FIELDS) {
    const values = input.codes[field] ?? [];
    lists[field] = new Set(values.filter((value): value is string => value !== null).map(normaliseCode));
  }
  let daysBeforeDeparture: number | null = null;
  if (input.departureDate !== null) {
    const departure = utcDay(input.departureDate);
    if (departure === null) {
      throw new RangeError("supplyRuleFacts: departureDate is not a date (YYYY-MM-DD)");
    }
    const at = input.at;
    // Never below 0: the departure date is a local date of the origin, not in the past there (flights.search), so a
    // date one day before the UTC date of `at` is today at an origin west of UTC, a same-day departure.
    daysBeforeDeparture = Math.max(
      0,
      Math.round((departure - Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())) / DAY_MS),
    );
  }
  return Object.freeze({
    at: input.at,
    supplyId: input.supplyId,
    lists: Object.freeze(lists),
    departureDate: input.departureDate,
    daysBeforeDeparture,
  });
}

/** Whether every condition of a rule matches the facts (see the file header). */
export function conditionsMatch(conditions: SupplyConditions, facts: SupplyRuleFacts): boolean {
  if (!listsMatch(conditions, facts.lists)) {
    return false;
  }
  const { supplyIds } = conditions;
  if (supplyIds !== undefined && supplyIds.length > 0) {
    if (facts.supplyId === null || !supplyIds.includes(facts.supplyId)) {
      return false;
    }
  }
  const { travelDateFrom, travelDateTo, minDaysBeforeDeparture, maxDaysBeforeDeparture } = conditions;
  if (travelDateFrom !== undefined || travelDateTo !== undefined) {
    const date = facts.departureDate;
    if (date === null) {
      return false;
    }
    if (
      (travelDateFrom !== undefined && date < travelDateFrom) ||
      (travelDateTo !== undefined && date > travelDateTo)
    ) {
      return false;
    }
  }
  if (minDaysBeforeDeparture !== undefined || maxDaysBeforeDeparture !== undefined) {
    const days = facts.daysBeforeDeparture;
    if (days === null) {
      return false;
    }
    if (
      (minDaysBeforeDeparture !== undefined && days < minDaysBeforeDeparture) ||
      (maxDaysBeforeDeparture !== undefined && days > maxDaysBeforeDeparture)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * The rules among `rules` that match `facts`, in evaluation order: inside their window at `facts.at`, every condition
 * matching, by priority, then id. With `effect`, only the rules of that effect.
 */
export function matchSupplyRules(
  rules: readonly SupplyRule[],
  facts: SupplyRuleFacts,
  effect?: SupplyEffectKind,
): readonly SupplyRule[] {
  return Object.freeze(
    rules
      .filter(
        (rule) =>
          (effect === undefined || rule.effect.kind === effect) &&
          isInsideWindow(rule, facts.at) &&
          conditionsMatch(rule.conditions, facts),
      )
      .sort(compareRules),
  );
}
