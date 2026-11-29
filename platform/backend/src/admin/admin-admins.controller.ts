// Platform admins in the platform admin (PBE-032; platform/docs/api-inventory-admin.md §7, flows/platform-admin-
// operations.md §H, PADR-0006 "Access" items 4 to 6, scope PF-86): list, grant and revoke under `/v1/admin/admins`,
// and (PBE-091, PADR-0021 items 2 and 4) grant and revoke the reconciliation role under
// `/v1/admin/reconciliation-role`. Every operation is `x-scope: platform_admin` (AdminAuthGuard, which answers a
// role holder who is no platform admin `403 FORBIDDEN` here); the grants and the revocations need a TOTP step-up
// (`x-mfa-step-up`, RecentMfaGuard), and the grants and the role's revoke a `reason` (the validation interceptor).
// Thin: each handler binds its operation, reads the validated request and makes one AdminAccountsService call.
import { Controller, Delete, Get, HttpCode, Post } from "@nestjs/common";
import type { AccessTokenClaims } from "../auth/token.service";
import { AccessToken } from "../common/auth/decorators";
import { OpenApiOperation, Validated } from "../common/http/openapi-operation.decorator";
import {
  AdminAccountsService,
  type AdminReasonRequest,
  type GrantAdminRequest,
  type GrantReconciliationRoleRequest,
  type PlatformAdmin,
  type PlatformAdminList,
} from "./admin-accounts.service";

type RequestParameters = Readonly<Record<string, unknown>>;

@Controller("v1/admin")
export class AdminAdminsController {
  constructor(private readonly accounts: AdminAccountsService) {}

  @Get("admins")
  @OpenApiOperation("adminListAdmins")
  adminListAdmins(): Promise<PlatformAdminList> {
    return this.accounts.listAdmins();
  }

  @Post("admins")
  @HttpCode(201)
  @OpenApiOperation("adminGrantAdmin")
  adminGrantAdmin(
    @AccessToken() token: AccessTokenClaims,
    @Validated("body") body: GrantAdminRequest,
  ): Promise<PlatformAdmin> {
    return this.accounts.grantAdmin(token, body);
  }

  /** `204`; the optional `reason` of the query goes into the audit row. */
  @Delete("admins/:accountId")
  @HttpCode(204)
  @OpenApiOperation("adminRevokeAdmin")
  adminRevokeAdmin(
    @AccessToken() token: AccessTokenClaims,
    @Validated("path") path: RequestParameters,
    @Validated("query") query: RequestParameters,
  ): Promise<void> {
    return this.accounts.revokeAdmin(
      token,
      path["accountId"] as string,
      query["reason"] as string | undefined,
    );
  }

  @Post("reconciliation-role")
  @HttpCode(201)
  @OpenApiOperation("adminGrantReconciliationRole")
  adminGrantReconciliationRole(
    @AccessToken() token: AccessTokenClaims,
    @Validated("body") body: GrantReconciliationRoleRequest,
  ): Promise<PlatformAdmin> {
    return this.accounts.grantReconciliationRole(token, body);
  }

  /** `204`; the required `reason` of the body goes into the audit row. */
  @Post("reconciliation-role/:accountId/revoke")
  @HttpCode(204)
  @OpenApiOperation("adminRevokeReconciliationRole")
  adminRevokeReconciliationRole(
    @AccessToken() token: AccessTokenClaims,
    @Validated("path") path: RequestParameters,
    @Validated("body") body: AdminReasonRequest,
  ): Promise<void> {
    return this.accounts.revokeReconciliationRole(token, path["accountId"] as string, body);
  }
}
