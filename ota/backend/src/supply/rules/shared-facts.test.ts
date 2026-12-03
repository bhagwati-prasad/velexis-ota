// What the handlers of Velexis's rules share (OBE-191; OBE-190's owner rule): whose a source is, and a calendar date.
// The supplier selection and the carrier rules call the same `velexisSupplyIdOf`, so for every source they agree on
// whether a Velexis rule may touch it: a rule that names no source removes exactly the sources at pre-action whose
// offers it blocks at post-action.
import { describe, expect, it, vi } from "vitest";
import { fakeOffer } from "../../../test/supply/fake-adapter";
import type { Clock } from "../../common/clock";
import type { PlatformCache } from "../../tenancy/platform-cache";
import type { PlatformSupplySource } from "../../tenancy/platform-read.types";
import { readOnlyCopy } from "../engine/checks";
import type { HookSource } from "../engine/hooks";
import type { SearchQuery } from "../interface";
import { CarrierRules } from "./carrier-rules";
import { calendarDate, velexisSupplyIdOf } from "./shared-facts";
import { SupplierSelection } from "./supplier-selection";
import type { SupplyEffect, SupplyRule } from "./supply-rules.types";
import type { VelexisSupplyRulesReader } from "./velexis-rules.reader";

const TENANT = "ten_01M4T9E68084G7ZWYRD6Z1RV0W";
const RULE = "rul_01M4TAC3D4E5F6G7H8J9K0M1N1";
const OLD = "sup_2M4N6P8R0T2V4X6Z";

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

/** Sources by id, each named by its supply id; the first has an old id too, and `ssr_retired` none current. */
const SOURCES: Readonly<Record<string, PlatformSupplySource>> = {
  ssr_p: platformSource("ssr_p", "pkfare", "sup_7K3QX9M2V8TB4N6H"),
  ssr_own: platformSource("ssr_own", "amadeus", "sup_3HJKMNPQRSTVWXYZ", {
    credentialSource: "tenant",
    tenantId: TENANT,
  }),
  ssr_live: platformSource("ssr_live", "pkfare", "sup_4ABCDEFGHJKMNPQR", { environment: "live" }),
  ssr_odd: platformSource("ssr_odd", "pkfare", "sup_8ABCDEFGHJKMNPQR", { tenantId: TENANT }),
  ssr_retired: platformSource("ssr_retired", "pkfare", null),
  ssr_tenantless: platformSource("ssr_tenantless", "pkfare", "sup_9ABCDEFGHJKMNPQR", {
    credentialSource: "tenant",
  }),
};
const IDS: Readonly<Record<string, string>> = {
  sup_7K3QX9M2V8TB4N6H: "ssr_p",
  [OLD]: "ssr_p",
  sup_3HJKMNPQRSTVWXYZ: "ssr_own",
  sup_4ABCDEFGHJKMNPQR: "ssr_live",
  sup_8ABCDEFGHJKMNPQR: "ssr_odd",
  sup_5ABCDEFGHJKMNPQR: "ssr_retired",
  sup_9ABCDEFGHJKMNPQR: "ssr_tenantless",
};

function cache() {
  return {
    supplySourceOfId: vi.fn((supplyId: string) =>
      Promise.resolve(
        IDS[supplyId] === undefined
          ? null
          : { supplyId, supplySourceId: IDS[supplyId], current: supplyId !== OLD },
      ),
    ),
    supplySource: vi.fn((id: string) => Promise.resolve(SOURCES[id] ?? null)),
  };
}

const source = (supplier: string, supplyId: string | null): HookSource =>
  Object.freeze({ supplier, supplyId });

/** Every kind of source a hook can get, with what the owner rule answers for it in the test environment. */
const CASES: ReadonlyArray<{
  readonly name: string;
  readonly source: HookSource;
  readonly owner: string | null | undefined;
}> = [
  {
    name: "a Velexis source",
    source: source("pkfare", "sup_7K3QX9M2V8TB4N6H"),
    owner: "sup_7K3QX9M2V8TB4N6H",
  },
  { name: "a Velexis source by its old id", source: source("pkfare", OLD), owner: "sup_7K3QX9M2V8TB4N6H" },
  {
    name: "a Velexis source with no current id",
    source: source("pkfare", "sup_5ABCDEFGHJKMNPQR"),
    owner: null,
  },
  { name: "the OTA's own source", source: source("amadeus", "sup_3HJKMNPQRSTVWXYZ"), owner: undefined },
  {
    name: "a source of the other environment",
    source: source("pkfare", "sup_4ABCDEFGHJKMNPQR"),
    owner: undefined,
  },
  {
    name: "a Velexis-credential source with a tenant",
    source: source("pkfare", "sup_8ABCDEFGHJKMNPQR"),
    owner: undefined,
  },
  // 2026-12-03 (review of OBE-191): the credential source is checked on its own, not only through the tenant.
  {
    name: "a source of another credential source without a tenant",
    source: source("pkfare", "sup_9ABCDEFGHJKMNPQR"),
    owner: undefined,
  },
  {
    name: "another supplier than the source's",
    source: source("amadeus", "sup_7K3QX9M2V8TB4N6H"),
    owner: undefined,
  },
  { name: "an id that names no source", source: source("pkfare", "sup_ZZZZZZZZZZZZZZZZ"), owner: undefined },
  { name: "a malformed id", source: source("pkfare", "sup_lower"), owner: undefined },
  { name: "no supply id", source: source("pkfare", null), owner: undefined },
];

describe("velexisSupplyIdOf: whose a source is (OBE-190's rule, shared since OBE-191)", () => {
  it.each(CASES)("answers $owner for $name", async ({ source: given, owner }) => {
    expect(await velexisSupplyIdOf(cache(), given, "test")).toBe(owner);
  });

  it("reads nothing for a source whose id cannot be a supply id", async () => {
    const reads = cache();
    expect(await velexisSupplyIdOf(reads, source("pkfare", "not-an-id"), "test")).toBeUndefined();
    expect(reads.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("a read that fails throws", async () => {
    const reads = cache();
    reads.supplySource.mockRejectedValueOnce(new Error("platform read failed"));
    await expect(velexisSupplyIdOf(reads, CASES[0]?.source as HookSource, "test")).rejects.toThrow(
      "platform read failed",
    );
  });
});

describe("calendarDate", () => {
  it("keeps a day that exists and reads anything else as none", () => {
    expect(calendarDate("2028-02-29")).toBe("2028-02-29");
    for (const value of ["2027-02-29", "2027-13-01", "2027-1-01", "20270101", "", undefined]) {
      expect(calendarDate(value), String(value)).toBeNull();
    }
  });
});

describe("the supplier selection and the carrier rules answer the same for the same id (OBE-191 step 5)", () => {
  it("a rule that names no source removes at pre-action exactly the sources whose offers it blocks at post-action", async () => {
    const now = new Date("2026-12-02T10:00:00Z");
    const exclude: SupplyRule = Object.freeze({
      id: RULE,
      version: 1,
      hook: "pre-action",
      conditions: {},
      effect: { kind: "exclude_source" } as SupplyEffect,
      priority: 10,
      activeFrom: null,
      activeUntil: null,
    });
    const blockAll: SupplyRule = Object.freeze({
      ...exclude,
      hook: "post-action",
      conditions: { carriers: ["ZZ"] },
      effect: { kind: "block_carrier" } as SupplyEffect,
    });
    const reader = {
      rules: vi.fn(() => Promise.resolve(Object.freeze({ rules: [exclude, blockAll], refused: [] }))),
    };
    const reads = cache();
    const clock = { now: () => new Date(now) } as Clock;
    const selection = new SupplierSelection(
      reader as unknown as VelexisSupplyRulesReader,
      reads as unknown as PlatformCache,
      clock,
    );
    const carriers = new CarrierRules(
      reader as unknown as VelexisSupplyRulesReader,
      reads as unknown as PlatformCache,
      clock,
    );
    const call = Object.freeze({
      tenantId: TENANT,
      environment: "test" as const,
      operation: "flights.search",
      requestId: "r",
    });
    const query = readOnlyCopy({
      request: {
        mode: "simple",
        originLocationCode: "LHR",
        destinationLocationCode: "JFK",
        departureDate: "2027-03-01",
        adults: 1,
      },
      currency: "EUR",
      defaults: { maxResults: 150 },
      scope: "customer",
    } as unknown as SearchQuery);
    const sources = CASES.map(({ source: given }) => given);
    const selected = await selection.select(
      Object.freeze({ call, query, sources: Object.freeze([...sources]) }),
    );
    const removed = new Set(
      selected !== undefined && "reasons" in selected ? selected.reasons?.map((r) => r.source) : [],
    );
    for (const { name, source: given, owner } of CASES) {
      const blocked = await carriers.onSearch(
        Object.freeze({ call, query, source: given, offers: Object.freeze([readOnlyCopy(fakeOffer())]) }),
      );
      // The fake offer is marketed and validated by ZZ: a Velexis source loses it, any other keeps it.
      expect([name, removed.has(given), blocked !== undefined]).toEqual([
        name,
        owner !== undefined,
        owner !== undefined,
      ]);
    }
  });
});
