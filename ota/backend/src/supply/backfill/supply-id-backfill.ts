// The backfill of the supply ids (OBE-147, its steps 2 and 3; ADR-0030 items 3, 11 and 14; plan key ED4-01;
// conventions §9 and ota/backend/migrations/README.md: a backfill of tenant data is a batched job per tenant, never a
// migration). Tenant migrations 0007 and 0009 (OBE-113, OBE-125) added `supply_id` to `flight_offers`, `priced_offers`
// and `bookings`, and `supplier_order_ref` to `bookings`, and filled no row. Since OBE-147 every writer sets them; this
// job fills the rows written before, for one tenant schema, and the command of supply-id-backfill.command.ts runs it
// per tenant. OBE-215 (milestone M8), the contract step, makes the three `supply_id` NOT NULL once a person has read in
// its report that no row is left unmapped in any environment.
//
// For each row without a `supply_id` it takes the supply id that `supplyIdOf` (supply-id-sources.ts) gives for the
// tenant's sources of the row's supplier and environment, in three passes:
//
//   1. bookings: by the candidates, and with several by the booking's office (its owner office, else its queuing
//      office);
//   2. priced offers: the supply id of the bookings ordered from them (a booking's priced offer, or a child priced
//      offer of theirs, `parent_priced_offer_id`) when those name exactly one, else by the candidates (one candidate);
//   3. stored offers: the supply id of the priced offers that priced them (`offer_ids`) when those name exactly one,
//      else by the candidates.
//
// `flight_search_sources.supply_id` stays nullable and its old rows are left as they are (the lead's ruling S16).
// Then it copies `amadeus_order_id` into `supplier_order_ref` of the bookings that hold the one and not the other
// (step 2, Proposed (lead); accepted with the owner's go for wave 77 on 2026-11-30, ADR-0030 item 26): it selects
// `amadeus_order_id IS NOT NULL` and names no supplier, as tenant 0010's `bookings_supplier_fence_ck` keeps that column
// to Amadeus bookings; and counts the bookings still left with `amadeus_order_id` and without `supplier_order_ref`.
//
// Each batch is two short `tenantTx` transactions (velexis_ota_app, the tenant's schema by `set_config`): a keyset read
// of at most `batchSize` rows after the last id, without a lock, then, after the platform reads of the batch's
// candidates (outside any tenant transaction), one UPDATE per supply id of the batch, `WHERE id IN (…) AND supply_id
// IS NULL`: a row a writer filled meanwhile is left as it is. The copy updates `WHERE supplier_order_ref IS NULL`. No
// other column changes (not `version` or `updated_at`), and nothing is locked across batches. A second run writes
// nothing it wrote before: every pass reads only the rows still without a value, and a row that could not be mapped is
// read and listed again.
//
// A row that cannot be mapped keeps NULL and is listed (table, row id, reason); nothing is guessed. The outcome holds
// counts and row ids only: never a traveller's data, an order id or a supply id.
//
// Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it:
// the file and function names, the three passes in this order, a priced offer and an offer following the rows they led
// to, `SUPPLY_ID_BATCH_SIZE`, and the outcome's counts. 2026-12-01: accepted with the owner's go for wave 78.
import {
  sql,
  tenantTx,
  type ReferenceDatabase,
  type TenantDatabase,
  type TenantDb,
  type Transaction,
} from "@velexis/db";
import { supplyIdOf, type CandidatesOf, type SupplyIdChoice, type UnmappedReason } from "./supply-id-sources";

/** How many rows one batch reads at most. */
export const SUPPLY_ID_BATCH_SIZE = 500;

/** The tables whose rows get a supply id, in the order of the passes. */
export const BACKFILL_TABLES = ["bookings", "priced_offers", "flight_offers"] as const;
export type BackfillTable = (typeof BACKFILL_TABLES)[number];

/** A row left without a supply id, and why. */
export interface UnmappedRow {
  readonly table: BackfillTable;
  readonly id: string;
  readonly reason: UnmappedReason;
}

/** What one pass did: the rows read without a supply id, those it set, and those left unmapped. */
export interface TableCounts {
  readonly read: number;
  readonly set: number;
  readonly unmapped: number;
}

/** What a run did to one tenant schema. */
export interface BackfillOutcome {
  readonly tables: Readonly<Record<BackfillTable, TableCounts>>;
  /** The rows left without a supply id, in the order of the passes and their ids. */
  readonly unmapped: readonly UnmappedRow[];
  /** The bookings whose `amadeus_order_id` the run copied into `supplier_order_ref`, and those left without it. */
  readonly orderRefs: { readonly copied: number; readonly left: number };
}

type Trx = Transaction<TenantDatabase & ReferenceDatabase>;

/** A row of a pass: its id, source and what decides its supply id besides its source. */
interface PassRow {
  readonly id: string;
  readonly supplier: string;
  readonly environment: string;
  /** A booking's office; `null` for a row without one. */
  readonly office: string | null;
  /** The supply ids of the rows it led to (a priced offer's bookings, an offer's priced offers), each once. */
  readonly linked: readonly string[];
}

/** One pass: the keyset read of a batch of rows without a supply id after `after`. */
type BatchRead = (trx: Trx, after: string, limit: number) => Promise<PassRow[]>;

/** The choice for one row: the one supply id its linked rows name, else the rule of the candidates. */
async function choiceOf(row: PassRow, candidatesOf: CandidatesOf): Promise<SupplyIdChoice> {
  const [linked] = row.linked;
  if (linked !== undefined && row.linked.length === 1) {
    return { supplyId: linked };
  }
  if (row.linked.length > 1) {
    return { reason: "several_sources" };
  }
  return supplyIdOf(await candidatesOf(row.supplier, row.environment), row.office);
}

/** Runs one pass over `table` (see the file header). */
async function pass(
  tenants: TenantDb,
  schema: string,
  table: BackfillTable,
  read: BatchRead,
  candidatesOf: CandidatesOf,
  batchSize: number,
  unmapped: UnmappedRow[],
): Promise<TableCounts> {
  let after = "";
  let counted = 0;
  let set = 0;
  let left = 0;
  for (;;) {
    const rows = await tenantTx(tenants, schema, (trx) => read(trx, after, batchSize));
    const byId = new Map<string, string[]>();
    for (const row of rows) {
      const choice = await choiceOf(row, candidatesOf);
      if ("supplyId" in choice) {
        byId.set(choice.supplyId, [...(byId.get(choice.supplyId) ?? []), row.id]);
      } else {
        unmapped.push({ table, id: row.id, reason: choice.reason });
        left += 1;
      }
    }
    if (byId.size > 0) {
      set += await tenantTx(tenants, schema, async (trx) => {
        let written = 0;
        for (const [supplyId, ids] of byId) {
          const result = await trx
            .updateTable(table)
            .set({ supply_id: supplyId })
            .where("id", "in", ids)
            .where("supply_id", "is", null)
            .executeTakeFirst();
          written += Number(result.numUpdatedRows);
        }
        return written;
      });
    }
    counted += rows.length;
    const last = rows.at(-1);
    if (rows.length < batchSize || last === undefined) {
      return { read: counted, set, unmapped: left };
    }
    after = last.id;
  }
}

/** Each value once, `null` left out. */
const linkedOf = (values: readonly (string | null)[]): string[] => [
  ...new Set(values.filter((value): value is string => value !== null)),
];

/** Pass 1: bookings without a supply id, with their office. */
const bookingsBatch: BatchRead = async (trx, after, limit) => {
  const rows = await trx
    .selectFrom("bookings")
    .select(["id", "supplier", "environment", "owner_office_id", "queuing_office_id"])
    .where("supply_id", "is", null)
    .where("id", ">", after)
    .orderBy("id")
    .limit(limit)
    .execute();
  return rows.map((row) => ({
    id: row.id,
    supplier: row.supplier,
    environment: row.environment,
    office: row.owner_office_id ?? row.queuing_office_id ?? null,
    linked: [],
  }));
};

/** Pass 2: priced offers without a supply id, with the supply ids of the bookings ordered from them or their children. */
const pricedOffersBatch: BatchRead = async (trx, after, limit) => {
  const rows = await trx
    .selectFrom("priced_offers")
    .select(["id", "supplier", "environment"])
    .where("supply_id", "is", null)
    .where("id", ">", after)
    .orderBy("id")
    .limit(limit)
    .execute();
  if (rows.length === 0) {
    return [];
  }
  const ids = rows.map((row) => row.id);
  const booked = await trx
    .selectFrom("bookings as b")
    .innerJoin("priced_offers as p", "p.id", "b.priced_offer_id")
    .select([
      "b.supply_id as supplyId",
      sql<string>`coalesce(p.parent_priced_offer_id, p.id)`.as("base"),
      "p.id as own",
    ])
    .where((eb) => eb.or([eb("p.id", "in", ids), eb("p.parent_priced_offer_id", "in", ids)]))
    .where("b.supply_id", "is not", null)
    .execute();
  return rows.map((row) => ({
    id: row.id,
    supplier: row.supplier,
    environment: row.environment,
    office: null,
    linked: linkedOf(
      booked.filter((link) => link.own === row.id || link.base === row.id).map((link) => link.supplyId),
    ),
  }));
};

/** Pass 3: stored offers without a supply id, with the supply ids of the priced offers that priced them. */
const offersBatch: BatchRead = async (trx, after, limit) => {
  const rows = await trx
    .selectFrom("flight_offers")
    .select(["id", "supplier", "environment"])
    .where("supply_id", "is", null)
    .where("id", ">", after)
    .orderBy("id")
    .limit(limit)
    .execute();
  if (rows.length === 0) {
    return [];
  }
  const ids = rows.map((row) => row.id);
  const priced = await trx
    .selectFrom("priced_offers")
    .select(["supply_id as supplyId", "offer_ids as offerIds"])
    .where(sql<boolean>`offer_ids && ${sql.val(ids)}::text[]`)
    .where("supply_id", "is not", null)
    .execute();
  return rows.map((row) => ({
    id: row.id,
    supplier: row.supplier,
    environment: row.environment,
    office: null,
    linked: linkedOf(priced.filter((link) => link.offerIds.includes(row.id)).map((link) => link.supplyId)),
  }));
};

/** The copy of `amadeus_order_id` into `supplier_order_ref` (see the file header), in batches; the count written. */
async function copyOrderRefs(tenants: TenantDb, schema: string, batchSize: number): Promise<number> {
  let after = "";
  let copied = 0;
  for (;;) {
    const ids = await tenantTx(tenants, schema, async (trx) => {
      const rows = await trx
        .selectFrom("bookings")
        .select("id")
        .where("amadeus_order_id", "is not", null)
        .where("supplier_order_ref", "is", null)
        .where("id", ">", after)
        .orderBy("id")
        .limit(batchSize)
        .execute();
      if (rows.length > 0) {
        const result = await trx
          .updateTable("bookings")
          .set((eb) => ({ supplier_order_ref: eb.ref("amadeus_order_id") }))
          .where(
            "id",
            "in",
            rows.map((row) => row.id),
          )
          .where("amadeus_order_id", "is not", null)
          .where("supplier_order_ref", "is", null)
          .executeTakeFirst();
        copied += Number(result.numUpdatedRows);
      }
      return rows.map((row) => row.id);
    });
    const last = ids.at(-1);
    if (ids.length < batchSize || last === undefined) {
      return copied;
    }
    after = last;
  }
}

/** Fills the supply ids and the order references of `schema` (see the file header). */
export async function backfillSupplyIds(
  tenants: TenantDb,
  schema: string,
  candidatesOf: CandidatesOf,
  options: { readonly batchSize?: number } = {},
): Promise<BackfillOutcome> {
  const batchSize = options.batchSize ?? SUPPLY_ID_BATCH_SIZE;
  const unmapped: UnmappedRow[] = [];
  const bookings = await pass(tenants, schema, "bookings", bookingsBatch, candidatesOf, batchSize, unmapped);
  const pricedOffers = await pass(
    tenants,
    schema,
    "priced_offers",
    pricedOffersBatch,
    candidatesOf,
    batchSize,
    unmapped,
  );
  const offers = await pass(tenants, schema, "flight_offers", offersBatch, candidatesOf, batchSize, unmapped);
  const copied = await copyOrderRefs(tenants, schema, batchSize);
  const left = await tenantTx(tenants, schema, async (trx) => {
    const row = await trx
      .selectFrom("bookings")
      .select((eb) => eb.fn.countAll<string>().as("count"))
      .where("amadeus_order_id", "is not", null)
      .where("supplier_order_ref", "is", null)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  });
  return {
    tables: { bookings, priced_offers: pricedOffers, flight_offers: offers },
    unmapped,
    orderRefs: { copied, left },
  };
}
