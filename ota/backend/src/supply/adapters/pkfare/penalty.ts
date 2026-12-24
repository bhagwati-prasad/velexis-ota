// The PKFare adapter's pure Penalty request and the reading of its answer (OBE-164 steps 2 to 4; multi-supplier plan
// §4.8, §4.10 and §4.11, plan key BM6-07; ADR-0030 items 4 and 12; OADR-0019 item 8): the fare rules of an offer that
// PrecisePricing just confirmed, asked of Penalty V4 (`API Docs/API Reference/Air ticket booking APIs/Penalty V4.md`,
// the page that ota/docs/suppliers/pkfare-facts.md PKF-028 and PKF-115 name), and which of its answers can be read.
// price-call.ts sends the request and stores what can be read beside the solution's copy (priced-offer-reader.ts). Pure:
// no I/O, no clock, no injection, and like every file of the folder it imports no business module (X-060's rule 2).
//
// The request (`penaltyRequestOf`) is built from the confirmed answer's copy alone (the lead's ruling (a) of the block's
// note of 2026-12-22): `penalty` holds the copy's `solutionId` as PrecisePricing answered it (PKF-022) and its journeys,
// each segment with the nine members PrecisePricing names it by, as answered (so a changed booking code is the one asked;
// price-reference.ts `priceReferenceOf`), then `brandFare` when the confirmed solution carries one and `multiTags` (per
// tag type its codes, without PrecisePricing's `constraintType`) when it carries tags. Nothing of the travellers is
// sent. The copy keeps no `brandFare` (offer-reader.ts), so it is read from the answer's own solution, and only as a text
// that is not empty.
//
// The reading (the lead's rulings (b) and (c); the owner's answer of 2026-12-21, "(i) Readable, terms unknown
// (Recommended)"): an answer can be read when its `errorCode` is "0" and its `data.penalties` is an array holding at least
// one text Velexis keeps. A text is kept as answered, in the answer's order ("penalties are ordered by time of journey
// segments", the page), when it holds more than white space and does not name the supplier (`pkfare` in any letter
// case: ADR-0030 Annex A rule 1.1, no answer shows a Velexis source's supplier name); `remark` ("if the penalties are not
// retrieved, remark will apply") is never kept. Any other answer cannot be read, and price-call.ts then answers
// `refused` with `409 SOLD_OUT`: never sold without readable rules (step 4). What a kept text says is never read into a
// condition: the owner's answer (i) shows the terms as unknown (PKF-019 stays assumed, Q18 and Q49 unanswered).
//
// The call log keeps the request as sent and, of the answer, its code (the client's) and the number of its texts
// (`recordedPenaltyData`), never a text.
//
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// this file and its names, `brandFare` read from the answer's solution, a text of white space only counted as empty, and
// the number of texts as the call log's copy of the answer. 2026-12-23: accepted with the owner's go for wave 93.
import type { PkfarePriceReference, PkfareReferenceSegment } from "./price-reference";

/** Penalty V4's path of the recorded set (PKF-115; the owner's answer to (46a), 2026-12-16). */
export const PKFARE_PENALTY_PATH = "/json/penaltyV4";

/** A tag of the request: its code. */
export interface PkfarePenaltyTag {
  readonly tagCode: string;
}

/** Penalty's `penalty`, in the page's order (see the file header). */
export interface PkfarePenalty {
  readonly solutionId: string;
  readonly journeys: Readonly<Record<string, readonly PkfareReferenceSegment[]>>;
  readonly brandFare?: string;
  readonly multiTags?: Readonly<Record<string, readonly PkfarePenaltyTag[]>>;
}

/** The body of a Penalty call, without the authentication the client adds. */
export interface PkfarePenaltyRequest {
  readonly penalty: PkfarePenalty;
}

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A text that names the supplier (see the file header). */
const SUPPLIER_NAME = /pkfare/i;

/**
 * Penalty's request for the confirmed solution of `reference` (its copy's price reference), with the answered
 * solution's `brandFare` when it is a text that is not empty (see the file header).
 */
export function penaltyRequestOf(
  reference: PkfarePriceReference,
  answeredSolution: unknown,
): PkfarePenaltyRequest {
  const brandFare = isRecord(answeredSolution) ? answeredSolution["brandFare"] : undefined;
  return {
    penalty: {
      solutionId: reference.solutionId,
      journeys: Object.fromEntries(
        Object.entries(reference.journeys).map(([name, segments]) => [
          name,
          segments.map((segment) => ({
            airline: segment.airline,
            flightNum: segment.flightNum,
            arrival: segment.arrival,
            arrivalDate: segment.arrivalDate,
            arrivalTime: segment.arrivalTime,
            departure: segment.departure,
            departureDate: segment.departureDate,
            departureTime: segment.departureTime,
            bookingCode: segment.bookingCode,
          })),
        ]),
      ),
      ...(typeof brandFare === "string" && brandFare !== "" ? { brandFare } : {}),
      ...(reference.multiTags === undefined
        ? {}
        : {
            multiTags: Object.fromEntries(
              Object.entries(reference.multiTags).map(([type, codes]) => [
                type,
                codes.map((tagCode): PkfarePenaltyTag => ({ tagCode })),
              ]),
            ),
          }),
    },
  };
}

/** The texts of `penalties` that Velexis keeps, as answered and in order (see the file header); none for anything else. */
export function keptPenaltyTexts(penalties: unknown): string[] {
  return Array.isArray(penalties)
    ? penalties.filter(
        (text): text is string => typeof text === "string" && text.trim() !== "" && !SUPPLIER_NAME.test(text),
      )
    : [];
}

/**
 * The kept texts of a Penalty answer that can be read (code "0" and at least one kept text), or `undefined` for an
 * answer that cannot (see the file header).
 */
export function readablePenaltyTexts(errorCode: string | null, data: unknown): string[] | undefined {
  if (errorCode !== "0" || !isRecord(data) || !Array.isArray(data["penalties"])) {
    return undefined;
  }
  const texts = keptPenaltyTexts(data["penalties"]);
  return texts.length === 0 ? undefined : texts;
}

/** The copy of an answer's `data` that the call log keeps: the number of its texts, never a text. */
export function recordedPenaltyData(data: unknown): { readonly penalties: number } {
  const penalties = isRecord(data) ? data["penalties"] : undefined;
  return {
    penalties: Array.isArray(penalties) ? penalties.filter((text) => typeof text === "string").length : 0,
  };
}
