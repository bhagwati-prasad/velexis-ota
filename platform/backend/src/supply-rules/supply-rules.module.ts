// SupplyRulesModule (platform/docs/architecture.md §2.1; PBE-089): Velexis's supply rules, the tables of migration
// 0010 (`supply_rules`, `supply_rule_versions`, `supply_rule_sources`, `supply_rule_tenants`) and the use cases of the
// platform admin's four operations, with their audit rows and the `supply_rule` invalidation. It reads the supply
// registry's sources and ids and the OTAs read-only, for its checks and answers. AdminModule imports it, as it imports
// SupplierConnectionsModule, and its thin controller (admin/admin-supply-rules.controller.ts) calls the service; the
// OTA backend reads the table through PBE-088's grant and reader.
import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module";
import { SupplyRulesRepository } from "./supply-rules.repository";
import { SupplyRulesService } from "./supply-rules.service";

@Module({
  imports: [AuditModule],
  providers: [SupplyRulesRepository, SupplyRulesService],
  exports: [SupplyRulesService],
})
export class SupplyRulesModule {}
