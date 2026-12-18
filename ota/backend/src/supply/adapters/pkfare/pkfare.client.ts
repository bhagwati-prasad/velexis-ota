// PkfareClient (OBE-159 steps 2, 3 and 6; multi-supplier plan §4.6 and §4.15, plan key BM6-01; ADR-0030 items 5 and
// 10; OADR-0019 item 1): the one class that sends every PKFare call, a JSON POST with the legacy signature in the body
// (signature.ts; ota/docs/suppliers/pkfare-facts.md PKF-004, PKF-007). No business module calls it: the PKFare adapter
// of OBE-160 onward does, through the ingestion engine.
//
// Every call, in order:
//   1. takes its host from the target the registry resolved (`SupplierHostResolver` of
//      src/supply/registry/supply-host-guard.ts, OBE-146's order and guard), and refuses any other: the host must be an
//      origin (`https://…`, or `http://` on the loopback for the fake), the path one of the table's operations' paths
//      under `/json/` of plain segments, so a path cannot name another host (the block's note of 2026-11-30: the guard
//      runs where the source's host is resolved, outside this folder, which X-060's rule 2 keeps from the registry);
//   2. decrypts the partner key of Velexis's supplier account (PBE-079's ciphertext, read through OBE-146) in memory
//      with the process's KEKs, builds `sign` and wipes the key; neither is cached, stored or logged (PKF-009);
//   3. serialises the signed body once and sends those bytes (PKF-009): POST, `redirect: "manual"` (a redirect is never
//      followed: it fails the call), within the operation's time-out (limits.ts) and the caller's signal;
//   4. writes one `supplier_requests` row through `SupplierRequestsRepository` (OBE-111) in a short tenant transaction
//      (`TenantTx`) after the answer: the provider `pkfare`, the Velexis use case in `operation`, PKFare's operation in
//      `supplier_operation` (tenant migration 0013), no Amadeus column, the caller's allow-list copy of the request and,
//      of the answer, its `errorCode` (PKFare's codes are text, so `error_codes`, which holds Amadeus's numbers, stays
//      empty) and the caller's allow-list copy of its `data`; the source's supply id. The signed body never reaches the
//      row: the copy is the caller's, made from its own body before the client adds `authentication`. A row that cannot
//      be written is logged (`pkfare.supplier_request_not_recorded`, the SQLSTATE only) and never fails the call;
//   5. logs one `pkfare.call` line of ids, operation, status, outcome, PKFare's code and duration, never a body, the
//      partner id, the key or the sign;
//   6. answers the HTTP status, PKFare's `errorCode` and `data` (a business code such as B009 is an answer: the caller
//      decides), or throws `PkfareCallError` (time-out, network error, redirect, an HTTP error status, an unreadable
//      answer) after recording the call. It never sends a request twice (limits.ts).
// A call it refuses before sending (step 1 or 2) throws `PkfareRequestRefused`, writes no row and sends nothing.
//
// Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it:
// the class, file and member names; the injection tokens `PKFARE_FETCH` and `PKFARE_KEYS`; the target and request shapes;
// the path rule; a redirect recorded as `server_error` and an unreadable 2xx answer as `server_error`; the answer copy
// kept to `errorCode` and the caller's copy of `data`; the log events `pkfare.call` and
// `pkfare.supplier_request_not_recorded`; the error classes and their kinds and reasons.
// 2026-12-03: accepted with the owner's go for wave 81.
import { Inject, Injectable, Optional } from "@nestjs/common";
import { aadFor, decryptValue, type KeyProvider } from "@velexis/crypto";
import { PinoLogger } from "nestjs-pino";
import { IdGenerator } from "../../../common/ids";
import { LOOPBACK_HOSTS } from "../../../config";
import { TenantTx } from "../../../tenancy/tenant-tx";
import {
  isForeignKeyViolation,
  SupplierRequestsRepository,
  type SupplierRequestRecord,
} from "../../supplier-requests.repository";
import {
  DEFAULT_PKFARE_LIMITS,
  isPkfareOperation,
  PKFARE_LIMITS,
  PKFARE_OPERATIONS,
  type PkfareLimits,
  type PkfareOperationName,
} from "./limits";
import { legacySign, signedBodyText } from "./signature";

/** The supplier of every row the client writes (`supplier_requests.provider`). */
export const PKFARE_PROVIDER = "pkfare";

/** Injection token of the `fetch` the client uses: the built-in one, a fake in unit tests. */
export const PKFARE_FETCH = "PKFARE_FETCH";
export type PkfareFetch = typeof fetch;

/** Injection token of the process's `KeyProvider` (the KEKs of MASTER_KEY_DIR), which decrypts the partner key. */
export const PKFARE_KEYS = "PKFARE_KEYS";

/** A path under `/json/` of plain segments (`/json/shoppingV10`, `/json/orderDetail/v14`): no host, dot, query or `%`. */
const PATH_PATTERN = /^\/json(\/[A-Za-z0-9_]+)+$/;

/** What the client calls with: the target the registry's resolver answered (`SupplierCallTarget` fits it). */
export interface PkfareTarget {
  readonly environment: "test" | "live";
  /** The guarded origin. */
  readonly host: string;
  /** The supply id the call is made through (`sup_…`), or `null` when it names none. */
  readonly supplyId: string | null;
  /** Velexis's supplier account (`sac_…`): the partner id and the partner key's envelope ciphertext (base64). */
  readonly account: {
    readonly id: string;
    readonly partnerId: string;
    readonly partnerKeyCiphertext: string | null;
    /**
     * The wallet's currency (PBE-079's non-secret column, read through OBE-146), or `null` until a verification read
     * a balance: the price call prices only in it (OBE-165, price-call.ts).
     */
    readonly walletCurrency: string | null;
  };
}

/** Who asks and what the call belongs to: ids and a signal, never a body. */
export interface PkfareCallContext {
  /** The Velexis use case or SDK method (`flights.search`): the row's `operation`. */
  readonly operation: string;
  /** The `X-Request-Id` of the triggering API call. */
  readonly requestId: string | null;
  readonly bookingId?: string | null | undefined;
  readonly searchId?: string | null | undefined;
  readonly staffId?: string | null | undefined;
  /** Aborted by the caller (the engine's deadline): the call then ends as a time-out. */
  readonly signal?: AbortSignal | undefined;
}

/** One PKFare request. */
export interface PkfareRequest {
  readonly operation: PkfareOperationName;
  /**
   * The operation's path of the version set its caller calls (limits.ts). 2026-12-16: the owner answered ADR-0030
   * question 21 ((46a)): Velexis builds on the recorded set, so a caller names that set's path (Shopping's
   * `/json/shoppingV10`, OBE-160).
   */
  readonly path: string;
  /** The body without `authentication`, which the client adds. */
  readonly body: Readonly<Record<string, unknown>>;
  /** The allow-list copy of `body` that the call log stores: never a document number or a contact. */
  readonly recordedRequest: unknown;
  /** The allow-list copy of the answer's `data` that the call log stores; without it, no `data` is stored. */
  readonly recordData?: ((data: unknown) => unknown) | undefined;
}

/** PKFare's answer to a call that reached it with a 2xx status. */
export interface PkfareAnswer {
  readonly status: number;
  /** PKFare's `errorCode` (`"0"` for success, `"B009"`, …), or `null` when the answer names none. */
  readonly errorCode: string | null;
  /** PKFare's `data`, or `undefined`. */
  readonly data: unknown;
  readonly durationMs: number;
  /** The call-log row (`sreq_…`), or `null` when it could not be written. */
  readonly supplierRequestId: string | null;
}

/** Why a call failed after it was sent. */
export type PkfareFailureKind = "timeout" | "network" | "redirect" | "http" | "unreadable";

/** A call that was sent and failed; recorded in the call log. Its message names the operation and the status only. */
export class PkfareCallError extends Error {
  constructor(
    readonly kind: PkfareFailureKind,
    readonly operation: PkfareOperationName,
    readonly status: number | null,
    readonly supplierRequestId: string | null,
  ) {
    super(`PKFare ${operation} failed: ${kind}${status === null ? "" : ` (HTTP ${String(status)})`}`);
    this.name = "PkfareCallError";
  }
}

/** Why the client sends nothing. */
export type PkfareRefusal =
  "unknown_operation" | "bad_path" | "bad_host" | "no_legacy_key" | "key_unreadable";

/** A call refused before anything was sent; no row is written. */
export class PkfareRequestRefused extends Error {
  constructor(readonly reason: PkfareRefusal) {
    super(`PKFare request refused: ${reason}`);
    this.name = "PkfareRequestRefused";
  }
}

/** Whether `host` is an origin the client may send to (see the file header, step 1). */
export function isSendableHost(host: string): boolean {
  let url: URL;
  try {
    url = new URL(host);
  } catch {
    return false;
  }
  if (url.origin !== host || url.username !== "" || url.password !== "") {
    return false;
  }
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname));
}

/** Whether `path` is a PKFare JSON path (see the file header, step 1). */
export function isSendablePath(path: string): boolean {
  return PATH_PATTERN.test(path);
}

/** What one sent request gave. */
interface Sent {
  readonly status: number | null;
  readonly outcome: SupplierRequestRecord["outcome"];
  readonly answer: Record<string, unknown> | undefined;
  readonly failure: PkfareFailureKind | undefined;
  readonly durationMs: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

@Injectable()
export class PkfareClient {
  private readonly limits: PkfareLimits;

  constructor(
    @Inject(PKFARE_FETCH) private readonly fetchFn: PkfareFetch,
    @Inject(PKFARE_KEYS) private readonly keys: KeyProvider,
    private readonly tx: TenantTx,
    private readonly supplierRequests: SupplierRequestsRepository,
    private readonly ids: IdGenerator,
    private readonly logger: PinoLogger,
    @Optional() @Inject(PKFARE_LIMITS) limits?: PkfareLimits,
  ) {
    this.limits = limits ?? DEFAULT_PKFARE_LIMITS;
  }

  /**
   * The time-out of `operation` (milliseconds): the limits the client was given (OBE-160: the PKFare search's deadline is
   * never later than Shopping's).
   */
  timeoutMsOf(operation: PkfareOperationName): number {
    return this.limits.timeoutMs[operation];
  }

  /** Sends `request` to `target` once (see the file header). */
  async call(
    target: PkfareTarget,
    request: PkfareRequest,
    context: PkfareCallContext,
  ): Promise<PkfareAnswer> {
    if (!isPkfareOperation(request.operation)) {
      throw new PkfareRequestRefused("unknown_operation");
    }
    const spec = PKFARE_OPERATIONS[request.operation];
    if (!isSendablePath(request.path)) {
      throw new PkfareRequestRefused("bad_path");
    }
    if (!isSendableHost(target.host)) {
      throw new PkfareRequestRefused("bad_host");
    }
    const text = signedBodyText(
      { partnerId: target.account.partnerId, sign: await this.sign(target) },
      request.body,
    );

    const sent = await this.send(
      `${target.host}${request.path}`,
      text,
      this.limits.timeoutMs[spec.name],
      context,
    );
    const supplierRequestId = await this.record(target, request, context, sent);
    const errorCode = typeof sent.answer?.["errorCode"] === "string" ? sent.answer["errorCode"] : null;
    this.log(spec.name, context, sent, errorCode, supplierRequestId);
    if (sent.failure !== undefined) {
      throw new PkfareCallError(sent.failure, spec.name, sent.status, supplierRequestId);
    }
    return Object.freeze({
      status: sent.status ?? 0,
      errorCode,
      data: sent.answer?.["data"],
      durationMs: sent.durationMs,
      supplierRequestId,
    });
  }

  /** The legacy `sign` of the target's account, from its partner key decrypted in memory and wiped at once. */
  private async sign(target: PkfareTarget): Promise<string> {
    const ciphertext = target.account.partnerKeyCiphertext;
    if (ciphertext === null || ciphertext === "") {
      throw new PkfareRequestRefused("no_legacy_key");
    }
    let key: Buffer;
    try {
      key = await decryptValue(Buffer.from(ciphertext, "base64"), {
        aad: aadFor("platform", "supplier_accounts", "partner_key_ciphertext", target.account.id),
        keys: this.keys,
      });
    } catch {
      // The cause is the envelope's (a KEK missing, a tampered ciphertext): not passed on, nothing of the key in it.
      throw new PkfareRequestRefused("key_unreadable");
    }
    try {
      return legacySign(target.account.partnerId, key);
    } finally {
      key.fill(0);
    }
  }

  /** One POST of `text`, within `timeoutMs` and the caller's signal; never repeated. */
  private async send(
    url: string,
    text: string,
    timeoutMs: number,
    context: PkfareCallContext,
  ): Promise<Sent> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = context.signal === undefined ? timeout : AbortSignal.any([timeout, context.signal]);
    const started = performance.now();
    const elapsed = (): number => Math.round(performance.now() - started);
    let response: Response;
    let body: string;
    try {
      response = await this.fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "accept-encoding": "gzip",
        },
        body: text,
        redirect: "manual",
        signal,
      });
      body = await response.text();
    } catch {
      const timedOut = signal.aborted;
      return {
        status: null,
        outcome: timedOut ? "timeout" : "network_error",
        answer: undefined,
        failure: timedOut ? "timeout" : "network",
        durationMs: elapsed(),
      };
    }
    const status = response.status;
    let answer: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = body === "" ? undefined : JSON.parse(body);
      answer = isRecord(parsed) ? parsed : undefined;
    } catch {
      answer = undefined;
    }
    if (status >= 300 && status < 400) {
      return { status, outcome: "server_error", answer, failure: "redirect", durationMs: elapsed() };
    }
    if (status >= 400) {
      return {
        status,
        outcome: status >= 500 ? "server_error" : "client_error",
        answer,
        failure: "http",
        durationMs: elapsed(),
      };
    }
    if (answer === undefined) {
      return { status, outcome: "server_error", answer, failure: "unreadable", durationMs: elapsed() };
    }
    return { status, outcome: "success", answer, failure: undefined, durationMs: elapsed() };
  }

  /** The answer's copy for the call log: PKFare's code and the caller's copy of `data` (see the file header). */
  private recordedAnswer(request: PkfareRequest, sent: Sent): unknown {
    if (sent.answer === undefined) {
      return undefined;
    }
    const errorCode = sent.answer["errorCode"];
    const data = sent.answer["data"];
    return {
      errorCode: typeof errorCode === "string" ? errorCode : null,
      ...(request.recordData === undefined || data === undefined ? {} : { data: request.recordData(data) }),
    };
  }

  /** Writes the call's row (step 4 of the file header); `null` when it could not be written. */
  private async record(
    target: PkfareTarget,
    request: PkfareRequest,
    context: PkfareCallContext,
    sent: Sent,
  ): Promise<string | null> {
    const record: SupplierRequestRecord = {
      id: this.ids.newId("sreq"),
      environment: target.environment,
      provider: PKFARE_PROVIDER,
      operation: context.operation,
      amadeusApi: null,
      amadeusOperationId: null,
      supplierOperation: request.operation,
      httpMethod: "POST",
      path: request.path,
      officeId: null,
      httpStatus: sent.status,
      outcome: sent.outcome,
      errorCodes: [],
      durationMs: sent.durationMs,
      correlationId: null,
      requestId: context.requestId,
      requestBody: request.recordedRequest,
      responseBody: this.recordedAnswer(request, sent),
      bookingId: context.bookingId ?? null,
      searchId: context.searchId ?? null,
      staffId: context.staffId ?? null,
      supplyId: target.supplyId,
    };
    try {
      try {
        await this.tx.run((trx) => this.supplierRequests.insert(trx, record));
      } catch (error) {
        if (!isForeignKeyViolation(error) || (record.bookingId === null && record.searchId === null)) {
          throw error;
        }
        // The booking or search is not committed (or not the tenant's): keep the row without the link.
        await this.tx.run((trx) =>
          this.supplierRequests.insert(trx, { ...record, bookingId: null, searchId: null }),
        );
      }
      return record.id;
    } catch (error) {
      const code = isRecord(error) && typeof error["code"] === "string" ? error["code"] : undefined;
      this.logger.warn(
        { supplierRequestId: record.id, pkfareOperation: request.operation, code },
        "pkfare.supplier_request_not_recorded",
      );
      return null;
    }
  }

  /** The one log line of a call: ids, statuses, PKFare's code and duration, never a body or a credential. */
  private log(
    operation: PkfareOperationName,
    context: PkfareCallContext,
    sent: Sent,
    errorCode: string | null,
    supplierRequestId: string | null,
  ): void {
    const fields = {
      supplierRequestId,
      pkfareOperation: operation,
      operation: context.operation,
      requestId: context.requestId,
      status: sent.status,
      outcome: sent.outcome,
      errorCode,
      durationMs: sent.durationMs,
    };
    if (sent.outcome === "success") {
      this.logger.info(fields, "pkfare.call");
    } else {
      this.logger.warn(fields, "pkfare.call");
    }
  }
}
