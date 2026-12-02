// The supplier selection (OBE-190 steps 1 to 6) against a fake rules reader and a fake platform cache: a matching
// Velexis rule with the effect "exclude a source" removes its source with the rule's id and version as the reason;
// rules match by origin, destination, travel dates and airline, in priority order, inside their window; a Velexis rule
// never removes a source of the OTA's own account (`rule-ownership`); a read that fails fails the hook, and the search
// closed, with no rule's content in the log. The same against PostgreSQL, Redis and the Amadeus stub is in
// test/integration/supply/rules-selection.int.test.ts.
import { AppError } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter, fakeCallContext, fakeOffer } from "../../../test/supply/fake-adapter";
import type { Clock } from "../../common/clock";
import type { PlatformCache } from "../../tenancy/platform-cache";
import type { PlatformSupplyRule, PlatformSupplySource } from "../../tenancy/platform-read.types";
import { readOnlyCopy } from "../engine/checks";
import type { HookSource, SearchPreActionInput } from "../engine/hooks";
import type { SourceDirectory } from "../engine/routing";
import { HOOK_FAILED_EVENT, SupplyEngine } from "../engine/supply-engine";
import type { SearchQuery } from "../interface";
import type { SupplySource } from "../registry/supply-registry";
import { ruleSkipReason, searchRuleCodes, SUPPLIER_SELECTION, SupplierSelection } from "./supplier-selection";
import type { SupplyConditions, SupplyEffect, SupplyRule } from "./supply-rules.types";
import { VelexisSupplyRulesReader } from "./velexis-rules.reader";

const TENANT = "ten_01M4T9E68084G7ZWYRD6Z1RV0W";
const OTHER_TENANT = "ten_01M4T9E68084G7ZWYRD6Z1RV0X";
const NOW = new Date("2026-12-02T10:00:00Z");
const RULE_1 = "rul_01M4TAC3D4E5F6G7H8J9K0M1N1";
const RULE_2 = "rul_01M4TAC3D4E5F6G7H8J9K0M1N2";
const RULE_3 = "rul_01M4TAC3D4E5F6G7H8J9K0M1N3";
/** Velexis's PKFare source (test), its current and an old supply id. */
const VELEXIS_P = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9A", supplyId: "sup_7K3QX9M2V8TB4N6H" };
const OLD_P = "sup_2M4N6P8R0T2V4X6Z";
/** Velexis's Amadeus source (test). */
const VELEXIS_A = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9B", supplyId: "sup_9ABCDEFGHJKMNPQR" };
/** The OTA's own Amadeus account (test). */
const OWN_A = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9C", supplyId: "sup_3HJKMNPQRSTVWXYZ" };
/** Velexis's PKFare source of the live environment. */
const LIVE_P = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9D", supplyId: "sup_4ABCDEFGHJKMNPQR" };
/** A Velexis source whose supply id has been retired, with no current one. */
const RETIRED = { sourceId: "ssr_01M4TAAN1P2Q3R4S5T6V7W8X9E", supplyId: "sup_5ABCDEFGHJKMNPQR" };
/** Words of a rule's content that must never reach a log line or a reason. */
const CONTENT = ["MAD", "exclude_source", "2027-01"];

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
  [VELEXIS_P.sourceId]: platformSource(VELEXIS_P.sourceId, "pkfare", VELEXIS_P.supplyId),
  [VELEXIS_A.sourceId]: platformSource(VELEXIS_A.sourceId, "amadeus", VELEXIS_A.supplyId),
  [OWN_A.sourceId]: platformSource(OWN_A.sourceId, "amadeus", OWN_A.supplyId, {
    credentialSource: "tenant",
    tenantId: TENANT,
  }),
  [LIVE_P.sourceId]: platformSource(LIVE_P.sourceId, "pkfare", LIVE_P.supplyId, { environment: "live" }),
  [RETIRED.sourceId]: platformSource(RETIRED.sourceId, "pkfare", null),
};

/** Which source each supply id names (current or old). */
const IDS: Readonly<Record<string, string>> = {
  [VELEXIS_P.supplyId]: VELEXIS_P.sourceId,
  [OLD_P]: VELEXIS_P.sourceId,
  [VELEXIS_A.supplyId]: VELEXIS_A.sourceId,
  [OWN_A.supplyId]: OWN_A.sourceId,
  [LIVE_P.supplyId]: LIVE_P.sourceId,
  [RETIRED.supplyId]: RETIRED.sourceId,
};

const hookSource = (supplier: string, supplyId: string | null): HookSource =>
  Object.freeze({ supplier, supplyId });

/** A parsed rule, as the reader answers it. */
const rule = (
  id: string,
  conditions: SupplyConditions,
  overrides: Partial<Omit<SupplyRule, "id" | "conditions">> = {},
): SupplyRule =>
  Object.freeze({
    id,
    version: 1,
    hook: "pre-action",
    conditions,
    effect: { kind: "exclude_source" } as SupplyEffect,
    priority: 10,
    activeFrom: null,
    activeUntil: null,
    ...overrides,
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
  const selection = new SupplierSelection(
    reader as unknown as VelexisSupplyRulesReader,
    cache as unknown as PlatformCache,
    clock as unknown as Clock,
  );
  return { selection, reader, cache, clock };
}

/** The hook's input as the engine builds it: frozen, the query a read-only copy. */
function input(
  sources: readonly HookSource[],
  query: SearchQuery = SIMPLE,
  environment: "test" | "live" = "test",
): SearchPreActionInput {
  return Object.freeze({
    call: Object.freeze({
      tenantId: TENANT,
      environment,
      operation: "flights.search",
      requestId: "req_rules",
    }),
    query: readOnlyCopy(query),
    sources: Object.freeze([...sources]),
  });
}

describe("the supplier selection: a matching rule removes its source (OBE-190 steps 3 and 5)", () => {
  it("[OBE-190 AC1] removes the Velexis source a matching rule names, with the rule's id and version as the reason", async () => {
    const p = hookSource("pkfare", VELEXIS_P.supplyId);
    const a = hookSource("amadeus", VELEXIS_A.supplyId);
    const { selection, reader } = harness([
      rule(RULE_1, { origins: ["MAD"], supplyIds: [VELEXIS_P.supplyId] }, { version: 7 }),
    ]);
    const result = await selection.select(input([a, p]));
    expect(result).toEqual({ sources: [a], reasons: [{ source: p, reason: `rule:${RULE_1}@7` }] });
    // The same objects the engine gave: the engine keeps its own sources by them.
    expect(result !== undefined && "sources" in result && result.sources[0]).toBe(a);
    expect(result !== undefined && "reasons" in result && result.reasons?.[0]?.source).toBe(p);
    expect(reader.rules).toHaveBeenCalledExactlyOnceWith(TENANT, "test");
  });

  it("a rule that names no source removes every Velexis source the search matches", async () => {
    const p = hookSource("pkfare", VELEXIS_P.supplyId);
    const a = hookSource("amadeus", VELEXIS_A.supplyId);
    const { selection } = harness([rule(RULE_1, { destinations: ["ORY"] })]);
    expect(await selection.select(input([a, p]))).toEqual({
      sources: [],
      reasons: [
        { source: a, reason: `rule:${RULE_1}@1` },
        { source: p, reason: `rule:${RULE_1}@1` },
      ],
    });
  });

  it("a rule that names another source keeps this one", async () => {
    const p = hookSource("pkfare", VELEXIS_P.supplyId);
    const a = hookSource("amadeus", VELEXIS_A.supplyId);
    const { selection } = harness([rule(RULE_1, { supplyIds: [VELEXIS_A.supplyId] })]);
    expect(await selection.select(input([a, p]))).toEqual({
      sources: [p],
      reasons: [{ source: a, reason: `rule:${RULE_1}@1` }],
    });
  });

  it("matches a source whose supply id was rotated by its current id, as the reader writes a rule's sources", async () => {
    const p = hookSource("pkfare", OLD_P);
    const { selection } = harness([rule(RULE_1, { supplyIds: [VELEXIS_P.supplyId] })]);
    expect(await selection.select(input([p]))).toEqual({
      sources: [],
      reasons: [{ source: p, reason: `rule:${RULE_1}@1` }],
    });
  });

  it("a Velexis source with no current supply id is removed only by a rule that names no source", async () => {
    const r = hookSource("pkfare", RETIRED.supplyId);
    expect(
      await harness([rule(RULE_1, { supplyIds: [RETIRED.supplyId] })]).selection.select(input([r])),
    ).toBeUndefined();
    expect(await harness([rule(RULE_2, {})]).selection.select(input([r]))).toEqual({
      sources: [],
      reasons: [{ source: r, reason: `rule:${RULE_2}@1` }],
    });
  });

  it("the reason is the rule's id and version, and nothing of its conditions", () => {
    expect(ruleSkipReason({ id: RULE_3, version: 12 })).toBe(`rule:${RULE_3}@12`);
  });
});

describe("rules match by origin, destination, travel dates and airline, in priority order (OBE-190 AC2)", () => {
  const p = hookSource("pkfare", VELEXIS_P.supplyId);

  it.each([
    { name: "origin", conditions: { origins: ["MAD"] }, other: { origins: ["BCN"] } },
    { name: "destination", conditions: { destinations: ["ORY"] }, other: { destinations: ["CDG"] } },
    {
      name: "travel dates",
      conditions: { travelDateFrom: "2027-01-01", travelDateTo: "2027-01-31" },
      other: { travelDateFrom: "2027-02-01", travelDateTo: "2027-02-28" },
    },
    {
      name: "days before departure",
      conditions: { minDaysBeforeDeparture: 30 },
      other: { maxDaysBeforeDeparture: 30 },
    },
  ])(
    "by $name: a matching rule removes the source, another changes nothing",
    async ({ conditions, other }) => {
      expect(await harness([rule(RULE_1, conditions)]).selection.select(input([p]))).toEqual({
        sources: [],
        reasons: [{ source: p, reason: `rule:${RULE_1}@1` }],
      });
      expect(await harness([rule(RULE_1, other)]).selection.select(input([p]))).toBeUndefined();
    },
  );

  it("by airline: a rule with carriers matches only a search that names one of them", async () => {
    const carriers = rule(RULE_1, { carriers: ["IB"] });
    expect(
      await harness([carriers]).selection.select(
        input([p], withRequest({ includedAirlineCodes: ["AF", "IB"] })),
      ),
    ).toEqual({ sources: [], reasons: [{ source: p, reason: `rule:${RULE_1}@1` }] });
    expect(
      await harness([carriers]).selection.select(input([p], withRequest({ includedAirlineCodes: ["AF"] }))),
    ).toBeUndefined();
    // A search that names no airline, or excludes one, names none: the rule is not applied more broadly than written.
    expect(await harness([carriers]).selection.select(input([p]))).toBeUndefined();
    expect(
      await harness([carriers]).selection.select(input([p], withRequest({ excludedAirlineCodes: ["IB"] }))),
    ).toBeUndefined();
  });

  it("a rule with a condition the search has no fact for (a cabin, a country) changes nothing", async () => {
    for (const conditions of [{ cabins: ["ECONOMY"] }, { originCountries: ["ES"] }, { channels: ["B2C"] }]) {
      expect(
        await harness([rule(RULE_1, conditions as SupplyConditions)]).selection.select(input([p])),
      ).toBeUndefined();
    }
  });

  it("the first rule by priority, then id, gives the reason", async () => {
    const { selection } = harness([
      rule(RULE_2, { origins: ["MAD"] }, { priority: 20, version: 2 }),
      rule(RULE_3, { origins: ["MAD"] }, { priority: 5, version: 3 }),
      rule(RULE_1, { origins: ["MAD"] }, { priority: 20, version: 4 }),
    ]);
    expect(await selection.select(input([p]))).toEqual({
      sources: [],
      reasons: [{ source: p, reason: `rule:${RULE_3}@3` }],
    });
    const tie = harness([
      rule(RULE_2, { origins: ["MAD"] }, { priority: 20, version: 2 }),
      rule(RULE_1, { origins: ["MAD"] }, { priority: 20, version: 4 }),
    ]);
    expect(await tie.selection.select(input([p]))).toEqual({
      sources: [],
      reasons: [{ source: p, reason: `rule:${RULE_1}@4` }],
    });
  });

  it("a rule outside its window changes nothing; its window is checked at the clock's instant", async () => {
    for (const window of [
      { activeFrom: new Date("2026-12-03T00:00:00Z"), activeUntil: null },
      { activeFrom: null, activeUntil: new Date("2026-12-02T10:00:00Z") },
    ]) {
      const { selection, clock } = harness([rule(RULE_1, { origins: ["MAD"] }, window)]);
      expect(await selection.select(input([p]))).toBeUndefined();
      expect(clock.now).toHaveBeenCalled();
    }
    const open = harness([
      rule(RULE_1, { origins: ["MAD"] }, { activeFrom: NOW, activeUntil: new Date("2026-12-02T10:00:01Z") }),
    ]);
    expect(await open.selection.select(input([p]))).toEqual({
      sources: [],
      reasons: [{ source: p, reason: `rule:${RULE_1}@1` }],
    });
  });

  it("only the pre-action rules with the effect exclude_source apply: no other rule removes a source", async () => {
    const { selection, cache } = harness([
      rule(RULE_1, {}, { effect: { kind: "set_deadline", milliseconds: 5_000 } }),
      rule(RULE_2, {}, { hook: "post-action", effect: { kind: "block_carrier" } }),
      rule(RULE_3, {}, { hook: "post-merge", effect: { kind: "set_share", percent: 50 } }),
    ]);
    expect(await selection.select(input([p]))).toBeUndefined();
    // No rule to apply: no owner is read.
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("without rules nothing changes and no owner is read", async () => {
    const { selection, cache } = harness([]);
    expect(await selection.select(input([p]))).toBeUndefined();
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
    expect(cache.supplySource).not.toHaveBeenCalled();
  });

  it("reads an ADVANCED search's first journey and the airlines it includes", () => {
    const advanced = {
      ...SIMPLE,
      request: {
        mode: "advanced",
        query: {
          originDestinations: [
            {
              id: "1",
              originLocationCode: "BCN",
              destinationLocationCode: "LIS",
              departureDateTimeRange: { date: "2027-03-04" },
            },
            {
              id: "2",
              originLocationCode: "LIS",
              destinationLocationCode: "BCN",
              departureDateTimeRange: { date: "2027-03-09" },
            },
          ],
          travelers: [{ id: "1", travelerType: "ADULT" }],
          sources: ["GDS"],
          searchCriteria: { flightFilters: { carrierRestrictions: { includedCarrierCodes: ["TP"] } } },
        },
      },
    } as unknown as SearchQuery;
    expect(searchRuleCodes(readOnlyCopy(advanced))).toEqual({
      codes: { origins: ["BCN"], destinations: ["LIS"], carriers: ["TP"] },
      departureDate: "2027-03-04",
    });
    expect(searchRuleCodes(readOnlyCopy(SIMPLE))).toEqual({
      codes: { origins: ["MAD"], destinations: ["ORY"], carriers: [] },
      departureDate: "2027-01-15",
    });
  });

  it("a departure date that is no calendar date is read as none: no date rule matches, and nothing throws", async () => {
    const odd = withRequest({ departureDate: "2027-02-30" });
    expect(searchRuleCodes(readOnlyCopy(odd)).departureDate).toBeNull();
    expect(
      await harness([rule(RULE_1, { travelDateFrom: "2027-01-01" })]).selection.select(input([p], odd)),
    ).toBeUndefined();
    expect(await harness([rule(RULE_2, { origins: ["MAD"] })]).selection.select(input([p], odd))).toEqual({
      sources: [],
      reasons: [{ source: p, reason: `rule:${RULE_2}@1` }],
    });
  });
});

describe("a Velexis rule removes Velexis sources only (OBE-190 step 4, rule-ownership)", () => {
  const everything = rule(RULE_1, {});

  it("[OBE-190 AC3] never removes a source of the OTA's own account, even with a rule that names no source", async () => {
    const own = hookSource("amadeus", OWN_A.supplyId);
    const p = hookSource("pkfare", VELEXIS_P.supplyId);
    expect(await harness([everything]).selection.select(input([own, p]))).toEqual({
      sources: [own],
      reasons: [{ source: p, reason: `rule:${RULE_1}@1` }],
    });
    // Nor when a rule names the own source's supply id.
    expect(
      await harness([rule(RULE_2, { supplyIds: [OWN_A.supplyId] })]).selection.select(input([own])),
    ).toBeUndefined();
  });

  it.each([
    { name: "a source without a supply id", source: hookSource("amadeus", null) },
    { name: "a supply id that names no source", source: hookSource("pkfare", "sup_ZZZZZZZZZZZZZZZZ") },
    { name: "a value that is no supply id", source: hookSource("pkfare", "sup_bad") },
    { name: "a Velexis source of the other environment", source: hookSource("pkfare", LIVE_P.supplyId) },
    { name: "a source of another supplier than its id's", source: hookSource("amadeus", VELEXIS_P.supplyId) },
  ])("never removes $name", async ({ source }) => {
    const { selection } = harness([everything]);
    expect(await selection.select(input([source]))).toBeUndefined();
  });

  it("reads the owner in the call's environment, as OBE-197's support reads do", async () => {
    const p = hookSource("pkfare", LIVE_P.supplyId);
    expect(await harness([everything]).selection.select(input([p], SIMPLE, "live"))).toEqual({
      sources: [],
      reasons: [{ source: p, reason: `rule:${RULE_1}@1` }],
    });
  });

  it("a source whose owner names another tenant is never removed", async () => {
    const { selection, cache } = harness([everything]);
    cache.supplySource.mockResolvedValueOnce(
      platformSource(VELEXIS_P.sourceId, "pkfare", VELEXIS_P.supplyId, {
        credentialSource: "velexis",
        tenantId: OTHER_TENANT,
      }),
    );
    expect(await selection.select(input([hookSource("pkfare", VELEXIS_P.supplyId)]))).toBeUndefined();
  });

  it("a source whose owner is not of Velexis's credential source is never removed, even without a tenant", async () => {
    // The platform ties the two columns (supply_sources_owner_ck); the handler checks both, as OBE-197's rule does.
    const { selection, cache } = harness([everything]);
    cache.supplySource.mockResolvedValueOnce(
      platformSource(VELEXIS_P.sourceId, "pkfare", VELEXIS_P.supplyId, {
        credentialSource: "tenant",
        tenantId: null,
      }),
    );
    expect(await selection.select(input([hookSource("pkfare", VELEXIS_P.supplyId)]))).toBeUndefined();
  });
});

describe("a rule read that fails fails the hook (OBE-190 step 6, hook-failure-fails-closed)", () => {
  const p = hookSource("pkfare", VELEXIS_P.supplyId);

  it("throws when the rules cannot be read, before any owner is read", async () => {
    const { selection, reader, cache } = harness([]);
    reader.rules.mockRejectedValueOnce(new AppError("SERVICE_UNAVAILABLE"));
    await expect(selection.select(input([p]))).rejects.toThrow();
    expect(cache.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("throws when a source's owner cannot be read", async () => {
    for (const failing of ["supplySourceOfId", "supplySource"] as const) {
      const { selection, cache } = harness([rule(RULE_1, { origins: ["MAD"] })]);
      cache[failing].mockRejectedValueOnce(new Error("platform read failed"));
      await expect(selection.select(input([p]))).rejects.toThrow("platform read failed");
    }
  });

  it("through the engine: the search fails closed with 503, no source is called, and the log names no rule", async () => {
    const pkfare = new FakeAdapter({ supplier: "pkfare" });
    const amadeus = new FakeAdapter({ supplier: "amadeus" });
    const supplySource = (supplier: string, supplyId: string): SupplySource =>
      Object.freeze({
        supplier,
        supplyId,
        tenantId: TENANT,
        environment: "test",
        connectionId: `sc_${supplier}`,
      });
    const directory: SourceDirectory = {
      sources: vi.fn(() =>
        Promise.resolve({
          sources: [supplySource("amadeus", OWN_A.supplyId), supplySource("pkfare", VELEXIS_P.supplyId)],
          notOn: [],
        }),
      ),
      adapter: (supplier: string) => (supplier === "pkfare" ? pkfare : amadeus),
    };
    const { selection, reader, cache } = harness([rule(RULE_1, { origins: ["MAD"] })]);
    const logger = { setContext: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const engine = new SupplyEngine(directory, [selection.binding], logger as unknown as PinoLogger);
    const context = fakeCallContext({ tenantId: TENANT, environment: "test" });
    pkfare.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });
    amadeus.scriptSearch({ outcome: "ok", offers: [fakeOffer()] });

    // A rule that removes the Velexis source: it answers skipped with the rule's id and version, the own one is called.
    const removed = await engine.search(context, SIMPLE);
    expect(removed.kind === "searched" && removed.sources.map(({ outcome }) => outcome)).toEqual([
      "ok",
      "skipped",
    ]);
    expect(removed.kind === "searched" && removed.sources[1]).toMatchObject({ reason: `rule:${RULE_1}@1` });
    expect(pkfare.callsOf("search.send")).toEqual([]);
    expect(amadeus.callsOf("search.send")).toHaveLength(1);

    // The rules cannot be read: the hook fails, the search closes with 503, and no source is called.
    reader.rules.mockRejectedValueOnce(new Error(`rule ${RULE_1}: ${CONTENT.join(" ")}`));
    const closed = await engine.search(context, SIMPLE);
    expect(closed.kind === "searched" && closed.sources.map(({ outcome }) => outcome)).toEqual([
      "failed",
      "failed",
    ]);
    expect(
      closed.kind === "searched" &&
        closed.sources.map((answer) => (answer.outcome === "failed" ? answer.error.code : null)),
    ).toEqual(["SERVICE_UNAVAILABLE", "SERVICE_UNAVAILABLE"]);
    expect(amadeus.callsOf("search.send")).toHaveLength(1);
    expect(pkfare.callsOf("search.send")).toEqual([]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        hook: "pre-action",
        action: "search",
        handler: SUPPLIER_SELECTION,
        failure: "threw",
        closed: true,
      }),
      HOOK_FAILED_EVENT,
    );
    const logged = JSON.stringify([logger.error.mock.calls, logger.warn.mock.calls, logger.info.mock.calls]);
    for (const word of [RULE_1, ...CONTENT]) {
      expect(logged).not.toContain(word);
    }
    expect(cache.supplySourceOfId).toHaveBeenCalled();
  });

  it("is bound at the pre-action point of Search, under its name, and runs `select`", async () => {
    const { selection } = harness([rule(RULE_1, { origins: ["MAD"] })]);
    expect(selection.binding).toMatchObject({
      name: SUPPLIER_SELECTION,
      hook: "pre-action",
      action: "search",
    });
    expect(Object.isFrozen(selection.binding)).toBe(true);
    const select = vi.spyOn(selection, "select");
    const given = input([p]);
    await (selection.binding.run as (value: SearchPreActionInput) => unknown)(given);
    expect(select).toHaveBeenCalledExactlyOnceWith(given);
  });
});

describe("the supplier selection with PBE-088's reader over a fake platform cache", () => {
  it("removes the source a stored rule names, by the source's current supply id", async () => {
    const row: PlatformSupplyRule = Object.freeze({
      id: RULE_2,
      version: 5,
      hook: "pre-action",
      conditions: { origins: ["MAD"] },
      effect: { exclude_source: {} },
      priority: 10,
      activeFrom: null,
      activeUntil: null,
      sources: [{ role: "condition", supplySourceId: VELEXIS_P.sourceId }],
    });
    const cache = {
      velexisSupplyRules: vi.fn(() => Promise.resolve([row])),
      supplySource: vi.fn((id: string) => Promise.resolve(SOURCES[id] ?? null)),
      supplySourceOfId: vi.fn((supplyId: string) =>
        Promise.resolve(
          IDS[supplyId] === undefined ? null : { supplyId, supplySourceId: IDS[supplyId], current: true },
        ),
      ),
    };
    const logger = { setContext: vi.fn(), warn: vi.fn() };
    const reader = new VelexisSupplyRulesReader(
      cache as unknown as PlatformCache,
      logger as unknown as PinoLogger,
    );
    const selection = new SupplierSelection(
      reader,
      cache as unknown as PlatformCache,
      {
        now: () => new Date(NOW),
      } as Clock,
    );
    const p = hookSource("pkfare", VELEXIS_P.supplyId);
    const a = hookSource("amadeus", VELEXIS_A.supplyId);
    expect(await selection.select(input([a, p]))).toEqual({
      sources: [a],
      reasons: [{ source: p, reason: `rule:${RULE_2}@5` }],
    });
    expect(cache.velexisSupplyRules).toHaveBeenCalledExactlyOnceWith(TENANT, "test");
  });
});
