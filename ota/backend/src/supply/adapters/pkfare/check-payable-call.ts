// The PKFare adapter's Check payable (OBE-170 steps 2 and 3; multi-supplier plan §4.1, the row "Check payable", §4.9,
// step 4 of the flow, "OrderPricing, then the wallet balance", and §4.10, money rule 3, plan key BM7-04; A21; ADR-0030
// items 4 and 5; OADR-0020 item 6, proposed): whether the order PreciseBooking just created may be paid now, asked once
// by checkout.complete between Create order and the record step. The engine (src/supply/engine/) calls it through the
// adapter that the supply registry holds; no business module does. Like every file of the folder it imports no
// business module (X-060's rule 2).
//
// The query carries, beside the created order, the re-priced offer's stored expected debit (OBE-165) and the time the
// completion asked (supply/interface/adapter.ts, the optional members of 2027-01-01). Without either the call answers
// `unknown` and sends nothing: money rule 3 cannot be checked. Otherwise, in order:
//   1. the target (targets.ts): none, or one that cannot be read, answers `unknown` (`424 SUPPLIER_NOT_CONFIGURED`, or
//      the target's own error), nothing sent;
//   2. OrderPricing V6 (`/json/orderPricingV6`, the recorded set's path, PKF-118) for the order's number, once, through
//      the client of OBE-159 with the call's ids and the engine's signal, within its time-out (30 s, limits.ts); never
//      repeated (limits.ts), so none of PKF-051's "try again" codes waits or calls again: two minutes would exceed the
//      60 s that checkout.complete asks a caller to allow (pkfare-facts.md §14.3). Its call-log row keeps the order
//      number, the members of the solution the expected debit is computed from (its amounts, counts and currency) and
//      the flights' `lastTktTime`; nothing of a traveller. Its outcome, by ORDER_PRICING_CODES (from the facts file):
//        - B026 (the latest ticketing time within one hour) and B115 (passed): `refused` (PKF-043);
//        - every other code (PKF-051's B103, B107, B109, 310, B119 and B108, PKF-052's B112, the page's codes that no
//          facts row states), an answer without a code, a time-out, a network or HTTP error, a redirect or an answer
//          that is not JSON: `unknown`;
//        - code 0: the hold end is the earliest `lastTktTime` of the answer's flights (PKF-131; read as
//          precise-booking.ts `bookingPayByOf` reads PreciseBooking's); none that can be read `unknown`; at or before
//          the time asked `refused`. The amount is the expected debit of the answer's solution by OBE-165's rule
//          (price-call.ts `expectedDebitOf`: PKF-054, the answer has no total), exactly with decimal.js; one that cannot
//          be read `unknown`; another currency than the expected debit's `unknown` (nothing is converted, PKF-017);
//          above the expected debit `higher_amount`; equal or below goes on.
//   3. WalletBalance (`/json/walletBalance`, PKF-059), once and only after an OrderPricing that goes on (A21: "once per
//      completion"; PKF-061 assumed), through the same client and target, within its time-out (15 s). Its call-log row
//      keeps PKFare's code only (no copy of the answer's data) and the call has no log line of its own but the client's
//      `pkfare.call` (ids, code and duration, never a body). Its outcome, by WALLET_BALANCE_CODES:
//        - B207 (the wallet is not activated): `unknown` (PKF-127: the sandbox paid orders while answering it; Q51);
//        - every other code, an answer without a code, a failure of the call or an answer that cannot be read:
//          `unknown`;
//        - code 0: exactly one `mainWallet` item, else `unknown`; an `accountStatus` other than VALID (compared without
//          case) `balance_short`, none `unknown`; a currency other than the expected debit's `unknown`; an
//          `availableBalance` that the offer reader's rule of an amount cannot read (offer-reader.ts `pkfareAmount`)
//          `unknown`; below the expected debit `balance_short`; equal or above `payable`, with what OrderPricing
//          priced (`orderPricing`: its amount as decimal text, its currency and the hold end), which the completion
//          stores on the booking's order row. The balance is compared exactly as read, with no cap on its decimals.
// The balance is never stored, logged or returned: it leaves this file in no answer, error, log line or call-log row.
// The refusals (`refused`, `higher_amount`, `balance_short`) carry `422 SUPPLIER_REJECTED` with a neutral message that
// names no amount, balance, wallet or supplier; an unknown code `502 SUPPLIER_ERROR`; a call that left and failed the
// public error of create-order-call.ts `failureCodeOf`; the client's refusal before sending for the host or the key
// `424 SUPPLIER_NOT_CONFIGURED`. No error carries `error.supplier` (OBE-188: a PKFare source is Velexis's). A refusal
// that the client cannot have caused (an operation or path outside its table), or any error that is not the client's,
// is a defect and is thrown: the completion logs it and reads it as `unknown`.
//
// Proposed (lead), made after the owner's word of 2026-12-30 and named in the wave's report, where the owner may change
// it: OrderPricing's table from the facts file only and no repeat, the hold checked here (at or before the time asked
// `refused`, none `unknown`), another currency `unknown`, WalletBalance read only after an OrderPricing that goes on,
// B207 `unknown`, INVALID `balance_short`, no cap on the balance's decimals, the public errors above, the call-log copies,
// WalletBalance's time-out, and the names of this file's exports.
import { AppError } from "@velexis/errors";
import { Decimal } from "decimal.js";
import type {
  CheckPayableCall,
  CheckPayableCallResult,
  CheckPayableContext,
  CheckPayableQuery,
  SupplyCallRecord,
} from "../../interface";
import { failureCodeOf } from "./create-order-call";
import { pkfareAmount } from "./offer-reader";
import {
  PkfareCallError,
  PkfareRequestRefused,
  type PkfareAnswer,
  type PkfareClient,
  type PkfareRequest,
  type PkfareTarget,
} from "./pkfare.client";
import { bookingPayByOf } from "./precise-booking";
import { expectedDebitOf } from "./price-call";
import type { PkfareTargets } from "./targets";

/** OrderPricing V6's path of the recorded set (PKF-118; the owner's answer to (46a), 2026-12-16). */
export const PKFARE_ORDER_PRICING_PATH = "/json/orderPricingV6";

/** WalletBalance's path (PKF-059). */
export const PKFARE_WALLET_BALANCE_PATH = "/json/walletBalance";

/** An outcome of Check payable other than `payable`. */
type NotPayableOutcome = Exclude<CheckPayableCallResult["outcome"], "payable">;

/** OrderPricing's codes other than `0` (see the file header); every code that is not a row here is `unknown`. */
export const ORDER_PRICING_CODES: Readonly<Record<string, NotPayableOutcome>> = Object.freeze({
  B026: "refused",
  B115: "refused",
});

/** WalletBalance's codes other than `0` (see the file header); every code that is not a row here is `unknown`. */
export const WALLET_BALANCE_CODES: Readonly<Record<string, NotPayableOutcome>> = Object.freeze({
  B207: "unknown",
});

type JsonObject = Record<string, unknown>;
type NotPayable = Exclude<CheckPayableCallResult, { outcome: "payable" }>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The outcome of a code of `table` (only the table's own rows count: `constructor` is an unknown code). */
const outcomeOf = (
  table: Readonly<Record<string, NotPayableOutcome>>,
  code: string | null,
): NotPayableOutcome =>
  code !== null && Object.hasOwn(table, code) ? (table[code] ?? "unknown") : "unknown";

/** The neutral public error of a refusal: it names no amount, balance, wallet or supplier (see the file header). */
function refusalError(): AppError {
  return new AppError("SUPPLIER_REJECTED", { message: "The order cannot be paid now." });
}

/** The public error of an outcome read from a code: a refusal's, else `502 SUPPLIER_ERROR`. */
function errorOf(outcome: NotPayableOutcome): AppError {
  return outcome === "unknown" ? new AppError("SUPPLIER_ERROR") : refusalError();
}

/** An answer with code `0` that cannot be read: `unknown`. */
function unreadableError(): AppError {
  return new AppError("SUPPLIER_ERROR", { message: "The answer about the order cannot be read." });
}

const notPayable = (
  outcome: NotPayableOutcome,
  error: AppError,
  call: SupplyCallRecord | null,
): NotPayable => ({
  outcome,
  error,
  call,
});

/** The call record of an answer that came. */
const recordOf = (answer: PkfareAnswer): SupplyCallRecord => ({
  supplierRequestId: answer.supplierRequestId,
  durationMs: answer.durationMs,
});

/** The members of OrderPricing's solution that its expected debit is computed from (price-call.ts `expectedDebitOf`). */
const PRICED_MEMBERS = Object.freeze([
  "currency",
  "adults",
  "children",
  "infants",
  "adtFare",
  "adtTax",
  "chdFare",
  "chdTax",
  "infFare",
  "infTax",
  "tktFee",
  "platformServiceFee",
  "merchantFee",
] as const);

/**
 * The copy of OrderPricing's `data` that the call log keeps (see the file header): the order number, the solution's
 * members of the expected debit and each flight's `lastTktTime`; nothing of a traveller.
 */
export function recordedOrderPricingData(data: unknown): unknown {
  if (!isRecord(data)) {
    return {};
  }
  const result = isRecord(data["pricingResult"]) ? data["pricingResult"] : {};
  const order = isRecord(data["orderResult"]) ? data["orderResult"] : {};
  const solution = isRecord(result["solution"]) ? result["solution"] : {};
  const flights = Array.isArray(result["flights"]) ? result["flights"] : [];
  return {
    ...(typeof order["orderNum"] === "string" ? { orderNum: order["orderNum"] } : {}),
    solution: Object.fromEntries(
      PRICED_MEMBERS.filter((member) => member in solution).map((member) => [member, solution[member]]),
    ),
    flights: flights.map((flight) =>
      isRecord(flight) && typeof flight["lastTktTime"] === "string"
        ? { lastTktTime: flight["lastTktTime"] }
        : {},
    ),
  };
}

/** The client's context of the check: the call's ids and the booking's, and the engine's signal, never a body. */
function clientContextOf(context: CheckPayableContext) {
  return {
    operation: context.operation,
    requestId: context.requestId,
    bookingId: context.bookingId,
    searchId: context.searchId ?? null,
    staffId: context.staffId ?? null,
    signal: context.signal,
  };
}

/** What OrderPricing priced: the amount (decimal text) and currency of its expected debit, and the hold end. */
interface OrderPricing {
  readonly amount: string;
  readonly currency: string;
  readonly holdEndsAt: Date;
}

/** The PKFare Check payable (see the file header). */
export class PkfareCheckPayableCall implements CheckPayableCall {
  constructor(
    private readonly client: PkfareClient,
    private readonly targets: PkfareTargets,
  ) {}

  /** OrderPricing, then WalletBalance, each once (see the file header). */
  async check(context: CheckPayableContext, query: CheckPayableQuery): Promise<CheckPayableCallResult> {
    const { expectedDebit: debit, askedAt } = query;
    const expected = debit === undefined ? undefined : pkfareAmount(debit.amount);
    if (debit === undefined || askedAt === undefined || expected === undefined) {
      return notPayable(
        "unknown",
        new AppError("INTERNAL_ERROR", {
          message: "The order cannot be checked without its expected debit.",
        }),
        null,
      );
    }
    let target: PkfareTarget;
    try {
      const resolution = await this.targets.target({
        tenantId: context.tenantId,
        environment: context.environment,
      });
      if (!resolution.ok) {
        return notPayable("unknown", new AppError("SUPPLIER_NOT_CONFIGURED"), null);
      }
      target = resolution.target;
    } catch (error) {
      if (error instanceof AppError) {
        return notPayable("unknown", error, null);
      }
      throw error;
    }

    const priced = await this.priceOrder(context, target, query.order.supplierOrderRef);
    if (priced.kind === "answered") {
      return priced.result;
    }
    const pricing = this.readPricing(priced.answer, askedAt, debit, expected);
    if (pricing.kind === "answered") {
      return pricing.result;
    }

    const wallet = await this.readWallet(context, target);
    if (wallet.kind === "answered") {
      return wallet.result;
    }
    return this.readBalance(wallet.answer, debit.currency, expected, pricing.pricing);
  }

  /** OrderPricing of the order, once: its answer, or the outcome of a call that did not answer. */
  private async priceOrder(
    context: CheckPayableContext,
    target: PkfareTarget,
    orderNum: string,
  ): Promise<Sent> {
    const request: PkfareRequest = {
      operation: "OrderPricing",
      path: PKFARE_ORDER_PRICING_PATH,
      body: { orderPricing: { orderNum } },
      recordedRequest: { orderPricing: { orderNum } },
      recordData: recordedOrderPricingData,
    };
    return await this.send(context, target, request);
  }

  /** The hold and the amount of an OrderPricing answer (see the file header, step 2). */
  private readPricing(
    answer: PkfareAnswer,
    askedAt: Date,
    debit: { readonly currency: string },
    expected: Decimal,
  ): Priced {
    const call = recordOf(answer);
    if (answer.errorCode !== "0") {
      const outcome = outcomeOf(ORDER_PRICING_CODES, answer.errorCode);
      return { kind: "answered", result: notPayable(outcome, errorOf(outcome), call) };
    }
    const result =
      isRecord(answer.data) && isRecord(answer.data["pricingResult"]) ? answer.data["pricingResult"] : {};
    const payBy = bookingPayByOf(result);
    if (payBy === null) {
      return { kind: "answered", result: notPayable("unknown", unreadableError(), call) };
    }
    const hold = new Date(payBy.at);
    if (hold.getTime() <= askedAt.getTime()) {
      return { kind: "answered", result: notPayable("refused", refusalError(), call) };
    }
    const pricing = expectedDebitOf(result["solution"]);
    if (pricing === undefined) {
      return { kind: "answered", result: notPayable("unknown", unreadableError(), call) };
    }
    if (pricing.currency !== debit.currency) {
      return { kind: "answered", result: notPayable("unknown", unreadableError(), call) };
    }
    const amount = new Decimal(pricing.amount);
    if (amount.greaterThan(expected)) {
      return { kind: "answered", result: notPayable("higher_amount", refusalError(), call) };
    }
    return {
      kind: "priced",
      pricing: { amount: pricing.amount, currency: pricing.currency, holdEndsAt: hold },
    };
  }

  /** WalletBalance, once, with no copy of its data in the call log: its answer, or the outcome of a call that failed. */
  private async readWallet(context: CheckPayableContext, target: PkfareTarget): Promise<Sent> {
    const request: PkfareRequest = {
      operation: "WalletBalance",
      path: PKFARE_WALLET_BALANCE_PATH,
      body: {},
      recordedRequest: {},
    };
    return await this.send(context, target, request);
  }

  /** The balance of a WalletBalance answer against the expected debit (see the file header, step 3). */
  private readBalance(
    answer: PkfareAnswer,
    currency: string,
    expected: Decimal,
    pricing: OrderPricing,
  ): CheckPayableCallResult {
    const call = recordOf(answer);
    if (answer.errorCode !== "0") {
      const outcome = outcomeOf(WALLET_BALANCE_CODES, answer.errorCode);
      return notPayable(outcome, errorOf(outcome), call);
    }
    const wallets = isRecord(answer.data) ? answer.data["mainWallet"] : undefined;
    const wallet: unknown = Array.isArray(wallets) && wallets.length === 1 ? wallets[0] : undefined;
    if (!isRecord(wallet) || typeof wallet["accountStatus"] !== "string") {
      return notPayable("unknown", unreadableError(), call);
    }
    if (wallet["accountStatus"].toUpperCase() !== "VALID") {
      return notPayable("balance_short", refusalError(), call);
    }
    if (wallet["currency"] !== currency) {
      return notPayable("unknown", unreadableError(), call);
    }
    const available = pkfareAmount(wallet["availableBalance"]);
    if (available === undefined) {
      return notPayable("unknown", unreadableError(), call);
    }
    if (available.lessThan(expected)) {
      return notPayable("balance_short", refusalError(), call);
    }
    return { outcome: "payable", call, orderPricing: pricing };
  }

  /** One request through the client: its answer, or `unknown` for a call that did not answer (see the file header). */
  private async send(
    context: CheckPayableContext,
    target: PkfareTarget,
    request: PkfareRequest,
  ): Promise<Sent> {
    const started = performance.now();
    try {
      return { kind: "answer", answer: await this.client.call(target, request, clientContextOf(context)) };
    } catch (error) {
      if (error instanceof PkfareRequestRefused) {
        if (error.reason === "unknown_operation" || error.reason === "bad_path") {
          throw error;
        }
        return {
          kind: "answered",
          result: notPayable("unknown", new AppError("SUPPLIER_NOT_CONFIGURED"), null),
        };
      }
      if (!(error instanceof PkfareCallError)) {
        throw error;
      }
      const call: SupplyCallRecord | null =
        error.supplierRequestId === null
          ? null
          : {
              supplierRequestId: error.supplierRequestId,
              durationMs: Math.round(performance.now() - started),
            };
      return { kind: "answered", result: notPayable("unknown", new AppError(failureCodeOf(error)), call) };
    }
  }
}

/** What OrderPricing's answer gave: the outcome of a refusal or an unreadable answer, or the pricing that goes on. */
type Priced =
  | { readonly kind: "answered"; readonly result: NotPayable }
  | { readonly kind: "priced"; readonly pricing: OrderPricing };

/** What one request gave: PKFare's answer, or the outcome of a call that did not answer. */
type Sent =
  | { readonly kind: "answer"; readonly answer: PkfareAnswer }
  | { readonly kind: "answered"; readonly result: NotPayable };
