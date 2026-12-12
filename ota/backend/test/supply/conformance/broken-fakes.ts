// The broken fakes of the suite's own test (OBE-122, step 8): copies of the conforming fake (fake-harness.ts), each
// breaking one rule, so that test/integration/supply/conformance-fake.int.test.ts proves that the matching case fails
// with an assertion. They wrap the harness's adapter and readers here, inside the suite's folder:
// test/supply/fake-adapter.ts is not in OBE-122's Files and stays as it is (the block's note of 2026-11-30). Every case
// of part 1 has at least one broken fake, among them the four of step 8: a leaked name, a late answer, an outcome
// outside the set and an unredacted secret. Proposed (lead), made after the owner's go for wave 76 and named in the
// wave's report, where the owner may change it: `BROKEN_FAKES`, `BrokenFake` and the name of each broken fake.
// 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").
import { AppError } from "@velexis/errors";
import type {
  CreateOrderCallResult,
  CreateOrderQuery,
  FindOrderCallResult,
  NeutralOrder,
  PriceCallResult,
  SearchCallResult,
} from "../../../src/supply/interface";
import { FAKE_BALANCE_TICKETING, fakeOrder } from "../fake-adapter";
import { storedCopy } from "./checks";
import {
  FAKE_CARD,
  FAKE_NOTIFICATION_CLAIMS,
  FAKE_PLANTED,
  fakeHarness,
  type FakeHarnessOptions,
} from "./fake-harness";
import type {
  ConformanceAdapter,
  ConformanceHarness,
  ConformanceHarnessPart2,
  ConformanceOrderCalls,
} from "./harness";

/** A copy of the conforming fake that breaks one rule, and the case (the start of its name) it must fail. */
export interface BrokenFake {
  readonly name: string;
  readonly fails: string;
  build(): ConformanceHarness;
}

/** The conforming fake's harness with `change` applied to its adapter (and, when given, to the rest). */
function broken(
  change: (adapter: ConformanceAdapter) => Partial<ConformanceAdapter>,
  rest: (harness: ConformanceHarness) => Partial<ConformanceHarness> = () => ({}),
): () => ConformanceHarness {
  return () => {
    const harness = fakeHarness();
    const { adapter } = harness;
    const changed = change(adapter);
    return {
      ...harness,
      adapter: {
        supplier: adapter.supplier,
        get capabilities() {
          return changed.capabilities ?? adapter.capabilities;
        },
        search: changed.search ?? adapter.search,
        price: changed.price ?? adapter.price,
      },
      ...rest(harness),
    };
  };
}

/** Search with `map` applied to every answer. */
const mapSearch =
  (map: (result: SearchCallResult, adapter: ConformanceAdapter) => SearchCallResult) =>
  (adapter: ConformanceAdapter): Partial<ConformanceAdapter> => ({
    search: {
      prepare: (query) => adapter.search.prepare(query),
      send: async (context, request) => map(await adapter.search.send(context, request), adapter),
    },
  });

/** Price with `map` applied to every answer. */
const mapPrice =
  (map: (result: PriceCallResult) => PriceCallResult) =>
  (adapter: ConformanceAdapter): Partial<ConformanceAdapter> => ({
    price: { send: async (context, query) => map(await adapter.price.send(context, query)) },
  });

export const BROKEN_FAKES: readonly BrokenFake[] = Object.freeze([
  {
    name: "a declaration with a value outside its row",
    fails: "capabilities: a value",
    build: broken((adapter) => ({
      capabilities: { ...adapter.capabilities, findOrder: "by_phone" as never },
    })),
  },
  {
    name: "a fake that prepares a query beyond its search limits",
    fails: "capabilities: nothing",
    build: broken((adapter) => ({
      search: { prepare: (query) => ({ kind: "prepared", request: { query } }), send: adapter.search.send },
    })),
  },
  {
    name: "a prepare that reads the clock",
    fails: "search: prepare is pure",
    build: broken((adapter) => ({
      search: {
        prepare: (query) => ({ kind: "prepared", request: { query, at: Date.now() } }),
        send: adapter.search.send,
      },
    })),
  },
  {
    name: "a Search outcome outside the set",
    fails: "search: each scenario",
    build: broken(
      mapSearch((result) =>
        result.outcome === "failed" ? ({ ...result, outcome: "error" } as never) : result,
      ),
    ),
  },
  {
    name: "an offer that carries the supplier's payload",
    fails: "search: each scenario",
    build: broken(
      mapSearch((result) =>
        result.outcome === "ok"
          ? {
              ...result,
              offers: result.offers.map((searched) => ({
                ...searched,
                offer: { ...searched.offer, raw: searched.payload } as typeof searched.offer,
              })),
            }
          : result,
      ),
    ),
  },
  {
    name: "an unreadable offer left uncounted",
    fails: "search: an unreadable offer",
    build: broken(mapSearch((result) => (result.outcome === "ok" ? { ...result, unreadable: 0 } : result))),
  },
  {
    name: "an offer reader that reads another supplier's data",
    fails: "read:",
    build: broken(
      () => ({}),
      (harness) => ({
        readers: {
          ...harness.readers,
          offer: {
            readOffer: (payload) => {
              const offer = (payload as { offer?: unknown } | null)?.offer;
              return typeof offer === "object" && offer !== null
                ? (offer as ReturnType<typeof harness.readers.offer.readOffer>)
                : harness.readers.offer.readOffer(payload);
            },
          },
        },
      }),
    ),
  },
  {
    name: "a Price outcome outside the set",
    fails: "price:",
    build: broken(
      mapPrice((result) =>
        result.outcome === "sold_out" ? ({ ...result, outcome: "gone" } as never) : result,
      ),
    ),
  },
  {
    name: "a late Search answer: the signal is not heeded",
    fails: "deadlines: an answer held past the source's deadline gives timed_out",
    build: broken((adapter) => ({
      search: {
        prepare: (query) => adapter.search.prepare(query),
        send: (context, request) =>
          adapter.search.send({ ...context, signal: new AbortController().signal }, request),
      },
    })),
  },
  {
    name: "a late Price answer: the signal is not heeded",
    fails: "deadlines: an answer held past the source's deadline gives unavailable",
    build: broken((adapter) => ({
      price: {
        send: (context, query) =>
          adapter.price.send({ ...context, signal: new AbortController().signal }, query),
      },
    })),
  },
  {
    name: "an error that quotes the token",
    fails: "redaction:",
    build: broken(
      mapPrice((result) =>
        result.outcome === "priced"
          ? result
          : {
              ...result,
              error: new AppError(result.error.code, {
                message: `The supplier refused the token ${FAKE_PLANTED.tokens[0] ?? ""}.`,
              }),
            },
      ),
    ),
  },
  {
    name: "a stored offer that holds the secret unredacted",
    fails: "redaction:",
    build: broken(
      mapSearch((result) =>
        result.outcome === "ok"
          ? {
              ...result,
              offers: result.offers.map((searched) => ({
                ...searched,
                payload: { ...(searched.payload as object), credential: FAKE_PLANTED.secrets[0] },
              })),
            }
          : result,
      ),
    ),
  },
  {
    name: "an offer that names its supplier",
    fails: "no supplier name in neutral output",
    build: broken(
      mapSearch((result, adapter) =>
        result.outcome === "ok"
          ? {
              ...result,
              offers: result.offers.map((searched) => ({
                ...searched,
                offer: { ...searched.offer, validatingAirlineCodes: [adapter.supplier.toUpperCase()] },
              })),
            }
          : result,
      ),
    ),
  },
]);

// ---- Part 2 (OBE-140, step 7) -----------------------------------------------------------------------------------------
//
// The broken fakes of part 2: copies of the conforming fake of part 2 (fake-harness.ts), each breaking one rule of its
// order calls, so that conformance-fake.int.test.ts proves that the matching case of part-2.ts fails with an
// assertion. Every case of part 2 has at least one, among them the four of step 7: `rejected` on a lost answer,
// `absent` on an incomplete search, a second ticketing request and an unredacted snapshot. Proposed (lead), made after
// the owner's go for wave 83 and named in the wave's report, where the owner may change it: `BROKEN_FAKES_PART_2`,
// `BrokenFakePart2` and the name of each broken fake.
// 2026-12-10: accepted with the owner's go for wave 84.

/** A copy of the conforming fake of part 2 that breaks one rule, and the case of part 2 (its name's start) it fails. */
export interface BrokenFakePart2 {
  readonly name: string;
  readonly fails: string;
  build(): ConformanceHarnessPart2;
}

/** The conforming fake's harness of part 2 (with `options`) with `change` applied to its order calls. */
function brokenOrders(
  change: (orders: ConformanceOrderCalls, harness: ConformanceHarnessPart2) => Partial<ConformanceOrderCalls>,
  options: FakeHarnessOptions = {},
): () => ConformanceHarnessPart2 {
  return () => {
    const harness = fakeHarness(options);
    return { ...harness, orders: { ...harness.orders, ...change(harness.orders, harness) } };
  };
}

/** Create order with `map` applied to every answer. */
const mapCreate =
  (map: (result: CreateOrderCallResult, query: CreateOrderQuery) => CreateOrderCallResult) =>
  (orders: ConformanceOrderCalls): Partial<ConformanceOrderCalls> => ({
    createOrder: {
      placement: (context) => orders.createOrder.placement(context),
      send: async (context, query) => map(await orders.createOrder.send(context, query), query),
    },
  });

/** Find order with `map` applied to every answer. */
const mapFind =
  (map: (result: FindOrderCallResult) => FindOrderCallResult) =>
  (orders: ConformanceOrderCalls): Partial<ConformanceOrderCalls> => ({
    findOrder: {
      find: async (context, query) => {
        const call = orders.findOrder;
        if (call === undefined) {
          throw new Error("the fake has a Find order call");
        }
        return map(await call.find(context, query));
      },
    },
  });

/** A copy of the order with `values` written into its snapshot, as a supplier's answer kept unredacted would be. */
function withSnapshot(order: NeutralOrder, values: Readonly<Record<string, unknown>>): NeutralOrder {
  return { ...order, snapshot: { ...order.snapshot, ...values } };
}

/** The ticketing declaration of a fake that tickets later (fake-adapter.ts FAKE_BALANCE_TICKETING). */
const TICKETS_LATER: FakeHarnessOptions = { capabilities: { ticketing: FAKE_BALANCE_TICKETING } };

export const BROKEN_FAKES_PART_2: readonly BrokenFakePart2[] = Object.freeze([
  {
    name: "a Create order outcome outside the set",
    fails: "create order: a scenario gives each",
    build: brokenOrders(
      mapCreate((result) =>
        result.outcome === "rejected" ? ({ ...result, outcome: "refused" } as never) : result,
      ),
    ),
  },
  {
    name: "a Create order sent again after a refusal",
    fails: "create order: a scenario gives each",
    build: brokenOrders((orders) => ({
      createOrder: {
        placement: (context) => orders.createOrder.placement(context),
        send: async (context, query) => {
          const first = await orders.createOrder.send(context, query);
          if (first.outcome === "rejected") {
            await orders.createOrder.send(context, query);
          }
          return first;
        },
      },
    })),
  },
  {
    name: "rejected on a lost answer",
    fails: "create order: create-order-lost-answer",
    build: brokenOrders(
      mapCreate((result) => (result.outcome === "unknown" ? { ...result, outcome: "rejected" } : result)),
    ),
  },
  {
    name: "not_sent on a lost answer",
    fails: "create order: create-order-lost-answer",
    build: brokenOrders(
      mapCreate((result) => (result.outcome === "unknown" ? { ...result, outcome: "not_sent" } : result)),
    ),
  },
  {
    name: "a second Create order after a lost answer",
    fails: "create order: create-order-lost-answer",
    build: brokenOrders((orders) => ({
      createOrder: {
        placement: (context) => orders.createOrder.placement(context),
        send: async (context, query) => {
          const first = await orders.createOrder.send(context, query);
          if (first.outcome === "unknown") {
            await orders.createOrder.send(context, query);
          }
          return first;
        },
      },
    })),
  },
  {
    name: "found for another booking's order",
    fails: "find order: found only",
    build: brokenOrders(
      mapFind((result) =>
        result.outcome === "absent"
          ? { outcome: "found", order: fakeOrder(), call: { supplierRequestId: null, durationMs: 0 } }
          : result,
      ),
    ),
  },
  {
    name: "absent on an incomplete search",
    fails: "find order: find-order-incomplete-never-absent",
    build: brokenOrders(
      mapFind((result) =>
        result.outcome === "incomplete" ? { outcome: "absent", reason: "no_remark", candidates: 0 } : result,
      ),
    ),
  },
  {
    name: "a second ticketing request of a source that tickets later",
    fails: "ticketing:",
    build: brokenOrders(
      (orders) => ({
        requestTicketing: {
          request: async (context, query) => {
            const first = await orders.requestTicketing.request(context, query);
            await orders.requestTicketing.request(context, query);
            return first;
          },
        },
      }),
      TICKETS_LATER,
    ),
  },
  {
    name: "issued without ticket numbers by a source whose numbers are never absent",
    fails: "ticketing:",
    build: brokenOrders((orders) => ({
      requestTicketing: {
        request: async (context, query) => {
          const result = await orders.requestTicketing.request(context, query);
          return result.outcome === "issued"
            ? { ...result, order: { ...result.order, tickets: [] } }
            : result;
        },
      },
    })),
  },
  {
    name: "a Read order outcome outside the set",
    fails: "read order:",
    build: brokenOrders((orders) => ({
      readOrder: {
        read: async (context, query) => {
          const result = await orders.readOrder.read(context, query);
          return result.outcome === "unavailable" ? ({ ...result, outcome: "failed" } as never) : result;
        },
      },
    })),
  },
  {
    name: "a Cancel or release outcome outside the set",
    fails: "cancel or release:",
    build: brokenOrders((orders) => ({
      cancelOrRelease: {
        cancel: async (context, query) => {
          const result = await orders.cancelOrRelease.cancel(context, query);
          return result.outcome === "version_conflict"
            ? ({ ...result, outcome: "conflict" } as never)
            : result;
        },
      },
    })),
  },
  {
    name: "a quote that answers submitted",
    fails: "service requests:",
    build: brokenOrders((orders) => ({
      serviceRequest: {
        ask: async (context, query) => {
          const call = orders.serviceRequest;
          if (call === undefined) {
            throw new Error("the fake has a service request call");
          }
          const result = await call.ask(context, query);
          return result.outcome === "quoted" ? { outcome: "submitted", call: result.call } : result;
        },
      },
    })),
  },
  {
    name: "a notification reader that throws on a malformed message",
    fails: "notifications:",
    build: brokenOrders((orders) => ({
      notification: {
        read: (message) => {
          if (typeof message !== "object" || message === null) {
            throw new TypeError("not a message");
          }
          return orders.notification?.read(message);
        },
      },
    })),
  },
  {
    name: "a notification reader that reads another source's message",
    fails: "notifications:",
    build: brokenOrders((orders) => ({
      notification: {
        read: (message) => {
          const reference = (message as { reference?: unknown } | null)?.reference;
          return typeof reference === "string" ? { reference } : orders.notification?.read(message);
        },
      },
    })),
  },
  {
    name: "a notification reader that reads what the message claims",
    fails: "notifications:",
    build: brokenOrders((orders) => ({
      notification: {
        read: (message) => {
          const trigger = orders.notification?.read(message);
          return trigger === undefined ? undefined : ({ ...trigger, ...FAKE_NOTIFICATION_CLAIMS } as never);
        },
      },
    })),
  },
  {
    name: "a notification reader that reads the order itself",
    fails: "notifications:",
    build: brokenOrders((orders, harness) => ({
      notification: {
        read: (message) => {
          const trigger = orders.notification?.read(message);
          if (trigger !== undefined) {
            void orders.readOrder.read(
              {
                ...harness.context("supply.notification", new AbortController().signal),
                bookingId: "bkg_any",
              },
              {
                supplierOrderRef: trigger.reference,
                ownerOfficeId: null,
                queuingOfficeId: null,
                include: [],
                fareRules: [],
              },
            );
          }
          return trigger;
        },
      },
    })),
  },
  {
    name: "an unredacted snapshot that keeps the traveller's document number",
    fails: "redaction of the order snapshot",
    build: brokenOrders(
      mapCreate((result, query) =>
        result.outcome === "created"
          ? { ...result, order: withSnapshot(result.order, { travelers: storedCopy(query.travelers) }) }
          : result,
      ),
    ),
  },
  {
    name: "a snapshot that keeps the card of the supplier's answer",
    fails: "redaction of the order snapshot",
    build: brokenOrders(
      mapCreate((result) =>
        result.outcome === "created"
          ? {
              ...result,
              order: withSnapshot(result.order, { formOfPayments: [{ creditCard: { number: FAKE_CARD } }] }),
            }
          : result,
      ),
    ),
  },
  {
    name: "an error that quotes the contact's e-mail address",
    fails: "redaction of the order snapshot",
    build: brokenOrders(
      mapCreate((result, query) =>
        result.outcome === "rejected"
          ? {
              ...result,
              error: new AppError(result.error.code, {
                message: `The supplier refused the order of ${query.contacts[0]?.email ?? ""}.`,
              }),
            }
          : result,
      ),
    ),
  },
]);
