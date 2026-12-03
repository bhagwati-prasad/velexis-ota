// The source behind a supply id, as the OTA's answers show it (OBE-148; multi-supplier plan §4.7, plan key OS-03;
// ADR-0030 items 3, 9, 11, 14 and 15; PADR-0020 items 5 and 8).
//
// Offers, priced offers and bookings carry the supply id their row was written with (`supply_id`, OBE-147). Console
// scope also shows who supplies that source: "Velexis" for a Velexis source, and the supplier's name for the OTA's own
// source. `supplySourceLabelOf` answers both for one row, through the registry reads of OBE-146 (`PlatformCache`), by
// the rule of OBE-197's private check `onVelexisSource` (support/support-reads.service.ts): the id's source, current or
// retired (`supplySourceOfId` reads every id of the history), is Velexis's when its credential source is `velexis`, it
// has no tenant, and it has the row's environment and supplier. Both must answer the same for the same id.
//   - The OTA's own source: credential source `tenant`, the request's tenant, and the row's environment and supplier.
//     Its label is the supplier as the source row names it (`amadeus`, `pkfare`): the OTA backend reads nothing of
//     `platform.suppliers` (R__ota_read_access.sql), whose `name` is shown to Velexis staff only.
//   - Anything else (no supply id, an id the platform does not know, a source of another tenant, environment or
//     supplier) answers `null`: the answer then has no label. Nothing is guessed.
//   - A rotation (PBE-080) keeps the old id resolving to its source, so a row written before it is answered as before.
//   - No code here compares a supplier's name with a value: the row's supplier is only compared with its source's.
// OBE-150 to OBE-154 use this helper and add none of their own.
//
// They are plain functions, not a Nest provider, so supply.module.ts does not change. The answers get their labels
// after the request's tenant transaction, never inside it, so no platform read waits for a second connection while a
// tenant connection is held (the API pool of one connection of no-net-amounts.int.test.ts proves it):
// supply-label.interceptor.ts walks a console-scope answer, reads the source of each distinct supply id once
// (`supplyLabelsOf`) and adds `supplyLabel` beside each `supplyId` it can tell (`withSupplyLabels`). An answer carries
// no row's supplier, so that lookup checks the id's source against the request's tenant and environment; with a row's
// supplier (`supplySourceLabelOf`, as OBE-150 to OBE-154 will call it) the supplier is compared too, as OBE-197's check
// does. Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change
// it: the file and function names, `VELEXIS_SUPPLY_LABEL`, the label added after the transaction by an interceptor on
// the shopping and console controllers, the answer-time lookup without the row's supplier, and the own source's label
// as the source row's `supplier`. 2026-12-02: accepted with the owner's go for wave 80.
// 2026-12-03 (wave-80 records): since the merges of wave 80 `supplySourceLabelOf` is called with a row's supplier:
// shopping/velexis-supply.ts (OBE-150; OBE-154's bookings/record-locators.ts uses it), content-type.ts and
// shopping/upsell.service.ts (OBE-153) and bookings/supply-events.producer.ts (OBE-176).

import type { PlatformSupplyIdSource, PlatformSupplySource } from "../../tenancy/platform-read.types";

/** The label of a Velexis source in console scope (multi-supplier plan §4.7). */
export const VELEXIS_SUPPLY_LABEL = "Velexis";

/** The registry reads the helper needs (`PlatformCache` has both). */
export interface SupplyIdReads {
  supplySourceOfId(supplyId: string): Promise<PlatformSupplyIdSource | null>;
  supplySource(sourceId: string): Promise<PlatformSupplySource | null>;
}

/** A stored row's supply source: its supply id, environment and, when known, supplier. */
export interface SupplyIdRow {
  readonly supplyId?: string | null | undefined;
  /** The row's supplier; compared with the source's when given. */
  readonly supplier?: string | undefined;
  readonly environment: string;
}

/** Whether a row's source is Velexis's, and its label in console scope. */
export interface SupplySourceLabel {
  readonly velexis: boolean;
  readonly label: string;
}

/** The source of the row's supply id as the answers show it, or `null` when it cannot be told. */
export async function supplySourceLabelOf(
  reads: SupplyIdReads,
  tenantId: string,
  row: SupplyIdRow,
): Promise<SupplySourceLabel | null> {
  if (row.supplyId === null || row.supplyId === undefined) {
    return null;
  }
  const named = await reads.supplySourceOfId(row.supplyId);
  if (named === null) {
    return null;
  }
  const source = await reads.supplySource(named.supplySourceId);
  if (
    source === null ||
    source.environment !== row.environment ||
    (row.supplier !== undefined && source.supplier !== row.supplier)
  ) {
    return null;
  }
  if (source.credentialSource === "velexis" && source.tenantId === null) {
    return { velexis: true, label: VELEXIS_SUPPLY_LABEL };
  }
  if (source.credentialSource === "tenant" && source.tenantId === tenantId) {
    return { velexis: false, label: source.supplier };
  }
  return null;
}

/** The request's tenant and environment: the rows a request reads are of its environment. */
export interface SupplyTenant {
  readonly tenantId: string;
  readonly environment: string;
}

/**
 * The console labels of supply ids: supply id → label, for each distinct id whose source can be told in the request's
 * tenant and environment (one read of each, through the 60-second cache).
 */
export async function supplyLabelsOf(
  reads: SupplyIdReads,
  tenant: SupplyTenant,
  supplyIds: Iterable<string>,
): Promise<ReadonlyMap<string, string>> {
  const labels = new Map<string, string>();
  for (const supplyId of new Set(supplyIds)) {
    const found = await supplySourceLabelOf(reads, tenant.tenantId, {
      supplyId,
      environment: tenant.environment,
    });
    if (found !== null) {
      labels.set(supplyId, found.label);
    }
  }
  return labels;
}

/** `supplyId` of an answer (OBE-148), in every scope, when the row has one; a row without one answers without it. */
export function supplyMembersOf(supplyId: string | null | undefined): { supplyId?: string } {
  return supplyId === null || supplyId === undefined ? {} : { supplyId };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null);

/** Every string `supplyId` member of an answer's plain objects, at any depth. */
export function supplyIdsIn(value: unknown, found: Set<string> = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) {
      supplyIdsIn(item, found);
    }
  } else if (isPlainObject(value)) {
    for (const [key, member] of Object.entries(value)) {
      if (key === "supplyId" && typeof member === "string") {
        found.add(member);
      } else {
        supplyIdsIn(member, found);
      }
    }
  }
  return found;
}

/**
 * The answer with `supplyLabel` beside each `supplyId` that `labels` has, at any depth (a copy of the objects on the
 * way; everything else is kept as it is).
 */
export function withSupplyLabels<T>(value: T, labels: ReadonlyMap<string, string>): T {
  if (labels.size === 0) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => withSupplyLabels(item, labels)) as T;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const copy: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    copy[key] = key === "supplyId" ? member : withSupplyLabels(member, labels);
  }
  const label = typeof value["supplyId"] === "string" ? labels.get(value["supplyId"]) : undefined;
  if (label !== undefined) {
    copy["supplyLabel"] = label;
  }
  return copy as T;
}

/** A console-scope answer with the labels of its supply ids (nothing is read when it has none). */
export async function labelSupplyIds<T>(reads: SupplyIdReads, tenant: SupplyTenant, answer: T): Promise<T> {
  const supplyIds = supplyIdsIn(answer);
  if (supplyIds.size === 0) {
    return answer;
  }
  return withSupplyLabels(answer, await supplyLabelsOf(reads, tenant, supplyIds));
}
