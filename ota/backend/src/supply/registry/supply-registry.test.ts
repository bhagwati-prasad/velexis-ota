// The supply registry against the fake adapter and a fake platform read (OBE-112, its step 6; multi-supplier plan
// §4.1, §4.2 and §4.4): an `active` row gives one source, no row or another status gives none with the resolver's
// reason, a row of another tenant or environment never serves, the look-up answers the registered adapter and an
// unknown supplier fails. The fakes of the platform cache and the platform read answer `connection` and
// `amadeusConnection` only and fail on any other member, so the tests also show that the registry reads through
// `PlatformCache` alone: no cache of its own and no other platform query.
import { Module, type Provider } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter } from "../../../test/supply/fake-adapter";
import { newId } from "../../common/ids";
import { PlatformCache, type CacheParser } from "../../tenancy/platform-cache";
import {
  AMADEUS_CREDENTIAL_STATUSES,
  PlatformReadRepository,
  type AmadeusCredentialStatus,
  type AmadeusEnvironment,
  type PlatformAmadeusConnection,
} from "../../tenancy/platform-read.repository";
import { TenancyModule } from "../../tenancy/tenancy.module";
import { AMADEUS_CAPABILITIES, AmadeusAdapter } from "../adapters/amadeus/amadeus.adapter";
import { AmadeusClient } from "../adapters/amadeus/amadeus.client";
import { AmadeusModule, AmadeusWorkerModule } from "../adapters/amadeus/amadeus.module";
import { AmadeusPriceCall } from "../adapters/amadeus/price-call";
import { parseAmadeusConnection } from "../adapters/amadeus/connection-resolver";
import { SupplyModule, SupplyWorkerModule } from "../supply.module";
import {
  REGISTERED_SUPPLIERS,
  SUPPLIER_ADAPTERS,
  SupplyRegistry,
  UnknownSupplierError,
  type RegisteredAdapter,
} from "./supply-registry";

const OFFICE = "NCE1A0955";

/**
 * A fake of the Amadeus client, the adapter's one constructor parameter (OBE-115, OBE-120 and OBE-134: its search
 * call, its price call and its Read order call take it): the registry never calls it, and a call to Amadeus that
 * reached it would fail. The search call reads only the timeout of its operations (`timeoutMsOf`), when the engine
 * asks for its deadline.
 */
function fakeAmadeusClient(): AmadeusClient {
  return { timeoutMsOf: () => 30_000 } as unknown as AmadeusClient;
}
const CIPHERTEXT = Buffer.from("an OTA's own envelope, never decrypted here").toString("base64");

/** A tenant's Amadeus connection row on the Velexis account, `active` unless `overrides` say otherwise. */
function connection(
  tenantId: string,
  overrides: Partial<PlatformAmadeusConnection> = {},
): PlatformAmadeusConnection {
  const accountId = newId("ama");
  return Object.freeze({
    id: newId("sc"),
    tenantId,
    environment: "test",
    credentialSource: "velexis",
    amadeusAccountId: accountId,
    velexisAccountId: accountId,
    baseUrl: null,
    clientId: null,
    clientSecretCiphertext: null,
    officeIds: [OFFICE],
    defaultOfficeId: OFFICE,
    queuingOfficeId: OFFICE,
    ownerOfficeId: OFFICE,
    status: "active",
    ...overrides,
  });
}

/** An object that answers `members` and fails on any other member: a read the registry may not make. */
function only<T extends object>(name: string, members: T): T {
  return new Proxy(members, {
    get(target, property, receiver) {
      if (typeof property === "string" && !(property in target) && property !== "then") {
        throw new Error(`the registry read ${name}.${property}`);
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

interface World {
  /** The rows of `platform.supplier_connections` the fake platform read knows. */
  readonly connections?: readonly PlatformAmadeusConnection[];
  /** What the fake platform read answers instead of looking the row up (a row of another tenant, say). */
  readonly answer?: (tenantId: string, environment: AmadeusEnvironment) => PlatformAmadeusConnection | null;
  /** Entries the fake cache already holds, by `<tenantId>:<env>`: a hit, which never loads. */
  readonly cached?: Readonly<Record<string, PlatformAmadeusConnection | null>>;
  readonly adapters?: readonly RegisteredAdapter[];
}

/**
 * A registry over a fake platform read that knows `world` and a fake platform cache: a hit answers the cached entry,
 * a miss loads through the registry's loader and round-trips the value through JSON and the parser, as Redis would.
 */
function harness(world: World = {}) {
  const amadeusConnection = vi.fn((tenantId: string, environment: AmadeusEnvironment) =>
    Promise.resolve(
      world.answer?.(tenantId, environment) ??
        world.connections?.find((row) => row.tenantId === tenantId && row.environment === environment) ??
        null,
    ),
  );
  const cacheConnection = vi.fn(
    async <T>(
      _kind: string,
      tenantId: string,
      environment: string,
      load: () => Promise<T | null>,
      parse: CacheParser<T>,
    ): Promise<T | null> => {
      const key = `${tenantId}:${environment}`;
      if (world.cached !== undefined && key in world.cached) {
        return (world.cached[key] ?? null) as T | null;
      }
      const value = await load();
      return value === null ? null : (parse(JSON.parse(JSON.stringify(value))) ?? null);
    },
  );
  const platform = only("platform", { amadeusConnection });
  const cache = only("cache", { connection: cacheConnection });
  const adapters = world.adapters ?? [new AmadeusAdapter(fakeAmadeusClient())];
  const registry = new SupplyRegistry(
    cache as unknown as PlatformCache,
    platform as unknown as PlatformReadRepository,
    adapters,
  );
  return { registry, amadeusConnection, cacheConnection };
}

describe("sources", () => {
  it("an active row gives one source: Amadeus, no supply id, the connection it is read from", async () => {
    const tenantId = newId("ten");
    const row = connection(tenantId);
    const { registry, cacheConnection, amadeusConnection } = harness({ connections: [row] });

    const answer = await registry.sources(tenantId, "test");

    expect(answer).toEqual({
      sources: [{ supplier: "amadeus", supplyId: null, tenantId, environment: "test", connectionId: row.id }],
      notOn: [],
    });
    expect(Object.isFrozen(answer)).toBe(true);
    expect(Object.isFrozen(answer.sources)).toBe(true);
    expect(Object.isFrozen(answer.sources[0])).toBe(true);
    // As the connection resolver reads it: conn:amadeus:<tenantId>:test, the resolver's loader and parser.
    expect(cacheConnection).toHaveBeenCalledTimes(1);
    expect(cacheConnection).toHaveBeenCalledWith(
      "amadeus",
      tenantId,
      "test",
      expect.any(Function),
      parseAmadeusConnection,
    );
    expect(amadeusConnection).toHaveBeenCalledTimes(1);
    expect(amadeusConnection).toHaveBeenCalledWith(tenantId, "test");
  });

  it("reads through PlatformCache only: a cached entry is answered without any platform query", async () => {
    const tenantId = newId("ten");
    const row = connection(tenantId);
    const { registry, cacheConnection, amadeusConnection } = harness({
      cached: { [`${tenantId}:test`]: row },
    });

    const answer = await registry.sources(tenantId, "test");

    expect(answer.sources.map((source) => source.connectionId)).toEqual([row.id]);
    expect(cacheConnection).toHaveBeenCalledTimes(1);
    expect(amadeusConnection).not.toHaveBeenCalled();
  });

  it("keeps no answer of its own: each question reads the platform cache again", async () => {
    const tenantId = newId("ten");
    const row = connection(tenantId);
    const cached: Record<string, PlatformAmadeusConnection | null> = { [`${tenantId}:test`]: row };
    const { registry, cacheConnection } = harness({ cached });

    expect((await registry.sources(tenantId, "test")).sources).toHaveLength(1);
    // The platform disabled the connection; its `connection` invalidation replaced the cache entry.
    cached[`${tenantId}:test`] = connection(tenantId, { id: row.id, status: "disabled" });
    expect(await registry.sources(tenantId, "test")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "connection_not_active" }],
    });
    expect(cacheConnection).toHaveBeenCalledTimes(2);
  });

  it("answers a cached 'not found' with no source, without a platform query", async () => {
    const tenantId = newId("ten");
    const { registry, amadeusConnection } = harness({
      connections: [connection(tenantId)],
      cached: { [`${tenantId}:test`]: null },
    });

    expect(await registry.sources(tenantId, "test")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    expect(amadeusConnection).not.toHaveBeenCalled();
  });

  it("no row gives none, with the resolver's reason no_connection", async () => {
    const { registry, amadeusConnection } = harness();
    const tenantId = newId("ten");

    const answer = await registry.sources(tenantId, "live");

    expect(answer).toEqual({ sources: [], notOn: [{ supplier: "amadeus", reason: "no_connection" }] });
    expect(Object.isFrozen(answer.notOn[0])).toBe(true);
    expect(amadeusConnection).toHaveBeenCalledWith(tenantId, "live");
  });

  const notActive = AMADEUS_CREDENTIAL_STATUSES.filter(
    (status): status is Exclude<AmadeusCredentialStatus, "active"> => status !== "active",
  );

  it("knows every status but active as not active", () => {
    expect(notActive).toEqual(["pending_verification", "invalid_credentials", "disabled"]);
  });

  it.each(notActive)(
    "a row with status %s gives none, with the resolver's reason connection_not_active",
    async (status) => {
      const tenantId = newId("ten");
      const { registry } = harness({ connections: [connection(tenantId, { status })] });

      expect(await registry.sources(tenantId, "test")).toEqual({
        sources: [],
        notOn: [{ supplier: "amadeus", reason: "connection_not_active" }],
      });
    },
  );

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
    const misread = harness({ answer: () => otherRow });
    expect(await misread.registry.sources(mine, "test")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    const miscached = harness({ cached: { [`${mine}:test`]: otherRow } });
    expect(await miscached.registry.sources(mine, "test")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    // The other tenant's own question is answered with its own row.
    expect((await known.registry.sources(other, "test")).sources).toEqual([
      {
        supplier: "amadeus",
        supplyId: null,
        tenantId: other,
        environment: "test",
        connectionId: otherRow.id,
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
    const misread = harness({ answer: () => testRow });
    expect(await misread.registry.sources(tenantId, "live")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    const miscached = harness({ cached: { [`${tenantId}:live`]: testRow } });
    expect(await miscached.registry.sources(tenantId, "live")).toEqual({
      sources: [],
      notOn: [{ supplier: "amadeus", reason: "no_connection" }],
    });
    expect((await known.registry.sources(tenantId, "test")).sources).toHaveLength(1);
  });

  it("reports the connection whatever its credential source, and checks no account or office", async () => {
    const own = newId("ten");
    const ownRow = connection(own, {
      credentialSource: "tenant",
      amadeusAccountId: null,
      velexisAccountId: null,
      baseUrl: "https://own.amadeus.example.net",
      clientId: "own-client-id",
      clientSecretCiphertext: CIPHERTEXT,
    });
    // A Velexis connection whose account the resolver would refuse (none named) and with no usable office: the
    // registry asks only whether the row is active; the resolver refuses the call later with its reason.
    const bare = newId("ten");
    const bareRow = connection(bare, { amadeusAccountId: null, officeIds: [], defaultOfficeId: null });
    const { registry } = harness({ connections: [ownRow, bareRow] });

    expect((await registry.sources(own, "test")).sources).toEqual([
      { supplier: "amadeus", supplyId: null, tenantId: own, environment: "test", connectionId: ownRow.id },
    ]);
    expect((await registry.sources(bare, "test")).sources).toEqual([
      { supplier: "amadeus", supplyId: null, tenantId: bare, environment: "test", connectionId: bareRow.id },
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
    const { registry } = harness({ connections: [connection(tenantId)], adapters: [new FakeAdapter()] });

    const [source] = (await registry.sources(tenantId, "test")).sources;

    expect(() => registry.capabilities(source!)).toThrow(UnknownSupplierError);
  });
});

describe("SupplyModule", () => {
  /**
   * SupplyModule's own providers, on a context whose platform cache and read and Amadeus client are fakes (no
   * PostgreSQL, Redis or Amadeus): since OBE-115, OBE-120 and OBE-134 the Amadeus adapter takes the client, which
   * AmadeusModule exports.
   */
  async function contextOfSupplyProviders(module: object = SupplyModule) {
    const providers = Reflect.getMetadata("providers", module) as Provider[];
    // Plain objects: Nest looks for lifecycle hooks on every provider, which `only` would refuse.
    const platform = { amadeusConnection: vi.fn(() => Promise.resolve(null)) };
    const cache = { connection: vi.fn(() => Promise.resolve(null)) };
    @Module({
      providers: [
        ...providers,
        { provide: PlatformCache, useValue: cache },
        { provide: PlatformReadRepository, useValue: platform },
        { provide: AmadeusClient, useValue: fakeAmadeusClient() },
      ],
    })
    class SupplyProvidersModule {}
    return NestFactory.createApplicationContext(SupplyProvidersModule, { logger: false });
  }

  it("provides the registry, with the Amadeus adapter registered, and exports only the registry", async () => {
    expect(Reflect.getMetadata("exports", SupplyModule)).toEqual([SupplyRegistry]);
    const app = await contextOfSupplyProviders();
    try {
      const registry = app.get(SupplyRegistry);
      expect(app.get<readonly RegisteredAdapter[]>(SUPPLIER_ADAPTERS)).toEqual([app.get(AmadeusAdapter)]);
      expect(registry.adapter("amadeus")).toBe(app.get(AmadeusAdapter));
      expect(registry.capabilities({ supplier: "amadeus" })).toBe(AMADEUS_CAPABILITIES);
      expect(await registry.sources(newId("ten"), "test")).toEqual({
        sources: [],
        notOn: [{ supplier: "amadeus", reason: "no_connection" }],
      });
    } finally {
      await app.close();
    }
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
    expect(Reflect.getMetadata("exports", SupplyWorkerModule)).toEqual([SupplyRegistry]);
    const app = await contextOfSupplyProviders(SupplyWorkerModule);
    try {
      expect(app.get(SupplyRegistry).adapter("amadeus")).toBe(app.get(AmadeusAdapter));
    } finally {
      await app.close();
    }
  });

  it("[OBE-126] REGISTERED_SUPPLIERS names exactly the suppliers of the adapters SupplyModule registers", async () => {
    // The plain list the booking jobs read without the module (OBE-126) and the module's own registration agree.
    expect(REGISTERED_SUPPLIERS).toEqual(["amadeus"]);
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
