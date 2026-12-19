// The tenant repository of stored offers and upsells (OBE-022; OADR-0002, db README §2.1 and §6): `flight_offers` read
// by id with the search that owns them (access follows the search) and the upsell that produced them, the
// `offer_upsells` rows of Branded Fares Upsell with their upsold offers (`origin = 'upsell'`), and the two settings an
// upsell reads. Like every tenant repository it takes the `tenantTx` transaction first, never opens one and never
// names a tenant schema; `reference.currencies` is named with its schema (the transaction's search_path is
// `tenant_<key>, reference`). Amounts are read as text (`numeric::text`), never as JavaScript numbers.
//
// Since OBE-113 (tenant migration 0007) a stored offer and a priced offer name their supply source: `supplier` and
// `supply_id`. The insert helpers of the shopping repositories take the source as an argument of its own and write
// both columns from it, so no offer or priced offer is inserted without one (`sourceColumns`). `amadeus_offer_id` is
// nullable since 0007, as another supplier's offer has none; a CHECK keeps it on every Amadeus row. The readers here
// still serve Amadeus offers only: an offer without it is an internal error (`withAmadeusOfferId`) until OBE-160
// serves the offers of another supplier.
//
// 2026-12-01 (OBE-147; ADR-0030 items 3, 11 and 14): the writers set `supply_id`. A stored offer's reader reads it with
// the supplier (`OfferRow.supplyId`), and a row written from stored rows names their source (`sourceOfRows`): the
// priced offer of flights.price, of a re-price and of checkout.setAncillaries from its offers, an upsold offer from its
// base offer (upsell.service.ts). The id is the one the search stored with the offer, current when the search ran: an
// older id after a rotation, which still names its source (`supplySourceOfId`). A row stored without one (an offer
// before OBE-146, a priced offer before OBE-147) gives a row without one, which the batched job of
// supply/backfill/supply-id-backfill.ts fills. Nothing is guessed: rows that name two supply ids give none.
//
// 2026-12-16 (OBE-160; step 6 and the owner's answers of 2026-12-16 on its Files): the readers serve the offers of
// another supplier, PKFare's, which name their offer by `supplier_offer_ref` (kept whole: PKF-022) and have no Amadeus
// offer id. A row read by id or as an upsold offer (`OFFER_COLUMNS`) answers its supplier offer reference in
// `amadeusOfferId`, the name its callers already read it by (`supplierOfferRef` of flights.price's and flights.upsell's
// offers): the Amadeus offer id of an Amadeus row, else `supplier_offer_ref` (`requiredOfferRef`). The map of Amadeus
// offer ids to the upsell links of a search's offers (`searchOfferIds`) leaves out an offer without an Amadeus offer id
// that names its own reference: it has no upsell link. A row that names neither is still an internal error, with the
// message of before. flights.upsell refuses a set of offers of more than one source before any adapter call
// (upsell.service.ts), as flights.price does.
//
// 2026-12-19 (OBE-192; tenant migration 0017): a stored offer is read with the adjustment of Velexis's price rules that
// its search or upsell stored (`priceAdjustment`, `flight_offers.price_adjustment`, null without one), which the mapper
// folds into the answer's price with the markup; the upsell's `insertOffers` writes it. No answer returns it.
import { Injectable } from "@nestjs/common";
import { sql, type Insertable, type TenantDatabase } from "@velexis/db";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import type { StoredOffer } from "./offers.mapper";

/**
 * The supply source a stored row names (ADR-0030 item 14): its supplier, the adapter's name that the row's `supplier`
 * holds (no list of suppliers is checked), and its supply id (`sup_…`), which the writers set since OBE-147 (`null` for
 * a row written from one stored without it, until the backfill fills it).
 */
export interface SupplySourceRef {
  readonly supplier: string;
  readonly supplyId: string | null;
}

/** The Amadeus supplier without a supply id: the supplier of an imported order (console/pnr-import.service.ts). */
export const AMADEUS_SOURCE: SupplySourceRef = Object.freeze({ supplier: "amadeus", supplyId: null });

/**
 * The source of a row written from the stored `rows` it follows (OBE-147; see the file header): their supplier, and
 * their supply id when every row names the same supplier and supply id, else none (never one of two). The callers'
 * rows share their supplier: flights.price refuses offers of two suppliers (`different_source`, OBE-120).
 */
export function sourceOfRows(
  rows: readonly { readonly supplier: string; readonly supplyId: string | null }[],
): SupplySourceRef {
  const [first] = rows;
  if (first === undefined) {
    throw new Error("a row written from stored rows needs at least one of them");
  }
  const same = rows.every((row) => row.supplier === first.supplier && row.supplyId === first.supplyId);
  return Object.freeze({ supplier: first.supplier, supplyId: same ? first.supplyId : null });
}

/** The source columns of a row, written by the insert helpers only; a source without a supplier is refused. */
export function sourceColumns(source: SupplySourceRef): { supplier: string; supply_id: string | null } {
  if (source.supplier.length === 0) {
    throw new Error("a stored offer or priced offer needs the supplier of its source");
  }
  return { supplier: source.supplier, supply_id: source.supplyId };
}

/** A `flight_offers` row as a writer gives it: every column but the source's, which the insert helper writes. */
export type OfferInsert = Omit<Insertable<TenantDatabase["flight_offers"]>, "supplier" | "supply_id">;

/**
 * The Amadeus offer id of a stored offer that a reader of Amadeus offers needs. A CHECK keeps it on every Amadeus row,
 * so a row without it is another supplier's: an internal error where an Amadeus offer id is required.
 */
export function requiredAmadeusOfferId(row: {
  readonly id: string;
  readonly amadeusOfferId: string | null;
}): string {
  if (row.amadeusOfferId === null) {
    throw new Error(`the stored offer ${row.id} has no Amadeus offer id`);
  }
  return row.amadeusOfferId;
}

/** A stored offer's two reference columns (OBE-160): the Amadeus offer id, and another supplier's own reference. */
interface OfferRefColumns {
  readonly id: string;
  readonly amadeusOfferId: string | null;
  readonly supplierOfferRef: string | null;
}

/**
 * A stored offer's supplier offer reference (OBE-160; see the file header): its Amadeus offer id, else its
 * `supplier_offer_ref`; a row that names neither is an internal error (`requiredAmadeusOfferId`'s message).
 */
export function requiredOfferRef(row: OfferRefColumns): string {
  return row.amadeusOfferId ?? row.supplierOfferRef ?? requiredAmadeusOfferId(row);
}

/**
 * The Amadeus offer id of a stored offer for its upsell links (OBE-160): the id of an Amadeus row, `null` for another
 * supplier's row that names its own reference, which has no upsell link; a row that names neither is an internal error.
 */
export function upsellLinkIdOf(row: OfferRefColumns): string | null {
  if (row.amadeusOfferId === null && row.supplierOfferRef !== null) {
    return null;
  }
  return requiredAmadeusOfferId(row);
}

/** A row read with its reference columns, with its supplier offer reference in `amadeusOfferId` (`requiredOfferRef`). */
function withOfferRef<Row extends OfferRefColumns>(row: Row): Row & { readonly amadeusOfferId: string } {
  return { ...row, amadeusOfferId: requiredOfferRef(row) };
}

/** A `flight_offers` row with what its answers need of its search and upsell. */
export interface OfferRow extends StoredOffer {
  readonly environment: string;
  /** The row's supply id (`sup_…`, OBE-147), or `null` for an offer stored before the search wrote it (OBE-146). */
  readonly supplyId: string | null;
  /** `search` or `upsell` (`raw` console offers have no search and are never read here). */
  readonly origin: string;
  /**
   * The offer's supplier offer reference: the Amadeus offer id of an Amadeus row, `supplier_offer_ref` of another
   * supplier's (OBE-160, `requiredOfferRef`), under the name its callers read it by.
   */
  readonly amadeusOfferId: string;
  /** Rank in the supplier answer. */
  readonly position: number | null;
  /** `ups_…` of the upsell that returned it (`origin = 'upsell'`). */
  readonly upsellId: string | null;
  /** The offer that was upsold, for an upsell offer. */
  readonly baseOfferId: string | null;
  /** The owning search: the customer it is bound to, its environment, channel and expiry. */
  readonly searchCustomerId: string | null;
  readonly searchEnvironment: string;
  readonly searchChannel: string;
  readonly searchExpiresAt: Date;
  /** The Amadeus dictionaries of the search answer and of the upsell answer (upsell offers). */
  readonly searchDictionaries: unknown;
  readonly upsellDictionaries: unknown;
  /** The search's cheapest / fastest / best offers (the offer's tags). */
  readonly searchHighlights: unknown;
}

/** An `offer_upsells` row. */
export interface UpsellRow {
  readonly id: string;
  readonly baseOfferId: string;
  readonly amadeusRequest: unknown;
  readonly warnings: unknown;
  readonly dictionaries: unknown;
  readonly status: string;
  readonly resultCount: number;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

const OFFER_COLUMNS = [
  "o.id as id",
  "o.environment as environment",
  "o.origin as origin",
  "o.amadeus_offer_id as amadeusOfferId",
  "o.supplier_offer_ref as supplierOfferRef",
  "o.position as position",
  "o.upsell_id as upsellId",
  "u.base_offer_id as baseOfferId",
  "o.supplier as supplier",
  "o.supply_id as supplyId",
  "o.source as source",
  "o.payload as payload",
  "o.markup_rule_id as markupRuleId",
  "r.name as markupRuleName",
  "o.expires_at as expiresAt",
  "o.created_at as createdAt",
  "s.id as searchId",
  "s.customer_id as searchCustomerId",
  "s.environment as searchEnvironment",
  "s.channel as searchChannel",
  "s.expires_at as searchExpiresAt",
  "s.dictionaries as searchDictionaries",
  "s.highlights as searchHighlights",
  "u.dictionaries as upsellDictionaries",
] as const;

@Injectable()
export class OffersRepository {
  /** The offers of `ids` that have a search (in no particular order); unknown ids are simply missing. */
  async offersByIds(trx: TenantTransaction, ids: readonly string[]): Promise<OfferRow[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.offers(trx)
      .where("o.id", "in", [...ids])
      .execute();
    return rows.map(withOfferRef);
  }

  /** The upsold offers of an upsell, in the order of the Amadeus answer. */
  async upsellOffers(trx: TenantTransaction, upsellId: string): Promise<OfferRow[]> {
    const rows = await this.offers(trx)
      .where("o.upsell_id", "=", upsellId)
      .where("o.origin", "=", "upsell")
      .orderBy("o.position")
      .orderBy("o.id")
      .execute();
    return rows.map(withOfferRef);
  }

  /**
   * Amadeus offer id → `off_…` of the offers a search returned (an offer's `upsellFlightOfferIds`). Since OBE-160 an
   * offer of another supplier, which names its own reference and no Amadeus offer id, is left out (`upsellLinkIdOf`); a
   * row that names neither is an internal error.
   */
  async searchOfferIds(trx: TenantTransaction, searchId: string): Promise<Map<string, string>> {
    const rows = await trx
      .selectFrom("flight_offers")
      .select(["id", "amadeus_offer_id as amadeusOfferId", "supplier_offer_ref as supplierOfferRef"])
      .where("search_id", "=", searchId)
      .where("origin", "=", "search")
      .execute();
    return new Map(
      rows.flatMap((row) => {
        const amadeusOfferId = upsellLinkIdOf(row);
        return amadeusOfferId === null ? [] : [[amadeusOfferId, row.id] as const];
      }),
    );
  }

  /** `storefront_settings.features` (the upsell switch); `undefined` without a settings row. */
  async features(trx: TenantTransaction): Promise<unknown> {
    const row = await trx.selectFrom("storefront_settings").select("features").executeTakeFirst();
    return row?.features;
  }

  /** The minor units of a `reference.currencies` code, or `undefined` for an unknown code. */
  async minorUnits(trx: TenantTransaction, currency: string): Promise<number | undefined> {
    const row = await trx
      .selectFrom("reference.currencies")
      .select("minor_units as minorUnits")
      .where("code", "=", currency)
      .executeTakeFirst();
    return row?.minorUnits;
  }

  /**
   * The latest upsell of `baseOfferId` that sent exactly `amadeusRequest` (jsonb equality: the same offers and
   * payments) and has not expired at `now`: an identical request answers it again without calling Amadeus. An upsell
   * without an Amadeus request (nullable since 0007) never matches: `NULL = …` is not true.
   */
  async reusableUpsell(
    trx: TenantTransaction,
    baseOfferId: string,
    amadeusRequest: string,
    now: Date,
  ): Promise<UpsellRow | undefined> {
    return await trx
      .selectFrom("offer_upsells")
      .select([
        "id",
        "base_offer_id as baseOfferId",
        "amadeus_request as amadeusRequest",
        "warnings",
        "dictionaries",
        "status",
        "result_count as resultCount",
        "expires_at as expiresAt",
        "created_at as createdAt",
      ])
      .where("base_offer_id", "=", baseOfferId)
      .where("status", "in", ["completed", "no_upsell"])
      .where("expires_at", ">", now)
      .where(sql<boolean>`amadeus_request = ${amadeusRequest}::jsonb`)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .executeTakeFirst();
  }

  /** Inserts an upsell; its offers follow in the same transaction (`flight_offers.upsell_id` references it). */
  async insertUpsell(
    trx: TenantTransaction,
    row: Insertable<TenantDatabase["offer_upsells"]>,
  ): Promise<void> {
    await trx.insertInto("offer_upsells").values(row).execute();
  }

  /** Inserts the upsold offers of an upsell in one multi-row statement, each with the source they came from. */
  async insertOffers(
    trx: TenantTransaction,
    source: SupplySourceRef,
    rows: readonly OfferInsert[],
  ): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    const columns = sourceColumns(source);
    await trx
      .insertInto("flight_offers")
      .values(rows.map((row) => ({ ...row, ...columns })))
      .execute();
  }

  /** Offers joined with their search (inner: an offer without a search is not readable here) and upsell. */
  private offers(trx: TenantTransaction) {
    return trx
      .selectFrom("flight_offers as o")
      .innerJoin("flight_searches as s", "s.id", "o.search_id")
      .leftJoin("offer_upsells as u", "u.id", "o.upsell_id")
      .leftJoin("markup_rules as r", "r.id", "o.markup_rule_id")
      .select(OFFER_COLUMNS)
      .select([
        sql<string>`o.currency::text`.as("currency"),
        sql<string>`o.net_total::text`.as("netTotal"),
        sql<string>`o.markup_amount::text`.as("markupAmount"),
        sql<string>`o.selling_total::text`.as("sellingTotal"),
        // OBE-192: the adjustment of Velexis's price rules, which the mapper folds with the markup; null without one.
        sql<string | null>`o.price_adjustment::text`.as("priceAdjustment"),
      ]);
  }
}
