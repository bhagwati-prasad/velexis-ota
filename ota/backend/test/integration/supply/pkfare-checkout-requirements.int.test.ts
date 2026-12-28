// A checkout opened on a PKFare priced offer and its requirements, against PostgreSQL 16, Redis 7 and the PKFare fake of
// X-058 (OBE-163 step 6; multi-supplier plan §4.2 and §4.9, plan key BM6-06; ADR-0030 items 1 and 4). The PKFare
// priced-offer reader answers what PreciseBooking needs of the travellers and contacts in the contract's neutral form
// (src/supply/adapters/pkfare/booking-requirements.ts), and the checkout reads it as it reads any source's
// (src/checkout/requirements.ts, unchanged). This file pins, on the fake's default Shopping answer and its default
// PrecisePricing answer (precise-pricing/success.json, which prices the answer's second solution):
//   - flights.price answers the requirements in the contract's shape (`bookingRequirements`) and stores the same
//     (`priced_offers.booking_requirements`), with no PKFare name or member;
//   - checkout.create answers `requirements` in the contract's shape (the createCheckout answer checked against the OTA
//     document): the adult's name, date of birth, gender and identity document (a passport, for a trip from Malaysia to
//     Thailand), the primary contact's e-mail and no other contact field, no 3-D Secure requirement, its `source` the
//     priced offer's requirements, and no PKFare name or member in any answer (acceptance 1);
//   - a traveller sent with names and a date of birth only is accepted and reported in `progress.missing` with its
//     gender and its document `REQUIRED`, as for Amadeus (acceptance 2); a primary contact with an e-mail and no phone
//     completes the contacts;
//   - a refused value: an identity card for this international trip answers `422 TRAVELER_DATA_INVALID` with
//     `DOCUMENT_TYPE_NOT_ACCEPTED`, and nothing is stored.
// It pins none of PreciseBooking's four requirements that the checkout's shape cannot express (a nationality for every
// traveller, the gender M or F only, names of English letters and spaces within PKFare's lengths, a document's expiry
// margin and nationality) as accepted or refused: they are a stop point carried to OBE-169, the owner's open question
// (booking-requirements.ts names them).
// 2026-12-24 (FIX-W93-STALE-CODE): the sentence above held until OBE-221; the paragraph below says what this file pins
// since then.
// 2026-12-22 (OBE-221 step 6): the checkout refuses those four since OBE-221, by the owner's answer (d) of 2026-12-22,
// "Checkout now, contract later (Recommended)". The cases of "PreciseBooking's four requirements" pin, on the same
// priced offer (one adult, Kuala Lumpur to Bangkok Don Mueang, departing 2027-02-16), each refused by setTravelers with
// `422 TRAVELER_DATA_INVALID` and its field code at its path, all or nothing (nothing stored, the version unchanged),
// with no PKFare name, code or member and no submitted value in the answer, and a traveller within the rules accepted
// and complete. The cases above are unchanged and run with the rules in force.
//
// The rows are those of pkfare-search.int.test.ts and pkfare-pricing.int.test.ts (X-075's and OBE-159's builders):
// Velexis's PKFare account with the fake's synthetic partner id and its partner key sealed as the platform seals it,
// PKFare's global switch on in `test` as staff would set it (PBE-081), and beta's PKFare connection; beta has no Amadeus
// connection, so PKFare alone serves it, in USD, with the default ticketing policy `issue_after_payment` and guest
// checkout on (the storefront's defaults). The fake is reached through `@velexis/testing/pkfare` only, never by its
// package's name (`[X-058 AC4]`); the account's own host is a loopback port where nothing listens, so the
// environment's override (the fake) is shown to win and nothing leaves the machine. No answer is derived and no script
// is set: the fake answers its recorded defaults. The travellers are synthetic (no real person).
import { randomUUID } from "node:crypto";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDatabase,
  type TenantDb,
  type Transaction,
} from "@velexis/db";
import {
  createTestDatabase,
  expectResponseToMatch,
  responseChecker,
  useRedis,
  type TestDatabase,
  type TestRedis,
} from "@velexis/testing";
import {
  FAKE_PARTNER_ID,
  FAKE_PARTNER_KEY,
  loadFixtureSet,
  startPkfareFake,
  type PkfareFake,
} from "@velexis/testing/pkfare";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../../src/common/ids";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { decodePkfarePriceReference } from "../../../src/supply/adapters/pkfare/price-reference";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import {
  buildPassport,
  buildTravelerInput,
  newDocumentNumber,
  type TravelerInput,
} from "../../builders/checkouts";
import { insertSupplierAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

const SCHEMA = "tenant_beta";

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let fake: PkfareFake;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
/** beta's secret key (the OTA's server: a guest checkout). */
let betaSk = "";

/** The solution the fake's default PrecisePricing answer prices: the second of its default Shopping answer (AK892). */
const recordedPricing = () => {
  const fixture = loadFixtureSet()
    .fixturesOf("PrecisePricing")
    .find((entry) => entry.scenario === "success");
  return (fixture?.body as { data: { solution: { solutionId: string; solutionKey: string } } }).data.solution;
};

/** The requirements PreciseBooking's flags give one adult (booking-requirements.ts), in the contract's members. */
const ADULT_SOURCE = {
  emailAddressRequired: false,
  mobilePhoneNumberRequired: false,
  travelerRequirements: [
    { travelerId: "1", genderRequired: true, documentRequired: true, dateOfBirthRequired: true },
  ],
};

/** Issues a secret test key of a tenant as the platform does. */
async function issueKey(tenantId: string): Promise<string> {
  const key = newApiKey("sk");
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: tenantId,
      name: "Server (test)",
      kind: "secret",
      environment: "test",
      prefix: key.slice(0, 14),
      key_hash: hashApiKey(key, testApiCredentials().pepper),
      last4: key.slice(-4),
    })
    .execute();
  return key;
}

/** Every platform row of the file: Velexis's PKFare account, PKFare's switch on in `test`, beta, its PKFare connection. */
async function writePlatformRows(): Promise<void> {
  const pkfareAccountId = newId("sac");
  const sealedKey = await encryptValue(FAKE_PARTNER_KEY, {
    aad: `platform.supplier_accounts.partner_key_ciphertext:${pkfareAccountId}`,
    keys,
  });
  const pkfare = await insertSupplierAccountRow(migrator, {
    id: pkfareAccountId,
    supplier_id: "pkfare",
    environment: "test",
    // Nothing listens there: the environment's override (the fake) wins, and nothing leaves the machine.
    host: "http://127.0.0.1:9",
    partner_id: FAKE_PARTNER_ID,
    partner_key_ciphertext: sealedKey.ciphertext,
    encryption_key_id: sealedKey.kekId,
    status: "active",
    wallet_currency: "USD",
  });
  await migrator
    .updateTable("platform.supplier_environments")
    .set({ sales_enabled: true })
    .where("supplier_id", "=", "pkfare")
    .where("environment", "=", "test")
    .execute();
  const tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: tenantId, key: "beta", name: "Beta Trips", status: "active", plan_code: "early_access" })
    .execute();
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: tenantId,
    provider: "pkfare",
    environment: "test",
    credential_source: "velexis",
    supply_source_id: pkfare.sourceId,
    status: "active",
  });
  betaSk = await issueKey(tenantId);
}

const post = (path: string, body: unknown) =>
  request(api.server)
    .post(path)
    .set({ "X-Api-Key": betaSk, "Idempotency-Key": randomUUID() })
    .send(body as object);

const put = (path: string, body: unknown) =>
  request(api.server)
    .put(path)
    .set({ "X-Api-Key": betaSk })
    .send(body as object);

/** Work in beta's schema as the application does it: through tenantTx, as velexis_ota_app. */
const inBeta = <T>(work: (trx: Transaction<TenantDatabase>) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, SCHEMA, work);

/** A one-way SIMPLE search Kuala Lumpur → Bangkok for one adult, in USD, on a day of its own. */
let day = 0;
function simple(): Record<string, unknown> {
  day += 1;
  return {
    mode: "simple",
    originLocationCode: "KUL",
    destinationLocationCode: "BKK",
    departureDate: new Date(Date.UTC(2027, 1, 1) + day * 86_400_000).toISOString().slice(0, 10),
    adults: 1,
  };
}

interface PricedBody {
  readonly id: string;
  readonly bookingRequirements: unknown;
}

interface CheckoutBody {
  readonly id: string;
  readonly version: number;
  readonly requirements: {
    readonly contact: Record<string, unknown>;
    readonly travelers: Array<Record<string, unknown>>;
    readonly threeDomainSecureRequired: boolean;
    readonly paymentCardRequired: boolean;
    readonly source: unknown;
  };
  readonly progress: {
    readonly travelersComplete: boolean;
    readonly contactsComplete: boolean;
    readonly missing: Array<{ path: string; code: string }>;
  };
  readonly travelers: Array<{ travelerId: string; complete: boolean; missingFields: string[] }>;
}

interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly fieldErrors?: Array<{ path: string; code: string }>;
  };
}

/** No PKFare name, code or payload in an answer's text. */
function expectNoPkfareValue(body: unknown, values: readonly string[] = []): void {
  const text = JSON.stringify(body);
  for (const word of [
    "pkfare",
    "PKFare",
    "PrecisePricing",
    "PreciseBooking",
    "solutionId",
    "solutionKey",
    "bookingWithoutCard",
    "psgType",
    "pkfare-stub",
    ...values,
  ]) {
    expect(text, word).not.toContain(word);
  }
  expect(text).not.toMatch(/"[BPS]\d{3}"|\b[BPS]\d{3}\b/);
}

/**
 * A PKFare priced offer of a new search (the offer the fake's default PrecisePricing answer prices), and the values of
 * PKFare's that no answer may hold: the solution's `solutionId` and `solutionKey` and the offer's stored reference.
 */
async function pkfarePricedOffer(): Promise<{ priced: PricedBody; pkfareValues: string[] }> {
  const created = await post("/v1/flight-searches", simple());
  expect(created.status).toBe(201);
  const searchId = (created.body as { id: string }).id;
  const offers = await inBeta((trx) =>
    trx
      .selectFrom("flight_offers")
      .select(["id", "supplier_offer_ref as supplierOfferRef"])
      .where("search_id", "=", searchId)
      .orderBy("position")
      .execute(),
  );
  const offer = offers[1];
  const solution = recordedPricing();
  expect(decodePkfarePriceReference(offer?.supplierOfferRef)?.solutionId).toBe(solution.solutionId);
  const res = await post("/v1/priced-offers", { offerIds: [offer?.id] });
  expect(res.status).toBe(201);
  expectResponseToMatch("priceFlightOffers", res);
  return {
    priced: res.body as PricedBody,
    pkfareValues: [solution.solutionId, solution.solutionKey, offer?.supplierOfferRef ?? ""],
  };
}

/** A guest checkout opened on a new PKFare priced offer. */
async function openCheckout(): Promise<{ checkout: CheckoutBody; pkfareValues: string[] }> {
  const { priced, pkfareValues } = await pkfarePricedOffer();
  const created = await post("/v1/checkouts", { pricedOfferId: priced.id });
  expect(created.status).toBe(201);
  expectResponseToMatch("createCheckout", created);
  expectNoPkfareValue(created.body, pkfareValues);
  return { checkout: created.body as CheckoutBody, pkfareValues };
}

/** The stored traveller rows of a checkout (what setTravelers wrote). */
const travelerRows = (checkoutId: string) =>
  inBeta((trx) =>
    trx
      .selectFrom("checkout_travelers")
      .select([
        "amadeus_traveler_id",
        "first_name",
        "last_name",
        "date_of_birth",
        "gender",
        "documents_ciphertext",
      ])
      .where("checkout_id", "=", checkoutId)
      .orderBy("position")
      .execute(),
  );

beforeAll(async () => {
  preloadOpenApiDocument();
  const checker = responseChecker("ota");
  for (const [operation, statuses] of [
    ["createFlightSearch", [201]],
    ["priceFlightOffers", [201]],
    ["createCheckout", [201]],
    ["setCheckoutTravelers", [200, 422]],
    ["setCheckoutContacts", [200]],
  ] as const) {
    for (const status of statuses) {
      checker.check(operation, { status, body: {} });
    }
  }
  [db, redis, keys] = await Promise.all([createTestDatabase(), useRedis(), testKeyProvider()]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 4,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  await writePlatformRows();
  await inBeta(async (trx) => {
    await seedStorefrontSettings(trx, { name: "Beta Trips", defaultCurrency: "USD", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
  });
  fake = await startPkfareFake();
  api = await createTestApp({ database: db, redis, env: { PKFARE_BASE_URL_TEST: fake.url } });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await fake?.stop();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(async () => {
  // No single-flight key and no cached platform row from the test before; the fake answers its defaults.
  await redis.client.flushdb();
  fake.clearScripts();
  fake.clearRequests();
});

describe("a checkout on a PKFare priced offer [OBE-163]", () => {
  it("[OBE-163 AC1] answers the requirements in the contract's shape, with every field PreciseBooking needs that the shape can express and no PKFare name or member", async () => {
    const { priced, pkfareValues } = await pkfarePricedOffer();
    // flights.price answers them, and the priced offer stores the same.
    expect(priced.bookingRequirements).toEqual(ADULT_SOURCE);
    expectNoPkfareValue(priced, pkfareValues);
    const stored = await inBeta((trx) =>
      trx
        .selectFrom("priced_offers")
        .select(["supplier", "booking_requirements"])
        .where("id", "=", priced.id)
        .executeTakeFirstOrThrow(),
    );
    expect(stored).toEqual({ supplier: "pkfare", booking_requirements: ADULT_SOURCE });
    fake.clearRequests();

    const created = await post("/v1/checkouts", { pricedOfferId: priced.id });

    expect(created.status).toBe(201);
    expectResponseToMatch("createCheckout", created);
    const checkout = created.body as CheckoutBody;
    expect(checkout.requirements).toEqual({
      contact: {
        emailRequired: true,
        mobilePhoneRequired: false,
        phoneRequired: false,
        phoneCountryCodeRequired: false,
        invoiceAddressRequired: false,
        mailingAddressRequired: false,
        postalCodeRequired: false,
        maxContacts: 3,
      },
      travelers: [
        {
          travelerId: "1",
          travelerType: "ADULT",
          associatedAdultId: null,
          dateOfBirthMin: null,
          // Twelve or older at the flight of 2027-02-16 (the recorded answer's AK892).
          dateOfBirthMax: "2015-02-16",
          requiredFields: ["name", "dateOfBirth", "gender", "documents"],
          // Kuala Lumpur to Bangkok Don Mueang: an international trip, so a passport.
          documentTypes: ["PASSPORT"],
        },
      ],
      threeDomainSecureRequired: false,
      paymentCardRequired: false,
      source: ADULT_SOURCE,
    });
    expect(checkout.travelers).toEqual([
      expect.objectContaining({
        travelerId: "1",
        complete: false,
        missingFields: ["name", "dateOfBirth", "gender", "documents"],
      }),
    ]);
    expect(checkout.progress.missing.map((entry) => [entry.path, entry.code])).toEqual([
      ["/travelers/0/name", "REQUIRED"],
      ["/travelers/0/dateOfBirth", "REQUIRED"],
      ["/travelers/0/gender", "REQUIRED"],
      ["/travelers/0/documents", "REQUIRED"],
      ["/contacts", "PRIMARY_CONTACT_REQUIRED"],
    ]);
    expectNoPkfareValue(created.body, pkfareValues);
    // One traveller row, by the offer's traveller id; checkout.create made no PKFare call.
    expect((await travelerRows(checkout.id)).map((row) => row.amadeus_traveler_id)).toEqual(["1"]);
    expect(fake.requests()).toEqual([]);
  });

  it("[OBE-163 AC2] reports a traveller without a required field in progress.missing, as for Amadeus, and completes the contacts with an e-mail alone", async () => {
    const { checkout, pkfareValues } = await openCheckout();
    // Names and a date of birth only: accepted (a form saves one step at a time) and reported as incomplete.
    const traveler = buildTravelerInput();
    const partial = {
      travelerId: "1",
      name: traveler.name,
      dateOfBirth: traveler.dateOfBirth,
    };

    const travelers = await put(`/v1/checkouts/${checkout.id}/travelers`, { travelers: [partial] });

    expect(travelers.status).toBe(200);
    expectResponseToMatch("setCheckoutTravelers", travelers);
    const withTraveler = travelers.body as CheckoutBody;
    expect(withTraveler.travelers).toEqual([
      expect.objectContaining({ travelerId: "1", complete: false, missingFields: ["gender", "documents"] }),
    ]);
    expect(withTraveler.progress.travelersComplete).toBe(false);
    expect(withTraveler.progress.missing.map((entry) => [entry.path, entry.code])).toEqual([
      ["/travelers/0/gender", "REQUIRED"],
      ["/travelers/0/documents", "REQUIRED"],
      ["/contacts", "PRIMARY_CONTACT_REQUIRED"],
    ]);
    expectNoPkfareValue(travelers.body, pkfareValues);

    // A primary contact with an e-mail and no phone: PreciseBooking needs no contact field.
    const contacts = await put(`/v1/checkouts/${checkout.id}/contacts`, {
      contacts: [
        {
          purpose: "STANDARD",
          isPrimary: true,
          addresseeName: traveler.name,
          emailAddress: "contact-obe163@example.com",
          language: "en",
        },
      ],
    });
    expect(contacts.status).toBe(200);
    expectResponseToMatch("setCheckoutContacts", contacts);
    const withContact = contacts.body as CheckoutBody;
    expect(withContact.progress).toMatchObject({ travelersComplete: false, contactsComplete: true });
    expect(withContact.progress.missing.map((entry) => [entry.path, entry.code])).toEqual([
      ["/travelers/0/gender", "REQUIRED"],
      ["/travelers/0/documents", "REQUIRED"],
    ]);
    expectNoPkfareValue(contacts.body, pkfareValues);
  });

  it("[OBE-163] refuses an identity card for this international trip with 422 TRAVELER_DATA_INVALID DOCUMENT_TYPE_NOT_ACCEPTED, and stores nothing", async () => {
    const { checkout, pkfareValues } = await openCheckout();
    const number = newDocumentNumber();
    const identityCard = buildPassport({ documentType: "IDENTITY_CARD", number });

    const res = await put(`/v1/checkouts/${checkout.id}/travelers`, {
      travelers: [buildTravelerInput({ documents: [identityCard] })],
    });

    expect(res.status).toBe(422);
    expectResponseToMatch("setCheckoutTravelers", res);
    const error = (res.body as ErrorBody).error;
    expect(error.code).toBe("TRAVELER_DATA_INVALID");
    expect(error.fieldErrors?.map((entry) => [entry.path, entry.code])).toEqual([
      ["/travelers/0/documents/0/documentType", "DOCUMENT_TYPE_NOT_ACCEPTED"],
    ]);
    expect(JSON.stringify(res.body)).not.toContain(number);
    expectNoPkfareValue(res.body, pkfareValues);
    // All or nothing: the traveller row is as checkout.create left it, and the version did not move.
    expect(await travelerRows(checkout.id)).toEqual([
      {
        amadeus_traveler_id: "1",
        first_name: null,
        last_name: null,
        date_of_birth: null,
        gender: null,
        documents_ciphertext: null,
      },
    ]);
    const after = await request(api.server).get(`/v1/checkouts/${checkout.id}`).set({ "X-Api-Key": betaSk });
    expect(after.status).toBe(200);
    expect((after.body as CheckoutBody).version).toBe(checkout.version);
  });
});

describe("PreciseBooking's four requirements, refused at the checkout of a PKFare priced offer [OBE-221]", () => {
  /** The flights of a checkout answer (createCheckout's `itineraries`). */
  interface CheckoutFlights {
    readonly itineraries: Array<{ segments: Array<{ departure: { at: string } }> }>;
  }

  /** The local date of the last flight's departure, read from a checkout answer. */
  const lastDeparture = (checkout: CheckoutBody): string | undefined =>
    (checkout as unknown as CheckoutFlights).itineraries
      .flatMap((itinerary) => itinerary.segments)
      .map((segment) => segment.departure.at.slice(0, 10))
      .sort()
      .at(-1);

  /** The traveller row as checkout.create left it: nothing stored. */
  const EMPTY_ROW = {
    amadeus_traveler_id: "1",
    first_name: null,
    last_name: null,
    date_of_birth: null,
    gender: null,
    documents_ciphertext: null,
  };

  it("[OBE-221 AC1] refuses each with 422 TRAVELER_DATA_INVALID, its field code at its path and a neutral message, and stores nothing", async () => {
    const { checkout, pkfareValues } = await openCheckout();
    // The recorded answer's AK892 departs on 2027-02-16: a document must stay valid until 2027-08-16.
    expect(lastDeparture(checkout)).toBe("2027-02-16");
    // The search and the pricing that opened the checkout are the fake's last requests.
    fake.clearRequests();
    const passport = buildPassport();
    const { nationality: _nationality, ...withoutNationality } = passport;
    const { expiryDate: _expiryDate, ...withoutExpiry } = passport;
    const cases: ReadonlyArray<readonly [TravelerInput, string, string, readonly string[]]> = [
      // A nationality for every traveller: on its identity document.
      [
        buildTravelerInput({ documents: [withoutNationality] }),
        "/travelers/0/documents/0/nationality",
        "REQUIRED",
        [],
      ],
      // The gender M or F only.
      [
        buildTravelerInput({ gender: "UNSPECIFIED" }),
        "/travelers/0/gender",
        "INVALID_FORMAT",
        ["UNSPECIFIED"],
      ],
      [
        buildTravelerInput({ gender: "UNDISCLOSED" }),
        "/travelers/0/gender",
        "INVALID_FORMAT",
        ["UNDISCLOSED"],
      ],
      // Names of English letters and spaces within PKFare's lengths.
      [
        buildTravelerInput({ name: { firstName: "ANNE-MARIE", lastName: "SAMPLE" } }),
        "/travelers/0/name/firstName",
        "INVALID_CHARACTERS",
        ["ANNE"],
      ],
      [
        buildTravelerInput({ name: { firstName: "TESTA", lastName: "O'NEILL" } }),
        "/travelers/0/name/lastName",
        "INVALID_CHARACTERS",
        ["NEILL"],
      ],
      [
        buildTravelerInput({ name: { firstName: "TESTA", lastName: "Q" } }),
        "/travelers/0/name/lastName",
        "INVALID_FORMAT",
        [],
      ],
      [
        buildTravelerInput({ name: { firstName: "TESTA", lastName: "Q".repeat(31) } }),
        "/travelers/0/name/lastName",
        "NAME_TOO_LONG",
        ["QQQQ"],
      ],
      [
        buildTravelerInput({ name: { firstName: "T".repeat(34), lastName: "SAMPLE" } }),
        "/travelers/0/name",
        "NAME_TOO_LONG",
        ["TTTT", "SAMPLE"],
      ],
      // A document's expiry at least six months after the last flight's departure, and the expiry itself.
      [
        buildTravelerInput({ documents: [withoutExpiry] }),
        "/travelers/0/documents/0/expiryDate",
        "REQUIRED",
        [],
      ],
      [
        buildTravelerInput({ documents: [{ ...passport, expiryDate: "2027-08-15" }] }),
        "/travelers/0/documents/0/expiryDate",
        "DOCUMENT_EXPIRES_BEFORE_RETURN",
        ["2027-08-15"],
      ],
    ];

    for (const [traveler, path, code, sent] of cases) {
      const res = await put(`/v1/checkouts/${checkout.id}/travelers`, { travelers: [traveler] });

      expect(res.status, path).toBe(422);
      expectResponseToMatch("setCheckoutTravelers", res);
      const error = (res.body as ErrorBody).error;
      expect(error.code).toBe("TRAVELER_DATA_INVALID");
      expect(error.fieldErrors?.map((entry) => [entry.path, entry.code])).toEqual([[path, code]]);
      // No submitted value: the document's number, the names, the gender or the dates sent.
      const text = JSON.stringify(res.body);
      const values = [passport.number, traveler.name?.firstName, "1988-04-12", ...sent];
      for (const value of values.filter((entry): entry is string => entry !== undefined && entry !== "")) {
        expect(text, value).not.toContain(value);
      }
      expectNoPkfareValue(res.body, pkfareValues);
      // Nor PreciseBooking's members behind these rules: the passenger's gender and its document's type, number and
      // expiry.
      for (const member of ["sex", "cardType", "cardNum", "cardExpiredDate"]) {
        expect(text, member).not.toContain(member);
      }
    }
    // All or nothing: the traveller row is as checkout.create left it, and the version did not move.
    expect(await travelerRows(checkout.id)).toEqual([EMPTY_ROW]);
    const after = await request(api.server).get(`/v1/checkouts/${checkout.id}`).set({ "X-Api-Key": betaSk });
    expect(after.status).toBe(200);
    expect((after.body as CheckoutBody).version).toBe(checkout.version);
    // No refusal reached PKFare: the checkout calls no supplier.
    expect(fake.requests()).toEqual([]);
  });

  it("[OBE-221 AC1] accepts a traveller within the rules, complete with a nationality and a document valid six months after the last flight; a later refusal keeps it", async () => {
    const { checkout, pkfareValues } = await openCheckout();
    expect(lastDeparture(checkout)).toBe("2027-02-16");
    // At the bounds: a whole name of 40 characters with the "/", a passport valid on 2027-08-16 itself.
    const traveler = buildTravelerInput({
      gender: "MALE",
      name: { firstName: "T".repeat(33), lastName: "SAMPLE" },
      documents: [buildPassport({ expiryDate: "2027-08-16" })],
    });

    const travelers = await put(`/v1/checkouts/${checkout.id}/travelers`, { travelers: [traveler] });

    expect(travelers.status).toBe(200);
    expectResponseToMatch("setCheckoutTravelers", travelers);
    const stored = travelers.body as CheckoutBody & {
      travelers: Array<{ documents: Array<{ nationality?: string; expiryDate?: string }> }>;
    };
    expect(stored.travelers).toEqual([
      expect.objectContaining({ travelerId: "1", complete: true, missingFields: [] }),
    ]);
    expect(stored.travelers[0]?.documents).toEqual([
      expect.objectContaining({ documentType: "PASSPORT", nationality: "SE", expiryDate: "2027-08-16" }),
    ]);
    expect(stored.progress.travelersComplete).toBe(true);
    expectNoPkfareValue(travelers.body, pkfareValues);
    const contacts = await put(`/v1/checkouts/${checkout.id}/contacts`, {
      contacts: [
        {
          purpose: "STANDARD",
          isPrimary: true,
          addresseeName: traveler.name,
          emailAddress: "contact-obe-two-twenty-one@example.com",
          language: "en",
        },
      ],
    });
    expect(contacts.status).toBe(200);
    expect((contacts.body as CheckoutBody).progress).toMatchObject({
      travelersComplete: true,
      contactsComplete: true,
      missing: [],
    });

    // A later request that breaks a rule stores nothing: the stored traveller and the version stay.
    const rowsBefore = await travelerRows(checkout.id);
    const version = (contacts.body as CheckoutBody).version;
    const refused = await put(`/v1/checkouts/${checkout.id}/travelers`, {
      travelers: [{ ...traveler, gender: "UNDISCLOSED" }],
    });
    expect(refused.status).toBe(422);
    expectResponseToMatch("setCheckoutTravelers", refused);
    expect((refused.body as ErrorBody).error.fieldErrors?.map((entry) => [entry.path, entry.code])).toEqual([
      ["/travelers/0/gender", "INVALID_FORMAT"],
    ]);
    expect(JSON.stringify(refused.body)).not.toContain("UNDISCLOSED");
    expectNoPkfareValue(refused.body, pkfareValues);
    expect(await travelerRows(checkout.id)).toEqual(rowsBefore);
    expect(rowsBefore[0]).toMatchObject({ gender: "MALE", last_name: "SAMPLE" });
    const after = await request(api.server).get(`/v1/checkouts/${checkout.id}`).set({ "X-Api-Key": betaSk });
    expect((after.body as CheckoutBody).version).toBe(version);
  });
});
