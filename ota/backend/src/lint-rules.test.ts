// Logging goes through the injected pino logger and configuration through @velexis/config (conventions §1, §7). The
// root ESLint config enforces both with `no-console` and `n/no-process-env`; these tests prove the two rules are active
// for this package and that no file of it breaks or switches off either. They also prove that `fetch` and the HTTP
// clients are refused outside src/supply/adapters/amadeus/ (OADR-0001 point 1, OBE-018), since X-060 outside every
// adapter of src/supply/adapters/, and the boundary between business code and the adapters (X-060).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { ESLint } from "eslint";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { APP_DIR } from "./config";

const REPO_ROOT = join(APP_DIR, "..", "..");
const RULES = ["no-console", "n/no-process-env"] as const;
/** A disable comment naming either rule. Built from parts, so this file does not match itself. */
const DISABLE_COMMENT = new RegExp(`${["eslint", "disable"].join("-")}[^\\n]*(no-console|no-process-env)`);
/** The identifiers the two rules report: `console` of `console.*` and `process` of `process.env`. */
const RULE_IDENTIFIERS: ReadonlySet<string> = new Set(["console", "process"]);

/** The TypeScript files of src/ and test/. */
function packageFiles(): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        return walk(path);
      }
      return entry.name.endsWith(".ts") ? [path] : [];
    });
  return [...walk(join(APP_DIR, "src")), ...walk(join(APP_DIR, "test"))];
}

/**
 * True when ESLint must parse the file to know what the two rules report in it. Both report an identifier only:
 * `no-console` a reference to `console`, `n/no-process-env` a member expression on `process`. TypeScript's parser
 * (syntax only, no program) finds every identifier with that name, written with `\u` escapes too, and the file goes
 * to ESLint when it has one. So does a file with a comment that names ESLint (a directive, which ESLint can report
 * as unused) and a file TypeScript cannot parse, which ESLint's TypeScript parser reports as a fatal problem. In
 * every other file neither rule can report anything, as TypeScript's syntax tree of it is complete. (ESLint's parser
 * also refuses a few constructs that TypeScript parses and leaves to its type checker, such as a modifier where none
 * is allowed: this scan reports such a file only when it has one of the two identifiers, and `pnpm typecheck` and
 * `pnpm lint` refuse it either way.)
 */
function needsLinting(file: string): boolean {
  const text = readFileSync(file, "utf8");
  if (text.includes("eslint")) {
    return true;
  }
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  // The syntax errors typescript-estree turns into ESLint's fatal "Parsing error" (it reads the same field).
  if (
    (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length > 0
  ) {
    return true;
  }
  const visit = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) && RULE_IDENTIFIERS.has(node.text)) || ts.forEachChild(node, visit) === true;
  return ts.forEachChild(source, visit) === true;
}

describe("lint rules of the OTA backend", () => {
  // Only the two rules run, and neither needs type information: parsing without the TypeScript project keeps it fast.
  // Files the root config ignores (the generated Amadeus types, OBE-017) give no result instead of an "ignored"
  // warning; the test of src/ and test/ below proves that nothing else is ignored.
  const eslint = new ESLint({
    cwd: REPO_ROOT,
    ruleFilter: ({ ruleId }) => RULES.some((rule) => rule === ruleId),
    overrideConfig: { languageOptions: { parserOptions: { projectService: false, project: null } } },
    warnIgnored: false,
  });

  let files: string[];
  /** The files ESLint lints, by its configuration: every file it does not ignore. */
  let linted: Set<string>;
  let results: ESLint.LintResult[];

  // Loading the root config with its plugins and parser takes about 1 s alone. Until wave 27 ESLint then parsed every
  // file of the package (367 files, about 180 000 lines): 9.4 s for this test file on an idle 4-CPU machine and from
  // 11 s to 32 s under the full parallel `pnpm test` there (from 45 s to more than 60 s in wave 26's integration
  // runs), almost all of it typescript-estree's parse. Now TypeScript's parser (syntax only, about 1 s for all the
  // files) finds the files in which the two rules can report something, and ESLint lints those (28 of the 357 files
  // it lints in wave 27; see `needsLinting`): 3.5 s idle and from 7 s to 17 s under the full parallel `pnpm test`. It
  // happens once, in this hook with its own budget (60 s), as in the platform backend's package.test.ts, so the tests
  // below measure only their own work and a loaded machine cannot time them out. The hook gives the event loop back
  // between files, so vitest's worker keeps answering its RPC calls.
  beforeAll(async () => {
    await eslint.calculateConfigForFile(join(APP_DIR, "src/main.ts"));
    files = packageFiles();
    linted = new Set();
    const candidates: string[] = [];
    for (const file of files) {
      if (!(await eslint.isPathIgnored(file))) {
        linted.add(file);
        if (needsLinting(file)) {
          candidates.push(file);
        }
      }
      await setImmediate();
    }
    // (ESLint would lint its cwd, the whole repository, for an empty list.)
    results = candidates.length === 0 ? [] : await eslint.lintFiles(candidates);
  }, 60_000);

  it("reports console.* and process.env in this package's code", async () => {
    const [result] = await eslint.lintText(
      'console.log("x");\nexport const value = process.env["DATABASE_URL"];\n',
      { filePath: join(APP_DIR, "lint-probe.ts") },
    );

    expect(result?.messages.map((message) => message.ruleId).sort()).toEqual([
      "n/no-process-env",
      "no-console",
    ]);
  });

  it("has both rules on at error level for the sources, entry points and tests", async () => {
    for (const file of [
      "src/main.ts",
      "src/worker.ts",
      "src/cli.ts",
      "src/config.ts",
      "test/helpers/ports.ts",
    ]) {
      const config = (await eslint.calculateConfigForFile(join(APP_DIR, file))) as {
        rules: Record<string, unknown>;
      };
      for (const rule of RULES) {
        const setting = config.rules[rule];
        expect([2, "error"]).toContain(Array.isArray(setting) ? setting[0] : setting);
      }
    }
  });

  it("finds no console.* and no process.env in src/ and test/ [OBE-001 AC4]", () => {
    expect(files.map((file) => relative(APP_DIR, file))).toEqual(
      expect.arrayContaining(["src/main.ts", "src/worker.ts", "src/cli.ts", "src/config.ts"]),
    );
    // Only generated code is skipped: ESLint lints every hand-written file of src/ and test/ (`linted`: the files
    // its configuration does not ignore, the same that lintFiles gives a result for).
    expect(
      files
        .filter((file) => !linted.has(file))
        .map((file) => relative(APP_DIR, file))
        .filter((file) => !file.startsWith("src/supply/adapters/amadeus/generated/")),
    ).toEqual([]);

    const problems = results.flatMap((result) =>
      result.messages.map(
        (message) => `${relative(APP_DIR, result.filePath)}:${message.line} ${message.ruleId}`,
      ),
    );
    expect(problems).toEqual([]);
  });

  it("[OBE-111] skips the generated Amadeus types in their folder since OBE-111", () => {
    // The root config's ignore entry follows the folder: a stale entry would lint the generated files, and the test
    // above would not see it, because it leaves that folder out.
    const generated = files
      .map((file) => relative(APP_DIR, file))
      .filter((file) => file.startsWith("src/supply/adapters/amadeus/generated/"));

    expect(generated).toEqual(expect.arrayContaining(["src/supply/adapters/amadeus/generated/index.ts"]));
    expect(generated.filter((file) => linted.has(join(APP_DIR, file)))).toEqual([]);
  });

  it("never switches the two rules off with a disable comment", () => {
    const offenders = packageFiles().filter((file) => DISABLE_COMMENT.test(readFileSync(file, "utf8")));

    expect(offenders.map((file) => relative(APP_DIR, file))).toEqual([]);
  });
});

// Only src/supply/adapters/amadeus/ talks to Amadeus (OADR-0001 point 1, OBE-018): the root config forbids `fetch` and
// the HTTP clients in the rest of the package's production code. `pnpm lint` checks the files; these probes prove the
// rules are on where they must be and off where the client lives.
describe("the Amadeus-only HTTP rules of the OTA backend [OBE-018]", () => {
  const AMADEUS_RULES = [
    "no-restricted-globals",
    "no-restricted-properties",
    "no-restricted-imports",
  ] as const;
  const eslint = new ESLint({
    cwd: REPO_ROOT,
    ruleFilter: ({ ruleId }) => AMADEUS_RULES.some((rule) => rule === ruleId),
    overrideConfig: { languageOptions: { parserOptions: { projectService: false, project: null } } },
    warnIgnored: false,
  });
  const PROBE = [
    'import { createServer } from "node:http";',
    'import { request } from "node:https";',
    'import { fetch as undiciFetch } from "undici";',
    'import http from "node:http";',
    'import * as https from "node:https";',
    'export const viaGlobal = fetch("https://test.travel.api.amadeus.com/v2/shopping/flight-offers");',
    'export const viaGlobalThis = globalThis.fetch("https://test.travel.api.amadeus.com");',
    "export { createServer, request, undiciFetch, http, https };",
    "",
  ].join("\n");

  /** `line ruleId` of every message the probe gets at `path` (relative to the package). */
  async function problems(path: string): Promise<string[]> {
    const [result] = await eslint.lintText(PROBE, { filePath: join(APP_DIR, path) });
    return (result?.messages ?? []).map((message) => `${message.line} ${message.ruleId}`);
  }

  // Loading the root config with its plugins and parser takes about 1 s here and up to 10 s under a full parallel
  // `pnpm test` (as above): once, in this hook with its own timeout.
  beforeAll(async () => {
    await eslint.calculateConfigForFile(join(APP_DIR, "src/main.ts"));
  }, 60_000);

  it("refuses fetch, globalThis.fetch and HTTP client imports outside src/supply/adapters/amadeus/, and allows an HTTP server", async () => {
    // Lines 4 and 5: the default and namespace imports of node:http(s), which reach `request` without naming it.
    const expected = [
      "2 no-restricted-imports",
      "3 no-restricted-imports",
      "4 no-restricted-imports",
      "5 no-restricted-imports",
      "6 no-restricted-globals",
      "7 no-restricted-properties",
    ];

    expect(await problems("src/bookings/lint-probe.ts")).toEqual(expected);
    expect(await problems("src/common/http/lint-probe.ts")).toEqual(expected);
  });

  it("allows them in src/supply/adapters/amadeus/ and in unit tests", async () => {
    expect(await problems("src/supply/adapters/amadeus/lint-probe.ts")).toEqual([]);
    expect(await problems("src/bookings/lint-probe.test.ts")).toEqual([]);
  });

  it("keeps the dependency rule of ADR-0002 next to them", async () => {
    const [result] = await eslint.lintText('export { x } from "@velexis/platform-backend";\n', {
      filePath: join(APP_DIR, "src/bookings/lint-probe.ts"),
    });

    expect(result?.messages.map((message) => message.ruleId)).toEqual(["no-restricted-imports"]);
  });
});

// The boundary between business code and the supplier adapters (X-060; OADR-0019 item 7; multi-supplier plan §4.2,
// "Proof"). The root config holds three rules for the OTA backend's production code: (1) business code, every file of
// src/ outside src/supply/, imports nothing from src/supply/adapters/ (until OBE-141, except the files of
// ADAPTER_IMPORT_LIST); (2) an adapter imports no business module; (3) only the adapters have `fetch` and the HTTP
// clients. A later block of the flat config replaces a rule's options for its files, so each block keeps the patterns
// that the earlier ones set (ADR-0002's, and outside the adapters the HTTP clients): the cases below prove it for
// each. The list's own tests compare it with a scan of src/ and with its copy as X-060 merged it (X-060 steps 4 and
// 5). 2026-12-10 (OBE-141, its step 3): the list is gone, so rule 1 has no exception. The scan finds no business file
// that imports an adapter, the root config exports no list, and each file the list ever held gets every form of an
// adapter import refused; the copies of the list stay as the record of what it held and as the inputs of
// `listProblems`' own case.

/** An entry of ADAPTER_IMPORT_LIST in eslint.config.mjs: a file (relative to ota/backend) and its removers. */
interface AdapterImportEntry {
  readonly file: string;
  readonly removedBy: readonly string[];
}

/**
 * ADAPTER_IMPORT_LIST as X-060 merged it (X-060 step 5): the business files that import an adapter at its merge base,
 * each with the task that removes its import. The list may lose entries, and this copy stays as it is; the list gains
 * none but the two of LATER_ENTRIES. The wave integrator brings the list and this copy to the merged tree when X-060
 * merges (the block's note of 2026-11-28). Proposed (lead), made after the owner's go for wave 73 and named in the
 * wave's report, where the owner may change it: the copy also pins each entry's removers, so an entry whose removers
 * differ from the copy's fails (`listProblems`). 2026-11-29: accepted with the owner's go for wave 74 ("keep the
 * proposals").
 */
const LIST_AT_MERGE: readonly AdapterImportEntry[] = [
  { file: "src/bookings/booking-changes.service.ts", removedBy: ["OBE-137"] },
  { file: "src/bookings/booking-orchestrator.service.ts", removedBy: ["OBE-128", "OBE-130", "OBE-132"] },
  { file: "src/bookings/booking-sync.service.ts", removedBy: ["OBE-134"] },
  { file: "src/bookings/bookings.module.ts", removedBy: ["OBE-141"] },
  { file: "src/bookings/cancellation.service.ts", removedBy: ["OBE-136"] },
  { file: "src/bookings/reconcile.service.ts", removedBy: ["OBE-141"] },
  { file: "src/bookings/ticketing.service.ts", removedBy: ["OBE-133"] },
  { file: "src/checkout/ancillaries.service.ts", removedBy: ["OBE-130"] },
  { file: "src/checkout/checkout.module.ts", removedBy: ["OBE-141"] },
  { file: "src/cli.ts", removedBy: ["OBE-141"] },
  { file: "src/console/amadeus-tools.guard.ts", removedBy: ["OBE-138"] },
  { file: "src/console/console-booking-actions.service.ts", removedBy: ["OBE-137"] },
  { file: "src/console/console.module.ts", removedBy: ["OBE-141"] },
  { file: "src/console/pnr-import.service.ts", removedBy: ["OBE-138"] },
  { file: "src/console/queue-poller.processor.ts", removedBy: ["OBE-138"] },
  { file: "src/console/queues.service.ts", removedBy: ["OBE-138"] },
  { file: "src/console/raw-amadeus.service.ts", removedBy: ["OBE-138"] },
  { file: "src/console/review-closure.service.ts", removedBy: ["OBE-135"] },
  { file: "src/identity/staff/staff-auth.service.ts", removedBy: ["OBE-138"] },
  { file: "src/jobs/jobs.module.ts", removedBy: ["OBE-141"] },
  { file: "src/payments/card-fees.ts", removedBy: ["OBE-131"] },
  { file: "src/payments/payments.module.ts", removedBy: ["OBE-141"] },
  { file: "src/shopping/priced-offers.service.ts", removedBy: ["OBE-120"] },
  { file: "src/shopping/searches.service.ts", removedBy: ["OBE-115"] },
  { file: "src/shopping/shopping.module.ts", removedBy: ["OBE-141"] },
  { file: "src/shopping/upsell.service.ts", removedBy: ["OBE-121"] },
];

/**
 * The only entries the list may gain after X-060 (the lead's ruling S16): the re-exports that OBE-127 and OBE-128
 * keep until OBE-141, if they merge after X-060.
 */
const LATER_ENTRIES: readonly AdapterImportEntry[] = [
  { file: "src/bookings/order-recorder.ts", removedBy: ["OBE-141"] },
  { file: "src/bookings/order-request.builder.ts", removedBy: ["OBE-141"] },
];

const TASK_ID = /^[A-Z]{1,4}-\d{3}$/;
const SRC_DIR = join(APP_DIR, "src");
const SUPPLY_DIR = join(SRC_DIR, "supply");
const ADAPTERS_DIR = join(SUPPLY_DIR, "adapters");

/** True when `path` is `dir` or lies under it. */
function isUnder(dir: string, path: string): boolean {
  return path === dir || path.startsWith(`${dir}${sep}`);
}

/** The TypeScript files under `dir`. */
function typeScriptFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return typeScriptFiles(path);
    }
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/**
 * The module specifiers of `source` (the file at `file`) that resolve into src/supply/adapters/: static and type
 * imports, re-exports, `import()` and `require()`, as TypeScript's pre-processor reads them (as the storefront's
 * module-direction.test.ts does).
 */
function adapterImportsOf(file: string, source: string): string[] {
  return ts
    .preProcessFile(source, true, true)
    .importedFiles.map((imported) => imported.fileName)
    .filter(
      (specifier) => specifier.startsWith(".") && isUnder(ADAPTERS_DIR, resolve(dirname(file), specifier)),
    );
}

/** The business files (of src/ outside src/supply/, tests left out) that import an adapter, relative to ota/backend. */
function adapterImporters(): string[] {
  return typeScriptFiles(SRC_DIR)
    .filter((file) => !file.endsWith(".test.ts") && !isUnder(SUPPLY_DIR, file))
    .filter((file) => adapterImportsOf(file, readFileSync(file, "utf8")).length > 0)
    .map((file) => relative(APP_DIR, file).split(sep).join("/"))
    .sort();
}

/**
 * What is wrong with `list`, given the business files that import an adapter (`importers`): an entry without a task,
 * an entry that is neither in LIST_AT_MERGE nor one of LATER_ENTRIES, an entry with other removers than there, an entry
 * whose file imports no adapter, an entry listed twice and an importer that the list leaves out.
 */
function listProblems(list: readonly AdapterImportEntry[], importers: readonly string[]): string[] {
  const allowed = new Map(
    [...LIST_AT_MERGE, ...LATER_ENTRIES].map((entry) => [entry.file, entry.removedBy.join(" ")]),
  );
  const files = list.map((entry) => entry.file);
  const problems: string[] = [];
  for (const entry of list) {
    const removers = entry.removedBy.join(" ");
    if (entry.removedBy.length === 0 || !entry.removedBy.every((task) => TASK_ID.test(task))) {
      problems.push(`${entry.file}: names no task`);
    }
    const expected = allowed.get(entry.file);
    if (expected === undefined) {
      problems.push(`${entry.file}: a new entry`);
    } else if (expected !== removers) {
      problems.push(`${entry.file}: removed by "${removers}", not by "${expected}"`);
    }
    if (!importers.includes(entry.file)) {
      problems.push(`${entry.file}: imports no adapter`);
    }
    if (files.indexOf(entry.file) !== files.lastIndexOf(entry.file)) {
      problems.push(`${entry.file}: listed twice`);
    }
  }
  for (const file of importers) {
    if (!files.includes(file)) {
      problems.push(`${file}: imports an adapter and is not on the list`);
    }
  }
  return problems;
}

/** ADAPTER_IMPORT_LIST of the root config; none once OBE-141 has removed it. */
async function adapterImportList(): Promise<readonly AdapterImportEntry[]> {
  const config = (await import(pathToFileURL(join(REPO_ROOT, "eslint.config.mjs")).href)) as {
    ADAPTER_IMPORT_LIST?: readonly AdapterImportEntry[];
  };
  return config.ADAPTER_IMPORT_LIST ?? [];
}

/** The way from the file at `path` (relative to ota/backend) up to src/: "./", "../", "../../", … */
function upToSrc(path: string): string {
  const up = relative(dirname(join(APP_DIR, path)), SRC_DIR)
    .split(sep)
    .join("/");
  return up === "" ? "./" : `${up}/`;
}

/**
 * Every form of an adapter import (lines 1 to 6), an import of another adapter and of the adapters' folder itself
 * (lines 7 and 8: the rule covers every adapter, not only Amadeus's), and imports of other folders that business code
 * may make.
 */
function adapterImportProbe(path: string): string {
  const up = upToSrc(path);
  const adapter = `${up}supply/adapters/amadeus`;
  return [
    `import { AmadeusClient } from "${adapter}/amadeus.client";`,
    `import type { AmadeusCallContext } from "${adapter}/call-context";`,
    `export { AmadeusCallError } from "${adapter}/error-mapper";`,
    `export * from "${adapter}/limits";`,
    `export const lazy = () => import("${adapter}/amadeus-ping.command.js");`,
    `export type Client = typeof import("${adapter}/amadeus.client");`,
    `import { OtherClient } from "${up}supply/adapters/other/other.client";`,
    `import type { AdapterFolder } from "${up}supply/adapters";`,
    `import { TenantTx } from "${up}tenancy/tenant-tx";`,
    `import type { SupplierAdapter } from "${up}supply/interface";`,
    `import { SupplierRequestsRepository } from "${up}supply/supplier-requests.repository";`,
    "export { AmadeusClient, OtherClient, TenantTx, SupplierRequestsRepository };",
    "export type { AmadeusCallContext, AdapterFolder, SupplierAdapter };",
    "",
  ].join("\n");
}
const ADAPTER_IMPORT_PROBLEMS = [
  "1 no-restricted-imports",
  "2 no-restricted-imports",
  "3 no-restricted-imports",
  "4 no-restricted-imports",
  "5 no-restricted-syntax",
  "6 no-restricted-syntax",
  "7 no-restricted-imports",
  "8 no-restricted-imports",
];

/**
 * Every form of a business import from an adapter's file at `path` (lines 1 to 8, the six business modules), and the
 * imports an adapter may make: its own folder, src/supply/interface/, the call log, common, config, tenancy and cli.
 */
function businessImportProbe(path: string): string {
  const up = upToSrc(path);
  return [
    `import { Money } from "${up}pricing/pricing.types";`,
    `import type { CheckoutRow } from "${up}checkout/checkout.repository";`,
    `export { parseOffer } from "${up}shopping/offers.mapper";`,
    `export * from "${up}bookings/order-recorder";`,
    `import { CardFees } from "${up}payments/card-fees";`,
    `import { QueuesService } from "${up}console/queues.service";`,
    `export const lazy = () => import("${up}shopping/upsell.service.js");`,
    `export type Recorder = typeof import("${up}bookings/order-recorder");`,
    `import { IdGenerator } from "${up}common/ids";`,
    `import type { ApiConfig } from "${up}config";`,
    `import { TenantTx } from "${up}tenancy/tenant-tx";`,
    `import { commandOf } from "${up}cli";`,
    `import type { SupplierAdapter } from "${up}supply/interface";`,
    `import { SupplierRequestsRepository } from "${up}supply/supplier-requests.repository";`,
    'import { ownStep } from "./own-step";',
    "export { Money, CardFees, QueuesService, IdGenerator, TenantTx, commandOf, SupplierRequestsRepository, ownStep };",
    "export type { CheckoutRow, ApiConfig, SupplierAdapter };",
    "",
  ].join("\n");
}
const BUSINESS_IMPORT_PROBLEMS = [
  "1 no-restricted-imports",
  "2 no-restricted-imports",
  "3 no-restricted-imports",
  "4 no-restricted-imports",
  "5 no-restricted-imports",
  "6 no-restricted-imports",
  "7 no-restricted-syntax",
  "8 no-restricted-syntax",
];

/** `fetch`, `globalThis.fetch` and two HTTP clients (rule 3). */
const HTTP_PROBE = [
  'export const viaGlobal = fetch("https://api.supplier.example/v1/search");',
  'export const viaGlobalThis = globalThis.fetch("https://api.supplier.example");',
  'import { request } from "node:https";',
  'import axios from "axios";',
  "export { request, axios };",
  "",
].join("\n");
const HTTP_PROBLEMS = [
  "1 no-restricted-globals",
  "2 no-restricted-properties",
  "3 no-restricted-imports",
  "4 no-restricted-imports",
];

/** ADR-0002's two patterns (lines 1 and 2) and two HTTP clients (lines 3 and 4). */
const KEPT_PATTERNS_PROBE = [
  'export { x } from "@velexis/platform-backend";',
  'import { y } from "../../../packages/db/src/index";',
  'import { request } from "node:https";',
  'import axios from "axios";',
  "export { y, request, axios };",
  "",
].join("\n");

describe("the boundary between business code and the supplier adapters [X-060]", () => {
  const BOUNDARY_RULES = [
    "no-restricted-imports",
    "no-restricted-syntax",
    "no-restricted-globals",
    "no-restricted-properties",
  ] as const;
  const eslint = new ESLint({
    cwd: REPO_ROOT,
    ruleFilter: ({ ruleId }) => BOUNDARY_RULES.some((rule) => rule === ruleId),
    overrideConfig: { languageOptions: { parserOptions: { projectService: false, project: null } } },
    warnIgnored: false,
  });

  let list: readonly AdapterImportEntry[];
  let importers: string[];

  /** The messages `code` gets at `path` (relative to the package). */
  async function messagesAt(code: string, path: string): Promise<ESLint.LintResult["messages"]> {
    const [result] = await eslint.lintText(code, { filePath: join(APP_DIR, path) });
    return result?.messages ?? [];
  }

  /** `line ruleId` of every message `code` gets at `path`. */
  async function problems(code: string, path: string): Promise<string[]> {
    return (await messagesAt(code, path)).map((message) => `${message.line} ${message.ruleId}`);
  }

  // Loading the root config with its plugins and parser takes about 1 s here and up to 10 s under a full parallel
  // `pnpm test` (as above), and the scan of src/ reads every file once: both in this hook with its own budget.
  beforeAll(async () => {
    await eslint.calculateConfigForFile(join(APP_DIR, "src/main.ts"));
    list = await adapterImportList();
    importers = adapterImporters();
  }, 60_000);

  it("refuses an adapter import from business code in each form, at any depth of src/ (rule 1)", async () => {
    for (const path of [
      "src/bookings/lint-probe.ts",
      "src/console/lint-probe.ts",
      "src/identity/staff/lint-probe.ts",
      "src/lint-probe.ts",
    ]) {
      expect(await problems(adapterImportProbe(path), path)).toEqual(ADAPTER_IMPORT_PROBLEMS);
    }
    const messages = await messagesAt(
      adapterImportProbe("src/bookings/lint-probe.ts"),
      "src/bookings/lint-probe.ts",
    );
    for (const message of messages) {
      expect(message.message).toContain("imports nothing from src/supply/adapters/");
      // Since OBE-141 the message names no list: the rule has no exception.
      expect(message.message).toContain("no exception");
      expect(message.message).not.toContain("ADAPTER_IMPORT_LIST");
    }
  });

  it("allows an adapter import inside src/supply/ and in unit tests (rule 1)", async () => {
    for (const path of [
      "src/supply/engine/lint-probe.ts",
      "src/supply/readers/lint-probe.ts",
      "src/supply/lint-probe.ts",
      "src/bookings/lint-probe.test.ts",
    ]) {
      expect(await problems(adapterImportProbe(path), path)).toEqual([]);
    }
  });

  it("refuses it in each file the list held: the rule has no exception (rule 1, step 4; OBE-141 step 3)", async () => {
    // The list is gone (OBE-141): each file it held at X-060's merge or gained later gets every form refused.
    expect(list).toEqual([]);
    for (const entry of [...LIST_AT_MERGE, ...LATER_ENTRIES]) {
      expect(await problems(adapterImportProbe(entry.file), entry.file)).toEqual(ADAPTER_IMPORT_PROBLEMS);
    }
    // A neighbour of a listed file is refused: the list names files, not folders.
    expect(
      await problems(
        adapterImportProbe("src/bookings/booking-sync.mapper.ts"),
        "src/bookings/booking-sync.mapper.ts",
      ),
    ).toEqual(ADAPTER_IMPORT_PROBLEMS);
  });

  it("refuses a business import from an adapter in each form, and allows what an adapter imports (rule 2)", async () => {
    for (const path of [
      "src/supply/adapters/amadeus/lint-probe.ts",
      "src/supply/adapters/pkfare/lint-probe.ts",
      "src/supply/adapters/pkfare/orders/lint-probe.ts",
      "src/supply/adapters/lint-probe.ts",
    ]) {
      expect(await problems(businessImportProbe(path), path)).toEqual(BUSINESS_IMPORT_PROBLEMS);
    }
    const messages = await messagesAt(
      businessImportProbe("src/supply/adapters/amadeus/lint-probe.ts"),
      "src/supply/adapters/amadeus/lint-probe.ts",
    );
    for (const message of messages) {
      expect(message.message).toContain("never a business module");
    }
    // A folder of its own adapter may share a business module's name.
    expect(
      await problems(
        'export { orderOf } from "../bookings";\nexport { offerOf } from "./shopping";\n',
        "src/supply/adapters/pkfare/orders/lint-probe.ts",
      ),
    ).toEqual([]);
  });

  it("allows a business import in an adapter's unit tests (rule 2)", async () => {
    const path = "src/supply/adapters/amadeus/lint-probe.test.ts";

    expect(await problems(businessImportProbe(path), path)).toEqual([]);
  });

  it("refuses fetch and the HTTP clients in src/supply/engine/ and outside the adapters, and allows them in every adapter (rule 3)", async () => {
    for (const path of [
      "src/supply/engine/lint-probe.ts",
      "src/supply/interface/lint-probe.ts",
      "src/supply/lint-probe.ts",
      "src/bookings/lint-probe.ts",
      "src/bookings/reconcile.service.ts",
    ]) {
      expect(await problems(HTTP_PROBE, path)).toEqual(HTTP_PROBLEMS);
    }
    for (const message of await messagesAt(HTTP_PROBE, "src/supply/engine/lint-probe.ts")) {
      expect(message.message).toContain("Only the supplier adapters in src/supply/adapters/ make HTTP calls");
    }
    for (const path of [
      "src/supply/adapters/amadeus/lint-probe.ts",
      "src/supply/adapters/pkfare/lint-probe.ts",
    ]) {
      expect(await problems(HTTP_PROBE, path)).toEqual([]);
    }
  });

  it("keeps the dependency rule of ADR-0002, and outside the adapters the HTTP clients, in each block", async () => {
    const everything = [
      "1 no-restricted-imports",
      "2 no-restricted-imports",
      "3 no-restricted-imports",
      "4 no-restricted-imports",
    ];

    // Rule 1's block (business code, the file the list once held included), rule 3's alone (src/supply/ outside the
    // adapters), rule 2's.
    expect(await problems(KEPT_PATTERNS_PROBE, "src/bookings/lint-probe.ts")).toEqual(everything);
    expect(await problems(KEPT_PATTERNS_PROBE, "src/bookings/reconcile.service.ts")).toEqual(everything);
    expect(await problems(KEPT_PATTERNS_PROBE, "src/supply/engine/lint-probe.ts")).toEqual(everything);
    expect(await problems(KEPT_PATTERNS_PROBE, "src/supply/adapters/amadeus/lint-probe.ts")).toEqual(
      everything.slice(0, 2),
    );
  });

  it("finds an adapter import in each form a business file can write it", () => {
    const file = join(SRC_DIR, "bookings", "example.ts");
    const source = [
      'import { AmadeusClient } from "../supply/adapters/amadeus/amadeus.client";',
      'import type { AmadeusCallContext } from "../supply/adapters/amadeus/call-context";',
      'export { AmadeusCallError } from "../supply/adapters/amadeus/error-mapper";',
      'export * from "../supply/adapters";',
      'const lazy = () => import("../supply/adapters/amadeus/amadeus-ping.command.js");',
      'type Client = typeof import("../supply/adapters/amadeus/amadeus.client");',
      'const required = require("../supply/adapters/amadeus/limits");',
      "// The connection resolver of src/supply/adapters/amadeus/ reads this.",
      'import type { SupplierAdapter } from "../supply/interface";',
      'import { readStoredOffer } from "../supply/readers";',
      'import { other } from "../supply-adapters/x";',
      'import { own } from "./adapters/amadeus";',
    ].join("\n");

    expect(adapterImportsOf(file, source)).toEqual([
      "../supply/adapters/amadeus/amadeus.client",
      "../supply/adapters/amadeus/call-context",
      "../supply/adapters/amadeus/error-mapper",
      "../supply/adapters",
      "../supply/adapters/amadeus/amadeus-ping.command.js",
      "../supply/adapters/amadeus/amadeus.client",
      "../supply/adapters/amadeus/limits",
    ]);
  });

  it("holds exactly the business files that import an adapter, by a fresh scan of src/: none (step 4; OBE-141)", async () => {
    expect([...list.map((entry) => entry.file)].sort()).toEqual(importers);
    // OBE-141 step 3: the root config no longer exports the list, and no business file imports an adapter.
    const config = (await import(pathToFileURL(join(REPO_ROOT, "eslint.config.mjs")).href)) as Record<
      string,
      unknown
    >;
    expect(config).not.toHaveProperty("ADAPTER_IMPORT_LIST");
    expect(importers).toEqual([]);
  });

  it("names the task that removes each entry (ruling S4)", () => {
    for (const entry of list) {
      expect(entry.removedBy.length, entry.file).toBeGreaterThan(0);
      for (const task of entry.removedBy) {
        expect(task, entry.file).toMatch(TASK_ID);
      }
    }
  });

  it("gains no entry beyond its copy as X-060 merged it and the two later entries of OBE-127 and OBE-128 (step 5)", () => {
    expect(listProblems(list, importers)).toEqual([]);
  });

  it("fails on a new entry, a later entry with another remover, a stale entry and an entry without a task (step 5)", () => {
    const files = LIST_AT_MERGE.map((entry) => entry.file);
    // Its copy, and its copy with the two later entries, are what the list may be.
    expect(listProblems(LIST_AT_MERGE, files)).toEqual([]);
    const withLater = [...LIST_AT_MERGE, ...LATER_ENTRIES];
    expect(listProblems(withLater, [...files, ...LATER_ENTRIES.map((entry) => entry.file)])).toEqual([]);
    // And it may shrink.
    expect(listProblems(LIST_AT_MERGE.slice(1), files.slice(1))).toEqual([]);

    const newFile = "src/bookings/booking-events.ts";
    expect(
      listProblems([...LIST_AT_MERGE, { file: newFile, removedBy: ["OBE-141"] }], [...files, newFile]),
    ).toEqual([`${newFile}: a new entry`]);
    expect(
      listProblems(
        [...LIST_AT_MERGE, { file: "src/bookings/order-recorder.ts", removedBy: ["OBE-127"] }],
        [...files, "src/bookings/order-recorder.ts"],
      ),
    ).toEqual(['src/bookings/order-recorder.ts: removed by "OBE-127", not by "OBE-141"']);
    expect(listProblems(LIST_AT_MERGE, files.slice(1))).toEqual([`${files[0]}: imports no adapter`]);
    const [first, ...rest] = LIST_AT_MERGE;
    expect(listProblems([{ file: first!.file, removedBy: [] }, ...rest], files)).toEqual([
      `${first!.file}: names no task`,
      `${first!.file}: removed by "", not by "${first!.removedBy.join(" ")}"`,
    ]);
    expect(listProblems([{ file: first!.file, removedBy: ["phase E"] }, ...rest], files)).toEqual([
      `${first!.file}: names no task`,
      `${first!.file}: removed by "phase E", not by "${first!.removedBy.join(" ")}"`,
    ]);
    expect(listProblems(rest, files)).toEqual([`${first!.file}: imports an adapter and is not on the list`]);
    expect(listProblems([...LIST_AT_MERGE, first!], files)).toEqual([
      `${first!.file}: listed twice`,
      `${first!.file}: listed twice`,
    ]);
  });
});
