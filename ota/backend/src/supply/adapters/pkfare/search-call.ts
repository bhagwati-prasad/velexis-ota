// The PKFare adapter's search call (OBE-160 steps 3 to 5; multi-supplier plan §4.1, §4.2 and §4.10, plan key BM6-03;
// ADR-0030 items 1, 10 and 13; OADR-0019 items 1, 3 and 8): `prepare` (search-request.ts), Shopping through the PKFare
// client of OBE-159 within the source's deadline, and the answer read into neutral offers (offer-reader.ts). The engine
// (src/supply/engine/) calls it through the adapter that the supply registry holds; no business module does. Like every
// file of the folder it imports no business module (X-060's rule 2).
//
// `send`, in order:
//   1. the target (targets.ts): the tenant's PKFare source that sells, with its guarded host and Velexis account. None
//      answers `failed` with `424 SUPPLIER_NOT_CONFIGURED` and sends nothing;
//   2. Shopping (`/json/shoppingV10`, the recorded set's path) through `PkfareClient.call` with the call's ids and the
//      engine's signal: the client signs it, sends it once and writes its `supplier_requests` row (`flights.search`,
//      PKFare's `Shopping`, the source's supply id, the request as prepared, which holds no personal data, and of the
//      answer its code, `searchKey`, `shoppingKey` and the number of solutions);
//   3. the outcome, by the table below: a late answer is `timed_out`, a failure `failed`, an answer without a readable
//      solution `empty`, else `ok` with the readable offers in the answer's order, each with its rank, and the unreadable
//      ones counted (an unreadable offer is dropped and counted, never guessed).
//
//   What happened                                                        Outcome     Public error
//   no target (step 1); the client refused before sending for the host,  failed      424 SUPPLIER_NOT_CONFIGURED
//     the partner key missing or unreadable (`PkfareRequestRefused`)
//   the client's time-out or the engine's deadline                       timed_out   504 SUPPLIER_TIMEOUT
//   HTTP 504                                                             timed_out   504 SUPPLIER_TIMEOUT
//   a network error; HTTP 502, 503 or 429                                failed      503 SUPPLIER_UNAVAILABLE
//   any other HTTP error, a redirect, an answer that is not JSON         failed      502 SUPPLIER_ERROR
//   PKFare's B009 (supplier offline, PKF-125, the one recorded refusal),  failed      503 SUPPLIER_UNAVAILABLE
//     S001, B024, B034, B035, B046, B013, B059 and B060 (Shopping V10's
//     error code list: system error, time-out, offline, concurrency,
//     look-to-book and the interface limits)
//   any other PKFare code (B002, B003, B014, B038, B039, B066, B070,      failed      502 SUPPLIER_ERROR
//     B195, P001 to P009, …), an answer without a code, or code 0
//     without `data.solutions`
//   code 0 with no solution, or with no solution that can be read        empty       —
//   code 0 with readable solutions                                       ok          —
// Every error is the catalogue's, without a supplier issue: a PKFare source is Velexis's (OBE-151), so console scope gets
// none either. A refusal that the client cannot have caused (an operation or path outside its table) is a defect and is
// thrown, as is any error that is not the client's.
//
// The deadline the engine gives the call (`deadlineMs`) is the adapter's named constant PKFARE_SEARCH_DEADLINE_MS. It
// started from the engine's default deadline (`DEFAULT_SEARCH_DEADLINE_MS`, 30 000 ms), as the block's note of
// 2026-12-02 says. 2026-12-23: OBE-167 fixed it at 8200 ms from its timed runs (ota/docs/performance.md §15): the
// smallest multiple of 100 ms at or above the slowest `duration_ms` of the PKFare `flight_search_sources` rows of its
// two runs with every PKFare answer held 8041 ms, the sandbox's 95th percentile of Shopping. The number is provisional
// until PKFare confirms it (section 14.3 of the facts file, PKF-014, Q28), 8041 ms itself was not adopted, and
// search-call.test.ts holds it below the engine's default. It is never later than the client's own time-out of Shopping
// (limits.ts), so a test that shortens that time-out through `PKFARE_LIMITS` shortens the source's deadline too, as the
// Amadeus source's deadline is its client's time-out; a rule's deadline (OBE-193) replaces it in the engine.
//
// Proposed (lead), made after the owner's go for wave 87 and named in the wave's report, where the owner may change it:
// the class `PkfareSearchCall`, the table above, the copy of the answer the call log keeps, the deadline as the smaller of
// the constant and the client's time-out, and the names of this file.
// 2026-12-17: accepted with the owner's go for wave 88.
import { AppError, type ErrorCode } from "@velexis/errors";
import type {
  SearchCall,
  SearchCallResult,
  SearchedOffer,
  SearchPreparation,
  SearchQuery,
  SupplyCallContext,
  SupplyCallRecord,
} from "../../interface";
import { readPkfareOffer, shoppingIndexOf, storedSolutionOf } from "./offer-reader";
import {
  PkfareCallError,
  PkfareRequestRefused,
  type PkfareAnswer,
  type PkfareClient,
  type PkfareRequest,
} from "./pkfare.client";
import { PKFARE_SHOPPING_PATH, preparePkfareShopping, type PkfareShoppingRequest } from "./search-request";
import type { PkfareTargets } from "./targets";

/**
 * The PKFare source's search deadline (milliseconds): 8200 ms, fixed by OBE-167 from its timed runs, provisional until
 * PKFare confirms it (see the file header).
 */
export const PKFARE_SEARCH_DEADLINE_MS = 8_200;

/** PKFare's codes of a Shopping refusal that leave the supplier unavailable for now (see the file header). */
export const PKFARE_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  "B009",
  "S001",
  "B024",
  "B034",
  "B035",
  "B046",
  "B013",
  "B059",
  "B060",
]);

/** An offer of the answer with its rank in the answer (`flight_offers.position`). */
export type PkfareSearchedOffer = SearchedOffer & { readonly position: number };

/** The search call's answer: an outcome of the interface, each `ok` offer with its rank. */
export type PkfareSearchAnswer =
  | (Omit<Extract<SearchCallResult, { outcome: "ok" }>, "offers"> & {
      readonly offers: readonly PkfareSearchedOffer[];
    })
  | Extract<SearchCallResult, { outcome: "empty" | "failed" | "timed_out" }>;

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The public error of PKFare's refusal code (see the file header). */
export function shoppingRefusalError(code: string | null): AppError {
  return new AppError(
    code !== null && PKFARE_UNAVAILABLE_CODES.has(code) ? "SUPPLIER_UNAVAILABLE" : "SUPPLIER_ERROR",
  );
}

/** The outcome of a call the client sent and that failed (see the file header). */
function callFailure(error: PkfareCallError, call: SupplyCallRecord | null): PkfareSearchAnswer {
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
  return { outcome: code === "SUPPLIER_TIMEOUT" ? "timed_out" : "failed", error: new AppError(code), call };
}

/** The copy of an answer's `data` that the call log keeps: its keys and the number of its solutions. */
function recordedData(data: unknown): unknown {
  if (!isRecord(data)) {
    return {};
  }
  const keys: JsonObject = {};
  for (const member of ["searchKey", "shoppingKey"]) {
    if (typeof data[member] === "string") {
      keys[member] = data[member];
    }
  }
  return { ...keys, solutions: Array.isArray(data["solutions"]) ? data["solutions"].length : 0 };
}

/** The answer of a call that came: its outcome by the table of the file header. */
function answerOf(answer: PkfareAnswer): PkfareSearchAnswer {
  const call: SupplyCallRecord = {
    supplierRequestId: answer.supplierRequestId,
    durationMs: answer.durationMs,
  };
  if (answer.errorCode !== "0") {
    return { outcome: "failed", error: shoppingRefusalError(answer.errorCode), call };
  }
  const data = answer.data;
  if (!isRecord(data) || !Array.isArray(data["solutions"])) {
    return { outcome: "failed", error: new AppError("SUPPLIER_ERROR"), call };
  }
  const index = shoppingIndexOf(data);
  const offers: PkfareSearchedOffer[] = [];
  let unreadable = 0;
  data["solutions"].forEach((solution: unknown, position) => {
    const payload = storedSolutionOf(solution, index);
    const offer = payload === undefined ? undefined : readPkfareOffer(payload);
    if (payload === undefined || offer === undefined) {
      unreadable += 1;
      return;
    }
    offers.push({ payload, offer, position });
  });
  return offers.length === 0
    ? { outcome: "empty", unreadable, call }
    : { outcome: "ok", offers, unreadable, cityOfAirport: {}, call };
}

/**
 * The PKFare search call (see the file header): the pure `prepare` step, Shopping through the client, and the source's
 * deadline.
 */
export class PkfareSearchCall implements SearchCall<PkfareShoppingRequest> {
  constructor(
    private readonly client: PkfareClient,
    private readonly targets: PkfareTargets,
  ) {}

  /** The source's deadline (milliseconds): the constant, never later than the client's time-out of Shopping. */
  get deadlineMs(): number {
    return Math.min(PKFARE_SEARCH_DEADLINE_MS, this.client.timeoutMsOf("Shopping"));
  }

  /** Pure: search-request.ts. */
  prepare(query: SearchQuery): SearchPreparation<PkfareShoppingRequest> {
    return preparePkfareShopping(query);
  }

  /** Shopping with the prepared request, its answer read by the adapter's offer reader (see the file header). */
  async send(context: SupplyCallContext, request: PkfareShoppingRequest): Promise<PkfareSearchAnswer> {
    let resolution: Awaited<ReturnType<PkfareTargets["target"]>>;
    try {
      resolution = await this.targets.target({
        tenantId: context.tenantId,
        environment: context.environment,
      });
    } catch (error) {
      if (error instanceof AppError) {
        return { outcome: "failed", error, call: null };
      }
      throw error;
    }
    if (!resolution.ok) {
      return { outcome: "failed", error: new AppError("SUPPLIER_NOT_CONFIGURED"), call: null };
    }
    const shopping: PkfareRequest = {
      operation: "Shopping",
      path: PKFARE_SHOPPING_PATH,
      body: { search: request.search },
      recordedRequest: request,
      recordData: recordedData,
    };
    const started = performance.now();
    let answer: PkfareAnswer;
    try {
      answer = await this.client.call(resolution.target, shopping, {
        operation: context.operation,
        requestId: context.requestId,
        searchId: context.searchId ?? null,
        staffId: context.staffId ?? null,
        signal: context.signal,
      });
    } catch (error) {
      if (error instanceof PkfareRequestRefused) {
        if (error.reason === "unknown_operation" || error.reason === "bad_path") {
          throw error;
        }
        return { outcome: "failed", error: new AppError("SUPPLIER_NOT_CONFIGURED"), call: null };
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
    return answerOf(answer);
  }
}
