// The documented answers of the PKFare fake (X-076; ADR-0015's exception of 2026-12-30): the files of src/documented/,
// written by hand from PKFare's own pages for the wallet that PKFare's sandbox could not show (the owner's word of
// 2026-12-30: "Implement the wallet apis and assume them to be correct for now. I'd recheck them after I move on to
// product."). `pnpm test` fails when a file there has no manifest entry, when a header is not marked as documentation
// or does not name the page and lines it was written from, when a body holds a member the page does not name or a
// value that is neither a value the page states nor one of the fake's own, when a body is no fixed point of the
// recorder's scrub, when a recording of the same manifest entry stands beside a documented file (the guard: the lead's
// records step then deletes the documented file), and when a file holds a card number, a key, a signature, an e-mail
// address or an order number.
//
// It reads only files of this package (the lead's ruling C6): the documented folder, the fixtures folder and temporary
// copies of them. It never reads PKFare's pages under docs/pkfare/, which are reference material, never edited (the
// facts file's rule 5): it checks the form of each `doc` citation and the body's members against a table written from
// the page, and the review and the audit read the cited lines by hand.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { holdsCardNumber } from "@velexis/logger";
import { afterEach, describe, expect, it } from "vitest";
import { DOCUMENTED_DIR, loadDocumentedSet } from "../src/documented";
import { createPkfareFake, type PkfareFake } from "../src/fake";
import { loadFixtureSet, type FixtureSet, type RecordedFixture } from "../src/fixture-set";
import { FIXTURE_DIR, findOperation, PKFARE_OPERATIONS, type PkfareOperation } from "../src/record";
import { scrubAnswer } from "../src/scrub";
import { fakeAuthentication, FAKE_PARTNER_ID, FAKE_PARTNER_KEY } from "../src/sign-check";

type Json = Record<string, unknown>;

const MANIFEST = "manifest.json";
/** The files of the documented folder that are not documented answers. */
const NOT_ANSWERS = new Set([MANIFEST, "README.md"]);

/** A header's members, in the order the files write them (X-076 step 3): no `signature`, which nothing signed. */
const HEADER_MEMBERS = ["operation", "scenario", "source", "date", "scrubbed", "path", "doc", "description"];
/** A file's members: no `durationMs`, since nothing was timed. */
const FILE_MEMBERS = ["fixture", "status", "body"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A `doc` citation: a page of PKFare's API reference, then its lines (numbers and ranges joined by ", "). */
const DOC_CITATION = /^docs\/pkfare\/API Docs\/API Reference\/[^:]+\.md:\d+(?:-\d+)?(?:, \d+(?:-\d+)?)*$/;

/**
 * The members that PKFare's page names for the answer of each operation, written from the page by hand (member names
 * are the pages' contract, not sample values); the review checks this table against the cited lines by reading.
 * WalletBalance: `WalletBalance.md:73-133` (errorCode, errorMsg, data, mainWallet and its nine required members).
 * Ticketing's refusal: `Ticketing.md:196-201` (the error schema's errorCode and errorMsg).
 */
const PAGE_MEMBERS: Readonly<Partial<Record<PkfareOperation, readonly string[]>>> = {
  WalletBalance: [
    "errorCode",
    "errorMsg",
    "data",
    "mainWallet",
    "buyerCode",
    "currency",
    "accountStatus",
    "availableBalance",
    "withdrawableBalance",
    "cashBalance",
    "creditBalance",
    "temporaryCreditBalance",
    "depositBalance",
  ],
  Ticketing: ["errorCode", "errorMsg"],
};

/**
 * The only leaf values a body may hold, so that no sample value of a page can be in one. Stated by the pages: the
 * codes and messages of their error tables (`WalletBalance.md:25`, `Ticketing.md:64`) and the status enumeration
 * (`WalletBalance.md:95`); the recorder's synthetic value of a string off its allow-list (src/scrub.ts) and 0. The
 * fake's own: the currency of the recorded set's prices (PKF-056) and a balance with cents, which a test replaces.
 */
const STATED_VALUES: readonly unknown[] = ["0", "ok", "B022", "Ticketing failed", "VALID", "scrubbed", 0];
const FAKE_VALUES: readonly unknown[] = ["USD", 2500.75];

const readJson = (file: string): Json => JSON.parse(readFileSync(file, "utf8")) as Json;

/** Every file under `dir`, as a path relative to it with `/` between folders. */
function filesOf(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
}

interface DocumentedEntry {
  readonly file: string;
  readonly operation: string;
  readonly doc: string;
  readonly standsFor: string;
  readonly date: string;
}

const entriesOf = (documentedDir: string): DocumentedEntry[] =>
  readJson(join(documentedDir, MANIFEST))["fixtures"] as DocumentedEntry[];

/** Every key of `value`, at any depth. */
function keysOf(value: unknown, keys: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach((item: unknown) => keysOf(item, keys));
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      keys.push(key);
      keysOf(item, keys);
    }
  }
  return keys;
}

/** Every leaf value of `value`. */
function leavesOf(value: unknown, leaves: unknown[] = []): unknown[] {
  if (Array.isArray(value)) {
    value.forEach((item: unknown) => leavesOf(item, leaves));
  } else if (value !== null && typeof value === "object") {
    Object.values(value).forEach((item: unknown) => leavesOf(item, leaves));
  } else {
    leaves.push(value);
  }
  return leaves;
}

/**
 * The guard (X-076 Acceptance 6 (f)): what keeps the documented files from standing beside a recording. Keyed by the
 * manifest entry that a documented file stands for (`standsFor`), never by operation, since the recorded set holds
 * WalletBalance's B207 and Ticketing's successes beside the documented files by design. Each problem names the
 * documented file to delete and who deletes it.
 */
function documentedProblems(documentedDir: string, fixtureDir: string): string[] {
  const recorded = readJson(join(fixtureDir, MANIFEST));
  const fixtures = recorded["fixtures"] as { readonly file: string; readonly entry: string | null }[];
  const missing = new Set((recorded["missing"] as { readonly entry: string }[]).map((item) => item.entry));
  const problems: string[] = [];
  for (const entry of entriesOf(documentedDir)) {
    const remedy = `delete src/documented/${entry.file} and its manifest entry (the lead's records step)`;
    if (!missing.has(entry.standsFor)) {
      problems.push(
        `${entry.file}: it stands for "${entry.standsFor}", which fixtures/${MANIFEST} does not list as missing; ${remedy}`,
      );
    }
    for (const fixture of fixtures.filter((item) => item.entry === entry.standsFor)) {
      problems.push(`${entry.file}: fixtures/${fixture.file} records "${entry.standsFor}"; ${remedy}`);
    }
    if (existsSync(join(fixtureDir, entry.file)) || fixtures.some((item) => item.file === entry.file)) {
      problems.push(
        `${entry.file}: fixtures/${entry.file} is a recorded file of the same folder and scenario; ${remedy}`,
      );
    }
  }
  return problems;
}

// ---- The scan's shapes: those of test/fixtures-scan.test.ts (its lines 85-89, 138-139 and 154), restated here --------

/** 32 or 64 hex digits standing alone: the legacy `sign` (an MD5) or a SHA-256. */
const HEX_DIGEST = /(?<![0-9A-Fa-f])(?:[0-9A-Fa-f]{32}|[0-9A-Fa-f]{64})(?![0-9A-Fa-f])/;
/** 43 Base64 characters and `=`, standing alone: 32 bytes in Base64, the size of an HMAC-SHA256 or of a V2 secret. */
const BASE64_32_BYTES = /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{43}=(?![A-Za-z0-9+/=])/;
/** The first line of Signature V2's string to sign, and its header names (PKF-005). */
const SIGNATURE_V2_TEXT = /PK2-HMAC-SHA256|X-PK-[A-Za-z]/i;
/** An e-mail address; only example.com is synthetic (the recorder's contact is bookings@example.com). */
const EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
const SYNTHETIC_EMAIL_DOMAIN = "example.com";
/** A run of 13 or more digits: an order number (PKFare's are 16 to 18 digits), which the fake's request log masks. */
const DIGIT_RUN = /\d{13,}/;
/** The fake's own partner id, key and sign (src/sign-check.ts), which no answer may hold. */
const FAKE_CREDENTIALS = [FAKE_PARTNER_ID, FAKE_PARTNER_KEY, fakeAuthentication().sign];

type ScanRule = "card-number" | "key-or-signature" | "email" | "digit-run" | "fake-credential";

/** A finding names the file, the line and the rules broken there, never the value. */
interface ScanFinding {
  readonly file: string;
  readonly line: number;
  readonly rules: readonly ScanRule[];
}

/** The rules that `text`, one line of a file, breaks. */
function rulesOf(text: string): ScanRule[] {
  const rules: ScanRule[] = [];
  if (holdsCardNumber(text)) {
    rules.push("card-number");
  }
  if (HEX_DIGEST.test(text) || BASE64_32_BYTES.test(text) || SIGNATURE_V2_TEXT.test(text)) {
    rules.push("key-or-signature");
  }
  if ([...text.matchAll(EMAIL)].some((match) => (match[1] ?? "").toLowerCase() !== SYNTHETIC_EMAIL_DOMAIN)) {
    rules.push("email");
  }
  if (DIGIT_RUN.test(text)) {
    rules.push("digit-run");
  }
  if (FAKE_CREDENTIALS.some((value) => text.includes(value))) {
    rules.push("fake-credential");
  }
  return rules;
}

/** The secret scan of the documented set (X-076 Acceptance 6 (g)): every line of every file of `documentedDir`. */
function documentedFindings(documentedDir: string): ScanFinding[] {
  const findings: ScanFinding[] = [];
  for (const file of filesOf(documentedDir)) {
    readFileSync(join(documentedDir, file), "utf8")
      .split("\n")
      .forEach((text, index) => {
        const rules = rulesOf(text);
        if (rules.length > 0) {
          findings.push({ file, line: index + 1, rules });
        }
      });
  }
  return findings;
}

// ---- Temporary copies ------------------------------------------------------------------------------------------

const copies: string[] = [];

function copyOf(dir: string, name: string): string {
  const copy = mkdtempSync(join(tmpdir(), `pkfare-stub-${name}-`));
  copies.push(copy);
  cpSync(dir, copy, { recursive: true });
  return copy;
}

/** A copy of `dir` whose JSON file `file` was changed by `change`. */
function copyWith(dir: string, name: string, file: string, change: (json: Json) => void): string {
  const copy = copyOf(dir, name);
  const json = readJson(join(copy, file));
  change(json);
  writeFileSync(join(copy, file), `${JSON.stringify(json, null, 2)}\n`);
  return copy;
}

const fakes: PkfareFake[] = [];

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
  for (const dir of copies.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const WALLET = "wallet-balance/main-wallet.json";
const B022 = "ticketing/balance-not-enough.json";

describe("the documented set of src/documented/ (X-076 step 3)", () => {
  it("[X-076 AC6 (a)] every documented answer has exactly one manifest entry, and every entry names a file of the folder", () => {
    const files = filesOf(DOCUMENTED_DIR).filter((file) => !NOT_ANSWERS.has(file));
    expect(files).toEqual([B022, WALLET]);
    const listed = entriesOf(DOCUMENTED_DIR).map((entry) => entry.file);
    expect([...listed].sort()).toEqual(files);
    expect(new Set(listed).size).toBe(listed.length);
    expect(filesOf(DOCUMENTED_DIR)).toEqual([MANIFEST, "README.md", B022, WALLET].sort());
  });

  it("[X-076 AC6 (b)] each header is marked as documentation, with exactly its members, its folder, scenario and path, and says it was written by hand and assumed correct", () => {
    for (const entry of entriesOf(DOCUMENTED_DIR)) {
      const file = readJson(join(DOCUMENTED_DIR, entry.file));
      const header = file["fixture"] as Json;
      const [folder = "", name = ""] = entry.file.split("/");
      const operation = findOperation(folder);
      expect(Object.keys(file), entry.file).toEqual(FILE_MEMBERS);
      expect(Object.keys(header), entry.file).toEqual(HEADER_MEMBERS);
      expect(header).not.toHaveProperty("signature");
      expect(file).not.toHaveProperty("durationMs");
      expect(entry.operation).toBe(operation);
      expect(header["operation"]).toBe(PKFARE_OPERATIONS[operation].folder);
      expect(header["scenario"]).toBe(name.replace(/\.json$/, ""));
      expect(header["source"]).toBe("documentation");
      expect(header["scrubbed"]).toBe(true);
      expect(header["path"]).toBe(PKFARE_OPERATIONS[operation].path);
      expect(header["date"]).toMatch(ISO_DATE);
      expect(header["date"]).toBe(entry.date);
      expect(file["status"]).toBe(200);
      const description = String(header["description"]);
      expect(description.startsWith("Written by hand from PKFare's page"), entry.file).toBe(true);
      expect(description).toContain("not recorded");
      expect(description).toContain("Assumed correct");
    }
  });

  it("[X-076 AC6 (c)] each file cites its page and lines in the form docs/pkfare/API Docs/API Reference/<page>.md:<lines>, and its body holds only members the page names", () => {
    for (const entry of entriesOf(DOCUMENTED_DIR)) {
      const file = readJson(join(DOCUMENTED_DIR, entry.file));
      const header = file["fixture"] as Json;
      const doc = String(header["doc"]);
      expect(doc, entry.file).toMatch(DOC_CITATION);
      expect(doc).toBe(entry.doc);
      expect(String(header["description"])).toContain(basename(doc.slice(0, doc.indexOf(":"))));
      const members = PAGE_MEMBERS[entry.operation as PkfareOperation];
      expect(members, entry.operation).toBeDefined();
      for (const key of keysOf(file["body"])) {
        expect(members, `${entry.file}: ${key}`).toContain(key);
      }
    }
    expect(readJson(join(DOCUMENTED_DIR, WALLET))["fixture"]).toMatchObject({
      doc: "docs/pkfare/API Docs/API Reference/Air ticket booking APIs/WalletBalance.md:21-26, 66-135, 183-198",
    });
    expect(readJson(join(DOCUMENTED_DIR, B022))["fixture"]).toMatchObject({
      doc: "docs/pkfare/API Docs/API Reference/Air ticket booking APIs/Ticketing.md:64, 190-207",
    });
  });

  it("[X-076 AC6 (d)] every value of a body is one the page states or one of the fake's own, never a sample value of a page", () => {
    for (const entry of entriesOf(DOCUMENTED_DIR)) {
      const body = readJson(join(DOCUMENTED_DIR, entry.file))["body"];
      for (const leaf of leavesOf(body)) {
        expect([...STATED_VALUES, ...FAKE_VALUES], `${entry.file}: ${String(leaf)}`).toContain(leaf);
      }
    }
    expect(readJson(join(DOCUMENTED_DIR, B022))["body"]).toEqual({
      errorCode: "B022",
      errorMsg: "Ticketing failed",
    });
  });

  it("[X-076 AC6 (e)] each body is a fixed point of the recorder's scrub: it holds nothing that the allow-list would replace", () => {
    for (const entry of entriesOf(DOCUMENTED_DIR)) {
      const body = readJson(join(DOCUMENTED_DIR, entry.file))["body"];
      expect(scrubAnswer(entry.operation as PkfareOperation, body).value, entry.file).toEqual(body);
    }
  });

  it("[X-076 step 3] the loader serves what the files hold: the two documented answers, each standing for a missing entry", () => {
    const set = loadDocumentedSet();
    expect(
      set.fixtures.map((fixture) => [fixture.file, fixture.operation, fixture.standsFor, fixture.source]),
    ).toEqual([
      [WALLET, "WalletBalance", "WalletBalance", "documentation"],
      [B022, "Ticketing", "refusal B022", "documentation"],
    ]);
  });
});

describe("the guard: a recording replaces its documented file (X-076 Acceptance 6 (f))", () => {
  it("[X-076 AC6 (f)] finds nothing on the committed folders: each documented file stands for a missing entry that no recording holds", () => {
    expect(documentedProblems(DOCUMENTED_DIR, FIXTURE_DIR)).toEqual([]);
  });

  it("[X-076 AC6 (f)] fails, naming the documented file to delete, once a recording of its entry is in the fixtures (copies)", () => {
    const remedy = (file: string): string =>
      `delete src/documented/${file} and its manifest entry (the lead's records step)`;
    // "WalletBalance" moves from missing to a recorded entry, as a recording would.
    const wallet = copyWith(FIXTURE_DIR, "guard-wallet", MANIFEST, (manifest) => {
      manifest["missing"] = (manifest["missing"] as Json[]).filter(
        (item) => item["entry"] !== "WalletBalance",
      );
      const recorded = (manifest["fixtures"] as Json[]).find(
        (item) => item["file"] === "wallet-balance/wallet-not-activated.json",
      );
      expect(recorded).toBeDefined();
      (recorded as Json)["entry"] = "WalletBalance";
    });
    expect(documentedProblems(DOCUMENTED_DIR, wallet)).toEqual([
      `${WALLET}: it stands for "WalletBalance", which fixtures/manifest.json does not list as missing; ${remedy(WALLET)}`,
      `${WALLET}: fixtures/wallet-balance/wallet-not-activated.json records "WalletBalance"; ${remedy(WALLET)}`,
    ]);
    // The same for "refusal B022".
    const b022 = copyWith(FIXTURE_DIR, "guard-b022", MANIFEST, (manifest) => {
      manifest["missing"] = (manifest["missing"] as Json[]).filter(
        (item) => item["entry"] !== "refusal B022",
      );
      const recorded = (manifest["fixtures"] as Json[]).find(
        (item) => item["file"] === "ticketing/already-paid.json",
      );
      expect(recorded).toBeDefined();
      (recorded as Json)["entry"] = "refusal B022";
    });
    expect(documentedProblems(DOCUMENTED_DIR, b022)).toEqual([
      `${B022}: it stands for "refusal B022", which fixtures/manifest.json does not list as missing; ${remedy(B022)}`,
      `${B022}: fixtures/ticketing/already-paid.json records "refusal B022"; ${remedy(B022)}`,
    ]);
  });

  it("[X-076 AC6 (f)] fails on a recorded file of the same folder and scenario under another entry, and on a documented file that stands for an entry that is not missing (copies)", () => {
    const remedy = (file: string): string =>
      `delete src/documented/${file} and its manifest entry (the lead's records step)`;
    const same = copyWith(FIXTURE_DIR, "guard-same", MANIFEST, (manifest) => {
      (manifest["fixtures"] as Json[]).push({
        file: B022,
        operation: "Ticketing",
        date: "2027-01-01",
        entry: null,
        facts: ["PKF-058"],
      });
    });
    cpSync(join(FIXTURE_DIR, "ticketing", "already-paid.json"), join(same, B022));
    expect(documentedProblems(DOCUMENTED_DIR, same)).toEqual([
      `${B022}: fixtures/${B022} is a recorded file of the same folder and scenario; ${remedy(B022)}`,
    ]);
    const shopping = copyWith(DOCUMENTED_DIR, "guard-shopping", MANIFEST, (manifest) => {
      const entry = (manifest["fixtures"] as Json[]).find((item) => item["file"] === WALLET);
      (entry as Json)["standsFor"] = "Shopping";
    });
    expect(documentedProblems(shopping, FIXTURE_DIR)).toEqual([
      `${WALLET}: it stands for "Shopping", which fixtures/manifest.json does not list as missing; ${remedy(WALLET)}`,
      `${WALLET}: fixtures/shopping/success.json records "Shopping"; ${remedy(WALLET)}`,
    ]);
  });
});

describe("the secret scan of the documented set (X-076 Acceptance 6 (g))", () => {
  it("[X-076 AC6 (g)] no file of src/documented/ holds a card number, a key or signature shape, an e-mail address, an order number or the fake's credentials", () => {
    expect(documentedFindings(DOCUMENTED_DIR)).toEqual([]);
  });

  it("[X-076 AC6 (g)] a copy with a planted test card, an MD5 and an e-mail address gives three findings, each naming the file and the line, none quoting the value", () => {
    const card = "4242424242424242";
    const md5 = createHash("md5").update("made-up partner id and made-up key").digest("hex");
    const email = "someone@mail.example.org";
    const copy = copyOf(DOCUMENTED_DIR, "scan");
    const plant = (file: string, line: number, value: string): void => {
      const lines = readFileSync(join(copy, file), "utf8").split("\n");
      lines[line - 1] = `${lines[line - 1] ?? ""} ${value}`;
      writeFileSync(join(copy, file), lines.join("\n"));
    };
    plant("README.md", 1, card);
    plant(MANIFEST, 2, md5);
    plant(B022, 10, email);
    const findings = documentedFindings(copy);
    expect(findings).toEqual([
      { file: "README.md", line: 1, rules: ["card-number", "digit-run"] },
      { file: MANIFEST, line: 2, rules: ["key-or-signature"] },
      { file: B022, line: 10, rules: ["email"] },
    ]);
    const text = JSON.stringify(findings);
    for (const value of [card, md5, email]) {
      expect(text.includes(value)).toBe(false);
    }
  });
});

describe("which answer wins (X-076 step 4, Acceptance 6 (h))", () => {
  it("[X-076 AC6 (h)] a recorded WalletBalance success, in a set derived at run time, wins over the documented answer: WalletBalance answers it filled with the wallet", async () => {
    // Derived, named as derived and never written to a folder: the recorded set as if a recording of the entry
    // "WalletBalance" had come, its body the documented answer's members with a buyer code of the test's own.
    const base = loadFixtureSet();
    const documentedBody = readJson(join(DOCUMENTED_DIR, WALLET))["body"] as Json;
    const derivedBody = structuredClone(documentedBody);
    ((derivedBody["data"] as Json)["mainWallet"] as Json[])[0] = {
      ...((derivedBody["data"] as Json)["mainWallet"] as Json[])[0],
      buyerCode: "derived",
    };
    const derived: RecordedFixture = Object.freeze({
      file: "wallet-balance/derived-success.json",
      operation: "WalletBalance",
      scenario: "derived-success",
      entry: "WalletBalance",
      path: "/json/walletBalance",
      status: 200,
      body: derivedBody,
      errorCode: "0",
    });
    const all = Object.freeze([...base.fixtures, derived]);
    const fixtures: FixtureSet = Object.freeze({
      dir: base.dir,
      fixtures: all,
      missing: base.missing.filter((item) => item.entry !== "WalletBalance"),
      route: (path: string) => {
        const route = base.route(path);
        return route === undefined
          ? undefined
          : Object.freeze({ ...route, fixtures: all.filter((fixture) => fixture.path === path) });
      },
      paths: () => base.paths(),
      fixturesOf: (operation: string) => all.filter((fixture) => fixture.operation === operation),
      defaultOf: (operation: Parameters<FixtureSet["defaultOf"]>[0]) => base.defaultOf(operation),
    });
    const fake = await createPkfareFake({
      port: 0,
      fixtures,
      wallet: { currency: "USD", available: "10.05" },
    });
    fakes.push(fake);
    const response = await fetch(`${fake.url}/json/walletBalance`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ authentication: fakeAuthentication() }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      errorCode: "0",
      errorMsg: "ok",
      data: {
        mainWallet: [
          {
            buyerCode: "derived",
            currency: "USD",
            accountStatus: "VALID",
            availableBalance: 10.05,
            withdrawableBalance: 10.05,
            cashBalance: 10.05,
            creditBalance: 0,
            temporaryCreditBalance: 0,
            depositBalance: 0,
          },
        ],
      },
    });
    expect(fake.requests().at(-1)).toMatchObject({
      operation: "WalletBalance",
      outcome: "fixture",
      scenario: "derived-success",
      errorCode: "0",
    });
  });

  it("[X-076 step 4] a recorded refusal B022, in a set derived at run time, wins over the documented B022: a short wallet answers it, with the order's own number", async () => {
    // Derived, named as derived and never written to a folder: the recorded set as if a recording of the entry
    // "refusal B022" had come. Its body holds a recorded order number (that of the recorded Ticketing success), which
    // the fake writes over with the order's own, as it does for every recorded answer of the order side.
    const base = loadFixtureSet();
    const paid = base.fixtures.find((fixture) => fixture.file === "ticketing/unpaid-order.json");
    const recordedNumber = ((paid?.body as Json)["data"] as Json)["orderNum"];
    expect(typeof recordedNumber).toBe("string");
    const derived: RecordedFixture = Object.freeze({
      file: "ticketing/derived-balance-not-enough.json",
      operation: "Ticketing",
      scenario: "derived-balance-not-enough",
      entry: "refusal B022",
      path: "/json/ticketing",
      status: 200,
      body: { errorCode: "B022", errorMsg: "Ticketing failed", data: { orderNum: recordedNumber } },
      errorCode: "B022",
    });
    const all = Object.freeze([...base.fixtures, derived]);
    const fixtures: FixtureSet = Object.freeze({
      dir: base.dir,
      fixtures: all,
      missing: base.missing.filter((item) => item.entry !== "refusal B022"),
      route: (path: string) => {
        const route = base.route(path);
        return route === undefined
          ? undefined
          : Object.freeze({ ...route, fixtures: all.filter((fixture) => fixture.path === path) });
      },
      paths: () => base.paths(),
      fixturesOf: (operation: string) => all.filter((fixture) => fixture.operation === operation),
      defaultOf: (operation: Parameters<FixtureSet["defaultOf"]>[0]) => base.defaultOf(operation),
    });
    const fake = await createPkfareFake({
      port: 0,
      fixtures,
      wallet: { currency: "USD", available: "1.00" },
    });
    fakes.push(fake);
    const post = async (path: string, body: Json): Promise<Json> => {
      const response = await fetch(`${fake.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ authentication: fakeAuthentication(), ...body }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as Json;
    };
    const booked = await post("/json/preciseBooking_V8", {
      booking: { passengers: [], solution: {}, contact: {} },
    });
    const orderNum = (booked["data"] as Json)["orderNum"];
    expect(orderNum).not.toBe(recordedNumber);
    expect(await post("/json/ticketing", { ticketing: { orderNum } })).toEqual({
      errorCode: "B022",
      errorMsg: "Ticketing failed",
      data: { orderNum },
    });
    expect(fake.requests().at(-1)).toMatchObject({
      operation: "Ticketing",
      outcome: "fixture",
      scenario: "derived-balance-not-enough",
      errorCode: "B022",
    });
    expect(fake.order(String(orderNum))?.status).toBe("TO_BE_PAID");
    expect(fake.wallet()).toEqual({ currency: "USD", available: "1.00" });
    expect(fake.walletCounts()).toEqual({ reads: 0, debits: 0, refusals: 1 });
  });
});
