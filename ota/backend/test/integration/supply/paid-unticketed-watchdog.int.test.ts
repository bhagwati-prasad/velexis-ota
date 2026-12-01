// The watchdog `supply.paid_unticketed_watch` (OBE-175; multi-supplier plan §4.10, money rule 7, plan key BM7-09;
// OADR-0020 item 9, the watch after N minutes and the daily alert) against PostgreSQL 16 and Redis 7, in the worker's
// module graph (`WorkerModule.forRoot`, as offers-purge.int.test.ts) on a clone of the @velexis/testing template
// (`tenant_alpha` provisioned) and a Redis database of its own:
//   - captured money without a ticket: nothing before N minutes after the capture, then one open-case mark (OBE-168's
//     markOpenCase, kind `paid_unticketed`) and one staff alert, and no second alert on the same UTC day;
//   - the daily repeat: one alert per UTC day while the case is open, its opening time kept;
//   - a ticketed or refunded booking gets no mark and no alert, and a case whose booking got its ticket stops alerting;
//   - the selection by capability: the fake source registered in the worker tickets later and is paid from a supplier
//     balance (`issuance: "later"`, `payment: "supplier_balance"`; the fake's default is `now` and `agency`), and an
//     Amadeus booking (even one with an order row), a fake source of the default capability and fake sources with
//     only one half of the capability (later but paid by the agency; now but from a supplier balance) are never marked;
//   - the readiness value: the worker's readiness reports the age of the oldest open case (`oldestOpenCaseSeconds`),
//     read from `opencases:oldest`: the tenant's oldest case of three, its opening time kept by later runs, the next one
//     once the oldest is ticketed, the last one once the second is refunded in full, and `null` once none is open.
// The fake source is registered in the worker's registry: a spy on `SupplyRegistry.adapter` answers the fake adapter
// for its supplier names, and the registry's own answer for any other, so the engine's `capabilitiesOf` reads the
// fake's declaration as it would an adapter's (the test's arrangement; no adapter of the fake ships). Its bookings write
// none of the three columns of tenant 0010's fence (`amadeus_order_id`, `ticketing_next_attempt_at`,
// `reconcile_until`). The platform rows are the tenant's inline (no supplier connection or source is needed: the watch
// reads the tenant's rows and the adapter's declaration only; the lead's ruling S18). Tenant rows are written through
// `tenantTx` as velexis_ota_app. The file plays the scheduler: it removes the schedulers at start-up and adds the
// `fan-out` job of an iteration itself, each at a minute of its own, with the time of `Clock` set to it.
import { getQueueToken } from "@nestjs/bullmq";
import type { INestApplicationContext } from "@nestjs/common";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
} from "@velexis/db";
import { createTestDatabase, FakeClock, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import type { Job, Queue } from "bullmq";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import {
  PAID_UNTICKETED_AFTER_MS,
  PAID_UNTICKETED_WATCH_JOB,
} from "../../../src/bookings/paid-unticketed-watch.processor";
import { SupplierOrdersRepository } from "../../../src/bookings/supplier-orders.repository";
import { Clock } from "../../../src/common/clock";
import { newId } from "../../../src/common/ids";
import { redisKeys } from "../../../src/common/redis/redis.keys";
import { loadWorkerConfig } from "../../../src/config";
import { HealthService } from "../../../src/health/health.service";
import { minuteBucket, tenantJobId, type TenantJobResult } from "../../../src/jobs/fan-out";
import { FAN_OUT_JOB } from "../../../src/jobs/schedulers";
import { SupplyRegistry, type RegisteredAdapter } from "../../../src/supply/registry/supply-registry";
import type { TenantTransaction } from "../../../src/tenancy/tenant-tx";
import { createWorkerApp, createWorkerLogger, WorkerModule } from "../../../src/worker.module";
import { testWorkerVariables } from "../../helpers/api-env";
import { MemorySink } from "../../helpers/log-sink";
import { useNextApplicationLoggerOutsideRequests } from "../../helpers/nest-pino";
import { FakeAdapter } from "../../supply/fake-adapter";

const SETUP_TIMEOUT_MS = 30_000;
const JOB_WAIT = { timeout: 6000, interval: 20 } as const;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const SCHEMA = "tenant_alpha";
const quietPoolLogger = { error: (): void => undefined };

/** The fake source the watch follows: it tickets later and is paid from a supplier balance. */
const WATCHED = new FakeAdapter({
  supplier: "fake",
  capabilities: {
    ticketing: { issuance: "later", payment: "supplier_balance", ticketNumbersMayBeAbsent: false },
  },
});
/** A fake source of the fake's default capability (tickets now, paid by the agency): never watched. */
const AGENCY = new FakeAdapter({ supplier: "fakeagency" });
/** A fake source that tickets later but is paid by the agency: never watched (both halves of the capability count). */
const LATER_AGENCY = new FakeAdapter({
  supplier: "fakelater",
  capabilities: { ticketing: { issuance: "later", payment: "agency", ticketNumbersMayBeAbsent: false } },
});
/** A fake source paid from a supplier balance that tickets in its answer: never watched. */
const NOW_BALANCE = new FakeAdapter({
  supplier: "fakebalance",
  capabilities: {
    ticketing: { issuance: "now", payment: "supplier_balance", ticketNumbersMayBeAbsent: false },
  },
});
const FAKES: ReadonlyMap<string, RegisteredAdapter> = new Map([
  [WATCHED.supplier, WATCHED],
  [AGENCY.supplier, AGENCY],
  [LATER_AGENCY.supplier, LATER_AGENCY],
  [NOW_BALANCE.supplier, NOW_BALANCE],
]);

let db: TestDatabase;
let redis: TestRedis;
let app: INestApplicationContext;
let migratorPool: ReturnType<typeof createPool>;
let migrator: Kysely<PlatformDatabase>;
let otaPool: ReturnType<typeof createPool>;
let tenantDb: TenantDb;
let queue: Queue;
let clock: FakeClock;
let tenantId: string;
const orders = new SupplierOrdersRepository();

/** A day far from today, so the file's iterations never meet a real one; each test takes a day of its own. */
const DAY = (index: number): Date => new Date(Date.UTC(2031, 2, 10 + 2 * index, 10, 0, 0));
const after = (start: Date, ms: number): Date => new Date(start.getTime() + ms);

beforeAll(async () => {
  db = await createTestDatabase();
  redis = await useRedis();
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: quietPoolLogger,
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-app",
    logger: quietPoolLogger,
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: tenantId, key: "alpha", name: "Alpha Travel", status: "active", plan_code: "early_access" })
    .execute();

  const config = loadWorkerConfig({
    ...testWorkerVariables(),
    APP_ENV: "test",
    DATABASE_URL: db.urlFor("ota"),
    DATABASE_PROVISIONER_URL: db.urlFor("provisioner"),
    REDIS_URL: redis.url,
  });
  useNextApplicationLoggerOutsideRequests();
  app = await createWorkerApp(
    WorkerModule.forRoot(config, { logger: createWorkerLogger(config, new MemorySink()) }),
  );
  await app.init();
  queue = app.get<Queue>(getQueueToken("ota-maintenance"));
  // The file plays the scheduler: no real iteration may run during a test.
  for (const scheduler of await queue.getJobSchedulers(0, -1)) {
    await queue.removeJobScheduler(scheduler.key);
  }
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await app?.close();
  await redis?.close();
  await migratorPool?.end();
  await otaPool?.end();
  await db?.drop();
});

beforeEach(() => {
  clock = new FakeClock(DAY(0));
  // restoreMocks undoes both spies after every test.
  vi.spyOn(app.get(Clock), "now").mockImplementation(() => clock.now());
  const registry = app.get(SupplyRegistry, { strict: false });
  const registered = registry.adapter.bind(registry);
  vi.spyOn(registry, "adapter").mockImplementation((supplier) => FAKES.get(supplier) ?? registered(supplier));
});

afterEach(async () => {
  // Every booking of a test ends ticketed, so the next test's cases are its own.
  await inTenant((trx) =>
    trx.updateTable("bookings").set({ status: "ticketed", ticketing_status: "issued" }).execute(),
  );
});

const inTenant = <T>(fn: (trx: TenantTransaction) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, SCHEMA, fn);

/** The job with this id once the worker finished it, completed. */
async function finished(id: string): Promise<Job> {
  let found: Job | undefined;
  await vi.waitFor(async () => {
    found = await queue.getJob(id);
    expect(found?.finishedOn, `job ${id}: ${found?.failedReason ?? "not finished"}`).toBeDefined();
  }, JOB_WAIT);
  if (found === undefined) {
    throw new Error(`job ${id} not found`);
  }
  expect(await found.getState(), `job ${id}: ${found.failedReason ?? ""}`).toBe("completed");
  return found;
}

/** One iteration of the schedule due at `at` (the clock set to it): its fan-out, then the tenant's job; its result. */
async function runWatch(at: Date): Promise<TenantJobResult> {
  clock.set(at);
  const fanOut = await queue.add(
    FAN_OUT_JOB,
    { task: PAID_UNTICKETED_WATCH_JOB },
    { prevMillis: at.getTime() },
  );
  await finished(fanOut.id ?? "");
  const job = await finished(tenantJobId(PAID_UNTICKETED_WATCH_JOB, tenantId, minuteBucket(at)));
  return job.returnvalue as TenantJobResult;
}

interface Booked {
  readonly bookingId: string;
  readonly orderId: string;
  readonly paymentId: string;
}

/**
 * A confirmed booking of `supplier` with its flight order and a Stripe payment captured at `capturedAt`. A booking of
 * any supplier but Amadeus writes none of the three columns of bookings_supplier_fence_ck (0010).
 */
async function book(supplier: string, capturedAt: Date): Promise<Booked> {
  const bookingId = newId("bkg");
  const paymentId = newId("pay");
  const departure = after(capturedAt, 30 * 24 * HOUR_MS);
  return inTenant(async (trx) => {
    await trx
      .insertInto("bookings")
      .values({
        id: bookingId,
        environment: "test",
        reference: newBookingReference(),
        status: "confirmed",
        ticketing_status: "pending",
        supplier,
        first_departure_at: departure,
        last_arrival_at: after(departure, 3 * HOUR_MS),
        currency: "EUR",
        net_amount: "400.00",
        total_amount: "440.00",
        amount_paid: "440.00",
        contact_email: "traveller@example.com",
        lead_last_name: "SAMPLE",
        created_at: capturedAt,
      })
      .execute();
    await trx
      .insertInto("payments")
      .values({
        id: paymentId,
        environment: "test",
        provider: "stripe",
        booking_id: bookingId,
        currency: "EUR",
        amount: "440.00",
        amount_authorized: "440.00",
        amount_captured: "440.00",
        status: "captured",
        authorized_at: capturedAt,
        captured_at: capturedAt,
        created_at: capturedAt,
      })
      .execute();
    const order = await orders.insertOrder(trx, {
      bookingId,
      supplier,
      supplyId: null,
      kind: "flight",
      now: capturedAt,
    });
    return { bookingId, orderId: order.id, paymentId };
  });
}

/** The order's open-case mark. */
const markOf = (orderId: string) =>
  inTenant(async (trx) => {
    const row = await orders.order(trx, orderId);
    return {
      kind: row?.openCaseKind,
      openedAt: row?.openCaseOpenedAt,
      lastAlertAt: row?.openCaseLastAlertAt,
    };
  });

/** The dedupe keys of the booking's alerts of this watch. */
const alertKeys = (bookingId: string) =>
  inTenant(async (trx) => {
    const rows = await trx
      .selectFrom("notifications")
      .select("dedupe_key")
      .where("booking_id", "=", bookingId)
      .where("dedupe_key", "like", `staff.manual_review:${bookingId}:paid_unticketed:%`)
      .orderBy("dedupe_key")
      .execute();
    return rows.map((row) => row.dedupe_key);
  });

/** The watch's counts of its run. */
const countsOf = (result: TenantJobResult) => (result.outcome === "done" ? result.counts : result);

describe("the watchdog supply.paid_unticketed_watch (OBE-175)", () => {
  it("[OBE-175 AC1] marks captured money without a ticket after N minutes once, alerts once, and nothing before N", async () => {
    const captured = DAY(0);
    const booked = await book(WATCHED.supplier, captured);

    // A minute before N: nothing.
    expect(countsOf(await runWatch(after(captured, PAID_UNTICKETED_AFTER_MS - MINUTE_MS)))).toEqual({
      cases: 0,
      opened: 0,
      alerts: 0,
    });
    expect(await markOf(booked.orderId)).toEqual({ kind: null, openedAt: null, lastAlertAt: null });
    expect(await alertKeys(booked.bookingId)).toEqual([]);

    // N minutes after the capture: one mark, one alert.
    const atN = after(captured, PAID_UNTICKETED_AFTER_MS);
    expect(countsOf(await runWatch(atN))).toEqual({ cases: 1, opened: 1, alerts: 1 });
    expect(await markOf(booked.orderId)).toEqual({
      kind: "paid_unticketed",
      openedAt: atN,
      lastAlertAt: atN,
    });
    expect(await alertKeys(booked.bookingId)).toEqual([
      `staff.manual_review:${booked.bookingId}:paid_unticketed:2031-03-10`,
    ]);

    // Later the same UTC day: no second mark and no second alert.
    expect(countsOf(await runWatch(after(atN, 2 * HOUR_MS)))).toEqual({ cases: 0, opened: 0, alerts: 0 });
    expect(await markOf(booked.orderId)).toEqual({
      kind: "paid_unticketed",
      openedAt: atN,
      lastAlertAt: atN,
    });
    expect(await alertKeys(booked.bookingId)).toHaveLength(1);

    // The watch wrote none of the fenced columns of the fake source's booking.
    const fenced = await inTenant((trx) =>
      trx
        .selectFrom("bookings")
        .select(["amadeus_order_id", "ticketing_next_attempt_at", "reconcile_until"])
        .where("id", "=", booked.bookingId)
        .executeTakeFirstOrThrow(),
    );
    expect(fenced).toEqual({
      amadeus_order_id: null,
      ticketing_next_attempt_at: null,
      reconcile_until: null,
    });
  });

  it("[OBE-175 AC1] repeats the alert once per UTC day while the case is open, keeping its opening time", async () => {
    const captured = DAY(1);
    const booked = await book(WATCHED.supplier, captured);
    const opened = after(captured, PAID_UNTICKETED_AFTER_MS);
    await runWatch(opened);

    const nextDay = new Date(Date.UTC(2031, 2, 13, 0, 1, 0));
    expect(countsOf(await runWatch(nextDay))).toEqual({ cases: 1, opened: 0, alerts: 1 });
    expect(countsOf(await runWatch(after(nextDay, 6 * HOUR_MS)))).toEqual({ cases: 0, opened: 0, alerts: 0 });
    expect(await markOf(booked.orderId)).toEqual({
      kind: "paid_unticketed",
      openedAt: opened,
      lastAlertAt: nextDay,
    });
    expect(await alertKeys(booked.bookingId)).toEqual([
      `staff.manual_review:${booked.bookingId}:paid_unticketed:2031-03-12`,
      `staff.manual_review:${booked.bookingId}:paid_unticketed:2031-03-13`,
    ]);

    // The booking gets its ticket: the next day brings no alert.
    await inTenant((trx) =>
      trx
        .updateTable("bookings")
        .set({ status: "ticketed", ticketing_status: "issued" })
        .where("id", "=", booked.bookingId)
        .execute(),
    );
    expect(countsOf(await runWatch(new Date(Date.UTC(2031, 2, 14, 0, 1, 0))))).toEqual({
      cases: 0,
      opened: 0,
      alerts: 0,
    });
    expect(await alertKeys(booked.bookingId)).toHaveLength(2);
  });

  it("[OBE-175 AC1] leaves a ticketed and a fully refunded booking alone", async () => {
    const captured = DAY(2);
    const ticketed = await book(WATCHED.supplier, captured);
    const refunded = await book(WATCHED.supplier, captured);
    await inTenant(async (trx) => {
      await trx
        .updateTable("bookings")
        .set({ status: "ticketed", ticketing_status: "issued" })
        .where("id", "=", ticketed.bookingId)
        .execute();
      await trx
        .updateTable("payments")
        .set({ amount_refunded: "440.00", status: "refunded" })
        .where("id", "=", refunded.paymentId)
        .execute();
    });

    expect(countsOf(await runWatch(after(captured, PAID_UNTICKETED_AFTER_MS + HOUR_MS)))).toEqual({
      cases: 0,
      opened: 0,
      alerts: 0,
    });
    for (const booked of [ticketed, refunded]) {
      expect(await markOf(booked.orderId)).toEqual({ kind: null, openedAt: null, lastAlertAt: null });
      expect(await alertKeys(booked.bookingId)).toEqual([]);
    }
  });

  it("[OBE-175 AC2] selects by capability: an Amadeus booking and a source that tickets now are never marked", async () => {
    const captured = DAY(3);
    const amadeus = await book("amadeus", captured);
    const agency = await book(AGENCY.supplier, captured);
    // Each half of the capability alone is not enough: later but paid by the agency, or now from a supplier balance.
    const laterAgency = await book(LATER_AGENCY.supplier, captured);
    const nowBalance = await book(NOW_BALANCE.supplier, captured);
    const watched = await book(WATCHED.supplier, captured);

    expect(countsOf(await runWatch(after(captured, PAID_UNTICKETED_AFTER_MS + MINUTE_MS)))).toEqual({
      cases: 1,
      opened: 1,
      alerts: 1,
    });
    expect((await markOf(watched.orderId)).kind).toBe("paid_unticketed");
    for (const booked of [amadeus, agency, laterAgency, nowBalance]) {
      expect(await markOf(booked.orderId)).toEqual({ kind: null, openedAt: null, lastAlertAt: null });
      expect(await alertKeys(booked.bookingId)).toEqual([]);
    }
  });

  it("[OBE-175 AC3] reports the age of the oldest open case in the worker's readiness, null once it is closed", async () => {
    const captured = DAY(4);
    // Three cases of the tenant, captured an hour apart: the tenant's member holds the oldest opening time, a ticket or
    // a full refund closes a case, and the next one's opening time takes its place.
    const first = await book(WATCHED.supplier, captured);
    const second = await book(WATCHED.supplier, after(captured, HOUR_MS));
    const third = await book(WATCHED.supplier, after(captured, 2 * HOUR_MS));
    const health: HealthService = app.get(HealthService, { strict: false });
    const key = redisKeys.openCases();
    const opened = after(captured, PAID_UNTICKETED_AFTER_MS);
    const secondOpened = after(opened, HOUR_MS);
    const thirdOpened = after(opened, 2 * HOUR_MS);
    const ticket = (bookingId: string) =>
      inTenant((trx) =>
        trx
          .updateTable("bookings")
          .set({ status: "ticketed", ticketing_status: "issued" })
          .where("id", "=", bookingId)
          .execute(),
      );
    await runWatch(opened);
    await runWatch(secondOpened);
    await runWatch(thirdOpened);

    expect((await markOf(third.orderId)).openedAt).toEqual(thirdOpened);
    // Later runs keep the opening time of the oldest case.
    expect(await redis.client.zscore(key.key, tenantId)).toBe(String(opened.getTime()));
    expect(await redis.client.ttl(key.key)).toBeGreaterThan(key.ttlSeconds - 60);
    clock.set(after(opened, 2 * HOUR_MS + 5000));
    const ready = await health.ready();
    expect(ready).toMatchObject({
      ready: true,
      body: { status: "ok", oldestOpenCaseSeconds: 2 * 60 * 60 + 5 },
    });

    // The oldest booking gets its ticket: the next run keeps the second case's opening time.
    await ticket(first.bookingId);
    await runWatch(after(opened, 3 * HOUR_MS));
    expect(await redis.client.zscore(key.key, tenantId)).toBe(String(secondOpened.getTime()));
    expect((await health.ready()).body.oldestOpenCaseSeconds).toBe(2 * 60 * 60);

    // The second is refunded in full: the next run keeps the third case's opening time.
    await inTenant((trx) =>
      trx
        .updateTable("payments")
        .set({ amount_refunded: "440.00", status: "refunded" })
        .where("id", "=", second.paymentId)
        .execute(),
    );
    await runWatch(after(opened, 4 * HOUR_MS));
    expect(await redis.client.zscore(key.key, tenantId)).toBe(String(thirdOpened.getTime()));
    expect((await health.ready()).body.oldestOpenCaseSeconds).toBe(2 * 60 * 60);

    // The last gets its ticket: the next run removes the tenant's member, and the readiness says none is open.
    await ticket(third.bookingId);
    await runWatch(after(opened, 5 * HOUR_MS));
    expect(await redis.client.zscore(key.key, tenantId)).toBeNull();
    expect((await health.ready()).body.oldestOpenCaseSeconds).toBeNull();
  });
});
