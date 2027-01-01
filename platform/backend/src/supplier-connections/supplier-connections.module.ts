// SupplierConnectionsModule (platform/docs/architecture.md §2.1, layer 1; ADR-0012, PADR-0012): owns
// `amadeus_accounts`, `amadeus_offices` and `supplier_connections`. The static module holds what every process shares:
// the three repositories, exported for the modules of a higher layer (ProvisioningModule assigns a test office and
// creates the `velexis` connection of a new OTA, PBE-022).
//
// - `SupplierConnectionsModule.forApi()` (AdminModule) adds the platform admin's use cases, exported for its
//   controllers: the Velexis Amadeus accounts (AmadeusAccountsService) and the office pool (AmadeusOfficesService)
//   (PBE-020). They queue the verification job on `platform-connections` (QueuesModule). It also carries the portal's
//   Amadeus connection routes (ConnectionsController: `listAmadeusConnections`, PBE-027, and the submission of own
//   credentials `submitAmadeusCredentials`, PBE-053, over AmadeusCredentialsService, which submits through
//   CredentialSubmissionsService of CredentialSubmissionsModule; the settings update `updateAmadeusConnection`,
//   PBE-040, over ConnectionsService). ConnectionsService is exported too, for the staff settings of a Velexis
//   connection on AdminTenantsController (`adminUpdateAmadeusConnection`, PBE-105).
// - Since PBE-082 it also holds the per-tenant supply switch and the OTA's daily limit (TenantSupplyService over
//   TenantSupplyRepository), exported for AdminTenantsController (`adminSetSupplySourceState`,
//   `adminSetSupplyDailyLimit`) and AdminTenantsService (the sources of `adminGetTenant`). TenantSupplyRepository
//   writes one column of `tenants`, the daily limit (`supply_daily_limit_minor`, migration 0009).
// - Since PBE-054 it also holds the live office (LiveOfficeService): the portal's `requestLiveAmadeus` on
//   ConnectionsController, and the `amadeus.live_ready` e-mail that AmadeusOfficesService queues when it assigns a live
//   office (NotificationsModule's OutboxService, as the ops alerts of the request).
// - Since PBE-081 the static module also holds the supplier registry's reads and writes (SupplierRegistryRepository) and
//   the one stop function of a Velexis supply source (SupplySourceStops), exported for every process: the platform
//   admin's stop (`adminSetSupplySourceStop`), the wallet watch of the worker (PBE-087) and the consumer of a balance
//   refusal in ProvisioningModule (X-066) set and lift a stop through it, with its audit row and `supply_source`
//   invalidation. `forApi()` adds SupplierSwitchesService, exported for AdminSuppliersController: the list of the
//   suppliers, the global switch of a supplier in one environment (`adminSetSupplierState`) and the staff stop.
// - Since PBE-085 `forApi()` also carries the portal's Suppliers page (SuppliersPageController, `getSuppliersPage`,
//   over SuppliersPageService, which reads the supplier registry through SupplierRegistryRepository and the rule of
//   supply-selling.ts); it writes nothing and is not exported.
// - `SupplierConnectionsModule.forWorker()` (WorkerModule) adds the worker's side: the Amadeus token check
//   (AmadeusOAuthGateway), the one processor of `platform-connections` (VerificationProcessor, which runs
//   `credentials.verify` with CredentialsVerifyProcessor of `CredentialSubmissionsModule.forWorker()`, PBE-052), the
//   verifier of the OTA's own Amadeus credentials (AmadeusCredentialsVerifier, PBE-053), which registers itself for
//   `amadeus` in that module's one registry, and the `amadeus.pool_level` handler of the `platform-maintenance`
//   processor (PoolLevelScheduler), in a module of its own, so the worker gets none of the admin's services. Since
//   PBE-083 it also holds the PKFare balance read (PkfareBalanceGateway, one WalletBalance request), for the worker's
//   verification of a Velexis PKFare account (PBE-084) and wallet watch (PBE-087), which are to call it.
//
// It uses the global CommonModule (Clock, IdGenerator, PLATFORM_DB, EnvelopeService; AccountAuthStates in the API),
// RedisModule (InvalidationPublisher), AuditModule and NotificationsModule (the ops alert of the pool level; in the API
// the live office's e-mails, PBE-054).
import { Module, type DynamicModule } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module";
import { SupplyIdGenerator } from "../common/ids";
import { CredentialSubmissionsModule } from "../common/credentials/credential-submissions.module";
import { QueuesModule } from "../common/queues/queues.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { AmadeusAccountsRepository } from "./amadeus-accounts.repository";
import { AmadeusAccountsService } from "./amadeus-accounts.service";
import { AmadeusCredentialsService } from "./amadeus-credentials.service";
import { AmadeusCredentialsVerifier } from "./amadeus-credentials.verifier";
import { AmadeusOAuthGateway } from "./amadeus-oauth.gateway";
import { AmadeusOfficesRepository } from "./amadeus-offices.repository";
import { AmadeusOfficesService } from "./amadeus-offices.service";
import { ConnectionsController, SuppliersPageController } from "./connections.controller";
import { ConnectionsService } from "./connections.service";
import { LiveOfficeService } from "./live-office.service";
import { PkfareBalanceGateway } from "./pkfare-balance.gateway";
import { PoolLevelScheduler } from "./pool-level.scheduler";
import { SupplierConnectionsRepository } from "./supplier-connections.repository";
import { SupplierRegistryRepository } from "./supplier-registry.repository";
import { SuppliersPageService } from "./suppliers-page.service";
import { SupplierSwitchesService } from "./supplier-switches.service";
import { SupplyIdsService } from "./supply-ids.service";
import { SupplySourceStops } from "./supply-source-stops";
import { SupplySourcesRepository } from "./supply-sources.repository";
import { SupplySources } from "./supply-sources.service";
import { TenantSupplyRepository } from "./tenant-supply.repository";
import { TenantSupplyService } from "./tenant-supply.service";
import { VerificationProcessor } from "./verification.processor";

/**
 * The repositories of the module's tables, with the supply registry's sources and ids (PBE-080), SupplySources, the
 * one writer of a new source and its supply ids, which the API and the worker share, and the per-tenant reads and
 * writes of the supply registry with the OTA's daily limit (TenantSupplyRepository, PBE-082).
 */
const REPOSITORIES = [
  AmadeusAccountsRepository,
  AmadeusOfficesRepository,
  SupplierConnectionsRepository,
  SupplySourcesRepository,
  SupplyIdGenerator,
  SupplySources,
  TenantSupplyRepository,
];

/**
 * The worker's part of SupplierConnectionsModule (`SupplierConnectionsModule.forWorker()`): the verification
 * processor of `platform-connections`, the token check it calls, the `amadeus` credential verifier, the
 * `amadeus.pool_level` handler and the PKFare balance read (PkfareBalanceGateway, PBE-083), which the worker's PKFare
 * verification (PBE-084) and wallet watch (PBE-087) are to call.
 */
@Module({
  imports: [AuditModule, NotificationsModule, QueuesModule, CredentialSubmissionsModule.forWorker()],
  providers: [
    ...REPOSITORIES,
    AmadeusOAuthGateway,
    PkfareBalanceGateway,
    VerificationProcessor,
    AmadeusCredentialsVerifier,
    PoolLevelScheduler,
  ],
})
export class SupplierConnectionsWorkerModule {}

/** What every process shares beside the repositories: the supplier registry and the one stop function (PBE-081). */
const SHARED = [SupplierRegistryRepository, SupplySourceStops];

@Module({
  imports: [AuditModule],
  providers: [...REPOSITORIES, ...SHARED],
  exports: [...REPOSITORIES, ...SHARED],
})
export class SupplierConnectionsModule {
  /** The module with the platform admin's Amadeus use cases and the portal's connection routes, for AdminModule. */
  static forApi(): DynamicModule {
    return {
      module: SupplierConnectionsModule,
      imports: [AuditModule, NotificationsModule, QueuesModule, CredentialSubmissionsModule],
      controllers: [ConnectionsController, SuppliersPageController],
      providers: [
        AmadeusAccountsService,
        AmadeusOfficesService,
        ConnectionsService,
        AmadeusCredentialsService,
        LiveOfficeService,
        SupplyIdsService,
        TenantSupplyService,
        SupplierSwitchesService,
        SuppliersPageService,
      ],
      exports: [
        AmadeusAccountsService,
        AmadeusOfficesService,
        ConnectionsService,
        SupplyIdsService,
        TenantSupplyService,
        SupplierSwitchesService,
      ],
    };
  }

  /** The module with the verification processor and the pool level check, for WorkerModule. */
  static forWorker(): DynamicModule {
    return { module: SupplierConnectionsWorkerModule };
  }
}
