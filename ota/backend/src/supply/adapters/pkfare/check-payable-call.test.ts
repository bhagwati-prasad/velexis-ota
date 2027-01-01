// The PKFare adapter's Check payable (OBE-170 steps 2 and 3; check-payable-call.ts) on a fake client and fake targets:
// OrderPricing sent once for the created order's number, then WalletBalance once and only after an OrderPricing that
// goes on; each row of the two code tables; the hold (after, equal, before, none), the amount (equal, one minor unit
// above, below, another currency) and the wallet (equal, one minor unit below, above, INVALID, two main wallets, B207,
// another code, unreadable); every failure of the client; the call log's copies (WalletBalance's request has no copy of
// its data); and that no error carries `error.supplier` or names an amount or a balance. The answers are the recorded
// OrderPricing answer (tools/pkfare-stub/fixtures/order-pricing/success.json: 65.42 USD, its hold end
// "2026-12-15 09:24:49") and X-076's documented WalletBalance answer (tools/pkfare-stub/src/documented/wallet-balance/
// main-wallet.json), read, never written; an answer changed here (another amount, currency, status, balance, hold end,
// a second wallet) is derived from one of them at run time and named so. No outside host: nothing leaves the process.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError, toErrorEnvelope } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { fakeCallContext } from "../../../../test/supply/fake-adapter";
import { APP_DIR } from "../../../config";
import type {
  CheckPayableCallResult,
  CheckPayableContext,
  CheckPayableQuery,
  NeutralOrder,
} from "../../interface";
import {
  ORDER_PRICING_CODES,
  PKFARE_ORDER_PRICING_PATH,
  PKFARE_WALLET_BALANCE_PATH,
  PkfareCheckPayableCall,
  recordedOrderPricingData,
  WALLET_BALANCE_CODES,
} from "./check-payable-call";
import {
  PkfareCallError,
  PkfareRequestRefused,
  type PkfareAnswer,
  type PkfareClient,
  type PkfareRequest,
  type PkfareTarget,
} from "./pkfare.client";
import type { PkfareTargetResolution, PkfareTargets } from "./targets";

const STUB = join(APP_DIR, "..", "..", "tools", "pkfare-stub");

type JsonObject = Record<string, unknown>;

/** The body of a recorded or documented answer (a fresh copy for each call). */
function bodyOf(path: string): { errorCode: string; data: JsonObject } {
  return (
    JSON.parse(readFileSync(join(STUB, path), "utf8")) as { body: { errorCode: string; data: JsonObject } }
  ).body;
}

const recordedPricing = () => bodyOf("fixtures/order-pricing/success.json");
const documentedWallet = () => bodyOf("src/documented/wallet-balance/main-wallet.json");

/** The recorded answer's hold end (its one flight's `lastTktTime`, GMT) and amount (OBE-165's rule). */
const HOLD_END = new Date("2026-12-15T09:24:49Z");
const AMOUNT = "65.42";

const TARGET: PkfareTarget = {
  environment: "test",
  host: "http://127.0.0.1:4950",
  supplyId: "sup_0000000000000001",
  account: { id: "sac_1", partnerId: "partner", partnerKeyCiphertext: "c2VhbGVk", walletCurrency: "USD" },
};

const signal = new AbortController().signal;
const CONTEXT: CheckPayableContext = {
  ...fakeCallContext({ operation: "checkout.complete", requestId: "req-obe-one-seven-zero", signal }),
  bookingId: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U",
};

/** The created order Check payable asks about: only its number is read. */
const ORDER = { supplierOrderRef: "100000000000000001" } as unknown as NeutralOrder;

/** The query of a completion: the expected debit of the re-priced offer and a time before the recorded hold end. */
function query(overrides: Partial<CheckPayableQuery> = {}): CheckPayableQuery {
  return {
    order: ORDER,
    expectedDebit: { amount: AMOUNT, currency: "USD" },
    askedAt: new Date("2026-12-15T09:00:00Z"),
    ...overrides,
  };
}

/** An answer of the client: PKFare's code and data, with the call's row and duration. */
function answered(body: { errorCode: string | null; data?: unknown }, id: string): PkfareAnswer {
  return { status: 200, errorCode: body.errorCode, data: body.data, durationMs: 575, supplierRequestId: id };
}

/** An OrderPricing answer derived from the recorded one: its solution's members and its flight's time replaced. */
function derivedPricing(
  solution: JsonObject = {},
  lastTktTime?: unknown,
): { errorCode: string; data: JsonObject } {
  const body = recordedPricing();
  const result = body.data["pricingResult"] as JsonObject;
  const flights = result["flights"] as JsonObject[];
  return {
    errorCode: body.errorCode,
    data: {
      ...body.data,
      pricingResult: {
        ...result,
        solution: { ...(result["solution"] as JsonObject), ...solution },
        flights: lastTktTime === undefined ? flights : flights.map((flight) => ({ ...flight, lastTktTime })),
      },
    },
  };
}

/** A WalletBalance answer derived from the documented one: its main wallet's members replaced, or its wallets. */
function derivedWallet(wallet: JsonObject = {}, wallets?: unknown): { errorCode: string; data: JsonObject } {
  const body = documentedWallet();
  const [main] = body.data["mainWallet"] as JsonObject[];
  return { errorCode: body.errorCode, data: { mainWallet: wallets ?? [{ ...main, ...wallet }] } };
}

/** The call on a fake client that answers `replies` in order (an `Error` is thrown), and fake targets. */
function harness(
  replies: ReadonlyArray<{ errorCode: string | null; data?: unknown } | Error> = [
    recordedPricing(),
    derivedWallet({ availableBalance: 65.42 }),
  ],
  target: PkfareTargetResolution | Error = { ok: true, target: TARGET },
) {
  let next = 0;
  const client = {
    call: vi.fn((_target: PkfareTarget, _request: PkfareRequest, _context: unknown) => {
      const reply = replies[next];
      next += 1;
      if (reply === undefined) {
        return Promise.reject(new Error("no further request is answered"));
      }
      return reply instanceof Error
        ? Promise.reject(reply)
        : Promise.resolve(answered(reply, `sreq_${next}`));
    }),
  };
  const targets: PkfareTargets = {
    target: vi.fn(() => (target instanceof Error ? Promise.reject(target) : Promise.resolve(target))),
  };
  return { call: new PkfareCheckPayableCall(client as unknown as PkfareClient, targets), client, targets };
}

/** The operations the fake client was asked to send, in order. */
const sentOperations = (client: ReturnType<typeof harness>["client"]): string[] =>
  client.call.mock.calls.map(([, request]) => request.operation);

describe("PKFare's Check payable: OrderPricing, then WalletBalance (OBE-170)", () => {
  it("[OBE-170 AC1] answers payable for an order priced at the expected debit, with an open hold and a balance equal to it", async () => {
    const { call, client, targets } = harness();

    const answer = await call.check(CONTEXT, query());

    expect(answer).toEqual({
      outcome: "payable",
      call: { supplierRequestId: "sreq_2", durationMs: 575 },
      orderPricing: { amount: AMOUNT, currency: "USD", holdEndsAt: HOLD_END },
    });
    expect(targets.target).toHaveBeenCalledWith({ tenantId: CONTEXT.tenantId, environment: "test" });
    // Each once, OrderPricing first, to the target, with the call's ids and the engine's signal.
    expect(client.call).toHaveBeenCalledTimes(2);
    const [pricingTarget, pricing, pricingContext] = client.call.mock.calls[0] ?? [];
    const [walletTarget, wallet, walletContext] = client.call.mock.calls[1] ?? [];
    expect(pricingTarget).toBe(TARGET);
    expect(walletTarget).toBe(TARGET);
    expect(pricing).toMatchObject({
      operation: "OrderPricing",
      path: PKFARE_ORDER_PRICING_PATH,
      body: { orderPricing: { orderNum: ORDER.supplierOrderRef } },
      recordedRequest: { orderPricing: { orderNum: ORDER.supplierOrderRef } },
    });
    expect(PKFARE_ORDER_PRICING_PATH).toBe("/json/orderPricingV6");
    // WalletBalance: an empty body (the client adds the signature), and no copy of its data for the call log.
    expect(wallet).toEqual({
      operation: "WalletBalance",
      path: PKFARE_WALLET_BALANCE_PATH,
      body: {},
      recordedRequest: {},
    });
    expect(wallet).not.toHaveProperty("recordData");
    expect(PKFARE_WALLET_BALANCE_PATH).toBe("/json/walletBalance");
    for (const context of [pricingContext, walletContext]) {
      expect(context).toEqual({
        operation: "checkout.complete",
        requestId: "req-obe-one-seven-zero",
        bookingId: CONTEXT.bookingId,
        searchId: null,
        staffId: null,
        signal,
      });
    }
  });

  it("[OBE-170 AC1] answers payable for a balance above the debit and an amount below it, with what OrderPricing priced", async () => {
    // Derived: the recorded answer one minor unit cheaper (adtTax 51.61), and the documented balance (2500.75).
    const { call, client } = harness([derivedPricing({ adtTax: 51.61 }), documentedWallet()]);
    expect(await call.check(CONTEXT, query())).toEqual({
      outcome: "payable",
      call: { supplierRequestId: "sreq_2", durationMs: 575 },
      orderPricing: { amount: "65.41", currency: "USD", holdEndsAt: HOLD_END },
    });
    expect(sentOperations(client)).toEqual(["OrderPricing", "WalletBalance"]);
  });

  it("[OBE-170 AC6] answers unknown and sends nothing for a query without the expected debit or the time asked", async () => {
    for (const missing of [
      { expectedDebit: undefined },
      { askedAt: undefined },
      { expectedDebit: { amount: "not an amount", currency: "USD" } },
    ]) {
      const { call, client, targets } = harness();
      const answer = await call.check(CONTEXT, query(missing));
      expect(answer).toMatchObject({ outcome: "unknown", call: null });
      expect(client.call).not.toHaveBeenCalled();
      expect(targets.target).not.toHaveBeenCalled();
    }
    // The query of before (the created order alone) too.
    const { call, client } = harness();
    expect(await call.check(CONTEXT, { order: ORDER })).toMatchObject({ outcome: "unknown", call: null });
    expect(client.call).not.toHaveBeenCalled();
  });

  it("[OBE-170 AC3] answers unknown without a target (424) or with a target that cannot be read (its error), nothing sent", async () => {
    const none = harness(undefined, { ok: false, reason: "no_connection" });
    expect(await none.call.check(CONTEXT, query())).toMatchObject({
      outcome: "unknown",
      error: { code: "SUPPLIER_NOT_CONFIGURED" },
      call: null,
    });
    expect(none.client.call).not.toHaveBeenCalled();
    const unreadable = harness(undefined, new AppError("SUPPLIER_UNAVAILABLE"));
    expect(await unreadable.call.check(CONTEXT, query())).toMatchObject({
      outcome: "unknown",
      error: { code: "SUPPLIER_UNAVAILABLE" },
    });
    expect(unreadable.client.call).not.toHaveBeenCalled();
  });
});

describe("OrderPricing's code table and its answer (OBE-170 step 2)", () => {
  it("[OBE-170 AC6] holds B026 and B115 as refused (PKF-043), and nothing else", () => {
    expect(ORDER_PRICING_CODES).toEqual({ B026: "refused", B115: "refused" });
    expect(Object.isFrozen(ORDER_PRICING_CODES)).toBe(true);
  });

  it.each(["B026", "B115"])(
    "[OBE-170 AC2] refuses the order for %s with 422 SUPPLIER_REJECTED and reads no balance",
    async (code) => {
      const { call, client } = harness([{ errorCode: code }]);
      expect(await call.check(CONTEXT, query())).toMatchObject({
        outcome: "refused",
        error: { code: "SUPPLIER_REJECTED", status: 422 },
        call: { supplierRequestId: "sreq_1" },
      });
      expect(sentOperations(client)).toEqual(["OrderPricing"]);
    },
  );

  it.each([
    "B103",
    "B107",
    "B109",
    "310",
    "B119",
    "B108",
    "B112",
    "B009",
    "B010",
    "B113",
    "B116",
    "S001",
    "constructor",
    null,
  ])(
    "[OBE-170 AC3] answers unknown for the code %s (no repeat, no wait) and reads no balance",
    async (code) => {
      const { call, client } = harness([{ errorCode: code }]);
      expect(await call.check(CONTEXT, query())).toMatchObject({
        outcome: "unknown",
        error: { code: "SUPPLIER_ERROR" },
        call: { supplierRequestId: "sreq_1" },
      });
      expect(sentOperations(client)).toEqual(["OrderPricing"]);
    },
  );

  it("[OBE-170 AC2] refuses an order whose hold ends at the time asked or before it, and reads no balance", async () => {
    for (const askedAt of [HOLD_END, new Date(HOLD_END.getTime() + 1000), new Date("2026-12-16T00:00:00Z")]) {
      const { call, client } = harness();
      expect(await call.check(CONTEXT, query({ askedAt }))).toMatchObject({
        outcome: "refused",
        error: { code: "SUPPLIER_REJECTED" },
      });
      expect(sentOperations(client)).toEqual(["OrderPricing"]);
    }
    // One second before the hold end, the order goes on.
    const { call } = harness();
    expect(await call.check(CONTEXT, query({ askedAt: new Date(HOLD_END.getTime() - 1000) }))).toMatchObject({
      outcome: "payable",
    });
  });

  it("[OBE-170 AC3] answers unknown for an answer whose flights name no readable hold end, and reads no balance", async () => {
    for (const lastTktTime of ["not a time", null]) {
      // Derived: the recorded answer with its flight's lastTktTime replaced.
      const { call, client } = harness([derivedPricing({}, lastTktTime)]);
      expect(await call.check(CONTEXT, query())).toMatchObject({ outcome: "unknown" });
      expect(sentOperations(client)).toEqual(["OrderPricing"]);
    }
  });

  it("[OBE-170 AC2] answers higher_amount for an amount one minor unit above the expected debit, and reads no balance", async () => {
    // Derived: the recorded answer one minor unit dearer (adtTax 51.63: 65.43).
    const { call, client } = harness([derivedPricing({ adtTax: 51.63 })]);
    expect(await call.check(CONTEXT, query())).toMatchObject({
      outcome: "higher_amount",
      error: { code: "SUPPLIER_REJECTED" },
      call: { supplierRequestId: "sreq_1" },
    });
    expect(sentOperations(client)).toEqual(["OrderPricing"]);
  });

  it("[OBE-170 AC6] goes on for an amount equal to the expected debit (the recorded 65.42 against 65.42)", async () => {
    const { call, client } = harness();
    expect(
      await call.check(CONTEXT, query({ expectedDebit: { amount: "65.42", currency: "USD" } })),
    ).toMatchObject({ outcome: "payable" });
    expect(sentOperations(client)).toEqual(["OrderPricing", "WalletBalance"]);
  });

  it("[OBE-170 AC3] answers unknown for an amount in another currency than the expected debit's, nothing converted, and reads no balance", async () => {
    // The expected debit in EUR, and a wallet in EUR that would cover it: only the currency stops it.
    const { call, client } = harness([
      recordedPricing(),
      derivedWallet({ currency: "EUR", availableBalance: 100 }),
    ]);
    expect(
      await call.check(CONTEXT, query({ expectedDebit: { amount: AMOUNT, currency: "EUR" } })),
    ).toMatchObject({
      outcome: "unknown",
    });
    expect(sentOperations(client)).toEqual(["OrderPricing"]);
  });

  it("[OBE-170 AC3] answers unknown for an answer whose amount cannot be read, and reads no balance", async () => {
    for (const solution of [{ adtFare: "thirteen" }, { currency: 840 }, { adults: -1 }]) {
      const { call, client } = harness([derivedPricing(solution)]);
      expect(await call.check(CONTEXT, query())).toMatchObject({ outcome: "unknown" });
      expect(sentOperations(client)).toEqual(["OrderPricing"]);
    }
    const { call } = harness([{ errorCode: "0", data: { pricingResult: "none" } }]);
    expect(await call.check(CONTEXT, query())).toMatchObject({ outcome: "unknown" });
  });

  it("[OBE-170 AC3] answers unknown for a call that left and failed, with the public error of the failure", async () => {
    for (const [error, code] of [
      [new PkfareCallError("timeout", "OrderPricing", null, "sreq_9"), "SUPPLIER_TIMEOUT"],
      [new PkfareCallError("http", "OrderPricing", 504, "sreq_9"), "SUPPLIER_TIMEOUT"],
      [new PkfareCallError("network", "OrderPricing", null, "sreq_9"), "SUPPLIER_UNAVAILABLE"],
      [new PkfareCallError("http", "OrderPricing", 503, "sreq_9"), "SUPPLIER_UNAVAILABLE"],
      [new PkfareCallError("redirect", "OrderPricing", 302, "sreq_9"), "SUPPLIER_ERROR"],
      [new PkfareCallError("unreadable", "OrderPricing", 200, null), "SUPPLIER_ERROR"],
    ] as const) {
      const { call, client } = harness([error]);
      const answer = await call.check(CONTEXT, query());
      expect(answer).toMatchObject({ outcome: "unknown", error: { code } });
      expect(answer.call?.supplierRequestId ?? null).toBe(error.supplierRequestId);
      expect(sentOperations(client)).toEqual(["OrderPricing"]);
    }
  });

  it("[OBE-170 AC3] answers unknown (424) for the client's refusal before sending for the host or the key, and throws a defect", async () => {
    for (const reason of ["bad_host", "no_legacy_key", "key_unreadable"] as const) {
      const { call } = harness([new PkfareRequestRefused(reason)]);
      expect(await call.check(CONTEXT, query())).toMatchObject({
        outcome: "unknown",
        error: { code: "SUPPLIER_NOT_CONFIGURED" },
        call: null,
      });
    }
    for (const reason of ["unknown_operation", "bad_path"] as const) {
      const { call } = harness([new PkfareRequestRefused(reason)]);
      await expect(call.check(CONTEXT, query())).rejects.toBeInstanceOf(PkfareRequestRefused);
    }
    const { call } = harness([new TypeError("a defect")]);
    await expect(call.check(CONTEXT, query())).rejects.toThrow("a defect");
  });

  it("[OBE-170 AC4] keeps in the call log's copy of the answer the order number, the debit's members and the flights' lastTktTime only", async () => {
    const data = recordedPricing().data;
    const result = data["pricingResult"] as JsonObject;
    const solution = result["solution"] as JsonObject;
    expect(recordedOrderPricingData(data)).toEqual({
      orderNum: (data["orderResult"] as JsonObject)["orderNum"],
      solution: {
        currency: "USD",
        adults: 1,
        children: 0,
        infants: 0,
        adtFare: solution["adtFare"],
        adtTax: solution["adtTax"],
        chdFare: 0,
        chdTax: 0,
        infFare: 0,
        infTax: 0,
        tktFee: 0,
        platformServiceFee: 0,
        merchantFee: 0,
      },
      flights: [{ lastTktTime: "2026-12-15 09:24:49" }],
    });
    // No pnr, no segment, no journey.
    expect(JSON.stringify(recordedOrderPricingData(data))).not.toMatch(/pnr|segment|journey|flightId/i);
    expect(recordedOrderPricingData(undefined)).toEqual({});
    // The request copies it.
    const { call, client } = harness();
    await call.check(CONTEXT, query());
    expect(client.call.mock.calls[0]?.[1].recordData).toBe(recordedOrderPricingData);
  });
});

describe("WalletBalance's code table and its answer (OBE-170 step 3)", () => {
  it("[OBE-170 AC6] holds B207 as unknown (PKF-127: the sandbox paid while answering it), and nothing else", () => {
    expect(WALLET_BALANCE_CODES).toEqual({ B207: "unknown" });
    expect(Object.isFrozen(WALLET_BALANCE_CODES)).toBe(true);
  });

  it("[OBE-170 AC3] answers unknown for the recorded B207 and for any other code, once each", async () => {
    const recordedB207 = bodyOf("fixtures/wallet-balance/wallet-not-activated.json");
    for (const reply of [recordedB207, { errorCode: "B999" }, { errorCode: "S001" }, { errorCode: null }]) {
      const { call, client } = harness([recordedPricing(), reply]);
      expect(await call.check(CONTEXT, query())).toMatchObject({
        outcome: "unknown",
        error: { code: "SUPPLIER_ERROR" },
        call: { supplierRequestId: "sreq_2" },
      });
      expect(sentOperations(client)).toEqual(["OrderPricing", "WalletBalance"]);
    }
  });

  it("[OBE-170 AC2] answers balance_short for a balance one minor unit below the expected debit", async () => {
    const { call, client } = harness([recordedPricing(), derivedWallet({ availableBalance: 65.41 })]);
    expect(await call.check(CONTEXT, query())).toMatchObject({
      outcome: "balance_short",
      error: { code: "SUPPLIER_REJECTED" },
      call: { supplierRequestId: "sreq_2" },
    });
    expect(sentOperations(client)).toEqual(["OrderPricing", "WalletBalance"]);
  });

  it("[OBE-170 AC6] compares the balance with the expected debit, not with the lower amount OrderPricing priced", async () => {
    // Derived: priced one minor unit below the debit (65.41), with a balance of 65.41: still short of the debit.
    const { call } = harness([derivedPricing({ adtTax: 51.61 }), derivedWallet({ availableBalance: 65.41 })]);
    expect(await call.check(CONTEXT, query())).toMatchObject({ outcome: "balance_short" });
  });

  it("[OBE-170 AC6] compares the balance exactly as read, with no cap on its decimals", async () => {
    const { call } = harness([recordedPricing(), derivedWallet({ availableBalance: "65.419999" })]);
    expect(await call.check(CONTEXT, query())).toMatchObject({ outcome: "balance_short" });
    const covering = harness([recordedPricing(), derivedWallet({ availableBalance: "65.420001" })]);
    expect(await covering.call.check(CONTEXT, query())).toMatchObject({ outcome: "payable" });
  });

  it.each(["INVALID", "FROZEN", "valid "])(
    "[OBE-170 AC2] answers balance_short for a wallet whose status is %s",
    async (accountStatus) => {
      const { call } = harness([recordedPricing(), derivedWallet({ accountStatus })]);
      expect(await call.check(CONTEXT, query())).toMatchObject({
        outcome: "balance_short",
        error: { code: "SUPPLIER_REJECTED" },
      });
    },
  );

  it("[OBE-170 AC6] reads the status VALID without case", async () => {
    const { call } = harness([recordedPricing(), derivedWallet({ accountStatus: "valid" })]);
    expect(await call.check(CONTEXT, query())).toMatchObject({ outcome: "payable" });
  });

  it("[OBE-170 AC3] answers unknown for two main wallets, none, or a wallet it cannot read", async () => {
    const [main] = documentedWallet().data["mainWallet"] as JsonObject[];
    for (const reply of [
      derivedWallet({}, [main, main]),
      derivedWallet({}, []),
      derivedWallet({}, "none"),
      derivedWallet({ accountStatus: undefined }),
      derivedWallet({ currency: "EUR" }),
      derivedWallet({ availableBalance: "a lot" }),
      derivedWallet({ availableBalance: -1 }),
      derivedWallet({ availableBalance: undefined }),
      { errorCode: "0", data: undefined },
    ]) {
      const { call } = harness([recordedPricing(), reply]);
      expect(await call.check(CONTEXT, query())).toMatchObject({ outcome: "unknown" });
    }
  });

  it("[OBE-170 AC3] answers unknown for a WalletBalance call that left and failed, after one OrderPricing", async () => {
    const { call, client } = harness([
      recordedPricing(),
      new PkfareCallError("timeout", "WalletBalance", null, "sreq_2"),
    ]);
    expect(await call.check(CONTEXT, query())).toMatchObject({
      outcome: "unknown",
      error: { code: "SUPPLIER_TIMEOUT" },
      call: { supplierRequestId: "sreq_2" },
    });
    expect(sentOperations(client)).toEqual(["OrderPricing", "WalletBalance"]);
  });
});

describe("no balance, amount or supplier issue in an answer of Check payable (OBE-170 AC4; OBE-188's rule)", () => {
  it("[OBE-170 AC4] answers every outcome with an error that names no amount or balance and carries no supplier issue", async () => {
    // Distinctive balances: one that covers (7319.46) and one that is short (65.41).
    const cases: Array<ReadonlyArray<{ errorCode: string | null; data?: unknown } | Error>> = [
      [{ errorCode: "B026" }],
      [derivedPricing({ adtTax: 51.63 })],
      [recordedPricing(), derivedWallet({ availableBalance: 65.41 })],
      [recordedPricing(), derivedWallet({ accountStatus: "INVALID", availableBalance: 7319.46 })],
      [recordedPricing(), { errorCode: "B207" }],
      [{ errorCode: "B112" }],
      [new PkfareCallError("timeout", "OrderPricing", null, null)],
      [recordedPricing(), derivedWallet({ availableBalance: 7319.46 })],
    ];
    const outcomes: string[] = [];
    for (const replies of cases) {
      const { call } = harness(replies);
      const answer: CheckPayableCallResult = await call.check(CONTEXT, query());
      outcomes.push(answer.outcome);
      const text = JSON.stringify(answer);
      for (const secret of ["7319.46", "731946", "65.41", "6541"]) {
        expect(text, answer.outcome).not.toContain(secret);
      }
      if (answer.outcome === "payable") {
        continue;
      }
      expect(answer.error.supplier, answer.outcome).toBeUndefined();
      expect(answer.error.message).not.toMatch(/\d|wallet|balance|pkfare/i);
      for (const exposeSupplier of [true, false]) {
        const { body } = toErrorEnvelope(answer.error, "req-obe-one-seven-zero", { exposeSupplier });
        expect(body.error).not.toHaveProperty("supplier");
        expect(JSON.stringify(body)).not.toMatch(/7319|6541|65\.41/);
      }
    }
    expect(outcomes).toEqual([
      "refused",
      "higher_amount",
      "balance_short",
      "balance_short",
      "unknown",
      "unknown",
      "unknown",
      "payable",
    ]);
  });
});
