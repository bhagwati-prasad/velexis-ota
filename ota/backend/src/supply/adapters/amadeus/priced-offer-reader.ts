// The Amadeus adapter's pure priced-offer reader (OBE-119; multi-supplier plan §4.1 and §4.2, plan key E2-12; ADR-0030
// items 1 and 4, OADR-0019 items 1, 2 and 8): a Flight Offers Price answer, fresh or as `priced_offers.response`
// stores it, read into the neutral pricing reply of src/supply/interface/, and the confirmed offers of a request read
// from it. `readPricingReply` and `confirmedOffersOf` moved here from shopping/priced-offers.mapper.ts unchanged, but
// for their types, which are the neutral ones, the Amadeus offer id, which is the offer's supplier offer reference
// (`supplierOfferRef`, opaque text; PKF-022), and the reader of the offers, which is this folder's own `parseOffer`
// instead of one each caller handed in.
//
// Pure: no I/O, no clock, no injection. It imports the interface's types and this folder's offer reader, nothing else
// of the app: no business module (X-060 step 2). Business code never imports this file: the look-up of
// src/supply/readers/ answers it for a priced offer whose supplier is `amadeus`. Proposed (lead), made after the
// owner's go for wave 74 and named in the wave's report, where the owner may change it: the file's name and the name
// `AMADEUS_PRICED_OFFER_READER`. 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals").
//
// 2026-12-10 (OBE-141; its block's note of 2026-12-02): the reader also reads what a confirmed offer says of the
// request's extras, the last reading of an Amadeus payload that business code did itself: `extraChargesOf`, the
// entries of `price.additionalServices` with a type and a plain decimal amount (the loop of shopping/
// priced-offers.service.ts `additionalServiceAmounts`, moved unchanged; the caller sums them by type), and
// `carriesExtra`, whether the offer's fare detail for the extra's traveller holds its `additionalServices` member on
// each of its segments (the test of checkout/ancillaries.service.ts `extrasMissingFrom`, moved unchanged with
// MEMBERS_OF). Their unit tests stay with their callers', which read through this reader.
import type {
  CarriedExtra,
  ExtraCharge,
  NeutralConfirmedOffer,
  NeutralOffer,
  NeutralPricingReply,
  RequestedOffer,
  StoredPricedOfferReader,
} from "../../interface";
import { parseOffer } from "./offer-reader";

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** A Flight Offers Price answer, read leniently: never throws, and an unreadable answer gives empty members. */
export function readPricingReply(body: unknown): NeutralPricingReply {
  const raw = isRecord(body) ? body : {};
  const data = isRecord(raw["data"]) ? raw["data"] : {};
  return {
    data,
    flightOffers: Array.isArray(data["flightOffers"]) ? data["flightOffers"] : [],
    bookingRequirements: data["bookingRequirements"],
    included: isRecord(raw["included"]) ? raw["included"] : {},
    dictionaries: raw["dictionaries"],
    warnings: raw["warnings"],
  };
}

/**
 * The confirmed payload of every requested offer, in the order of the request, or `undefined` when the answer lacks
 * one of them, has one twice, cannot be read (`parseOffer`) or prices it in another currency: such an answer cannot be
 * stored as a priced offer. An Amadeus offer's supplier offer reference is its Amadeus id.
 */
export function confirmedOffersOf(
  requested: readonly RequestedOffer[],
  flightOffers: readonly unknown[],
): NeutralConfirmedOffer[] | undefined {
  const answered = new Map<string, { payload: unknown; parsed: NeutralOffer | undefined }[]>();
  for (const payload of flightOffers) {
    const id = isRecord(payload) ? text(payload["id"]) : undefined;
    if (id !== undefined) {
      answered.set(id, [...(answered.get(id) ?? []), { payload, parsed: parseOffer(payload) }]);
    }
  }
  const confirmed: NeutralConfirmedOffer[] = [];
  for (const offer of requested) {
    const matches = answered.get(offer.supplierOfferRef) ?? [];
    const [match] = matches;
    if (
      matches.length !== 1 ||
      match?.parsed === undefined ||
      match.parsed.price.currency !== offer.currency
    ) {
      return undefined;
    }
    confirmed.push({
      offerId: offer.id,
      supplierOfferRef: offer.supplierOfferRef,
      payload: match.payload,
      parsed: match.parsed,
    });
  }
  return confirmed;
}

const records = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/**
 * `price.additionalServices` of a confirmed offer: what the airline charges for the extras of the request, each entry
 * with its type (`CHECKED_BAGS`, `SEATS`, …) and amount. Entries without a type or a plain decimal amount are left out.
 */
export function extraChargesOf(payload: unknown): ExtraCharge[] {
  const price = isRecord(payload) ? payload["price"] : undefined;
  const services =
    isRecord(price) && Array.isArray(price["additionalServices"]) ? price["additionalServices"] : [];
  const charges: ExtraCharge[] = [];
  for (const service of services) {
    const type = isRecord(service) ? service["type"] : undefined;
    const amount = isRecord(service) ? service["amount"] : undefined;
    if (typeof type === "string" && typeof amount === "string" && /^\d+(?:\.\d+)?$/.test(amount)) {
      charges.push({ type, amount });
    }
  }
  return charges;
}

/** The `additionalServices` members of a fare detail that hold an extra of each kind (`buildServicesRequest`). */
const MEMBERS_OF: Readonly<Record<CarriedExtra["type"], readonly string[]>> = Object.freeze({
  CHECKED_BAGS: ["chargeableCheckedBags"],
  CABIN_BAGS: ["chargeableCabinBags"],
  SEATS: ["chargeableSeat", "chargeableSeatNumber"],
  OTHER_SERVICES: ["otherServices"],
});

/**
 * Whether a Flight Offers Price answer's confirmed offer (`payload`; `undefined` when the answer lacks it) carries
 * `extra`: its fare detail, for the extra's traveller, holds the extra's `additionalServices` member (a service: its
 * name) on each of its segments. The order is created from the confirmed offers verbatim, so an extra the answer lacks
 * would not be booked.
 */
export function carriesExtra(payload: unknown, extra: CarriedExtra): boolean {
  const pricing = records(isRecord(payload) ? payload["travelerPricings"] : undefined).find(
    (entry) => entry["travelerId"] === extra.travelerId,
  );
  const details = records(pricing?.["fareDetailsBySegment"]);
  return extra.segmentIds.every((segmentId) => {
    const services = details.find((detail) => detail["segmentId"] === segmentId)?.["additionalServices"];
    if (!isRecord(services)) {
      return false;
    }
    if (extra.type === "OTHER_SERVICES") {
      const names = services["otherServices"];
      return Array.isArray(names) && names.includes(extra.serviceName);
    }
    return MEMBERS_OF[extra.type].some(
      (member) => isRecord(services[member]) || typeof services[member] === "string",
    );
  });
}

/** The pure reader of an Amadeus pricing answer (`priced_offers.response`, or a fresh Flight Offers Price answer). */
export const AMADEUS_PRICED_OFFER_READER: StoredPricedOfferReader = Object.freeze({
  readPricingReply,
  confirmedOffers: (requested: readonly RequestedOffer[], reply: NeutralPricingReply) =>
    confirmedOffersOf(requested, reply.flightOffers),
  extraChargesOf,
  carriesExtra,
});
