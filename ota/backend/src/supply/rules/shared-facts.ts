// What the handlers of Velexis's rules share (OBE-191; multi-supplier plan §4.3; OADR-0019 item 13 in its Velexis
// part): whose a source is, and a calendar date. The supplier selection (supplier-selection.ts, OBE-190) and the
// carrier rules (carrier-rules.ts, OBE-191) both call these functions, so the two answer the same for the same supply
// id and the same date. Both moved here from supplier-selection.ts unchanged: `velexisSupplyIdOf` was the private
// `SupplierSelection.velexisSupplyIdOf`, and `calendarDate` that file's own function.
//
// - Ownership (`rule-ownership`): a source is Velexis's when its supply id names, through the platform cache
//   (`supplySourceOfId`, then `supplySource`), a source with the credential source `velexis`, no tenant, the call's
//   environment and the source's supplier, the rule of OBE-197's support reads (support-reads.service.ts,
//   `onVelexisSource`). A Velexis rule applies to Velexis sources only: a source of the OTA's own account, a source
//   without a supply id and one whose id names no such source answer `undefined`, which no Velexis rule touches. A read
//   that fails throws, so the handler fails and the action fails closed where its hook may refuse (OADR-0019 item 14).
// - A date is a calendar date when it is `YYYY-MM-DD` and the day exists; anything else is read as none, so no date
//   rule matches and the matcher never throws (`supplyRuleFacts`).
//
// Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it:
// the file's name and place, and `calendarDate` moved with `velexisSupplyIdOf`.
// 2026-12-03: accepted with the owner's go for wave 81.
import type { PlatformCache } from "../../tenancy/platform-cache";
import type { TenantEnvironment } from "../../tenancy/tenant-context";
import type { HookSource } from "../engine/hooks";
import { SUPPLY_ID_PATTERN } from "./supply-rules.types";

/** The two reads of the platform cache that tell whose a source is. */
export type SourceOwnerReads = Pick<PlatformCache, "supplySourceOfId" | "supplySource">;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `date` when it is a calendar date (`YYYY-MM-DD`, a day that exists), else `null`. */
export function calendarDate(date: string | undefined): string | null {
  const match = date === undefined ? null : DATE.exec(date);
  if (match === null) {
    return null;
  }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day
    ? (date as string)
    : null;
}

/**
 * The current supply id of `source` (`null` while it has none) when it is a Velexis source of `environment` (see the
 * file header), else `undefined`: a source no Velexis rule may touch. A read that fails throws.
 */
export async function velexisSupplyIdOf(
  cache: SourceOwnerReads,
  source: HookSource,
  environment: TenantEnvironment,
): Promise<string | null | undefined> {
  if (source.supplyId === null || !SUPPLY_ID_PATTERN.test(source.supplyId)) {
    return undefined;
  }
  const named = await cache.supplySourceOfId(source.supplyId);
  if (named === null) {
    return undefined;
  }
  const owner = await cache.supplySource(named.supplySourceId);
  if (
    owner === null ||
    owner.credentialSource !== "velexis" ||
    owner.tenantId !== null ||
    owner.environment !== environment ||
    owner.supplier !== source.supplier
  ) {
    return undefined;
  }
  return owner.supplyId;
}
