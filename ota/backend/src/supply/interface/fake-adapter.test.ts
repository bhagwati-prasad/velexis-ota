// The fake adapter (test/supply/fake-adapter.ts; OBE-110) implements the supplier interface, a test scripts its
// outcomes, delays, offers and capabilities and reads its calls, and no build ships it: the build's TypeScript
// configuration compiles `src` only, and no file that ships imports the test folder (multi-supplier plan §9.1,
// ADR-0025 item 7). 2026-12-18 (OBE-165): a source paid from a supplier balance answers the expected debit of its
// priced answer to a query with the time asked; the default fake answers none.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { AppError } from "@velexis/errors";
import ts from "typescript";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  FAKE_BALANCE_TICKETING,
  FAKE_CAPABILITIES,
  FAKE_SUPPLIER,
  FakeAdapter,
  fakeCallContext,
  fakeOffer,
  fakeOrder,
  type FakePreparedSearch,
} from "../../../test/supply/fake-adapter";
import { APP_DIR } from "../../config";
import {
  PRICE_OUTCOMES,
  SEARCH_OUTCOMES,
  type NeutralConfirmedOffer,
  type NeutralPricingReply,
  type PriceQuery,
  type SearchQuery,
  type SupplierAdapter,
  type SupplierCapabilities,
} from "./index";

const QUERY: SearchQuery = {
  request: {
    mode: "simple",
    originLocationCode: "LHR",
    destinationLocationCode: "JFK",
    departureDate: "2027-03-01",
    adults: 1,
  } as SearchQuery["request"],
  currency: "EUR",
  defaults: { maxResults: 150 },
  scope: "customer",
};

/** Prepares QUERY on `adapter` and answers its prepared request. */
function prepared(adapter: FakeAdapter): FakePreparedSearch {
  const preparation = adapter.search.prepare(QUERY);
  if (preparation.kind !== "prepared") {
    throw new Error(`expected a prepared request, got ${preparation.kind}`);
  }
  return preparation.request;
}

/** A Price query for `offers` as the fake stored them. */
function priceQuery(adapter: FakeAdapter, offers = [fakeOffer()]): PriceQuery {
  return {
    offers: offers.map((offer, index) => ({
      id: `off_${index}`,
      supplierOfferRef: offer.supplierOfferRef,
      payload: adapter.payloadOf(offer),
      travelerIds: offer.travelerPricings.map((pricing) => pricing.travelerId),
      currency: offer.price.currency,
    })),
    body: {},
    include: [],
    forceClass: false,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the fake adapter", () => {
  it("implements the supplier interface", () => {
    expectTypeOf<FakeAdapter>().toExtend<SupplierAdapter<FakePreparedSearch>>();
    const adapter: SupplierAdapter<FakePreparedSearch> = new FakeAdapter();
    expect(adapter.supplier).toBe(FAKE_SUPPLIER);
    expect(adapter.readers.supplier).toBe(FAKE_SUPPLIER);
    expect(adapter.capabilities).toEqual(FAKE_CAPABILITIES);
  });

  it("answers the capabilities a test scripts, row by row", () => {
    const adapter = new FakeAdapter({ capabilities: { findOrder: "none" } });
    expect(adapter.capabilities.findOrder).toBe("none");
    const extras: SupplierCapabilities["extras"] = { bags: false, seats: false, afterBooking: false };
    adapter.scriptCapabilities({ extras });
    expect(adapter.capabilities).toEqual({ ...FAKE_CAPABILITIES, findOrder: "none", extras });
  });

  it("prepares purely: the same query gives the same answer, and a scripted skip or problem", () => {
    const adapter = new FakeAdapter();
    expect(adapter.search.prepare(QUERY)).toEqual(adapter.search.prepare(QUERY));
    expect(adapter.search.prepare(QUERY)).toEqual({ kind: "prepared", request: { query: QUERY } });
    adapter.scriptPrepare({ kind: "skipped", reason: "journeys" });
    expect(adapter.search.prepare(QUERY)).toEqual({ kind: "skipped", reason: "journeys" });
    const problem = { path: "/adults", code: "invalid", message: "Too many.", kind: "validation" } as const;
    adapter.scriptPrepare({ kind: "problem", problem });
    expect(adapter.search.prepare(QUERY)).toEqual({ kind: "problem", problem });
    expect(adapter.callsOf("search.prepare")).toHaveLength(5);
  });

  it.each(SEARCH_OUTCOMES.filter((outcome) => outcome !== "skipped"))(
    "answers a scripted Search outcome: %s",
    async (outcome) => {
      const adapter = new FakeAdapter();
      const offers = [fakeOffer(), fakeOffer()];
      adapter.scriptSearch(outcome === "ok" ? { outcome, offers, unreadable: 1 } : { outcome });
      const result = await adapter.search.send(fakeCallContext(), prepared(adapter));
      expect(result.outcome).toBe(outcome);
      if (result.outcome === "ok") {
        expect(result.offers.map(({ offer }) => offer.supplierOfferRef)).toEqual(
          offers.map((offer) => offer.supplierOfferRef),
        );
        expect(result.unreadable).toBe(1);
      } else if (result.outcome !== "empty") {
        expect(result.error).toBeInstanceOf(AppError);
      }
    },
  );

  it.each(PRICE_OUTCOMES)("answers a scripted Price outcome: %s", async (outcome) => {
    const adapter = new FakeAdapter();
    const error = new AppError("SUPPLIER_REJECTED", { message: "Scripted." });
    adapter.scriptPrice(outcome === "priced" ? { outcome } : { outcome, error });
    const result = await adapter.price.send(
      fakeCallContext({ operation: "flights.price" }),
      priceQuery(adapter),
    );
    expect(result.outcome).toBe(outcome);
    if (result.outcome !== "priced") {
      expect(result.error).toBe(error);
    }
  });

  it("uses scripted answers in order, then the default", async () => {
    const adapter = new FakeAdapter().scriptSearch(
      { outcome: "failed" },
      { outcome: "ok", offers: [fakeOffer()] },
    );
    const context = fakeCallContext();
    const outcomes = [];
    for (let call = 0; call < 3; call += 1) {
      outcomes.push((await adapter.search.send(context, prepared(adapter))).outcome);
    }
    expect(outcomes).toEqual(["failed", "ok", "empty"]);
  });

  it("answers after the scripted delay, on the global timers", async () => {
    vi.useFakeTimers();
    const adapter = new FakeAdapter().scriptSearch({ outcome: "ok", offers: [fakeOffer()], delayMs: 2000 });
    let settled = false;
    const answer = adapter.search.send(fakeCallContext(), prepared(adapter)).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await answer;
    expect(result.outcome).toBe("ok");
    expect(result.call?.durationMs).toBe(2000);
  });

  it("stops waiting when the deadline aborts the call: Search times out, Price is unavailable", async () => {
    vi.useFakeTimers();
    const adapter = new FakeAdapter()
      .scriptSearch({ outcome: "ok", offers: [fakeOffer()], delayMs: 5000 })
      .scriptPrice({ outcome: "priced", delayMs: 5000 });
    const deadline = new AbortController();
    const search = adapter.search.send(fakeCallContext({ signal: deadline.signal }), prepared(adapter));
    const price = adapter.price.send(fakeCallContext({ signal: deadline.signal }), priceQuery(adapter));
    await vi.advanceTimersByTimeAsync(1000);
    deadline.abort();
    const [searched, priced] = await Promise.all([search, price]);
    expect(searched).toMatchObject({ outcome: "timed_out", error: { code: "SUPPLIER_TIMEOUT" } });
    expect(priced).toMatchObject({ outcome: "unavailable", error: { code: "SUPPLIER_UNAVAILABLE" } });
    expect(
      adapter.calls
        .filter((call) => call.action !== "search.prepare" && call.action !== "upsell.prepare")
        .map((call) => call.aborted),
    ).toEqual([true, true]);
  });

  it("answers a call whose signal has already aborted without waiting", async () => {
    const adapter = new FakeAdapter().scriptSearch({ outcome: "ok", offers: [fakeOffer()], delayMs: 60_000 });
    const result = await adapter.search.send(
      fakeCallContext({ signal: AbortSignal.abort() }),
      prepared(adapter),
    );
    expect(result.outcome).toBe("timed_out");
  });

  it("stores its offers so that its readers read them back, and refuses another supplier's data", async () => {
    const adapter = new FakeAdapter();
    const other = new FakeAdapter({ supplier: "other-fake" });
    const offer = fakeOffer({ supplierOfferRef: "ref-1" });
    adapter.scriptSearch({ outcome: "ok", offers: [offer] });
    const result = await adapter.search.send(fakeCallContext(), prepared(adapter));
    if (result.outcome !== "ok") {
      throw new Error(`expected ok, got ${result.outcome}`);
    }
    const [stored] = result.offers;
    expect(adapter.readers.offer.readOffer(stored?.payload)).toEqual(offer);
    expect(other.readers.offer.readOffer(stored?.payload)).toBeUndefined();
    expect(adapter.readers.offer.readOffer({ supplier: FAKE_SUPPLIER })).toBeUndefined();
    expect(adapter.readers.offer.readOffer("not an offer")).toBeUndefined();
  });

  it("prices the offers asked, in order, and its readers read the stored answer again", async () => {
    const adapter = new FakeAdapter().scriptPrice({
      outcome: "priced",
      confirm: (offer) => ({ ...offer, price: { ...offer.price, total: "410.00", grandTotal: "410.00" } }),
      warnings: [{ title: "Price changed" }],
    });
    const offers = [fakeOffer(), fakeOffer()];
    const query = priceQuery(adapter, offers);
    const result = await adapter.price.send(fakeCallContext({ operation: "flights.price" }), query);
    if (result.outcome !== "priced") {
      throw new Error(`expected priced, got ${result.outcome}`);
    }
    expect(
      result.pricedOffer.offers.map(({ offerId, supplierOfferRef }) => ({ offerId, supplierOfferRef })),
    ).toEqual(query.offers.map(({ id, supplierOfferRef }) => ({ offerId: id, supplierOfferRef })));
    expect(result.pricedOffer.offers.map(({ parsed }) => parsed.price.total)).toEqual(["410.00", "410.00"]);
    const reply = adapter.readers.pricedOffer.readPricingReply(result.response);
    expect(reply.warnings).toEqual([{ title: "Price changed" }]);
    const requested = query.offers.map(({ id, supplierOfferRef, currency }) => ({
      id,
      supplierOfferRef,
      currency,
    }));
    expect(adapter.readers.pricedOffer.confirmedOffers(requested, reply)).toEqual(result.pricedOffer.offers);
    // Another currency, a missing offer, or another supplier's answer cannot be stored as a priced offer.
    expect(
      adapter.readers.pricedOffer.confirmedOffers(
        [{ ...(requested[0] as (typeof requested)[0]), currency: "USD" }],
        reply,
      ),
    ).toBeUndefined();
    expect(
      adapter.readers.pricedOffer.confirmedOffers(
        [{ id: "off_9", supplierOfferRef: "absent", currency: "EUR" }],
        reply,
      ),
    ).toBeUndefined();
    const foreign = new FakeAdapter({ supplier: "other-fake" }).readers.pricedOffer.readPricingReply(
      result.response,
    );
    expect(foreign.flightOffers).toEqual([]);
  });

  it("confirms the offers asked for whatever else the answer holds, but never an offer answered twice", () => {
    const adapter = new FakeAdapter();
    const [first, second] = [fakeOffer(), fakeOffer()];
    const requested = [first, second].map((offer, index) => ({
      id: `off_${index}`,
      supplierOfferRef: offer.supplierOfferRef,
      currency: offer.price.currency,
    }));
    const answer = (...payloads: unknown[]): NeutralPricingReply =>
      adapter.readers.pricedOffer.readPricingReply({ supplier: FAKE_SUPPLIER, flightOffers: payloads });
    const read = (reply: NeutralPricingReply): NeutralConfirmedOffer[] | undefined =>
      adapter.readers.pricedOffer.confirmedOffers(requested, reply);
    // An offer that was not asked for, even one the fake cannot read, does not stop the others.
    const extra = new FakeAdapter({ supplier: "other-fake" }).payloadOf(fakeOffer());
    expect(
      read(answer(extra, adapter.payloadOf(second), "not an offer", adapter.payloadOf(first)))?.map(
        ({ offerId, supplierOfferRef }) => ({ offerId, supplierOfferRef }),
      ),
    ).toEqual(requested.map(({ id, supplierOfferRef }) => ({ offerId: id, supplierOfferRef })));
    // A requested offer that is answered twice, or that the fake cannot read, cannot be stored as a priced offer.
    expect(
      read(answer(adapter.payloadOf(first), adapter.payloadOf(second), adapter.payloadOf(first))),
    ).toBeUndefined();
    expect(
      read(answer(adapter.payloadOf(first), new FakeAdapter({ supplier: "other-fake" }).payloadOf(second))),
    ).toBeUndefined();
  });

  it("refuses to price an offer that is not its own", async () => {
    const adapter = new FakeAdapter();
    const query = priceQuery(new FakeAdapter({ supplier: "other-fake" }));
    const result = await adapter.price.send(fakeCallContext(), query);
    expect(result).toMatchObject({ outcome: "refused", error: { code: "SUPPLIER_REJECTED" } });
  });

  it("records every call with its context, input and outcome", async () => {
    const adapter = new FakeAdapter().scriptSearch({ outcome: "empty" }).scriptPrice({ outcome: "sold_out" });
    const request = prepared(adapter);
    const searchContext = fakeCallContext({ searchId: "srch_1" });
    const priceContext = fakeCallContext({ operation: "flights.price" });
    const query = priceQuery(adapter);
    await adapter.search.send(searchContext, request);
    await adapter.price.send(priceContext, query);
    expect(adapter.calls).toEqual([
      { action: "search.prepare", query: QUERY },
      { action: "search.send", context: searchContext, request, outcome: "empty", aborted: false },
      { action: "price.send", context: priceContext, query, outcome: "sold_out", aborted: false },
    ]);
    expect(adapter.callsOf("price.send")).toHaveLength(1);
  });

  it("declares upsell by default and has its call either way (OBE-121)", () => {
    expect(FAKE_CAPABILITIES.upsell).toBe(true);
    const without = new FakeAdapter({ capabilities: { upsell: false } });
    expect(without.capabilities.upsell).toBe(false);
    expect(typeof without.upsell.prepare).toBe("function");
    expect(typeof without.upsell.send).toBe("function");
  });

  it("prepares an upsell purely and answers the scripted upsell steps in order, then priced with no offer", async () => {
    const offer = fakeOffer();
    const adapter = new FakeAdapter();
    const query = { offers: priceQuery(adapter, [offer]).offers };
    expect(adapter.upsell.prepare(query)).toEqual({ kind: "prepared", request: { query } });
    expect(adapter.upsell.prepare(query)).toEqual(adapter.upsell.prepare(query));
    const problem = { kind: "combination", message: "no" } as const;
    adapter.scriptUpsellPrepare({ kind: "problem", problem });
    expect(adapter.upsell.prepare(query)).toEqual({ kind: "problem", problem });

    adapter
      .scriptUpsell({ outcome: "priced", offers: [offer], unreadable: 1, warnings: ["w"] })
      .scriptUpsell({ outcome: "sold_out" });
    const context = fakeCallContext({ operation: "flights.upsell" });
    const request = { query };
    expect(await adapter.upsell.send(context, request)).toEqual({
      outcome: "priced",
      offers: [{ payload: adapter.payloadOf(offer), offer, position: 0 }],
      unreadable: 1,
      call: { supplierRequestId: null, durationMs: expect.any(Number) as unknown },
      warnings: ["w"],
    });
    expect(await adapter.upsell.send(context, request)).toMatchObject({
      outcome: "sold_out",
      error: { code: "SOLD_OUT" },
    });
    expect(await adapter.upsell.send(context, request)).toMatchObject({ outcome: "priced", offers: [] });
    expect(adapter.callsOf("upsell.send").map((call) => call.outcome)).toEqual([
      "priced",
      "sold_out",
      "priced",
    ]);
    expect(adapter.callsOf("upsell.prepare")).toHaveLength(4);
    // Its readers read back the payload it answered.
    expect(adapter.readers.offer.readOffer(adapter.payloadOf(offer))).toEqual(offer);
  });

  it("answers the Cancel or release outcomes it is scripted, in order, else `cancelled`, and records each (OBE-136)", async () => {
    // Declared by request, it keeps its member: the flow asks the declaration, not the member.
    const adapter = new FakeAdapter({
      capabilities: { servicing: { cancel: "request", void: "request", refund: "request", change: "none" } },
    });
    const context = { ...fakeCallContext({ operation: "bookings.cancel" }), bookingId: "bkg_1" };
    const query = { supplierOrderRef: "fake-order-1", ownerOfficeId: null, queuingOfficeId: null };
    const refusal = new AppError("TRAVELER_DATA_INVALID");
    adapter.scriptCancelOrRelease({ outcome: "refused", error: refusal }, { outcome: "unknown" });

    expect(await adapter.cancelOrRelease.cancel(context, query)).toEqual({
      outcome: "refused",
      error: refusal,
      call: null,
    });
    expect(await adapter.cancelOrRelease.cancel(context, query)).toMatchObject({
      outcome: "unknown",
      error: { code: "SUPPLIER_TIMEOUT" },
    });
    expect(await adapter.cancelOrRelease.cancel(context, query)).toEqual({
      outcome: "cancelled",
      call: { supplierRequestId: null, durationMs: 0 },
    });
    expect(adapter.callsOf("cancelOrRelease.cancel")).toEqual(
      ["refused", "unknown", "cancelled"].map((outcome) => ({
        action: "cancelOrRelease.cancel",
        context,
        query,
        outcome,
        aborted: false,
      })),
    );
    expect(adapter.capabilities.servicing.cancel).toBe("request");
  });

  it("places its orders nowhere and answers the Create order outcomes it is scripted, in order, else `created` (OBE-128)", async () => {
    const adapter = new FakeAdapter();
    const context = { ...fakeCallContext({ operation: "checkout.complete" }), bookingId: "bkg_1" };
    const offer = fakeOffer();
    const query = {
      offers: [{ supplierOfferRef: offer.supplierOfferRef, payload: adapter.payloadOf(offer) }],
      travelers: [],
      contacts: [],
      remarks: [],
      reference: "VXK7M2Q9",
      queue: null,
      queuingOfficeId: null,
      ownerOfficeId: null,
      issue: false,
    };
    const refusal = new AppError("SOLD_OUT");
    adapter.scriptCreateOrder(
      { outcome: "rejected", error: refusal },
      { outcome: "not_sent" },
      { outcome: "unknown" },
      { outcome: "unknown", unreadable: true },
    );

    expect(await adapter.createOrder.placement(context)).toEqual({
      connectionId: null,
      queuingOfficeId: null,
      ownerOfficeId: null,
    });
    expect(await adapter.createOrder.send(context, query)).toEqual({
      outcome: "rejected",
      error: refusal,
      call: null,
    });
    expect(await adapter.createOrder.send(context, query)).toMatchObject({
      outcome: "not_sent",
      error: { code: "SUPPLIER_UNAVAILABLE" },
      call: null,
    });
    const unknown = await adapter.createOrder.send(context, query);
    expect(unknown).toMatchObject({ outcome: "unknown", error: { code: "SUPPLIER_TIMEOUT" }, call: null });
    expect(unknown).not.toHaveProperty("unreadable");
    expect(await adapter.createOrder.send(context, query)).toMatchObject({
      outcome: "unknown",
      unreadable: true,
    });
    const created = await adapter.createOrder.send(context, query);
    expect(created).toMatchObject({
      outcome: "created",
      order: { supplierOrderRef: "fake-order-of-VXK7M2Q9", recordLocator: null },
      call: { supplierRequestId: null, durationMs: 0 },
    });
    expect(adapter.callsOf("createOrder.placement")).toEqual([
      { action: "createOrder.placement", context, aborted: false },
    ]);
    expect(adapter.callsOf("createOrder.create")).toEqual(
      ["rejected", "not_sent", "unknown", "unknown", "created"].map((outcome) => ({
        action: "createOrder.create",
        context,
        query,
        outcome,
        aborted: false,
      })),
    );
    // No airline-card extension: the fake sells no order with the airline's card.
    expect("sendWithAirlineCard" in adapter.createOrder).toBe(false);
  });

  it("answers the Request ticketing outcomes it is scripted, in order, else `issued` with one e-ticket per traveller (OBE-132)", async () => {
    const adapter = new FakeAdapter({
      capabilities: {
        ticketing: { issuance: "later", payment: "supplier_balance", ticketNumbersMayBeAbsent: true },
      },
    });
    const context = { ...fakeCallContext({ operation: "checkout.complete" }), bookingId: "bkg_1" };
    const offer = fakeOffer();
    const query = {
      supplierOrderRef: "fake-order-1",
      supplierOfferRefs: [offer.supplierOfferRef],
      ownerOfficeId: null,
      queuingOfficeId: null,
    };
    const refusal = new AppError("PAYMENT_DECLINED");
    const warnings = [{ code: 4321, title: "LATER" }];
    adapter.scriptRequestTicketing(
      { outcome: "accepted", warnings },
      { outcome: "rejected" },
      { outcome: "balance_refused", error: refusal },
      { outcome: "unknown" },
      { outcome: "unknown", unreadable: true },
    );

    expect(await adapter.requestTicketing.request(context, query)).toEqual({
      outcome: "accepted",
      call: { supplierRequestId: null, durationMs: 0 },
      warnings,
    });
    expect(await adapter.requestTicketing.request(context, query)).toMatchObject({
      outcome: "rejected",
      error: { code: "TICKETING_FAILED" },
      call: null,
    });
    expect(await adapter.requestTicketing.request(context, query)).toEqual({
      outcome: "balance_refused",
      error: refusal,
      call: null,
    });
    const unknown = await adapter.requestTicketing.request(context, query);
    expect(unknown).toMatchObject({ outcome: "unknown", error: { code: "SUPPLIER_TIMEOUT" }, call: null });
    expect(unknown).not.toHaveProperty("unreadable");
    expect(await adapter.requestTicketing.request(context, query)).toMatchObject({
      outcome: "unknown",
      unreadable: true,
    });
    const issued = await adapter.requestTicketing.request(context, query);
    expect(issued).toMatchObject({
      outcome: "issued",
      order: { supplierOrderRef: "fake-order-1", travelerIds: ["1"] },
      call: { supplierRequestId: null, durationMs: 0 },
    });
    const tickets = issued.outcome === "issued" ? issued.order.tickets : [];
    expect(tickets).toEqual([
      expect.objectContaining({
        documentType: "ETICKET",
        documentStatus: "ISSUED",
        travelerId: "1",
        details: expect.objectContaining({ supplier: FAKE_SUPPLIER }),
      }),
    ]);
    expect(tickets[0]?.documentNumber).toMatch(/^999-\d{10}$/);
    expect(
      issued.outcome === "issued" && issued.order.offers.map((placed) => placed.supplierOfferRef),
    ).toEqual([offer.supplierOfferRef]);
    expect(adapter.callsOf("requestTicketing.request")).toEqual(
      ["accepted", "rejected", "balance_refused", "unknown", "unknown", "issued"].map((outcome) => ({
        action: "requestTicketing.request",
        context,
        query,
        outcome,
        aborted: false,
      })),
    );
    expect(adapter.capabilities.ticketing.payment).toBe("supplier_balance");
  });

  it("answers the Check payable outcomes it is scripted, in order, else payable with no call record (OBE-142)", async () => {
    const adapter = new FakeAdapter();
    const context = { ...fakeCallContext({ operation: "checkout.complete" }), bookingId: "bkg_1" };
    const query = { order: fakeOrder({ supplierOrderRef: "fake-order-1" }) };
    const refusal = new AppError("PAYMENT_DECLINED");
    adapter.scriptCheckPayable(
      { outcome: "refused", error: refusal },
      { outcome: "higher_amount" },
      { outcome: "balance_short" },
      { outcome: "unknown" },
      { outcome: "payable" },
    );

    expect(await adapter.checkPayable.check(context, query)).toEqual({
      outcome: "refused",
      error: refusal,
      call: null,
    });
    expect(await adapter.checkPayable.check(context, query)).toMatchObject({
      outcome: "higher_amount",
      error: { code: "PRICE_CHANGED" },
      call: null,
    });
    expect(await adapter.checkPayable.check(context, query)).toMatchObject({
      outcome: "balance_short",
      error: { code: "SUPPLIER_REJECTED" },
      call: null,
    });
    expect(await adapter.checkPayable.check(context, query)).toMatchObject({
      outcome: "unknown",
      error: { code: "SUPPLIER_TIMEOUT" },
      call: null,
    });
    expect(await adapter.checkPayable.check(context, query)).toEqual({ outcome: "payable", call: null });
    // None scripted any more: `payable`, as an adapter that answers from the created order.
    expect(await adapter.checkPayable.check(context, query)).toEqual({ outcome: "payable", call: null });
    expect(adapter.callsOf("checkPayable.check")).toEqual(
      ["refused", "higher_amount", "balance_short", "unknown", "payable", "payable"].map((outcome) => ({
        action: "checkPayable.check",
        context,
        query,
        outcome,
        aborted: false,
      })),
    );
    // The engine's step for OBE-114's tests stays apart from the member.
    expect(adapter.callsOf("checkPayable.send")).toEqual([]);
  });

  it("has its Find order call whatever the declaration says, and answers the scripted steps in order, then absent (OBE-135)", async () => {
    const without = new FakeAdapter({ capabilities: { findOrder: "none" } });
    expect(without.capabilities.findOrder).toBe("none");
    expect(typeof without.findOrder.find).toBe("function");

    const adapter = new FakeAdapter().scriptFindOrder(
      { outcome: "found", queueEntries: 12 },
      { outcome: "incomplete", gap: "read_cap", transient: true },
      { outcome: "absent", reason: "no_order", error: new AppError("NOT_FOUND") },
    );
    const context = { ...fakeCallContext({ operation: "booking.reconcile" }), bookingId: "bkg_1" };
    const query = {
      reference: "VXK7M2Q9",
      queuingOfficeId: null,
      where: { kind: "record_locator" as const, recordLocator: "ABC123" },
    };
    const found = await adapter.findOrder.find(context, query);
    expect(found).toMatchObject({ outcome: "found", queueEntries: 12, call: { supplierRequestId: null } });
    expect(found.outcome === "found" && found.order.supplierOrderRef).toBe("fake-order-of-VXK7M2Q9");
    expect(found.outcome === "found" && adapter.readers.order.orderRefOf(found.order.snapshot)).toBe(
      "fake-order-of-VXK7M2Q9",
    );
    expect(await adapter.findOrder.find(context, query)).toMatchObject({
      outcome: "incomplete",
      gap: "read_cap",
      transient: true,
      error: { code: "SUPPLIER_UNAVAILABLE" },
    });
    expect(await adapter.findOrder.find(context, query)).toMatchObject({
      outcome: "absent",
      reason: "no_order",
      error: { code: "NOT_FOUND" },
    });
    expect(await adapter.findOrder.find(context, query)).toEqual({
      outcome: "absent",
      reason: "no_remark",
      candidates: 0,
    });
    expect(adapter.callsOf("findOrder.find").map((call) => [call.outcome, call.query, call.context])).toEqual(
      [
        ["found", query, context],
        ["incomplete", query, context],
        ["absent", query, context],
        ["absent", query, context],
      ],
    );
  });

  it("answers the service request steps it is scripted, in order, else quoted for a quote and completed for a submit (OBE-139)", async () => {
    // Declared `none`, it keeps its member: the flow asks the declaration, not the member.
    const adapter = new FakeAdapter({
      capabilities: { servicing: { cancel: "api", void: "none", refund: "none", change: "none" } },
    });
    expect(typeof adapter.serviceRequest.ask).toBe("function");
    const context = { ...fakeCallContext({ operation: "support.serviceRequest" }), bookingId: "bkg_1" };
    const order = { supplierOrderRef: "fake-order-1", ownerOfficeId: null, queuingOfficeId: null };
    const quote = { ...order, kind: "refund" as const, step: "quote" as const };
    const submit = { ...order, kind: "refund" as const, step: "submit" as const };
    const refusal = new AppError("SUPPLIER_REJECTED");
    adapter.scriptServiceRequest(
      { outcome: "quoted", amount: { amount: "80.00", currency: "EUR" } },
      { outcome: "submitted" },
      { outcome: "refused", error: refusal, sent: false },
      { outcome: "refused" },
    );
    const call = { supplierRequestId: null, durationMs: 0 };

    expect(await adapter.serviceRequest.ask(context, quote)).toEqual({
      outcome: "quoted",
      amount: { amount: "80.00", currency: "EUR" },
      call,
    });
    expect(await adapter.serviceRequest.ask(context, submit)).toEqual({ outcome: "submitted", call });
    expect(await adapter.serviceRequest.ask(context, submit)).toEqual({
      outcome: "refused",
      error: refusal,
      call: null,
    });
    expect(await adapter.serviceRequest.ask(context, submit)).toMatchObject({
      outcome: "refused",
      error: { code: "SUPPLIER_REJECTED" },
      call,
    });
    expect(await adapter.serviceRequest.ask(context, quote)).toEqual({
      outcome: "quoted",
      amount: { amount: "0.00", currency: "EUR" },
      call,
    });
    expect(await adapter.serviceRequest.ask(context, submit)).toEqual({ outcome: "completed", call });
    expect(adapter.callsOf("serviceRequest.ask").map((sent) => [sent.outcome, sent.query.step])).toEqual([
      ["quoted", "quote"],
      ["submitted", "submit"],
      ["refused", "submit"],
      ["refused", "submit"],
      ["quoted", "quote"],
      ["completed", "submit"],
    ]);
    expect(adapter.callsOf("serviceRequest.ask").every((sent) => sent.context === context)).toBe(true);
  });

  it("reads its own notifications into their reference alone, and no other message (OBE-139)", () => {
    const adapter = new FakeAdapter();
    const other = new FakeAdapter({ supplier: "fake-other" });
    const message = adapter.notificationOf("VXK7M2Q9", { status: "TICKETED", amount: "1.00" });
    expect(message).toEqual({
      status: "TICKETED",
      amount: "1.00",
      supplier: FAKE_SUPPLIER,
      reference: "VXK7M2Q9",
    });

    expect(adapter.notification.read(message)).toStrictEqual({ reference: "VXK7M2Q9" });
    // A claim cannot pass for the fake's own supplier or reference.
    expect(adapter.notificationOf("VXK7M2Q9", { supplier: "fake-other", reference: "OTHER" })).toMatchObject({
      supplier: FAKE_SUPPLIER,
      reference: "VXK7M2Q9",
    });
    for (const unread of [
      other.notificationOf("VXK7M2Q9"),
      { supplier: FAKE_SUPPLIER, reference: "" },
      null,
      "x",
      [],
    ]) {
      expect(adapter.notification.read(unread)).toBeUndefined();
    }
    expect(adapter.callsOf("notification.read").map(({ trigger }) => trigger)).toEqual([
      { reference: "VXK7M2Q9" },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("the fake's card-fee quote (OBE-131)", () => {
  it("declares the card-fee quote by default and has its call either way", () => {
    expect(FAKE_CAPABILITIES.cardFeeQuote).toBe(true);
    const without = new FakeAdapter({ capabilities: { cardFeeQuote: false } });
    expect(without.capabilities.cardFeeQuote).toBe(false);
    expect(typeof without.cardFeeQuote.send).toBe("function");
  });

  it("answers the scripted quotes in order, then priced with a fee of zero, and records each", async () => {
    const offer = fakeOffer();
    const adapter = new FakeAdapter();
    const query = {
      offers: [
        { supplierOfferRef: offer.supplierOfferRef, payload: adapter.payloadOf(offer), grandTotal: "400.00" },
      ],
      card: { brand: "VISA", bin: "424242" },
      currency: "EUR",
      minorUnits: 2,
      forceClass: false,
    };
    const refusal = new AppError("PRICE_CHANGED");
    adapter.scriptCardFeeQuote(
      { outcome: "priced", fee: "1.20" },
      { outcome: "refused", error: refusal },
      { outcome: "unavailable" },
    );
    const context = fakeCallContext({ operation: "checkout.updatePayment" });

    expect(await adapter.cardFeeQuote.send(context, query)).toEqual({
      outcome: "priced",
      fee: "1.20",
      call: { supplierRequestId: null, durationMs: 0 },
    });
    expect(await adapter.cardFeeQuote.send(context, query)).toMatchObject({
      outcome: "refused",
      error: refusal,
    });
    expect(await adapter.cardFeeQuote.send(context, query)).toMatchObject({
      outcome: "unavailable",
      error: { code: "SUPPLIER_UNAVAILABLE" },
    });
    expect(await adapter.cardFeeQuote.send(context, { ...query, minorUnits: 0 })).toMatchObject({
      outcome: "priced",
      fee: "0",
    });
    expect(adapter.callsOf("cardFeeQuote.send").map((call) => [call.outcome, call.context])).toEqual([
      ["priced", context],
      ["refused", context],
      ["unavailable", context],
      ["priced", context],
    ]);
    expect(adapter.callsOf("cardFeeQuote.send")[0]?.query).toBe(query);
  });
});

describe("the build output", () => {
  /** The files the OTA backend's build compiles (`pnpm build`: `tsc -p tsconfig.build.json`). */
  function buildFiles(): string[] {
    const file = join(APP_DIR, "tsconfig.build.json");
    const parsed = ts.getParsedCommandLineOfConfigFile(file, undefined, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      },
    });
    if (parsed === undefined) {
      throw new Error(`cannot read ${file}`);
    }
    expect(parsed.options.rootDir).toBe(join(APP_DIR, "src"));
    return parsed.fileNames.map((name) => relative(APP_DIR, name));
  }

  it("compiles src only, without the tests, so the fake adapter is in no build output", () => {
    const files = buildFiles();
    expect(files).toContain("src/supply/interface/index.ts");
    expect(files.filter((name) => !name.startsWith("src/"))).toEqual([]);
    expect(files.filter((name) => name.endsWith(".test.ts"))).toEqual([]);
    expect(files.filter((name) => name.includes("fake-adapter"))).toEqual([]);
  });

  it("no file that ships imports the test folder", () => {
    const testFolder = join(APP_DIR, "test");
    // TypeScript's import scanner, not a full parse of every file: it reads the `import … from`, `export … from`,
    // `import()` and `require()` specifiers of a file at a fraction of the cost of `createSourceFile`. It skips
    // `export * as ns from` and `export type * as ns from` (the Amadeus `generated/index.ts` has nine), and a regular
    // expression with a backtick or `/*` in it can throw it off for the rest of the file. So a file is also parsed in
    // full, and its import and export declarations are read there too, whenever it could hold a specifier into the test
    // folder: one that resolves under `test/` has `test/` in its value, so the file's text has `test/` literally or the
    // literal has an escape (`\x74`, `\u0074`, `\/`, a line continuation…), that is a quote followed by a backslash
    // on one line.
    const importers = buildFiles().flatMap((name) => {
      const path = join(APP_DIR, name);
      const text = readFileSync(path, "utf8");
      const specifiers = new Set(
        ts.preProcessFile(text, true, true).importedFiles.map(({ fileName }) => fileName),
      );
      if (text.includes("test/") || /["'][^"'\n]*\\/.test(text)) {
        for (const statement of ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false).statements) {
          if (
            (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
            statement.moduleSpecifier !== undefined &&
            ts.isStringLiteral(statement.moduleSpecifier)
          ) {
            specifiers.add(statement.moduleSpecifier.text);
          }
        }
      }
      return [...specifiers].flatMap((specifier) =>
        specifier.startsWith(".") && resolve(path, "..", specifier).startsWith(`${testFolder}/`)
          ? [`${name} → ${specifier}`]
          : [],
      );
    });
    expect(importers).toEqual([]);
    expect(readdirSync(join(testFolder, "supply"))).toContain("fake-adapter.ts");
  });
});

describe("the fake's payment methods (OBE-129)", () => {
  it("declares the collected payment and not the airline card by default, as it has no airline-card extension", () => {
    expect(FAKE_CAPABILITIES.paymentMethods).toEqual({ collected: true, airlineCard: false });
    const adapter = new FakeAdapter();
    expect(adapter.capabilities.paymentMethods.airlineCard).toBe(false);
    expect("sendWithAirlineCard" in adapter.createOrder).toBe(false);
  });

  it("declares the airline card when a test scripts it, without gaining the extension", () => {
    const adapter = new FakeAdapter({
      capabilities: { paymentMethods: { collected: true, airlineCard: true } },
    });
    expect(adapter.capabilities.paymentMethods).toEqual({ collected: true, airlineCard: true });
    expect("sendWithAirlineCard" in adapter.createOrder).toBe(false);
  });
});

describe("the fake's expected debit (OBE-165)", () => {
  const ASKED_AT = new Date("2027-01-10T08:00:00Z");
  /** Two offers of 400.00 and 123.45 EUR, priced together as asked at ASKED_AT. */
  const twoOffers = (adapter: FakeAdapter): PriceQuery => ({
    ...priceQuery(adapter, [
      fakeOffer(),
      fakeOffer({ price: { ...fakeOffer().price, total: "123.45", grandTotal: "123.45" } }),
    ]),
    askedAt: ASKED_AT,
  });

  it("[OBE-165] answers none for the default fake, which the agency pays", async () => {
    const adapter = new FakeAdapter();
    expect(adapter.capabilities.ticketing.payment).toBe("agency");
    const result = await adapter.price.send(fakeCallContext(), twoOffers(adapter));
    expect(result.outcome).toBe("priced");
    expect(result).not.toHaveProperty("expectedDebit");
  });

  it("[OBE-165] answers the confirmed offers' total with a fee of 0 for a source paid from a supplier balance, to a query with the time asked", async () => {
    const adapter = new FakeAdapter({ capabilities: { ticketing: FAKE_BALANCE_TICKETING } });

    const result = await adapter.price.send(fakeCallContext(), twoOffers(adapter));

    expect(result).toMatchObject({
      outcome: "priced",
      expectedDebit: { amount: "523.45", currency: "EUR", fee: "0" },
    });
    // A load (no time asked) answers none.
    const load = await adapter.price.send(fakeCallContext(), { ...twoOffers(adapter), askedAt: undefined });
    expect(load).not.toHaveProperty("expectedDebit");
  });

  it("[OBE-165] answers a scripted debit, and none when the step says null", async () => {
    const adapter = new FakeAdapter({ capabilities: { ticketing: FAKE_BALANCE_TICKETING } }).scriptPrice(
      { outcome: "priced", expectedDebit: { amount: "525.80", currency: "EUR", fee: "2.35" } },
      { outcome: "priced", expectedDebit: null },
    );

    expect(await adapter.price.send(fakeCallContext(), twoOffers(adapter))).toMatchObject({
      expectedDebit: { amount: "525.80", currency: "EUR", fee: "2.35" },
    });
    const none = await adapter.price.send(fakeCallContext(), twoOffers(adapter));
    expect(none.outcome).toBe("priced");
    expect(none).not.toHaveProperty("expectedDebit");
  });
});
