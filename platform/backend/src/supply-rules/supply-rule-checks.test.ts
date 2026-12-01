// The content checks of a supply rule (PBE-089 step 3): what the closed schemas of the contract leave to the service.
// Each case changes one value of a valid rule and expects exactly its field error, so a rule the platform stores is
// one the OTA backend's parser (OBE-189) accepts; the bounds are pinned to those of the rule model.
import { describe, expect, it } from "vitest";
import {
  EFFECT_HOOK,
  SUPPLY_RULE_BOUNDS,
  SUPPLY_RULE_EFFECTS,
  SUPPLY_RULE_HOOKS,
  isCalendarDate,
  supplyRuleContentErrors,
  tenThousandths,
  type SupplyRuleContent,
} from "./supply-rule-checks";

const valid: SupplyRuleContent = {
  hook: "post-action",
  conditions: { carriers: ["LX"], travelDateFrom: "2027-05-01", travelDateTo: "2027-05-01" },
  effect: { adjust_price: { percentage: "2.5" } },
  priority: 100,
  activeFrom: "2027-04-01T00:00:00Z",
  activeUntil: "2027-04-01T00:00:01Z",
};

const codesOf = (content: SupplyRuleContent): Array<[string, string]> =>
  supplyRuleContentErrors(content).map((error) => [error.path, error.code]);

describe("supplyRuleContentErrors", () => {
  it("[PBE-089 AC1] accepts a valid rule, its bounds included", () => {
    expect(codesOf(valid)).toEqual([]);
    for (const content of [
      { ...valid, priority: 0 },
      { ...valid, priority: 100_000 },
      { ...valid, effect: { adjust_price: { percentage: "-100" } } },
      { ...valid, effect: { adjust_price: { percentage: "1000" } } },
      { ...valid, effect: { adjust_price: { amount: "-5", currency: "EUR" } } },
      { ...valid, hook: "post-merge" as const, effect: { set_share: { percent: 0 } } },
      { ...valid, hook: "post-merge" as const, effect: { set_share: { percent: 100 } } },
      { ...valid, hook: "pre-action" as const, effect: { set_deadline: { milliseconds: 1_000 } } },
      { ...valid, hook: "pre-action" as const, effect: { set_deadline: { milliseconds: 30_000 } } },
      { ...valid, hook: "pre-action" as const, effect: { exclude_source: {} } },
      { ...valid, conditions: { carriers: ["LX"], minDaysBeforeDeparture: 0, maxDaysBeforeDeparture: 365 } },
      { ...valid, conditions: { carriers: ["LX"], minDaysBeforeDeparture: 7, maxDaysBeforeDeparture: 7 } },
      { ...valid, activeFrom: null, activeUntil: "2027-04-01T00:00:00Z" },
    ]) {
      expect(codesOf(content), JSON.stringify(content)).toEqual([]);
    }
  });

  it.each([
    ["no effect", { ...valid, effect: {} }, [["/effect", "one_effect"]]],
    [
      "a second effect",
      { ...valid, effect: { adjust_price: { percentage: "1" }, block_carrier: {} } },
      [["/effect", "one_effect"]],
    ],
    [
      "a price change at post-merge",
      { ...valid, hook: "post-merge" },
      [["/effect/adjust_price", "effect_hook"]],
    ],
    [
      "a share at post-action",
      { ...valid, effect: { set_share: { percent: 5 } } },
      [["/effect/set_share", "effect_hook"]],
    ],
    [
      "block_carrier without carriers",
      { ...valid, conditions: {}, effect: { block_carrier: {} } },
      [["/conditions/carriers", "carriers_required"]],
    ],
    [
      "a percentage and an amount",
      { ...valid, effect: { adjust_price: { percentage: "1", amount: "2", currency: "EUR" } } },
      [["/effect/adjust_price", "percentage_or_amount"]],
    ],
    [
      "neither",
      { ...valid, effect: { adjust_price: {} } },
      [["/effect/adjust_price", "percentage_or_amount"]],
    ],
    [
      "an amount without its currency",
      { ...valid, effect: { adjust_price: { amount: "2" } } },
      [["/effect/adjust_price/currency", "required"]],
    ],
    [
      "a percentage under -100",
      { ...valid, effect: { adjust_price: { percentage: "-100.0001" } } },
      [["/effect/adjust_price/percentage", "out_of_bounds"]],
    ],
    [
      "a percentage over 1000",
      { ...valid, effect: { adjust_price: { percentage: "1000.0001" } } },
      [["/effect/adjust_price/percentage", "out_of_bounds"]],
    ],
    ["a priority under 0", { ...valid, priority: -1 }, [["/priority", "out_of_bounds"]]],
    ["a priority over 100000", { ...valid, priority: 100_001 }, [["/priority", "out_of_bounds"]]],
    ["a priority that is no whole number", { ...valid, priority: 1.5 }, [["/priority", "out_of_bounds"]]],
    [
      "a share over 100",
      { ...valid, hook: "post-merge", effect: { set_share: { percent: 101 } } },
      [["/effect/set_share/percent", "out_of_bounds"]],
    ],
    [
      "a deadline under 1000",
      { ...valid, hook: "pre-action", effect: { set_deadline: { milliseconds: 999 } } },
      [["/effect/set_deadline/milliseconds", "out_of_bounds"]],
    ],
    [
      "a deadline over 30000",
      { ...valid, hook: "pre-action", effect: { set_deadline: { milliseconds: 30_001 } } },
      [["/effect/set_deadline/milliseconds", "out_of_bounds"]],
    ],
    [
      "days over 365",
      { ...valid, conditions: { carriers: ["LX"], maxDaysBeforeDeparture: 366 } },
      [["/conditions/maxDaysBeforeDeparture", "out_of_bounds"]],
    ],
    [
      "days under 0",
      { ...valid, conditions: { carriers: ["LX"], minDaysBeforeDeparture: -1 } },
      [["/conditions/minDaysBeforeDeparture", "out_of_bounds"]],
    ],
    [
      "days out of order",
      { ...valid, conditions: { carriers: ["LX"], minDaysBeforeDeparture: 8, maxDaysBeforeDeparture: 7 } },
      [["/conditions/maxDaysBeforeDeparture", "order"]],
    ],
    [
      "travel dates out of order",
      {
        ...valid,
        conditions: { carriers: ["LX"], travelDateFrom: "2027-05-02", travelDateTo: "2027-05-01" },
      },
      [["/conditions/travelDateTo", "order"]],
    ],
    [
      "a date that does not exist",
      { ...valid, conditions: { carriers: ["LX"], travelDateFrom: "2027-02-30" } },
      [["/conditions/travelDateFrom", "date"]],
    ],
    [
      "a window that ends at its start",
      { ...valid, activeUntil: "2027-04-01T00:00:00Z" },
      [["/activeUntil", "order"]],
    ],
  ] as const)("[PBE-089 AC1] refuses %s with its field error", (_name, content, expected) => {
    expect(codesOf(content as SupplyRuleContent)).toEqual(expected);
  });

  it("[PBE-089] keeps the lists and bounds of the rule model of the OTA backend (OBE-189)", () => {
    expect(SUPPLY_RULE_HOOKS).toEqual(["pre-action", "post-action", "post-merge"]);
    expect(SUPPLY_RULE_EFFECTS).toEqual([
      "exclude_source",
      "block_carrier",
      "adjust_price",
      "prefer_source",
      "set_share",
      "set_deadline",
    ]);
    expect(EFFECT_HOOK).toEqual({
      exclude_source: "pre-action",
      set_deadline: "pre-action",
      block_carrier: "post-action",
      adjust_price: "post-action",
      prefer_source: "post-merge",
      set_share: "post-merge",
    });
    expect(SUPPLY_RULE_BOUNDS).toEqual({
      priority: { min: 0, max: 100_000 },
      daysBeforeDeparture: { min: 0, max: 365 },
      sharePercent: { min: 0, max: 100 },
      deadlineMilliseconds: { min: 1_000, max: 30_000 },
      adjustPercentage: { min: "-100", max: "1000" },
    });
    expect([tenThousandths("-100"), tenThousandths("2.5"), tenThousandths("0.0001")]).toEqual([
      -1_000_000n,
      25_000n,
      1n,
    ]);
    expect([isCalendarDate("2028-02-29"), isCalendarDate("2027-02-29"), isCalendarDate("2027-5-1")]).toEqual([
      true,
      false,
      false,
    ]);
  });
});
