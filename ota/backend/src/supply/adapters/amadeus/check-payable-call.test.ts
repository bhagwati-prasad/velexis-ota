// The Amadeus adapter's Check payable call (check-payable-call.ts; OBE-142, its step 2): `payable` from the created
// order, with no call record, whatever the order holds, and nothing sent: the call holds no client, so it cannot send a
// request or write a `supplier_requests` row. Like every adapter unit test it may read business modules (X-060 step 2).
import { describe, expect, it } from "vitest";
import { buildCreatedOrderBody } from "../../../../test/builders/bookings";
import type { CheckPayableContext, NeutralOrder } from "../../interface";
import { AmadeusCheckPayableCall } from "./check-payable-call";
import { neutralOrderOf, readCreatedOrder } from "./order-reader";

const CONTEXT: CheckPayableContext = {
  tenantId: "ten_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  environment: "test",
  operation: "checkout.complete",
  requestId: "req-0000-0001",
  bookingId: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
  signal: new AbortController().signal,
};

/** The neutral order of the builder's created order, as Create order answers it. */
function createdOrder(): NeutralOrder {
  const read = readCreatedOrder(buildCreatedOrderBody());
  if (read === undefined) {
    throw new Error("the builder's created order is not readable");
  }
  return neutralOrderOf(read);
}

describe("the Amadeus adapter's Check payable call [OBE-142]", () => {
  it("answers payable from the created order, with no call record", async () => {
    const order = createdOrder();
    const answer = await new AmadeusCheckPayableCall().check(CONTEXT, { order });

    expect(answer).toEqual({ outcome: "payable", call: null });
  });

  it("answers payable for an order without a ticket too: the agency pays, so nothing at Amadeus decides it", async () => {
    const order = { ...createdOrder(), tickets: [] };
    const controller = new AbortController();
    controller.abort();

    expect(
      await new AmadeusCheckPayableCall().check({ ...CONTEXT, signal: controller.signal }, { order }),
    ).toEqual({ outcome: "payable", call: null });
  });

  it("holds no client: it cannot send a request or write a call log row", () => {
    const call = new AmadeusCheckPayableCall();

    expect(Object.keys(call)).toEqual([]);
    expect(AmadeusCheckPayableCall.length).toBe(0);
  });
});
