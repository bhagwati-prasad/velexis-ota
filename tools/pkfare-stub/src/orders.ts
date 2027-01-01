// orders.ts: the order side of the PKFare fake (X-064; plan §4.10 and §4.15, plan key BM7-02, whose wallet part is
// X-076's, src/wallet.ts; ADR-0030 item 10). An order store in memory and the five order operations: PreciseBooking,
// OrderPricing, Ticketing, OrderDetail and CancelOrder. src/fake.ts routes their recorded paths here once a request has
// passed its route, method, body and signature checks (X-058); this file holds no HTTP. Since X-076 every pay write of
// Ticketing goes through `pay`, which asks the fake's wallet first.
//
// It never invents a PKFare answer. Each answer is a recorded file of X-057's set: the file of the operation and the
// order's state, filled with the stored order's own values; where the set holds none, the fake's own `no-fixture`
// error names the gap. The rulings it follows are those of X-064's go note of 2026-12-22 (docs/mvp/plans/
// foundation-tasks.md, "Note (2026-12-22, the go for wave 92)", point (3)); their letters are cited below. One
// exception since X-076 (ADR-0015's of 2026-12-30, the owner's word on the wallet): a wallet too short for the debit
// answers Ticketing's refusal B022 from its documented file (src/documented/), until a recording of the entry
// "refusal B022" replaces it.
//
//   - The store. An accepted PreciseBooking creates an order: the fake's own number, the amounts of the recorded answer
//     it served, the status TO_BE_PAID and a hold end on the fake's clock, its creation plus a hold that a test may set,
//     two hours by default (ruling (c); PKF-131's one observation; PKF-044 stays assumed). After the hold end the fake
//     does nothing by itself: a test scripts what PKFare does then.
//   - The states (ruling (d)). Ticketing of a TO_BE_PAID order pays it (ISS_PRC). With no wallet set it pays without
//     a balance, as the sandbox did while WalletBalance answered B207 (step 4; PKF-127); with a wallet set (X-076) it
//     pays only when the wallet covers the answer's `payAmount`, which it then debits once, and a shorter wallet
//     answers B022 and writes nothing (src/wallet.ts). Its second Ticketing answers the recorded B001 (PKF-128).
//     CancelOrder of a TO_BE_PAID order cancels it (CNCL, PKF-045); of a cancelled one the recorded B041, of a paid one
//     the recorded B042 (PKF-129). OrderPricing answers a TO_BE_PAID order; OrderDetail answers the recorded file of
//     the order's status (TO_BE_PAID, ISS_PRC, ISSED, CNCL). Any other pair has no recorded answer (OrderPricing of a
//     paid order: B112 was met in timing lines only, PKF-052): `no-fixture`.
//   - The fill (ruling (b)). The fake writes its order number over the recorded one, the order's status, its amounts,
//     its hold end in `lastTktTime` (OrderPricing's and OrderDetail's, PKF-131) and its paid time; every other member
//     stays as recorded and scrubbed, and no member is added. The amounts are recorded values, never computed: those
//     of the recorded PreciseBooking answer that booked the order, then those of the recorded answers of the same
//     recorded order, or of a recorded order booked at the same amounts (PKF-132), for the members the booking answer
//     lacks (Ticketing's `orderAmount`, OrderDetail's `buyerAmount`). The same preference picks the recorded file
//     where the set holds two for one state. The recorded order a file belongs to is known by the order number it
//     recorded; that number stays inside this file and never reaches an answer, a view or the request log.
//   - The order number (ruling (b)). 18 digits, the length of every recorded `orderNum`, starting with 1: outside 2 to
//     6, so `holdsCardNumber` of @velexis/logger never takes it for a card number. A sequence per fake, never reused
//     after `resetOrders`, so the same calls give the same numbers on every run.
//   - Scripts (step 5; ruling (g)). PreciseBooking's apply to its next requests, as X-058's scripts do; the others are
//     set per order by its number. A refusal by code (the recorded file where the set holds that code for the
//     operation, else the envelope with the test's code: B022 and B024 are scripted codes, ruling (e)); a recorded
//     file by its scenario; a slow answer; a lost answer, before the fake applies the write or after it; a status
//     change at a clock time or after a number of OrderDetail reads; the end of the hold. A status change names its
//     target by an OrderDetail scenario of the set (`issued`, `cancelled`), or names a state that no recording shows
//     (`issued-without-tickets`, `rejected`), whose answers are `no-fixture`, the same on every run (ruling (f)).
//   - Counters (step 6; ruling (h)): the requests per order and operation, by the fake's order numbers, and those that
//     named no order of the store, so that a test can prove that no second write arrived.
//
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// the names of this file's exports; the order number's form `1` + 17 digits; that a scripted recorded file keeps its
// own status and amounts (so that a test can break the money rules of plan §4.10 with recorded answers) while it gets
// the order's number and times; that a write is applied from TO_BE_PAID only; that `afterReads` counts OrderDetail
// requests; that a status change into a paid state sets the paid time of an unpaid order; the fake's errors
// `no-order-number` and `unknown-order`; and the preference by recorded order and by booked amounts above.
// 2026-12-23: accepted with the owner's go for wave 93.
import type { FakeClock } from "./clock";
import { ORDER_OPERATIONS, type FixtureSet, type OrderOperation, type RecordedFixture } from "./fixture-set";
import type { WalletSide } from "./wallet";

/** The default hold of an order: its creation plus two hours (ruling (c); PKF-131). */
export const DEFAULT_ORDER_HOLD_MS = 2 * 60 * 60 * 1000;

/** The operations whose scripts a test sets per order, by its number (ruling (g)). */
export type PerOrderOperation = Exclude<OrderOperation, "PreciseBooking">;

/** The operations that write: PreciseBooking creates an order, Ticketing pays it, CancelOrder cancels it. */
export const ORDER_WRITE_OPERATIONS = Object.freeze([
  "PreciseBooking",
  "Ticketing",
  "CancelOrder",
] as const satisfies readonly OrderOperation[]);

/**
 * The states a status change may name although no recorded answer shows them (step 5's "issued without them" and
 * "rejected"; ruling (f)): the order's answers are then the fake's `no-fixture` error, naming the gap.
 */
export const UNRECORDED_ORDER_STATES = Object.freeze(["issued-without-tickets", "rejected"] as const);
export type UnrecordedOrderState = (typeof UNRECORDED_ORDER_STATES)[number];

const UNRECORDED_GAPS: Readonly<
  Record<UnrecordedOrderState, { readonly text: string; readonly missing: readonly string[] }>
> = {
  "issued-without-tickets": {
    text: "no recorded answer shows an issued order without ticket numbers",
    missing: [],
  },
  rejected: {
    text: "no recorded answer shows a final rejected order (RSV_FAIL or CNCL_REIMED, PKF-065)",
    missing: ["OrderDetail RSV_FAIL", "OrderDetail CNCL_REIMED"],
  },
};

/** What a test can ask of an order operation (step 5). `delayMs` holds the answer that long on the fake's clock. */
export type OrderScript =
  /** Another recorded file of the operation, by its scenario; it keeps its own status and amounts. */
  | { readonly kind: "fixture"; readonly scenario: string; readonly delayMs?: number }
  /** PKFare's refusal envelope with `code`: the recorded file where the set holds that code, else the test's code. */
  | { readonly kind: "refusal"; readonly code: string; readonly message?: string; readonly delayMs?: number }
  /** The answer the fake would give, held `delayMs` on the fake's clock (its write is applied at once). */
  | { readonly kind: "slow"; readonly delayMs: number }
  /**
   * A lost answer: the connection is held, then dropped after `holdMs` (default the fake's TIMEOUT_HOLD_MS). With
   * `afterWrite` the fake first applies the write its answer would have applied (PreciseBooking, Ticketing, CancelOrder).
   */
  | { readonly kind: "timeout"; readonly holdMs?: number; readonly afterWrite?: boolean }
  /** A lost answer: the connection is dropped as soon as the request is read; `afterWrite` as for `timeout`. */
  | { readonly kind: "drop"; readonly afterWrite?: boolean };
export type OrderScriptKind = OrderScript["kind"];

/** A status change of one order (step 5). Without `at` and `afterReads` it applies at once. */
export interface OrderStatusChange {
  /**
   * The target: an OrderDetail scenario of the set the fake serves (`issued`, `cancelled`, or one a test added with
   * `withAddedFixtures` of @velexis/testing/pkfare), whose recorded status the order takes and whose file its
   * OrderDetail answers; or a state no recording shows (UNRECORDED_ORDER_STATES).
   */
  readonly to: string;
  /** The change applies once the fake's clock reaches this time. */
  readonly at?: Date;
  /** The change applies once the order's OrderDetail has answered this many reads after it was set. */
  readonly afterReads?: number;
}

/** One order as the store holds it (copies). */
export interface FakeOrder {
  /** The fake's own number: 18 digits, starting with 1. */
  readonly orderNum: string;
  /**
   * PKFare's status: TO_BE_PAID when booked, ISS_PRC once paid, CNCL once cancelled, or the recorded status of the
   * OrderDetail scenario a status change named; `undefined` in a state no recording shows (`unrecordedState`).
   */
  readonly status: string | undefined;
  readonly unrecordedState: UnrecordedOrderState | undefined;
  /** The scenario of the recorded PreciseBooking answer that booked it (`success`, `order-paid-cancel`). */
  readonly bookedAs: string;
  /** On the fake's clock. */
  readonly createdAt: Date;
  readonly holdEnd: Date;
  readonly paidAt: Date | undefined;
  /** The amount members of the recorded answers it was booked with (`currency`, `adtFare`, `orderAmount`, …). */
  readonly amounts: Readonly<Record<string, number | string>>;
}

export type OrderOperationCounts = Readonly<Record<OrderOperation, number>>;

/** The requests of the order operations that passed the fake's checks (route, method, body, signature). */
export interface FakeOrderCounts {
  /** Per order number: its PreciseBooking (the one that created it) and the requests that named it. */
  readonly orders: Readonly<Record<string, OrderOperationCounts>>;
  /** A PreciseBooking that created no order, and requests with no order number or one the store does not hold. */
  readonly withoutOrder: OrderOperationCounts;
}

/** How a request of an order operation ends, for src/fake.ts to send. */
export type OrderPlan =
  | {
      readonly kind: "respond";
      readonly status: number;
      readonly body: unknown;
      readonly delayMs: number;
      /** `documented` for an answer of src/documented/ (X-076: the B022 of a short wallet). */
      readonly outcome: "fixture" | "refusal" | "documented";
      readonly scenario: string | undefined;
      readonly errorCode: string | undefined;
    }
  | {
      readonly kind: "fake-error";
      readonly error: "noFixture" | "noOrderNumber" | "unknownOrder";
      readonly message: string;
      readonly delayMs: number;
    }
  | { readonly kind: "hold"; readonly holdMs: number | undefined }
  | { readonly kind: "drop" };

/** What Ticketing's pay write asks of the fake's wallet (src/wallet.ts; X-076). */
export type OrderWallet = Pick<WalletSide, "charge" | "refusal">;

/** The answer that replaces Ticketing's when `pay` refuses its write: a short wallet's B022, or a gap. */
type RefusedPlan = Extract<OrderPlan, { readonly kind: "respond" | "fake-error" }>;

/** What `script()`'s `{ times }` and its kin take. */
export interface OrderScriptOptions {
  /** The script answers the next `times` requests, then the operation answers as before. Default: until cleared. */
  readonly times?: number;
}

export interface OrderSide {
  plan(operation: OrderOperation, body: Readonly<Record<string, unknown>>): OrderPlan;
  scriptBooking(script: OrderScript, options?: OrderScriptOptions): void;
  scriptOrder(
    orderNum: string,
    operation: PerOrderOperation,
    script: OrderScript,
    options?: OrderScriptOptions,
  ): void;
  changeOrderStatus(orderNum: string, change: OrderStatusChange): void;
  setOrderHoldEnd(orderNum: string, at: Date): void;
  clearOrderScripts(orderNum?: string): void;
  orders(): readonly FakeOrder[];
  order(orderNum: string): FakeOrder | undefined;
  orderCounts(): FakeOrderCounts;
  resetOrders(): void;
}

/** PKFare's amount members, as the recorded answers name them (PKF-054, PKF-056, PKF-057). */
const AMOUNT_MEMBERS = Object.freeze([
  "currency",
  "adtFare",
  "adtTax",
  "chdFare",
  "chdTax",
  "chnFare",
  "chnTax",
  "infFare",
  "infTax",
  "qCharge",
  "tktFee",
  "platformServiceFee",
  "merchantFee",
  "distCost",
  "coupon",
  "buyerAmount",
  "orderAmount",
  "transactionExpense",
  "payAmount",
]);

/** A path into an answer body; `[]` stands for every item of an array. */
type BodyPath = readonly string[];

/** Where each operation's recorded answer holds its amounts. */
const AMOUNT_PLACES: Readonly<Record<OrderOperation, readonly BodyPath[]>> = {
  PreciseBooking: [["data", "solution"]],
  OrderPricing: [["data", "pricingResult", "solution"]],
  Ticketing: [["data"]],
  OrderDetail: [["data", "originOrder", "solutions", "[]"]],
  CancelOrder: [],
};

/** Where each operation's recorded answer holds the order number (CancelOrder's answers hold none). */
const ORDER_NUMBER_PLACES: Readonly<Record<OrderOperation, readonly BodyPath[]>> = {
  PreciseBooking: [["data", "orderNum"]],
  OrderPricing: [["data", "orderResult", "orderNum"]],
  Ticketing: [["data", "orderNum"]],
  OrderDetail: [
    ["data", "curOrderNum"],
    ["data", "originOrder", "orderNum"],
  ],
  CancelOrder: [],
};

/**
 * Where a request names its order (PKFare's pages, `docs/pkfare/API Docs/API Reference/Air ticket booking APIs/`:
 * `OrderPricing V6.md:42-45`, `Ticketing.md:90-101`, `OrderDetail V14.md:214-217`, `CancelOrder.md:91-94`).
 */
const REQUEST_ORDER_NUMBER: Readonly<Record<PerOrderOperation, readonly [string, string]>> = {
  OrderPricing: ["orderPricing", "orderNum"],
  Ticketing: ["ticketing", "orderNum"],
  OrderDetail: ["data", "orderNum"],
  CancelOrder: ["cancel", "orderNum"],
};

/** PKFare's states a paid order is in (PKF-065: an issued order goes TO_BE_PAID, ISS_PRC, ISSED). */
const PAID_STATES: readonly string[] = ["ISS_PRC", "ISSED"];
const TO_BE_PAID = "TO_BE_PAID";

/** A PKFare error code a script may name: letters and digits, never `0` (PKFare's success); as X-058's scripts. */
const REFUSAL_CODE = /^[A-Z0-9]{1,8}$/;
/** PKFare's success code. */
const SUCCESS = "0";

type JsonObject = Record<string, unknown>;
type Write = "pay" | "cancel";

/** The write of an accepted answer of each operation that writes after the booking. */
const WRITE_OF: Readonly<Record<PerOrderOperation, Write | undefined>> = {
  OrderPricing: undefined,
  Ticketing: "pay",
  OrderDetail: undefined,
  CancelOrder: "cancel",
};

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function objectsAt(body: unknown, path: BodyPath): JsonObject[] {
  let current: unknown[] = [body];
  for (const step of path) {
    current = current.flatMap((value) => {
      if (step === "[]") {
        return Array.isArray(value) ? value : [];
      }
      return isRecord(value) && step in value ? [value[step]] : [];
    });
  }
  return current.filter(isRecord);
}

function stringAt(body: unknown, path: BodyPath): string | undefined {
  const parent = objectsAt(body, path.slice(0, -1))[0];
  const value = parent?.[path[path.length - 1] ?? ""];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** The order numbers a recorded answer holds; the first is the recorded order it belongs to. */
function recordedNumbersOf(fixture: Pick<RecordedFixture, "operation" | "body">): string[] {
  const operation = fixture.operation as OrderOperation;
  return (ORDER_NUMBER_PLACES[operation] ?? [])
    .map((path) => stringAt(fixture.body, path))
    .filter((value): value is string => value !== undefined);
}

const recordedOrderOf = (fixture: RecordedFixture): string | undefined => recordedNumbersOf(fixture)[0];

/** The amount members of `value`, in AMOUNT_MEMBERS' order, as text: equal for two answers booked at the same amounts. */
function amountKey(value: JsonObject | undefined): string {
  return JSON.stringify(
    AMOUNT_MEMBERS.filter((member) => value !== undefined && member in value).map((member) => [
      member,
      value?.[member],
    ]),
  );
}

/** Replaces every string equal to one of `from` with `to`, anywhere in `value`. */
function replaceStrings(value: unknown, from: ReadonlySet<string>, to: string): unknown {
  if (typeof value === "string") {
    return from.has(value) ? to : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => replaceStrings(item, from, to));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replaceStrings(item, from, to)]),
    );
  }
  return value;
}

/** Sets every member named `name` that `value` already holds, at any depth, to `to`. */
function setMembers(value: unknown, name: string, to: unknown): void {
  if (Array.isArray(value)) {
    value.forEach((item) => setMembers(item, name, to));
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === name) {
        value[key] = to;
      } else {
        setMembers(item, name, to);
      }
    }
  }
}

const pad = (value: number, length = 2): string => String(value).padStart(length, "0");

/** A time as PKFare's order answers write it: `yyyy-MM-dd HH:mm:ss`, GMT (`OrderDetail V14.md:309-313`, `:720-722`). */
export function pkfareTime(date: Date): string {
  return (
    `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
  );
}

function nonNegativeMs(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${what} must be a whole number of milliseconds, 0 or more`);
  }
  return value;
}

function validTime(value: unknown, what: string): number {
  const time = value instanceof Date ? value.getTime() : Number.NaN;
  if (!Number.isFinite(time)) {
    throw new TypeError(`${what} must be a valid Date`);
  }
  return time;
}

const zeroCounts = (): Record<OrderOperation, number> =>
  Object.fromEntries(ORDER_OPERATIONS.map((operation) => [operation, 0])) as Record<OrderOperation, number>;

interface ActiveScript {
  readonly script: OrderScript;
  remaining: number | undefined;
}

interface PendingChange {
  readonly to: string;
  readonly at: number | undefined;
  readonly afterReads: number | undefined;
  reads: number;
}

interface StoredOrder {
  readonly orderNum: string;
  readonly bookedAs: string;
  /** The recorded orders whose answers it takes: its own first, then those booked at the same amounts. */
  readonly twins: readonly string[];
  readonly amounts: Readonly<Record<string, number | string>>;
  readonly createdAt: number;
  holdEnd: number;
  status: string | undefined;
  unrecorded: UnrecordedOrderState | undefined;
  /** The OrderDetail scenario a status change named, until a write moves the order on. */
  detailScenario: string | undefined;
  paidAt: number | undefined;
  readonly scripts: Map<PerOrderOperation, ActiveScript>;
  readonly changes: PendingChange[];
  readonly counts: Record<OrderOperation, number>;
}

/** An answer the fake chose, with the write it applies, or the gap that leaves it without one. */
type Decision =
  | { readonly kind: "answer"; readonly fixture: RecordedFixture; readonly write: Write | undefined }
  | { readonly kind: "gap"; readonly message: string };

/** The order side of one fake: its store, scripts and counters. */
export function createOrderSide(options: {
  readonly fixtures: FixtureSet;
  readonly clock: FakeClock;
  readonly holdMs?: number | undefined;
  /** The fake's wallet (X-076), which Ticketing's pay write asks first. */
  readonly wallet: OrderWallet;
}): OrderSide {
  const { fixtures, clock, wallet } = options;
  const holdMs = options.holdMs ?? DEFAULT_ORDER_HOLD_MS;
  if (!Number.isInteger(holdMs) || holdMs <= 0) {
    throw new TypeError("orderHoldMs must be a whole number of milliseconds, more than 0");
  }
  const store = new Map<string, StoredOrder>();
  let withoutOrder = zeroCounts();
  let bookingScript: ActiveScript | undefined;
  let sequence = 0;

  const now = (): number => clock.now().getTime();

  const nextOrderNumber = (): string => {
    sequence += 1;
    return `1${String(sequence).padStart(17, "0")}`;
  };

  const successes = (operation: OrderOperation): RecordedFixture[] =>
    fixtures.fixturesOf(operation).filter((fixture) => fixture.errorCode === SUCCESS);

  const recordedRefusal = (operation: OrderOperation, code: string): RecordedFixture | undefined =>
    fixtures.fixturesOf(operation).find((fixture) => fixture.errorCode === code && fixture.status === 200);

  const scenarioOf = (operation: OrderOperation, scenario: string): RecordedFixture | undefined =>
    fixtures.fixturesOf(operation).find((fixture) => fixture.scenario === scenario);

  const detailStatusOf = (fixture: RecordedFixture): string | undefined =>
    stringAt(fixture.body, ["data", "originOrder", "orderStatus"]);

  /** Of `candidates`, the file of the order's own recorded order, then of a twin, then the manifest's, then the first. */
  const choose = (
    order: StoredOrder,
    operation: OrderOperation,
    candidates: readonly RecordedFixture[],
    entry: string,
  ): RecordedFixture | undefined => {
    for (const twin of order.twins) {
      const own = candidates.find((fixture) => recordedOrderOf(fixture) === twin);
      if (own !== undefined) {
        return own;
      }
    }
    const preferred = fixtures.defaultOf(operation);
    return (
      candidates.find((fixture) => fixture.entry === entry) ??
      candidates.find((fixture) => fixture === preferred) ??
      candidates[0]
    );
  };

  const stateName = (order: StoredOrder): string => order.unrecorded ?? order.status ?? "an unknown state";

  const gap = (operation: OrderOperation, order: StoredOrder, why: string): Decision => ({
    kind: "gap",
    message: `${operation} of an order in ${stateName(order)} has no fixture to answer with: ${why}; the fake invents no PKFare answer`,
  });

  const unrecordedGap = (operation: OrderOperation, state: UnrecordedOrderState): string => {
    const { text, missing } = UNRECORDED_GAPS[state];
    const listed = missing.filter((entry) => fixtures.missing.some((item) => item.entry === entry));
    return (
      `${operation} of an order that is ${state} has no fixture to answer with: ${text}` +
      (listed.length > 0 ? ` (the manifest lists ${listed.join(", ")} as missing)` : "") +
      "; the fake invents no PKFare answer"
    );
  };

  /** Steps 3 and 4 and ruling (d): the recorded answer of the operation and the order's state, with its write. */
  const decide = (order: StoredOrder, operation: PerOrderOperation): Decision => {
    if (order.unrecorded !== undefined) {
      return { kind: "gap", message: unrecordedGap(operation, order.unrecorded) };
    }
    const status = order.status ?? "";
    const unpaid = status === TO_BE_PAID;
    const paid = PAID_STATES.includes(status);
    const answer = (fixture: RecordedFixture | undefined, write: Write | undefined, why: string): Decision =>
      fixture === undefined ? gap(operation, order, why) : { kind: "answer", fixture, write };
    switch (operation) {
      case "OrderPricing":
        return unpaid
          ? answer(
              choose(order, operation, successes(operation), operation),
              undefined,
              "the set holds no OrderPricing success",
            )
          : gap(
              operation,
              order,
              "the set holds OrderPricing of a TO_BE_PAID order only (a paid order's B112 was never recorded, PKF-052)",
            );
      case "Ticketing":
        if (unpaid) {
          return answer(
            choose(order, operation, successes(operation), operation),
            "pay",
            "the set holds no Ticketing success",
          );
        }
        return paid
          ? answer(recordedRefusal(operation, "B001"), undefined, "the set holds no recorded B001 (PKF-128)")
          : gap(operation, order, "the set holds Ticketing of a TO_BE_PAID or a paid order only");
      case "CancelOrder":
        if (unpaid) {
          return answer(
            choose(order, operation, successes(operation), operation),
            "cancel",
            "the set holds no CancelOrder success",
          );
        }
        if (status === "CNCL") {
          return answer(
            recordedRefusal(operation, "B041"),
            undefined,
            "the set holds no recorded B041 (PKF-045)",
          );
        }
        return paid
          ? answer(recordedRefusal(operation, "B042"), undefined, "the set holds no recorded B042 (PKF-129)")
          : gap(
              operation,
              order,
              "the set holds CancelOrder of a TO_BE_PAID, a cancelled or a paid order only",
            );
      case "OrderDetail": {
        if (order.detailScenario !== undefined) {
          return answer(
            scenarioOf(operation, order.detailScenario),
            undefined,
            `the set holds no OrderDetail scenario ${order.detailScenario}`,
          );
        }
        const own = fixtures.fixturesOf(operation).filter((fixture) => detailStatusOf(fixture) === status);
        return answer(
          choose(order, operation, own, `OrderDetail ${status}`),
          undefined,
          `no recorded OrderDetail shows the status ${status}`,
        );
      }
    }
  };

  /**
   * The recorded answer `fixture`, filled with the order's values (ruling (b)). A file a test scripted by its scenario
   * (`own` false) keeps its own status and amounts, and gets the order's number and times only.
   */
  const fill = (
    order: StoredOrder,
    operation: OrderOperation,
    fixture: RecordedFixture,
    own: boolean,
  ): unknown => {
    const body = replaceStrings(fixture.body, new Set(recordedNumbersOf(fixture)), order.orderNum);
    if (operation === "OrderPricing" || operation === "OrderDetail") {
      setMembers(body, "lastTktTime", pkfareTime(new Date(order.holdEnd)));
    }
    const origin = objectsAt(body, ["data", "originOrder"])[0];
    if (operation === "OrderDetail" && origin !== undefined) {
      if (order.paidAt !== undefined && "paidTime" in origin) {
        origin["paidTime"] = pkfareTime(new Date(order.paidAt));
      }
      if (own && order.status !== undefined && "orderStatus" in origin) {
        origin["orderStatus"] = order.status;
      }
    }
    if (own) {
      for (const place of AMOUNT_PLACES[operation]) {
        for (const target of objectsAt(body, place)) {
          for (const member of AMOUNT_MEMBERS) {
            const value = order.amounts[member];
            if (member in target && value !== undefined) {
              target[member] = value;
            }
          }
        }
      }
    }
    return body;
  };

  const respond = (
    order: StoredOrder | undefined,
    operation: OrderOperation,
    fixture: RecordedFixture,
    delayMs: number,
    outcome: "fixture" | "refusal",
    own: boolean,
  ): OrderPlan => ({
    kind: "respond",
    status: fixture.status,
    body: order === undefined ? fixture.body : fill(order, operation, fixture, own),
    delayMs,
    outcome,
    scenario: fixture.scenario,
    errorCode: fixture.errorCode,
  });

  const refusalPlan = (
    order: StoredOrder | undefined,
    operation: OrderOperation,
    script: Extract<OrderScript, { kind: "refusal" }>,
  ): OrderPlan => {
    const recorded = recordedRefusal(operation, script.code);
    if (recorded !== undefined) {
      return respond(order, operation, recorded, script.delayMs ?? 0, "refusal", false);
    }
    return {
      kind: "respond",
      status: 200,
      body: {
        errorCode: script.code,
        errorMsg: script.message ?? `pkfare-stub: refusal ${script.code} scripted by the test`,
      },
      delayMs: script.delayMs ?? 0,
      outcome: "refusal",
      scenario: undefined,
      errorCode: script.code,
    };
  };

  const noFixture = (message: string, delayMs = 0): RefusedPlan => ({
    kind: "fake-error",
    error: "noFixture",
    message,
    delayMs,
  });

  const applyWrite = (order: StoredOrder, write: Write | undefined, at: number): void => {
    if (write === undefined || order.unrecorded !== undefined || order.status !== TO_BE_PAID) {
      return;
    }
    order.detailScenario = undefined;
    if (write === "pay") {
      order.status = "ISS_PRC";
      order.paidAt ??= at;
    } else {
      order.status = "CNCL";
    }
  };

  /** The answer of a wallet too short for the debit: the recorded B022 once recorded, else the documented one (X-076). */
  const shortBalance = (order: StoredOrder): RefusedPlan => {
    const refusal = wallet.refusal();
    if (refusal === undefined) {
      return noFixture(
        "Ticketing of an order the wallet does not cover has no fixture to answer with: the set records no B022 " +
          "and no documented file stands for it (the manifest's missing entry refusal B022); the fake invents no " +
          "PKFare answer",
      );
    }
    return {
      kind: "respond",
      status: refusal.status,
      body: replaceStrings(refusal.body, new Set(recordedNumbersOf(refusal)), order.orderNum),
      delayMs: 0,
      outcome: refusal.source === "recorded" ? "fixture" : "documented",
      scenario: refusal.scenario,
      errorCode: refusal.errorCode,
    };
  };

  /**
   * Ticketing's pay write (X-076): `answer` is the body the fake would send. An order that is not TO_BE_PAID is neither
   * debited nor written, so no order is debited twice (the test of `applyWrite`). Otherwise the wallet decides: with no
   * wallet set, or one that covers the answer's `payAmount` (and falls by it), the write is applied as X-064 applies
   * it and `undefined` is returned; a short wallet, or a debit the wallet cannot decide, returns the answer that
   * replaces Ticketing's, and nothing is written.
   */
  const pay = (order: StoredOrder, answer: unknown, at: number): RefusedPlan | undefined => {
    if (order.unrecorded !== undefined || order.status !== TO_BE_PAID) {
      return undefined;
    }
    const currency = order.amounts["currency"];
    const charged = wallet.charge(typeof currency === "string" ? currency : undefined, answer);
    if (charged.kind === "gap") {
      return noFixture(charged.message);
    }
    if (charged.kind === "short") {
      return shortBalance(order);
    }
    applyWrite(order, "pay", at);
    return undefined;
  };

  /** Applies a status change to `order` at `at`. */
  const applyChange = (order: StoredOrder, to: string, at: number): void => {
    const target = scenarioOf("OrderDetail", to);
    if (target !== undefined) {
      order.status = detailStatusOf(target);
      order.unrecorded = undefined;
      order.detailScenario = to;
      if (
        order.paidAt === undefined &&
        objectsAt(target.body, ["data", "originOrder"])[0]?.["paidTime"] !== undefined
      ) {
        order.paidAt = at;
      }
      return;
    }
    order.status = undefined;
    order.unrecorded = to as UnrecordedOrderState;
    order.detailScenario = undefined;
  };

  /** Applies, in the order they were set, the status changes whose time or number of reads has come. */
  const applyDueChanges = (order: StoredOrder): void => {
    const time = now();
    for (const change of [...order.changes]) {
      const due =
        (change.at !== undefined && time >= change.at) ||
        (change.afterReads !== undefined && change.reads >= change.afterReads);
      if (due) {
        order.changes.splice(order.changes.indexOf(change), 1);
        applyChange(order, change.to, change.at ?? time);
      }
    }
  };

  const view = (order: StoredOrder): FakeOrder => {
    applyDueChanges(order);
    return Object.freeze({
      orderNum: order.orderNum,
      status: order.status,
      unrecordedState: order.unrecorded,
      bookedAs: order.bookedAs,
      createdAt: new Date(order.createdAt),
      holdEnd: new Date(order.holdEnd),
      paidAt: order.paidAt === undefined ? undefined : new Date(order.paidAt),
      amounts: Object.freeze({ ...order.amounts }),
    });
  };

  /** Creates the order that the recorded PreciseBooking answer `booking` books (step 2). */
  const createOrder = (booking: RecordedFixture): StoredOrder => {
    const solution = objectsAt(booking.body, AMOUNT_PLACES.PreciseBooking[0] ?? [])[0];
    const key = amountKey(solution);
    const own = recordedOrderOf(booking);
    const twins = [
      ...new Set(
        [
          own,
          ...successes("PreciseBooking")
            .filter(
              (other) =>
                other !== booking &&
                amountKey(objectsAt(other.body, AMOUNT_PLACES.PreciseBooking[0] ?? [])[0]) === key,
            )
            .map(recordedOrderOf),
        ].filter((value): value is string => value !== undefined),
      ),
    ];
    const amounts: Record<string, number | string> = {};
    const take = (source: JsonObject | undefined): void => {
      for (const member of AMOUNT_MEMBERS) {
        const value = source?.[member];
        if (!(member in amounts) && (typeof value === "number" || typeof value === "string")) {
          amounts[member] = value;
        }
      }
    };
    take(solution);
    for (const twin of twins) {
      for (const operation of ORDER_OPERATIONS) {
        for (const fixture of successes(operation).filter((file) => recordedOrderOf(file) === twin)) {
          for (const place of AMOUNT_PLACES[operation]) {
            objectsAt(fixture.body, place).forEach(take);
          }
        }
      }
    }
    const createdAt = now();
    const order: StoredOrder = {
      orderNum: nextOrderNumber(),
      bookedAs: booking.scenario,
      twins,
      amounts: Object.freeze(amounts),
      createdAt,
      holdEnd: createdAt + holdMs,
      status: TO_BE_PAID,
      unrecorded: undefined,
      detailScenario: undefined,
      paidAt: undefined,
      scripts: new Map(),
      changes: [],
      counts: zeroCounts(),
    };
    store.set(order.orderNum, order);
    return order;
  };

  const takeScript = (active: ActiveScript | undefined, forget: () => void): OrderScript | undefined => {
    if (active === undefined) {
      return undefined;
    }
    if (active.remaining !== undefined) {
      active.remaining -= 1;
      if (active.remaining <= 0) {
        forget();
      }
    }
    return active.script;
  };

  /** PreciseBooking: a success books a new order; anything else books none. */
  const planBooking = (): OrderPlan => {
    const scripted = takeScript(bookingScript, () => {
      bookingScript = undefined;
    });
    const book = (booking: RecordedFixture): StoredOrder | undefined => {
      if (booking.errorCode !== SUCCESS) {
        return undefined;
      }
      const order = createOrder(booking);
      order.counts.PreciseBooking += 1;
      return order;
    };
    const fallback = fixtures.defaultOf("PreciseBooking");
    const counted = <T extends OrderPlan>(plan: T, order: StoredOrder | undefined): T => {
      if (order === undefined) {
        withoutOrder.PreciseBooking += 1;
      }
      return plan;
    };
    const missing = (delayMs: number): OrderPlan =>
      counted(
        noFixture(
          "PreciseBooking has no fixture to answer with (no manifest entry PreciseBooking); " +
            "a test may script one of its recorded scenarios",
          delayMs,
        ),
        undefined,
      );
    switch (scripted?.kind) {
      case undefined:
      case "slow": {
        const delayMs = scripted?.kind === "slow" ? scripted.delayMs : 0;
        if (fallback === undefined) {
          return missing(delayMs);
        }
        const order = book(fallback);
        return counted(respond(order, "PreciseBooking", fallback, delayMs, "fixture", true), order);
      }
      case "fixture": {
        const booking = scenarioOf("PreciseBooking", scripted.scenario);
        if (booking === undefined) {
          return missing(scripted.delayMs ?? 0);
        }
        const order = book(booking);
        return counted(
          respond(order, "PreciseBooking", booking, scripted.delayMs ?? 0, "fixture", true),
          order,
        );
      }
      case "refusal":
        return counted(refusalPlan(undefined, "PreciseBooking", scripted), undefined);
      case "timeout":
      case "drop": {
        const order = scripted.afterWrite === true && fallback !== undefined ? book(fallback) : undefined;
        return counted(
          scripted.kind === "drop" ? { kind: "drop" } : { kind: "hold", holdMs: scripted.holdMs },
          order,
        );
      }
    }
  };

  const planOrder = (order: StoredOrder, operation: PerOrderOperation): OrderPlan => {
    const scripted = takeScript(order.scripts.get(operation), () => order.scripts.delete(operation));
    const time = now();
    /**
     * `fixture` filled with the order's values (`own`: its status and amounts too), with `write` applied: a cancel at
     * once (X-064), a pay through `pay` (X-076), which answers a short wallet or a gap instead and then writes nothing.
     */
    const written = (
      fixture: RecordedFixture,
      write: Write | undefined,
      delayMs: number,
      own: boolean,
    ): OrderPlan => {
      if (write !== "pay") {
        applyWrite(order, write, time);
        return respond(order, operation, fixture, delayMs, "fixture", own);
      }
      const body = fill(order, operation, fixture, own);
      const refused = pay(order, body, time);
      return refused === undefined
        ? {
            kind: "respond",
            status: fixture.status,
            body,
            delayMs,
            outcome: "fixture",
            scenario: fixture.scenario,
            errorCode: fixture.errorCode,
          }
        : { ...refused, delayMs };
    };
    /** The answer the fake would give, with its write applied. */
    const decided = (delayMs: number): OrderPlan => {
      const decision = decide(order, operation);
      return decision.kind === "gap"
        ? noFixture(decision.message, delayMs)
        : written(decision.fixture, decision.write, delayMs, true);
    };
    switch (scripted?.kind) {
      case undefined:
        return decided(0);
      case "slow":
        return decided(scripted.delayMs);
      case "fixture": {
        const fixture = scenarioOf(operation, scripted.scenario);
        if (fixture === undefined) {
          // checkScript made sure it exists; should the set change under a script, the answer of the state comes.
          return decided(scripted.delayMs ?? 0);
        }
        return written(
          fixture,
          fixture.errorCode === SUCCESS ? WRITE_OF[operation] : undefined,
          scripted.delayMs ?? 0,
          false,
        );
      }
      case "refusal":
        return refusalPlan(order, operation, scripted);
      case "timeout":
      case "drop":
        if (scripted.afterWrite === true) {
          decided(0);
        }
        return scripted.kind === "drop" ? { kind: "drop" } : { kind: "hold", holdMs: scripted.holdMs };
    }
  };

  const plan = (operation: OrderOperation, body: Readonly<Record<string, unknown>>): OrderPlan => {
    if (operation === "PreciseBooking") {
      return planBooking();
    }
    const [member, field] = REQUEST_ORDER_NUMBER[operation];
    const holder = body[member];
    const orderNum = isRecord(holder) ? holder[field] : undefined;
    if (typeof orderNum !== "string" || orderNum === "") {
      withoutOrder[operation] += 1;
      return {
        kind: "fake-error",
        error: "noOrderNumber",
        message: `${operation} names no order: ${member}.${field} must hold the order number PreciseBooking answered`,
        delayMs: 0,
      };
    }
    const order = store.get(orderNum);
    if (order === undefined) {
      withoutOrder[operation] += 1;
      return {
        kind: "fake-error",
        error: "unknownOrder",
        message: `${operation} names no order of the fake's store: the fake answers only the orders its PreciseBooking booked`,
        delayMs: 0,
      };
    }
    order.counts[operation] += 1;
    applyDueChanges(order);
    const planned = planOrder(order, operation);
    if (operation === "OrderDetail") {
      for (const change of order.changes) {
        change.reads += 1;
      }
    }
    return planned;
  };

  const orderOf = (orderNum: string): StoredOrder => {
    const order = typeof orderNum === "string" ? store.get(orderNum) : undefined;
    if (order === undefined) {
      throw new TypeError("no order of the fake's store has that number");
    }
    return order;
  };

  const checkScript = (operation: OrderOperation, script: OrderScript): void => {
    const own = fixtures.fixturesOf(operation);
    if (own.length === 0) {
      throw new TypeError(`${operation} has no recorded file in the set, so no path of the fake answers it`);
    }
    const writes = (ORDER_WRITE_OPERATIONS as readonly string[]).includes(operation);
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
            "a refusal needs a PKFare error code of capital letters and digits (B022); 0 is a success, which the fake never invents",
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
      case "drop":
        if (
          script.kind === "timeout" &&
          script.holdMs !== undefined &&
          nonNegativeMs(script.holdMs, "holdMs") === 0
        ) {
          throw new TypeError("holdMs must be more than 0");
        }
        if (script.afterWrite !== undefined && typeof script.afterWrite !== "boolean") {
          throw new TypeError("afterWrite must be true or false");
        }
        if (script.afterWrite === true && !writes) {
          throw new TypeError(
            `${operation} writes nothing; afterWrite is for ${ORDER_WRITE_OPERATIONS.join(", ")}`,
          );
        }
        return;
      default:
        throw new TypeError("unknown script kind; use fixture, refusal, slow, timeout or drop");
    }
  };

  const activeOf = (script: OrderScript, options: OrderScriptOptions): ActiveScript => {
    const times = options.times;
    if (times !== undefined && (!Number.isInteger(times) || times < 1)) {
      throw new TypeError("times must be a whole number, 1 or more");
    }
    return { script, remaining: times };
  };

  return Object.freeze({
    plan,
    scriptBooking: (script: OrderScript, scriptOptions: OrderScriptOptions = {}) => {
      checkScript("PreciseBooking", script);
      bookingScript = activeOf(script, scriptOptions);
    },
    scriptOrder: (
      orderNum: string,
      operation: PerOrderOperation,
      script: OrderScript,
      scriptOptions: OrderScriptOptions = {},
    ) => {
      if (
        !(ORDER_OPERATIONS as readonly string[]).includes(operation) ||
        operation === ("PreciseBooking" as string)
      ) {
        throw new TypeError(
          "scriptOrder takes OrderPricing, Ticketing, OrderDetail or CancelOrder; PreciseBooking's scripts apply to its next requests (scriptBooking)",
        );
      }
      const order = orderOf(orderNum);
      checkScript(operation, script);
      order.scripts.set(operation, activeOf(script, scriptOptions));
    },
    changeOrderStatus: (orderNum: string, change: OrderStatusChange) => {
      const order = orderOf(orderNum);
      const to = change.to;
      if (
        typeof to !== "string" ||
        (scenarioOf("OrderDetail", to) === undefined &&
          !(UNRECORDED_ORDER_STATES as readonly string[]).includes(to))
      ) {
        const scenarios = fixtures.fixturesOf("OrderDetail").map((fixture) => fixture.scenario);
        throw new TypeError(
          `a status change names an OrderDetail scenario of the set (${scenarios.join(", ")}) ` +
            `or a state no recording shows (${UNRECORDED_ORDER_STATES.join(", ")})`,
        );
      }
      if (change.at !== undefined && change.afterReads !== undefined) {
        throw new TypeError("a status change comes at a clock time or after a number of reads, not both");
      }
      const at = change.at === undefined ? undefined : validTime(change.at, "at");
      const afterReads = change.afterReads;
      if (afterReads !== undefined && (!Number.isInteger(afterReads) || afterReads < 1)) {
        throw new TypeError("afterReads must be a whole number, 1 or more");
      }
      if (at === undefined && afterReads === undefined) {
        applyChange(order, to, now());
        return;
      }
      order.changes.push({ to, at, afterReads, reads: 0 });
      applyDueChanges(order);
    },
    setOrderHoldEnd: (orderNum: string, at: Date) => {
      orderOf(orderNum).holdEnd = validTime(at, "the hold end");
    },
    clearOrderScripts: (orderNum?: string) => {
      if (orderNum !== undefined) {
        const order = orderOf(orderNum);
        order.scripts.clear();
        order.changes.length = 0;
        return;
      }
      bookingScript = undefined;
      for (const order of store.values()) {
        order.scripts.clear();
        order.changes.length = 0;
      }
    },
    orders: () => [...store.values()].map(view),
    order: (orderNum: string) => {
      const order = store.get(orderNum);
      return order === undefined ? undefined : view(order);
    },
    orderCounts: (): FakeOrderCounts =>
      Object.freeze({
        orders: Object.freeze(
          Object.fromEntries(
            [...store.values()].map((order) => [order.orderNum, Object.freeze({ ...order.counts })]),
          ),
        ),
        withoutOrder: Object.freeze({ ...withoutOrder }),
      }),
    resetOrders: () => {
      store.clear();
      bookingScript = undefined;
      withoutOrder = zeroCounts();
    },
  });
}
