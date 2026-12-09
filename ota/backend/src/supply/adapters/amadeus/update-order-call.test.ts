// The Amadeus adapter's Update order call (update-order-call.ts; OBE-137, its steps 1 and 2), with a fake client: the
// request of bookings.update and console.bookings.patch before the engine (the call's ids, the booking, the order's
// office, the body of the pure step, and the call log's copy of a console change only), and each outcome: `applied`
// with the answer's order redacted and its dictionaries, a `2xx` without an order as `unknown`, and the failures of
// `updateFailureOf`, the classification of a failed PATCH that bookings.update read before the engine
// (`patchOutcomeUnknown`, whose cases moved here from booking-changes.service.test.ts), with the refusal's field
// errors (`updateFieldErrorsOf`); a defect thrown.
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import type { UpdateOrderContext, UpdateOrderQuery } from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import { AmadeusCallError, mapAmadeusError } from "./error-mapper";
import {
  AmadeusUpdateOrderCall,
  keptOrderCopyOf,
  updateFailureOf,
  updateFieldErrorsOf,
} from "./update-order-call";

const CONTEXT: UpdateOrderContext = {
  tenantId: "ten_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  environment: "test",
  operation: "bookings.update",
  requestId: "req-0000-0001",
  bookingId: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  signal: new AbortController().signal,
};

const CUSTOMER: UpdateOrderQuery = {
  supplierOrderRef: "eJzTd9f3NjIJdgMADeQCtg",
  ownerOfficeId: "NCE1A0955",
  queuingOfficeId: "NCE1A0956",
  reference: "VXK7M2Q9",
  snapshot: { flightOffers: [{ id: "2" }] },
  segmentOfferRefs: ["2"],
  change: { kind: "contacts_and_requests", contacts: [{ emailAddress: "new@example.com" }] },
};

const IDENTIFICATIONS = [{ documentType: "PASSPORT", number: "X1234567890", travelerIds: ["1"] }];

const CONSOLE: UpdateOrderQuery = {
  ...CUSTOMER,
  change: { kind: "elements", elements: { formOfIdentifications: IDENTIFICATIONS } },
};

const CALL = {
  supplierRequestId: "sreq_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  officeId: "NCE1A0955",
  status: 200,
  durationMs: 85,
  correlationId: null,
  attempts: 1,
};

const amadeus = (status: number, issues: Record<string, unknown>[]) =>
  mapAmadeusError("patchFlightOrder", { kind: "http", status, issues });

function harness(answer: () => Promise<unknown>) {
  const patchFlightOrder = vi.fn(answer);
  const call = new AmadeusUpdateOrderCall({ patchFlightOrder } as unknown as AmadeusClient);
  return { call, patchFlightOrder };
}

describe("the Amadeus Update order call [OBE-137]", () => {
  it("sends bookings.update's PATCH as before: its ids, the booking, the order's office, the body, no kept copy", async () => {
    const { call, patchFlightOrder } = harness(() =>
      Promise.resolve({ body: { data: { id: "eJzTd9f3NjIJdgMADeQCtg" } }, call: CALL }),
    );
    await call.update(CONTEXT, CUSTOMER);

    expect(patchFlightOrder.mock.calls).toEqual([
      [
        {
          tenantId: CONTEXT.tenantId,
          environment: "test",
          operation: "bookings.update",
          requestId: CONTEXT.requestId,
          bookingId: CONTEXT.bookingId,
          orderOffice: "NCE1A0955",
        },
        {
          flightOrderId: CUSTOMER.supplierOrderRef,
          body: {
            data: {
              type: "flight-order",
              id: CUSTOMER.supplierOrderRef,
              flightOffers: [{ type: "flight-offer", id: "2" }],
              contacts: [{ purpose: "STANDARD", emailAddress: "new@example.com" }],
            },
          },
        },
      ],
    ]);
  });

  it("sends console.bookings.patch's PATCH with the staff member and the call log's copy cut as Velexis keeps an order", async () => {
    const { call, patchFlightOrder } = harness(() =>
      Promise.resolve({ body: { data: { id: "eJzTd9f3NjIJdgMADeQCtg" } }, call: CALL }),
    );
    await call.update(
      { ...CONTEXT, operation: "console.bookings.patch", staffId: "stf_01JA4CG3S8W1Z4C7F0H3L6P9T2" },
      { ...CONSOLE, ownerOfficeId: null },
    );

    const [context, request, options] = patchFlightOrder.mock.calls[0] as unknown as [
      Record<string, unknown>,
      { body: { data: Record<string, unknown> } },
      { redactedRequest: { data: Record<string, unknown> } },
    ];
    expect(context).toMatchObject({
      operation: "console.bookings.patch",
      staffId: "stf_01JA4CG3S8W1Z4C7F0H3L6P9T2",
      orderOffice: "NCE1A0956",
    });
    // Amadeus gets the whole number; the call log a copy with its last 4 only.
    expect(request.body.data["formOfIdentifications"]).toEqual(IDENTIFICATIONS);
    expect(options.redactedRequest).toEqual({ data: keptOrderCopyOf(request.body.data) });
    expect(options.redactedRequest.data["formOfIdentifications"]).toEqual([
      { documentType: "PASSPORT", number: "7890", travelerIds: ["1"] },
    ]);
  });

  it("applied: the answer's order redacted, with its dictionaries and the call record", async () => {
    const { call } = harness(() =>
      Promise.resolve({
        body: {
          data: { id: "eJzTd9f3NjIJdgMADeQCtg", formOfIdentifications: IDENTIFICATIONS },
          dictionaries: { locations: {} },
        },
        call: CALL,
      }),
    );
    expect(await call.update(CONTEXT, CUSTOMER)).toEqual({
      outcome: "applied",
      order: {
        snapshot: {
          id: "eJzTd9f3NjIJdgMADeQCtg",
          formOfIdentifications: [{ documentType: "PASSPORT", number: "7890", travelerIds: ["1"] }],
        },
        dictionaries: { locations: {} },
      },
      call: { supplierRequestId: CALL.supplierRequestId, durationMs: 85 },
    });
  });

  it("a 2xx without an order is unknown, unreadable, with 502 SUPPLIER_ERROR and the call record", async () => {
    const { call } = harness(() => Promise.resolve({ body: { warnings: [] }, call: CALL }));
    const answer = await call.update(CONTEXT, CUSTOMER);
    expect(answer).toMatchObject({ outcome: "unknown", unreadable: true, call: { durationMs: 85 } });
    expect(answer.outcome === "unknown" && answer.error.code).toBe("SUPPLIER_ERROR");
  });

  it("answers each client error with its outcome and the error itself, the refusal with its field errors", async () => {
    const refusal = amadeus(400, [
      {
        status: 400,
        code: 4926,
        title: "INVALID DATA RECEIVED",
        source: { pointer: "/data/contacts[0]/phones[0]/number" },
      },
    ]);
    for (const [error, expected] of [
      [new AppError("SUPPLIER_TIMEOUT"), { outcome: "unknown" }],
      [
        amadeus(409, [{ status: 409, code: 2552, title: "SIMULTANEOUS UPDATE" }]),
        { outcome: "version_conflict" },
      ],
      [
        refusal,
        {
          outcome: "refused",
          fieldErrors: [
            { path: "/contacts/0/phones/0/number", code: "invalid", message: "INVALID DATA RECEIVED" },
          ],
        },
      ],
      [amadeus(429, []), { outcome: "not_sent" }],
    ] as const) {
      const { call } = harness(() => Promise.reject(error));
      expect(await call.update(CONTEXT, CUSTOMER)).toEqual({ ...expected, error, call: null });
    }
  });

  it("throws any other error of the client: a defect", async () => {
    const defect = new TypeError("a bug");
    const { call } = harness(() => Promise.reject(defect));
    await expect(call.update(CONTEXT, CUSTOMER)).rejects.toBe(defect);
  });
});

describe("updateFailureOf (moved from booking-changes.service.test.ts `patchOutcomeUnknown`) [OBE-137]", () => {
  it("counts a timeout, an Amadeus 5xx and a cut connection as unknown outcomes, never a refusal or an unsent request", () => {
    expect(updateFailureOf(new AppError("SUPPLIER_TIMEOUT"))).toBe("unknown");
    expect(updateFailureOf(mapAmadeusError("patchFlightOrder", { kind: "timeout" }))).toBe("unknown");
    expect(updateFailureOf(amadeus(500, [{ status: 500, code: 141, title: "SYSTEM ERROR" }]))).toBe(
      "unknown",
    );
    expect(updateFailureOf(amadeus(503, []))).toBe("unknown");
    expect(
      updateFailureOf(mapAmadeusError("patchFlightOrder", { kind: "network", code: "ECONNRESET" })),
    ).toBe("unknown");

    expect(updateFailureOf(amadeus(409, [{ status: 409, code: 2552, title: "SIMULTANEOUS UPDATE" }]))).toBe(
      "version_conflict",
    );
    expect(updateFailureOf(amadeus(400, [{ status: 400, code: 4926, title: "INVALID DATA RECEIVED" }]))).toBe(
      "refused",
    );
    expect(updateFailureOf(amadeus(429, []))).toBe("not_sent");
    expect(
      updateFailureOf(mapAmadeusError("patchFlightOrder", { kind: "network", code: "ECONNREFUSED" })),
    ).toBe("not_sent");
    expect(updateFailureOf(new AppError("SUPPLIER_UNAVAILABLE"))).toBe("not_sent");
  });
});

describe("updateFieldErrorsOf [OBE-137]", () => {
  it("reads the pointers of an Amadeus refusal into paths of the change, and nothing of any other error", () => {
    expect(
      updateFieldErrorsOf(
        amadeus(400, [
          {
            status: 400,
            code: 4926,
            title: "INVALID DATA RECEIVED",
            source: { pointer: "/data/contacts[1]" },
          },
          { status: 400, code: 477, source: { pointer: "/data/travelers/0/documents/0/number" } },
          { status: 400, code: 4926, title: "INVALID FORMAT", source: { pointer: "/included" } },
          { status: 400, code: 4926, title: "NO POINTER" },
        ]),
      ),
    ).toEqual([
      { path: "/contacts/1", code: "invalid", message: "INVALID DATA RECEIVED" },
      { path: "/travelers/0/documents/0/number", code: "invalid" },
    ]);
    expect(
      updateFieldErrorsOf(
        new AppError("SUPPLIER_REJECTED", {
          cause: new AmadeusCallError("patchFlightOrder", { kind: "timeout" }),
        }),
      ),
    ).toEqual([]);
    expect(updateFieldErrorsOf(new AppError("SUPPLIER_REJECTED"))).toEqual([]);
    expect(
      updateFieldErrorsOf(amadeus(409, [{ status: 409, code: 2552, source: { pointer: "/data" } }])),
    ).toEqual([]);
  });
});
