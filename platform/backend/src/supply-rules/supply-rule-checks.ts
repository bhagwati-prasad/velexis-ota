// The checks of a supply rule's content that the contract's closed schemas leave to the service (PBE-089 step 3; plan
// §4.3; the rule model of the OTA backend, OBE-189, ota/backend/src/supply/rules/supply-rules.types.ts). The schemas of
// the platform document close the lists: the hooks (`SupplyRuleHook`), the condition fields (`SupplyRuleConditions`)
// and the effects (`SupplyRuleEffect`), with the patterns and enums of their values, so an unknown field, hook, effect
// or code never reaches this file. What one schema cannot say is checked here, so that the OTA backend's parser accepts
// every rule the platform stores:
//
//   - exactly one effect, and one that fits the rule's hook (`EFFECT_HOOK`, the column "Fits the hook" of OBE-189);
//   - `block_carrier` only with `conditions.carriers`;
//   - `adjust_price` with either a `percentage` or an `amount` with its `currency`;
//   - the numbers inside the model's bounds (`SUPPLY_RULE_BOUNDS`, as OBE-189's `RULE_BOUNDS`);
//   - a calendar date in each travel date, the travel dates, the days and the active window in order.
//
// Each problem is one field error (`path`, a JSON pointer into the request; `code`; `message`), never a stored or sent
// value. The ownership of the sources and the OTAs (step 4) needs the database: SupplyRulesService checks it. The
// backends share no code (PBE-089 step 3): these lists are written here again, and PBE-088 ties both to the generated
// platform types.
//
// Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change
// it: the field errors' paths, codes and messages, and the names of this file's exports. 2026-12-01: accepted with the
// owner's go for wave 78.
import type { components } from "@velexis/api-types/platform";
import type { FieldError } from "@velexis/errors";

export type SupplyRuleHook = components["schemas"]["SupplyRuleHook"];
export type SupplyRuleConditions = components["schemas"]["SupplyRuleConditions"];
export type SupplyRuleEffect = components["schemas"]["SupplyRuleEffect"];
export type SupplyRuleEffectKind = keyof SupplyRuleEffect & string;

/** The content of a rule that a create or a change sends: everything but the environment, the state and the reason. */
export interface SupplyRuleContent {
  readonly hook: SupplyRuleHook;
  readonly conditions: SupplyRuleConditions;
  readonly effect: SupplyRuleEffect;
  readonly priority: number;
  readonly activeFrom?: string | null | undefined;
  readonly activeUntil?: string | null | undefined;
}

/** The hooks of ADR-0030 item 29, in the order of plan §4.3. */
export const SUPPLY_RULE_HOOKS: readonly SupplyRuleHook[] = Object.freeze([
  "pre-action",
  "post-action",
  "post-merge",
]);

/** The hook each effect fits (OBE-189's `EFFECT_HOOKS`: one hook per effect). */
export const EFFECT_HOOK: Readonly<Record<SupplyRuleEffectKind, SupplyRuleHook>> = Object.freeze({
  exclude_source: "pre-action",
  set_deadline: "pre-action",
  block_carrier: "post-action",
  adjust_price: "post-action",
  prefer_source: "post-merge",
  set_share: "post-merge",
});

/** The effects, in the order of plan §4.3. */
export const SUPPLY_RULE_EFFECTS: readonly SupplyRuleEffectKind[] = Object.freeze([
  "exclude_source",
  "block_carrier",
  "adjust_price",
  "prefer_source",
  "set_share",
  "set_deadline",
]);

/** The bounds of the rule model (OBE-189's `RULE_BOUNDS`), both inclusive. */
export const SUPPLY_RULE_BOUNDS = Object.freeze({
  priority: Object.freeze({ min: 0, max: 100_000 }),
  daysBeforeDeparture: Object.freeze({ min: 0, max: 365 }),
  sharePercent: Object.freeze({ min: 0, max: 100 }),
  deadlineMilliseconds: Object.freeze({ min: 1_000, max: 30_000 }),
  /** `adjust_price.percentage`, as a decimal: −100 to 1000. */
  adjustPercentage: Object.freeze({ min: "-100", max: "1000" }),
});

/** A decimal string of at most 4 decimals as an integer of ten-thousandths, so bounds compare exactly. */
export function tenThousandths(value: string): bigint {
  const match = /^(-?)([0-9]+)(?:\.([0-9]{1,4}))?$/.exec(value);
  if (match === null) {
    throw new TypeError("tenThousandths: not a decimal string of at most 4 decimals");
  }
  const units = BigInt(match[2] ?? "0") * 10_000n + BigInt((match[3] ?? "").padEnd(4, "0"));
  return match[1] === "-" ? -units : units;
}

/** A calendar date `YYYY-MM-DD` that exists (no 30 February). */
export function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    return false;
  }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const fieldError = (path: string, code: string, message: string): FieldError => ({ path, code, message });

function boundedInteger(
  value: number | undefined,
  bounds: { readonly min: number; readonly max: number },
  path: string,
): FieldError[] {
  if (value === undefined) {
    return [];
  }
  return Number.isSafeInteger(value) && value >= bounds.min && value <= bounds.max
    ? []
    : [fieldError(path, "out_of_bounds", `Use a whole number from ${bounds.min} to ${bounds.max}.`)];
}

/** The effect's problems: exactly one, one that fits the hook, and its values. */
function effectErrors(content: SupplyRuleContent): FieldError[] {
  const kinds = Object.keys(content.effect) as SupplyRuleEffectKind[];
  if (kinds.length !== 1) {
    return [fieldError("/effect", "one_effect", "Give exactly one effect.")];
  }
  const kind = kinds[0] as SupplyRuleEffectKind;
  const errors: FieldError[] = [];
  if (EFFECT_HOOK[kind] !== content.hook) {
    errors.push(
      fieldError(`/effect/${kind}`, "effect_hook", `This effect fits the ${EFFECT_HOOK[kind]} hook only.`),
    );
  }
  const { effect } = content;
  if (effect.block_carrier !== undefined && (content.conditions.carriers ?? []).length === 0) {
    errors.push(fieldError("/conditions/carriers", "carriers_required", "Name the carriers to block."));
  }
  if (effect.adjust_price !== undefined) {
    const { percentage, amount, currency } = effect.adjust_price;
    const byAmount = amount !== undefined || currency !== undefined;
    if ((percentage !== undefined) === byAmount) {
      errors.push(
        fieldError(
          "/effect/adjust_price",
          "percentage_or_amount",
          "Give either a percentage or an amount with its currency.",
        ),
      );
    } else if (percentage !== undefined) {
      const value = tenThousandths(percentage);
      const { min, max } = SUPPLY_RULE_BOUNDS.adjustPercentage;
      if (value < tenThousandths(min) || value > tenThousandths(max)) {
        errors.push(
          fieldError(
            "/effect/adjust_price/percentage",
            "out_of_bounds",
            `Use a percentage from ${min} to ${max}.`,
          ),
        );
      }
    } else if (amount === undefined || currency === undefined) {
      const missing = amount === undefined ? "amount" : "currency";
      errors.push(
        fieldError(`/effect/adjust_price/${missing}`, "required", "Give the amount with its currency."),
      );
    }
  }
  if (effect.set_share !== undefined) {
    errors.push(
      ...boundedInteger(
        effect.set_share.percent,
        SUPPLY_RULE_BOUNDS.sharePercent,
        "/effect/set_share/percent",
      ),
    );
  }
  if (effect.set_deadline !== undefined) {
    errors.push(
      ...boundedInteger(
        effect.set_deadline.milliseconds,
        SUPPLY_RULE_BOUNDS.deadlineMilliseconds,
        "/effect/set_deadline/milliseconds",
      ),
    );
  }
  return errors;
}

/** The conditions' problems: the dates, the days and their order. */
function conditionErrors(conditions: SupplyRuleConditions): FieldError[] {
  const errors: FieldError[] = [];
  const { travelDateFrom, travelDateTo, minDaysBeforeDeparture, maxDaysBeforeDeparture } = conditions;
  const dates: Array<[string | undefined, string]> = [
    [travelDateFrom, "/conditions/travelDateFrom"],
    [travelDateTo, "/conditions/travelDateTo"],
  ];
  for (const [date, path] of dates) {
    if (date !== undefined && !isCalendarDate(date)) {
      errors.push(fieldError(path, "date", "Use a calendar date, YYYY-MM-DD."));
    }
  }
  if (
    travelDateFrom !== undefined &&
    travelDateTo !== undefined &&
    isCalendarDate(travelDateFrom) &&
    isCalendarDate(travelDateTo) &&
    travelDateFrom > travelDateTo
  ) {
    errors.push(
      fieldError("/conditions/travelDateTo", "order", "Use a date on or after the first travel date."),
    );
  }
  const days = SUPPLY_RULE_BOUNDS.daysBeforeDeparture;
  const minErrors = boundedInteger(minDaysBeforeDeparture, days, "/conditions/minDaysBeforeDeparture");
  const maxErrors = boundedInteger(maxDaysBeforeDeparture, days, "/conditions/maxDaysBeforeDeparture");
  errors.push(...minErrors, ...maxErrors);
  if (
    minErrors.length === 0 &&
    maxErrors.length === 0 &&
    minDaysBeforeDeparture !== undefined &&
    maxDaysBeforeDeparture !== undefined &&
    minDaysBeforeDeparture > maxDaysBeforeDeparture
  ) {
    errors.push(
      fieldError(
        "/conditions/maxDaysBeforeDeparture",
        "order",
        "Use at least as many days as the minimum before departure.",
      ),
    );
  }
  return errors;
}

/** The active window's problem: its start comes before its end. */
function windowErrors(content: SupplyRuleContent): FieldError[] {
  const { activeFrom, activeUntil } = content;
  if (activeFrom === undefined || activeFrom === null || activeUntil === undefined || activeUntil === null) {
    return [];
  }
  return Date.parse(activeFrom) < Date.parse(activeUntil)
    ? []
    : [fieldError("/activeUntil", "order", "End the active window after its start.")];
}

/**
 * Every problem of a rule's content that the schemas leave to the service (see the file header), in the order of the
 * request's fields; empty when the content is a rule the OTA backend's parser accepts.
 */
export function supplyRuleContentErrors(content: SupplyRuleContent): FieldError[] {
  return [
    ...conditionErrors(content.conditions),
    ...effectErrors(content),
    ...boundedInteger(content.priority, SUPPLY_RULE_BOUNDS.priority, "/priority"),
    ...windowErrors(content),
  ];
}
