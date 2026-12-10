// The credit-card fee of a payment (OBE-038; flow §2 step 4, OADR-0005 point 7): the Amadeus fee of the brand from the
// priced offer or from a Flight Offers Price answer, the fare check of that answer, the OTA's `payment_card` rules on
// the engine input of the priced offer's offers, and the request of the quote. The Amadeus offer is the stub's priced
// Madrid–Paris Orly offer (tools/amadeus-stub/fixtures/flight-offers-price/success.json); no service is called.
// 2026-11-29 (OBE-119): the stored answer and the quote's answer are read by the priced-offer reader of the priced
// offer's supplier, which the plan carries for the quote; the look-up of src/supply/readers is spied here, its made-up
// supplier `other` answered with the Amadeus readers, so the tests show which supplier each read asked for.
// 2026-12-01 (OBE-131): the quote goes through the ingestion engine to the adapter of the plan's supplier, built here
// over the Amadeus adapter with a client double (the source `amadeus`, and `other` for the made-up supplier) or over the
// fake adapter (a source with or without the capability "card-fee quote"). The tests of `quotedCardFee`,
// `changedFares` and `cardFeeRequest` moved unchanged with them into supply/adapters/amadeus/card-fee-request.test.ts.
// Ruling T: the plan carries the neutral query in place of the Amadeus request, ids and grand totals, the quote's
// answer is read by the adapter of the plan's supplier rather than through the readers' look-up, and a supplier
// without an adapter is refused by the engine's routing (`unknown-source-refused`) rather than by the look-up: expected
// values that change by design, each assertion kept with its new path.
// 2026-12-10 (OBE-219): the neutral names (`supplierFee`, the quote's source `supplier_quote`; ruling T, class 2: only
// the names and that value change, no assertion is removed), and the plan's read of the content type each offer's row
// stores (`PaymentsRepository.offerSources`, stubbed with the stub offer's stored `GDS` where a test goes past it).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { FAKE_SUPPLIER, FakeAdapter } from "../../test/supply/fake-adapter";
import type { CheckoutPricedOffer } from "../shopping/priced-offers.service";
import { AmadeusAdapter } from "../supply/adapters/amadeus/amadeus.adapter";
import type { AmadeusClient } from "../supply/adapters/amadeus/amadeus.client";
import { SupplyEngine, type SourceDirectory } from "../supply/engine";
import { UnknownSupplierError, type RegisteredAdapter } from "../supply/registry/supply-registry";
import { APP_DIR } from "../config";
import { priceOffer } from "../pricing/pricing-engine";
import type { FeeLine, FeeRule } from "../pricing/pricing.types";
import type { RulesRepository } from "../pricing/rules.repository";
import { cardFeeLinesFor } from "../checkout/pricing-mode";
import type { ParsedOffer } from "../shopping/offers.mapper";
import { parseOffer } from "../supply/adapters/amadeus/offer-reader";
import {
  CardFees,
  cardFeeTotal,
  keptCardFeeOf,
  pricedOfferCardFee,
  pricingInputOfOffers,
  type CardFeePlan,
} from "./card-fees";
import type { PaymentsRepository } from "./payments.repository";
import type * as Readers from "../supply/readers";

/** The look-up's record: the supplier of every priced-offer reader asked for, in order (OBE-119). */
const lookUp = vi.hoisted(() => ({ asked: [] as string[] }));

vi.mock("../supply/readers", async (importOriginal) => {
  const actual = await importOriginal<typeof Readers>();
  // `other`, a supplier without readers, is read with the Amadeus readers; every other supplier as the look-up reads it.
  const as = (supplier: string): string => (supplier === "other" ? actual.AMADEUS_SUPPLIER : supplier);
  return {
    ...actual,
    pricedOfferReaderOf: (supplier: string) => {
      lookUp.asked.push(supplier);
      return actual.pricedOfferReaderOf(as(supplier));
    },
    offerReaderOf: (supplier: string) => actual.offerReaderOf(as(supplier)),
  };
});

const PRICED = JSON.parse(
  readFileSync(join(APP_DIR, "../../tools/amadeus-stub/fixtures/flight-offers-price/success.json"), "utf8"),
) as { body: { data: { flightOffers: unknown[] } } };
const PAYLOAD = PRICED.body.data.flightOffers[0];
const OFFER = parseOffer(PAYLOAD) as ParsedOffer;
const AT = new Date("2026-10-19T08:00:00.000Z");
const COUNTRIES: Readonly<Record<string, string>> = { MAD: "ES", ORY: "FR" };
const CITIES: Readonly<Record<string, string>> = { MAD: "MAD", ORY: "PAR" };
const CONTEXT = {
  at: AT,
  minorUnits: 2,
  channel: "storefront" as const,
  countryOf: (code: string) => COUNTRIES[code] ?? null,
  cityOf: (code: string) => CITIES[code] ?? null,
};

/** A `payment_card` fee rule of `percentage` % plus `fixed` EUR for `brands` (all brands when empty). */
function cardRule(
  id: string,
  percentage: string,
  fixed: string,
  brands: string[] = [],
  priority = 100,
): FeeRule {
  return {
    id,
    name: `Card fee ${id}`,
    label: "Card fee",
    feeType: "payment_card",
    calculation: "percentage_plus_fixed",
    percentage,
    fixedAmount: fixed,
    fixedCurrency: "EUR",
    appliesPer: "booking",
    minAmount: null,
    maxAmount: null,
    priority,
    isActive: true,
    activeFrom: null,
    activeUntil: null,
    scope: brands.length === 0 ? {} : { cardBrands: brands },
    refundable: false,
  };
}

describe("the Amadeus fee of the priced offer", () => {
  const fees = [
    { brand: "VISA" as const, amount: { amount: "1.20", currency: "EUR" }, offerId: "off_A" },
    { brand: "VISA" as const, amount: { amount: "0.80", currency: "EUR" }, offerId: "off_B" },
    { brand: "MASTERCARD" as const, amount: { amount: "1.50", currency: "EUR" }, offerId: "off_A" },
  ];

  it("is the sum over the offers when every offer has an entry of the brand", () => {
    expect(pricedOfferCardFee(fees, "VISA", ["off_A", "off_B"], "EUR", 2)).toBe("2.00");
    expect(pricedOfferCardFee(fees, "VISA", ["off_A"], "EUR", 2)).toBe("1.20");
  });

  it("must be quoted when an offer has no entry of the brand, or one in another currency", () => {
    expect(pricedOfferCardFee(fees, "MASTERCARD", ["off_A", "off_B"], "EUR", 2)).toBeUndefined();
    expect(pricedOfferCardFee(fees, "AMERICAN_EXPRESS", ["off_A"], "EUR", 2)).toBeUndefined();
    expect(pricedOfferCardFee(fees, "VISA", ["off_A"], "USD", 2)).toBeUndefined();
    expect(pricedOfferCardFee([], "VISA", [], "EUR", 2)).toBeUndefined();
  });
});

describe("the OTA's payment_card fees", () => {
  it("prices the priced offer's facts with the hint's brand on the amount before the fee", () => {
    const input = pricingInputOfOffers([OFFER], CONTEXT);
    expect(input).toMatchObject({
      currency: "EUR",
      netTotal: "98.47",
      origin: "MAD",
      destination: "ORY",
      originCountry: "ES",
      destinationCountry: "FR",
      tripType: "one_way",
      channel: "storefront",
    });

    const rules = [
      cardRule("fee_amex", "3.0000", "0.00", ["AMERICAN_EXPRESS"], 10),
      cardRule("fee_all", "1.0000", "0.50"),
    ];
    const lines = (brand: string): readonly FeeLine[] =>
      priceOffer(input!, [], rules, { kind: "payment_card", cardBrand: brand, baseAmount: "120.00" })
        .feeLines;

    // 1 % of 120.00 plus 0.50 for VISA; for AMERICAN_EXPRESS the AMEX rule, first by priority: 3 % of 120.00.
    expect(lines("VISA").map((line) => [line.ruleId, line.amount])).toEqual([["fee_all", "1.70"]]);
    expect(lines("AMERICAN_EXPRESS").map((line) => [line.ruleId, line.amount])).toEqual([
      ["fee_amex", "3.60"],
    ]);
    expect(cardFeeTotal("1.20", lines("VISA"), 2)).toBe("2.90");
    expect(cardFeeTotal("0.00", [], 0)).toBe("0");
  });

  it("combines several one-way offers as the priced offer's own fees were combined", () => {
    const back = parseOffer({
      ...(PAYLOAD as Record<string, unknown>),
      id: "5",
      itineraries: [
        {
          duration: "PT2H5M",
          segments: [
            {
              departure: { iataCode: "ORY", at: "2027-01-20T10:15:00" },
              arrival: { iataCode: "MAD", at: "2027-01-20T12:20:00" },
              carrierCode: "IB",
              number: "3437",
              duration: "PT2H5M",
              id: "3",
              numberOfStops: 0,
            },
          ],
        },
      ],
    }) as ParsedOffer;

    const input = pricingInputOfOffers([OFFER, back], CONTEXT);

    expect(input).toMatchObject({ netTotal: "196.94", segmentCount: 2, tripType: "round_trip" });
  });

  it("takes each offer's stored content type, the answer's value only where none is stored [OBE-219]", () => {
    // The stub's offer reads as `GDS`; its row stores `LCC`, as a Velexis source's offer can.
    expect(OFFER.source).toBe("GDS");
    const stored = (ref: string) => (ref === OFFER.supplierOfferRef ? ("LCC" as const) : undefined);

    expect(pricingInputOfOffers([OFFER], { ...CONTEXT, storedSourceOf: stored })?.source).toBe("LCC");
    expect(pricingInputOfOffers([OFFER], { ...CONTEXT, storedSourceOf: () => undefined })?.source).toBe(
      "GDS",
    );
    expect(pricingInputOfOffers([OFFER], CONTEXT)?.source).toBe("GDS");
  });
});

describe("the card fee a cancellation keeps (FIX-W28-CANCEL)", () => {
  it("[FIX-W28-CANCEL AC2] stores each line with its rule's flag and keeps all but the refundable ones", () => {
    const input = pricingInputOfOffers([OFFER], CONTEXT);
    const quoteOf = (refundable: boolean) => {
      const feeLines = priceOffer(input!, [], [{ ...cardRule("fee_card", "1.0000", "0.50"), refundable }], {
        kind: "payment_card",
        cardBrand: "VISA",
        baseAmount: "120.00",
      }).feeLines;
      return { supplierFee: "1.20", feeLines, total: cardFeeTotal("1.20", feeLines, 2) };
    };

    // A refundable rule: its line goes back, the Amadeus fee (never refundable) is kept.
    const refundable = quoteOf(true);
    const lines = cardFeeLinesFor("markup_rules", refundable, 2);
    expect(lines).toEqual([
      { source: "amadeus", ruleId: null, amount: "1.20", refundable: false },
      { source: "fee_rule", ruleId: "fee_card", amount: "1.70", refundable: true },
    ]);
    expect(keptCardFeeOf({ cardFeeAmount: refundable.total, cardFeeLines: lines }, 2)).toBe("1.20");

    // A rule that is not refundable: the whole card fee is kept.
    const kept = quoteOf(false);
    const keptLines = cardFeeLinesFor("markup_rules", kept, 2);
    expect(keptLines.map((line) => line.refundable)).toEqual([false, false]);
    expect(keptCardFeeOf({ cardFeeAmount: kept.total, cardFeeLines: keptLines }, 2)).toBe("2.90");

    // The airline card's price: the Amadeus fee alone, kept whole; no quote, no line.
    expect(cardFeeLinesFor("net", refundable, 2)).toEqual([
      { source: "amadeus", ruleId: null, amount: "1.20", refundable: false },
    ]);
    expect(cardFeeLinesFor("markup_rules", undefined, 2)).toEqual([]);
  });

  it("[FIX-W28-CANCEL AC2] keeps the whole fee of a payment without lines, and never an Amadeus line marked refundable", () => {
    // Payments of before tenant migration 0004 have no line: nothing is refundable.
    expect(keptCardFeeOf({ cardFeeAmount: "3.65", cardFeeLines: [] }, 2)).toBe("3.65");
    expect(keptCardFeeOf({ cardFeeAmount: "3.65" }, 2)).toBe("3.65");
    expect(
      keptCardFeeOf(
        {
          cardFeeAmount: "3.65",
          cardFeeLines: [
            { source: "amadeus", ruleId: null, amount: "1.20", refundable: true },
            { source: "fee_rule", ruleId: "fee_x", amount: "not money", refundable: true },
            "a line that cannot be read",
          ],
        },
        2,
      ),
    ).toBe("3.65");
    // Never below zero, in the currency's minor units.
    expect(
      keptCardFeeOf(
        {
          cardFeeAmount: "2",
          cardFeeLines: [{ source: "fee_rule", ruleId: "f", amount: "5", refundable: true }],
        },
        0,
      ),
    ).toBe("0");
    expect(keptCardFeeOf({ cardFeeAmount: "0" }, 2)).toBe("0.00");
  });
});

/** The engine over `adapters`, by supplier, with no hook bound: a supplier without an adapter is unknown (OBE-131). */
function engineOver(adapters: Readonly<Record<string, RegisteredAdapter>>): SupplyEngine {
  const directory: SourceDirectory = {
    sources: vi.fn(() => Promise.resolve({ sources: [], notOn: [] })),
    adapter: (supplier: string) => {
      const adapter = adapters[supplier];
      if (adapter === undefined) {
        throw new UnknownSupplierError(supplier);
      }
      return adapter;
    },
  };
  return new SupplyEngine(directory, [], { setContext: vi.fn(), error: vi.fn() } as unknown as PinoLogger);
}

/** The Amadeus adapter over a client double whose Flight Offers Price answers `answer`, or throws it when an error. */
function amadeusWith(answer: unknown): {
  adapter: AmadeusAdapter;
  quoteAirOffers: ReturnType<typeof vi.fn>;
} {
  const quoteAirOffers = vi.fn(() =>
    answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ body: answer, call: {} }),
  );
  return { adapter: new AmadeusAdapter({ quoteAirOffers } as unknown as AmadeusClient), quoteAirOffers };
}

const FEE_LINE: FeeLine = {
  ruleId: "fee_all",
  feeType: "payment_card",
  label: "Card fee",
  refundable: false,
  extraRef: null,
  appliesPer: "booking",
  units: 1,
  fixedApplied: true,
  capped: null,
  amount: "1.70",
};

describe("the quote", () => {
  const hint = { brand: "VISA", bin: "424242" };
  const plan = (pricedOfferFee: string | undefined, supplier = "amadeus"): CardFeePlan => ({
    supplier,
    hint,
    currency: "EUR",
    minorUnits: 2,
    feeLines: [FEE_LINE],
    pricedOfferFee,
    query: {
      offers: [{ supplierOfferRef: "2", payload: PAYLOAD, grandTotal: "98.47" }],
      card: hint,
      currency: "EUR",
      minorUnits: 2,
      forceClass: false,
    },
    searchId: "srch_01JA4CE5H8K1M4P7R0T3V6Y9B2",
  });
  const ctx = {
    tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2",
    environment: "test" as const,
    requestId: "req-1",
  };

  function feesWith(answer: unknown): { fees: CardFees; quoteAirOffers: ReturnType<typeof vi.fn> } {
    const { adapter, quoteAirOffers } = amadeusWith(answer);
    const fees = new CardFees(
      engineOver({ amadeus: adapter }),
      {} as RulesRepository,
      {} as PaymentsRepository,
    );
    return { fees, quoteAirOffers };
  }

  it("takes the priced offer's fee without calling Amadeus", async () => {
    const { fees, quoteAirOffers } = feesWith({});

    const quote = await fees.quote(ctx, plan("1.20"), "checkout.updatePayment");

    expect(quote).toEqual({
      brand: "VISA",
      bin: "424242",
      supplierFee: "1.20",
      feeLines: plan("1.20").feeLines,
      total: "2.90",
      source: "priced_offer",
    });
    expect(quoteAirOffers).not.toHaveBeenCalled();
  });

  it("quotes the fee with Flight Offers Price (include=credit-card-fees) when the priced offer has none", async () => {
    const { fees, quoteAirOffers } = feesWith({
      data: { flightOffers: [PAYLOAD] },
      included: {
        "credit-card-fees": { "1": { brand: "VISA", amount: "1.20", currency: "EUR", flightOfferId: "2" } },
      },
    });

    const quote = await fees.quote(ctx, plan(undefined), "checkout.updatePayment");

    expect([quote.supplierFee, quote.total, quote.source]).toEqual(["1.20", "2.90", "supplier_quote"]);
    // Today's request through the engine and the adapter, byte for byte (OBE-131 step 5): the confirmed offers
    // verbatim, the hint's brand and BIN as an integer, the offers' Amadeus ids, `include=credit-card-fees`.
    const sent = {
      body: {
        data: {
          type: "flight-offers-pricing",
          flightOffers: [PAYLOAD],
          payments: [{ brand: "VISA", binNumber: 424242, flightOfferIds: ["2"] }],
        },
      },
      query: { include: ["credit-card-fees"], forceClass: false },
    };
    expect(quoteAirOffers).toHaveBeenCalledWith(
      { ...ctx, operation: "checkout.updatePayment", searchId: "srch_01JA4CE5H8K1M4P7R0T3V6Y9B2" },
      sent,
    );
    expect(quoteAirOffers).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(quoteAirOffers.mock.calls[0]?.[1])).toBe(JSON.stringify(sent));
  });

  it("answers 409 PRICE_CHANGED when the fare moved, and 502 for a fee it cannot read", async () => {
    const raised = {
      ...(PAYLOAD as Record<string, unknown>),
      price: { currency: "EUR", grandTotal: "120.00" },
    };
    const moved = feesWith({ data: { flightOffers: [raised] }, included: {} }).fees;
    const unreadable = feesWith({
      data: { flightOffers: [PAYLOAD] },
      included: {
        "credit-card-fees": { "1": { brand: "VISA", amount: "1.20", currency: "USD", flightOfferId: "2" } },
      },
    }).fees;

    await expect(moved.quote(ctx, plan(undefined), "checkout.updatePayment")).rejects.toMatchObject({
      code: "PRICE_CHANGED",
      details: { reason: "fare_changed" },
    });
    const error = await unreadable
      .quote(ctx, plan(undefined), "checkout.updatePayment")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe("SUPPLIER_ERROR");
  });

  it("answers the client's own error of a failed call, as before the engine (OBE-131)", async () => {
    for (const code of ["SOLD_OUT", "SUPPLIER_TIMEOUT", "SUPPLIER_REJECTED"] as const) {
      const failure = new AppError(code);
      const { fees } = feesWith(failure);

      await expect(fees.quote(ctx, plan(undefined), "checkout.createPayment")).rejects.toBe(failure);
    }
    const defect = new TypeError("not the client's");
    await expect(feesWith(defect).fees.quote(ctx, plan(undefined), "checkout.createPayment")).rejects.toBe(
      defect,
    );
  });
});

describe("the card-fee quote as a capability (OBE-131)", () => {
  const hint = { brand: "VISA", bin: "424242" };
  const ctx = {
    tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2",
    environment: "test" as const,
    requestId: "req-1",
  };
  /** A plan of the fake source: its one offer, the OTA's 1.70 line, in EUR or in a currency without minor units. */
  const plan = (fake: FakeAdapter, pricedOfferFee?: string, minorUnits = 2): CardFeePlan => ({
    supplier: fake.supplier,
    hint,
    currency: "EUR",
    minorUnits,
    feeLines: [FEE_LINE],
    pricedOfferFee,
    query: {
      offers: [{ supplierOfferRef: "fake-1", payload: { supplier: fake.supplier }, grandTotal: "400.00" }],
      card: hint,
      currency: "EUR",
      minorUnits,
      forceClass: false,
    },
    searchId: "srch_01JA4CE5H8K1M4P7R0T3V6Y9B2",
  });
  /** `CardFees` over the engine of the fake alone. */
  function feesOver(fake: FakeAdapter): { fees: CardFees; engine: SupplyEngine } {
    const engine = engineOver({ [fake.supplier]: fake });
    return { fees: new CardFees(engine, {} as RulesRepository, {} as PaymentsRepository), engine };
  }

  it("skips the step for a source without it: no adapter call, a supplier fee of zero, the OTA's lines alone", async () => {
    const fake = new FakeAdapter({ capabilities: { cardFeeQuote: false } }).scriptCardFeeQuote({
      outcome: "priced",
      fee: "9.99",
    });
    const { fees, engine } = feesOver(fake);
    const asked = vi.spyOn(engine, "capabilitiesOf");
    const quoted = vi.spyOn(engine, "quoteCardFee");

    const quote = await fees.quote(ctx, plan(fake), "checkout.updatePayment");

    expect(quote).toEqual({
      brand: "VISA",
      bin: "424242",
      supplierFee: "0.00",
      feeLines: [FEE_LINE],
      total: "1.70",
      source: "skipped",
    });
    expect(asked.mock.calls).toEqual([[{ supplier: FAKE_SUPPLIER }]]);
    expect(quoted).not.toHaveBeenCalled();
    expect(fake.calls).toEqual([]);
    // In the currency's minor units, and whatever fee the priced offer holds.
    expect(await fees.quote(ctx, plan(fake, undefined, 0), "checkout.createPayment")).toMatchObject({
      supplierFee: "0",
      source: "skipped",
    });
    expect(await fees.quote(ctx, plan(fake, "1.20"), "checkout.createPayment")).toMatchObject({
      supplierFee: "0.00",
      total: "1.70",
      source: "skipped",
    });
    expect(fake.calls).toEqual([]);
  });

  it("[OBE-219] still stores the supplier's line of a skipped quote as `amadeus` with a zero amount", async () => {
    const fake = new FakeAdapter({ capabilities: { cardFeeQuote: false } });
    const { fees } = feesOver(fake);

    const quote = await fees.quote(ctx, plan(fake), "checkout.createPayment");

    expect(quote.source).toBe("skipped");
    // The stored value keeps its name (data-model.md §3.8): stored payments and the refund rule read as before.
    expect(cardFeeLinesFor("markup_rules", quote, 2)).toEqual([
      { source: "amadeus", ruleId: null, amount: "0.00", refundable: false },
      { source: "fee_rule", ruleId: "fee_all", amount: "1.70", refundable: false },
    ]);
    expect(cardFeeLinesFor("net", quote, 2)).toEqual([
      { source: "amadeus", ruleId: null, amount: "0.00", refundable: false },
    ]);
    expect(fake.calls).toEqual([]);
  });

  it("with it, quotes the fee through the engine with the plan's query and the call's ids", async () => {
    const fake = new FakeAdapter().scriptCardFeeQuote({ outcome: "priced", fee: "2.25" });
    const { fees } = feesOver(fake);
    const planned = plan(fake);

    const quote = await fees.quote(ctx, planned, "checkout.updatePayment");

    expect([quote.supplierFee, quote.total, quote.source]).toEqual(["2.25", "3.95", "supplier_quote"]);
    const calls = fake.callsOf("cardFeeQuote.send");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).toBe(planned.query);
    expect(calls[0]?.context).toEqual({
      ...ctx,
      operation: "checkout.updatePayment",
      searchId: "srch_01JA4CE5H8K1M4P7R0T3V6Y9B2",
      signal: expect.any(AbortSignal) as unknown,
    });
    expect(calls[0]?.context.signal.aborted).toBe(false);
  });

  it("with it, takes a fee that the priced offer holds without a call", async () => {
    const fake = new FakeAdapter();
    const { fees } = feesOver(fake);

    expect(await fees.quote(ctx, plan(fake, "1.20"), "checkout.updatePayment")).toMatchObject({
      supplierFee: "1.20",
      total: "2.90",
      source: "priced_offer",
    });
    expect(fake.calls).toEqual([]);
  });

  it("answers the error of each outcome but priced", async () => {
    for (const step of [
      { outcome: "sold_out" as const, error: new AppError("SOLD_OUT") },
      { outcome: "refused" as const, error: new AppError("PRICE_CHANGED") },
      { outcome: "unavailable" as const, error: new AppError("SUPPLIER_ERROR") },
    ]) {
      const fake = new FakeAdapter().scriptCardFeeQuote(step);
      const { fees } = feesOver(fake);

      await expect(fees.quote(ctx, plan(fake), "checkout.createPayment")).rejects.toBe(step.error);
      expect(fake.callsOf("cardFeeQuote.send").map((call) => call.outcome)).toEqual([step.outcome]);
    }
  });
});

const OFFER_ID = "off_01JA4CE5H8K1M4P7R0T3V6Y9B2";

describe("the plan's reading of the priced offer", () => {
  /** A stored priced offer of `supplier`: the recorded pricing answer with a pricing snapshot of its one offer. */
  function pricedOf(supplier: string): CheckoutPricedOffer {
    const response = {
      ...PRICED.body,
      velexis: {
        version: 1,
        searchId: "srch_01JA4CE5H8K1M4P7R0T3V6Y9B2",
        resultsTotal: "98.47",
        minorUnits: 2,
        offers: [{ offerId: "off_01JA4CE5H8K1M4P7R0T3V6Y9B2", amadeusOfferId: OFFER.supplierOfferRef }],
        feeLines: [],
        optionIds: {},
        loads: {},
      },
    };
    return { row: { supplier, response }, minorUnits: 2, pricedOffer: {} } as unknown as CheckoutPricedOffer;
  }

  it("reads the offers through the reader of the priced offer's supplier, and refuses the fake supplier [OBE-118 AC1]", async () => {
    const fees = new CardFees(
      {} as SupplyEngine,
      {} as RulesRepository,
      {
        airportCountries: vi.fn(() => Promise.reject(new Error("the countries"))),
      } as unknown as PaymentsRepository,
    );
    const prepare = (supplier: string): Promise<unknown> =>
      fees.prepare({} as never, pricedOf(supplier), { brand: "VISA" }, "98.47", AT);
    // An Amadeus priced offer reads its offers and goes on to the airports' countries.
    await expect(prepare("amadeus")).rejects.toThrow("the countries");
    // The fake's priced offer holds an Amadeus answer that the Amadeus reader would read: only the dispatch refuses it.
    await expect(prepare(FAKE_SUPPLIER)).rejects.toThrow('no offer reader reads the supplier "fake"');
  });

  it("reads the stored answer by the priced offer's supplier, and gives the plan that supplier [OBE-119 AC1]", async () => {
    const fees = new CardFees(
      {} as SupplyEngine,
      {
        loadActiveRules: vi.fn(() => Promise.resolve({ markupRules: [], feeRules: [], invalidRules: [] })),
      } as never,
      {
        airportCountries: vi.fn(() => Promise.resolve(new Map(Object.entries(COUNTRIES)))),
        offerSources: vi.fn(() => Promise.resolve(new Map([[OFFER_ID, "GDS"]]))),
      } as never,
    );
    const stored = pricedOf("other");
    const response = stored.row.response as Record<string, Record<string, unknown>>;
    const priced = {
      ...stored,
      row: {
        ...stored.row,
        response: { ...response, velexis: { ...response["velexis"], channel: "storefront" } },
      },
    };
    lookUp.asked.length = 0;

    const plan = await fees.prepare(
      {} as never,
      {
        ...priced,
        pricedOffer: { creditCardFees: [], offerIds: ["off_01JA4CE5H8K1M4P7R0T3V6Y9B2"] },
      } as never,
      { brand: "VISA" },
      "98.47",
      AT,
    );

    expect(plan.supplier).toBe("other");
    expect(plan.query.offers.map((offer) => offer.supplierOfferRef)).toEqual([OFFER.supplierOfferRef]);
    expect(lookUp.asked).toEqual(["other"]);
    // OBE-131: the query holds each answered offer verbatim with its priced grand total, and the hint.
    expect(plan.query.offers).toEqual([
      { supplierOfferRef: OFFER.supplierOfferRef, payload: PAYLOAD, grandTotal: OFFER.price.grandTotal },
    ]);
    expect(plan.query.card).toEqual({ brand: "VISA" });
  });

  it("asks the source's quote at each offer's priced grand total, not its total before fees (OBE-131)", async () => {
    const fees = new CardFees(
      {} as SupplyEngine,
      {
        loadActiveRules: vi.fn(() => Promise.resolve({ markupRules: [], feeRules: [], invalidRules: [] })),
      } as never,
      {
        airportCountries: vi.fn(() => Promise.resolve(new Map(Object.entries(COUNTRIES)))),
        offerSources: vi.fn(() => Promise.resolve(new Map([[OFFER_ID, "GDS"]]))),
      } as never,
    );
    const stored = pricedOf("amadeus");
    const response = stored.row.response as Record<string, Record<string, unknown>>;
    // The offer with a ticketing fee: its grand total is above its total.
    const withFee = {
      ...(PAYLOAD as Record<string, unknown>),
      price: { currency: "EUR", total: "98.47", base: "56.00", fees: [], grandTotal: "101.47" },
    };
    const priced = {
      ...stored,
      row: {
        ...stored.row,
        currency: "EUR",
        forceClass: true,
        response: {
          ...response,
          data: { ...response["data"], flightOffers: [withFee] },
          velexis: { ...response["velexis"], channel: "storefront" },
        },
      },
      pricedOffer: { creditCardFees: [], offerIds: ["off_01JA4CE5H8K1M4P7R0T3V6Y9B2"] },
    };

    const plan = await fees.prepare(
      {} as never,
      priced as never,
      { brand: "VISA", bin: "424242" },
      "98.47",
      AT,
    );

    expect(plan.query).toEqual({
      offers: [{ supplierOfferRef: OFFER.supplierOfferRef, payload: withFee, grandTotal: "101.47" }],
      card: { brand: "VISA", bin: "424242" },
      currency: "EUR",
      minorUnits: 2,
      forceClass: true,
    });
  });

  describe("the payment_card rules by the stored content type (OBE-219)", () => {
    /** The rule of 1 % plus 0.50 EUR, for every brand, scoped to the content types `sources`. */
    const scoped = (id: string, sources: string[]): FeeRule => ({
      ...cardRule(id, "1.0000", "0.50"),
      scope: { sources },
    });

    /**
     * The plan of a stored priced offer whose one offer reads as `answered` in its answer and whose row stores
     * `stored` (`undefined`: no row), with `rules`; the repository's read and its ids.
     */
    async function planOf(
      rules: readonly FeeRule[],
      stored: string | undefined,
      answered = "GDS",
      supplyId: string | null = "sup_01JA4CE5H8K1M4P7R0T3V6Y9B2",
    ): Promise<{ plan: CardFeePlan; offerSources: ReturnType<typeof vi.fn> }> {
      const offerSources = vi.fn(() =>
        Promise.resolve(new Map(stored === undefined ? [] : [[OFFER_ID, stored]])),
      );
      const fees = new CardFees(
        {} as SupplyEngine,
        {
          loadActiveRules: vi.fn(() =>
            Promise.resolve({ markupRules: [], feeRules: rules, invalidRules: [] }),
          ),
        } as never,
        {
          airportCountries: vi.fn(() => Promise.resolve(new Map(Object.entries(COUNTRIES)))),
          offerSources,
        } as never,
      );
      const stub = pricedOf("amadeus");
      const response = stub.row.response as Record<string, Record<string, unknown>>;
      const plan = await fees.prepare(
        {} as never,
        {
          ...stub,
          row: {
            ...stub.row,
            supplyId,
            currency: "EUR",
            response: {
              ...response,
              data: {
                ...response["data"],
                flightOffers: [{ ...(PAYLOAD as Record<string, unknown>), source: answered }],
              },
              velexis: { ...response["velexis"], channel: "storefront" },
            },
          },
          pricedOffer: { creditCardFees: [], offerIds: [OFFER_ID] },
        } as never,
        { brand: "VISA" },
        "120.00",
        AT,
      );
      return { plan, offerSources };
    }

    it("matches a rule scoped to LCC for a Velexis source's offer whose row stores LCC", async () => {
      const { plan, offerSources } = await planOf([scoped("fee_lcc", ["LCC"])], "LCC");

      expect(plan.feeLines.map((line) => [line.ruleId, line.amount])).toEqual([["fee_lcc", "1.70"]]);
      // One read, in the caller's transaction, of the snapshot's offer ids.
      expect(offerSources.mock.calls).toEqual([[{}, [OFFER_ID]]]);
    });

    it("matches by the stored value, never by the answer's", async () => {
      // The answer says NDC, the row stores GDS: the NDC rule does not match, the GDS rule does.
      expect((await planOf([scoped("fee_ndc", ["NDC"])], "GDS", "NDC")).plan.feeLines).toEqual([]);
      expect(
        (await planOf([scoped("fee_gds", ["GDS"])], "GDS", "NDC")).plan.feeLines.map((line) => line.ruleId),
      ).toEqual(["fee_gds"]);
      // Without a stored value of the seven the answer's value is taken, as the priced offer's own pricing does.
      expect(
        (await planOf([scoped("fee_ndc", ["NDC"])], undefined, "NDC")).plan.feeLines.map(
          (line) => line.ruleId,
        ),
      ).toEqual(["fee_ndc"]);
      expect(
        (await planOf([scoped("fee_ndc", ["NDC"])], "unknown", "NDC")).plan.feeLines.map(
          (line) => line.ruleId,
        ),
      ).toEqual(["fee_ndc"]);
    });

    it("gives an Amadeus offer of an OTA's own source the same fee lines as before", async () => {
      const rules = [
        scoped("fee_gds", ["GDS"]),
        scoped("fee_lcc", ["LCC"]),
        cardRule("fee_amex", "3.0000", "0.00", ["AMERICAN_EXPRESS"], 10),
      ];
      // Before: the engine input of the answer's offers alone.
      const before = priceOffer(pricingInputOfOffers([OFFER], CONTEXT)!, [], rules, {
        kind: "payment_card",
        cardBrand: "VISA",
        baseAmount: "120.00",
      }).feeLines;

      const { plan } = await planOf(rules, "GDS", "GDS", null);

      expect(plan.feeLines).toEqual(before);
      expect(plan.feeLines.map((line) => line.ruleId)).toEqual(["fee_gds"]);
    });
  });
});

describe("the quote's reading of its answer (OBE-119)", () => {
  it("reads it with the adapter of the plan's supplier, the priced offer's [OBE-119 AC1]", async () => {
    const answer = {
      data: { flightOffers: [PAYLOAD] },
      included: {
        "credit-card-fees": {
          "1": { brand: "VISA", amount: "1.20", currency: "EUR", flightOfferId: OFFER.supplierOfferRef },
        },
      },
    };
    // The made-up supplier `other` is served by the Amadeus adapter, as the look-up above reads it with the Amadeus
    // readers; the fake has no adapter here.
    const { adapter, quoteAirOffers } = amadeusWith(answer);
    const fees = new CardFees(
      engineOver({ other: adapter }),
      {} as RulesRepository,
      {} as PaymentsRepository,
    );
    const plan = (supplier: string): CardFeePlan => ({
      supplier,
      hint: { brand: "VISA" },
      currency: "EUR",
      minorUnits: 2,
      feeLines: [],
      pricedOfferFee: undefined,
      query: {
        offers: [
          { supplierOfferRef: OFFER.supplierOfferRef, payload: PAYLOAD, grandTotal: OFFER.price.grandTotal },
        ],
        card: { brand: "VISA" },
        currency: "EUR",
        minorUnits: 2,
        forceClass: false,
      },
      searchId: "srch_01JA4CE5H8K1M4P7R0T3V6Y9B2",
    });
    const ctx = {
      tenantId: "ten_01JA4CE5H8K1M4P7R0T3V6Y9B2",
      environment: "test" as const,
      requestId: "req-1",
    };
    lookUp.asked.length = 0;

    const quote = await fees.quote(ctx, plan("other"), "checkout.updatePayment");

    expect([quote.supplierFee, quote.source]).toEqual(["1.20", "supplier_quote"]);
    expect(quoteAirOffers).toHaveBeenCalledTimes(1);
    // The adapter reads its own answer: the readers' look-up is not asked any more (OBE-131).
    expect(lookUp.asked).toEqual([]);
    await expect(fees.quote(ctx, plan(FAKE_SUPPLIER), "checkout.updatePayment")).rejects.toThrow(
      'No supplier adapter is registered for the row\'s source "fake"',
    );
    expect(quoteAirOffers).toHaveBeenCalledTimes(1);
  });
});
