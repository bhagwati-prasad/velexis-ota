// The pure rules of bookings.cancel (OBE-049, cancellation.service.ts): which payment the money step acts on, how a
// Flight Order Management DELETE ended, the answers of errors that changed nothing, the state a booking's cancellation
// events give, the worker's reading of an order, and the facts the fee engine prices a booking's cancellation with;
// since OBE-063 the rules of a staff cancellation (console.bookings.cancel): the refund modes, the refunds reasons, the
// stored reason, the flag's staff part and the airline's refusal. No service is called; the flows are proven in test/integration/bookings/cancel.int.test.ts.
// Since OAD-026 the reason of a request's staff alert for each kind of source (`requestAlertReasonOf`).
import { AppError } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { FakeAdapter } from "../../test/supply/fake-adapter";
import { AmadeusCallError } from "../supply/adapters/amadeus/error-mapper";
import type { PaymentRow } from "../payments/payments.repository";
import { ORDER_NOT_FOUND_WARNING, type RefreshOutcome } from "./booking-sync.service";
import type { BookingChildren, BookingRow } from "./bookings.repository";
import { localDayOf } from "./cancellation-mode";
import { SupplyEngine } from "../supply/engine";
import type { ServicingCapability } from "../supply/interface";
import { UnknownSupplierError } from "../supply/registry/supply-registry";
import { AMADEUS_SUPPLIER } from "./supplier-order";
import {
  authorisationSettlementOf,
  BOOKING_BUSY_RETRY_AFTER_SECONDS,
  BookingBusyError,
  CANCELLATION_EVENTS,
  CancellationRecorder,
  CancellationService,
  cancellationCheckJob,
  cancellationStateOf,
  cancelReasonOf,
  checkRunOf,
  consoleRefundReasonOf,
  flagOf,
  moneyOf,
  ORDER_GONE_WARNING,
  orderCancelled,
  parseCancellationCheckJobData,
  pricingInputOfBooking,
  quoteValid,
  REFUND_NOT_AVAILABLE_MESSAGE,
  refundReasonOf,
  REQUEST_ONLY_WARNING,
  requestAlertReasonOf,
  requestAlertsStaff,
  retryAfterOf,
  selfServiceCancellationOf,
  staffCancellationOf,
  staffRefundOf,
  staffRefusalOf,
  staffRequestRefundRefusalOf,
  STAFF_REQUEST_ONLY_WARNING,
  staffStepOf,
  unsentAnswer,
  type CancellationAsk,
  type CancellationEventRow,
  type CancellationQuote,
} from "./cancellation.service";

/** A source that serves every after-sales operation by API (OBE-136), as Amadeus does `cancel` and `void`. */
const BY_API: ServicingCapability = Object.freeze({
  cancel: "api",
  void: "api",
  refund: "api",
  change: "api",
});

const BOOKING_ID = "bkg_01JA4CG3S8W1Z4C7F0H3M6P9T2";
const TENANT_ID = "ten_01JA4CG3S8W1Z4C7F0H3L6P9T2";

function payment(overrides: Partial<PaymentRow>): PaymentRow {
  return {
    id: "pay_1",
    environment: "test",
    checkoutId: null,
    bookingId: BOOKING_ID,
    customerId: null,
    provider: "stripe",
    providerConnectionId: null,
    providerPaymentId: "pi_1",
    method: "card",
    captureMethod: "manual",
    currency: "EUR",
    amount: "125.47",
    cardFeeAmount: "0",
    amountAuthorized: "125.47",
    amountCaptured: "125.47",
    amountRefunded: "0",
    status: "captured",
    cardBrand: "VISA",
    cardBin: null,
    cardLast4: "4242",
    cardExpMonth: null,
    cardExpYear: null,
    threeDs: null,
    nextAction: null,
    failureCode: null,
    failureMessage: null,
    authorizedAt: null,
    capturedAt: null,
    canceledAt: null,
    version: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    checkoutCustomerId: null,
    checkoutIsGuest: false,
    ...overrides,
  };
}

/** An Amadeus answer of `status` (none: no answer in time) as the client throws it, with the API code `code`. */
const amadeusError = (
  code: ConstructorParameters<typeof AppError>[0],
  status: number | undefined,
): AppError =>
  new AppError(code, {
    cause: new AmadeusCallError(
      "cancelFlightOrder",
      status === undefined ? { kind: "timeout" } : { kind: "http", status, issues: [] },
    ),
  });

describe("the payment of the money step", () => {
  it("refunds a captured Stripe payment while something is left, else voids an authorisation, else the airline's", () => {
    const captured = payment({ id: "pay_c" });
    const authorised = payment({ id: "pay_a", status: "authorized", amountCaptured: "0" });
    const airline = payment({
      id: "pay_x",
      provider: "airline",
      method: "airline_card",
      providerPaymentId: null,
    });
    expect(moneyOf([authorised, captured], new Map())).toEqual({
      row: captured,
      estimate: { kind: "stripe_captured", captured: "125.47", refundable: "125.47" },
    });
    // Partly refunded: what it captured, and what is left.
    expect(
      moneyOf(
        [payment({ status: "partially_refunded", amountRefunded: "25.47" })],
        new Map([["pay_1", "50.00"]]),
      )?.estimate,
    ).toEqual({ kind: "stripe_captured", captured: "125.47", refundable: "50.00" });
    // Refunded in full meanwhile (in flight counts): nothing to refund, the authorisation comes next.
    expect(moneyOf([captured, authorised], new Map([["pay_c", "125.47"]]))?.estimate.kind).toBe(
      "stripe_authorized",
    );
    expect(moneyOf([airline], new Map())).toEqual({
      row: airline,
      estimate: { kind: "airline", charged: "125.47" },
    });
    expect(
      moneyOf([payment({ status: "canceled" }), payment({ status: "failed" })], new Map()),
    ).toBeUndefined();
  });
});

describe("an authorisation the cancellation settles", () => {
  it("[FIX-W28-CANCEL AC1] captures the amount kept and releases the rest; voids it when nothing is kept", () => {
    // 125.47 authorised, 100.47 back: 25.00 captured (the fees kept), 100.47 released.
    expect(authorisationSettlementOf("125.47", "100.47", 2)).toEqual({
      kind: "capture",
      amount: "25.00",
      release: "100.47",
    });
    // Everything kept: the whole authorisation captured, nothing released.
    expect(authorisationSettlementOf("125.47", "0.00", 2)).toEqual({
      kind: "capture",
      amount: "125.47",
      release: "0.00",
    });
    // Nothing kept: only then a void.
    expect(authorisationSettlementOf("125.47", "125.47", 2)).toEqual({ kind: "void" });
    // An estimate above the authorisation releases no more than it holds.
    expect(authorisationSettlementOf("125.47", "200.00", 2)).toEqual({ kind: "void" });
    expect(authorisationSettlementOf("12000", "11500", 0)).toEqual({
      kind: "capture",
      amount: "500",
      release: "11500",
    });
  });
});

describe("how a DELETE ended", () => {
  // OBE-136, its step 2: `deleteFailureOf` moved into the Amadeus adapter with its test ("tells an order Amadeus no
  // longer has, a conflict, a refusal, a request never sent and an unknown outcome apart"), unchanged:
  // src/supply/adapters/amadeus/order-failures.test.ts.

  it("answers an error that changed nothing in the operation's codes, never with a 504", () => {
    expect((unsentAnswer(new AppError("SUPPLIER_TIMEOUT")) as AppError).code).toBe("SUPPLIER_UNAVAILABLE");
    expect((unsentAnswer(new AppError("OFFICE_NOT_ALLOWED")) as AppError).code).toBe(
      "SUPPLIER_NOT_CONFIGURED",
    );
    expect((unsentAnswer(new AppError("RATE_LIMITED")) as AppError).code).toBe("RATE_LIMITED");
    expect((unsentAnswer(new AppError("SUPPLIER_REJECTED")) as AppError).code).toBe("SUPPLIER_ERROR");
    const bug = new Error("a bug");
    expect(unsentAnswer(bug)).toBe(bug);
  });
});

describe("the state of a booking's cancellation", () => {
  const row = (type: string, data: unknown = {}, offsetMs = 0): CancellationEventRow => ({
    type,
    actorType: "customer",
    actorId: "cus_1",
    data,
    createdAt: new Date(Date.now() + offsetMs),
  });
  const flagData = {
    mode: "release",
    reasonCode: "illness",
    comment: "Sick",
    estimate: { amountPaid: "125.47", estimatedRefund: "100.47", penalty: "0.00", otaFee: "25.00" },
    currency: "EUR",
    requestedAt: new Date().toISOString(),
    until: new Date(Date.now() + 15 * 60_000).toISOString(),
    actor: { type: "customer", id: "cus_1" },
    requestId: "req_1",
  };

  it("reads the flag of a DELETE without an answer", () => {
    expect(flagOf(row(CANCELLATION_EVENTS.timeout, flagData))).toMatchObject({
      mode: "release",
      reasonCode: "illness",
      comment: "Sick",
      estimate: { estimatedRefund: "100.47" },
      actor: { type: "customer", id: "cus_1" },
    });
    expect(flagOf(row(CANCELLATION_EVENTS.timeout, { ...flagData, mode: "request_only" }))).toBeUndefined();
    expect(flagOf(row(CANCELLATION_EVENTS.timeout, { ...flagData, estimate: {} }))).toBeUndefined();
  });

  it("is undecided after a flag, decided by a later event, and pending while a request waits", () => {
    const flag = row(CANCELLATION_EVENTS.timeout, flagData);
    expect(cancellationStateOf([])).toEqual({ kind: "none" });
    expect(cancellationStateOf([flag]).kind).toBe("undecided");
    expect(cancellationStateOf([row(CANCELLATION_EVENTS.manualReview, {}, 1), flag]).kind).toBe("undecided");
    expect(cancellationStateOf([row(CANCELLATION_EVENTS.notApplied, {}, 1), flag])).toEqual({
      kind: "not_applied",
    });
    const request = row(CANCELLATION_EVENTS.requested);
    expect(cancellationStateOf([request])).toEqual({ kind: "requested", event: request });
    // A flag whose data cannot be read decides nothing.
    expect(cancellationStateOf([row(CANCELLATION_EVENTS.timeout, {})])).toEqual({ kind: "none" });
  });
});

describe("the worker's reading of an order", () => {
  const order = (...statuses: string[]) => ({
    flightOffers: [{ itineraries: [{ segments: statuses.map((bookingStatus) => ({ bookingStatus })) }] }],
  });

  it("counts an order cancelled only when every segment is", () => {
    expect(orderCancelled(order("CANCELLED", "CANCELLED"))).toBe(true);
    expect(orderCancelled(order("CANCELLED", "CONFIRMED"))).toBe(false);
    expect(orderCancelled(order())).toBe(false);
    expect(orderCancelled({})).toBe(false);
  });
});

describe("the check job", () => {
  it("has the two ids only and a deterministic id per flag and run, the first 30 s later", () => {
    const deadline = Date.now() + 15 * 60_000;
    expect(cancellationCheckJob(TENANT_ID, BOOKING_ID, deadline, 1)).toEqual({
      name: "booking.cancellation_check",
      data: { tenantId: TENANT_ID, bookingId: BOOKING_ID },
      opts: { jobId: `booking.cancellation_check:${BOOKING_ID}:${deadline}-1`, delay: 30_000 },
    });
    const later = cancellationCheckJob(TENANT_ID, BOOKING_ID, deadline, 4);
    expect(later.opts).toEqual({
      jobId: `booking.cancellation_check:${BOOKING_ID}:${deadline}-4`,
      delay: 60_000,
    });
    // BullMQ wants exactly three parts in a custom id with `:`.
    expect(later.opts.jobId.split(":")).toHaveLength(3);
    expect(checkRunOf({ id: later.opts.jobId })).toEqual({ deadlineMs: deadline, run: 4 });
    expect(checkRunOf({ id: "something-else" })).toEqual({ deadlineMs: 0, run: 1 });
    expect(parseCancellationCheckJobData({ tenantId: TENANT_ID, bookingId: BOOKING_ID })).toBeDefined();
    expect(
      parseCancellationCheckJobData({ tenantId: TENANT_ID, bookingId: BOOKING_ID, extra: 1 }),
    ).toBeUndefined();
    expect(parseCancellationCheckJobData({ tenantId: TENANT_ID, bookingId: "bkg_x" })).toBeUndefined();
  });
});

describe("small rules", () => {
  it("maps the customer's reason codes to refund reasons", () => {
    expect(refundReasonOf("schedule_change")).toBe("schedule_change");
    expect(refundReasonOf("duplicate_booking")).toBe("duplicate");
    expect(refundReasonOf("illness")).toBe("customer_request");
  });

  it("[FIX-W28-CANCEL AC5] gives Retry-After to the 503 of a booking another claim holds, and to no other error", () => {
    // The claim's own 503 (cancellation.service.ts bookingBusy) carries a BookingBusyError as its cause.
    const busy = new AppError("SERVICE_UNAVAILABLE", { cause: new BookingBusyError("held") });
    expect(retryAfterOf(busy)).toBe(BOOKING_BUSY_RETRY_AFTER_SECONDS);
    expect(BOOKING_BUSY_RETRY_AFTER_SECONDS).toBe(1);
    expect(retryAfterOf(new AppError("SERVICE_UNAVAILABLE"))).toBeUndefined();
    expect(retryAfterOf(new Error("x"))).toBeUndefined();
  });

  it("keeps self-service cancellation off unless the OTA turned it on", () => {
    expect(selfServiceCancellationOf({ selfServiceCancellation: true })).toBe(true);
    expect(selfServiceCancellationOf({})).toBe(false);
    expect(selfServiceCancellationOf(null)).toBe(false);
  });

  it("uses a cached quote for its version only, while it and its void window are valid", () => {
    const now = new Date();
    const quote = {
      bookingId: BOOKING_ID,
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      voidDeadlineAt: null,
    } as unknown as CancellationQuote;
    expect(quoteValid({ v: 1, version: 2, quote }, 2, now)).toBe(true);
    expect(quoteValid({ v: 1, version: 2, quote }, 3, now)).toBe(false);
    expect(quoteValid({ v: 1, version: 2, quote: { ...quote, expiresAt: now.toISOString() } }, 2, now)).toBe(
      false,
    );
    expect(
      quoteValid({ v: 1, version: 2, quote: { ...quote, voidDeadlineAt: now.toISOString() } }, 2, now),
    ).toBe(false);
    // A refusal is never reused: a cancellation undecided when it was made may be decided now, at the same version.
    expect(quoteValid({ v: 1, version: 2, quote: { ...quote, mode: "not_allowed" } }, 2, now)).toBe(false);
  });

  it("prices a booking's cancellation with the facts of its own rows", () => {
    const booking = {
      currency: "EUR",
      netAmount: "98.47",
      originIata: "MAD",
      destinationIata: "ORY",
      validatingCarrier: "IB",
      tripType: "one_way",
      originSystemCode: "GDS",
      channel: "storefront",
    } as BookingRow;
    const children = {
      travelers: [{ travelerType: "ADULT" }, { travelerType: "CHILD" }, { travelerType: "ADULT" }],
      segments: [
        { departureIata: "MAD", arrivalIata: "ORY", carrierCode: "IB", cabin: "ECONOMY" },
        { departureIata: "ORY", arrivalIata: "MAD", carrierCode: "UX", cabin: null },
      ],
    } as unknown as BookingChildren;
    const at = new Date();
    expect(
      pricingInputOfBooking({
        booking,
        children,
        countryOf: (code) => (code === "MAD" ? "ES" : "FR"),
        minorUnits: 2,
        at,
      }),
    ).toEqual({
      at,
      currency: "EUR",
      minorUnits: 2,
      netTotal: "98.47",
      origin: "MAD",
      destination: "ORY",
      originCountry: "ES",
      destinationCountry: "FR",
      validatingCarriers: ["IB"],
      marketingCarriers: ["IB", "UX"],
      cabins: ["ECONOMY"],
      travelers: { ADULT: 2, CHILD: 1 },
      segmentCount: 2,
      tripType: "one_way",
      source: "GDS",
      channel: "storefront",
    });
  });
});

describe("a staff cancellation (OBE-063)", () => {
  const captured = moneyOf([payment({})], new Map());
  const authorised = moneyOf([payment({ status: "authorized", amountCaptured: "0" })], new Map());
  const airline = moneyOf(
    [payment({ provider: "airline", method: "airline_card", providerPaymentId: null })],
    new Map(),
  );
  const eur = (amount: string) => ({ amount, currency: "EUR" });
  const refusal = (run: () => unknown): AppError => {
    try {
      run();
    } catch (error) {
      if (error instanceof AppError) {
        return error;
      }
      throw error;
    }
    throw new Error("expected an AppError");
  };

  it("[OBE-063 AC3] gives back nothing, all that can be refunded, or the amount of a captured payment", () => {
    expect(staffRefundOf(captured, undefined, "EUR", 2)).toEqual({
      mode: "default",
      estimate: { amountPaid: "125.47", estimatedRefund: "0.00", penalty: "0.00", otaFee: "125.47" },
    });
    expect(staffRefundOf(captured, { mode: "none" }, "EUR", 2).estimate.estimatedRefund).toBe("0.00");
    expect(staffRefundOf(captured, { mode: "full" }, "EUR", 2).estimate.estimatedRefund).toBe("125.47");
    expect(staffRefundOf(captured, { mode: "amount", amount: eur("60.00") }, "EUR", 2)).toEqual({
      mode: "amount",
      estimate: { amountPaid: "125.47", estimatedRefund: "60.00", penalty: "0.00", otaFee: "65.47" },
    });
    const above = refusal(() => staffRefundOf(captured, { mode: "amount", amount: eur("125.48") }, "EUR", 2));
    expect([above.code, above.details]).toEqual([
      "UNPROCESSABLE",
      { reason: "amount_exceeds_captured", refundable: eur("125.47") },
    ]);
  });

  it("voids an authorisation without a refund, keeps all of it with none, and splits it with an amount", () => {
    expect(staffRefundOf(authorised, undefined, "EUR", 2).estimate.estimatedRefund).toBe("125.47");
    expect(staffRefundOf(authorised, { mode: "full" }, "EUR", 2).estimate.estimatedRefund).toBe("125.47");
    expect(staffRefundOf(authorised, { mode: "none" }, "EUR", 2).estimate.estimatedRefund).toBe("0.00");
    expect(
      staffRefundOf(authorised, { mode: "amount", amount: eur("100.47") }, "EUR", 2).estimate,
    ).toMatchObject({ estimatedRefund: "100.47", otaFee: "25.00" });
    expect(
      refusal(() => staffRefundOf(authorised, { mode: "amount", amount: eur("200.00") }, "EUR", 2)).details,
    ).toMatchObject({ reason: "amount_exceeds_authorized" });
  });

  it("never refunds an airline card through Stripe, nor a booking without a payment", () => {
    expect(staffRefundOf(airline, undefined, "EUR", 2).estimate.estimatedRefund).toBe("0.00");
    for (const refund of [{ mode: "full" as const }, { mode: "amount" as const, amount: eur("10.00") }]) {
      expect(refusal(() => staffRefundOf(airline, refund, "EUR", 2)).details).toEqual({
        reason: "refund_via_airline",
      });
    }
    expect(staffRefundOf(undefined, { mode: "full" }, "EUR", 2).estimate).toEqual({
      amountPaid: "0.00",
      estimatedRefund: "0.00",
      penalty: "0.00",
      otaFee: "0.00",
    });
    expect(
      refusal(() => staffRefundOf(undefined, { mode: "amount", amount: eur("1.00") }, "EUR", 2)).details,
    ).toMatchObject({ reason: "amount_exceeds_captured" });
    // An airline card the airline has not charged (no tickets): never through Stripe either.
    expect(refusal(() => staffRefundOf(undefined, { mode: "full" }, "EUR", 2, true)).details).toEqual({
      reason: "refund_via_airline",
    });
  });

  it("refuses an amount without mode amount, a mode amount without one, another currency and a bad amount", () => {
    const paths = (run: () => unknown) => refusal(run).fieldErrors?.map((error) => error.path);
    expect(paths(() => staffRefundOf(captured, { mode: "full", amount: eur("1.00") }, "EUR", 2))).toEqual([
      "/refund/amount",
    ]);
    expect(paths(() => staffRefundOf(captured, { mode: "amount" }, "EUR", 2))).toEqual(["/refund/amount"]);
    for (const amount of ["0", "0.00", "1.234", "-1", "1e3"]) {
      expect(paths(() => staffRefundOf(captured, { mode: "amount", amount: eur(amount) }, "EUR", 2))).toEqual(
        ["/refund/amount/amount"],
      );
    }
    expect(paths(() => staffRefundOf(captured, { mode: "amount", amount: eur("1.50") }, "EUR", 0))).toEqual([
      "/refund/amount/amount",
    ]);
    const currency = refusal(() =>
      staffRefundOf(captured, { mode: "amount", amount: { amount: "1.00", currency: "USD" } }, "EUR", 2),
    );
    expect([currency.code, currency.details]).toEqual([
      "UNPROCESSABLE",
      { reason: "currency_mismatch", currency: "EUR" },
    ]);
  });

  it("maps the console's reason codes to refund reasons, as the document says", () => {
    for (const code of ["customer_request", "duplicate", "fraud", "schedule_change", "other"]) {
      expect(consoleRefundReasonOf(code)).toBe(code);
    }
    for (const code of ["no_payment", "ticketing_deadline", "airline_request"]) {
      expect(consoleRefundReasonOf(code)).toBe("booking_cancelled");
    }
  });

  it("stores the customer's code, or the staff's `<reasonCode>: <reason>`", () => {
    expect(cancelReasonOf({ reasonCode: "illness", staff: undefined })).toBe("illness");
    expect(
      cancelReasonOf({
        reasonCode: "fraud",
        staff: { reason: "Card reported stolen", refundMode: "full", notifyCustomer: true },
      }),
    ).toBe("fraud: Card reported stolen");
  });

  it("reads the staff's part of a flag, and nothing of a customer's or of data it cannot read", () => {
    const staff = { reason: "Card reported stolen", refundMode: "full", notifyCustomer: false };
    expect(
      staffCancellationOf({
        cancelledBy: "staff",
        staff,
        actor: { type: "staff", id: "stf_1" },
      }),
    ).toEqual({ staff, actor: { type: "staff", id: "stf_1" } });
    expect(
      staffCancellationOf({ cancelledBy: "staff", staff, actor: { type: "api_key", id: "key_1" } })?.actor,
    ).toEqual({ type: "api_key", id: "key_1" });
    expect(staffCancellationOf({ actor: { type: "customer", id: "cus_1" } })).toBeUndefined();
    expect(
      staffCancellationOf({ cancelledBy: "staff", staff: { ...staff, refundMode: "most" } }),
    ).toBeUndefined();
    expect(staffCancellationOf(null)).toBeUndefined();
  });

  // The step of a staff cancellation by the quote's rule (lead decision (2c) of 2026-10-30, third batch): before, a
  // ticket that held a seat always meant `void`, whatever day it was issued.
  describe("the step by the cancellation-mode rule (FIX-W36-OTA)", () => {
    const zone = "Asia/Tokyo";
    // 12:00 in Tokyo; the day there began at 15:00 UTC the day before.
    const now = new Date("2026-03-11T03:00:00Z");
    const today = localDayOf(now, zone);
    const asked = { amountPaid: "125.47", estimatedRefund: "125.47", penalty: "0.00", otaFee: "0.00" };
    const stepOf = (ticketingStatus: string, tickets: { status: string; issuedAt: Date | null }[]) =>
      staffStepOf({
        ticketingStatus,
        tickets,
        timeZone: zone,
        now,
        // The source's capability (OBE-136): cancel and void by API, today's rule.
        servicing: BY_API,
        estimate: asked,
        minorUnits: 2,
      });

    it("[FIX-W36-OTA AC2] releases a booking without issued tickets, with the refund asked", () => {
      expect(stepOf("manual_review", [])).toEqual({ mode: "release", estimate: asked });
      // Tickets that hold no seat any more count as none.
      expect(
        stepOf("pending", [
          { status: "VOID", issuedAt: today.startsAt },
          { status: "REFUNDED", issuedAt: null },
        ]),
      ).toEqual({ mode: "release", estimate: asked });
    });

    it("[FIX-W36-OTA AC2] voids tickets issued today in the OTA's time zone, with the refund asked", () => {
      expect(stepOf("issued", [{ status: "ISSUED", issuedAt: today.startsAt }])).toEqual({
        mode: "void",
        estimate: asked,
      });
      // 23:00 UTC the day before is 08:00 of today in Tokyo: a same-day void there, though not in UTC.
      expect(stepOf("issued", [{ status: "ISSUED", issuedAt: new Date("2026-03-10T23:00:00Z") }]).mode).toBe(
        "void",
      );
    });

    it("[FIX-W36-OTA AC2] asks no void for a ticket issued before today or at an unknown time: a request, no refund", () => {
      const request = {
        mode: "request_only",
        estimate: { amountPaid: "125.47", estimatedRefund: "0.00", penalty: "0.00", otaFee: "0.00" },
      };
      // A minute before Tokyo's midnight: yesterday there.
      expect(
        stepOf("issued", [{ status: "ISSUED", issuedAt: new Date(today.startsAt.getTime() - 60_000) }]),
      ).toEqual(request);
      // One of two tickets of yesterday is enough.
      expect(
        stepOf("issued", [
          { status: "ISSUED", issuedAt: today.startsAt },
          { status: "ISSUED", issuedAt: new Date(today.startsAt.getTime() - 60_000) },
        ]),
      ).toEqual(request);
      expect(stepOf("issued", [{ status: "ISSUED", issuedAt: null }])).toEqual(request);
      // A ticketed state without stored tickets.
      expect(stepOf("partially_issued", [])).toEqual(request);
    });
  });

  // Lead decision (2b) of 2026-10-31: a request to the airline moves no money, so it asks for none.
  it("[FIX-W37-OTA AC1] refuses a refund asked with a request to the airline, and takes none or no refund", () => {
    for (const refundMode of ["full", "amount"] as const) {
      const refusal = staffRequestRefundRefusalOf("request_only", refundMode);
      expect([refusal?.code, refusal?.status, refusal?.details]).toEqual([
        "UNPROCESSABLE",
        422,
        { reason: "refund_not_available" },
      ]);
      expect(refusal?.message).toBe(REFUND_NOT_AVAILABLE_MESSAGE);
    }
    for (const refundMode of ["none", "default"] as const) {
      expect(staffRequestRefundRefusalOf("request_only", refundMode)).toBeUndefined();
    }
    // A DELETE (release, void) takes every refund mode, as before.
    for (const mode of ["release", "void"] as const) {
      for (const refundMode of ["none", "default", "full", "amount"] as const) {
        expect(staffRequestRefundRefusalOf(mode, refundMode)).toBeUndefined();
      }
    }
  });

  // Lead decision (2d) of 2026-10-31: the staff asked for their own request; a customer's still alerts them.
  it("[FIX-W37-OTA AC3] alerts the staff for a customer's request, never for a staff member's own request_only one", () => {
    const staff = { reason: "Customer called", refundMode: "none" as const, notifyCustomer: true };
    expect(requestAlertsStaff({ staff }, "request_only")).toBe(false);
    expect(requestAlertsStaff({ staff: { ...staff, notifyCustomer: false } }, "request_only")).toBe(false);
    for (const cause of ["request_only", "refused", "order_not_found"] as const) {
      expect(requestAlertsStaff({ staff: undefined }, cause)).toBe(true);
    }
  });

  it("answers the airline's refusal of a staff DELETE as 422 SUPPLIER_REJECTED with its supplier issue", () => {
    const rejected = amadeusError("SUPPLIER_REJECTED", 400);
    expect(staffRefusalOf(rejected)).toBe(rejected);
    const other = staffRefusalOf(amadeusError("TRAVELER_DATA_INVALID", 400));
    expect([other.code, other.cause]).toEqual(["SUPPLIER_REJECTED", expect.any(AppError)]);
  });
});

// ---- A cancellation through the engine (OBE-136) ---------------------------------------------------------------------

/**
 * console.bookings.cancel and bookings.quoteCancellation on CancellationService with the engine over a fake source
 * (OBE-136, its steps 3 and 5; the block's step 6, "unit tests with a fake that cancels by request"): the staff's step
 * and the customer's quote follow the source's declaration ("Cancel, void, refund, change"), a cancellation that is
 * sent goes through the engine's Cancel or release with the booking's order and offices, and each outcome takes today's
 * path. The repositories, the recorder and the refresh are stubs; the flows against PostgreSQL stay those of
 * test/integration/console/issue-cancel.int.test.ts and test/integration/bookings/cancel.int.test.ts. No supplier's name
 * is tested: the sources are the fake's.
 */
describe("a cancellation through the engine [OBE-136]", () => {
  const NOW = new Date("2026-11-30T12:00:00Z");
  const DAY = 24 * 60 * 60_000;
  const BY_REQUEST: ServicingCapability = Object.freeze({
    cancel: "request",
    void: "request",
    refund: "request",
    change: "none",
  });
  const TENANT = {
    tenantId: TENANT_ID,
    key: "alpha",
    schemaName: "tenant_alpha",
    environment: "test",
    actor: { type: "staff", id: "stf_1" },
    requestId: "req_1",
  };
  const REQUEST = { reasonCode: "customer_request", reason: "Asked by phone" };

  type Ticketing = "unticketed" | "ticketed today" | "ticketed yesterday";

  function staffHarness(
    servicing: ServicingCapability,
    ticketing: Ticketing,
    supplier?: string,
    // OBE-150: the booking's supply id and the refresh's outcome (by default refreshed, without warnings). OBE-217: the
    // stored fare rules (`orderIncluded`) and the offer reference the booking's segment was stored with.
    extra: {
      readonly supplyId?: string;
      readonly outcome?: RefreshOutcome;
      readonly orderIncluded?: unknown;
      readonly segmentOfferId?: string;
    } = {},
  ) {
    const fake = new FakeAdapter({ capabilities: { servicing } });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), setContext: vi.fn() };
    const engine = new SupplyEngine(
      {
        sources: () => Promise.resolve({ sources: [], notOn: [] }),
        adapter: (supplier: string) => {
          if (supplier !== fake.supplier) {
            throw new UnknownSupplierError(supplier);
          }
          return fake;
        },
      },
      [],
      logger as unknown as PinoLogger,
    );
    const ticketed = ticketing !== "unticketed";
    const row = {
      id: BOOKING_ID,
      environment: "test",
      status: ticketed ? "ticketed" : "confirmed",
      ticketingStatus: ticketed ? "issued" : "pending",
      version: 3,
      supplier: supplier ?? fake.supplier,
      ...(extra.supplyId === undefined ? {} : { supplyId: extra.supplyId }),
      supplierOrderRef: "fake-order-1",
      amadeusOrderId: null,
      ownerOfficeId: null,
      queuingOfficeId: "NCE1A0955",
      currency: "EUR",
      amountPaid: "0.00",
      // What the customer's quote reads besides (a net booking without payments: no fee line to price).
      lastArrivalAt: new Date(NOW.getTime() + 10 * DAY),
      pricingMode: "net",
      pricedOfferId: null,
    } as unknown as BookingRow;
    const children = {
      segments: [
        {
          departureAt: new Date(NOW.getTime() + 10 * DAY),
          arrivalAt: new Date(NOW.getTime() + 10 * DAY),
          isFlown: false,
          ...(extra.segmentOfferId === undefined ? {} : { amadeusFlightOfferId: extra.segmentOfferId }),
        },
      ],
      tickets: ticked(ticketing),
      travelers: [],
    } as unknown as BookingChildren;
    // cancellation-state.ts reads the claim's marker with a query of its own: none here.
    const chain = {
      select: () => chain,
      where: () => chain,
      executeTakeFirst: () => Promise.resolve(undefined),
    };
    const trx = { selectFrom: () => chain };
    const repository = {
      lock: vi.fn(() => Promise.resolve(true)),
      cancellationEvents: vi.fn(() => Promise.resolve([])),
      ticketingClaim: vi.fn(() => Promise.resolve(undefined)),
      settings: vi.fn(() =>
        Promise.resolve({ timeZone: "UTC", features: { selfServiceCancellation: true } }),
      ),
      claim: vi.fn(() => Promise.resolve()),
      releaseClaim: vi.fn(() => Promise.resolve()),
    };
    const recorder = {
      recordRequest: vi.fn(() => Promise.resolve()),
      recordCancelled: vi.fn(() => Promise.resolve({ kind: "cancelled", money: {}, ticketsVoided: false })),
      settleAuthorisation: vi.fn(() => Promise.resolve()),
    };
    const service = new CancellationService(
      { run: (work: (trx: unknown) => Promise<unknown>) => work(trx) } as never,
      {
        booking: vi.fn(() => Promise.resolve(row)),
        bookingDetails: vi.fn(() =>
          Promise.resolve({ orderSnapshot: null, orderIncluded: extra.orderIncluded ?? null }),
        ),
        children: vi.fn(() => Promise.resolve(children)),
        paymentIdsOf: vi.fn(() => Promise.resolve([])),
      } as never,
      repository as never,
      { currencyMinorUnits: vi.fn(() => Promise.resolve(2)) } as never,
      {} as never,
      {} as never,
      recorder as never,
      {
        refresh: vi.fn(() => Promise.resolve(extra.outcome ?? { kind: "refreshed", warnings: [] })),
      } as never,
      engine,
      { require: () => TENANT, requestId: () => "req_1" } as never,
      { require: vi.fn() } as never,
      {} as never,
      // A Redis that does not answer: the quote is not cached.
      { status: "end" } as never,
      {} as never,
      { now: () => NOW } as never,
      logger as never,
    );
    const audit = vi.fn(() => Promise.resolve());
    const cancel = () => service.cancelByStaff(BOOKING_ID, "*", REQUEST, audit);
    const quote = () => service.quote(BOOKING_ID);
    return { fake, service, repository, recorder, audit, cancel, quote };
  }

  function ticked(ticketing: Ticketing): Array<{ status: string; issuedAt: Date }> {
    if (ticketing === "unticketed") {
      return [];
    }
    const issuedAt = ticketing === "ticketed today" ? NOW : new Date(NOW.getTime() - 2 * DAY);
    return [{ status: "ISSUED", issuedAt }];
  }

  it("[OBE-136 AC2] makes a ticketed booking of a source that cancels by request a request, with no adapter call", async () => {
    for (const ticketing of ["ticketed today", "ticketed yesterday", "unticketed"] as const) {
      const h = staffHarness(BY_REQUEST, ticketing);

      expect(await h.cancel(), ticketing).toEqual({ orderNotFound: false, requested: true });

      expect(h.fake.calls, ticketing).toEqual([]);
      expect(h.repository.claim).not.toHaveBeenCalled();
      expect(h.recorder.recordRequest).toHaveBeenCalledOnce();
      expect(h.recorder.recordRequest.mock.calls[0]).toEqual(
        expect.arrayContaining([expect.objectContaining({ mode: "request_only" }), "request_only"]),
      );
      expect(h.audit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ cause: "request_only" }),
      );
    }
  });

  it("makes the booking of a supplier without an adapter a request: no declaration, no claim, nothing sent", async () => {
    for (const ticketing of ["ticketed today", "unticketed"] as const) {
      const h = staffHarness(BY_API, ticketing, "fake-gone");

      expect(await h.cancel(), ticketing).toEqual({ orderNotFound: false, requested: true });

      expect(h.fake.calls, ticketing).toEqual([]);
      expect(h.repository.claim).not.toHaveBeenCalled();
      expect(h.recorder.recordRequest).toHaveBeenCalledOnce();
      expect(h.audit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ cause: "request_only" }),
      );
    }
  });

  it("sends the cancellation of a source that cancels by API through the engine, with the booking's order", async () => {
    for (const [ticketing, mode] of [
      ["unticketed", "release"],
      ["ticketed today", "void"],
    ] as const) {
      const h = staffHarness(BY_API, ticketing);

      expect(await h.cancel(), ticketing).toEqual({ orderNotFound: false, requested: false });

      expect(h.repository.claim).toHaveBeenCalledOnce();
      expect(h.fake.callsOf("cancelOrRelease.cancel")).toEqual([
        {
          action: "cancelOrRelease.cancel",
          context: {
            tenantId: TENANT_ID,
            environment: "test",
            operation: "console.bookings.cancel",
            requestId: "req_1",
            bookingId: BOOKING_ID,
            signal: expect.any(AbortSignal),
          },
          query: { supplierOrderRef: "fake-order-1", ownerOfficeId: null, queuingOfficeId: "NCE1A0955" },
          outcome: "cancelled",
          aborted: false,
        },
      ]);
      expect(h.recorder.recordCancelled).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        BOOKING_ID,
        expect.objectContaining({ mode }),
        expect.objectContaining({ cause: "deleted" }),
      );
      expect(h.recorder.recordRequest).not.toHaveBeenCalled();
    }
    // A ticket of an earlier day stays a request for the airline, by API too: today's rule.
    const earlier = staffHarness(BY_API, "ticketed yesterday");
    expect(await earlier.cancel()).toEqual({ orderNotFound: false, requested: true });
    expect(earlier.fake.calls).toEqual([]);
  });

  it("takes today's path for each outcome of the engine", async () => {
    const notFound = staffHarness(BY_API, "unticketed");
    notFound.fake.scriptCancelOrRelease({ outcome: "order_not_found" });
    expect(await notFound.cancel()).toEqual({ orderNotFound: true, requested: false });
    expect(notFound.recorder.recordCancelled).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      BOOKING_ID,
      expect.anything(),
      expect.objectContaining({ cause: "order_not_found", supplierRequestId: null }),
    );

    const refusal = new AppError("TRAVELER_DATA_INVALID");
    const refused = staffHarness(BY_API, "unticketed");
    refused.fake.scriptCancelOrRelease({ outcome: "refused", error: refusal });
    await expect(refused.cancel()).rejects.toMatchObject({ code: "SUPPLIER_REJECTED", cause: refusal });
    expect(refused.repository.releaseClaim).toHaveBeenCalledOnce();
    expect(refused.recorder.recordCancelled).not.toHaveBeenCalled();

    const conflict = new AppError("VERSION_CONFLICT");
    const conflicting = staffHarness(BY_API, "unticketed");
    conflicting.fake.scriptCancelOrRelease({ outcome: "version_conflict", error: conflict });
    await expect(conflicting.cancel()).rejects.toBe(conflict);
    expect(conflicting.repository.releaseClaim).toHaveBeenCalledOnce();

    const unsent = staffHarness(BY_API, "unticketed");
    unsent.fake.scriptCancelOrRelease({ outcome: "not_sent", error: new AppError("SUPPLIER_TIMEOUT") });
    await expect(unsent.cancel()).rejects.toMatchObject({ code: "SUPPLIER_UNAVAILABLE" });
    expect(unsent.repository.releaseClaim).toHaveBeenCalledOnce();
  });

  it("[OBE-136 AC2] quotes the customer a request for a booking of a source that cancels by request, nothing sent", async () => {
    for (const ticketing of ["ticketed today", "ticketed yesterday", "unticketed"] as const) {
      const h = staffHarness(BY_REQUEST, ticketing);

      expect(await h.quote(), ticketing).toMatchObject({
        cancellable: true,
        mode: "request_only",
        voidDeadlineAt: null,
      });

      expect(h.fake.calls, ticketing).toEqual([]);
    }
    // By API, today's rule: the release, the same-day void, a request for a ticket of an earlier day.
    for (const [ticketing, mode] of [
      ["unticketed", "release"],
      ["ticketed today", "void"],
      ["ticketed yesterday", "request_only"],
    ] as const) {
      const h = staffHarness(BY_API, ticketing);
      expect((await h.quote()).mode, ticketing).toBe(mode);
      expect(h.fake.calls, ticketing).toEqual([]);
    }
    // A supplier without an adapter has no declaration: a request.
    expect((await staffHarness(BY_API, "unticketed", "fake-gone").quote()).mode).toBe("request_only");
  });

  it("[OBE-150] leaves the supplier's warnings out of the quote of a booking of a source Velexis supplies, nothing else", async () => {
    // The registry reads of OBE-148's helper: the booking's supply id names a source of the fake's supplier in the
    // request's environment, Velexis's (no tenant) or the OTA's own.
    const SUPPLY_ID = "sup_01JA4CG3S8W1Z4C7F0H3M6P9T2";
    const readsOf = (supplier: string, credentialSource: "velexis" | "tenant") => ({
      supplySourceOfId: vi.fn((supplyId: string) =>
        Promise.resolve({ supplyId, supplySourceId: "ssr_1", current: true }),
      ),
      supplySource: vi.fn(() =>
        Promise.resolve({
          id: "ssr_1",
          supplier,
          environment: "test",
          credentialSource,
          tenantId: credentialSource === "velexis" ? null : TENANT_ID,
          salesStop: null,
          supplyId: SUPPLY_ID,
          supplierAccountId: null,
        }),
      ),
    });
    const supplierWarning = { title: "FARE RULES UPDATED", detail: "The refund conditions were read again." };
    const refreshed: RefreshOutcome = { kind: "refreshed", warnings: [supplierWarning] };
    const quoteOf = async (
      credentialSource: "velexis" | "tenant",
      extra: { readonly supplyId?: string; readonly outcome?: RefreshOutcome },
    ) => {
      // A ticket of an earlier day: a request, so our own warning is in every quote.
      const h = staffHarness(BY_API, "ticketed yesterday", undefined, extra);
      const reads = readsOf(h.fake.supplier, credentialSource);
      Object.assign(h.service, { platform: reads });
      return { quote: await h.quote(), reads };
    };

    // Velexis's source: the supplier's warning is left out, ours stays.
    const velexis = await quoteOf("velexis", { supplyId: SUPPLY_ID, outcome: refreshed });
    expect(velexis.quote.warnings).toEqual([REQUEST_ONLY_WARNING]);
    expect(velexis.reads.supplySourceOfId).toHaveBeenCalledWith(SUPPLY_ID);
    // The OTA's own source, and a booking without a supply id: answered as before, the supplier's warning first.
    const own = await quoteOf("tenant", { supplyId: SUPPLY_ID, outcome: refreshed });
    expect(own.quote.warnings).toEqual([supplierWarning, REQUEST_ONLY_WARNING]);
    const unknown = await quoteOf("velexis", { outcome: refreshed });
    expect(unknown.quote.warnings).toEqual([supplierWarning, REQUEST_ONLY_WARNING]);
    expect(unknown.reads.supplySourceOfId).not.toHaveBeenCalled();
    // No warning of the supplier: nothing is looked up; the order not found is ours and stays for Velexis's source.
    const quiet = await quoteOf("velexis", { supplyId: SUPPLY_ID });
    expect(quiet.quote.warnings).toEqual([REQUEST_ONLY_WARNING]);
    expect(quiet.reads.supplySourceOfId).not.toHaveBeenCalled();
    const gone = await quoteOf("velexis", { supplyId: SUPPLY_ID, outcome: { kind: "not_found" } });
    expect(gone.quote.warnings).toEqual([ORDER_NOT_FOUND_WARNING, REQUEST_ONLY_WARNING]);
    expect(gone.reads.supplySourceOfId).not.toHaveBeenCalled();
  });

  it("[OBE-217 AC1] names the offer of a Velexis source's quote conditions by its position, an own source's as stored", async () => {
    // The supplier's own offer reference, as the record step stores it on the segment and the refresh on the rules.
    const OFFER_REF = "stub-offer-7f3a9c";
    // A rule of an offer that no segment names, stored first: the segments number the booked offer "1" and this one
    // after it ("2"), so the conditions must be numbered from the segments, not from the stored rules' order.
    const OTHER_REF = "stub-offer-elsewhere";
    const SUPPLY_ID = "sup_01JA4CG3S8W1Z4C7F0H3M6P9T3";
    const orderIncluded = {
      fareRules: {
        loadedAt: NOW.toISOString(),
        types: ["refunds"],
        offers: [
          {
            flightOfferId: OTHER_REF,
            fareRules: {
              currency: "EUR",
              rules: [{ category: "CANCELLATION", maxPenaltyAmount: "60.00", isChargeable: true }],
            },
          },
          {
            flightOfferId: OFFER_REF,
            fareRules: {
              currency: "EUR",
              rules: [
                { category: "REFUND", maxPenaltyAmount: "40.00", isChargeable: true },
                { category: "EXCHANGE", maxPenaltyAmount: "25.00", isChargeable: true },
              ],
            },
          },
        ],
      },
    };
    const quoteOf = async (credentialSource: "velexis" | "tenant", supplyId?: string) => {
      // A supplier without an adapter: the quote is a request, and the stored order is read as its own.
      const h = staffHarness(BY_API, "ticketed yesterday", AMADEUS_SUPPLIER, {
        ...(supplyId === undefined ? {} : { supplyId }),
        orderIncluded,
        segmentOfferId: OFFER_REF,
      });
      const reads = {
        supplySourceOfId: vi.fn((id: string) =>
          Promise.resolve({ supplyId: id, supplySourceId: "ssr_1", current: true }),
        ),
        supplySource: vi.fn(() =>
          Promise.resolve({
            id: "ssr_1",
            supplier: AMADEUS_SUPPLIER,
            environment: "test",
            credentialSource,
            tenantId: credentialSource === "velexis" ? null : TENANT_ID,
            salesStop: null,
            supplyId: SUPPLY_ID,
            supplierAccountId: null,
          }),
        ),
      };
      Object.assign(h.service, { platform: reads });
      return { quote: await h.quote(), reads };
    };

    // Velexis's source: the source is looked up for the conditions, which name the offer "1", never its reference.
    const velexis = await quoteOf("velexis", SUPPLY_ID);
    expect(velexis.reads.supplySourceOfId).toHaveBeenCalledWith(SUPPLY_ID);
    expect(velexis.quote.conditions?.map((rule) => [rule.category, rule.flightOfferId])).toEqual([
      ["CANCELLATION", "2"],
      ["REFUND", "1"],
    ]);
    expect(JSON.stringify(velexis.quote)).not.toContain(OFFER_REF);
    expect(JSON.stringify(velexis.quote)).not.toContain(OTHER_REF);
    // The OTA's own source, and a booking without a supply id: the stored offer ids, as before.
    for (const own of [await quoteOf("tenant", SUPPLY_ID), await quoteOf("velexis")]) {
      expect(own.quote.conditions?.map((rule) => [rule.category, rule.flightOfferId])).toEqual([
        ["CANCELLATION", OTHER_REF],
        ["REFUND", OFFER_REF],
      ]);
    }
  });

  it("releases the claim and lets the error go on when the engine throws (a defect of the adapter)", async () => {
    const h = staffHarness(BY_API, "unticketed");
    const bug = new TypeError("a bug");
    vi.spyOn(h.fake.cancelOrRelease, "cancel").mockRejectedValueOnce(bug);

    await expect(h.cancel()).rejects.toBe(bug);
    expect(h.repository.releaseClaim).toHaveBeenCalledOnce();
    expect(h.recorder.recordCancelled).not.toHaveBeenCalled();
  });
});

describe("[OBE-151] the texts of a cancellation that console scope shows name no supplier", () => {
  // The suppliers Velexis connects: no warning of a staff cancellation and no summary of a new cancellation event names
  // one, for any supply source (multi-supplier plan §4.7, OS-06).
  const supplierName = /amadeus|pkfare/i;
  const named = (texts: readonly string[]): string[] => texts.filter((text) => supplierName.test(text));

  it("the two warnings of a staff cancellation", () => {
    expect(
      named([
        ORDER_GONE_WARNING.title,
        ORDER_GONE_WARNING.detail ?? "",
        STAFF_REQUEST_ONLY_WARNING.title,
        STAFF_REQUEST_ONLY_WARNING.detail ?? "",
      ]),
    ).toEqual([]);
  });

  it("the summaries of the time-out and of the staff's review of a cancellation", async () => {
    const event = vi.fn((..._input: unknown[]) => Promise.resolve());
    const recorder = new CancellationRecorder(
      {} as never,
      {} as never,
      { settings: () => Promise.resolve({}), releaseClaim: () => Promise.resolve() } as never,
      {} as never,
      {} as never,
      { event } as never,
      {} as never,
      {} as never,
      {} as never,
      { send: () => Promise.resolve() } as never,
      {} as never,
      { now: () => new Date("2026-12-02T10:00:00Z") } as never,
      { get: () => "example.test" } as never,
      { info: vi.fn(), warn: vi.fn() } as unknown as PinoLogger,
    );
    const booking = { id: BOOKING_ID, reference: "VXK7M2Q9", status: "confirmed" } as BookingRow;
    const ask = {
      mode: "release",
      reasonCode: "change_of_plans",
      comment: null,
      estimate: {},
      currency: "EUR",
      actor: { type: "customer", id: "cus_1" },
      requestedAt: new Date("2026-12-02T09:59:00Z"),
    } as unknown as CancellationAsk;

    await recorder.recordUnknownOutcome(
      {} as never,
      { requestId: "req-1" } as never,
      booking,
      ask,
      "timeout",
      new Date(),
    );
    await recorder.recordManualReview(
      {} as never,
      { requestId: "req-1" } as never,
      booking,
      "SUPPLIER_TIMEOUT",
    );

    const written = event.mock.calls.map(
      (call) => call[2] as { readonly type: string; readonly summary: string },
    );
    expect(written.map((input) => input.type)).toEqual([
      CANCELLATION_EVENTS.timeout,
      CANCELLATION_EVENTS.manualReview,
    ]);
    expect(named(written.map((input) => input.summary))).toEqual([]);
  });
});

describe("[OAD-026] the staff alert of a request sends a Velexis source's staff to Velexis support", () => {
  // Interim, until the cases of the reconciliation phase (OBE-198, OAD-028). No supplier's name is tested: the words
  // the alert must not use are those of a supplier's desk.
  const NAMES_A_DESK = /terminal|desk|helpdesk|airline|supplier|amadeus|pkfare|office/i;
  const customer = { staff: undefined, reasonCode: "change_of_plans" } as const;
  const staff = {
    staff: { reason: "Customer called", refundMode: "none" as const, notifyCustomer: true },
    reasonCode: "customer_request",
  } as const;

  it("[OAD-026 AC1] a request of a Velexis source: write to Velexis support with the booking reference, refund on its answer", () => {
    for (const ask of [customer, staff]) {
      const reason = requestAlertReasonOf(ask, "request_only", null, true);
      expect(reason).toContain(ask.reasonCode);
      expect(reason).toContain("Write to Velexis support with the booking reference");
      expect(reason).toMatch(
        /refund the selling amount less the penalties from the console once Velexis support answers/,
      );
      expect(reason).not.toMatch(NAMES_A_DESK);
    }
  });

  it("[OAD-026 AC2] the OTA's own source keeps today's words, and so do the other causes of a Velexis source", () => {
    const today = (who: string, reasonCode: string, why: string): string =>
      `${who} asked to cancel this booking (${reasonCode}) and ${why}. Cancel it at the airline and refund the ` +
      "selling amount less the penalties from the console.";
    expect(requestAlertReasonOf(customer, "request_only", null, false)).toBe(
      today("The customer", "change_of_plans", "it is ticketed outside the void window"),
    );
    expect(requestAlertReasonOf(staff, "request_only", null, false)).toBe(
      today("A staff member", "customer_request", "it is ticketed outside the void window"),
    );
    // The lead's ruling of 2026-11-25: OBE-198 words the other alerts of a Velexis source.
    for (const velexisSource of [false, true]) {
      expect(requestAlertReasonOf(customer, "refused", "SUPPLIER_REJECTED", velexisSource)).toBe(
        today("The customer", "change_of_plans", "the airline refused the cancellation (SUPPLIER_REJECTED)"),
      );
      expect(requestAlertReasonOf(customer, "order_not_found", null, velexisSource)).toBe(
        today("The customer", "change_of_plans", "Amadeus no longer returns its order: check the office"),
      );
    }
  });

  it("[OAD-026 AC1] recordRequest hands the alert the reason of the booking's source, with the template's kind unchanged", async () => {
    const recorder = new CancellationRecorder(
      {} as never,
      { children: () => Promise.resolve({ contacts: [], travelers: [], segments: [] }) } as never,
      { bumpVersion: () => Promise.resolve() } as never,
      {} as never,
      {} as never,
      { event: () => Promise.resolve() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { now: () => new Date("2026-12-08T10:00:00Z") } as never,
      { get: () => "example.test" } as never,
      { info: vi.fn(), warn: vi.fn() } as unknown as PinoLogger,
    );
    // The two private steps that read the booking's locators in the transaction: the alert's input is what is proven.
    const internals = recorder as unknown as {
      staffAlert: (...input: unknown[]) => Promise<void>;
      travellerEmail: (...input: unknown[]) => Promise<void>;
    };
    const staffAlert = vi.spyOn(internals, "staffAlert").mockResolvedValue(undefined);
    vi.spyOn(internals, "travellerEmail").mockResolvedValue(undefined);
    const booking = { id: BOOKING_ID, reference: "VXK7M2Q9", status: "ticketed", version: 4 } as BookingRow;
    const ask = {
      mode: "request_only",
      reasonCode: "change_of_plans",
      comment: null,
      estimate: { amountPaid: "0.00", estimatedRefund: "0.00" },
      currency: "EUR",
      actor: { type: "customer", id: "cus_1" },
      requestedAt: new Date("2026-12-08T09:59:00Z"),
    } as unknown as CancellationAsk;

    for (const velexisSource of [true, false, undefined]) {
      await recorder.recordRequest(
        {} as never,
        { requestId: "req-1", ...(velexisSource === undefined ? {} : { velexisSource }) } as never,
        booking,
        ask,
        "request_only",
        null,
        null,
      );
    }
    expect(staffAlert.mock.calls.map((call) => [call[3], call[4]])).toEqual([
      ["cancellation_requested_v5", { reason: requestAlertReasonOf(ask, "request_only", null, true) }],
      ["cancellation_requested_v5", { reason: requestAlertReasonOf(ask, "request_only", null, false) }],
      ["cancellation_requested_v5", { reason: requestAlertReasonOf(ask, "request_only", null, false) }],
    ]);
    expect((staffAlert.mock.calls[0]?.[4] as { reason: string }).reason).toContain("Velexis support");
    expect((staffAlert.mock.calls[1]?.[4] as { reason: string }).reason).not.toContain("Velexis support");
  });
});
