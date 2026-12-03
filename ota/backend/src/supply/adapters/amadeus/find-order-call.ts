// The Amadeus adapter's Find order call (OBE-135; multi-supplier plan §4.1, the row "Find order", and §4.2, the
// capability "Find order", plan key E3-12; ADR-0030 items 1 and 4, OADR-0019 items 2, 8 and 9; OADR-0003 points 3 to
// 5): the search for a booking's order after a lost answer of Flight Create Orders, and the read of the order whose
// record locator staff give when they close a booking's review, as the file header of amadeus.adapter.ts ("Find
// order") describes it. The engine (src/supply/engine/) calls it through the adapter that the supply registry holds;
// no business module does. Like every file of the folder it imports no business module (X-060 step 2).
//
// The search after a lost answer (`where.kind` `search`; the declaration's `queue_and_remark`) moved here unchanged
// from bookings/reconcile.service.ts (its step 2), with its helpers and their limits: Queue List of the booking's queue
// in the booking's queuing office (at most RECONCILE_QUEUE_LIST_MAX PNRs), then every PNR created between the order's
// send − 1 min and + 5 min (Queue List gives the minute, read in UTC) whose travellers' names include the lead
// traveller's last name, the closest in time first (`queueCandidates`), read by record locator (Get Flight Order by
// Record Locator), at most RECONCILE_MAX_READS per attempt (`readSlice`: the next attempt reads the next ones). An order
// is accepted only when it carries the general remark `VELEXIS <reference>` with sub-type BACKOFFICE
// (`carriesVelexisRemark`, `orderOfBooking`): a name alone never is. A read Amadeus answers `404` (cancelled, purged)
// is a PNR that is not the booking's. A search that could not read every PNR that may be the order is `incomplete`
// (FIND_ORDER_GAPS, lead decision of 2026-10-21, third batch): Queue List failed, answered something else than a list,
// or may have left PNRs out (`listedGap`); an entry that may be the order has no record locator or no readable names;
// the cap was reached; a read failed or timed out; or the order with the remark cannot be read. `transient` says
// whether only transient failures left it so (`transientFailure`: lead decision (3) of 2026-10-22). Only a complete
// search that finds no order with the remark answers `absent` (`no_remark`). Every answer after a Queue List that
// could be read carries the queue's entries (`queueEntries`), for the reconciliation's alert of a queue that is nearly
// full. Both calls name the booking's queuing office (`findOrderCallContext`), the office its order was sent to, so the
// releasing-office rule of connection-resolver.ts (OBE-079) serves them with the credentials that can see it. A
// lookup without the booking's queue is a defect of the caller, which asks for the queue first (the reconciliation's
// `no_queue`): it throws.
//
// The read by record locator (`record_locator`) moved here from console/review-closure.service.ts (`readOrder`, its
// step 3): Get Flight Order by Record Locator in the booking's queuing office, the orders of offices that are not the
// tenant's withheld from the answer and from the tenant's `supplier_requests` row (PNR import's office rule:
// `orderOfficeOf`, `partitionOrders`, `withheldBody` and `withheldResponseOf`, this file's copies of
// console/pnr-import.service.ts, which find-order-call.test.ts compares with the originals), and the order accepted
// only when it carries the booking's remark, as above. Its answers: `absent` with `no_order` for Amadeus's `404` (its
// error) or a `200` without an order (`404 NOT_FOUND` with `error.supplier` `{ provider: "amadeus", status }`, the
// client's mark of an answer without issues), `other_office` when every order is another office's, and `no_remark`
// when none of the tenant's carries the remark; `incomplete` with `order_unreadable` for an order with the remark that
// cannot be read, and with `read_failed` for any other client error (its error) or an answer that is no JSON object
// (`502 SUPPLIER_ERROR`); any other error is a defect and is thrown, as before the move.
//
// `found` answers the neutral order of order-reader.ts (`neutralOrderOf`), redacted, with the call log of the read
// that found it. Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the
// owner may change it: the class `AmadeusFindOrderCall`, this file's name, `findOrderCallContext`, the copies of the
// remark's prefix and sub-type (VELEXIS_REMARK_PREFIX and VELEXIS_REMARK_SUBTYPE, compared with bookings/ in the test)
// and of the office rule, `incomplete` with `500 INTERNAL_ERROR` for a failure of Queue List that is no client error
// (the search's `INTERNAL_ERROR` code before the move), and the answers of the read by record locator above.
// 2026-12-01: accepted with the owner's go for wave 78.
//
// 2026-12-02 (OBE-151 step 4): the read by record locator marks a `200` without an order with `error.supplier` only
// when the call was made on the OTA's own credentials (`reply.call.credentialSource` `tenant`, error-mapper.ts
// `ownSupplierIssue`); Amadeus's own `404` carries its issue by the same rule, in the client. For a source Velexis
// supplies, `absent` `no_order` carries an error without the issue, and the console's review closure answers it with
// the neutral reason only.
import { AppError, isAppError } from "@velexis/errors";
import type {
  FindOrderCall,
  FindOrderCallResult,
  FindOrderContext,
  FindOrderGap,
  FindOrderQuery,
  FindOrderWhere,
} from "../../interface";
import type { AmadeusClient } from "./amadeus.client";
import type { AmadeusCallContext } from "./call-context";
import { AmadeusCallError, ownSupplierIssue } from "./error-mapper";
import { neutralOrderOf, readCreatedOrder, type CreatedOrder } from "./order-reader";
import { AMADEUS_SUPPLIER } from "./supplier";

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

// ---- Limits (OADR-0003 point 4) -------------------------------------------------------------------------------------

/** A PNR is a candidate when Queue List says it was created from this long before the order was sent … */
export const RECONCILE_CREATED_BEFORE_MS = 60_000;
/** … to this long after. */
export const RECONCILE_CREATED_AFTER_MS = 5 * 60_000;

/**
 * By-reference reads of one attempt, at most: a safety cap far above the candidates of a booking queue (the PNRs of
 * one lead last name created within six minutes). An attempt that has more candidates reads this many and is
 * incomplete; the next attempt reads the next ones (`readSlice`). Before the lead decision of 2026-10-21 (third
 * batch) an attempt read three, so a fourth PNR of the same minute could stay unread and the order be voided.
 */
export const RECONCILE_MAX_READS = 50;

/**
 * The `max` of the reconciliation's Queue List: an answer that holds this many PNRs, or whose `meta.count` says the
 * queue holds more than it lists, may have left the order out, so its search is incomplete (an assumption to confirm
 * with Amadeus with the queue convention, OADR-0003 follow-ups).
 */
export const RECONCILE_QUEUE_LIST_MAX = 500;

/** The originating system of every Velexis order (Get Flight Order by Record Locator supports only this one). */
const ORIGIN_SYSTEM_CODE = "GDS";

/** The word before the booking's reference in its general remark (bookings/booking-reference.ts, compared in the test). */
export const VELEXIS_REMARK_PREFIX = "VELEXIS";

/** The sub-type of the booking's general remark (bookings/order-request.builder.ts, compared in the test). */
export const VELEXIS_REMARK_SUBTYPE = "BACKOFFICE";

// ---- The search, without I/O ----------------------------------------------------------------------------------------

/** A PNR of Queue List worth reading by record locator. */
export interface QueueCandidate {
  readonly recordLocator: string;
  /** Its creation, to the minute, as Queue List gives it; `null` when the entry's creation cannot be read. */
  readonly createdAt: Date | null;
}

/** What a Queue List answer says about the booking's order (`queueCandidates`). */
export interface QueueCandidates {
  /**
   * Every PNR that may be the order, each record locator once: created within the window, or at a time that cannot be
   * read, with a traveller of the lead's last name; the closest in time first, those of an unknown time last.
   */
  readonly candidates: readonly QueueCandidate[];
  /**
   * Entries that may be the order but are not read: within the window (or of an unknown time), with the lead's last
   * name but no record locator, or whose travellers' names cannot be read (without the lead's name, any other PNR).
   */
  readonly unreadable: number;
  /** The answer may list fewer PNRs than the queue holds (RECONCILE_QUEUE_LIST_MAX, `meta.count`). */
  readonly truncated: boolean;
  /**
   * How many entries the queue holds as far as the answer tells: its entries, or its `meta.count` when that says
   * more (the reconciliation's alert of a queue that is nearly full).
   */
  readonly entries: number;
}

/** `meta.count` of a Queue List answer, a number or a decimal string (the specification's example); else `undefined`. */
function queueCountOf(meta: unknown): number | undefined {
  const count = isRecord(meta) ? meta["count"] : undefined;
  if (typeof count === "number" && Number.isInteger(count) && count >= 0) {
    return count;
  }
  return typeof count === "string" && /^\d{1,9}$/.test(count) ? Number(count) : undefined;
}

/** The last names of a Queue List entry's travellers, or `undefined` when it names none that can be read. */
function queueLastNamesOf(entry: JsonObject): string[] | undefined {
  const names = records(entry["travelers"])
    .flatMap((traveler) => records(traveler["names"]))
    .map((name) => comparableName(name["lastName"]))
    .filter((name) => name !== "");
  return names.length > 0 ? names : undefined;
}

/** A name as compared: no accents, upper case, letters only (`Müller-Lüdenscheidt` → `MULLERLUDENSCHEIDT`). */
export function comparableName(value: unknown): string {
  return typeof value === "string"
    ? value
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toUpperCase()
        .replace(/[^A-Z]/g, "")
    : "";
}

/**
 * The creation instant of a Queue List entry: `creation.dateTime` to the minute (`2027-01-15T07:15`), read in UTC
 * unless it names its offset; `undefined` when it cannot be read.
 */
export function queueCreationOf(entry: JsonObject): Date | undefined {
  const creation = isRecord(entry["creation"]) ? entry["creation"]["dateTime"] : undefined;
  if (typeof creation !== "string") {
    return undefined;
  }
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?$/.exec(
    creation,
  );
  if (match === null) {
    return undefined;
  }
  const instant = new Date(`${match[1]}T${match[2]}:${match[3] ?? "00"}${match[4] ?? "Z"}`);
  return Number.isNaN(instant.getTime()) ? undefined : instant;
}

/** The record locator of a Queue List entry: the part of its `id` before the creation day (`ABC123-2027-01-15`). */
export function queueRecordLocatorOf(entry: JsonObject): string | undefined {
  const id = entry["id"];
  const match = typeof id === "string" ? /^([A-Za-z0-9]{5,8})(?:-|$)/.exec(id) : null;
  return match?.[1]?.toUpperCase();
}

/**
 * The PNRs of a Queue List answer that may be the booking's order (see the file header): created within the window
 * around `startedAt` (the entry's minute counts from its start), or at a time that cannot be read, with a traveller of
 * the lead's last name; every one of them, the closest in time first, each record locator once (lead decision of
 * 2026-10-21, third batch: an order is never left unread because others of its minute came first). The entries that
 * may be the order but cannot be read, and whether the answer may be truncated (it holds `max` PNRs, or its
 * `meta.count` says more), are counted, so the search can tell that it is incomplete. `undefined` when the answer is
 * not a list of PNRs, or the booking has no lead last name to match.
 */
export function queueCandidates(
  reply: unknown,
  booking: { readonly startedAt: Date; readonly leadLastName: string },
  max: number = RECONCILE_QUEUE_LIST_MAX,
): QueueCandidates | undefined {
  const lead = comparableName(booking.leadLastName);
  if (lead === "" || !isRecord(reply) || !Array.isArray(reply["data"])) {
    return undefined;
  }
  const data: readonly unknown[] = reply["data"];
  const count = queueCountOf(reply["meta"]);
  const truncated = data.length >= max || (count !== undefined && count > data.length);
  const started = booking.startedAt.getTime();
  // The minute Queue List gives starts up to 59 s before the PNR was created.
  const earliest = Math.floor((started - RECONCILE_CREATED_BEFORE_MS) / 60_000) * 60_000;
  const latest = started + RECONCILE_CREATED_AFTER_MS;
  const found = new Map<string, QueueCandidate>();
  let unreadable = 0;
  for (const item of data) {
    if (!isRecord(item)) {
      // Nothing of it can be read, its time and names included: it may be the order.
      unreadable += 1;
      continue;
    }
    const createdAt = queueCreationOf(item) ?? null;
    if (createdAt !== null && (createdAt.getTime() < earliest || createdAt.getTime() > latest)) {
      continue;
    }
    const names = queueLastNamesOf(item);
    if (names !== undefined && !names.includes(lead)) {
      continue;
    }
    const recordLocator = queueRecordLocatorOf(item);
    if (names === undefined || recordLocator === undefined) {
      unreadable += 1;
      continue;
    }
    const known = found.get(recordLocator);
    if (known === undefined || (known.createdAt === null && createdAt !== null)) {
      found.set(recordLocator, { recordLocator, createdAt });
    }
  }
  const distance = (candidate: QueueCandidate): number =>
    candidate.createdAt === null
      ? Number.POSITIVE_INFINITY
      : Math.abs(candidate.createdAt.getTime() - started);
  const candidates = [...found.values()].sort((a, b) => {
    const da = distance(a);
    const db = distance(b);
    return da === db ? a.recordLocator.localeCompare(b.recordLocator) : da < db ? -1 : 1;
  });
  return { candidates, unreadable, truncated, entries: Math.max(data.length, count ?? 0) };
}

/**
 * The candidates an attempt reads (lead decision of 2026-10-21, third batch): all of them when they are at most
 * `cap`; otherwise `cap` of them, the reads of attempt `n` starting where attempt `n − 1` stopped in the ordered list
 * (from `(n − 1) × cap`, wrapping round), so that the attempts read the candidates in turns. Such an attempt has not
 * read every candidate: it is incomplete and never proves the order absent.
 */
export function readSlice<T>(
  candidates: readonly T[],
  attempt: number,
  cap: number = RECONCILE_MAX_READS,
): readonly T[] {
  if (candidates.length <= cap) {
    return candidates;
  }
  const start = (Math.max(0, attempt - 1) * cap) % candidates.length;
  return [...candidates.slice(start), ...candidates.slice(0, start)].slice(0, cap);
}

/**
 * Why a Queue List answer leaves an attempt's search incomplete whatever its reads find (lead decision of 2026-10-21,
 * third batch): the answer may have left PNRs out, an entry that may be the order is not read (no record locator or
 * no readable names), or the attempt reads (`reads`, its `readSlice`) fewer candidates than there are; `undefined`
 * when every PNR that may be the order is among the reads.
 */
export function listedGap(listed: QueueCandidates, reads: number): FindOrderGap | undefined {
  if (listed.truncated) {
    return "queue_truncated";
  }
  if (listed.unreadable > 0) {
    return "candidate_unreadable";
  }
  return reads < listed.candidates.length ? "read_cap" : undefined;
}

/** A remark text as compared: upper case, single spaces, trimmed. */
const comparableText = (value: unknown): string =>
  typeof value === "string" ? value.trim().replace(/\s+/g, " ").toUpperCase() : "";

/**
 * Whether an Amadeus flight order carries the booking's general remark `VELEXIS <reference>` with sub-type BACKOFFICE
 * (bookings/order-request.builder.ts writes it into every order): the only proof that a PNR is the booking's order.
 */
export function carriesVelexisRemark(order: unknown, reference: string): boolean {
  const expected = comparableText(`${VELEXIS_REMARK_PREFIX} ${reference}`);
  const remarks = isRecord(order) && isRecord(order["remarks"]) ? order["remarks"]["general"] : undefined;
  return records(remarks).some(
    (remark) =>
      comparableText(remark["subType"]) === VELEXIS_REMARK_SUBTYPE &&
      comparableText(remark["text"]) === expected,
  );
}

/**
 * The booking's order in a Get Flight Order by Record Locator answer (`data`, a list): the first order that carries
 * its remark, as a Flight Create Orders answer reads (`readCreatedOrder`); `null` when one carries the remark but cannot
 * be read (it exists, so the booking is not failed for it), `undefined` when none carries it.
 */
export function orderOfBooking(reply: unknown, reference: string): CreatedOrder | null | undefined {
  const body = isRecord(reply) ? reply : {};
  const data = Array.isArray(body["data"]) ? body["data"] : isRecord(body["data"]) ? [body["data"]] : [];
  const order = data.find((candidate) => carriesVelexisRemark(candidate, reference));
  if (order === undefined) {
    return undefined;
  }
  return readCreatedOrder({ data: order, dictionaries: body["dictionaries"] }, AMADEUS_SUPPLIER) ?? null;
}

// ---- Failures --------------------------------------------------------------------------------------------------------

/** An Amadeus `404`: the record locator names no order (any more). */
function isNotFound(error: unknown): error is AppError {
  return (
    error instanceof AppError && error.cause instanceof AmadeusCallError && error.cause.httpStatus === 404
  );
}

/** The API codes of a call that failed transiently (error-mapper.ts, rate-limiter.ts): worth another attempt. */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  // The buckets of the credential set or of the tenant were empty (rate-limiter.ts): no request was sent.
  "RATE_LIMITED",
  // No answer in time, a cut connection, or Amadeus's gateway gave up (504).
  "SUPPLIER_TIMEOUT",
  // A connection that could not be made, Amadeus's 502 and 503, and Amadeus's 429 (the shared quota).
  "SUPPLIER_UNAVAILABLE",
  // Redis or the platform data did not answer: the call was not made.
  "SERVICE_UNAVAILABLE",
]);

/**
 * Whether a failed Queue List or by-reference read failed transiently (lead decision (3) of 2026-10-22): a rate limit
 * (ours or Amadeus's `429`), a timeout, a `5xx` (`500` with 141 SYSTEM ERROR and any other one included, which the
 * mapper answers `502 SUPPLIER_ERROR`) or a network error. Anything else (a refusal, a `401`, an answer that cannot be
 * read, a bug) is not: trying again a minute later would meet it again.
 */
export function transientFailure(error: unknown): boolean {
  if (!(error instanceof AppError)) {
    return false;
  }
  if (TRANSIENT_CODES.has(error.code)) {
    return true;
  }
  const cause = error.cause;
  return (
    cause instanceof AmadeusCallError &&
    (cause.outcome === "timeout" ||
      cause.outcome === "network_error" ||
      cause.httpStatus === 429 ||
      (cause.httpStatus !== undefined && cause.httpStatus >= 500))
  );
}

/** The public error of a failed call of the search: the client's, or `500 INTERNAL_ERROR` for anything else (a bug). */
function publicErrorOf(error: unknown): AppError {
  return isAppError(error) ? error : new AppError("INTERNAL_ERROR", { cause: error });
}

// ---- Office isolation (the copies of console/pnr-import.service.ts) ------------------------------------------------

/** The marker of a withheld order in the tenant's `supplier_requests` row. */
const WITHHELD_ORDER = "office_not_allowed";

/** The office that holds an order: its owner office, else its queuing office; `null` when Amadeus gives neither. */
export function orderOfficeOf(order: JsonObject): string | null {
  return text(order["ownerOfficeId"]) ?? text(order["queuingOfficeId"]) ?? null;
}

/** The orders of an Amadeus answer, split into the tenant's and the others (`withheld`), each in Amadeus's order. */
export function partitionOrders(
  orders: readonly JsonObject[],
  officeIds: readonly string[],
): { readonly allowed: JsonObject[]; readonly withheld: JsonObject[] } {
  const allowed: JsonObject[] = [];
  const withheld: JsonObject[] = [];
  for (const order of orders) {
    const office = orderOfficeOf(order);
    (office !== null && officeIds.includes(office) ? allowed : withheld).push(order);
  }
  return { allowed, withheld };
}

/**
 * An answer as the tenant's `supplier_requests` row may keep it: the orders of other offices reduced to their id and
 * the WITHHELD_ORDER marker, and `included` and `dictionaries` left out when any order was withheld.
 */
export function withheldBody(body: JsonObject, withheld: readonly JsonObject[]): JsonObject {
  if (withheld.length === 0) {
    return body;
  }
  const ids = new Set(withheld.map((order) => order["id"]));
  const reduce = (order: JsonObject): JsonObject =>
    ids.has(order["id"])
      ? { type: "flight-order", id: order["id"] ?? null, withheld: WITHHELD_ORDER }
      : order;
  const { included: _included, dictionaries: _dictionaries, ...rest } = body;
  if (Array.isArray(body["data"])) {
    return { ...rest, data: records(body["data"]).map(reduce) };
  }
  return isRecord(body["data"]) ? { ...rest, data: reduce(body["data"]) } : rest;
}

/** The `supplier_requests` hook of the read (AmadeusClient `recordedResponse`): other offices' orders withheld. */
export function withheldResponseOf(officeIds: readonly string[]): (body: unknown) => unknown {
  const offices = [...officeIds];
  return (body: unknown): unknown => {
    if (!isRecord(body)) {
      return body;
    }
    const data = body["data"];
    const orders = Array.isArray(data) ? records(data) : isRecord(data) ? [data] : [];
    return withheldBody(body, partitionOrders(orders, offices).withheld);
  };
}

// ---- The call --------------------------------------------------------------------------------------------------------

/**
 * The Amadeus call context of a Find order call: the engine's ids, the booking, its staff member when one asks, and
 * the booking's queuing office as `orderOffice` when it has one, so the connection resolver picks the credentials that
 * serve the office the order was sent to (the releasing-office rule, OBE-079; see the file header).
 */
export function findOrderCallContext(
  context: FindOrderContext,
  queuingOfficeId: string | null,
): AmadeusCallContext {
  return {
    tenantId: context.tenantId,
    environment: context.environment,
    operation: context.operation,
    requestId: context.requestId,
    bookingId: context.bookingId,
    ...(context.staffId === undefined ? {} : { staffId: context.staffId }),
    ...(queuingOfficeId === null ? {} : { orderOffice: queuingOfficeId }),
  };
}

type Search = Extract<FindOrderWhere, { kind: "search" }>;
type Incomplete = Extract<FindOrderCallResult, { outcome: "incomplete" }>;

/** The Amadeus Find order call (see the file header). */
export class AmadeusFindOrderCall implements FindOrderCall {
  constructor(private readonly client: AmadeusClient) {}

  /** The search after a lost answer, or the read of the record locator staff give. */
  async find(context: FindOrderContext, query: FindOrderQuery): Promise<FindOrderCallResult> {
    return query.where.kind === "search"
      ? await this.search(context, query, query.where)
      : await this.byRecordLocator(context, query, query.where.recordLocator);
  }

  /** The search of the booking's queue and remark (see the file header). */
  private async search(
    context: FindOrderContext,
    query: FindOrderQuery,
    where: Search,
  ): Promise<FindOrderCallResult> {
    const { queue } = where;
    if (queue === null) {
      throw new Error("Find order by queue needs the booking's queue: the caller asks for it first");
    }
    const incomplete = (
      gap: FindOrderGap,
      error: AppError,
      transient: boolean,
      counts: Partial<Pick<Incomplete, "candidates" | "read" | "unreadable" | "queueEntries">> = {},
    ): FindOrderCallResult => ({
      outcome: "incomplete",
      gap,
      error,
      transient,
      candidates: counts.candidates ?? 0,
      read: counts.read ?? 0,
      unreadable: counts.unreadable ?? 0,
      ...(counts.queueEntries === undefined ? {} : { queueEntries: counts.queueEntries }),
    });
    if (comparableName(where.leadLastName) === "") {
      // No name to match a PNR with: nothing can be proven absent.
      return incomplete("lead_unknown", new AppError("INTERNAL_ERROR"), false);
    }
    const callContext = findOrderCallContext(context, query.queuingOfficeId);
    let listed: QueueCandidates | undefined;
    try {
      const reply = await this.client.listQueue(callContext, {
        queueId: queue.number,
        query: {
          category: queue.category,
          max: RECONCILE_QUEUE_LIST_MAX,
          ...(query.queuingOfficeId === null ? {} : { officeId: query.queuingOfficeId }),
        },
      });
      listed = queueCandidates(reply.body, { startedAt: where.sentAt, leadLastName: where.leadLastName });
    } catch (error) {
      return incomplete("queue_failed", publicErrorOf(error), transientFailure(error));
    }
    if (listed === undefined) {
      return incomplete("queue_unreadable", new AppError("SUPPLIER_ERROR"), false);
    }
    const queueEntries = listed.entries;
    const { candidates } = listed;
    const reads = readSlice(candidates, where.attempt);
    // What makes the search incomplete, the first gap seen; every PNR read is still read (it may be the order).
    const listGap = listedGap(listed, reads.length);
    let gap: { readonly gap: FindOrderGap; readonly error: AppError } | undefined =
      listGap === undefined ? undefined : { gap: listGap, error: new AppError("SUPPLIER_ERROR") };
    // Whether only transient failures leave it incomplete: what Queue List and the cap leave out never is.
    let transient = listGap === undefined;
    let read = 0;
    for (const candidate of reads) {
      read += 1;
      try {
        const reply = await this.client.getFlightOrderByReference(callContext, {
          query: { reference: candidate.recordLocator, originSystemCode: ORIGIN_SYSTEM_CODE },
        });
        const order = orderOfBooking(reply.body, query.reference);
        if (order === null) {
          // The order exists but cannot be recorded: never failed for it.
          gap ??= { gap: "order_unreadable", error: new AppError("SUPPLIER_ERROR") };
          transient = false;
        } else if (order !== undefined) {
          return {
            outcome: "found",
            order: neutralOrderOf(order),
            call: { supplierRequestId: reply.call.supplierRequestId, durationMs: reply.call.durationMs },
            queueEntries,
          };
        }
      } catch (error) {
        if (!isNotFound(error)) {
          // A refusal, a timeout or no answer: what was not read may be the order.
          gap ??= { gap: "read_failed", error: publicErrorOf(error) };
          transient &&= transientFailure(error);
        }
      }
    }
    if (gap !== undefined) {
      return incomplete(gap.gap, gap.error, transient, {
        candidates: candidates.length,
        read,
        unreadable: listed.unreadable,
        queueEntries,
      });
    }
    return { outcome: "absent", reason: "no_remark", candidates: candidates.length, queueEntries };
  }

  /** The read of the record locator staff give (see the file header). */
  private async byRecordLocator(
    context: FindOrderContext,
    query: FindOrderQuery,
    recordLocator: string,
  ): Promise<FindOrderCallResult> {
    const failed = (error: AppError): FindOrderCallResult => ({
      outcome: "incomplete",
      gap: "read_failed",
      error,
      transient: transientFailure(error),
      candidates: 0,
      read: 0,
      unreadable: 0,
    });
    let reply: Awaited<ReturnType<AmadeusClient["getFlightOrderByReference"]>>;
    let orderOfficeIds: readonly string[];
    try {
      ({ orderOfficeIds } = await this.client.tenantOffices(context.tenantId, context.environment));
      reply = await this.client.getFlightOrderByReference(
        findOrderCallContext(context, query.queuingOfficeId),
        { query: { reference: recordLocator, originSystemCode: ORIGIN_SYSTEM_CODE } },
        // Another office's orders never reach the tenant's supplier log (PNR import's office rule).
        { recordedResponse: withheldResponseOf(orderOfficeIds) },
      );
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      return isNotFound(error)
        ? { outcome: "absent", reason: "no_order", error, candidates: 0 }
        : failed(error);
    }
    const body: unknown = reply.body;
    if (!isRecord(body)) {
      return failed(
        new AppError("SUPPLIER_ERROR", {
          message: "The supplier answered with something that is not an order.",
        }),
      );
    }
    const data = body["data"];
    const orders = (Array.isArray(data) ? data : isRecord(data) ? [data] : []).filter(isRecord);
    if (orders.length === 0) {
      // A `200` without an order, marked as the client marks an answer without issues (error-mapper.ts), for the OTA's
      // own source only (`ownSupplierIssue`, OBE-151): for a source Velexis supplies the error carries no issue.
      const error = new AppError(
        "NOT_FOUND",
        ownSupplierIssue(reply.call.credentialSource, {
          provider: AMADEUS_SUPPLIER,
          status: reply.call.status,
        }),
      );
      return { outcome: "absent", reason: "no_order", error, candidates: 0 };
    }
    const { allowed } = partitionOrders(orders, orderOfficeIds);
    if (allowed.length === 0) {
      return { outcome: "absent", reason: "other_office", candidates: 0 };
    }
    const order = orderOfBooking({ data: allowed, dictionaries: body["dictionaries"] }, query.reference);
    if (order === undefined) {
      return { outcome: "absent", reason: "no_remark", candidates: allowed.length };
    }
    if (order === null) {
      return {
        outcome: "incomplete",
        gap: "order_unreadable",
        error: new AppError("SUPPLIER_ERROR"),
        transient: false,
        candidates: allowed.length,
        read: allowed.length,
        unreadable: 0,
      };
    }
    return {
      outcome: "found",
      order: neutralOrderOf(order),
      call: { supplierRequestId: reply.call.supplierRequestId, durationMs: reply.call.durationMs },
    };
  }
}
