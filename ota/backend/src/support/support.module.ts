// The support context (OBE-196; ota/docs/architecture.md §2.1): the support interface that the platform admin's server
// calls for the reconciliation role of Velexis staff (PADR-0021 items 2, 4 and 5). Since OBE-196: redeemSupportHandoff
// (support.controller.ts, support.service.ts) and the store of handoffs and support tokens (support-sessions.ts), which
// the support reads of OBE-197 check every call with. Redis (RedisModule) and the console audit (ConsoleModule's
// StaffActionsWriter) are global; the tenant transaction comes from TenancyModule.
import { Module } from "@nestjs/common";
import { TenancyModule } from "../tenancy/tenancy.module";
import { SupportController } from "./support.controller";
import { SupportService } from "./support.service";
import { SupportSessions } from "./support-sessions";

@Module({
  imports: [TenancyModule.forApi()],
  controllers: [SupportController],
  providers: [SupportService, SupportSessions],
  exports: [SupportSessions],
})
export class SupportModule {}
