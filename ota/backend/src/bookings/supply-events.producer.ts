// The supply reports of the OTA worker on `platform-tenant-events` (multi-supplier plan §4.13, "The existing queue to
// the platform"; PADR-0021 item 5; packages/api-types/src/jobs/supply-events.ts). OBE-176 adds `supply.case_opened`;
// X-066 adds `supply.balance_refused` to this one producer module (the lead's ruling S17).
//
// `supply.case_opened` (OADR-0020 item 9, the part OBE-176 builds; accepted with the owner's go for wave 80 on
// 2026-12-02, ADR-0030 item 26): published after the commit that opened a case, never inside the tenant transaction,
// and only for a booking of a Velexis source: the owner of the booking's supply id is read with OBE-148's helper
// `supplySourceLabelOf` through the platform cache (the id's source, current or retired, with the booking's
// environment and supplier); a booking on the OTA's own source, one without a supply id and one whose source cannot be
// told publish nothing (plan §4.13: "never for a booking on an OTA's own account"). The message is validated with
// `validateJob` before `queue.add`, on the report envelope (`jobId: null`), with a fixed BullMQ job id per case
// (`supply.case_opened-<tenant>-<booking>-<kind>`; BullMQ refuses a custom id with `:`), so a second add of the same
// case while BullMQ keeps the first adds nothing. Its request id is the run's (the BullMQ job id of the watch), with each character the envelope's request id
// does not allow replaced by `-`. Callers today: the watchdog `supply.paid_unticketed_watch` (OBE-175); OBE-173 and
// OBE-178 call it for the cases they open. Proposed (lead), made after the owner's go for wave 80 and named in the
// wave's report, where the owner may change it: the class's and method's names, the BullMQ job id's form, the request
// id's form, and that a case whose message cannot be published stays open without a message (the caller logs it).
// 2026-12-03: accepted with the owner's go for wave 81.
import { InjectQueue } from "@nestjs/bullmq";
import { Injectable } from "@nestjs/common";
import {
  JOB_CONTRACT_VERSION,
  validateJob,
  type SupplyCaseKind,
  type SupplyCaseOpenedEvent,
  type SupplyEventEnvironment,
} from "@velexis/api-types/jobs";
import type { Queue } from "bullmq";
import { Clock } from "../common/clock";
import { PLATFORM_TENANT_EVENTS } from "../common/queues/queue-names";
import { supplySourceLabelOf, type SupplyIdReads } from "../supply/registry/supply-label";
import { PlatformCache } from "../tenancy/platform-cache";
import { openCaseDeadlineOf } from "./supplier-orders.repository";

/** A case that has just opened on a booking (its commit is done). */
export interface OpenedCase {
  readonly tenantId: string;
  /** The run or request that opened it, for log correlation. */
  readonly requestId: string;
  readonly booking: {
    readonly id: string;
    /** The booking's source (`bookings.supplier`, `bookings.supply_id`). */
    readonly supplier: string;
    readonly supplyId: string | null;
    readonly environment: string;
  };
  readonly kind: SupplyCaseKind;
  readonly openedAt: Date;
  /** The capture the deadline of a `paid_unticketed` case counts from; null for an `order_unknown` case. */
  readonly capturedAt: Date | null;
}

/** The fixed BullMQ job id of a case's `supply.case_opened`: one per tenant, booking and kind. */
export const caseOpenedJobId = (tenantId: string, bookingId: string, kind: SupplyCaseKind): string =>
  `supply.case_opened-${tenantId}-${bookingId}-${kind}`;

/** A request id the envelope accepts (`^[A-Za-z0-9._-]{8,128}$`): other characters become `-`. */
export function envelopeRequestId(requestId: string): string {
  const safe = requestId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 128);
  return safe.length >= 8 ? safe : safe.padEnd(8, "-");
}

const ENVIRONMENTS: readonly string[] = ["test", "live"];

@Injectable()
export class SupplyEventsProducer {
  private readonly reads: SupplyIdReads;

  constructor(
    @InjectQueue(PLATFORM_TENANT_EVENTS) private readonly queue: Queue,
    cache: PlatformCache,
    private readonly clock: Clock,
  ) {
    this.reads = cache;
  }

  /**
   * Publishes `supply.case_opened` for a case of a Velexis source, after the commit that opened it; answers the
   * message, or null when the booking's source is not Velexis's (or cannot be told) and nothing is published. A
   * platform read or Redis error rejects, and the caller decides (see the file header).
   */
  async caseOpened(opened: OpenedCase): Promise<SupplyCaseOpenedEvent | null> {
    const { booking } = opened;
    if (booking.supplyId === null || !ENVIRONMENTS.includes(booking.environment)) {
      return null;
    }
    const source = await supplySourceLabelOf(this.reads, opened.tenantId, {
      supplyId: booking.supplyId,
      supplier: booking.supplier,
      environment: booking.environment,
    });
    if (source === null || !source.velexis) {
      return null;
    }
    const event: SupplyCaseOpenedEvent = {
      v: JOB_CONTRACT_VERSION,
      name: "supply.case_opened",
      jobId: null,
      tenantId: opened.tenantId,
      requestedAt: this.clock.now().toISOString(),
      requestId: envelopeRequestId(opened.requestId),
      payload: {
        environment: booking.environment as SupplyEventEnvironment,
        bookingId: booking.id,
        supplyId: booking.supplyId,
        kind: opened.kind,
        openedAt: opened.openedAt.toISOString(),
        deadlineAt: openCaseDeadlineOf(opened.kind, opened.openedAt, opened.capturedAt).toISOString(),
      },
    };
    validateJob(event.name, event);
    await this.queue.add(event.name, event, {
      jobId: caseOpenedJobId(opened.tenantId, booking.id, opened.kind),
    });
    return event;
  }
}
