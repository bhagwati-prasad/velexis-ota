// The Amadeus adapter's order step (OBE-127; order-reader.ts `neutralOrderOf`): the neutral order of a Flight Create
// Orders answer, redacted as the record step redacted it before OBE-127, with the Flight Order id as the supplier
// order reference, the main associated record as the record locator and the OADR-0008 deadline as the pay-by time.
// The file's copies of `warningsOf` and `maskedIdentifications` give what the originals give, and `readCreatedOrder`
// keeps OBE-118's guard. As an adapter's unit test it may import business modules (X-060 rule 2 excepts the tests):
// the originals it compares the copies with, and the test builders. `readCreatedOrder`'s own cases stay in
// bookings/booking-orchestrator.service.test.ts, which imports it through order-recorder.ts's re-export.
import { redactPayload } from "@velexis/logger";
import { describe, expect, it } from "vitest";
import { buildCreatedOrderBody } from "../../../../test/builders/bookings";
import { FAKE_SUPPLIER } from "../../../../test/supply/fake-adapter";
import { maskedIdentifications } from "../../../bookings/identifications";
import { warningsOf } from "../../../shopping/priced-offers.mapper";
import { deadlineLocalOf, neutralOrderOf, readCreatedOrder, type CreatedOrder } from "./order-reader";

type JsonObject = Record<string, unknown>;

/** A test card number of the card networks (never a real card) and a document number of the test's own. */
const CARD_NUMBER = "4111111111111111";
const PASSPORT_NUMBER = "X98765432";
const IDENTIFICATION_NUMBER = "ID55501234";

/** A Flight Create Orders answer with a card form of payment, a passport, a form of identification and e-tickets. */
function sensitiveBody(options: { readonly agreementDateTime?: string } = {}): JsonObject {
  const body = buildCreatedOrderBody({
    tickets: "full",
    recordLocator: "AB12CD",
    warnings: [{ status: 200, code: 9112, title: "TICKETING", detail: "Ticketing later" }],
    ...options,
  });
  const data = body["data"] as JsonObject;
  data["ownerOfficeId"] = "NCE1A0955";
  data["formOfPayments"] = [
    {
      creditCard: {
        brand: "VI",
        holder: "TESTA SAMPLE",
        number: CARD_NUMBER,
        expiryDate: "1230",
        securityCode: "123",
        flightOfferIds: ["2"],
      },
    },
  ];
  data["formOfIdentifications"] = [{ identificationType: "PASSPORT", number: IDENTIFICATION_NUMBER }];
  const travelers = data["travelers"] as JsonObject[];
  travelers[0] = {
    ...travelers[0],
    documents: [{ documentType: "PASSPORT", number: PASSPORT_NUMBER, holder: true }],
  };
  (data["tickets"] as JsonObject[])[0] = {
    ...(data["tickets"] as JsonObject[])[0],
    documents: [{ documentType: "PASSPORT", number: PASSPORT_NUMBER }],
  };
  return body;
}

function read(body: JsonObject): CreatedOrder {
  const order = readCreatedOrder(body);
  if (order === undefined) {
    throw new Error("the fixture's order does not read");
  }
  return order;
}

describe("the neutral order of an Amadeus order (OBE-127 step 2)", () => {
  it("[OBE-127] names the Flight Order by its id and gives the main associated record as the record locator", () => {
    const order = read(sensitiveBody());

    const neutral = neutralOrderOf(order);

    expect(neutral.supplierOrderRef).toBe(order.id);
    expect(neutral.recordLocator).toEqual({ reference: "AB12CD", originSystemCode: "GDS" });
    expect(neutral.associatedRecords).toEqual(order.records);
    expect(neutral.offers).toBe(order.offers);
    expect(neutral.travelerIds).toEqual(["1"]);
    expect(neutral.warnings).toEqual([{ code: 9112, title: "TICKETING", detail: "Ticketing later" }]);
    expect(neutral.queuingOfficeId).toBe("NCE1A0955");
    expect(neutral.ownerOfficeId).toBe("NCE1A0955");
    expect(neutral.ticketingAgreement).toEqual({ option: "CONFIRM" });
    expect(neutral.automatedProcess).toEqual(order.automatedProcess);
    expect(neutral.dictionaries).toEqual(order.dictionaries);
  });

  it("[OBE-127] redacts as the record step did: the snapshot, the forms of payment and of identification, the tickets", () => {
    const order = read(sensitiveBody());

    const neutral = neutralOrderOf(order);

    // The shared redactor, as order-recorder.ts applied it before OBE-127.
    expect(neutral.snapshot).toEqual(redactPayload(order.data));
    expect(neutral.formsOfPayment).toEqual(redactPayload(order.formOfPayments));
    expect(neutral.formsOfIdentification).toEqual(maskedIdentifications(order.data["formOfIdentifications"]));
    expect(neutral.tickets).toEqual(
      order.tickets.map((ticket) => ({
        documentType: ticket.documentType,
        documentNumber: ticket.documentNumber,
        documentStatus: ticket.documentStatus,
        travelerId: ticket.travelerId,
        segmentIds: ticket.segmentIds,
        details: redactPayload(ticket.raw),
      })),
    );
    // No card number but its last 4, no security code, no document or identification number in full.
    const stored = JSON.stringify(neutral);
    for (const secret of [CARD_NUMBER, "securityCode", PASSPORT_NUMBER, IDENTIFICATION_NUMBER]) {
      expect(stored, secret).not.toContain(secret);
    }
    expect(neutral.formsOfIdentification).toEqual([{ identificationType: "PASSPORT", number: "1234" }]);
    // The read order itself is left as answered.
    expect(JSON.stringify(order.data)).toContain(CARD_NUMBER);
  });

  it("[OBE-127] gives the OADR-0008 deadline as a local pay-by time: the start of lastTicketingDate, or an earlier agreement", () => {
    const plain = read(sensitiveBody());
    expect(neutralOrderOf(plain).payBy).toEqual({ kind: "local", at: "2027-01-15T00:00:00" });
    expect(neutralOrderOf(plain).payBy).toEqual({
      kind: "local",
      at: deadlineLocalOf("2027-01-15", plain.ticketingAgreement),
    });

    const agreed = read(sensitiveBody({ agreementDateTime: "2027-01-10T18:30" }));
    expect(neutralOrderOf(agreed).payBy).toEqual({ kind: "local", at: "2027-01-10T18:30:00" });

    const later = read(sensitiveBody({ agreementDateTime: "2027-01-20" }));
    expect(neutralOrderOf(later).payBy).toEqual({ kind: "local", at: "2027-01-15T00:00:00" });
  });

  it("[OBE-127] has no pay-by time when neither the offers nor the agreement give one", () => {
    const order = read(sensitiveBody());
    const undated: CreatedOrder = {
      ...order,
      offers: order.offers.map((offer) => ({ ...offer, lastTicketingDate: null })),
      ticketingAgreement: null,
    };

    expect(neutralOrderOf(undated).payBy).toBeNull();
  });

  it("[OBE-127] keeps a ticketless order ticketless, and the order without a second record", () => {
    const order = read(buildCreatedOrderBody({ recordLocator: "ZX98WV" }));

    const neutral = neutralOrderOf(order);

    expect(neutral.tickets).toEqual([]);
    expect(neutral.associatedRecords).toHaveLength(1);
    expect(neutral.formsOfIdentification).toEqual([]);
  });
});

describe("the order reader's own copies and guard (OBE-127)", () => {
  it("reads warnings as shopping/priced-offers.mapper.ts warningsOf reads them", () => {
    const warnings = [
      {
        status: 200,
        code: 9112,
        title: "TICKETING",
        detail: "Later",
        source: { pointer: "/data", other: 1 },
      },
      { code: 12.5, title: "A CODE THAT IS NOT AN INTEGER" },
      { detail: "no title" },
      "not a warning",
      { title: "", detail: "an empty title" },
    ];
    const order = read(buildCreatedOrderBody({ warnings: warnings as JsonObject[] }));

    expect(order.warnings).toEqual(warningsOf(warnings));
    expect(order.warnings.map((warning) => warning.title)).toEqual([
      "TICKETING",
      "A CODE THAT IS NOT AN INTEGER",
    ]);
  });

  it("cuts the forms of identification as bookings/identifications.ts maskedIdentifications cuts them", () => {
    const forms = [
      { identificationType: "PASSPORT", number: IDENTIFICATION_NUMBER },
      { identificationType: "DRIVERS_LICENSE", number: "12" },
      { identificationType: "NONE" },
      "not a form",
    ];
    const body = buildCreatedOrderBody();
    (body["data"] as JsonObject)["formOfIdentifications"] = forms;

    expect(neutralOrderOf(read(body)).formsOfIdentification).toEqual(maskedIdentifications(forms));
  });

  it("refuses another supplier's answer with OBE-118's internal error, before reading it", () => {
    expect(() => readCreatedOrder(buildCreatedOrderBody(), FAKE_SUPPLIER)).toThrow(
      'the data of the supplier "fake" is not read as Amadeus data',
    );
    expect(() => readCreatedOrder(null, FAKE_SUPPLIER)).toThrow("is not read as Amadeus data");
  });
});
