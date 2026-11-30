// The five booking job queries select by `bookings.supplier` (OBE-126; multi-supplier plan §4.1 and §4.9, plan key
// E3-03, "Each background job query names the supplier it serves"; ADR-0030 items 4 and 13; OADR-0019 items 2 and 8)
// against PostgreSQL 16:
//   - the ticketing scan (TicketingRepository.dueBookingIds), the sync scan (BookingSyncRepository.dueBookingIds), the
//     reconcile scan with its adoption of stale claims (ReconcileRepository.adoptStaleClaims and dueBookingIds), the
//     undecided cancellations (cancellation-state.ts `undecidedFlags`) and the issuance after a late capture
//     (PaymentsRepository.requestIssuanceAfterPayment) each take the bookings of their job's list only (Amadeus alone
//     today), a query parameter: with the fake source's list they take the fake source's bookings and no other;
//   - where a query tests for an order it uses OBE-125's rule (`hasSupplierOrderSql`): an Amadeus booking with only
//     `amadeus_order_id` has one, a booking of another supplier with only `amadeus_order_id` has none;
//   - a booking whose supplier has no registered adapter is returned by none of them; the reconcile scan's own query
//     (ReconcileRepository.unknownSourceBookings) lists such bookings that are not final, and the scan logs each at
//     error level with its id and stored value only and alerts the staff once per booking and UTC day.
// Every booking is inserted through tenantTx as velexis_ota_app, in the state each query selects; a query that writes
// (the adoption, the issuance) runs in a transaction that is rolled back, so every test reads the same rows. The file
// runs on its own clone of the @velexis/testing template, with schemas of its own.
// 2026-11-29 (OBE-145): tenant migration 0010 adds the CHECK bookings_supplier_fence_ck, which refuses an Amadeus order
// id, a ticketing retry time or a reconciliation window on a booking of another supplier, the states that the fake
// source's and the unknown source's bookings of these tests hold. So the schemas of this file are provisioned at the
// version before 0010 (the release's files before it), as a schema is during the deploy fan-out, and every row and
// assertion stays. Three queries carry an Amadeus predicate since OBE-145 (the ticketing scan's retry branch, the
// adoption and the bookings to decide), so a list that names the fake source takes none of its bookings there: that
// expected answer changed by design (`expected`). job-fence.int.test.ts tests the fence itself.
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
import { BOOKING_SYNC_SUPPLIERS, BookingSyncRepository } from "../../../src/bookings/booking-sync.service";
import { BookingsRepository } from "../../../src/bookings/bookings.repository";
import { CANCELLATION_CHECK_SUPPLIERS, undecidedFlags } from "../../../src/bookings/cancellation-state";
import { CancellationRepository } from "../../../src/bookings/cancellation.service";
import type { OrderRecorder } from "../../../src/bookings/order-recorder";
import { RECONCILE_SCAN_BATCH, ReconcileScan } from "../../../src/bookings/reconcile.processor";
import {
  RECONCILE_SCAN_JOB,
  RECONCILE_SUPPLIERS,
  ReconcileRepository,
  reconcileJob,
  unknownSourceAlertReason,
} from "../../../src/bookings/reconcile.service";
import { STAFF_ALERT_TEMPLATE, StaffAlerts } from "../../../src/bookings/staff-alerts";
import { amadeusOrderColumns } from "../../../src/bookings/supplier-order";
import { TICKETING_SUPPLIERS, TicketingRepository } from "../../../src/bookings/ticketing.service";
import type { Clock } from "../../../src/common/clock";
import { newId } from "../../../src/common/ids";
import { minuteBucket, tenantJob } from "../../../src/jobs/fan-out";
import type { StaffAlertInput, StaffRecipients } from "../../../src/notifications/staff-recipients";
import {
  ISSUANCE_AFTER_PAYMENT_SUPPLIERS,
  PaymentsRepository,
} from "../../../src/payments/payments.repository";
import { TENANT_MIGRATIONS_DIR } from "../../../src/provisioning/provisioning.service";
import { REGISTERED_SUPPLIERS } from "../../../src/supply/registry/supply-registry";
import type { PlatformTenant } from "../../../src/tenancy/platform-read.types";
import type { TenantTransaction, TenantTx } from "../../../src/tenancy/tenant-tx";
import { FakeAdapter } from "../../supply/fake-adapter";

/** The fake source's supplier (test/supply/fake-adapter.ts): a supplier with an adapter in the tests only. */
const FAKE = new FakeAdapter().supplier;
/** A supplier that no adapter serves: an unknown source. Made up for the test. */
const UNKNOWN = "acme-gds";
/** The world of these tests, where the fake source's adapter is registered beside Amadeus. */
const WITH_FAKE = ["amadeus", FAKE] as const;

/** The scans' instant: a fixed day, so the alert's UTC day is known. */
const NOW = new Date("2027-03-10T12:00:00.000Z");
const DEPARTURE = new Date(NOW.getTime() + 30 * 24 * 60 * 60_000);
const minutes = (count: number): Date => new Date(NOW.getTime() + count * 60_000);

type BookingInsert = Insertable<TenantDatabase["bookings"]>;

const quietPoolLogger = { error: (): void => undefined };
const ROLLBACK = new Error("rolled back by the test");

let db: TestDatabase;
let otaPool: ReturnType<typeof createPool>;
const folders: string[] = [];
/** velexis_ota_app through tenantTx: the application's access to tenant rows. */
let app: TenantDb;

const ticketing = new TicketingRepository();
const sync = new BookingSyncRepository();
const reconcile = new ReconcileRepository();
const payments = new PaymentsRepository();
const bookingsRepository = new BookingsRepository();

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

/** The release's tenant files before 0010 (OBE-145): a schema without the CHECK bookings_supplier_fence_ck. */
async function folderBefore0010(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "velexis-obe126-before-0010-"));
  folders.push(dir);
  for (const file of await readdir(TENANT_MIGRATIONS_DIR)) {
    if (file.endsWith(".sql") && file < "0010_") {
      await copyFile(join(TENANT_MIGRATIONS_DIR, file), join(dir, file));
    }
  }
  return dir;
}

/**
 * Provisions `schema` as the OTA worker does (velexis_provisioner, `create`), with the release's files before 0010
 * (see the file header).
 */
const provision = async (schema: string) =>
  migrateTenantSchema({ schema, dir: await folderBefore0010(), url: db.urlFor("provisioner"), create: true });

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

/** A booking row with what every booking needs; `overrides` set the state and the source. */
function booking(overrides: Partial<BookingInsert> & Pick<BookingInsert, "supplier">): BookingInsert {
  return {
    id: newId("bkg"),
    environment: "test",
    reference: newBookingReference(),
    status: "confirmed",
    ticketing_status: "pending",
    first_departure_at: DEPARTURE,
    last_arrival_at: new Date(DEPARTURE.getTime() + 3 * 60 * 60_000),
    currency: "EUR",
    net_amount: "400.00",
    total_amount: "440.00",
    contact_email: "traveller@example.com",
    lead_last_name: "SAMPLE",
    ...overrides,
  };
}

/**
 * A `confirmed` booking that every query of a confirmed booking selects: its ticketing retry due (`pending`, the next
 * attempt a minute ago, never asked after a payment), never synchronised or claimed, the trip ahead, changed an hour
 * ago, and (written by `seed`) a cancellation flag ten minutes old. `order` gives its order columns.
 */
function confirmed(supplier: string, order: Partial<BookingInsert>): BookingInsert {
  return booking({
    supplier,
    status: "confirmed",
    ticketing_status: "pending",
    ticketing_next_attempt_at: minutes(-1),
    ticketing_requested_at: null,
    last_synced_at: null,
    sync_claimed_at: null,
    updated_at: minutes(-60),
    ...order,
  });
}

/** A `pending` booking whose create-order claim is stale (no `reconcile_until`, started three minutes ago). */
const staleClaim = (supplier: string): BookingInsert =>
  booking({ supplier, status: "pending", create_order_started_at: minutes(-3), reconcile_until: null });

/** A `pending` booking the reconciliation still has to decide (its window open, the order sent five minutes ago). */
const reconciling = (supplier: string): BookingInsert =>
  booking({
    supplier,
    status: "pending",
    create_order_started_at: minutes(-5),
    reconcile_until: minutes(10),
  });

/** The bookings of one schema, by role. */
interface Seeded {
  readonly confirmed: {
    /** Amadeus, the order in both columns (what both writers store since OBE-125). */
    readonly amadeus: string;
    /** Amadeus, the order in `amadeus_order_id` only (a row of the previous release). */
    readonly amadeusLegacy: string;
    /** The fake source, its order in `supplier_order_ref`. */
    readonly fake: string;
    /** The fake source with only `amadeus_order_id`: no order by the rule (another supplier never falls back). */
    readonly fakeWithoutOrder: string;
    /** An unknown source, its order in `supplier_order_ref`. */
    readonly unknown: string;
  };
  readonly stale: { readonly amadeus: string; readonly fake: string; readonly unknown: string };
  readonly reconciling: { readonly amadeus: string; readonly fake: string; readonly unknown: string };
  /** Final bookings of the unknown source: cancelled and failed. */
  readonly finalUnknown: readonly string[];
}

/**
 * The creation of the unknown source's three bookings that are not final: the stale claim's the oldest, then the
 * reconciling one's, then the confirmed one's. Their ids sort the other way and their inserts come in a third order,
 * so only `created_at` gives the order that `unknownSourceBookings` answers.
 */
const unknownCreated = (hoursAgo: number, idMinutesAgo: number): Partial<BookingInsert> => ({
  id: newId("bkg", minutes(-idMinutesAgo)),
  created_at: minutes(-hoursAgo * 60),
});

/** Inserts the bookings of `Seeded` into `schema`, with the cancellation flag of each confirmed one. */
async function seed(schema: string): Promise<Seeded> {
  const rows = {
    confirmed: {
      amadeus: confirmed("amadeus", amadeusOrderColumns(`ORD-${newId("bkg")}`)),
      amadeusLegacy: confirmed("amadeus", { amadeus_order_id: `ORD-${newId("bkg")}` }),
      fake: confirmed(FAKE, { supplier_order_ref: `fake-order-${newId("bkg")}` }),
      fakeWithoutOrder: confirmed(FAKE, { amadeus_order_id: `ORD-${newId("bkg")}` }),
      unknown: confirmed(UNKNOWN, {
        supplier_order_ref: `acme-order-${newId("bkg")}`,
        ...unknownCreated(3, 3),
      }),
    },
    stale: {
      amadeus: staleClaim("amadeus"),
      fake: staleClaim(FAKE),
      unknown: { ...staleClaim(UNKNOWN), ...unknownCreated(5, 1) },
    },
    reconciling: {
      amadeus: reconciling("amadeus"),
      fake: reconciling(FAKE),
      unknown: { ...reconciling(UNKNOWN), ...unknownCreated(4, 2) },
    },
    finalUnknown: [
      booking({ supplier: UNKNOWN, status: "cancelled", cancelled_at: minutes(-120) }),
      booking({ supplier: UNKNOWN, status: "failed", ticketing_status: "not_applicable" }),
    ],
  };
  const all = [
    ...Object.values(rows.confirmed),
    ...Object.values(rows.stale),
    ...Object.values(rows.reconciling),
    ...rows.finalUnknown,
  ];
  await tenantTx(app, schema, async (trx) => {
    await trx.insertInto("bookings").values(all).execute();
    // A DELETE without an answer ten minutes ago (the sweep's flag), until five minutes from now.
    await trx
      .insertInto("booking_events")
      .values(
        Object.values(rows.confirmed).map((row) => ({
          id: newId("evt"),
          booking_id: row.id,
          type: "booking.cancellation_timeout",
          actor_type: "system",
          data: JSON.stringify({ until: minutes(5).toISOString() }),
          visible_to_customer: false,
          created_at: minutes(-10),
          updated_at: minutes(-10),
        })),
      )
      .execute();
  });
  const ids = <K extends string>(group: Record<K, BookingInsert>): Record<K, string> =>
    Object.fromEntries(Object.entries<BookingInsert>(group).map(([key, row]) => [key, row.id])) as Record<
      K,
      string
    >;
  return {
    confirmed: ids(rows.confirmed),
    stale: ids(rows.stale),
    reconciling: ids(rows.reconciling),
    finalUnknown: rows.finalUnknown.map((row) => row.id),
  };
}

const sorted = (values: readonly string[]): string[] => [...values].sort();

// ---- The five queries --------------------------------------------------------------------------------------------

describe("the five booking job queries select by supplier (OBE-126)", () => {
  const schema = "tenant_obe126_jobs";
  let seeded: Seeded;

  beforeAll(async () => {
    await provision(schema);
    seeded = await seed(schema);
  }, 60_000);

  /** The five queries, each run with `suppliers` (or the job's own list when `undefined`): the ids they answer. */
  const queries: Record<string, (suppliers?: readonly string[]) => Promise<string[]>> = {
    "the ticketing scan": (suppliers) =>
      tenantTx(app, schema, (trx) =>
        ticketing.dueBookingIds(trx, {
          now: NOW,
          paidOnly: false,
          limit: 100,
          ...(suppliers === undefined ? {} : { suppliers }),
        }),
      ),
    "the sync scan": (suppliers) =>
      tenantTx(app, schema, (trx) =>
        sync.dueBookingIds(trx, {
          now: NOW,
          paidOnly: false,
          limit: 100,
          ...(suppliers === undefined ? {} : { suppliers }),
        }),
      ),
    "the reconcile scan's adoption of stale claims": (suppliers) =>
      rolledBack(schema, async (trx) =>
        (
          await reconcile.adoptStaleClaims(trx, {
            now: NOW,
            limit: 100,
            ...(suppliers === undefined ? {} : { suppliers }),
          })
        ).map((claim) => claim.id),
      ),
    "the reconcile scan's bookings to decide": (suppliers) =>
      tenantTx(app, schema, (trx) =>
        reconcile.dueBookingIds(trx, {
          now: NOW,
          limit: 100,
          ...(suppliers === undefined ? {} : { suppliers }),
        }),
      ),
    "the undecided cancellations": (suppliers) =>
      tenantTx(app, schema, async (trx) =>
        (
          await undecidedFlags(trx, {
            changedSince: minutes(-24 * 60),
            flaggedBefore: minutes(-1),
            limit: 100,
            ...(suppliers === undefined ? {} : { suppliers }),
          })
        ).map((flag) => flag.bookingId),
      ),
    "the issuance after a late capture": async (suppliers) => {
      // An update of one booking: each candidate in a transaction of its own, rolled back.
      const made: string[] = [];
      for (const id of Object.values(seeded.confirmed)) {
        const due = await rolledBack(schema, (trx) =>
          suppliers === undefined
            ? payments.requestIssuanceAfterPayment(trx, id, NOW)
            : payments.requestIssuanceAfterPayment(trx, id, NOW, suppliers),
        );
        if (due) {
          made.push(id);
        }
      }
      return made;
    },
  };

  /**
   * The queries with an Amadeus predicate since OBE-145 (the ticketing scan's retry branch, which the seeded confirmed
   * bookings are in, the adoption and the bookings to decide): they take Amadeus bookings only, whatever the list.
   */
  const fenced = new Set([
    "the ticketing scan",
    "the reconcile scan's adoption of stale claims",
    "the reconcile scan's bookings to decide",
  ]);

  /** What each query takes of the seeded bookings of `supplier` (by its rule; an Amadeus booking may be legacy). */
  const expected = (name: string, suppliers: readonly string[]): string[] => {
    const takes = (supplier: string) =>
      suppliers.includes(supplier) && (supplier === "amadeus" || !fenced.has(name));
    if (name === "the reconcile scan's adoption of stale claims") {
      return [
        ...(takes("amadeus") ? [seeded.stale.amadeus] : []),
        ...(takes(FAKE) ? [seeded.stale.fake] : []),
        ...(takes(UNKNOWN) ? [seeded.stale.unknown] : []),
      ];
    }
    if (name === "the reconcile scan's bookings to decide") {
      return [
        ...(takes("amadeus") ? [seeded.reconciling.amadeus] : []),
        ...(takes(FAKE) ? [seeded.reconciling.fake] : []),
        ...(takes(UNKNOWN) ? [seeded.reconciling.unknown] : []),
      ];
    }
    // A confirmed booking with an order by the rule: never `fakeWithoutOrder`.
    return [
      ...(takes("amadeus") ? [seeded.confirmed.amadeus, seeded.confirmed.amadeusLegacy] : []),
      ...(takes(FAKE) ? [seeded.confirmed.fake] : []),
      ...(takes(UNKNOWN) ? [seeded.confirmed.unknown] : []),
    ];
  };

  it("[OBE-126 AC1] each job names Amadeus alone, and only suppliers with a registered adapter", () => {
    const lists = {
      ticketing: TICKETING_SUPPLIERS,
      sync: BOOKING_SYNC_SUPPLIERS,
      reconcile: RECONCILE_SUPPLIERS,
      cancellations: CANCELLATION_CHECK_SUPPLIERS,
      issuance: ISSUANCE_AFTER_PAYMENT_SUPPLIERS,
    };
    for (const [job, list] of Object.entries(lists)) {
      expect(list, job).toEqual(["amadeus"]);
      expect(Object.isFrozen(list), job).toBe(true);
      for (const supplier of list) {
        expect(REGISTERED_SUPPLIERS, `${job} names ${supplier}`).toContain(supplier);
      }
    }
    // The issuance after a late capture makes a booking due for the ticketing job: the two lists agree.
    expect(ISSUANCE_AFTER_PAYMENT_SUPPLIERS).toEqual(TICKETING_SUPPLIERS);
    expect(REGISTERED_SUPPLIERS).not.toContain(UNKNOWN);
  });

  it.each(Object.keys(queries))(
    "[OBE-126 AC1] %s takes the Amadeus bookings only, with its job's list",
    async (name) => {
      const ids = await queries[name]!();

      expect(sorted(ids)).toEqual(sorted(expected(name, ["amadeus"])));
      expect(ids).not.toContain(seeded.confirmed.fake);
      expect(ids).not.toContain(seeded.stale.fake);
      expect(ids).not.toContain(seeded.reconciling.fake);
    },
  );

  it.each(Object.keys(queries))(
    "[OBE-126 AC1] %s takes the fake source's bookings only when its list names the fake source: a parameter, no literal",
    async (name) => {
      const fakeOnly = await queries[name]!([FAKE]);
      expect(sorted(fakeOnly)).toEqual(sorted(expected(name, [FAKE])));
      // The fake source's booking with only `amadeus_order_id` has no order: OBE-125's rule, not a null test.
      expect(fakeOnly).not.toContain(seeded.confirmed.fakeWithoutOrder);

      const both = await queries[name]!(WITH_FAKE);
      expect(sorted(both)).toEqual(sorted(expected(name, WITH_FAKE)));

      // A list without suppliers takes nothing.
      expect(await queries[name]!([])).toEqual([]);
    },
  );

  it.each(Object.keys(queries))(
    "[OBE-126 AC2] %s never returns a booking of an unknown source, with its job's list or the fake source's",
    async (name) => {
      const unknown = [
        seeded.confirmed.unknown,
        seeded.stale.unknown,
        seeded.reconciling.unknown,
        ...seeded.finalUnknown,
      ];
      for (const list of [undefined, [FAKE], WITH_FAKE] as const) {
        const ids = await queries[name]!(list);
        for (const id of unknown) {
          expect(ids, `${name} with ${JSON.stringify(list)}`).not.toContain(id);
        }
      }
    },
  );

  it("[OBE-126 AC2] the reconcile scan lists the bookings of an unknown source that are not final, and no other", async () => {
    const listed = await tenantTx(app, schema, (trx) =>
      reconcile.unknownSourceBookings(trx, { limit: 100, registered: WITH_FAKE }),
    );

    expect(sorted(listed.map((row) => row.id))).toEqual(
      sorted([seeded.confirmed.unknown, seeded.stale.unknown, seeded.reconciling.unknown]),
    );
    // Its id, reference and stored value: what the log line and the alert need.
    for (const row of listed) {
      expect(row.supplier).toBe(UNKNOWN);
      expect(row.reference).toMatch(/^[A-Z0-9]{6,10}$/);
    }
    // Neither the cancelled nor the failed booking: they are final.
    for (const id of seeded.finalUnknown) {
      expect(listed.map((row) => row.id)).not.toContain(id);
    }
    // The oldest first (`created_at`; neither the order of their ids nor of their inserts), at most `limit`.
    expect(listed.map((row) => row.id)).toEqual([
      seeded.stale.unknown,
      seeded.reconciling.unknown,
      seeded.confirmed.unknown,
    ]);
    const first = await tenantTx(app, schema, (trx) =>
      reconcile.unknownSourceBookings(trx, { limit: 1, registered: WITH_FAKE }),
    );
    expect(first.map((row) => row.id)).toEqual([seeded.stale.unknown]);
  });

  it("[OBE-126 AC2] with the worker's registered suppliers (Amadeus alone) a fake source's booking counts as unknown too", async () => {
    const listed = await tenantTx(app, schema, (trx) => reconcile.unknownSourceBookings(trx, { limit: 100 }));

    expect(sorted(listed.map((row) => row.id))).toEqual(
      sorted([
        seeded.confirmed.unknown,
        seeded.stale.unknown,
        seeded.reconciling.unknown,
        seeded.confirmed.fake,
        seeded.confirmed.fakeWithoutOrder,
        seeded.stale.fake,
        seeded.reconciling.fake,
      ]),
    );
    for (const id of [
      seeded.confirmed.amadeus,
      seeded.confirmed.amadeusLegacy,
      seeded.stale.amadeus,
      seeded.reconciling.amadeus,
    ]) {
      expect(listed.map((row) => row.id)).not.toContain(id);
    }
  });
});

// ---- The reconcile scan end to end ----------------------------------------------------------------------------------

describe("bookings.reconcile_scan with a booking of an unknown source (OBE-126)", () => {
  const schema = "tenant_obe126_scan";
  const tenant = { id: newId("ten"), defaultLocale: "en-GB", status: "active" } as PlatformTenant;
  let seeded: Seeded;

  beforeAll(async () => {
    await provision(schema);
    seeded = await seed(schema);
  }, 60_000);

  /** The scan on the real repositories and `schema`, with doubles of the recorder, the queue, the logger and the recipients. */
  function scanAt(now: Date) {
    const recorder = { event: vi.fn(() => Promise.resolve()) };
    const queue = { addBulk: vi.fn(() => Promise.resolve([])) };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const enqueue = vi.fn((_trx: TenantTransaction, _input: StaffAlertInput) =>
      Promise.resolve({ queued: true, recipients: [] }),
    );
    const alerts = new StaffAlerts(
      { enqueue } as unknown as StaffRecipients,
      { adminUrl: "https://admin.example.test" },
      logger as unknown as PinoLogger,
    );
    const instance = new ReconcileScan(
      {
        run: <T>(fn: (trx: TenantTransaction) => Promise<T>) => tenantTx(app, schema, fn),
      } as unknown as TenantTx,
      reconcile,
      recorder as unknown as OrderRecorder,
      new CancellationRepository(),
      new FakeClock(now) as unknown as Clock,
      queue as unknown as Queue,
      logger as unknown as PinoLogger,
      bookingsRepository,
      alerts,
    );
    const spec = tenantJob(RECONCILE_SCAN_JOB, tenant.id, minuteBucket(now));
    const job = { id: spec.opts.jobId, name: spec.name, data: spec.data, opts: spec.opts } as unknown as Job;
    return { instance, job, recorder, queue, logger, enqueue };
  }

  it("[OBE-126 AC2] skips the unknown source's bookings, logs each at error level and alerts each once per UTC day", async () => {
    const first = scanAt(NOW);

    await first.instance.run(tenant, first.job);

    // The Amadeus claim is adopted and queued with the Amadeus booking to decide; no other supplier's booking is.
    expect(first.recorder.event.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      seeded.stale.amadeus,
    ]);
    const queued = (
      first.queue.addBulk.mock.calls as unknown as [Array<{ data: { bookingId: string } }>][]
    ).flatMap(([jobs]) => jobs.map((added) => added.data.bookingId));
    expect(first.queue.addBulk.mock.calls[0]).toContainEqual(
      expect.arrayContaining([reconcileJob(tenant.id, seeded.reconciling.amadeus, minuteBucket(NOW))]),
    );
    expect(sorted(queued)).toEqual(
      sorted([
        seeded.stale.amadeus,
        seeded.reconciling.amadeus,
        // The sweep's first check of each flagged Amadeus booking.
        seeded.confirmed.amadeus,
        seeded.confirmed.amadeusLegacy,
      ]),
    );
    for (const id of [seeded.confirmed.unknown, seeded.stale.unknown, seeded.reconciling.unknown]) {
      expect(queued).not.toContain(id);
    }

    // The worker registers Amadeus alone, so the fake source's bookings are reported as unknown too.
    const reported = sorted([
      seeded.confirmed.unknown,
      seeded.stale.unknown,
      seeded.reconciling.unknown,
      seeded.confirmed.fake,
      seeded.confirmed.fakeWithoutOrder,
      seeded.stale.fake,
      seeded.reconciling.fake,
    ]);
    const errors = first.logger.error.mock.calls as unknown as [Record<string, unknown>, string][];
    expect(errors.every(([, message]) => message === "bookings.unknown_source")).toBe(true);
    expect(sorted(errors.map(([fields]) => fields["bookingId"] as string))).toEqual(reported);
    for (const [fields] of errors) {
      // Its id and the stored value only.
      expect(Object.keys(fields).sort()).toEqual(["bookingId", "supplier"]);
      expect([UNKNOWN, FAKE]).toContain(fields["supplier"]);
    }

    // One alert per booking, keyed on the UTC day, with a neutral text.
    const inputs = first.enqueue.mock.calls.map(([, input]) => input);
    expect(sorted(inputs.map((input) => input.bookingId ?? ""))).toEqual(reported);
    for (const input of inputs) {
      expect(input.templateKey).toBe(STAFF_ALERT_TEMPLATE);
      expect(input.dedupeKey).toBe(`staff.manual_review:${input.bookingId}:unknown_source:2027-03-10`);
      const reason = (input.data as { review: { reason: string } }).review.reason;
      const reference = (input.data as { booking: { reference: string } }).booking.reference;
      expect(reason).toBe(unknownSourceAlertReason(reference));
      expect(reason).not.toContain(UNKNOWN);
      expect(reason.toLowerCase()).not.toContain(FAKE);
      expect(reason.toLowerCase()).not.toContain("amadeus");
    }

    // A later scan of the same UTC day uses the same keys (the outbox's dedupe keeps one e-mail); the next day new ones.
    const later = scanAt(minutes(11 * 60 + 59));
    await later.instance.run(tenant, later.job);
    expect(sorted(later.enqueue.mock.calls.map(([, input]) => input.dedupeKey))).toEqual(
      sorted(inputs.map((input) => input.dedupeKey)),
    );
    const nextDay = scanAt(minutes(12 * 60));
    await nextDay.instance.run(tenant, nextDay.job);
    const nextKeys = nextDay.enqueue.mock.calls.map(([, input]) => input.dedupeKey);
    expect(nextKeys).toHaveLength(reported.length);
    for (const key of nextKeys) {
      expect(key).toMatch(/:unknown_source:2027-03-11$/);
    }
  });

  it("[OBE-126 AC2] reports nothing for a booking of an unknown source once it is final", async () => {
    const { instance, job, enqueue, logger } = scanAt(NOW);

    await instance.run(tenant, job);

    const reported = enqueue.mock.calls.map(([, input]) => input.bookingId);
    for (const id of seeded.finalUnknown) {
      expect(reported).not.toContain(id);
      expect(logger.error).not.toHaveBeenCalledWith(
        expect.objectContaining({ bookingId: id }),
        expect.anything(),
      );
    }
    expect(reported.length).toBeLessThanOrEqual(RECONCILE_SCAN_BATCH);
  });
});
