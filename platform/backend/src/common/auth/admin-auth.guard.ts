// AdminAuthGuard (platform/docs/architecture.md §3 step 5 and §3.1, PADR-0006, PADR-0009 item 4, PADR-0021 item 4):
// the guard of every operation whose `x-scope` is `platform_admin` or `platform_reconciliation` (PBE-091). It verifies
// an access token of the audience `platform_admin`, so a portal token never works here, and then re-reads the account
// on every request:
//
// - `platform_admin`: an account that still exists, is `active` and is a platform admin passes, with the actor
//   `platform_admin`. An active account with MFA that holds the reconciliation role (its `platform_staff_roles` row,
//   read now) and is no platform admin passes only an operation marked `x-also-scopes: [platform_reconciliation]`
//   (adminGetMe, adminStepUp and adminSignOut, which its session needs), with the actor `account`; on any other one it
//   answers `403 FORBIDDEN` (`details.reason = platform_admin_required`), not `401`, so the admin keeps the session.
// - `platform_reconciliation`: an active account with MFA that holds the role passes, with the actor `account`, so a
//   role holder's audit rows use the actor type `account` (the lead's ruling S15: `platform_audit_log.actor_type` has
//   no value for the role, and no migration changes its CHECK). A platform admin without the role answers `403
//   FORBIDDEN` (`details.reason = reconciliation_role_required`).
//
// Anything else answers `401 UNAUTHENTICATED`, as a missing token does (`TOKEN_EXPIRED` for an expired one), so a
// revoked admin or role holder loses access at once, not when the token expires. The role row is read on every request
// that needs it and never cached: a revoke acts on the next request (PBE-091 step 5). The refusal reasons
// `platform_admin_required` and `reconciliation_role_required` are Proposed (lead), made after the owner's go for wave
// 74 and named in the wave's report, where the owner may change it. 2026-11-29: accepted with the owner's go for wave
// 75 ("keep the proposals").
//
// `AccountAuthStates` is that read (one indexed query by primary key, no cache), shared with PortalAuthGuard (PBE-067),
// RecentMfaGuard and the services that check an account's state before their transaction; `holdsStaffRole` reads the
// current row of `platform_staff_roles` (the partial unique index `platform_staff_roles_current_uq`, no cache).
import type { IncomingHttpHeaders } from "node:http";
import { Inject, Injectable, type CanActivate, type ExecutionContext } from "@nestjs/common";
import { AppError } from "@velexis/errors";
import { bearerTokenOf, TokenService } from "../../auth/token.service";
import { PLATFORM_DB, type PlatformDb } from "../database";
import { RequestContext } from "../http/request-context";
import { isAdminTokenScope, OperationPolicies, setAccessToken } from "./decorators";

/** The lifecycle states of `platform.accounts.status` (migration 0001). */
export type AccountStatus = "pending_verification" | "active" | "locked" | "disabled" | "deleted";

/** The staff roles of `platform_staff_roles.role` (platform migration 0007, PBE-090): today only the reconciliation role. */
export type StaffRole = "reconciliation";

/** The reconciliation role of PADR-0021 item 2. */
export const RECONCILIATION_ROLE: StaffRole = "reconciliation";

/** What the guards need to know about an account, read fresh on each request. */
export interface AccountAuthState {
  readonly status: AccountStatus;
  readonly isPlatformAdmin: boolean;
  readonly mfaEnabled: boolean;
}

/** Reads the AccountAuthState of an account from `platform.accounts`; replaceable in tests. */
@Injectable()
export class AccountAuthStates {
  constructor(@Inject(PLATFORM_DB) private readonly db: PlatformDb) {}

  /** The state of `accountId`; `undefined` when there is no such account or it was erased (`deleted_at`). */
  async read(accountId: string): Promise<AccountAuthState | undefined> {
    const row = await this.db
      .selectFrom("platform.accounts")
      .select(["status", "is_platform_admin", "mfa_enabled", "deleted_at"])
      .where("id", "=", accountId)
      .executeTakeFirst();
    if (row === undefined || row.deleted_at !== null) {
      return undefined;
    }
    return {
      status: row.status as AccountStatus,
      isPlatformAdmin: row.is_platform_admin,
      mfaEnabled: row.mfa_enabled,
    };
  }

  /**
   * True when `accountId` holds `role` now: a `platform_staff_roles` row of the account and role that is not revoked.
   * Read on every call, never cached (PBE-091), so a revoke that committed is seen by the next request.
   */
  async holdsStaffRole(accountId: string, role: StaffRole): Promise<boolean> {
    const row = await this.db
      .selectFrom("platform.platform_staff_roles")
      .select("id")
      .where("account_id", "=", accountId)
      .where("role", "=", role)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    return row !== undefined;
  }
}

/** True when the account may use the admin surface now: it exists, is active and is a platform admin. */
export function isActivePlatformAdmin(state: AccountAuthState | undefined): boolean {
  return state !== undefined && state.status === "active" && state.isPlatformAdmin;
}

/**
 * True when the account may use a staff role now, given its role row: it exists, is active, has MFA on (every admin
 * sign-in needs a TOTP code, PADR-0006 item 2) and holds the role (PBE-091).
 */
export function mayUseStaffRole(state: AccountAuthState | undefined, holdsRole: boolean): boolean {
  return state !== undefined && state.status === "active" && state.mfaEnabled && holdsRole;
}

function forbidden(
  reason: "platform_admin_required" | "reconciliation_role_required",
): AppError<"FORBIDDEN"> {
  return new AppError("FORBIDDEN", { details: { reason } });
}

@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(
    private readonly policies: OperationPolicies,
    private readonly tokens: TokenService,
    private readonly accounts: AccountAuthStates,
    private readonly context: RequestContext,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") {
      return true;
    }
    const policy = this.policies.forContext(context);
    if (!isAdminTokenScope(policy.scope)) {
      return true;
    }
    const request = context.switchToHttp().getRequest<{ readonly headers: IncomingHttpHeaders }>();
    const claims = await this.tokens.verify(bearerTokenOf(request.headers), "platform_admin");
    const state = await this.accounts.read(claims.sub);
    const admin = isActivePlatformAdmin(state);
    if (policy.scope === "platform_admin" && admin) {
      setAccessToken(request, claims);
      this.context.setActor({ type: "platform_admin", accountId: claims.sub });
      return true;
    }
    // Every other caller needs the role row, read now: never cached, so a revoke acts on the next request.
    const holder =
      state !== undefined &&
      mayUseStaffRole(state, await this.accounts.holdsStaffRole(claims.sub, RECONCILIATION_ROLE));
    if (!holder) {
      if (policy.scope === "platform_reconciliation" && admin) {
        throw forbidden("reconciliation_role_required");
      }
      throw new AppError("UNAUTHENTICATED");
    }
    if (policy.scope === "platform_admin" && !policy.alsoScopes.includes("platform_reconciliation")) {
      throw forbidden("platform_admin_required");
    }
    setAccessToken(request, claims);
    this.context.setActor({ type: "account", accountId: claims.sub });
    return true;
  }
}
