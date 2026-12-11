// The console context (ota/docs/architecture.md §2.1, OADR-0011, flows/console-operations.md): what the OTA admin and
// custom consoles call in console scope. Since OBE-060 it holds the console audit: the `staff_actions` writer
// (staff-actions.writer.ts), which the permission guard and the audit interceptor of app.module.ts use, and which use
// cases of every module inject to write their row in their own transaction (console.auth.signIn in identity/staff).
// It is global for that reason, as the e-mail outbox is: a module that audits a console action does not import it, and
// the identity module, which this one would otherwise import for the staff context, does not need to. The staff guard
// reaches the writer through the `StaffRefusalAudit` token (staff.guard.ts), and the writer checks a refused request's
// path values against the OTA document (`OpenApiDocument`, parsed once per process as HttpModule's).
//
// The console operations themselves join with OBE-061 to OBE-074. Since OBE-061: console.bookings.list and get
// (console-bookings.controller.ts), which read the bookings module's rows and refresh orders with its
// CustomerBookingsService (BookingsModule exports them; it never imports this module). PNR import, queues, customers,
// supplier log, raw Amadeus reads, payments and settings follow. Since OBE-062: console.bookings.retrieve, patch, resync
// and addNote (console-booking-actions.service.ts), which call Amadeus through AmadeusModule's client. Since OBE-068:
// console.payments.list, get, capture and refund (console-payments.controller.ts, console-payments.service.ts), which
// read and change the payments module's rows (PaymentsRepository from BookingsModule, RefundsRepository), call Stripe
// through PaymentGatewayModule's gateway and queue `refund.submit` on `ota-payments` (QueuesModule). Since OBE-063:
// console.bookings.issue and cancel (console-booking-actions.service.ts), which claim a booking for its issuance with the
// ticketing job's TicketingRepository (a plain provider, provided here again), record tickets with BookingsModule's
// OrderRecorder, capture through ConsolePaymentsService, cancel through BookingsModule's CancellationService, and
// answer the same-key replays of a cancellation's `504` (ConsoleCancelBookingIdempotencyHooks). Since OBE-064:
// console.bookings.findByRecordLocator and import (pnr-import.service.ts, on the bookings controller), which read the
// connection's offices (AmadeusModule's ConnectionResolver), price an import with the tenant's markup and fee rules
// (PricingModule's RulesRepository) and record its order with BookingsModule's repositories and OrderRecorder. Since
// OBE-065: console.queues.list and listSnapshots (queues.controller.ts, queues.service.ts), which read queues through
// AmadeusModule's client and keep the reads in `queue_snapshots` (queue-snapshots.repository.ts); the queue poller that
// writes the same rows runs in the worker, where JobsModule provides it. Since OBE-066: console.customers.list and get
// (customers.controller.ts, customers.service.ts, customers.repository.ts), which read the customers and, for their
// statistics and recent bookings, the bookings and payments of the environment (through ConsoleBookingsRepository and
// BookingsModule's PaymentsRepository), and console.supplierRequests.list (supplier-log.controller.ts,
// supplier-log.repository.ts), the redacted Amadeus call log. Since OBE-067: the eight raw Amadeus reads
// `console.amadeus.*` (raw-amadeus.controller.ts, raw-amadeus.service.ts), which call AmadeusModule's client with the
// connection's offices, keep another office's orders out of the answer and of the tenant's supplier log (OBE-064's
// office rule), link order reads to bookings with PnrImportRepository and keep Queue List reads as `queue_snapshots`
// rows (QueueSnapshotsRepository); the four raw writes stay deferred (501). Since OBE-099: console.bookings.closeReview
// (review-closure.service.ts, on the bookings controller), which closes a booking in Reconciliation review through the
// reconciliation's found and not-found decisions (bookings/reconcile.service.ts): it reads the order by record locator
// with AmadeusModule's client and ConnectionResolver, records it with BookingsModule's OrderRecorder, reads the
// checkout with CheckoutRepository and TravelerDocuments and the reconciliation's rows with ReconcileRepository (plain
// providers without state, provided here again with the checkout's key provider), checks the known orders with
// PnrImportRepository and queues the capture or the void on `ota-payments` (QueuesModule). Since OBE-106: the gate of
// the 15 Amadeus tool operations (amadeus-tools.guard.ts): AmadeusTools decides with AmadeusModule's ConnectionResolver
// whether the OTA has an active Amadeus connection of its own, and reads the staff token of a deferred raw write's
// request with IdentityModule's StaffTokens (the only reason this module imports IdentityModule); it is exported, as
// the module is global, so that AmadeusToolsGuard also runs on HttpModule's 501 routes and the staff sessions answer
// `ConsoleTenant.supplierTools` by the same rule (identity/staff/staff-auth.service.ts).
//
// 2026-11-30 (OBE-138): the Amadeus tools class (src/supply/tools/amadeus-tool-calls.ts) is the console's one door to
// the Amadeus client for the Amadeus-only tools (the raw reads, the PNR lookup and import, console.queues.list) and
// holds the own-account guard that AmadeusTools asks. SupplyModule provides and exports it; this module imports
// SupplyModule and re-exports the class beside AmadeusTools (the note of 2026-11-30), so that StaffAuthService in
// IdentityModule, which imports only `TenancyModule.forApi()`, can get it as it gets AmadeusTools. Today nothing
// outside this module injects the class: StaffAuthService reaches the guard through `AmadeusTools.supplierTools`, and
// its constructor is unchanged. Nest re-exports an imported module, not one provider of it, so the re-export is of
// SupplyModule: its registry is re-exported with the class (no business module injects the registry; it reaches it
// through the engine). supply-registry.test.ts pins the import and the re-export. Proposed (lead), made after the
// owner's go for wave 76 and named in the wave's report, where the owner may change it: the re-export of the whole
// SupplyModule. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77"). This file keeps its
// entry in X-060's list until OBE-141: it still imports AmadeusModule, whose client and resolver the console's booking
// actions and review closure use.
//
// 2026-12-01 (OBE-135): console.bookings.closeReview reads the order of the record locator staff give through the
// ingestion engine's Find order (review-closure.service.ts), so this module imports SupplyEngineModule
// (src/supply/engine/supply-engine.module.ts), which provides and exports the engine, for ReviewClosureService. It keeps
// importing and re-exporting SupplyModule (OBE-138); the engine's module imports SupplyModule itself, and Nest builds
// one instance of each module, so the registry and the Amadeus client stay one per process. The review closure no
// longer uses the client or the resolver; the console's booking actions and the PNR import still do. Proposed (lead),
// made after the owner's go for wave 77 and named in the wave's report, where the owner may change it: the import of
// SupplyEngineModule here (the block's note of 2026-11-30). 2026-12-01: accepted with the owner's go for wave 78.
//
// 2026-12-01 (OBE-149): two providers of other modules now inject what this global module exports. StaffAuthService
// (IdentityModule) injects the supply registry of the re-exported SupplyModule, for `ConsoleTenant.supplier.connected`
// of an OTA without the Amadeus tools (identity/staff/staff-auth.service.ts). PricedOffersService (ShoppingModule)
// injects AmadeusTools, to refuse raw `amadeusFlightOffers` in a console flights.price
// (shopping/priced-offers.service.ts). So "no business module injects the registry" above no longer holds; the Amadeus
// tools class itself is still injected only by this module's providers. Neither module imports this one: both reach
// its exports because it is global, as StaffAuthService has reached AmadeusTools since OBE-106, and no module file
// changes. Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may
// change it: the two injections through this global module. 2026-12-02: accepted with the owner's go for wave 79.
//
// 2026-12-02 (OBE-176): console.bookings.listOpenCases (open-cases.controller.ts, open-cases.service.ts) lists the open
// cases of the request's environment from the open-case marks of `booking_supplier_orders`. It reads them with
// SupplierOrdersRepository (bookings/supplier-orders.repository.ts), a plain provider without state that BookingsModule
// provides and does not export, so this module provides it again, as it does TicketingRepository. Proposed (lead), made
// after the owner's go for wave 80 and named in the wave's report, where the owner may change it: the second provision
// of the repository here. 2026-12-03: accepted with the owner's go for wave 81.
//
// 2026-12-10 (OBE-141, its step 2): this module no longer imports the Amadeus adapter's `AmadeusModule`: the supply
// module (`SupplyModule`, src/supply/supply.module.ts), which it already imports and re-exports, is its one way to a
// supplier beside the engine's module, so it imports nothing from src/supply/adapters/ and its entry in X-060's list is
// gone with the list. No provider of this module injects the Amadeus client or its connection resolver any more (the
// booking actions since OBE-137, the PNR import, the queues and the raw reads since OBE-138, the review closure since
// OBE-135).
import { Global, Module } from "@nestjs/common";
import { BookingsModule } from "../bookings/bookings.module";
import { StaffContext, StaffRefusalAudit } from "../common/auth/staff.guard";
import { loadOpenApiDocument, OpenApiDocument } from "../common/http/openapi-validation.interceptor";
import { RequestContext } from "../common/http/request-context";
import { QueuesModule } from "../common/queues/queues.module";
import { PaymentGatewayModule } from "../payments/payment-gateway.module";
import { PricingModule } from "../pricing/pricing.module";
import { RefundsRepository } from "../payments/refunds.repository";
import { SupplyEngineModule } from "../supply/engine/supply-engine.module";
import { SupplyModule } from "../supply/supply.module";
import { TenancyModule } from "../tenancy/tenancy.module";
import { SupplierOrdersRepository } from "../bookings/supplier-orders.repository";
import { TicketingRepository } from "../bookings/ticketing.service";
import { ReconcileRepository } from "../bookings/reconcile.service";
import { CheckoutRepository } from "../checkout/checkout.repository";
import { checkoutKeyProvider, TravelerDocuments } from "../checkout/traveler-documents";
import { IdentityModule } from "../identity/identity.module";
import { AmadeusTools } from "./amadeus-tools.guard";
import {
  ConsoleBookingActionsService,
  ConsoleCancelBookingIdempotencyHooks,
} from "./console-booking-actions.service";
import { ConsoleBookingsController } from "./console-bookings.controller";
import { ConsoleBookingsRepository } from "./console-bookings.repository";
import { ConsoleBookingsService } from "./console-bookings.service";
import { ConsolePaymentsController } from "./console-payments.controller";
import { ConsolePaymentsService } from "./console-payments.service";
import { ConsoleCustomersController } from "./customers.controller";
import { ConsoleCustomersRepository } from "./customers.repository";
import { ConsoleCustomersService } from "./customers.service";
import { OpenCasesController } from "./open-cases.controller";
import { OpenCasesService } from "./open-cases.service";
import { PnrImportRepository, PnrImportService } from "./pnr-import.service";
import { QueueSnapshotsRepository } from "./queue-snapshots.repository";
import { QueuesController } from "./queues.controller";
import { QueuesService } from "./queues.service";
import { RawAmadeusController } from "./raw-amadeus.controller";
import { RawAmadeusRepository, RawAmadeusService } from "./raw-amadeus.service";
import { ReviewClosureRepository, ReviewClosureService } from "./review-closure.service";
import { StaffActionsWriter } from "./staff-actions.writer";
import { ConsoleSupplierLogController } from "./supplier-log.controller";
import { SupplierLogRepository } from "./supplier-log.repository";

@Global()
@Module({
  imports: [
    TenancyModule.forApi(),
    BookingsModule,
    PaymentGatewayModule,
    QueuesModule,
    PricingModule,
    // StaffTokens, for the Amadeus tools' gate on the deferred raw writes (OBE-106).
    IdentityModule,
    // The Amadeus tools class (OBE-138).
    SupplyModule,
    // The ingestion engine, for the review closure's Find order (OBE-135).
    SupplyEngineModule,
  ],
  controllers: [
    ConsoleBookingsController,
    ConsolePaymentsController,
    QueuesController,
    ConsoleCustomersController,
    ConsoleSupplierLogController,
    RawAmadeusController,
    // console.bookings.listOpenCases (OBE-176).
    OpenCasesController,
  ],
  providers: [
    StaffActionsWriter,
    { provide: StaffRefusalAudit, useExisting: StaffActionsWriter },
    // The same parsed document as HttpModule's (loadOpenApiDocument keeps one per process).
    { provide: OpenApiDocument, useFactory: () => loadOpenApiDocument() },
    // Typed views of the request context (nestjs-cls), as the identity and HTTP modules provide them: stateless, so
    // these instances read the same request state as theirs.
    StaffContext,
    RequestContext,
    ConsoleBookingsRepository,
    ConsoleBookingsService,
    ConsoleBookingActionsService,
    ConsoleCancelBookingIdempotencyHooks,
    TicketingRepository,
    ConsolePaymentsService,
    RefundsRepository,
    PnrImportService,
    PnrImportRepository,
    QueueSnapshotsRepository,
    QueuesService,
    ConsoleCustomersRepository,
    ConsoleCustomersService,
    SupplierLogRepository,
    RawAmadeusService,
    RawAmadeusRepository,
    // console.bookings.closeReview (OBE-099).
    ReviewClosureService,
    ReviewClosureRepository,
    ReconcileRepository,
    CheckoutRepository,
    checkoutKeyProvider,
    TravelerDocuments,
    // The Amadeus tools' gate and `ConsoleTenant.supplierTools` (OBE-106).
    AmadeusTools,
    // console.bookings.listOpenCases (OBE-176): the open-case marks of the supplier orders.
    OpenCasesService,
    SupplierOrdersRepository,
  ],
  // The Amadeus tools class beside AmadeusTools (OBE-138): Nest re-exports an imported module, not one of its
  // providers, so this module re-exports SupplyModule, whose exports are the registry and the class.
  exports: [StaffActionsWriter, StaffRefusalAudit, AmadeusTools, SupplyModule],
})
export class ConsoleModule {}
