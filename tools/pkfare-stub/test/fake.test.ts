// The PKFare fake (X-058): it answers Shopping, PrecisePricing, Penalty and AncillaryPricing from the recorded
// fixtures at the paths they recorded, refuses a missing or wrong legacy sign, lets a test move its clock and script a
// refusal by code, a slow answer, a time-out or a dropped connection, binds to the loopback only, and answers whatever
// it has no recorded file for with its own error, never an invented PKFare answer. Each test starts its own fake on a
// free port of 127.0.0.1 and reads the committed fixtures it expects straight from their files.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManualClock } from "../src/clock";
import {
  createPkfareFake,
  FAKE_ERRORS,
  FAKE_HOST,
  MAX_BODY_BYTES,
  TIMEOUT_HOLD_MS,
  type FakeErrorBody,
  type PkfareFake,
  type PkfareFakeOptions,
} from "../src/fake";
import { SERVED_OPERATIONS } from "../src/fixture-set";
import { FIXTURE_DIR } from "../src/record";
import { fakeAuthentication, FAKE_PARTNER_ID, FAKE_PARTNER_KEY, hasFakeSignature } from "../src/sign-check";

interface RecordedFile {
  readonly fixture: { readonly path: string; readonly scenario: string };
  readonly status: number;
  readonly body: Record<string, unknown>;
}

/** A committed fixture, read straight from its file. */
function recorded(file: string): RecordedFile {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8")) as RecordedFile;
}

/** The file each served operation answers by default: its manifest entry's, and AncillaryPricing's one refusal. */
const DEFAULT_FILES = {
  Shopping: "shopping/success.json",
  PrecisePricing: "precise-pricing/success.json",
  Penalty: "penalty/success.json",
  AncillaryPricing: "ancillary-pricing/ancillary-offline.json",
} as const;

const fakes: PkfareFake[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
});

async function startFake(options: Partial<PkfareFakeOptions> = {}): Promise<PkfareFake> {
  const fake = await createPkfareFake({ port: 0, ...options });
  fakes.push(fake);
  return fake;
}

/** A request body signed with the fake's partner id and key (PKF-004), as OBE-159's client builds it. */
const signed = (body: Record<string, unknown> = {}): Record<string, unknown> => ({
  authentication: fakeAuthentication(),
  ...body,
});

function post(fake: PkfareFake, path: string, body: unknown, init: RequestInit = {}): Promise<Response> {
  return fetch(`${fake.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...init,
  });
}

const pathOf = (file: string): string => recorded(file).fixture.path;

async function fakeError(response: Response): Promise<FakeErrorBody["pkfareStub"]> {
  const body = (await response.json()) as Record<string, unknown>;
  // The fake's own errors are never PKFare answers: no errorCode, no errorMsg.
  expect(body).not.toHaveProperty("errorCode");
  expect(body).not.toHaveProperty("errorMsg");
  return (body as unknown as FakeErrorBody).pkfareStub;
}

describe("answers from the recorded fixtures", () => {
  it("[X-058 AC1] answers Shopping, PrecisePricing, Penalty and AncillaryPricing with their recorded files, at the paths those files recorded", async () => {
    const fake = await startFake();
    expect([...SERVED_OPERATIONS]).toEqual(Object.keys(DEFAULT_FILES));
    for (const [operation, file] of Object.entries(DEFAULT_FILES)) {
      const expected = recorded(file);
      const response = await post(fake, expected.fixture.path, signed({ search: { adults: 1 } }));
      expect(response.status, operation).toBe(expected.status);
      expect(response.headers.get("content-type"), operation).toBe("application/json;charset=UTF-8");
      expect(await response.json(), operation).toEqual(expected.body);
    }
    // The paths are the recorder's defaults of the run (PKF-113 to PKF-116), read from the files, not from a table.
    expect(Object.values(DEFAULT_FILES).map(pathOf)).toEqual([
      "/json/shoppingV10",
      "/json/precisePricing_V12",
      "/json/penaltyV4",
      "/json/ancillaryPricingV7",
    ]);
    expect(fake.requests().map((request) => [request.operation, request.outcome, request.scenario])).toEqual([
      ["Shopping", "fixture", "success"],
      ["PrecisePricing", "fixture", "success"],
      ["Penalty", "fixture", "success"],
      ["AncillaryPricing", "fixture", "ancillary-offline"],
    ]);
  });

  it("[X-058 AC1] answers AncillaryPricing only with its recorded refusal B069: the set prices no bag or seat (R1)", async () => {
    const fake = await startFake();
    const ancillary = fake.fixtures.fixturesOf("AncillaryPricing");
    expect(ancillary.map((fixture) => [fixture.file, fixture.errorCode])).toEqual([
      ["ancillary-pricing/ancillary-offline.json", "B069"],
    ]);
    expect(fake.fixtures.missing.map((entry) => entry.entry)).toContain("AncillaryPricing");
    const response = await post(fake, "/json/ancillaryPricingV7", signed({ ancillary: {} }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ errorCode: "B069", errorMsg: "AncillaryPricing is offline-1" });
    // A test cannot ask for an AncillaryPricing success: no file holds one, and the fake invents none.
    expect(() => fake.script("AncillaryPricing", { kind: "fixture", scenario: "success" })).toThrow(
      /no recorded file of that scenario; its scenarios: ancillary-offline/,
    );
  });

  it("[X-058 AC1] answers another recorded file of an operation when a test picks it by its scenario", async () => {
    const fake = await startFake();
    fake.script("Shopping", { kind: "fixture", scenario: "tg-bkk-sin" });
    const response = await post(fake, "/json/shoppingV10", signed());
    expect(await response.json()).toEqual(recorded("shopping/tg-bkk-sin.json").body);
    fake.script("PrecisePricing", { kind: "fixture", scenario: "order-c" });
    expect(await (await post(fake, "/json/precisePricing_V12", signed())).json()).toEqual(
      recorded("precise-pricing/order-c.json").body,
    );
    expect(() => fake.script("Penalty", { kind: "fixture", scenario: "made-up" })).toThrow(TypeError);
  });
});

describe("the legacy signature (PKF-004)", () => {
  it("[X-058 AC1] accepts the MD5 of the fake's own partner id followed by its key, in lower-case hex", () => {
    const sign = createHash("md5").update(`${FAKE_PARTNER_ID}${FAKE_PARTNER_KEY}`).digest("hex");
    expect(fakeAuthentication()).toEqual({ partnerId: FAKE_PARTNER_ID, sign });
    expect(sign).toMatch(/^[0-9a-f]{32}$/);
    expect(hasFakeSignature({ authentication: { partnerId: FAKE_PARTNER_ID, sign } })).toBe(true);
  });

  it("[X-058 AC1] refuses a missing or wrong sign with its own 401, never a PKFare code, and never echoes what was sent", async () => {
    const fake = await startFake();
    const otherSign = createHash("md5").update(`${FAKE_PARTNER_ID}another-key`).digest("hex");
    const otherPartner = "another-partner-id";
    const otherPartnerSign = createHash("md5").update(`${otherPartner}${FAKE_PARTNER_KEY}`).digest("hex");
    const { sign } = fakeAuthentication();
    const bodies: readonly unknown[] = [
      {},
      { authentication: null },
      { authentication: [] },
      { authentication: { partnerId: FAKE_PARTNER_ID } },
      { authentication: { partnerId: FAKE_PARTNER_ID, sign: otherSign } },
      { authentication: { partnerId: FAKE_PARTNER_ID, sign: sign.toUpperCase() } },
      { authentication: { partnerId: otherPartner, sign: otherPartnerSign } },
      { authentication: { partnerId: otherPartner, sign } },
      { authentication: { partnerId: FAKE_PARTNER_ID, sign: 12345 } },
      { Authentication: fakeAuthentication() },
    ];
    for (const body of bodies) {
      for (const operation of SERVED_OPERATIONS) {
        const response = await post(fake, pathOf(DEFAULT_FILES[operation]), body);
        expect(response.status, JSON.stringify(body)).toBe(401);
        const text = await response.text();
        expect(JSON.parse(text)).toEqual({
          pkfareStub: {
            error: "signature-refused",
            message: expect.stringMatching(/^pkfare-stub: /) as string,
          },
        });
        for (const sent of [otherSign, otherPartner, otherPartnerSign, sign.toUpperCase()]) {
          expect(text).not.toContain(sent);
        }
      }
    }
    // A refused request uses up no script: the next signed one still gets it.
    fake.script("Penalty", { kind: "refusal", code: "B020" }, { times: 1 });
    expect((await post(fake, "/json/penaltyV4", {})).status).toBe(401);
    expect(await (await post(fake, "/json/penaltyV4", signed())).json()).toMatchObject({ errorCode: "B020" });
  });
});

describe("a test's script per operation (X-058 step 4)", () => {
  it("[X-058 AC2] answers a refusal by code in PKFare's recorded envelope: the recorded file where the set holds that code, else the test's code", async () => {
    const fake = await startFake();
    // Recorded: B009 for Shopping (PKF-125), B069 for AncillaryPricing (PKF-126): the file, byte for byte.
    fake.script("Shopping", { kind: "refusal", code: "B009" });
    expect(await (await post(fake, "/json/shoppingV10", signed())).json()).toEqual(
      recorded("shopping/supplier-offline.json").body,
    );
    fake.script("AncillaryPricing", { kind: "refusal", code: "B069" });
    expect(await (await post(fake, "/json/ancillaryPricingV7", signed())).json()).toEqual(
      recorded("ancillary-pricing/ancillary-offline.json").body,
    );
    // Not recorded for the operation: the envelope of the recorded refusals (HTTP 200, errorCode, errorMsg) with the
    // test's code, and the test's message or the fake's own; nothing else of PKFare's is made up.
    fake.script("PrecisePricing", { kind: "refusal", code: "B020" });
    const unrecorded = await post(fake, "/json/precisePricing_V12", signed());
    expect(unrecorded.status).toBe(200);
    expect(await unrecorded.json()).toEqual({
      errorCode: "B020",
      errorMsg: "pkfare-stub: refusal B020 scripted by the test",
    });
    fake.script("Penalty", { kind: "refusal", code: "B011", message: "a message of the test" });
    expect(await (await post(fake, "/json/penaltyV4", signed())).json()).toEqual({
      errorCode: "B011",
      errorMsg: "a message of the test",
    });
    // Never a success, and only a code of capital letters and digits.
    for (const code of ["0", "00", "b009", "", "B009 ", "TOO-LONG-CODE"]) {
      expect(() => fake.script("Shopping", { kind: "refusal", code }), code).toThrow(TypeError);
    }
    expect(fake.requests().map((request) => [request.outcome, request.errorCode])).toEqual([
      ["refusal", "B009"],
      ["refusal", "B069"],
      ["refusal", "B020"],
      ["refusal", "B011"],
    ]);
  });

  it("[X-058 AC2] holds a slow answer on the fake's clock until the test moves the clock past it", async () => {
    const start = new Date("2027-02-01T08:00:00.000Z");
    const clock = new ManualClock(start);
    const fake = await startFake({ clock });
    fake.script("Penalty", { kind: "slow", delayMs: 5_000 });
    let settled = false;
    const call = post(fake, "/json/penaltyV4", signed()).then((response) => {
      settled = true;
      return response;
    });
    await vi.waitFor(() => expect(clock.pending()).toBe(1));
    clock.advance(4_999);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(fake.requests()[0]).toMatchObject({
      outcome: "fixture",
      status: undefined,
      durationMs: undefined,
    });
    clock.advance(1);
    const response = await call;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(recorded("penalty/success.json").body);
    expect(response.headers.get("date")).toBe(new Date(start.getTime() + 5_000).toUTCString());
    await vi.waitFor(() => expect(fake.requests()[0]?.durationMs).toBe(5_000));
    expect(fake.requests()[0]?.receivedAt).toEqual(start);
  });

  it("[X-058 AC2] sets and moves the clock: the request log and the Date header follow it", async () => {
    const clock = new ManualClock(new Date("2027-02-16T00:00:00.000Z"));
    const fake = await startFake({ clock });
    const first = await post(fake, "/json/shoppingV10", signed());
    expect(first.headers.get("date")).toBe("Tue, 16 Feb 2027 00:00:00 GMT");
    clock.set(new Date("2027-03-01T12:30:00.000Z"));
    const second = await post(fake, "/json/shoppingV10", signed());
    expect(second.headers.get("date")).toBe("Mon, 01 Mar 2027 12:30:00 GMT");
    clock.advance(60_000);
    await post(fake, "/json/shoppingV10", signed());
    expect(fake.requests().map((request) => request.receivedAt.toISOString())).toEqual([
      "2027-02-16T00:00:00.000Z",
      "2027-03-01T12:30:00.000Z",
      "2027-03-01T12:31:00.000Z",
    ]);
    expect(() => clock.set(new Date(Number.NaN))).toThrow(TypeError);
    expect(() => clock.advance(-1)).toThrow(TypeError);
  });

  it("[X-058 AC2] a time-out holds the connection with no answer, then drops it once the clock passes the hold", async () => {
    const clock = new ManualClock(new Date("2027-02-01T08:00:00.000Z"));
    const fake = await startFake({ clock });
    fake.script("Shopping", { kind: "timeout" });
    let failure: unknown;
    const call = post(fake, "/json/shoppingV10", signed()).then(
      () => "answered",
      (error: unknown) => {
        failure = error;
        return "failed";
      },
    );
    await vi.waitFor(() => expect(clock.pending()).toBe(1));
    clock.advance(TIMEOUT_HOLD_MS - 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(failure).toBeUndefined();
    expect(fake.requests()[0]).toMatchObject({
      operation: "Shopping",
      outcome: "timeout",
      status: undefined,
    });
    clock.advance(1);
    expect(await call).toBe("failed");
    expect(failure).toBeInstanceOf(TypeError);
    await vi.waitFor(() => expect(fake.requests()[0]?.durationMs).toBe(TIMEOUT_HOLD_MS));
    expect(fake.requests()[0]?.status).toBeUndefined();
    // The hold outlasts every time-out of OBE-159's client (60 s at most), so the client gives up first.
    expect(TIMEOUT_HOLD_MS).toBeGreaterThan(60_000);
    // A hold of its own length, and a client that gives up first: the fake forgets the held answer.
    fake.script("Shopping", { kind: "timeout", holdMs: 1_000 });
    const aborted = post(fake, "/json/shoppingV10", signed(), { signal: AbortSignal.timeout(50) });
    await expect(aborted).rejects.toThrow();
    await vi.waitFor(() => expect(clock.pending()).toBe(0));
    expect(() => fake.script("Shopping", { kind: "timeout", holdMs: 0 })).toThrow(TypeError);
  });

  it("[X-058 AC2] drops the connection with no answer as soon as the request is read", async () => {
    const fake = await startFake();
    fake.script("PrecisePricing", { kind: "drop" });
    await expect(post(fake, "/json/precisePricing_V12", signed())).rejects.toThrow(TypeError);
    await vi.waitFor(() => expect(fake.requests()[0]?.durationMs).toBeDefined());
    expect(fake.requests()[0]).toMatchObject({
      operation: "PrecisePricing",
      outcome: "drop",
      status: undefined,
    });
  });

  it("[X-058 AC2] plays a script the given number of times, then the operation answers as before; clearScripts forgets one", async () => {
    const fake = await startFake();
    fake.script("Shopping", { kind: "refusal", code: "B009" }, { times: 2 });
    const codes: string[] = [];
    for (let call = 0; call < 3; call += 1) {
      codes.push(
        ((await (await post(fake, "/json/shoppingV10", signed())).json()) as { errorCode: string }).errorCode,
      );
    }
    expect(codes).toEqual(["B009", "B009", "0"]);
    fake.script("Penalty", { kind: "drop" });
    fake.clearScripts("Penalty");
    expect((await post(fake, "/json/penaltyV4", signed())).status).toBe(200);
    fake.script("Penalty", { kind: "drop" });
    fake.clearScripts();
    expect((await post(fake, "/json/penaltyV4", signed())).status).toBe(200);
    for (const times of [0, -1, 1.5]) {
      expect(() => fake.script("Penalty", { kind: "drop" }, { times }), String(times)).toThrow(TypeError);
    }
    expect(() => fake.script("OrderDetail" as "Penalty", { kind: "refusal", code: "B001" })).toThrow(
      /serves Shopping, PrecisePricing, Penalty, AncillaryPricing only/,
    );
    expect(() => fake.script("Penalty", { kind: "slow", delayMs: -1 })).toThrow(TypeError);
  });
});

describe("what the fake has no recorded file for (X-058 step 5)", () => {
  it("[X-058 AC1] answers any other path with its own error naming it, the order operations' paths and other versions' among them", async () => {
    const fake = await startFake();
    for (const path of [
      "/json/shoppingV4",
      "/json/precisePricing_V6",
      "/json/made-up",
      "/health/ready",
      "/",
    ]) {
      const response = await post(fake, path, signed());
      expect(response.status, path).toBe(404);
      const error = await fakeError(response);
      expect(error.error).toBe("unknown-path");
      expect(error.message, path).toContain(path);
      expect(error.message).toContain("Shopping at /json/shoppingV10");
    }
    // Since X-064 the five order operations answer from the order side (test/orders.test.ts): PreciseBooking books an
    // order, and the other four, given no order number, answer the fake's 400. Since X-076 WalletBalance answers from
    // the wallet (the case below: the recorded B207 while no wallet is set; test/wallet.test.ts), and only
    // ModifyOrderStatus (the sandbox's only, PKF-104) keeps the 501 `not-served`, naming why.
    const orders: Readonly<Record<string, string>> = {
      PreciseBooking: "/json/preciseBooking_V8",
      OrderPricing: "/json/orderPricingV6",
      OrderDetail: "/json/orderDetail/v14",
      CancelOrder: "/json/cancel",
      Ticketing: "/json/ticketing",
    };
    for (const [operation, path] of Object.entries(orders)) {
      const response = await post(fake, path, signed());
      expect(response.status, operation).toBe(operation === "PreciseBooking" ? 200 : 400);
      const body = (await response.json()) as Record<string, unknown>;
      if (operation === "PreciseBooking") {
        expect(body["errorCode"]).toBe("0");
      } else {
        expect((body as unknown as FakeErrorBody).pkfareStub.error, operation).toBe("no-order-number");
      }
    }
    const notServed: Readonly<Record<string, readonly [string, string]>> = {
      ModifyOrderStatus: ["/json/buyer/fake/modifyOrder", "PKF-104"],
    };
    for (const [operation, [path, why]] of Object.entries(notServed)) {
      const response = await post(fake, path, signed());
      expect(response.status, operation).toBe(501);
      const error = await fakeError(response);
      expect(error.error).toBe("not-served");
      expect(error.message).toContain(`${operation} (${path})`);
      expect(error.message).toContain("X-064");
      expect(error.message).toContain(why);
    }
    // A path the messages cannot quote, and a long run of digits, which the request log masks.
    const odd = await post(fake, "/json/4111111111111111?x=1", signed());
    expect(odd.status).toBe(404);
    expect((await fakeError(odd)).message).not.toContain("4111111111111111");
    expect(fake.requests().at(-1)?.path).toBe("/json/XXXXXXXXXXXX1111");
  });

  it("[X-076 AC1] WalletBalance, no longer the 501 `not-served`, answers at its recorded path the recorded B207 while no wallet is set", async () => {
    const fake = await startFake();
    const response = await post(fake, "/json/walletBalance", signed());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(recorded("wallet-balance/wallet-not-activated.json").body);
    expect(fake.requests().at(-1)).toMatchObject({
      operation: "WalletBalance",
      outcome: "fixture",
      scenario: "wallet-not-activated",
      errorCode: "B207",
      status: 200,
    });
  });

  it("[X-058 AC1] takes a POST with a JSON object of a bounded size on a served path, and answers its own error otherwise", async () => {
    const fake = await startFake();
    const get = await fetch(`${fake.url}/json/shoppingV10`);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    expect((await fakeError(get)).error).toBe("method-not-allowed");
    for (const body of ["{not json", "[1, 2]", "null", '"text"']) {
      const response = await post(fake, "/json/shoppingV10", body);
      expect(response.status, body).toBe(400);
      expect((await fakeError(response)).error).toBe("invalid-json");
    }
    const large = await post(fake, "/json/shoppingV10", signed({ padding: "x".repeat(MAX_BODY_BYTES) }));
    expect(large.status).toBe(413);
    expect((await fakeError(large)).error).toBe("payload-too-large");
    expect(Object.values(FAKE_ERRORS).every((error) => error.status >= 400)).toBe(true);
  });
});

describe("the loopback only (X-058 step 2)", () => {
  it("[X-058 AC2] binds to 127.0.0.1 and to no other interface of the machine", async () => {
    const fake = await startFake();
    expect(FAKE_HOST).toBe("127.0.0.1");
    expect(fake.host).toBe("127.0.0.1");
    expect(fake.url).toBe(`http://127.0.0.1:${fake.port}`);
    expect((await post(fake, "/json/penaltyV4", signed())).status).toBe(200);
    // Every other address of this machine refuses the fake's port or leaves it unanswered (a container has at least
    // its own one). An IPv6 link-local address (fe80::/10) is tried with its interface's scope: without one, Linux
    // refuses the connect at once (EINVAL) and the address is never really tried.
    const others = Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
      (addresses ?? [])
        .filter((address) => !address.internal)
        .map((address) =>
          address.family === "IPv6" && /^fe[89ab][0-9a-f]:/i.test(address.address)
            ? `${address.address}%${name}`
            : address.address,
        ),
    );
    // All at once, each for a bounded time: an address that neither answers nor refuses (a CI runner has more
    // interfaces than a container) would otherwise hold the case for the system's TCP connect time-out, about two
    // minutes. Not connected by then is not reachable: the fake's port on an address of this machine itself, were it
    // bound beyond the loopback, connects within milliseconds. A bound that runs out waits one turn of the event loop,
    // so a connect that finished while the loop was busy still counts as connected.
    const NO_ANSWER_MS = 1500;
    const outcomes = await Promise.all(
      others.map(
        (address) =>
          new Promise<{ address: string; outcome: string; ms: number }>((resolve) => {
            const started = performance.now();
            const socket = connect({ host: address, port: fake.port });
            const settle = (outcome: string): void => {
              socket.destroy();
              resolve({ address, outcome, ms: Math.round(performance.now() - started) });
            };
            socket.setTimeout(NO_ANSWER_MS, () => setImmediate(() => settle("no-answer")));
            socket.once("connect", () => settle("connected"));
            socket.on("error", (error: NodeJS.ErrnoException) => settle(error.code ?? error.message));
          }),
      ),
    );
    for (const { address, outcome, ms } of outcomes) {
      expect(outcome, `${address}: ${outcome} after ${ms} ms`).not.toBe("connected");
    }
  });
});

describe("the request log", () => {
  it("[X-058 AC1] keeps no header, body, partner id or sign", async () => {
    const fake = await startFake();
    const marker = "VELEXIS-BODY-MARKER";
    await post(fake, "/json/shoppingV10", signed({ search: { note: marker } }), {
      headers: { "content-type": "application/json", "x-trace": marker },
    });
    await post(fake, "/json/shoppingV10", {
      authentication: { partnerId: "someone-else", sign: "0123abcd" },
    });
    const log = JSON.stringify(fake.requests());
    for (const value of [marker, FAKE_PARTNER_ID, fakeAuthentication().sign, "someone-else", "0123abcd"]) {
      expect(log).not.toContain(value);
    }
    fake.clearRequests();
    expect(fake.requests()).toEqual([]);
  });
});
