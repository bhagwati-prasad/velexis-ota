// documented.ts: the PKFare fake's documented answers (X-076; ADR-0015's exception of 2026-12-30). The files of
// `src/documented/` are PKFare answers written by hand from PKFare's own pages under `docs/pkfare/`, for what PKFare's
// sandbox could not produce: the wallet, WalletBalance with a balance and Ticketing's refusal B022 (the owner's word of
// 2026-12-30: "Implement the wallet apis and assume them to be correct for now. I'd recheck them after I move on to
// product."). Each file is marked `"source": "documentation"`, names in `doc` the page and lines it was written from,
// holds the page's members with the fake's own values, and stands for one missing entry of `fixtures/manifest.json`
// (`standsFor`). They are never written under `fixtures/`, whose loader (src/fixture-set.ts) serves recorded files only.
//
// The loader reads `src/documented/manifest.json` and every file it lists, and fails at once, naming the file and never
// quoting its content, when a file cannot be read or its header disagrees with its place. It knows no operation of its
// own: any operation of the recorder's table (`PKFARE_OPERATIONS`, src/record.ts) may have a documented file, so that
// OBE-180 adds AncillaryPricing's with extras (the owner's answer of 2027-01-01, "Yes, same as the wallet
// (Recommended)") without changing this file. `answerFor` picks, for a missing entry, the recorded file once a recording
// of the same entry is in the set, else the documented file: a recording always wins (test/documented.test.ts fails
// while both stand, so that the lead's records step deletes the documented file and its entry).
//
// Proposed (lead), made after the owner's word of 2026-12-30 and named in the wave's report, where the owner may change
// it: the folder, its manifest's members (`standsFor`, `doc`), the header's members and the names of this file's exports.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { FixtureSet } from "./fixture-set";
import { findOperation, PKFARE_OPERATIONS, type PkfareOperation } from "./record";

/** tools/pkfare-stub (this file is `src/documented.ts` or `dist/documented.js`). */
const PACKAGE_DIR = resolve(__dirname, "..");

/** The documented answers: tools/pkfare-stub/src/documented (JSON, which tsc does not compile or copy). */
export const DOCUMENTED_DIR = join(PACKAGE_DIR, "src", "documented");

/** The manifest of the documented folder. */
export const DOCUMENTED_MANIFEST_FILE = "manifest.json";

/** A file the manifest lists: `<folder>/<scenario>.json`, as the recorded set's. */
const DOCUMENTED_FILE = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/;

/** The documented set cannot be served; the message names the file, never its content. */
export class DocumentedSetError extends Error {
  override readonly name = "DocumentedSetError";
}

/** One documented answer, as the folder holds it. */
export interface DocumentedFixture {
  readonly source: "documentation";
  /** `<folder>/<scenario>.json`, relative to the documented folder. */
  readonly file: string;
  readonly operation: PkfareOperation;
  /** The file's name without `.json` (`main-wallet`, `balance-not-enough`). */
  readonly scenario: string;
  /** The missing entry of `fixtures/manifest.json` that it stands for ("WalletBalance", "refusal B022"). */
  readonly standsFor: string;
  /** The page and lines it was written from (`docs/pkfare/…/WalletBalance.md:21-26, …`). */
  readonly doc: string;
  /** The operation's path (`PKFARE_OPERATIONS`). */
  readonly path: string;
  readonly status: number;
  readonly body: unknown;
  /** PKFare's `errorCode` of the answer (`"0"`, `"B022"`). */
  readonly errorCode: string | undefined;
}

/** The loaded documented set. */
export interface DocumentedSet {
  readonly dir: string;
  readonly fixtures: readonly DocumentedFixture[];
}

/** An answer that stands for a missing entry: its recorded file once one is in the set, else its documented file. */
export interface StandingAnswer {
  readonly source: "recorded" | "documentation";
  readonly file: string;
  readonly operation: PkfareOperation;
  readonly scenario: string;
  readonly status: number;
  readonly body: unknown;
  readonly errorCode: string | undefined;
}

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function readJson(file: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new DocumentedSetError(`${what}: cannot be read`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DocumentedSetError(`${what}: not JSON`);
  }
}

function loadDocumented(dir: string, item: unknown, index: number): DocumentedFixture {
  const where = `documented entry ${index} of ${DOCUMENTED_MANIFEST_FILE}`;
  if (!isRecord(item) || typeof item["file"] !== "string") {
    throw new DocumentedSetError(`${where}: it names no file`);
  }
  const file = item["file"];
  const parts = DOCUMENTED_FILE.exec(file);
  if (parts === null) {
    throw new DocumentedSetError(`${where}: not a <folder>/<scenario>.json file`);
  }
  const [, folder = "", scenario = ""] = parts;
  let operation: PkfareOperation;
  try {
    operation = findOperation(folder);
  } catch {
    throw new DocumentedSetError(`${file}: its folder names no PKFare operation of the recorder`);
  }
  if (item["operation"] !== operation) {
    throw new DocumentedSetError(`${file}: the manifest must name ${operation}, the operation of its folder`);
  }
  const standsFor = item["standsFor"];
  const doc = item["doc"];
  if (typeof standsFor !== "string" || standsFor === "" || typeof doc !== "string" || doc === "") {
    throw new DocumentedSetError(
      `${file}: its manifest entry must name the entry it stands for and its page`,
    );
  }
  const documented = readJson(join(dir, file), file);
  const header = isRecord(documented) ? documented["fixture"] : undefined;
  if (
    !isRecord(documented) ||
    !isRecord(header) ||
    header["operation"] !== PKFARE_OPERATIONS[operation].folder ||
    header["scenario"] !== scenario ||
    header["source"] !== "documentation" ||
    header["path"] !== PKFARE_OPERATIONS[operation].path
  ) {
    throw new DocumentedSetError(
      `${file}: its header must name its folder, scenario and operation's path and say documentation`,
    );
  }
  const status = documented["status"];
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) {
    throw new DocumentedSetError(`${file}: its status must be an HTTP status`);
  }
  if (!("body" in documented)) {
    throw new DocumentedSetError(`${file}: it holds no answer body`);
  }
  const body = documented["body"];
  const code = isRecord(body) ? body["errorCode"] : undefined;
  return Object.freeze({
    source: "documentation",
    file,
    operation,
    scenario,
    standsFor,
    doc,
    path: PKFARE_OPERATIONS[operation].path,
    status,
    body,
    errorCode: typeof code === "string" ? code : undefined,
  });
}

/**
 * Loads the documented set of `dir` (default: the package's `src/documented/`): its manifest and every file it lists.
 * Throws `DocumentedSetError`.
 */
export function loadDocumentedSet(dir: string = DOCUMENTED_DIR): DocumentedSet {
  const manifest = readJson(join(dir, DOCUMENTED_MANIFEST_FILE), DOCUMENTED_MANIFEST_FILE);
  if (!isRecord(manifest) || !Array.isArray(manifest["fixtures"])) {
    throw new DocumentedSetError(`${DOCUMENTED_MANIFEST_FILE}: it lists no documented answers`);
  }
  const fixtures = (manifest["fixtures"] as unknown[]).map((item, index) => loadDocumented(dir, item, index));
  const files = new Set<string>();
  const entries = new Set<string>();
  for (const fixture of fixtures) {
    if (files.has(fixture.file)) {
      throw new DocumentedSetError(`${fixture.file}: listed twice in ${DOCUMENTED_MANIFEST_FILE}`);
    }
    if (entries.has(fixture.standsFor)) {
      throw new DocumentedSetError(`${fixture.file}: another documented file stands for the same entry`);
    }
    files.add(fixture.file);
    entries.add(fixture.standsFor);
  }
  return Object.freeze({ dir, fixtures: Object.freeze(fixtures) });
}

/**
 * What the fake answers for the missing entry `entry` ("WalletBalance", "refusal B022"): the recorded set's file whose
 * manifest entry it is, once a recording is in the set, else the documented file that stands for it, else `undefined`.
 */
export function answerFor(
  entry: string,
  fixtures: FixtureSet,
  set: DocumentedSet,
): StandingAnswer | undefined {
  const file = fixtures.fixtures.find((fixture) => fixture.entry === entry);
  const recorded: StandingAnswer | undefined =
    file === undefined
      ? undefined
      : {
          source: "recorded",
          file: file.file,
          operation: file.operation,
          scenario: file.scenario,
          status: file.status,
          body: file.body,
          errorCode: file.errorCode,
        };
  const documented = set.fixtures.find((fixture) => fixture.standsFor === entry);
  return recorded ?? documented;
}
