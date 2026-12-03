// The watchdog `supply.paid_unticketed_watch` (OBE-175) with its collaborators faked: the time of the watch (N after the
// capture), the selection by capability (never by supplier name), the daily alert through markOpenCase and StaffAlerts,
// the re-check under the lock, the batch, and the opening time of the oldest open case in `opencases:oldest`, with the
// members of gone tenants removed. paid-unticketed-watchdog.int.test.ts runs it on PostgreSQL and Redis.
import { FakeClock } from "@velexis/testing";
import type { Job } from "bullmq";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter } from "../../test/supply/fake-adapter";
import { redisKeys } from "../common/redis/redis.keys";
import { scheduleById } from "../jobs/schedulers";
import { UnknownSourceError } from "../supply/engine";
import type { PlatformTenant } from "../tenancy/platform-read.types";
import {
  PAID_UNTICKETED_AFTER_MS,
  PAID_UNTICKETED_CASE,
  PAID_UNTICKETED_WATCH_BATCH,
  PAID_UNTICKETED_WATCH_JOB,
  PaidUnticketedWatchProcessor,
  paidUnticketedAlertKey,
  paidUnticketedAlertReason,
  utcDayStart,
  watchesTicketing,
} from "./paid-unticketed-watch.processor";
import type { PaidUnticketedOrder, PaidUnticketedQuery } from "./supplier-orders.repository";

const NOW = new Date("2027-03-10T12:00:00.000Z");
const TENANT_ID = "ten_01M4T9HVE0355QAKGD2AVSQWH1";
const OTHER_TENANT = "ten_01M4T9HVE0355QAKGD2AVSQWH2";
const GONE_TENANT = "ten_01M4T9HVE0355QAKGD2AVSQWH3";
const LATER = { issuance: "later", payment: "supplier_balance", ticketNumbersMayBeAbsent: false } as const;

const tenant = { id: TENANT_ID, defaultLocale: "en-GB" } as unknown as PlatformTenant;
const job = {} as Job;

function order(id: string, overrides: Partial<PaidUnticketedOrder> = {}): PaidUnticketedOrder {
  return {
    orderId: `bso_${id}`,
    bookingId: `bkg_${id}`,
    reference: `VX${id}`,
    supplier: "watched",
    supplyId: null,
    environment: "test",
    capturedAt: new Date(NOW.getTime() - 45 * 60_000),
    openCaseOpenedAt: null,
    openCaseLastAlertAt: null,
    ...overrides,
  };
}

interface Setup {
  readonly suppliers?: string[];
  readonly due?: PaidUnticketedOrder[];
  /** What the re-check under the lock answers for an order id; the order itself by default. */
  readonly recheck?: (orderId: string) => PaidUnticketedOrder | undefined;
  readonly oldest?: Date | null;
  readonly members?: string[];
  readonly tenants?: Record<string, { status: string } | null>;
  /** What the report of an opened case does (OBE-176): publishes by default. */
  readonly report?: () => Promise<unknown>;
  /** markOpenCase opens the case (the default) or finds it open. */
  readonly opens?: boolean;
}

/** The processor over fakes: the watched source `watched` tickets later from a supplier balance. */
function processorWith(setup: Setup = {}) {
  const due = setup.due ?? [];
  const sources: Record<string, FakeAdapter> = {
    watched: new FakeAdapter({ supplier: "watched", capabilities: { ticketing: LATER } }),
    agency: new FakeAdapter({ supplier: "agency" }),
    amadeus: new FakeAdapter({ supplier: "amadeus" }),
  };
  const engine = {
    capabilitiesOf: vi.fn(({ supplier }: { supplier: string }) => {
      const adapter = sources[supplier];
      if (adapter === undefined) {
        throw new UnknownSourceError(supplier);
      }
      return adapter.capabilities;
    }),
  };
  const lockQuery = {
    select: () => lockQuery,
    where: () => lockQuery,
    forKeyShare: () => lockQuery,
    executeTakeFirst: vi.fn(() => Promise.resolve(undefined)),
  };
  const trx = { selectFrom: vi.fn(() => lockQuery) };
  /** The order of the marks, the commits and the reports (OBE-176: a report follows its case's commit). */
  const calls: string[] = [];
  const tx = {
    run: vi.fn(async <T>(work: (t: unknown) => Promise<T>) => {
      const result = await work(trx);
      calls.push("commit");
      return result;
    }),
  };
  const orders = {
    paidUnticketedSuppliers: vi.fn(() => Promise.resolve(setup.suppliers ?? ["watched"])),
    paidUnticketedOrders: vi.fn((_trx: unknown, query: PaidUnticketedQuery) => {
      if (query.orderId !== undefined) {
        const found = (setup.recheck ?? ((id) => due.find((candidate) => candidate.orderId === id)))(
          query.orderId,
        );
        return Promise.resolve(found === undefined ? [] : [found]);
      }
      return Promise.resolve(due.slice(0, query.limit));
    }),
    markOpenCase: vi.fn((_trx: unknown, _orderId: string, mark: { kind: string; at: Date }) => {
      calls.push(`mark ${_orderId}`);
      return Promise.resolve({
        opened: setup.opens ?? true,
        kind: mark.kind,
        openedAt: mark.at,
        lastAlertAt: mark.at,
      });
    }),
    oldestOpenCase: vi.fn(() => Promise.resolve(setup.oldest ?? null)),
  };
  const bookings = { settings: vi.fn(() => Promise.resolve({ defaultLocale: "fr-FR" })) };
  const alerts = { send: vi.fn(() => Promise.resolve(true)) };
  const batch = {
    zadd: vi.fn(() => batch),
    zrem: vi.fn(() => batch),
    expire: vi.fn(() => batch),
    exec: vi.fn((): Promise<Array<[Error | null, unknown]>> => Promise.resolve([[null, 1]])),
  };
  const redis = {
    multi: vi.fn(() => batch),
    zrange: vi.fn(() => Promise.resolve(setup.members ?? [])),
    zrem: vi.fn(() => Promise.resolve(1)),
  };
  const cache = {
    tenantById: vi.fn((id: string) => Promise.resolve(setup.tenants?.[id] ?? null)),
  };
  const events = {
    caseOpened: vi.fn((opened: { booking: { id: string } }) => {
      calls.push(`report ${opened.booking.id}`);
      return setup.report === undefined ? Promise.resolve({ name: "supply.case_opened" }) : setup.report();
    }),
  };
  const clock = new FakeClock(NOW);
  const logger = { warn: vi.fn(), error: vi.fn() } as unknown as PinoLogger;
  const processor = new PaidUnticketedWatchProcessor(
    tx as never,
    orders as never,
    bookings as never,
    alerts as never,
    engine as never,
    cache as never,
    events as never,
    redis as never,
    clock,
    logger,
  );
  return { processor, orders, alerts, engine, redis, batch, cache, tx, logger, events, calls };
}

describe("the watch's rules", () => {
  it("is the schedule of supply.paid_unticketed_watch, with N = 30 minutes as a named constant", () => {
    expect(PAID_UNTICKETED_WATCH_JOB).toBe("supply.paid_unticketed_watch");
    expect(scheduleById(PAID_UNTICKETED_WATCH_JOB)).toBeDefined();
    expect(PAID_UNTICKETED_AFTER_MS).toBe(30 * 60_000);
    expect(PAID_UNTICKETED_CASE).toBe("paid_unticketed");
  });

  it("follows a source by its ticketing capability only: later and paid from a supplier balance", () => {
    expect(watchesTicketing({ ticketing: LATER })).toBe(true);
    expect(watchesTicketing({ ticketing: { ...LATER, issuance: "now" } })).toBe(false);
    expect(watchesTicketing({ ticketing: { ...LATER, payment: "agency" } })).toBe(false);
  });

  it("alerts once per booking and UTC day, in words that name no supplier", () => {
    expect(utcDayStart(new Date("2027-03-10T23:59:59.999Z")).toISOString()).toBe("2027-03-10T00:00:00.000Z");
    expect(paidUnticketedAlertKey("bkg_1", new Date("2027-03-10T23:59:59.999Z"))).toBe(
      "staff.manual_review:bkg_1:paid_unticketed:2027-03-10",
    );
    expect(paidUnticketedAlertKey("bkg_1", new Date("2027-03-11T00:00:00.000Z"))).toBe(
      "staff.manual_review:bkg_1:paid_unticketed:2027-03-11",
    );
    const reason = paidUnticketedAlertReason("VX9M4TQ7", NOW);
    expect(reason).toContain("Booking VX9M4TQ7");
    expect(reason).toContain("30 minutes after the capture");
    expect(reason).toContain("2027-03-10T12:00:00.000Z");
    expect(reason).not.toMatch(/pkfare|amadeus|wallet|balance/i);
  });
});

describe("PaidUnticketedWatchProcessor.run", () => {
  it("asks for captured money N minutes old, unalerted since the start of the UTC day, of the watched sources only", async () => {
    const { processor, orders, engine } = processorWith({
      suppliers: ["agency", "amadeus", "unknown-source", "watched"],
    });

    await expect(processor.run(tenant, job)).resolves.toEqual({
      more: false,
      counts: { cases: 0, opened: 0, alerts: 0 },
    });

    expect(orders.paidUnticketedSuppliers).toHaveBeenCalledWith(
      expect.anything(),
      new Date(NOW.getTime() - PAID_UNTICKETED_AFTER_MS),
    );
    expect(engine.capabilitiesOf.mock.calls.map(([row]) => row.supplier)).toEqual([
      "agency",
      "amadeus",
      "unknown-source",
      "watched",
    ]);
    expect(orders.paidUnticketedOrders).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      suppliers: ["watched"],
      capturedBy: new Date(NOW.getTime() - PAID_UNTICKETED_AFTER_MS),
      notAlertedSince: new Date("2027-03-10T00:00:00.000Z"),
      limit: PAID_UNTICKETED_WATCH_BATCH,
    });
    expect(orders.oldestOpenCase).toHaveBeenCalledWith(expect.anything(), ["watched"]);
  });

  it("marks each case through markOpenCase and queues its day's alert, each case in a transaction of its own", async () => {
    const { processor, orders, alerts, tx, logger } = processorWith({ due: [order("1"), order("2")] });

    await expect(processor.run(tenant, job)).resolves.toEqual({
      more: false,
      counts: { cases: 2, opened: 2, alerts: 2 },
    });

    // The read, one transaction per case, the oldest open case.
    expect(tx.run).toHaveBeenCalledTimes(4);
    expect(orders.markOpenCase.mock.calls.map(([, id, mark]) => [id, mark])).toEqual([
      ["bso_1", { kind: "paid_unticketed", at: NOW }],
      ["bso_2", { kind: "paid_unticketed", at: NOW }],
    ]);
    expect(alerts.send).toHaveBeenCalledWith(expect.anything(), {
      settings: { defaultLocale: "fr-FR" },
      fallbackLocale: "en-GB",
      booking: { id: "bkg_1", reference: "VX1" },
      dedupeKey: "staff.manual_review:bkg_1:paid_unticketed:2027-03-10",
      reason: paidUnticketedAlertReason("VX1", NOW),
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "bkg_1", orderId: "bso_1" }),
      "bookings.paid_unticketed_case_opened",
    );
  });

  it("leaves a case alone that is ticketed, refunded or alerted by the time it is locked", async () => {
    const { processor, orders, alerts } = processorWith({
      due: [order("1"), order("2")],
      recheck: (id) => (id === "bso_2" ? order("2") : undefined),
    });

    await expect(processor.run(tenant, job)).resolves.toMatchObject({
      counts: { cases: 2, opened: 1, alerts: 1 },
    });

    expect(orders.markOpenCase.mock.calls.map(([, id]) => id)).toEqual(["bso_2"]);
    expect(alerts.send).toHaveBeenCalledTimes(1);
  });

  it("[OBE-176] reports each case it opens after that case's commit, with the booking's source, environment and capture", async () => {
    const first = order("01", { supplyId: "sup_7K3QX9M2V8TB4N6H", environment: "live" });
    const second = order("02", { capturedAt: new Date(NOW.getTime() - 90 * 60_000) });
    const { processor, events, calls } = processorWith({ due: [first, second] });

    await processor.run(tenant, { id: "watch-run-1", name: "supply.paid_unticketed_watch" } as Job);

    expect(events.caseOpened.mock.calls.map(([opened]) => opened)).toEqual([
      {
        tenantId: TENANT_ID,
        requestId: "watch-run-1",
        booking: { id: "bkg_01", supplier: "watched", supplyId: "sup_7K3QX9M2V8TB4N6H", environment: "live" },
        kind: "paid_unticketed",
        openedAt: NOW,
        capturedAt: first.capturedAt,
      },
      {
        tenantId: TENANT_ID,
        requestId: "watch-run-1",
        booking: { id: "bkg_02", supplier: "watched", supplyId: null, environment: "test" },
        kind: "paid_unticketed",
        openedAt: NOW,
        capturedAt: second.capturedAt,
      },
    ]);
    // The first read's commit, then for each case: its mark, its commit, and only then its report.
    expect(calls).toEqual([
      "commit",
      "mark bso_01",
      "commit",
      "report bkg_01",
      "mark bso_02",
      "commit",
      "report bkg_02",
      "commit",
    ]);
  });

  it("[OBE-176] reports no case that was open already, and keeps the run's counts", async () => {
    const opened = processorWith({ due: [order("01")], opens: false });
    expect(await opened.processor.run(tenant, job)).toMatchObject({
      counts: { cases: 1, opened: 0, alerts: 1 },
    });
    expect(opened.events.caseOpened).not.toHaveBeenCalled();

    // An OTA's own source: the producer publishes nothing (null), so nothing is reported.
    const own = processorWith({ due: [order("01")], report: () => Promise.resolve(null) });
    expect(await own.processor.run(tenant, job)).toMatchObject({
      counts: { cases: 1, opened: 1, alerts: 1 },
    });
    expect(own.events.caseOpened).toHaveBeenCalledTimes(1);
  });

  it("[OBE-176] logs a report that fails with ids only and goes on with the other cases", async () => {
    let failures = 1;
    const { processor, events, logger } = processorWith({
      due: [order("01"), order("02")],
      report: () => (failures-- > 0 ? Promise.reject(new Error("redis down")) : Promise.resolve({})),
    });

    expect(await processor.run(tenant, job)).toMatchObject({
      counts: { cases: 2, opened: 2, alerts: 2 },
    });
    expect(events.caseOpened).toHaveBeenCalledTimes(2);
    expect(vi.mocked(logger.error).mock.calls).toEqual([
      [
        { bookingId: "bkg_01", orderId: "bso_01", err: expect.any(Error) },
        "bookings.case_opened_not_reported",
      ],
    ]);
  });

  it("asks for more after a full batch", async () => {
    const due = Array.from({ length: PAID_UNTICKETED_WATCH_BATCH }, (_, index) => order(String(index)));
    const { processor } = processorWith({ due });

    await expect(processor.run(tenant, job)).resolves.toMatchObject({ more: true });
  });

  it("keeps the tenant's oldest open case in opencases:oldest, its lifetime renewed, without booking data", async () => {
    const openedAt = new Date(NOW.getTime() - 3 * 60 * 60_000);
    const { processor, batch } = processorWith({ oldest: openedAt });
    const key = redisKeys.openCases();

    await processor.run(tenant, job);

    expect(batch.zadd).toHaveBeenCalledExactlyOnceWith(key.key, openedAt.getTime(), TENANT_ID);
    expect(batch.zrem).not.toHaveBeenCalled();
    expect(batch.expire).toHaveBeenCalledExactlyOnceWith(key.key, key.ttlSeconds);
  });

  it("removes the tenant's member when it has no open case, and the members of tenants gone or no longer watched", async () => {
    const { processor, batch, redis } = processorWith({
      oldest: null,
      members: [TENANT_ID, OTHER_TENANT, GONE_TENANT, "not-a-tenant"],
      tenants: { [OTHER_TENANT]: { status: "suspended" }, [GONE_TENANT]: { status: "deprovisioning" } },
    });
    const key = redisKeys.openCases();

    await processor.run(tenant, job);

    expect(batch.zrem).toHaveBeenCalledExactlyOnceWith(key.key, TENANT_ID);
    expect(batch.zadd).not.toHaveBeenCalled();
    expect(redis.zrem.mock.calls).toEqual([
      [key.key, GONE_TENANT],
      [key.key, "not-a-tenant"],
    ]);
  });

  it("fails the job when Redis refuses the MULTI, after the cases were alerted", async () => {
    const { processor, batch, alerts } = processorWith({ due: [order("1")] });
    batch.exec.mockResolvedValueOnce([[new Error("READONLY"), null]]);

    await expect(processor.run(tenant, job)).rejects.toThrow("READONLY");
    expect(alerts.send).toHaveBeenCalledTimes(1);
  });
});
