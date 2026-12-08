// The settings that stored rules set per search (OBE-193 steps 1 to 6): the resolver against a fake rules reader and a
// fake platform cache, and the engine with the resolver over two fake sources (test/supply/fake-adapter.ts). Each
// effect (a source's deadline, its share, the preferred source with its minimum saving), no rule, a rule outside its
// window, the first matching rule by priority then id, a minimum saving in another currency, a preferred source that no
// longer matches, a source of the OTA's own account (`rule-ownership`), and a rule read that fails. Through the engine:
// a source held past a rule's deadline answers `timed_out` at that deadline, a preferred source keeps its like-for-like
// offer unless the other is cheaper by at least the minimum saving, shares below 100 percent pass the unused share on,
// the merged list never exceeds the limit and no price changes at post-merge. The same against PostgreSQL and Redis is
// in test/integration/supply/rules-merge.int.test.ts.
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter, fakeCallContext, fakeOffer } from "../../../test/supply/fake-adapter";
import type { Clock } from "../../common/clock";
import type { PlatformCache } from "../../tenancy/platform-cache";
import type { PlatformSupplySource } from "../../tenancy/platform-read.types";
import { readOnlyCopy } from "../engine/checks";
import type { HookSource } from "../engine/hooks";
import { DEFAULT_MERGE_SETTINGS } from "../engine/merge";
import type { SourceDirectory } from "../engine/routing";
import {
  DEFAULT_SEARCH_DEADLINE_MS,
  HOOK_FAILED_EVENT,
  SupplyEngine,
  type SearchAnswer,
  type SearchSettingsInput,
} from "../engine/supply-engine";
import type { NeutralOffer, SearchQuery } from "../interface";
import type { SupplySource } from "../registry/supply-registry";
import { resolveSearchSettings, SEARCH_SETTINGS, SearchSettingsRules } from "./search-settings";
import type { SupplyConditions, SupplyEffect, SupplyRule } from "./supply-rules.types";
import type { VelexisSupplyRulesReader } from "./velexis-rules.reader";

const TENANT = "ten_01M4T9E68084G7ZWYRD6Z1RV0W";
const NOW = new Date("2026-12-08T10:00:00Z");
const RULE_1 = "rul_01M4TAC3D4E5F6G7H8J9K0M1N1";
const RULE_2 = "rul_01M4TAC3D4E5F6G7H8J9K0M1N2";
const RULE_3 = "rul_01M4TAC3D4E5F6G7H8J9K0M1N3";
/** Velexis's Amadeus source (test). */
const VELEXIS_A = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9B", supplyId: "sup_9ABCDEFGHJKMNPQR" };
/** Velexis's PKFare source (test), its current and an old supply id. */
const VELEXIS_P = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9A", supplyId: "sup_7K3QX9M2V8TB4N6H" };
const OLD_P = "sup_2M4N6P8R0T2V4X6Z";
/** The OTA's own Amadeus account (test). */
const OWN_A = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9C", supplyId: "sup_3HJKMNPQRSTVWXYZ" };
/** A Velexis source whose supply id has been retired, with no current one. */
const RETIRED = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9E", supplyId: "sup_5ABCDEFGHJKMNPQR" };
/** A supply id that names no source. */
const UNKNOWN = "sup_6ABCDEFGHJKMNPQR";
/** Words of a rule's content that must never reach a log line. */
const CONTENT = ["MAD", "set_deadline", "prefer_source", "set_share", "1234"];

const platformSource = (
  id: string,
  supplier: string,
  supplyId: string | null,
  overrides: Partial<PlatformSupplySource> = {},
): PlatformSupplySource =>
  Object.freeze({
    id,
    supplier,
    environment: "test" as const,
    credentialSource: "velexis" as const,
    tenantId: null,
    salesStop: null,
    supplyId,
    supplierAccountId: null,
    ...overrides,
  });

const SOURCES: Readonly<Record<string, PlatformSupplySource>> = {
  [VELEXIS_A.sourceId]: platformSource(VELEXIS_A.sourceId, "amadeus", VELEXIS_A.supplyId),
  [VELEXIS_P.sourceId]: platformSource(VELEXIS_P.sourceId, "pkfare", VELEXIS_P.supplyId),
  [OWN_A.sourceId]: platformSource(OWN_A.sourceId, "amadeus", OWN_A.supplyId, {
    credentialSource: "tenant",
    tenantId: TENANT,
  }),
  [RETIRED.sourceId]: platformSource(RETIRED.sourceId, "pkfare", null),
};

/** Which source each supply id names (current or old). */
const IDS: Readonly<Record<string, string>> = {
  [VELEXIS_A.supplyId]: VELEXIS_A.sourceId,
  [VELEXIS_P.supplyId]: VELEXIS_P.sourceId,
  [OLD_P]: VELEXIS_P.sourceId,
  [OWN_A.supplyId]: OWN_A.sourceId,
  [RETIRED.supplyId]: RETIRED.sourceId,
};

/** A parsed rule of one of the settings, as the reader answers it, bound to the effect's hook. */
function rule(
  id: string,
  effect: SupplyEffect,
  conditions: SupplyConditions = {},
  overrides: Partial<Omit<SupplyRule, "id" | "effect" | "conditions">> = {},
): SupplyRule {
  return Object.freeze({
    id,
    version: 1,
    hook: effect.kind === "set_deadline" || effect.kind === "exclude_source" ? "pre-action" : "post-merge",
    conditions,
    effect,
    priority: 10,
    activeFrom: null,
    activeUntil: null,
    ...overrides,
  });
}

const deadline = (milliseconds: number): SupplyEffect => ({ kind: "set_deadline", milliseconds });
const share = (percent: number): SupplyEffect => ({ kind: "set_share", percent });
const prefer = (supplyId: string, amount: string, currency = "EUR"): SupplyEffect => ({
  kind: "prefer_source",
  supplyId,
  minimumSaving: { amount, currency },
});

const SIMPLE: SearchQuery = {
  request: {
    mode: "simple",
    originLocationCode: "MAD",
    destinationLocationCode: "ORY",
    departureDate: "2027-01-15",
    adults: 1,
  } as SearchQuery["request"],
  currency: "EUR",
  defaults: { maxResults: 150 },
  scope: "customer",
};

const withRequest = (request: Record<string, unknown>): SearchQuery => ({
  ...SIMPLE,
  request: { ...SIMPLE.request, ...request } as SearchQuery["request"],
});

/**
 * `resolveSearchSettings` for sources whose current supply ids are `owners` (`undefined`: not Velexis's), each carrying
 * its current id (or, without one, the retired id), at NOW, on `query`.
 */
const resolve = (
  rules: readonly SupplyRule[],
  owners: readonly (string | null | undefined)[],
  query: SearchQuery = SIMPLE,
) =>
  resolveSearchSettings({
    rules,
    at: NOW,
    query: readOnlyCopy(query),
    sources: owners.map((current) => ({
      supplyId: current === undefined ? OWN_A.supplyId : (current ?? RETIRED.supplyId),
      current,
    })),
  });

const hookSource = (supplier: string, supplyId: string | null): HookSource =>
  Object.freeze({ supplier, supplyId });

/** The resolver over a fake reader of `rules`, the fake platform cache of the file and a clock at NOW. */
function harness(rules: readonly SupplyRule[]) {
  const reader = { rules: vi.fn(() => Promise.resolve(Object.freeze({ rules, refused: [] }))) };
  const cache = {
    supplySourceOfId: vi.fn((supplyId: string) =>
      Promise.resolve(
        IDS[supplyId] === undefined
          ? null
          : { supplyId, supplySourceId: IDS[supplyId], current: supplyId !== OLD_P },
      ),
    ),
    supplySource: vi.fn((id: string) => Promise.resolve(SOURCES[id] ?? null)),
  };
  const clock = { now: vi.fn(() => new Date(NOW)) };
  const resolver = new SearchSettingsRules(
    reader as unknown as VelexisSupplyRulesReader,
    cache as unknown as PlatformCache,
    clock as unknown as Clock,
  );
  return { resolver, reader, cache, clock };
}

/** The resolver's input as the engine builds it: frozen, the query a read-only copy. */
function input(sources: readonly HookSource[], query: SearchQuery = SIMPLE): SearchSettingsInput {
  return Object.freeze({
    call: Object.freeze({
      tenantId: TENANT,
      environment: "test",
      operation: "flights.search",
      requestId: "req_rules",
    }),
    query: readOnlyCopy(query),
    sources: Object.freeze([...sources]),
  });
}

describe("resolveSearchSettings: per setting the first matching rule, else the default (OBE-193 step 2)", () => {
  it("answers nothing without a rule of the settings: the search keeps every default", () => {
    expect(resolve([], [VELEXIS_A.supplyId])).toBeUndefined();
    // Rules of the other effects are not the resolver's.
    expect(
      resolve(
        [
          rule(RULE_1, { kind: "exclude_source" }),
          rule(RULE_2, { kind: "block_carrier" }, { carriers: ["IB"] }, { hook: "post-action" }),
        ],
        [VELEXIS_A.supplyId],
      ),
    ).toBeUndefined();
  });

  it("[OBE-193 AC1] a rule sets a source's deadline, its share, and the preferred source with its minimum saving", () => {
    const settings = resolve(
      [
        rule(RULE_1, deadline(4_000), { supplyIds: [VELEXIS_P.supplyId] }),
        rule(RULE_2, share(70), { supplyIds: [VELEXIS_A.supplyId] }),
        rule(RULE_3, prefer(VELEXIS_A.supplyId, "12.50")),
      ],
      [VELEXIS_A.supplyId, VELEXIS_P.supplyId],
    );
    expect(settings).toEqual({
      deadlines: [null, 4_000],
      merge: {
        shares: { percents: new Map([[VELEXIS_A.supplyId, 70]]) },
        preferredSource: VELEXIS_A.supplyId,
        minimumSaving: "12.50",
      },
    });
    expect(Object.isFrozen(settings)).toBe(true);
  });

  it("a rule that names no source applies to every Velexis source of the search", () => {
    expect(
      resolve(
        [rule(RULE_1, deadline(2_000)), rule(RULE_2, share(40))],
        [VELEXIS_A.supplyId, VELEXIS_P.supplyId],
      ),
    ).toEqual({
      deadlines: [2_000, 2_000],
      merge: {
        ...DEFAULT_MERGE_SETTINGS,
        shares: {
          percents: new Map([
            [VELEXIS_A.supplyId, 40],
            [VELEXIS_P.supplyId, 40],
          ]),
        },
      },
    });
  });

  it("takes the first matching rule by priority, then id, per setting and per source", () => {
    const settings = resolve(
      [
        rule(RULE_3, deadline(3_000), {}, { priority: 5 }),
        rule(RULE_1, deadline(1_000), {}, { priority: 20 }),
        rule(RULE_2, deadline(2_000), {}, { priority: 5 }),
        rule(RULE_1.replace("N1", "N4"), share(10), { supplyIds: [VELEXIS_P.supplyId] }, { priority: 1 }),
        rule(RULE_2.replace("N2", "N5"), share(90), {}, { priority: 2 }),
      ],
      [VELEXIS_A.supplyId, VELEXIS_P.supplyId],
    );
    expect(settings?.deadlines).toEqual([2_000, 2_000]);
    expect(settings?.merge.shares).toEqual({
      percents: new Map([
        [VELEXIS_A.supplyId, 90],
        [VELEXIS_P.supplyId, 10],
      ]),
    });
  });

  it("[OBE-193 step 6] a rule outside its window changes nothing: the defaults hold", () => {
    const later = { activeFrom: new Date("2026-12-09T00:00:00Z"), activeUntil: null };
    const ended = { activeFrom: null, activeUntil: new Date("2026-12-08T10:00:00Z") };
    expect(
      resolve(
        [
          rule(RULE_1, deadline(1_000), {}, later),
          rule(RULE_2, share(80), {}, ended),
          rule(RULE_3, prefer(VELEXIS_A.supplyId, "5"), {}, later),
        ],
        [VELEXIS_A.supplyId, VELEXIS_P.supplyId],
      ),
    ).toEqual({ deadlines: [null, null], merge: DEFAULT_MERGE_SETTINGS });
    // Inside its window (from inclusive, until exclusive) it applies.
    const open = { activeFrom: new Date(NOW), activeUntil: new Date("2026-12-08T10:00:00.001Z") };
    expect(resolve([rule(RULE_1, deadline(1_000), {}, open)], [VELEXIS_A.supplyId])?.deadlines).toEqual([
      1_000,
    ]);
  });

  it("matches the search's facts: the first journey's origin, destination and date, and the named airlines", () => {
    const madrid = rule(RULE_1, deadline(1_000), { origins: ["MAD"], travelDateFrom: "2027-01-01" });
    expect(resolve([madrid], [VELEXIS_A.supplyId])?.deadlines).toEqual([1_000]);
    expect(
      resolve([madrid], [VELEXIS_A.supplyId], withRequest({ originLocationCode: "BCN" }))?.deadlines,
    ).toEqual([null]);
    expect(
      resolve([madrid], [VELEXIS_A.supplyId], withRequest({ departureDate: "2026-12-20" }))?.deadlines,
    ).toEqual([null]);
    const iberia = rule(RULE_2, share(20), { carriers: ["IB"] });
    expect(resolve([iberia], [VELEXIS_A.supplyId])?.merge.shares).toBe("equal");
    expect(
      resolve([iberia], [VELEXIS_A.supplyId], withRequest({ includedAirlineCodes: ["IB"] }))?.merge.shares,
    ).toEqual({ percents: new Map([[VELEXIS_A.supplyId, 20]]) });
    // A condition with no fact at this point matches no search: never applied more broadly than written.
    expect(
      resolve([rule(RULE_3, deadline(1_000), { cabins: ["BUSINESS"] })], [VELEXIS_A.supplyId])?.deadlines,
    ).toEqual([null]);
  });

  it("a rule's deadline stays inside the model's bounds; a rule bound to another hook sets nothing", () => {
    expect(resolve([rule(RULE_1, deadline(500))], [VELEXIS_A.supplyId])?.deadlines).toEqual([null]);
    expect(resolve([rule(RULE_1, deadline(30_001))], [VELEXIS_A.supplyId])?.deadlines).toEqual([null]);
    expect(resolve([rule(RULE_1, deadline(30_000))], [VELEXIS_A.supplyId])?.deadlines).toEqual([30_000]);
    expect(
      resolve([rule(RULE_1, deadline(1_000), {}, { hook: "post-merge" })], [VELEXIS_A.supplyId]),
    ).toBeUndefined();
    expect(
      resolve([rule(RULE_1, share(50), {}, { hook: "pre-action" })], [VELEXIS_A.supplyId]),
    ).toBeUndefined();
  });

  it("[rule-ownership] sets no deadline for a source that is not Velexis's, and keeps the merge's defaults whole when the search calls one", () => {
    const settings = resolve(
      [rule(RULE_1, deadline(1_000)), rule(RULE_2, share(70)), rule(RULE_3, prefer(VELEXIS_A.supplyId, "5"))],
      [VELEXIS_A.supplyId, undefined],
    );
    expect(settings).toEqual({ deadlines: [1_000, null], merge: DEFAULT_MERGE_SETTINGS });
  });

  it("a Velexis source with no current supply id gets only what a rule that names no source sets, and no share", () => {
    expect(
      resolve([rule(RULE_1, deadline(1_000), { supplyIds: [RETIRED.supplyId] })], [null, VELEXIS_A.supplyId])
        ?.deadlines,
    ).toEqual([null, null]);
    const settings = resolve(
      [rule(RULE_1, deadline(1_000)), rule(RULE_2, share(70))],
      [null, VELEXIS_A.supplyId],
    );
    expect(settings?.deadlines).toEqual([1_000, 1_000]);
    expect(settings?.merge.shares).toEqual({ percents: new Map([[VELEXIS_A.supplyId, 70]]) });
  });

  it("a minimum saving in another currency than the search's does not apply: the next matching rule does, else the default", () => {
    const dollars = rule(RULE_1, prefer(VELEXIS_A.supplyId, "10", "USD"), {}, { priority: 1 });
    const euros = rule(RULE_2, prefer(VELEXIS_P.supplyId, "7", "EUR"), {}, { priority: 2 });
    const owners = [VELEXIS_A.supplyId, VELEXIS_P.supplyId];
    expect(resolve([dollars], owners)?.merge).toEqual(DEFAULT_MERGE_SETTINGS);
    expect(resolve([dollars, euros], owners)?.merge).toEqual({
      ...DEFAULT_MERGE_SETTINGS,
      preferredSource: VELEXIS_P.supplyId,
      minimumSaving: "7",
    });
    // In a USD search the first rule applies.
    expect(resolve([dollars, euros], owners, { ...SIMPLE, currency: "USD" })?.merge).toEqual({
      ...DEFAULT_MERGE_SETTINGS,
      preferredSource: VELEXIS_A.supplyId,
      minimumSaving: "10",
    });
  });

  it("a preferred supply id that matches no source to call falls back to the default and never fails", () => {
    const owners = [VELEXIS_A.supplyId, VELEXIS_P.supplyId];
    for (const supplyId of [OLD_P, UNKNOWN, OWN_A.supplyId]) {
      expect(
        resolve(
          [
            rule(RULE_1, prefer(supplyId, "5"), {}, { priority: 1 }),
            rule(RULE_2, prefer(VELEXIS_A.supplyId, "9")),
          ],
          owners,
        )?.merge,
      ).toEqual(DEFAULT_MERGE_SETTINGS);
    }
    // A preferred source that is not called in this search (removed at pre-action, say) is no source to call.
    expect(resolve([rule(RULE_1, prefer(VELEXIS_P.supplyId, "5"))], [VELEXIS_A.supplyId])?.merge).toEqual(
      DEFAULT_MERGE_SETTINGS,
    );
  });

  it("a prefer_source rule that names condition sources applies when one of them is called", () => {
    const onlyWithP = rule(RULE_1, prefer(VELEXIS_A.supplyId, "3"), { supplyIds: [VELEXIS_P.supplyId] });
    expect(resolve([onlyWithP], [VELEXIS_A.supplyId, VELEXIS_P.supplyId])?.merge.preferredSource).toBe(
      VELEXIS_A.supplyId,
    );
    expect(resolve([onlyWithP], [VELEXIS_A.supplyId])?.merge.preferredSource).toBeNull();
  });
});

describe("SearchSettingsRules: the engine's resolver (OBE-193 steps 2 and 3)", () => {
  const a = hookSource("amadeus", VELEXIS_A.supplyId);
  const p = hookSource("pkfare", VELEXIS_P.supplyId);

  it("reads the tenant's rules once; without a rule of the settings it answers nothing and reads no owner", async () => {
    const { resolver, reader, cache } = harness([rule(RULE_1, { kind: "exclude_source" })]);
    expect(resolver.name).toBe(SEARCH_SETTINGS);
    expect(await resolver.searchSettings(input([a, p]))).toBeUndefined();
    expect(reader.rules).toHaveBeenCalledExactlyOnceWith(TENANT, "test");
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("reads each source's owner and matches a rotated supply id by the source's current one", async () => {
    const { resolver } = harness([rule(RULE_1, deadline(1_500), { supplyIds: [VELEXIS_P.supplyId] })]);
    const rotated = hookSource("pkfare", OLD_P);
    expect(await resolver.searchSettings(input([a, rotated]))).toEqual({
      deadlines: [null, 1_500],
      merge: DEFAULT_MERGE_SETTINGS,
    });
  });

  it("names a rotated source's share and preference by the supply id it carries, as the merge reads it", async () => {
    const { resolver } = harness([
      rule(RULE_1, share(70), { supplyIds: [VELEXIS_P.supplyId] }),
      rule(RULE_2, prefer(VELEXIS_P.supplyId, "4")),
    ]);
    const rotated = hookSource("pkfare", OLD_P);
    expect(await resolver.searchSettings(input([a, rotated]))).toEqual({
      deadlines: [null, null],
      merge: { shares: { percents: new Map([[OLD_P, 70]]) }, preferredSource: OLD_P, minimumSaving: "4" },
    });
  });

  it("[rule-ownership] never sets a deadline for the OTA's own source, one without a supply id or one of another supplier", async () => {
    const { resolver } = harness([rule(RULE_1, deadline(1_500)), rule(RULE_2, share(60))]);
    const own = hookSource("amadeus", OWN_A.supplyId);
    const none = hookSource("pkfare", null);
    const misnamed = hookSource("pkfare", VELEXIS_A.supplyId);
    expect(await resolver.searchSettings(input([a, own, none, misnamed]))).toEqual({
      deadlines: [1_500, null, null, null],
      merge: DEFAULT_MERGE_SETTINGS,
    });
  });

  it("throws when the rules or an owner cannot be read, and logs nothing", async () => {
    const rulesFail = harness([]);
    rulesFail.reader.rules.mockRejectedValueOnce(new Error("platform read failed"));
    await expect(rulesFail.resolver.searchSettings(input([a]))).rejects.toThrow("platform read failed");
    const ownerFails = harness([rule(RULE_1, deadline(1_500))]);
    ownerFails.cache.supplySource.mockRejectedValueOnce(new Error("cache read failed"));
    await expect(ownerFails.resolver.searchSettings(input([a]))).rejects.toThrow("cache read failed");
  });
});

// ---- Through the engine, with two fake sources ----------------------------------------------------------------------

const engineSource = (supplier: string, supplyId: string | null): SupplySource =>
  Object.freeze({
    supplier,
    supplyId,
    tenantId: TENANT,
    environment: "test",
    connectionId: `sc_${supplier}`,
  });

/**
 * The engine over the fake sources `amadeus` (Velexis's, first in the registry) and `pkfare` (Velexis's, or `pSupplyId`),
 * with the resolver over `rules` unless `withResolver` is false. The fakes declare the deadline `declaredMs`.
 */
function engineOf(
  rules: readonly SupplyRule[],
  {
    pSupplyId = VELEXIS_P.supplyId,
    declaredMs,
    withResolver = true,
  }: {
    pSupplyId?: string | null;
    declaredMs?: number;
    withResolver?: boolean;
  } = {},
) {
  const options = declaredMs === undefined ? {} : { searchDeadlineMs: declaredMs };
  const a = new FakeAdapter({ supplier: "amadeus", ...options });
  const p = new FakeAdapter({ supplier: "pkfare", ...options });
  const directory: SourceDirectory = {
    sources: vi.fn(() =>
      Promise.resolve({
        sources: [engineSource("amadeus", VELEXIS_A.supplyId), engineSource("pkfare", pSupplyId)],
        notOn: [],
      }),
    ),
    adapter: (supplier: string) => (supplier === "amadeus" ? a : p),
  };
  const logger = { setContext: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const h = harness(rules);
  const engine = withResolver
    ? new SupplyEngine(directory, [], logger as unknown as PinoLogger, h.resolver)
    : new SupplyEngine(directory, [], logger as unknown as PinoLogger);
  return { a, p, engine, logger, ...h };
}

function searched(answer: SearchAnswer): Extract<SearchAnswer, { kind: "searched" }> {
  if (answer.kind !== "searched") {
    throw new Error(`expected a searched answer, got ${answer.kind}`);
  }
  return answer;
}

/** `count` offers of `name` in euros, referenced `<name>-1` … `<name>-<count>`, with no like-for-like key. */
const offers = (name: string, count: number): NeutralOffer[] =>
  Array.from({ length: count }, (_, index) =>
    fakeOffer({
      supplierOfferRef: `${name}-${String(index + 1)}`,
      price: { currency: "EUR", total: "400.00", base: "400.00", grandTotal: "400.00", fees: [] },
    }),
  );

/** The fake's one flight with known conditions and the total `total` in euros: like for like across the fakes. */
const like = (ref: string, total: string): NeutralOffer =>
  fakeOffer({
    supplierOfferRef: ref,
    price: { currency: "EUR", total, base: total, grandTotal: total, fees: [] },
    refundable: false,
    changeable: true,
  });

/** What the merge kept of each source, `[supplier, kept, dropped]`. */
const kept = (answer: Extract<SearchAnswer, { kind: "searched" }>) =>
  (answer.merge ?? []).map(({ source: { supplier }, kept: count, dropped }) => [supplier, count, dropped]);

describe("the settings through the engine, with two fake sources (OBE-193 steps 3 and 4)", () => {
  it("[OBE-193 AC1] without a rule the defaults hold: equal shares, and with no resolver at all the same", async () => {
    for (const withResolver of [true, false]) {
      const h = engineOf([], { withResolver });
      h.a.scriptSearch({ outcome: "ok", offers: offers("a", 10) });
      h.p.scriptSearch({ outcome: "ok", offers: offers("p", 10) });
      const answer = searched(
        await h.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE, undefined, 10),
      );
      expect(kept(answer)).toEqual([
        ["amadeus", 5, 5],
        ["pkfare", 5, 5],
      ]);
      expect(h.reader.rules).toHaveBeenCalledTimes(withResolver ? 1 : 0);
    }
  });

  it("[OBE-193 AC1] uses a rule's share per source, and the merged list never exceeds the limit", async () => {
    const h = engineOf([rule(RULE_1, share(70), { supplyIds: [VELEXIS_A.supplyId] })]);
    h.a.scriptSearch({ outcome: "ok", offers: offers("a", 10) });
    h.p.scriptSearch({ outcome: "ok", offers: offers("p", 10) });
    const answer = searched(
      await h.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE, undefined, 10),
    );
    expect(kept(answer)).toEqual([
      ["amadeus", 7, 3],
      ["pkfare", 3, 7],
    ]);
    expect(answer.offers).toHaveLength(10);
  });

  it("[OBE-193 step 4] shares that do not add up to 100 percent pass the unused share on, as does a short source", async () => {
    const h = engineOf([
      rule(RULE_1, share(50), { supplyIds: [VELEXIS_A.supplyId] }),
      rule(RULE_2, share(20), { supplyIds: [VELEXIS_P.supplyId] }),
    ]);
    h.a.scriptSearch({ outcome: "ok", offers: offers("a", 10) }, { outcome: "ok", offers: offers("a", 3) });
    h.p.scriptSearch({ outcome: "ok", offers: offers("p", 10) }, { outcome: "ok", offers: offers("p", 10) });
    const first = searched(
      await h.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE, undefined, 10),
    );
    // 5 and 2 places, the unused 3 divided again: 2 and 1.
    expect(kept(first)).toEqual([
      ["amadeus", 7, 3],
      ["pkfare", 3, 7],
    ]);
    const second = searched(
      await h.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE, undefined, 10),
    );
    // amadeus has 3 offers for its 5 places: the rest passes to pkfare.
    expect(kept(second)).toEqual([
      ["amadeus", 3, 0],
      ["pkfare", 7, 3],
    ]);
  });

  it("[OBE-193 AC2] a source held past a rule's deadline answers timed_out at that deadline, not at its own", async () => {
    vi.useFakeTimers();
    try {
      const h = engineOf([rule(RULE_1, deadline(1_000), { supplyIds: [VELEXIS_P.supplyId] })], {
        declaredMs: 20_000,
      });
      const offerA = fakeOffer();
      h.a.scriptSearch({ outcome: "ok", offers: [offerA], delayMs: 1_500 });
      h.p.scriptSearch({ outcome: "ok", offers: [fakeOffer()], delayMs: 1_500 });
      const pending = h.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE);
      let settled = false;
      void pending.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(999);
      expect(h.p.callsOf("search.send")[0]?.aborted).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      // pkfare's signal aborted at the rule's deadline; amadeus keeps its declared one.
      expect(h.p.callsOf("search.send")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(500);
      const answer = searched(await pending);
      expect(settled).toBe(true);
      expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["ok", "timed_out"]);
      const late = answer.sources[1] as Extract<SearchAnswer, { kind: "searched" }>["sources"][number] & {
        error: { code: string };
      };
      expect(late.error.code).toBe("SUPPLIER_TIMEOUT");
      expect(h.p.callsOf("search.send")[0]?.aborted).toBe(true);
      expect(h.a.callsOf("search.send")[0]?.aborted).toBe(false);
      expect(answer.offers.map(({ offer }) => offer)).toEqual([offerA]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a rule's deadline replaces the declared one, also when it is longer; without a rule the declared one holds", async () => {
    vi.useFakeTimers();
    try {
      const longer = engineOf([rule(RULE_1, deadline(3_000))], { declaredMs: 1_000 });
      longer.a.scriptSearch({ outcome: "ok", offers: [fakeOffer()], delayMs: 2_000 });
      longer.p.scriptSearch({ outcome: "empty", delayMs: 2_000 });
      const ruled = longer.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(searched(await ruled).sources.map(({ outcome }) => outcome)).toEqual(["ok", "empty"]);

      const declared = engineOf([], { declaredMs: 1_000 });
      declared.a.scriptSearch({ outcome: "ok", offers: [fakeOffer()], delayMs: 2_000 });
      declared.p.scriptSearch({ outcome: "empty", delayMs: 2_000 });
      const own = declared.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(searched(await own).sources.map(({ outcome }) => outcome)).toEqual(["timed_out", "timed_out"]);
      expect(DEFAULT_SEARCH_DEADLINE_MS).toBe(30_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("[OBE-193 AC3] with a preferred source and a minimum saving, the other's like-for-like offer wins only when cheaper by at least that saving", async () => {
    const rules = [rule(RULE_1, prefer(VELEXIS_A.supplyId, "10.00"))];
    const cases = [
      // pkfare cheaper by 9.99: amadeus, the preferred source, keeps its offer.
      { a: "400.00", p: "390.01", winner: "amadeus:a-1" },
      // Cheaper by exactly the saving: pkfare wins.
      { a: "400.00", p: "390.00", winner: "pkfare:p-1" },
      // Cheaper by more: pkfare wins.
      { a: "400.00", p: "380.00", winner: "pkfare:p-1" },
      // The preferred source is the cheaper one: it keeps its offer.
      { a: "380.00", p: "400.00", winner: "amadeus:a-1" },
    ];
    for (const { a, p, winner } of cases) {
      const h = engineOf(rules);
      const offerA = like("a-1", a);
      const offerP = like("p-1", p);
      h.a.scriptSearch({ outcome: "ok", offers: [offerA] });
      h.p.scriptSearch({ outcome: "ok", offers: [offerP] });
      const answer = searched(
        await h.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE, undefined, 10),
      );
      expect(
        answer.offers.map(({ source, offer }) => `${source.supplier}:${offer.supplierOfferRef}`),
      ).toEqual([winner]);
      // No price changes at post-merge: the winner is the source's own offer.
      expect(answer.offers[0]?.offer).toBe(winner.startsWith("amadeus") ? offerA : offerP);
    }
    // Without the rule the cheaper offer wins.
    const plain = engineOf([]);
    plain.a.scriptSearch({ outcome: "ok", offers: [like("a-1", "400.00")] });
    plain.p.scriptSearch({ outcome: "ok", offers: [like("p-1", "390.01")] });
    const answer = searched(await plain.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE));
    expect(answer.offers.map(({ offer }) => offer.supplierOfferRef)).toEqual(["p-1"]);
  });

  it("a minimum saving in another currency than the search's does not apply: the cheaper offer wins", async () => {
    const h = engineOf([rule(RULE_1, prefer(VELEXIS_A.supplyId, "10.00", "USD"))]);
    h.a.scriptSearch({ outcome: "ok", offers: [like("a-1", "400.00")] });
    h.p.scriptSearch({ outcome: "ok", offers: [like("p-1", "395.00")] });
    const answer = searched(await h.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE));
    expect(answer.offers.map(({ offer }) => offer.supplierOfferRef)).toEqual(["p-1"]);
  });

  it("a preferred source whose supply id no longer matches falls back to the default; the search goes on", async () => {
    // The rule was read with pkfare's old supply id; the source now has another.
    const h = engineOf([rule(RULE_1, prefer(OLD_P, "50.00"))]);
    h.a.scriptSearch({ outcome: "ok", offers: [like("a-1", "400.00")] });
    h.p.scriptSearch({ outcome: "ok", offers: [like("p-1", "395.00")] });
    const answer = searched(await h.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE));
    expect(answer.offers.map(({ offer }) => offer.supplierOfferRef)).toEqual(["p-1"]);
  });

  it("[rule-ownership] a search that calls the OTA's own source keeps the merge's defaults; a Velexis source's deadline still applies", async () => {
    vi.useFakeTimers();
    try {
      const h = engineOf(
        [
          rule(RULE_1, share(90), { supplyIds: [VELEXIS_A.supplyId] }),
          rule(RULE_2, deadline(1_000)),
          rule(RULE_3, prefer(VELEXIS_A.supplyId, "50.00")),
        ],
        { pSupplyId: OWN_A.supplyId },
      );
      h.a.scriptSearch({ outcome: "ok", offers: [like("a-1", "400.00"), ...offers("a", 10).slice(1)] });
      h.p.scriptSearch({
        outcome: "ok",
        offers: [like("p-1", "395.00"), ...offers("p", 10).slice(1)],
        delayMs: 1_500,
      });
      const pending = h.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE, undefined, 10);
      await vi.advanceTimersByTimeAsync(1_500);
      const answer = searched(await pending);
      // The own source is not held to the Velexis rule's deadline of 1 000 ms.
      expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["ok", "ok"]);
      // Equal shares, and the cheaper like-for-like offer (the own source's) wins: no Velexis rule decides.
      expect(kept(answer)).toEqual([
        ["amadeus", 5, 5],
        ["pkfare", 5, 5],
      ]);
      expect(answer.offers.map(({ offer }) => offer.supplierOfferRef)).toContain("p-1");
      expect(answer.offers.map(({ offer }) => offer.supplierOfferRef)).not.toContain("a-1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("[OBE-193 AC4] never exceeds the limit and changes no price, whatever the shares", async () => {
    for (const [first, second] of [
      [100, 100],
      [0, 0],
      [70, 50],
      [10, 10],
    ]) {
      const h = engineOf([
        rule(RULE_1, share(first ?? 0), { supplyIds: [VELEXIS_A.supplyId] }),
        rule(RULE_2, share(second ?? 0), { supplyIds: [VELEXIS_P.supplyId] }),
      ]);
      const given = [...offers("a", 8), ...offers("p", 8)];
      h.a.scriptSearch({ outcome: "ok", offers: given.slice(0, 8) });
      h.p.scriptSearch({ outcome: "ok", offers: given.slice(8) });
      const answer = searched(
        await h.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE, undefined, 9),
      );
      expect(answer.offers).toHaveLength(9);
      for (const { offer } of answer.offers) {
        expect(given).toContain(offer);
      }
    }
  });

  it("[hook-failure-fails-closed] a rule read that fails fails the search closed with 503, calls no source, and logs no rule", async () => {
    const h = engineOf([rule(RULE_1, deadline(1_234), { origins: ["MAD"] })]);
    h.reader.rules.mockRejectedValueOnce(new Error("platform read failed"));
    const answer = searched(await h.engine.search(fakeCallContext({ tenantId: TENANT }), SIMPLE));
    expect(answer.offers).toEqual([]);
    expect(answer.sources.map(({ outcome }) => outcome)).toEqual(["failed", "failed"]);
    expect(answer.sources.map((source) => (source as { error?: { code: string } }).error?.code)).toEqual([
      "SERVICE_UNAVAILABLE",
      "SERVICE_UNAVAILABLE",
    ]);
    expect(h.a.callsOf("search.send")).toEqual([]);
    expect(h.p.callsOf("search.send")).toEqual([]);
    expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        hook: "pre-action",
        action: "search",
        source: null,
        supplyId: null,
        handler: SEARCH_SETTINGS,
        failure: "threw",
        closed: true,
        tenantId: TENANT,
      }),
      HOOK_FAILED_EVENT,
    );
    const logged = JSON.stringify([
      h.logger.error.mock.calls,
      h.logger.warn.mock.calls,
      h.logger.info.mock.calls,
    ]);
    for (const word of [RULE_1, ...CONTENT, "platform read failed"]) {
      expect(logged).not.toContain(word);
    }
  });
});
