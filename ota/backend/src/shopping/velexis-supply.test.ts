// Unit tests of the rows' sources as OBE-148's helper tells them for the customer answers (OBE-150, velexis-supply.ts).
import { describe, expect, it, vi } from "vitest";
import type { PlatformSupplyIdSource, PlatformSupplySource } from "../tenancy/platform-read.types";
import { finishDraft, velexisSupplyOf } from "./velexis-supply";

const TENANT = { tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2", environment: "test" };
const VELEXIS_ID = "sup_0123456789ABCDEF";
const OWN_ID = "sup_FEDCBA9876543210";

/** The registry reads: a Velexis Amadeus source and the tenant's own Amadeus source, by supply id. */
function reads() {
  const sources: Record<string, PlatformSupplySource> = {
    src_velexis: {
      id: "src_velexis",
      supplier: "amadeus",
      environment: "test",
      credentialSource: "velexis",
      tenantId: null,
    } as unknown as PlatformSupplySource,
    src_own: {
      id: "src_own",
      supplier: "amadeus",
      environment: "test",
      credentialSource: "tenant",
      tenantId: TENANT.tenantId,
    } as unknown as PlatformSupplySource,
  };
  const ids: Record<string, string> = { [VELEXIS_ID]: "src_velexis", [OWN_ID]: "src_own" };
  return {
    supplySourceOfId: vi.fn((supplyId: string) =>
      Promise.resolve(
        ids[supplyId] === undefined
          ? null
          : ({ supplyId, supplySourceId: ids[supplyId] } as unknown as PlatformSupplyIdSource),
      ),
    ),
    supplySource: vi.fn((sourceId: string) => Promise.resolve(sources[sourceId] ?? null)),
  };
}

describe("velexisSupplyOf [OBE-150]", () => {
  it("tells a Velexis source from an own source by OBE-148's helper, with the row's supplier", async () => {
    const supply = await velexisSupplyOf(reads(), TENANT, [
      { supplier: "amadeus", supplyId: VELEXIS_ID },
      { supplier: "amadeus", supplyId: OWN_ID },
    ]);

    expect(supply.isVelexis({ supplier: "amadeus", supplyId: VELEXIS_ID })).toBe(true);
    expect(supply.isVelexis({ supplier: "amadeus", supplyId: OWN_ID })).toBe(false);
  });

  it("answers a row whose supplier is not its source's as not Velexis's: nothing is guessed", async () => {
    const supply = await velexisSupplyOf(reads(), TENANT, [{ supplier: "pkfare", supplyId: VELEXIS_ID }]);

    expect(supply.isVelexis({ supplier: "pkfare", supplyId: VELEXIS_ID })).toBe(false);
  });

  it("answers an unknown id and a row without one as not Velexis's, and looks up no row without one", async () => {
    const registry = reads();
    const supply = await velexisSupplyOf(registry, TENANT, [
      { supplier: "amadeus", supplyId: "sup_00000000000000ZZ" },
      { supplier: "amadeus", supplyId: null },
      { supplier: "amadeus" },
    ]);

    expect(supply.isVelexis({ supplier: "amadeus", supplyId: "sup_00000000000000ZZ" })).toBe(false);
    expect(supply.isVelexis({ supplier: "amadeus", supplyId: null })).toBe(false);
    expect(supply.isVelexis({ supplier: "amadeus" })).toBe(false);
    expect(registry.supplySourceOfId).toHaveBeenCalledTimes(1);
  });

  it("looks each distinct source up once, in the request's environment", async () => {
    const registry = reads();
    await velexisSupplyOf(registry, { ...TENANT, environment: "live" }, [
      { supplier: "amadeus", supplyId: VELEXIS_ID },
      { supplier: "amadeus", supplyId: VELEXIS_ID },
    ]);

    expect(registry.supplySourceOfId).toHaveBeenCalledTimes(1);
    const supply = await velexisSupplyOf(reads(), { ...TENANT, environment: "live" }, [
      { supplier: "amadeus", supplyId: VELEXIS_ID },
    ]);
    // The source is of the test environment: in live it is not told.
    expect(supply.isVelexis({ supplier: "amadeus", supplyId: VELEXIS_ID })).toBe(false);
  });

  it("refuses a row that was not looked up, rather than answer it as an own source's", async () => {
    const supply = await velexisSupplyOf(reads(), TENANT, []);

    expect(() => supply.isVelexis({ supplier: "amadeus", supplyId: VELEXIS_ID })).toThrow(/not looked up/);
  });

  it("fails when the platform cannot be read: no answer is built", async () => {
    const registry = reads();
    registry.supplySourceOfId.mockRejectedValueOnce(new Error("platform down"));
    const finish = vi.fn();

    await expect(
      finishDraft(registry, TENANT, { rows: [{ supplier: "amadeus", supplyId: VELEXIS_ID }], finish }),
    ).rejects.toThrow("platform down");
    expect(finish).not.toHaveBeenCalled();
  });

  it("builds a draft's answer from the helper's answers", async () => {
    const answer = await finishDraft(reads(), TENANT, {
      rows: [{ supplier: "amadeus", supplyId: VELEXIS_ID }],
      finish: (supply) => supply.isVelexis({ supplier: "amadeus", supplyId: VELEXIS_ID }),
    });

    expect(answer).toBe(true);
  });
});
