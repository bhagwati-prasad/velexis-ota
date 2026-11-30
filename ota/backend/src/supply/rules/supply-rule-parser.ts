// The parser of the supply rules (OBE-189 steps 2 to 5; plan §4.3; A2): it turns a stored rule (supply-rules.types.ts,
// "A stored rule") into a frozen `SupplyRule`, or refuses it with a reason. It refuses an unknown field, hook or effect,
// a second effect, an effect that does not fit its hook, a number outside its bounds in code, and every value that is
// not a code of its fixed list, a bounded number, a decimal amount with its currency, a date or an id; so a URL, a
// template, an expression, a script or a function is refused wherever it stands (`rules-are-data-only`). A refused
// rule is skipped and reported (`parseSupplyRules`), never applied more broadly than written. The parser evaluates no
// stored text: it compares values with patterns and lists written here.
//
// The lists of the conditions reuse the markup scope parser of pricing/rule-matcher.ts (`isScopeListField`,
// `parseCodeList`): the same fields and the same normalised codes, without the net bounds (`minNet`, `maxNet`) and the
// card brands, which a rule's conditions do not have; each code must then be one of its field (`CONDITION_CODES`).
//
// A reason names a field, or an unknown key when it reads as a field name (quoted and shortened, `keyName`); it never
// repeats a stored value.
//
// Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change
// it: the wording of the reasons, and the choices listed in the header of supply-rules.types.ts. 2026-11-30: accepted
// with the owner's go for wave 76 ("start the next development wave").
import { Money, type DecimalString } from "../../pricing/pricing.types";
import { isScopeListField, keyName, parseCodeList } from "../../pricing/rule-matcher";
import { isHook } from "../engine/actions";
import {
  AMOUNT_PATTERN,
  CONDITION_CODES,
  CONDITION_RANGE_FIELDS,
  CURRENCY_PATTERN,
  EFFECT_HOOKS,
  PERCENTAGE_PATTERN,
  RULE_BOUNDS,
  RULE_FIELDS,
  RULE_ID_PATTERN,
  RULE_REQUIRED_FIELDS,
  SAVING_PATTERN,
  SUPPLY_EFFECTS,
  SUPPLY_ID_PATTERN,
  type ConditionRangeField,
  type RefusedSupplyRule,
  type RuleAmount,
  type SupplyConditions,
  type SupplyEffect,
  type SupplyEffectKind,
  type SupplyRule,
} from "./supply-rules.types";

export type SupplyRuleParseResult =
  { readonly ok: true; readonly rule: SupplyRule } | { readonly ok: false; readonly reason: string };

/** The rules a list of stored rules gives, and those it refused. */
export interface ParsedSupplyRules {
  /** The rules that passed, in the order given, each frozen. */
  readonly rules: readonly SupplyRule[];
  /** The refused rules: skipped, never applied; the caller logs their ids and reasons, never their content. */
  readonly refused: readonly RefusedSupplyRule[];
}

/** A step of the parser: its value, or the reason it refuses. */
type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

const accept = <T>(value: T): Parsed<T> => ({ ok: true, value });
const refuse = (reason: string): { readonly ok: false; readonly reason: string } => ({ ok: false, reason });

/** A plain object (of `{}` or JSON), not an array, a function, a `Date` or an instance of another class. */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function own(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** A whole number inside `bounds`, both inclusive. */
function boundedInteger(
  value: unknown,
  bounds: { readonly min: number; readonly max: number },
  field: string,
): Parsed<number> {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    return refuse(`${field} is not a whole number`);
  }
  if (value < bounds.min || value > bounds.max) {
    return refuse(`${field} is outside ${bounds.min} to ${bounds.max}`);
  }
  return accept(value);
}

/** A calendar date `YYYY-MM-DD` that exists (no 30 February). */
function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    return false;
  }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** A bound of the active window: `null`, a valid `Date`, or a timestamp with a time zone. */
function windowBound(value: unknown, field: string): Parsed<Date | null> {
  if (value === null || value === undefined) {
    return accept(null);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? refuse(`${field} is not a valid date`)
      : accept(new Date(value.getTime()));
  }
  if (typeof value === "string") {
    const match = TIMESTAMP.exec(value);
    if (match !== null && match[1] !== undefined && isCalendarDate(match[1])) {
      const time = Date.parse(value);
      if (!Number.isNaN(time)) {
        return accept(new Date(time));
      }
    }
  }
  return refuse(`${field} is not a timestamp with a time zone`);
}

/** A decimal string of `pattern` inside `bounds` (both inclusive), compared as decimals. */
function boundedDecimal(
  value: unknown,
  pattern: RegExp,
  bounds: { readonly min: DecimalString; readonly max: DecimalString } | null,
  field: string,
): Parsed<DecimalString> {
  if (typeof value !== "string" || !pattern.test(value)) {
    return refuse(`${field} is not a decimal string`);
  }
  if (bounds !== null) {
    const decimal = new Money(value);
    if (decimal.lt(bounds.min) || decimal.gt(bounds.max)) {
      return refuse(`${field} is outside ${bounds.min} to ${bounds.max}`);
    }
  }
  return accept(value);
}

function currency(value: unknown, field: string): Parsed<string> {
  return typeof value === "string" && CURRENCY_PATTERN.test(value)
    ? accept(value)
    : refuse(`${field} is not a currency code`);
}

/** A key that reads as a field name; a reason quotes only such a key, so no other stored text reaches a log. */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The unknown key `key` for a reason: quoted (`keyName`) when it reads as a field name, else not repeated. */
function unknownName(key: string, what: string): string {
  return FIELD_NAME.test(key) ? `the unknown ${what} ${keyName(key)}` : `an unknown ${what}`;
}

/** The keys of `record` all in `allowed`, else the reason naming the first unknown one. */
function unknownKey(
  record: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): string | null {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      return `${where} has ${unknownName(key, "field")}`;
    }
  }
  return null;
}

// ---- Conditions ----------------------------------------------------------------------------------------------------

function isRangeField(key: string): key is ConditionRangeField {
  return (CONDITION_RANGE_FIELDS as readonly string[]).includes(key);
}

function isCodeOf(code: string, allowed: RegExp | readonly string[]): boolean {
  return allowed instanceof RegExp ? allowed.test(code) : allowed.includes(code);
}

function parseSupplyIds(value: unknown): Parsed<readonly string[]> {
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string" && SUPPLY_ID_PATTERN.test(item))
  ) {
    return refuse("conditions.supplyIds is not a list of supply ids");
  }
  if (value.length > RULE_BOUNDS.listLength) {
    return refuse(`conditions.supplyIds has more than ${RULE_BOUNDS.listLength} items`);
  }
  return accept(Object.freeze([...(value as string[])]));
}

function parseConditions(value: unknown): Parsed<SupplyConditions> {
  if (!isRecord(value)) {
    return refuse("conditions is not an object");
  }
  const conditions: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (isScopeListField(key)) {
      // The markup scope's list parser: an array of non-empty strings, normalised to codes.
      const codes = parseCodeList(field);
      if (codes === null || !codes.every((code) => isCodeOf(code, CONDITION_CODES[key]))) {
        return refuse(`conditions.${key} is not a list of codes of its field`);
      }
      if (codes.length > RULE_BOUNDS.listLength) {
        return refuse(`conditions.${key} has more than ${RULE_BOUNDS.listLength} items`);
      }
      conditions[key] = codes;
    } else if (!isRangeField(key)) {
      return refuse(`conditions has ${unknownName(key, "field")}`);
    } else if (field === null) {
      continue;
    } else if (key === "supplyIds") {
      const ids = parseSupplyIds(field);
      if (!ids.ok) {
        return ids;
      }
      conditions[key] = ids.value;
    } else if (key === "travelDateFrom" || key === "travelDateTo") {
      if (typeof field !== "string" || !isCalendarDate(field)) {
        return refuse(`conditions.${key} is not a date`);
      }
      conditions[key] = field;
    } else {
      const days = boundedInteger(field, RULE_BOUNDS.daysBeforeDeparture, `conditions.${key}`);
      if (!days.ok) {
        return days;
      }
      conditions[key] = days.value;
    }
  }
  const { travelDateFrom, travelDateTo, minDaysBeforeDeparture, maxDaysBeforeDeparture } =
    conditions as SupplyConditions;
  if (travelDateFrom !== undefined && travelDateTo !== undefined && travelDateFrom > travelDateTo) {
    return refuse("conditions.travelDateFrom is after conditions.travelDateTo");
  }
  if (
    minDaysBeforeDeparture !== undefined &&
    maxDaysBeforeDeparture !== undefined &&
    minDaysBeforeDeparture > maxDaysBeforeDeparture
  ) {
    return refuse("conditions.minDaysBeforeDeparture is above conditions.maxDaysBeforeDeparture");
  }
  return accept(Object.freeze(conditions) as SupplyConditions);
}

// ---- Effect --------------------------------------------------------------------------------------------------------

function isEffectKind(value: string): value is SupplyEffectKind {
  return (SUPPLY_EFFECTS as readonly string[]).includes(value);
}

/** The values each effect takes (supply-rules.types.ts, the effect table). */
const EFFECT_VALUES: { readonly [K in SupplyEffectKind]: readonly string[] } = Object.freeze({
  exclude_source: [],
  block_carrier: [],
  adjust_price: ["percentage", "amount", "currency"],
  prefer_source: ["supplyId", "minimumSaving", "currency"],
  set_share: ["percent"],
  set_deadline: ["milliseconds"],
});

function amountOf(
  values: Record<string, unknown>,
  amountField: string,
  where: string,
  signed: boolean,
): Parsed<RuleAmount> {
  const pattern = signed ? AMOUNT_PATTERN : SAVING_PATTERN;
  const amount = boundedDecimal(values[amountField], pattern, null, `${where}.${amountField}`);
  if (!amount.ok) {
    return amount;
  }
  const code = currency(values["currency"], `${where}.currency`);
  if (!code.ok) {
    return code;
  }
  return accept(Object.freeze({ amount: amount.value, currency: code.value }));
}

function parseEffectValues(kind: SupplyEffectKind, values: Record<string, unknown>): Parsed<SupplyEffect> {
  const where = `effect.${kind}`;
  switch (kind) {
    case "exclude_source":
    case "block_carrier":
      return accept(Object.freeze({ kind }));
    case "adjust_price": {
      const hasPercentage = own(values, "percentage");
      const hasAmount = own(values, "amount") || own(values, "currency");
      if (hasPercentage === hasAmount) {
        return refuse(`${where} takes either a percentage or an amount with its currency`);
      }
      if (hasPercentage) {
        const percentage = boundedDecimal(
          values["percentage"],
          PERCENTAGE_PATTERN,
          RULE_BOUNDS.adjustPercentage,
          `${where}.percentage`,
        );
        return percentage.ok
          ? accept(Object.freeze({ kind, percentage: percentage.value, amount: null }))
          : percentage;
      }
      const amount = amountOf(values, "amount", where, true);
      return amount.ok ? accept(Object.freeze({ kind, percentage: null, amount: amount.value })) : amount;
    }
    case "prefer_source": {
      const supplyId = values["supplyId"];
      if (typeof supplyId !== "string" || !SUPPLY_ID_PATTERN.test(supplyId)) {
        return refuse(`${where}.supplyId is not a supply id`);
      }
      const saving = amountOf(values, "minimumSaving", where, false);
      return saving.ok ? accept(Object.freeze({ kind, supplyId, minimumSaving: saving.value })) : saving;
    }
    case "set_share": {
      const percent = boundedInteger(values["percent"], RULE_BOUNDS.sharePercent, `${where}.percent`);
      return percent.ok ? accept(Object.freeze({ kind, percent: percent.value })) : percent;
    }
    case "set_deadline": {
      const milliseconds = boundedInteger(
        values["milliseconds"],
        RULE_BOUNDS.deadlineMilliseconds,
        `${where}.milliseconds`,
      );
      return milliseconds.ok
        ? accept(Object.freeze({ kind, milliseconds: milliseconds.value }))
        : milliseconds;
    }
  }
}

/** The stored effect: an object with exactly one key, a known effect, whose value holds that effect's values. */
function parseEffect(value: unknown): Parsed<SupplyEffect> {
  if (!isRecord(value)) {
    return refuse("effect is not an object");
  }
  const keys = Object.keys(value);
  if (keys.length !== 1) {
    return refuse(keys.length === 0 ? "the rule has no effect" : "a rule has exactly one effect");
  }
  const kind = keys[0] as string;
  if (!isEffectKind(kind)) {
    return refuse(`effect has ${unknownName(kind, "effect")}`);
  }
  const values = value[kind];
  if (!isRecord(values)) {
    return refuse(`effect.${kind} is not an object`);
  }
  const unknown = unknownKey(values, EFFECT_VALUES[kind], `effect.${kind}`);
  if (unknown !== null) {
    return refuse(unknown);
  }
  return parseEffectValues(kind, values);
}

/** Whether `effect` fits `hook` (`EFFECT_HOOKS`). */
export function effectFitsHook(effect: SupplyEffectKind, hook: string): boolean {
  return (EFFECT_HOOKS[effect] as readonly string[]).includes(hook);
}

// ---- The rule ------------------------------------------------------------------------------------------------------

/** A stored rule as a frozen `SupplyRule`, or the reason it is refused (see the file header). */
export function parseSupplyRule(value: unknown): SupplyRuleParseResult {
  if (!isRecord(value)) {
    return refuse("the rule is not an object");
  }
  const unknown = unknownKey(value, RULE_FIELDS, "the rule");
  if (unknown !== null) {
    return refuse(unknown);
  }
  for (const field of RULE_REQUIRED_FIELDS) {
    if (!own(value, field)) {
      return refuse(`the rule has no ${field}`);
    }
  }
  const id = value["id"];
  if (typeof id !== "string" || !RULE_ID_PATTERN.test(id)) {
    return refuse("id is not a prefixed id");
  }
  const version = boundedInteger(value["version"], RULE_BOUNDS.version, "version");
  if (!version.ok) {
    return version;
  }
  const hook = value["hook"];
  if (!isHook(hook)) {
    return refuse("hook is not one of the hooks");
  }
  const priority = boundedInteger(value["priority"], RULE_BOUNDS.priority, "priority");
  if (!priority.ok) {
    return priority;
  }
  const activeFrom = windowBound(value["activeFrom"], "activeFrom");
  if (!activeFrom.ok) {
    return activeFrom;
  }
  const activeUntil = windowBound(value["activeUntil"], "activeUntil");
  if (!activeUntil.ok) {
    return activeUntil;
  }
  if (
    activeFrom.value !== null &&
    activeUntil.value !== null &&
    activeFrom.value.getTime() >= activeUntil.value.getTime()
  ) {
    return refuse("activeFrom is not before activeUntil");
  }
  const conditions = parseConditions(value["conditions"]);
  if (!conditions.ok) {
    return conditions;
  }
  const effect = parseEffect(value["effect"]);
  if (!effect.ok) {
    return effect;
  }
  if (!effectFitsHook(effect.value.kind, hook)) {
    return refuse(`the effect ${effect.value.kind} does not fit the ${hook} hook`);
  }
  if (effect.value.kind === "block_carrier" && (conditions.value.carriers ?? []).length === 0) {
    return refuse("the effect block_carrier needs conditions.carriers");
  }
  return {
    ok: true,
    rule: Object.freeze({
      id,
      version: version.value,
      hook,
      conditions: conditions.value,
      effect: effect.value,
      priority: priority.value,
      activeFrom: activeFrom.value,
      activeUntil: activeUntil.value,
    }),
  };
}

/** The stored id of a refused rule when it is a well-formed id; `null` otherwise, so no stored text is repeated. */
function refusedId(value: unknown): string | null {
  if (!isRecord(value)) {
    return null;
  }
  const id = value["id"];
  return typeof id === "string" && RULE_ID_PATTERN.test(id) ? id : null;
}

/** Every stored rule parsed: those that pass, and those refused with their reasons, which are skipped. */
export function parseSupplyRules(values: readonly unknown[]): ParsedSupplyRules {
  const rules: SupplyRule[] = [];
  const refused: RefusedSupplyRule[] = [];
  for (const value of values) {
    const parsed = parseSupplyRule(value);
    if (parsed.ok) {
      rules.push(parsed.rule);
    } else {
      refused.push(Object.freeze({ id: refusedId(value), reason: parsed.reason }));
    }
  }
  return Object.freeze({ rules: Object.freeze(rules), refused: Object.freeze(refused) });
}
