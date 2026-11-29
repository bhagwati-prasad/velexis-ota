// The suppliers routes of the platform admin (platform/docs/api-inventory-admin.md §11, PBE-081; PADR-0020 items 1, 9
// and 10): the list of suppliers with their global state and their Velexis sources, the global switch of a supplier in
// one environment, and the stop of one Velexis source. Every operation is `x-scope: platform_admin`, so AdminAuthGuard
// checks the admin token and re-reads the account first; the reasons of the two writes (`x-reason-required`) were
// trimmed and checked by the validation interceptor. Thin: each handler binds its operation, reads the validated
// request and makes one call of SupplierConnectionsModule's SupplierSwitchesService, which owns the transactions, the
// audit rows and the invalidations.
import { Controller, Get, HttpCode, Post } from "@nestjs/common";
import type { AccessTokenClaims } from "../auth/token.service";
import { AccessToken } from "../common/auth/decorators";
import { OpenApiOperation, Validated } from "../common/http/openapi-operation.decorator";
import type { RegistryEnvironment } from "../supplier-connections/supplier-registry.repository";
import {
  SupplierSwitchesService,
  type AdminSupplier,
  type AdminSupplierList,
  type AdminSupplierSource,
  type SetSupplierStateRequest,
  type SetSupplySourceStopRequest,
} from "../supplier-connections/supplier-switches.service";

type RequestParameters = Readonly<Record<string, unknown>>;

@Controller("v1/admin")
export class AdminSuppliersController {
  constructor(private readonly switches: SupplierSwitchesService) {}

  @Get("suppliers")
  @OpenApiOperation("adminListSuppliers")
  adminListSuppliers(): Promise<AdminSupplierList> {
    return this.switches.list();
  }

  @Post("suppliers/:supplierId/environments/:environment/state")
  @HttpCode(200)
  @OpenApiOperation("adminSetSupplierState")
  adminSetSupplierState(
    @AccessToken() token: AccessTokenClaims,
    @Validated("path") path: RequestParameters,
    @Validated("body") body: SetSupplierStateRequest,
  ): Promise<AdminSupplier> {
    return this.switches.setState(
      token.sub,
      path["supplierId"] as string,
      path["environment"] as RegistryEnvironment,
      { salesEnabled: body.salesEnabled, reason: body.reason },
    );
  }

  @Post("supply-sources/:supplySourceId/stop")
  @HttpCode(200)
  @OpenApiOperation("adminSetSupplySourceStop")
  adminSetSupplySourceStop(
    @AccessToken() token: AccessTokenClaims,
    @Validated("path") path: RequestParameters,
    @Validated("body") body: SetSupplySourceStopRequest,
  ): Promise<AdminSupplierSource> {
    return this.switches.setSourceStop(token.sub, path["supplySourceId"] as string, {
      stopped: body.stopped,
      reason: body.reason,
    });
  }
}
