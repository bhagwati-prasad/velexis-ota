// The Amadeus adapter's Read order call (OBE-134, its step 1; multi-supplier plan §4.1, the row "Read order", plan key
// E3-11; ADR-0030 items 1 and 4, OADR-0019 items 1, 2 and 8): one Flight Order Management GET of a booking's order, for
// the booking sync and the refreshes of bookings/booking-sync.service.ts, as the file header of amadeus.adapter.ts
// ("Read order") describes it. The engine (src/supply/engine/) calls it through the adapter that the supply registry
// holds; no business module does. Like every file of the folder it imports no business module (X-060 step 2).
//
//   - The request is the sync's before the engine: `getFlightOrder` with the call's ids, the booking, the office its
//     order is read for (`bookingOrderOffice`: the owner office, else the queuing office), the call's priority (the
//     background sync's read leaves the buckets' reserve to the calls a person waits for, OBE-102), and the query's
//     `include` and `fareRules`, empty lists left out.
//   - `order`: the answer read by the order reader (`readCreatedOrder`) and made the neutral order (`neutralOrderOf`),
//     which redacts the snapshot, the forms of payment and identification and each ticket's details; `cancelled` when
//     every segment of the order's offers is `CANCELLED`, the rule of the sync's diff before the engine (an order
//     Amadeus no longer returns is not a cancellation: `not_found`); the extra bags (`included.bags`, `{}` when the
//     answer has none) and the offers' fare rules when the query asked for them, through the shared redactor.
//   - `not_found`: Amadeus's `404`, an order purged or cancelled outside Velexis.
//   - `unavailable`: an answer that cannot be read as an order, with `502 SUPPLIER_ERROR`, and any other client error
//     (an `AppError`: the connection, the buckets, Amadeus's answer), with that error. When the rate limiter's buckets
//     refused the read (`429 RATE_LIMITED` caused by `AmadeusRateLimitedError`), `retryAfterMs` is their own wait in
//     milliseconds, rounded up (`rateLimitWaitMs`), not the whole seconds of `Retry-After`: what the sync's
//     `bucketWaitMs` read before the engine. Amadeus's own `429` has no such wait.
//   - Any other error is a defect and is thrown.
// Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change it:
// the class `AmadeusReadOrderCall`, this file's name, the name `rateLimitWaitMs`, an unreadable answer as `unavailable`
// with `502 SUPPLIER_ERROR` and its call record, and the bags as `{}` when the answer includes none. 2026-11-30:
// accepted with the owner's go for wave 76 ("start the next development wave").
//
// The verbatim read (OBE-137, its step 3; plan key E3-14): console.bookings.retrieve reads the order through the engine
// with `verbatim`, and its `order` answer then also carries Amadeus's answer as it came (`verbatim.body`: net prices and
// full documents, console scope only, which nothing here stores or logs) and the call's facts as the console shows them
// (`verbatim.call`: the office, the HTTP status, the correlation id, and Flight Order Management GET's API, operation id,
// method and path with the query, `requestPath` of the client), which the retrieve answered from the client before the
// engine. An answer the order reader cannot read is `unavailable` with `502 SUPPLIER_ERROR`, as for every read.
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it:
// `verbatimOf`, the verbatim answer on `order` only, and the path built from the query as the retrieve built it.
// 2026-12-10: accepted with the owner's go for wave 84.
import { AppError, isAppError } from "@velexis/errors";
import { redactPayload } from "@velexis/logger";
import type {
  OrderOfferFareRules,
  ReadOrderCall,
  VerbatimOrderReply,
  ReadOrderCallResult,
  ReadOrderContext,
  ReadOrderQuery,
} from "../../interface";
import { requestPath, type AmadeusCallInfo, type AmadeusClient } from "./amadeus.client";
import { bookingOrderOffice, type AmadeusCallContext } from "./call-context";
import { AmadeusCallError } from "./error-mapper";
import { AMADEUS_OPERATIONS } from "./limits";
import { neutralOrderOf, readCreatedOrder, type CreatedOrder } from "./order-reader";
import { AmadeusRateLimitedError } from "./rate-limiter";

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/**
 * The buckets' own wait when `error` is the rate limiter's refusal (`429 RATE_LIMITED` caused by
 * `AmadeusRateLimitedError`), in milliseconds rounded up; `undefined` for anything else, Amadeus's own `429` included.
 */
export function rateLimitWaitMs(error: unknown): number | undefined {
  if (
    !isAppError(error) ||
    error.code !== "RATE_LIMITED" ||
    !(error.cause instanceof AmadeusRateLimitedError)
  ) {
    return undefined;
  }
  return Math.ceil(error.cause.retryAfterMs);
}

/** True for Amadeus's `404`: an order Amadeus no longer has. */
const isOrderNotFound = (error: AppError): boolean =>
  error.cause instanceof AmadeusCallError && error.cause.httpStatus === 404;

/** The Amadeus query of `query`: `include` and `fareRules`, empty lists left out. */
function amadeusQueryOf(query: ReadOrderQuery): {
  include?: "bags"[];
  fareRules?: ("rebooks" | "refunds")[];
} {
  return {
    ...(query.include.length > 0 ? { include: [...query.include] } : {}),
    ...(query.fareRules.length > 0 ? { fareRules: [...query.fareRules] } : {}),
  };
}

/**
 * True when every segment of the order's offers is `CANCELLED` (and there is one): each segment of an offer the order
 * reader read, matched with the answer's segment of the same offer id and segment id for its `bookingStatus`. A
 * segment without a status, or without an id, is not cancelled.
 */
export function cancelledOf(order: Pick<CreatedOrder, "offers" | "data">): boolean {
  const statuses = new Map<string, unknown>();
  for (const offer of records(order.data["flightOffers"])) {
    const offerId = typeof offer["id"] === "string" ? offer["id"] : "";
    for (const itinerary of records(offer["itineraries"])) {
      for (const segment of records(itinerary["segments"])) {
        if (typeof segment["id"] === "string" && segment["id"] !== "") {
          statuses.set(`${offerId}|${segment["id"]}`, segment["bookingStatus"]);
        }
      }
    }
  }
  const segments = order.offers.flatMap((offer) =>
    offer.itineraries.flatMap((itinerary) =>
      itinerary.segments.map((segment) => statuses.get(`${offer.supplierOfferRef}|${segment.id}`)),
    ),
  );
  return segments.length > 0 && segments.every((status) => status === "CANCELLED");
}

/**
 * Whether every segment of every offer of an order's `data` is `CANCELLED` (and there is at least one): the rule the
 * worker's check of a flagged cancellation read an Amadeus answer by before OBE-136 (bookings/cancellation.service.ts).
 * Since OBE-136 no production code calls it, as the check decides by Read order's `cancelled` (`cancelledOf` above);
 * OBE-141 moved it here unchanged, with its unit test, out of the business module (the note of 2026-12-01 of its block).
 */
export function orderCancelled(data: unknown): boolean {
  const statuses = (isRecord(data) ? records(data["flightOffers"]) : []).flatMap((offer) =>
    records(offer["itineraries"]).flatMap((itinerary) =>
      records(itinerary["segments"]).map((segment) => segment["bookingStatus"]),
    ),
  );
  return statuses.length > 0 && statuses.every((status) => status === "CANCELLED");
}

/** The fare rules of the offers of an order's `data` (Flight Order Management GET with `fareRules`), redacted. */
function fareRulesOf(data: JsonObject): OrderOfferFareRules[] {
  return records(data["flightOffers"]).flatMap((offer) => {
    const id = text(offer["id"]);
    const fareRules = offer["fareRules"];
    return id === undefined || !isRecord(fareRules)
      ? []
      : [{ supplierOfferRef: id, fareRules: redactPayload(fareRules) }];
  });
}

/** Amadeus's answer as it came, with the call's facts as the console shows them (see the file header, OBE-137). */
export function verbatimOf(
  body: JsonObject,
  info: AmadeusCallInfo,
  query: ReadOrderQuery,
): VerbatimOrderReply {
  const spec = AMADEUS_OPERATIONS.getFlightOrder;
  return {
    body,
    call: {
      officeId: info.officeId,
      httpStatus: info.status,
      correlationId: info.correlationId,
      api: spec.api,
      operationId: spec.operationId,
      method: spec.method,
      path: requestPath(spec.path, { "flight-orderId": query.supplierOrderRef }, amadeusQueryOf(query)),
    },
  };
}

/** The Amadeus Read order call (see the file header). */
export class AmadeusReadOrderCall implements ReadOrderCall {
  constructor(private readonly client: AmadeusClient) {}

  /** Flight Order Management GET of the query's order, its answer read by the adapter's order reader. */
  async read(context: ReadOrderContext, query: ReadOrderQuery): Promise<ReadOrderCallResult> {
    const office = bookingOrderOffice(query);
    const callContext: AmadeusCallContext = {
      tenantId: context.tenantId,
      environment: context.environment,
      operation: context.operation,
      requestId: context.requestId,
      ...(context.staffId === undefined ? {} : { staffId: context.staffId }),
      bookingId: context.bookingId,
      ...(office === null ? {} : { orderOffice: office }),
      ...(context.priority === undefined ? {} : { priority: context.priority }),
    };
    let reply: Awaited<ReturnType<AmadeusClient["getFlightOrder"]>>;
    try {
      reply = await this.client.getFlightOrder(callContext, {
        flightOrderId: query.supplierOrderRef,
        query: amadeusQueryOf(query),
      });
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }
      if (isOrderNotFound(error)) {
        return { outcome: "not_found", error, call: null };
      }
      const wait = rateLimitWaitMs(error);
      return {
        outcome: "unavailable",
        error,
        ...(wait === undefined ? {} : { retryAfterMs: wait }),
        call: null,
      };
    }
    const call = { supplierRequestId: reply.call.supplierRequestId, durationMs: reply.call.durationMs };
    const body: unknown = reply.body;
    const created = isRecord(body) ? readCreatedOrder(body) : undefined;
    if (created === undefined || !isRecord(body)) {
      return { outcome: "unavailable", error: new AppError("SUPPLIER_ERROR"), call };
    }
    return {
      outcome: "order",
      order: neutralOrderOf(created),
      cancelled: cancelledOf(created),
      ...(query.include.length > 0
        ? { bags: redactPayload(isRecord(body["included"]) ? (body["included"]["bags"] ?? {}) : {}) }
        : {}),
      ...(query.fareRules.length > 0 ? { fareRules: fareRulesOf(created.data) } : {}),
      ...(query.verbatim === true ? { verbatim: verbatimOf(body, reply.call, query) } : {}),
      call,
    };
  }
}
