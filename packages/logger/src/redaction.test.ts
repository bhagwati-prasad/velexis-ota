import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import pinoHttp from "pino-http";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger, type Logger } from "./create-logger.js";
import { pinoHttpOptions } from "./http.js";
import { REDACT_CENSOR, REDACT_PATHS } from "./redact-paths.js";

// Test data only: Visa's documented test PAN, a made-up password and a made-up bearer token.
const TEST_PAN = "4111111111111111";
const TEST_PAN_LAST_12 = TEST_PAN.slice(-12);
const TEST_CVV = "123";
const TEST_PASSWORD = "Hunter2!";
const TEST_BEARER_TOKEN = "test-only-bearer-7d1e2f3a4b5c6d7e8f90";
// A fixed request id: a generated UUID contains the CVV digits "123" in about 1 run of 200.
const REQUEST_ID = "req-redaction-ac1";

type LogRecord = Record<string, unknown>;

/** A pino destination that keeps every line in memory. */
function memorySink(): { write: (line: string) => void; lines: string[]; records: () => LogRecord[] } {
  const lines: string[] = [];
  return {
    lines,
    write: (line: string) => {
      lines.push(line);
    },
    records: () => lines.map((line) => JSON.parse(line) as LogRecord),
  };
}

function testLogger(): { logger: Logger; sink: ReturnType<typeof memorySink> } {
  const sink = memorySink();
  return { logger: createLogger({ app: "ota-api", env: "test", level: "debug", destination: sink }), sink };
}

/**
 * The serialised line without the numbers that change from run to run (the timestamp and the request
 * duration), whose digits could contain the CVV by chance.
 */
function withoutVolatileFields(line: string): string {
  const { time: _time, durationMs: _durationMs, ...rest } = JSON.parse(line) as LogRecord;
  return JSON.stringify(rest);
}

function expectNoCardData(line: string): void {
  expect(line).not.toContain(TEST_PAN);
  expect(line).not.toContain(TEST_PAN_LAST_12);
  expect(withoutVolatileFields(line)).not.toContain(TEST_CVV);
}

/** Runs `fn` with stack traces reduced to their first line, so no file position can contain the CVV. */
function withoutStackFrames<T>(fn: () => T): T {
  const previous = Error.stackTraceLimit;
  Error.stackTraceLimit = 0;
  try {
    return fn();
  } finally {
    Error.stackTraceLimit = previous;
  }
}

function amadeusCreditCard(): LogRecord {
  return {
    brand: "VISA",
    holder: "JORGE GONZALES",
    number: TEST_PAN,
    expiryDate: "2030-12",
    securityCode: TEST_CVV,
  };
}

/** An Amadeus Flight Create Orders request body with an airline-card form of payment. */
function amadeusCreateOrderBody(): LogRecord {
  return {
    data: {
      type: "flight-order",
      flightOffers: [{ type: "flight-offer", id: "1", source: "GDS" }],
      travelers: [
        {
          id: "1",
          dateOfBirth: "1982-01-16",
          name: { firstName: "JORGE", lastName: "GONZALES" },
          documents: [{ documentType: "PASSPORT", number: "00000000", issuanceCountry: "ES" }],
        },
      ],
      formOfPayments: [{ creditCard: amadeusCreditCard() }],
    },
  };
}

/** A supplier error shaped like an HTTP client error: it carries the request and the response. */
class SupplierRequestError extends Error {
  readonly code = "AMADEUS_INVALID_REQUEST";
  readonly body: unknown;
  readonly data: unknown;
  readonly request: unknown;
  readonly response: unknown;
  readonly config: unknown;
  readonly headers: unknown;

  constructor(message: string, body: LogRecord, options?: ErrorOptions) {
    super(message, options);
    this.name = "SupplierRequestError";
    const headers = { authorization: `Bearer ${TEST_BEARER_TOKEN}`, "content-type": "application/json" };
    this.body = body;
    this.data = body;
    this.request = { method: "POST", url: "/v1/booking/flight-orders", headers, body };
    this.response = { status: 400, data: body, headers };
    this.config = { data: JSON.stringify(body), headers };
    this.headers = headers;
  }
}

/** Nests `leaf` so that its keys sit at `depth` (1 is the top level of the log line). */
function nestAt(depth: number, leaf: LogRecord): LogRecord {
  let value = leaf;
  for (let level = depth - 1; level >= 1; level -= 1) {
    value = { [`level${level}`]: value };
  }
  return value;
}

/** Reads the value at `depth` under the `level<n>` keys built by `nestAt`. */
function valueAt(record: LogRecord, depth: number, key: string): unknown {
  let value: unknown = record;
  for (let level = 1; level < depth; level += 1) {
    value = (value as LogRecord)[`level${level}`];
  }
  return (value as LogRecord)[key];
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("redaction through pinoHttpOptions", () => {
  it("logs a request whose headers and body carry a PAN, a password and a bearer token without any of them [X-003 AC1]", async () => {
    const { logger, sink } = testLogger();
    const httpLogger = pinoHttp(pinoHttpOptions({ app: "ota-api", logger }));
    let requestCompleted!: () => void;
    const completed = new Promise<void>((resolve) => {
      requestCompleted = resolve;
    });
    const baseUrl = await listen((req, res) => {
      httpLogger(req, res);
      res.on("finish", () => setImmediate(requestCompleted));
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        raw += chunk;
      });
      req.on("end", () => {
        // A careless handler that logs the parsed body: the redaction list is the safety net.
        req.log.info({ body: JSON.parse(raw) as unknown }, "checkout.body_received");
        res.statusCode = 201;
        res.setHeader("set-cookie", `__Host-session=${TEST_BEARER_TOKEN}; HttpOnly; Secure`);
        res.end("{}");
      });
    });

    const response = await fetch(`${baseUrl}/v1/checkouts/chk_01/payments?token=${TEST_BEARER_TOKEN}`, {
      method: "POST",
      headers: {
        "x-request-id": REQUEST_ID,
        authorization: `Bearer ${TEST_BEARER_TOKEN}`,
        cookie: `__Host-session=${TEST_BEARER_TOKEN}`,
        "x-api-key": TEST_BEARER_TOKEN,
        "x-booking-token": TEST_BEARER_TOKEN,
        "x-card-number": TEST_PAN,
        "x-password": TEST_PASSWORD,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        password: TEST_PASSWORD,
        token: TEST_BEARER_TOKEN,
        card: { brand: "visa", number: TEST_PAN, securityCode: TEST_CVV },
        creditCard: amadeusCreditCard(),
      }),
    });
    expect(response.status).toBe(201);
    await response.text();
    await completed;

    expect(sink.lines).toHaveLength(2);
    for (const line of sink.lines) {
      expectNoCardData(line);
      expect(line).not.toContain(TEST_PASSWORD);
      expect(line).not.toContain(TEST_BEARER_TOKEN);
    }
    const [bodyLine, requestLine] = sink.records();
    expect(bodyLine).toMatchObject({
      requestId: REQUEST_ID,
      msg: "checkout.body_received",
      body: { password: REDACT_CENSOR, token: REDACT_CENSOR, card: REDACT_CENSOR, creditCard: REDACT_CENSOR },
    });
    expect(requestLine).toMatchObject({
      app: "ota-api",
      env: "test",
      requestId: REQUEST_ID,
      method: "POST",
      route: "/v1/checkouts/chk_01/payments",
      status: 201,
      msg: "request completed",
    });
    expect(typeof requestLine?.["durationMs"]).toBe("number");
    expect(requestLine).not.toHaveProperty("req");
    expect(requestLine).not.toHaveProperty("res");
  });
});

describe("redaction through createLogger", () => {
  it("logs an error whose cause carries an Amadeus Create Orders body without the PAN, its last 12 digits or the CVV [X-003 AC2]", () => {
    const { logger, sink } = testLogger();
    const body = amadeusCreateOrderBody();
    const snapshot = structuredClone(body);

    withoutStackFrames(() => {
      const socketError = Object.assign(new TypeError("fetch failed"), { code: "UND_ERR_SOCKET", body });
      const supplierError = new SupplierRequestError("Amadeus Flight Create Orders failed", body, {
        cause: socketError,
      });
      const error = Object.assign(new Error("checkout.complete failed", { cause: supplierError }), {
        code: "SUPPLIER_ERROR",
        response: { data: body },
      });
      logger.error({ err: error }, "checkout.failed");
    });

    expect(sink.lines).toHaveLength(1);
    const line = sink.lines[0] ?? "";
    expectNoCardData(line);
    expect(line).not.toContain(TEST_BEARER_TOKEN);
    expect(body).toEqual(snapshot);

    const record = JSON.parse(line) as LogRecord;
    expect(record["err"]).toEqual({
      type: "Error",
      message: "checkout.complete failed",
      stack: "Error: checkout.complete failed",
      code: "SUPPLIER_ERROR",
      cause: {
        type: "SupplierRequestError",
        message: "Amadeus Flight Create Orders failed",
        stack: "SupplierRequestError: Amadeus Flight Create Orders failed",
        code: "AMADEUS_INVALID_REQUEST",
        cause: {
          type: "TypeError",
          message: "fetch failed",
          stack: "TypeError: fetch failed",
          code: "UND_ERR_SOCKET",
        },
      },
    });
  });

  it("logs an error passed as the only argument with the same rules [X-003 AC2]", () => {
    const { logger, sink } = testLogger();
    withoutStackFrames(() => {
      logger.error(
        new SupplierRequestError("Amadeus Flight Create Orders failed", amadeusCreateOrderBody(), {
          cause: new SupplierRequestError("upstream", amadeusCreateOrderBody()),
        }),
      );
    });
    expectNoCardData(sink.lines[0] ?? "");
    for (const dropped of ["body", "data", "request", "response", "config", "headers"]) {
      expect(sink.lines[0]).not.toContain(`"${dropped}"`);
    }
  });

  it("keeps the full stack trace and a numeric code of each error in the chain", () => {
    const { logger, sink } = testLogger();
    const cause = Object.assign(new RangeError("limit"), { code: 429 });
    const error = new Error("search failed", { cause });

    logger.error({ err: error }, "search.failed");

    const [record] = sink.records();
    expect(record?.["err"]).toEqual({
      type: "Error",
      message: "search failed",
      stack: error.stack,
      cause: { type: "RangeError", message: "limit", stack: cause.stack, code: 429 },
    });
    expect(error.stack).toContain("redaction.test.ts");
  });

  it("applies the err rules to an Error logged under the error key and keeps other error values", () => {
    const { logger, sink } = testLogger();
    withoutStackFrames(() => {
      logger.error(
        { error: new SupplierRequestError("Amadeus Flight Create Orders failed", amadeusCreateOrderBody()) },
        "checkout.failed",
      );
    });
    logger.warn({ error: "PRICE_CHANGED" }, "checkout.rejected");

    expectNoCardData(sink.lines[0] ?? "");
    expect(sink.lines[0]).not.toContain(TEST_BEARER_TOKEN);
    const [errorRecord, codeRecord] = sink.records();
    expect(errorRecord?.["error"]).toEqual({
      type: "SupplierRequestError",
      message: "Amadeus Flight Create Orders failed",
      stack: "SupplierRequestError: Amadeus Flight Create Orders failed",
      code: "AMADEUS_INVALID_REQUEST",
    });
    expect(codeRecord?.["error"]).toBe("PRICE_CHANGED");
  });

  it("keeps only the allowed fields of AggregateError entries, a non-object cause and a cause cycle", () => {
    const { logger, sink } = testLogger();
    withoutStackFrames(() => {
      const first = new SupplierRequestError("offer 1 failed", amadeusCreateOrderBody());
      const second = new Error("raw cause", { cause: JSON.stringify(amadeusCreateOrderBody()) });
      const looping = new Error("looping");
      const other = new Error("other", { cause: looping });
      Object.assign(looping, { cause: other });
      logger.error({ err: new AggregateError([first, second, looping], "batch failed") }, "batch.failed");
    });

    const line = sink.lines[0] ?? "";
    expectNoCardData(line);
    expect(line).not.toContain(TEST_BEARER_TOKEN);
    const [record] = sink.records();
    expect(record?.["err"]).toEqual({
      type: "AggregateError",
      message: "batch failed",
      stack: "AggregateError: batch failed",
      errors: [
        {
          type: "SupplierRequestError",
          message: "offer 1 failed",
          stack: "SupplierRequestError: offer 1 failed",
          code: "AMADEUS_INVALID_REQUEST",
        },
        {
          type: "Error",
          message: "raw cause",
          stack: "Error: raw cause",
          cause: { type: "string", message: "" },
        },
        {
          type: "Error",
          message: "looping",
          stack: "Error: looping",
          cause: { type: "Error", message: "other", stack: "Error: other" },
        },
      ],
    });
  });

  it("refuses a logger without an app name", () => {
    expect(() => createLogger({ app: " ", env: "test" })).toThrow(/app must be a non-empty/);
  });

  for (const key of ["card", "creditCard", "formOfPayments"]) {
    for (let depth = 1; depth <= 8; depth += 1) {
      it(`censors the whole ${key} object of a plain object logged at depth ${depth} [X-003 AC2]`, () => {
        const { logger, sink } = testLogger();
        const value = key === "formOfPayments" ? [{ creditCard: amadeusCreditCard() }] : amadeusCreditCard();
        const logged = nestAt(depth, { [key]: value, bookingId: "bkg_01" });
        const snapshot = structuredClone(logged);

        logger.info(logged, "payment.debug");

        const line = sink.lines[0] ?? "";
        expectNoCardData(line);
        const record = JSON.parse(line) as LogRecord;
        expect(valueAt(record, depth, key)).toBe(REDACT_CENSOR);
        expect(valueAt(record, depth, "bookingId")).toBe("bkg_01");
        expect(logged).toEqual(snapshot);
      });
    }
  }

  for (let depth = 1; depth <= 6; depth += 1) {
    it(`logs an Amadeus Create Orders body nested at depth ${depth} of a plain object without card data [X-003 AC2]`, () => {
      const { logger, sink } = testLogger();
      const logged = nestAt(depth, { body: amadeusCreateOrderBody() });
      const snapshot = structuredClone(logged);

      logger.info(logged, "supplier.request");

      const line = sink.lines[0] ?? "";
      expectNoCardData(line);
      const body = valueAt(JSON.parse(line) as LogRecord, depth, "body") as { data: LogRecord };
      expect(body.data["formOfPayments"]).toBe(REDACT_CENSOR);
      expect(body.data["type"]).toBe("flight-order");
      expect(logged).toEqual(snapshot);
    });
  }

  it("logs an Amadeus Create Orders body as the whole log object without card data [X-003 AC2]", () => {
    const { logger, sink } = testLogger();
    logger.info(amadeusCreateOrderBody(), "supplier.request");
    expectNoCardData(sink.lines[0] ?? "");
  });

  it("censors every sensitive key at the top level and one level down", () => {
    const keys = REDACT_PATHS.filter((path) => /^[A-Za-z]+$/.test(path));
    expect(keys).toEqual([
      "password",
      "newPassword",
      "currentPassword",
      "mfaCode",
      "accessToken",
      "refreshToken",
      "portalToken",
      "bookingToken",
      "token",
      "clientSecret",
      "secret",
      "apiKey",
      "securityCode",
      "cvc",
      "cardNumber",
      "certificateNumber",
      "secretKey",
      "webhookSecret",
      "iban",
      "accountNumber",
      "bic",
      "routingNumber",
      "recoveryCode",
      "recoveryCodes",
      "totpSecret",
      "otpauthUrl",
      "mfaChallengeToken",
      "invitationToken",
      "secretData",
      "verifyUrl",
      "resetUrl",
      "acceptUrl",
      "card",
      "creditCard",
      "formOfPayments",
      "holderName",
      "expiryMonth",
      "expiryYear",
      "holder",
      "expiryDate",
      // OBE-159: PKFare's authentication object, its partner id and sign, and the partner key.
      "authentication",
      "partnerId",
      "partnerKey",
      "sign",
    ]);
    const { logger, sink } = testLogger();
    for (const key of keys) {
      const secret = `${key}-value-${TEST_BEARER_TOKEN}`;
      logger.info({ [key]: secret, nested: { [key]: secret }, keep: "visible" }, "sensitive.key");
    }
    expect(sink.lines).toHaveLength(keys.length);
    for (const [index, record] of sink.records().entries()) {
      const key = keys[index] ?? "";
      expect(record[key]).toBe(REDACT_CENSOR);
      expect(record["nested"]).toEqual({ [key]: REDACT_CENSOR });
      expect(record["keep"]).toBe("visible");
    }
  });

  it("censors card and identity document numbers below their parent", () => {
    const { logger, sink } = testLogger();
    const logged = {
      documents: [{ documentType: "PASSPORT", number: "X1234567", issuanceCountry: "ES" }],
      traveler: {
        id: "1",
        documents: [{ documentType: "PASSPORT", number: "X1234567", issuanceCountry: "ES" }],
      },
    };
    const snapshot = structuredClone(logged);

    logger.info(logged, "traveler.debug");

    expect(sink.lines[0]).not.toContain("X1234567");
    const [record] = sink.records();
    expect(record).toMatchObject({
      documents: [{ documentType: "PASSPORT", number: REDACT_CENSOR, issuanceCountry: "ES" }],
      traveler: { id: "1", documents: [{ documentType: "PASSPORT", number: REDACT_CENSOR }] },
    });
    expect(logged).toEqual(snapshot);
    expect(REDACT_PATHS).toEqual(expect.arrayContaining(["*.card.number", "*.creditCard.number"]));
  });

  it("censors form-of-identification numbers below their parent at the depths of identity document numbers [FIX-W26-SECURITY AC4]", () => {
    const { logger, sink } = testLogger();
    // Test values only: a made-up passport and driving licence number of an Amadeus flight order.
    const passport = "PX48213579";
    const licence = "DL90817263";
    const logged = {
      formOfIdentifications: [
        { identificationType: "PASSPORT", carrierCode: "IB", number: passport, travelerIds: ["1"] },
      ],
      order: {
        id: "eJzTd9f3NjIJdgMADeQCtg",
        formOfIdentifications: [
          { identificationType: "DRIVERS_LICENSE", number: licence, travelerIds: ["2"] },
        ],
      },
    };
    const snapshot = structuredClone(logged);

    logger.warn(logged, "order.debug");

    expect(sink.lines[0]).not.toContain(passport);
    expect(sink.lines[0]).not.toContain(licence);
    const [record] = sink.records();
    expect(record).toMatchObject({
      formOfIdentifications: [
        { identificationType: "PASSPORT", carrierCode: "IB", number: REDACT_CENSOR, travelerIds: ["1"] },
      ],
      order: {
        id: "eJzTd9f3NjIJdgMADeQCtg",
        formOfIdentifications: [{ identificationType: "DRIVERS_LICENSE", number: REDACT_CENSOR }],
      },
    });
    expect(logged).toEqual(snapshot);
    expect(REDACT_PATHS).toEqual(
      expect.arrayContaining(["formOfIdentifications[*].number", "*.formOfIdentifications[*].number"]),
    );
    // Same depth rules as the documents: wherever `documents[*].number` is a path, so is the form of identification's.
    const depthOf = (path: string): number => path.split(/\.|\[/).length;
    expect(REDACT_PATHS.filter((path) => path.includes("formOfIdentifications")).map(depthOf)).toEqual(
      REDACT_PATHS.filter((path) => path.includes("documents")).map(depthOf),
    );
  });

  it("censors credential headers of a request and a response, and the serializers drop headers", () => {
    const { logger, sink } = testLogger();
    const headers = {
      authorization: `Bearer ${TEST_BEARER_TOKEN}`,
      cookie: `__Host-session=${TEST_BEARER_TOKEN}`,
      "x-api-key": TEST_BEARER_TOKEN,
      "x-csrf-token": TEST_BEARER_TOKEN,
      "x-booking-token": TEST_BEARER_TOKEN,
      "x-velexis-edge": TEST_BEARER_TOKEN,
      accept: "application/json",
    };
    // A child that passes req/res through unchanged shows that the paths themselves censor the headers.
    const identity = (value: unknown): unknown => value;
    logger.child({}, { serializers: { req: identity, res: identity } }).info(
      {
        req: { method: "GET", headers },
        res: { statusCode: 200, headers: { "set-cookie": [`__Host-session=${TEST_BEARER_TOKEN}`] } },
      },
      "headers.debug",
    );
    logger.info({ req: { method: "GET", headers }, res: { statusCode: 200, headers } }, "serialized.request");

    for (const line of sink.lines) {
      expect(line).not.toContain(TEST_BEARER_TOKEN);
    }
    const [rawRecord, serializedRecord] = sink.records();
    expect(rawRecord).toMatchObject({
      req: {
        headers: {
          authorization: REDACT_CENSOR,
          cookie: REDACT_CENSOR,
          "x-api-key": REDACT_CENSOR,
          "x-csrf-token": REDACT_CENSOR,
          "x-booking-token": REDACT_CENSOR,
          "x-velexis-edge": REDACT_CENSOR,
          accept: "application/json",
        },
      },
      res: { headers: { "set-cookie": REDACT_CENSOR } },
    });
    expect(serializedRecord?.["req"]).toEqual({ method: "GET" });
    expect(serializedRecord?.["res"]).toEqual({ status: 200 });
  });

  it("censors the platform's X-Velexis-Bff-Key header and keeps the end-user headers it vouches for (PADR-0019)", () => {
    const { logger, sink } = testLogger();
    const identity = (value: unknown): unknown => value;
    const headers = {
      "x-velexis-bff-key": TEST_BEARER_TOKEN,
      "x-velexis-end-user-ip": "203.0.113.7",
      "x-velexis-end-user-agent": "Mozilla/5.0 (test)",
    };

    logger
      .child({}, { serializers: { req: identity } })
      .warn({ req: { method: "POST", headers } }, "bff.debug");

    expect(sink.lines.join("\n")).not.toContain(TEST_BEARER_TOKEN);
    expect(sink.records()[0]).toMatchObject({
      req: {
        headers: {
          "x-velexis-bff-key": REDACT_CENSOR,
          "x-velexis-end-user-ip": "203.0.113.7",
          "x-velexis-end-user-agent": "Mozilla/5.0 (test)",
        },
      },
    });
    expect(REDACT_PATHS).toContain('req.headers["x-velexis-bff-key"]');
    // The caller's object is unchanged: pino censors a copy.
    expect(headers["x-velexis-bff-key"]).toBe(TEST_BEARER_TOKEN);
  });

  it("writes the base fields app and env and an ISO timestamp", () => {
    const { logger, sink } = testLogger();
    logger.info({ bookingId: "bkg_01" }, "booking.created");
    const [record] = sink.records();
    expect(record).toMatchObject({
      app: "ota-api",
      env: "test",
      bookingId: "bkg_01",
      msg: "booking.created",
    });
    expect(record?.["time"]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(record).not.toHaveProperty("pid");
    expect(record).not.toHaveProperty("hostname");
  });
});

/** The platform's paths of platform/docs/architecture.md §8 (PBE-010, PBE-011), in the order of REDACT_PATHS. */
const PLATFORM_KEYS = [
  "secretKey",
  "webhookSecret",
  "iban",
  "accountNumber",
  "bic",
  "routingNumber",
  "routing_number",
  "account_number",
  "recoveryCode",
  "recoveryCodes",
  "totpSecret",
  "otpauthUrl",
  "mfaChallengeToken",
  "invitationToken",
  "secretData",
  "verifyUrl",
  "resetUrl",
  "acceptUrl",
] as const;
const PLATFORM_BODY_PATHS = [
  "mfa.code",
  "mfa.state",
  "oauth.code",
  "oauth.state",
  "*.mfa.code",
  "*.mfa.state",
  "*.oauth.code",
  "*.oauth.state",
] as const;
const PLATFORM_PATHS = [...PLATFORM_KEYS, ...PLATFORM_KEYS.map((key) => `*.${key}`), ...PLATFORM_BODY_PATHS];

/**
 * A log object that holds `value` at a pino path of plain keys and `*` wildcards (a `*` becomes the key `level<n>`),
 * with a visible sibling `keep` next to the value, and the keys to read the value back.
 */
function objectAtPath(path: string, value: unknown): { logged: LogRecord; keys: string[] } {
  const keys = path.split(".").map((segment, index) => (segment === "*" ? `level${index + 1}` : segment));
  let logged: LogRecord = { [keys.at(-1) ?? ""]: value, keep: "visible" };
  for (const key of keys.slice(0, -1).reverse()) {
    logged = { [key]: logged };
  }
  return { logged, keys };
}

function readPath(record: LogRecord, keys: readonly string[]): unknown {
  let value: unknown = record;
  for (const key of keys) {
    value = (value as LogRecord | undefined)?.[key];
  }
  return value;
}

describe("the platform's redaction paths (platform/docs/architecture.md §8)", () => {
  it("lists every platform path in REDACT_PATHS and keeps the list ordered from shallow to deep [PBE-010 AC3]", () => {
    for (const path of PLATFORM_PATHS) {
      expect(REDACT_PATHS).toContain(path);
    }
    // `documents[*].number` and `req.headers["x-api-key"]` are three levels deep, like `*.card.number`.
    const depths = REDACT_PATHS.map((path) => path.split(/\.|\[/).length);
    expect(depths).toEqual([...depths].sort((a, b) => a - b));
  });

  for (const path of PLATFORM_PATHS) {
    it(`censors ${path} and keeps its sibling and the caller's object [PBE-010 AC3]`, () => {
      const { logger, sink } = testLogger();
      const secret = `platform-${path}-${TEST_BEARER_TOKEN}`;
      const { logged, keys } = objectAtPath(path, path.endsWith("recoveryCodes") ? [secret, secret] : secret);
      const snapshot = structuredClone(logged);

      logger.info(logged, "platform.sensitive");

      const line = sink.lines[0] ?? "";
      expect(line).not.toContain(TEST_BEARER_TOKEN);
      const [record] = sink.records();
      expect(readPath(record ?? {}, keys)).toBe(REDACT_CENSOR);
      expect(readPath(record ?? {}, [...keys.slice(0, -1), "keep"])).toBe("visible");
      expect(logged).toEqual(snapshot);
    });
  }

  it("logs a payout account, an MFA set-up and an invitation without their bank numbers, secrets or tokens [PBE-010 AC3]", () => {
    const { logger, sink } = testLogger();
    // Test values only: a made-up IBAN, account number, TOTP secret and recovery codes.
    const iban = "XX00TEST0000111122223333";
    const accountNumber = "000123456789";
    const totpSecret = "TESTTOTPSECRETAAAAAAAAAAAAAAAAAA";
    const recoveryCodes = ["TEST-AAAA-BBBB-CCCC", "TEST-DDDD-EEEE-FFFF"];
    const logged = {
      tenantId: "ten_01",
      payoutAccount: { holderName: "Acme Travel SL", iban, accountNumber, last4: "3333" },
      setup: { totpSecret, otpauthUrl: `otpauth://totp/Velexis:anna%40example.com?secret=${totpSecret}` },
      recoveryCodes,
      invitation: { email: "jo@example.com", invitationToken: TEST_BEARER_TOKEN },
      stripe: { secretKey: `sk_test_${TEST_BEARER_TOKEN}`, webhookSecret: `whsec_${TEST_BEARER_TOKEN}` },
    };
    const snapshot = structuredClone(logged);

    logger.warn(logged, "platform.careless_debug");

    const line = sink.lines[0] ?? "";
    for (const value of [iban, accountNumber, totpSecret, TEST_BEARER_TOKEN, ...recoveryCodes]) {
      expect(line).not.toContain(value);
    }
    expect(sink.records()[0]).toMatchObject({
      tenantId: "ten_01",
      payoutAccount: {
        // `*.holderName` is an airline-card path since OBE-050: a payout account's holder is censored as well.
        holderName: REDACT_CENSOR,
        iban: REDACT_CENSOR,
        accountNumber: REDACT_CENSOR,
        last4: "3333",
      },
      setup: { totpSecret: REDACT_CENSOR, otpauthUrl: REDACT_CENSOR },
      recoveryCodes: REDACT_CENSOR,
      invitation: { email: "jo@example.com", invitationToken: REDACT_CENSOR },
      stripe: { secretKey: REDACT_CENSOR, webhookSecret: REDACT_CENSOR },
    });
    expect(logged).toEqual(snapshot);
  });

  it("logs a payout account's bic and routing number, in camelCase and snake_case, at the top level and one level down as [REDACTED] [FIX-W35-PLATFORM AC2]", () => {
    const { logger, sink } = testLogger();
    // Test values only: a made-up IBAN, BIC, account number and routing number.
    const iban = "XX00TEST0000111122223333";
    const bic = "TESTXXYYZZZ";
    const accountNumber = "000123456789";
    const routingNumber = "000000000";
    const logged = {
      bic,
      routingNumber,
      routing_number: routingNumber,
      account_number: accountNumber,
      ibanAccount: { scheme: "iban", iban, bic, last4: "3333" },
      localAccount: { scheme: "local", accountNumber, routingNumber, last4: "6789" },
      snakeAccount: { account_number: accountNumber, routing_number: routingNumber, last4: "6789" },
    };
    const snapshot = structuredClone(logged);

    logger.warn(logged, "platform.careless_debug");

    const line = sink.lines[0] ?? "";
    for (const value of [iban, bic, accountNumber, routingNumber]) {
      expect(line).not.toContain(value);
    }
    expect(sink.records()[0]).toMatchObject({
      bic: REDACT_CENSOR,
      routingNumber: REDACT_CENSOR,
      routing_number: REDACT_CENSOR,
      account_number: REDACT_CENSOR,
      ibanAccount: { scheme: "iban", iban: REDACT_CENSOR, bic: REDACT_CENSOR, last4: "3333" },
      localAccount: {
        scheme: "local",
        accountNumber: REDACT_CENSOR,
        routingNumber: REDACT_CENSOR,
        last4: "6789",
      },
      snakeAccount: { account_number: REDACT_CENSOR, routing_number: REDACT_CENSOR, last4: "6789" },
    });
    expect(logged).toEqual(snapshot);
  });

  it("censors the code and state of an MFA or OAuth body and keeps every other code visible [PBE-010 AC3]", () => {
    const { logger, sink } = testLogger();
    const totpCode = "918273";
    const oauthCode = `ac_${TEST_BEARER_TOKEN}`;
    const oauthState = `state-${TEST_BEARER_TOKEN}`;
    const logged = {
      mfa: { mfaChallengeToken: TEST_BEARER_TOKEN, code: totpCode },
      oauth: { state: oauthState, code: oauthCode },
      request: { mfa: { code: totpCode }, oauth: { state: oauthState, code: oauthCode } },
      code: "VALIDATION_FAILED",
      error: { code: "CONNECT_STATE_INVALID", state: "failed" },
      account: { mfa: true },
    };
    const snapshot = structuredClone(logged);

    logger.warn(logged, "platform.mfa_debug");

    const line = sink.lines[0] ?? "";
    for (const value of [totpCode, oauthCode, oauthState, TEST_BEARER_TOKEN]) {
      expect(line).not.toContain(value);
    }
    expect(sink.records()[0]).toMatchObject({
      mfa: { mfaChallengeToken: REDACT_CENSOR, code: REDACT_CENSOR },
      oauth: { state: REDACT_CENSOR, code: REDACT_CENSOR },
      request: { mfa: { code: REDACT_CENSOR }, oauth: { state: REDACT_CENSOR, code: REDACT_CENSOR } },
      code: "VALIDATION_FAILED",
      error: { code: "CONNECT_STATE_INVALID", state: "failed" },
      account: { mfa: true },
    });
    expect(logged).toEqual(snapshot);
  });

  it("keeps the error code of an err about an OAuth failure, whose other fields the err serializer drops", () => {
    const { logger, sink } = testLogger();
    withoutStackFrames(() => {
      const error = Object.assign(new Error("Stripe OAuth token exchange failed"), {
        code: "invalid_grant",
        oauth: { code: `ac_${TEST_BEARER_TOKEN}` },
      });
      logger.error({ err: error }, "payments.connect_failed");
    });

    expect(sink.lines[0]).not.toContain(TEST_BEARER_TOKEN);
    expect(sink.records()[0]?.["err"]).toEqual({
      type: "Error",
      message: "Stripe OAuth token exchange failed",
      stack: "Error: Stripe OAuth token exchange failed",
      code: "invalid_grant",
    });
  });
});

/** The airline card's field paths of ota/docs/architecture.md §9 (OBE-050), in the order of REDACT_PATHS. */
const AIRLINE_CARD_KEYS = ["holderName", "expiryMonth", "expiryYear"] as const;
const AIRLINE_CARD_FIELD_PATHS = [...AIRLINE_CARD_KEYS, ...AIRLINE_CARD_KEYS.map((key) => `*.${key}`)];
/** The request headers of ota/docs/architecture.md §9 (OBE-050). */
const AIRLINE_CARD_HEADERS = [
  "x-velexis-edge",
  "x-csrf-token",
  "x-booking-token",
  "stripe-signature",
] as const;

/** An airline-card completion body (AirlineCardCompletionRequest) with Visa's documented test PAN. */
function airlineCardCompletionBody(): LogRecord {
  return {
    paymentId: "pay_01J9ZQ4V3K8M2N6P0R5T7W9XYZ",
    expectedTotal: { amount: "412.30", currency: "EUR" },
    card: {
      brand: "VISA",
      holderName: "Jorge Gonzales",
      number: TEST_PAN,
      expiryMonth: 12,
      expiryYear: 2030,
      securityCode: TEST_CVV,
    },
  };
}

describe("the airline card's redaction paths (ota/docs/architecture.md §9)", () => {
  it("lists every airline-card path and header in REDACT_PATHS, in order from shallow to deep [OBE-050 AC3]", () => {
    for (const path of [...AIRLINE_CARD_FIELD_PATHS, "card", "*.card", "*.*.card", "*.card.number"]) {
      expect(REDACT_PATHS).toContain(path);
    }
    for (const name of AIRLINE_CARD_HEADERS) {
      expect(REDACT_PATHS).toContain(`req.headers["${name}"]`);
    }
    const depths = REDACT_PATHS.map((path) => path.split(/\.|\[/).length);
    expect(depths).toEqual([...depths].sort((a, b) => a - b));
  });

  for (const path of AIRLINE_CARD_FIELD_PATHS) {
    it(`censors ${path} and keeps its sibling and the caller's object [OBE-050 AC3]`, () => {
      const { logger, sink } = testLogger();
      const value = path.endsWith("holderName") ? `Holder ${TEST_BEARER_TOKEN}` : 2030;
      const { logged, keys } = objectAtPath(path, value);
      const snapshot = structuredClone(logged);

      logger.info(logged, "airline_card.sensitive");

      const line = sink.lines[0] ?? "";
      expect(line).not.toContain(TEST_BEARER_TOKEN);
      expect(withoutVolatileFields(line)).not.toContain("2030");
      const [record] = sink.records();
      expect(readPath(record ?? {}, keys)).toBe(REDACT_CENSOR);
      expect(readPath(record ?? {}, [...keys.slice(0, -1), "keep"])).toBe("visible");
      expect(logged).toEqual(snapshot);
    });
  }

  for (const name of AIRLINE_CARD_HEADERS) {
    it(`censors the ${name} request header when a request's headers are logged [OBE-050 AC3]`, () => {
      const { logger, sink } = testLogger();
      // A child that passes req through unchanged shows that the path itself censors the header.
      const identity = (value: unknown): unknown => value;
      const headers = { [name]: TEST_BEARER_TOKEN, "content-type": "application/json" };

      logger
        .child({}, { serializers: { req: identity } })
        .warn({ req: { method: "POST", headers } }, "edge.debug");

      expect(sink.lines[0]).not.toContain(TEST_BEARER_TOKEN);
      expect(sink.records()[0]).toMatchObject({
        req: { headers: { [name]: REDACT_CENSOR, "content-type": "application/json" } },
      });
      expect(headers[name]).toBe(TEST_BEARER_TOKEN);
    });
  }

  for (let depth = 1; depth <= 6; depth += 1) {
    it(`logs an airline-card completion body nested at depth ${depth} without the card [OBE-050 AC3]`, () => {
      const { logger, sink } = testLogger();
      const logged = nestAt(depth, { body: airlineCardCompletionBody() });
      const snapshot = structuredClone(logged);

      logger.warn(logged, "airline_card.careless_debug");

      const line = sink.lines[0] ?? "";
      expectNoCardData(line);
      expect(line).not.toContain("Jorge Gonzales");
      const body = valueAt(JSON.parse(line) as LogRecord, depth, "body") as LogRecord;
      expect(body["card"]).toBe(REDACT_CENSOR);
      expect(body["paymentId"]).toBe("pay_01J9ZQ4V3K8M2N6P0R5T7W9XYZ");
      expect(logged).toEqual(snapshot);
    });
  }

  it("censors the holder and the expiry of a card flattened into a log object, at the top level and one down [OBE-050 AC3]", () => {
    const { logger, sink } = testLogger();
    const flattened = { brand: "VISA", holderName: "Jorge Gonzales", expiryMonth: 12, expiryYear: 2030 };

    logger.warn({ ...flattened, attempt: { ...flattened, last4: "1111" } }, "airline_card.flattened");

    const line = sink.lines[0] ?? "";
    expect(line).not.toContain("Jorge Gonzales");
    expect(withoutVolatileFields(line)).not.toContain("2030");
    expect(sink.records()[0]).toMatchObject({
      brand: "VISA",
      holderName: REDACT_CENSOR,
      expiryMonth: REDACT_CENSOR,
      expiryYear: REDACT_CENSOR,
      attempt: {
        brand: "VISA",
        holderName: REDACT_CENSOR,
        expiryMonth: REDACT_CENSOR,
        expiryYear: REDACT_CENSOR,
        last4: "1111",
      },
    });
  });
});

/** The holder and the expiry of a card as Amadeus spells them (Flight Create Orders `creditCard`; FIX-W29-SECURITY). */
const AMADEUS_CARD_KEYS = ["holder", "expiryDate"] as const;
const AMADEUS_CARD_FIELD_PATHS = [...AMADEUS_CARD_KEYS, ...AMADEUS_CARD_KEYS.map((key) => `*.${key}`)];

/** The forms of payment of an Amadeus Flight Create Orders answer: the airline echoes the card it charged. */
function echoedFormOfPayments(): LogRecord[] {
  return [
    {
      creditCard: {
        brand: "VISA",
        holder: "JORGE GONZALES",
        number: "XXXXXXXXXXXX1111",
        expiryDate: "2030-12",
        flightOfferIds: ["1"],
      },
    },
    {
      b2bWallet: {
        cardId: "1",
        virtualCreditCardDetails: { holder: "JORGE GONZALES", expiryDate: "2030-12" },
      },
    },
  ];
}

describe("the card holder and the expiry (FIX-W29-SECURITY)", () => {
  it("lists the Amadeus spellings at the depths of the airline-card fields, in order from shallow to deep [FIX-W29-SECURITY AC2]", () => {
    for (const path of AMADEUS_CARD_FIELD_PATHS) {
      expect(REDACT_PATHS).toContain(path);
    }
    const depthOf = (path: string): number => path.split(/\.|\[/).length;
    // The depths of the airline-card body's holderName, expiryMonth and expiryYear: the top level and one down.
    expect(new Set(AMADEUS_CARD_FIELD_PATHS.map(depthOf))).toEqual(
      new Set(AIRLINE_CARD_FIELD_PATHS.map(depthOf)),
    );
    const depths = REDACT_PATHS.map(depthOf);
    expect(depths).toEqual([...depths].sort((a, b) => a - b));
  });

  for (const path of AMADEUS_CARD_FIELD_PATHS) {
    it(`censors ${path} and keeps its sibling and the caller's object [FIX-W29-SECURITY AC2]`, () => {
      const { logger, sink } = testLogger();
      const value = path.endsWith("holder") ? `HOLDER ${TEST_BEARER_TOKEN}` : `2030-12 ${TEST_BEARER_TOKEN}`;
      const { logged, keys } = objectAtPath(path, value);
      const snapshot = structuredClone(logged);

      logger.info(logged, "airline_card.sensitive");

      const line = sink.lines[0] ?? "";
      expect(line).not.toContain(TEST_BEARER_TOKEN);
      const [record] = sink.records();
      expect(readPath(record ?? {}, keys)).toBe(REDACT_CENSOR);
      expect(readPath(record ?? {}, [...keys.slice(0, -1), "keep"])).toBe("visible");
      expect(logged).toEqual(snapshot);
    });
  }

  for (let depth = 1; depth <= 8; depth += 1) {
    it(`logs the forms of payment an Amadeus answer echoes, at depth ${depth}, without the holder or the expiry [FIX-W29-SECURITY AC2]`, () => {
      const { logger, sink } = testLogger();
      const logged = nestAt(depth, {
        formOfPayments: echoedFormOfPayments(),
        orderId: "eJzTd9f3NjIJdgMADeQCtg",
      });
      const snapshot = structuredClone(logged);

      logger.warn(logged, "supplier.response");

      const line = sink.lines[0] ?? "";
      expect(line).not.toContain("JORGE GONZALES");
      expect(line).not.toContain("2030-12");
      expect(valueAt(JSON.parse(line) as LogRecord, depth, "formOfPayments")).toBe(REDACT_CENSOR);
      expect(valueAt(JSON.parse(line) as LogRecord, depth, "orderId")).toBe("eJzTd9f3NjIJdgMADeQCtg");
      expect(logged).toEqual(snapshot);
    });
  }

  it("censors the holder and the expiry of an Amadeus card flattened into a log object, at the top level and one down [FIX-W29-SECURITY AC2]", () => {
    const { logger, sink } = testLogger();
    const flattened = { brand: "VISA", holder: "JORGE GONZALES", expiryDate: "2030-12", last4: "1111" };

    logger.warn({ ...flattened, attempt: { ...flattened } }, "airline_card.flattened");

    const line = sink.lines[0] ?? "";
    expect(line).not.toContain("JORGE GONZALES");
    expect(line).not.toContain("2030-12");
    const censored = { brand: "VISA", holder: REDACT_CENSOR, expiryDate: REDACT_CENSOR, last4: "1111" };
    expect(sink.records()[0]).toMatchObject({ ...censored, attempt: censored });
  });
});

/** PKFare's credential paths (OBE-159): the authentication object of every body, its fields and the partner key. */
const PKFARE_KEYS = ["authentication", "partnerId", "partnerKey", "sign"] as const;
const PKFARE_PATHS = [...PKFARE_KEYS, ...PKFARE_KEYS.map((key) => `*.${key}`)];

describe("PKFare's partner id, partner key and sign (OBE-159)", () => {
  const partnerId = "TESTPARTNER-7f3a";
  const partnerKey = `key-${TEST_BEARER_TOKEN}`;
  const sign = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";

  it("lists the four keys at the top level and one level down, in order from shallow to deep [OBE-159 AC1]", () => {
    for (const path of PKFARE_PATHS) {
      expect(REDACT_PATHS).toContain(path);
    }
    const depths = REDACT_PATHS.map((path) => path.split(/\.|\[/).length);
    expect(depths).toEqual([...depths].sort((a, b) => a - b));
  });

  it("logs a signed PKFare body, whole or under a key, without the partner id, the key or the sign [OBE-159 AC1]", () => {
    const { logger, sink } = testLogger();
    const body = { authentication: { partnerId, sign }, search: { adults: 1, journeys: 1 } };
    const snapshot = structuredClone(body);

    logger.info(body, "pkfare.request");
    logger.warn({ request: body, operation: "Shopping" }, "pkfare.request");
    logger.warn({ partnerId, partnerKey, sign, account: { partnerId, partnerKey, sign } }, "pkfare.account");

    const text = sink.lines.join("\n");
    for (const secret of [partnerId, partnerKey, sign, TEST_BEARER_TOKEN]) {
      expect(text).not.toContain(secret);
    }
    const [whole, nested, flat] = sink.records();
    expect(whole?.["authentication"]).toBe(REDACT_CENSOR);
    expect(whole?.["search"]).toEqual({ adults: 1, journeys: 1 });
    expect(nested?.["request"]).toEqual({
      authentication: REDACT_CENSOR,
      search: { adults: 1, journeys: 1 },
    });
    expect(nested?.["operation"]).toBe("Shopping");
    expect(flat).toMatchObject({
      partnerId: REDACT_CENSOR,
      partnerKey: REDACT_CENSOR,
      sign: REDACT_CENSOR,
      account: { partnerId: REDACT_CENSOR, partnerKey: REDACT_CENSOR, sign: REDACT_CENSOR },
    });
    expect(body).toEqual(snapshot);
  });

  it("logs the platform's WalletBalance body, the credentials object alone, whole or under a key, without the partner id or the sign [PBE-083]", () => {
    // PBE-083's balance gateway sends exactly this body; OBE-159's paths cover it, so no path is added for it.
    const { logger, sink } = testLogger();
    const body = { authentication: { partnerId, sign } };
    const snapshot = structuredClone(body);

    logger.info(body, "pkfare.wallet_balance");
    logger.warn({ request: body, operation: "WalletBalance" }, "pkfare.wallet_balance");

    const text = sink.lines.join("\n");
    for (const secret of [partnerId, partnerKey, sign, TEST_BEARER_TOKEN]) {
      expect(text).not.toContain(secret);
    }
    const [whole, nested] = sink.records();
    expect(whole?.["authentication"]).toBe(REDACT_CENSOR);
    expect(nested?.["request"]).toEqual({ authentication: REDACT_CENSOR });
    expect(nested?.["operation"]).toBe("WalletBalance");
    expect(body).toEqual(snapshot);
  });
});

/** PreciseBooking's travel document number paths (OBE-169): the passengers' `cardNum` at three depths. */
const PRECISE_BOOKING_PATHS = [
  "passengers[*].cardNum",
  "*.passengers[*].cardNum",
  "*.booking.passengers[*].cardNum",
] as const;

describe("PreciseBooking's travel document numbers (OBE-169)", () => {
  // Test values only: made-up document numbers of the synthetic travellers of a PreciseBooking body.
  const passport = "PX73920418";
  const identityCard = "IDK4417203";
  /** PreciseBooking's body as the PKFare adapter builds it (precise-booking.ts), with no authentication. */
  const preciseBooking = () => ({
    booking: {
      passengers: [
        {
          passengerIndex: 1,
          birthday: "1990-04-12",
          cardType: "P",
          cardNum: passport,
          cardExpiredDate: "2031-05-01",
          firstName: "ALEX",
          lastName: "HARRISON",
          nationality: "SE",
          psgType: "ADT",
          sex: "M",
        },
        { passengerIndex: 2, cardType: "O", cardNum: identityCard, psgType: "ADT", sex: "F" },
      ],
      solution: { solutionId: "fake-solution", journeys: {} },
      buyerOrder: "VXK7M2Q9",
    },
  });

  it("lists the passengers' cardNum at the depths of the identity document numbers and one more, shallow to deep [OBE-169]", () => {
    for (const path of PRECISE_BOOKING_PATHS) {
      expect(REDACT_PATHS).toContain(path);
    }
    const depthOf = (path: string): number => path.split(/\.|\[/).length;
    expect(PRECISE_BOOKING_PATHS.map(depthOf)).toEqual([3, 4, 5]);
    expect(PRECISE_BOOKING_PATHS.slice(0, 2).map(depthOf)).toEqual(
      REDACT_PATHS.filter((path) => path.includes("documents")).map(depthOf),
    );
    const depths = REDACT_PATHS.map(depthOf);
    expect(depths).toEqual([...depths].sort((a, b) => a - b));
  });

  it("logs a PreciseBooking body whole, under a key, or its passengers alone without a document number, and leaves the caller's object unchanged [OBE-169]", () => {
    const { logger, sink } = testLogger();
    const body = preciseBooking();
    const snapshot = structuredClone(body);

    logger.info(body, "pkfare.booking");
    logger.warn({ request: body, operation: "PreciseBooking" }, "pkfare.booking");
    logger.warn({ passengers: body.booking.passengers }, "pkfare.passengers");

    const text = sink.lines.join("\n");
    expect(text).not.toContain(passport);
    expect(text).not.toContain(identityCard);
    const [whole, nested, alone] = sink.records();
    const censored = [
      { passengerIndex: 1, cardType: "P", cardNum: REDACT_CENSOR, psgType: "ADT" },
      { passengerIndex: 2, cardType: "O", cardNum: REDACT_CENSOR, psgType: "ADT" },
    ];
    expect(whole).toMatchObject({ booking: { passengers: censored, buyerOrder: "VXK7M2Q9" } });
    expect(nested).toMatchObject({
      request: { booking: { passengers: censored, buyerOrder: "VXK7M2Q9" } },
      operation: "PreciseBooking",
    });
    expect(alone).toMatchObject({ passengers: censored });
    expect(body).toEqual(snapshot);
  });
});

describe("package README", () => {
  it('states the rule "a new sensitive field = a new path here plus a test" [X-003 AC5]', () => {
    const readme = readFileSync(join(__dirname, "..", "README.md"), "utf8");
    expect(readme).toContain("a new sensitive field = a new path here plus a test");
  });
});
