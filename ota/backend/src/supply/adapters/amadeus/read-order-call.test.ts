// The Amadeus adapter's Read order call (read-order-call.ts; OBE-134, its step 1), with a fake client: the request of
// the sync before the engine (the call's ids, the booking, the order's office and the priority; `include` and
// `fareRules` with empty lists left out), and each outcome: `order` with the neutral order, redacted, and whether every
// segment is cancelled; `not_found` for Amadeus's `404`; `unavailable` with the client's error and the buckets' wait,
// or `502 SUPPLIER_ERROR` for an answer it cannot read; a defect thrown.
import { AppError } from "@velexis/errors";
import { redactPayload } from "@velexis/logger";
import { describe, expect, it, vi } from "vitest";
import { buildCreatedOrderBody } from "../../../../test/builders/bookings";
import type { ReadOrderContext, ReadOrderQuery } from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import { AmadeusCallError } from "./error-mapper";
import { neutralOrderOf, readCreatedOrder } from "./order-reader";
import { AmadeusRateLimitedError } from "./rate-limiter";
import { AmadeusReadOrderCall, cancelledOf, orderCancelled, rateLimitWaitMs } from "./read-order-call";

type JsonObject = Record<string, unknown>;

const CONTEXT: ReadOrderContext = {
  tenantId: "ten_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  environment: "test",
  operation: "booking.sync",
  requestId: "req-0000-0001",
  bookingId: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  priority: "background",
  signal: new AbortController().signal,
};

const QUERY: ReadOrderQuery = {
  supplierOrderRef: "eJzTd9f3NjIJdgMADeQCtg",
  ownerOfficeId: "NCE1A0955",
  queuingOfficeId: "NCE1A0956",
  include: ["bags"],
  fareRules: [],
};

const CALL = {
  supplierRequestId: "sreq_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  officeId: "NCE1A0955",
  status: 200,
  durationMs: 120,
  correlationId: null,
  attempts: 1,
};

function harness(answer: () => Promise<unknown>) {
  const getFlightOrder = vi.fn(answer);
  const call = new AmadeusReadOrderCall({ getFlightOrder } as unknown as AmadeusClient);
  return { call, getFlightOrder };
}

/** The stub's order with a document number in its forms of identification and every segment's `bookingStatus`. */
function orderBody(status = "CONFIRMED"): JsonObject {
  const body = buildCreatedOrderBody({ tickets: "full" });
  const data = body["data"] as JsonObject;
  data["formOfIdentifications"] = [
    { identificationType: "PASSPORT", number: "X123456789", travelerIds: ["1"] },
  ];
  for (const offer of data["flightOffers"] as JsonObject[]) {
    for (const itinerary of offer["itineraries"] as JsonObject[]) {
      for (const segment of itinerary["segments"] as JsonObject[]) {
        segment["bookingStatus"] = status;
      }
    }
  }
  return body;
}

const refusal = (waitMs: number): AppError =>
  new AppError("RATE_LIMITED", {
    details: { retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) },
    cause: new AmadeusRateLimitedError("tenant", waitMs, "background"),
  });

describe("the Amadeus Read order call [OBE-134]", () => {
  it("reads the booking's order as the sync did: its ids, office, priority and query", async () => {
    const { call, getFlightOrder } = harness(() => Promise.resolve({ body: orderBody(), call: CALL }));
    await call.read(CONTEXT, QUERY);
    await call.read(
      { ...CONTEXT, priority: undefined, staffId: "stf_01JA4CG3S8W1Z4C7F0H3L6P9T2" },
      { ...QUERY, ownerOfficeId: null, include: [], fareRules: ["rebooks", "refunds"] },
    );
    await call.read(CONTEXT, { ...QUERY, ownerOfficeId: "", queuingOfficeId: null });

    const base = {
      tenantId: CONTEXT.tenantId,
      environment: "test",
      operation: "booking.sync",
      requestId: CONTEXT.requestId,
      bookingId: CONTEXT.bookingId,
    };
    expect(getFlightOrder.mock.calls).toEqual([
      [
        { ...base, orderOffice: "NCE1A0955", priority: "background" },
        { flightOrderId: QUERY.supplierOrderRef, query: { include: ["bags"] } },
      ],
      [
        { ...base, staffId: "stf_01JA4CG3S8W1Z4C7F0H3L6P9T2", orderOffice: "NCE1A0956" },
        { flightOrderId: QUERY.supplierOrderRef, query: { fareRules: ["rebooks", "refunds"] } },
      ],
      // No office: the connection's current credentials serve the read.
      [
        { ...base, priority: "background" },
        { flightOrderId: QUERY.supplierOrderRef, query: { include: ["bags"] } },
      ],
    ]);
  });

  it("answers `order` with the neutral order, redacted, its call record and the bags asked for", async () => {
    const body = orderBody();
    (body as { included?: unknown }).included = {
      bags: { "1": { quantity: 1, price: { amount: "30.00" } } },
    };
    const { call } = harness(() => Promise.resolve({ body, call: CALL }));

    const answer = await call.read(CONTEXT, QUERY);

    const expected = neutralOrderOf(readCreatedOrder(body) ?? fail());
    expect(answer).toEqual({
      outcome: "order",
      order: expected,
      cancelled: false,
      bags: { "1": { quantity: 1, price: { amount: "30.00" } } },
      call: { supplierRequestId: CALL.supplierRequestId, durationMs: 120 },
    });
    expect(answer.outcome === "order" && answer.order.snapshot).toEqual(redactPayload(body["data"]));
    const stored = JSON.stringify(answer);
    expect(stored).not.toContain("X123456789");
    expect(answer.outcome === "order" && answer.order.formsOfIdentification).toEqual([
      expect.objectContaining({ number: "6789" }),
    ]);
  });

  it("answers the bags as `{}` when the answer has none, and leaves them out when the query asked for none", async () => {
    const { call } = harness(() => Promise.resolve({ body: orderBody(), call: CALL }));
    expect(await call.read(CONTEXT, QUERY)).toMatchObject({ outcome: "order", bags: {} });
    const answer = await call.read(CONTEXT, { ...QUERY, include: [] });
    expect(answer).not.toHaveProperty("bags");
    expect(answer).not.toHaveProperty("fareRules");
  });

  it("answers the bag options through the shared redactor: the record step stores them as given", async () => {
    // Review of 2026-11-29: the record step redacts no order since OBE-134, so the adapter's redaction of the bag
    // options is the only one; a key the shared redactor censors shows it ran.
    const body = orderBody();
    (body as { included?: unknown }).included = { bags: { "1": { quantity: 1, token: "not-a-real-token" } } };
    const { call } = harness(() => Promise.resolve({ body, call: CALL }));

    expect(await call.read(CONTEXT, QUERY)).toMatchObject({
      outcome: "order",
      bags: { "1": { quantity: 1, token: "[REDACTED]" } },
    });
  });

  it("answers the offers' fare rules, redacted, when the query asked for them", async () => {
    const body = orderBody();
    const offer = ((body["data"] as JsonObject)["flightOffers"] as JsonObject[])[0] as JsonObject;
    offer["fareRules"] = { rules: [{ category: "REFUNDS", maxPenaltyAmount: "40.00" }], token: "secret" };
    const { call } = harness(() => Promise.resolve({ body, call: CALL }));

    const answer = await call.read(CONTEXT, { ...QUERY, fareRules: ["refunds"] });

    expect(answer).toMatchObject({
      outcome: "order",
      fareRules: [
        {
          supplierOfferRef: offer["id"],
          fareRules: { rules: [{ category: "REFUNDS", maxPenaltyAmount: "40.00" }], token: "[REDACTED]" },
        },
      ],
    });
  });

  it("says the supplier cancelled the order when every segment is CANCELLED, and only then", async () => {
    for (const [status, cancelled] of [
      ["CANCELLED", true],
      ["CONFIRMED", false],
      ["WAITLISTED", false],
    ] as const) {
      const { call } = harness(() => Promise.resolve({ body: orderBody(status), call: CALL }));
      expect(await call.read(CONTEXT, QUERY), status).toMatchObject({ outcome: "order", cancelled });
    }
    const mixed = orderBody("CANCELLED");
    const offers = (mixed["data"] as JsonObject)["flightOffers"] as JsonObject[];
    const segment = (((offers[0] as JsonObject)["itineraries"] as JsonObject[])[0] as JsonObject)[
      "segments"
    ] as JsonObject[];
    const created = readCreatedOrder(mixed) ?? fail();
    expect(cancelledOf(created)).toBe(true);
    delete (segment[0] as JsonObject)["bookingStatus"];
    expect(cancelledOf(created)).toBe(false);
    expect(cancelledOf({ offers: [], data: {} })).toBe(false);
    // Two segments: the order is cancelled only when both are.
    const offer = { supplierOfferRef: "1", itineraries: [{ segments: [{ id: "1" }, { id: "2" }] }] };
    const dataOf = (second: string) => ({
      flightOffers: [
        {
          id: "1",
          itineraries: [
            {
              segments: [
                { id: "1", bookingStatus: "CANCELLED" },
                { id: "2", bookingStatus: second },
              ],
            },
          ],
        },
      ],
    });
    const twoSegments = (second: string) =>
      cancelledOf({ offers: [offer], data: dataOf(second) } as unknown as Parameters<typeof cancelledOf>[0]);
    expect(twoSegments("CONFIRMED")).toBe(false);
    expect(twoSegments("CANCELLED")).toBe(true);
  });

  it("answers `not_found` for Amadeus's 404, with the client's error", async () => {
    const error = new AppError("SUPPLIER_ERROR", {
      cause: new AmadeusCallError("getFlightOrder", { kind: "http", status: 404, issues: [] }),
    });
    const { call } = harness(() => Promise.reject(error));
    expect(await call.read(CONTEXT, QUERY)).toEqual({ outcome: "not_found", error, call: null });
  });

  it("answers `unavailable` with the client's error for any other failure, and the buckets' wait when they refused", async () => {
    for (const error of [
      new AppError("SUPPLIER_UNAVAILABLE"),
      new AppError("SUPPLIER_TIMEOUT"),
      new AppError("SUPPLIER_ERROR", {
        cause: new AmadeusCallError("getFlightOrder", { kind: "http", status: 400, issues: [] }),
      }),
      // Amadeus's own 429 has no bucket wait.
      new AppError("RATE_LIMITED", { details: { retryAfterSeconds: 1 } }),
    ]) {
      const { call } = harness(() => Promise.reject(error));
      expect(await call.read(CONTEXT, QUERY), error.code).toEqual({
        outcome: "unavailable",
        error,
        call: null,
      });
    }
    const refused = refusal(199.2);
    const { call } = harness(() => Promise.reject(refused));
    expect(await call.read(CONTEXT, QUERY)).toEqual({
      outcome: "unavailable",
      error: refused,
      retryAfterMs: 200,
      call: null,
    });
  });

  it("answers `unavailable` with 502 SUPPLIER_ERROR and its call record for an answer it cannot read", async () => {
    for (const body of [{}, { data: { id: "x" } }, [], undefined]) {
      const { call } = harness(() => Promise.resolve({ body, call: CALL }));
      const answer = await call.read(CONTEXT, QUERY);
      expect(answer).toMatchObject({
        outcome: "unavailable",
        call: { supplierRequestId: CALL.supplierRequestId, durationMs: 120 },
      });
      expect(answer.outcome === "unavailable" && answer.error.code).toBe("SUPPLIER_ERROR");
    }
  });

  it("answers the reply as it came with its call's facts only when the query asks `verbatim` (OBE-137)", async () => {
    const body = orderBody();
    const { call } = harness(() =>
      Promise.resolve({ body, call: { ...CALL, status: 203, correlationId: "corr-1" } }),
    );

    const plain = await call.read(CONTEXT, QUERY);
    const verbatim = await call.read(CONTEXT, {
      ...QUERY,
      include: [],
      fareRules: ["refunds"],
      verbatim: true,
    });

    expect(plain).not.toHaveProperty("verbatim");
    if (verbatim.outcome !== "order") {
      throw new Error("expected an order");
    }
    // As it came: the console's own scope, the document number included (nothing stores or logs it).
    expect(verbatim.verbatim?.body).toBe(body);
    expect(JSON.stringify(verbatim.verbatim?.body)).toContain("X123456789");
    expect(verbatim.verbatim?.call).toEqual({
      officeId: "NCE1A0955",
      httpStatus: 203,
      correlationId: "corr-1",
      api: "FlightOrderManagement",
      operationId: "getFlightOrder",
      method: "GET",
      path: "/v1/booking/flight-orders/eJzTd9f3NjIJdgMADeQCtg?fareRules=refunds",
    });
    // The neutral order stays redacted.
    expect(JSON.stringify(verbatim.order)).not.toContain("X123456789");
  });

  it("answers no verbatim reply with a failure", async () => {
    const { call } = harness(() => Promise.reject(new AppError("SUPPLIER_TIMEOUT")));

    const answer = await call.read(CONTEXT, { ...QUERY, verbatim: true });

    expect(answer.outcome).toBe("unavailable");
    expect(answer).not.toHaveProperty("verbatim");
  });

  it("throws a defect, which is no supplier's answer", async () => {
    const defect = new TypeError("boom");
    const { call } = harness(() => Promise.reject(defect));
    await expect(call.read(CONTEXT, QUERY)).rejects.toBe(defect);
  });
});

describe("rateLimitWaitMs", () => {
  it("reads the buckets' own wait from the rate limiter's refusal, rounded up, and nothing else", () => {
    expect(rateLimitWaitMs(refusal(200))).toBe(200);
    expect(rateLimitWaitMs(refusal(0.2))).toBe(1);
    expect(rateLimitWaitMs(new AppError("RATE_LIMITED"))).toBeUndefined();
    expect(
      rateLimitWaitMs(new AppError("SUPPLIER_UNAVAILABLE", { cause: refusal(200).cause })),
    ).toBeUndefined();
    expect(rateLimitWaitMs(refusal(200).cause)).toBeUndefined();
    expect(rateLimitWaitMs(undefined)).toBeUndefined();
  });
});

function fail(): never {
  throw new Error("the stub's order cannot be read");
}

// Moved unchanged from bookings/cancellation.service.test.ts with `orderCancelled` (OBE-141; its block's note of
// 2026-12-01).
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
