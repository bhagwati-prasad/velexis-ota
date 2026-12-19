// The supply rule model (OBE-189; multi-supplier plan §3, A2 and A20, and §4.3; ADR-0030 items 13 and 20; OADR-0019
// items 4, 11 and 12): a rule is data, bound to one hook, with conditions, exactly one effect of plan §4.3's fixed
// list, a priority, an active window and a version. This file holds the fixed lists, the bounds and the types; the
// parser (supply-rule-parser.ts) turns a stored rule into a `SupplyRule` or refuses it with a reason, and the matcher
// (supply-rule-matcher.ts) answers the rules that match the facts of a search or of an offer. All three are pure: no
// I/O, no Nest provider, no supplier's name, and nothing binds them to the engine yet (OBE-190 to OBE-193 do). Since
// PBE-088 the folder also holds the reader of Velexis's supply rules (velexis-rules.reader.ts), its one part that reads.
// 2026-12-02 (wave-79 records): since OBE-190 the supplier selection (supplier-selection.ts) is the first handler that
// applies them: the API's engine binds it at the pre-action point of Search; the handlers of OBE-191 to OBE-193 follow.
// 2026-12-03 (wave-80 records): since OBE-191 the carrier rules (carrier-rules.ts) apply `block_carrier` at the
// post-action points of Search and of Price, after the selection; OBE-192 and OBE-193 follow.
// 2026-12-08 (OBE-193): the settings resolver (search-settings.ts) applies `set_deadline`, `set_share` and
// `prefer_source`: the API's engine asks it once per search, before the fan-out; it is no hook binding.
// 2026-12-19 (OBE-192): the price rules (price-rules.ts) apply `adjust_price` at the post-action points of Search and of
// Price, after the carrier rules: the first matching rule that applies to an offer adjusts its fare (no stacking), and a
// priced offer pins the id and version of each rule applied (`version` below). So every effect of the list has its
// handler.
//
//   Effect           Fits the hook  Its values
//   exclude_source   pre-action     none: it removes the source the conditions match (OBE-190)
//   set_deadline     pre-action     `milliseconds`, a whole number from 1 000 to 30 000 (OBE-193)
//   block_carrier    post-action    none: the carriers are the condition `carriers`, which it needs (OBE-191)
//   adjust_price     post-action    `percentage` (−100 to 1000, 4 decimals), or `amount` with `currency` (OBE-192)
//   prefer_source    post-merge     `supplyId` of the preferred source, `minimumSaving` with `currency` (OBE-193)
//   set_share        post-merge     `percent`, a whole share of the search's limit from 0 to 100 (OBE-193)
//
// The column "Fits the hook" follows the hook table of plan §4.3: pre-action may remove a source, post-action may drop
// offers or adjust a price, post-merge removes duplicates and applies the shares, and never changes a price; so no
// effect that changes a price fits post-merge. A rule names a hook and no action (ADR-0030 item 29). What the
// "collation rules" of post-merge cover is ADR-0030 question 16, (45c), which stays open: the effects stay plan
// §4.3's fixed list, and none is added here.
//
// A stored rule, as the parser takes it (a row of PBE-089's table as PBE-088's reader hands it over):
//
//   { id, version, hook, conditions, effect: { <effect>: { <its values> } }, priority, activeFrom?, activeUntil? }
//
// - `id` is a prefixed ULID (conventions §1); `version` a whole number from 1; `priority` a whole number from 0 to
//   100 000, lower first, as the markup rules' (`MarkupRule.priority` of the OTA contract).
// - `activeFrom` (inclusive) and `activeUntil` (exclusive) are timestamps with a time zone, a `Date` or `null`, the
//   window of the markup rules (`isInsideWindow`); `activeFrom` comes before `activeUntil`.
// - `conditions` has the "any of" lists of the markup scope (`SCOPE_LIST_FIELDS`, parsed by `parseCodeList` of
//   pricing/rule-matcher.ts and matched by its `listsMatch`), without its net bounds, each item a code of its field
//   (`CONDITION_CODES`); plus `supplyIds` (the supply sources the rule names), `travelDateFrom` and `travelDateTo`
//   (dates, inclusive) and `minDaysBeforeDeparture` and `maxDaysBeforeDeparture` (whole days, inclusive).
// - `effect` is an object with exactly one key, the effect, whose value holds the effect's values: a second key is a
//   second effect, and is refused.
//
// Every value is a code of a fixed list, a bounded number, a decimal amount with its currency, a date or an id. No
// code, script, expression, template or URL is stored, and the module evaluates no stored text: a function, an object
// of another kind and every string outside its pattern are refused (A2; `rules-are-data-only`).
//
// Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change
// it: the effect codes above and the column "Fits the hook" (one hook per effect, taken from the hook table of plan
// §4.3 and the blocks of OBE-190 to OBE-193); the stored shape (the field names, the effect as an object with one
// key, the values of each effect and their names); the bounds (`RULE_BOUNDS`, the patterns of the amounts and the
// ids); the item patterns of the condition lists (those of the OTA contract's markup scope, with the content types
// of `FlightOffer.source`) and their length of at most 250; `block_carrier` refused without the condition
// `carriers`; and the names of the types and functions of this folder. 2026-11-30: accepted with the owner's go for
// wave 76 ("start the next development wave").
import {
  PRICING_CHANNELS,
  SCOPE_LIST_FIELDS,
  TRIP_TYPES,
  type DecimalString,
  type ScopeListField,
} from "../../pricing/pricing.types";
import type { ScopeLists } from "../../pricing/rule-matcher";
import type { Hook } from "../engine/actions";
import type { CabinClass, OfferContentType, TravellerType } from "../interface";

/** The effects of plan §4.3 (exclude a source, block a carrier, adjust the price, prefer a source, set a share or a deadline). */
export const SUPPLY_EFFECTS = Object.freeze([
  "exclude_source",
  "block_carrier",
  "adjust_price",
  "prefer_source",
  "set_share",
  "set_deadline",
] as const);
export type SupplyEffectKind = (typeof SUPPLY_EFFECTS)[number];

/** Which hook each effect fits (see the file header). */
export const EFFECT_HOOKS: { readonly [K in SupplyEffectKind]: readonly Hook[] } = Object.freeze({
  exclude_source: Object.freeze(["pre-action"] as const),
  set_deadline: Object.freeze(["pre-action"] as const),
  block_carrier: Object.freeze(["post-action"] as const),
  adjust_price: Object.freeze(["post-action"] as const),
  prefer_source: Object.freeze(["post-merge"] as const),
  set_share: Object.freeze(["post-merge"] as const),
});

/** The bounds in code of every number of a rule (see the file header). */
export const RULE_BOUNDS = Object.freeze({
  version: Object.freeze({ min: 1, max: 2_147_483_647 }),
  priority: Object.freeze({ min: 0, max: 100_000 }),
  /** flights.search takes a departure at most 365 days ahead. */
  daysBeforeDeparture: Object.freeze({ min: 0, max: 365 }),
  /** `set_share`: whole percent of the search's limit of offers. */
  sharePercent: Object.freeze({ min: 0, max: 100 }),
  /** `set_deadline`: a source's search deadline; 30 s is today's timeout of a supplier's search call. */
  deadlineMilliseconds: Object.freeze({ min: 1_000, max: 30_000 }),
  /** `adjust_price`: as `markup_rules.percentage` (numeric(7,4), −100 to 1000). */
  adjustPercentage: Object.freeze({ min: "-100", max: "1000" }),
  /** Items of one condition list, `supplyIds` included. */
  listLength: 250,
});

/** A decimal amount: as the OTA contract's `Money.amount`, with at most 10 digits before the point. */
export const AMOUNT_PATTERN = /^-?[0-9]{1,10}(?:\.[0-9]{1,4})?$/;
/** A minimum saving of `prefer_source`: an amount that is not negative. */
export const SAVING_PATTERN = /^[0-9]{1,10}(?:\.[0-9]{1,4})?$/;
/** A percentage of `adjust_price`: at most 4 digits before and 4 after the point; `RULE_BOUNDS` bounds it. */
export const PERCENTAGE_PATTERN = /^-?[0-9]{1,4}(?:\.[0-9]{1,4})?$/;
/** An ISO 4217 currency code. */
export const CURRENCY_PATTERN = /^[A-Z]{3}$/;
/** A rule's id: a prefixed ULID (conventions §1); the prefix is PBE-089's to choose. */
export const RULE_ID_PATTERN = /^[a-z]{2,4}_[0-9A-HJKMNP-TV-Z]{26}$/;
/** A supply id: `sup_` plus 16 Crockford base32 characters (ADR-0030 item 15). Compared exactly, never normalised. */
export const SUPPLY_ID_PATTERN = /^sup_[0-9A-HJKMNP-TV-Z]{16}$/;

/** The members of a union of codes, complete: the type check fails when one is missing or unknown. */
function codesOf<C extends string>(members: Readonly<Record<C, true>>): readonly C[] {
  return Object.freeze(Object.keys(members) as C[]);
}

const CABIN_CODES = codesOf<CabinClass>({
  ECONOMY: true,
  PREMIUM_ECONOMY: true,
  BUSINESS: true,
  FIRST: true,
});
const TRAVELLER_TYPE_CODES = codesOf<TravellerType>({
  ADULT: true,
  CHILD: true,
  SENIOR: true,
  YOUNG: true,
  HELD_INFANT: true,
  SEATED_INFANT: true,
  STUDENT: true,
});
/**
 * The content types of `FlightOffer.source` (ADR-0030 item 17): since OBE-153 the seven of `FlightOfferSource`, with
 * `LCC` and `OTHER`, which a Velexis source's offers carry instead of Amadeus's `EAC`, `LTC` and `PYTON`.
 */
const CONTENT_TYPE_CODES = codesOf<OfferContentType>({
  GDS: true,
  LTC: true,
  PYTON: true,
  EAC: true,
  NDC: true,
  LCC: true,
  OTHER: true,
});
const upper = (codes: readonly string[]): readonly string[] =>
  Object.freeze(codes.map((code) => code.toUpperCase()));

/**
 * What each item of a condition list must be after `normaliseCode` (trimmed, upper case): a pattern or the codes of a
 * fixed list. The patterns are those of the OTA contract's markup scope (settings/pricing-rules.mapper.ts).
 */
export const CONDITION_CODES: { readonly [K in ScopeListField]: RegExp | readonly string[] } = Object.freeze({
  origins: /^[A-Z]{3}$/,
  destinations: /^[A-Z]{3}$/,
  originCountries: /^[A-Z]{2}$/,
  destinationCountries: /^[A-Z]{2}$/,
  carriers: /^[A-Z0-9]{2}$/,
  cabins: CABIN_CODES,
  travelerTypes: TRAVELLER_TYPE_CODES,
  tripTypes: upper(TRIP_TYPES),
  sources: CONTENT_TYPE_CODES,
  channels: upper(PRICING_CHANNELS),
});

/** The condition fields beside the "any of" lists of the markup scope. */
export const CONDITION_RANGE_FIELDS = Object.freeze([
  "supplyIds",
  "travelDateFrom",
  "travelDateTo",
  "minDaysBeforeDeparture",
  "maxDaysBeforeDeparture",
] as const);
export type ConditionRangeField = (typeof CONDITION_RANGE_FIELDS)[number];

/** Every field `conditions` may have. */
export const CONDITION_FIELDS: readonly string[] = Object.freeze([
  ...SCOPE_LIST_FIELDS,
  ...CONDITION_RANGE_FIELDS,
]);

/** The fields of a stored rule; those of `RULE_REQUIRED_FIELDS` must be present. */
export const RULE_FIELDS = Object.freeze([
  "id",
  "version",
  "hook",
  "conditions",
  "effect",
  "priority",
  "activeFrom",
  "activeUntil",
] as const);
export const RULE_REQUIRED_FIELDS = Object.freeze([
  "id",
  "version",
  "hook",
  "conditions",
  "effect",
  "priority",
] as const);

/**
 * The conditions of a rule: every field present must match (an empty or missing list matches everything). Codes
 * are normalised; supply ids are compared exactly; dates are `YYYY-MM-DD`.
 */
export interface SupplyConditions extends ScopeLists {
  /** The supply sources the rule names: one of them must be the source of the facts. */
  readonly supplyIds?: readonly string[];
  /** First departure date on or after this date. */
  readonly travelDateFrom?: string;
  /** First departure date on or before this date. */
  readonly travelDateTo?: string;
  /** At least this many days before the first departure. */
  readonly minDaysBeforeDeparture?: number;
  /** At most this many days before the first departure. */
  readonly maxDaysBeforeDeparture?: number;
}

/** A decimal amount with its currency. */
export interface RuleAmount {
  readonly amount: DecimalString;
  readonly currency: string;
}

/** The one effect of a rule, with its values (see the file header). */
export type SupplyEffect =
  | { readonly kind: "exclude_source" }
  | { readonly kind: "block_carrier" }
  | { readonly kind: "adjust_price"; readonly percentage: DecimalString; readonly amount: null }
  | { readonly kind: "adjust_price"; readonly percentage: null; readonly amount: RuleAmount }
  | { readonly kind: "prefer_source"; readonly supplyId: string; readonly minimumSaving: RuleAmount }
  | { readonly kind: "set_share"; readonly percent: number }
  | { readonly kind: "set_deadline"; readonly milliseconds: number };

/** A rule as the parser answers it: data only, frozen. */
export interface SupplyRule {
  readonly id: string;
  /** The rule's version: a priced offer pins it with the id (A20; OBE-192). */
  readonly version: number;
  readonly hook: Hook;
  readonly conditions: SupplyConditions;
  readonly effect: SupplyEffect;
  /** Evaluation order: lower first, then `id`. */
  readonly priority: number;
  /** Start of the active window (inclusive); `null` = open. */
  readonly activeFrom: Date | null;
  /** End of the active window (exclusive); `null` = open. */
  readonly activeUntil: Date | null;
}

/** A stored rule the parser refused: skipped, never applied, and reported by its id and reason. */
export interface RefusedSupplyRule {
  /** The stored id when it is a well-formed id, else `null`: a refusal never repeats other stored text. */
  readonly id: string | null;
  /** What is wrong, such as `conditions has the unknown field "minNet"`; never a stored value. */
  readonly reason: string;
}

/** What the matcher compares a rule with: the facts of a search or of an offer, and its source. */
export interface SupplyRuleFacts {
  /** The instant the active windows are checked against. */
  readonly at: Date;
  /** The current supply id of the source; `null` when the source has none, which no `supplyIds` matches. */
  readonly supplyId: string | null;
  /** The codes per list field, normalised. */
  readonly lists: Readonly<Record<ScopeListField, ReadonlySet<string>>>;
  /** The first departure date, `YYYY-MM-DD`; `null` when unknown, which no date or day condition matches. */
  readonly departureDate: string | null;
  /** Whole days from the UTC date of `at` to `departureDate`, never below 0; `null` with it. */
  readonly daysBeforeDeparture: number | null;
}

/** What `supplyRuleFacts` takes: the codes the caller read from a search or an offer. */
export interface SupplyRuleFactsInput {
  readonly at: Date;
  readonly supplyId: string | null;
  /** Codes per list field; a missing field has no value, so a rule that lists codes for it does not match. */
  readonly codes: Readonly<Partial<Record<ScopeListField, readonly (string | null)[]>>>;
  readonly departureDate: string | null;
}
