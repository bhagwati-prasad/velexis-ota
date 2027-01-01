// PKFare's sign never leaves the balance read (PBE-083 step 5; AGENTS.md §8; PADR-0020 item 13, "PKFare's signature is
// worth as much as the key: never logged, stored or returned"). A known partner id and key go through the gateway, as
// the worker provides it, with the platform's process logger at its lowest level (`trace`) captured as Nest's logger
// and the console watched; on a success (X-076's documented WalletBalance answer), a refusal (X-057's recorded B207,
// and a 401), a timeout, a network error and a redirect (a fake one, and a loopback server's 307, which a followed
// redirect would answer with the body sent again), no log line, thrown error or returned value holds the key, the
// sign, the partner id or the request body.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Logger as NestPinoLogger, LoggerModule } from "nestjs-pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_DIR, createProcessLogger, PLATFORM_PROCESSES } from "../config";
import type { FetchFunction } from "./amadeus-oauth.gateway";
import { PKFARE_BALANCE_GATEWAY_OPTIONS, PkfareBalanceGateway } from "./pkfare-balance.gateway";

const PKFARE_STUB = join(APP_DIR, "..", "..", "tools", "pkfare-stub");

function answerBody(...path: string[]): { status: number; body: unknown } {
  const { status, body } = JSON.parse(readFileSync(join(PKFARE_STUB, ...path), "utf8")) as {
    status: number;
    body: unknown;
  };
  return { status, body };
}

/** X-076's documented WalletBalance answer and X-057's recorded B207, read by path. */
const DOCUMENTED = answerBody("src", "documented", "wallet-balance", "main-wallet.json");
const RECORDED_B207 = answerBody("fixtures", "wallet-balance", "wallet-not-activated.json");

/** Not real credentials: the values searched for in everything the gateway leaves behind. */
const PARTNER_ID = "velexis-redaction-partner-5c2e";
const PARTNER_KEY = "redaction-test-partner-key-fedcba9876543210";
const SIGN = createHash("md5").update(`${PARTNER_ID}${PARTNER_KEY}`, "utf8").digest("hex");
const REQUEST_BODY = JSON.stringify({ authentication: { partnerId: PARTNER_ID, sign: SIGN } });
const SECRETS = [PARTNER_KEY, SIGN, PARTNER_ID, REQUEST_BODY];

const CREDENTIALS = {
  baseUrl: "https://pkfare-sandbox.example.com",
  partnerId: PARTNER_ID,
  partnerKey: PARTNER_KEY,
};

/** Everything one run leaves behind: log lines, console calls, the returned value or the thrown error. */
interface Traces {
  readonly lines: string[];
  readonly console: string[];
  returned?: unknown;
  thrown?: unknown;
}

let server: Server | undefined;

afterEach(async () => {
  const running = server;
  server = undefined;
  if (running !== undefined) {
    running.closeAllConnections();
    await new Promise<void>((done) => running.close(() => done()));
  }
});

/** The lines of the platform's process logger, at its lowest level, since the last run began. */
const logLines: string[] = [];
/**
 * One process logger for the file, as in the worker: nestjs-pino keeps the logger of the first LoggerModule for the
 * whole process, so every module of this file writes through this one.
 */
const platformLogger = createProcessLogger(
  PLATFORM_PROCESSES.worker,
  { APP_ENV: "test", LOG_LEVEL: "trace" },
  { write: (line: string) => void logLines.push(line) },
);

/**
 * Runs one balance read through the gateway of a Nest module built as the worker's: nestjs-pino's LoggerModule over
 * the platform's process logger at `trace`, written to memory, and Nest's own Logger pointed at it; `console.*`
 * recorded too. The gateway's options give it `fetch` and a short timeout.
 */
async function readBalance(
  options: { fetch?: FetchFunction; timeoutMs?: number },
  baseUrl = CREDENTIALS.baseUrl,
): Promise<Traces> {
  logLines.length = 0;
  const traces: Traces = { lines: logLines, console: [] };
  for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      traces.console.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    });
  }
  const moduleRef = await Test.createTestingModule({
    imports: [LoggerModule.forRoot({ pinoHttp: { logger: platformLogger } })],
    providers: [PkfareBalanceGateway, { provide: PKFARE_BALANCE_GATEWAY_OPTIONS, useValue: options }],
  }).compile();
  moduleRef.useLogger(moduleRef.get(NestPinoLogger));
  await moduleRef.init();
  try {
    // The capture works: a trace line through Nest's Logger reaches the platform logger's lines.
    new Logger("PkfareSignatureRedactionTest").verbose("capture.check");
    expect(traces.lines.join("\n")).toContain("capture.check");
    try {
      traces.returned = await moduleRef.get(PkfareBalanceGateway).checkBalance({ ...CREDENTIALS, baseUrl });
    } catch (error) {
      traces.thrown = error;
    }
  } finally {
    await moduleRef.close();
  }
  return { ...traces, lines: [...logLines] };
}

/** The texts of a run: every log line and console call, the returned value, and the thrown error with its stack. */
function textsOf(traces: Traces): string[] {
  const texts = [...traces.lines, ...traces.console, JSON.stringify(traces.returned) ?? ""];
  if (traces.thrown !== undefined) {
    const error = traces.thrown;
    texts.push(String(error), JSON.stringify(error) ?? "");
    if (error instanceof Error) {
      texts.push(error.stack ?? "", JSON.stringify(error.cause) ?? "");
    }
  }
  return texts;
}

function expectNoSecret(traces: Traces, scenario: string): void {
  for (const text of textsOf(traces)) {
    for (const secret of SECRETS) {
      expect(text, scenario).not.toContain(secret);
    }
  }
}

/** A fetch that answers `response` and records the bodies it was sent. */
function fakeFetch(response: () => Response): { fetch: FetchFunction; sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    fetch: (_url, init) => {
      sent.push(String(init.body));
      return Promise.resolve(response());
    },
  };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("PKFare's sign through the balance read (PBE-083)", () => {
  it("[PBE-083 AC1] leaves no key, sign, partner id or request body on a success, and sends them in the body only", async () => {
    const success = fakeFetch(() => json(DOCUMENTED.status, DOCUMENTED.body));
    const traces = await readBalance({ fetch: success.fetch });

    expect(traces.returned).toEqual({
      outcome: "balance",
      httpStatus: 200,
      currency: "USD",
      available: "2500.75",
    });
    expect(success.sent).toEqual([REQUEST_BODY]);
    expectNoSecret(traces, "success");
  });

  it("[PBE-083 AC1] leaves none of them on a refusal: the recorded B207, a 401, and a 200 whose errorCode echoes the request", async () => {
    const b207 = await readBalance({
      fetch: fakeFetch(() => json(RECORDED_B207.status, RECORDED_B207.body)).fetch,
    });
    // A 401 whose body echoes the request, as a careless server might: the gateway does not read it.
    const unauthorized = await readBalance({
      fetch: fakeFetch(() => json(401, { errorCode: "B003", errorMsg: REQUEST_BODY, sign: SIGN })).fetch,
    });
    // A 200 whose errorCode echoes the request: it is no PKFare code, so no text of it reaches the error.
    const echoed = await readBalance({
      fetch: fakeFetch(() => json(200, { errorCode: REQUEST_BODY, errorMsg: SIGN })).fetch,
    });

    expect(b207.returned).toEqual({
      outcome: "rejected",
      httpStatus: 200,
      pkfareCode: "B207",
      error: "HTTP 200 PKFare B207",
    });
    expect(unauthorized.returned).toEqual({
      outcome: "rejected",
      httpStatus: 401,
      pkfareCode: null,
      error: "HTTP 401",
    });
    expect(echoed.returned).toEqual({
      outcome: "rejected",
      httpStatus: 200,
      pkfareCode: null,
      error: "HTTP 200 PKFare wallet: no errorCode",
    });
    expectNoSecret(b207, "refusal B207");
    expectNoSecret(unauthorized, "refusal 401");
    expectNoSecret(echoed, "refusal with an echoed errorCode");
  });

  it("[PBE-083 AC1] leaves none of them on a timeout or a network error", async () => {
    const hanging: FetchFunction = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const timedOut = await readBalance({ fetch: hanging, timeoutMs: 50 });
    const refused = await readBalance({
      fetch: (_url, init) =>
        Promise.reject(
          new TypeError(`fetch failed for ${String(init.body)}`, {
            cause: { code: "ECONNREFUSED", body: init.body },
          }),
        ),
    });

    expect(timedOut.returned).toEqual({
      outcome: "unavailable",
      httpStatus: null,
      pkfareCode: null,
      error: "timeout after 1 s",
    });
    expect(refused.returned).toEqual({
      outcome: "unavailable",
      httpStatus: null,
      pkfareCode: null,
      error: "network error (ECONNREFUSED)",
    });
    expectNoSecret(timedOut, "timeout");
    expectNoSecret(refused, "network error");
  });

  it("[PBE-083 AC1, AC2] leaves none of them on a redirect, and sends no second request", async () => {
    const redirect = fakeFetch(
      () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example.com/" } }),
    );
    const faked = await readBalance({ fetch: redirect.fetch });

    const received: { url: string | undefined; body: string }[] = [];
    const chunksOf = async (req: IncomingMessage): Promise<string> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
      }
      return Buffer.concat(chunks).toString("utf8");
    };
    server = createServer((req, res) => {
      void chunksOf(req).then((body) => {
        received.push({ url: req.url, body });
        if (req.url === "/json/walletBalance") {
          // A 307 keeps the method and body: followed, it would post the sign to the new location.
          res.writeHead(307, { Location: "/elsewhere" });
          res.end();
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(DOCUMENTED.body));
        }
      });
    });
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    const loopback = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const real = await readBalance({}, loopback);

    expect(faked.returned).toEqual({
      outcome: "rejected",
      httpStatus: 302,
      pkfareCode: null,
      error: "HTTP 302",
    });
    expect(redirect.sent).toHaveLength(1);
    expect(real.returned).toEqual({
      outcome: "rejected",
      httpStatus: 307,
      pkfareCode: null,
      error: "HTTP 307",
    });
    expect(received).toEqual([{ url: "/json/walletBalance", body: REQUEST_BODY }]);
    expectNoSecret(faked, "redirect");
    expectNoSecret(real, "loopback redirect");
  });
});
