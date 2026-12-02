// The support context (OBE-196; ota/docs/architecture.md §2.1): the support interface that the platform admin's server
// calls for the reconciliation role of Velexis staff (PADR-0021 items 2, 4 and 5). Since OBE-196: redeemSupportHandoff
// (support.controller.ts, support.service.ts) and the store of handoffs and support tokens (support-sessions.ts), which
// the support reads of OBE-197 check every call with. Redis (RedisModule) and the console audit (ConsoleModule's
// StaffActionsWriter) are global; the tenant transaction comes from TenancyModule.
//
// Since OBE-197, the support reads (support-reads.service.ts): their repository and the two console repositories they
// read (the call log's `bookingPage`, the queue snapshots), provided here as the console provides them for itself (they
// hold no state); the engine's Read order through SupplyEngineModule (as BookingsModule and ConsoleModule import it);
// and the tools class's `tenantOffices`, which the global ConsoleModule re-exports with SupplyModule (OBE-138). The API
// graph only: the worker has no support interface. Proposed (lead), made after the owner's go for wave 78 and named in
// the wave's report, where the owner may change it: this wiring. 2026-12-02: accepted with the owner's go for wave 79.
import { Module } from "@nestjs/common";
import { QueueSnapshotsRepository } from "../console/queue-snapshots.repository";
import { SupplierLogRepository } from "../console/supplier-log.repository";
import { SupplyEngineModule } from "../supply/engine/supply-engine.module";
import { TenancyModule } from "../tenancy/tenancy.module";
import { SupportController } from "./support.controller";
import { SupportService } from "./support.service";
import { SupportReadsRepository } from "./support-reads.repository";
import { SupportReadsService } from "./support-reads.service";
import { SupportSessions } from "./support-sessions";

@Module({
  imports: [TenancyModule.forApi(), SupplyEngineModule],
  controllers: [SupportController],
  providers: [
    SupportService,
    SupportSessions,
    SupportReadsService,
    SupportReadsRepository,
    SupplierLogRepository,
    QueueSnapshotsRepository,
  ],
  exports: [SupportSessions],
})
export class SupportModule {}
