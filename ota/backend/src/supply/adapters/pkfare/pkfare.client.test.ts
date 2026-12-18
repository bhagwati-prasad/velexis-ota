// The PKFare client on a fake fetch (OBE-159 steps 2, 3 and 6): the signed JSON POST, the host and path refused before
// anything is sent, the time-outs, no call sent twice, a redirect never followed, and the call-log row. Every value is
// made up; nothing leaves the process.
import { createHash } from "node:crypto";
import { encryptValue, type KeyProvider } from "@velexis/crypto";
import type { PinoLogger } from "nestjs-pino";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { testKeyProvider } from "../../../../test/helpers/api-env";
import { IdGenerator } from "../../../common/ids";
import type { TenantTx } from "../../../tenancy/tenant-tx";
import {
  SupplierRequestsRepository,
  type SupplierRequestRecord,
  type TenantTransaction,
} from "../../supplier-requests.repository";
import { DEFAULT_PKFARE_LIMITS, PKFARE_OPERATIONS, type PkfareLimits } from "./limits";
import {
  isSendableHost,
  isSendablePath,
  PkfareCallError,
  PkfareClient,
  PkfareRequestRefused,
  type PkfareFetch,
  type PkfareRequest,
  type PkfareTarget,
} from "./pkfare.client";

// The helpers below are this file's own, as in pkfare-signature-redaction.test.ts: the build compiles every file of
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

let keys: KeyProvider;
beforeAll(async () => {
  keys = await testKeyProvider();
});

const SHOPPING: PkfareRequest = {
  operation: "Shopping",
  path: "/json/shoppingV10",
  body: { search: { adults: 1, searchAirLegs: [{ origin: "KUL", destination: "BKK" }] } },
  recordedRequest: { search: { adults: 1 } },
  recordData: (data) => ({ solutions: Array.isArray((data as { solutions?: unknown }).solutions) ? 1 : 0 }),
};
const BOOKING: PkfareRequest = { ...SHOPPING, operation: "PreciseBooking", path: "/json/preciseBooking_V8" };
const CONTEXT = {
  operation: "flights.search",
  requestId: "req_test",
  searchId: "srch_01JD0000000000000000000001",
};

/** A fetch that answers `status` and `body` and keeps every request it got. */
function answering(status: number, body: unknown, headers: Record<string, string> = {}) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init: init ?? {} });
    return Promise.resolve(
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers }),
    );
  }) as unknown as PkfareFetch;
  return { fetchFn, requests };
}

/** A fetch that never answers before its signal aborts. */
function hanging() {
  let calls = 0;
  const fetchFn = ((_url: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  }) as unknown as PkfareFetch;
  return { fetchFn, calls: () => calls };
}

const fast: PkfareLimits = {
  timeoutMs: Object.fromEntries(
    Object.keys(DEFAULT_PKFARE_LIMITS.timeoutMs).map((name) => [name, 50]),
  ) as PkfareLimits["timeoutMs"],
};

describe("the signed request [OBE-159 step 2]", () => {
  it("[OBE-159 AC2] POSTs the body once to the target's host and path, authentication first, signed with the legacy sign", async () => {
    const { fetchFn, requests } = answering(200, { errorCode: "0", errorMsg: "ok", data: { solutions: [] } });
    const { client } = testClient(fetchFn, keys);

    const answer = await client.call(await testTarget(keys), SHOPPING, CONTEXT);

    expect(answer).toMatchObject({ status: 200, errorCode: "0", data: { solutions: [] } });
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.url).toBe("http://127.0.0.1:4950/json/shoppingV10");
    expect(request?.init).toMatchObject({ method: "POST", redirect: "manual" });
    expect(new Headers(request?.init.headers).get("content-type")).toBe("application/json");
    const sent = JSON.parse(String(request?.init.body)) as Record<string, unknown>;
    expect(Object.keys(sent)).toEqual(["authentication", "search"]);
    expect(sent["authentication"]).toEqual({
      partnerId: TEST_PARTNER_ID,
      sign: createHash("md5").update(`${TEST_PARTNER_ID}${TEST_PARTNER_KEY}`).digest("hex"),
    });
  });

  it("keeps the signed authentication when the caller's body carries one of its own", async () => {
    const { fetchFn, requests } = answering(200, { errorCode: "0" });
    const { client } = testClient(fetchFn, keys);

    await client.call(
      await testTarget(keys),
      {
        ...SHOPPING,
        body: { authentication: { partnerId: "someone-else", sign: "forged" }, ...SHOPPING.body },
      },
      CONTEXT,
    );

    const sent = JSON.parse(String(requests[0]?.init.body)) as Record<string, unknown>;
    expect(sent["authentication"]).toEqual({
      partnerId: TEST_PARTNER_ID,
      sign: createHash("md5").update(`${TEST_PARTNER_ID}${TEST_PARTNER_KEY}`).digest("hex"),
    });
    expect(Object.keys(sent)).toEqual(["authentication", "search"]);
  });

  it("refuses an account without a legacy key, or one that does not decrypt, before sending anything", async () => {
    const { fetchFn } = answering(200, { errorCode: "0" });
    const { client, rows } = testClient(fetchFn, keys);
    const target = await testTarget(keys);

    for (const [partnerKeyCiphertext, reason] of [
      [null, "no_legacy_key"],
      ["", "no_legacy_key"],
      [Buffer.from("not an envelope").toString("base64"), "key_unreadable"],
    ] as const) {
      await expect(
        client.call({ ...target, account: { ...target.account, partnerKeyCiphertext } }, SHOPPING, CONTEXT),
      ).rejects.toMatchObject({ name: "PkfareRequestRefused", reason });
    }
    // A key sealed for another account does not decrypt for this one (the associated data names the account).
    await expect(
      client.call(
        { ...target, account: { ...target.account, id: "sac_01JD00000000000000000000T2" } },
        SHOPPING,
        CONTEXT,
      ),
    ).rejects.toMatchObject({ reason: "key_unreadable" });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
  });
});

describe("the host and the path [OBE-159 step 3]", () => {
  it("[OBE-159 AC2] sends only to an origin, https or http on the loopback, and only a JSON path of plain segments", async () => {
    for (const host of ["https://pkfare.example.net", "http://127.0.0.1:4950", "http://localhost:4950"]) {
      expect([host, isSendableHost(host)]).toEqual([host, true]);
    }
    for (const host of [
      "http://pkfare.example.net",
      "http://10.0.0.5:4950",
      "https://pkfare.example.net/",
      "https://pkfare.example.net/json",
      "https://user:pass@pkfare.example.net",
      "ftp://127.0.0.1:4950",
      "not a host",
    ]) {
      expect([host, isSendableHost(host)]).toEqual([host, false]);
    }
    for (const path of ["/json/shoppingV10", "/json/orderDetail/V14", "/json/preciseBooking_V8"]) {
      expect([path, isSendablePath(path)]).toEqual([path, true]);
    }
    for (const path of [
      "//evil.example.net/json/x",
      "/json/../shopping",
      "/json/shopping?x=1",
      "/json/shopping#x",
      "/json/%2e%2e",
      "/json/",
      "/shoppingV10",
      "https://evil.example.net/json/x",
      "",
    ]) {
      expect([path, isSendablePath(path)]).toEqual([path, false]);
    }

    const { fetchFn } = answering(200, { errorCode: "0" });
    const { client, rows } = testClient(fetchFn, keys);
    await expect(
      client.call(await testTarget(keys), { ...SHOPPING, path: "//evil.example.net/json/x" }, CONTEXT),
    ).rejects.toMatchObject({ reason: "bad_path" });
    await expect(
      client.call(await testTarget(keys, "http://10.0.0.5:4950"), SHOPPING, CONTEXT),
    ).rejects.toMatchObject({ reason: "bad_host" });
    await expect(
      client.call(await testTarget(keys), { ...SHOPPING, operation: "Refund" as never }, CONTEXT),
    ).rejects.toBeInstanceOf(PkfareRequestRefused);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
  });

  it("[OBE-159 AC2] follows no redirect: a 3xx fails the call, recorded with its status", async () => {
    const { fetchFn, requests } = answering(302, "", { location: "https://elsewhere.example.net/json/x" });
    const { client, records } = testClient(fetchFn, keys);

    const error = await client
      .call(await testTarget(keys), SHOPPING, CONTEXT)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(PkfareCallError);
    expect(error).toMatchObject({ kind: "redirect", status: 302 });
    expect(requests).toHaveLength(1);
    expect(records[0]).toMatchObject({ httpStatus: 302, outcome: "server_error" });
  });
});

describe("time-outs and no repeat [OBE-159 step 3]", () => {
  it("has a time-out for every operation of the table", () => {
    expect(Object.keys(DEFAULT_PKFARE_LIMITS.timeoutMs).sort()).toEqual(
      Object.keys(PKFARE_OPERATIONS).sort(),
    );
    for (const value of Object.values(DEFAULT_PKFARE_LIMITS.timeoutMs)) {
      expect(value).toBeGreaterThan(0);
    }
  });

  it("[OBE-159 AC2] aborts a call past its operation's time-out and sends neither a read nor a write again", async () => {
    for (const request of [SHOPPING, BOOKING]) {
      const { fetchFn, calls } = hanging();
      const { client, records } = testClient(fetchFn, keys, { limits: fast });
      const started = Date.now();

      await expect(client.call(await testTarget(keys), request, CONTEXT)).rejects.toMatchObject({
        name: "PkfareCallError",
        kind: "timeout",
        status: null,
      });

      expect(Date.now() - started).toBeLessThan(2_000);
      expect(calls()).toBe(1);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        outcome: "timeout",
        httpStatus: null,
        supplierOperation: request.operation,
      });
    }
  });

  it("[OBE-159 AC2] ends the call when the caller's signal aborts (the engine's deadline)", async () => {
    const { fetchFn, calls } = hanging();
    const { client, records } = testClient(fetchFn, keys);
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(), 20);

    await expect(
      client.call(await testTarget(keys), SHOPPING, { ...CONTEXT, signal: deadline.signal }),
    ).rejects.toMatchObject({ kind: "timeout" });
    expect(calls()).toBe(1);
    expect(records[0]?.outcome).toBe("timeout");
  });

  it("[OBE-159 AC2] sends a write that failed with a 5xx or a network error once", async () => {
    const failing = answering(503, { errorCode: "S001" });
    const first = testClient(failing.fetchFn, keys);
    await expect(first.client.call(await testTarget(keys), BOOKING, CONTEXT)).rejects.toMatchObject({
      kind: "http",
      status: 503,
    });
    expect(failing.requests).toHaveLength(1);
    expect(first.records[0]).toMatchObject({ outcome: "server_error", httpStatus: 503 });

    const broken = vi.fn(() => Promise.reject(new TypeError("fetch failed"))) as unknown as PkfareFetch;
    const second = testClient(broken, keys);
    await expect(second.client.call(await testTarget(keys), BOOKING, CONTEXT)).rejects.toMatchObject({
      kind: "network",
    });
    expect(broken).toHaveBeenCalledTimes(1);
    expect(second.records[0]).toMatchObject({ outcome: "network_error", httpStatus: null });
  });
});

describe("the call-log row [OBE-159 step 6]", () => {
  it("[OBE-159 AC3] writes one PKFare row: PKFare's operation, no Amadeus column, the allow-list copies, the code as text", async () => {
    const { fetchFn } = answering(200, { errorCode: "B009", errorMsg: "Supplier is offline." });
    const { client, records, rows } = testClient(fetchFn, keys);
    const target = await testTarget(keys);

    const answer = await client.call(target, SHOPPING, CONTEXT);

    expect(answer).toMatchObject({ status: 200, errorCode: "B009", data: undefined });
    expect(answer.supplierRequestId).toMatch(/^sreq_/);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: answer.supplierRequestId,
      environment: "test",
      provider: "pkfare",
      operation: "flights.search",
      amadeusApi: null,
      amadeusOperationId: null,
      supplierOperation: "Shopping",
      httpMethod: "POST",
      path: "/json/shoppingV10",
      officeId: null,
      httpStatus: 200,
      outcome: "success",
      errorCodes: [],
      requestId: "req_test",
      searchId: CONTEXT.searchId,
      supplyId: target.supplyId,
      requestBody: { search: { adults: 1 } },
      responseBody: { errorCode: "B009" },
    });
    expect(rows[0]).toMatchObject({ supplier_operation: "Shopping", error_codes: [], amadeus_api: null });
  });

  it("stores the caller's copy of data, and an unreadable 2xx answer fails the call", async () => {
    const ok = answering(200, { errorCode: "0", data: { solutions: [{ solutionId: "s1" }] } });
    const first = testClient(ok.fetchFn, keys);
    await first.client.call(await testTarget(keys), SHOPPING, CONTEXT);
    expect(first.records[0]?.responseBody).toEqual({ errorCode: "0", data: { solutions: 1 } });

    const garbled = answering(200, "<html>not json</html>");
    const second = testClient(garbled.fetchFn, keys);
    await expect(second.client.call(await testTarget(keys), SHOPPING, CONTEXT)).rejects.toMatchObject({
      kind: "unreadable",
    });
    expect(second.records[0]).toMatchObject({ outcome: "server_error", responseBody: undefined });
  });

  it("keeps a row whose search is not committed without the link, and never fails the call on the log", async () => {
    const foreignKey = Object.assign(new Error("fk"), { code: "23503" });
    const { fetchFn } = answering(200, { errorCode: "0" });
    const relinked = testClient(fetchFn, keys, {
      fail: (attempt) => (attempt === 1 ? foreignKey : undefined),
    });
    const answer = await relinked.client.call(await testTarget(keys), SHOPPING, CONTEXT);
    expect(relinked.rows).toHaveLength(1);
    expect(relinked.rows[0]).toMatchObject({ search_id: null, booking_id: null });
    expect(answer.supplierRequestId).toBe(relinked.rows[0]?.["id"]);

    const broken = testClient(fetchFn, keys, {
      fail: () => Object.assign(new Error("down"), { code: "57P01" }),
    });
    const unrecorded = await broken.client.call(await testTarget(keys), SHOPPING, CONTEXT);
    expect(unrecorded.supplierRequestId).toBeNull();
    expect(broken.logged.map((call) => call.text).join("\n")).toContain(
      "pkfare.supplier_request_not_recorded",
    );
  });
});
