// The console label of supply ids, added to an answer after its handler (OBE-148; supply-label.ts).
//
// The shopping controllers (flight searches, offers, upsells, priced offers) and the console's booking and customer
// controllers use it (`@UseInterceptors`). In console scope it walks the handler's answer, reads the source of each
// distinct supply id once through `PlatformCache` (60 s, Redis first) and adds `supplyLabel` beside each `supplyId` it
// can tell; in customer scope the answer is left as it is, so no customer answer carries a label. It runs after the
// handler's tenant transaction has ended, so a platform read never waits for a second pool connection while a tenant
// connection is held. A platform that cannot be read answers `503 SERVICE_UNAVAILABLE`, as every other platform read
// of a console call does. It is created by the controller's own module from its decorator, so no module lists it and
// supply.module.ts does not change. Proposed (lead), made after the owner's go for wave 79 and named in the wave's
// report, where the owner may change it: the interceptor, its name and the controllers that use it. 2026-12-02:
// accepted with the owner's go for wave 80.
import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from "@nestjs/common";
import { mergeMap, type Observable } from "rxjs";
import { RequestContext } from "../../common/http/request-context";
import { PlatformCache } from "../../tenancy/platform-cache";
import { TenantContext } from "../../tenancy/tenant-context";
import { labelSupplyIds } from "./supply-label";

@Injectable()
export class SupplyLabelInterceptor implements NestInterceptor {
  constructor(
    private readonly requestContext: RequestContext,
    private readonly tenants: TenantContext,
    private readonly platform: PlatformCache,
  ) {}

  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next
      .handle()
      .pipe(
        mergeMap(async (answer: unknown) =>
          this.requestContext.isConsoleScope()
            ? await labelSupplyIds(this.platform, this.tenants.require(), answer)
            : answer,
        ),
      );
  }
}
