// Unit tests of the supply-id backfill's pure parts (OBE-147): the rule of supply-id-sources.ts (`supplyIdOf`), the
// candidates it reads of the platform (`SupplyIdSources`, with stand-in reads), the command's arguments and its report
// lines. The job against PostgreSQL, with a tenant that has had two sources, is in
// test/integration/supply/supply-id-backfill.int.test.ts.
import { describe, expect, it } from "vitest";
import { reportLinesOf, supplyIdBackfillArgumentsOf } from "./supply-id-backfill.command";
import { SUPPLY_ID_BATCH_SIZE, type BackfillOutcome } from "./supply-id-backfill";
import {
  SupplyIdSources,
  supplyIdOf,
  type SupplyIdCandidate,
  type SupplyIdPlatformReads,
} from "./supply-id-sources";
import type { PlatformSupplyRow, PlatformSupplySource } from "../../tenancy/platform-read.types";

const VELEXIS: SupplyIdCandidate = {
  supplySourceId: "ssr_A",
  supplyId: "sup_7K2M4P6R8T0V2X4Z",
  offices: ["NCE1A0951"],
};
const OWN: SupplyIdCandidate = {
  supplySourceId: "ssr_B",
  supplyId: "sup_8M3N5Q7S9U1W3Y5A",
  offices: ["PAR1A0101"],
};

describe("the rule of a row's supply id (supplyIdOf)", () => {
  it("[OBE-147 AC1] takes the one source of the tenant's supplier and environment, whatever the row's office", () => {
    expect(supplyIdOf([VELEXIS], null)).toEqual({ supplyId: VELEXIS.supplyId });
    expect(supplyIdOf([VELEXIS], "PAR1A0101")).toEqual({ supplyId: VELEXIS.supplyId });
  });

  it("[OBE-147 AC1] lets the booking's office decide between two sources", () => {
    expect(supplyIdOf([OWN, VELEXIS], "NCE1A0951")).toEqual({ supplyId: VELEXIS.supplyId });
    expect(supplyIdOf([OWN, VELEXIS], "PAR1A0101")).toEqual({ supplyId: OWN.supplyId });
  });

  it("[OBE-147 AC2] guesses nothing: no source, a source without a current id, no office or no single match", () => {
    expect(supplyIdOf([], "NCE1A0951")).toEqual({ reason: "no_source" });
    expect(supplyIdOf([{ ...VELEXIS, supplyId: null }], null)).toEqual({ reason: "no_supply_id" });
    expect(supplyIdOf([OWN, { ...VELEXIS, supplyId: null }], "NCE1A0951")).toEqual({
      reason: "no_supply_id",
    });
    expect(supplyIdOf([OWN, VELEXIS], null)).toEqual({ reason: "several_sources" });
    expect(supplyIdOf([OWN, VELEXIS], "LON1A0001")).toEqual({ reason: "several_sources" });
    expect(supplyIdOf([OWN, { ...VELEXIS, offices: ["PAR1A0101"] }], "PAR1A0101")).toEqual({
      reason: "several_sources",
    });
  });
});

const TENANT_ID = "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U";

/** A platform source of `supplier` in `test`, with the current supply id `supplyId`. */
function platformSource(
  id: string,
  credentialSource: "velexis" | "tenant",
  supplyId: string | null,
  supplier = "amadeus",
): PlatformSupplySource {
  return {
    id,
    supplier,
    environment: "test",
    credentialSource,
    tenantId: credentialSource === "tenant" ? TENANT_ID : null,
    salesStop: null,
    supplyId,
    supplierAccountId: null,
  };
}

const VELEXIS_SOURCE = platformSource("ssr_VELEXIS", "velexis", VELEXIS.supplyId);
const OWN_SOURCE = platformSource("ssr_OWN", "tenant", OWN.supplyId);
const OLD_OWN_SOURCE = platformSource("ssr_OLDOWN", "tenant", "sup_9P4R6T8V0X2Z4B6D");

/**
 * Stand-in platform reads: the tenant's supply row of `supplier` naming `rowSource` (none when `null`), its connection's
 * offices, the environment's Velexis Amadeus account (VELEXIS_SOURCE with `velexisOffices`), the tenant's own sources
 * `own`, and the Velexis sources of another supplier `velexisOfOthers`.
 */
function platformReads(options: {
  readonly supplier?: string;
  readonly rowSource: PlatformSupplySource | null;
  readonly rowCredentialSource?: "velexis" | "tenant";
  readonly connectionOffices?: readonly string[];
  readonly velexisOffices?: readonly string[];
  readonly own?: readonly PlatformSupplySource[];
  readonly velexisOfOthers?: readonly PlatformSupplySource[];
}): SupplyIdPlatformReads & { readonly calls: string[] } {
  const calls: string[] = [];
  const sources = [
    VELEXIS_SOURCE,
    ...(options.rowSource === null ? [] : [options.rowSource]),
    ...(options.own ?? []),
  ];
  sources.push(...(options.velexisOfOthers ?? []));
  const row: PlatformSupplyRow | null =
    options.rowSource === null
      ? null
      : {
          connectionId: "sc_01JA4H1A3C5E7G9J1L3N5Q7S9U",
          tenantId: TENANT_ID,
          environment: "test",
          supplier: options.supplier ?? "amadeus",
          credentialSource: options.rowCredentialSource ?? options.rowSource.credentialSource,
          supplySourceId: options.rowSource.id,
          salesEnabled: true,
          status: "active",
        };
  return {
    calls,
    supplyRows: (tenantId, environment) => {
      calls.push(`supplyRows ${tenantId} ${environment}`);
      return Promise.resolve(row === null ? [] : [row]);
    },
    supplySource: (id) => Promise.resolve(sources.find((source) => source.id === id) ?? null),
    amadeusOfficeIds: () => Promise.resolve(row === null ? null : (options.connectionOffices ?? [])),
    velexisAmadeusAccount: () =>
      Promise.resolve({ sourceId: VELEXIS_SOURCE.id, offices: options.velexisOffices ?? [] }),
    sourceIds: (supplier, _environment, owner) =>
      Promise.resolve(
        (owner.credentialSource === "tenant" ? (options.own ?? []) : (options.velexisOfOthers ?? []))
          .filter((source) => source.supplier === supplier)
          .map((source) => source.id),
      ),
  };
}

/** The candidates of Amadeus in `test` of `reads`, as plain values. */
async function candidatesOf(reads: SupplyIdPlatformReads, supplier = "amadeus"): Promise<unknown> {
  return await new SupplyIdSources(reads, TENANT_ID).candidatesOf(supplier, "test");
}

describe("the sources a tenant has had (SupplyIdSources)", () => {
  it("[OBE-147 AC1] has only the Velexis source for a tenant on Velexis supply that never had its own", async () => {
    expect(
      await candidatesOf(
        platformReads({
          rowSource: VELEXIS_SOURCE,
          connectionOffices: ["NCE1A0951"],
          velexisOffices: ["NCE1A0952"],
        }),
      ),
    ).toEqual([
      { supplySourceId: VELEXIS_SOURCE.id, supplyId: VELEXIS.supplyId, offices: ["NCE1A0951", "NCE1A0952"] },
    ]);
  });

  it("[OBE-147 AC1] adds the Velexis source with its offices once the tenant has its own source", async () => {
    // On its own credentials now: the own source has the connection's offices, the Velexis one the account's.
    expect(
      await candidatesOf(
        platformReads({
          rowSource: OWN_SOURCE,
          connectionOffices: ["PAR1A0101"],
          velexisOffices: ["NCE1A0951"],
          own: [OWN_SOURCE],
        }),
      ),
    ).toEqual([
      { supplySourceId: OWN_SOURCE.id, supplyId: OWN.supplyId, offices: ["PAR1A0101"] },
      { supplySourceId: VELEXIS_SOURCE.id, supplyId: VELEXIS.supplyId, offices: ["NCE1A0951"] },
    ]);
    // Back on Velexis supply after an own source: the old own source, its offices unknown.
    expect(
      await candidatesOf(
        platformReads({ rowSource: VELEXIS_SOURCE, connectionOffices: ["NCE1A0951"], own: [OLD_OWN_SOURCE] }),
      ),
    ).toEqual([
      { supplySourceId: VELEXIS_SOURCE.id, supplyId: VELEXIS.supplyId, offices: ["NCE1A0951"] },
      { supplySourceId: OLD_OWN_SOURCE.id, supplyId: OLD_OWN_SOURCE.supplyId, offices: [] },
    ]);
  });

  it("[OBE-147 AC2] never lets an own source stand alone for a tenant without a supply row, and has none without one", async () => {
    expect(
      await candidatesOf(
        platformReads({ rowSource: null, own: [OWN_SOURCE], velexisOffices: ["NCE1A0951"] }),
      ),
    ).toEqual([
      { supplySourceId: VELEXIS_SOURCE.id, supplyId: VELEXIS.supplyId, offices: ["NCE1A0951"] },
      { supplySourceId: OWN_SOURCE.id, supplyId: OWN.supplyId, offices: [] },
    ]);
    expect(await candidatesOf(platformReads({ rowSource: null }))).toEqual([]);
    // A row whose source is of another credential source than the row's names no candidate.
    expect(
      await candidatesOf(platformReads({ rowSource: VELEXIS_SOURCE, rowCredentialSource: "tenant" })),
    ).toEqual([]);
  });

  it("[OBE-147 AC2] gives another supplier its row's source, and with an own source each Velexis source of it, offices unknown", async () => {
    const velexisFake = platformSource("ssr_VELEXISFAKE", "velexis", "sup_2C4E6G8J0L2N4Q6S", "fake");
    const ownFake = platformSource("ssr_OWNFAKE", "tenant", "sup_3D5F7H9K1M3P5R7T", "fake");
    expect(
      await candidatesOf(
        platformReads({ supplier: "fake", rowSource: velexisFake, velexisOfOthers: [velexisFake] }),
        "fake",
      ),
    ).toEqual([{ supplySourceId: velexisFake.id, supplyId: velexisFake.supplyId, offices: [] }]);
    expect(
      await candidatesOf(
        platformReads({
          supplier: "fake",
          rowSource: ownFake,
          own: [ownFake],
          velexisOfOthers: [velexisFake],
        }),
        "fake",
      ),
    ).toEqual([
      { supplySourceId: ownFake.id, supplyId: ownFake.supplyId, offices: [] },
      { supplySourceId: velexisFake.id, supplyId: velexisFake.supplyId, offices: [] },
    ]);
  });

  it("[OBE-147 AC1] reads the platform once per supplier and environment, and nothing for an unknown environment", async () => {
    const reads = platformReads({ rowSource: VELEXIS_SOURCE });
    const sources = new SupplyIdSources(reads, TENANT_ID);
    await sources.candidatesOf("amadeus", "test");
    await sources.candidatesOf("amadeus", "test");
    expect(await sources.candidatesOf("amadeus", "staging")).toEqual([]);
    expect(reads.calls).toEqual([`supplyRows ${TENANT_ID} test`]);
  });
});

describe("the arguments of supply:backfill-ids", () => {
  it("[OBE-147 AC1] takes one tenant or --all, and a batch size of 1 to 99999", () => {
    expect(supplyIdBackfillArgumentsOf(["--all"])).toEqual({
      target: { kind: "all" },
      batchSize: SUPPLY_ID_BATCH_SIZE,
    });
    expect(supplyIdBackfillArgumentsOf(["--tenant", "alpha", "--batch-size", "2"])).toEqual({
      target: { kind: "tenant", key: "alpha" },
      batchSize: 2,
    });
    expect(supplyIdBackfillArgumentsOf(["--tenant=alpha"])).toEqual({
      target: { kind: "tenant", key: "alpha" },
      batchSize: SUPPLY_ID_BATCH_SIZE,
    });
    for (const args of [
      [],
      ["--all", "--all"],
      ["--all", "--tenant", "alpha"],
      ["--tenant", "Alpha; DROP"],
      ["--tenant"],
      ["--all", "--batch-size", "0"],
      ["--all", "--batch-size", "100000"],
      ["--all", "--dry-run"],
    ]) {
      expect(supplyIdBackfillArgumentsOf(args), args.join(" ")).toBeUndefined();
    }
  });
});

describe("the report of supply:backfill-ids", () => {
  it("[OBE-147 AC2] gives the counts per table, the copy of supplier_order_ref and each unmapped row, nothing else", () => {
    const outcome: BackfillOutcome = {
      tables: {
        bookings: { read: 3, set: 2, unmapped: 1 },
        priced_offers: { read: 2, set: 2, unmapped: 0 },
        flight_offers: { read: 4, set: 3, unmapped: 1 },
      },
      unmapped: [
        { table: "bookings", id: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U", reason: "several_sources" },
        { table: "flight_offers", id: "off_01JA4H1A3C5E7G9J1L3N5Q7S9U", reason: "no_source" },
      ],
      orderRefs: { copied: 2, left: 0 },
    };

    expect(reportLinesOf("beta", "tenant_beta", outcome)).toEqual([
      "supply:backfill-ids: tenant_beta: bookings 2 set of 3 read without one (1 unmapped); priced_offers 2 " +
        "set of 2 read without one (0 unmapped); flight_offers 3 set of 4 read without one (1 unmapped); " +
        "supplier_order_ref 2 copied (0 left with amadeus_order_id and without it).",
      "supply:backfill-ids: unmapped: tenant beta, bookings, bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U, several_sources.",
      "supply:backfill-ids: unmapped: tenant beta, flight_offers, off_01JA4H1A3C5E7G9J1L3N5Q7S9U, no_source.",
    ]);
  });
});
