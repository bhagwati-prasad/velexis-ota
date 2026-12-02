// The gate of the Amadeus tools (OBE-106; amadeus-tools.guard.ts): the rule (`AmadeusTools.open`: since OBE-149 the
// OTA's own active Amadeus source in the supply registry opens, a `velexis` row, no row and a row that is not active
// close, a stopped own source stays open, a 503 stays), the tenant of a console credential on a deferred raw write's
// route, and the guard on both kinds of route and on the PNR lookup, with fakes for the supply registry's read
// (behind the Amadeus tools class's own-account guard since OBE-138, `PlatformCache.supplyOf` since OBE-149), the
// staff tokens, the request context and the audit. The integration test amadeus-tools-own-account.int.test.ts runs
// the 15 operations, raw offers and the PNR lookup through the whole pipeline.
import type { ExecutionContext } from "@nestjs/common";
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { Reflector } from "@nestjs/core";
import { AppError, isAppError } from "@velexis/errors";
import { describe, expect, it } from "vitest";
import type { AmadeusClient } from "../supply/adapters/amadeus/amadeus.client";
import type { ConnectionResolver } from "../supply/adapters/amadeus/connection-resolver";
import { OPENAPI_OPERATION } from "../common/http/openapi-operation.decorator";
import {
  NotImplementedController,
  PENDING_OPERATION,
  pendingRoutes,
} from "../common/http/not-implemented.controller";
import { PENDING_OPERATIONS } from "../common/http/pending-operations";
import type { StaffTokens } from "../identity/staff/staff-sessions";
import type { Caller, CallerContext, KeyCaller } from "../tenancy/caller-resolver";
import type { PlatformCache } from "../tenancy/platform-cache";
import type { PlatformSupply, SupplySalesStop } from "../tenancy/platform-read.types";
import { AmadeusToolCalls } from "../supply/tools/amadeus-tool-calls";
import type { TenantContext } from "../tenancy/tenant-context";
import {
  AMADEUS_TOOL_OPERATIONS,
  AMADEUS_TOOLS_FEATURE,
  AmadeusTools,
  AmadeusToolsGuard,
} from "./amadeus-tools.guard";
import { ConsoleBookingsController } from "./console-bookings.controller";
import type { StaffActionsWriter } from "./staff-actions.writer";

const TENANT = "ten_01JA2Z9W5K7Q3M8N4P6R2T0V1H";
const OTHER_TENANT = "ten_01JA2Z9W5K7Q3M8N4P6R2T0V9Z";
const THIRD_TENANT = "ten_01JA2Z9W5K7Q3M8N4P6R2T0V8Y";
const STAFF_TOKEN = "staff.token.value";

/**
 * What the supply registry holds of a tenant's Amadeus row (OBE-149): its own active source (`tenant`), the row on the
 * Velexis account (`velexis`), its own row not `active` (`not_active`), its own source stopped (`stopped`), or the
 * error the read rejects with. A tenant without an answer has no row.
 */
type Answer = "tenant" | "velexis" | "not_active" | "stopped" | AppError;

/** `PlatformCache.supplyOf`'s answer for `answer` of `tenantId`. */
function supplyOf(tenantId: string, answer: Exclude<Answer, AppError>): PlatformSupply {
  const credentialSource = answer === "velexis" ? "velexis" : "tenant";
  const salesStop: SupplySalesStop | null = answer === "stopped" ? "staff" : null;
  return {
    row: {
      connectionId: "sc_01JA2Z9W5K7Q3M8N4P6R2T0V1G",
      tenantId,
      environment: "test",
      supplier: "amadeus",
      credentialSource,
      supplySourceId: "ssr_01JA2Z9W5K7Q3M8N4P6R2T0V1S",
      salesEnabled: true,
      status: answer === "not_active" ? "invalid_credentials" : "active",
    },
    supplierSalesEnabled: true,
    source: {
      id: "ssr_01JA2Z9W5K7Q3M8N4P6R2T0V1S",
      supplier: "amadeus",
      environment: "test",
      credentialSource,
      tenantId: credentialSource === "tenant" ? tenantId : null,
      salesStop,
      supplyId: "sup_0123456789ABCDEF",
      supplierAccountId: null,
    },
  };
}

/** A supply registry read that answers `answers[tenantId]` and records what it was asked. */
function registryOf(answers: Record<string, Answer>) {
  const asked: Array<[string, string, string]> = [];
  const cache = {
    supplyOf: (tenantId: string, environment: string, supplier: string) => {
      asked.push([tenantId, environment, supplier]);
      const answer = answers[tenantId];
      if (answer === undefined) {
        return Promise.resolve(null);
      }
      return answer instanceof AppError
        ? Promise.reject(answer)
        : Promise.resolve(supplyOf(tenantId, answer));
    },
  } as unknown as PlatformCache;
  return { cache, asked };
}

/** Staff tokens whose `tenantOf` names `tenantId` for STAFF_TOKEN only. */
const tokensOf = (tenantId: string | undefined): StaffTokens =>
  ({
    tenantOf: (token: string) => Promise.resolve(token === STAFF_TOKEN ? tenantId : undefined),
  }) as unknown as StaffTokens;

/**
 * The Amadeus tools class (OBE-138) over a registry read that answers `answers`; no client call is made here, and the
 * connection resolver is never asked (an empty object).
 */
const callsOf = (cache: PlatformCache): AmadeusToolCalls =>
  new AmadeusToolCalls({} as AmadeusClient, {} as ConnectionResolver, cache);

function toolsOf(answers: Record<string, Answer>, staffTenant: string | undefined = TENANT) {
  const { cache, asked } = registryOf(answers);
  return { tools: new AmadeusTools(callsOf(cache), tokensOf(staffTenant)), asked };
}

const key = (overrides: Partial<KeyCaller> = {}): KeyCaller => ({
  type: "key",
  id: "key_01JA2Z9W5K7Q3M8N4P6R2T0V1H",
  keyId: "key_01JA2Z9W5K7Q3M8N4P6R2T0V1H",
  kind: "secret",
  tenantId: TENANT,
  environment: "test",
  scopes: ["console:automation", "amadeus:read"],
  ...overrides,
});

const service: Caller = { type: "service", id: "service" };

const refusalOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return isAppError(error) ? [error.status, error.code, error.details] : error;
  }
  return "no refusal";
};

describe("AmadeusTools.open, the rule of the gate and of ConsoleTenant.supplierTools [OBE-106 AC1]", () => {
  it("[OBE-149 AC1] opens for the OTA's own active Amadeus source only, asking the supply registry for its Amadeus row", async () => {
    const { tools, asked } = toolsOf({ [TENANT]: "tenant", [OTHER_TENANT]: "velexis" });

    expect(await tools.open(TENANT, "live")).toBe(true);
    expect(await tools.open(OTHER_TENANT, "test")).toBe(false);
    expect(await tools.supplierTools(TENANT, "live")).toEqual(["amadeus"]);
    expect(await tools.supplierTools(OTHER_TENANT, "test")).toEqual([]);
    expect(asked).toEqual([
      [TENANT, "live", "amadeus"],
      [OTHER_TENANT, "test", "amadeus"],
      [TENANT, "live", "amadeus"],
      [OTHER_TENANT, "test", "amadeus"],
    ]);
  });

  it("[OBE-149 AC3] stays open for an own source whose sales are stopped (the serving rule)", async () => {
    const { tools } = toolsOf({ [TENANT]: "stopped" });

    expect(await tools.open(TENANT, "test")).toBe(true);
    expect(await tools.supplierTools(TENANT, "test")).toEqual(["amadeus"]);
    await expect(tools.assertOpen({ tenantId: TENANT, environment: "test" })).resolves.toBeUndefined();
  });

  it("closes without an own active row (none, or one that is not active) and keeps the read's 503", async () => {
    const unavailable = new AppError("SERVICE_UNAVAILABLE");
    const { tools } = toolsOf({ [OTHER_TENANT]: unavailable, [THIRD_TENANT]: "not_active" });

    expect(await tools.open(THIRD_TENANT, "test")).toBe(false);
    expect(await tools.open(TENANT, "test")).toBe(false);
    expect(await refusalOf(tools.assertOpen({ tenantId: TENANT, environment: "test" }))).toEqual([
      403,
      "FEATURE_DISABLED",
      { feature: AMADEUS_TOOLS_FEATURE },
    ]);
    await expect(tools.open(OTHER_TENANT, "test")).rejects.toBe(unavailable);
    await expect(tools.assertOpen({ tenantId: OTHER_TENANT, environment: "test" })).rejects.toBe(unavailable);
  });
});

describe("AmadeusTools.consoleTenantOf, the caller's tenant on a deferred raw write [OBE-106 AC2]", () => {
  const { tools } = toolsOf({});
  const bearer = { authorization: `Bearer ${STAFF_TOKEN}` };

  it("finds the tenant of the OTA admin's service key with a staff token of this API and an environment", async () => {
    expect(await tools.consoleTenantOf(service, { ...bearer, "x-velexis-environment": "live" })).toEqual({
      tenantId: TENANT,
      environment: "live",
    });
    expect(await tools.consoleTenantOf(service, { ...bearer })).toBeUndefined();
    expect(
      await tools.consoleTenantOf(service, { ...bearer, "x-velexis-environment": "prod" }),
    ).toBeUndefined();
    expect(
      await tools.consoleTenantOf(service, {
        authorization: "Bearer another.token",
        "x-velexis-environment": "test",
      }),
    ).toBeUndefined();
    expect(await tools.consoleTenantOf(service, { "x-velexis-environment": "test" })).toBeUndefined();
  });

  it("finds a secret key's own tenant and environment with console:automation or a staff token of that tenant", async () => {
    expect(await tools.consoleTenantOf(key({ environment: "live" }), {})).toEqual({
      tenantId: TENANT,
      environment: "live",
    });
    expect(await tools.consoleTenantOf(key({ scopes: ["console"] }), bearer)).toEqual({
      tenantId: TENANT,
      environment: "test",
    });
    expect(await tools.consoleTenantOf(key({ scopes: ["console"] }), {})).toBeUndefined();
    const otherTenantsToken = new AmadeusTools(callsOf(registryOf({}).cache), tokensOf(OTHER_TENANT));
    expect(await otherTenantsToken.consoleTenantOf(key({ scopes: ["console"] }), bearer)).toBeUndefined();
  });

  it("keeps the 501 of every other caller: a storefront key, a publishable key, the edge, nobody", async () => {
    expect(await tools.consoleTenantOf(key({ scopes: ["storefront", "console:automation"] }), bearer)).toBe(
      undefined,
    );
    expect(await tools.consoleTenantOf(key({ kind: "publishable", scopes: [] }), bearer)).toBeUndefined();
    expect(
      await tools.consoleTenantOf({ type: "edge", id: "edge", host: "demo.example.com" } as Caller, bearer),
    ).toBe(undefined);
    expect(await tools.consoleTenantOf({ type: "anonymous", id: "anonymous" }, bearer)).toBeUndefined();
    expect(await tools.consoleTenantOf(undefined, bearer)).toBeUndefined();
  });
});

/** A guard over `tools` for a handler bound to `operationId` (or none), with the request context's tenant and caller. */
function guardHarness(options: {
  readonly tools: AmadeusTools;
  readonly operationId?: string;
  readonly caller?: Caller;
  readonly headers?: Record<string, string>;
}) {
  const denials: Array<{ operationId: string; params: unknown; code: string }> = [];
  const handler = (): void => undefined;
  if (options.operationId !== undefined) {
    Reflect.defineMetadata(OPENAPI_OPERATION, options.operationId, handler);
  }
  const tenants = {
    require: () => ({ tenantId: TENANT, environment: "test" }),
  } as unknown as TenantContext;
  const callers = { get: () => options.caller } as unknown as CallerContext;
  const audit = {
    recordDenial: (operationId: string, params: unknown, error: AppError) => {
      denials.push({ operationId, params, code: error.code });
      return Promise.resolve();
    },
  } as unknown as StaffActionsWriter;
  const guard = new AmadeusToolsGuard(new Reflector(), options.tools, tenants, callers, audit);
  const request = { headers: options.headers ?? {}, params: { queueId: "50" } };
  const context = {
    getType: () => "http",
    getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { guard, context, denials };
}

describe("AmadeusToolsGuard [OBE-106 AC1] [OBE-106 AC2]", () => {
  it("lets a bound operation through for an OTA with its own connection, for the request's tenant and environment", async () => {
    const { tools, asked } = toolsOf({ [TENANT]: "tenant" });
    const { guard, context, denials } = guardHarness({ tools, operationId: "consoleListQueue" });

    expect(await guard.canActivate(context)).toBe(true);
    expect([asked, denials]).toEqual([[[TENANT, "test", "amadeus"]], []]);
  });

  it("refuses a bound operation of an OTA on the Velexis account and records the denial as the permission guard does", async () => {
    const { tools } = toolsOf({ [TENANT]: "velexis" });
    const { guard, context, denials } = guardHarness({ tools, operationId: "consoleListQueue" });

    expect(await refusalOf(guard.canActivate(context))).toEqual([
      403,
      "FEATURE_DISABLED",
      { feature: AMADEUS_TOOLS_FEATURE },
    ]);
    expect(denials).toEqual([
      { operationId: "consoleListQueue", params: { queueId: "50" }, code: "FEATURE_DISABLED" },
    ]);
  });

  it("keeps a 503 of the platform tables as it is, without a denial row", async () => {
    const unavailable = new AppError("SERVICE_UNAVAILABLE");
    const { tools } = toolsOf({ [TENANT]: unavailable });
    const { guard, context, denials } = guardHarness({ tools, operationId: "consoleImportBooking" });

    await expect(guard.canActivate(context)).rejects.toBe(unavailable);
    expect(denials).toEqual([]);
  });

  it("refuses a deferred write's console credential before its 501, and leaves any other caller to the 501", async () => {
    const closed = toolsOf({});
    const refused = guardHarness({ tools: closed.tools, caller: key() });
    expect(await refusalOf(refused.guard.canActivate(refused.context))).toEqual([
      403,
      "FEATURE_DISABLED",
      { feature: AMADEUS_TOOLS_FEATURE },
    ]);
    // Nothing is audited there: the staff guard did not run.
    expect(refused.denials).toEqual([]);

    const edge = guardHarness({
      tools: closed.tools,
      caller: { type: "edge", id: "edge", host: "x" } as Caller,
    });
    expect(await edge.guard.canActivate(edge.context)).toBe(true);
    expect(closed.asked).toEqual([[TENANT, "test", "amadeus"]]);

    const open = toolsOf({ [TENANT]: "tenant" });
    const own = guardHarness({ tools: open.tools, caller: key() });
    expect(await own.guard.canActivate(own.context)).toBe(true);
  });

  it("names the 15 operations: the four deferred raw writes are pending routes, the other eleven are not", () => {
    const pending = AMADEUS_TOOL_OPERATIONS.filter((operationId) => operationId in PENDING_OPERATIONS);
    expect(AMADEUS_TOOL_OPERATIONS).toHaveLength(15);
    expect(new Set(AMADEUS_TOOL_OPERATIONS).size).toBe(15);
    expect(pending).toEqual([
      "consoleAmadeusCreateFlightOrders",
      "consoleAmadeusIssueFlightOrder",
      "consoleAmadeusPatchFlightOrder",
      "consoleAmadeusCancelFlightOrder",
    ]);
    expect(pendingRoutes().filter((route) => pending.includes(route.operationId))).toHaveLength(4);
  });

  it("sits on the 501 routes of the four deferred raw writes and on no other pending operation's route", () => {
    const prototype = NotImplementedController.prototype as Record<string, unknown>;
    const gated = Object.getOwnPropertyNames(prototype).filter((name) => {
      const handler = prototype[name];
      if (typeof handler !== "function" || Reflect.getMetadata(PENDING_OPERATION, handler) === undefined) {
        return false;
      }
      const guards = (Reflect.getMetadata(GUARDS_METADATA, handler) ?? []) as unknown[];
      return guards.includes(AmadeusToolsGuard);
    });

    expect(gated.sort()).toEqual(
      AMADEUS_TOOL_OPERATIONS.filter((operationId) => operationId in PENDING_OPERATIONS).sort(),
    );
  });
});

describe("the gate on the PNR lookup [OBE-149 AC1]", () => {
  it("sits on console.bookings.findByRecordLocator's handler as on console.bookings.import's, and on no other handler of the bookings controller", () => {
    const prototype = ConsoleBookingsController.prototype as unknown as Record<string, unknown>;
    const gated = Object.getOwnPropertyNames(prototype).filter((name) => {
      const handler = prototype[name];
      if (typeof handler !== "function" || name === "constructor") {
        return false;
      }
      const guards = (Reflect.getMetadata(GUARDS_METADATA, handler) ?? []) as unknown[];
      return guards.includes(AmadeusToolsGuard);
    });
    const operations = gated.map(
      (name) => Reflect.getMetadata(OPENAPI_OPERATION, prototype[name] as object) as string,
    );

    expect(operations.sort()).toEqual(["consoleFindBookingByRecordLocator", "consoleImportBooking"]);
    // The lookup is not one of the 15 tool operations: it is gated alike, beside them.
    expect(AMADEUS_TOOL_OPERATIONS).not.toContain("consoleFindBookingByRecordLocator");
  });

  it("refuses the lookup of an OTA on the Velexis account with the denial row, and lets an own source's through", async () => {
    const closed = guardHarness({
      tools: toolsOf({ [TENANT]: "velexis" }).tools,
      operationId: "consoleFindBookingByRecordLocator",
    });
    expect(await refusalOf(closed.guard.canActivate(closed.context))).toEqual([
      403,
      "FEATURE_DISABLED",
      { feature: AMADEUS_TOOLS_FEATURE },
    ]);
    expect(closed.denials.map((denial) => [denial.operationId, denial.code])).toEqual([
      ["consoleFindBookingByRecordLocator", "FEATURE_DISABLED"],
    ]);

    const open = guardHarness({
      tools: toolsOf({ [TENANT]: "stopped" }).tools,
      operationId: "consoleFindBookingByRecordLocator",
    });
    expect(await open.guard.canActivate(open.context)).toBe(true);
    expect(open.denials).toEqual([]);
  });
});
