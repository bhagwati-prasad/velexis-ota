// Integration tests of @velexis/testing/pkfare (OBE-160 step 7; ADR-0022 item 5): the PKFare fake of tools/pkfare-stub
// (X-058), started in-process on a free port of 127.0.0.1 and driven with fetch, as the OTA backend's PKFare client
// drives it, signed with the fake's own synthetic partner id and key. They need nothing but the loopback interface (no
// PostgreSQL, Redis or Mailpit; the global setup of vitest.int.config.ts still builds its template database for the
// other files). The answers derived here from the recorded set are named as derived; nothing is written under the
// fake's `fixtures/`.
// 2027-01-01 (OBE-170): the wallet's six members pass through (X-076's WalletBalance with a balance, its counts, B207
// again without one, and its script), and the re-exports name the wallet's two types.
import { createServer } from "node:net";
import * as fakePackage from "@velexis/pkfare-stub";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as pkfareModule from "../../src/pkfare.js";
import {
  FAKE_PARTNER_ID,
  FAKE_PARTNER_KEY,
  fakeAuthentication,
  loadFixtureSet,
  ManualClock,
  SERVED_OPERATIONS,
  startPkfareFake,
  TIMEOUT_HOLD_MS,
  withAddedFixtures,
  type FakeWallet,
  type FakeWalletCounts,
  type PkfareFake,
  type RecordedFixture,
  type StartPkfareFakeOptions,
} from "../../src/pkfare.js";

const SHOPPING_PATH = "/json/shoppingV10";
const SEARCH = {
  search: {
    adults: 1,
    children: 0,
    infants: 0,
    searchAirLegs: [
      { origin: "KUL", destination: "BKK", departureDate: "2027-02-16", cabinClass: "Economy" },
    ],
  },
};

interface ShoppingBody {
  readonly errorCode?: string;
  readonly errorMsg?: string;
  readonly data?: { readonly solutions: readonly { readonly solutionId: string }[] };
  readonly pkfareStub?: { readonly error: string };
}

/** Fakes a test started and has not stopped; `afterEach` stops them when an assertion failed first. */
const running = new Set<PkfareFake>();

async function start(options?: StartPkfareFakeOptions): Promise<PkfareFake> {
  const fake = await startPkfareFake(options);
  running.add(fake);
  return fake;
}

afterEach(async () => {
  await Promise.all([...running].map((fake) => fake.stop()));
  running.clear();
});

/** One Shopping request, signed with the fake's synthetic credentials unless `authentication` says otherwise. */
function shopping(fake: PkfareFake, authentication: unknown = fakeAuthentication()): Promise<Response> {
  return fetch(`${fake.url}${SHOPPING_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ authentication, ...SEARCH }),
  });
}

async function bodyOf(res: Response): Promise<ShoppingBody> {
  return (await res.json()) as ShoppingBody;
}

/** A port is free when this process can listen on it. */
async function expectPortFree(port: number): Promise<void> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(port, "127.0.0.1", () => resolve());
  });
  await new Promise<void>((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())));
}

/** The recorded main Shopping answer with `change` applied to a copy of its body: an answer derived here. */
function derivedShopping(
  scenario: string,
  change: (data: { solutions: unknown[] }) => void,
): RecordedFixture {
  const recorded = loadFixtureSet().defaultOf("Shopping");
  if (recorded === undefined) {
    throw new Error("the set holds no Shopping answer");
  }
  const body = structuredClone(recorded.body) as { data: { solutions: unknown[] } };
  change(body.data);
  return {
    ...recorded,
    file: `derived/${scenario}.json (derived at run time from ${recorded.file})`,
    scenario,
    entry: null,
    body,
  };
}

describe("startPkfareFake [OBE-160]", () => {
  it("starts the fake on a free port of 127.0.0.1 and answers a signed Shopping request with the recorded answer", async () => {
    const fake = await start();
    expect(fake.port).toBeGreaterThan(0);
    expect(fake.url).toBe(`http://127.0.0.1:${fake.port}`);

    const res = await shopping(fake);
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.errorCode).toBe("0");
    expect(body.data?.solutions).toHaveLength(8);

    expect(fake.requests()).toEqual([
      expect.objectContaining({
        method: "POST",
        path: SHOPPING_PATH,
        operation: "Shopping",
        outcome: "fixture",
        scenario: "success",
        errorCode: "0",
        status: 200,
      }),
    ]);
    // No header or body is kept: neither the partner id nor the sign is in the log.
    const log = JSON.stringify(fake.requests());
    expect(log).not.toContain(FAKE_PARTNER_ID);
    expect(log).not.toContain(fakeAuthentication().sign);
    fake.clearRequests();
    expect(fake.requests()).toEqual([]);
  });

  it("refuses a request without the fake's signature with its own 401, never a PKFare code", async () => {
    const fake = await start();
    const res = await shopping(fake, { partnerId: FAKE_PARTNER_ID, sign: "0".repeat(32) });
    expect(res.status).toBe(401);
    const body = await bodyOf(res);
    expect(body.errorCode).toBeUndefined();
    expect(body.pkfareStub?.error).toBe("signature-refused");
  });

  it("plays a script: the recorded refusal B009 for the next request, then the default answer again", async () => {
    const fake = await start();
    fake.script("Shopping", { kind: "refusal", code: "B009" }, { times: 1 });
    expect((await bodyOf(await shopping(fake))).errorCode).toBe("B009");
    expect((await bodyOf(await shopping(fake))).errorCode).toBe("0");
    fake.script("Shopping", { kind: "fixture", scenario: "tg-bkk-sin" });
    expect((await bodyOf(await shopping(fake))).data?.solutions).toHaveLength(8);
    fake.clearScripts();
    expect(fake.requests().map((request) => request.scenario)).toEqual([
      "supplier-offline",
      "success",
      "tg-bkk-sin",
    ]);
    expect(() => fake.script("Shopping", { kind: "fixture", scenario: "no-such-scenario" })).toThrow(
      TypeError,
    );
  });

  it("holds a slow answer on its ManualClock until the test moves the clock", async () => {
    const clock = new ManualClock(new Date("2027-01-01T00:00:00Z"));
    const fake = await start({ clock });
    fake.script("Shopping", { kind: "slow", delayMs: 5_000 });
    const answer = shopping(fake);
    await vi.waitFor(() => {
      expect(fake.requests().at(-1)).toMatchObject({ operation: "Shopping", status: undefined });
    });
    clock.advance(5_000);
    expect((await answer).status).toBe(200);
  });

  it("serves answers derived at run time beside the recorded set, by their own scenario, never as the default", async () => {
    const empty = derivedShopping("derived-empty", (data) => {
      data.solutions = [];
    });
    const fake = await start({ fixtures: withAddedFixtures(loadFixtureSet(), [empty]) });
    expect((await bodyOf(await shopping(fake))).data?.solutions).toHaveLength(8);
    fake.script("Shopping", { kind: "fixture", scenario: "derived-empty" }, { times: 1 });
    const derived = await bodyOf(await shopping(fake));
    expect(derived.errorCode).toBe("0");
    expect(derived.data?.solutions).toEqual([]);
    // The recorded set is unchanged.
    expect(
      loadFixtureSet()
        .fixturesOf("Shopping")
        .map((fixture) => fixture.scenario),
    ).not.toContain("derived-empty");

    const set = loadFixtureSet();
    expect(() => withAddedFixtures(set, [{ ...empty, path: "/json/shoppingV4" }])).toThrow(TypeError);
    expect(() => withAddedFixtures(set, [{ ...empty, scenario: "success" }])).toThrow(TypeError);
    expect(() => withAddedFixtures(set, [{ ...empty, entry: "Shopping" }])).toThrow(TypeError);
    expect(() => withAddedFixtures(set, [{ ...empty, operation: "OrderDetail" }])).toThrow(TypeError);
  });

  it("stop() frees the port and drops a held answer; a second stop() is the same", async () => {
    const fake = await start();
    fake.script("Shopping", { kind: "timeout" });
    const held = shopping(fake).then(
      () => "answered",
      () => "dropped",
    );
    await vi.waitFor(() => {
      expect(fake.requests().at(-1)).toMatchObject({ operation: "Shopping", outcome: "timeout" });
    });
    await fake.stop();
    running.delete(fake);
    await expect(fake.stop()).resolves.toBeUndefined();
    expect(await held).toBe("dropped");
    await expectPortFree(fake.port);
  });

  it("re-exports the fake's names, so a package that uses it does not list the fake itself", () => {
    expect(pkfareModule.FAKE_PARTNER_ID).toBe(fakePackage.FAKE_PARTNER_ID);
    expect(FAKE_PARTNER_KEY).toBe(fakePackage.FAKE_PARTNER_KEY);
    expect(ManualClock).toBe(fakePackage.ManualClock);
    expect(SERVED_OPERATIONS).toBe(fakePackage.SERVED_OPERATIONS);
    expect(TIMEOUT_HOLD_MS).toBe(fakePackage.TIMEOUT_HOLD_MS);
    expect(loadFixtureSet).toBe(fakePackage.loadFixtureSet);
    expect(SERVED_OPERATIONS).toContain("Shopping");
    // X-076's wallet types (OBE-170): the fake's own, both ways (a type check; tsc -b compiles this file).
    const wallet: FakeWallet = { currency: "USD", available: "65.42" } satisfies fakePackage.FakeWallet;
    const counts: fakePackage.FakeWalletCounts = {
      reads: 0,
      debits: 0,
      refusals: 0,
    } satisfies FakeWalletCounts;
    expect([wallet, counts]).toEqual([
      { currency: "USD", available: "65.42" },
      { reads: 0, debits: 0, refusals: 0 },
    ]);
  });
});

/** One signed WalletBalance request (its body is the signature alone, PKF-059). */
function walletBalance(fake: PkfareFake): Promise<Response> {
  return fetch(`${fake.url}/json/walletBalance`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ authentication: fakeAuthentication() }),
  });
}

interface WalletBody {
  readonly errorCode?: string;
  readonly data?: {
    readonly mainWallet: ReadonlyArray<{ readonly currency: string; readonly availableBalance: number }>;
  };
}

describe("the fake's wallet through @velexis/testing/pkfare [OBE-170]", () => {
  it("passes setWallet, wallet, walletCounts, clearWallet, scriptWallet and resetWallet through to a running fake", async () => {
    const fake = await start();
    // No wallet set: PKFare's recorded B207, and no balance.
    expect(fake.wallet()).toBeUndefined();
    expect(((await (await walletBalance(fake)).json()) as WalletBody).errorCode).toBe("B207");

    fake.setWallet({ currency: "USD", available: "7319.46" });
    expect(fake.wallet()).toEqual({ currency: "USD", available: "7319.46" });
    const answered = (await (await walletBalance(fake)).json()) as WalletBody;
    expect(answered.errorCode).toBe("0");
    expect(answered.data?.mainWallet).toEqual([
      expect.objectContaining({ currency: "USD", availableBalance: 7319.46 }),
    ]);
    expect(fake.walletCounts()).toEqual({ reads: 2, debits: 0, refusals: 0 });
    expect(() => fake.setWallet({ currency: "usd", available: "1.00" })).toThrow(TypeError);

    fake.clearWallet();
    expect(fake.wallet()).toBeUndefined();
    expect(((await (await walletBalance(fake)).json()) as WalletBody).errorCode).toBe("B207");

    fake.scriptWallet({ kind: "drop" }, { times: 1 });
    await expect(walletBalance(fake)).rejects.toThrow();
    expect(fake.requests().at(-1)).toMatchObject({ operation: "WalletBalance", outcome: "drop" });
    expect(fake.walletCounts().reads).toBe(4);

    fake.setWallet({ currency: "USD", available: "65.42" });
    fake.resetWallet();
    expect(fake.wallet()).toBeUndefined();
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 0, refusals: 0 });
  });
});
