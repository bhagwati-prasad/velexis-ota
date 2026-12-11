// The decisions of the timeout reconciliation (OBE-043, reconcile.service.ts, and the same-key replay helpers of
// booking-orchestrator.service.ts) that do not need a service: which Queue List entries are worth reading, which
// order is accepted (only one with the `VELEXIS <reference>` BACKOFFICE remark, never a name alone), when an attempt
// may claim a booking, what it decides after its search, its jobs, and how a stored `504` is linked to its booking and
// replayed. The answers are the Amadeus stub's synthetic fixtures (test/builders/bookings.ts); the flow itself, with
// PostgreSQL, Redis, the stub, the fake Stripe API, the API and the worker, is test/integration/bookings/reconcile.
// 2026-11-29 (OBE-119): a priced offer's stored answer is read by the priced-offer reader of its supplier; the look-up
// of src/supply/readers is spied here, its made-up supplier `other` answered with the Amadeus readers (the Amadeus
// guard included), so a test shows which supplier the read asked for.
// 2026-12-01 (OBE-135): the search moved into the Amadeus adapter's Find order call, and with it the tests of which
// Queue List entries are worth reading, which order is accepted and which failure is transient
// (src/supply/adapters/amadeus/find-order-call.test.ts, unchanged). Here the attempt's search goes through the engine
// (`findBookingOrder`) with the fake adapter: only `absent` leads to the not-found decision, `incomplete` waits before
// `reconcile_until` and goes to the staff's review at and after it (after the grace when transient), and a source
// without the capability "Find order" is never searched; and with the Amadeus adapter on a fake client, its calls name
// the booking's queuing office.
import { AppError, toErrorEnvelope } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { amadeusFixtureBody } from "../../test/builders/bookings";
import { FAKE_SUPPLIER, FakeAdapter, fakeOrder } from "../../test/supply/fake-adapter";
import { AmadeusAdapter } from "../supply/adapters/amadeus/amadeus.adapter";
import type { AmadeusClient } from "../supply/adapters/amadeus/amadeus.client";
import { SupplyEngine, type SourceDirectory } from "../supply/engine";
import type { SupplierAdapter } from "../supply/interface";
import { UnknownSupplierError, type RegisteredAdapter } from "../supply/registry/supply-registry";
import type { IdempotencyResponse } from "../common/http/idempotency.service";
import {
  pendingBookingOf,
  RECONCILE_WINDOW_MS as ORCHESTRATOR_WINDOW_MS,
  reconciledFailure,
  replayedTimeout,
} from "./booking-orchestrator.service";
import {
  adoptedReconcileUntil,
  bookingQueueAlertKey,
  findBookingOrder,
  notSearchableReason,
  offersOfPricedOffer,
  parseReconcileJobData,
  RECONCILE_ADOPT_AFTER_MS,
  RECONCILE_CLAIM_GAP_MS,
  RECONCILE_DEADLINE_RETRIES,
  RECONCILE_FIRST_DELAY_MS,
  RECONCILE_JOB,
  RECONCILE_OPERATION,
  RECONCILE_WINDOW_MS,
  reconcileClaimSkip,
  reconcileDecision,
  reconcileFindContext,
  reconcileJob,
  reconcileJobId,
  staleClaimBefore,
  type BookingOrderSearch,
  type ReconcileBookingRow,
} from "./reconcile.service";
import { RECONCILE_QUEUE_LIST_MAX } from "../supply/adapters/amadeus/find-order-call";
import type * as Readers from "../supply/readers";

/** The look-up's record: the supplier of every priced-offer reader asked for, in order (OBE-119). */
const lookUp = vi.hoisted(() => ({ asked: [] as string[] }));

vi.mock("../supply/readers", async (importOriginal) => {
  const actual = await importOriginal<typeof Readers>();
  // `other`, a supplier without readers, is read with the Amadeus readers; every other supplier as the look-up reads it.
  const as = (supplier: string): string => (supplier === "other" ? actual.AMADEUS_SUPPLIER : supplier);
  return {
    ...actual,
    pricedOfferReaderOf: (supplier: string) => {
      lookUp.asked.push(supplier);
      return actual.pricedOfferReaderOf(as(supplier));
    },
    amadeusOfferReader: (supplier: string) => actual.amadeusOfferReader(as(supplier)),
  };
});

const MINUTE = 60_000;
/** When the booking's Flight Create Orders was sent: 10:00:30 UTC on a day of the past (no calendar date matters). */
const STARTED = new Date(Date.UTC(2026, 0, 15, 10, 0, 30));
const REFERENCE = "VXK7M2Q9";
/** A booking id as newId makes them (a ULID: no I, L, O or U). */
const BOOKING_ID = "bkg_01JA4CH3G1K4N7R0V3X6A9D2F5";

/** `2026-01-15T10:01` for an offset in minutes from STARTED's minute, as Queue List writes `creation.dateTime`. */
const minuteText = (offsetMinutes: number): string =>
  new Date(Date.UTC(2026, 0, 15, 10, 0) + offsetMinutes * MINUTE).toISOString().slice(0, 16);

/** A Queue List entry (`pnr`) of the stub's form. */
function pnr(recordLocator: string, created: string, lastNames: readonly string[]): Record<string, unknown> {
  return {
    type: "pnrList",
    id: `${recordLocator}-2026-01-15`,
    creation: { dateTime: created },
    travelers: lastNames.map((lastName) => ({ names: [{ firstName: "TESTA", lastName }] })),
    products: [],
  };
}

const queueReply = (...entries: unknown[]) => ({
  meta: { count: entries.length },
  data: entries,
});

/** A pending booking as the claim reads it, sent at STARTED and reconciled until 15 minutes later. */
function bookingRow(changes: Partial<ReconcileBookingRow> = {}): ReconcileBookingRow {
  return {
    id: BOOKING_ID,
    environment: "test",
    reference: REFERENCE,
    supplier: "amadeus",
    status: "pending",
    customerId: null,
    checkoutId: "chk_01JA4CH2F0J3M6Q9T2W5Z8C1E4",
    pricedOfferId: "prc_01JA4CH2F0J3M6Q9T2W5Z8C1E4",
    queuingOfficeId: "NCE1A0955",
    issueRequested: false,
    contactEmail: "contact-1@example.com",
    leadLastName: "SAMPLE",
    currency: "EUR",
    totalAmount: "115.00",
    createOrderStartedAt: STARTED,
    reconcileUntil: new Date(STARTED.getTime() + RECONCILE_WINDOW_MS),
    reconcileAttempts: 0,
    reconcileOutcome: null,
    updatedAt: STARTED,
    ...changes,
  };
}

describe("the alert of a booking queue that is nearly full", () => {
  it("[FIX-W28-NOTIFY AC3] key the nearly-full alert by environment too: test and live each once a UTC day", () => {
    const morning = new Date("2027-01-15T06:00:00.000Z");
    const evening = new Date("2027-01-15T21:00:00.000Z");

    expect(bookingQueueAlertKey(morning, "test")).not.toBe(bookingQueueAlertKey(morning, "live"));
    expect(bookingQueueAlertKey(morning, "test")).toBe(
      "staff.manual_review:booking_queue_nearly_full:test:2027-01-15",
    );
    expect(bookingQueueAlertKey(evening, "live")).toBe(bookingQueueAlertKey(morning, "live"));
  });
});

describe("an attempt", () => {
  it("claims a pending booking with reconcile_until, 30 s after its order was sent, at most every 45 s", () => {
    const at = (ms: number) => new Date(STARTED.getTime() + ms);

    expect(reconcileClaimSkip(bookingRow(), at(RECONCILE_FIRST_DELAY_MS))).toBeUndefined();
    expect(reconcileClaimSkip(bookingRow(), at(RECONCILE_FIRST_DELAY_MS - 1))).toBe("not_due");
    const attempted = bookingRow({ reconcileAttempts: 1, updatedAt: at(MINUTE) });
    expect(reconcileClaimSkip(attempted, at(MINUTE + RECONCILE_CLAIM_GAP_MS - 1))).toBe("not_due");
    expect(reconcileClaimSkip(attempted, at(MINUTE + RECONCILE_CLAIM_GAP_MS))).toBeUndefined();
    expect(reconcileClaimSkip(bookingRow({ status: "confirmed" }), at(MINUTE))).toBe("not_pending");
    expect(reconcileClaimSkip(bookingRow({ reconcileUntil: null }), at(MINUTE))).toBe("not_reconciling");
    expect(reconcileClaimSkip(bookingRow({ reconcileOutcome: "manual_review" }), at(MINUTE))).toBe("decided");
  });

  it("records a found order, fails the booking only after a complete search past reconcile_until, else waits", () => {
    expect(reconcileDecision("found", false)).toBe("record");
    expect(reconcileDecision("found", true)).toBe("record");
    expect(reconcileDecision("absent", false)).toBe("wait");
    expect(reconcileDecision("absent", true)).toBe("fail");
    expect(reconcileDecision("no_queue", false)).toBe("wait");
    expect(reconcileDecision("no_queue", true)).toBe("fail");
    // The order may be in what could not be read: nothing is voided for it.
    expect(reconcileDecision("incomplete", false)).toBe("wait");
  });

  it("[FIX-W25-BOOKINGS AC1] never fails the booking on an incomplete search: past reconcile_until the staff review it", () => {
    // Lead decision of 2026-10-21 (third batch): before the deadline the next attempt looks again; at it, the manual
    // review of OADR-0003 point 5 (the authorisation kept), never the void of a proven absence.
    expect(reconcileDecision("incomplete", false)).toBe("wait");
    expect(reconcileDecision("incomplete", true)).toBe("review");
    expect(reconcileDecision("incomplete", true)).not.toBe("fail");
  });

  it("[FIX-W24-BOOKINGS AC3] counts a claim without reconcile_until as stale only once its attempt started more than 2 minutes ago", () => {
    const now = new Date(STARTED.getTime() + 2 * MINUTE);

    expect(RECONCILE_ADOPT_AFTER_MS).toBe(2 * MINUTE);
    // The adoption takes claims started strictly before this instant: exactly 2 minutes ago is still fresh.
    expect(staleClaimBefore(now).getTime()).toBe(STARTED.getTime());
    expect(staleClaimBefore(new Date(now.getTime() + 1)).getTime()).toBeGreaterThan(STARTED.getTime());
    // Until it is adopted, an attempt does not touch it: its request may still be in flight.
    expect(reconcileClaimSkip(bookingRow({ reconcileUntil: null }), now)).toBe("not_reconciling");
  });

  it("[FIX-W24-BOOKINGS AC1] gives an adopted claim the normal window from its adoption, and claims it at once", () => {
    const adoptedAt = new Date(STARTED.getTime() + 2 * MINUTE + 1000);
    const until = adoptedReconcileUntil(adoptedAt);

    expect(until.getTime()).toBe(adoptedAt.getTime() + RECONCILE_WINDOW_MS);
    // Adopted: reconciled like any unknown outcome, the first attempt in the scan's own minute.
    expect(reconcileClaimSkip(bookingRow({ reconcileUntil: until }), adoptedAt)).toBeUndefined();
    // Not proven absent before the deadline of the adoption, whatever the claim's age.
    expect(reconcileDecision("absent", adoptedAt.getTime() >= until.getTime())).toBe("wait");
    expect(reconcileDecision("absent", true)).toBe("fail");
  });

  it("decides within the 15 minutes of OADR-0003, the orchestration's own window", () => {
    expect(RECONCILE_WINDOW_MS).toBe(15 * MINUTE);
    expect(ORCHESTRATOR_WINDOW_MS).toBe(RECONCILE_WINDOW_MS);
    expect(RECONCILE_FIRST_DELAY_MS).toBe(30_000);
    expect(RECONCILE_CLAIM_GAP_MS).toBeLessThan(MINUTE);
  });

  it("[FIX-W26-BOOKINGS AC2] tries a search that failed only transiently at reconcile_until again, up to 3 more attempts, then the staff review it", () => {
    // Lead decision (3) of 2026-10-22: one more attempt per reconcile run while fewer than 3 were given.
    expect(RECONCILE_DEADLINE_RETRIES).toBe(3);
    for (const used of [0, 1, 2]) {
      expect(reconcileDecision("incomplete", true, { transient: true, used })).toBe("retry");
    }
    expect(reconcileDecision("incomplete", true, { transient: true, used: 3 })).toBe("review");
    // Before the deadline nothing changes; past it, any other incomplete search is reviewed at once.
    expect(reconcileDecision("incomplete", false, { transient: true, used: 0 })).toBe("wait");
    expect(reconcileDecision("incomplete", true, { transient: false, used: 0 })).toBe("review");
    // A complete search, or an order found, decides as before, whatever the grace used.
    expect(reconcileDecision("absent", true, { transient: true, used: 1 })).toBe("fail");
    expect(reconcileDecision("no_queue", true, { transient: true, used: 1 })).toBe("fail");
    expect(reconcileDecision("found", true, { transient: true, used: 2 })).toBe("record");
  });
});

describe("the booking.reconcile jobs", () => {
  it("carry the tenant and the booking only, with deterministic ids of three parts", () => {
    const tenantId = "ten_01JALPHA0000000000000000AA";
    expect(reconcileJob(tenantId, BOOKING_ID, "first")).toEqual({
      name: RECONCILE_JOB,
      data: { tenantId, bookingId: BOOKING_ID },
      opts: { jobId: `booking.reconcile:${BOOKING_ID}:first`, delay: RECONCILE_FIRST_DELAY_MS },
    });
    expect(reconcileJob(tenantId, BOOKING_ID, 29_478_960)).toEqual({
      name: RECONCILE_JOB,
      data: { tenantId, bookingId: BOOKING_ID },
      opts: { jobId: reconcileJobId(BOOKING_ID, 29_478_960) },
    });
    expect(reconcileJobId(BOOKING_ID, 1).split(":")).toHaveLength(3);
    expect(parseReconcileJobData({ tenantId, bookingId: BOOKING_ID })).toEqual({
      tenantId,
      bookingId: BOOKING_ID,
    });
    expect(parseReconcileJobData({ tenantId, bookingId: BOOKING_ID, extra: 1 })).toBeUndefined();
    expect(parseReconcileJobData({ tenantId, bookingId: "chk_01JA4CH2F0J3M6Q9T2W5Z8C1E4" })).toBeUndefined();
    expect(parseReconcileJobData(null)).toBeUndefined();
  });
});

/** The engine over the adapters given, every one a source that is on (src/supply/engine/supply-engine.test.ts). */
function engineOf(
  ...adapters: ReadonlyArray<Pick<SupplierAdapter, "supplier" | "capabilities">>
): SupplyEngine {
  const directory: SourceDirectory = {
    sources: () => Promise.resolve({ sources: [], notOn: [] }),
    adapter: (supplier: string) => {
      const adapter = adapters.find((candidate) => candidate.supplier === supplier);
      if (adapter === undefined) {
        throw new UnknownSupplierError(supplier);
      }
      return adapter as RegisteredAdapter;
    },
  };
  return new SupplyEngine(directory, [], { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger);
}

/** The search of attempt `attempt` of the pending booking of `supplier`, with the OTA's booking queue 50 by default. */
function searchOf(changes: Partial<BookingOrderSearch> = {}, supplier = FAKE_SUPPLIER): BookingOrderSearch {
  return {
    tenantId: "ten_01JALPHA0000000000000000AA",
    environment: "test",
    booking: bookingRow({ supplier }),
    startedAt: STARTED,
    attempt: 1,
    settings: { bookingQueueNumber: 50, bookingQueueCategory: 0 },
    requestId: "req-reconcile-0001",
    ...changes,
  };
}

/** The decisions of attempts claimed before, at and after `reconcile_until`, with `used` deadline retries given. */
function decisionsOf(
  result: Awaited<ReturnType<typeof findBookingOrder>>["result"],
  used = 0,
): ReturnType<typeof reconcileDecision>[] {
  const grace = { transient: result.kind === "incomplete" && result.transient, used };
  const until = STARTED.getTime() + RECONCILE_WINDOW_MS;
  return [until - 1, until, until + MINUTE].map((claimedAt) =>
    reconcileDecision(result.kind, claimedAt >= until, grace),
  );
}

describe("an attempt's search through Find order [OBE-135]", () => {
  it("asks the engine's Find order with the booking's reference, queuing office, queue, lead name, send time and attempt", async () => {
    const fake = new FakeAdapter();
    await findBookingOrder(engineOf(fake), searchOf({ attempt: 3 }));

    expect(fake.callsOf("findOrder.find")).toEqual([
      {
        action: "findOrder.find",
        context: reconcileFindContext(
          "ten_01JALPHA0000000000000000AA",
          "test",
          bookingRow(),
          "req-reconcile-0001",
        ),
        query: {
          reference: REFERENCE,
          queuingOfficeId: "NCE1A0955",
          where: {
            kind: "search",
            queue: { number: 50, category: 0 },
            leadLastName: "SAMPLE",
            sentAt: STARTED,
            attempt: 3,
          },
        },
        outcome: "absent",
        aborted: false,
      },
    ]);
    expect(
      reconcileFindContext("ten_01JALPHA0000000000000000AA", "live", bookingRow(), "req-1"),
    ).toMatchObject({
      tenantId: "ten_01JALPHA0000000000000000AA",
      environment: "live",
      operation: RECONCILE_OPERATION,
      requestId: "req-1",
      bookingId: BOOKING_ID,
    });
  });

  it("[OBE-135 AC2] leads to the not-found decision only on absent, a complete search, and only at or after reconcile_until", async () => {
    const order = fakeOrder();
    const fake = new FakeAdapter().scriptFindOrder(
      { outcome: "absent" },
      { outcome: "found", order },
      { outcome: "incomplete", gap: "read_failed", transient: true },
      { outcome: "incomplete", gap: "queue_truncated", transient: false },
    );
    const engine = engineOf(fake);

    const absent = await findBookingOrder(engine, searchOf());
    const found = await findBookingOrder(engine, searchOf());
    const transient = await findBookingOrder(engine, searchOf());
    const partial = await findBookingOrder(engine, searchOf());

    expect(absent.result).toEqual({ kind: "absent", candidates: 0 });
    expect(decisionsOf(absent.result)).toEqual(["wait", "fail", "fail"]);
    expect(found.result).toEqual({ kind: "found", order, supplierRequestId: null });
    expect(decisionsOf(found.result)).toEqual(["record", "record", "record"]);
    for (const incomplete of [transient, partial]) {
      for (const used of [0, 1, 2, 3, 4]) {
        expect(decisionsOf(incomplete.result, used)).not.toContain("fail");
      }
    }
  });

  it("[OBE-135 AC2] keeps an incomplete search pending before reconcile_until, and hands it to the staff at and after it", async () => {
    const fake = new FakeAdapter().scriptFindOrder(
      { outcome: "incomplete", gap: "read_failed", transient: true, error: new AppError("SUPPLIER_TIMEOUT") },
      { outcome: "incomplete", gap: "order_unreadable", transient: false },
    );
    const engine = engineOf(fake);

    const transient = await findBookingOrder(engine, searchOf());
    const other = await findBookingOrder(engine, searchOf());

    expect(transient.result).toMatchObject({
      kind: "incomplete",
      gap: "read_failed",
      code: "SUPPLIER_TIMEOUT",
      transient: true,
    });
    // Before: the next attempt looks again; at and after: one more attempt per run within the grace, then the review.
    expect(decisionsOf(transient.result, 0)).toEqual(["wait", "retry", "retry"]);
    expect(decisionsOf(transient.result, RECONCILE_DEADLINE_RETRIES)).toEqual(["wait", "review", "review"]);
    expect(other.result).toMatchObject({ kind: "incomplete", gap: "order_unreadable", transient: false });
    expect(decisionsOf(other.result, 0)).toEqual(["wait", "review", "review"]);
  });

  it("[OBE-135 AC2] never searches a source without the capability Find order, and never fails its booking: the staff decide", async () => {
    const fake = new FakeAdapter({ capabilities: { findOrder: "none" } }).scriptFindOrder({
      outcome: "absent",
    });
    const engine = engineOf(fake);

    for (const settings of [searchOf().settings, undefined]) {
      const { result, queueEntries } = await findBookingOrder(engine, searchOf({ settings }));

      expect(result).toEqual({
        kind: "incomplete",
        gap: "not_searchable",
        code: "FEATURE_DISABLED",
        candidates: 0,
        read: 0,
        unreadable: 0,
        transient: false,
      });
      expect(queueEntries).toBeUndefined();
      for (const used of [0, RECONCILE_DEADLINE_RETRIES]) {
        expect(decisionsOf(result, used)).toEqual(["wait", "review", "review"]);
      }
    }
    // The member is there, but the declaration says none: never called, and the engine refuses a call.
    expect(fake.callsOf("findOrder.find")).toEqual([]);
    await expect(
      engine.findOrder(
        reconcileFindContext("ten_01JALPHA0000000000000000AA", "test", bookingRow(), "req-1"),
        { supplier: FAKE_SUPPLIER },
        {
          reference: REFERENCE,
          queuingOfficeId: null,
          where: { kind: "record_locator", recordLocator: "ABC123" },
        },
      ),
    ).rejects.toThrow(/declares no find order/);
    // Its alert names no supplier.
    expect(notSearchableReason(REFERENCE)).toContain(REFERENCE);
    expect(notSearchableReason(REFERENCE).toLowerCase()).not.toMatch(/amadeus|pkfare|fake/);
  });

  it("needs the OTA's booking queue only for a search by queue and remark: without it, no_queue and no search", async () => {
    const byQueue = new FakeAdapter({ capabilities: { findOrder: "queue_and_remark" } });
    const byReference = new FakeAdapter({ supplier: "fake-reference" });
    const noQueue = { settings: { bookingQueueNumber: null, bookingQueueCategory: 0 } };

    expect((await findBookingOrder(engineOf(byQueue), searchOf(noQueue))).result).toEqual({
      kind: "no_queue",
    });
    expect(byQueue.callsOf("findOrder.find")).toEqual([]);
    expect(decisionsOf({ kind: "no_queue" })).toEqual(["wait", "fail", "fail"]);
    // A source that looks by our reference is searched without a queue.
    await findBookingOrder(engineOf(byReference), searchOf(noQueue, "fake-reference"));
    expect(byReference.callsOf("findOrder.find").map((call) => call.query.where)).toEqual([
      { kind: "search", queue: null, leadLastName: "SAMPLE", sentAt: STARTED, attempt: 1 },
    ]);
  });

  it("passes on the queue's entries, for the alert of a nearly full queue", async () => {
    const fake = new FakeAdapter().scriptFindOrder({ outcome: "absent", queueEntries: 450 });
    expect((await findBookingOrder(engineOf(fake), searchOf())).queueEntries).toBe(450);
  });
});

describe("the search's Amadeus calls", () => {
  it("name the booking's queuing office, so an order sent before a switch to own credentials is looked for with the Velexis account [OBE-079 AC1]", async () => {
    // OBE-135: the Amadeus adapter's Find order call makes them, with the booking's queuing office as `orderOffice`:
    // the client resolves the credentials of the order's office with it (amadeus.client.ts `existingOrderOffice`, the
    // releasing-office rule).
    const listQueue = vi.fn((_context: unknown, _request: unknown) =>
      Promise.resolve({ body: queueReply(pnr("AAA111", minuteText(0), ["SAMPLE"])), call: {} }),
    );
    const getFlightOrderByReference = vi.fn(() =>
      Promise.resolve({ body: { data: [] }, call: { supplierRequestId: null, durationMs: 1 } }),
    );
    const client = { listQueue, getFlightOrderByReference } as unknown as AmadeusClient;
    const engine = engineOf(new AmadeusAdapter(client));
    const tenantId = "ten_01JALPHA0000000000000000AA";
    const expected = {
      tenantId,
      environment: "live",
      operation: RECONCILE_OPERATION,
      requestId: "req-reconcile-0001",
      bookingId: BOOKING_ID,
      orderOffice: "NCE1A0955",
    };

    await findBookingOrder(engine, searchOf({ tenantId, environment: "live" }, "amadeus"));

    expect(listQueue).toHaveBeenCalledWith(expected, {
      queueId: 50,
      query: { category: 0, max: RECONCILE_QUEUE_LIST_MAX, officeId: "NCE1A0955" },
    });
    expect(getFlightOrderByReference).toHaveBeenCalledWith(expected, {
      query: { reference: "AAA111", originSystemCode: "GDS" },
    });
    // A booking without a queuing office names none: the connection's current credentials and offices.
    listQueue.mockClear();
    await findBookingOrder(
      engine,
      searchOf({ tenantId, booking: bookingRow({ queuingOfficeId: null }) }, "amadeus"),
    );
    expect(listQueue.mock.calls[0]?.[0]).not.toHaveProperty("orderOffice");
  });
});

describe("a same-key retry of checkout.complete after 504 SUPPLIER_TIMEOUT", () => {
  const timeout = (details: Record<string, unknown>): IdempotencyResponse => ({
    status: 504,
    headers: { "cache-control": "no-store" },
    setCookie: [],
    body: toErrorEnvelope(
      new AppError("SUPPLIER_TIMEOUT", {
        message: "We are confirming your booking with the airline. Do not book again.",
        details,
      }),
      "req_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
      { exposeSupplier: false },
    ).body,
  });

  it("is linked to the pending booking the stored 504 names, and to nothing else", () => {
    const stored = timeout({
      bookingId: BOOKING_ID,
      bookingToken: null,
      bookingTokenExpiresAt: null,
      replayed: false,
    });

    expect(pendingBookingOf(stored)).toEqual({ type: "booking", id: BOOKING_ID });
    expect(pendingBookingOf({ ...stored, status: 502 })).toBeUndefined();
    expect(pendingBookingOf(timeout({ bookingId: "not a booking" }))).toBeUndefined();
    expect(
      pendingBookingOf({ status: 201, headers: {}, setCookie: [], body: { booking: { id: BOOKING_ID } } }),
    ).toBe(undefined);
  });

  it("replays the same 504 with replayed: true while undecided, then the final error once the order is proven absent", () => {
    const stored = timeout({
      bookingId: BOOKING_ID,
      bookingToken: null,
      bookingTokenExpiresAt: null,
      replayed: false,
    });

    const replayed = replayedTimeout(stored);

    expect(replayed.status).toBe(504);
    expect(replayed.body).toEqual({
      error: expect.objectContaining({
        code: "SUPPLIER_TIMEOUT",
        details: { bookingId: BOOKING_ID, bookingToken: null, bookingTokenExpiresAt: null, replayed: true },
      }) as unknown,
    });
    // The stored answer itself is not changed.
    expect((stored.body as { error: { details: { replayed: boolean } } }).error.details.replayed).toBe(false);
    const failure = reconciledFailure(BOOKING_ID);
    expect(failure.code).toBe("SUPPLIER_ERROR");
    expect(failure.details).toEqual({ bookingId: BOOKING_ID, bookingStatus: "failed" });
  });
});

describe("the offers of a booking's priced offer, for the e-mail's flights", () => {
  /** A repository holding one priced offer of `supplier` with the recorded Amadeus pricing answer. */
  const repositoryOf = (supplier: string) => ({
    pricedOfferResponse: () =>
      Promise.resolve({ supplier, response: amadeusFixtureBody("flight-offers-price") }),
  });

  it("reads a priced offer with its own supplier's readers only, and refuses the fake supplier's [OBE-118 AC1]", async () => {
    const offers = await offersOfPricedOffer(
      {} as never,
      repositoryOf("amadeus"),
      "pro_01JA4CE5H8K1M4P7R0T3V6Y9B2",
    );
    expect(offers.map((offer) => offer.supplierOfferRef)).toEqual(["2"]);
    await expect(
      offersOfPricedOffer({} as never, repositoryOf(FAKE_SUPPLIER), "pro_01JA4CE5H8K1M4P7R0T3V6Y9B2"),
    ).rejects.toThrow('no priced-offer reader reads the supplier "fake"');
    expect(await offersOfPricedOffer({} as never, repositoryOf(FAKE_SUPPLIER), null)).toEqual([]);
  });

  it("looks up the priced-offer reader of the priced offer's supplier, and refuses one without an offer reader [OBE-119 AC1]", async () => {
    lookUp.asked.length = 0;
    await expect(
      offersOfPricedOffer({} as never, repositoryOf("other"), "pro_01JA4CE5H8K1M4P7R0T3V6Y9B2"),
    ).rejects.toThrow('no offer reader reads the supplier "other"');
    expect(lookUp.asked).toEqual(["other"]);
  });
});
