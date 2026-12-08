// The watchdog `supply.paid_unticketed_watch` (OBE-175; multi-supplier plan §4.10, money rule 7, plan key BM7-09;
// OADR-0020 item 9; the plan's assumptions A32 and A34): captured money without a ticket after N minutes gets an open
// case, a daily staff alert, and the age of the oldest open case in the worker's readiness. It runs per tenant on
// `ota-maintenance` every 5 minutes (jobs/schedulers.ts), for `active` and `suspended` tenants, in the worker only
// (BookingsWorkerModule).
//
// What one run does for its tenant, through `tenantTx`:
//   1. Which sources it watches, by capability and never by a supplier's name (A34): the suppliers of the tenant's
//      flight orders (`booking_supplier_orders`) whose booking holds captured money without a ticket N minutes after
//      the capture (SupplierOrdersRepository.paidUnticketedSuppliers), kept when the ingestion engine's capability
//      declaration of the source (`SupplyEngine.capabilitiesOf`) says it tickets later and is paid from a supplier
//      balance (`ticketing.issuance` `later`, `ticketing.payment` `supplier_balance`). A source the engine does not
//      know is left to the reconcile scan, which reports it. Amadeus tickets now and is paid by the agency, and an
//      Amadeus booking has no order row: it is never marked. The watch reads the tenant's rows only and asks no
//      supplier anything, so it also finds the bookings that the emergency stop of plan §4.4 leaves without a ticket.
//   2. The cases to alert: those orders of the watched sources not alerted yet on the run's UTC day, the oldest
//      capture first, at most PAID_UNTICKETED_WATCH_BATCH (a full batch asks the runner for more). Each one in a
//      transaction of its own: the booking locked `FOR KEY SHARE` (the lock order: the booking, then its rows), the
//      order asked again under the lock (a ticket or a refund since the read leaves it alone), then the open-case mark
//      of kind `paid_unticketed` set through SupplierOrdersRepository.markOpenCase, OBE-168's one writer of the mark,
//      which sets the kind and the opening time once and records the last alert, and the staff alert (StaffAlerts,
//      `staff.manual_review`) in neutral words, once per case and UTC day (its dedupe key) while the booking holds
//      captured money without a ticket.
//   3. The health part (the block's note of 2026-11-25): the opening time of the tenant's oldest open case
//      (SupplierOrdersRepository.oldestOpenCase), kept in the Redis sorted set `opencases:oldest` (redis.keys.ts)
//      under the tenant's id, or the tenant's member removed when it has none; no booking data. The key is written
//      again with its lifetime on every run. A member whose tenant is gone or no longer a target of the schedule is
//      removed too, so a deleted tenant leaves no stale age. The worker's readiness reads the oldest member with one
//      command, within the bounds of its queue report (health/queue-age.ts), and healthcheck.sh alerts above H.
//
// 2026-12-02 (OBE-176): a case this watch opens on a booking of a Velexis source is reported to the platform: after the
// transaction that opened it has committed, the run publishes `supply.case_opened` through SupplyEventsProducer
// (supply-events.producer.ts), which reads the owner of the booking's supply id outside the tenant transaction and
// publishes nothing for an OTA's own source. A case that could not be reported (a platform read or Redis error) stays
// open and alerted; the run logs `bookings.case_opened_not_reported` with ids only and goes on with its other cases,
// since a later run does not open the case again; the run's counts stay as they were. Proposed (lead), made after the
// owner's go for wave 80 and named in the wave's report, where the owner may change it: the log line's name, and that a
// failed report neither fails the run nor is tried again. 2026-12-03: accepted with the owner's go for wave 81.
//
// N and H (A32) are named constants that wait for the owner (plan §8; OADR-0020 item 7, proposed): N =
// PAID_UNTICKETED_AFTER_MS here, 30 minutes; H, 24 hours, is OPEN_CASE_AGE_MAX of deploy/scripts/healthcheck.sh. The
// owner sets neither with the go for wave 77. Which ticketing answers open a case at once (OBE-171 to OBE-173) and the
// cases of PADR-0021 item 8 (OBE-198) are not built here.
//
// Accepted with the owner's go for wave 77 on 2026-11-30 (ADR-0030 item 26): the watch after N minutes and the daily
// alert (OADR-0020 item 9, that part), the watchdog half of A34 and A32 only as these named constants; the block's
// note of 2026-11-25 (the readiness member, the check in healthcheck.sh, the Redis store and the threshold H).
// Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change
// it: the class and constant names, the batch of 100, a transaction per case with the re-check under the booking's key
// share lock, the alert's kind `paid_unticketed` in its dedupe key and its text, the log line's name, the removal of
// a gone tenant's member, and that both environments' bookings are watched. 2026-12-01: accepted with the owner's go
// for wave 78.
import { Inject, Injectable } from "@nestjs/common";
import type { Job } from "bullmq";
import type { Redis } from "ioredis";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { Clock } from "../common/clock";
import { redisKeys } from "../common/redis/redis.keys";
import { REDIS_CLIENT } from "../common/redis/redis.module";
import { TenantJob, type TenantJobHandler, type TenantJobOutcome } from "../jobs/fan-out";
import { scheduleById } from "../jobs/schedulers";
import { SupplyEngine, UnknownSourceError } from "../supply/engine";
import type { SupplierCapabilities } from "../supply/interface";
import { PlatformCache } from "../tenancy/platform-cache";
import type { PlatformTenant } from "../tenancy/platform-read.types";
import { TenantTx, type TenantTransaction } from "../tenancy/tenant-tx";
import { BookingsRepository } from "./bookings.repository";
import { StaffAlerts } from "./staff-alerts";
import { SupplyEventsProducer } from "./supply-events.producer";
import { SupplierOrdersRepository, type PaidUnticketedOrder } from "./supplier-orders.repository";

/** The schedule and job name (jobs/schedulers.ts). */
export const PAID_UNTICKETED_WATCH_JOB = "supply.paid_unticketed_watch";

/**
 * N (A32): captured money without a ticket this long after the capture opens a case. A named constant of 30 minutes
 * until the owner sets N (plan §8; OADR-0020 item 7, proposed).
 */
export const PAID_UNTICKETED_AFTER_MS = 30 * 60_000;

/** The cases one job alerts at most; a full batch continues with the next job. */
export const PAID_UNTICKETED_WATCH_BATCH = 100;

/** The kind of the open-case mark this watch sets, and of its staff alert (the dedupe key's third part). */
export const PAID_UNTICKETED_CASE = "paid_unticketed" as const;

const DAY_MS = 24 * 60 * 60_000;

/** The start (00:00 UTC) of the UTC day of `instant`. */
export function utcDayStart(instant: Date): Date {
  return new Date(Math.floor(instant.getTime() / DAY_MS) * DAY_MS);
}

/** True for a source that tickets later and is paid from a supplier balance: the watch follows it (A34). */
export function watchesTicketing(capabilities: Pick<SupplierCapabilities, "ticketing">): boolean {
  return capabilities.ticketing.issuance === "later" && capabilities.ticketing.payment === "supplier_balance";
}

/**
 * The dedupe key of the alert of booking `bookingId`'s open case on the UTC day of `now`: one alert per case and UTC
 * day (`notifications_dedupe_uq`), however many runs of that day find it.
 */
export const paidUnticketedAlertKey = (bookingId: string, now: Date): string =>
  `staff.manual_review:${bookingId}:${PAID_UNTICKETED_CASE}:${now.toISOString().slice(0, 10)}`;

/**
 * The text of the alert: neutral words (no supplier, account or balance is named), the booking's reference, when the
 * case opened, and what staff should do.
 */
export const paidUnticketedAlertReason = (reference: string, openedAt: Date): string =>
  `Booking ${reference} has a captured payment and still no ticket more than ` +
  `${PAID_UNTICKETED_AFTER_MS / 60_000} minutes after the capture; the case is open since ` +
  `${openedAt.toISOString()}. The traveller is owed the tickets or a full refund. Review the booking in the console ` +
  "and contact Velexis support. This alert repeats once a day while the booking has no ticket and the payment is " +
  "not refunded.";

/** What one run did: the cases found, those it opened and the alerts queued. */
export interface PaidUnticketedWatchCounts extends Readonly<Record<string, number>> {
  readonly cases: number;
  readonly opened: number;
  readonly alerts: number;
}

/** A tenant id as the platform writes it (`ten_` and a ULID): the members of `opencases:oldest`. */
const TENANT_ID = /^ten_[0-9A-HJKMNP-TV-Z]{26}$/;

@Injectable()
@TenantJob(PAID_UNTICKETED_WATCH_JOB)
export class PaidUnticketedWatchProcessor implements TenantJobHandler {
  constructor(
    private readonly tx: TenantTx,
    private readonly orders: SupplierOrdersRepository,
    private readonly bookings: BookingsRepository,
    private readonly alerts: StaffAlerts,
    private readonly engine: SupplyEngine,
    private readonly cache: PlatformCache,
    private readonly events: SupplyEventsProducer,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly clock: Clock,
    @InjectPinoLogger(PaidUnticketedWatchProcessor.name) private readonly logger: PinoLogger,
  ) {}

  /** One run for the job's tenant (the runner opened its context): see the file header. */
  async run(tenant: PlatformTenant, job: Job): Promise<TenantJobOutcome> {
    const now = this.clock.now();
    const capturedBy = new Date(now.getTime() - PAID_UNTICKETED_AFTER_MS);
    const notAlertedSince = utcDayStart(now);
    const { watched, due } = await this.tx.run(async (trx) => {
      const suppliers = await this.orders.paidUnticketedSuppliers(trx, capturedBy);
      const followed = suppliers.filter((supplier) => this.watches(supplier));
      const found = await this.orders.paidUnticketedOrders(trx, {
        suppliers: followed,
        capturedBy,
        notAlertedSince,
        limit: PAID_UNTICKETED_WATCH_BATCH,
      });
      return { watched: followed, due: found };
    });

    let opened = 0;
    let alerts = 0;
    for (const candidate of due) {
      const outcome = await this.tx.run((trx) =>
        this.alertCase(trx, tenant, candidate, { now, capturedBy, notAlertedSince }),
      );
      opened += outcome.opened ? 1 : 0;
      alerts += outcome.alerted ? 1 : 0;
      if (outcome.opening !== undefined) {
        // After the commit (OBE-176): report the case to the platform, for a Velexis source only.
        await this.reportOpened(tenant, job, outcome.opening);
      }
    }

    const oldest = await this.tx.run((trx) => this.orders.oldestOpenCase(trx, watched));
    await this.keepOldest(tenant.id, oldest);
    const counts: PaidUnticketedWatchCounts = { cases: due.length, opened, alerts };
    return { more: due.length >= PAID_UNTICKETED_WATCH_BATCH, counts };
  }

  /** Whether the engine's declaration of `supplier`'s source has it ticket later, paid from a supplier balance. */
  private watches(supplier: string): boolean {
    try {
      return watchesTicketing(this.engine.capabilitiesOf({ supplier }));
    } catch (error) {
      if (error instanceof UnknownSourceError) {
        // No registered adapter: the reconcile scan reports the booking (bookings.unknown_source).
        return false;
      }
      throw error;
    }
  }

  /**
   * One case in `trx`: the booking locked `FOR KEY SHARE`, the order asked again under the lock, then the open-case
   * mark (markOpenCase) and the day's staff alert. Answers whether this call opened the case and queued an alert.
   */
  private async alertCase(
    trx: TenantTransaction,
    tenant: PlatformTenant,
    candidate: PaidUnticketedOrder,
    run: { readonly now: Date; readonly capturedBy: Date; readonly notAlertedSince: Date },
  ): Promise<{
    readonly opened: boolean;
    readonly alerted: boolean;
    /** The case this call opened, with its order as read under the lock (OBE-176: reported after the commit). */
    readonly opening?: { readonly order: PaidUnticketedOrder; readonly openedAt: Date };
  }> {
    await trx
      .selectFrom("bookings")
      .select("id")
      .where("id", "=", candidate.bookingId)
      .forKeyShare()
      .executeTakeFirst();
    const [order] = await this.orders.paidUnticketedOrders(trx, {
      suppliers: [candidate.supplier],
      capturedBy: run.capturedBy,
      notAlertedSince: run.notAlertedSince,
      orderId: candidate.orderId,
      limit: 1,
    });
    if (order === undefined) {
      // Ticketed, refunded or alerted since the read: nothing to do for this case today.
      return { opened: false, alerted: false };
    }
    const mark = await this.orders.markOpenCase(trx, order.orderId, {
      kind: PAID_UNTICKETED_CASE,
      at: run.now,
    });
    if (mark.opened) {
      this.logger.warn(
        { bookingId: order.bookingId, orderId: order.orderId, capturedAt: order.capturedAt.toISOString() },
        "bookings.paid_unticketed_case_opened",
      );
    }
    const alerted = await this.alerts.send(trx, {
      settings: await this.bookings.settings(trx),
      fallbackLocale: tenant.defaultLocale,
      booking: { id: order.bookingId, reference: order.reference },
      dedupeKey: paidUnticketedAlertKey(order.bookingId, run.now),
      reason: paidUnticketedAlertReason(order.reference, mark.openedAt),
    });
    return mark.opened
      ? { opened: true, alerted, opening: { order, openedAt: mark.openedAt } }
      : { opened: false, alerted };
  }

  /**
   * Reports a case this run opened with `supply.case_opened` (OBE-176), outside the tenant transaction; true when a
   * message was published. A failure is logged with ids only and does not fail the run (see the file header).
   */
  private async reportOpened(
    tenant: PlatformTenant,
    job: Pick<Job, "id" | "name">,
    opening: { readonly order: PaidUnticketedOrder; readonly openedAt: Date },
  ): Promise<boolean> {
    const { order, openedAt } = opening;
    try {
      const event = await this.events.caseOpened({
        tenantId: tenant.id,
        requestId: job.id ?? job.name,
        booking: {
          id: order.bookingId,
          supplier: order.supplier,
          supplyId: order.supplyId,
          environment: order.environment,
        },
        kind: PAID_UNTICKETED_CASE,
        openedAt,
        capturedAt: order.capturedAt,
      });
      return event !== null;
    } catch (error) {
      this.logger.error(
        { bookingId: order.bookingId, orderId: order.orderId, err: error },
        "bookings.case_opened_not_reported",
      );
      return false;
    }
  }

  /**
   * Keeps the opening time of the tenant's oldest open case in `opencases:oldest` (its member removed when it has
   * none), the key's lifetime renewed, in one MULTI; then removes the members of tenants that are gone or no longer a
   * target of the schedule. A Redis error fails the job, which BullMQ tries again.
   */
  private async keepOldest(tenantId: string, oldest: Date | null): Promise<void> {
    const key = redisKeys.openCases();
    const batch = this.redis.multi();
    if (oldest === null) {
      batch.zrem(key.key, tenantId);
    } else {
      batch.zadd(key.key, oldest.getTime(), tenantId);
    }
    batch.expire(key.key, key.ttlSeconds);
    const results = await batch.exec();
    const failed = (results ?? []).find(([error]) => error !== null);
    if (results === null || failed !== undefined) {
      throw failed?.[0] ?? new Error("the MULTI of opencases:oldest was discarded");
    }
    const statuses: readonly string[] = scheduleById(PAID_UNTICKETED_WATCH_JOB)?.statuses ?? [];
    for (const member of await this.redis.zrange(key.key, 0, -1)) {
      if (member === tenantId) {
        continue;
      }
      const other = TENANT_ID.test(member) ? await this.cache.tenantById(member) : null;
      if (other === null || !statuses.includes(other.status)) {
        await this.redis.zrem(key.key, member);
      }
    }
  }
}
