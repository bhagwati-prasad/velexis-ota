// PreciseBooking's traveller requirements in the checkout's neutral form (OBE-163 steps 2 to 5; multi-supplier plan §4.2
// and §4.9, plan key BM6-06; ADR-0030 items 1 and 4; OADR-0019 items 1 and 2): what the PKFare priced-offer reader
// answers as a priced offer's `bookingRequirements` (priced-offer-reader.ts `readPkfarePricingReply`, which flights.price,
// checkout.create and every later reading of a PKFare priced offer go through), in the member names of the public
// contract's `PricingBookingRequirements`. The checkout reads them as it reads any source's: `bookingRequirementsOf`
// (src/shopping/priced-offers.mapper.ts) copies only the contract's members, and `requirementsOf`
// (src/checkout/requirements.ts) derives the checkout's requirements and checks from them, testing no supplier's name.
// No PKFare name, code or member is part of them.
//
// The source (the lead's ruling 3 (a) of the block's note of 2026-12-17): PreciseBooking V8 (`/json/preciseBooking_V8`),
// the version the build uses (ota/docs/suppliers/pkfare-facts.md PKF-117 and PKF-124), whose page
// (`docs/pkfare/API Docs/API Reference/Air ticket booking APIs/PreciseBooking V8.md`) states, per passenger (lines 45 to
// 149): `birthday`, `firstName`, `lastName`, `nationality` (a two-letter country code, lines 98 to 100), `psgType` and
// `sex` ("M for male, F for female", lines 106 to 108) are required (lines 131 to 137); `cardType`, `cardNum` and
// `cardExpiredDate` (at least six months after the departure of the last flight) may be left blank when PrecisePricing
// answers `bookingWithoutCard` 1 (lines 59 to 87; `PrecisePricing V12.md` lines 756 to 760), and B065 refuses a booking
// without "cardType, cardNum, cardExpiredDate and nationality" when they are needed (the error table, line 16); the
// `contact` (lines 605 to 647) has no required member, the booking requiring only `passengers` and `solution` (lines 649
// to 651). The facts file holds no row of these members yet (the records step after the wave adds one).
//
// The requirements (ruling 3 (c)):
//   - per traveller of the priced offer, `dateOfBirthRequired`, `genderRequired` and `documentRequired` are `true`: an
//     adult's date of birth too, and the identity document whatever `bookingWithoutCard` says (the stored copy keeps no
//     `bookingWithoutCard`), because a document is the only member of a checkout that holds a nationality;
//   - `emailAddressRequired` and `mobilePhoneNumberRequired` are `false`, and no other contact flag is set: PreciseBooking
//     needs no contact member, and the contacts sent to PKFare are Velexis's (multi-supplier plan A35; OBE-169's step 4).
//     The checkout still requires the primary contact's e-mail and checks the traveller's own contacts as for any source;
//   - no 3-D Secure requirement.
// The traveller ids are those of the offer reader's numbering (offer-reader.ts `readPkfareOffer`): the adults, then the
// children, then the infants, numbered from "1", each infant with the adult of its own rank. `pkfareTravellersOf` builds
// them from the stored solution's counts alone (`adults`, `children`, `infants`, read as the offer reader reads them), so
// that `requirementsOf` finds each entry by its traveller's id (booking-requirements.test.ts pins that the ids are
// equal). A solution whose counts cannot be read has none (`undefined`): the offer reader cannot read it either, so it is
// never a priced offer's.
//
// Not expressed (the block's step 4; the lead's ruling 3 (b); the owner's answer of 2026-12-17, "Merge OBE-163, decide
// later (Recommended)": "OBE-163 merges as built in wave 88. Your answer is needed before OBE-169 (PKFare booking)
// starts, so the question stays open until then."). Four requirements of PreciseBooking that the checkout's shape
// cannot express, so these requirements do not carry them:
//   1. a nationality for every traveller (lines 98 to 100 and 135): the checkout's `requiredFields` names none, and a
//      checkout holds one only as an identity document's `nationality`, which is optional;
//   2. the gender M or F only (lines 106 to 108), where a traveller's gender also takes `UNSPECIFIED` and `UNDISCLOSED`;
//   3. names of English letters and spaces only (PKF-105), at most 40 letters with the "/" between the last and the first
//      name (B062) and a last name of 2 to 30 letters (B064), where the checkout accepts hyphens and apostrophes and up
//      to 57 characters;
//   4. when a document is needed, its expiry at least six months after the last flight's departure and its nationality
//      (B065), where a stored document counts by its type alone and its expiry is optional and refused only before the
//      last flight.
// They are neither expressed another way nor dropped: they are a stop point carried to OBE-169, the first task that sends
// PreciseBooking, and how they are expressed is the owner's open question, to be answered before OBE-169 starts.
// 2026-12-22 (OBE-221): the checkout refuses them since this task, by the owner's answer (d) of 2026-12-22, "Checkout
// now, contract later (Recommended)": `PKFARE_TRAVELLER_RULES` below states them as the interface's neutral traveller
// rules, which the PKFare priced-offer reader carries (`travellerRules`) and checkout.setTravelers applies with the
// contract's existing field codes; these requirements still do not carry them, and the contract's part ("contract
// later") waits for a later release.
//
// Pure: no I/O, no clock, no injection. It imports the contract's types and the interface's, never a business module
// (X-060's rule 2).
//
// Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it:
// the source of the members (the pages above, cited by page and line, with no facts row before the wave's records), the
// three traveller flags for every traveller and the document whatever `bookingWithoutCard` says, the contact flags
// `false`, no 3-D Secure requirement, the ids built from the counts, the four requirements carried to OBE-169, and the
// file's and the names' wording.
// 2026-12-18: accepted with the owner's go for wave 89.
//
// The traveller rules (OBE-221; the lead's rulings (3) (a), (c) to (f) of the block's note of 2026-12-22; PKF-134 and
// PKF-105 of ota/docs/suppliers/pkfare-facts.md), from the same page and PKFare's booking-error instructions
// (`docs/pkfare/Docs/Development Instructions/Booking errors explanation and suggestions.md`):
//   - the genders `MALE` and `FEMALE` only: the page's `sex`, "M for male, F for female" (lines 106 to 108);
//   - names of English letters and spaces only: P008 refuses "non-English character such as hyphen" and suggests
//     "Include only English letters and space" (the instructions, lines 37 to 50; PKF-105);
//   - a last name of 2 to 30 characters (B064, the error table, line 16) and a whole name of at most 40, the last name,
//     "/" and the first name (B062, line 16: "40 English alphabet including / between last name and first name"),
//     counted in characters, spaces included, the second last name after one space in the last name and the middle
//     name after one space in the first name (ruling (d): the name as OBE-169 sends it);
//   - an identity document with its nationality and its expiry date (B065, line 16; `nationality` required, lines 98
//     to 100 and 135, "still a mandatory field even the ID is not mandatory", lines 1942 to 1944), on every identity
//     document sent, whatever `bookingWithoutCard` says (ruling (f)): a document is the checkout's only carrier of a
//     nationality, and these requirements ask every traveller for one;
//   - valid at least six months after the last flight's departure: `cardExpiredDate`, "at least 6 months later before
//     the departure date of the last flights" (lines 77 to 87), as calendar months from that flight's local departure
//     date (ruling (e)).
// Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change it:
// the name `PKFARE_TRAVELLER_RULES` and these values as the interface's members.
// 2026-12-23: accepted with the owner's go for wave 93.
import type { components } from "@velexis/api-types";
import type { TravellerRules, TravellerType } from "../../interface";

type JsonObject = Record<string, unknown>;

/** The contract's booking requirements of a priced offer (`PricingBookingRequirements`). */
export type PkfareBookingRequirements = components["schemas"]["PricingBookingRequirements"];

/** A traveller of a PKFare priced offer, as the offer reader numbers it. */
export interface PkfareTraveller {
  readonly travelerId: string;
  readonly travelerType: TravellerType;
  /** The adult a held infant travels with; `null` for every other type. */
  readonly associatedAdultId: string | null;
}

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

/** The solution's counts per traveller type, in the offer reader's order (offer-reader.ts `TRAVELLER_TYPES`). */
const COUNTS = Object.freeze([
  { member: "adults", type: "ADULT" },
  { member: "children", type: "CHILD" },
  { member: "infants", type: "HELD_INFANT" },
] as const satisfies ReadonlyArray<{ member: string; type: TravellerType }>);

/**
 * The travellers of a stored PKFare solution in the offer reader's numbering (see the file header), or `undefined` when
 * its counts cannot be read: a count that is not a whole number of at least 0, no adult, or more infants than adults.
 */
export function pkfareTravellersOf(solution: unknown): PkfareTraveller[] | undefined {
  if (!isRecord(solution)) {
    return undefined;
  }
  const counts = COUNTS.map(({ member, type }) => ({ type, travellers: count(solution[member]) }));
  if (counts.some(({ travellers }) => travellers === undefined)) {
    return undefined;
  }
  const of = (type: TravellerType): number => counts.find((entry) => entry.type === type)?.travellers ?? 0;
  if (of("ADULT") === 0 || of("HELD_INFANT") > of("ADULT")) {
    return undefined;
  }
  const travellers: PkfareTraveller[] = [];
  for (const { type, travellers: ofType } of counts) {
    for (let index = 0; index < (ofType ?? 0); index += 1) {
      travellers.push({
        travelerId: String(travellers.length + 1),
        travelerType: type,
        // An infant travels with the adult of its own rank (adults are numbered first, from 1).
        associatedAdultId: type === "HELD_INFANT" ? String(index + 1) : null,
      });
    }
  }
  return travellers;
}

/**
 * PreciseBooking's rules on the travellers beyond these requirements, as the interface's neutral traveller rules (see
 * the file header; OBE-221): the PKFare priced-offer reader carries them, and checkout.setTravelers applies them.
 */
export const PKFARE_TRAVELLER_RULES: TravellerRules = Object.freeze({
  genders: Object.freeze(["MALE", "FEMALE"] as const),
  nameCharacters: Object.freeze({ pattern: /^[A-Za-z ]+$/, inWords: "the letters A to Z and spaces" }),
  lastNameLength: Object.freeze({ min: 2, max: 30 }),
  wholeName: Object.freeze({ separator: "/", maxLength: 40 }),
  identityDocumentMembers: Object.freeze(["nationality", "expiryDate"] as const),
  documentValidityMonths: 6,
});

/**
 * What PreciseBooking needs of the travellers and contacts of a stored PKFare solution, as the contract's booking
 * requirements (see the file header), or `undefined` when the solution's travellers cannot be read.
 */
export function pkfareBookingRequirementsOf(solution: unknown): PkfareBookingRequirements | undefined {
  const travellers = pkfareTravellersOf(solution);
  if (travellers === undefined) {
    return undefined;
  }
  return {
    emailAddressRequired: false,
    mobilePhoneNumberRequired: false,
    travelerRequirements: travellers.map(({ travelerId }) => ({
      travelerId,
      dateOfBirthRequired: true,
      genderRequired: true,
      documentRequired: true,
    })),
  };
}
