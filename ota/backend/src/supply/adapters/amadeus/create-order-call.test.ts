// The Amadeus adapter's Create order call (create-order-call.ts; OBE-128, its steps 2 and 6), with a fake client: the
// placement of the claim (the tenant's connection and offices, as the orchestrator resolved them), the request of
// before the engine (the builder's body, the call's ids and the booking's), each of the four outcomes (`created` with
// the neutral order and the call record, `rejected`, `not_sent` and `unknown` of `createFailureKind`, an unreadable
// answer `unknown`), a defect (`not_sent` with `INTERNAL_ERROR` since OBE-218, which changed the expected values of two
// tests by the owner's decision of 2026-12-08: the call never throws after the engine's hook), and the airline card:
// the Amadeus-only extension that alone reads the full card, whose copy for `supplier_requests` keeps the brand and the
// last 4 digits. The tests of the two airline-card bodies moved here unchanged from
// bookings/booking-orchestrator.service.test.ts with the functions they prove. Like every adapter unit test it may read
// business modules (X-060 step 2): the payments' SensitiveCard is the card it is given.
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import {
  buildCreatedOrderBody,
  buildOrderContact,
  buildOrderRequestInput,
  buildOrderTraveler,
  buildStoredPassport,
  pricedFlightOffer,
} from "../../../../test/builders/bookings";
import { SensitiveCard } from "../../../payments/airline-card/sensitive-card";
import type { CreateOrderContext, CreateOrderQuery } from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import {
  AmadeusCreateOrderCall,
  airlineCardOrderBody,
  redactedAirlineCardOrderBody,
} from "./create-order-call";
import { buildCreateOrderRequest } from "./create-order-request";
import { AmadeusCallError, mapAmadeusError } from "./error-mapper";
import { neutralOrderOf, readCreatedOrder } from "./order-reader";

const CONTEXT: CreateOrderContext = {
  tenantId: "ten_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  environment: "test",
  operation: "checkout.complete",
  requestId: "req-0000-0001",
  bookingId: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  signal: new AbortController().signal,
};

const CALL = {
  supplierRequestId: "sreq_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  officeId: "NCE1A0955",
  status: 201,
  durationMs: 412,
  correlationId: null,
  attempts: 1,
};

// Test data only: Visa's documented test PAN and a made-up security code, holder and expiry.
const TEST_PAN = "4111111111111111";
const card = (): SensitiveCard =>
  SensitiveCard.from({
    brand: "VISA",
    holderName: "Anna Berg",
    number: TEST_PAN,
    expiryMonth: 3,
    expiryYear: 2098,
    securityCode: "123",
  });

/**
 * Traveller 1 with a passport number of letters only. The airline card's tests look for the card's expiry year "2098" in
 * a body that keeps the traveller's document, and the builders' passport number is `X` and 8 random digits, which hold
 * "2098" about once in 1,957 draws (FIX-W98-REQID-CARD).
 */
const travelerWithoutDigits = () =>
  buildOrderTraveler({ travelerId: "1", documents: [buildStoredPassport({ number: "XNODIGITS" })] });

/** The query of the builder's default input: offer 2 of the stub's pricing answer, one traveller, one contact. */
function query(overrides: Partial<CreateOrderQuery> = {}): CreateOrderQuery {
  const offer = pricedFlightOffer();
  return {
    offers: [{ supplierOfferRef: String(offer["id"]), payload: offer }],
    travelers: [buildOrderTraveler({ travelerId: "1" })],
    contacts: [buildOrderContact()],
    remarks: [],
    reference: "VXK7M2Q9",
    queue: { number: 50, category: 0 },
    queuingOfficeId: "NCE1A0955",
    ownerOfficeId: "NCE1A0956",
    issue: false,
    ...overrides,
  };
}

/** The request the orchestrator built before the engine for `q`. */
const requestOf = (q: CreateOrderQuery) =>
  buildCreateOrderRequest({
    flightOffers: q.offers.map((offer) => offer.payload),
    travelers: q.travelers,
    contacts: q.contacts,
    remarks: q.remarks,
    reference: q.reference,
    queue: q.queue,
    offices: { queuing: q.queuingOfficeId ?? "", owner: q.ownerOfficeId ?? "" },
    issue: q.issue,
  });

/** An Amadeus answer of `status` (none: no answer in time) as the client throws it, with the API code `code`. */
const amadeusError = (
  code: ConstructorParameters<typeof AppError>[0],
  status: number | undefined,
): AppError =>
  new AppError(code, {
    cause: new AmadeusCallError(
      "createFlightOrders",
      status === undefined ? { kind: "timeout" } : { kind: "http", status, issues: [] },
    ),
  });

function harness(answer: () => Promise<unknown>) {
  const createFlightOrders = vi.fn((..._args: unknown[]) => answer());
  const connectionOf = vi.fn(() =>
    Promise.resolve({
      tenantId: CONTEXT.tenantId,
      environment: "test",
      connectionId: "sc_01JA4CG3S8W1Z4C7F0H3L6P9T2",
      offices: { queuing: "NCE1A0955", owner: "NCE1A0956", queue: "NCE1A0955" },
    }),
  );
  const call = new AmadeusCreateOrderCall({ createFlightOrders, connectionOf } as unknown as AmadeusClient);
  return { call, createFlightOrders, connectionOf };
}

describe("the Amadeus Create order call [OBE-128]", () => {
  it("places the order with the tenant's connection and its offices, resolved as the claim resolved them", async () => {
    const { call, connectionOf, createFlightOrders } = harness(() => Promise.reject(new Error("unreached")));

    expect(await call.placement(CONTEXT)).toEqual({
      connectionId: "sc_01JA4CG3S8W1Z4C7F0H3L6P9T2",
      queuingOfficeId: "NCE1A0955",
      ownerOfficeId: "NCE1A0956",
    });
    expect(connectionOf).toHaveBeenCalledWith(CONTEXT.tenantId, "test");
    expect(createFlightOrders).not.toHaveBeenCalled();
  });

  it("throws the resolver's error of a tenant without a connection, as the orchestrator did", async () => {
    const refused = new AppError("SUPPLIER_NOT_CONFIGURED");
    const connectionOf = vi.fn(() => Promise.reject(refused));
    const call = new AmadeusCreateOrderCall({ connectionOf } as unknown as AmadeusClient);

    await expect(call.placement(CONTEXT)).rejects.toBe(refused);
  });

  it("sends the builder's request with the call's ids and the booking's, no order office: the request of before", async () => {
    const { call, createFlightOrders } = harness(() =>
      Promise.resolve({ body: buildCreatedOrderBody(), call: CALL }),
    );
    const q = query({ issue: true, remarks: [{ text: "wheelchair", travelerIds: ["1"] }] });
    await call.send(CONTEXT, q);
    await call.send({ ...CONTEXT, staffId: "stf_01JA4CG3S8W1Z4C7F0H3L6P9T2" }, query());

    const request = requestOf(q);
    expect(createFlightOrders.mock.calls[0]).toEqual([
      {
        tenantId: CONTEXT.tenantId,
        environment: "test",
        operation: "checkout.complete",
        requestId: CONTEXT.requestId,
        bookingId: CONTEXT.bookingId,
      },
      { body: request.body, query: { issue: true } },
    ]);
    expect(JSON.stringify(createFlightOrders.mock.calls[0]?.[1])).toBe(
      JSON.stringify({ body: request.body, query: request.query }),
    );
    expect(createFlightOrders.mock.calls[0]).toHaveLength(2);
    expect(createFlightOrders.mock.calls[1]?.[0]).toMatchObject({
      staffId: "stf_01JA4CG3S8W1Z4C7F0H3L6P9T2",
    });
  });

  it("answers created with the neutral order of the answer and the call record of the request", async () => {
    const body = buildCreatedOrderBody({ recordLocator: "QZ7K2M", tickets: "full" });
    const { call } = harness(() => Promise.resolve({ body, call: CALL }));

    const answer = await call.send(CONTEXT, query());

    const read = readCreatedOrder(body);
    expect(read).toBeDefined();
    expect(answer).toEqual({
      outcome: "created",
      order: neutralOrderOf(read as NonNullable<typeof read>),
      call: { supplierRequestId: CALL.supplierRequestId, durationMs: CALL.durationMs },
    });
    if (answer.outcome === "created") {
      expect(answer.order.recordLocator?.reference).toBe("QZ7K2M");
    }
  });

  it("answers rejected for an Amadeus 4xx business refusal, with the client's error [OADR-0003 point 9]", async () => {
    for (const error of [
      mapAmadeusError(
        "createFlightOrders",
        { kind: "http", status: 400, issues: [{ status: 400, code: 34651, title: "SOLD OUT" }] },
        "tenant",
      ),
      amadeusError("PRICE_CHANGED", 400),
      amadeusError("PAYMENT_DECLINED", 400),
    ]) {
      const { call } = harness(() => Promise.reject(error));
      expect(await call.send(CONTEXT, query())).toEqual({ outcome: "rejected", error, call: null });
    }
  });

  it("answers not_sent for an error raised before the request left, or a 401, 403 or 429 that refused it", async () => {
    for (const error of [
      new AppError("SUPPLIER_NOT_CONFIGURED"),
      new AppError("RATE_LIMITED"),
      amadeusError("SUPPLIER_UNAVAILABLE", 401),
      amadeusError("RATE_LIMITED", 429),
      new AppError("SUPPLIER_UNAVAILABLE", {
        cause: new AmadeusCallError("createFlightOrders", { kind: "network", code: "ECONNREFUSED" }),
      }),
    ]) {
      const { call } = harness(() => Promise.reject(error));
      expect(await call.send(CONTEXT, query())).toEqual({ outcome: "not_sent", error, call: null });
    }
  });

  it("answers unknown for a timeout or a 5xx: the order may exist", async () => {
    for (const error of [
      amadeusError("SUPPLIER_TIMEOUT", undefined),
      amadeusError("SUPPLIER_ERROR", 500),
      amadeusError("SUPPLIER_UNAVAILABLE", 503),
      amadeusError("SUPPLIER_TIMEOUT", 504),
    ]) {
      const { call } = harness(() => Promise.reject(error));
      expect(await call.send(CONTEXT, query())).toEqual({ outcome: "unknown", error, call: null });
    }
  });

  it("answers unknown, unreadable, for an answer without an order id or record locator: the order exists", async () => {
    for (const body of [{}, { data: { id: "eJzTd9f3NjIJdgMADeQCtg" } }, undefined]) {
      const { call } = harness(() => Promise.resolve({ body, call: CALL }));
      const answer = await call.send(CONTEXT, query());
      expect(answer).toMatchObject({
        outcome: "unknown",
        unreadable: true,
        call: { supplierRequestId: CALL.supplierRequestId, durationMs: CALL.durationMs },
      });
      expect(answer.outcome === "unknown" && answer.error.code).toBe("SUPPLIER_ERROR");
    }
  });

  it("answers any other error of the client not_sent with INTERNAL_ERROR: nothing reached Amadeus (OBE-218)", async () => {
    const defect = new TypeError("not an AppError");
    const { call } = harness(() => Promise.reject(defect));

    await expect(call.send(CONTEXT, query())).resolves.toEqual({
      outcome: "not_sent",
      error: expect.objectContaining({ code: "INTERNAL_ERROR" }),
      call: null,
    });
  });

  it("refuses, before any call, a booking without both offices or a reference that is not a booking reference", async () => {
    const { call, createFlightOrders } = harness(() => Promise.reject(new Error("unreached")));

    await expect(call.send(CONTEXT, query({ ownerOfficeId: null }))).resolves.toEqual({
      outcome: "not_sent",
      error: expect.objectContaining({ code: "INTERNAL_ERROR" }),
      call: null,
    });
    await expect(call.send(CONTEXT, query({ queuingOfficeId: null }))).resolves.toEqual({
      outcome: "not_sent",
      error: expect.objectContaining({ code: "INTERNAL_ERROR" }),
      call: null,
    });
    await expect(call.send(CONTEXT, query({ reference: "ABC123" }))).resolves.toEqual({
      outcome: "not_sent",
      error: expect.objectContaining({ code: "INTERNAL_ERROR" }),
      call: null,
    });
    await expect(call.send(CONTEXT, query({ offers: [] }))).resolves.toEqual({
      outcome: "not_sent",
      error: expect.objectContaining({ code: "INTERNAL_ERROR" }),
      call: null,
    });
    expect(createFlightOrders).not.toHaveBeenCalled();
  });
});

describe("the airline card of the Amadeus Create order call [OBE-128 step 6]", () => {
  it("sends the card in the body and keeps for supplier_requests the brand and the last 4 digits only", async () => {
    const { call, createFlightOrders } = harness(() =>
      Promise.resolve({ body: buildCreatedOrderBody({ tickets: "full" }), call: CALL }),
    );
    const q = query({ issue: true, travelers: [travelerWithoutDigits()] });
    const sensitive = card();

    const answer = await call.sendWithAirlineCard(CONTEXT, q, sensitive);

    expect(answer.outcome).toBe("created");
    const request = requestOf(q);
    expect(createFlightOrders).toHaveBeenCalledOnce();
    const [context, sent, options] = createFlightOrders.mock.calls[0] ?? [];
    expect(context).toEqual({
      tenantId: CONTEXT.tenantId,
      environment: "test",
      operation: "checkout.complete",
      requestId: CONTEXT.requestId,
      bookingId: CONTEXT.bookingId,
    });
    expect(sent).toEqual({
      body: airlineCardOrderBody(request.body, sensitive, ["2"]),
      query: { issue: true },
    });
    expect(options).toEqual({
      redactedRequest: redactedAirlineCardOrderBody(request.body, sensitive, ["2"]),
    });
    expect(JSON.stringify(sent)).toContain('"number":"XNODIGITS"');
    const stored = JSON.stringify(options);
    expect(stored).not.toContain(TEST_PAN);
    expect(stored).not.toContain('"123"');
    expect(stored).not.toContain("2098");
    expect(stored).not.toContain("ANNA BERG");
  });

  it("classifies a failure of the card's order as any order's: a declined card is rejected", async () => {
    const declined = mapAmadeusError(
      "createFlightOrders",
      { kind: "http", status: 400, issues: [{ status: 400, code: 1304, title: "CODE 1304" }] },
      "tenant",
    );
    const { call } = harness(() => Promise.reject(declined));

    expect(declined.code).toBe("PAYMENT_DECLINED");
    expect(await call.sendWithAirlineCard(CONTEXT, query({ issue: true }), card())).toEqual({
      outcome: "rejected",
      error: declined,
      call: null,
    });
  });
});

describe("the Amadeus Create order call never throws after the engine's hook [OBE-218]", () => {
  it("answers not_sent with INTERNAL_ERROR for a defect of the airline card's order, naming nothing of it [OBE-218 AC2]", async () => {
    const defect = new TypeError(`card ${TEST_PAN} 123 2098`);
    const { call, createFlightOrders } = harness(() => Promise.reject(defect));

    const answer = await call.sendWithAirlineCard(CONTEXT, query({ issue: true }), card());

    expect(answer).toEqual({
      outcome: "not_sent",
      error: expect.objectContaining({ code: "INTERNAL_ERROR" }),
      call: null,
    });
    expect(answer.outcome === "not_sent" && answer.error.cause).toBeUndefined();
    expect(createFlightOrders).toHaveBeenCalledOnce();
    const answered = JSON.stringify(answer);
    for (const value of [TEST_PAN, "2098", "card "]) {
      expect(answered).not.toContain(value);
    }
  });

  it("answers not_sent with INTERNAL_ERROR, before any call, for an airline-card booking without both offices or a card that cannot be read [OBE-218 AC2]", async () => {
    const { call, createFlightOrders } = harness(() => Promise.reject(new Error("unreached")));
    const discarded = card();
    discarded.discard();

    for (const [q, sensitive] of [
      [query({ ownerOfficeId: null }), card()],
      [query({ issue: true }), discarded],
    ] as const) {
      expect(await call.sendWithAirlineCard(CONTEXT, q, sensitive)).toEqual({
        outcome: "not_sent",
        error: expect.objectContaining({ code: "INTERNAL_ERROR" }),
        call: null,
      });
    }
    expect(createFlightOrders).not.toHaveBeenCalled();
  });
});

describe("the Flight Create Orders of an airline-card booking (OBE-051)", () => {
  const built = buildCreateOrderRequest(
    buildOrderRequestInput({ issue: true, travelers: [travelerWithoutDigits()] }),
  );

  it("pays the offers with the card: brand, holder in upper case, YYYY-MM expiry, ECOMMERCE, no 3-D Secure [OBE-051 AC1]", () => {
    const body = airlineCardOrderBody(built.body, card(), ["1"]);

    expect(body.data["formOfPayments"]).toEqual([
      {
        creditCard: {
          brand: "VISA",
          holder: "ANNA BERG",
          number: TEST_PAN,
          expiryDate: "2098-03",
          securityCode: "123",
          flightOfferIds: ["1"],
          paymentOperationContext: { interactionCondition: "ECOMMERCE" },
        },
      },
    ]);
    // Everything else is the builder's order, which the request keeps unchanged.
    const { formOfPayments: _sent, ...rest } = body.data;
    const { formOfPayments: _other, ...expected } = built.body.data;
    expect(rest).toEqual(expected);
    expect(built.body.data["formOfPayments"]).toEqual([
      { other: { method: expect.any(String), flightOfferIds: expect.any(Array) } },
    ]);
  });

  it("keeps for supplier_requests a copy built from the card with the brand and the last 4 digits only: no holder, no expiry, no code [FIX-W29-SECURITY AC2]", () => {
    const redacted = redactedAirlineCardOrderBody(built.body, card(), ["1"]);
    const text = JSON.stringify(redacted);
    expect(JSON.stringify(built.body)).toContain('"number":"XNODIGITS"');

    expect(redacted.data["formOfPayments"]).toEqual([
      {
        creditCard: {
          brand: "VISA",
          number: "1111",
          flightOfferIds: ["1"],
          paymentOperationContext: { interactionCondition: "ECOMMERCE" },
        },
      },
    ]);
    expect(text).not.toContain(TEST_PAN);
    expect(text).not.toContain(TEST_PAN.slice(-12));
    expect(text).not.toContain('"123"');
    expect(text).not.toContain("2098");
    expect(text).not.toContain("ANNA BERG");
  });
});
