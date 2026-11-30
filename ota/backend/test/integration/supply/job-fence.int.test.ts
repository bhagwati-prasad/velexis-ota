// The supplier fence of the Amadeus retry and reconciliation jobs (OBE-145; multi-supplier plan §4.9, plan key BM3-04,
// "Each background job query names the supplier it serves": the Amadeus retry and reconciliation jobs select Amadeus
// rows only, and a database CHECK and fence tests hold this; ADR-0030 items 4 and 5; OADR-0019 item 2) against
// PostgreSQL 16, with a booking of the fake source (test/supply/fake-adapter.ts) beside Amadeus bookings, each
// inserted through tenantTx as velexis_ota_app in a state these queries select: ticketing due (`pending` with its
// retry time reached), a failed attempt (`failed` with its retry time reached), an abandoned claim (`in_progress`,
// older than the claim's TTL), and `pending` with and without a reconciliation window.
//   - On a schema of this release the CHECK `bookings_supplier_fence_ck` (tenant migration 0010) refuses every write
//     that gives a booking of the fake source an Amadeus order id, a retry time or a window, the issuance after a
//     late capture included. The ticketing scan (TicketingRepository.dueBookingIds), the reconcile scan's adoption of
//     stale claims (ReconcileRepository.adoptStaleClaims) and its bookings to decide (ReconcileRepository.dueBookingIds)
//     take only the Amadeus bookings, and the scans end to end (TicketingScan, ReconcileScan) queue, adopt and decide
//     no booking of the fake source.
//   - On a schema at the previous version (before 0010, as during the deploy fan-out), where no CHECK holds the fence,
//     the Amadeus predicates of the three queries alone keep the fake source's bookings out, even with a list that
//     names the fake source: the ticketing scan's retry branch, the adoption and the bookings to decide never take
//     them. (The abandoned-claim branch of the ticketing scan keeps OBE-126's list alone: with its job's own list it
//     never takes them either.)
// A query that writes (the adoption, the issuance) runs in a transaction that is rolled back, so every test reads the
// same rows; the scans end to end run on schemas of their own. No platform row is needed: the scans get a tenant
// value, and their queue, recorder, logger and staff recipients are doubles. The file runs on its own clone of the
// @velexis/testing template.
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPool,
  createTenantDb,
  tenantTx,
  type Insertable,
  type TenantDatabase,
  type TenantDb,
} from "@velexis/db";
import { migrateTenantSchema } from "@velexis/db/migrate";
import {
  createTestDatabase,
  FakeClock,
  TEST_DATABASE_DROP_BUDGET_MS,
  type TestDatabase,
} from "@velexis/testing";
import type { Job, Queue } from "bullmq";
import type { PinoLogger } from "nestjs-pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { BookingsRepository } from "../../../src/bookings/bookings.repository";
import { CancellationRepository } from "../../../src/bookings/cancellation.service";
import type { OrderRecorder } from "../../../src/bookings/order-recorder";
import { ReconcileScan } from "../../../src/bookings/reconcile.processor";
import {
  RECONCILE_SCAN_JOB,
  RECONCILE_SUPPLIERS,
  ReconcileRepository,
} from "../../../src/bookings/reconcile.service";
import { StaffAlerts } from "../../../src/bookings/staff-alerts";
import { amadeusOrderColumns } from "../../../src/bookings/supplier-order";
import { TICKETING_SCAN_JOB, TicketingScan } from "../../../src/bookings/ticketing.processor";
import { TICKETING_SUPPLIERS, TicketingRepository } from "../../../src/bookings/ticketing.service";
import type { Clock } from "../../../src/common/clock";
import { newId } from "../../../src/common/ids";
import { minuteBucket, tenantJob } from "../../../src/jobs/fan-out";
import type { StaffAlertInput, StaffRecipients } from "../../../src/notifications/staff-recipients";
import { PaymentsRepository } from "../../../src/payments/payments.repository";
import { TENANT_MIGRATIONS_DIR } from "../../../src/provisioning/provisioning.service";
import type { PlatformTenant } from "../../../src/tenancy/platform-read.types";
import type { TenantTransaction, TenantTx } from "../../../src/tenancy/tenant-tx";
import { FakeAdapter } from "../../supply/fake-adapter";

/** The fake source's supplier (test/supply/fake-adapter.ts): a supplier with an adapter in the tests only. */
const FAKE = new FakeAdapter().supplier;
/** The lists a caller could pass to widen a query to the fake source. */
const WIDENING = [[FAKE], ["amadeus", FAKE]] as const;
const CONSTRAINT = "bookings_supplier_fence_ck";
/** SQLSTATE check_violation. */
const CHECK_VIOLATION = "23514";

/** The scans' instant. */
const NOW = new Date("2027-03-10T12:00:00.000Z");
const DEPARTURE = new Date(NOW.getTime() + 30 * 24 * 60 * 60_000);
const minutes = (count: number): Date => new Date(NOW.getTime() + count * 60_000);

type BookingInsert = Insertable<TenantDatabase["bookings"]>;

const quietPoolLogger = { error: (): void => undefined };
const ROLLBACK = new Error("rolled back by the test");

let db: TestDatabase;
let otaPool: ReturnType<typeof createPool>;
/** velexis_ota_app through tenantTx: the application's access to tenant rows. */
let app: TenantDb;
const folders: string[] = [];

const ticketing = new TicketingRepository();
const reconcile = new ReconcileRepository();
const payments = new PaymentsRepository();

beforeAll(async () => {
  db = await createTestDatabase();
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-app",
    logger: quietPoolLogger,
    max: 2,
  });
  app = createTenantDb(otaPool, { appEnv: "test" });
}, 60_000);

afterAll(async () => {
  await otaPool?.end();
  await Promise.all(folders.map((dir) => rm(dir, { recursive: true, force: true })));
  await db?.drop();
}, TEST_DATABASE_DROP_BUDGET_MS);

// ---- Schemas ----------------------------------------------------------------------------------------------------

/** The release's tenant files before 0010: a schema at the previous version, without the CHECK. */
async function previousReleaseFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe145-fence-"));
  folders.push(dir);
  for (const file of await readdir(TENANT_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < "0010_") {
      await copyFile(join(TENANT_MIGRATIONS_DIR, file), join(dir, file));
    }
  }
  return dir;
}

/** Provisions `schema` as the OTA worker does (velexis_provisioner, `create`), with this release's files or `dir`. */
const provision = (schema: string, dir = TENANT_MIGRATIONS_DIR) =>
  migrateTenantSchema({ schema, dir, url: db.urlFor("provisioner"), create: true });

/** `fn` in a tenant transaction of `schema` that is rolled back: a query that writes leaves the rows as they were. */
async function rolledBack<T>(schema: string, fn: (trx: TenantTransaction) => Promise<T>): Promise<T> {
  let result: { value: T } | undefined;
  try {
    await tenantTx(app, schema, async (trx) => {
      result = { value: await fn(trx) };
      throw ROLLBACK;
    });
  } catch (error) {
    if (error !== ROLLBACK) {
      throw error;
    }
  }
  if (result === undefined) {
    throw new Error("the rolled-back transaction gave no result");
  }
  return result.value;
}

// ---- Rows -------------------------------------------------------------------------------------------------------

/** A booking of `supplier` with what every booking needs and its supplier order; `overrides` set its state. */
function booking(supplier: string, overrides: Partial<BookingInsert>): BookingInsert {
  const order =
    supplier === "amadeus"
      ? amadeusOrderColumns(`ORD-${newId("bkg")}`)
      : { supplier_order_ref: `fake-order-${newId("bkg")}` };
  return {
    id: newId("bkg"),
    environment: "test",
    reference: newBookingReference(),
    status: "confirmed",
    ticketing_status: "pending",
    supplier,
    first_departure_at: DEPARTURE,
    last_arrival_at: new Date(DEPARTURE.getTime() + 3 * 60 * 60_000),
    currency: "EUR",
    net_amount: "400.00",
    total_amount: "440.00",
    amount_paid: "440.00",
    contact_email: "traveller@example.com",
    lead_last_name: "SAMPLE",
    ...order,
    ...overrides,
  };
}

/** The states these queries select, by name. */
const STATES = {
  /** Ticketing due: `pending`, its retry time a minute ago. */
  ticketingDue: { ticketing_status: "pending", ticketing_next_attempt_at: minutes(-1) },
  /** A failed attempt whose retry time has come. */
  failedAttempt: {
    ticketing_status: "failed",
    ticketing_attempts: 1,
    ticketing_last_attempt_at: minutes(-30),
    ticketing_next_attempt_at: minutes(-1),
    ticketing_error_code: "SUPPLIER_ERROR",
  },
  /** A claim that a worker abandoned: `in_progress`, older than the claim's TTL (5 minutes). */
  abandonedClaim: {
    ticketing_status: "in_progress",
    ticketing_attempts: 1,
    ticketing_last_attempt_at: minutes(-10),
  },
  /** `pending` with a window: the reconciliation still has to decide it (the order sent five minutes ago). */
  pendingWithWindow: {
    status: "pending",
    amount_paid: "0.00",
    create_order_started_at: minutes(-5),
    reconcile_until: minutes(10),
  },
  /** `pending` without a window: a stale claim (its create-order attempt started three minutes ago). */
  pendingWithoutWindow: {
    status: "pending",
    amount_paid: "0.00",
    create_order_started_at: minutes(-3),
    reconcile_until: null,
  },
} satisfies Record<string, Partial<BookingInsert>>;
type State = keyof typeof STATES;
const ALL_STATES = Object.keys(STATES) as State[];
/** The states that hold a retry time or a window: what the CHECK refuses on the fake source's booking. */
const FENCED_STATES: readonly State[] = ["ticketingDue", "failedAttempt", "pendingWithWindow"];

/** The ids of the bookings of one schema: per supplier, per state. */
type Seeded = Record<"amadeus" | "fake", Partial<Record<State, string>>>;

/** Inserts a booking of Amadeus in every state and one of the fake source in every state of `fakeStates`. */
async function seed(schema: string, fakeStates: readonly State[]): Promise<Seeded> {
  const seeded: Seeded = { amadeus: {}, fake: {} };
  const rows: BookingInsert[] = [];
  for (const state of ALL_STATES) {
    const row = booking("amadeus", STATES[state]);
    seeded.amadeus[state] = row.id;
    rows.push(row);
  }
  for (const state of fakeStates) {
    const row = booking(FAKE, STATES[state]);
    seeded.fake[state] = row.id;
    rows.push(row);
  }
  await tenantTx(app, schema, (trx) => trx.insertInto("bookings").values(rows).execute());
  return seeded;
}

const idsOf = (group: Partial<Record<State, string>>, states: readonly State[]): string[] =>
  states.flatMap((state) => {
    const id = group[state];
    return id === undefined ? [] : [id];
  });
const sorted = (values: readonly string[]): string[] => [...values].sort();

// ---- The three queries ------------------------------------------------------------------------------------------

/** The three fenced queries on `schema`, each with `suppliers` (or its job's own list when `undefined`). */
function fencedQueries(schema: string) {
  return {
    "the ticketing scan": (suppliers?: readonly string[]) =>
      tenantTx(app, schema, (trx) =>
        ticketing.dueBookingIds(trx, {
          now: NOW,
          paidOnly: false,
          limit: 100,
          ...(suppliers === undefined ? {} : { suppliers }),
        }),
      ),
    "the reconcile scan's adoption of stale claims": (suppliers?: readonly string[]) =>
      rolledBack(schema, async (trx) =>
        (
          await reconcile.adoptStaleClaims(trx, {
            now: NOW,
            limit: 100,
            ...(suppliers === undefined ? {} : { suppliers }),
          })
        ).map((claim) => claim.id),
      ),
    "the reconcile scan's bookings to decide": (suppliers?: readonly string[]) =>
      tenantTx(app, schema, (trx) =>
        reconcile.dueBookingIds(trx, {
          now: NOW,
          limit: 100,
          ...(suppliers === undefined ? {} : { suppliers }),
        }),
      ),
  };
}
type QueryName = keyof ReturnType<typeof fencedQueries>;
const QUERY_NAMES: readonly QueryName[] = [
  "the ticketing scan",
  "the reconcile scan's adoption of stale claims",
  "the reconcile scan's bookings to decide",
];

/** The states each query takes, by its own rule (any supplier). */
const TAKES: Record<QueryName, readonly State[]> = {
  "the ticketing scan": ["ticketingDue", "failedAttempt", "abandonedClaim"],
  "the reconcile scan's adoption of stale claims": ["pendingWithoutWindow"],
  "the reconcile scan's bookings to decide": ["pendingWithWindow"],
};
/** The states of each query that its Amadeus predicate fences (the ticketing scan's retry branch). */
const FENCED_BY_PREDICATE: Record<QueryName, readonly State[]> = {
  "the ticketing scan": ["ticketingDue", "failedAttempt"],
  "the reconcile scan's adoption of stale claims": ["pendingWithoutWindow"],
  "the reconcile scan's bookings to decide": ["pendingWithWindow"],
};

// ---- The scans end to end ---------------------------------------------------------------------------------------

const tenant = { id: newId("ten"), defaultLocale: "en-GB", status: "active" } as PlatformTenant;

/** The ids of the bookings a queue double was given (`addBulk`). */
const queuedIds = (queue: { addBulk: ReturnType<typeof vi.fn> }): string[] =>
  (queue.addBulk.mock.calls as unknown as [Array<{ data: { bookingId: string } }>][]).flatMap(([jobs]) =>
    jobs.map((added) => added.data.bookingId),
  );

/** TicketingScan and ReconcileScan on the real repositories and `schema`, with doubles around them, run once at NOW. */
async function runScans(schema: string) {
  const tx = {
    run: <T>(fn: (trx: TenantTransaction) => Promise<T>) => tenantTx(app, schema, fn),
  } as unknown as TenantTx;
  const clock = new FakeClock(NOW) as unknown as Clock;
  const ticketingQueue = { addBulk: vi.fn(() => Promise.resolve([])) };
  const bookingsQueue = { addBulk: vi.fn(() => Promise.resolve([])) };
  const recorder = { event: vi.fn(() => Promise.resolve()) };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const enqueue = vi.fn((_trx: TenantTransaction, _input: StaffAlertInput) =>
    Promise.resolve({ queued: true, recipients: [] }),
  );
  const alerts = new StaffAlerts(
    { enqueue } as unknown as StaffRecipients,
    { adminUrl: "https://admin.example.test" },
    logger as unknown as PinoLogger,
  );
  const ticketingScan = new TicketingScan(tx, ticketing, clock, ticketingQueue as unknown as Queue);
  const reconcileScan = new ReconcileScan(
    tx,
    reconcile,
    recorder as unknown as OrderRecorder,
    new CancellationRepository(),
    clock,
    bookingsQueue as unknown as Queue,
    logger as unknown as PinoLogger,
    new BookingsRepository(),
    alerts,
  );
  const jobOf = (name: string) => {
    const spec = tenantJob(name, tenant.id, minuteBucket(NOW));
    return { id: spec.opts.jobId, name: spec.name, data: spec.data, opts: spec.opts } as unknown as Job;
  };
  await ticketingScan.run(tenant, jobOf(TICKETING_SCAN_JOB));
  await reconcileScan.run(tenant, jobOf(RECONCILE_SCAN_JOB));
  const adopted = (recorder.event.mock.calls as unknown as [TenantTransaction, string][]).map(([, id]) => id);
  return { ticketed: queuedIds(ticketingQueue), reconciled: queuedIds(bookingsQueue), adopted };
}

/** The window and the retry time of booking `id` in `schema`. */
const fencedColumnsOf = (schema: string, id: string) =>
  tenantTx(app, schema, (trx) =>
    trx
      .selectFrom("bookings")
      .select(["amadeus_order_id", "ticketing_next_attempt_at", "reconcile_until"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );

/** The SQLSTATE and constraint of the error that `promise` fails with. */
async function refusal(
  promise: Promise<unknown>,
): Promise<{ code: string | undefined; constraint: string | undefined }> {
  const error = (await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )) as { code?: string; constraint?: string } | undefined;
  expect(error, "the write was expected to fail").toBeInstanceOf(Error);
  return { code: error?.code, constraint: error?.constraint };
}

// ---- Tests: a schema of this release ------------------------------------------------------------------------------

describe("the supplier fence on a schema of this release, with bookings_supplier_fence_ck (OBE-145)", () => {
  const schema = "tenant_obe145_fence";
  /** The fake source's bookings in the states the CHECK allows: an abandoned claim, `pending` without a window. */
  const fakeStates: readonly State[] = ["abandonedClaim", "pendingWithoutWindow"];
  let seeded: Seeded;
  /** A confirmed booking of the fake source that waits for its issuance after a late capture (no retry time yet). */
  let awaitingIssuance: string;

  beforeAll(async () => {
    await provision(schema);
    seeded = await seed(schema, fakeStates);
    const row = booking(FAKE, { ticketing_status: "pending", ticketing_requested_at: null });
    awaitingIssuance = row.id;
    await tenantTx(app, schema, (trx) => trx.insertInto("bookings").values(row).execute());
  }, 60_000);

  it.each(FENCED_STATES)(
    "[OBE-145 AC1] refuses a booking of the fake source in the state %s: the write fails on the CHECK",
    async (state) => {
      expect(
        await refusal(
          tenantTx(app, schema, (trx) =>
            trx.insertInto("bookings").values(booking(FAKE, STATES[state])).execute(),
          ),
        ),
      ).toEqual({ code: CHECK_VIOLATION, constraint: CONSTRAINT });
    },
  );

  it("[OBE-145 AC1] refuses an Amadeus order id, a retry time or a window given to a booking of the fake source, the issuance after a late capture included", async () => {
    const fakeIds = [...idsOf(seeded.fake, fakeStates), awaitingIssuance];
    const writes: Partial<BookingInsert>[] = [
      { amadeus_order_id: "eJzTd9f3NotTheFake" },
      { ticketing_next_attempt_at: NOW },
      // A window needs the create-order attempt's start (bookings_reconcile_ck of 0002).
      { reconcile_until: minutes(15), create_order_started_at: minutes(-1) },
    ];
    for (const id of fakeIds) {
      for (const set of writes) {
        expect(
          await refusal(
            tenantTx(app, schema, (trx) =>
              trx.updateTable("bookings").set(set).where("id", "=", id).execute(),
            ),
          ),
          `${id} ${Object.keys(set).join()}`,
        ).toEqual({ code: CHECK_VIOLATION, constraint: CONSTRAINT });
      }
    }
    // The issuance after a late capture, given a list that names the fake source, would make the booking due for the
    // ticketing retries: the CHECK refuses it.
    expect(
      await refusal(
        rolledBack(schema, (trx) => payments.requestIssuanceAfterPayment(trx, awaitingIssuance, NOW, [FAKE])),
      ),
    ).toEqual({ code: CHECK_VIOLATION, constraint: CONSTRAINT });
    // Nothing was written.
    for (const id of fakeIds) {
      expect(await fencedColumnsOf(schema, id)).toEqual({
        amadeus_order_id: null,
        ticketing_next_attempt_at: null,
        reconcile_until: null,
      });
    }
  });

  it.each(QUERY_NAMES)(
    "[OBE-145 AC2] %s takes the Amadeus bookings and never one of the fake source, with its job's list and with a list that names the fake source",
    async (name) => {
      const query = fencedQueries(schema)[name];
      const fakeIds = idsOf(seeded.fake, fakeStates);
      const amadeus = idsOf(seeded.amadeus, TAKES[name]);

      expect(sorted(await query())).toEqual(sorted(amadeus));
      // The Amadeus predicate: a list that names the fake source does not widen the fenced states.
      for (const list of WIDENING) {
        const ids = await query(list);
        for (const id of idsOf(seeded.fake, FENCED_BY_PREDICATE[name])) {
          expect(ids, `${name} with ${JSON.stringify(list)}`).not.toContain(id);
        }
      }
      for (const id of fakeIds) {
        expect(await query(), name).not.toContain(id);
      }
    },
  );

  it("[OBE-145 AC2] the reconcile scan's adoption leaves the fake source's stale claim alone even with a list that names it: no window is written", async () => {
    const stale = seeded.fake.pendingWithoutWindow ?? "";
    for (const list of WIDENING) {
      const adopted = await rolledBack(schema, async (trx) => {
        const claims = await reconcile.adoptStaleClaims(trx, { now: NOW, limit: 100, suppliers: list });
        return {
          ids: claims.map((claim) => claim.id),
          row: await trx
            .selectFrom("bookings")
            .select("reconcile_until")
            .where("id", "=", stale)
            .executeTakeFirstOrThrow(),
        };
      });
      expect(adopted.ids).not.toContain(stale);
      if (list.includes("amadeus")) {
        expect(adopted.ids).toContain(seeded.amadeus.pendingWithoutWindow);
      }
      expect(adopted.row.reconcile_until).toBeNull();
    }
  });

  it("[OBE-145 AC2] the ticketing and reconcile scans end to end retry, adopt and reconcile no booking of the fake source", async () => {
    const scanSchema = "tenant_obe145_fence_scan";
    await provision(scanSchema);
    const scanned = await seed(scanSchema, fakeStates);

    const { ticketed, reconciled, adopted } = await runScans(scanSchema);

    expect(sorted(ticketed)).toEqual(sorted(idsOf(scanned.amadeus, TAKES["the ticketing scan"])));
    expect(adopted).toEqual([scanned.amadeus.pendingWithoutWindow]);
    // The adopted claim and the booking to decide are queued; no booking of the fake source is.
    expect(sorted(reconciled)).toEqual(
      sorted([scanned.amadeus.pendingWithoutWindow ?? "", scanned.amadeus.pendingWithWindow ?? ""]),
    );
    for (const id of idsOf(scanned.fake, fakeStates)) {
      expect(ticketed).not.toContain(id);
      expect(reconciled).not.toContain(id);
      expect(adopted).not.toContain(id);
      expect(await fencedColumnsOf(scanSchema, id)).toMatchObject({
        reconcile_until: null,
        ticketing_next_attempt_at: null,
      });
    }
  });
});

// ---- Tests: a schema at the previous version, without the CHECK ---------------------------------------------------

describe("the Amadeus predicates alone on a schema at the previous version, before 0010 (OBE-145)", () => {
  const schema = "tenant_obe145_prev";
  let seeded: Seeded;

  beforeAll(async () => {
    await provision(schema, await previousReleaseFolder());
    // Without the CHECK, the fake source's bookings can hold every state, the fenced ones included.
    seeded = await seed(schema, ALL_STATES);
  }, 60_000);

  it("[OBE-145 AC2] the jobs' lists name Amadeus alone", () => {
    expect(TICKETING_SUPPLIERS).toEqual(["amadeus"]);
    expect(RECONCILE_SUPPLIERS).toEqual(["amadeus"]);
  });

  it.each(QUERY_NAMES)(
    "[OBE-145 AC2] %s takes no booking of the fake source in the states its Amadeus predicate fences, whatever list a caller passes",
    async (name) => {
      const query = fencedQueries(schema)[name];
      const amadeus = idsOf(seeded.amadeus, TAKES[name]);

      // With its job's own list: the Amadeus bookings and no booking of the fake source, in any state.
      expect(sorted(await query())).toEqual(sorted(amadeus));
      // With a list that names the fake source: still none of the fake source's bookings in the fenced states.
      for (const list of WIDENING) {
        const ids = await query(list);
        for (const id of idsOf(seeded.fake, FENCED_BY_PREDICATE[name])) {
          expect(ids, `${name} with ${JSON.stringify(list)}`).not.toContain(id);
        }
        if (list.includes("amadeus")) {
          for (const id of idsOf(seeded.amadeus, FENCED_BY_PREDICATE[name])) {
            expect(ids, `${name} with ${JSON.stringify(list)}`).toContain(id);
          }
        }
      }
    },
  );

  it("[OBE-145 AC2] the ticketing and reconcile scans end to end retry, adopt and reconcile no booking of the fake source", async () => {
    const scanSchema = "tenant_obe145_prev_scan";
    await provision(scanSchema, await previousReleaseFolder());
    const scanned = await seed(scanSchema, ALL_STATES);

    const { ticketed, reconciled, adopted } = await runScans(scanSchema);

    expect(sorted(ticketed)).toEqual(sorted(idsOf(scanned.amadeus, TAKES["the ticketing scan"])));
    expect(adopted).toEqual([scanned.amadeus.pendingWithoutWindow]);
    expect(sorted(reconciled)).toEqual(
      sorted([scanned.amadeus.pendingWithoutWindow ?? "", scanned.amadeus.pendingWithWindow ?? ""]),
    );
    for (const id of idsOf(scanned.fake, ALL_STATES)) {
      expect(ticketed).not.toContain(id);
      expect(reconciled).not.toContain(id);
      expect(adopted).not.toContain(id);
    }
    // The fake source's stale claim got no window.
    expect(
      (await fencedColumnsOf(scanSchema, scanned.fake.pendingWithoutWindow ?? "")).reconcile_until,
    ).toBeNull();
  });
});
