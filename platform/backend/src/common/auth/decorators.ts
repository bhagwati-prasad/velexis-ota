// What the auth guards know about a handler (platform/docs/architecture.md §3, steps 5, 7 and 8), and the decorators
// and request helpers around them:
//
// - `OperationPolicies` reads each operation of the platform document once, at start-up: its `x-scope` from the
//   operations index (`@velexis/api-types/operations`), its `x-mfa-step-up`, `x-feature` and `x-also-scopes` from the
//   document. A scope, step-up flag, switch or extra scope it does not know stops the API. `x-also-scopes:
//   [platform_reconciliation]` (PBE-091, platform/backend/openapi/README.md §4) marks the `platform_admin` operations
//   that also serve a holder of the reconciliation role who is no platform admin: adminGetMe, adminStepUp and
//   adminSignOut, the operations such a holder's session needs. The guards ask it for the policy of the handler a request
//   reached (`@OpenApiOperation`), so a route is protected by what its operation says, never by what a controller
//   remembers to add.
// - `@RequireRecentMfa()` and `@Feature("custom_domains")` (architecture §3, PADR-0015 item 2) add a step-up or a
//   switch to a handler or a controller on top of its operation; they never remove one.
// - The auth guards keep the verified access token on the request (`accessTokenOf`, `@AccessToken()`) and the actor in
//   the request context.
//
// A handler without @OpenApiOperation has no policy and no guard acts on it, as the validation interceptor does not
// validate it: the route parity test (test/contract/route-parity.contract.test.ts) fails for any route of the API
// without one, so only test-only controllers have such handlers.
import { createParamDecorator, SetMetadata, type ExecutionContext } from "@nestjs/common";
import { platformOperations, type ApiOperation } from "@velexis/api-types/operations";
import type { AccessTokenClaims } from "../../auth/token.service";
import { isFeature, type Feature as FeatureName } from "../features";
import { boundOperationId } from "../http/openapi-operation.decorator";
import type { PlatformOpenApi } from "../http/openapi-validation.interceptor";

/**
 * The `x-scope` values of the platform document (platform/backend/openapi/README.md §4). `platform_reconciliation`
 * (PBE-091, PADR-0021 item 4): an admin access token of an active account with MFA that holds the reconciliation role,
 * which AdminAuthGuard reads on every request.
 */
export const OPERATION_SCOPES = Object.freeze([
  "public",
  "portal_unverified",
  "portal",
  "platform_admin",
  "platform_reconciliation",
  "internal",
  "webhook",
] as const);
export type OperationScope = (typeof OPERATION_SCOPES)[number];

/** The scopes whose operations need an access token: the portal's two and the admin's two (an admin-audience token). */
export const TOKEN_SCOPES = Object.freeze([
  "portal_unverified",
  "portal",
  "platform_admin",
  "platform_reconciliation",
] as const);
export type TokenScope = (typeof TOKEN_SCOPES)[number];

/** The scopes that an admin-audience token opens: AdminAuthGuard's (PBE-091). */
export const ADMIN_TOKEN_SCOPES = Object.freeze(["platform_admin", "platform_reconciliation"] as const);
export type AdminTokenScope = (typeof ADMIN_TOKEN_SCOPES)[number];

export function isAdminTokenScope(scope: OperationScope | undefined): scope is AdminTokenScope {
  return (ADMIN_TOKEN_SCOPES as readonly (string | undefined)[]).includes(scope);
}

/**
 * The scopes an operation may also serve (`x-also-scopes`), and the scope it must have for that: only a
 * `platform_admin` operation may also serve `platform_reconciliation` (PBE-091). The marking is Proposed (lead), made
 * after the owner's go for wave 74 and named in the wave's report, where the owner may change it. 2026-11-29: accepted
 * with the owner's go for wave 75 ("keep the proposals").
 */
const ALSO_SCOPES: Readonly<Partial<Record<OperationScope, readonly OperationScope[]>>> = Object.freeze({
  platform_admin: Object.freeze(["platform_reconciliation"] as const),
});

export function isTokenScope(scope: OperationScope | undefined): scope is TokenScope {
  return (TOKEN_SCOPES as readonly (string | undefined)[]).includes(scope);
}

/** What the guards enforce for one handler. */
export interface OperationPolicy {
  /** The bound operation; `undefined` for a handler without @OpenApiOperation. */
  readonly operationId: string | undefined;
  /** `x-scope`; `undefined` for a handler without @OpenApiOperation (no auth guard acts). */
  readonly scope: OperationScope | undefined;
  /** `x-mfa-step-up: true` or `@RequireRecentMfa()`: a TOTP verification within 15 minutes. */
  readonly mfaStepUp: boolean;
  /** `x-feature` and `@Feature(…)`: every switch must be on. */
  readonly features: readonly FeatureName[];
  /**
   * `x-also-scopes`: the other scopes whose callers the operation serves too (PBE-091: `platform_reconciliation` on
   * adminGetMe, adminStepUp and adminSignOut); empty for every other operation and for a handler without one.
   */
  readonly alsoScopes: readonly OperationScope[];
}

/** The metadata key of `@RequireRecentMfa()`. */
export const RECENT_MFA_METADATA = "velexis:require-recent-mfa";
/** The metadata key of `@Feature(…)`. */
export const FEATURE_METADATA = "velexis:feature";

/**
 * The handler (or every handler of the controller) needs a TOTP step-up within the last 15 minutes (RecentMfaGuard),
 * as if its operation had `x-mfa-step-up: true`. It needs a portal or admin token, so put it only on handlers whose
 * scope has one.
 */
export function RequireRecentMfa(): MethodDecorator & ClassDecorator {
  return SetMetadata(RECENT_MFA_METADATA, true);
}

/** The handler (or every handler of the controller) needs the milestone switch on (FeatureGuard, PADR-0015). */
export function Feature(feature: FeatureName): MethodDecorator & ClassDecorator {
  if (!isFeature(feature)) {
    throw new TypeError("@Feature(): not a switch of PADR-0015");
  }
  return SetMetadata(FEATURE_METADATA, feature);
}

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The operation object of the document at `paths[path][method]`. */
function operationObject(api: PlatformOpenApi, path: string, method: string): JsonObject {
  const paths = api.document["paths"];
  const item = isObject(paths) ? paths[path] : undefined;
  const operation = isObject(item) ? item[method] : undefined;
  return isObject(operation) ? operation : {};
}

/** A policy before the decorators of a handler are added. */
type OperationEntry = Pick<OperationPolicy, "scope" | "mfaStepUp" | "features">;

const NO_OPERATION: OperationEntry = Object.freeze({ scope: undefined, mfaStepUp: false, features: [] });
const NO_SCOPES: readonly OperationScope[] = Object.freeze([]);

/**
 * The policy of every operation of the platform document. Built once per application (CommonModule provides it from
 * the PlatformOpenApi of the process); `index` is the operations index, replaceable in unit tests together with a
 * small document.
 */
export class OperationPolicies {
  private readonly byId = new Map<string, OperationEntry>();
  private readonly alsoById = new Map<string, readonly OperationScope[]>();
  private readonly byHandler = new WeakMap<object, OperationPolicy>();

  constructor(api: PlatformOpenApi, index: readonly ApiOperation[] = platformOperations) {
    const scopes = new Map(index.map((operation) => [operation.operationId, operation.scope]));
    for (const { operationId, method, path } of api.operations()) {
      const scope = scopes.get(operationId);
      if (!(OPERATION_SCOPES as readonly unknown[]).includes(scope)) {
        throw new Error(
          `${operationId}: the operations index gives no x-scope of ${OPERATION_SCOPES.join(", ")} (run pnpm contracts:generate)`,
        );
      }
      const operation = operationObject(api, path, method);
      const stepUp = operation["x-mfa-step-up"];
      const feature = operation["x-feature"];
      if (stepUp !== undefined && typeof stepUp !== "boolean") {
        throw new Error(`${operationId}: x-mfa-step-up must be true or false`);
      }
      if (stepUp === true && !isTokenScope(scope as OperationScope)) {
        throw new Error(
          `${operationId}: x-mfa-step-up needs a portal or platform_admin scope, or platform_reconciliation`,
        );
      }
      if (feature !== undefined && !isFeature(feature)) {
        throw new Error(`${operationId}: x-feature is not a switch of PADR-0015`);
      }
      const also = alsoScopesOf(operationId, scope as OperationScope, operation["x-also-scopes"]);
      if (also.length > 0) {
        this.alsoById.set(operationId, also);
      }
      this.byId.set(
        operationId,
        Object.freeze({
          scope: scope as OperationScope,
          mfaStepUp: stepUp === true,
          features: Object.freeze(feature === undefined ? [] : [feature]),
        }),
      );
    }
  }

  /** The policy of an operation of the document, without decorators; `undefined` when the document lacks it. */
  forOperation(operationId: string): OperationEntry | undefined {
    return this.byId.get(operationId);
  }

  /** The `x-also-scopes` of an operation of the document; empty when it has none (or the document lacks it). */
  alsoScopesOf(operationId: string): readonly OperationScope[] {
    return this.alsoById.get(operationId) ?? NO_SCOPES;
  }

  /**
   * The policy of the handler a request reached: its operation's, plus `@RequireRecentMfa()` and `@Feature(…)` on the
   * handler or its controller. A handler bound to an operation the document lacks throws (the validation
   * interceptor already refuses to start with one).
   */
  forContext(context: ExecutionContext): OperationPolicy {
    const handler = context.getHandler();
    let policy = this.byHandler.get(handler);
    if (policy === undefined) {
      policy = this.compose(handler, context.getClass());
      this.byHandler.set(handler, policy);
    }
    return policy;
  }

  private compose(handler: object, controller: object): OperationPolicy {
    const operationId = boundOperationId(handler);
    const entry = operationId === undefined ? NO_OPERATION : this.byId.get(operationId);
    if (entry === undefined) {
      throw new Error(
        `@OpenApiOperation("${operationId ?? ""}"): the platform document has no such operation`,
      );
    }
    const decorated = (key: string): unknown[] =>
      [handler, controller].map((target): unknown => Reflect.getMetadata(key, target));
    const features = new Set<FeatureName>(entry.features);
    for (const feature of decorated(FEATURE_METADATA)) {
      if (isFeature(feature)) {
        features.add(feature);
      }
    }
    return Object.freeze({
      operationId,
      scope: entry.scope,
      mfaStepUp: entry.mfaStepUp || decorated(RECENT_MFA_METADATA).includes(true),
      features: Object.freeze([...features]),
      alsoScopes: operationId === undefined ? NO_SCOPES : this.alsoScopesOf(operationId),
    });
  }
}

/**
 * The `x-also-scopes` of `operationId` (scope `scope`): absent for none, otherwise a list of distinct scopes that
 * ALSO_SCOPES allows for the operation's own scope. Anything else stops the API, as an unknown scope does.
 */
function alsoScopesOf(operationId: string, scope: OperationScope, value: unknown): readonly OperationScope[] {
  if (value === undefined) {
    return NO_SCOPES;
  }
  const allowed = ALSO_SCOPES[scope] ?? NO_SCOPES;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    new Set(value).size !== value.length ||
    !value.every((each) => (allowed as readonly unknown[]).includes(each))
  ) {
    throw new Error(
      `${operationId}: x-also-scopes must list distinct scopes that a ${scope} operation may also serve (${allowed.join(", ") || "none"})`,
    );
  }
  return Object.freeze([...(value as OperationScope[])]);
}

/** Where the auth guards keep the verified access token on the request. */
const ACCESS_TOKEN = Symbol("velexis:access-token");

/** Keeps the verified claims on the request (PortalAuthGuard, AdminAuthGuard). */
export function setAccessToken(request: object, claims: AccessTokenClaims): void {
  Reflect.set(request, ACCESS_TOKEN, claims);
}

/** The verified access token of the request; `undefined` before an auth guard verified one (or for `public`). */
export function accessTokenOf(request: object): AccessTokenClaims | undefined {
  const claims: unknown = Reflect.get(request, ACCESS_TOKEN);
  return claims === undefined ? undefined : (claims as AccessTokenClaims);
}

/**
 * The verified access token of a `portal_unverified`, `portal`, `platform_admin` or `platform_reconciliation` handler:
 * `@AccessToken() token: AccessTokenClaims` (`token.sub` is the account). Throws on a handler that has none.
 */
export const AccessToken = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AccessTokenClaims => {
    const claims = accessTokenOf(context.switchToHttp().getRequest<object>());
    if (claims === undefined) {
      throw new Error(
        "@AccessToken(): no auth guard verified a token for this handler (is its x-scope public?)",
      );
    }
    return claims;
  },
);
