// Configuration of the OTA backend (README §3, docs/mvp/conventions.md §8), validated by @velexis/config.
//
// The API (dist/main.js) and the worker (dist/worker.js) share one codebase but not one configuration: each process
// validates only its own schema, so a variable the other process needs is never read, never required and never
// present in the object this process gets. The privileged DSN of the worker (DATABASE_PROVISIONER_URL, role
// velexis_provisioner) is the main case: the API unit cannot read /etc/velexis/ota-worker.env (ADR-0026), and its
// configuration has no such entry even when the variable is set. DATABASE_MIGRATOR_URL belongs to deploys and the
// local migration commands only and is in neither schema (ADR-0004, configuration matrix of
// docs/mvp/architecture.md §6). Later tasks extend the schemas.
import type { KeyObject } from "node:crypto";
import { isIP } from "node:net";
import { resolve } from "node:path";
import {
  ConfigError,
  defineConfig,
  env,
  loadDevEnvFiles,
  readKeyFile,
  type ConfigOf,
  type ConfigProblem,
  type EnvSource,
  type EnvVar,
} from "@velexis/config";
import { API_KEY_PEPPER_MIN_BYTES, SIGNED_URL_KEY_MIN_BYTES } from "@velexis/crypto";
import { STORAGE_DRIVERS } from "@velexis/db/storage";
import {
  isSamePublicKey,
  JWT_PUBLIC_KEY_MIN_BYTES,
  previousPublicKeyOf,
  signingPublicKeyOf,
} from "./identity/jwt-keys";

/** The package folder (`ota/backend`, or `ota-backend` in a release): `src/` and `dist/` are one level down. */
export const APP_DIR = resolve(__dirname, "..");

/** Process names: the `app` field of every log line and the prefix of the PostgreSQL `application_name`. */
export const API_APP = "ota-api";
export const WORKER_APP = "ota-worker";

const POSTGRES_PROTOCOLS = ["postgres:", "postgresql:"] as const;
const REDIS_PROTOCOLS = ["redis:", "rediss:"] as const;

/** The named address ranges of Express' `trust proxy` setting (proxy-addr). */
const TRUST_PROXY_PRESETS: readonly string[] = ["loopback", "linklocal", "uniquelocal"];

/** Why one `TRUST_PROXY` item is refused, or `undefined` when it is a preset, an address or a CIDR range. */
function trustProxyItemProblem(item: string): string | undefined {
  if (TRUST_PROXY_PRESETS.includes(item)) {
    return undefined;
  }
  const [address = "", prefix, extra] = item.split("/");
  const family = isIP(address);
  if (family === 0 || extra !== undefined) {
    return "must list loopback, linklocal, uniquelocal, IP addresses or CIDR ranges";
  }
  if (prefix !== undefined) {
    // A prefix length of 0 (0.0.0.0/0, ::/0) would trust every address, as `true` does.
    const bits = /^\d{1,3}$/.test(prefix) ? Number(prefix) : Number.NaN;
    if (!(bits >= 1 && bits <= (family === 4 ? 32 : 128))) {
      return "has a CIDR prefix length out of range (1 to 32 for IPv4, 1 to 128 for IPv6)";
    }
  }
  return undefined;
}

/**
 * Express' `trust proxy` setting as a list: the proxies whose `X-Forwarded-For` is believed. Only named ranges,
 * addresses and CIDR ranges are accepted; `true`, `*` and hop counts, which would trust any client that sends the
 * header, are refused. The default `loopback` matches Caddy and the Vite dev proxy on the same machine.
 */
function trustProxy(defaultValue: readonly string[]): EnvVar<readonly string[]> {
  const list = env.list({ default: defaultValue });
  return {
    ...list,
    kind: "trustProxy",
    parse(raw, context) {
      const result = list.parse(raw, context);
      if (!result.ok) {
        return result;
      }
      for (const item of result.value as readonly string[]) {
        const problem = trustProxyItemProblem(item);
        if (problem !== undefined) {
          return { ok: false, reason: problem };
        }
      }
      return result;
    },
  };
}

/**
 * A host name in lower case, without a trailing dot, of at least two labels: the rule of `redis.keys.ts` and of the
 * `domain` invalidation event (PADR-0004 item 1).
 */
const HOST_NAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** `MASTER_KEY_CURRENT`: a KEK id of `LocalFileKeyProvider`, `local:v<N>` with N >= 1 and no leading zeros. */
const KEK_ID = /^local:v[1-9][0-9]{0,8}$/;

/**
 * An e-mail address without anchors: the `email` format of ajv-formats ("full" mode, the one the OpenAPI validation
 * uses; dot-atom local part, two or more labels), as the platform backend's configuration has it.
 */
const ADDRESS =
  "[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";

/**
 * One e-mail address as the OTA backend sends to it: the `email` format of the OpenAPI validation, ASCII only and at
 * most 254 characters. Nothing SMTP or Nodemailer could read as several addresses, a display name or a comment passes
 * (no spaces, quotes, angle brackets, commas, parentheses or line breaks).
 */
export const EMAIL_ADDRESS = new RegExp(`^(?=.{3,254}$)${ADDRESS}$`, "i");

/**
 * MAIL_FROM: an address, or a display name and the address in angle brackets (`"Velexis OTA" <no-reply@…>`,
 * `Velexis OTA <no-reply@…>`). One line, one address. The notifications module sends from its address with the OTA's
 * brand name as the display name (OADR-0013 item 5); the display name here is used only where no brand is known.
 */
export const MAIL_FROM_PATTERN = new RegExp(
  `^(?:${ADDRESS}|(?:"[^"\\\\\\r\\n]*"|[^"<>,;:@\\\\\\r\\n]*?)\\s*<${ADDRESS}>)$`,
  "i",
);

/**
 * The keys of the Velexis Stripe account per environment (ADR-0011 (A), OADR-0010 point 1): a secret or restricted key
 * (`sk_…`, `rk_…`) and a publishable key (`pk_…`) of that mode, so a live key never sits in a test variable or the
 * other way round. Each is optional: an environment without both keys has no `velexis`-mode payments (`424
 * PAYMENT_PROVIDER_NOT_CONFIGURED`, and `storefront.get` lists no payment method), so the API starts on a VM whose
 * Stripe keys are not filled in yet (provision-vm.sh: "Stripe when needed"); the live keys stay empty until the M6
 * launch checklist. A placeholder value (`isStripePlaceholder`) counts as unset, as an empty one does. A refused value
 * is named, never printed (@velexis/config).
 */
export const STRIPE_KEY_PATTERNS = Object.freeze({
  secret: { test: /^(?:sk|rk)_test_[A-Za-z0-9_]+$/, live: /^(?:sk|rk)_live_[A-Za-z0-9_]+$/ },
  publishable: { test: /^pk_test_[A-Za-z0-9_]+$/, live: /^pk_live_[A-Za-z0-9_]+$/ },
});

/**
 * A Stripe webhook signing secret (`whsec_…`, OADR-0010 point 4): the Dashboard's and the Stripe CLI's secrets are
 * `whsec_` and letters and digits; the base64 characters are accepted too. A refused value is named, never printed.
 */
export const STRIPE_WEBHOOK_SECRET_PATTERN = /^whsec_[A-Za-z0-9+/=_-]{8,}$/;

/**
 * The end of the placeholder values that the `.env.example` files give the Stripe variables (`sk_test_replace_me`,
 * `pk_test_replace_me`, `whsec_replace_me`): they pass the key and secret patterns above, but they are no keys.
 */
export const STRIPE_PLACEHOLDER_SUFFIX = "_replace_me";

/**
 * True for a Stripe value that is a placeholder (`STRIPE_PLACEHOLDER_SUFFIX`), which counts as unset (KI-026, lead
 * decision (39r) of 2026-11-23): a `.env.local` copied from `.env.example` without real keys then runs like one
 * without the variables, so storefront.get lists no card method and checkout.createPayment answers `424
 * PAYMENT_PROVIDER_NOT_CONFIGURED` instead of offering the card and failing at Stripe with `502`, and the webhook
 * receiver refuses deliveries as it does without a secret. The e2e harness (tools/e2e/support/stack.ts
 * `givenOtaStripeKeys`) likewise treats the example files' dummies as no keys, by comparing with the values it reads
 * from them.
 */
export function isStripePlaceholder(value: string): boolean {
  return value.endsWith(STRIPE_PLACEHOLDER_SUFFIX);
}

/**
 * An optional Stripe key or webhook secret of `pattern`: a placeholder (`isStripePlaceholder`) counts as unset, as an
 * empty value does; any other value must match. A refused value is named, never printed.
 */
function stripeValue(pattern: RegExp): EnvVar<string | undefined> {
  const value = env.string({ pattern, optional: true });
  return {
    ...value,
    kind: "stripeValue",
    parse(raw, context) {
      return isStripePlaceholder(raw) ? { ok: true, value: undefined } : value.parse(raw, context);
    },
  };
}

/** The storage folder on the VM (ADR-0017; `velexis-ota`'s, mode 0700, provision-vm.sh): STORAGE_DIR's default. */
export const DEFAULT_STORAGE_DIR = "/var/lib/velexis/storage";

/** Variables of both processes. */
const sharedSchema = {
  APP_ENV: env.enum(["development", "test", "production"] as const),
  LOG_LEVEL: env.enum(["debug", "info", "warn", "error"] as const, { default: "info" }),
  // Role velexis_ota_app: DML on tenant schemas, SELECT on reference and on selected platform tables (ADR-0004).
  DATABASE_URL: env.url({ protocols: POSTGRES_PROTOCOLS }),
  REDIS_URL: env.url({ protocols: REDIS_PROTOCOLS }),
  // The OTA zone's key folder (ADR-0010, ADR-0026): every `master-v<N>.key` in it is the KEK `local:v<N>`, and
  // MASTER_KEY_CURRENT names the one that wraps new data keys (identical copies of the platform zone's files, so the
  // OTA backend decrypts the Amadeus secrets the platform encrypted). The API loads them in the Amadeus module
  // (OBE-017: client secrets, cached access tokens), the HTTP module (OBE-014: idempotent replays that carry a token in
  // `idempotency_keys.response_ciphertext`), the checkout module (OBE-036: travellers' documents) and the notifications
  // module (OBE-030: the secret variables of an e-mail it queues); the worker in the notifications module, which
  // decrypts `notifications.secret_payload_ciphertext` to render an e-mail.
  MASTER_KEY_DIR: env.dir(),
  MASTER_KEY_CURRENT: env.string({ pattern: KEK_ID }),
  // `<key>.<STOREFRONT_BASE_DOMAIN>` is a tenant's storefront sub-domain (ADR-0018, OADR-0009 point 2): the API
  // resolves edge requests by it, and the worker builds the links of e-mails on it (OADR-0015 point 5, OBE-030).
  STOREFRONT_BASE_DOMAIN: env.string({ pattern: HOST_NAME }),
  // The Velexis Stripe account (OBE-038; STRIPE_KEY_PATTERNS above): the keys of `velexis`-mode payments (and of
  // `connect_standard` from M5) per environment. Only the payments module reads them
  // (src/payments/stripe/stripe-client.factory.ts): the API creates, reads and updates PaymentIntents and hands the
  // publishable key to the storefront through storefront.get; the worker reads the PaymentIntents, charges, refunds and
  // disputes of the webhook events again (OBE-039, OADR-0010 point 5), and from OBE-040 voids, captures and refunds.
  // Both units read ota-backend.env, which holds them. A placeholder value (`…_replace_me`, the `.env.example` files')
  // counts as unset (`stripeValue`, KI-026).
  STRIPE_SECRET_KEY_TEST: stripeValue(STRIPE_KEY_PATTERNS.secret.test),
  STRIPE_PUBLISHABLE_KEY_TEST: stripeValue(STRIPE_KEY_PATTERNS.publishable.test),
  STRIPE_SECRET_KEY_LIVE: stripeValue(STRIPE_KEY_PATTERNS.secret.live),
  STRIPE_PUBLISHABLE_KEY_LIVE: stripeValue(STRIPE_KEY_PATTERNS.publishable.live),
  // The StorageAdapter of @velexis/db/storage (ADR-0017, OADR-0013 items 7 and 9; OBE-053, OBE-054): `local` (the MVP)
  // keeps the objects as files under STORAGE_DIR, an existing folder (checked here; `.local/storage` locally, which
  // `pnpm dev:keys` creates). The worker's documents module writes the rendered PDFs there (`tenant_<key>/documents/…`)
  // and reads the storefront's square logo from it (`tenant_<key>/assets/…`); the API's reads the PDFs it serves at
  // their signed URLs (`GET /v1/files/…`, OBE-054). This check refuses any driver but `local`: STORAGE_DRIVERS lists
  // only it, and `s3` is a planned driver without an adapter (KI-036). Both units read ota-backend.env, which holds
  // them.
  STORAGE_DRIVER: env.enum(STORAGE_DRIVERS, { default: "local" }),
  STORAGE_DIR: env.dir({ default: DEFAULT_STORAGE_DIR }),
  // Velexis ops, one plain address (EMAIL_ADDRESS): the last recipient of an OTA's staff alerts, after the OTA's
  // `ops_alert_email` and its owners (notifications/staff-recipients.ts, OADR-0013 item 5), and the recipient of the
  // operational alerts of the OTA backend (airline-card abuse, refused Amadeus credentials; OADR-0004). Both processes
  // raise staff alerts (checkout.complete, a refresh and the console in the API; the jobs in the worker), so both read
  // it since FIX-W28-NOTIFY (lead decision (4) of 2026-10-23); before, only the worker had it and the API skipped an
  // alert of an OTA without an address or an owner. Optional: without it such an alert is skipped and logged. Both
  // units read ota-backend.env, which holds it.
  OPS_ALERT_EMAIL: env.string({ pattern: EMAIL_ADDRESS, optional: true }),
} as const;

/**
 * The storefront edge credential (ADR-0018): at least 24 characters of `[A-Za-z0-9_-]`. provision-vm.sh generates 48
 * hex characters, the development value of the `.env.example` files has 25; an empty value and the unsubstituted
 * `@@EDGE_SECRET@@` placeholder of the deploy template are refused.
 */
const EDGE_SECRET = /^[A-Za-z0-9_-]{24,}$/;

/**
 * The OTA admin's first-party service key (ADR-0008, OADR-0009 rule 1.2): `sk_` and at least 16 of `[A-Za-z0-9_]`, the
 * pattern the OTA admin's own configuration checks (ota/admin/src/config.ts). provision-vm.sh generates `sk_svc_` and 48
 * hex characters, the development value of the `.env.example` files is `sk_dev_…`; an empty value and the
 * unsubstituted `@@OTA_ADMIN_SERVICE_KEY@@` placeholder are refused.
 */
export const SERVICE_KEY_PATTERN = /^sk_[A-Za-z0-9_]{16,}$/;

/**
 * The DER length of an Ed25519 private key in PKCS#8 (`openssl genpkey -algorithm ed25519`, `pnpm dev:keys`): the
 * least JWT_PRIVATE_KEY_FILE may hold. The identity module's TokenService also checks that the key is Ed25519.
 */
export const JWT_PRIVATE_KEY_MIN_BYTES = 48;

/**
 * The loopback hosts on which an `http:` supplier base URL is accepted: the stub or the fake in development and CI. The
 * PKFare client checks its target's host against this same list (`pkfare.client.ts`), so the list is written once.
 */
export const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "localhost", "[::1]"];

/**
 * PKFARE_CONTACT_EMAIL (OBE-169 step 4; multi-supplier plan A35): one Velexis mailbox as PreciseBooking takes it, whose
 * page allows no special character but `@`, `_` and `-` beside the dots of the address (ota/docs/suppliers/pkfare-facts.md
 * PKF-134; `PreciseBooking V8.md`, the contact's `email`): a dot-atom local part of letters, digits, `_` and `-`, and a
 * domain of two or more labels, at most 254 characters. A refused value is named, never printed (@velexis/config).
 */
export const PKFARE_CONTACT_EMAIL_PATTERN =
  /^(?=.{3,254}$)[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

/**
 * PKFARE_CONTACT_PHONE (OBE-169 step 4; A35): one Velexis number in the two parts PreciseBooking takes (`telCode`, the
 * country calling code, and `mobile`), written `+<country calling code> <number>` with one space between them
 * (`+44 7700900000`): 1 to 3 digits after the `+`, then 4 to 14 digits. The PKFare adapter reads the two parts with the
 * same pattern (its groups 1 and 2).
 */
export const PKFARE_CONTACT_PHONE_PATTERN = /^\+([1-9][0-9]{0,2}) ([0-9]{4,14})$/;

/**
 * An optional Amadeus base URL (`AMADEUS_BASE_URL_TEST`, `_LIVE`): the origin that every Amadeus request of that
 * environment goes to instead of the connection's (flows/amadeus-connection-and-tokens.md §2 rule 5). The client
 * secret and the access tokens travel to it, so only `https:` is accepted, or `http:` on the loopback interface (the
 * stub, as the CHECK of `platform.amadeus_accounts.base_url` allows); a path, query, fragment or user info is refused.
 * The value is the URL's origin (`http://127.0.0.1:4900`, no trailing slash).
 *
 * The PKFare overrides `PKFARE_BASE_URL_TEST` and `_LIVE` take the same rule (OBE-159 step 4; the lead's ruling S6, the
 * part "OBE-159's variables" accepted with the owner's go for wave 80 on 2026-12-02): the origin every PKFare request of
 * that environment goes to instead of the host of Velexis's PKFare account, the partner id and the signature travel to
 * it. The host guard (src/supply/registry/supply-host-guard.ts) still refuses it with APP_ENV=production unless it is
 * PKFare's official host of the environment.
 */
function amadeusBaseUrl(): EnvVar<string | undefined> {
  const url = env.url({ protocols: ["https:", "http:"], optional: true });
  return {
    ...url,
    kind: "amadeusBaseUrl",
    parse(raw, context) {
      const result = url.parse(raw, context);
      if (!result.ok) {
        return result;
      }
      const parsed = new URL(raw);
      if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.includes(parsed.hostname)) {
        return {
          ok: false,
          reason: "must be an https URL, or an http URL on the loopback interface (the stub or the fake)",
        };
      }
      if (
        parsed.pathname !== "/" ||
        parsed.search !== "" ||
        parsed.hash !== "" ||
        parsed.username !== "" ||
        parsed.password !== ""
      ) {
        return {
          ok: false,
          reason: "must be an origin only, without a path, query, fragment or credentials",
        };
      }
      return { ok: true, value: parsed.origin };
    },
  };
}

/** Why PUBLIC_OTA_API_URL is refused whatever APP_ENV says (`publicOtaApiUrl`). */
const PUBLIC_OTA_API_URL_NOT_A_BASE = "must be a base URL without credentials, query or fragment";
/** Why PUBLIC_OTA_API_URL is refused with APP_ENV=production (`publicOtaApiUrlProblems`). */
const PUBLIC_OTA_API_URL_NOT_HTTPS = "must be an https URL with APP_ENV=production";

/**
 * PUBLIC_OTA_API_URL, the API's public base URL (FIX-W40-OTA, lead decision (2a) of 2026-11-03: the platform backend's
 * rule of FIX-W39-PLATFORM for its copy of the same value): an `http:` or `https:` URL that the paths of the absolute
 * URLs given to key callers follow (`<PUBLIC_OTA_API_URL>/v1/assets/…`, `/v1/files/…`), so a path is allowed but user
 * name, password, query and fragment are refused in every environment. An empty `?` or `#` leaves `search` and `hash`
 * empty, so the text itself is checked for them. `https:` with `APP_ENV=production` is a rule between two variables:
 * `publicOtaApiUrlProblems` checks it. The value is kept as given (the callers drop trailing slashes); a refused one is
 * named, never printed.
 */
function publicOtaApiUrl(): EnvVar<string> {
  const url = env.url({ protocols: ["https:", "http:"] });
  return {
    ...url,
    kind: "publicOtaApiUrl",
    parse(raw, context) {
      const result = url.parse(raw, context);
      if (!result.ok) {
        return result;
      }
      const parsed = new URL(raw);
      if (parsed.username !== "" || parsed.password !== "" || raw.includes("?") || raw.includes("#")) {
        return { ok: false, reason: PUBLIC_OTA_API_URL_NOT_A_BASE };
      }
      return result;
    },
  };
}

/** The API process (`dist/main.js`, unit velexis-ota-api). */
export const apiConfigSchema = {
  ...sharedSchema,
  // The unit sets PORT=4000; the API binds 127.0.0.1 only (architecture.md §3).
  PORT: env.port({ default: 4000 }),
  TRUST_PROXY: trustProxy(["loopback"]),
  // The shared secret Caddy sends in X-Velexis-Edge on every storefront /api/* request (ADR-0018, OADR-0009 rule
  // 1.1); compared in constant time by the caller guard, never logged. The same value is in caddy.env.
  VELEXIS_EDGE_SECRET: env.string({ pattern: EDGE_SECRET }),
  // The OTA admin's first-party service key (OBE-060; ADR-0008, OADR-0009 rule 1.2, OADR-0011 point 4): `X-Api-Key`
  // equal to it (constant time) on a direct loopback connection without X-Forwarded-For or X-Forwarded-Host is the
  // service caller, which may call console operations only, with a staff token. The same value is in ota-admin.env;
  // never logged (the logger redacts X-Api-Key).
  OTA_ADMIN_SERVICE_KEY: env.string({ pattern: SERVICE_KEY_PATTERN }),
  // The platform admin's first-party service key (OBE-196; OADR-0009 rule 1.2 and its dated note of 2026-11-28,
  // PADR-0021 item 5): `X-Api-Key` equal to it (constant time) on a direct loopback connection without X-Forwarded-For or
  // X-Forwarded-Host is the support caller, which reaches the operations of the tag `Support` only. The rules of
  // OTA_ADMIN_SERVICE_KEY, and a different value (`serviceKeyProblems`): one key never opens both doors. The same value
  // is in platform-admin.env; never logged (the logger redacts X-Api-Key). The refusal to start on equal keys is
  // Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change
  // it. 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals").
  PLATFORM_ADMIN_SERVICE_KEY: env.string({ pattern: SERVICE_KEY_PATTERN }),
  // The HMAC pepper of API key hashes (PADR-0005 item 3): an identical copy of the platform's file in the OTA zone's
  // key folder (ADR-0026). Checked at start-up (mode 0400 or 0600, at least 32 bytes after base64 decoding); the
  // configuration holds the path, and the tenancy module reads the key once.
  API_KEY_PEPPER_FILE: env.secretFile({ minBytes: API_KEY_PEPPER_MIN_BYTES }),
  // The OTA backend's own Ed25519 signing key (ADR-0008, architecture §3.2): customer access tokens (OBE-031) and
  // later staff tokens, with its JWK thumbprint as `kid`. A PKCS#8 PEM file of mode 0400 or 0600 in the OTA zone's key
  // folder, never the platform's key. Checked here and read once by the identity module's TokenService, which refuses
  // a key that is not Ed25519. Only the API signs and verifies tokens; the worker does not read it.
  JWT_PRIVATE_KEY_FILE: env.secretFile({ minBytes: JWT_PRIVATE_KEY_MIN_BYTES, encoding: "pem" }),
  // Optional, during a rotation of JWT_PRIVATE_KEY_FILE only (FIX-W48-OTA, lead decision (15f) of 2026-11-11; ADR-0010
  // "Rotation"; ota/docs/runbooks/jwt-key-rotation.md): the public half (SPKI PEM, `openssl pkey -pubout`) of the key
  // the API signed with before. The API also accepts the customer and staff access tokens of that key's `kid` for their
  // remaining lifetime (15 minutes at most) and signs with JWT_PRIVATE_KEY_FILE only; once the line is removed and the
  // API restarted, they are refused. The file must exist with mode 0400 or 0600, hold an Ed25519 public key and no
  // private key, and not the public half of JWT_PRIVATE_KEY_FILE (`jwtPreviousKeyProblems`). Unset after a suspected
  // exposure of the old key: its tokens must stop at once. The same name as the platform backend's (FIX-W48-PLATFORM).
  // Only the API reads it; the worker signs and verifies no token.
  JWT_PREVIOUS_PUBLIC_KEY_FILE: env.secretFile({
    minBytes: JWT_PUBLIC_KEY_MIN_BYTES,
    encoding: "pem",
    optional: true,
  }),
  // The HMAC key of the signed document URLs (ADR-0010, ADR-0017, OADR-0013 item 9; OBE-054): `document-url.key` of
  // the OTA zone's key folder only (the platform never has it), 32 random bytes in base64, mode 0400 or 0600. Checked at
  // start-up and read once by the documents module, which signs `GET /v1/files/<storageKey>?exp=…&sig=…` with it for
  // bookings.getDocumentDownloadUrl and checks the signature of every download. Only the API signs and verifies; the
  // worker does not read it.
  DOCUMENT_URL_KEY_FILE: env.secretFile({ minBytes: SIGNED_URL_KEY_MIN_BYTES }),
  // The API's public base URL, for absolute URLs given to key callers (asset and file links; ADR-0018), the same value
  // as the platform backend's PUBLIC_OTA_API_URL. Never with credentials, a query or a fragment, and an https URL with
  // APP_ENV=production (FIX-W40-OTA, lead decision (2a) of 2026-11-03; `publicOtaApiUrl`, `publicOtaApiUrlProblems`).
  PUBLIC_OTA_API_URL: publicOtaApiUrl(),
  // Optional overrides of the Amadeus host per environment (the stub, http://127.0.0.1:4900, in development and CI);
  // empty on the VM, where the connection's or the shared account's base_url is used (OADR-0001 point 4).
  AMADEUS_BASE_URL_TEST: amadeusBaseUrl(),
  AMADEUS_BASE_URL_LIVE: amadeusBaseUrl(),
  // Optional overrides of the PKFare host per environment (OBE-159; the fake, http://127.0.0.1:4950, in development and
  // CI); empty on the VM, where the host of Velexis's PKFare account is used, then PKFare's official host. The rule of
  // the Amadeus overrides above; the API reads them, the worker does not.
  PKFARE_BASE_URL_TEST: amadeusBaseUrl(),
  PKFARE_BASE_URL_LIVE: amadeusBaseUrl(),
  // Velexis's contact of every PKFare order (OBE-169 step 4; multi-supplier plan A35: every contact e-mail and phone
  // number sent to PKFare for a Velexis source is a Velexis mailbox or number): PreciseBooking's `email` and
  // `buyerEmail` take PKFARE_CONTACT_EMAIL, its `telCode` and `mobile`, `buyerTelCode` and `buyerMobile` the two parts of
  // PKFARE_CONTACT_PHONE (PKFARE_CONTACT_EMAIL_PATTERN and PKFARE_CONTACT_PHONE_PATTERN above). Optional and without a
  // default (conventions §8): empty in the deploy template until staff fill them in on the VM; without both, the PKFare
  // adapter's Create order refuses a completion before the claim with `424 SUPPLIER_NOT_CONFIGURED`. Neither is a
  // secret; neither reaches a log line or the call log. The API reads them, the worker does not (no job sends an
  // order). Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may
  // change it: the two names, the phone's form and the patterns. 2026-12-23: accepted with the owner's go for wave 93.
  PKFARE_CONTACT_EMAIL: env.string({ pattern: PKFARE_CONTACT_EMAIL_PATTERN, optional: true }),
  PKFARE_CONTACT_PHONE: env.string({ pattern: PKFARE_CONTACT_PHONE_PATTERN, optional: true }),
  // The signing secrets of the Velexis account's webhook endpoints, `/webhooks/stripe/velexis/{test,live}` (OBE-039,
  // OADR-0010 point 4). Optional: an environment without its secret refuses every delivery with `400` (Stripe keeps
  // sending it, so nothing is lost once the secret is set); the live one stays empty until the M6 launch checklist.
  // Only the webhook receiver reads them (src/payments/webhooks/webhook-receiver.service.ts); never logged. A
  // placeholder value (`whsec_replace_me`) counts as unset (`stripeValue`, KI-026).
  STRIPE_WEBHOOK_SECRET_VELEXIS_TEST: stripeValue(STRIPE_WEBHOOK_SECRET_PATTERN),
  STRIPE_WEBHOOK_SECRET_VELEXIS_LIVE: stripeValue(STRIPE_WEBHOOK_SECRET_PATTERN),
  // The signing secrets of the Velexis platform's Connect endpoints for the OTAs' connected accounts,
  // `/webhooks/stripe/connect/{test,live}` (OBE-078, OADR-0010 point 4): the payment events of every `connect_standard`
  // account. Optional, as the Velexis ones: an environment without its secret refuses every delivery with `400`. The
  // `api_keys` endpoint `/webhooks/stripe/c/<ppc_id>` has no variable: each connection's own secret is stored
  // encrypted on its platform row. Only the webhook receiver reads them; never logged. A placeholder counts as unset.
  STRIPE_WEBHOOK_SECRET_CONNECT_TEST: stripeValue(STRIPE_WEBHOOK_SECRET_PATTERN),
  STRIPE_WEBHOOK_SECRET_CONNECT_LIVE: stripeValue(STRIPE_WEBHOOK_SECRET_PATTERN),
  // The global kill switch of the airline-card method (ADR-0011, OADR-0004 point 1; OBE-050), `false` by default
  // (`true`, `false`, `1` or `0`; anything else is refused at start-up). Off, checkout.createPayment refuses
  // `airline_card` (`403 FEATURE_DISABLED`) and storefront.get never lists it, whatever the tenants' settings say.
  // `true` in development and CI only until the M6 security review (OBE-086); `false` in the deploy template.
  AIRLINE_CARD_ENABLED: env.bool({ default: false }),
} as const;

/** The worker process (`dist/worker.js`, unit velexis-ota-worker). */
export const workerConfigSchema = {
  ...sharedSchema,
  // The unit sets HEALTH_PORT=4001; the worker serves /health/* on 127.0.0.1 only.
  HEALTH_PORT: env.port({ default: 4001 }),
  // Role velexis_provisioner: tenant provisioning and migrations (CREATE on the database, owner of the tenant schemas,
  // nothing on platform or reference; ADR-0004). /etc/velexis/ota-worker.env on the VM. Never used to serve requests.
  DATABASE_PROVISIONER_URL: env.url({ protocols: POSTGRES_PROTOCOLS }),
  // E-mail (ADR-0017, OADR-0013 item 5): only the worker sends, through SMTP (Mailpit `smtp://127.0.0.1:1025` in
  // development), from the address of MAIL_FROM with the OTA's brand name as the display name.
  SMTP_URL: env.url({ protocols: ["smtp:", "smtps:"] }),
  MAIL_FROM: env.string({ pattern: MAIL_FROM_PATTERN }),
  // The OTA admin's public base URL: the links of staff alert e-mails (OADR-0013 item 4).
  PUBLIC_OTA_ADMIN_URL: env.url({ protocols: ["https:", "http:"] }),
} as const;

/** The variables both processes read: what shared modules such as `health` may use. */
export type SharedConfig = ConfigOf<typeof sharedSchema>;
export type ApiConfig = ConfigOf<typeof apiConfigSchema>;
export type WorkerConfig = ConfigOf<typeof workerConfigSchema>;

/**
 * The PUBLIC_OTA_API_URL rule that a schema entry cannot express (FIX-W40-OTA, lead decision (2a) of 2026-11-03, as the
 * platform backend's `publicOtaApiUrlProblems` of FIX-W39-PLATFORM): with `APP_ENV=production` it is an `https:` URL.
 * Key callers get absolute asset URLs and signed document URLs on it (a signed URL is a credential for 5 minutes), and
 * the VM's API is reached through Caddy over HTTPS only; `http:` stays allowed in development and tests
 * (`http://localhost:4000`). A value that is invalid on its own, or an invalid APP_ENV, is reported by the schema, not
 * here; the reason never holds the value.
 */
function publicOtaApiUrlProblems(source: EnvSource | undefined): ConfigProblem[] {
  let values;
  try {
    values = defineConfig(
      { APP_ENV: sharedSchema.APP_ENV, PUBLIC_OTA_API_URL: apiConfigSchema.PUBLIC_OTA_API_URL },
      source,
    );
  } catch (error) {
    if (error instanceof ConfigError) {
      return [];
    }
    throw error;
  }
  return values.APP_ENV === "production" && new URL(values.PUBLIC_OTA_API_URL).protocol !== "https:"
    ? [{ variable: "PUBLIC_OTA_API_URL", reason: PUBLIC_OTA_API_URL_NOT_HTTPS }]
    : [];
}

/** The reason of a PLATFORM_ADMIN_SERVICE_KEY equal to OTA_ADMIN_SERVICE_KEY; it never holds the value. */
export const SERVICE_KEYS_EQUAL =
  "must differ from OTA_ADMIN_SERVICE_KEY: each first-party server has its own key";

/**
 * The rule between the two first-party service keys that a schema entry cannot express (OBE-196): the platform admin's
 * key differs from the OTA admin's, so the OTA admin's key is never the support caller and the platform admin's never
 * the service caller. Keys that are invalid on their own are reported by the schema, not here; the reason never holds
 * a value.
 */
function serviceKeyProblems(source: EnvSource | undefined): ConfigProblem[] {
  let keys;
  try {
    keys = defineConfig(
      {
        OTA_ADMIN_SERVICE_KEY: apiConfigSchema.OTA_ADMIN_SERVICE_KEY,
        PLATFORM_ADMIN_SERVICE_KEY: apiConfigSchema.PLATFORM_ADMIN_SERVICE_KEY,
      },
      source,
    );
  } catch (error) {
    if (error instanceof ConfigError) {
      return [];
    }
    throw error;
  }
  return keys.PLATFORM_ADMIN_SERVICE_KEY === keys.OTA_ADMIN_SERVICE_KEY
    ? [{ variable: "PLATFORM_ADMIN_SERVICE_KEY", reason: SERVICE_KEYS_EQUAL }]
    : [];
}

/**
 * The JWT_PREVIOUS_PUBLIC_KEY_FILE rules that a schema entry cannot express (FIX-W48-OTA, lead decision (15f) of
 * 2026-11-11, as the platform backend's rule of FIX-W48-PLATFORM): the file holds one Ed25519 public key and no private
 * key, and not the public half of JWT_PRIVATE_KEY_FILE, whose `kid` the API signs with (a previous key with the current
 * `kid` is refused). A file that is invalid on its own (missing, readable by others, no PEM block) is reported by the
 * schema, not here; a JWT_PRIVATE_KEY_FILE that holds no Ed25519 key is TokenService's to report. The reasons never
 * hold the path or a byte of a key.
 */
function jwtPreviousKeyProblems(source: EnvSource | undefined): ConfigProblem[] {
  let files;
  try {
    files = defineConfig(
      {
        JWT_PRIVATE_KEY_FILE: apiConfigSchema.JWT_PRIVATE_KEY_FILE,
        JWT_PREVIOUS_PUBLIC_KEY_FILE: apiConfigSchema.JWT_PREVIOUS_PUBLIC_KEY_FILE,
      },
      source,
    );
  } catch (error) {
    if (error instanceof ConfigError) {
      return [];
    }
    throw error;
  }
  if (files.JWT_PREVIOUS_PUBLIC_KEY_FILE === undefined) {
    return [];
  }
  let previous: KeyObject;
  try {
    previous = previousPublicKeyOf(
      readKeyFile(files.JWT_PREVIOUS_PUBLIC_KEY_FILE, {
        minBytes: JWT_PUBLIC_KEY_MIN_BYTES,
        encoding: "pem",
      }),
    );
  } catch (error) {
    return [{ variable: "JWT_PREVIOUS_PUBLIC_KEY_FILE", reason: (error as Error).message }];
  }
  const current = signingPublicKeyOf(
    readKeyFile(files.JWT_PRIVATE_KEY_FILE, { minBytes: JWT_PRIVATE_KEY_MIN_BYTES, encoding: "pem" }),
  );
  return current !== undefined && isSamePublicKey(current, previous)
    ? [
        {
          variable: "JWT_PREVIOUS_PUBLIC_KEY_FILE",
          reason:
            "holds the public half of JWT_PRIVATE_KEY_FILE (the same kid); it must hold the key signed with before the rotation",
        },
      ]
    : [];
}

/**
 * Validates `source` against the schema and the process's rules between variables (`check`). Without a source it
 * validates the process environment, after filling unset variables from `ota/backend/.env.local` and the root
 * `.env.local` in development and tests (never when `APP_ENV` or `NODE_ENV` is `production`: on the VM systemd provides
 * the environment). Throws one `ConfigError` naming every missing or invalid variable, never a value: the schema's
 * problems first, then those of `check`.
 */
function load<S extends typeof apiConfigSchema | typeof workerConfigSchema>(
  schema: S,
  source: EnvSource | undefined,
  check: (source: EnvSource | undefined) => readonly ConfigProblem[] = () => [],
): ConfigOf<S> {
  if (source === undefined) {
    loadDevEnvFiles({ appDir: APP_DIR });
  }
  // Without a source, `defineConfig` reads the process environment (with the files above filled in).
  const problems = [...check(source)];
  try {
    const config = defineConfig(schema, source);
    if (problems.length === 0) {
      return config;
    }
  } catch (error) {
    if (!(error instanceof ConfigError)) {
      throw error;
    }
    problems.unshift(...error.problems);
  }
  throw new ConfigError(problems);
}

/**
 * The API's configuration (see `load`), with the production rule of PUBLIC_OTA_API_URL (`publicOtaApiUrlProblems`),
 * the rules of the previous signing key of a rotation (`jwtPreviousKeyProblems`) and the two different service keys
 * (`serviceKeyProblems`, OBE-196).
 */
export function loadApiConfig(source?: EnvSource): ApiConfig {
  return load(apiConfigSchema, source, (checked) => [
    ...publicOtaApiUrlProblems(checked),
    ...jwtPreviousKeyProblems(checked),
    ...serviceKeyProblems(checked),
  ]);
}

/** The worker's configuration (see `load`). */
export function loadWorkerConfig(source?: EnvSource): WorkerConfig {
  return load(workerConfigSchema, source);
}
