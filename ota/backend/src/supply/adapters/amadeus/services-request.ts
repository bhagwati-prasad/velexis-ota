// The Amadeus adapter's pure request of the price with selections (OBE-130, its step 2; multi-supplier plan §4.1, the
// row "Price, extras", §4.2 and §4.11; ADR-0030 items 4 and 12, OADR-0019 items 2 and 6): the base priced offer's
// confirmed Amadeus offers with the selected extras in `travelerPricings[].fareDetailsBySegment[].additionalServices`,
// the travellers entered so far and `fareRules`, as the Flight Offers Price request, which the adapter's extras call
// (extras-call.ts) sends with `include=bags,other-services`. `buildServicesRequest`, `selectionOfPointer` and
// `servicesErrorOf`, with the helpers and constants only they use (`SERVICES_INCLUDE`, the rejection codes, the supplier
// codes the extras step answers as they are, the `additionalServices` members), moved here from
// checkout/ancillaries.service.ts unchanged, as OBE-120 moved `buildPricingRequest`; their unit tests moved with them,
// their assertions unchanged (services-request.test.ts). `ServicesExtra` is checkout's `ServiceExtra` as the adapter
// reads it: the extra's confirmed offer by its Amadeus id (`amadeusOfferId`, the interface's `supplierOfferRef`).
//
//   - `buildServicesRequest`: copies of the stored offers whose fare details carry exactly the selected extras (any
//     `additionalServices` the stored offers had are dropped), and per fare detail that carries extras the selections it
//     carries, so that `servicesErrorOf` reads Amadeus's pointers. An extra whose traveller or segment the stored offer
//     lacks is `422 ANCILLARY_NOT_AVAILABLE` (`not_bookable_for_segment`), and nothing is sent.
//   - `servicesErrorOf`: the public error of a failed re-pricing with extras. Amadeus errors 4926 and 32171 on a
//     selection are `422 ANCILLARY_NOT_AVAILABLE` (`rejected_by_airline`, `seat_unavailable` for a seat); the supplier
//     codes of setCheckoutAncillaries (`409 SOLD_OUT`, the timeouts and outages) stay as the client mapped them; anything
//     else is `502 SUPPLIER_ERROR`.
//
// Pure: no I/O, no clock, no injection. It imports the contract's types, its own folder and nothing else of the app: no
// business module (X-060 step 2). Proposed (lead), made after the owner's go for wave 78 and named in the wave's report,
// where the owner may change it: the file's name and `ServicesExtra`. 2026-12-02: accepted with the owner's go for
// wave 79.
import type { components } from "@velexis/api-types";
import { AppError } from "@velexis/errors";
import { AMADEUS_ERROR_CODES, AmadeusCallError } from "./error-mapper";
import type { AmadeusPricingRequest } from "./price-request";

type Schemas = components["schemas"];
type AncillaryType = Schemas["AncillaryOption"]["type"];
type ServiceName = Schemas["AmadeusServiceName"];
type AmadeusTraveler = Schemas["AmadeusTraveler"];
type PricingInclude = Schemas["PricingInclude"];

/** The `include` of the re-pricing (the document: `include=bags,other-services`). */
export const SERVICES_INCLUDE: readonly PricingInclude[] = Object.freeze(["bags", "other-services"]);

/** The Amadeus data errors that, on a selection, mean the airline rejected it. */
const REJECTION_CODES: ReadonlySet<number> = new Set([
  AMADEUS_ERROR_CODES.invalidData,
  AMADEUS_ERROR_CODES.mandatoryDataMissing,
]);

/** The supplier errors answered as the client mapped them (the operation's `x-error-codes`). */
const SUPPLIER_CODES_KEPT: ReadonlySet<string> = new Set([
  "SOLD_OUT",
  "OFFER_EXPIRED",
  "SUPPLIER_ERROR",
  "SUPPLIER_UNAVAILABLE",
  "SUPPLIER_TIMEOUT",
  "SUPPLIER_NOT_CONFIGURED",
  "SERVICE_UNAVAILABLE",
  "RATE_LIMITED",
]);

/**
 * What the request, the reading of an Amadeus error and its pointers need of an extra (checkout's `ServiceExtra`): its
 * position among the selections, its kind, its confirmed offer by Amadeus id, its traveller and segments, and what it
 * asks of the fare details.
 */
export interface ServicesExtra {
  /** Its position in `selections`. */
  readonly index: number;
  readonly type: AncillaryType;
  /** The Amadeus id of the confirmed offer it is bought with. */
  readonly amadeusOfferId: string;
  readonly travelerId: string;
  readonly segmentIds: readonly string[];
  /** Bags: the pieces; 1 for a service or a seat. */
  readonly quantity: number;
  readonly weight: number | null;
  readonly weightUnit: string | null;
  readonly serviceName: ServiceName | null;
  readonly seatNumber: string | null;
}

function unavailable(index: number, reason: string, message: string): AppError {
  return new AppError("ANCILLARY_NOT_AVAILABLE", {
    message,
    details: { selectionIndex: index, reason },
  });
}

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** A fare detail of a request offer: where an extra's `additionalServices` go, and its JSON pointer. */
interface FareDetailSlot {
  readonly detail: JsonObject;
  readonly pointer: string;
}

/** The request and, per fare detail that carries extras, the selections it carries (to read Amadeus's pointers). */
export interface ServicesRequest {
  readonly request: AmadeusPricingRequest;
  readonly pointers: ReadonlyMap<string, readonly number[]>;
}

/**
 * The Flight Offers Price request (see the file header): copies of the base priced offer's confirmed offers whose fare
 * details carry exactly the selected extras (any `additionalServices` the stored offers had are dropped). An extra
 * whose traveller or segment the stored offer lacks is `422 ANCILLARY_NOT_AVAILABLE`.
 */
export function buildServicesRequest(
  offers: ReadonlyArray<{ readonly supplierOfferRef: string; readonly payload: unknown }>,
  extras: readonly ServicesExtra[],
  travelers: readonly AmadeusTraveler[],
  fareRules: boolean,
): ServicesRequest {
  const payloads = offers.map((offer) => structuredClone(offer.payload));
  for (const payload of payloads) {
    for (const pricing of records(isRecord(payload) ? payload["travelerPricings"] : undefined)) {
      for (const detail of records(pricing["fareDetailsBySegment"])) {
        delete detail["additionalServices"];
      }
    }
  }
  const slotOfDetail = (extra: ServicesExtra, segmentId: string): FareDetailSlot | undefined => {
    const offerIndex = offers.findIndex((offer) => offer.supplierOfferRef === extra.amadeusOfferId);
    const payload = payloads[offerIndex];
    const pricings = records(isRecord(payload) ? payload["travelerPricings"] : undefined);
    const pricingIndex = pricings.findIndex((pricing) => pricing["travelerId"] === extra.travelerId);
    const details = records(pricings[pricingIndex]?.["fareDetailsBySegment"]);
    const detailIndex = details.findIndex((detail) => detail["segmentId"] === segmentId);
    const detail = details[detailIndex];
    return detail === undefined
      ? undefined
      : {
          detail,
          pointer: `/data/flightOffers/${offerIndex}/travelerPricings/${pricingIndex}/fareDetailsBySegment/${detailIndex}`,
        };
  };
  const pointers = new Map<string, number[]>();
  for (const extra of extras) {
    for (const segmentId of extra.segmentIds) {
      const slot = slotOfDetail(extra, segmentId);
      if (slot === undefined) {
        throw unavailable(
          extra.index,
          "not_bookable_for_segment",
          "This extra cannot be booked for these flights.",
        );
      }
      const services = isRecord(slot.detail["additionalServices"]) ? slot.detail["additionalServices"] : {};
      const allowance = {
        quantity: extra.quantity,
        ...(extra.weight === null ? {} : { weight: extra.weight }),
        ...(extra.weightUnit === null ? {} : { weightUnit: extra.weightUnit }),
      };
      switch (extra.type) {
        case "CHECKED_BAGS":
          services["chargeableCheckedBags"] = allowance;
          break;
        case "CABIN_BAGS":
          services["chargeableCabinBags"] = allowance;
          break;
        case "SEATS":
          services["chargeableSeat"] = { number: extra.seatNumber };
          break;
        case "OTHER_SERVICES":
          services["otherServices"] = [
            ...(Array.isArray(services["otherServices"]) ? services["otherServices"] : []),
            extra.serviceName,
          ];
          break;
      }
      slot.detail["additionalServices"] = services;
      pointers.set(slot.pointer, [...(pointers.get(slot.pointer) ?? []), extra.index]);
    }
  }
  return {
    request: {
      data: {
        type: "flight-offers-pricing",
        flightOffers: payloads,
        ...(travelers.length === 0 ? {} : { travelers: [...travelers] }),
        additionalInformation: { fareRules },
      },
    },
    pointers,
  };
}

/** The `additionalServices` member an Amadeus pointer names below a fare detail, as the kind of extra it holds. */
const MEMBER_TYPES: ReadonlyArray<readonly [string, AncillaryType]> = [
  ["chargeableCheckedBags", "CHECKED_BAGS"],
  ["chargeableCabinBags", "CABIN_BAGS"],
  ["chargeableSeat", "SEATS"],
  ["otherServices", "OTHER_SERVICES"],
];

/** The selection an Amadeus `source.pointer` points at (`/data/flightOffers/0/travelerPricings[0]/…`), if any. */
export function selectionOfPointer(
  pointer: unknown,
  pointers: ReadonlyMap<string, readonly number[]>,
  extras: readonly ServicesExtra[],
): number | undefined {
  if (typeof pointer !== "string") {
    return undefined;
  }
  const normalised = pointer.replace(/\[(\d+)\]/g, "/$1");
  for (const [prefix, indexes] of pointers) {
    if (normalised !== prefix && !normalised.startsWith(`${prefix}/`)) {
      continue;
    }
    const member = MEMBER_TYPES.find(([name]) => normalised.includes(`/additionalServices/${name}`));
    const ofType = member === undefined ? [] : indexes.filter((index) => extras[index]?.type === member[1]);
    return ofType[0] ?? indexes[0];
  }
  return undefined;
}

/**
 * The API error of a failed re-pricing (see the file header): a rejection (4926, 32171) of a selection is `422
 * ANCILLARY_NOT_AVAILABLE`; the supplier codes of the operation stay; any other answer is `502 SUPPLIER_ERROR`.
 */
export function servicesErrorOf(
  error: unknown,
  pointers: ReadonlyMap<string, readonly number[]>,
  extras: readonly ServicesExtra[],
): unknown {
  if (!(error instanceof AppError) || SUPPLIER_CODES_KEPT.has(error.code)) {
    return error;
  }
  const cause = error.cause;
  const rejected = (message: string, details: Readonly<Record<string, unknown>>): AppError =>
    new AppError("ANCILLARY_NOT_AVAILABLE", {
      message,
      details,
      ...(error.supplier === undefined ? {} : { supplier: error.supplier }),
      cause,
    });
  if (cause instanceof AmadeusCallError && extras.length > 0) {
    for (const issue of cause.issues) {
      if (issue.code === undefined || !REJECTION_CODES.has(issue.code)) {
        continue;
      }
      const index = selectionOfPointer(issue.source?.pointer, pointers, extras);
      const extra = index === undefined ? undefined : extras[index];
      if (index === undefined || extra === undefined) {
        // A data error the travellers did not cause (that is TRAVELER_DATA_INVALID): the base priced, so the extras.
        if (error.code === "SUPPLIER_REJECTED") {
          return rejected("The airline rejected the extras.", { reason: "rejected_by_airline" });
        }
        continue;
      }
      return extra.type === "SEATS"
        ? rejected("This seat cannot be booked.", {
            selectionIndex: index,
            reason: "seat_unavailable",
            seatNumber: extra.seatNumber,
            segmentId: extra.segmentIds[0],
          })
        : rejected("The airline rejected this extra.", {
            selectionIndex: index,
            reason: "rejected_by_airline",
          });
    }
  }
  return new AppError("SUPPLIER_ERROR", {
    message: "The supplier could not price the extras.",
    ...(error.supplier === undefined ? {} : { supplier: error.supplier }),
    cause: cause ?? error,
  });
}
