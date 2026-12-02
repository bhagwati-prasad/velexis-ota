// The job schedulers of the OTA worker (OBE-024; OADR-0014 point 1, ota/docs/architecture.md §6, ADR-0009 item 8).
// Every schedule of the architecture's table is declared here, in code, and the worker registers them with BullMQ's
// `upsertJobScheduler` when it starts: one scheduler per schedule on `ota-maintenance`, whose id is the schedule's id
// (`offers.purge`). Each iteration adds one small `fan-out` job (`{task: "<schedule id>"}`); the maintenance processor
// (fan-out.ts) lists the schedule's target tenants and enqueues one `<schedule id>` job per tenant, with a
// deterministic id, which the module that owns the work handles (`@TenantJob("<schedule id>")`). Schedules join this
// list with the task that adds their work (M3: notifications.sweep with OBE-030, payments.authorisation_watch with
// OBE-040, ticketing.scan with OBE-044, bookings.reconcile_scan with OBE-043, bookings.sync_scan with OBE-045,
// refunds.sweep with FIX-W27-FOLLOWUPS, checkouts.expire and retention.daily with OBE-056; M4: queues.poll with
// OBE-065; M6: customers.erase with OBE-087; M7: supply.paid_unticketed_watch with OBE-175, the backend's first
// schedule of M7, so `ScheduleDefinition.milestone` takes `M7` since then (the lead's ruling S15; OBE-173 adds the
// next).
//
// Target tenants (OADR-0014 point 4): a schedule names the statuses it runs for, `active` and possibly `suspended`
// (suspended tenants keep their obligations to paid travellers, but nothing that starts new supplier activity runs for
// them); `provisioning`, `failed`, `deprovisioning` and `deleted` tenants are never targets, and the types say so.
//
// Registration happens at start-up, after the BullMQ connection's first attempt: when Redis answers, the worker
// registers the schedulers before it reports itself started, so its start-up log names them (`scheduler.registered`,
// with the ids registered and removed); while Redis is down it starts anyway (its health port must answer) and the
// registration continues in the background, once BullMQ is connected. A scheduler left in Redis by an earlier
// release whose schedule no longer exists is removed. Each scheduler keeps exactly one waiting job (BullMQ adds the
// next iteration when a worker takes the current one), so nothing piles up while the worker is stopped.
import { InjectQueue } from "@nestjs/bullmq";
import {
  Inject,
  Injectable,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from "@nestjs/common";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { KEEP_COMPLETED_MAINTENANCE_JOBS, OTA_QUEUE } from "../common/queues/queue-names";
import { REDIS_BULLMQ_CONNECTION } from "../common/redis/redis.module";

/** The tenant statuses a schedule may target (OADR-0014 points 1 and 4). */
export const FAN_OUT_STATUSES = ["active", "suspended"] as const;
export type FanOutStatus = (typeof FAN_OUT_STATUSES)[number];

/** One schedule of architecture §6. */
export interface ScheduleDefinition {
  /**
   * The scheduler id, the task of its fan-out jobs and the name of its per-tenant jobs, e.g. `offers.purge`: lower
   * case words joined by dots or underscores, never a `:` (the job ids `<task>:<tenantId>:<minute bucket>` and
   * BullMQ's `repeat:<scheduler id>:<millis>` have exactly three parts).
   */
  readonly id: string;
  /** A cron pattern (minute hour day-of-month month day-of-week), evaluated in UTC. */
  readonly pattern: string;
  /** The milestone that adds the schedule's work. */
  readonly milestone: "M2" | "M3" | "M4" | "M6" | "M7";
  /** The statuses of the tenants it runs for (the per-task filter): `active`, and `suspended` where it applies. */
  readonly statuses: readonly FanOutStatus[];
  /** What it does, as architecture §6 says. */
  readonly description: string;
}

/** The time zone of every pattern: architecture §6 gives the times in UTC. */
export const SCHEDULE_TIME_ZONE = "UTC";

/** The name of the job each scheduler iteration adds: the fan-out of its schedule. */
export const FAN_OUT_JOB = "fan-out";

/** The payload of a `fan-out` job: the schedule id, nothing else. */
export interface FanOutJobData {
  readonly task: string;
}

const SCHEDULE_ID = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

/** Checks and freezes a schedule definition; a malformed one is a programming error and stops the module load. */
function schedule(definition: ScheduleDefinition): ScheduleDefinition {
  if (!SCHEDULE_ID.test(definition.id)) {
    throw new TypeError(`schedule ${JSON.stringify(definition.id)}: the id must be dotted lower-case words`);
  }
  if (
    definition.statuses.length === 0 ||
    definition.statuses.some((status) => !FAN_OUT_STATUSES.includes(status))
  ) {
    throw new TypeError(
      `schedule ${definition.id}: statuses must be a non-empty list of active and suspended`,
    );
  }
  return Object.freeze({ ...definition, statuses: Object.freeze([...new Set(definition.statuses)]) });
}

/** The schedules of architecture §6 that this release runs, in the order of its table. */
export const OTA_SCHEDULES: readonly ScheduleDefinition[] = Object.freeze([
  schedule({
    id: "offers.purge",
    pattern: "*/15 * * * *",
    milestone: "M2",
    // Housekeeping of the tenant's own tables: it starts no supplier activity, so suspended tenants are purged too.
    statuses: ["active", "suspended"],
    description:
      "Delete expired searches (with their offers, upsells and priced offers) unless a checkout references one of their priced offers",
  }),
  schedule({
    id: "notifications.sweep",
    pattern: "* * * * *",
    milestone: "M3",
    // The e-mails of a suspended OTA's existing bookings and accounts are still sent (OADR-0014 point 4).
    statuses: ["active", "suspended"],
    description:
      "Enqueue notify {tenantId} for each tenant with a due outbox row (a lost enqueue, a retry that became due, an abandoned claim)",
  }),
  schedule({
    id: "payments.authorisation_watch",
    pattern: "15 6 * * *",
    milestone: "M3",
    // The authorisations of a suspended OTA's bookings lapse all the same (OADR-0014 point 4, OADR-0008 point 6).
    statuses: ["active", "suspended"],
    description:
      "Alert staff, once per payment, about authorised, uncaptured Stripe payments whose authorisation is older than 5 days",
  }),
  schedule({
    id: "ticketing.scan",
    pattern: "*/5 * * * *",
    milestone: "M3",
    // Issuance retries continue for a suspended OTA's paid bookings (OADR-0008 point 8, OADR-0014 point 4).
    statuses: ["active", "suspended"],
    description:
      "Enqueue ticketing.issue {tenantId, bookingId} for each booking whose issuance retry is due or whose claim was abandoned (bookings/ticketing.processor.ts)",
  }),
  schedule({
    id: "bookings.reconcile_scan",
    pattern: "* * * * *",
    milestone: "M3",
    // A suspended OTA's pending bookings are decided all the same: their authorisation is captured or released
    // (OADR-0003 point 5, OADR-0014 point 4).
    statuses: ["active", "suspended"],
    description:
      "Adopt pending bookings claimed more than 2 minutes ago without reconcile_until, then enqueue booking.reconcile {tenantId, bookingId} for each pending booking with reconcile_until that is not decided yet (bookings/reconcile.processor.ts)",
  }),
  schedule({
    id: "bookings.sync_scan",
    pattern: "*/10 * * * *",
    milestone: "M3",
    // Booking sync continues for a suspended OTA's paid bookings (OADR-0008 point 8, OADR-0014 point 4).
    statuses: ["active", "suspended"],
    description:
      "Enqueue booking.sync {tenantId, bookingId} for the 20 oldest synced active bookings with an order whose trip is not over, not synced for 6 hours (1 hour in the 24 hours before the ticketing deadline of one that waits for tickets) nor claimed for 30 minutes (bookings/booking-sync.processor.ts)",
  }),
  schedule({
    id: "refunds.sweep",
    pattern: "*/5 * * * *",
    milestone: "M3",
    // A suspended OTA's refunds are sent all the same (OADR-0014 point 4).
    statuses: ["active", "suspended"],
    description:
      "Enqueue refund.submit {tenantId, id} again, with its own job id refund-submit-<rfd_id>, for the refunds still pending and unclaimed 5 minutes after their request (a lost enqueue), 100 per job, oldest first, a full batch continuing with the next (payments/refunds-sweep.processor.ts)",
  }),
  schedule({
    id: "checkouts.expire",
    pattern: "* * * * *",
    milestone: "M3",
    // A suspended OTA's checkouts expire all the same, and their authorisations are released (OADR-0014 point 4).
    statuses: ["active", "suspended"],
    description:
      "Expire at most 50 open or payment_pending checkouts past expires_at per job, oldest first, skipping a checkout held by a booking (pending: OADR-0003 point 10), and enqueue payment.void {tenantId, id} for the voidable Stripe payments of expired checkouts that pay for no order (checkout/checkout-expiry.processor.ts)",
  }),
  schedule({
    id: "retention.daily",
    pattern: "35 3 * * *",
    milestone: "M3",
    // Housekeeping of the tenant's own tables: it starts no supplier activity, and a suspended OTA's jobs (the
    // reconciliation, the sync, the e-mails of its paid bookings) still write them, so they are purged too.
    statuses: ["active", "suspended"],
    description:
      "Delete, in batches of 1 000, supplier_requests older than 90 days, queue_snapshots older than 30 days, expired idempotency_keys, and customer sessions, password reset tokens and booking access tokens expired more than 7 days ago; never bookings, payments, refunds, events, documents or staff actions (jobs/retention.processor.ts)",
  }),
  schedule({
    id: "queues.poll",
    pattern: "*/15 * * * *",
    milestone: "M4",
    // A Queue List read is new supplier activity: a suspended OTA's queues are not polled (OADR-0014 point 4).
    statuses: ["active"],
    description:
      "Read each monitored queue of the tenant's active Amadeus connections (platform.supplier_connections.monitored_queues, test and live) with Queue List and store one queue_snapshots row per queue, 5 queues per job (console/queue-poller.processor.ts)",
  }),
  schedule({
    id: "customers.erase",
    // Hourly, with a cut-off of 30 days less one hour and five minutes: the erasure lands before the erasureDueBy that
    // account.delete promised (deletion + 30 days), where a daily run could land up to a day after it (lead decision
    // (5f) of 2026-11-05, FIX-W43-OTA), even when a run starts late or works through a batch slowly (the five
    // minutes, lead decision (7b) of 2026-11-05, second set, FIX-W44-OTA).
    pattern: "50 * * * *",
    milestone: "M6",
    // The erasure is owed to the deleted customers and touches the tenant's own tables only: it starts no supplier
    // activity, so a suspended OTA's deleted customers are erased too (OADR-0014 point 4).
    statuses: ["active", "suspended"],
    description:
      "Erase the customers deleted (account.delete) 30 days less one hour and five minutes ago or more, so before their erasureDueBy, 100 per job, oldest deletion first, each in a transaction of its own: their checkouts, bookings and payments are detached (customer_id NULL, amounts and references kept; each booking gets a customer.erased event, so no e-mail verification attaches it again), the travellers, contacts and special requests of their checkouts that never became bookings are deleted and those checkouts' IP address and metadata cleared, their account e-mails lose the address and variables, their saved travellers, preferences, data exports, sessions, reset tokens, consents and identities are deleted, and so is the customer row (db README §7; account/erasure.service.ts)",
  }),
  schedule({
    id: "supply.paid_unticketed_watch",
    // Every 5 minutes, so a case opens at most 5 minutes after N; the daily alert is once per case and UTC day,
    // whatever the pattern (OBE-175). The pattern is Proposed (lead), made after the owner's go for wave 77 and named
    // in the wave's report, where the owner may change it. 2026-12-01: accepted with the owner's go for wave 78.
    pattern: "*/5 * * * *",
    milestone: "M7",
    // Captured money without a ticket is owed to the travellers of a suspended OTA too, and the watch reads the
    // tenant's own rows only: it starts no supplier activity (OADR-0014 point 4).
    statuses: ["active", "suspended"],
    description:
      "Mark the open case (SupplierOrdersRepository.markOpenCase, kind paid_unticketed) of each booking whose source tickets later and is paid from a supplier balance (by capability, never by supplier name) and that holds captured money without a ticket N minutes after the capture (N = 30, a named constant until the owner sets it), 100 per job, alert staff once per case and UTC day while it lasts, and keep the opening time of the tenant's oldest open case in the Redis sorted set opencases:oldest for the worker's readiness (bookings/paid-unticketed-watch.processor.ts)",
  }),
]);

if (new Set(OTA_SCHEDULES.map((definition) => definition.id)).size !== OTA_SCHEDULES.length) {
  throw new TypeError("OTA_SCHEDULES: two schedules share an id");
}

/** The schedule with this id, or `undefined`. */
export function scheduleById(id: string): ScheduleDefinition | undefined {
  return OTA_SCHEDULES.find((definition) => definition.id === id);
}

/** The queue methods the registration uses: a BullMQ `Queue`, or a test double. */
export type SchedulerQueue = Pick<Queue, "upsertJobScheduler" | "removeJobScheduler" | "getJobSchedulers">;

/** What a registration did, by schedule id. */
export interface ScheduleRegistration {
  /** Upserted: every schedule of the list. */
  readonly registered: readonly string[];
  /** Schedulers found in Redis that are not in the list any more. */
  readonly removed: readonly string[];
}

/**
 * Upserts a scheduler for every schedule of `definitions` (its id, its UTC cron pattern, and a `fan-out` job template
 * with `{task: id}` and the queue's default job options, but completed jobs kept an hour as every job of
 * `ota-maintenance`: KEEP_COMPLETED_MAINTENANCE_JOBS, OBE-101) and removes every scheduler of the queue that is not one
 * of them. Upserting an unchanged scheduler keeps its waiting job.
 */
export async function registerSchedules(
  queue: SchedulerQueue,
  definitions: readonly ScheduleDefinition[],
): Promise<ScheduleRegistration> {
  const registered: string[] = [];
  for (const definition of definitions) {
    const data: FanOutJobData = { task: definition.id };
    await queue.upsertJobScheduler(
      definition.id,
      { pattern: definition.pattern, tz: SCHEDULE_TIME_ZONE },
      { name: FAN_OUT_JOB, data, opts: { removeOnComplete: KEEP_COMPLETED_MAINTENANCE_JOBS } },
    );
    registered.push(definition.id);
  }
  const removed: string[] = [];
  for (const existing of await queue.getJobSchedulers(0, -1)) {
    if (!registered.includes(existing.key)) {
      await queue.removeJobScheduler(existing.key);
      removed.push(existing.key);
    }
  }
  return { registered, removed };
}

/** How long start-up waits at most for the BullMQ connection's first attempt, and then for the registration. */
export const REGISTRATION_WAIT_MS = 2500;
/** How long a shutting-down worker waits at most for a registration still under way. */
export const REGISTRATION_SETTLE_MS = 1000;

/** ioredis statuses in which a connection is waiting to reconnect, or closed: its first attempt is over. */
const CONNECTION_DOWN: ReadonlySet<string> = new Set(["reconnecting", "close", "end"]);

/** Waits for `promise` (which never rejects), for at most `ms`. */
async function within(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolveTimeout) => {
    timer = setTimeout(resolveTimeout, ms);
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How the first connection attempt of `connection` ended: `ready`, or `failed` (an error, the end of the connection,
 * or no answer within `timeoutMs`). A connection that is ready already, or waiting to reconnect, answers at once.
 */
export function firstAttempt(
  connection: Pick<Redis, "status" | "once" | "off">,
  timeoutMs: number = REGISTRATION_WAIT_MS,
): Promise<"ready" | "failed"> {
  if (connection.status === "ready") {
    return Promise.resolve("ready");
  }
  if (CONNECTION_DOWN.has(connection.status)) {
    return Promise.resolve("failed");
  }
  return new Promise((resolveAttempt) => {
    const timer = setTimeout(() => settle("failed"), timeoutMs);
    const ready = (): void => settle("ready");
    const failed = (): void => settle("failed");
    function settle(outcome: "ready" | "failed"): void {
      clearTimeout(timer);
      connection.off("ready", ready);
      connection.off("error", failed);
      connection.off("end", failed);
      resolveAttempt(outcome);
    }
    connection.once("ready", ready);
    connection.once("error", failed);
    connection.once("end", failed);
  });
}

/**
 * Registers OTA_SCHEDULES on `ota-maintenance` when the worker starts (WorkerModule, through JobsModule): see the file
 * header. Logs `scheduler.registered` (the ids registered and removed) or `scheduler.registration_failed`.
 */
@Injectable()
export class JobSchedulerRegistry implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private registration: Promise<void> | undefined;
  /** True once the registration talks to Redis: from then on a shutdown lets it finish first. */
  private started = false;
  private stopping = false;

  constructor(
    @InjectQueue(OTA_QUEUE.maintenance) private readonly queue: Queue,
    @Inject(REDIS_BULLMQ_CONNECTION) private readonly connection: Redis,
    @InjectPinoLogger(JobSchedulerRegistry.name) private readonly logger: PinoLogger,
  ) {}

  /** The registration of OTA_SCHEDULES, as the worker runs it at start. */
  register(): Promise<ScheduleRegistration> {
    return registerSchedules(this.queue, OTA_SCHEDULES);
  }

  async onApplicationBootstrap(): Promise<void> {
    this.registration = this.queue
      .waitUntilReady()
      .then(async () => {
        if (this.stopping) {
          return;
        }
        this.started = true;
        const result = await this.register();
        this.logger.info({ ...result }, "scheduler.registered");
      })
      .catch((error: unknown) => {
        // A shutdown that closes the queue while Redis is away ends the registration: not worth an error.
        if (!this.stopping) {
          this.logger.error({ err: error }, "scheduler.registration_failed");
        }
      });
    if ((await firstAttempt(this.connection)) === "ready") {
      await within(this.registration, REGISTRATION_WAIT_MS);
    }
  }

  /** Lets a registration under way finish before the queue closes, for at most REGISTRATION_SETTLE_MS. */
  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.registration !== undefined && this.started) {
      await within(this.registration, REGISTRATION_SETTLE_MS);
    }
  }
}
