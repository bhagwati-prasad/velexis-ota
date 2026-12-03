// The scan of every committed PKFare fixture (X-057; plan §4.15, plan key G1-03; the lead's ruling G12): `pnpm test`
// fails when a file under fixtures/ holds an unscrubbed value. A finding names the file, a JSON pointer and a rule,
// never the value. The rules:
//
// - `off-allow-list`: a field of the answer (`body`) that the operation's allow-list (src/scrub.ts) does not keep, and
//   whose value differs from its synthetic value (`syntheticValueOf`).
// - `file-shape`: the file is not a fixture as the recorder writes it: another top-level field than `fixture`,
//   `status`, `durationMs` and `body`, another header field, or a header value the recorder never writes.
// - `key-or-signature`: the shape of a key or a signature: 32 hex digits (the MD5 of the legacy `sign`, PKF-004),
//   64 hex digits (a SHA-256), 43 Base64 characters and `=` (an HMAC-SHA256 of Signature V2, or a 32-byte secret,
//   PKF-005), the string to sign's first line or an `X-PK-` header name.
// - `document-number`: a field named for a travel document (`cardNum` in PKFare's answers) that holds a value, or a
//   passport number in free text, unless it is one of the recorder's synthetic document numbers.
// - `card-number`: a card number, by `holdsCardNumber` of @velexis/logger, the repository's one card detector.
// - `email`: an e-mail address outside example.com (a traveller's contact).
//
// Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change
// it: the rule names, the e-mail rule, and the ids exempt from `key-or-signature` (OPAQUE_ID_KEYS below). 2026-12-02:
// accepted with the owner's go for wave 80.
import { createHash, createHmac } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { holdsCardNumber } from "@velexis/logger";
import { afterEach, describe, expect, it } from "vitest";
import {
  FIXTURE_DIR,
  findOperation,
  PKFARE_SANDBOX_BASE_URL,
  SIGNATURE_MODES,
  type PkfareOperation,
} from "../src/record";
import { ARRAY_TOKEN, isAllowed, syntheticValueOf, type PathToken } from "../src/scrub";

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

type ScanRule =
  "off-allow-list" | "file-shape" | "key-or-signature" | "document-number" | "card-number" | "email";

/** One finding: which file, where (a JSON pointer) and which rule; never the value. */
interface ScanFinding {
  /** The fixture file, relative to the scanned folder, with `/` between folder and file. */
  readonly file: string;
  readonly pointer: string;
  readonly rule: ScanRule;
}

// ---- What the recorder writes (tools/pkfare-stub/src/record.ts) ------------------------------------------------

/** The top-level fields of a fixture file, in the recorder's order. */
const FILE_FIELDS = ["fixture", "status", "durationMs", "body"];
/** The header fields, in the recorder's order. */
const HEADER_FIELDS = [
  "operation",
  "scenario",
  "source",
  "date",
  "scrubbed",
  "path",
  "signature",
  "description",
];
/** The paths the recorder sends to: `/json/` and plain segments (its RECORD_PATH). */
const RECORD_PATH = /^\/json(?:\/[A-Za-z0-9_]+)+$/;
/** A scenario, which is the file name: lower-case words joined by hyphens (its SCENARIO_NAME). */
const SCENARIO_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SANDBOX_HOST = new URL(PKFARE_SANDBOX_BASE_URL).host;

/** The header's description, as the recorder writes it. */
const recordedDescription = (operation: PkfareOperation, path: string): string =>
  `Recorded with ${operation} (POST ${path}) from ${SANDBOX_HOST} and scrubbed by the allow-list of src/scrub.ts.`;

// ---- The shapes ----------------------------------------------------------------------------------------------------

/** 32 or 64 hex digits standing alone: the legacy `sign` (an MD5) or a SHA-256. */
const HEX_DIGEST = /(?<![0-9A-Fa-f])(?:[0-9A-Fa-f]{32}|[0-9A-Fa-f]{64})(?![0-9A-Fa-f])/;
/** 43 Base64 characters and `=`, standing alone: 32 bytes in Base64, the size of an HMAC-SHA256 or of a V2 secret. */
const BASE64_32_BYTES = /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{43}=(?![A-Za-z0-9+/=])/;
/** The first line of Signature V2's string to sign, and its header names (PKF-005). */
const SIGNATURE_V2_TEXT = /PK2-HMAC-SHA256|X-PK-[A-Za-z]/i;

/**
 * PKFare's own opaque ids, which the allow-lists keep and which PKFare writes as 32 hex digits (its samples of
 * `solutionKey`, `solutionId`, `shoppingKey` and `ancillaryKey`): `key-or-signature` does not apply to them.
 */
const OPAQUE_ID_KEYS = new Set([
  "solutionId",
  "solutionKey",
  "searchKey",
  "shoppingKey",
  "ancillaryKey",
  "segmentKey",
]);

/** A field that holds a travel document's number: PKFare's `cardNum` (with `cardType`), and the usual other names. */
const DOCUMENT_FIELD =
  /^(?:card(?:Num|No|Number)|passport(?:No|Num|Number)?|doc(?:ument)?(?:No|Num|Number)|id(?:Card)?(?:No|Num|Number)|cert(?:ificate)?(?:No|Num|Number))$/i;
/** A passport number in free text, after a keyword (`PASSPORT NO …`), or the number of an SSR DOCS text. */
const PASSPORT_TEXT =
  /\b(?:PASSPORT|PASSEPORT|PASAPORTE|PSPT|PPT)\b[^A-Za-z0-9]{0,4}(?:(?:NO|NBR|NUM|NUMBER)\b[^A-Za-z0-9]{0,4})?((?=[A-Za-z]*\d)[A-Za-z0-9]{6,12})\b|\b[PI]\/[A-Za-z]{2,3}\/((?=[A-Za-z]*\d)[A-Za-z0-9]{5,15})\//gi;
/** The recorder's synthetic document numbers: `X`, the traveller set (1 to 9) and seven digits (syntheticTraveller). */
const SYNTHETIC_DOCUMENT = /^X[1-9]\d{7}$/;
/** An e-mail address; only example.com is synthetic (the recorder's contact is bookings@example.com). */
const EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
const SYNTHETIC_EMAIL_DOMAIN = "example.com";

/** The free-text rules that `text` breaks (a value or a key). */
function textRules(text: string, opaqueId: boolean): ScanRule[] {
  const rules: ScanRule[] = [];
  if (!opaqueId && (HEX_DIGEST.test(text) || BASE64_32_BYTES.test(text) || SIGNATURE_V2_TEXT.test(text))) {
    rules.push("key-or-signature");
  }
  for (const match of text.matchAll(PASSPORT_TEXT)) {
    const number = match[1] ?? match[2] ?? "";
    if (!SYNTHETIC_DOCUMENT.test(number.toUpperCase())) {
      rules.push("document-number");
      break;
    }
  }
  if (holdsCardNumber(text)) {
    rules.push("card-number");
  }
  for (const match of text.matchAll(EMAIL)) {
    if ((match[1] ?? "").toLowerCase() !== SYNTHETIC_EMAIL_DOMAIN) {
      rules.push("email");
      break;
    }
  }
  return rules;
}

const pointerToken = (token: string): string => token.replace(/~/g, "~0").replace(/\//g, "~1");

class FixtureScan {
  readonly findings: ScanFinding[] = [];
  readonly #seen = new Set<string>();

  constructor(readonly file: string) {}

  add(pointer: string, rule: ScanRule): void {
    const where = pointer === "" ? "/" : pointer;
    const key = `${where}\u0000${rule}`;
    if (!this.#seen.has(key)) {
      this.#seen.add(key);
      this.findings.push({ file: this.file, pointer: where, rule });
    }
  }

  /**
   * Every value and key of `value`, by the text rules; within `body`, every leaf by the allow-list of `operation`
   * (`undefined` when the folder names no operation: then no field is on a list) and every document field.
   */
  walk(
    value: unknown,
    pointer: string,
    path: readonly PathToken[] | undefined,
    operation: PkfareOperation | undefined,
    key: string | undefined,
  ): void {
    if (Array.isArray(value)) {
      const itemPath = path === undefined ? undefined : [...path, ARRAY_TOKEN];
      value.forEach((item: unknown, index) =>
        this.walk(item, `${pointer}/${index}`, itemPath, operation, key),
      );
      return;
    }
    if (isRecord(value)) {
      Object.entries(value).forEach(([childKey, child], index) => {
        // A key that breaks a rule is named by its position, so that no finding quotes it.
        const keyRules = textRules(childKey, false);
        const childPointer = `${pointer}/${keyRules.length === 0 ? pointerToken(childKey) : `<key ${index}>`}`;
        for (const rule of keyRules) {
          this.add(`${childPointer} (the key)`, rule);
        }
        const childPath = path === undefined ? undefined : [...path, childKey];
        this.walk(child, childPointer, childPath, operation, childKey);
      });
      return;
    }
    if (typeof value === "string" || typeof value === "number") {
      for (const rule of textRules(String(value), key !== undefined && OPAQUE_ID_KEYS.has(key))) {
        this.add(pointer, rule);
      }
    }
    if (path === undefined) {
      return;
    }
    const allowed = operation !== undefined && isAllowed(operation, path);
    if (!allowed && !Object.is(value, syntheticValueOf(value))) {
      this.add(pointer, "off-allow-list");
    }
    if (
      key !== undefined &&
      DOCUMENT_FIELD.test(key) &&
      typeof value === "string" &&
      value !== "" &&
      value !== syntheticValueOf(value) &&
      !SYNTHETIC_DOCUMENT.test(value.toUpperCase())
    ) {
      this.add(pointer, "document-number");
    }
  }

  /** The file's own fields: what the recorder writes and nothing else. */
  shape(fixture: unknown, folder: string, scenario: string): PkfareOperation | undefined {
    if (!isRecord(fixture)) {
      this.add("", "file-shape");
      return undefined;
    }
    for (const field of Object.keys(fixture)) {
      if (!FILE_FIELDS.includes(field)) {
        this.add(`/${pointerToken(field)}`, "file-shape");
      }
    }
    if (!Number.isInteger(fixture["status"])) {
      this.add("/status", "file-shape");
    }
    if (!Number.isInteger(fixture["durationMs"])) {
      this.add("/durationMs", "file-shape");
    }
    if (!("body" in fixture)) {
      this.add("/body", "file-shape");
    }
    let operation: PkfareOperation | undefined;
    try {
      operation = findOperation(folder);
    } catch {
      this.add("", "file-shape");
    }
    const header = fixture["fixture"];
    if (!isRecord(header)) {
      this.add("/fixture", "file-shape");
      return operation;
    }
    for (const field of Object.keys(header)) {
      if (!HEADER_FIELDS.includes(field)) {
        this.add(`/fixture/${pointerToken(field)}`, "file-shape");
      }
    }
    const path = header["path"];
    const checks: readonly [string, boolean][] = [
      ["operation", header["operation"] === folder],
      ["scenario", header["scenario"] === scenario && SCENARIO_NAME.test(scenario)],
      ["source", header["source"] === "recorded"],
      ["date", typeof header["date"] === "string" && ISO_DATE.test(header["date"])],
      ["scrubbed", header["scrubbed"] === true],
      ["path", typeof path === "string" && RECORD_PATH.test(path)],
      ["signature", SIGNATURE_MODES.some((mode) => mode === header["signature"])],
      [
        "description",
        operation !== undefined &&
          typeof path === "string" &&
          header["description"] === recordedDescription(operation, path),
      ],
    ];
    for (const [field, ok] of checks) {
      if (!ok) {
        this.add(`/fixture/${field}`, "file-shape");
      }
    }
    return operation;
  }
}

/** The scan of one fixture file: `file` is its path below the fixtures folder, `text` its content. */
function scanFixture(file: string, text: string): ScanFinding[] {
  const scan = new FixtureScan(file);
  let fixture: unknown;
  try {
    fixture = JSON.parse(text) as unknown;
  } catch {
    scan.add("", "file-shape");
    return scan.findings;
  }
  const folder = dirname(file);
  const operation = scan.shape(fixture, folder, basename(file, ".json"));
  if (isRecord(fixture)) {
    for (const [field, value] of Object.entries(fixture)) {
      const pointer = `/${pointerToken(field)}`;
      if (field === "body") {
        scan.walk(value, pointer, [], operation, undefined);
      } else {
        scan.walk(value, pointer, undefined, operation, field);
      }
    }
  }
  return scan.findings;
}

/** Every fixture file under `dir` (every `.json` file but the manifest), as `folder/file.json`, sorted. */
function fixtureFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((path) => path.split(sep).join("/"))
    .filter((path) => path.endsWith(".json") && path !== "manifest.json")
    .sort();
}

/** The scan of every fixture under `dir`. */
function scanFixtureDir(dir: string): ScanFinding[] {
  return fixtureFiles(dir).flatMap((file) => scanFixture(file, readFileSync(join(dir, file), "utf8")));
}

// ---- Copies with planted values ------------------------------------------------------------------------------------

const copies: string[] = [];

/** A copy of the committed fixtures folder in a temporary directory. */
function copyFixtures(): string {
  const dir = mkdtempSync(join(tmpdir(), "pkfare-stub-fixtures-"));
  copies.push(dir);
  cpSync(FIXTURE_DIR, dir, { recursive: true });
  return dir;
}

/** Rewrites one fixture of a copy as the recorder would write it, after `edit`. */
function editFixture(
  dir: string,
  file: string,
  edit: (fixture: JsonObject & { body: JsonObject }) => void,
): void {
  const path = join(dir, file);
  const fixture = JSON.parse(readFileSync(path, "utf8")) as JsonObject & { body: JsonObject };
  edit(fixture);
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
}

afterEach(() => {
  for (const dir of copies.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const SHOPPING = "shopping/supplier-offline.json";
const WALLET = "wallet-balance/wallet-not-activated.json";

// Made-up values in the shapes the rules look for. None is a credential, a traveller's or a card holder's.
const MADE_UP_SIGN = createHash("md5").update("made-up-partner-id").update("made-up-key").digest("hex");
const MADE_UP_V2_SIGNATURE = createHmac("sha256", "made-up-secret")
  .update("made-up-string-to-sign")
  .digest("base64");
const MADE_UP_BODY_HASH = createHash("sha256").update("made-up-body").digest("hex");
/** Stripe's public test card: it passes the Luhn check, as a real card number would. */
const TEST_CARD = "4242424242424242";
const PASSPORT_NUMBER = "512345678";
/** A contact off example.com, on another reserved domain (RFC 2606), so that no real address is in the code. */
const REAL_LOOKING_EMAIL = "jules.martin@example.net";

/** Every value planted in a test, which no finding may quote. */
const PLANTED = [
  MADE_UP_SIGN,
  MADE_UP_V2_SIGNATURE,
  MADE_UP_BODY_HASH,
  TEST_CARD,
  PASSPORT_NUMBER,
  "jules.martin",
];

function expectNoValueQuoted(findings: readonly ScanFinding[]): void {
  const report = JSON.stringify(findings);
  for (const value of PLANTED) {
    expect(report).not.toContain(value);
  }
}

describe("fixture scan", () => {
  it("passes on every committed fixture [X-057 AC2, AC4]", () => {
    const files = fixtureFiles(FIXTURE_DIR);
    expect(files).toEqual([SHOPPING, WALLET]);
    expect(scanFixtureDir(FIXTURE_DIR)).toEqual([]);
  });

  it("fails on a copy with a field off the allow-list that is not its synthetic value [X-057 AC2]", () => {
    const dir = copyFixtures();
    expect(scanFixtureDir(dir)).toEqual([]);

    editFixture(dir, SHOPPING, (fixture) => {
      fixture.body["data"] = {
        // airline and flightNum are on Shopping's list of a segment; pnr and passengerName are on no list.
        segments: [{ airline: "AK", flightNum: "AK0001", pnr: "MADEUP", passengerName: "JULES MARTIN" }],
        // Off the list but synthetic: the scrubber's own values pass.
        contact: { email: "scrubbed", mobile: "", count: 0, verified: false, note: null },
      };
    });

    const findings = scanFixtureDir(dir);
    expect(findings).toEqual([
      { file: SHOPPING, pointer: "/body/data/segments/0/pnr", rule: "off-allow-list" },
      { file: SHOPPING, pointer: "/body/data/segments/0/passengerName", rule: "off-allow-list" },
    ]);
  });

  it("fails on the shape of a key or a signature, wherever it is [X-057 AC2, AC4]", () => {
    const dir = copyFixtures();
    editFixture(dir, WALLET, (fixture) => {
      // errorMsg is on every list, so only the shape rule can find what it echoes.
      fixture.body["errorMsg"] = `illegal sign ${MADE_UP_SIGN}`;
    });
    editFixture(dir, SHOPPING, (fixture) => {
      fixture.body["errorMsg"] = MADE_UP_V2_SIGNATURE;
      const header = fixture["fixture"] as JsonObject;
      header["description"] = `${String(header["description"])} ${MADE_UP_BODY_HASH}`;
    });

    const findings = scanFixtureDir(dir);
    expect(findings).toEqual([
      { file: SHOPPING, pointer: "/fixture/description", rule: "file-shape" },
      { file: SHOPPING, pointer: "/fixture/description", rule: "key-or-signature" },
      { file: SHOPPING, pointer: "/body/errorMsg", rule: "key-or-signature" },
      { file: WALLET, pointer: "/body/errorMsg", rule: "key-or-signature" },
    ]);
    expectNoValueQuoted(findings);
  });

  it("finds each shape alone, and leaves PKFare's own 32-digit ids alone", () => {
    const shapes: readonly [string, string][] = [
      ["the legacy sign", MADE_UP_SIGN],
      ["the legacy sign in upper case", MADE_UP_SIGN.toUpperCase()],
      ["a Signature V2 signature", MADE_UP_V2_SIGNATURE],
      ["a SHA-256 of the body", MADE_UP_BODY_HASH],
      ["the string to sign", "PK2-HMAC-SHA256\n/json/shoppingV10"],
      ["a header name", "X-PK-Signature missing"],
    ];
    for (const [what, value] of shapes) {
      expect(scanFixture(WALLET, JSON.stringify(walletWith({ errorMsg: value }))), what).toEqual([
        { file: WALLET, pointer: "/body/errorMsg", rule: "key-or-signature" },
      ]);
    }
    const offer = {
      errorCode: "0",
      errorMsg: "ok",
      data: {
        shoppingKey: MADE_UP_SIGN,
        solutions: [{ solutionId: MADE_UP_SIGN, solutionKey: MADE_UP_SIGN }],
      },
    };
    expect(scanFixture(SHOPPING, JSON.stringify(shoppingWith(offer)))).toEqual([]);
    // A fare basis or a flight number is no digest: too short.
    expect(scanFixture(WALLET, JSON.stringify(walletWith({ errorMsg: "YLOWAK AK0001 20270216" })))).toEqual(
      [],
    );
  });

  it("fails on a document number in a document field or in free text, unless it is synthetic [X-057 AC2, AC4]", () => {
    const dir = copyFixtures();
    editFixture(dir, SHOPPING, (fixture) => {
      fixture.body["errorMsg"] = `PASSPORT NO ${PASSPORT_NUMBER} refused`;
      fixture.body["data"] = { passengers: [{ cardType: "P", cardNum: `XN${PASSPORT_NUMBER}` }] };
    });

    const findings = scanFixtureDir(dir);
    expect(findings).toEqual([
      { file: SHOPPING, pointer: "/body/errorMsg", rule: "document-number" },
      { file: SHOPPING, pointer: "/body/data/passengers/0/cardType", rule: "off-allow-list" },
      { file: SHOPPING, pointer: "/body/data/passengers/0/cardNum", rule: "off-allow-list" },
      { file: SHOPPING, pointer: "/body/data/passengers/0/cardNum", rule: "document-number" },
    ]);
    expectNoValueQuoted(findings);

    // The recorder's synthetic numbers and its scrubbed values pass.
    expect(
      scanFixture(
        SHOPPING,
        JSON.stringify(shoppingWith({ errorMsg: "PASSPORT NO X10000001", data: { cardNum: "scrubbed" } })),
      ),
    ).toEqual([]);
    expect(
      scanFixture(SHOPPING, JSON.stringify(shoppingWith({ errorMsg: "P/GBR/512345678/GBR/16JAN82/M" }))),
    ).toEqual([{ file: SHOPPING, pointer: "/body/errorMsg", rule: "document-number" }]);
  });

  it("fails on a card number (holdsCardNumber of @velexis/logger) in a value, a number or a key [X-057 AC2, AC4]", () => {
    const dir = copyFixtures();
    editFixture(dir, WALLET, (fixture) => {
      fixture.body["errorMsg"] = "paid with 4242 4242 4242 4242";
    });
    editFixture(dir, SHOPPING, (fixture) => {
      fixture.body["data"] = { [TEST_CARD]: 1, amount: Number(TEST_CARD) };
    });

    const findings = scanFixtureDir(dir);
    expect(findings).toEqual([
      { file: SHOPPING, pointer: "/body/data/<key 0> (the key)", rule: "card-number" },
      { file: SHOPPING, pointer: "/body/data/<key 0>", rule: "off-allow-list" },
      { file: SHOPPING, pointer: "/body/data/amount", rule: "card-number" },
      { file: SHOPPING, pointer: "/body/data/amount", rule: "off-allow-list" },
      { file: WALLET, pointer: "/body/errorMsg", rule: "card-number" },
    ]);
    expectNoValueQuoted(findings);
  });

  it("fails on an e-mail address outside example.com", () => {
    expect(
      scanFixture(WALLET, JSON.stringify(walletWith({ errorMsg: `sent to ${REAL_LOOKING_EMAIL}` }))),
    ).toEqual([{ file: WALLET, pointer: "/body/errorMsg", rule: "email" }]);
    expect(
      scanFixture(WALLET, JSON.stringify(walletWith({ errorMsg: "sent to bookings@example.com" }))),
    ).toEqual([]);
  });

  it("fails on a file the recorder would not write: another field, another header, another folder", () => {
    const dir = copyFixtures();
    editFixture(dir, WALLET, (fixture) => {
      fixture["request"] = { partnerId: "scrubbed" };
      const header = fixture["fixture"] as JsonObject;
      header["scrubbed"] = false;
      header["operation"] = "shopping";
      header["signature"] = "none";
      header["partnerId"] = "scrubbed";
    });
    mkdirSync(join(dir, "search"));
    cpSync(join(dir, SHOPPING), join(dir, "search", "supplier-offline.json"));

    const findings = scanFixtureDir(dir);
    expect(findings).toEqual([
      { file: "search/supplier-offline.json", pointer: "/", rule: "file-shape" },
      { file: "search/supplier-offline.json", pointer: "/fixture/operation", rule: "file-shape" },
      { file: "search/supplier-offline.json", pointer: "/fixture/description", rule: "file-shape" },
      // A folder that names no operation keeps no field: errorCode and errorMsg count as unscrubbed.
      { file: "search/supplier-offline.json", pointer: "/body/errorCode", rule: "off-allow-list" },
      { file: "search/supplier-offline.json", pointer: "/body/errorMsg", rule: "off-allow-list" },
      { file: WALLET, pointer: "/request", rule: "file-shape" },
      { file: WALLET, pointer: "/fixture/partnerId", rule: "file-shape" },
      { file: WALLET, pointer: "/fixture/operation", rule: "file-shape" },
      { file: WALLET, pointer: "/fixture/scrubbed", rule: "file-shape" },
      { file: WALLET, pointer: "/fixture/signature", rule: "file-shape" },
    ]);

    writeFileSync(join(dir, WALLET), "{ not json");
    expect(scanFixtureDir(dir).filter((finding) => finding.file === WALLET)).toEqual([
      { file: WALLET, pointer: "/", rule: "file-shape" },
    ]);
  });
});

/** A WalletBalance fixture as the recorder writes it, around `body`. */
function walletWith(body: JsonObject): JsonObject {
  return fixtureAround(
    "wallet-balance",
    "wallet-not-activated",
    "WalletBalance",
    "/json/walletBalance",
    body,
  );
}

/** A Shopping fixture as the recorder writes it, around `body`. */
function shoppingWith(body: JsonObject): JsonObject {
  return fixtureAround("shopping", "supplier-offline", "Shopping", "/json/shoppingV10", body);
}

function fixtureAround(
  folder: string,
  scenario: string,
  operation: PkfareOperation,
  path: string,
  body: JsonObject,
): JsonObject {
  return {
    fixture: {
      operation: folder,
      scenario,
      source: "recorded",
      date: "2026-12-02",
      scrubbed: true,
      path,
      signature: "legacy",
      description: recordedDescription(operation, path),
    },
    status: 200,
    durationMs: 1,
    body,
  };
}
