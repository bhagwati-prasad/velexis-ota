// The supply reports on `platform-tenant-events` (OTA worker → platform; multi-supplier plan §4.13, "The existing
// queue to the platform"; PADR-0021 item 5): facts about a booking whose source is Velexis's, carried as ids, states
// and dates only, never a name, a contact, a document, a supplier order number or an amount the platform does not
// need. OBE-176 adds the first message, `supply.case_opened`; X-066 adds `supply.balance_refused` here, and X-067 moves
// both under one supply envelope without changing a field on the wire (the lead's ruling S17).
//
// Each message sits on the report envelope of tenant-events.ts (`TenantReportEnvelope`): no provisioning job asks for
// it, so the producer sends `jobId: null`. Its payload is closed (`additionalProperties: false`), so a stray field
// (a supplier's name, an order number, a traveller's name) is refused by `validateJob` on both sides.
//
// `supply.case_opened` (OADR-0020 item 9, the part OBE-176 builds; accepted with the owner's go for wave 80 on
// 2026-12-02, ADR-0030 item 26): one message per case that opens on a booking of a Velexis source, published after
// the commit that opened it. Proposed (lead), made after the owner's go for wave 80 and named in the wave's report,
// where the owner may change it: the payload's member names (`environment`, `bookingId`, `supplyId`, `kind`,
// `openedAt`, `deadlineAt`), the constant and type names of this file and the file's place in the package.
// 2026-12-03: accepted with the owner's go for wave 81.
import { jobMessageSchema, type JsonSchema } from "./envelope.js";
import type { TenantReportEnvelope } from "./tenant-events.js";

/** The environments of a tenant's data (`test` or `live`). */
export const SUPPLY_EVENT_ENVIRONMENTS = Object.freeze(["test", "live"] as const);
export type SupplyEventEnvironment = (typeof SUPPLY_EVENT_ENVIRONMENTS)[number];

/**
 * The kinds of an open case (the open-case mark of OBE-168, `booking_supplier_orders.open_case_kind`):
 * `paid_unticketed`, captured money without a ticket; `order_unknown`, a lost answer to the order request. OBE-198 or
 * X-067 add the other kinds of plan §4.12, additively.
 */
export const SUPPLY_CASE_KINDS = Object.freeze(["paid_unticketed", "order_unknown"] as const);
export type SupplyCaseKind = (typeof SUPPLY_CASE_KINDS)[number];

/** A supply id as the platform writes it (PBE-080): `sup_` and 16 characters of Crockford's base 32. */
export const SUPPLY_ID_PATTERN = "^sup_[0-9A-HJKMNP-TV-Z]{16}$";

/** A booking id of the OTA backend (`bkg_` and its suffix), as the OTA document's `ConsoleOpenCase.bookingId`. */
export const SUPPLY_BOOKING_ID_PATTERN = "^bkg_[0-9A-Za-z]{16,40}$";

// ---- Payloads -----------------------------------------------------------------------------------------------

/** `supply.case_opened`: a case opened on a booking of a Velexis source. */
export interface SupplyCaseOpenedPayload {
  /** The booking's environment. */
  readonly environment: SupplyEventEnvironment;
  /** The booking (`bkg_…`); the platform finds its supplier order through the ledger, never through this message. */
  readonly bookingId: string;
  /** The supply id the booking was written with (`sup_…`), current or retired. */
  readonly supplyId: string;
  readonly kind: SupplyCaseKind;
  /** When the case opened (ISO 8601 UTC). */
  readonly openedAt: string;
  /** By when the traveller gets the tickets or a full refund (ISO 8601 UTC): H hours after the capture or the opening. */
  readonly deadlineAt: string;
}

// ---- Messages -----------------------------------------------------------------------------------------------

/** `supply.case_opened` on the report envelope: `jobId` is always `null`. */
export type SupplyCaseOpenedEvent = TenantReportEnvelope<"supply.case_opened", SupplyCaseOpenedPayload>;

/** Any supply report on `platform-tenant-events`; it narrows on `name`. */
export type SupplyEvent = SupplyCaseOpenedEvent;
/** The name of a supply report on `platform-tenant-events`. */
export type SupplyEventName = SupplyEvent["name"];

/** The names of the supply reports on `platform-tenant-events`. */
export const SUPPLY_EVENT_NAMES = Object.freeze([
  "supply.case_opened",
] as const satisfies readonly SupplyEventName[]);

// ---- JSON Schemas -------------------------------------------------------------------------------------------

const UTC_DATE_TIME = {
  type: "string",
  format: "date-time",
  pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?Z$",
} as const;

/** JSON Schema of {@link SupplyCaseOpenedEvent}. */
export const supplyCaseOpenedEventSchema: JsonSchema = jobMessageSchema({
  name: "supply.case_opened",
  nullableJobId: true,
  description:
    "OTA → platform: a case opened on a booking of a Velexis source (OADR-0020 item 9). A report: jobId is null. " +
    "Ids, the kind and dates only; never a supplier order number, a name or a contact.",
  payload: {
    type: "object",
    additionalProperties: false,
    required: ["environment", "bookingId", "supplyId", "kind", "openedAt", "deadlineAt"],
    properties: {
      environment: {
        type: "string",
        enum: [...SUPPLY_EVENT_ENVIRONMENTS],
        description: "The booking's environment.",
      },
      bookingId: { type: "string", pattern: SUPPLY_BOOKING_ID_PATTERN, description: "The booking (bkg_…)." },
      supplyId: {
        type: "string",
        pattern: SUPPLY_ID_PATTERN,
        description: "The supply id the booking was written with (sup_…).",
      },
      kind: { type: "string", enum: [...SUPPLY_CASE_KINDS], description: "The case's kind." },
      openedAt: { ...UTC_DATE_TIME, description: "When the case opened." },
      deadlineAt: {
        ...UTC_DATE_TIME,
        description: "By when the traveller gets the tickets or a full refund.",
      },
    },
  },
});

/** The JSON Schema of every supply report on `platform-tenant-events`, by name. */
export const SUPPLY_EVENT_SCHEMAS: Readonly<Record<SupplyEventName, JsonSchema>> = Object.freeze({
  "supply.case_opened": supplyCaseOpenedEventSchema,
});
