// The supplier words without a browser (X-063 step 1): each kind of word found in any letter case, a JSON body read in
// its string values only (an Amadeus-named member is no hit, its value is), a clean text, and the PDF reader the
// journey searches attachments and downloads with, on a PDF written the way pdfkit writes one. The crawl and the
// journey use the same helpers in Chromium (specs/ota-admin/no-supplier-crawl.e2e.ts, whose positive control proves on
// the fixture OTA with its own Amadeus connection that the check can fail).
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { isPdf, pdfText } from "../support/pdf-text";
import { AMADEUS_STUB_URL } from "../support/stack";
import {
  DEV_OWN_OFFICE_ID,
  formatHits,
  OFFICIAL_SUPPLIER_HOSTS,
  STACK_OFFICE_IDS,
  SUPPLIER_HOSTS,
  SUPPLIER_NAMES,
  supplierHitsIn,
  supplierHitsInBody,
  supplierHitsInJson,
  supplierReferencesOf,
  supplierWords,
} from "../support/supplier-words";

const words = supplierWords();

/** The words of the hits of `text`. */
const wordsIn = (text: string, list = words): string[] =>
  supplierHitsIn(text, "the text", list).map((hit) => hit.word);

describe("supplierWords", () => {
  it("holds the supplier names, the stack's office ids and its supplier hosts, in lower case [X-063 step 1]", () => {
    expect(SUPPLIER_NAMES).toEqual(["Amadeus", "PKFare"]);
    // The forty offices of the platform dev:seed's Velexis test pool, then the OTA dev:seed's own office.
    expect(STACK_OFFICE_IDS).toHaveLength(41);
    expect(STACK_OFFICE_IDS.slice(0, 2)).toEqual(["DEV1A0001", "DEV1A0002"]);
    expect(STACK_OFFICE_IDS.slice(-2)).toEqual(["DEV1A0040", DEV_OWN_OFFICE_ID]);
    // The stub's host and port first: the supplier host of both environments in the stack.
    expect(SUPPLIER_HOSTS[0]).toBe(new URL(AMADEUS_STUB_URL).host);
    expect(SUPPLIER_HOSTS.slice(1)).toEqual(OFFICIAL_SUPPLIER_HOSTS);
    for (const word of [...SUPPLIER_NAMES, ...STACK_OFFICE_IDS, ...SUPPLIER_HOSTS]) {
      expect(words.words).toContain(word.toLowerCase());
    }
    expect(words.words.every((word) => word === word.toLowerCase())).toBe(true);
  });

  it("adds the run's own words once, and refuses a word shorter than three characters [X-063 step 1]", () => {
    const own = supplierWords(["XKQ7PL", "xkq7pl", " eJzTd9f3 "]);
    expect(own.words.filter((word) => word === "xkq7pl")).toHaveLength(1);
    expect(own.words).toContain("ejztd9f3");
    expect(wordsIn("Record locator XKQ7PL", own)).toEqual(["XKQ7PL"]);
    // The same text holds no word of the stack's list alone.
    expect(wordsIn("Record locator XKQ7PL")).toEqual([]);
    expect(() => supplierWords(["1A"])).toThrow(/"1a" is shorter than 3 characters/);
  });
});

describe("supplierReferencesOf", () => {
  it("keeps the supplier's order ids and its own records, never the airline's [X-063 step 1]", () => {
    const bookings = [
      {
        id: "bkg_1",
        recordLocator: "QW7RTY",
        originSystemCode: "GDS",
        amadeusOrderId: "eJzTd9f3MjA0",
        supplierOrderRef: "eJzTd9f3MjA0",
      },
      {
        id: "bkg_2",
        recordLocator: null,
        originSystemCode: null,
        amadeusOrderId: null,
        supplierOrderRef: null,
      },
    ];
    const records = [
      // The booking system's own record: its reference and system are the booking's.
      { bookingId: "bkg_1", reference: "QW7RTY", originSystemCode: "GDS", isPrimary: false },
      // An airline's record of the same booking.
      { bookingId: "bkg_1", reference: "IB4X2Z", originSystemCode: "IB", isPrimary: false },
      // A primary record is the supplier's whatever its system; a two-character reference is no word.
      { bookingId: "bkg_2", reference: "PRIM01", originSystemCode: "1A", isPrimary: true },
      { bookingId: "bkg_2", reference: "AB", originSystemCode: "1A", isPrimary: true },
    ];
    expect(supplierReferencesOf(bookings, records)).toEqual(["eJzTd9f3MjA0", "QW7RTY", "PRIM01"]);
    expect(supplierReferencesOf([], [])).toEqual([]);
  });
});

describe("supplierHitsIn", () => {
  it("finds a supplier name in any letter case [X-063 step 1]", () => {
    expect(wordsIn("Booked through Amadeus")).toEqual(["Amadeus"]);
    expect(wordsIn("AMADEUS order")).toEqual(["AMADEUS"]);
    expect(wordsIn("the pkfare wallet, PKFare's balance")).toEqual(["pkfare", "PKFare"]);
  });

  it("finds an office id of the stack, and one of a journey's own connection [X-063 step 1]", () => {
    expect(wordsIn("Office DEV1A0007 queues")).toEqual(["DEV1A0007"]);
    expect(wordsIn("office dev1a0040")).toEqual(["dev1a0040"]);
    expect(wordsIn(`Own office ${DEV_OWN_OFFICE_ID}`)).toEqual([DEV_OWN_OFFICE_ID]);
    // `uniqueOwnTestOfficeId` and `uniqueLiveOfficeId` of support/ota.ts.
    expect(wordsIn("Queue of E2T0A1B2C and E2LFFEE00")).toEqual(["E2T0A1B2C", "E2LFFEE00"]);
    // Inside a longer token it is no office id.
    expect(wordsIn("pay_01JE2T0A1B2C9XYZ")).toEqual([]);
  });

  it("finds a supplier host: the stub's, and the official ones [X-063 step 1]", () => {
    const stub = new URL(AMADEUS_STUB_URL).host;
    expect(wordsIn(`GET http://${stub}/v2/shopping/flight-offers`)).toEqual([stub]);
    // An official host names the supplier: the longest word found at a place is the hit.
    expect(wordsIn("https://test.api.amadeus.com/v1/security")).toEqual(["test.api.amadeus.com"]);
    expect(wordsIn("api.pkfare.com")).toEqual(["api.pkfare.com"]);
  });

  it("answers nothing for a clean text [X-063 step 1]", () => {
    const clean = [
      "Booking VX7K2M9Q · Supply Velexis sup_01JDZ8K3W5Y7A9C1E3G5",
      "Card fee (supplier quote) €1.20 · Record locator None yet",
      "Madrid (MAD) to Paris (CDG), Iberia IB 3402, 12:15",
    ].join("\n");
    expect(supplierHitsIn(clean, "a page", words)).toEqual([]);
    expect(formatHits([])).toBe("no supplier word");
  });

  it("names where and shows an excerpt without a token of a link [X-063 step 1]", () => {
    const text =
      "Confirm at https://demo.ota.example.com/account/verify.html?token=s3cr3tT0k3n&x=1 (Amadeus)";
    const hits = supplierHitsIn(text, "the verification e-mail", words);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.word).toBe("Amadeus");
    expect(hits[0]?.where).toBe("the verification e-mail");
    expect(hits[0]?.excerpt).toContain("(Amadeus)");
    expect(hits[0]?.excerpt).not.toContain("s3cr3tT0k3n");
    expect(formatHits(hits)).toMatch(/^"Amadeus" in the verification e-mail: …/);
  });
});

describe("supplierHitsInJson", () => {
  it("reads the string values only: an Amadeus-named member is no hit, its value is [X-063 step 1]", () => {
    const body = {
      amadeus: null,
      amadeusOrderId: "eJzTd9f3MjA0NNM1sAQAEmwCHw",
      supplierCardFee: { amount: "1.20", currency: "EUR" },
      cardFeeSource: "supplier_quote",
      events: [{ type: "airline.card_fee", note: "fee quoted by AMADEUS" }],
      "a/b~c": "office DEV1A0003",
    };
    const hits = supplierHitsInJson(body, "GET /api/v1/x", words);
    expect(hits.map(({ word, where }) => ({ word, where }))).toEqual([
      { word: "AMADEUS", where: "GET /api/v1/x /events/0/note" },
      { word: "DEV1A0003", where: "GET /api/v1/x /a~1b~0c" },
    ]);
    // The same document as a rendered text (the OTA admin shows payment events as JSON): member names count there.
    expect(wordsIn(JSON.stringify({ amadeusOrderId: null }))).toEqual(["amadeus"]);
  });

  it("answers nothing for a clean answer, and reads a body that is not JSON as a text [X-063 step 1]", () => {
    expect(supplierHitsInJson({ supplyLabel: "Velexis", amadeus: null, n: 3, ok: true }, "a", words)).toEqual(
      [],
    );
    expect(supplierHitsInBody('{"source":"GDS"}', "b", words)).toEqual([]);
    expect(
      supplierHitsInBody("<html>Bad gateway: Amadeus</html>", "c", words).map((hit) => hit.word),
    ).toEqual(["Amadeus"]);
  });
});

/**
 * A one-page PDF as pdfkit writes one: a Type0 font `F1` with a ToUnicode CMap (a `beginbfrange` from glyph 1) and a
 * deflated content stream that shows `text` in two text objects at two heights, glyph codes in hex.
 */
function pdfkitLikePdf(lines: readonly string[]): Buffer {
  const alphabet = [...new Set(lines.join(""))];
  const code = (char: string) => (alphabet.indexOf(char) + 1).toString(16).padStart(4, "0");
  const cmap = [
    "begincmap",
    `1 beginbfchar`,
    ...alphabet.map((char, index) => {
      const unicode = char.codePointAt(0)?.toString(16).padStart(4, "0") ?? "0000";
      return `<${(index + 1).toString(16).padStart(4, "0")}> <${unicode}>`;
    }),
    "endbfchar",
    "endcmap",
  ].join("\n");
  const content = deflateSync(
    Buffer.from(
      lines
        .map(
          (line, index) =>
            `BT\n/F1 12 Tf\n1 0 0 -1 72 ${700 - index * 20} Tm\n[<${[...line].map(code).join("")}> 0] TJ\nET`,
        )
        .join("\n"),
      "latin1",
    ),
  );
  const cmapBytes = Buffer.from(cmap, "latin1");
  const parts: Buffer[] = [
    Buffer.from("%PDF-1.3\n", "latin1"),
    Buffer.from(
      "1 0 obj\n<< /Type /Page /Resources << /Font << /F1 2 0 R >> >> /Contents 4 0 R >>\nendobj\n",
    ),
    Buffer.from("2 0 obj\n<< /Type /Font /Subtype /Type0 /ToUnicode 3 0 R >>\nendobj\n"),
    Buffer.from(`3 0 obj\n<< /Length ${cmapBytes.length} >>\nstream\n`),
    cmapBytes,
    Buffer.from("\nendstream\nendobj\n"),
    Buffer.from(`4 0 obj\n<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`),
    content,
    Buffer.from("\nendstream\nendobj\n%%EOF\n"),
  ];
  return Buffer.concat(parts);
}

describe("pdfText", () => {
  it("reads the text of a PDF written the way pdfkit writes one, a line per height [X-063 step 4]", () => {
    const pdf = pdfkitLikePdf(["Itinerary VX7K2M9Q", "Operated by Iberia"]);
    expect(isPdf(pdf)).toBe(true);
    expect(pdfText(pdf)).toBe("Itinerary VX7K2M9Q\nOperated by Iberia");
    expect(supplierHitsIn(pdfText(pdf), "the itinerary", words)).toEqual([]);
  });

  it("finds a supplier word in a PDF's text, never in its bytes [X-063 step 4]", () => {
    const pdf = pdfkitLikePdf(["Booked on Amadeus office DEV1A0012"]);
    // pdfkit writes glyph codes: the bytes never hold the word itself, only the decoded text does.
    expect(pdf.toString("latin1").toLowerCase()).not.toContain("amadeus");
    expect(wordsIn(pdfText(pdf))).toEqual(["Amadeus", "DEV1A0012"]);
    expect(isPdf(Buffer.from("<html></html>"))).toBe(false);
  });
});
