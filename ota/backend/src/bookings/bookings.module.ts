// The bookings context (ota/docs/architecture.md §2.1, ota/docs/architecture-booking.md; OBE-042): the booking
// orchestrator of checkout.complete for Stripe payments (booking-orchestrator.service.ts), the Amadeus order requests
// (order-request.builder.ts), the record step (order-recorder.ts) and the tenant's `bookings` and `booking_*` tables
// through the tenancy module's `TenantTx` (bookings.repository.ts).
//
// CheckoutModule imports this module for its checkout.complete route; this module therefore never imports
// CheckoutModule or PaymentsModule (PaymentsModule imports CheckoutModule). It reads the checkout and the payment
// through their repositories and the sealed traveller documents through TravelerDocuments, provided here again (plain
// providers without state); the Stripe gateway comes from PaymentGatewayModule, the Amadeus client and the connection
// resolver from AmadeusModule, the priced offers from ShoppingModule, the request's customer from IdentityModule, the
// `ota-payments` queue from QueuesModule, OutboxService from the global NotificationsModule.
//
// The customer bookings reads (OBE-046): CustomerBookingsController over CustomerBookingsService, with the booking
// access guard of common/auth (BookingAccessContext keeps its decision for the request). The idempotency hooks of
// checkout.complete (OBE-043: a stored `504` linked to its booking and answered from it on replays) are here too.
// ConsoleModule imports this module for the console bookings reads (OBE-061): the repositories, the sealed booking
// documents and the refresh of CustomerBookingsService are exported for them.
//
// bookings.update (OBE-048): BookingChangesService (with its BookingChangesRepository) changes the contacts and special
// requests of a booking through Flight Order Management PATCH, answering through CustomerBookingsService. Its
// `booking.updated` e-mails come from BookingUpdatedEmails (FIX-W28-NOTIFY), which is exported for the staff patch of
// ConsoleModule (console.bookings.patch with `notifyCustomer`).
//
// bookings.quoteCancellation and bookings.cancel (OBE-049): CancellationService (with CancellationRepository) quotes
// and cancels through Flight Order Management, CancellationRecorder writes the cancellation and its money step (the
// refunds of OBE-040 through RefundsRepository, a plain provider provided here again; the void through the payment
// gateway), CancelBookingIdempotencyHooks answer the replays of a `504`; the markup and fee engine's rules come from
// PricingModule.
//
// The booking documents' routes (OBE-054): DocumentsController of src/documents/ (bookings.listDocuments,
// bookings.getDocumentDownloadUrl) is registered here, behind the same booking access guard, over the
// DocumentDownloadsService of the global DocumentsModule (bookings → documents, architecture §2.2).
//
// Guest access (OBE-047): GuestAccessService issues the guest booking tokens of checkout.complete and bookings.lookup
// (LookupController) and hands them out in `__Host-vx_bt` (CookieWriter, a plain provider without state, provided here
// again) or the body; LookupAttempts counts the failed lookups in Redis (the global RedisModule's client).
//
// `BookingsWorkerModule` (worker only, OBE-044): the `ota-ticketing` consumer and the `ticketing.scan` handler
// (ticketing.processor.ts, `@TenantJob`, found by the jobs module's runner) with the issuance retries of
// ticketing.service.ts. It builds on the worker's tenancy module and the worker's supply module (`SupplyWorkerModule`;
// the ticketing service reads and requests through the engine since OBE-133), records tickets and events with the same
// OrderRecorder, and queues its e-mails through the worker's global OutboxService. Since OBE-043 also the
// `ota-bookings` consumer and the `bookings.reconcile_scan` handler (reconcile.processor.ts) with the timeout
// reconciliation of reconcile.service.ts, which reads the checkout (CheckoutRepository, TravelerDocuments) and captures
// through the PaymentGateway; like PaymentsWorkerModule it provides the gateway itself on the worker's platform
// caches, never PaymentGatewayModule (the API's tenancy module).
// Since OBE-045 also the `bookings.sync_scan` handler and the `booking.sync` jobs (booking-sync.processor.ts, which the
// `ota-bookings` consumer hands them to) with the background sync of booking-sync.service.ts. Since OBE-049 also the
// `booking.cancellation_check` jobs (CancellationChecks of cancellation.service.ts, which the same consumer hands them
// to) with the worker's CancellationRecorder.
//
// Since FIX-W27-SYNC (lead decision (3) of 2026-10-23) BookingSyncService runs in both processes: the API's
// CustomerBookingsService refreshes through it, and ConsoleModule's console.bookings.resync calls it (it is exported),
// so every path records a fetched order through the same diff. Its staff alerts (StaffAlerts, also the reconciler's)
// take the process's options: STAFF_ALERT_OPTIONS from `apiStaffAlertOptions` here, `workerStaffAlertOptions` in the
// worker.
//
// Since OBE-134 the sync reads an order through the ingestion engine's Read order (src/supply/engine/), in both
// processes: `BookingsModule` imports `SupplyEngineModule` and `BookingsWorkerModule` its worker twin
// `SupplyEngineWorkerModule` (src/supply/engine/supply-engine.module.ts), each on the Amadeus client of its process.
//
// Since OBE-128 the orchestrator of checkout.complete sends Create order through the ingestion engine too (the
// Amadeus adapter's placement and Flight Create Orders, on the API's Amadeus client), so it no longer takes the
// connection resolver; since OBE-132 its issue step requests ticketing through the engine too, and since OBE-141 it no
// longer takes the Amadeus client. The module's imports do not change with OBE-128.
//
// Since OBE-168 (tenant migration 0011) both modules provide SupplierOrdersRepository (supplier-orders.repository.ts),
// the orders of a source paid from a supplier balance with their write-aheads and the one writer of the open-case mark:
// its callers run in both processes (the checkout's completion in the API, the follow-up, deadline and watchdog jobs in
// the worker). A plain provider without state, like the other repositories here.
//
// Since OBE-175 `BookingsWorkerModule` also provides the `supply.paid_unticketed_watch` handler
// (paid-unticketed-watch.processor.ts, `@TenantJob`, found by the jobs module's runner): it reads the source's
// capability through the worker's engine, marks cases through SupplierOrdersRepository.markOpenCase, alerts through
// StaffAlerts and keeps the oldest open case in Redis (the global RedisModule's client).
//
// Since OBE-176 `BookingsWorkerModule` also provides SupplyEventsProducer (supply-events.producer.ts): the watch reports
// a case it opens on a booking of a Velexis source with `supply.case_opened` on `platform-tenant-events`, which this
// module's QueuesModule registers; the producer reads the owner of the supply id through TenancyModule's PlatformCache.
// Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it:
// the producer in the worker's module only (OBE-173 and OBE-178 add it where they open cases).
// 2026-12-03: accepted with the owner's go for wave 81.
//
// 2026-12-10 (OBE-141, its step 2): both modules import the supply module of their process (`SupplyModule`,
// `SupplyWorkerModule`; src/supply/supply.module.ts) instead of the Amadeus adapter's `AmadeusModule` and
// `AmadeusWorkerModule`, so this file imports nothing from src/supply/adapters/ and its entry in X-060's list is gone
// with the list. No provider of either module injects the Amadeus client: the orchestrator's unused parameter is gone
// (booking-orchestrator.service.ts), and every other provider reaches the supplier through the engine.
import { Module } from "@nestjs/common";
import { SupplyEngineModule, SupplyEngineWorkerModule } from "../supply/engine/supply-engine.module";
import { SupplyModule, SupplyWorkerModule } from "../supply/supply.module";
import { CheckoutRepository } from "../checkout/checkout.repository";
import { checkoutKeyProvider, TravelerDocuments } from "../checkout/traveler-documents";
import { BookingAccessContext, BookingAccessGuard } from "../common/auth/booking-access.guard";
import { CookieWriter } from "../common/http/cookie-writer";
import { RequestContext } from "../common/http/request-context";
import { QueuesModule } from "../common/queues/queues.module";
import { DocumentsController } from "../documents/documents.controller";
import { IdentityModule } from "../identity/identity.module";
import { PAYMENT_GATEWAY } from "../payments/payment-gateway";
import { PaymentGatewayModule } from "../payments/payment-gateway.module";
import { PaymentsRepository } from "../payments/payments.repository";
import { RefundsRepository } from "../payments/refunds.repository";
import { StripeClientFactory, stripeKeyProvider } from "../payments/stripe/stripe-client.factory";
import { StripeGateway } from "../payments/stripe/stripe.gateway";
import { PricingModule } from "../pricing/pricing.module";
import { PricedOffersRepository } from "../shopping/priced-offers.repository";
import { ShoppingModule } from "../shopping/shopping.module";
import { TenancyModule } from "../tenancy/tenancy.module";
import { BookingChangesRepository, BookingChangesService } from "./booking-changes.service";
import { BookingOrchestrator, CompleteCheckoutIdempotencyHooks } from "./booking-orchestrator.service";
import { BookingSyncJobs, BookingSyncScan } from "./booking-sync.processor";
import { BookingSyncRepository, BookingSyncService } from "./booking-sync.service";
import { BookingUpdatedEmails } from "./booking-updated-emails";
import { BookingsRepository } from "./bookings.repository";
import {
  CancelBookingIdempotencyHooks,
  CancellationChecks,
  CancellationRecorder,
  CancellationRepository,
  CancellationService,
} from "./cancellation.service";
import { CustomerBookingsController } from "./customer-bookings.controller";
import { CustomerBookingsService } from "./customer-bookings.service";
import { GuestAccessRepository, GuestAccessService, LookupAttempts } from "./guest-access.service";
import { LookupController } from "./lookup.controller";
import { BookingTravelerDocuments, bookingsKeyProvider, OrderRecorder } from "./order-recorder";
import { PaidUnticketedWatchProcessor } from "./paid-unticketed-watch.processor";
import { ReconcileProcessor, ReconcileScan } from "./reconcile.processor";
import { ReconcileRepository, ReconcileService } from "./reconcile.service";
import { TicketingProcessor, TicketingScan } from "./ticketing.processor";
import { apiStaffAlertOptions, StaffAlerts, workerStaffAlertOptions } from "./staff-alerts";
import { SupplierOrdersRepository } from "./supplier-orders.repository";
import { SupplyEventsProducer } from "./supply-events.producer";
import { TicketingRepository, TicketingService } from "./ticketing.service";

@Module({
  imports: [
    TenancyModule.forApi(),
    PaymentGatewayModule,
    SupplyModule,
    SupplyEngineModule,
    ShoppingModule,
    IdentityModule,
    QueuesModule,
    PricingModule,
  ],
  controllers: [CustomerBookingsController, LookupController, DocumentsController],
  providers: [
    BookingOrchestrator,
    CompleteCheckoutIdempotencyHooks,
    ReconcileRepository,
    CustomerBookingsService,
    // Every refresh records the order through the background sync's diff (FIX-W27-SYNC).
    BookingSyncService,
    BookingSyncRepository,
    StaffAlerts,
    apiStaffAlertOptions,
    BookingChangesService,
    BookingChangesRepository,
    BookingUpdatedEmails,
    // bookings.quoteCancellation and bookings.cancel (OBE-049).
    CancellationService,
    CancellationRepository,
    CancellationRecorder,
    CancelBookingIdempotencyHooks,
    RefundsRepository,
    BookingAccessContext,
    BookingAccessGuard,
    GuestAccessService,
    GuestAccessRepository,
    LookupAttempts,
    CookieWriter,
    BookingsRepository,
    // The orders of a source paid from a supplier balance (OBE-168).
    SupplierOrdersRepository,
    PricedOffersRepository, // checkout.complete consumes a single-use price reference (OBE-162, OBE-169).
    OrderRecorder,
    bookingsKeyProvider,
    BookingTravelerDocuments,
    checkoutKeyProvider,
    TravelerDocuments,
    CheckoutRepository,
    PaymentsRepository,
    // RequestContext only reads the request context (nestjs-cls): this module's instance sees the scope the guards set.
    RequestContext,
  ],
  // The console bookings reads (OBE-061, console/console.module.ts) read the same rows and refresh orders the same way.
  exports: [
    BookingOrchestrator,
    BookingsRepository,
    BookingSyncService,
    BookingTravelerDocuments,
    BookingUpdatedEmails,
    CustomerBookingsService,
    PaymentsRepository,
    // console.bookings.issue records tickets with the ticketing job's step, and cancel cancels through the
    // cancellation's (OBE-063).
    OrderRecorder,
    CancellationService,
  ],
})
export class BookingsModule {}

@Module({
  imports: [TenancyModule.forWorker(), SupplyWorkerModule, SupplyEngineWorkerModule, QueuesModule],
  providers: [
    BookingsRepository,
    // The orders of a source paid from a supplier balance (OBE-168).
    SupplierOrdersRepository,
    OrderRecorder,
    bookingsKeyProvider,
    BookingTravelerDocuments,
    TicketingRepository,
    TicketingService,
    TicketingProcessor,
    TicketingScan,
    // The timeout reconciliation (OBE-043).
    ReconcileRepository,
    ReconcileService,
    ReconcileProcessor,
    ReconcileScan,
    // The background booking sync (OBE-045).
    BookingSyncRepository,
    BookingSyncService,
    BookingSyncJobs,
    BookingSyncScan,
    // The staff alerts of the reconciliation and the sync (FIX-W27-SYNC).
    StaffAlerts,
    workerStaffAlertOptions,
    // The watchdog of captured money without a ticket (OBE-175), and its report of an opened case (OBE-176).
    PaidUnticketedWatchProcessor,
    SupplyEventsProducer,
    // The check of a cancellation whose DELETE got no answer (OBE-049).
    CancellationRepository,
    CancellationRecorder,
    CancellationChecks,
    RefundsRepository,
    CheckoutRepository,
    checkoutKeyProvider,
    TravelerDocuments,
    PaymentsRepository,
    stripeKeyProvider,
    StripeClientFactory,
    StripeGateway,
    { provide: PAYMENT_GATEWAY, useExisting: StripeGateway },
  ],
})
export class BookingsWorkerModule {}
