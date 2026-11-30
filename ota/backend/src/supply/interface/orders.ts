// The neutral order (OBE-127; multi-supplier plan §4.2 and §4.9 step 5, plan key E3-04; ADR-0030 items 1 and 4,
// OADR-0019 items 1 and 2): what an adapter reads a supplier's order into, and what the record step stores
// (bookings/order-recorder.ts `OrderRecorder.record`). The record step reads no supplier field and redacts nothing:
// the adapter gives the supplier's order reference, the snapshot already redacted and an explicit pay-by time, and
// an order without a record locator is valid.
//
// The offers, travellers and tickets are those the adapter read from the order (an order without a ticket is valid:
// it is not issued yet). What only some suppliers give (the associated records, the office ids, the ticketing
// agreement, the automated processes, the forms of payment and of identification, the dictionaries) is optional; the
// record step stores a missing member as empty. Types only. Proposed (lead), made after the owner's go for wave 74 and
// named in the wave's report, where the owner may change it: the file's name, the type names and every member's name
// and form below. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").
import type { components } from "@velexis/api-types";
import type { NeutralOffer } from "./offers";

type JsonObject = Record<string, unknown>;

/** A warning of the supplier's answer, as the contract's Warning gives it. */
export type NeutralOrderWarning = components["schemas"]["Warning"];

/** The airline's record of the order: `bookings.record_locator` and `bookings.origin_system_code`. */
export interface NeutralRecordLocator {
  /** 5 to 8 upper-case letters and digits (the CHECK of `bookings.record_locator`). */
  readonly reference: string;
  /** The system that created the record (an airline code, a reservation system's), `null` when unknown. */
  readonly originSystemCode: string | null;
}

/** A record of the order beside the main one (`booking_associated_records`); the first is the main record. */
export interface NeutralAssociatedRecord {
  readonly reference: string;
  readonly originSystemCode: string;
  readonly creationDate: string | null;
  /** The supplier offer reference of the offer the record belongs to, when the supplier says. */
  readonly flightOfferId: string | null;
}

/** A travel document of the order (an e-ticket, a paper ticket, an EMD), with a valid type and number. */
export interface NeutralOrderTicket {
  readonly documentType: string;
  readonly documentNumber: string;
  readonly documentStatus: string;
  /** The traveller's id within the order's offers, `null` when the supplier names none. */
  readonly travelerId: string | null;
  readonly segmentIds: readonly string[];
  /** The document as the supplier gave it, already redacted by the adapter: `booking_tickets.details`. */
  readonly details: JsonObject;
}

/**
 * When the order must be paid and ticketed by (`bookings.ticketing_deadline_at`): a local date-time that the record
 * step reads in the OTA's time zone (`storefront_settings.time_zone`), or an instant. The record step refuses a value
 * of any other form with an internal error.
 */
export type NeutralPayBy =
  | {
      readonly kind: "local";
      /** `YYYY-MM-DDTHH:MM:SS`, with no offset. */
      readonly at: string;
    }
  | {
      readonly kind: "instant";
      /** An ISO 8601 date-time `YYYY-MM-DDTHH:MM[:SS[.ffffff]]` with its offset: `Z` or `±HH:MM`. */
      readonly at: string;
    };

/** A supplier's order, read by its adapter for the record step. */
export interface NeutralOrder {
  /** The supplier's own reference of the order, opaque and kept whole: `bookings.supplier_order_ref`. */
  readonly supplierOrderRef: string;
  /** The airline's record locator; `null` when the supplier gives none (yet). */
  readonly recordLocator: NeutralRecordLocator | null;
  readonly offers: readonly NeutralOffer[];
  /** The travellers' ids within the offers, in the order's order. */
  readonly travelerIds: readonly string[];
  readonly tickets: readonly NeutralOrderTicket[];
  /** The pay-by time, explicit; `null` when the supplier gives none. */
  readonly payBy: NeutralPayBy | null;
  /** The order as the supplier answered it, already redacted by the adapter: `bookings.order_snapshot`. */
  readonly snapshot: JsonObject;
  readonly warnings: readonly NeutralOrderWarning[];
  /** The order's records, the main one first (`booking_associated_records`); none when absent. */
  readonly associatedRecords?: readonly NeutralAssociatedRecord[] | undefined;
  /** `bookings.queuing_office_id`; the booking keeps its own when absent. */
  readonly queuingOfficeId?: string | null | undefined;
  /** `bookings.owner_office_id`; the booking keeps its own when absent. */
  readonly ownerOfficeId?: string | null | undefined;
  /** `bookings.ticketing_agreement`. */
  readonly ticketingAgreement?: JsonObject | null | undefined;
  /** `bookings.automated_process`. */
  readonly automatedProcess?: readonly JsonObject[] | undefined;
  /** The forms of payment, already redacted (no card number but its last 4, no security code): `form_of_payments`. */
  readonly formsOfPayment?: readonly JsonObject[] | undefined;
  /** The forms of identification, numbers already cut to their last 4: `bookings.form_of_identifications`. */
  readonly formsOfIdentification?: readonly JsonObject[] | undefined;
  /** The dictionaries of the supplier's answer: `bookings.order_dictionaries`. */
  readonly dictionaries?: unknown;
}
