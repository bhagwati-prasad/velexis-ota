// The OTA's own supply ids of the supplier log (OBE-149 step 5; supplier-log.controller.ts `ownSupplyIdsOf`), over a
// fake platform cache: the current supply id of each own source of the request's tenant and environment, and no other.
// Each check of the function refuses its own case: a row or source of the Velexis account, of another tenant or of
// another environment, a row without a source, a missing source and a source without a current supply id. The
// integration tests customers-supplier-log.int.test.ts and amadeus-tools-own-account.int.test.ts run the filter
// through the whole pipeline.
import { describe, expect, it } from "vitest";
import type { PlatformCache } from "../tenancy/platform-cache";
import type { PlatformSupplyRow, PlatformSupplySource } from "../tenancy/platform-read.types";
import { ownSupplyIdsOf } from "./supplier-log.controller";

const TENANT = "ten_01JA2Z9W5K7Q3M8N4P6R2T0V1H";
const OTHER_TENANT = "ten_01JA2Z9W5K7Q3M8N4P6R2T0V9Z";

/** A supply row of TENANT in test, on its own account, naming `sourceId`. */
function row(sourceId: string | null, overrides: Partial<PlatformSupplyRow> = {}): PlatformSupplyRow {
  return {
    connectionId: `sc_${sourceId ?? "none"}`,
    tenantId: TENANT,
    environment: "test",
    supplier: "amadeus",
    credentialSource: "tenant",
    supplySourceId: sourceId,
    salesEnabled: true,
    status: "active",
    ...overrides,
  };
}

/** An own source of TENANT in test with the current supply id `supplyId`. */
function source(
  id: string,
  supplyId: string | null,
  overrides: Partial<PlatformSupplySource> = {},
): PlatformSupplySource {
  return {
    id,
    supplier: "amadeus",
    environment: "test",
    credentialSource: "tenant",
    tenantId: TENANT,
    salesStop: null,
    supplyId,
    supplierAccountId: null,
    ...overrides,
  };
}

/** A platform cache whose `supplyRows` answers `rows` and whose `supplySource` answers `sources` by id. */
function cacheOf(rows: readonly PlatformSupplyRow[], sources: readonly PlatformSupplySource[]) {
  const asked: Array<[string, string]> = [];
  const cache = {
    supplyRows: (tenantId: string, environment: string) => {
      asked.push([tenantId, environment]);
      return Promise.resolve(rows);
    },
    supplySource: (id: string) => Promise.resolve(sources.find((candidate) => candidate.id === id) ?? null),
  } as unknown as Pick<PlatformCache, "supplyRows" | "supplySource">;
  return { cache, asked };
}

describe("ownSupplyIdsOf, the supplier log's own sources [OBE-149 step 5]", () => {
  it("[OBE-149 AC3] answers the current supply id of each own source of the tenant in the environment, once each", async () => {
    const { cache, asked } = cacheOf(
      [row("ssr_A"), row("ssr_B", { supplier: "other" }), row("ssr_A", { connectionId: "sc_dup" })],
      [
        source("ssr_A", "sup_0123456789ABCDEF"),
        source("ssr_B", "sup_FEDCBA9876543210", { supplier: "other" }),
      ],
    );

    expect(await ownSupplyIdsOf(cache, TENANT, "test")).toEqual([
      "sup_0123456789ABCDEF",
      "sup_FEDCBA9876543210",
    ]);
    expect(asked).toEqual([[TENANT, "test"]]);
  });

  it("[OBE-149 AC2] leaves out every row that is not an own source of the tenant in the environment", async () => {
    const sources = [
      source("ssr_V", "sup_VVVVVVVVVVVVVVVV", { credentialSource: "velexis", tenantId: null }),
      // A source of the Velexis account that names the tenant (the platform never writes one; the check refuses it).
      source("ssr_X", "sup_XXXXXXXXXXXXXXXX", { credentialSource: "velexis" }),
      source("ssr_T", "sup_TTTTTTTTTTTTTTTT"),
      source("ssr_O", "sup_OOOOOOOOOOOOOOOO", { tenantId: OTHER_TENANT }),
      source("ssr_L", "sup_LLLLLLLLLLLLLLLL", { environment: "live" }),
      source("ssr_N", null),
    ];
    for (const [label, rows] of [
      // The row on the Velexis account, with its Velexis source.
      ["a velexis row", [row("ssr_V", { credentialSource: "velexis" })]],
      // The row on the Velexis account, naming an own source (each check refuses it by itself).
      ["a velexis row naming an own source", [row("ssr_T", { credentialSource: "velexis" })]],
      // An own row naming a Velexis source.
      ["an own row naming a velexis source", [row("ssr_V")]],
      ["an own row naming a velexis source that names the tenant", [row("ssr_X")]],
      // Another tenant's row, and an own row naming another tenant's source.
      ["another tenant's row", [row("ssr_T", { tenantId: OTHER_TENANT })]],
      ["another tenant's source", [row("ssr_O")]],
      // A row of the other environment, and an own row naming a source of the other environment.
      ["a live row", [row("ssr_T", { environment: "live" })]],
      ["a live source", [row("ssr_L")]],
      // A row without a source, a source the platform does not have, a source without a current supply id.
      ["no source", [row(null)]],
      ["a missing source", [row("ssr_missing")]],
      ["no current supply id", [row("ssr_N")]],
    ] as const) {
      expect([label, await ownSupplyIdsOf(cacheOf(rows, sources).cache, TENANT, "test")]).toEqual([
        label,
        [],
      ]);
    }
  });
});
