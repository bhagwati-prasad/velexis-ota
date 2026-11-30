// The parser of the supply rules (OBE-189): rules are data only (`rules-are-data-only`), an unknown field is refused
// with a reason, a rule has exactly one effect that fits its hook, every number stays inside its bounds in code, and a
// parsed rule keeps its version. The matching is in supply-rule-matcher.test.ts.
import { describe, expect, it } from "vitest";
import { HOOKS } from "../engine/actions";
import { effectFitsHook, parseSupplyRule, parseSupplyRules } from "./supply-rule-parser";
import { EFFECT_HOOKS, RULE_BOUNDS, SUPPLY_EFFECTS, type SupplyEffectKind } from "./supply-rules.types";

const RULE_ID = "rul_01JABCDEFGHJKMNPQRSTVWXYZ0";
const SUP_A = "sup_0123456789ABCDEF";

type Stored = Record<string, unknown>;

/** A valid stored rule of each effect, at the hook it fits. */
const VALID: { readonly [K in SupplyEffectKind]: Stored } = {
  exclude_source: { hook: "pre-action", effect: { exclude_source: {} } },
  set_deadline: { hook: "pre-action", effect: { set_deadline: { milliseconds: 8_000 } } },
  block_carrier: { hook: "post-action", effect: { block_carrier: {} }, conditions: { carriers: ["XX"] } },
  adjust_price: { hook: "post-action", effect: { adjust_price: { percentage: "2.5000" } } },
  prefer_source: {
    hook: "post-merge",
    effect: { prefer_source: { supplyId: SUP_A, minimumSaving: "10.00", currency: "EUR" } },
  },
  set_share: { hook: "post-merge", effect: { set_share: { percent: 40 } } },
};

/** Every condition field with a valid value. */
const FULL_CONDITIONS: Stored = {
  origins: ["CDG"],
  destinations: ["JFK"],
  originCountries: ["FR"],
  destinationCountries: ["US"],
  carriers: ["AF"],
  cabins: ["ECONOMY"],
  travelerTypes: ["ADULT"],
  tripTypes: ["round_trip"],
  sources: ["GDS"],
  channels: ["storefront"],
  supplyIds: [SUP_A],
  travelDateFrom: "2026-12-01",
  travelDateTo: "2026-12-31",
  minDaysBeforeDeparture: 0,
  maxDaysBeforeDeparture: 365,
};

function stored(kind: SupplyEffectKind, overrides: Stored = {}): Stored {
  return {
    id: RULE_ID,
    version: 3,
    conditions: {},
    priority: 100,
    activeFrom: null,
    activeUntil: null,
    ...VALID[kind],
    ...overrides,
  };
}

function refusal(value: unknown): string {
  const result = parseSupplyRule(value);
  if (result.ok) {
    throw new Error("expected a refusal");
  }
  return result.reason;
}

/** A copy of `rule` with the value at `path` (dot-separated) replaced. */
function withValue(rule: Stored, path: readonly string[], value: unknown): Stored {
  const copy = structuredClone(rule);
  let target: Record<string, unknown> = copy;
  for (const key of path.slice(0, -1)) {
    target = target[key] as Record<string, unknown>;
  }
  target[path[path.length - 1] as string] = value;
  return copy;
}

describe("parseSupplyRule: each effect", () => {
  it("parses a rule of each effect of plan §4.3 with its values, at the hook it fits [OBE-189 AC2]", () => {
    expect(parseSupplyRule(stored("exclude_source"))).toMatchObject({
      ok: true,
      rule: { hook: "pre-action", effect: { kind: "exclude_source" } },
    });
    expect(parseSupplyRule(stored("set_deadline"))).toMatchObject({
      ok: true,
      rule: { hook: "pre-action", effect: { kind: "set_deadline", milliseconds: 8_000 } },
    });
    expect(parseSupplyRule(stored("block_carrier"))).toMatchObject({
      ok: true,
      rule: { hook: "post-action", effect: { kind: "block_carrier" }, conditions: { carriers: ["XX"] } },
    });
    expect(parseSupplyRule(stored("adjust_price"))).toMatchObject({
      ok: true,
      rule: { hook: "post-action", effect: { kind: "adjust_price", percentage: "2.5000", amount: null } },
    });
    expect(
      parseSupplyRule(
        stored("adjust_price", { effect: { adjust_price: { amount: "-5.25", currency: "EUR" } } }),
      ),
    ).toMatchObject({
      ok: true,
      rule: {
        effect: { kind: "adjust_price", percentage: null, amount: { amount: "-5.25", currency: "EUR" } },
      },
    });
    expect(parseSupplyRule(stored("prefer_source"))).toMatchObject({
      ok: true,
      rule: {
        hook: "post-merge",
        effect: {
          kind: "prefer_source",
          supplyId: SUP_A,
          minimumSaving: { amount: "10.00", currency: "EUR" },
        },
      },
    });
    expect(parseSupplyRule(stored("set_share"))).toMatchObject({
      ok: true,
      rule: { hook: "post-merge", effect: { kind: "set_share", percent: 40 } },
    });
  });

  it("knows exactly the six effects of plan §4.3, each fitting one hook", () => {
    expect([...SUPPLY_EFFECTS].sort()).toEqual(
      [
        "adjust_price",
        "block_carrier",
        "exclude_source",
        "prefer_source",
        "set_deadline",
        "set_share",
      ].sort(),
    );
    expect(EFFECT_HOOKS).toEqual({
      exclude_source: ["pre-action"],
      set_deadline: ["pre-action"],
      block_carrier: ["post-action"],
      adjust_price: ["post-action"],
      prefer_source: ["post-merge"],
      set_share: ["post-merge"],
    });
  });

  it("parses every condition field, the codes normalised and the supply ids kept exactly", () => {
    const result = parseSupplyRule(
      stored("exclude_source", {
        conditions: { ...FULL_CONDITIONS, origins: [" cdg "], cabins: ["economy"] },
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      rule: {
        conditions: {
          ...FULL_CONDITIONS,
          origins: ["CDG"],
          cabins: ["ECONOMY"],
          tripTypes: ["ROUND_TRIP"],
          channels: ["STOREFRONT"],
          supplyIds: [SUP_A],
        },
      },
    });
  });

  it("reads null range conditions and window bounds as absent, and takes a Date or a timestamp with a zone", () => {
    const result = parseSupplyRule(
      stored("exclude_source", {
        conditions: { travelDateFrom: null, maxDaysBeforeDeparture: null },
        activeFrom: new Date("2026-12-01T00:00:00.000Z"),
        activeUntil: "2026-12-31T23:00:00+01:00",
      }),
    );
    expect(result.ok && result.rule.conditions).toEqual({});
    expect(result.ok && result.rule.activeFrom?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(result.ok && result.rule.activeUntil?.toISOString()).toBe("2026-12-31T22:00:00.000Z");
    expect(
      parseSupplyRule(stored("exclude_source", { activeFrom: undefined, activeUntil: undefined })),
    ).toMatchObject({
      ok: true,
      rule: { activeFrom: null, activeUntil: null },
    });
  });

  it("answers a frozen rule", () => {
    const result = parseSupplyRule(stored("adjust_price", { conditions: { carriers: ["AF"] } }));
    if (!result.ok) {
      throw new Error(result.reason);
    }
    expect(Object.isFrozen(result.rule)).toBe(true);
    expect(Object.isFrozen(result.rule.conditions)).toBe(true);
    expect(Object.isFrozen(result.rule.conditions.carriers)).toBe(true);
    expect(Object.isFrozen(result.rule.effect)).toBe(true);
  });
});

describe("parseSupplyRule: rules are data only", () => {
  const STORED_CODE = {
    url: "https://rules.example.test/apply",
    template: "{{ offer.price * 2 }}",
    expression: "price > 100 && carrier == 'AF'",
    script: "<script>alert(1)</script>",
  };

  /** Every field of a stored rule, by path, with the valid rule it belongs to. */
  const FIELDS: ReadonlyArray<readonly [SupplyEffectKind, readonly string[]]> = [
    ...["id", "version", "hook", "conditions", "effect", "priority", "activeFrom", "activeUntil"].map(
      (field) => ["exclude_source", [field]] as const,
    ),
    ...Object.keys(FULL_CONDITIONS).map((field) => ["exclude_source", ["conditions", field]] as const),
    // The values of each effect, as a whole and one by one.
    ...SUPPLY_EFFECTS.map((kind) => [kind, ["effect", kind]] as const),
    ["set_deadline", ["effect", "set_deadline", "milliseconds"]],
    ["adjust_price", ["effect", "adjust_price", "percentage"]],
    ["prefer_source", ["effect", "prefer_source", "supplyId"]],
    ["prefer_source", ["effect", "prefer_source", "minimumSaving"]],
    ["prefer_source", ["effect", "prefer_source", "currency"]],
    ["set_share", ["effect", "set_share", "percent"]],
  ];

  function base(kind: SupplyEffectKind): Stored {
    return stored(kind, kind === "exclude_source" ? { conditions: FULL_CONDITIONS } : {});
  }

  it("rules-are-data-only: a URL, a template, an expression and a script in every field are refused [OBE-189 AC1]", () => {
    for (const [kind, path] of FIELDS) {
      expect(parseSupplyRule(base(kind)).ok, path.join(".")).toBe(true);
      for (const [name, text] of Object.entries(STORED_CODE)) {
        for (const value of [text, [text]]) {
          const result = parseSupplyRule(withValue(base(kind), path, value));
          expect(result.ok, `${name} in ${path.join(".")}`).toBe(false);
          expect(JSON.stringify(result), `${name} in ${path.join(".")}`).not.toContain(text);
        }
      }
    }
    const fixed = stored("adjust_price", { effect: { adjust_price: { amount: "5.00", currency: "EUR" } } });
    expect(parseSupplyRule(fixed).ok).toBe(true);
    for (const [name, text] of Object.entries(STORED_CODE)) {
      for (const field of ["amount", "currency"]) {
        for (const value of [text, [text]]) {
          const result = parseSupplyRule(withValue(fixed, ["effect", "adjust_price", field], value));
          expect(result.ok, `${name} in effect.adjust_price.${field}`).toBe(false);
          expect(JSON.stringify(result)).not.toContain(text);
        }
      }
    }
  });

  it("rules-are-data-only: stored code as a key, an effect or a function is refused [OBE-189 AC1]", () => {
    const code = "{{ constructor.constructor('return process')() }}";
    for (const rule of [
      { ...stored("exclude_source"), [code]: true },
      stored("exclude_source", { conditions: { [code]: ["AF"] } }),
      stored("exclude_source", { effect: { [code]: {} } }),
      stored("set_share", { effect: { set_share: { percent: 40, [code]: 1 } } }),
    ]) {
      const result = parseSupplyRule(rule);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(code);
    }
    const run = (): string => "applied";
    for (const [kind, path] of FIELDS) {
      expect(parseSupplyRule(withValue(base(kind), path, run)).ok, path.join(".")).toBe(false);
    }
    expect(parseSupplyRule(stored("exclude_source", { conditions: new Date() })).ok).toBe(false);
    expect(parseSupplyRule(run)).toEqual({ ok: false, reason: "the rule is not an object" });
  });

  it("refuses an unknown field with a reason: of the rule, of its conditions and of its effect [OBE-189 AC1]", () => {
    expect(refusal({ ...stored("exclude_source"), script: "x" })).toBe(
      'the rule has the unknown field "script"',
    );
    expect(refusal(stored("exclude_source", { effects: [] }))).toBe(
      'the rule has the unknown field "effects"',
    );
    expect(refusal(stored("exclude_source", { conditions: { routes: ["CDG-JFK"] } }))).toBe(
      'conditions has the unknown field "routes"',
    );
    // The markup scope's net bounds and card brands are not conditions of a supply rule.
    for (const field of ["minNet", "maxNet", "cardBrands"]) {
      expect(refusal(stored("exclude_source", { conditions: { [field]: null } }))).toBe(
        `conditions has the unknown field "${field}"`,
      );
    }
    expect(refusal(stored("set_share", { effect: { set_share: { percent: 40, supplyId: SUP_A } } }))).toBe(
      'effect.set_share has the unknown field "supplyId"',
    );
    expect(refusal(stored("exclude_source", { effect: { exclude_source: { supplyId: SUP_A } } }))).toBe(
      'effect.exclude_source has the unknown field "supplyId"',
    );
    expect(refusal({ ...stored("exclude_source"), ["a b"]: 1 })).toBe("the rule has an unknown field");
  });

  it("refuses an unknown hook or effect, and a missing field", () => {
    expect(refusal(stored("exclude_source", { hook: "pre-request" }))).toBe("hook is not one of the hooks");
    expect(refusal(stored("exclude_source", { effect: { reorder: {} } }))).toBe(
      'effect has the unknown effect "reorder"',
    );
    for (const field of ["id", "version", "hook", "conditions", "effect", "priority"]) {
      const rule = Object.fromEntries(
        Object.entries(stored("exclude_source")).filter(([key]) => key !== field),
      );
      expect(refusal(rule)).toBe(`the rule has no ${field}`);
    }
    expect(refusal(stored("exclude_source", { effect: {} }))).toBe("the rule has no effect");
  });

  it("refuses ids that are not prefixed ids, and keeps supply ids exact", () => {
    for (const id of [
      "",
      "rul_short",
      "RUL_01JABCDEFGHJKMNPQRSTVWXYZ0",
      "rul_01JABCDEFGHJKMNPQRSTVWXYZI",
      42,
    ]) {
      expect(refusal(stored("exclude_source", { id }))).toBe("id is not a prefixed id");
    }
    for (const supplyId of ["sup_0123456789abcdef", "sup_0123456789ABCDE", "SUP_0123456789ABCDEF"]) {
      expect(refusal(stored("exclude_source", { conditions: { supplyIds: [supplyId] } }))).toBe(
        "conditions.supplyIds is not a list of supply ids",
      );
      expect(
        refusal(
          stored("prefer_source", {
            effect: { prefer_source: { supplyId, minimumSaving: "1", currency: "EUR" } },
          }),
        ),
      ).toBe("effect.prefer_source.supplyId is not a supply id");
    }
  });

  it("refuses a code outside its field's list or pattern", () => {
    for (const [field, value] of [
      ["origins", "PARIS"],
      ["originCountries", "FRA"],
      ["carriers", "A"],
      ["cabins", "COACH"],
      ["travelerTypes", "INFANT"],
      ["tripTypes", "open_jaw"],
      ["sources", "WEB"],
      ["channels", "api"],
    ] as const) {
      expect(refusal(stored("exclude_source", { conditions: { [field]: [value] } }))).toBe(
        `conditions.${field} is not a list of codes of its field`,
      );
    }
    expect(refusal(stored("exclude_source", { conditions: { origins: [""] } }))).toBe(
      "conditions.origins is not a list of codes of its field",
    );
    expect(refusal(stored("exclude_source", { conditions: { origins: "CDG" } }))).toBe(
      "conditions.origins is not a list of codes of its field",
    );
  });
});

describe("parseSupplyRule: one effect that fits its hook", () => {
  it("refuses a second effect [OBE-189 AC2]", () => {
    expect(
      refusal(
        stored("exclude_source", { effect: { exclude_source: {}, set_deadline: { milliseconds: 5_000 } } }),
      ),
    ).toBe("a rule has exactly one effect");
    expect(refusal(stored("exclude_source", { effect: [{ exclude_source: {} }] }))).toBe(
      "effect is not an object",
    );
  });

  it("refuses every effect at a hook it does not fit [OBE-189 AC2]", () => {
    for (const kind of SUPPLY_EFFECTS) {
      for (const hook of HOOKS) {
        const result = parseSupplyRule(stored(kind, { hook }));
        const fits = (EFFECT_HOOKS[kind] as readonly string[]).includes(hook);
        expect(result.ok, `${kind} at ${hook}`).toBe(fits);
        expect(effectFitsHook(kind, hook)).toBe(fits);
        if (!result.ok) {
          expect(result.reason).toBe(`the effect ${kind} does not fit the ${hook} hook`);
        }
      }
    }
  });

  it("refuses a price change at post-merge [OBE-189 AC2]", () => {
    expect(refusal(stored("adjust_price", { hook: "post-merge" }))).toBe(
      "the effect adjust_price does not fit the post-merge hook",
    );
  });

  it("refuses adjust_price with both or neither of a percentage and an amount", () => {
    for (const values of [
      {},
      { percentage: "1", amount: "1", currency: "EUR" },
      { percentage: "1", currency: "EUR" },
    ]) {
      expect(refusal(stored("adjust_price", { effect: { adjust_price: values } }))).toBe(
        "effect.adjust_price takes either a percentage or an amount with its currency",
      );
    }
    expect(refusal(stored("adjust_price", { effect: { adjust_price: { amount: "5.00" } } }))).toBe(
      "effect.adjust_price.currency is not a currency code",
    );
  });

  it("refuses block_carrier without the condition carriers", () => {
    for (const conditions of [{}, { carriers: [] }]) {
      expect(refusal(stored("block_carrier", { conditions }))).toBe(
        "the effect block_carrier needs conditions.carriers",
      );
    }
  });
});

describe("parseSupplyRule: bounds in code", () => {
  const INTEGERS: ReadonlyArray<
    readonly [SupplyEffectKind, readonly string[], { min: number; max: number }]
  > = [
    ["exclude_source", ["version"], RULE_BOUNDS.version],
    ["exclude_source", ["priority"], RULE_BOUNDS.priority],
    ["exclude_source", ["conditions", "minDaysBeforeDeparture"], RULE_BOUNDS.daysBeforeDeparture],
    ["exclude_source", ["conditions", "maxDaysBeforeDeparture"], RULE_BOUNDS.daysBeforeDeparture],
    ["set_share", ["effect", "set_share", "percent"], RULE_BOUNDS.sharePercent],
    ["set_deadline", ["effect", "set_deadline", "milliseconds"], RULE_BOUNDS.deadlineMilliseconds],
  ];

  it("takes each whole number at its bounds and refuses one past them or not whole", () => {
    expect(RULE_BOUNDS).toMatchObject({
      version: { min: 1, max: 2_147_483_647 },
      priority: { min: 0, max: 100_000 },
      daysBeforeDeparture: { min: 0, max: 365 },
      sharePercent: { min: 0, max: 100 },
      deadlineMilliseconds: { min: 1_000, max: 30_000 },
    });
    for (const [kind, path, { min, max }] of INTEGERS) {
      const rule = stored(kind, { conditions: {} });
      const name = path.join(".");
      expect(parseSupplyRule(withValue(rule, path, min)).ok, `${name} = min`).toBe(true);
      expect(parseSupplyRule(withValue(rule, path, max)).ok, `${name} = max`).toBe(true);
      expect(refusal(withValue(rule, path, min - 1))).toBe(`${name} is outside ${min} to ${max}`);
      expect(refusal(withValue(rule, path, max + 1))).toBe(`${name} is outside ${min} to ${max}`);
      // A null range condition reads as absent (above); every other field refuses null.
      for (const value of [min + 0.5, String(min), Number.NaN, ...(path[0] === "conditions" ? [] : [null])]) {
        expect(refusal(withValue(rule, path, value)), `${name} = ${String(value)}`).toBe(
          `${name} is not a whole number`,
        );
      }
    }
  });

  it("takes the percentage of adjust_price from -100 to 1000 with four decimals", () => {
    const rule = (percentage: unknown): Stored =>
      stored("adjust_price", { effect: { adjust_price: { percentage } } });
    for (const percentage of ["-100", "1000", "0", "12.3456", "-99.9999"]) {
      expect(parseSupplyRule(rule(percentage)).ok, percentage).toBe(true);
    }
    for (const percentage of ["-100.0001", "1000.0001", "1001"]) {
      expect(refusal(rule(percentage))).toBe("effect.adjust_price.percentage is outside -100 to 1000");
    }
    for (const percentage of ["1.23456", "1e2", " 1", 5, "10000"]) {
      expect(refusal(rule(percentage))).toBe("effect.adjust_price.percentage is not a decimal string");
    }
  });

  it("takes an amount of at most ten digits and four decimals, and a minimum saving that is not negative", () => {
    const fixed = (amount: string): Stored =>
      stored("adjust_price", { effect: { adjust_price: { amount, currency: "EUR" } } });
    expect(parseSupplyRule(fixed("9999999999.9999")).ok).toBe(true);
    expect(parseSupplyRule(fixed("-9999999999.9999")).ok).toBe(true);
    for (const amount of ["99999999999", "1.00001", "1,00"]) {
      expect(refusal(fixed(amount))).toBe("effect.adjust_price.amount is not a decimal string");
    }
    const saving = (minimumSaving: string): Stored =>
      stored("prefer_source", {
        effect: { prefer_source: { supplyId: SUP_A, minimumSaving, currency: "EUR" } },
      });
    expect(parseSupplyRule(saving("0")).ok).toBe(true);
    expect(refusal(saving("-1.00"))).toBe("effect.prefer_source.minimumSaving is not a decimal string");
    expect(
      refusal(
        stored("prefer_source", { effect: { prefer_source: { supplyId: SUP_A, minimumSaving: "1" } } }),
      ),
    ).toBe("effect.prefer_source.currency is not a currency code");
  });

  it("takes at most 250 items in a condition list", () => {
    const codes = (count: number): string[] => Array.from({ length: count }, () => "CDG");
    const ids = (count: number): string[] => Array.from({ length: count }, () => SUP_A);
    expect(parseSupplyRule(stored("exclude_source", { conditions: { origins: codes(250) } })).ok).toBe(true);
    expect(refusal(stored("exclude_source", { conditions: { origins: codes(251) } }))).toBe(
      "conditions.origins has more than 250 items",
    );
    expect(parseSupplyRule(stored("exclude_source", { conditions: { supplyIds: ids(250) } })).ok).toBe(true);
    expect(refusal(stored("exclude_source", { conditions: { supplyIds: ids(251) } }))).toBe(
      "conditions.supplyIds has more than 250 items",
    );
  });

  it("refuses dates that do not exist, timestamps without a zone and ranges out of order", () => {
    expect(refusal(stored("exclude_source", { conditions: { travelDateFrom: "2026-02-30" } }))).toBe(
      "conditions.travelDateFrom is not a date",
    );
    expect(refusal(stored("exclude_source", { conditions: { travelDateTo: "2026-12-01T00:00:00Z" } }))).toBe(
      "conditions.travelDateTo is not a date",
    );
    for (const activeFrom of [
      "2026-12-01T00:00:00",
      "2026-02-30T00:00:00Z",
      "2026-12-01T24:00:00Z",
      1_765_000_000_000,
    ]) {
      expect(refusal(stored("exclude_source", { activeFrom }))).toBe(
        "activeFrom is not a timestamp with a time zone",
      );
    }
    expect(refusal(stored("exclude_source", { activeUntil: new Date(Number.NaN) }))).toBe(
      "activeUntil is not a valid date",
    );
    expect(
      refusal(
        stored("exclude_source", { activeFrom: "2026-12-01T00:00:00Z", activeUntil: "2026-12-01T00:00:00Z" }),
      ),
    ).toBe("activeFrom is not before activeUntil");
    expect(
      refusal(
        stored("exclude_source", {
          conditions: { travelDateFrom: "2026-12-02", travelDateTo: "2026-12-01" },
        }),
      ),
    ).toBe("conditions.travelDateFrom is after conditions.travelDateTo");
    expect(
      refusal(
        stored("exclude_source", { conditions: { minDaysBeforeDeparture: 8, maxDaysBeforeDeparture: 7 } }),
      ),
    ).toBe("conditions.minDaysBeforeDeparture is above conditions.maxDaysBeforeDeparture");
  });
});

describe("parseSupplyRules", () => {
  it("keeps each rule's version, so a priced offer can pin it [OBE-189]", () => {
    const parsed = parseSupplyRules([
      stored("exclude_source", { version: 1 }),
      stored("adjust_price", { id: "rul_01JABCDEFGHJKMNPQRSTVWXYZ1", version: 7 }),
    ]);
    expect(parsed.rules.map((rule) => [rule.id, rule.version])).toEqual([
      [RULE_ID, 1],
      ["rul_01JABCDEFGHJKMNPQRSTVWXYZ1", 7],
    ]);
    expect(parsed.refused).toEqual([]);
  });

  it("skips a refused rule and reports it by its id and reason, never by its content", () => {
    const parsed = parseSupplyRules([
      stored("exclude_source"),
      stored("adjust_price", { id: "rul_01JABCDEFGHJKMNPQRSTVWXYZ2", hook: "post-merge" }),
      stored("exclude_source", { id: "javascript:alert(1)" }),
      "<script>alert(1)</script>",
    ]);
    expect(parsed.rules.map((rule) => rule.id)).toEqual([RULE_ID]);
    expect(parsed.refused).toEqual([
      {
        id: "rul_01JABCDEFGHJKMNPQRSTVWXYZ2",
        reason: "the effect adjust_price does not fit the post-merge hook",
      },
      { id: null, reason: "id is not a prefixed id" },
      { id: null, reason: "the rule is not an object" },
    ]);
    expect(JSON.stringify(parsed.refused)).not.toContain("alert");
  });
});
