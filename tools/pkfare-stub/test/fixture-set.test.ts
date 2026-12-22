// The PKFare fake's fixture loader (X-058 step 5): it reads X-057's manifest and the files it lists, serves each
// operation at the path its files recorded (`fixture.path`) with no path or version table of its own, picks the default
// file of each operation from the manifest, and refuses a set it cannot serve, naming the file and never its content.
// The broken sets are copies of committed files in a temporary folder; the committed fixtures are never changed.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPkfareFake, type PkfareFake } from "../src/fake";
import {
  FixtureSetError,
  loadFixtureSet,
  MANIFEST_FILE,
  SERVED_OPERATIONS,
  type FixtureSet,
} from "../src/fixture-set";
import { FIXTURE_DIR, PKFARE_OPERATIONS } from "../src/record";
import { fakeAuthentication } from "../src/sign-check";

interface ManifestFixture {
  readonly file: string;
  readonly operation: string;
  readonly entry: string | null;
}

interface Manifest {
  readonly fixtures: readonly ManifestFixture[];
  readonly missing: readonly { readonly entry: string; readonly operation: string | null }[];
}

const manifest = (): Manifest =>
  JSON.parse(readFileSync(join(FIXTURE_DIR, MANIFEST_FILE), "utf8")) as Manifest;

const headerPath = (dir: string, file: string): string =>
  (JSON.parse(readFileSync(join(dir, file), "utf8")) as { fixture: { path: string } }).fixture.path;

const temporary: string[] = [];
const fakes: PkfareFake[] = [];

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
  for (const dir of temporary.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A temporary fixtures folder with copies of `files` and a manifest of their committed entries (changed by `edit`). */
function copySet(
  files: readonly string[],
  edit: (entries: ManifestFixture[]) => unknown[] = (entries) => entries,
  missing: readonly unknown[] = [],
): string {
  const dir = mkdtempSync(join(tmpdir(), "pkfare-fake-set-"));
  temporary.push(dir);
  for (const file of files) {
    mkdirSync(join(dir, file.split("/")[0] ?? ""), { recursive: true });
    cpSync(join(FIXTURE_DIR, file), join(dir, file));
  }
  const entries = manifest().fixtures.filter((entry) => files.includes(entry.file));
  writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify({ fixtures: edit([...entries]), missing }));
  return dir;
}

/** Rewrites one header field of a copied file. */
function editHeader(dir: string, file: string, field: string, value: unknown): void {
  const fixture = JSON.parse(readFileSync(join(dir, file), "utf8")) as { fixture: Record<string, unknown> };
  fixture.fixture[field] = value;
  writeFileSync(join(dir, file), JSON.stringify(fixture));
}

function loadError(dir: string): string {
  try {
    loadFixtureSet(dir);
  } catch (error) {
    expect(error).toBeInstanceOf(FixtureSetError);
    return (error as Error).message;
  }
  throw new Error("the set loaded");
}

async function startFake(fixtures: FixtureSet): Promise<PkfareFake> {
  const fake = await createPkfareFake({ port: 0, fixtures });
  fakes.push(fake);
  return fake;
}

const post = (fake: PkfareFake, path: string): Promise<Response> =>
  fetch(`${fake.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ authentication: fakeAuthentication() }),
  });

describe("the committed set", () => {
  it("[X-058 AC1] loads every file the manifest lists, indexed by the path each file recorded", () => {
    const set = loadFixtureSet();
    const listed = manifest().fixtures.map((entry) => entry.file);
    expect(set.fixtures.map((fixture) => fixture.file)).toEqual(listed);
    // Every file on disk but the manifest and its README is listed (X-057's manifest test guards the same).
    const onDisk = readdirSync(FIXTURE_DIR, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json") && entry.name !== MANIFEST_FILE)
      .map((entry) => `${entry.parentPath.slice(FIXTURE_DIR.length + 1)}/${entry.name}`)
      .sort();
    expect([...listed].sort()).toEqual(onDisk);
    expect(set.paths()).toEqual([...new Set(listed.map((file) => headerPath(FIXTURE_DIR, file)))].sort());
    for (const fixture of set.fixtures) {
      expect(fixture.path, fixture.file).toBe(headerPath(FIXTURE_DIR, fixture.file));
      expect(set.route(fixture.path)?.operation, fixture.file).toBe(fixture.operation);
    }
  });

  it("[X-058 AC1] serves each of the four operations at the one path its files recorded, and picks its default from the manifest", () => {
    const set = loadFixtureSet();
    const defaults = SERVED_OPERATIONS.map((operation) => {
      const paths = new Set(set.fixturesOf(operation).map((fixture) => fixture.path));
      expect(paths.size, operation).toBe(1);
      return [operation, [...paths][0], set.defaultOf(operation)?.file];
    });
    expect(defaults).toEqual([
      ["Shopping", "/json/shoppingV10", "shopping/success.json"],
      ["PrecisePricing", "/json/precisePricing_V12", "precise-pricing/success.json"],
      ["Penalty", "/json/penaltyV4", "penalty/success.json"],
      // No manifest entry "AncillaryPricing" (it is missing): its one file, the refusal B069 (R1).
      ["AncillaryPricing", "/json/ancillaryPricingV7", "ancillary-pricing/ancillary-offline.json"],
    ]);
    // The manifest names a default by the entry of the operation's name, wherever one exists.
    for (const operation of SERVED_OPERATIONS) {
      const named = manifest().fixtures.find((entry) => entry.entry === operation);
      if (named !== undefined) {
        expect(set.defaultOf(operation)?.file, operation).toBe(named.file);
      }
    }
    expect(manifest().missing.some((entry) => entry.entry === "AncillaryPricing")).toBe(true);
  });
});

describe("routing by the recorded paths only", () => {
  it("[X-058 AC1] serves a path that a file recorded and no other: the recorder's table of paths is not read", async () => {
    // A copy of Shopping's answer whose header recorded another version's path: the fake serves that path, and the
    // recorder's default path (PKFARE_OPERATIONS) answers its 404, because no file of this set recorded it.
    const dir = copySet(["shopping/success.json"]);
    editHeader(dir, "shopping/success.json", "path", "/json/shoppingV4");
    const fake = await startFake(loadFixtureSet(dir));
    expect(fake.fixtures.paths()).toEqual(["/json/shoppingV4"]);
    expect((await post(fake, "/json/shoppingV4")).status).toBe(200);
    expect(PKFARE_OPERATIONS.Shopping.path).toBe("/json/shoppingV10");
    expect((await post(fake, "/json/shoppingV10")).status).toBe(404);
  });

  it("[X-058 AC1] answers an operation without a fixture with the fake's error that names it", async () => {
    // PrecisePricing with two files and neither the manifest entry of its name: no default to answer with.
    const dir = copySet(
      ["precise-pricing/success.json", "precise-pricing/order-c.json", "shopping/success.json"],
      (entries) => entries.map((entry) => ({ ...entry, entry: null })),
      [
        {
          entry: "PrecisePricing",
          operation: "PrecisePricing",
          case: "success",
          reason: "a test's set",
          facts: [],
        },
      ],
    );
    const fake = await startFake(loadFixtureSet(dir));
    const response = await post(fake, "/json/precisePricing_V12");
    expect(response.status).toBe(501);
    const body = (await response.json()) as Record<string, { error: string; message: string }>;
    expect(body).not.toHaveProperty("errorCode");
    expect(body["pkfareStub"]?.error).toBe("no-fixture");
    expect(body["pkfareStub"]?.message).toContain("PrecisePricing has no fixture to answer with");
    expect(body["pkfareStub"]?.message).toContain("the manifest lists PrecisePricing as missing");
    expect(body["pkfareStub"]?.message).toContain("success, order-c");
    // Shopping's one file is its default; Penalty and AncillaryPricing have no file, so no path answers them.
    expect((await post(fake, "/json/shoppingV10")).status).toBe(200);
    expect((await post(fake, "/json/penaltyV4")).status).toBe(404);
    expect(() => fake.script("Penalty", { kind: "drop" })).toThrow(/Penalty has no recorded file/);
    // A test may still pick one of PrecisePricing's recorded files.
    fake.script("PrecisePricing", { kind: "fixture", scenario: "order-c" });
    expect((await post(fake, "/json/precisePricing_V12")).status).toBe(200);
  });
});

describe("a set it cannot serve", () => {
  it("[X-058 AC1] fails at once, naming the file, when the manifest or a file cannot be read or disagrees", () => {
    const empty = mkdtempSync(join(tmpdir(), "pkfare-fake-set-"));
    temporary.push(empty);
    expect(loadError(empty)).toBe("manifest.json: cannot be read");

    const gone = copySet(["penalty/success.json"]);
    rmSync(join(gone, "penalty", "success.json"));
    expect(loadError(gone)).toBe("penalty/success.json: cannot be read");

    const wrongScenario = copySet(["penalty/success.json"]);
    editHeader(wrongScenario, "penalty/success.json", "scenario", "other");
    expect(loadError(wrongScenario)).toMatch(/^penalty\/success\.json: its header must name its folder/);

    const badPath = copySet(["penalty/success.json"]);
    editHeader(badPath, "penalty/success.json", "path", "https://api.pkfare.com/json/penaltyV4");
    expect(loadError(badPath)).toMatch(/^penalty\/success\.json: its header must record the path/);

    const wrongOperation = copySet(["penalty/success.json"], (entries) =>
      entries.map((entry) => ({ ...entry, operation: "Shopping" })),
    );
    expect(loadError(wrongOperation)).toMatch(/must name Penalty, the operation of its folder/);

    const twice = copySet(["penalty/success.json"], (entries) => [...entries, ...entries]);
    expect(loadError(twice)).toBe("penalty/success.json: listed twice in manifest.json");

    const notJson = copySet(["penalty/success.json"]);
    writeFileSync(join(notJson, "penalty", "success.json"), "{ secret-looking text");
    const message = loadError(notJson);
    expect(message).toBe("penalty/success.json: not JSON");
    expect(message).not.toContain("secret-looking");
  });

  it("[X-058 AC1] refuses one path recorded by two operations, and two paths for one operation it serves", () => {
    const shared = copySet(["shopping/success.json", "penalty/success.json"]);
    editHeader(shared, "penalty/success.json", "path", "/json/shoppingV10");
    expect(loadError(shared)).toMatch(/penalty\/success\.json: its path is also recorded by Shopping/);

    const split = copySet(["shopping/success.json", "shopping/tg-bkk-sin.json"]);
    editHeader(split, "shopping/tg-bkk-sin.json", "path", "/json/shoppingV4");
    expect(loadError(split)).toMatch(/^Shopping: its files record 2 paths/);
  });
});

describe("the order operations' paths (X-064)", () => {
  it("[X-064 AC1] serves each of the five order operations at the one path its files recorded, and refuses two", () => {
    const set = loadFixtureSet();
    // ORDER_OPERATIONS of src/fixture-set.ts, in the order of X-064's step 3 (test/orders.test.ts pins the constant).
    const orderOperations = [
      "PreciseBooking",
      "OrderPricing",
      "Ticketing",
      "OrderDetail",
      "CancelOrder",
    ] as const;
    expect(
      orderOperations.map((operation) => [
        operation,
        [...new Set(set.fixturesOf(operation).map((f) => f.path))],
      ]),
    ).toEqual([
      ["PreciseBooking", ["/json/preciseBooking_V8"]],
      ["OrderPricing", ["/json/orderPricingV6"]],
      ["Ticketing", ["/json/ticketing"]],
      ["OrderDetail", ["/json/orderDetail/v14"]],
      ["CancelOrder", ["/json/cancel"]],
    ]);
    const split = copySet(["precise-booking/success.json", "precise-booking/order-to-cancel.json"]);
    editHeader(split, "precise-booking/order-to-cancel.json", "path", "/json/preciseBooking_V5");
    expect(loadError(split)).toMatch(/^PreciseBooking: its files record 2 paths/);
  });
});
