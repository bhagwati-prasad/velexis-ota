// The PKFare balance read (PBE-083; platform/docs/architecture.md §7; PADR-0020 item 13; multi-supplier plan §4.6 and
// §4.15): the only PKFare call of the platform. It reads the main wallet's balance with one WalletBalance request,
//
//   POST {baseUrl}/json/walletBalance
//   Content-Type: application/json
//   {"authentication":{"partnerId":"…","sign":"…"}}
//
// (docs/pkfare/…/WalletBalance.md; the request member is written `authentication`, as the page's example and every
// PKFare client write it, while the page's schema writes `Authentication`). `sign` is the lower-case hex MD5 of the
// partner id followed by the partner key (PKF-004), the same on every request and so worth as much as the key: it is
// built at send time from the key the caller decrypted, sent in the body only, and kept nowhere (PKF-009). The
// platform never calls another PKFare API (the OTA backend does), and no host is written here: the caller gives it.
//
// What leaves this class is a classified outcome and a short error text of the HTTP status and PKFare's code
// (`HTTP 200 PKFare B207`), never the answer's body, the key, the sign or the partner id. It logs nothing; its callers
// log the outcome (PBE-084, PBE-087):
//
// - `balance`: a 2xx answer with `errorCode` "0" and exactly one `data.mainWallet` item whose `accountStatus` is VALID
//   (compared without case), whose `currency` is three capital letters and whose `availableBalance` is a number ≥ 0
//   written with at most PKFARE_BALANCE_DECIMALS decimals; only that balance and its currency are read, and the amount
//   leaves as its shortest decimal text (`"2500.75"`);
// - `rejected`: the credentials, the wallet or the host are wrong: a redirect (never followed, so the sign goes to
//   `baseUrl` only), a 4xx other than 408 and 429, a 2xx with PKFare's B002, B003 or B207 ("PKFARE wallet not
//   activated"), or a 2xx that cannot be read as above (`HTTP 200 PKFare wallet: 2 main wallets`);
// - `unavailable`: PKFare could not answer now: a 5xx, 408, 429, a timeout, a network error, or a 2xx with any other
//   code (S001, P001, …). The caller may try again later.
//
// A refusal by code keeps PKFare's code as data (`pkfareCode`), so a caller tells B207 from wrong credentials without
// reading a text. The answers are assumed from PKFare's page (its error list names only "0" and B207): the tests read
// the documented answer of X-076 and the recorded B207 of X-057 by the owner's word of 2026-12-30, and the owner
// rechecks them before production (PKF-017, PKF-059, PKF-061). In a deployed environment PKFare's sandbox answers
// B207 (PKF-059).
//
// The request has a 10-second timeout for connection and body, and at most 64 KiB of the answer is read, so a host
// that streams without end cannot hold the worker. `fetch` is Node's built-in one, looked up at each call (a test may
// wrap it). The status classes and the failure texts are AmadeusOAuthGateway's (`classifyStatus`, `describeFailure`).
import { createHash } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { classifyStatus, describeFailure, type FetchFunction } from "./amadeus-oauth.gateway";

/** The path of WalletBalance below the account's base URL. */
export const PKFARE_WALLET_BALANCE_PATH = "/json/walletBalance";

/** How long the WalletBalance request may take, connection and body included. */
export const PKFARE_BALANCE_TIMEOUT_MS = 10_000;

/** The most of an answer's body that is read. */
export const PKFARE_BALANCE_MAX_BODY_BYTES = 64 * 1024;

/** The most decimals of a balance: the minor unit of USD, the currency of every amount PKFare answered (PKF-017). */
export const PKFARE_BALANCE_DECIMALS = 2;

/** The longest error text. */
const MAX_ERROR_LENGTH = 200;

/** PKFare's codes that say the credentials or the wallet are wrong: B002 and B003 (the signature), B207 (the wallet). */
const REJECTED_CODES = new Set(["B002", "B003", "B207"]);

/** A PKFare error code such as `B207` or `0`: capital letters and digits only. */
const PKFARE_CODE = /^[A-Z0-9]{1,16}$/;

/** A plain decimal, as `String(n)` writes a number that needs no exponent: digits, then perhaps a point and digits. */
const PLAIN_DECIMAL = /^[0-9]+(\.[0-9]+)?$/;

/** What the balance read needs: the account's host, partner id and decrypted partner key. Never log it. */
export interface PkfareCredentials {
  readonly baseUrl: string;
  readonly partnerId: string;
  readonly partnerKey: string;
}

/** The outcome of one WalletBalance request. */
export type PkfareBalanceCheck =
  | {
      readonly outcome: "balance";
      readonly httpStatus: number;
      /** The main wallet's currency, three capital letters (`USD`). */
      readonly currency: string;
      /** The main wallet's `availableBalance` as its shortest decimal text (`"2500.75"`). */
      readonly available: string;
    }
  | {
      readonly outcome: "rejected" | "unavailable";
      /** The HTTP status, or `null` when no answer came (timeout, network error) or nothing was sent. */
      readonly httpStatus: number | null;
      /** PKFare's `errorCode` of a refusal by code (`B207`), or `null`. */
      readonly pkfareCode: string | null;
      /** The short error text: status and PKFare's code, never the body. */
      readonly error: string;
    };

/** Options of the gateway, for tests: another `fetch` and a shorter timeout. */
export interface PkfareBalanceGatewayOptions {
  readonly fetch?: FetchFunction;
  readonly timeoutMs?: number;
}

/** Injection token of the gateway's options; nothing provides it outside tests. */
export const PKFARE_BALANCE_GATEWAY_OPTIONS = Symbol("PKFARE_BALANCE_GATEWAY_OPTIONS");

/** WalletBalance's URL below a base URL: the URL without trailing slashes, then PKFARE_WALLET_BALANCE_PATH. */
export function walletBalanceUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${PKFARE_WALLET_BALANCE_PATH}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** PKFare's legacy `sign` (PKF-004): the lower-case hex MD5 of the partner id followed by the partner key. */
function pkfareSign(partnerId: string, partnerKey: string): string {
  return createHash("md5").update(Buffer.from(partnerId, "utf8")).update(partnerKey).digest("hex");
}

/** Reads at most `maxBytes` of the body (the rest is cancelled) and parses it as JSON; `undefined` if it is not. */
async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  if (response.body === null) {
    return undefined;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      size += value.byteLength;
      if (size >= maxBytes) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** The outcome of a 2xx answer's body (`undefined` when it was no JSON within the limit). */
function readAnswer(httpStatus: number, body: unknown): PkfareBalanceCheck {
  /** `rejected` for a success that cannot be read; the problem is one of the fixed texts below, never a value. */
  const unreadable = (problem: string): PkfareBalanceCheck => ({
    outcome: "rejected",
    httpStatus,
    pkfareCode: null,
    error: `HTTP ${httpStatus} PKFare wallet: ${problem}`.slice(0, MAX_ERROR_LENGTH),
  });
  if (body === undefined) {
    return unreadable(`not JSON within ${PKFARE_BALANCE_MAX_BODY_BYTES / 1024} KiB`);
  }
  // An errorCode that is not a code of capital letters and digits is read as none, so no text of the answer is kept.
  const code = isRecord(body) ? body["errorCode"] : undefined;
  if (!isRecord(body) || typeof code !== "string" || !PKFARE_CODE.test(code)) {
    return unreadable("no errorCode");
  }
  if (code !== "0") {
    return {
      outcome: REJECTED_CODES.has(code) ? "rejected" : "unavailable",
      httpStatus,
      pkfareCode: code,
      error: `HTTP ${httpStatus} PKFare ${code}`,
    };
  }
  const data = body["data"];
  if (!isRecord(data)) {
    return unreadable("no data");
  }
  const mainWallet = data["mainWallet"];
  if (!Array.isArray(mainWallet)) {
    return unreadable("no main wallet");
  }
  if (mainWallet.length !== 1) {
    return unreadable(`${mainWallet.length} main wallets`);
  }
  const wallet: unknown = mainWallet[0];
  if (!isRecord(wallet)) {
    return unreadable("no main wallet");
  }
  // VALID in any case: the page's enumeration is "INVALID/VALID" and its examples write `accountStatus` VALID, but
  // they write the same enumeration of the sub-buyers' `status` both VALID and `Valid`.
  const status = wallet["accountStatus"];
  if (typeof status !== "string" || status.toUpperCase() !== "VALID") {
    return unreadable("accountStatus is not VALID");
  }
  const currency = wallet["currency"];
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    return unreadable("currency is not three capital letters");
  }
  // Only the available balance is read (the other five are not); which one Ticketing debits is PKF-060's question.
  const available: unknown = wallet["availableBalance"];
  if (typeof available !== "number" || Number.isNaN(available)) {
    return unreadable("availableBalance is not a number");
  }
  if (available < 0) {
    return unreadable("availableBalance is negative");
  }
  const text = String(available);
  if (!PLAIN_DECIMAL.test(text)) {
    return unreadable("availableBalance is not a plain decimal");
  }
  if ((text.split(".")[1] ?? "").length > PKFARE_BALANCE_DECIMALS) {
    return unreadable(`availableBalance has more than ${PKFARE_BALANCE_DECIMALS} decimals`);
  }
  return { outcome: "balance", httpStatus, currency, available: text };
}

@Injectable()
export class PkfareBalanceGateway {
  private readonly fetchFunction: FetchFunction | undefined;
  private readonly timeoutMs: number;

  constructor(@Optional() @Inject(PKFARE_BALANCE_GATEWAY_OPTIONS) options?: PkfareBalanceGatewayOptions) {
    this.fetchFunction = options?.fetch;
    this.timeoutMs = options?.timeoutMs ?? PKFARE_BALANCE_TIMEOUT_MS;
  }

  /** Reads the main wallet's balance with `credentials` (see the file header). Never throws for a failed request. */
  async checkBalance(credentials: PkfareCredentials): Promise<PkfareBalanceCheck> {
    const url = walletBalanceUrl(credentials.baseUrl);
    if (!/^(https:\/\/|http:\/\/127\.0\.0\.1[:/])/.test(url)) {
      // Refuse before the sign goes anywhere: only https, or the loopback of a test's server.
      return { outcome: "rejected", httpStatus: null, pkfareCode: null, error: "base URL is not https" };
    }
    // Built here, for this request only: the sign is worth as much as the key (PKF-004, PKF-009).
    const sign = pkfareSign(credentials.partnerId, credentials.partnerKey);
    const signal = AbortSignal.timeout(this.timeoutMs);
    const fetchFunction = this.fetchFunction ?? ((input: string, init: RequestInit) => fetch(input, init));
    try {
      const response = await fetchFunction(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ authentication: { partnerId: credentials.partnerId, sign } }),
        // A redirect is never followed: fetch would send the body, sign included, to the new location.
        redirect: "manual",
        signal,
      });
      const httpStatus = response.status;
      if (httpStatus < 200 || httpStatus >= 300) {
        // Only the status counts: the body of a redirect, a refusal or an outage is not read.
        await response.body?.cancel().catch(() => undefined);
        return {
          outcome: classifyStatus(httpStatus),
          httpStatus,
          pkfareCode: null,
          error: `HTTP ${httpStatus}`,
        };
      }
      return readAnswer(httpStatus, await readJson(response, PKFARE_BALANCE_MAX_BODY_BYTES));
    } catch (error) {
      return {
        outcome: "unavailable",
        httpStatus: null,
        pkfareCode: null,
        error: describeFailure(error, this.timeoutMs),
      };
    }
  }
}
