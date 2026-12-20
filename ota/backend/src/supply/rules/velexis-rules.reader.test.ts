// The reader of Velexis's supply rules (PBE-088 step 4) against a fake platform cache: the cached rows become rules
// with the parser of OBE-189, each source written back as its current supply id; a refused row is skipped and logged by
// its id, never with its content; a rule whose source is not a Velexis source of the environment with a current id is
// refused rather than applied more broadly; and an offer's old supply id finds its source's current id, so a rule
// still matches it. The same against PostgreSQL and Redis is in test/integration/supply/velexis-rules-read.int.test.ts.
// 2026-12-20 (FIX-W90-RULES-MEMO): one read looks each source up once and its rules share the answer, nothing is kept
// across reads, and a look-up that fails still fails the read.
import { AppError } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import type { PlatformCache } from "../../tenancy/platform-cache";
import type { PlatformSupplyRule, PlatformSupplySource } from "../../tenancy/platform-read.types";
import { matchSupplyRules, supplyRuleFacts } from "./supply-rule-matcher";
import type { RefusedSupplyRule, SupplyRule } from "./supply-rules.types";
import { VelexisSupplyRulesReader } from "./velexis-rules.reader";

const TENANT = "ten_01M4T9E68084G7ZWYRD6Z1RV0W";
const RULE_ID = "rul_01M4TAC3D4E5F6G7H8J9K0M1N2";
const OTHER_RULE_ID = "rul_01M4TAC3D4E5F6G7H8J9K0M1N3";
const SOURCE_A = "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9Y";
const SOURCE_B = "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9Z";
const SOURCE_C = "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9X";
const CURRENT_A = "sup_7K3QX9M2V8TB4N6H";
const OLD_A = "sup_2M4N6P8R0T2V4X6Z";
const CURRENT_B = "sup_9ABCDEFGHJKMNPQR";
const ROTATED_A = "sup_5W8Y1C4E7G0J3M6P";
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A distinct well-formed rule id for each index below 1024. */
const ruleIdOf = (index: number): string =>
  `rul_01M4TAC3D4E5F6G7H8J9K0M1${CROCKFORD.charAt(Math.floor(index / 32))}${CROCKFORD.charAt(index % 32)}`;

const source = (id: string, supplyId: string | null, overrides: Partial<PlatformSupplySource> = {}) =>
  Object.freeze({
    id,
    supplier: "pkfare",
    environment: "test" as const,
    credentialSource: "velexis" as const,
    tenantId: null,
    salesStop: null,
    supplyId,
    supplierAccountId: null,
    ...overrides,
  });

const rule = (overrides: Partial<PlatformSupplyRule> = {}): PlatformSupplyRule =>
  Object.freeze({
    id: RULE_ID,
    version: 2,
    hook: "pre-action",
    conditions: { origins: ["MAD"] },
    effect: { exclude_source: {} },
    priority: 10,
    activeFrom: null,
    activeUntil: null,
    sources: [{ role: "condition", supplySourceId: SOURCE_A }],
    ...overrides,
  });

function harness(
  rows: readonly PlatformSupplyRule[],
  sources: Readonly<Record<string, PlatformSupplySource | null>> = {
    [SOURCE_A]: source(SOURCE_A, CURRENT_A),
    [SOURCE_B]: source(SOURCE_B, CURRENT_B),
  },
) {
  const ids: Record<string, string> = { [CURRENT_A]: SOURCE_A, [OLD_A]: SOURCE_A, [CURRENT_B]: SOURCE_B };
  const cache = {
    velexisSupplyRules: vi.fn(() => Promise.resolve(rows)),
    supplySource: vi.fn((id: string) => Promise.resolve(sources[id] ?? null)),
    supplySourceOfId: vi.fn((supplyId: string) =>
      Promise.resolve(
        ids[supplyId] === undefined
          ? null
          : { supplyId, supplySourceId: ids[supplyId], current: supplyId !== OLD_A },
      ),
    ),
  };
  const logger = { setContext: vi.fn(), warn: vi.fn() };
  const reader = new VelexisSupplyRulesReader(
    cache as unknown as PlatformCache,
    logger as unknown as PinoLogger,
  );
  return { reader, cache, logger };
}

describe("VelexisSupplyRulesReader.rules (PBE-088)", () => {
  it("[PBE-088] turns the cached rows into rules, the sources written back as their current supply ids", async () => {
    const { reader, cache, logger } = harness([
      rule(),
      rule({
        id: OTHER_RULE_ID,
        hook: "post-merge",
        conditions: {},
        effect: { prefer_source: { minimumSaving: "5.00", currency: "EUR" } },
        priority: 20,
        sources: [
          { role: "condition", supplySourceId: SOURCE_A },
          { role: "condition", supplySourceId: SOURCE_B },
          { role: "preferred", supplySourceId: SOURCE_B },
        ],
      }),
    ]);

    const { rules, refused } = await reader.rules(TENANT, "test");

    expect(cache.velexisSupplyRules).toHaveBeenCalledWith(TENANT, "test");
    expect(refused).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(
      rules.map(({ id, version, hook, conditions, effect, priority }) => ({
        id,
        version,
        hook,
        conditions,
        effect,
        priority,
      })),
    ).toEqual([
      {
        id: RULE_ID,
        version: 2,
        hook: "pre-action",
        conditions: { origins: ["MAD"], supplyIds: [CURRENT_A] },
        effect: { kind: "exclude_source" },
        priority: 10,
      },
      {
        id: OTHER_RULE_ID,
        version: 2,
        hook: "post-merge",
        conditions: { supplyIds: [CURRENT_A, CURRENT_B] },
        effect: {
          kind: "prefer_source",
          supplyId: CURRENT_B,
          minimumSaving: { amount: "5.00", currency: "EUR" },
        },
        priority: 20,
      },
    ]);
  });

  it("[PBE-088] skips a refused row and logs it by its id and the parser's reason, never its content", async () => {
    const marker = "https://evil.example/MARKER-7f3a";
    const { reader, logger } = harness([
      rule({ conditions: { origins: ["MAD"], minNet: marker } }),
      rule({ id: OTHER_RULE_ID, effect: { exclude_source: {}, block_carrier: {} } }),
      rule({ id: "not-a-rule-id", hook: marker }),
      rule({ id: "rul_01M4TAC3D4E5F6G7H8J9K0M1N4" }),
    ]);

    const { rules, refused } = await reader.rules(TENANT, "test");

    expect(rules.map((parsed) => parsed.id)).toEqual(["rul_01M4TAC3D4E5F6G7H8J9K0M1N4"]);
    expect(refused).toEqual([
      { id: RULE_ID, reason: 'conditions has the unknown field "minNet"' },
      { id: OTHER_RULE_ID, reason: "a rule has exactly one effect" },
      { id: null, reason: "id is not a prefixed id" },
    ]);
    expect(logger.warn.mock.calls).toEqual(
      refused.map((entry) => [{ ruleId: entry.id, reason: entry.reason }, "supply_rules.rule_refused"]),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("MARKER-7f3a");
  });

  it("[PBE-088] refuses a rule whose source is not a Velexis source of the environment with a current supply id", async () => {
    const cases: ReadonlyArray<readonly [string, PlatformSupplySource | null]> = [
      ["unknown", null],
      ["no current id", source(SOURCE_A, null)],
      ["other environment", source(SOURCE_A, CURRENT_A, { environment: "live" })],
      ["an OTA's own source", source(SOURCE_A, CURRENT_A, { credentialSource: "tenant", tenantId: TENANT })],
      // Not a row the database's owner rule lets through, but the reader refuses it on its own too.
      ["an own source without its OTA", source(SOURCE_A, CURRENT_A, { credentialSource: "tenant" })],
    ];
    for (const [name, sourceA] of cases) {
      const { reader } = harness([rule()], { [SOURCE_A]: sourceA, [SOURCE_B]: source(SOURCE_B, CURRENT_B) });
      const { rules, refused } = await reader.rules(TENANT, "test");
      expect([name, rules]).toEqual([name, []]);
      expect([name, refused]).toEqual([
        name,
        [
          {
            id: RULE_ID,
            reason:
              "a source of the rule is not a Velexis source of the environment with a current supply id",
          },
        ],
      ]);
    }
  });

  it("[PBE-088] refuses source ids stored outside the sources, an unknown role and a preferred source without prefer_source", async () => {
    const { reader } = harness([
      rule({ conditions: { supplyIds: [CURRENT_A] }, sources: [] }),
      rule({
        id: OTHER_RULE_ID,
        hook: "post-merge",
        effect: { prefer_source: { supplyId: CURRENT_B, minimumSaving: "1", currency: "EUR" } },
        sources: [],
      }),
      rule({ id: "rul_01M4TAC3D4E5F6G7H8J9K0M1N4", sources: [{ role: "owner", supplySourceId: SOURCE_A }] }),
      rule({
        id: "rul_01M4TAC3D4E5F6G7H8J9K0M1N5",
        sources: [{ role: "preferred", supplySourceId: SOURCE_B }],
      }),
      rule({
        id: "rul_01M4TAC3D4E5F6G7H8J9K0M1N6",
        hook: "post-merge",
        effect: { prefer_source: { minimumSaving: "1", currency: "EUR" } },
        sources: [],
      }),
    ]);

    const { rules, refused } = await reader.rules(TENANT, "test");

    expect(rules).toEqual([]);
    expect(refused.map((entry) => entry.reason)).toEqual([
      "conditions.supplyIds is stored in the rule's sources, not in its conditions",
      "effect.prefer_source.supplyId is stored in the rule's sources, not in its effect",
      "a source of the rule has an unknown role",
      "the rule's preferred source does not fit its effect",
      "effect.prefer_source.supplyId is not a supply id",
    ]);
  });

  it("[PBE-088] keeps a rule without sources as stored: it names no source, so it is not narrowed to one", async () => {
    const { reader, cache } = harness([rule({ sources: [] })]);

    const { rules } = await reader.rules(TENANT, "test");

    expect(rules.map((parsed) => parsed.conditions)).toEqual([{ origins: ["MAD"] }]);
    expect(cache.supplySource).not.toHaveBeenCalled();
  });
});

describe("VelexisSupplyRulesReader.currentSupplyIdOf (PBE-088)", () => {
  it("[PBE-088 AC3] finds the current supply id of an old id's source, so a rule still matches the offer", async () => {
    const { reader } = harness([rule()]);

    expect(await reader.currentSupplyIdOf(OLD_A)).toBe(CURRENT_A);
    expect(await reader.currentSupplyIdOf(CURRENT_A)).toBe(CURRENT_A);
    expect(await reader.currentSupplyIdOf(CURRENT_B)).toBe(CURRENT_B);

    const { rules } = await reader.rules(TENANT, "test");
    const facts = (supplyId: string | null) =>
      supplyRuleFacts({
        at: new Date("2026-12-01T12:00:00Z"),
        supplyId,
        codes: { origins: ["MAD"] },
        departureDate: "2027-01-15",
      });
    expect(matchSupplyRules(rules, facts(await reader.currentSupplyIdOf(OLD_A))).map((r) => r.id)).toEqual([
      RULE_ID,
    ]);
    // The old id itself is not one of the rule's ids: without the look-up the rule would miss the offer.
    expect(matchSupplyRules(rules, facts(OLD_A))).toEqual([]);
    expect(matchSupplyRules(rules, facts(await reader.currentSupplyIdOf(CURRENT_B)))).toEqual([]);
  });

  it("[PBE-088] answers null for an unknown id, a source without a current id, and a value that is no supply id", async () => {
    const { reader, cache } = harness([], { [SOURCE_A]: source(SOURCE_A, null) });

    expect(await reader.currentSupplyIdOf("sup_ZZZZZZZZZZZZZZZZ")).toBeNull();
    expect(await reader.currentSupplyIdOf(OLD_A)).toBeNull();
    cache.supplySourceOfId.mockClear();
    expect(await reader.currentSupplyIdOf("sup_lower_case_id1")).toBeNull();
    expect(await reader.currentSupplyIdOf("ssr_01M4TAAN1P2Q3R4S5T6V7W8X9Y")).toBeNull();
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
  });
});

/**
 * What the reader answers when every row is read on its own (one reader per row, so no row can share another's
 * look-up): the rules, the refusals and the sources looked up, in order. The reader before FIX-W90-RULES-MEMO looked
 * each rule's sources up for that rule alone, so this is what it answered for the same rows.
 */
async function readRuleByRule(
  rows: readonly PlatformSupplyRule[],
  sources?: Readonly<Record<string, PlatformSupplySource | null>>,
) {
  const rules: SupplyRule[] = [];
  const refused: RefusedSupplyRule[] = [];
  const looked: string[] = [];
  for (const row of rows) {
    const { reader, cache } = harness([row], sources);
    const answer = await reader.rules(TENANT, "test");
    rules.push(...answer.rules);
    refused.push(...answer.refused);
    looked.push(...cache.supplySource.mock.calls.map(([id]) => id));
  }
  return { rules, refused, looked };
}

const NOT_A_VELEXIS_SOURCE =
  "a source of the rule is not a Velexis source of the environment with a current supply id";

describe("VelexisSupplyRulesReader.rules: one look-up per source per read (FIX-W90-RULES-MEMO)", () => {
  it("[FIX-W90-RULES-MEMO] looks a source that 100 rules name up once per read, and again on the next read", async () => {
    const rows = Array.from({ length: 100 }, (_, index) => rule({ id: ruleIdOf(index), priority: index }));
    const sources: Record<string, PlatformSupplySource | null> = { [SOURCE_A]: source(SOURCE_A, CURRENT_A) };
    const { reader, cache, logger } = harness(rows, sources);

    const first = await reader.rules(TENANT, "test");

    expect(cache.supplySource.mock.calls).toEqual([[SOURCE_A]]);
    expect(first.refused).toEqual([]);
    expect(first.rules.map((parsed) => [parsed.id, parsed.conditions.supplyIds])).toEqual(
      rows.map((row) => [row.id, [CURRENT_A]]),
    );

    // A rotation's event deletes `supply:src:`: the next read looks the source up again and sees its new id.
    sources[SOURCE_A] = source(SOURCE_A, ROTATED_A);
    const second = await reader.rules(TENANT, "test");

    expect(cache.supplySource.mock.calls).toEqual([[SOURCE_A], [SOURCE_A]]);
    expect(second.refused).toEqual([]);
    expect(second.rules.map((parsed) => [parsed.id, parsed.conditions.supplyIds])).toEqual(
      rows.map((row) => [row.id, [ROTATED_A]]),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("[FIX-W90-RULES-MEMO] looks each of two sources up once, in the rules' order, and answers what rule-by-rule reads answer", async () => {
    const rows = [
      rule({ id: ruleIdOf(0), sources: [{ role: "condition", supplySourceId: SOURCE_B }] }),
      rule({ id: ruleIdOf(1) }),
      rule({
        id: ruleIdOf(2),
        sources: [
          { role: "condition", supplySourceId: SOURCE_A },
          { role: "condition", supplySourceId: SOURCE_B },
        ],
      }),
      rule({
        id: ruleIdOf(3),
        hook: "post-merge",
        conditions: {},
        effect: { prefer_source: { minimumSaving: "5.00", currency: "EUR" } },
        sources: [{ role: "preferred", supplySourceId: SOURCE_B }],
      }),
    ];
    const { reader, cache, logger } = harness(rows);

    const { rules, refused } = await reader.rules(TENANT, "test");

    expect(cache.supplySource.mock.calls).toEqual([[SOURCE_B], [SOURCE_A]]);
    expect(refused).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(
      rules.map(({ id, conditions, effect }) => ({ id, supplyIds: conditions.supplyIds, effect })),
    ).toEqual([
      { id: ruleIdOf(0), supplyIds: [CURRENT_B], effect: { kind: "exclude_source" } },
      { id: ruleIdOf(1), supplyIds: [CURRENT_A], effect: { kind: "exclude_source" } },
      { id: ruleIdOf(2), supplyIds: [CURRENT_A, CURRENT_B], effect: { kind: "exclude_source" } },
      {
        id: ruleIdOf(3),
        supplyIds: undefined,
        effect: {
          kind: "prefer_source",
          supplyId: CURRENT_B,
          minimumSaving: { amount: "5.00", currency: "EUR" },
        },
      },
    ]);
    const alone = await readRuleByRule(rows);
    expect({ rules, refused }).toEqual({ rules: alone.rules, refused: alone.refused });
    expect(alone.looked).toEqual([SOURCE_B, SOURCE_A, SOURCE_A, SOURCE_B, SOURCE_B]);
    expect(cache.supplySource.mock.calls.map(([id]) => id)).toEqual([...new Set(alone.looked)]);
  });

  it("[FIX-W90-RULES-MEMO] refuses every rule that names a refused source after one look-up, logs each once, and keeps the others", async () => {
    const cases: ReadonlyArray<readonly [string, PlatformSupplySource | null]> = [
      ["unknown", null],
      ["an OTA's own source", source(SOURCE_A, CURRENT_A, { credentialSource: "tenant", tenantId: TENANT })],
    ];
    for (const [name, sourceA] of cases) {
      const sources = { [SOURCE_A]: sourceA, [SOURCE_B]: source(SOURCE_B, CURRENT_B) };
      const rows = [
        rule({ id: ruleIdOf(0) }),
        rule({ id: ruleIdOf(1), sources: [{ role: "condition", supplySourceId: SOURCE_B }] }),
        // Its first source is refused, so its second is never looked up, with or without the memo.
        rule({
          id: ruleIdOf(2),
          sources: [
            { role: "condition", supplySourceId: SOURCE_A },
            { role: "condition", supplySourceId: SOURCE_C },
          ],
        }),
        // Its own shape is refused before any look-up.
        rule({
          id: ruleIdOf(3),
          conditions: { supplyIds: [CURRENT_A] },
          sources: [{ role: "condition", supplySourceId: SOURCE_C }],
        }),
        rule({ id: ruleIdOf(4) }),
      ];
      const { reader, cache, logger } = harness(rows, sources);

      const { rules, refused } = await reader.rules(TENANT, "test");

      expect([name, cache.supplySource.mock.calls]).toEqual([name, [[SOURCE_A], [SOURCE_B]]]);
      expect([name, rules.map((parsed) => [parsed.id, parsed.conditions.supplyIds])]).toEqual([
        name,
        [[ruleIdOf(1), [CURRENT_B]]],
      ]);
      expect([name, refused]).toEqual([
        name,
        [
          { id: ruleIdOf(0), reason: NOT_A_VELEXIS_SOURCE },
          { id: ruleIdOf(2), reason: NOT_A_VELEXIS_SOURCE },
          {
            id: ruleIdOf(3),
            reason: "conditions.supplyIds is stored in the rule's sources, not in its conditions",
          },
          { id: ruleIdOf(4), reason: NOT_A_VELEXIS_SOURCE },
        ],
      ]);
      expect([name, logger.warn.mock.calls]).toEqual([
        name,
        refused.map((entry) => [{ ruleId: entry.id, reason: entry.reason }, "supply_rules.rule_refused"]),
      ]);
      const alone = await readRuleByRule(rows, sources);
      expect([name, { rules, refused }]).toEqual([name, { rules: alone.rules, refused: alone.refused }]);
      expect([name, cache.supplySource.mock.calls.map(([id]) => id)]).toEqual([
        name,
        [...new Set(alone.looked)],
      ]);
    }
  });

  it("[FIX-W90-RULES-MEMO] rejects the read with a look-up's error, refusing and logging nothing, and looks again on the next read", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => rule({ id: ruleIdOf(index) }));
    const { reader, cache, logger } = harness(rows);
    const failure = new AppError("SERVICE_UNAVAILABLE");
    cache.supplySource.mockRejectedValueOnce(failure);

    await expect(reader.rules(TENANT, "test")).rejects.toBe(failure);

    expect(cache.supplySource.mock.calls).toEqual([[SOURCE_A]]);
    expect(logger.warn).not.toHaveBeenCalled();

    const { rules, refused } = await reader.rules(TENANT, "test");

    expect(cache.supplySource.mock.calls).toEqual([[SOURCE_A], [SOURCE_A]]);
    expect(refused).toEqual([]);
    expect(rules.map((parsed) => [parsed.id, parsed.conditions.supplyIds])).toEqual(
      rows.map((row) => [row.id, [CURRENT_A]]),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
