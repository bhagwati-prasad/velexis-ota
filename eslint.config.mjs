// @ts-check
// Shared ESLint flat config for the whole monorepo (ADR-0002, docs/mvp/conventions.md).
// Every workspace package runs `eslint .` from its own folder; ESLint finds this file by walking up.
// Do not copy this file into packages. Do not loosen rules to get a change through (AGENTS.md §7).
import js from "@eslint/js";
import nextPlugin from "@next/eslint-plugin-next";
import prettierConfig from "eslint-config-prettier";
import nodePlugin from "eslint-plugin-n";
import noUnsanitized from "eslint-plugin-no-unsanitized";
import globals from "globals";
import tseslint from "typescript-eslint";

const TS_SOURCES = ["**/*.{ts,tsx,mts,cts}"];
const TYPED_SOURCES = [
  "platform/*/src/**/*.{ts,tsx}",
  "ota/*/src/**/*.{ts,tsx}",
  "packages/*/src/**/*.{ts,tsx}",
  "platform/*/test/**/*.ts",
  "ota/*/test/**/*.ts",
  "packages/*/test/**/*.ts",
];
const NEXT_APPS = ["platform/frontend", "platform/admin", "ota/admin"];
const BROWSER_JS = ["ota/frontend/**/*.js", "ota/sdk/src/**/*.js"];
// The guidebook's site code: classic browser scripts (no modules, so the site opens from file://).
const GUIDEBOOK_JS = ["guidebook/assets/js/**/*.js"];
const NODE_CODE = [
  "platform/**/*.{ts,tsx,js,mjs}",
  "ota/backend/**/*.{ts,js,mjs}",
  "ota/admin/**/*.{ts,tsx}",
  "packages/**/*.{ts,js,mjs}",
];
const TESTS = ["**/*.test.{ts,tsx,js}", "**/test/**/*.{ts,tsx,js}", "**/*.e2e.ts"];

/**
 * Restricted import patterns per area (ADR-0002 dependency rules): a gitignore-style `group` or a `regex`, which
 * ESLint matches against the import's specifier as written.
 * @typedef {{group: string[], message: string} | {regex: string, message: string}} ImportPattern
 */
const relativeIntoPackages = {
  group: ["**/packages/*/src/**", "../../packages/**", "../../../packages/**"],
  message:
    "Import shared code by its @velexis/* package name, never by a relative path into another package.",
};
const restrict = (/** @type {ImportPattern[]} */ patterns) => ({
  "no-restricted-imports": ["error", { patterns: [relativeIntoPackages, ...patterns] }],
});
const otaNeverImportsPlatform = {
  group: ["@velexis/platform-*"],
  message: "ota/* never imports from platform/*. Share code through packages/*.",
};

/**
 * The OTA backend's supplier boundary (X-060; OADR-0001 point 1, OBE-018; OADR-0019 item 7; multi-supplier plan §4.2,
 * "Proof"). Three rules hold for its production code; unit tests are excepted, as in OBE-018's rule:
 * 1. Business code, every file of ota/backend/src outside src/supply/, imports nothing from src/supply/adapters/: no
 *    static, type-only or re-exported import, no lazy `import()` and no `import("…")` type. Business code reaches a
 *    supplier through the ingestion engine's module. The files that still import the Amadeus adapter until phase E
 *    ends are the entries of ADAPTER_IMPORT_LIST below.
 * 2. An adapter, a file under src/supply/adapters/, imports its own folder, src/supply/interface/, the common call log
 *    (src/supply/supplier-requests.repository.ts) and the infrastructure that the Amadeus files import (common,
 *    config, tenancy, cli), never a business module (BUSINESS_MODULES).
 * 3. Only the adapters make HTTP calls: no `fetch` and no HTTP client elsewhere in the OTA backend's code,
 *    src/supply/engine/ included.
 * A later block of this flat config replaces a rule's options for the files it matches, so each block below that sets
 * `no-restricted-imports` repeats the patterns that the earlier blocks set for its files (ADR-0002's, and outside the
 * adapters the HTTP clients); lint-rules.test.ts proves it for each. Proposed (lead), made after the owner's go for
 * wave 73 and named in the wave's report, where the owner may change it: the exception of an adapter's unit tests from
 * rule 2 (X-060 step 1 excepts tests from rule 1 only) and the three rules' messages. 2026-11-29: accepted with the
 * owner's go for wave 74 ("keep the proposals").
 */
const ADAPTERS_ONLY =
  "Only the supplier adapters in src/supply/adapters/ make HTTP calls (OADR-0001 point 1, X-060): no fetch and no HTTP client elsewhere in the OTA backend's code.";
const NO_ADAPTER_IMPORT =
  "Business code imports nothing from src/supply/adapters/ (X-060, OADR-0019 item 7): it reaches a supplier through the ingestion engine. ADAPTER_IMPORT_LIST in eslint.config.mjs names the files that still do until phase E ends; it only shrinks.";
const NO_BUSINESS_IMPORT =
  "An adapter imports its own folder, src/supply/interface/, the common call log and common, config, tenancy and cli, never a business module (X-060).";
// `default` too: `import https from "node:https"` would otherwise reach `https.request` past the named imports.
const HTTP_CLIENT_EXPORTS = ["default", "request", "get", "Agent", "ClientRequest", "globalAgent"];
/** The HTTP client packages of rule 3. */
const httpClientPackages = {
  group: [
    "undici",
    "undici/*",
    "node:http2",
    "http2",
    "node-fetch",
    "cross-fetch",
    "axios",
    "got",
    "ky",
    "superagent",
  ],
  message: ADAPTERS_ONLY,
};
/**
 * `no-restricted-imports` for the OTA backend's code outside the adapters: ADR-0002's patterns, the HTTP clients of
 * rule 3 and `patterns`.
 */
const outsideTheAdapters = (/** @type {ImportPattern[]} */ patterns) => ({
  "no-restricted-imports": [
    "error",
    {
      paths: ["node:http", "http", "node:https", "https"].map((name) => ({
        name,
        importNames: HTTP_CLIENT_EXPORTS,
        message: ADAPTERS_ONLY,
      })),
      patterns: [relativeIntoPackages, otaNeverImportsPlatform, httpClientPackages, ...patterns],
    },
  ],
});
/** A specifier that reaches src/supply/adapters/ from business code (rule 1). */
const ADAPTER_SPECIFIER = "(^|/)supply/adapters(/|$)";
/**
 * The business modules of rule 2 (X-060 step 2). A file under src/supply/adapters/ reaches a module of src/ through
 * two `../` or more; one `../` stays inside src/supply/adapters/, so an adapter's own folder may share such a name.
 */
const BUSINESS_MODULES = ["shopping", "checkout", "bookings", "payments", "console", "pricing"];
const BUSINESS_SPECIFIER = `^\\.\\./(\\.\\./)+(${BUSINESS_MODULES.join("|")})(/|$)`;
/**
 * `no-restricted-syntax` selectors for the two imports that `no-restricted-imports` does not see: a lazy `import()`
 * and a type written `import("…")`. An esquery regex cannot hold a `/`, so the selectors write it `\x2F`.
 */
const importExpressionsOf = (/** @type {string} */ specifier, /** @type {string} */ message) => {
  const regex = specifier.replaceAll("/", "\\x2F");
  return [
    { selector: `ImportExpression[source.value=/${regex}/]`, message },
    { selector: `TSImportType[source.value=/${regex}/]`, message },
  ];
};

/**
 * X-060 step 4 (the lead's ruling S4): the business files that import the Amadeus adapter at this task's merge base,
 * each with the task whose block takes that import away. Rule 1 leaves them out until then. The list only shrinks: the
 * task that takes a file's last adapter import away removes its entry, and OBE-141 removes the last entries and the
 * list. lint-rules.test.ts compares the list with a scan of src/ and with its copy of the list as X-060 merged it,
 * beyond which it accepts two entries only: `src/bookings/order-recorder.ts` from OBE-127 and
 * `src/bookings/order-request.builder.ts` from OBE-128, each removed by OBE-141 (the lead's ruling S16).
 * `file` is relative to ota/backend; `removedBy` names the task of phase D or E that removes the import. Proposed
 * (lead), made after the owner's go for wave 73 and named in the wave's report, where the owner may change it: the
 * list's name and form, and the three tasks of `src/bookings/booking-orchestrator.service.ts` (no block says which of
 * them takes its last adapter import away, so the import goes once all three have merged). 2026-11-29: accepted with
 * the owner's go for wave 74 ("keep the proposals").
 * @type {ReadonlyArray<{readonly file: string, readonly removedBy: readonly string[]}>}
 */
export const ADAPTER_IMPORT_LIST = Object.freeze([
  // OBE-137's acceptance: the contact change and the console booking actions go through the engine.
  { file: "src/bookings/booking-changes.service.ts", removedBy: ["OBE-137"] },
  // Create order (OBE-128), the price with extras (OBE-130) and the issue step (OBE-132) each take some of the
  // orchestrator's call lines away; no block names the task that takes the last import away.
  { file: "src/bookings/booking-orchestrator.service.ts", removedBy: ["OBE-128", "OBE-130", "OBE-132"] },
  { file: "src/bookings/booking-sync.service.ts", removedBy: ["OBE-134"] },
  // The Nest modules and cli.ts: ruling S4 and OBE-141 step 2.
  { file: "src/bookings/bookings.module.ts", removedBy: ["OBE-141"] },
  { file: "src/bookings/cancellation.service.ts", removedBy: ["OBE-136"] },
  // OBE-127 keeps a re-export of readCreatedOrder and the names that moved with it until OBE-141 (ruling S16).
  { file: "src/bookings/order-recorder.ts", removedBy: ["OBE-141"] },
  // OBE-135 keeps a re-export of RECONCILE_QUEUE_LIST_MAX until OBE-141 (ruling S4; OBE-141 step 3).
  { file: "src/bookings/reconcile.service.ts", removedBy: ["OBE-141"] },
  { file: "src/bookings/ticketing.service.ts", removedBy: ["OBE-133"] },
  { file: "src/checkout/ancillaries.service.ts", removedBy: ["OBE-130"] },
  { file: "src/checkout/checkout.module.ts", removedBy: ["OBE-141"] },
  // The `amadeus:ping` command, a type import and a lazy import.
  { file: "src/cli.ts", removedBy: ["OBE-141"] },
  // OBE-106's gate, the four tool files and staff-auth.service.ts: OBE-138's tools class (ruling S4).
  { file: "src/console/amadeus-tools.guard.ts", removedBy: ["OBE-138"] },
  { file: "src/console/console-booking-actions.service.ts", removedBy: ["OBE-137"] },
  { file: "src/console/console.module.ts", removedBy: ["OBE-141"] },
  { file: "src/console/pnr-import.service.ts", removedBy: ["OBE-138"] },
  { file: "src/console/queue-poller.processor.ts", removedBy: ["OBE-138"] },
  { file: "src/console/queues.service.ts", removedBy: ["OBE-138"] },
  { file: "src/console/raw-amadeus.service.ts", removedBy: ["OBE-138"] },
  // OBE-135's acceptance: the review closure uses Find order.
  { file: "src/console/review-closure.service.ts", removedBy: ["OBE-135"] },
  { file: "src/identity/staff/staff-auth.service.ts", removedBy: ["OBE-138"] },
  { file: "src/jobs/jobs.module.ts", removedBy: ["OBE-141"] },
  { file: "src/payments/card-fees.ts", removedBy: ["OBE-131"] },
  { file: "src/payments/payments.module.ts", removedBy: ["OBE-141"] },
  { file: "src/shopping/priced-offers.service.ts", removedBy: ["OBE-120"] },
  { file: "src/shopping/searches.service.ts", removedBy: ["OBE-115"] },
  { file: "src/shopping/shopping.module.ts", removedBy: ["OBE-141"] },
  { file: "src/shopping/upsell.service.ts", removedBy: ["OBE-121"] },
]);

/**
 * HTML sinks of browser code (the storefront, the SDK and the guidebook; see "Browser code" below): the plugin's
 * default sinks plus an iframe's `srcdoc`, `Document.parseHTMLUnsafe` and `DOMParser.parseFromString`.
 */
const NO_UNSANITIZED_RULES = {
  "no-unsanitized/method": [
    "error",
    {},
    { parseHTMLUnsafe: { properties: [0] }, parseFromString: { properties: [0] } },
  ],
  "no-unsanitized/property": ["error", {}, { srcdoc: {} }],
};

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.next/**",
      "**/.turbo/**",
      "**/coverage/**",
      "**/playwright-report/**",
      "**/test-results/**",
      "**/next-env.d.ts",
      "**/src/generated/**",
      // The Amadeus types of OADR-0001 point 2 (scripts/amadeus-types.mjs), generated and committed like the above.
      "ota/backend/src/supply/adapters/amadeus/generated/**",
      "release/**",
      ".local/**",
      // Reference material is never linted or edited (decisions.md §3).
      "docs/**",
    ],
  },
  {
    linterOptions: { reportUnusedDisableDirectives: "error" },
  },

  // Base JavaScript rules for every file.
  js.configs.recommended,
  {
    rules: {
      "no-console": "error",
      eqeqeq: ["error", "always"],
      "no-implicit-coercion": "error",
      "no-param-reassign": "error",
      "prefer-const": "error",
      "no-var": "error",
      "object-shorthand": "error",
      curly: ["error", "all"],
    },
  },

  // TypeScript: strict rules everywhere, type-aware rules only on sources covered by a tsconfig.
  ...tseslint.configs.strict.map((c) => ({ ...c, files: TS_SOURCES })),
  {
    files: TS_SOURCES,
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/no-non-null-assertion": "error",
      // NestJS modules and DI tokens use empty classes by design.
      "@typescript-eslint/no-extraneous-class": "off",
    },
  },
  {
    files: TYPED_SOURCES,
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/require-await": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/only-throw-error": "error",
    },
  },

  // Node code: configuration only through @velexis/config (conventions §1).
  {
    files: NODE_CODE,
    plugins: { n: nodePlugin },
    languageOptions: { globals: { ...globals.node } },
    rules: { "n/no-process-env": "error" },
  },
  {
    files: ["packages/config/**", "**/next.config.*", "**/vitest.*", "**/playwright.config.*"],
    rules: { "n/no-process-env": "off" },
  },
  {
    // Tool configuration files only, never an application source named `*.config.ts`
    // (platform/backend/src/common/http/throttler.config.ts reads its settings through @velexis/config).
    files: ["**/*.config.{ts,mjs,js}"],
    ignores: ["**/src/**"],
    rules: { "n/no-process-env": "off" },
  },

  // Dependency rules between areas (ADR-0002 §5).
  {
    files: ["packages/**"],
    rules: restrict([
      { group: ["@velexis/platform-*", "@velexis/ota-*"], message: "Packages never depend on apps." },
    ]),
  },
  {
    files: ["platform/**"],
    rules: restrict([
      {
        group: ["@velexis/ota-*"],
        message: "platform/* never imports from ota/*. Share code through packages/*.",
      },
    ]),
  },
  {
    files: ["ota/backend/**"],
    rules: restrict([otaNeverImportsPlatform]),
  },
  {
    // Rule 3 of the supplier boundary (above): the OTA backend's production code outside src/supply/adapters/ has no
    // fetch and no HTTP client (unit tests may call the API they test over HTTP).
    files: ["ota/backend/src/**/*.ts"],
    ignores: ["ota/backend/src/supply/adapters/**", "**/*.test.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        ...["fetch", "XMLHttpRequest", "WebSocket", "EventSource"].map((name) => ({
          name,
          message: ADAPTERS_ONLY,
        })),
      ],
      "no-restricted-properties": [
        "error",
        ...["globalThis", "global"].map((object) => ({ object, property: "fetch", message: ADAPTERS_ONLY })),
      ],
      ...outsideTheAdapters([]),
    },
  },
  {
    // Rule 1: business code imports nothing from src/supply/adapters/, except the files of ADAPTER_IMPORT_LIST.
    files: ["ota/backend/src/**/*.ts"],
    ignores: [
      "ota/backend/src/supply/**",
      "**/*.test.ts",
      ...ADAPTER_IMPORT_LIST.map((entry) => `ota/backend/${entry.file}`),
    ],
    rules: {
      ...outsideTheAdapters([{ regex: ADAPTER_SPECIFIER, message: NO_ADAPTER_IMPORT }]),
      "no-restricted-syntax": ["error", ...importExpressionsOf(ADAPTER_SPECIFIER, NO_ADAPTER_IMPORT)],
    },
  },
  {
    // Rule 2: an adapter imports no business module.
    files: ["ota/backend/src/supply/adapters/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      ...restrict([otaNeverImportsPlatform, { regex: BUSINESS_SPECIFIER, message: NO_BUSINESS_IMPORT }]),
      "no-restricted-syntax": ["error", ...importExpressionsOf(BUSINESS_SPECIFIER, NO_BUSINESS_IMPORT)],
    },
  },
  {
    files: ["ota/admin/**", "ota/frontend/**"],
    rules: restrict([
      { group: ["@velexis/platform-*"], message: "ota/* never imports from platform/*." },
      {
        group: ["@velexis/ota-backend", "@velexis/db", "@velexis/db/*", "@velexis/crypto"],
        message: "The OTA admin and the storefront reach the OTA backend only through @velexis/ota-sdk.",
      },
    ]),
  },
  {
    files: ["ota/sdk/src/**"],
    rules: {
      // The SDK has no runtime dependencies; @velexis/api-types is used in JSDoc types only (ADR-0019).
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            relativeIntoPackages,
            {
              group: ["@*", "node:*"],
              message: "The SDK has no runtime dependencies and no Node-only APIs (ADR-0019).",
            },
          ],
        },
      ],
    },
  },

  // Browser code: the storefront and the SDK never write untrusted HTML (conventions §4). Data reaches the storefront's
  // pages only through textContent and allowlisted attributes (ota/frontend/src/lib/dom.js); `el.innerHTML = data`
  // fails here (ota/frontend/test/lint.test.js). The plugin's default sinks (innerHTML, outerHTML,
  // insertAdjacentHTML, document.write, createContextualFragment, setHTMLUnsafe, import()) are joined by three more
  // HTML parsers: an iframe's `srcdoc`, `Document.parseHTMLUnsafe` and `DOMParser.parseFromString` (its nodes run
  // their event handlers once they are moved into the page).
  {
    files: BROWSER_JS,
    plugins: { "no-unsanitized": noUnsanitized },
    languageOptions: { globals: { ...globals.browser }, sourceType: "module" },
    rules: {
      ...NO_UNSANITIZED_RULES,
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.name='fetch']",
          message: "Storefront pages call the API only through the SDK client (src/lib/client.js).",
        },
      ],
    },
  },
  { files: ["ota/sdk/src/**/*.js"], rules: { "no-restricted-syntax": "off" } },

  // The guidebook (lead decisions (35d) and (35e) of 2026-11-20; guidebook/README.md): classic scripts that share one
  // namespace, window.VG, and read d3, marked and DOMPurify from the CDN (three.js through import(), never a global).
  // The storefront's HTML-sink rules apply: markdown reaches the page only as DOMPurify's output (core/markdown.js).
  {
    files: GUIDEBOOK_JS,
    plugins: { "no-unsanitized": noUnsanitized },
    languageOptions: {
      sourceType: "script",
      globals: {
        ...globals.browser,
        d3: "readonly",
        marked: "readonly",
        DOMPurify: "readonly",
        VG: "readonly",
      },
    },
    rules: NO_UNSANITIZED_RULES,
  },
  {
    // The two files that create the namespace when it does not exist yet (text.js also runs inside tools/build.mjs).
    files: ["guidebook/assets/js/core/text.js", "guidebook/assets/js/core/vg.js"],
    languageOptions: { globals: { VG: "writable" } },
  },

  // Next.js apps (portal, platform admin, OTA admin).
  {
    files: NEXT_APPS.map((app) => `${app}/**/*.{ts,tsx}`),
    plugins: { "@next/next": nextPlugin },
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    // Absolute paths: each app runs `eslint .` from its own folder, and the plugin resolves rootDir from the cwd.
    settings: { next: { rootDir: NEXT_APPS.map((app) => `${import.meta.dirname}/${app}`) } },
    rules: {
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs["core-web-vitals"].rules,
    },
  },

  // Tests: never leave focused tests behind (ADR-0015).
  {
    files: TESTS,
    languageOptions: { globals: { ...globals.node } },
    rules: {
      "no-restricted-properties": [
        "error",
        { object: "it", property: "only", message: "Do not commit focused tests." },
        { object: "test", property: "only", message: "Do not commit focused tests." },
        { object: "describe", property: "only", message: "Do not commit focused tests." },
      ],
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },

  // Plain Node tools and scripts may print to the console.
  {
    files: [
      "tools/**/*.{js,mjs,ts}",
      "deploy/**/*.{js,mjs}",
      "**/scripts/**/*.{js,mjs,ts}",
      "guidebook/tools/**/*.mjs",
    ],
    languageOptions: { globals: { ...globals.node } },
    rules: { "no-console": "off" },
  },

  // Formatting is Prettier's job: turn off every stylistic rule that conflicts with it. Keep this last.
  prettierConfig,
);
