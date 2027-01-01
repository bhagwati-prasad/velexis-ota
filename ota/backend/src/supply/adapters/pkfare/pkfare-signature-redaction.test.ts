// pkfare-signature-redaction (OBE-159 step 9; multi-supplier plan §4.6 and §4.15): a known partner key, its sign, the
// partner id and a passport number are planted in a PKFare call, and every log line, every error and every row the
// client hands to the call log (the record and the stored copies of its bodies) is searched for them, for each way a
// call can end: an answer, a business code, an HTTP error, a redirect, a time-out, a network error, a row that cannot
// be written, and a request refused before sending. Every value is made up; nothing leaves the process.
import { createHash } from "node:crypto";
import { encryptValue, type KeyProvider } from "@velexis/crypto";
import type { PinoLogger } from "nestjs-pino";
import { beforeAll, describe, expect, it } from "vitest";
import { testKeyProvider } from "../../../../test/helpers/api-env";
import { IdGenerator } from "../../../common/ids";
import type { TenantTx } from "../../../tenancy/tenant-tx";
import {
  SupplierRequestsRepository,
  supplierRequestBody,
  type SupplierRequestRecord,
  type TenantTransaction,
} from "../../supplier-requests.repository";
import { DEFAULT_PKFARE_LIMITS, type PkfareLimits } from "./limits";
import { PkfareClient, type PkfareFetch, type PkfareRequest, type PkfareTarget } from "./pkfare.client";

// The helpers below are this file's own, as in pkfare.client.test.ts: the build compiles every file of
// src/ that is not a test (tsconfig.build.json), so a shared helper module here would ship in dist/.
/** The made-up account of the tests. */
const TEST_ACCOUNT_ID = "sac_01JD00000000000000000000T1";
const TEST_PARTNER_ID = "made-up-partner-4711";
const TEST_PARTNER_KEY = "made-up-partner-key-9c1e7a52";

/** A target on `host` whose partner key is sealed with `keys` (the platform's associated data). */
async function testTarget(keys: KeyProvider, host = "http://127.0.0.1:4950"): Promise<PkfareTarget> {
  const { ciphertext } = await encryptValue(TEST_PARTNER_KEY, {
    aad: `platform.supplier_accounts.partner_key_ciphertext:${TEST_ACCOUNT_ID}`,
    keys,
  });
  return {
    environment: "test",
    host,
    supplyId: "sup_0123456789ABCDEF",
    account: {
      id: TEST_ACCOUNT_ID,
      partnerId: TEST_PARTNER_ID,
      partnerKeyCiphertext: ciphertext.toString("base64"),
      // OBE-165: the account's wallet currency, which the target declares (the client never reads it).
      walletCurrency: "USD",
    },
  };
}

/** One call of the fake logger: its level and its arguments as JSON text (an error with its message and stack). */
interface LoggedCall {
  readonly level: string;
  readonly text: string;
}

/** Every own and inherited readable property of an error, its cause included, as plain data. */
function errorText(error: unknown): string {
  const seen = new Set<unknown>();
  const plain = (value: unknown): unknown => {
    if (value instanceof Error) {
      if (seen.has(value)) {
        return "[cycle]";
      }
      seen.add(value);
      const record: Record<string, unknown> = {
        name: value.name,
        message: value.message,
        stack: value.stack,
      };
      for (const key of Object.getOwnPropertyNames(value)) {
        record[key] = plain((value as unknown as Record<string, unknown>)[key]);
      }
      record["cause"] = plain(value.cause);
      return record;
    }
    return value;
  };
  return JSON.stringify(plain(error)) ?? "";
}

/** A logger that keeps each call. */
function recordingLogger(): { logger: PinoLogger; calls: LoggedCall[] } {
  const calls: LoggedCall[] = [];
  const keep =
    (level: string) =>
    (...args: unknown[]): void => {
      calls.push({
        level,
        text: args.map((arg) => (arg instanceof Error ? errorText(arg) : JSON.stringify(arg))).join(" "),
      });
    };
  const logger = {
    info: keep("info"),
    warn: keep("warn"),
    error: keep("error"),
    debug: keep("debug"),
    setContext: (): void => undefined,
  } as unknown as PinoLogger;
  return { logger, calls };
}

/** A `TenantTx` that runs the work on a transaction keeping every insert, and the records the repository got. */
function recordingTx(fail?: (attempt: number) => unknown): {
  tx: TenantTx;
  rows: Record<string, unknown>[];
  records: SupplierRequestRecord[];
  repository: SupplierRequestsRepository;
} {
  const rows: Record<string, unknown>[] = [];
  const records: SupplierRequestRecord[] = [];
  let attempt = 0;
  const trx = {
    insertInto: () => ({
      values: (row: Record<string, unknown>) => ({
        execute: () => {
          attempt += 1;
          const error = fail?.(attempt);
          if (error !== undefined) {
            return Promise.reject(error);
          }
          rows.push(row);
          return Promise.resolve([]);
        },
      }),
    }),
  } as unknown as TenantTransaction;
  const repository = new SupplierRequestsRepository();
  const insert = repository.insert.bind(repository);
  repository.insert = async (transaction, record) => {
    records.push(record);
    await insert(transaction, record);
  };
  const tx = { run: <T>(fn: (t: TenantTransaction) => Promise<T>) => fn(trx) } as unknown as TenantTx;
  return { tx, rows, records, repository };
}

/** A client on `fetchFn`. */
function testClient(
  fetchFn: PkfareFetch,
  keys: KeyProvider,
  options: { limits?: PkfareLimits; fail?: (attempt: number) => unknown } = {},
): {
  client: PkfareClient;
  logged: LoggedCall[];
  rows: Record<string, unknown>[];
  records: SupplierRequestRecord[];
} {
  const { logger, calls } = recordingLogger();
  const { tx, rows, records, repository } = recordingTx(options.fail);
  const client = new PkfareClient(
    fetchFn,
    keys,
    tx,
    repository,
    new IdGenerator({ now: () => new Date("2026-12-02T12:00:00Z") }),
    logger,
    options.limits ?? DEFAULT_PKFARE_LIMITS,
  );
  return { client, logged: calls, rows, records };
}

/** The stored copies of a row's bodies, as `supplierRequestBody` makes them. */
function storedBodies(record: SupplierRequestRecord): string {
  return `${supplierRequestBody(record.requestBody).json ?? ""} ${supplierRequestBody(record.responseBody).json ?? ""}`;
}

const PASSPORT = "X91827364A";
const SIGN = createHash("md5").update(`${TEST_PARTNER_ID}${TEST_PARTNER_KEY}`).digest("hex");
const SECRETS = [TEST_PARTNER_KEY, SIGN, TEST_PARTNER_ID, PASSPORT];

let keys: KeyProvider;
beforeAll(async () => {
  keys = await testKeyProvider();
});

/** A booking with a traveller's passport, recorded through an allow-list copy that keeps no document. */
const BOOKING: PkfareRequest = {
  operation: "PreciseBooking",
  path: "/json/preciseBooking_V8",
  body: {
    booking: {
      passengers: [
        { passengerIndex: 1, psgType: "ADT", cardType: "P", cardNum: PASSPORT, lastName: "TRAVELLER" },
      ],
      solution: { solutionId: "made-up-solution" },
    },
  },
  recordedRequest: { booking: { passengers: [{ passengerIndex: 1, psgType: "ADT" }] } },
  recordData: (data) => ({ orderNum: (data as { orderNum?: unknown }).orderNum ?? null }),
};

/** An answer that echoes everything it got, as a careless or hostile host could. */
function echoing(status: number, extra: Record<string, unknown> = {}): PkfareFetch {
  return ((_url: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(
      new Response(
        JSON.stringify({ errorCode: status === 200 ? "B022" : "S001", echo: String(init?.body), ...extra }),
        {
          status,
          headers: status >= 300 && status < 400 ? { location: "https://elsewhere.example.net/" } : {},
        },
      ),
    )) as unknown as PkfareFetch;
}

const fast: PkfareLimits = {
  timeoutMs: {
    Shopping: 30,
    PrecisePricing: 30,
    Penalty: 30,
    AncillaryPricing: 30,
    PreciseBooking: 30,
    OrderPricing: 30,
    Ticketing: 30,
    OrderDetail: 30,
    CancelOrder: 30,
    WalletBalance: 30,
  },
};

const hanging = ((_url: string | URL | Request, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  })) as unknown as PkfareFetch;

/** Runs one call and answers everything it left behind: the log lines, the error and the rows, as text. */
async function traces(
  fetchFn: PkfareFetch,
  options: { limits?: PkfareLimits; fail?: (attempt: number) => unknown; request?: PkfareRequest } = {},
): Promise<{ text: string; sent: string[] }> {
  const sent: string[] = [];
  const spying = ((url: string | URL | Request, init?: RequestInit) => {
    sent.push(String(init?.body));
    return fetchFn(url, init);
  }) as unknown as PkfareFetch;
  const { client, logged, records } = testClient(spying, keys, options);
  let error: unknown;
  try {
    await client.call(await testTarget(keys), options.request ?? BOOKING, {
      operation: "checkout.complete",
      requestId: "req_test",
      bookingId: "bkg_01JD0000000000000000000001",
    });
  } catch (thrown) {
    error = thrown;
  }
  const text = [
    ...logged.map((call) => call.text),
    error === undefined ? "" : errorText(error),
    ...records.map((record) => JSON.stringify(record)),
    ...records.map((record) => storedBodies(record)),
  ].join("\n");
  return { text, sent };
}

function expectNoSecret(text: string): void {
  for (const secret of SECRETS) {
    expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
  }
}

describe("pkfare-signature-redaction [OBE-159 AC1]", () => {
  it("the planted values are sent: the sign and the partner id in the body, the passport in the booking", async () => {
    const { sent } = await traces(echoing(200));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(SIGN);
    expect(sent[0]).toContain(TEST_PARTNER_ID);
    expect(sent[0]).toContain(PASSPORT);
    // The key itself is never sent: only its MD5 with the partner id.
    expect(sent[0]).not.toContain(TEST_PARTNER_KEY);
  });

  for (const [name, fetchFn, options] of [
    ["a business code echoing the request", echoing(200, { data: { orderNum: "made-up-order" } }), {}],
    ["an HTTP error echoing the request", echoing(503), {}],
    ["a redirect", echoing(302), {}],
    ["a time-out", hanging, { limits: fast }],
    [
      "a network error",
      (() => Promise.reject(new TypeError(`fetch failed ${TEST_PARTNER_ID}`))) as unknown as PkfareFetch,
      {},
    ],
    [
      "a row that cannot be written",
      echoing(200),
      { fail: () => Object.assign(new Error("down"), { code: "57P01" }) },
    ],
  ] as const) {
    it(`[OBE-159 AC1] keeps the key, the sign, the partner id and the passport out of every log line, error and row: ${name}`, async () => {
      const { text } = await traces(fetchFn, options);
      expectNoSecret(text);
    });
  }

  it("[OBE-159 AC1] keeps them out of a refusal before sending", async () => {
    const { text, sent } = await traces(echoing(200), { request: { ...BOOKING, path: "/json/../x" } });
    expect(sent).toEqual([]);
    expectNoSecret(text);
  });

  it("[OBE-159 AC1] adds the authentication after the copy: even a caller that records its whole body stores no credential", async () => {
    const careless: PkfareRequest = { ...BOOKING, recordedRequest: BOOKING.body };
    const { text } = await traces(echoing(200), { request: careless });
    for (const secret of [TEST_PARTNER_KEY, SIGN, TEST_PARTNER_ID]) {
      expect(text).not.toContain(secret);
    }
  });
});
