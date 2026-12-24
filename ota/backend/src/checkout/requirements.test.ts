// Unit tests of the checkout requirements and the traveller, contact and remark checks (OBE-036): pure functions, so
// every case is a value in and a value out. Dates are fixed strings here on purpose: the functions take the trip and
// `today` as arguments and never read the clock, so a test date never "passes".
// 2026-12-18 (OBE-163 step 6): the cases of "the requirements of a PKFare priced offer" take the PKFare priced-offer
// reader's answer over the recorded PrecisePricing answers (tools/pkfare-stub/fixtures/precise-pricing/success.json and
// order-c.json, read, never written) and over a copy with other counts derived there, through `bookingRequirementsOf`
// and `requirementsOf`, as checkout.create does; the reader is imported, as unit tests may (eslint.config.mjs, X-060's
// rules). They pin none of PreciseBooking's four requirements that the checkout's shape cannot express (the adapter's
// booking-requirements.ts names them) as accepted or refused. Every case before them is unchanged.
// 2026-12-24 (FIX-W93-STALE-CODE): "They pin none of PreciseBooking's four requirements" held until OBE-221; since then
// the last of those cases pins the four refused (the paragraph below).
// 2026-12-22 (OBE-221 step 6): the checkout refuses those four since OBE-221, by the owner's answer (d) of 2026-12-22.
// The cases of "a source's traveller rules" pin each rule of the traveller checks' `sourceRules` refused with its code
// and path, a traveller within the rules accepted, the same refused travellers accepted without rules, one error per
// path with today's first, and the dates (`addMonths`, `lastDepartureDateOf`); the last case of "the requirements of a
// PKFare priced offer" pins the four refused with the PKFare reader's rules on the recorded priced offer, through the
// look-up checkout.setTravelers uses, and the Amadeus reader setting none. Every case before them is unchanged.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { components } from "@velexis/api-types";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../config";
import { bookingRequirementsOf } from "../shopping/priced-offers.mapper";
import { readPkfareOffer } from "../supply/adapters/pkfare/offer-reader";
import {
  PKFARE_PRICED_OFFER_READER,
  storedPricingAnswerOf,
} from "../supply/adapters/pkfare/priced-offer-reader";
import type { TravellerRules } from "../supply/interface";
import { pricedOfferReaderOf } from "../supply/readers";
import {
  acceptedDocumentTypes,
  addDays,
  addMonths,
  addYears,
  contactErrors,
  dateOfBirthRange,
  lastDepartureDateOf,
  LATEST_UTC_OFFSET_HOURS,
  latestCalendarDate,
  MAX_NAME_LENGTH,
  missingErrorsOf,
  missingFieldsOf,
  offerTravelersOf,
  primaryIndexOf,
  remarkErrors,
  requirementsForPricedOffer,
  requirementsOf,
  travelerErrors,
  tripOf,
  utcDate,
  type CheckoutRequirements,
  type ContactInput,
  type TravelerCheckContext,
  type TravelerData,
  type TravelerInput,
} from "./requirements";

type Schemas = components["schemas"];
type PricedOffer = Schemas["PricedOffer"];
type BookingRequirements = Schemas["PricingBookingRequirements"];

/** A segment endpoint of a priced offer's FlightOffer. */
const endpoint = (iataCode: string, at: string, countryCode: string | null) => ({
  iataCode,
  at,
  countryCode,
});

/**
 * A priced offer with what the requirements read: the itineraries (segment dates and countries), the travellers and
 * the booking requirements. The document's CheckoutExample trip: Paris CDG – New York JFK and back.
 */
function pricedOffer(options: {
  readonly segments?: ReadonlyArray<readonly [ReturnType<typeof endpoint>, ReturnType<typeof endpoint>]>;
  readonly travelers?: ReadonlyArray<{
    travelerId: string;
    travelerType: string;
    associatedAdultId?: string;
  }>;
  readonly bookingRequirements?: BookingRequirements;
  readonly paymentCardRequired?: boolean;
}): Pick<PricedOffer, "offers" | "bookingRequirements" | "paymentCardRequired"> {
  const segments = options.segments ?? [
    [endpoint("CDG", "2026-11-20T10:25:00", "FR"), endpoint("JFK", "2026-11-20T12:45:00", "US")],
    [endpoint("JFK", "2026-11-27T18:30:00", "US"), endpoint("CDG", "2026-11-28T07:55:00", "FR")],
  ];
  const travelers = options.travelers ?? [
    { travelerId: "1", travelerType: "ADULT" },
    { travelerId: "2", travelerType: "CHILD" },
  ];
  return {
    offers: [
      {
        itineraries: segments.map(([departure, arrival], index) => ({
          index,
          segments: [{ id: String(index + 1), departure, arrival }],
        })),
        travelerPricings: travelers.map((traveler) => ({
          ...traveler,
          fareOption: "STANDARD",
          segments: [],
        })),
      },
    ],
    bookingRequirements: options.bookingRequirements ?? {
      emailAddressRequired: true,
      mobilePhoneNumberRequired: true,
      phoneCountryCodeRequired: true,
      travelerRequirements: travelers.map((traveler) => ({
        travelerId: traveler.travelerId,
        genderRequired: true,
        documentRequired: true,
        dateOfBirthRequired: true,
        redressRequiredIfAny: true,
      })),
      threeDomainSecureRequirements: [
        { offerIds: ["off_01JA4CA1Q8T1W4Z7C0F3J6M9P2"], is3dsAuthenticationRequired: true },
      ],
    },
    paymentCardRequired: options.paymentCardRequired ?? false,
  } as unknown as Pick<PricedOffer, "offers" | "bookingRequirements" | "paymentCardRequired">;
}

/** The Madrid – Paris Orly trip of the Amadeus stub: both airports in the Schengen area. */
const SCHENGEN_TRIP = [
  [endpoint("MAD", "2027-01-15T07:15:00", "ES"), endpoint("ORY", "2027-01-15T09:20:00", "FR")],
] as const;

const TODAY = "2026-10-19";

/** The context of the traveller checks for `requirements`, the trip ending on 2026-11-28. */
function context(
  requirements: CheckoutRequirements,
  stored: TravelerCheckContext["stored"] = [],
): TravelerCheckContext {
  return { requirements, trip: { lastDate: "2026-11-28" }, today: TODAY, latestToday: TODAY, stored };
}

/** A complete adult as setTravelers takes it (synthetic data, no real person). */
const adult = (overrides: Partial<TravelerInput> = {}): TravelerInput => ({
  travelerId: "1",
  name: { firstName: "TESTA", lastName: "SAMPLE" },
  dateOfBirth: "1988-04-12",
  gender: "FEMALE",
  documents: [
    {
      documentType: "PASSPORT",
      number: "X1234567",
      expiryDate: "2031-05-14",
      issuanceCountry: "SE",
      nationality: "SE",
      holder: true,
    },
  ],
  ...overrides,
});

const codes = (errors: ReadonlyArray<{ path: string; code: string }>) =>
  errors.map((error) => [error.path, error.code]);

describe("requirementsOf", () => {
  it("derives the document's example requirements for a round trip with an adult and a child [OBE-036 AC1]", () => {
    const requirements = requirementsForPricedOffer(pricedOffer({}));

    expect(requirements.contact).toEqual({
      emailRequired: true,
      mobilePhoneRequired: true,
      phoneRequired: false,
      phoneCountryCodeRequired: true,
      invoiceAddressRequired: false,
      mailingAddressRequired: false,
      postalCodeRequired: false,
      maxContacts: 3,
    });
    expect(requirements.travelers).toEqual([
      {
        travelerId: "1",
        travelerType: "ADULT",
        associatedAdultId: null,
        dateOfBirthMin: null,
        dateOfBirthMax: "2014-11-20",
        requiredFields: ["name", "dateOfBirth", "gender", "documents", "redress"],
        documentTypes: ["PASSPORT"],
      },
      {
        travelerId: "2",
        travelerType: "CHILD",
        associatedAdultId: null,
        dateOfBirthMin: "2014-11-29",
        dateOfBirthMax: "2024-11-20",
        requiredFields: ["name", "dateOfBirth", "gender", "documents", "redress"],
        documentTypes: ["PASSPORT"],
      },
    ]);
    expect(requirements.threeDomainSecureRequired).toBe(true);
    expect(requirements.paymentCardRequired).toBe(false);
    expect(requirements.source).toMatchObject({ emailAddressRequired: true });
  });

  it("requires only the name of an adult without flags, and the date of birth of every other type", () => {
    const requirements = requirementsOf({
      bookingRequirements: {
        emailAddressRequired: false,
        mobilePhoneNumberRequired: false,
        travelerRequirements: [],
      },
      travelers: [
        { travelerId: "1", travelerType: "ADULT", associatedAdultId: null },
        { travelerId: "2", travelerType: "HELD_INFANT", associatedAdultId: "1" },
        { travelerId: "3", travelerType: "SENIOR", associatedAdultId: null },
      ],
      trip: { firstDate: "2026-11-20", lastDate: "2026-11-28", countries: ["FR", "FR"] },
      paymentCardRequired: true,
    });

    expect(requirements.contact.emailRequired).toBe(true);
    expect(requirements.travelers.map((entry) => [entry.travelerId, entry.requiredFields])).toEqual([
      ["1", ["name"]],
      ["2", ["name", "dateOfBirth"]],
      ["3", ["name", "dateOfBirth"]],
    ]);
    expect(requirements.travelers[1]).toMatchObject({
      associatedAdultId: "1",
      dateOfBirthMin: "2024-11-29",
      dateOfBirthMax: "2026-11-20",
    });
    expect(requirements.travelers[2]).toMatchObject({ dateOfBirthMin: null, dateOfBirthMax: "1966-11-20" });
    expect(requirements.threeDomainSecureRequired).toBe(false);
    expect(requirements.paymentCardRequired).toBe(true);
  });

  it("adds the issuance city, residence and discount fields their flags name", () => {
    const requirements = requirementsOf({
      bookingRequirements: {
        emailAddressRequired: true,
        mobilePhoneNumberRequired: false,
        travelerRequirements: [
          {
            travelerId: "1",
            documentIssuanceCityRequired: true,
            residenceRequired: true,
            airFranceDiscountRequired: true,
            spanishResidentDiscountRequired: true,
          },
        ],
      },
      travelers: [{ travelerId: "1", travelerType: "ADULT", associatedAdultId: "9" }],
      trip: { firstDate: "2026-11-20", lastDate: "2026-11-28", countries: ["ES", "ES"] },
      paymentCardRequired: false,
    });

    expect(requirements.travelers[0]).toMatchObject({
      associatedAdultId: null,
      requiredFields: [
        "name",
        "documents",
        "documentIssuanceCity",
        "residence",
        "airFranceDiscount",
        "spanishResidentDiscount",
      ],
    });
  });

  it("accepts identity cards inside one country or the Schengen area only", () => {
    const trip = (countries: (string | null)[]) => ({
      firstDate: "2026-11-20",
      lastDate: "2026-11-28",
      countries,
    });
    expect(acceptedDocumentTypes(trip(["ES", "FR"]))).toEqual(["PASSPORT", "IDENTITY_CARD"]);
    expect(acceptedDocumentTypes(trip(["NO", "CH", "BG", "RO"]))).toEqual(["PASSPORT", "IDENTITY_CARD"]);
    expect(acceptedDocumentTypes(trip(["GB", "GB"]))).toEqual(["PASSPORT", "IDENTITY_CARD"]);
    expect(acceptedDocumentTypes(trip(["FR", "GB"]))).toEqual(["PASSPORT"]);
    expect(acceptedDocumentTypes(trip(["FR", "IE"]))).toEqual(["PASSPORT"]);
    expect(acceptedDocumentTypes(trip(["ES", null]))).toEqual(["PASSPORT"]);
    expect(
      requirementsForPricedOffer(pricedOffer({ segments: SCHENGEN_TRIP })).travelers[0]?.documentTypes,
    ).toEqual(["PASSPORT", "IDENTITY_CARD"]);
  });
});

describe("dates and trips", () => {
  it("moves dates by calendar years and days, the 29th of February to the 28th", () => {
    expect(addYears("2028-02-29", -2)).toBe("2026-02-28");
    expect(addYears("2028-02-29", -12)).toBe("2016-02-29");
    expect(addYears("2026-11-20", -12)).toBe("2014-11-20");
    expect(addDays("2014-11-28", 1)).toBe("2014-11-29");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2024-03-01", -1)).toBe("2024-02-29");
  });

  it("bounds the date of birth of each type over the trip", () => {
    const trip = { firstDate: "2026-11-20", lastDate: "2026-11-28" };
    expect(dateOfBirthRange("ADULT", trip)).toEqual({ min: null, max: "2014-11-20" });
    expect(dateOfBirthRange("STUDENT", trip)).toEqual({ min: null, max: "2014-11-20" });
    expect(dateOfBirthRange("CHILD", trip)).toEqual({ min: "2014-11-29", max: "2024-11-20" });
    expect(dateOfBirthRange("SEATED_INFANT", trip)).toEqual({ min: "2024-11-29", max: "2026-11-20" });
    expect(dateOfBirthRange("SENIOR", trip)).toEqual({ min: null, max: "1966-11-20" });
  });

  it("reads the trip and the travellers of a priced offer", () => {
    const offer = pricedOffer({
      travelers: [
        { travelerId: "1", travelerType: "ADULT" },
        { travelerId: "2", travelerType: "HELD_INFANT", associatedAdultId: "1" },
      ],
    });
    expect(tripOf(offer)).toEqual({
      firstDate: "2026-11-20",
      lastDate: "2026-11-28",
      countries: ["FR", "US", "US", "FR"],
    });
    expect(offerTravelersOf(offer)).toEqual([
      { travelerId: "1", travelerType: "ADULT", associatedAdultId: null },
      { travelerId: "2", travelerType: "HELD_INFANT", associatedAdultId: "1" },
    ]);
  });
});

describe("travelerErrors", () => {
  const requirements = requirementsForPricedOffer(pricedOffer({}));

  it("accepts a valid traveller, and one whose required data is still missing [OBE-036 AC1]", () => {
    expect(travelerErrors([adult()], context(requirements))).toEqual([]);
    expect(travelerErrors([{ travelerId: "2", name: { firstName: "LEO" } }], context(requirements))).toEqual(
      [],
    );
  });

  it("[FIX-W46-OTA AC3] refuses an empty or blank name part that is sent, as setCheckoutTravelers' Partial travellers says", () => {
    // A name part left out is missing (progress.missing); one that is sent must be valid.
    expect(
      codes(
        travelerErrors(
          [
            adult({ name: { firstName: "", lastName: "SAMPLE" } }),
            { travelerId: "2", name: { lastName: "  " } },
          ],
          context(requirements),
        ),
      ),
    ).toEqual([
      ["/travelers/0/name/firstName", "INVALID_CHARACTERS"],
      ["/travelers/1/name/lastName", "INVALID_CHARACTERS"],
    ]);
  });

  it("refuses unknown and repeated traveller ids, and saved travellers (deferred)", () => {
    expect(
      codes(
        travelerErrors(
          [
            adult({ travelerId: "7" }),
            adult(),
            adult(),
            { travelerId: "2", savedTravelerId: "trv_01J9ZQ4Hq9Lm2Xp7Rt5Wz1" },
          ],
          context(requirements),
        ),
      ),
    ).toEqual([
      ["/travelers/0/travelerId", "UNKNOWN_TRAVELER_ID"],
      ["/travelers/2/travelerId", "DUPLICATE_TRAVELER"],
      ["/travelers/3/savedTravelerId", "SAVED_TRAVELER_NOT_FOUND"],
    ]);
  });

  it("refuses names outside the Latin set and names over 57 characters", () => {
    const long = "A".repeat(MAX_NAME_LENGTH - 9);
    expect(
      codes(
        travelerErrors(
          [
            adult({ name: { firstName: "JOSÉ", lastName: "O'NEIL-SMITH", middleName: "1X" } }),
            { travelerId: "2", name: { firstName: long, lastName: "TENLETTERS" } },
          ],
          context(requirements),
        ),
      ),
    ).toEqual([
      ["/travelers/0/name/firstName", "INVALID_CHARACTERS"],
      ["/travelers/0/name/middleName", "INVALID_CHARACTERS"],
      ["/travelers/1/name", "NAME_TOO_LONG"],
    ]);
  });

  it("checks the date of birth against the traveller type and a held infant against its adult", () => {
    expect(codes(travelerErrors([adult({ dateOfBirth: "2015-01-01" })], context(requirements)))).toEqual([
      ["/travelers/0/dateOfBirth", "AGE_MISMATCH_TRAVELER_TYPE"],
    ]);
    // A child must still be under 12 on the last flight's day (2026-11-28) and 2 or older on the first (2026-11-20).
    expect(
      codes(travelerErrors([{ travelerId: "2", dateOfBirth: "2014-11-28" }], context(requirements))),
    ).toEqual([["/travelers/0/dateOfBirth", "AGE_MISMATCH_TRAVELER_TYPE"]]);
    expect(travelerErrors([{ travelerId: "2", dateOfBirth: "2014-11-29" }], context(requirements))).toEqual(
      [],
    );
    expect(travelerErrors([{ travelerId: "2", dateOfBirth: "2024-11-20" }], context(requirements))).toEqual(
      [],
    );
    expect(
      codes(travelerErrors([{ travelerId: "2", dateOfBirth: "2024-11-21" }], context(requirements))),
    ).toEqual([["/travelers/0/dateOfBirth", "AGE_MISMATCH_TRAVELER_TYPE"]]);

    const withInfant = requirementsForPricedOffer(
      pricedOffer({
        travelers: [
          { travelerId: "1", travelerType: "ADULT" },
          { travelerId: "2", travelerType: "HELD_INFANT", associatedAdultId: "1" },
        ],
      }),
    );
    expect(
      travelerErrors([adult(), { travelerId: "2", dateOfBirth: "2025-06-01" }], context(withInfant)),
    ).toEqual([]);
    // The ranges keep a valid adult older than a valid infant; the check also covers what is stored, whatever it is.
    const stored = [{ travelerId: "1", firstName: "TESTA", lastName: "SAMPLE", dateOfBirth: "2025-07-01" }];
    expect(
      codes(travelerErrors([{ travelerId: "2", dateOfBirth: "2025-06-01" }], context(withInfant, stored))),
    ).toEqual([["/travelers/0/dateOfBirth", "INFANT_OLDER_THAN_ADULT"]]);
    const storedInfant = [{ travelerId: "2", firstName: null, lastName: null, dateOfBirth: "2014-11-20" }];
    expect(
      codes(travelerErrors([adult({ dateOfBirth: "2014-11-20" })], context(withInfant, storedInfant))),
    ).toEqual([["/travelers/0/dateOfBirth", "INFANT_OLDER_THAN_ADULT"]]);
  });

  it("refuses a date of birth after today, even inside an infant's range up to the first flight", () => {
    const withInfant = requirementsForPricedOffer(
      pricedOffer({
        travelers: [
          { travelerId: "1", travelerType: "ADULT" },
          { travelerId: "2", travelerType: "HELD_INFANT", associatedAdultId: "1" },
        ],
      }),
    );
    // The infant's range ends on the first flight's day (2026-11-20); today is 2026-10-19.
    expect(withInfant.travelers[1]?.dateOfBirthMax).toBe("2026-11-20");
    expect(
      codes(travelerErrors([{ travelerId: "2", dateOfBirth: "2026-10-20" }], context(withInfant))),
    ).toEqual([["/travelers/0/dateOfBirth", "AGE_MISMATCH_TRAVELER_TYPE"]]);
    expect(travelerErrors([{ travelerId: "2", dateOfBirth: TODAY }], context(withInfant))).toEqual([]);
  });

  it("[FIX-W70-API AC1] takes the latest calendar date on Earth (UTC+14) as the last date that is not in the future", () => {
    // Midnight in UTC+14 is 10:00 UTC the day before: from then until midnight UTC, the latest date is the next one.
    expect(latestCalendarDate(new Date("2026-11-23T00:00:00.000Z"))).toBe("2026-11-23");
    expect(latestCalendarDate(new Date("2026-11-23T09:59:59.999Z"))).toBe("2026-11-23");
    expect(latestCalendarDate(new Date("2026-11-23T10:00:00.000Z"))).toBe("2026-11-24");
    expect(latestCalendarDate(new Date("2026-11-23T23:59:59.999Z"))).toBe("2026-11-24");
    // Across a month and a year.
    expect(latestCalendarDate(new Date("2026-12-31T12:00:00.000Z"))).toBe("2027-01-01");
    expect(LATEST_UTC_OFFSET_HOURS).toBe(14);
  });

  it("[FIX-W70-API AC1] accepts a date of birth and an issue date that are today in UTC+14 and refuses the day after; expiry stays on the UTC date", () => {
    // 2026-10-19 at 15:00 UTC: already 2026-10-20 in UTC+14 (and in Tokyo, Sydney or Auckland), still 2026-10-19 in UTC.
    const now = new Date("2026-10-19T15:00:00.000Z");
    const late = {
      ...context(
        requirementsForPricedOffer(
          pricedOffer({
            travelers: [
              { travelerId: "1", travelerType: "ADULT" },
              { travelerId: "2", travelerType: "HELD_INFANT", associatedAdultId: "1" },
            ],
          }),
        ),
      ),
      today: utcDate(now),
      latestToday: latestCalendarDate(now),
    };
    expect([late.today, late.latestToday]).toEqual(["2026-10-19", "2026-10-20"]);
    const passport = adult().documents?.[0];
    if (passport === undefined) {
      throw new Error("the adult has a document");
    }

    // Today somewhere on Earth: accepted (an infant born today, a passport issued today).
    expect(
      travelerErrors(
        [
          adult({ documents: [{ ...passport, issuanceDate: "2026-10-20" }] }),
          { travelerId: "2", dateOfBirth: "2026-10-20" },
        ],
        late,
      ),
    ).toEqual([]);
    // The day after: tomorrow everywhere, so in the future.
    expect(
      travelerErrors(
        [
          adult({ documents: [{ ...passport, issuanceDate: "2026-10-21" }] }),
          { travelerId: "2", dateOfBirth: "2026-10-21" },
        ],
        late,
      ).map((error) => [error.path, error.code, error.message]),
    ).toEqual([
      ["/travelers/0/documents/0/issuanceDate", "INVALID_FORMAT", "The issue date cannot be in the future."],
      [
        "/travelers/1/dateOfBirth",
        "AGE_MISMATCH_TRAVELER_TYPE",
        "The date of birth cannot be in the future.",
      ],
    ]);
    // A document that expired yesterday in UTC is still expired, whatever the date in UTC+14 (KI-025 leaves expiry
    // checks as they were).
    expect(
      codes(travelerErrors([adult({ documents: [{ ...passport, expiryDate: "2026-10-18" }] })], late)),
    ).toEqual([["/travelers/0/documents/0/expiryDate", "DOCUMENT_EXPIRED"]]);
  });

  it("refuses expired documents, documents that expire before the last flight and identity cards abroad [OBE-036 AC1]", () => {
    const document = adult().documents?.[0];
    if (document === undefined) {
      throw new Error("the adult has a document");
    }
    expect(
      codes(
        travelerErrors(
          [
            adult({
              documents: [
                { ...document, expiryDate: "2026-10-18" },
                { ...document, expiryDate: "2026-11-27" },
                { ...document, documentType: "IDENTITY_CARD", expiryDate: "2026-11-28" },
                { ...document, documentType: "VISA", issuanceDate: "2026-10-20", issuanceCountry: "us" },
              ],
            }),
          ],
          context(requirements),
        ),
      ),
    ).toEqual([
      ["/travelers/0/documents/0/expiryDate", "DOCUMENT_EXPIRED"],
      ["/travelers/0/documents/1/expiryDate", "DOCUMENT_EXPIRES_BEFORE_RETURN"],
      ["/travelers/0/documents/2/documentType", "DOCUMENT_TYPE_NOT_ACCEPTED"],
      ["/travelers/0/documents/3/issuanceDate", "INVALID_FORMAT"],
      ["/travelers/0/documents/3/issuanceCountry", "INVALID_FORMAT"],
    ]);
  });

  it("refuses masked or malformed discount numbers and incomplete resident entries", () => {
    expect(
      codes(
        travelerErrors(
          [
            adult({
              discountEligibility: [
                { subType: "SPANISH_RESIDENT", cityName: "PALMA", cardNumber: "•••••678Z" },
                { subType: "SPANISH_RESIDENT" },
                { cardNumber: "12345678Z" },
              ],
            }),
          ],
          context(requirements),
        ),
      ),
    ).toEqual([
      ["/travelers/0/discountEligibility/0/cardNumber", "INVALID_FORMAT"],
      ["/travelers/0/discountEligibility/1/cityName", "DISCOUNT_DATA_REQUIRED"],
      ["/travelers/0/discountEligibility/1/cardNumber", "DISCOUNT_DATA_REQUIRED"],
      ["/travelers/0/discountEligibility/2/subType", "DISCOUNT_DATA_REQUIRED"],
    ]);
  });

  it("checks phones, e-mails, loyalty programmes and the emergency contact", () => {
    expect(
      codes(
        travelerErrors(
          [
            adult({
              contact: {
                emailAddress: "not-an-address",
                phones: [{ deviceType: "MOBILE", countryCallingCode: "+34x", number: "61 234" }],
              },
              loyaltyPrograms: [{ programOwner: "AFX", id: "2084471234" }],
              emergencyContact: { addresseeName: "JUAN P3REZ", countryCode: "es", number: "6111-11111" },
            }),
          ],
          context(requirements),
        ),
      ),
    ).toEqual([
      ["/travelers/0/contact/emailAddress", "EMAIL_INVALID"],
      ["/travelers/0/contact/phones/0/number", "PHONE_INVALID"],
      ["/travelers/0/contact/phones/0/countryCallingCode", "PHONE_INVALID"],
      ["/travelers/0/loyaltyPrograms/0/programOwner", "INVALID_FORMAT"],
      ["/travelers/0/emergencyContact/addresseeName", "INVALID_CHARACTERS"],
      ["/travelers/0/emergencyContact/countryCode", "INVALID_FORMAT"],
      ["/travelers/0/emergencyContact/number", "PHONE_INVALID"],
    ]);
  });

  it("refuses two travellers with the same name and date of birth, stored or sent", () => {
    const adults = requirementsForPricedOffer(
      pricedOffer({
        travelers: [
          { travelerId: "1", travelerType: "ADULT" },
          { travelerId: "2", travelerType: "ADULT" },
        ],
      }),
    );
    const twin = adult({ travelerId: "2", name: { firstName: "testa", lastName: "Sample" } });
    expect(codes(travelerErrors([adult(), twin], context(adults)))).toEqual([
      ["/travelers/0/name", "DUPLICATE_TRAVELER"],
      ["/travelers/1/name", "DUPLICATE_TRAVELER"],
    ]);
    const stored = [{ travelerId: "2", firstName: "TESTA", lastName: "SAMPLE", dateOfBirth: "1988-04-12" }];
    expect(codes(travelerErrors([adult()], context(adults, stored)))).toEqual([
      ["/travelers/0/name", "DUPLICATE_TRAVELER"],
    ]);
    // The request replaces the stored data of the traveller it lists.
    expect(travelerErrors([adult(), { travelerId: "2" }], context(adults, stored))).toEqual([]);
  });

  it("never puts a submitted value into a message", () => {
    const errors = travelerErrors(
      [
        adult({
          name: { firstName: "ZOË", lastName: "QUIXOTE-ÑANDÚ" },
          documents: [
            { documentType: "PASSPORT", number: "SECRET99", expiryDate: "2020-01-01", issuanceCountry: "SE" },
          ],
          discountEligibility: [{ subType: "SPANISH_RESIDENT", cityName: "PALMA", cardNumber: "•••••678Z" }],
        }),
      ],
      context(requirements),
    );
    expect(errors.length).toBeGreaterThan(0);
    for (const value of ["ZOË", "QUIXOTE", "SECRET99", "2020-01-01", "678Z", "PALMA"]) {
      expect(JSON.stringify(errors)).not.toContain(value);
    }
  });
});

describe("missing fields", () => {
  const requirements = requirementsForPricedOffer(
    pricedOffer({
      bookingRequirements: {
        emailAddressRequired: true,
        mobilePhoneNumberRequired: false,
        travelerRequirements: [
          {
            travelerId: "1",
            genderRequired: true,
            documentRequired: true,
            documentIssuanceCityRequired: true,
            residenceRequired: true,
            spanishResidentDiscountRequired: true,
            redressRequiredIfAny: true,
          },
        ],
      },
      travelers: [{ travelerId: "1", travelerType: "ADULT" }],
    }),
  );
  const requirement = requirements.travelers[0];
  if (requirement === undefined) {
    throw new Error("one traveller");
  }
  const empty: TravelerData = {
    name: null,
    dateOfBirth: null,
    gender: null,
    contact: null,
    documents: [],
    discountEligibility: [],
  };

  it("lists what an empty traveller lacks, with paths into the checkout [OBE-036 AC1]", () => {
    expect(missingFieldsOf(empty, requirement)).toEqual([
      "name",
      "gender",
      "documents",
      "documentIssuanceCity",
      "residence",
      "spanishResidentDiscount",
    ]);
    expect(codes(missingErrorsOf(2, empty, requirement))).toEqual([
      ["/travelers/2/name", "REQUIRED"],
      ["/travelers/2/gender", "REQUIRED"],
      ["/travelers/2/documents", "REQUIRED"],
      ["/travelers/2/documents", "REQUIRED"],
      ["/travelers/2/contact/address", "REQUIRED"],
      ["/travelers/2/discountEligibility", "DISCOUNT_DATA_REQUIRED"],
    ]);
  });

  it("is complete once every required field is there (a VISA is no identity document)", () => {
    const complete: TravelerData = {
      name: { firstName: "TESTA", lastName: "SAMPLE" },
      dateOfBirth: null,
      gender: "FEMALE",
      contact: { address: { countryCode: "ES" } },
      documents: [{ documentType: "VISA" }, { documentType: "PASSPORT", issuanceLocation: "MADRID" }],
      discountEligibility: [
        { subType: "SPANISH_RESIDENT", cityName: "PALMA", certificateNumber: "12345678Z" },
      ],
    };
    expect(missingFieldsOf(complete, requirement)).toEqual([]);
    expect(
      codes(
        missingErrorsOf(
          0,
          { ...complete, documents: [{ documentType: "VISA" }, { documentType: "PASSPORT" }] },
          requirement,
        ),
      ),
    ).toEqual([["/travelers/0/documents/1/issuanceLocation", "REQUIRED"]]);
  });
});

describe("contactErrors", () => {
  const requirement = requirementsForPricedOffer(pricedOffer({})).contact;
  const primary: ContactInput = {
    purpose: "STANDARD",
    isPrimary: true,
    addresseeName: { firstName: "TESTA", lastName: "SAMPLE" },
    emailAddress: "testa.sample@example.com",
    phones: [{ deviceType: "MOBILE", countryCallingCode: "46", number: "701234567" }],
  };

  it("accepts one primary contact with an e-mail and a mobile phone [OBE-036 AC1]", () => {
    expect(contactErrors([primary], requirement)).toEqual([]);
    expect(
      primaryIndexOf([{ purpose: "STANDARD", emailAddress: "a@example.com" }, { purpose: "INVOICE" }]),
    ).toBe(0);
  });

  it("asks for a primary contact when there is none, or several", () => {
    expect(codes(contactErrors([], requirement))).toEqual([["/contacts", "PRIMARY_CONTACT_REQUIRED"]]);
    expect(codes(contactErrors([primary, primary], requirement))).toEqual([
      ["/contacts", "PRIMARY_CONTACT_REQUIRED"],
    ]);
    expect(
      codes(
        contactErrors([{ purpose: "INVOICE", isPrimary: true, emailAddress: "a@example.com" }], requirement),
      ),
    ).toEqual([
      ["/contacts/0/purpose", "PRIMARY_CONTACT_REQUIRED"],
      ["/contacts/0/phones", "MOBILE_PHONE_REQUIRED"],
    ]);
  });

  it("checks the e-mail, the mobile phone, calling codes, postal codes and the invoice address", () => {
    const strict = {
      ...requirement,
      invoiceAddressRequired: true,
      postalCodeRequired: true,
      mailingAddressRequired: true,
    };
    expect(
      codes(
        contactErrors(
          [
            {
              purpose: "STANDARD",
              isPrimary: true,
              phones: [{ deviceType: "LANDLINE", number: "701234567" }],
              address: { lines: ["Main street 1"], countryCode: "SE" },
            },
          ],
          strict,
        ),
      ),
    ).toEqual([
      ["/contacts/0/phones/0/countryCallingCode", "COUNTRY_CALLING_CODE_REQUIRED"],
      ["/contacts/0/address/postalCode", "POSTAL_CODE_REQUIRED"],
      ["/contacts/0/emailAddress", "PRIMARY_CONTACT_REQUIRED"],
      ["/contacts/0/phones", "MOBILE_PHONE_REQUIRED"],
      ["/contacts", "INVOICE_ADDRESS_REQUIRED"],
    ]);
    expect(
      contactErrors(
        [
          { ...primary, address: { countryCode: "SE", postalCode: "11134" } },
          { purpose: "INVOICE", companyName: "TEST AB", address: { countryCode: "SE", postalCode: "11134" } },
        ],
        strict,
      ),
    ).toEqual([]);
  });

  it("[FIX-W30-OTA AC1] accepts the US's calling code 1, with or without +, and refuses four digits", () => {
    const withCode = (countryCallingCode: string): ContactInput => ({
      ...primary,
      phones: [{ deviceType: "MOBILE", countryCallingCode, number: "2025550143" }],
    });
    for (const code of ["1", "+1", "44", "+353"]) {
      expect([code, contactErrors([withCode(code)], requirement)]).toEqual([code, []]);
    }
    for (const code of ["1234", "+1234"]) {
      expect(codes(contactErrors([withCode(code)], requirement))).toEqual([
        ["/contacts/0/phones/0/countryCallingCode", "PHONE_INVALID"],
      ]);
    }
  });
});

describe("remarkErrors", () => {
  it("refuses traveller ids that are not in the checkout", () => {
    const ids = new Set(["1", "2"]);
    expect(
      remarkErrors(
        [{ text: "Window seat please", travelerIds: ["1", "2"] }, { text: "Vegetarian meal" }],
        ids,
      ),
    ).toEqual([]);
    expect(codes(remarkErrors([{ text: "Window seat please", travelerIds: ["2", "3"] }], ids))).toEqual([
      ["/remarks/0/travelerIds/1", "enum"],
    ]);
  });
});

describe("the requirements of a PKFare priced offer [OBE-163]", () => {
  const FIXTURES = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures");

  /** The stored copy of a recorded PrecisePricing answer, through JSON as the `jsonb` column gives it back. */
  function storedCopy(scenario: string): { solution: Record<string, unknown> } {
    const file = JSON.parse(readFileSync(join(FIXTURES, "precise-pricing", `${scenario}.json`), "utf8")) as {
      body: { data: unknown };
    };
    return JSON.parse(JSON.stringify(storedPricingAnswerOf(file.body.data))) as {
      solution: Record<string, unknown>;
    };
  }

  /**
   * The priced offer checkout.create reads from a stored PKFare copy: its booking requirements from the PKFare
   * priced-offer reader through `bookingRequirementsOf`, its travellers and flights from the PKFare offer reader. The
   * countries are the airports' (Kuala Lumpur, Malaysia; Bangkok Don Mueang, Thailand), which the OTA adds from its
   * reference data.
   */
  function pkfarePricedOffer(stored: { solution: Record<string, unknown> }) {
    const reply = PKFARE_PRICED_OFFER_READER.readPricingReply({ ...stored, velexis: { version: 2 } });
    const offer = readPkfareOffer(reply.flightOffers[0]);
    if (offer === undefined) {
      throw new Error("the stored copy cannot be read as an offer");
    }
    const country: Readonly<Record<string, string>> = { KUL: "MY", DMK: "TH" };
    return pricedOffer({
      segments: offer.itineraries.flatMap((itinerary) =>
        itinerary.segments.map(
          (segment) =>
            [
              endpoint(
                segment.departure.iataCode,
                segment.departure.at,
                country[segment.departure.iataCode] ?? null,
              ),
              endpoint(
                segment.arrival.iataCode,
                segment.arrival.at,
                country[segment.arrival.iataCode] ?? null,
              ),
            ] as const,
        ),
      ),
      travelers: offer.travelerPricings.map((pricing) => ({
        travelerId: pricing.travelerId,
        travelerType: pricing.travelerType,
        ...(pricing.associatedAdultId === null ? {} : { associatedAdultId: pricing.associatedAdultId }),
      })),
      bookingRequirements: bookingRequirementsOf(reply.bookingRequirements, () => undefined),
    });
  }

  const ALL_FOUR = ["name", "dateOfBirth", "gender", "documents"];

  it.each(["success", "order-c"])(
    "%s: the adult's name, date of birth, gender and passport; the primary e-mail and no other contact field; no PKFare name or member",
    (scenario) => {
      const requirements = requirementsForPricedOffer(pkfarePricedOffer(storedCopy(scenario)));

      expect(requirements.contact).toEqual({
        emailRequired: true,
        mobilePhoneRequired: false,
        phoneRequired: false,
        phoneCountryCodeRequired: false,
        invoiceAddressRequired: false,
        mailingAddressRequired: false,
        postalCodeRequired: false,
        maxContacts: 3,
      });
      expect(requirements.travelers).toEqual([
        {
          travelerId: "1",
          travelerType: "ADULT",
          associatedAdultId: null,
          dateOfBirthMin: null,
          dateOfBirthMax: "2015-02-16",
          requiredFields: ALL_FOUR,
          documentTypes: ["PASSPORT"],
        },
      ]);
      expect(requirements.threeDomainSecureRequired).toBe(false);
      expect(requirements.paymentCardRequired).toBe(false);
      expect(requirements.source).toEqual({
        emailAddressRequired: false,
        mobilePhoneNumberRequired: false,
        travelerRequirements: [
          { travelerId: "1", genderRequired: true, documentRequired: true, dateOfBirthRequired: true },
        ],
      });
      const text = JSON.stringify(requirements);
      for (const word of ["pkfare", "PKFare", "solutionId", "solutionKey", "bookingWithoutCard", "psgType"]) {
        expect(text, word).not.toContain(word);
      }
    },
  );

  it("asks every traveller of a family (derived: two adults, a child and an infant) for the same fields, by the offer's ids", () => {
    const { solution } = storedCopy("success");
    const requirements = requirementsForPricedOffer(
      pkfarePricedOffer({
        solution: {
          ...solution,
          adults: 2,
          children: 1,
          infants: 1,
          chdFare: 10.35,
          chdTax: 51.62,
          infFare: 1.38,
          infTax: 5.16,
        },
      }),
    );

    expect(
      requirements.travelers.map((traveler) => [
        traveler.travelerId,
        traveler.travelerType,
        traveler.associatedAdultId,
        traveler.requiredFields,
        traveler.documentTypes,
      ]),
    ).toEqual([
      ["1", "ADULT", null, ALL_FOUR, ["PASSPORT"]],
      ["2", "ADULT", null, ALL_FOUR, ["PASSPORT"]],
      ["3", "CHILD", null, ALL_FOUR, ["PASSPORT"]],
      ["4", "HELD_INFANT", "1", ALL_FOUR, ["PASSPORT"]],
    ]);
    expect(requirements.source?.travelerRequirements.map((entry) => entry.travelerId)).toEqual([
      "1",
      "2",
      "3",
      "4",
    ]);
  });

  it("reports a traveller without the gender and the document in progress.missing, as for any source, and refuses an identity card abroad", () => {
    const requirements = requirementsForPricedOffer(pkfarePricedOffer(storedCopy("success")));
    const requirement = requirements.travelers[0];
    if (requirement === undefined) {
      throw new Error("one traveller");
    }
    const namesAndBirth: TravelerData = {
      name: { firstName: "TESTA", lastName: "SAMPLE" },
      dateOfBirth: "1988-04-12",
      gender: null,
      contact: null,
      documents: [],
      discountEligibility: [],
    };

    expect(missingFieldsOf(namesAndBirth, requirement)).toEqual(["gender", "documents"]);
    expect(codes(missingErrorsOf(0, namesAndBirth, requirement))).toEqual([
      ["/travelers/0/gender", "REQUIRED"],
      ["/travelers/0/documents", "REQUIRED"],
    ]);
    // An identity card is no document for this trip from Malaysia to Thailand: refused when it is sent.
    const checks: TravelerCheckContext = {
      requirements,
      trip: { lastDate: "2027-02-16" },
      today: TODAY,
      latestToday: TODAY,
      stored: [],
    };
    const identityCard = {
      documentType: "IDENTITY_CARD",
      number: "X1234567",
      expiryDate: "2031-05-14",
      issuanceCountry: "SE",
      nationality: "SE",
      holder: true,
    } as const;
    expect(codes(travelerErrors([adult({ documents: [identityCard] })], checks))).toEqual([
      ["/travelers/0/documents/0/documentType", "DOCUMENT_TYPE_NOT_ACCEPTED"],
    ]);
  });

  it("[OBE-221 AC1] refuses the four with the PKFare reader's rules, read as checkout.setTravelers reads them, and accepts a traveller within them; the Amadeus reader sets none", () => {
    const offer = pkfarePricedOffer(storedCopy("success"));
    const requirements = requirementsForPricedOffer(offer);
    // checkout.setTravelers reads the rules through the look-up by the priced offer's row's supplier.
    const rules = pricedOfferReaderOf("pkfare").travellerRules;
    expect(rules).toBe(PKFARE_PRICED_OFFER_READER.travellerRules);
    expect(pricedOfferReaderOf("amadeus").travellerRules).toBeUndefined();
    if (rules === undefined) {
      throw new Error("the PKFare reader carries rules");
    }
    // Kuala Lumpur to Bangkok Don Mueang on 2027-02-16 (AK892): six months on is 2027-08-16.
    expect(lastDepartureDateOf(offer)).toBe("2027-02-16");
    const checks: TravelerCheckContext = {
      requirements,
      trip: { lastDate: tripOf(offer).lastDate },
      today: TODAY,
      latestToday: TODAY,
      stored: [],
      sourceRules: { rules, lastDepartureDate: lastDepartureDateOf(offer) },
    };
    const passport = adult().documents?.[0];
    if (passport === undefined) {
      throw new Error("the adult has a passport");
    }
    const { nationality: _nationality, ...withoutNationality } = passport;
    const { expiryDate: _expiryDate, ...withoutExpiry } = passport;
    // The ten travellers today's checks accept on this priced offer (the prep's trial of 2026-12-22).
    const refused: ReadonlyArray<readonly [TravelerInput, string, string]> = [
      [adult({ gender: "UNDISCLOSED" }), "/travelers/0/gender", "INVALID_FORMAT"],
      [adult({ gender: "UNSPECIFIED" }), "/travelers/0/gender", "INVALID_FORMAT"],
      [
        adult({ name: { firstName: "ANNE-MARIE", lastName: "SAMPLE" } }),
        "/travelers/0/name/firstName",
        "INVALID_CHARACTERS",
      ],
      [
        adult({ name: { firstName: "TESTA", lastName: "O'NEILL" } }),
        "/travelers/0/name/lastName",
        "INVALID_CHARACTERS",
      ],
      [
        adult({ name: { firstName: "TESTA", lastName: "Q" } }),
        "/travelers/0/name/lastName",
        "INVALID_FORMAT",
      ],
      [
        adult({ name: { firstName: "TESTA", lastName: "Q".repeat(31) } }),
        "/travelers/0/name/lastName",
        "NAME_TOO_LONG",
      ],
      [
        adult({ name: { firstName: "T".repeat(39), lastName: "SAMPLE" } }),
        "/travelers/0/name",
        "NAME_TOO_LONG",
      ],
      [
        adult({ name: { firstName: "T".repeat(27), lastName: "S".repeat(30) } }),
        "/travelers/0/name",
        "NAME_TOO_LONG",
      ],
      [adult({ documents: [withoutNationality] }), "/travelers/0/documents/0/nationality", "REQUIRED"],
      [adult({ documents: [withoutExpiry] }), "/travelers/0/documents/0/expiryDate", "REQUIRED"],
      [
        adult({ documents: [{ ...passport, expiryDate: "2027-03-16" }] }),
        "/travelers/0/documents/0/expiryDate",
        "DOCUMENT_EXPIRES_BEFORE_RETURN",
      ],
      [
        adult({ documents: [{ ...passport, expiryDate: "2027-08-15" }] }),
        "/travelers/0/documents/0/expiryDate",
        "DOCUMENT_EXPIRES_BEFORE_RETURN",
      ],
    ];
    const { sourceRules: _sourceRules, ...withoutRules } = checks;
    for (const [traveler, path, code] of refused) {
      expect(codes(travelerErrors([traveler], withoutRules))).toEqual([]);
      const errors = travelerErrors([traveler], checks);
      expect(codes(errors), path).toEqual([[path, code]]);
      const text = JSON.stringify(errors);
      for (const word of ["pkfare", "PKFare", "PreciseBooking", "B062", "B064", "B065", "P008", "sex"]) {
        expect(text, word).not.toContain(word);
      }
    }
    // Within the rules: the bounds pass, and a complete traveller has a nationality and a document valid six months on.
    expect(
      travelerErrors(
        [
          adult({
            gender: "MALE",
            // "QX DER SAMPLE/TTTTTTTTTTTTTTTTTTTTTT VAN": 40 characters.
            name: {
              firstName: "T".repeat(22),
              middleName: "VAN",
              lastName: "QX",
              secondLastName: "DER SAMPLE",
            },
            documents: [{ ...passport, expiryDate: "2027-08-16" }],
          }),
        ],
        checks,
      ),
    ).toEqual([]);
    expect(
      travelerErrors([adult({ name: { firstName: "T".repeat(9), lastName: "S".repeat(30) } })], checks),
    ).toEqual([]);
    // A traveller sent with names and a date of birth only is still accepted (progress.missing reports the rest).
    expect(
      travelerErrors(
        [{ travelerId: "1", name: { firstName: "TESTA", lastName: "SAMPLE" }, dateOfBirth: "1988-04-12" }],
        checks,
      ),
    ).toEqual([]);
  });
});

describe("a source's traveller rules [OBE-221]", () => {
  /** A source's rules, named by no source: the values the PKFare adapter sets, as any source could set them. */
  const RULES: TravellerRules = {
    genders: ["MALE", "FEMALE"],
    nameCharacters: { pattern: /^[A-Za-z ]+$/, inWords: "the letters A to Z and spaces" },
    lastNameLength: { min: 2, max: 30 },
    wholeName: { separator: "/", maxLength: 40 },
    identityDocumentMembers: ["nationality", "expiryDate"],
    documentValidityMonths: 6,
  };
  // The document's example round trip: CDG 2026-11-20, back from JFK on 2026-11-27, arriving 2026-11-28.
  const offer = pricedOffer({});
  const requirements = requirementsForPricedOffer(offer);
  /** The context of `context` with the rules: six months after 2026-11-27 is 2027-05-27. */
  const withRules = (rules: TravellerRules = RULES): TravelerCheckContext => ({
    ...context(requirements),
    sourceRules: { rules, lastDepartureDate: lastDepartureDateOf(offer) },
  });
  const passport = adult().documents?.[0];
  if (passport === undefined) {
    throw new Error("the adult has a passport");
  }
  const { nationality: _nationality, ...withoutNationality } = passport;
  const { expiryDate: _expiryDate, ...withoutExpiry } = passport;

  /** Each refused traveller (synthetic data), its path and its code; today's checks accept every one of them. */
  const REFUSED: ReadonlyArray<readonly [string, TravelerInput, string, string]> = [
    ["the gender UNSPECIFIED", adult({ gender: "UNSPECIFIED" }), "/travelers/0/gender", "INVALID_FORMAT"],
    ["the gender UNDISCLOSED", adult({ gender: "UNDISCLOSED" }), "/travelers/0/gender", "INVALID_FORMAT"],
    [
      "a hyphen in the first name",
      adult({ name: { firstName: "ANNE-MARIE", lastName: "SAMPLE" } }),
      "/travelers/0/name/firstName",
      "INVALID_CHARACTERS",
    ],
    [
      "an apostrophe in the last name",
      adult({ name: { firstName: "TESTA", lastName: "O'NEILL" } }),
      "/travelers/0/name/lastName",
      "INVALID_CHARACTERS",
    ],
    [
      "a hyphen in the middle name",
      adult({ name: { firstName: "TESTA", middleName: "LOU-ANN", lastName: "SAMPLE" } }),
      "/travelers/0/name/middleName",
      "INVALID_CHARACTERS",
    ],
    [
      "an apostrophe in the second last name",
      adult({ name: { firstName: "TESTA", lastName: "SAMPLE", secondLastName: "D'ORS" } }),
      "/travelers/0/name/secondLastName",
      "INVALID_CHARACTERS",
    ],
    [
      "a last name of one character",
      adult({ name: { firstName: "TESTA", lastName: "Q" } }),
      "/travelers/0/name/lastName",
      "INVALID_FORMAT",
    ],
    [
      "a last name of 31 characters",
      adult({ name: { firstName: "TESTA", lastName: "Q".repeat(31) } }),
      "/travelers/0/name/lastName",
      "NAME_TOO_LONG",
    ],
    [
      "a last name of 31 characters with its second last name after one space",
      adult({ name: { firstName: "TESTA", lastName: "Q".repeat(20), secondLastName: "S".repeat(10) } }),
      "/travelers/0/name/lastName",
      "NAME_TOO_LONG",
    ],
    [
      "a whole name of 41 characters with the separator",
      adult({ name: { firstName: "T".repeat(34), lastName: "SAMPLE" } }),
      "/travelers/0/name",
      "NAME_TOO_LONG",
    ],
    [
      "a whole name of 41 characters with the middle name after one space",
      adult({ name: { firstName: "TESTA", middleName: "M".repeat(28), lastName: "SAMPLE" } }),
      "/travelers/0/name",
      "NAME_TOO_LONG",
    ],
    [
      "a passport without its nationality",
      adult({ documents: [withoutNationality] }),
      "/travelers/0/documents/0/nationality",
      "REQUIRED",
    ],
    [
      "a passport without its expiry date",
      adult({ documents: [withoutExpiry] }),
      "/travelers/0/documents/0/expiryDate",
      "REQUIRED",
    ],
    [
      "a passport that expires the day before six months after the last flight's departure",
      adult({ documents: [{ ...passport, expiryDate: "2027-05-26" }] }),
      "/travelers/0/documents/0/expiryDate",
      "DOCUMENT_EXPIRES_BEFORE_RETURN",
    ],
  ];

  it.each(REFUSED)("[OBE-221 AC1] refuses %s with its code at its path", (_case, traveler, path, code) => {
    expect(codes(travelerErrors([traveler], withRules()))).toEqual([[path, code]]);
  });

  it("[OBE-221 AC2] accepts the same travellers without the rules, as today", () => {
    for (const [name, traveler] of REFUSED) {
      expect(travelerErrors([traveler], context(requirements)), name).toEqual([]);
    }
  });

  it("[OBE-221 AC1] accepts a traveller within the rules, at each bound, and one whose required data is still missing", () => {
    for (const traveler of [
      adult(),
      adult({ gender: "MALE" }),
      // A last name of 2 and of 30 characters, spaces counted; a whole name of 40 with the separator.
      adult({ name: { firstName: "TESTA", lastName: "QX" } }),
      adult({ name: { firstName: "TESTA", lastName: "VAN DER SAMPLE", secondLastName: "Q".repeat(15) } }),
      adult({ name: { firstName: "T".repeat(33), lastName: "SAMPLE" } }),
      adult({ name: { firstName: "TESTA", middleName: "M".repeat(27), lastName: "SAMPLE" } }),
      // Valid on the date six months after the last flight's departure itself.
      adult({ documents: [{ ...passport, expiryDate: "2027-05-27" }] }),
      // No identity document: a visa needs neither member nor the six months.
      adult({ documents: [{ ...withoutNationality, documentType: "VISA", expiryDate: "2026-12-31" }] }),
      // Names and a date of birth only (progress.missing reports the rest); no gender, no document.
      { travelerId: "1", name: { firstName: "TESTA", lastName: "SAMPLE" }, dateOfBirth: "1988-04-12" },
      { travelerId: "2", name: { lastName: "SAMPLE" } },
    ]) {
      expect(travelerErrors([traveler], withRules()), JSON.stringify(traveler.name)).toEqual([]);
    }
  });

  it("[OBE-221] counts the six months from the last flight's local departure date, not from its arrival", () => {
    // The flight back leaves on 2026-11-27 and lands on 2026-11-28 (Trip.lastDate).
    expect(lastDepartureDateOf(offer)).toBe("2026-11-27");
    expect(tripOf(offer).lastDate).toBe("2026-11-28");
    expect(
      travelerErrors([adult({ documents: [{ ...passport, expiryDate: "2027-05-27" }] })], withRules()),
    ).toEqual([]);
    expect(
      codes(travelerErrors([adult({ documents: [{ ...passport, expiryDate: "2027-05-26" }] })], withRules())),
    ).toEqual([["/travelers/0/documents/0/expiryDate", "DOCUMENT_EXPIRES_BEFORE_RETURN"]]);
  });

  it("[OBE-221] keeps one error per path, today's first", () => {
    const errors = travelerErrors(
      [
        adult({
          // A digit: today's INVALID_CHARACTERS, not the rule's.
          name: { firstName: "TESTA1", middleName: "LOU-ANN", lastName: `O'${"Q".repeat(31)}` },
          documents: [
            // Expired: today's DOCUMENT_EXPIRED only.
            { ...passport, expiryDate: "2026-10-18" },
            // Before the last flight: today's DOCUMENT_EXPIRES_BEFORE_RETURN, with today's message.
            { ...passport, expiryDate: "2026-11-27" },
            // A malformed nationality: today's INVALID_FORMAT, not REQUIRED.
            { ...passport, nationality: "se" },
          ],
        }),
        // Over 57 characters: today's NAME_TOO_LONG at the name, not the rule's.
        { travelerId: "2", name: { firstName: "T".repeat(40), lastName: "S".repeat(20) } },
      ],
      withRules(),
    );

    expect(codes(errors)).toEqual([
      ["/travelers/0/name/firstName", "INVALID_CHARACTERS"],
      ["/travelers/0/documents/0/expiryDate", "DOCUMENT_EXPIRED"],
      ["/travelers/0/documents/1/expiryDate", "DOCUMENT_EXPIRES_BEFORE_RETURN"],
      ["/travelers/0/documents/2/nationality", "INVALID_FORMAT"],
      // The rules' errors at paths today's checks left free: the middle name's hyphen, the last name's apostrophe (its
      // length is then not judged at the same path), and the whole name.
      ["/travelers/0/name/middleName", "INVALID_CHARACTERS"],
      ["/travelers/0/name/lastName", "INVALID_CHARACTERS"],
      ["/travelers/0/name", "NAME_TOO_LONG"],
      ["/travelers/1/name", "NAME_TOO_LONG"],
    ]);
    const today = travelerErrors(
      [adult({ documents: [{ ...passport, expiryDate: "2026-11-27" }] })],
      context(requirements),
    );
    // Today's message stays at a path both judge.
    expect(errors.find((entry) => entry.path === "/travelers/0/documents/1/expiryDate")?.message).toBe(
      today[0]?.message,
    );
    expect(errors.find((entry) => entry.path === "/travelers/1/name")?.message).toContain("57");
  });

  it("[OBE-221] never puts a submitted value or a source's name into a message, and names the months", () => {
    const errors = travelerErrors(
      [
        adult({
          gender: "UNDISCLOSED",
          name: { firstName: "ZOE-QUIXA", lastName: "Q" },
          documents: [
            { documentType: "PASSPORT", number: "SECRET99", expiryDate: "2027-01-02", issuanceCountry: "SE" },
            { documentType: "IDENTITY_CARD", number: "SECRET98", nationality: "SE", issuanceCountry: "SE" },
          ],
        }),
      ],
      withRules(),
    );
    expect(codes(errors)).toEqual([
      ["/travelers/0/documents/1/documentType", "DOCUMENT_TYPE_NOT_ACCEPTED"],
      ["/travelers/0/gender", "INVALID_FORMAT"],
      ["/travelers/0/name/firstName", "INVALID_CHARACTERS"],
      ["/travelers/0/name/lastName", "INVALID_FORMAT"],
      ["/travelers/0/documents/0/nationality", "REQUIRED"],
      ["/travelers/0/documents/0/expiryDate", "DOCUMENT_EXPIRES_BEFORE_RETURN"],
      ["/travelers/0/documents/1/expiryDate", "REQUIRED"],
    ]);
    const text = JSON.stringify(errors);
    for (const value of ["ZOE", "QUIXA", "SECRET99", "SECRET98", "2027-01-02", "UNDISCLOSED"]) {
      expect(text, value).not.toContain(value);
    }
    for (const name of ["pkfare", "amadeus", "duffel", "sabre", "travelport"]) {
      expect(text.toLowerCase(), name).not.toContain(name);
    }
    expect(errors.find((entry) => entry.code === "DOCUMENT_EXPIRES_BEFORE_RETURN")?.message).toContain(
      "6 months",
    );
  });

  it("[OBE-221] applies only the rules a source sets", () => {
    const traveler = adult({ gender: "UNSPECIFIED", name: { firstName: "ANNE-MARIE", lastName: "Q" } });
    expect(codes(travelerErrors([traveler], withRules({ genders: ["MALE", "FEMALE"] })))).toEqual([
      ["/travelers/0/gender", "INVALID_FORMAT"],
    ]);
    expect(codes(travelerErrors([traveler], withRules({ lastNameLength: { min: 2, max: 30 } })))).toEqual([
      ["/travelers/0/name/lastName", "INVALID_FORMAT"],
    ]);
    expect(travelerErrors([traveler], withRules({}))).toEqual([]);
  });

  it("[OBE-221] moves dates by calendar months, the day kept or the month's last day, and reads the last flight's departure", () => {
    expect(addMonths("2026-11-27", 6)).toBe("2027-05-27");
    expect(addMonths("2027-02-16", 6)).toBe("2027-08-16");
    expect(addMonths("2026-08-31", 6)).toBe("2027-02-28");
    expect(addMonths("2027-08-31", 6)).toBe("2028-02-29");
    expect(addMonths("2026-12-15", 1)).toBe("2027-01-15");
    expect(addMonths("2026-07-31", 2)).toBe("2026-09-30");
    expect(addMonths("2026-03-31", -1)).toBe("2026-02-28");
    expect(addMonths("2026-07-15", 0)).toBe("2026-07-15");
    expect(() => addMonths("2026-7-15", 1)).toThrow(RangeError);
    // A one-way trip: its only departure; a round trip: the flight back's departure, whatever the order of offers.
    expect(lastDepartureDateOf(pricedOffer({ segments: SCHENGEN_TRIP }))).toBe("2027-01-15");
    expect(lastDepartureDateOf(offer)).toBe("2026-11-27");
    expect(() => lastDepartureDateOf({ offers: [] })).toThrow("a priced offer without flights");
  });
});
