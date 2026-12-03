// The console's list of open cases and the `supply.case_opened` report (OBE-176; OADR-0020 item 9, the part this task
// builds; multi-supplier plan §4.10, §4.12 and §4.13, plan key BM7-10) against PostgreSQL 16 and Redis 7, in the API's
// module graph on a clone of the @velexis/testing template (`tenant_alpha` provisioned):
//   - console.bookings.listOpenCases lists the open-case marks of the request's environment (OBE-168's markOpenCase
//     writes them here, as the watch and OBE-173 do): a `paid_unticketed` case while its booking holds captured money
//     without a ticket, an `order_unknown` case while it is marked; the nearest deadline first; each deadline H after
//     the capture or the opening. A ticketed or fully refunded booking, an unmarked order and a case of the other
//     environment are not listed;
//   - the permission `bookings:read`; a walk of the answer finds no supplier, office, supply id or supplier order;
//   - the producer (SupplyEventsProducer, built from the API's queue and platform cache) publishes one
//     `supply.case_opened` per case of a Velexis source, valid against its schema, with a fixed job id, so a second
//     report of the same case adds nothing; a case on the OTA's own source and one whose source cannot be told (a
//     supplier the id's source does not have) publish none;
//   - the watch `supply.paid_unticketed_watch` in the worker's module graph (`WorkerModule.forRoot`, as
//     paid-unticketed-watchdog.int.test.ts runs it) reports a case it opens on a booking of a Velexis source once, and
//     none for a case of the OTA's own source: the fake source of OBE-110 (test/supply/fake-adapter.ts) tickets later
//     and is paid from a supplier balance, so the watch follows it by capability (the block's note of 2026-11-25). The
//     platform's registry knows the suppliers `amadeus` and `pkfare` only, so the fake answers for the key `pkfare` (a
//     spy on `SupplyRegistry.adapter`, as in that file): no code of a real adapter runs, and nothing compares the name.
// Platform supplier connections and sources are written only through X-075's builders (the lead's ruling S18).
import { randomBytes } from "node:crypto";
import { getQueueToken } from "@nestjs/bullmq";
import type { INestApplicationContext } from "@nestjs/common";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import { PLATFORM_TENANT_EVENTS, validateJob } from "@velexis/api-types/jobs";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
} from "@velexis/db";
import {
  createTestDatabase,
  expectResponseToMatch,
  FakeClock,
  insertSupplySource,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import type { Job, Queue } from "bullmq";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { PAID_UNTICKETED_WATCH_JOB } from "../../../src/bookings/paid-unticketed-watch.processor";
import {
  OPEN_CASE_DEADLINE_MS,
  SupplierOrdersRepository,
  type OpenCaseKind,
} from "../../../src/bookings/supplier-orders.repository";
import { caseOpenedJobId, SupplyEventsProducer } from "../../../src/bookings/supply-events.producer";
import { Clock } from "../../../src/common/clock";
import { newId } from "../../../src/common/ids";
import { loadWorkerConfig } from "../../../src/config";
import { minuteBucket, tenantJobId, type TenantJobResult } from "../../../src/jobs/fan-out";
import { FAN_OUT_JOB } from "../../../src/jobs/schedulers";
import { SupplyRegistry } from "../../../src/supply/registry/supply-registry";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import type { TenantTransaction } from "../../../src/tenancy/tenant-tx";
import { insertAmadeusAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider, testWorkerVariables } from "../../helpers/api-env";
import { MemorySink } from "../../helpers/log-sink";
import { useNextApplicationLoggerOutsideRequests } from "../../helpers/nest-pino";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import { FakeAdapter } from "../../supply/fake-adapter";
import { createWorkerApp, createWorkerLogger, WorkerModule } from "../../../src/worker.module";

const OFFICE = "NCE1A0001";
const OWN_OFFICE = "PAR1A0002";
const HOUR_MS = 60 * 60_000;
const SUPPLIER_ORDER_REF = "SUPPLIER-ORDER-7731";
const quiet = { error: (): void => undefined };

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
let tenantId: string;
let readKey: string;
let noReadKey: string;
let velexisSupplyId: string;
let ownSupplyId: string;
const orders = new SupplierOrdersRepository();
const NOW = Date.now();
const at = (hoursAgo: number): Date => new Date(NOW - hoursAgo * HOUR_MS);

const inTenant = <T>(fn: (trx: TenantTransaction) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, "tenant_alpha", fn);

async function issueKey(scopes: readonly string[]): Promise<string> {
  const key = newApiKey("sk");
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: tenantId,
      name: "Console automation (test)",
      kind: "secret",
      environment: "test",
      prefix: key.slice(0, 14),
      key_hash: hashApiKey(key, testApiCredentials().pepper),
      last4: key.slice(-4),
      scopes: [...scopes],
    })
    .execute();
  return key;
}

/** The current supply id of the tenant's Amadeus connection in `environment`. */
async function supplyIdOf(environment: "test" | "live"): Promise<string> {
  const row = await migrator
    .selectFrom("platform.supplier_connections as c")
    .innerJoin("platform.supply_source_ids as i", "i.supply_source_id", "c.supply_source_id")
    .select("i.supply_id as supplyId")
    .where("c.tenant_id", "=", tenantId)
    .where("c.environment", "=", environment)
    .where("i.retired_at", "is", null)
    .executeTakeFirstOrThrow();
  return row.supplyId;
}

interface Seeded {
  readonly bookingId: string;
  readonly reference: string;
  readonly orderId: string;
  readonly capturedAt: Date | null;
}

/**
 * A confirmed booking of `environment` with its flight order (the supplier's order number set) and, when `capturedAt`
 * is given, a Stripe payment captured then; `mark` sets the order's open-case mark through markOpenCase.
 */
async function seed(options: {
  readonly environment?: "test" | "live";
  readonly capturedAt?: Date;
  readonly mark?: { readonly kind: OpenCaseKind; readonly at: Date };
  readonly status?: string;
  readonly refunded?: boolean;
  readonly supplyId?: string | null;
  /** The booking's supplier (`amadeus` by default). */
  readonly supplier?: string;
}): Promise<Seeded> {
  const supplier = options.supplier ?? "amadeus";
  const environment = options.environment ?? "test";
  const bookingId = newId("bkg");
  const reference = newBookingReference();
  const departure = new Date(NOW + 30 * 24 * HOUR_MS);
  const orderId = await inTenant(async (trx) => {
    await trx
      .insertInto("bookings")
      .values({
        id: bookingId,
        environment,
        reference,
        status: options.status ?? "confirmed",
        ticketing_status: options.status === "ticketed" ? "issued" : "pending",
        supplier,
        supply_id: options.supplyId ?? null,
        first_departure_at: departure,
        last_arrival_at: new Date(departure.getTime() + 3 * HOUR_MS),
        currency: "EUR",
        net_amount: "400.00",
        total_amount: "440.00",
        amount_paid: options.capturedAt === undefined ? "0.00" : "440.00",
        contact_email: "traveller@example.com",
        lead_last_name: "SAMPLE",
        created_at: at(10),
      })
      .execute();
    if (options.capturedAt !== undefined) {
      await trx
        .insertInto("payments")
        .values({
          id: newId("pay"),
          environment,
          provider: "stripe",
          booking_id: bookingId,
          currency: "EUR",
          amount: "440.00",
          amount_authorized: "440.00",
          amount_captured: "440.00",
          amount_refunded: options.refunded === true ? "440.00" : "0.00",
          status: options.refunded === true ? "refunded" : "captured",
          authorized_at: options.capturedAt,
          captured_at: options.capturedAt,
          created_at: options.capturedAt,
        })
        .execute();
    }
    const order = await orders.insertOrder(trx, {
      bookingId,
      supplier,
      supplyId: options.supplyId ?? null,
      kind: "flight",
      now: at(10),
    });
    await trx
      .updateTable("booking_supplier_orders")
      .set({ supplier_order_ref: SUPPLIER_ORDER_REF })
      .where("id", "=", order.id)
      .execute();
    if (options.mark !== undefined) {
      await orders.markOpenCase(trx, order.id, options.mark);
    }
    return order.id;
  });
  return { bookingId, reference, orderId, capturedAt: options.capturedAt ?? null };
}

beforeAll(async () => {
  preloadOpenApiDocument();
  [db, redis, keys] = await Promise.all([createTestDatabase(), useRedis(), testKeyProvider()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: quiet,
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), { applicationName: "ota-test-writer", logger: quiet, max: 2 });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: tenantId, key: "alpha", name: "Alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  // A Velexis source in the test environment, the OTA's own source in the live one.
  const accountId = newId("ama");
  const { ciphertext, kekId } = await encryptValue(randomBytes(24).toString("base64url"), {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${accountId}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id: accountId,
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: `velexis-test-${randomBytes(4).toString("hex")}`,
    client_secret_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
  });
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: tenantId,
    environment: "test",
    credential_source: "velexis",
    amadeus_account_id: accountId,
    office_ids: [OFFICE],
    default_office_id: OFFICE,
    queuing_office_id: OFFICE,
    owner_office_id: OFFICE,
    status: "active",
  });
  await setAmadeusConnection(
    { migrator, publisher: { publish: () => Promise.resolve(0) }, keys },
    {
      tenantId,
      environment: "live",
      officeIds: [OWN_OFFICE],
      source: "tenant",
      own: {
        baseUrl: "https://travel.api.amadeus.com",
        clientId: "own-client",
        clientSecret: "own-secret-value",
      },
    },
  );
  velexisSupplyId = await supplyIdOf("test");
  ownSupplyId = await supplyIdOf("live");
  readKey = await issueKey(["console:automation", "bookings:read"]);
  noReadKey = await issueKey(["console:automation", "customers:read"]);
  api = await createTestApp({ database: db, redis });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

const listWith = (key: string) =>
  request(api.server).get("/v1/console/open-cases").set({ "X-Api-Key": key, "X-Velexis-Scope": "console" });

describe("console.bookings.listOpenCases (OBE-176)", () => {
  let paid: Seeded;
  let unknown: Seeded;
  let later: Seeded;

  it("lists the environment's open cases, the nearest deadline first, each deadline H after the capture or the opening", async () => {
    // Listed: captured money without a ticket (deadline: capture + H), a lost order answer (deadline: opening + H), and
    // a later capture whose deadline comes last.
    paid = await seed({
      capturedAt: at(2),
      mark: { kind: "paid_unticketed", at: at(1) },
      supplyId: velexisSupplyId,
    });
    unknown = await seed({ mark: { kind: "order_unknown", at: at(3) } });
    later = await seed({ capturedAt: at(1), mark: { kind: "paid_unticketed", at: at(0.5) } });
    // Not listed: a ticketed booking, a booking refunded in full, an order without a mark, a case of the live
    // environment.
    await seed({ capturedAt: at(5), mark: { kind: "paid_unticketed", at: at(4) }, status: "ticketed" });
    await seed({ capturedAt: at(5), mark: { kind: "paid_unticketed", at: at(4) }, refunded: true });
    await seed({ capturedAt: at(5) });
    await seed({ environment: "live", capturedAt: at(6), mark: { kind: "paid_unticketed", at: at(5) } });

    const res = await listWith(readKey);
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    expectResponseToMatch("consoleListOpenCases", res);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    const deadline = (from: Date) => new Date(from.getTime() + OPEN_CASE_DEADLINE_MS).toISOString();
    expect(res.body).toEqual({
      data: [
        {
          bookingId: unknown.bookingId,
          reference: unknown.reference,
          kind: "order_unknown",
          state: "open",
          openedAt: at(3).toISOString(),
          deadlineAt: deadline(at(3)),
        },
        {
          bookingId: paid.bookingId,
          reference: paid.reference,
          kind: "paid_unticketed",
          state: "open",
          openedAt: at(1).toISOString(),
          deadlineAt: deadline(at(2)),
        },
        {
          bookingId: later.bookingId,
          reference: later.reference,
          kind: "paid_unticketed",
          state: "open",
          openedAt: at(0.5).toISOString(),
          deadlineAt: deadline(at(1)),
        },
      ],
    });
  });

  it("names no supplier, office, supply id or supplier order anywhere in its answer", async () => {
    const res = await listWith(readKey);
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    for (const word of [
      "amadeus",
      "pkfare",
      OFFICE,
      OWN_OFFICE,
      SUPPLIER_ORDER_REF,
      "sup_",
      "supply",
      "Velexis",
    ]) {
      expect(text.toLowerCase(), word).not.toContain(word.toLowerCase());
    }
  });

  it("refuses a caller without bookings:read", async () => {
    const res = await listWith(noReadKey);
    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe("FORBIDDEN");
  });
});

describe("supply.case_opened (OBE-176)", () => {
  let producer: SupplyEventsProducer;
  let queue: Queue;

  beforeAll(() => {
    queue = api.app.get<Queue>(getQueueToken(PLATFORM_TENANT_EVENTS));
    producer = new SupplyEventsProducer(queue, api.app.get(PlatformCache), api.app.get(Clock));
  });

  const report = (
    bookingId: string,
    supplyId: string | null,
    environment: "test" | "live",
    supplier = "amadeus",
  ) =>
    producer.caseOpened({
      tenantId,
      requestId: "supply.paid_unticketed_watch:run:1",
      booking: { id: bookingId, supplier, supplyId, environment },
      kind: "paid_unticketed",
      openedAt: at(1),
      capturedAt: at(2),
    });

  it("publishes one valid message per case of a Velexis source, with its fixed job id", async () => {
    const bookingId = newId("bkg");
    const first = await report(bookingId, velexisSupplyId, "test");
    const second = await report(bookingId, velexisSupplyId, "test");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    const jobs = (await queue.getJobs(["wait", "delayed", "active", "completed", "failed"])).filter(
      (job) =>
        job.name === "supply.case_opened" &&
        (job.data as { payload: { bookingId: string } }).payload.bookingId === bookingId,
    );
    expect(jobs.map((job) => job.id)).toEqual([caseOpenedJobId(tenantId, bookingId, "paid_unticketed")]);
    const data = validateJob("supply.case_opened", jobs[0]?.data);
    expect(data).toMatchObject({
      v: 1,
      name: "supply.case_opened",
      jobId: null,
      tenantId,
      requestId: "supply.paid_unticketed_watch-run-1",
      payload: {
        environment: "test",
        bookingId,
        supplyId: velexisSupplyId,
        kind: "paid_unticketed",
        openedAt: at(1).toISOString(),
        deadlineAt: new Date(at(2).getTime() + OPEN_CASE_DEADLINE_MS).toISOString(),
      },
    });
    expect(Object.keys(data.payload).sort()).toEqual(
      ["bookingId", "deadlineAt", "environment", "kind", "openedAt", "supplyId"].sort(),
    );
  });

  it("publishes none for the OTA's own source, a source that cannot be told, or a booking without a supply id", async () => {
    const before = await queue.getJobCounts();
    expect(await report(newId("bkg"), ownSupplyId, "live")).toBeNull();
    expect(await report(newId("bkg"), velexisSupplyId, "test", "pkfare")).toBeNull();
    expect(await report(newId("bkg"), velexisSupplyId, "live")).toBeNull();
    expect(await report(newId("bkg"), null, "test")).toBeNull();
    expect(await queue.getJobCounts()).toEqual(before);
  });
});

describe("the watch reports the cases it opens (OBE-176, the worker's module graph)", () => {
  /** OBE-110's fake source, as the watch follows it: it tickets later and is paid from a supplier balance. */
  const WATCHED = new FakeAdapter({
    supplier: "pkfare",
    capabilities: {
      ticketing: { issuance: "later", payment: "supplier_balance", ticketNumbersMayBeAbsent: false },
    },
  });
  /** A week ahead, so no real iteration of the schedule (removed at start-up) shares a minute with these runs. */
  const RUN = new Date(NOW + 7 * 24 * HOUR_MS);
  const CAPTURED = new Date(RUN.getTime() - 2 * HOUR_MS);
  const NEXT_DAY = new Date(RUN.getTime() + 24 * HOUR_MS);
  const JOB_WAIT = { timeout: 6000, interval: 20 } as const;
  let worker: INestApplicationContext;
  let maintenance: Queue;
  let events: Queue;
  let clock: FakeClock;
  let velexisSource: { readonly supplyId: string };
  let ownSource: { readonly supplyId: string };

  beforeAll(async () => {
    // Sources of the fake's supplier through X-075's module: one of Velexis's, one of the OTA's own.
    velexisSource = await insertSupplySource(migratorPool, {
      supplierId: WATCHED.supplier,
      environment: "test",
      credentialSource: "velexis",
    });
    ownSource = await insertSupplySource(migratorPool, {
      supplierId: WATCHED.supplier,
      environment: "test",
      credentialSource: "tenant",
      tenantId,
    });
    const config = loadWorkerConfig({
      ...testWorkerVariables(),
      APP_ENV: "test",
      DATABASE_URL: db.urlFor("ota"),
      DATABASE_PROVISIONER_URL: db.urlFor("provisioner"),
      REDIS_URL: redis.url,
    });
    useNextApplicationLoggerOutsideRequests();
    worker = await createWorkerApp(
      WorkerModule.forRoot(config, { logger: createWorkerLogger(config, new MemorySink()) }),
    );
    await worker.init();
    maintenance = worker.get<Queue>(getQueueToken("ota-maintenance"));
    events = worker.get<Queue>(getQueueToken(PLATFORM_TENANT_EVENTS));
    // The file plays the scheduler: no real iteration may run during a test.
    for (const scheduler of await maintenance.getJobSchedulers(0, -1)) {
      await maintenance.removeJobScheduler(scheduler.key);
    }
  }, 30_000);

  afterAll(async () => {
    await worker?.close();
  });

  beforeEach(() => {
    clock = new FakeClock(RUN);
    // restoreMocks undoes both spies after every test.
    vi.spyOn(worker.get(Clock), "now").mockImplementation(() => clock.now());
    const registry = worker.get(SupplyRegistry, { strict: false });
    const registered = registry.adapter.bind(registry);
    vi.spyOn(registry, "adapter").mockImplementation((supplier) =>
      supplier === WATCHED.supplier ? WATCHED : registered(supplier),
    );
  });

  /** The job with this id once the worker finished it, completed. */
  async function finished(id: string): Promise<Job> {
    let found: Job | undefined;
    await vi.waitFor(async () => {
      found = await maintenance.getJob(id);
      expect(found?.finishedOn, `job ${id}: ${found?.failedReason ?? "not finished"}`).toBeDefined();
    }, JOB_WAIT);
    if (found === undefined) {
      throw new Error(`job ${id} not found`);
    }
    expect(await found.getState(), `job ${id}: ${found.failedReason ?? ""}`).toBe("completed");
    return found;
  }

  /** One iteration of the watch due at `at` (the clock set to it): its fan-out, then the tenant's job; its counts. */
  async function runWatch(at: Date): Promise<unknown> {
    clock.set(at);
    const fanOut = await maintenance.add(
      FAN_OUT_JOB,
      { task: PAID_UNTICKETED_WATCH_JOB },
      { prevMillis: at.getTime() },
    );
    await finished(fanOut.id ?? "");
    const job = await finished(tenantJobId(PAID_UNTICKETED_WATCH_JOB, tenantId, minuteBucket(at)));
    const result = job.returnvalue as TenantJobResult;
    return result.outcome === "done" ? result.counts : result;
  }

  /** The `supply.case_opened` jobs of a booking on `platform-tenant-events`. */
  const reportsOf = async (bookingId: string): Promise<Job[]> =>
    (await events.getJobs(["wait", "delayed", "active", "completed", "failed"])).filter(
      (job) =>
        job.name === "supply.case_opened" &&
        (job.data as { payload: { bookingId: string } }).payload.bookingId === bookingId,
    );

  it("publishes supply.case_opened once for a case it opens on a Velexis source, and none for the OTA's own source", async () => {
    const velexis = await seed({
      supplier: WATCHED.supplier,
      supplyId: velexisSource.supplyId,
      capturedAt: CAPTURED,
    });
    const own = await seed({
      supplier: WATCHED.supplier,
      supplyId: ownSource.supplyId,
      capturedAt: CAPTURED,
    });

    // The run opens both cases; only the Velexis one is reported, after its commit.
    expect(await runWatch(RUN)).toEqual({ cases: 2, opened: 2, alerts: 2 });
    const reports = await reportsOf(velexis.bookingId);
    expect(reports.map((job) => job.id)).toEqual([
      caseOpenedJobId(tenantId, velexis.bookingId, "paid_unticketed"),
    ]);
    expect(validateJob("supply.case_opened", reports[0]?.data)).toMatchObject({
      jobId: null,
      tenantId,
      payload: {
        environment: "test",
        bookingId: velexis.bookingId,
        supplyId: velexisSource.supplyId,
        kind: "paid_unticketed",
        openedAt: RUN.toISOString(),
        deadlineAt: new Date(CAPTURED.getTime() + OPEN_CASE_DEADLINE_MS).toISOString(),
      },
    });
    expect(await reportsOf(own.bookingId)).toEqual([]);

    // The next UTC day alerts both again, but opens nothing, so nothing more is reported.
    expect(await runWatch(NEXT_DAY)).toEqual({ cases: 2, opened: 0, alerts: 2 });
    expect((await reportsOf(velexis.bookingId)).map((job) => job.id)).toEqual([
      caseOpenedJobId(tenantId, velexis.bookingId, "paid_unticketed"),
    ]);
    expect(await reportsOf(own.bookingId)).toEqual([]);
  });
});
