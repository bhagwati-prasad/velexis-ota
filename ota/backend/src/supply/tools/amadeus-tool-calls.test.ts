// The Amadeus tools class (OBE-138; amadeus-tool-calls.ts) over a fake client, a fake connection resolver and a fake
// platform cache: the own-account guard answers yes for the OTA's own active Amadeus source in the supply registry
// (since OBE-149: its own row with its own source, while the row is `active`, also when the source is stopped or
// switched off, the serving rule), no for a `velexis` row, a missing row, a row that is not `active` and an own row
// without its own source, and throws a 503; it never asks the connection resolver; each of the twelve call methods
// hands its arguments to its client method and returns what the client returns; and no call method asks the resolver
// or the registry, so the class refuses nothing by itself (the gate of OBE-106 decides, and `queues.poll` polls every
// OTA).
import { AppError, isAppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import type { PlatformCache } from "../../tenancy/platform-cache";
import type {
  PlatformSupply,
  PlatformSupplyRow,
  PlatformSupplySource,
  SupplySalesStop,
} from "../../tenancy/platform-read.types";
import type { AmadeusClient } from "../adapters/amadeus/amadeus.client";
import {
  AmadeusConnectionUnusableError,
  type ConnectionResolver,
  type ResolvedAmadeusConnection,
} from "../adapters/amadeus/connection-resolver";
import { AmadeusToolCalls, ownAmadeusSource } from "./amadeus-tool-calls";

const TENANT = "ten_01JA2Z9W5K7Q3M8N4P6R2T0V1H";
const OTHER_TENANT = "ten_01JA2Z9W5K7Q3M8N4P6R2T0V9Z";

/** The resolver's 424 for `reason`, as `ConnectionResolver` builds it. */
const unusable = (reason: "no_connection" | "connection_not_active"): AppError =>
  new AppError("SUPPLIER_NOT_CONFIGURED", {
    cause: new AmadeusConnectionUnusableError(reason, TENANT, "test"),
  });

/** A resolver whose `resolve` answers `answer` (a credential source, or an error it rejects with). */
function resolverOf(answer: "tenant" | "velexis" | AppError) {
  const resolve = vi.fn((_tenantId: string, _environment: string, _orderOffice?: string) =>
    answer instanceof AppError
      ? Promise.reject(answer)
      : Promise.resolve({ credentialSource: answer } as ResolvedAmadeusConnection),
  );
  const tenantOffices = vi.fn(() => Promise.resolve({ connection: {}, orderOfficeIds: ["NCE1A0955"] }));
  return { resolve, tenantOffices };
}

interface SupplyShape {
  readonly credentialSource?: "velexis" | "tenant";
  readonly status?: string;
  readonly salesEnabled?: boolean;
  readonly supplierSalesEnabled?: boolean;
  readonly salesStop?: SupplySalesStop | null;
  /** The source as `PlatformCache.supplyOf` checked it: `null` when the row names none of its own. */
  readonly source?: "own" | "none";
  readonly sourceTenantId?: string | null;
}

/** What `PlatformCache.supplyOf` answers for the tenant's Amadeus row of `shape` (an own active source by default). */
function supplyOf(shape: SupplyShape = {}): PlatformSupply {
  const credentialSource = shape.credentialSource ?? "tenant";
  const row: PlatformSupplyRow = {
    connectionId: "sc_01JA2Z9W5K7Q3M8N4P6R2T0V1G",
    tenantId: TENANT,
    environment: "test",
    supplier: "amadeus",
    credentialSource,
    supplySourceId: "ssr_01JA2Z9W5K7Q3M8N4P6R2T0V1S",
    salesEnabled: shape.salesEnabled ?? true,
    status: shape.status ?? "active",
  };
  const source: PlatformSupplySource = {
    id: "ssr_01JA2Z9W5K7Q3M8N4P6R2T0V1S",
    supplier: "amadeus",
    environment: "test",
    credentialSource,
    tenantId:
      shape.sourceTenantId !== undefined
        ? shape.sourceTenantId
        : credentialSource === "tenant"
          ? TENANT
          : null,
    salesStop: shape.salesStop ?? null,
    supplyId: "sup_0123456789ABCDEF",
    supplierAccountId: null,
  };
  return {
    row,
    supplierSalesEnabled: shape.supplierSalesEnabled ?? true,
    source: shape.source === "none" ? null : source,
  };
}

/** A platform cache whose `supplyOf` answers `answer` (a supply, none, or an error it rejects with). */
function cacheOf(answer: PlatformSupply | null | Error) {
  const read = vi.fn((_tenantId: string, _environment: string, _supplier: string) =>
    answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer),
  );
  return { cache: { supplyOf: read } as unknown as PlatformCache, read };
}

const toolsWith = (
  resolver: ReturnType<typeof resolverOf>,
  client: object = {},
  cache: PlatformCache = cacheOf(supplyOf()).cache,
): AmadeusToolCalls =>
  new AmadeusToolCalls(client as AmadeusClient, resolver as unknown as ConnectionResolver, cache);

describe("AmadeusToolCalls.ownAccount, the own-account guard [OBE-138 step 2, re-keyed by OBE-149 step 2]", () => {
  it("[OBE-149 AC1] answers yes for the OTA's own active Amadeus source, reading the supply registry, not the resolver", async () => {
    const resolver = resolverOf("tenant");
    const { cache, read } = cacheOf(supplyOf());

    expect(await toolsWith(resolver, {}, cache).ownAccount(TENANT, "live")).toBe(true);
    expect(read.mock.calls).toEqual([[TENANT, "live", "amadeus"]]);
    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it("[OBE-149 AC1] answers no for a row on the Velexis account, although the resolver would answer `tenant`", async () => {
    const { cache } = cacheOf(supplyOf({ credentialSource: "velexis" }));
    expect(await toolsWith(resolverOf("tenant"), {}, cache).ownAccount(TENANT, "test")).toBe(false);
  });

  it("[OBE-149 AC1] answers no for a missing row and for an own row that is not active", async () => {
    for (const answer of [
      null,
      supplyOf({ status: "invalid_credentials" }),
      supplyOf({ status: "pending_verification" }),
      supplyOf({ status: "disabled" }),
    ]) {
      expect(
        await toolsWith(resolverOf("tenant"), {}, cacheOf(answer).cache).ownAccount(TENANT, "test"),
      ).toBe(false);
    }
  });

  it("[OBE-149 AC1] answers no for a row on the Velexis account whatever source it names", async () => {
    // PlatformCache.supplyOf never pairs a `velexis` row with a source of the OTA's own; the rule refuses it anyway.
    const mixed = supplyOf({ credentialSource: "velexis", sourceTenantId: TENANT });
    expect(await toolsWith(resolverOf("tenant"), {}, cacheOf(mixed).cache).ownAccount(TENANT, "test")).toBe(
      false,
    );
  });

  it("[OBE-149 AC1] answers no for an own row without a source of its own", async () => {
    for (const answer of [supplyOf({ source: "none" }), supplyOf({ sourceTenantId: OTHER_TENANT })]) {
      expect(
        await toolsWith(resolverOf("tenant"), {}, cacheOf(answer).cache).ownAccount(TENANT, "test"),
      ).toBe(false);
    }
  });

  it("[OBE-149 AC3] keeps the tools of an own source that does not sell: stopped, switched off for the OTA or globally", async () => {
    for (const shape of [
      { salesStop: "staff" },
      { salesStop: "wallet_watch" },
      { salesEnabled: false },
      { supplierSalesEnabled: false },
    ] as const) {
      expect([
        shape,
        await toolsWith(resolverOf("velexis"), {}, cacheOf(supplyOf(shape)).cache).ownAccount(TENANT, "test"),
      ]).toEqual([shape, true]);
    }
  });

  it("throws what the registry read throws: a 503 of the platform tables, a bug", async () => {
    const unavailable = new AppError("SERVICE_UNAVAILABLE");
    await expect(
      toolsWith(resolverOf("tenant"), {}, cacheOf(unavailable).cache).ownAccount(TENANT, "test"),
    ).rejects.toBe(unavailable);
    const bug = new Error("a bug");
    await expect(
      toolsWith(resolverOf("tenant"), {}, cacheOf(bug).cache).ownAccount(TENANT, "test"),
    ).rejects.toBe(bug);
  });

  it("[OBE-149 AC1] ownAmadeusSource takes the tenant's own row only (another tenant's row, none)", () => {
    expect(ownAmadeusSource(supplyOf(), TENANT)).toBe(true);
    expect(ownAmadeusSource(supplyOf(), OTHER_TENANT)).toBe(false);
    expect(ownAmadeusSource(null, TENANT)).toBe(false);
  });

  it("[OBE-149 AC1] ownAmadeusSource checks the row and its source each: a mismatched pair is refused", () => {
    // PlatformCache.supplyOf never pairs these; each check of the rule refuses them by itself.
    const own = supplyOf();
    // A row on the Velexis account that names a source of the OTA's own.
    expect(ownAmadeusSource({ ...own, row: { ...own.row, credentialSource: "velexis" } }, TENANT)).toBe(
      false,
    );
    // Another tenant's row that names a source of this OTA's own.
    expect(ownAmadeusSource({ ...own, row: { ...own.row, tenantId: OTHER_TENANT } }, TENANT)).toBe(false);
  });
});

describe("AmadeusToolCalls.tenantOffices", () => {
  it("answers the resolver's tenant offices, and passes its errors on", async () => {
    const resolver = resolverOf("velexis");
    const offices = await toolsWith(resolver).tenantOffices(TENANT, "test");

    expect(offices).toBe(await resolver.tenantOffices.mock.results[0]?.value);
    expect(resolver.tenantOffices.mock.calls[0]).toEqual([TENANT, "test"]);
    const refused = unusable("no_connection");
    resolver.tenantOffices.mockImplementationOnce(() => Promise.reject(refused));
    const error = await toolsWith(resolver)
      .tenantOffices(TENANT, "test")
      .catch((caught: unknown) => caught);
    expect(isAppError(error) ? error.code : error).toBe("SUPPLIER_NOT_CONFIGURED");
  });
});

/** The twelve call lines (OBE-138 step 1): the tools class's method and the client method it calls. */
const CALL_LINES = [
  ["rawSearchFlightOffers", "searchFlightOffers"],
  ["rawGetFlightOffers", "getFlightOffers"],
  ["rawSearchFlightAvailabilities", "searchFlightAvailabilities"],
  ["rawUpsellAirOffers", "upsellAirOffers"],
  ["rawQuoteAirOffers", "quoteAirOffers"],
  ["rawGetFlightOrder", "getFlightOrder"],
  ["rawGetFlightOrderByReference", "getFlightOrderByReference"],
  ["rawGetQueue", "listQueue"],
  ["pnrOrdersByReference", "getFlightOrderByReference"],
  ["pnrImportOrder", "getFlightOrder"],
  ["consoleQueue", "listQueue"],
  ["pollQueue", "listQueue"],
] as const;

type CallLine = (typeof CALL_LINES)[number][0];

describe("the twelve call lines [OBE-138 step 1]", () => {
  it("are the class's only methods besides the guard and the offices", () => {
    const methods = Object.getOwnPropertyNames(AmadeusToolCalls.prototype).filter(
      (name) => name !== "constructor",
    );
    expect(methods.sort()).toEqual(
      [...CALL_LINES.map(([method]) => method), "ownAccount", "tenantOffices"].sort(),
    );
  });

  it.each(CALL_LINES)(
    "%s hands its arguments to the client's %s and returns what it returns, refusing nothing",
    (method, clientMethod) => {
      const answer = Promise.resolve({ body: { data: [] }, call: { supplierRequestId: "sreq_1" } });
      const client = { [clientMethod]: vi.fn(() => answer) };
      // The resolver answers a connection on the Velexis account: a call line never asks it.
      const resolver = resolverOf("velexis");
      const registry = cacheOf(supplyOf({ credentialSource: "velexis" }));
      const tools = toolsWith(resolver, client, registry.cache);
      const context = { tenantId: TENANT, environment: "test", operation: "x", requestId: "req-00000001" };
      const request = { queueId: 50, flightOrderId: "eJzOrder0001", body: {}, query: {} };
      const options = { recordedResponse: (body: unknown) => body };

      const call = tools[method as CallLine] as (...args: unknown[]) => unknown;
      const returned = call.call(tools, context, request, options);

      expect(returned).toBe(answer);
      expect(client[clientMethod]).toHaveBeenCalledTimes(1);
      expect(client[clientMethod]).toHaveBeenCalledWith(context, request, options);
      expect(resolver.resolve).not.toHaveBeenCalled();
      expect(resolver.tenantOffices).not.toHaveBeenCalled();
      expect(registry.read).not.toHaveBeenCalled();
    },
  );
});
