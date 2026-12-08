// Which stored rows come from a source Velexis supplies, for the customer answers (OBE-150; multi-supplier plan §4.7,
// plan key OS-05; ADR-0030 items 3, 6, 18 and 24).
//
// For a source Velexis supplies, customer scope answers no `amadeus` member of an offer, a priced offer, a booking or
// its fare rules, and no supplier warning; the criteria echo of a search such a source took part in names no supplier
// request, in both scopes. The mappers ask, for each row, whether its source is Velexis's, and the answer is always
// OBE-148's helper `supplySourceLabelOf` (supply/registry/supply-label.ts), called with the row's supply id, its
// supplier and its environment (the follow-up (a) of OBE-148's merge note: never the answer-time look-up without the
// supplier). This file only gathers the rows of one answer and asks the helper once per distinct row source; it has
// no rule of its own.
//
// The services ask after the request's tenant transaction, never inside it, so no platform read waits for a second pool
// connection while a tenant connection is held (supply-label.ts): the transaction returns a draft (`SupplyDraft`), the
// rows whose source the answer depends on and a pure function that builds the answer from the helper's answers.
//   - A row without a supply id, an id the platform does not know, or an id whose source does not match the row's
//     supplier and environment or belongs to another tenant is not Velexis's here: it is answered as before. Nothing is
//     guessed; rows stored before phase G keep their details (the lead's ruling S14).
//   - A platform that cannot be read fails the request, as the console labels do: an answer never shows a supplier
//     because the platform did not answer.
// Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it:
// the file, its names (`SupplyRow`, `VelexisSupply`, `SupplyDraft`, `velexisSupplyOf`, `finishDraft`), the draft that a
// transaction returns, and a request that fails when the platform cannot be read.
// 2026-12-03: accepted with the owner's go for wave 81.
import { supplySourceLabelOf, type SupplyIdReads, type SupplyTenant } from "../supply/registry/supply-label";

/** A stored row's source as the answers know it: its supplier and the supply id it was written with. */
export interface SupplyRow {
  readonly supplier: string;
  /** `null` or absent for a row without one (written before OBE-147, or not mapped by its backfill). */
  readonly supplyId?: string | null | undefined;
}

/** The helper's answers for the rows of one answer, read once after the tenant transaction. */
export interface VelexisSupply {
  /**
   * Whether the row's source is one Velexis supplies. A row without a supply id is not; a row with one that was not
   * looked up is a programming error (it would be answered as an own source's), so it throws.
   */
  isVelexis(row: SupplyRow): boolean;
}

/** What a tenant transaction returns: the rows whose source the answer depends on, and the answer built from them. */
export interface SupplyDraft<T> {
  readonly rows: readonly SupplyRow[];
  readonly finish: (supply: VelexisSupply) => T;
}

const keyOf = (supplier: string, supplyId: string): string => `${supplier}\u0000${supplyId}`;

/**
 * The helper's answer for each distinct source of `rows` (one look-up each, through the registry reads' 60-second
 * cache), in the request's tenant and environment: the rows a request reads are of its environment.
 */
export async function velexisSupplyOf(
  reads: SupplyIdReads,
  tenant: SupplyTenant,
  rows: Iterable<SupplyRow>,
): Promise<VelexisSupply> {
  const known = new Map<string, boolean>();
  for (const row of rows) {
    if (row.supplyId === null || row.supplyId === undefined) {
      continue;
    }
    const key = keyOf(row.supplier, row.supplyId);
    if (known.has(key)) {
      continue;
    }
    const found = await supplySourceLabelOf(reads, tenant.tenantId, {
      supplyId: row.supplyId,
      supplier: row.supplier,
      environment: tenant.environment,
    });
    known.set(key, found?.velexis === true);
  }
  return {
    isVelexis(row: SupplyRow): boolean {
      if (row.supplyId === null || row.supplyId === undefined) {
        return false;
      }
      const velexis = known.get(keyOf(row.supplier, row.supplyId));
      if (velexis === undefined) {
        throw new Error("the source of a row was not looked up before its answer was built");
      }
      return velexis;
    },
  };
}

/** The answer of a draft: its rows' sources looked up (after the transaction that made it), then `finish`. */
export async function finishDraft<T>(
  reads: SupplyIdReads,
  tenant: SupplyTenant,
  draft: SupplyDraft<T>,
): Promise<T> {
  return draft.finish(await velexisSupplyOf(reads, tenant, draft.rows));
}
