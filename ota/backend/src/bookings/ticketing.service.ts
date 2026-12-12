// The issuance retries of the ticketing job (OBE-044; OADR-0008 points 3–5 and 8, OADR-0014 point 6,
// ota/docs/flows/ticketing-and-documents.md §2, §3 steps 1–4 and §4). It runs in the worker only, for one booking of
// the tenant of the current job context (ticketing.processor.ts opens it), and no database transaction is open while
// Amadeus is called (architecture §4).
//
//   1. Claim (T1). The booking is locked with `FOR NO KEY UPDATE SKIP LOCKED` (a booking another claim, worker or
//      request holds is skipped; lead decision of 2026-10-22, OADR-0014 point 6: a transaction that only holds the
//      booking's `FOR KEY SHARE`, the foreign-key lock of an insert of a booking event, an outbox row or a document
//      row, never makes the claim skip: such a transaction can only add rows that reference the booking, never change
//      the booking row the claim reads and writes, and the result step below waits for it) and checked again, whatever
//      the job said: `confirmed` with an Amadeus order, not paid by airline card (OBE-051 sends those to manual review;
//      they are never retried), paid when the tenant is suspended (OADR-0008 point 8), no cancellation holding it
//      (lead decision (1) of 2026-10-27, FIX-W31-OTA, cancellation-state.ts `cancellationHoldOf`: a cancellation's
//      claim committed less than 5 minutes ago whose outcome is not recorded, `bookings.cancellation_claimed_at`, or an
//      `undecided` DELETE without an answer; skip `cancellation_pending`, the booking stays due), and due:
//      `ticketing_status` `pending` or `failed` with `ticketing_next_attempt_at` reached, or an
//      `in_progress` claim older than TICKETING_CLAIM_TTL_MS (abandoned by a worker or request that stopped). The claim
//      writes `in_progress`, `ticketing_last_attempt_at = now` (the claim's fencing token), no next attempt and, for an
//      attempt that may issue, `ticketing_attempts + 1`; it commits before Amadeus is called. An attempt that may not
//      issue any more (ticketing-schedule.ts: the last failure was for payment reasons, eight attempts were made, or
//      the deadline is less than 2 hours away; a worker that was down can be late) only re-reads the order.
//   2. Resync. Read order through the engine (for Amadeus Flight Order Management GET), always first: tickets that an
//      earlier, timed-out call issued are recorded instead of issued twice (OADR-0008 point 4). Tickets for every
//      traveller, or for some, are recorded (step 4). A read that fails is a failed attempt: the order is never issued
//      without it.
//   3. Issue. Without tickets, and when the attempt may issue: Request ticketing through the engine (for Amadeus Flight
//      Order Issue with the OTA-merchant form of payment for the order's offers, the adapter's issue-request.ts). An
//      answer with tickets is recorded; `accepted` is stored (OBE-133, below); a refusal, an answer without tickets or
//      no answer at all (a timeout "may have issued": the next attempt starts with a resync, flow §4) is a failed
//      attempt.
//   4. Result (T2), fenced by the claim: the booking is locked again and must still be `confirmed` and `in_progress`
//      with the claim's `ticketing_last_attempt_at`; otherwise the claim was taken over (or the booking changed) and
//      nothing is written. Tickets: `booking_tickets` (a number the booking has already is kept), `ticketed` /
//      `issued` (or `partially_ticketed` / `partially_issued`), the redacted `order_snapshot`, `last_synced_at`, event
//      `booking.ticketed`. A failure: `failed` with the error code, and the next attempt of ticketing-schedule.ts with
//      event `booking.ticketing_failed`; or, when there is none, giving up (OADR-0008 point 5): no next attempt, events
//      `booking.ticketing_failed` (staff) and `booking.ticketing_delayed` (the traveller's timeline), outbox
//      `staff.ticketing_failed` and `booking.ticketing_delayed`, each once per booking (dedupe keys). The worker never
//      cancels: staff issue or cancel from the console.
//
// Staff alerts go to `storefront_settings.ops_alert_email`, else to the owners' e-mails read from the platform, else to
// OPS_ALERT_EMAIL (Velexis ops): notifications/staff-recipients.ts (OBE-055, OADR-0013 item 5). Log lines carry ids,
// attempt numbers and error codes, never an Amadeus body, a ticket or a person's data.
//
// console.bookings.issue (OBE-063, console/console-booking-actions.service.ts) takes the same claim in the API: the
// booking `FOR NO KEY UPDATE SKIP LOCKED` through TicketingRepository.lock, a fresh claim of this job or of another
// request refused (`ticketingClaimFresh`), then `in_progress` with `ticketing_last_attempt_at = now` as its fencing
// token, so the job skips the booking while staff issue it (claimSkip: `not_due`) and a staff issuance never runs
// next to the job's. Like each attempt of the job it reads the order first (step 2: tickets an earlier, timed-out call
// issued are recorded, not issued again), and its result step records the tickets with the job's own step
// (`recordIssuedTickets`). console.bookings.cancel refuses a booking while such a claim is fresh, and bookings.cancel
// too since FIX-W30-OTA; the other way round, since FIX-W31-OTA both ticketing claims leave a booking alone while a
// cancellation holds it (step 1: the job skips it, console.bookings.issue answers `409 BOOKING_NOT_MODIFIABLE` with
// `details.reason = cancellation_pending`), so neither calls Flight Order Issue on an order being deleted.
//
// The acceptance of a ticketing request (OBE-132, its step 4; multi-supplier plan §4.1, the row "Request ticketing", and
// §4.9 step 7; OADR-0020 items 5 and 9 in the part OBE-132 builds): a source that tickets later answers Request
// ticketing `accepted`. `recordTicketingAccepted` is the one function that stores it, in the caller's transaction
// whose caller locked the booking and holds its ticketing claim (`in_progress`): no ticket row, the booking not
// `ticketed`, its `ticketing_status` back to `pending` with no next attempt and no error, and the staff-only booking
// event `booking.ticketing_accepted` (TICKETING_ACCEPTED_EVENT). The acceptance is that event, as a cancellation's flag
// is one (cancellation-state.ts), not a column: no reader takes the booking for a claim in flight (it is not
// `in_progress`, so no claim is abandoned and taken over), nothing schedules a retry (no `ticketing_next_attempt_at`,
// which the CHECK `bookings_supplier_fence_ck` refuses anyway on a booking of a supplier but Amadeus), and
// `ticketingAcceptedOf`, which a ticketing claim reads after its lock, refuses a second request (checkout.complete's
// issue step, booking-orchestrator.service.ts). checkout.complete's issue step calls it, console.bookings.issue too
// (OBE-137), and the ticketing job reuses both since OBE-133 (below). The tickets come later, by polling (OBE-178).
// Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change it:
// the names `recordTicketingAccepted`,
// `ticketingAcceptedOf`, `TicketingAcceptedEvent` and TICKETING_ACCEPTED_EVENT, the event's text
// `booking.ticketing_accepted`, its summary and data, staff-only, and `pending` as the ticketing status of an accepted
// request.
// 2026-12-09: accepted with the owner's go for wave 83.
//
// OBE-137 (its step 3): `recordIssuedTickets` takes the neutral order (supply/interface NeutralOrder: its tickets with
// the adapter's redacted details, through OrderRecorder.ticketRows unchanged, and its redacted `snapshot` as
// `order_snapshot`), which console.bookings.issue reads through the engine's Request ticketing and Read order.
//
// The job through the ingestion engine (OBE-133; multi-supplier plan §4.1 and §4.9, plan key E3-10; OADR-0008 points 4
// and 5; OADR-0020 items 5 and 8 in the part this builds): steps 2 and 3 above go through the engine
// (`SupplyEngine.readOrder` and `SupplyEngine.requestTicketing`, src/supply/engine/), routed by the claimed row's
// supplier and supply id, with the order's reference, its offers and the booking's offices; this file imports nothing
// from src/supply/adapters/. For Amadeus the adapter sends the Flight Order Management GET and the Flight Order Issue
// of before, byte for byte, with the job's operation (`ticketing.issue`), request id, booking and order office.
//   - Read first: every attempt reads the order before it asks. Tickets the read shows are recorded and nothing is
//     requested (OADR-0008 point 4); a read that answers `not_found` or `unavailable`, or that the engine throws, is a
//     failed attempt and sends no request.
//   - Request once: an attempt sends at most one request, between its claim (T1) and its fenced result (T2).
//   - No repeat after `accepted`: a request the source accepted is recorded by `recordTicketingAccepted` (OBE-132). The
//     claim reads `ticketingAcceptedOf` after its lock: from then on an attempt on the booking, the branch of an
//     abandoned claim included, only reads the order (`ticketing_attempts` unchanged, as an attempt that may not issue
//     any more): tickets the read shows are recorded with `recordIssuedTickets`; otherwise the booking goes back to
//     the acceptance's state (`pending`, no next attempt, no error, no event) and waits for its tickets, which the
//     polling of OBE-178 reads.
//   - The failures: for a source the job serves (TICKETING_SUPPLIERS: Amadeus) paid by the agency, the retry schedule,
//     the 8 attempts, the deadline rule and the give-up alert of before (OADR-0008 points 4 and 5). For any other
//     source, or one paid from a supplier balance (`ticketing.payment = supplier_balance`, the source's declaration
//     read through `SupplyEngine.capabilitiesOf`), as checkout.complete's issue step does since OBE-132: `failed` with
//     no next attempt (which the CHECK `bookings_supplier_fence_ck` refuses on a booking of a supplier but Amadeus),
//     the event `booking.ticketing_failed` with `retried: false`, and the staff alert `staff.manual_review` of kind
//     `ticketing_not_resent` (TICKETING_NOT_RESENT of booking-orchestrator.service.ts, the same dedupe key) in its
//     words; nothing is sent again. The hooks of Read order and Request ticketing observe only.
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change
// it: the outcomes `accepted`, `awaiting_tickets` and `not_resent` of TicketingOutcome, an accepted booking's read that
// shows no ticket (or fails) going back to `pending` without an event, its attempt not counted, the read and request
// failures of a source that is not sent again taking the path of OBE-132, the alert's kind, dedupe key and words reused
// from OBE-132 with the job's console link and locale, and an error the engine throws read as a failed attempt with
// the error's code (`INTERNAL_ERROR` for anything but an AppError), as a call error was before.
// 2026-12-10: accepted with the owner's go for wave 84.
import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AppError } from "@velexis/errors";
import { sql } from "@velexis/db";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { Clock } from "../common/clock";
import type { WorkerConfig } from "../config";
import { InvalidNotificationError, OutboxService } from "../notifications/outbox.service";
import { storefrontUrl } from "../notifications/renderer";
import { StaffRecipients, type StaffAlertInput } from "../notifications/staff-recipients";
import type { TemplateKey } from "../notifications/templates/registry";
import { Money } from "../pricing/pricing.types";
import { SupplyEngine, type RowSource } from "../supply/engine";
import type {
  NeutralOrder,
  ReadOrderContext,
  RequestTicketingCallResult,
  RequestTicketingContext,
} from "../supply/interface";
import { AMADEUS_SUPPLIER } from "../supply/readers";
import type { PlatformTenant } from "../tenancy/platform-read.types";
import { PlatformCache } from "../tenancy/platform-cache";
import { mainLocatorIn, velexisSourceOf } from "./record-locators";
import { TenantTx, type TenantTransaction } from "../tenancy/tenant-tx";
import { BookingsRepository, type BookingChildren } from "./bookings.repository";
import { cancellationHoldOf, cancellationUndecidedOf } from "./cancellation-state";
import { OrderRecorder, ticketCoverage, ticketingStateOf, type TicketCoverage } from "./order-recorder";
import {
  nextTicketingAttempt,
  ticketingAttemptRefusal,
  type TicketingNext,
  type TicketingStop,
} from "./ticketing-schedule";
import {
  hasSupplierOrder,
  hasSupplierOrderSql,
  supplierOrderRefOf,
  type SupplierOrderColumns,
} from "./supplier-order";

/** A claim older than this counts as abandoned (OADR-0014 point 6). */
export const TICKETING_CLAIM_TTL_MS = 5 * 60_000;

/** The Velexis operation of the ticketing job's supplier calls (`supplier_requests.operation`). */
export const TICKETING_OPERATION = "ticketing.issue";

/** A signal nothing aborts: the engine gives Read order and Request ticketing no deadline of its own (OBE-133). */
const NO_DEADLINE: AbortSignal = new AbortController().signal;

/**
 * The kind of the staff alert of a ticketing request that is not sent again (OBE-133, as OBE-132's): the value of
 * TICKETING_NOT_RESENT of booking-orchestrator.service.ts, which imports this file, so the dedupe key is the same.
 */
const TICKETING_NOT_RESENT_KIND = "ticketing_not_resent";

/** The booking events the job writes, all as the system. */
const SYSTEM_ACTOR = Object.freeze({ type: "system", id: null });

/** A BCP 47 locale as the outbox accepts it. */
const LOCALE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

/** What the ticketing job reads of a booking: with the columns of its supplier order (`hasSupplierOrder`). */
export interface TicketingBookingRow extends SupplierOrderColumns {
  readonly id: string;
  readonly environment: string;
  /** `bookings.supply_id` (OBE-147): with `supplier`, the source OBE-148's helper looks up (OBE-154). */
  readonly supplyId?: string | null | undefined;
  readonly reference: string;
  readonly status: string;
  readonly customerId: string | null;
  readonly recordLocator: string | null;
  readonly ownerOfficeId: string | null;
  readonly queuingOfficeId: string | null;
  readonly ticketingStatus: string;
  readonly ticketingAttempts: number;
  readonly ticketingLastAttemptAt: Date | null;
  readonly ticketingNextAttemptAt: Date | null;
  readonly ticketingDeadlineAt: Date | null;
  readonly ticketingErrorCode: string | null;
  readonly issuedAt: Date | null;
  readonly contactEmail: string;
  readonly currency: string;
  readonly totalAmount: string;
  readonly amountPaid: string;
  readonly version: number;
  /** A payment of the booking is an airline-card payment (`payments.method = airline_card`). */
  readonly paidByAirlineCard: boolean;
  /** `bookings.cancellation_claimed_at`: a cancellation's claim whose outcome is not recorded yet (FIX-W31-OTA). */
  readonly cancellationClaimedAt: Date | null;
  /** The booking's cancellation is `undecided` (a DELETE without an answer), read after the lock (FIX-W31-OTA). */
  readonly cancellationUndecided: boolean;
}

/**
 * The suppliers whose bookings the ticketing job issues (OBE-126; multi-supplier plan §4.9, "Each background job query
 * names the supplier it serves"): Amadeus alone, as the job calls Flight Order Issue. The scan selects the bookings of
 * these suppliers only; a booking of any other supplier, or of a supplier without a registered adapter, is never
 * returned (REGISTERED_SUPPLIERS of supply-registry.ts; the reconcile scan reports the latter). Proposed (lead), made
 * after the owner's go for wave 74 and named in the wave's report, where the owner may change it: the constant's name
 * and the scan's `suppliers` option. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").
 */
export const TICKETING_SUPPLIERS: readonly string[] = Object.freeze([AMADEUS_SUPPLIER]);

/** The query options of the scan. */
export interface DueBookingsQuery {
  readonly now: Date;
  /** Only bookings with a captured amount (a suspended tenant's, OADR-0008 point 8). */
  readonly paidOnly: boolean;
  readonly limit: number;
  /** The suppliers whose bookings are selected, a query parameter: TICKETING_SUPPLIERS unless a test passes another. */
  readonly suppliers?: readonly string[];
}

/** The ticketing queries on `bookings` (tenant repository: the `tenantTx` transaction first, never a schema name). */
@Injectable()
export class TicketingRepository {
  /**
   * The ids of the bookings whose issuance is due at `now` (the claim's rule of the file header, in SQL), the longest
   * waiting first, at most `limit`: bookings of `query.suppliers` only (TICKETING_SUPPLIERS by default, OBE-126), with
   * a supplier order by the rule of supplier-order.ts (`hasSupplierOrderSql`). The partial index
   * `bookings_ticketing_retry_idx` serves the first branch.
   *
   * The supplier fence (OBE-145; multi-supplier plan §4.9, plan key BM3-04): the first branch, the retries whose time
   * has come, takes Amadeus bookings only, a predicate of its own beside `query.suppliers`, so no list a caller passes
   * widens it. The CHECK `bookings_supplier_fence_ck` of tenant migration 0010 holds the same fence in the table: a
   * booking of another supplier has no `ticketing_next_attempt_at`. The second branch, an abandoned claim, keeps the
   * list of OBE-126 alone (the block's step 1 names the retry branch). That reading and the predicate as the bound
   * value AMADEUS_SUPPLIER are Proposed (lead), made after the owner's go for wave 75 and named in the wave's report,
   * where the owner may change it. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development
   * wave").
   */
  async dueBookingIds(trx: TenantTransaction, query: DueBookingsQuery): Promise<string[]> {
    const abandonedBefore = new Date(query.now.getTime() - TICKETING_CLAIM_TTL_MS);
    const suppliers = [...(query.suppliers ?? TICKETING_SUPPLIERS)];
    let select = trx
      .selectFrom("bookings")
      .select("bookings.id")
      .where("bookings.status", "=", "confirmed")
      .where(sql<boolean>`bookings.supplier = ANY(${suppliers}::text[])`)
      .where(hasSupplierOrderSql("bookings"))
      .where((eb) =>
        eb.or([
          eb.and([
            // The retry branch is Amadeus's alone (OBE-145): no caller's list widens it.
            eb("bookings.supplier", "=", AMADEUS_SUPPLIER),
            eb("bookings.ticketing_status", "in", ["pending", "failed"]),
            eb("bookings.ticketing_next_attempt_at", "is not", null),
            eb("bookings.ticketing_next_attempt_at", "<=", query.now),
          ]),
          eb.and([
            eb("bookings.ticketing_status", "=", "in_progress"),
            eb("bookings.ticketing_last_attempt_at", "<", abandonedBefore),
          ]),
        ]),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("payments")
              .select(sql<number>`1`.as("one"))
              .whereRef("payments.booking_id", "=", "bookings.id")
              .where("payments.method", "=", "airline_card"),
          ),
        ),
      );
    if (query.paidOnly) {
      select = select.where("bookings.amount_paid", ">", "0");
    }
    const rows = await select
      .orderBy(sql`coalesce(bookings.ticketing_next_attempt_at, bookings.ticketing_last_attempt_at)`)
      .orderBy("bookings.id")
      .limit(query.limit)
      .execute();
    return rows.map((row) => row.id);
  }

  /**
   * The booking `id`, locked `FOR NO KEY UPDATE SKIP LOCKED` (the claim, see the file header) or `FOR UPDATE` (the
   * result, which waits); `undefined` when it does not exist or, with `skipLocked`, when another claim, worker or
   * request holds it (`FOR NO KEY UPDATE` or stronger; a `FOR KEY SHARE` holder never makes the claim skip). Its
   * cancellation state is read in a statement after the lock (`cancellationUndecided`), so it holds what a cancellation
   * that held the booking committed (the flag of a DELETE without an answer is a booking event, not a column of the
   * row); `cancellation_claimed_at` comes with the row, whose latest version the lock returns.
   */
  async lock(
    trx: TenantTransaction,
    id: string,
    options: { readonly skipLocked: boolean },
  ): Promise<TicketingBookingRow | undefined> {
    const query = trx
      .selectFrom("bookings")
      .select((eb) => [
        "bookings.id",
        "bookings.cancellation_claimed_at as cancellationClaimedAt",
        "bookings.environment",
        "bookings.reference",
        "bookings.status",
        "bookings.customer_id as customerId",
        "bookings.supplier as supplier",
        "bookings.supply_id as supplyId",
        "bookings.supplier_order_ref as supplierOrderRef",
        "bookings.amadeus_order_id as amadeusOrderId",
        "bookings.record_locator as recordLocator",
        "bookings.owner_office_id as ownerOfficeId",
        "bookings.queuing_office_id as queuingOfficeId",
        "bookings.ticketing_status as ticketingStatus",
        "bookings.ticketing_attempts as ticketingAttempts",
        "bookings.ticketing_last_attempt_at as ticketingLastAttemptAt",
        "bookings.ticketing_next_attempt_at as ticketingNextAttemptAt",
        "bookings.ticketing_deadline_at as ticketingDeadlineAt",
        "bookings.ticketing_error_code as ticketingErrorCode",
        "bookings.issued_at as issuedAt",
        "bookings.contact_email as contactEmail",
        "bookings.version",
        sql<string>`bookings.currency::text`.as("currency"),
        sql<string>`bookings.total_amount::text`.as("totalAmount"),
        sql<string>`bookings.amount_paid::text`.as("amountPaid"),
        eb
          .exists(
            eb
              .selectFrom("payments")
              .select(sql<number>`1`.as("one"))
              .whereRef("payments.booking_id", "=", "bookings.id")
              .where("payments.method", "=", "airline_card"),
          )
          .as("paidByAirlineCard"),
      ])
      .where("bookings.id", "=", id);
    const row = await (
      options.skipLocked ? query.forNoKeyUpdate().skipLocked() : query.forUpdate()
    ).executeTakeFirst();
    if (row === undefined) {
      return undefined;
    }
    return {
      ...row,
      paidByAirlineCard: Boolean(row.paidByAirlineCard),
      cancellationUndecided: await cancellationUndecidedOf(trx, row.id),
    };
  }
}

/** Why a ticketing job did nothing. */
export type TicketingSkip =
  /** No such booking in the tenant, or another transaction holds it. */
  | "not_claimable"
  | "not_confirmed"
  | "no_order"
  | "airline_card"
  /** A suspended tenant's booking without a captured amount. */
  | "unpaid"
  /**
   * A cancellation holds the booking (FIX-W31-OTA): its DELETE is in flight (a fresh `cancellation_claimed_at`) or
   * got no answer and is undecided; the booking stays due and a later scan tries again once the outcome is recorded.
   */
  | "cancellation_pending"
  /** Not due yet, already issued, given up, waiting for staff, or freshly claimed by someone else. */
  | "not_due";

/** What one ticketing job did (kept with the BullMQ job): ids, counts and codes, never more. */
export type TicketingOutcome =
  | { readonly outcome: "skipped"; readonly reason: TicketingSkip }
  | {
      readonly outcome: "ticketed";
      /** `resync`: Read order found tickets (no request); `issue`: Request ticketing answered with them. */
      readonly via: "resync" | "issue";
      readonly coverage: Exclude<TicketCoverage, "none">;
      readonly attempts: number;
    }
  | {
      readonly outcome: "retry_scheduled";
      readonly attempts: number;
      readonly code: string;
      /** ISO 8601. */
      readonly nextAttemptAt: string;
    }
  | {
      readonly outcome: "gave_up";
      readonly attempts: number;
      readonly code: string;
      readonly reason: TicketingStop;
    }
  /** The source accepted the request (OBE-133): stored, and the request is never sent again for the booking. */
  | { readonly outcome: "accepted"; readonly attempts: number }
  /**
   * The request was accepted before, and the read showed no ticket or failed (OBE-133): nothing was requested, and the
   * booking waits for its tickets (`pending`, no next attempt).
   */
  | { readonly outcome: "awaiting_tickets"; readonly attempts: number }
  /**
   * A failed attempt of a source that is not sent again (OBE-133, as OBE-132: not a source the job serves, or one
   * paid from a supplier balance): `failed` with no next attempt, and the staff alerted.
   */
  | { readonly outcome: "not_resent"; readonly attempts: number; readonly code: string }
  /** The claim was taken over, or the booking changed meanwhile: nothing was written. */
  | { readonly outcome: "claim_lost" };

/** A claimed booking. */
interface Claim {
  readonly booking: TicketingBookingRow;
  /** `ticketing_last_attempt_at` of the claim: its fencing token. */
  readonly claimedAt: Date;
  /** `ticketing_attempts` after the claim. */
  readonly attempts: number;
  /** Why this attempt may not issue (it only re-reads the order); `undefined` when it may. */
  readonly refusal: TicketingStop | undefined;
  /**
   * The booking's ticketing request was accepted (`ticketingAcceptedOf`, read after the claim's lock; OBE-133): the
   * attempt only reads the order and never sends a request.
   */
  readonly accepted: boolean;
  readonly environment: "test" | "live";
  /**
   * The booking's source is one Velexis supplies, told after the claim's transaction (OBE-154): the e-mails and the
   * staff alert hold the airline's record locator, or none (record-locators.ts).
   */
  readonly velexisSource: boolean;
  /**
   * A failure is retried by the schedule (OBE-133, as OBE-132): a source the job serves (TICKETING_SUPPLIERS) that is
   * not paid from a supplier balance. Told after the claim's transaction, from the source's declaration.
   */
  readonly resent: boolean;
}

/** A failed attempt, as the result step records it. */
interface Failure {
  readonly code: string;
  /** `ticketing_error` (console only): codes, never an Amadeus body. */
  readonly message: string;
  readonly supplierRequestId: string | null;
}

/** The read's outcome (Read order through the engine): the neutral order, or the code of the failure. */
type OrderReply =
  | { readonly ok: true; readonly order: NeutralOrder; readonly supplierRequestId: string | null }
  | { readonly ok: false; readonly code: string; readonly supplierRequestId: string | null };

/** The request's outcome (Request ticketing through the engine), as the result step records it. */
type IssueReply =
  | { readonly kind: "issued"; readonly order: NeutralOrder; readonly supplierRequestId: string | null }
  | { readonly kind: "accepted"; readonly supplierRequestId: string | null }
  | ({ readonly kind: "failed" } & Failure);

/** Why a booking may not be claimed at `now`, or `undefined` when it may. */
export function claimSkip(
  row: TicketingBookingRow,
  now: Date,
  tenantStatus: PlatformTenant["status"],
): TicketingSkip | undefined {
  if (row.status !== "confirmed") {
    return "not_confirmed";
  }
  if (!hasSupplierOrder(row)) {
    return "no_order";
  }
  if (row.paidByAirlineCard) {
    return "airline_card";
  }
  if (tenantStatus === "suspended" && !new Money(row.amountPaid).greaterThan(0)) {
    return "unpaid";
  }
  if (cancellationHoldOf(row, now) !== undefined) {
    return "cancellation_pending";
  }
  const retryDue =
    (row.ticketingStatus === "pending" || row.ticketingStatus === "failed") &&
    row.ticketingNextAttemptAt !== null &&
    row.ticketingNextAttemptAt.getTime() <= now.getTime();
  const abandoned =
    row.ticketingStatus === "in_progress" &&
    row.ticketingLastAttemptAt !== null &&
    now.getTime() - row.ticketingLastAttemptAt.getTime() > TICKETING_CLAIM_TTL_MS;
  return retryDue || abandoned ? undefined : "not_due";
}

/**
 * Whether a booking's ticketing claim is fresh at `now`: `in_progress` and claimed less than TICKETING_CLAIM_TTL_MS ago,
 * by this job or by a staff issuance (console.bookings.issue refuses to claim such a booking; an older claim is
 * abandoned and may be taken over).
 */
export function ticketingClaimFresh(
  row: Pick<TicketingBookingRow, "ticketingStatus" | "ticketingLastAttemptAt">,
  now: Date,
): boolean {
  return (
    row.ticketingStatus === "in_progress" &&
    row.ticketingLastAttemptAt !== null &&
    now.getTime() - row.ticketingLastAttemptAt.getTime() <= TICKETING_CLAIM_TTL_MS
  );
}

/** What the result step writes with the tickets (the event's facts). */
export interface IssuedTicketsEvent {
  readonly actor: { readonly type: string; readonly id: string | null };
  readonly summary: string;
  readonly data: Record<string, unknown>;
  readonly supplierRequestId: string | null;
  readonly requestId: string;
  readonly now: Date;
  /** Queue the traveller's `booking.ticketed` e-mail (default); the e-ticket receipts are queued in every case. */
  readonly notifyCustomer?: boolean;
  /**
   * The booking's source is one Velexis supplies, told before the caller's transaction (OBE-154; OrderRecorder.event).
   * Left out: the OTA's own source.
   */
  readonly velexisSource?: boolean | undefined;
}

/**
 * The result step of an issuance with tickets, in the caller's transaction, whose caller locked the booking and
 * checked its claim (the ticketing job's `fenced`, console.bookings.issue's own fence): `booking_tickets` (a number the
 * booking has already is kept), `ticketed` / `issued` (or `partially_ticketed` / `partially_issued`), `issued_at`, no
 * next attempt or error, the redacted `order_snapshot`, `last_synced_at`, `version + 1`, and the event
 * `booking.ticketed` (OrderRecorder.event: the receipts and, unless `notifyCustomer` is false, the e-mail). Answers the
 * statuses written.
 */
export async function recordIssuedTickets(
  trx: TenantTransaction,
  deps: { readonly bookings: BookingsRepository; readonly recorder: OrderRecorder },
  current: Pick<TicketingBookingRow, "id" | "status" | "issuedAt">,
  order: NeutralOrder,
  event: IssuedTicketsEvent,
): Promise<{ readonly status: string; readonly ticketingStatus: string }> {
  const coverage = ticketCoverage(order.travelerIds, order.tickets);
  if (coverage === "none") {
    throw new Error("recordIssuedTickets: an order without tickets");
  }
  const { now } = event;
  const travelerIds = await deps.bookings.travelerIds(trx, current.id);
  await deps.bookings.insertTickets(
    trx,
    deps.recorder.ticketRows(
      current.id,
      {
        // The neutral tickets carry their details already redacted; the record step's redactor leaves them so.
        tickets: order.tickets.map(({ details, ...ticket }) => ({ ...ticket, raw: details })),
        offers: order.offers,
      },
      travelerIds,
      now,
    ),
  );
  const state = ticketingStateOf(coverage, { issueRequested: true, policy: "issue_after_payment" });
  await deps.bookings.updateBooking(trx, current.id, {
    status: state.status,
    ticketing_status: state.ticketingStatus,
    issued_at: current.issuedAt ?? now,
    ticketing_next_attempt_at: null,
    ticketing_error_code: null,
    ticketing_error: null,
    order_snapshot: JSON.stringify(order.snapshot),
    last_synced_at: now,
    updated_at: now,
  });
  await deps.recorder.event(trx, current.id, {
    type: "booking.ticketed",
    actor: event.actor,
    statusFrom: current.status,
    statusTo: state.status,
    summary: event.summary,
    data: event.data,
    visibleToCustomer: true,
    supplierRequestId: event.supplierRequestId,
    requestId: event.requestId,
    now,
    ...(event.notifyCustomer === false ? { notifyCustomer: false } : {}),
    velexisSource: event.velexisSource,
  });
  return { status: state.status, ticketingStatus: state.ticketingStatus };
}

/** The staff-only booking event of a ticketing request the source accepted (see the file header, OBE-132). */
export const TICKETING_ACCEPTED_EVENT = "booking.ticketing_accepted";

/** What `recordTicketingAccepted` writes with (the event's facts). */
export interface TicketingAcceptedEvent {
  readonly actor: { readonly type: string; readonly id: string | null };
  /** The attempt that was accepted (`ticketing_attempts` after the claim). */
  readonly attempt: number;
  readonly supplierRequestId: string | null;
  readonly requestId: string;
  readonly now: Date;
}

/**
 * Stores a ticketing request the source accepted (see the file header, OBE-132), in the caller's transaction, whose
 * caller locked the booking and checked its claim: no ticket row, `ticketing_status` `pending` with no next attempt and
 * no error, the booking's status unchanged, and the staff-only event TICKETING_ACCEPTED_EVENT.
 */
export async function recordTicketingAccepted(
  trx: TenantTransaction,
  deps: { readonly bookings: BookingsRepository; readonly recorder: OrderRecorder },
  current: { readonly id: string; readonly status: string },
  event: TicketingAcceptedEvent,
): Promise<void> {
  const { now } = event;
  await deps.bookings.updateBooking(trx, current.id, {
    ticketing_status: "pending",
    ticketing_next_attempt_at: null,
    ticketing_error_code: null,
    ticketing_error: null,
    updated_at: now,
  });
  await deps.recorder.event(trx, current.id, {
    type: TICKETING_ACCEPTED_EVENT,
    actor: event.actor,
    statusFrom: current.status,
    statusTo: current.status,
    summary: "The ticketing request was accepted; the tickets follow and the request is not sent again.",
    data: { attempt: event.attempt },
    visibleToCustomer: false,
    supplierRequestId: event.supplierRequestId,
    requestId: event.requestId,
    now,
  });
}

/**
 * Whether the booking's ticketing request was accepted (a TICKETING_ACCEPTED_EVENT event; OBE-132), read in `trx` after
 * the caller's lock of the booking: a ticketing claim that finds it sends no second request.
 */
export async function ticketingAcceptedOf(trx: TenantTransaction, bookingId: string): Promise<boolean> {
  const row = await trx
    .selectFrom("booking_events")
    .select("id")
    .where("booking_id", "=", bookingId)
    .where("type", "=", TICKETING_ACCEPTED_EVENT)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/** The API code of a failed call: an AppError's code, `INTERNAL_ERROR` for anything else (a bug). */
function codeOf(error: unknown): string {
  return error instanceof AppError ? error.code : "INTERNAL_ERROR";
}

/** Why the job stopped, for `ticketing_error` and the staff alert. */
const STOP_TEXT: Readonly<Record<TicketingStop, string>> = Object.freeze({
  attempts_exhausted: "every automatic attempt failed",
  deadline: "the ticketing deadline is less than 2 hours away",
  payment: "the airline refused the form of payment",
});

/** The engine's row of a claimed booking: its supplier and supply id (routing by row, OBE-114). */
function rowSourceOf(booking: Pick<TicketingBookingRow, "supplier" | "supplyId">): RowSource {
  return { supplier: booking.supplier, supplyId: booking.supplyId ?? null };
}

/** The failure of a request whose answer holds no ticket: nothing was issued by it, as before the engine. */
function ticketless(supplierRequestId: string | null): IssueReply {
  return {
    kind: "failed",
    code: "TICKETING_FAILED",
    message: "Flight Order Issue answered without a ticket",
    supplierRequestId,
  };
}

/** Runs one issuance attempt of a booking (see the file header). */
@Injectable()
export class TicketingService {
  private readonly baseDomain: string;
  private readonly adminUrl: string;

  constructor(
    private readonly tx: TenantTx,
    private readonly repository: TicketingRepository,
    private readonly bookings: BookingsRepository,
    private readonly recorder: OrderRecorder,
    private readonly engine: SupplyEngine,
    private readonly outbox: OutboxService,
    private readonly staffRecipients: StaffRecipients,
    private readonly clock: Clock,
    config: ConfigService<WorkerConfig, true>,
    @InjectPinoLogger(TicketingService.name) private readonly logger: PinoLogger,
  ) {
    this.baseDomain = config.get("STOREFRONT_BASE_DOMAIN", { infer: true });
    this.adminUrl = config.get("PUBLIC_OTA_ADMIN_URL", { infer: true });
  }

  /** The platform reads OBE-148's helper looks the booking's source up in (OBE-154), after the claim's transaction. */
  @Inject(PlatformCache) private readonly platform!: PlatformCache;

  /**
   * One attempt for the booking `bookingId` of `tenant`, in the tenant's job context; `requestId` names the job in the
   * supplier calls and the events. Supplier failures are recorded, never thrown; a database error is thrown (the job
   * fails and BullMQ retries it; a claim it left behind is abandoned after 5 minutes).
   */
  async attempt(tenant: PlatformTenant, bookingId: string, requestId: string): Promise<TicketingOutcome> {
    const claimed = await this.claim(tenant, bookingId);
    if (typeof claimed === "string") {
      this.logger.debug({ bookingId, reason: claimed }, "bookings.ticketing_skipped");
      return { outcome: "skipped", reason: claimed };
    }
    // OBE-154: the booking's source, after the claim's transaction and before the calls (record-locators.ts); OBE-133:
    // whether a failure is retried, from the source's declaration.
    const claim: Claim = {
      ...claimed,
      velexisSource: await velexisSourceOf(this.platform, tenant.id, claimed.booking),
      resent: this.resentOf(claimed.booking),
    };
    const context: ReadOrderContext & RequestTicketingContext = {
      tenantId: tenant.id,
      environment: claim.environment,
      operation: TICKETING_OPERATION,
      requestId,
      bookingId,
      signal: NO_DEADLINE,
    };

    // Step 2: the resync, always first (read first, OBE-133).
    const resynced = await this.readOrder(context, claim.booking);
    if (resynced.ok && ticketCoverage(resynced.order.travelerIds, resynced.order.tickets) !== "none") {
      return await this.recordTickets(
        tenant,
        claim,
        resynced.order,
        "resync",
        resynced.supplierRequestId,
        requestId,
      );
    }
    if (claim.accepted) {
      // No repeat after `accepted` (OBE-133, step 4): the read found nothing to record, and nothing is requested.
      return await this.awaitTickets(claim, resynced);
    }
    if (claim.refusal !== undefined) {
      // No issuance any more: the resync found nothing to record, so the job gives up.
      return await this.recordFailure(
        tenant,
        claim,
        {
          code: claim.booking.ticketingErrorCode ?? "TICKETING_FAILED",
          message: `No further automatic issuance: ${STOP_TEXT[claim.refusal]}`,
          supplierRequestId: resynced.supplierRequestId,
        },
        requestId,
      );
    }
    if (!resynced.ok) {
      return await this.recordFailure(
        tenant,
        claim,
        {
          code: resynced.code,
          message: `Flight Order Management GET failed: ${resynced.code}; the order is not issued without a resync`,
          supplierRequestId: resynced.supplierRequestId,
        },
        requestId,
      );
    }

    // Step 3: the issuance, one request at most (OBE-133, step 3).
    const issued = await this.requestTicketing(context, claim.booking, resynced.order);
    switch (issued.kind) {
      case "issued":
        return await this.recordTickets(
          tenant,
          claim,
          issued.order,
          "issue",
          issued.supplierRequestId,
          requestId,
        );
      case "accepted":
        return await this.recordAccepted(claim, issued.supplierRequestId, requestId);
      case "failed":
        return await this.recordFailure(tenant, claim, issued, requestId);
    }
  }

  // ---- Step 1: the claim -------------------------------------------------------------------------------------------

  private async claim(
    tenant: PlatformTenant,
    bookingId: string,
  ): Promise<Omit<Claim, "velexisSource" | "resent"> | TicketingSkip> {
    return await this.tx.run(async (trx) => {
      const now = this.clock.now();
      const row = await this.repository.lock(trx, bookingId, { skipLocked: true });
      if (row === undefined) {
        return "not_claimable";
      }
      const skip = claimSkip(row, now, tenant.status);
      if (skip !== undefined) {
        return skip;
      }
      if (row.environment !== "test" && row.environment !== "live") {
        return "not_claimable";
      }
      // OBE-133: read after the lock, so an acceptance that committed first is seen here.
      const accepted = await ticketingAcceptedOf(trx, row.id);
      const refusal = accepted
        ? undefined
        : ticketingAttemptRefusal({
            attempts: row.ticketingAttempts,
            at: now,
            deadlineAt: row.ticketingDeadlineAt,
            lastErrorCode: row.ticketingErrorCode,
          });
      // An attempt that may not issue (refused, or after `accepted`) only reads the order and is not counted.
      const attempts = refusal === undefined && !accepted ? row.ticketingAttempts + 1 : row.ticketingAttempts;
      await this.bookings.updateBooking(trx, row.id, {
        ticketing_status: "in_progress",
        ticketing_attempts: attempts,
        ticketing_last_attempt_at: now,
        ticketing_next_attempt_at: null,
        updated_at: now,
      });
      this.logger.info(
        {
          bookingId: row.id,
          attempt: attempts,
          resyncOnly: refusal !== undefined || accepted,
          accepted,
          abandoned: row.ticketingStatus === "in_progress",
        },
        "bookings.ticketing_claimed",
      );
      return { booking: row, claimedAt: now, attempts, refusal, accepted, environment: row.environment };
    });
  }

  /**
   * Whether a failure of the booking is retried (OBE-133, as OBE-132's issue step): a source the job serves, not paid
   * from a supplier balance. A source the engine does not know keeps the rule of its supplier (its read fails anyway).
   */
  private resentOf(booking: TicketingBookingRow): boolean {
    if (!TICKETING_SUPPLIERS.includes(booking.supplier)) {
      return false;
    }
    try {
      return this.engine.capabilitiesOf(rowSourceOf(booking)).ticketing.payment !== "supplier_balance";
    } catch {
      return true;
    }
  }

  // ---- Steps 2 and 3: the engine -----------------------------------------------------------------------------------

  /** Read order of the booking's order through the engine (for Amadeus Flight Order Management GET). */
  private async readOrder(context: ReadOrderContext, booking: TicketingBookingRow): Promise<OrderReply> {
    try {
      const answer = await this.engine.readOrder(context, rowSourceOf(booking), {
        supplierOrderRef: supplierOrderRefOf(booking) ?? "",
        ownerOfficeId: booking.ownerOfficeId,
        queuingOfficeId: booking.queuingOfficeId,
        include: [],
        fareRules: [],
      });
      if (answer.outcome === "order") {
        return { ok: true, order: answer.order, supplierRequestId: answer.call.supplierRequestId };
      }
      const code = answer.error.code;
      if (answer.outcome === "unavailable" && answer.call !== null) {
        // The source answered, with an order its reader cannot read.
        this.logger.warn({ bookingId: booking.id }, "bookings.ticketing_order_unreadable");
      } else {
        this.logger.warn(
          { bookingId: booking.id, code, outcome: answer.outcome },
          "bookings.ticketing_resync_failed",
        );
      }
      return { ok: false, code, supplierRequestId: answer.call?.supplierRequestId ?? null };
    } catch (error) {
      const code = codeOf(error);
      this.logger.warn({ bookingId: booking.id, code }, "bookings.ticketing_resync_failed");
      return { ok: false, code, supplierRequestId: null };
    }
  }

  /**
   * Request ticketing of the booking's order through the engine, for the offers the resync read (for Amadeus Flight
   * Order Issue with the OTA-merchant form of payment), sent once.
   */
  private async requestTicketing(
    context: RequestTicketingContext,
    booking: TicketingBookingRow,
    order: NeutralOrder,
  ): Promise<IssueReply> {
    let answer: RequestTicketingCallResult;
    try {
      answer = await this.engine.requestTicketing(context, rowSourceOf(booking), {
        supplierOrderRef: supplierOrderRefOf(booking) ?? order.supplierOrderRef,
        supplierOfferRefs: order.offers.map((offer) => offer.supplierOfferRef),
        ownerOfficeId: booking.ownerOfficeId,
        queuingOfficeId: booking.queuingOfficeId,
      });
    } catch (error) {
      const code = codeOf(error);
      this.logger.warn({ bookingId: booking.id, code }, "bookings.issue_failed");
      return { kind: "failed", code, message: `Flight Order Issue failed: ${code}`, supplierRequestId: null };
    }
    const supplierRequestId = answer.call?.supplierRequestId ?? null;
    switch (answer.outcome) {
      case "issued":
        if (ticketCoverage(answer.order.travelerIds, answer.order.tickets) !== "none") {
          return { kind: "issued", order: answer.order, supplierRequestId };
        }
        return ticketless(supplierRequestId);
      case "accepted":
        return { kind: "accepted", supplierRequestId };
      case "unknown":
        if (answer.unreadable === true) {
          // The source answered 2xx, so the tickets may exist: the next attempt's resync reads them.
          this.logger.warn({ bookingId: booking.id }, "bookings.ticketing_issue_unreadable");
          return {
            kind: "failed",
            code: answer.error.code,
            message: `Flight Order Issue failed: ${answer.error.code}`,
            supplierRequestId,
          };
        }
        if (answer.call !== null && answer.error.code === "TICKETING_FAILED") {
          // The source answered without a ticket: nothing was issued by this answer.
          return ticketless(supplierRequestId);
        }
        break;
      case "rejected":
      case "balance_refused":
        break;
    }
    const code = answer.error.code;
    this.logger.warn({ bookingId: booking.id, code, outcome: answer.outcome }, "bookings.issue_failed");
    return { kind: "failed", code, message: `Flight Order Issue failed: ${code}`, supplierRequestId };
  }

  // ---- Step 4: the result ------------------------------------------------------------------------------------------

  /**
   * The booking locked again, or `undefined` when the claim is no longer this job's: the booking is not `confirmed`
   * and `in_progress` with the claim's `ticketing_last_attempt_at` any more.
   */
  private async fenced(trx: TenantTransaction, claim: Claim): Promise<TicketingBookingRow | undefined> {
    const current = await this.repository.lock(trx, claim.booking.id, { skipLocked: false });
    if (
      current?.status !== "confirmed" ||
      current.ticketingStatus !== "in_progress" ||
      current.ticketingLastAttemptAt?.getTime() !== claim.claimedAt.getTime()
    ) {
      this.logger.warn(
        { bookingId: claim.booking.id, attempt: claim.attempts, version: current?.version },
        "bookings.ticketing_claim_lost",
      );
      return undefined;
    }
    if (current.version !== claim.booking.version + 1) {
      // Changed meanwhile by something that keeps out of ticketing (contacts, tags): the claim still holds.
      this.logger.debug(
        { bookingId: current.id, claimedVersion: claim.booking.version + 1, version: current.version },
        "bookings.ticketing_concurrent_change",
      );
    }
    return current;
  }

  private async recordTickets(
    tenant: PlatformTenant,
    claim: Claim,
    order: NeutralOrder,
    via: "resync" | "issue",
    supplierRequestId: string | null,
    requestId: string,
  ): Promise<TicketingOutcome> {
    const coverage = ticketCoverage(order.travelerIds, order.tickets);
    if (coverage === "none") {
      throw new Error("recordTickets: an order without tickets");
    }
    const written = await this.tx.run(async (trx) => {
      const now = this.clock.now();
      const current = await this.fenced(trx, claim);
      if (current === undefined) {
        return false;
      }
      // The neutral order the engine answered, its tickets and snapshot redacted by the adapter (OBE-133).
      await recordIssuedTickets(trx, { bookings: this.bookings, recorder: this.recorder }, current, order, {
        actor: SYSTEM_ACTOR,
        summary:
          via === "resync" ? "E-tickets issued (found at the airline and recorded)." : "E-tickets issued.",
        data: {
          tickets: order.tickets.map((ticket) => ticket.documentNumber),
          attempt: claim.attempts,
          via,
        },
        supplierRequestId,
        requestId,
        now,
        velexisSource: claim.velexisSource,
      });
      return true;
    });
    if (!written) {
      return { outcome: "claim_lost" };
    }
    this.logger.info(
      { tenantId: tenant.id, bookingId: claim.booking.id, attempt: claim.attempts, via, coverage },
      "bookings.ticketed",
    );
    return { outcome: "ticketed", via, coverage, attempts: claim.attempts };
  }

  /**
   * A request the source accepted (OBE-133, step 4), fenced by the claim: `recordTicketingAccepted` (OBE-132), so no
   * attempt sends a request for the booking again.
   */
  private async recordAccepted(
    claim: Claim,
    supplierRequestId: string | null,
    requestId: string,
  ): Promise<TicketingOutcome> {
    const written = await this.tx.run(async (trx) => {
      const now = this.clock.now();
      const current = await this.fenced(trx, claim);
      if (current === undefined) {
        return false;
      }
      await recordTicketingAccepted(
        trx,
        { bookings: this.bookings, recorder: this.recorder },
        { id: current.id, status: current.status },
        { actor: SYSTEM_ACTOR, attempt: claim.attempts, supplierRequestId, requestId, now },
      );
      return true;
    });
    if (!written) {
      return { outcome: "claim_lost" };
    }
    this.logger.info({ bookingId: claim.booking.id, attempt: claim.attempts }, "bookings.ticketing_accepted");
    return { outcome: "accepted", attempts: claim.attempts };
  }

  /**
   * An attempt after `accepted` whose read showed no ticket, or failed (OBE-133, step 4): nothing was requested, and
   * the booking goes back to the acceptance's state, fenced by the claim (`pending`, no next attempt, no error), with
   * no event. Its tickets come with a later read (OBE-178's polling, or a later attempt).
   */
  private async awaitTickets(claim: Claim, read: OrderReply): Promise<TicketingOutcome> {
    const written = await this.tx.run(async (trx) => {
      const now = this.clock.now();
      const current = await this.fenced(trx, claim);
      if (current === undefined) {
        return false;
      }
      await this.bookings.updateBooking(trx, current.id, {
        ticketing_status: "pending",
        ticketing_next_attempt_at: null,
        ticketing_error_code: null,
        ticketing_error: null,
        updated_at: now,
      });
      return true;
    });
    if (!written) {
      return { outcome: "claim_lost" };
    }
    this.logger.info(
      { bookingId: claim.booking.id, attempt: claim.attempts, ...(read.ok ? {} : { code: read.code }) },
      "bookings.ticketing_awaiting_tickets",
    );
    return { outcome: "awaiting_tickets", attempts: claim.attempts };
  }

  /**
   * A failed attempt of a source that is not sent again (OBE-133, as OBE-132's issue step), in the result's
   * transaction: `failed` with no next attempt, the event `booking.ticketing_failed` with `retried: false`, and the
   * staff alert of kind TICKETING_NOT_RESENT_KIND.
   */
  private async recordNotResent(
    trx: TenantTransaction,
    tenant: PlatformTenant,
    claim: Claim,
    current: TicketingBookingRow,
    failure: Failure,
    requestId: string,
    now: Date,
  ): Promise<void> {
    await this.bookings.updateBooking(trx, current.id, {
      ticketing_status: "failed",
      ticketing_next_attempt_at: null,
      ticketing_error_code: failure.code,
      ticketing_error: `The ticketing request failed: ${failure.code}`,
      updated_at: now,
    });
    await this.recorder.event(trx, current.id, {
      type: "booking.ticketing_failed",
      actor: SYSTEM_ACTOR,
      statusFrom: current.status,
      statusTo: current.status,
      summary: "The ticketing request failed; it is not sent again automatically, and the staff were told.",
      data: { attempt: claim.attempts, code: failure.code, retried: false },
      visibleToCustomer: false,
      supplierRequestId: failure.supplierRequestId,
      requestId,
      now,
    });
    const settings = await this.bookings.settings(trx);
    const recordLocator = (await mainLocatorIn(trx, current, claim.velexisSource)) ?? "";
    await this.alert(trx, current.id, {
      templateKey: "staff.manual_review",
      locale: settings?.defaultLocale ?? tenant.defaultLocale,
      bookingId: current.id,
      dedupeKey: `staff.manual_review:${current.id}:${TICKETING_NOT_RESENT_KIND}`,
      data: {
        booking: { reference: current.reference, recordLocator, consoleUrl: this.consoleUrl(current.id) },
        review: {
          reason:
            "The ticketing request for this booking failed and is not sent again automatically. " +
            "Check the order with the supplier before you issue it or refund the customer.",
        },
      },
    });
  }

  /** The console's page of the booking, in the OTA admin. */
  private consoleUrl(bookingId: string): string {
    return new URL(
      `bookings/${bookingId}`,
      this.adminUrl.endsWith("/") ? this.adminUrl : `${this.adminUrl}/`,
    ).toString();
  }

  private async recordFailure(
    tenant: PlatformTenant,
    claim: Claim,
    failure: Failure,
    requestId: string,
  ): Promise<TicketingOutcome> {
    const result = await this.tx.run(async (trx) => {
      const now = this.clock.now();
      const current = await this.fenced(trx, claim);
      if (current === undefined) {
        return undefined;
      }
      if (claim.refusal === undefined && !claim.resent) {
        await this.recordNotResent(trx, tenant, claim, current, failure, requestId, now);
        return "not_resent" as const;
      }
      const next: TicketingNext =
        claim.refusal === undefined
          ? nextTicketingAttempt({
              attempts: claim.attempts,
              failedAt: now,
              deadlineAt: current.ticketingDeadlineAt,
              errorCode: failure.code,
            })
          : { kind: "stop", reason: claim.refusal };
      const message =
        next.kind === "retry" ? failure.message : `${failure.message}; gave up: ${STOP_TEXT[next.reason]}`;
      await this.bookings.updateBooking(trx, current.id, {
        ticketing_status: "failed",
        ticketing_next_attempt_at: next.kind === "retry" ? next.at : null,
        ticketing_error_code: failure.code,
        ticketing_error: message,
        updated_at: now,
      });
      await this.recorder.event(trx, current.id, {
        type: "booking.ticketing_failed",
        actor: SYSTEM_ACTOR,
        statusFrom: current.status,
        statusTo: current.status,
        summary:
          next.kind === "retry"
            ? "The airline did not issue the tickets yet; the issuance is retried."
            : "The airline did not issue the tickets; staff must issue them from the console.",
        data: {
          attempt: claim.attempts,
          code: failure.code,
          nextAttemptAt: next.kind === "retry" ? next.at.toISOString() : null,
          ...(next.kind === "stop" ? { stop: next.reason } : {}),
        },
        visibleToCustomer: false,
        supplierRequestId: failure.supplierRequestId,
        requestId,
        now,
      });
      if (next.kind === "stop") {
        await this.recorder.event(trx, current.id, {
          type: "booking.ticketing_delayed",
          actor: SYSTEM_ACTOR,
          statusFrom: current.status,
          statusTo: current.status,
          summary: "Your e-tickets are delayed; our team will issue them as soon as possible.",
          visibleToCustomer: true,
          requestId,
          // One millisecond after the failure it follows: the timeline orders by time, then by the random id.
          now: new Date(now.getTime() + 1),
        });
        await this.giveUpAlerts(trx, tenant, current, claim.velexisSource, {
          code: failure.code,
          message: `The automatic issuance stopped: ${STOP_TEXT[next.reason]}. Issue the tickets or cancel the booking from the console.`,
          attempts: claim.attempts,
        });
      }
      return next;
    });
    if (result === undefined) {
      return { outcome: "claim_lost" };
    }
    if (result === "not_resent") {
      this.logger.error(
        { tenantId: tenant.id, bookingId: claim.booking.id, attempt: claim.attempts, code: failure.code },
        "bookings.ticketing_not_resent",
      );
      return { outcome: "not_resent", attempts: claim.attempts, code: failure.code };
    }
    if (result.kind === "retry") {
      this.logger.warn(
        {
          tenantId: tenant.id,
          bookingId: claim.booking.id,
          attempt: claim.attempts,
          code: failure.code,
          nextAttemptAt: result.at.toISOString(),
        },
        "bookings.ticketing_retry_scheduled",
      );
      return {
        outcome: "retry_scheduled",
        attempts: claim.attempts,
        code: failure.code,
        nextAttemptAt: result.at.toISOString(),
      };
    }
    this.logger.error(
      {
        tenantId: tenant.id,
        bookingId: claim.booking.id,
        attempt: claim.attempts,
        code: failure.code,
        reason: result.reason,
      },
      "bookings.ticketing_given_up",
    );
    return { outcome: "gave_up", attempts: claim.attempts, code: failure.code, reason: result.reason };
  }

  // ---- Giving up: the e-mails --------------------------------------------------------------------------------------

  /** `staff.ticketing_failed` and `booking.ticketing_delayed`, once per booking each (their dedupe keys). */
  private async giveUpAlerts(
    trx: TenantTransaction,
    tenant: PlatformTenant,
    booking: TicketingBookingRow,
    velexisSource: boolean,
    failure: { readonly code: string; readonly message: string; readonly attempts: number },
  ): Promise<void> {
    const settings = await this.bookings.settings(trx);
    const children = await this.bookings.children(trx, booking.id);
    // OBE-154: the helper's main locator, "" without one (record-locators.ts).
    const recordLocator = (await mainLocatorIn(trx, booking, velexisSource)) ?? "";
    const consoleUrl = this.consoleUrl(booking.id);
    await this.alert(trx, booking.id, {
      templateKey: "staff.ticketing_failed",
      locale: settings?.defaultLocale ?? tenant.defaultLocale,
      bookingId: booking.id,
      dedupeKey: `staff.ticketing_failed:${booking.id}`,
      data: {
        booking: { reference: booking.reference, recordLocator, consoleUrl },
        failure: { code: failure.code, message: failure.message, attempts: failure.attempts },
      },
    });
    const primary = children.contacts.find((contact) => contact.isPrimary) ?? children.contacts[0];
    const language = primary?.language ?? null;
    await this.enqueue(trx, booking.id, "booking.ticketing_delayed", {
      templateKey: "booking.ticketing_delayed",
      to: primary?.email ?? booking.contactEmail,
      locale:
        language !== null && LOCALE.test(language)
          ? language
          : (settings?.defaultLocale ?? tenant.defaultLocale),
      customerId: booking.customerId,
      bookingId: booking.id,
      dedupeKey: `booking.ticketing_delayed:${booking.id}`,
      data: { booking: this.travellerBooking(tenant, booking, recordLocator, children, primary) },
    });
  }

  /** The `booking.*` variables of a traveller e-mail, from the stored booking. */
  private travellerBooking(
    tenant: PlatformTenant,
    booking: TicketingBookingRow,
    recordLocator: string,
    children: BookingChildren,
    primary: BookingChildren["contacts"][number] | undefined,
  ): Record<string, unknown> {
    return {
      reference: booking.reference,
      recordLocator,
      url: `${storefrontUrl(tenant.key, this.baseDomain)}/booking.html?id=${booking.id}`,
      total: { amount: booking.totalAmount, currency: booking.currency },
      contact: { firstName: primary?.firstName ?? "", lastName: primary?.lastName ?? "" },
      travellers: children.travelers.map((traveler) => ({
        firstName: traveler.firstName,
        lastName: traveler.lastName,
      })),
      segments: children.segments.map((segment) => ({
        origin: segment.departureIata,
        destination: segment.arrivalIata,
        departureAt: segment.departureLocal,
        arrivalAt: segment.arrivalLocal,
        carrierCode: segment.carrierCode,
        flightNumber: segment.flightNumber,
      })),
    };
  }

  /** Queues a staff alert to the OTA's staff (see the file header); a refused call is logged and skipped, as below. */
  private async alert(trx: TenantTransaction, bookingId: string, input: StaffAlertInput): Promise<void> {
    try {
      await this.staffRecipients.enqueue(trx, input);
    } catch (error) {
      if (!(error instanceof InvalidNotificationError)) {
        throw error;
      }
      this.logger.error({ bookingId, template: input.templateKey }, "bookings.ticketing_alert_invalid");
    }
  }

  /**
   * Queues one e-mail; a call the outbox refuses (InvalidNotificationError, raised before any SQL: a recipient that is
   * not one address, say) is logged and skipped, so the booking's state is recorded all the same.
   */
  private async enqueue(
    trx: TenantTransaction,
    bookingId: string,
    key: TemplateKey,
    input: Parameters<OutboxService["enqueue"]>[1],
  ): Promise<void> {
    try {
      await this.outbox.enqueue(trx, input);
    } catch (error) {
      if (!(error instanceof InvalidNotificationError)) {
        throw error;
      }
      this.logger.error({ bookingId, template: key }, "bookings.ticketing_alert_invalid");
    }
  }
}
