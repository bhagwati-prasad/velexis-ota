import { createPublicKey, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { ConfigError } from "@velexis/config";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testApiCredentials, testApiVariables, testWorkerVariables } from "../test/helpers/api-env";
import {
  apiConfigSchema,
  APP_DIR,
  DEFAULT_STORAGE_DIR,
  isStripePlaceholder,
  loadApiConfig,
  loadWorkerConfig,
  SERVICE_KEYS_EQUAL,
  STRIPE_PLACEHOLDER_SUFFIX,
  workerConfigSchema,
  type ApiConfig,
  type WorkerConfig,
} from "./config";

const REPO_ROOT = join(APP_DIR, "..", "..");

/** Dummy values of the shape the VM uses; nothing here is a real secret. */
const SHARED = {
  APP_ENV: "production",
  LOG_LEVEL: "info",
  DATABASE_URL: "postgres://velexis_ota_app:dummy-ota-password@127.0.0.1:5432/velexis",
  REDIS_URL: "redis://:dummy-redis-password@127.0.0.1:6379/0",
} as const;
const PROVISIONER_URL = "postgres://velexis_provisioner:dummy-provisioner-password@127.0.0.1:5432/velexis";
const MIGRATOR_URL = "postgres://velexis_migrator:dummy-migrator-password@127.0.0.1:5432/velexis";
/** The worker's variables besides the services (OBE-030): the key folder, the base domain and the e-mail settings. */
const WORKER_VARIABLES = testWorkerVariables();
const WORKER_ENV = { ...SHARED, DATABASE_PROVISIONER_URL: PROVISIONER_URL, ...WORKER_VARIABLES } as const;
/**
 * The API's variables of the test process (OBE-011): a random edge secret, the key files of this test process and the
 * storage folder it shares with the worker (OBE-054).
 */
const API_ONLY = testApiVariables();
/** The API's variables that the worker does not read: the caller credentials, the URL key and the API's public URL. */
const API_ONLY_NAMES = [
  "VELEXIS_EDGE_SECRET",
  "OTA_ADMIN_SERVICE_KEY",
  "PLATFORM_ADMIN_SERVICE_KEY",
  "API_KEY_PEPPER_FILE",
  "JWT_PRIVATE_KEY_FILE",
  "JWT_PREVIOUS_PUBLIC_KEY_FILE",
  "DOCUMENT_URL_KEY_FILE",
  "PUBLIC_OTA_API_URL",
];
/**
 * The API's public URL of the VM (deploy/env/ota-backend.env.example): APP_ENV=production, SHARED's, needs an https
 * PUBLIC_OTA_API_URL (FIX-W40-OTA, lead decision (2a) of 2026-11-03), while API_ONLY has the development value.
 */
const PRODUCTION_API_URL = "https://api.ota.example.com";
const API_ENV = { ...SHARED, ...API_ONLY, PUBLIC_OTA_API_URL: PRODUCTION_API_URL } as const;

function configErrorOf(run: () => unknown): ConfigError {
  try {
    run();
  } catch (error) {
    if (error instanceof ConfigError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a ConfigError");
}

function readEnvFile(path: string): Record<string, string> {
  const parsed = parseEnv(readFileSync(path, "utf8"));
  return Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/** What provision-vm.sh's `gen_secret` writes: `openssl rand -hex 24`, 48 hex characters (a dummy value here). */
const GENERATED_SECRET = "0123456789abcdef".repeat(3);

/**
 * What provision-vm.sh generates for a placeholder: `sk_svc_` and a secret for the OTA admin's service key (its
 * `OTA_ADMIN_SERVICE_KEY=sk_svc_$(gen_secret)`), a bare secret for every other one.
 */
const generatedValue = (placeholder: string): string =>
  placeholder === "@@OTA_ADMIN_SERVICE_KEY@@"
    ? `sk_svc_${GENERATED_SECRET}`
    : placeholder === "@@PLATFORM_ADMIN_SERVICE_KEY@@"
      ? `sk_pad_${GENERATED_SECRET}`
      : GENERATED_SECRET;

/** A deploy/env template with its `@@NAME@@` placeholders replaced, as provision-vm.sh does with generated values. */
function renderedTemplate(name: string): Record<string, string> {
  const text = readFileSync(join(REPO_ROOT, "deploy/env", name), "utf8").replace(
    /@@[A-Z_]+@@/g,
    generatedValue,
  );
  return Object.fromEntries(
    Object.entries(parseEnv(text)).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

describe("a missing DATABASE_URL", () => {
  it("fails the API's configuration with a ConfigError naming DATABASE_URL [OBE-001 AC3]", () => {
    const { DATABASE_URL: _omitted, ...withoutUrl } = API_ENV;

    const error = configErrorOf(() => loadApiConfig(withoutUrl));

    expect(error.problems).toEqual([{ variable: "DATABASE_URL", reason: "is required but missing" }]);
    expect(error.message).toContain("DATABASE_URL");
  });

  it("fails the worker's configuration with a ConfigError naming DATABASE_URL [OBE-001 AC3]", () => {
    const { DATABASE_URL: _omitted, ...withoutUrl } = WORKER_ENV;

    const error = configErrorOf(() => loadWorkerConfig(withoutUrl));

    expect(error.problems).toEqual([{ variable: "DATABASE_URL", reason: "is required but missing" }]);
  });

  it("counts an empty value as missing", () => {
    const error = configErrorOf(() => loadApiConfig({ ...API_ENV, DATABASE_URL: "" }));

    expect(error.problems.map((problem) => problem.variable)).toEqual(["DATABASE_URL"]);
  });
});

describe("the privileged DSNs", () => {
  it("never appear in the API's configuration, even when they are set [OBE-001 AC3]", () => {
    const config: ApiConfig = loadApiConfig({
      ...API_ENV,
      DATABASE_PROVISIONER_URL: PROVISIONER_URL,
      DATABASE_MIGRATOR_URL: MIGRATOR_URL,
    });

    expect(Object.keys(config).sort()).toEqual([
      "AIRLINE_CARD_ENABLED",
      "AMADEUS_BASE_URL_LIVE",
      "AMADEUS_BASE_URL_TEST",
      "API_KEY_PEPPER_FILE",
      "APP_ENV",
      "DATABASE_URL",
      "DOCUMENT_URL_KEY_FILE",
      "JWT_PREVIOUS_PUBLIC_KEY_FILE",
      "JWT_PRIVATE_KEY_FILE",
      "LOG_LEVEL",
      "MASTER_KEY_CURRENT",
      "MASTER_KEY_DIR",
      "OPS_ALERT_EMAIL",
      "OTA_ADMIN_SERVICE_KEY",
      // OBE-159: the optional PKFare hosts.
      "PKFARE_BASE_URL_LIVE",
      "PKFARE_BASE_URL_TEST",
      // OBE-169: Velexis's contact of every PKFare order (A35).
      "PKFARE_CONTACT_EMAIL",
      "PKFARE_CONTACT_PHONE",
      // OBE-196: the platform admin's service key of the support caller.
      "PLATFORM_ADMIN_SERVICE_KEY",
      "PORT",
      "PUBLIC_OTA_API_URL",
      "REDIS_URL",
      "STORAGE_DIR",
      "STORAGE_DRIVER",
      "STOREFRONT_BASE_DOMAIN",
      "STRIPE_PUBLISHABLE_KEY_LIVE",
      "STRIPE_PUBLISHABLE_KEY_TEST",
      "STRIPE_SECRET_KEY_LIVE",
      "STRIPE_SECRET_KEY_TEST",
      "STRIPE_WEBHOOK_SECRET_CONNECT_LIVE",
      "STRIPE_WEBHOOK_SECRET_CONNECT_TEST",
      "STRIPE_WEBHOOK_SECRET_VELEXIS_LIVE",
      "STRIPE_WEBHOOK_SECRET_VELEXIS_TEST",
      "TRUST_PROXY",
      "VELEXIS_EDGE_SECRET",
    ]);
    expect(JSON.stringify(config)).not.toContain("velexis_provisioner");
    expect(JSON.stringify(config)).not.toContain("velexis_migrator");
    // @ts-expect-error The API's configuration type has no worker DSN either.
    expect(config.DATABASE_PROVISIONER_URL).toBeUndefined();
  });

  it("are not required by the API: it starts without the worker's DSN [OBE-001 AC3]", () => {
    expect(loadApiConfig(API_ENV).DATABASE_URL).toBe(SHARED.DATABASE_URL);
  });

  it("give the worker its provisioner DSN and never the migrator DSN [OBE-001 AC3]", () => {
    const config: WorkerConfig = loadWorkerConfig({ ...WORKER_ENV, DATABASE_MIGRATOR_URL: MIGRATOR_URL });

    expect(config.DATABASE_PROVISIONER_URL).toBe(PROVISIONER_URL);
    expect(Object.keys(config).sort()).toEqual([
      "APP_ENV",
      "DATABASE_PROVISIONER_URL",
      "DATABASE_URL",
      "HEALTH_PORT",
      "LOG_LEVEL",
      "MAIL_FROM",
      "MASTER_KEY_CURRENT",
      "MASTER_KEY_DIR",
      "OPS_ALERT_EMAIL",
      "PUBLIC_OTA_ADMIN_URL",
      "REDIS_URL",
      "SMTP_URL",
      "STORAGE_DIR",
      "STORAGE_DRIVER",
      "STOREFRONT_BASE_DOMAIN",
      "STRIPE_PUBLISHABLE_KEY_LIVE",
      "STRIPE_PUBLISHABLE_KEY_TEST",
      "STRIPE_SECRET_KEY_LIVE",
      "STRIPE_SECRET_KEY_TEST",
    ]);
    expect(JSON.stringify(config)).not.toContain("velexis_migrator");
  });

  it("make the worker refuse to start without DATABASE_PROVISIONER_URL [OBE-001 AC3]", () => {
    const { DATABASE_PROVISIONER_URL: _omitted, ...withoutProvisioner } = WORKER_ENV;
    const error = configErrorOf(() => loadWorkerConfig(withoutProvisioner));

    expect(error.problems).toEqual([
      { variable: "DATABASE_PROVISIONER_URL", reason: "is required but missing" },
    ]);
  });

  it("stay out of the API's env file on the VM: only ota-worker.env holds the provisioner DSN", () => {
    const shared = renderedTemplate("ota-backend.env.example");
    const worker = renderedTemplate("ota-worker.env.example");

    expect(shared).not.toHaveProperty("DATABASE_PROVISIONER_URL");
    expect(shared).not.toHaveProperty("DATABASE_MIGRATOR_URL");
    expect(Object.keys(worker)).toEqual(["DATABASE_PROVISIONER_URL"]);
    const apiUnit = readFileSync(join(REPO_ROOT, "deploy/systemd/velexis-ota-api.service"), "utf8");
    expect(apiUnit).toMatch(/^InaccessiblePaths=.*-\/etc\/velexis\/ota-worker\.env/m);
    expect(apiUnit).not.toContain("EnvironmentFile=/etc/velexis/ota-worker.env");
  });
});

describe("values", () => {
  it("returns frozen configurations with the defaults of README §3", () => {
    const api = loadApiConfig({
      APP_ENV: "test",
      DATABASE_URL: SHARED.DATABASE_URL,
      REDIS_URL: SHARED.REDIS_URL,
      ...API_ONLY,
    });
    const worker = loadWorkerConfig({
      APP_ENV: "test",
      DATABASE_URL: SHARED.DATABASE_URL,
      REDIS_URL: SHARED.REDIS_URL,
      DATABASE_PROVISIONER_URL: PROVISIONER_URL,
      ...WORKER_VARIABLES,
    });

    expect(api).toEqual({
      APP_ENV: "test",
      LOG_LEVEL: "info",
      DATABASE_URL: SHARED.DATABASE_URL,
      REDIS_URL: SHARED.REDIS_URL,
      PORT: 4000,
      TRUST_PROXY: ["loopback"],
      AIRLINE_CARD_ENABLED: false,
      STORAGE_DRIVER: "local",
      ...API_ONLY,
    });
    expect(worker.HEALTH_PORT).toBe(4001);
    expect(Object.isFrozen(api)).toBe(true);
    expect(Object.isFrozen(api.TRUST_PROXY)).toBe(true);
    expect(Object.isFrozen(worker)).toBe(true);
  });

  it("names every invalid variable at once and never echoes a value", () => {
    const secret = "dummy-secret-that-must-never-be-printed";
    const error = configErrorOf(() =>
      loadWorkerConfig({
        ...WORKER_VARIABLES,
        APP_ENV: "staging",
        LOG_LEVEL: "verbose",
        DATABASE_URL: `mysql://user:${secret}@127.0.0.1/velexis`,
        REDIS_URL: `http://:${secret}@127.0.0.1:6379`,
        HEALTH_PORT: "70000",
        DATABASE_PROVISIONER_URL: secret,
      }),
    );

    expect(error.problems.map((problem) => problem.variable).sort()).toEqual([
      "APP_ENV",
      "DATABASE_PROVISIONER_URL",
      "DATABASE_URL",
      "HEALTH_PORT",
      "LOG_LEVEL",
      "REDIS_URL",
    ]);
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toContain("staging");
  });

  it("accepts trusted proxies as presets, addresses and CIDR ranges", () => {
    const config = loadApiConfig({
      ...API_ENV,
      TRUST_PROXY: "loopback, uniquelocal,10.0.0.0/8,::1,fd00::/8",
    });

    expect(config.TRUST_PROXY).toEqual(["loopback", "uniquelocal", "10.0.0.0/8", "::1", "fd00::/8"]);
  });

  it("refuses a TRUST_PROXY that would believe any client's X-Forwarded-For", () => {
    for (const value of [
      "true",
      "*",
      "1",
      "all",
      "10.0.0.0/33",
      "::/129",
      "0.0.0.0/0",
      "::/0",
      "10.0.0.1/8/1",
      "proxy.example.net",
    ]) {
      const error = configErrorOf(() => loadApiConfig({ ...API_ENV, TRUST_PROXY: value }));

      expect(error.problems.map((problem) => problem.variable)).toEqual(["TRUST_PROXY"]);
    }
  });
});

describe("the caller credentials of the API (OBE-011)", () => {
  it("are required: the API names every missing one, the worker reads none of them", () => {
    // The storage folder of the test process stands in for the VM's, STORAGE_DIR's default (checked below).
    const error = configErrorOf(() =>
      loadApiConfig({ ...SHARED, STORAGE_DIR: API_ONLY["STORAGE_DIR"] ?? "missing" }),
    );
    const worker = loadWorkerConfig({ ...WORKER_ENV, ...API_ONLY });

    expect(error.problems.map((problem) => problem.variable).sort()).toEqual([
      "API_KEY_PEPPER_FILE",
      "DOCUMENT_URL_KEY_FILE",
      "JWT_PRIVATE_KEY_FILE",
      "MASTER_KEY_CURRENT",
      "MASTER_KEY_DIR",
      "OTA_ADMIN_SERVICE_KEY",
      "PLATFORM_ADMIN_SERVICE_KEY",
      "PUBLIC_OTA_API_URL",
      "STOREFRONT_BASE_DOMAIN",
      "VELEXIS_EDGE_SECRET",
    ]);
    for (const name of API_ONLY_NAMES) {
      expect(worker).not.toHaveProperty(name);
    }
  });

  it("refuse a short edge secret and the deploy template's placeholder without printing either", () => {
    for (const value of ["@@EDGE_SECRET@@", "short-edge-secret", "an edge secret with spaces in it"]) {
      const error = configErrorOf(() => loadApiConfig({ ...API_ENV, VELEXIS_EDGE_SECRET: value }));

      expect(error.problems.map((problem) => problem.variable)).toEqual(["VELEXIS_EDGE_SECRET"]);
      expect(error.message).not.toContain(value);
    }
  });

  it("refuse an empty or short service key and the deploy template's placeholder without printing either [OBE-060]", () => {
    for (const value of [
      "@@OTA_ADMIN_SERVICE_KEY@@",
      "sk_short",
      "pk_test_not_a_service_key_at_all",
      "sk_with space_x",
    ]) {
      const error = configErrorOf(() => loadApiConfig({ ...API_ENV, OTA_ADMIN_SERVICE_KEY: value }));

      expect(error.problems.map((problem) => problem.variable)).toEqual(["OTA_ADMIN_SERVICE_KEY"]);
      expect(error.message).not.toContain(value);
    }
    expect(loadApiConfig(API_ENV).OTA_ADMIN_SERVICE_KEY).toBe(testApiCredentials().serviceKey);
  });

  it("[OBE-196] require PLATFORM_ADMIN_SERVICE_KEY with the service key's rules, never printing a refused value", () => {
    const withoutKey = Object.fromEntries(
      Object.entries(API_ENV).filter(([name]) => name !== "PLATFORM_ADMIN_SERVICE_KEY"),
    );
    expect(configErrorOf(() => loadApiConfig(withoutKey)).problems).toEqual([
      { variable: "PLATFORM_ADMIN_SERVICE_KEY", reason: "is required but missing" },
    ]);
    for (const value of [
      "",
      "@@PLATFORM_ADMIN_SERVICE_KEY@@",
      "sk_short",
      "pk_test_not_a_service_key_at_all",
      "sk_with space_x",
    ]) {
      const error = configErrorOf(() => loadApiConfig({ ...API_ENV, PLATFORM_ADMIN_SERVICE_KEY: value }));

      expect(error.problems.map((problem) => problem.variable)).toEqual(["PLATFORM_ADMIN_SERVICE_KEY"]);
      if (value !== "") {
        expect(error.message).not.toContain(value);
      }
    }
    expect(loadApiConfig(API_ENV).PLATFORM_ADMIN_SERVICE_KEY).toBe(testApiCredentials().supportKey);
  });

  it("[OBE-196] refuse a PLATFORM_ADMIN_SERVICE_KEY equal to OTA_ADMIN_SERVICE_KEY without printing it", () => {
    const same = testApiCredentials().serviceKey;
    const error = configErrorOf(() => loadApiConfig({ ...API_ENV, PLATFORM_ADMIN_SERVICE_KEY: same }));

    expect(error.problems).toEqual([{ variable: "PLATFORM_ADMIN_SERVICE_KEY", reason: SERVICE_KEYS_EQUAL }]);
    expect(error.message).not.toContain(same);
  });

  it("refuse a pepper file that others may read, that is shorter than 32 bytes or that is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "velexis-ota-pepper-"));
    try {
      const readable = join(dir, "readable");
      copyFileSync(testApiCredentials().pepperFile, readable);
      chmodSync(readable, 0o644);
      const short = join(dir, "short");
      writeFileSync(short, Buffer.alloc(16, 7).toString("base64"), { mode: 0o600 });

      for (const file of [readable, short, join(dir, "missing")]) {
        const error = configErrorOf(() => loadApiConfig({ ...API_ENV, API_KEY_PEPPER_FILE: file }));

        expect(error.problems.map((problem) => problem.variable)).toEqual(["API_KEY_PEPPER_FILE"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuse a signing key file that others may read, that holds no PEM block or that is missing (OBE-031)", () => {
    const dir = mkdtempSync(join(tmpdir(), "velexis-ota-jwt-"));
    try {
      const readable = join(dir, "readable.pem");
      copyFileSync(testApiCredentials().jwtKeyFile, readable);
      chmodSync(readable, 0o644);
      const notPem = join(dir, "not-pem");
      writeFileSync(notPem, Buffer.alloc(64, 7).toString("base64"), { mode: 0o600 });

      for (const file of [readable, notPem, join(dir, "missing.pem")]) {
        const error = configErrorOf(() => loadApiConfig({ ...API_ENV, JWT_PRIVATE_KEY_FILE: file }));

        expect(error.problems.map((problem) => problem.variable)).toEqual(["JWT_PRIVATE_KEY_FILE"]);
      }
      expect(loadApiConfig(API_ENV).JWT_PRIVATE_KEY_FILE).toBe(testApiCredentials().jwtKeyFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuse a base domain that is not a lower-case host name, and a public URL that is not http(s)", () => {
    for (const domain of [
      "OTA.example.com",
      "ota.example.com.",
      "localhost",
      "https://ota.example.com",
      "10.0.0.1",
    ]) {
      const error = configErrorOf(() => loadApiConfig({ ...API_ENV, STOREFRONT_BASE_DOMAIN: domain }));

      expect([domain, error.problems.map((problem) => problem.variable)]).toEqual([
        domain,
        ["STOREFRONT_BASE_DOMAIN"],
      ]);
    }
    const error = configErrorOf(() =>
      loadApiConfig({ ...API_ENV, PUBLIC_OTA_API_URL: "ftp://api.ota.example.com" }),
    );

    expect(error.problems.map((problem) => problem.variable)).toEqual(["PUBLIC_OTA_API_URL"]);
  });
});

describe("the API's public URL (FIX-W40-OTA, lead decision (2a) of 2026-11-03: the platform's rule)", () => {
  const OTA_API_URL = "PUBLIC_OTA_API_URL";
  const NOT_A_BASE = "must be a base URL without credentials, query or fragment";
  const NOT_HTTPS = "must be an https URL with APP_ENV=production";
  /** A dummy password that a refused value carries: no message may print it. */
  const PASSWORD = "dummy-password-that-must-never-be-printed";

  it("[FIX-W40-OTA AC1] accepts an http(s) base URL, with a path or a trailing slash, in development and tests, as given", () => {
    for (const appEnv of ["development", "test"]) {
      for (const url of [
        "http://localhost:4000",
        "http://127.0.0.1:4000/",
        "https://api.ota.example.com",
        "https://ota.example.com/api/",
      ]) {
        expect([
          appEnv,
          loadApiConfig({ ...API_ENV, APP_ENV: appEnv, [OTA_API_URL]: url })[OTA_API_URL],
        ]).toEqual([appEnv, url]);
      }
    }
  });

  it("[FIX-W40-OTA AC1] refuses credentials, a query or a fragment in every environment, without printing the value", () => {
    for (const appEnv of ["development", "test", "production"]) {
      for (const url of [
        `https://velexis:${PASSWORD}@api.ota.example.com`,
        `https://:${PASSWORD}@api.ota.example.com`,
        "https://velexis@api.ota.example.com",
        "https://api.ota.example.com/?token=1",
        "https://api.ota.example.com?",
        "https://api.ota.example.com/v1#top",
        "https://api.ota.example.com#",
        // An http URL with credentials in production: one problem, the schema's; the https rule is not reported on top.
        `http://velexis:${PASSWORD}@api.ota.example.com`,
      ]) {
        const error = configErrorOf(() => loadApiConfig({ ...API_ENV, APP_ENV: appEnv, [OTA_API_URL]: url }));

        expect([appEnv, url, error.problems]).toEqual([
          appEnv,
          url,
          [{ variable: OTA_API_URL, reason: NOT_A_BASE }],
        ]);
        expect(error.message).not.toContain(PASSWORD);
        expect(error.message).not.toContain(url);
      }
    }
  });

  it("[FIX-W40-OTA AC1] requires an https URL with APP_ENV=production, and names it with the schema's problems", () => {
    for (const url of ["http://api.ota.example.com", "http://localhost:4000", "http://127.0.0.1:4000/api"]) {
      const error = configErrorOf(() => loadApiConfig({ ...API_ENV, [OTA_API_URL]: url }));

      expect([url, error.problems]).toEqual([url, [{ variable: OTA_API_URL, reason: NOT_HTTPS }]]);
      expect(error.message).not.toContain(url);
    }
    expect(loadApiConfig({ ...API_ENV, [OTA_API_URL]: "https://ota.example.com/api" })[OTA_API_URL]).toBe(
      "https://ota.example.com/api",
    );
    // One ConfigError for the whole configuration: the schema's problems first, then the rule between variables.
    const { DATABASE_URL: _omitted, ...withoutDatabase } = API_ENV;
    const error = configErrorOf(() =>
      loadApiConfig({ ...withoutDatabase, [OTA_API_URL]: "http://api.ota.example.com" }),
    );
    expect(error.problems).toEqual([
      { variable: "DATABASE_URL", reason: "is required but missing" },
      { variable: OTA_API_URL, reason: NOT_HTTPS },
    ]);
    // An APP_ENV the schema refuses decides nothing: only APP_ENV is named.
    expect(
      configErrorOf(() =>
        loadApiConfig({ ...API_ENV, APP_ENV: "staging", [OTA_API_URL]: "http://api.ota.example.com" }),
      ).problems.map((problem) => problem.variable),
    ).toEqual(["APP_ENV"]);
  });

  it("[FIX-W40-OTA AC1] applies the production rule to the process environment too", () => {
    // production: no .env.local file is read, so only the stubbed environment counts.
    for (const [name, value] of Object.entries(API_ENV)) {
      vi.stubEnv(name, value);
    }
    expect(loadApiConfig()[OTA_API_URL]).toBe(PRODUCTION_API_URL);
    vi.stubEnv(OTA_API_URL, "http://api.ota.example.com");

    expect(configErrorOf(() => loadApiConfig()).problems).toEqual([
      { variable: OTA_API_URL, reason: NOT_HTTPS },
    ]);
  });

  it("[FIX-W40-OTA AC1] stays the API's: the worker neither reads nor checks it", () => {
    const worker = loadWorkerConfig({
      ...WORKER_ENV,
      [OTA_API_URL]: `http://velexis:${PASSWORD}@x.example?y#z`,
    });

    expect(worker).not.toHaveProperty(OTA_API_URL);
  });

  it("[FIX-W40-OTA AC1] is https on the VM, the platform's value there, and the local API in development", () => {
    const vm = renderedTemplate("ota-backend.env.example")[OTA_API_URL];

    expect(vm).toBe(PRODUCTION_API_URL);
    // The platform backend builds the webhook URLs of own Stripe keys on its copy of the same value (FIX-W39-PLATFORM).
    expect(renderedTemplate("platform-backend.env.example")[OTA_API_URL]).toBe(vm);
    for (const file of [join(REPO_ROOT, ".env.example"), join(APP_DIR, ".env.example")]) {
      const local = readEnvFile(file)[OTA_API_URL];
      expect([file, local]).toEqual([file, "http://localhost:4000"]);
      expect(loadApiConfig({ ...API_ENV, APP_ENV: "development", [OTA_API_URL]: local })[OTA_API_URL]).toBe(
        local,
      );
    }
  });
});

describe("the envelope keys and the Amadeus base URLs of the API (OBE-017, OBE-014)", () => {
  it("require a key folder that exists and a current KEK id local:v<N>, in both processes (OBE-030)", () => {
    const missingDir = join(tmpdir(), `velexis-ota-no-keys-${process.pid}`);
    for (const [name, value] of [
      ["MASTER_KEY_DIR", missingDir],
      ["MASTER_KEY_DIR", testApiCredentials().pepperFile],
      ["MASTER_KEY_CURRENT", "v1"],
      ["MASTER_KEY_CURRENT", "local:v01"],
      ["MASTER_KEY_CURRENT", "local:v0"],
      ["MASTER_KEY_CURRENT", "kms:key-1"],
    ] as const) {
      const error = configErrorOf(() => loadApiConfig({ ...API_ENV, [name]: value }));
      const workerError = configErrorOf(() => loadWorkerConfig({ ...WORKER_ENV, [name]: value }));

      expect([value, error.problems.map((problem) => problem.variable)]).toEqual([value, [name]]);
      expect([value, workerError.problems.map((problem) => problem.variable)]).toEqual([value, [name]]);
    }
    // The worker decrypts the secret values of the e-mails it sends (OBE-030); the Amadeus overrides stay the API's.
    const worker = loadWorkerConfig({ ...WORKER_ENV, ...API_ONLY });
    expect(worker.MASTER_KEY_DIR).toBe(testApiCredentials().masterKeyDir);
    expect(worker.MASTER_KEY_CURRENT).toBe("local:v1");
    expect(worker).not.toHaveProperty("AMADEUS_BASE_URL_TEST");
    expect(worker).not.toHaveProperty("PKFARE_BASE_URL_TEST");
  });

  it("accept an https origin, or http on the loopback interface, and give the origin without a slash", () => {
    const config = loadApiConfig({
      ...API_ENV,
      AMADEUS_BASE_URL_TEST: "http://127.0.0.1:4900/",
      AMADEUS_BASE_URL_LIVE: "https://travel.api.amadeus.com",
    });

    expect(config.AMADEUS_BASE_URL_TEST).toBe("http://127.0.0.1:4900");
    expect(config.AMADEUS_BASE_URL_LIVE).toBe("https://travel.api.amadeus.com");
    for (const origin of ["http://localhost:4900", "http://[::1]:4900"]) {
      expect(loadApiConfig({ ...API_ENV, AMADEUS_BASE_URL_TEST: origin }).AMADEUS_BASE_URL_TEST).toBe(origin);
    }
    expect(loadApiConfig({ ...API_ENV, AMADEUS_BASE_URL_TEST: "" }).AMADEUS_BASE_URL_TEST).toBeUndefined();
  });

  it("refuse a base URL that would send the client secret in clear text, or that is not an origin", () => {
    for (const value of [
      "http://test.travel.api.amadeus.com",
      "http://10.0.0.5:4900",
      "ftp://127.0.0.1:4900",
      "https://test.travel.api.amadeus.com/v1",
      "https://test.travel.api.amadeus.com/?x=1",
      "https://user:dummy-password@test.travel.api.amadeus.com",
      "not a url",
    ]) {
      const error = configErrorOf(() => loadApiConfig({ ...API_ENV, AMADEUS_BASE_URL_LIVE: value }));

      expect([value, error.problems.map((problem) => problem.variable)]).toEqual([
        value,
        ["AMADEUS_BASE_URL_LIVE"],
      ]);
      expect(error.message).not.toContain("dummy-password");
    }
  });
});

describe("the PKFare base URLs (OBE-159)", () => {
  it("are optional, accept an https origin or http on the loopback, and give the origin without a slash", () => {
    expect(loadApiConfig(API_ENV)).toMatchObject({
      PKFARE_BASE_URL_TEST: undefined,
      PKFARE_BASE_URL_LIVE: undefined,
    });
    const config = loadApiConfig({
      ...API_ENV,
      PKFARE_BASE_URL_TEST: "http://127.0.0.1:4950/",
      PKFARE_BASE_URL_LIVE: "https://pkfare.example.net",
    });

    expect(config.PKFARE_BASE_URL_TEST).toBe("http://127.0.0.1:4950");
    expect(config.PKFARE_BASE_URL_LIVE).toBe("https://pkfare.example.net");
    expect(loadApiConfig({ ...API_ENV, PKFARE_BASE_URL_LIVE: "" }).PKFARE_BASE_URL_LIVE).toBeUndefined();
  });

  it("refuse a base URL that would send the partner id and the signature in clear text, or that is not an origin", () => {
    for (const name of ["PKFARE_BASE_URL_TEST", "PKFARE_BASE_URL_LIVE"] as const) {
      for (const value of [
        "http://pkfare.example.net",
        "http://10.0.0.5:4950",
        "https://pkfare.example.net/json/shoppingV10",
        "https://pkfare.example.net/?x=1",
        "https://user:dummy-password@pkfare.example.net",
        "not a url",
      ]) {
        const error = configErrorOf(() => loadApiConfig({ ...API_ENV, [name]: value }));

        expect([name, value, error.problems.map((problem) => problem.variable)]).toEqual([
          name,
          value,
          [name],
        ]);
        expect(error.message).not.toContain("dummy-password");
      }
    }
  });
});

describe("Velexis's contact of every PKFare order (OBE-169, A35)", () => {
  /** Made-up values on reserved names: a mailbox of example.com and a number of Ofcom's drama range. */
  const CONTACT = {
    PKFARE_CONTACT_EMAIL: "bookings@ota.example.com",
    PKFARE_CONTACT_PHONE: "+44 7700900123",
  };

  it("[OBE-169] are optional, without a default, and given as written; the worker reads neither", () => {
    expect(loadApiConfig(API_ENV)).toMatchObject({
      PKFARE_CONTACT_EMAIL: undefined,
      PKFARE_CONTACT_PHONE: undefined,
    });
    expect(loadApiConfig({ ...API_ENV, ...CONTACT })).toMatchObject(CONTACT);
    expect(loadApiConfig({ ...API_ENV, PKFARE_CONTACT_EMAIL: "", PKFARE_CONTACT_PHONE: "" })).toMatchObject({
      PKFARE_CONTACT_EMAIL: undefined,
      PKFARE_CONTACT_PHONE: undefined,
    });
    for (const [email, phone] of [
      ["ops-desk_1.velexis@mail.ota.example.com", "+1 2025550123"],
      ["a.b@example.net", "+358 401234"],
    ] as const) {
      expect(
        loadApiConfig({ ...API_ENV, PKFARE_CONTACT_EMAIL: email, PKFARE_CONTACT_PHONE: phone }),
      ).toMatchObject({ PKFARE_CONTACT_EMAIL: email, PKFARE_CONTACT_PHONE: phone });
    }
    const worker = loadWorkerConfig({ ...WORKER_ENV, ...CONTACT });
    expect(worker).not.toHaveProperty("PKFARE_CONTACT_EMAIL");
    expect(worker).not.toHaveProperty("PKFARE_CONTACT_PHONE");
  });

  it("[OBE-169] refuse a mailbox PreciseBooking would refuse and a number not written +<country code> <number>, never printing the value", () => {
    for (const [name, value] of [
      ["PKFARE_CONTACT_EMAIL", "bookings+pkfare@ota.example.com"],
      ["PKFARE_CONTACT_EMAIL", "Velexis <bookings@ota.example.com>"],
      ["PKFARE_CONTACT_EMAIL", "bookings@localhost"],
      ["PKFARE_CONTACT_EMAIL", "a@b.example.com,c@d.example.com"],
      ["PKFARE_CONTACT_PHONE", "+447700900123"],
      ["PKFARE_CONTACT_PHONE", "44 7700900123"],
      ["PKFARE_CONTACT_PHONE", "+44 7700 900123"],
      ["PKFARE_CONTACT_PHONE", "+0 7700900123"],
      ["PKFARE_CONTACT_PHONE", "+4444 7700900123"],
      ["PKFARE_CONTACT_PHONE", "+44 123"],
    ] as const) {
      const error = configErrorOf(() => loadApiConfig({ ...API_ENV, ...CONTACT, [name]: value }));

      expect([value, error.problems.map((problem) => problem.variable)]).toEqual([value, [name]]);
      expect(error.message).not.toContain(value);
    }
  });
});

describe("the Stripe keys of the Velexis account (OBE-038)", () => {
  /** Keys of the documented shapes, built at run time; none is a real key. */
  const fake = (prefix: string): string => `${prefix}_${"0123456789abcdefABCDEF".repeat(2)}`;

  // OBE-038 gave the keys to the API only. Since OBE-039 the worker reads them too: its stripe.event processor reads
  // the webhook events' PaymentIntents, charges, refunds and disputes again from Stripe (OADR-0010 point 5), so the
  // keys moved to the variables of both processes (both units read ota-backend.env, which holds them).
  it("are optional in both processes, so neither needs them to start; the worker reads them since OBE-039", () => {
    const api = loadApiConfig(API_ENV);
    const worker = loadWorkerConfig(WORKER_ENV);

    for (const config of [api, worker]) {
      expect([
        config.STRIPE_SECRET_KEY_TEST,
        config.STRIPE_PUBLISHABLE_KEY_TEST,
        config.STRIPE_SECRET_KEY_LIVE,
        config.STRIPE_PUBLISHABLE_KEY_LIVE,
      ]).toEqual([undefined, undefined, undefined, undefined]);
    }
    const keys = { STRIPE_SECRET_KEY_TEST: fake("sk_test"), STRIPE_PUBLISHABLE_KEY_TEST: fake("pk_test") };
    expect(loadWorkerConfig({ ...WORKER_ENV, ...keys })).toMatchObject(keys);
  });

  it("accept secret, restricted and publishable keys of their own mode", () => {
    const keys = {
      STRIPE_SECRET_KEY_TEST: fake("sk_test"),
      STRIPE_PUBLISHABLE_KEY_TEST: fake("pk_test"),
      STRIPE_SECRET_KEY_LIVE: fake("rk_live"),
      STRIPE_PUBLISHABLE_KEY_LIVE: fake("pk_live"),
    };

    expect(loadApiConfig({ ...API_ENV, ...keys })).toMatchObject(keys);
    expect(loadWorkerConfig({ ...WORKER_ENV, ...keys })).toMatchObject(keys);
  });

  it("refuse a key of the other mode or of the other kind, and never print it", () => {
    for (const [name, value] of [
      ["STRIPE_SECRET_KEY_TEST", fake("sk_live")],
      ["STRIPE_SECRET_KEY_TEST", fake("pk_test")],
      ["STRIPE_PUBLISHABLE_KEY_TEST", fake("pk_live")],
      ["STRIPE_PUBLISHABLE_KEY_TEST", fake("sk_test")],
      ["STRIPE_SECRET_KEY_LIVE", fake("sk_test")],
      ["STRIPE_PUBLISHABLE_KEY_LIVE", fake("pk_test")],
      ["STRIPE_SECRET_KEY_TEST", "sk_test_with spaces"],
    ] as const) {
      for (const load of [
        () => loadApiConfig({ ...API_ENV, [name]: value }),
        () => loadWorkerConfig({ ...WORKER_ENV, [name]: value }),
      ]) {
        const error = configErrorOf(load);

        expect([value, error.problems.map((problem) => problem.variable)]).toEqual([value, [name]]);
        expect(error.message).not.toContain(value);
      }
    }
  });
});

describe("placeholder Stripe values (KI-026, lead decision (39r) of 2026-11-23)", () => {
  /** Every Stripe variable of the OTA backend: keys in both processes, webhook secrets in the API. */
  const KEYS = [
    "STRIPE_SECRET_KEY_TEST",
    "STRIPE_PUBLISHABLE_KEY_TEST",
    "STRIPE_SECRET_KEY_LIVE",
    "STRIPE_PUBLISHABLE_KEY_LIVE",
  ] as const;
  const SECRETS = [
    "STRIPE_WEBHOOK_SECRET_VELEXIS_TEST",
    "STRIPE_WEBHOOK_SECRET_VELEXIS_LIVE",
    "STRIPE_WEBHOOK_SECRET_CONNECT_TEST",
    "STRIPE_WEBHOOK_SECRET_CONNECT_LIVE",
  ] as const;

  it("[FIX-W70-API AC2] count every value that ends in _replace_me as unset, in both processes", () => {
    const placeholders = {
      STRIPE_SECRET_KEY_TEST: "sk_test_replace_me",
      STRIPE_PUBLISHABLE_KEY_TEST: "pk_test_replace_me",
      STRIPE_SECRET_KEY_LIVE: "sk_live_replace_me",
      STRIPE_PUBLISHABLE_KEY_LIVE: "pk_live_replace_me",
      STRIPE_WEBHOOK_SECRET_VELEXIS_TEST: "whsec_replace_me",
      STRIPE_WEBHOOK_SECRET_VELEXIS_LIVE: "whsec_replace_me",
      STRIPE_WEBHOOK_SECRET_CONNECT_TEST: "whsec_replace_me",
      STRIPE_WEBHOOK_SECRET_CONNECT_LIVE: "whsec_replace_me",
    };
    const api = loadApiConfig({ ...API_ENV, ...placeholders });
    const worker = loadWorkerConfig({ ...WORKER_ENV, ...placeholders });

    expect([...KEYS, ...SECRETS].map((name) => [name, api[name]])).toEqual(
      [...KEYS, ...SECRETS].map((name) => [name, undefined]),
    );
    expect(KEYS.map((name) => [name, worker[name]])).toEqual(KEYS.map((name) => [name, undefined]));
    // A placeholder of the other mode is no key either: it is unset, never refused as a live key in a test variable.
    expect(
      loadApiConfig({ ...API_ENV, STRIPE_SECRET_KEY_TEST: "sk_live_replace_me" }).STRIPE_SECRET_KEY_TEST,
    ).toBe(undefined);
    expect(isStripePlaceholder("pk_test_replace_me")).toBe(true);
    expect(isStripePlaceholder(`pk_test_${"0123456789abcdef".repeat(2)}`)).toBe(false);
    expect(STRIPE_PLACEHOLDER_SUFFIX).toBe("_replace_me");
  });

  it("[FIX-W70-API AC2] treat the Stripe dummies of ota/backend/.env.example and the root .env.example as unset", () => {
    for (const file of [join(APP_DIR, ".env.example"), join(REPO_ROOT, ".env.example")]) {
      const example = readEnvFile(file);
      const given = Object.fromEntries(
        [...KEYS, ...SECRETS]
          .filter((name) => example[name] !== undefined)
          .map((name) => [name, example[name]]),
      );
      // The test keys and both test webhook secrets are dummies there; the live ones are empty.
      expect([file, Object.keys(given).length]).toEqual([file, KEYS.length + SECRETS.length]);
      const api = loadApiConfig({ ...API_ENV, ...given });
      expect([file, ...[...KEYS, ...SECRETS].map((name) => api[name])]).toEqual([
        file,
        ...[...KEYS, ...SECRETS].map(() => undefined),
      ]);
    }
  });

  it("[FIX-W70-API AC2] keep every other value as it was: a key is taken, a malformed one refused without printing it", () => {
    const key = `sk_test_${"0123456789abcdefABCDEF".repeat(2)}`;
    expect(loadApiConfig({ ...API_ENV, STRIPE_SECRET_KEY_TEST: key }).STRIPE_SECRET_KEY_TEST).toBe(key);
    for (const value of ["sk_test_replace_me ", "replace_me", "sk_test_replace_me_now"]) {
      const load = () => loadApiConfig({ ...API_ENV, STRIPE_SECRET_KEY_TEST: value });
      if (value === "sk_test_replace_me_now") {
        // Not a placeholder (it does not end in _replace_me), and of a key's shape: taken as a key.
        expect(load().STRIPE_SECRET_KEY_TEST).toBe(value);
        continue;
      }
      const error = configErrorOf(load);
      expect([value, error.problems.map((problem) => problem.variable)]).toEqual([
        value,
        ["STRIPE_SECRET_KEY_TEST"],
      ]);
      expect(error.message).not.toContain(value);
    }
  });
});

describe("the webhook signing secrets of the Velexis account (OBE-039)", () => {
  /** Secrets of the documented shape, built at run time; none is a real secret. */
  const fakeSecret = (body = "0123456789abcdefABCDEF"): string => `whsec_${body.repeat(2)}`;

  it("are optional and read by the API only, which refuses deliveries of an environment without its secret", () => {
    const api = loadApiConfig(API_ENV);
    expect([api.STRIPE_WEBHOOK_SECRET_VELEXIS_TEST, api.STRIPE_WEBHOOK_SECRET_VELEXIS_LIVE]).toEqual([
      undefined,
      undefined,
    ]);
    const worker = loadWorkerConfig({ ...WORKER_ENV, STRIPE_WEBHOOK_SECRET_VELEXIS_TEST: fakeSecret() });
    expect(worker).not.toHaveProperty("STRIPE_WEBHOOK_SECRET_VELEXIS_TEST");
  });

  it("accept whsec_ secrets of letters, digits and the base64 characters", () => {
    const secrets = {
      STRIPE_WEBHOOK_SECRET_VELEXIS_TEST: fakeSecret(),
      STRIPE_WEBHOOK_SECRET_VELEXIS_LIVE: fakeSecret("Ab+/=_-9"),
    };

    expect(loadApiConfig({ ...API_ENV, ...secrets })).toMatchObject(secrets);
  });

  it("refuse anything else, and never print it", () => {
    for (const value of [
      `sk_test_${"0123456789abcdef".repeat(2)}`,
      "whsec_ab",
      "whsec_short",
      `whsec_${"a".repeat(20)} x`,
    ]) {
      const error = configErrorOf(() =>
        loadApiConfig({ ...API_ENV, STRIPE_WEBHOOK_SECRET_VELEXIS_TEST: value }),
      );

      expect([value, error.problems.map((problem) => problem.variable)]).toEqual([
        value,
        ["STRIPE_WEBHOOK_SECRET_VELEXIS_TEST"],
      ]);
      expect(error.message).not.toContain(value);
    }
  });
});

describe("the webhook signing secrets of the Connect endpoints (OBE-078)", () => {
  /** Secrets of the documented shape, built at run time; none is a real secret. */
  const fakeSecret = (body = "0123456789abcdefABCDEF"): string => `whsec_${body.repeat(2)}`;
  const CONNECT = ["STRIPE_WEBHOOK_SECRET_CONNECT_TEST", "STRIPE_WEBHOOK_SECRET_CONNECT_LIVE"] as const;

  it("are optional and read by the API only, which refuses Connect deliveries of an environment without its secret", () => {
    const api = loadApiConfig(API_ENV);
    expect([api.STRIPE_WEBHOOK_SECRET_CONNECT_TEST, api.STRIPE_WEBHOOK_SECRET_CONNECT_LIVE]).toEqual([
      undefined,
      undefined,
    ]);
    const worker = loadWorkerConfig({ ...WORKER_ENV, STRIPE_WEBHOOK_SECRET_CONNECT_TEST: fakeSecret() });
    expect(worker).not.toHaveProperty("STRIPE_WEBHOOK_SECRET_CONNECT_TEST");
  });

  it("accept whsec_ secrets of letters, digits and the base64 characters, apart from the Velexis ones", () => {
    const secrets = {
      STRIPE_WEBHOOK_SECRET_VELEXIS_TEST: fakeSecret(),
      STRIPE_WEBHOOK_SECRET_CONNECT_TEST: fakeSecret("Connect0123456789"),
      STRIPE_WEBHOOK_SECRET_CONNECT_LIVE: fakeSecret("Ab+/=_-9"),
    };

    expect(loadApiConfig({ ...API_ENV, ...secrets })).toMatchObject(secrets);
  });

  it("refuse anything else, and never print it", () => {
    for (const name of CONNECT) {
      for (const value of [
        `sk_test_${"0123456789abcdef".repeat(2)}`,
        "whsec_short",
        `whsec_${"a".repeat(20)} x`,
      ]) {
        const error = configErrorOf(() => loadApiConfig({ ...API_ENV, [name]: value }));

        expect([value, error.problems.map((problem) => problem.variable)]).toEqual([value, [name]]);
        expect(error.message).not.toContain(value);
      }
    }
  });
});

describe("the e-mail settings of the worker (OBE-030)", () => {
  // OPS_ALERT_EMAIL was one of them until FIX-W28-NOTIFY moved it to the variables of both processes (below).
  const EMAIL_SETTINGS = ["SMTP_URL", "MAIL_FROM", "PUBLIC_OTA_ADMIN_URL"];

  it("are required by the worker and never read by the API", () => {
    const rest = Object.fromEntries(
      Object.entries(WORKER_ENV).filter(([name]) => !EMAIL_SETTINGS.includes(name)),
    );
    const error = configErrorOf(() => loadWorkerConfig(rest));
    const api = loadApiConfig({ ...API_ENV, ...WORKER_VARIABLES });

    expect(error.problems.map((problem) => problem.variable).sort()).toEqual([
      "MAIL_FROM",
      "PUBLIC_OTA_ADMIN_URL",
      "SMTP_URL",
    ]);
    for (const name of EMAIL_SETTINGS) {
      expect(api).not.toHaveProperty(name);
    }
  });

  it("accept a sender with or without a display name, and refuse one that is not one line with one address", () => {
    for (const value of [
      "no-reply@mail.ota.example.com",
      "Velexis OTA <no-reply@mail.ota.example.com>",
      '"Velexis OTA" <no-reply@mail.ota.example.com>',
    ]) {
      expect(loadWorkerConfig({ ...WORKER_ENV, MAIL_FROM: value }).MAIL_FROM).toBe(value);
    }
    for (const value of [
      "Velexis OTA",
      "a@example.com, b@example.com",
      "Velexis <a@example.com>, <b@example.com>",
      "Velexis\r\nBcc: x@example.com <a@example.com>",
    ]) {
      const error = configErrorOf(() => loadWorkerConfig({ ...WORKER_ENV, MAIL_FROM: value }));

      expect([value, error.problems.map((problem) => problem.variable)]).toEqual([value, ["MAIL_FROM"]]);
    }
  });

  it("refuse an SMTP URL that is not smtp(s), an ops address that is not one plain address, and a non-http admin URL", () => {
    for (const [name, value] of [
      ["SMTP_URL", "http://127.0.0.1:1025"],
      ["SMTP_URL", "not a url"],
      ["OPS_ALERT_EMAIL", "Ops <ops@example.com>"],
      ["OPS_ALERT_EMAIL", "ops@example.com, other@example.com"],
      ["PUBLIC_OTA_ADMIN_URL", "ftp://admin.ota.example.com"],
    ] as const) {
      const error = configErrorOf(() => loadWorkerConfig({ ...WORKER_ENV, [name]: value }));

      expect([value, error.problems.map((problem) => problem.variable)]).toEqual([value, [name]]);
    }
    expect(
      loadWorkerConfig({ ...WORKER_ENV, SMTP_URL: "smtps://user:dummy@smtp.example.com:465" }).SMTP_URL,
    ).toBe("smtps://user:dummy@smtp.example.com:465");
  });
});

describe("the Velexis ops address of both processes (FIX-W28-NOTIFY, lead decision (4) of 2026-10-23)", () => {
  it("[FIX-W28-NOTIFY AC2] is read by the API as by the worker, so StaffRecipients has the same last resort in both", () => {
    const address = "ops@velexis.example";

    expect(loadApiConfig({ ...API_ENV, OPS_ALERT_EMAIL: address }).OPS_ALERT_EMAIL).toBe(address);
    expect(loadWorkerConfig({ ...WORKER_ENV, OPS_ALERT_EMAIL: address }).OPS_ALERT_EMAIL).toBe(address);
    expect(Object.keys(apiConfigSchema)).toContain("OPS_ALERT_EMAIL");
    expect(Object.keys(workerConfigSchema)).toContain("OPS_ALERT_EMAIL");
  });

  it("[FIX-W28-NOTIFY AC2] is optional in both processes: neither needs it to start, and an empty value is none", () => {
    const withoutAddress = Object.fromEntries(
      Object.entries(WORKER_ENV).filter(([name]) => name !== "OPS_ALERT_EMAIL"),
    );

    expect(loadApiConfig(API_ENV).OPS_ALERT_EMAIL).toBeUndefined();
    expect(loadWorkerConfig(withoutAddress).OPS_ALERT_EMAIL).toBeUndefined();
    expect(loadApiConfig({ ...API_ENV, OPS_ALERT_EMAIL: "" }).OPS_ALERT_EMAIL).toBeUndefined();
  });

  it("[FIX-W28-NOTIFY AC2] is one plain e-mail address in both processes, refused otherwise without printing it", () => {
    for (const value of [
      "Ops <ops@example.com>",
      "ops@example.com, other@example.com",
      "not an address",
      "ops@example.com\r\nBcc: x@example.com",
    ]) {
      for (const load of [
        () => loadApiConfig({ ...API_ENV, OPS_ALERT_EMAIL: value }),
        () => loadWorkerConfig({ ...WORKER_ENV, OPS_ALERT_EMAIL: value }),
      ]) {
        const error = configErrorOf(load);

        expect([value, error.problems.map((problem) => problem.variable)]).toEqual([
          value,
          ["OPS_ALERT_EMAIL"],
        ]);
        expect(error.message).not.toContain(value);
      }
    }
  });

  it("[FIX-W28-NOTIFY AC2] is in the env file both units read on the VM, and in the development examples", () => {
    expect(renderedTemplate("ota-backend.env.example")["OPS_ALERT_EMAIL"]).toMatch(/@/);
    expect(renderedTemplate("ota-worker.env.example")).not.toHaveProperty("OPS_ALERT_EMAIL");
    expect(readEnvFile(join(APP_DIR, ".env.example"))["OPS_ALERT_EMAIL"]).toBe("ops@example.com");
  });
});

describe("the storage settings of both processes (OBE-053, OBE-054)", () => {
  it("default to the local driver and read STORAGE_DIR as an existing folder, in the worker and the API [OBE-054]", () => {
    const folder = mkdtempSync(join(tmpdir(), "velexis-ota-storage-"));
    try {
      const worker = loadWorkerConfig({ ...WORKER_ENV, STORAGE_DIR: folder });
      const api = loadApiConfig({ ...API_ENV, STORAGE_DIR: folder });

      expect([worker.STORAGE_DRIVER, worker.STORAGE_DIR]).toEqual(["local", folder]);
      expect([api.STORAGE_DRIVER, api.STORAGE_DIR]).toEqual(["local", folder]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  // KI-036 (FIX-W68-DEPLOYSCRIPT): `s3` passed this check (the test above pinned it) and both processes then stopped at
  // start in createStorage; the configuration check refuses it now, like any other value that is not `local`.
  it("refuse STORAGE_DRIVER=s3 in the worker and the API: 'must be one of local' [FIX-W68-DEPLOYSCRIPT AC2]", () => {
    const folder = mkdtempSync(join(tmpdir(), "velexis-ota-storage-"));
    try {
      for (const [name, load, env] of [
        ["worker", loadWorkerConfig, WORKER_ENV],
        ["api", loadApiConfig, API_ENV],
      ] as const) {
        const error = configErrorOf(() => load({ ...env, STORAGE_DRIVER: "s3", STORAGE_DIR: folder }));
        expect([name, error.problems]).toEqual([
          name,
          [{ variable: "STORAGE_DRIVER", reason: "must be one of local" }],
        ]);
        expect(error.message).toContain("STORAGE_DRIVER must be one of local");
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("refuse a folder that does not exist (the VM's by default) and a driver that is not local", () => {
    const missing = join(tmpdir(), `velexis-ota-missing-${process.pid}`, "storage");
    const loaders = [
      ["worker", WORKER_ENV, loadWorkerConfig],
      ["api", API_ENV, loadApiConfig],
    ] as const;

    for (const [name, env, load] of loaders) {
      const withoutDir = Object.fromEntries(
        Object.entries(env).filter(([variable]) => variable !== "STORAGE_DIR"),
      );
      for (const [source, variable] of [
        [{ ...env, STORAGE_DIR: missing }, "STORAGE_DIR"],
        [{ ...env, STORAGE_DRIVER: "gcs" }, "STORAGE_DRIVER"],
      ] as const) {
        const error = configErrorOf(() => load(source));
        expect([name, error.problems.map((problem) => problem.variable)]).toEqual([name, [variable]]);
      }
      // Without the variable the VM's folder is the value, checked like one: here it exists only where it was
      // created.
      if (existsSync(DEFAULT_STORAGE_DIR)) {
        expect([name, load(withoutDir).STORAGE_DIR]).toEqual([name, DEFAULT_STORAGE_DIR]);
      } else {
        expect([
          name,
          configErrorOf(() => load(withoutDir)).problems.map((problem) => problem.variable),
        ]).toEqual([name, ["STORAGE_DIR"]]);
      }
    }
  });
});

describe("the document URL key of the API (OBE-054)", () => {
  it("is a required key file of at least 32 bytes that only the API reads", () => {
    const folder = mkdtempSync(join(tmpdir(), "velexis-ota-url-key-"));
    try {
      const short = join(folder, "short.key");
      writeFileSync(short, `${Buffer.alloc(16, 1).toString("base64")}\n`, { mode: 0o600 });
      const readable = join(folder, "readable.key");
      writeFileSync(readable, `${Buffer.alloc(32, 1).toString("base64")}\n`, { mode: 0o644 });
      chmodSync(readable, 0o644);
      const withoutKey = Object.fromEntries(
        Object.entries(API_ENV).filter(([variable]) => variable !== "DOCUMENT_URL_KEY_FILE"),
      );

      for (const source of [
        withoutKey,
        { ...API_ENV, DOCUMENT_URL_KEY_FILE: short },
        { ...API_ENV, DOCUMENT_URL_KEY_FILE: readable },
        { ...API_ENV, DOCUMENT_URL_KEY_FILE: join(folder, "missing.key") },
      ]) {
        const error = configErrorOf(() => loadApiConfig(source));
        expect(error.problems.map((problem) => problem.variable)).toEqual(["DOCUMENT_URL_KEY_FILE"]);
      }
      expect(loadApiConfig(API_ENV).DOCUMENT_URL_KEY_FILE).toBe(testApiCredentials().documentUrlKeyFile);
      expect(loadWorkerConfig({ ...WORKER_ENV, ...API_ONLY })).not.toHaveProperty("DOCUMENT_URL_KEY_FILE");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("the previous signing key of a rotation (FIX-W48-OTA, lead decision (15f) of 2026-11-11)", () => {
  /** A folder of key files made up for these tests; no value is a secret. */
  let folder = "";

  /** Writes `pem` to a new file of the folder with `mode`, as an operator installs a key (0400 or 0600). */
  function keyFile(name: string, pem: string, mode = 0o600): string {
    const path = join(folder, name);
    writeFileSync(path, pem, { mode });
    // The umask may have removed bits from `mode`; set exactly what the test asked for.
    chmodSync(path, mode);
    return path;
  }

  const ed25519 = () =>
    generateKeyPairSync("ed25519", {
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });

  /** The reasons of a refused JWT_PREVIOUS_PUBLIC_KEY_FILE, after checking that no message names the path or a key. */
  function reasons(path: string): string[] {
    const error = configErrorOf(() => loadApiConfig({ ...API_ENV, JWT_PREVIOUS_PUBLIC_KEY_FILE: path }));
    expect(error.message).not.toContain(path);
    // The DER prefixes of an Ed25519 SPKI and PKCS#8 block in base64: no line of a key file is quoted.
    expect(error.message).not.toMatch(/MCowBQYDK2Vw|MC4CAQAwBQYDK2Vw/);
    return error.problems.map((problem) => `${problem.variable}: ${problem.reason}`);
  }

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "velexis-ota-previous-key-"));
  });

  afterAll(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  it("[FIX-W48-OTA AC1] is optional and the API's only: unset or empty outside a rotation, the previous key's public half during one", () => {
    const previous = keyFile("previous.pub.pem", ed25519().publicKey);

    expect(loadApiConfig(API_ENV).JWT_PREVIOUS_PUBLIC_KEY_FILE).toBeUndefined();
    expect(
      loadApiConfig({ ...API_ENV, JWT_PREVIOUS_PUBLIC_KEY_FILE: "" }).JWT_PREVIOUS_PUBLIC_KEY_FILE,
    ).toBeUndefined();
    expect(
      loadApiConfig({ ...API_ENV, JWT_PREVIOUS_PUBLIC_KEY_FILE: previous }).JWT_PREVIOUS_PUBLIC_KEY_FILE,
    ).toBe(previous);
    expect(
      loadWorkerConfig({ ...WORKER_ENV, ...API_ONLY, JWT_PREVIOUS_PUBLIC_KEY_FILE: previous }),
    ).not.toHaveProperty("JWT_PREVIOUS_PUBLIC_KEY_FILE");
  });

  it("[FIX-W48-OTA AC1] refuses the current key's public half, a private key, a key that is not Ed25519, a missing file and one others may read, naming the variable and never its path or a key", () => {
    const current = keyFile(
      "current.pub.pem",
      createPublicKey(readFileSync(testApiCredentials().jwtKeyFile, "utf8")).export({
        type: "spki",
        format: "pem",
      }) as string,
    );
    const privateKey = keyFile("private.pem", ed25519().privateKey);
    const both = keyFile("both.pem", `${ed25519().publicKey}${ed25519().privateKey}`);
    const ec = keyFile(
      "ec.pub.pem",
      generateKeyPairSync("ec", {
        namedCurve: "P-256",
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      }).publicKey,
    );
    const readable = keyFile("readable.pub.pem", ed25519().publicKey, 0o644);

    expect(reasons(current)).toEqual([
      "JWT_PREVIOUS_PUBLIC_KEY_FILE: holds the public half of JWT_PRIVATE_KEY_FILE (the same kid); it must hold the key signed with before the rotation",
    ]);
    for (const path of [privateKey, both]) {
      expect(reasons(path)).toEqual([
        "JWT_PREVIOUS_PUBLIC_KEY_FILE: must hold only a public key (PEM, `-----BEGIN PUBLIC KEY-----`), never a private key",
      ]);
    }
    expect(reasons(ec)).toEqual([
      "JWT_PREVIOUS_PUBLIC_KEY_FILE: holds a key of type ec; OTA tokens are signed with Ed25519",
    ]);
    for (const path of [readable, join(folder, "missing.pub.pem")]) {
      expect(reasons(path).map((reason) => reason.split(":")[0])).toEqual(["JWT_PREVIOUS_PUBLIC_KEY_FILE"]);
    }
  });
});

describe("the airline card's kill switch", () => {
  it("is off by default and in the deploy template, on in development, and only for true, false, 1 or 0 [OBE-050 AC1]", () => {
    expect(loadApiConfig(API_ENV).AIRLINE_CARD_ENABLED).toBe(false);
    for (const [raw, value] of [
      ["true", true],
      ["1", true],
      ["false", false],
      ["0", false],
    ] as const) {
      expect([raw, loadApiConfig({ ...API_ENV, AIRLINE_CARD_ENABLED: raw }).AIRLINE_CARD_ENABLED]).toEqual([
        raw,
        value,
      ]);
    }
    for (const raw of ["yes", "on", "TRUE "]) {
      const error = configErrorOf(() => loadApiConfig({ ...API_ENV, AIRLINE_CARD_ENABLED: raw }));
      expect(error.problems.map((problem) => problem.variable)).toEqual(["AIRLINE_CARD_ENABLED"]);
    }
    // Production keeps the switch off until the M6 security review (OBE-086); development and CI turn it on.
    expect(renderedTemplate("ota-backend.env.example")["AIRLINE_CARD_ENABLED"]).toBe("false");
    expect(readEnvFile(join(APP_DIR, ".env.example"))["AIRLINE_CARD_ENABLED"]).toBe("true");
    // The worker never reads it.
    expect(loadWorkerConfig({ ...WORKER_ENV, AIRLINE_CARD_ENABLED: "true" })).not.toHaveProperty(
      "AIRLINE_CARD_ENABLED",
    );
  });
});

describe("example and template files", () => {
  it("accept the local values of the root and app .env.example files", () => {
    const local = {
      ...readEnvFile(join(REPO_ROOT, ".env.example")),
      ...readEnvFile(join(APP_DIR, ".env.example")),
    };
    // The pepper path is relative to the workspace root, where `pnpm dev:keys` writes it; a scratch root with the
    // test process's pepper at that place stands in for a developer's checkout.
    const root = mkdtempSync(join(tmpdir(), "velexis-ota-config-"));
    try {
      const pepperFile = join(root, local["API_KEY_PEPPER_FILE"] ?? "missing");
      mkdirSync(dirname(pepperFile), { recursive: true });
      copyFileSync(testApiCredentials().pepperFile, pepperFile);
      chmodSync(pepperFile, 0o600);

      // The OTA backend's own signing key of `pnpm dev:keys`, in the same folder (OBE-031).
      const jwtKeyFile = join(root, local["JWT_PRIVATE_KEY_FILE"] ?? "missing");
      copyFileSync(testApiCredentials().jwtKeyFile, jwtKeyFile);
      chmodSync(jwtKeyFile, 0o600);
      // And its document URL key (OBE-054).
      const documentUrlKeyFile = join(root, local["DOCUMENT_URL_KEY_FILE"] ?? "missing");
      copyFileSync(testApiCredentials().documentUrlKeyFile, documentUrlKeyFile);
      chmodSync(documentUrlKeyFile, 0o600);
      // The storage folder that `pnpm dev:keys` creates (OBE-053), relative to the same root.
      const storageDir = join(root, local["STORAGE_DIR"] ?? "missing");
      mkdirSync(storageDir, { recursive: true });

      // The key folder of `pnpm dev:keys` (MASTER_KEY_DIR, the pepper's folder) is the scratch root's too.
      const api = loadApiConfig({
        ...local,
        API_KEY_PEPPER_FILE: pepperFile,
        JWT_PRIVATE_KEY_FILE: jwtKeyFile,
        DOCUMENT_URL_KEY_FILE: documentUrlKeyFile,
        MASTER_KEY_DIR: join(root, local["MASTER_KEY_DIR"] ?? "missing"),
        STORAGE_DIR: storageDir,
      });
      const worker = loadWorkerConfig({
        ...local,
        MASTER_KEY_DIR: join(root, local["MASTER_KEY_DIR"] ?? "missing"),
        STORAGE_DIR: storageDir,
      });

      expect(local["API_KEY_PEPPER_FILE"]).toBe(".local/keys/api-key-pepper");
      expect(local["JWT_PRIVATE_KEY_FILE"]).toBe(".local/keys/ota-jwt-ed25519.pem");
      expect(local["DOCUMENT_URL_KEY_FILE"]).toBe(".local/keys/document-url.key");
      expect(api.DOCUMENT_URL_KEY_FILE).toBe(documentUrlKeyFile);
      expect(local["MASTER_KEY_DIR"]).toBe(".local/keys");
      expect(api.MASTER_KEY_DIR).toBe(dirname(pepperFile));
      expect(api.AMADEUS_BASE_URL_TEST).toBe("http://127.0.0.1:4900");
      // OBE-159: the PKFare fake's address in both files, the API's only.
      expect([api.PKFARE_BASE_URL_TEST, api.PKFARE_BASE_URL_LIVE]).toEqual([
        "http://127.0.0.1:4950",
        "http://127.0.0.1:4950",
      ]);
      for (const file of [join(REPO_ROOT, ".env.example"), join(APP_DIR, ".env.example")]) {
        const values = readEnvFile(file);
        expect([file, values["PKFARE_BASE_URL_TEST"], values["PKFARE_BASE_URL_LIVE"]]).toEqual([
          file,
          "http://127.0.0.1:4950",
          "http://127.0.0.1:4950",
        ]);
      }
      expect(worker).not.toHaveProperty("PKFARE_BASE_URL_TEST");
      // OBE-169: Velexis's contact of PKFare orders on reserved names in the root file, the API's only.
      expect([api.PKFARE_CONTACT_EMAIL, api.PKFARE_CONTACT_PHONE]).toEqual([
        "bookings@ota.example.com",
        "+44 7700900123",
      ]);
      expect(worker).not.toHaveProperty("PKFARE_CONTACT_EMAIL");
      expect(api.APP_ENV).toBe("development");
      expect(api.DATABASE_URL).toContain("velexis_ota_app");
      expect(api.PORT).toBe(4000);
      expect(api.STOREFRONT_BASE_DOMAIN).toBe("ota.example.com");
      // FIX-W28-NOTIFY: both processes read the Velexis ops address.
      expect([api.OPS_ALERT_EMAIL, worker.OPS_ALERT_EMAIL]).toEqual(["ops@example.com", "ops@example.com"]);
      expect(worker.HEALTH_PORT).toBe(4001);
      expect(worker.DATABASE_PROVISIONER_URL).toContain("velexis_provisioner");
      // OBE-030: Mailpit, and a sender on the Velexis-controlled sending domain.
      expect(worker.SMTP_URL).toBe("smtp://127.0.0.1:1025");
      expect(worker.MAIL_FROM).toMatch(/<no-reply@mail\.ota\.example\.com>$/);
      expect(worker.STOREFRONT_BASE_DOMAIN).toBe("ota.example.com");
      expect(local["STORAGE_DIR"]).toBe(".local/storage");
      expect([worker.STORAGE_DRIVER, worker.STORAGE_DIR]).toEqual(["local", storageDir]);
      expect([api.STORAGE_DRIVER, api.STORAGE_DIR]).toEqual(["local", storageDir]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("matches deploy/env: every variable of both schemas is in the unit's env files, except the ports", () => {
    const shared = renderedTemplate("ota-backend.env.example");
    const worker = renderedTemplate("ota-worker.env.example");

    // The pepper and the signing key of the OTA zone's key folder on the VM (ADR-0026); the test process's own files
    // stand in for them.
    expect(shared["API_KEY_PEPPER_FILE"]).toBe(`${shared["MASTER_KEY_DIR"] ?? "missing"}/api-key-pepper`);
    expect(shared["JWT_PRIVATE_KEY_FILE"]).toBe(
      `${shared["MASTER_KEY_DIR"] ?? "missing"}/ota-jwt-ed25519.pem`,
    );
    expect(shared["DOCUMENT_URL_KEY_FILE"]).toBe(`${shared["MASTER_KEY_DIR"] ?? "missing"}/document-url.key`);
    // The OTA zone's key folder and the VM's storage folder do not exist here either: the test process's own stand in.
    const api = loadApiConfig({
      ...shared,
      API_KEY_PEPPER_FILE: testApiCredentials().pepperFile,
      JWT_PRIVATE_KEY_FILE: testApiCredentials().jwtKeyFile,
      DOCUMENT_URL_KEY_FILE: testApiCredentials().documentUrlKeyFile,
      MASTER_KEY_DIR: testApiCredentials().masterKeyDir,
      STORAGE_DIR: API_ONLY["STORAGE_DIR"] ?? "missing",
    });
    expect(api.APP_ENV).toBe("production");
    // Empty in the template: the connection's or the shared account's base_url is used on the VM.
    expect([api.AMADEUS_BASE_URL_TEST, api.AMADEUS_BASE_URL_LIVE]).toEqual([undefined, undefined]);
    // OBE-159: the PKFare overrides are named and empty in the template; the account's host is used on the VM.
    expect([shared["PKFARE_BASE_URL_TEST"], shared["PKFARE_BASE_URL_LIVE"]]).toEqual(["", ""]);
    expect([api.PKFARE_BASE_URL_TEST, api.PKFARE_BASE_URL_LIVE]).toEqual([undefined, undefined]);
    // OBE-169: Velexis's contact of PKFare orders is named and empty in the template (never CHANGE_ME, KI-004): staff
    // fill it in on the VM; until then a PKFare completion answers 424 SUPPLIER_NOT_CONFIGURED.
    expect([shared["PKFARE_CONTACT_EMAIL"], shared["PKFARE_CONTACT_PHONE"]]).toEqual(["", ""]);
    expect([api.PKFARE_CONTACT_EMAIL, api.PKFARE_CONTACT_PHONE]).toEqual([undefined, undefined]);
    // Nor does the VM's storage folder (OBE-053): the template names it, the test process's folder stands in for it.
    expect(shared["STORAGE_DIR"]).toBe(DEFAULT_STORAGE_DIR);
    expect(
      loadWorkerConfig({
        ...shared,
        ...worker,
        MASTER_KEY_DIR: testApiCredentials().masterKeyDir,
        STORAGE_DIR: WORKER_VARIABLES["STORAGE_DIR"] ?? "missing",
      }).APP_ENV,
    ).toBe("production");
    // PORT and HEALTH_PORT are set by the velexis-ota-api and velexis-ota-worker units. The previous signing key of a
    // rotation is optional and only a comment of the template (FIX-W48-OTA), so velexis-deploy requires no line.
    expect(shared).not.toHaveProperty("JWT_PREVIOUS_PUBLIC_KEY_FILE");
    expect(readFileSync(join(REPO_ROOT, "deploy/env/ota-backend.env.example"), "utf8")).toContain(
      "#   JWT_PREVIOUS_PUBLIC_KEY_FILE=/etc/velexis/keys/ota/ota-jwt-ed25519.previous.pub.pem",
    );
    for (const name of Object.keys(apiConfigSchema).filter(
      (variable) => variable !== "PORT" && variable !== "JWT_PREVIOUS_PUBLIC_KEY_FILE",
    )) {
      expect(shared).toHaveProperty(name);
    }
    for (const name of Object.keys(workerConfigSchema).filter((variable) => variable !== "HEALTH_PORT")) {
      expect({ ...shared, ...worker }).toHaveProperty(name);
    }
  });
});

describe("loading the process environment", () => {
  it("validates the process environment when no source is given [OBE-001 AC3]", () => {
    // production: no .env.local file is read, so only the stubbed environment counts.
    for (const [name, value] of Object.entries(API_ENV)) {
      vi.stubEnv(name, value);
    }
    vi.stubEnv("DATABASE_URL", "");

    const error = configErrorOf(() => loadApiConfig());

    expect(error.problems.map((problem) => problem.variable)).toEqual(["DATABASE_URL"]);
  });

  it("reads the same variables as an explicit source", () => {
    for (const [name, value] of Object.entries(WORKER_ENV)) {
      vi.stubEnv(name, value);
    }

    expect(loadWorkerConfig()).toEqual(loadWorkerConfig(WORKER_ENV));
  });
});
