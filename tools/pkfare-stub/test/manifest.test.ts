// The manifest of the PKFare fixture set (X-057; plan §4.15, plan key G1-03): `pnpm test` fails when a file under
// fixtures/ has no manifest entry, when a fixture is cited by no row of the facts file
// (ota/docs/suppliers/pkfare-facts.md, OBE-107), when an `observed` row names no fixture that exists, and when an
// entry of the set (step 3 of X-057, as its note of 2026-12-02 amends it) is neither recorded nor "missing" with a
// reason. A file's entry lists exactly the rows that cite it, so the manifest and the facts file cannot drift apart.
//
// Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change
// it: the manifest's fields (MANIFEST_FIELDS and the two entry types below) and the names of the entries (SET).
// 2026-12-02: accepted with the owner's go for wave 80.
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FIXTURE_DIR, findOperation } from "../src/record";

/** The facts file, which cites each fixture by its path in the repository. */
const FACTS_FILE = resolve(__dirname, "..", "..", "..", "ota", "docs", "suppliers", "pkfare-facts.md");
const MANIFEST_FILE = "manifest.json";
/** The files of the fixtures folder that are not fixtures. */
const NOT_FIXTURES = new Set([MANIFEST_FILE, "README.md"]);
/** How the facts file names a fixture: its path in the repository. */
const FIXTURE_CITATION = /tools\/pkfare-stub\/fixtures\/([a-z0-9-]+\/[a-z0-9-]+\.json)/g;

/**
 * The set of step 3, as X-057's note of 2026-12-02 amends it: each entry has a fixture or a "missing" entry with
 * its reason. OrderDetail has one entry per state of PKF-065; the cancel of a paid order and ModifyOrderStatus are
 * the note's money-path entries. The three other Shopping requests, Ticketing of the unpaid order and the refusal
 * B041 are the cases the lead planned for the run of 2026-12-02.
 */
const SET: readonly string[] = [
  "Shopping",
  "Shopping TG BKK-SIN",
  "Shopping return UO HKG-BKK",
  "Shopping family",
  "PrecisePricing",
  "Penalty",
  "AncillaryPricing",
  "PreciseBooking",
  "OrderPricing",
  "Ticketing",
  "Ticketing of the unpaid order",
  "OrderDetail TO_BE_PAID",
  "OrderDetail CNCL",
  "OrderDetail ISS_PRC",
  "OrderDetail ISSED",
  "OrderDetail CNCL_TO_BE_REIM",
  "OrderDetail CNCL_REIMED",
  "OrderDetail VOID",
  "OrderDetail HOLD",
  "OrderDetail UNDER_REVIEW",
  "OrderDetail RSV_FAIL",
  "OrderDetail CLOSED",
  "CancelOrder",
  "CancelOrder of a paid order",
  "ModifyOrderStatus",
  "WalletBalance",
  "notifications",
  "refusal B022",
  "refusal B024",
  "refusal B041",
  "statement sample",
];

const MANIFEST_FIELDS = ["description", "versionSet", "fixtures", "missing"];
const FIXTURE_FIELDS = ["file", "operation", "case", "date", "entry", "facts"];
const MISSING_FIELDS = ["entry", "operation", "case", "reason", "facts"];
const FACT_ID = /^PKF-\d{3}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** One row of the facts file's tables: its id, its status and the fixtures it cites. */
interface FactRow {
  readonly id: string;
  readonly status: string;
  readonly cites: readonly string[];
}

/** The rows of the facts file. A cell may hold an escaped `\|`, which does not end it. */
function factRows(text: string): Map<string, FactRow> {
  const rows = new Map<string, FactRow>();
  for (const line of text.split("\n")) {
    if (!/^\| PKF-\d{3} \|/.test(line)) {
      continue;
    }
    const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
    const id = cells[1] ?? "";
    const cites = [...line.matchAll(FIXTURE_CITATION)].map((match) => match[1] ?? "");
    rows.set(id, { id, status: cells[4] ?? "", cites: [...new Set(cites)] });
  }
  return rows;
}

/** Every file of the fixtures folder but the manifest and the README, as `folder/file`, sorted. */
function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(dir.length + 1)
        .split(sep)
        .join("/"),
    )
    .filter((file) => !NOT_FIXTURES.has(file))
    .sort();
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item) => b.includes(item));

/**
 * The problems of a fixtures folder, its manifest and the facts file, one sentence each; empty when they agree.
 * Never quotes a fixture's content.
 */
function manifestProblems(dir: string, manifest: unknown, factsText: string): string[] {
  const problems: string[] = [];
  if (!isRecord(manifest) || !sameSet(Object.keys(manifest), MANIFEST_FIELDS)) {
    return [`the manifest must have exactly the fields ${MANIFEST_FIELDS.join(", ")}`];
  }
  if (!nonEmptyString(manifest["description"]) || !nonEmptyString(manifest["versionSet"])) {
    problems.push("the manifest's description and versionSet must be texts");
  }
  const fixtures = Array.isArray(manifest["fixtures"]) ? (manifest["fixtures"] as unknown[]) : [];
  const missing = Array.isArray(manifest["missing"]) ? (manifest["missing"] as unknown[]) : [];
  const rows = factRows(factsText);
  const files = filesIn(dir);
  const listed = new Map<string, number>();
  const entries = new Map<string, number>();
  const countEntry = (entry: unknown, where: string): void => {
    if (typeof entry !== "string" || !SET.includes(entry)) {
      problems.push(`${where}: its entry must be one of the set of step 3`);
      return;
    }
    entries.set(entry, (entries.get(entry) ?? 0) + 1);
  };
  const checkFactIds = (facts: unknown, where: string): string[] => {
    if (!Array.isArray(facts) || !facts.every((id) => typeof id === "string" && FACT_ID.test(id))) {
      problems.push(`${where}: its facts must be a list of fact ids (PKF-xxx)`);
      return [];
    }
    const ids = facts as string[];
    if (new Set(ids).size !== ids.length) {
      problems.push(`${where}: a fact id is listed twice`);
    }
    for (const id of ids) {
      if (!rows.has(id)) {
        problems.push(`${where}: ${id} is not a row of the facts file`);
      }
    }
    return ids;
  };

  fixtures.forEach((item, index) => {
    if (!isRecord(item) || !sameSet(Object.keys(item), FIXTURE_FIELDS) || typeof item["file"] !== "string") {
      problems.push(`fixture entry ${index}: it must have exactly the fields ${FIXTURE_FIELDS.join(", ")}`);
      return;
    }
    const file = item["file"];
    listed.set(file, (listed.get(file) ?? 0) + 1);
    if (!files.includes(file)) {
      problems.push(`${file}: listed in the manifest, but there is no such file`);
      return;
    }
    let operation: string | undefined;
    try {
      operation = findOperation(dirname(file));
    } catch {
      problems.push(`${file}: its folder names no operation of the recorder`);
    }
    if (operation !== undefined && item["operation"] !== operation) {
      problems.push(`${file}: its operation must be ${operation}, the operation of its folder`);
    }
    let header: unknown;
    try {
      header = (JSON.parse(readFileSync(join(dir, file), "utf8")) as JsonObject)["fixture"];
    } catch {
      problems.push(`${file}: not a JSON fixture`);
    }
    const date = item["date"];
    if (typeof date !== "string" || !ISO_DATE.test(date) || !isRecord(header) || header["date"] !== date) {
      problems.push(`${file}: its date must be the fixture's own (fixture.date)`);
    }
    if (!nonEmptyString(item["case"])) {
      problems.push(`${file}: its state or case must be a text`);
    }
    if (item["entry"] !== null) {
      countEntry(item["entry"], file);
    }
    const ids = checkFactIds(item["facts"], file);
    const citing = [...rows.values()].filter((row) => row.cites.includes(file)).map((row) => row.id);
    if (citing.length === 0) {
      problems.push(`${file}: no fact cites it`);
    }
    for (const id of ids) {
      if (rows.has(id) && !citing.includes(id)) {
        problems.push(`${file}: ${id} is listed, but that row does not cite the file`);
      }
    }
    for (const id of citing) {
      if (!ids.includes(id)) {
        problems.push(`${file}: ${id} cites it, but the manifest does not list ${id}`);
      }
    }
  });

  for (const file of files) {
    const count = listed.get(file) ?? 0;
    if (count === 0) {
      problems.push(`${file}: no manifest entry`);
    } else if (count > 1) {
      problems.push(`${file}: ${count} manifest entries`);
    }
  }

  missing.forEach((item, index) => {
    if (!isRecord(item) || !sameSet(Object.keys(item), MISSING_FIELDS)) {
      problems.push(`missing entry ${index}: it must have exactly the fields ${MISSING_FIELDS.join(", ")}`);
      return;
    }
    const where = `missing entry ${typeof item["entry"] === "string" ? item["entry"] : index}`;
    countEntry(item["entry"], where);
    if (item["operation"] !== null && !nonEmptyString(item["operation"])) {
      problems.push(`${where}: its operation must be a name or null`);
    }
    if (!nonEmptyString(item["case"])) {
      problems.push(`${where}: its state or case must be a text`);
    }
    if (!nonEmptyString(item["reason"])) {
      problems.push(`${where}: it must give its reason`);
    }
    checkFactIds(item["facts"], where);
  });

  for (const entry of SET) {
    const count = entries.get(entry) ?? 0;
    if (count === 0) {
      problems.push(`${entry}: neither a fixture nor a missing entry with its reason`);
    } else if (count > 1) {
      problems.push(`${entry}: listed ${count} times`);
    }
  }

  for (const row of rows.values()) {
    for (const file of row.cites) {
      if (!files.includes(file)) {
        problems.push(`${row.id} cites ${file}, which is not in the fixtures folder`);
      }
    }
    const observed = /\bobserved\b/.test(row.status);
    if (observed && !row.cites.some((file) => files.includes(file))) {
      problems.push(`${row.id} is observed, but names no fixture that exists`);
    }
    if (!observed && row.cites.length > 0) {
      problems.push(`${row.id} cites a fixture, but its status does not say observed`);
    }
  }
  return problems;
}

const readManifest = (dir: string): JsonObject =>
  JSON.parse(readFileSync(join(dir, MANIFEST_FILE), "utf8")) as JsonObject;
const readFacts = (): string => readFileSync(FACTS_FILE, "utf8");

const copies: string[] = [];

function copyFixtures(): string {
  const dir = mkdtempSync(join(tmpdir(), "pkfare-stub-manifest-"));
  copies.push(dir);
  cpSync(FIXTURE_DIR, dir, { recursive: true });
  return dir;
}

afterEach(() => {
  for (const dir of copies.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const SHOPPING = "shopping/supplier-offline.json";
const WALLET = "wallet-balance/wallet-not-activated.json";
/** The one fixture of AncillaryPricing (B069): the only file that PKF-116 and PKF-126 cite. */
const ANCILLARY = "ancillary-pricing/ancillary-offline.json";

/** The committed fixtures: the sets of 2026-12-02 (SHOPPING) and 2026-12-15 (WALLET was recorded again then). */
const COMMITTED = [
  ANCILLARY,
  "cancel-order/already-cancelled.json",
  "cancel-order/paid-order.json",
  "cancel-order/success.json",
  "modify-order-status/success.json",
  "order-detail/after-paid-cancel.json",
  "order-detail/after-ticketing.json",
  "order-detail/cancelled.json",
  "order-detail/issued.json",
  "order-detail/to-be-paid.json",
  "order-pricing/success.json",
  "penalty/success.json",
  "precise-booking/fare-unavailable.json",
  "precise-booking/order-paid-cancel.json",
  "precise-booking/order-to-cancel.json",
  "precise-booking/success.json",
  "precise-pricing/order-c.json",
  "precise-pricing/success.json",
  "shopping/family-ak-kul-sin.json",
  "shopping/success.json",
  SHOPPING,
  "shopping/tg-bkk-sin.json",
  "shopping/uo-hkg-bkk-return.json",
  "ticketing/already-paid.json",
  "ticketing/order-paid-cancel.json",
  "ticketing/unpaid-order.json",
  WALLET,
];

describe("fixture manifest", () => {
  it("agrees with the committed fixtures and the facts file [X-057 AC1, AC3]", () => {
    expect(filesIn(FIXTURE_DIR)).toEqual(COMMITTED);
    expect(manifestProblems(FIXTURE_DIR, readManifest(FIXTURE_DIR), readFacts())).toEqual([]);
  });

  it("gives every entry of the set a fixture or a missing entry with its reason [X-057 AC1]", () => {
    const manifest = readManifest(FIXTURE_DIR);
    const missing = manifest["missing"] as JsonObject[];
    const recorded = (manifest["fixtures"] as JsonObject[])
      .map((item) => item["entry"])
      .filter((e) => e !== null);
    expect([...recorded, ...missing.map((item) => item["entry"])].sort()).toEqual([...SET].sort());
    // The run of 2026-12-15 recorded the searches and the money path but the wallet's balance read.
    for (const entry of [
      "Shopping",
      "Shopping TG BKK-SIN",
      "Shopping return UO HKG-BKK",
      "Shopping family",
      "Ticketing",
      "Ticketing of the unpaid order",
      "ModifyOrderStatus",
      "CancelOrder of a paid order",
      "OrderDetail ISS_PRC",
      "OrderDetail ISSED",
    ]) {
      expect(recorded, entry).toContain(entry);
    }
    // The entries still missing say why: the wallet answers B207, AncillaryPricing B069, and a second payment B001.
    const reasonOf = (entry: string): string =>
      String(missing.find((item) => item["entry"] === entry)?.["reason"] ?? "");
    for (const entry of ["WalletBalance", "refusal B022"]) {
      expect(reasonOf(entry), entry).toMatch(/B207/);
      expect(reasonOf(entry), entry).toMatch(/deferred/);
      expect(reasonOf(entry), entry).toMatch(/except the wallet functionality/);
    }
    expect(reasonOf("AncillaryPricing")).toMatch(/B069/);
    expect(reasonOf("refusal B024")).toMatch(/B001/);
    expect(reasonOf("notifications")).toMatch(/no listener/);
    expect(reasonOf("notifications")).toMatch(/PKF-083/);
    expect(reasonOf("statement sample")).toMatch(/PKF-101/);
  });

  it("fails on a file without a manifest entry [X-057 AC2]", () => {
    const dir = copyFixtures();
    expect(manifestProblems(dir, readManifest(dir), readFacts())).toEqual([]);
    cpSync(join(dir, SHOPPING), join(dir, "shopping", "supplier-offline-again.json"));
    cpSync(join(dir, WALLET), join(dir, "wallet-balance", "notes.txt"));

    expect(manifestProblems(dir, readManifest(dir), readFacts())).toEqual([
      "shopping/supplier-offline-again.json: no manifest entry",
      "wallet-balance/notes.txt: no manifest entry",
    ]);
  });

  it("fails on a fixture that no fact cites [X-057 AC2]", () => {
    const facts = readFacts().replaceAll(
      `tools/pkfare-stub/fixtures/${ANCILLARY}`,
      "the run's AncillaryPricing refusal",
    );
    expect(manifestProblems(FIXTURE_DIR, readManifest(FIXTURE_DIR), facts)).toEqual([
      `${ANCILLARY}: no fact cites it`,
      `${ANCILLARY}: PKF-007 is listed, but that row does not cite the file`,
      `${ANCILLARY}: PKF-116 is listed, but that row does not cite the file`,
      `${ANCILLARY}: PKF-126 is listed, but that row does not cite the file`,
      // And the rows that showed it alone are observed no more.
      "PKF-126 is observed, but names no fixture that exists",
      "PKF-116 is observed, but names no fixture that exists",
    ]);
  });

  it("fails when an entry disagrees with its file or with the rows that cite it", () => {
    const manifest = readManifest(FIXTURE_DIR);
    const entryOf = (file: string): JsonObject => {
      const entry = (manifest["fixtures"] as JsonObject[]).find((item) => item["file"] === file);
      if (entry === undefined) {
        throw new Error(`the manifest lists ${file}`);
      }
      return entry;
    };
    const shopping = entryOf(SHOPPING);
    const wallet = entryOf(WALLET);
    shopping["operation"] = "WalletBalance";
    shopping["facts"] = ["PKF-007", "PKF-113"];
    wallet["date"] = "2026-12-03";
    wallet["facts"] = ["PKF-007", "PKF-059", "PKF-127", "PKF-999"];
    expect(manifestProblems(FIXTURE_DIR, manifest, readFacts())).toEqual([
      `${SHOPPING}: its operation must be Shopping, the operation of its folder`,
      `${SHOPPING}: PKF-125 cites it, but the manifest does not list PKF-125`,
      `${WALLET}: its date must be the fixture's own (fixture.date)`,
      `${WALLET}: PKF-999 is not a row of the facts file`,
    ]);
  });

  it("fails on an observed row that names no fixture, and on a citation of a fixture that does not exist [X-057 AC3]", () => {
    const facts = readFacts()
      .replace(
        /^(\| PKF-014 \|.*\| )assumed( \|[^|]*\|)$/m,
        (_line, before: string, after: string) => `${before}observed${after}`,
      )
      .replace(
        `tools/pkfare-stub/fixtures/${WALLET}`,
        "tools/pkfare-stub/fixtures/wallet-balance/success.json",
      );
    expect(manifestProblems(FIXTURE_DIR, readManifest(FIXTURE_DIR), facts)).toEqual([
      `${WALLET}: PKF-007 is listed, but that row does not cite the file`,
      "PKF-007 cites wallet-balance/success.json, which is not in the fixtures folder",
      "PKF-014 is observed, but names no fixture that exists",
    ]);
  });

  it("fails on a row that cites a fixture but does not say observed [X-057 AC3]", () => {
    const facts = readFacts().replace("| stated; observed (the path and B207) |", "| stated |");
    expect(manifestProblems(FIXTURE_DIR, readManifest(FIXTURE_DIR), facts)).toEqual([
      "PKF-059 cites a fixture, but its status does not say observed",
    ]);
  });

  it("fails on an entry that is not one of the set [X-057 AC1]", () => {
    const manifest = readManifest(FIXTURE_DIR);
    const missing = manifest["missing"] as JsonObject[];
    manifest["missing"] = [
      ...missing,
      {
        entry: "Shopping again",
        operation: "Shopping",
        case: "success",
        reason: "Not sent.",
        facts: ["PKF-125"],
      },
    ];
    expect(manifestProblems(FIXTURE_DIR, manifest, readFacts())).toEqual([
      "missing entry Shopping again: its entry must be one of the set of step 3",
    ]);
  });

  it("fails when an entry of the set is neither recorded nor missing, or a missing entry gives no reason [X-057 AC1]", () => {
    const manifest = readManifest(FIXTURE_DIR);
    const missing = manifest["missing"] as JsonObject[];
    manifest["missing"] = missing
      .filter((item) => item["entry"] !== "statement sample")
      .map((item) => (item["entry"] === "notifications" ? { ...item, reason: " " } : item));
    expect(manifestProblems(FIXTURE_DIR, manifest, readFacts())).toEqual([
      "missing entry notifications: it must give its reason",
      "statement sample: neither a fixture nor a missing entry with its reason",
    ]);
  });
});
