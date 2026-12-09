// The claim rules of the ticketing job (OBE-044; OADR-0014 point 6) that hold without a database: `claimSkip` and
// `ticketingClaimFresh`, and since FIX-W31-OTA (lead decision (1) of 2026-10-27) the hold of an undecided cancellation
// (cancellation-state.ts `cancellationHoldOf`), which console.bookings.issue reads too. Instants are built from
// FakeClock's fixed start, never from today.
//
// OBE-133: the job's attempt through the ingestion engine, over the fake source (test/supply/fake-adapter.ts), with the
// booking row, its events and its writes held in memory (no database: the repositories, the order recorder and the
// outbox are doubles that apply what the job writes; ticketing-job.int.test.ts runs the same paths on PostgreSQL). The
// fake is registered as `amadeus` to stand for a source the job serves, paid by the agency (TICKETING_SUPPLIERS), and
// declared paid from a supplier balance, or under its own name, for a source that is not sent again. It proves: read
// first (tickets the read shows are recorded and nothing is requested; a read that fails sends no request); one request
// at most per attempt; no request after `accepted`, over five scans and an abandoned claim; the neutral order recorded
// as the engine answered it; and each failure outcome, retried for the first source and not for the others.
import { AppError } from "@velexis/errors";
import { FAKE_CLOCK_DEFAULT_START } from "@velexis/testing";
import { describe, expect, it, vi } from "vitest";
import {
  FAKE_SUPPLIER,
  FakeAdapter,
  fakeOffer,
  fakeOrder,
  fakeTicket,
  type FakeReadOrderStep,
  type FakeRequestTicketingStep,
} from "../../test/supply/fake-adapter";
import { NO_HOOK_BINDINGS, SupplyEngine } from "../supply/engine";
import type { NeutralOrder, SupplierCapabilities } from "../supply/interface";
import { UnknownSupplierError, type RegisteredAdapter } from "../supply/registry/supply-registry";
import type { PlatformTenant } from "../tenancy/platform-read.types";
import { CANCELLATION_CLAIM_TTL_MS, cancellationClaimFresh, cancellationHoldOf } from "./cancellation-state";
import { ticketingRetryDelayMs } from "./ticketing-schedule";
import {
  claimSkip,
  TICKETING_ACCEPTED_EVENT,
  TICKETING_CLAIM_TTL_MS,
  TICKETING_OPERATION,
  ticketingClaimFresh,
  TicketingService,
  type TicketingBookingRow,
  type TicketingOutcome,
} from "./ticketing.service";

const MINUTE = 60_000;
const NOW = new Date(FAKE_CLOCK_DEFAULT_START);
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

/** A booking whose retry is due now and that nothing holds. */
function dueRow(overrides: Partial<TicketingBookingRow> = {}): TicketingBookingRow {
  return {
    id: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
    environment: "test",
    reference: "VX7K2Q",
    status: "confirmed",
    customerId: null,
    supplier: "amadeus",
    supplierOrderRef: null,
    amadeusOrderId: "eJzTd9cPcjQ",
    recordLocator: "ABC123",
    ownerOfficeId: "NCE1A0950",
    queuingOfficeId: "NCE1A0950",
    ticketingStatus: "failed",
    ticketingAttempts: 1,
    ticketingLastAttemptAt: ago(10 * MINUTE),
    ticketingNextAttemptAt: ago(MINUTE),
    ticketingDeadlineAt: null,
    ticketingErrorCode: "TICKETING_FAILED",
    issuedAt: null,
    contactEmail: "traveller@example.com",
    currency: "EUR",
    totalAmount: "125.47",
    amountPaid: "125.47",
    version: 3,
    paidByAirlineCard: false,
    cancellationClaimedAt: null,
    cancellationUndecided: false,
    ...overrides,
  };
}

describe("the ticketing job's claim", () => {
  it("claims a due retry, and an in_progress claim only once it is abandoned", () => {
    expect(claimSkip(dueRow(), NOW, "active")).toBeUndefined();
    expect(
      claimSkip(dueRow({ ticketingNextAttemptAt: new Date(NOW.getTime() + MINUTE) }), NOW, "active"),
    ).toBe("not_due");
    const claimed = (at: Date) => dueRow({ ticketingStatus: "in_progress", ticketingLastAttemptAt: at });
    expect(claimSkip(claimed(ago(MINUTE)), NOW, "active")).toBe("not_due");
    expect(ticketingClaimFresh(claimed(ago(TICKETING_CLAIM_TTL_MS)), NOW)).toBe(true);
    expect(claimSkip(claimed(ago(TICKETING_CLAIM_TTL_MS + 1)), NOW, "active")).toBeUndefined();
  });

  it("skips a booking it may not issue, whatever is due", () => {
    expect(claimSkip(dueRow({ status: "ticketed" }), NOW, "active")).toBe("not_confirmed");
    expect(claimSkip(dueRow({ amadeusOrderId: null }), NOW, "active")).toBe("no_order");
    expect(claimSkip(dueRow({ paidByAirlineCard: true }), NOW, "active")).toBe("airline_card");
    expect(claimSkip(dueRow({ amountPaid: "0.00" }), NOW, "suspended")).toBe("unpaid");
  });

  it("[FIX-W31-OTA AC1] skips a booking whose cancellation's DELETE is in flight, until the claim is 5 minutes old", () => {
    const claimedAt = (at: Date | null) => dueRow({ cancellationClaimedAt: at });
    // T1 committed a moment ago (its DELETE in flight), or exactly 5 minutes ago: held.
    expect(claimSkip(claimedAt(NOW), NOW, "active")).toBe("cancellation_pending");
    expect(claimSkip(claimedAt(ago(CANCELLATION_CLAIM_TTL_MS)), NOW, "active")).toBe("cancellation_pending");
    // An abandoned claim (a request that stopped mid-DELETE) holds nothing back: the attempt starts with its resync.
    expect(claimSkip(claimedAt(ago(CANCELLATION_CLAIM_TTL_MS + 1)), NOW, "active")).toBeUndefined();
    // Every outcome clears the column: the claim behaves as before.
    expect(claimSkip(claimedAt(null), NOW, "active")).toBeUndefined();
    // The hold lasts as long as a ticketing claim holds a cancellation back.
    expect(CANCELLATION_CLAIM_TTL_MS).toBe(TICKETING_CLAIM_TTL_MS);
  });

  it("[FIX-W31-OTA AC1] skips a booking whose DELETE got no answer while it is undecided, however old its flag", () => {
    expect(claimSkip(dueRow({ cancellationUndecided: true }), NOW, "active")).toBe("cancellation_pending");
    expect(
      claimSkip(
        dueRow({ cancellationUndecided: true, cancellationClaimedAt: ago(60 * MINUTE) }),
        NOW,
        "suspended",
      ),
    ).toBe("cancellation_pending");
    // A cancelled booking is skipped as before: it is no longer confirmed.
    expect(claimSkip(dueRow({ status: "cancelled", cancellationUndecided: true }), NOW, "active")).toBe(
      "not_confirmed",
    );
  });
});

describe("the hold of an undecided cancellation (cancellation-state.ts)", () => {
  it("[FIX-W31-OTA AC1] holds from the claim's commit for 5 minutes and while the flag is undecided, else nothing", () => {
    expect(
      cancellationHoldOf({ cancellationClaimedAt: null, cancellationUndecided: false }, NOW),
    ).toBeUndefined();
    expect(
      cancellationHoldOf({ cancellationClaimedAt: ago(MINUTE), cancellationUndecided: false }, NOW),
    ).toBe("claimed");
    expect(cancellationHoldOf({ cancellationClaimedAt: null, cancellationUndecided: true }, NOW)).toBe(
      "undecided",
    );
    expect(
      cancellationHoldOf(
        { cancellationClaimedAt: ago(CANCELLATION_CLAIM_TTL_MS + 1), cancellationUndecided: false },
        NOW,
      ),
    ).toBeUndefined();
    expect(cancellationClaimFresh(null, NOW)).toBe(false);
    // A clock that moved back (a claim written "in the future") still holds: it is not older than the TTL.
    expect(cancellationClaimFresh(new Date(NOW.getTime() + MINUTE), NOW)).toBe(true);
  });
});

// ---- OBE-133: the attempt through the engine, over the fake source ------------------------------------------------

/** The ticketing declaration of a source that tickets later and is paid from a supplier balance. */
const BALANCE_PAID: SupplierCapabilities["ticketing"] = {
  issuance: "later",
  payment: "supplier_balance",
  ticketNumbersMayBeAbsent: true,
};
const TENANT = {
  id: "ten_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  status: "active",
  defaultLocale: "en",
} as PlatformTenant;
const ORDER_REF = "fake-order-of-the-booking";

/** A recorded booking event, as the double of OrderRecorder.event takes it. */
interface RecordedEvent {
  readonly type: string;
  readonly data?: Record<string, unknown>;
  readonly supplierRequestId?: string | null;
  readonly visibleToCustomer: boolean;
}

/** The booking columns the job writes, applied to the in-memory row (`version + 1`, as BookingsRepository does). */
const COLUMNS: Readonly<Record<string, keyof TicketingBookingRow | undefined>> = {
  status: "status",
  ticketing_status: "ticketingStatus",
  ticketing_attempts: "ticketingAttempts",
  ticketing_last_attempt_at: "ticketingLastAttemptAt",
  ticketing_next_attempt_at: "ticketingNextAttemptAt",
  ticketing_error_code: "ticketingErrorCode",
  issued_at: "issuedAt",
};

/**
 * The job over the fake source registered as `supplier`, with the booking `row` in memory: the engine is the real one
 * (no hook bound), the database's rows are held here, and the clock is moved by the test.
 */
function harness(options: {
  readonly supplier?: string;
  readonly capabilities?: Partial<SupplierCapabilities>;
  readonly row?: Partial<TicketingBookingRow>;
}) {
  const supplier = options.supplier ?? "amadeus";
  const fake = new FakeAdapter({ supplier, capabilities: options.capabilities ?? {} });
  const engine = new SupplyEngine(
    {
      sources: () => Promise.reject(new Error("the job reads no sources")),
      adapter: (name: string) => {
        if (name !== supplier) {
          throw new UnknownSupplierError(name);
        }
        return fake as RegisteredAdapter;
      },
    },
    NO_HOOK_BINDINGS,
    { setContext: vi.fn(), error: vi.fn(), warn: vi.fn() } as never,
  );
  let now = new Date(NOW);
  const state = {
    row: dueRow({
      supplier,
      supplierOrderRef: ORDER_REF,
      amadeusOrderId: supplier === "amadeus" ? ORDER_REF : null,
      ticketingStatus: "pending",
      ticketingAttempts: 0,
      ticketingLastAttemptAt: null,
      ticketingNextAttemptAt: new Date(NOW.getTime() - MINUTE),
      ticketingErrorCode: null,
      ...options.row,
    }),
    snapshot: undefined as unknown,
    /** `ticketing_error`, as last written. */
    errorText: undefined as unknown,
    tickets: [] as unknown[],
    events: [] as RecordedEvent[],
    alerts: [] as Array<{ templateKey: string; dedupeKey: string; data: unknown }>,
    emails: [] as Array<{ templateKey: string }>,
  };
  const trx = {
    // ticketingAcceptedOf's read of the booking's events.
    selectFrom: (table: string) => {
      const query = {
        select: () => query,
        where: () => query,
        limit: () => query,
        executeTakeFirst: () =>
          Promise.resolve(
            table === "booking_events" &&
              state.events.some((event) => event.type === TICKETING_ACCEPTED_EVENT)
              ? { id: "bev_accepted" }
              : undefined,
          ),
      };
      return query;
    },
  };
  const bookings = {
    updateBooking: (_trx: unknown, _id: string, values: Record<string, unknown>) => {
      const row: Record<string, unknown> = { ...state.row, version: state.row.version + 1 };
      for (const [column, value] of Object.entries(values)) {
        const field = COLUMNS[column];
        if (field !== undefined) {
          row[field] = value;
        }
        if (column === "order_snapshot") {
          state.snapshot = JSON.parse(String(value));
        }
        if (column === "ticketing_error") {
          state.errorText = value;
        }
      }
      state.row = row as unknown as TicketingBookingRow;
      return Promise.resolve();
    },
    travelerIds: () => Promise.resolve(new Map([["1", "trv_1"]])),
    insertTickets: (_trx: unknown, rows: unknown[]) => {
      state.tickets.push(...rows);
      return Promise.resolve();
    },
    settings: () => Promise.resolve(undefined),
    children: () => Promise.resolve({ contacts: [], travelers: [], segments: [] }),
  };
  const recorder = {
    event: (_trx: unknown, _id: string, event: RecordedEvent) => {
      state.events.push(event);
      return Promise.resolve();
    },
    // The record step's rows, as handed: the tickets with their details, which the job passes on unchanged.
    ticketRows: (_id: string, order: { tickets: unknown[] }) => order.tickets,
  };
  const logger = { setContext: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new TicketingService(
    { run: (work: (trx: unknown) => Promise<unknown>) => work(trx) } as never,
    {
      lock: () => Promise.resolve({ ...state.row }),
    } as never,
    bookings as never,
    recorder as never,
    engine,
    {
      enqueue: (_trx: unknown, input: { templateKey: string }) => {
        state.emails.push(input);
        return Promise.resolve();
      },
    } as never,
    {
      enqueue: (_trx: unknown, input: { templateKey: string; dedupeKey: string; data: unknown }) => {
        state.alerts.push(input);
        return Promise.resolve();
      },
    } as never,
    { now: () => now } as never,
    {
      get: (key: string) =>
        key === "STOREFRONT_BASE_DOMAIN" ? "example.test" : "https://admin.example.test/",
    } as never,
    logger as never,
  );
  // The platform reads of OBE-148's helper: never reached for a booking without a supply id.
  Object.assign(service, { platform: {} });
  return {
    fake,
    state,
    logger,
    run: (): Promise<TicketingOutcome> => service.attempt(TENANT, state.row.id, "req_ticketing_job"),
    /** Moves the clock forward. */
    advance: (ms: number): void => {
      now = new Date(now.getTime() + ms);
    },
    now: (): Date => now,
    /** Makes the booking due again now, as the payments queue's safety net makes it. */
    makeDue: (): void => {
      state.row = { ...state.row, ticketingNextAttemptAt: new Date(now.getTime() - 1) };
    },
    requests: () => fake.callsOf("requestTicketing.request"),
    reads: () => fake.callsOf("readOrder.read"),
  };
}

/** A read of the booking's order that shows an e-ticket for its traveller. */
function ticketedRead(): FakeReadOrderStep & { readonly order: NeutralOrder } {
  const order = fakeOrder({ supplierOrderRef: ORDER_REF, offers: [fakeOffer({ supplierOfferRef: "2" })] });
  return {
    outcome: "order",
    order: {
      ...order,
      tickets: [fakeTicket("1", { details: { supplier: FAKE_SUPPLIER, redactedBy: "the adapter" } })],
      snapshot: { supplier: FAKE_SUPPLIER, order: ORDER_REF, redactedBy: "the adapter" },
    },
  };
}

/** A read of the booking's order without a ticket, with its offer `2`. */
const unticketedRead = (): FakeReadOrderStep => ({
  outcome: "order",
  order: fakeOrder({ supplierOrderRef: ORDER_REF, offers: [fakeOffer({ supplierOfferRef: "2" })] }),
});

describe("the ticketing job through the engine, with the fake source [OBE-133]", () => {
  it("reads the order first: tickets the read shows are recorded as the engine answered them, and nothing is requested [OBE-133 AC1] [OBE-133 AC3]", async () => {
    const h = harness({});
    const read = ticketedRead();
    h.fake.scriptReadOrder(read);

    const outcome = await h.run();

    expect(outcome).toEqual({ outcome: "ticketed", via: "resync", coverage: "full", attempts: 1 });
    expect(h.requests()).toEqual([]);
    // The read went through the engine with the job's operation, the booking and its order's reference and offices.
    expect(h.reads()).toHaveLength(1);
    expect(h.reads()[0]?.context).toMatchObject({
      tenantId: TENANT.id,
      environment: "test",
      operation: TICKETING_OPERATION,
      requestId: "req_ticketing_job",
      bookingId: h.state.row.id,
    });
    expect(h.reads()[0]?.query).toEqual({
      supplierOrderRef: ORDER_REF,
      ownerOfficeId: "NCE1A0950",
      queuingOfficeId: "NCE1A0950",
      include: [],
      fareRules: [],
    });
    // Recorded as given: the snapshot and each ticket's details as the adapter redacted them, nothing redacted here.
    expect(h.state.snapshot).toEqual(read.order.snapshot);
    expect(h.state.tickets).toEqual([
      expect.objectContaining({
        documentNumber: read.order.tickets[0]?.documentNumber,
        raw: { supplier: FAKE_SUPPLIER, redactedBy: "the adapter" },
      }),
    ]);
    expect(h.state.row).toMatchObject({ status: "ticketed", ticketingStatus: "issued" });
    expect(h.state.events.map((event) => [event.type, event.data])).toEqual([
      ["booking.ticketed", { tickets: [read.order.tickets[0]?.documentNumber], attempt: 1, via: "resync" }],
    ]);
  });

  it("sends no request after a read that answers not_found or unavailable, or that the engine throws [OBE-133]", async () => {
    for (const [step, code] of [
      [{ outcome: "not_found", error: new AppError("SUPPLIER_REJECTED") }, "SUPPLIER_REJECTED"],
      [{ outcome: "unavailable", error: new AppError("SUPPLIER_UNAVAILABLE") }, "SUPPLIER_UNAVAILABLE"],
    ] as const) {
      const h = harness({});
      h.fake.scriptReadOrder(step);

      const outcome = await h.run();

      expect(h.requests(), step.outcome).toEqual([]);
      expect(outcome).toEqual({
        outcome: "retry_scheduled",
        attempts: 1,
        code,
        nextAttemptAt: new Date(h.now().getTime() + ticketingRetryDelayMs(1)).toISOString(),
      });
      expect(h.state.row).toMatchObject({ ticketingStatus: "failed", ticketingErrorCode: code });
    }
    // A row the engine cannot route: the read throws, nothing is requested, and the attempt fails as a defect.
    const h = harness({ row: { supplier: "amadeus-gone" } });
    const outcome = await h.run();
    expect(outcome).toMatchObject({ outcome: "not_resent", code: "INTERNAL_ERROR" });
    expect(h.reads()).toEqual([]);
    expect(h.requests()).toEqual([]);
  });

  it("sends one request at most, for the offers the read showed, and records the tickets it answers [OBE-133]", async () => {
    const h = harness({});
    h.fake.scriptReadOrder(unticketedRead());

    const outcome = await h.run();

    expect(outcome).toEqual({ outcome: "ticketed", via: "issue", coverage: "full", attempts: 1 });
    expect(h.reads()).toHaveLength(1);
    expect(h.requests()).toHaveLength(1);
    expect(h.requests()[0]?.context).toMatchObject({
      operation: TICKETING_OPERATION,
      bookingId: h.state.row.id,
    });
    expect(h.requests()[0]?.query).toEqual({
      supplierOrderRef: ORDER_REF,
      supplierOfferRefs: ["2"],
      ownerOfficeId: "NCE1A0950",
      queuingOfficeId: "NCE1A0950",
    });
    expect(h.state.row).toMatchObject({ status: "ticketed", ticketingStatus: "issued" });
  });

  it("records accepted, then sends no second request over five scans, each only reading the order [OBE-133 AC2]", async () => {
    const h = harness({ capabilities: { ticketing: BALANCE_PAID } });
    h.fake.scriptReadOrder(unticketedRead()).scriptRequestTicketing({ outcome: "accepted" });

    expect(await h.run()).toEqual({ outcome: "accepted", attempts: 1 });
    expect(h.requests()).toHaveLength(1);
    expect(h.state.row).toMatchObject({
      status: "confirmed",
      ticketingStatus: "pending",
      ticketingAttempts: 1,
      ticketingNextAttemptAt: null,
      ticketingErrorCode: null,
    });
    expect(h.state.events.map((event) => [event.type, event.data, event.visibleToCustomer])).toEqual([
      [TICKETING_ACCEPTED_EVENT, { attempt: 1 }, false],
    ]);

    for (let scan = 1; scan <= 5; scan += 1) {
      h.advance(5 * MINUTE);
      // A scan of a booking that nothing made due skips it; one made due again only reads the order.
      expect(await h.run(), `scan ${scan}`).toEqual({ outcome: "skipped", reason: "not_due" });
      h.makeDue();
      expect(await h.run(), `scan ${scan}, made due`).toEqual({ outcome: "awaiting_tickets", attempts: 1 });
      expect(h.state.row).toMatchObject({ ticketingStatus: "pending", ticketingNextAttemptAt: null });
    }
    expect(h.requests()).toHaveLength(1);
    expect(h.reads()).toHaveLength(6);
    // No event for a read that showed no ticket, and the attempt is not counted.
    expect(h.state.events.map((event) => event.type)).toEqual([TICKETING_ACCEPTED_EVENT]);
    expect(h.state.row.ticketingAttempts).toBe(1);
  });

  it("only reads the order on an abandoned claim after accepted, and records the tickets the read shows [OBE-133 AC2]", async () => {
    const h = harness({ capabilities: { ticketing: BALANCE_PAID } });
    h.fake.scriptReadOrder(unticketedRead()).scriptRequestTicketing({ outcome: "accepted" });
    expect(await h.run()).toEqual({ outcome: "accepted", attempts: 1 });

    // A claim that stopped (a worker or request that died while it held the booking) is abandoned after 5 minutes.
    h.advance(MINUTE);
    h.state.row = { ...h.state.row, ticketingStatus: "in_progress", ticketingLastAttemptAt: h.now() };
    h.advance(TICKETING_CLAIM_TTL_MS + 1);
    // Its read fails: still no request, and the booking waits again.
    h.fake.scriptReadOrder({ outcome: "unavailable" });
    expect(await h.run()).toEqual({ outcome: "awaiting_tickets", attempts: 1 });
    expect(h.state.row).toMatchObject({ ticketingStatus: "pending", ticketingNextAttemptAt: null });

    h.state.row = { ...h.state.row, ticketingStatus: "in_progress", ticketingLastAttemptAt: h.now() };
    h.advance(TICKETING_CLAIM_TTL_MS + 1);
    const read = ticketedRead();
    h.fake.scriptReadOrder(read);
    expect(await h.run()).toEqual({ outcome: "ticketed", via: "resync", coverage: "full", attempts: 1 });

    expect(h.requests()).toHaveLength(1);
    expect(h.state.row).toMatchObject({ status: "ticketed", ticketingStatus: "issued" });
    expect(h.state.snapshot).toEqual(read.order.snapshot);
  });

  it("keeps the retry schedule for each failure outcome of a source the job serves, paid by the agency [OBE-133]", async () => {
    const cases: ReadonlyArray<readonly [FakeRequestTicketingStep, string, string]> = [
      [{ outcome: "rejected" }, "TICKETING_FAILED", "Flight Order Issue failed: TICKETING_FAILED"],
      [{ outcome: "balance_refused" }, "TICKETING_FAILED", "Flight Order Issue failed: TICKETING_FAILED"],
      [{ outcome: "unknown" }, "SUPPLIER_TIMEOUT", "Flight Order Issue failed: SUPPLIER_TIMEOUT"],
      [
        { outcome: "unknown", unreadable: true, answered: true, error: new AppError("SUPPLIER_ERROR") },
        "SUPPLIER_ERROR",
        "Flight Order Issue failed: SUPPLIER_ERROR",
      ],
      [
        { outcome: "unknown", answered: true, error: new AppError("TICKETING_FAILED") },
        "TICKETING_FAILED",
        "Flight Order Issue answered without a ticket",
      ],
      [
        { outcome: "issued", order: fakeOrder({ supplierOrderRef: ORDER_REF }) },
        "TICKETING_FAILED",
        "Flight Order Issue answered without a ticket",
      ],
    ];
    for (const [step, code, message] of cases) {
      const h = harness({});
      h.fake.scriptReadOrder(unticketedRead()).scriptRequestTicketing(step);

      const outcome = await h.run();

      expect(outcome, `${step.outcome} ${code}`).toEqual({
        outcome: "retry_scheduled",
        attempts: 1,
        code,
        nextAttemptAt: new Date(h.now().getTime() + ticketingRetryDelayMs(1)).toISOString(),
      });
      expect(h.requests()).toHaveLength(1);
      expect(h.state.events).toEqual([
        expect.objectContaining({
          type: "booking.ticketing_failed",
          data: { attempt: 1, code, nextAttemptAt: expect.any(String) },
        }),
      ]);
      expect(h.state.alerts).toEqual([]);
      expect(h.state.errorText).toBe(message);
    }
  });

  it("schedules no retry for each failure outcome of a source paid from a supplier balance, or not served by the job, and alerts the staff [OBE-133]", async () => {
    const steps: readonly FakeRequestTicketingStep[] = [
      { outcome: "rejected" },
      { outcome: "balance_refused" },
      { outcome: "unknown" },
      { outcome: "unknown", unreadable: true, answered: true, error: new AppError("SUPPLIER_ERROR") },
    ];
    const sources = [
      { capabilities: { ticketing: BALANCE_PAID } },
      { supplier: FAKE_SUPPLIER, capabilities: {} },
    ] as const;
    for (const source of sources) {
      for (const step of steps) {
        const h = harness(source);
        h.fake.scriptReadOrder(unticketedRead()).scriptRequestTicketing(step);

        const outcome = await h.run();

        const code = h.state.row.ticketingErrorCode;
        expect(outcome, step.outcome).toEqual({ outcome: "not_resent", attempts: 1, code });
        expect(h.state.row).toMatchObject({ ticketingStatus: "failed", ticketingNextAttemptAt: null });
        expect(h.state.events.map((event) => [event.type, event.data])).toEqual([
          ["booking.ticketing_failed", { attempt: 1, code, retried: false }],
        ]);
        expect(h.state.alerts.map((alert) => [alert.templateKey, alert.dedupeKey])).toEqual([
          ["staff.manual_review", `staff.manual_review:${h.state.row.id}:ticketing_not_resent`],
        ]);
        expect(h.state.emails).toEqual([]);
        expect(h.state.errorText).toBe(`The ticketing request failed: ${String(code)}`);
        // Failed with no next attempt: no scan takes it again, and nothing is sent again.
        h.advance(60 * MINUTE);
        expect(await h.run()).toEqual({ outcome: "skipped", reason: "not_due" });
        expect(h.requests()).toHaveLength(1);
      }
    }
  });

  it("still gives up after the read alone when the attempt may not issue any more [OBE-133]", async () => {
    const h = harness({
      row: { ticketingStatus: "failed", ticketingAttempts: 8, ticketingErrorCode: "TICKETING_FAILED" },
    });
    h.fake.scriptReadOrder(unticketedRead());

    const outcome = await h.run();

    expect(outcome).toEqual({
      outcome: "gave_up",
      attempts: 8,
      code: "TICKETING_FAILED",
      reason: "attempts_exhausted",
    });
    expect(h.reads()).toHaveLength(1);
    expect(h.requests()).toEqual([]);
    expect(h.state.alerts.map((alert) => alert.templateKey)).toEqual(["staff.ticketing_failed"]);
  });
});
