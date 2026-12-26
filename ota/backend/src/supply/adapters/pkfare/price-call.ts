// The PKFare adapter's price call until OBE-162 (OBE-160; point (3) (i) of its block's note of 2026-12-16). Since this
// task the readers of stored offers serve a PKFare offer (shopping/offers.repository.ts, src/supply/readers/), so
// flights.price can route a PKFare offer to this adapter (the engine's Price goes to the source of the offers' rows).
// PrecisePricing and the single-use price reference are OBE-162's, so until then the call answers `unavailable` with
// `503 SUPPLIER_UNAVAILABLE`, a code flights.price lists, and sends nothing, rather than the engine's internal error for
// an action an adapter lacks. Proposed (lead), made after the owner's go for wave 87 and named in the wave's report, where
// the owner may change it: this answer and the class's name.
// 2026-12-17: accepted with the owner's go for wave 88.
//
// 2026-12-17 (OBE-162 steps 3, 4 and 7; multi-supplier plan §4.1 and §4.10, plan key BM6-05; ADR-0030 items 4 and 13;
// OADR-0019 item 8): the call prices with PrecisePricing V12, and the `503` answer of before is gone. Price, a re-price
// and a load of a PKFare priced offer go through it (the engine routes by the rows' supplier, and gives Price no deadline
// of its own: the client's time-out of PrecisePricing applies, limits.ts). `send`, in order:
//   1. the request (price-request.ts), from the stored offer's complete price reference alone: two offers are refused
//      `422 OFFER_COMBINATION_INVALID` with `details.reason` `not_combinable` before any call (PrecisePricing prices one
//      solution), and a reference that cannot be read back is an internal error, never guessed;
//   2. the target (targets.ts): none answers `unavailable` with `424 SUPPLIER_NOT_CONFIGURED`, nothing sent;
//   3. PrecisePricing (`/json/precisePricing_V12`, the recorded set's path) through `PkfareClient.call`, once, with the
//      call's ids (the use case, the request, the search of flights.price or the booking of a re-price) and the
//      engine's signal: the client signs it, sends it once and writes its `supplier_requests` row (PKFare's
//      `PrecisePricing`, the request as sent, which holds no traveller, and of the answer its code, its `solutionId` and
//      `solutionKey` and the number of its flights and segments: no amount). No retry with "direct pricing" (PKF-027):
//      its answer is a new offer the traveller must see first, which a price of this offer cannot answer; calls of two
//      requests at the same time are not serialised (PKF-029): PKFare's B035 is classified as any code;
//   4. the outcome, by the table below; on `priced` the answer's allow-list copy (priced-offer-reader.ts), the confirmed
//      offer, and until when its price reference holds (`supplierValidUntil`).
//
//   What happened                                                         Outcome      Public error
//   no target; the client refused before sending for the host or the key  unavailable  424 SUPPLIER_NOT_CONFIGURED
//   (OBE-165) a pricing stored as a priced offer (`askedAt`) while the     unavailable  424 SUPPLIER_NOT_CONFIGURED
//     account has no wallet currency or the offers' is another; nothing
//     sent
//   code 0 with a readable solution that confirms the offer               priced       —
//   B016 (near take-off), B019 (no supplier), B020 (no price), B021 (no   sold_out     409 SOLD_OUT
//     seat in the booking code), B026 (the last ticketing time not enough)
//   B002, B003 (the account), P001, P002, P004, P005, P009 (the request),  refused      502 SUPPLIER_ERROR
//     B015 (pricing failed), B018 (an airline or flight restriction), B039,
//     B068 (the segments differ from the solutionId's)
//   S001, B013, B024 (PKFare's time-out), B035, B046, B121, any other      unavailable  503 SUPPLIER_UNAVAILABLE
//     code, an answer without a code; a network error, a dropped
//     connection; HTTP 502, 503 or 429
//   the client's time-out; HTTP 504                                       unavailable  504 SUPPLIER_TIMEOUT
//   code 0 without a solution that can be read or that confirms the       unavailable  502 SUPPLIER_ERROR
//     offer; another HTTP error, a redirect, an answer that is not JSON
// The codes are those of PrecisePricing V12's Error Code List (`API Docs/API Reference/Air ticket booking
// APIs/PrecisePricing V12.md`, the page PKF-114 names; no facts row lists them). No PKFare code or text leaves the
// adapter: every error is the catalogue's, without a supplier issue (a PKFare source is Velexis's, OBE-151). A refusal
// that the client cannot have caused (an operation or path outside its table) is a defect and is thrown, as is any
// error that is not the client's.
//
// The validity (step 7): PrecisePricing gives no validity time for its price (PKF-026), and PreciseBooking must follow it
// within 30 minutes (PKF-025), so a PKFare priced offer's reference holds PKFARE_REFERENCE_VALIDITY_MS from the time
// the caller asked (`PriceQuery.askedAt`, read before PrecisePricing was sent), never later than the earliest latest
// ticketing time (`latestTktTime`, GMT) of the answer's flights when one comes (none came in the recorded answers,
// PKF-131; Q42 open). No margin: OBE-169 prices again before every order. A `latestTktTime` that cannot be read leaves
// the validity unknown, and a query without `askedAt` (a load, whose answer is not stored as a priced offer) answers
// none: a reference without a validity is never consumed, so never sent.
//
// Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it:
// the table above (unknown codes and an answer without a code `503`), no direct-pricing retry, no serialisation across
// requests, `not_combinable` for two offers, the 30 minutes from the time asked with no margin, the validity left unknown
// by a `latestTktTime` that cannot be read, the copy the call log keeps, and the names of this file.
// 2026-12-18: accepted with the owner's go for wave 89.
//
// 2026-12-18 (OBE-165 steps 2 and 5; multi-supplier plan §4.10, plan key BM6-08; OADR-0020 items 1 and 2): the expected
// debit. PKFare is paid from Velexis's wallet (PKF-055), so a pricing stored as a priced offer (a query with `askedAt`:
// flights.price and the checkout's re-price) answers, beside the confirmed offer, what PKFare is expected to debit for
// it (`expectedDebit`, src/supply/interface/adapter.ts), which the priced offer stores and no answer returns:
//   - the fee is the solution's `merchantFee` (the plan's "merchant fee"; Ticketing's `transactionExpense`, PKF-057);
//   - the order amount is the rest of PKF-056's total: for each traveller type the solution counts (`adults` with
//     `adtFare` and `adtTax`, `children` with `chdFare` and `chdTax`, `infants` with `infFare` and `infTax`), fare plus
//     tax plus `tktFee`, times the count, summed, plus `platformServiceFee`;
//   - the debit is the order amount plus the fee (PKF-056's total, Ticketing's `payAmount`, PKF-057), in the solution's
//     currency.
// `expectedDebitOf` computes both with decimal.js from the confirmed answer's allow-list copy (priced-offer-reader.ts
// `storedPricingAnswerOf`), each member read by the offer reader's rules (offer-reader.ts `pkfareAmount`,
// `pkfareCount`), exactly and never rounded: so the debit equals the confirmed offer's `grandTotal`, but is computed
// apart from it, and a later post-action hook of the engine (OBE-192) cannot move it. A member that cannot be read
// already made the answer unreadable (`502 SUPPLIER_ERROR`) before. Nothing is converted: before sending, such a pricing
// is refused `unavailable` with `424 SUPPLIER_NOT_CONFIGURED`, nothing sent and no call-log row, as a source without a
// target, when Velexis's account names no wallet currency (`walletCurrency`, PBE-079's column, read through OBE-146;
// `null` until a verification reads a balance, PBE-084) or the offers are in another currency; the answer's currency
// must equal the offers' (priced-offer-reader.ts), so the debit is in the wallet's currency. A load (no `askedAt`), whose
// answer is not stored as a priced offer, answers no debit and is not refused. Every recorded answer has fees of 0
// (65.42 and 64.09 USD, each with a fee of 0, the debits Ticketing recorded for the same orders). A fee above 0 stays in
// the offer's price, as the offer reader puts it, until PKFare answers whether a prepaid buyer pays one (the owner's
// answer of 2026-12-18, "Ask PKFare about fee": this is built meanwhile, and the choice stays open until PKFare answers).
// Proposed (lead), made after the owner's go for wave 89 and named in the wave's report, where the owner may change it:
// the fee as `merchantFee` and the order amount as the rest of PKF-056's total, the debit computed apart from the price,
// the refusal before sending and its `424`, no debit for a load, and the name `expectedDebitOf`.
// 2026-12-19: accepted with the owner's go for wave 90. 2026-12-22 (OBE-164, a rider of the owner's answer of 2026-12-21,
// "Yes, widen both (Recommended)"): the question asked of PKFare about the fee is Q53 of ota/docs/suppliers/pkfare-facts.md,
// in the message that is not sent until the owner says so. 2026-12-26 (FIX-W95-COMMENTS): the message is recorded as
// sent by the owner's answer "Sent already" of 2026-12-25 (the day it went is not known); as of 2026-12-26 PKFare has
// not answered it (the owner's answer "Not yet").
//
// 2026-12-22 (OBE-164 steps 2 to 4; multi-supplier plan §4.8, §4.10 and §4.11, plan key BM6-07; ADR-0030 items 4 and 12;
// the lead's rulings (a) to (d) of the block's note of 2026-12-22): never sold without readable fare rules. A pricing
// stored as a priced offer (a query with `askedAt`: flights.price, and the checkout's re-price, which a PKFare checkout
// reaches from OBE-169 on) asks Penalty V4 (`/json/penaltyV4`, the recorded set's path; penalty.ts) for the offer right
// after a PrecisePricing answer that confirms it and gives its debit: PKF-028 asks for Penalty within 30 minutes and only
// suggests 10 seconds, which flights.price does not wait. Penalty goes once, never repeated, through the same client and
// target as PrecisePricing, with the call's ids and the engine's signal, within its time-out (20 s, limits.ts); its
// request is built from the confirmed answer's copy (penalty.ts: the answered `solutionId` and segments, `brandFare` and
// the tags when the solution carries them, nothing of the travellers), and its own call-log row keeps the request as
// sent and, of the answer, its code and the number of its texts, never a text. A load (no `askedAt`) asks no Penalty and
// answers as before. The outcome then follows the table below, after the priced row above:
//
//   What happened                                                         Outcome      Public error
//   (OBE-164) Penalty answers code 0 with at least one text that can be   priced       —
//     read (penalty.ts): the copy `{ solution, penalty }` is stored
//   (OBE-164) Penalty refused by any code but 0 (S001, P001, B002, B003,  refused      409 SOLD_OUT
//     B023 and any other), an answer without a code or without a text
//     that can be read; a network error, a dropped connection, any HTTP
//     error, the client's time-out, the engine's abort; the client
//     refused before sending for the host or the key
// No priced offer is stored then; the call-log rows of PrecisePricing and Penalty stay, and `call` names Penalty's row
// (none when the client refused before sending). The priced outcome's `call` stays PrecisePricing's row. A refusal that
// the client cannot have caused (an operation or path outside its table) is a defect and is thrown, as for PrecisePricing.
// Penalty's kept texts are answered as the priced offer's fare rules' text (the owner's answer of 2026-12-21, "(i)
// Readable, terms unknown (Recommended)": the terms are shown as unknown, the text is kept as the fare rule's text); they
// are the airline's rule text, not a PKFare code or error text, which still never leave the adapter.
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// Penalty sent at once after PrecisePricing (not 10 seconds later), only for a pricing stored as a priced offer, the
// table's rows above, `call` naming Penalty's row on its refusal, and the names `fareRulesOf`, `withoutReadableRules` and
// `clientContextOf`. 2026-12-23: accepted with the owner's go for wave 93.
import { AppError, type ErrorCode } from "@velexis/errors";
import type { Decimal } from "decimal.js";
import type {
  ExpectedDebit,
  PriceCall,
  PriceCallResult,
  PriceOffer,
  PriceQuery,
  RequestedOffer,
  SupplyCallContext,
  SupplyCallRecord,
} from "../../interface";
import { PKFARE_TRAVELLER_TYPES, pkfareAmount, pkfareCount } from "./offer-reader";
import {
  PkfareCallError,
  PkfareRequestRefused,
  type PkfareAnswer,
  type PkfareClient,
  type PkfareRequest,
  type PkfareTarget,
} from "./pkfare.client";
import { PKFARE_PENALTY_PATH, penaltyRequestOf, readablePenaltyTexts, recordedPenaltyData } from "./penalty";
import {
  confirmedPkfareOffersOf,
  readPkfarePricingReply,
  storedPricingAnswerOf,
  withStoredPenalty,
} from "./priced-offer-reader";
import { priceReferenceOf } from "./price-reference";
import { PKFARE_PRECISE_PRICING_PATH, preparePkfarePricing } from "./price-request";
import type { PkfareTargets } from "./targets";

/** How long a PKFare price reference holds from the time asked: PreciseBooking within 30 minutes (PKF-025). */
export const PKFARE_REFERENCE_VALIDITY_MS = 30 * 60_000;

/** PrecisePricing's codes of a fare that is gone (see the file header): `409 SOLD_OUT`. */
export const PKFARE_PRICE_SOLD_OUT_CODES: ReadonlySet<string> = new Set([
  "B016",
  "B019",
  "B020",
  "B021",
  "B026",
]);

/** PrecisePricing's codes of a refusal of the account or the request (see the file header): `502 SUPPLIER_ERROR`. */
export const PKFARE_PRICE_REFUSED_CODES: ReadonlySet<string> = new Set([
  "B002",
  "B003",
  "P001",
  "P002",
  "P004",
  "P005",
  "P009",
  "B015",
  "B018",
  "B039",
  "B068",
]);

/**
 * PrecisePricing's codes of a supplier unavailable for now (see the file header): `503 SUPPLIER_UNAVAILABLE`, as any
 * other code and an answer without a code.
 */
export const PKFARE_PRICE_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  "S001",
  "B013",
  "B024",
  "B035",
  "B046",
  "B121",
]);

/** The context of a PKFare Price call: the interface's ids, and the booking a re-price belongs to (the call log's). */
export type PkfarePriceContext = SupplyCallContext & { readonly bookingId?: string | undefined };

type NotPriced = Exclude<PriceCallResult, { outcome: "priced" }>;
type Priced = Extract<PriceCallResult, { outcome: "priced" }>;
type JsonObject = Record<string, unknown>;

/** A PrecisePricing answer that confirms the offer: its outcome without fare rules, and the solution's copy. */
interface Confirmed {
  readonly outcome: "confirmed";
  readonly priced: Priced;
  readonly stored: { readonly solution: JsonObject };
}

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `latestTktTime` as the page gives it (`yyyy-MM-dd HH:mm:ss`, GMT; the seconds optional). */
const TICKETING_TIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?$/;

/** The outcome of PKFare's refusal code (`null`: an answer without a code), by the table of the file header. */
export function pricingRefusalOf(code: string | null): NotPriced {
  if (code !== null && PKFARE_PRICE_SOLD_OUT_CODES.has(code)) {
    return { outcome: "sold_out", error: new AppError("SOLD_OUT"), call: null };
  }
  if (code !== null && PKFARE_PRICE_REFUSED_CODES.has(code)) {
    return { outcome: "refused", error: new AppError("SUPPLIER_ERROR"), call: null };
  }
  return { outcome: "unavailable", error: new AppError("SUPPLIER_UNAVAILABLE"), call: null };
}

/** The outcome of a call the client sent and that failed (see the file header). */
function callFailure(error: PkfareCallError, call: SupplyCallRecord | null): NotPriced {
  let code: ErrorCode;
  if (error.kind === "timeout" || (error.kind === "http" && error.status === 504)) {
    code = "SUPPLIER_TIMEOUT";
  } else if (
    error.kind === "network" ||
    (error.kind === "http" && (error.status === 502 || error.status === 503 || error.status === 429))
  ) {
    code = "SUPPLIER_UNAVAILABLE";
  } else {
    code = "SUPPLIER_ERROR";
  }
  return { outcome: "unavailable", error: new AppError(code), call };
}

/** An answer that came but cannot be read or does not confirm the offer: `unavailable`, `502 SUPPLIER_ERROR`. */
function unreadableAnswer(call: SupplyCallRecord): NotPriced {
  return {
    outcome: "unavailable",
    error: new AppError("SUPPLIER_ERROR", { message: "The supplier's pricing answer could not be read." }),
    call,
  };
}

/**
 * OBE-164: the offer has no readable fare rules (Penalty failed, was late or answered what cannot be read): not sold,
 * `refused` with `409 SOLD_OUT` in the catalogue's words, with Penalty's row when one was written (see the file header).
 */
function withoutReadableRules(call: SupplyCallRecord | null): NotPriced {
  return { outcome: "refused", error: new AppError("SOLD_OUT"), call };
}

/** The client's context of a call of `context`: its ids and the engine's signal, never a body. */
function clientContextOf(context: PkfarePriceContext) {
  return {
    operation: context.operation,
    requestId: context.requestId,
    bookingId: context.bookingId ?? null,
    searchId: context.searchId ?? null,
    staffId: context.staffId ?? null,
    signal: context.signal,
  };
}

/** The copy of an answer's `data` that the call log keeps: the solution's references and counts, no amount. */
export function recordedPricingData(data: unknown): unknown {
  if (!isRecord(data)) {
    return {};
  }
  const solution = isRecord(data["solution"]) ? data["solution"] : {};
  const references: JsonObject = {};
  for (const member of ["solutionId", "solutionKey"]) {
    if (typeof solution[member] === "string") {
      references[member] = solution[member];
    }
  }
  return {
    ...references,
    flights: Array.isArray(data["flights"]) ? data["flights"].length : 0,
    segments: Array.isArray(data["segments"]) ? data["segments"].length : 0,
  };
}

/**
 * The earliest `latestTktTime` of the answer's flights: `null` when none names one, `undefined` when one cannot be read
 * (the validity is then unknown; see the file header).
 */
export function earliestTicketingTimeOf(data: JsonObject): Date | null | undefined {
  let earliest: Date | null = null;
  for (const flight of Array.isArray(data["flights"]) ? data["flights"] : []) {
    const value: unknown = isRecord(flight) ? flight["latestTktTime"] : undefined;
    if (value === undefined || value === null || value === "") {
      continue;
    }
    const match = typeof value === "string" ? TICKETING_TIME.exec(value) : null;
    const at = match === null ? Number.NaN : Date.parse(`${match[1]}T${match[2]}${match[3] ?? ":00"}Z`);
    if (Number.isNaN(at)) {
      return undefined;
    }
    if (earliest === null || at < earliest.getTime()) {
      earliest = new Date(at);
    }
  }
  return earliest;
}

/** Until when the answer's price reference holds (see the file header), or `undefined` when it is unknown. */
export function supplierValidUntilOf(askedAt: Date | undefined, data: JsonObject): Date | undefined {
  const latest = earliestTicketingTimeOf(data);
  if (askedAt === undefined || latest === undefined) {
    return undefined;
  }
  const until = askedAt.getTime() + PKFARE_REFERENCE_VALIDITY_MS;
  return new Date(latest === null ? until : Math.min(until, latest.getTime()));
}

/**
 * The expected debit of a confirmed solution (see the file header, OBE-165): the order amount (fare plus tax plus `tktFee`
 * per traveller of each type the solution counts, plus `platformServiceFee`) plus the fee (`merchantFee`), and the fee,
 * in the solution's currency, exact; `undefined` when a member cannot be read by the offer reader's rules.
 */
export function expectedDebitOf(solution: unknown): ExpectedDebit | undefined {
  if (!isRecord(solution)) {
    return undefined;
  }
  const currency = solution["currency"];
  const ticketing = pkfareAmount(solution["tktFee"]);
  const platform = pkfareAmount(solution["platformServiceFee"]);
  const fee = pkfareAmount(solution["merchantFee"]);
  if (
    typeof currency !== "string" ||
    ticketing === undefined ||
    platform === undefined ||
    fee === undefined
  ) {
    return undefined;
  }
  let order: Decimal = platform;
  for (const { prefix, count: member } of PKFARE_TRAVELLER_TYPES) {
    const travellers = pkfareCount(solution[member]);
    if (travellers === undefined) {
      return undefined;
    }
    if (travellers === 0) {
      continue;
    }
    const fare = pkfareAmount(solution[`${prefix}Fare`]);
    const tax = pkfareAmount(solution[`${prefix}Tax`]);
    if (fare === undefined || tax === undefined) {
      return undefined;
    }
    order = order.plus(fare.plus(tax).plus(ticketing).times(travellers));
  }
  return { amount: order.plus(fee).toFixed(), currency, fee: fee.toFixed() };
}

/** Whether `offers` are priced in the wallet's currency of the target's account (see the file header, OBE-165). */
function inWalletCurrency(target: PkfareTarget, offers: readonly PriceOffer[]): boolean {
  const wallet = target.account.walletCurrency;
  return wallet !== null && offers.every((offer) => offer.currency === wallet);
}

/**
 * The PKFare price call (see the file header): PrecisePricing for the offer of a price query, then, for a pricing stored
 * as a priced offer, Penalty for its fare rules (OBE-164).
 */
export class PkfarePriceCall implements PriceCall {
  constructor(
    private readonly client: PkfareClient,
    private readonly targets: PkfareTargets,
  ) {}

  /**
   * PrecisePricing for the query's offer, its answer read by the adapter's priced-offer reader; with `askedAt`, Penalty
   * after it (OBE-164).
   */
  async send(context: PkfarePriceContext, query: PriceQuery): Promise<PriceCallResult> {
    const preparation = preparePkfarePricing(query.offers);
    if (preparation.kind === "not_combinable") {
      return {
        outcome: "refused",
        error: new AppError("OFFER_COMBINATION_INVALID", {
          message: "These offers cannot be priced together.",
          details: { offerIds: query.offers.map((offer) => offer.id), reason: "not_combinable" },
        }),
        call: null,
      };
    }
    if (preparation.kind === "unreadable_reference") {
      throw new Error("a stored offer of the source has no price reference that can be read");
    }
    let resolution: Awaited<ReturnType<PkfareTargets["target"]>>;
    try {
      resolution = await this.targets.target({
        tenantId: context.tenantId,
        environment: context.environment,
      });
    } catch (error) {
      if (error instanceof AppError) {
        return { outcome: "unavailable", error, call: null };
      }
      throw error;
    }
    if (!resolution.ok) {
      return { outcome: "unavailable", error: new AppError("SUPPLIER_NOT_CONFIGURED"), call: null };
    }
    // OBE-165: a pricing stored as a priced offer is priced in the wallet's currency only, nothing converted.
    if (query.askedAt !== undefined && !inWalletCurrency(resolution.target, query.offers)) {
      return { outcome: "unavailable", error: new AppError("SUPPLIER_NOT_CONFIGURED"), call: null };
    }
    const pricing: PkfareRequest = {
      operation: "PrecisePricing",
      path: PKFARE_PRECISE_PRICING_PATH,
      body: { pricing: preparation.request.pricing },
      // The request as sent: the offer's names and the options, no traveller.
      recordedRequest: preparation.request,
      recordData: recordedPricingData,
    };
    const started = performance.now();
    let answer: PkfareAnswer;
    try {
      answer = await this.client.call(resolution.target, pricing, clientContextOf(context));
    } catch (error) {
      if (error instanceof PkfareRequestRefused) {
        if (error.reason === "unknown_operation" || error.reason === "bad_path") {
          throw error;
        }
        return { outcome: "unavailable", error: new AppError("SUPPLIER_NOT_CONFIGURED"), call: null };
      }
      if (error instanceof PkfareCallError) {
        const call =
          error.supplierRequestId === null
            ? null
            : {
                supplierRequestId: error.supplierRequestId,
                durationMs: Math.round(performance.now() - started),
              };
        return callFailure(error, call);
      }
      throw error;
    }
    const read = answerOf(answer, query);
    if (read.outcome !== "confirmed") {
      return read;
    }
    // OBE-164: a pricing stored as a priced offer is never priced without readable fare rules (Penalty); a load asks none.
    if (query.askedAt === undefined) {
      return read.priced;
    }
    const rules = await this.fareRulesOf(resolution.target, context, read.stored, answer.data);
    if (rules.outcome !== "read") {
      return rules;
    }
    const response = withStoredPenalty(read.stored, rules.texts);
    return {
      ...read.priced,
      pricedOffer: { ...read.priced.pricedOffer, reply: readPkfarePricingReply(response) },
      // The answer's allow-list copy with Penalty's kept texts (priced-offer-reader.ts): no traveller, document or card.
      response,
    };
  }

  /**
   * OBE-164: Penalty for the confirmed solution, right after PrecisePricing (see the file header): its kept texts, or
   * `refused` with `409 SOLD_OUT` when it fails, is late or answers what cannot be read.
   */
  private async fareRulesOf(
    target: PkfareTarget,
    context: PkfarePriceContext,
    stored: { readonly solution: JsonObject },
    data: unknown,
  ): Promise<{ readonly outcome: "read"; readonly texts: readonly string[] } | NotPriced> {
    const reference = priceReferenceOf(stored.solution);
    if (reference === undefined) {
      throw new Error("a confirmed solution of the source has no price reference");
    }
    const request = penaltyRequestOf(reference, isRecord(data) ? data["solution"] : undefined);
    const penalty: PkfareRequest = {
      operation: "Penalty",
      path: PKFARE_PENALTY_PATH,
      body: { penalty: request.penalty },
      // The request as sent: the confirmed offer's names, no traveller.
      recordedRequest: request,
      recordData: recordedPenaltyData,
    };
    const started = performance.now();
    let answer: PkfareAnswer;
    try {
      answer = await this.client.call(target, penalty, clientContextOf(context));
    } catch (error) {
      if (error instanceof PkfareRequestRefused) {
        if (error.reason === "unknown_operation" || error.reason === "bad_path") {
          throw error;
        }
        return withoutReadableRules(null);
      }
      if (error instanceof PkfareCallError) {
        return withoutReadableRules(
          error.supplierRequestId === null
            ? null
            : {
                supplierRequestId: error.supplierRequestId,
                durationMs: Math.round(performance.now() - started),
              },
        );
      }
      throw error;
    }
    const texts = readablePenaltyTexts(answer.errorCode, answer.data);
    return texts === undefined
      ? withoutReadableRules({ supplierRequestId: answer.supplierRequestId, durationMs: answer.durationMs })
      : { outcome: "read", texts };
  }
}

/**
 * The answer of a PrecisePricing call that came: its outcome by the table of the file header, or the confirmed offer
 * with the solution's copy, for which a pricing stored as a priced offer then asks Penalty (OBE-164).
 */
function answerOf(answer: PkfareAnswer, query: PriceQuery): Confirmed | NotPriced {
  const call: SupplyCallRecord = {
    supplierRequestId: answer.supplierRequestId,
    durationMs: answer.durationMs,
  };
  if (answer.errorCode !== "0") {
    return { ...pricingRefusalOf(answer.errorCode), call };
  }
  const data = answer.data;
  const stored = storedPricingAnswerOf(data);
  if (stored === undefined || !isRecord(data)) {
    return unreadableAnswer(call);
  }
  const reply = readPkfarePricingReply(stored);
  const requested: RequestedOffer[] = query.offers.map((offer) => ({
    id: offer.id,
    supplierOfferRef: offer.supplierOfferRef,
    currency: offer.currency,
  }));
  const offers = confirmedPkfareOffersOf(requested, reply.flightOffers);
  if (offers === undefined) {
    return unreadableAnswer(call);
  }
  const supplierValidUntil = supplierValidUntilOf(query.askedAt, data);
  // OBE-165: the expected debit of a pricing stored as a priced offer, from the confirmed solution's copy.
  const expectedDebit = query.askedAt === undefined ? undefined : expectedDebitOf(stored.solution);
  if (query.askedAt !== undefined && expectedDebit === undefined) {
    return unreadableAnswer(call);
  }
  return {
    outcome: "confirmed",
    stored,
    priced: {
      outcome: "priced",
      pricedOffer: { offers, reply },
      // The answer's allow-list copy (priced-offer-reader.ts): no traveller, document or card is in it.
      response: stored,
      call,
      ...(supplierValidUntil === undefined ? {} : { supplierValidUntil }),
      ...(expectedDebit === undefined ? {} : { expectedDebit }),
    },
  };
}
