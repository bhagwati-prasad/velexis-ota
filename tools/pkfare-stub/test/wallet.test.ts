// The wallet of the PKFare fake (X-076): a balance in a currency that a test sets; WalletBalance, which answers the
// documented answer of src/documented/ filled with that balance, or the recorded B207 while no balance is set; the
// debit of an accepted Ticketing, the answer's payAmount, once per order; the documented refusal B022 of a short
// balance, with the order unpaid and the balance unchanged; and the counts of WalletBalance's reads, the debits and the
// refusals. Every answer is assumed correct by the owner's word of 2026-12-30 ("Implement the wallet apis and assume
// them to be correct for now. I'd recheck them after I move on to product."). Each test starts its own fake on a free
// port of 127.0.0.1 with a ManualClock, signs every request with the fake's synthetic partner id and key (one with a
// wrong sign), and reads the committed files it expects straight from the package's folders.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManualClock } from "../src/clock";
import { DOCUMENTED_DIR, DocumentedSetError, loadDocumentedSet } from "../src/documented";
import {
  createPkfareFake,
  TIMEOUT_HOLD_MS,
  type FakeErrorBody,
  type PkfareFake,
  type PkfareFakeOptions,
} from "../src/fake";
import { loadFixtureSet, type FixtureSet } from "../src/fixture-set";
import { FIXTURE_DIR, type PkfareOperation } from "../src/record";
import { fakeAuthentication } from "../src/sign-check";
import { WALLET_DECIMALS } from "../src/wallet";

type Json = Record<string, unknown>;

interface PackageFile {
  readonly fixture: { readonly path: string; readonly scenario: string; readonly source: string };
  readonly status: number;
  readonly body: Json;
}

/** A committed recorded fixture, read straight from its file. */
const recorded = (file: string): PackageFile =>
  JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8")) as PackageFile;

const START = new Date("2027-02-01T08:00:00.000Z");
const MINUTE = 60_000;
const WALLET_PATH = "/json/walletBalance";
const BOOKING_PATH = "/json/preciseBooking_V8";
const TICKETING_PATH = "/json/ticketing";
/** The documented B022 (src/documented/ticketing/balance-not-enough.json), written from `Ticketing.md:64`. */
const DOCUMENTED_B022 = { errorCode: "B022", errorMsg: "Ticketing failed" };

const fakes: PkfareFake[] = [];
const copies: string[] = [];

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
  for (const dir of copies.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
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

const answerOf = async (response: Response): Promise<Answer> => ({
  status: response.status,
  body: (await response.json()) as Json,
});

const walletBalance = async (fake: PkfareFake): Promise<Answer> =>
  answerOf(await post(fake, WALLET_PATH, signed()));

const ticketing = (fake: PkfareFake, orderNum: string): Promise<Response> =>
  post(fake, TICKETING_PATH, signed({ ticketing: { orderNum } }));

/** Books an order with the fake's PreciseBooking (its default answer, or the recorded `scenario`). */
async function book(fake: PkfareFake, scenario?: string): Promise<string> {
  if (scenario !== undefined) {
    fake.scriptBooking({ kind: "fixture", scenario }, { times: 1 });
  }
  const answer = await answerOf(
    await post(fake, BOOKING_PATH, signed({ booking: { passengers: [], solution: {}, contact: {} } })),
  );
  expect(answer.body["errorCode"]).toBe("0");
  return (answer.body["data"] as Json)["orderNum"] as string;
}

/** The fake's own error of an answer: never a PKFare answer, so no errorCode. */
function fakeErrorOf(answer: Answer): FakeErrorBody["pkfareStub"] {
  expect(answer.body).not.toHaveProperty("errorCode");
  return (answer.body as unknown as FakeErrorBody).pkfareStub;
}

/** WalletBalance's answer for a wallet in USD of `available`: the documented members, filled (the expected text). */
const balanceAnswer = (available: number): Json => ({
  errorCode: "0",
  errorMsg: "ok",
  data: {
    mainWallet: [
      {
        buyerCode: "scrubbed",
        currency: "USD",
        accountStatus: "VALID",
        availableBalance: available,
        withdrawableBalance: available,
        cashBalance: available,
        creditBalance: 0,
        temporaryCreditBalance: 0,
        depositBalance: 0,
      },
    ],
  },
});

/**
 * The recorded set with the body of the recorded `file` changed by `change` (on a copy): an answer derived at run time
 * and named as derived by each test that uses it, never written under fixtures/ or src/documented/ (the owner's
 * "(a) Yes, derived and named (Recommended)" of 2026-12-25), served through `createPkfareFake({ fixtures })`.
 */
function derivedSet(file: string, change: (body: Json) => void): FixtureSet {
  const base = loadFixtureSet();
  expect(base.fixtures.some((fixture) => fixture.file === file)).toBe(true);
  const all = Object.freeze(
    base.fixtures.map((fixture) => {
      if (fixture.file !== file) {
        return fixture;
      }
      const body = structuredClone(fixture.body) as Json;
      change(body);
      return Object.freeze({ ...fixture, body });
    }),
  );
  const fixturesOf = (operation: PkfareOperation): typeof all =>
    all.filter((fixture) => fixture.operation === operation);
  return Object.freeze({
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
    fixturesOf,
    defaultOf: (operation: PkfareOperation) => {
      const own = fixturesOf(operation);
      return own.find((fixture) => fixture.entry === operation) ?? (own.length === 1 ? own[0] : undefined);
    },
  });
}

const lost = (pending: Promise<Response>): Promise<string> =>
  pending.then(
    () => "answered",
    () => "lost",
  );

describe("WalletBalance and the wallet's balance (X-076 steps 3, 5 and 6)", () => {
  it("[X-076 AC1] with a wallet set, WalletBalance answers the documented answer filled with the wallet's currency and balance", async () => {
    const { fake } = await startFake();
    fake.setWallet({ currency: "USD", available: "120.50" });
    expect(fake.wallet()).toEqual({ currency: "USD", available: "120.50" });
    const answer = await walletBalance(fake);
    expect(answer).toEqual({ status: 200, body: balanceAnswer(120.5) });
    expect(fake.requests().at(-1)).toMatchObject({
      operation: "WalletBalance",
      outcome: "documented",
      scenario: "main-wallet",
      errorCode: "0",
      status: 200,
    });
    // The balance a test replaces, never the documented file's own 2500.75; the file itself stays as it is.
    fake.setWallet({ currency: "USD", available: "7" });
    expect(fake.wallet()).toEqual({ currency: "USD", available: "7.00" });
    expect((await walletBalance(fake)).body).toEqual(balanceAnswer(7));
    expect(fake.walletCounts()).toEqual({ reads: 2, debits: 0, refusals: 0 });
    // The option sets the wallet from the start.
    const { fake: other } = await startFake({ wallet: { currency: "USD", available: "0.05" } });
    expect(other.wallet()).toEqual({ currency: "USD", available: "0.05" });
    expect((await walletBalance(other)).body).toEqual(balanceAnswer(0.05));
  });

  it("[X-076 AC1] with no wallet set, WalletBalance answers the recorded B207 byte for byte; clearWallet and resetWallet forget the balance", async () => {
    const { fake } = await startFake();
    expect(fake.wallet()).toBeUndefined();
    const response = await post(fake, WALLET_PATH, signed());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(
      JSON.stringify(recorded("wallet-balance/wallet-not-activated.json").body),
    );
    expect(fake.requests().at(-1)).toMatchObject({
      operation: "WalletBalance",
      outcome: "fixture",
      scenario: "wallet-not-activated",
      errorCode: "B207",
      status: 200,
    });
    fake.setWallet({ currency: "USD", available: "120.50" });
    expect((await walletBalance(fake)).body).toEqual(balanceAnswer(120.5));
    fake.clearWallet();
    expect(fake.wallet()).toBeUndefined();
    expect((await walletBalance(fake)).body).toEqual(
      recorded("wallet-balance/wallet-not-activated.json").body,
    );
    expect(fake.walletCounts()).toEqual({ reads: 3, debits: 0, refusals: 0 });
    // resetWallet forgets the balance, WalletBalance's script and the counts.
    fake.setWallet({ currency: "USD", available: "120.50" });
    fake.scriptWallet({ kind: "drop" });
    fake.resetWallet();
    expect(fake.wallet()).toBeUndefined();
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 0, refusals: 0 });
    expect((await walletBalance(fake)).body).toEqual(
      recorded("wallet-balance/wallet-not-activated.json").body,
    );
    expect(fake.walletCounts()).toEqual({ reads: 1, debits: 0, refusals: 0 });
  });

  it("[X-076 AC1] every WalletBalance request passes X-058's checks: a wrong sign gets 401, a GET 405, and reads counts only the signed POSTs", async () => {
    const { fake } = await startFake({ wallet: { currency: "USD", available: "120.50" } });
    const wrongSign = await answerOf(
      await post(fake, WALLET_PATH, { authentication: { ...fakeAuthentication(), sign: "not-the-sign" } }),
    );
    expect(wrongSign.status).toBe(401);
    expect(fakeErrorOf(wrongSign).error).toBe("signature-refused");
    const unsigned = await answerOf(await post(fake, WALLET_PATH, {}));
    expect(unsigned.status).toBe(401);
    const get = await fetch(`${fake.url}${WALLET_PATH}`);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    expect(fakeErrorOf(await answerOf(get)).error).toBe("method-not-allowed");
    expect((await post(fake, WALLET_PATH, "[1]")).status).toBe(400);
    expect(fake.walletCounts().reads).toBe(0);
    expect((await walletBalance(fake)).status).toBe(200);
    expect((await walletBalance(fake)).status).toBe(200);
    expect(fake.walletCounts()).toEqual({ reads: 2, debits: 0, refusals: 0 });
    expect(fake.requests().map((request) => [request.operation, request.outcome, request.status])).toEqual([
      ["WalletBalance", "fake-error", 401],
      ["WalletBalance", "fake-error", 401],
      ["WalletBalance", "fake-error", 405],
      ["WalletBalance", "fake-error", 400],
      ["WalletBalance", "documented", 200],
      ["WalletBalance", "documented", 200],
    ]);
  });

  it("[X-076 AC1] WalletBalance's scripts play as X-058's on the fake's clock: the recorded B207 by code, a slow answer, a time-out and a drop, each read counted", async () => {
    const { fake, clock } = await startFake({ wallet: { currency: "USD", available: "120.50" } });
    const b207 = recorded("wallet-balance/wallet-not-activated.json").body;
    fake.scriptWallet({ kind: "refusal", code: "B207" }, { times: 1 });
    expect(await walletBalance(fake)).toEqual({ status: 200, body: b207 });
    fake.scriptWallet({ kind: "fixture", scenario: "wallet-not-activated" }, { times: 1 });
    expect((await walletBalance(fake)).body).toEqual(b207);
    fake.scriptWallet({ kind: "refusal", code: "B002" }, { times: 1 });
    expect((await walletBalance(fake)).body).toEqual({
      errorCode: "B002",
      errorMsg: "pkfare-stub: refusal B002 scripted by the test",
    });
    // A slow answer: the wallet's answer, held on the fake's clock.
    fake.scriptWallet({ kind: "slow", delayMs: 5_000 }, { times: 1 });
    let settled = false;
    const slow = post(fake, WALLET_PATH, signed()).then((response) => {
      settled = true;
      return response;
    });
    await vi.waitFor(() => expect(clock.pending()).toBe(1));
    clock.advance(4_999);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    clock.advance(1);
    expect((await answerOf(await slow)).body).toEqual(balanceAnswer(120.5));
    // A time-out holds the connection, then drops it; a drop answers nothing.
    fake.scriptWallet({ kind: "timeout" }, { times: 1 });
    const held = lost(post(fake, WALLET_PATH, signed()));
    await vi.waitFor(() => expect(clock.pending()).toBe(1));
    clock.advance(TIMEOUT_HOLD_MS);
    expect(await held).toBe("lost");
    fake.scriptWallet({ kind: "drop" }, { times: 1 });
    await expect(post(fake, WALLET_PATH, signed())).rejects.toThrow(TypeError);
    // The scripts are used up: the wallet's answer again.
    expect((await walletBalance(fake)).body).toEqual(balanceAnswer(120.5));
    await vi.waitFor(() => expect(fake.requests().at(-2)?.durationMs).toBeDefined());
    expect(fake.requests().map((request) => [request.outcome, request.scenario, request.errorCode])).toEqual([
      ["refusal", "wallet-not-activated", "B207"],
      ["fixture", "wallet-not-activated", "B207"],
      ["refusal", undefined, "B002"],
      ["documented", "main-wallet", "0"],
      ["timeout", undefined, undefined],
      ["drop", undefined, undefined],
      ["documented", "main-wallet", "0"],
    ]);
    expect(fake.walletCounts()).toEqual({ reads: 7, debits: 0, refusals: 0 });
    // A script the fake cannot play is refused when set.
    expect(() => fake.scriptWallet({ kind: "fixture", scenario: "made-up" })).toThrow(TypeError);
    expect(() => fake.scriptWallet({ kind: "refusal", code: "0" })).toThrow(TypeError);
    expect(() => fake.scriptWallet({ kind: "slow", delayMs: -1 })).toThrow(TypeError);
    expect(() => fake.scriptWallet({ kind: "drop" }, { times: 0 })).toThrow(TypeError);
  });

  it("[X-076 AC1] the 404 names WalletBalance's path among those served, and ModifyOrderStatus keeps its 501, naming X-064 and WalletBalance (X-076)", async () => {
    const { fake } = await startFake();
    const unknown = await answerOf(await post(fake, "/json/made-up", signed()));
    expect(unknown.status).toBe(404);
    expect(fakeErrorOf(unknown).message).toContain("WalletBalance at /json/walletBalance");
    const modify = await answerOf(await post(fake, "/json/buyer/fake/modifyOrder", signed()));
    expect(modify.status).toBe(501);
    const error = fakeErrorOf(modify);
    expect(error.error).toBe("not-served");
    expect(error.message).toContain("ModifyOrderStatus (/json/buyer/fake/modifyOrder)");
    expect(error.message).toContain("X-064");
    expect(error.message).toContain("WalletBalance (X-076)");
    expect(error.message).toContain("PKF-104");
  });

  it("[X-076 AC9] setWallet takes a currency of three capital letters and a decimal text of at most two decimals; anything else is a TypeError", async () => {
    expect(WALLET_DECIMALS).toBe(2);
    const { fake } = await startFake();
    fake.setWallet({ currency: "USD", available: "120.50" });
    // The last: more minor units than a JavaScript number keeps exactly (Number.MAX_SAFE_INTEGER).
    for (const available of [
      "120.505",
      "1e3",
      "-1",
      "abc",
      "",
      "1.",
      ".5",
      " 1",
      "1,00",
      "0x10",
      "100000000000000",
    ]) {
      expect(() => fake.setWallet({ currency: "USD", available }), available).toThrow(TypeError);
    }
    expect(() => fake.setWallet({ currency: "USD", available: 120.5 as unknown as string })).toThrow(
      TypeError,
    );
    for (const currency of ["usd", "US", "USDX", ""]) {
      expect(() => fake.setWallet({ currency, available: "1" }), currency).toThrow(TypeError);
    }
    // A refused wallet changes nothing.
    expect(fake.wallet()).toEqual({ currency: "USD", available: "120.50" });
    for (const [available, text] of [
      ["0", "0.00"],
      ["120.5", "120.50"],
      ["65.42", "65.42"],
      ["1000000", "1000000.00"],
    ] as const) {
      fake.setWallet({ currency: "USD", available });
      expect(fake.wallet()?.available, available).toBe(text);
    }
    await expect(createPkfareFake({ port: 0, wallet: { currency: "usd", available: "1" } })).rejects.toThrow(
      TypeError,
    );
  });
});

describe("Ticketing's debit (X-076 step 7)", () => {
  it("[X-076 AC2] a covering wallet: Ticketing pays the order and the balance falls by the answer's payAmount exactly", async () => {
    const { fake } = await startFake({ wallet: { currency: "USD", available: "100.00" } });
    const orderNum = await book(fake);
    const answer = await answerOf(await ticketing(fake, orderNum));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ errorCode: "0", data: { orderNum, payAmount: 65.42 } });
    expect(fake.order(orderNum)).toMatchObject({ status: "ISS_PRC", paidAt: START });
    expect(fake.wallet()).toEqual({ currency: "USD", available: "34.58" });
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 1, refusals: 0 });
    expect(fake.requests().at(-1)).toMatchObject({
      operation: "Ticketing",
      outcome: "fixture",
      scenario: "unpaid-order",
      errorCode: "0",
    });
    // WalletBalance shows the debit.
    expect((await walletBalance(fake)).body).toEqual(balanceAnswer(34.58));
  });

  it("[X-076 AC2] a Ticketing success with a fee, derived at run time from the recorded unpaid-order.json: the balance falls by orderAmount plus the fee, the payAmount", async () => {
    // Derived, named as derived: the recorded Ticketing success of the default booking's order with a fee of 0.66,
    // its payAmount orderAmount plus the fee (65.42 + 0.66 = 66.08).
    const fixtures = derivedSet("ticketing/unpaid-order.json", (body) => {
      const data = body["data"] as Json;
      expect(data["orderAmount"]).toBe(65.42);
      data["transactionExpense"] = 0.66;
      data["payAmount"] = 66.08;
    });
    const { fake } = await startFake({ fixtures, wallet: { currency: "USD", available: "100.00" } });
    const orderNum = await book(fake);
    const answer = await answerOf(await ticketing(fake, orderNum));
    expect(answer.body).toMatchObject({
      errorCode: "0",
      data: { orderAmount: 65.42, transactionExpense: 0.66, payAmount: 66.08 },
    });
    expect(fake.order(orderNum)?.status).toBe("ISS_PRC");
    expect(fake.wallet()?.available).toBe("33.92");
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 1, refusals: 0 });
  });

  it("[X-076 AC2] a scripted recorded success debits the scripted file's own payAmount (order-paid-cancel.json, 64.09)", async () => {
    const { fake } = await startFake({ wallet: { currency: "USD", available: "100.00" } });
    const orderNum = await book(fake);
    fake.scriptOrder(orderNum, "Ticketing", { kind: "fixture", scenario: "order-paid-cancel" }, { times: 1 });
    const answer = await answerOf(await ticketing(fake, orderNum));
    expect(answer.body).toMatchObject({ errorCode: "0", data: { orderNum, payAmount: 64.09 } });
    expect(recorded("ticketing/order-paid-cancel.json").body).toMatchObject({ data: { payAmount: 64.09 } });
    expect(fake.order(orderNum)?.status).toBe("ISS_PRC");
    expect(fake.wallet()?.available).toBe("35.91");
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 1, refusals: 0 });
  });

  it("[X-076 AC2] a lost answer after the write pays the order and debits once", async () => {
    const { fake, clock } = await startFake({ wallet: { currency: "USD", available: "200.00" } });
    const orderNum = await book(fake);
    fake.scriptOrder(orderNum, "Ticketing", { kind: "timeout", afterWrite: true }, { times: 1 });
    const held = lost(ticketing(fake, orderNum));
    await vi.waitFor(() => expect(clock.pending()).toBe(1));
    expect(fake.order(orderNum)?.status).toBe("ISS_PRC");
    expect(fake.wallet()?.available).toBe("134.58");
    clock.advance(TIMEOUT_HOLD_MS);
    expect(await held).toBe("lost");
    expect(fake.wallet()?.available).toBe("134.58");
    // The next Ticketing finds the order paid: the recorded B001, and no second debit.
    expect((await answerOf(await ticketing(fake, orderNum))).body).toEqual(
      recorded("ticketing/already-paid.json").body,
    );
    // A drop after the write, for another order: paid and debited once.
    clock.advance(MINUTE);
    const other = await book(fake);
    fake.scriptOrder(other, "Ticketing", { kind: "drop", afterWrite: true }, { times: 1 });
    await expect(ticketing(fake, other)).rejects.toThrow(TypeError);
    expect(fake.order(other)?.status).toBe("ISS_PRC");
    expect(fake.wallet()?.available).toBe("69.16");
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 2, refusals: 0 });
  });

  it("[X-076 AC2] a slow answer debits once, as soon as the fake has answered the request, and not again when the held answer is sent", async () => {
    const { fake, clock } = await startFake({ wallet: { currency: "USD", available: "100.00" } });
    const orderNum = await book(fake);
    fake.scriptOrder(orderNum, "Ticketing", { kind: "slow", delayMs: 5_000 }, { times: 1 });
    let settled = false;
    const slow = ticketing(fake, orderNum).then((response) => {
      settled = true;
      return response;
    });
    // Answered by the fake: its request log entry has its outcome, and the held answer waits on the clock.
    await vi.waitFor(() =>
      expect(fake.requests().at(-1)).toMatchObject({ operation: "Ticketing", outcome: "fixture" }),
    );
    expect(clock.pending()).toBe(1);
    expect(settled).toBe(false);
    expect(fake.walletCounts().debits).toBe(1);
    expect(fake.wallet()?.available).toBe("34.58");
    expect(fake.order(orderNum)?.status).toBe("ISS_PRC");
    clock.advance(5_000);
    expect((await answerOf(await slow)).body).toMatchObject({ errorCode: "0", data: { payAmount: 65.42 } });
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 1, refusals: 0 });
    expect(fake.wallet()?.available).toBe("34.58");
  });

  it("[X-076 AC3, AC9] a wallet equal to the debit pays: 65.42 pays the recorded order of payAmount 65.42 exactly and is left at 0.00", async () => {
    const { fake } = await startFake({ wallet: { currency: "USD", available: "65.42" } });
    const orderNum = await book(fake);
    const answer = await answerOf(await ticketing(fake, orderNum));
    expect(answer.body).toMatchObject({ errorCode: "0", data: { payAmount: 65.42 } });
    expect(fake.order(orderNum)?.status).toBe("ISS_PRC");
    expect(fake.wallet()).toEqual({ currency: "USD", available: "0.00" });
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 1, refusals: 0 });
    expect((await walletBalance(fake)).body).toEqual(balanceAnswer(0));
  });
});

describe("a short balance (X-076 step 7 (e))", () => {
  it("[X-076 AC3] one minor unit short of the debit: the documented B022, the order still TO_BE_PAID, the balance unchanged, one refusal", async () => {
    const { fake } = await startFake({ wallet: { currency: "USD", available: "65.41" } });
    const orderNum = await book(fake);
    const answer = await answerOf(await ticketing(fake, orderNum));
    expect(answer).toEqual({ status: 200, body: DOCUMENTED_B022 });
    expect(fake.requests().at(-1)).toMatchObject({
      operation: "Ticketing",
      outcome: "documented",
      scenario: "balance-not-enough",
      errorCode: "B022",
      status: 200,
    });
    expect(fake.order(orderNum)).toMatchObject({ status: "TO_BE_PAID", paidAt: undefined });
    expect(fake.wallet()).toEqual({ currency: "USD", available: "65.41" });
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 0, refusals: 1 });
    // The order can still be paid once the wallet covers it (r2 G22: it stays TO_BE_PAID).
    fake.setWallet({ currency: "USD", available: "65.42" });
    expect((await answerOf(await ticketing(fake, orderNum))).body).toMatchObject({ errorCode: "0" });
    expect(fake.wallet()?.available).toBe("0.00");
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 1, refusals: 1 });
  });

  it("[X-076 AC3] a slow answer, a scripted recorded success and a lost answer after the write are refused the same: nothing written, the connection held or dropped as scripted", async () => {
    const { fake, clock } = await startFake({ wallet: { currency: "USD", available: "10.00" } });
    const orders = [await book(fake), await book(fake), await book(fake), await book(fake)];
    const [slowOrder = "", scriptedOrder = "", timeoutOrder = "", dropOrder = ""] = orders;
    fake.scriptOrder(slowOrder, "Ticketing", { kind: "slow", delayMs: 5_000 }, { times: 1 });
    const slow = ticketing(fake, slowOrder);
    await vi.waitFor(() => expect(clock.pending()).toBe(1));
    expect(fake.walletCounts().refusals).toBe(1);
    clock.advance(5_000);
    expect(await answerOf(await slow)).toEqual({ status: 200, body: DOCUMENTED_B022 });
    fake.scriptOrder(
      scriptedOrder,
      "Ticketing",
      { kind: "fixture", scenario: "order-paid-cancel" },
      { times: 1 },
    );
    expect((await answerOf(await ticketing(fake, scriptedOrder))).body).toEqual(DOCUMENTED_B022);
    fake.scriptOrder(timeoutOrder, "Ticketing", { kind: "timeout", afterWrite: true }, { times: 1 });
    const held = lost(ticketing(fake, timeoutOrder));
    await vi.waitFor(() => expect(clock.pending()).toBe(1));
    expect(fake.order(timeoutOrder)?.status).toBe("TO_BE_PAID");
    clock.advance(TIMEOUT_HOLD_MS);
    expect(await held).toBe("lost");
    fake.scriptOrder(dropOrder, "Ticketing", { kind: "drop", afterWrite: true }, { times: 1 });
    await expect(ticketing(fake, dropOrder)).rejects.toThrow(TypeError);
    for (const orderNum of orders) {
      expect(fake.order(orderNum), orderNum).toMatchObject({ status: "TO_BE_PAID", paidAt: undefined });
    }
    expect(fake.wallet()?.available).toBe("10.00");
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 0, refusals: 4 });
    expect(
      fake
        .requests()
        .filter((request) => request.operation === "Ticketing")
        .map((request) => [request.outcome, request.scenario, request.errorCode]),
    ).toEqual([
      ["documented", "balance-not-enough", "B022"],
      ["documented", "balance-not-enough", "B022"],
      ["timeout", undefined, undefined],
      ["drop", undefined, undefined],
    ]);
  });

  it("[X-076 AC3] the same answers and counts on every run: two fresh fakes given the same calls", async () => {
    const run = async (): Promise<unknown> => {
      const { fake } = await startFake({ wallet: { currency: "USD", available: "70.00" } });
      const first = await book(fake);
      const paid = await answerOf(await ticketing(fake, first));
      const second = await book(fake);
      const refused = await answerOf(await ticketing(fake, second));
      return {
        paid,
        refused,
        wallet: fake.wallet(),
        counts: fake.walletCounts(),
        orders: fake.orders().map((order) => [order.orderNum, order.status]),
        requests: fake.requests().map((request) => [request.operation, request.outcome, request.errorCode]),
      };
    };
    const once = await run();
    expect(await run()).toEqual(once);
    expect(once).toMatchObject({
      refused: { status: 200, body: DOCUMENTED_B022 },
      wallet: { currency: "USD", available: "4.58" },
      counts: { reads: 0, debits: 1, refusals: 1 },
    });
  });
});

describe("no wallet, another currency, a debit the fake cannot read, never twice (X-076 step 7)", () => {
  it("[X-076 AC4] with no wallet set Ticketing pays without a balance (PKF-127) and no count moves; a scripted B022 keeps X-064's envelope and debits nothing", async () => {
    const { fake } = await startFake();
    const orderNum = await book(fake);
    expect((await answerOf(await ticketing(fake, orderNum))).body).toMatchObject({ errorCode: "0" });
    expect(fake.order(orderNum)?.status).toBe("ISS_PRC");
    expect(fake.wallet()).toBeUndefined();
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 0, refusals: 0 });
    // A scripted refusal by code stays X-064's envelope, with a wallet set too, and debits nothing.
    fake.setWallet({ currency: "USD", available: "100.00" });
    const other = await book(fake);
    fake.scriptOrder(other, "Ticketing", { kind: "refusal", code: "B022" }, { times: 1 });
    expect(await answerOf(await ticketing(fake, other))).toEqual({
      status: 200,
      body: { errorCode: "B022", errorMsg: "pkfare-stub: refusal B022 scripted by the test" },
    });
    expect(fake.requests().at(-1)).toMatchObject({ outcome: "refusal", errorCode: "B022" });
    // A lost answer before the write neither pays nor debits.
    fake.scriptOrder(other, "Ticketing", { kind: "drop" }, { times: 1 });
    await expect(ticketing(fake, other)).rejects.toThrow(TypeError);
    expect(fake.order(other)?.status).toBe("TO_BE_PAID");
    expect(fake.wallet()?.available).toBe("100.00");
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 0, refusals: 0 });
  });

  it("[X-076 AC5] a wallet in another currency than the order's: the fake's no-fixture naming the gap, the order and the balance unchanged, no count", async () => {
    const { fake } = await startFake({ wallet: { currency: "EUR", available: "1000.00" } });
    const orderNum = await book(fake);
    const answer = await answerOf(await ticketing(fake, orderNum));
    expect(answer.status).toBe(501);
    const error = fakeErrorOf(answer);
    expect(error.error).toBe("no-fixture");
    expect(error.message).toContain("the order is in USD and the wallet in EUR");
    expect(error.message).toContain("PKF-017");
    expect(fake.order(orderNum)).toMatchObject({ status: "TO_BE_PAID", paidAt: undefined });
    expect(fake.wallet()).toEqual({ currency: "EUR", available: "1000.00" });
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 0, refusals: 0 });
  });

  it("[X-076 step 7 (c)] a payAmount that the fake cannot read exactly, in sets derived at run time, is its no-fixture naming the gap; nothing is written", async () => {
    // Derived, named as derived: the recorded Ticketing success with a payAmount of three decimals, or of text.
    for (const payAmount of [65.425, "65.42"]) {
      const fixtures = derivedSet("ticketing/unpaid-order.json", (body) => {
        (body["data"] as Json)["payAmount"] = payAmount;
      });
      const { fake } = await startFake({ fixtures, wallet: { currency: "USD", available: "100.00" } });
      const orderNum = await book(fake);
      const answer = await answerOf(await ticketing(fake, orderNum));
      expect(answer.status, String(payAmount)).toBe(501);
      expect(fakeErrorOf(answer).message).toContain("no payAmount of at most 2 decimals");
      expect(fake.order(orderNum)?.status).toBe("TO_BE_PAID");
      expect(fake.wallet()?.available).toBe("100.00");
      expect(fake.walletCounts()).toEqual({ reads: 0, debits: 0, refusals: 0 });
    }
  });

  it("[X-076 AC7] never twice for one order: a second Ticketing, a scripted recorded success on the paid order and a status change leave the debit and the balance as they are", async () => {
    const { fake } = await startFake({ wallet: { currency: "USD", available: "200.00" } });
    const orderNum = await book(fake);
    await ticketing(fake, orderNum);
    expect(fake.walletCounts().debits).toBe(1);
    expect(fake.wallet()?.available).toBe("134.58");
    // The second Ticketing: the recorded B001.
    expect((await answerOf(await ticketing(fake, orderNum))).body).toEqual(
      recorded("ticketing/already-paid.json").body,
    );
    // A recorded success scripted on the paid order answers the file but pays and debits nothing.
    fake.scriptOrder(orderNum, "Ticketing", { kind: "fixture", scenario: "order-paid-cancel" }, { times: 1 });
    expect((await answerOf(await ticketing(fake, orderNum))).body).toMatchObject({ errorCode: "0" });
    fake.changeOrderStatus(orderNum, { to: "issued" });
    expect(fake.order(orderNum)?.status).toBe("ISSED");
    // An order paid by a status change before any Ticketing is not debited either, and its Ticketing answers B001.
    const other = await book(fake);
    fake.changeOrderStatus(other, { to: "issued" });
    expect((await answerOf(await ticketing(fake, other))).body).toEqual(
      recorded("ticketing/already-paid.json").body,
    );
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 1, refusals: 0 });
    expect(fake.wallet()?.available).toBe("134.58");
  });
});

describe("the documented set's loader (X-076 step 3)", () => {
  it("[X-076 AC6] loads the committed documented set, and refuses a copy whose header says recorded or names another path, scenario or operation, naming the file and never its content", () => {
    expect(loadDocumentedSet().fixtures.map((fixture) => [fixture.file, fixture.standsFor])).toEqual([
      ["wallet-balance/main-wallet.json", "WalletBalance"],
      ["ticketing/balance-not-enough.json", "refusal B022"],
    ]);
    const broken = (change: (file: Json) => void): string => {
      const copy = mkdtempSync(join(tmpdir(), "pkfare-stub-documented-"));
      copies.push(copy);
      cpSync(DOCUMENTED_DIR, copy, { recursive: true });
      const path = join(copy, "wallet-balance", "main-wallet.json");
      const file = JSON.parse(readFileSync(path, "utf8")) as Json;
      change(file);
      writeFileSync(path, JSON.stringify(file));
      return copy;
    };
    for (const change of [
      (file: Json) => ((file["fixture"] as Json)["source"] = "recorded"),
      (file: Json) => ((file["fixture"] as Json)["path"] = "/json/walletBalanceV2"),
      (file: Json) => ((file["fixture"] as Json)["scenario"] = "another"),
      (file: Json) => ((file["fixture"] as Json)["operation"] = "ticketing"),
    ]) {
      const copy = broken(change);
      expect(() => loadDocumentedSet(copy)).toThrow(DocumentedSetError);
      expect(() => loadDocumentedSet(copy)).toThrow(
        "wallet-balance/main-wallet.json: its header must name its folder, scenario and operation's path and say documentation",
      );
    }
  });

  it("[X-076 step 3] refuses a copy whose manifest names another operation than the file's folder, lists a file twice or has two files stand for one entry", () => {
    const brokenManifest = (change: (entries: Json[]) => void): string => {
      const copy = mkdtempSync(join(tmpdir(), "pkfare-stub-documented-"));
      copies.push(copy);
      cpSync(DOCUMENTED_DIR, copy, { recursive: true });
      const path = join(copy, "manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8")) as Json;
      change(manifest["fixtures"] as Json[]);
      writeFileSync(path, JSON.stringify(manifest));
      return copy;
    };
    const cases: readonly (readonly [(entries: Json[]) => void, string])[] = [
      [
        (entries) => ((entries[0] as Json)["operation"] = "Ticketing"),
        "wallet-balance/main-wallet.json: the manifest must name WalletBalance, the operation of its folder",
      ],
      [
        (entries) => entries.push({ ...(entries[0] as Json), standsFor: "another entry" }),
        "wallet-balance/main-wallet.json: listed twice in manifest.json",
      ],
      [
        (entries) => ((entries[1] as Json)["standsFor"] = "WalletBalance"),
        "ticketing/balance-not-enough.json: another documented file stands for the same entry",
      ],
    ];
    for (const [change, message] of cases) {
      const copy = brokenManifest(change);
      expect(() => loadDocumentedSet(copy)).toThrow(DocumentedSetError);
      expect(() => loadDocumentedSet(copy)).toThrow(message);
    }
  });
});
