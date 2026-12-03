// The decisions of the booking orchestrator (OBE-042, booking-orchestrator.service.ts and order-recorder.ts) that do
// not need a service: how a Flight Create Orders failure is classified (refused → void, not sent → keep the
// authorisation, unknown → pending; OADR-0003), what the client is answered, how a created order is read, which
// booking and ticketing status its tickets give for each ticketing policy, the ticketing deadline and the segments
// recorded. The Amadeus errors are the client's own (error-mapper.ts), the answers the Amadeus stub's synthetic
// fixtures. The flow itself, with PostgreSQL, Redis, the stub and the fake Stripe API, is test/integration/bookings.
// 2026-11-29 (OBE-119): a priced offer's answers are read by the priced-offer reader of its supplier, and its offers
// matched by their supplier offer reference; the look-up of src/supply/readers is spied here, its made-up supplier
// `other` answered with the Amadeus readers, so a test shows which supplier each read asked for.
// 2026-12-01 (OBE-130): the re-price with the checkout's extras goes through the engine's price with selections, so the
// orchestrator's constructor takes the engine (ruling T: the positional harnesses below gain it, and OBE-119's test of
// `repriceWithExtras` runs it on the Amadeus adapter with its stub client instead of the client); the fake source shows
// the fall-back to the flights alone for a refused extra and the source's error as Price answers it otherwise.
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import {
  amadeusFixtureBody,
  buildCreatedOrderBody,
  buildOrderRequestInput,
} from "../../test/builders/bookings";
import { FAKE_SUPPLIER, FakeAdapter } from "../../test/supply/fake-adapter";
import { AmadeusAdapter } from "../supply/adapters/amadeus/amadeus.adapter";
import { NO_HOOK_BINDINGS, SupplyEngine } from "../supply/engine";
import { UnknownSupplierError, type RegisteredAdapter } from "../supply/registry/supply-registry";
import { AmadeusCallError, mapAmadeusError } from "../supply/adapters/amadeus/error-mapper";
import { SensitiveCard } from "../payments/airline-card/sensitive-card";
import type { ParsedOffer } from "../shopping/offers.mapper";
import { parseOffer } from "../supply/adapters/amadeus/offer-reader";
import type { CheckoutPricedOffer } from "../shopping/priced-offers.service";
import { AMADEUS_SUPPLIER } from "../supply/readers";
import {
  airlineCardDeclined,
  airlineCardOrderBody,
  BookingOrchestrator,
  CAPTURE_RETRY_DELAY_MS,
  confirmedOffersOf,
  createFailureKind,
  isAirlineCard,
  notSentAnswer,
  PAYMENT_JOBS,
  reconciledFailure,
  redactedAirlineCardOrderBody,
  REPRICE_AFTER_MS,
  rejectionAnswer,
  sellingPartsOf,
  supplierWarnings,
} from "./booking-orchestrator.service";
import type { RequestTenant } from "../tenancy/tenant-context";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import type * as Readers from "../supply/readers";
import { SNAPSHOT_KEY } from "../shopping/priced-offers.mapper";
import { buildCreateOrderRequest } from "./order-request.builder";
import {
  deadlineLocalOf,
  FIRST_TICKETING_RETRY_MS,
  lastTicketingDateOf,
  readCreatedOrder,
  segmentPlansOf,
  ticketCoverage,
  ticketingMessageOf,
  ticketingStateOf,
  ticketsOf,
  type Warning,
} from "./order-recorder";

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

/** The client's error for an Amadeus 4xx with these issue codes (Flight Create Orders), on the OTA's own credentials. */
const httpError = (status: number, ...codes: number[]): AppError =>
  mapAmadeusError(
    "createFlightOrders",
    {
      kind: "http",
      status,
      issues: codes.map((code) => ({ status, code, title: `CODE ${code}` })),
    },
    // OBE-151: the issue comes with the OTA's own credentials only, so these tests of it are of an own source.
    "tenant",
  );

const offerOf = (body: Record<string, unknown>): ParsedOffer => {
  const data = body["data"] as { flightOffers: unknown[] };
  const parsed = parseOffer(data.flightOffers[0]);
  if (parsed === undefined) {
    throw new Error("the fixture's offer does not parse");
  }
  return parsed;
};

describe("a failed Flight Create Orders", () => {
  // OADR-0003 (FIX-W22): only an Amadeus 4xx business refusal proves that no order was created. An Amadeus 5xx (141
  // SYSTEM ERROR included) and a 502 or 503 were counted as a refusal and as "not sent" before; they are unknown now.
  it("[OBE-042 AC2] counts an Amadeus 4xx business refusal as refused: the authorisation is voided", () => {
    for (const error of [
      httpError(400, 34651),
      httpError(400, 37200),
      httpError(400, 4926),
      httpError(400, 9112),
      httpError(400, 2552),
      httpError(400),
      httpError(404),
    ]) {
      expect([error.code, createFailureKind(error)]).toEqual([error.code, "rejected"]);
    }
  });

  it("[FIX-W22 AC4] counts every answer that does not prove a refusal as unknown: the order may exist, the booking stays pending", () => {
    for (const error of [
      mapAmadeusError("createFlightOrders", { kind: "timeout" }),
      mapAmadeusError("createFlightOrders", { kind: "network", code: "ECONNRESET" }),
      mapAmadeusError("createFlightOrders", { kind: "network", code: "UND_ERR_SOCKET" }),
      mapAmadeusError("createFlightOrders", { kind: "network" }),
      httpError(504),
      httpError(500, 141),
      httpError(500),
      httpError(502),
      httpError(503),
      // A 2xx whose body is not JSON, and a status Amadeus never gives: the request was received.
      httpError(201),
      httpError(302),
    ]) {
      expect([error.code, createFailureKind(error)]).toEqual([error.code, "unknown"]);
    }
  });

  it("counts what never reached the order, or was refused before it was processed, as not sent: the authorisation is kept", () => {
    const tokenTimeout = new AppError("SUPPLIER_TIMEOUT", { cause: new Error("token request failed") });
    for (const error of [
      mapAmadeusError("createFlightOrders", { kind: "network", code: "ECONNREFUSED" }),
      mapAmadeusError("createFlightOrders", { kind: "network", code: "ENOTFOUND" }),
      httpError(429),
      httpError(401),
      httpError(403),
      tokenTimeout,
      new AppError("RATE_LIMITED"),
      new AppError("SERVICE_UNAVAILABLE"),
      new AppError("SUPPLIER_NOT_CONFIGURED"),
      new TypeError("a bug before the call"),
    ]) {
      expect(createFailureKind(error)).toBe("not_sent");
    }
    expect(new AmadeusCallError("createFlightOrders", { kind: "timeout" }).outcome).toBe("timeout");
  });

  it("[OBE-042 AC2] answers 409 SOLD_OUT, 422 TRAVELER_DATA_INVALID and 502 TICKETING_FAILED as Amadeus gave them, any other refusal as 502 SUPPLIER_ERROR", () => {
    const priceDetails = { oldPrice: { amount: "98.47", currency: "EUR" }, pricedOfferId: "pro_x" };
    const soldOut = httpError(400, 34651);
    expect(rejectionAnswer(soldOut, priceDetails)).toBe(soldOut);
    const travellers = mapAmadeusError("createFlightOrders", {
      kind: "http",
      status: 400,
      issues: [{ status: 400, code: 4926, source: { pointer: "/data/travelers/0/documents/0/number" } }],
    });
    expect(rejectionAnswer(travellers, priceDetails)).toMatchObject({
      code: "TRAVELER_DATA_INVALID",
      fieldErrors: [{ path: "/travelers/0/documents/0/number", code: "invalid" }],
    });
    expect(rejectionAnswer(httpError(400, 9112), priceDetails).code).toBe("TICKETING_FAILED");
    const price = rejectionAnswer(httpError(400, 37200), priceDetails);
    expect(price).toMatchObject({ code: "PRICE_CHANGED", details: priceDetails });
    const rejected = rejectionAnswer(httpError(400, 4926), priceDetails);
    expect(rejected).toMatchObject({ code: "SUPPLIER_ERROR", supplier: { provider: "amadeus", code: 4926 } });
    expect(rejectionAnswer(httpError(400, 2552), priceDetails).code).toBe("SUPPLIER_ERROR");
  });

  it("answers what was not sent in the operation's codes: a timeout before the order is 503, an office 424", () => {
    const tokenTimeout = new AppError("SUPPLIER_TIMEOUT", { cause: new Error("token request failed") });
    expect(notSentAnswer(tokenTimeout)).toMatchObject({ code: "SUPPLIER_UNAVAILABLE", cause: tokenTimeout });
    expect(notSentAnswer(new AppError("OFFICE_NOT_ALLOWED"))).toMatchObject({
      code: "SUPPLIER_NOT_CONFIGURED",
    });
    expect(notSentAnswer(httpError(400))).toMatchObject({ code: "SUPPLIER_ERROR" });
    const unavailable = httpError(503);
    expect(notSentAnswer(unavailable)).toBe(unavailable);
    const bug = new TypeError("a bug");
    expect(notSentAnswer(bug)).toBe(bug);
  });
});

describe("the created order", () => {
  it("[OBE-042 AC1] reads the id, the record locator, the offers, the travellers, the tickets and the warnings", () => {
    const body = buildCreatedOrderBody({
      tickets: "full",
      recordLocator: "AB12CD",
      warnings: [{ status: 200, code: 9112, title: "TICKETING" }],
    });

    const order = readCreatedOrder(body);

    expect(order).toMatchObject({
      records: [{ reference: "AB12CD", originSystemCode: "GDS", flightOfferId: "2" }],
      queuingOfficeId: "NCE1A0955",
      travelerIds: ["1"],
      tickets: [{ documentType: "ETICKET", documentStatus: "ISSUED", travelerId: "1", segmentIds: ["3"] }],
      warnings: [{ code: 9112, title: "TICKETING" }],
    });
    expect(order?.id).toBe((body["data"] as { id: string }).id);
    expect(order?.offers.map((offer) => offer.supplierOfferRef)).toEqual(["2"]);
  });

  it("is unreadable without an id, a record locator of the stored form or readable offers", () => {
    const withoutId = buildCreatedOrderBody();
    delete (withoutId["data"] as Record<string, unknown>)["id"];
    const badLocator = buildCreatedOrderBody({ recordLocator: "ab-12" });
    const badOffer = buildCreatedOrderBody();
    (badOffer["data"] as Record<string, unknown>)["flightOffers"] = [{ id: "2" }];
    const noOffer = buildCreatedOrderBody();
    (noOffer["data"] as Record<string, unknown>)["flightOffers"] = [];

    for (const body of [withoutId, badLocator, badOffer, noOffer, {}, null, "text"]) {
      expect(readCreatedOrder(body)).toBeUndefined();
    }
  });

  it("reads an Amadeus answer for its caller's Amadeus supplier, and refuses the fake supplier's [OBE-118 AC1]", () => {
    const body = buildCreatedOrderBody({ recordLocator: "AB12CD" });
    expect(readCreatedOrder(body, AMADEUS_SUPPLIER)?.records[0]?.reference).toBe("AB12CD");
    expect(() => readCreatedOrder(body, FAKE_SUPPLIER)).toThrow(
      'the data of the supplier "fake" is not read as Amadeus data',
    );
  });

  it("keeps only travel documents with a known type and a ticket number", () => {
    expect(
      ticketsOf({
        tickets: [
          { documentType: "ETICKET", documentNumber: "000-0000000001", travelerId: "1" },
          { documentType: "ETICKET", documentNumber: "not a number", travelerId: "2" },
          { documentType: "BOARDING_PASS", documentNumber: "000-0000000003" },
          { documentType: "EMD", documentNumber: "0001234567890", documentStatus: "VOID" },
        ],
      }).map((ticket) => [
        ticket.documentType,
        ticket.documentNumber,
        ticket.documentStatus,
        ticket.travelerId,
      ]),
    ).toEqual([
      ["ETICKET", "000-0000000001", "ISSUED", "1"],
      ["EMD", "0001234567890", "VOID", null],
    ]);
  });
});

describe("the confirmed offers of a priced offer", () => {
  /** A stored priced offer of `supplier`: the recorded pricing answer with a pricing snapshot of its one offer. */
  function pricedOf(supplier: string): CheckoutPricedOffer {
    const answer = amadeusFixtureBody("flight-offers-price");
    const [offer] = (answer["data"] as { flightOffers: Array<{ id: string }> }).flightOffers;
    const response = {
      ...answer,
      velexis: {
        version: 1,
        searchId: "srch_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
        resultsTotal: "100.00",
        minorUnits: 2,
        offers: [{ offerId: "off_01JA4C8Q2H6K9M3P5S8U1W4Y7A", amadeusOfferId: offer?.id }],
        feeLines: [],
        optionIds: {},
        loads: {},
      },
    };
    return { row: { supplier, response } } as unknown as CheckoutPricedOffer;
  }

  it("reads them through the reader of the priced offer's supplier, and refuses the fake supplier [OBE-118 AC1]", () => {
    expect(confirmedOffersOf(pricedOf("amadeus")).map((entry) => entry.parsed.supplierOfferRef)).toEqual([
      "2",
    ]);
    // The fake's priced offer holds an Amadeus answer that the Amadeus reader would read: only the dispatch refuses it.
    expect(() => confirmedOffersOf(pricedOf(FAKE_SUPPLIER))).toThrow(
      'no offer reader reads the supplier "fake"',
    );
  });

  it("reads the stored answer with the priced-offer reader of the priced offer's supplier [OBE-119 AC1]", () => {
    lookUp.asked.length = 0;
    expect(confirmedOffersOf(pricedOf("other")).map((entry) => entry.parsed.supplierOfferRef)).toEqual(["2"]);
    expect(lookUp.asked).toEqual(["other"]);
  });

  it("matches each snapshot entry by the supplier offer reference, in either snapshot version [OBE-119 AC1, AC2]", () => {
    const priced = pricedOf("amadeus");
    const response = priced.row.response as Record<string, Record<string, unknown>>;
    const data = response["data"] as { flightOffers: Array<Record<string, unknown>> };
    const [offer] = data.flightOffers;
    // Another answered offer first, and an entry for an offer the answer lacks: left out.
    const answered = [{ ...offer, id: "9" }, offer];
    const entries = [
      { offerId: "off_01JA4C8Q2H6K9M3P5S8U1W4Y7B", supplierOfferRef: "7" },
      { offerId: "off_01JA4C8Q2H6K9M3P5S8U1W4Y7A", supplierOfferRef: "2" },
    ];
    const v2 = {
      ...priced,
      row: {
        ...priced.row,
        response: {
          ...response,
          data: { ...data, flightOffers: answered },
          velexis: { ...response["velexis"], version: 2, offers: entries },
        },
      },
    } as unknown as CheckoutPricedOffer;

    expect(confirmedOffersOf(v2).map((entry) => entry.payload)).toEqual([offer]);
    const v1 = {
      ...v2,
      row: {
        ...v2.row,
        response: {
          ...(v2.row.response as object),
          velexis: {
            ...response["velexis"],
            offers: entries.map(({ supplierOfferRef, ...entry }) => ({
              ...entry,
              amadeusOfferId: supplierOfferRef,
            })),
          },
        },
      },
    } as unknown as CheckoutPricedOffer;
    expect(confirmedOffersOf(v1)).toEqual(confirmedOffersOf(v2));
  });
});

describe("the re-price with the checkout's extras (OBE-119)", () => {
  it("reads the answer and its warnings with the priced-offer reader of the base priced offer's supplier [OBE-119 AC1]", async () => {
    const answer = amadeusFixtureBody("flight-offers-price");
    const [offer] = (answer["data"] as { flightOffers: Array<{ id: string }> }).flightOffers;
    const warnings = [{ code: 37200, title: "PRICE DISCREPANCY", status: 200 }];
    const base = {
      row: {
        id: "prc_01JA4H1A3C5E7G9J1L3N5Q7S9U",
        supplier: "other",
        currency: "EUR",
        forceClass: false,
        response: {
          ...answer,
          [SNAPSHOT_KEY]: {
            version: 2,
            searchId: "srch_01JA4H1A3C5E7G9J1L3N5Q7S9U",
            resultsTotal: "98.47",
            minorUnits: 2,
            fareRules: false,
            offers: [{ offerId: "off_01JA4H1A3C5E7G9J1L3N5Q7S9U", supplierOfferRef: offer?.id }],
            feeLines: [],
            optionIds: {},
            loads: {},
          },
        },
      },
      owner: null,
      minorUnits: 2,
      pricedOffer: {},
    };
    const child = {
      priced: { row: { id: "prc_01JA4H1A3C5E7G9J1L3N5Q7S9V" } },
      fareChanged: false,
      extraFeeLines: [],
    };
    const storeServicesPricing = vi.fn(() => Promise.resolve(child));
    const quoteAirOffers = vi.fn(() =>
      Promise.resolve({ body: { ...answer, warnings }, call: { durationMs: 1 } }),
    );
    const unreached = new Proxy(
      {},
      {
        get: (_target, name) => {
          throw new Error(`not reached in this case: ${String(name)}`);
        },
      },
    ) as never;
    const orchestrator = new BookingOrchestrator(
      { run: (work: (trx: unknown) => unknown) => Promise.resolve(work({})) } as never,
      { requestId: () => "req-1" } as never,
      unreached, // callers
      unreached, // requestContext
      unreached, // customers
      unreached, // repository
      unreached, // checkouts
      unreached, // payments
      unreached, // checkoutDocuments
      unreached, // bookingDocuments
      unreached, // recorder
      { forCheckout: vi.fn(() => Promise.resolve(base)), storeServicesPricing } as never,
      unreached, // amadeus: since OBE-130 the price with extras goes through the engine
      unreached, // connections
      // Ruling T (OBE-130): the engine joins the constructor; here over the Amadeus adapter with the stub client.
      engineOf({ other: new AmadeusAdapter({ quoteAirOffers } as never) }),
      unreached, // gateway
      unreached, // staffRecipients
      unreached, // paymentsQueue
      unreached, // bookingsQueue
      unreached, // reconcile
      unreached, // guestAccess
      unreached, // clock
      unreached, // ids
      { setContext: vi.fn(), info: vi.fn(), warn: vi.fn() } as never,
      { get: () => "example.test" } as never,
    );
    lookUp.asked.length = 0;

    const quote = await (
      orchestrator as unknown as {
        repriceWithExtras(
          tenant: unknown,
          ctx: unknown,
          prepared: unknown,
          claim: unknown,
          input: unknown,
          travelers: unknown,
        ): Promise<{ readonly priced: unknown; readonly warnings: unknown; readonly extras: unknown[] }>;
      }
    ).repriceWithExtras(
      { tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U", environment: "test", requestId: "req-1" },
      {},
      { checkout: { basePricedOfferId: base.row.id }, children: { ancillaries: [] } },
      { booking: { id: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U" } },
      {},
      undefined,
    );

    expect(quoteAirOffers).toHaveBeenCalledOnce();
    expect(storeServicesPricing).toHaveBeenCalledOnce();
    expect(quote).toEqual({ priced: child.priced, warnings, extras: [] });
    // The base's stored answer (its offers, checkout/ancillaries.service.ts), then the answer of the call.
    expect(lookUp.asked).toEqual(["other", "other"]);
  });
});

/** The engine over the adapters given by supplier, with no hook bound (OBE-130). */
function engineOf(adapters: Readonly<Record<string, unknown>>): SupplyEngine {
  return new SupplyEngine(
    {
      sources: () => Promise.reject(new Error("the re-price reads no sources")),
      adapter: (supplier: string) => {
        const adapter = adapters[supplier];
        if (adapter === undefined) {
          throw new UnknownSupplierError(supplier);
        }
        return adapter as RegisteredAdapter;
      },
    },
    NO_HOOK_BINDINGS,
    { setContext: vi.fn(), error: vi.fn() } as never,
  );
}

describe("the re-price with the checkout's extras through the engine (OBE-130)", () => {
  const answer = amadeusFixtureBody("flight-offers-price");
  const [offer] = (answer["data"] as { flightOffers: Array<{ id: string }> }).flightOffers;
  /** A base priced offer of the supplier `other` (read with the Amadeus readers), routed to a fake source. */
  const base = {
    row: {
      id: "prc_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      supplier: "other",
      currency: "EUR",
      forceClass: false,
      response: {
        ...answer,
        [SNAPSHOT_KEY]: {
          version: 2,
          searchId: "srch_01JA4H1A3C5E7G9J1L3N5Q7S9U",
          resultsTotal: "98.47",
          minorUnits: 2,
          fareRules: false,
          offers: [{ offerId: "off_01JA4H1A3C5E7G9J1L3N5Q7S9U", supplierOfferRef: offer?.id }],
          feeLines: [],
          optionIds: {},
          loads: {},
        },
      },
    },
    owner: null,
    minorUnits: 2,
    pricedOffer: {},
  };

  function harness() {
    const fake = new FakeAdapter({ supplier: "other" });
    const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const flightsAlone = { current: { row: { id: "prc_flights" } }, warnings: [] };
    const repriceForCheckout = vi.fn(() => Promise.resolve(flightsAlone));
    const unreached = new Proxy(
      {},
      {
        get: (_target, name) => {
          throw new Error(`not reached in this case: ${String(name)}`);
        },
      },
    ) as never;
    const orchestrator = new BookingOrchestrator(
      { run: (work: (trx: unknown) => unknown) => Promise.resolve(work({})) } as never,
      { requestId: () => "req-1" } as never,
      unreached, // callers
      unreached, // requestContext
      unreached, // customers
      unreached, // repository
      unreached, // checkouts
      unreached, // payments
      unreached, // checkoutDocuments
      unreached, // bookingDocuments
      unreached, // recorder
      { forCheckout: vi.fn(() => Promise.resolve(base)), repriceForCheckout } as never,
      unreached, // amadeus
      unreached, // connections
      engineOf({ other: fake }),
      unreached, // gateway
      unreached, // staffRecipients
      unreached, // paymentsQueue
      unreached, // bookingsQueue
      unreached, // reconcile
      unreached, // guestAccess
      unreached, // clock
      unreached, // ids
      logger as never,
      { get: () => "example.test" } as never,
    );
    const failed = new Error("the failed re-price");
    const repriceFailed = vi
      .spyOn(
        orchestrator as unknown as { repriceFailed: (...args: unknown[]) => Promise<unknown> },
        "repriceFailed",
      )
      .mockResolvedValue(failed);
    const run = () =>
      (
        orchestrator as unknown as {
          repriceWithExtras(
            ...args: unknown[]
          ): Promise<{ readonly priced: unknown; readonly extras: unknown[] }>;
        }
      ).repriceWithExtras(
        { tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U", environment: "test", requestId: "req-1" },
        {},
        {
          checkout: { basePricedOfferId: base.row.id },
          priced: { row: { id: "prc_01JA4H1A3C5E7G9J1L3N5Q7S9W" } },
          children: { ancillaries: [] },
        },
        { booking: { id: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U" } },
        {},
        undefined,
      );
    return { fake, run, repriceForCheckout, repriceFailed, failed, flightsAlone, logger };
  }

  it("prices the flights alone when the source refuses an extra, through the engine of the base's source [OBE-130 AC2]", async () => {
    const h = harness();
    h.fake.scriptExtrasPrice({
      outcome: "refused",
      error: new AppError("ANCILLARY_NOT_AVAILABLE", { details: { reason: "rejected_by_airline" } }),
      pricingError: new AppError("SUPPLIER_REJECTED"),
    });

    const quote = await h.run();

    expect(quote.priced).toBe(h.flightsAlone.current);
    expect(h.repriceForCheckout).toHaveBeenCalledOnce();
    expect(h.repriceFailed).not.toHaveBeenCalled();
    const [call] = h.fake.callsOf("extras.price");
    expect(call?.context).toMatchObject({
      operation: "checkout.complete",
      bookingId: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    });
    // The airline's refusal is logged as before the engine, with the booking and the number of extras only.
    expect(h.logger.warn).toHaveBeenCalledOnce();
    expect(h.logger.warn).toHaveBeenCalledWith(
      { bookingId: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U", extras: 0 },
      "bookings.extras_refused",
    );
  });

  it("prices the flights alone without the refusal's log line for an extra the stored offers cannot carry [OBE-130]", async () => {
    const h = harness();
    h.fake.scriptExtrasPrice({
      outcome: "refused",
      error: new AppError("ANCILLARY_NOT_AVAILABLE", {
        details: { selectionIndex: 0, reason: "not_bookable_for_segment" },
      }),
    });

    const quote = await h.run();

    expect(quote.priced).toBe(h.flightsAlone.current);
    expect(h.repriceForCheckout).toHaveBeenCalledOnce();
    expect(h.repriceFailed).not.toHaveBeenCalled();
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  it("answers any other failure as a failed re-price of the flights, with the source's error as Price answers it [OBE-130]", async () => {
    const h = harness();
    const pricingError = new AppError("TRAVELER_DATA_INVALID");
    h.fake.scriptExtrasPrice({ outcome: "refused", error: new AppError("SUPPLIER_ERROR"), pricingError });

    await expect(h.run()).rejects.toBe(h.failed);

    expect(h.repriceFailed).toHaveBeenCalledOnce();
    expect(h.repriceFailed.mock.calls[0]?.[4]).toBe(pricingError);
    expect(h.repriceForCheckout).not.toHaveBeenCalled();
  });
});

describe("the booking and ticketing status after the order", () => {
  it("[OBE-042 AC1] is ticketed when every traveller has an e-ticket, partially ticketed when some have", () => {
    const full = readCreatedOrder(buildCreatedOrderBody({ tickets: "full", travelerIds: ["1", "2"] }));
    const partial = readCreatedOrder(buildCreatedOrderBody({ tickets: "partial", travelerIds: ["1", "2"] }));
    const none = readCreatedOrder(buildCreatedOrderBody({ travelerIds: ["1", "2"] }));

    expect(ticketCoverage(full?.travelerIds ?? [], full?.tickets ?? [])).toBe("full");
    expect(ticketCoverage(partial?.travelerIds ?? [], partial?.tickets ?? [])).toBe("partial");
    expect(ticketCoverage(none?.travelerIds ?? [], none?.tickets ?? [])).toBe("none");
    expect(ticketCoverage([], [])).toBe("none");
    expect(ticketingStateOf("full", { issueRequested: true, policy: "issue_at_booking" })).toEqual({
      status: "ticketed",
      ticketingStatus: "issued",
      issueFailed: false,
    });
    expect(ticketingStateOf("partial", { issueRequested: true, policy: "issue_at_booking" })).toMatchObject({
      status: "partially_ticketed",
      ticketingStatus: "partially_issued",
    });
  });

  it("[OBE-042 AC1] is confirmed without tickets: pending for issue_after_payment, manual_review for manual_review, failed when issue=true gave none", () => {
    expect(ticketingStateOf("none", { issueRequested: false, policy: "issue_after_payment" })).toEqual({
      status: "confirmed",
      ticketingStatus: "pending",
      issueFailed: false,
    });
    expect(ticketingStateOf("none", { issueRequested: false, policy: "manual_review" })).toMatchObject({
      status: "confirmed",
      ticketingStatus: "manual_review",
    });
    expect(ticketingStateOf("none", { issueRequested: true, policy: "issue_at_booking" })).toEqual({
      status: "confirmed",
      ticketingStatus: "failed",
      issueFailed: true,
    });
    expect(ticketingMessageOf("confirmed", "manual_review")).toMatch(/our team will issue/i);
    expect(ticketingMessageOf("failed", "not_applicable")).toBeNull();
  });

  it("[OBE-143] keeps the manual_review sentence for a confirmation not held back, and finalises one held back", () => {
    // The stored fact of OBE-143 (BookingRow.confirmationHeld) as the third input: false, or left out, keeps the pin.
    expect(ticketingMessageOf("confirmed", "manual_review", false)).toMatch(
      /our team will issue your e-tickets/i,
    );
    expect(ticketingMessageOf("confirmed", "manual_review", true)).toBe("We are finalising your booking.");
    expect(ticketingMessageOf("failed", "not_applicable", true)).toBeNull();
  });

  it("has its ticketing deadline at the start of the last ticketing day, or the order's earlier agreement date", () => {
    expect(deadlineLocalOf("2027-01-15", null)).toBe("2027-01-15T00:00:00");
    expect(deadlineLocalOf("2027-01-15", { option: "DELAY_TO_CANCEL", dateTime: "2027-01-10T18:30" })).toBe(
      "2027-01-10T18:30:00",
    );
    expect(deadlineLocalOf("2027-01-15", { dateTime: "2027-01-20" })).toBe("2027-01-15T00:00:00");
    expect(deadlineLocalOf(null, { dateTime: "not a date" })).toBeNull();
    const offer = offerOf(amadeusFixtureBody("flight-create-orders"));
    expect(lastTicketingDateOf([offer])).toBe(offer.lastTicketingDate);
    expect(lastTicketingDateOf([])).toBeNull();
  });

  it("retries a failed issuance first after five minutes and a failed capture after ten (OADR-0008 points 4 and 7)", () => {
    expect(FIRST_TICKETING_RETRY_MS).toBe(5 * 60_000);
    expect(CAPTURE_RETRY_DELAY_MS).toBe(10 * 60_000);
    expect(REPRICE_AFTER_MS).toBe(10 * 60_000);
    expect(PAYMENT_JOBS).toEqual({ captureRetry: "payment.capture_retry", void: "payment.void" });
  });
});

describe("the segments recorded", () => {
  it("numbers the itineraries across the offers and takes the lead traveller's fare", () => {
    const offer = offerOf(amadeusFixtureBody("flight-create-orders"));
    const second = parseOffer({
      ...(
        amadeusFixtureBody("flight-create-orders")["data"] as { flightOffers: Array<Record<string, unknown>> }
      ).flightOffers[0],
      id: "7",
    });

    const plans = segmentPlansOf(second === undefined ? [offer] : [offer, second]);

    expect(
      plans.map((plan) => [
        plan.amadeusFlightOfferId,
        plan.amadeusSegmentId,
        plan.itineraryIndex,
        plan.segmentIndex,
        plan.carrierCode,
        plan.flightNumber,
        plan.departureIata,
        plan.arrivalIata,
        plan.cabin,
        plan.bookingClass,
        plan.fareBasis,
        plan.brandedFare,
      ]),
    ).toEqual([
      ["2", "3", 0, 0, "IB", "3436", "MAD", "ORY", "ECONOMY", "A", "ADNNALB4", "BASIC"],
      ["7", "3", 1, 0, "IB", "3436", "MAD", "ORY", "ECONOMY", "A", "ADNNALB4", "BASIC"],
    ]);
    expect(plans[0]?.includedCheckedBags).toMatchObject({ quantity: 0 });
    expect(plans[0]?.fareDetails).toEqual([
      { travelerId: "1", cabin: "ECONOMY", fareBasis: "ADNNALB4", brandedFare: "BASIC", class: "A" },
    ]);
  });
});

describe("the Flight Create Orders of an airline-card booking (OBE-051)", () => {
  // Test data only: Visa's documented test PAN and a made-up security code, holder and expiry.
  const TEST_PAN = "4111111111111111";
  const card = (): SensitiveCard =>
    SensitiveCard.from({
      brand: "VISA",
      holderName: "Anna Berg",
      number: TEST_PAN,
      expiryMonth: 3,
      expiryYear: 2098,
      securityCode: "123",
    });
  const built = buildCreateOrderRequest(buildOrderRequestInput({ issue: true }));

  it("pays the offers with the card: brand, holder in upper case, YYYY-MM expiry, ECOMMERCE, no 3-D Secure [OBE-051 AC1]", () => {
    const body = airlineCardOrderBody(built.body, card(), ["1"]);

    expect(body.data["formOfPayments"]).toEqual([
      {
        creditCard: {
          brand: "VISA",
          holder: "ANNA BERG",
          number: TEST_PAN,
          expiryDate: "2098-03",
          securityCode: "123",
          flightOfferIds: ["1"],
          paymentOperationContext: { interactionCondition: "ECOMMERCE" },
        },
      },
    ]);
    // Everything else is the builder's order, which the request keeps unchanged.
    const { formOfPayments: _sent, ...rest } = body.data;
    const { formOfPayments: _other, ...expected } = built.body.data;
    expect(rest).toEqual(expected);
    expect(built.body.data["formOfPayments"]).toEqual([
      { other: { method: expect.any(String), flightOfferIds: expect.any(Array) } },
    ]);
  });

  it("keeps for supplier_requests a copy built from the card with the brand and the last 4 digits only: no holder, no expiry, no code [FIX-W29-SECURITY AC2]", () => {
    const redacted = redactedAirlineCardOrderBody(built.body, card(), ["1"]);
    const text = JSON.stringify(redacted);

    expect(redacted.data["formOfPayments"]).toEqual([
      {
        creditCard: {
          brand: "VISA",
          number: "1111",
          flightOfferIds: ["1"],
          paymentOperationContext: { interactionCondition: "ECOMMERCE" },
        },
      },
    ]);
    expect(text).not.toContain(TEST_PAN);
    expect(text).not.toContain(TEST_PAN.slice(-12));
    expect(text).not.toContain('"123"');
    expect(text).not.toContain("2098");
    expect(text).not.toContain("ANNA BERG");
  });

  it("answers a card the airline declined 402 PAYMENT_DECLINED, the supplier issue for console scope only", () => {
    const declined = airlineCardDeclined(httpError(400, 1304));

    expect([declined.code, declined.status]).toEqual(["PAYMENT_DECLINED", 402]);
    expect(declined.supplier).toMatchObject({ provider: "amadeus", code: 1304 });
    expect(declined.message).not.toContain(TEST_PAN.slice(-4));
  });

  it("keeps no OTA markup and no OTA fee at the airline's price (bookings_net_pricing_ck)", () => {
    const priced = { markupAmount: "41.20", markupRuleId: "mkr_1", feeAmount: "5.00" };

    expect(sellingPartsOf("net", priced)).toEqual({
      markup_amount: "0",
      markup_rule_id: null,
      fees_amount: "0",
    });
    expect(sellingPartsOf("markup_rules", priced)).toEqual({
      markup_amount: "41.20",
      markup_rule_id: "mkr_1",
      fees_amount: "5.00",
    });
  });

  it("tells an airline-card payment by its method, and words a failed airline-card booking for the airline", () => {
    expect(isAirlineCard({ method: "airline_card" })).toBe(true);
    expect(isAirlineCard({ method: "card" })).toBe(false);
    expect(reconciledFailure("bkg_1", true).message).toContain("reversed by the airline");
    expect(reconciledFailure("bkg_1").message).toContain("your payment was released");
  });
});

// ---- The claim's booking (OBE-125) ----------------------------------------------------------------------------------

/** The insert that stops the claim of `claimHarness`: everything after the booking's insert is not reached. */
class StopAfterInsert extends Error {}

/**
 * The claim of an airline-card checkout (`claimIn`, T1 of the orchestration) with fakes up to the booking's insert: an
 * open checkout without a booking, its payment still payable, the stub's priced offer 2 stored by `supplier`.
 * `insertBooking` records what it is given and stops the claim. `claimIn` is the claim's own transaction step; it is
 * reached here directly, as the public path first reads and re-prices the whole checkout.
 */
function claimHarness(supplier: string, supplyId: string | null = null) {
  const NOW = new Date("2026-11-28T10:00:00.000Z");
  const offer = pricedFlightOfferBody();
  const response = {
    data: { type: "flight-offers-pricing", flightOffers: [offer] },
    [SNAPSHOT_KEY]: {
      version: 1,
      searchId: "srch_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      customerId: null,
      channel: "storefront",
      include: [],
      fareRules: false,
      forceClass: false,
      minorUnits: 2,
      resultsTotal: "98.47",
      offers: [{ amadeusOfferId: offer["id"] }],
      feeLines: [],
      optionIds: {},
      loads: {},
    },
  };
  // The row's own `supplier` picks the offer reader (OBE-118: `confirmedOffersOf` reads the row through the reader of
  // its source, and only Amadeus has one). The supplier the claim writes to the booking is the one `pricedOfferSource`
  // answers (OBE-125; since OBE-147 with the priced offer's supply id, so the claim reads that query, where it read
  // `pricedOfferSupplier`: an expected call that changes by design, the lead's ruling T). Both read the same column in
  // the database; here they may differ, so the `fake` case proves that the insert takes the query's answer and not a
  // fixed `amadeus`.
  const pricedRow = {
    id: "prc_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    supplier: "amadeus",
    response,
    lastTicketingDate: null,
    netTotal: "98.47",
    markupAmount: "0.00",
    markupRuleId: null,
    feeAmount: "0.00",
  };
  const checkout = {
    id: "chk_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    version: 3,
    status: "payment_pending",
    expiresAt: new Date(NOW.getTime() + 15 * 60_000),
    channel: "storefront",
    customerId: null,
    currency: "EUR",
    feesAmount: "0.00",
    ancillariesAmount: "0.00",
    totalAmount: "98.47",
    metadata: {},
  };
  const payment = { id: "pay_01JA4H1A3C5E7G9J1L3N5Q7S9U", version: 1, method: "airline_card" };
  const prepared = {
    checkout,
    children: { ancillaries: [], contacts: [] },
    travelers: [],
    settings: { timeZone: "Europe/Paris" },
    policy: "issue_after_payment",
    priced: { row: pricedRow, owner: null, minorUnits: 2, pricedOffer: { offers: [] } },
    payment,
    minorUnits: 2,
    pricingMode: "net",
    createdByStaffId: null,
    locale: "en",
  };
  const pricedOfferSource = vi.fn((_trx: unknown, id: string) =>
    Promise.resolve(id === pricedRow.id ? { supplier, supplyId } : undefined),
  );
  const insertBooking = vi.fn((_trx: unknown, _source: unknown, _row: Record<string, unknown>) =>
    Promise.reject(new StopAfterInsert("stop after the insert")),
  );
  const repository = {
    bookingOfCheckout: vi.fn(() => Promise.resolve(undefined)),
    airportTimeZones: vi.fn(() => Promise.resolve(new Map<string, string>())),
    instants: vi.fn((_trx: unknown, locals: readonly unknown[]) => Promise.resolve(locals.map(() => NOW))),
    pricedOfferSource,
    insertBooking,
  };
  const unreached = new Proxy(
    {},
    {
      get: (_target, name) => {
        throw new Error(`not reached in this case: ${String(name)}`);
      },
    },
  ) as never;
  let sequence = 0;
  const orchestrator = new BookingOrchestrator(
    unreached, // tx: the claim runs in the transaction it is given
    unreached, // tenants
    unreached, // callers
    unreached, // requestContext
    unreached, // customers
    repository as never,
    { checkout: vi.fn(() => Promise.resolve(checkout)) } as never,
    { payment: vi.fn(() => Promise.resolve({ ...payment, status: "requires_payment_method" })) } as never,
    unreached, // checkoutDocuments
    unreached, // bookingDocuments
    unreached, // recorder: after the insert
    unreached, // pricedOffers
    unreached, // amadeus
    unreached, // connections
    unreached, // engine (OBE-130; ruling T)
    unreached, // gateway
    unreached, // staffRecipients
    unreached, // paymentsQueue
    unreached, // bookingsQueue
    unreached, // reconcile
    unreached, // guestAccess
    { now: () => NOW } as never,
    { newId: (prefix: string) => `${prefix}_${String((sequence += 1)).padStart(26, "0")}` } as never,
    { setContext: vi.fn() } as never,
    { get: () => "example.test" } as never,
  );
  const tenant = {
    tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    key: "alpha",
    schemaName: "tenant_alpha",
    environment: "test",
    actor: { type: "guest", id: null },
    requestId: "req_01JA4H1A3C5E7G9J1L3N5Q7S9U",
  } as unknown as RequestTenant;
  const connection = {
    connectionId: "sc_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    offices: { queuing: "NCE1A0950", owner: "NCE1A0950" },
  };
  const claim = () =>
    (
      orchestrator as unknown as {
        claimIn(
          trx: TenantTransaction,
          tenant: RequestTenant,
          prepared: unknown,
          state: undefined,
          connection: unknown,
        ): Promise<unknown>;
      }
    ).claimIn({} as TenantTransaction, tenant, prepared, undefined, connection);
  return { claim, insertBooking, pricedOfferSource, pricedOfferId: pricedRow.id };
}

/** The priced offer 2 of the stub's flight-offers-price fixture, verbatim. */
function pricedFlightOfferBody(): Record<string, unknown> {
  const data = amadeusFixtureBody("flight-offers-price")["data"] as {
    flightOffers: Record<string, unknown>[];
  };
  const offer = data.flightOffers.find((entry) => entry["id"] === "2") ?? data.flightOffers[0];
  if (offer === undefined) {
    throw new Error("the fixture has no flight offer");
  }
  return offer;
}

describe("the claim's booking (OBE-125)", () => {
  it("[OBE-125] inserts the booking with the supplier of its priced offer and no supply id", async () => {
    for (const supplier of ["amadeus", "fake"]) {
      const h = claimHarness(supplier);

      await expect(h.claim()).rejects.toBeInstanceOf(StopAfterInsert);

      expect(h.pricedOfferSource).toHaveBeenCalledWith(expect.anything(), h.pricedOfferId);
      expect(h.insertBooking).toHaveBeenCalledOnce();
      const [, source, row] = h.insertBooking.mock.calls[0] ?? [];
      expect(source, supplier).toEqual({ supplier, supplyId: null });
      expect(row).toMatchObject({ priced_offer_id: h.pricedOfferId, status: "pending" });
      expect(row).not.toHaveProperty("supplier");
    }
  });

  it("[OBE-147 AC3] inserts the booking with the supply id of its priced offer, the source that priced it", async () => {
    const supplyId = "sup_7K2M4P6R8T0V2X4Z";
    for (const supplier of ["amadeus", "fake"]) {
      const h = claimHarness(supplier, supplyId);

      await expect(h.claim()).rejects.toBeInstanceOf(StopAfterInsert);

      expect(h.pricedOfferSource).toHaveBeenCalledWith(expect.anything(), h.pricedOfferId);
      const [, source, row] = h.insertBooking.mock.calls[0] ?? [];
      expect(source, supplier).toEqual({ supplier, supplyId });
      // The source's columns are the insert's own (BookingsRepository.insertBooking), never the row's.
      expect(row).not.toHaveProperty("supply_id");
    }
  });
});

describe("the warnings a completion answers (OBE-150)", () => {
  const VELEXIS_ID = "sup_0123456789ABCDEF";
  const OWN_ID = "sup_FEDCBA9876543210";
  const TENANT = {
    tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    environment: "test",
  } as unknown as RequestTenant;
  const reads = {
    supplySourceOfId: vi.fn((supplyId: string) =>
      Promise.resolve({ supplyId, supplySourceId: supplyId === VELEXIS_ID ? "src_velexis" : "src_own" }),
    ),
    supplySource: vi.fn((sourceId: string) =>
      Promise.resolve(
        sourceId === "src_velexis"
          ? {
              id: sourceId,
              supplier: "amadeus",
              environment: "test",
              credentialSource: "velexis",
              tenantId: null,
            }
          : {
              id: sourceId,
              supplier: "amadeus",
              environment: "test",
              credentialSource: "tenant",
              tenantId: TENANT.tenantId,
            },
      ),
    ),
  };
  const unreached = new Proxy(
    {},
    {
      get: (_target, name) => {
        throw new Error(`not reached in this case: ${String(name)}`);
      },
    },
  ) as never;
  const orchestrator = new BookingOrchestrator(
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    unreached,
    { now: () => new Date("2027-01-01T10:00:00Z") } as never,
    { newId: (prefix: string) => `${prefix}_1` } as never,
    { setContext: vi.fn() } as never,
    { get: () => "example.test" } as never,
  );
  Object.assign(orchestrator, { tenants: { require: () => TENANT }, platform: reads });
  const answered = (supplyId: string, warnings: readonly Warning[]) =>
    (
      orchestrator as unknown as {
        answeredWarnings(booking: unknown, warnings: readonly Warning[]): Promise<Warning[]>;
      }
    ).answeredWarnings({ supplier: "amadeus", supplyId }, warnings);
  const own: Warning = { title: "PRICE_DECREASED", detail: "The airline lowered the price." };

  it("answers only Velexis's own warnings for a source Velexis supplies [OBE-150 AC1]", async () => {
    const supplier = supplierWarnings([{ code: 37200, title: "PRICE DISCREPANCY" }]);
    expect(await answered(VELEXIS_ID, [...supplier, own])).toEqual([own]);
  });

  it("answers the supplier's warnings as before for an own source [OBE-150 AC3]", async () => {
    const supplier = supplierWarnings([{ code: 37200, title: "PRICE DISCREPANCY" }]);
    expect(await answered(OWN_ID, [...supplier, own])).toEqual([...supplier, own]);
  });

  it("asks nothing when the supplier gave no warning", async () => {
    reads.supplySourceOfId.mockClear();
    expect(await answered(VELEXIS_ID, [own])).toEqual([own]);
    expect(reads.supplySourceOfId).not.toHaveBeenCalled();
  });
});
