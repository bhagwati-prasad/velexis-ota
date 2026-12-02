// The gate of the Amadeus tools (OBE-106; ADR-0030 item 21, the owner's decision of 2026-11-25 "Hide Amadeus tools right
// now", and item 18; OADR-0019 item 10; OADR-0011 point 7 with its note of 2026-11-28; multi-supplier plan §4.7): the
// 15 operations that only make sense on an OTA's own Amadeus account answer `403 FEATURE_DISABLED`
// (`details.feature = "console.rawAmadeus"`) to an OTA without an active Amadeus connection of its own in the request's
// environment:
//
//   the 12 console.amadeus.*    the eight raw reads (raw-amadeus.controller.ts) and the four deferred raw writes
//                               (pending-operations.ts), which answer it before their `501`
//   console.queues.list, .listSnapshots    queues.controller.ts
//   console.bookings.import                console-bookings.controller.ts
//
// Since OBE-149 (the lead's ruling S14, the part this task builds; accepted with the owner's go for wave 78 on
// 2026-12-01) the gate also sits on the PNR lookup, console.bookings.findByRecordLocator (console-bookings.controller.ts),
// which returns the Amadeus order verbatim (multi-supplier plan §4.7): it is not one of the 15 (`AMADEUS_TOOL_OPERATIONS`
// lists those), but is answered alike. Raw `amadeusFlightOffers` in a console flights.price get the same refusal from
// the pricing service (shopping/priced-offers.service.ts, `AmadeusTools.assertOpen`), where the body is read. Proposed
// (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it: the
// lookup refused by this gate (after the global guards and before validation, with the gate's `denied` staff action
// `bookings.findByRecordLocator` and its message), and the raw offers' refusal in the pricing service. 2026-12-02:
// accepted with the owner's go for wave 79.
//
// OBE-106's rule was one call (re-keyed by OBE-149, the note of 2026-12-01 below):
// `ConnectionResolver.resolve(tenant, environment)` without an order office must answer the
// credential source `tenant` (the OTA's own credentials, OBE-079). A `velexis` connection (the OTA on the Velexis
// account), no connection and a connection that is not `active` (the resolver's `424 SUPPLIER_NOT_CONFIGURED`, with its
// reason as the cause) are refused, so for these operations the resolver's `424` becomes this `403`; a `503` (the
// platform tables cannot be read) stays a `503`. `ConsoleTenant.supplierTools` (staff-auth.service.ts) asks the same
// question (`AmadeusTools.open`), so it always agrees with the gate.
//
// Where it runs:
//
// - On the 11 bound operations, `@UseGuards(AmadeusToolsGuard)` on the handler: after the global guards (the caller,
//   the tenant and its environment, the scope, the staff member, the rate limits and the permission, app.module.ts), so
//   a role without the permission still gets `403 FORBIDDEN`, and before the interceptors, so the refused request is
//   never validated, no `Idempotency-Key` of console.bookings.import is stored and nothing reaches Amadeus. The refusal
//   writes its `staff_actions` row as the permission guard's do (`StaffActionsWriter.recordDenial`, `outcome = denied`:
//   the OTA is denied the tool; OADR-0011 point 8), since the audit interceptor never sees a guard's refusal.
// - On the four deferred raw writes, on their `501` routes (not-implemented.controller.ts). The tenant, scope, staff
//   and permission guards skip those routes (tenant.guard.ts), so here the gate finds the caller's tenant itself, from
//   a console credential only (`AmadeusTools.consoleTenantOf`): the OTA admin's service key with a staff token signed
//   by this API (its `tid`, also when expired, as the tenant guard reads it) and `X-Velexis-Environment` test or live,
//   or a secret key not scoped `storefront` with a staff token of its own tenant or the `console:automation` scope (the
//   key's tenant and environment). Any other request (the edge, a publishable key, a storefront key, a service request
//   without a staff token) keeps its `501`, as the route-parity probe expects. Nothing there is audited: the staff guard
//   did not run, so no staff member is known.
//
// Four details are Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the
// owner may change it (2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")): the refusal before
// request validation, the console credentials that reach it on the four `501` routes, the `denied` row of a bound
// refusal, and the refusal's message.
//
// The tenant's other console operations are not affected: console.bookings.retrieve is not gated (phase G closes it:
// OBE-152), and the queue poller (`queues.poll`, a worker job) keeps storing the snapshots of every OTA's monitored
// queues.
//
// 2026-11-30 (OBE-138): the rule's one call is the own-account guard of the Amadeus tools class
// (src/supply/tools/amadeus-tool-calls.ts, `AmadeusToolCalls.ownAccount`), which asks the resolver as above and answers
// as above; `AmadeusTools.open` asks it, so the gate and `supplierTools` still agree, and this file imports nothing
// from the adapter folder (X-060). 2026-12-01 (OBE-149): the guard reads the OTA's own active Amadeus source from the
// supply registry (OBE-146), no longer the resolver's credential source: the OTA's own row with its own source, while
// the row is `active`, whether or not the source sells (the serving rule; see amadeus-tool-calls.ts). So a resolver's
// `424` no longer decides here: a missing row, a `velexis` row and a row that is not `active` close the tools, and a
// `503` of the platform tables stays a `503`.
import { Injectable, type CanActivate, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { OtaOperationId } from "@velexis/api-types/operations";
import { AppError, isAppError } from "@velexis/errors";
import type { Request } from "express";
import { AUTOMATION_SCOPE } from "../common/auth/scope.guard";
import { ENVIRONMENT_HEADER } from "../common/auth/tenant.guard";
import { OPENAPI_OPERATION } from "../common/http/openapi-operation.decorator";
import { StaffTokens } from "../identity/staff/staff-sessions";
import { bearerTokenOf } from "../identity/token.service";
import { AmadeusToolCalls } from "../supply/tools/amadeus-tool-calls";
import { CallerContext, type Caller } from "../tenancy/caller-resolver";
import { TenantContext, type TenantEnvironment } from "../tenancy/tenant-context";
import { StaffActionsWriter } from "./staff-actions.writer";

/** `details.feature` of the refusal. */
export const AMADEUS_TOOLS_FEATURE = "console.rawAmadeus";

/** The supplier tools of `ConsoleTenant.supplierTools`. */
export type SupplierTool = "amadeus";

/** The 15 operations of the gate (see the file header): the 11 bound ones, then the four deferred raw writes. */
export const AMADEUS_TOOL_OPERATIONS: readonly OtaOperationId[] = Object.freeze([
  "consoleAmadeusSearchFlightOffers",
  "consoleAmadeusGetFlightOffers",
  "consoleAmadeusSearchFlightAvailabilities",
  "consoleAmadeusUpsellAirOffers",
  "consoleAmadeusQuoteAirOffers",
  "consoleAmadeusGetFlightOrder",
  "consoleAmadeusGetFlightOrderByReference",
  "consoleAmadeusGetQueue",
  "consoleListQueue",
  "consoleListQueueSnapshots",
  "consoleImportBooking",
  "consoleAmadeusCreateFlightOrders",
  "consoleAmadeusIssueFlightOrder",
  "consoleAmadeusPatchFlightOrder",
  "consoleAmadeusCancelFlightOrder",
]);

const ENVIRONMENTS: readonly TenantEnvironment[] = ["test", "live"];

/** The tenant and environment the gate asks about. */
export interface ToolsTarget {
  readonly tenantId: string;
  readonly environment: TenantEnvironment;
}

/** The refusal of the gate. */
export function amadeusToolsRefusal(): AppError {
  return new AppError("FEATURE_DISABLED", {
    message: "The Amadeus tools need an active Amadeus connection of the OTA's own.",
    details: { feature: AMADEUS_TOOLS_FEATURE },
  });
}

/**
 * The rule of the gate and of `ConsoleTenant.supplierTools` (see the file header), and the tenant of a console
 * credential on a route the global guards skip.
 */
@Injectable()
export class AmadeusTools {
  constructor(
    private readonly calls: AmadeusToolCalls,
    private readonly tokens: StaffTokens,
  ) {}

  /**
   * Whether the OTA `tenantId` may use the Amadeus tools in `environment`: the tools class's own-account guard
   * (`AmadeusToolCalls.ownAccount`, since OBE-149 the OTA's own active Amadeus source in the supply registry). A `503`
   * of the platform tables is thrown.
   */
  async open(tenantId: string, environment: TenantEnvironment): Promise<boolean> {
    return await this.calls.ownAccount(tenantId, environment);
  }

  /** `["amadeus"]` when the tools are open (`open`), else `[]`: `ConsoleTenant.supplierTools`. */
  async supplierTools(tenantId: string, environment: TenantEnvironment): Promise<SupplierTool[]> {
    return (await this.open(tenantId, environment)) ? ["amadeus"] : [];
  }

  /** Throws the gate's `403 FEATURE_DISABLED` unless the tools are open. */
  async assertOpen(target: ToolsTarget): Promise<void> {
    if (!(await this.open(target.tenantId, target.environment))) {
      throw amadeusToolsRefusal();
    }
  }

  /**
   * The tenant and environment of a console credential on a route the global guards skip (see the file header), or
   * `undefined` for any other request: the edge, an anonymous caller, a publishable key, a key scoped `storefront`, a
   * key with neither a staff token of its tenant nor `console:automation`, and a service request without a staff token
   * of this API or without `X-Velexis-Environment` test or live.
   */
  async consoleTenantOf(
    caller: Caller | undefined,
    headers: Request["headers"],
  ): Promise<ToolsTarget | undefined> {
    const bearer = bearerTokenOf(headers);
    if (caller?.type === "service") {
      const environment = environmentOf(headers);
      const tenantId = bearer === undefined ? undefined : await this.tokens.tenantOf(bearer);
      return environment === undefined || tenantId === undefined ? undefined : { tenantId, environment };
    }
    if (caller?.type !== "key" || caller.kind !== "secret" || caller.scopes.includes("storefront")) {
      return undefined;
    }
    const staffToken = bearer !== undefined && (await this.tokens.tenantOf(bearer)) === caller.tenantId;
    return staffToken || caller.scopes.includes(AUTOMATION_SCOPE)
      ? { tenantId: caller.tenantId, environment: caller.environment }
      : undefined;
  }
}

/** `X-Velexis-Environment` of a service request, when it is `test` or `live`. */
function environmentOf(headers: Request["headers"]): TenantEnvironment | undefined {
  const value = headers[ENVIRONMENT_HEADER];
  const text = typeof value === "string" ? value.trim() : "";
  return ENVIRONMENTS.find((candidate) => candidate === text);
}

/**
 * The gate on the handlers of the 15 operations (see the file header): on a bound operation for the tenant the global
 * guards resolved, on a deferred raw write for the tenant of the caller's console credential.
 */
@Injectable()
export class AmadeusToolsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tools: AmadeusTools,
    private readonly tenants: TenantContext,
    private readonly callers: CallerContext,
    private readonly audit: StaffActionsWriter,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") {
      return true;
    }
    const req = context.switchToHttp().getRequest<Request>();
    const operationId = this.reflector.get<OtaOperationId | undefined>(
      OPENAPI_OPERATION,
      context.getHandler(),
    );
    if (operationId === undefined) {
      // A deferred raw write's `501` route: the global guards skipped it.
      const target = await this.tools.consoleTenantOf(this.callers.get(), req.headers);
      if (target !== undefined) {
        await this.tools.assertOpen(target);
      }
      return true;
    }
    const { tenantId, environment } = this.tenants.require();
    try {
      await this.tools.assertOpen({ tenantId, environment });
    } catch (error) {
      if (isAppError(error) && error.code === "FEATURE_DISABLED") {
        await this.audit.recordDenial(operationId, req.params, error);
      }
      throw error;
    }
    return true;
  }
}
