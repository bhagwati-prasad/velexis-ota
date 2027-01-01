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
// 2026-12-18: accepted with the owner's go for wave 89. 2026-12-24 (FIX-W93-STALE-CODE): since OBE-169 the completion
// of a PKFare checkout calls `consumePriceReference` (`recordSending` of bookings/booking-orchestrator.service.ts) in
// the transaction that records the sending, once per order, after pricing the offer again.
//
// 2026-12-18 (OBE-165 step 5; multi-supplier plan §4.10, plan key BM6-08; OADR-0020 items 1, 2 and 9; tenant migration
// 0016): a priced offer of a source paid from a supplier balance stores the expected debit, its currency and the
// supplier's fee (`expected_debit_amount`, `expected_debit_currency`, `supplier_fee_amount`), which its writer gives in
// the row from the source's priced answer. `insert` takes a fourth argument, required, that says whether the source is
// paid from a supplier balance (by its declaration `ticketing.payment`, never by the supplier's name:
// supply/engine/ticketing-policy.ts `paidFromSupplierBalance`), and when it is, refuses a row without any of the three
// by throwing before any statement: a defect (the source's adapter answered no debit), never a public error. A row of a
// source the agency pays (Amadeus) names none and is not refused, as every row stored before 0016. No read of this
// file selects the three columns (`byId` names its own), so no mapper can answer them. Proposed (lead), made after the
// owner's go for wave 89 and named in the wave's report, where the owner may change it: the argument
// `PricedOfferPayment`, its member `paidFromSupplierBalance`, the refusal as a thrown `Error` and its message.
// 2026-12-19: accepted with the owner's go for wave 90.
// 2027-01-01 (OBE-170 step 9; the owner's answer "Add all three files (Recommended)" of 2027-01-01 to OBE-170's
// question headed "Wallet check"): one read selects two of the three columns, `expectedDebitOf`: the stored expected
// debit and its currency of one priced offer, as text, for the completion's Check payable alone
// (bookings/booking-orchestrator.service.ts, for a source paid from a supplier balance), which compares them with the
// order's pricing at the source and stores them on the booking's order row; no answer returns them. `byId` still names
// its own columns and none of the three, and `insert` and its refusal are as they were. Proposed (lead), made after the
// owner's word of 2026-12-30 and named in the wave's report, where the owner may change it: the method's name and its
// answer `undefined` for a priced offer without both columns.
//
// 2026-12-19 (OBE-192; plan A15 and A20; tenant migration 0017): a priced offer of a Velexis source that a Velexis
// price rule adjusted stores the adjustment as its own amount (`price_adjustment`, summed over its offers) and pins the
// id and version of each rule applied (`price_rule_versions`), which its writer gives in the row; both are null without
// a rule. `byId` reads the adjustment (`priceAdjustment`), which the service folds into the answers with the markup and
// the booking adds to its net base, and no pin; `priceRuleVersions` reads a priced offer's pins for its child with
// extras alone, which copies them. No answer returns either. Proposed (lead), made after the owner's go for wave 90 and
// named in the wave's report, where the owner may change it: the members `priceAdjustment` and the method
// `priceRuleVersions`.
// 2026-12-21: accepted with the owner's go for wave 91.
import { Injectable } from "@nestjs/common";
import { sql, type Insertable, type TenantDatabase } from "@velexis/db";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import { sourceColumns, type SupplySourceRef } from "./offers.repository";

/** A `priced_offers` row as a writer gives it: every column but the source's, which `insert` writes. */
export type PricedOfferInsert = Omit<Insertable<TenantDatabase["priced_offers"]>, "supplier" | "supply_id">;

/**
 * How the source of a priced offer is paid (OBE-165; see the file header): a source paid from a supplier balance needs
 * the expected debit, its currency and the supplier's fee in the row.
 */
export interface PricedOfferPayment {
  /** The source's declaration says `ticketing.payment` `supplier_balance` (supply/engine `paidFromSupplierBalance`). */
  readonly paidFromSupplierBalance: boolean;
}

/** Whether `row` lacks the expected debit, its currency or the supplier's fee (OBE-165). */
function lacksExpectedDebit(row: PricedOfferInsert): boolean {
  return (
    row.expected_debit_amount === undefined ||
    row.expected_debit_amount === null ||
    row.expected_debit_currency === undefined ||
    row.expected_debit_currency === null ||
    row.supplier_fee_amount === undefined ||
    row.supplier_fee_amount === null
  );
}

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
  /**
   * The adjustment of Velexis's price rules inside `netTotal` (OBE-192, `price_adjustment`): `netTotal` is the
   * supplier's net plus it, the OTA's cost price; `null` or absent for a priced offer that no rule adjusted.
   */
  readonly priceAdjustment?: string | null | undefined;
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
   * them). A source paid from a supplier balance (`payment`) needs the expected debit, its currency and the fee in the
   * row: without any of them nothing is written and it throws (OBE-165, see the file header).
   */
  async insert(
    trx: TenantTransaction,
    source: SupplySourceRef,
    row: PricedOfferInsert,
    payment: PricedOfferPayment,
  ): Promise<void> {
    if (payment.paidFromSupplierBalance && lacksExpectedDebit(row)) {
      throw new Error(
        "a priced offer of a source paid from a supplier balance needs its expected debit, its currency and the fee",
      );
    }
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
        sql<string | null>`p.price_adjustment::text`.as("priceAdjustment"),
        sql<string | null>`to_char(p.last_ticketing_date, 'YYYY-MM-DD')`.as("lastTicketingDate"),
      ])
      .where("p.id", "=", id)
      .executeTakeFirst();
  }

  /**
   * The expected debit of priced offer `id` and its currency (OBE-165's columns), as text: what the completion's Check
   * payable compares with the order's pricing at the source (OBE-170, see the file header). `undefined` for an unknown
   * id or a priced offer without both (a source the agency pays).
   */
  async expectedDebitOf(
    trx: TenantTransaction,
    id: string,
  ): Promise<{ readonly amount: string; readonly currency: string } | undefined> {
    const row = await trx
      .selectFrom("priced_offers")
      .select([
        sql<string | null>`expected_debit_amount::text`.as("amount"),
        sql<string | null>`expected_debit_currency::text`.as("currency"),
      ])
      .where("id", "=", id)
      .executeTakeFirst();
    if (row === undefined || row.amount === null || row.currency === null) {
      return undefined;
    }
    return { amount: row.amount, currency: row.currency };
  }

  /**
   * The price rules priced offer `id` pinned (OBE-192, `price_rule_versions`), as stored; `null` for one that pins none
   * or an unknown id. Only the child priced offer with extras reads them, to copy them (see the file header).
   */
  async priceRuleVersions(trx: TenantTransaction, id: string): Promise<unknown> {
    const row = await trx
      .selectFrom("priced_offers")
      .select("price_rule_versions as priceRuleVersions")
      .where("id", "=", id)
      .executeTakeFirst();
    return row?.priceRuleVersions ?? null;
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
