// The PKFare adapter (OBE-160 steps 2 and 8; pkfare.adapter.ts): its declaration, one value for every row of plan
// §4.2, its members (the search call and, until OBE-162, a price call that answers `unavailable` and sends nothing),
// and how the engine reads the declaration: a search in a currency the source does not quote is skipped `currency`
// before its `prepare` runs (supply-engine.ts `quotesCurrency`), and a search within the limits is prepared. The search
// call (search-call.test.ts), its pure step (search-request.test.ts) and the reader (offer-reader.test.ts) have their
// own tests; the scan of the adapters' imports (amadeus.adapter.test.ts) covers this folder too. 2026-12-17 (OBE-162):
// the price call prices with PrecisePricing on the adapter's client and targets (price-call.test.ts tests it), so the
// case of the price call until OBE-162 becomes the cases of the PrecisePricing call here (a request refused before
// sending still sends nothing and writes no call log row), and the adapter has a Create order until OBE-169 that
// refuses every order's placement with `422 offer_not_bookable` before anything is sent (point 3 (k) of OBE-162's note
// of 2026-12-17).
// 2026-12-22 (OBE-169): the Create order sends PreciseBooking (create-order-call.test.ts and precise-booking.test.ts test
// it), so the two cases of the placeholder change by design (point (5) of the block's go note of 2026-12-22): the
// placement answers `424 SUPPLIER_NOT_CONFIGURED` without Velexis's contact of the configuration (A35) or without a
// target, and otherwise no connection or office with the offer priced again before the order, nothing sent either way;
// the adapter reads the contact through the configuration it is given.
// 2026-12-22 (OBE-188 step 4): no error of the adapter's members carries `error.supplier`, so no answer of either scope
// holds one: a PKFare source is Velexis's in this milestone (ADR-0030 item 30) and OBE-151's rule attaches the issue for
// a call on the OTA's own source only. create-order-call.test.ts proves the same for every row of OBE-169's code table.
// 2027-01-01 (OBE-170): the members gain Check payable (check-payable-call.ts: OrderPricing, then WalletBalance) and
// Cancel or release (cancel-order-call.ts: CancelOrder) on the adapter's client and targets, while the declaration stays
// as it is (`servicing.*` is `request`: bookings.cancel never sends CancelOrder); their errors carry no supplier issue
// either (the case below beside OBE-188's; check-payable-call.test.ts and cancel-order-call.test.ts prove every row).
import { AppError, toErrorEnvelope } from "@velexis/errors";
import type { PinoLogger } from "nestjs-pino";
import { describe, expect, it, vi } from "vitest";
import { fakeCallContext } from "../../../../test/supply/fake-adapter";
import { parseSearchDefaults } from "../../../shopping/offers.mapper";
import { SupplyEngine } from "../../engine/supply-engine";
import { ticketingPolicyOf } from "../../engine/ticketing-policy";
import { CAPABILITY_ROWS, type SearchQuery } from "../../interface";
import type { SupplySource } from "../../registry/supply-registry";
import { PkfareCancelOrderCall } from "./cancel-order-call";
import { PkfareCheckPayableCall } from "./check-payable-call";
import { PKFARE_ORDER_PLACEMENT, PkfareCreateOrderCall } from "./create-order-call";
import { DEFAULT_PKFARE_LIMITS } from "./limits";
import { PKFARE_CAPABILITIES, PKFARE_SUPPLIER, PkfareAdapter } from "./pkfare.adapter";
import { PkfareCallError, type PkfareClient } from "./pkfare.client";
import { PkfarePriceCall } from "./price-call";
import { PkfareSearchCall } from "./search-call";
import type { PkfareTargets } from "./targets";

/** The configuration's entries the adapter reads (OBE-169: Velexis's contact, A35); none by default. */
type ContactEntries = Partial<Record<"PKFARE_CONTACT_EMAIL" | "PKFARE_CONTACT_PHONE", string>>;

/** A made-up contact on reserved names: a mailbox of example.com and a number of Ofcom's drama range. */
const CONTACT: Required<ContactEntries> = {
  PKFARE_CONTACT_EMAIL: "bookings@ota.example.com",
  PKFARE_CONTACT_PHONE: "+44 7700900123",
};

/** The adapter on a client and targets that fail if anything is sent, and a configuration of `entries`. */
function adapter(
  entries: ContactEntries = {},
  target: PkfareTargets["target"] = () => Promise.reject(new Error("no target is read")),
): {
  adapter: PkfareAdapter;
  client: { call: ReturnType<typeof vi.fn> };
  targets: PkfareTargets;
} {
  const client = {
    call: vi.fn(() => Promise.reject(new Error("nothing is sent"))),
    timeoutMsOf: (name: keyof typeof DEFAULT_PKFARE_LIMITS.timeoutMs) =>
      DEFAULT_PKFARE_LIMITS.timeoutMs[name],
  };
  const targets: PkfareTargets = { target };
  const config = { get: (name: keyof ContactEntries) => entries[name] };
  return {
    adapter: new PkfareAdapter(client as unknown as PkfareClient, targets, config as never),
    client,
    targets,
  };
}

/** A target of the tenant's PKFare source (the fake's loopback host; nothing is sent to it here). */
const TARGET = Object.freeze({
  environment: "test" as const,
  host: "http://127.0.0.1:4950",
  supplyId: "sup_0000000000000001",
  account: { id: "sac_1", partnerId: "partner", partnerKeyCiphertext: "c2VhbGVk", walletCurrency: "USD" },
});

const SOURCE: SupplySource = Object.freeze({
  supplier: PKFARE_SUPPLIER,
  supplyId: "sup_0000000000000001",
  tenantId: "ten_fake",
  environment: "test",
  connectionId: "sc_pkfare",
});

const query = (currency: string): SearchQuery => ({
  request: {
    mode: "simple",
    originLocationCode: "KUL",
    destinationLocationCode: "BKK",
    departureDate: "2027-02-16",
    adults: 1,
  },
  currency,
  defaults: parseSearchDefaults({}),
  scope: "customer",
});

describe("the PKFare adapter's declaration [OBE-160]", () => {
  it("serves the supplier pkfare with a value for every row of plan §4.2", () => {
    const { adapter: pkfare } = adapter();
    expect(pkfare.supplier).toBe("pkfare");
    expect(pkfare.capabilities).toBe(PKFARE_CAPABILITIES);
    expect(Object.keys(PKFARE_CAPABILITIES).sort()).toEqual([...CAPABILITY_ROWS].sort());
    expect(PKFARE_CAPABILITIES).toEqual({
      // PKF-015 and the sandbox's one currency (PKF-016; PKF-017 assumed, Q17).
      searchLimits: { maxJourneys: 2, maxTravellers: 9, currencies: ["USD"] },
      extras: { bags: false, seats: false, afterBooking: false },
      // OrderDetail by PKFare's order number only (PKF-047; PKF-048 assumed): a lost answer goes to staff.
      findOrder: "none",
      // Ticketing deducts PKFare's credit and the ticket numbers come later (PKF-055; OADR-0020).
      ticketing: { issuance: "later", payment: "supplier_balance", ticketNumbersMayBeAbsent: false },
      servicing: { cancel: "request", void: "request", refund: "request", change: "request" },
      upsell: false,
      cardFeeQuote: false,
      paymentMethods: { collected: true, airlineCard: false },
      updateOrder: false,
    });
    expect(Object.isFrozen(PKFARE_CAPABILITIES)).toBe(true);
    expect(Object.isFrozen(PKFARE_CAPABILITIES.searchLimits)).toBe(true);
  });

  it("has its search call, its price call and its Create order, and no member of a step its declaration skips", () => {
    const { adapter: pkfare } = adapter();
    expect(pkfare.search).toBeInstanceOf(PkfareSearchCall);
    expect(pkfare.price).toBeInstanceOf(PkfarePriceCall);
    // OBE-162's Create order, PreciseBooking since OBE-169 (the cases below), on the adapter's client and targets.
    expect(pkfare.createOrder).toBeInstanceOf(PkfareCreateOrderCall);
    expect((pkfare.createOrder as unknown as { client: unknown }).client).toBe(
      (pkfare.price as unknown as { client: unknown }).client,
    );
    for (const member of ["upsell", "findOrder", "extras", "cardFeeQuote", "updateOrder"]) {
      expect(pkfare).not.toHaveProperty(member);
    }
  });

  it("[OBE-170] has its Check payable and its Cancel or release on the adapter's client and targets, with the declaration as it was", () => {
    const { adapter: pkfare, client, targets } = adapter();
    expect(pkfare.checkPayable).toBeInstanceOf(PkfareCheckPayableCall);
    expect(pkfare.cancelOrRelease).toBeInstanceOf(PkfareCancelOrderCall);
    for (const member of [pkfare.checkPayable, pkfare.cancelOrRelease]) {
      expect((member as unknown as { client: unknown }).client).toBe(client);
      expect((member as unknown as { targets: unknown }).targets).toBe(targets);
    }
    // Every after-sales operation stays a request for staff: no cancellation of a booking sends CancelOrder.
    expect(PKFARE_CAPABILITIES.servicing).toEqual({
      cancel: "request",
      void: "request",
      refund: "request",
      change: "request",
    });
    // Request ticketing stays OBE-172's.
    expect(pkfare).not.toHaveProperty("requestTicketing");
    expect(client.call).not.toHaveBeenCalled();
  });

  it("is a source paid from a supplier balance: an OTA on manual_review does not get it (OBE-144)", () => {
    expect(ticketingPolicyOf(PKFARE_CAPABILITIES.ticketing, "manual_review")).toBe("not_offered");
    expect(ticketingPolicyOf(PKFARE_CAPABILITIES.ticketing, "issue_at_booking")).toBe("issue_after_payment");
  });
});

describe("the PKFare price call: PrecisePricing on the adapter's client and targets [OBE-162]", () => {
  /** A stored offer as Price takes it, with the reference `supplierOfferRef`. */
  const priceOffer = (id: string, supplierOfferRef: string) => ({
    id,
    supplierOfferRef,
    payload: {},
    travelerIds: ["1"],
    currency: "USD",
  });

  it("sends PrecisePricing through the adapter's client to the adapter's target", () => {
    const { adapter: pkfare, client, targets } = adapter();
    expect((pkfare.price as unknown as { client: unknown }).client).toBe(client);
    expect((pkfare.price as unknown as { targets: unknown }).targets).toBe(targets);
  });

  it("refuses two offers before sending: 422 OFFER_COMBINATION_INVALID not_combinable, nothing sent, no call log row", async () => {
    const { adapter: pkfare, client } = adapter();
    const answer = await pkfare.price.send(fakeCallContext({ operation: "flights.price" }), {
      offers: [priceOffer("off_1", "{}"), priceOffer("off_2", "{}")],
      body: {},
      include: [],
      forceClass: false,
    });
    expect(answer).toMatchObject({
      outcome: "refused",
      error: { code: "OFFER_COMBINATION_INVALID", details: { reason: "not_combinable" } },
      call: null,
    });
    expect(client.call).not.toHaveBeenCalled();
  });

  it("refuses an offer whose stored reference cannot be read back as an internal error, nothing sent", async () => {
    const { adapter: pkfare, client } = adapter();
    // A row stored before OBE-161 holds a bare solutionId: never guessed into a request.
    await expect(
      pkfare.price.send(fakeCallContext({ operation: "flights.price" }), {
        offers: [priceOffer("off_1", "a-bare-solution-id")],
        body: {},
        include: [],
        forceClass: false,
      }),
    ).rejects.toThrow("no price reference that can be read");
    expect(client.call).not.toHaveBeenCalled();
  });
});

describe("the PKFare Create order's placement (OBE-169; OBE-162's placeholder changed by design)", () => {
  it("[OBE-169] refuses the placement with 424 SUPPLIER_NOT_CONFIGURED without Velexis's contact, and send answers not_sent, nothing sent", async () => {
    const target = vi.fn(() => Promise.resolve({ ok: true as const, target: TARGET }));
    for (const entries of [
      {},
      { PKFARE_CONTACT_EMAIL: CONTACT.PKFARE_CONTACT_EMAIL },
      { PKFARE_CONTACT_PHONE: CONTACT.PKFARE_CONTACT_PHONE },
    ]) {
      const { adapter: pkfare, client } = adapter(entries, target);
      const refusal = new AppError("SUPPLIER_NOT_CONFIGURED");
      await expect(pkfare.createOrder.placement(fakeCallContext())).rejects.toEqual(refusal);
      expect(
        await pkfare.createOrder.send(
          { ...fakeCallContext({ operation: "checkout.complete" }), bookingId: "bkg_1" },
          {
            offers: [],
            travelers: [],
            contacts: [],
            remarks: [],
            reference: "VXK7M2Q9",
            queue: null,
            queuingOfficeId: null,
            ownerOfficeId: null,
            issue: false,
          },
        ),
      ).toEqual({ outcome: "not_sent", error: refusal, call: null });
      expect(client.call).not.toHaveBeenCalled();
    }
    // The contact is checked first: no target is read without it.
    expect(target).not.toHaveBeenCalled();
  });

  it("[OBE-169] places the order nowhere of its own and asks for the offer priced again before it, once the contact and the target are known, nothing sent", async () => {
    const { adapter: pkfare, client } = adapter(CONTACT, () =>
      Promise.resolve({ ok: true as const, target: TARGET }),
    );
    expect(await pkfare.createOrder.placement(fakeCallContext())).toEqual({
      connectionId: null,
      queuingOfficeId: null,
      ownerOfficeId: null,
      pricesAgainBeforeOrder: true,
    });
    expect(PKFARE_ORDER_PLACEMENT.pricesAgainBeforeOrder).toBe(true);
    expect(client.call).not.toHaveBeenCalled();
    // A tenant without a PKFare source that sells: 424, nothing sent.
    const without = adapter(CONTACT, () => Promise.resolve({ ok: false as const, reason: "no_connection" }));
    await expect(without.adapter.createOrder.placement(fakeCallContext())).rejects.toEqual(
      new AppError("SUPPLIER_NOT_CONFIGURED"),
    );
    expect(without.client.call).not.toHaveBeenCalled();
  });
});

describe("the engine and the PKFare declaration [OBE-160]", () => {
  /** An engine over the PKFare adapter alone, whose source is on. */
  function engine(pkfare: PkfareAdapter): SupplyEngine {
    return new SupplyEngine(
      {
        sources: () => Promise.resolve({ sources: [SOURCE], notOn: [] }),
        adapter: (supplier: string) => {
          if (supplier !== PKFARE_SUPPLIER) {
            throw new Error(`no adapter for ${supplier}`);
          }
          return pkfare;
        },
      },
      [],
      { setContext: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as PinoLogger,
    );
  }

  it("skips a search in a currency the source does not quote with `currency`, before prepare and with no call [OBE-160 AC1]", async () => {
    const { adapter: pkfare, client } = adapter();
    const prepare = vi.spyOn(pkfare.search, "prepare");
    const supply = engine(pkfare);

    const plan = await supply.prepareSearch(fakeCallContext(), query("EUR"));
    expect(plan).toEqual({
      kind: "planned",
      sources: [{ source: SOURCE, preparation: { kind: "skipped", reason: "currency" } }],
      preparations: [{ kind: "skipped", reason: "currency" }],
    });
    expect(prepare).not.toHaveBeenCalled();
    const answer = await supply.search(
      fakeCallContext(),
      query("EUR"),
      plan.kind === "planned" ? plan : undefined,
    );
    expect(answer).toMatchObject({ kind: "searched", sources: [{ outcome: "skipped", reason: "currency" }] });
    expect(client.call).not.toHaveBeenCalled();
  });

  it("[OBE-169] answers the order's placement of a PKFare priced offer through the engine: 424 SUPPLIER_NOT_CONFIGURED without the contact, else the placement that prices again, before any claim or call", async () => {
    const row = { supplier: PKFARE_SUPPLIER, supplyId: SOURCE.supplyId };
    const without = adapter();
    await expect(engine(without.adapter).orderPlacement(fakeCallContext(), row)).rejects.toMatchObject({
      code: "SUPPLIER_NOT_CONFIGURED",
      status: 424,
    });
    expect(without.client.call).not.toHaveBeenCalled();
    const { adapter: pkfare, client } = adapter(CONTACT, () =>
      Promise.resolve({ ok: true as const, target: TARGET }),
    );
    expect(await engine(pkfare).orderPlacement(fakeCallContext(), row)).toBe(PKFARE_ORDER_PLACEMENT);
    expect(client.call).not.toHaveBeenCalled();
  });

  it("prepares a search in USD with the limit the search asks for", async () => {
    const { adapter: pkfare } = adapter();
    const plan = await engine(pkfare).prepareSearch(fakeCallContext(), query("USD"));
    expect(plan).toMatchObject({
      kind: "planned",
      sources: [
        { source: SOURCE, preparation: { kind: "prepared", request: { search: { solutions: 150 } } } },
      ],
    });
  });
});

describe("no error.supplier for a Velexis PKFare source (OBE-188 step 3; OBE-151's rule)", () => {
  it("[OBE-188 AC3] answers the adapter's refusals of a search, a price and an order with no supplier issue in either scope", async () => {
    const noTarget = () => Promise.resolve({ ok: false as const, reason: "no_connection" });
    const errors: AppError[] = [];

    // The search call: no PKFare source that sells (424), and a call that timed out after it left (504).
    const search = adapter({}, noTarget).adapter.search;
    const prepared = search.prepare(query("USD"));
    expect(prepared.kind).toBe("prepared");
    const request = prepared.kind === "prepared" ? prepared.request : undefined;
    if (request === undefined) {
      throw new Error("the search was not prepared");
    }
    const searched = await search.send(fakeCallContext(), request);
    expect(searched).toMatchObject({ outcome: "failed", error: { code: "SUPPLIER_NOT_CONFIGURED" } });
    const timedOut = adapter({}, () => Promise.resolve({ ok: true as const, target: TARGET }));
    timedOut.client.call.mockRejectedValue(new PkfareCallError("timeout", "Shopping", null, "sreq_9"));
    const late = await timedOut.adapter.search.send(fakeCallContext(), request);
    expect(late).toMatchObject({ outcome: "timed_out", error: { code: "SUPPLIER_TIMEOUT" } });
    for (const answer of [searched, late]) {
      if (answer.outcome === "failed" || answer.outcome === "timed_out") {
        errors.push(answer.error);
      }
    }

    // The price call: two offers refused before sending (422).
    const priced = await adapter().adapter.price.send(fakeCallContext({ operation: "flights.price" }), {
      offers: [
        { id: "off_1", supplierOfferRef: "{}", payload: {}, travelerIds: ["1"], currency: "USD" },
        { id: "off_2", supplierOfferRef: "{}", payload: {}, travelerIds: ["1"], currency: "USD" },
      ],
      body: {},
      include: [],
      forceClass: false,
    });
    expect(priced).toMatchObject({ outcome: "refused", error: { code: "OFFER_COMBINATION_INVALID" } });
    if (priced.outcome !== "priced") {
      errors.push(priced.error);
    }

    // The Create order: the placement refused without Velexis's contact or without a target (424), and send not_sent
    // (424 without the contact; with it, an order of no offer cannot be built, a defect of this process: 500).
    for (const { adapter: pkfare } of [adapter({}, noTarget), adapter(CONTACT, noTarget)]) {
      await pkfare.createOrder.placement(fakeCallContext()).catch((error: unknown) => {
        if (error instanceof AppError) {
          errors.push(error);
        }
      });
      const sent = await pkfare.createOrder.send(
        { ...fakeCallContext({ operation: "checkout.complete" }), bookingId: "bkg_1" },
        {
          offers: [],
          travelers: [],
          contacts: [],
          remarks: [],
          reference: "VXK7M2Q9",
          queue: null,
          queuingOfficeId: null,
          ownerOfficeId: null,
          issue: false,
        },
      );
      if (sent.outcome !== "created") {
        errors.push(sent.error);
      }
    }

    expect(errors.map((error) => error.code)).toEqual([
      "SUPPLIER_NOT_CONFIGURED",
      "SUPPLIER_TIMEOUT",
      "OFFER_COMBINATION_INVALID",
      "SUPPLIER_NOT_CONFIGURED",
      "SUPPLIER_NOT_CONFIGURED",
      "SUPPLIER_NOT_CONFIGURED",
      "INTERNAL_ERROR",
    ]);
    for (const error of errors) {
      expect(error.supplier, error.code).toBeUndefined();
      for (const exposeSupplier of [true, false]) {
        const { body } = toErrorEnvelope(error, "req-obe-one-eight-eight", { exposeSupplier });
        expect(body.error, `${error.code} ${String(exposeSupplier)}`).not.toHaveProperty("supplier");
      }
    }
  });

  it("[OBE-170] answers the refusals of Check payable and of Cancel or release with no supplier issue in either scope", async () => {
    const noTarget = () => Promise.resolve({ ok: false as const, reason: "no_connection" });
    const order = { supplierOrderRef: "100000000000000001" } as never;
    const errors: AppError[] = [];

    // Check payable: no expected debit (nothing checked), and no PKFare source that sells (424); an OrderPricing that
    // timed out after it left (504).
    const { adapter: pkfare } = adapter({}, noTarget);
    const context = { ...fakeCallContext({ operation: "checkout.complete" }), bookingId: "bkg_1" };
    const debit = {
      expectedDebit: { amount: "65.42", currency: "USD" },
      askedAt: new Date("2027-01-01T00:00:00Z"),
    };
    for (const query of [{ order }, { order, ...debit }]) {
      const checked = await pkfare.checkPayable.check(context, query);
      if (checked.outcome !== "payable") {
        errors.push(checked.error);
      }
    }
    const timedOut = adapter({}, () => Promise.resolve({ ok: true as const, target: TARGET }));
    timedOut.client.call.mockRejectedValue(new PkfareCallError("timeout", "OrderPricing", null, "sreq_9"));
    const late = await timedOut.adapter.checkPayable.check(context, { order, ...debit });
    if (late.outcome !== "payable") {
      errors.push(late.error);
    }

    // Cancel or release: no PKFare source that sells (424), and a CancelOrder that timed out after it left (504).
    const released = await pkfare.cancelOrRelease.cancel(context, {
      supplierOrderRef: "100000000000000001",
      ownerOfficeId: null,
      queuingOfficeId: null,
    });
    if (released.outcome !== "cancelled") {
      errors.push(released.error);
    }
    timedOut.client.call.mockRejectedValue(new PkfareCallError("timeout", "CancelOrder", null, "sreq_9"));
    const lost = await timedOut.adapter.cancelOrRelease.cancel(context, {
      supplierOrderRef: "100000000000000001",
      ownerOfficeId: null,
      queuingOfficeId: null,
    });
    if (lost.outcome !== "cancelled") {
      errors.push(lost.error);
    }

    expect(errors.map((error) => error.code)).toEqual([
      "INTERNAL_ERROR",
      "SUPPLIER_NOT_CONFIGURED",
      "SUPPLIER_TIMEOUT",
      "SUPPLIER_NOT_CONFIGURED",
      "SUPPLIER_TIMEOUT",
    ]);
    for (const error of errors) {
      expect(error.supplier, error.code).toBeUndefined();
      for (const exposeSupplier of [true, false]) {
        const { body } = toErrorEnvelope(error, "req-obe-one-seven-zero", { exposeSupplier });
        expect(body.error, `${error.code} ${String(exposeSupplier)}`).not.toHaveProperty("supplier");
      }
    }
  });
});
