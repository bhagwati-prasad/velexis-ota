// The PKFare balance read (PBE-083) without a network: the request it sends (the JSON body with the legacy sign, the
// path, no redirects, the timeout), and how it classifies and describes each kind of answer. Every answer is served by
// a fake `fetch` or a loopback server from a file read by path, as the platform backend does not depend on the PKFare
// fake's package: the documented WalletBalance answer of X-076, written from PKFare's page and assumed correct by the
// owner's word of 2026-12-30 (`tools/pkfare-stub/src/documented/wallet-balance/main-wallet.json`), and the
// recorded refusal B207 of X-057 (`tools/pkfare-stub/fixtures/wallet-balance/wallet-not-activated.json`). The other
// answers are copies of those two, derived here at run time and named as derived, never written to disk (the owner's
// "(a) Yes, derived and named (Recommended)", docs/mvp/plans/foundation-tasks.md). The error texts hold the HTTP
// status and PKFare's code only, never a body, the key or the sign.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_DIR } from "../config";
import type { FetchFunction } from "./amadeus-oauth.gateway";
import {
  PKFARE_BALANCE_DECIMALS,
  PKFARE_BALANCE_MAX_BODY_BYTES,
  PKFARE_BALANCE_TIMEOUT_MS,
  PKFARE_WALLET_BALANCE_PATH,
  PkfareBalanceGateway,
  walletBalanceUrl,
  type PkfareBalanceCheck,
} from "./pkfare-balance.gateway";

const PKFARE_STUB = join(APP_DIR, "..", "..", "tools", "pkfare-stub");

interface AnswerFile {
  readonly fixture: { readonly source: string };
  readonly status: number;
  readonly body: Record<string, unknown>;
}

function answerFile(...path: string[]): AnswerFile {
  return JSON.parse(readFileSync(join(PKFARE_STUB, ...path), "utf8")) as AnswerFile;
}

/** X-076's documented WalletBalance answer (a balance of 2500.75 USD), read by path. */
const DOCUMENTED = answerFile("src", "documented", "wallet-balance", "main-wallet.json");
/** X-057's recorded refusal B207 "PKFARE wallet not activated", read by path. */
const RECORDED_B207 = answerFile("fixtures", "wallet-balance", "wallet-not-activated.json");

/** Not real credentials: values the tests look for in what the gateway sends and returns. */
const PARTNER_ID = "velexis-unit-partner-7f3a";
const PARTNER_KEY = "unit-test-partner-key-0123456789abcdef";
const CREDENTIALS = {
  baseUrl: "https://pkfare-sandbox.example.com/",
  partnerId: PARTNER_ID,
  partnerKey: PARTNER_KEY,
};
/** The legacy sign computed here, independently of the gateway: MD5 of the partner id followed by the key (PKF-004). */
const EXPECTED_SIGN = createHash("md5").update(`${PARTNER_ID}${PARTNER_KEY}`, "utf8").digest("hex");

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

/** A fetch that answers `response` and records its calls. */
function fakeFetch(response: () => Response): { fetch: FetchFunction; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve(response());
    },
  };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The gateway's outcome for one answer of status `status` and body `body`. */
async function outcomeOf(status: number, body: unknown): Promise<PkfareBalanceCheck> {
  const { fetch } = fakeFetch(() => json(status, body));
  return new PkfareBalanceGateway({ fetch }).checkBalance(CREDENTIALS);
}

/** Derived at run time, never saved: the documented body with `change` applied to a copy of it. */
function derivedFromDocumented(change: (body: Record<string, unknown>) => void): Record<string, unknown> {
  const body = structuredClone(DOCUMENTED.body);
  change(body);
  return body;
}

/** The documented body's one main wallet item, in a copy of the body (for `derivedFromDocumented`). */
function walletOf(body: Record<string, unknown>): Record<string, unknown> {
  const data = body["data"] as { mainWallet: Record<string, unknown>[] };
  const [wallet] = data.mainWallet;
  if (wallet === undefined) {
    throw new Error("the documented answer has no main wallet");
  }
  return wallet;
}

/** Derived at run time, never saved: the recorded B207's envelope with another code. */
function derivedFromRecordedB207(errorCode: string): Record<string, unknown> {
  return { ...structuredClone(RECORDED_B207.body), errorCode };
}

const unreadable = (problem: string): PkfareBalanceCheck => ({
  outcome: "rejected",
  httpStatus: 200,
  pkfareCode: null,
  error: `HTTP 200 PKFare wallet: ${problem}`,
});

let server: Server | undefined;

/** Closes the loopback server of the test, if any, with its open connections. */
async function closeServer(): Promise<void> {
  const running = server;
  server = undefined;
  if (running !== undefined) {
    running.closeAllConnections();
    await new Promise<void>((done) => running.close(() => done()));
  }
}

afterEach(closeServer);

/** A loopback HTTP server for the timeout and body-size cases, answered by `handler`. */
async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("the test inputs", () => {
  it("are X-076's documented answer and X-057's recorded B207, marked as such", () => {
    expect(DOCUMENTED.fixture.source).toBe("documentation");
    expect(DOCUMENTED.status).toBe(200);
    expect(RECORDED_B207.fixture.source).toBe("recorded");
    expect(RECORDED_B207.status).toBe(200);
    expect(RECORDED_B207.body).toEqual({ errorCode: "B207", errorMsg: "PKFARE wallet not activated" });
  });
});

describe("PkfareBalanceGateway.checkBalance", () => {
  it("[PBE-083 AC3] reads the documented answer into its balance and currency, posting the signed JSON body to {baseUrl}/json/walletBalance without following a redirect", async () => {
    const { fetch, calls } = fakeFetch(() => json(DOCUMENTED.status, DOCUMENTED.body));
    const result = await new PkfareBalanceGateway({ fetch }).checkBalance(CREDENTIALS);

    expect(result).toEqual({ outcome: "balance", httpStatus: 200, currency: "USD", available: "2500.75" });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe(`https://pkfare-sandbox.example.com${PKFARE_WALLET_BALANCE_PATH}`);
    expect(call?.url).toBe("https://pkfare-sandbox.example.com/json/walletBalance");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.redirect).toBe("manual");
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(call?.init.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("accept")).toBe("application/json");
    expect(EXPECTED_SIGN).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(String(call?.init.body))).toEqual({
      authentication: { partnerId: PARTNER_ID, sign: EXPECTED_SIGN },
    });
  });

  it("[PBE-083 AC3] reads the recorded B207 as rejected, with PKFare's code kept and never its message", async () => {
    const result = await outcomeOf(RECORDED_B207.status, RECORDED_B207.body);

    expect(result).toEqual({
      outcome: "rejected",
      httpStatus: 200,
      pkfareCode: "B207",
      error: "HTTP 200 PKFare B207",
    });
    expect(JSON.stringify(result)).not.toContain("activated");
  });

  it("[PBE-083 AC4] rejects copies of the documented answer that it cannot read, each derived here and named as derived", async () => {
    const derived: [string, Record<string, unknown>, PkfareBalanceCheck][] = [
      [
        "derived: two main wallet items",
        derivedFromDocumented((body) => {
          const wallet = walletOf(body);
          (body["data"] as Record<string, unknown>)["mainWallet"] = [
            wallet,
            { ...wallet, availableBalance: 10 },
          ];
        }),
        unreadable("2 main wallets"),
      ],
      [
        "derived: no main wallet item",
        derivedFromDocumented((body) => {
          (body["data"] as Record<string, unknown>)["mainWallet"] = [];
        }),
        unreadable("0 main wallets"),
      ],
      [
        "derived: no mainWallet member (the page's sub-buyer example)",
        derivedFromDocumented((body) => {
          delete (body["data"] as Record<string, unknown>)["mainWallet"];
        }),
        unreadable("no main wallet"),
      ],
      [
        "derived: a main wallet item that is no object",
        derivedFromDocumented((body) => {
          (body["data"] as Record<string, unknown>)["mainWallet"] = [null];
        }),
        unreadable("no main wallet"),
      ],
      [
        "derived: accountStatus INVALID",
        derivedFromDocumented((body) => {
          walletOf(body)["accountStatus"] = "INVALID";
        }),
        unreadable("accountStatus is not VALID"),
      ],
      [
        "derived: currency in lower case",
        derivedFromDocumented((body) => {
          walletOf(body)["currency"] = "usd";
        }),
        unreadable("currency is not three capital letters"),
      ],
      [
        "derived: currency of four capital letters",
        derivedFromDocumented((body) => {
          walletOf(body)["currency"] = "USDX";
        }),
        unreadable("currency is not three capital letters"),
      ],
      [
        "derived: availableBalance as a string",
        derivedFromDocumented((body) => {
          walletOf(body)["availableBalance"] = "2500.75";
        }),
        unreadable("availableBalance is not a number"),
      ],
      [
        "derived: availableBalance with three decimals",
        derivedFromDocumented((body) => {
          walletOf(body)["availableBalance"] = 2500.755;
        }),
        unreadable("availableBalance has more than 2 decimals"),
      ],
      [
        "derived: availableBalance that String() writes with an exponent",
        derivedFromDocumented((body) => {
          walletOf(body)["availableBalance"] = 1e21;
        }),
        unreadable("availableBalance is not a plain decimal"),
      ],
      [
        "derived: availableBalance negative",
        derivedFromDocumented((body) => {
          walletOf(body)["availableBalance"] = -1;
        }),
        unreadable("availableBalance is negative"),
      ],
      [
        "derived: data null with errorCode 0",
        derivedFromDocumented((body) => {
          body["data"] = null;
        }),
        unreadable("no data"),
      ],
      [
        "derived: no errorCode",
        derivedFromDocumented((body) => {
          delete body["errorCode"];
        }),
        unreadable("no errorCode"),
      ],
    ];
    for (const [name, body, expected] of derived) {
      expect(await outcomeOf(200, body), name).toEqual(expected);
    }
    expect(PKFARE_BALANCE_DECIMALS).toBe(2);
  });

  it("[PBE-083 AC4] accepts a derived accountStatus written Valid, and reads availableBalance, not another balance", async () => {
    const valid = derivedFromDocumented((body) => {
      walletOf(body)["accountStatus"] = "Valid";
    });
    const otherBalances = derivedFromDocumented((body) => {
      Object.assign(walletOf(body), {
        availableBalance: 1200.25,
        withdrawableBalance: 900,
        cashBalance: 2500.75,
        creditBalance: 300,
      });
    });
    const whole = derivedFromDocumented((body) => {
      walletOf(body)["availableBalance"] = 100;
    });

    expect(await outcomeOf(200, valid), "derived: Valid").toEqual({
      outcome: "balance",
      httpStatus: 200,
      currency: "USD",
      available: "2500.75",
    });
    expect(await outcomeOf(200, otherBalances), "derived: other balances").toEqual({
      outcome: "balance",
      httpStatus: 200,
      currency: "USD",
      available: "1200.25",
    });
    expect(await outcomeOf(200, whole), "derived: a whole amount").toEqual({
      outcome: "balance",
      httpStatus: 200,
      currency: "USD",
      available: "100",
    });
  });

  it("[PBE-083 AC4] reads a derived empty wallet as a balance of 0, and the documented answer in another 2xx as a balance", async () => {
    // An empty wallet is a balance, not a refusal: the wallet watch (PBE-087) must see it under its floor.
    const empty = derivedFromDocumented((body) => {
      walletOf(body)["availableBalance"] = 0;
    });

    expect(await outcomeOf(200, empty), "derived: a balance of 0").toEqual({
      outcome: "balance",
      httpStatus: 200,
      currency: "USD",
      available: "0",
    });
    expect(await outcomeOf(201, DOCUMENTED.body), "the documented body with HTTP 201").toEqual({
      outcome: "balance",
      httpStatus: 201,
      currency: "USD",
      available: "2500.75",
    });
  });

  it("[PBE-083 AC4] reads an errorCode that is no PKFare code, or a body that is no object, as no errorCode, so no text of the answer reaches the error", async () => {
    const text = `Illegal sign for ${PARTNER_ID}`;
    const derived: [string, unknown][] = [
      [
        "derived: errorCode a text naming the partner id",
        { ...structuredClone(RECORDED_B207.body), errorCode: text },
      ],
      ["derived: errorCode in lower case", derivedFromRecordedB207("b207")],
      ["derived: errorCode of 17 characters", derivedFromRecordedB207("B2070000000000000")],
      ["derived: errorCode empty", derivedFromRecordedB207("")],
      [
        "derived: errorCode the number 0",
        derivedFromDocumented((body) => {
          body["errorCode"] = 0;
        }),
      ],
      ["derived: a JSON array", [DOCUMENTED.body]],
      ["derived: a JSON string", text],
      ["derived: JSON null", null],
    ];
    for (const [name, body] of derived) {
      const result = await outcomeOf(200, body);

      expect(result, name).toEqual(unreadable("no errorCode"));
      expect(JSON.stringify(result), name).not.toContain(PARTNER_ID);
    }
  });

  it("[PBE-083 AC4] rejects derived envelopes of B002 and B003, and reports S001, P001 and an unknown code as unavailable", async () => {
    const cases: [string, PkfareBalanceCheck][] = [
      ["B002", { outcome: "rejected", httpStatus: 200, pkfareCode: "B002", error: "HTTP 200 PKFare B002" }],
      ["B003", { outcome: "rejected", httpStatus: 200, pkfareCode: "B003", error: "HTTP 200 PKFare B003" }],
      [
        "S001",
        { outcome: "unavailable", httpStatus: 200, pkfareCode: "S001", error: "HTTP 200 PKFare S001" },
      ],
      [
        "P001",
        { outcome: "unavailable", httpStatus: 200, pkfareCode: "P001", error: "HTTP 200 PKFare P001" },
      ],
      [
        "Z999",
        { outcome: "unavailable", httpStatus: 200, pkfareCode: "Z999", error: "HTTP 200 PKFare Z999" },
      ],
    ];
    for (const [code, expected] of cases) {
      expect(await outcomeOf(200, derivedFromRecordedB207(code)), `derived: ${code}`).toEqual(expected);
    }
  });

  it("[PBE-083 AC2] rejects a redirect, which it never follows, and classifies 4xx and 5xx by their status only", async () => {
    const redirect = fakeFetch(
      () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example.com/" } }),
    );
    expect(await new PkfareBalanceGateway({ fetch: redirect.fetch }).checkBalance(CREDENTIALS)).toEqual({
      outcome: "rejected",
      httpStatus: 302,
      pkfareCode: null,
      error: "HTTP 302",
    });
    expect(redirect.calls).toHaveLength(1);

    // A PKFare envelope in a 4xx or 5xx body is not read: only the status counts.
    const envelope = derivedFromRecordedB207("B003");
    const cases: [number, PkfareBalanceCheck][] = [
      [401, { outcome: "rejected", httpStatus: 401, pkfareCode: null, error: "HTTP 401" }],
      [500, { outcome: "unavailable", httpStatus: 500, pkfareCode: null, error: "HTTP 500" }],
      [408, { outcome: "unavailable", httpStatus: 408, pkfareCode: null, error: "HTTP 408" }],
      [429, { outcome: "unavailable", httpStatus: 429, pkfareCode: null, error: "HTTP 429" }],
    ];
    for (const [status, expected] of cases) {
      expect(await outcomeOf(status, envelope), `HTTP ${status}`).toEqual(expected);
    }
  });

  it("[PBE-083 AC2] gives up after its timeout as unavailable, and names a network error by its code only", async () => {
    // A fetch that never answers but honours its signal; the gateway's own timeout is shortened to 50 ms.
    const hanging: FetchFunction = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const timedOut = await new PkfareBalanceGateway({ fetch: hanging, timeoutMs: 50 }).checkBalance(
      CREDENTIALS,
    );
    const refused = await new PkfareBalanceGateway({
      fetch: () => Promise.reject(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } })),
    }).checkBalance(CREDENTIALS);

    expect(timedOut).toEqual({
      outcome: "unavailable",
      httpStatus: null,
      pkfareCode: null,
      error: "timeout after 1 s",
    });
    expect(refused).toEqual({
      outcome: "unavailable",
      httpStatus: null,
      pkfareCode: null,
      error: "network error (ECONNREFUSED)",
    });
  });

  it("[PBE-083 AC2] times out a loopback server that never answers, or that stops in the middle of the body", async () => {
    const silent = await serve(() => undefined);
    const neverAnswered = await new PkfareBalanceGateway({ timeoutMs: 200 }).checkBalance({
      ...CREDENTIALS,
      baseUrl: silent,
    });
    await closeServer();
    const stalling = await serve((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write(JSON.stringify(DOCUMENTED.body).slice(0, 40));
    });
    const stalled = await new PkfareBalanceGateway({ timeoutMs: 200 }).checkBalance({
      ...CREDENTIALS,
      baseUrl: stalling,
    });

    const timedOut = {
      outcome: "unavailable",
      httpStatus: null,
      pkfareCode: null,
      error: "timeout after 1 s",
    };
    expect(neverAnswered).toEqual(timedOut);
    expect(stalled).toEqual(timedOut);
  });

  it("[PBE-083 AC2] times its request out after PKFARE_BALANCE_TIMEOUT_MS, 10 seconds, by default", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const { fetch, calls } = fakeFetch(() => json(DOCUMENTED.status, DOCUMENTED.body));
    await new PkfareBalanceGateway({ fetch }).checkBalance(CREDENTIALS);

    expect(PKFARE_BALANCE_TIMEOUT_MS).toBe(10_000);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
    expect(calls[0]?.init.signal).toBe(timeout.mock.results[0]?.value);
  });

  it("reads no more than 64 KiB of an answer: 64 KiB of spaces before the documented body is no JSON", async () => {
    expect(PKFARE_BALANCE_MAX_BODY_BYTES).toBe(64 * 1024);
    const documented = JSON.stringify(DOCUMENTED.body);
    const padded = fakeFetch(
      () =>
        new Response(`${" ".repeat(64 * 1024)}${documented}`, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const within = fakeFetch(
      () =>
        new Response(`${" ".repeat(64 * 1024 - documented.length - 1)}${documented}`, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    expect(await new PkfareBalanceGateway({ fetch: padded.fetch }).checkBalance(CREDENTIALS)).toEqual(
      unreadable("not JSON within 64 KiB"),
    );
    expect(await new PkfareBalanceGateway({ fetch: within.fetch }).checkBalance(CREDENTIALS)).toEqual({
      outcome: "balance",
      httpStatus: 200,
      currency: "USD",
      available: "2500.75",
    });
  });

  it("ends an endless 500 answer as unavailable", async () => {
    let written = 0;
    const endless = await serve((_req, res) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      const chunk = Buffer.alloc(16 * 1024, 0x61);
      const write = (): void => {
        while (written < 10 * 64 * 1024 && res.write(chunk)) {
          written += chunk.length;
        }
        if (written < 10 * 64 * 1024) {
          res.once("drain", write);
        } else {
          res.end();
        }
      };
      write();
    });
    const result = await new PkfareBalanceGateway().checkBalance({ ...CREDENTIALS, baseUrl: endless });

    expect(result).toEqual({ outcome: "unavailable", httpStatus: 500, pkfareCode: null, error: "HTTP 500" });
  });

  it("refuses a base URL that is neither https nor the loopback without sending anything", async () => {
    for (const baseUrl of [
      "http://pkfare-sandbox.example.com",
      "http://127.0.0.1.example.com/",
      "ftp://pkfare-sandbox.example.com",
    ]) {
      const { fetch, calls } = fakeFetch(() => json(DOCUMENTED.status, DOCUMENTED.body));
      const result = await new PkfareBalanceGateway({ fetch }).checkBalance({ ...CREDENTIALS, baseUrl });

      expect(result, baseUrl).toEqual({
        outcome: "rejected",
        httpStatus: null,
        pkfareCode: null,
        error: "base URL is not https",
      });
      expect(calls, baseUrl).toHaveLength(0);
    }
    const loopback = fakeFetch(() => json(DOCUMENTED.status, DOCUMENTED.body));
    await new PkfareBalanceGateway({ fetch: loopback.fetch }).checkBalance({
      ...CREDENTIALS,
      baseUrl: "http://127.0.0.1:4901",
    });
    expect(loopback.calls.map((call) => call.url)).toEqual(["http://127.0.0.1:4901/json/walletBalance"]);
  });
});

describe("walletBalanceUrl", () => {
  it("joins the WalletBalance path to a base URL with or without trailing slashes", () => {
    expect(walletBalanceUrl("https://pkfare-sandbox.example.com")).toBe(
      "https://pkfare-sandbox.example.com/json/walletBalance",
    );
    expect(walletBalanceUrl("https://pkfare-sandbox.example.com/api//")).toBe(
      "https://pkfare-sandbox.example.com/api/json/walletBalance",
    );
  });
});
