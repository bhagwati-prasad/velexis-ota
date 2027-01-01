// `pnpm stub:pkfare` (X-058): the fake as a process on 127.0.0.1, on PKFARE_STUB_PORT (default 4950, the Amadeus
// stub's STUB_PORT staying that stub's), never in production, with one log line per request that holds no header,
// body, partner id or sign; the package's entry points; and no app that lists or imports the package.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { ConfigError } from "@velexis/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PKFARE_STUB_PORT, formatRequestLine, readFakeCliConfig, startFakeCli } from "../src/cli";
import type { PkfareFake } from "../src/fake";
import { fakeAuthentication } from "../src/sign-check";

const PACKAGE_DIR = resolve(__dirname, "..");
const REPO_ROOT = resolve(PACKAGE_DIR, "..", "..");

const fakes: PkfareFake[] = [];

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const address = probe.address();
  await new Promise<void>((done) => probe.close(() => done()));
  if (address === null || typeof address === "string") {
    throw new Error("no port");
  }
  return address.port;
}

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

/** How many files the manifest lists. */
const listedFiles = (): number =>
  (readJson(join(PACKAGE_DIR, "fixtures", "manifest.json"))["fixtures"] as unknown[]).length;

describe("pnpm stub:pkfare", () => {
  it("[X-058 AC2] listens on 127.0.0.1:4950 by default, on PKFARE_STUB_PORT otherwise, and never in production", () => {
    expect(DEFAULT_PKFARE_STUB_PORT).toBe(4950);
    expect(readFakeCliConfig({})).toEqual({ host: "127.0.0.1", port: 4950 });
    expect(readFakeCliConfig({ PKFARE_STUB_PORT: "4951" })).toEqual({ host: "127.0.0.1", port: 4951 });
    // The Amadeus stub's STUB_PORT stays that stub's, and no variable moves the fake off the loopback.
    expect(readFakeCliConfig({ STUB_PORT: "4901", HOST: "0.0.0.0" })).toEqual({
      host: "127.0.0.1",
      port: 4950,
    });
    expect(() => readFakeCliConfig({ PKFARE_STUB_PORT: "not-a-port" })).toThrow(ConfigError);
    expect(() => readFakeCliConfig({ PKFARE_STUB_PORT: "not-a-port" })).toThrow(/PKFARE_STUB_PORT/);
    expect(() => readFakeCliConfig({ APP_ENV: "production" })).toThrow(/never runs in production/);
    expect(() => readFakeCliConfig({ NODE_ENV: "production" })).toThrow(/never runs in production/);
    // The port of PKFARE_BASE_URL_TEST in the root .env.example, where OBE-159's client looks for the fake.
    expect(readFileSync(join(REPO_ROOT, ".env.example"), "utf8")).toMatch(
      /^PKFARE_BASE_URL_TEST=http:\/\/127\.0\.0\.1:4950$/m,
    );

    const root = readJson(join(REPO_ROOT, "package.json")) as { scripts: Record<string, string> };
    const own = readJson(join(PACKAGE_DIR, "package.json")) as {
      name: string;
      scripts: Record<string, string>;
    };
    expect(root.scripts["stub:pkfare"]).toBe(`pnpm --filter ${own.name} run start`);
    expect(own.scripts["start"]).toMatch(/node dist\/cli\.js$/);
  });

  it("[X-058 AC2] serves through the CLI and prints one line per request, without a header, body, partner id or sign", async () => {
    let output = "";
    const port = await freePort();
    const fake = await startFakeCli({
      env: { PKFARE_STUB_PORT: String(port) },
      stdout: { write: (chunk: string) => (output += chunk) },
    });
    fakes.push(fake);
    expect(fake.url).toBe(`http://127.0.0.1:${port}`);
    const marker = "KUL-MARKER-OF-THE-BODY";
    await fetch(`${fake.url}/json/shoppingV10?trace=${marker}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-marker": marker },
      body: JSON.stringify({ authentication: fakeAuthentication(), search: { origin: marker } }),
    });
    await fetch(`${fake.url}/json/penaltyV4`, {
      method: "POST",
      body: JSON.stringify({ authentication: { partnerId: "not-the-fake", sign: "feedface" } }),
    });
    await vi.waitFor(() => expect(output.split("\n")).toHaveLength(4));
    const [listening, shopping, penalty] = output.split("\n");
    expect(listening).toBe(
      `pkfare-stub: listening on http://127.0.0.1:${port} (${listedFiles()} recorded files; serves Shopping /json/shoppingV10, ` +
        "PrecisePricing /json/precisePricing_V12, Penalty /json/penaltyV4, AncillaryPricing /json/ancillaryPricingV7; " +
        "orders PreciseBooking /json/preciseBooking_V8, OrderPricing /json/orderPricingV6, Ticketing /json/ticketing, " +
        "OrderDetail /json/orderDetail/v14, CancelOrder /json/cancel; " +
        "wallet WalletBalance /json/walletBalance; " +
        "signed with the fake's partner id and key only)",
    );
    expect(shopping).toMatch(
      /^pkfare-stub: POST \/json\/shoppingV10 200 \[Shopping, fixture, success, code 0\] \d+ ms$/,
    );
    expect(penalty).toMatch(
      /^pkfare-stub: POST \/json\/penaltyV4 401 \[Penalty, fake-error, code signature-refused\] \d+ ms$/,
    );
    for (const value of [
      marker,
      fakeAuthentication().partnerId,
      fakeAuthentication().sign,
      "not-the-fake",
      "feedface",
    ]) {
      expect(output).not.toContain(value);
    }
    expect(
      formatRequestLine({
        method: "POST",
        path: "/json/shoppingV10",
        operation: "Shopping",
        outcome: "timeout",
        scenario: undefined,
        errorCode: undefined,
        status: undefined,
        receivedAt: new Date(0),
        durationMs: undefined,
      }),
    ).toBe("pkfare-stub: POST /json/shoppingV10 - [Shopping, timeout]\n");
  });
});

describe("the package (ADR-0022)", () => {
  it("[X-058 AC4] exports the fake from its build and ships the fixtures it reads", () => {
    const own = readJson(join(PACKAGE_DIR, "package.json"));
    expect(own["main"]).toBe("./dist/index.js");
    expect(own["types"]).toBe("./dist/index.d.ts");
    expect(own["exports"]).toEqual({
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./package.json": "./package.json",
    });
    expect(own["files"]).toEqual(expect.arrayContaining(["dist", "fixtures"]) as unknown);
    expect(own["private"]).toBe(true);
  });

  it("[X-058 AC4] no app lists or imports @velexis/pkfare-stub", () => {
    const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
    const apps = ["platform", "ota"].flatMap((group) =>
      readdirSync(join(REPO_ROOT, group), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(REPO_ROOT, group, entry.name))
        .filter((dir) => {
          try {
            return statSync(join(dir, "package.json")).isFile();
          } catch {
            return false;
          }
        }),
    );
    expect(apps.length).toBeGreaterThanOrEqual(7);
    const sourceFile = /\.(?:[cm]?[jt]sx?)$/;
    const skipped = new Set(["node_modules", "dist", ".next", ".turbo", "coverage", "build", "out"]);
    const sources = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (entry.isDirectory()) {
          return skipped.has(entry.name) ? [] : sources(join(dir, entry.name));
        }
        return sourceFile.test(entry.name) ? [join(dir, entry.name)] : [];
      });
    for (const app of apps) {
      const manifest = readJson(join(app, "package.json"));
      for (const field of fields) {
        const deps = (manifest[field] ?? {}) as Record<string, string>;
        expect(Object.keys(deps), `${app} ${field}`).not.toContain("@velexis/pkfare-stub");
      }
      for (const folder of ["src", "test", "app", "lib"]) {
        let files: string[] = [];
        try {
          files = sources(join(app, folder));
        } catch {
          continue;
        }
        for (const file of files) {
          expect(readFileSync(file, "utf8").includes("@velexis/pkfare-stub"), file).toBe(false);
        }
      }
    }
  });
});
