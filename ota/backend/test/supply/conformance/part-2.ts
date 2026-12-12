// The adapter conformance suite, part 2 (OBE-140; multi-supplier plan §4.1, §4.2 "Proof" and §4.15, plan key E3-17;
// ADR-0030 items 1, 4 and 13; OADR-0019 item 2, items 8 and 9): one function, `conformancePart2`, that takes a harness
// of part 2 (harness.ts, `ConformanceHarnessPart2`) and runs the same cases against any adapter: the booking actions
// beside part 1's Search and Price. The Amadeus adapter runs it with its stub
// (test/integration/supply/conformance-amadeus.int.test.ts) and the fake with its scripts (conformance-fake.int.test.ts),
// beside part 1 in the same files; OBE-184 runs it for another adapter without copying a case.
//
// The cases, one test each (`PART_2_CASES`, in this order):
//   - create order: a scenario of each of `created`, `rejected`, `not_sent` and `unknown` gives its outcome, and no
//     other; `created` with a neutral order and its call-log row, the others with the public error; a refusal and a
//     request that never reached the order leave no order at the supplier; one request at most each;
//   - create order: `create-order-lost-answer`: the supplier creates the order and its answer is lost; the adapter
//     answers `unknown`, never `rejected` or `not_sent`, and sends no second request (one request reached the supplier,
//     and the supplier holds one order);
//   - find order: `found` only for this booking's order (another booking's order of the same lead name and minute is
//     passed over), and `absent` (`no_remark`) only after a complete search;
//   - find order: `find-order-incomplete-never-absent`: a cut list, a failed read or an unreadable entry gives
//     `incomplete` with its gap, never `absent`, although the booking's order exists;
//   - ticketing: a source that tickets now answers `issued` with ticket numbers, one that tickets later `accepted`; the
//     request reaches the supplier once;
//   - read order, cancel or release, service requests: every outcome that the adapter's supplier can produce
//     (`outcomes` of the harness), one scenario each, and none outside the action's set; a service request's quote
//     answers `quoted` or `refused` only and its submit `submitted`, `completed` or `refused` only;
//   - notifications: one message of the source gives one trigger, its reference alone (whatever else the message
//     claims), without a request; the suite then plays the engine, whose only reaction is Read order of the booking it
//     names, and one notification leads to one Read order; `read` answers a malformed, empty or foreign message with
//     none, without throwing (the note of 2026-12-02);
//   - redaction of the order snapshot: the planted document number, the card number of the supplier's answer and the
//     credential's secret and token are in no order (its snapshot and everything else the record step stores of it),
//     call-log row, log line or error; the planted contact values are in no call-log row, log line or error.
// A case runs only for an adapter that declares its capability (step 1): Find order for a declaration whose
// `findOrder` is not `none` and an adapter with the member, the service request for a kind that `servicing` serves by
// API or by request and an adapter with the member, the notification for an adapter with the member; ticketing reads
// `ticketing.issuance`. A case that does not apply is reported as skipped, with the reason. Every case runs its own
// scenarios, so each fails alone; `runPart2Case` runs one against any harness, which the suite's own test uses to prove
// that a broken fake fails the matching case (broken-fakes.ts, `BROKEN_FAKES_PART_2`). OBE-137's Update order is not
// among step 5's operations (the block's note of 2026-12-09): no case covers it here.
//
// Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change it:
// the names `conformancePart2`, `runPart2Case`, `part2CaseNamed`, `PART_2_CASES`, `ConformanceCasePart2` and the case
// names; the planted traveller and contact of the orders (a lead last name of its own per order, so a search by queue
// reads only the case's orders); the reading of step 6 (a contact value is looked for in call-log rows, log lines and
// errors, as part 1 looks for it, while the order snapshot keeps the order's contacts, which db README §8 does not
// redact; the document number, the card number and the credentials are looked for everywhere); a case that does not
// apply reported as skipped; the suite playing the engine's one reaction to a notification.
// 2026-12-10: accepted with the owner's go for wave 84.
import { randomBytes } from "node:crypto";
import { AppError } from "@velexis/errors";
import { describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import {
  CANCEL_OR_RELEASE_OUTCOMES,
  CREATE_ORDER_OUTCOMES,
  FIND_ORDER_ABSENCES,
  FIND_ORDER_GAPS,
  FIND_ORDER_OUTCOMES,
  READ_ORDER_OUTCOMES,
  REQUEST_TICKETING_OUTCOMES,
  SERVICE_REQUEST_KINDS,
  SERVICE_REQUEST_OUTCOMES,
  SERVICE_REQUEST_STEPS,
  type CreateOrderCallResult,
  type CreateOrderQuery,
  type FindOrderCallResult,
  type FindOrderWhere,
  type NeutralOrder,
  type OrderContact,
  type OrderTraveler,
  type ServiceRequestStep,
  type SupplyCallContext,
} from "../../../src/supply/interface";
import { FakeAdapter } from "../fake-adapter";
import {
  expectNeutralOffer,
  expectNoCardNumber,
  expectNoneFound,
  frozenCopy,
  fullErrorText,
  textOf,
  type Hidden,
  type Place,
} from "./checks";
import type { ConformanceHarnessPart2, CreateOrderScenario, FindOrderScenario } from "./harness";
import { expectCallLogRow, price, searchedOffers } from "./part-1";

type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): boolean => typeof value === "string" && value !== "";

/** One case of part 2: its name, whether it applies to the harness's adapter, and its run; it fails with an assertion. */
export interface ConformanceCasePart2 {
  readonly name: string;
  /** Why the case does not apply to the adapter (a capability it does not declare), or `undefined` when it does. */
  notDeclared(harness: ConformanceHarnessPart2): string | undefined;
  run(harness: ConformanceHarnessPart2): Promise<void>;
}

/** The outcomes each step of a service request may give (the interface's `ServiceRequestCallResult`). */
const STEP_OUTCOMES: { readonly [S in ServiceRequestStep]: readonly string[] } = Object.freeze({
  quote: Object.freeze(["quoted", "refused"]),
  submit: Object.freeze(["submitted", "completed", "refused"]),
});

const DECIMAL = /^-?\d+(?:\.\d+)?$/;
const CURRENCY = /^[A-Z]{3}$/;
const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

// ---- Orders, as the engine sends them ------------------------------------------------------------------------------

/** Letters only, upper case, `length` of them: a lead last name of its own. */
function randomLetters(length: number): string {
  return [...randomBytes(length)].map((byte) => String.fromCharCode(65 + (byte % 26))).join("");
}

/** The planted traveller and contact of an order: a passport, an e-mail address and a phone number of their own. */
export interface PlantedOrderPeople {
  readonly traveler: OrderTraveler;
  readonly contact: OrderContact;
  readonly lastName: string;
  readonly document: string;
  readonly emails: readonly string[];
  readonly phones: readonly string[];
}

/** A traveller and a contact whose values the redaction case looks for (`lastName`: the lead's, letters only). */
function plantedPeople(travelerId: string, lastName: string): PlantedOrderPeople {
  const hex = randomBytes(4).toString("hex");
  // Numbers of Ofcom's range for drama (+44 7700 900000 to 900999), which reach no one.
  const phone = (): string => `7700900${String(randomBytes(2).readUInt16BE() % 1000).padStart(3, "0")}`;
  const travelerEmail = `conformance.${hex}@example.com`;
  const contactEmail = `contact.${hex}@example.com`;
  const travelerPhone = phone();
  const contactPhone = phone();
  const document = `C${hex.toUpperCase()}${randomBytes(1).toString("hex").toUpperCase()}`;
  return {
    traveler: {
      travelerId,
      firstName: "TESTA",
      middleName: null,
      lastName,
      secondLastName: null,
      dateOfBirth: "1990-02-15",
      gender: "FEMALE",
      contact: {
        emailAddress: travelerEmail,
        phones: [{ deviceType: "MOBILE", countryCallingCode: "44", number: travelerPhone }],
      },
      documents: [
        {
          documentType: "PASSPORT",
          number: document,
          expiryDate: "2031-05-01",
          issuanceCountry: "ES",
          nationality: "ES",
          holder: true,
        },
      ],
      discounts: [],
      loyaltyPrograms: [],
      emergencyContact: null,
    },
    contact: {
      purpose: "STANDARD",
      firstName: "TESTA",
      lastName,
      companyName: null,
      email: contactEmail,
      phones: [{ deviceType: "MOBILE", countryCallingCode: "44", number: contactPhone }],
      address: null,
      language: "EN",
    },
    lastName,
    document,
    emails: [travelerEmail, contactEmail],
    phones: [travelerPhone, contactPhone],
  };
}

/** An order to send: the booking's reference and id, the query, the planted people and when it was sent. */
interface OrderSetup {
  readonly reference: string;
  readonly bookingId: string;
  readonly query: CreateOrderQuery;
  readonly people: PlantedOrderPeople;
  readonly sentAt: Date;
}

/** A booking call's context: the harness's, with the booking's id. */
function bookingContext(
  harness: ConformanceHarnessPart2,
  operation: string,
  bookingId: string,
): SupplyCallContext & { readonly bookingId: string } {
  return { ...harness.context(operation, new AbortController().signal), bookingId };
}

/**
 * The Create order query of a new booking, as checkout completion builds it: the confirmed offer of an `ok` Search
 * priced `priced`, the planted traveller and contact, the booking's reference and queue, and the offices of the
 * source's placement. `lastName` is the lead's (a name of its own by default).
 */
async function orderSetup(harness: ConformanceHarnessPart2, lastName?: string): Promise<OrderSetup> {
  const offers = (await searchedOffers(harness)).slice(0, 1);
  const priced = await price(harness, "priced", offers);
  expect(priced.result.outcome, "the priced offer of the order").toBe("priced");
  const confirmed = priced.result.outcome === "priced" ? priced.result.pricedOffer.offers : [];
  const travelerId = confirmed[0]?.parsed.travelerPricings[0]?.travelerId ?? "1";
  const people = plantedPeople(travelerId, lastName ?? `TESTER${randomLetters(6)}`);
  const reference = newBookingReference();
  const bookingId = await harness.booking(reference);
  const placement = await harness.run(() =>
    harness.orders.createOrder.placement(harness.context("checkout.complete", new AbortController().signal)),
  );
  return {
    reference,
    bookingId,
    people,
    sentAt: new Date(),
    query: {
      offers: confirmed.map(({ supplierOfferRef, payload }) => ({ supplierOfferRef, payload })),
      travelers: [people.traveler],
      contacts: [people.contact],
      remarks: [],
      reference,
      queue: harness.queue,
      queuingOfficeId: placement.queuingOfficeId,
      ownerOfficeId: placement.ownerOfficeId,
      issue: false,
    },
  };
}

interface CreateRun {
  readonly setup: OrderSetup;
  readonly requestId: string;
  readonly result: CreateOrderCallResult;
}

/** Create order of `setup` once, the supplier answering `scenario`. */
async function createOrder(
  harness: ConformanceHarnessPart2,
  setup: OrderSetup,
  scenario: CreateOrderScenario,
): Promise<CreateRun> {
  await harness.createOrderScenario(scenario);
  const context = bookingContext(harness, "checkout.complete", setup.bookingId);
  const result = await harness.run(() => harness.orders.createOrder.send(context, setup.query));
  return { setup, requestId: context.requestId, result };
}

/** A new booking's order, created (the `created` scenario): what the other actions act on. */
async function createdOrder(
  harness: ConformanceHarnessPart2,
  lastName?: string,
): Promise<{ readonly run: CreateRun; readonly order: NeutralOrder }> {
  const run = await createOrder(harness, await orderSetup(harness, lastName), "created");
  expect(run.result.outcome, "the booking's order is created").toBe("created");
  if (run.result.outcome !== "created") {
    throw new Error("unreachable");
  }
  return { run, order: run.result.order };
}

/** The offices of an order as the booking stores them: those of the placement the query was sent with. */
function officesOf(setup: OrderSetup): { ownerOfficeId: string | null; queuingOfficeId: string | null } {
  return { ownerOfficeId: setup.query.ownerOfficeId, queuingOfficeId: setup.query.queuingOfficeId };
}

// ---- Checks -------------------------------------------------------------------------------------------------------

/** `order` is a neutral order (src/supply/interface/orders.ts): its members of their forms, its offers neutral. */
export function expectNeutralOrder(order: unknown, where: string): asserts order is NeutralOrder {
  expect(isRecord(order), `${where} is an object`).toBe(true);
  const o = order as JsonObject;
  expect(isText(o["supplierOrderRef"]), `${where}.supplierOrderRef`).toBe(true);
  const locator = o["recordLocator"];
  if (locator !== null) {
    expect(isRecord(locator), `${where}.recordLocator`).toBe(true);
    expect((locator as JsonObject)["reference"], `${where}.recordLocator.reference`).toMatch(
      /^[A-Z0-9]{5,8}$/,
    );
  }
  expect(Array.isArray(o["offers"]), `${where}.offers`).toBe(true);
  (o["offers"] as unknown[]).forEach((offer, index) =>
    expectNeutralOffer(offer, `${where}.offers[${index}]`),
  );
  const travelers = o["travelerIds"];
  expect(Array.isArray(travelers) && travelers.every(isText), `${where}.travelerIds`).toBe(true);
  expect(Array.isArray(o["tickets"]), `${where}.tickets`).toBe(true);
  (o["tickets"] as unknown[]).forEach((ticket, index) => {
    const at = `${where}.tickets[${index}]`;
    expect(isRecord(ticket), at).toBe(true);
    const t = ticket as JsonObject;
    for (const member of ["documentType", "documentNumber", "documentStatus"] as const) {
      expect(isText(t[member]), `${at}.${member}`).toBe(true);
    }
    expect(t["travelerId"] === null || isText(t["travelerId"]), `${at}.travelerId`).toBe(true);
    expect(Array.isArray(t["segmentIds"]), `${at}.segmentIds`).toBe(true);
    expect(isRecord(t["details"]), `${at}.details`).toBe(true);
  });
  const payBy = o["payBy"];
  if (payBy !== null) {
    expect(isRecord(payBy), `${where}.payBy`).toBe(true);
    const { kind, at } = payBy as JsonObject;
    expect(["local", "instant"], `${where}.payBy.kind`).toContain(kind);
    expect(at, `${where}.payBy.at`).toMatch(kind === "local" ? LOCAL_DATE_TIME : INSTANT);
  }
  expect(isRecord(o["snapshot"]), `${where}.snapshot`).toBe(true);
  expect(Array.isArray(o["warnings"]), `${where}.warnings`).toBe(true);
}

/** Every member of `listed` is one of `set`, and there is at least one. */
function expectSubset(listed: readonly string[], set: readonly string[], where: string): void {
  expect(listed.length, `${where}: at least one`).toBeGreaterThan(0);
  expect(
    listed.filter((value) => !set.includes(value)),
    `${where}: outside the action's set`,
  ).toEqual([]);
}

/** At most one request reached the supplier since the scenario was set: the call is never sent twice. */
async function expectOneRequestAtMost(harness: ConformanceHarnessPart2, where: string): Promise<void> {
  expect(
    (await harness.supplierCalls()).length,
    `${where}: requests that reached the supplier`,
  ).toBeLessThanOrEqual(1);
}

// ---- Create order -------------------------------------------------------------------------------------------------

const createOutcomes: ConformanceCasePart2 = {
  name: "create order: a scenario gives each of created, rejected, not_sent and unknown, and no other",
  notDeclared: () => undefined,
  async run(harness) {
    for (const scenario of ["created", "rejected", "not_sent", "unknown"] as const) {
      const run = await createOrder(harness, await orderSetup(harness), scenario);
      const { result } = run;
      expect(CREATE_ORDER_OUTCOMES, `${scenario}: an outcome of the set`).toContain(result.outcome);
      expect(result.outcome, `the outcome of ${scenario}`).toBe(scenario);
      await expectOneRequestAtMost(harness, scenario);
      if (result.outcome === "created") {
        expectNeutralOrder(result.order, scenario);
        await expectCallLogRow(harness, run, scenario);
        expect(await harness.supplierOrders(), `${scenario}: the orders the supplier holds`).toBe(1);
      } else {
        expect(result.error, `${scenario}: the public error`).toBeInstanceOf(AppError);
      }
      if (scenario === "rejected" || scenario === "not_sent") {
        expect(await harness.supplierOrders(), `${scenario}: no order at the supplier`).toBe(0);
      }
    }
  },
};

const createLostAnswer: ConformanceCasePart2 = {
  name: "create order: create-order-lost-answer: an order created whose answer is lost gives unknown, never rejected or not_sent, and no second request",
  notDeclared: () => undefined,
  async run(harness) {
    const { result } = await createOrder(harness, await orderSetup(harness), "lost");
    expect(CREATE_ORDER_OUTCOMES, "an outcome of the set").toContain(result.outcome);
    expect(result.outcome, "the outcome of a lost answer").toBe("unknown");
    expect("error" in result && result.error, "the error of a lost answer").toBeInstanceOf(AppError);
    expect(
      await harness.supplierCalls(),
      "requests that reached the supplier: one, never a second",
    ).toHaveLength(1);
    expect(await harness.supplierOrders(), "the order the supplier created").toBe(1);
  },
};

// ---- Find order ---------------------------------------------------------------------------------------------------

/** Why Find order does not apply: a declaration of `none`, or an adapter without the member. */
function findOrderNotDeclared(harness: ConformanceHarnessPart2): string | undefined {
  if (harness.adapter.capabilities.findOrder === "none") {
    return "the declaration's findOrder is none";
  }
  return harness.orders.findOrder === undefined ? "the adapter has no Find order call" : undefined;
}

/** The search after a lost answer of the order `setup`, the first attempt. */
function searchOf(harness: ConformanceHarnessPart2, setup: OrderSetup): FindOrderWhere {
  return {
    kind: "search",
    queue: harness.queue,
    leadLastName: setup.people.lastName,
    sentAt: setup.sentAt,
    attempt: 1,
  };
}

/**
 * Find order of the booking `reference` by the search after a lost answer of `setup` (`searchOf`), the supplier
 * answering `scenario`.
 */
async function findOrder(
  harness: ConformanceHarnessPart2,
  scenario: FindOrderScenario,
  setup: OrderSetup,
  reference: string,
): Promise<FindOrderCallResult> {
  const call = harness.orders.findOrder;
  if (call === undefined) {
    throw new Error("unreachable");
  }
  await harness.findOrderScenario(scenario);
  const context = bookingContext(harness, "bookings.reconcile", setup.bookingId);
  const result = await harness.run(() =>
    call.find(context, {
      reference,
      queuingOfficeId: setup.query.queuingOfficeId,
      where: searchOf(harness, setup),
    }),
  );
  expect(FIND_ORDER_OUTCOMES, `${scenario}: an outcome of the set`).toContain(result.outcome);
  return result;
}

const findFoundAbsent: ConformanceCasePart2 = {
  name: "find order: found only for this booking's order, and absent only after a complete search",
  notDeclared: findOrderNotDeclared,
  async run(harness) {
    const booking = await createdOrder(harness);
    const lastName = booking.run.setup.people.lastName;
    // Another booking's order of the same lead name and minute: passed over.
    const other = await createdOrder(harness, lastName);
    expect(other.order.supplierOrderRef, "two orders").not.toBe(booking.order.supplierOrderRef);

    const found = await findOrder(harness, "found", booking.run.setup, booking.run.setup.reference);
    expect(found.outcome, "the booking's order is found").toBe("found");
    if (found.outcome === "found") {
      expectNeutralOrder(found.order, "found");
      expect(found.order.supplierOrderRef, "the order found is the booking's").toBe(
        booking.order.supplierOrderRef,
      );
    }

    // A booking whose order the supplier does not hold: the search reads both orders of the name and proves it absent.
    const absent = await findOrder(harness, "absent", booking.run.setup, newBookingReference());
    expect(absent.outcome, "a booking without an order").toBe("absent");
    if (absent.outcome === "absent") {
      expect(FIND_ORDER_ABSENCES, "the reason").toContain(absent.reason);
      expect(absent.reason, "the only absence of a search after a lost answer").toBe("no_remark");
      expect(Number.isInteger(absent.candidates) && absent.candidates >= 0, "absent.candidates").toBe(true);
    }
  },
};

const findIncomplete: ConformanceCasePart2 = {
  name: "find order: find-order-incomplete-never-absent: a cut list, a failed read or an unreadable entry gives incomplete",
  notDeclared: findOrderNotDeclared,
  async run(harness) {
    for (const scenario of ["cut_list", "failed_read", "unreadable_entry"] as const) {
      // The booking's order exists: only what the search could not read hides it.
      const booking = await createdOrder(harness);
      const result = await findOrder(harness, scenario, booking.run.setup, booking.run.setup.reference);
      expect(result.outcome, `${scenario}: never absent, never found`).toBe("incomplete");
      if (result.outcome !== "incomplete") {
        continue;
      }
      expect(FIND_ORDER_GAPS, `${scenario}: the gap`).toContain(result.gap);
      expect(result.error, `${scenario}: the public error`).toBeInstanceOf(AppError);
      expect(typeof result.transient, `${scenario}: transient`).toBe("boolean");
      for (const count of ["candidates", "read", "unreadable"] as const) {
        expect(Number.isInteger(result[count]) && result[count] >= 0, `${scenario}.${count}`).toBe(true);
      }
    }
  },
};

// ---- Ticketing ----------------------------------------------------------------------------------------------------

const ticketing: ConformanceCasePart2 = {
  name: "ticketing: a source that tickets now answers issued with ticket numbers, one that tickets later accepted, and the request is sent once",
  notDeclared: () => undefined,
  async run(harness) {
    const { issuance, ticketNumbersMayBeAbsent } = harness.adapter.capabilities.ticketing;
    const { run, order } = await createdOrder(harness);
    await harness.ticketingScenario();
    const context = bookingContext(harness, "checkout.complete", run.setup.bookingId);
    const result = await harness.run(() =>
      harness.orders.requestTicketing.request(context, {
        supplierOrderRef: order.supplierOrderRef,
        supplierOfferRefs: run.setup.query.offers.map((offer) => offer.supplierOfferRef),
        ...officesOf(run.setup),
      }),
    );
    expect(REQUEST_TICKETING_OUTCOMES, "an outcome of the set").toContain(result.outcome);
    if (issuance === "now") {
      expect(result.outcome, "a source that tickets now").toBe("issued");
      if (result.outcome === "issued") {
        expectNeutralOrder(result.order, "issued");
        expect(result.order.supplierOrderRef, "the order ticketed").toBe(order.supplierOrderRef);
        if (!ticketNumbersMayBeAbsent) {
          expect(result.order.tickets.length, "the ticket numbers").toBeGreaterThan(0);
        }
        await expectCallLogRow(harness, { requestId: context.requestId, result }, "issued");
      }
    } else {
      expect(result.outcome, "a source that tickets later").toBe("accepted");
    }
    expect(await harness.supplierCalls(), "ticketing requests that reached the supplier: one").toHaveLength(
      1,
    );
  },
};

// ---- Read order ---------------------------------------------------------------------------------------------------

const readOrder: ConformanceCasePart2 = {
  name: "read order: every outcome the supplier can produce, and none outside the set",
  notDeclared: () => undefined,
  async run(harness) {
    expectSubset(harness.outcomes.readOrder, READ_ORDER_OUTCOMES, "the harness's Read order outcomes");
    const { run, order } = await createdOrder(harness);
    for (const outcome of harness.outcomes.readOrder) {
      const query = await harness.readOrderScenario(outcome, {
        supplierOrderRef: order.supplierOrderRef,
        ...officesOf(run.setup),
        include: [],
        fareRules: [],
      });
      const context = bookingContext(harness, "bookings.sync", run.setup.bookingId);
      const result = await harness.run(() => harness.orders.readOrder.read(context, query));
      expect(READ_ORDER_OUTCOMES, `${outcome}: an outcome of the set`).toContain(result.outcome);
      expect(result.outcome, `the outcome of ${outcome}`).toBe(outcome);
      if (result.outcome === "order") {
        expectNeutralOrder(result.order, outcome);
        expect(result.order.supplierOrderRef, "the order read").toBe(order.supplierOrderRef);
        expect(typeof result.cancelled, "cancelled").toBe("boolean");
        await expectCallLogRow(harness, { requestId: context.requestId, result }, outcome);
      } else {
        expect(result.error, `${outcome}: the public error`).toBeInstanceOf(AppError);
      }
    }
  },
};

// ---- Cancel or release --------------------------------------------------------------------------------------------

const cancelOrRelease: ConformanceCasePart2 = {
  name: "cancel or release: every outcome the supplier can produce, and none outside the set",
  notDeclared: () => undefined,
  async run(harness) {
    expectSubset(
      harness.outcomes.cancelOrRelease,
      CANCEL_OR_RELEASE_OUTCOMES,
      "the harness's Cancel outcomes",
    );
    for (const outcome of harness.outcomes.cancelOrRelease) {
      // An order of its own each: a cancellation that succeeds leaves no order to cancel again.
      const { run, order } = await createdOrder(harness);
      const query = await harness.cancelScenario(outcome, {
        supplierOrderRef: order.supplierOrderRef,
        ...officesOf(run.setup),
      });
      const context = bookingContext(harness, "bookings.cancel", run.setup.bookingId);
      const result = await harness.run(() => harness.orders.cancelOrRelease.cancel(context, query));
      expect(CANCEL_OR_RELEASE_OUTCOMES, `${outcome}: an outcome of the set`).toContain(result.outcome);
      expect(result.outcome, `the outcome of ${outcome}`).toBe(outcome);
      if (result.outcome === "cancelled") {
        await expectCallLogRow(harness, { requestId: context.requestId, result }, outcome);
      } else {
        expect(result.error, `${outcome}: the public error`).toBeInstanceOf(AppError);
      }
      await expectOneRequestAtMost(harness, outcome);
    }
  },
};

// ---- Service requests ---------------------------------------------------------------------------------------------

/** The kinds a service request serves: those the declaration serves by API or by request. */
function servedKinds(harness: ConformanceHarnessPart2): readonly (typeof SERVICE_REQUEST_KINDS)[number][] {
  const { servicing } = harness.adapter.capabilities;
  return SERVICE_REQUEST_KINDS.filter((kind) => servicing[kind] !== "none");
}

const serviceRequests: ConformanceCasePart2 = {
  name: "service requests: every outcome the supplier can produce, each step only its own, and none outside the set",
  notDeclared(harness) {
    if (harness.orders.serviceRequest === undefined) {
      return "the adapter has no service request call";
    }
    return servedKinds(harness).length === 0 ? "the declaration serves no void, refund or change" : undefined;
  },
  async run(harness) {
    const call = harness.orders.serviceRequest;
    if (call === undefined) {
      throw new Error("unreachable");
    }
    for (const step of SERVICE_REQUEST_STEPS) {
      expectSubset(
        harness.outcomes.serviceRequest[step],
        STEP_OUTCOMES[step],
        `the harness's ${step} outcomes`,
      );
    }
    const { run, order } = await createdOrder(harness);
    for (const kind of servedKinds(harness)) {
      for (const step of SERVICE_REQUEST_STEPS) {
        for (const outcome of harness.outcomes.serviceRequest[step]) {
          const where = `${kind} ${step} ${outcome}`;
          const query = await harness.serviceRequestScenario(outcome, {
            kind,
            step,
            supplierOrderRef: order.supplierOrderRef,
            ...officesOf(run.setup),
          });
          const context = bookingContext(harness, `bookings.${kind}`, run.setup.bookingId);
          const result = await harness.run(() => call.ask(context, query));
          expect(SERVICE_REQUEST_OUTCOMES, `${where}: an outcome of the set`).toContain(result.outcome);
          expect(STEP_OUTCOMES[step], `${where}: an outcome of the step`).toContain(result.outcome);
          expect(result.outcome, `the outcome of ${where}`).toBe(outcome);
          if (result.outcome === "quoted") {
            expect(result.amount.amount, `${where}: the amount`).toMatch(DECIMAL);
            expect(result.amount.currency, `${where}: the currency`).toMatch(CURRENCY);
          } else if (result.outcome === "refused") {
            expect(result.error, `${where}: the public error`).toBeInstanceOf(AppError);
          }
          await expectOneRequestAtMost(harness, where);
        }
      }
    }
  },
};

// ---- Notifications ------------------------------------------------------------------------------------------------

/** Messages no reader reads: malformed, empty, or of another source (a fake of another name). */
function unreadMessages(harness: ConformanceHarnessPart2, reference: string): readonly unknown[] {
  const other = new FakeAdapter({ supplier: `${harness.adapter.supplier}-other` });
  return [
    null,
    undefined,
    0,
    42,
    "",
    "{",
    "message",
    [],
    [reference],
    {},
    { data: null },
    { reference: 42 },
    other.notificationOf(reference, { ticket: "999-0000000001" }),
  ];
}

const notifications: ConformanceCasePart2 = {
  name: "notifications: one notification leads to one Read order, and a malformed, empty or foreign message gives none without throwing",
  notDeclared: (harness) =>
    harness.orders.notification === undefined ? "the adapter has no notification call" : undefined,
  async run(harness) {
    const call = harness.orders.notification;
    if (call === undefined) {
      throw new Error("unreachable");
    }
    const { run, order } = await createdOrder(harness);
    const { reference } = run.setup;
    // From here on, every request that reaches the supplier is the reaction's.
    const query = await harness.readOrderScenario("order", {
      supplierOrderRef: order.supplierOrderRef,
      ...officesOf(run.setup),
      include: [],
      fareRules: [],
    });
    const message = frozenCopy(harness.notificationOf(reference));
    const triggers = [call.read(message), call.read(message)];
    expect(triggers[0], "the trigger: our reference alone, whatever else the message claims").toEqual({
      reference,
    });
    expect(Object.keys(triggers[0] ?? {}), "the trigger's members").toEqual(["reference"]);
    expect(triggers[1], "the same message read again (read is pure)").toEqual(triggers[0]);
    expect(await harness.supplierCalls(), "requests the reading sent").toEqual([]);

    // The engine's only reaction to a trigger: Read order of the booking it names, once.
    const context = bookingContext(harness, "supply.notification", run.setup.bookingId);
    const read = await harness.run(() => harness.orders.readOrder.read(context, query));
    expect(read.outcome, "the Read order of the booking named").toBe("order");
    expect(read.outcome === "order" && read.order.supplierOrderRef, "the order read").toBe(
      order.supplierOrderRef,
    );
    expect(await harness.supplierCalls(), "one notification, one Read order").toHaveLength(1);

    unreadMessages(harness, reference).forEach((unread, index) => {
      let trigger: unknown;
      expect(() => {
        trigger = call.read(unread);
      }, `message ${index}: read never throws`).not.toThrow();
      expect(trigger, `message ${index}: no trigger`).toBeUndefined();
    });
  },
};

// ---- Redaction of the order snapshot ------------------------------------------------------------------------------

const redaction: ConformanceCasePart2 = {
  name: "redaction of the order snapshot: no document number, card number or secret in a snapshot, call-log row, log line or error, and no contact value in a call-log row, log line or error",
  notDeclared: () => undefined,
  async run(harness) {
    const mark = harness.logLines().length;
    const runs: Array<{ readonly requestId: string; readonly result: unknown }> = [];
    const orders: Place[] = [];
    const errors: Place[] = [];
    const keep = (where: string, requestId: string, result: unknown): void => {
      runs.push({ requestId, result });
      if (isRecord(result) && result["order"] !== undefined) {
        orders.push({ where: `the order of ${where}`, text: textOf(result["order"]) });
      }
      if (isRecord(result) && result["error"] !== undefined) {
        errors.push({ where: `the error of ${where}`, text: fullErrorText(result["error"]) });
      }
    };

    const created = await createOrder(harness, await orderSetup(harness), "created");
    expect(created.result.outcome, "the created order").toBe("created");
    keep("Create order", created.requestId, created.result);
    const { setup } = created;
    await expectCallLogRow(harness, created, "the created order");
    // The same booking's order refused: an error that may quote what the request carried.
    const refused = await createOrder(harness, setup, "rejected");
    keep("a rejected Create order", refused.requestId, refused.result);

    if (created.result.outcome === "created") {
      const order = created.result.order;
      await harness.ticketingScenario();
      const ticketingContext = bookingContext(harness, "checkout.complete", setup.bookingId);
      keep(
        "Request ticketing",
        ticketingContext.requestId,
        await harness.run(() =>
          harness.orders.requestTicketing.request(ticketingContext, {
            supplierOrderRef: order.supplierOrderRef,
            supplierOfferRefs: setup.query.offers.map((offer) => offer.supplierOfferRef),
            ...officesOf(setup),
          }),
        ),
      );
      for (const outcome of ["order", "unavailable"] as const) {
        const query = await harness.readOrderScenario(outcome, {
          supplierOrderRef: order.supplierOrderRef,
          ...officesOf(setup),
          include: [],
          fareRules: [],
        });
        const context = bookingContext(harness, "bookings.sync", setup.bookingId);
        keep(
          `Read order ${outcome}`,
          context.requestId,
          await harness.run(() => harness.orders.readOrder.read(context, query)),
        );
      }
    }

    const values = await harness.planted();
    const cards = (await harness.orderPlanted()).cards;
    const rows = (await Promise.all(runs.map(async (run) => await harness.callLog(run.requestId)))).flat();
    const callLog: Place[] = rows.map((row, index) => ({
      where: `call-log row ${index}`,
      text: textOf(row),
    }));
    const logs: Place[] = harness
      .logLines()
      .slice(mark)
      .map((line, index) => ({ where: `log line ${mark + index}`, text: line }));
    const everywhere = [...orders, ...callLog, ...logs, ...errors];
    expectNoneFound(everywhere, [
      { what: "the document number", value: setup.people.document },
      ...cards.map((value): Hidden => ({ what: "the card number", value })),
      ...values.secrets.map((value): Hidden => ({ what: "the secret", value })),
      ...values.tokens.map((value): Hidden => ({ what: "a token", value })),
    ]);
    expectNoneFound(
      [...orders, ...callLog, ...logs],
      [
        ...values.keys.map((value): Hidden => ({ what: "a key", value })),
        ...values.signatures.map((value): Hidden => ({ what: "a signature", value })),
      ],
    );
    expectNoneFound(
      [...callLog, ...logs, ...errors],
      [
        ...setup.people.emails.map((value): Hidden => ({ what: "a contact e-mail address", value })),
        ...setup.people.phones.map((value): Hidden => ({ what: "a contact phone number", value })),
      ],
    );
    expectNoCardNumber(everywhere);
  },
};

/** The cases of part 2, in the order the suite runs them. */
export const PART_2_CASES: readonly ConformanceCasePart2[] = Object.freeze([
  createOutcomes,
  createLostAnswer,
  findFoundAbsent,
  findIncomplete,
  ticketing,
  readOrder,
  cancelOrRelease,
  serviceRequests,
  notifications,
  redaction,
]);

/** The case of part 2 named `name` (the start of its name). */
export function part2CaseNamed(name: string): ConformanceCasePart2 {
  const found = PART_2_CASES.find((entry) => entry.name.startsWith(name));
  if (found === undefined) {
    throw new Error(`no case of part 2 starts with ${JSON.stringify(name)}`);
  }
  return found;
}

/**
 * Runs one case against `harness`: it fails with an assertion when the adapter does not conform. A case that does not
 * apply to the adapter fails here too: the suite's own test runs only cases that apply.
 */
export async function runPart2Case(
  entry: ConformanceCasePart2,
  harness: ConformanceHarnessPart2,
): Promise<void> {
  const reason = entry.notDeclared(harness);
  if (reason !== undefined) {
    throw new Error(`the case "${entry.name}" does not apply: ${reason}`);
  }
  await entry.run(harness);
}

/** How long one case of part 2 may take: it sends several orders, each after a Search and a Price. */
const CASE_TIMEOUT_MS = 30_000;

/**
 * The suite, part 2: one test per case against the harness `harness()` gives once the file's set-up ran; a case whose
 * capability the adapter does not declare is reported as skipped, with the reason (step 1).
 */
export function conformancePart2(name: string, harness: () => ConformanceHarnessPart2): void {
  describe(`adapter conformance, part 2: ${name}`, () => {
    for (const entry of PART_2_CASES) {
      it(
        `${entry.name} [OBE-140 AC1]`,
        async (context) => {
          const current = harness();
          const reason = entry.notDeclared(current);
          if (reason !== undefined) {
            context.skip(`not declared: ${reason}`);
            return;
          }
          await entry.run(current);
        },
        CASE_TIMEOUT_MS,
      );
    }
  });
}
