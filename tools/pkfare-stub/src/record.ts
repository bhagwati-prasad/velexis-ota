// record.ts: `pnpm pkfare:record <operation> [--request <file.json>] [--scenario <name>] [--path <path>] [--set <n>]`,
// which records one answer of PKFare's sandbox as a scrubbed fixture (X-056; plan §4.15, plan key G1-02).
//
// It reads everything secret from the local environment only (the shell, or a git-ignored `.env.local`; never a flag
// or the request file): PKFARE_RECORD_SIGNATURE (`legacy` or `v2`, no default, because the mode of Velexis's Partner
// ID is not known: PKF-007, assumed), PKFARE_RECORD_PARTNER_ID and PKFARE_RECORD_BASE_URL, and for `legacy`
// PKFARE_RECORD_KEY, for `v2` PKFARE_RECORD_KEY_ID and PKFARE_RECORD_SECRET (Base64). The names follow the Amadeus
// recorder's AMADEUS_RECORD_*; the OTA backend's PKFARE_BASE_URL_* are another thing (OBE-159).
//
// It refuses to start when CI is set (to a non-empty value), in production, when a value is missing, and when the
// host is not PKFare's sandbox host (PKFARE_SANDBOX_BASE_URL, PKF-001). Then it takes the request from a file
// outside the repository, overwrites every traveller's name, birthday and document and the contact with its own
// synthetic set, signs the request (legacy: `sign` in the body's `authentication` object, PKF-004; v2: the six
// X-PK-* headers, PKF-005), sends it once, scrubs the answer by allow-list (src/scrub.ts), searches the result for
// the key, the sign, the secret, the X-PK-Signature sent, the partner id, the key id, every document number sent and
// a card number, and only then writes `fixtures/<folder>/<scenario>.json` with the status and the response time.
//
// It never prints a credential, a signature, a header, a request or answer body, or an argument it did not
// understand: only the operation, the path, the host, the mode, the status, PKFare's error code, the duration, the
// counts of kept and scrubbed values and the file it wrote. It never follows a redirect, so the credentials reach
// the sandbox host only, and it never retries. Exit codes: 0 written, 1 refused or failed, 2 usage.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import {
  ConfigError,
  defineConfig,
  env,
  type ConfigOf,
  type ConfigProblem,
  type ConfigSchema,
  type EnvSource,
} from "@velexis/config";
import { holdsCardNumber } from "@velexis/logger";
import { compileAllowList, scrubAnswer, treeMatches, type PathToken } from "./scrub";

/** The command name after `node dist/cli.js`. */
export const RECORD_COMMAND = "record";

/**
 * PKFare's sandbox host (PKF-001, stated). PKFare gives the production address only after testing (PKF-002, stated)
 * and its value is unknown (PKF-003, assumed): this check stops a wrong host, not production credentials, so record
 * with sandbox credentials only.
 */
export const PKFARE_SANDBOX_BASE_URL = "https://api.pkfare.com";

/** How long the one request may take. */
export const RECORD_TIMEOUT_MS = 60_000;

/** The scenario of a fixture recorded without `--scenario`. */
export const DEFAULT_RECORD_SCENARIO = "success";

/** The signature modes: PKFare sets one per Partner ID (PKF-006); which one Velexis's has is PKF-007 (assumed). */
export const SIGNATURE_MODES = ["legacy", "v2"] as const;
export type SignatureMode = (typeof SIGNATURE_MODES)[number];

/** The synthetic sets of travellers (`--set`). */
export const TRAVELLER_SETS = 9;

/** tools/pkfare-stub (this file is `src/record.ts` or `dist/record.js`). */
const PACKAGE_DIR = resolve(__dirname, "..");

/** Where `record` writes: tools/pkfare-stub/fixtures (X-057 commits the set). */
export const FIXTURE_DIR = join(PACKAGE_DIR, "fixtures");

/** The repository the request file must stay out of. */
const REPOSITORY_ROOT = resolve(PACKAGE_DIR, "..", "..");

interface OperationEntry {
  /** The path of the default version. */
  readonly path: string;
  /** The facts file's row that states the path (ota/docs/suppliers/pkfare-facts.md). */
  readonly fact: string;
  /** The fixture folder. */
  readonly folder: string;
  /** Whether the body holds more than the credentials; WalletBalance's does not, so it needs no request file. */
  readonly needsRequest: boolean;
  /** Only PKFare's sandbox answers it. */
  readonly sandboxOnly?: true;
}

/**
 * The operations and their paths. The default is the newest published set, because PKFare's UAT guide asks for the
 * latest version unless PKFare confirms an exception (PKF-123, stated). The default answers nothing: which set
 * Velexis certifies on is ADR-0030 question 21 (46a) and PKF-124 (assumed; money path). A `--path` given for one run
 * overrides the table, so X-057's real runs can use the set that the answer names; that answer changes only this
 * table. OrderDetail V14's path is written `V14` on its page and `v14` in its version table and the release note
 * (PKF-119): the default is `v14`, because the sandbox answered HTTP 404 at `V14` on 2026-12-15 (the owner's answer
 * of 2026-12-15: "Fix it now"). ModifyOrderStatus moves a sandbox order that is "Paid, to be issued" to ISSED
 * and works in the sandbox only (PKF-104); its path is the one on its page
 * (`API Docs/API Reference/Air ticket booking APIs/ModifyOrderStatus.md:12`), and the host check keeps it there. A
 * push such as TicketIssuanceNotify is PKFare's POST to a URL of ours (PKF-075) and cannot be recorded here: the
 * recorder has no listener (PKF-083).
 */
export const PKFARE_OPERATIONS = Object.freeze({
  Shopping: { path: "/json/shoppingV10", fact: "PKF-113", folder: "shopping", needsRequest: true },
  PrecisePricing: {
    path: "/json/precisePricing_V12",
    fact: "PKF-114",
    folder: "precise-pricing",
    needsRequest: true,
  },
  Penalty: { path: "/json/penaltyV4", fact: "PKF-115", folder: "penalty", needsRequest: true },
  AncillaryPricing: {
    path: "/json/ancillaryPricingV7",
    fact: "PKF-116",
    folder: "ancillary-pricing",
    needsRequest: true,
  },
  PreciseBooking: {
    path: "/json/preciseBooking_V8",
    fact: "PKF-117",
    folder: "precise-booking",
    needsRequest: true,
  },
  OrderPricing: {
    path: "/json/orderPricingV6",
    fact: "PKF-118",
    folder: "order-pricing",
    needsRequest: true,
  },
  OrderDetail: { path: "/json/orderDetail/v14", fact: "PKF-119", folder: "order-detail", needsRequest: true },
  CancelOrder: { path: "/json/cancel", fact: "PKF-121", folder: "cancel-order", needsRequest: true },
  Ticketing: { path: "/json/ticketing", fact: "PKF-122", folder: "ticketing", needsRequest: true },
  WalletBalance: {
    path: "/json/walletBalance",
    fact: "PKF-059",
    folder: "wallet-balance",
    needsRequest: false,
  },
  ModifyOrderStatus: {
    path: "/json/buyer/fake/modifyOrder",
    fact: "PKF-104",
    folder: "modify-order-status",
    needsRequest: true,
    sandboxOnly: true,
  },
} satisfies Readonly<Record<string, OperationEntry>>);

export type PkfareOperation = keyof typeof PKFARE_OPERATIONS;

export const OPERATION_NAMES: readonly PkfareOperation[] = Object.freeze(
  Object.keys(PKFARE_OPERATIONS) as PkfareOperation[],
);

/** A refusal or failure of `record`, with a message that names no credential, signature or body content. */
export class RecordError extends Error {
  override readonly name: string = "RecordError";
}

/** A command line `record` cannot use (exit code 2). */
export class RecordUsageError extends RecordError {
  override readonly name = "RecordUsageError";
}

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The operation named `name`: its name in the table (`Shopping`) or its fixture folder (`shopping`). */
export function findOperation(name: string): PkfareOperation {
  const found = OPERATION_NAMES.find(
    (operation) => operation === name || PKFARE_OPERATIONS[operation].folder === name,
  );
  if (found === undefined) {
    // The name is not echoed: whatever was typed there (a pasted key) must not reach the terminal log.
    throw new RecordUsageError("unknown operation (the usage below lists them)");
  }
  return found;
}

/** A path `--path` may give: `/json/` and plain segments, so it is already canonical (PKF-005; S207). */
const RECORD_PATH = /^\/json(?:\/[A-Za-z0-9_]+)+$/;

/** A scenario is a file name: lower-case words joined by hyphens. */
const SCENARIO_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Whether `value` is PKFare's sandbox host, with no path, user, password, query or fragment. */
export function isSandboxBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.origin === new URL(PKFARE_SANDBOX_BASE_URL).origin &&
    (url.pathname === "/" || url.pathname === "") &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === ""
  );
}

// ---- Credentials and signatures ----------------------------------------------------------------------------------

/** The credentials of one mode; every value comes from the environment. */
export type RecordCredentials =
  | { readonly mode: "legacy"; readonly partnerId: string; readonly key: string }
  | { readonly mode: "v2"; readonly partnerId: string; readonly keyId: string; readonly secret: string };

/** The legacy `sign`: the MD5 of the partner id followed by the partner key, in lower-case hex (PKF-004). */
export function legacySign(partnerId: string, key: string): string {
  return createHash("md5").update(`${partnerId}${key}`, "utf8").digest("hex");
}

/** The parts Signature V2 signs (PKF-005). `partnerId`, `keyId`, `timestamp` and `requestId` are the headers sent. */
export interface V2SigningInput {
  readonly path: string;
  /** The canonical query; the recorder sends none, so it is the empty string. */
  readonly query: string;
  readonly partnerId: string;
  readonly keyId: string;
  /** Unix time in seconds, 10 digits. */
  readonly timestamp: string;
  readonly requestId: string;
  /** The exact bytes sent. */
  readonly body: Uint8Array;
}

/** The path percent-decoded once, refusing an encoded `/` or `\` and `.` or `..` segments (PKF-005; S207). */
export function canonicalPath(path: string): string {
  if (/%2f|%5c/i.test(path)) {
    throw new RecordError("the path holds an encoded / or \\, which PKFare refuses (S207)");
  }
  const decoded = decodeURIComponent(path);
  if (decoded.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new RecordError("the path holds a . or .. segment, which PKFare refuses (S207)");
  }
  return decoded;
}

/**
 * Signature V2's string to sign: eight lines joined by a line feed, with none after the last (PKF-005;
 * `Docs/Guides/Signature V2.md:79-98`): the fixed first line, the canonical path, the canonical query, the partner
 * id, the key id, the timestamp, the request id, and the lower-case hex SHA-256 of the exact body bytes.
 */
export function v2StringToSign(input: V2SigningInput): string {
  return [
    "PK2-HMAC-SHA256",
    canonicalPath(input.path),
    input.query,
    input.partnerId,
    input.keyId,
    input.timestamp,
    input.requestId,
    createHash("sha256").update(input.body).digest("hex"),
  ].join("\n");
}

/** `X-PK-Signature`: the Base64 HMAC-SHA256 of the string to sign, keyed with the decoded Base64 secret. */
export function v2Signature(secret: string, stringToSign: string): string {
  return createHmac("sha256", Buffer.from(secret, "base64")).update(stringToSign, "utf8").digest("base64");
}

/** A request id: 16 to 128 characters of letters, digits and `-` (PKF-005). */
const REQUEST_ID = /^[A-Za-z0-9-]{16,128}$/;

/** The six X-PK-* headers of one request (PKF-005); every request gets its own timestamp, request id and signature. */
export function v2Headers(input: V2SigningInput, secret: string): Record<string, string> {
  if (!REQUEST_ID.test(input.requestId)) {
    throw new RecordError("the request id must be 16 to 128 letters, digits or hyphens");
  }
  if (!/^\d{10}$/.test(input.timestamp)) {
    throw new RecordError("the timestamp must be Unix time in seconds, 10 digits");
  }
  return {
    "X-PK-Auth-Version": "2",
    "X-PK-Partner-Id": input.partnerId,
    "X-PK-Key-Id": input.keyId,
    "X-PK-Timestamp": input.timestamp,
    "X-PK-Request-Id": input.requestId,
    "X-PK-Signature": v2Signature(secret, v2StringToSign(input)),
  };
}

// ---- Synthetic travellers ----------------------------------------------------------------------------------------

/**
 * The given names sent. English letters only, and no obviously fake element such as TEST: PreciseBooking refuses
 * both with P008 (PKF-105). Never the Amadeus scrubber's synthetic family names (TESTER, SAMPLE, DUMMY, …).
 */
export const SYNTHETIC_GIVEN_NAMES: readonly string[] = Object.freeze([
  "ALEX",
  "JORDAN",
  "TAYLOR",
  "MORGAN",
  "CASEY",
  "RILEY",
  "JAMIE",
  "AVERY",
  "ROWAN",
]);

/** The family names sent, under the same rules. */
export const SYNTHETIC_FAMILY_NAMES: readonly string[] = Object.freeze([
  "HARRISON",
  "BENNETT",
  "CARTER",
  "WALSH",
  "FOSTER",
  "GRAHAM",
  "PRESTON",
  "MERCER",
  "HOLLAND",
]);

/** The contact sent: addresses of example.com and a number of Ofcom's drama range (07700 900000 to 900999). */
export const SYNTHETIC_CONTACT = Object.freeze({
  email: "bookings@example.com",
  telCode: "44",
  mobile: "7700900123",
  postcode: "00000",
  address: "1 EXAMPLE ROAD",
  buyerEmail: "buyer@example.com",
  buyerTelCode: "44",
  buyerMobile: "7700900456",
});

/** Traveller `index` (from 0) of synthetic set `set` (1 to 9): its names and its document number. */
export function syntheticTraveller(
  set: number,
  index: number,
): { readonly firstName: string; readonly lastName: string; readonly document: string } {
  const given = SYNTHETIC_GIVEN_NAMES[(index + set - 1) % SYNTHETIC_GIVEN_NAMES.length] ?? "ALEX";
  const family =
    SYNTHETIC_FAMILY_NAMES[
      (Math.floor(index / SYNTHETIC_GIVEN_NAMES.length) + set - 1) % SYNTHETIC_FAMILY_NAMES.length
    ] ?? "HARRISON";
  return { firstName: given, lastName: family, document: `X${set}${String(index + 1).padStart(7, "0")}` };
}

const isoDate = (date: Date): string => date.toISOString().slice(0, 10);

/** `now` moved by whole years and months, on day 28 at the latest, so every month has it. */
function shifted(now: Date, years: number, months: number): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear() + years, now.getUTCMonth() + months, Math.min(now.getUTCDate(), 28)),
  );
}

/** A birthday that fits the traveller type on any day of travel within a year: CHD 2 to 12, INF under 2. */
function syntheticBirthday(psgType: unknown, set: number, index: number, now: Date): string {
  if (psgType === "CHD") {
    return isoDate(shifted(now, -7, 0));
  }
  if (psgType === "INF") {
    return isoDate(shifted(now, 0, -10));
  }
  const month = String(1 + (index % 12)).padStart(2, "0");
  return `${1970 + ((set * 3 + index) % 25)}-${month}-${String(10 + set).padStart(2, "0")}`;
}

/** The request after the overwrite, and every document number in it. */
export interface PreparedRequest {
  readonly body: JsonObject;
  readonly documentNumbers: readonly string[];
  readonly travellers: number;
}

/** The fields of a request that hold personal data, by key (lower case). */
const PERSONAL_KEYS: ReadonlySet<string> = new Set(
  [
    "firstName",
    "lastName",
    "middleName",
    "name",
    "contactName",
    "birthday",
    "dateOfBirth",
    "cardNum",
    "cardExpiredDate",
    "passport",
    "email",
    "contactEmail",
    "mobile",
    "contactMobile",
    "telNum",
    "telCode",
    "contactTel",
    "phone",
    "postcode",
    "address",
    "buyerEmail",
    "buyerTelCode",
    "buyerMobile",
    "ffpNumber",
    "ktn",
    "redress",
  ].map((key) => key.toLowerCase()),
);

/** Where the overwrite puts its synthetic values; a personal field anywhere else is refused. */
const OVERWRITTEN = compileAllowList([
  "booking.passengers[].firstName",
  "booking.passengers[].lastName",
  "booking.passengers[].birthday",
  "booking.passengers[].cardNum",
  "booking.passengers[].cardExpiredDate",
  "booking.ancillary[].ancillaryPassenger.firstName",
  "booking.ancillary[].ancillaryPassenger.lastName",
  ...Object.keys({ name: "", ...SYNTHETIC_CONTACT }).map((key) => `booking.contact.${key}`),
  "ticketing.name",
  "ticketing.email",
  "ticketing.telNum",
]);

const nameKey = (first: unknown, last: unknown): string =>
  `${String(first ?? "").toUpperCase()}\u0000${String(last ?? "").toUpperCase()}`;

const pointerToken = (token: string): string => token.replace(/~/g, "~0").replace(/\//g, "~1");

/** Refuses a personal field the overwrite did not write: an ffpNumber, a known traveller number, a name elsewhere. */
function refuseUnhandledPersonalData(value: unknown, path: PathToken[], pointer: string): void {
  if (Array.isArray(value)) {
    value.forEach((item: unknown, index) =>
      refuseUnhandledPersonalData(item, [...path, "[]"], `${pointer}/${index}`),
    );
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = [...path, key];
    const childPointer = `${pointer}/${pointerToken(key)}`;
    const holdsValue = (typeof child === "string" && child !== "") || typeof child === "number";
    if (holdsValue && PERSONAL_KEYS.has(key.toLowerCase()) && !treeMatches(OVERWRITTEN, childPath)) {
      throw new RecordError(
        `the request holds ${key} at ${childPointer}, which the recorder does not overwrite with synthetic data; ` +
          "remove it from the request file",
      );
    }
    refuseUnhandledPersonalData(child, childPath, childPointer);
  }
}

/**
 * The request to send: a copy of `request` in which every traveller of `booking.passengers` gets the names, the
 * birthday and (when it has one) the document number and expiry of synthetic set `set`, the names of
 * `booking.ancillary[].ancillaryPassenger` follow their traveller, and the contact of PreciseBooking and Ticketing
 * becomes the synthetic contact. A request with an `authentication` object, or with personal data the overwrite does
 * not reach, is refused: the request file holds neither credentials nor real travellers.
 */
export function prepareRequest(request: unknown, set: number, now: Date): PreparedRequest {
  if (!isRecord(request)) {
    throw new RecordError("the request file must hold a JSON object, the body without its authentication");
  }
  if (Object.keys(request).some((key) => key.toLowerCase() === "authentication")) {
    throw new RecordError(
      "the request file holds an authentication object: the recorder adds the credentials from the environment, " +
        "so remove it",
    );
  }
  const body = structuredClone(request);
  const documentNumbers: string[] = [];
  let travellers = 0;

  const booking = body["booking"];
  if (isRecord(booking)) {
    const synthetic = new Map<string, { firstName: string; lastName: string }>();
    const passengers = booking["passengers"];
    if (Array.isArray(passengers)) {
      passengers.forEach((passenger: unknown, index) => {
        if (!isRecord(passenger)) {
          throw new RecordError(`booking.passengers[${index}] is not an object`);
        }
        const traveller = syntheticTraveller(set, index);
        synthetic.set(nameKey(passenger["firstName"], passenger["lastName"]), traveller);
        passenger["firstName"] = traveller.firstName;
        passenger["lastName"] = traveller.lastName;
        passenger["birthday"] = syntheticBirthday(passenger["psgType"], set, index, now);
        if ("cardNum" in passenger) {
          passenger["cardNum"] = traveller.document;
          documentNumbers.push(traveller.document);
        }
        if ("cardNum" in passenger || "cardExpiredDate" in passenger) {
          passenger["cardExpiredDate"] = isoDate(shifted(now, 6, 0));
        }
        travellers += 1;
      });
    }
    const ancillary = booking["ancillary"];
    if (Array.isArray(ancillary)) {
      ancillary.forEach((item: unknown, index) => {
        const passenger = isRecord(item) ? item["ancillaryPassenger"] : undefined;
        if (!isRecord(passenger)) {
          return;
        }
        const traveller = synthetic.get(nameKey(passenger["firstName"], passenger["lastName"]));
        if (traveller === undefined) {
          throw new RecordError(
            `booking.ancillary[${index}].ancillaryPassenger names no traveller of booking.passengers`,
          );
        }
        passenger["firstName"] = traveller.firstName;
        passenger["lastName"] = traveller.lastName;
      });
    }
    const contact = booking["contact"];
    if (isRecord(contact)) {
      const first = syntheticTraveller(set, 0);
      contact["name"] = `${first.firstName} ${first.lastName}`;
      contact["email"] = SYNTHETIC_CONTACT.email;
      contact["telCode"] = SYNTHETIC_CONTACT.telCode;
      contact["mobile"] = SYNTHETIC_CONTACT.mobile;
      for (const key of ["postcode", "address", "buyerEmail", "buyerTelCode", "buyerMobile"] as const) {
        if (key in contact) {
          contact[key] = SYNTHETIC_CONTACT[key];
        }
      }
    }
  }

  const ticketing = body["ticketing"];
  if (isRecord(ticketing)) {
    const first = syntheticTraveller(set, 0);
    const values = {
      name: `${first.lastName}/${first.firstName}`,
      email: SYNTHETIC_CONTACT.email,
      telNum: SYNTHETIC_CONTACT.mobile,
    };
    for (const [key, synthetic] of Object.entries(values)) {
      if (key in ticketing) {
        ticketing[key] = synthetic;
      }
    }
  }

  refuseUnhandledPersonalData(body, [], "");
  return { body, documentNumbers, travellers };
}

// ---- The leak search -------------------------------------------------------------------------------------------

/** A value no fixture may hold, by what it is; the label is printed, the value never. */
export interface SearchedValue {
  readonly label: string;
  readonly value: string;
}

/** The forms a value may take in a JSON file: as it is, JSON-escaped and percent-encoded; compared in lower case. */
function formsOf(value: string): string[] {
  return [...new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)])].map((form) =>
    form.toLowerCase(),
  );
}

const CARD_NUMBER = "a card number";

/**
 * What `text` (the fixture file as it would be written) still holds of `values`, and whether it holds a card number
 * (`holdsCardNumber` of @velexis/logger, the repository's one card detector), as `label at pointer` (a JSON pointer
 * into `fixture`; a key that holds a value is named by its position). Empty when clean. Never quotes a value.
 */
export function findLeaks(fixture: unknown, text: string, values: readonly SearchedValue[]): string[] {
  const searched = values
    .filter(({ value }) => value !== "")
    .map(({ label, value }) => ({ label, forms: formsOf(value) }));
  const hitsIn = (candidate: string): string[] => {
    const lower = candidate.toLowerCase();
    const labels = searched
      .filter(({ forms }) => forms.some((form) => lower.includes(form)))
      .map((s) => s.label);
    return holdsCardNumber(candidate) ? [...labels, CARD_NUMBER] : labels;
  };

  const findings = new Set<string>();
  const found = new Set<string>();
  const add = (labels: readonly string[], pointer: string): void => {
    for (const label of labels) {
      findings.add(`${label} at ${pointer === "" ? "/" : pointer}`);
      found.add(label);
    }
  };
  const walk = (value: unknown, pointer: string): void => {
    if (typeof value === "string" || typeof value === "number") {
      add(hitsIn(String(value)), pointer);
    } else if (Array.isArray(value)) {
      value.forEach((item: unknown, index) => walk(item, `${pointer}/${index}`));
    } else if (isRecord(value)) {
      Object.entries(value).forEach(([key, child], index) => {
        const keyHits = hitsIn(key);
        const childPointer = `${pointer}/${keyHits.length === 0 ? pointerToken(key) : `<key ${index}>`}`;
        add(keyHits, `${childPointer} (the key)`);
        walk(child, childPointer);
      });
    }
  };
  walk(fixture, "");
  // The file as a whole too: a value split over two fields of the text would otherwise pass.
  for (const label of hitsIn(text)) {
    if (!found.has(label)) {
      findings.add(`${label} in the file`);
    }
  }
  return [...findings];
}

// ---- Recording -------------------------------------------------------------------------------------------------

/** The error codes of a refused authentication, with what they mean (PKF-012, PKF-006, PKF-008). */
export const AUTHENTICATION_REFUSALS: Readonly<Record<string, string>> = Object.freeze({
  S201: "an X-PK-* header is missing or malformed",
  S202: "the timestamp is outside PKFare's 300-second window: check this machine's clock",
  S203: "the key id is unknown, revoked or expired, or belongs to another environment",
  S204: "the signature does not match",
  S205: "Signature V2 is not enabled for this Partner ID: try PKFARE_RECORD_SIGNATURE=legacy",
  S206: "the key may not call this API",
  S207: "the path or query is not canonical",
  S001: "PKFare had a temporary error: try again later",
  B003: "the legacy sign is refused (Signature mode) or the partner id differs: try PKFARE_RECORD_SIGNATURE=v2",
});

/** An error code that may be printed: a letter and digits (`B022`, `S204`) or digits (`0`, `310`). */
const PRINTABLE_CODE = /^[A-Z]?\d{1,5}$/;

/** PKFare's error code of an answer, as a string; `undefined` when there is none. */
function errorCodeOf(body: unknown): string | undefined {
  const code = isRecord(body) ? body["errorCode"] : undefined;
  return typeof code === "string" || typeof code === "number" ? String(code) : undefined;
}

const describeCode = (code: string | undefined): string =>
  code === undefined
    ? "no errorCode"
    : PRINTABLE_CODE.test(code)
      ? `errorCode ${code}`
      : "an unreadable errorCode";

/** undici's fixed message for a network failure, and its cause when `redirect: "error"` met a redirect. */
const FETCH_FAILED = "fetch failed";
const UNEXPECTED_REDIRECT = "unexpected redirect";

function describeFetchError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return `no answer within ${Math.round(timeoutMs / 1000)} s`;
  }
  if (!(error instanceof Error)) {
    return `unexpected ${typeof error}`;
  }
  const cause = error.cause;
  if (cause instanceof Error && cause.message === UNEXPECTED_REDIRECT) {
    return "it answered with a redirect, which record never follows (the credentials go to the sandbox host only)";
  }
  const code = isRecord(cause) && typeof cause["code"] === "string" ? ` (${cause["code"]})` : "";
  // Only undici's fixed message is quoted: any other may quote what was sent (an invalid header value quotes it).
  return `${error.message === FETCH_FAILED ? FETCH_FAILED : error.name}${code}`;
}

export interface RecordOptions {
  readonly operation: PkfareOperation;
  /** The parsed request file; `undefined` for an operation that needs none (WalletBalance). */
  readonly request: unknown;
  /** Default `success`. */
  readonly scenario?: string | undefined;
  /** Overrides the table's path for this run. */
  readonly path?: string | undefined;
  /** The synthetic set of travellers, 1 to 9 (default 1). */
  readonly set?: number | undefined;
  readonly baseUrl: string;
  readonly credentials: RecordCredentials;
  /** Default: the package's fixtures folder. */
  readonly fixtureDir?: string | undefined;
  readonly fetch?: typeof fetch | undefined;
  /** The clock: the fixture's date, Signature V2's timestamp and the synthetic birthdays. */
  readonly now?: (() => Date) | undefined;
  /** Signature V2's request id (default: a random UUID). */
  readonly requestId?: (() => string) | undefined;
  readonly timeoutMs?: number | undefined;
}

/** The fixture file: its header, the answer's HTTP status and response time, and the scrubbed answer. */
export interface PkfareFixture {
  readonly fixture: {
    readonly operation: string;
    readonly scenario: string;
    readonly source: "recorded";
    readonly date: string;
    readonly scrubbed: true;
    readonly path: string;
    readonly signature: SignatureMode;
    readonly description: string;
  };
  readonly status: number;
  readonly durationMs: number;
  readonly body: unknown;
}

export interface RecordResult {
  readonly file: string;
  /** `false` when the file existed and was replaced. */
  readonly created: boolean;
  readonly status: number;
  readonly errorCode: string | undefined;
  readonly durationMs: number;
  readonly kept: number;
  readonly scrubbed: number;
  readonly fixture: PkfareFixture;
}

/**
 * Records one answer: prepares and signs the request, sends it once, refuses an authentication refusal and (under
 * the default scenario) any answer but a success, scrubs the answer, searches the file for every credential,
 * signature, document number sent and card number, and writes `<fixtureDir>/<folder>/<scenario>.json`. Throws a
 * `RecordError` (nothing written) at the first problem.
 */
export async function recordFixture(options: RecordOptions): Promise<RecordResult> {
  const { operation, credentials } = options;
  const entry = PKFARE_OPERATIONS[operation];
  const scenario = options.scenario ?? DEFAULT_RECORD_SCENARIO;
  if (!SCENARIO_NAME.test(scenario)) {
    throw new RecordUsageError(
      "the scenario must be lower-case words joined by hyphens (balance-low, issued)",
    );
  }
  const path = options.path ?? entry.path;
  if (!RECORD_PATH.test(path)) {
    throw new RecordUsageError("--path must be /json/ and plain segments of letters, digits and _");
  }
  // Every operation, and ModifyOrderStatus above all (PKF-104), goes to the sandbox host only.
  if (!isSandboxBaseUrl(options.baseUrl)) {
    throw new RecordError(
      `the base URL must be PKFare's sandbox host ${PKFARE_SANDBOX_BASE_URL} (PKF-001); record never calls another host`,
    );
  }
  const set = options.set ?? 1;
  if (!Number.isInteger(set) || set < 1 || set > TRAVELLER_SETS) {
    throw new RecordUsageError(`--set must be a whole number from 1 to ${TRAVELLER_SETS}`);
  }
  const now = options.now?.() ?? new Date();
  const timeoutMs = options.timeoutMs ?? RECORD_TIMEOUT_MS;
  const doFetch = options.fetch ?? fetch;

  const prepared = prepareRequest(options.request ?? {}, set, now);
  const searched: SearchedValue[] = [
    { label: "the partner id", value: credentials.partnerId },
    ...prepared.documentNumbers.map((value) => ({ label: "a document number sent", value })),
  ];
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  let bodyText: string;
  if (credentials.mode === "legacy") {
    const sign = legacySign(credentials.partnerId, credentials.key);
    bodyText = JSON.stringify({
      authentication: { partnerId: credentials.partnerId, sign },
      ...prepared.body,
    });
    searched.push(
      { label: "the partner key", value: credentials.key },
      { label: "the legacy sign", value: sign },
    );
  } else {
    // With Signature V2 the body carries no authentication object (PKF-008).
    bodyText = JSON.stringify(prepared.body);
  }
  // The body is serialised once: these bytes are hashed and sent (PKF-009).
  const bodyBytes = Buffer.from(bodyText, "utf8");
  if (credentials.mode === "v2") {
    const v2 = v2Headers(
      {
        path,
        query: "",
        partnerId: credentials.partnerId,
        keyId: credentials.keyId,
        timestamp: String(Math.floor(now.getTime() / 1000)),
        requestId: options.requestId?.() ?? randomUUID(),
        body: bodyBytes,
      },
      credentials.secret,
    );
    Object.assign(headers, v2);
    searched.push(
      { label: "the Signature V2 secret", value: credentials.secret },
      { label: "the X-PK-Signature sent", value: v2["X-PK-Signature"] ?? "" },
      { label: "the key id", value: credentials.keyId },
    );
  }

  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const started = performance.now();
  let status: number;
  let text: string;
  try {
    // One request, no retry: one timestamp, request id and signature (PKF-005). Never a redirect: the credentials
    // would follow it to another host.
    const response = await doFetch(`${baseUrl}${path}`, {
      method: "POST",
      headers,
      body: bodyBytes,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    throw new RecordError(
      `the ${operation} request to ${new URL(baseUrl).host} failed: ${describeFetchError(error, timeoutMs)}; nothing was written`,
    );
  }
  const durationMs = Math.round(performance.now() - started);

  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    // JSON.parse quotes the text around the error, and the answer may echo what was sent: say only that.
    throw new RecordError(`the ${operation} answer (HTTP ${status}) is not JSON; nothing was written`);
  }
  const errorCode = errorCodeOf(body);
  const refusal = errorCode === undefined ? undefined : AUTHENTICATION_REFUSALS[errorCode];
  if (refusal !== undefined) {
    throw new RecordError(
      `PKFare refused the request: ${describeCode(errorCode)} (HTTP ${status}), ${refusal}; nothing was written`,
    );
  }
  if (scenario === DEFAULT_RECORD_SCENARIO && (status !== 200 || errorCode !== "0")) {
    throw new RecordError(
      `${operation} answered ${describeCode(errorCode)} (HTTP ${status}), which is not a success; ` +
        "pass --scenario <name> to record it as a refusal; nothing was written",
    );
  }

  const scrubbed = scrubAnswer(operation, body);
  const fixture: PkfareFixture = {
    fixture: {
      operation: entry.folder,
      scenario,
      source: "recorded",
      date: isoDate(now),
      scrubbed: true,
      path,
      signature: credentials.mode,
      description:
        `Recorded with ${operation} (POST ${path}) from ${new URL(baseUrl).host} and scrubbed by the allow-list ` +
        "of src/scrub.ts.",
    },
    status,
    durationMs,
    body: scrubbed.value,
  };
  const fileText = `${JSON.stringify(fixture, null, 2)}\n`;
  const leaks = findLeaks(fixture, fileText, searched);
  if (leaks.length > 0) {
    throw new RecordError(
      [
        "the scrubbed answer still holds what no fixture may hold, so nothing was written; a kept field echoes it, " +
          "so tell the lead rather than editing the answer:",
        ...leaks.map((leak) => `  - ${leak}`),
      ].join("\n"),
    );
  }

  const file = join(options.fixtureDir ?? FIXTURE_DIR, entry.folder, `${scenario}.json`);
  const created = !existsSync(file);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, fileText);
  return {
    file,
    created,
    status,
    errorCode,
    durationMs,
    kept: scrubbed.kept,
    scrubbed: scrubbed.scrubbed,
    fixture,
  };
}

// ---- The command line ------------------------------------------------------------------------------------------

/** Where the command writes: `process.stdout` / `process.stderr`, or a test's buffer. */
export interface RecordTextSink {
  write(chunk: string): unknown;
}

export interface RecordCliIo {
  /** The environment (default: the process environment, through @velexis/config). */
  readonly env?: EnvSource | undefined;
  readonly stdout?: RecordTextSink | undefined;
  readonly stderr?: RecordTextSink | undefined;
  /** The base of a relative `--request` path (default: INIT_CWD, where pnpm was started, else the process's). */
  readonly cwd?: string | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly now?: (() => Date) | undefined;
  readonly requestId?: (() => string) | undefined;
  readonly fixtureDir?: string | undefined;
  /** The repository the request file must stay out of (default: this one). */
  readonly repositoryRoot?: string | undefined;
}

export const RECORD_USAGE = [
  "usage: pnpm pkfare:record <operation> [--request <file.json>] [--scenario <name>] [--path <path>] [--set <n>]",
  `  <operation>      ${OPERATION_NAMES.join(", ")}`,
  "                   (or its fixture folder: shopping, precise-pricing, order-detail, ...)",
  "  --request, -r    the body as a JSON file outside the repository, without authentication, relative to the",
  "                   directory pnpm was started in; required except for WalletBalance",
  `  --scenario, -s   the fixture name, default ${DEFAULT_RECORD_SCENARIO}: fixtures/<folder>/<scenario>.json`,
  "  --path, -p       another version's path for this run (/json/...), instead of the table's newest",
  `  --set            the synthetic travellers, 1 to ${TRAVELLER_SETS} (default 1); another set books the same flight again`,
  "environment: PKFARE_RECORD_SIGNATURE (legacy or v2, no default), PKFARE_RECORD_PARTNER_ID,",
  `             PKFARE_RECORD_BASE_URL (${PKFARE_SANDBOX_BASE_URL} only); legacy: PKFARE_RECORD_KEY;`,
  "             v2: PKFARE_RECORD_KEY_ID and PKFARE_RECORD_SECRET (Base64). Sandbox credentials only;",
  "             never runs when CI is set or in production",
].join("\n");

const PREFIX = "pkfare-stub record:";

/** Printable ASCII without spaces: a partner id, key or key id goes into a header or the signature as it is. */
const PRINTABLE = /^[\x21-\x7e]+$/;
/** Standard Base64 with padding (PKF-005: the secret is Base64). */
const BASE64 = /^(?=(?:[A-Za-z0-9+/=]{4})+$)[A-Za-z0-9+/]+={0,2}$/;

const MODE_ENV = { PKFARE_RECORD_SIGNATURE: env.enum(SIGNATURE_MODES) };
const BASE_ENV = {
  PKFARE_RECORD_PARTNER_ID: env.string({ pattern: PRINTABLE }),
  PKFARE_RECORD_BASE_URL: env.url({ protocols: ["https:"] }),
  INIT_CWD: env.string({ optional: true }),
};
const LEGACY_ENV = { PKFARE_RECORD_KEY: env.string({ pattern: PRINTABLE }) };
const V2_ENV = {
  PKFARE_RECORD_KEY_ID: env.string({ pattern: PRINTABLE }),
  PKFARE_RECORD_SECRET: env.string({ pattern: BASE64 }),
};

function readEnv<S extends ConfigSchema>(schema: S, source: EnvSource | undefined): ConfigOf<S> {
  return source === undefined ? defineConfig(schema) : defineConfig(schema, source);
}

interface RecordConfig {
  readonly baseUrl: string;
  readonly initCwd: string | undefined;
  readonly credentials: RecordCredentials;
}

/** Every variable of the mode, all problems at once (a ConfigError names each variable, never a value). */
function readRecordConfig(source: EnvSource | undefined): RecordConfig {
  const problems: ConfigProblem[] = [];
  const attempt = <S extends ConfigSchema>(schema: S): ConfigOf<S> | undefined => {
    try {
      return readEnv(schema, source);
    } catch (error) {
      if (error instanceof ConfigError) {
        problems.push(...error.problems);
        return undefined;
      }
      throw error;
    }
  };
  const mode = attempt(MODE_ENV)?.PKFARE_RECORD_SIGNATURE;
  const base = attempt(BASE_ENV);
  const legacy = mode === "legacy" ? attempt(LEGACY_ENV) : undefined;
  const v2 = mode === "v2" ? attempt(V2_ENV) : undefined;
  if (problems.length > 0 || base === undefined) {
    throw new ConfigError(problems);
  }
  const partnerId = base.PKFARE_RECORD_PARTNER_ID;
  let credentials: RecordCredentials;
  if (legacy !== undefined) {
    credentials = { mode: "legacy", partnerId, key: legacy.PKFARE_RECORD_KEY };
  } else if (v2 !== undefined) {
    credentials = { mode: "v2", partnerId, keyId: v2.PKFARE_RECORD_KEY_ID, secret: v2.PKFARE_RECORD_SECRET };
  } else {
    throw new ConfigError([{ variable: "PKFARE_RECORD_SIGNATURE", reason: "is required but missing" }]);
  }
  return { baseUrl: base.PKFARE_RECORD_BASE_URL, initCwd: base.INIT_CWD, credentials };
}

interface ParsedCommand {
  readonly operation: PkfareOperation;
  readonly requestPath: string | undefined;
  readonly scenario: string;
  readonly path: string | undefined;
  readonly set: number;
}

const RECORD_OPTIONS = {
  request: { type: "string", short: "r" },
  scenario: { type: "string", short: "s" },
  path: { type: "string", short: "p" },
  set: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

const parseRaw = (args: readonly string[]) =>
  parseArgs({ args: [...args], options: RECORD_OPTIONS, allowPositionals: true, strict: true });

function parseCommand(args: readonly string[]): ParsedCommand | "help" {
  let parsed: ReturnType<typeof parseRaw>;
  try {
    parsed = parseRaw(args);
  } catch {
    // The parser's message may quote what was typed; a mistyped key must not reach the terminal log.
    throw new RecordUsageError("unknown option, or an option without its value");
  }
  if (parsed.values.help === true) {
    return "help";
  }
  if (parsed.positionals.length !== 1) {
    throw new RecordUsageError("name exactly one operation");
  }
  const operation = findOperation(parsed.positionals[0] ?? "");
  const requestPath = parsed.values.request === "" ? undefined : parsed.values.request;
  if (requestPath === undefined && PKFARE_OPERATIONS[operation].needsRequest) {
    throw new RecordUsageError(`${operation} needs --request <file.json>`);
  }
  const scenario = parsed.values.scenario ?? DEFAULT_RECORD_SCENARIO;
  if (!SCENARIO_NAME.test(scenario)) {
    throw new RecordUsageError(
      "the scenario must be lower-case words joined by hyphens (balance-low, issued)",
    );
  }
  const path = parsed.values.path;
  if (path !== undefined && !RECORD_PATH.test(path)) {
    throw new RecordUsageError("--path must be /json/ and plain segments of letters, digits and _");
  }
  const setText = parsed.values.set ?? "1";
  const set = /^[1-9]$/.test(setText) ? Number(setText) : Number.NaN;
  if (Number.isNaN(set) || set > TRAVELLER_SETS) {
    throw new RecordUsageError(`--set must be a whole number from 1 to ${TRAVELLER_SETS}`);
  }
  return { operation, requestPath, scenario, path, set };
}

/** Whether `file` lies inside `root`. */
function isInside(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function readRequestFile(file: string, repositoryRoot: string): unknown {
  let real: string;
  let text: string;
  try {
    real = realpathSync(file);
    text = readFileSync(real, "utf8");
  } catch (error) {
    const code = isRecord(error) && typeof error["code"] === "string" ? ` (${error["code"]})` : "";
    throw new RecordError(`cannot read the request file ${file}${code}`);
  }
  let root = resolve(repositoryRoot);
  try {
    root = realpathSync(root);
  } catch {
    // A root that does not exist holds no file.
  }
  if (isInside(root, real)) {
    throw new RecordError(
      "the request file is inside the repository: keep it outside, where it cannot be committed",
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // JSON.parse quotes the text around the error: say only where.
    throw new RecordError(`the request file ${file} is not valid JSON`);
  }
}

/**
 * `record` as the command line runs it, after `node dist/cli.js record`: returns the exit code (0 written, 1 refused
 * or failed, 2 usage). Messages go to `stderr`, progress to `stdout`; neither ever holds a credential or a signature.
 */
export async function runRecordCli(args: readonly string[], io: RecordCliIo = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const fail = (message: string, code: number): number => {
    stderr.write(`${PREFIX} ${message.replace(/\n/g, "\n  ")}\n`);
    return code;
  };

  // An empty value counts as unset, as for every variable read through @velexis/config.
  const { CI, APP_ENV, NODE_ENV } = readEnv(
    {
      CI: env.string({ optional: true }),
      APP_ENV: env.string({ optional: true }),
      NODE_ENV: env.string({ optional: true }),
    },
    io.env,
  );
  if (CI !== undefined) {
    return fail(
      "refusing to run because CI is set: recording calls PKFare's sandbox with a developer's sandbox credentials, " +
        "so it never runs in CI (plan §4.15)",
      1,
    );
  }
  if (APP_ENV === "production" || NODE_ENV === "production") {
    return fail("refusing to run in production: the PKFare recorder is a development tool", 1);
  }

  let command: ParsedCommand;
  try {
    const parsed = parseCommand(args);
    if (parsed === "help") {
      stdout.write(`${RECORD_USAGE}\n`);
      return 0;
    }
    command = parsed;
  } catch (error) {
    if (error instanceof RecordUsageError) {
      return fail(`${error.message}\n${RECORD_USAGE}`, 2);
    }
    throw error;
  }

  let config: RecordConfig;
  try {
    config = readRecordConfig(io.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      return fail(
        `${error.message}\nPKFARE_RECORD_SIGNATURE has no default: legacy needs PKFARE_RECORD_KEY, v2 needs ` +
          "PKFARE_RECORD_KEY_ID and PKFARE_RECORD_SECRET. Set them in your shell or in a git-ignored .env.local, " +
          "never in a committed file (docs/mvp/local-development.md §5).",
        1,
      );
    }
    throw error;
  }
  if (!isSandboxBaseUrl(config.baseUrl)) {
    // Not quoted: a user and password in the URL are credentials.
    return fail(
      `PKFARE_RECORD_BASE_URL must be PKFare's sandbox host ${PKFARE_SANDBOX_BASE_URL} (PKF-001), without a path, ` +
        "user, password, query or fragment; record never calls another host",
      1,
    );
  }

  try {
    const request =
      command.requestPath === undefined
        ? undefined
        : readRequestFile(
            resolve(io.cwd ?? config.initCwd ?? process.cwd(), command.requestPath),
            io.repositoryRoot ?? REPOSITORY_ROOT,
          );
    const { operation } = command;
    const path = command.path ?? PKFARE_OPERATIONS[operation].path;
    stdout.write(
      `${PREFIX} ${operation} POST ${path} on ${new URL(config.baseUrl).host} ` +
        `(signature ${config.credentials.mode}, traveller set ${command.set})\n`,
    );
    const result = await recordFixture({
      operation,
      request,
      scenario: command.scenario,
      path: command.path,
      set: command.set,
      baseUrl: config.baseUrl,
      credentials: config.credentials,
      fixtureDir: io.fixtureDir,
      fetch: io.fetch,
      now: io.now,
      requestId: io.requestId,
    });
    const shown = relative(resolve(io.fixtureDir ?? FIXTURE_DIR, ".."), result.file);
    stdout.write(
      `${PREFIX} HTTP ${result.status}, ${describeCode(result.errorCode)}, in ${result.durationMs} ms; ` +
        `kept ${result.kept} values of the allow-list, scrubbed ${result.scrubbed}\n`,
    );
    stdout.write(
      `${PREFIX} wrote ${shown} (${result.created ? "new file" : "replaced"}); the search for the credentials, ` +
        "the signature, the documents sent and card numbers is clean\n",
    );
    stdout.write(`${PREFIX} review the file before you commit it (tools/pkfare-stub/fixtures/README.md)\n`);
    return 0;
  } catch (error) {
    if (error instanceof RecordUsageError) {
      return fail(`${error.message}\n${RECORD_USAGE}`, 2);
    }
    if (error instanceof RecordError) {
      return fail(error.message, 1);
    }
    return fail(`unexpected ${error instanceof Error ? error.name : typeof error}; nothing was written`, 1);
  }
}
