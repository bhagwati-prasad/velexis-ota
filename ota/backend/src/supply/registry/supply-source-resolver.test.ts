// The supply source resolver and its one rule function (OBE-146 steps 2 and 3): a source sells only when every level
// allows it (the supplier on in the environment, the tenant's row on and `active`, the source without a stop), and it
// serves an existing offer or booking whatever the switches and the stop while the row is `active`; `disabled` serves
// nothing. The levels against PostgreSQL and Redis are test/integration/supply/supply-switch.int.test.ts.
import { describe, expect, it, vi } from "vitest";
import { newId } from "../../common/ids";
import type { PlatformCache } from "../../tenancy/platform-cache";
import {
  SUPPLY_SALES_STOPS,
  supplyRefusal,
  type PlatformSupply,
  type SupplyNeed,
} from "../../tenancy/platform-read.types";
import { SupplySourceResolver } from "./supply-source-resolver";

const TENANT = newId("ten");

/** A supply row of Amadeus that sells, unless `overrides` say otherwise. */
function supply(
  overrides: {
    readonly status?: string;
    readonly salesEnabled?: boolean;
    readonly supplierSalesEnabled?: boolean;
    readonly salesStop?: (typeof SUPPLY_SALES_STOPS)[number] | null;
    readonly supplyId?: string | null;
    readonly source?: null;
  } = {},
): PlatformSupply {
  const sourceId = newId("ssr");
  return Object.freeze({
    row: Object.freeze({
      connectionId: newId("sc"),
      tenantId: TENANT,
      environment: "test",
      supplier: "amadeus",
      credentialSource: "velexis",
      supplySourceId: sourceId,
      salesEnabled: overrides.salesEnabled ?? true,
      status: overrides.status ?? "active",
    }),
    supplierSalesEnabled: overrides.supplierSalesEnabled ?? true,
    source:
      overrides.source === null
        ? null
        : Object.freeze({
            id: sourceId,
            supplier: "amadeus",
            environment: "test",
            credentialSource: "velexis",
            tenantId: null,
            salesStop: overrides.salesStop ?? null,
            supplyId: overrides.supplyId === undefined ? "sup_0123456789ABCDEF" : overrides.supplyId,
            supplierAccountId: null,
          }),
  });
}

describe("supplyRefusal, the selling rule", () => {
  it("[OBE-146 AC1] sells only when every level allows it", () => {
    expect(supplyRefusal(supply(), "sell")).toBeNull();
    expect(supplyRefusal(supply({ supplierSalesEnabled: false }), "sell")).toBe("supplier_off");
    expect(supplyRefusal(supply({ salesEnabled: false }), "sell")).toBe("connection_off");
    expect(supplyRefusal(supply({ source: null }), "sell")).toBe("no_supply_source");
    expect(supplyRefusal(supply({ supplyId: null }), "sell")).toBe("no_supply_source");
    for (const stop of SUPPLY_SALES_STOPS) {
      expect(supplyRefusal(supply({ salesStop: stop }), "sell")).toBe("source_stopped");
    }
    for (const status of ["pending_verification", "invalid_credentials", "disabled"]) {
      expect(supplyRefusal(supply({ status }), "sell")).toBe("connection_not_active");
    }
  });

  it("names the first level that refuses: the row's status, the global switch, the tenant's, the source, the stop", () => {
    const allOff = { supplierSalesEnabled: false, salesEnabled: false, salesStop: "staff" } as const;
    expect(supplyRefusal(supply({ ...allOff, status: "disabled" }), "sell")).toBe("connection_not_active");
    expect(supplyRefusal(supply(allOff), "sell")).toBe("supplier_off");
    expect(supplyRefusal(supply({ ...allOff, supplierSalesEnabled: true }), "sell")).toBe("connection_off");
    expect(supplyRefusal(supply({ salesStop: "staff", source: null }), "sell")).toBe("no_supply_source");
  });
});

describe("supplyRefusal, the servicing rule", () => {
  it("[OBE-146 AC1] a source that is off or stopped still serves an existing offer or booking", () => {
    for (const overrides of [
      { supplierSalesEnabled: false },
      { salesEnabled: false },
      { source: null },
      { supplyId: null },
      ...SUPPLY_SALES_STOPS.map((salesStop) => ({ salesStop })),
      { supplierSalesEnabled: false, salesEnabled: false, salesStop: "wallet_watch" as const },
    ]) {
      expect(supplyRefusal(supply(overrides), "serve")).toBeNull();
    }
  });

  it("[OBE-146 AC1] disabled serves nothing, as today, nor does a row that is not active", () => {
    for (const status of ["disabled", "pending_verification", "invalid_credentials"]) {
      expect(supplyRefusal(supply({ status }), "serve")).toBe("connection_not_active");
    }
  });
});

describe("SupplySourceResolver", () => {
  function resolverOver(answer: PlatformSupply | null) {
    const supplyOf = vi.fn(() => Promise.resolve(answer));
    return { resolver: new SupplySourceResolver({ supplyOf } as unknown as PlatformCache), supplyOf };
  }

  it("[OBE-146] resolves the source with its supply id when it meets the need, through PlatformCache.supplyOf", async () => {
    const sells = supply();
    const { resolver, supplyOf } = resolverOver(sells);

    for (const need of ["sell", "serve"] as const satisfies readonly SupplyNeed[]) {
      expect(await resolver.resolve(TENANT, "test", "amadeus", need)).toEqual({
        ok: true,
        source: {
          supplier: "amadeus",
          supplyId: "sup_0123456789ABCDEF",
          supplySourceId: sells.source?.id,
          tenantId: TENANT,
          environment: "test",
          connectionId: sells.row.connectionId,
        },
      });
    }
    expect(supplyOf).toHaveBeenCalledWith(TENANT, "test", "amadeus");
  });

  it("[OBE-146] answers the level that refuses, and no_connection without a row of the supplier", async () => {
    const stopped = resolverOver(supply({ salesStop: "balance_refusal" })).resolver;
    expect(await stopped.resolve(TENANT, "test", "amadeus", "sell")).toEqual({
      ok: false,
      supplier: "amadeus",
      reason: "source_stopped",
    });
    expect((await stopped.resolve(TENANT, "test", "amadeus", "serve")).ok).toBe(true);
    const none = resolverOver(null).resolver;
    for (const need of ["sell", "serve"] as const) {
      expect(await none.resolve(TENANT, "live", "amadeus", need)).toEqual({
        ok: false,
        supplier: "amadeus",
        reason: "no_connection",
      });
    }
  });

  it("[OBE-146] lists the sources that sell, in the suppliers' order, and the others with their reason", async () => {
    const answers: Record<string, PlatformSupply | null> = {
      amadeus: supply(),
      pkfare: supply({ supplierSalesEnabled: false }),
      other: null,
    };
    const resolver = new SupplySourceResolver({
      supplyOf: (_tenant: string, _environment: string, supplier: string) =>
        Promise.resolve(answers[supplier]),
    } as unknown as PlatformCache);

    const answer = await resolver.sources(TENANT, "test", ["amadeus", "pkfare", "other"]);

    expect(answer.sources.map((source) => source.supplier)).toEqual(["amadeus"]);
    expect(answer.notOn).toEqual([
      { supplier: "pkfare", reason: "supplier_off" },
      { supplier: "other", reason: "no_connection" },
    ]);
    expect(Object.isFrozen(answer.sources)).toBe(true);
    expect(Object.isFrozen(answer.notOn)).toBe(true);
  });
});
