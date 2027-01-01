// fake.ts: the PKFare fake (X-058; plan §4.15, plan key G1-05 with BM6-02; ADR-0015, ADR-0030 item 10): a plain Node
// `http` server on the loopback only that answers PKFare's search, pricing, fare rules and extras pricing from the
// fixtures the recorder wrote (X-056, X-057), for OBE-159's client and the tasks after it; since X-064 (plan key
// BM7-02), PKFare's five order operations from an order store (src/orders.ts); and since X-076 (BM7-02's wallet part),
// WalletBalance and Ticketing's debit from a wallet that a test sets (src/wallet.ts). It never invents a PKFare answer:
// what no recorded file holds and no test scripted is answered with the fake's own error, which carries no PKFare
// `errorCode`. One exception (ADR-0015's of 2026-12-30, the owner's word on the wallet): WalletBalance with a wallet
// set and the B022 of a short wallet answer the documented files of src/documented/ (src/documented.ts), written from
// PKFare's pages and marked as documentation, until a recording of the same entry replaces each.
//
// Every request goes through the same steps:
//   1. the route: the path must be one that a file of the set recorded (`fixture.path`, src/fixture-set.ts); any other
//      path, another version's included, gets the fake's 404 `unknown-path`, and a recorded path of an operation the
//      fake does not serve (ModifyOrderStatus, the sandbox's only, PKF-104) its 501 `not-served`, each naming the path
//      or operation;
//   2. POST only (405), a body of at most MAX_BODY_BYTES (413) that is a JSON object (400);
//   3. the legacy signature with the fake's own synthetic partner id and key (src/sign-check.ts; PKF-004): a missing
//      or wrong one gets the fake's 401 `signature-refused`, never PKFare's B003, which no fact gives for this case;
//   4. an order operation (ORDER_OPERATIONS: PreciseBooking, OrderPricing, Ticketing, OrderDetail, CancelOrder) goes
//      to the order side (src/orders.ts): its own scripts, per order, and the recorded answer of the order's state,
//      filled with the order's values. WalletBalance (WALLET_OPERATIONS) goes to the wallet (src/wallet.ts), which
//      counts the read: its script (`scriptWallet()`), played as X-058's, else the answer of the wallet's state. For the
//      four operations of X-058, the operation's script, if a test set one (`script()`): a recorded file by its
//      scenario, a refusal by code, a slow answer, a time-out or a dropped connection;
//   5. otherwise the operation's default file (the file of the manifest entry of the operation's name; AncillaryPricing,
//      whose entry is missing, answers its one file, the recorded refusal B069), with the status and body as recorded;
//      an operation without one gets the fake's 501 `no-fixture`, naming it.
// A refusal by code answers PKFare's refusal envelope as the set recorded it (HTTP 200, `errorCode`, `errorMsg`): the
// recorded file when the set holds that code for that operation (B009 for Shopping, B069 for AncillaryPricing), else
// the code the test named with the test's message or the fake's own, never a success. Held answers (a slow answer, a
// time-out) wait on the fake's clock (src/clock.ts), so a test moves the clock instead of waiting.
//
// Each request is kept in a short log for tests (`requests()`): method, path (a run of 13 or more digits masked),
// operation, outcome, scenario, PKFare's code, status and times, never a header or a body, so never a partner id or a
// sign. Proposed (lead), made after the owner's go for wave 86 and named in the wave's report, where the owner may
// change it: the fake's error envelope and statuses, the script kinds and their names, the default time-out hold, the
// synthetic partner id and key, and the names of this file's exports.
// 2026-12-16: accepted with the owner's go for wave 87. X-064's additions (the order side's names on the fake, its
// options and its two errors `no-order-number` and `unknown-order`) are Proposed (lead), made after the owner's go for
// wave 92 and named in the wave's report, where the owner may change them.
// 2026-12-23: accepted with the owner's go for wave 93. X-076's additions (the wallet's names on the fake, its option
// `wallet`, the outcome `documented` and the 501 message naming WalletBalance) are Proposed (lead), made after the
// owner's word of 2026-12-30 and named in the wave's report, where the owner may change them.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { SYSTEM_CLOCK, type FakeClock } from "./clock";
import { loadDocumentedSet, type DocumentedSet } from "./documented";
import {
  isOrderOperation,
  isServedOperation,
  loadFixtureSet,
  ORDER_OPERATIONS,
  SERVED_OPERATIONS,
  type FixtureSet,
  type RecordedFixture,
  type ServedOperation,
} from "./fixture-set";
import {
  createOrderSide,
  type FakeOrder,
  type FakeOrderCounts,
  type OrderPlan,
  type OrderScript,
  type OrderScriptOptions,
  type OrderStatusChange,
  type PerOrderOperation,
} from "./orders";
import type { PkfareOperation } from "./record";
import { hasFakeSignature } from "./sign-check";
import {
  createWalletSide,
  isWalletOperation,
  WALLET_OPERATIONS,
  type FakeWallet,
  type FakeWalletCounts,
  type WalletOperation,
  type WalletPlan,
} from "./wallet";

/** The one interface the fake binds to: the loopback (X-058 step 2). */
export const FAKE_HOST = "127.0.0.1";
/** Larger request bodies get the fake's 413. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** The request log keeps the most recent requests only. */
export const MAX_RECORDED_REQUESTS = 1000;
/**
 * How long a scripted time-out holds the connection before the fake drops it without an answer: longer than any
 * time-out of OBE-159's client (ota/backend/src/supply/adapters/pkfare/limits.ts, 60 s at most).
 */
export const TIMEOUT_HOLD_MS = 90_000;
/** The media type of every answer. */
export const FAKE_JSON = "application/json;charset=UTF-8";

/** The fake's own errors: never PKFare answers, so their body has no `errorCode`. */
export const FAKE_ERRORS = Object.freeze({
  invalidTarget: { status: 400, code: "invalid-target" },
  unknownPath: { status: 404, code: "unknown-path" },
  notServed: { status: 501, code: "not-served" },
  methodNotAllowed: { status: 405, code: "method-not-allowed" },
  payloadTooLarge: { status: 413, code: "payload-too-large" },
  invalidJson: { status: 400, code: "invalid-json" },
  signatureRefused: { status: 401, code: "signature-refused" },
  noFixture: { status: 501, code: "no-fixture" },
  internalError: { status: 500, code: "internal-error" },
  /** An order operation's request without its order number (X-064). */
  noOrderNumber: { status: 400, code: "no-order-number" },
  /** An order operation's request whose order number names no order of the fake's store (X-064). */
  unknownOrder: { status: 404, code: "unknown-order" },
} as const);
export type FakeErrorCode = (typeof FAKE_ERRORS)[keyof typeof FAKE_ERRORS]["code"];

/** The body of a fake's own error: `{ "pkfareStub": { "error": <code>, "message": <text> } }`. */
export interface FakeErrorBody {
  readonly pkfareStub: { readonly error: FakeErrorCode; readonly message: string };
}

/** What a test can ask of one operation (X-058 step 4). `delayMs` holds the answer that long on the fake's clock. */
export type FakeScript =
  /** Another recorded file of the operation, by its scenario (`tg-bkk-sin`, `supplier-offline`). */
  | { readonly kind: "fixture"; readonly scenario: string; readonly delayMs?: number }
  /**
   * PKFare's refusal envelope (HTTP 200, `errorCode`, `errorMsg`) with `code`: the recorded file where the set holds
   * that code for the operation, else the code with `message` or the fake's own text. Never `"0"`, a success.
   */
  | { readonly kind: "refusal"; readonly code: string; readonly message?: string; readonly delayMs?: number }
  /** The default answer, held `delayMs` on the fake's clock. */
  | { readonly kind: "slow"; readonly delayMs: number }
  /** No answer: the connection is held, then dropped after `holdMs` (default TIMEOUT_HOLD_MS) on the fake's clock. */
  | { readonly kind: "timeout"; readonly holdMs?: number }
  /** The connection is dropped as soon as the request is read, with no answer. */
  | { readonly kind: "drop" };
export type FakeScriptKind = FakeScript["kind"];

export interface ScriptOptions {
  /** The script answers the next `times` requests of the operation, then the operation answers as before. Default: until cleared. */
  readonly times?: number;
}

/**
 * How a request ended: a recorded or scripted answer, a documented answer (src/documented/, X-076), a hold, a drop, or
 * the fake's own error.
 */
export type FakeOutcome = "fixture" | "refusal" | "documented" | "timeout" | "drop" | "fake-error";

/** One request as the fake saw it. Headers and bodies are never kept. */
export interface FakeRequest {
  readonly method: string;
  /** The path without the query; a run of 13 or more digits is masked to its last 4. */
  readonly path: string;
  /** The operation whose recorded path it is, or `undefined`. */
  readonly operation: PkfareOperation | undefined;
  /** What the fake chose for it, set once the body was read (`timeout` while the connection is held). */
  readonly outcome: FakeOutcome | undefined;
  /** The scenario of the recorded file answered, if any. */
  readonly scenario: string | undefined;
  /** PKFare's `errorCode` answered, or the fake's error code. */
  readonly errorCode: string | undefined;
  /** The status sent; `undefined` while held, after a drop, or when the client went away first. */
  readonly status: number | undefined;
  /** On the fake's clock. */
  readonly receivedAt: Date;
  /** Until the answer, the drop or the client's leaving, on the fake's clock; `undefined` while open. */
  readonly durationMs: number | undefined;
}

export interface PkfareFakeOptions {
  /** TCP port of 127.0.0.1; `0` picks a free one (read it from `port` or `url`). */
  readonly port: number;
  /** The time and the timers of held answers; default the system clock. A test passes a `ManualClock`. */
  readonly clock?: FakeClock | undefined;
  /** The fixtures folder; default the package's `fixtures/`. Ignored when `fixtures` is given. */
  readonly fixtureDir?: string | undefined;
  /** A loaded set to serve. */
  readonly fixtures?: FixtureSet | undefined;
  /** Called once per request when it ended (the CLI prints a line). */
  readonly onResponse?: ((request: FakeRequest) => void) | undefined;
  /** The hold of a new order, from its creation (X-064; default DEFAULT_ORDER_HOLD_MS, two hours, PKF-131). */
  readonly orderHoldMs?: number | undefined;
  /**
   * The wallet from the start (X-076; as `setWallet`). Default none: WalletBalance answers the recorded B207 and
   * Ticketing pays without a balance.
   */
  readonly wallet?: FakeWallet | undefined;
}

export interface PkfareFake {
  /** `http://127.0.0.1:<port>`: the value of `PKFARE_BASE_URL_TEST` for a client under test. */
  readonly url: string;
  readonly host: string;
  readonly port: number;
  /** The set served. */
  readonly fixtures: FixtureSet;
  /** Sets the script of `operation` (replacing its current one). Throws a `TypeError` for a script it cannot play. */
  script(operation: ServedOperation, script: FakeScript, options?: ScriptOptions): void;
  /** Forgets the script of `operation`, or every script. */
  clearScripts(operation?: ServedOperation): void;
  /** The requests, oldest first (copies). */
  requests(): readonly FakeRequest[];
  clearRequests(): void;
  /** Stops listening, drops held answers and open connections, and resolves when the port is free. */
  close(): Promise<void>;
  // The order side (X-064; src/orders.ts).
  /** Sets the script of PreciseBooking's next requests (replacing its current one); no order exists before. */
  scriptBooking(script: OrderScript, options?: OrderScriptOptions): void;
  /** Sets the script of `operation` for the order `orderNum` (replacing its current one). */
  scriptOrder(
    orderNum: string,
    operation: PerOrderOperation,
    script: OrderScript,
    options?: OrderScriptOptions,
  ): void;
  /** A status change of the order: at once, at a clock time, or after a number of OrderDetail reads. */
  changeOrderStatus(orderNum: string, change: OrderStatusChange): void;
  /** The end of the order's hold, which its `lastTktTime` shows; the fake does nothing by itself once it passes. */
  setOrderHoldEnd(orderNum: string, at: Date): void;
  /** Forgets the scripts and pending status changes of one order, or of every order and PreciseBooking. */
  clearOrderScripts(orderNum?: string): void;
  /** The orders, oldest first (copies). */
  orders(): readonly FakeOrder[];
  order(orderNum: string): FakeOrder | undefined;
  /** The requests per order and operation, and those that named no order of the store. */
  orderCounts(): FakeOrderCounts;
  /** Empties the store: every order, its scripts and counters, and PreciseBooking's script. Numbers are not reused. */
  resetOrders(): void;
  // The wallet (X-076; src/wallet.ts).
  /**
   * Sets the wallet (replacing its balance): WalletBalance answers it and an accepted Ticketing debits it. Throws a
   * `TypeError` for a currency that is not three capital letters or an `available` that is not a decimal text of at
   * most WALLET_DECIMALS decimals, 0 or more.
   */
  setWallet(wallet: FakeWallet): void;
  /** Forgets the balance: WalletBalance answers the recorded B207 again and Ticketing pays without a balance. */
  clearWallet(): void;
  /** The wallet (a copy, `available` with exactly WALLET_DECIMALS decimals), or `undefined` while none is set. */
  wallet(): FakeWallet | undefined;
  /** WalletBalance's reads, the debits and the refusals of a short balance. */
  walletCounts(): FakeWalletCounts;
  /** Forgets the balance, WalletBalance's script and the counts. */
  resetWallet(): void;
  /** Sets WalletBalance's script (replacing its current one), played as `script()`'s; `resetWallet` forgets it. */
  scriptWallet(script: FakeScript, options?: ScriptOptions): void;
}

/** A PKFare error code a script may name: letters and digits, never `0` (PKFare's success). */
const REFUSAL_CODE = /^[A-Z0-9]{1,8}$/;
/** A path the fake's messages may quote. */
const QUOTABLE_PATH = /^\/[A-Za-z0-9_./-]{0,200}$/;

type MutableRequest = { -readonly [K in keyof FakeRequest]: FakeRequest[K] };

interface Response {
  readonly status: number;
  readonly body: unknown;
}

/** What the fake does with a request whose body was read. */
type Plan =
  | {
      readonly kind: "respond";
      readonly response: Response;
      readonly delayMs: number;
      readonly outcome: FakeOutcome;
      readonly scenario?: string | undefined;
      readonly errorCode?: string | undefined;
    }
  | { readonly kind: "hold"; readonly holdMs: number }
  | { readonly kind: "drop" };

interface ActiveScript {
  readonly script: FakeScript;
  remaining: number | undefined;
}

/** Why a recorded operation is not served, for the message of its 501 `not-served`. */
const NOT_SERVED_BECAUSE: Readonly<Partial<Record<PkfareOperation, string>>> = {
  ModifyOrderStatus:
    "ModifyOrderStatus works in PKFare's sandbox only (PKF-104); a test changes an order's status with changeOrderStatus (X-064)",
};

/** The fake's plan for an order operation's request, or WalletBalance's, from the order side's or the wallet's. */
function orderPlan(planned: OrderPlan | WalletPlan): Plan {
  switch (planned.kind) {
    case "respond":
      return {
        kind: "respond",
        response: { status: planned.status, body: planned.body },
        delayMs: planned.delayMs,
        outcome: planned.outcome,
        scenario: planned.scenario,
        errorCode: planned.errorCode,
      };
    case "fake-error":
      return { ...fakeError(FAKE_ERRORS[planned.error], planned.message), delayMs: planned.delayMs };
    case "hold":
      return { kind: "hold", holdMs: planned.holdMs ?? TIMEOUT_HOLD_MS };
    case "drop":
      return { kind: "drop" };
  }
}

const maskDigits = (text: string): string =>
  text.replace(/\d{13,}/g, (run) => `${"X".repeat(run.length - 4)}${run.slice(-4)}`);

const quote = (path: string): string => (QUOTABLE_PATH.test(path) ? path : "this path");

function fakeError(
  error: (typeof FAKE_ERRORS)[keyof typeof FAKE_ERRORS],
  message: string,
): Plan & { kind: "respond" } {
  const body: FakeErrorBody = { pkfareStub: { error: error.code, message: `pkfare-stub: ${message}` } };
  return {
    kind: "respond",
    response: { status: error.status, body },
    delayMs: 0,
    outcome: "fake-error",
    errorCode: error.code,
  };
}

const answerOf = (fixture: RecordedFixture, delayMs: number, outcome: FakeOutcome): Plan => ({
  kind: "respond",
  response: { status: fixture.status, body: fixture.body },
  delayMs,
  outcome,
  scenario: fixture.scenario,
  errorCode: fixture.errorCode,
});

function nonNegativeMs(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${what} must be a whole number of milliseconds, 0 or more`);
  }
  return value;
}

/** Reads the body as UTF-8; past MAX_BODY_BYTES it keeps draining the request but returns `undefined`. */
function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let ended = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      ended = true;
      resolve(size <= MAX_BODY_BYTES ? Buffer.concat(chunks).toString("utf8") : undefined);
    });
    req.on("error", reject);
    req.on("close", () => {
      if (!ended) {
        reject(new Error("the client closed the connection before the request body ended"));
      }
    });
  });
}

function snapshot(record: MutableRequest): FakeRequest {
  return Object.freeze({ ...record, receivedAt: new Date(record.receivedAt.getTime()) });
}

/**
 * Starts the fake on `127.0.0.1:<port>` and resolves when it listens. The fixture set is loaded first, so a broken
 * manifest or file fails here (`FixtureSetError`), not on the first request.
 */
export async function createPkfareFake(options: PkfareFakeOptions): Promise<PkfareFake> {
  const clock = options.clock ?? SYSTEM_CLOCK;
  const fixtures = options.fixtures ?? loadFixtureSet(options.fixtureDir);
  const documented: DocumentedSet = loadDocumentedSet();
  const scripts = new Map<ServedOperation, ActiveScript>();
  const walletSide = createWalletSide({ fixtures, documented, wallet: options.wallet });
  const orderSide = createOrderSide({ fixtures, clock, holdMs: options.orderHoldMs, wallet: walletSide });
  const recorded: MutableRequest[] = [];
  /** Cancels of the held answers and holds. */
  const held = new Set<() => void>();

  const servedPaths = (): string => {
    const served = [...SERVED_OPERATIONS, ...ORDER_OPERATIONS, ...WALLET_OPERATIONS].flatMap((operation) => {
      const path = fixtures.fixturesOf(operation)[0]?.path;
      return path === undefined ? [] : [`${operation} at ${path}`];
    });
    return served.length === 0 ? "no operation" : served.join(", ");
  };

  const checkScript = (operation: ServedOperation | WalletOperation, script: FakeScript): void => {
    const own = fixtures.fixturesOf(operation);
    if (own.length === 0) {
      throw new TypeError(`${operation} has no recorded file in the set, so no path of the fake answers it`);
    }
    switch (script.kind) {
      case "fixture":
        if (!own.some((fixture) => fixture.scenario === script.scenario)) {
          throw new TypeError(
            `${operation} has no recorded file of that scenario; its scenarios: ${own.map((f) => f.scenario).join(", ")}`,
          );
        }
        nonNegativeMs(script.delayMs ?? 0, "delayMs");
        return;
      case "refusal":
        if (!REFUSAL_CODE.test(script.code) || /^0+$/.test(script.code)) {
          throw new TypeError(
            "a refusal needs a PKFare error code of capital letters and digits (B009); 0 is a success, which the fake never invents",
          );
        }
        if (script.message !== undefined && (typeof script.message !== "string" || script.message === "")) {
          throw new TypeError("a refusal's message must be a non-empty text");
        }
        nonNegativeMs(script.delayMs ?? 0, "delayMs");
        return;
      case "slow":
        nonNegativeMs(script.delayMs, "delayMs");
        return;
      case "timeout":
        if (script.holdMs !== undefined && nonNegativeMs(script.holdMs, "holdMs") === 0) {
          throw new TypeError("holdMs must be more than 0");
        }
        return;
      case "drop":
        return;
      default:
        throw new TypeError("unknown script kind; use fixture, refusal, slow, timeout or drop");
    }
  };

  const timesOf = (scriptOptions: ScriptOptions): number | undefined => {
    const times = scriptOptions.times;
    if (times !== undefined && (!Number.isInteger(times) || times < 1)) {
      throw new TypeError("times must be a whole number, 1 or more");
    }
    return times;
  };

  const script = (operation: ServedOperation, next: FakeScript, scriptOptions: ScriptOptions = {}): void => {
    if (!isServedOperation(operation)) {
      throw new TypeError(`the fake serves ${SERVED_OPERATIONS.join(", ")} only`);
    }
    checkScript(operation, next);
    scripts.set(operation, { script: next, remaining: timesOf(scriptOptions) });
  };

  const takeScript = (operation: ServedOperation): FakeScript | undefined => {
    const active = scripts.get(operation);
    if (active === undefined) {
      return undefined;
    }
    if (active.remaining !== undefined) {
      active.remaining -= 1;
      if (active.remaining <= 0) {
        scripts.delete(operation);
      }
    }
    return active.script;
  };

  const defaultPlan = (operation: ServedOperation, delayMs: number): Plan => {
    const fixture = fixtures.defaultOf(operation);
    if (fixture === undefined) {
      const missing = fixtures.missing
        .filter((entry) => entry.operation === operation)
        .map((entry) => entry.entry);
      const scenarios = fixtures.fixturesOf(operation).map((f) => f.scenario);
      return {
        ...fakeError(
          FAKE_ERRORS.noFixture,
          `${operation} has no fixture to answer with` +
            (missing.length > 0 ? ` (the manifest lists ${missing.join(", ")} as missing)` : "") +
            (scenarios.length > 0
              ? `; a test may script one of its recorded scenarios: ${scenarios.join(", ")}`
              : ""),
        ),
        delayMs,
      };
    }
    return answerOf(fixture, delayMs, "fixture");
  };

  /** `scripted` played for `operation`; `answer` gives the operation's answer without a script, held `delayMs`. */
  const scriptedPlan = (
    operation: ServedOperation | WalletOperation,
    scripted: FakeScript,
    answer: (delayMs: number) => Plan,
  ): Plan => {
    switch (scripted.kind) {
      case "fixture": {
        const fixture = fixtures.fixturesOf(operation).find((f) => f.scenario === scripted.scenario);
        // checkScript made sure it exists; should the set change under a script, the default rule answers.
        return fixture === undefined
          ? answer(scripted.delayMs ?? 0)
          : answerOf(fixture, scripted.delayMs ?? 0, "fixture");
      }
      case "refusal": {
        const recordedRefusal = fixtures
          .fixturesOf(operation)
          .find((fixture) => fixture.errorCode === scripted.code && fixture.status === 200);
        if (recordedRefusal !== undefined) {
          return answerOf(recordedRefusal, scripted.delayMs ?? 0, "refusal");
        }
        return {
          kind: "respond",
          response: {
            status: 200,
            body: {
              errorCode: scripted.code,
              errorMsg: scripted.message ?? `pkfare-stub: refusal ${scripted.code} scripted by the test`,
            },
          },
          delayMs: scripted.delayMs ?? 0,
          outcome: "refusal",
          errorCode: scripted.code,
        };
      }
      case "slow":
        return answer(scripted.delayMs);
      case "timeout":
        return { kind: "hold", holdMs: scripted.holdMs ?? TIMEOUT_HOLD_MS };
      case "drop":
        return { kind: "drop" };
    }
  };

  /** Steps 1 to 5 of the header comment, for a request whose body has been read. */
  const plan = (
    req: IncomingMessage,
    path: string,
    body: string | undefined,
    record: MutableRequest,
  ): Plan => {
    const route = fixtures.route(path);
    if (route === undefined) {
      return fakeError(
        FAKE_ERRORS.unknownPath,
        `no file of the fixture set recorded ${quote(record.path)}; the fake serves the recorded paths only ` +
          `(${servedPaths()}) and maps no other version's path onto them`,
      );
    }
    const operation = route.operation;
    record.operation = operation;
    if (!isServedOperation(operation) && !isOrderOperation(operation) && !isWalletOperation(operation)) {
      return fakeError(
        FAKE_ERRORS.notServed,
        `${operation} (${route.path}) is recorded but not served: the fake answers ` +
          `${SERVED_OPERATIONS.join(", ")} (X-058), ${ORDER_OPERATIONS.join(", ")} (X-064) and ` +
          `${WALLET_OPERATIONS.join(", ")} (X-076)` +
          (NOT_SERVED_BECAUSE[operation] === undefined ? "" : `; ${NOT_SERVED_BECAUSE[operation]}`),
      );
    }
    if (req.method !== "POST") {
      return fakeError(FAKE_ERRORS.methodNotAllowed, `${operation} takes POST only`);
    }
    if (body === undefined) {
      return fakeError(FAKE_ERRORS.payloadTooLarge, `the fake accepts bodies up to ${MAX_BODY_BYTES} bytes`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body) as unknown;
    } catch {
      return fakeError(FAKE_ERRORS.invalidJson, `${operation} takes a JSON object`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fakeError(FAKE_ERRORS.invalidJson, `${operation} takes a JSON object`);
    }
    if (!hasFakeSignature(parsed)) {
      return fakeError(
        FAKE_ERRORS.signatureRefused,
        "the legacy sign is missing or does not match the fake's synthetic partner id and key " +
          "(FAKE_PARTNER_ID, FAKE_PARTNER_KEY of @velexis/pkfare-stub; PKF-004)",
      );
    }
    if (isOrderOperation(operation)) {
      return orderPlan(orderSide.plan(operation, parsed as Record<string, unknown>));
    }
    if (isWalletOperation(operation)) {
      const walletScript = walletSide.read();
      const walletAnswer = (delayMs: number): Plan => orderPlan(walletSide.answer(delayMs));
      return walletScript === undefined
        ? walletAnswer(0)
        : scriptedPlan(operation, walletScript, walletAnswer);
    }
    const scripted = takeScript(operation);
    const answer = (delayMs: number): Plan => defaultPlan(operation, delayMs);
    return scripted === undefined ? answer(0) : scriptedPlan(operation, scripted, answer);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const receivedAt = clock.now();
    const target = req.url ?? "/";
    let url: URL | undefined;
    try {
      url = new URL(target, "http://pkfare-stub.invalid");
    } catch {
      url = undefined;
    }
    const path = url === undefined ? (target.split("?")[0] ?? "") : url.pathname;
    const record: MutableRequest = {
      method: req.method ?? "",
      path: maskDigits(path),
      operation: undefined,
      outcome: undefined,
      scenario: undefined,
      errorCode: undefined,
      status: undefined,
      receivedAt,
      durationMs: undefined,
    };
    recorded.push(record);
    if (recorded.length > MAX_RECORDED_REQUESTS) {
      recorded.shift();
    }
    let done = false;
    const finish = (): void => {
      if (done) {
        return;
      }
      done = true;
      record.durationMs = Math.max(0, clock.now().getTime() - receivedAt.getTime());
      options.onResponse?.(snapshot(record));
    };
    res.on("close", finish);

    const send = (planned: Plan & { kind: "respond" }): void => {
      if (res.headersSent || res.destroyed) {
        return;
      }
      const payload = JSON.stringify(planned.response.body);
      res.sendDate = false;
      const headers: Record<string, string | number> = {
        "content-type": FAKE_JSON,
        "content-length": Buffer.byteLength(payload),
        "cache-control": "no-store",
        date: clock.now().toUTCString(),
      };
      if (planned.errorCode === FAKE_ERRORS.methodNotAllowed.code) {
        headers["allow"] = "POST";
      }
      res.writeHead(planned.response.status, headers);
      res.end(payload);
      record.status = planned.response.status;
    };
    const drop = (): void => {
      res.destroy();
    };
    const later = (ms: number, action: () => void): void => {
      const cancel = (): void => clock.clearTimeout(timer);
      const timer = clock.setTimeout(() => {
        if (held.delete(cancel)) {
          action();
        }
      }, ms);
      held.add(cancel);
      res.on("close", () => {
        if (held.delete(cancel)) {
          cancel();
        }
      });
    };

    try {
      const body = await readBody(req);
      const planned: Plan =
        url === undefined
          ? fakeError(FAKE_ERRORS.invalidTarget, "the request target is not a URL")
          : plan(req, url.pathname, body, record);
      if (planned.kind === "drop") {
        record.outcome = "drop";
        drop();
      } else if (planned.kind === "hold") {
        record.outcome = "timeout";
        later(planned.holdMs, drop);
      } else {
        record.outcome = planned.outcome;
        record.scenario = planned.scenario;
        record.errorCode = planned.errorCode;
      }
      if (planned.kind !== "respond") {
        return;
      }
      if (planned.delayMs > 0) {
        later(planned.delayMs, () => send(planned));
      } else {
        send(planned);
      }
    } catch (error) {
      const failed = fakeError(
        FAKE_ERRORS.internalError,
        error instanceof Error ? error.name : "an unexpected error",
      );
      record.outcome = failed.outcome;
      record.errorCode = failed.errorCode;
      send(failed);
    }
  };

  const server = createServer((req, res) => {
    // `handle` answers every error itself; should answering fail too, drop the connection rather than crash the
    // process (and with it the test runner that started the fake in-process).
    handle(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, FAKE_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;

  let closing: Promise<void> | undefined;
  return Object.freeze({
    url: `http://${FAKE_HOST}:${port}`,
    host: FAKE_HOST,
    port,
    fixtures,
    script,
    clearScripts: (operation?: ServedOperation) => {
      if (operation === undefined) {
        scripts.clear();
      } else {
        scripts.delete(operation);
      }
    },
    requests: () => recorded.map(snapshot),
    clearRequests: () => {
      recorded.length = 0;
    },
    scriptBooking: orderSide.scriptBooking,
    scriptOrder: orderSide.scriptOrder,
    changeOrderStatus: orderSide.changeOrderStatus,
    setOrderHoldEnd: orderSide.setOrderHoldEnd,
    clearOrderScripts: orderSide.clearOrderScripts,
    orders: orderSide.orders,
    order: orderSide.order,
    orderCounts: orderSide.orderCounts,
    resetOrders: orderSide.resetOrders,
    setWallet: walletSide.setWallet,
    clearWallet: walletSide.clearWallet,
    wallet: walletSide.wallet,
    walletCounts: walletSide.walletCounts,
    resetWallet: walletSide.resetWallet,
    scriptWallet: (next: FakeScript, scriptOptions: ScriptOptions = {}) => {
      checkScript("WalletBalance", next);
      walletSide.setScript(next, timesOf(scriptOptions));
    },
    close: () => {
      closing ??= new Promise<void>((resolve, reject) => {
        for (const cancel of held) {
          cancel();
        }
        held.clear();
        server.close((error) => (error === undefined ? resolve() : reject(error)));
        server.closeAllConnections();
      });
      return closing;
    },
  });
}
