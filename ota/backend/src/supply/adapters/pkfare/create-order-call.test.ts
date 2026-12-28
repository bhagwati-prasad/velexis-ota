// The PKFare adapter's Create order (OBE-169 steps 2, 4, 5 and 6; create-order-call.ts) on a fake client and fake
// targets: the placement (Velexis's contact, then the target, and the offer priced again before the order), and `send`:
// PreciseBooking sent once, to the target, on its recorded path, with the call's ids and the engine's signal; each
// outcome of the code table from the recorded answers (precise-booking/success.json and fare-unavailable.json) or a
// refusal scripted by its code (named so); every failure of the client before and after the request left; and that
// `send` never throws. No outside host: nothing leaves the process.
// 2026-12-22 (OBE-188 step 4): no error of the code table carries `error.supplier`, so no answer of either scope holds
// one. A PKFare source is Velexis's in this milestone (an OTA's own PKFare account moves to M8, ADR-0030 item 30), and
// OBE-151's rule attaches the issue for a call on the OTA's own source only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppError, isAppError, toErrorEnvelope } from "@velexis/errors";
import { describe, expect, it, vi } from "vitest";
import { fakeCallContext } from "../../../../test/supply/fake-adapter";
import { APP_DIR } from "../../../config";
import type { CreateOrderContext, CreateOrderQuery, OrderTraveler } from "../../interface";
import { PKFARE_ORDER_PLACEMENT, PkfareCreateOrderCall, pkfareContactOf } from "./create-order-call";
import { readPkfareOffer } from "./offer-reader";
import {
  PkfareCallError,
  PkfareRequestRefused,
  type PkfareAnswer,
  type PkfareClient,
  type PkfareRequest,
  type PkfareTarget,
} from "./pkfare.client";
import { createdPkfareOrderOf, recordedBookingData, type PkfareContact } from "./precise-booking";
import { storedPricingAnswerOf } from "./priced-offer-reader";
import type { PkfareTargetResolution, PkfareTargets } from "./targets";

const FIXTURES = join(APP_DIR, "..", "..", "tools", "pkfare-stub", "fixtures");

type JsonObject = Record<string, unknown>;

/** The body of a recorded answer (a fresh copy for each call). */
function recordedBody(folder: string, scenario: string): { errorCode: string; data: JsonObject } {
  return (
    JSON.parse(readFileSync(join(FIXTURES, folder, `${scenario}.json`), "utf8")) as {
      body: { errorCode: string; data: JsonObject };
    }
  ).body;
}

/** A made-up contact on reserved names: a mailbox of example.com and a number of Ofcom's drama range. */
const CONTACT: PkfareContact = { email: "bookings@ota.example.com", telCode: "44", mobile: "7700900123" };
/** A made-up passport number (a test value). */
const PASSPORT_NUMBER = "PX73920418";

const TARGET: PkfareTarget = {
  environment: "test",
  host: "http://127.0.0.1:4950",
  supplyId: "sup_0000000000000001",
  account: { id: "sac_1", partnerId: "partner", partnerKeyCiphertext: "c2VhbGVk", walletCurrency: "USD" },
};

const TRAVELLER: OrderTraveler = {
  travelerId: "1",
  firstName: "Alex",
  middleName: null,
  lastName: "Harrison",
  secondLastName: null,
  dateOfBirth: "1990-04-12",
  gender: "MALE",
  contact: null,
  documents: [
    {
      documentType: "PASSPORT",
      number: PASSPORT_NUMBER,
      expiryDate: "2031-05-01",
      issuanceCountry: "SE",
      nationality: "SE",
      holder: true,
    },
  ],
  discounts: [],
  loyaltyPrograms: null,
  emergencyContact: null,
};

/** The Create order query of the re-priced offer (the stored copy of the recorded PrecisePricing answer). */
function query(overrides: Partial<CreateOrderQuery> = {}): CreateOrderQuery {
  const solution = storedPricingAnswerOf(recordedBody("precise-pricing", "success").data)?.solution;
  return {
    offers: [{ supplierOfferRef: readPkfareOffer(solution)?.supplierOfferRef ?? "", payload: solution }],
    travelers: [TRAVELLER],
    contacts: [],
    remarks: [],
    reference: "VXK7M2Q9",
    queue: null,
    queuingOfficeId: null,
    ownerOfficeId: null,
    issue: false,
    ...overrides,
  };
}

const signal = new AbortController().signal;

/** The context of a completion's order: a request id without digits (FIX-W91-REQUEST-ID's letters form). */
const CONTEXT: CreateOrderContext = {
  ...fakeCallContext({ operation: "checkout.complete", requestId: "req-obe-one-six-nine", signal }),
  bookingId: "bkg_01JA4H1A3C5E7G9J1L3N5Q7S9U",
};

/** An answer of the client: PKFare's code and data, with the call's row and duration. */
function answered(errorCode: string | null, data?: unknown): PkfareAnswer {
  return { status: 200, errorCode, data, durationMs: 2210, supplierRequestId: "sreq_1" };
}

/** The recorded answer that booked an order (precise-booking/success.json), as the client answers it. */
const recordedBooking = (): PkfareAnswer => {
  const body = recordedBody("precise-booking", "success");
  return answered(body.errorCode, body.data);
};

/**
 * The call on a fake client that answers (or throws) `reply`, fake targets that answer `target`, and a contact (`null`:
 * none in the configuration).
 */
function harness(
  reply: PkfareAnswer | Error = recordedBooking(),
  target: PkfareTargetResolution | Error = { ok: true, target: TARGET },
  contact: PkfareContact | null = CONTACT,
) {
  const client = {
    call: vi.fn((_target: PkfareTarget, _request: PkfareRequest, _context: unknown) =>
      reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply),
    ),
  };
  const targets: PkfareTargets = {
    target: vi.fn(() => (target instanceof Error ? Promise.reject(target) : Promise.resolve(target))),
  };
  return {
    call: new PkfareCreateOrderCall(client as unknown as PkfareClient, targets, contact ?? undefined),
    client,
    targets,
  };
}

describe("the contact of the configuration (A35)", () => {
  it("[OBE-169] reads Velexis's mailbox and the two parts of its number, and none without either", () => {
    expect(pkfareContactOf("bookings@ota.example.com", "+44 7700900123")).toEqual(CONTACT);
    expect(pkfareContactOf("bookings@ota.example.com", "+1 2025550123")).toEqual({
      email: "bookings@ota.example.com",
      telCode: "1",
      mobile: "2025550123",
    });
    for (const [email, phone] of [
      [undefined, "+44 7700900123"],
      ["", "+44 7700900123"],
      ["bookings@ota.example.com", undefined],
      ["bookings@ota.example.com", "+447700900123"],
      ["bookings@ota.example.com", "44 7700900123"],
    ] as const) {
      expect(pkfareContactOf(email, phone), `${String(email)} ${String(phone)}`).toBeUndefined();
    }
  });
});

describe("the placement (OBE-169 step 2)", () => {
  it("[OBE-169] answers no connection or office and the offer priced again before the order, for a tenant with a PKFare source", async () => {
    const { call, client, targets } = harness();
    expect(await call.placement(fakeCallContext())).toBe(PKFARE_ORDER_PLACEMENT);
    expect(PKFARE_ORDER_PLACEMENT).toEqual({
      connectionId: null,
      queuingOfficeId: null,
      ownerOfficeId: null,
      pricesAgainBeforeOrder: true,
    });
    expect(targets.target).toHaveBeenCalledExactlyOnceWith({ tenantId: "ten_fake", environment: "test" });
    expect(client.call).not.toHaveBeenCalled();
  });

  it("[OBE-169] refuses 424 SUPPLIER_NOT_CONFIGURED without the contact or a target, and throws a platform that cannot be read as it is", async () => {
    const noContact = harness(recordedBooking(), { ok: true, target: TARGET }, null);
    await expect(noContact.call.placement(fakeCallContext())).rejects.toEqual(
      new AppError("SUPPLIER_NOT_CONFIGURED"),
    );
    expect(noContact.targets.target).not.toHaveBeenCalled();
    const noTarget = harness(recordedBooking(), { ok: false, reason: "no_connection" });
    await expect(noTarget.call.placement(fakeCallContext())).rejects.toEqual(
      new AppError("SUPPLIER_NOT_CONFIGURED"),
    );
    const unreadable = new AppError("SERVICE_UNAVAILABLE");
    await expect(harness(recordedBooking(), unreadable).call.placement(fakeCallContext())).rejects.toBe(
      unreadable,
    );
  });
});

describe("PreciseBooking sent once (OBE-169 steps 4 and 6)", () => {
  it("[OBE-169 AC1] sends one PreciseBooking to the target on its recorded path, with the call's ids and signal, and answers the created order", async () => {
    const { call, client } = harness();
    const answer = await call.send(CONTEXT, query());

    expect(client.call).toHaveBeenCalledOnce();
    const [target, request, context] = client.call.mock.calls[0] ?? [];
    expect(target).toBe(TARGET);
    expect(request).toMatchObject({ operation: "PreciseBooking", path: "/json/preciseBooking_V8" });
    expect(Object.keys(request?.body ?? {})).toEqual(["booking"]);
    expect(request?.body["booking"]).toMatchObject({
      passengers: [{ passengerIndex: 1, cardType: "P", cardNum: PASSPORT_NUMBER, psgType: "ADT", sex: "M" }],
      buyerOrder: "VXK7M2Q9",
      contact: { email: CONTACT.email, mobile: CONTACT.mobile },
    });
    expect(request?.recordData).toBe(recordedBookingData);
    expect(context).toEqual({
      operation: "checkout.complete",
      requestId: "req-obe-one-six-nine",
      bookingId: CONTEXT.bookingId,
      searchId: null,
      staffId: null,
      signal,
    });
    expect(answer).toEqual({
      outcome: "created",
      order: createdPkfareOrderOf(recordedBody("precise-booking", "success").data),
      call: { supplierRequestId: "sreq_1", durationMs: 2210 },
    });
  });

  it("[OBE-169 AC3] gives the call log no document number, name or contact value, and the order no traveller", async () => {
    const { call, client } = harness();
    const answer = await call.send(CONTEXT, query());
    const [, request] = client.call.mock.calls[0] ?? [];
    const kept = JSON.stringify([
      request?.recordedRequest,
      request?.recordData?.(recordedBooking().data),
      answer.outcome === "created" ? answer.order.snapshot : undefined,
    ]);
    for (const value of [
      PASSPORT_NUMBER,
      "HARRISON",
      "1990-04-12",
      CONTACT.email,
      CONTACT.mobile,
      "cardNum",
    ]) {
      expect(kept, value).not.toContain(value);
    }
  });
});

describe("PreciseBooking's outcomes (OBE-169 step 5)", () => {
  it("[OBE-169] answers rejected, with the call's row, for the recorded B011 and the refusals scripted by their codes", async () => {
    const recorded = recordedBody("precise-booking", "fare-unavailable");
    expect(await harness(answered(recorded.errorCode, recorded.data)).call.send(CONTEXT, query())).toEqual({
      outcome: "rejected",
      error: new AppError("SOLD_OUT"),
      call: { supplierRequestId: "sreq_1", durationMs: 2210 },
    });
    // Scripted refusals by their codes (no other refusal is recorded).
    for (const [code, error] of [
      ["B005", "SUPPLIER_ERROR"],
      ["B017", "PRICE_CHANGED"],
      ["B029", "SUPPLIER_ERROR"],
    ] as const) {
      expect(await harness(answered(code)).call.send(CONTEXT, query()), code).toMatchObject({
        outcome: "rejected",
        error: { code: error },
        call: { supplierRequestId: "sreq_1" },
      });
    }
  });

  it("[OBE-169 AC2] answers unknown for the GDS's time-outs, B006, an unknown code, no code, and a success without a readable order", async () => {
    for (const [code, error] of [
      ["B012", "SUPPLIER_TIMEOUT"],
      ["B028", "SUPPLIER_TIMEOUT"],
      ["B006", "SUPPLIER_ERROR"],
      ["B065", "SUPPLIER_ERROR"],
      ["ZZ99", "SUPPLIER_ERROR"],
      // A code that names a member every object inherits: no row of the table, and send still never throws.
      ["constructor", "SUPPLIER_ERROR"],
      ["__proto__", "SUPPLIER_ERROR"],
      [null, "SUPPLIER_ERROR"],
    ] as const) {
      const answer = await harness(answered(code)).call.send(CONTEXT, query());
      expect(answer, String(code)).toEqual({
        outcome: "unknown",
        error: new AppError(error),
        call: { supplierRequestId: "sreq_1", durationMs: 2210 },
      });
    }
    // Derived from the recorded success: no order number. The order may exist, but cannot be recorded.
    const data = { ...recordedBody("precise-booking", "success").data, orderNum: undefined };
    expect(await harness(answered("0", data)).call.send(CONTEXT, query())).toMatchObject({
      outcome: "unknown",
      unreadable: true,
      error: { code: "SUPPLIER_ERROR" },
      call: { supplierRequestId: "sreq_1" },
    });
  });

  it("[OBE-169 AC2] answers unknown for every failure after the request left: a time-out, a reset, an HTTP error, an unreadable answer", async () => {
    for (const [error, code] of [
      [new PkfareCallError("timeout", "PreciseBooking", null, "sreq_9"), "SUPPLIER_TIMEOUT"],
      [new PkfareCallError("http", "PreciseBooking", 504, "sreq_9"), "SUPPLIER_TIMEOUT"],
      [new PkfareCallError("network", "PreciseBooking", null, "sreq_9"), "SUPPLIER_UNAVAILABLE"],
      [new PkfareCallError("http", "PreciseBooking", 503, "sreq_9"), "SUPPLIER_UNAVAILABLE"],
      [new PkfareCallError("http", "PreciseBooking", 500, "sreq_9"), "SUPPLIER_ERROR"],
      [new PkfareCallError("redirect", "PreciseBooking", 302, "sreq_9"), "SUPPLIER_ERROR"],
      [new PkfareCallError("unreadable", "PreciseBooking", 200, "sreq_9"), "SUPPLIER_ERROR"],
    ] as const) {
      const answer = await harness(error).call.send(CONTEXT, query());
      expect(answer, `${error.kind} ${String(error.status)}`).toMatchObject({
        outcome: "unknown",
        error: { code },
        call: { supplierRequestId: "sreq_9" },
      });
    }
    // No call-log row: no call record. Any other error of the call may follow a send: unknown too.
    expect(
      await harness(new PkfareCallError("timeout", "PreciseBooking", null, null)).call.send(CONTEXT, query()),
    ).toMatchObject({ outcome: "unknown", call: null });
    expect(await harness(new Error("socket hang up")).call.send(CONTEXT, query())).toEqual({
      outcome: "unknown",
      error: new AppError("SUPPLIER_ERROR"),
      call: null,
    });
  });

  it("[OBE-169] answers not_sent only when nothing left the process: no contact, no target, the client's refusal before sending, a request that cannot be built", async () => {
    const cases: Array<[ReturnType<typeof harness>, CreateOrderQuery, string]> = [
      [harness(recordedBooking(), { ok: true, target: TARGET }, null), query(), "SUPPLIER_NOT_CONFIGURED"],
      [
        harness(recordedBooking(), { ok: false, reason: "no_connection" }),
        query(),
        "SUPPLIER_NOT_CONFIGURED",
      ],
      [harness(recordedBooking(), new AppError("SERVICE_UNAVAILABLE")), query(), "SERVICE_UNAVAILABLE"],
      [harness(recordedBooking(), new Error("platform defect")), query(), "INTERNAL_ERROR"],
      [harness(new PkfareRequestRefused("bad_host")), query(), "SUPPLIER_NOT_CONFIGURED"],
      [harness(new PkfareRequestRefused("no_legacy_key")), query(), "SUPPLIER_NOT_CONFIGURED"],
      [harness(new PkfareRequestRefused("key_unreadable")), query(), "SUPPLIER_NOT_CONFIGURED"],
      [harness(new PkfareRequestRefused("bad_path")), query(), "INTERNAL_ERROR"],
      [harness(new PkfareRequestRefused("unknown_operation")), query(), "INTERNAL_ERROR"],
      [harness(), query({ travelers: [{ ...TRAVELLER, gender: "UNSPECIFIED" }] }), "INTERNAL_ERROR"],
      [harness(), query({ offers: [] }), "INTERNAL_ERROR"],
    ];
    for (const [index, [{ call, client }, q, code]] of cases.entries()) {
      const answer = await call.send(CONTEXT, q);
      expect(answer, `${String(index)} ${code}`).toEqual({
        outcome: "not_sent",
        error: new AppError(code as never),
        call: null,
      });
      // The client's own refusals (4 to 8) were asked of it and sent nothing; the others never reach it.
      expect(client.call, String(index)).toHaveBeenCalledTimes(index >= 4 && index <= 8 ? 1 : 0);
    }
  });
});

describe("no error.supplier for a Velexis source (OBE-188 step 3; OBE-151's rule)", () => {
  it("[OBE-188 AC3] answers every outcome of the code table, and the placement's refusal, with no supplier issue in either scope", async () => {
    const fareUnavailable = recordedBody("precise-booking", "fare-unavailable");
    const replies: Array<PkfareAnswer | Error> = [
      // rejected: the recorded B011 and the refusals scripted by their codes.
      answered(fareUnavailable.errorCode, fareUnavailable.data),
      answered("B005"),
      answered("B017"),
      answered("B029"),
      // unknown: the table's rows, an unknown code, no code, and a success without a readable order.
      answered("B012"),
      answered("B028"),
      answered("B006"),
      answered("ZZ99"),
      answered(null),
      answered("0", { ...recordedBody("precise-booking", "success").data, orderNum: undefined }),
      // unknown: every failure after the request left, and any other error of the call.
      new PkfareCallError("timeout", "PreciseBooking", null, "sreq_9"),
      new PkfareCallError("network", "PreciseBooking", null, "sreq_9"),
      new PkfareCallError("http", "PreciseBooking", 503, "sreq_9"),
      new PkfareCallError("http", "PreciseBooking", 500, "sreq_9"),
      new PkfareCallError("unreadable", "PreciseBooking", 200, "sreq_9"),
      new Error("socket hang up"),
      // not_sent: the client's refusals before sending.
      new PkfareRequestRefused("bad_host"),
      new PkfareRequestRefused("bad_path"),
    ];
    const errors: AppError[] = [];
    const outcomes = new Set<string>();
    for (const reply of replies) {
      const answer = await harness(reply).call.send(CONTEXT, query());
      outcomes.add(answer.outcome);
      if (answer.outcome !== "created") {
        errors.push(answer.error);
      }
    }
    // not_sent before the client: no contact, no target, a platform that cannot be read, a request that cannot be built.
    for (const { call } of [
      harness(recordedBooking(), { ok: true, target: TARGET }, null),
      harness(recordedBooking(), { ok: false, reason: "no_connection" }),
      harness(recordedBooking(), new AppError("SERVICE_UNAVAILABLE")),
    ]) {
      const answer = await call.send(CONTEXT, query());
      outcomes.add(answer.outcome);
      if (answer.outcome !== "created") {
        errors.push(answer.error);
      }
      // The placement's refusal before the claim.
      const refused: unknown = await call.placement(fakeCallContext()).catch((error: unknown) => error);
      if (isAppError(refused)) {
        errors.push(refused);
      }
    }
    const unbuildable = await harness().call.send(CONTEXT, query({ offers: [] }));
    if (unbuildable.outcome !== "created") {
      errors.push(unbuildable.error);
    }
    // Not vacuous: every outcome but created, and the codes of the table, were answered.
    expect([...outcomes].sort()).toEqual(["not_sent", "rejected", "unknown"]);
    expect(new Set(errors.map((error) => error.code))).toEqual(
      new Set([
        "SOLD_OUT",
        "SUPPLIER_ERROR",
        "PRICE_CHANGED",
        "SUPPLIER_TIMEOUT",
        "SUPPLIER_UNAVAILABLE",
        "SUPPLIER_NOT_CONFIGURED",
        "SERVICE_UNAVAILABLE",
        "INTERNAL_ERROR",
      ]),
    );
    expect(errors).toHaveLength(replies.length + 3 + 3 + 1);
    for (const error of errors) {
      expect(error.supplier, error.code).toBeUndefined();
      for (const exposeSupplier of [true, false]) {
        const { body } = toErrorEnvelope(error, "req-obe-one-eight-eight", { exposeSupplier });
        expect(body.error, `${error.code} ${String(exposeSupplier)}`).not.toHaveProperty("supplier");
      }
    }
  });
});
