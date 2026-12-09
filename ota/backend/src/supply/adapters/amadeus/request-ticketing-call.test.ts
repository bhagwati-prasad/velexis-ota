// The Amadeus adapter's Request ticketing call (request-ticketing-call.ts; OBE-132, its step 1), with a fake client:
// the request of before the engine (`buildIssueRequest` of the order's offers, the call's ids, the booking's and its
// order office), `issued` with the neutral order and its tickets and the call record, `rejected` for what proves no
// ticket was issued and `unknown` for what may have issued them (`createFailureKind` unchanged), an answer without a
// ticket and an answer that cannot be read `unknown` with the answer's warnings, and a defect thrown. Like every adapter
// unit test it may read business modules (X-060 step 2).
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { buildCreatedOrderBody } from "../../../../test/builders/bookings";
import type { RequestTicketingContext, RequestTicketingQuery } from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import { AmadeusCallError, mapAmadeusError } from "./error-mapper";
import { buildIssueRequest } from "./issue-request";
import { neutralOrderOf, readCreatedOrder } from "./order-reader";
import { AmadeusRequestTicketingCall } from "./request-ticketing-call";

const CONTEXT: RequestTicketingContext = {
  tenantId: "ten_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  environment: "test",
  operation: "checkout.complete",
  requestId: "req-0000-0001",
  bookingId: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  signal: new AbortController().signal,
};

const QUERY: RequestTicketingQuery = {
  supplierOrderRef: "eJzTd9f3NjIJdgMADeQCtg",
  supplierOfferRefs: ["2"],
  ownerOfficeId: "NCE1A0956",
  queuingOfficeId: "NCE1A0955",
};

const CALL = {
  supplierRequestId: "sreq_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  officeId: "NCE1A0956",
  status: 201,
  durationMs: 412,
  correlationId: null,
  attempts: 1,
};

const RECORD = { supplierRequestId: CALL.supplierRequestId, durationMs: CALL.durationMs };

/** An Amadeus answer of `status` (none: no answer in time) as the client throws it, with the API code `code`. */
const amadeusError = (
  code: ConstructorParameters<typeof AppError>[0],
  status: number | undefined,
): AppError =>
  new AppError(code, {
    cause: new AmadeusCallError(
      "issueFlightOrder",
      status === undefined ? { kind: "timeout" } : { kind: "http", status, issues: [] },
    ),
  });

function harness(answer: () => Promise<unknown>) {
  const issueFlightOrder = vi.fn((..._args: unknown[]) => answer());
  const call = new AmadeusRequestTicketingCall({ issueFlightOrder } as unknown as AmadeusClient);
  return { call, issueFlightOrder };
}

describe("the Amadeus Request ticketing call [OBE-132]", () => {
  it("sends Flight Order Issue of the order's offers with the call's ids, the booking's and its order office: the request of before", async () => {
    const { call, issueFlightOrder } = harness(() =>
      Promise.resolve({ body: buildCreatedOrderBody({ tickets: "full" }), call: CALL }),
    );
    await call.request(CONTEXT, QUERY);
    await call.request(
      { ...CONTEXT, staffId: "stf_01JA4CG3S8W1Z4C7F0H3L6P9T2" },
      { ...QUERY, ownerOfficeId: null, supplierOfferRefs: ["1", "2"] },
    );
    await call.request(CONTEXT, { ...QUERY, ownerOfficeId: null, queuingOfficeId: null });

    expect(issueFlightOrder.mock.calls[0]).toEqual([
      {
        tenantId: CONTEXT.tenantId,
        environment: "test",
        operation: "checkout.complete",
        requestId: CONTEXT.requestId,
        bookingId: CONTEXT.bookingId,
        orderOffice: "NCE1A0956",
      },
      { flightOrderId: QUERY.supplierOrderRef, body: buildIssueRequest(["2"]) },
    ]);
    expect(JSON.stringify(issueFlightOrder.mock.calls[0]?.[1])).toBe(
      JSON.stringify({
        flightOrderId: QUERY.supplierOrderRef,
        body: { data: { formOfPayments: [{ other: { method: "ACCOUNT", flightOfferIds: ["2"] } }] } },
      }),
    );
    expect(issueFlightOrder.mock.calls[0]).toHaveLength(2);
    // The owner office first, else the queuing office (bookingOrderOffice), and the staff member of a console call.
    expect(issueFlightOrder.mock.calls[1]?.[0]).toMatchObject({
      orderOffice: "NCE1A0955",
      staffId: "stf_01JA4CG3S8W1Z4C7F0H3L6P9T2",
    });
    expect(issueFlightOrder.mock.calls[1]?.[1]).toEqual({
      flightOrderId: QUERY.supplierOrderRef,
      body: buildIssueRequest(["1", "2"]),
    });
    expect(issueFlightOrder.mock.calls[2]?.[0]).not.toHaveProperty("orderOffice");
  });

  it("sends the forms of payment the query carries instead of the default, as given (OBE-137)", async () => {
    const { call, issueFlightOrder } = harness(() =>
      Promise.resolve({ body: buildCreatedOrderBody({ tickets: "full" }), call: CALL }),
    );
    const formsOfPayment = [
      { other: { method: "CASH", flightOfferIds: ["1"] } },
      { b2bWallet: { cardId: "w-1", flightOfferIds: ["2"] } },
    ];

    await call.request(CONTEXT, { ...QUERY, formsOfPayment });

    expect(issueFlightOrder.mock.calls[0]?.[1]).toEqual({
      flightOrderId: QUERY.supplierOrderRef,
      body: { data: { formOfPayments: formsOfPayment } },
    });
    // A copy: the request never shares the caller's objects.
    const sent = issueFlightOrder.mock.calls[0]?.[1] as { body: { data: { formOfPayments: unknown[] } } };
    expect(sent.body.data.formOfPayments[0]).not.toBe(formsOfPayment[0]);
  });

  it("answers issued with the neutral order of the answer, its tickets and the call record of the request", async () => {
    for (const tickets of ["full", "partial"] as const) {
      const body = buildCreatedOrderBody({ tickets, travelerIds: ["1", "2"] });
      const { call } = harness(() => Promise.resolve({ body, call: CALL }));

      const answer = await call.request(CONTEXT, QUERY);

      const read = readCreatedOrder(body);
      expect(read).toBeDefined();
      expect(answer, tickets).toEqual({
        outcome: "issued",
        order: neutralOrderOf(read as NonNullable<typeof read>),
        call: RECORD,
      });
      expect(answer.outcome === "issued" && answer.order.tickets.length).toBe(tickets === "full" ? 2 : 1);
    }
  });

  it("answers rejected, with the client's error, for an answer that proves no ticket was issued", async () => {
    for (const error of [
      // A business refusal (createFailureKind: rejected).
      mapAmadeusError(
        "issueFlightOrder",
        { kind: "http", status: 400, issues: [{ status: 400, code: 9112, title: "TICKETING" }] },
        "tenant",
      ),
      amadeusError("TICKETING_FAILED", 400),
      amadeusError("PAYMENT_DECLINED", 400),
      // A refusal before processing, or a request that never left (createFailureKind: not_sent).
      new AppError("SUPPLIER_NOT_CONFIGURED"),
      new AppError("RATE_LIMITED"),
      amadeusError("SUPPLIER_UNAVAILABLE", 401),
      amadeusError("RATE_LIMITED", 429),
      new AppError("SUPPLIER_UNAVAILABLE", {
        cause: new AmadeusCallError("issueFlightOrder", { kind: "network", code: "ECONNREFUSED" }),
      }),
    ]) {
      const { call } = harness(() => Promise.reject(error));
      expect(await call.request(CONTEXT, QUERY)).toEqual({ outcome: "rejected", error, call: null });
    }
  });

  it("answers unknown, with the client's error, for a timeout or a 5xx: the tickets may exist", async () => {
    for (const error of [
      amadeusError("SUPPLIER_TIMEOUT", undefined),
      amadeusError("SUPPLIER_ERROR", 500),
      amadeusError("SUPPLIER_UNAVAILABLE", 503),
      amadeusError("SUPPLIER_TIMEOUT", 504),
      new AppError("SUPPLIER_UNAVAILABLE", {
        cause: new AmadeusCallError("issueFlightOrder", { kind: "network", code: "ECONNRESET" }),
      }),
    ]) {
      const { call } = harness(() => Promise.reject(error));
      expect(await call.request(CONTEXT, QUERY)).toEqual({ outcome: "unknown", error, call: null });
    }
  });

  it("answers unknown with 502 TICKETING_FAILED and the answer's warnings for an order without a ticket", async () => {
    const warnings = [{ code: 12345, title: "TICKETING DEFERRED", detail: "No ticket in the answer" }];
    const { call } = harness(() =>
      Promise.resolve({ body: buildCreatedOrderBody({ tickets: "none", warnings }), call: CALL }),
    );

    const answer = await call.request(CONTEXT, QUERY);

    expect(answer).toMatchObject({ outcome: "unknown", call: RECORD, warnings });
    expect(answer).not.toHaveProperty("unreadable");
    expect(answer.outcome === "unknown" && answer.error.code).toBe("TICKETING_FAILED");
  });

  it("answers unknown, unreadable, with 502 SUPPLIER_ERROR and the answer's warnings for an answer it cannot read", async () => {
    const warnings = [{ title: "PARTIAL ANSWER" }];
    for (const body of [{}, { data: { id: "eJzTd9f3NjIJdgMADeQCtg" }, warnings }, undefined, "not json"]) {
      const { call } = harness(() => Promise.resolve({ body, call: CALL }));
      const answer = await call.request(CONTEXT, QUERY);
      expect(answer).toMatchObject({
        outcome: "unknown",
        unreadable: true,
        call: RECORD,
        warnings: typeof body === "object" && "warnings" in body ? warnings : [],
      });
      expect(answer.outcome === "unknown" && answer.error.code).toBe("SUPPLIER_ERROR");
    }
  });

  it("never answers accepted or balance_refused: Amadeus tickets now, paid by the agency", async () => {
    const outcomes = new Set<string>();
    for (const answer of [
      () => Promise.resolve({ body: buildCreatedOrderBody({ tickets: "full" }), call: CALL }),
      () => Promise.resolve({ body: buildCreatedOrderBody(), call: CALL }),
      () => Promise.resolve({ body: {}, call: CALL }),
      () => Promise.reject(amadeusError("TICKETING_FAILED", 400)),
      () => Promise.reject(amadeusError("SUPPLIER_ERROR", 500)),
    ]) {
      outcomes.add((await harness(answer).call.request(CONTEXT, QUERY)).outcome);
    }
    expect([...outcomes].sort()).toEqual(["issued", "rejected", "unknown"]);
  });

  it("throws any other error of the client: a defect", async () => {
    const defect = new TypeError("not an AppError");
    const { call } = harness(() => Promise.reject(defect));

    await expect(call.request(CONTEXT, QUERY)).rejects.toBe(defect);
  });
});
