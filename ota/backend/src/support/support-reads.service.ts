// The support reads of the reconciliation role (OBE-197; plan §4.13 and §4.7, plan key RC-11; PADR-0021 items 2, 4
// and 5; the tag Support of the OTA document): getSupportBooking, readSupportSupplierOrder,
// listSupportSupplierRequests and listSupportQueueSnapshots. The global guards resolved the support caller (the
// platform admin's key on a direct loopback connection), the role holder's IP and user agent, the tenant of the path
// (active only) and `X-Velexis-Environment`; the validation interceptor checked the input. Each read then:
//
// 1. Checks the support token (`Authorization: Bearer sst_…`) with `SupportSessions.verify` against the tenant, the
//    environment and the booking of the call: an unknown, ended or revoked token, or one bound to another of them,
//    answers `401 UNAUTHENTICATED` (the one answer of support-sessions.ts), with the reason in the log only.
// 2. Reads the booking of that environment (`404 NOT_FOUND` when there is none), then its source: the supply id the
//    booking was ordered from (`bookings.supply_id`, OBE-147) must name a Velexis source (`platform.supply_source_ids`
//    and `supply_sources`, current or old id, through the PlatformCache). A booking on the OTA's own account, and one
//    whose supply id is unknown or missing, answers `404 NOT_FOUND`, as an unknown booking (the block's step 6), before
//    any supplier call (A7: the role sees Velexis-supplied bookings only).
// 3. Reads what it answers, and writes one `staff_actions` row through `StaffActionsWriter.record` (the block's note of
//    2026-12-01: no insert into staff_actions of its own) in the read's `tenantTx` transaction, with the actor
//    `platform_staff` (the platform account by value), the booking as target, the handoff's reason and the role
//    holder's IP and user agent; the OTA sees it among the booking's staff actions.
//
//   getSupportBooking            the view (support-reads.mapper.ts), read and audited in one transaction
//                                (`support.booking_viewed`)
//   readSupportSupplierOrder     one Read order through the engine (OBE-134) with the booking's source, order and
//                                offices, no transaction open; it changes no booking (the record step is the sync's,
//                                never called here). Then the row (`support.supplier_order_read`): `succeeded` for
//                                the outcome `order`, `failed` for `not_found`, `unavailable` (an `AppError` the
//                                engine or the adapter threw is read as `unavailable` with its code) and `no_order`
//                                (no supplier order, no call). A throw that is no `AppError` (a defect) writes the
//                                `failed` row and is rethrown (`500`).
//   listSupportSupplierRequests  one page of the booking's call log rows (`SupplierLogRepository.bookingPage`, a read
//                                by booking id of its own: OBE-149's own-source filter of `page` is not applied),
//                                bodies through `supportBody` (`support.supplier_requests_listed`)
//   listSupportQueueSnapshots    the latest stored snapshot of each queue of the Velexis offices that serve the OTA in
//                                the environment: the offices of the environment's Velexis account `assigned` or
//                                `releasing` for it (`AmadeusToolCalls.tenantOffices`), never the OTA's own
//                                connection's offices; none without an Amadeus connection. No supplier call
//                                (`support.queue_snapshots_listed`).
//
// No key or token is ever logged or stored. Proposed (lead), made after the owner's go for wave 78 and named in the
// wave's report, where the owner may change it: the token in `Authorization: Bearer`, the 404 for a booking whose
// supply id is unknown or missing, the four audit actions and what their `after` holds, the call log operation
// `support.readSupplierOrder`, the page size (20) and its cursor, the `unavailable` reading of a thrown `AppError`, and
// an empty list for an OTA without a Velexis office. 2026-12-02: accepted with the owner's go for wave 79.
import { Injectable } from "@nestjs/common";
import { AppError, isAppError } from "@velexis/errors";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { listFingerprint } from "../bookings/bookings.mapper";
import { supplierOrderRefOf } from "../bookings/supplier-order";
import { Clock } from "../common/clock";
import {
  QueueSnapshotsRepository,
  type QueueSnapshotWithResponse,
} from "../console/queue-snapshots.repository";
import { queueEntriesOf, recordLocatorOf } from "../console/queues.service";
import { StaffActionsWriter, type StaffActionOutcome } from "../console/staff-actions.writer";
import {
  decodeSupplierLogCursor,
  encodeSupplierLogCursor,
  SupplierLogRepository,
} from "../console/supplier-log.repository";
import { SupplyEngine } from "../supply/engine/supply-engine";
import type { ReadOrderCallResult, ReadOrderContext } from "../supply/interface";
import { AmadeusToolCalls } from "../supply/tools/amadeus-tool-calls";
import { PlatformCache } from "../tenancy/platform-cache";
import { TenantContext, type RequestTenant } from "../tenancy/tenant-context";
import { TenantTx, type TenantTransaction } from "../tenancy/tenant-tx";
import {
  toSupportBookingView,
  toSupportQueueItem,
  toSupportQueueSnapshot,
  toSupportSupplierRead,
  toSupportSupplierRequest,
  type SupportBookingView,
  type SupportQueueSnapshot,
  type SupportQueueSnapshotList,
  type SupportReadOutcome,
  type SupportSupplierRead,
  type SupportSupplierRequestPage,
} from "./support-reads.mapper";
import { SupportReadsRepository, type SupportBookingRow } from "./support-reads.repository";
import { supportCredentialRefused, SupportSessions, type SupportSession } from "./support-sessions";

/** The `staff_actions.action` of each support read. */
export const SUPPORT_READ_ACTIONS = Object.freeze({
  view: "support.booking_viewed",
  supplierRead: "support.supplier_order_read",
  supplierRequests: "support.supplier_requests_listed",
  queueSnapshots: "support.queue_snapshots_listed",
});

/** The call log's `operation` of the fresh supplier read. */
export const SUPPORT_SUPPLIER_READ_OPERATION = "support.readSupplierOrder";

/** The page size of the booking's call log (the document's default and maximum). */
export const SUPPORT_SUPPLIER_REQUESTS_LIMIT = 20;

/** The most snapshots read per office: the latest of each queue, so one per queue. */
const MAX_SNAPSHOTS_PER_OFFICE = 100;

/** A read the caller's signal never aborts: the adapter's own timeout applies (the engine gives Read order none). */
const NO_DEADLINE: AbortSignal = new AbortController().signal;

/** The query of listSupportSupplierRequests, as validated. */
export interface SupportSupplierRequestsQuery {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

/** A support read let in: the request's tenant, the token's session and the booking. */
interface OpenedRead {
  readonly tenant: RequestTenant;
  readonly session: SupportSession;
  readonly booking: SupportBookingRow;
}

@Injectable()
export class SupportReadsService {
  constructor(
    private readonly sessions: SupportSessions,
    private readonly tenants: TenantContext,
    private readonly tx: TenantTx,
    private readonly writer: StaffActionsWriter,
    private readonly repository: SupportReadsRepository,
    private readonly supplierLog: SupplierLogRepository,
    private readonly snapshots: QueueSnapshotsRepository,
    private readonly platform: PlatformCache,
    private readonly engine: SupplyEngine,
    private readonly tools: AmadeusToolCalls,
    private readonly clock: Clock,
    @InjectPinoLogger(SupportReadsService.name) private readonly logger: PinoLogger,
  ) {}

  /** getSupportBooking: the view of the booking (see the file header). */
  async view(bookingId: string, token: string | undefined): Promise<SupportBookingView> {
    const { session, booking } = await this.open(bookingId, token);
    return await this.tx.run(async (trx) => {
      const view = toSupportBookingView(booking, {
        segments: await this.repository.segments(trx, bookingId),
        travelers: await this.repository.travelerNames(trx, bookingId),
        tickets: await this.repository.tickets(trx, bookingId),
        payments: await this.repository.payments(trx, bookingId),
      });
      await this.audit(trx, session, bookingId, SUPPORT_READ_ACTIONS.view, "succeeded");
      return view;
    });
  }

  /** readSupportSupplierOrder: one Read order through the engine, which changes no booking (see the file header). */
  async supplierRead(bookingId: string, token: string | undefined): Promise<SupportSupplierRead> {
    const { tenant, session, booking } = await this.open(bookingId, token);
    const orderRef = supplierOrderRefOf(booking);
    let read: SupportReadOutcome;
    if (orderRef === null) {
      read = { kind: "no_order" };
    } else {
      try {
        read = { kind: "answer", answer: await this.readOrder(tenant, booking, orderRef) };
      } catch (error) {
        if (!isAppError(error)) {
          // A defect, not a supplier's answer: the read is audited as failed, then answered 500.
          await this.tx.run((trx) =>
            this.audit(trx, session, bookingId, SUPPORT_READ_ACTIONS.supplierRead, "failed", {
              outcome: "unavailable",
              errorCode: "INTERNAL_ERROR",
            }),
          );
          throw error;
        }
        read = { kind: "answer", answer: { outcome: "unavailable", error, call: null } };
      }
    }
    const answer = toSupportSupplierRead(bookingId, read, this.clock.now());
    await this.tx.run((trx) =>
      this.audit(
        trx,
        session,
        bookingId,
        SUPPORT_READ_ACTIONS.supplierRead,
        answer.outcome === "order" ? "succeeded" : "failed",
        { outcome: answer.outcome, errorCode: answer.errorCode, supplierRequestId: answer.supplierRequestId },
      ),
    );
    this.logger.info({ bookingId, outcome: answer.outcome }, "support.supplier_order_read");
    return answer;
  }

  /** listSupportSupplierRequests: one page of the booking's call log (see the file header). */
  async supplierRequests(
    bookingId: string,
    token: string | undefined,
    query: SupportSupplierRequestsQuery,
  ): Promise<SupportSupplierRequestPage> {
    const { tenant, session } = await this.open(bookingId, token);
    const limit = query.limit ?? SUPPORT_SUPPLIER_REQUESTS_LIMIT;
    const fingerprint = listFingerprint({
      list: "support.supplierRequests",
      environment: tenant.environment,
      bookingId,
    });
    const after = query.cursor === undefined ? undefined : decodeSupplierLogCursor(query.cursor, fingerprint);
    return await this.tx.run(async (trx) => {
      const rows = await this.supplierLog.bookingPage(trx, {
        environment: tenant.environment,
        bookingId,
        after,
        limit: limit + 1,
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const nextCursor =
        rows.length > limit && last !== undefined
          ? encodeSupplierLogCursor(fingerprint, last.sortKey, last.id)
          : null;
      await this.audit(trx, session, bookingId, SUPPORT_READ_ACTIONS.supplierRequests, "succeeded", {
        rows: page.length,
      });
      return { data: page.map(toSupportSupplierRequest), page: { nextCursor, limit } };
    });
  }

  /** listSupportQueueSnapshots: the latest snapshots of the OTA's Velexis offices (see the file header). */
  async queueSnapshots(bookingId: string, token: string | undefined): Promise<SupportQueueSnapshotList> {
    const { tenant, session } = await this.open(bookingId, token);
    const offices = await this.velexisOffices(tenant);
    return await this.tx.run(async (trx) => {
      const rows: QueueSnapshotWithResponse[] = [];
      for (const officeId of offices) {
        rows.push(
          ...(await this.snapshots.list(
            trx,
            { environment: tenant.environment, officeId, latest: true, limit: MAX_SNAPSHOTS_PER_OFFICE },
            true,
          )),
        );
      }
      rows.sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime() || (a.id < b.id ? 1 : -1));
      const data: SupportQueueSnapshot[] = [];
      for (const row of rows) {
        // The OTA's bookings of one snapshot's PNRs at a time, as the console's page of a snapshot reads them: a Queue
        // List answer holds at most 500 PNRs, so each look-up stays within `bookingLinks`' bound, however many offices
        // and queues the answer holds.
        const entries = queueEntriesOf(row.response) ?? [];
        const links = await this.snapshots.bookingLinks(
          trx,
          tenant.environment,
          entries.map(recordLocatorOf),
        );
        data.push(
          toSupportQueueSnapshot(
            row,
            entries.map((entry) => toSupportQueueItem(entry, links.get(recordLocatorOf(entry)))),
          ),
        );
      }
      await this.audit(trx, session, bookingId, SUPPORT_READ_ACTIONS.queueSnapshots, "succeeded", {
        snapshots: data.length,
      });
      return { data };
    });
  }

  // ---- Steps 1 and 2: the token, the booking and its source ---------------------------------------------------------

  private async open(bookingId: string, token: string | undefined): Promise<OpenedRead> {
    const tenant = this.tenants.require();
    const session =
      token === undefined
        ? undefined
        : await this.sessions.verify(token, {
            tenantId: tenant.tenantId,
            environment: tenant.environment,
            bookingId,
          });
    if (session === undefined) {
      if (token === undefined) {
        this.logger.info({ reason: "missing" }, "support.token_refused");
      }
      throw supportCredentialRefused();
    }
    const booking = await this.tx.run((trx) => this.repository.booking(trx, bookingId, tenant.environment));
    if (booking === undefined) {
      throw new AppError("NOT_FOUND");
    }
    if (!(await this.onVelexisSource(booking))) {
      // The OTA's own account, or a source that cannot be told: the answer of an unknown booking, no supplier call.
      this.logger.info({ bookingId }, "support.booking_not_on_velexis_source");
      throw new AppError("NOT_FOUND");
    }
    return { tenant, session, booking };
  }

  /** Whether the booking's supply id names a Velexis source of its environment (current or old id). */
  private async onVelexisSource(booking: SupportBookingRow): Promise<boolean> {
    if (booking.supplyId === null) {
      return false;
    }
    const named = await this.platform.supplySourceOfId(booking.supplyId);
    if (named === null) {
      return false;
    }
    const source = await this.platform.supplySource(named.supplySourceId);
    return (
      source !== null &&
      source.credentialSource === "velexis" &&
      source.tenantId === null &&
      source.environment === booking.environment &&
      source.supplier === booking.supplier
    );
  }

  // ---- Step 3: the reads -------------------------------------------------------------------------------------------

  /** One Read order through the engine with the booking's source, no transaction open. */
  private async readOrder(
    tenant: RequestTenant,
    booking: SupportBookingRow,
    orderRef: string,
  ): Promise<ReadOrderCallResult> {
    const context: ReadOrderContext = {
      tenantId: tenant.tenantId,
      environment: tenant.environment,
      operation: SUPPORT_SUPPLIER_READ_OPERATION,
      requestId: tenant.requestId,
      bookingId: booking.id,
      signal: NO_DEADLINE,
      priority: "interactive",
    };
    return await this.engine.readOrder(
      context,
      { supplier: booking.supplier },
      {
        supplierOrderRef: orderRef,
        ownerOfficeId: booking.ownerOfficeId,
        queuingOfficeId: booking.queuingOfficeId,
        include: [],
        fareRules: [],
      },
    );
  }

  /**
   * The Velexis offices that serve the tenant in its environment: of the offices whose queues are the tenant's
   * (`tenantOffices`), those of the Velexis account, never the OTA's own connection's; none without a connection.
   */
  private async velexisOffices(tenant: RequestTenant): Promise<string[]> {
    try {
      const { connection, orderOfficeIds } = await this.tools.tenantOffices(
        tenant.tenantId,
        tenant.environment,
      );
      return connection.credentialSource === "velexis"
        ? [...orderOfficeIds]
        : orderOfficeIds.filter((office) => !connection.officeIds.includes(office));
    } catch (error) {
      if (isAppError(error) && error.code === "SUPPLIER_NOT_CONFIGURED") {
        return [];
      }
      throw error;
    }
  }

  /** The one `staff_actions` row of a support read, in the read's transaction (see the file header). */
  private async audit(
    trx: TenantTransaction,
    session: SupportSession,
    bookingId: string,
    action: string,
    outcome: StaffActionOutcome,
    after?: Record<string, unknown>,
  ): Promise<void> {
    await this.writer.record(trx, {
      action,
      outcome,
      targetType: "booking",
      targetId: bookingId,
      bookingId,
      reason: session.reason,
      ...(after === undefined ? {} : { after }),
      actor: { type: "platform_staff", accountId: session.accountId },
    });
  }
}
