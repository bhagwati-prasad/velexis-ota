// AdminModule (platform/docs/architecture.md §2.1, layer 4): the thin controllers of the platform admin's API over the
// services of the modules below it (PADR-0006). It owns no table. Every route is `x-scope: platform_admin`
// (AdminAuthGuard), except the admin's sign-in steps, and every change is audited by the service it calls, with
// `actor_type = 'platform_admin'`.
//
// - AdminAuthController and AdminAuthService: the admin's sign-in with mandatory MFA, its own refresh families
//   (`audience = 'platform_admin'`, 12 hours), the step-up, sign-out and adminGetMe (PBE-028). They build on
//   AuthModule (the password step, the challenges, the accounts and the session rows), AccountsModule's MfaService
//   (global: the code checks) and AuditModule.
// - AdminAmadeusController: the Velexis Amadeus accounts and the office pool (SupplierConnectionsModule, PBE-020).
// - AdminSupplyController: the rotation and the look-up of supply ids (SupplierConnectionsModule's SupplyIdsService,
//   PBE-080).
// - AdminSupplyRulesController: Velexis's supply rules (list, create, change, switch) over SupplyRulesModule's
//   SupplyRulesService (PBE-089), imported as SupplierConnectionsModule is, so app.module.ts stays unchanged.
// - AdminSuppliersController: the suppliers with their global state and their Velexis sources, the global switch of a
//   supplier and the stop of a Velexis source (SupplierConnectionsModule's SupplierSwitchesService, PBE-081).
// - AdminAccountsController, AdminAdminsController and AdminAccountsService: account support (search, detail,
//   disable, enable, unlock, MFA reset) and the platform admins (list, grant, revoke) (PBE-032), over AuthModule's
//   accounts and sessions, AccountsModule's recovery codes, NotificationsModule's outbox (the `auth.mfa_changed`
//   e-mail) and AuditModule.
// - AdminAuditController: the audit search and the CSV export (AuditModule.forApi()'s AuditQueryService, PBE-032).
// - AdminDashboardController and AdminDashboardService: the dashboard counters (PBE-029), with the read-only counts of
//   AdminDashboardRepository, the office pool of SupplierConnectionsModule's AmadeusAccountsRepository and the failed
//   counts of the platform queues (QueuesModule).
// - AdminTenantsController and AdminTenantsService: the OTA search, the control-plane view of one OTA and the edit of
//   its notes and legal name (PBE-029), over the exported repositories of TenantsModule, the global MembershipsModule
//   (members and invitations), BillingModule (the subscription), SupplierConnectionsModule and PaymentConnectionsModule
//   (the connections), CredentialSubmissionsModule (the `pendingSubmission` of each connection, FIX-W39-PLATFORM),
//   DomainsModule, ProvisioningModule's jobs repository and AuditModule (the audit rows); and the lifecycle actions
//   (suspend, resume, migrate, connection status; PBE-030) over ProvisioningModule's exported SuspensionService and
//   MigrateService.
// - AdminJobsController and AdminJobsService: the tenant jobs (list, detail, retry, cancel) over ProvisioningModule's
//   repository and dispatcher and TenantsModule's repository, and the queues of both backends through QueueInspector
//   (BullMQ read-only on RedisModule's command client, but for the retry of a failed platform job) (PBE-031).
//   ProvisioningModule comes in as `ProvisioningModule.forApi()`, the very object AppModule imports, so the API has
//   one ProvisioningModule instance and exactly one ProvisioningDispatcher; its static part exports the jobs
//   repository the tenant detail reads too.
// - AdminBillingController: the plans (BillingModule's PlansService) and the subscriptions (PBE-033). The
//   subscriptions' SubscriptionsService (`billing/subscriptions.service.ts`) is provided here, not by BillingModule:
//   its manual edit also moves the tenant's plan through TenantsModule's repository, and BillingModule may not import
//   TenantsModule, a module of its own layer (architecture §2.2). M5 (PBE-048): the price comparison runs in
//   PlansService; the resync of a Stripe subscription runs billing sync's update path, SubscriptionChangedHandler of
//   BillingSyncModule (layer 3), provided here on its own with what it needs (the Stripe client, the subscription lock,
//   the price-to-plan map, the status rules over ProvisioningModule's SuspensionService, the Customers' repository), as
//   BillingSyncModule.forWorker() provides it to the worker; the Stripe webhook inbox (list and reprocessing) is
//   AdminStripeEventsService over the inbox's StripeEventsRepository (BillingSyncModule exports the one of its receiver)
//   and the `platform-stripe-events` queue.
// - AdminPayoutsController: the payout accounts (masked view, reveal with a reason and a step-up, review) over
//   SettlementsModule's PayoutAccountsService (PBE-058).
// - AdminSettlementsController: the settlement statements: the generation of a month's drafts over SettlementsModule's
//   SettlementJobs (PBE-059) and the review workflow over its SettlementReviewService (PBE-060).
// - AdminDomainsController: every OTA's storefront hosts (list, re-check now, removal of an abusive custom domain with
//   a reason) over DomainsModule's AdminDomainsService (PBE-051). DomainsModule comes in as `DomainsModule.forApi()`,
//   the very object AppModule imports, so the API has one instance of it (one DomainJobs producer, one TlsAskService);
//   it also exports the repository the tenant detail reads.
//
// Later tasks add the other areas of platform/docs/api-inventory-admin.md, one controller per area. The admin
// bootstrap commands of dist/cli.js (`admin:grant`, `admin:reset-mfa`, admin-cli.commands.ts) run outside this module,
// in an application context of their own.
import { Module } from "@nestjs/common";
import { AccountsModule } from "../accounts/accounts.module";
import { AuditModule } from "../audit/audit.module";
import { AuthModule } from "../auth/auth.module";
import { BillingCustomersRepository } from "../billing/billing-customers.repository";
import { BillingModule } from "../billing/billing.module";
import { SubscriptionsService } from "../billing/subscriptions.service";
import { BillingSyncModule } from "../billing/sync/billing-sync.module";
import { SubscriptionChangedHandler } from "../billing/sync/handlers/subscription-changed.handler";
import { PriceToPlan } from "../billing/sync/price-to-plan";
import { BillingStatusRules } from "../billing/sync/status-rules";
import { SubscriptionSyncLock } from "../billing/sync/subscription-lock";
import { CredentialSubmissionsModule } from "../common/credentials/credential-submissions.module";
import { QueuesModule } from "../common/queues/queues.module";
import { stripeClientProvider } from "../common/stripe/stripe.client";
import { DomainsModule } from "../domains/domains.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { PaymentConnectionsModule } from "../payment-connections/payment-connections.module";
import { ProvisioningModule } from "../provisioning/provisioning.module";
import { SettlementsModule } from "../settlements/settlements.module";
import { SupplierConnectionsModule } from "../supplier-connections/supplier-connections.module";
import { SupplyRulesModule } from "../supply-rules/supply-rules.module";
import { TenantsModule } from "../tenants/tenants.module";
import { AdminAccountsController } from "./admin-accounts.controller";
import { AdminAccountsService } from "./admin-accounts.service";
import { AdminAdminsController } from "./admin-admins.controller";
import { AdminAmadeusController } from "./admin-amadeus.controller";
import { AdminAuditController } from "./admin-audit.controller";
import { AdminAuthController } from "./admin-auth.controller";
import { AdminAuthService } from "./admin-auth.service";
import { AdminBillingController } from "./admin-billing.controller";
import { AdminDashboardController } from "./admin-dashboard.controller";
import { AdminDashboardRepository } from "./admin-dashboard.repository";
import { AdminDashboardService } from "./admin-dashboard.service";
import { AdminDomainsController } from "./admin-domains.controller";
import { AdminJobsController } from "./admin-jobs.controller";
import { AdminJobsService } from "./admin-jobs.service";
import { AdminPayoutsController } from "./admin-payouts.controller";
import { AdminSettlementsController } from "./admin-settlements.controller";
import { AdminSupplyRulesController } from "./admin-supply-rules.controller";
import { AdminSupplyController } from "./admin-supply.controller";
import { AdminStripeEventsService } from "./admin-stripe-events.service";
import { AdminSuppliersController } from "./admin-suppliers.controller";
import { AdminTenantsController } from "./admin-tenants.controller";
import { AdminTenantsService } from "./admin-tenants.service";
import { QueueInspector } from "./queue-inspector";

@Module({
  imports: [
    AuthModule,
    AccountsModule,
    AuditModule.forApi(),
    NotificationsModule,
    QueuesModule,
    SupplierConnectionsModule.forApi(),
    SupplyRulesModule,
    // The very object AppModule imports (`forApi()` returns one object), so Nest builds the module once.
    ProvisioningModule.forApi(),
    TenantsModule,
    BillingModule,
    // The static module AppModule imports too: one instance, whose inbox repository it exports.
    BillingSyncModule,
    // The very object AppModule imports (`forApi()` returns one object), so Nest builds the module once.
    DomainsModule.forApi(),
    PaymentConnectionsModule,
    CredentialSubmissionsModule,
    SettlementsModule,
  ],
  controllers: [
    AdminAuthController,
    AdminAmadeusController,
    AdminSupplyController,
    AdminSuppliersController,
    AdminSupplyRulesController,
    AdminAccountsController,
    AdminAdminsController,
    AdminAuditController,
    AdminDashboardController,
    AdminTenantsController,
    AdminJobsController,
    AdminBillingController,
    AdminPayoutsController,
    AdminSettlementsController,
    AdminDomainsController,
  ],
  providers: [
    AdminAuthService,
    AdminAccountsService,
    AdminDashboardRepository,
    AdminDashboardService,
    AdminTenantsService,
    AdminJobsService,
    QueueInspector,
    SubscriptionsService,
    AdminStripeEventsService,
    stripeClientProvider,
    BillingCustomersRepository,
    PriceToPlan,
    BillingStatusRules,
    SubscriptionSyncLock,
    SubscriptionChangedHandler,
  ],
})
export class AdminModule {}
