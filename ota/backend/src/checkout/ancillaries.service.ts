// checkout.setAncillaries (setCheckoutAncillaries, `x-scope: both`; OBE-037; ota/docs/flows/checkout-stripe.md §2
// step 2, OADR-0005 point 7, the OTA document's operation). The selections replace the checkout's extras: checked and
// cabin bags, other services (PRIORITY_BOARDING, AIRPORT_CHECKIN, FAST_TRACK) and chargeable seats.
//
//   1. the checkout as checkout.get reads it (access as the checkout's, `404` otherwise, another tenant's id included):
//      while checkout.complete completes it (its booking is `pending`) `409 CHECKOUT_BEING_COMPLETED` with
//      `details.bookingId` (CheckoutService.refuseWhileCompleting, before any Amadeus call), completed `409
//      CHECKOUT_ALREADY_COMPLETED` (`details.bookingId`), expired or abandoned `410 CHECKOUT_EXPIRED`, a stale
//      `If-Match` `412 PRECONDITION_FAILED`;
//   2. the catalogue of the checkout's base priced offer, as flights.getAncillaries loads it (`403 FEATURE_DISABLED` in
//      customer scope while the storefront sells no ancillaries); each selection must be one of its options, by
//      `optionId` or explicitly by `type` (with `serviceName`, `seatNumber`, `quantity`, `weight`), for a traveller
//      and segments of that option (`planExtras`): otherwise `422 ANCILLARY_NOT_AVAILABLE` with
//      `details.selectionIndex` and `details.reason` (`unknown_option`, `not_bookable_for_traveler`,
//      `not_bookable_for_segment`, `quantity_exceeded`); two selections for the same traveller, segment and kind are
//      `400 VALIDATION_FAILED`, Amadeus taking one bag item, one seat and a list of services per traveller and segment.
//      An empty `selections` needs no catalogue: only the feature is checked, so no catalogue load calls Amadeus;
//   3. Flight Offers Price, outside any transaction: the base priced offer's confirmed Amadeus offers (net, verbatim
//      from `priced_offers`) with the selections in `travelerPricings[].fareDetailsBySegment[].additionalServices`,
//      the travellers entered so far (name, date of birth, gender) and `include=bags,other-services`
//      (`buildServicesRequest`). Amadeus errors 4926 and 32171 on a selection are `422 ANCILLARY_NOT_AVAILABLE`
//      (`rejected_by_airline`, `seat_unavailable` for a seat), `409 SOLD_OUT` and the timeouts and outages stay as the
//      client maps them, anything else is `502 SUPPLIER_ERROR` (`servicesErrorOf`); an answer whose fare details no
//      longer carry a selection is `422 ANCILLARY_NOT_AVAILABLE` too (`extrasMissingFrom`: the order is created from
//      those offers verbatim, so the extra would be paid for and not booked). An empty `selections` reverts to
//      the base priced offer without a call, unless the base priced offer expired: then it is priced again without
//      extras;
//   4. one transaction locks the checkout and checks it again (a `pending` booking, state and `If-Match`), stores the
//      answer as a child priced offer (`parent_priced_offer_id` = the base; PricedOffersService.storeServicesPricing:
//      the flights keep the base's markup and booking fees while Amadeus confirms their net, otherwise they are priced
//      again), and prices the extras: each extra's net is Amadeus's `price.additionalServices` of its kind, shared over
//      the extras of that kind by their catalogue prices, or the catalogue price where Amadeus states none
//      (`extraNets`), plus one `ancillary_service` fee per extra from the engine (OADR-0005 point 7); a row keeps both
//      (`price_amount` and `net_amount`). The checkout's totals follow its pricing mode (pricing-mode.ts), as
//      checkout.createPayment and checkout.updatePayment compute them: at the selling price (`markup_rules`) `offer` =
//      the child's selling total (the flights) and `ancillaries` = Σ of the extras' selling prices; at the airline's
//      price (`net`, an airline-card payment, OBE-050 and OADR-0005 point 9) `offer` = the child's Amadeus total and
//      `ancillaries` = Σ of the extras' Amadeus prices, no markup and no `ancillary_service` fee, so the totals stay
//      the amount the airline charges. The card fee is unchanged, `total = offer + ancillaries + cardFee` (the
//      `checkouts_total_ck` CHECK). With `expectedTotal`, a new total that differs answers `409 PRICE_CHANGED`
//      (`details.oldPrice` = the expected total, `newPrice`, `pricedOfferId` = the stored child) and the checkout is
//      left unchanged: its priced offer, extras, totals and `version`. Otherwise `checkout_ancillaries` are replaced,
//      `checkouts.priced_offer_id` points at the child and the `version` is bumped; the answer is the whole checkout.
//
// The checkout's payment is not touched (the payments module reads the checkout, not the other way round): a payment
// that is not confirmed yet is re-quoted by checkout.updatePayment or replaced by checkout.createPayment, whose
// amounts start from the checkout's offer and extras, and checkout.complete compares the authorised amount with the
// checkout's total.
//
// 2026-12-01 (OBE-130; multi-supplier plan §4.1, the row "Price, extras", §4.2 and §4.11, plan key E3-07; ADR-0030 items 4
// and 12, OADR-0019 items 2 and 6): step 3 goes through the ingestion engine (src/supply/engine/
// `SupplyEngine.priceWithExtras`) with the source of the base priced offer's row, and this file imports nothing from
// src/supply/adapters/ (X-060). `buildServicesRequest`, `selectionOfPointer` and `servicesErrorOf` moved, unchanged, to
// the Amadeus adapter's services-request.ts, whose extras call builds and sends the request as before and answers
// today's public error of the step (`422 ANCILLARY_NOT_AVAILABLE` for a refused selection, the operation's supplier
// codes, `502 SUPPLIER_ERROR` for anything else), which this service answers. The answer it stores and the request as
// sent come from the adapter redacted; the base priced offer's priced-offer reader reads the answer, as before. The
// step asks the capability first: for a source whose declaration sells no extras (`sellsExtras`: neither bags nor
// seats) the catalogue is empty with no adapter call (PricedOffersService.ancillariesForCheckout), so a selection answers
// `422 ANCILLARY_NOT_AVAILABLE` (`unknown_option`), and an empty `selections` reverts to the base priced offer without a
// call even when it expired (checkout.complete prices an expired priced offer again); a source whose catalogue is empty
// answers every selection the same way before any price call. Proposed (lead), made after the owner's go for wave 78
// and named in the wave's report, where the owner may change it: the revert without a call for such a source, and
// `selectedExtrasOf` and `extrasPriceQueryOf`. 2026-12-02: accepted with the owner's go for wave 79.
//
// 2026-12-10 (OBE-141; its block's note of 2026-12-02): this file reads no supplier's payload for the extras any more.
// What a confirmed offer charges for its extras and whether it carries each extra are read by the priced-offer reader
// of the base priced offer's supplier (`extraChargesOf`, `carriesExtra`; for Amadeus its priced-offer-reader.ts, where
// the reading of `price.additionalServices` and of the fare details' `additionalServices` moved unchanged), which
// `extraNets`, `extrasMissingFrom` and priced-offers.service.ts `flightNetOf` now take; their sharing, matching and
// checks stay here. A reader that reads neither states no charge and carries no extra.
//
// 2026-12-12 (OBE-185 step 4; plan key OS-19): a selection may name an option of the neutral list `extras`
// (`ExtraOption`) by its id. An ExtraOption has the id of its option (priced-offers.mapper.ts `extraOptionOf`), and the
// catalogue this step plans from (PricedOffersService.ancillariesForCheckout) is the whole one, today's four lists filled
// for every source, whatever a client of a Velexis source is answered: so `planExtras` finds the same option by either
// id, and the extra is priced and booked as before. Requests of before keep working, by `optionId` or by `type`.
import { Injectable } from "@nestjs/common";
import type { components } from "@velexis/api-types";
import type { Insertable, TenantDatabase } from "@velexis/db";
import { AppError, type FieldError } from "@velexis/errors";
import { PinoLogger } from "nestjs-pino";
import { Clock } from "../common/clock";
import { IdGenerator } from "../common/ids";
import { Money, type FeeLine, type MoneyValue, type PricingExtra } from "../pricing/pricing.types";
import { distribute } from "../shopping/offers.mapper";
import { snapshotOf, type ConfirmedOffer, type PricingInclude } from "../shopping/priced-offers.mapper";
import type { PricedOfferRow } from "../shopping/priced-offers.repository";
import {
  additionalServiceAmounts,
  PricedOffersService,
  type CheckoutPricedOffer,
} from "../shopping/priced-offers.service";
import { sellsExtras, SupplyEngine, type PriceCallContext } from "../supply/engine";
import type { ExtrasPriceQuery, SelectedExtra, StoredPricedOfferReader } from "../supply/interface";
import { pricedOfferReaderOf } from "../supply/readers";
import { TenantContext, type RequestTenant } from "../tenancy/tenant-context";
import { TenantTx, type TenantTransaction } from "../tenancy/tenant-tx";
import { effectiveStatus, ifMatchSatisfied, type Checkout } from "./checkout.mapper";
import { CheckoutRepository, type CheckoutAncillaryRow } from "./checkout.repository";
import { CheckoutService, type CheckoutStepInput } from "./checkout.service";
import {
  baseAmountsFor,
  isPricingMode,
  type PricedTotals,
  type PricingMode,
  type SelectionPrices,
} from "./pricing-mode";

type Schemas = components["schemas"];
export type CheckoutAncillariesRequest = Schemas["CheckoutAncillariesRequest"];
type AncillarySelection = Schemas["AncillarySelection"];
type AncillaryCatalogue = Schemas["AncillaryCatalogue"];
type AncillaryOption = Schemas["AncillaryOption"];
type AncillaryType = AncillaryOption["type"];
type ServiceName = Schemas["AmadeusServiceName"];
type AmadeusTraveler = Schemas["AmadeusTraveler"];
type MoneyAmount = Schemas["Money"];
type CheckoutAncillaryInsert = Insertable<TenantDatabase["checkout_ancillaries"]>;

/**
 * The `include` the child priced offer of the re-pricing records (the document: `include=bags,other-services`); the
 * source's extras call sends its own (OBE-130).
 */
export const SERVICES_INCLUDE: readonly PricingInclude[] = Object.freeze(["bags", "other-services"]);

/** `details.reason` of `422 ANCILLARY_NOT_AVAILABLE` (the error catalogue's list). */
export type UnavailableReason =
  | "unknown_option"
  | "not_bookable_for_traveler"
  | "not_bookable_for_segment"
  | "quantity_exceeded"
  | "rejected_by_airline"
  | "seat_unknown"
  | "seat_unavailable";

/** One selection resolved against the catalogue. */
export interface PlannedExtra {
  /** Its position in `selections`. */
  readonly index: number;
  /** Its reference in the engine's fee lines (`extraRef`). */
  readonly ref: string;
  readonly option: AncillaryOption;
  readonly type: AncillaryType;
  readonly offerId: string;
  readonly amadeusOfferId: string;
  readonly travelerId: string;
  readonly segmentIds: readonly string[];
  /** Bags: the pieces; 1 for a service or a seat. */
  readonly quantity: number;
  readonly weight: number | null;
  readonly weightUnit: string | null;
  readonly serviceName: ServiceName | null;
  readonly seatNumber: string | null;
  /** The catalogue's price of the option (net: ancillaries carry no markup); `null` for a seat. */
  readonly cataloguePrice: string | null;
}

/**
 * What the Amadeus request, the reading of its answer and the nets need of an extra: a PlannedExtra of
 * checkout.setAncillaries, or an extra the checkout stored, read back for the re-pricing of checkout.complete
 * (`storedExtrasOf`).
 */
export type ServiceExtra = Pick<
  PlannedExtra,
  | "index"
  | "ref"
  | "type"
  | "amadeusOfferId"
  | "travelerId"
  | "segmentIds"
  | "quantity"
  | "weight"
  | "weightUnit"
  | "serviceName"
  | "seatNumber"
  | "cataloguePrice"
>;

// ---- Selections ----------------------------------------------------------------------------------------------------

const BAGS: ReadonlySet<AncillaryType> = new Set(["CHECKED_BAGS", "CABIN_BAGS"]);

function unavailable(
  index: number,
  reason: UnavailableReason,
  message: string,
  details: Readonly<Record<string, unknown>> = {},
): AppError {
  return new AppError("ANCILLARY_NOT_AVAILABLE", {
    message,
    details: { selectionIndex: index, reason, ...details },
  });
}

function invalid(fieldErrors: readonly FieldError[]): AppError {
  return new AppError("VALIDATION_FAILED", { fieldErrors });
}

/** A field of a selection that does not belong to its kind: `400` (the value is never echoed). */
function misplacedField(
  selection: AncillarySelection,
  index: number,
  type: AncillaryType,
): AppError | undefined {
  const misplaced: Array<[keyof AncillarySelection, boolean]> = [
    ["seatNumber", type !== "SEATS"],
    ["serviceName", type !== "OTHER_SERVICES"],
    ["weight", !BAGS.has(type)],
    ["weightUnit", !BAGS.has(type)],
  ];
  const field = misplaced.find(([name, wrong]) => wrong && selection[name] !== undefined)?.[0];
  return field === undefined
    ? undefined
    : invalid([
        {
          path: `/selections/${index}/${field}`,
          code: "not_allowed",
          message: `This field does not apply to ${type}.`,
        },
      ]);
}

/** How far a selection got against an option: a plan, or the reason it stopped, the later the more telling. */
type Fit =
  | { readonly kind: "ok"; readonly extra: PlannedExtra }
  | {
      readonly kind: "no";
      readonly stage: number;
      readonly reason: UnavailableReason;
      readonly message: string;
    };

const sameMembers = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item) => b.includes(item));

/** The selection on one option: its traveller, its segments, then what it asks of the option (see the header). */
function fit(selection: AncillarySelection, index: number, option: AncillaryOption): Fit {
  if (!option.travelerIds.includes(selection.travelerId)) {
    return {
      kind: "no",
      stage: 1,
      reason: "not_bookable_for_traveler",
      message: "This extra cannot be booked for this traveller.",
    };
  }
  const segmentIds = [...new Set(selection.segmentIds ?? option.segmentIds)];
  if (
    !segmentIds.every((id) => option.segmentIds.includes(id)) ||
    (option.bookableByItinerary === false && !sameMembers(segmentIds, option.segmentIds))
  ) {
    return {
      kind: "no",
      stage: 2,
      reason: "not_bookable_for_segment",
      message: "This extra cannot be booked for these flights.",
    };
  }
  const bags = BAGS.has(option.type);
  const quantity = selection.quantity ?? (bags ? (option.quantity ?? 1) : 1);
  const offered = bags ? (option.quantity ?? 1) : 1;
  if (quantity !== offered) {
    return quantity > offered
      ? { kind: "no", stage: 3, reason: "quantity_exceeded", message: "This quantity cannot be booked." }
      : { kind: "no", stage: 3, reason: "unknown_option", message: "No extra matches this selection." };
  }
  if (
    (selection.weight !== undefined && selection.weight !== option.weight) ||
    (selection.weightUnit !== undefined && selection.weightUnit !== option.weightUnit) ||
    (selection.serviceName !== undefined && selection.serviceName !== option.serviceName)
  ) {
    return { kind: "no", stage: 3, reason: "unknown_option", message: "No extra matches this selection." };
  }
  return {
    kind: "ok",
    extra: {
      index,
      ref: `selection:${index}`,
      option,
      type: option.type,
      offerId: option.offerId,
      amadeusOfferId: option.amadeus.flightOfferId,
      travelerId: selection.travelerId,
      segmentIds,
      quantity,
      weight: bags ? (option.weight ?? null) : null,
      weightUnit: bags ? (option.weightUnit ?? null) : null,
      serviceName: option.type === "OTHER_SERVICES" ? (option.serviceName ?? null) : null,
      seatNumber: option.type === "SEATS" ? (selection.seatNumber ?? null) : null,
      cataloguePrice: option.netPrice?.amount ?? option.price?.amount ?? null,
    },
  };
}

/** One selection as an extra of the catalogue, or the error it answers. */
function planOne(selection: AncillarySelection, index: number, catalogue: AncillaryCatalogue): PlannedExtra {
  const options = [
    ...catalogue.checkedBags,
    ...catalogue.cabinBags,
    ...catalogue.otherServices,
    ...catalogue.seats,
  ];
  let candidates: AncillaryOption[];
  if (selection.optionId !== undefined) {
    const option = options.find((entry) => entry.id === selection.optionId);
    if (
      option === undefined ||
      (selection.type !== undefined && selection.type !== option.type) ||
      (selection.offerId !== undefined && selection.offerId !== option.offerId)
    ) {
      throw unavailable(index, "unknown_option", "This extra is not offered for this checkout.");
    }
    candidates = [option];
  } else {
    if (selection.type === undefined) {
      throw invalid([
        { path: `/selections/${index}/type`, code: "required", message: "Give an optionId or a type." },
      ]);
    }
    if (selection.type === "OTHER_SERVICES" && selection.serviceName === undefined) {
      throw invalid([
        {
          path: `/selections/${index}/serviceName`,
          code: "required",
          message: "Name the service to add.",
        },
      ]);
    }
    const offerId = selection.offerId ?? catalogue.segments[0]?.offerId;
    candidates = options.filter((option) => option.type === selection.type && option.offerId === offerId);
  }
  const type = candidates[0]?.type ?? selection.type;
  if (type !== undefined) {
    const misplaced = misplacedField(selection, index, type);
    if (misplaced !== undefined) {
      throw misplaced;
    }
    if (type === "SEATS" && selection.seatNumber === undefined) {
      throw invalid([
        {
          path: `/selections/${index}/seatNumber`,
          code: "required",
          message: "A seat is bought by its number.",
        },
      ]);
    }
  }
  let furthest: Extract<Fit, { kind: "no" }> | undefined;
  for (const option of candidates) {
    const result = fit(selection, index, option);
    if (result.kind === "ok") {
      return result.extra;
    }
    if (furthest === undefined || result.stage > furthest.stage) {
      furthest = result;
    }
  }
  if (furthest === undefined) {
    throw unavailable(index, "unknown_option", "This extra is not offered for this checkout.");
  }
  throw unavailable(index, furthest.reason, furthest.message);
}

/** The Amadeus slot an extra fills per traveller and segment: one bag item of each kind, one seat, each service once. */
function slotOf(extra: PlannedExtra): string {
  return extra.type === "OTHER_SERVICES" ? `OTHER_SERVICES:${extra.serviceName ?? ""}` : extra.type;
}

/**
 * The selections resolved against the catalogue, in their order (see the file header, step 2); throws `422
 * ANCILLARY_NOT_AVAILABLE` or `400 VALIDATION_FAILED` for the first selection that cannot be sold.
 */
export function planExtras(
  selections: readonly AncillarySelection[],
  catalogue: AncillaryCatalogue,
): PlannedExtra[] {
  const extras = selections.map((selection, index) => planOne(selection, index, catalogue));
  const slots = new Map<string, number>();
  for (const extra of extras) {
    for (const segmentId of extra.segmentIds) {
      const key = [extra.amadeusOfferId, extra.travelerId, segmentId, slotOf(extra)].join("\u0000");
      const first = slots.get(key);
      if (first !== undefined) {
        throw invalid([
          {
            path: `/selections/${extra.index}`,
            code: "duplicate",
            message: `Selection ${first} already adds this kind of extra for this traveller and flight.`,
          },
        ]);
      }
      slots.set(key, extra.index);
    }
  }
  return extras;
}

// ---- The request -------------------------------------------------------------------------------------------------

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The travellers entered so far as Amadeus travellers (name, date of birth, gender), those with anything entered. */
export function travelersOf(travelers: Checkout["travelers"]): AmadeusTraveler[] {
  return travelers.flatMap((traveler) => {
    const entry: AmadeusTraveler = { id: traveler.travelerId };
    const name = traveler.name;
    if (name?.firstName !== undefined && name.lastName !== undefined) {
      entry.name = { firstName: name.firstName, lastName: name.lastName };
    }
    if (typeof traveler.dateOfBirth === "string") {
      entry.dateOfBirth = traveler.dateOfBirth;
    }
    if (typeof traveler.gender === "string") {
      entry.gender = traveler.gender;
    }
    return Object.keys(entry).length > 1 ? [entry] : [];
  });
}

/** The extras as the source's price with selections takes them: each by its confirmed offer's supplier offer reference. */
export function selectedExtrasOf(extras: readonly ServiceExtra[]): SelectedExtra[] {
  return extras.map((extra) => ({
    index: extra.index,
    type: extra.type,
    supplierOfferRef: extra.amadeusOfferId,
    travelerId: extra.travelerId,
    segmentIds: extra.segmentIds,
    quantity: extra.quantity,
    weight: extra.weight,
    weightUnit: extra.weightUnit,
    serviceName: extra.serviceName,
    seatNumber: extra.seatNumber,
  }));
}

/**
 * What the engine's price with selections sends (OBE-130): the base priced offer's confirmed offers (net, verbatim, as
 * Price takes them), the extras, the travellers, the base's `fareRules` and forced class.
 */
export function extrasPriceQueryOf(
  base: PricedOfferRow,
  stored: readonly ConfirmedOffer[],
  extras: readonly ServiceExtra[],
  travelers: ExtrasPriceQuery["travelers"],
): ExtrasPriceQuery {
  return {
    offers: stored.map((offer) => ({
      id: offer.offerId,
      supplierOfferRef: offer.supplierOfferRef,
      payload: offer.payload,
      travelerIds: offer.parsed.travelerPricings.map((pricing) => pricing.travelerId),
      currency: base.currency,
    })),
    extras: selectedExtrasOf(extras),
    travelers,
    fareRules: snapshotOf(base.response).fareRules,
    forceClass: base.forceClass,
  };
}

// ---- Prices ------------------------------------------------------------------------------------------------------

/**
 * The net price of every extra, in their order (see the file header, step 4): per confirmed offer and kind, Amadeus's
 * `price.additionalServices` shared over the offer's extras of that kind in proportion to their catalogue prices
 * (equally when none has one), or each extra's catalogue price where Amadeus states no amount for the kind. A
 * positive amount for a kind no extra of the offer has is `502 SUPPLIER_ERROR`: the airline would charge for something
 * not selected.
 */
export function extraNets(
  extras: readonly ServiceExtra[],
  confirmed: ReadonlyArray<{ readonly supplierOfferRef: string; readonly payload: unknown }>,
  minorUnits: number,
  reader: Pick<StoredPricedOfferReader, "extraChargesOf">,
): string[] {
  const nets: string[] = extras.map(() => "");
  for (const offer of confirmed) {
    const reported = additionalServiceAmounts(offer.payload, reader);
    const ofOffer = extras.filter((extra) => extra.amadeusOfferId === offer.supplierOfferRef);
    for (const [type, amount] of reported) {
      if (amount.gt(0) && !ofOffer.some((extra) => extra.type === type)) {
        throw new AppError("SUPPLIER_ERROR", {
          message: "The supplier priced extras that were not selected.",
        });
      }
    }
    for (const type of new Set(ofOffer.map((extra) => extra.type))) {
      const ofType = ofOffer.filter((extra) => extra.type === type);
      const catalogue = ofType.map((extra) => new Money(extra.cataloguePrice ?? 0));
      const amount = reported.get(type);
      const shares =
        amount === undefined
          ? catalogue
          : distribute(amount.toDecimalPlaces(minorUnits, Money.ROUND_HALF_UP), catalogue, minorUnits);
      ofType.forEach((extra, position) => {
        nets[extra.index] = (shares[position] ?? new Money(0)).toFixed(minorUnits);
      });
    }
  }
  if (nets.some((net) => net === "")) {
    throw new Error("an extra's offer is not among the confirmed offers");
  }
  return nets;
}

/** The extras as the engine prices their `ancillary_service` fees: one traveller each, on their segments, at their net. */
export function pricingExtrasOf(extras: readonly ServiceExtra[], nets: readonly string[]): PricingExtra[] {
  return extras.map((extra, position) => ({
    ref: extra.ref,
    amount: nets[position] ?? "0",
    travelers: 1,
    segments: Math.max(1, extra.segmentIds.length),
  }));
}

// ---- What an answer carries -----------------------------------------------------------------------------------------

/**
 * The extras a pricing answer does not carry: an extra whose confirmed offer, as `reader` (the priced-offer reader of
 * the answer's supplier) reads it, does not carry it for its traveller on each of its segments (`carriesExtra`; for
 * Amadeus the fare detail's `additionalServices` member, a service by its name). The order is created from the
 * confirmed offers verbatim, so an extra the answer lacks would not be booked. A reader that cannot tell carries none.
 * Since OBE-141 the reader reads the payload (its block's note of 2026-12-02); this function matches each extra with
 * its confirmed offer.
 */
export function extrasMissingFrom(
  extras: readonly ServiceExtra[],
  confirmed: ReadonlyArray<{ readonly supplierOfferRef: string; readonly payload: unknown }>,
  reader: Pick<StoredPricedOfferReader, "carriesExtra">,
): ServiceExtra[] {
  return extras.filter((extra) => {
    const payload = confirmed.find((offer) => offer.supplierOfferRef === extra.amadeusOfferId)?.payload;
    const carried =
      reader.carriesExtra?.(payload, {
        type: extra.type,
        travelerId: extra.travelerId,
        segmentIds: extra.segmentIds,
        serviceName: extra.serviceName,
      }) ?? false;
    return !carried;
  });
}

// ---- The extras of a checkout, read back ----------------------------------------------------------------------------

/** The kinds of extras (`AncillaryOption.type`). */
const ANCILLARY_TYPES: ReadonlySet<string> = new Set<AncillaryType>([
  "CHECKED_BAGS",
  "CABIN_BAGS",
  "SEATS",
  "OTHER_SERVICES",
]);

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : undefined;

/**
 * The extras the checkout stored (`checkout_ancillaries`, as `ancillaryRows` wrote them), read back in their order for
 * the re-pricing of checkout.complete: the Amadeus offer from the priced offer's offers (`details.offerId`), the
 * traveller and segments from `details`, the service and the seat from their columns, and the stored net as the
 * catalogue price (the share of an Amadeus amount, `extraNets`). `undefined` when a row cannot be read back: such a
 * checkout is never booked without its extras.
 */
export function storedExtrasOf(
  rows: readonly CheckoutAncillaryRow[],
  offers: ReadonlyArray<{ readonly offerId: string; readonly supplierOfferRef: string }>,
): ServiceExtra[] | undefined {
  const extras: ServiceExtra[] = [];
  for (const [index, row] of rows.entries()) {
    const details = isRecord(row.details) ? row.details : {};
    const offer = offers.find((entry) => entry.offerId === details["offerId"]);
    const travelerId = details["travelerId"];
    const segmentIds = strings(details["segmentIds"]) ?? (row.segmentId === null ? [] : [row.segmentId]);
    const type = row.type as AncillaryType;
    if (
      !ANCILLARY_TYPES.has(row.type) ||
      offer === undefined ||
      typeof travelerId !== "string" ||
      segmentIds.length === 0 ||
      (type === "OTHER_SERVICES" && row.serviceCode === null) ||
      (type === "SEATS" && row.seatNumber === null)
    ) {
      return undefined;
    }
    const bags = BAGS.has(type);
    extras.push({
      index,
      ref: `selection:${index}`,
      type,
      amadeusOfferId: offer.supplierOfferRef,
      travelerId,
      segmentIds,
      quantity: row.quantity,
      weight: bags ? row.weight : null,
      weightUnit: bags ? row.weightUnit : null,
      serviceName: type === "OTHER_SERVICES" ? (row.serviceCode as ServiceName) : null,
      seatNumber: type === "SEATS" ? row.seatNumber : null,
      cataloguePrice: row.netAmount,
    });
  }
  return extras;
}

/** What `ancillaryRows` needs besides the extras. */
export interface AncillaryRowsInput {
  readonly checkoutId: string;
  readonly currency: string;
  readonly minorUnits: number;
  readonly extras: readonly PlannedExtra[];
  /** `extraNets`, in the order of `extras`. */
  readonly nets: readonly string[];
  /** The `ancillary_service` fee lines of the engine, `extraRef` naming each line's extra. */
  readonly feeLines: readonly FeeLine[];
  /** `checkout_travelers.id` by Amadeus traveller id. */
  readonly travelerRowIds: ReadonlyMap<string, string>;
  readonly now: Date;
  readonly newId: () => string;
}

/**
 * The `checkout_ancillaries` rows of the extras and their selling total: per extra its net plus its fee lines
 * (`price_amount`), the net (`net_amount`), its first segment (`segment_id`; `details.segmentIds` lists them all, and
 * the catalogue option, label, fee lines and the verbatim Amadeus option are in `details`), one millisecond apart in
 * their order (the table has no position column).
 */
export function ancillaryRows(input: AncillaryRowsInput): {
  readonly rows: CheckoutAncillaryInsert[];
  readonly total: string;
  /** Each row's selling and Amadeus price, in their order (pricing-mode.ts `baseAmountsFor`). */
  readonly prices: readonly SelectionPrices[];
} {
  const units = input.minorUnits;
  let total: MoneyValue = new Money(0);
  const prices: SelectionPrices[] = [];
  const rows = input.extras.map((extra, position): CheckoutAncillaryInsert => {
    const net = new Money(input.nets[position] ?? 0);
    const lines = input.feeLines.filter((line) => line.extraRef === extra.ref);
    const selling = lines.reduce((sum, line) => sum.plus(line.amount), net);
    total = total.plus(selling);
    prices.push({ priceAmount: selling.toFixed(units), netAmount: net.toFixed(units) });
    const travelerRowId = input.travelerRowIds.get(extra.travelerId);
    if (travelerRowId === undefined) {
      throw new Error("an extra's traveller is not a traveller of the checkout");
    }
    return {
      id: input.newId(),
      checkout_id: input.checkoutId,
      checkout_traveler_id: travelerRowId,
      segment_id: extra.segmentIds[0] ?? null,
      type: extra.type,
      service_code:
        extra.type === "OTHER_SERVICES"
          ? extra.serviceName
          : extra.type === "SEATS"
            ? extra.seatNumber
            : (extra.option.amadeus.includedKey ?? extra.option.id),
      quantity: extra.quantity,
      weight: extra.weight,
      weight_unit: extra.weightUnit,
      seat_number: extra.seatNumber,
      currency: input.currency,
      price_amount: selling.toFixed(units),
      net_amount: net.toFixed(units),
      details: JSON.stringify({
        optionId: extra.option.id,
        label: extra.option.label,
        travelerId: extra.travelerId,
        segmentIds: extra.segmentIds,
        offerId: extra.offerId,
        feeLines: lines,
        amadeus: extra.option.amadeus.raw ?? null,
      }),
      created_at: new Date(input.now.getTime() + position),
      updated_at: input.now,
    };
  });
  return { rows, total: total.toFixed(units), prices };
}

/**
 * The checkout total (CheckoutTotals, the `checkouts_total_ck` CHECK): `total = offer + ancillaries + cardFee`, the
 * card fee being `fees_amount` (`0` while no card is known), in the currency's minor units.
 */
export function checkoutTotalOf(
  offer: string,
  ancillaries: string,
  cardFee: string,
  minorUnits: number,
): string {
  return new Money(offer).plus(ancillaries).plus(cardFee).toFixed(minorUnits);
}

// ---- The service -------------------------------------------------------------------------------------------------

/**
 * What the re-pricing gave: the request as sent and the answer, both redacted by the source (OBE-130), and the extras
 * with their nets for the pricing engine.
 */
interface ServicesQuote {
  readonly storedRequest: unknown;
  readonly response: unknown;
  readonly nets: readonly string[];
  readonly extras: readonly PricingExtra[];
}

/** The outcome of the writing transaction. */
type Applied =
  | {
      readonly kind: "applied";
      readonly pricedOfferId: string;
      readonly fareChanged: boolean;
    }
  | {
      readonly kind: "price_changed";
      readonly pricedOfferId: string;
      readonly oldPrice: MoneyAmount;
      readonly newPrice: MoneyAmount;
    };

/** The checkout must be open or payment pending, not expired, and at the `If-Match` version. */
function checkChangeable(
  checkout: Pick<Checkout, "status" | "bookingId" | "version">,
  ifMatch: string | undefined,
): void {
  if (checkout.status === "completed") {
    throw new AppError(
      "CHECKOUT_ALREADY_COMPLETED",
      checkout.bookingId === null ? {} : { details: { bookingId: checkout.bookingId } },
    );
  }
  if (checkout.status === "expired" || checkout.status === "abandoned") {
    throw new AppError("CHECKOUT_EXPIRED");
  }
  if (!ifMatchSatisfied(ifMatch, checkout.version)) {
    throw new AppError("PRECONDITION_FAILED");
  }
}

/**
 * A priced offer's confirmed offers (net, verbatim), in the order of its offers, read by the priced-offer reader of its
 * supplier (OBE-119).
 */
export function storedOffersOf(row: PricedOfferRow): ConfirmedOffer[] {
  const snapshot = snapshotOf(row.response);
  const reader = pricedOfferReaderOf(row.supplier);
  const confirmed = reader.confirmedOffers(
    snapshot.offers.map((offer) => ({
      id: offer.offerId,
      supplierOfferRef: offer.supplierOfferRef,
      currency: row.currency,
    })),
    reader.readPricingReply(row.response),
  );
  if (confirmed === undefined) {
    throw new Error("a stored priced offer cannot be read");
  }
  return confirmed;
}

@Injectable()
export class AncillariesService {
  constructor(
    private readonly tx: TenantTx,
    private readonly tenants: TenantContext,
    private readonly checkouts: CheckoutService,
    private readonly repository: CheckoutRepository,
    private readonly pricedOffers: PricedOffersService,
    private readonly engine: SupplyEngine,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(AncillariesService.name);
  }

  /** checkout.setAncillaries (see the file header). */
  async setAncillaries(input: CheckoutStepInput<CheckoutAncillariesRequest>): Promise<Checkout> {
    const tenant = this.tenants.require();
    const view = await this.checkouts.get(input.checkoutId, input.acceptLanguage);
    // Before any Amadeus call; step 4 checks again under the lock.
    await this.tx.run((trx) => this.checkouts.refuseWhileCompleting(trx, view.id));
    checkChangeable(view, input.ifMatch);
    let extras: PlannedExtra[] = [];
    if (input.body.selections.length === 0) {
      // Removing every extra needs no catalogue: only the feature is checked, so no catalogue is loaded from Amadeus.
      await this.pricedOffers.checkAncillariesForCheckout();
    } else {
      const catalogue = await this.pricedOffers.ancillariesForCheckout(view.basePricedOfferId);
      extras = planExtras(input.body.selections, catalogue);
    }
    const base = await this.tx.run(async (trx) => {
      const priced = await this.pricedOffers.forCheckout(trx, view.basePricedOfferId, input.acceptLanguage);
      if (priced === undefined) {
        throw new Error("the base priced offer of a checkout is missing");
      }
      return priced;
    });
    // A source that sells no extras gets no extras step (OBE-130): without selections the base priced offer is kept.
    const revert =
      extras.length === 0 &&
      (base.row.expiresAt.getTime() > this.clock.now().getTime() ||
        !sellsExtras(this.engine.capabilitiesOf({ supplier: base.row.supplier })));
    const quote = revert ? undefined : await this.quote(tenant, base, extras, view);
    const applied = await this.tx.run((trx) => this.apply(trx, input, base, extras, quote));
    if (applied.kind === "price_changed") {
      throw new AppError("PRICE_CHANGED", {
        message:
          "The checkout total with these extras differs from the expected total; the checkout is unchanged.",
        details: {
          oldPrice: applied.oldPrice,
          newPrice: applied.newPrice,
          pricedOfferId: applied.pricedOfferId,
        },
      });
    }
    this.logger.info(
      {
        checkoutId: view.id,
        pricedOfferId: applied.pricedOfferId,
        extras: extras.length,
        reverted: revert,
        fareChanged: applied.fareChanged,
      },
      "checkout.ancillaries_set",
    );
    return await this.checkouts.get(view.id, input.acceptLanguage);
  }

  /**
   * Step 3 (see the file header): the price with the extras through the engine, routed to the base priced offer's
   * source, outside any transaction.
   */
  private async quote(
    tenant: RequestTenant,
    base: CheckoutPricedOffer,
    extras: readonly PlannedExtra[],
    view: Checkout,
  ): Promise<ServicesQuote> {
    const stored = storedOffersOf(base.row);
    const context: PriceCallContext = {
      tenantId: tenant.tenantId,
      environment: tenant.environment,
      operation: "checkout.setAncillaries",
      requestId: this.tenants.requestId() ?? tenant.requestId,
      searchId: base.row.searchId,
      // The engine gives the call no deadline of its own: the source's applies.
      signal: new AbortController().signal,
    };
    const answer = await this.engine.priceWithExtras(
      context,
      { supplier: base.row.supplier },
      extrasPriceQueryOf(base.row, stored, extras, travelersOf(view.travelers)),
    );
    if (answer.outcome !== "priced") {
      throw answer.error;
    }
    // The answer re-prices the base priced offer's offers: its supplier's priced-offer reader reads it.
    const reader = pricedOfferReaderOf(base.row.supplier);
    const confirmed = reader.confirmedOffers(
      stored.map((offer) => ({
        id: offer.offerId,
        supplierOfferRef: offer.supplierOfferRef,
        currency: base.row.currency,
      })),
      reader.readPricingReply(answer.response),
    );
    if (confirmed === undefined) {
      throw new AppError("SUPPLIER_ERROR", { message: "The supplier's pricing answer could not be read." });
    }
    // An extra the answer does not carry would be paid for and never booked (the order is created from these offers).
    const missing = extrasMissingFrom(extras, confirmed, reader)[0];
    if (missing !== undefined) {
      throw missing.type === "SEATS"
        ? unavailable(missing.index, "seat_unavailable", "This seat cannot be booked.", {
            seatNumber: missing.seatNumber,
            segmentId: missing.segmentIds[0],
          })
        : unavailable(missing.index, "rejected_by_airline", "The airline rejected this extra.");
    }
    const nets = extraNets(extras, confirmed, base.minorUnits, reader);
    return {
      storedRequest: answer.storedRequest,
      response: answer.response,
      nets,
      extras: pricingExtrasOf(extras, nets),
    };
  }

  /** Step 4 (see the file header), in one transaction. */
  private async apply(
    trx: TenantTransaction,
    input: CheckoutStepInput<CheckoutAncillariesRequest>,
    base: CheckoutPricedOffer,
    extras: readonly PlannedExtra[],
    quote: ServicesQuote | undefined,
  ): Promise<Applied> {
    const now = this.clock.now();
    const checkout = await this.repository.checkout(trx, input.checkoutId, true);
    if (checkout === undefined) {
      throw new AppError("NOT_FOUND", { message: "No checkout with this id." });
    }
    await this.checkouts.refuseWhileCompleting(trx, checkout.id);
    const status = effectiveStatus(checkout, now);
    checkChangeable(
      {
        status,
        bookingId: status === "completed" ? await this.repository.bookingIdOf(trx, checkout.id) : null,
        version: checkout.version,
      },
      input.ifMatch,
    );
    const units = base.minorUnits;
    let pricedOfferId = base.row.id;
    let priced: PricedTotals = { sellingTotal: base.row.sellingTotal, netTotal: base.row.netTotal };
    let fareChanged = false;
    let rows: CheckoutAncillaryInsert[] = [];
    let prices: readonly SelectionPrices[] = [];
    if (quote !== undefined) {
      const stored = await this.pricedOffers.storeServicesPricing(trx, {
        base: base.row,
        request: quote.storedRequest,
        include: SERVICES_INCLUDE,
        reply: { body: quote.response },
        extras: quote.extras,
        acceptLanguage: input.acceptLanguage,
      });
      pricedOfferId = stored.priced.row.id;
      priced = { sellingTotal: stored.priced.row.sellingTotal, netTotal: stored.priced.row.netTotal };
      fareChanged = stored.fareChanged;
      const travelers = await this.repository.travelers(trx, checkout.id);
      const built = ancillaryRows({
        checkoutId: checkout.id,
        currency: checkout.currency,
        minorUnits: units,
        extras,
        nets: quote.nets,
        feeLines: stored.extraFeeLines,
        travelerRowIds: new Map(travelers.map((row) => [row.amadeusTravelerId, row.id])),
        now,
        newId: () => this.ids.newId("can"),
      });
      rows = built.rows;
      prices = built.prices;
    }
    // The checkout's pricing mode decides which price its totals hold (pricing-mode.ts, OBE-050): the selling price,
    // or for an airline-card payment the airline's, as checkout.createPayment and checkout.updatePayment compute it.
    const mode: PricingMode = isPricingMode(checkout.pricingMode) ? checkout.pricingMode : "markup_rules";
    const { offer, ancillaries } = baseAmountsFor(mode, priced, prices, units);
    const total = checkoutTotalOf(offer, ancillaries, checkout.feesAmount, units);
    const expected = input.body.expectedTotal;
    if (
      expected !== undefined &&
      (expected.currency !== checkout.currency || !new Money(expected.amount).equals(total))
    ) {
      // The child priced offer stays (`details.pricedOfferId`); the checkout is left as it was.
      return {
        kind: "price_changed",
        pricedOfferId,
        oldPrice: { amount: expected.amount, currency: expected.currency },
        newPrice: { amount: total, currency: checkout.currency },
      };
    }
    await this.repository.replaceAncillaries(trx, checkout.id, rows);
    await this.repository.setPricing(trx, checkout.id, {
      pricedOfferId,
      offerAmount: offer,
      ancillariesAmount: ancillaries,
      totalAmount: total,
      now,
    });
    return { kind: "applied", pricedOfferId, fareChanged };
  }
}
