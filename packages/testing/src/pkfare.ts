// @velexis/testing/pkfare (OBE-160 step 7; ADR-0022 item 5, ADR-0015, plan §4.15): starts the PKFare fake of
// tools/pkfare-stub (X-058) in-process, on a free port of 127.0.0.1, as @velexis/testing/amadeus starts the Amadeus stub.
//
//   const fake = await startPkfareFake();                            // http://127.0.0.1:<free port>, in beforeAll
//   app = await startApi({ env: { PKFARE_BASE_URL_TEST: fake.url } });
//   fake.script("Shopping", { kind: "refusal", code: "B009" }, { times: 1 });
//   expect(fake.requests().at(-1)).toMatchObject({ operation: "Shopping", outcome: "refusal", errorCode: "B009" });
//   await fake.stop();                                               // in afterAll: frees the port
//
// The fake itself (the routes by recorded path, the legacy signature with its own synthetic partner id and key, the
// recorded answers, the scripts) stays in tools/pkfare-stub (@velexis/pkfare-stub, its README). It is a devDependency
// of this package, never a runtime one (ADR-0022 item 2): this module only wraps `createPkfareFake` and re-exports the
// names a test needs, so a package that uses @velexis/testing/pkfare does not list the fake itself (an app never names
// the fake's package: tools/pkfare-stub/test/cli.test.ts, X-058 AC4).
//
// `withAddedFixtures` serves answers a test derives at run time from the recorded ones, beside the recorded set (an
// answer without solutions, a solution without a member a reader needs): each under a scenario of its own on its
// operation's recorded path, never the operation's default answer, and never written under `fixtures/`. The test names
// them as derived; nothing claims them as PKFare's.
//
// Proposed (lead), made after the owner's go for wave 87 and named in the wave's report, where the owner may change it:
// the names of this module's exports, `withAddedFixtures` and its checks, and the re-exports beside those the block
// lists (`fakeAuthentication`, `loadFixtureSet`, `FIXTURE_DIR` and the set's types).
// 2026-12-17: accepted with the owner's go for wave 88.
//
// 2026-12-22 (OBE-169; the owner's answer of 2026-12-22, "Yes, OBE-169's files (Recommended)"): a running fake
// also passes through what OBE-169's tests need of X-064's order side (tools/pkfare-stub/src/orders.ts), under the
// fake's own names: PreciseBooking's scripts (`scriptBooking`: a recorded file by its scenario, a refusal by code, a
// slow answer, a lost answer before or after the fake's write), `clearOrderScripts`, the order store (`orders`), its
// counters per order and operation and of the requests that named no order (`orderCounts`), and `resetOrders`, with
// their types re-exported. Nothing of before is removed or changes meaning (the lead's ruling (b) of OBE-169's go note
// of 2026-12-22). Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the
// owner may change it: which members pass through. 2026-12-23: accepted with the owner's go for wave 93.
//
// 2027-01-01 (OBE-170; the owner's answer "K: OBE-170; J: OBE-180 (Recommended)" of 2026-12-24 put this file in OBE-170's
// Files): a running fake also passes through X-076's wallet (tools/pkfare-stub/src/wallet.ts), under the fake's own
// names: `setWallet` (the balance WalletBalance answers from its documented file, and Ticketing debits), `clearWallet`
// (PKFare's recorded B207 again), `wallet`, `walletCounts` (WalletBalance's reads, the debits and the refusals of a
// short balance), `resetWallet` and `scriptWallet` (WalletBalance's script, as `script()`'s), with the types
// `FakeWallet` and `FakeWalletCounts` re-exported. Nothing of before is removed or changes meaning. Proposed (lead),
// made after the owner's word of 2026-12-30 and named in the wave's report, where the owner may change it: which
// members pass through.
import {
  createPkfareFake,
  FAKE_PARTNER_ID,
  FAKE_PARTNER_KEY,
  fakeAuthentication,
  FIXTURE_DIR,
  loadFixtureSet,
  ManualClock,
  SERVED_OPERATIONS,
  TIMEOUT_HOLD_MS,
  type FakeClock,
  type FakeOutcome,
  type FakeRequest,
  type FakeScript,
  type FakeScriptKind,
  type FixtureRoute,
  type FixtureSet,
  type FakeOrder,
  type FakeOrderCounts,
  type FakeWallet,
  type FakeWalletCounts,
  type OrderOperationCounts,
  type OrderScript,
  type OrderScriptKind,
  type OrderScriptOptions,
  type PkfareOperation,
  type RecordedFixture,
  type ScriptOptions,
  type ServedOperation,
} from "@velexis/pkfare-stub";

export {
  FAKE_PARTNER_ID,
  FAKE_PARTNER_KEY,
  fakeAuthentication,
  FIXTURE_DIR,
  loadFixtureSet,
  ManualClock,
  SERVED_OPERATIONS,
  TIMEOUT_HOLD_MS,
  type FakeClock,
  type FakeOutcome,
  type FakeScript,
  type FakeScriptKind,
  type FixtureSet,
  type PkfareOperation,
  type RecordedFixture,
  type ScriptOptions,
  type ServedOperation,
  // X-064's order side (OBE-169).
  type FakeOrder,
  type FakeOrderCounts,
  type OrderOperationCounts,
  type OrderScript,
  type OrderScriptKind,
  type OrderScriptOptions,
  // X-076's wallet (OBE-170).
  type FakeWallet,
  type FakeWalletCounts,
};

/**
 * One request as the fake saw it, oldest first in `requests()`: `method`, `path` (a run of 13 or more digits masked),
 * `operation`, `outcome`, `scenario`, `errorCode`, `status`, `receivedAt` and `durationMs`. Headers and bodies are never
 * kept, so a partner id or a sign never lands in a test's output.
 */
export type PkfareFakeRequest = FakeRequest;

export interface StartPkfareFakeOptions {
  /** TCP port on 127.0.0.1; default `0`, a free one (read it from `url` or `port`). */
  readonly port?: number | undefined;
  /** The time and the timers of held answers; default the system clock. A `ManualClock` holds them until moved. */
  readonly clock?: FakeClock | undefined;
  /** The fixtures folder; default the fake's recorded set. Ignored when `fixtures` is given. */
  readonly fixtureDir?: string | undefined;
  /** A loaded set to serve (`loadFixtureSet`, `withAddedFixtures`). */
  readonly fixtures?: FixtureSet | undefined;
}

/** A running fake. Call `stop()` when the test file ends (`afterAll`), or the port stays taken. */
export interface PkfareFake {
  /** `http://127.0.0.1:<port>`: the value of `PKFARE_BASE_URL_TEST` for the code under test. */
  readonly url: string;
  readonly port: number;
  /** The set served. */
  readonly fixtures: FixtureSet;
  /** The requests, oldest first, at most the last 1000 (copies: later requests do not change them). */
  requests(): readonly PkfareFakeRequest[];
  /** Empties the request log, for a test that asserts on its own requests only. */
  clearRequests(): void;
  /**
   * The script of `operation` from now on (replacing its current one): a recorded file by its scenario, a refusal by
   * code, a slow answer, a time-out or a dropped connection; `{ times }` limits it to the next requests. A script the
   * fake cannot play throws a `TypeError` here.
   */
  script(operation: ServedOperation, script: FakeScript, options?: ScriptOptions): void;
  /** Forgets the script of `operation`, or every script. */
  clearScripts(operation?: ServedOperation): void;
  /**
   * X-064's order side (OBE-169): the script of PreciseBooking's next requests (replacing its current one), a recorded
   * file by its scenario, a refusal by code, a slow answer, or a lost answer before or after the fake's write
   * (`afterWrite`); `{ times }` limits it. A script the fake cannot play throws a `TypeError` here.
   */
  scriptBooking(script: OrderScript, options?: OrderScriptOptions): void;
  /** Forgets the scripts and pending status changes of one order, or of every order and PreciseBooking. */
  clearOrderScripts(orderNum?: string): void;
  /** The orders of the fake's store, oldest first (copies). */
  orders(): readonly FakeOrder[];
  /**
   * The requests per order and operation, and those that named no order of the store (a PreciseBooking that booked
   * none).
   */
  orderCounts(): FakeOrderCounts;
  /** Empties the store: every order, its scripts and counters, and PreciseBooking's script. Numbers are not reused. */
  resetOrders(): void;
  /**
   * X-076's wallet (OBE-170): sets the balance (replacing it), which WalletBalance answers from its documented file and
   * an accepted Ticketing debits. Throws a `TypeError` for a currency that is not three capital letters or an `available`
   * that is not a decimal text of at most two decimals, 0 or more.
   */
  setWallet(wallet: FakeWallet): void;
  /** Forgets the balance: WalletBalance answers PKFare's recorded B207 again, and Ticketing pays without a balance. */
  clearWallet(): void;
  /** The wallet (a copy, `available` with two decimals), or `undefined` while none is set. */
  wallet(): FakeWallet | undefined;
  /** WalletBalance's reads, the debits and the refusals of a short balance, since the start or `resetWallet()`. */
  walletCounts(): FakeWalletCounts;
  /** Forgets the balance, WalletBalance's script and the counts. */
  resetWallet(): void;
  /** WalletBalance's script (replacing its current one), played as `script()`'s; `resetWallet` forgets it. */
  scriptWallet(script: FakeScript, options?: ScriptOptions): void;
  /**
   * Stops listening, drops held answers and every open connection, and resolves when the port is free again.
   * Idempotent: a second call returns the same promise.
   */
  stop(): Promise<void>;
}

/**
 * Starts the PKFare fake in this process on `127.0.0.1:<port>` (a free port by default) and resolves when it listens.
 * The set is loaded first, so a broken one fails here, not on the first request. Every fake has its own scripts and
 * request log.
 */
export async function startPkfareFake({
  port = 0,
  clock,
  fixtureDir,
  fixtures,
}: StartPkfareFakeOptions = {}): Promise<PkfareFake> {
  // The options are picked one by one, so the fake always binds the loopback interface (the fake's only host).
  const fake = await createPkfareFake({ port, clock, fixtureDir, fixtures });
  let stopped: Promise<void> | undefined;
  return Object.freeze({
    url: fake.url,
    port: fake.port,
    fixtures: fake.fixtures,
    requests: () => fake.requests(),
    clearRequests: () => fake.clearRequests(),
    script: (operation: ServedOperation, script: FakeScript, options?: ScriptOptions) =>
      fake.script(operation, script, options),
    clearScripts: (operation?: ServedOperation) => fake.clearScripts(operation),
    scriptBooking: (script: OrderScript, options?: OrderScriptOptions) => fake.scriptBooking(script, options),
    clearOrderScripts: (orderNum?: string) => fake.clearOrderScripts(orderNum),
    orders: () => fake.orders(),
    orderCounts: () => fake.orderCounts(),
    resetOrders: () => fake.resetOrders(),
    setWallet: (wallet: FakeWallet) => fake.setWallet(wallet),
    clearWallet: () => fake.clearWallet(),
    wallet: () => fake.wallet(),
    walletCounts: () => fake.walletCounts(),
    resetWallet: () => fake.resetWallet(),
    scriptWallet: (script: FakeScript, options?: ScriptOptions) => fake.scriptWallet(script, options),
    stop: () => (stopped ??= fake.close()),
  });
}

/**
 * `base` with the fixtures of `added` beside its own (see the file header): each on its operation's recorded path, under
 * a scenario the operation's files do not use, and never the operation's default answer (`defaultOf` stays the set's).
 * Throws a `TypeError` for an added fixture of an operation the set has no file of, on another path, with a taken
 * scenario, or with a manifest entry.
 */
export function withAddedFixtures(base: FixtureSet, added: readonly RecordedFixture[]): FixtureSet {
  const fixtures: RecordedFixture[] = [...base.fixtures];
  for (const fixture of added) {
    const own = fixtures.filter((other) => other.operation === fixture.operation);
    const path = own[0]?.path;
    if (path === undefined) {
      throw new TypeError(
        `${fixture.operation} has no recorded file in the set to add a derived answer beside`,
      );
    }
    if (fixture.path !== path) {
      throw new TypeError(
        `${fixture.file}: a derived ${fixture.operation} answer goes on its recorded path ${path}`,
      );
    }
    if (own.some((other) => other.scenario === fixture.scenario)) {
      throw new TypeError(
        `${fixture.file}: ${fixture.operation} already has a file of the scenario ${fixture.scenario}`,
      );
    }
    if (fixture.entry !== null) {
      throw new TypeError(`${fixture.file}: a derived answer is no entry of the manifest`);
    }
    fixtures.push(Object.freeze({ ...fixture }));
  }
  const frozen = Object.freeze(fixtures);
  const fixturesOf = (operation: PkfareOperation): readonly RecordedFixture[] =>
    frozen.filter((fixture) => fixture.operation === operation);
  return Object.freeze({
    dir: base.dir,
    fixtures: frozen,
    missing: base.missing,
    route: (path: string): FixtureRoute | undefined => {
      const route = base.route(path);
      return route === undefined
        ? undefined
        : Object.freeze({
            ...route,
            fixtures: Object.freeze(frozen.filter((fixture) => fixture.path === path)),
          });
    },
    paths: () => base.paths(),
    fixturesOf,
    defaultOf: (operation: PkfareOperation) => base.defaultOf(operation),
  });
}
