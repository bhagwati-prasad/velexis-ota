// The content type of an offer (OBE-153 step 4, step 7's unit test of the mapping over every input value; ADR-0030
// Annex A rule 2.4).
import { describe, expect, it } from "vitest";
import type { PlatformSupplyIdSource, PlatformSupplySource } from "../../tenancy/platform-read.types";
import type { OfferContentType } from "../interface";
import {
  contentTypeOf,
  sourceOwnersOf,
  velexisContentTypeOf,
  withContentType,
  type VelexisContentType,
} from "./content-type";
import { VELEXIS_SUPPLY_LABEL, type SupplyIdReads, type SupplySourceLabel } from "./supply-label";

/** Every value of `FlightOfferSource` (the contract's seven). */
const CONTENT_TYPES = [
  "GDS",
  "LTC",
  "PYTON",
  "EAC",
  "NDC",
  "LCC",
  "OTHER",
] as const satisfies readonly OfferContentType[];
/** Values a supplier may send that are no content type, and none. */
const OTHER_VALUES = ["", "gds", "ndc", "LOWCOST", "LOW_COST", "lcc", "other", "GDS ", "1A", null, undefined];

const VELEXIS: SupplySourceLabel = { velexis: true, label: VELEXIS_SUPPLY_LABEL };
const OWN: SupplySourceLabel = { velexis: false, label: "amadeus" };

describe("velexisContentTypeOf (Annex A rule 2.4)", () => {
  // The expected value of each supplier's value without a low-cost mark: the first row of the rule that matches.
  const expected: Readonly<Record<(typeof CONTENT_TYPES)[number], VelexisContentType>> = {
    GDS: "GDS",
    NDC: "NDC",
    LTC: "OTHER",
    PYTON: "OTHER",
    EAC: "OTHER",
    LCC: "OTHER",
    OTHER: "OTHER",
  };

  it.each(CONTENT_TYPES)("maps the supplier's value %s without a low-cost mark", (source) => {
    expect(velexisContentTypeOf({ source })).toBe(expected[source]);
    expect(velexisContentTypeOf({ source, lowCost: false })).toBe(expected[source]);
    expect(velexisContentTypeOf({ source, lowCost: undefined })).toBe(expected[source]);
  });

  it.each(CONTENT_TYPES)(
    "answers LCC for the supplier's value %s with a low-cost mark: the mark comes first",
    (source) => {
      expect(velexisContentTypeOf({ source, lowCost: true })).toBe("LCC");
    },
  );

  it.each(OTHER_VALUES)(
    "answers OTHER for any other value or none (%j), and LCC with a low-cost mark",
    (source) => {
      expect(velexisContentTypeOf({ source })).toBe("OTHER");
      expect(velexisContentTypeOf({ source, lowCost: true })).toBe("LCC");
    },
  );

  it("never answers Amadeus's own LTC, PYTON or EAC", () => {
    const answers = new Set(
      [...CONTENT_TYPES, ...OTHER_VALUES].flatMap((source) =>
        [true, false, undefined].map((lowCost) => velexisContentTypeOf({ source, lowCost })),
      ),
    );
    expect([...answers].sort()).toEqual(["GDS", "LCC", "NDC", "OTHER"]);
  });
});

describe("contentTypeOf and withContentType", () => {
  it.each(CONTENT_TYPES)(
    "an OTA's own source keeps its supplier's value %s, a Velexis source gets the mapping",
    (source) => {
      expect(contentTypeOf({ source }, OWN)).toBe(source);
      expect(contentTypeOf({ source, lowCost: true }, OWN)).toBe(source);
      expect(contentTypeOf({ source }, VELEXIS)).toBe(velexisContentTypeOf({ source }));
      expect(contentTypeOf({ source, lowCost: true }, VELEXIS)).toBe("LCC");
    },
  );

  it.each(CONTENT_TYPES)("a source whose owner cannot be told gets the Velexis mapping for %s", (source) => {
    expect(contentTypeOf({ source }, null)).toBe(velexisContentTypeOf({ source }));
  });

  it("gives the offer its content type, a copy only when it changes", () => {
    const offer = { supplierOfferRef: "1", source: "LTC" as OfferContentType };
    const mapped = withContentType(offer, VELEXIS);
    expect(mapped).toEqual({ supplierOfferRef: "1", source: "OTHER" });
    expect(offer.source).toBe("LTC");
    expect(withContentType(offer, OWN)).toBe(offer);
    const gds = { supplierOfferRef: "2", source: "GDS" as OfferContentType };
    expect(withContentType(gds, VELEXIS)).toBe(gds);
  });
});

describe("sourceOwnersOf", () => {
  const TENANT = "ten_01JTESTTENANT0000000000001";
  const VELEXIS_ID = "sup_0123456789ABCDEF";
  const OWN_ID = "sup_ABCDEFGHJKMNPQRS";
  const row = (
    overrides: Partial<PlatformSupplySource> & Pick<PlatformSupplySource, "id">,
  ): PlatformSupplySource => ({
    supplier: "amadeus",
    environment: "test",
    credentialSource: "velexis",
    tenantId: null,
    salesStop: null,
    supplyId: null,
    supplierAccountId: null,
    ...overrides,
  });
  const ids = new Map<string, PlatformSupplyIdSource>([
    [VELEXIS_ID, { supplyId: VELEXIS_ID, supplySourceId: "src_velexis", current: true }],
    [OWN_ID, { supplyId: OWN_ID, supplySourceId: "src_own", current: true }],
  ]);
  const rows = new Map<string, PlatformSupplySource>([
    ["src_velexis", row({ id: "src_velexis", supplyId: VELEXIS_ID })],
    ["src_own", row({ id: "src_own", supplyId: OWN_ID, credentialSource: "tenant", tenantId: TENANT })],
  ]);
  const reads = (): SupplyIdReads & { idReads: string[] } => {
    const idReads: string[] = [];
    return {
      idReads,
      supplySourceOfId: (supplyId) => {
        idReads.push(supplyId);
        return Promise.resolve(ids.get(supplyId) ?? null);
      },
      supplySource: (sourceId) => Promise.resolve(rows.get(sourceId) ?? null),
    };
  };

  it("reads each distinct source once, with its supplier, through OBE-148's helper", async () => {
    const velexis = { supplier: "amadeus", supplyId: VELEXIS_ID };
    const own = { supplier: "amadeus", supplyId: OWN_ID };
    const none = { supplier: "amadeus", supplyId: null };
    const otherSupplier = { supplier: "pkfare", supplyId: VELEXIS_ID };
    const given = reads();
    const owners = await sourceOwnersOf(given, { tenantId: TENANT, environment: "test" }, [
      velexis,
      own,
      velexis,
      none,
      otherSupplier,
    ]);
    expect([...owners.entries()]).toEqual([
      [velexis, VELEXIS],
      [own, OWN],
      [none, null],
      // The source's supplier is compared with the id's source's: no label, so the mapping applies.
      [otherSupplier, null],
    ]);
    expect(given.idReads).toEqual([VELEXIS_ID, OWN_ID, VELEXIS_ID]);
  });

  it("knows no owner in another environment or of another tenant", async () => {
    const own = { supplier: "amadeus", supplyId: OWN_ID };
    const velexis = { supplier: "amadeus", supplyId: VELEXIS_ID };
    expect([
      ...(await sourceOwnersOf(reads(), { tenantId: "ten_other", environment: "test" }, [own])).values(),
    ]).toEqual([null]);
    expect([
      ...(await sourceOwnersOf(reads(), { tenantId: TENANT, environment: "live" }, [velexis])).values(),
    ]).toEqual([null]);
  });

  it("throws when a read fails", async () => {
    const failing: SupplyIdReads = {
      supplySourceOfId: () => Promise.reject(new Error("platform down")),
      supplySource: () => Promise.resolve(null),
    };
    await expect(
      sourceOwnersOf(failing, { tenantId: TENANT, environment: "test" }, [
        { supplier: "amadeus", supplyId: OWN_ID },
      ]),
    ).rejects.toThrow("platform down");
  });
});
