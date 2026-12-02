// The tenant rows of the support reads (OBE-197; plan §4.13, PADR-0021 items 4 and 5): what the booking view and the
// other reads need of one booking, and nothing more. Each query selects the allow-listed columns only, so a traveller's
// documents and contact, the booking's contact e-mail, its forms of payment and identification and a payment's card
// columns are never read here (`support-view-redaction`). Amounts are read as text (`numeric::text`) and the last
// ticketing date through `to_char`, as bookings.repository.ts reads them.
//
// Like every tenant repository it takes the `tenantTx` transaction first, never opens one and never names a tenant
// schema. Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may
// change it: this file, its class and its row types. 2026-12-02: accepted with the owner's go for wave 79.
import { Injectable } from "@nestjs/common";
import { sql } from "@velexis/db";
import type { TenantTransaction } from "../tenancy/tenant-tx";

/** What every support read checks of the booking: its environment, its source and its supplier order. */
export interface SupportBookingRow {
  readonly id: string;
  readonly environment: string;
  readonly reference: string;
  readonly status: string;
  /** `bookings.supplier`: the supplier of the source the booking was ordered from. */
  readonly supplier: string;
  /** `bookings.supply_id` (`sup_…`): the source's id when the booking was ordered; `null` for an old row. */
  readonly supplyId: string | null;
  readonly supplierOrderRef: string | null;
  readonly amadeusOrderId: string | null;
  readonly ownerOfficeId: string | null;
  readonly queuingOfficeId: string | null;
  readonly ticketingDeadlineAt: Date | null;
  /** `YYYY-MM-DD`. */
  readonly lastTicketingDate: string | null;
}

/** A flight segment of the view. */
export interface SupportSegmentRow {
  readonly carrierCode: string;
  readonly flightNumber: string;
  readonly departureIata: string;
  readonly departureAt: Date;
  readonly arrivalIata: string;
  readonly arrivalAt: Date;
  readonly status: string;
}

/** A traveller's name: no other column of `booking_travelers` is read. */
export interface SupportTravelerNameRow {
  readonly firstName: string;
  readonly middleName: string | null;
  readonly lastName: string;
}

/** A ticket: its number and status. */
export interface SupportTicketRow {
  readonly number: string;
  readonly status: string;
}

/** A payment: its status and amounts, no card column. */
export interface SupportPaymentRow {
  readonly status: string;
  readonly currency: string;
  readonly amount: string;
  readonly amountCaptured: string;
  readonly amountRefunded: string;
}

@Injectable()
export class SupportReadsRepository {
  /** The booking `bookingId` of `environment`, or `undefined` (unknown, or of the other environment). */
  async booking(
    trx: TenantTransaction,
    bookingId: string,
    environment: string,
  ): Promise<SupportBookingRow | undefined> {
    return await trx
      .selectFrom("bookings")
      .select([
        "id",
        "environment",
        "reference",
        "status",
        "supplier",
        "supply_id as supplyId",
        "supplier_order_ref as supplierOrderRef",
        "amadeus_order_id as amadeusOrderId",
        "owner_office_id as ownerOfficeId",
        "queuing_office_id as queuingOfficeId",
        "ticketing_deadline_at as ticketingDeadlineAt",
        sql<string | null>`to_char(last_ticketing_date, 'YYYY-MM-DD')`.as("lastTicketingDate"),
      ])
      .where("id", "=", bookingId)
      .where("environment", "=", environment)
      .executeTakeFirst();
  }

  /** The booking's flight segments, in its itinerary order. */
  async segments(trx: TenantTransaction, bookingId: string): Promise<SupportSegmentRow[]> {
    return await trx
      .selectFrom("booking_segments")
      .select([
        sql<string>`carrier_code::text`.as("carrierCode"),
        "flight_number as flightNumber",
        sql<string>`departure_iata::text`.as("departureIata"),
        "departure_at as departureAt",
        sql<string>`arrival_iata::text`.as("arrivalIata"),
        "arrival_at as arrivalAt",
        "status",
      ])
      .where("booking_id", "=", bookingId)
      .orderBy("itinerary_index")
      .orderBy("segment_index")
      .execute();
  }

  /** The travellers' names, adults first, in the order of their supplier ids (bookings.repository.ts's order). */
  async travelerNames(trx: TenantTransaction, bookingId: string): Promise<SupportTravelerNameRow[]> {
    return await trx
      .selectFrom("booking_travelers")
      .select(["first_name as firstName", "middle_name as middleName", "last_name as lastName"])
      .where("booking_id", "=", bookingId)
      .orderBy(sql`traveler_type <> 'ADULT'`)
      .orderBy(sql`length(amadeus_traveler_id)`)
      .orderBy("amadeus_traveler_id")
      .execute();
  }

  /** The booking's tickets: number and status, by number. */
  async tickets(trx: TenantTransaction, bookingId: string): Promise<SupportTicketRow[]> {
    return await trx
      .selectFrom("booking_tickets")
      .select(["document_number as number", "status"])
      .where("booking_id", "=", bookingId)
      .orderBy("document_number")
      .execute();
  }

  /** The booking's payments, oldest first: status and amounts only. */
  async payments(trx: TenantTransaction, bookingId: string): Promise<SupportPaymentRow[]> {
    return await trx
      .selectFrom("payments")
      .select([
        "status",
        sql<string>`currency::text`.as("currency"),
        sql<string>`amount::text`.as("amount"),
        sql<string>`amount_captured::text`.as("amountCaptured"),
        sql<string>`amount_refunded::text`.as("amountRefunded"),
      ])
      .where("booking_id", "=", bookingId)
      .orderBy("created_at")
      .orderBy("id")
      .execute();
  }
}
