// `console.supplierRequests.list` (consoleListSupplierRequests; `x-scope: console`, `x-permission:
// supplier_requests:read`: owner, admin, agent, finance; OBE-066): the Amadeus call log of the request's environment,
// newest first, with the redacted bodies when asked for (supplier-log.repository.ts). The global guards resolved the
// caller, the tenant and its environment, the staff member, the rate limits and the permission (OADR-0011 points 3 to
// 6); the validation interceptor checked the input against the OTA document. The read is the whole use case: the
// handler runs the repository's query in one tenant transaction and maps the rows. No Amadeus call.
//
// The supplier log is not an audited read (OADR-0011 point 8 as decided on 2026-10-21, flow §3 step 7: "Other
// successful reads (… the supplier log …) write none"): the handler does not opt in with `@AuditedRead`, so only a
// refused or failed call has a `staff_actions` row. `Cache-Control: private, no-store`.
//
// 2026-12-01 (OBE-149 step 5): the log lists the calls of the OTA's own supply sources only (supplier-log.repository.ts):
// the handler reads, through PlatformCache (60 s, as the other platform reads), the OTA's supply rows of the request's
// environment whose credential source is `tenant`, and the current supply id of each one's own source
// (`ownSupplyIdsOf`); a platform that cannot be read answers `503`, as the tenant's other platform reads do.
import { Controller, Get, Res } from "@nestjs/common";
import type { Response } from "express";
import {
  OpenApiInput,
  OpenApiOperation,
  type ValidatedInput,
} from "../common/http/openapi-operation.decorator";
import { PlatformCache } from "../tenancy/platform-cache";
import { TenantContext, type TenantEnvironment } from "../tenancy/tenant-context";
import { TenantTx } from "../tenancy/tenant-tx";
import {
  decodeSupplierLogCursor,
  encodeSupplierLogCursor,
  SUPPLIER_LOG_CACHE_CONTROL,
  supplierLogFiltersOf,
  supplierLogFingerprint,
  supplierLogLimitOf,
  SupplierLogRepository,
  toSupplierLogEntry,
  type ConsoleSupplierRequestPage,
} from "./supplier-log.repository";

/**
 * The current supply ids of the OTA's own supply sources in `environment` (OBE-149; see the file header): its supply
 * rows with the credential source `tenant`, each through its own source (of this OTA, the environment and the credential
 * source `tenant`) that has a current supply id.
 */
export async function ownSupplyIdsOf(
  cache: Pick<PlatformCache, "supplyRows" | "supplySource">,
  tenantId: string,
  environment: TenantEnvironment,
): Promise<string[]> {
  const rows = (await cache.supplyRows(tenantId, environment)).filter(
    (row) =>
      row.tenantId === tenantId &&
      row.environment === environment &&
      row.credentialSource === "tenant" &&
      row.supplySourceId !== null,
  );
  const sources = await Promise.all(rows.map((row) => cache.supplySource(row.supplySourceId as string)));
  const ids: string[] = [];
  for (const source of sources) {
    if (
      source !== null &&
      source.credentialSource === "tenant" &&
      source.tenantId === tenantId &&
      source.environment === environment &&
      source.supplyId !== null &&
      !ids.includes(source.supplyId)
    ) {
      ids.push(source.supplyId);
    }
  }
  return ids;
}

@Controller("v1/console/supplier-requests")
export class ConsoleSupplierLogController {
  constructor(
    private readonly tx: TenantTx,
    private readonly tenants: TenantContext,
    private readonly log: SupplierLogRepository,
    private readonly cache: PlatformCache,
  ) {}

  @Get()
  @OpenApiOperation("consoleListSupplierRequests")
  async list(
    @OpenApiInput() input: ValidatedInput<"consoleListSupplierRequests">,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ConsoleSupplierRequestPage> {
    res.setHeader("Cache-Control", SUPPLIER_LOG_CACHE_CONTROL);
    const query = input.query ?? {};
    const tenant = this.tenants.require();
    const includeBodies = query.includeBodies === true;
    const limit = supplierLogLimitOf(query);
    const filters = supplierLogFiltersOf(query);
    const fingerprint = supplierLogFingerprint(tenant.environment, filters);
    const after = query.cursor === undefined ? undefined : decodeSupplierLogCursor(query.cursor, fingerprint);
    const ownSupplyIds = await ownSupplyIdsOf(this.cache, tenant.tenantId, tenant.environment);
    const rows = await this.tx.run((trx) =>
      this.log.page(trx, {
        ...filters,
        environment: tenant.environment,
        ownSupplyIds,
        includeBodies,
        after,
        limit: limit + 1,
      }),
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      data: page.map((row) => toSupplierLogEntry(row, includeBodies)),
      page: {
        nextCursor:
          rows.length > limit && last !== undefined
            ? encodeSupplierLogCursor(fingerprint, last.sortKey, last.id)
            : null,
        limit,
      },
    };
  }
}
