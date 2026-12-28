// The order side of the PKFare fake (X-064): PreciseBooking books an order in the fake's store, and PreciseBooking,
// OrderPricing, Ticketing, OrderDetail and CancelOrder answer the recorded file of the operation and the order's state,
// filled with the order's own number, status, amounts, hold end and paid time; a state with no recorded answer gets the
// fake's `no-fixture`. A test scripts a refusal by code, a recorded file, a lost answer before or after the write, a
// status change at a clock time or after a number of reads, and the end of the hold; the counters report each order's
// requests. Each test starts its own fake on a free port of 127.0.0.1 with a ManualClock, and reads the committed
// fixtures it expects straight from their files. The recorded order numbers are compared, never printed.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { holdsCardNumber } from "@velexis/logger";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManualClock } from "../src/clock";
import {
  createPkfareFake,
  TIMEOUT_HOLD_MS,
  type FakeErrorBody,
  type PkfareFake,
  type PkfareFakeOptions,
} from "../src/fake";
import {
  isOrderOperation,
  isServedOperation,
  loadFixtureSet,
  ORDER_OPERATIONS,
  SERVED_OPERATIONS,
  type FixtureSet,
  type OrderOperation,
  type RecordedFixture,
} from "../src/fixture-set";
import { DEFAULT_ORDER_HOLD_MS, pkfareTime, UNRECORDED_ORDER_STATES } from "../src/orders";
import { FIXTURE_DIR } from "../src/record";
import { fakeAuthentication } from "../src/sign-check";

type Json = Record<string, unknown>;

interface RecordedFile {
  readonly fixture: { readonly path: string; readonly scenario: string };
  readonly status: number;
  readonly body: Json;
}

/** A committed fixture, read straight from its file. */
function recorded(file: string): RecordedFile {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8")) as RecordedFile;
}

const START = new Date("2027-02-01T08:00:00.000Z");
const MINUTE = 60_000;

/** The recorded paths of the five order operations (the go note's ruling (a)). */
const PATHS: Readonly<Record<OrderOperation, string>> = {
  PreciseBooking: "/json/preciseBooking_V8",
  OrderPricing: "/json/orderPricingV6",
  Ticketing: "/json/ticketing",
  OrderDetail: "/json/orderDetail/v14",
  CancelOrder: "/json/cancel",
};

/** Where each request names its order (PKFare's pages; src/orders.ts). */
const ORDER_MEMBER: Readonly<Record<Exclude<OrderOperation, "PreciseBooking">, string>> = {
  OrderPricing: "orderPricing",
  Ticketing: "ticketing",
  OrderDetail: "data",
  CancelOrder: "cancel",
};

const fakes: PkfareFake[] = [];

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
});

async function startFake(
  options: Partial<PkfareFakeOptions> = {},
): Promise<{ fake: PkfareFake; clock: ManualClock }> {
  const clock = new ManualClock(START);
  const fake = await createPkfareFake({ port: 0, clock, ...options });
  fakes.push(fake);
  return { fake, clock };
}

/** A request body signed with the fake's partner id and key (PKF-004). */
const signed = (body: Json = {}): Json => ({ authentication: fakeAuthentication(), ...body });

/** The body of `operation`'s request for the order `orderNum`. */
function requestOf(operation: OrderOperation, orderNum?: string): Json {
  if (operation === "PreciseBooking") {
    return signed({ booking: { passengers: [], solution: {}, contact: {} } });
  }
  return signed({ [ORDER_MEMBER[operation]]: { orderNum } });
}

function post(fake: PkfareFake, path: string, body: unknown, init: RequestInit = {}): Promise<Response> {
  return fetch(`${fake.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...init,
  });
}

interface Answer {
  readonly status: number;
  readonly body: Json;
}

async function call(fake: PkfareFake, operation: OrderOperation, orderNum?: string): Promise<Answer> {
  const response = await post(fake, PATHS[operation], requestOf(operation, orderNum));
  return { status: response.status, body: (await response.json()) as Json };
}

/** Books an order with the fake's PreciseBooking and returns its number. */
async function book(fake: PkfareFake): Promise<string> {
  const answer = await call(fake, "PreciseBooking");
  expect(answer.body["errorCode"]).toBe("0");
  const orderNum = (answer.body["data"] as Json)["orderNum"];
  expect(typeof orderNum).toBe("string");
  return orderNum as string;
}

/** The fake's own error of an answer: never a PKFare answer, so no errorCode. */
function fakeErrorOf(answer: Answer): FakeErrorBody["pkfareStub"] {
  expect(answer.body).not.toHaveProperty("errorCode");
  return (answer.body as unknown as FakeErrorBody).pkfareStub;
}

type Edit = readonly [path: readonly (string | number)[], value: unknown];

/**
 * The recorded `body` with the members at `edits` replaced. Each member must exist in the recorded answer, so an
 * expectation built here never holds a member the recording did not.
 */
function withMembers(body: Json, edits: readonly Edit[]): Json {
  const copy = structuredClone(body);
  for (const [path, value] of edits) {
    let parent: unknown = copy;
    for (const step of path.slice(0, -1)) {
      parent = (parent as Record<string | number, unknown>)[step];
    }
    const last = path[path.length - 1] ?? "";
    if (parent === null || typeof parent !== "object" || !(last in parent)) {
      throw new Error(`the recorded answer has no member ${path.join(".")}`);
    }
    (parent as Record<string | number, unknown>)[last] = value;
  }
  return copy;
}

const solutionOf = (file: string, path: readonly (string | number)[]): Json => {
  let value: unknown = recorded(file).body;
  for (const step of path) {
    value = (value as Record<string | number, unknown>)[step];
  }
  return value as Json;
};

/** Every order number the committed order fixtures recorded (`orderNum`, `curOrderNum`): compared, never printed. */
function recordedOrderNumbers(): string[] {
  const numbers = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if ((key === "orderNum" || key === "curOrderNum") && typeof item === "string" && item !== "") {
          numbers.add(item);
        } else {
          walk(item);
        }
      }
    }
  };
  for (const folder of ["precise-booking", "order-pricing", "ticketing", "order-detail", "cancel-order"]) {
    for (const name of readdirSync(join(FIXTURE_DIR, folder))) {
      walk(recorded(`${folder}/${name}`).body);
    }
  }
  return [...numbers];
}

/** The edits that name the fake's order in an OrderDetail answer, with its status and times. */
const detailEdits = (
  orderNum: string,
  status: string,
  holdEnd: string,
  paidTime?: string,
): readonly Edit[] => [
  [["data", "curOrderNum"], orderNum],
  [["data", "originOrder", "orderNum"], orderNum],
  [["data", "originOrder", "orderStatus"], status],
  [["data", "originOrder", "lastTktTime"], holdEnd],
  ...(paidTime === undefined ? [] : [[["data", "originOrder", "paidTime"], paidTime] as Edit]),
];

describe("the order store and the five order operations (X-064 steps 2 to 4)", () => {
  it("[X-064 AC1] PreciseBooking books an order: the recorded answer with the fake's own number, TO_BE_PAID and a hold end two hours on", async () => {
    const { fake } = await startFake();
    const answer = await call(fake, "PreciseBooking");
    expect(answer.status).toBe(200);
    const orderNum = (answer.body["data"] as Json)["orderNum"] as string;
    expect(answer.body).toEqual(
      withMembers(recorded("precise-booking/success.json").body, [[["data", "orderNum"], orderNum]]),
    );
    // 18 digits as every recorded orderNum, starting with 1: never a card number to the repository's detector.
    expect(orderNum).toMatch(/^1\d{17}$/);
    expect(holdsCardNumber(orderNum)).toBe(false);
    expect(recordedOrderNumbers().length).toBeGreaterThan(0);
    for (const number of recordedOrderNumbers()) {
      expect(orderNum === number, "the fake's number is never a recorded one").toBe(false);
    }
    expect(DEFAULT_ORDER_HOLD_MS).toBe(2 * 60 * MINUTE);
    expect(fake.orders()).toEqual([
      {
        orderNum,
        status: "TO_BE_PAID",
        unrecordedState: undefined,
        bookedAs: "success",
        createdAt: START,
        holdEnd: new Date(START.getTime() + DEFAULT_ORDER_HOLD_MS),
        paidAt: undefined,
        amounts: expect.objectContaining({
          currency: solutionOf("precise-booking/success.json", ["data", "solution", "currency"]),
          adtFare: solutionOf("precise-booking/success.json", ["data", "solution", "adtFare"]),
          adtTax: solutionOf("precise-booking/success.json", ["data", "solution", "adtTax"]),
        }) as unknown,
      },
    ]);
    // A second booking is a second order with the next number; the request log keeps no order number.
    const second = await book(fake);
    expect(BigInt(second) - BigInt(orderNum)).toBe(1n);
    expect(fake.order(second)?.status).toBe("TO_BE_PAID");
    expect(fake.requests().map((request) => [request.operation, request.outcome, request.scenario])).toEqual([
      ["PreciseBooking", "fixture", "success"],
      ["PreciseBooking", "fixture", "success"],
    ]);
    expect(JSON.stringify(fake.requests())).not.toContain(orderNum);
    expect(fake.host).toBe("127.0.0.1");
  });

  it("[X-064 AC1] an order priced, paid without a balance and issued: each answer is its recorded file filled with the order's values", async () => {
    const { fake, clock } = await startFake();
    const orderNum = await book(fake);
    const holdEnd = pkfareTime(new Date(START.getTime() + DEFAULT_ORDER_HOLD_MS));
    expect(holdEnd).toBe("2027-02-01 10:00:00");

    clock.advance(10 * MINUTE);
    const pricing = await call(fake, "OrderPricing", orderNum);
    expect(pricing.body).toEqual(
      withMembers(recorded("order-pricing/success.json").body, [
        [["data", "orderResult", "orderNum"], orderNum],
        [["data", "pricingResult", "flights", 0, "lastTktTime"], holdEnd],
      ]),
    );
    const unpaid = await call(fake, "OrderDetail", orderNum);
    expect(unpaid.body).toEqual(
      withMembers(
        recorded("order-detail/to-be-paid.json").body,
        detailEdits(orderNum, "TO_BE_PAID", holdEnd),
      ),
    );

    // An accepted Ticketing pays the order without a balance (step 4; PKF-127): the answer of the same recorded order.
    clock.advance(5 * MINUTE);
    const ticketing = await call(fake, "Ticketing", orderNum);
    expect(ticketing.body).toEqual(
      withMembers(recorded("ticketing/unpaid-order.json").body, [[["data", "orderNum"], orderNum]]),
    );
    expect(fake.order(orderNum)).toMatchObject({
      status: "ISS_PRC",
      paidAt: new Date(START.getTime() + 15 * MINUTE),
    });
    const paid = await call(fake, "OrderDetail", orderNum);
    expect(paid.body).toEqual(
      withMembers(
        recorded("order-detail/after-ticketing.json").body,
        detailEdits(orderNum, "ISS_PRC", holdEnd, "2027-02-01 08:15:00"),
      ),
    );

    // A paid order: a second Ticketing answers the recorded B001 (PKF-128), CancelOrder the recorded B042 (PKF-129),
    // and OrderPricing has no recorded answer (PKF-052).
    expect((await call(fake, "Ticketing", orderNum)).body).toEqual(
      recorded("ticketing/already-paid.json").body,
    );
    expect((await call(fake, "CancelOrder", orderNum)).body).toEqual(
      recorded("cancel-order/paid-order.json").body,
    );
    const noPricing = await call(fake, "OrderPricing", orderNum);
    expect(noPricing.status).toBe(501);
    expect(fakeErrorOf(noPricing)).toEqual({
      error: "no-fixture",
      message: expect.stringContaining(
        "OrderPricing of an order in ISS_PRC has no fixture to answer with",
      ) as string,
    });
    expect(fakeErrorOf(noPricing).message).toContain("PKF-052");
    expect(fake.order(orderNum)?.status).toBe("ISS_PRC");

    // Issued with ticket numbers: the recorded ISSED answer, filled.
    fake.changeOrderStatus(orderNum, { to: "issued" });
    const issued = await call(fake, "OrderDetail", orderNum);
    expect(issued.body).toEqual(
      withMembers(
        recorded("order-detail/issued.json").body,
        detailEdits(orderNum, "ISSED", holdEnd, "2027-02-01 08:15:00"),
      ),
    );
    expect((await call(fake, "Ticketing", orderNum)).body).toEqual(
      recorded("ticketing/already-paid.json").body,
    );
    expect((await call(fake, "CancelOrder", orderNum)).body).toEqual(
      recorded("cancel-order/paid-order.json").body,
    );
    expect(fake.order(orderNum)?.status).toBe("ISSED");
  });

  it("[X-064 AC1] an order cancelled before payment: CancelOrder's recorded success, then B041; no other answer is recorded for it", async () => {
    const { fake } = await startFake();
    fake.scriptBooking({ kind: "fixture", scenario: "order-to-cancel" });
    const orderNum = await book(fake);
    expect(fake.order(orderNum)?.bookedAs).toBe("order-to-cancel");
    const cancel = await call(fake, "CancelOrder", orderNum);
    expect(cancel).toEqual({ status: 200, body: recorded("cancel-order/success.json").body });
    expect(fake.order(orderNum)?.status).toBe("CNCL");
    const detail = await call(fake, "OrderDetail", orderNum);
    expect(detail.body).toEqual(
      withMembers(
        recorded("order-detail/cancelled.json").body,
        detailEdits(orderNum, "CNCL", pkfareTime(new Date(START.getTime() + DEFAULT_ORDER_HOLD_MS))),
      ),
    );
    expect((await call(fake, "CancelOrder", orderNum)).body).toEqual(
      recorded("cancel-order/already-cancelled.json").body,
    );
    for (const operation of ["Ticketing", "OrderPricing"] as const) {
      const answer = await call(fake, operation, orderNum);
      expect(answer.status, operation).toBe(501);
      expect(fakeErrorOf(answer).message).toContain(
        `${operation} of an order in CNCL has no fixture to answer with`,
      );
      expect(fakeErrorOf(answer).message).toContain("the fake invents no PKFare answer");
    }
    expect(fake.order(orderNum)?.status).toBe("CNCL");
  });

  it("[X-064 AC1] the amounts are the recorded ones of the answer that booked the order, never computed (PKF-056, PKF-132)", async () => {
    const { fake } = await startFake();
    const holdEnd = pkfareTime(new Date(START.getTime() + DEFAULT_ORDER_HOLD_MS));
    // Order C of the recording: booked at 13.53 and 50.56 after `order-c`'s pricing, paid with its own Ticketing answer.
    fake.scriptBooking({ kind: "fixture", scenario: "order-paid-cancel" }, { times: 1 });
    const orderNum = await book(fake);
    const booked = solutionOf("precise-booking/order-paid-cancel.json", ["data", "solution"]);
    const priced = solutionOf("precise-pricing/order-c.json", ["data", "solution"]);
    expect([booked["adtFare"], booked["adtTax"]]).toEqual([priced["adtFare"], priced["adtTax"]]);
    const paidRecording = recorded("ticketing/order-paid-cancel.json").body["data"] as Json;
    const detailRecording = solutionOf("order-detail/after-paid-cancel.json", [
      "data",
      "originOrder",
      "solutions",
      0,
    ]);
    expect(fake.order(orderNum)?.amounts).toMatchObject({
      currency: booked["currency"],
      adtFare: booked["adtFare"],
      adtTax: booked["adtTax"],
      orderAmount: paidRecording["orderAmount"],
      payAmount: paidRecording["payAmount"],
      buyerAmount: detailRecording["buyerAmount"],
    });

    // OrderPricing and OrderDetail in TO_BE_PAID were recorded for another order only: the order's amounts fill them.
    const pricingMembers = ["currency", "adtFare", "adtTax", "chdFare", "chdTax", "infFare", "infTax"];
    expect((await call(fake, "OrderPricing", orderNum)).body).toEqual(
      withMembers(recorded("order-pricing/success.json").body, [
        [["data", "orderResult", "orderNum"], orderNum],
        [["data", "pricingResult", "flights", 0, "lastTktTime"], holdEnd],
        ...pricingMembers.map((member): Edit => [
          ["data", "pricingResult", "solution", member],
          booked[member],
        ]),
      ]),
    );
    expect((await call(fake, "OrderDetail", orderNum)).body).toEqual(
      withMembers(recorded("order-detail/to-be-paid.json").body, [
        ...detailEdits(orderNum, "TO_BE_PAID", holdEnd),
        ...["currency", "adtFare", "adtTax", "tktFee", "merchantFee"].map((member): Edit => [
          ["data", "originOrder", "solutions", 0, member],
          booked[member],
        ]),
        ...["distCost", "coupon", "buyerAmount"].map((member): Edit => [
          ["data", "originOrder", "solutions", 0, member],
          detailRecording[member],
        ]),
      ]),
    );
    // Ticketing and OrderDetail in ISS_PRC answer order C's own recorded files.
    expect((await call(fake, "Ticketing", orderNum)).body).toEqual(
      withMembers(recorded("ticketing/order-paid-cancel.json").body, [[["data", "orderNum"], orderNum]]),
    );
    const paidAt = pkfareTime(START);
    expect((await call(fake, "OrderDetail", orderNum)).body).toEqual(
      withMembers(
        recorded("order-detail/after-paid-cancel.json").body,
        detailEdits(orderNum, "ISS_PRC", holdEnd, paidAt),
      ),
    );

    // The default booking (order A) pays with order A's recorded Ticketing answer, not with order C's, which is the
    // manifest's entry "Ticketing"; order B, booked at order A's fares (PKF-132), pays with it too.
    const unpaidRecording = recorded("ticketing/unpaid-order.json").body["data"] as Json;
    expect(unpaidRecording["orderAmount"]).not.toEqual(paidRecording["orderAmount"]);
    const orderA = await book(fake);
    fake.scriptBooking({ kind: "fixture", scenario: "order-to-cancel" });
    const orderB = await book(fake);
    for (const other of [orderA, orderB]) {
      expect((await call(fake, "Ticketing", other)).body).toEqual(
        withMembers(recorded("ticketing/unpaid-order.json").body, [[["data", "orderNum"], other]]),
      );
    }
  });

  it("[X-064 AC1] every order request still passes X-058's signature check; a refused one books, pays, cancels and counts nothing", async () => {
    const { fake } = await startFake();
    const orderNum = await book(fake);
    fake.scriptOrder(orderNum, "Ticketing", { kind: "refusal", code: "B022" }, { times: 1 });
    const unsigned: readonly Json[] = [
      {},
      { authentication: { partnerId: "another-partner", sign: fakeAuthentication().sign } },
      { authentication: { ...fakeAuthentication(), sign: "0".repeat(32) } },
    ];
    for (const operation of ORDER_OPERATIONS) {
      for (const authentication of unsigned) {
        const { authentication: _sent, ...rest } = requestOf(operation, orderNum);
        const response = await post(fake, PATHS[operation], { ...rest, ...authentication });
        expect(response.status, operation).toBe(401);
        const body = (await response.json()) as FakeErrorBody;
        expect(body.pkfareStub.error).toBe("signature-refused");
      }
    }
    // Other checks of X-058 hold for the order operations too: POST only, a JSON object.
    expect((await fetch(`${fake.url}${PATHS.Ticketing}`)).status).toBe(405);
    expect((await post(fake, PATHS.CancelOrder, "[1]")).status).toBe(400);
    expect(fake.orders()).toHaveLength(1);
    expect(fake.order(orderNum)?.status).toBe("TO_BE_PAID");
    expect(fake.orderCounts()).toEqual({
      orders: {
        [orderNum]: { PreciseBooking: 1, OrderPricing: 0, Ticketing: 0, OrderDetail: 0, CancelOrder: 0 },
      },
      withoutOrder: { PreciseBooking: 0, OrderPricing: 0, Ticketing: 0, OrderDetail: 0, CancelOrder: 0 },
    });
    // The refused requests used up no script: the next signed Ticketing still gets it.
    expect((await call(fake, "Ticketing", orderNum)).body["errorCode"]).toBe("B022");
  });

  it("[X-064 AC1] a request names its order by its operation's member; none, or one the store does not hold, gets the fake's own error", async () => {
    const { fake } = await startFake();
    const orderNum = await book(fake);
    const missing = await post(fake, PATHS.OrderPricing, signed({ orderPricing: {} }));
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as FakeErrorBody).pkfareStub).toEqual({
      error: "no-order-number",
      message: expect.stringContaining("orderPricing.orderNum") as string,
    });
    // Ticketing's order is named in `ticketing`, not in OrderDetail's `data`.
    const misplaced = await post(fake, PATHS.Ticketing, signed({ data: { orderNum } }));
    expect(misplaced.status).toBe(400);
    const unknown = await call(fake, "OrderDetail", `1${"9".repeat(17)}`);
    expect(unknown.status).toBe(404);
    expect(fakeErrorOf(unknown).error).toBe("unknown-order");
    expect(fakeErrorOf(unknown).message).not.toContain("9".repeat(17));
    expect(fake.order(orderNum)?.status).toBe("TO_BE_PAID");
    expect(fake.orderCounts().withoutOrder).toEqual({
      PreciseBooking: 0,
      OrderPricing: 1,
      Ticketing: 1,
      OrderDetail: 1,
      CancelOrder: 0,
    });
  });

  it("[X-064 AC1] no recorded order number reaches an answer, a view or the request log", async () => {
    const { fake, clock } = await startFake();
    const texts: string[] = [];
    const keep = async (operation: OrderOperation, orderNum?: string): Promise<void> => {
      texts.push(JSON.stringify((await call(fake, operation, orderNum)).body));
    };
    for (const scenario of ["success", "order-to-cancel", "order-paid-cancel"]) {
      fake.scriptBooking({ kind: "fixture", scenario }, { times: 1 });
      const answer = await call(fake, "PreciseBooking");
      texts.push(JSON.stringify(answer.body));
      const orderNum = (answer.body["data"] as Json)["orderNum"] as string;
      for (const operation of ["OrderPricing", "OrderDetail", "Ticketing", "OrderDetail"] as const) {
        await keep(operation, orderNum);
      }
      fake.changeOrderStatus(orderNum, { to: "issued" });
      await keep("OrderDetail", orderNum);
      fake.changeOrderStatus(orderNum, { to: "cancelled" });
      await keep("OrderDetail", orderNum);
      fake.scriptOrder(orderNum, "OrderDetail", { kind: "fixture", scenario: "after-paid-cancel" });
      await keep("OrderDetail", orderNum);
      fake.scriptOrder(orderNum, "Ticketing", { kind: "fixture", scenario: "order-paid-cancel" });
      await keep("Ticketing", orderNum);
      clock.advance(MINUTE);
    }
    texts.push(
      JSON.stringify(fake.orders()),
      JSON.stringify(fake.orderCounts()),
      JSON.stringify(fake.requests()),
    );
    const all = texts.join("\n");
    for (const number of recordedOrderNumbers()) {
      expect(all.includes(number), "a recorded order number reached the fake's output").toBe(false);
    }
  });
});

describe("a test's scripts of the order side (X-064 step 5)", () => {
  it("[X-064 AC2] a refusal by code: the recorded file where the set holds that code, else PKFare's envelope with the test's code; nothing is written", async () => {
    const { fake } = await startFake();
    const orderNum = await book(fake);
    // B022 and B024 are scripted codes (the go note's ruling (e)): the envelope of the recorded refusals.
    fake.scriptOrder(orderNum, "Ticketing", { kind: "refusal", code: "B022" }, { times: 1 });
    expect(await call(fake, "Ticketing", orderNum)).toEqual({
      status: 200,
      body: { errorCode: "B022", errorMsg: "pkfare-stub: refusal B022 scripted by the test" },
    });
    fake.scriptOrder(orderNum, "Ticketing", {
      kind: "refusal",
      code: "B024",
      message: "a message of the test",
    });
    expect((await call(fake, "Ticketing", orderNum)).body).toEqual({
      errorCode: "B024",
      errorMsg: "a message of the test",
    });
    expect((await call(fake, "Ticketing", orderNum)).body["errorCode"]).toBe("B024");
    // Recorded for the operation: the file, byte for byte (B001 for Ticketing, B042 for CancelOrder).
    fake.scriptOrder(orderNum, "Ticketing", { kind: "refusal", code: "B001" });
    expect((await call(fake, "Ticketing", orderNum)).body).toEqual(
      recorded("ticketing/already-paid.json").body,
    );
    fake.scriptOrder(orderNum, "CancelOrder", { kind: "refusal", code: "B042" }, { times: 1 });
    expect((await call(fake, "CancelOrder", orderNum)).body).toEqual(
      recorded("cancel-order/paid-order.json").body,
    );
    expect(fake.order(orderNum)?.status).toBe("TO_BE_PAID");
    // PreciseBooking's scripts apply to its next requests: B011 is recorded (PKF-130) and books no order.
    fake.scriptBooking({ kind: "refusal", code: "B011" }, { times: 1 });
    expect((await call(fake, "PreciseBooking")).body).toEqual(
      recorded("precise-booking/fare-unavailable.json").body,
    );
    expect(fake.orders()).toHaveLength(1);
    expect(fake.requests().map((request) => [request.operation, request.outcome, request.errorCode])).toEqual(
      [
        ["PreciseBooking", "fixture", "0"],
        ["Ticketing", "refusal", "B022"],
        ["Ticketing", "refusal", "B024"],
        ["Ticketing", "refusal", "B024"],
        ["Ticketing", "refusal", "B001"],
        ["CancelOrder", "refusal", "B042"],
        ["PreciseBooking", "refusal", "B011"],
      ],
    );
    // The script answers its order only.
    const other = await book(fake);
    expect((await call(fake, "Ticketing", other)).body["errorCode"]).toBe("0");
    for (const code of ["0", "b022", "", "TOO-LONG-CODE"]) {
      expect(() => fake.scriptOrder(orderNum, "Ticketing", { kind: "refusal", code }), code).toThrow(
        TypeError,
      );
    }
  });

  it("[X-064 AC2] a lost answer before the write: no order is booked, paid or cancelled", async () => {
    const { fake, clock } = await startFake();
    fake.scriptBooking({ kind: "drop" }, { times: 1 });
    await expect(call(fake, "PreciseBooking")).rejects.toThrow(TypeError);
    fake.scriptBooking({ kind: "timeout" }, { times: 1 });
    const held = call(fake, "PreciseBooking").then(
      () => "answered",
      () => "lost",
    );
    await vi.waitFor(() => expect(clock.pending()).toBe(1));
    clock.advance(TIMEOUT_HOLD_MS);
    expect(await held).toBe("lost");
    expect(fake.orders()).toEqual([]);
    expect(fake.orderCounts().withoutOrder.PreciseBooking).toBe(2);

    const orderNum = await book(fake);
    fake.scriptOrder(orderNum, "Ticketing", { kind: "drop" }, { times: 1 });
    await expect(call(fake, "Ticketing", orderNum)).rejects.toThrow(TypeError);
    fake.scriptOrder(orderNum, "CancelOrder", { kind: "timeout", holdMs: 1_000 }, { times: 1 });
    const cancel = call(fake, "CancelOrder", orderNum).then(
      () => "answered",
      () => "lost",
    );
    await vi.waitFor(() => expect(clock.pending()).toBe(1));
    clock.advance(1_000);
    expect(await cancel).toBe("lost");
    expect(fake.order(orderNum)).toMatchObject({ status: "TO_BE_PAID", paidAt: undefined });
    expect(
      fake
        .requests()
        .slice(-2)
        .map((request) => [request.operation, request.outcome]),
    ).toEqual([
      ["Ticketing", "drop"],
      ["CancelOrder", "timeout"],
    ]);
  });

  it("[X-064 AC2] a lost answer after the write: the order is booked, paid or cancelled, and no answer comes", async () => {
    const { fake, clock } = await startFake();
    fake.scriptBooking({ kind: "drop", afterWrite: true }, { times: 1 });
    await expect(call(fake, "PreciseBooking")).rejects.toThrow(TypeError);
    const [order] = fake.orders();
    expect(order).toMatchObject({ status: "TO_BE_PAID", bookedAs: "success" });
    const orderNum = order?.orderNum ?? "";
    expect(fake.orderCounts().orders[orderNum]?.PreciseBooking).toBe(1);
    expect(fake.orderCounts().withoutOrder.PreciseBooking).toBe(0);

    clock.advance(MINUTE);
    fake.scriptOrder(orderNum, "Ticketing", { kind: "timeout", afterWrite: true }, { times: 1 });
    const ticketing = call(fake, "Ticketing", orderNum).then(
      () => "answered",
      () => "lost",
    );
    await vi.waitFor(() => expect(clock.pending()).toBe(1));
    // Paid when the request came, although its answer is still held.
    expect(fake.order(orderNum)).toMatchObject({
      status: "ISS_PRC",
      paidAt: new Date(START.getTime() + MINUTE),
    });
    clock.advance(TIMEOUT_HOLD_MS);
    expect(await ticketing).toBe("lost");
    // The next Ticketing finds the order paid: the recorded B001.
    expect((await call(fake, "Ticketing", orderNum)).body).toEqual(
      recorded("ticketing/already-paid.json").body,
    );

    const second = await book(fake);
    fake.scriptOrder(second, "CancelOrder", { kind: "drop", afterWrite: true }, { times: 1 });
    await expect(call(fake, "CancelOrder", second)).rejects.toThrow(TypeError);
    expect(fake.order(second)?.status).toBe("CNCL");
    // OrderPricing and OrderDetail write nothing.
    expect(() => fake.scriptOrder(second, "OrderDetail", { kind: "drop", afterWrite: true })).toThrow(
      /OrderDetail writes nothing/,
    );
    expect(() => fake.scriptOrder(second, "OrderPricing", { kind: "timeout", afterWrite: true })).toThrow(
      TypeError,
    );
  });

  it("[X-064 AC2] a status change at a clock time: OrderDetail shows the new state once the fake's clock reaches it", async () => {
    const { fake, clock } = await startFake();
    const orderNum = await book(fake);
    await call(fake, "Ticketing", orderNum);
    const at = new Date(START.getTime() + 30 * MINUTE);
    fake.changeOrderStatus(orderNum, { to: "issued", at });
    clock.set(new Date(at.getTime() - 1));
    expect((await call(fake, "OrderDetail", orderNum)).body).toMatchObject({
      data: { originOrder: { orderStatus: "ISS_PRC" } },
    });
    expect(fake.order(orderNum)?.status).toBe("ISS_PRC");
    clock.set(at);
    expect(fake.order(orderNum)?.status).toBe("ISSED");
    const issued = await call(fake, "OrderDetail", orderNum);
    expect(issued.body).toEqual(
      withMembers(
        recorded("order-detail/issued.json").body,
        detailEdits(
          orderNum,
          "ISSED",
          pkfareTime(new Date(START.getTime() + DEFAULT_ORDER_HOLD_MS)),
          pkfareTime(START),
        ),
      ),
    );
    // An unpaid order moved to a paid state is paid at the change's time.
    const other = await book(fake);
    fake.changeOrderStatus(other, { to: "after-ticketing", at: new Date(at.getTime() + MINUTE) });
    clock.advance(5 * MINUTE);
    expect(fake.order(other)).toMatchObject({
      status: "ISS_PRC",
      paidAt: new Date(at.getTime() + MINUTE),
    });
  });

  it("[X-064 AC2] a status change after a number of reads: the reads before it show the old state", async () => {
    const { fake } = await startFake();
    const orderNum = await book(fake);
    fake.changeOrderStatus(orderNum, { to: "cancelled", afterReads: 2 });
    const statuses: unknown[] = [];
    for (let read = 0; read < 3; read += 1) {
      const answer = await call(fake, "OrderDetail", orderNum);
      statuses.push(((answer.body["data"] as Json)["originOrder"] as Json)["orderStatus"]);
    }
    expect(statuses).toEqual(["TO_BE_PAID", "TO_BE_PAID", "CNCL"]);
    expect((await call(fake, "CancelOrder", orderNum)).body).toEqual(
      recorded("cancel-order/already-cancelled.json").body,
    );
    expect(fake.orderCounts().orders[orderNum]?.OrderDetail).toBe(3);
    // A status change is checked when set.
    expect(() => fake.changeOrderStatus(orderNum, { to: "made-up" })).toThrow(
      /an OrderDetail scenario of the set/,
    );
    expect(() => fake.changeOrderStatus(orderNum, { to: "issued", afterReads: 0 })).toThrow(TypeError);
    expect(() => fake.changeOrderStatus(orderNum, { to: "issued", afterReads: 1, at: START })).toThrow(
      TypeError,
    );
    expect(() => fake.changeOrderStatus(orderNum, { to: "issued", at: new Date(Number.NaN) })).toThrow(
      TypeError,
    );
    expect(() => fake.changeOrderStatus("100000000000000099", { to: "issued" })).toThrow(TypeError);
  });

  it("[X-064 AC2] a status change may name an OrderDetail scenario that a test added beside the recorded set", async () => {
    // As withAddedFixtures of @velexis/testing/pkfare adds one (the go note's ruling (f)): here a copy of a recorded
    // answer of a recorded state (ISS_PRC) under a scenario of its own, never written under fixtures/.
    const base = loadFixtureSet();
    const source = base.fixturesOf("OrderDetail").find((fixture) => fixture.scenario === "after-ticketing");
    expect(source).toBeDefined();
    const added: RecordedFixture = Object.freeze({
      ...(source as RecordedFixture),
      file: "order-detail/copy-of-after-ticketing.json",
      scenario: "copy-of-after-ticketing",
      entry: null,
    });
    const all = Object.freeze([...base.fixtures, added]);
    const fixtures: FixtureSet = Object.freeze({
      dir: base.dir,
      fixtures: all,
      missing: base.missing,
      route: (path: string) => {
        const route = base.route(path);
        return route === undefined
          ? undefined
          : Object.freeze({ ...route, fixtures: all.filter((fixture) => fixture.path === path) });
      },
      paths: () => base.paths(),
      fixturesOf: (operation: string) => all.filter((fixture) => fixture.operation === operation),
      defaultOf: (operation: Parameters<FixtureSet["defaultOf"]>[0]) => base.defaultOf(operation),
    });
    const { fake } = await startFake({ fixtures });
    const orderNum = await book(fake);
    fake.changeOrderStatus(orderNum, { to: "copy-of-after-ticketing" });
    expect(fake.order(orderNum)).toMatchObject({ status: "ISS_PRC", paidAt: START });
    const detail = await call(fake, "OrderDetail", orderNum);
    expect(detail.body).toMatchObject({
      data: { curOrderNum: orderNum, originOrder: { orderStatus: "ISS_PRC" } },
    });
    expect(fake.requests().at(-1)).toMatchObject({
      operation: "OrderDetail",
      scenario: "copy-of-after-ticketing",
    });
  });

  it("[X-064 AC2] issued without ticket numbers and rejected: no recording shows them, so each answer is the fake's no-fixture naming the gap", async () => {
    const { fake } = await startFake();
    expect([...UNRECORDED_ORDER_STATES]).toEqual(["issued-without-tickets", "rejected"]);
    const issued = await book(fake);
    await call(fake, "Ticketing", issued);
    fake.changeOrderStatus(issued, { to: "issued-without-tickets" });
    expect(fake.order(issued)).toMatchObject({
      status: undefined,
      unrecordedState: "issued-without-tickets",
    });
    for (const operation of ["OrderDetail", "Ticketing", "CancelOrder", "OrderPricing"] as const) {
      const answer = await call(fake, operation, issued);
      expect(answer.status, operation).toBe(501);
      expect(fakeErrorOf(answer)).toEqual({
        error: "no-fixture",
        message: `pkfare-stub: ${operation} of an order that is issued-without-tickets has no fixture to answer with: no recorded answer shows an issued order without ticket numbers; the fake invents no PKFare answer`,
      });
    }

    const rejected = await book(fake);
    fake.changeOrderStatus(rejected, { to: "rejected", afterReads: 1 });
    expect((await call(fake, "OrderDetail", rejected)).status).toBe(200);
    const answer = await call(fake, "OrderDetail", rejected);
    expect(answer.status).toBe(501);
    expect(fakeErrorOf(answer).message).toContain("RSV_FAIL or CNCL_REIMED");
    expect(fakeErrorOf(answer).message).toContain(
      "the manifest lists OrderDetail RSV_FAIL, OrderDetail CNCL_REIMED as missing",
    );
    // A later status change to a recorded scenario answers again.
    fake.changeOrderStatus(rejected, { to: "cancelled" });
    expect((await call(fake, "OrderDetail", rejected)).status).toBe(200);
  });

  it("[X-064 AC2] the end of the hold: lastTktTime shows it, and once it passes the fake does nothing by itself", async () => {
    const { fake, clock } = await startFake({ orderHoldMs: 30 * MINUTE });
    const orderNum = await book(fake);
    expect(fake.order(orderNum)?.holdEnd).toEqual(new Date(START.getTime() + 30 * MINUTE));
    const end = new Date(START.getTime() + 20 * MINUTE);
    fake.setOrderHoldEnd(orderNum, end);
    const lastTktTimes = async (): Promise<unknown[]> => {
      const pricing = await call(fake, "OrderPricing", orderNum);
      const detail = await call(fake, "OrderDetail", orderNum);
      return [
        (((pricing.body["data"] as Json)["pricingResult"] as Json)["flights"] as Json[])[0]?.["lastTktTime"],
        ((detail.body["data"] as Json)["originOrder"] as Json)["lastTktTime"],
      ];
    };
    expect(await lastTktTimes()).toEqual(["2027-02-01 08:20:00", "2027-02-01 08:20:00"]);
    clock.set(new Date(end.getTime() + MINUTE));
    // Past the hold end the order is still TO_BE_PAID and its answers are the recorded ones: no recording shows what
    // PKFare does then (PKF-044 assumed), so a test scripts it, here OrderPricing's B115 (PKF-043) and the cancel.
    expect(await lastTktTimes()).toEqual(["2027-02-01 08:20:00", "2027-02-01 08:20:00"]);
    expect(fake.order(orderNum)?.status).toBe("TO_BE_PAID");
    fake.scriptOrder(orderNum, "OrderPricing", { kind: "refusal", code: "B115" });
    expect((await call(fake, "OrderPricing", orderNum)).body["errorCode"]).toBe("B115");
    fake.changeOrderStatus(orderNum, { to: "cancelled" });
    expect(fake.order(orderNum)?.status).toBe("CNCL");
    expect(() => fake.setOrderHoldEnd(orderNum, new Date(Number.NaN))).toThrow(TypeError);
    await expect(createPkfareFake({ port: 0, orderHoldMs: 0 })).rejects.toThrow(TypeError);
  });

  it("[X-064 AC2] a recorded file picked by its scenario keeps its own status and amounts, so a test can break a money rule with recorded answers", async () => {
    const { fake, clock } = await startFake();
    fake.scriptBooking({ kind: "fixture", scenario: "order-paid-cancel" }, { times: 1 });
    const orderNum = await book(fake);
    // Order C's expected debit is its own recorded amount; Ticketing reports order A's (plan §4.10 rule 5).
    fake.scriptOrder(orderNum, "Ticketing", { kind: "fixture", scenario: "unpaid-order" }, { times: 1 });
    const ticketing = await call(fake, "Ticketing", orderNum);
    expect(ticketing.body).toEqual(
      withMembers(recorded("ticketing/unpaid-order.json").body, [[["data", "orderNum"], orderNum]]),
    );
    expect((ticketing.body["data"] as Json)["orderAmount"]).not.toEqual(
      fake.order(orderNum)?.amounts["orderAmount"],
    );
    expect(fake.order(orderNum)?.status).toBe("ISS_PRC");

    const other = await book(fake);
    fake.scriptOrder(other, "OrderDetail", { kind: "fixture", scenario: "issued" }, { times: 1 });
    const detail = await call(fake, "OrderDetail", other);
    expect(detail.body).toEqual(
      withMembers(recorded("order-detail/issued.json").body, [
        [["data", "curOrderNum"], other],
        [["data", "originOrder", "orderNum"], other],
        [
          ["data", "originOrder", "lastTktTime"],
          pkfareTime(new Date(START.getTime() + DEFAULT_ORDER_HOLD_MS)),
        ],
      ]),
    );
    expect(fake.order(other)?.status).toBe("TO_BE_PAID");

    // A slow answer: the write is applied when the request comes, the answer sent when the clock passes the delay.
    fake.scriptOrder(other, "CancelOrder", { kind: "slow", delayMs: 5_000 }, { times: 1 });
    let settled = false;
    const cancel = call(fake, "CancelOrder", other).then((answer) => {
      settled = true;
      return answer;
    });
    await vi.waitFor(() => expect(clock.pending()).toBe(1));
    expect(fake.order(other)?.status).toBe("CNCL");
    expect(settled).toBe(false);
    clock.advance(5_000);
    expect((await cancel).body).toEqual(recorded("cancel-order/success.json").body);

    // A recorded refusal picked by its scenario writes nothing: PreciseBooking's B011 books no order. A recorded success
    // scripted for an order that is no longer TO_BE_PAID neither pays nor reopens it (a write applies from TO_BE_PAID).
    const booked = fake.orders().length;
    fake.scriptBooking({ kind: "fixture", scenario: "fare-unavailable" }, { times: 1 });
    expect((await call(fake, "PreciseBooking")).body).toEqual(
      recorded("precise-booking/fare-unavailable.json").body,
    );
    expect(fake.orders()).toHaveLength(booked);
    expect(fake.orderCounts().withoutOrder.PreciseBooking).toBe(1);
    fake.scriptOrder(other, "Ticketing", { kind: "fixture", scenario: "unpaid-order" }, { times: 1 });
    expect((await call(fake, "Ticketing", other)).body).toEqual(
      withMembers(recorded("ticketing/unpaid-order.json").body, [[["data", "orderNum"], other]]),
    );
    expect(fake.order(other)).toMatchObject({ status: "CNCL", paidAt: undefined });
  });

  it("[X-064 AC2] the same calls give the same answers, orders and counters on every run", async () => {
    const run = async (): Promise<unknown> => {
      const { fake, clock } = await startFake();
      const transcript: unknown[] = [];
      const note = async (operation: OrderOperation, orderNum?: string): Promise<void> => {
        const outcome = await call(fake, operation, orderNum).then(
          (answer) => answer,
          () => "lost",
        );
        transcript.push([operation, outcome]);
      };
      await note("PreciseBooking");
      const [first] = fake.orders();
      const a = first?.orderNum ?? "";
      fake.scriptBooking({ kind: "fixture", scenario: "order-paid-cancel" }, { times: 1 });
      await note("PreciseBooking");
      const c = fake.orders()[1]?.orderNum ?? "";
      clock.advance(3 * MINUTE);
      await note("OrderPricing", a);
      fake.scriptOrder(a, "Ticketing", { kind: "refusal", code: "B022" }, { times: 1 });
      await note("Ticketing", a);
      await note("Ticketing", a);
      fake.changeOrderStatus(a, { to: "issued", afterReads: 1 });
      await note("OrderDetail", a);
      await note("OrderDetail", a);
      fake.scriptOrder(c, "CancelOrder", { kind: "drop", afterWrite: true }, { times: 1 });
      await note("CancelOrder", c);
      await note("OrderDetail", c);
      fake.changeOrderStatus(c, { to: "rejected" });
      await note("OrderDetail", c);
      transcript.push(fake.orders(), fake.orderCounts());
      transcript.push(fake.requests().map(({ durationMs: _duration, ...request }) => request));
      return transcript;
    };
    const first = await run();
    expect(await run()).toEqual(first);
  });

  it("[X-064 AC2] scripts are checked when set; clearOrderScripts and resetOrders forget them; X-058's script() keeps its four operations", async () => {
    const { fake } = await startFake();
    const orderNum = await book(fake);
    expect(() =>
      fake.scriptOrder(orderNum, "PreciseBooking" as "Ticketing", { kind: "refusal", code: "B011" }),
    ).toThrow(/scriptBooking/);
    expect(() => fake.scriptOrder("100000000000000099", "Ticketing", { kind: "drop" })).toThrow(TypeError);
    expect(() => fake.scriptOrder(orderNum, "Ticketing", { kind: "fixture", scenario: "made-up" })).toThrow(
      /its scenarios: unpaid-order, already-paid, order-paid-cancel/,
    );
    expect(() => fake.scriptOrder(orderNum, "Ticketing", { kind: "drop" }, { times: 0 })).toThrow(TypeError);
    expect(() => fake.scriptOrder(orderNum, "Ticketing", { kind: "slow", delayMs: -1 })).toThrow(TypeError);
    expect(() => fake.scriptOrder(orderNum, "Ticketing", { kind: "timeout", holdMs: 0 })).toThrow(TypeError);
    expect(() => fake.scriptBooking({ kind: "fixture", scenario: "made-up" })).toThrow(TypeError);
    expect(() => fake.scriptOrder(orderNum, "Ticketing", { kind: "made-up" } as never)).toThrow(TypeError);

    fake.scriptOrder(orderNum, "Ticketing", { kind: "refusal", code: "B022" });
    fake.changeOrderStatus(orderNum, { to: "cancelled", afterReads: 5 });
    fake.clearOrderScripts(orderNum);
    expect((await call(fake, "Ticketing", orderNum)).body["errorCode"]).toBe("0");
    // The pending status change went with the scripts: past its five reads the order is still paid, not cancelled.
    for (let read = 0; read < 6; read += 1) {
      await call(fake, "OrderDetail", orderNum);
    }
    expect(fake.order(orderNum)?.status).toBe("ISS_PRC");
    fake.scriptBooking({ kind: "refusal", code: "B011" });
    fake.clearOrderScripts();
    const second = await book(fake);

    // resetOrders empties the counters too, those of requests that named no order of the store among them.
    await call(fake, "OrderDetail", `1${"0".repeat(16)}9`);
    expect(fake.orderCounts().withoutOrder.OrderDetail).toBe(1);
    fake.resetOrders();
    expect(fake.orders()).toEqual([]);
    expect(fake.orderCounts()).toEqual({
      orders: {},
      withoutOrder: { PreciseBooking: 0, OrderPricing: 0, Ticketing: 0, OrderDetail: 0, CancelOrder: 0 },
    });
    expect((await call(fake, "OrderDetail", orderNum)).status).toBe(404);
    // Numbers are never reused, so an order of a test before the reset is never taken for a new one.
    const third = await book(fake);
    expect(BigInt(third) - BigInt(second)).toBe(1n);

    // X-058's names keep their meaning (the go note's ruling (g)).
    expect([...SERVED_OPERATIONS]).toEqual(["Shopping", "PrecisePricing", "Penalty", "AncillaryPricing"]);
    expect([...ORDER_OPERATIONS]).toEqual([
      "PreciseBooking",
      "OrderPricing",
      "Ticketing",
      "OrderDetail",
      "CancelOrder",
    ]);
    for (const operation of ORDER_OPERATIONS) {
      expect(isServedOperation(operation), operation).toBe(false);
      expect(isOrderOperation(operation), operation).toBe(true);
      expect(() => fake.script(operation as "Penalty", { kind: "drop" }), operation).toThrow(
        /serves Shopping, PrecisePricing, Penalty, AncillaryPricing only/,
      );
    }
    expect(isOrderOperation("WalletBalance")).toBe(false);
  });
});

describe("the counters (X-064 step 6)", () => {
  it("[X-064 AC3] count each order's PreciseBooking, Ticketing and CancelOrder requests, so a test can prove that no second write arrived", async () => {
    const { fake } = await startFake();
    const first = await book(fake);
    const second = await book(fake);
    await call(fake, "Ticketing", first);
    await call(fake, "Ticketing", first);
    for (let read = 0; read < 3; read += 1) {
      await call(fake, "OrderDetail", first);
    }
    await call(fake, "OrderPricing", second);
    await call(fake, "CancelOrder", second);
    await call(fake, "CancelOrder", second);
    // Neither a refused booking nor a request for an order the store does not hold counts for an order.
    fake.scriptBooking({ kind: "refusal", code: "B011" }, { times: 1 });
    await call(fake, "PreciseBooking");
    await call(fake, "CancelOrder", `1${"0".repeat(16)}9`);
    // A request refused by X-058's checks reaches no order and counts nowhere.
    await post(fake, PATHS.Ticketing, { ticketing: { orderNum: first } });
    expect(fake.orderCounts()).toEqual({
      orders: {
        [first]: { PreciseBooking: 1, OrderPricing: 0, Ticketing: 2, OrderDetail: 3, CancelOrder: 0 },
        [second]: { PreciseBooking: 1, OrderPricing: 1, Ticketing: 0, OrderDetail: 0, CancelOrder: 2 },
      },
      withoutOrder: { PreciseBooking: 1, OrderPricing: 0, Ticketing: 0, OrderDetail: 0, CancelOrder: 1 },
    });
    // X-058's request log keeps every request beside them, with no order number.
    expect(fake.requests().filter((request) => request.operation === "Ticketing")).toHaveLength(3);
    // The counters are copies: a later request does not change a snapshot.
    const snapshot = fake.orderCounts();
    await call(fake, "Ticketing", second);
    expect(snapshot.orders[second]?.Ticketing).toBe(0);
    expect(fake.orderCounts().orders[second]?.Ticketing).toBe(1);
  });
});
