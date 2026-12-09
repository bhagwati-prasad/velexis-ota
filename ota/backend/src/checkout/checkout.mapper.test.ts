// The checkout's payment methods (OBE-155; multi-supplier plan §4.8 and §4.9, plan key OS-10; checkout.mapper.ts): the
// OTA's methods as storefront.get answers them to the same caller, cut by the `paymentMethods` row of the priced
// offer's source (OBE-129), on the real declarations: the Amadeus adapter's (both methods) and the fake source's (the
// collected payment only, test/supply/fake-adapter.ts). Pure functions: no I/O.
import type { components } from "@velexis/api-types";
import { describe, expect, it } from "vitest";
import { FakeAdapter } from "../../test/supply/fake-adapter";
import {
  airlineCardFor,
  paymentConfigFor,
  type CachedStorefront,
  type StorefrontBase,
  type StorefrontPaymentAccount,
} from "../storefront/storefront.mapper";
import { AMADEUS_CAPABILITIES } from "../supply/adapters/amadeus/amadeus.adapter";
import { PAYMENT_METHODS, type PaymentMethodsCapability } from "../supply/interface/capabilities";
import {
  METHOD_CAPABILITY,
  otaPaymentMethodsFor,
  paymentMethodsFor,
  toCheckout,
  type CheckoutPaymentMethod,
  type CheckoutViewInput,
  type OtaPaymentMethodsInput,
} from "./checkout.mapper";
import type { CheckoutRequirements } from "./requirements";

type PricedOffer = components["schemas"]["PricedOffer"];
type OfferSummary = components["schemas"]["OfferSummary"];

/** Every value of the storefront configuration's `supportedMethods` (the OTA document's enum). */
const ALL_METHODS: readonly CheckoutPaymentMethod[] = [
  "card",
  "apple_pay",
  "google_pay",
  "paypal",
  "airline_card",
];

/** The fake source of OBE-110 as it ships for the tests: the collected payment, no airline card. */
const FAKE_METHODS = new FakeAdapter().capabilities.paymentMethods;
const AMADEUS_METHODS = AMADEUS_CAPABILITIES.paymentMethods;

const NOW = new Date("2026-12-09T10:00:00.000Z");

/** A Stripe account that takes cards (the gateway's `findAccount`). */
const CARD_ACCOUNT: StorefrontPaymentAccount = {
  provider: "stripe",
  accountMode: "velexis",
  publishableKey: "pk_test_checkout_mapper",
  accountId: null,
  statementDescriptor: "DEMO",
  methods: ["card"],
};

/** The summary of the one offer being bought. */
const SUMMARY = {
  tripType: "one_way",
  totalDurationMinutes: 95,
  maxStops: 0,
  marketingCarriers: ["LH"],
  cabins: ["ECONOMY"],
  refundable: false,
  changeable: true,
  numberOfBookableSeats: 4,
  lastTicketingDate: null,
  co2Kg: null,
  tags: [],
} as unknown as OfferSummary;

/** The priced offer being bought: one offer without flights, which the payment methods never read. */
const PRICED_OFFER = {
  id: "prc_0000000000000000",
  offerIds: ["off_0000000000000000"],
  offers: [{ itineraries: [], summary: SUMMARY }],
  price: { currency: "EUR", total: { amount: "431.50", currency: "EUR" } },
  instantTicketingRequired: false,
  lastTicketingDate: null,
  conditions: null,
} as unknown as PricedOffer;

const REQUIREMENTS = {
  travelers: [],
  contact: {
    minContacts: 0,
    maxContacts: 3,
    emailRequired: false,
    phoneRequired: false,
    addressRequired: false,
  },
} as unknown as CheckoutRequirements;

/** The whole input of `toCheckout`, with the OTA's methods and what the source takes. */
function viewInput(
  ota: readonly CheckoutPaymentMethod[],
  taken: PaymentMethodsCapability | null,
): CheckoutViewInput {
  return {
    checkout: {
      id: "chk_0000000000000000",
      environment: "test",
      channel: "storefront",
      customerId: null,
      isGuest: true,
      basePricedOfferId: "prc_0000000000000000",
      pricedOfferId: "prc_0000000000000000",
      status: "open",
      pricingMode: "markup_rules",
      currency: "EUR",
      offerAmount: "431.50",
      ancillariesAmount: "0.00",
      feesAmount: "0.00",
      totalAmount: "431.50",
      paymentBrand: null,
      locale: "en",
      termsAcceptedAt: null,
      metadata: {},
      expiresAt: new Date("2026-12-09T10:30:00.000Z"),
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
    },
    travelers: [],
    contacts: [],
    ancillaries: [],
    remarks: [],
    pricedOffer: PRICED_OFFER,
    minorUnits: 2,
    requirements: REQUIREMENTS,
    settings: { ticketingPolicy: "instant", paymentTiming: "authorize_then_capture" },
    bookingId: null,
    now: NOW,
    paymentMethods: { ota, taken },
  };
}

/**
 * The methods storefront.get answers for the same reads (storefront.mapper.ts): `paymentConfigFor` with the account and
 * the airline card of `airlineCardFor`, from an entry with only what those two read.
 */
function storefrontMethods(
  input: OtaPaymentMethodsInput,
  airlineCardSetting: boolean,
  airlineCardSwitch: boolean,
) {
  const entry = {
    locale: "en",
    config: { payment: { pspCardBrands: [] } },
    assets: {},
    airlineCardEnabled: airlineCardSetting,
  } as unknown as CachedStorefront;
  const audience = {
    caller: input.caller,
    publicApiUrl: "https://api.example.test",
    payment: input.account as StorefrontPaymentAccount | null,
    airlineCardSwitch,
    airlineCardSuspended: input.airlineCardSuspended,
  };
  const base = { supportedMethods: [] } as unknown as StorefrontBase["payment"];
  return paymentConfigFor(base, audience.payment, airlineCardFor(entry, audience)).supportedMethods;
}

describe("the OTA's payment methods of a checkout", () => {
  it("are the methods storefront.get answers the same caller, for every combination of the reads [OBE-155 AC1]", () => {
    const accounts: ReadonlyArray<StorefrontPaymentAccount | null> = [
      CARD_ACCOUNT,
      { ...CARD_ACCOUNT, methods: [] },
      { ...CARD_ACCOUNT, methods: ["card", "apple_pay"] },
      null,
    ];
    let compared = 0;
    for (const caller of ["edge", "key"] as const) {
      for (const account of accounts) {
        for (const airlineCardSwitch of [true, false]) {
          for (const setting of [true, false]) {
            for (const suspended of [true, false]) {
              const input: OtaPaymentMethodsInput = {
                caller,
                account,
                airlineCardEnabled: airlineCardSwitch && setting,
                airlineCardSuspended: suspended,
              };
              expect([input, setting, airlineCardSwitch, otaPaymentMethodsFor(input)]).toEqual([
                input,
                setting,
                airlineCardSwitch,
                storefrontMethods(input, setting, airlineCardSwitch),
              ]);
              compared += 1;
            }
          }
        }
      }
    }
    expect(compared).toBe(64);
  });

  it("offer the airline card to the storefront's edge only, while it is enabled and not suspended [OBE-155 AC1]", () => {
    const edge = {
      caller: "edge",
      account: CARD_ACCOUNT,
      airlineCardEnabled: true,
      airlineCardSuspended: false,
    } as const;
    expect(otaPaymentMethodsFor(edge)).toEqual(["card", "airline_card"]);
    expect(otaPaymentMethodsFor({ ...edge, caller: "key" })).toEqual(["card"]);
    expect(otaPaymentMethodsFor({ ...edge, airlineCardSuspended: true })).toEqual(["card"]);
    expect(otaPaymentMethodsFor({ ...edge, airlineCardEnabled: false })).toEqual(["card"]);
    expect(otaPaymentMethodsFor({ ...edge, account: null })).toEqual(["airline_card"]);
  });
});

describe("the checkout's payment methods, cut by its source", () => {
  it("need the source's airline card for airline_card and its collected payment for every other method [OBE-155]", () => {
    expect(Object.keys(METHOD_CAPABILITY).sort()).toEqual([...ALL_METHODS].sort());
    expect(new Set(Object.values(METHOD_CAPABILITY))).toEqual(new Set(PAYMENT_METHODS));
    expect(METHOD_CAPABILITY.airline_card).toBe("airlineCard");
    for (const method of ALL_METHODS.filter((entry) => entry !== "airline_card")) {
      expect([method, METHOD_CAPABILITY[method]]).toEqual([method, "collected"]);
    }
  });

  it("list card only for a source without the airline card, although the OTA accepts both [OBE-155 AC1]", () => {
    expect(FAKE_METHODS).toEqual({ collected: true, airlineCard: false });
    const checkout = toCheckout(viewInput(["card", "airline_card"], FAKE_METHODS));
    expect(checkout.paymentMethods).toEqual(["card"]);
  });

  it("list the OTA's methods as storefront.get does for an Amadeus source [OBE-155 AC1]", () => {
    expect(AMADEUS_METHODS).toEqual({ collected: true, airlineCard: true });
    expect(toCheckout(viewInput(["card", "airline_card"], AMADEUS_METHODS)).paymentMethods).toEqual([
      "card",
      "airline_card",
    ]);
    // A key caller: storefront.get lists no airline card, so neither does the checkout.
    expect(toCheckout(viewInput(["card"], AMADEUS_METHODS)).paymentMethods).toEqual(["card"]);
    // An OTA without a payment account: nothing to pay with, whatever the source takes.
    expect(toCheckout(viewInput([], AMADEUS_METHODS)).paymentMethods).toEqual([]);
  });

  it("keep the airline card alone for a source that takes no collected payment, in the OTA's order [OBE-155]", () => {
    const airlineOnly = new FakeAdapter({
      capabilities: { paymentMethods: { collected: false, airlineCard: true } },
    }).capabilities.paymentMethods;
    expect(paymentMethodsFor(["card", "airline_card"], airlineOnly)).toEqual(["airline_card"]);
    expect(paymentMethodsFor(["airline_card", "card"], AMADEUS_METHODS)).toEqual(["airline_card", "card"]);
    expect(paymentMethodsFor(ALL_METHODS, FAKE_METHODS)).toEqual([
      "card",
      "apple_pay",
      "google_pay",
      "paypal",
    ]);
  });

  it("list no method for a source that is not known [OBE-155]", () => {
    expect(toCheckout(viewInput(["card", "airline_card"], null)).paymentMethods).toEqual([]);
  });

  it("read nothing but the declaration: two sources with the same declaration list the same methods [OBE-155]", () => {
    const sameAsFake = new FakeAdapter({ capabilities: { paymentMethods: { ...FAKE_METHODS } } }).capabilities
      .paymentMethods;
    expect(paymentMethodsFor(["card", "airline_card"], sameAsFake)).toEqual(
      paymentMethodsFor(["card", "airline_card"], FAKE_METHODS),
    );
  });
});
