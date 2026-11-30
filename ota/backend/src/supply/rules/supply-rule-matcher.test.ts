// The matcher of the supply rules (OBE-189 step 6): each condition matches as written (the "any of" lists of the
// markup scope, the supply sources, the travel dates and the days before departure, at their bounds), inside the
// active window, in order of priority then id; a matched rule keeps its version. The parsing is in
// supply-rule-parser.test.ts.
import { describe, expect, it } from "vitest";
import { ACTION_POLICIES } from "../engine/actions";
import { conditionsMatch, matchSupplyRules, supplyRuleFacts } from "./supply-rule-matcher";
import { parseSupplyRule } from "./supply-rule-parser";
import {
  EFFECT_HOOKS,
  SUPPLY_EFFECTS,
  type SupplyConditions,
  type SupplyRule,
  type SupplyRuleFacts,
  type SupplyRuleFactsInput,
} from "./supply-rules.types";

const AT = new Date("2026-11-30T23:30:00.000Z");
const SUP_A = "sup_0123456789ABCDEF";
const SUP_B = "sup_GHJKMNPQRSTVWXYZ";

/** The facts of a round trip CDG → JFK of 2 adults and a child on AF and KL, departing on 2026-12-10. */
const INPUT: SupplyRuleFactsInput = Object.freeze({
  at: AT,
  supplyId: SUP_A,
  codes: {
    origins: ["CDG"],
    destinations: ["JFK"],
    originCountries: ["FR"],
    destinationCountries: ["US"],
    carriers: ["AF", "kl"],
    cabins: ["ECONOMY"],
    travelerTypes: ["ADULT", "CHILD"],
    tripTypes: ["round_trip"],
    sources: ["GDS"],
    channels: ["storefront", null],
  },
  departureDate: "2026-12-10",
});

const FACTS = supplyRuleFacts(INPUT);

function facts(overrides: Partial<SupplyRuleFactsInput> = {}): SupplyRuleFacts {
  return supplyRuleFacts({ ...INPUT, ...overrides });
}

let next = 0;

/** A parsed rule: data as the parser answers it, so the matcher never sees a shape the parser would refuse. */
function rule(overrides: Record<string, unknown> = {}): SupplyRule {
  next += 1;
  const result = parseSupplyRule({
    id: `rul_01JABCDEFGHJKMNPQRSTVWX${String(next).padStart(3, "0")}`,
    version: 1,
    hook: "pre-action",
    conditions: {},
    effect: { exclude_source: {} },
    priority: 100,
    ...overrides,
  });
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.rule;
}

const matches = (conditions: Record<string, unknown>, onFacts: SupplyRuleFacts = FACTS): boolean =>
  conditionsMatch(rule({ conditions }).conditions, onFacts);

describe("supplyRuleFacts", () => {
  it("normalises the codes and counts the days before departure from the UTC date of the instant", () => {
    expect(FACTS.lists.carriers).toEqual(new Set(["AF", "KL"]));
    expect(FACTS.lists.channels).toEqual(new Set(["STOREFRONT"]));
    expect(FACTS.lists.tripTypes).toEqual(new Set(["ROUND_TRIP"]));
    // 2026-11-30 (UTC) to 2026-12-10: ten days, whatever the time of day.
    expect(FACTS.daysBeforeDeparture).toBe(10);
    expect(facts({ at: new Date("2026-11-30T00:00:00.000Z") }).daysBeforeDeparture).toBe(10);
    expect(facts({ departureDate: "2026-11-30" }).daysBeforeDeparture).toBe(0);
    expect(facts({ departureDate: null }).daysBeforeDeparture).toBeNull();
    expect(Object.isFrozen(FACTS)).toBe(true);
  });

  it("counts a departure today at an origin west of UTC as 0 days, never fewer", () => {
    // 2026-12-01T02:00Z is still 2026-11-30 in Los Angeles, where a same-day departure is not in the past.
    const sameDayWest = facts({ at: new Date("2026-12-01T02:00:00.000Z"), departureDate: "2026-11-30" });
    expect(sameDayWest.daysBeforeDeparture).toBe(0);
    expect(matches({ minDaysBeforeDeparture: 0, maxDaysBeforeDeparture: 0 }, sameDayWest)).toBe(true);
    expect(matches({ minDaysBeforeDeparture: 1 }, sameDayWest)).toBe(false);
  });

  it("throws on a departure date that is not a date", () => {
    for (const departureDate of ["2026-02-30", "10/12/2026", ""]) {
      expect(() => facts({ departureDate })).toThrow(RangeError);
    }
  });
});

describe("conditionsMatch", () => {
  it("matches an empty rule against every facts", () => {
    expect(matches({})).toBe(true);
    expect(matches({}, facts({ supplyId: null, departureDate: null, codes: {} }))).toBe(true);
  });

  it("matches each list of the markup scope by any of its codes, and no list a fact lacks [OBE-189 AC3]", () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["origins", "CDG", "ORY"],
      ["destinations", "JFK", "EWR"],
      ["originCountries", "FR", "DE"],
      ["destinationCountries", "US", "CA"],
      ["carriers", "KL", "LH"],
      ["cabins", "ECONOMY", "BUSINESS"],
      ["travelerTypes", "CHILD", "SENIOR"],
      ["tripTypes", "round_trip", "one_way"],
      ["sources", "GDS", "NDC"],
      ["channels", "storefront", "console"],
    ];
    for (const [field, hit, miss] of cases) {
      expect(matches({ [field]: [miss, hit] }), `${field} any of`).toBe(true);
      expect(matches({ [field]: [miss] }), `${field} none`).toBe(false);
      expect(matches({ [field]: [] }), `${field} empty`).toBe(true);
      expect(matches({ [field]: [hit] }, facts({ codes: {} })), `${field} without facts`).toBe(false);
    }
  });

  it("matches the supply sources a rule names, exactly, and a rule that names none for every source [OBE-189 AC3]", () => {
    expect(matches({ supplyIds: [SUP_A] })).toBe(true);
    expect(matches({ supplyIds: [SUP_B, SUP_A] })).toBe(true);
    expect(matches({ supplyIds: [SUP_B] })).toBe(false);
    expect(matches({ supplyIds: [SUP_A] }, facts({ supplyId: null }))).toBe(false);
    expect(matches({ supplyIds: [SUP_A] }, facts({ supplyId: SUP_A.toLowerCase() }))).toBe(false);
    expect(matches({ supplyIds: [] }, facts({ supplyId: SUP_B }))).toBe(true);
    expect(matches({}, facts({ supplyId: SUP_B }))).toBe(true);
  });

  it("matches the travel dates at their bounds, both inclusive [OBE-189 AC3]", () => {
    expect(matches({ travelDateFrom: "2026-12-10" })).toBe(true);
    expect(matches({ travelDateFrom: "2026-12-11" })).toBe(false);
    expect(matches({ travelDateTo: "2026-12-10" })).toBe(true);
    expect(matches({ travelDateTo: "2026-12-09" })).toBe(false);
    expect(matches({ travelDateFrom: "2026-12-10", travelDateTo: "2026-12-10" })).toBe(true);
    expect(matches({ travelDateFrom: "2026-12-01", travelDateTo: "2026-12-31" })).toBe(true);
    expect(matches({ travelDateFrom: "2026-12-01" }, facts({ departureDate: null }))).toBe(false);
    expect(matches({ travelDateTo: "2026-12-31" }, facts({ departureDate: null }))).toBe(false);
    // Across a year: dates compare as dates.
    expect(matches({ travelDateFrom: "2026-12-31" }, facts({ departureDate: "2027-01-01" }))).toBe(true);
  });

  it("matches the days before departure at their bounds, both inclusive [OBE-189 AC3]", () => {
    expect(matches({ minDaysBeforeDeparture: 10 })).toBe(true);
    expect(matches({ minDaysBeforeDeparture: 11 })).toBe(false);
    expect(matches({ maxDaysBeforeDeparture: 10 })).toBe(true);
    expect(matches({ maxDaysBeforeDeparture: 9 })).toBe(false);
    expect(matches({ minDaysBeforeDeparture: 10, maxDaysBeforeDeparture: 10 })).toBe(true);
    expect(matches({ minDaysBeforeDeparture: 0 }, facts({ departureDate: "2026-11-30" }))).toBe(true);
    expect(matches({ maxDaysBeforeDeparture: 365 }, facts({ departureDate: null }))).toBe(false);
    expect(matches({ minDaysBeforeDeparture: 0 }, facts({ departureDate: null }))).toBe(false);
  });

  it("needs every condition to match", () => {
    const all: Record<string, unknown> = {
      origins: ["CDG"],
      carriers: ["AF"],
      supplyIds: [SUP_A],
      travelDateFrom: "2026-12-01",
      maxDaysBeforeDeparture: 30,
    };
    expect(matches(all)).toBe(true);
    expect(matches({ ...all, origins: ["ORY"] })).toBe(false);
    expect(matches({ ...all, supplyIds: [SUP_B] })).toBe(false);
    expect(matches({ ...all, travelDateFrom: "2026-12-11" })).toBe(false);
    expect(matches({ ...all, maxDaysBeforeDeparture: 9 })).toBe(false);
  });

  it("reads conditions as given, also those built without the parser", () => {
    const conditions: SupplyConditions = { carriers: ["af"] };
    expect(conditionsMatch(conditions, FACTS)).toBe(true);
  });
});

describe("matchSupplyRules", () => {
  it("answers the matching rules inside their window, by priority, then id [OBE-189]", () => {
    const late = rule({ priority: 200 });
    const firstById = rule({ id: "rul_01JABCDEFGHJKMNPQRSTVWX0A0", priority: 50 });
    const secondById = rule({ id: "rul_01JABCDEFGHJKMNPQRSTVWX0B0", priority: 50 });
    const other = rule({ priority: 1, conditions: { supplyIds: [SUP_B] } });
    const started = rule({ priority: 60, activeFrom: AT.toISOString() });
    const ended = rule({ priority: 70, activeUntil: AT.toISOString() });
    const notYet = rule({ priority: 80, activeFrom: new Date(AT.getTime() + 1).toISOString() });
    const open = rule({ priority: 90, activeUntil: new Date(AT.getTime() + 1).toISOString() });
    expect(
      matchSupplyRules([late, secondById, other, ended, started, notYet, firstById, open], FACTS).map(
        (r) => r.id,
      ),
    ).toEqual([firstById.id, secondById.id, started.id, open.id, late.id]);
  });

  it("answers only the rules of one effect when asked", () => {
    const exclude = rule({ priority: 2 });
    const deadline = rule({ priority: 1, effect: { set_deadline: { milliseconds: 5_000 } } });
    const share = rule({ priority: 3, hook: "post-merge", effect: { set_share: { percent: 50 } } });
    expect(matchSupplyRules([exclude, deadline, share], FACTS, "exclude_source")).toEqual([exclude]);
    expect(matchSupplyRules([exclude, deadline, share], FACTS, "set_share")).toEqual([share]);
    expect(matchSupplyRules([exclude, deadline, share], FACTS).map((r) => r.effect.kind)).toEqual([
      "set_deadline",
      "exclude_source",
      "set_share",
    ]);
  });

  it("keeps a matched rule's id and version, which a priced offer pins [OBE-189]", () => {
    const priced = rule({
      version: 12,
      hook: "post-action",
      effect: { adjust_price: { percentage: "3" } },
      conditions: { supplyIds: [SUP_A] },
    });
    const [matched] = matchSupplyRules([priced], FACTS, "adjust_price");
    expect(matched).toBe(priced);
    expect(matched?.version).toBe(12);
    expect(Object.isFrozen(matchSupplyRules([priced], FACTS))).toBe(true);
  });
});

describe("the effect table against the engine", () => {
  it("binds every effect to a hook point that Search may change, and no price change to post-merge", () => {
    for (const effect of SUPPLY_EFFECTS) {
      for (const hook of EFFECT_HOOKS[effect]) {
        expect(ACTION_POLICIES.search.hooks[hook], `${effect} at ${hook}`).toBe("change");
      }
    }
    expect(EFFECT_HOOKS.adjust_price).not.toContain("post-merge");
  });
});
