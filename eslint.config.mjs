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

/** Restricted import patterns per area (ADR-0002 dependency rules). */
const relativeIntoPackages = {
  group: ["**/packages/*/src/**", "../../packages/**", "../../../packages/**"],
  message:
    "Import shared code by its @velexis/* package name, never by a relative path into another package.",
};
const restrict = (/** @type {Array<{group: string[], message: string}>} */ patterns) => ({
  "no-restricted-imports": ["error", { patterns: [relativeIntoPackages, ...patterns] }],
});
const otaNeverImportsPlatform = {
  group: ["@velexis/platform-*"],
  message: "ota/* never imports from platform/*. Share code through packages/*.",
};

/**
 * Only ota/backend/src/supply/adapters/amadeus/ talks to Amadeus (OADR-0001 point 1, OBE-018; the folder since
 * OBE-111): elsewhere in the OTA backend's code there is no `fetch` and no HTTP client to reach it with. Business
 * modules call AmadeusClient. The boundary between business code and the adapters is X-060's.
 */
const AMADEUS_ONLY =
  "Only src/supply/adapters/amadeus/ talks to Amadeus (OADR-0001 point 1): call AmadeusClient instead of fetch or an HTTP client.";
// `default` too: `import https from "node:https"` would otherwise reach `https.request` past the named imports.
const HTTP_CLIENT_EXPORTS = ["default", "request", "get", "Agent", "ClientRequest", "globalAgent"];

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
    // The OTA backend's production code outside src/supply/adapters/amadeus/ (unit tests may call the API they test
    // over HTTP).
    files: ["ota/backend/src/**/*.ts"],
    ignores: ["ota/backend/src/supply/adapters/amadeus/**", "**/*.test.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        ...["fetch", "XMLHttpRequest", "WebSocket", "EventSource"].map((name) => ({
          name,
          message: AMADEUS_ONLY,
        })),
      ],
      "no-restricted-properties": [
        "error",
        ...["globalThis", "global"].map((object) => ({ object, property: "fetch", message: AMADEUS_ONLY })),
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: ["node:http", "http", "node:https", "https"].map((name) => ({
            name,
            importNames: HTTP_CLIENT_EXPORTS,
            message: AMADEUS_ONLY,
          })),
          patterns: [
            relativeIntoPackages,
            otaNeverImportsPlatform,
            {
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
              message: AMADEUS_ONLY,
            },
          ],
        },
      ],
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
