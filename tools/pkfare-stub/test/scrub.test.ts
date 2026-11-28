// The allow-list scrubber (X-056): a field the operation's list names keeps its value, every other field gets its
// fixed synthetic value, and no list names a traveller's name, contact, document, birthday, card data or a
// credential (the lead's ruling G12). The answers below are made up in the shape of PKFare's pages.
import { describe, expect, it } from "vitest";
import { OPERATION_NAMES } from "../src/record";
import {
  ALLOW_LISTS,
  compileAllowList,
  isAllowed,
  parsePattern,
  SCRUBBED_STRING,
  scrubAnswer,
  syntheticValueOf,
  treeMatches,
} from "../src/scrub";

/** Freezes `value` and everything in it, so a scrubber that writes into its input throws instead of passing. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * An OrderDetail V14 answer of an issued order, with every kind of personal data an order holds. Frozen: every test
 * shares it, so one that scrubbed it in place would hide the change from the next.
 */
const ORDER_DETAIL = deepFreeze({
  errorCode: "0",
  errorMsg: "ok",
  data: {
    curOrderNum: "made-up-order-1",
    originOrder: {
      orderStatus: "ISSED",
      orderNum: "made-up-order-1",
      pnr: "MADEUP",
      airPnr: "AKMADE",
      platingCarrier: "AK",
      payGate: "PREPAY",
      paySerialNum: "made-up-payment-serial",
      paidTime: "2027-01-02 09:30:00",
      contactName: "ALEX HARRISON",
      contactMobile: "7700900123",
      contactTel: "44",
      contactEmail: "bookings@example.com",
      passengers: [
        {
          firstName: "ALEX",
          lastName: "HARRISON",
          psgType: "ADT",
          nationality: "PH",
          sex: "M",
          birthday: "1983-01-11",
          cardType: "P",
          cardNum: "X10000001",
          cardExpiredDate: "2033-01-02",
          ticketNum: "000-0000000001",
          passengerIndex: 1,
          seats: [{ airline: "AK", flightNum: "AK880", seatNum: "12A" }],
        },
      ],
      journeys: [
        {
          journeyTime: 125,
          segments: [
            {
              airline: "AK",
              flightNum: "AK880",
              departure: "KUL",
              arrival: "BKK",
              departureDate: "2027-03-01",
            },
          ],
        },
      ],
      pnrList: [
        {
          segmentNo: 1,
          departure: "KUL",
          arrival: "BKK",
          pnr: "MADEUP",
          airPnr: "AKMADE",
          ticketNums: [{ ticketNum: "000-0000000001", passengerIndex: 1 }],
        },
      ],
      checkInInfos: [
        {
          firstName: "ALEX",
          lastName: "HARRISON",
          mailAccount: "made-up-mailbox@example.com",
          mailPassword: "made-up-mailbox-passcode",
          airline: "AK",
          airlineWebsite: "https://www.example.com/check-in",
        },
      ],
    },
  },
});

describe("scrubAnswer keeps the allow-list and nothing else", () => {
  it("replaces a field the allow-list does not name, at the top, nested and inside a kept object [X-056 AC2]", () => {
    const answer = {
      errorCode: "0",
      errorMsg: "ok",
      newTopLevelField: "a value of a newer version",
      data: {
        searchKey: "made-up-search-key",
        unknownCount: 3,
        segments: [{ segmentId: "S1", airline: "AK", newFlag: true, newObject: { text: "x", n: 1 } }],
      },
    };
    const { value, kept, scrubbed } = scrubAnswer("Shopping", answer);
    expect(value).toEqual({
      errorCode: "0",
      errorMsg: "ok",
      newTopLevelField: SCRUBBED_STRING,
      data: {
        searchKey: "made-up-search-key",
        unknownCount: 0,
        segments: [
          { segmentId: "S1", airline: "AK", newFlag: false, newObject: { text: SCRUBBED_STRING, n: 0 } },
        ],
      },
    });
    expect({ kept, scrubbed }).toEqual({ kept: 5, scrubbed: 5 });
  });

  it("scrubs every name, contact, birthday, document, ticket, record locator and mailbox of an order", () => {
    const { value } = scrubAnswer("OrderDetail", ORDER_DETAIL);
    const order = (value as typeof ORDER_DETAIL).data.originOrder;
    const passenger = order.passengers[0];
    expect(passenger).toEqual({
      firstName: SCRUBBED_STRING,
      lastName: SCRUBBED_STRING,
      psgType: "ADT",
      nationality: SCRUBBED_STRING,
      sex: SCRUBBED_STRING,
      birthday: SCRUBBED_STRING,
      cardType: "P",
      cardNum: SCRUBBED_STRING,
      cardExpiredDate: SCRUBBED_STRING,
      ticketNum: SCRUBBED_STRING,
      passengerIndex: 1,
      seats: [{ airline: "AK", flightNum: "AK880", seatNum: "12A" }],
    });
    for (const field of [
      "pnr",
      "airPnr",
      "paySerialNum",
      "contactName",
      "contactMobile",
      "contactTel",
      "contactEmail",
    ]) {
      expect(order[field as keyof typeof order], field).toBe(SCRUBBED_STRING);
    }
    expect(order.pnrList[0]).toEqual({
      segmentNo: 1,
      departure: "KUL",
      arrival: "BKK",
      pnr: SCRUBBED_STRING,
      airPnr: SCRUBBED_STRING,
      ticketNums: [{ ticketNum: SCRUBBED_STRING, passengerIndex: 1 }],
    });
    expect(order.checkInInfos[0]).toEqual({
      firstName: SCRUBBED_STRING,
      lastName: SCRUBBED_STRING,
      mailAccount: SCRUBBED_STRING,
      mailPassword: SCRUBBED_STRING,
      airline: "AK",
      airlineWebsite: "https://www.example.com/check-in",
    });
    // What the fake and the tests need stays.
    expect([order.orderStatus, order.orderNum, order.platingCarrier, order.paidTime]).toEqual([
      "ISSED",
      "made-up-order-1",
      "AK",
      "2027-01-02 09:30:00",
    ]);
    expect(order.journeys).toEqual(ORDER_DETAIL.data.originOrder.journeys);
    const text = JSON.stringify(value);
    for (const personal of [
      "HARRISON",
      "1983-01-11",
      "X10000001",
      "0000000001",
      "MADEUP",
      "made-up-mailbox",
    ]) {
      expect(text).not.toContain(personal);
    }
  });

  it("gives each type its fixed synthetic value and leaves an empty string and null as they are", () => {
    expect(syntheticValueOf("anything")).toBe(SCRUBBED_STRING);
    expect(syntheticValueOf("")).toBe("");
    expect(syntheticValueOf(1234.5)).toBe(0);
    expect(syntheticValueOf(true)).toBe(false);
    expect(syntheticValueOf(null)).toBeNull();
    const { value } = scrubAnswer("Ticketing", {
      errorCode: "0",
      data: { email: "", note: null, orderNum: "1" },
    });
    expect(value).toEqual({ errorCode: "0", data: { email: "", note: null, orderNum: "1" } });
  });

  it("matches any key where a list has * and keeps the keys, the order and the array lengths", () => {
    const answer = {
      data: {
        solution: {
          journeys: { journey_0: ["F1", "F2"], journey_1: ["F3"] },
          baggageMap: { ADT: [{ baggageAmount: "1PC" }], CHD: [{ baggageAmount: "0PC" }] },
          baggages: { "1": { baggage: "20KG", carryOn: "7KG" } },
          multiTags: { CONTENT_SOURCE: [{ tagCode: "GDS", tagName: "made-up tag" }] },
        },
      },
    };
    const { value, scrubbed } = scrubAnswer("PrecisePricing", answer);
    expect(value).toEqual(answer);
    expect(scrubbed).toBe(0);
    expect(Object.keys((value as typeof answer).data.solution)).toEqual(Object.keys(answer.data.solution));
  });

  it("is deterministic and leaves its input as it was", () => {
    const before = JSON.stringify(ORDER_DETAIL);
    expect(scrubAnswer("OrderDetail", ORDER_DETAIL)).toEqual(scrubAnswer("OrderDetail", ORDER_DETAIL));
    expect(JSON.stringify(ORDER_DETAIL)).toBe(before);
    // Still the recorded values, after every test of this file scrubbed the same object.
    expect(ORDER_DETAIL.data.originOrder.passengers[0]?.lastName).toBe("HARRISON");
    expect(ORDER_DETAIL.data.originOrder.pnr).toBe("MADEUP");
  });

  it("keeps a key named __proto__ as a plain key", () => {
    const answer = JSON.parse('{"errorCode":"0","__proto__":{"polluted":"yes"}}') as unknown;
    const { value } = scrubAnswer("CancelOrder", answer);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(JSON.stringify(value)).toBe('{"errorCode":"0","__proto__":{"polluted":"scrubbed"}}');
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("the allow-lists", () => {
  it("has one list for each operation of the recorder's table", () => {
    expect(Object.keys(ALLOW_LISTS).sort()).toEqual([...OPERATION_NAMES].sort());
    for (const name of OPERATION_NAMES) {
      expect(ALLOW_LISTS[name], name).toContain("errorCode");
      for (const entry of ALLOW_LISTS[name]) {
        expect(() => parsePattern(entry), entry).not.toThrow();
      }
    }
  });

  it("names no traveller's name, contact, document, birthday, ticket, record locator, card data or credential", () => {
    const never = new Set(
      [
        "firstName",
        "lastName",
        "name",
        "contactName",
        "contactMobile",
        "contactTel",
        "contactEmail",
        "email",
        "mobile",
        "telNum",
        "mailAccount",
        "mailPassword",
        "birthday",
        "nationality",
        "sex",
        "cardNum",
        "cardExpiredDate",
        "ticketNum",
        "pnr",
        "airPnr",
        "PNR",
        "paySerialNum",
        "buyerCode",
        "partnerId",
        "sign",
        "authentication",
        "Authentication",
        "secret",
        "keyId",
      ].map((key) => key.toLowerCase()),
    );
    for (const name of OPERATION_NAMES) {
      for (const entry of ALLOW_LISTS[name]) {
        for (const token of parsePattern(entry)) {
          expect(never.has(token.toLowerCase()), `${name}: ${entry}`).toBe(false);
        }
      }
    }
  });

  it("isAllowed follows the paths of the default versions", () => {
    expect(isAllowed("Shopping", ["data", "solutions", "[]", "adtFare"])).toBe(true);
    expect(isAllowed("Shopping", ["data", "solutions", "[]", "journeys", "journey_7", "[]"])).toBe(true);
    expect(isAllowed("Shopping", ["data", "solutions", "[]"])).toBe(false);
    expect(isAllowed("Shopping", ["data", "solutions", "adtFare"])).toBe(false);
    expect(isAllowed("OrderDetail", ["data", "refundOrderList", "[]", "orderStatus"])).toBe(true);
    expect(isAllowed("OrderDetail", ["data", "originOrder", "passengers", "[]", "lastName"])).toBe(false);
    expect(isAllowed("WalletBalance", ["data", "mainWallet", "[]", "availableBalance"])).toBe(true);
    expect(isAllowed("WalletBalance", ["data", "mainWallet", "[]", "buyerCode"])).toBe(false);
    expect(isAllowed("ModifyOrderStatus", ["data"])).toBe(false);
  });

  it("parsePattern reads keys, [] and *, and refuses what it cannot read", () => {
    expect(parsePattern("data[].ancillary.journeys[].airline")).toEqual([
      "data",
      "[]",
      "ancillary",
      "journeys",
      "[]",
      "airline",
    ]);
    expect(parsePattern("a.*[][]")).toEqual(["a", "*", "[]", "[]"]);
    for (const bad of ["", "a..b", "a[", "[]", "a[]b"]) {
      expect(() => parsePattern(bad), bad).toThrow(TypeError);
    }
    const tree = compileAllowList(["a.*.b", "a.c"]);
    expect(treeMatches(tree, ["a", "x", "b"])).toBe(true);
    expect(treeMatches(tree, ["a", "c"])).toBe(true);
    expect(treeMatches(tree, ["a", "x"])).toBe(false);
  });
});
