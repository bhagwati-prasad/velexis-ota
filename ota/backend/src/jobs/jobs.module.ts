// The jobs module of the OTA worker (OBE-024; ota/docs/architecture.md §2.1 and §6, OADR-0014): the schedulers of
// schedulers.ts, registered at start-up, the consumer of `ota-maintenance` with the fan-out and the per-tenant job
// runner (fan-out.ts), and the per-tenant handlers of the schedules (`@TenantJob`). Only WorkerModule imports it: the
// API process never runs a processor or a scheduler (README §4).
//
// The handlers that belong to another context are provided here, where the worker runs them, as architecture §2.2's
// `jobs → shopping` arrow says; each later schedule adds its handler the same way (`jobs → bookings`, `jobs →
// notifications`) or, when its module is imported by the worker, provides it there. The runner finds them all among
// the worker's providers. The checkout expiry (OBE-056) is provided here too (`jobs → checkout`): the checkout module
// is the API's only. The retention purge (OBE-056) is this module's own work (`retention.processor.ts`,
// `retention.repository.ts`). The queue poller (OBE-065) is the console's (`jobs → console`): its handler and the
// `queue_snapshots` repository are provided here, with the worker's Amadeus client (AmadeusWorkerModule). The erasure
// of deleted customers (OBE-087) is the account context's (`jobs → account`): the account module is the API's only,
// so its handler, service and repository are provided here (account/erasure.processor.ts, erasure.service.ts). The
// platform repository, the platform cache, the tenant context and `TenantTx` come from `TenancyModule.forWorker()`, the
// queues from QueuesModule, Clock from the global CommonModule; the tenant context needs the worker's request-context
// module (nestjs-cls, worker.module.ts).
//
// 2026-11-30 (OBE-138): the queue poller reads Amadeus through the worker's Amadeus tools class
// (src/supply/tools/amadeus-tool-calls.ts), which `SupplyWorkerModule` provides and exports, so this module imports it.
// It keeps AmadeusWorkerModule, and with it its entry in X-060's list, until OBE-141.
//
// 2026-12-10 (OBE-141, its step 2): this module no longer imports `AmadeusWorkerModule`: the worker's supply module
// (`SupplyWorkerModule`, src/supply/supply.module.ts), which it already imports, is its one way to a supplier, so it
// imports nothing from src/supply/adapters/ and its entry in X-060's list is gone with the list. No provider of this
// module injects the Amadeus client: the queue poller reads through the worker's Amadeus tools class.
import { Module } from "@nestjs/common";
import { DiscoveryModule } from "@nestjs/core";
import { CustomerErasureProcessor } from "../account/erasure.processor";
import { CustomerErasureRepository, CustomerErasureService } from "../account/erasure.service";
import { CheckoutExpiryProcessor } from "../checkout/checkout-expiry.processor";
import { QueuesModule } from "../common/queues/queues.module";
import { QueuePollerProcessor } from "../console/queue-poller.processor";
import { QueueSnapshotsRepository } from "../console/queue-snapshots.repository";
import { OffersPurgeProcessor } from "../shopping/offers-purge.processor";
import { SupplyWorkerModule } from "../supply/supply.module";
import { TenancyModule } from "../tenancy/tenancy.module";
import { FanOutService, MaintenanceProcessor, TenantJobRunner } from "./fan-out";
import { RetentionProcessor } from "./retention.processor";
import { RetentionRepository } from "./retention.repository";
import { JobSchedulerRegistry } from "./schedulers";

@Module({
  imports: [DiscoveryModule, TenancyModule.forWorker(), QueuesModule, SupplyWorkerModule],
  providers: [
    JobSchedulerRegistry,
    FanOutService,
    TenantJobRunner,
    MaintenanceProcessor,
    OffersPurgeProcessor,
    CheckoutExpiryProcessor,
    RetentionRepository,
    RetentionProcessor,
    QueueSnapshotsRepository,
    QueuePollerProcessor,
    CustomerErasureRepository,
    CustomerErasureService,
    CustomerErasureProcessor,
  ],
})
export class JobsModule {}
