// The PKFare adapter's Cancel or release (OBE-170 step 5; cancel-order-call.ts) on a fake client and fake targets:
// CancelOrder sent once for the query's order number, to the target, on its recorded path, with the call's ids and the
// engine's signal; each row of its code table, from the recorded answers (tools/pkfare-stub/fixtures/cancel-order/
// success.json, already-cancelled.json and paid-order.json) or a refusal scripted by its code (named so); every failure
// of the client before and after the request left; and that no error carries `error.supplier`. No outside host:
// nothing leaves the process.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError, toErrorEnvelope } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { fakeCallContext } from "../../../../test/supply/fake-adapter";
import { APP_DIR } from "../../../config";
import type { CancelOrReleaseContext, CancelOrReleaseQuery } from "../../interface";
import { CANCEL_ORDER_CODES, PKFARE_CANCEL_ORDER_PATH, PkfareCancelOrderCall } from "./cancel-order-call";
import {
  PkfareCallError,
  PkfareRequestRefused,
  type PkfareAnswer,
  type PkfareClient,
  type PkfareRequest,
  type PkfareTarget,
} from "./pkfare.client";
import type { PkfareTargetResolution, PkfareTargets } from "./targets";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures");

/** The body of a recorded CancelOrder answer. */
function recorded(scenario: string): { errorCode: string } {
  return (
    JSON.parse(readFileSync(join(FIXTURES, "cancel-order", `${scenario}.json`), "utf8")) as {
      body: { errorCode: string };
    }
  ).body;
}

const TARGET: PkfareTarget = {
  environment: "test",
  host: "http://127.0.0.1:4950",
  supplyId: "sup_0000000000000001",
  account: { id: "sac_1", partnerId: "partner", partnerKeyCiphertext: "c2VhbGVk", walletCurrency: "USD" },
};

const signal = new AbortController().signal;
const CONTEXT: CancelOrReleaseContext = {
  ...fakeCallContext({ operation: "checkout.complete", requestId: "req-obe-one-seven-zero", signal }),
  bookingId: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U",
};
const QUERY: CancelOrReleaseQuery = {
  supplierOrderRef: "100000000000000001",
  ownerOfficeId: null,
  queuingOfficeId: null,
};

/** The call on a fake client that answers (or throws) `reply`, and fake targets that answer `target`. */
function harness(
  reply: { errorCode: string | null } | Error = recorded("success"),
  target: PkfareTargetResolution | Error = { ok: true, target: TARGET },
) {
  const client = {
    call: vi.fn((_target: PkfareTarget, _request: PkfareRequest, _context: unknown) =>
      reply instanceof Error
        ? Promise.reject(reply)
        : Promise.resolve<PkfareAnswer>({
            status: 200,
            errorCode: reply.errorCode,
            data: undefined,
            durationMs: 480,
            supplierRequestId: "sreq_1",
          }),
    ),
  };
  const targets: PkfareTargets = {
    target: vi.fn(() => (target instanceof Error ? Promise.reject(target) : Promise.resolve(target))),
  };
  return { call: new PkfareCancelOrderCall(client as unknown as PkfareClient, targets), client, targets };
}

describe("PKFare's Cancel or release: CancelOrder (OBE-170 step 5)", () => {
  it("[OBE-170 AC2] sends CancelOrder once for the order's number and answers cancelled for the recorded success", async () => {
    const { call, client, targets } = harness();

    expect(await call.cancel(CONTEXT, QUERY)).toEqual({
      outcome: "cancelled",
      call: { supplierRequestId: "sreq_1", durationMs: 480 },
    });
    expect(targets.target).toHaveBeenCalledWith({ tenantId: CONTEXT.tenantId, environment: "test" });
    expect(client.call).toHaveBeenCalledTimes(1);
    expect(client.call).toHaveBeenCalledWith(
      TARGET,
      {
        operation: "CancelOrder",
        path: PKFARE_CANCEL_ORDER_PATH,
        body: { cancel: { orderNum: QUERY.supplierOrderRef } },
        recordedRequest: { cancel: { orderNum: QUERY.supplierOrderRef } },
      },
      {
        operation: "checkout.complete",
        requestId: "req-obe-one-seven-zero",
        bookingId: CONTEXT.bookingId,
        searchId: null,
        staffId: null,
        signal,
      },
    );
    expect(PKFARE_CANCEL_ORDER_PATH).toBe("/json/cancel");
  });

  it("[OBE-170 AC6] holds the code table of CancelOrder: 0 and B041 cancelled, B010 and B037 order_not_found, B009 and B042 refused", () => {
    expect(CANCEL_ORDER_CODES).toEqual({
      "0": "cancelled",
      B041: "cancelled",
      B010: "order_not_found",
      B037: "order_not_found",
      B009: "refused",
      B042: "refused",
    });
    expect(Object.isFrozen(CANCEL_ORDER_CODES)).toBe(true);
  });

  it("[OBE-170 AC2] answers cancelled for the recorded B041: the order had been cancelled (PKF-045)", async () => {
    const { call } = harness(recorded("already-cancelled"));
    expect(recorded("already-cancelled").errorCode).toBe("B041");
    expect(await call.cancel(CONTEXT, QUERY)).toEqual({
      outcome: "cancelled",
      call: { supplierRequestId: "sreq_1", durationMs: 480 },
    });
  });

  it.each(["B010", "B037"])(
    "[OBE-170 AC2] answers order_not_found (404) for %s, a code of CancelOrder's page (scripted)",
    async (code) => {
      const { call } = harness({ errorCode: code });
      expect(await call.cancel(CONTEXT, QUERY)).toMatchObject({
        outcome: "order_not_found",
        error: { code: "NOT_FOUND", status: 404 },
        call: { supplierRequestId: "sreq_1" },
      });
    },
  );

  it("[OBE-170 AC3] answers refused for the recorded B042 (a paid order, PKF-129) and for B009 (scripted)", async () => {
    for (const reply of [recorded("paid-order"), { errorCode: "B009" }]) {
      const { call } = harness(reply);
      expect(await call.cancel(CONTEXT, QUERY)).toMatchObject({
        outcome: "refused",
        error: { code: "SUPPLIER_REJECTED" },
      });
    }
  });

  it.each(["S001", "P001", "B002", "B003", "B999", "constructor", null])(
    "[OBE-170 AC3] answers unknown for the code %s",
    async (code) => {
      const { call } = harness({ errorCode: code });
      expect(await call.cancel(CONTEXT, QUERY)).toMatchObject({
        outcome: "unknown",
        error: { code: "SUPPLIER_ERROR" },
        call: { supplierRequestId: "sreq_1" },
      });
    },
  );

  it("[OBE-170 AC3] answers unknown for a call that left and failed, with the public error of the failure", async () => {
    for (const [error, code] of [
      [new PkfareCallError("timeout", "CancelOrder", null, "sreq_9"), "SUPPLIER_TIMEOUT"],
      [new PkfareCallError("network", "CancelOrder", null, null), "SUPPLIER_UNAVAILABLE"],
      [new PkfareCallError("http", "CancelOrder", 500, "sreq_9"), "SUPPLIER_ERROR"],
      [new PkfareCallError("unreadable", "CancelOrder", 200, "sreq_9"), "SUPPLIER_ERROR"],
    ] as const) {
      const { call } = harness(error);
      const answer = await call.cancel(CONTEXT, QUERY);
      expect(answer).toMatchObject({ outcome: "unknown", error: { code } });
      expect(answer.call?.supplierRequestId ?? null).toBe(error.supplierRequestId);
    }
  });

  it("[OBE-170 AC3] answers not_sent without a target, or for the client's refusal before sending, and throws a defect", async () => {
    const none = harness(undefined, { ok: false, reason: "no_connection" });
    expect(await none.call.cancel(CONTEXT, QUERY)).toEqual({
      outcome: "not_sent",
      error: new AppError("SUPPLIER_NOT_CONFIGURED"),
      call: null,
    });
    expect(none.client.call).not.toHaveBeenCalled();
    const unreadable = harness(undefined, new AppError("SUPPLIER_UNAVAILABLE"));
    expect(await unreadable.call.cancel(CONTEXT, QUERY)).toMatchObject({
      outcome: "not_sent",
      error: { code: "SUPPLIER_UNAVAILABLE" },
    });
    for (const reason of ["bad_host", "no_legacy_key", "key_unreadable"] as const) {
      const { call } = harness(new PkfareRequestRefused(reason));
      expect(await call.cancel(CONTEXT, QUERY)).toMatchObject({
        outcome: "not_sent",
        error: { code: "SUPPLIER_NOT_CONFIGURED" },
        call: null,
      });
    }
    for (const reason of ["unknown_operation", "bad_path"] as const) {
      const { call } = harness(new PkfareRequestRefused(reason));
      await expect(call.cancel(CONTEXT, QUERY)).rejects.toBeInstanceOf(PkfareRequestRefused);
    }
    const { call } = harness(new TypeError("a defect"));
    await expect(call.cancel(CONTEXT, QUERY)).rejects.toThrow("a defect");
  });

  it("[OBE-170; OBE-188's rule] answers no outcome with a supplier issue, in either scope", async () => {
    for (const reply of [
      { errorCode: "B010" },
      { errorCode: "B042" },
      { errorCode: "S001" },
      new PkfareCallError("timeout", "CancelOrder", null, null),
      new PkfareRequestRefused("bad_host"),
    ]) {
      const answer = await harness(reply).call.cancel(CONTEXT, QUERY);
      if (answer.outcome === "cancelled") {
        throw new Error("a failure answered cancelled");
      }
      expect(answer.error.supplier, answer.outcome).toBeUndefined();
      for (const exposeSupplier of [true, false]) {
        const { body } = toErrorEnvelope(answer.error, "req-obe-one-seven-zero", { exposeSupplier });
        expect(body.error).not.toHaveProperty("supplier");
      }
    }
  });
});
