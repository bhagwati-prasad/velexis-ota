// The tenant repository of priced offers (OBE-023; OADR-0002 point 3, OADR-0005 point 8, db README §2.1 and §6):
// `priced_offers` rows with the search their offers belong to (their environment and channel), the settings a
// pricing reads from `storefront_settings`, and the later loads of flights.getAncillaries and flights.getFareRules,
// written into the stored pricing snapshot once. Like every tenant repository it takes the `tenantTx` transaction
// first, never opens one and never names a tenant schema. Amounts are read as text (`numeric::text`) and the
// `date` column through `to_char`, never as JavaScript numbers or local-time dates.
//
// Since OBE-113 (tenant migration 0007) a priced offer names the supply source that priced it: `insert` takes the
// source as an argument of its own and writes `supplier` and `supply_id` from it (offers.repository.ts
// `sourceColumns`). `amadeus_request` is nullable since 0007; a CHECK keeps it on every Amadeus row.
//
// 2026-12-17 (OBE-162 step 7; multi-supplier plan §4.10, money rule 1, plan key BM6-05; OADR-0020 item 5; tenant
// migration 0015): a priced offer may name until when its source's price reference holds (`supplier_valid_until`, which
// its writer gives in the row) and when the reference was used (`consumed_at`). `consumePriceReference` is the one atomic
// step that uses a reference: one `UPDATE` sets `consumed_at` (and `updated_at`) to the caller's time only where the
// row's id matches, `consumed_at` is null and `supplier_valid_until` is later than that time, and answers whether this
// caller set it, as `storeLoad` does. Of two callers one gets it (the second waits for the first's row lock and then
// finds `consumed_at` set); a consumed or expired reference is refused, and a row without `supplier_valid_until` (every
// Amadeus priced offer, and every row stored before 0015) is never consumed, so a reference whose validity is unknown is
// never sent. The order of OBE-169 calls it before sending a reference; no caller exists before then. Single use is per
// priced offer: a later pricing that answers an equal reference (PKF-132) makes another priced offer with its own
// validity. Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may
// change it: the name `consumePriceReference`, `updated_at` set with `consumed_at`, and the caller's time as an argument.
import { Injectable } from "@nestjs/common";
import { sql, type Insertable, type TenantDatabase } from "@velexis/db";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import { sourceColumns, type SupplySourceRef } from "./offers.repository";

/** A `priced_offers` row as a writer gives it: every column but the source's, which `insert` writes. */
export type PricedOfferInsert = Omit<Insertable<TenantDatabase["priced_offers"]>, "supplier" | "supply_id">;

/** What a pricing reads of `storefront_settings`. */
export interface PricingSettingsRow {
  readonly offerTtlMinutes: number;
  readonly features: unknown;
}

/** A `priced_offers` row with the search of its offers. */
export interface PricedOfferRow {
  readonly id: string;
  readonly environment: string;
  /** The supplier of the priced offer's source (OBE-113): its reader reads `response` (OBE-118). */
  readonly supplier: string;
  /** The priced offer's supply id (OBE-147), answered as `supplyId` (OBE-148); `null` for a row without one. */
  readonly supplyId?: string | null | undefined;
  readonly offerId: string;
  readonly offerIds: readonly string[];
  readonly forceClass: boolean;
  readonly response: unknown;
  readonly priceChanged: boolean;
  readonly currency: string;
  readonly netTotal: string;
  readonly markupAmount: string;
  readonly feeAmount: string;
  readonly sellingTotal: string;
  readonly markupRuleId: string | null;
  /** `YYYY-MM-DD`. */
  readonly lastTicketingDate: string | null;
  readonly expiresAt: Date;
  readonly createdAt: Date;
  /** The search of the priced offers (through the first offer). */
  readonly searchId: string;
  readonly searchEnvironment: string;
}

/** The later loads of the pricing snapshot (`response.velexis.loads.<kind>`). */
export type PricedOfferLoad = "ancillaries" | "fareRules";

@Injectable()
export class PricedOffersRepository {
  /** `offer_ttl_minutes` and `features` of the storefront settings; `undefined` without a settings row. */
  async settings(trx: TenantTransaction): Promise<PricingSettingsRow | undefined> {
    return await trx
      .selectFrom("storefront_settings")
      .select(["offer_ttl_minutes as offerTtlMinutes", "features"])
      .executeTakeFirst();
  }

  /**
   * Inserts a priced offer with the source that priced it (its offers exist: `offer_id` references the first of
   * them).
   */
  async insert(trx: TenantTransaction, source: SupplySourceRef, row: PricedOfferInsert): Promise<void> {
    await trx
      .insertInto("priced_offers")
      .values({ ...row, ...sourceColumns(source) })
      .execute();
  }

  /** The priced offer with the search of its offers, or `undefined` for an unknown id. */
  async byId(trx: TenantTransaction, id: string): Promise<PricedOfferRow | undefined> {
    return await trx
      .selectFrom("priced_offers as p")
      .innerJoin("flight_offers as o", "o.id", "p.offer_id")
      .innerJoin("flight_searches as s", "s.id", "o.search_id")
      .select([
        "p.id as id",
        "p.environment as environment",
        "p.supplier as supplier",
        "p.supply_id as supplyId",
        "p.offer_id as offerId",
        "p.offer_ids as offerIds",
        "p.force_class as forceClass",
        "p.response as response",
        "p.price_changed as priceChanged",
        "p.markup_rule_id as markupRuleId",
        "p.expires_at as expiresAt",
        "p.created_at as createdAt",
        "s.id as searchId",
        "s.environment as searchEnvironment",
        sql<string>`p.currency::text`.as("currency"),
        sql<string>`p.net_total::text`.as("netTotal"),
        sql<string>`p.markup_amount::text`.as("markupAmount"),
        sql<string>`p.fee_amount::text`.as("feeAmount"),
        sql<string>`p.selling_total::text`.as("sellingTotal"),
        sql<string | null>`to_char(p.last_ticketing_date, 'YYYY-MM-DD')`.as("lastTicketingDate"),
      ])
      .where("p.id", "=", id)
      .executeTakeFirst();
  }

  /**
   * Stores what flights.getAncillaries or flights.getFareRules loaded (`load`, JSON) into the priced offer's snapshot,
   * unless a load of that kind is already stored: the first one wins, so the options' `anc_` ids never change once
   * answered. Answers whether this call stored it.
   */
  async storeLoad(
    trx: TenantTransaction,
    id: string,
    kind: PricedOfferLoad,
    load: string,
    now: Date,
  ): Promise<boolean> {
    const path = `{velexis,loads,${kind}}`;
    const result = await trx
      .updateTable("priced_offers")
      .set({
        response: sql`jsonb_set(response, ${path}::text[], ${load}::jsonb, true)`,
        updated_at: now,
      })
      .where("id", "=", id)
      .where(sql<boolean>`response #> ${path}::text[] IS NULL`)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  /**
   * Uses the price reference of priced offer `id` once (see the file header): sets `consumed_at` to `now` only where it
   * is null and `supplier_valid_until` is later than `now`, in the caller's transaction. Answers whether this caller set
   * it: `false` for a reference already used, expired, without a validity, or of no such priced offer.
   */
  async consumePriceReference(trx: TenantTransaction, id: string, now: Date): Promise<boolean> {
    const result = await trx
      .updateTable("priced_offers")
      .set({ consumed_at: now, updated_at: now })
      .where("id", "=", id)
      .where("consumed_at", "is", null)
      .where("supplier_valid_until", ">", now)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }
}
