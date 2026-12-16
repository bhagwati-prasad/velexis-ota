// The Amadeus tools are for an OTA with its own Amadeus account (OBE-106; ADR-0030 item 21, the owner's decision of
// 2026-11-25 "Hide Amadeus tools right now", and item 18; OADR-0019 item 10; OADR-0011 point 7 with its note of
// 2026-11-28; src/console/amadeus-tools.guard.ts): the 15 tool operations (the 12 console.amadeus.*, console.queues.list,
// console.queues.listSnapshots and console.bookings.import) through the API's whole pipeline against PostgreSQL 16,
// Redis 7 and the Amadeus stub, and the queue poller through the worker.
//
// The file clones the @velexis/testing template (tenant_alpha and tenant_beta provisioned) and writes the platform rows
// as the platform does. Alpha's test connection is switched between the four states the block names, with the helper of
// X-055 (test/helpers/amadeus-connection.ts) and, for the two it does not write, a row deleted or set `invalid_credentials`
// as the migrator, each followed by the platform's `connection` invalidation: on the Velexis account (`velexis`), none,
// its own credentials but not `active`, and its own active credentials (`tenant`). Beta stays on its own active
// credentials throughout (the OTA of X-055). Staff sign in through the OTA admin's service key with portal tokens.
//
// Each request of the 15 is one the document refuses (`{}` bodies, missing or malformed parameters): a refusing gate
// answers it `403 FEATURE_DISABLED` before validation, an open one lets it through to validation (`400
// VALIDATION_FAILED`), as before this task, and the four deferred writes to their `501`. The tool suites themselves
// (raw-amadeus, pnr-import, queues and the m4 files) run unchanged on OTAs with their own connection (X-055).
//
// 2026-12-01 (OBE-149; multi-supplier plan §4.7, plan key OS-04, its second part): the gate reads the OTA's own active
// Amadeus source in the supply registry (X-075's helpers write each connection with its source, so the four states
// stand as they were), and it also refuses the PNR lookup (console.bookings.findByRecordLocator) and raw
// `amadeusFlightOffers` in a console flights.price (class 3: new cases on alpha; the lookup's answer of an open gate
// moves to beta, class 1). A stopped own source keeps its tools. The session names no office of an OTA without its
// own source, and the supplier log lists the calls of the OTA's own sources: alpha's polled queue call (through the
// Velexis source) is not listed, beta's console queue read (through its own source) is.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getQueueToken } from "@nestjs/bullmq";
import { Module, type INestApplicationContext } from "@nestjs/common";
import { INVALIDATION_CHANNEL, type ConnectionInvalidation } from "@velexis/api-types/jobs";
import type { OtaOperationId } from "@velexis/api-types/operations";
import { encryptValue, hashApiKey, sha256Hex, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
  type TenantSchema,
} from "@velexis/db";
import {
  createTestDatabase,
  expectResponseToMatch,
  responseChecker,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import type { Job, Queue } from "bullmq";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AmadeusConnectionUnusableError,
  ConnectionResolver,
} from "../../../src/supply/adapters/amadeus/connection-resolver";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { newId } from "../../../src/common/ids";
import { OTA_QUEUE } from "../../../src/common/queues/queue-names";
import { redisKeys } from "../../../src/common/redis/redis.keys";
import { loadWorkerConfig } from "../../../src/config";
import { AMADEUS_TOOLS_FEATURE, AmadeusTools } from "../../../src/console/amadeus-tools.guard";
import { QUEUES_POLL_JOB } from "../../../src/console/queue-poller.processor";
import { minuteBucket, tenantJobId, type TenantJobResult } from "../../../src/jobs/fan-out";
import { FAN_OUT_JOB } from "../../../src/jobs/schedulers";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { createWorkerApp, createWorkerLogger, WorkerModule } from "../../../src/worker.module";
import { SupplyRegistry } from "../../../src/supply/registry/supply-registry";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { journeyAmadeusLimitsModule } from "../../helpers/amadeus-limits";
import {
  edgeHeaders,
  newApiKey,
  testApiCredentials,
  testKeyProvider,
  testWorkerVariables,
} from "../../helpers/api-env";
import { MemorySink } from "../../helpers/log-sink";
import { useNextApplicationLoggerOutsideRequests } from "../../helpers/nest-pino";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

type Key = "alpha" | "beta";
type Role = "owner" | "viewer";
type Answer = [number, string | undefined];

const SCHEMAS = { alpha: "tenant_alpha", beta: "tenant_beta" } as const satisfies Record<Key, string>;
const RAW = "/v1/console/amadeus";
const ORDERS = `${RAW}/v1/booking/flight-orders`;
const ORDER_ID = "eJzTd9cPNfX09DUFAAsGAkQ";
/** The queue the poller reads for alpha (the provisioning seed's booking queue). */
const POLLED_QUEUE = 50;
/** How long a test waits at most for the worker to finish a job it added (they take milliseconds). */
const JOB_WAIT = { timeout: 4000, interval: 20 } as const;
/** How long a switch of a connection waits at most for its invalidation (the subscriber applies it at once). */
const INVALIDATION_WAIT = { timeout: 5000, interval: 20 } as const;
const workerSink = new MemorySink();
/** A raw Amadeus offer as Flight Offers Search answers it (the golden recording of OBE-109): a valid request body. */
const RAW_OFFER = (
  JSON.parse(
    readFileSync(join(__dirname, "..", "..", "supply", "golden", "price", "raw-offers-console.json"), "utf8"),
  ) as { request: { body: { amadeusFlightOffers: unknown[] } } }
).request.body.amadeusFlightOffers[0];

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let worker: INestApplicationContext;
let maintenance: Queue;
let stub: AmadeusStub;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
let amadeusAccountId: string;
let stubCredentials: { readonly clientId: string; readonly clientSecret: string };
const tenants = { alpha: "", beta: "" };
const offices = { alpha: "", beta: "" };
/** Alpha's console automation key (`amadeus:read`, `queues:read`, `bookings:write`) and its storefront key. */
const alphaKeys = { automation: "", storefront: "" };
/** Beta's console automation key (OBE-149): flights.price in console scope for the OTA with its own source. */
let betaAutomationKey = "";

// ---- Platform rows -------------------------------------------------------------------------------------------------

async function insertAmadeusAccount(): Promise<string> {
  const id = newId("ama");
  const { ciphertext, kekId } = await encryptValue(stubCredentials.clientSecret, {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${id}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id,
    name: "Velexis test",
    environment: "test",
    base_url: stub.url,
    client_id: stubCredentials.clientId,
    client_secret_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
  });
  return id;
}

const writer = () => ({ migrator, publisher: redis.client, keys });
const monitoredQueues = (office: string) => [{ officeId: office, queueId: POLLED_QUEUE, category: 0 }];

/** The connection states of the block's test (step 5). */
type ConnectionState = "velexis" | "none" | "not_active" | "own";

async function publishConnection(tenantId: string): Promise<void> {
  const event: ConnectionInvalidation = { v: 1, type: "connection", tenantId };
  await redis.client.publish(INVALIDATION_CHANNEL, JSON.stringify(event));
}

/** What the API's resolver answers for each state: the credential source, or the reason of its 424. */
const SERVED_AS: Readonly<Record<ConnectionState, string>> = {
  velexis: "velexis",
  none: "no_connection",
  not_active: "connection_not_active",
  own: "tenant",
};

/** The API's resolver for `tenantId` in test, through the API's cache: the credential source, or its 424's reason. */
async function servedAs(tenantId: string): Promise<string> {
  const resolver = api.app.get(ConnectionResolver, { strict: false });
  try {
    return (await resolver.resolve(tenantId, "test")).credentialSource;
  } catch (error) {
    const cause = (error as { readonly cause?: unknown }).cause;
    if (cause instanceof AmadeusConnectionUnusableError) {
      return cause.reason;
    }
    throw error;
  }
}

/**
 * Sets `key`'s Amadeus test connection to `state` (writeConnection), then, once the API runs, waits until the API
 * serves that state: the `connection` invalidation reaches the API's subscriber, which drops the cached row. It waits
 * for the resolver's own answer, not only the rule's: three of the states are refused alike, so a switch from one to
 * another must not be tested on the row cached before it.
 */
async function setConnection(key: Key, state: ConnectionState): Promise<void> {
  await writeConnection(key, state);
  if (api === undefined) {
    return;
  }
  const tools = api.app.get(AmadeusTools, { strict: false });
  await vi.waitFor(async () => {
    expect(await servedAs(tenants[key])).toBe(SERVED_AS[state]);
    expect(await tools.open(tenants[key], "test")).toBe(state === "own");
  }, INVALIDATION_WAIT);
}

/** Sets `key`'s Amadeus test connection to `state`, as the platform would leave it, and publishes the invalidation. */
async function writeConnection(key: Key, state: ConnectionState): Promise<void> {
  const tenantId = tenants[key];
  const office = offices[key];
  const base = { tenantId, officeIds: [office] as const, monitoredQueues: monitoredQueues(office) };
  if (state === "none") {
    await migrator
      .deleteFrom("platform.supplier_connections")
      .where("tenant_id", "=", tenantId)
      .where("provider", "=", "amadeus")
      .where("environment", "=", "test")
      .execute();
    await publishConnection(tenantId);
    return;
  }
  if (state === "velexis") {
    await setAmadeusConnection(writer(), { ...base, source: "velexis", amadeusAccountId });
    return;
  }
  await setAmadeusConnection(writer(), {
    ...base,
    source: "tenant",
    own: {
      baseUrl: stub.url,
      clientId: stubCredentials.clientId,
      clientSecret: stubCredentials.clientSecret,
    },
  });
  if (state === "not_active") {
    // The OTA's own credentials that Amadeus refused (PBE-053's `invalid_credentials`): not `active`.
    await migrator
      .updateTable("platform.supplier_connections")
      .set({ status: "invalid_credentials" })
      .where("tenant_id", "=", tenantId)
      .where("provider", "=", "amadeus")
      .where("environment", "=", "test")
      .execute();
    await publishConnection(tenantId);
  }
}

async function insertTenant(key: Key): Promise<string> {
  const id = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id, key, name: `${key} Travel`, status: "active", plan_code: "early_access" })
    .execute();
  return id;
}

/** A secret test key of alpha (or `key`'s tenant) with `scopes`, as the platform issues it. */
async function issueKey(scopes: readonly string[], key: Key = "alpha"): Promise<string> {
  const secret = newApiKey("sk", "test");
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: tenants[key],
      name: `Test key (${scopes.join(" ")})`,
      kind: "secret",
      environment: "test",
      prefix: secret.slice(0, 14),
      key_hash: hashApiKey(secret, testApiCredentials().pepper),
      last4: secret.slice(-4),
      scopes: [...scopes],
    })
    .execute();
  return secret;
}

interface Member {
  readonly accountId: string;
  readonly staffId: string;
  readonly tenantId: string;
  readonly role: Role;
}

async function insertMember(tenantId: string, role: Role): Promise<Member> {
  const accountId = newId("acc");
  await migrator
    .insertInto("platform.accounts")
    .values({
      id: accountId,
      email: `staff.${randomBytes(4).toString("hex")}@example.com`,
      full_name: "Maria Lopez",
      status: "active",
      email_verified_at: new Date(),
      locale: "en-GB",
      time_zone: "Europe/Paris",
      mfa_enabled: true,
    })
    .execute();
  const staffId = newId("stf");
  await migrator
    .insertInto("platform.tenant_memberships")
    .values({ id: staffId, tenant_id: tenantId, account_id: accountId, role, status: "active" })
    .execute();
  return { accountId, staffId, tenantId, role };
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Stores a portal token for `member` as the platform's API does (PADR-0007 item 1). */
async function portalTokenFor(member: Member): Promise<string> {
  let token = "ptk_";
  for (let index = 0; index < 43; index += 1) {
    token += BASE62[randomInt(BASE62.length)];
  }
  const value = JSON.stringify({
    v: 1,
    accountId: member.accountId,
    tenantId: member.tenantId,
    membershipId: member.staffId,
    role: member.role,
    mfa: true,
    issuedAt: new Date().toISOString(),
    requestId: randomUUID(),
  });
  expect(await redis.client.set(redisKeys.portalToken(sha256Hex(token)).key, value, "EX", 60, "NX")).toBe(
    "OK",
  );
  return token;
}

let ipCounter = 0;

/** A staff member signed in through the OTA admin (its service key, the staff member's IP, the test environment). */
class AdminSession {
  readonly ip: string;
  accessToken = "";

  constructor(readonly member: Member) {
    ipCounter += 1;
    this.ip = `198.51.100.${ipCounter}`;
  }

  headers(): Record<string, string> {
    return {
      "X-Api-Key": testApiCredentials().serviceKey,
      "X-Velexis-End-User-IP": this.ip,
      "X-Velexis-End-User-Agent": "Mozilla/5.0 (OTA admin test)",
      "X-Velexis-Environment": "test",
      ...(this.accessToken === "" ? {} : { Authorization: `Bearer ${this.accessToken}` }),
    };
  }

  async signIn(): Promise<this> {
    const res = await request(api.server)
      .post("/v1/console/auth/sign-in")
      .set({ ...this.headers(), "Idempotency-Key": randomUUID() })
      .send({ grantType: "portal_token", portalToken: await portalTokenFor(this.member) });
    expect([res.status, res.body.error?.code]).toEqual([200, undefined]);
    this.accessToken = (res.body.session as { accessToken: string }).accessToken;
    return this;
  }
}

const sessions = new Map<string, AdminSession>();

/** The signed-in staff member of `key` with `role` (one per tenant, role and file). */
async function staff(key: Key, role: Role): Promise<AdminSession> {
  let session = sessions.get(`${key}:${role}`);
  if (session === undefined) {
    session = await new AdminSession(await insertMember(tenants[key], role)).signIn();
    sessions.set(`${key}:${role}`, session);
  }
  return session;
}

// ---- The 15 operations ---------------------------------------------------------------------------------------------

interface ToolCall {
  readonly operationId: OtaOperationId;
  readonly method: "get" | "post" | "patch" | "delete";
  readonly path: string;
  /** A deferred raw write: answered 501 once the gate lets it through. */
  readonly deferred?: true;
  readonly body?: object;
  readonly headers?: Record<string, string>;
}

/** One request of each tool operation that the document refuses (see the file header). */
const TOOL_CALLS: readonly ToolCall[] = [
  {
    operationId: "consoleAmadeusSearchFlightOffers",
    method: "post",
    path: `${RAW}/v2/shopping/flight-offers`,
    body: {},
  },
  { operationId: "consoleAmadeusGetFlightOffers", method: "get", path: `${RAW}/v2/shopping/flight-offers` },
  {
    operationId: "consoleAmadeusSearchFlightAvailabilities",
    method: "post",
    path: `${RAW}/v1/shopping/availability/flight-availabilities`,
    body: {},
  },
  {
    operationId: "consoleAmadeusUpsellAirOffers",
    method: "post",
    path: `${RAW}/v1/shopping/flight-offers/upselling`,
    body: {},
  },
  {
    operationId: "consoleAmadeusQuoteAirOffers",
    method: "post",
    path: `${RAW}/v1/shopping/flight-offers/pricing`,
    body: {},
  },
  // Shorter than the id's 8 characters.
  { operationId: "consoleAmadeusGetFlightOrder", method: "get", path: `${ORDERS}/short` },
  { operationId: "consoleAmadeusGetFlightOrderByReference", method: "get", path: `${ORDERS}/by-reference` },
  { operationId: "consoleAmadeusGetQueue", method: "get", path: `${RAW}/office/queues/not-a-queue` },
  { operationId: "consoleListQueue", method: "get", path: "/v1/console/queues/not-a-queue" },
  { operationId: "consoleListQueueSnapshots", method: "get", path: "/v1/console/queue-snapshots?queueId=x" },
  {
    operationId: "consoleImportBooking",
    method: "post",
    path: "/v1/console/bookings/imports",
    body: {},
    headers: { "Idempotency-Key": "" },
  },
  { operationId: "consoleAmadeusCreateFlightOrders", method: "post", path: ORDERS, body: {}, deferred: true },
  {
    operationId: "consoleAmadeusIssueFlightOrder",
    method: "post",
    path: `${ORDERS}/${ORDER_ID}/issuance`,
    body: {},
    deferred: true,
  },
  {
    operationId: "consoleAmadeusPatchFlightOrder",
    method: "patch",
    path: `${ORDERS}/${ORDER_ID}`,
    body: {},
    deferred: true,
  },
  {
    operationId: "consoleAmadeusCancelFlightOrder",
    method: "delete",
    path: `${ORDERS}/${ORDER_ID}`,
    deferred: true,
  },
];

/** `call` sent with `headers` (a fresh `Idempotency-Key` where the call names one). */
function send(call: ToolCall, headers: Record<string, string>): request.Test {
  const extra = Object.fromEntries(
    Object.entries(call.headers ?? {}).map(([name, value]) => [name, value === "" ? randomUUID() : value]),
  );
  const test = request(api.server)
    [call.method](call.path)
    .set({ ...headers, ...extra });
  return call.body === undefined ? test : test.send(call.body);
}

const answer = (res: Response): Answer => [res.status, res.body?.error?.code as string | undefined];

/** The answers of the 15 calls with `headers`, by operation. */
async function answersOf(headers: Record<string, string>): Promise<Map<string, Response>> {
  const answers = new Map<string, Response>();
  for (const call of TOOL_CALLS) {
    answers.set(call.operationId, await send(call, headers));
  }
  return answers;
}

const refused = (): Answer => [403, "FEATURE_DISABLED"];

/** All 15 answers compared at once, so that a failure names every operation that answered otherwise. */
function expectAllRefused(answers: Map<string, Response>): void {
  const received = TOOL_CALLS.map((call) => {
    const res = answers.get(call.operationId) as Response;
    return [call.operationId, ...answer(res), res.body?.error?.details];
  });
  expect(received).toEqual(
    TOOL_CALLS.map((call) => [call.operationId, ...refused(), { feature: AMADEUS_TOOLS_FEATURE }]),
  );
  for (const call of TOOL_CALLS.filter((entry) => entry.deferred !== true)) {
    expectResponseToMatch(call.operationId, answers.get(call.operationId) as Response);
  }
}

function expectAllOpen(answers: Map<string, Response>): void {
  const received = TOOL_CALLS.map((call) => [
    call.operationId,
    ...answer(answers.get(call.operationId) as Response),
  ]);
  expect(received).toEqual(
    TOOL_CALLS.map((call) => [
      call.operationId,
      ...(call.deferred === true ? [501, "NOT_IMPLEMENTED"] : [400, "VALIDATION_FAILED"]),
    ]),
  );
}

/** `ConsoleTenant.supplierTools` of console.auth.me for `session`. */
async function supplierToolsOf(session: AdminSession): Promise<unknown> {
  const res = await request(api.server).get("/v1/console/auth/me").set(session.headers());
  expect(answer(res)).toEqual([200, undefined]);
  expectResponseToMatch("consoleGetMe", res);
  return res.body.tenant.supplierTools;
}

const amadeusCalls = () => stub.requests().filter((entry) => entry.operation !== "oauth2Token");

/** Alpha's `staff_actions` rows of `staffId` written since `since`, sign-ins aside, oldest first. */
const staffActionsOf = (staffId: string, since: Date) =>
  tenantTx(tenantDb, SCHEMAS.alpha as TenantSchema, (trx) =>
    trx
      .selectFrom("staff_actions")
      .select(["action", "outcome"])
      .where("staff_id", "=", staffId)
      .where("action", "!=", "staff.sign_in")
      .where("created_at", ">=", since)
      .orderBy("created_at")
      .orderBy("id")
      .execute(),
  );

/** The audit action of each bound tool operation (the SDK method without `console.`). */
const BOUND_ACTIONS = [
  "amadeus.searchFlightOffers",
  "amadeus.getFlightOffers",
  "amadeus.searchFlightAvailabilities",
  "amadeus.upsellAirOffers",
  "amadeus.quoteAirOffers",
  "amadeus.getFlightOrder",
  "amadeus.getFlightOrderByReference",
  "amadeus.getQueue",
  "queues.list",
  "queues.listSnapshots",
  "bookings.import",
];

// ---- The worker's side -----------------------------------------------------------------------------------------

async function finished(id: string): Promise<Job> {
  let found: Job | undefined;
  await vi.waitFor(async () => {
    found = await maintenance.getJob(id);
    expect(
      found?.finishedOn,
      `job ${id} is finished; ${found?.failedReason ?? "no attempt failed"}`,
    ).toBeDefined();
  }, JOB_WAIT);
  if (found === undefined) {
    throw new Error(`job ${id} not found`);
  }
  expect(await found.getState(), `job ${id}: ${found.failedReason ?? ""}`).toBe("completed");
  return found;
}

/** One iteration of `queues.poll` due at `due`: its fan-out job, then alpha's job. */
async function pollIteration(due: Date): Promise<TenantJobResult> {
  const fanOut = await maintenance.add(FAN_OUT_JOB, { task: QUEUES_POLL_JOB }, { prevMillis: due.getTime() });
  await finished(fanOut.id ?? "");
  const job = await finished(tenantJobId(QUEUES_POLL_JOB, tenants.alpha, minuteBucket(due)));
  return job.returnvalue as TenantJobResult;
}

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const call of TOOL_CALLS.filter((entry) => entry.deferred !== true)) {
    checker.check(call.operationId, { status: 403, body: {} });
  }
  checker.check("consoleGetMe", { status: 200, body: {} });
  [db, redis, keys] = await Promise.all([createTestDatabase(), useRedis(), testKeyProvider()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  stubCredentials = {
    clientId: `velexis-test-${randomBytes(4).toString("hex")}`,
    clientSecret: randomBytes(24).toString("base64url"),
  };
  stub = await startAmadeusStub({ credentials: stubCredentials });
  offices.alpha = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
  offices.beta = `MAD1A${randomBytes(2).toString("hex").toUpperCase()}`;
  amadeusAccountId = await insertAmadeusAccount();
  tenants.alpha = await insertTenant("alpha");
  tenants.beta = await insertTenant("beta");
  await setConnection("alpha", "velexis");
  await setConnection("beta", "own");
  alphaKeys.automation = await issueKey([
    "console:automation",
    "amadeus:read",
    "queues:read",
    "bookings:write",
  ]);
  alphaKeys.storefront = await issueKey(["storefront"]);
  betaAutomationKey = await issueKey(["console:automation", "amadeus:read"], "beta");

  api = await createTestApp({ database: db, redis, imports: [journeyAmadeusLimitsModule()] });
  const config = loadWorkerConfig({
    ...testWorkerVariables(),
    APP_ENV: "test",
    DATABASE_URL: db.urlFor("ota"),
    DATABASE_PROVISIONER_URL: db.urlFor("provisioner"),
    REDIS_URL: redis.url,
  });
  @Module({
    imports: [
      journeyAmadeusLimitsModule(),
      WorkerModule.forRoot(config, { logger: createWorkerLogger(config, workerSink) }),
    ],
  })
  class WorkerRootModule {}
  useNextApplicationLoggerOutsideRequests();
  worker = await createWorkerApp(WorkerRootModule);
  await worker.init();
  maintenance = worker.get<Queue>(getQueueToken(OTA_QUEUE.maintenance), { strict: false });
  // From here on the file plays the scheduler: no iteration of the real one may fire during a test.
  for (const scheduler of await maintenance.getJobSchedulers(0, -1)) {
    await maintenance.removeJobScheduler(scheduler.key);
  }
  // The first sign-ins of a process open the pools' connections and warm the token and validation code.
  for (const [key, role] of [
    ["alpha", "owner"],
    ["alpha", "viewer"],
    ["beta", "owner"],
  ] as const) {
    await staff(key, role);
  }
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await worker?.close();
  await api?.close();
  await stub?.stop();
  await redis?.close();
  await migratorPool?.end();
  await otaPool?.end();
  await db?.drop();
});

beforeEach(() => {
  stub.clearRequests();
});

describe("an OTA without an active Amadeus connection of its own", () => {
  for (const state of ["velexis", "none", "not_active"] as const) {
    it(`[OBE-106 AC1] (${state}) is refused all 15 tool operations with 403 FEATURE_DISABLED, and supplierTools is []`, async () => {
      try {
        // Inside the try: a switch that times out must still put alpha back on the Velexis account for the next tests.
        await setConnection("alpha", state);
        const owner = await staff("alpha", "owner");
        const since = new Date();

        expectAllRefused(await answersOf(owner.headers()));
        expect(await supplierToolsOf(owner)).toEqual([]);
        // Nothing reached Amadeus.
        expect(amadeusCalls()).toEqual([]);
        // The 11 bound refusals are audited as denials, as the permission guard's are; the four 501 routes are not.
        expect(await staffActionsOf(owner.member.staffId, since)).toEqual(
          BOUND_ACTIONS.map((action) => ({ action, outcome: "denied" })),
        );
      } finally {
        await setConnection("alpha", "velexis");
      }
    });
  }

  it("[OBE-106 AC1] is refused them with a console automation key too, the four deferred writes before their 501", async () => {
    const headers = { "X-Api-Key": alphaKeys.automation };

    expectAllRefused(await answersOf(headers));
  });

  it("[OBE-106 AC2] still answers 403 FORBIDDEN on the 11 bound operations to a role without the permission", async () => {
    const viewer = await staff("alpha", "viewer");
    const answers = await answersOf(viewer.headers());

    for (const call of TOOL_CALLS.filter((entry) => entry.deferred !== true)) {
      expect([call.operationId, ...answer(answers.get(call.operationId) as Response)]).toEqual([
        call.operationId,
        403,
        "FORBIDDEN",
      ]);
    }
  });

  it("[OBE-106 AC1] leaves its other console operations alone: the bookings list, the order tab, the supplier log", async () => {
    const owner = await staff("alpha", "owner");
    // Not among the 15 (the block's note of 2026-11-25: phase G closes the order tab, OBE-152). Ruling T (OBE-149): the
    // PNR lookup is refused since OBE-149 (a new case below), and its answer of an open gate moved to beta (class 1).
    const calls: ReadonlyArray<[OtaOperationId, string, Answer]> = [
      ["consoleListBookings", "/v1/console/bookings", [200, undefined]],
      ["consoleRetrieveFlightOrder", "/v1/console/bookings/x/amadeus-order", [400, "VALIDATION_FAILED"]],
      ["consoleListSupplierRequests", "/v1/console/supplier-requests", [200, undefined]],
    ];

    const received: unknown[] = [];
    for (const [operationId, path] of calls) {
      received.push([operationId, ...answer(await request(api.server).get(path).set(owner.headers()))]);
    }
    expect(received).toEqual(calls.map(([operationId, , expected]) => [operationId, ...expected]));
  });

  it("[OBE-106 AC2] keeps the 501 of a deferred write to a request without a console credential", async () => {
    for (const call of TOOL_CALLS.filter((entry) => entry.deferred === true)) {
      for (const headers of [
        edgeHeaders(),
        { "X-Api-Key": alphaKeys.storefront },
        // The OTA admin's service key without a staff token.
        { ...(await staff("alpha", "owner")).headers(), Authorization: "" },
      ]) {
        expect([call.operationId, ...answer(await send(call, headers))]).toEqual([
          call.operationId,
          501,
          "NOT_IMPLEMENTED",
        ]);
      }
    }
  });

  it("[OBE-106 AC2] queues.poll still stores the snapshots of its monitored queues on the Velexis account", async () => {
    const before = await tenantTx(tenantDb, SCHEMAS.alpha as TenantSchema, (trx) =>
      trx.selectFrom("queue_snapshots").select("id").execute(),
    );
    const result = await pollIteration(new Date(Math.floor(Date.now() / 60_000) * 60_000));
    const after = await tenantTx(tenantDb, SCHEMAS.alpha as TenantSchema, (trx) =>
      trx
        .selectFrom("queue_snapshots")
        .select(["id", "office_id", "queue_id", "fetched_by_staff_id"])
        .execute(),
    );

    expect(result).toMatchObject({ task: QUEUES_POLL_JOB, tenantId: tenants.alpha, outcome: "done" });
    const polled = after.filter((row) => !before.some((old) => old.id === row.id));
    expect(polled).toEqual([
      expect.objectContaining({
        office_id: offices.alpha,
        queue_id: POLLED_QUEUE,
        fetched_by_staff_id: null,
      }),
    ]);
    // The OTA's staff still cannot list it.
    const owner = await staff("alpha", "owner");
    const listed = await request(api.server).get("/v1/console/queue-snapshots").set(owner.headers());
    expect(answer(listed)).toEqual(refused());
  });
});

describe("an OTA with an active Amadeus connection of its own (X-055)", () => {
  it("[X-055] runs on its own credentials: the resolver answers credentialSource tenant", async () => {
    const resolver = api.app.get(ConnectionResolver, { strict: false });
    expect(await resolver.resolve(tenants.beta, "test")).toMatchObject({ credentialSource: "tenant" });
  });

  it('[OBE-106 AC1] reaches all 15 tool operations as before, and supplierTools is ["amadeus"]', async () => {
    const owner = await staff("beta", "owner");

    expectAllOpen(await answersOf(owner.headers()));
    expect(await supplierToolsOf(owner)).toEqual(["amadeus"]);
  });

  it("[OBE-106 AC1] reads Amadeus through the tools once its connection is its own, and the answer agrees with supplierTools", async () => {
    const owner = await staff("alpha", "owner");
    try {
      await setConnection("alpha", "own");
      expectAllOpen(await answersOf(owner.headers()));
      expect(await supplierToolsOf(owner)).toEqual(["amadeus"]);
      const queue = await request(api.server).get(`/v1/console/queues/${POLLED_QUEUE}`).set(owner.headers());
      expect(answer(queue)).toEqual([200, undefined]);
      expect(amadeusCalls().map((entry) => entry.operation)).toEqual(["listQueue"]);
    } finally {
      await setConnection("alpha", "velexis");
    }
    // Back on the Velexis account: refused again within the invalidation.
    expect(
      answer(await request(api.server).get(`/v1/console/queues/${POLLED_QUEUE}`).set(owner.headers())),
    ).toEqual(refused());
    expect(await supplierToolsOf(owner)).toEqual([]);
  });
});

// ---- OBE-149: the PNR lookup, raw offers, a stopped own source, the session and the supplier log -------------------

/** The PNR lookup without its record locator: refused by a closed gate, `400 VALIDATION_FAILED` past an open one. */
const lookUp = (headers: Record<string, string>) =>
  request(api.server).get("/v1/console/bookings/by-record-locator").set(headers);

/**
 * flights.price with a raw Amadeus offer, with the secret key `key`, in console scope unless `customer` (the OTA admin's
 * service key may not call flights.price, so a console automation key sends it, as the golden recording of OBE-109).
 */
const priceRaw = (key: string, customer = false) =>
  request(api.server)
    .post("/v1/priced-offers")
    .set({
      "X-Api-Key": key,
      "Idempotency-Key": randomUUID(),
      ...(customer ? {} : { "X-Velexis-Scope": "console" }),
    })
    .send({ amadeusFlightOffers: [RAW_OFFER] });

/** The supply source (`ssr_…`) and its current supply id of `key`'s Amadeus test connection. */
async function sourceOf(key: Key): Promise<{ readonly sourceId: string; readonly supplyId: string }> {
  const row = await migrator
    .selectFrom("platform.supplier_connections as c")
    .innerJoin("platform.supply_source_ids as i", "i.supply_source_id", "c.supply_source_id")
    .select(["c.supply_source_id as sourceId", "i.supply_id as supplyId"])
    .where("c.tenant_id", "=", tenants[key])
    .where("c.provider", "=", "amadeus")
    .where("c.environment", "=", "test")
    .where("i.retired_at", "is", null)
    .executeTakeFirstOrThrow();
  return { sourceId: row.sourceId as string, supplyId: row.supplyId };
}

/** Sets or clears the stop of `sourceId` as the platform does, publishes `supply_source`, waits until the API reads it. */
async function setStop(key: Key, sourceId: string, stopped: boolean): Promise<void> {
  await migrator
    .updateTable("platform.supply_sources")
    .set(
      stopped
        ? { sales_stop: "wallet_watch", sales_stop_at: new Date(), sales_stop_reason: "OBE-149 test stop" }
        : { sales_stop: null, sales_stop_at: null, sales_stop_reason: null, sales_stop_by_account_id: null },
    )
    .where("id", "=", sourceId)
    .execute();
  await redis.client.publish(
    INVALIDATION_CHANNEL,
    JSON.stringify({ v: 1, type: "supply_source", id: sourceId }),
  );
  const registry = api.app.get(SupplyRegistry, { strict: false });
  await vi.waitFor(async () => {
    const { notOn } = await registry.sources(tenants[key], "test");
    // OBE-160: PKFare is registered too, and the tenant has no PKFare connection (changed by design).
    expect(notOn).toEqual([
      ...(stopped ? [{ supplier: "amadeus", reason: "source_stopped" }] : []),
      { supplier: "pkfare", reason: "no_connection" },
    ]);
  }, INVALIDATION_WAIT);
}

describe("the PNR lookup and raw offers (OBE-149 step 3)", () => {
  for (const state of ["velexis", "none", "not_active"] as const) {
    it(`[OBE-149 AC1] (${state}) refuses the PNR lookup and raw offers in flights.price with 403 FEATURE_DISABLED`, async () => {
      try {
        await setConnection("alpha", state);
        const owner = await staff("alpha", "owner");
        const since = new Date();

        const lookup = await lookUp(owner.headers());
        const raw = await priceRaw(alphaKeys.automation);

        expect([...answer(lookup), lookup.body?.error?.details]).toEqual([
          ...refused(),
          { feature: AMADEUS_TOOLS_FEATURE },
        ]);
        expect([...answer(raw), raw.body?.error?.details]).toEqual([
          ...refused(),
          { feature: AMADEUS_TOOLS_FEATURE },
        ]);
        expectResponseToMatch("consoleFindBookingByRecordLocator", lookup);
        expectResponseToMatch("priceFlightOffers", raw);
        expect(amadeusCalls()).toEqual([]);
        // The lookup's refusal is audited as a denial, as the gate's other refusals are.
        expect(await staffActionsOf(owner.member.staffId, since)).toEqual([
          { action: "bookings.findByRecordLocator", outcome: "denied" },
        ]);
      } finally {
        await setConnection("alpha", "velexis");
      }
    });
  }

  it("[OBE-149 AC1] keeps the customer's 403 SCOPE_NOT_ALLOWED for raw offers sent with a storefront key", async () => {
    const raw = await priceRaw(alphaKeys.storefront, true);

    expect(answer(raw)).toEqual([403, "SCOPE_NOT_ALLOWED"]);
  });

  it("[OBE-149 AC3] answers an OTA with its own source as before: the lookup past the gate, raw offers 422", async () => {
    const owner = await staff("beta", "owner");

    // Ruling T, class 1: the lookup's answer of OBE-106's test above, now on the OTA with its own source.
    expect(answer(await lookUp(owner.headers()))).toEqual([400, "VALIDATION_FAILED"]);
    const raw = await priceRaw(betaAutomationKey);
    expect([...answer(raw), raw.body?.error?.details]).toEqual([
      422,
      "UNPROCESSABLE",
      { reason: "raw_offers_not_supported" },
    ]);
  });

  it("[OBE-149 AC3] keeps the tools of an own source whose sales are stopped (the serving rule)", async () => {
    const { sourceId } = await sourceOf("beta");
    const owner = await staff("beta", "owner");
    try {
      await setStop("beta", sourceId, true);

      expectAllOpen(await answersOf(owner.headers()));
      expect(answer(await lookUp(owner.headers()))).toEqual([400, "VALIDATION_FAILED"]);
      expect(await supplierToolsOf(owner)).toEqual(["amadeus"]);
    } finally {
      await setStop("beta", sourceId, false);
    }
  });
});

describe("the session and the supplier log (OBE-149 steps 4 and 5)", () => {
  /** console.auth.me's tenant for `session`. */
  const tenantOf = async (session: AdminSession): Promise<Record<string, unknown>> => {
    const res = await request(api.server).get("/v1/console/auth/me").set(session.headers());
    expect(answer(res)).toEqual([200, undefined]);
    expectResponseToMatch("consoleGetMe", res);
    return res.body.tenant as Record<string, unknown>;
  };

  /** The ids of `session`'s supplier log since `since` (of the calls of `staffId` only, when given). */
  const logOf = async (session: AdminSession, since: Date, staffId?: string): Promise<string[]> => {
    const query = `limit=100&createdFrom=${encodeURIComponent(since.toISOString())}`;
    const res = await request(api.server)
      .get(`/v1/console/supplier-requests?${query}${staffId === undefined ? "" : `&staffId=${staffId}`}`)
      .set(session.headers());
    expect(answer(res)).toEqual([200, undefined]);
    expectResponseToMatch("consoleListSupplierRequests", res);
    return (res.body.data as Array<{ id: string }>).map((row) => row.id);
  };

  /** The calls of `key` stored since `since`, with their supply id. */
  const callsOf = (key: Key, since: Date) =>
    tenantTx(tenantDb, SCHEMAS[key] as TenantSchema, (trx) =>
      trx
        .selectFrom("supplier_requests")
        .select(["id", "amadeus_api", "supply_id", "staff_id"])
        .where("created_at", ">=", since)
        .orderBy("created_at")
        .execute(),
    );

  it("[OBE-149 AC2] gives an OTA on Velexis supply no office id, and an empty log although its calls since wrote rows", async () => {
    const owner = await staff("alpha", "owner");
    const since = new Date(Date.now() - 1000);

    await pollIteration(new Date(Math.floor(Date.now() / 60_000) * 60_000 + 60_000));

    // The worker's queue read went through alpha's Velexis source, and its row names that source; every call row of
    // alpha since names a source, none of which is alpha's own (it has none now), so none is listed.
    const velexis = await sourceOf("alpha");
    const calls = await callsOf("alpha", since);
    expect(calls.map((row) => row.supply_id)).toContain(velexis.supplyId);
    expect(calls.every((row) => row.amadeus_api === "QueueList" && row.supply_id !== null)).toBe(true);
    expect(await logOf(owner, since)).toEqual([]);
    expect((await tenantOf(owner))["supplier"]).toEqual({
      connected: true,
      officeIds: [],
      defaultOfficeId: null,
      queuingOfficeId: null,
    });
  });

  it("[OBE-149 AC3] shows an OTA with its own source its offices and the calls of its own source, as before", async () => {
    const owner = await staff("beta", "owner");
    const since = new Date(Date.now() - 1000);

    const queue = await request(api.server).get(`/v1/console/queues/${POLLED_QUEUE}`).set(owner.headers());
    expect(answer(queue)).toEqual([200, undefined]);

    const own = await sourceOf("beta");
    // The staff member's own call: the worker may still be polling beta's queue from the test above.
    const calls = (await callsOf("beta", since)).filter((row) => row.staff_id === owner.member.staffId);
    expect(calls.map((row) => [row.amadeus_api, row.supply_id])).toEqual([["QueueList", own.supplyId]]);
    expect(await logOf(owner, since, owner.member.staffId)).toEqual(calls.map((row) => row.id));
    expect((await tenantOf(owner))["supplier"]).toEqual({
      connected: true,
      officeIds: [offices.beta],
      defaultOfficeId: offices.beta,
      queuingOfficeId: offices.beta,
    });
  });
});
