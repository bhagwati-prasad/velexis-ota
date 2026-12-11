// How an Amadeus order call failed (order-failures.ts; OBE-136, its step 2): `deleteFailureOf`, moved here from
// bookings/cancellation.service.ts with its test below, unchanged (the test of "how a DELETE ended"). `createFailureKind`
// keeps its tests in bookings/booking-orchestrator.service.test.ts, which reads it through the orchestrator's re-export;
// the last case here proves that the re-export is this function. 2026-12-10 (OBE-141, its step 3): the re-export is
// gone (the orchestrator's test imports the function from here), and the last case proves that it is.
import { AppError } from "@velexis/errors";
import { describe, expect, it } from "vitest";
import * as orchestrator from "../../../bookings/booking-orchestrator.service";
import { AmadeusCallError } from "./error-mapper";
import { createFailureKind, deleteFailureOf } from "./order-failures";

/** An Amadeus answer of `status` (none: no answer in time) as the client throws it, with the API code `code`. */
const amadeusError = (
  code: ConstructorParameters<typeof AppError>[0],
  status: number | undefined,
): AppError =>
  new AppError(code, {
    cause: new AmadeusCallError(
      "cancelFlightOrder",
      status === undefined ? { kind: "timeout" } : { kind: "http", status, issues: [] },
    ),
  });

describe("how a DELETE ended", () => {
  it("tells an order Amadeus no longer has, a conflict, a refusal, a request never sent and an unknown outcome apart", () => {
    expect(deleteFailureOf(amadeusError("SUPPLIER_REJECTED", 404))).toEqual({ kind: "order_not_found" });
    expect(deleteFailureOf(amadeusError("VERSION_CONFLICT", 409)).kind).toBe("version_conflict");
    expect(deleteFailureOf(amadeusError("SUPPLIER_REJECTED", 400))).toEqual({
      kind: "refused",
      code: "SUPPLIER_REJECTED",
    });
    expect(deleteFailureOf(amadeusError("SUPPLIER_UNAVAILABLE", 429)).kind).toBe("not_sent");
    expect(deleteFailureOf(new AppError("RATE_LIMITED")).kind).toBe("not_sent");
    expect(deleteFailureOf(amadeusError("SUPPLIER_TIMEOUT", 504)).kind).toBe("unknown");
    expect(deleteFailureOf(amadeusError("SUPPLIER_ERROR", 500)).kind).toBe("unknown");
    expect(deleteFailureOf(amadeusError("SUPPLIER_TIMEOUT", undefined)).kind).toBe("unknown");
  });
});

describe("createFailureKind's place [OBE-136, OBE-141]", () => {
  it("lives in the adapter, and the orchestrator no longer re-exports it", () => {
    expect(orchestrator).not.toHaveProperty("createFailureKind");
    expect(createFailureKind(amadeusError("SOLD_OUT", 400))).toBe("rejected");
  });
});
