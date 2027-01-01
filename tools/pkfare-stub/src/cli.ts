// cli.js: the PKFare tools as a process: the fake server (X-058, src/fake.ts) and the recorder of fixtures from
// PKFare's sandbox (X-056, src/record.ts).
//
//   pnpm stub:pkfare                          (root; = pnpm --filter @velexis/pkfare-stub run start)
//   PKFARE_STUB_PORT=4951 node dist/cli.js
//   pnpm pkfare:record <operation> --request <file.json> [--scenario <name>]
//                                             (root; = pnpm --filter @velexis/pkfare-stub run record ...)
//   node dist/cli.js record <operation> ...
//
// It loads the development env files first (root and package `.env.local`, both git-ignored), so the recorder's
// sandbox credentials can live there instead of the shell; the fake reads none of them. Without a command it starts the
// fake on 127.0.0.1 only, on PKFARE_STUB_PORT (default 4950, the port of `PKFARE_BASE_URL_TEST` in the `.env.example`
// files), read through @velexis/config. The fake refuses to start when APP_ENV or NODE_ENV is `production`: the VM never
// runs it (ADR-0025 item 7). It prints one line when it listens and one per request (method, path without the query,
// status, operation, outcome, PKFare's or the fake's code, duration): never a header, a body, a partner id or a sign.
// SIGINT or SIGTERM stops it. Exit codes: 0 stopped or written, 1 could not start, refused or failed, 2 usage (an
// unknown command, or a command line the recorder cannot use).
import { resolve } from "node:path";
import { defineConfig, env, loadDevEnvFiles, type EnvSource } from "@velexis/config";
import { createPkfareFake, FAKE_HOST, type FakeRequest, type PkfareFake } from "./fake";
import { ORDER_OPERATIONS, SERVED_OPERATIONS } from "./fixture-set";
import { RECORD_COMMAND, runRecordCli, type PkfareOperation } from "./record";
import { WALLET_OPERATIONS } from "./wallet";

/** The port of `pnpm stub:pkfare`: the one `PKFARE_BASE_URL_TEST` names in the `.env.example` files (OBE-159). */
export const DEFAULT_PKFARE_STUB_PORT = 4950;

/** tools/pkfare-stub (this file is `src/cli.ts` or `dist/cli.js`). */
const PACKAGE_DIR = resolve(__dirname, "..");

const CONFIG_SCHEMA = {
  PKFARE_STUB_PORT: env.port({ default: DEFAULT_PKFARE_STUB_PORT }),
  APP_ENV: env.enum(["development", "test", "production"] as const, { optional: true }),
  NODE_ENV: env.string({ optional: true }),
};

export interface FakeCliConfig {
  readonly host: string;
  readonly port: number;
}

/** Where the CLI writes: `process.stdout`, or a test's buffer. */
export interface TextSink {
  write(chunk: string): unknown;
}

/**
 * The address the fake listens on, from `source` (default: the process environment, through @velexis/config, where an
 * empty value counts as unset). Throws a `ConfigError` naming PKFARE_STUB_PORT when it is not a port, and an error in
 * production.
 */
export function readFakeCliConfig(source?: EnvSource): FakeCliConfig {
  const config = source === undefined ? defineConfig(CONFIG_SCHEMA) : defineConfig(CONFIG_SCHEMA, source);
  if (config.APP_ENV === "production" || config.NODE_ENV === "production") {
    throw new Error("the PKFare fake never runs in production (ADR-0025 item 7)");
  }
  return { host: FAKE_HOST, port: config.PKFARE_STUB_PORT };
}

/** The log line of one request: no header, query string, body, partner id or sign. */
export function formatRequestLine(request: FakeRequest): string {
  const status = request.status === undefined ? "-" : String(request.status);
  const parts = [
    request.operation,
    request.outcome,
    request.scenario,
    request.errorCode === undefined ? undefined : `code ${request.errorCode}`,
  ].filter((part): part is string => part !== undefined);
  const detail = parts.length === 0 ? "" : ` [${parts.join(", ")}]`;
  const duration = request.durationMs === undefined ? "" : ` ${request.durationMs} ms`;
  return `pkfare-stub: ${request.method} ${request.path} ${status}${detail}${duration}\n`;
}

/** Starts the fake as `pnpm stub:pkfare` does and returns it; the caller stops it with `close()`. */
export async function startFakeCli(
  io: { readonly env?: EnvSource | undefined; readonly stdout?: TextSink | undefined } = {},
): Promise<PkfareFake> {
  const stdout = io.stdout ?? process.stdout;
  const { port } = readFakeCliConfig(io.env);
  const fake = await createPkfareFake({
    port,
    onResponse: (request) => stdout.write(formatRequestLine(request)),
  });
  const pathsOf = (operations: readonly PkfareOperation[]): string =>
    operations
      .flatMap((operation) => {
        const path = fake.fixtures.fixturesOf(operation)[0]?.path;
        return path === undefined ? [] : [`${operation} ${path}`];
      })
      .join(", ");
  const orders = pathsOf(ORDER_OPERATIONS);
  const wallet = pathsOf(WALLET_OPERATIONS);
  stdout.write(
    `pkfare-stub: listening on ${fake.url} (${fake.fixtures.fixtures.length} recorded files; serves ` +
      `${pathsOf(SERVED_OPERATIONS)}` +
      (orders === "" ? "" : `; orders ${orders}`) +
      (wallet === "" ? "" : `; wallet ${wallet}`) +
      `; signed with the fake's partner id and key only)\n`,
  );
  return fake;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function record(args: readonly string[]): void {
  runRecordCli(args).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`pkfare-stub record: ${error instanceof Error ? error.name : typeof error}\n`);
      process.exitCode = 1;
    },
  );
}

function serve(): void {
  // The signal handlers come first, so a SIGINT during start-up still stops the fake once it listens.
  let stopRequested = false;
  let running: PkfareFake | undefined;
  const close = (fake: PkfareFake): void => {
    fake.close().then(
      () => {
        process.exitCode = 0;
      },
      (error: unknown) => {
        process.stderr.write(`pkfare-stub: ${describeError(error)}\n`);
        process.exitCode = 1;
      },
    );
  };
  const stop = (): void => {
    stopRequested = true;
    if (running !== undefined) {
      close(running);
    }
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  startFakeCli().then(
    (fake) => {
      running = fake;
      if (stopRequested) {
        close(fake);
      }
    },
    (error: unknown) => {
      process.stderr.write(`pkfare-stub: ${describeError(error)}\n`);
      process.exitCode = 1;
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    },
  );
}

function main(): void {
  loadDevEnvFiles({ appDir: PACKAGE_DIR });
  const [command, ...args] = process.argv.slice(2);
  if (command === RECORD_COMMAND) {
    record(args);
    return;
  }
  if (command !== undefined) {
    // The command is not echoed: whatever was typed there must not reach the terminal log.
    process.stderr.write(
      `pkfare-stub: unknown command; run it without arguments (the fake, pnpm stub:pkfare), or with ` +
        `${RECORD_COMMAND} (pnpm pkfare:record)\n`,
    );
    process.exitCode = 2;
    return;
  }
  serve();
}

if (require.main === module) {
  main();
}
