// `dev:seed` of dist/cli.js (PBE-034; README §5 and §6, platform/docs/flows/amadeus-connection.md §A item 4): refused
// with exit 1 and nothing written when APP_ENV=production; otherwise it creates, once, the platform admin
// `admin@example.com` with MFA (printing its password and `otpauth://` URI once), the Velexis test Amadeus account at
// AMADEUS_BASE_URL_TEST (the stub), verified, and 40 test offices, DEV1A0001 to DEV1A0040 (twenty until the lead's
// decision (5m) of 2026-11-05, PAD-015; ten until decision (2f) of 2026-10-30, FIX-W34-SHARED). A second run creates
// no duplicates, adds no office, prints no secret and writes no audit row. When the stub is not running the account
// stays `pending_verification` and the command exits 1; once the stub runs, the next run verifies it. A test account
// that an admin disabled or configured is left as it is, and a pool that holds the twenty offices of the earlier size
// gets only the new ids.
//
// The command runs in-process through `runCli` (the dispatcher of dist/cli.js) with the configuration of this file's
// database clone and Redis database and the API's key folder (`CliOptions.env`), in its own application context (the
// real Clock), as `node dist/cli.js dev:seed` runs it: `pnpm test:int` runs before the build, so the compiled file is
// not used here. The Amadeus stub runs in this process (`@velexis/testing/amadeus`). The API (createTestApp, a
// FakeClock at the real time) checks that the printed password and TOTP URI sign in to the platform admin. Every
// command runs in a setup hook with an explicit bound; the tests then check what happened.
import { createServer } from "node:net";
import { INVALIDATION_CHANNEL, type InvalidationEvent } from "@velexis/api-types/jobs";
import { createPool } from "@velexis/db";
import { createLogger } from "@velexis/logger";
import {
  createTestDatabase,
  expectResponseToMatch,
  FakeClock,
  responseChecker,
  type TestDatabase,
} from "@velexis/testing";
import { startAmadeusStub, TOKEN_OPERATION, type AmadeusStub } from "@velexis/testing/amadeus";
import { Redis } from "ioredis";
import type { Response } from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountSecretPlace, totpCode } from "../../../src/accounts/mfa.service";
import { defaultOperator } from "../../../src/admin/admin-cli.commands";
import { EXIT_FAILED, EXIT_OK, runCli } from "../../../src/cli";
import { EnvelopeService } from "../../../src/common/crypto.provider";
import { PLATFORM_POOL, type PlatformPool } from "../../../src/common/database";
import {
  DEV_SEED_ADMIN_EMAIL,
  DEV_SEED_AMADEUS_CLIENT_ID,
  DEV_SEED_OFFICE_IDS,
} from "../../../src/dev/dev-seed.command";
import { clientSecretPlace } from "../../../src/supplier-connections/verification.processor";
import {
  insertAccount,
  insertAmadeusAccount,
  insertAmadeusOffice,
  type PlatformRow,
  type Queryable,
} from "../../builders/platform-rows";
import {
  createTestApp,
  LogSink,
  TEST_BFF_KEY,
  TEST_STOREFRONT_BASE_DOMAIN,
  type TestApp,
} from "../../support/app";
import { TEST_MAIL_ENV } from "../../support/master-key";

/**
 * Starting the API on a database clone, the stub and parsing the platform document take a few seconds; the bound
 * allows for the parallel load of `pnpm test:int` on a 4-CPU CI runner.
 */
const SETUP_TIMEOUT_MS = 60_000;
/** A group's setup: a few CLI runs (an application context and an Argon2id hash each) and a sign-in. */
const GROUP_SETUP_TIMEOUT_MS = 120_000;
/** How long a test waits for the invalidation event of a commit. */
const WAIT_MS = 10_000;

let t: TestApp;
let pool: PlatformPool;
let envelope: EnvelopeService;
let stub: AmadeusStub;
let subscriber: Redis;
/** The configuration of the CLI runs: this file's clone and Redis database, the API's key files, the stub. */
let cliEnv: Record<string, string>;
/** The `amadeus_account` invalidations received. */
const invalidated: InvalidationEvent[] = [];

/** What a CLI run wrote and answered. */
interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `node dist/cli.js <argv>` in-process with `env` (default: this file's configuration). */
async function cli(argv: readonly string[], env: Record<string, string> = cliEnv): Promise<CliRun> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    env,
  });
  return { code, stdout, stderr };
}

/** The rows dev:seed may write, counted per table. */
interface Counts {
  readonly accounts: number;
  readonly amadeusAccounts: number;
  readonly amadeusOffices: number;
  readonly auditRows: number;
}

async function counts(db: Queryable = pool): Promise<Counts> {
  const { rows } = await db.query(
    "SELECT (SELECT count(*)::int FROM platform.accounts) AS accounts, " +
      "(SELECT count(*)::int FROM platform.amadeus_accounts) AS amadeus_accounts, " +
      "(SELECT count(*)::int FROM platform.amadeus_offices) AS amadeus_offices, " +
      "(SELECT count(*)::int FROM platform.platform_audit_log) AS audit_rows",
  );
  const row = rows[0] as Record<string, number>;
  return {
    accounts: row["accounts"] ?? -1,
    amadeusAccounts: row["amadeus_accounts"] ?? -1,
    amadeusOffices: row["amadeus_offices"] ?? -1,
    auditRows: row["audit_rows"] ?? -1,
  };
}

async function adminAccount(db: Queryable = pool): Promise<PlatformRow<"accounts"> | undefined> {
  const { rows } = await db.query("SELECT * FROM platform.accounts WHERE lower(email) = $1", [
    DEV_SEED_ADMIN_EMAIL,
  ]);
  return rows[0] as PlatformRow<"accounts"> | undefined;
}

async function testAmadeusAccount(
  db: Queryable = pool,
): Promise<PlatformRow<"amadeus_accounts"> | undefined> {
  const { rows } = await db.query("SELECT * FROM platform.amadeus_accounts WHERE environment = 'test'");
  return rows[0] as PlatformRow<"amadeus_accounts"> | undefined;
}

async function offices(db: Queryable = pool): Promise<Array<PlatformRow<"amadeus_offices">>> {
  const { rows } = await db.query("SELECT * FROM platform.amadeus_offices ORDER BY office_id");
  return rows as Array<PlatformRow<"amadeus_offices">>;
}

/** A supply source with its supply ids (X-075), or `undefined`. */
interface SourceWithIds {
  readonly source: Record<string, unknown>;
  readonly ids: readonly { supply_id: string; current: boolean }[];
}

async function sourceWithIds(
  id: string | null | undefined,
  db: Queryable = pool,
): Promise<SourceWithIds | undefined> {
  const { rows } = await db.query(
    "SELECT id, supplier_id, environment, credential_source, tenant_id, sales_stop, version " +
      "FROM platform.supply_sources WHERE id = $1",
    [id ?? ""],
  );
  const source = rows[0] as Record<string, unknown> | undefined;
  if (source === undefined) {
    return undefined;
  }
  const ids = await db.query(
    "SELECT supply_id, retired_at IS NULL AS current FROM platform.supply_source_ids WHERE supply_source_id = $1",
    [id],
  );
  return { source, ids: ids.rows as Array<{ supply_id: string; current: boolean }> };
}

/** The sources and supply ids of the registry, counted. */
async function sourceCounts(db: Queryable = pool): Promise<{ sources: number; ids: number }> {
  const { rows } = await db.query(
    "SELECT (SELECT count(*)::int FROM platform.supply_sources) AS sources, " +
      "(SELECT count(*)::int FROM platform.supply_source_ids) AS ids",
  );
  return rows[0] as { sources: number; ids: number };
}

/** What the test account's source must be: a `velexis` source of `amadeus` in `test`, with one current supply id. */
function expectVelexisTestSource(found: SourceWithIds | undefined, id: string | null | undefined): void {
  expect(id).toMatch(/^ssr_[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(found?.source).toEqual({
    id,
    supplier_id: "amadeus",
    environment: "test",
    credential_source: "velexis",
    tenant_id: null,
    sales_stop: null,
    version: 1,
  });
  expect(found?.ids).toEqual([
    { supply_id: expect.stringMatching(/^sup_[0-9A-HJKMNP-TV-Z]{16}$/) as unknown, current: true },
  ]);
}

async function auditRows(db: Queryable = pool): Promise<Array<Record<string, unknown>>> {
  const { rows } = await db.query(
    "SELECT actor_type, actor_account_id, actor_label, action, target_type, target_id, details " +
      "FROM platform.platform_audit_log ORDER BY id",
  );
  return rows as Array<Record<string, unknown>>;
}

/** The token requests the stub received. */
const tokenRequests = (of: AmadeusStub = stub): number =>
  of.requests().filter((request) => request.operation === TOKEN_OPERATION).length;

/** The password and TOTP set-up URI a run printed, if any. */
function printedSecrets(run: CliRun): { password?: string; otpauthUrl?: string } {
  const password = /^ {2}Password: +(\S+)$/m.exec(run.stdout)?.[1];
  const otpauthUrl = /^ {2}TOTP set-up URI: +(otpauth:\/\/\S+)$/m.exec(run.stdout)?.[1];
  return {
    ...(password === undefined ? {} : { password }),
    ...(otpauthUrl === undefined ? {} : { otpauthUrl }),
  };
}

/** A TCP port of 127.0.0.1 that nothing listens on (now). */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const address = server.address();
  await new Promise<void>((closed) => server.close(() => closed()));
  if (address === null || typeof address === "string") {
    throw new Error("no TCP address");
  }
  return address.port;
}

/** `<status>` of a success, or `<status> <code>` of an error answer. */
function outcomeOf(res: Response): string {
  return res.status < 300
    ? String(res.status)
    : `${res.status} ${(res.body as { error: { code: string } }).error.code}`;
}

beforeAll(async () => {
  // The CLI runs on the real Clock; the API's FakeClock starts at the real time, so the TOTP codes agree.
  t = await createTestApp({ clock: new FakeClock(new Date()) });
  pool = t.app.get<PlatformPool>(PLATFORM_POOL);
  envelope = t.app.get(EnvelopeService);
  stub = await startAmadeusStub();
  cliEnv = {
    APP_ENV: "test",
    LOG_LEVEL: "info",
    DATABASE_URL: t.db.urlFor("platform"),
    REDIS_URL: t.redis.url,
    PLATFORM_BFF_KEY: TEST_BFF_KEY,
    JWT_PRIVATE_KEY_FILE: t.config.JWT_PRIVATE_KEY_FILE,
    MASTER_KEY_DIR: t.config.MASTER_KEY_DIR,
    MASTER_KEY_CURRENT: t.config.MASTER_KEY_CURRENT,
    API_KEY_PEPPER_FILE: t.config.API_KEY_PEPPER_FILE,
    ...TEST_MAIL_ENV,
    STOREFRONT_BASE_DOMAIN: TEST_STOREFRONT_BASE_DOMAIN,
    AMADEUS_BASE_URL_TEST: stub.url,
  };
  // Redis pub/sub is not scoped to a database index: other test files may publish on `vx:invalidate` at the same
  // time, so only `amadeus_account` events are kept, and the tests look for this file's account.
  subscriber = new Redis(t.redis.url, { lazyConnect: true, connectionName: "platform-dev-seed-test" });
  subscriber.on("message", (channel: string, message: string) => {
    const event = JSON.parse(message) as InvalidationEvent;
    if (channel === INVALIDATION_CHANNEL && event.type === "amadeus_account") {
      invalidated.push(event);
    }
  });
  await subscriber.connect();
  await subscriber.subscribe(INVALIDATION_CHANNEL);
  // Compiles the platform document's response schemas here, not in the first test that checks an answer.
  responseChecker("platform");
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await subscriber?.quit();
  await stub?.stop();
  await t?.close();
}, SETUP_TIMEOUT_MS);

describe("dev:seed", () => {
  let empty: Counts;
  let production: CliRun;
  let afterProduction: Counts;
  let tokensAfterProduction: number;
  let first: CliRun;
  let afterFirst: Counts;
  let tokensAfterFirst: number;
  let auditAfterFirst: Array<Record<string, unknown>>;
  let invalidatedAfterFirst: boolean;
  let second: CliRun;
  let afterSecond: Counts;
  let tokensAfterSecond: number;
  let adminSignIn: Response;
  let adminVerify: Response;

  beforeAll(async () => {
    empty = await counts();
    production = await cli(["dev:seed"], { ...cliEnv, APP_ENV: "production" });
    afterProduction = await counts();
    tokensAfterProduction = tokenRequests();

    first = await cli(["dev:seed"]);
    afterFirst = await counts();
    tokensAfterFirst = tokenRequests();
    auditAfterFirst = await auditRows();
    // The `amadeus_account` invalidation of the first run's commit, waited for here (bounded by WAIT_MS).
    const seeded = (await testAmadeusAccount())?.id;
    const seen = (): boolean =>
      invalidated.some((event) => event.type === "amadeus_account" && event.id === seeded);
    const deadline = Date.now() + WAIT_MS;
    while (!seen() && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 20));
    }
    invalidatedAfterFirst = seen();

    second = await cli(["dev:seed"]);
    afterSecond = await counts();
    tokensAfterSecond = tokenRequests();

    // The new admin signs in to the platform admin with what the first run printed.
    const { password = "", otpauthUrl = "" } = printedSecrets(first);
    const secret = new URL(otpauthUrl || "otpauth://totp/none").searchParams.get("secret") ?? "";
    const ip = "203.0.113.190";
    adminSignIn = await t.http
      .post("/v1/admin/auth/sign-in")
      .set(t.bffHeaders(ip))
      .send({ email: DEV_SEED_ADMIN_EMAIL, password });
    adminVerify = await t.http
      .post("/v1/admin/auth/mfa/verify")
      .set(t.bffHeaders(ip))
      .send({
        mfaChallengeToken: (adminSignIn.body as { mfaChallengeToken?: string }).mfaChallengeToken ?? "",
        code: totpCode(secret, t.clock.now()),
      });
  }, GROUP_SETUP_TIMEOUT_MS);

  it("[PBE-034 AC2] exits 1 without writing anything when APP_ENV=production", () => {
    expect(production.code).toBe(EXIT_FAILED);
    expect(production.stderr).toBe(
      "dev:seed creates development data and refuses APP_ENV=production; nothing was written.\n",
    );
    expect(production.stdout).toBe("");
    expect(afterProduction).toEqual(empty);
    expect(tokensAfterProduction).toBe(0);
  });

  it("[PBE-034 AC2] creates the platform admin with MFA and prints its otpauth:// URI and password once", async () => {
    expect(first.code, first.stderr).toBe(EXIT_OK);
    expect(first.stderr).toBe("");
    const printed = printedSecrets(first);
    expect(printed.otpauthUrl).toMatch(/^otpauth:\/\/totp\/Velexis:admin%40example\.com\?secret=[A-Z2-7]+&/);
    expect(printed.password).toMatch(/^[A-Za-z0-9_-]{24}$/);
    // The admin's password meets the rule of every portal account: 12+ characters, a letter and a digit
    // (FIX-W47-PLATFORM AC2, FIX-W48-PLATFORM AC1).
    expect(printed.password).toMatch(/[A-Za-z]/);
    expect(printed.password).toMatch(/[0-9]/);

    const admin = await adminAccount();
    expect(admin).toMatchObject({
      email: DEV_SEED_ADMIN_EMAIL,
      status: "active",
      is_platform_admin: true,
      mfa_enabled: true,
      deleted_at: null,
    });
    expect(admin?.email_verified_at).toBeInstanceOf(Date);
    expect(admin?.mfa_enabled_at).toBeInstanceOf(Date);
    expect(admin?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    // The TOTP secret is stored only as the envelope MfaService reads.
    const secret = new URL(printed.otpauthUrl ?? "").searchParams.get("secret");
    const stored = await envelope.decrypt(
      Buffer.from(admin?.mfa_secret_ciphertext ?? Buffer.alloc(0)),
      accountSecretPlace(admin?.id ?? ""),
    );
    expect(stored.toString("utf8")).toBe(secret);
    expect(Buffer.from(admin?.mfa_secret_ciphertext ?? Buffer.alloc(0)).toString("latin1")).not.toContain(
      secret ?? "",
    );
  });

  it("[PBE-034 AC2] creates the Velexis test Amadeus account at AMADEUS_BASE_URL_TEST, verified at the stub", async () => {
    const account = await testAmadeusAccount();
    expect(account).toMatchObject({
      environment: "test",
      base_url: stub.url,
      client_id: DEV_SEED_AMADEUS_CLIENT_ID,
      status: "active",
      last_error: null,
      created_by_account_id: (await adminAccount())?.id,
    });
    expect(account?.last_verified_at).toBeInstanceOf(Date);
    expect(tokensAfterFirst).toBe(1);
    expect(first.stdout).toContain(
      `Velexis test Amadeus account (${account?.id ?? ""}) at ${stub.url}: created, verified, active.`,
    );
    // The change of status reaches the OTA backend's caches, as the verification job's does.
    expect(invalidatedAfterFirst, "the amadeus_account invalidation of the account").toBe(true);
  });

  it("[X-075 AC1] [X-075 AC4] writes the test account with its velexis source of amadeus and first supply id, which a later run keeps", async () => {
    const account = await testAmadeusAccount();
    const source = await sourceWithIds(account?.supply_source_id);
    expectVelexisTestSource(source, account?.supply_source_id);
    // Written in the transaction that inserted the account (step 4 of X-075, as PBE-080's insertVelexisAmadeusAccount
    // writes a new account), the one of its audit row `amadeus_account.created`: the source and its supply id carry
    // that transaction's id, which a later repair of a missing source would not.
    const { rows: written } = await pool.query<{
      source_tx: string;
      supply_id_tx: string;
      created_tx: string;
    }>(
      "SELECT s.xmin::text AS source_tx, i.xmin::text AS supply_id_tx, l.xmin::text AS created_tx " +
        "FROM platform.supply_sources AS s JOIN platform.supply_source_ids AS i ON i.supply_source_id = s.id " +
        "JOIN platform.platform_audit_log AS l ON l.action = 'amadeus_account.created' AND l.target_id = $2 " +
        "WHERE s.id = $1",
      [account?.supply_source_id, account?.id],
    );
    expect(written).toHaveLength(1);
    expect(written[0]?.source_tx).toBe(written[0]?.created_tx);
    expect(written[0]?.supply_id_tx).toBe(written[0]?.created_tx);
    // The source is the only one of this clone (the account's), and a later run writes none.
    const before = await sourceCounts();
    expect(before).toEqual({ sources: 1, ids: 1 });
    const again = await cli(["dev:seed"]);
    expect(again.code, again.stderr).toBe(EXIT_OK);
    expect(await sourceCounts()).toEqual(before);
    expect((await testAmadeusAccount())?.supply_source_id).toBe(account?.supply_source_id);
    expect(await sourceWithIds(account?.supply_source_id)).toEqual(source);
  });

  it("[PBE-034 AC2] [PAD-015] adds the 40 test offices DEV1A0001 to DEV1A0040 to the test account's pool", async () => {
    const account = await testAmadeusAccount();
    const pool40 = await offices();
    const expected = Array.from({ length: 40 }, (_, index) => `DEV1A${String(index + 1).padStart(4, "0")}`);
    expect(DEV_SEED_OFFICE_IDS).toEqual(expected);
    expect(pool40.map((office) => office.office_id)).toEqual(expected);
    expect(new Set(pool40.map((office) => office.amadeus_account_id))).toEqual(new Set([account?.id]));
    expect(
      pool40.every((office) => office.status === "available" && office.assigned_tenant_id === null),
    ).toBe(true);
    expect(first.stdout).toContain("Test offices DEV1A0001 to DEV1A0040: 40 added, 0 in the pool already.");
  });

  it("[PBE-034 AC2] writes one audit row per change, as the system with the operator", async () => {
    const label = `cli dev:seed by ${defaultOperator()}`;
    const admin = await adminAccount();
    const account = await testAmadeusAccount();
    expect(auditAfterFirst.map((row) => [row["action"], row["target_type"], row["target_id"]])).toEqual([
      ["admin.granted", "account", admin?.id],
      ["amadeus_account.created", "amadeus_account", account?.id],
      ["amadeus_account.verified", "amadeus_account", account?.id],
      ["amadeus_office.added", "amadeus_account", account?.id],
    ]);
    for (const row of auditAfterFirst) {
      expect(row).toMatchObject({ actor_type: "system", actor_account_id: null, actor_label: label });
    }
  });

  it("[PBE-034 AC2] running dev:seed twice creates no duplicates, prints no secret and writes no audit row", () => {
    expect(second.code, second.stderr).toBe(EXIT_OK);
    expect(second.stderr).toBe("");
    expect(afterFirst).toEqual({
      accounts: empty.accounts + 1,
      amadeusAccounts: empty.amadeusAccounts + 1,
      amadeusOffices: empty.amadeusOffices + DEV_SEED_OFFICE_IDS.length,
      auditRows: empty.auditRows + 4,
    });
    expect(afterSecond).toEqual(afterFirst);
    // An active account is not verified again.
    expect(tokensAfterSecond).toBe(tokensAfterFirst);
    expect(printedSecrets(second)).toEqual({});
    expect(second.stdout).not.toContain("otpauth://");
    expect(second.stdout).not.toContain(printedSecrets(first).password ?? "no password printed");
    expect(second.stdout).toContain(`Platform admin ${DEV_SEED_ADMIN_EMAIL} (`);
    expect(second.stdout).toContain("exists already; nothing changed");
    expect(second.stdout).toContain("Test offices DEV1A0001 to DEV1A0040: 0 added, 40 in the pool already.");
  });

  it("[PBE-034] the new admin signs in to the platform admin with the printed password and a code of the URI", async () => {
    expectResponseToMatch("adminSignIn", adminSignIn, { document: "platform" });
    expect(outcomeOf(adminSignIn)).toBe("200");
    expectResponseToMatch("adminVerifyMfa", adminVerify, { document: "platform" });
    expect(outcomeOf(adminVerify)).toBe("200");
    expect((adminVerify.body as { admin: { id: string } }).admin.id).toBe((await adminAccount())?.id);
  });

  it("[PBE-034] never prints the client secret, and keeps every secret out of the audit rows and the logs", async () => {
    const account = await testAmadeusAccount();
    const clientSecret = (
      await envelope.decrypt(
        Buffer.from(account?.client_secret_ciphertext ?? Buffer.alloc(0)),
        clientSecretPlace(account?.id ?? ""),
      )
    ).toString("utf8");
    const { password = "", otpauthUrl = "" } = printedSecrets(first);
    const totpSecret = new URL(otpauthUrl).searchParams.get("secret") ?? "";
    expect(clientSecret.length).toBeGreaterThanOrEqual(20);
    const everywhere = [
      first.stdout,
      first.stderr,
      second.stdout,
      second.stderr,
      JSON.stringify(await auditRows()),
      JSON.stringify(t.logs.lines),
    ].join("\n");
    expect(everywhere).not.toContain(clientSecret);
    const notPrinted = [first.stderr, second.stdout, second.stderr, JSON.stringify(await auditRows())].join(
      "\n",
    );
    expect(notPrinted).not.toContain(password);
    expect(notPrinted).not.toContain(totpSecret);
  });
});

describe("dev:seed while the Amadeus stub is not running", () => {
  let other: TestDatabase;
  let otherPool: PlatformPool;
  let lateStub: AmadeusStub | undefined;
  let baseUrl: string;
  let down: CliRun;
  let accountWhileDown: PlatformRow<"amadeus_accounts"> | undefined;
  let officesWhileDown: number;
  let up: CliRun;
  let accountWhenUp: PlatformRow<"amadeus_accounts"> | undefined;
  let afterDown: Counts;
  let afterUp: Counts;
  let tokensWhenUp: number;
  let disabledRun: CliRun;
  let accountWhenDisabled: PlatformRow<"amadeus_accounts"> | undefined;
  let afterDisabled: Counts;
  let tokensWhenDisabled: number;

  beforeAll(async () => {
    // A clone of its own: the account of this group points at a port where nothing listens yet.
    other = await createTestDatabase();
    otherPool = createPool(other.urlFor("platform"), {
      applicationName: "platform-dev-seed-test",
      logger: createLogger({ app: "platform-test", env: "test", destination: new LogSink() }),
      max: 2,
    });
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const env = { ...cliEnv, DATABASE_URL: other.urlFor("platform"), AMADEUS_BASE_URL_TEST: baseUrl };

    down = await cli(["dev:seed"], env);
    accountWhileDown = await testAmadeusAccount(otherPool);
    officesWhileDown = (await offices(otherPool)).length;
    afterDown = await counts(otherPool);

    lateStub = await startAmadeusStub({ port });
    up = await cli(["dev:seed"], env);
    accountWhenUp = await testAmadeusAccount(otherPool);
    afterUp = await counts(otherPool);
    tokensWhenUp = tokenRequests(lateStub);

    // An admin disables the seed's account (as adminUpdateAmadeusAccount would); the next run leaves it so.
    await otherPool.query("UPDATE platform.amadeus_accounts SET status = 'disabled' WHERE id = $1", [
      accountWhenUp?.id ?? "",
    ]);
    disabledRun = await cli(["dev:seed"], env);
    accountWhenDisabled = await testAmadeusAccount(otherPool);
    afterDisabled = await counts(otherPool);
    tokensWhenDisabled = tokenRequests(lateStub);
  }, GROUP_SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await lateStub?.stop();
    await otherPool?.end();
    await other?.drop();
  }, SETUP_TIMEOUT_MS);

  it("[PBE-034] leaves the account pending_verification, says to start the stub and exits 1", () => {
    expect(down.code).toBe(EXIT_FAILED);
    expect(down.stderr).toBe(
      `The test Amadeus account is pending_verification (${accountWhileDown?.last_error ?? ""}): start the ` +
        `Amadeus stub (pnpm stub:amadeus) at ${baseUrl} and run dev:seed again.\n`,
    );
    expect(accountWhileDown).toMatchObject({ status: "pending_verification", last_verified_at: null });
    expect(accountWhileDown?.last_error).toMatch(/^network error \(ECONNREFUSED\)$/);
    // The admin and the offices are in place already; the admin's secrets are shown on this run.
    expect(down.stdout).toContain("TOTP set-up URI:  otpauth://");
    expect(officesWhileDown).toBe(DEV_SEED_OFFICE_IDS.length);
  });

  it("[PBE-034] verifies the account on the next run once the stub runs, without duplicates", () => {
    expect(up.code, up.stderr).toBe(EXIT_OK);
    expect(accountWhenUp).toMatchObject({ id: accountWhileDown?.id, status: "active", last_error: null });
    expect(accountWhenUp?.last_verified_at).toBeInstanceOf(Date);
    expect(tokensWhenUp).toBe(1);
    expect(up.stdout).not.toContain("otpauth://");
    // Only the verification's audit row is new.
    expect(afterUp).toEqual({ ...afterDown, auditRows: afterDown.auditRows + 1 });
  });

  it("[PBE-034] leaves an account an admin disabled as it is, sends no token request and exits 1", () => {
    expect(disabledRun.code).toBe(EXIT_FAILED);
    expect(disabledRun.stderr).toBe(
      "The test Amadeus account is disabled: dev:seed leaves a disabled account alone; verify it in the platform " +
        "admin (Amadeus) to make it active again.\n",
    );
    expect(accountWhenDisabled).toMatchObject({ id: accountWhenUp?.id, status: "disabled" });
    expect(tokensWhenDisabled).toBe(1);
    expect(afterDisabled).toEqual(afterUp);
  });
});

/** The twenty office ids of the pool's earlier size (DEV1A0001 to DEV1A0020, lead decision (2f) of 2026-10-30). */
const EARLIER_POOL = DEV_SEED_OFFICE_IDS.slice(0, 20);

/** An office of the earlier pool that an admin retired: dev:seed skips an id the pool holds, whatever its status. */
const RETIRED_OFFICE = "DEV1A0007";

describe("dev:seed with an admin@example.com account and a test Amadeus account that it did not create", () => {
  let third: TestDatabase;
  let thirdPool: PlatformPool;
  let portalAccount: PlatformRow<"accounts">;
  let configured: PlatformRow<"amadeus_accounts">;
  let run: CliRun;
  let portalAccountAfter: PlatformRow<"accounts"> | undefined;
  let accountAfter: PlatformRow<"amadeus_accounts"> | undefined;
  let officesAfter: Array<PlatformRow<"amadeus_offices">>;
  let actionsAfter: unknown[];
  let tokensBefore: number;
  let tokensAfter: number;

  beforeAll(async () => {
    // A clone of its own: someone signed up as admin@example.com in the portal (no platform admin, no MFA), and an
    // admin created the test account (another client id), whose verification is open, with the twenty offices of the
    // pool's earlier size in it, one of them retired since (PAD-015: the pool grew from twenty to forty).
    third = await createTestDatabase();
    thirdPool = createPool(third.urlFor("platform"), {
      applicationName: "platform-dev-seed-test",
      logger: createLogger({ app: "platform-test", env: "test", destination: new LogSink() }),
      max: 2,
    });
    portalAccount = await insertAccount(thirdPool, { email: DEV_SEED_ADMIN_EMAIL });
    configured = await insertAmadeusAccount(thirdPool, {
      base_url: stub.url,
      client_id: "admin-configured-client",
      status: "pending_verification",
    });
    for (const officeId of EARLIER_POOL) {
      await insertAmadeusOffice(thirdPool, configured, {
        office_id: officeId,
        status: officeId === RETIRED_OFFICE ? "retired" : "available",
      });
    }
    tokensBefore = tokenRequests();
    run = await cli(["dev:seed"], { ...cliEnv, DATABASE_URL: third.urlFor("platform") });
    tokensAfter = tokenRequests();
    portalAccountAfter = await adminAccount(thirdPool);
    accountAfter = await testAmadeusAccount(thirdPool);
    officesAfter = await offices(thirdPool);
    const { rows } = await thirdPool.query<{ action: string }>(
      "SELECT action FROM platform.platform_audit_log ORDER BY id",
    );
    actionsAfter = rows.map((row) => row.action);
  }, GROUP_SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await thirdPool?.end();
    await third?.drop();
  }, SETUP_TIMEOUT_MS);

  it("[PBE-034] changes neither account, adds the offices to the test account's pool and says what is missing", () => {
    expect(run.code).toBe(EXIT_FAILED);
    expect(run.stderr).toBe(
      "The account admin@example.com is not an active platform admin with MFA, and dev:seed never changes an " +
        "existing account: turn MFA on in the portal, then run admin:grant for it.\n" +
        "The test Amadeus account is pending_verification and was not created by dev:seed: verify it in the " +
        "platform admin (Amadeus).\n",
    );
    expect(printedSecrets(run)).toEqual({});
    expect(portalAccountAfter).toEqual(portalAccount);
    expect(accountAfter).toEqual(configured);
    expect(tokensAfter).toBe(tokensBefore);
    expect(
      officesAfter.map((office) => [office.office_id, office.amadeus_account_id, office.status]),
    ).toEqual(
      DEV_SEED_OFFICE_IDS.map((officeId) => [
        officeId,
        configured.id,
        officeId === RETIRED_OFFICE ? "retired" : "available",
      ]),
    );
    expect(actionsAfter).toEqual(["amadeus_office.added"]);
  });

  it("[PBE-034] [PAD-015] adds only the twenty new ids to a pool of the earlier size, whatever its offices' status", () => {
    expect(EARLIER_POOL).toHaveLength(20);
    expect(run.stdout).toContain("Test offices DEV1A0001 to DEV1A0040: 20 added, 20 in the pool already.");
    expect(officesAfter).toHaveLength(DEV_SEED_OFFICE_IDS.length);
    expect(officesAfter.find((office) => office.office_id === RETIRED_OFFICE)?.status).toBe("retired");
  });
});

describe("dev:seed with its own test Amadeus account written before the account's source (X-075)", () => {
  let fourth: TestDatabase;
  let fourthPool: PlatformPool;
  let unsourced: PlatformRow<"amadeus_accounts">;
  let first: CliRun;
  let afterFirst: PlatformRow<"amadeus_accounts"> | undefined;
  let countsAfterFirst: Counts;
  let sourcesAfterFirst: { sources: number; ids: number };
  let auditAfterFirst: Array<Record<string, unknown>>;
  let second: CliRun;
  let afterSecond: PlatformRow<"amadeus_accounts"> | undefined;
  let countsAfterSecond: Counts;
  let sourcesAfterSecond: { sources: number; ids: number };

  beforeAll(async () => {
    // A clone of its own holding the seed's account as this command wrote it before X-075: its own client id, active,
    // without a supply source.
    fourth = await createTestDatabase();
    fourthPool = createPool(fourth.urlFor("platform"), {
      applicationName: "platform-dev-seed-test",
      logger: createLogger({ app: "platform-test", env: "test", destination: new LogSink() }),
      max: 2,
    });
    unsourced = await insertAmadeusAccount(fourthPool, {
      base_url: stub.url,
      client_id: DEV_SEED_AMADEUS_CLIENT_ID,
      status: "active",
      supply_source_id: null,
    });
    const env = { ...cliEnv, DATABASE_URL: fourth.urlFor("platform") };
    first = await cli(["dev:seed"], env);
    afterFirst = await testAmadeusAccount(fourthPool);
    countsAfterFirst = await counts(fourthPool);
    sourcesAfterFirst = await sourceCounts(fourthPool);
    auditAfterFirst = await auditRows(fourthPool);
    second = await cli(["dev:seed"], env);
    afterSecond = await testAmadeusAccount(fourthPool);
    countsAfterSecond = await counts(fourthPool);
    sourcesAfterSecond = await sourceCounts(fourthPool);
  }, GROUP_SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await fourthPool?.end();
    await fourth?.drop();
  }, SETUP_TIMEOUT_MS);

  it("[X-075 AC1] gives its own account the missing source and first supply id, and changes nothing else of it", async () => {
    expect(first.code, first.stderr).toBe(EXIT_OK);
    expect(unsourced.supply_source_id).toBeNull();
    expectVelexisTestSource(
      await sourceWithIds(afterFirst?.supply_source_id, fourthPool),
      afterFirst?.supply_source_id,
    );
    expect(afterFirst).toEqual({ ...unsourced, supply_source_id: afterFirst?.supply_source_id });
    expect(sourcesAfterFirst).toEqual({ sources: 1, ids: 1 });
    // No audit row for the source: the run's rows are the new admin's and the offices' only.
    expect(auditAfterFirst.filter((row) => row["target_id"] === unsourced.id)).toEqual(
      auditAfterFirst.filter((row) => row["action"] === "amadeus_office.added"),
    );
    expect(auditAfterFirst.map((row) => row["action"])).not.toContainEqual(
      expect.stringMatching(/^amadeus_account\./),
    );
  });

  it("[X-075 AC4] keeps that source on the next run and writes nothing", () => {
    expect(second.code, second.stderr).toBe(EXIT_OK);
    expect(afterSecond).toEqual(afterFirst);
    expect(sourcesAfterSecond).toEqual(sourcesAfterFirst);
    expect(countsAfterSecond).toEqual(countsAfterFirst);
  });
});
