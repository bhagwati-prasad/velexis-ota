// The Amadeus adapter's declaration (OBE-112, its step 4; multi-supplier plan §4.2): a value for every row of the plan's
// capability table, each the value of today's code that the file header names; the checks below read that code's facts
// where they are data (the OTA document, the route-parity list). And no file of the adapters imports a business module
// (X-060 step 2). The search call that the adapter has since OBE-115 has its own tests (search-call.test.ts).
// The price call that the adapter has since OBE-120 has its own tests (price-call.test.ts).
// The Read order call that the adapter has since OBE-134 has its own tests (read-order-call.test.ts).
// The upsell call that the adapter has since OBE-121 has its own tests (upsell-call.test.ts). Ruling T: with it the
// adapter's members and its declaration gain `upsell` (an expected value that changes by design, an added row).
// The Cancel or release call that the adapter has since OBE-136 has its own tests (cancel-order-call.test.ts). Ruling
// T: with it the adapter's members gain `cancelOrRelease` (an expected value that changes by design, an added member);
// the declaration is unchanged.
// The extras call that the adapter has since OBE-130 has its own tests (extras-call.test.ts). Ruling T: with it the
// adapter's members gain `extras` (an expected value that changes by design, an added member); the declaration is
// unchanged.
// The card-fee quote call that the adapter has since OBE-131 has its own tests (card-fee-call.test.ts). Ruling T: with
// it the adapter's members and its declaration gain `cardFeeQuote` (an expected value that changes by design, an added
// row).
// The Create order call that the adapter has since OBE-128 has its own tests (create-order-call.test.ts), and its pure
// step too (create-order-request.test.ts). Ruling T: with it the adapter's members gain `createOrder` (an expected value
// that changes by design, an added member); the declaration is unchanged.
// The service request and the notification (OBE-139, step 4): the adapter declares neither, so the engine calls nothing
// of it for either; its members and its declaration are unchanged.
// The Request ticketing call that the adapter has since OBE-132 has its own tests (request-ticketing-call.test.ts), and
// its pure step too (issue-request.test.ts). Ruling T: with it the adapter's members gain `requestTicketing` (an
// expected value that changes by design, an added member); the declaration is unchanged.
// The Check payable call that the adapter has since OBE-142 has its own tests (check-payable-call.test.ts). Ruling T:
// with it the adapter's members gain `checkPayable` (an expected value that changes by design, an added member); the
// declaration is unchanged.
// The payment methods (OBE-129): the declaration gains the row `paymentMethods`, Amadeus taking both the collected
// payment and the airline card. Ruling T: the declaration's expected value gains it (an added row); the members are
// unchanged (the airline card stays the Create order call's extension).
// The Update order call that the adapter has since OBE-137 has its own tests (update-order-call.test.ts and
// update-order-request.test.ts). Ruling T: with it the adapter's members gain `updateOrder` and the declaration the row
// `updateOrder` (expected values that change by design: an added member and an added row).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { PinoLogger } from "nestjs-pino";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { PENDING_OPERATIONS } from "../../../common/http/pending-operations";
import { APP_DIR } from "../../../config";
import {
  CAPABILITY_ROWS,
  EXTRAS,
  FIND_ORDER_MODES,
  PAYMENT_METHODS,
  SERVICE_MODES,
  SERVICE_OPERATIONS,
  TICKET_ISSUANCE,
  TICKET_PAYMENT,
  type SupplierCapabilities,
} from "../../interface";
import { SupplyEngine } from "../../engine/supply-engine";
import { AMADEUS_CAPABILITIES, AMADEUS_SUPPLIER, AmadeusAdapter } from "./amadeus.adapter";
import type { AmadeusClient } from "./amadeus.client";
import { AmadeusCancelOrderCall } from "./cancel-order-call";
import { AmadeusCreateOrderCall } from "./create-order-call";
import { AmadeusExtrasCall } from "./extras-call";
import { AmadeusCardFeeCall } from "./card-fee-call";
import { AmadeusCheckPayableCall } from "./check-payable-call";
import { AmadeusFindOrderCall } from "./find-order-call";
import { AmadeusPriceCall } from "./price-call";
import { AmadeusReadOrderCall } from "./read-order-call";
import { AmadeusRequestTicketingCall } from "./request-ticketing-call";
import { AmadeusSearchCall } from "./search-call";
import { AmadeusUpdateOrderCall } from "./update-order-call";
import { AmadeusUpsellCall } from "./upsell-call";

/** The business modules of the OTA backend (X-060 step 2), which no adapter file imports. */
const BUSINESS_MODULES = ["shopping", "checkout", "bookings", "payments", "console", "pricing"];

const SRC = join(APP_DIR, "src");
const ADAPTERS = join(SRC, "supply", "adapters");

function deepFrozen(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return true;
  }
  return Object.isFrozen(value) && Object.values(value).every(deepFrozen);
}

describe("the Amadeus adapter", () => {
  it("serves the supplier `amadeus` with its declaration and, since OBE-115, its search call on the client", () => {
    const client = { timeoutMsOf: () => 30_000 } as unknown as AmadeusClient;
    const adapter = new AmadeusAdapter(client);

    expect(AMADEUS_SUPPLIER).toBe("amadeus");
    expect(adapter.supplier).toBe(AMADEUS_SUPPLIER);
    expect(adapter.capabilities).toBe(AMADEUS_CAPABILITIES);
    // OBE-112's declaration, the client (the one constructor parameter), the search call, the price call, the Read
    // order call, the upsell call and the Cancel or release call: nothing else yet (since the merge of OBE-115, OBE-120,
    // OBE-134, OBE-121 and OBE-136).
    // Ruling T (OBE-135): the Find order call joins them, so the list gains `findOrder` by design.
    // Ruling T (OBE-130): the extras call joins them, so the list gains `extras` by design.
    // Ruling T (OBE-131): the card-fee quote call joins them, so the list gains `cardFeeQuote` by design.
    // Ruling T (OBE-128): the Create order call joins them, so the list gains `createOrder` by design.
    // Ruling T (OBE-132): the Request ticketing call joins them, so the list gains `requestTicketing` by design.
    // Ruling T (OBE-142): the Check payable call joins them, so the list gains `checkPayable` by design.
    // Ruling T (OBE-137): the Update order call joins them, so the list gains `updateOrder` by design.
    expect(Object.keys(adapter).sort()).toEqual([
      "cancelOrRelease",
      "capabilities",
      "cardFeeQuote",
      "checkPayable",
      "client",
      "createOrder",
      "extras",
      "findOrder",
      "price",
      "readOrder",
      "requestTicketing",
      "search",
      "supplier",
      "updateOrder",
      "upsell",
    ]);
    expect(adapter.search).toBeInstanceOf(AmadeusSearchCall);
  });

  it("serves the supplier `amadeus` with its declaration and, since OBE-120, its price call on the client", () => {
    const client = {} as unknown as AmadeusClient;
    const adapter = new AmadeusAdapter(client);

    expect(AMADEUS_SUPPLIER).toBe("amadeus");
    expect(adapter.supplier).toBe(AMADEUS_SUPPLIER);
    expect(adapter.capabilities).toBe(AMADEUS_CAPABILITIES);
    // OBE-112's declaration, the client (the one constructor parameter), the search call, the price call, the Read
    // order call, the upsell call and the Cancel or release call: nothing else yet (since the merge of OBE-115, OBE-120,
    // OBE-134, OBE-121 and OBE-136).
    // Ruling T (OBE-135): the Find order call joins them, so the list gains `findOrder` by design.
    // Ruling T (OBE-130): the extras call joins them, so the list gains `extras` by design.
    // Ruling T (OBE-131): the card-fee quote call joins them, so the list gains `cardFeeQuote` by design.
    // Ruling T (OBE-128): the Create order call joins them, so the list gains `createOrder` by design.
    // Ruling T (OBE-132): the Request ticketing call joins them, so the list gains `requestTicketing` by design.
    // Ruling T (OBE-142): the Check payable call joins them, so the list gains `checkPayable` by design.
    // Ruling T (OBE-137): the Update order call joins them, so the list gains `updateOrder` by design.
    expect(Object.keys(adapter).sort()).toEqual([
      "cancelOrRelease",
      "capabilities",
      "cardFeeQuote",
      "checkPayable",
      "client",
      "createOrder",
      "extras",
      "findOrder",
      "price",
      "readOrder",
      "requestTicketing",
      "search",
      "supplier",
      "updateOrder",
      "upsell",
    ]);
    expect(adapter.price).toBeInstanceOf(AmadeusPriceCall);
  });

  it("serves the supplier `amadeus` with its declaration and, since OBE-134, its Read order call on the client", () => {
    // Ruling T: the adapter gains its one constructor parameter, the client, and its Read order call (OBE-134).
    const client = {} as unknown as AmadeusClient;
    const adapter = new AmadeusAdapter(client);

    expect(AMADEUS_SUPPLIER).toBe("amadeus");
    expect(adapter.supplier).toBe(AMADEUS_SUPPLIER);
    expect(adapter.capabilities).toBe(AMADEUS_CAPABILITIES);
    // OBE-112's declaration, the client (the one constructor parameter), the search call, the price call, the Read
    // order call, the upsell call and the Cancel or release call: nothing else yet (since the merge of OBE-115, OBE-120,
    // OBE-134, OBE-121 and OBE-136).
    // Ruling T (OBE-135): the Find order call joins them, so the list gains `findOrder` by design.
    // Ruling T (OBE-130): the extras call joins them, so the list gains `extras` by design.
    // Ruling T (OBE-131): the card-fee quote call joins them, so the list gains `cardFeeQuote` by design.
    // Ruling T (OBE-128): the Create order call joins them, so the list gains `createOrder` by design.
    // Ruling T (OBE-132): the Request ticketing call joins them, so the list gains `requestTicketing` by design.
    // Ruling T (OBE-142): the Check payable call joins them, so the list gains `checkPayable` by design.
    // Ruling T (OBE-137): the Update order call joins them, so the list gains `updateOrder` by design.
    expect(Object.keys(adapter).sort()).toEqual([
      "cancelOrRelease",
      "capabilities",
      "cardFeeQuote",
      "checkPayable",
      "client",
      "createOrder",
      "extras",
      "findOrder",
      "price",
      "readOrder",
      "requestTicketing",
      "search",
      "supplier",
      "updateOrder",
      "upsell",
    ]);
    expect(adapter.readOrder).toBeInstanceOf(AmadeusReadOrderCall);
  });

  it("has, since OBE-130, its extras call on the client, with today's extras declared [OBE-130]", () => {
    const adapter = new AmadeusAdapter({} as unknown as AmadeusClient);

    expect(adapter.extras).toBeInstanceOf(AmadeusExtrasCall);
    // checkout.setAncillaries sells checked and cabin bags and seats; nothing after booking.
    expect(adapter.capabilities.extras).toEqual({ bags: true, seats: true, afterBooking: false });
  });

  it("has, since OBE-136, its Cancel or release call on the client, with today's servicing declared", () => {
    const client = {} as unknown as AmadeusClient;
    const adapter = new AmadeusAdapter(client);

    expect(adapter.cancelOrRelease).toBeInstanceOf(AmadeusCancelOrderCall);
    // Today's modes (bookings/cancellation-mode.ts): release and the same-day void by API, a refund by request.
    expect(adapter.capabilities.servicing).toEqual({
      cancel: "api",
      void: "api",
      refund: "request",
      change: "none",
    });
  });

  it("has, since OBE-128, its Create order call on the client, with the airline card outside the interface", () => {
    const client = {} as unknown as AmadeusClient;
    const adapter = new AmadeusAdapter(client);

    expect(adapter.createOrder).toBeInstanceOf(AmadeusCreateOrderCall);
    expect(typeof adapter.createOrder.placement).toBe("function");
    expect(typeof adapter.createOrder.send).toBe("function");
    // The Amadeus-only extension of the airline card (OADR-0004) is the call's own, not a member of the adapter.
    expect(typeof adapter.createOrder.sendWithAirlineCard).toBe("function");
    expect("sendWithAirlineCard" in adapter).toBe(false);
  });

  it("has, since OBE-132, its Request ticketing call on the client, with today's ticketing declared [OBE-132]", () => {
    const adapter = new AmadeusAdapter({} as unknown as AmadeusClient);

    expect(adapter.requestTicketing).toBeInstanceOf(AmadeusRequestTicketingCall);
    expect(typeof adapter.requestTicketing.request).toBe("function");
    // Flight Order Issue tickets now, paid by the agency: the adapter never answers `accepted` or `balance_refused`.
    expect(adapter.capabilities.ticketing).toEqual({
      issuance: "now",
      payment: "agency",
      ticketNumbersMayBeAbsent: false,
    });
  });

  it("has, since OBE-142, its Check payable call, which takes no client and answers payable without a call [OBE-142]", async () => {
    const client = new Proxy(
      {},
      {
        get: (_target, name) => {
          throw new Error(`the client is not used by Check payable: ${String(name)}`);
        },
      },
    ) as unknown as AmadeusClient;
    const adapter = new AmadeusAdapter(client);

    expect(adapter.checkPayable).toBeInstanceOf(AmadeusCheckPayableCall);
    expect(
      await adapter.checkPayable.check(
        {
          tenantId: "ten_01JA4CG3S8W1Z4C7F0H3L6P9T2",
          environment: "test",
          operation: "checkout.complete",
          requestId: "req-0000-0001",
          bookingId: "bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2",
          signal: new AbortController().signal,
        },
        {
          order: {
            supplierOrderRef: "eJzTd9f3NjIJdgMADeQCtg",
            recordLocator: null,
            offers: [],
            travelerIds: ["1"],
            tickets: [],
            payBy: null,
            snapshot: {},
            warnings: [],
          },
        },
      ),
    ).toEqual({ outcome: "payable", call: null });
  });

  it("declares Find order by queue and remark and, since OBE-135, has its Find order call on the client", () => {
    const client = {} as unknown as AmadeusClient;
    const adapter = new AmadeusAdapter(client);

    expect(adapter.capabilities.findOrder).toBe("queue_and_remark");
    expect(adapter.findOrder).toBeInstanceOf(AmadeusFindOrderCall);
  });

  it("declares neither the service request nor the notification (OBE-139), so the engine calls nothing of it for either", async () => {
    const client = {} as unknown as AmadeusClient;
    const adapter = new AmadeusAdapter(client);
    expect("serviceRequest" in adapter).toBe(false);
    expect("notification" in adapter).toBe(false);

    const engine = new SupplyEngine(
      { sources: () => Promise.resolve({ sources: [], notOn: [] }), adapter: () => adapter },
      [],
      { setContext: vi.fn(), error: vi.fn(), warn: vi.fn() } as unknown as PinoLogger,
    );
    const context = {
      tenantId: "ten_amadeus",
      environment: "test" as const,
      operation: "support.serviceRequest",
      requestId: "req_amadeus",
      signal: new AbortController().signal,
      bookingId: "bkg_1",
    };
    const order = { supplierOrderRef: "MZQ7KX", ownerOfficeId: null, queuingOfficeId: null };
    const row = { supplier: AMADEUS_SUPPLIER };
    // Void by API and refund by request are today's paths, not a service request of the adapter's.
    for (const kind of ["void", "refund"] as const) {
      await expect(engine.serviceRequest(context, row, { ...order, kind, step: "quote" })).rejects.toThrow(
        "has no service request call",
      );
    }
    await expect(
      engine.serviceRequest(context, row, { ...order, kind: "change", step: "quote" }),
    ).rejects.toThrow("declares no change request");
    const find = vi.fn();
    const readOrder = vi.fn();
    await expect(
      engine.notification(
        { operation: "supply.notification", requestId: "req_amadeus" },
        row,
        {},
        { find, readOrder },
      ),
    ).rejects.toThrow("has no notification call");
    expect(find).not.toHaveBeenCalled();
    expect(readOrder).not.toHaveBeenCalled();
  });

  it("declares upsell and, since OBE-121, has its upsell call on the client", () => {
    const client = {} as unknown as AmadeusClient;
    const adapter = new AmadeusAdapter(client);

    expect(adapter.capabilities.upsell).toBe(true);
    expect(adapter.upsell).toBeInstanceOf(AmadeusUpsellCall);
  });

  it("declares the card-fee quote and, since OBE-131, has its card-fee quote call on the client", () => {
    const client = {} as unknown as AmadeusClient;
    const adapter = new AmadeusAdapter(client);

    expect(adapter.capabilities.cardFeeQuote).toBe(true);
    expect(adapter.cardFeeQuote).toBeInstanceOf(AmadeusCardFeeCall);
  });

  it("declares a value for every row of plan §4.2, each one of the row's values", () => {
    const declaration: SupplierCapabilities = AMADEUS_CAPABILITIES;

    expect(Object.keys(declaration)).toEqual([...CAPABILITY_ROWS]);
    const { searchLimits, extras, findOrder, ticketing, servicing, upsell, cardFeeQuote, paymentMethods } =
      declaration;
    expect(Number.isInteger(searchLimits.maxJourneys) && searchLimits.maxJourneys >= 1).toBe(true);
    expect(Number.isInteger(searchLimits.maxTravellers) && searchLimits.maxTravellers >= 1).toBe(true);
    expect(Object.keys(extras).sort()).toEqual([...EXTRAS].sort());
    expect(Object.values(extras).every((value) => typeof value === "boolean")).toBe(true);
    expect(FIND_ORDER_MODES).toContain(findOrder);
    expect(TICKET_ISSUANCE).toContain(ticketing.issuance);
    expect(TICKET_PAYMENT).toContain(ticketing.payment);
    expect(typeof ticketing.ticketNumbersMayBeAbsent).toBe("boolean");
    expect(Object.keys(servicing).sort()).toEqual([...SERVICE_OPERATIONS].sort());
    expect(
      Object.values(servicing).every((mode) => (SERVICE_MODES as readonly string[]).includes(mode)),
    ).toBe(true);
    expect(typeof upsell).toBe("boolean");
    expect(typeof cardFeeQuote).toBe("boolean");
    expect(Object.keys(paymentMethods).sort()).toEqual([...PAYMENT_METHODS].sort());
    expect(Object.values(paymentMethods).every((value) => typeof value === "boolean")).toBe(true);
    expect(deepFrozen(declaration)).toBe(true);
  });

  it("states what today's code does (the file header names the code of each value)", () => {
    expect(AMADEUS_CAPABILITIES).toEqual({
      searchLimits: { maxJourneys: 6, maxTravellers: 9, currencies: "any" },
      extras: { bags: true, seats: true, afterBooking: false },
      findOrder: "queue_and_remark",
      ticketing: { issuance: "now", payment: "agency", ticketNumbersMayBeAbsent: false },
      servicing: { cancel: "api", void: "api", refund: "request", change: "none" },
      upsell: true,
      cardFeeQuote: true,
      // Ruling T (OBE-129): the declaration gains the row `paymentMethods` by design (an added row).
      paymentMethods: { collected: true, airlineCard: true },
      // Ruling T (OBE-137): the declaration gains the row `updateOrder` by design (an added row).
      updateOrder: true,
    });
  });

  it("serves Update order through its call on the client (OBE-137)", () => {
    const adapter = new AmadeusAdapter({} as unknown as AmadeusClient);

    expect(adapter.capabilities.updateOrder).toBe(true);
    expect(adapter.updateOrder).toBeInstanceOf(AmadeusUpdateOrderCall);
  });

  it("takes at most the journeys of the OTA document's ADVANCED search", () => {
    const document = parse(
      readFileSync(join(APP_DIR, "openapi", "velexis-ota-booking-api.openapi.yaml"), "utf8"),
    ) as { components: { schemas: Record<string, { properties: Record<string, { maxItems?: number }> }> } };
    const query = document.components.schemas["FlightSearchAdvancedQuery"];

    expect(query?.properties["originDestinations"]?.maxItems).toBe(
      AMADEUS_CAPABILITIES.searchLimits.maxJourneys,
    );
  });

  it("sells no extras after booking while the post-booking extras are deferred", () => {
    expect([PENDING_OPERATIONS.getBookingAncillaries, PENDING_OPERATIONS.addBookingAncillaries]).toEqual([
      "deferred",
      "deferred",
    ]);
    expect(AMADEUS_CAPABILITIES.extras.afterBooking).toBe(false);
  });
});

/** The shipped files of src/supply/adapters/, recursively (the generated types included, the tests left out). */
function adapterFiles(dir: string = ADAPTERS): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return adapterFiles(path);
    }
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

/** Every module specifier a file imports or re-exports, dynamic imports included. */
function specifiersOf(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      found.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("the adapters' imports (X-060 step 2)", () => {
  it("no file of src/supply/adapters/ imports a business module", () => {
    const files = adapterFiles();
    expect(files.map((path) => relative(SRC, path))).toContain("supply/adapters/amadeus/amadeus.adapter.ts");
    const offending = files.flatMap((path) =>
      specifiersOf(path)
        .filter((specifier) => specifier.startsWith("."))
        .map((specifier) => relative(SRC, join(path, "..", specifier)))
        .filter((target) =>
          BUSINESS_MODULES.some((module) => target === module || target.startsWith(`${module}/`)),
        )
        .map((target) => `${relative(SRC, path)} → ${target}`),
    );

    expect(offending).toEqual([]);
  });
});
