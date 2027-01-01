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
// 2026-12-07 (OBE-128): Create order goes through the engine, so the orchestrator's constructor loses the connection
// resolver (ruling T: the positional harnesses below lose that argument, and the claim takes the source's placement);
// the fake source shows the four outcomes of step 2 (`created` reaching the record step, `rejected` voiding,
// `not_sent` keeping the authorisation, `unknown` leaving the booking pending without `reconcile_until`). The tests of
// the airline card's two Flight Create Orders bodies moved with them into the Amadeus adapter
// (create-order-call.test.ts).
// 2026-12-08 (OBE-132): step 5's issue goes through the engine's Request ticketing, so the orchestrator never calls
// the client (its `amadeus` argument stays unreached); the fake source shows the five outcomes (`issued` recorded as
// before, `accepted` stored as a booking event with no second request, and a source paid from a supplier balance, or
// one other than Amadeus, failing with no next attempt and a staff alert), and the Amadeus adapter with a stub client
// the Flight Order Issue of before and its failure path and retry schedule.
// 2026-12-08 (OBE-142): Check payable runs between Create order's `created` and the record step, through the engine;
// the fake source answers `payable` unless scripted, so the cases above keep their path. The fake source shows the five
// outcomes: only `payable` reaches the record step and the capture; `refused`, `higher_amount`, `balance_short` and
// `unknown` (and an error the engine throws) record, capture and void nothing, send no confirmation, and leave the
// booking pending with a staff alert in neutral words and an error log line that names the outcome. Ruling T: the
// harness of Create order gains options (the record step's answer, the staff recipients) and returns its spies of the
// steps after the record; its cases pass none and keep their assertions.
// 2026-12-08 (OBE-129): the other completion entries dispatch by the source. checkout.completeWithAirlineCard on a
// checkout of the fake source (whose declaration leaves out the airline card) answers `403 FEATURE_DISABLED` in step 0,
// before the claim, the placement and any supplier call, and the card reaches no log line; the Amadeus source and a fake
// scripted to take the card go on. The replay of a booking whose supplier no adapter serves answers the stored `504`
// and logs its id at error level, without reading the booking's children.
// 2026-12-08 (OBE-218; the owner's picks 1B and 2B): the engine reads a throw of the source's Create order after its
// hook as `unknown`, which takes the unknown path (`504`, pending, nothing voided); and an unknown outcome of a source
// the reconciliation does not look for (the fake) goes to the staff's review at once: both `manual_review` columns, the
// event `booking.reconcile_manual_review` after `booking.supplier_timeout`, and one neutral staff alert. By the owner's
// decision (rulings T and G8) the case of `unknown` with the fake source changes its expected values (and is given the
// staff recipients, a spy, to see the alert); the other unknown-path cases keep the harness's unreached recipients and
// their assertions, so their alert is refused inside the transaction, which the orchestrator logs and the `504` answers
// all the same. The unknown source's case (not sent) stays equal.
// 2026-12-19 (OBE-192; the owner's answer of 2026-12-19 on its Files, gap F): a booking's net base is the cost price's,
// the supplier's base fares plus the priced offer's adjustment of Velexis's price rules (`netAmountsOf`), so the net
// amounts add up to the priced offer's net total; a priced offer without an adjustment gives the amounts of before.
// 2026-12-22 (OBE-169; money rules 1 and 2 of plan §4.10): step 2 of a source whose placement asks to price again before
// the order, or that is paid from a supplier balance. `recordSending` runs on a transaction fake that commits a write
// only when its work resolves (a throw rolls it back): the order row and its write-ahead before the consume of the
// re-priced reference, a write-ahead already set answering the pending booking's `504` with nothing consumed, and a
// reference that cannot be consumed rolling everything back; `repriceIfNeeded` prices a fresh priced offer again when the
// placement asks for it; `afterClaim` fails the booking with the authorisation kept (`503`) when the reference cannot be
// consumed, and writes the created order's number on the order row before Check payable. Ruling T: the harness of Create
// order gains two options (the source's ticketing capability and the order rows' repository), which its cases leave out,
// so they keep their path and assertions.
// 2027-01-01 (OBE-170; plan §4.9 and §4.10, money rule 3): the three refusals of Check payable release the order: one
// Cancel or release through the engine for the created order's number and the booking's offices, then the void, the
// failed booking and `502 SUPPLIER_ERROR` in neutral words (OBE-142's case of the three, changed by design in a commit of
// its own); a release that answers `order_not_found` is released too, and any other answer or a throw takes the path of
// `unknown`, nothing voided. A source paid from a supplier balance is asked with the stored expected debit and the time
// asked, and what it priced is written on its order row in the record step's transaction (spies on the fake source's
// `checkPayable.check` answer the new members); the warning of a source that cannot be read names the error only.
import { redactPayload } from "@velexis/logger";
import { AppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { amadeusFixtureBody, buildCreatedOrderBody } from "../../test/builders/bookings";
import { FAKE_SUPPLIER, FakeAdapter, fakeOffer, fakeOrder } from "../../test/supply/fake-adapter";
import { AmadeusAdapter } from "../supply/adapters/amadeus/amadeus.adapter";
import { SensitiveCard } from "../payments/airline-card/sensitive-card";
import type { IdempotencyRecord } from "../common/http/idempotency.service";
import { NO_HOOK_BINDINGS, SupplyEngine } from "../supply/engine";
import { UnknownSupplierError, type RegisteredAdapter } from "../supply/registry/supply-registry";
import { AmadeusCallError, mapAmadeusError } from "../supply/adapters/amadeus/error-mapper";
import type { ParsedOffer } from "../shopping/offers.mapper";
import type { SupplierCapabilities } from "../supply/interface";
import { parseOffer } from "../supply/adapters/amadeus/offer-reader";
import type { CheckoutPricedOffer } from "../shopping/priced-offers.service";
import { AMADEUS_SUPPLIER } from "../supply/readers";
import {
  airlineCardDeclined,
  airlineCardNotTaken,
  BookingOrchestrator,
  PriceReferenceNotConsumed,
  priceReferenceRefused,
  CAPTURE_RETRY_DELAY_MS,
  NOT_PAYABLE,
  NOT_PAYABLE_EVENT,
  NOT_SEARCHABLE_REVIEW,
  confirmedOffersOf,
  isAirlineCard,
  netAmountsOf,
  notSentAnswer,
  PAYMENT_JOBS,
  reconciledFailure,
  REPRICE_AFTER_MS,
  rejectionAnswer,
  sellingPartsOf,
  supplierWarnings,
} from "./booking-orchestrator.service";
import { createFailureKind } from "../supply/adapters/amadeus/order-failures";
import { buildIssueRequest } from "../supply/adapters/amadeus/issue-request";
import { notSearchableReason, RECONCILE_MANUAL_REVIEW_EVENT } from "./reconcile.service";
import { TICKETING_ACCEPTED_EVENT } from "./ticketing.service";
import type { RequestTenant } from "../tenancy/tenant-context";
import type { TenantTransaction } from "../tenancy/tenant-tx";
import type * as Readers from "../supply/readers";
import { SNAPSHOT_KEY } from "../shopping/priced-offers.mapper";
import {
  FIRST_TICKETING_RETRY_MS,
  lastTicketingDateOf,
  segmentPlansOf,
  ticketCoverage,
  ticketingMessageOf,
  ticketingStateOf,
  type Warning,
} from "./order-recorder";
import { deadlineLocalOf, readCreatedOrder, ticketsOf } from "../supply/adapters/amadeus/order-reader";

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

describe("the net amounts of a booking (OBE-192, gap F)", () => {
  /** The recorded pricing answer's one offer as a stored priced offer, with `priceAdjustment` on its row. */
  function pricedWith(priceAdjustment: string | null | undefined): CheckoutPricedOffer {
    const answer = amadeusFixtureBody("flight-offers-price");
    const [offer] = (answer["data"] as { flightOffers: Array<{ id: string }> }).flightOffers;
    const response = {
      ...answer,
      velexis: {
        version: 2,
        searchId: "srch_01JA4C8Q0D5N7R2T6V9X3Z1B4F",
        resultsTotal: "100.00",
        minorUnits: 2,
        offers: [{ offerId: "off_01JA4C8Q2H6K9M3P5S8U1W4Y7A", supplierOfferRef: offer?.id }],
        feeLines: [],
        optionIds: {},
        loads: {},
      },
    };
    return {
      row: {
        supplier: AMADEUS_SUPPLIER,
        response,
        ...(priceAdjustment === undefined ? {} : { priceAdjustment }),
      },
    } as unknown as CheckoutPricedOffer;
  }

  it("[OBE-192 AC2] without an adjustment, the supplier's base fares, fees and taxes, as before", () => {
    const parsed = confirmedOffersOf(pricedWith(undefined))[0]?.parsed as ParsedOffer;
    const fees = parsed.price.fees.reduce((sum, fee) => sum + Number(fee.amount), 0);
    const expected = {
      base: Number(parsed.price.base).toFixed(2),
      fees: fees.toFixed(2),
      taxes: (Number(parsed.price.total) - Number(parsed.price.base) - fees).toFixed(2),
    };
    expect(netAmountsOf(pricedWith(undefined), 2)).toEqual(expected);
    expect(netAmountsOf(pricedWith(null), 2)).toEqual(expected);
  });

  it("[OBE-192 AC2] with an adjustment of Velexis's price rules, the base gains it, so the net amounts add up to the cost price", () => {
    const before = netAmountsOf(pricedWith(null), 2);
    const parsed = confirmedOffersOf(pricedWith(null))[0]?.parsed as ParsedOffer;
    for (const adjustment of ["972.54", "-10.25", "0.00"]) {
      const after = netAmountsOf(pricedWith(adjustment), 2);
      expect(after).toEqual({
        base: (Number(before.base) + Number(adjustment)).toFixed(2),
        fees: before.fees,
        taxes: before.taxes,
      });
      // The parts add up to the supplier's net total plus the adjustment: the priced offer's `net_total`.
      expect((Number(after.base) + Number(after.fees) + Number(after.taxes)).toFixed(2)).toBe(
        (Number(parsed.price.total) + Number(adjustment)).toFixed(2),
      );
    }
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
      // Ruling T (OBE-128): the connection resolver leaves the constructor (the placement comes from the engine).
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
      // Ruling T (OBE-128): the connection resolver leaves the constructor (the placement comes from the engine).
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
  // OBE-128 (2026-12-07): the tests of the two Flight Create Orders bodies moved, unchanged, with the functions they
  // prove into the Amadeus adapter (src/supply/adapters/amadeus/create-order-call.test.ts).
  const TEST_PAN = "4111111111111111";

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
    // Ruling T (OBE-128): the connection resolver leaves the constructor (the placement comes from the engine).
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
  // Ruling T (OBE-128): the claim takes the source's placement (the engine's), where it took the Amadeus connection.
  const placement = {
    connectionId: "sc_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    queuingOfficeId: "NCE1A0950",
    ownerOfficeId: "NCE1A0951",
  };
  const claim = () =>
    (
      orchestrator as unknown as {
        claimIn(
          trx: TenantTransaction,
          tenant: RequestTenant,
          prepared: unknown,
          state: undefined,
          placement: unknown,
        ): Promise<unknown>;
      }
    ).claimIn({} as TenantTransaction, tenant, prepared, undefined, placement);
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

describe("the claim's placement (OBE-128)", () => {
  it("[OBE-128] stores the connection and offices of the source's placement", async () => {
    const h = claimHarness("amadeus");
    await expect(h.claim()).rejects.toBeInstanceOf(StopAfterInsert);
    const [, , row] = h.insertBooking.mock.calls[0] ?? [];
    expect(row).toMatchObject({
      supplier_connection_id: "sc_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      queuing_office_id: "NCE1A0950",
      owner_office_id: "NCE1A0951",
    });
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
  // Ruling T (OBE-128): the connection resolver leaves the constructor, so one argument fewer.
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

// ---- Create order through the engine (OBE-128) ---------------------------------------------------------------------

class StopAfterRecord extends Error {}

/**
 * Step 2 of a claimed Stripe booking whose row names the fake source (OBE-128): `afterClaim` with the re-price and the
 * record of what is sent stubbed (nothing to re-price, nothing decided), the engine over the fake source, and the
 * steps after an answer as spies. The priced offer's row is of the supplier `other`, read with the Amadeus readers (the
 * look-up's spy above), so its confirmed offers are the stub's; the booking's own row routes the order.
 */
function createOrderHarness(
  steps: Parameters<FakeAdapter["scriptCreateOrder"]>,
  options: {
    /** The record step's answer (OBE-142); by default it fails, so a case stops there. */
    readonly recorded?: { readonly status: string; readonly coverage: string };
    /** The staff recipients (OBE-142); unreached by default. */
    readonly staffRecipients?: { readonly enqueue: (...args: unknown[]) => Promise<void> };
    /** The ticketing capability step 0 read (OBE-169); none by default, as before OBE-144. */
    readonly ticketing?: SupplierCapabilities["ticketing"];
    /** The order rows' repository (OBE-169); unreached by default. */
    readonly supplierOrders?: { readonly recordOrderRef: (...args: unknown[]) => Promise<boolean> };
  } = {},
) {
  const fake = new FakeAdapter();
  fake.scriptCreateOrder(...steps);
  const answer = amadeusFixtureBody("flight-offers-price");
  const [offer] = (answer["data"] as { flightOffers: Array<{ id: string }> }).flightOffers;
  const priced = {
    row: {
      id: "prc_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      supplier: "other",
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
  const booking = {
    id: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    reference: "VXK7M2Q9",
    environment: "test",
    status: "pending",
    supplier: FAKE_SUPPLIER,
    supplyId: "sup_fake",
    customerId: "cus_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    queuingOfficeId: null,
    ownerOfficeId: null,
    createOrderStartedAt: new Date("2027-01-01T09:59:00Z"),
  };
  const prepared = {
    checkout: { id: "chk_01JA4H1A3C5E7G9J1L3N5Q7S9U", totalAmount: "98.47", currency: "EUR" },
    children: { contacts: [], remarks: [], ancillaries: [] },
    travelers: [],
    settings: { bookingQueueNumber: null, bookingQueueCategory: 0, defaultLocale: "en" },
    policy: "issue_after_payment",
    priced,
    payment: { id: "pay_01JA4H1A3C5E7G9J1L3N5Q7S9U", method: "card" },
    minorUnits: 2,
    locale: "en",
    ...(options.ticketing === undefined ? {} : { ticketing: options.ticketing }),
  };
  const claim = { booking, payment: prepared.payment };
  const updateBooking = vi.fn((_trx: unknown, _id: string, _values: Record<string, unknown>) =>
    Promise.resolve(),
  );
  const event = vi.fn((_trx: unknown, _id: string, _event: Record<string, unknown>) => Promise.resolve());
  const record = vi.fn((_trx: unknown, _input: Record<string, unknown>) =>
    options.recorded === undefined
      ? Promise.reject(new StopAfterRecord("stop at the record step"))
      : Promise.resolve(options.recorded),
  );
  const updateCheckout = vi.fn((_trx: unknown, _id: string, _values: Record<string, unknown>) =>
    Promise.resolve(),
  );
  const voided = { status: "canceled" };
  const bookingsQueue = { add: vi.fn() };
  const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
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
    { booking: vi.fn(() => Promise.resolve(booking)), updateBooking, updateCheckout } as never,
    { checkout: vi.fn(() => Promise.resolve(prepared.checkout)) } as never,
    unreached, // payments
    unreached, // checkoutDocuments
    unreached, // bookingDocuments
    { event, record } as never,
    unreached, // pricedOffers
    engineOf({ [FAKE_SUPPLIER]: fake }),
    unreached, // gateway: the void is the spy below
    (options.staffRecipients ?? unreached) as never,
    unreached, // paymentsQueue
    bookingsQueue as never,
    unreached, // reconcile
    unreached, // guestAccess
    { now: () => new Date("2027-01-01T10:00:00Z") } as never,
    unreached, // ids
    logger as never,
    { get: () => "example.test" } as never,
  );
  if (options.supplierOrders !== undefined) {
    Object.assign(orchestrator, { supplierOrders: options.supplierOrders });
  }
  const internals = orchestrator as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  vi.spyOn(internals, "repriceIfNeeded").mockResolvedValue(undefined);
  vi.spyOn(internals, "recordSending").mockResolvedValue(undefined);
  vi.spyOn(internals, "velexisSource").mockResolvedValue(false);
  const failBooking = vi.spyOn(internals, "failBooking").mockResolvedValue(undefined);
  const gatewayVoid = vi.spyOn(internals, "voidPayment").mockResolvedValue(voided);
  const tenant = {
    tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    key: "alpha",
    schemaName: "tenant_alpha",
    environment: "test",
    actor: { type: "guest", id: null },
    requestId: "req-1",
  };
  const run = async (): Promise<unknown> => {
    try {
      return await internals["afterClaim"]?.(
        tenant,
        { tenantId: tenant.tenantId, environment: "test", requestId: "req-1" },
        prepared,
        claim,
        { status: "authorized", providerPaymentId: "pi_1" },
        { checkoutId: prepared.checkout.id, airline: undefined },
      );
    } catch (error) {
      return error;
    }
  };
  return {
    fake,
    run,
    failBooking,
    gatewayVoid,
    updateBooking,
    updateCheckout,
    event,
    record,
    bookingsQueue,
    logger,
    booking,
    voided,
    internals,
  };
}

describe("Create order through the engine, with the fake source (OBE-128)", () => {
  it("sends the order to the booking row's source with the confirmed offers, the reference and the claim's offices", async () => {
    const h = createOrderHarness([]);
    await h.run();

    const [sent] = h.fake.callsOf("createOrder.create");
    expect(sent?.context).toMatchObject({
      tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      operation: "checkout.complete",
      requestId: "req-1",
      bookingId: h.booking.id,
    });
    expect(sent?.query).toMatchObject({
      offers: [{ supplierOfferRef: "2", payload: expect.objectContaining({ id: "2" }) }],
      reference: "VXK7M2Q9",
      queue: null,
      queuingOfficeId: null,
      ownerOfficeId: null,
      issue: false,
    });
    expect(h.fake.callsOf("createOrder.placement")).toEqual([]);
  });

  it("records a created order as the adapter gave it: the neutral order and its call record [OBE-128]", async () => {
    const h = createOrderHarness([]);
    const answer = await h.run();

    expect(h.record).toHaveBeenCalledOnce();
    const [, input] = h.record.mock.calls[0] ?? [];
    expect(input?.["order"]).toMatchObject({
      supplierOrderRef: "fake-order-of-VXK7M2Q9",
      recordLocator: null,
    });
    expect(input?.["supplierRequestId"]).toBeNull();
    // OBE-154: a record step that fails leaves the order to be found again: a 504, nothing voided.
    expect(h.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: h.booking.id }),
      "bookings.record_failed",
    );
    expect(answer).toMatchObject({ code: "SUPPLIER_TIMEOUT", status: 504 });
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.failBooking).not.toHaveBeenCalled();
  });

  it("voids the authorisation and fails the booking for rejected, with the source's error [OADR-0003 point 9]", async () => {
    const refusal = new AppError("SOLD_OUT");
    const h = createOrderHarness([{ outcome: "rejected", error: refusal }]);

    expect(await h.run()).toBe(refusal);
    expect(h.gatewayVoid).toHaveBeenCalledOnce();
    expect(h.failBooking).toHaveBeenCalledOnce();
    expect(h.failBooking.mock.calls[0]?.[3]).toEqual({ code: "SOLD_OUT", voided: h.voided });
    expect(h.logger.warn).toHaveBeenCalledWith(
      { bookingId: h.booking.id, code: "SOLD_OUT", outcome: "rejected" },
      "bookings.create_order_failed",
    );
    expect(h.record).not.toHaveBeenCalled();
  });

  it("fails the booking and keeps the authorisation for not_sent, answering the error as before", async () => {
    const error = new AppError("SUPPLIER_TIMEOUT");
    const h = createOrderHarness([{ outcome: "not_sent", error }]);

    expect(await h.run()).toEqual(notSentAnswer(error));
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.failBooking.mock.calls[0]?.[3]).toEqual({ code: "SUPPLIER_TIMEOUT", voided: false });
    expect(h.record).not.toHaveBeenCalled();
  });

  it("keeps the booking pending and voids nothing for unknown; a source the reconciliation does not look for gets no reconcile_until (bookings_supplier_fence_ck) [OBE-128 AC]", async () => {
    const enqueue = vi.fn((..._args: unknown[]) => Promise.resolve());
    const h = createOrderHarness([{ outcome: "unknown" }], { staffRecipients: { enqueue } });
    const answer = await h.run();

    expect(answer).toMatchObject({
      code: "SUPPLIER_TIMEOUT",
      status: 504,
      details: { bookingId: h.booking.id },
    });
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.failBooking).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
    expect(h.updateBooking).toHaveBeenCalledOnce();
    const [, , values] = h.updateBooking.mock.calls[0] ?? [];
    expect(values).not.toHaveProperty("reconcile_until");
    expect(values).toMatchObject({
      issue_requested: false,
      reconcile_outcome: "manual_review",
      ticketing_status: "manual_review",
    });
    expect(h.event).toHaveBeenCalledTimes(2);
    expect(h.event.mock.calls[0]?.[2]).toMatchObject({
      type: "booking.supplier_timeout",
      statusTo: "pending",
      data: { reason: "SUPPLIER_TIMEOUT", reconcileUntil: null },
    });
    expect(h.event.mock.calls[1]?.[2]).toMatchObject({
      type: RECONCILE_MANUAL_REVIEW_EVENT,
      statusFrom: "pending",
      statusTo: "pending",
      visibleToCustomer: false,
      data: { reconcileOutcome: "manual_review", reason: "SUPPLIER_TIMEOUT" },
    });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        templateKey: "staff.manual_review",
        dedupeKey: `staff.manual_review:${h.booking.id}:${NOT_SEARCHABLE_REVIEW}`,
        data: expect.objectContaining({ review: { reason: notSearchableReason("VXK7M2Q9") } }),
      }),
    );
    // No reconciliation job: the fake source is not one the reconciliation looks for.
    expect(h.bookingsQueue.add).not.toHaveBeenCalled();
    expect(h.logger.error).not.toHaveBeenCalledWith(expect.anything(), "bookings.reconcile_not_scheduled");
    expect(h.logger.warn).toHaveBeenCalledWith(
      { bookingId: h.booking.id, code: "SUPPLIER_TIMEOUT", outcome: "unknown" },
      "bookings.create_order_timeout",
    );
  });

  it("treats an answer that cannot be read as an order to find again: pending, nothing voided", async () => {
    const h = createOrderHarness([{ outcome: "unknown", unreadable: true }]);

    expect(await h.run()).toMatchObject({ code: "SUPPLIER_TIMEOUT", status: 504 });
    expect(h.logger.error).toHaveBeenCalledWith(
      { bookingId: h.booking.id },
      "bookings.create_order_unreadable",
    );
    expect(h.event.mock.calls[0]?.[2]).toMatchObject({ data: { reason: "create_order_unreadable" } });
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.failBooking).not.toHaveBeenCalled();
  });

  it("answers unknown for an adapter that classifies nothing: the booking stays pending and nothing is voided [OBE-128 AC]", async () => {
    // An adapter without a classifier of its own answers `unknown` for every failure (the plan's row "Create order").
    const h = createOrderHarness([{ outcome: "unknown", error: new AppError("SUPPLIER_ERROR") }]);

    expect(await h.run()).toMatchObject({ code: "SUPPLIER_TIMEOUT", status: 504 });
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.failBooking).not.toHaveBeenCalled();
    expect(h.updateBooking.mock.calls[0]?.[2]).not.toHaveProperty("reconcile_until");
  });

  it("hands the booking to the staff's review when the source's call throws after the hook: the engine's unknown, 504, nothing voided [OBE-218 AC1 AC3]", async () => {
    const enqueue = vi.fn((..._args: unknown[]) => Promise.resolve());
    const h = createOrderHarness([], { staffRecipients: { enqueue } });
    const send = vi
      .spyOn(h.fake.createOrder, "send")
      .mockRejectedValueOnce(new TypeError("payload VXK7M2Q9 4111111111111111"));

    const answer = await h.run();

    expect(answer).toMatchObject({
      code: "SUPPLIER_TIMEOUT",
      status: 504,
      details: { bookingId: h.booking.id },
    });
    expect(send).toHaveBeenCalledOnce();
    expect(h.failBooking).not.toHaveBeenCalled();
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
    expect(h.bookingsQueue.add).not.toHaveBeenCalled();
    expect(h.updateBooking).toHaveBeenCalledOnce();
    const [, , values] = h.updateBooking.mock.calls[0] ?? [];
    expect(values).toEqual({
      reconcile_outcome: "manual_review",
      ticketing_status: "manual_review",
      issue_requested: false,
      updated_at: expect.any(Date),
    });
    expect(h.event.mock.calls.map(([, , event]) => event?.["type"])).toEqual([
      "booking.supplier_timeout",
      RECONCILE_MANUAL_REVIEW_EVENT,
    ]);
    expect(h.event.mock.calls[1]?.[2]).toMatchObject({
      data: { reconcileOutcome: "manual_review", reason: "SUPPLIER_ERROR" },
    });
    expect(enqueue).toHaveBeenCalledOnce();
    const [, alert] = enqueue.mock.calls[0] ?? [];
    expect(alert).toMatchObject({
      templateKey: "staff.manual_review",
      locale: "en",
      bookingId: h.booking.id,
      data: { review: { reason: notSearchableReason("VXK7M2Q9") } },
    });
    expect(JSON.stringify(alert)).not.toMatch(/fake/i);
    expect(h.logger.warn).toHaveBeenCalledWith(
      { bookingId: h.booking.id, code: "SUPPLIER_ERROR", outcome: "unknown" },
      "bookings.create_order_timeout",
    );
    const logged = JSON.stringify([h.logger.warn.mock.calls, h.logger.error.mock.calls]);
    for (const word of ["payload", "4111111111111111", "TypeError"]) {
      expect(logged).not.toContain(word);
    }
  });

  it("logs the error's name only when the review's alert cannot tell the booking's source [OBE-218 AC6]", async () => {
    const enqueue = vi.fn((..._args: unknown[]) => Promise.resolve());
    const h = createOrderHarness([{ outcome: "unknown" }], { staffRecipients: { enqueue } });
    vi.spyOn(h.internals, "velexisSource").mockRejectedValueOnce(
      new RangeError("platform read payload 4111111111111111"),
    );

    const answer = await h.run();

    // The 504 of a pending booking either way (the alert's locator is then read in the transaction, which this
    // harness does not hold: unknownOutcome's own catch logs it, and the 504 stays the answer).
    expect(answer).toMatchObject({
      code: "SUPPLIER_TIMEOUT",
      status: 504,
      details: { bookingId: h.booking.id },
    });
    expect(h.logger.warn).toHaveBeenCalledWith(
      { bookingId: h.booking.id, errorName: "RangeError" },
      "bookings.source_not_read",
    );
    const logged = JSON.stringify([h.logger.warn.mock.calls, h.logger.error.mock.calls]);
    for (const word of ["payload", "4111111111111111", "platform read"]) {
      expect(logged).not.toContain(word);
    }
  });

  it("fails the booking unsent when the engine throws: an unknown source never reaches a supplier", async () => {
    const h = createOrderHarness([]);
    Object.assign(h.booking, { supplier: "nobody" });

    const answer = await h.run();
    expect(answer).toBeInstanceOf(Error);
    expect(h.failBooking.mock.calls[0]?.[3]).toEqual({ code: "INTERNAL_ERROR", voided: false });
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.fake.calls).toEqual([]);
  });
});

// ---- Check payable through the engine (OBE-142) -------------------------------------------------------------------

/**
 * Steps 2 to 5 of a claimed Stripe booking of the fake source (OBE-142): the harness of Create order with a record step
 * that records (`confirmed`, no ticket), the staff recipients as a spy, and the steps after the record (the capture's
 * safety net, the capture, the issue, the answer) as spies; the fake answers Check payable as `steps` script it.
 */
function checkPayableHarness(steps: Parameters<FakeAdapter["scriptCheckPayable"]>) {
  const enqueue = vi.fn((..._args: unknown[]) => Promise.resolve());
  const h = createOrderHarness([], {
    recorded: { status: "confirmed", coverage: "none" },
    staffRecipients: { enqueue },
  });
  h.fake.scriptCheckPayable(...steps);
  const safetyNet = vi.spyOn(h.internals, "queueCaptureSafetyNet").mockResolvedValue(undefined);
  const capture = vi.spyOn(h.internals, "capture").mockResolvedValue(true);
  const issue = vi.spyOn(h.internals, "issue").mockResolvedValue(undefined);
  const completion = { booking: { status: "confirmed", ticketing: { status: "pending" } } };
  const answer = vi.spyOn(h.internals, "answer").mockResolvedValue(completion);
  vi.spyOn(h.internals, "answeredWarnings").mockImplementation((_booking, warnings) =>
    Promise.resolve([...(warnings as Warning[])]),
  );
  return { ...h, enqueue, safetyNet, capture, issue, answer, completion };
}

/** The words of an outcome other than `payable`, and the fake supplier's name: none is in the staff's alert. */
const NOT_NEUTRAL = /refused|higher|amount|balance|short|unknown|fake/i;

/**
 * A created order that Check payable did not answer `payable` (OBE-142): the `504` of a pending booking, nothing recorded,
 * captured, voided or failed, no reconciliation window or job, the staff-only event and one staff alert in neutral
 * words, and the error log line that names the outcome. `unknown` keeps this path; OBE-170 gives the three refusals the
 * release path, so their case below changes and this helper and the case of `unknown` stay as they are.
 */
async function expectPendingForStaff(
  outcome: "refused" | "higher_amount" | "balance_short" | "unknown",
  error: AppError,
): Promise<void> {
  const h = checkPayableHarness([{ outcome, error }]);

  const answer = await h.run();

  // The answer of a pending booking, as after a lost answer: the same-key replays answer it too.
  expect(answer, outcome).toMatchObject({
    code: "SUPPLIER_TIMEOUT",
    status: 504,
    details: { bookingId: h.booking.id },
    cause: error,
  });
  // No record step (no confirmation, no booking.confirmed e-mail), no capture, nothing voided or failed.
  expect(h.record, outcome).not.toHaveBeenCalled();
  expect(h.updateCheckout, outcome).not.toHaveBeenCalled();
  expect(h.safetyNet, outcome).not.toHaveBeenCalled();
  expect(h.capture, outcome).not.toHaveBeenCalled();
  expect(h.issue, outcome).not.toHaveBeenCalled();
  expect(h.answer, outcome).not.toHaveBeenCalled();
  expect(h.gatewayVoid, outcome).not.toHaveBeenCalled();
  expect(h.failBooking, outcome).not.toHaveBeenCalled();
  // Pending, with no reconciliation window and no reconciliation job: it would record and capture the order.
  expect(h.updateBooking, outcome).toHaveBeenCalledOnce();
  const [, , values] = h.updateBooking.mock.calls[0] ?? [];
  expect(values, outcome).toEqual({ issue_requested: false, updated_at: expect.any(Date) });
  expect(h.bookingsQueue.add, outcome).not.toHaveBeenCalled();
  expect(h.event, outcome).toHaveBeenCalledOnce();
  expect(h.event.mock.calls[0]?.[2], outcome).toMatchObject({
    type: NOT_PAYABLE_EVENT,
    statusFrom: "pending",
    statusTo: "pending",
    data: { checkoutId: "chk_01JA4H1A3C5E7G9J1L3N5Q7S9U" },
    visibleToCustomer: false,
  });
  expect(JSON.stringify(h.event.mock.calls[0]?.[2]), outcome).not.toMatch(NOT_NEUTRAL);
  // One staff alert in neutral words: the same for the four outcomes, naming none of them.
  expect(h.enqueue, outcome).toHaveBeenCalledOnce();
  const [, notification] = h.enqueue.mock.calls[0] ?? [];
  expect(notification, outcome).toMatchObject({
    templateKey: "staff.manual_review",
    bookingId: h.booking.id,
    dedupeKey: `staff.manual_review:${h.booking.id}:${NOT_PAYABLE}`,
  });
  const reason = (notification as { data: { review: { reason: string } } }).data.review.reason;
  expect(reason, outcome).toBe(
    "The order for this booking was created, but it could not be confirmed as payable. The payment was not " +
      "captured and the card authorisation is kept. Check the order with the supplier, then confirm or cancel " +
      "the booking.",
  );
  expect(reason, outcome).not.toMatch(NOT_NEUTRAL);
  // The error log line names the outcome.
  expect(h.logger.error, outcome).toHaveBeenCalledExactlyOnceWith(
    { bookingId: h.booking.id, outcome, code: error.code },
    "bookings.order_not_payable",
  );
  expect(h.fake.callsOf("checkPayable.check"), outcome).toHaveLength(1);
}

describe("Check payable through the engine, with the fake source (OBE-142)", () => {
  it("asks the booking row's source with the created order, between Create order and the record step", async () => {
    const h = checkPayableHarness([]);
    const order: unknown[] = [];
    h.record.mockImplementationOnce(() => {
      order.push(...h.fake.calls.map((call) => call.action), "record");
      return Promise.resolve({ status: "confirmed", coverage: "none" });
    });

    await h.run();

    expect(order).toEqual(["createOrder.create", "checkPayable.check", "record"]);
    const [checked] = h.fake.callsOf("checkPayable.check");
    expect(checked?.context).toMatchObject({
      tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      operation: "checkout.complete",
      requestId: "req-1",
      bookingId: h.booking.id,
    });
    // The created order, as Create order answered it, is what the record step records.
    const [, input] = h.record.mock.calls[0] ?? [];
    expect(checked?.query).toEqual({ order: input?.["order"] });
    expect(checked?.query.order.supplierOrderRef).toBe("fake-order-of-VXK7M2Q9");
  });

  it("goes on to the record step, the capture and the issue for payable only, as before [OBE-142 AC]", async () => {
    const h = checkPayableHarness([{ outcome: "payable" }]);

    expect(await h.run()).toBe(h.completion);
    expect(h.record).toHaveBeenCalledOnce();
    expect(h.updateCheckout.mock.calls[0]?.[2]).toMatchObject({ status: "completed" });
    expect(h.safetyNet).toHaveBeenCalledOnce();
    expect(h.capture).toHaveBeenCalledOnce();
    expect(h.issue).toHaveBeenCalledOnce();
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.failBooking).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.event).not.toHaveBeenCalled();
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it("captures, voids and confirms nothing for unknown: the booking stays pending for the staff [OBE-142 AC]", async () => {
    await expectPendingForStaff("unknown", new AppError("SUPPLIER_TIMEOUT"));
  });

  // OBE-170's release path (plan §4.9: "Check payable refused, or the capture deadline passed: the order is released
  // and the card hold is voided"), changed by design from the path of unknown that this case pinned until OBE-170 (the
  // block's step 6; AGENTS.md §7): one Cancel or release of the created order, the void, the failed booking and the
  // answer of a rejected order in neutral words; nothing recorded, captured or alerted.
  it.each(["refused", "higher_amount", "balance_short"] as const)(
    "releases the order for %s: one Cancel or release, the hold voided, the booking failed, 502 in neutral words [OBE-142 AC; OBE-170 AC2]",
    async (outcome) => {
      const error = new AppError("SUPPLIER_REJECTED");
      const h = checkPayableHarness([{ outcome, error }]);

      const answer = await h.run();

      // The error of a rejected order: 502 SUPPLIER_ERROR, naming no outcome and no supplier.
      expect(answer, outcome).toMatchObject({ code: "SUPPLIER_ERROR", status: 502, cause: error });
      expect(JSON.stringify((answer as AppError).message), outcome).not.toMatch(NOT_NEUTRAL);
      // One release of the created order, with the booking's offices.
      const released = h.fake.callsOf("cancelOrRelease.cancel");
      expect(released, outcome).toHaveLength(1);
      expect(released[0]?.query, outcome).toEqual({
        supplierOrderRef: "fake-order-of-VXK7M2Q9",
        ownerOfficeId: null,
        queuingOfficeId: null,
      });
      expect(released[0]?.context, outcome).toMatchObject({
        operation: "checkout.complete",
        bookingId: h.booking.id,
      });
      // The hold voided, then the booking failed with the check's code and the void's state.
      expect(h.gatewayVoid, outcome).toHaveBeenCalledOnce();
      expect(h.failBooking, outcome).toHaveBeenCalledOnce();
      expect(h.failBooking.mock.calls[0]?.[3], outcome).toEqual({
        code: "SUPPLIER_REJECTED",
        voided: h.voided,
      });
      // No record step, no capture, no issue, no staff alert or event of its own.
      expect(h.record, outcome).not.toHaveBeenCalled();
      expect(h.capture, outcome).not.toHaveBeenCalled();
      expect(h.issue, outcome).not.toHaveBeenCalled();
      expect(h.enqueue, outcome).not.toHaveBeenCalled();
      expect(h.event, outcome).not.toHaveBeenCalled();
      expect(h.logger.error, outcome).not.toHaveBeenCalled();
      expect(h.logger.info, outcome).toHaveBeenCalledWith(
        { bookingId: h.booking.id, outcome, release: "cancelled" },
        "bookings.order_released",
      );
      expect(h.fake.callsOf("checkPayable.check"), outcome).toHaveLength(1);
    },
  );

  it("takes the path of unknown for an error the engine throws: nothing captured, the defect logged [OBE-142]", async () => {
    const h = checkPayableHarness([]);
    const defect = new Error("a defect of the check");
    vi.spyOn(h.fake.checkPayable, "check").mockRejectedValueOnce(defect);

    expect(await h.run()).toMatchObject({ code: "SUPPLIER_TIMEOUT", status: 504 });
    expect(h.logger.error).toHaveBeenCalledWith(
      { bookingId: h.booking.id, err: defect },
      "bookings.check_payable_error",
    );
    expect(h.logger.error).toHaveBeenCalledWith(
      { bookingId: h.booking.id, outcome: "unknown", code: "INTERNAL_ERROR" },
      "bookings.order_not_payable",
    );
    expect(h.record).not.toHaveBeenCalled();
    expect(h.capture).not.toHaveBeenCalled();
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.enqueue).toHaveBeenCalledOnce();
  });

  it("asks no Check payable when Create order did not answer created", async () => {
    for (const step of [
      { outcome: "rejected" as const },
      { outcome: "not_sent" as const },
      { outcome: "unknown" as const },
    ]) {
      const h = createOrderHarness([step]);

      await h.run();

      expect(h.fake.callsOf("checkPayable.check"), step.outcome).toEqual([]);
    }
  });
});

// ---- The release path and the stored values of Check payable (OBE-170) -------------------------------------------

/** The ticketing capability of a source paid from a supplier balance (OBE-144), as PKFare declares it. */
const BALANCE_PAID: SupplierCapabilities["ticketing"] = {
  issuance: "later",
  payment: "supplier_balance",
  ticketNumbersMayBeAbsent: false,
};

/** What a balance-paid source answers `payable` with (OBE-170): the amount it priced and the order's hold end. */
const ORDER_PRICING = { amount: "64.09", currency: "USD", holdEndsAt: new Date("2027-01-01T12:00:00Z") };

describe("Check payable's release path, with the fake source (OBE-170)", () => {
  it("[OBE-170 AC2] releases an order that the source no longer finds (order_not_found) as one it cancelled: the hold voided, the booking failed, 502", async () => {
    const h = checkPayableHarness([{ outcome: "balance_short", error: new AppError("SUPPLIER_REJECTED") }]);
    h.fake.scriptCancelOrRelease({ outcome: "order_not_found" });

    const answer = await h.run();

    expect(answer).toMatchObject({ code: "SUPPLIER_ERROR", status: 502 });
    expect(h.fake.callsOf("cancelOrRelease.cancel")).toHaveLength(1);
    expect(h.gatewayVoid).toHaveBeenCalledOnce();
    expect(h.failBooking.mock.calls[0]?.[3]).toEqual({ code: "SUPPLIER_REJECTED", voided: h.voided });
    expect(h.record).not.toHaveBeenCalled();
    expect(h.capture).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.logger.info).toHaveBeenCalledWith(
      { bookingId: h.booking.id, outcome: "balance_short", release: "order_not_found" },
      "bookings.order_released",
    );
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: "refused", error: new AppError("SUPPLIER_REJECTED") },
    { outcome: "unknown", error: new AppError("SUPPLIER_TIMEOUT") },
    { outcome: "not_sent", error: new AppError("SUPPLIER_NOT_CONFIGURED") },
    { outcome: "version_conflict", error: new AppError("VERSION_CONFLICT") },
  ] as const)(
    "[OBE-170 AC3] takes the path of unknown when the release answers $outcome: pending, the hold kept, nothing voided, 504",
    async (release) => {
      const h = checkPayableHarness([{ outcome: "refused", error: new AppError("SUPPLIER_REJECTED") }]);
      h.fake.scriptCancelOrRelease(release);

      const answer = await h.run();

      expect(answer).toMatchObject({
        code: "SUPPLIER_TIMEOUT",
        status: 504,
        details: { bookingId: h.booking.id },
      });
      expect(h.fake.callsOf("cancelOrRelease.cancel")).toHaveLength(1);
      expect(h.gatewayVoid).not.toHaveBeenCalled();
      expect(h.failBooking).not.toHaveBeenCalled();
      expect(h.record).not.toHaveBeenCalled();
      expect(h.capture).not.toHaveBeenCalled();
      // The staff's alert of a created order that is not payable, once.
      expect(h.enqueue).toHaveBeenCalledOnce();
      expect(h.event.mock.calls[0]?.[2]).toMatchObject({ type: NOT_PAYABLE_EVENT });
      expect(h.logger.error).toHaveBeenCalledWith(
        { bookingId: h.booking.id, outcome: "refused", release: release.outcome, code: release.error.code },
        "bookings.order_release_failed",
      );
      expect(h.logger.error).toHaveBeenCalledWith(
        { bookingId: h.booking.id, outcome: "refused", code: "SUPPLIER_REJECTED" },
        "bookings.order_not_payable",
      );
      expect(h.logger.info).not.toHaveBeenCalledWith(expect.anything(), "bookings.order_released");
    },
  );

  it("[OBE-170 AC3] takes the path of unknown when the release throws: nothing voided, the error's code only in the line", async () => {
    const h = checkPayableHarness([{ outcome: "higher_amount", error: new AppError("SUPPLIER_REJECTED") }]);
    vi.spyOn(h.fake.cancelOrRelease, "cancel").mockRejectedValueOnce(
      new Error("a defect of the release 4111111111111111"),
    );

    expect(await h.run()).toMatchObject({ code: "SUPPLIER_TIMEOUT", status: 504 });
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.failBooking).not.toHaveBeenCalled();
    expect(h.logger.error).toHaveBeenCalledWith(
      { bookingId: h.booking.id, outcome: "higher_amount", release: "thrown", code: "INTERNAL_ERROR" },
      "bookings.order_release_failed",
    );
    expect(JSON.stringify(h.logger.error.mock.calls)).not.toContain("4111111111111111");
    expect(h.enqueue).toHaveBeenCalledOnce();
  });

  it("[OBE-170 AC1] asks a balance-paid source with the stored expected debit and the time asked, and stores what it priced in the record step", async () => {
    const steps: string[] = [];
    const recordOrderRef = vi.fn((..._args: unknown[]) => Promise.resolve(true));
    const recordOrderPricing = vi.fn((..._args: unknown[]) => {
      steps.push("recordOrderPricing");
      return Promise.resolve(true);
    });
    const enqueue = vi.fn((..._args: unknown[]) => Promise.resolve());
    const h = createOrderHarness([], {
      recorded: { status: "confirmed", coverage: "none" },
      staffRecipients: { enqueue },
      ticketing: BALANCE_PAID,
      supplierOrders: { recordOrderRef, recordOrderPricing } as never,
    });
    const expectedDebitOf = vi.fn((..._args: unknown[]) =>
      Promise.resolve({ amount: "65.42", currency: "USD" }),
    );
    Object.assign(h.internals, { pricedOfferRows: { expectedDebitOf } });
    const check = vi
      .spyOn(h.fake.checkPayable, "check")
      .mockResolvedValueOnce({ outcome: "payable", call: null, orderPricing: ORDER_PRICING });
    h.record.mockImplementationOnce(() => {
      steps.push("record");
      return Promise.resolve({ status: "confirmed", coverage: "none" });
    });
    vi.spyOn(h.internals, "queueCaptureSafetyNet").mockResolvedValue(undefined);
    vi.spyOn(h.internals, "capture").mockResolvedValue(true);
    vi.spyOn(h.internals, "issue").mockResolvedValue(undefined);
    vi.spyOn(h.internals, "answer").mockResolvedValue({ booking: { status: "confirmed" } });
    vi.spyOn(h.internals, "answeredWarnings").mockResolvedValue([]);

    await h.run();

    // The priced offer the order was sent for (no re-price here: the checkout's own), read in a tenant transaction.
    expect(expectedDebitOf).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "prc_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    );
    const [, query] = check.mock.calls[0] ?? [];
    expect(query).toEqual({
      order: expect.objectContaining({ supplierOrderRef: "fake-order-of-VXK7M2Q9" }),
      expectedDebit: { amount: "65.42", currency: "USD" },
      askedAt: new Date("2027-01-01T10:00:00Z"),
    });
    // In the record step's transaction, before the record.
    expect(steps).toEqual(["recordOrderPricing", "record"]);
    expect(recordOrderPricing).toHaveBeenCalledExactlyOnceWith(expect.anything(), h.booking.id, "flight", {
      pricedAt: new Date("2027-01-01T10:00:00Z"),
      amount: "64.09",
      currency: "USD",
      holdEndsAt: ORDER_PRICING.holdEndsAt,
      expectedDebit: "65.42",
    });
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it("[OBE-170 AC3] asks a balance-paid source with no expected debit when its priced offer holds none, or the read fails", async () => {
    for (const read of [
      () => Promise.resolve(undefined),
      () => Promise.reject(new Error("the read of prc_01JA4H1A3C5E7G9J1L3N5Q7S9U 65.42")),
    ]) {
      const h = createOrderHarness([], {
        ticketing: BALANCE_PAID,
        supplierOrders: { recordOrderRef: () => Promise.resolve(true) },
      });
      Object.assign(h.internals, { pricedOfferRows: { expectedDebitOf: read } });
      const check = vi.spyOn(h.internals, "checkPayable").mockRejectedValue(new StopAfterRecord("stop"));

      await h.run();

      expect(check.mock.calls[0]?.[2]).toEqual({
        order: expect.objectContaining({ supplierOrderRef: "fake-order-of-VXK7M2Q9" }),
        expectedDebit: undefined,
        askedAt: new Date("2027-01-01T10:00:00Z"),
      });
      expect(JSON.stringify(h.logger.error.mock.calls)).not.toMatch(/65\.42|the read of/);
    }
  });

  it("[OBE-170] stores nothing for a source the agency pays, even when it answers what it priced, and asks it as before", async () => {
    const h = checkPayableHarness([]);
    const check = vi
      .spyOn(h.fake.checkPayable, "check")
      .mockResolvedValueOnce({ outcome: "payable", call: null, orderPricing: ORDER_PRICING });

    expect(await h.run()).toBe(h.completion);
    expect(check.mock.calls[0]?.[1]).toEqual({
      order: expect.objectContaining({ supplierOrderRef: "fake-order-of-VXK7M2Q9" }),
    });
    // The order rows' repository is the harness's unreached one: nothing was written.
    expect(h.record).toHaveBeenCalledOnce();
    expect(h.logger.error).not.toHaveBeenCalled();
  });

  it("[OBE-170; OBE-142's note point (4)] logs the error's name only when the not-payable alert cannot tell the booking's source", async () => {
    const h = checkPayableHarness([{ outcome: "unknown", error: new AppError("SUPPLIER_TIMEOUT") }]);
    vi.spyOn(h.internals, "velexisSource").mockRejectedValueOnce(
      new RangeError("platform read payload 4111111111111111"),
    );

    expect(await h.run()).toMatchObject({ code: "SUPPLIER_TIMEOUT", status: 504 });
    expect(h.logger.warn).toHaveBeenCalledWith(
      { bookingId: h.booking.id, errorName: "RangeError" },
      "bookings.source_not_read",
    );
    const logged = JSON.stringify([h.logger.warn.mock.calls, h.logger.error.mock.calls]);
    for (const word of ["payload", "4111111111111111", "platform read"]) {
      expect(logged).not.toContain(word);
    }
  });

  // From the review of OBE-170: a write of the order pricing that finds no order row, and a failed read of the
  // expected debit, were not pinned (a mutation that ignores the first, or drops the second's line, survived).
  it("[OBE-170 AC1; the review] records nothing when the order row of a balance-paid source cannot take what Check payable priced: the record step's failure path, 504", async () => {
    const recordOrderPricing = vi.fn((..._args: unknown[]) => Promise.resolve(false));
    const enqueue = vi.fn((..._args: unknown[]) => Promise.resolve());
    const h = createOrderHarness([], {
      recorded: { status: "confirmed", coverage: "none" },
      staffRecipients: { enqueue },
      ticketing: BALANCE_PAID,
      supplierOrders: { recordOrderRef: () => Promise.resolve(true), recordOrderPricing } as never,
    });
    Object.assign(h.internals, {
      pricedOfferRows: { expectedDebitOf: () => Promise.resolve({ amount: "65.42", currency: "USD" }) },
    });
    vi.spyOn(h.fake.checkPayable, "check").mockResolvedValueOnce({
      outcome: "payable",
      call: null,
      orderPricing: ORDER_PRICING,
    });
    const capture = vi.spyOn(h.internals, "capture").mockResolvedValue(true);
    const safetyNet = vi.spyOn(h.internals, "queueCaptureSafetyNet").mockResolvedValue(undefined);

    const answer = await h.run();

    expect(recordOrderPricing).toHaveBeenCalledOnce();
    // The order exists, but nothing is recorded: the pending booking's 504, found again like a lost answer.
    expect(answer).toMatchObject({ code: "SUPPLIER_TIMEOUT", status: 504 });
    expect(h.record).not.toHaveBeenCalled();
    expect(h.updateCheckout).not.toHaveBeenCalled();
    expect(h.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: h.booking.id }),
      "bookings.record_failed",
    );
    expect(capture).not.toHaveBeenCalled();
    expect(safetyNet).not.toHaveBeenCalled();
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.failBooking).not.toHaveBeenCalled();
  });

  it("[OBE-170 AC3; the review] logs a failed read of the expected debit by the error's name only, then asks without it", async () => {
    const h = createOrderHarness([], {
      ticketing: BALANCE_PAID,
      supplierOrders: { recordOrderRef: () => Promise.resolve(true) },
    });
    Object.assign(h.internals, {
      pricedOfferRows: {
        expectedDebitOf: () => Promise.reject(new RangeError("the read of 65.42 USD 4111111111111111")),
      },
    });
    const check = vi.spyOn(h.internals, "checkPayable").mockRejectedValue(new StopAfterRecord("stop"));

    await h.run();

    expect(h.logger.error).toHaveBeenCalledWith(
      { pricedOfferId: "prc_01JA4H1A3C5E7G9J1L3N5Q7S9U", errorName: "RangeError" },
      "bookings.expected_debit_not_read",
    );
    expect(check.mock.calls[0]?.[2]).toMatchObject({ expectedDebit: undefined });
    const logged = JSON.stringify([h.logger.warn.mock.calls, h.logger.error.mock.calls]);
    for (const word of ["65.42", "4111111111111111", "the read of"]) {
      expect(logged).not.toContain(word);
    }
  });
});

// ---- Request ticketing through the engine (OBE-132) ----------------------------------------------------------------

/**
 * A transaction whose reads of `booking_events` answer the events the harness recorded, filtered by their `type`
 * (OBE-132): the claim's cancellation facts and `ticketingAcceptedOf` read them; every other table answers nothing.
 */
function eventsTrx(events: ReadonlyArray<Record<string, unknown>>): unknown {
  return {
    selectFrom: (table: string) => {
      const types: Array<(type: unknown) => boolean> = [];
      const rows = (): Array<Record<string, unknown>> =>
        table === "booking_events"
          ? events.filter((event) => types.every((test) => test(event["type"])))
          : [];
      const chain: Record<string, unknown> = new Proxy(
        {},
        {
          get: (_target, name) => {
            if (name === "then") {
              return undefined;
            }
            if (name === "execute") {
              return () => Promise.resolve(rows().map((event) => ({ id: "evt_1", ...event })));
            }
            if (name === "executeTakeFirst") {
              return () =>
                Promise.resolve(rows()[0] === undefined ? undefined : { id: "evt_1", ...rows()[0] });
            }
            if (name === "where") {
              return (column: unknown, op: unknown, value: unknown) => {
                if (column === "type") {
                  types.push(
                    op === "in" ? (type) => (value as unknown[]).includes(type) : (type) => type === value,
                  );
                }
                return chain;
              };
            }
            return () => chain;
          },
        },
      );
      return chain;
    },
  };
}

/**
 * Step 5 (issue) of a confirmed booking whose row names `supplier` (OBE-132), with the engine over the fake source
 * (`capabilities` declared, `steps` scripted) and, for Amadeus, the Amadeus adapter with a stub client answering
 * `issue`. The booking's columns follow `updateBooking`, the events `recorder.event`, so a second `run` sees the first.
 */
function issueHarness(
  options: {
    readonly supplier?: string;
    readonly capabilities?: Partial<SupplierCapabilities>;
    readonly steps?: Parameters<FakeAdapter["scriptRequestTicketing"]>;
    readonly issue?: () => Promise<unknown>;
    /** The fake source also serves the Amadeus row, with `capabilities` (the engine's declaration of that row). */
    readonly fakeServesAmadeus?: boolean;
  } = {},
) {
  const supplier = options.supplier ?? FAKE_SUPPLIER;
  const fake = new FakeAdapter(
    options.capabilities === undefined ? {} : { capabilities: options.capabilities },
  );
  fake.scriptRequestTicketing(...(options.steps ?? []));
  const issueFlightOrder = vi.fn((..._args: unknown[]) =>
    (options.issue ?? (() => Promise.reject(new Error("no answer"))))(),
  );
  const booking: Record<string, unknown> = {
    id: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    reference: "VXK7M2Q9",
    environment: "test",
    status: "confirmed",
    supplier,
    supplyId: supplier === FAKE_SUPPLIER ? "sup_fake" : null,
    customerId: null,
    recordLocator: "ABC123",
    ticketingStatus: "pending",
    ticketingAttempts: 0,
    queuingOfficeId: "NCE1A0955",
    ownerOfficeId: "NCE1A0956",
  };
  const COLUMNS: Readonly<Record<string, string>> = {
    status: "status",
    ticketing_status: "ticketingStatus",
    ticketing_attempts: "ticketingAttempts",
  };
  const updateBooking = vi.fn((_trx: unknown, _id: string, values: Record<string, unknown>) => {
    for (const [column, value] of Object.entries(values)) {
      const field = COLUMNS[column];
      if (field !== undefined) {
        booking[field] = value;
      }
    }
    return Promise.resolve();
  });
  const events: Array<Record<string, unknown>> = [];
  const event = vi.fn((_trx: unknown, _id: string, recorded: Record<string, unknown>) => {
    events.push(recorded);
    return Promise.resolve();
  });
  const ticketRows = vi.fn((_id: string, order: { tickets: ReadonlyArray<{ documentNumber: string }> }) =>
    order.tickets.map((ticket) => ({ document_number: ticket.documentNumber })),
  );
  const insertTickets = vi.fn((_trx: unknown, _rows: unknown) => Promise.resolve());
  const enqueue = vi.fn((_trx: unknown, _alert: Record<string, unknown>) => Promise.resolve());
  const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const unreached = new Proxy(
    {},
    {
      get: (_target, name) => {
        throw new Error(`not reached in this case: ${String(name)}`);
      },
    },
  ) as never;
  const trx = eventsTrx(events);
  const orchestrator = new BookingOrchestrator(
    { run: (work: (trx: unknown) => unknown) => Promise.resolve(work(trx)) } as never,
    { requestId: () => "req-1" } as never,
    unreached, // callers
    unreached, // requestContext
    unreached, // customers
    {
      booking: vi.fn(() => Promise.resolve({ ...booking })),
      updateBooking,
      travelerIds: vi.fn(() => Promise.resolve(new Map([["1", "trv_01JA4H1A3C5E7G9J1L3N5Q7S9U"]]))),
      insertTickets,
    } as never,
    unreached, // checkouts
    unreached, // payments: no cancellation holds the booking
    unreached, // checkoutDocuments
    unreached, // bookingDocuments
    { event, ticketRows } as never,
    unreached, // pricedOffers
    engineOf({
      [FAKE_SUPPLIER]: fake,
      [AMADEUS_SUPPLIER]:
        options.fakeServesAmadeus === true ? fake : new AmadeusAdapter({ issueFlightOrder } as never),
    }),
    unreached, // gateway
    { enqueue } as never,
    unreached, // paymentsQueue
    unreached, // bookingsQueue
    unreached, // reconcile
    unreached, // guestAccess
    { now: () => new Date("2027-01-01T10:00:00Z") } as never,
    unreached, // ids
    logger as never,
    { get: () => "example.test" } as never,
  );
  const order = fakeOrder({
    supplierOrderRef: "fake-order-of-VXK7M2Q9",
    offers: [fakeOffer({ supplierOfferRef: "1" })],
  });
  const tenant = {
    tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    key: "alpha",
    schemaName: "tenant_alpha",
    environment: "test",
    actor: { type: "guest", id: null },
    requestId: "req-1",
  };
  const warnings: Warning[] = [];
  const internals = orchestrator as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const run = async (): Promise<void> => {
    await internals["issue"]?.(tenant, { ...booking }, order, warnings, false, "en");
  };
  return {
    fake,
    run,
    booking,
    events,
    updateBooking,
    ticketRows,
    insertTickets,
    enqueue,
    issueFlightOrder,
    logger,
    order,
    warnings,
    /** The values of the result transaction's update (the last `updateBooking`). */
    result: (): Record<string, unknown> => updateBooking.mock.calls.at(-1)?.[2] ?? {},
  };
}

const NOW = new Date("2027-01-01T10:00:00Z");

describe("Request ticketing through the engine, with the fake source (OBE-132)", () => {
  it("asks the booking row's source with the order's reference, its offers and the booking's offices, never the client", async () => {
    const h = issueHarness();
    await h.run();

    const [sent, ...more] = h.fake.callsOf("requestTicketing.request");
    expect(more).toEqual([]);
    expect(sent?.context).toMatchObject({
      tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U",
      operation: "checkout.complete",
      requestId: "req-1",
      bookingId: h.booking["id"],
    });
    expect(sent?.query).toEqual({
      supplierOrderRef: "fake-order-of-VXK7M2Q9",
      supplierOfferRefs: ["1"],
      ownerOfficeId: "NCE1A0956",
      queuingOfficeId: "NCE1A0955",
    });
    // The claim (T3) as before: in progress, one more attempt, no next attempt.
    expect(h.updateBooking.mock.calls[0]?.[2]).toEqual({
      ticketing_status: "in_progress",
      ticketing_requested_at: NOW,
      ticketing_attempts: 1,
      ticketing_last_attempt_at: NOW,
      ticketing_next_attempt_at: null,
      updated_at: NOW,
    });
    expect(h.issueFlightOrder).not.toHaveBeenCalled();
  });

  it("records the tickets of issued as before: the rows, ticketed, the redacted snapshot and booking.ticketed", async () => {
    const h = issueHarness();
    await h.run();

    expect(h.ticketRows).toHaveBeenCalledOnce();
    const [, given] = h.ticketRows.mock.calls[0] ?? [];
    const [ticket] = (given as unknown as { tickets: Array<Record<string, unknown>> }).tickets;
    // The neutral ticket with its redacted details as the document (booking-sync.service.ts `ticketsOf`).
    expect(ticket?.["raw"]).toEqual(ticket?.["details"]);
    expect(h.insertTickets).toHaveBeenCalledOnce();
    expect(h.result()).toMatchObject({
      status: "ticketed",
      ticketing_status: "issued",
      issued_at: NOW,
      ticketing_error_code: null,
      ticketing_error: null,
    });
    // The answer's order snapshot, which the adapter redacted, stored as it came.
    expect(JSON.parse(String(h.result()["order_snapshot"]))).toMatchObject({
      supplier: FAKE_SUPPLIER,
      order: "fake-order-of-VXK7M2Q9",
    });
    expect(h.events.map((recorded) => recorded["type"])).toEqual(["booking.ticketed"]);
    expect(h.events[0]).toMatchObject({
      statusFrom: "confirmed",
      statusTo: "ticketed",
      visibleToCustomer: true,
    });
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("stores accepted as a booking event: no ticket row, not ticketed, pending with no next attempt, and no second request [OBE-132 AC]", async () => {
    const h = issueHarness({ steps: [{ outcome: "accepted" }] });
    await h.run();

    expect(h.ticketRows).not.toHaveBeenCalled();
    expect(h.insertTickets).not.toHaveBeenCalled();
    expect(h.result()).toEqual({
      ticketing_status: "pending",
      ticketing_next_attempt_at: null,
      ticketing_error_code: null,
      ticketing_error: null,
      updated_at: NOW,
    });
    expect(h.result()).not.toHaveProperty("status");
    expect(h.booking["status"]).toBe("confirmed");
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      type: TICKETING_ACCEPTED_EVENT,
      statusFrom: "confirmed",
      statusTo: "confirmed",
      data: { attempt: 1 },
      visibleToCustomer: false,
    });
    expect(h.enqueue).not.toHaveBeenCalled();

    // The booking is `pending` again, so only the acceptance read in the claim keeps a second request from leaving.
    await h.run();
    expect(h.fake.callsOf("requestTicketing.request")).toHaveLength(1);
    expect(h.updateBooking).toHaveBeenCalledTimes(2);
    expect(h.events).toHaveLength(1);
  });

  it("schedules no next attempt and alerts the staff for each failure of a source paid from a supplier balance, never sending it again [OBE-132 AC]", async () => {
    for (const step of [
      { outcome: "rejected" },
      { outcome: "balance_refused", error: new AppError("PAYMENT_DECLINED") },
      { outcome: "unknown" },
      { outcome: "unknown", unreadable: true },
    ] as const) {
      const h = issueHarness({
        capabilities: {
          ticketing: { issuance: "later", payment: "supplier_balance", ticketNumbersMayBeAbsent: true },
        },
        steps: [step],
      });
      await h.run();
      const code =
        "unreadable" in step
          ? "TICKETING_FAILED"
          : "error" in step
            ? "PAYMENT_DECLINED"
            : step.outcome === "unknown"
              ? "SUPPLIER_TIMEOUT"
              : "TICKETING_FAILED";

      expect(h.result(), step.outcome).toEqual({
        ticketing_status: "failed",
        ticketing_next_attempt_at: null,
        ticketing_error_code: code,
        ticketing_error: `The ticketing request failed: ${code}`,
        updated_at: NOW,
      });
      expect(h.events).toEqual([
        expect.objectContaining({
          type: "booking.ticketing_failed",
          data: { attempt: 1, code, retried: false },
          visibleToCustomer: false,
        }),
      ]);
      expect(h.enqueue).toHaveBeenCalledOnce();
      const [, alert] = h.enqueue.mock.calls[0] ?? [];
      expect(alert).toMatchObject({
        templateKey: "staff.manual_review",
        locale: "en",
        bookingId: h.booking["id"],
        dedupeKey: `staff.manual_review:${String(h.booking["id"])}:ticketing_not_resent`,
      });
      // Neutral words: no supplier, no airline, no code of the supplier.
      const reason = JSON.stringify(alert);
      for (const word of [FAKE_SUPPLIER, "Amadeus", "airline", code]) {
        expect(reason).not.toContain(word);
      }
      expect(h.ticketRows).not.toHaveBeenCalled();

      // Nothing is sent again: the booking is `failed`, and its claim leaves it.
      await h.run();
      expect(h.fake.callsOf("requestTicketing.request")).toHaveLength(1);
    }
  });

  it("writes no next attempt for a failed issuance of a source other than Amadeus, paid by the agency (bookings_supplier_fence_ck) [OBE-132]", async () => {
    const h = issueHarness({ steps: [{ outcome: "rejected" }] });
    await h.run();

    expect(h.result()).toMatchObject({ ticketing_status: "failed", ticketing_next_attempt_at: null });
    expect(h.enqueue).toHaveBeenCalledOnce();
    expect(
      h.updateBooking.mock.calls.every(
        ([, , values]) => (values["ticketing_next_attempt_at"] ?? null) === null,
      ),
    ).toBe(true);
  });

  it("sends no failure again for a source the ticketing job serves when it is declared paid from a supplier balance [OBE-132 step 5]", async () => {
    // The row names a supplier of TICKETING_SUPPLIERS (Amadeus), but its declaration says the tickets are paid from a
    // supplier balance: the declaration decides, so no next attempt, the failure not re-sent and the staff alerted.
    for (const step of [
      { outcome: "rejected" },
      { outcome: "balance_refused", error: new AppError("PAYMENT_DECLINED") },
      { outcome: "unknown" },
    ] as const) {
      const h = issueHarness({
        supplier: AMADEUS_SUPPLIER,
        fakeServesAmadeus: true,
        capabilities: {
          ticketing: { issuance: "later", payment: "supplier_balance", ticketNumbersMayBeAbsent: true },
        },
        steps: [step],
      });
      await h.run();

      expect(h.result(), step.outcome).toMatchObject({
        ticketing_status: "failed",
        ticketing_next_attempt_at: null,
      });
      expect(h.events).toEqual([
        expect.objectContaining({
          type: "booking.ticketing_failed",
          data: expect.objectContaining({ retried: false }),
        }),
      ]);
      expect(h.enqueue).toHaveBeenCalledOnce();
      expect(h.issueFlightOrder).not.toHaveBeenCalled();
      expect(h.fake.callsOf("requestTicketing.request")).toHaveLength(1);
    }
  });

  it("fails an unknown source unsent, with no next attempt, and alerts the staff", async () => {
    const h = issueHarness({ supplier: "nobody" });
    await h.run();

    expect(h.result()).toMatchObject({
      ticketing_status: "failed",
      ticketing_next_attempt_at: null,
      ticketing_error_code: "INTERNAL_ERROR",
    });
    expect(h.fake.calls).toEqual([]);
    expect(h.enqueue).toHaveBeenCalledOnce();
  });

  it("keeps the warnings of an answer, marked as the supplier's", async () => {
    const warning = { code: 4321, title: "LATER", detail: "The tickets follow." };
    const h = issueHarness({ steps: [{ outcome: "accepted", warnings: [warning] }] });
    await h.run();

    expect(h.warnings).toEqual([warning]);
  });
});

describe("Request ticketing through the engine, with the Amadeus adapter (OBE-132)", () => {
  const CALL = {
    supplierRequestId: "sreq_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    officeId: "NCE1A0956",
    status: 201,
    durationMs: 12,
    correlationId: null,
    attempts: 1,
  };

  it("sends the Flight Order Issue of before and records its tickets and redacted snapshot as before", async () => {
    const body = buildCreatedOrderBody({ tickets: "full" });
    const h = issueHarness({
      supplier: AMADEUS_SUPPLIER,
      issue: () => Promise.resolve({ body, call: CALL }),
    });
    await h.run();

    expect(h.issueFlightOrder).toHaveBeenCalledOnce();
    expect(h.issueFlightOrder.mock.calls[0]).toEqual([
      {
        tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U",
        environment: "test",
        operation: "checkout.complete",
        requestId: "req-1",
        bookingId: h.booking["id"],
        orderOffice: "NCE1A0956",
      },
      { flightOrderId: "fake-order-of-VXK7M2Q9", body: buildIssueRequest(["1"]) },
    ]);
    const read = readCreatedOrder(body);
    expect(h.result()).toMatchObject({
      status: "ticketed",
      ticketing_status: "issued",
      order_snapshot: JSON.stringify(redactPayload(read?.data)),
    });
    expect(h.ticketRows.mock.calls[0]?.[1]).toMatchObject({
      tickets: [{ documentNumber: "000-0000000001", documentType: "ETICKET", travelerId: "1" }],
    });
    expect(h.events[0]).toMatchObject({
      type: "booking.ticketed",
      supplierRequestId: CALL.supplierRequestId,
    });
  });

  it("takes the failure path and retry schedule of before for every other outcome, with no staff alert [OBE-132 step 3]", async () => {
    for (const [issue, code] of [
      [() => Promise.reject(httpError(400, 9112)), "TICKETING_FAILED"],
      [
        () =>
          Promise.reject(
            new AppError("SUPPLIER_ERROR", {
              cause: new AmadeusCallError("issueFlightOrder", { kind: "http", status: 500, issues: [] }),
            }),
          ),
        "SUPPLIER_ERROR",
      ],
      [() => Promise.resolve({ body: {}, call: CALL }), "TICKETING_FAILED"],
      [() => Promise.resolve({ body: buildCreatedOrderBody(), call: CALL }), "TICKETING_FAILED"],
    ] as const) {
      const h = issueHarness({ supplier: AMADEUS_SUPPLIER, issue });
      await h.run();

      expect(h.result(), code).toEqual({
        ticketing_status: "failed",
        ticketing_next_attempt_at: new Date(NOW.getTime() + FIRST_TICKETING_RETRY_MS),
        ticketing_error_code: code,
        ticketing_error: `Flight Order Issue failed: ${code}`,
        updated_at: NOW,
      });
      expect(h.events).toEqual([
        expect.objectContaining({
          type: "booking.ticketing_failed",
          summary: "The airline did not issue the tickets yet; the issuance is retried.",
          data: { attempt: 1, code },
          visibleToCustomer: false,
        }),
      ]);
      expect(h.enqueue).not.toHaveBeenCalled();
      expect(h.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ code }), "bookings.issue_failed");
    }
  });
});

// ---- The airline-card completion and the replay, by the source (OBE-129) -------------------------------------------

/** The stop of the airline-card harness once step 0 is past the source's check (the checkout's children are read). */
class PastTheSourceCheck extends Error {}

/** Test data only: Visa's documented test PAN and a made-up security code, holder and expiry. */
const CARD_PAN = "4111111111111111";
const CARD_HOLDER = "Jorge Gonzales";

/** A process-wide unreached stand-in: any member read fails the case. */
const unreachedStandIn = (): never =>
  new Proxy(
    {},
    {
      get: (_target, name) => {
        throw new Error(`not reached in this case: ${String(name)}`);
      },
    },
  ) as never;

const OBE129_TENANT = {
  tenantId: "ten_01JA4H1A3C5E7G9J1L3N5Q7S9U",
  key: "alpha",
  schemaName: "tenant_alpha",
  environment: "test",
  actor: { type: "guest", id: null },
  requestId: "req_01JA4H1A3C5E7G9J1L3N5Q7S9U",
} as unknown as RequestTenant;

/**
 * checkout.completeWithAirlineCard (OBE-129) of an open guest checkout whose priced offer's row names `supplier`, with
 * the engine over the fake source (its declaration's payment methods `paymentMethods` when given) and the Amadeus
 * adapter: step 0 up to the checkout's children, which stop the case (`PastTheSourceCheck`); everything after them is
 * unreached.
 */
function airlineCardHarness(supplier: string, paymentMethods?: SupplierCapabilities["paymentMethods"]) {
  const NOW = new Date("2026-12-08T10:00:00.000Z");
  const fake = new FakeAdapter(paymentMethods === undefined ? {} : { capabilities: { paymentMethods } });
  const engine = engineOf({ [FAKE_SUPPLIER]: fake, [AMADEUS_SUPPLIER]: new AmadeusAdapter({} as never) });
  const placement = vi.spyOn(engine, "orderPlacement");
  const createOrder = vi.spyOn(engine, "createOrder");
  const checkout = {
    id: "chk_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    environment: "test",
    status: "payment_pending",
    expiresAt: new Date(NOW.getTime() + 15 * 60_000),
    pricedOfferId: "prc_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    customerId: null,
    isGuest: true,
  };
  const children = vi.fn(() => Promise.reject(new PastTheSourceCheck("past the source's check")));
  const payment = vi.fn();
  const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const orchestrator = new BookingOrchestrator(
    { run: (work: (trx: unknown) => Promise<unknown>) => work({}) } as never, // tx
    { require: () => OBE129_TENANT, requestId: () => undefined } as never, // tenants
    unreachedStandIn(), // callers: a guest checkout is open to its caller
    { isConsoleScope: () => false } as never, // requestContext
    unreachedStandIn(), // customers
    {
      bookingOfCheckout: vi.fn(() => Promise.resolve(undefined)),
      settings: vi.fn(() =>
        Promise.resolve({
          paymentTiming: "authorize_before_booking",
          ticketingPolicy: "issue_after_payment",
          defaultLocale: "en",
        }),
      ),
    } as never,
    { checkout: vi.fn(() => Promise.resolve(checkout)), children } as never,
    { payment } as never,
    unreachedStandIn(), // checkoutDocuments
    unreachedStandIn(), // bookingDocuments
    unreachedStandIn(), // recorder
    {
      forCheckout: vi.fn(() =>
        Promise.resolve({ row: { id: checkout.pricedOfferId, supplier, supplyId: null }, pricedOffer: {} }),
      ),
    } as never,
    engine,
    unreachedStandIn(), // gateway
    unreachedStandIn(), // staffRecipients
    unreachedStandIn(), // paymentsQueue
    unreachedStandIn(), // bookingsQueue
    unreachedStandIn(), // reconcile
    unreachedStandIn(), // guestAccess
    { now: () => NOW } as never,
    unreachedStandIn(), // ids
    logger as never,
    { get: () => "example.test" } as never,
  );
  const card = SensitiveCard.from({
    brand: "VISA",
    holderName: CARD_HOLDER,
    number: CARD_PAN,
    expiryMonth: 7,
    expiryYear: 2030,
    securityCode: "123",
  });
  const beforeSend = vi.fn(() => Promise.resolve());
  const declined = vi.fn((_booking: unknown, error: AppError) => Promise.resolve(error));
  const run = (): Promise<unknown> =>
    orchestrator
      .completeWithAirlineCard({
        checkoutId: checkout.id,
        paymentId: "pay_01JA4H1A3C5E7G9J1L3N5Q7S9U",
        expectedTotal: { amount: "98.47", currency: "EUR" },
        card,
        beforeSend,
        declined,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
  return { run, fake, placement, createOrder, children, payment, logger, beforeSend, declined };
}

describe("checkout.completeWithAirlineCard by the checkout's source (OBE-129)", () => {
  it("[OBE-129 AC1] refuses a checkout of the fake source 403 FEATURE_DISABLED before the claim and any supplier call", async () => {
    const h = airlineCardHarness(FAKE_SUPPLIER);

    const error = await h.run();

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({
      code: "FEATURE_DISABLED",
      status: 403,
      details: { feature: "airlineCard" },
    });
    expect((error as AppError).message).toBe(airlineCardNotTaken().message);
    // The answer of the method switched off, in neutral words: no supplier's name.
    expect((error as AppError).message).not.toMatch(/fake|amadeus/i);
    // Nothing past the source's check: no traveller read, no payment read or changed, no placement, no order, no call.
    expect(h.children).not.toHaveBeenCalled();
    expect(h.payment).not.toHaveBeenCalled();
    expect(h.placement).not.toHaveBeenCalled();
    expect(h.createOrder).not.toHaveBeenCalled();
    expect(h.fake.calls).toEqual([]);
    expect(h.beforeSend).not.toHaveBeenCalled();
    expect(h.declined).not.toHaveBeenCalled();
    // One info line with the checkout and the source; the card reaches no log line.
    expect(h.logger.info).toHaveBeenCalledExactlyOnceWith(
      { checkoutId: "chk_01JA4H1A3C5E7G9J1L3N5Q7S9U", supplier: FAKE_SUPPLIER },
      "bookings.airline_card_not_taken",
    );
    const logged = JSON.stringify([
      h.logger.info.mock.calls,
      h.logger.warn.mock.calls,
      h.logger.error.mock.calls,
      error,
    ]);
    for (const value of [CARD_PAN, CARD_PAN.slice(-12), CARD_HOLDER, CARD_HOLDER.toUpperCase(), "2030"]) {
      expect(logged).not.toContain(value);
    }
  });

  it("goes on for the Amadeus source, and for a fake source scripted to take the airline card", async () => {
    for (const h of [
      airlineCardHarness(AMADEUS_SUPPLIER),
      airlineCardHarness(FAKE_SUPPLIER, { collected: true, airlineCard: true }),
    ]) {
      const error = await h.run();

      expect(error).toBeInstanceOf(PastTheSourceCheck);
      expect(h.children).toHaveBeenCalledOnce();
      expect(h.logger.info).not.toHaveBeenCalled();
      expect(h.fake.calls).toEqual([]);
    }
  });

  it("refuses a checkout whose priced offer names no known source through the routing, as the placement did", async () => {
    const h = airlineCardHarness("gone");

    const error = await h.run();

    expect((error as Error).name).toBe("UnknownSourceError");
    expect(h.children).not.toHaveBeenCalled();
    expect(h.placement).not.toHaveBeenCalled();
  });
});

/**
 * The replay hook of the completions (OBE-129) over a booking row of `supplier` in `status`: the engine over the fake
 * source and the Amadeus adapter; the booking's children are unreached, so only an answer that reads no row passes.
 */
function replayHarness(supplier: string, status: string) {
  const engine = engineOf({
    [FAKE_SUPPLIER]: new FakeAdapter(),
    [AMADEUS_SUPPLIER]: new AmadeusAdapter({} as never),
  });
  const capabilitiesOf = vi.spyOn(engine, "capabilitiesOf");
  const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const bookingId = "bkg_01JA4H1A3C5E7G9J1L3N5Q";
  const booking = vi.fn(() =>
    Promise.resolve({
      id: bookingId,
      environment: "test",
      status,
      supplier,
      supplyId: null,
      checkoutId: null,
    }),
  );
  const orchestrator = new BookingOrchestrator(
    { run: (work: (trx: unknown) => Promise<unknown>) => work({}) } as never, // tx
    { require: () => OBE129_TENANT, requestId: () => undefined } as never, // tenants
    unreachedStandIn(), // callers
    { isConsoleScope: () => false } as never, // requestContext
    unreachedStandIn(), // customers
    { booking } as never,
    unreachedStandIn(), // checkouts
    unreachedStandIn(), // payments
    unreachedStandIn(), // checkoutDocuments
    unreachedStandIn(), // bookingDocuments
    unreachedStandIn(), // recorder
    unreachedStandIn(), // pricedOffers
    engine,
    unreachedStandIn(), // gateway
    unreachedStandIn(), // staffRecipients
    unreachedStandIn(), // paymentsQueue
    unreachedStandIn(), // bookingsQueue
    unreachedStandIn(), // reconcile
    unreachedStandIn(), // guestAccess
    { now: () => new Date() } as never,
    unreachedStandIn(), // ids
    logger as never,
    { get: () => "example.test" } as never,
  );
  const stored = {
    status: 504,
    headers: { "cache-control": "no-store" },
    setCookie: [],
    body: { error: { code: "SUPPLIER_TIMEOUT", details: { bookingId } } },
  };
  const record = {
    operationId: "completeCheckoutWithAirlineCard",
    resource: { type: "booking", id: bookingId },
    response: stored,
  } as unknown as IdempotencyRecord;
  return { replay: () => orchestrator.replay(record), capabilitiesOf, logger, bookingId, stored };
}

describe("the replay of a completion by the booking's source (OBE-129)", () => {
  it("[OBE-129 AC2] answers the stored 504 for a supplier no adapter serves, whatever its status, and logs its id at error level", async () => {
    for (const status of ["pending", "confirmed", "ticketed", "failed"]) {
      const h = replayHarness("gone", status);

      const answer = await h.replay();

      expect(answer, status).toEqual({
        ...h.stored,
        body: { error: { code: "SUPPLIER_TIMEOUT", details: { bookingId: h.bookingId, replayed: true } } },
      });
      expect(h.logger.error, status).toHaveBeenCalledExactlyOnceWith(
        { bookingId: h.bookingId },
        "bookings.replay_source_unknown",
      );
      expect(h.capabilitiesOf, status).toHaveBeenCalledWith({ supplier: "gone", supplyId: null });
    }
  });

  it("answers the same 504 for a pending booking of a served source, reading its row's supplier, and logs nothing", async () => {
    for (const supplier of [FAKE_SUPPLIER, AMADEUS_SUPPLIER]) {
      const h = replayHarness(supplier, "pending");

      const answer = await h.replay();

      expect(answer, supplier).toMatchObject({
        status: 504,
        body: { error: { code: "SUPPLIER_TIMEOUT", details: { bookingId: h.bookingId, replayed: true } } },
      });
      expect(h.capabilitiesOf, supplier).toHaveBeenCalledWith({ supplier, supplyId: null });
      expect(h.logger.error, supplier).not.toHaveBeenCalled();
    }
  });
});

/**
 * `recordSending` of a claimed booking (OBE-169), on a transaction fake that commits its writes only when the work
 * resolves: a throw rolls them back, as PostgreSQL does. The order rows' repository and the priced offers' consume are
 * fakes that write into the transaction; `repricedBookingValues` is stubbed (its amounts are OBE-042's).
 */
function sendingHarness(
  options: {
    /** The source's ticketing payment, as step 0 read it. */
    readonly payment?: "agency" | "supplier_balance";
    /** The placement's member (`pricesAgainBeforeOrder`); absent by default. */
    readonly pricesAgain?: boolean;
    /** The order row the booking already has, and whether its write-ahead is set. */
    readonly existingOrder?: { readonly writtenAhead: boolean };
    /** What the consume answers. */
    readonly consumed?: boolean;
    /** Whether the re-price ran (an accepted re-price's priced offer). */
    readonly repriced?: boolean;
  } = {},
) {
  type Write = readonly [string, ...unknown[]];
  const committed: Write[] = [];
  const now = new Date("2027-01-01T10:00:00Z");
  const tx = {
    run: async (work: (trx: { writes: Write[] }) => Promise<unknown>) => {
      const trx = { writes: [] as Write[] };
      const result = await work(trx);
      committed.push(...trx.writes);
      return result;
    },
  };
  const order = { id: "bso_01JA4H1A3C5E7G9J1L3N5Q7S9U" };
  let writtenAhead = options.existingOrder?.writtenAhead ?? false;
  const supplierOrders = {
    orderOfBooking: vi.fn((_trx: unknown, _bookingId: string, _kind: string) =>
      Promise.resolve(options.existingOrder === undefined ? undefined : order),
    ),
    insertOrder: vi.fn((trx: { writes: Write[] }, row: Record<string, unknown>) => {
      trx.writes.push(["insertOrder", row]);
      return Promise.resolve(order);
    }),
    setOrderWriteAhead: vi.fn((trx: { writes: Write[] }, id: string, at: Date) => {
      if (writtenAhead) {
        return Promise.resolve(false);
      }
      writtenAhead = true;
      trx.writes.push(["setOrderWriteAhead", id, at]);
      return Promise.resolve(true);
    }),
  };
  const pricedOfferRows = {
    consumePriceReference: vi.fn((trx: { writes: Write[] }, id: string, at: Date) => {
      if (options.consumed === false) {
        return Promise.resolve(false);
      }
      trx.writes.push(["consumePriceReference", id, at]);
      return Promise.resolve(true);
    }),
  };
  const updateBooking = vi.fn((trx: { writes: Write[] }, id: string, values: Record<string, unknown>) => {
    trx.writes.push(["updateBooking", id, values]);
    return Promise.resolve();
  });
  const locked = {
    id: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U",
    status: "pending",
    reconcileOutcome: null,
    issueRequested: false,
  };
  const logger = { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const unreached = new Proxy(
    {},
    {
      get: (_target, name) => {
        throw new Error(`not reached in this case: ${String(name)}`);
      },
    },
  ) as never;
  const orchestrator = new BookingOrchestrator(
    tx as never,
    unreached, // tenants
    unreached, // callers
    unreached, // requestContext
    unreached, // customers
    { updateBooking } as never,
    unreached, // checkouts
    unreached, // payments
    unreached, // checkoutDocuments
    unreached, // bookingDocuments
    unreached, // recorder
    unreached, // pricedOffers
    engineOf({}),
    unreached, // gateway
    unreached, // staffRecipients
    unreached, // paymentsQueue
    unreached, // bookingsQueue
    { lock: vi.fn(() => Promise.resolve(locked)) } as never,
    unreached, // guestAccess
    { now: () => now } as never,
    unreached, // ids
    logger as never,
    { get: () => "example.test" } as never,
  );
  Object.assign(orchestrator, { supplierOrders, pricedOfferRows });
  const internals = orchestrator as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  vi.spyOn(internals, "repricedBookingValues").mockReturnValue({ priced_offer_id: "prc_repriced" } as never);
  const prepared = {
    ticketing: {
      issuance: "later",
      payment: options.payment ?? "supplier_balance",
      ticketNumbersMayBeAbsent: false,
    },
  };
  const claim = {
    booking: { id: locked.id, supplier: "pkfare", supplyId: "sup_0000000000000001" },
    payment: { id: "pay_01JA4H1A3C5E7G9J1L3N5Q7S9U" },
    placement: {
      connectionId: null,
      queuingOfficeId: null,
      ownerOfficeId: null,
      ...(options.pricesAgain === undefined ? {} : { pricesAgainBeforeOrder: options.pricesAgain }),
    },
  };
  const sent = {
    repriced: options.repriced === false ? undefined : { priced: { row: { id: "prc_repriced" } } },
    issue: false,
    card: undefined,
  };
  const run = async (): Promise<unknown> => {
    try {
      return await internals["recordSending"]?.(prepared, claim, sent);
    } catch (error) {
      return error;
    }
  };
  return { run, committed, supplierOrders, pricedOfferRows, updateBooking, logger, now, order, locked };
}

describe("step 2's money rules 1 and 2 in recordSending (OBE-169)", () => {
  it("[OBE-169 AC1] commits the order row and its write-ahead, then consumes the re-priced reference, in one transaction before anything is sent", async () => {
    const h = sendingHarness({ pricesAgain: true });

    expect(await h.run()).toBeUndefined();
    expect(h.committed).toEqual([
      [
        "insertOrder",
        {
          bookingId: h.locked.id,
          supplier: "pkfare",
          supplyId: "sup_0000000000000001",
          kind: "flight",
          now: h.now,
        },
      ],
      ["setOrderWriteAhead", h.order.id, h.now],
      ["consumePriceReference", "prc_repriced", h.now],
      [
        "updateBooking",
        h.locked.id,
        { priced_offer_id: "prc_repriced", issue_requested: false, updated_at: h.now },
      ],
    ]);
  });

  it("[OBE-169 AC2] never sends the order of a booking whose write-ahead is set: the pending booking's 504, nothing consumed or written", async () => {
    const h = sendingHarness({ pricesAgain: true, existingOrder: { writtenAhead: true } });

    expect(await h.run()).toMatchObject({
      code: "SUPPLIER_TIMEOUT",
      status: 504,
      details: { bookingId: h.locked.id },
    });
    expect(h.supplierOrders.insertOrder).not.toHaveBeenCalled();
    expect(h.pricedOfferRows.consumePriceReference).not.toHaveBeenCalled();
    expect(h.committed).toEqual([]);
    expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
      { bookingId: h.locked.id },
      "bookings.order_written_ahead",
    );
  });

  it("[OBE-169 AC1] sends no reference that is used, expired or without a validity: the transaction rolls back, write-ahead included", async () => {
    const h = sendingHarness({ pricesAgain: true, consumed: false });

    const answer = await h.run();

    expect(answer).toBeInstanceOf(PriceReferenceNotConsumed);
    expect((answer as PriceReferenceNotConsumed).pricedOfferId).toBe("prc_repriced");
    expect(h.pricedOfferRows.consumePriceReference).toHaveBeenCalledOnce();
    expect(h.committed).toEqual([]);
    // And a placement that asks for it with no re-priced offer is never sent either.
    const unpriced = sendingHarness({ pricesAgain: true, repriced: false });
    expect(await unpriced.run()).toBeInstanceOf(PriceReferenceNotConsumed);
    expect(unpriced.pricedOfferRows.consumePriceReference).not.toHaveBeenCalled();
    expect(unpriced.committed).toEqual([]);
  });

  it("[OBE-169] writes ahead by the capability alone: a source paid from a supplier balance without the member consumes nothing, an agency source writes no order row", async () => {
    const balance = sendingHarness({ repriced: false });
    expect(await balance.run()).toBeUndefined();
    expect(balance.committed.map(([write]) => write)).toEqual(["insertOrder", "setOrderWriteAhead"]);
    expect(balance.pricedOfferRows.consumePriceReference).not.toHaveBeenCalled();

    const agency = sendingHarness({ payment: "agency", repriced: false, pricesAgain: false });
    expect(await agency.run()).toBeUndefined();
    expect(agency.committed).toEqual([]);
    expect(agency.supplierOrders.orderOfBooking).not.toHaveBeenCalled();
    expect(agency.pricedOfferRows.consumePriceReference).not.toHaveBeenCalled();
  });
});

describe("step 2's re-price and order number (OBE-169)", () => {
  it("[OBE-169] prices a fresh priced offer again when the placement asks for it, and not otherwise", async () => {
    for (const pricesAgain of [true, false, undefined]) {
      const h = createOrderHarness([]);
      const repriceIfNeeded = h.internals["repriceIfNeeded"] as unknown as { mockRestore: () => void };
      repriceIfNeeded.mockRestore();
      const repriceFlights = vi
        .spyOn(h.internals, "repriceFlights")
        .mockRejectedValue(new StopAfterRecord("priced again"));
      const now = new Date("2027-01-01T10:00:00Z");
      const prepared = {
        priced: { row: { expiresAt: new Date(now.getTime() + 60_000), createdAt: now } },
        checkout: { totalAmount: "98.47" },
        minorUnits: 2,
        travelers: [],
        children: { ancillaries: [] },
      };
      const claim = {
        booking: h.booking,
        payment: {},
        placement: {
          connectionId: null,
          queuingOfficeId: null,
          ownerOfficeId: null,
          ...(pricesAgain === undefined ? {} : { pricesAgainBeforeOrder: pricesAgain }),
        },
      };
      const answer = await h.internals["repriceIfNeeded"]?.({}, {}, prepared, claim, {}).catch(
        (error: unknown) => error,
      );
      expect(repriceFlights, String(pricesAgain)).toHaveBeenCalledTimes(pricesAgain === true ? 1 : 0);
      expect(answer, String(pricesAgain)).toEqual(
        pricesAgain === true ? new StopAfterRecord("priced again") : undefined,
      );
    }
  });

  it("[OBE-169] fails the booking with the authorisation kept and answers 503 when the reference cannot be consumed: nothing sent", async () => {
    const h = createOrderHarness([]);
    vi.mocked(h.internals["recordSending"]!).mockRejectedValueOnce(
      new PriceReferenceNotConsumed("prc_repriced"),
    );

    const answer = await h.run();

    expect(answer).toEqual(priceReferenceRefused());
    expect(answer).toMatchObject({ code: "SUPPLIER_UNAVAILABLE", status: 503 });
    expect(h.failBooking.mock.calls[0]?.[3]).toEqual({ code: "SUPPLIER_UNAVAILABLE", voided: false });
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.fake.callsOf("createOrder.create")).toEqual([]);
    expect(h.logger.error).toHaveBeenCalledWith(
      { bookingId: h.booking.id, pricedOfferId: "prc_repriced" },
      "bookings.price_reference_not_consumed",
    );
  });

  it("[OBE-169] writes a created order's number on the order row of a source paid from a supplier balance, before Check payable", async () => {
    const steps: string[] = [];
    const recordOrderRef = vi.fn((..._args: unknown[]) => {
      steps.push("recordOrderRef");
      return Promise.resolve(true);
    });
    const h = createOrderHarness([], {
      ticketing: { issuance: "later", payment: "supplier_balance", ticketNumbersMayBeAbsent: false },
      supplierOrders: { recordOrderRef },
    });
    vi.spyOn(h.internals, "checkPayable").mockImplementation(() => {
      steps.push("checkPayable");
      return Promise.reject(new StopAfterRecord("stop at Check payable"));
    });

    await h.run();

    expect(steps).toEqual(["recordOrderRef", "checkPayable"]);
    expect(recordOrderRef).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      h.booking.id,
      "flight",
      "fake-order-of-VXK7M2Q9",
      new Date("2027-01-01T10:00:00Z"),
    );
    // An agency source writes none (the harness's default, as every case above).
    const agency = createOrderHarness([]);
    const unreached = vi
      .spyOn(agency.internals, "checkPayable")
      .mockRejectedValue(new StopAfterRecord("stop"));
    await agency.run();
    expect(unreached).toHaveBeenCalledOnce();
  });

  it("[OBE-169 AC2] leaves the booking pending with its hold when a created order's number cannot be written: found again like an order that cannot be recorded", async () => {
    const enqueue = vi.fn((..._args: unknown[]) => Promise.resolve());
    const h = createOrderHarness([], {
      staffRecipients: { enqueue },
      ticketing: { issuance: "later", payment: "supplier_balance", ticketNumbersMayBeAbsent: false },
      supplierOrders: {
        recordOrderRef: () => Promise.reject(new Error("the order row of fake-order-of-VXK7M2Q9")),
      },
    });

    const answer = await h.run();

    expect(answer).toMatchObject({
      code: "SUPPLIER_TIMEOUT",
      status: 504,
      details: { bookingId: h.booking.id },
    });
    expect(h.gatewayVoid).not.toHaveBeenCalled();
    expect(h.failBooking).not.toHaveBeenCalled();
    expect(h.fake.callsOf("checkPayable.check")).toEqual([]);
    expect(h.event.mock.calls[0]?.[2]).toMatchObject({
      type: "booking.supplier_timeout",
      data: { reason: "record_failed" },
    });
    // The error's name only: the order number of the message never reaches the line.
    expect(h.logger.error).toHaveBeenCalledWith(
      { bookingId: h.booking.id, errorName: "Error" },
      "bookings.order_ref_not_recorded",
    );
    expect(JSON.stringify(h.logger.error.mock.calls)).not.toContain("fake-order-of-VXK7M2Q9");
  });
});
