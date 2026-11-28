// `pnpm pkfare:record` (X-056): refuses in CI, without a credential and off the sandbox host, signs in both modes,
// sends one request with synthetic travellers, scrubs by allow-list, searches before it writes, and never prints or
// writes a credential or a signature. Everything here is made up: the ids, keys and secret below are no PKFare
// values (the facts file's rule 5), and the "sandbox" is a server of this test on 127.0.0.1.
import { createHmac } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTHENTICATION_REFUSALS,
  findLeaks,
  legacySign,
  OPERATION_NAMES,
  PKFARE_OPERATIONS,
  PKFARE_SANDBOX_BASE_URL,
  prepareRequest,
  runRecordCli,
  SYNTHETIC_FAMILY_NAMES,
  SYNTHETIC_GIVEN_NAMES,
  syntheticTraveller,
  v2Headers,
  v2Signature,
  v2StringToSign,
  type PkfareFixture,
  type RecordCliIo,
} from "../src/record";
import { isAllowed, syntheticValueOf, type PathToken } from "../src/scrub";

// ---- Made-up credentials and clock -------------------------------------------------------------------------------

const PARTNER_ID = "made-up-partner+id/0=";
const KEY = "made-up-partner-key-not-real";
const KEY_ID = "k_made_up_0001";
/** Base64 of "made-up-v2-secret-for-tests-only". */
const SECRET = "bWFkZS11cC12Mi1zZWNyZXQtZm9yLXRlc3RzLW9ubHk=";
/** MD5 of PARTNER_ID followed by KEY, worked out once: the partner id comes first (PKF-004). */
const SIGN = "6a282bf25a09768f3e05cfc5c64c434d";

const LEGACY_ENV = {
  PKFARE_RECORD_SIGNATURE: "legacy",
  PKFARE_RECORD_PARTNER_ID: PARTNER_ID,
  PKFARE_RECORD_KEY: KEY,
  PKFARE_RECORD_BASE_URL: PKFARE_SANDBOX_BASE_URL,
};
const V2_ENV = {
  PKFARE_RECORD_SIGNATURE: "v2",
  PKFARE_RECORD_PARTNER_ID: PARTNER_ID,
  PKFARE_RECORD_KEY_ID: KEY_ID,
  PKFARE_RECORD_SECRET: SECRET,
  PKFARE_RECORD_BASE_URL: PKFARE_SANDBOX_BASE_URL,
};

const NOW = (): Date => new Date("2027-01-02T09:30:00Z");
/** Unix seconds of NOW. */
const TIMESTAMP = "1798882200";
const REQUEST_ID = "made-up-request-0001";

// ---- Made-up requests and answers ------------------------------------------------------------------------------

const SHOPPING_REQUEST = {
  search: {
    adults: 1,
    children: 0,
    infants: 0,
    searchAirLegs: [{ origin: "KUL", destination: "BKK", departureDate: "2027-03-01", cabinClass: "" }],
  },
};

/** A Shopping V10 answer with fields on its allow-list and some off it. */
const SHOPPING_ANSWER = {
  errorCode: "0",
  errorMsg: "ok",
  data: {
    searchKey: "made-up-search-key",
    segments: [
      {
        segmentId: "S1",
        airline: "AK",
        flightNum: "AK880",
        departure: "KUL",
        arrival: "BKK",
        departureDate: 1803000000000,
        bookingCode: "Y",
        fareBasis: "YOWMY",
        newSegmentField: "a field of a newer version",
      },
    ],
    flights: [{ flightId: "F1", journeyTime: 125, segmengtIds: ["S1"] }],
    solutions: [
      {
        solutionId: "made-up+solution/id=",
        currency: "MYR",
        adtFare: 210.5,
        adtTax: 40,
        journeys: { journey_0: ["F1"] },
        baggageMap: { ADT: [{ baggageAmount: "1PC", segmentIndexList: [1] }] },
        surprise: { nested: "not on the list", count: 7, flag: true },
      },
    ],
    unknownTopLevel: "not on the list",
  },
};

/** A PreciseBooking body with made-up travellers that look real: the recorder must send none of it. */
const BOOKING_REQUEST = {
  booking: {
    passengers: [
      {
        passengerIndex: 1,
        firstName: "MARIA",
        lastName: "SANTOS",
        birthday: "1988-02-03",
        psgType: "ADT",
        sex: "F",
        nationality: "PH",
        cardType: "P",
        cardNum: "P9876543",
        cardExpiredDate: "2031-05-06",
      },
      {
        passengerIndex: 2,
        firstName: "LUCA",
        lastName: "SANTOS",
        birthday: "2019-07-08",
        psgType: "CHD",
        sex: "M",
        nationality: "PH",
        cardType: "P",
        cardNum: "P2718281",
        cardExpiredDate: "2030-01-02",
      },
      {
        passengerIndex: 3,
        firstName: "ANITA",
        lastName: "SANTOS",
        birthday: "2026-03-04",
        psgType: "INF",
        sex: "F",
        nationality: "PH",
        associatedPassengerIndex: 1,
      },
    ],
    solution: { solutionId: "made-up+solution/id=", adtFare: 100, adtTax: 20 },
    ancillary: [
      { ancillaryPassenger: { firstName: "MARIA", lastName: "SANTOS", psgType: "ADT" }, ancillaries: {} },
    ],
    contact: {
      name: "MARIA SANTOS",
      email: "maria.santos@mail.example.net",
      telCode: "63",
      mobile: "9171234567",
      buyerEmail: "ops@agency.example.org",
    },
    buyerOrder: "made-up-buyer-order-1",
  },
};
const BOOKING_PERSONAL_VALUES = [
  "MARIA",
  "SANTOS",
  "LUCA",
  "ANITA",
  "1988-02-03",
  "2019-07-08",
  "2026-03-04",
  "P9876543",
  "P2718281",
  "2031-05-06",
  "maria.santos",
  "9171234567",
  "agency.example.org",
];

// ---- The loopback "sandbox" --------------------------------------------------------------------------------------

interface Captured {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

interface Answer {
  readonly status?: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

interface Sandbox {
  readonly requests: Captured[];
  /** A fetch that sends what the recorder addresses to the sandbox host to this server instead. */
  readonly fetch: typeof fetch;
  /** The X-PK-Signature headers this server received. */
  signatures(): string[];
}

const servers: Server[] = [];
const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((done) => {
          server.closeAllConnections();
          server.close(() => done());
        }),
    ),
  );
  for (const dir of temporary.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function startSandbox(answer: (request: Captured) => Answer): Promise<Sandbox> {
  const requests: Captured[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const captured: Captured = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(captured);
      const reply = answer(captured);
      res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
      res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const viaLoopback: typeof fetch = (input, init) => {
    const url = String(input);
    if (!url.startsWith(`${PKFARE_SANDBOX_BASE_URL}/`)) {
      return Promise.reject(new Error("the recorder addressed a host other than the sandbox"));
    }
    return fetch(`${base}${url.slice(PKFARE_SANDBOX_BASE_URL.length)}`, init);
  };
  return {
    requests,
    fetch: viaLoopback,
    signatures: () =>
      requests
        .map((request) => request.headers["x-pk-signature"])
        .filter((s): s is string => typeof s === "string"),
  };
}

const ok =
  (body: unknown): (() => Answer) =>
  () => ({ body });

// ---- Running the command -----------------------------------------------------------------------------------------

class Output {
  text = "";
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}

interface Workspace {
  readonly root: string;
  readonly workDir: string;
  readonly fixtureDir: string;
}

function workspace(requests: Record<string, unknown> = {}): Workspace {
  const root = mkdtempSync(join(tmpdir(), "pkfare-stub-record-"));
  temporary.push(root);
  const workDir = join(root, "work");
  const fixtureDir = join(root, "fixtures");
  mkdirSync(workDir);
  for (const [name, content] of Object.entries(requests)) {
    writeFileSync(join(workDir, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  return { root, workDir, fixtureDir };
}

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function record(
  args: readonly string[],
  space: Workspace,
  env: Record<string, string | undefined>,
  sandbox?: Sandbox,
  extra: Partial<RecordCliIo> = {},
): Promise<Run> {
  const stdout = new Output();
  const stderr = new Output();
  const code = await runRecordCli(args, {
    env,
    stdout,
    stderr,
    cwd: space.workDir,
    fixtureDir: space.fixtureDir,
    now: NOW,
    requestId: () => REQUEST_ID,
    fetch: sandbox?.fetch ?? (() => Promise.reject(new Error("no sandbox in this test"))),
    ...extra,
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

function writtenFiles(space: Workspace): string[] {
  return existsSync(space.fixtureDir)
    ? readdirSync(space.fixtureDir, { recursive: true, encoding: "utf8" }).filter((file) =>
        file.endsWith(".json"),
      )
    : [];
}

function readFixture(space: Workspace, file: string): PkfareFixture {
  return JSON.parse(readFileSync(join(space.fixtureDir, file), "utf8")) as PkfareFixture;
}

/** Everything the tool printed or wrote: stdout, stderr and every file under the fixtures folder. */
function everythingOutput(run: Run, space: Workspace): string {
  return [
    run.stdout,
    run.stderr,
    ...writtenFiles(space).map((f) => readFileSync(join(space.fixtureDir, f), "utf8")),
  ].join("\n");
}

/** The credentials and signatures that nothing the tool prints or writes may hold, in any letter case. */
function expectNothingSecret(output: string, sandbox?: Sandbox): void {
  const lower = output.toLowerCase();
  for (const secret of [KEY, SIGN, SECRET, PARTNER_ID, KEY_ID, ...(sandbox?.signatures() ?? [])]) {
    expect(lower).not.toContain(secret.toLowerCase());
  }
}

const requestBody = (request: Captured): Record<string, unknown> =>
  JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;

// ---- Refusals ----------------------------------------------------------------------------------------------------

describe("pkfare:record refuses before it sends anything", () => {
  it("exits with an error and sends nothing when CI is set, in both modes [X-056 AC1]", async () => {
    for (const env of [LEGACY_ENV, V2_ENV]) {
      for (const ci of ["true", "1", "false"]) {
        const space = workspace({ "shopping.json": SHOPPING_REQUEST });
        const sandbox = await startSandbox(ok(SHOPPING_ANSWER));
        const run = await record(
          ["Shopping", "--request", "shopping.json"],
          space,
          { ...env, CI: ci },
          sandbox,
        );

        expect(run.code).toBe(1);
        expect(run.stderr).toContain("refusing to run because CI is set");
        expect(run.stdout).toBe("");
        expect(sandbox.requests).toHaveLength(0);
        expect(writtenFiles(space)).toEqual([]);
        expectNothingSecret(everythingOutput(run, space));
      }
    }
  });

  it("exits with an error and sends nothing when a credential is missing or empty, naming the variable [X-056 AC1]", async () => {
    const without = (env: Record<string, string>, name: string, value?: string) => ({
      ...env,
      [name]: value,
    });
    const cases: readonly [string, Record<string, string | undefined>][] = [
      ["PKFARE_RECORD_SIGNATURE", without(LEGACY_ENV, "PKFARE_RECORD_SIGNATURE")],
      ["PKFARE_RECORD_SIGNATURE", without(V2_ENV, "PKFARE_RECORD_SIGNATURE", "")],
      ["PKFARE_RECORD_PARTNER_ID", without(LEGACY_ENV, "PKFARE_RECORD_PARTNER_ID")],
      ["PKFARE_RECORD_PARTNER_ID", without(V2_ENV, "PKFARE_RECORD_PARTNER_ID", "")],
      ["PKFARE_RECORD_BASE_URL", without(LEGACY_ENV, "PKFARE_RECORD_BASE_URL")],
      ["PKFARE_RECORD_BASE_URL", without(V2_ENV, "PKFARE_RECORD_BASE_URL")],
      ["PKFARE_RECORD_KEY", without(LEGACY_ENV, "PKFARE_RECORD_KEY")],
      ["PKFARE_RECORD_KEY", without(LEGACY_ENV, "PKFARE_RECORD_KEY", "")],
      ["PKFARE_RECORD_KEY_ID", without(V2_ENV, "PKFARE_RECORD_KEY_ID")],
      ["PKFARE_RECORD_SECRET", without(V2_ENV, "PKFARE_RECORD_SECRET")],
      ["PKFARE_RECORD_SECRET", without(V2_ENV, "PKFARE_RECORD_SECRET", "")],
    ];
    for (const [missing, env] of cases) {
      const space = workspace({ "shopping.json": SHOPPING_REQUEST });
      const sandbox = await startSandbox(ok(SHOPPING_ANSWER));
      const run = await record(["Shopping", "--request", "shopping.json"], space, env, sandbox);

      expect(run.code, missing).toBe(1);
      expect(run.stderr).toContain(`${missing} is required but missing`);
      expect(run.stderr).toContain("has no default");
      expect(sandbox.requests).toHaveLength(0);
      expect(writtenFiles(space)).toEqual([]);
      expectNothingSecret(everythingOutput(run, space));
    }
  });

  it("refuses a signature mode other than legacy or v2, and the other mode's variables do not stand in", async () => {
    const space = workspace({ "shopping.json": SHOPPING_REQUEST });
    const sandbox = await startSandbox(ok(SHOPPING_ANSWER));
    const both = await record(
      ["Shopping", "--request", "shopping.json"],
      space,
      { ...V2_ENV, ...LEGACY_ENV, PKFARE_RECORD_SIGNATURE: "both" },
      sandbox,
    );
    expect(both.code).toBe(1);
    expect(both.stderr).toContain("PKFARE_RECORD_SIGNATURE must be one of legacy, v2");

    // v2 with only the legacy key: PKFARE_RECORD_KEY_ID and PKFARE_RECORD_SECRET are missing.
    const v2WithKey = await record(
      ["Shopping", "--request", "shopping.json"],
      space,
      { ...LEGACY_ENV, PKFARE_RECORD_SIGNATURE: "v2" },
      sandbox,
    );
    expect(v2WithKey.code).toBe(1);
    expect(v2WithKey.stderr).toContain("PKFARE_RECORD_KEY_ID is required but missing");
    expect(v2WithKey.stderr).toContain("PKFARE_RECORD_SECRET is required but missing");
    expect(sandbox.requests).toHaveLength(0);
    expectNothingSecret(both.stderr + v2WithKey.stderr);
  });

  it("refuses a secret that is not Base64, and an id or key that is not printable ASCII, without quoting them", async () => {
    const space = workspace({ "shopping.json": SHOPPING_REQUEST });
    const sandbox = await startSandbox(ok(SHOPPING_ANSWER));
    const run = await record(
      ["Shopping", "--request", "shopping.json"],
      space,
      { ...V2_ENV, PKFARE_RECORD_SECRET: "not base64 at all!" },
      sandbox,
    );
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("PKFARE_RECORD_SECRET does not match");
    expect(run.stderr).not.toContain("not base64 at all");

    // The partner id, the key and the key id go into a header or the signature as they are: printable ASCII only.
    const unprintable: readonly [string, Record<string, string>][] = [
      ["PKFARE_RECORD_PARTNER_ID", { ...V2_ENV, PKFARE_RECORD_PARTNER_ID: "made up\npartner" }],
      ["PKFARE_RECORD_KEY_ID", { ...V2_ENV, PKFARE_RECORD_KEY_ID: "made up key id" }],
      ["PKFARE_RECORD_KEY", { ...LEGACY_ENV, PKFARE_RECORD_KEY: "made-up-kéy" }],
    ];
    for (const [variable, env] of unprintable) {
      const refused = await record(["Shopping", "--request", "shopping.json"], space, env, sandbox);
      expect(refused.code, variable).toBe(1);
      expect(refused.stderr).toContain(`${variable} does not match`);
      expect(refused.stderr).not.toContain("made up");
      expect(refused.stderr).not.toContain("made-up-kéy");
    }
    expect(sandbox.requests).toHaveLength(0);
  });

  it("refuses every host but PKFare's sandbox host, without quoting the value", async () => {
    const hosts = [
      "https://api.pkfare.com.example.net",
      "https://example.net",
      "http://api.pkfare.com",
      "https://made-up-user:made-up-password@api.pkfare.com",
      "https://api.pkfare.com/json",
      "https://api.pkfare.com/?x=1",
      "https://api.pkfare.com:8443",
      "https://127.0.0.1",
    ];
    for (const host of hosts) {
      const space = workspace({ "shopping.json": SHOPPING_REQUEST });
      const sandbox = await startSandbox(ok(SHOPPING_ANSWER));
      const run = await record(
        ["Shopping", "--request", "shopping.json"],
        space,
        { ...LEGACY_ENV, PKFARE_RECORD_BASE_URL: host },
        sandbox,
      );
      expect(run.code, host).toBe(1);
      expect(run.stderr).toContain("PKFARE_RECORD_BASE_URL");
      expect(run.stderr).not.toContain("made-up-password");
      expect(sandbox.requests).toHaveLength(0);
      expect(writtenFiles(space)).toEqual([]);
    }
  });

  it("refuses in production", async () => {
    for (const env of [{ APP_ENV: "production" }, { NODE_ENV: "production" }]) {
      const space = workspace({ "shopping.json": SHOPPING_REQUEST });
      const sandbox = await startSandbox(ok(SHOPPING_ANSWER));
      const run = await record(
        ["Shopping", "--request", "shopping.json"],
        space,
        { ...LEGACY_ENV, ...env },
        sandbox,
      );
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("refusing to run in production");
      expect(sandbox.requests).toHaveLength(0);
    }
  });

  it("answers a command line it cannot use with exit code 2 and the usage, never echoing what was typed", async () => {
    const space = workspace({ "shopping.json": SHOPPING_REQUEST });
    const sandbox = await startSandbox(ok(SHOPPING_ANSWER));
    const cases: readonly (readonly string[])[] = [
      [KEY],
      ["Shopping"],
      ["Shopping", "--request", "shopping.json", `--${KEY}`],
      ["Shopping", "--request", "shopping.json", "--scenario", "Not A Name"],
      ["Shopping", "--request", "shopping.json", "--path", "/json/../shoppingV10"],
      ["Shopping", "--request", "shopping.json", "--path", "https://example.net/json/x"],
      ["Shopping", "--request", "shopping.json", "--set", "10"],
      ["Shopping", "Penalty", "--request", "shopping.json"],
    ];
    for (const args of cases) {
      const run = await record(args, space, LEGACY_ENV, sandbox);
      expect(run.code, args.join(" ")).toBe(2);
      expect(run.stderr).toContain("usage: pnpm pkfare:record");
      expectNothingSecret(run.stderr);
    }
    expect(sandbox.requests).toHaveLength(0);

    const help = await record(["--help"], space, LEGACY_ENV, sandbox);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("PKFARE_RECORD_SIGNATURE (legacy or v2, no default)");
  });

  it("refuses a request file inside the repository, one with an authentication object, and one that is not JSON", async () => {
    const space = workspace({
      "auth.json": { authentication: { partnerId: "x", sign: "y" }, ...SHOPPING_REQUEST },
      "auth-upper.json": { Authentication: { partnerId: "x" }, ...SHOPPING_REQUEST },
      "broken.json": '{ "search": ',
      "shopping.json": SHOPPING_REQUEST,
    });
    const sandbox = await startSandbox(ok(SHOPPING_ANSWER));
    for (const file of ["auth.json", "auth-upper.json"]) {
      const run = await record(["Shopping", "--request", file], space, LEGACY_ENV, sandbox);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("the request file holds an authentication object");
    }
    const broken = await record(["Shopping", "--request", "broken.json"], space, LEGACY_ENV, sandbox);
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain("is not valid JSON");

    // The workspace root stands in for the repository: the request file is then inside it.
    const inside = await record(["Shopping", "--request", "shopping.json"], space, LEGACY_ENV, sandbox, {
      repositoryRoot: space.root,
    });
    expect(inside.code).toBe(1);
    expect(inside.stderr).toContain("the request file is inside the repository");
    expect(sandbox.requests).toHaveLength(0);
    expect(writtenFiles(space)).toEqual([]);
  });

  it("refuses personal data the overwrite does not reach (a frequent flyer number, a name elsewhere)", async () => {
    const withFfp = structuredClone(BOOKING_REQUEST);
    (withFfp.booking.passengers[0] as Record<string, unknown>)["ffpNumber"] = "AK123456789";
    const space = workspace({
      "ffp.json": withFfp,
      "name.json": { orderPricing: { orderNum: "1", lastName: "SANTOS" } },
    });
    const sandbox = await startSandbox(ok({ errorCode: "0", errorMsg: "ok" }));
    const ffp = await record(["PreciseBooking", "--request", "ffp.json"], space, LEGACY_ENV, sandbox);
    expect(ffp.code).toBe(1);
    expect(ffp.stderr).toContain("the request holds ffpNumber at /booking/passengers/0/ffpNumber");
    expect(ffp.stderr).not.toContain("AK123456789");
    const name = await record(["OrderPricing", "--request", "name.json"], space, LEGACY_ENV, sandbox);
    expect(name.code).toBe(1);
    expect(name.stderr).toContain("the request holds lastName at /orderPricing/lastName");
    expect(sandbox.requests).toHaveLength(0);
  });
});

// ---- Signing -------------------------------------------------------------------------------------------------------

describe("pkfare:record signs in the mode PKFARE_RECORD_SIGNATURE names", () => {
  it("legacy: puts the MD5 of the partner id and the key in the body's authentication object", () => {
    expect(legacySign(PARTNER_ID, KEY)).toBe(SIGN);
    expect(legacySign(KEY, PARTNER_ID)).not.toBe(SIGN);
  });

  it("v2: builds the string to sign in the page's layout, eight lines with no line feed after the last", () => {
    const body = Buffer.from(
      '{"search":{"adults":1,"searchAirLegs":[{"origin":"KUL","destination":"BKK","departureDate":"2027-03-01"}]}}',
      "utf8",
    );
    const input = {
      path: "/json/shoppingV10",
      query: "",
      partnerId: PARTNER_ID,
      keyId: KEY_ID,
      timestamp: "1800000000",
      requestId: REQUEST_ID,
      body,
    };
    // Written by hand from Docs/Guides/Signature V2.md:79-98: the fixed first line, the path, the (empty) query,
    // the partner id, the key id, the timestamp, the request id and the SHA-256 of the exact body, in hex.
    const expected =
      "PK2-HMAC-SHA256\n" +
      "/json/shoppingV10\n" +
      "\n" +
      "made-up-partner+id/0=\n" +
      "k_made_up_0001\n" +
      "1800000000\n" +
      "made-up-request-0001\n" +
      "72be66a08b7f9c8f5c4ee5b8326ba7faa98a98bb94637306d205dd13c254058c";
    expect(v2StringToSign(input)).toBe(expected);

    const headers = v2Headers(input, SECRET);
    expect(headers).toEqual({
      "X-PK-Auth-Version": "2",
      "X-PK-Partner-Id": PARTNER_ID,
      "X-PK-Key-Id": KEY_ID,
      "X-PK-Timestamp": "1800000000",
      "X-PK-Request-Id": REQUEST_ID,
      "X-PK-Signature": createHmac("sha256", Buffer.from(SECRET, "base64")).update(expected).digest("base64"),
    });
    // The same signature, worked out once outside Node: openssl dgst -sha256 -mac HMAC with the decoded secret.
    expect(headers["X-PK-Signature"]).toBe("JKyimXjz+iNF51lch53Go0N+IqtEBicBOBuhcGMqPp8=");
    // The HMAC key is the decoded secret, not its Base64 text.
    expect(v2Signature(SECRET, expected)).not.toBe(
      createHmac("sha256", Buffer.from(SECRET, "utf8")).update(expected).digest("base64"),
    );
  });

  it("v2: refuses a request id, timestamp or path of the wrong form", () => {
    const input = {
      path: "/json/walletBalance",
      query: "",
      partnerId: PARTNER_ID,
      keyId: KEY_ID,
      timestamp: TIMESTAMP,
      requestId: REQUEST_ID,
      body: Buffer.from("{}"),
    };
    expect(() => v2Headers({ ...input, requestId: "too-short" }, SECRET)).toThrow(/request id/);
    expect(() => v2Headers({ ...input, requestId: "has a space in it ok" }, SECRET)).toThrow(/request id/);
    expect(() => v2Headers({ ...input, timestamp: "1798882200000" }, SECRET)).toThrow(/seconds/);
    // The path is percent-decoded once; an encoded / or \ and a . or .. segment are refused (PKF-005; S207).
    for (const path of ["/json/a%2Fb", "/json/a%5cb", "/json/./walletBalance", "/json/../walletBalance"]) {
      expect(() => v2StringToSign({ ...input, path }), path).toThrow(/S207/);
    }
    expect(v2StringToSign({ ...input, path: "/json/wallet%42alance" }).split("\n")[1]).toBe(
      "/json/walletBalance",
    );
  });

  it("legacy: sends the sign in the body, with no X-PK-* header, and records the answer [X-056 AC3]", async () => {
    const space = workspace({ "shopping.json": SHOPPING_REQUEST });
    const sandbox = await startSandbox(ok(SHOPPING_ANSWER));
    const run = await record(["Shopping", "--request", "shopping.json"], space, LEGACY_ENV, sandbox);

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(sandbox.requests).toHaveLength(1);
    const [sent] = sandbox.requests;
    expect(sent?.method).toBe("POST");
    expect(sent?.url).toBe("/json/shoppingV10");
    expect(sent?.headers["content-type"]).toBe("application/json");
    expect(Object.keys(sent?.headers ?? {}).filter((name) => name.startsWith("x-pk-"))).toEqual([]);
    const body = requestBody(sent as Captured);
    expect(body["authentication"]).toEqual({ partnerId: PARTNER_ID, sign: SIGN });
    expect(body["search"]).toEqual(SHOPPING_REQUEST.search);

    expect(writtenFiles(space)).toEqual(["shopping/success.json"]);
    expectNothingSecret(everythingOutput(run, space), sandbox);
  });

  it("v2: sends the six X-PK-* headers over the exact bytes sent and no authentication object [X-056 AC3]", async () => {
    const space = workspace();
    const sandbox = await startSandbox(
      ok({
        errorCode: "0",
        errorMsg: "ok",
        data: { mainWallet: [{ buyerCode: "made-up-buyer", currency: "USD", availableBalance: 1234.5 }] },
      }),
    );
    const run = await record(["WalletBalance"], space, V2_ENV, sandbox);

    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(sandbox.requests).toHaveLength(1);
    const sent = sandbox.requests[0] as Captured;
    expect(sent.url).toBe("/json/walletBalance");
    expect(sent.body.toString("utf8")).toBe("{}");
    // The string to sign of this run, written from the page's layout: the empty query is the third line, and the
    // last line is the SHA-256 of the two bytes "{}" that were sent.
    const stringToSign =
      "PK2-HMAC-SHA256\n" +
      "/json/walletBalance\n" +
      "\n" +
      "made-up-partner+id/0=\n" +
      "k_made_up_0001\n" +
      "1798882200\n" +
      "made-up-request-0001\n" +
      "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a";
    expect(sent.headers["x-pk-auth-version"]).toBe("2");
    expect(sent.headers["x-pk-partner-id"]).toBe(PARTNER_ID);
    expect(sent.headers["x-pk-key-id"]).toBe(KEY_ID);
    expect(sent.headers["x-pk-timestamp"]).toBe(TIMESTAMP);
    expect(sent.headers["x-pk-request-id"]).toBe(REQUEST_ID);
    expect(sent.headers["x-pk-signature"]).toBe(
      createHmac("sha256", Buffer.from(SECRET, "base64")).update(stringToSign).digest("base64"),
    );
    // Worked out once outside Node (openssl, as above).
    expect(sent.headers["x-pk-signature"]).toBe("4pwdn1catX9Lo6yiz2ZHnM1Z+GFSWTKi2gSDkg29ybY=");

    const fixture = readFixture(space, "wallet-balance/success.json");
    expect(fixture.fixture.signature).toBe("v2");
    expect(fixture.body).toEqual({
      errorCode: "0",
      errorMsg: "ok",
      data: { mainWallet: [{ buyerCode: "scrubbed", currency: "USD", availableBalance: 1234.5 }] },
    });
    expectNothingSecret(everythingOutput(run, space), sandbox);
  });

  it("sends one request and never retries: an S001 is reported by its code and status, and nothing is written", async () => {
    // Under the default scenario and under a name of its own: S001 is a refusal, never a fixture (PKF-012).
    for (const scenario of [[], ["--scenario", "temporary-error"]]) {
      const space = workspace({ "shopping.json": SHOPPING_REQUEST });
      const sandbox = await startSandbox(() => ({
        status: 503,
        body: { errorCode: "S001", errorMsg: "retry later" },
      }));
      const run = await record(
        ["Shopping", "--request", "shopping.json", ...scenario],
        space,
        V2_ENV,
        sandbox,
      );
      expect(run.code, scenario.join(" ")).toBe(1);
      expect(run.stderr).toContain("PKFare refused the request: errorCode S001 (HTTP 503)");
      expect(sandbox.requests).toHaveLength(1);
      expect(writtenFiles(space)).toEqual([]);
      expectNothingSecret(everythingOutput(run, space), sandbox);
    }
  });

  it("writes no authentication refusal, even under a scenario of its own (S201 to S207, B003)", async () => {
    const statuses: Readonly<Record<string, number>> = {
      S201: 401,
      S202: 401,
      S203: 401,
      S204: 401,
      S205: 401,
      S206: 403,
      S207: 400,
      B003: 200,
    };
    expect(Object.keys(AUTHENTICATION_REFUSALS).sort()).toEqual([...Object.keys(statuses), "S001"].sort());
    for (const [code, status] of Object.entries(statuses)) {
      const space = workspace({ "shopping.json": SHOPPING_REQUEST });
      const sandbox = await startSandbox(() => ({ status, body: { errorCode: code, errorMsg: "refused" } }));
      const run = await record(
        ["Shopping", "--request", "shopping.json", "--scenario", "refused"],
        space,
        code === "B003" ? LEGACY_ENV : V2_ENV,
        sandbox,
      );
      expect(run.code, code).toBe(1);
      expect(run.stderr).toContain(`PKFare refused the request: errorCode ${code} (HTTP ${status})`);
      expect(writtenFiles(space)).toEqual([]);
      expectNothingSecret(everythingOutput(run, space), sandbox);
    }
  });

  it("never follows a redirect, so the credentials reach the sandbox host only", async () => {
    const space = workspace({ "shopping.json": SHOPPING_REQUEST });
    const sandbox = await startSandbox(() => ({
      status: 307,
      body: "",
      headers: { location: "https://example.net/json/shoppingV10" },
    }));
    const run = await record(["Shopping", "--request", "shopping.json"], space, LEGACY_ENV, sandbox);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("never follows");
    expect(sandbox.requests).toHaveLength(1);
    expect(writtenFiles(space)).toEqual([]);
  });
});

// ---- What it writes --------------------------------------------------------------------------------------------

/** Every leaf of `value` with its path (keys, `[]` for array elements). */
function leaves(value: unknown, path: PathToken[] = []): { path: PathToken[]; value: unknown }[] {
  if (Array.isArray(value)) {
    return value.flatMap((item: unknown) => leaves(item, [...path, "[]"]));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, child]) => leaves(child, [...path, key]));
  }
  return [{ path, value }];
}

describe("pkfare:record writes a scrubbed fixture with the status and the response time", () => {
  it("keeps only the allow-listed fields of a clean answer, with the header, status and duration [X-056 AC2]", async () => {
    const space = workspace({ "shopping.json": SHOPPING_REQUEST });
    const sandbox = await startSandbox(ok(SHOPPING_ANSWER));
    const run = await record(["Shopping", "--request", "shopping.json"], space, LEGACY_ENV, sandbox);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("HTTP 200, errorCode 0");
    expect(run.stdout).toContain("wrote fixtures/shopping/success.json (new file)");

    const fixture = readFixture(space, "shopping/success.json");
    expect(fixture.fixture).toEqual({
      operation: "shopping",
      scenario: "success",
      source: "recorded",
      date: "2027-01-02",
      scrubbed: true,
      path: "/json/shoppingV10",
      signature: "legacy",
      description: expect.stringContaining("from api.pkfare.com"),
    });
    expect(fixture.status).toBe(200);
    expect(typeof fixture.durationMs).toBe("number");

    const body = fixture.body as typeof SHOPPING_ANSWER;
    expect(body.data.segments[0]?.airline).toBe("AK");
    expect(body.data.segments[0]?.departureDate).toBe(1803000000000);
    expect(body.data.solutions[0]?.adtFare).toBe(210.5);
    expect(body.data.solutions[0]?.journeys).toEqual({ journey_0: ["F1"] });
    expect(body.data.solutions[0]?.baggageMap).toEqual({
      ADT: [{ baggageAmount: "1PC", segmentIndexList: [1] }],
    });
    // Fields the allow-list does not name get their synthetic value; the keys stay.
    expect(body.data.segments[0]?.newSegmentField).toBe("scrubbed");
    expect(body.data.unknownTopLevel).toBe("scrubbed");
    expect(body.data.solutions[0]?.surprise).toEqual({ nested: "scrubbed", count: 0, flag: false });

    // And in general: each leaf keeps its value exactly when the list names it.
    const recorded = leaves(SHOPPING_ANSWER);
    const written = leaves(fixture.body);
    expect(written.map((leaf) => leaf.path)).toEqual(recorded.map((leaf) => leaf.path));
    recorded.forEach((leaf, index) => {
      const expected = isAllowed("Shopping", leaf.path) ? leaf.value : syntheticValueOf(leaf.value);
      expect(written[index]?.value, leaf.path.join(".")).toEqual(expected);
    });
    expect(recorded.filter((leaf) => !isAllowed("Shopping", leaf.path)).length).toBeGreaterThanOrEqual(5);
  });

  it("refuses an answer other than a success under the default scenario, and records it under a name of its own", async () => {
    const refusal = { errorCode: "B022", errorMsg: "balance not enough", data: null };
    const space = workspace({ "ticketing.json": { ticketing: { orderNum: "made-up-order-1" } } });
    const sandbox = await startSandbox(ok(refusal));
    const success = await record(["Ticketing", "--request", "ticketing.json"], space, LEGACY_ENV, sandbox);
    expect(success.code).toBe(1);
    expect(success.stderr).toContain("answered errorCode B022 (HTTP 200), which is not a success");
    expect(writtenFiles(space)).toEqual([]);

    const named = await record(
      ["Ticketing", "--request", "ticketing.json", "--scenario", "balance-not-enough"],
      space,
      LEGACY_ENV,
      sandbox,
    );
    expect(named.code).toBe(0);
    expect(readFixture(space, "ticketing/balance-not-enough.json").body).toEqual(refusal);
  });

  it("refuses an answer that is not JSON", async () => {
    const space = workspace({ "shopping.json": SHOPPING_REQUEST });
    const sandbox = await startSandbox(() => ({ status: 502, body: "<html>bad gateway</html>" }));
    const run = await record(["Shopping", "--request", "shopping.json"], space, LEGACY_ENV, sandbox);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("is not JSON");
    expect(run.stderr).not.toContain("bad gateway");
    expect(writtenFiles(space)).toEqual([]);
  });

  it("uses the newest version by default and a path given for one run instead, recorded in the header", async () => {
    expect(Object.fromEntries(OPERATION_NAMES.map((name) => [name, PKFARE_OPERATIONS[name].path]))).toEqual({
      Shopping: "/json/shoppingV10",
      PrecisePricing: "/json/precisePricing_V12",
      Penalty: "/json/penaltyV4",
      AncillaryPricing: "/json/ancillaryPricingV7",
      PreciseBooking: "/json/preciseBooking_V8",
      OrderPricing: "/json/orderPricingV6",
      OrderDetail: "/json/orderDetail/V14",
      CancelOrder: "/json/cancel",
      Ticketing: "/json/ticketing",
      WalletBalance: "/json/walletBalance",
      ModifyOrderStatus: "/json/buyer/fake/modifyOrder",
    });
    expect(PKFARE_OPERATIONS.ModifyOrderStatus.sandboxOnly).toBe(true);

    const space = workspace({ "shopping.json": SHOPPING_REQUEST });
    const sandbox = await startSandbox(ok(SHOPPING_ANSWER));
    const run = await record(
      ["shopping", "--request", "shopping.json", "--path", "/json/shoppingV4", "--scenario", "older-version"],
      space,
      LEGACY_ENV,
      sandbox,
    );
    expect(run.code).toBe(0);
    expect(sandbox.requests[0]?.url).toBe("/json/shoppingV4");
    expect(readFixture(space, "shopping/older-version.json").fixture.path).toBe("/json/shoppingV4");
  });

  it("moves a sandbox order with ModifyOrderStatus on the sandbox host only", async () => {
    const space = workspace({ "modify.json": { fakeModifyOrder: { orderNum: "made-up-order-1" } } });
    const sandbox = await startSandbox(ok({ errorCode: "0", errorMsg: "ok" }));
    const run = await record(["ModifyOrderStatus", "--request", "modify.json"], space, LEGACY_ENV, sandbox);
    expect(run.code).toBe(0);
    expect(sandbox.requests[0]?.url).toBe("/json/buyer/fake/modifyOrder");

    const elsewhere = await record(
      ["ModifyOrderStatus", "--request", "modify.json"],
      space,
      { ...LEGACY_ENV, PKFARE_RECORD_BASE_URL: "https://example.net" },
      sandbox,
    );
    expect(elsewhere.code).toBe(1);
    expect(sandbox.requests).toHaveLength(1);
  });
});

// ---- Travellers ----------------------------------------------------------------------------------------------------

/** The words no traveller sent may hold: obviously fake ones (P008) and the Amadeus scrubber's family names. */
function forbiddenNameWords(): string[] {
  const amadeusScrub = readFileSync(resolve(__dirname, "../../amadeus-stub/src/scrub.ts"), "utf8");
  const list = /SYNTHETIC_FAMILY_NAMES[\s\S]*?Object\.freeze\(\[([\s\S]*?)\]\)/.exec(amadeusScrub)?.[1] ?? "";
  const amadeus = [...list.matchAll(/"([A-Z]+)"/g)].map((match) => match[1] ?? "");
  expect(amadeus.length).toBeGreaterThanOrEqual(10);
  return [...amadeus, "TEST", "FAKE", "SAMPLE", "DUMMY", "EXAMPLE", "SYNTHETIC", "MOCK", "NONAME", "XXX"];
}

describe("pkfare:record sends synthetic travellers only", () => {
  it("overwrites each traveller's name, birthday and document and the contact before sending", async () => {
    const space = workspace({ "booking.json": BOOKING_REQUEST });
    const sandbox = await startSandbox(
      ok({ errorCode: "0", errorMsg: "ok", data: { orderNum: "made-up-order-1" } }),
    );
    const run = await record(["PreciseBooking", "--request", "booking.json"], space, LEGACY_ENV, sandbox);
    expect(run.code).toBe(0);

    const sentText = (sandbox.requests[0] as Captured).body.toString("utf8");
    for (const value of BOOKING_PERSONAL_VALUES) {
      expect(sentText).not.toContain(value);
    }
    const booking = (requestBody(sandbox.requests[0] as Captured)["booking"] ??
      {}) as typeof BOOKING_REQUEST.booking;
    const [adult, child, infant] = booking.passengers;
    expect([adult?.firstName, adult?.lastName]).toEqual(["ALEX", "HARRISON"]);
    expect([child?.firstName, child?.lastName]).toEqual(["JORDAN", "HARRISON"]);
    expect([infant?.firstName, infant?.lastName]).toEqual(["TAYLOR", "HARRISON"]);
    expect([adult?.cardNum, child?.cardNum]).toEqual(["X10000001", "X10000002"]);
    expect(infant).not.toHaveProperty("cardNum");
    expect(adult?.cardExpiredDate).toBe("2033-01-02");
    // A child is 2 to 12 and an infant under 2 on any day of travel within a year.
    expect(child?.birthday).toBe("2020-01-02");
    expect(infant?.birthday).toBe("2026-03-02");
    expect(booking.ancillary[0]?.ancillaryPassenger).toEqual({
      firstName: "ALEX",
      lastName: "HARRISON",
      psgType: "ADT",
    });
    expect(booking.contact).toEqual({
      name: "ALEX HARRISON",
      email: "bookings@example.com",
      telCode: "44",
      mobile: "7700900123",
      buyerEmail: "buyer@example.com",
    });
    // What is not personal stays as the request file had it.
    expect(booking.solution).toEqual(BOOKING_REQUEST.booking.solution);
    expect([adult?.psgType, adult?.sex, adult?.nationality]).toEqual(["ADT", "F", "PH"]);
  });

  it("sends names of English letters and spaces only, with no obviously fake word, in every set", () => {
    const forbidden = forbiddenNameWords();
    for (let set = 1; set <= 9; set += 1) {
      for (let index = 0; index < 18; index += 1) {
        const traveller = syntheticTraveller(set, index);
        for (const name of [traveller.firstName, traveller.lastName]) {
          expect(name).toMatch(/^[A-Z ]+$/);
          expect(
            forbidden.some((word) => name.split(" ").includes(word)),
            name,
          ).toBe(false);
        }
      }
    }
    for (const name of [...SYNTHETIC_GIVEN_NAMES, ...SYNTHETIC_FAMILY_NAMES]) {
      expect(forbidden).not.toContain(name);
    }
  });

  it("gives another set other travellers, so the same flight can be booked again (B029)", () => {
    const pairs = new Set<string>();
    for (let set = 1; set <= 9; set += 1) {
      for (let index = 0; index < 9; index += 1) {
        const { firstName, lastName, document } = syntheticTraveller(set, index);
        pairs.add(`${firstName} ${lastName}`);
        expect(document).toMatch(/^X[1-9]\d{7}$/);
      }
    }
    expect(pairs.size).toBe(81);
    const one = prepareRequest(BOOKING_REQUEST, 1, NOW());
    const two = prepareRequest(BOOKING_REQUEST, 2, NOW());
    expect(one.documentNumbers).toEqual(["X10000001", "X10000002"]);
    expect(two.documentNumbers).toEqual(["X20000001", "X20000002"]);
    expect(BOOKING_REQUEST.booking.passengers[0]?.firstName).toBe("MARIA");
  });

  it("overwrites the Ticketing contact too", () => {
    const { body } = prepareRequest(
      {
        ticketing: {
          orderNum: "made-up-order-1",
          name: "SANTOS/MARIA",
          email: "maria@mail.example.net",
          telNum: "639171234567",
        },
      },
      1,
      NOW(),
    );
    expect(body["ticketing"]).toEqual({
      orderNum: "made-up-order-1",
      name: "HARRISON/ALEX",
      email: "bookings@example.com",
      telNum: "7700900123",
    });
  });
});

// ---- The search before writing -------------------------------------------------------------------------------------

describe("pkfare:record searches the scrubbed file before it writes", () => {
  /** Records `operation` against an answer that echoes `leak(request)` in its (allow-listed) errorMsg. */
  async function recordEcho(
    env: Record<string, string>,
    leak: (request: Captured) => string,
    operation = "Shopping",
    request: unknown = SHOPPING_REQUEST,
  ): Promise<{ run: Run; space: Workspace; sandbox: Sandbox }> {
    const space = workspace({ "request.json": request });
    const sandbox = await startSandbox((sent) => ({
      body: { ...SHOPPING_ANSWER, errorMsg: `echo ${leak(sent)} end` },
    }));
    const run = await record([operation, "--request", "request.json"], space, env, sandbox);
    return { run, space, sandbox };
  }

  it("writes nothing when the answer holds the key, the sign, a document number sent or a card number [X-056 AC2]", async () => {
    const cases: readonly [
      string,
      Record<string, string>,
      (request: Captured) => string,
      string?,
      unknown?,
    ][] = [
      ["the partner key", LEGACY_ENV, () => KEY],
      ["the legacy sign", LEGACY_ENV, () => SIGN.toUpperCase()],
      ["the partner id", LEGACY_ENV, () => encodeURIComponent(PARTNER_ID)],
      ["the Signature V2 secret", V2_ENV, () => SECRET],
      ["the X-PK-Signature sent", V2_ENV, (sent) => String(sent.headers["x-pk-signature"])],
      ["the key id", V2_ENV, () => KEY_ID],
      ["a card number", LEGACY_ENV, () => "4111 1111 1111 1111"],
      [
        "a document number sent",
        LEGACY_ENV,
        (sent) => {
          const booking = requestBody(sent)["booking"] as typeof BOOKING_REQUEST.booking;
          return booking.passengers[1]?.cardNum ?? "";
        },
        "PreciseBooking",
        BOOKING_REQUEST,
      ],
    ];
    for (const [label, env, leak, operation, request] of cases) {
      const { run, space, sandbox } = await recordEcho(env, leak, operation, request);
      expect(run.code, label).toBe(1);
      expect(run.stderr).toContain("nothing was written");
      expect(run.stderr).toContain(`${label} at /body/errorMsg`);
      expect(writtenFiles(space)).toEqual([]);
      expect(sandbox.requests).toHaveLength(1);
      expectNothingSecret(everythingOutput(run, space), sandbox);
      expect(run.stderr).not.toContain("X10000002");
      expect(run.stderr).not.toContain("4111");
    }
  });

  it("finds a value in a kept map key and names the key by its position, never by its value", async () => {
    const answer = structuredClone(SHOPPING_ANSWER) as unknown as {
      data: { solutions: { journeys: unknown }[] };
    };
    const solution = answer.data.solutions[0];
    if (solution !== undefined) {
      solution.journeys = { [KEY]: ["F1"] };
    }
    const space = workspace({ "shopping.json": SHOPPING_REQUEST });
    const sandbox = await startSandbox(ok(answer));
    const run = await record(["Shopping", "--request", "shopping.json"], space, LEGACY_ENV, sandbox);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("the partner key at /body/data/solutions/0/journeys/<key 0> (the key)");
    expect(writtenFiles(space)).toEqual([]);
    expectNothingSecret(run.stderr);
  });

  it("findLeaks: the forms a value takes in a file, and nothing for a clean one", () => {
    const values = [{ label: "the partner id", value: PARTNER_ID }];
    const clean = { body: { errorMsg: "ok" } };
    expect(findLeaks(clean, JSON.stringify(clean), values)).toEqual([]);
    for (const form of [PARTNER_ID, PARTNER_ID.toUpperCase(), encodeURIComponent(PARTNER_ID)]) {
      const fixture = { body: { errorMsg: `x ${form} y` } };
      expect(findLeaks(fixture, JSON.stringify(fixture), values)).toEqual([
        "the partner id at /body/errorMsg",
      ]);
    }
    const quoted = { body: { errorMsg: 'say "hi"' } };
    expect(findLeaks(quoted, JSON.stringify(quoted), [{ label: "a quote", value: 'say "hi"' }])).toEqual([
      "a quote at /body/errorMsg",
    ]);
    // The file as written is searched as a whole too, not only the fixture's values and keys.
    const empty = { body: {} };
    expect(
      findLeaks(empty, `${JSON.stringify(empty)} ${KEY}`, [{ label: "the partner key", value: KEY }]),
    ).toEqual(["the partner key in the file"]);
  });
});
