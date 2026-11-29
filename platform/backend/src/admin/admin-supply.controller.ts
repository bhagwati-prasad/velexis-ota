// The supply id routes of the platform admin (platform/docs/api-inventory-admin.md §10, PBE-080): rotate a source's
// supply id (`POST /v1/admin/supply-sources/{supplySourceId}/rotate-supply-id`) and find the source of any
// supply id (`GET /v1/admin/supply-ids/{supplyId}`). Both are `x-scope: platform_admin`, so AdminAuthGuard checks the
// admin token and re-reads the account first. Thin: each handler binds its operation, reads the validated request and
// makes one SupplyIdsService call.
import { Controller, Get, HttpCode, Post } from "@nestjs/common";
import type { AccessTokenClaims } from "../auth/token.service";
import { AccessToken } from "../common/auth/decorators";
import { OpenApiOperation, Validated } from "../common/http/openapi-operation.decorator";
import {
  SupplyIdsService,
  type AdminSupplyIdResolution,
  type AdminSupplySource,
} from "../supplier-connections/supply-ids.service";

type RequestParameters = Readonly<Record<string, unknown>>;

@Controller("v1/admin")
export class AdminSupplyController {
  constructor(private readonly supplyIds: SupplyIdsService) {}

  @Post("supply-sources/:supplySourceId/rotate-supply-id")
  @HttpCode(200)
  @OpenApiOperation("adminRotateSupplyId")
  adminRotateSupplyId(
    @AccessToken() token: AccessTokenClaims,
    @Validated("path") path: RequestParameters,
  ): Promise<AdminSupplySource> {
    return this.supplyIds.rotate(token, path["supplySourceId"] as string);
  }

  @Get("supply-ids/:supplyId")
  @OpenApiOperation("adminResolveSupplyId")
  adminResolveSupplyId(
    @AccessToken() token: AccessTokenClaims,
    @Validated("path") path: RequestParameters,
  ): Promise<AdminSupplyIdResolution> {
    return this.supplyIds.resolve(token, path["supplyId"] as string);
  }
}
