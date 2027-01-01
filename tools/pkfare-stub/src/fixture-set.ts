// fixture-set.ts: the PKFare fake's fixture loader (X-058 step 5). It reads the manifest of X-057
// (`fixtures/manifest.json`) and every file the manifest lists, as the recorder wrote it, and indexes the files by the
// path each one recorded (`fixture.path`). The fake serves those paths and no other: this file holds no path or
// version table of its own and maps no other version's path onto them, so another answer to ADR-0030 question 21
// ((46a), PKF-124) means recording the set again (the manifest's `versionSet`). An operation is known by its fixture
// folder, through the recorder's table of operations (`PKFARE_OPERATIONS`, src/record.ts), whose paths it never reads.
//
// It fails at once, naming the file and never quoting its content, when the manifest or a file cannot be read, when a
// file's header disagrees with its place in the folder, and when one path is recorded by two operations or an
// operation the fake serves (X-058's four, or the order side's five, X-064) has files recorded at two paths.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURE_DIR, findOperation, PKFARE_OPERATIONS, type PkfareOperation } from "./record";

/**
 * The operations the fake answers from its recorded files alone (X-058 step 5), each with the scripts of `script()`.
 * The order operations the fake answers from its order store are ORDER_OPERATIONS (X-064); WalletBalance is answered
 * by the wallet (src/wallet.ts, X-076), and only ModifyOrderStatus (the sandbox's only, PKF-104) gets its own error.
 */
export const SERVED_OPERATIONS = Object.freeze([
  "Shopping",
  "PrecisePricing",
  "Penalty",
  "AncillaryPricing",
] as const satisfies readonly PkfareOperation[]);
export type ServedOperation = (typeof SERVED_OPERATIONS)[number];

export function isServedOperation(name: string): name is ServedOperation {
  return (SERVED_OPERATIONS as readonly string[]).includes(name);
}

/**
 * The order operations the fake answers from its order store (X-064 step 3), in the order of the step: each answers
 * the recorded file of the operation and the order's state, filled with the stored order's values (src/orders.ts).
 */
export const ORDER_OPERATIONS = Object.freeze([
  "PreciseBooking",
  "OrderPricing",
  "Ticketing",
  "OrderDetail",
  "CancelOrder",
] as const satisfies readonly PkfareOperation[]);
export type OrderOperation = (typeof ORDER_OPERATIONS)[number];

export function isOrderOperation(name: string): name is OrderOperation {
  return (ORDER_OPERATIONS as readonly string[]).includes(name);
}

/** The manifest of the fixtures folder. */
export const MANIFEST_FILE = "manifest.json";

/** A file the manifest lists: `<folder>/<scenario>.json`. */
const FIXTURE_FILE = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/;
/** A recorded path: `/json/` and plain segments, as the recorder accepts and OBE-159's client sends. */
export const RECORDED_PATH = /^\/json(?:\/[A-Za-z0-9_]+)+$/;

/** The fixture set cannot be served; the message names the file or the operation, never a fixture's content. */
export class FixtureSetError extends Error {
  override readonly name = "FixtureSetError";
}

/** One recorded answer, as the recorder wrote it. */
export interface RecordedFixture {
  /** `<folder>/<scenario>.json`, relative to the fixtures folder. */
  readonly file: string;
  readonly operation: PkfareOperation;
  /** The file's name without `.json` (`success`, `supplier-offline`). */
  readonly scenario: string;
  /** The manifest's entry of the set that the file records, or `null`. */
  readonly entry: string | null;
  /** The path the recorded request went to (`fixture.path`). */
  readonly path: string;
  /** The answer's HTTP status. */
  readonly status: number;
  /** The answer's body, scrubbed, as recorded. */
  readonly body: unknown;
  /** PKFare's `errorCode` of the answer (`"0"`, `"B009"`), or `undefined` when it names none. */
  readonly errorCode: string | undefined;
}

/** An entry the manifest lists as missing, with its reason. */
export interface MissingEntry {
  readonly entry: string;
  readonly operation: string | null;
  readonly reason: string;
}

/** The fixtures of one recorded path. */
export interface FixtureRoute {
  readonly path: string;
  readonly operation: PkfareOperation;
  readonly fixtures: readonly RecordedFixture[];
}

/** The loaded set: every file of the manifest, by recorded path and by operation. */
export interface FixtureSet {
  readonly dir: string;
  readonly fixtures: readonly RecordedFixture[];
  readonly missing: readonly MissingEntry[];
  /** The recorded path's fixtures, or `undefined` when no file of the set recorded `path`. */
  route(path: string): FixtureRoute | undefined;
  /** The recorded paths, sorted. */
  paths(): readonly string[];
  /** The files of `operation`, in the manifest's order. */
  fixturesOf(operation: PkfareOperation): readonly RecordedFixture[];
  /**
   * What `operation` answers when no test scripted it: the file whose manifest entry is the operation's name
   * (`shopping/success.json` for "Shopping"), else the operation's only file (AncillaryPricing's refusal B069), else
   * `undefined`: the operation has no fixture to answer with.
   */
  defaultOf(operation: PkfareOperation): RecordedFixture | undefined;
}

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function readJson(file: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new FixtureSetError(`${what}: cannot be read`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new FixtureSetError(`${what}: not JSON`);
  }
}

function operationOfFolder(folder: string, where: string): PkfareOperation {
  try {
    return findOperation(folder);
  } catch {
    throw new FixtureSetError(`${where}: its folder names no PKFare operation of the recorder`);
  }
}

function loadFixture(dir: string, item: unknown, index: number): RecordedFixture {
  if (!isRecord(item) || typeof item["file"] !== "string") {
    throw new FixtureSetError(`fixture entry ${index} of ${MANIFEST_FILE}: it names no file`);
  }
  const file = item["file"];
  const parts = FIXTURE_FILE.exec(file);
  if (parts === null) {
    throw new FixtureSetError(
      `fixture entry ${index} of ${MANIFEST_FILE}: not a <folder>/<scenario>.json file`,
    );
  }
  const [, folder = "", scenario = ""] = parts;
  const operation = operationOfFolder(folder, file);
  if (item["operation"] !== operation) {
    throw new FixtureSetError(`${file}: the manifest must name ${operation}, the operation of its folder`);
  }
  const entry = item["entry"];
  if (entry !== null && typeof entry !== "string") {
    throw new FixtureSetError(`${file}: its manifest entry must be a name or null`);
  }
  const fixture = readJson(join(dir, file), file);
  const header = isRecord(fixture) ? fixture["fixture"] : undefined;
  if (
    !isRecord(fixture) ||
    !isRecord(header) ||
    header["operation"] !== PKFARE_OPERATIONS[operation].folder ||
    header["scenario"] !== scenario ||
    header["source"] !== "recorded"
  ) {
    throw new FixtureSetError(`${file}: its header must name its folder and scenario and say recorded`);
  }
  const path = header["path"];
  if (typeof path !== "string" || !RECORDED_PATH.test(path)) {
    throw new FixtureSetError(`${file}: its header must record the path, /json/ and plain segments`);
  }
  const status = fixture["status"];
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) {
    throw new FixtureSetError(`${file}: its status must be an HTTP status`);
  }
  if (!("body" in fixture)) {
    throw new FixtureSetError(`${file}: it holds no answer body`);
  }
  const body = fixture["body"];
  const code = isRecord(body) ? body["errorCode"] : undefined;
  return Object.freeze({
    file,
    operation,
    scenario,
    entry,
    path,
    status,
    body,
    errorCode: typeof code === "string" || typeof code === "number" ? String(code) : undefined,
  });
}

function loadMissing(item: unknown, index: number): MissingEntry {
  if (
    !isRecord(item) ||
    typeof item["entry"] !== "string" ||
    typeof item["reason"] !== "string" ||
    (item["operation"] !== null && typeof item["operation"] !== "string")
  ) {
    throw new FixtureSetError(
      `missing entry ${index} of ${MANIFEST_FILE}: it needs an entry, an operation and a reason`,
    );
  }
  return Object.freeze({ entry: item["entry"], operation: item["operation"], reason: item["reason"] });
}

/**
 * Loads the fixture set of `dir` (default: the package's `fixtures/`): the manifest and every file it lists. Files
 * the manifest does not list are not served (X-057's `manifest.test.ts` fails on them). Throws `FixtureSetError`.
 */
export function loadFixtureSet(dir: string = FIXTURE_DIR): FixtureSet {
  const manifest = readJson(join(dir, MANIFEST_FILE), MANIFEST_FILE);
  if (!isRecord(manifest) || !Array.isArray(manifest["fixtures"])) {
    throw new FixtureSetError(`${MANIFEST_FILE}: it lists no fixtures`);
  }
  const fixtures = (manifest["fixtures"] as unknown[]).map((item, index) => loadFixture(dir, item, index));
  const missing = (Array.isArray(manifest["missing"]) ? (manifest["missing"] as unknown[]) : []).map(
    loadMissing,
  );

  const seen = new Set<string>();
  const routes = new Map<string, { operation: PkfareOperation; fixtures: RecordedFixture[] }>();
  for (const fixture of fixtures) {
    if (seen.has(fixture.file)) {
      throw new FixtureSetError(`${fixture.file}: listed twice in ${MANIFEST_FILE}`);
    }
    seen.add(fixture.file);
    const route = routes.get(fixture.path);
    if (route === undefined) {
      routes.set(fixture.path, { operation: fixture.operation, fixtures: [fixture] });
    } else if (route.operation !== fixture.operation) {
      throw new FixtureSetError(
        `${fixture.file}: its path is also recorded by ${route.operation}; a path answers one operation`,
      );
    } else {
      route.fixtures.push(fixture);
    }
  }
  for (const operation of [...SERVED_OPERATIONS, ...ORDER_OPERATIONS]) {
    const paths = new Set(fixtures.filter((f) => f.operation === operation).map((f) => f.path));
    if (paths.size > 1) {
      throw new FixtureSetError(
        `${operation}: its files record ${paths.size} paths; the fake serves one recorded path per operation`,
      );
    }
  }

  const frozenRoutes = new Map<string, FixtureRoute>(
    [...routes].map(([path, route]) => [
      path,
      Object.freeze({ path, operation: route.operation, fixtures: Object.freeze([...route.fixtures]) }),
    ]),
  );
  const fixturesOf = (operation: PkfareOperation): readonly RecordedFixture[] =>
    fixtures.filter((fixture) => fixture.operation === operation);
  return Object.freeze({
    dir,
    fixtures: Object.freeze(fixtures),
    missing: Object.freeze(missing),
    route: (path: string) => frozenRoutes.get(path),
    paths: () => [...frozenRoutes.keys()].sort(),
    fixturesOf,
    defaultOf: (operation: PkfareOperation) => {
      const own = fixturesOf(operation);
      return own.find((fixture) => fixture.entry === operation) ?? (own.length === 1 ? own[0] : undefined);
    },
  });
}
