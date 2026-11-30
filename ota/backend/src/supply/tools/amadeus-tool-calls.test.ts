// The Amadeus tools class (OBE-138; amadeus-tool-calls.ts) over a fake client and a fake connection resolver: the
// own-account guard answers yes for an OTA's own active connection (`tenant`) only, no for a `velexis` connection, a
// missing one and one that is not `active` (the resolver's 424), and throws a 503; each of the twelve call methods
// hands its arguments to its client method and returns what the client returns; and no call method asks the resolver,
// so the class refuses nothing by itself (the gate of OBE-106 decides, and `queues.poll` polls every OTA).
import { AppError, isAppError } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import type { AmadeusClient } from "../adapters/amadeus/amadeus.client";
import {
  AmadeusConnectionUnusableError,
  type ConnectionResolver,
  type ResolvedAmadeusConnection,
} from "../adapters/amadeus/connection-resolver";
import { AmadeusToolCalls } from "./amadeus-tool-calls";

const TENANT = "ten_01JA2Z9W5K7Q3M8N4P6R2T0V1H";

/** The resolver's 424 for `reason`, as `ConnectionResolver` builds it. */
const unusable = (reason: "no_connection" | "connection_not_active"): AppError =>
  new AppError("SUPPLIER_NOT_CONFIGURED", {
    cause: new AmadeusConnectionUnusableError(reason, TENANT, "test"),
  });

/** A resolver whose `resolve` answers `answer` (a credential source, or an error it rejects with). */
function resolverOf(answer: "tenant" | "velexis" | AppError) {
  const resolve = vi.fn((_tenantId: string, _environment: string, _orderOffice?: string) =>
    answer instanceof AppError
      ? Promise.reject(answer)
      : Promise.resolve({ credentialSource: answer } as ResolvedAmadeusConnection),
  );
  const tenantOffices = vi.fn(() => Promise.resolve({ connection: {}, orderOfficeIds: ["NCE1A0955"] }));
  return { resolve, tenantOffices };
}

const toolsWith = (resolver: ReturnType<typeof resolverOf>, client: object = {}): AmadeusToolCalls =>
  new AmadeusToolCalls(client as AmadeusClient, resolver as unknown as ConnectionResolver);

describe("AmadeusToolCalls.ownAccount, the own-account guard [OBE-138 step 2]", () => {
  it("answers yes for the OTA's own active connection (`tenant`), asking resolve without an order office", async () => {
    const resolver = resolverOf("tenant");

    expect(await toolsWith(resolver).ownAccount(TENANT, "live")).toBe(true);
    expect(resolver.resolve).toHaveBeenCalledTimes(1);
    expect(resolver.resolve.mock.calls[0]).toEqual([TENANT, "live"]);
  });

  it("answers no for a connection on the Velexis account (`velexis`)", async () => {
    expect(await toolsWith(resolverOf("velexis")).ownAccount(TENANT, "test")).toBe(false);
  });

  it("answers no for a missing connection and for one that is not active (the resolver's 424)", async () => {
    expect(await toolsWith(resolverOf(unusable("no_connection"))).ownAccount(TENANT, "test")).toBe(false);
    expect(await toolsWith(resolverOf(unusable("connection_not_active"))).ownAccount(TENANT, "test")).toBe(
      false,
    );
  });

  it("throws what is not the resolver's 424: a 503 of the platform tables, a bug", async () => {
    const unavailable = new AppError("SERVICE_UNAVAILABLE");
    await expect(toolsWith(resolverOf(unavailable)).ownAccount(TENANT, "test")).rejects.toBe(unavailable);
    const bug = new Error("a bug");
    const resolver = resolverOf("tenant");
    resolver.resolve.mockImplementationOnce(() => Promise.reject(bug));
    await expect(toolsWith(resolver).ownAccount(TENANT, "test")).rejects.toBe(bug);
  });
});

describe("AmadeusToolCalls.tenantOffices", () => {
  it("answers the resolver's tenant offices, and passes its errors on", async () => {
    const resolver = resolverOf("velexis");
    const offices = await toolsWith(resolver).tenantOffices(TENANT, "test");

    expect(offices).toBe(await resolver.tenantOffices.mock.results[0]?.value);
    expect(resolver.tenantOffices.mock.calls[0]).toEqual([TENANT, "test"]);
    const refused = unusable("no_connection");
    resolver.tenantOffices.mockImplementationOnce(() => Promise.reject(refused));
    const error = await toolsWith(resolver)
      .tenantOffices(TENANT, "test")
      .catch((caught: unknown) => caught);
    expect(isAppError(error) ? error.code : error).toBe("SUPPLIER_NOT_CONFIGURED");
  });
});

/** The twelve call lines (OBE-138 step 1): the tools class's method and the client method it calls. */
const CALL_LINES = [
  ["rawSearchFlightOffers", "searchFlightOffers"],
  ["rawGetFlightOffers", "getFlightOffers"],
  ["rawSearchFlightAvailabilities", "searchFlightAvailabilities"],
  ["rawUpsellAirOffers", "upsellAirOffers"],
  ["rawQuoteAirOffers", "quoteAirOffers"],
  ["rawGetFlightOrder", "getFlightOrder"],
  ["rawGetFlightOrderByReference", "getFlightOrderByReference"],
  ["rawGetQueue", "listQueue"],
  ["pnrOrdersByReference", "getFlightOrderByReference"],
  ["pnrImportOrder", "getFlightOrder"],
  ["consoleQueue", "listQueue"],
  ["pollQueue", "listQueue"],
] as const;

type CallLine = (typeof CALL_LINES)[number][0];

describe("the twelve call lines [OBE-138 step 1]", () => {
  it("are the class's only methods besides the guard and the offices", () => {
    const methods = Object.getOwnPropertyNames(AmadeusToolCalls.prototype).filter(
      (name) => name !== "constructor",
    );
    expect(methods.sort()).toEqual(
      [...CALL_LINES.map(([method]) => method), "ownAccount", "tenantOffices"].sort(),
    );
  });

  it.each(CALL_LINES)(
    "%s hands its arguments to the client's %s and returns what it returns, refusing nothing",
    (method, clientMethod) => {
      const answer = Promise.resolve({ body: { data: [] }, call: { supplierRequestId: "sreq_1" } });
      const client = { [clientMethod]: vi.fn(() => answer) };
      // The resolver answers a connection on the Velexis account: a call line never asks it.
      const resolver = resolverOf("velexis");
      const tools = toolsWith(resolver, client);
      const context = { tenantId: TENANT, environment: "test", operation: "x", requestId: "req-00000001" };
      const request = { queueId: 50, flightOrderId: "eJzOrder0001", body: {}, query: {} };
      const options = { recordedResponse: (body: unknown) => body };

      const call = tools[method as CallLine] as (...args: unknown[]) => unknown;
      const returned = call.call(tools, context, request, options);

      expect(returned).toBe(answer);
      expect(client[clientMethod]).toHaveBeenCalledTimes(1);
      expect(client[clientMethod]).toHaveBeenCalledWith(context, request, options);
      expect(resolver.resolve).not.toHaveBeenCalled();
      expect(resolver.tenantOffices).not.toHaveBeenCalled();
    },
  );
});
