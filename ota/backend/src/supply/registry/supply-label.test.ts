import { describe, expect, it } from "vitest";
import type { PlatformSupplyIdSource, PlatformSupplySource } from "../../tenancy/platform-read.types";
import {
  labelSupplyIds,
  supplyIdsIn,
  supplyLabelsOf,
  supplyMembersOf,
  supplySourceLabelOf,
  VELEXIS_SUPPLY_LABEL,
  withSupplyLabels,
  type SupplyIdReads,
} from "./supply-label";

const TENANT = "ten_01JTESTTENANT0000000000001";
const OTHER_TENANT = "ten_01JTESTTENANT0000000000002";
const VELEXIS_ID = "sup_0123456789ABCDEF";
const OLD_VELEXIS_ID = "sup_FEDCBA9876543210";
const OWN_ID = "sup_ABCDEFGHJKMNPQRS";
const FOREIGN_ID = "sup_TVWXYZ0123456789";

function source(
  overrides: Partial<PlatformSupplySource> & Pick<PlatformSupplySource, "id">,
): PlatformSupplySource {
  return {
    supplier: "amadeus",
    environment: "test",
    credentialSource: "velexis",
    tenantId: null,
    salesStop: null,
    supplyId: null,
    supplierAccountId: null,
    ...overrides,
  };
}

/** Registry reads over fixed rows, counting the id reads. */
function reads(): SupplyIdReads & { idReads: string[] } {
  const ids = new Map<string, PlatformSupplyIdSource>([
    [VELEXIS_ID, { supplyId: VELEXIS_ID, supplySourceId: "src_velexis", current: true }],
    // The id before a rotation (PBE-080): still names its source.
    [OLD_VELEXIS_ID, { supplyId: OLD_VELEXIS_ID, supplySourceId: "src_velexis", current: false }],
    [OWN_ID, { supplyId: OWN_ID, supplySourceId: "src_own", current: true }],
    [FOREIGN_ID, { supplyId: FOREIGN_ID, supplySourceId: "src_foreign", current: true }],
  ]);
  const sources = new Map<string, PlatformSupplySource>([
    ["src_velexis", source({ id: "src_velexis", supplyId: VELEXIS_ID })],
    ["src_own", source({ id: "src_own", supplier: "pkfare", credentialSource: "tenant", tenantId: TENANT })],
    ["src_foreign", source({ id: "src_foreign", credentialSource: "tenant", tenantId: OTHER_TENANT })],
  ]);
  const idReads: string[] = [];
  return {
    idReads,
    supplySourceOfId: (supplyId) => {
      idReads.push(supplyId);
      return Promise.resolve(ids.get(supplyId) ?? null);
    },
    supplySource: (sourceId) => Promise.resolve(sources.get(sourceId) ?? null),
  };
}

describe("supplySourceLabelOf [OBE-148 AC2]", () => {
  it("labels a Velexis source 'Velexis' and calls it Velexis's", async () => {
    const found = await supplySourceLabelOf(reads(), TENANT, {
      supplyId: VELEXIS_ID,
      supplier: "amadeus",
      environment: "test",
    });
    expect(found).toEqual({ velexis: true, label: VELEXIS_SUPPLY_LABEL });
    expect(VELEXIS_SUPPLY_LABEL).toBe("Velexis");
  });

  it("answers an id from before a rotation as its source, as before [OBE-148 AC3]", async () => {
    const found = await supplySourceLabelOf(reads(), TENANT, {
      supplyId: OLD_VELEXIS_ID,
      supplier: "amadeus",
      environment: "test",
    });
    expect(found).toEqual({ velexis: true, label: "Velexis" });
  });

  it("labels the OTA's own source with its supplier, not Velexis", async () => {
    const found = await supplySourceLabelOf(reads(), TENANT, {
      supplyId: OWN_ID,
      supplier: "pkfare",
      environment: "test",
    });
    expect(found).toEqual({ velexis: false, label: "pkfare" });
  });

  it.each([
    { case: "no supply id", row: { supplyId: null, supplier: "amadeus", environment: "test" } },
    {
      case: "an undefined supply id",
      row: { supplyId: undefined, supplier: "amadeus", environment: "test" },
    },
    {
      case: "an unknown id",
      row: { supplyId: "sup_0000000000000000", supplier: "amadeus", environment: "test" },
    },
    { case: "another environment", row: { supplyId: VELEXIS_ID, supplier: "amadeus", environment: "live" } },
    { case: "another supplier", row: { supplyId: VELEXIS_ID, supplier: "pkfare", environment: "test" } },
    {
      case: "another tenant's own source",
      row: { supplyId: FOREIGN_ID, supplier: "amadeus", environment: "test" },
    },
  ])("answers null for $case: nothing is guessed", async ({ row }) => {
    expect(await supplySourceLabelOf(reads(), TENANT, row)).toBeNull();
  });

  it("does not call a Velexis-credential source with a tenant Velexis's", async () => {
    const odd = reads();
    const base = odd.supplySource.bind(odd);
    odd.supplySource = async (id) => {
      const found = await base(id);
      return found === null ? null : { ...found, tenantId: TENANT };
    };
    expect(
      await supplySourceLabelOf(odd, TENANT, {
        supplyId: VELEXIS_ID,
        supplier: "amadeus",
        environment: "test",
      }),
    ).toBeNull();
  });
  it("does not call a source of the OTA's own credentials Velexis's, even without a tenant", async () => {
    const odd = reads();
    const base = odd.supplySource.bind(odd);
    odd.supplySource = async (id) => {
      const found = await base(id);
      return found === null ? null : { ...found, credentialSource: "tenant" };
    };
    expect(
      await supplySourceLabelOf(odd, TENANT, {
        supplyId: VELEXIS_ID,
        supplier: "amadeus",
        environment: "test",
      }),
    ).toBeNull();
  });
});

describe("supplyLabelsOf", () => {
  const TENANT_TEST = { tenantId: TENANT, environment: "test" };

  it("reads each distinct id once and leaves out ids that cannot be told", async () => {
    const registry = reads();
    const labels = await supplyLabelsOf(registry, TENANT_TEST, [VELEXIS_ID, VELEXIS_ID, OWN_ID, FOREIGN_ID]);
    expect([...labels]).toEqual([
      [VELEXIS_ID, "Velexis"],
      [OWN_ID, "pkfare"],
    ]);
    expect(registry.idReads).toEqual([VELEXIS_ID, OWN_ID, FOREIGN_ID]);
  });

  it("reads the ids with the request's environment", async () => {
    const labels = await supplyLabelsOf(reads(), { tenantId: TENANT, environment: "live" }, [VELEXIS_ID]);
    expect(labels.size).toBe(0);
  });
});

describe("supplyMembersOf [OBE-148 AC1]", () => {
  it("answers supplyId for a row with one and nothing for a row without", () => {
    expect(supplyMembersOf(VELEXIS_ID)).toEqual({ supplyId: VELEXIS_ID });
    expect(supplyMembersOf(null)).toEqual({});
    expect(supplyMembersOf(undefined)).toEqual({});
  });
});

describe("withSupplyLabels and labelSupplyIds [OBE-148 AC2]", () => {
  const answer = {
    supplyId: VELEXIS_ID,
    offers: [
      { id: "off_1", supplyId: VELEXIS_ID, amadeus: { id: "1" } },
      { id: "off_2", supplyId: OWN_ID },
      { id: "off_3" },
    ],
    page: { nextCursor: null },
  };

  it("finds every supply id of an answer", () => {
    expect([...supplyIdsIn(answer)]).toEqual([VELEXIS_ID, OWN_ID]);
  });

  it("adds the label beside each supply id it knows, at any depth, and leaves the rest as it is", () => {
    const labelled = withSupplyLabels(answer, new Map([[VELEXIS_ID, "Velexis"]]));
    expect(labelled).toEqual({
      supplyId: VELEXIS_ID,
      supplyLabel: "Velexis",
      offers: [
        { id: "off_1", supplyId: VELEXIS_ID, amadeus: { id: "1" }, supplyLabel: "Velexis" },
        { id: "off_2", supplyId: OWN_ID },
        { id: "off_3" },
      ],
      page: { nextCursor: null },
    });
    expect(answer.offers[0]).not.toHaveProperty("supplyLabel");
  });

  it("labels an answer through the registry, and reads nothing for an answer without a supply id", async () => {
    const registry = reads();
    const labelled = await labelSupplyIds(registry, { tenantId: TENANT, environment: "test" }, answer);
    expect(labelled.offers.map((offer) => (offer as { supplyLabel?: string }).supplyLabel)).toEqual([
      "Velexis",
      "pkfare",
      undefined,
    ]);
    const quiet = reads();
    const plain = { data: [{ id: "bkg_1" }] };
    expect(await labelSupplyIds(quiet, { tenantId: TENANT, environment: "test" }, plain)).toBe(plain);
    expect(quiet.idReads).toEqual([]);
  });
});
