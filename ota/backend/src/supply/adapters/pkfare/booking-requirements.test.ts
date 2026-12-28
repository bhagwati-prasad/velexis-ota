// Unit tests of PreciseBooking's traveller requirements in the checkout's neutral form (OBE-163 steps 3 and 6;
// booking-requirements.ts) over the two recorded PrecisePricing answers of X-057's set
// (tools/pkfare-stub/fixtures/precise-pricing/success.json and order-c.json, one adult each, AK892) and over copies of
// their stored solution with other counts, derived here and named as derived (no family was priced: the recorded
// family search has no PrecisePricing answer). They pin the flags per traveller (date of birth, gender and identity
// document), the contact flags (`false`, nothing else), no 3-D Secure requirement, the traveller ids equal to the offer
// reader's, the reply of the priced-offer reader carrying the same, and no PKFare name or member: only the contract's
// members of `PricingBookingRequirements` and `PricingTravelerRequirement`. The recorded files are read, never written.
// 2026-12-22 (OBE-221 step 6): the cases of "PreciseBooking's traveller rules" pin the values of
// `PKFARE_TRAVELLER_RULES` (the genders, the name's characters and lengths, the identity document's members and its
// six months), that the PKFare priced-offer reader carries them, and that every PKFare traveller still requires an
// identity document, the checkout's only carrier of a nationality. Every case before them is unchanged.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../../../config";
import {
  PKFARE_TRAVELLER_RULES,
  pkfareBookingRequirementsOf,
  pkfareTravellersOf,
  type PkfareBookingRequirements,
} from "./booking-requirements";
import { readPkfareOffer } from "./offer-reader";
import { PKFARE_PRICED_OFFER_READER, storedPricingAnswerOf } from "./priced-offer-reader";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures");

type JsonObject = Record<string, unknown>;

/** The contract's members of `PricingBookingRequirements` and of one `PricingTravelerRequirement` (the OTA document). */
const BOOKING_MEMBERS = new Set([
  "emailAddressRequired",
  "mobilePhoneNumberRequired",
  "phoneNumberRequired",
  "phoneCountryCodeRequired",
  "invoiceAddressRequired",
  "mailingAddressRequired",
  "postalCodeRequired",
  "travelerRequirements",
  "threeDomainSecureRequirements",
]);
const TRAVELER_MEMBERS = new Set([
  "travelerId",
  "genderRequired",
  "documentRequired",
  "documentIssuanceCityRequired",
  "dateOfBirthRequired",
  "redressRequiredIfAny",
  "airFranceDiscountRequired",
  "spanishResidentDiscountRequired",
  "residenceRequired",
]);

/** The stored copy of a recorded PrecisePricing answer's solution, through JSON as the `jsonb` column gives it back. */
function storedSolution(scenario: string): JsonObject {
  const file = JSON.parse(readFileSync(join(FIXTURES, "precise-pricing", `${scenario}.json`), "utf8")) as {
    body: { errorCode: string; data: JsonObject };
  };
  expect(file.body.errorCode).toBe("0");
  const stored = storedPricingAnswerOf(file.body.data);
  if (stored === undefined) {
    throw new Error("the recorded answer cannot be copied");
  }
  return (JSON.parse(JSON.stringify(stored)) as { solution: JsonObject }).solution;
}

/**
 * A copy of a recorded stored solution with other counts (derived here, never recorded): the fares and taxes of the
 * types it adds are set, so that the offer reader reads it as a priced offer of those travellers.
 */
function derived(scenario: string, adults: number, children: number, infants: number): JsonObject {
  return {
    ...storedSolution(scenario),
    adults,
    children,
    infants,
    chdFare: 10.35,
    chdTax: 51.62,
    infFare: 1.38,
    infTax: 5.16,
  };
}

/** The travellers the offer reader reads from a stored solution, in its order and numbering. */
function offerTravellers(solution: JsonObject) {
  const offer = readPkfareOffer(solution);
  if (offer === undefined) {
    throw new Error("the solution cannot be read as an offer");
  }
  return offer.travelerPricings.map(({ travelerId, travelerType, associatedAdultId }) => ({
    travelerId,
    travelerType,
    associatedAdultId,
  }));
}

/** No PKFare name or member, and only the contract's members. */
function expectContractMembersOnly(requirements: PkfareBookingRequirements | undefined): void {
  expect(requirements).toBeDefined();
  for (const member of Object.keys(requirements ?? {})) {
    expect(BOOKING_MEMBERS.has(member), member).toBe(true);
  }
  for (const entry of requirements?.travelerRequirements ?? []) {
    for (const member of Object.keys(entry)) {
      expect(TRAVELER_MEMBERS.has(member), member).toBe(true);
    }
  }
  const text = JSON.stringify(requirements);
  for (const word of [
    "pkfare",
    "PKFare",
    "solutionId",
    "solutionKey",
    "bookingWithoutCard",
    "psgType",
    "sex",
  ]) {
    expect(text, word).not.toContain(word);
  }
}

/** Every traveller's date of birth, gender and identity document: the flags of one traveller id. */
const allThree = (travelerId: string) => ({
  travelerId,
  dateOfBirthRequired: true,
  genderRequired: true,
  documentRequired: true,
});

describe("PreciseBooking's requirements of a recorded PrecisePricing answer [OBE-163]", () => {
  it.each(["success", "order-c"])(
    "%s: the one adult's date of birth, gender and identity document; no contact field and no 3-D Secure requirement",
    (scenario) => {
      const solution = storedSolution(scenario);
      const requirements = pkfareBookingRequirementsOf(solution);

      expect(requirements).toEqual({
        emailAddressRequired: false,
        mobilePhoneNumberRequired: false,
        travelerRequirements: [allThree("1")],
      });
      expect(requirements).not.toHaveProperty("threeDomainSecureRequirements");
      expectContractMembersOnly(requirements);
      // The ids are the offer reader's: requirementsOf finds each entry by its traveller's id.
      expect(pkfareTravellersOf(solution)).toEqual(offerTravellers(solution));
      expect(pkfareTravellersOf(solution)).toEqual([
        { travelerId: "1", travelerType: "ADULT", associatedAdultId: null },
      ]);
    },
  );

  it.each(["success", "order-c"])(
    "%s: the priced-offer reader's reply carries them, fresh and as stored beside the snapshot",
    (scenario) => {
      const solution = storedSolution(scenario);
      const expected = pkfareBookingRequirementsOf(solution);

      expect(PKFARE_PRICED_OFFER_READER.readPricingReply({ solution }).bookingRequirements).toEqual(expected);
      expect(
        PKFARE_PRICED_OFFER_READER.readPricingReply({ solution, velexis: { version: 2 } })
          .bookingRequirements,
      ).toEqual(expected);
    },
  );

  it("does not depend on bookingWithoutCard: the document is required whatever PrecisePricing answers (derived)", () => {
    const solution = storedSolution("success");
    // The stored copy keeps no bookingWithoutCard; a solution that carried it, 0 or 1, has the same requirements.
    expect(solution).not.toHaveProperty("bookingWithoutCard");
    for (const bookingWithoutCard of [0, 1]) {
      expect(pkfareBookingRequirementsOf({ ...solution, bookingWithoutCard })).toEqual(
        pkfareBookingRequirementsOf(solution),
      );
    }
  });
});

describe("the travellers of other counts (derived copies) [OBE-163]", () => {
  it.each([
    [2, 1, 1],
    [1, 0, 1],
    [2, 0, 0],
    [1, 2, 0],
    [3, 2, 2],
  ])(
    "%i adults, %i children and %i infants: one entry per traveller, by the offer reader's ids",
    (adults, children, infants) => {
      const solution = derived("success", adults, children, infants);
      const travellers = pkfareTravellersOf(solution);
      const requirements = pkfareBookingRequirementsOf(solution);

      expect(travellers).toEqual(offerTravellers(solution));
      expect(travellers).toHaveLength(adults + children + infants);
      expect(requirements?.travelerRequirements).toEqual(
        (travellers ?? []).map(({ travelerId }) => allThree(travelerId)),
      );
      expectContractMembersOnly(requirements);
    },
  );

  it("numbers the adults, then the children, then the infants from 1, each infant with the adult of its rank", () => {
    expect(pkfareTravellersOf(derived("order-c", 2, 1, 2))).toEqual([
      { travelerId: "1", travelerType: "ADULT", associatedAdultId: null },
      { travelerId: "2", travelerType: "ADULT", associatedAdultId: null },
      { travelerId: "3", travelerType: "CHILD", associatedAdultId: null },
      { travelerId: "4", travelerType: "HELD_INFANT", associatedAdultId: "1" },
      { travelerId: "5", travelerType: "HELD_INFANT", associatedAdultId: "2" },
    ]);
  });
});

describe("a solution whose travellers cannot be read [OBE-163]", () => {
  it("has no travellers and no requirements, as the offer reader reads no offer of it; the reply stays lenient", () => {
    const solution = storedSolution("success");
    for (const unreadable of [
      undefined,
      null,
      "x",
      [],
      {},
      { ...solution, adults: undefined },
      { ...solution, adults: 0 },
      { ...solution, adults: -1 },
      { ...solution, adults: 1.5 },
      { ...solution, adults: "1" },
      { ...solution, children: null },
      { ...solution, infants: undefined },
      { ...solution, adults: 1, infants: 2 },
    ]) {
      expect(pkfareTravellersOf(unreadable)).toBeUndefined();
      expect(pkfareBookingRequirementsOf(unreadable)).toBeUndefined();
      expect(
        PKFARE_PRICED_OFFER_READER.readPricingReply({ solution: unreadable }).bookingRequirements,
      ).toBeUndefined();
    }
    // Each unreadable solution with a body is one the offer reader cannot read either.
    for (const counts of [{ adults: 0 }, { adults: 1, infants: 2 }, { children: null }]) {
      expect(readPkfareOffer({ ...solution, ...counts })).toBeUndefined();
    }
  });
});

describe("PreciseBooking's traveller rules [OBE-221]", () => {
  it("pins the values the checkout refuses travellers by: the genders, the name's characters and lengths, the document's members and its six months", () => {
    expect(PKFARE_TRAVELLER_RULES).toEqual({
      // `sex`: M for male, F for female.
      genders: ["MALE", "FEMALE"],
      // English letters and spaces only (P008, PKF-105).
      nameCharacters: { pattern: /^[A-Za-z ]+$/, inWords: "the letters A to Z and spaces" },
      // B064: a last name of 2 to 30.
      lastNameLength: { min: 2, max: 30 },
      // B062: at most 40, the "/" between the last and the first name included.
      wholeName: { separator: "/", maxLength: 40 },
      // B065: the document's nationality and expiry date.
      identityDocumentMembers: ["nationality", "expiryDate"],
      // `cardExpiredDate`: at least six months after the last flight's departure.
      documentValidityMonths: 6,
    });
    expect(Object.isFrozen(PKFARE_TRAVELLER_RULES)).toBe(true);
    for (const member of [
      "genders",
      "nameCharacters",
      "lastNameLength",
      "wholeName",
      "identityDocumentMembers",
    ] as const) {
      expect(Object.isFrozen(PKFARE_TRAVELLER_RULES[member]), member).toBe(true);
    }
    // The pattern takes a whole name part of English letters and spaces, and nothing else.
    const characters = PKFARE_TRAVELLER_RULES.nameCharacters?.pattern;
    for (const accepted of ["SAMPLE", "Testa", "VAN DER TESTA"]) {
      expect(characters?.test(accepted), accepted).toBe(true);
    }
    for (const refused of ["ANNE-MARIE", "O'NEILL", "JOSÉ", "TESTA1", ""]) {
      expect(characters?.test(refused), refused).toBe(false);
    }
  });

  it("names no PKFare member: only the interface's members, and the contract's gender values and document members", () => {
    expect(Object.keys(PKFARE_TRAVELLER_RULES).sort()).toEqual([
      "documentValidityMonths",
      "genders",
      "identityDocumentMembers",
      "lastNameLength",
      "nameCharacters",
      "wholeName",
    ]);
    const text = JSON.stringify(PKFARE_TRAVELLER_RULES);
    for (const word of [
      "pkfare",
      "PKFare",
      "sex",
      "psgType",
      "cardType",
      "cardNum",
      "cardExpiredDate",
      '"M"',
      '"F"',
    ]) {
      expect(text, word).not.toContain(word);
    }
  });

  it.each(["success", "order-c"])(
    "%s: the priced-offer reader carries the rules, and every traveller still requires an identity document",
    (scenario) => {
      expect(PKFARE_PRICED_OFFER_READER.travellerRules).toBe(PKFARE_TRAVELLER_RULES);
      for (const solution of [storedSolution(scenario), derived(scenario, 3, 2, 2)]) {
        const requirements = pkfareBookingRequirementsOf(solution);
        expect(PKFARE_PRICED_OFFER_READER.readPricingReply({ solution }).bookingRequirements).toEqual(
          requirements,
        );
        expect(requirements?.travelerRequirements.length).toBeGreaterThan(0);
        for (const entry of requirements?.travelerRequirements ?? []) {
          expect(entry.documentRequired, entry.travelerId).toBe(true);
        }
      }
    },
  );
});
