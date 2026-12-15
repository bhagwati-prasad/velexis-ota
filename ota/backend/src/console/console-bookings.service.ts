// The console bookings reads (OBE-061; ota/docs/flows/console-operations.md §2 "Bookings list and detail" and §3
// step 3, db README §10 "B4 Console", the document's consoleListBookings and consoleGetBooking): what OTA staff (or a
// `console:automation` key listing `bookings:read`) see of the OTA's bookings, in the environment of the request
// only. The permission guard checked `bookings:read` and the environment before this runs (OBE-060).
//
// - `list`: every booking of the environment (storefront, console and imported, customer and guest, failed ones
//   included) with the document's filters and the needs-attention filters, a sort, a keyset cursor and `totalCount`
//   (exact up to 10 000, `null` above). No Amadeus call.
// - `get`: one booking of the environment (another environment's or an unknown id → `404 NOT_FOUND`, the same answer)
//   in console scope (console-bookings.mapper.ts): the customer-shaped booking with every remark and the net order,
//   plus the console-only details. Traveller documents are opened (decrypted) only to build their masked display, in
//   memory, never logged. `refresh=true` first runs the customer refresh of the booking's order (one Flight Order
//   Management GET, CustomerBookingsService.refresh: claim, call without a transaction, record) with the console's
//   throttle of one per 10 s per booking (`supplierSync.status` `refreshed`, `throttled`, `order_not_found`); a booking
//   without an Amadeus order (pending, failed) or a cancelled one ignores it. Amadeus errors of a refresh are recorded
//   in `sync_error` and answered as the refresh answers them (`424`, `502`, `503`, `504`): staff retry without it.
//   Since FIX-W27-SYNC the refresh records the order through the background sync's diff (a schedule change or a
//   cancellation by the airline is recorded here too); `booking.synced` and the projection are console.bookings.resync's
//   (OBE-062). `supplierSync.nextScheduledSyncAt` is when the background sync is due next (bookings/sync-schedule.ts)
//   and `supplierSync.differences` what the last recorded synchronisation changed (`bookings.sync_changes`).
//   `cancellationMode` is what console.bookings.cancel's DELETE is expected to do now, from the stored tickets (the
//   refresh's when `refresh=true`) and `storefront_settings.time_zone`, by the rule and in the zone of the customer's
//   cancellation quote (console-bookings.mapper.ts `consoleCancellationModeOf`; lead decision (2a) of 2026-10-30,
//   FIX-W35-OTA): no Amadeus call of its own. Since OBE-136 the rule also weighs the capability of the booking's source
//   ("Cancel, void, refund, change"), as console.bookings.cancel does: the servicing row of the declaration that the
//   supply registry holds for the booking's `supplier` (`SupplyRegistry.capabilities`; ConsoleModule imports
//   SupplyModule since OBE-138), `null` for a supplier without an adapter, which counts as a missing capability.
//   Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change
//   it: the registry injected here and `null` for a supplier the registry does not know. 2026-12-01: accepted with the
//   owner's go for wave 78.
//
// Since OBE-156 (the owner's answer of 2026-12-09 extends its Files to this file's two calls): the customer-shaped
// base's allowed actions take the capabilities of the booking's source (`capabilitiesOf`) as the console's actions do,
// and the console's actions know whether the source is one Velexis supplies, told by OBE-148's helper after the
// transaction (`read` answers a `SupplyDraft`, shopping/velexis-supply.ts, finished in `get`), so no reason names the
// supplier for such a source. The registry reads are a property (`platform`), so the constructor stays as it is.
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it:
// the draft of `read` and the property.
// 2026-12-10: accepted with the owner's go for wave 84.
//
// Since OBE-152 (plan key OS-07; the owner's answer of 2026-12-09 extends its Files to this file's list row, the
// customer-shaped base, its allowed actions, its fare rules and the console's actions): console scope drops the
// supplier's details of a booking of a source Velexis supplies, as console-bookings.mapper.ts says (its file header).
// `list` answers a draft too, finished after the transaction, so each row knows its source (`amadeusOrderId` `null`);
// `get` passes the source to the detail: no wrapped order, no verbatim fare rules, no office id, order id or call-log
// id, no supplier warning of a refresh (Velexis's own, the order not found, stays, as in customer scope), and
// canRetrieve false. Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the
// owner may change it: the draft of `list`.
// 2026-12-10: accepted with the owner's go for wave 84.
//
// Since FIX-W84-CONSOLE (the owner's answer 7 of 2026-12-11): every console answer of a booking of a source Velexis
// supplies passes the source on, so it answers the airline records only, the airline's main locator or `null`
// (record-locators.ts, OBE-154's rule) and OBE-217's neutral offer ids, as customer scope does; an OTA's own source
// answers as before. `list` reads each row's stored locators in its transaction (`storedLocatorsOf`) and its draft
// passes them with the row's source (`toConsoleBookingSummary`'s `source`); `get` builds the customer-shaped base in
// its draft's `finish`, once the source is known (console-bookings.mapper.ts `toConsoleBase`: the base and its fare
// rules with the source and the booking's segments). The booking that console.bookings.patch, issue, cancel, resync and
// closeReview answer is `get`'s (console-booking-actions.service.ts, review-closure.service.ts), so it follows too.
//
// Since FIX-W85-CONSOLE (the owner's answer 2 of 2026-12-13, which applies answer 7's rule to the list's search
// filters): with `recordLocator` or `q`, `list` first reads the distinct sources (supplier and supply id) of the
// environment's bookings whose record locator part of the filter could match, in a short transaction of its own
// (console-bookings.repository.ts `locatorSources`), tells them with OBE-148's helper after it (shopping/velexis-supply.ts
// `velexisSupplyOf`, never inside a transaction), and passes the sources Velexis supplies to the list and the count, so
// a booking of such a source is found by an airline's record only, never by the supplier's; an OTA's own source is
// found as before. The sources travel as a parameter of their own, not as a filter, so the cursor's fingerprint and
// every cursor written before stay the same. Without either filter nothing more is read. The stored events `get`
// answers hide the supplier's record too (console-bookings.mapper.ts `toConsoleEvent`). Proposed (lead), made after the
// owner's go for wave 85 and named in the wave's report, where the owner may change it: the read of the candidate
// sources, where it sits and the parameter.
// 2026-12-15: accepted with the owner's go for wave 86.
//
// Neither read is audited (the document: "Read-only; not audited per call", "Viewing is not audited"): their handlers
// do not opt in with `@AuditedRead`, so the console audit interceptor writes a row only for a refused or failed call
// (OADR-0011 point 8 as decided on 2026-10-21; console/staff-actions.writer.ts).
import { Inject, Injectable } from "@nestjs/common";
import type { operations } from "@velexis/api-types";
import { AppError } from "@velexis/errors";
import { allowedActionsOf } from "../bookings/allowed-actions";
import {
  cancellationFactsOf,
  cancellationPendingOf,
  staffCancellationPendingOf,
} from "../bookings/cancellation-state";
import {
  fareConditionsOf,
  snapshotOffersOf,
  storedFareRulesOf,
  type FareRuleType,
} from "../bookings/bookings.mapper";
import { BookingsRepository } from "../bookings/bookings.repository";
import { CustomerBookingsService, ORDER_NOT_FOUND_WARNING } from "../bookings/customer-bookings.service";
import { BookingTravelerDocuments, type Warning } from "../bookings/order-recorder";
import type { TicketingPolicy } from "../bookings/order-request.builder";
import { nextScheduledSyncOf } from "../bookings/sync-schedule";
import { roleHasPermission, type StaffPermission } from "../common/auth/roles";
import { StaffContext } from "../common/auth/staff.guard";
import { Clock } from "../common/clock";
import { FALLBACK_TIME_ZONE } from "../common/time-zones";
import { PaymentsRepository } from "../payments/payments.repository";
import { toPayment } from "../payments/payments.service";
import type { ServicingCapability, SupplierCapabilities } from "../supply/interface";
import { SupplyRegistry, UnknownSupplierError } from "../supply/registry/supply-registry";
import { finishDraft, velexisSupplyOf, type SupplyDraft } from "../shopping/velexis-supply";
import { CallerContext } from "../tenancy/caller-resolver";
import { PlatformCache } from "../tenancy/platform-cache";
import { TenantContext, type RequestTenant } from "../tenancy/tenant-context";
import { TenantTx, type TenantTransaction } from "../tenancy/tenant-tx";
import {
  bookingSyncStatusOf,
  consoleActionsOf,
  consoleCancellationModeOf,
  consoleListFingerprint,
  consoleOrderOf,
  consoleRemarksOf,
  CONSOLE_REFRESH_THROTTLE_MS,
  decodeConsoleCursor,
  encodeConsoleCursor,
  storedConsoleSyncStatusOf,
  toConsoleBase,
  toConsoleBooking,
  toConsoleBookingSummary,
  toSupplierSync,
  type ConsoleBaseInput,
  type ConsoleBooking,
  type ConsoleBookingPage,
  type ConsoleBookingSyncStatus,
} from "./console-bookings.mapper";
import {
  ConsoleBookingsRepository,
  DETAIL_LIMITS,
  foldName,
  STAFF_NOTE_EVENT,
  TOTAL_COUNT_LIMIT,
  type ConsoleBookingFilters,
  type ConsoleBookingSort,
  type LocatorSource,
} from "./console-bookings.repository";
import { supplierOrderColumnsOf } from "../bookings/supplier-order";
import { storedLocatorsOf } from "../bookings/record-locators";

export type ConsoleListBookingsQuery = NonNullable<operations["consoleListBookings"]["parameters"]["query"]>;

/** The default page size of the console lists (the document's `Limit`). */
export const DEFAULT_CONSOLE_PAGE_LIMIT = 20;

/** The default sort of console.bookings.list. */
const DEFAULT_SORT: ConsoleBookingSort = "-created";

/** The operation a refresh's Amadeus call is logged under (`supplier_requests.operation`). */
const GET_OPERATION = "console.bookings.get";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The storefront switches the customer-shaped allowed actions read (as customer-bookings.service.ts reads them). */
function featuresOf(value: unknown): {
  readonly selfServiceCancellation: boolean;
  readonly ancillaries: boolean;
} {
  const features = isRecord(value) ? value : {};
  return {
    selfServiceCancellation: features["selfServiceCancellation"] === true,
    ancillaries: features["ancillaries"] !== false,
  };
}

/** The filters of a validated console.bookings.list query (the traveller name folded as the repository compares it). */
export function filtersOf(query: ConsoleListBookingsQuery): ConsoleBookingFilters {
  return {
    status: query.status,
    ticketingStatus: query.ticketingStatus,
    ticketingDeadlineBefore: query.ticketingDeadlineBefore,
    recordLocator: query.recordLocator,
    reference: query.reference,
    customerId: query.customerId,
    customerEmail: query.customerEmail,
    travelerLastName: query.travelerLastName === undefined ? undefined : foldName(query.travelerLastName),
    departureFrom: query.departureFrom,
    departureTo: query.departureTo,
    createdFrom: query.createdFrom,
    createdTo: query.createdTo,
    paymentStatus: query.paymentStatus,
    source: query.source,
    validatingCarrier: query.validatingCarrier,
    createdByStaffId: query.createdByStaffId,
    tag: query.tag,
    reconcileOutcome: query.reconcileOutcome,
    cancellationRequested: query.cancellationRequested,
    hasScheduleChange: query.hasScheduleChange,
    q: query.q,
  };
}

/** What `get` takes besides the booking id. */
export interface ConsoleGetBookingOptions {
  readonly refresh: boolean;
  readonly include?: "bags"[] | undefined;
  readonly fareRules?: FareRuleType[] | undefined;
}

@Injectable()
export class ConsoleBookingsService {
  constructor(
    private readonly tx: TenantTx,
    private readonly repository: ConsoleBookingsRepository,
    private readonly bookings: BookingsRepository,
    private readonly payments: PaymentsRepository,
    private readonly travelerDocuments: BookingTravelerDocuments,
    private readonly customerBookings: CustomerBookingsService,
    private readonly tenants: TenantContext,
    private readonly staff: StaffContext,
    private readonly callers: CallerContext,
    private readonly clock: Clock,
    private readonly registry: SupplyRegistry,
  ) {}

  /**
   * The registry reads of OBE-148's helper (OBE-156): whether the booking's source is one Velexis supplies. A property,
   * not a constructor parameter, so the constructor and the tests that build the service argument by argument stay.
   */
  @Inject(PlatformCache) private readonly platform!: PlatformCache;

  // ---- console.bookings.list ---------------------------------------------------------------------------------------

  /** One page of the OTA's bookings in the request's environment (see the file header). */
  async list(query: ConsoleListBookingsQuery): Promise<ConsoleBookingPage> {
    const tenant = this.tenants.require();
    const sort: ConsoleBookingSort = query.sort ?? DEFAULT_SORT;
    const limit = query.limit ?? DEFAULT_CONSOLE_PAGE_LIMIT;
    const filters = filtersOf(query);
    const fingerprint = consoleListFingerprint(tenant.environment, sort, filters);
    const after =
      query.cursor === undefined ? undefined : decodeConsoleCursor(query.cursor, fingerprint, sort);
    const now = this.clock.now();
    // FIX-W85-CONSOLE: the sources whose bookings the record locator filters match by an airline's record only.
    const velexis = await this.velexisLocatorSourcesOf(tenant, filters);
    const draft = await this.tx.run(async (trx): Promise<SupplyDraft<ConsoleBookingPage>> => {
      const rows = await this.repository.list(
        trx,
        {
          ...filters,
          environment: tenant.environment,
          sort,
          after,
          limit: limit + 1,
        },
        velexis,
      );
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const count = await this.repository.count(trx, tenant.environment, filters, velexis);
      const units = await this.minorUnitsOf(
        trx,
        page.map((row) => row.currency),
      );
      // FIX-W84-CONSOLE: each booking's records, so the main locator follows its source once the helper told it.
      const locators = await storedLocatorsOf(
        trx,
        page.map((row) => row.id),
      );
      return {
        rows: page,
        finish: (supply) => ({
          // OBE-152: a row of a source Velexis supplies answers no order id. FIX-W84-CONSOLE: its main locator is the
          // airline's or `null` (record-locators.ts `summaryLocatorOf`); an own source's is the row's, as before.
          data: page.map((row) => {
            const velexisSource = supply.isVelexis(row);
            return toConsoleBookingSummary(
              row,
              units.get(row.currency) ?? 2,
              now,
              { velexisSource, locators: locators.get(row.id) },
              velexisSource,
            );
          }),
          page: {
            nextCursor:
              rows.length > limit && last !== undefined
                ? encodeConsoleCursor(fingerprint, last.sortKey, last.id)
                : null,
            limit,
          },
          totalCount: count > TOTAL_COUNT_LIMIT ? null : count,
        }),
      };
    });
    // OBE-152: the rows' sources, told by OBE-148's helper after the transaction.
    return await finishDraft(this.platform, tenant, draft);
  }

  /**
   * The sources Velexis supplies among the bookings whose record locator part of `recordLocator` or `q` could match
   * (FIX-W85-CONSOLE, see the file header): the candidates read in a short transaction of their own, then told by
   * OBE-148's helper after it. Without either filter nothing is read and there is none.
   */
  private async velexisLocatorSourcesOf(
    tenant: RequestTenant,
    filters: ConsoleBookingFilters,
  ): Promise<readonly LocatorSource[]> {
    if (filters.recordLocator === undefined && filters.q === undefined) {
      return [];
    }
    const candidates = await this.tx.run((trx) =>
      this.repository.locatorSources(trx, tenant.environment, filters),
    );
    if (candidates.length === 0) {
      return [];
    }
    const supply = await velexisSupplyOf(this.platform, tenant, candidates);
    return candidates.filter((source) => supply.isVelexis(source));
  }

  // ---- console.bookings.get ----------------------------------------------------------------------------------------

  /** One booking of the request's environment in console scope, after a refresh when asked (see the file header). */
  async get(bookingId: string, options: ConsoleGetBookingOptions): Promise<ConsoleBooking> {
    const tenant = this.tenants.require();
    const environment = await this.tx.run((trx) => this.repository.environmentOf(trx, bookingId));
    if (environment !== tenant.environment) {
      // Unknown, or of the other environment: the same answer, and no Amadeus call.
      throw new AppError("NOT_FOUND");
    }
    let refreshed: ConsoleBookingSyncStatus | undefined;
    // OBE-152: the refresh's warnings are the supplier's; ours (the order not found) stay for every source.
    let supplierWarnings: readonly Warning[] = [];
    let ownWarnings: readonly Warning[] = [];
    if (options.refresh) {
      const outcome = await this.customerBookings.refresh(
        tenant,
        bookingId,
        GET_OPERATION,
        { include: options.include, fareRules: options.fareRules },
        { throttleMs: CONSOLE_REFRESH_THROTTLE_MS },
      );
      if (outcome.kind === "refreshed") {
        refreshed = "refreshed";
        supplierWarnings = outcome.warnings;
      } else if (outcome.kind === "throttled") {
        refreshed = "throttled";
      } else if (outcome.kind === "not_found") {
        refreshed = "order_not_found";
        ownWarnings = [ORDER_NOT_FOUND_WARNING];
      }
    }
    const draft = await this.tx.run((trx) =>
      this.read(trx, bookingId, options, refreshed, { supplier: supplierWarnings, own: ownWarnings }),
    );
    // OBE-156: the booking's source, told by OBE-148's helper after the transaction.
    return await finishDraft(this.platform, tenant, draft);
  }

  /** The console view of the booking, read in one transaction. */
  private async read(
    trx: TenantTransaction,
    bookingId: string,
    options: ConsoleGetBookingOptions,
    refreshed: ConsoleBookingSyncStatus | undefined,
    warnings: { readonly supplier: readonly Warning[]; readonly own: readonly Warning[] },
  ): Promise<SupplyDraft<ConsoleBooking>> {
    const tenant = this.tenants.require();
    const now = this.clock.now();
    const booking = await this.bookings.booking(trx, bookingId);
    const stored = await this.bookings.bookingDetails(trx, bookingId);
    const details = await this.repository.details(trx, bookingId);
    if (booking === undefined || stored === undefined || details === undefined) {
      // Read moments ago: only a concurrent erasure gets here.
      throw new AppError("NOT_FOUND");
    }
    const children = await this.bookings.children(trx, bookingId);
    const settingsRow = await this.bookings.customerSettings(trx);
    const policy = (settingsRow?.ticketingPolicy ?? "issue_after_payment") as TicketingPolicy;
    const minorUnits = (await this.payments.currencyMinorUnits(trx, booking.currency)) ?? 2;
    const travelers = [];
    for (const row of children.travelers) {
      // Decrypted in memory for the masked display only (readableDocument): never logged, never answered in full.
      const opened = await this.travelerDocuments.open(tenant.schemaName, row);
      travelers.push({ row, documents: opened.documents, discounts: opened.discounts });
    }
    const payments = [];
    for (const id of await this.bookings.paymentIdsOf(trx, bookingId)) {
      const row = await this.payments.payment(trx, id);
      if (row !== undefined) {
        payments.push(toPayment(row, { minorUnits, clientSecret: null, publishableKey: null }));
      }
    }
    const documents = await this.bookings.currentDocuments(trx, bookingId);
    const offers = snapshotOffersOf(stored.orderSnapshot, booking.supplier);
    const storedRules = storedFareRulesOf(stored.orderIncluded);
    const wantsFareRules = options.fareRules !== undefined && options.fareRules.length > 0;
    // The cancellation block and canCancel follow the cancellation's state (FIX-W28-CANCEL).
    const cancellationFacts = await cancellationFactsOf(trx, bookingId, now);
    // console.bookings.cancel's `pending` refusal (FIX-W33-OTA): an undecided cancellation, another one's DELETE in
    // flight, or (since lead decision (2c) of 2026-10-31, FIX-W37-OTA) a request waiting for the staff.
    const staffCancellationPending = staffCancellationPendingOf(cancellationFacts);
    const syncStatus =
      refreshed ??
      storedConsoleSyncStatusOf({
        status: booking.status,
        ...supplierOrderColumnsOf(booking),
        lastSyncedAt: booking.lastSyncedAt,
        syncError: stored.syncError,
        now,
      });
    // FIX-W84-CONSOLE: the customer-shaped base is built in `finish`, once the booking's source is known.
    const baseInput: ConsoleBaseInput = {
      booking,
      children,
      travelers,
      payments,
      policy,
      minorUnits,
      now,
      allowedActions: allowedActionsOf({
        status: booking.status,
        ticketingStatus: booking.ticketingStatus,
        ...supplierOrderColumnsOf(booking),
        lastArrivalAt: booking.lastArrivalAt,
        segments: children.segments,
        documentsReady: documents.some((document) => document.status === "ready"),
        features: featuresOf(settingsRow?.features),
        lastRefreshAt: stored.lastRefreshAt,
        cancellationPending: cancellationPendingOf(cancellationFacts),
        // OBE-156: a ticketing request in flight, and the declaration of the booking's source.
        ticketingInFlight: booking.ticketingInFlight === true,
        capabilities: this.capabilitiesOf(booking.supplier),
        now,
      }),
      ancillaries: await this.bookings.ancillaries(trx, bookingId),
      refunds: await this.bookings.refundsOf(trx, bookingId),
      documents,
      cancelledBy: stored.cancelledBy,
      cancelReason: stored.cancelReason,
      cancellationFacts,
      // Console scope (`toConsoleBase`): a staff member's cancellation reason is shown too.
      amadeus: consoleOrderOf(stored.orderSnapshot, stored.orderDictionaries, booking.supplier),
      fareConditions:
        offers.length === 0 ? null : fareConditionsOf(storedRules?.offers ?? [], offers, booking.currency),
      fareRules:
        wantsFareRules && storedRules !== undefined
          ? { booking, stored: storedRules, offers, minorUnits }
          : null,
      syncStatus: bookingSyncStatusOf(syncStatus),
      warnings: [...warnings.supplier, ...warnings.own],
    };
    const lastSupplierRequestId = await this.repository.lastOrderRead(trx, bookingId);
    const events = await this.repository.events(trx, bookingId, { limit: DETAIL_LIMITS.events });
    const notes = await this.repository.events(trx, bookingId, {
      limit: DETAIL_LIMITS.notes,
      types: [STAFF_NOTE_EVENT],
    });
    const supplierRequests = await this.repository.supplierRequests(
      trx,
      bookingId,
      DETAIL_LIMITS.supplierRequests,
    );
    const staffActions = await this.repository.staffActions(trx, bookingId, DETAIL_LIMITS.staffActions);
    const actions = {
      status: booking.status,
      ticketingStatus: booking.ticketingStatus,
      ...supplierOrderColumnsOf(booking),
      ticketingDeadlineAt: booking.ticketingDeadlineAt,
      lastArrivalAt: booking.lastArrivalAt,
      segments: children.segments,
      lastRefreshAt: stored.lastRefreshAt,
      cancellationPending: staffCancellationPending,
      // console.bookings.closeReview's state (OBE-099).
      reconcileOutcome: details.reconcileOutcome,
      now,
      can: (permission: StaffPermission) => this.can(permission),
      // OBE-137: the capabilities of the booking's source, which the actions that reach it follow.
      capabilities: this.capabilitiesOf(booking.supplier),
    };
    // The API's own clock for a same-day void (lead decision (2a) of 2026-10-30): the OTA admin shows this.
    const cancellationMode = consoleCancellationModeOf({
      status: booking.status,
      ...supplierOrderColumnsOf(booking),
      segments: children.segments,
      cancellationPending: staffCancellationPending,
      ticketingStatus: booking.ticketingStatus,
      tickets: children.tickets,
      timeZone: settingsRow?.timeZone ?? FALLBACK_TIME_ZONE,
      servicing: this.servicingOf(booking.supplier),
      now,
    });
    return {
      rows: [booking],
      finish: (supply) => {
        // OBE-152: a source Velexis supplies shows none of the supplier's details (console-bookings.mapper.ts).
        const velexisSource = supply.isVelexis(booking);
        // FIX-W84-CONSOLE: the airline records only, the airline's main locator or `null`, and OBE-217's neutral offer
        // ids for a source Velexis supplies; an own source's stored records and offer ids, as before.
        const { warnings: _warnings, ...rest } = toConsoleBase(baseInput, velexisSource);
        const shown = velexisSource ? warnings.own : [...warnings.supplier, ...warnings.own];
        return toConsoleBooking(
          // Every remark, the staff and system ones included.
          {
            ...rest,
            ...(shown.length > 0 ? { warnings: [...shown] } : {}),
            remarks: consoleRemarksOf(children.remarks),
          },
          {
            booking,
            details,
            minorUnits,
            supplierSync: toSupplierSync({
              status: syncStatus,
              lastSyncedAt: booking.lastSyncedAt,
              lastAttemptAt: stored.lastRefreshAt,
              syncError: stored.syncError,
              lastSupplierRequestId,
              nextScheduledSyncAt: nextScheduledSyncOf(
                {
                  status: booking.status,
                  ...supplierOrderColumnsOf(booking),
                  lastArrivalAt: booking.lastArrivalAt,
                  ticketingDeadlineAt: booking.ticketingDeadlineAt,
                  lastSyncedAt: booking.lastSyncedAt,
                  syncClaimedAt: stored.syncClaimedAt,
                },
                now,
              ),
              differences: stored.syncChanges,
              velexisSource,
            }),
            events,
            notes,
            supplierRequests,
            staffActions,
            // OBE-156: for a source Velexis supplies no reason names the supplier.
            consoleActions: consoleActionsOf({ ...actions, velexisSource }),
            cancellationMode,
            velexisSource,
            // FIX-W84-CONSOLE: the offer ids of the forms of payment and of identification, numbered as the base's.
            segments: children.segments,
          },
        );
      },
    };
  }

  /**
   * The servicing row of the declaration of the booking's source (see the file header): the registry's declaration
   * for the booking's `supplier`, `null` for a supplier without an adapter.
   */
  private servicingOf(supplier: string): ServicingCapability | null {
    try {
      return this.registry.capabilities({ supplier }).servicing;
    } catch (error) {
      if (error instanceof UnknownSupplierError) {
        return null;
      }
      throw error;
    }
  }

  /**
   * The declaration of the booking's source (OBE-137): the registry's capabilities of the booking's `supplier`, `null` for
   * a supplier the registry does not know, as `servicingOf` reads its servicing row.
   */
  private capabilitiesOf(supplier: string): SupplierCapabilities | null {
    try {
      return this.registry.capabilities({ supplier });
    } catch (error) {
      if (error instanceof UnknownSupplierError) {
        return null;
      }
      throw error;
    }
  }

  /** Whether the caller holds `permission`: the signed-in staff member's role, else a key-only call's own scopes. */
  private can(permission: StaffPermission): boolean {
    const role = this.staff.get()?.member.role;
    if (role !== undefined) {
      return roleHasPermission(role, permission);
    }
    const caller = this.callers.get();
    return caller?.type === "key" && caller.scopes.includes(permission);
  }

  /** The minor units of each currency of `codes` (2 for one the reference data does not know). */
  private async minorUnitsOf(trx: TenantTransaction, codes: readonly string[]): Promise<Map<string, number>> {
    const units = new Map<string, number>();
    for (const code of new Set(codes)) {
      units.set(code, (await this.payments.currencyMinorUnits(trx, code)) ?? 2);
    }
    return units;
  }
}
