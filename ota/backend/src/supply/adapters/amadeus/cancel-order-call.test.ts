// The Amadeus adapter's Cancel or release call (cancel-order-call.ts; OBE-136, its step 1), with a fake client: the
// request of the cancellation before the engine (the call's ids, the booking and the order's office), and each of the
// six outcomes: `cancelled` with the DELETE's call record, and the five failures of `deleteFailureOf`, each with the
// client's error itself as the public error; a defect thrown.
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import type { CancelOrReleaseContext, CancelOrReleaseQuery } from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import { AmadeusCancelOrderCall } from "./cancel-order-call";
import { AmadeusCallError } from "./error-mapper";

const CONTEXT: CancelOrReleaseContext = {
  tenantId: "ten_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  environment: "test",
  operation: "bookings.cancel",
  requestId: "req-0000-0001",
  bookingId: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  signal: new AbortController().signal,
};

const QUERY: CancelOrReleaseQuery = {
  supplierOrderRef: "eJzTd9f3NjIJdgMADeQCtg",
  ownerOfficeId: "NCE1A0955",
  queuingOfficeId: "NCE1A0956",
};

const CALL = {
  supplierRequestId: "sreq_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  officeId: "NCE1A0955",
  status: 204,
  durationMs: 85,
  correlationId: null,
  attempts: 1,
};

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

function harness(answer: () => Promise<unknown>) {
  const cancelFlightOrder = vi.fn(answer);
  const call = new AmadeusCancelOrderCall({ cancelFlightOrder } as unknown as AmadeusClient);
  return { call, cancelFlightOrder };
}

describe("the Amadeus Cancel or release call [OBE-136]", () => {
  it("sends the DELETE as the cancellation did: its ids, the booking and the order's office", async () => {
    const { call, cancelFlightOrder } = harness(() => Promise.resolve({ body: undefined, call: CALL }));
    await call.cancel(CONTEXT, QUERY);
    await call.cancel(
      { ...CONTEXT, operation: "console.bookings.cancel", staffId: "stf_01JA4CG3S8W1Z4C7F0H3L6P9T2" },
      { ...QUERY, ownerOfficeId: null },
    );
    await call.cancel(CONTEXT, { ...QUERY, ownerOfficeId: "", queuingOfficeId: null });

    const base = {
      tenantId: CONTEXT.tenantId,
      environment: "test",
      requestId: CONTEXT.requestId,
      bookingId: CONTEXT.bookingId,
    };
    expect(cancelFlightOrder.mock.calls).toEqual([
      [
        { ...base, operation: "bookings.cancel", orderOffice: "NCE1A0955" },
        { flightOrderId: QUERY.supplierOrderRef },
      ],
      [
        {
          ...base,
          operation: "console.bookings.cancel",
          staffId: "stf_01JA4CG3S8W1Z4C7F0H3L6P9T2",
          orderOffice: "NCE1A0956",
        },
        { flightOrderId: QUERY.supplierOrderRef },
      ],
      // No office: the connection's current credentials serve the DELETE.
      [{ ...base, operation: "bookings.cancel" }, { flightOrderId: QUERY.supplierOrderRef }],
    ]);
  });

  it("answers `cancelled` with the DELETE's call record", async () => {
    const { call } = harness(() => Promise.resolve({ body: undefined, call: CALL }));

    expect(await call.cancel(CONTEXT, QUERY)).toEqual({
      outcome: "cancelled",
      call: { supplierRequestId: CALL.supplierRequestId, durationMs: 85 },
    });
  });

  it("answers each failure of deleteFailureOf with the client's error itself", async () => {
    const cases = [
      ["order_not_found", amadeusError("SUPPLIER_REJECTED", 404)],
      ["version_conflict", amadeusError("VERSION_CONFLICT", 409)],
      ["refused", amadeusError("SUPPLIER_REJECTED", 400)],
      ["refused", amadeusError("TRAVELER_DATA_INVALID", 400)],
      ["not_sent", amadeusError("SUPPLIER_UNAVAILABLE", 429)],
      ["not_sent", new AppError("RATE_LIMITED")],
      ["unknown", amadeusError("SUPPLIER_TIMEOUT", 504)],
      ["unknown", amadeusError("SUPPLIER_ERROR", 500)],
      ["unknown", amadeusError("SUPPLIER_TIMEOUT", undefined)],
    ] as const;
    for (const [outcome, error] of cases) {
      const { call } = harness(() => Promise.reject(error));
      const answer = await call.cancel(CONTEXT, QUERY);
      expect(answer, `${error.code} → ${outcome}`).toEqual({ outcome, error, call: null });
      expect(answer.outcome !== "cancelled" && answer.error).toBe(error);
    }
  });

  it("throws a defect, an error that is not the client's", async () => {
    const bug = new TypeError("a bug");
    const { call } = harness(() => Promise.reject(bug));

    await expect(call.cancel(CONTEXT, QUERY)).rejects.toBe(bug);
  });
});
