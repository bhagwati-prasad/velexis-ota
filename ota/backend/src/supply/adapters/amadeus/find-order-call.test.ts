// The Amadeus adapter's Find order call (OBE-135, find-order-call.ts). The tests of the search after a lost answer
// moved here unchanged from bookings/reconcile.service.test.ts with the functions they test (OBE-043, FIX-W25-BOOKINGS,
// FIX-W26-BOOKINGS, FIX-W27-SYNC): which Queue List entries are worth reading, which order is accepted (only one with
// the `VELEXIS <reference>` BACKOFFICE remark, never a name alone), and which failed calls are transient. Then the call
// itself on a fake client: the search's answers (`found` only with the remark, `absent` only after a complete search,
// `incomplete` otherwise, the queue's entries), its calls naming the booking's queuing office, the read by record
// locator of the review closure (moved from console/review-closure.service.ts: the office rule, the remark, an order
// that cannot be read), and the copies of the remark's prefix and sub-type and of the office rule, compared with
// their originals in bookings/ and console/. The answers are the Amadeus stub's synthetic fixtures
// (test/builders/bookings.ts).
import { AppError, isAppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { buildCreatedOrderBody } from "../../../../test/builders/bookings";
import {
  VELEXIS_REMARK_PREFIX as BOOKING_REMARK_PREFIX,
  velexisRemarkText,
} from "../../../bookings/booking-reference";
import { VELEXIS_REMARK_SUBTYPE as BOOKING_REMARK_SUBTYPE } from "../../../bookings/order-request.builder";
import {
  BOOKING_QUEUE_ALERT_ENTRIES,
  bookingQueueAlertKey,
  RECONCILE_OPERATION,
} from "../../../bookings/reconcile.service";
import {
  orderOfficeOf as pnrOrderOfficeOf,
  partitionOrders as pnrPartitionOrders,
  withheldBody as pnrWithheldBody,
  withheldResponseOf as pnrWithheldResponseOf,
} from "../../../console/pnr-import.service";
import type { FindOrderContext, FindOrderGap, FindOrderQuery } from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import { mapAmadeusError, type AmadeusCallError } from "./error-mapper";
import {
  AmadeusFindOrderCall,
  carriesVelexisRemark,
  comparableName,
  findOrderCallContext,
  listedGap,
  orderOfBooking,
  orderOfficeOf,
  partitionOrders,
  queueCandidates,
  queueCreationOf,
  queueRecordLocatorOf,
  readSlice,
  RECONCILE_MAX_READS,
  RECONCILE_QUEUE_LIST_MAX,
  transientFailure,
  VELEXIS_REMARK_PREFIX,
  VELEXIS_REMARK_SUBTYPE,
  withheldBody,
  withheldResponseOf,
} from "./find-order-call";
import { neutralOrderOf } from "./order-reader";

/** The gap of a search, as the reconciliation named it before the move (FIND_ORDER_GAPS). */
type SearchGap = FindOrderGap;

const MINUTE = 60_000;
/** When the booking's Flight Create Orders was sent: 10:00:30 UTC on a day of the past (no calendar date matters). */
const STARTED = new Date(Date.UTC(2026, 0, 15, 10, 0, 30));
const REFERENCE = "VXK7M2Q9";
const OTHER_REFERENCE = "VXR4T8W2";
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

/** A Get Flight Order by Record Locator answer: the fixture's order with these general remarks. */
function byReference(remarks: ReadonlyArray<Record<string, unknown>> | undefined): Record<string, unknown> {
  const body = buildCreatedOrderBody();
  const data = body["data"] as Record<string, unknown>;
  if (remarks !== undefined) {
    data["remarks"] = { general: remarks };
  }
  return { data: [data], dictionaries: body["dictionaries"] };
}

describe("the PNRs of the booking queue worth reading", () => {
  it("are those created from a minute before to 5 minutes after the order, with the lead's last name", () => {
    const reply = queueReply(
      pnr("AAA111", minuteText(0), ["SAMPLE"]),
      // The minute that starts 90 s before the order was sent: a PNR created up to a minute before it.
      pnr("BBB222", minuteText(-1), ["SAMPLE"]),
      pnr("CCC333", minuteText(-2), ["SAMPLE"]),
      pnr("DDD444", minuteText(5), ["SAMPLE"]),
      pnr("EEE555", minuteText(6), ["SAMPLE"]),
      // The right time, another traveller.
      pnr("FFF666", minuteText(0), ["OTHER"]),
    );

    const listed = queueCandidates(reply, { startedAt: STARTED, leadLastName: "SAMPLE" });

    expect(listed?.candidates.map((candidate) => candidate.recordLocator)).toEqual([
      "AAA111",
      "BBB222",
      "DDD444",
    ]);
    expect(listed).toMatchObject({ unreadable: 0, truncated: false });
  });

  it("[FIX-W25-BOOKINGS AC1] are every one of them, the closest to the order first, each record locator once", () => {
    // Five PNRs of the lead's name in the order's minute, and three more later: none is left out (three were read
    // before the lead decision of 2026-10-21, so the fourth of a minute could be the order and stay unread).
    const reply = queueReply(
      pnr("ZZZ999", minuteText(4), ["SAMPLE"]),
      pnr("YYY888", minuteText(2), ["SAMPLE"]),
      pnr("XXX777", minuteText(1), ["SAMPLE"]),
      pnr("XXX777", minuteText(1), ["SAMPLE"]),
      ...["VVV555", "UUU444", "TTT333", "SSS222"].map((locator) => pnr(locator, minuteText(0), ["SAMPLE"])),
      pnr("WWW666", minuteText(0), ["TESTER", "SAMPLE"]),
    );

    const listed = queueCandidates(reply, { startedAt: STARTED, leadLastName: "SAMPLE" });

    expect(listed?.candidates.map((candidate) => candidate.recordLocator)).toEqual([
      "SSS222",
      "TTT333",
      "UUU444",
      "VVV555",
      "WWW666",
      "XXX777",
      "YYY888",
      "ZZZ999",
    ]);
    expect(RECONCILE_MAX_READS).toBeGreaterThanOrEqual(50);
    // Read in one attempt: there are fewer than the cap.
    expect(readSlice(listed?.candidates ?? [], 1)).toHaveLength(8);
  });

  it("compare last names without accents, case or punctuation, and count the entries they cannot read", () => {
    expect(comparableName("Müller-Lüdenscheidt")).toBe("MULLERLUDENSCHEIDT");
    expect(comparableName(undefined)).toBe("");
    const reply = queueReply(
      pnr("AAA111", minuteText(0), ["MULLER LUDENSCHEIDT"]),
      // A creation time that cannot be read: read all the same, after those of a known time.
      { ...pnr("BBB222", minuteText(0), ["MULLER LUDENSCHEIDT"]), creation: { dateTime: "yesterday" } },
      // No record locator, or no names: they may be the order and cannot be read, so the search is incomplete.
      { ...pnr("CCC333", minuteText(0), ["MULLER LUDENSCHEIDT"]), id: "not a locator" },
      { ...pnr("DDD444", minuteText(0), []), travelers: [{ names: [{ firstName: "TESTA" }] }] },
      "not an entry",
      // Another traveller, or outside the window: not the order.
      pnr("EEE555", minuteText(0), ["SAMPLE"]),
      { ...pnr("FFF666", minuteText(9), []), travelers: [] },
    );

    const listed = queueCandidates(reply, { startedAt: STARTED, leadLastName: "Müller-Lüdenscheidt" });

    expect(listed?.candidates).toEqual([
      { recordLocator: "AAA111", createdAt: new Date(Date.UTC(2026, 0, 15, 10, 0)) },
      { recordLocator: "BBB222", createdAt: null },
    ]);
    expect(listed).toMatchObject({ unreadable: 3, truncated: false });
    // An answer that is not a list of PNRs, or a booking without a lead last name: nothing can be searched.
    expect(queueCandidates({ data: "none" }, { startedAt: STARTED, leadLastName: "SAMPLE" })).toBeUndefined();
    expect(queueCandidates(reply, { startedAt: STARTED, leadLastName: "" })).toBeUndefined();
  });

  it("[FIX-W25-BOOKINGS AC1] tell when Queue List may have left PNRs out: it holds max of them, or meta.count says more", () => {
    const booking = { startedAt: STARTED, leadLastName: "SAMPLE" };
    const entries = [pnr("AAA111", minuteText(0), ["SAMPLE"]), pnr("BBB222", minuteText(0), ["OTHER"])];

    expect(queueCandidates({ meta: { count: 2 }, data: entries }, booking)?.truncated).toBe(false);
    expect(queueCandidates({ data: entries }, booking)?.truncated).toBe(false);
    expect(queueCandidates({ meta: { count: 3 }, data: entries }, booking)?.truncated).toBe(true);
    // The specification's example writes the count as a string.
    expect(queueCandidates({ meta: { count: "7" }, data: entries }, booking)?.truncated).toBe(true);
    expect(queueCandidates({ meta: { count: 2 }, data: entries }, booking, 2)?.truncated).toBe(true);
    expect(RECONCILE_QUEUE_LIST_MAX).toBeGreaterThan(RECONCILE_MAX_READS);
  });

  it("[FIX-W27-SYNC AC6] count the queue's entries for the nearly-full alert: the answer's, or meta.count when it says more", () => {
    const booking = { startedAt: STARTED, leadLastName: "SAMPLE" };
    const entries = [pnr("AAA111", minuteText(0), ["SAMPLE"]), pnr("BBB222", minuteText(0), ["OTHER"])];

    expect(queueCandidates({ meta: { count: 2 }, data: entries }, booking)?.entries).toBe(2);
    expect(queueCandidates({ data: entries }, booking)?.entries).toBe(2);
    expect(queueCandidates({ meta: { count: "450" }, data: entries }, booking)?.entries).toBe(450);
    // The alert at 80 % of what one answer carries (lead decision (5) of 2026-10-23).
    expect(BOOKING_QUEUE_ALERT_ENTRIES).toBe(RECONCILE_QUEUE_LIST_MAX * 0.8);
    // Once a UTC day: the same key all day, another the next day.
    expect(bookingQueueAlertKey(new Date("2027-01-15T00:00:00.000Z"), "live")).toBe(
      bookingQueueAlertKey(new Date("2027-01-15T23:59:59.999Z"), "live"),
    );
    expect(bookingQueueAlertKey(new Date("2027-01-16T00:00:00.000Z"), "live")).toBe(
      "staff.manual_review:booking_queue_nearly_full:live:2027-01-16",
    );
  });

  it("[FIX-W25-BOOKINGS AC1] are read at most RECONCILE_MAX_READS per attempt, the next attempt going on from there", () => {
    const candidates = Array.from({ length: 7 }, (_, index) => `C${index}`);

    expect(readSlice(candidates, 1, 3)).toEqual(["C0", "C1", "C2"]);
    expect(readSlice(candidates, 2, 3)).toEqual(["C3", "C4", "C5"]);
    // Round again: every candidate is read in turn.
    expect(readSlice(candidates, 3, 3)).toEqual(["C6", "C0", "C1"]);
    expect(readSlice(candidates, 1, 7)).toEqual(candidates);
    expect(readSlice(candidates, 4, 10)).toEqual(candidates);
  });

  it("[FIX-W25-BOOKINGS AC1] leave the search incomplete when the cap is hit, the answer may be truncated or an entry cannot be read", () => {
    const booking = { startedAt: STARTED, leadLastName: "SAMPLE" };
    const locators = (count: number): string[] =>
      Array.from({ length: count }, (_, index) => `C${String(index).padStart(5, "0")}`);
    /** The gap of an answer whose attempt `attempt` reads its `readSlice`. */
    const gapOf = (reply: unknown, attempt = 1): SearchGap | "unlisted" | undefined => {
      const listed = queueCandidates(reply, booking);
      return listed === undefined
        ? "unlisted"
        : listedGap(listed, readSlice(listed.candidates, attempt).length);
    };
    const named = (count: number) =>
      queueReply(...locators(count).map((locator) => pnr(locator, minuteText(0), ["SAMPLE"])));

    // RECONCILE_MAX_READS candidates are read in one attempt: the search is complete.
    expect(queueCandidates(named(RECONCILE_MAX_READS), booking)?.candidates).toHaveLength(
      RECONCILE_MAX_READS,
    );
    expect(gapOf(named(RECONCILE_MAX_READS))).toBeUndefined();
    // One more: each attempt reads the cap, never all of them, so none proves the order absent.
    expect(queueCandidates(named(RECONCILE_MAX_READS + 1), booking)?.candidates).toHaveLength(
      RECONCILE_MAX_READS + 1,
    );
    expect(gapOf(named(RECONCILE_MAX_READS + 1), 1)).toBe("read_cap");
    expect(gapOf(named(RECONCILE_MAX_READS + 1), 2)).toBe("read_cap");
    // An answer that holds RECONCILE_QUEUE_LIST_MAX PNRs may have left the order out, whatever it lists.
    const full = queueReply(
      ...locators(RECONCILE_QUEUE_LIST_MAX).map((locator) => pnr(locator, minuteText(30), ["OTHER"])),
    );
    expect(queueCandidates(full, booking)).toMatchObject({ candidates: [], truncated: true });
    expect(gapOf(full)).toBe("queue_truncated");
    // An entry of the window with the lead's name but no record locator.
    expect(gapOf(queueReply({ ...pnr("AAA111", minuteText(0), ["SAMPLE"]), id: "not a locator" }))).toBe(
      "candidate_unreadable",
    );
    // Nothing that may be the order in a complete answer: its search proves absence once its reads find nothing.
    expect(gapOf(queueReply(pnr("BBB222", minuteText(0), ["OTHER"])))).toBeUndefined();
  });

  it("read Queue List's creation minute in UTC unless it names its offset, and the locator before the day", () => {
    expect(queueCreationOf({ creation: { dateTime: "2026-01-15T10:01" } })?.toISOString()).toBe(
      "2026-01-15T10:01:00.000Z",
    );
    expect(queueCreationOf({ creation: { dateTime: "2026-01-15T11:01:30+01:00" } })?.toISOString()).toBe(
      "2026-01-15T10:01:30.000Z",
    );
    expect(queueCreationOf({ creation: {} })).toBeUndefined();
    expect(queueRecordLocatorOf({ id: "abc123-2026-01-15" })).toBe("ABC123");
    expect(queueRecordLocatorOf({ id: "ABC123" })).toBe("ABC123");
    expect(queueRecordLocatorOf({ id: 42 })).toBeUndefined();
  });
});

describe("the order of a booking", () => {
  it("[OBE-043 AC3] is never accepted for a PNR with the right name but no VELEXIS remark", () => {
    // The right traveller and time, no remark at all, or only the traveller's special request.
    expect(orderOfBooking(byReference(undefined), REFERENCE)).toBeUndefined();
    expect(
      orderOfBooking(
        byReference([{ subType: "GENERAL_MISCELLANEOUS", text: "VEGETARIAN MEAL PLEASE" }]),
        REFERENCE,
      ),
    ).toBeUndefined();
    // Another booking's remark, the right text under another sub-type, a remark that only starts the same.
    expect(
      orderOfBooking(byReference([{ subType: "BACKOFFICE", text: `VELEXIS ${OTHER_REFERENCE}` }]), REFERENCE),
    ).toBeUndefined();
    expect(
      orderOfBooking(
        byReference([{ subType: "GENERAL_MISCELLANEOUS", text: `VELEXIS ${REFERENCE}` }]),
        REFERENCE,
      ),
    ).toBeUndefined();
    expect(
      orderOfBooking(byReference([{ subType: "BACKOFFICE", text: `VELEXIS ${REFERENCE}X` }]), REFERENCE),
    ).toBeUndefined();
    expect(carriesVelexisRemark({ remarks: { general: "VELEXIS" } }, REFERENCE)).toBe(false);
  });

  it("is the order that carries the BACKOFFICE remark VELEXIS <reference>, read as Flight Create Orders answers", () => {
    const reply = byReference([
      { subType: "GENERAL_MISCELLANEOUS", text: "WINDOW SEAT IF POSSIBLE" },
      // Amadeus may answer it in lower case or with other spacing: the same remark.
      { subType: "backoffice", text: ` velexis  ${REFERENCE.toLowerCase()} ` },
    ]);

    const order = orderOfBooking(reply, REFERENCE);

    expect(order).toBeDefined();
    expect(order?.records[0]?.reference).toMatch(/^[A-Z0-9]{6}$/);
    expect(order?.offers).toHaveLength(1);
  });

  it("is null when the order with the remark cannot be read: it exists, so the booking is never failed for it", () => {
    const reply = {
      data: [
        {
          id: "eJzTd9f3NjIJdgMADeQCtg",
          remarks: { general: [{ subType: "BACKOFFICE", text: `VELEXIS ${REFERENCE}` }] },
        },
      ],
    };

    expect(orderOfBooking(reply, REFERENCE)).toBeNull();
    expect(orderOfBooking({ data: [] }, REFERENCE)).toBeUndefined();
  });
});

describe("a failed call of the search", () => {
  it("[FIX-W26-BOOKINGS AC2] counts a rate limit, a timeout, a 5xx and a network error as transient, a refusal or a bug not", () => {
    const amadeus = (failure: ConstructorParameters<typeof AmadeusCallError>[1]): AppError =>
      mapAmadeusError("listQueue", failure);
    // Our buckets (no request sent), Amadeus's 429 and 502/503, a gateway's 504, no answer in time, a reset or a
    // connection never made, a 500 with 141 SYSTEM ERROR and any other 5xx.
    for (const error of [
      new AppError("RATE_LIMITED"),
      new AppError("SERVICE_UNAVAILABLE"),
      amadeus({ kind: "http", status: 429, issues: [] }),
      amadeus({ kind: "http", status: 502, issues: [] }),
      amadeus({ kind: "http", status: 503, issues: [] }),
      amadeus({ kind: "http", status: 504, issues: [] }),
      amadeus({
        kind: "http",
        status: 500,
        issues: [{ status: 500, code: 141, title: "SYSTEM ERROR HAS OCCURRED" }],
      }),
      amadeus({ kind: "http", status: 599, issues: [] }),
      amadeus({ kind: "timeout" }),
      amadeus({ kind: "network", code: "ECONNRESET" }),
      amadeus({ kind: "network", code: "ECONNREFUSED" }),
    ]) {
      expect(transientFailure(error), `${error.code}: ${String(error.cause)}`).toBe(true);
    }
    // A refusal, an office Amadeus refuses, credentials it refuses, an answer that cannot be read, a bug.
    for (const error of [
      amadeus({ kind: "http", status: 400, issues: [{ status: 400, code: 477, title: "INVALID FORMAT" }] }),
      amadeus({ kind: "http", status: 403, issues: [] }),
      amadeus({ kind: "http", status: 401, issues: [] }),
      amadeus({ kind: "http", status: 200, issues: [] }),
      new AppError("SUPPLIER_ERROR"),
      new AppError("SUPPLIER_NOT_CONFIGURED"),
      new Error("a bug"),
      undefined,
    ]) {
      expect(transientFailure(error), String(error)).toBe(false);
    }
  });
});

// ---- The call ------------------------------------------------------------------------------------------------------

const OFFICE = "NCE1A0955";
const OTHER_OFFICE = "PAR1A0001";

/** A client answer of `body` with its call record (and whose credentials served it, OBE-151, when given). */
function reply(body: unknown, status = 200, credentialSource?: "tenant" | "velexis") {
  return {
    body,
    call: {
      supplierRequestId: "sreq_01JA4CH3G1K4N7R0V3X6A9D2F5",
      officeId: OFFICE,
      status,
      durationMs: 7,
      correlationId: null,
      attempts: 1,
      ...(credentialSource === undefined ? {} : { credentialSource }),
    },
  };
}

/** An Amadeus error of `operation` as the client throws it. */
const amadeusError = (
  operation: "listQueue" | "getFlightOrderByReference",
  failure: ConstructorParameters<typeof AmadeusCallError>[1],
): AppError => mapAmadeusError(operation, failure);

/** A client with the answers given: Queue List's, each record locator's read, and the tenant's own offices. */
function fakeClient(answers: {
  readonly queue?: unknown;
  readonly reads?: Readonly<Record<string, unknown>>;
  readonly offices?: readonly string[];
}) {
  const answer = (value: unknown) =>
    value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  const listQueue = vi.fn(() => answer(answers.queue ?? reply(queueReply())));
  const getFlightOrderByReference = vi.fn((_context: unknown, request: { query: { reference: string } }) =>
    answer(
      answers.reads?.[request.query.reference] ??
        amadeusError("getFlightOrderByReference", { kind: "http", status: 404, issues: [] }),
    ),
  );
  const tenantOffices = vi.fn(() =>
    Promise.resolve({ connection: {}, orderOfficeIds: answers.offices ?? [OFFICE] }),
  );
  const client = { listQueue, getFlightOrderByReference, tenantOffices } as unknown as AmadeusClient;
  return { client, listQueue, getFlightOrderByReference, tenantOffices };
}

const CONTEXT: FindOrderContext = {
  tenantId: "ten_01JALPHA0000000000000000AA",
  environment: "test",
  operation: RECONCILE_OPERATION,
  requestId: "req-reconcile-0001",
  bookingId: BOOKING_ID,
  signal: new AbortController().signal,
};

/** The search after a lost answer of the booking sent at STARTED, of the lead SAMPLE, in queue 50. */
function searchQuery(
  changes: Partial<Extract<FindOrderQuery["where"], { kind: "search" }>> = {},
): FindOrderQuery {
  return {
    reference: REFERENCE,
    queuingOfficeId: OFFICE,
    where: {
      kind: "search",
      queue: { number: 50, category: 0 },
      leadLastName: "SAMPLE",
      sentAt: STARTED,
      attempt: 1,
      ...changes,
    },
  };
}

/** The booking's order read by reference: the fixture with the booking's remark, in `office`. */
function bookingOrder(office = OFFICE, reference = REFERENCE): Record<string, unknown> {
  const body = byReference([{ subType: "BACKOFFICE", text: `VELEXIS ${reference}` }]);
  const [data] = body["data"] as Record<string, unknown>[];
  return { ...body, data: [{ ...data, ownerOfficeId: office, queuingOfficeId: office }] };
}

describe("the search after a lost answer [OBE-135]", () => {
  it("answers found only with the order that carries the booking's remark, read and redacted as the record step stores it", async () => {
    const order = bookingOrder();
    const { client, getFlightOrderByReference } = fakeClient({
      queue: reply(
        queueReply(pnr("AAA111", minuteText(0), ["SAMPLE"]), pnr("BBB222", minuteText(1), ["SAMPLE"])),
      ),
      reads: { AAA111: reply(byReference(undefined)), BBB222: reply(order) },
    });

    const answer = await new AmadeusFindOrderCall(client).find(CONTEXT, searchQuery());

    const created = orderOfBooking(order, REFERENCE);
    expect(created).toBeTruthy();
    expect(answer).toEqual({
      outcome: "found",
      order: neutralOrderOf(created!),
      call: { supplierRequestId: "sreq_01JA4CH3G1K4N7R0V3X6A9D2F5", durationMs: 7 },
      queueEntries: 2,
    });
    // A name alone never is the order: the first PNR was read and passed over.
    expect(getFlightOrderByReference.mock.calls.map(([, request]) => request.query.reference)).toEqual([
      "AAA111",
      "BBB222",
    ]);
  });

  it("answers absent only after a complete search: every candidate read, none with the remark", async () => {
    const { client } = fakeClient({
      queue: reply(
        queueReply(pnr("AAA111", minuteText(0), ["SAMPLE"]), pnr("CCC333", minuteText(0), ["OTHER"])),
      ),
      // AAA111 is not the booking's; a 404 is a PNR that is not ours.
      reads: { AAA111: reply(byReference([{ subType: "BACKOFFICE", text: `VELEXIS ${OTHER_REFERENCE}` }])) },
    });

    expect(await new AmadeusFindOrderCall(client).find(CONTEXT, searchQuery())).toEqual({
      outcome: "absent",
      reason: "no_remark",
      candidates: 1,
      queueEntries: 2,
    });
    const { client: purged } = fakeClient({
      queue: reply(queueReply(pnr("AAA111", minuteText(0), ["SAMPLE"]))),
    });
    expect(await new AmadeusFindOrderCall(purged).find(CONTEXT, searchQuery())).toMatchObject({
      outcome: "absent",
      candidates: 1,
    });
  });

  it("answers incomplete otherwise, with the gap, the public error, whether it is transient, and the queue's entries", async () => {
    const timeout = amadeusError("getFlightOrderByReference", { kind: "timeout" });
    const refusal = amadeusError("getFlightOrderByReference", { kind: "http", status: 400, issues: [] });
    const listed = reply(
      queueReply(pnr("AAA111", minuteText(0), ["SAMPLE"]), pnr("BBB222", minuteText(0), ["SAMPLE"])),
    );
    const find = (answers: Parameters<typeof fakeClient>[0], query = searchQuery()) =>
      new AmadeusFindOrderCall(fakeClient(answers).client).find(CONTEXT, query);

    // A read that timed out: transient, the other PNR still read.
    expect(await find({ queue: listed, reads: { AAA111: timeout } })).toEqual({
      outcome: "incomplete",
      gap: "read_failed",
      error: timeout,
      transient: true,
      candidates: 2,
      read: 2,
      unreadable: 0,
      queueEntries: 2,
    });
    // A refusal is not transient, even beside a timeout.
    expect(await find({ queue: listed, reads: { AAA111: timeout, BBB222: refusal } })).toMatchObject({
      outcome: "incomplete",
      gap: "read_failed",
      error: timeout,
      transient: false,
    });
    // Queue List failed: transient for a 5xx, no entries known.
    const unavailable = amadeusError("listQueue", { kind: "http", status: 503, issues: [] });
    const failed = await find({ queue: unavailable });
    expect(failed).toEqual({
      outcome: "incomplete",
      gap: "queue_failed",
      error: unavailable,
      transient: true,
      candidates: 0,
      read: 0,
      unreadable: 0,
    });
    // A bug of the client is no client error: 500 INTERNAL_ERROR, never thrown.
    const bug = await find({ queue: new Error("a bug") });
    expect(bug).toMatchObject({ outcome: "incomplete", gap: "queue_failed", transient: false });
    expect(
      isAppError(bug.outcome === "incomplete" ? bug.error : undefined) &&
        bug.outcome === "incomplete" &&
        bug.error.code,
    ).toBe("INTERNAL_ERROR");
    // Something that is not a list, and a booking without a lead name.
    expect(await find({ queue: reply({ data: "none" }) })).toMatchObject({
      outcome: "incomplete",
      gap: "queue_unreadable",
      transient: false,
    });
    expect(await find({ queue: listed }, searchQuery({ leadLastName: "" }))).toMatchObject({
      outcome: "incomplete",
      gap: "lead_unknown",
      transient: false,
    });
    // The order with the remark that cannot be read: it exists, never absent.
    const unreadable = reply({
      data: [
        {
          id: "eJzTd9f3NjIJdgMADeQCtg",
          remarks: { general: [{ subType: "BACKOFFICE", text: `VELEXIS ${REFERENCE}` }] },
        },
      ],
    });
    expect(await find({ queue: listed, reads: { AAA111: unreadable } })).toMatchObject({
      outcome: "incomplete",
      gap: "order_unreadable",
      transient: false,
    });
    // More candidates than one attempt reads: read_cap, never transient, the next attempt reading the next ones.
    const many = Array.from({ length: RECONCILE_MAX_READS + 1 }, (_, index) =>
      pnr(`Q${String(index).padStart(5, "0")}`, minuteText(0), ["SAMPLE"]),
    );
    expect(await find({ queue: reply(queueReply(...many)) })).toMatchObject({
      outcome: "incomplete",
      gap: "read_cap",
      transient: false,
      candidates: RECONCILE_MAX_READS + 1,
      read: RECONCILE_MAX_READS,
    });
  });

  it("names the booking's queuing office in Queue List and every read, so the releasing-office rule serves them [OBE-079 AC1]", async () => {
    const { client, listQueue, getFlightOrderByReference } = fakeClient({
      queue: reply(queueReply(pnr("AAA111", minuteText(0), ["SAMPLE"]))),
    });

    await new AmadeusFindOrderCall(client).find(CONTEXT, searchQuery());

    const context = findOrderCallContext(CONTEXT, OFFICE);
    expect(context).toEqual({
      tenantId: CONTEXT.tenantId,
      environment: "test",
      operation: RECONCILE_OPERATION,
      requestId: "req-reconcile-0001",
      bookingId: BOOKING_ID,
      orderOffice: OFFICE,
    });
    expect(listQueue).toHaveBeenCalledWith(context, {
      queueId: 50,
      query: { category: 0, max: RECONCILE_QUEUE_LIST_MAX, officeId: OFFICE },
    });
    expect(getFlightOrderByReference).toHaveBeenCalledWith(context, {
      query: { reference: "AAA111", originSystemCode: "GDS" },
    });
    // A booking without a queuing office names none: the connection's current credentials and offices.
    expect(findOrderCallContext(CONTEXT, null)).not.toHaveProperty("orderOffice");
  });

  it("is refused without the booking's queue: the caller asks for it first", async () => {
    const { client, listQueue } = fakeClient({});
    await expect(
      new AmadeusFindOrderCall(client).find(CONTEXT, searchQuery({ queue: null })),
    ).rejects.toThrow(/needs the booking's queue/);
    expect(listQueue).not.toHaveBeenCalled();
  });
});

describe("the read of the record locator staff give [OBE-135]", () => {
  const byLocator: FindOrderQuery = {
    reference: REFERENCE,
    queuingOfficeId: OFFICE,
    where: { kind: "record_locator", recordLocator: "ABC123" },
  };
  const read = (answers: Parameters<typeof fakeClient>[0]) =>
    new AmadeusFindOrderCall(fakeClient(answers).client).find(CONTEXT, byLocator);

  it("answers found with the tenant's order that carries the remark, the other offices' withheld from the supplier log", async () => {
    const own = bookingOrder();
    const other = bookingOrder(OTHER_OFFICE);
    const both = {
      data: [...(other["data"] as unknown[]), ...(own["data"] as unknown[])],
      dictionaries: own["dictionaries"],
    };
    const { client, getFlightOrderByReference, tenantOffices } = fakeClient({
      reads: { ABC123: reply(both) },
    });

    const answer = await new AmadeusFindOrderCall(client).find(CONTEXT, byLocator);

    expect(answer).toMatchObject({
      outcome: "found",
      call: { supplierRequestId: "sreq_01JA4CH3G1K4N7R0V3X6A9D2F5" },
    });
    expect(answer.outcome === "found" && answer.order).toEqual(
      neutralOrderOf(orderOfBooking(own, REFERENCE)!),
    );
    expect(tenantOffices).toHaveBeenCalledWith(CONTEXT.tenantId, "test");
    const [context, request, options] = getFlightOrderByReference.mock.calls[0] as unknown as [
      unknown,
      unknown,
      { recordedResponse: (body: unknown) => unknown },
    ];
    expect([context, request]).toEqual([
      findOrderCallContext(CONTEXT, OFFICE),
      { query: { reference: "ABC123", originSystemCode: "GDS" } },
    ]);
    expect(options.recordedResponse(both)).toEqual(pnrWithheldResponseOf([OFFICE])(both));
  });

  it("takes the orders of data, a list or one order", async () => {
    const own = bookingOrder();
    const [order] = own["data"] as unknown[];
    expect(await read({ reads: { ABC123: reply(own) } })).toMatchObject({ outcome: "found" });
    expect(
      await read({ reads: { ABC123: reply({ data: order, dictionaries: own["dictionaries"] }) } }),
    ).toMatchObject({
      outcome: "found",
    });
  });

  it("answers Amadeus's 404 and a 200 without an order as absent no_order, with the supplier's mark", async () => {
    const amadeus404 = amadeusError("getFlightOrderByReference", { kind: "http", status: 404, issues: [] });
    expect(await read({ reads: { ABC123: amadeus404 } })).toEqual({
      outcome: "absent",
      reason: "no_order",
      error: amadeus404,
      candidates: 0,
    });
    for (const body of [
      { data: [] },
      {},
      { data: null },
      { data: ["not an order"] },
      { meta: { count: 0 } },
    ]) {
      // The OTA's own source: the mark (OBE-151).
      const answer = await read({ reads: { ABC123: reply(body, 200, "tenant") } });
      expect(answer).toMatchObject({ outcome: "absent", reason: "no_order", candidates: 0 });
      expect(answer.outcome === "absent" && answer.error?.supplier).toEqual({
        provider: "amadeus",
        status: 200,
      });
    }
    // OBE-151: a read on Velexis's account (or one whose owner is not known) carries no issue.
    for (const credentialSource of ["velexis", undefined] as const) {
      const answer = await read({ reads: { ABC123: reply({ data: [] }, 200, credentialSource) } });
      expect(answer).toMatchObject({ outcome: "absent", reason: "no_order", candidates: 0 });
      expect(answer.outcome === "absent" && [answer.error?.code, answer.error?.supplier]).toEqual([
        "NOT_FOUND",
        undefined,
      ]);
    }
  });

  it("answers absent other_office when every order is another office's, and no_remark when none of the tenant's carries the remark", async () => {
    expect(await read({ reads: { ABC123: reply(bookingOrder(OTHER_OFFICE)) } })).toEqual({
      outcome: "absent",
      reason: "other_office",
      candidates: 0,
    });
    expect(await read({ reads: { ABC123: reply(bookingOrder(OFFICE, OTHER_REFERENCE)) } })).toEqual({
      outcome: "absent",
      reason: "no_remark",
      candidates: 1,
    });
  });

  it("answers incomplete for an order with the remark that cannot be read, a failed read, or a body that is no JSON object", async () => {
    const unreadable = {
      data: [
        {
          id: "eJzTd9f3NjIJdgMADeQCtg",
          ownerOfficeId: OFFICE,
          remarks: { general: [{ subType: "BACKOFFICE", text: `VELEXIS ${REFERENCE}` }] },
        },
      ],
    };
    expect(await read({ reads: { ABC123: reply(unreadable) } })).toMatchObject({
      outcome: "incomplete",
      gap: "order_unreadable",
      transient: false,
    });
    const rateLimited = new AppError("RATE_LIMITED");
    expect(await read({ reads: { ABC123: rateLimited } })).toMatchObject({
      outcome: "incomplete",
      gap: "read_failed",
      error: rateLimited,
      transient: true,
    });
    for (const body of [undefined, "<html>", ["an order"]]) {
      const answer = await read({ reads: { ABC123: reply(body) } });
      expect(answer).toMatchObject({ outcome: "incomplete", gap: "read_failed", transient: false });
      expect(answer.outcome === "incomplete" && [answer.error.code, answer.error.supplier]).toEqual([
        "SUPPLIER_ERROR",
        undefined,
      ]);
    }
    // The tenant's offices could not be read: no read is sent, the resolver's error is the answer.
    const { client, getFlightOrderByReference, tenantOffices } = fakeClient({});
    const notConfigured = new AppError("SUPPLIER_NOT_CONFIGURED");
    tenantOffices.mockRejectedValueOnce(notConfigured);
    expect(await new AmadeusFindOrderCall(client).find(CONTEXT, byLocator)).toMatchObject({
      outcome: "incomplete",
      error: notConfigured,
    });
    expect(getFlightOrderByReference).not.toHaveBeenCalled();
  });

  it("throws a defect of the client, as the review closure did", async () => {
    await expect(read({ reads: { ABC123: new Error("a bug") } })).rejects.toThrow("a bug");
  });
});

describe("the copies of the booking's remark and of the office rule [OBE-135]", () => {
  it("are the bookings module's remark prefix and sub-type", () => {
    expect(VELEXIS_REMARK_PREFIX).toBe(BOOKING_REMARK_PREFIX);
    expect(VELEXIS_REMARK_SUBTYPE).toBe(BOOKING_REMARK_SUBTYPE);
    // The remark the order request writes is the one the search accepts.
    expect(
      carriesVelexisRemark(
        { remarks: { general: [{ subType: BOOKING_REMARK_SUBTYPE, text: velexisRemarkText(REFERENCE) }] } },
        REFERENCE,
      ),
    ).toBe(true);
  });

  it("are the PNR import's office rule", () => {
    const orders = [
      { id: "1", ownerOfficeId: OFFICE },
      { id: "2", queuingOfficeId: OFFICE },
      { id: "3", ownerOfficeId: OTHER_OFFICE, queuingOfficeId: OFFICE },
      { id: "4" },
      { id: "5", ownerOfficeId: "", queuingOfficeId: OTHER_OFFICE },
    ];
    for (const order of orders) {
      expect(orderOfficeOf(order)).toBe(pnrOrderOfficeOf(order));
    }
    expect(partitionOrders(orders, [OFFICE])).toEqual(pnrPartitionOrders(orders, [OFFICE]));
    const body = { data: orders, included: { bags: {} }, dictionaries: { locations: {} } };
    const { withheld } = partitionOrders(orders, [OFFICE]);
    expect(withheldBody(body, withheld)).toEqual(pnrWithheldBody(body, withheld));
    expect(withheldBody({ data: orders[2] }, [orders[2]!])).toEqual(
      pnrWithheldBody({ data: orders[2] }, [orders[2]!]),
    );
    for (const answer of [body, { data: orders[0] }, "<html>", { data: [] }]) {
      expect(withheldResponseOf([OFFICE])(answer)).toEqual(pnrWithheldResponseOf([OFFICE])(answer));
    }
  });
});
