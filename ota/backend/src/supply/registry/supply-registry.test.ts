// The supply registry against the fake adapter and a fake platform read (OBE-112, its step 6; multi-supplier plan
// §4.1, §4.2 and §4.4): a row whose source sells gives one source, no row or a level that refuses gives none with its
// reason, a row of another tenant or environment never serves, the look-up answers the registered adapter and an
// unknown supplier fails. Since OBE-146 (2026-11-30) the registry takes its sources from the supply source resolver,
// which reads the platform's supply registry: the fake platform cache answers the supply reads (`supplyRows`,
// `supplierState`, `supplySource`, and `PlatformCache.supplyOf` itself, which puts them together) and the fake platform
// read their loaders, and both fail on any other member, so the tests also show that the registry reads through
// `PlatformCache` alone: no cache of its own and no other platform query. The expected values of OBE-112's tests that
// change by design (ruling T): the read is `conn:supply:`, `supplier:` and `supply:src:` instead of `conn:amadeus:`,
// and a source carries its supply id instead of `supplyId: null`; every other assertion holds as it was.
// 2026-12-16 (OBE-160; ruling T): SupplyModule registers PKFare's adapter after Amadeus's, so the module's registered
// list, `REGISTERED_SUPPLIERS` and the `notOn` of a tenant without a connection gain PKFare's entry by design; the
// tests of the registry over the adapters a test gives (the harness) are unchanged.
import { Module, type Provider } from "@nestjs/common";
import { GLOBAL_MODULE_METADATA } from "@nestjs/common/constants";
import { ConfigService } from "@nestjs/config";
import { NestFactory } from "@nestjs/core";
import { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter } from "../../../test/supply/fake-adapter";
import { IdGenerator, newId } from "../../common/ids";
import { AmadeusTools } from "../../console/amadeus-tools.guard";
import { ConsoleModule } from "../../console/console.module";
import { JobsModule } from "../../jobs/jobs.module";
import {
  parseSupplierState,
  parseSupplyRows,
  parseSupplySource,
  PlatformCache,
  type CacheParser,
} from "../../tenancy/platform-cache";
import {
  AMADEUS_CREDENTIAL_STATUSES,
  PlatformReadRepository,
  type AmadeusCredentialStatus,
  type AmadeusEnvironment,
} from "../../tenancy/platform-read.repository";
import {
  SUPPLY_SALES_STOPS,
  type PlatformSupplierState,
  type PlatformSupplyRow,
  type PlatformSupplySource,
} from "../../tenancy/platform-read.types";
import { TenancyModule } from "../../tenancy/tenancy.module";
import { TenantTx } from "../../tenancy/tenant-tx";
import { AMADEUS_CAPABILITIES, AmadeusAdapter } from "../adapters/amadeus/amadeus.adapter";
import { AmadeusClient } from "../adapters/amadeus/amadeus.client";
import { AmadeusModule, AmadeusWorkerModule } from "../adapters/amadeus/amadeus.module";
import { AmadeusPriceCall } from "../adapters/amadeus/price-call";
import { ConnectionResolver } from "../adapters/amadeus/connection-resolver";
import { PKFARE_CAPABILITIES, PkfareAdapter } from "../adapters/pkfare/pkfare.adapter";
import { PKFARE_FETCH, PKFARE_KEYS, PkfareClient } from "../adapters/pkfare/pkfare.client";
import { PkfarePriceCall } from "../adapters/pkfare/price-call";
import { pkfareKeys } from "../adapters/pkfare/providers";
import { PkfareSearchCall } from "../adapters/pkfare/search-call";
import { PKFARE_TARGETS, type PkfareTargets } from "../adapters/pkfare/targets";
import { SupplierRequestsRepository } from "../supplier-requests.repository";
import {
  AmadeusToolsResolverWorkerModule,
  pkfareTargets,
  SupplyModule,
  SupplyWorkerModule,
} from "../supply.module";
import { AmadeusToolCalls } from "../tools/amadeus-tool-calls";
import {
  REGISTERED_SUPPLIERS,
  SUPPLIER_ADAPTERS,
  SupplyRegistry,
  UnknownSupplierError,
  type RegisteredAdapter,
} from "./supply-registry";
import { SupplierHostResolver, type TargetResolution } from "./supply-host-guard";
import { SupplySourceResolver, type SourceResolution } from "./supply-source-resolver";

/**
 * A fake of the Amadeus client, the adapter's one constructor parameter (OBE-115, OBE-120 and OBE-134: its search
 * call, its price call and its Read order call take it): the registry never calls it, and a call to Amadeus that
 * reached it would fail. The search call reads only the timeout of its operations (`timeoutMsOf`), when the engine
 * asks for its deadline.
 */
function fakeAmadeusClient(): AmadeusClient {
  return { timeoutMsOf: () => 30_000 } as unknown as AmadeusClient;
}

let supplyIds = 0;
/** A supply id as the CHECK of `supply_source_ids.supply_id` writes it, one per call. */
function newSupplyId(): string {
  supplyIds += 1;
  return `sup_${String(supplyIds).padStart(16, "0")}`;
}

/** A Velexis source of Amadeus, without a stop, with its current supply id, unless `overrides` say otherwise. */
function velexisSource(overrides: Partial<PlatformSupplySource> = {}): PlatformSupplySource {
  return Object.freeze({
    id: newId("ssr"),
    supplier: "amadeus",
    environment: "test",
    credentialSource: "velexis",
    tenantId: null,
    salesStop: null,
    supplyId: newSupplyId(),
    supplierAccountId: null,
    ...overrides,
  });
}

/**
 * A tenant's Amadeus supply row on `source` (a Velexis one unless given), `active` and switched on unless `overrides`
 * say otherwise.
 */
function connection(
  tenantId: string,
  overrides: Partial<PlatformSupplyRow> = {},
  source: PlatformSupplySource = velexisSource({ environment: overrides.environment ?? "test" }),
): { readonly row: PlatformSupplyRow; readonly source: PlatformSupplySource } {
  const row: PlatformSupplyRow = Object.freeze({
    connectionId: newId("sc"),
    tenantId,
    environment: "test",
    supplier: "amadeus",
    credentialSource: source.credentialSource,
    supplySourceId: source.id,
    salesEnabled: true,
    status: "active",
    ...overrides,
  });
  return { row, source };
}

/** Amadeus on in both environments: the platform's state since PBE-078. */
const AMADEUS_ON: readonly PlatformSupplierState[] = [
  { supplierId: "amadeus", environment: "test", salesEnabled: true },
  { supplierId: "amadeus", environment: "live", salesEnabled: true },
];

/** The members of the fake platform cache the registry may use: the supply reads and `supplyOf`. */
const CACHE_MEMBERS = new Set(["supplyRows", "supplierState", "supplySource", "supplyOf"]);

/** An object that answers `allowed` members and fails on any other: a read the registry may not make. */
function only<T extends object>(name: string, target: T, allowed: ReadonlySet<string>): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      if (typeof property === "string" && !allowed.has(property) && property !== "then") {
        throw new Error(`the registry read ${name}.${property}`);
      }
      return Reflect.get(object, property, receiver) as unknown;
    },
  });
}

interface World {
  /** The rows of `platform.supplier_connections` the fake platform read knows, each with its source. */
  readonly connections?: ReadonlyArray<{
    readonly row: PlatformSupplyRow;
    readonly source: PlatformSupplySource;
  }>;
  /** The suppliers' global states the fake platform read knows (Amadeus on in both environments by default). */
  readonly states?: readonly PlatformSupplierState[];
  /** What the fake platform read answers instead of looking the rows up (a row of another tenant, say). */
  readonly answer?: (tenantId: string, environment: AmadeusEnvironment) => readonly PlatformSupplyRow[];
  /** Rows the fake cache already holds, by `<tenantId>:<env>`: a hit, which never loads. */
  readonly cached?: Readonly<Record<string, readonly PlatformSupplyRow[]>>;
  readonly adapters?: readonly RegisteredAdapter[];
}

/**
 * A registry over a fake platform read that knows `world` and a fake platform cache: a hit answers the cached entry,
 * a miss loads through the cache's loader and round-trips the value through JSON and the parser, as Redis would. The
 * cache's `supplyOf` is PlatformCache's own, over the fake's three reads.
 */
function harness(world: World = {}) {
  const states = world.states ?? AMADEUS_ON;
  const supplyRows = vi.fn((tenantId: string, environment: AmadeusEnvironment) =>
    Promise.resolve([
      ...(world.answer?.(tenantId, environment) ??
        (world.connections ?? [])
          .map(({ row }) => row)
          .filter((row) => row.tenantId === tenantId && row.environment === environment)),
    ]),
  );
  const supplierState = vi.fn((supplierId: string, environment: AmadeusEnvironment) =>
    Promise.resolve(
      states.find((state) => state.supplierId === supplierId && state.environment === environment) ?? null,
    ),
  );
  const supplySource = vi.fn((sourceId: string) =>
    Promise.resolve(world.connections?.find(({ source }) => source.id === sourceId)?.source ?? null),
  );
  const platform = only("platform", { supplyRows, supplierState, supplySource }, CACHE_MEMBERS);
  const throughJson = async <T>(load: () => Promise<T | null>, parse: CacheParser<T>): Promise<T | null> => {
    const value = await load();
    return value === null ? null : (parse(JSON.parse(JSON.stringify(value))) ?? null);
  };
  const cacheRows = vi.fn(async (tenantId: string, environment: AmadeusEnvironment) => {
    const key = `${tenantId}:${environment}`;
    if (world.cached !== undefined && key in world.cached) {
      return world.cached[key] ?? [];
    }
    return (
      (await throughJson(async () => {
        const rows = await platform.supplyRows(tenantId, environment);
        return rows.length === 0 ? null : rows;
      }, parseSupplyRows)) ?? []
    );
  });
  const fake = Object.assign(Object.create(PlatformCache.prototype) as PlatformCache, {
    supplyRows: cacheRows,
    supplierState: vi.fn((supplierId: string, environment: AmadeusEnvironment) =>
      throughJson(() => platform.supplierState(supplierId, environment), parseSupplierState),
    ),
    supplySource: vi.fn((sourceId: string) =>
      throughJson(() => platform.supplySource(sourceId), parseSupplySource),
    ),
  });
  const cache = only("cache", fake, CACHE_MEMBERS);
  const adapters = world.adapters ?? [new AmadeusAdapter(fakeAmadeusClient())];
  const registry = new SupplyRegistry(cache, platform as unknown as PlatformReadRepository, adapters);
  return { registry, supplyRows, supplierState, supplySource, cacheRows };
}

describe("sources", () => {
  it("a row whose source sells gives one source: Amadeus, its supply id, the connection it is read from", async () => {
    const tenantId = newId("ten");
    const sells = connection(tenantId);
    const { registry, cacheRows, supplyRows, supplierState, supplySource } = harness({
      connections: [sells],
    });

    const answer = await registry.sources(tenantId, "test");

    expect(answer).toEqual({
      sources: [
        {
          supplier: "amadeus",
          supplyId: sells.source.supplyId,
          tenantId,
          environment: "test",
          connectionId: sells.row.connectionId,
        },
      ],
      notOn: [],
    });
    expect(answer.sources[0]?.supplyId).toMatch(/^sup_[0-9A-HJKMNP-TV-Z]{16}$/);
    expect(Object.isFrozen(answer)).toBe(true);
    expect(Object.isFrozen(answer.sources)).toBe(true);
    expect(Object.isFrozen(answer.sources[0])).toBe(true);
    // Through the cache's supply reads (conn:supply:<tenantId>:test, supplier:amadeus:test, supply:src:<id>), each
    // loaded once by the platform read.
    expect(cacheRows).toHaveBeenCalledTimes(1);
    expect(cacheRows).toHaveBeenCalledWith(tenantId, "test");
    expect(supplyRows).toHaveBeenCalledWith(tenantId, "test");
    expect(supplierState).toHaveBeenCalledWith("amadeus", "test");
    expect(supplySource).toHaveBeenCalledWith(sells.source.id);
  });

  it("reads through PlatformCache only: a cached entry is answered without a platform query of the rows", async () => {
    const tenantId = newId("ten");
    const sells = connection(tenantId);
    const { registry, cacheRows, supplyRows } = harness({
      connections: [sells],
      cached: { [`${tenantId}:test`]: [sells.row] },
    });

    const answer = await registry.sources(tenantId, "test");

    expect(answer.sources.map((source) => source.connectionId)).toEqual([sells.row.connectionId]);
    expect(cacheRows).toHaveBeenCalledTimes(1);
    expect(supplyRows).not.toHaveBeenCalled();
  });

  it("keeps no answer of its own: each question reads the platform cache again", async () => {
    const tenantId = newId("ten");
    const sells = connection(tenantId);
    const cached: Record<string, readonly PlatformSupplyRow[]> = { [`${tenantId}:test`]: [sells.row] };
    const { registry, cacheRows } = harness({ connections: [sells], cached });

    expect((await registry.sources(tenantId, "test")).sources).toHaveLength(1);
    // The platform disabled the connection; its `connection` invalidation replaced the cache entry.
    cached[`${tenantId}:test`] = [{ ...sells.row, status: "disabled" }];
    expect(await registry.sources(tenantId, "test")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "connection_not_active" }],
    });
    expect(cacheRows).toHaveBeenCalledTimes(2);
  });

  it("answers a cached list without a row of the supplier with no source, without a platform query", async () => {
    const tenantId = newId("ten");
    const other = connection(tenantId, { supplier: "pkfare" });
    const { registry, supplyRows } = harness({
      connections: [connection(tenantId)],
      cached: { [`${tenantId}:test`]: [other.row] },
    });

    expect(await registry.sources(tenantId, "test")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    expect(supplyRows).not.toHaveBeenCalled();
  });

  it("no row gives none, with the reason no_connection", async () => {
    const { registry, supplyRows } = harness();
    const tenantId = newId("ten");

    const answer = await registry.sources(tenantId, "live");

    expect(answer).toEqual({ sources: [], notOn: [{ supplier: "amadeus", reason: "no_connection" }] });
    expect(Object.isFrozen(answer.notOn[0])).toBe(true);
    expect(supplyRows).toHaveBeenCalledWith(tenantId, "live");
  });

  const notActive = AMADEUS_CREDENTIAL_STATUSES.filter(
    (status): status is Exclude<AmadeusCredentialStatus, "active"> => status !== "active",
  );

  it("knows every status but active as not active", () => {
    expect(notActive).toEqual(["pending_verification", "invalid_credentials", "disabled"]);
  });

  it.each(notActive)(
    "a row with status %s gives none, with the reason connection_not_active",
    async (status) => {
      const tenantId = newId("ten");
      const { registry } = harness({ connections: [connection(tenantId, { status })] });

      expect(await registry.sources(tenantId, "test")).toEqual({
        sources: [],
        notOn: [{ supplier: "amadeus", reason: "connection_not_active" }],
      });
    },
  );

  it("[OBE-146 AC1] with the global switch off, the source no longer sells: supplier_off", async () => {
    const tenantId = newId("ten");
    const sells = connection(tenantId);
    const off = harness({
      connections: [sells],
      states: [{ supplierId: "amadeus", environment: "test", salesEnabled: false }, AMADEUS_ON[1]!],
    });
    expect(await off.registry.sources(tenantId, "test")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "supplier_off" }],
    });
    // A supplier the platform has no state row for in the environment is off too.
    const unknown = harness({ connections: [sells], states: [] });
    expect((await unknown.registry.sources(tenantId, "test")).notOn).toEqual([
      { supplier: "amadeus", reason: "supplier_off" },
    ]);
  });

  it("[OBE-146 AC1] with the per-tenant switch off, the source no longer sells: connection_off", async () => {
    const tenantId = newId("ten");
    const { registry } = harness({ connections: [connection(tenantId, { salesEnabled: false })] });

    expect(await registry.sources(tenantId, "test")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "connection_off" }],
    });
  });

  it.each(SUPPLY_SALES_STOPS)(
    "[OBE-146 AC1] with a stop set by %s, the source no longer sells: source_stopped",
    async (stop) => {
      const tenantId = newId("ten");
      const { registry } = harness({
        connections: [connection(tenantId, {}, velexisSource({ salesStop: stop }))],
      });

      expect(await registry.sources(tenantId, "test")).toEqual({
        sources: [],
        notOn: [{ supplier: "amadeus", reason: "source_stopped" }],
      });
    },
  );

  it("[OBE-146 AC1] switched on again, the source sells after its cache entry ends", async () => {
    const tenantId = newId("ten");
    const sells = connection(tenantId);
    const cached: Record<string, readonly PlatformSupplyRow[]> = {
      [`${tenantId}:test`]: [{ ...sells.row, salesEnabled: false }],
    };
    const { registry } = harness({ connections: [sells], cached });

    expect((await registry.sources(tenantId, "test")).notOn).toEqual([
      { supplier: "amadeus", reason: "connection_off" },
    ]);
    // The platform switched the row on; after its `connection` event (or the 60 s lifetime) the entry holds the row
    // as it is now.
    cached[`${tenantId}:test`] = [sells.row];
    expect((await registry.sources(tenantId, "test")).sources.map((source) => source.supplyId)).toEqual([
      sells.source.supplyId,
    ]);
  });

  it("[OBE-146] a row without a source, or whose source has no current id, does not sell: no_supply_source", async () => {
    const tenantId = newId("ten");
    const withoutSource = connection(tenantId, { supplySourceId: null });
    expect(
      (await harness({ connections: [withoutSource] }).registry.sources(tenantId, "test")).notOn,
    ).toEqual([{ supplier: "amadeus", reason: "no_supply_source" }]);
    const withoutId = connection(tenantId, {}, velexisSource({ supplyId: null }));
    expect((await harness({ connections: [withoutId] }).registry.sources(tenantId, "test")).notOn).toEqual([
      { supplier: "amadeus", reason: "no_supply_source" },
    ]);
  });

  it("[OBE-146 AC3] a source of another tenant, environment or supplier never sells for the row", async () => {
    const [mine, other] = [newId("ten"), newId("ten")];
    const sources = [
      // Another OTA's own source.
      velexisSource({ credentialSource: "tenant", tenantId: other }),
      // A source of the other environment.
      velexisSource({ environment: "live" }),
      // A source of another supplier.
      velexisSource({ supplier: "pkfare" }),
    ];
    for (const source of sources) {
      const row = connection(mine, { credentialSource: "velexis", supplySourceId: source.id }, source);
      const { registry } = harness({ connections: [row] });
      expect((await registry.sources(mine, "test")).notOn).toEqual([
        { supplier: "amadeus", reason: "no_supply_source" },
      ]);
    }
    // The OTA's own source sells for its own row.
    const own = connection(mine, {}, velexisSource({ credentialSource: "tenant", tenantId: mine }));
    expect((await harness({ connections: [own] }).registry.sources(mine, "test")).sources).toHaveLength(1);
  });

  it("[OBE-146] a row of a supplier without a registered adapter is left out", async () => {
    const tenantId = newId("ten");
    const pkfare = connection(tenantId, { supplier: "pkfare" }, velexisSource({ supplier: "pkfare" }));
    const amadeus = connection(tenantId);
    const { registry } = harness({
      connections: [pkfare, amadeus],
      states: [...AMADEUS_ON, { supplierId: "pkfare", environment: "test", salesEnabled: true }],
    });

    expect((await registry.sources(tenantId, "test")).sources.map((source) => source.supplier)).toEqual([
      "amadeus",
    ]);
  });

  it("a row of another tenant never serves, even when the read answers it", async () => {
    const [mine, other] = [newId("ten"), newId("ten")];
    const otherRow = connection(other);

    // The platform knows the other tenant's row only.
    const known = harness({ connections: [otherRow] });
    expect(await known.registry.sources(mine, "test")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    // A read (or a cache entry) that answers the other tenant's row for this tenant still serves nothing.
    const misread = harness({ connections: [otherRow], answer: () => [otherRow.row] });
    expect(await misread.registry.sources(mine, "test")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    const miscached = harness({ connections: [otherRow], cached: { [`${mine}:test`]: [otherRow.row] } });
    expect(await miscached.registry.sources(mine, "test")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    // The other tenant's own question is answered with its own row.
    expect((await known.registry.sources(other, "test")).sources).toEqual([
      {
        supplier: "amadeus",
        supplyId: otherRow.source.supplyId,
        tenantId: other,
        environment: "test",
        connectionId: otherRow.row.connectionId,
      },
    ]);
  });

  it("a row of another environment never serves, even when the read answers it", async () => {
    const tenantId = newId("ten");
    const testRow = connection(tenantId, { environment: "test" });

    const known = harness({ connections: [testRow] });
    expect(await known.registry.sources(tenantId, "live")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    const misread = harness({ connections: [testRow], answer: () => [testRow.row] });
    expect(await misread.registry.sources(tenantId, "live")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    const miscached = harness({ connections: [testRow], cached: { [`${tenantId}:live`]: [testRow.row] } });
    expect(await miscached.registry.sources(tenantId, "live")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    expect((await known.registry.sources(tenantId, "test")).sources).toHaveLength(1);
  });

  it("reports the connection whatever its credential source, and checks no account or office", async () => {
    const own = newId("ten");
    const ownRow = connection(own, {}, velexisSource({ credentialSource: "tenant", tenantId: own }));
    // The supply rows carry no credentials, account or offices: the connection resolver checks them at the call.
    const bare = newId("ten");
    const bareRow = connection(bare);
    const { registry } = harness({ connections: [ownRow, bareRow] });

    expect((await registry.sources(own, "test")).sources).toEqual([
      {
        supplier: "amadeus",
        supplyId: ownRow.source.supplyId,
        tenantId: own,
        environment: "test",
        connectionId: ownRow.row.connectionId,
      },
    ]);
    expect((await registry.sources(bare, "test")).sources).toEqual([
      {
        supplier: "amadeus",
        supplyId: bareRow.source.supplyId,
        tenantId: bare,
        environment: "test",
        connectionId: bareRow.row.connectionId,
      },
    ]);
  });

  it("passes on a platform that cannot be read", async () => {
    const failure = new Error("platform unavailable");
    const { registry } = harness({
      answer: () => {
        throw failure;
      },
    });

    await expect(registry.sources(newId("ten"), "test")).rejects.toBe(failure);
  });
});

describe("adapter look-up", () => {
  it("answers the adapter registered for a supplier", () => {
    const fake = new FakeAdapter();
    const amadeus = new AmadeusAdapter(fakeAmadeusClient());
    const { registry } = harness({ adapters: [fake, amadeus] });

    expect(registry.adapter("fake")).toBe(fake);
    expect(registry.adapter("amadeus")).toBe(amadeus);
  });

  it.each(["pkfare", "", "FAKE", " fake", "amadeus"])(
    "an unknown supplier (%j) is a typed failure, never a default",
    (supplier) => {
      // One adapter only, so a look-up that fell back to "the" adapter would answer it.
      const { registry } = harness({ adapters: [new FakeAdapter()] });

      const failure = (() => {
        try {
          registry.adapter(supplier);
        } catch (error: unknown) {
          return error;
        }
        return undefined;
      })();

      expect(failure).toBeInstanceOf(UnknownSupplierError);
      expect(failure).toMatchObject({ name: "UnknownSupplierError", supplier });
    },
  );

  it("refuses two adapters of one supplier", () => {
    expect(() => harness({ adapters: [new FakeAdapter(), new FakeAdapter()] })).toThrow(
      'Two supplier adapters are registered for "fake"',
    );
  });
});

describe("capabilities", () => {
  it("is the declaration of the source's adapter", () => {
    const fake = new FakeAdapter({ supplier: "fake-a" }).scriptCapabilities({ findOrder: "none" });
    const other = new FakeAdapter({ supplier: "fake-b" });
    const { registry } = harness({ adapters: [fake, other] });

    expect(registry.capabilities({ supplier: "fake-a" })).toBe(fake.capabilities);
    expect(registry.capabilities({ supplier: "fake-a" }).findOrder).toBe("none");
    expect(registry.capabilities({ supplier: "fake-b" })).toBe(other.capabilities);
    expect(registry.capabilities({ supplier: "fake-b" }).findOrder).toBe("our_reference");
  });

  it("of today's source is the Amadeus declaration", async () => {
    const tenantId = newId("ten");
    const { registry } = harness({ connections: [connection(tenantId)] });

    const [source] = (await registry.sources(tenantId, "test")).sources;

    expect(source).toBeDefined();
    expect(registry.capabilities(source!)).toBe(AMADEUS_CAPABILITIES);
  });

  it("of a source whose supplier has no adapter fails with the typed failure", async () => {
    const tenantId = newId("ten");
    // Today's source as a registry with the Amadeus adapter answers it (since OBE-146 a registry without that adapter
    // reads no Amadeus row at all).
    const [source] = (
      await harness({ connections: [connection(tenantId)] }).registry.sources(tenantId, "test")
    ).sources;
    const { registry } = harness({ connections: [connection(tenantId)], adapters: [new FakeAdapter()] });

    expect(source).toBeDefined();
    expect(() => registry.capabilities(source!)).toThrow(UnknownSupplierError);
  });
});

describe("SupplyModule", () => {
  /**
   * SupplyModule's own providers, on a context whose platform cache and read, Amadeus client and connection resolver
   * are fakes (no PostgreSQL, Redis or Amadeus): since OBE-115, OBE-120 and OBE-134 the Amadeus adapter takes the
   * client, which AmadeusModule exports; since OBE-138 the Amadeus tools class takes the client and the resolver, which
   * AmadeusModule exports in the API and AmadeusToolsResolverWorkerModule in the worker. Since OBE-160 the PKFare
   * client also takes what the app's global modules provide (the tenant transaction, the ids, the logger and the
   * configuration), fakes here, and the process's KEKs, whose loader (`pkfareKeys`, which reads MASTER_KEY_DIR) a fake
   * key provider replaces.
   */
  async function contextOfSupplyProviders(module: object = SupplyModule) {
    const providers = Reflect.getMetadata("providers", module) as Provider[];
    // Plain objects: Nest looks for lifecycle hooks on every provider, which `only` would refuse.
    const platform = { supplyRows: vi.fn(() => Promise.resolve([])) };
    const cache = { supplyOf: vi.fn(() => Promise.resolve(null)) };
    const resolver = { resolve: vi.fn(() => Promise.resolve({ credentialSource: "tenant" })) };
    @Module({
      providers: [
        ...providers,
        { provide: PlatformCache, useValue: cache },
        { provide: PlatformReadRepository, useValue: platform },
        { provide: AmadeusClient, useValue: fakeAmadeusClient() },
        { provide: ConnectionResolver, useValue: resolver },
        { provide: TenantTx, useValue: {} },
        { provide: IdGenerator, useValue: {} },
        { provide: PinoLogger, useValue: { info: vi.fn(), warn: vi.fn() } },
        { provide: ConfigService, useValue: { get: vi.fn(() => undefined) } },
        { provide: PKFARE_KEYS, useValue: {} },
      ],
    })
    class SupplyProvidersModule {}
    return NestFactory.createApplicationContext(SupplyProvidersModule, { logger: false });
  }

  it("provides the registry, with the Amadeus adapter registered, and exports the registry and (OBE-138) the Amadeus tools class", async () => {
    // Ruling T: the exports gain the Amadeus tools class by design (OBE-138's note of 2026-11-30); the registry stays.
    expect(Reflect.getMetadata("exports", SupplyModule)).toEqual([SupplyRegistry, AmadeusToolCalls]);
    const app = await contextOfSupplyProviders();
    try {
      const registry = app.get(SupplyRegistry);
      // [OBE-146] The supply source resolver is a provider of the module, on the process's platform cache, and the
      // registry takes its sources from that provider, not from one of its own.
      expect(app.get(SupplySourceResolver)).toBeInstanceOf(SupplySourceResolver);
      expect((registry as unknown as { resolver: unknown }).resolver).toBe(app.get(SupplySourceResolver));
      // Ruling T (OBE-160, by design): the PKFare adapter is registered after Amadeus's, so the registered list holds
      // both, in the registry's order, and a tenant without a connection of either has both in `notOn`.
      expect(app.get<readonly RegisteredAdapter[]>(SUPPLIER_ADAPTERS)).toEqual([
        app.get(AmadeusAdapter),
        app.get(PkfareAdapter),
      ]);
      expect(registry.adapter("amadeus")).toBe(app.get(AmadeusAdapter));
      expect(registry.capabilities({ supplier: "amadeus" })).toBe(AMADEUS_CAPABILITIES);
      expect(await registry.sources(newId("ten"), "test")).toEqual({
        sources: [],
        notOn: [
          { supplier: "amadeus", reason: "no_connection" },
          { supplier: "pkfare", reason: "no_connection" },
        ],
      });
    } finally {
      await app.close();
    }
  });

  it("[OBE-160] registers the PKFare adapter on its client of OBE-159 and the target of its calls, in both modules", async () => {
    for (const module of [SupplyModule, SupplyWorkerModule]) {
      const providers = Reflect.getMetadata("providers", module) as unknown[];
      for (const provider of [
        PkfareAdapter,
        PkfareClient,
        SupplierRequestsRepository,
        SupplierHostResolver,
        pkfareKeys,
        pkfareTargets,
      ]) {
        expect(providers).toContain(provider);
      }
      const app = await contextOfSupplyProviders(module);
      try {
        const adapter = app.get(PkfareAdapter);
        expect(app.get(SupplyRegistry).adapter("pkfare")).toBe(adapter);
        expect(app.get(SupplyRegistry).capabilities({ supplier: "pkfare" })).toBe(PKFARE_CAPABILITIES);
        expect(adapter.search).toBeInstanceOf(PkfareSearchCall);
        expect(adapter.price).toBeInstanceOf(PkfarePriceCall);
        // The client the search call takes is the context's, on the built-in fetch and the context's KEKs.
        expect((adapter.search as unknown as { client: unknown }).client).toBe(app.get(PkfareClient));
        expect((adapter.search as unknown as { targets: unknown }).targets).toBe(app.get(PKFARE_TARGETS));
        expect(typeof app.get(PKFARE_FETCH)).toBe("function");
        expect((app.get(PkfareClient) as unknown as { keys: unknown }).keys).toBe(app.get(PKFARE_KEYS));
        // The deadline of its search: the adapter's constant, OBE-167's number (import(): only these lines change).
        expect(adapter.search.deadlineMs).toBe(
          (await import("../adapters/pkfare/search-call.js")).PKFARE_SEARCH_DEADLINE_MS,
        );
      } finally {
        await app.close();
      }
    }
    // The KEKs are those of MASTER_KEY_DIR, read through the configuration, as AmadeusModule reads its own.
    expect(pkfareKeys.provide).toBe(PKFARE_KEYS);
    expect(pkfareKeys.inject).toEqual([ConfigService]);
    expect(pkfareTargets.inject).toEqual([SupplySourceResolver, SupplierHostResolver]);
  });

  it("[OBE-160] binds the target of the PKFare calls to the tenant's PKFare source that sells and its guarded host", async () => {
    const target = {
      supplier: "pkfare",
      environment: "test",
      host: "http://127.0.0.1:4950",
      from: "override",
      supplyId: "sup_0000000000000001",
      account: { id: "sac_1", partnerId: "partner", partnerKeyCiphertext: "c2VhbGVk" },
    };
    const resolve = vi.fn(
      (_tenantId: string, _environment: string, supplier: string): Promise<SourceResolution> =>
        Promise.resolve(
          supplier === "pkfare"
            ? {
                ok: true,
                source: {
                  supplier,
                  supplyId: "sup_0000000000000001",
                  supplySourceId: "ssr_1",
                  tenantId: "ten_1",
                  environment: "test",
                  connectionId: "sc_1",
                },
              }
            : { ok: false, supplier, reason: "no_connection" },
        ),
    );
    const hosts = {
      target: vi.fn((): Promise<TargetResolution> => Promise.resolve({ ok: true, target } as never)),
    };
    const targets = pkfareTargets.useFactory(
      { resolve } as unknown as SupplySourceResolver,
      hosts as unknown as SupplierHostResolver,
    ) as PkfareTargets;

    expect(await targets.target({ tenantId: "ten_1", environment: "test" })).toEqual({ ok: true, target });
    // The source that sells, then its host and account: the guard of OBE-146, never a host of its own.
    expect(resolve).toHaveBeenCalledWith("ten_1", "test", "pkfare", "sell");
    expect(hosts.target).toHaveBeenCalledWith({
      supplier: "pkfare",
      environment: "test",
      supplySourceId: "ssr_1",
      supplyId: "sup_0000000000000001",
    });

    // No source that sells, a source without its `ssr_` id, a host the guard refuses: no target, and why.
    resolve.mockResolvedValueOnce({ ok: false, supplier: "pkfare", reason: "connection_off" });
    expect(await targets.target({ tenantId: "ten_1", environment: "test" })).toEqual({
      ok: false,
      reason: "connection_off",
    });
    resolve.mockResolvedValueOnce({
      ok: true,
      source: {
        supplier: "pkfare",
        supplyId: null,
        supplySourceId: null,
        tenantId: "ten_1",
        environment: "test",
        connectionId: "sc_1",
      },
    });
    expect(await targets.target({ tenantId: "ten_1", environment: "test" })).toEqual({
      ok: false,
      reason: "no_supply_source",
    });
    hosts.target.mockResolvedValueOnce({ ok: false, reason: "not_official" });
    expect(await targets.target({ tenantId: "ten_1", environment: "test" })).toEqual({
      ok: false,
      reason: "not_official",
    });
    expect(hosts.target).toHaveBeenCalledTimes(2);
  });

  it("[OBE-115] imports AmadeusModule, whose client the Amadeus adapter's search call takes", async () => {
    const imports = Reflect.getMetadata("imports", SupplyModule) as unknown[];
    expect(imports).toContain(AmadeusModule);
    const app = await contextOfSupplyProviders();
    try {
      const adapter = app.get(AmadeusAdapter);
      expect(adapter.search.deadlineMs).toBe(30_000);
    } finally {
      await app.close();
    }
  });

  it("[OBE-134] imports AmadeusModule, whose client the Amadeus adapter's Read order call takes", async () => {
    expect(Reflect.getMetadata("imports", SupplyModule)).toContain(AmadeusModule);
    const app = await contextOfSupplyProviders();
    try {
      expect(app.get(AmadeusAdapter).readOrder).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it("[OBE-120] imports AmadeusModule, whose client the Amadeus adapter's price call takes", async () => {
    const imports = Reflect.getMetadata("imports", SupplyModule) as unknown[];
    expect(imports).toContain(AmadeusModule);
    const app = await contextOfSupplyProviders();
    try {
      const adapter = app.get(AmadeusAdapter);
      expect(adapter.price).toBeInstanceOf(AmadeusPriceCall);
      // The client the price call takes is the one of the context (AmadeusModule's in the app).
      expect((adapter as unknown as { client: unknown }).client).toBe(app.get(AmadeusClient));
      expect((adapter.price as unknown as { client: unknown }).client).toBe(app.get(AmadeusClient));
    } finally {
      await app.close();
    }
  });

  it("[OBE-134] has a worker twin on the worker's tenancy module and Amadeus client, with the same providers", async () => {
    const imports = Reflect.getMetadata("imports", SupplyWorkerModule) as unknown[];
    expect(imports).toContain(AmadeusWorkerModule);
    expect(imports).not.toContain(AmadeusModule);
    expect(imports).toContain(TenancyModule.forWorker());
    expect(imports).not.toContain(TenancyModule.forApi());
    expect(Reflect.getMetadata("providers", SupplyWorkerModule)).toEqual(
      Reflect.getMetadata("providers", SupplyModule),
    );
    // Ruling T: the exports gain the Amadeus tools class by design (OBE-138's note of 2026-11-30).
    expect(Reflect.getMetadata("exports", SupplyWorkerModule)).toEqual([SupplyRegistry, AmadeusToolCalls]);
    const app = await contextOfSupplyProviders(SupplyWorkerModule);
    try {
      expect(app.get(SupplyRegistry).adapter("amadeus")).toBe(app.get(AmadeusAdapter));
      expect(app.get(SupplySourceResolver)).toBeInstanceOf(SupplySourceResolver);
      expect((app.get(SupplyRegistry) as unknown as { resolver: unknown }).resolver).toBe(
        app.get(SupplySourceResolver),
      );
    } finally {
      await app.close();
    }
  });

  it("[OBE-138] provides the Amadeus tools class in both modules, on the context's client, connection resolver and (OBE-149) platform cache", async () => {
    for (const module of [SupplyModule, SupplyWorkerModule]) {
      expect(Reflect.getMetadata("providers", module)).toContain(AmadeusToolCalls);
      expect(Reflect.getMetadata("exports", module)).toContain(AmadeusToolCalls);
      const app = await contextOfSupplyProviders(module);
      try {
        const tools = app.get(AmadeusToolCalls);
        expect((tools as unknown as { client: unknown }).client).toBe(app.get(AmadeusClient));
        expect((tools as unknown as { resolver: unknown }).resolver).toBe(app.get(ConnectionResolver));
        // Ruling T (OBE-149 step 2): the own-account guard reads the supply registry through the context's platform
        // cache, no longer the resolver's credential source: the context's cache has no row for the tenant (no own
        // source), so the tools stay closed although the fake resolver answers `tenant`.
        expect((tools as unknown as { cache: unknown }).cache).toBe(app.get(PlatformCache));
        const tenantId = newId("ten");
        expect(await tools.ownAccount(tenantId, "test")).toBe(false);
        const cache = app.get(PlatformCache) as unknown as { supplyOf: ReturnType<typeof vi.fn> };
        expect(cache.supplyOf).toHaveBeenCalledWith(tenantId, "test", "amadeus");
        const resolver = app.get(ConnectionResolver) as unknown as { resolve: ReturnType<typeof vi.fn> };
        expect(resolver.resolve).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    }
  });

  it("[OBE-138] gives the worker's tools class a connection resolver on the worker's tenancy module; the API's comes from AmadeusModule", () => {
    // The API: AmadeusModule exports the resolver, and SupplyModule provides none of its own.
    expect(Reflect.getMetadata("imports", SupplyModule)).not.toContain(AmadeusToolsResolverWorkerModule);
    expect(Reflect.getMetadata("providers", SupplyModule)).not.toContain(ConnectionResolver);
    // The worker: AmadeusWorkerModule exports the client alone, so the resolver module joins it.
    expect(Reflect.getMetadata("imports", SupplyWorkerModule)).toContain(AmadeusToolsResolverWorkerModule);
    const imports = Reflect.getMetadata("imports", AmadeusToolsResolverWorkerModule) as unknown[];
    expect(imports).toEqual([TenancyModule.forWorker()]);
    expect(Reflect.getMetadata("providers", AmadeusToolsResolverWorkerModule)).toEqual([ConnectionResolver]);
    expect(Reflect.getMetadata("exports", AmadeusToolsResolverWorkerModule)).toEqual([ConnectionResolver]);
  });

  it("[OBE-138] is imported by the global ConsoleModule, which re-exports it beside AmadeusTools, and its worker twin by JobsModule", () => {
    // The API (the note of 2026-11-30): ConsoleModule imports SupplyModule for its tool services and re-exports it,
    // so the class is visible wherever AmadeusTools is; Nest re-exports a module, not one of its providers. Nothing
    // outside ConsoleModule injects the class today, so only this pin keeps the re-export.
    expect(Reflect.getMetadata(GLOBAL_MODULE_METADATA, ConsoleModule)).toBe(true);
    expect(Reflect.getMetadata("imports", ConsoleModule)).toContain(SupplyModule);
    expect(Reflect.getMetadata("exports", ConsoleModule)).toEqual(
      expect.arrayContaining([AmadeusTools, SupplyModule]),
    );
    expect(Reflect.getMetadata("imports", ConsoleModule)).not.toContain(SupplyWorkerModule);
    // The worker: JobsModule imports the twin for the queue poller, never the API's module.
    expect(Reflect.getMetadata("imports", JobsModule)).toContain(SupplyWorkerModule);
    expect(Reflect.getMetadata("imports", JobsModule)).not.toContain(SupplyModule);
  });

  it("[OBE-126] REGISTERED_SUPPLIERS names exactly the suppliers of the adapters SupplyModule registers", async () => {
    // The plain list the booking jobs read without the module (OBE-126) and the module's own registration agree.
    // Ruling T (OBE-160, by design): PKFare's adapter is registered after Amadeus's.
    expect(REGISTERED_SUPPLIERS).toEqual(["amadeus", "pkfare"]);
    expect(Object.isFrozen(REGISTERED_SUPPLIERS)).toBe(true);
    const app = await contextOfSupplyProviders();
    try {
      const registered = app
        .get<readonly RegisteredAdapter[]>(SUPPLIER_ADAPTERS)
        .map((adapter) => adapter.supplier);
      expect([...registered].sort()).toEqual([...REGISTERED_SUPPLIERS].sort());
      const registry = app.get(SupplyRegistry);
      for (const supplier of REGISTERED_SUPPLIERS) {
        expect(registry.adapter(supplier).supplier).toBe(supplier);
      }
    } finally {
      await app.close();
    }
  });
});
