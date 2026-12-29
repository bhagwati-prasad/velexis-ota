// The offline Google Cloud deployment guide, deploy/gcp-deployment/index.html, against the repository (task X-077).
// Run: node --test tools/ci/*.test.mjs (ci.yml's build-test job runs every test of this folder, so this test needs no
// workflow change).
//
// The page is one HTML file with three scripts: #tpl-setenv (the env-file setter, the bash script every env-file box
// writes to the VM and runs, values on stdin only), #guide-logic (pure logic: inputs, derived values, the boxes that
// write files, export and import; no DOM) and #guide-ui (the DOM). This test reads the page as text, runs #guide-logic
// in node:vm with an empty global object, and checks the page against the repository: pageProblems() gives one
// { item, message } per problem of the static items S1 to S27 of the X-077 specification (§11.2), each naming its item:
// one of the folder's two files (with X-078's gcp-minimal.html), the head and the Content-Security-Policy of
// deploy/demo-deployment.html, nothing loaded, nothing stored, no injected code, the links, the controls and the
// inputs, the fills, the ticks, the env names against deploy/env/*.env.example and the setter's append list, the cited
// paths and lines, provision-vm.sh's steps and the lockout guard's ADMIN_USER, check-vm.sh's groups, the installed
// commands and the units, the Caddyfile's six sites, the uptime monitors, the allow-list's SMTP and rclone lines, the
// code's patterns, the e-mail rule, the secrets, no real-looking value, no Node.js major, test mode and PKFare, the
// source notes and the shape of every paste block.
// Then it runs bash (§11.3): the setter alone on rendered copies of the templates, with logging stand-ins first on PATH
// (as apt-signing-key.test.mjs does for curl); every file-writing box pasted into an interactive bash as one piped
// stream, and the alert box as a bracketed paste in a pseudo-terminal (util-linux script), each value read back the way
// systemd and bash read it; export and import; the encoders. Finally (§11.4) each check fails, naming its item, on a
// scratch copy of the page with one wrong item.
//
// It needs git, bash 5, awk, coreutils and script (util-linux), never root and never the network. Every sample is a
// reserved name (example.org, example.net, 203.0.113.10); secret samples are built at run time, so this file holds no
// real-looking value.
//
// S12 checks that every cited file exists, every cited line is within it and every piece (data-has) occurs in it; it
// does not check that the piece stands on the cited lines, so a line added above a cited one never turns CI red. That
// placement is a command, run by hand as fix-pci-refs.mjs is for the PCI pack (lead decision (33i); tools/ci/README.md):
//
//   node tools/ci/gcp-deployment.test.mjs --refs [--fix [--dry-run]] [--root <dir>]
//
// A run with an option is that command (refsCommand below) and registers no test; node --test passes no option.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import vm from "node:vm";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The options of a direct run (node tools/ci/gcp-deployment.test.mjs --refs …), or null for the tests: node --test
 * gives this file no argument (nor, without process isolation, one that starts with "-"). An unknown option, and an
 * option without --refs or a --dry-run without --fix, stop the run before it reads or writes anything.
 */
function commandOf(args) {
  if (!args.some((a) => a.startsWith("-"))) return null;
  const { values } = parseArgs({
    args,
    options: {
      refs: { type: "boolean" },
      fix: { type: "boolean" },
      "dry-run": { type: "boolean" },
      root: { type: "string" },
    },
  });
  if (values.refs !== true || (values["dry-run"] === true && values.fix !== true)) {
    throw new Error("usage: node tools/ci/gcp-deployment.test.mjs --refs [--fix [--dry-run]] [--root <dir>]");
  }
  return values;
}
const COMMAND = commandOf(process.argv.slice(2));
// The command registers no test, so a direct run with an option runs none.
const { after, describe, it } = COMMAND === null ? nodeTest : { after() {}, describe() {}, it() {} };

const PAGE = "deploy/gcp-deployment/index.html";
const DEMO = "deploy/demo-deployment.html";
const ENV_DIR = "deploy/env";
const PROVISION = "deploy/scripts/provision-vm.sh";
const CHECK_VM = "deploy/scripts/check-vm.sh";
const DEPLOY_SH = "deploy/scripts/deploy.sh";
const EGRESS_SH = "deploy/scripts/egress.sh";
const SHIP_LOGS = "deploy/scripts/ship-logs.sh";
const CADDYFILE = "deploy/caddy/Caddyfile";
const ALLOW_LIST = "deploy/egress/allowed-hosts.conf";
const SYSTEMD = "deploy/systemd";
const RUNBOOK = "docs/mvp/deployment-single-vm.md";
const SSH_ACCESS = "docs/mvp/runbooks/ssh-access.md";
const OTA_CONFIG = "ota/backend/src/config.ts";
const PLATFORM_CONFIG = "platform/backend/src/config.ts";
const ADMIN_CLI = "platform/backend/src/admin/admin-cli.commands.ts";
const DEMO_OTA = "platform/backend/src/tenants/demo-ota.command.ts";
const AMADEUS_VERIFIER = "platform/backend/src/supplier-connections/amadeus-credentials.verifier.ts";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const MODES = ["rehearsal", "production"];

// ---- What the specification fixes (X-077 specification §2 to §12) -----------------------------------------------

/** §10: the sections in page order, the h2 of each, its modes and its ticks. */
const SECTIONS = [
  ["s-about", "How this page works", "both", []],
  [
    "s-start",
    "Before you start",
    "both",
    [
      "start.accounts-2fa",
      "start.password-manager",
      "start.authenticator",
      "start.domain",
      "start.mail-later",
    ],
  ],
  [
    "s-shell",
    "Cloud Shell, tools and keys",
    "both",
    ["shell.tools", "shell.admin-key", "shell.deploy-key", "shell.age-keys", "shell.age-removed"],
  ],
  [
    "s-project",
    "Google Cloud project, network and the static address",
    "both",
    [
      "project.ready",
      "project.policies",
      "project.budget",
      "project.network",
      "project.firewall",
      "project.address",
    ],
  ],
  ["s-dns", "GoDaddy DNS", "both", ["dns.records", "dns.caa", "dns.checked", "dns.mail"]],
  ["s-release", "The release tag", "both", ["release.commit", "release.tag", "release.checked"]],
  ["s-vm", "The VM", "both", ["vm.rehearsal-gone", "vm.old-gone", "vm.created", "vm.checked"]],
  [
    "s-login",
    "First login and Google Cloud preparation",
    "both",
    [
      "login.ssh-config",
      "login.host-key",
      "login.sudo",
      "login.agent-off",
      "login.agent-test",
      "login.metadata-key-removed",
      "login.sshd",
      "login.console-password",
      "login.apt",
      "login.fetchers",
    ],
  ],
  [
    "s-code",
    "The code of the tag and the Caddy build",
    "both",
    ["code.clone", "code.caddy", "code.upload", "code.preflight"],
  ],
  [
    "s-totp",
    "The second factor (TOTP), enrolled before provisioning",
    "both",
    ["totp.enrolled", "totp.scratch-codes"],
  ],
  ["s-provision", "Provisioning", "both", ["provision.run", "provision.totp-login", "provision.check"]],
  [
    "s-env",
    "The environment files",
    "both",
    [
      "env.sudo",
      "env.caddy",
      "env.platform-backend",
      "env.platform-frontend",
      "env.platform-admin",
      "env.ota-backend",
      "env.ota-admin",
      "env.alert",
      "env.check",
      "env.restart",
      "env.screen-cleared",
    ],
  ],
  [
    "s-backup",
    "Backups to Backblaze B2 and the security logs",
    "both",
    [
      "backup.bucket",
      "backup.key",
      "backup.key-checked",
      "backup.recipients",
      "backup.rclone",
      "backup.env",
      "backup.first",
      "backup.checks",
      "backup.logs",
    ],
  ],
  [
    "s-pass",
    "All PASS and the offline copy",
    "both",
    ["pass.all", "pass.offline-copy", "pass.second-run", "pass.diff"],
  ],
  [
    "s-breakglass",
    "Break-glass and snapshots",
    "both",
    ["breakglass.serial", "breakglass.serial-off", "snapshots.schedule"],
  ],
  [
    "s-github",
    "GitHub: the production environment and its secrets",
    "both",
    ["github.environment", "github.secrets", "github.known-hosts", "github.deploy-key-removed"],
  ],
  [
    "s-deploy",
    "The first Deploy",
    "both",
    ["deploy.run", "deploy.approve", "deploy.checks", "deploy.same-again"],
  ],
  [
    "s-apps",
    "First-run application setup",
    "both",
    ["apps.mail", "apps.admin", "apps.amadeus", "apps.stripe", "apps.demo", "apps.ping", "apps.x041"],
  ],
  ["s-uptime", "UptimeRobot", "production", ["uptime.monitors", "uptime.contacts", "uptime.test"]],
  [
    "s-checks",
    "Checks",
    "both",
    [
      "checks.check-vm",
      "checks.healthcheck",
      "checks.egress",
      "checks.live",
      "checks.alert-test",
      "checks.shiplogs",
      "checks.reboot",
    ],
  ],
  ["s-rehearsal-end", "Finish the rehearsal", "rehearsal", ["end.records", "end.b2-key", "end.delete"]],
  ["s-weeks", "The first weeks", "production", ["weeks.aide", "weeks.waf", "weeks.updates"]],
  ["s-later", "Later deploys", "both", []],
  ["s-rollback", "Rollback and restore", "both", []],
  ["s-gaps", "Not covered by this release, and open gaps", "both", []],
  ["s-settings", "Your settings", "both", []],
  ["s-trouble", "Troubleshooting", "both", []],
  ["s-reference", "Reference", "both", []],
].map(([id, title, modes, ticks]) => ({ id, title, modes, ticks }));

/** §10: the ticks of one mode inside a section of both modes. */
const TICK_MODES = {
  "vm.rehearsal-gone": "production",
  "pass.second-run": "rehearsal",
  "pass.diff": "rehearsal",
  "snapshots.schedule": "production",
  "deploy.same-again": "production",
  "apps.x041": "rehearsal",
};

/** §3.5: the secret fields, exactly. */
const SECRET_FIELDS = [
  "SMTP_USER",
  "SMTP_PASSWORD",
  "B2_KEY_ID",
  "B2_APPLICATION_KEY",
  "STRIPE_SECRET_KEY_TEST",
  "STRIPE_WEBHOOK_SECRET_VELEXIS_TEST",
  "AMADEUS_TEST_CLIENT_ID",
  "AMADEUS_TEST_CLIENT_SECRET",
];

/** §3.11: the hosts an external link (and a vendor note's data-url) may name. */
const LINK_HOSTS = [
  "console.cloud.google.com",
  "docs.cloud.google.com",
  "cloud.google.com",
  "github.com",
  "docs.github.com",
  "www.godaddy.com",
  "dcc.godaddy.com",
  "www.backblaze.com",
  "secure.backblaze.com",
  "rclone.org",
  "uptimerobot.com",
  "help.uptimerobot.com",
  "dashboard.stripe.com",
  "docs.stripe.com",
  "letsencrypt.org",
  "learn.microsoft.com",
  "packages.ubuntu.com",
  "ubuntu.com",
];

/**
 * S22: the registered domains of the vendors whose hosts the page may name (the hosts of §3.11 and the vendor hosts
 * the spec's boxes and points name: the Ubuntu archive, the Go module proxy, the B2 endpoints, the Amadeus test base
 * URL shown but never typed, GoDaddy's name servers, the Google APIs a box enables, the Microsoft 365 relays the page
 * refuses, the CAs of the CAA advice, the age tool's site). Every other domain-like literal must be a reserved name.
 */
const VENDOR_DOMAINS = [
  "google.com",
  "googleapis.com",
  "google.internal",
  "github.com",
  "godaddy.com",
  "domaincontrol.com",
  "backblaze.com",
  "backblazeb2.com",
  "rclone.org",
  "uptimerobot.com",
  "stripe.com",
  "letsencrypt.org",
  "sectigo.com",
  "zerossl.com",
  "microsoft.com",
  "office365.com",
  "outlook.com",
  "ubuntu.com",
  "golang.org",
  "amadeus.com",
  "age-encryption.org",
];

/** R2 of §1: every heredoc delimiter of the page's boxes. */
const DELIMITERS = [
  "VELEXIS_END_OF_SETENV",
  "VELEXIS_END_OF_VALUES",
  "VELEXIS_END_OF_RCLONE",
  "VELEXIS_END_OF_AGENT_CONFIG",
  "VELEXIS_END_OF_SSH_CONFIG",
];

/**
 * §12: the repository gaps the page names, one [data-gap] each (G19 from review round 1: the hide-plus-lifecycle path;
 * G20 from round 4: X-021's throwaway-VM step and node-upgrade.md §5).
 */
const GAP_IDS = Array.from({ length: 20 }, (_, i) => `G${i + 1}`);

/** The plan block's append list: the only names the setter may add, each named by the repository. */
const APPEND_LIST = { "caddy.env": ["VELEXIS_WAF_ENGINE"], "backup.env": ["SECURITY_LOG_LOCK_DAYS"] };

/** §8 "Not written": the env files no block may touch. */
const NOT_WRITTEN = [
  "healthcheck.env",
  "migrator.env",
  "reference-loader.env",
  "ota-worker.env",
  "platform-worker.env",
];

/** The plan block's six A records at GoDaddy, with the default labels. */
const DNS_NAMES = ["platform", "admin.platform", "api.platform", "admin.ota", "api.ota", "*.ota"];

/** The longest a child process of this test may run (node:test has no timeout of its own; CI's job has 45 minutes). */
const CHILD_TIMEOUT = 30000;

/** §7.2 rule 8: the only programs the setter starts (rm from its trap on a failed write). */
const SETTER_PROGRAMS = ["dirname", "basename", "tail", "mktemp", "chown", "chmod", "mv", "stat", "rm"];

// ---- Samples (reserved names; the secrets built at run time) -----------------------------------------------------

const ALPHABET = "abcdefghijklmnopqrstuvwxyz";
const SECRETS = {
  SMTP_USER: ["relay", "user"].join("-") + "@example.net",
  // Every character a shell or an env file could read otherwise: !! $HOME `id` ' " # & % + : / =.
  SMTP_PASSWORD: ["Fake", "!!", "pw", "$HOME", "`id`", "'q", '"x', "#1&%+:/="].join(""),
  B2_KEY_ID: ["test", "key", "id"].join("") + "0123456789",
  B2_APPLICATION_KEY: ["test", "Application", "Key"].join("") + "+/=" + "0123456789",
  STRIPE_SECRET_KEY_TEST: ["sk", "test", "fake"].join("_") + "0".repeat(20),
  STRIPE_WEBHOOK_SECRET_VELEXIS_TEST: ["whsec", "fake"].join("_") + "2".repeat(20),
  AMADEUS_TEST_CLIENT_ID: ["test", "client", "id"].join("") + "0001",
  AMADEUS_TEST_CLIENT_SECRET: ["test", "client", "secret"].join("") + "0001",
};

/** Every input of §4 filled, each valid and a reserved name where it names a host, an address or an IPv4. */
const SAMPLE = {
  REHEARSAL_DEPLOY: "true",
  GA_HARDEN: "true",
  SUDO_GROUP_FALLBACK: "true",
  GCP_PROJECT_NEW: "true",
  GCP_PROJECT_ID: "velexis-test-1",
  GCP_BILLING_ACCOUNT: "000000-000000-000000",
  GCP_BUDGET_AMOUNT: "50",
  GCP_REGION: "europe-west2",
  GCP_ZONE: "europe-west2-b",
  GCP_NETWORK: "velexis-net",
  GCP_SUBNET: "velexis-subnet",
  GCP_SUBNET_RANGE: "10.10.0.0/24",
  GCP_ADDRESS_NAME: "velexis-ip",
  VM_TAG: "velexis-web",
  VM_IPV4: "203.0.113.10",
  VM_NAME_REHEARSAL: "velexis-rehearsal",
  VM_NAME_PRODUCTION: "velexis-prod",
  VM_MACHINE_TYPE: "e2-custom-4-8192",
  VM_DISK_GB: "160",
  VM_DISK_TYPE: "pd-balanced",
  BOOT_DISK_NAME: "velexis-prod",
  OLD_VM_NAME: "velexis-old",
  OLD_VM_ZONE: "europe-west2-a",
  SNAPSHOT_START_UTC: "04:00",
  ADMIN_USER: "opsadmin",
  DOMAIN: "example.org",
  PLATFORM_LABEL: "platform",
  STOREFRONT_LABEL: "ota",
  SMTP_HOST: "smtp.example.net",
  OPS_MAILBOX: "ops@example.net",
  ACME_EMAIL: "certs@example.net",
  MAIL_FROM_PLATFORM_NAME: "Velexis",
  MAIL_FROM_PLATFORM_ADDRESS: "no-reply@example.net",
  MAIL_FROM_OTA_NAME: "Velexis OTA",
  MAIL_FROM_OTA_ADDRESS: "no-reply@example.org",
  ALERT_FROM: "alerts@example.net",
  ALERT_HOST_LABEL: "velexis-test",
  B2_BUCKET: "velexis-backups-test",
  B2_BUCKET_REHEARSAL: "velexis-backups-test-r",
  B2_ENDPOINT: "s3.eu-central-003.backblazeb2.com",
  AGE_DATA_PUBKEY: "age1" + "q".repeat(58),
  AGE_CONFIG_PUBKEY: "age1" + "p".repeat(58),
  REPO_URL: "https://github.com/example/velexis-ota",
  RELEASE_TAG: "v1.0.0",
  RELEASE_SHA: "0".repeat(40),
  STRIPE_PUBLISHABLE_KEY_TEST: ["pk", "test", "fake"].join("_") + "1".repeat(20),
  AMADEUS_TEST_ACCOUNT_NAME: "Velexis test",
  AMADEUS_TEST_OFFICE_IDS: "EXAMPLE01\nEXAMPLE02\nEXAMPLE03",
  PKFARE_CONTACT_EMAIL: "bookings@example.net",
  PKFARE_CONTACT_PHONE: "+44 7700900000",
  FIRST_ADMIN_EMAIL: "admin@example.net",
  OPERATOR_NAME: "Test Owner",
  DEMO_COUNTRY: "GB",
  DEMO_CURRENCY: "GBP",
  DEMO_TIME_ZONE: "Europe/London",
  DEMO_NAME: "Velexis demo",
  ...SECRETS,
};
/** The same with other labels (S16: the hosts follow the labels). */
const SAMPLE_LABELS = { ...SAMPLE, PLATFORM_LABEL: "portal", STOREFRONT_LABEL: "shops" };
/** Only the required fields without a default (the others take their defaults or stay empty). */
const sampleMin = (G) =>
  Object.fromEntries(
    G.INPUTS.filter((input) => input.required !== "never" && input.defaultValue === undefined).map(
      (input) => [input.id, SAMPLE[input.id]],
    ),
  );

// ---- Reading the page -----------------------------------------------------------------------------------------------

const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);
const RAW_TEXT = new Set(["script", "style", "textarea", "title"]);
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name) => {
    if (name.startsWith("#x") || name.startsWith("#X"))
      return String.fromCodePoint(parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(Number(name.slice(1)));
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function attributesOf(source) {
  const attrs = Object.create(null);
  for (const m of source.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = m[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = decode(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

/**
 * The page as elements: { index, tag, attrs, start, openEnd, contentEnd, end, line, parent } in document order (a
 * small tokenizer for the Prettier-formatted HTML of the page: start and end tags, void elements, raw text of script,
 * style, textarea and title, comments skipped), and the structures the checks read: the scripts by id, the boxes
 * ({ el, where, gen, text, fills }), the fills, the source notes, the controls, the ticks, the links, the claims and
 * gaps, the sections, the ids and the labels.
 */
function parsePage(html) {
  const lineStarts = [0];
  for (let i = 0; i < html.length; i += 1) if (html[i] === "\n") lineStarts.push(i + 1);
  const lineAt = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const elements = [];
  const stack = [];
  const TOKEN =
    /<!--[\s\S]*?-->|<![^>]*>|<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  for (let m = TOKEN.exec(html); m; m = TOKEN.exec(html)) {
    if (m[1]) {
      const tag = m[1].toLowerCase();
      const at = stack.findLastIndex((i) => elements[i].tag === tag);
      if (at >= 0) {
        for (const i of stack.splice(at)) {
          elements[i].contentEnd = m.index;
          elements[i].end = TOKEN.lastIndex;
        }
      }
      continue;
    }
    if (!m[2]) continue;
    const tag = m[2].toLowerCase();
    const selfClosing = /\/\s*$/.test(m[3]);
    const el = {
      index: elements.length,
      tag,
      attrs: attributesOf(m[3].replace(/\/\s*$/, "")),
      start: m.index,
      openEnd: TOKEN.lastIndex,
      contentEnd: TOKEN.lastIndex,
      end: TOKEN.lastIndex,
      line: lineAt(m.index),
      parent: stack.at(-1) ?? -1,
    };
    elements.push(el);
    if (VOID.has(tag) || selfClosing) continue;
    if (RAW_TEXT.has(tag)) {
      const close = new RegExp(`</${tag}\\s*>`, "ig");
      close.lastIndex = TOKEN.lastIndex;
      const c = close.exec(html);
      el.contentEnd = c ? c.index : html.length;
      el.end = c ? close.lastIndex : html.length;
      TOKEN.lastIndex = el.end;
      continue;
    }
    stack.push(el.index);
  }
  for (const i of stack) {
    elements[i].contentEnd = html.length;
    elements[i].end = html.length;
  }

  const inner = (el) => html.slice(el.openEnd, el.contentEnd);
  const text = (el) =>
    RAW_TEXT.has(el.tag)
      ? inner(el)
      : decode(
          inner(el)
            .replace(/<!--[\s\S]*?-->/g, "")
            .replace(/<[^>]*>/g, ""),
        );
  const classes = (el) => (el.attrs.class ?? "").split(/\s+/).filter(Boolean);
  const descendants = (el) => elements.filter((e) => e.index > el.index && e.start < el.contentEnd);
  const ancestors = (el) => {
    const out = [];
    for (let p = el.parent; p >= 0; p = elements[p].parent) out.push(elements[p]);
    return out;
  };
  const byTag = (tag) => elements.filter((e) => e.tag === tag);
  const ids = new Map();
  for (const e of elements)
    if (e.attrs.id !== undefined) ids.set(e.attrs.id, [...(ids.get(e.attrs.id) ?? []), e]);
  const scriptById = new Map(byTag("script").map((e) => [e.attrs.id ?? "", e]));
  const boxes = byTag("pre")
    .filter((e) => classes(e).includes("cmd"))
    .map((el) => ({
      el,
      where: el.attrs["data-where"],
      gen: el.attrs["data-gen"],
      text: text(el),
      fills: descendants(el).filter((e) => e.attrs["data-fill"] !== undefined),
    }));
  const sections = new Map(
    byTag("section")
      .filter((e) => (e.attrs.id ?? "").startsWith("s-"))
      .map((e) => [e.attrs.id, e]),
  );
  // The text a reader sees outside scripts and styles: tags and comments removed, entities decoded.
  const blank = (s) => s.replace(/[^\n]/g, " ");
  const prose = decode(
    html
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, blank)
      .replace(/<!--[\s\S]*?-->/g, blank)
      .replace(/<[^>]*>/g, ""),
  );
  return {
    html,
    elements,
    lineAt,
    inner,
    text,
    classes,
    descendants,
    ancestors,
    byTag,
    ids,
    scriptById,
    boxes,
    sections,
    prose,
    fills: elements.filter((e) => e.attrs["data-fill"] !== undefined),
    controls: elements.filter((e) => ["input", "select", "textarea"].includes(e.tag)),
    checks: elements.filter((e) => e.attrs["data-check"] !== undefined),
    labelsFor: new Set(
      byTag("label")
        .map((e) => e.attrs.for)
        .filter(Boolean),
    ),
  };
}

const CONTEXTS = new WeakMap();
/** Runs #guide-logic in node:vm with an empty global object and returns its VelexisGcpGuide. */
function loadLogic(text) {
  const context = Object.create(null);
  vm.runInNewContext(text, context, { timeout: 2000 });
  const G = context.VelexisGcpGuide;
  if (G === null || typeof G !== "object") throw new Error("the logic set no globalThis.VelexisGcpGuide");
  CONTEXTS.set(G, context);
  return G;
}
/** The setter's text: #tpl-setenv's content without the line break that follows its start tag. */
function setterOf(page) {
  const el = page.scriptById.get("tpl-setenv");
  const text = el ? page.inner(el) : "";
  return text.startsWith("\n") ? text.slice(1) : text;
}
/** Objects of the vm realm compared as plain data. */
const plain = (value) => JSON.parse(JSON.stringify(value));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (list) => [...list].sort();

// ---- Small readers of the repository's files ---------------------------------------------------------------------

/** The text of a bash function of a script: `name() { …; }` on one line, or up to the first line that is `}`. */
function bashFunction(text, name) {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line.startsWith(`${name}() {`));
  if (at < 0) throw new Error(`no function ${name}() in the script`);
  const rest = lines[at].slice(`${name}() {`.length);
  if (rest.trim() !== "" && !rest.trim().startsWith("#")) return lines[at];
  const end = lines.findIndex((line, i) => i > at && line === "}");
  if (end < 0) throw new Error(`the function ${name}() has no closing line`);
  return lines.slice(at, end + 1).join("\n");
}

/** The text of `function name(…) { … }` of a script, by its braces; null when the script has no such function. */
function jsFunction(text, name) {
  const start = text.search(new RegExp(`\\bfunction ${name}\\(`));
  if (start < 0) return null;
  let depth = 0;
  for (let i = text.indexOf("{", start); i >= 0 && i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/** The body of the regular-expression literal that starts at text[start] ("/"), as RegExp.source gives it. */
function regexLiteralAt(text, start) {
  if (text[start] !== "/") return null;
  let inClass = false;
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i];
    if (c === "\\") i += 1;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) return text.slice(start + 1, i);
    else if (c === "\n") return null;
  }
  return null;
}
/** The literal of the first regular expression after `anchor` in text, or null. */
function regexLiteralAfter(text, anchor) {
  const at = text.indexOf(anchor);
  if (at < 0) return null;
  const slash = text.indexOf("/", at + anchor.length);
  return slash < 0 ? null : regexLiteralAt(text, slash);
}

/** EMAIL_ADDRESS and MAIL_FROM_PATTERN of a backend's config.ts, rebuilt from their source text in node:vm. */
function emailPatternsOf(text) {
  const address = /^const ADDRESS =\s*("(?:[^"\\]|\\.)*");/m.exec(text);
  const email = /^export const EMAIL_ADDRESS = (new RegExp\(`[^`]*`, "i"\));/m.exec(text);
  const mailFrom = /^export const MAIL_FROM_PATTERN = (new RegExp\(\s*`[^`]*`,\s*"i",?\s*\));/m.exec(text);
  if (!address || !email || !mailFrom) return null;
  return vm.runInNewContext(
    `const ADDRESS = ${address[1]}; ({ EMAIL_ADDRESS: ${email[1]}, MAIL_FROM_PATTERN: ${mailFrom[1]} })`,
    Object.create(null),
    { timeout: 2000 },
  );
}

/** The `^NAME=value` lines (column 0) of an env file's text. */
const assignments = (text) =>
  text
    .split("\n")
    .map((line) => /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line))
    .filter(Boolean)
    .map((m) => ({ name: m[1], value: m[2] }));

// ---- Pieces of the checks --------------------------------------------------------------------------------------------

const RAW_SAFE = /^[A-Za-z0-9@%+=:,./_-]*$/;
const RAW_PROBES = [..."'\"`$\\;&|<>(){}[]*?!~#^", " ", "\t", "\n"];
const probeName = (c) => ({ " ": "a space", "\t": "a tab", "\n": "a newline" })[c] ?? `"${c}"`;
/** S9: an input may be a raw fill when its pattern refuses its example with any shell character inserted. */
function rawProbe(input) {
  const ex = input.example;
  if (input.secret || input.kind === "textarea") return { ok: false, admits: "a secret or several lines" };
  if (typeof ex !== "string" || !input.pattern.test(ex))
    return { ok: false, admits: "(its example fails it)" };
  if (!RAW_SAFE.test(ex)) return { ok: false, admits: "the characters of its example" };
  for (const c of RAW_PROBES) {
    for (const at of [0, 1, Math.floor(ex.length / 2), ex.length]) {
      if (input.pattern.test(ex.slice(0, at) + c + ex.slice(at))) return { ok: false, admits: probeName(c) };
    }
  }
  return { ok: true };
}

/** S22: values that look real. A run of one repeated character after the prefix is an obvious placeholder. */
const REAL_LOOKING = [
  [/\b[sr]k_(?:test|live)_([A-Za-z0-9]{20,})/g, "Stripe secret key"],
  [/pk_(?:test|live)_([A-Za-z0-9]{20,})/g, "Stripe publishable key"],
  [/whsec_([A-Za-z0-9+/=]{20,})/g, "webhook signing secret"],
  [/age1([02-9ac-hj-np-z]{58})/g, "age public key"],
  [/AGE-SECRET-KEY-1[0-9A-Z]/g, "age private key"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY/g, "private key block"],
  [
    /(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) AAAA([0-9A-Za-z+/]{16,})/g,
    "SSH public key",
  ],
  [/SHA256:([A-Za-z0-9+/]{43})/g, "key fingerprint"],
  [
    /(?<![0-9a-fA-F])([0-9a-fA-F]{40,})(?![0-9a-fA-F])/g,
    "hex value of 40 or more digits (a commit, a key, a hash)",
  ],
  [/gh[pousr]_([A-Za-z0-9]{20,})/g, "GitHub token"],
  [/github_pat_/g, "GitHub token"],
  [/AKIA([0-9A-Z]{16})/g, "AWS access key id"],
  [/\bK00([0-9A-Za-z+/]{20,})/g, "Backblaze application key"],
  [/(?<![0-9A-Za-z])(00[0-9a-f]{23})(?![0-9A-Za-z])/g, "Backblaze application key ID"],
  [/(?<![0-9A-Za-z-])([0-9a-f]{12})(?![0-9A-Za-z-])/g, "12-hex value (a Backblaze account or master key ID)"],
  [/AIza([0-9A-Za-z_-]{35})/g, "Google API key"],
  [/SG\.([A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})/g, "SendGrid API key"],
  [/otpauth:\/\//g, "TOTP enrolment URI"],
  [/secret key is:\s*([A-Z2-7]{16,})/gi, "TOTP secret"],
];
function realLooking(text) {
  const hits = [];
  for (const [re, what] of REAL_LOOKING) {
    for (const m of text.matchAll(re)) {
      if (m[1] !== undefined && /^(.)\1*$/.test(m[1])) continue;
      hits.push({ at: m.index, what, shown: `${m[0].slice(0, 12)}…` });
    }
  }
  return hits;
}
// A dotted name that ends in a top-level domain an owner's domain or a vendor's could have. Top-level domains that are
// also file extensions of the page (sh, md, py, id as in input.id) are left out: provision-vm.sh is no domain.
const DOMAIN_LIKE =
  /(?<![\w.@-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|dev|app|co|uk|de|eu|info|biz|ai|cloud|example|test|invalid|localhost|internal|travel|tours|agency|holiday|holidays|flights|aero|online|site|store|shop|tech|xyz|me|us|ca|au|nz|in|fr|nl|es|it|ch|at|be|dk|fi|se|ie|pt|gr|tr|ae|sg|hk|jp|cn|kr|br|mx|ru|ua|za|tv|cc)(?![\w-])/gi;
const isReserved = (host) =>
  /(?:^|\.)example\.(?:com|net|org)$/.test(host) || /\.(?:example|test|invalid|localhost)$/.test(host);
const isVendor = (host) => VENDOR_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
const EMAIL_LITERAL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
const IPV4_LITERAL = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/\d{1,2})?(?!\d)(?!\.\d)/g;
function ipv4Allowed(ip) {
  const [a, b, c] = ip.split(/[./]/).map(Number);
  return (
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    ["127.0.0.1", "169.254.169.254", "0.0.0.0/0", "1.1.1.1", "8.8.8.8"].includes(ip)
  );
}

/** The lines of a shell box that are commands: continuations joined, heredoc bodies left out. */
function commandLines(text) {
  const out = [];
  let delimiter = null;
  for (const line of text.replace(/\\\n/g, " ").split("\n")) {
    if (delimiter !== null) {
      if (line === delimiter) delimiter = null;
      continue;
    }
    out.push(line);
    const heredoc = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (heredoc) delimiter = heredoc[2];
  }
  return out;
}
/** The program names of a shell line (after sudo and its options, env, assignments and the like). */
function commandsOf(line) {
  const out = [];
  const code = line.replace(/(^|\s)#.*$/, "$1");
  for (const part of code.split(/\|\||&&|[|;&`(){}]|\$\(/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < words.length) {
      const w = words[i];
      if (
        ["sudo", "env", "time", "exec", "nohup", "then", "do", "else", "if", "while", "until", "!"].includes(
          w,
        )
      ) {
        i += 1;
      } else if (/^-/.test(w) && i > 0) {
        i += words[i - 1] === "sudo" && /^-[ug]$/.test(w) ? 2 : 1;
      } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
        i += 1;
      } else if (w === "timeout") {
        i += 2;
      } else break;
    }
    if (i < words.length) out.push(words[i].replace(/^["']|["']$/g, ""));
  }
  return out;
}
/** Whether a command line runs provision-vm.sh (not only names it, as grep, less or sed would). */
const runsProvision = (line) =>
  !/^\s*#/.test(line) &&
  (/\bbash\s+\S*provision-vm\.sh\b/.test(line) ||
    /(?:^|[;&|]\s*|\bsudo\s+(?:-\S+\s+)*)(?:[A-Z_][A-Z0-9_]*=\S*\s+)*\S*provision-vm\.sh\b/.test(
      line.trim(),
    ));
/**
 * The read builtins of a shell line, in order: { index, flags, opts, vars, end, drain, leading }. A read is found
 * where the shell would run it: at the line's start, after ; & | ( { ! or a backtick, or after do, then, else, elif,
 * while, until or if; also after NAME=value assignments (IFS=' ', TMOUT=0), command, builtin, exec, env, time [-p],
 * nohup and !, and spelled \read. flags holds the option letters without an argument in any spelling (-rs, -sr,
 * -r -s), opts the options with one (-p, -t, -n, …; a flag word is split at its first letter that takes an argument,
 * so -rsp'…' gives r, s and p, and -t1 gives t) and vars the names read into. A drain takes in the rest of a paste
 * after another read of its line: a timed read -rs -t N -n N VAR in a loop that goes on while a timeout still brought
 * part of a line, either `while <it> || [ -n "$VAR" ]; do` or `<it> || [ -n "$VAR" ] || break; done` inside a
 * `while :; do`. A leading drain has that shape too, but is the first read of a line with more reads: it takes in
 * what was typed while the box still ran, before the line's prompt.
 */
function readsOf(line) {
  const out = [];
  const value = String.raw`(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s;&|()<>'"\x60])*`;
  const at = new RegExp(
    String.raw`(?:^|[;&|({!\x60]|\b(?:do|then|else|elif|while|until|if)\b)\s*` +
      String.raw`(?:(?:[A-Za-z_][A-Za-z0-9_]*=${value}|command|builtin|exec|env|time(?:\s+-p)?|nohup|!)\s+)*` +
      String.raw`\\?read\b(?![-.=/])`,
    "g",
  );
  for (const m of line.matchAll(at)) {
    const index = m.index + m[0].length - "read".length;
    const word = /\s+((?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s;&|()<>'"\x60])+)/y;
    word.lastIndex = index + "read".length;
    const tokens = [];
    for (let t = word.exec(line); t; t = word.exec(line)) tokens.push({ text: t[1], end: word.lastIndex });
    const flags = new Set();
    const opts = {};
    const vars = [];
    let end = index + "read".length;
    let i = 0;
    while (i < tokens.length && /^-[A-Za-z]/.test(tokens[i].text)) {
      const w = tokens[i].text;
      end = tokens[i].end;
      i += 1;
      for (let j = 1; j < w.length; j += 1) {
        if (!"adinNptu".includes(w[j])) {
          flags.add(w[j]);
          continue;
        }
        if (j + 1 < w.length) opts[w[j]] = w.slice(j + 1);
        else if (i < tokens.length) {
          opts[w[j]] = tokens[i].text;
          end = tokens[i].end;
          i += 1;
        }
        break;
      }
    }
    if (i < tokens.length && tokens[i].text === "--") {
      end = tokens[i].end;
      i += 1;
    }
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokens[i].text)) {
      vars.push(tokens[i].text);
      end = tokens[i].end;
      i += 1;
    }
    out.push({ index, flags, opts, vars, end });
  }
  for (const [i, r] of out.entries()) {
    const guard = ` || [ -n "$${r.vars[0]}" ]`;
    const before = line.slice(0, r.index);
    const after = line.slice(r.end);
    const shaped =
      r.vars.length === 1 &&
      same(sorted(r.flags), ["r", "s"]) &&
      same(sorted(Object.keys(r.opts)), ["n", "t"]) &&
      /^[1-9][0-9]*$/.test(r.opts.t) &&
      /^[1-9][0-9]*$/.test(r.opts.n) &&
      ((/\bwhile $/.test(before) && after.startsWith(`${guard}; do `)) ||
        (/\bwhile :; do\b/.test(before) && after.startsWith(`${guard} || break; done;`)));
    r.drain = i > 0 && shaped;
    r.leading = i === 0 && out.length > 1 && shaped;
  }
  return out;
}
/**
 * The places of the word read in a shell line outside its quotes and its comment: S26 asks that readsOf finds a read
 * at each of them, so a read spelled in a way it does not know (eval read, sudo read, …) is no hole in its rules.
 */
function readWords(line) {
  const code = line
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => q[0] + " ".repeat(q.length - 2) + q.at(-1))
    .replace(/(^|\s)#.*$/, (c, before) => before + " ".repeat(c.length - before.length));
  return [...code.matchAll(/(?<![\w.$/=:@+%-])read(?![\w.=/@-])/g)].map((m) => m.index);
}
/**
 * The last line of a box that clears the screen (S26, R4c): with the echo off over its whole intake (bash turns the
 * echo on again between two reads, and a long paste would show), it takes in what was typed while the box still ran
 * (an early Enter does not count), waits for Enter (the shell takes it from the keyboard, also in a bracketed paste),
 * takes in whatever else comes, turns the echo on, clears the screen, and says when something was pasted: none of
 * that ran.
 */
const CLEAR_LINE =
  /^stty -echo; X=; while read -rs -t 1 -n 4096 L \|\| \[ -n "\$L" \]; do X=\$X\$L; done; read -rs -p '[^']+' L; X=\$X\$L; while read -rs -t 1 -n 4096 L \|\| \[ -n "\$L" \]; do X=\$X\$L; done; stty echo; clear; \[ -z "\$X" \] \|\| echo '[^']+'; unset L X$/;
/** The ranges [start, end) of the heredoc bodies of a box's text. */
function heredocBodies(text) {
  const ranges = [];
  let offset = 0;
  let open = null;
  for (const line of text.split("\n")) {
    const next = offset + line.length + 1;
    if (open !== null) {
      if (line === open.delimiter) {
        ranges.push([open.start, offset]);
        open = null;
      }
    } else {
      const heredoc = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
      if (heredoc) open = { delimiter: heredoc[2], start: next };
    }
    offset = next;
  }
  return ranges;
}
/** The places of a box (S9): Cloud Shell, the VM, the serial console. */
const BOX_PLACES = ["cs", "vm", "serial"];
/** The folder of the code section's clone: ~/velexis-<tag>/ in a box of the file, the sample's tag in a generated box. */
const CLONE_PREFIXES = ["~/velexis-<tag>/", `~/velexis-${SAMPLE.RELEASE_TAG}/`];
/**
 * The repository paths a box names: /tmp/deploy/…, /srv/velexis/current/deploy/…, deploy/… of the clone, also by the
 * clone's folder (~/velexis-<tag>/deploy/…).
 */
function boxPaths(text) {
  const out = [];
  for (const m of text.matchAll(/deploy\/[A-Za-z0-9._@/-]*/g)) {
    const before = text.slice(0, m.index);
    const prefix = /(\S*)$/.exec(before)[1].replace(/^["'=(]+/, "");
    if (!["", "./", "/tmp/", "/srv/velexis/current/", ...CLONE_PREFIXES].includes(prefix)) continue;
    out.push({ named: prefix + m[0], path: m[0].replace(/[.,:;]+$/, "").replace(/\/+$/, "") });
  }
  return out;
}

/** Reads the files under root (each once); `record` (a Set) learns every path read, tested or listed. */
function reader(root, record) {
  const note = (path) => record?.add(path);
  const texts = new Map();
  return {
    read: (path) => {
      note(path);
      if (!texts.has(path)) texts.set(path, readFileSync(join(root, path), "utf8"));
      return texts.get(path);
    },
    exists: (path) => (note(path), existsSync(join(root, path))),
    isFile: (path) => {
      note(path);
      try {
        return statSync(join(root, path)).isFile();
      } catch {
        return false;
      }
    },
    list: (dir) => (note(`${dir}/`), readdirSync(join(root, dir))),
  };
}

/**
 * The source notes of a page, { el, src, path, first, last, has }, one per element with data-src or the class src:
 * data-src is path:line or path:first-last, data-has the piece of the cited lines. path is null when data-src has
 * neither form, a "..", a line 0 or a range that ends before it starts.
 */
function sourceNotes(page) {
  return page.elements
    .filter((e) => e.attrs["data-src"] !== undefined || page.classes(e).includes("src"))
    .map((el) => {
      const src = el.attrs["data-src"] ?? "";
      const m = /^([A-Za-z0-9._@/-]+):([0-9]+)(?:-([0-9]+))?$/.exec(src);
      const [first, last] = m ? [Number(m[2]), Number(m[3] ?? m[2])] : [0, 0];
      const ok = m !== null && !m[1].split("/").includes("..") && first >= 1 && last >= first;
      return { el, src, path: ok ? m[1] : null, first, last, has: el.attrs["data-has"] };
    });
}
/** The lines of a file's text (no empty last line after its final line break). */
function fileLines(body) {
  const lines = body.split("\n");
  if (body.endsWith("\n")) lines.pop();
  return lines;
}
/** Whether the piece stands within the note's cited lines, every one of them a line of the file. */
const onItsLines = (lines, { first, last, has }) =>
  last <= lines.length &&
  lines
    .slice(first - 1, last)
    .join("\n")
    .includes(has);
/** The numbers of the lines that hold the piece. */
const linesHolding = (lines, has) => lines.flatMap((line, i) => (line.includes(has) ? [i + 1] : []));

// ---- The static checks -----------------------------------------------------------------------------------------------

/**
 * The problems of the page under root, [{ item, message }], one per problem of the items S1 to S27 (§11.2); S1's git
 * part runs in ROOT only. A check that cannot run reports that as its problem; [] means the page is right.
 */
function pageProblems(root, { record } = {}) {
  const problems = [];
  const check = (item, fn) => {
    try {
      fn((message) => problems.push({ item, message }));
    } catch (error) {
      problems.push({ item, message: `the check stopped: ${error.message}` });
    }
  };
  const repo = reader(root, record);
  const html = repo.read(PAGE);
  const page = parsePage(html);
  const demo = parsePage(repo.read(DEMO));
  const SETTER = setterOf(page);
  const logicEl = page.scriptById.get("guide-logic");
  const logicText = logicEl ? page.inner(logicEl) : "";
  let G = null;
  let loadError = null;
  try {
    G = loadLogic(logicText);
  } catch (error) {
    loadError = error;
  }
  const at = (el) => `line ${el.line}`;
  const lineOfOffset = (offset) => `line ${page.lineAt(offset)}`;
  // The boxes that write a file, as the UI renders them with every field filled (both modes).
  let generated = [];
  let boxesError = null;
  if (G) {
    try {
      generated = MODES.flatMap((mode) =>
        G.fileBoxes(SAMPLE, mode, SETTER).map((box) => ({
          ...box,
          mode,
          text: G.textOf(box.segments, { reveal: true }),
          place: box.where,
          where: `the generated box ${box.id}`,
        })),
      );
    } catch (error) {
      boxesError = error;
    }
  }
  const staticBoxes = page.boxes.map((box) => ({ ...box, place: box.where, where: `line ${box.el.line}` }));
  const allBoxes = [...staticBoxes, ...generated];

  check("S1", (problem) => {
    // The folder holds exactly this page and X-078's minimal toy-VM guide (tools/ci/gcp-minimal.test.mjs tests it).
    const pages = ["gcp-minimal.html", "index.html"];
    if (root === ROOT) {
      const tracked = execFileSync("git", ["ls-files", "-z", "--", "deploy/gcp-deployment"], {
        cwd: root,
        env: GIT_ENV,
        encoding: "utf8",
        timeout: CHILD_TIMEOUT,
      })
        .split("\0")
        .filter(Boolean);
      const want = pages.map((name) => `deploy/gcp-deployment/${name}`);
      if (!same(tracked, want)) {
        problem(
          `git ls-files deploy/gcp-deployment gives ${JSON.stringify(tracked)}, not exactly ${JSON.stringify(want)}`,
        );
      }
    }
    const files = sorted(repo.list("deploy/gcp-deployment"));
    if (!same(files, pages)) {
      problem(`deploy/gcp-deployment holds ${JSON.stringify(files)}, not exactly ${JSON.stringify(pages)}`);
    }
  });

  check("S2", (problem) => {
    const metas = page.byTag("meta");
    const named = (name) => metas.filter((e) => (e.attrs.name ?? "").toLowerCase() === name);
    if (!metas.some((e) => (e.attrs.charset ?? "").toLowerCase() === "utf-8"))
      problem('no <meta charset="utf-8">');
    if (!named("viewport").some((e) => /width=device-width/.test(e.attrs.content ?? ""))) {
      problem("no viewport meta with width=device-width");
    }
    if (!named("color-scheme").some((e) => e.attrs.content === "light dark")) {
      problem('no color-scheme meta "light dark"');
    }
    const csp = (p) =>
      p
        .byTag("meta")
        .filter((e) => (e.attrs["http-equiv"] ?? "").toLowerCase() === "content-security-policy");
    const [mine, theirs] = [csp(page), csp(demo)];
    if (mine.length !== 1) problem(`${mine.length} Content-Security-Policy metas, not one`);
    else if (theirs.length !== 1)
      problem(`${DEMO} has ${theirs.length} Content-Security-Policy metas, not one`);
    else {
      if (mine[0].attrs.content !== theirs[0].attrs.content) {
        problem(
          `${at(mine[0])}: the Content-Security-Policy is "${mine[0].attrs.content}", not the demo page's "${theirs[0].attrs.content}"`,
        );
      }
      const first = page.elements.find((e) => ["style", "script", "link"].includes(e.tag));
      if (first && first.start < mine[0].start) {
        problem(`${at(first)}: a <${first.tag}> comes before the Content-Security-Policy meta`);
      }
    }
    if (!named("referrer").some((e) => e.attrs.content === "no-referrer"))
      problem('no referrer meta "no-referrer"');
  });

  check("S3", (problem) => {
    const LOADERS = [
      "link",
      "base",
      "iframe",
      "frame",
      "object",
      "embed",
      "video",
      "audio",
      "source",
      "track",
      "portal",
    ];
    for (const e of page.elements) {
      if (LOADERS.includes(e.tag)) problem(`${at(e)}: a <${e.tag}> element (it loads from elsewhere)`);
      if (e.attrs.src !== undefined && !e.attrs.src.startsWith("data:")) {
        problem(`${at(e)}: src="${e.attrs.src}" (only data: may be a source)`);
      }
      for (const name of ["srcset", "formaction"])
        if (e.attrs[name] !== undefined) problem(`${at(e)}: a ${name}=`);
      if (e.tag === "form" && e.attrs.action !== undefined) problem(`${at(e)}: a <form action=…>`);
      if (e.tag === "meta" && (e.attrs["http-equiv"] ?? "").toLowerCase() === "refresh") {
        problem(`${at(e)}: a <meta http-equiv="refresh">`);
      }
      const css = e.tag === "style" ? page.inner(e) : (e.attrs.style ?? "");
      for (const m of css.matchAll(/url\(\s*(?!["']?data:)/gi)) {
        problem(`${lineOfOffset(e.start + (e.tag === "style" ? m.index : 0))}: a CSS url( that is not data:`);
      }
    }
    for (const [re, what] of [
      [/@import\b/g, "@import"],
      [/\bfetch\(/g, "fetch("],
      [/XMLHttpRequest/g, "XMLHttpRequest"],
      [/WebSocket/g, "WebSocket"],
      [/EventSource/g, "EventSource"],
      [/sendBeacon/g, "sendBeacon"],
      [/\bimport\(/g, "import("],
      [/importScripts/g, "importScripts"],
      [/Worker\(/g, "Worker("],
      [/serviceWorker/g, "serviceWorker"],
      [/RTCPeerConnection/g, "RTCPeerConnection"],
      [/window\.open\(/g, "window.open("],
      [/\bnew (?:Image|Audio)\b/g, "a new Image or Audio element"],
      [/\.src\s*=(?!=)/g, "a .src assignment"],
    ]) {
      for (const m of html.matchAll(re))
        problem(`${lineOfOffset(m.index)}: ${what} (the page loads nothing)`);
    }
  });

  check("S4", (problem) => {
    for (const [re, what] of [
      [/localStorage/g, "localStorage"],
      [/sessionStorage/g, "sessionStorage"],
      [/indexedDB/g, "indexedDB"],
      [/document\.cookie/g, "document.cookie"],
      [/\bcaches\./g, "caches."],
      [/navigator\.storage/g, "navigator.storage"],
      [/pushState/g, "pushState"],
      [/replaceState/g, "replaceState"],
      [/window\.name/g, "window.name"],
    ]) {
      for (const m of html.matchAll(re))
        problem(`${lineOfOffset(m.index)}: ${what} (the page stores nothing)`);
    }
    // The whole file (scripts and attributes alike). A word or a hyphen before it is another name: S14.2's box has
    // gcloud's --storage-location=.
    const assignment =
      /(?<![\w-])location(?:\.(?:href|hash|search|pathname|host|hostname|protocol|port))?\s*=(?!=)|(?<![\w-])location\.(?:assign|replace|reload)\(/g;
    for (const m of html.matchAll(assignment))
      problem(`${lineOfOffset(m.index)}: an assignment to location: ${m[0]} (the page stores nothing)`);
  });

  check("S5", (problem) => {
    for (const [re, what] of [
      [/innerHTML/g, "innerHTML"],
      [/outerHTML/g, "outerHTML"],
      [/insertAdjacentHTML/g, "insertAdjacentHTML"],
      [/createContextualFragment/g, "createContextualFragment"],
      [/setHTMLUnsafe/g, "setHTMLUnsafe"],
      [/parseHTMLUnsafe/g, "parseHTMLUnsafe"],
      [/DOMParser/g, "DOMParser"],
      [/\bsrcdoc\b/gi, "srcdoc"],
      [/document\.write/g, "document.write"],
      [/\beval\(/g, "eval("],
      [/new Function/g, "new Function"],
      [/\bFunction\(/g, "Function("],
      [/\bset(?:Timeout|Interval)\(\s*["'`]/g, "a string timer"],
      [/javascript:/gi, "javascript:"],
      [/\son[a-z]+=/gi, "an inline on…= handler"],
    ]) {
      for (const m of html.matchAll(re)) problem(`${lineOfOffset(m.index)}: ${what}`);
    }
    for (const e of page.elements) {
      for (const name of Object.keys(e.attrs))
        if (/^on/.test(name)) problem(`${at(e)}: an attribute ${name}=`);
    }
  });

  check("S6", (problem) => {
    for (const e of page.elements) {
      const href = e.attrs.href;
      if (href === undefined) continue;
      if (href.startsWith("#")) {
        if (!page.ids.has(href.slice(1))) problem(`${at(e)}: href="${href}" names no id of the page`);
      } else if (href.startsWith("https://")) {
        const host = /^https:\/\/([^/?#:]+)/.exec(href)?.[1] ?? "";
        if (!LINK_HOSTS.includes(host)) problem(`${at(e)}: a link to ${host}, which is not a host of §3.11`);
        const rel = (e.attrs.rel ?? "").split(/\s+/);
        if (e.attrs.target !== "_blank" || !rel.includes("noopener") || !rel.includes("noreferrer")) {
          problem(`${at(e)}: the link to ${host} needs target="_blank" rel="noopener noreferrer"`);
        }
      } else problem(`${at(e)}: href="${href}" is neither #<id> nor https://`);
    }
  });

  check("S7", (problem) => {
    const SCRIPT_IDS = ["tpl-setenv", "guide-logic", "guide-ui"];
    for (const id of SCRIPT_IDS) {
      const list = page.ids.get(id) ?? [];
      if (list.length !== 1 || list[0].tag !== "script")
        problem(`${list.length} elements id="${id}", not one <script>`);
    }
    for (const s of page.byTag("script")) {
      if (!SCRIPT_IDS.includes(s.attrs.id))
        problem(`${at(s)}: a <script> that is none of #${SCRIPT_IDS.join(", #")}`);
    }
    const tpl = page.scriptById.get("tpl-setenv");
    if (tpl && tpl.attrs.type !== "text/plain") problem('#tpl-setenv is not type="text/plain"');
    if (loadError) problem(`#guide-logic does not load in node:vm: ${loadError.message}`);
    for (const m of logicText.matchAll(/\b(document|window|navigator|location)\b/g)) {
      problem(`${lineOfOffset(logicEl.openEnd + m.index)}: #guide-logic names ${m[1]}`);
    }
    const raw = tpl ? page.inner(tpl) : "";
    if (!raw.startsWith("\n#!"))
      problem("#tpl-setenv does not start with a line break and the setter's #! line");
    for (const [re, what] of [
      [/<\/script/i, "</script"],
      [/<!--/, "<!--"],
      [/<script/i, "<script"],
      [/\t/, "a tab"],
      [/\r/, "a carriage return"],
    ]) {
      if (re.test(SETTER)) problem(`#tpl-setenv holds ${what}`);
    }
    const lines = SETTER.split("\n");
    for (const d of DELIMITERS)
      if (lines.includes(d)) problem(`#tpl-setenv has a line equal to the delimiter ${d}`);
    // §7.2 rule 8, beyond the stand-ins on PATH (R3): outside its comments the setter names no program by a path, runs
    // none through a program or built-in that starts another one, and none named by a variable.
    const START = String.raw`(?:^|[;&|(){}!]\s*|\b(?:then|do|else|elif|if|while|until)\s+|\$\(\s*)`;
    const RUNNER = new RegExp(
      `${START}(command|env|exec|xargs|eval|source|builtin|nohup|time|timeout|sudo|sh|bash|\\.)(?=\\s|$)`,
      "g",
    );
    for (const [n, line] of lines.entries()) {
      if (/^\s*#/.test(line)) continue;
      const code = line.replace(/'[^'\n]*'/g, "''").replace(/(^|\s)#.*$/, "$1");
      for (const m of code.matchAll(/(?<![\w$.~}-])\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.<>-]*)*/g)) {
        if (!m[0].startsWith("/etc/velexis/"))
          problem(
            `#tpl-setenv line ${n + 1}: names the path ${m[0]} (a program by its path escapes R3's stand-ins)`,
          );
      }
      for (const m of code.matchAll(RUNNER))
        problem(`#tpl-setenv line ${n + 1}: ${m[1]} at a command position (it would start another program)`);
      if (/(?:^\s*|[;&|]\s*|\b(?:then|do|else|elif)\s+|\$\(\s*)["']?\$(?!\()/.test(code))
        problem(`#tpl-setenv line ${n + 1}: a command named by a variable`);
    }
    if (!SETTER.endsWith("\n") || SETTER.endsWith("\n\n"))
      problem("#tpl-setenv does not end with exactly one line break");
  });
  if (!G) return problems;

  const INPUTS = new Map(G.INPUTS.map((input) => [input.id, input]));
  const DERIVED = new Set(G.DERIVED_KEYS);
  const SECRET_KEYS = new Set([...G.INPUTS.filter((i) => i.secret).map((i) => i.id), ...G.SECRET_DERIVED]);

  check("S8", (problem) => {
    const byId = new Map();
    const typeOf = (c) => (c.tag === "input" ? (c.attrs.type ?? "text").toLowerCase() : c.tag);
    for (const c of page.controls) {
      const id = c.attrs.id ?? "";
      if (id.startsWith("in-")) {
        byId.set(id, [...(byId.get(id) ?? []), c]);
        continue;
      }
      const type = typeOf(c);
      const allowed =
        (type === "radio" && c.attrs.name === "mode" && MODES.includes(c.attrs.value)) ||
        (type === "checkbox" && c.attrs["data-check"] !== undefined) ||
        (type === "file" && id === "file-import");
      if (!allowed) {
        problem(
          `${at(c)}: a <${c.tag} type="${type}"> that is no input, mode radio, tick or the import file input`,
        );
      }
    }
    const KIND = {
      text: "text",
      password: "password",
      number: "number",
      checkbox: "checkbox",
      select: "select",
      textarea: "textarea",
    };
    for (const input of G.INPUTS) {
      const id = `in-${input.id}`;
      const list = byId.get(id) ?? [];
      byId.delete(id);
      if (list.length !== 1) {
        problem(`${list.length} controls ${id}, not one (${input.kind}${input.secret ? ", secret" : ""})`);
        continue;
      }
      const c = list[0];
      const type = typeOf(c);
      if (type !== KIND[input.kind])
        problem(`${at(c)}: ${id} is a ${type} control, its input a ${input.kind}`);
      if ((type === "password") !== input.secret) {
        problem(
          type === "password"
            ? `${at(c)}: ${id} is a password control, but the input is not secret`
            : `${at(c)}: ${id} is no password control, but the input is secret`,
        );
      }
      if (!page.labelsFor.has(id)) problem(`no <label for="${id}">`);
      const described = (c.attrs["aria-describedby"] ?? "").split(/\s+/).filter(Boolean);
      if (described.length === 0) problem(`${at(c)}: ${id} has no aria-describedby`);
      for (const ref of described)
        if (!page.ids.has(ref)) problem(`${at(c)}: ${id}'s aria-describedby names ${ref}, no id`);
      if (c.attrs.autocomplete !== "off") problem(`${at(c)}: ${id} lacks autocomplete="off"`);
      if (c.attrs.spellcheck !== "false") problem(`${at(c)}: ${id} lacks spellcheck="false"`);
      const toggles = page.byTag("button").filter((b) => b.attrs["data-toggle-for"] === id);
      if (input.secret) {
        if (toggles.length !== 1) problem(`${toggles.length} show toggles for the secret ${id}, not one`);
        else if (
          toggles[0].attrs["aria-controls"] !== id ||
          !["true", "false"].includes(toggles[0].attrs["aria-pressed"])
        ) {
          problem(`${at(toggles[0])}: the show toggle of ${id} needs aria-controls="${id}" and aria-pressed`);
        }
      } else if (toggles.length > 0) problem(`${at(toggles[0])}: ${id} is not secret but has a show toggle`);
    }
    for (const [id, list] of byId)
      for (const c of list) problem(`${at(c)}: the control ${id} names no input`);
    for (const f of page.byTag("form")) {
      if (f.attrs.novalidate === undefined || f.attrs.autocomplete !== "off") {
        problem(`${at(f)}: a <form> without novalidate and autocomplete="off"`);
      }
    }
  });

  check("S9", (problem) => {
    for (const input of G.INPUTS) {
      if (input.secret) continue;
      const probe = rawProbe(input).ok;
      if (probe !== input.raw)
        problem(`INPUTS ${input.id}: the logic's raw is ${input.raw}, the test's probe says ${probe}`);
    }
    for (const key of ["HOSTS", "MAIL_FROM_PLATFORM", "MAIL_FROM_OTA", "SMTP_URL", "DNS_RECORDS"]) {
      if (G.RAW_DERIVED.includes(key)) problem(`RAW_DERIVED holds ${key}, whose value is no shell word`);
    }
    for (const sample of [SAMPLE, SAMPLE_LABELS]) {
      for (const mode of MODES) {
        const d = G.derive(sample, mode);
        for (const key of G.RAW_DERIVED) {
          if (key === "DEMO_NAME_ARG") continue; // " --name '<name>'": quoted by the logic already
          const words = (Array.isArray(d[key]) ? d[key] : String(d[key]).split(" ")).filter(Boolean);
          if (!words.every((w) => RAW_SAFE.test(w)))
            problem(`the raw derived ${key} holds a shell character`);
        }
      }
    }
    for (const fill of page.fills) {
      const key = fill.attrs["data-fill"];
      const q = fill.attrs["data-q"];
      if (!INPUTS.has(key) && !DERIVED.has(key))
        problem(`${at(fill)}: data-fill="${key}" names no input and no derived key`);
      if (!["raw", "sh"].includes(q))
        problem(`${at(fill)}: data-fill="${key}" has data-q="${q ?? ""}", not raw or sh`);
      else if (q === "raw" && INPUTS.has(key)) {
        const probe = rawProbe(INPUTS.get(key));
        if (!probe.ok)
          problem(`${at(fill)}: a raw fill of ${key}, a field that admits ${probe.admits} (use data-q="sh")`);
      } else if (q === "raw" && DERIVED.has(key) && !G.RAW_DERIVED.includes(key)) {
        problem(`${at(fill)}: a raw fill of the derived ${key}, which is no shell word (use data-q="sh")`);
      }
    }
    // Every box runs in a shell: Cloud Shell, the VM or the serial console. Copy gives a box its empty first line by
    // its place (S26), so a box marked web would copy without it; a web value has a Copy button of its own, and the
    // page has no web box.
    for (const box of page.boxes) {
      if (!BOX_PLACES.includes(box.where)) {
        problem(`${at(box.el)}: a box with data-where="${box.where ?? ""}", not cs, vm or serial`);
      }
      if (page.inner(box.el).includes("\t")) problem(`${at(box.el)}: a box holds a tab`);
    }
    for (const box of generated) {
      if (!BOX_PLACES.includes(box.place))
        problem(`${box.where} (${box.mode}): its place is "${box.place ?? ""}", not cs, vm or serial`);
    }
  });

  check("S10", (problem) => {
    const logic = G.SECTIONS.map((s) => ({ id: s.id, title: s.title, modes: s.modes, ticks: [...s.ticks] }));
    for (const [i, spec] of SECTIONS.entries()) {
      if (!same(logic[i], spec))
        problem(`SECTIONS[${i}] is ${JSON.stringify(logic[i])}, §10 has ${JSON.stringify(spec)}`);
    }
    if (logic.length !== SECTIONS.length)
      problem(`SECTIONS has ${logic.length} sections, §10 has ${SECTIONS.length}`);
    const ticks = SECTIONS.flatMap((s) => s.ticks);
    if (!same([...G.PROGRESS_IDS], ticks)) problem("PROGRESS_IDS are not the ticks of §10 in their order");
    if (!same(plain(G.TICK_MODES), TICK_MODES))
      problem(`TICK_MODES are ${JSON.stringify(G.TICK_MODES)}, not §10's`);
    for (const id of G.PROGRESS_IDS)
      if (!/^[a-z]+(\.[a-z0-9-]+)+$/.test(id)) problem(`the tick id ${id} is malformed`);
    if (new Set(G.PROGRESS_IDS).size !== G.PROGRESS_IDS.length) problem("PROGRESS_IDS holds an id twice");

    const order = [...page.sections.keys()];
    for (const id of order)
      if (!SECTIONS.some((s) => s.id === id)) problem(`the section ${id} is not one of §10`);
    const known = order.filter((id) => SECTIONS.some((s) => s.id === id));
    const expectedOrder = SECTIONS.map((s) => s.id).filter((id) => known.includes(id));
    if (!same(known, expectedOrder)) problem(`the sections are in the order ${known.join(" ")}, not §10's`);
    const seen = new Map();
    for (const c of page.checks) {
      const id = c.attrs["data-check"];
      if (seen.has(id)) problem(`${at(c)}: the tick ${id} appears twice`);
      seen.set(id, c);
      if (!ticks.includes(id)) problem(`${at(c)}: data-check="${id}" is no tick of §10`);
      const inSection = page.ancestors(c).find((a) => a.tag === "section" && page.sections.has(a.attrs.id));
      const fieldset = page
        .ancestors(c)
        .find((a) => a.tag === "fieldset" && page.classes(a).includes("progress"));
      if (!inSection || !fieldset)
        problem(`${at(c)}: the tick ${id} is not in a section's progress fieldset`);
      const mode = TICK_MODES[id];
      if (mode && !page.ancestors(c).some((a) => page.classes(a).includes(`only-${mode}`))) {
        problem(`${at(c)}: the ${mode} tick ${id} is not inside an element of class only-${mode}`);
      }
    }
    for (const spec of SECTIONS) {
      const el = page.sections.get(spec.id);
      if (!el) {
        problem(`the section ${spec.id} ("${spec.title}") is not on the page`);
        continue;
      }
      if (el.attrs["data-modes"] !== spec.modes)
        problem(`${at(el)}: ${spec.id} has data-modes="${el.attrs["data-modes"] ?? ""}", not ${spec.modes}`);
      const inside = page.descendants(el);
      const h2 = inside.find((e) => e.tag === "h2");
      const title = h2 ? page.text(h2).replace(/\s+/g, " ").trim() : null;
      if (title !== spec.title)
        problem(`${at(el)}: ${spec.id}'s h2 is ${JSON.stringify(title)}, not "${spec.title}"`);
      const progress = inside.filter((e) => e.tag === "fieldset" && page.classes(e).includes("progress"));
      if (spec.ticks.length === 0) {
        if (progress.length > 0)
          problem(`${at(progress[0])}: ${spec.id} has no ticks but a progress fieldset`);
        continue;
      }
      if (progress.length !== 1)
        problem(`${at(el)}: ${spec.id} has ${progress.length} progress fieldsets, not one`);
      else if (!page.descendants(progress[0]).some((e) => e.tag === "legend")) {
        problem(`${at(progress[0])}: ${spec.id}'s progress fieldset has no legend`);
      }
      const here = inside
        .filter((e) => e.attrs["data-check"] !== undefined)
        .map((e) => e.attrs["data-check"]);
      if (!same(here, spec.ticks))
        problem(
          `${at(el)}: ${spec.id}'s ticks are ${JSON.stringify(here)}, not ${JSON.stringify(spec.ticks)}`,
        );
    }
  });

  // The env templates: file name (without .example) -> text.
  const templates = new Map();
  check("S11", (problem) => {
    for (const name of sorted(repo.list(ENV_DIR).filter((n) => n.endsWith(".env.example")))) {
      templates.set(name.replace(/\.example$/, ""), repo.read(`${ENV_DIR}/${name}`));
    }
    const namesOf = (file) => new Set(assignments(templates.get(file) ?? "").map((l) => l.name));
    for (const block of G.ENV_BLOCKS) {
      if (!templates.has(block.file)) {
        problem(`ENV_BLOCKS ${block.file}: deploy/env/${block.file}.example does not exist`);
        continue;
      }
      const lines = namesOf(block.file);
      for (const name of block.names) {
        if (!lines.has(name) && !(APPEND_LIST[block.file] ?? []).includes(name)) {
          problem(
            `ENV_BLOCKS ${block.file} ${name}: not a ^NAME= line of deploy/env/${block.file}.example, nor on the append list`,
          );
        }
        if (G.GENERATED.includes(name))
          problem(`ENV_BLOCKS ${block.file} ${name}: a name provisioning generates`);
      }
    }
    const setterAppend = {};
    for (const m of SETTER.matchAll(/^\s*([a-z0-9.*-]+)\) appendable="([^"]*)" ;;$/gm)) {
      setterAppend[m[1]] = m[2].split(" ").filter(Boolean);
    }
    const setterOther = setterAppend["*"];
    delete setterAppend["*"];
    if (!same(plain(G.APPEND), APPEND_LIST) || !same(setterAppend, APPEND_LIST) || !same(setterOther, [])) {
      problem(
        `append list: APPEND is ${JSON.stringify(G.APPEND)} and the setter's appendable lists are ${JSON.stringify({ ...setterAppend, "*": setterOther })}; both must be exactly ${JSON.stringify(APPEND_LIST)}`,
      );
    }
    // Each append name has a reader in the repository, outside comments: Caddy's placeholder, ship-logs.sh's default.
    const code = (text) =>
      text
        .split("\n")
        .filter((line) => !/^\s*#/.test(line))
        .join("\n");
    if (!code(repo.read(CADDYFILE)).includes("{$VELEXIS_WAF_ENGINE"))
      problem(`append list: ${CADDYFILE} reads no {$VELEXIS_WAF_ENGINE} outside its comments`);
    if (!(templates.get("backup.env") ?? "").includes("SECURITY_LOG_LOCK_DAYS")) {
      problem("append list: deploy/env/backup.env.example names no SECURITY_LOG_LOCK_DAYS");
    }
    if (!code(repo.read(SHIP_LOGS)).includes(': "${SECURITY_LOG_LOCK_DAYS:=')) {
      problem(
        `append list: ${SHIP_LOGS} reads no SECURITY_LOG_LOCK_DAYS (: "\${SECURITY_LOG_LOCK_DAYS:=…}")`,
      );
    }
    const generatedNames = [
      ...new Set(
        [...templates.keys()].flatMap((file) =>
          assignments(templates.get(file))
            .filter((l) => /@@[A-Z][A-Z0-9_]*@@/.test(l.value))
            .map((l) => l.name),
        ),
      ),
    ].sort();
    const setterGenerated = (/^generated=" ([^"]*) "$/m.exec(SETTER)?.[1] ?? "").split(" ").filter(Boolean);
    if (!same(sorted(G.GENERATED), generatedNames) || !same(sorted(setterGenerated), generatedNames)) {
      problem(
        `GENERATED is ${G.GENERATED.join(" ")} and the setter's generated is ${setterGenerated.join(" ")}; the templates' @@…@@ lines name ${generatedNames.join(" ")}`,
      );
    }
    for (const [file, text] of templates) {
      for (const { name, value } of assignments(text)) {
        const holds = value.includes("CHANGE_ME")
          ? "CHANGE_ME"
          : value.includes("example.com")
            ? "example.com"
            : null;
        if (holds && !(G.ENV_WRITES[file] ?? []).includes(name)) {
          problem(`coverage: ${file} ${name} holds ${holds} and no block writes it`);
        }
      }
    }
    const blockOf = (id) => G.ENV_BLOCKS.find((b) => b.id === id);
    const enforce = (id, file, name, want) => {
      const block = blockOf(id);
      const ok =
        block && block.names.includes(name) && MODES.every((m) => block.values(SAMPLE, m)[name] === want);
      if (!ok)
        problem(
          `${file} ${name} not enforced: the block ${id} must write it ${want === "" ? "empty" : want}`,
        );
    };
    for (const { name } of assignments(templates.get("platform-backend.env") ?? "")) {
      if (name.startsWith("STRIPE_")) enforce("env-platform-backend", "platform-backend.env", name, "");
      if (name.startsWith("FEATURE_")) enforce("env-platform-backend", "platform-backend.env", name, "false");
    }
    // Every *_LIVE line (the live Stripe keys and secrets, and the live endpoint overrides of Amadeus and PKFare) and
    // every Connect secret: written empty by B-ota-backend.
    for (const { name } of assignments(templates.get("ota-backend.env") ?? "")) {
      if (name.endsWith("_LIVE") || name.startsWith("STRIPE_WEBHOOK_SECRET_CONNECT_")) {
        enforce("env-ota-backend", "ota-backend.env", name, "");
      }
    }
    enforce("env-ota-backend", "ota-backend.env", "AIRLINE_CARD_ENABLED", "false");
    for (const block of G.ENV_BLOCKS) {
      if (NOT_WRITTEN.includes(block.file))
        problem(`ENV_BLOCKS ${block.id} writes ${block.file}, which the page never writes`);
      if (block.names.includes("SECURITY_LOG_LOCK_DAYS"))
        problem(`ENV_BLOCKS ${block.id} writes SECURITY_LOG_LOCK_DAYS (gap G1)`);
      for (const mode of MODES) {
        const values = block.values(SAMPLE, mode);
        for (const name of block.names) {
          if (name.endsWith("_LIVE") && values[name] !== "")
            problem(`ENV_BLOCKS ${block.id} writes a live value: ${name}`);
          const v = values[name];
          if (
            ["caddy.env", "backup.env"].includes(block.file) &&
            (G.envToken(v) !== v || !/^[A-Za-z0-9_.,:/@%+=-]*$/.test(v))
          ) {
            problem(`ENV_BLOCKS ${block.id} ${name}: ${block.file} takes plain tokens only`);
          }
        }
      }
    }
  });

  check("S12", (problem) => {
    for (const { el, src, path, last, has } of sourceNotes(page)) {
      if (path === null) {
        problem(`${at(el)}: data-src="${src}" is not path:line or path:first-last`);
        continue;
      }
      if (!repo.isFile(path)) {
        problem(`${at(el)}: data-src="${src}": the path ${path} does not exist`);
        continue;
      }
      const body = repo.read(path);
      const count = fileLines(body).length;
      if (last > count) {
        problem(`${at(el)}: data-src="${src}": the line ${last} is not within ${path} (${count} lines)`);
      }
      // The piece must occur in the cited file. Whether it stands on the cited lines is the line command's to check
      // and fix (--refs, at the top of this file), not CI's: a line added above a cited one must not fail a pull
      // request, while a cited fact that leaves its file does.
      if (has !== undefined && !body.includes(has)) {
        problem(
          `${at(el)}: data-src="${src}": data-has "${has}" does not occur in ${path}: the cited fact changed or moved to another file; correct the page's text or its citation`,
        );
      }
    }
    for (const box of allBoxes) {
      for (const { named, path } of boxPaths(box.text)) {
        if (!repo.exists(path))
          problem(`${box.where}: ${named} names ${path}, which the repository does not have`);
      }
    }
    const named = new Set();
    for (const text of [page.prose, ...allBoxes.map((b) => b.text)]) {
      for (const m of text.matchAll(/\/etc\/velexis\/([a-z0-9][a-z0-9-]*)\.env\b/g)) named.add(m[1]);
    }
    // The admin's key: every ~/.ssh/velexis… path the page names is CONSTANTS.ADMIN_KEY or its .pub, and the ssh
    // config of each mode offers that key.
    const adminKey = G.CONSTANTS.ADMIN_KEY;
    for (const text of [page.prose, ...allBoxes.map((b) => b.text)]) {
      for (const m of text.matchAll(/(?:~|\$HOME)\/\.ssh\/velexis[A-Za-z0-9_.-]*/g)) {
        const path = m[0].replace(/^\$HOME/, "~").replace(/\.$/, "");
        if (path !== adminKey && path !== `${adminKey}.pub`)
          problem(`${m[0]}: not the admin key ${adminKey} of CONSTANTS.ADMIN_KEY, nor its .pub`);
      }
    }
    const sshConfigs = generated.filter((b) => b.id === "ssh-config");
    if (sshConfigs.length === 0) problem("no generated box ssh-config");
    for (const box of sshConfigs) {
      if (!box.text.split("\n").includes(`  IdentityFile ${adminKey}`))
        problem(`the box ssh-config (${box.mode}) has no line "  IdentityFile ${adminKey}"`);
    }
    for (const name of named) {
      if (!repo.isFile(`${ENV_DIR}/${name}.env.example`))
        problem(`/etc/velexis/${name}.env has no ${ENV_DIR}/${name}.env.example`);
    }
  });

  check("S13", (problem) => {
    const listOf = (body, name) =>
      (new RegExp(`^${name}="([^"]*)"`, "m").exec(body)?.[1] ?? "").split(/\s+/).filter(Boolean);
    const provision = repo.read(PROVISION);
    const steps = [...listOf(provision, "ALL_STEPS"), ...listOf(provision, "NAMED_STEPS")];
    const groups = listOf(repo.read(CHECK_VM), "ALL_GROUPS");
    if (steps.length === 0 || groups.length === 0)
      problem("ALL_STEPS, NAMED_STEPS or ALL_GROUPS could not be read");
    const texts = [{ where: "the page's text", text: page.prose }, ...generated];
    for (const { where, text } of texts) {
      for (const [option, list, what] of [
        ["--steps", steps, "a step of provision-vm.sh (ALL_STEPS, NAMED_STEPS)"],
        ["--only", groups, "a group of check-vm.sh (ALL_GROUPS)"],
      ]) {
        for (const m of text.matchAll(
          new RegExp(`${option}(?:=|\\s+)['"]?([a-z][a-z0-9_-]*(?:,[a-z][a-z0-9_-]*)*)`, "g"),
        )) {
          for (const value of m[1].split(","))
            if (!list.includes(value)) problem(`${where}: ${option} ${value}: not ${what}`);
        }
      }
    }
    for (const e of page.elements) {
      if (e.attrs["data-step"] !== undefined && !steps.includes(e.attrs["data-step"])) {
        problem(`${at(e)}: data-step="${e.attrs["data-step"]}": not a step of provision-vm.sh`);
      }
      if (e.attrs["data-group"] !== undefined && !groups.includes(e.attrs["data-group"])) {
        problem(`${at(e)}: data-group="${e.attrs["data-group"]}": not a group of check-vm.sh`);
      }
    }
  });

  check("S14", (problem) => {
    const mfa = /^case "\$ADMIN_MFA" in ([^)]*)\)/m.exec(repo.read(PROVISION));
    if (
      !mfa ||
      !mfa[1]
        .split("|")
        .map((s) => s.trim())
        .includes("totp")
    ) {
      problem('provision-vm.sh\'s case "$ADMIN_MFA" in does not accept totp');
    }
    if (G.CONSTANTS.ADMIN_MFA !== "totp")
      problem(`CONSTANTS.ADMIN_MFA is ${G.CONSTANTS.ADMIN_MFA}, not totp`);
    // The variables provision-vm.sh reads from its environment: its `: "${NAME:=…}"` defaults.
    const defaults = new Set(
      [...repo.read(PROVISION).matchAll(/^: "\$\{([A-Z_][A-Z0-9_]*):=/gm)].map((m) => m[1]),
    );
    for (const box of staticBoxes) {
      // The box's text with each fill as {{ID}}, so that a line shows which field fills each assignment.
      const marked = decode(
        page
          .inner(box.el)
          .replace(/<span\b[^>]*\bdata-fill="([A-Za-z0-9_]+)"[^>]*>[^<]*<\/span\s*>/g, "{{$1}}")
          .replace(/<!--[\s\S]*?-->/g, "")
          .replace(/<[^>]*>/g, ""),
      );
      for (const line of commandLines(marked)) {
        if (!runsProvision(line)) continue;
        const script = line.search(/\S*provision-vm\.sh\b/);
        for (const m of line.slice(0, script).matchAll(/(?:^|\s)([A-Z_][A-Z0-9_]*)=(\S*)/g)) {
          if (!defaults.has(m[1]))
            problem(`${box.where}: ${m[1]}= is passed to provision-vm.sh, which reads no such variable`);
          if (m[1] === "ADMIN_USER" && m[2] !== "{{ADMIN_USER}}")
            problem(`${box.where}: ADMIN_USER= is filled with ${m[2]}, not the field ADMIN_USER`);
        }
        const lacks = [
          !/\bADMIN_USER=/.test(line) && "ADMIN_USER=",
          !/\bADMIN_MFA=totp\b/.test(line) && "ADMIN_MFA=totp",
        ];
        if (lacks.some(Boolean)) {
          problem(
            `${box.where}: a line runs provision-vm.sh without ${lacks.filter(Boolean).join(" and ")}: ${line.trim().slice(0, 120)}`,
          );
        }
      }
    }
  });

  check("S15", (problem) => {
    // The commands provisioning installs: the last word of an install line (install … /usr/local/sbin/X, or
    // install_changed … "$SBIN/X"), never a name in a comment or in another command.
    const installed = new Set(
      repo
        .read(PROVISION)
        .split("\n")
        .filter((line) => /^\s*(?:if\s+)?install(?:_changed)?\s/.test(line))
        .map(
          (line) =>
            /\s"?(?:\/usr\/local\/sbin|\$SBIN)\/(velexis-[a-z][a-z0-9-]*)"?(?:\s*;.*)?$/.exec(
              line.replace(/\s+#.*$/, ""),
            )?.[1],
        )
        .filter(Boolean),
    );
    if (installed.size === 0) problem("no install line of provision-vm.sh installs a velexis-* command");
    const units = new Set(repo.list(SYSTEMD));
    const unitExists = (name) => {
      const template = name.replace(/@[^.]+(\.[a-z]+)?$/, "@$1");
      return [name, `${name}.service`, template, `${template}.service`].some((n) => units.has(n));
    };
    for (const box of allBoxes) {
      for (const line of commandLines(box.text)) {
        for (const command of commandsOf(line)) {
          const m = /^(?:\/usr\/local\/sbin\/)?(velexis-[a-z][a-z0-9-]*)$/.exec(command);
          if (m && !installed.has(m[1]))
            problem(`${box.where}: ${m[1]} is no command provisioning installs (/usr/local/sbin)`);
        }
        // The units of each simple command: systemctl's arguments, journalctl's -u and --unit= values.
        const unitWords = [];
        for (const part of line.replace(/(^|\s)#.*$/, "$1").split(/\|\||&&|[|;&`(){}]|\$\(/)) {
          const words = part
            .trim()
            .split(/\s+/)
            .map((w) => w.replace(/^["']|["']$/g, ""));
          if (words.includes("systemctl")) unitWords.push(...words.slice(words.indexOf("systemctl") + 1));
          for (const [i, w] of words.entries()) {
            if (words.includes("journalctl") && w === "-u" && words[i + 1]) unitWords.push(words[i + 1]);
            if (w.startsWith("--unit=")) unitWords.push(w.slice("--unit=".length));
          }
        }
        for (const w of unitWords) {
          if (/^velexis-[A-Za-z0-9@._-]+$/.test(w) && !w.includes("*") && !unitExists(w)) {
            problem(`${box.where}: the unit ${w} is not in ${SYSTEMD}/`);
          }
        }
      }
    }
  });

  check("S16", (problem) => {
    const sites = [
      ...repo.read(CADDYFILE).matchAll(/^(\S*)\{\$(PLATFORM|STOREFRONT)_BASE_DOMAIN:[^}]*\} \{$/gm),
    ].map((m) => m[1] + (m[2] === "PLATFORM" ? "P" : "S"));
    if (sites.length === 0)
      problem(`no site of {$PLATFORM_BASE_DOMAIN} or {$STOREFRONT_BASE_DOMAIN} in ${CADDYFILE}`);
    for (const sample of [SAMPLE, SAMPLE_LABELS]) {
      for (const mode of MODES) {
        const d = G.derive(sample, mode);
        const named = (host) =>
          host === d.P || host.endsWith(`.${d.P}`)
            ? `${host.slice(0, host.length - d.P.length)}P`
            : host === d.S || host.endsWith(`.${d.S}`)
              ? `${host.slice(0, host.length - d.S.length)}S`
              : host;
        const hosts = d.HOSTS.map(named);
        const extra = hosts.filter((h) => !sites.includes(h));
        const lacking = sites.filter((s) => !hosts.includes(s));
        for (const h of extra) {
          problem(
            `host ${h} is not a Caddyfile site${lacking.length ? ` (the Caddyfile serves ${lacking.join(", ")})` : ""}`,
          );
        }
        if (extra.length === 0)
          for (const s of lacking) problem(`the Caddyfile site ${s} is not among the derived hosts`);
        if (new Set(hosts).size !== hosts.length) problem("HOSTS names a host twice");
        const relative = d.HOSTS.map((h) => h.slice(0, -(sample.DOMAIN.length + 1)));
        const names = d.DNS_RECORDS.map((r) => r.name);
        if (!same(names, relative))
          problem(`the DNS records ${names.join(" ")} are not the hosts relative to the domain`);
        if (!d.DNS_RECORDS.every((r) => r.type === "A" && r.value === sample.VM_IPV4)) {
          problem("a DNS record is not an A record of the reserved address");
        }
      }
    }
    const dns = page.sections.get("s-dns");
    if (!dns || !page.descendants(dns).some((e) => e.attrs["data-rows"] === "DNS_RECORDS")) {
      problem('the DNS step (s-dns) shows no table of the A records (<tbody data-rows="DNS_RECORDS">)');
    }
  });

  check("S17", (problem) => {
    const runbook = repo.read(RUNBOOK);
    const from = runbook.indexOf("### The external uptime monitor");
    const table = from < 0 ? "" : runbook.slice(from, runbook.indexOf("\n#", from + 1) >>> 0);
    const urls = [...table.matchAll(/^\| [^|]+ \| `(https:\/\/[^`]+)`/gm)].map((m) => m[1]);
    if (urls.length !== 4) problem(`the monitor table of ${RUNBOOK} has ${urls.length} URLs, not four`);
    for (const sample of [SAMPLE, SAMPLE_LABELS]) {
      const d = G.derive(sample, "production");
      const want = urls.map((u) =>
        u.replaceAll("platform.example.com", d.P).replaceAll("ota.example.com", d.S),
      );
      if (!same([...d.UPTIME_URLS], want))
        problem(`UPTIME_URLS ${d.UPTIME_URLS.join(" ")} are not the monitor table's ${want.join(" ")}`);
    }
  });

  check("S18", (problem) => {
    const rows = repo
      .read(ALLOW_LIST)
      .split("\n")
      .filter((l) => !/^\s*(#|$)/.test(l))
      .map((l) => l.trim().split(/\s+/));
    for (const token of [
      "env:platform-backend.env:SMTP_URL",
      "env:ota-backend.env:SMTP_URL",
      "env:alert.env:ALERT_SMTP_URL",
    ]) {
      if (!rows.some((r) => r[0] === token && r[1] === "465" && r[2] === "tcp"))
        problem(`the allow-list has no line "${token} 465 tcp"`);
    }
    if (G.CONSTANTS.SMTP_PORT !== 465) problem(`CONSTANTS.SMTP_PORT is ${G.CONSTANTS.SMTP_PORT}, not 465`);
    for (const sample of [SAMPLE, SAMPLE_LABELS]) {
      for (const mode of MODES) {
        const d = G.derive(sample, mode);
        if (
          !d.SMTP_URL.startsWith("smtps://") ||
          !d.SMTP_URL.endsWith(":465") ||
          G.envToken(d.SMTP_URL) !== d.SMTP_URL
        ) {
          problem("SMTP_URL is not smtps://…:465 as one plain token");
        }
        if (d.ALERT_SMTP_URL.includes("@")) problem("ALERT_SMTP_URL holds user info");
      }
    }
    for (const [token] of rows) {
      const env = /^env:([a-z0-9][a-z0-9-]*\.env):([A-Z][A-Z0-9_]*)$/.exec(token);
      if (env && !(G.ENV_WRITES[env[1]] ?? []).includes(env[2]))
        problem(`the allow-list's ${token} names a variable the page does not write`);
      const rclone = /^rclone:([a-z0-9][a-z0-9-]*\.env)$/.exec(token);
      if (rclone && !(G.ENV_WRITES[rclone[1]] ?? []).includes("RCLONE_REMOTE")) {
        problem(`the allow-list's ${token} names a file whose RCLONE_REMOTE the page does not write`);
      }
    }
  });

  check("S19", (problem) => {
    const CODE = [
      ["STRIPE_SECRET_TEST", OTA_CONFIG, "secret: { test: ", ["STRIPE_SECRET_KEY_TEST"]],
      ["STRIPE_PUBLISHABLE_TEST", OTA_CONFIG, "publishable: { test: ", ["STRIPE_PUBLISHABLE_KEY_TEST"]],
      [
        "STRIPE_WEBHOOK_SECRET_PATTERN",
        OTA_CONFIG,
        "export const STRIPE_WEBHOOK_SECRET_PATTERN =",
        ["STRIPE_WEBHOOK_SECRET_VELEXIS_TEST"],
      ],
      [
        "PKFARE_CONTACT_EMAIL_PATTERN",
        OTA_CONFIG,
        "export const PKFARE_CONTACT_EMAIL_PATTERN =",
        ["PKFARE_CONTACT_EMAIL"],
      ],
      [
        "PKFARE_CONTACT_PHONE_PATTERN",
        OTA_CONFIG,
        "export const PKFARE_CONTACT_PHONE_PATTERN =",
        ["PKFARE_CONTACT_PHONE"],
      ],
      [
        "STOREFRONT_BASE_DOMAIN_PATTERN",
        PLATFORM_CONFIG,
        "export const STOREFRONT_BASE_DOMAIN_PATTERN =",
        [],
      ],
      ["OPERATOR_NAME", ADMIN_CLI, "export const OPERATOR_NAME =", ["OPERATOR_NAME"]],
      ["COUNTRY_CODE", DEMO_OTA, "const COUNTRY_CODE =", ["DEMO_COUNTRY"]],
      ["CURRENCY_CODE", DEMO_OTA, "const CURRENCY_CODE =", ["DEMO_CURRENCY"]],
      ["TIME_ZONE", DEMO_OTA, "const TIME_ZONE =", ["DEMO_TIME_ZONE"]],
      ["OFFICE_ID", AMADEUS_VERIFIER, "const OFFICE_ID =", []],
    ];
    for (const [name, file, anchor, inputs] of CODE) {
      const code = regexLiteralAfter(repo.read(file), anchor);
      if (code === null) {
        problem(`${file} has no ${anchor.trim()} /…/ to compare PATTERNS.${name} with`);
        continue;
      }
      if (G.PATTERNS[name]?.source !== code)
        problem(`PATTERNS.${name} is /${G.PATTERNS[name]?.source}/, ${file} has /${code}/`);
      for (const id of inputs) {
        if (INPUTS.get(id)?.pattern.source !== code)
          problem(`the pattern of ${id} is /${INPUTS.get(id)?.pattern.source}/, ${file} has /${code}/`);
      }
      if (name === "OFFICE_ID" && INPUTS.get("AMADEUS_TEST_OFFICE_IDS")?.itemPattern?.source !== code) {
        problem(`the item pattern of AMADEUS_TEST_OFFICE_IDS is not ${file}'s OFFICE_ID /${code}/`);
      }
    }
    const user = /\[\[ "\$u" =~ (\S+) \]\]/.exec(repo.read(PROVISION))?.[1];
    if (!user) problem(`${PROVISION} has no [[ "$u" =~ … ]] user-name rule`);
    else {
      if (G.PATTERNS.USER_NAME?.source !== user)
        problem(`PATTERNS.USER_NAME is /${G.PATTERNS.USER_NAME?.source}/, ${PROVISION} has ${user}`);
      if (INPUTS.get("ADMIN_USER")?.pattern.source !== user)
        problem(`the pattern of ADMIN_USER is not ${PROVISION}'s ${user}`);
    }
  });

  check("S20", (problem) => {
    const backends = [PLATFORM_CONFIG, OTA_CONFIG].map((file) => [file, emailPatternsOf(repo.read(file))]);
    for (const [file, patterns] of backends)
      if (!patterns) problem(`${file}: ADDRESS, EMAIL_ADDRESS or MAIL_FROM_PATTERN not found`);
    const ok = backends.filter(([, p]) => p);
    const ACCEPTED = [
      "ops@example.net",
      "first.last@example.org",
      "a_b%c+d-e@mail.platform.example.com",
      "x1@sub-domain.example.net",
    ];
    const REFUSED = [
      "o'brien@example.net",
      "a$b@example.net",
      "a`b@example.net",
      "a b@example.net",
      '"ab"@example.net',
      "a<b@example.net",
      "a..b@example.net",
    ];
    for (const s of ACCEPTED) {
      if (!G.PATTERNS.EMAIL.test(s)) problem(`EMAIL refuses ${s}`);
      for (const [file, p] of ok)
        if (!p.EMAIL_ADDRESS.test(s)) problem(`${file}'s EMAIL_ADDRESS refuses ${s}, which EMAIL accepts`);
    }
    for (const s of REFUSED) if (G.PATTERNS.EMAIL.test(s)) problem(`EMAIL accepts ${JSON.stringify(s)}`);
    for (const input of G.INPUTS) {
      if (/EMAIL$|MAILBOX$|_ADDRESS$|^ALERT_FROM$/.test(input.id) && input.id !== "PKFARE_CONTACT_EMAIL") {
        if (input.pattern.source !== G.PATTERNS.EMAIL.source)
          problem(`the pattern of ${input.id} is not EMAIL`);
      }
    }
    for (const sample of [SAMPLE, SAMPLE_LABELS, sampleMin(G)]) {
      for (const mode of MODES) {
        const d = G.derive(sample, mode);
        for (const key of ["MAIL_FROM_PLATFORM", "MAIL_FROM_OTA"]) {
          for (const [file, p] of ok)
            if (!p.MAIL_FROM_PATTERN.test(d[key]))
              problem(`${key} "${d[key]}" fails ${file}'s MAIL_FROM_PATTERN`);
        }
      }
    }
    // Every sender name the page accepts gives a MAIL_FROM that both backends accept: each printable character put
    // into the sample name at its start, after its first character, in its middle and at its end.
    const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
    for (const [nameId, key] of [
      ["MAIL_FROM_PLATFORM_NAME", "MAIL_FROM_PLATFORM"],
      ["MAIL_FROM_OTA_NAME", "MAIL_FROM_OTA"],
    ]) {
      const input = INPUTS.get(nameId);
      if (!input) {
        problem(`no input ${nameId}`);
        continue;
      }
      const base = SAMPLE[nameId];
      const refused = new Set();
      for (const c of printable) {
        for (const at of [0, 1, Math.floor(base.length / 2), base.length]) {
          const name = base.slice(0, at) + c + base.slice(at);
          if (!input.pattern.test(name)) continue;
          const d = G.derive({ ...SAMPLE, [nameId]: name }, "production");
          for (const [file, p] of ok) {
            if (!p.MAIL_FROM_PATTERN.test(d[key]) && !refused.has(`${file}${c}`)) {
              refused.add(`${file}${c}`);
              problem(
                `${nameId} accepts ${JSON.stringify(name)}, but ${file}'s MAIL_FROM_PATTERN refuses ${key} "${d[key]}"`,
              );
            }
          }
        }
      }
    }
  });

  check("S21", (problem) => {
    const secrets = sorted(G.INPUTS.filter((i) => i.secret).map((i) => i.id));
    if (!same(secrets, sorted(SECRET_FIELDS)))
      problem(`the secret fields are ${secrets.join(" ")}, not the eight of §3.5`);
    if (!same(sorted(G.SECRET_IDS), secrets)) problem("SECRET_IDS are not the secret inputs");
    const nonSecret = sorted(G.INPUTS.filter((i) => !SECRET_FIELDS.includes(i.id)).map((i) => i.id));
    const text = G.exportState(
      SAMPLE,
      "rehearsal",
      { rehearsal: [], production: [] },
      {
        writtenFor: G.WRITTEN_FOR,
        exportedAt: "2027-01-04T09:12:00.000Z",
      },
    );
    const names = sorted(Object.keys(JSON.parse(text).values));
    if (!same(names, nonSecret))
      problem(`the export names ${names.join(" ")}: not exactly the non-secret fields`);
    for (const id of SECRET_FIELDS)
      if (names.includes(id) || text.includes(SAMPLE[id])) problem(`the export holds a secret: ${id}`);
    for (const input of G.INPUTS) {
      const r = G.importState(
        JSON.stringify({
          format: G.FORMAT,
          version: G.VERSION,
          mode: "rehearsal",
          values: { [input.id]: "" },
          progress: { rehearsal: [], production: [] },
        }),
      );
      const secret = SECRET_FIELDS.includes(input.id);
      if (r.ok === secret)
        problem(`the import ${r.ok ? "accepts the secret" : "refuses the non-secret"} field ${input.id}`);
    }
    const back = G.importState(text);
    if (!back.ok || !same(sorted(Object.keys(back.values)), nonSecret))
      problem("the import's values are not exactly the non-secret fields");
    for (const c of page.controls.filter(
      (c) => c.tag === "input" && (c.attrs.type ?? "").toLowerCase() === "password",
    )) {
      const id = (c.attrs.id ?? "").replace(/^in-/, "");
      if (!SECRET_FIELDS.includes(id) || names.includes(id))
        problem(`${at(c)}: a password control not secret, or exported: ${c.attrs.id}`);
    }
    for (const input of G.INPUTS.filter((i) => i.secret)) {
      if (input.defaultValue !== undefined) problem(`the secret ${input.id} has a default`);
      if (realLooking(String(input.example)).length > 0)
        problem(`the secret ${input.id}'s example looks real`);
    }
    // §3.11 in #guide-ui, the parts a browser smoke would otherwise be the only check of: print masks every secret
    // field and box, leaving the page and "Clear secrets" empty every secret field, a switch of the mode empties the
    // bucket key, and no value goes into the title or an attribute the code does not name.
    const ui = page.scriptById.get("guide-ui");
    const uiText = ui ? page.inner(ui) : "";
    const fn = (name) => jsFunction(uiText, name) ?? "";
    const need = (name, re, what) => {
      if (!re.test(fn(name))) problem(`#guide-ui ${name}() does not ${what}`);
    };
    need(
      "beforePrint",
      /for \(const (\w+) of SECRET\) hideSecretInput\(\1\)/,
      "mask every secret field (hideSecretInput)",
    );
    need("beforePrint", /state\.revealed\.clear\(\)/, "mask every box (state.revealed.clear())");
    need(
      "clearSecretInputs",
      /for \(const (\w+) of SECRET\) \{[^}]*\.value = "";[^}]*hideSecretInput\(\1\)/,
      "empty and mask every secret field",
    );
    need("clearSecrets", /clearSecretInputs\(\)/, "call clearSecretInputs()");
    need(
      "renderGenerated",
      /const reveal = hasSecret && state\.revealed\.has\(box\.id\);/,
      "show a box's secrets only while its Show secrets is on",
    );
    need("setMode", /for \(const (\w+) of MODE_SECRETS\) \{[^}]*\.value = ""/, "empty the bucket key fields");
    if (!/addEventListener\("pagehide", \(\) => \{\s*clearSecretInputs\(\);/.test(uiText))
      problem('#guide-ui does not call clearSecretInputs() first on "pagehide"');
    const modeSecrets = /const MODE_SECRETS = (\[[^\]]*\]);/.exec(uiText)?.[1];
    if (modeSecrets !== '["B2_KEY_ID", "B2_APPLICATION_KEY"]')
      problem(`#guide-ui MODE_SECRETS is ${modeSecrets ?? "missing"}, not the two B2 key fields`);
    if (/document\.title/.test(uiText)) problem("#guide-ui names document.title");
    if (/\bdataset\[/.test(uiText)) problem("#guide-ui writes dataset[…]");
    for (const m of uiText.matchAll(/\.dataset\.([A-Za-z]+)\s*=(?!=)/g)) {
      if (!["label", "timer", "signature", "showIf", "modes"].includes(m[1]))
        problem(`#guide-ui writes dataset.${m[1]}, which is none of label, timer, signature, showIf, modes`);
    }
    for (const m of uiText.matchAll(/\.title\s*=(?!=)([^;\n]*)/g)) {
      if (!/^\s*reasons\.length > 0 \? missingNote\(reasons\) : ""$/.test(m[1]))
        problem(`#guide-ui sets a title to ${m[1].trim().slice(0, 60)}, not the missing fields' note`);
    }
    const ATTRIBUTES = [
      "aria-expanded",
      "aria-invalid",
      "aria-label",
      "aria-pressed",
      "autocomplete",
      "href",
      "novalidate",
      "readonly",
    ];
    for (const m of uiText.matchAll(/\.setAttribute\(\s*([^,)]+)/g)) {
      const name = m[1].trim();
      const literal = /^"([a-z-]+)"$/.exec(name)?.[1];
      if (literal ? !ATTRIBUTES.includes(literal) : !(name === "name" && fn("el").includes(m[0])))
        problem(`#guide-ui sets the attribute ${name}, which is none of ${ATTRIBUTES.join(", ")}`);
    }
  });

  check("S22", (problem) => {
    for (const hit of realLooking(html))
      problem(`${lineOfOffset(hit.at)}: a real-looking ${hit.what}: ${hit.shown}`);
    for (const m of html.matchAll(DOMAIN_LIKE)) {
      const host = m[0].toLowerCase();
      if (!isReserved(host) && !isVendor(host))
        problem(`${lineOfOffset(m.index)}: the domain ${host} is neither a reserved name nor a vendor's`);
    }
    for (const m of html.matchAll(EMAIL_LITERAL)) {
      if (!/(?:^|\.)example\.(?:com|net|org)$/.test(m[1].toLowerCase()))
        problem(`${lineOfOffset(m.index)}: the e-mail address ${m[0]} is not @example.com, .net or .org`);
    }
    for (const m of html.matchAll(IPV4_LITERAL)) {
      if (!ipv4Allowed(m[0]))
        problem(
          `${lineOfOffset(m.index)}: the IPv4 ${m[0]} is not TEST-NET, private, loopback, metadata or a listed resolver`,
        );
    }
  });

  check("S23", (problem) => {
    for (const [re, what] of [
      [/nvm (?:install|use|alias default)/g, "an nvm command (a Node.js major on the page)"],
      [/node_[0-9]+\.x/g, "a NodeSource node_N.x source (a Node.js major on the page)"],
      [/NODE_MAJOR/g, "NODE_MAJOR (a Node.js major on the page)"],
      [/Node(?:\.js)? [0-9]{2}/g, "a Node.js major on the page"],
      [/--dearmor/g, "gpg --dearmor (apt-signing-key.sh's job)"],
      [/apt-signing-key\.sh/g, "apt-signing-key.sh"],
      [/packages\.redis\.io/g, "packages.redis.io"],
    ]) {
      for (const m of html.matchAll(re)) problem(`${lineOfOffset(m.index)}: ${what}`);
    }
  });

  check("S24", (problem) => {
    for (const input of G.INPUTS) {
      if (input.id.includes("LIVE")) problem(`the input ${input.id} is for live mode`);
      if (
        /PKFARE_(PARTNER|KEY|SECRET|SIGN)/.test(input.id) ||
        (input.id.startsWith("PKFARE_") && !/^PKFARE_CONTACT_(EMAIL|PHONE)$/.test(input.id))
      ) {
        problem(`the input ${input.id} is a PKFare credential field`);
      }
    }
    for (const e of page.elements.filter((e) => /^h[1-4]$/.test(e.tag))) {
      if (/\blive (mode|keys?|payments?)\b/i.test(page.text(e)))
        problem(`${at(e)}: a live section: "${page.text(e).trim()}"`);
    }
    const claim = (name) => page.elements.filter((e) => e.attrs["data-claim"] === name);
    for (const [name, words] of [
      ["test-mode-only", [/live/i]],
      ["pkfare-no-destination", [/no destination/i, /PBE-084/, /PAD-018/, /X-071/, /44b/]],
    ]) {
      const found = claim(name);
      if (found.length !== 1) problem(`${found.length} elements [data-claim="${name}"], not one`);
      else if (!words.every((w) => w.test(page.text(found[0]))))
        problem(`${at(found[0])}: [data-claim="${name}"] does not say ${words.map(String).join(", ")}`);
    }
    const gaps = page.elements
      .filter((e) => e.attrs["data-gap"] !== undefined)
      .map((e) => e.attrs["data-gap"]);
    for (const id of GAP_IDS) if (!gaps.includes(id)) problem(`no [data-gap="${id}"] (§12)`);
    for (const id of gaps) if (!GAP_IDS.includes(id)) problem(`[data-gap="${id}"] is no gap of §12`);
    if (new Set(gaps).size !== gaps.length) problem("a [data-gap] appears twice");
  });

  check("S25", (problem) => {
    for (const e of page.elements.filter((e) => page.classes(e).includes("src-ext"))) {
      const url = e.attrs["data-url"];
      if (url !== undefined) {
        const host = /^https:\/\/([^/?#:]+)/.exec(url)?.[1];
        if (!host || !LINK_HOSTS.includes(host))
          problem(`${at(e)}: a vendor note's data-url ${url} is not https on a host of §3.11`);
      } else if (e.attrs["data-rehearsal"] === undefined)
        problem(`${at(e)}: a vendor note with neither data-url nor data-rehearsal`);
      if (
        e.attrs["data-rehearsal"] !== undefined &&
        page.text(e).replace(/\s+/g, " ").trim() !== "Check on the rehearsal VM"
      ) {
        problem(`${at(e)}: a rehearsal mark must read "Check on the rehearsal VM"`);
      }
    }
  });

  check("S26", (problem) => {
    for (const box of generated) {
      if (!box.target.startsWith("/etc/velexis/")) continue;
      const secret = box.segments.some((s) => s.secret !== undefined);
      if (secret || box.kind === "env") {
        if (!box.text.startsWith("set +o history\n")) {
          problem(
            `the box ${box.id} writes ${box.target}${secret ? " with a secret" : ""} but does not start with set +o history`,
          );
        }
        if (!box.text.endsWith("\nset -o history"))
          problem(`the box ${box.id} writes ${box.target} but does not end with set -o history`);
      }
      for (const line of commandLines(box.text)) {
        if (/\bsudo\b(?! -n\b)/.test(line.replace(/\bsudoedit\b/g, "")))
          problem(`the box ${box.id} calls sudo without -n`);
      }
      const bodies = heredocBodies(box.text);
      let offset = 0;
      for (const segment of box.segments) {
        const end = offset + segment.text.length;
        if (segment.secret !== undefined && !bodies.some(([s, e]) => offset >= s && end <= e)) {
          problem(`the box ${box.id} puts the secret ${segment.secret} outside a heredoc body`);
        }
        offset = end;
      }
    }
    for (const fill of page.fills) {
      if (SECRET_KEYS.has(fill.attrs["data-fill"]))
        problem(`${at(fill)}: a fill of the secret ${fill.attrs["data-fill"]}`);
    }
    // R2, §7.3: every heredoc of every box has a single-quoted delimiter of the page, so no body ever expands; and
    // every delimiter of the list is used (the list stays the page's own).
    const usedDelimiters = new Set();
    for (const box of allBoxes) {
      for (const line of commandLines(box.text)) {
        for (const m of line.matchAll(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g)) {
          usedDelimiters.add(m[2]);
          if (m[1] !== "'") problem(`${box.where}: the heredoc ${m[0]} has no single-quoted delimiter`);
          if (!DELIMITERS.includes(m[2]))
            problem(`${box.where}: the heredoc delimiter ${m[2]} is not one of the page's`);
        }
      }
    }
    for (const d of DELIMITERS) if (!usedDelimiters.has(d)) problem(`no box uses the heredoc delimiter ${d}`);
    // A box that asks for a secret at a prompt: history off before it, the prompt on the box's last line (a paste
    // without bracketed paste can feed it no later line), and that line ends in the comment that catches a secret
    // pasted before Enter. The prompt is a read with -s in any spelling (readsOf: -rs, -sr, -r -s) other than a drain,
    // or one of these programs. The read-before-clear line (CLEAR_LINE) asks for no secret: it drops what it takes in.
    const PROMPTS = [
      /\bssh-keygen\b(?=.*\s-t\s)(?!.*\s-N\s)/,
      /\bssh-keygen\b(?=.*\s-p(?:\s|$))(?!.*\s-N\s)/,
      /\bssh-add\b/,
      /\bpasswd\b/,
      /\bb2 account authorize\b/,
    ];
    const prompting = (line) => {
      const code = line.replace(/\s#\s.*$/, "");
      if (CLEAR_LINE.test(code)) return false;
      return readsOf(code).some((r) => r.flags.has("s") && !r.drain) || PROMPTS.some((re) => re.test(code));
    };
    const ABSORBER = /; set -o history {2}# [^\n]*$/;
    for (const box of staticBoxes) {
      const lines = box.text.split("\n");
      const at = lines.findIndex(prompting);
      if (at < 0) continue;
      const off = lines.lastIndexOf("set +o history", at);
      if (off < 0 || lines.slice(off + 1, at).includes("set -o history"))
        problem(
          `${box.where}: a box that asks for a secret at a prompt does not turn the history off before it`,
        );
      if (at !== lines.length - 1)
        problem(`${box.where}: a box that asks for a secret at a prompt has lines after the prompting line`);
      else if (!ABSORBER.test(lines[at]))
        problem(`${box.where}: the prompting line does not end with "; set -o history  # …"`);
      // Between two reads bash turns the terminal's echo on again, so a part of a long pasted line would show: the
      // line keeps the echo off from before its first read -s to after its last one (R4c).
      const code = lines[at].replace(/\s#\s.*$/, "");
      const secretReads = readsOf(code).filter((r) => r.flags.has("s"));
      if (secretReads.length > 0) {
        const echoOff = code.indexOf("stty -echo; ");
        const echoOn = code.lastIndexOf("; stty echo; ");
        if (echoOff < 0 || echoOff > secretReads[0].index || echoOn < secretReads.at(-1).end)
          problem(
            `${box.where}: the prompting line does not keep the echo off from before its first read -s (stty -echo) to after its last (stty echo)`,
          );
        // …and nothing turns it on in between (the echo would be on from one read's end to the next read, or between
        // two reads of a drain's loop): up to the last stty echo of the line, and at least to the end of its last read.
        const echoEnd = Math.max(echoOn, secretReads.at(-1).end);
        for (const m of code
          .slice(Math.max(echoOff, 0), echoEnd)
          .matchAll(/\bstty((?:[ \t]+[^\s;&|()]+)*)/g)) {
          if (/(?:^|\s)(?:echo|sane)(?=\s|$)/.test(m[1]))
            problem(
              `${box.where}: the prompting line turns the echo on (stty${m[1]}) between its stty -echo and its last stty echo`,
            );
        }
      }
    }
    // Every read of every box takes in the rest of a paste after it: the next read of its line is a drain (readsOf).
    // The shell's read leaves the rest of a paste in the terminal (a second Enter, a note, the lines of a key file
    // after the key, a box pasted at the prompt), and that would run as commands, with the history on again (R4c).
    // The drain goes on after a timeout that brought part of a line: a last line without its end, a line split by a
    // pause. The programs of PROMPTS empty the input themselves (tcsetattr TCSAFLUSH: OpenSSH's readpassphrase,
    // Python's getpass in b2). A leading drain (CLEAR_LINE's first read) is such a loop itself: it leaves nothing.
    // Every word read outside quotes and comments must be a read readsOf finds, so none escapes these rules.
    for (const box of allBoxes) {
      for (const line of commandLines(box.text)) {
        const reads = readsOf(line.replace(/(^|\s)#.*$/, "$1"));
        for (const [i, r] of reads.entries()) {
          if (!r.drain && !r.leading && !reads[i + 1]?.drain)
            problem(
              `${box.where}: a read is not followed on its line by a timed read -rs -t N -n N VAR || [ -n "$VAR" ] in a loop that takes in the rest of the paste`,
            );
        }
        for (const index of readWords(line)) {
          if (!reads.some((r) => r.index === index))
            problem(
              `${box.where}: the word read at column ${index + 1} is no read that S26 finds (write a plain read where the shell runs it)`,
            );
        }
      }
    }
    // The admin key is downloaded only when it does not open with an empty passphrase: an empty answer at ssh-keygen's
    // prompt (a box pasted there, whose empty first line answers it, then one Enter) makes a key without one. The box
    // after it sets a passphrase, as its message says (V7-1).
    {
      const key = G.CONSTANTS.ADMIN_KEY;
      const k = key.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      const guard = new RegExp(
        `^if ssh-keygen -y -P '' -f ${k} >/dev/null 2>&1; then echo "[^"]+"; else cat ${k}\\.pub; cloudshell download ${k}; fi$`,
      );
      // Any spelling of the key's path counts as its download: ~/.ssh/…, $HOME/.ssh/…, quoted, or the bare name (V8-1).
      const name = key
        .split("/")
        .pop()
        .replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      const downloads = new RegExp(`\\bcloudshell download\\b[^;&|\\n]*(?<![\\w.-])${name}(?![\\w.-])`);
      let guarded = 0;
      for (const [i, box] of staticBoxes.entries()) {
        for (const line of box.text.split("\n").filter((l) => downloads.test(l))) {
          if (!guard.test(line)) {
            problem(
              `${box.where}: a box downloads ${key} without refusing a key that opens with an empty passphrase (if ssh-keygen -y -P '' -f ${key} …; then echo …; else cat ${key}.pub; cloudshell download ${key}; fi)`,
            );
            continue;
          }
          guarded += 1;
          const next = staticBoxes[i + 1]?.text.split("\n") ?? [];
          if (
            next.length !== 2 ||
            next[0] !== "set +o history" ||
            !next[1].startsWith(
              `if ssh-keygen -y -P '' -f ${key} >/dev/null 2>&1; then ssh-keygen -p -f ${key}; else echo "`,
            ) ||
            !/"; fi; set -o history {2}# /.test(next[1])
          )
            problem(
              `${box.where}: the box after the download of ${key} does not set its passphrase (ssh-keygen -p -f ${key})`,
            );
        }
      }
      if (guarded === 0) problem(`no box downloads ${key} with its passphrase check`);
    }
    // A box that clears the screen lets the owner read its output first: clear alone in its box, or CLEAR_LINE as its
    // last line, which keeps the echo off, takes in an Enter typed early, and takes in, drops and reports a box pasted
    // while it runs or at its prompt (R4c).
    for (const box of staticBoxes) {
      const lines = box.text.split("\n");
      const clears = commandLines(box.text).filter((line) => commandsOf(line).includes("clear"));
      if (clears.length === 0 || box.text.trim() === "clear") continue;
      if (
        clears.length !== 1 ||
        !CLEAR_LINE.test(lines.at(-1)) ||
        lines.slice(0, -1).some((line) => commandsOf(line).includes("clear"))
      ) {
        problem(
          `${box.where}: a box clears the screen without the line stty -echo; …; read -rs -p '…' L; …; stty echo; clear; … as its last line`,
        );
      }
    }
    // Copy, and a copy by hand from the start of a box, give G.pasteText(text, place): an empty first line before every
    // box for a shell (place cs, vm or serial), so that a box pasted before Enter was pressed for the box before it
    // neither joins that box's last line (set -o history, or the comment that catches an early secret) nor is lost
    // there, and its own set +o history runs before its values (R4b, both ways); a web box as it is (a web field takes
    // no extra line). A text that starts with set +o history gets the line wherever it goes (a part copied by hand).
    if (typeof G?.pasteText !== "function") problem("#guide-logic has no pasteText()");
    else {
      for (const box of allBoxes) {
        // A generated box's pre is empty in the file: its text is checked as generated.
        const shell = box.text !== "" && ["cs", "vm", "serial"].includes(box.place);
        if (G.pasteText(box.text, box.place) !== (shell ? `\n${box.text}` : box.text))
          problem(
            `${box.where}: pasteText() does not give ${shell ? "an empty line before the box" : "the text of the box"}`,
          );
        if (box.text.startsWith("set +o history\n") && G.pasteText(box.text, "") !== `\n${box.text}`)
          problem(
            `${box.where}: pasteText() does not give an empty line before a text that starts with set +o history`,
          );
      }
      if (G.pasteText("", "vm") !== "") problem("pasteText() does not give an empty text as it is");
      // The page has no web box (a web value has its own Copy button); a web place, or none (a part of a box copied
      // by hand), gives the text as it is.
      for (const place of ["web", "", undefined]) {
        if (G.pasteText("a value for a web field", place) !== "a value for a web field")
          problem(
            `a text for ${place === undefined ? "no place" : `"${place}"`}: pasteText() does not give the text of the box`,
          );
      }
    }
    const copyUi = page.scriptById.get("guide-ui");
    const copyUiText = copyUi ? page.inner(copyUi) : "";
    const copyBoxCode = jsFunction(copyUiText, "copyBox") ?? "";
    if (
      !copyBoxCode.includes("deliver(record, G.pasteText(boxText(record), boxPlace(record)), secret)") ||
      !copyBoxCode.includes("deliver(record, G.pasteText(boxText(record), boxPlace(record)), false)")
    )
      problem("#guide-ui copyBox() does not copy G.pasteText() of the box");
    const boxTextCode = jsFunction(copyUiText, "boxText") ?? "";
    if (
      !boxTextCode.includes("if (record.gen) return G.textOf(record.box.segments, { reveal: true });") ||
      !boxTextCode.includes("return staticText(record.code, model);")
    )
      problem("#guide-ui boxText() does not build the box's text as Copy did (textOf, staticText)");
    if (
      !(jsFunction(copyUiText, "boxPlace") ?? "").includes(
        "return record.gen ? record.box.where : record.pre.dataset.where;",
      )
    )
      problem(
        "#guide-ui boxPlace() does not give the box's place (the generated box's where, else data-where)",
      );
    const byHandCode = jsFunction(copyUiText, "copyByHand") ?? "";
    if (!byHandCode.includes('setData("text/plain", G.pasteText(text, where))'))
      problem("#guide-ui copyByHand() does not copy G.pasteText() of the selection");
    if (!byHandCode.includes('const where = boxText(record).startsWith(text) ? boxPlace(record) : "";'))
      problem(
        "#guide-ui copyByHand() does not give Copy's empty first line only to a selection from the box's start",
      );
  });

  check("S27", (problem) => {
    if (boxesError) problem(`fileBoxes(SAMPLE, mode, #tpl-setenv) throws: ${boxesError.message}`);
    const setterLines = SETTER.split("\n").slice(0, -1);
    const envIds = G.FILE_BOX_IDS.filter((id) => G.ENV_BLOCKS.some((b) => b.id === id));
    if (!same(sorted(envIds), sorted(G.ENV_BLOCKS.map((b) => b.id)))) {
      problem("the env boxes are not one per ENV_BLOCKS entry");
    }
    for (const box of generated.filter((b) => b.kind === "env")) {
      const block = G.ENV_BLOCKS.find((b) => b.id === box.id);
      if (!block) {
        problem(`the env box ${box.id} has no ENV_BLOCKS entry`);
        continue;
      }
      const lines = box.text.split("\n");
      const cat = lines.indexOf("cat > ~/velexis-setenv.sh <<'VELEXIS_END_OF_SETENV'");
      if (cat < 0) {
        problem(`the env box ${box.id} has no line cat > ~/velexis-setenv.sh <<'VELEXIS_END_OF_SETENV'`);
        continue;
      }
      // Nothing but set +o history before the cat line (S26 checks that it is there).
      if (lines.slice(0, cat).some((line, i) => i > 0 || line !== "set +o history"))
        problem(`the env box ${box.id} has a line before its cat line that is not set +o history`);
      const setterSegments = box.segments.filter((s) => s.setter);
      if (
        setterSegments.length !== 1 ||
        setterSegments[0].text !== SETTER ||
        !same(lines.slice(cat + 1, cat + 1 + setterLines.length), setterLines)
      ) {
        problem(`the env box ${box.id} does not carry #tpl-setenv byte for byte after its cat line`);
        continue;
      }
      let i = cat + 1 + setterLines.length;
      if (lines[i] !== "VELEXIS_END_OF_SETENV")
        problem(`the env box ${box.id}: no VELEXIS_END_OF_SETENV line after the setter`);
      i += 1;
      // sudo's -n is S26's: the shape here takes the setter run with or without it.
      const run = `bash ~/velexis-setenv.sh /etc/velexis/${block.file} <<'VELEXIS_END_OF_VALUES'`;
      if (lines[i] !== `sudo -n ${run}` && lines[i] !== `sudo ${run}`) {
        problem(
          `the env box ${box.id} does not run the setter for /etc/velexis/${block.file} with the values on stdin: ${lines[i]}`,
        );
        continue;
      }
      const end = lines.indexOf("VELEXIS_END_OF_VALUES", i + 1);
      if (end < 0) {
        problem(`the env box ${box.id} has no VELEXIS_END_OF_VALUES line`);
        continue;
      }
      const values = block.values(SAMPLE, box.mode);
      const want = block.names.map((name) => `${name}=${G.envToken(values[name])}`);
      if (!same(lines.slice(i + 1, end), want))
        problem(`the env box ${box.id}'s value lines are not NAME=envToken(value) of its block`);
      // Nothing but set -o history after the values (S26 checks that it is there).
      if (lines.slice(end + 1).some((line, i) => i > 0 || line !== "set -o history"))
        problem(`the env box ${box.id} has a line after VELEXIS_END_OF_VALUES that is not set -o history`);
      if (box.target !== `/etc/velexis/${block.file}` || !same([...box.names], [...block.names])) {
        problem(`the env box ${box.id} names another file or other names than its block`);
      }
    }
  });

  // One problem once (the checks run over both modes and both label samples).
  const seen = new Set();
  return problems.filter(({ item, message }) => {
    const key = `${item}\u0000${message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const format = ({ item, message }) => `${item}: ${message}`;

// ---- The line command (a direct run with --refs; never a CI step) --------------------------------------------------

/** A note's lines, `n` or `first-last`. */
const linesSpec = (first, last) => (first === last ? `${first}` : `${first}-${last}`);

/**
 * The line command on the page under root (tools/ci/README.md says when to run it), modelled on check-pci-refs.mjs
 * and fix-pci-refs.mjs. It returns the exit code.
 *
 * --refs prints `PROBLEM index.html:<page line>: <path>:<lines> "<piece>" is not on that line` (or `those lines`, with
 * `(no such line)` when the file ends before them) and where the piece is now: `now on line N`, `on lines a, b` when
 * several lines hold it, or `no line has it`; and a note whose data-src is no path:line or path:first-last, whose file
 * does not exist or that has no data-has. It ends with `N notes checked, M problems` and exits 1 on a problem.
 *
 * --refs --fix moves each such note to the nearest place that holds its piece, in data-src and, when the note's text
 * ends with the same `:<lines>`, in its text; a range keeps its length and moves by the fewest lines that bring the
 * piece within it (and the range within the file). It prints each move, `CHECK …` for a move to the nearest of
 * several lines that hold the piece (read it, and correct it by hand when the nearest is not the right one), and
 * `CANNOT PLACE …` for a note it leaves as it was (no line holds the piece, two places are as near, the file does not
 * exist, or the note has no piece or no line). It ends with `N notes moved (C of them to CHECK by reading), U could
 * not be placed` and exits 1 when U is not 0. --dry-run prints the same and writes nothing. It writes only the page,
 * and changes nothing else in it: no line is added or removed.
 */
function refsCommand({ root = ROOT, fix = false, "dry-run": dry = false }) {
  const html = readFileSync(join(root, PAGE), "utf8");
  const page = parsePage(html);
  const texts = new Map();
  const linesOfFile = (path) => {
    if (!texts.has(path)) {
      let lines = null;
      try {
        if (statSync(join(root, path)).isFile()) lines = fileLines(readFileSync(join(root, path), "utf8"));
      } catch {
        lines = null;
      }
      texts.set(path, lines);
    }
    return texts.get(path);
  };
  const out = [];
  const edits = [];
  let [checked, problems, moved, toCheck, unplaced] = [0, 0, 0, 0, 0];
  for (const note of sourceNotes(page)) {
    const { el, src, path, first, last, has } = note;
    const where = `index.html:${el.line}`;
    checked += 1;
    const lines = path === null ? null : linesOfFile(path);
    const broken =
      path === null
        ? `data-src="${src}" is not path:line or path:first-last`
        : lines === null
          ? `${src}: no such file`
          : has === undefined
            ? `${src}: no data-has piece`
            : null;
    if (broken !== null) {
      problems += 1;
      unplaced += 1;
      out.push(fix ? `CANNOT PLACE ${where}: ${broken}` : `PROBLEM ${where}: ${broken}`);
      continue;
    }
    if (onItsLines(lines, note)) continue;
    const hits = linesHolding(lines, has);
    const piece = JSON.stringify(has);
    if (!fix) {
      problems += 1;
      const those = `${first === last ? "that line" : "those lines"}${last > lines.length ? " (no such line)" : ""}`;
      const now =
        hits.length === 0
          ? "no line has it"
          : hits.length === 1
            ? `now on line ${hits[0]}`
            : `on lines ${hits.join(", ")}`;
      out.push(`PROBLEM ${where}: ${src} ${piece} is not on ${those}: ${now}`);
      continue;
    }
    // Each first line that brings a hit within the range, the range within the file, nearest to the old one.
    const size = last - first + 1;
    const places = new Map();
    for (const h of hits) {
      const [lo, hi] = [Math.max(1, h - size + 1), Math.min(h, lines.length - size + 1)];
      if (lo > hi) continue;
      const to = Math.min(Math.max(first, lo), hi);
      places.set(to, [...(places.get(to) ?? []), h]);
    }
    const distances = [...places.keys()].map((to) => Math.abs(to - first));
    const nearest = [...places.keys()].filter((to) => Math.abs(to - first) === Math.min(...distances));
    if (nearest.length !== 1) {
      unplaced += 1;
      const why =
        hits.length === 0
          ? "no line has it"
          : nearest.length === 0
            ? `the range is longer than the file`
            : `lines ${nearest.flatMap((to) => places.get(to)).join(", ")} are as near`;
      out.push(`CANNOT PLACE ${where}: ${src} ${piece} (${why})`);
      continue;
    }
    const [to] = nearest;
    const [from, spec] = [linesSpec(first, last), linesSpec(to, to + size - 1)];
    moved += 1;
    if (hits.length > 1) {
      toCheck += 1;
      out.push(
        `CHECK ${where}: ${path}:${from} -> ${spec} ${piece} (nearest of lines ${hits.join(", ")}: read it)`,
      );
    } else {
      out.push(`${where}: ${path}:${from} -> ${spec}`);
    }
    const open = html
      .slice(el.start, el.openEnd)
      .replace(/(\sdata-src\s*=\s*)(["']?)[^"'\s>]*\2/, (_, name, q) => `${name}${q}${path}:${spec}${q}`);
    const inner = html
      .slice(el.openEnd, el.contentEnd)
      .replace(new RegExp(`:${from}(\\s*)$`), (_, space) => `:${spec}${space}`);
    edits.push({ start: el.start, end: el.contentEnd, text: open + inner });
  }
  if (fix) {
    let text = html;
    for (const { start, end, text: note } of edits.reverse())
      text = text.slice(0, start) + note + text.slice(end);
    if (!dry && text !== html) writeFileSync(join(root, PAGE), text);
    out.push(
      `${moved} notes moved (${toCheck} of them to CHECK by reading), ${unplaced} could not be placed${dry ? " (dry run: nothing written)" : ""}`,
    );
  } else {
    out.push(`${checked} notes checked, ${problems} problems`);
  }
  console.log(out.join("\n"));
  return (fix ? unplaced : problems) === 0 ? 0 : 1;
}
if (COMMAND !== null) process.exitCode = refsCommand(COMMAND);

// ---- Scratch copies ------------------------------------------------------------------------------------------------

// A run of the command (above) makes no scratch folder.
const scratch = COMMAND === null ? mkdtempSync(join(tmpdir(), "x077-gcp-deployment-")) : "";
after(() => rmSync(scratch, { recursive: true, force: true }));

/** pageProblems(ROOT), and every file it read (and every folder it listed), learnt from that run. */
let realProblems = null;
const guarded = new Set(["deploy/README.md"]); // the file of a mutation's note; the rest is learnt from the run
function problemsOfPage() {
  realProblems ??= pageProblems(ROOT, { record: guarded });
  return realProblems;
}
function guardedFiles() {
  problemsOfPage();
  return guarded;
}
let copies = 0;
/** A temporary root with a copy of every file pageProblems reads, then `files` written over it. */
function scratchCopy(files = {}) {
  copies += 1;
  const dir = join(scratch, `copy-${copies}`);
  const copy = (path) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    copyFileSync(join(ROOT, path), join(dir, path));
  };
  for (const path of guardedFiles()) {
    if (path.split("/").includes("..")) continue;
    if (path.endsWith("/")) {
      const folder = path.slice(0, -1);
      mkdirSync(join(dir, folder), { recursive: true });
      for (const name of readdirSync(join(ROOT, folder))) {
        if (statSync(join(ROOT, folder, name)).isFile()) copy(`${folder}/${name}`);
      }
    } else if (existsSync(join(ROOT, path))) {
      if (statSync(join(ROOT, path)).isFile()) copy(path);
      else mkdirSync(join(dir, path), { recursive: true });
    }
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

// ---- bash: stand-ins, rendered templates, readers ------------------------------------------------------------------

/** A program as found in /usr/bin or /bin at test start (never PATH: the tests set their own). */
function system(name) {
  for (const folder of ["/usr/bin", "/bin"]) {
    const path = join(folder, name);
    if (existsSync(path) && statSync(path).isFile()) return path;
  }
  throw new Error(
    `${name} is not in /usr/bin or /bin (this test needs git, bash, awk, coreutils and util-linux's script)`,
  );
}
let stubs = null;
/**
 * A folder of stand-ins, the only PATH of the setter and the paste runs: each of the setter's programs, install, cat
 * and bash appends its name and argv (NUL-separated, one line per call) to $VELEXIS_TEST_LOG, then execs the real
 * program; sudo logs, refuses a call without -n, and runs the rest as the same user.
 */
function standIns() {
  if (stubs) return stubs;
  stubs = join(scratch, "bin");
  mkdirSync(stubs);
  const bash = system("bash");
  // One printf, so one write: the stand-ins of a pipeline (R4c's X-038 box) log at the same time.
  const logLine = (name) =>
    `printf "%s$(for _ in "$@"; do printf '\\\\0%%s'; done)\\n" ${name} "$@" >>"$VELEXIS_TEST_LOG"`;
  for (const name of [...SETTER_PROGRAMS, "install", "cat", "bash", "sh"]) {
    writeFileSync(
      join(stubs, name),
      [`#!${bash}`, logLine(name), `exec ${system(name)} "$@"`, ""].join("\n"),
    );
    chmodSync(join(stubs, name), 0o755);
  }
  writeFileSync(
    join(stubs, "sudo"),
    [
      `#!${bash}`,
      logLine("sudo"),
      '[ "${1:-}" = -n ] || { echo "stand-in sudo: called without -n" >&2; exit 97; }',
      "shift",
      'exec "$@"',
      "",
    ].join("\n"),
  );
  chmodSync(join(stubs, "sudo"), 0o755);
  // clear: logs, and prints a marker in place of the terminal's escape codes (R4c).
  writeFileSync(
    join(stubs, "clear"),
    [`#!${bash}`, logLine("clear"), "echo VELEXIS-SCREEN-CLEARED", ""].join("\n"),
  );
  chmodSync(join(stubs, "clear"), 0o755);
  // The X-038 box (R4c): age adds the identity it reads on stdin to $VELEXIS_TEST_AGE_IDENTITY and prints one
  // shipped line; zstdcat and jq pass their input on; grep and head are the real ones. The console password box
  // (R4c): chpasswd adds its stdin to $VELEXIS_TEST_CHPASSWD. stty is the real one, and so is sleep, which keeps a
  // read-before-clear box running while R4c types ahead.
  const cat = system("cat");
  const standIn = (name, body) => {
    writeFileSync(join(stubs, name), [`#!${bash}`, logLine(name), ...body, ""].join("\n"));
    chmodSync(join(stubs, name), 0o755);
  };
  standIn("age", [
    `${cat} >>"$VELEXIS_TEST_AGE_IDENTITY"`,
    `echo '{"cat":"ssh","msg":"Accepted publickey for velexis-test"}'`,
  ]);
  standIn("chpasswd", [`${cat} >>"$VELEXIS_TEST_CHPASSWD"`]);
  for (const name of ["zstdcat", "jq"]) standIn(name, [`exec ${cat}`]);
  for (const name of ["grep", "head", "stty", "sleep"]) standIn(name, [`exec ${system(name)} "$@"`]);
  return stubs;
}
/** The calls a run logged: [[program, ...argv]]. */
const callsOf = (log) =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\0"));

/** Copies of the 13 templates in etc, @@NAME@@ -> generated-NAME, mode 0600 (as provisioning writes them). */
function renderTemplates(etc) {
  mkdirSync(etc, { recursive: true });
  for (const name of readdirSync(join(ROOT, ENV_DIR)).filter((n) => n.endsWith(".env.example"))) {
    const file = join(etc, name.replace(/\.example$/, ""));
    writeFileSync(
      file,
      readFileSync(join(ROOT, ENV_DIR, name), "utf8").replace(/@@([A-Z][A-Z0-9_]*)@@/g, "generated-$1"),
    );
    chmodSync(file, 0o600);
  }
  return etc;
}

/** systemd's EnvironmentFile= reader as bash: deploy.sh's placeholder_names, made to print every NAME\tvalue. */
function systemdPrinter() {
  const fn = bashFunction(readFileSync(join(ROOT, DEPLOY_SH), "utf8"), "placeholder_names");
  const only =
    /if \(key ~ (\/\^\[A-Za-z_\]\[A-Za-z0-9_\]\*\$\/) && index\(value, "CHANGE_ME"\) && !\(key in seen\)\) \{ seen\[key\] = 1; print key \}/;
  if (!only.test(fn)) {
    throw new Error(
      `${DEPLOY_SH}'s placeholder_names has no line "if (key ~ … && index(value, "CHANGE_ME") …) { … print key }" for this test to replace`,
    );
  }
  return fn
    .replace(/^placeholder_names\(\)/, "velexis_env_values()")
    .replace(only, 'if (key ~ $1) print key "\\t" value');
}
/** NAME -> value of an env file, as systemd 255 reads it (the last assignment wins). */
function systemdValues(file) {
  const r = spawnSync(system("bash"), ["-c", `${systemdPrinter()}\nvelexis_env_values "$1"`, "_", file], {
    encoding: "utf8",
    timeout: CHILD_TIMEOUT,
  });
  assert.equal(r.status, 0, r.stderr);
  const out = new Map();
  for (const line of r.stdout.split("\n").filter(Boolean)) {
    const tab = line.indexOf("\t");
    out.set(line.slice(0, tab), line.slice(tab + 1));
  }
  return out;
}
/** NAME -> value of an env file, as bash reads it with `set -a; . file`. */
function bashValues(file, names) {
  const r = spawnSync(
    system("bash"),
    [
      "-c",
      'set -a; . "$1"; shift; for n in "$@"; do printf "%s\\0%s\\0" "$n" "${!n-}"; done',
      "_",
      file,
      ...names,
    ],
    { encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL: "C" }, timeout: CHILD_TIMEOUT },
  );
  assert.equal(r.status, 0, r.stderr);
  const parts = r.stdout.split("\0");
  const out = new Map();
  for (let i = 0; i + 1 < parts.length; i += 2) out.set(parts[i], parts[i + 1]);
  return out;
}

// ---- The page under test ------------------------------------------------------------------------------------------

const PAGE_HTML = readFileSync(join(ROOT, PAGE), "utf8");
const THE_PAGE = parsePage(PAGE_HTML);
const SETTER = setterOf(THE_PAGE);
const logicOf = (page) => page.inner(page.scriptById.get("guide-logic"));
let theLogic = null;
const logic = () => (theLogic ??= loadLogic(logicOf(THE_PAGE)));
let setterPath = null;
const setterFile = () => {
  if (setterPath === null) {
    setterPath = join(scratch, "velexis-setenv.sh");
    writeFileSync(setterPath, SETTER);
  }
  return setterPath;
};

// ---- Tests: the page as it stands ---------------------------------------------------------------------------------

describe("the Google Cloud deployment guide as it stands", () => {
  const only = (items, extra = () => true) =>
    problemsOfPage()
      .filter((p) => items.includes(p.item) && extra(p))
      .map(format);
  const AC5_S11 = (p) => /STRIPE_|FEATURE_|_LIVE|AIRLINE_CARD_ENABLED|live value/.test(p.message);

  it("[X-077 AC1] is one of the two files of its folder (with X-078's gcp-minimal.html) and works offline: the head and CSP of the demo page, nothing loaded, nothing stored, no injected code, only allowed links, its three scripts (S1-S7)", () => {
    assert.deepEqual(only(["S1", "S2", "S3", "S4", "S5", "S6", "S7"]), []);
  });

  it("[X-077 AC2] agrees with the repository: controls, fills, ticks, steps, groups, provisioning lines, commands and units, the Caddyfile's sites, the monitors, the allow-list, the code's patterns and the e-mail rule (S8-S10, S13-S20)", () => {
    assert.deepEqual(only(["S8", "S9", "S10", "S13", "S14", "S15", "S16", "S17", "S18", "S19", "S20"]), []);
  });

  it("[X-077 AC2] derives the six A records of the plan with the default labels", () => {
    const G = logic();
    for (const mode of MODES) {
      assert.deepEqual(plain(G.derive(SAMPLE, mode).DNS_RECORDS.map((r) => r.name)), DNS_NAMES);
    }
  });

  it("[X-077 AC3] sets only template lines and the two names of the append list, and every paste block has the setter's shape with history off and on (S11, S26, S27)", () => {
    assert.deepEqual(
      only(["S11", "S26", "S27"], (p) => p.item !== "S11" || !AC5_S11(p)),
      [],
    );
  });

  it("[X-077 AC4] exports and imports exactly the non-secret fields; no password control among them (S21)", () => {
    assert.deepEqual(only(["S21"]), []);
  });

  it("[X-077 AC5] has no live section and no PKFare credential field, says so, and keeps the platform's STRIPE_* empty and every FEATURE_* false (S11, S24)", () => {
    assert.deepEqual(
      only(["S24", "S11"], (p) => p.item === "S24" || AC5_S11(p)),
      [],
    );
  });

  it("[X-077 AC6] cites existing paths and lines, marks vendor facts, and holds no real-looking value, no foreign domain, address or e-mail, and no Node.js major (S12, S22, S23, S25)", () => {
    assert.deepEqual(only(["S12", "S22", "S23", "S25"]), []);
  });

  it("[X-077 AC2] every problem names one of the items S1 to S27", () => {
    const items = new Set(Array.from({ length: 27 }, (_, i) => `S${i + 1}`));
    assert.deepEqual(
      problemsOfPage()
        .filter((p) => !items.has(p.item))
        .map(format),
      [],
    );
  });
});

// ---- Tests: the logic -----------------------------------------------------------------------------------------------

describe("the page's logic in node:vm", () => {
  it("[X-077 AC2] R1: loads with an empty global object and validates the samples in both modes; every example passes its pattern", () => {
    const G = logic();
    for (const name of [
      "derive",
      "validate",
      "missing",
      "envToken",
      "userinfo",
      "shQuote",
      "fileBoxes",
      "textOf",
      "pasteText",
      "exportState",
      "importState",
    ]) {
      assert.equal(typeof G[name], "function", name);
    }
    assert.deepEqual(
      sorted(Object.keys(SAMPLE)),
      sorted(G.INPUTS.map((i) => i.id)),
      "SAMPLE fills every input",
    );
    for (const mode of MODES) {
      for (const [name, sample] of [
        ["SAMPLE", SAMPLE],
        ["SAMPLE_LABELS", SAMPLE_LABELS],
        ["SAMPLE_MIN", sampleMin(G)],
      ]) {
        const { errors } = G.validate(sample, mode);
        assert.deepEqual(plain(errors), {}, `${name} in ${mode}`);
        assert.deepEqual(plain(G.missing(sample, mode)), [], `${name} misses nothing in ${mode}`);
      }
    }
    for (const input of G.INPUTS) {
      assert.ok(input.pattern.test(input.example), `the example of ${input.id} passes its pattern`);
      assert.deepEqual(realLooking(String(input.example)), [], `the example of ${input.id} looks fake`);
    }
  });

  it("[X-077 AC3] R2: the file-writing boxes of both modes write each block's names between the value delimiters and show no secret when masked", () => {
    const G = logic();
    for (const mode of MODES) {
      const boxes = G.fileBoxes(SAMPLE, mode, SETTER);
      assert.deepEqual(plain(boxes.map((b) => b.id)), plain(G.FILE_BOX_IDS));
      for (const box of boxes) {
        assert.deepEqual(
          plain(box.segments.filter((s) => s.missing !== undefined).map((s) => s.missing)),
          [],
          `${box.id} is unlocked`,
        );
        const masked = G.textOf(box.segments, { reveal: false });
        for (const [id, secret] of Object.entries(SECRETS)) {
          for (const form of [secret, G.userinfo(secret), G.envToken(secret)]) {
            assert.ok(!masked.includes(form), `the masked ${box.id} shows ${id}`);
          }
        }
        assert.equal(
          masked.split(G.MASK).length - 1,
          box.segments.filter((s) => s.secret !== undefined).length,
        );
        if (box.kind !== "env") continue;
        const lines = G.textOf(box.segments, { reveal: true }).split("\n");
        const start = lines.findIndex((l) => l.startsWith("sudo") && l.endsWith("<<'VELEXIS_END_OF_VALUES'"));
        const end = lines.indexOf("VELEXIS_END_OF_VALUES");
        const names = lines.slice(start + 1, end).map((l) => l.slice(0, l.indexOf("=")));
        assert.deepEqual(names, [...G.ENV_BLOCKS.find((b) => b.id === box.id).names], box.id);
      }
    }
  });

  it("[X-077 AC4] R5: exports the eight keys and the non-secret values only, imports them back, and refuses every wrong file of §3.7 with one message and no values", () => {
    const G = logic();
    const context = CONTEXTS.get(G);
    const protoNames = () => [
      Object.getOwnPropertyNames(Object.prototype).join(),
      vm.runInContext("Object.getOwnPropertyNames(Object.prototype).join()", context),
    ];
    const before = protoNames();
    const progress = { rehearsal: ["shell.admin-key", "env.sudo"], production: ["vm.rehearsal-gone"] };
    const text = G.exportState(SAMPLE, "production", progress, {
      writtenFor: G.WRITTEN_FOR,
      exportedAt: "2027-01-04T09:12:00.000Z",
    });
    const data = JSON.parse(text);
    assert.deepEqual(
      sorted(Object.keys(data)),
      sorted(["format", "version", "page", "writtenFor", "exportedAt", "mode", "values", "progress"]),
    );
    assert.equal(data.format, "velexis-gcp-deployment-inputs");
    assert.equal(data.version, 1);
    assert.equal(data.page, PAGE);
    const nonSecret = G.INPUTS.filter((i) => !SECRET_FIELDS.includes(i.id));
    assert.deepEqual(sorted(Object.keys(data.values)), sorted(nonSecret.map((i) => i.id)));
    for (const [id, secret] of Object.entries(SECRETS)) {
      for (const form of [secret, G.userinfo(secret), G.envToken(secret)])
        assert.ok(!text.includes(form), id);
    }
    const back = G.importState(text);
    assert.equal(back.ok, true, back.error);
    assert.equal(back.mode, "production");
    assert.deepEqual(plain(back.progress), progress);
    assert.deepEqual(plain(back.warnings), []);
    const normal = G.normalize(SAMPLE);
    assert.deepEqual(plain(back.values), Object.fromEntries(nonSecret.map((i) => [i.id, normal[i.id]])));

    const file = (change) => JSON.stringify({ ...data, ...change });
    const secretValue = SECRETS.SMTP_PASSWORD;
    const long = G.INPUTS.find((i) => i.id === "GCP_PROJECT_ID");
    for (const [what, wrong, message] of [
      [
        "an unknown field",
        file({ values: { ...data.values, NO_SUCH_FIELD: "x" } }),
        /field this page does not have/,
      ],
      [
        "__proto__",
        file({}).replace('"values":{', '"values":{"__proto__":"x",'),
        /field this page does not have/,
      ],
      [
        "a secret field",
        file({ values: { ...data.values, SMTP_PASSWORD: secretValue } }),
        /never imports secrets/,
      ],
      ["another format", file({ format: "something-else" }), /not a settings file of this page/],
      ["version 2", file({ version: 2 }), /version is not 1/],
      ["another mode", file({ mode: "staging" }), /neither rehearsal nor production/],
      ["a value that is no text", file({ values: { ...data.values, GCP_PROJECT_ID: 7 } }), /is not text/],
      [
        "a value too long",
        file({ values: { ...data.values, GCP_PROJECT_ID: "a".repeat(long.maxLength + 1) } }),
        /longer than/,
      ],
      ["a file over 256 KiB", `${file({})}${" ".repeat(256 * 1024)}`, /larger than 256 KiB/],
      [
        "an unknown tick",
        file({ progress: { rehearsal: ["no.such-tick"], production: [] } }),
        /unknown step/,
      ],
      ["a tick twice", file({ progress: { rehearsal: ["env.sudo", "env.sudo"], production: [] } }), /twice/],
      ["an unknown top-level entry", file({ extra: 1 }), /entry this page does not know/],
      ["values that are no object", file({ values: [] }), /values are not an object/],
      ["progress without both modes", file({ progress: { rehearsal: [] } }), /progress is not an object/],
      ["text that is no JSON", "{ not json", /not valid JSON/],
      ["null", "null", /does not hold a settings object/],
      ["an array", "[]", /does not hold a settings object/],
      ["a string", '"x"', /does not hold a settings object/],
      ["a number", "7", /does not hold a settings object/],
    ]) {
      const r = G.importState(wrong);
      assert.equal(r.ok, false, what);
      assert.match(r.error, message, what);
      assert.equal(r.values, undefined, `${what}: no values`);
      assert.ok(
        !r.error.includes(secretValue) && !r.error.includes("a".repeat(31)),
        `${what}: the message quotes no value`,
      );
    }
    // A file of the page of another commit imports, with one warning that names this page's commit.
    const other = G.importState(file({ writtenFor: "0000000" }));
    assert.equal(other.ok, true, other.error);
    assert.equal(other.warnings.length, 1);
    assert.match(other.warnings[0], /another commit/);
    assert.ok(other.warnings[0].includes(G.WRITTEN_FOR), "the warning names the page's commit");
    assert.deepEqual(plain(other.values), plain(back.values));
    assert.deepEqual(protoNames(), before, "Object.prototype unchanged in both realms");
  });

  it("[X-077 AC3] R6: envToken gives one token that systemd and bash read back as the value; CHANGE_ME, @@NAME@@ and control characters throw; userinfo decodes back", () => {
    const G = logic();
    // A fixed pseudo-random draw over letters, digits, the space and every printable punctuation character.
    const chars = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("");
    let seed = 77;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    const values = [
      ...chars,
      "",
      "'",
      '"',
      "\\",
      "$HOME",
      "`id`",
      "a'b\"c",
      "#x",
      " lead",
      "trail ",
      "%h%u",
      "\\n",
      "!!",
      "a=b",
      "${X}",
    ];
    for (let n = 0; n < 300; n += 1)
      values.push(Array.from({ length: next() % 41 }, () => chars[next() % chars.length]).join(""));
    const checked = values.filter((v) => !v.includes("CHANGE_ME") && !/@@[A-Z][^]*@@/.test(v));
    const work = join(scratch, "r6");
    mkdirSync(work);
    const file = join(work, "tokens.env");
    const names = checked.map((_, i) => `V${String(i).padStart(4, "0")}`);
    writeFileSync(file, checked.map((v, i) => `${names[i]}=${G.envToken(v)}\n`).join(""));
    const bySystemd = systemdValues(file);
    const byBash = bashValues(file, names);
    for (const [i, v] of checked.entries()) {
      assert.equal(bySystemd.get(names[i]), v, `systemd reads ${JSON.stringify(v)} as written`);
      assert.equal(byBash.get(names[i]), v, `bash reads ${JSON.stringify(v)} as written`);
      const encoded = G.userinfo(v);
      assert.match(encoded, /^[A-Za-z0-9._%-]*$/);
      assert.equal(decodeURIComponent(encoded), v);
    }
    for (const bad of ["x-CHANGE_ME-y", "a@@AB@@b", "a\u0001b", "tab\there", "line\nbreak", "caf\u00e9"]) {
      assert.throws(
        () => G.envToken(bad),
        /printable ASCII only|no @@NAME@@ placeholder|no CHANGE_ME/,
        JSON.stringify(bad),
      );
    }
    // shQuote: one shell word that bash reads back as the value.
    const r = spawnSync(
      system("bash"),
      ["-c", checked.map((v) => `printf '%s\\0' ${G.shQuote(v)}`).join("\n")],
      { encoding: "utf8", timeout: CHILD_TIMEOUT },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.split("\0").slice(0, -1), checked);
  });
});

// ---- Tests: the setter --------------------------------------------------------------------------------------------

/** A run of the setter (the text of #tpl-setenv) on rendered template copies, PATH = the logging stand-ins only. */
let setterRuns = 0;
function runSetter(fileName, input, { prepare, args } = {}) {
  setterRuns += 1;
  const dir = join(scratch, `setter-${setterRuns}`);
  const etc = renderTemplates(join(dir, "root", "etc", "velexis"));
  const target = join(etc, fileName);
  prepare?.(target, etc);
  const log = join(dir, "argv.log");
  writeFileSync(log, "");
  const snapshot = () => {
    if (!existsSync(target)) return null;
    const st = lstatSync(target);
    return {
      ino: st.ino,
      mode: st.mode & 0o7777,
      bytes: st.isFile() ? readFileSync(target, "latin1") : null,
    };
  };
  const before = snapshot();
  const r = spawnSync(system("bash"), [setterFile(), ...(args ?? [target])], {
    input,
    encoding: "utf8",
    env: { PATH: standIns(), VELEXIS_TEST_LOG: log, LC_ALL: "C", HOME: dir },
    timeout: CHILD_TIMEOUT,
  });
  const leftovers = readdirSync(etc).filter((name) => name.includes(".setenv."));
  const calls = callsOf(log);
  // §7.2 rule 8 in every run, refusals included: the setter starts only its programs.
  for (const [program] of calls)
    assert.ok(SETTER_PROGRAMS.includes(program), `the setter started ${program}`);
  return { ...r, target, etc, before, after: snapshot(), calls, leftovers };
}
/** Neither the output nor any started program's argv holds one of the values. */
function assertNoValue(r, values) {
  for (const v of values.filter((value) => value.length >= 3)) {
    assert.ok(
      !r.stdout.includes(v) && !r.stderr.includes(v),
      `the output holds the value ${JSON.stringify(v)}`,
    );
    assert.ok(
      !r.calls.some((call) => call.some((arg) => arg.includes(v))),
      `an argv holds the value ${JSON.stringify(v)}`,
    );
  }
}
function assertRefused(r, message, values) {
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, message);
  assert.match(r.stderr, /nothing was written to /);
  assert.equal(r.stdout, "");
  assert.deepEqual(r.after, r.before, "the file is byte for byte, inode and mode as it was");
  assert.deepEqual(r.leftovers, [], "no temporary file is left");
  assertNoValue(r, values);
}
const WHO = () =>
  spawnSync(system("stat"), ["-c", "%U:%G", scratch], {
    encoding: "utf8",
    timeout: CHILD_TIMEOUT,
  }).stdout.trim() || "(unknown)";

describe("the setter (#tpl-setenv) on copies of the templates, with stand-ins first on PATH", () => {
  it("[X-077 AC3] R3: replaces only the named ^NAME= lines, appends VELEXIS_WAF_ENGINE to caddy.env, keeps 0600, prints names only, and a second run changes nothing", () => {
    const values = ["platform.example.org", "ota.example.org", "certs@example.net", "DetectionOnly"];
    const input = `PLATFORM_BASE_DOMAIN=${values[0]}\nSTOREFRONT_BASE_DOMAIN=${values[1]}\nACME_EMAIL=${values[2]}\nVELEXIS_WAF_ENGINE=${values[3]}\n`;
    const r = runSetter("caddy.env", input);
    assert.equal(r.status, 0, r.stderr);
    const old = r.before.bytes.split("\n");
    const now = r.after.bytes.split("\n");
    const want = old.map((line) =>
      line.startsWith("PLATFORM_BASE_DOMAIN=")
        ? `PLATFORM_BASE_DOMAIN=${values[0]}`
        : line.startsWith("STOREFRONT_BASE_DOMAIN=")
          ? `STOREFRONT_BASE_DOMAIN=${values[1]}`
          : line.startsWith("ACME_EMAIL=")
            ? `ACME_EMAIL=${values[2]}`
            : line,
    );
    want.splice(want.length - 1, 0, `VELEXIS_WAF_ENGINE=${values[3]}`);
    assert.deepEqual(now, want, "only the three lines changed, the WAF line added at the end");
    assert.equal(r.after.mode, 0o600);
    assert.deepEqual(r.leftovers, []);
    const target = r.target;
    assert.equal(
      r.stdout,
      [
        `velexis-setenv: ${target}: changed: PLATFORM_BASE_DOMAIN STOREFRONT_BASE_DOMAIN ACME_EMAIL`,
        `velexis-setenv: ${target}: added: VELEXIS_WAF_ENGINE`,
        `velexis-setenv: ${target} is ${WHO()} 600`,
        "",
      ].join("\n"),
    );
    assertNoValue(r, values);
    for (const [program] of r.calls)
      assert.ok(SETTER_PROGRAMS.includes(program), `the setter started ${program}`);
    assert.ok(
      r.calls.some(([program]) => program === "mv"),
      "the new file was renamed over the old one",
    );
    // §7.2 rule 6: the temporary file is made in the file's own folder, then renamed over the file.
    assert.deepEqual(
      r.calls.filter(([program]) => program === "mktemp"),
      [["mktemp", "--", join(r.etc, ".caddy.env.setenv.XXXXXX")]],
      "mktemp makes the temporary file beside the file",
    );
    // The same values again: nothing to change, nothing written.
    const again = runSetter("caddy.env", input, {
      prepare: (file) => writeFileSync(file, r.after.bytes, "latin1"),
    });
    assert.equal(again.status, 0, again.stderr);
    assert.match(
      again.stdout,
      /nothing to change \(unchanged: PLATFORM_BASE_DOMAIN STOREFRONT_BASE_DOMAIN ACME_EMAIL VELEXIS_WAF_ENGINE\)/,
    );
    assert.deepEqual(again.after, again.before);
    assert.ok(!again.calls.some(([program]) => program === "mv"));
  });

  it("[X-077 AC3] R3: appends SECURITY_LOG_LOCK_DAYS to backup.env only, and refuses each append name in the other file", () => {
    const r = runSetter(
      "backup.env",
      "RCLONE_REMOTE=offsite:velexis-backups-test\nSECURITY_LOG_LOCK_DAYS=366\n",
    );
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.after.bytes.endsWith("\nSECURITY_LOG_LOCK_DAYS=366\n"), "added at the end");
    assert.ok(r.after.bytes.includes("\nRCLONE_REMOTE=offsite:velexis-backups-test\n"));
    assert.match(r.stdout, /added: SECURITY_LOG_LOCK_DAYS\n/);
    assertRefused(
      runSetter("backup.env", "VELEXIS_WAF_ENGINE=On\n"),
      /input line 1: VELEXIS_WAF_ENGINE is not a line of backup\.env \(unknown name\)/,
      [],
    );
    assertRefused(
      runSetter("caddy.env", "SECURITY_LOG_LOCK_DAYS=366\n"),
      /input line 1: SECURITY_LOG_LOCK_DAYS is not a line of caddy\.env \(unknown name\)/,
      [],
    );
    assertRefused(
      runSetter("alert.env", "VELEXIS_WAF_ENGINE=On\n"),
      /VELEXIS_WAF_ENGINE is not a line of alert\.env/,
      [],
    );
  });

  it("[X-077 AC3] R3: refuses a line that is not NAME=value, a @@NAME@@ value, CHANGE_ME, a generated or unknown name, an indented or second assignment, an unquoted blank, and leaves the file as it was", () => {
    const secret = ["refused", "secret", "value"].join("-");
    for (const [file, input, message, prepare] of [
      ["caddy.env", "lower=x\n", /input line 1 is not NAME=value/],
      ["caddy.env", ` ACME_EMAIL=${secret}\n`, /input line 1 is not NAME=value/],
      ["caddy.env", `ACME_EMAIL ${secret}\n`, /input line 1 is not NAME=value/],
      ["caddy.env", `ACME_EMAIL = ${secret}\n`, /input line 1 is not NAME=value/],
      ["caddy.env", "ACME_EMAIL\n", /input line 1 is not NAME=value/],
      [
        "caddy.env",
        `ACME_EMAIL=${secret}@@AB@@\n`,
        /input line 1: the value of ACME_EMAIL holds a @@NAME@@ placeholder/,
      ],
      [
        "alert.env",
        `ALERT_SMTP_PASSWORD=${secret}CHANGE_ME\n`,
        /input line 1: the value of ALERT_SMTP_PASSWORD holds CHANGE_ME/,
      ],
      [
        "platform-backend.env",
        `DATABASE_URL=postgres://${secret}\n`,
        /input line 1: DATABASE_URL is generated by provision-vm\.sh/,
      ],
      [
        "ota-admin.env",
        `OTA_ADMIN_SERVICE_KEY=${secret}\n`,
        /OTA_ADMIN_SERVICE_KEY is generated by provision-vm\.sh/,
      ],
      [
        "platform-backend.env",
        `NOT_IN_TEMPLATE=${secret}\n`,
        /input line 1: NOT_IN_TEMPLATE is not a line of platform-backend\.env \(unknown name\)/,
      ],
      [
        "caddy.env",
        `ACME_EMAIL=${secret}\n`,
        /input line 1: caddy\.env assigns ACME_EMAIL on a line that is not NAME= at column 0/,
        (target) => writeFileSync(target, `${readFileSync(target, "utf8")}  ACME_EMAIL=other@example.net\n`),
      ],
      [
        "caddy.env",
        `ACME_EMAIL=${secret}\n`,
        /input line 1: caddy\.env assigns ACME_EMAIL on a line that is not NAME= at column 0/,
        (target) => writeFileSync(target, `${readFileSync(target, "utf8")}ACME_EMAIL = other@example.net\n`),
      ],
      [
        "caddy.env",
        `ACME_EMAIL=${secret}\n`,
        /input line 1: ACME_EMAIL is set on 2 lines of caddy\.env/,
        (target) => writeFileSync(target, `${readFileSync(target, "utf8")}ACME_EMAIL=other@example.net\n`),
      ],
      [
        "platform-backend.env",
        `MAIL_FROM=Velexis <${secret}@example.net>\n`,
        /input line 1: the value of MAIL_FROM is not one plain/,
      ],
      ["platform-backend.env", `MAIL_FROM="a"${secret}"\n`, /the value of MAIL_FROM is not one plain/],
      ["platform-backend.env", `MAIL_FROM='a'${secret}'\n`, /the value of MAIL_FROM is not one plain/],
      ["platform-backend.env", `MAIL_FROM="${secret}$HOME"\n`, /the value of MAIL_FROM is not one plain/],
      [
        "caddy.env",
        `ACME_EMAIL=${secret}\u0001\n`,
        /the value of ACME_EMAIL holds a character that is not printable ASCII/,
      ],
      [
        "caddy.env",
        `ACME_EMAIL=${secret}\nACME_EMAIL=${secret}\n`,
        /input line 2: ACME_EMAIL is given twice/,
      ],
      [
        "caddy.env",
        `PLATFORM_BASE_DOMAIN=platform.example.org\nACME_EMAIL=${secret}@@AB@@\n`,
        /input line 2: the value of ACME_EMAIL holds a @@NAME@@/,
      ],
      ["caddy.env", "\n\n", /no NAME=value line on stdin/],
    ]) {
      const r = runSetter(file, input, { prepare });
      assertRefused(r, message, [secret]);
    }
    // A refusal names the line and the name, never the value; every problem of the input is named at once.
    const many = runSetter(
      "caddy.env",
      `lower=${secret}\nACME_EMAIL=${secret}CHANGE_ME\nNO_SUCH=${secret}\n`,
    );
    assertRefused(
      many,
      /input line 1 is not NAME=value\nvelexis-setenv: input line 2: the value of ACME_EMAIL holds CHANGE_ME, which velexis-deploy refuses\nvelexis-setenv: input line 3: NO_SUCH is not a line of caddy\.env/,
      [secret],
    );
  });

  it("[X-077 AC3] R3: refuses a symbolic link, a file that is no *.env, a missing file and a call without a file", () => {
    const link = runSetter("caddy.env", "ACME_EMAIL=certs@example.net\n", {
      prepare: (target, etc) => {
        const real = join(etc, "real-caddy.env");
        copyFileSync(target, real);
        rmSync(target);
        symlinkSync(real, target);
      },
    });
    assert.equal(link.status, 1);
    assert.match(link.stderr, /caddy\.env is not a regular file/);
    assert.ok(lstatSync(link.target).isSymbolicLink());
    assert.deepEqual(link.leftovers, []);
    const other = runSetter("caddy.env", "ACME_EMAIL=certs@example.net\n", {
      args: [join(scratch, "no-such-dir", "caddy.env.bak")],
    });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /is not an env file \(\*\.env\)/);
    const missing = runSetter("caddy.env", "ACME_EMAIL=certs@example.net\n", {
      args: [join(scratch, "no-such-dir", "caddy.env")],
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /is not a regular file/);
    const none = runSetter("caddy.env", "ACME_EMAIL=certs@example.net\n", { args: [] });
    assert.equal(none.status, 1);
    assert.match(none.stderr, /usage: sudo -n bash ~\/velexis-setenv\.sh/);
    for (const r of [other, missing, none]) assert.deepEqual(r.after, r.before);
  });

  it("[X-077 AC3] R3: takes the three token forms, drops a trailing CR, skips blank lines, keeps the file's mode and a missing final line break", () => {
    const quoted = "'Velexis <no-reply@example.net>'";
    const escaped = '"It\\"s \\$x \\`y\\` \\\\ <no-reply@example.net>"';
    const r = runSetter(
      "platform-backend.env",
      `\nMAIL_FROM=${quoted}\r\n\nOPS_ALERT_EMAIL=ops@example.net\r\n`,
      {
        prepare: (target) => chmodSync(target, 0o640),
      },
    );
    assert.equal(r.status, 0, r.stderr);
    const lines = r.after.bytes.split("\n");
    assert.ok(
      lines.includes(`MAIL_FROM=${quoted}`) && lines.includes("OPS_ALERT_EMAIL=ops@example.net"),
      "CR dropped, quotes kept",
    );
    assert.ok(!r.after.bytes.includes("\r"));
    assert.equal(r.after.mode, 0o640, "the mode is the file's own, kept");
    assert.match(r.stdout, / 640\n$/);
    const d = runSetter("ota-backend.env", `MAIL_FROM=${escaped}\n`);
    assert.equal(d.status, 0, d.stderr);
    assert.equal(systemdValues(d.target).get("MAIL_FROM"), 'It"s $x `y` \\ <no-reply@example.net>');
    // No final line break: kept when a line changes, added when a line is appended.
    const noBreak = (target) => writeFileSync(target, readFileSync(target, "utf8").replace(/\n$/, ""));
    const kept = runSetter("ota-admin.env", "PUBLIC_PORTAL_URL=https://platform.example.org\n", {
      prepare: noBreak,
    });
    assert.equal(kept.status, 0, kept.stderr);
    assert.ok(
      !kept.after.bytes.endsWith("\n") &&
        kept.after.bytes.split("\n").length === kept.before.bytes.split("\n").length,
    );
    const added = runSetter("caddy.env", "VELEXIS_WAF_ENGINE=On\n", { prepare: noBreak });
    assert.equal(added.status, 0, added.stderr);
    assert.ok(added.after.bytes.endsWith(`${added.before.bytes}\nVELEXIS_WAF_ENGINE=On\n`));
  });
});

// ---- Tests: the paste blocks ----------------------------------------------------------------------------------------

/** A scratch VM: rendered templates in <root>/etc/velexis, its backup folder, a home. */
function scratchVm(name) {
  const work = join(scratch, name);
  const root = join(work, "root");
  const etc = renderTemplates(join(root, "etc", "velexis"));
  mkdirSync(join(etc, "backup"), { mode: 0o700 });
  const home = join(work, "home");
  mkdirSync(home);
  const log = join(work, "argv.log");
  writeFileSync(log, "");
  return { work, root, etc, home, log, histfile: join(home, ".bash_history") };
}
/** A box's text as pasted on the scratch VM: /etc/velexis/ moved under its root, the setter left as it is. */
const onScratch = (box, machine) =>
  box.segments
    .map((s) => (s.setter ? s.text : s.text.replaceAll("/etc/velexis/", `${machine.etc}/`)))
    .join("");
/** Every value the boxes write, per file, in page order (a later block wins). */
function expectedValues(G, boxes, mode) {
  const out = {};
  for (const box of boxes.filter((b) => b.kind === "env")) {
    const block = G.ENV_BLOCKS.find((b) => b.id === box.id);
    Object.assign((out[block.file] ??= {}), block.values(SAMPLE, mode));
  }
  return out;
}
/** Every sample value a paste must keep out of history and argv (secrets and every value of six or more characters). */
function pastedValues(expected) {
  const out = new Set(Object.values(SECRETS));
  for (const values of Object.values(expected))
    for (const v of Object.values(values)) if (v.length >= 6) out.add(v);
  return [...out];
}
const historyLines = (file) =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];

describe("the paste blocks in an interactive bash", () => {
  for (const mode of MODES) {
    it(`[X-077 AC3] R4a (${mode}): every box that writes under /etc/velexis/, pasted as one piped stream, writes every value as systemd and bash read it, 0600, with values on stdin only and history off around them`, () => {
      const G = logic();
      const machine = scratchVm(`paste-${mode}`);
      const boxes = G.fileBoxes(SAMPLE, mode, SETTER).filter((b) => b.target.startsWith("/etc/velexis/"));
      assert.equal(boxes.at(-1).id, "env-waf-on", "the WAF block is pasted last");
      const input = `${boxes.map((b) => `${onScratch(b, machine)}\n`).join("")}history >"$HOME/history.out"\nexit\n`;
      const r = spawnSync(system("bash"), ["--norc", "--noprofile", "-i"], {
        input,
        encoding: "utf8",
        timeout: 60000,
        env: {
          HOME: machine.home,
          HISTFILE: machine.histfile,
          HISTSIZE: "1000",
          PATH: standIns(),
          TERM: "dumb",
          LC_ALL: "C",
          PS1: "$ ",
          VELEXIS_TEST_LOG: machine.log,
        },
      });
      assert.equal(r.status, 0, r.stderr);
      // stderr also holds readline's echo of the pasted text (the setter's own source among it): only lines that start
      // with a refusal count. Every env box ends with the setter's "is <owner> 600" line on stdout.
      assert.doesNotMatch(
        r.stderr,
        /^(?:velexis-setenv: (?:input line|nothing was written|no NAME)|stand-in sudo|.*: command not found)/m,
      );
      const written = r.stdout.match(/^velexis-setenv: \S+ is \S+ 600$/gm) ?? [];
      assert.equal(written.length, boxes.filter((b) => b.kind === "env").length, r.stdout);
      // Every value, read back the way systemd reads the file, and bash for the files bash reads.
      const expected = expectedValues(G, boxes, mode);
      assert.equal(expected["caddy.env"].VELEXIS_WAF_ENGINE, "On");
      for (const [file, values] of Object.entries(expected)) {
        const path = join(machine.etc, file);
        const bySystemd = systemdValues(path);
        for (const [name, v] of Object.entries(values))
          assert.equal(bySystemd.get(name), v, `${file} ${name} (systemd)`);
        if (["alert.env", "backup.env", "caddy.env"].includes(file)) {
          const byBash = bashValues(path, Object.keys(values));
          for (const [name, v] of Object.entries(values))
            assert.equal(byBash.get(name), v, `${file} ${name} (bash)`);
        }
      }
      // The other files: the recipients and rclone.conf as §9 lists them.
      const backup = join(machine.etc, "backup");
      assert.equal(readFileSync(join(backup, "data-recipients.txt"), "utf8"), `${SAMPLE.AGE_DATA_PUBKEY}\n`);
      assert.equal(
        readFileSync(join(backup, "config-recipients.txt"), "utf8"),
        `${SAMPLE.AGE_CONFIG_PUBKEY}\n`,
      );
      assert.equal(
        readFileSync(join(backup, "rclone.conf"), "utf8"),
        [
          "[offsite]",
          "type = s3",
          "provider = Other",
          `access_key_id = ${SAMPLE.B2_KEY_ID}`,
          `secret_access_key = ${SAMPLE.B2_APPLICATION_KEY}`,
          `endpoint = https://${SAMPLE.B2_ENDPOINT}`,
          "region = eu-central-003",
          "no_check_bucket = true",
          "",
        ].join("\n"),
      );
      for (const path of [
        ...readdirSync(machine.etc)
          .filter((n) => n.endsWith(".env"))
          .map((n) => join(machine.etc, n)),
        ...readdirSync(backup).map((n) => join(backup, n)),
      ]) {
        assert.equal(statSync(path).mode & 0o777, 0o600, `${path} is 0600`);
      }
      // deploy.sh's env_problems: nothing missing, no CHANGE_ME left; and no line still holds example.com.
      const deploy = readFileSync(join(ROOT, DEPLOY_SH), "utf8");
      const problems = spawnSync(
        system("bash"),
        [
          "-c",
          `${bashFunction(deploy, "placeholder_names")}\n${bashFunction(deploy, "env_problems")}\nETC="$1"\nENV_MISSING=""\nENV_PLACEHOLDERS=""\nenv_problems "$2"\nprintf 'missing=%s\\nplaceholders=%s\\n' "$ENV_MISSING" "$ENV_PLACEHOLDERS"`,
          "_",
          machine.etc,
          join(ROOT, ENV_DIR),
        ],
        { encoding: "utf8", timeout: CHILD_TIMEOUT },
      );
      assert.equal(problems.stdout, "missing=\nplaceholders=\n", problems.stderr);
      for (const name of readdirSync(machine.etc).filter((n) => n.endsWith(".env"))) {
        const left = assignments(readFileSync(join(machine.etc, name), "utf8")).filter((l) =>
          l.value.includes("example.com"),
        );
        assert.deepEqual(
          left.map((l) => l.name),
          [],
          `${name} still holds example.com`,
        );
      }
      // egress.sh reads the relay from the three env: tokens and the bucket's hosts from rclone:backup.env.
      const egress = readFileSync(join(ROOT, EGRESS_SH), "utf8");
      const functions = [
        "valid_ipv4",
        "valid_ipv6",
        "valid_name",
        "host_kind",
        "env_value",
        "url_host",
        "env_token_host",
        "rclone_token_names",
      ]
        .map((name) => bashFunction(egress, name))
        .join("\n");
      const hosts = spawnSync(
        system("bash"),
        [
          "-c",
          `${functions}\nR="$1"; ETC="$R/etc/velexis"; TOKEN_NOTE=""; ENV_VALUE=""\nfor t in env:platform-backend.env:SMTP_URL env:ota-backend.env:SMTP_URL env:alert.env:ALERT_SMTP_URL; do printf '%s=%s\\n' "$t" "$(env_token_host "$t")"; done\nrclone_token_names rclone:backup.env`,
          "_",
          machine.root,
        ],
        { encoding: "utf8", timeout: CHILD_TIMEOUT },
      );
      const bucket = mode === "production" ? SAMPLE.B2_BUCKET : SAMPLE.B2_BUCKET_REHEARSAL;
      assert.equal(
        hosts.stdout,
        [
          `env:platform-backend.env:SMTP_URL=${SAMPLE.SMTP_HOST}`,
          `env:ota-backend.env:SMTP_URL=${SAMPLE.SMTP_HOST}`,
          `env:alert.env:ALERT_SMTP_URL=${SAMPLE.SMTP_HOST}`,
          SAMPLE.B2_ENDPOINT,
          `${bucket}.${SAMPLE.B2_ENDPOINT}`,
          "",
        ].join("\n"),
        hosts.stderr,
      );
      // History: only the lines typed while it was on; HISTFILE the same and exit.
      const typed = boxes.map((b) => onScratch(b, machine).split("\n")[0]);
      const openLines = boxes
        .filter((b) => !onScratch(b, machine).startsWith("set +o history\n"))
        .map((b) => onScratch(b, machine));
      assert.ok(
        openLines.every((text) => !text.includes("\n")),
        "a box without history games is one line",
      );
      const shown = readFileSync(join(machine.home, "history.out"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => line.replace(/^\s*\d+\s+/, ""));
      assert.deepEqual(shown, [...typed, 'history >"$HOME/history.out"']);
      assert.deepEqual(historyLines(machine.histfile), [...typed, 'history >"$HOME/history.out"', "exit"]);
      const values = pastedValues(expected).filter((v) => !openLines.some((line) => line.includes(v)));
      for (const text of [shown.join("\n"), historyLines(machine.histfile).join("\n")]) {
        for (const v of values) assert.ok(!text.includes(v), `history holds ${JSON.stringify(v)}`);
        assert.ok(!/VELEXIS_END_OF|^[A-Z_]+=/m.test(text), "history holds a heredoc line");
      }
      // Values only on stdin: no started program's argv holds one; sudo always with -n.
      const calls = callsOf(machine.log);
      for (const v of pastedValues(expected)) {
        assert.ok(
          !calls.some((call) => call.some((arg) => arg.includes(v))),
          `an argv holds ${JSON.stringify(v)}`,
        );
      }
      const sudo = calls.filter(([program]) => program === "sudo");
      assert.equal(sudo.length, boxes.length, "one sudo per box");
      assert.ok(sudo.every((call) => call[1] === "-n"));
      const programs = new Set(calls.map(([program]) => program));
      assert.deepEqual(
        [...programs].filter((p) => ![...SETTER_PROGRAMS, "sudo", "bash", "cat", "install"].includes(p)),
        [],
      );
    });
  }

  it("[X-077 AC3] R4b: the alert box as one bracketed paste in a pseudo-terminal, then Enter: every value as written, HISTFILE keeps the lines around it and none of it; and as Copy gives it (pasteText), pasted right after another box before that box's Enter, then one Enter: both run, and HISTFILE keeps none of its values; and the other way round, a plain box as Copy gives it pasted right after the alert box before the alert box's Enter, then one Enter: both run, the history is on again for the plain box, and HISTFILE keeps none of the values", () => {
    const G = logic();
    const machine = scratchVm("bracketed");
    const box = G.fileBoxes(SAMPLE, "rehearsal", SETTER).find((b) => b.id === "env-alert");
    const inputrc = join(machine.work, "inputrc");
    writeFileSync(inputrc, "set enable-bracketed-paste on\n");
    const input = `echo before\r\x1b[200~${onScratch(box, machine)}\n\x1b[201~\recho after\rexit\r`;
    const r = spawnSync(system("script"), ["-q", "-e", "-c", "bash --norc --noprofile -i", "/dev/null"], {
      input,
      encoding: "utf8",
      timeout: 30000,
      env: {
        HOME: machine.home,
        HISTFILE: machine.histfile,
        HISTSIZE: "1000",
        PATH: standIns(),
        SHELL: system("bash"),
        TERM: "xterm-256color",
        INPUTRC: inputrc,
        LC_ALL: "C",
        PS1: "$ ",
        VELEXIS_TEST_LOG: machine.log,
      },
    });
    assert.equal(r.status, 0, `${r.error ?? ""}${r.stderr}`);
    assert.match(r.stdout, /\bbefore\r?\n/);
    assert.match(r.stdout, /\bafter\r?\n/);
    const values = G.ENV_BLOCKS.find((b) => b.id === "env-alert").values(SAMPLE, "rehearsal");
    assert.equal(values.ALERT_SMTP_PASSWORD, SECRETS.SMTP_PASSWORD);
    const path = join(machine.etc, "alert.env");
    const bySystemd = systemdValues(path);
    const byBash = bashValues(path, Object.keys(values));
    for (const [name, v] of Object.entries(values)) {
      assert.equal(bySystemd.get(name), v, `${name} (systemd)`);
      assert.equal(byBash.get(name), v, `${name} (bash)`);
    }
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const history = historyLines(machine.histfile);
    assert.deepEqual(history, ["echo before", "set +o history", "echo after", "exit"]);
    const secrets = [
      SECRETS.SMTP_USER,
      SECRETS.SMTP_PASSWORD,
      G.envToken(SECRETS.SMTP_PASSWORD),
      "!!",
      "VELEXIS_END_OF",
    ];
    for (const v of secrets)
      assert.ok(!history.join("\n").includes(v), `HISTFILE holds ${JSON.stringify(v)}`);
    const calls = callsOf(machine.log);
    for (const v of [SECRETS.SMTP_USER, SECRETS.SMTP_PASSWORD, G.envToken(SECRETS.SMTP_PASSWORD)]) {
      assert.ok(!calls.some((call) => call.some((arg) => arg.includes(v))), "no argv holds a value");
    }
    assert.ok(
      calls.some(([program, flag, next]) => program === "sudo" && flag === "-n" && next === "bash"),
      "sudo -n bash ran the setter",
    );

    // A box pasted before Enter was pressed for the box before it (Copy gives no box a last line end): with Copy's
    // empty first line it starts on a line of its own, so its set +o history runs before its values (VER-17).
    const early = scratchVm("bracketed-early");
    const earlyInput = `echo before\r\x1b[200~echo first-box-ran\x1b[201~\x1b[200~${G.pasteText(onScratch(box, early))}\x1b[201~\recho after\rexit\r`;
    const e = spawnSync(system("script"), ["-q", "-e", "-c", "bash --norc --noprofile -i", "/dev/null"], {
      input: earlyInput,
      encoding: "utf8",
      timeout: 30000,
      env: {
        HOME: early.home,
        HISTFILE: early.histfile,
        HISTSIZE: "1000",
        PATH: standIns(),
        SHELL: system("bash"),
        TERM: "xterm-256color",
        INPUTRC: inputrc,
        LC_ALL: "C",
        PS1: "$ ",
        VELEXIS_TEST_LOG: early.log,
      },
    });
    assert.equal(e.status, 0, `${e.error ?? ""}${e.stderr}`);
    const earlyHistory = historyLines(early.histfile);
    for (const v of secrets)
      assert.ok(
        !earlyHistory.join("\n").includes(v),
        `HISTFILE holds ${JSON.stringify(v)} after an early paste`,
      );
    assert.deepEqual(earlyHistory, [
      "echo before",
      "echo first-box-ran",
      "set +o history",
      "echo after",
      "exit",
    ]);
    assert.match(e.stdout, /\bfirst-box-ran\r?\n/, "the box before it ran");
    const earlyPath = join(early.etc, "alert.env");
    const earlySystemd = systemdValues(earlyPath);
    for (const [name, v] of Object.entries(values))
      assert.equal(earlySystemd.get(name), v, `${name} (early paste)`);

    // The other way round (R6-2): a plain box pasted before Enter was pressed for the alert box. Copy's empty first
    // line keeps its first line off the alert box's last line (set -o history), so both run and the history is on
    // again for it. Its output (second-box-42) is not its own text, so the screen shows that it ran.
    const after = scratchVm("bracketed-after");
    const plain = G.pasteText("echo second-box-$((40 + 2))", "vm");
    assert.equal(
      plain,
      "\necho second-box-$((40 + 2))",
      "Copy gives a plain box for the VM an empty first line",
    );
    const afterInput = `echo before\r\x1b[200~${G.pasteText(onScratch(box, after), box.where)}\x1b[201~\x1b[200~${plain}\x1b[201~\recho after\rexit\r`;
    const a = spawnSync(system("script"), ["-q", "-e", "-c", "bash --norc --noprofile -i", "/dev/null"], {
      input: afterInput,
      encoding: "utf8",
      timeout: 30000,
      env: {
        HOME: after.home,
        HISTFILE: after.histfile,
        HISTSIZE: "1000",
        PATH: standIns(),
        SHELL: system("bash"),
        TERM: "xterm-256color",
        INPUTRC: inputrc,
        LC_ALL: "C",
        PS1: "$ ",
        VELEXIS_TEST_LOG: after.log,
      },
    });
    assert.equal(a.status, 0, `${a.error ?? ""}${a.stderr}`);
    const afterHistory = historyLines(after.histfile);
    for (const v of secrets)
      assert.ok(
        !afterHistory.join("\n").includes(v),
        `HISTFILE holds ${JSON.stringify(v)} after a box pasted before the alert box's Enter`,
      );
    assert.deepEqual(afterHistory, [
      "echo before",
      "set +o history",
      "echo second-box-$((40 + 2))",
      "echo after",
      "exit",
    ]);
    assert.match(a.stdout, /\bsecond-box-42\r?\n/, "the box pasted before the alert box's Enter ran");
    assert.doesNotMatch(a.stdout, /invalid option name/, "set -o history ran on a line of its own");
    const afterSystemd = systemdValues(join(after.etc, "alert.env"));
    for (const [name, v] of Object.entries(values))
      assert.equal(afterSystemd.get(name), v, `${name} (a box pasted before its Enter)`);
  });

  it("[X-077 AC3] R4c: in a pseudo-terminal, a box's last line stty -echo; …; read -rs -p '…' L; …; stty echo; clear takes its Enter from the keyboard after a bracketed paste and turns the echo on again, an Enter typed while the box still runs does not count, a box typed then runs none of it and is reported, and an env box pasted at its prompt as a terminal sends it there runs none of it, shows none of it, is reported, and runs once pasted again at the shell's prompt; the AIDE prompt keeps a line of words and drops the next box pasted at it; a key pasted before Enter on the restore box lands in its comment; a whole key file pasted at the prompt of each age-key box gives only its key line, with nothing left to run; so does a whole password-manager entry (a blank line, a title, CRLF ends, a CR, a note) at a restore box and the X-038 box, and a key file without its last line end, its Enter 1.5 s later; a 6000-character note after the key stays off the screen; the console password box takes a password with a second Enter, or three lines, or a note split by pauses, and leaves nothing; Ctrl-C at its second prompt, then the page's line for it, gives the history, the echo and an empty P1 back; in no history, no argv, not on the screen, no other file", async () => {
    const machine = scratchVm("prompts");
    const inputrc = join(machine.work, "inputrc");
    writeFileSync(inputrc, "set enable-bracketed-paste on\n");
    const clearLines = THE_PAGE.boxes
      .map((box) => box.text.split("\n").at(-1))
      .filter((line) => CLEAR_LINE.test(line));
    assert.ok(clearLines.length >= 3, `the boxes that read before they clear: ${clearLines.length}`);
    // The boxes that ask for an age private key: the two restore boxes and the X-038 decrypt.
    const ageBoxes = THE_PAGE.boxes.filter((box) =>
      /\bread -rs\b.*AGE-SECRET-KEY-1 line of velexis-|AGE-SECRET-KEY-1 line of velexis-.*\bread -rs\b/.test(
        box.text.split("\n").at(-1),
      ),
    );
    const restore = ageBoxes.find((box) => box.text.includes("velexis-config.key written"));
    const restoreData = ageBoxes.find((box) => box.text.includes("velexis-data.key written"));
    const decrypt = ageBoxes.find((box) => box.text.includes("age -d -i /dev/stdin"));
    assert.ok(restore && restoreData && decrypt, "the two restore boxes and the X-038 box");
    assert.equal(ageBoxes.length, 3, "the boxes that ask for an age private key");
    const consoleBox = THE_PAGE.boxes.find((box) =>
      box.text.split("\n").at(-1).includes("read -rs -p 'New console password: ' P1"),
    );
    assert.ok(consoleBox && consoleBox.text.split("<admin>").length === 2, "the console password box");
    const consoleText = consoleBox.text.replace("<admin>", SAMPLE.ADMIN_USER);
    const chpasswdIn = join(machine.work, "chpasswd.in");
    const restoreDir = join(machine.work, "restore");
    const restoreText = restore.text.replaceAll("/root/restore", restoreDir);
    const rebuildDir = join(machine.work, "rebuild");
    const onRebuild = (box) => box.text.replaceAll("/root/restore", rebuildDir);
    const entryDir = join(machine.work, "entry");
    const entryText = (box) => box.text.replaceAll("/root/restore", entryDir);
    const noeolDir = join(machine.work, "noeol");
    const onNoEol = (box) => box.text.replaceAll("/root/restore", noeolDir);
    const identity = join(machine.work, "age-identity");
    writeFileSync(join(machine.home, "security-2026-12-27T00.jsonl.zst.age"), "");
    // Set up (and check) everything before the session starts: nothing may throw between spawn and try.
    // The same note in two pieces, a pause of 0.6 s before each: neither pause reaches the timed read's second.
    const notePieces = ["console-", ["entry", "note"].join("-")];
    // A key file without its last line end; a key line, then a note of 6000 characters on one line.
    const noeolKeys = ["NOEOLCONFIG", "NOEOLDECRYPT"].map((name) =>
      ["AGE", "SECRET", "KEY", `1${name}`].join("-"),
    );
    const longKey = ["AGE", "SECRET", "KEY", "1LONGNOTE"].join("-");
    const longNote = ["long", "note", ""].join("-").repeat(600);
    // The alert box: pasted at a read-before-clear prompt as a terminal sends it there (bash has bracketed paste off
    // while a box runs: the lines come as typed lines), then again at the shell's prompt.
    const G = logic();
    const alertBox = G.fileBoxes(SAMPLE, "rehearsal", SETTER).find((b) => b.id === "env-alert");
    const alertText = onScratch(alertBox, machine);
    const alertSecrets = [SECRETS.SMTP_USER, SECRETS.SMTP_PASSWORD, G.envToken(SECRETS.SMTP_PASSWORD)];
    const setterRuns = () =>
      callsOf(machine.log).filter(
        ([program, ...argv]) => program === "sudo" && argv.some((arg) => arg.endsWith("velexis-setenv.sh")),
      ).length;
    // The AIDE prompt and the box after it.
    const whyBox = THE_PAGE.boxes.find((box) =>
      box.text.startsWith("read -r -p 'What you reviewed, and why: ' WHY"),
    );
    const rebaseline = THE_PAGE.boxes.find((box) => box.text.startsWith(': "${WHY:?'));
    assert.ok(whyBox && rebaseline, "the AIDE prompt and the re-baseline box");
    const words = ["a", "provisioning", "run"].join(" ");
    // The page's line for a Ctrl-C at a box's prompt: it unsets every variable the prompting boxes read into.
    const recovery = THE_PAGE.byTag("code")
      .map((e) => THE_PAGE.text(e))
      .filter((t) => /^stty echo; unset [A-Z0-9 ]+; set -o history; clear$/.test(t));
    assert.equal(recovery.length, 1, "the line for a Ctrl-C at a box's prompt");
    for (const name of ["K", "L", "P1", "P2", "X"])
      assert.ok(recovery[0].split(/[ ;]/).includes(name), `the line for a Ctrl-C unsets ${name}`);
    const child = spawn(system("script"), ["-q", "-e", "-c", "bash --norc --noprofile -i", "/dev/null"], {
      env: {
        HOME: machine.home,
        HISTFILE: machine.histfile,
        HISTSIZE: "1000",
        PATH: standIns(),
        SHELL: system("bash"),
        TERM: "xterm-256color",
        INPUTRC: inputrc,
        LC_ALL: "C",
        PS1: "$ ",
        VELEXIS_TEST_LOG: machine.log,
        VELEXIS_TEST_AGE_IDENTITY: identity,
        VELEXIS_TEST_CHPASSWD: chpasswdIn,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    const waiters = new Set();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data) => {
      out += data;
      for (const check of [...waiters]) check();
    });
    const closed = new Promise((resolve) => child.on("close", resolve));
    /** The offset of the first match of re in the output after `from`, once it is there (10 s at most). */
    const waitFor = (re, from = 0) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`no ${re} in the terminal: ${JSON.stringify(out.slice(from).slice(-600))}`));
        }, 10000);
        function check() {
          const at = out.slice(from).search(re);
          if (at < 0) return;
          clearTimeout(timer);
          waiters.delete(check);
          resolve(from + at);
        }
        waiters.add(check);
        check();
      });
    /** promise, or a failure after 10 s (so that a bash that does not exit cannot hold the run). */
    const within10s = (promise, what) => {
      let timer;
      const limit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what}: not within 10 s`)), 10000);
      });
      return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
    };
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const paste = (text) => `\x1b[200~${text}\x1b[201~`;
    const early = ["EARLY", "PASTED", "KEY"].join("-");
    const typed = ["AGE", "SECRET", "KEY", "1TYPED"].join("-");
    // A whole key file as age-keygen writes it, pasted at the prompt: out of bracketed-paste mode (bash has left it
    // to run the box), a terminal sends its lines as typed lines.
    const publicKey = `age1${"q".repeat(20)}`;
    const keyFile = (key) => `# created: 2026-12-27T00:00:00Z\r# public key: ${publicKey}\r${key}\r`;
    const keys = ["CONFIG", "DATA", "DECRYPT"].map((name) => ["AGE", "SECRET", "KEY", `1${name}`].join("-"));
    // A whole password-manager entry, as a terminal sends it: a blank line first, the entry's title, CRLF line ends
    // (each a second Enter, so a blank line after every line), the key line with a CR kept (Ctrl-V, CR), a note.
    const entryKeys = ["ENTRYCONFIG", "ENTRYDECRYPT"].map((name) =>
      ["AGE", "SECRET", "KEY", `1${name}`].join("-"),
    );
    const title = ["Velexis", "config", "key", "entry"].join(" ");
    const note = ["printed", "and", "kept", "in", "the", "safe"].join(" ");
    const entry = (key) =>
      `\r${title}\r\n# created: 2026-12-27T00:00:00Z\r\n# public key: ${publicKey}\r\n${key}\x16\r\r\n${note}`;
    const password = ["Console", "Pass", "word", "9"].join("-");
    const passwordNote = ["console", "entry", "note"].join("-");
    try {
      child.stdin.write("echo before\r");
      let at = await waitFor(/(?<!echo )before\r?\n/);
      for (const [n, line] of clearLines.entries()) {
        child.stdin.write(`${paste(`echo shown-${n}\n${line}`)}\r`);
        at = await waitFor(new RegExp(`(?<!echo )shown-${n}\\r?\\n`), at);
        // The real prompt, not the pasted line's echo (which goes on with ' _; clear).
        at = await waitFor(/press Enter to clear the screen\. (?!')/, at);
        await pause(300);
        assert.ok(!out.slice(at).includes("VELEXIS-SCREEN-CLEARED"), `${line}: cleared before Enter`);
        child.stdin.write("\r");
        at = await waitFor(/VELEXIS-SCREEN-CLEARED/, at);
      }
      child.stdin.write(`echo "clear-echo-off:$(stty -a | grep -c -- ' -echo ')"\r`);
      at = await waitFor(/clear-echo-off:0/, at);
      // An Enter typed while the box still runs (here during a sleep of 1 s) does not count: the line takes it in
      // before its prompt, and the prompt waits for a new one. Taken as the prompt's Enter, it would clear the
      // output a second after it shows.
      child.stdin.write(`${paste(`echo ahead-enter\nsleep 1\n${clearLines[0]}`)}\r`);
      at = await waitFor(/(?<!echo )ahead-enter\r?\n/, at);
      child.stdin.write("\r");
      at = await waitFor(/press Enter to clear the screen\. (?!')/, at);
      await pause(1500);
      assert.ok(
        !out.slice(at).includes("VELEXIS-SCREEN-CLEARED"),
        "an Enter typed while the box ran cleared",
      );
      child.stdin.write("\r");
      at = await waitFor(/VELEXIS-SCREEN-CLEARED/, at);
      child.stdin.write("echo ahead-done\r");
      const aheadDone = await waitFor(/(?<!echo )ahead-done\r?\n/, at);
      assert.ok(!out.slice(at, aheadDone).includes("Text was pasted"), "an Enter typed early was reported");
      at = aheadDone;
      // The alert box pasted while the box still runs, as a terminal sends it then: none of it runs, the prompt still
      // waits for Enter, and the line then says so.
      child.stdin.write(`${paste(`echo ahead-box\nsleep 1\n${clearLines[1]}`)}\r`);
      at = await waitFor(/(?<!echo )ahead-box\r?\n/, at);
      child.stdin.write(`${alertText.replaceAll("\n", "\r")}\r`);
      at = await waitFor(/press Enter to clear the screen\. (?!')/, at);
      await pause(1500);
      assert.ok(!out.slice(at).includes("VELEXIS-SCREEN-CLEARED"), "a box typed while the box ran cleared");
      child.stdin.write("\r");
      at = await waitFor(/(?<!')Text was pasted while this box ran: none of it ran/, at);
      assert.equal(setterRuns(), 0, "a box pasted while the read-before-clear box ran ran");
      // The restore box, with a key pasted before Enter: it joins the last line, inside its comment.
      child.stdin.write(`${paste(restoreText)}${early}\r`);
      at = await waitFor(
        /Paste the AGE-SECRET-KEY-1 line of velexis-config\.key, then press Enter: (?!')/,
        at,
      );
      child.stdin.write(`${typed}\r`);
      at = await waitFor(/(?<!")velexis-config\.key written/, at);
      // The rebuild's config key: a line that is no private key writes nothing; then the whole key file.
      child.stdin.write(`${paste(onRebuild(restore))}\r`);
      at = await waitFor(
        /Paste the AGE-SECRET-KEY-1 line of velexis-config\.key, then press Enter: (?!')/,
        at,
      );
      child.stdin.write(`${publicKey}\r`);
      at = await waitFor(/(?<!")no AGE-SECRET-KEY-1 line: nothing was written/, at);
      assert.ok(
        !existsSync(join(rebuildDir, "velexis-config.key")),
        "the public key was written as the config key",
      );
      child.stdin.write(`${paste(onRebuild(restore))}\r`);
      at = await waitFor(
        /Paste the AGE-SECRET-KEY-1 line of velexis-config\.key, then press Enter: (?!')/,
        at,
      );
      child.stdin.write(keyFile(keys[0]));
      at = await waitFor(/(?<!")velexis-config\.key written/, at);
      // The data key: an empty Enter writes nothing; then the whole key file.
      child.stdin.write(`${paste(onRebuild(restoreData))}\r`);
      at = await waitFor(/Paste the AGE-SECRET-KEY-1 line of velexis-data\.key, then press Enter: (?!')/, at);
      child.stdin.write("\r");
      at = await waitFor(/(?<!")no AGE-SECRET-KEY-1 line: nothing was written/, at);
      assert.ok(!existsSync(join(rebuildDir, "velexis-data.key")), "an empty Enter wrote the data key");
      child.stdin.write(`${paste(onRebuild(restoreData))}\r`);
      at = await waitFor(/Paste the AGE-SECRET-KEY-1 line of velexis-data\.key, then press Enter: (?!')/, at);
      child.stdin.write(keyFile(keys[1]));
      at = await waitFor(/(?<!")velexis-data\.key written/, at);
      // X-038 in Cloud Shell: the whole key file of the data key.
      child.stdin.write(`${paste(decrypt.text)}\r`);
      at = await waitFor(/Paste the AGE-SECRET-KEY-1 line of velexis-data\.key, then press Enter: (?!')/, at);
      child.stdin.write(keyFile(keys[2]));
      at = await waitFor(/Accepted publickey for velexis-test/, at);
      // A whole entry at the config restore box: the note ends the paste with its line end.
      child.stdin.write(`${paste(entryText(restore))}\r`);
      at = await waitFor(
        /Paste the AGE-SECRET-KEY-1 line of velexis-config\.key, then press Enter: (?!')/,
        at,
      );
      child.stdin.write(`${entry(entryKeys[0])}\r\n`);
      at = await waitFor(/(?<!")velexis-config\.key written/, at);
      // A whole entry at the X-038 box: the note has no line end, and its Enter comes 1.5 s later.
      child.stdin.write(`${paste(decrypt.text)}\r`);
      at = await waitFor(/Paste the AGE-SECRET-KEY-1 line of velexis-data\.key, then press Enter: (?!')/, at);
      child.stdin.write(entry(entryKeys[1]));
      await pause(1500);
      child.stdin.write("\r");
      at = await waitFor(/Accepted publickey for velexis-test/, at);
      // The console password box: a password copied with its line end, then Enter, and at the second prompt the
      // password and a note; then three lines at the first prompt (the password twice and the note), and the
      // password again at the second.
      child.stdin.write(`${paste(consoleText)}\r`);
      at = await waitFor(/New console password: (?!')/, at);
      child.stdin.write(`${password}\r\r`);
      at = await waitFor(/The same again: (?!')/, at);
      child.stdin.write(`${password}\r${passwordNote}\r`);
      at = await waitFor(/(?<!")console password set/, at);
      child.stdin.write(`${paste(consoleText)}\r`);
      at = await waitFor(/New console password: (?!')/, at);
      child.stdin.write(`${password}\r${password}\r${passwordNote}\r`);
      at = await waitFor(/The same again: (?!')/, at);
      child.stdin.write(`${password}\r`);
      at = await waitFor(/(?<!")console password set/, at);
      // At the second prompt, the password, then the note in two pieces, each after a pause of 0.6 s.
      child.stdin.write(`${paste(consoleText)}\r`);
      at = await waitFor(/New console password: (?!')/, at);
      child.stdin.write(`${password}\r`);
      at = await waitFor(/The same again: (?!')/, at);
      child.stdin.write(`${password}\r`);
      await pause(600);
      child.stdin.write(notePieces[0]);
      await pause(600);
      child.stdin.write(`${notePieces[1]}\r`);
      at = await waitFor(/(?<!")console password set/, at);
      // Ctrl-C at the second prompt, then the page's line for it.
      child.stdin.write(`${paste(consoleText)}\r`);
      at = await waitFor(/New console password: (?!')/, at);
      child.stdin.write(`${password}\r`);
      at = await waitFor(/The same again: (?!')/, at);
      await pause(300);
      child.stdin.write("\x03");
      await pause(300);
      child.stdin.write(`${paste(recovery[0])}\r`);
      at = await waitFor(/VELEXIS-SCREEN-CLEARED/, at);
      child.stdin.write(`echo "p1:[\${P1:-}] echo-off:$(stty -a | grep -c -- ' -echo ')"\r`);
      at = await waitFor(/p1:\[\] echo-off:0/, at);
      // A key file without its last line end, its Enter 1.5 s later: the config restore box and the X-038 box.
      child.stdin.write(`${paste(onNoEol(restore))}\r`);
      at = await waitFor(
        /Paste the AGE-SECRET-KEY-1 line of velexis-config\.key, then press Enter: (?!')/,
        at,
      );
      child.stdin.write(keyFile(noeolKeys[0]).slice(0, -1));
      await pause(1500);
      child.stdin.write("\r");
      at = await waitFor(/(?<!")velexis-config\.key written/, at);
      child.stdin.write(`${paste(decrypt.text)}\r`);
      at = await waitFor(/Paste the AGE-SECRET-KEY-1 line of velexis-data\.key, then press Enter: (?!')/, at);
      child.stdin.write(keyFile(noeolKeys[1]).slice(0, -1));
      await pause(1500);
      child.stdin.write("\r");
      at = await waitFor(/Accepted publickey for velexis-test/, at);
      // The X-038 box: the key line, then a note of 6000 characters on one line.
      child.stdin.write(`${paste(decrypt.text)}\r`);
      at = await waitFor(/Paste the AGE-SECRET-KEY-1 line of velexis-data\.key, then press Enter: (?!')/, at);
      child.stdin.write(`${longKey}\r${longNote}\r`);
      at = await waitFor(/Accepted publickey for velexis-test/, at);
      // The alert box pasted at a read-before-clear prompt: none of it runs, and the line says so; then pasted again
      // at the shell's prompt, as the line says, it runs.
      child.stdin.write(`${paste(`echo shown-paste\n${clearLines[0]}`)}\r`);
      at = await waitFor(/(?<!echo )shown-paste\r?\n/, at);
      at = await waitFor(/press Enter to clear the screen\. (?!')/, at);
      const promptAt = at;
      await pause(300);
      child.stdin.write(`${alertText.replaceAll("\n", "\r")}\r`);
      at = await waitFor(/(?<!')Text was pasted while this box ran: none of it ran/, at);
      const drained = out.slice(promptAt, at);
      assert.equal(setterRuns(), 0, "a box pasted at the read-before-clear prompt ran");
      await pause(300);
      child.stdin.write(`${paste(alertText)}\r`);
      at = await waitFor(/velexis-setenv: \S+alert\.env is /, at);
      assert.equal(setterRuns(), 1, "the alert box pasted again at the shell's prompt ran once");
      for (const v of alertSecrets)
        assert.ok(!drained.includes(v), `the screen shows a value of the box pasted at the prompt`);
      child.stdin.write(`echo "paste-echo-off:$(stty -a | grep -c -- ' -echo ')"\r`);
      at = await waitFor(/paste-echo-off:0/, at);
      // The AIDE prompt: a line of words is kept; the next box pasted at it keeps nothing and runs nothing.
      child.stdin.write(`${paste(whyBox.text)}\r`);
      at = await waitFor(/What you reviewed, and why: (?!')/, at);
      await pause(300);
      child.stdin.write(`${words}\r`);
      await pause(1500);
      child.stdin.write('echo "why:[$WHY]"\r');
      at = await waitFor(new RegExp(`why:\\[${words}\\]`), at);
      child.stdin.write(`${paste(whyBox.text)}\r`);
      at = await waitFor(/What you reviewed, and why: (?!')/, at);
      await pause(300);
      child.stdin.write(`${rebaseline.text.replaceAll("\n", "\r")}\r`);
      at = await waitFor(/(?<!')More than one line came in: nothing was kept/, at);
      await pause(300);
      child.stdin.write('echo "why:[${WHY:-}]"\r');
      at = await waitFor(/why:\[\]/, at);
      child.stdin.write("echo after\r");
      at = await waitFor(/(?<!echo )after\r?\n/, at);
      child.stdin.write("exit\r");
      await within10s(closed, "bash's exit");
    } finally {
      child.kill();
    }
    assert.equal(readFileSync(join(restoreDir, "velexis-config.key"), "utf8"), `${typed}\n`);
    assert.equal(statSync(join(restoreDir, "velexis-config.key")).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(restoreDir), ["velexis-config.key"], "no file named after the early paste");
    // A whole key file: each box keeps only its key line.
    assert.equal(readFileSync(join(rebuildDir, "velexis-config.key"), "utf8"), `${keys[0]}\n`);
    assert.equal(readFileSync(join(rebuildDir, "velexis-data.key"), "utf8"), `${keys[1]}\n`);
    for (const name of ["velexis-config.key", "velexis-data.key"])
      assert.equal(statSync(join(rebuildDir, name)).mode & 0o777, 0o600, name);
    assert.deepEqual(readdirSync(rebuildDir).sort(), ["velexis-config.key", "velexis-data.key"]);
    // A whole password-manager entry: the box keeps only its key line, without the CR.
    assert.equal(readFileSync(join(entryDir, "velexis-config.key"), "utf8"), `${entryKeys[0]}\n`);
    assert.equal(statSync(join(entryDir, "velexis-config.key")).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(entryDir), ["velexis-config.key"]);
    // A key file without its last line end: the line still counts after the timeout.
    assert.equal(readFileSync(join(noeolDir, "velexis-config.key"), "utf8"), `${noeolKeys[0]}\n`);
    assert.equal(statSync(join(noeolDir, "velexis-config.key")).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(noeolDir), ["velexis-config.key"]);
    assert.equal(
      readFileSync(identity, "utf8"),
      `${keys[2]}\n${entryKeys[1]}\n${noeolKeys[1]}\n${longKey}\n`,
      "the identities age read on stdin, one per X-038 run",
    );
    assert.equal(
      callsOf(machine.log).filter(([program]) => program === "age").length,
      4,
      "age ran once per X-038 run",
    );
    assert.equal(
      readFileSync(chpasswdIn, "utf8"),
      `${SAMPLE.ADMIN_USER}:${password}\n`.repeat(3),
      "chpasswd read admin:password once per console password run, and not after the Ctrl-C",
    );
    // The alert box pasted again at the shell's prompt wrote its values.
    const alertValues = G.ENV_BLOCKS.find((b) => b.id === "env-alert").values(SAMPLE, "rehearsal");
    const alertBySystemd = systemdValues(join(machine.etc, "alert.env"));
    for (const [name, v] of Object.entries(alertValues)) assert.equal(alertBySystemd.get(name), v, name);
    // Nothing of the box pasted at the AIDE prompt ran.
    assert.ok(
      !callsOf(machine.log).some(
        ([program, ...argv]) => program === "sudo" && argv.some((a) => a.includes("aide")),
      ),
      "a line of the box pasted at the AIDE prompt ran",
    );
    const history = historyLines(machine.histfile);
    assert.ok(history.includes("set +o history") && history.includes("echo after"), history.join("\n"));
    assert.ok(
      history.some((line) => line.startsWith('echo "p1:')),
      "the history is on again after the page's line for a Ctrl-C",
    );
    // Nothing of a pasted key file ran after its box: no line of it in the history, no key in an argv.
    for (const v of [
      early,
      typed,
      ...keys,
      ...entryKeys,
      publicKey,
      "# created:",
      title,
      note,
      password,
      passwordNote,
      notePieces[1],
      ...noeolKeys,
      longKey,
      longNote.slice(0, 40),
      ...alertSecrets,
    ]) {
      assert.ok(!history.join("\n").includes(v), `HISTFILE holds ${v}`);
      assert.ok(
        !callsOf(machine.log).some((call) => call.some((arg) => arg.includes(v))),
        `an argv holds ${v}`,
      );
    }
    // What was typed at a prompt is never on the screen (the early paste is: it is in the box's comment).
    for (const v of [
      typed,
      ...keys,
      ...entryKeys,
      publicKey,
      title,
      note,
      password,
      passwordNote,
      notePieces[1],
      ...noeolKeys,
      longKey,
      longNote.slice(0, 40),
    ])
      assert.ok(!out.includes(v), `the screen shows ${v}`);
    assert.ok(!/invalid option name|command not found/.test(out), "no pasted line ran as a command");
    assert.ok(
      callsOf(machine.log).some(
        ([program, ...argv]) => program === "age" && argv.join(" ").startsWith("-d -i /dev/stdin "),
      ),
      "age -d -i /dev/stdin ran",
    );
  });
});

// ---- Tests: one wrong item at a time ---------------------------------------------------------------------------------

/** text with `from` replaced by `to`, where `from` occurs exactly once. */
function replaceOnce(text, from, to) {
  const at = text.indexOf(from);
  assert.ok(
    at >= 0 && text.indexOf(from, at + 1) < 0,
    `the page holds ${JSON.stringify(from.slice(0, 60))} exactly once`,
  );
  return text.slice(0, at) + to + text.slice(at + from.length);
}
const beforeMain = (html) => (text) => replaceOnce(text, "</main>", `${html}\n</main>`);
const beforeLastScriptEnd = (code) => (text) => {
  const at = text.lastIndexOf("</script>");
  return `${text.slice(0, at)}${code}\n${text.slice(at)}`;
};

/**
 * §11.4: each mutation of the page (or, with `files`, of a repository file the page depends on) and the problem it
 * must give, and only that. Every static item S1 to S27 has at least one.
 */
const MUTATIONS = [
  {
    what: '"NOT_IN_TEMPLATE" added to B-caddy\'s names',
    mutate: (t) =>
      replaceOnce(
        t,
        '["ACME_EMAIL", "ACME_EMAIL_EFFECTIVE"],',
        '["ACME_EMAIL", "ACME_EMAIL_EFFECTIVE"], ["NOT_IN_TEMPLATE", { constant: "x" }],',
      ),
    items: ["S11"],
    message: /^ENV_BLOCKS caddy\.env NOT_IN_TEMPLATE: not a \^NAME= line/,
  },
  {
    what: '"ACME_EMAIL" removed from B-caddy',
    mutate: (t) => replaceOnce(t, '["ACME_EMAIL", "ACME_EMAIL_EFFECTIVE"],', ""),
    items: ["S11"],
    message: /^coverage: caddy\.env ACME_EMAIL holds example\.com and no block writes it$/,
  },
  {
    what: 'VELEXIS_WAF_ENGINE moved to APPEND["backup.env"]',
    mutate: (t) =>
      replaceOnce(
        t,
        'const APPEND = { "caddy.env": ["VELEXIS_WAF_ENGINE"], "backup.env": ["SECURITY_LOG_LOCK_DAYS"] };',
        'const APPEND = { "caddy.env": [], "backup.env": ["SECURITY_LOG_LOCK_DAYS", "VELEXIS_WAF_ENGINE"] };',
      ),
    items: ["S11"],
    message: /^append list: /,
  },
  {
    what: "FEATURE_LIVE_SWITCH removed from B-platform-backend",
    mutate: (t) => replaceOnce(t, '["FEATURE_LIVE_SWITCH", no],', ""),
    items: ["S11"],
    message: /^platform-backend\.env FEATURE_LIVE_SWITCH not enforced/,
  },
  {
    what: 'a note data-src="deploy/scripts/no-such.sh:1"',
    mutate: beforeMain('<p><span class="src" data-src="deploy/scripts/no-such.sh:1">no-such.sh:1</span></p>'),
    items: ["S12"],
    message: /the path deploy\/scripts\/no-such\.sh does not exist$/,
  },
  {
    what: 'a note data-src="deploy/README.md:100000"',
    mutate: beforeMain('<p><span class="src" data-src="deploy/README.md:100000">README.md:100000</span></p>'),
    items: ["S12"],
    message: /data-src="deploy\/README\.md:100000": the line 100000 is not within deploy\/README\.md/,
  },
  {
    what: "a box running provision-vm.sh --steps harden,no-such-step",
    mutate: beforeMain(
      '<pre class="cmd" data-where="vm"><code>sudo ADMIN_USER=<span class="fill" data-fill="ADMIN_USER" data-q="raw">&lt;admin&gt;</span> ADMIN_MFA=totp bash /tmp/deploy/scripts/provision-vm.sh --steps harden,no-such-step</code></pre>',
    ),
    items: ["S13"],
    message: /--steps no-such-step: not a step of provision-vm\.sh/,
  },
  {
    what: "a box running check-vm.sh --only envfiles,no-such-group",
    mutate: beforeMain(
      '<pre class="cmd" data-where="vm"><code>sudo bash /srv/velexis/current/deploy/scripts/check-vm.sh --only envfiles,no-such-group</code></pre>',
    ),
    items: ["S13"],
    message: /--only no-such-group: not a group of check-vm\.sh/,
  },
  {
    what: "a box running provision-vm.sh without ADMIN_USER=",
    mutate: beforeMain(
      '<pre class="cmd" data-where="vm"><code>sudo ADMIN_MFA=totp bash /tmp/deploy/scripts/provision-vm.sh --steps harden</code></pre>',
    ),
    items: ["S14"],
    message: /a line runs provision-vm\.sh without ADMIN_USER=:/,
  },
  {
    what: "connect-src 'none' changed to connect-src *",
    mutate: (t) => replaceOnce(t, "connect-src 'none'", "connect-src *"),
    items: ["S2"],
    message: /the Content-Security-Policy is ".*connect-src \*.*", not the demo page's/,
  },
  {
    what: 'fetch("https://example.com/") appended to #guide-ui',
    mutate: beforeLastScriptEnd('fetch("https://example.com/");'),
    items: ["S3"],
    message: /^fetch\( \(the page loads nothing\)$/,
  },
  {
    what: 'localStorage.setItem("k", "v") appended to #guide-ui',
    mutate: beforeLastScriptEnd('localStorage.setItem("k", "v");'),
    items: ["S4"],
    message: /^localStorage \(the page stores nothing\)$/,
  },
  {
    what: 'the first "api." of PLATFORM_SITES changed to "apis."',
    mutate: (t) =>
      replaceOnce(
        t,
        'const PLATFORM_SITES = ["", "admin.", "api."];',
        'const PLATFORM_SITES = ["", "admin.", "apis."];',
      ),
    items: ["S16"],
    message: /^host apis\.P is not a Caddyfile site/,
  },
  {
    what: "a secret input (B2_APPLICATION_KEY) flipped to secret: false",
    mutate: (t) => {
      const at = t.indexOf('"B2_APPLICATION_KEY",', t.indexOf('<script id="guide-logic">'));
      const flag = t.indexOf("secret: true,", at);
      assert.ok(at >= 0 && flag > at, "the page defines B2_APPLICATION_KEY with secret: true");
      return `${t.slice(0, flag)}secret: false,${t.slice(flag + "secret: true,".length)}`;
    },
    items: ["S8", "S21"],
    message: /secret|password|B2_APPLICATION_KEY/,
    mustInclude: { item: "S21", message: /^the export holds a secret: B2_APPLICATION_KEY$/ },
  },
  {
    what: 'data-q="raw" on a fill of OPERATOR_NAME',
    mutate: beforeMain(
      '<p>Run it as <span class="fill" data-fill="OPERATOR_NAME" data-q="raw">&lt;your name&gt;</span>.</p>',
    ),
    items: ["S9"],
    message: /a raw fill of OPERATOR_NAME, a field that admits a space/,
  },
  {
    what: "sudo -n bash changed to sudo bash in one env block (env-alert)",
    mutate: (t) =>
      replaceOnce(
        t,
        "`sudo -n bash ~/velexis-setenv.sh /etc/velexis/${def.file} <<'VELEXIS_END_OF_VALUES'\\n`",
        '`${def.id === "env-alert" ? "sudo" : "sudo -n"} bash ~/velexis-setenv.sh /etc/velexis/${def.file} <<\'VELEXIS_END_OF_VALUES\'\\n`',
      ),
    items: ["S26"],
    message: /^the box env-alert calls sudo without -n$/,
  },
  {
    what: "set +o history removed from one env block (env-alert)",
    mutate: (t) =>
      replaceOnce(
        t,
        'text: "set +o history\\n" + "cat > ~/velexis-setenv.sh',
        'text: (def.id === "env-alert" ? "" : "set +o history\\n") + "cat > ~/velexis-setenv.sh',
      ),
    items: ["S26"],
    message:
      /^the box env-alert writes \/etc\/velexis\/alert\.env with a secret but does not start with set \+o history$/,
  },
  {
    what: "a run-time built sk_test_ and 24 letters in a paragraph",
    mutate: beforeMain(`<p>${["sk", "test", ALPHABET.slice(0, 24)].join("_")}</p>`),
    items: ["S22"],
    message: /a real-looking Stripe secret key/,
  },
  {
    what: "nvm install 24 in a paragraph",
    mutate: beforeMain(`<p>${["nvm", "install", "24"].join(" ")}</p>`),
    items: ["S23"],
    message: /an nvm command \(a Node\.js major on the page\)$/,
  },
  // ---- review round 1: one wrong item for each static item without one above, and for the checks it added ----
  {
    what: "the SMTP password field is a text field",
    mutate: (t) =>
      replaceOnce(
        t,
        '                    type="password"\n                    id="in-SMTP_PASSWORD"',
        '                    type="text"\n                    id="in-SMTP_PASSWORD"',
      ),
    items: ["S8"],
    message:
      /^in-SMTP_PASSWORD is (?:no password control, but the input is secret|a text control, its input a password)$/,
  },
  {
    what: "a third file deploy/gcp-deployment/notes.txt",
    files: () => ({ "deploy/gcp-deployment/notes.txt": "x\n" }),
    items: ["S1"],
    message:
      /^deploy\/gcp-deployment holds \["gcp-minimal\.html","index\.html","notes\.txt"\], not exactly \["gcp-minimal\.html","index\.html"\]$/,
  },
  {
    what: 'document.body.innerHTML = "" appended to #guide-ui',
    mutate: beforeLastScriptEnd('document.body.innerHTML = "";'),
    items: ["S5"],
    message: /^innerHTML$/,
  },
  {
    what: "createContextualFragment appended to #guide-ui",
    mutate: beforeLastScriptEnd("document.createRange().createContextualFragment(String(1));"),
    items: ["S5"],
    message: /^createContextualFragment$/,
  },
  {
    what: "an external link to example.com",
    mutate: beforeMain(
      '<p><a href="https://example.com/" target="_blank" rel="noopener noreferrer">x</a></p>',
    ),
    items: ["S6"],
    message: /a link to example\.com, which is not a host of §3\.11$/,
  },
  {
    what: "a tab inside #tpl-setenv",
    mutate: (t) => replaceOnce(t, "set -euo pipefail\numask 077", "set -euo pipefail\t\numask 077"),
    items: ["S7"],
    message: /^#tpl-setenv holds a tab$/,
  },
  {
    what: "the setter writes its lines with /usr/bin/printf (a value on an argv the stand-ins cannot see)",
    mutate: (t) =>
      replaceOnce(
        t,
        "    printf '%s\\n' \"${lines[@]}\"\n  else",
        "    /usr/bin/printf '%s\\n' \"${lines[@]}\"\n  else",
      ),
    items: ["S7"],
    message: /^#tpl-setenv names the path \/usr\/bin\/printf/,
  },
  {
    what: "the setter renames with env mv",
    mutate: (t) => replaceOnce(t, 'mv -f -- "$tmp" "$target"', 'env mv -f -- "$tmp" "$target"'),
    items: ["S7"],
    message: /^#tpl-setenv env at a command position/,
  },
  {
    what: "the tick dns.caa renamed dns.caa2",
    mutate: (t) => replaceOnce(t, 'data-check="dns.caa"', 'data-check="dns.caa2"'),
    items: ["S10"],
    message: /dns\.caa/,
  },
  {
    what: "a cited piece removed from its file (ssh-access.md): the cited fact changed",
    files: () => {
      const note = sourceNotes(THE_PAGE).find((n) => n.path === SSH_ACCESS && n.has !== undefined);
      return { [SSH_ACCESS]: readFileSync(join(ROOT, SSH_ACCESS), "utf8").replaceAll(note.has, "(removed)") };
    },
    items: ["S12"],
    message:
      /data-has ".*" does not occur in docs\/mvp\/runbooks\/ssh-access\.md: the cited fact changed or moved to another file; correct the page's text or its citation$/,
  },
  {
    what: "the ssh config names IdentityFile ~/.ssh/velexis-admin",
    mutate: (t) => replaceOnce(t, "IdentityFile ~/.ssh/velexis_admin", "IdentityFile ~/.ssh/velexis-admin"),
    items: ["S12"],
    message: /~\/\.ssh\/velexis-admin: not the admin key|IdentityFile ~\/\.ssh\/velexis_admin/,
  },
  {
    what: "the first provisioning box fills ADMIN_USER= with the VM name",
    mutate: (t) =>
      replaceOnce(
        t,
        'ADMIN_USER=<span class="fill" data-fill="ADMIN_USER" data-q="raw">&lt;admin&gt;</span> ADMIN_MFA=totp CADDY_BINARY=/tmp/caddy \\\n  bash /tmp/deploy/scripts/provision-vm.sh 2&gt;&amp;1 | tee ~/provision-1.txt',
        'ADMIN_USER=<span class="fill" data-fill="VM_NAME" data-q="raw">&lt;vm&gt;</span> ADMIN_MFA=totp CADDY_BINARY=/tmp/caddy \\\n  bash /tmp/deploy/scripts/provision-vm.sh 2&gt;&amp;1 | tee ~/provision-1.txt',
      ),
    items: ["S14"],
    message: /ADMIN_USER= is filled with \{\{VM_NAME\}\}, not the field ADMIN_USER$/,
  },
  {
    what: "provision-vm.sh reads CADDY_BIN, the page still passes CADDY_BINARY=",
    files: () => ({
      [PROVISION]: readFileSync(join(ROOT, PROVISION), "utf8").replaceAll("CADDY_BINARY", "CADDY_BIN"),
    }),
    items: ["S14"],
    message: /CADDY_BINARY= is passed to provision-vm\.sh, which reads no such variable$/,
  },
  {
    what: "a box runs velexis-nosuch",
    mutate: beforeMain('<pre class="cmd" data-where="vm"><code>sudo velexis-nosuch --status</code></pre>'),
    items: ["S15"],
    message: /velexis-nosuch is no command provisioning installs/,
  },
  {
    what: "provision-vm.sh installs velexis-ship-logs (its comment keeps velexis-shiplogs)",
    files: () => ({
      [PROVISION]: readFileSync(join(ROOT, PROVISION), "utf8").replace(
        '"$DEPLOY_DIR/scripts/ship-logs.sh" /usr/local/sbin/velexis-shiplogs',
        '"$DEPLOY_DIR/scripts/ship-logs.sh" /usr/local/sbin/velexis-ship-logs',
      ),
    }),
    items: ["S15"],
    message: /velexis-shiplogs is no command provisioning installs/,
  },
  {
    what: "the first uptime URL /health in place of /health/live",
    mutate: (t) => replaceOnce(t, 'url("api." + P, "/health/live"),', 'url("api." + P, "/health"),'),
    items: ["S17"],
    message: /^UPTIME_URLS .* are not the monitor table's/,
  },
  {
    what: "CONSTANTS.SMTP_PORT 587",
    mutate: (t) => replaceOnce(t, "SMTP_PORT: 465,", "SMTP_PORT: 587,"),
    items: ["S18"],
    message: /465|587/,
  },
  {
    what: "the page's OFFICE_ID {8,9}",
    mutate: (t) =>
      replaceOnce(t, "const OFFICE_ID = /^[A-Z0-9]{9}$/;", "const OFFICE_ID = /^[A-Z0-9]{8,9}$/;"),
    items: ["S19"],
    message: /OFFICE_ID/,
  },
  {
    what: "the page's EMAIL admits ' in the local part",
    mutate: (t) =>
      replaceOnce(
        t,
        "/^(?=.{3,254}$)[A-Za-z0-9_%+-]+(?:\\.[A-Za-z0-9_%+-]+)*@",
        "/^(?=.{3,254}$)[A-Za-z0-9_%+'-]+(?:\\.[A-Za-z0-9_%+-]+)*@",
      ),
    items: ["S20", "S9"],
    message: /^EMAIL accepts "o'brien@example\.net"$|a field that admits "'"/,
    mustInclude: { item: "S20", message: /^EMAIL accepts "o'brien@example\.net"$/ },
  },
  {
    what: "SENDER_NAME admits , and : (the back ends' MAIL_FROM_PATTERN refuses both)",
    mutate: (t) =>
      replaceOnce(
        t,
        "const SENDER_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9 .&+_-]{0,61}[A-Za-z0-9.])?$/;",
        "const SENDER_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9 .&+_,:-]{0,61}[A-Za-z0-9.])?$/;",
      ),
    items: ["S20"],
    message: /^MAIL_FROM_(PLATFORM|OTA)_NAME accepts ".*[,:].*", but .* MAIL_FROM_PATTERN refuses/,
  },
  {
    what: "beforePrint leaves the secret fields as they are",
    mutate: (t) =>
      replaceOnce(
        t,
        "          for (const id of SECRET) hideSecretInput(id);\n          update();",
        "          update();",
      ),
    items: ["S21"],
    message: /^#guide-ui beforePrint\(\) does not mask every secret field/,
  },
  {
    what: "every generated box shows its secrets unmasked",
    mutate: (t) =>
      replaceOnce(t, "const reveal = hasSecret && state.revealed.has(box.id);", "const reveal = hasSecret;"),
    items: ["S21"],
    message:
      /^#guide-ui renderGenerated\(\) does not show a box's secrets only while its Show secrets is on$/,
  },
  {
    what: "new Image().src appended to #guide-ui",
    mutate: beforeLastScriptEnd('new Image().src = "https://example.com/p.gif";'),
    items: ["S3"],
    message: /^(?:a new Image or Audio element|a \.src assignment) \(the page loads nothing\)$/,
  },
  {
    what: "pagehide no longer empties the secret fields",
    mutate: (t) =>
      replaceOnce(
        t,
        'window.addEventListener("pagehide", () => {\n            clearSecretInputs();',
        'window.addEventListener("pagehide", () => {',
      ),
    items: ["S21"],
    message: /^#guide-ui does not call clearSecretInputs\(\) first on "pagehide"$/,
  },
  {
    what: "document.title set to the SMTP password",
    mutate: beforeLastScriptEnd('document.title = $("in-SMTP_PASSWORD").value;'),
    items: ["S21"],
    message: /^#guide-ui (?:names document\.title|sets a title to )/,
    mustInclude: { item: "S21", message: /^#guide-ui names document\.title$/ },
  },
  {
    what: "a value copied into a data- attribute",
    mutate: beforeLastScriptEnd('document.body.dataset.copy = $("in-SMTP_PASSWORD").value;'),
    items: ["S21"],
    message: /^#guide-ui writes dataset\.copy/,
  },
  {
    what: "a run-time built 64-hex value in a paragraph",
    mutate: beforeMain(
      `<p>${Array.from({ length: 64 }, (_, i) => "0123456789abcdef"[(i * 7) % 16]).join("")}</p>`,
    ),
    items: ["S22"],
    message: /a real-looking hex value of 40 or more digits/,
  },
  {
    what: "a run-time built Backblaze key ID in a paragraph",
    mutate: beforeMain(
      `<p>keyID ${"00" + Array.from({ length: 23 }, (_, i) => "0123456789abcdef"[(i * 5 + 3) % 16]).join("")}</p>`,
    ),
    items: ["S22"],
    message: /a real-looking Backblaze application key ID/,
  },
  {
    what: "a run-time built Google API key in a paragraph",
    mutate: beforeMain(`<p>${["AI", "za"].join("")}${ALPHABET.slice(0, 26)}${"0123456789".slice(0, 9)}</p>`),
    items: ["S22"],
    message: /a real-looking Google API key/,
  },
  {
    what: "a run-time built TOTP secret line in a paragraph",
    mutate: beforeMain(`<p>Your new secret key is: ${"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".slice(3, 29)}</p>`),
    items: ["S22"],
    message: /a real-looking TOTP secret/,
  },
  {
    what: "the pkfare-no-destination claim removed",
    mutate: (t) =>
      replaceOnce(t, 'data-claim="pkfare-no-destination"', 'data-claimx="pkfare-no-destination"'),
    items: ["S24"],
    message: /^0 elements \[data-claim="pkfare-no-destination"\], not one$/,
  },
  {
    what: "a vendor note with neither data-url nor data-rehearsal",
    mutate: beforeMain('<p><span class="src-ext">GoDaddy says so</span></p>'),
    items: ["S25"],
    message: /a vendor note with neither data-url nor data-rehearsal$/,
  },
  {
    what: "the rclone.conf heredoc delimiter without quotes",
    mutate: (t) => replaceOnce(t, "<<'VELEXIS_END_OF_RCLONE'", "<<VELEXIS_END_OF_RCLONE"),
    items: ["S26"],
    message: /the heredoc <<VELEXIS_END_OF_RCLONE has no single-quoted delimiter$/,
  },
  {
    what: "the restore box's comment that catches an early paste removed",
    mutate: (t) =>
      replaceOnce(
        t,
        'echo "velexis-config.key written" ;; *) echo "no AGE-SECRET-KEY-1 line: nothing was written" ;; esac; unset K L; set -o history  # a secret pasted before Enter ends up in this comment',
        'echo "velexis-config.key written" ;; *) echo "no AGE-SECRET-KEY-1 line: nothing was written" ;; esac; unset K L; set -o history',
      ),
    items: ["S26"],
    message: /the prompting line does not end with "; set -o history {2}# …"$/,
  },
  {
    what: "the console password box without the timed read after the second password",
    mutate: (t) =>
      replaceOnce(
        t,
        "IFS= read -rs -p 'The same again: ' P2; echo; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do :; done; stty echo; if",
        "IFS= read -rs -p 'The same again: ' P2; echo; stty echo; if",
      ),
    items: ["S26"],
    message:
      /a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste$/,
  },
  {
    what: "the console password box's first timed read stops at a timeout that brought part of a line",
    mutate: (t) =>
      replaceOnce(
        t,
        'P1; echo; while read -rs -t 1 -n 4096 L || [ -n "$L" ]; do :; done; IFS=',
        "P1; echo; while read -rs -t 1 -n 4096 L; do :; done; IFS=",
      ),
    items: ["S26"],
    message:
      /a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste$/,
  },
  {
    what: "the console password box without stty -echo before its first read",
    mutate: (t) =>
      replaceOnce(
        t,
        "stty -echo; IFS= read -rs -p 'New console password: ' P1;",
        "IFS= read -rs -p 'New console password: ' P1;",
      ),
    items: ["S26"],
    message:
      /the prompting line does not keep the echo off from before its first read -s \(stty -echo\) to after its last \(stty echo\)$/,
  },
  {
    what: "the console password box spelled read -r -s, its set +o history line removed",
    mutate: (t) =>
      replaceOnce(
        t,
        "<code>set +o history\nstty -echo; IFS= read -rs -p 'New console password: ' P1;",
        "<code>stty -echo; IFS= read -r -s -p 'New console password: ' P1;",
      ),
    items: ["S26"],
    message: /a box that asks for a secret at a prompt does not turn the history off before it$/,
  },
  {
    what: "the config restore box stops at its first line, with no timed read for the rest of the paste",
    mutate: (t) =>
      replaceOnce(
        t,
        "velexis-config.key, then press Enter: '; K=; read -rs L; while :; do L=${L%$'\\r'}; case $L in AGE-SECRET-KEY-1*) K=${K:-$L} ;; esac; read -rs -t 1 -n 4096 L || [ -n \"$L\" ] || break; done;",
        "velexis-config.key, then press Enter: '; K=; read -rs L; while :; do L=${L%$'\\r'}; case $L in AGE-SECRET-KEY-1*) K=${K:-$L} ;; esac; break; done;",
      ),
    items: ["S26"],
    message:
      /a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste$/,
  },
  {
    what: "the config restore box reads its key with read -sr and takes in nothing after it",
    mutate: (t) =>
      replaceOnce(
        t,
        "velexis-config.key, then press Enter: '; K=; read -rs L; while :; do L=${L%$'\\r'}; case $L in AGE-SECRET-KEY-1*) K=${K:-$L} ;; esac; read -rs -t 1 -n 4096 L || [ -n \"$L\" ] || break; done;",
        "velexis-config.key, then press Enter: '; K=; read -sr L; while :; do L=${L%$'\\r'}; case $L in AGE-SECRET-KEY-1*) K=${K:-$L} ;; esac; break; done;",
      ),
    items: ["S26"],
    message:
      /a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste$/,
  },
  {
    what: "the X-038 box's timed read stops at a timeout that brought part of a line (a key file without its last line end)",
    mutate: (t) =>
      replaceOnce(
        t,
        'read -rs -t 1 -n 4096 L || [ -n "$L" ] || break; done; stty echo; echo; case $K in AGE-SECRET-KEY-1*) printf \'%s\\n\' "$K" | age -d',
        "read -rs -t 1 -n 4096 L || break; done; stty echo; echo; case $K in AGE-SECRET-KEY-1*) printf '%s\\n' \"$K\" | age -d",
      ),
    items: ["S26"],
    message:
      /a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste$/,
  },
  {
    what: "the X-038 box turns the echo on again before its timed read",
    mutate: (t) =>
      replaceOnce(
        t,
        "K=; read -rs L; while :; do L=${L%$'\\r'}; case $L in AGE-SECRET-KEY-1*) K=${K:-$L} ;; esac; read -rs -t 1 -n 4096 L || [ -n \"$L\" ] || break; done; stty echo; echo; case $K in AGE-SECRET-KEY-1*) printf '%s\\n' \"$K\" | age -d",
        "K=; read -rs L; stty echo; while :; do L=${L%$'\\r'}; case $L in AGE-SECRET-KEY-1*) K=${K:-$L} ;; esac; read -rs -t 1 -n 4096 L || [ -n \"$L\" ] || break; done; echo; case $K in AGE-SECRET-KEY-1*) printf '%s\\n' \"$K\" | age -d",
      ),
    items: ["S26"],
    message:
      /(the prompting line does not keep the echo off from before its first read -s \(stty -echo\) to after its last \(stty echo\)|the prompting line turns the echo on \(stty echo\) between its stty -echo and its last stty echo)$/,
    mustInclude: {
      item: "S26",
      message:
        /the prompting line does not keep the echo off from before its first read -s \(stty -echo\) to after its last \(stty echo\)$/,
    },
  },
  {
    what: "the AIDE prompt without its timed read for the rest of a paste",
    mutate: (t) =>
      replaceOnce(
        t,
        "read -r -p 'What you reviewed, and why: ' WHY; X=; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do X=$X$L; done; [ -z \"$X\" ] || { WHY=; echo 'More than one line came in: nothing was kept, and none of it ran. Paste this box again.'; }; unset L X",
        "read -r -p 'What you reviewed, and why: ' WHY",
      ),
    items: ["S26"],
    message:
      /a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste$/,
  },
  {
    what: "the rclone check box clears the screen at once",
    mutate: (t) =>
      replaceOnce(
        t,
        'rclone.conf\nstty -echo; X=; while read -rs -t 1 -n 4096 L || [ -n "$L" ]; do X=$X$L; done; read -rs -p \'Read the line above, then press Enter to clear the screen. \' L; X=$X$L; while read -rs -t 1 -n 4096 L || [ -n "$L" ]; do X=$X$L; done; stty echo; clear; [ -z "$X" ] || echo \'Text was pasted while this box ran: none of it ran. If it was a box, paste it again now.\'; unset L X</code>',
        "rclone.conf\nclear</code>",
      ),
    items: ["S26"],
    message:
      /a box clears the screen without the line stty -echo; …; read -rs -p '…' L; …; stty echo; clear; … as its last line$/,
  },
  {
    what: "the env check box's last line back to read -r -p '…' _; clear (a box pasted at it runs)",
    mutate: (t) =>
      replaceOnce(
        t,
        'velexis-egress refresh\nstty -echo; X=; while read -rs -t 1 -n 4096 L || [ -n "$L" ]; do X=$X$L; done; read -rs -p \'Read the lines above, then press Enter to clear the screen. \' L; X=$X$L; while read -rs -t 1 -n 4096 L || [ -n "$L" ]; do X=$X$L; done; stty echo; clear; [ -z "$X" ] || echo \'Text was pasted while this box ran: none of it ran. If it was a box, paste it again now.\'; unset L X</code>',
        "velexis-egress refresh\nread -r -p 'Read the lines above, then press Enter to clear the screen. ' _; clear</code>",
      ),
    items: ["S26"],
    message:
      /(a box clears the screen without the line stty -echo; …; read -rs -p '…' L; …; stty echo; clear; … as its last line|a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste)$/,
    mustInclude: {
      item: "S26",
      message:
        /a box clears the screen without the line stty -echo; …; read -rs -p '…' L; …; stty echo; clear; … as its last line$/,
    },
  },
  {
    what: "the env check box's last line back to round 4's (no stty pair: a long paste shows between two reads)",
    mutate: (t) =>
      replaceOnce(
        t,
        'velexis-egress refresh\nstty -echo; X=; while read -rs -t 1 -n 4096 L || [ -n "$L" ]; do X=$X$L; done; read -rs -p \'Read the lines above, then press Enter to clear the screen. \' L; X=$X$L; while read -rs -t 1 -n 4096 L || [ -n "$L" ]; do X=$X$L; done; stty echo; clear; [ -z "$X" ] || echo \'Text was pasted while this box ran: none of it ran. If it was a box, paste it again now.\'; unset L X</code>',
        "velexis-egress refresh\nread -rs -p 'Read the lines above, then press Enter to clear the screen. ' L; X=$L; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do X=$X$L; done; clear; [ -z \"$X\" ] || echo 'Text was pasted at this prompt: none of it ran. If it was a box, paste it again now.'; unset L X</code>",
      ),
    items: ["S26"],
    message:
      /(a box clears the screen without the line stty -echo; …; read -rs -p '…' L; …; stty echo; clear; … as its last line|a box that asks for a secret at a prompt does not turn the history off before it|the prompting line does not end with "; set -o history {2}# …"|the prompting line does not keep the echo off from before its first read -s \(stty -echo\) to after its last \(stty echo\))$/,
    mustInclude: {
      item: "S26",
      message:
        /a box clears the screen without the line stty -echo; …; read -rs -p '…' L; …; stty echo; clear; … as its last line$/,
    },
  },
  {
    what: "the Stripe restart's last line without its leading drain (an Enter typed during the loop clears at once)",
    mutate: (t) =>
      replaceOnce(
        t,
        "stty -echo; X=; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do X=$X$L; done; read -rs -p 'Read the two lines above, then press Enter to clear the screen. ' L; X=$X$L;",
        "stty -echo; read -rs -p 'Read the two lines above, then press Enter to clear the screen. ' L; X=$L;",
      ),
    items: ["S26"],
    message:
      /(a box clears the screen without the line stty -echo; …; read -rs -p '…' L; …; stty echo; clear; … as its last line|a box that asks for a secret at a prompt does not turn the history off before it|the prompting line does not end with "; set -o history {2}# …")$/,
    mustInclude: {
      item: "S26",
      message:
        /a box clears the screen without the line stty -echo; …; read -rs -p '…' L; …; stty echo; clear; … as its last line$/,
    },
  },
  {
    what: "the console password box turns the echo on again between its two prompts",
    mutate: (t) =>
      replaceOnce(
        t,
        "done; IFS= read -rs -p 'The same again: ' P2;",
        "done; stty echo; IFS= read -rs -p 'The same again: ' P2;",
      ),
    items: ["S26"],
    message:
      /the prompting line turns the echo on \(stty echo\) between its stty -echo and its last stty echo$/,
  },
  {
    what: "the console password box turns the echo on in the loop of its last timed read",
    mutate: (t) =>
      replaceOnce(
        t,
        "IFS= read -rs -p 'The same again: ' P2; echo; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do :; done; stty echo; if",
        "IFS= read -rs -p 'The same again: ' P2; echo; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do stty echo; done; stty echo; if",
      ),
    items: ["S26"],
    message:
      /the prompting line turns the echo on \(stty echo\) between its stty -echo and its last stty echo$/,
  },
  {
    what: "pasteText gives a box that starts with set +o history as it is (no empty line before it)",
    mutate: (t) =>
      replaceOnce(
        t,
        'return SHELL_PLACES.includes(where) || text.startsWith("set +o history\\n") ? `\\n${text}` : text;',
        "return text;",
      ),
    items: ["S26"],
    message:
      /(?:^|: )pasteText\(\) does not give an empty line before (?:the box|a text that starts with set \+o history)$/,
    mustInclude: {
      item: "S26",
      message: /(?:^|: )pasteText\(\) does not give an empty line before the box$/,
    },
  },
  {
    what: "pasteText gives an empty line before every box",
    mutate: (t) =>
      replaceOnce(
        t,
        'return SHELL_PLACES.includes(where) || text.startsWith("set +o history\\n") ? `\\n${text}` : text;',
        "return `\\n${text}`;",
      ),
    items: ["S26"],
    message: /(?:^|: )pasteText\(\) does not give the text of the box$/,
  },
  {
    what: "pasteText gives the empty line only before a box that starts with set +o history (round 6's rule)",
    mutate: (t) =>
      replaceOnce(
        t,
        'return SHELL_PLACES.includes(where) || text.startsWith("set +o history\\n") ? `\\n${text}` : text;',
        'return text.startsWith("set +o history\\n") ? `\\n${text}` : text;',
      ),
    items: ["S26"],
    message: /(?:^|: )pasteText\(\) does not give an empty line before the box$/,
  },
  {
    what: "pasteText gives a box for the serial console as it is",
    mutate: (t) =>
      replaceOnce(t, 'const SHELL_PLACES = ["cs", "vm", "serial"];', 'const SHELL_PLACES = ["cs", "vm"];'),
    items: ["S26"],
    message: /(?:^|: )pasteText\(\) does not give an empty line before the box$/,
  },
  {
    what: "pasteText without its rule for a text that starts with set +o history (a part copied by hand)",
    mutate: (t) =>
      replaceOnce(
        t,
        'return SHELL_PLACES.includes(where) || text.startsWith("set +o history\\n") ? `\\n${text}` : text;',
        "return SHELL_PLACES.includes(where) ? `\\n${text}` : text;",
      ),
    items: ["S26"],
    message:
      /(?:^|: )pasteText\(\) does not give an empty line before a text that starts with set \+o history$/,
  },
  {
    what: "Copy of a generated box without pasteText",
    mutate: (t) =>
      replaceOnce(
        t,
        "await deliver(record, G.pasteText(boxText(record), boxPlace(record)), secret);",
        "await deliver(record, boxText(record), secret);",
      ),
    items: ["S26"],
    message: /^#guide-ui copyBox\(\) does not copy G\.pasteText\(\) of the box$/,
  },
  {
    what: "Copy of a static box without pasteText",
    mutate: (t) =>
      replaceOnce(
        t,
        "await deliver(record, G.pasteText(boxText(record), boxPlace(record)), false);",
        "await deliver(record, boxText(record), false);",
      ),
    items: ["S26"],
    message: /^#guide-ui copyBox\(\) does not copy G\.pasteText\(\) of the box$/,
  },
  {
    what: "Copy of a static box without its place (pasteText of its text alone)",
    mutate: (t) =>
      replaceOnce(
        t,
        "await deliver(record, G.pasteText(boxText(record), boxPlace(record)), false);",
        "await deliver(record, G.pasteText(boxText(record)), false);",
      ),
    items: ["S26"],
    message: /^#guide-ui copyBox\(\) does not copy G\.pasteText\(\) of the box$/,
  },
  {
    what: "boxPlace gives no place",
    mutate: (t) =>
      replaceOnce(t, "return record.gen ? record.box.where : record.pre.dataset.where;", 'return "";'),
    items: ["S26"],
    message: /^#guide-ui boxPlace\(\) does not give the box's place/,
  },
  {
    what: "boxText gives a static box's text as the screen shows it, not as Copy builds it",
    mutate: (t) =>
      replaceOnce(t, "return staticText(record.code, model);", "return record.code.textContent;"),
    items: ["S26"],
    message: /^#guide-ui boxText\(\) does not build the box's text as Copy did/,
  },
  {
    what: "a copy by hand without pasteText",
    mutate: (t) =>
      replaceOnce(
        t,
        'event.clipboardData.setData("text/plain", G.pasteText(text, where));',
        'event.clipboardData.setData("text/plain", text);',
      ),
    items: ["S26"],
    message: /^#guide-ui copyByHand\(\) does not copy G\.pasteText\(\) of the selection$/,
  },
  {
    what: "a copy by hand gives Copy's empty first line to any part of a box",
    mutate: (t) =>
      replaceOnce(
        t,
        'const where = boxText(record).startsWith(text) ? boxPlace(record) : "";',
        "const where = boxPlace(record);",
      ),
    items: ["S26"],
    message: /^#guide-ui copyByHand\(\) does not give Copy's empty first line only to a selection/,
  },
  {
    what: "the X-038 box reads its key with read -rsp'…' (the prompt attached), its set +o history line removed",
    mutate: (t) =>
      replaceOnce(
        t,
        "data-where=\"cs\"><code>set +o history\nstty -echo; printf 'Paste the AGE-SECRET-KEY-1 line of velexis-data.key, then press Enter: '; K=; read -rs L;",
        "data-where=\"cs\"><code>stty -echo; K=; read -rsp'Paste the key: ' L;",
      ),
    items: ["S26"],
    message: /a box that asks for a secret at a prompt does not turn the history off before it$/,
  },
  {
    what: "the console password box reads its second password through command read, with no timed read after it",
    mutate: (t) =>
      replaceOnce(
        t,
        "IFS= read -rs -p 'The same again: ' P2; echo; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do :; done; stty echo; if",
        "command read -rs -p 'The same again: ' P2; echo; stty echo; if",
      ),
    items: ["S26"],
    message:
      /a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste$/,
  },
  {
    what: "the console password box reads its second password with IFS=' ' read -rs, with no timed read after it",
    mutate: (t) =>
      replaceOnce(
        t,
        "IFS= read -rs -p 'The same again: ' P2; echo; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do :; done; stty echo; if",
        "IFS=' ' read -rs -p 'The same again: ' P2; echo; stty echo; if",
      ),
    items: ["S26"],
    message:
      /a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste$/,
  },
  {
    what: "the AIDE prompt read through builtin read -rs (a secret prompt with the history on)",
    mutate: (t) =>
      replaceOnce(
        t,
        "read -r -p 'What you reviewed, and why: ' WHY; X=; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do X=$X$L; done; [ -z \"$X\" ] || { WHY=; echo 'More than one line came in: nothing was kept, and none of it ran. Paste this box again.'; }; unset L X</code>",
        "builtin read -rs -p 'What you reviewed, and why: ' WHY</code>",
      ),
    items: ["S26"],
    message:
      /(a box that asks for a secret at a prompt does not turn the history off before it|the prompting line does not end with "; set -o history {2}# …"|the prompting line does not keep the echo off from before its first read -s \(stty -echo\) to after its last \(stty echo\)|a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste)$/,
    mustInclude: {
      item: "S26",
      message: /a box that asks for a secret at a prompt does not turn the history off before it$/,
    },
  },
  {
    what: "the AIDE prompt read with TMOUT=0 read -rs (a secret prompt with the history on)",
    mutate: (t) =>
      replaceOnce(
        t,
        "read -r -p 'What you reviewed, and why: ' WHY; X=; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do X=$X$L; done; [ -z \"$X\" ] || { WHY=; echo 'More than one line came in: nothing was kept, and none of it ran. Paste this box again.'; }; unset L X</code>",
        "TMOUT=0 read -rs -p 'What you reviewed, and why: ' WHY</code>",
      ),
    items: ["S26"],
    message:
      /(a box that asks for a secret at a prompt does not turn the history off before it|the prompting line does not end with "; set -o history {2}# …"|the prompting line does not keep the echo off from before its first read -s \(stty -echo\) to after its last \(stty echo\)|a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste)$/,
    mustInclude: {
      item: "S26",
      message: /a box that asks for a secret at a prompt does not turn the history off before it$/,
    },
  },
  {
    what: "the AIDE prompt read through command read -rs (a secret prompt with the history on)",
    mutate: (t) =>
      replaceOnce(
        t,
        "read -r -p 'What you reviewed, and why: ' WHY; X=; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do X=$X$L; done; [ -z \"$X\" ] || { WHY=; echo 'More than one line came in: nothing was kept, and none of it ran. Paste this box again.'; }; unset L X</code>",
        "command read -rs -p 'What you reviewed, and why: ' WHY</code>",
      ),
    items: ["S26"],
    message:
      /(a box that asks for a secret at a prompt does not turn the history off before it|the prompting line does not end with "; set -o history {2}# …"|the prompting line does not keep the echo off from before its first read -s \(stty -echo\) to after its last \(stty echo\)|a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste)$/,
    mustInclude: {
      item: "S26",
      message: /a box that asks for a secret at a prompt does not turn the history off before it$/,
    },
  },
  {
    what: "the AIDE prompt read through time and spelled \\read -rs (a secret prompt with the history on)",
    mutate: (t) =>
      replaceOnce(
        t,
        "read -r -p 'What you reviewed, and why: ' WHY; X=; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do X=$X$L; done; [ -z \"$X\" ] || { WHY=; echo 'More than one line came in: nothing was kept, and none of it ran. Paste this box again.'; }; unset L X</code>",
        "time \\read -rs -p 'What you reviewed, and why: ' WHY</code>",
      ),
    items: ["S26"],
    message:
      /(a box that asks for a secret at a prompt does not turn the history off before it|the prompting line does not end with "; set -o history {2}# …"|the prompting line does not keep the echo off from before its first read -s \(stty -echo\) to after its last \(stty echo\)|a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste)$/,
    mustInclude: {
      item: "S26",
      message: /a box that asks for a secret at a prompt does not turn the history off before it$/,
    },
  },
  {
    what: "the AIDE prompt read with read -rs in a backtick, with no timed read after it",
    mutate: (t) =>
      replaceOnce(
        t,
        "read -r -p 'What you reviewed, and why: ' WHY; X=; while read -rs -t 1 -n 4096 L || [ -n \"$L\" ]; do X=$X$L; done; [ -z \"$X\" ] || { WHY=; echo 'More than one line came in: nothing was kept, and none of it ran. Paste this box again.'; }; unset L X</code>",
        "X=`read -rs -p 'What you reviewed, and why: ' WHY`</code>",
      ),
    items: ["S26"],
    message:
      /(a box that asks for a secret at a prompt does not turn the history off before it|the prompting line does not end with "; set -o history {2}# …"|the prompting line does not keep the echo off from before its first read -s \(stty -echo\) to after its last \(stty echo\)|a read is not followed on its line by a timed read -rs -t N -n N VAR \|\| \[ -n "\$VAR" \] in a loop that takes in the rest of the paste)$/,
    mustInclude: {
      item: "S26",
      message: /a box that asks for a secret at a prompt does not turn the history off before it$/,
    },
  },
  {
    what: "the rclone check box with a read through eval (a read the parse does not place)",
    mutate: (t) =>
      replaceOnce(
        t,
        "sudo stat -c '%U:%G %a' /etc/velexis/backup/rclone.conf\n",
        "sudo stat -c '%U:%G %a' /etc/velexis/backup/rclone.conf; eval read L\n",
      ),
    items: ["S26"],
    message:
      /the word read at column \d+ is no read that S26 finds \(write a plain read where the shell runs it\)$/,
  },
  {
    what: "the download of the tag's page names ~/velexis-<tag>/deploy/gcp-deployment.html (V7-3)",
    mutate: (t) =>
      replaceOnce(
        t,
        "</span>/deploy/gcp-deployment/index.html</code></pre>",
        "</span>/deploy/gcp-deployment.html</code></pre>",
      ),
    items: ["S12"],
    message:
      /^~\/velexis-<tag>\/deploy\/gcp-deployment\.html names deploy\/gcp-deployment\.html, which the repository does not have$/,
  },
  {
    what: 'the admin key\'s download box marked data-where="web" (V7-4)',
    mutate: (t) =>
      replaceOnce(
        t,
        'data-where="cs"\n            ><code>if ssh-keygen -y -P',
        'data-where="web"\n            ><code>if ssh-keygen -y -P',
      ),
    items: ["S9"],
    message: /a box with data-where="web", not cs, vm or serial$/,
  },
  {
    what: "the generated box ssh-config placed on the web (V7-4)",
    mutate: (t) =>
      replaceOnce(t, '"ssh-config",\n              "cs",', '"ssh-config",\n              "web",'),
    items: ["S9"],
    message:
      /^the generated box ssh-config \((rehearsal|production)\): its place is "web", not cs, vm or serial$/,
  },
  {
    what: "the admin key downloaded without its passphrase check, as round 7 had it (V7-1)",
    mutate: (t) =>
      replaceOnce(
        t,
        `<code>if ssh-keygen -y -P '' -f ~/.ssh/velexis_admin &gt;/dev/null 2&gt;&amp;1; then echo "velexis_admin has no passphrase: nothing was downloaded. Paste the next box, then this box again."; else cat ~/.ssh/velexis_admin.pub; cloudshell download ~/.ssh/velexis_admin; fi</code>`,
        "<code>cat ~/.ssh/velexis_admin.pub\ncloudshell download ~/.ssh/velexis_admin</code>",
      ),
    items: ["S26"],
    message:
      /a box downloads ~\/\.ssh\/velexis_admin without refusing a key that opens with an empty passphrase|^no box downloads ~\/\.ssh\/velexis_admin with its passphrase check$/,
    mustInclude: {
      item: "S26",
      message:
        /a box downloads ~\/\.ssh\/velexis_admin without refusing a key that opens with an empty passphrase/,
    },
  },
  {
    what: "the passphrase box after the admin key's download removed (V7-1)",
    mutate: (t) =>
      replaceOnce(
        t,
        `<pre class="cmd" data-where="cs"><code>set +o history\nif ssh-keygen -y -P '' -f ~/.ssh/velexis_admin &gt;/dev/null 2&gt;&amp;1; then ssh-keygen -p -f ~/.ssh/velexis_admin; else echo "velexis_admin already has a passphrase: nothing changed."; fi; set -o history  # a secret pasted before Enter ends up in this comment</code></pre>`,
        "",
      ),
    items: ["S26"],
    message: /the box after the download of ~\/\.ssh\/velexis_admin does not set its passphrase/,
  },
  {
    what: "the passphrase box without its check for a key that has one, as round 8 had it (R8-3)",
    mutate: (t) =>
      replaceOnce(
        t,
        `<pre class="cmd" data-where="cs"><code>set +o history\nif ssh-keygen -y -P '' -f ~/.ssh/velexis_admin &gt;/dev/null 2&gt;&amp;1; then ssh-keygen -p -f ~/.ssh/velexis_admin; else echo "velexis_admin already has a passphrase: nothing changed."; fi; set -o history  # a secret pasted before Enter ends up in this comment</code></pre>`,
        '<pre class="cmd" data-where="cs"><code>set +o history\nssh-keygen -p -f ~/.ssh/velexis_admin; set -o history  # a secret pasted before Enter ends up in this comment</code></pre>',
      ),
    items: ["S26"],
    message: /the box after the download of ~\/\.ssh\/velexis_admin does not set its passphrase/,
  },
  {
    what: 'an unguarded download of the admin key spelt "$HOME/.ssh/velexis_admin" (V8-1)',
    mutate: beforeMain(
      '<pre class="cmd" data-where="cs"><code>cloudshell download "$HOME/.ssh/velexis_admin"</code></pre>',
    ),
    items: ["S26"],
    message:
      /a box downloads ~\/\.ssh\/velexis_admin without refusing a key that opens with an empty passphrase/,
  },
  {
    what: "a box running ssh-keygen -p with the history on (V7-1)",
    mutate: beforeMain(
      '<pre class="cmd" data-where="cs"><code>ssh-keygen -p -f ~/.ssh/velexis_admin</code></pre>',
    ),
    items: ["S26"],
    message:
      /a box that asks for a secret at a prompt does not turn the history off before it$|the prompting line does not end with "; set -o history {2}# …"$/,
    mustInclude: {
      item: "S26",
      message: /a box that asks for a secret at a prompt does not turn the history off before it$/,
    },
  },
  {
    what: "the cat line of every env box without its space (cat >~/velexis-setenv.sh)",
    mutate: (t) =>
      replaceOnce(
        t,
        "\"cat > ~/velexis-setenv.sh <<'VELEXIS_END_OF_SETENV'\\n\"",
        "\"cat >~/velexis-setenv.sh <<'VELEXIS_END_OF_SETENV'\\n\"",
      ),
    items: ["S27"],
    message: /has no line cat > ~\/velexis-setenv\.sh <<'VELEXIS_END_OF_SETENV'$/,
  },
  {
    what: "every env box ends with tail -n 3 <file> after its values",
    mutate: (t) =>
      replaceOnce(
        t,
        'parts.push({ text: "VELEXIS_END_OF_VALUES\\nset -o history" });',
        'parts.push({ text: "VELEXIS_END_OF_VALUES\\ntail -n 3 /etc/velexis/" + def.file + "\\nset -o history" });',
      ),
    items: ["S27"],
    message: /has a line after VELEXIS_END_OF_VALUES that is not set -o history$/,
  },
  {
    what: "the Caddyfile reads {$VELEXIS_WAF_MODE} (its comments keep VELEXIS_WAF_ENGINE)",
    files: () => ({
      [CADDYFILE]: readFileSync(join(ROOT, CADDYFILE), "utf8").replaceAll(
        "{$VELEXIS_WAF_ENGINE:On}",
        "{$VELEXIS_WAF_MODE:On}",
      ),
    }),
    items: ["S11", "S12"],
    message: /reads no \{\$VELEXIS_WAF_ENGINE\} outside its comments$|data-has "\{\$VELEXIS_WAF_ENGINE:On\}"/,
    mustInclude: { item: "S11", message: /reads no \{\$VELEXIS_WAF_ENGINE\} outside its comments$/ },
  },
];

/** The problems of a copy, line numbers left out (a mutation moves the lines after it). */
const unlined = (list) =>
  list.map(({ item, message }) => ({ item, message: message.replace(/\bline \d+: /, "") }));
/** The problems of `after` that `before` does not have (each counted once per occurrence). */
function added(before, afterwards) {
  const left = unlined(before).map((p) => `${p.item}\u0000${p.message}`);
  return unlined(afterwards).filter((p) => {
    const at = left.indexOf(`${p.item}\u0000${p.message}`);
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
}

describe("a copy of the page with one wrong item", () => {
  let baseline = null;
  const base = () => (baseline ??= pageProblems(scratchCopy({})));

  it("[X-077 AC2] the scratch copy gives the page's own problems (S1's git part runs in the repository only)", () => {
    assert.deepEqual(
      base().map(format),
      problemsOfPage()
        .filter((p) => !(p.item === "S1" && p.message.startsWith("git ls-files")))
        .map(format),
    );
  });

  it("[X-077 AC2] every static item S1 to S27 has a mutation that it alone names", () => {
    const shown = new Set(MUTATIONS.filter((m) => m.items.length === 1).map((m) => m.items[0]));
    for (const m of MUTATIONS) if (m.mustInclude) shown.add(m.mustInclude.item);
    const items = Array.from({ length: 27 }, (_, i) => `S${i + 1}`);
    assert.deepEqual(
      items.filter((item) => !shown.has(item)),
      [],
      "the items without a mutation",
    );
  });

  for (const mutation of MUTATIONS) {
    it(`[X-077 AC2] ${mutation.what}: ${mutation.items.join(" or ")} names it`, () => {
      const files = mutation.files ? mutation.files() : { [PAGE]: mutation.mutate(PAGE_HTML) };
      const problems = pageProblems(scratchCopy(files));
      const extra = added(base(), problems);
      assert.ok(extra.length > 0, "the mutation gives a problem");
      for (const p of extra) {
        assert.ok(
          mutation.items.includes(p.item) && mutation.message.test(p.message),
          `an unexpected problem: ${format(p)}`,
        );
      }
      if (mutation.mustInclude) {
        assert.ok(
          extra.some(
            (p) => p.item === mutation.mustInclude.item && mutation.mustInclude.message.test(p.message),
          ),
          extra.map(format).join("\n"),
        );
      }
    });
  }
});

// ---- Tests: the line command (--refs), on copies -------------------------------------------------------------------

/** The line command (a direct run of this file with --refs and `args`) on the tree under root. */
function refs(root, ...args) {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--refs", ...args, "--root", root], {
    encoding: "utf8",
    timeout: CHILD_TIMEOUT,
  });
  return {
    status: r.status,
    out: `${r.stdout}${r.stderr}`,
    err: r.stderr,
    lines: r.stdout.trimEnd().split("\n"),
  };
}
const pageOf = (root) => readFileSync(join(root, PAGE), "utf8");
/** The lines of `a` that `b` does not have. */
const linesNotIn = (a, b) => a.lines.filter((line) => !b.lines.includes(line));

describe("the line command (--refs) on small trees", () => {
  let trees = 0;
  /** A tree with deploy/app.conf (or `conf`) and a page of the given notes, one per line from line 3. */
  function tree(notes, conf = ["# app.conf", "alpha=1", "beta=2", "gamma=3", "delta=4"]) {
    const root = join(scratch, `refs-${(trees += 1)}`);
    mkdirSync(join(root, "deploy", "gcp-deployment"), { recursive: true });
    writeFileSync(join(root, "deploy", "app.conf"), `${conf.join("\n")}\n`);
    writeFileSync(join(root, PAGE), `<!doctype html>\n<main>\n${notes.join("\n")}\n</main>\n`);
    return root;
  }
  /** A note as the page writes them; its text is the file's name and the lines unless given. */
  const note = (lines, has, text = `app.conf:${lines}`, path = "deploy/app.conf") =>
    `<p><span class="src" data-src="${path}:${lines}"${has === undefined ? "" : ` data-has="${has}"`}>${text}</span></p>`;
  /** app.conf after two lines were added under its first line: alpha=1 moved from line 2 to line 4. */
  const MOVED = ["# app.conf", "# added", "# added", "alpha=1", "beta=2", "gamma=3", "delta=4"];

  it("[X-077 AC6] passes a page whose pieces stand on their lines (a line, a range, an entity), and a direct run with --refs runs no test", () => {
    const root = tree(
      [note("2", "alpha=1"), note("2-4", "gamma=3"), note("6", "a &amp; b"), note("7", "name=&quot;x&quot;")],
      ["# app.conf", "alpha=1", "beta=2", "gamma=3", "delta=4", "a & b", 'name="x"'],
    );
    const r = refs(root);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.lines, ["4 notes checked, 0 problems"]);
    assert.equal(r.err, "", "no test output, no warning");
  });

  it("[X-077 AC6] reports a piece that left its lines with the line that holds it now, every line that holds it, or none; a line past the end; a missing file, a data-src without a line and a note without a piece; exits 1", () => {
    const root = tree(
      [
        note("3", "alpha=1"),
        note("4-5", "beta=2"),
        note("2", "dup=1"),
        note("2", "zeta=9"),
        note("99", "gamma=3"),
        note("1", "x", "missing.conf:1", "deploy/missing.conf"),
        '<p><span class="src" data-src="deploy/app.conf" data-has="alpha=1">app.conf</span></p>',
        note("2", undefined),
      ],
      ["# app.conf", "alpha=1", "beta=2", "dup=1", "gamma=3", "dup=1"],
    );
    const r = refs(root);
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(r.lines, [
      'PROBLEM index.html:3: deploy/app.conf:3 "alpha=1" is not on that line: now on line 2',
      'PROBLEM index.html:4: deploy/app.conf:4-5 "beta=2" is not on those lines: now on line 3',
      'PROBLEM index.html:5: deploy/app.conf:2 "dup=1" is not on that line: on lines 4, 6',
      'PROBLEM index.html:6: deploy/app.conf:2 "zeta=9" is not on that line: no line has it',
      'PROBLEM index.html:7: deploy/app.conf:99 "gamma=3" is not on that line (no such line): now on line 5',
      "PROBLEM index.html:8: deploy/missing.conf:1: no such file",
      'PROBLEM index.html:9: data-src="deploy/app.conf" is not path:line or path:first-last',
      "PROBLEM index.html:10: deploy/app.conf:2: no data-has piece",
      "8 notes checked, 8 problems",
    ]);
  });

  it("[X-077 AC6] --fix moves each note to the nearest line that holds its piece, a range keeping its length, in data-src and in the note's text; then the check passes", () => {
    const root = tree(
      [
        note("2", "alpha=1"),
        note("3-4", "gamma=3", "app.conf:3-4"),
        note("3-4", "beta=2", "lines 3 and 4"),
        note("5", "delta=4", "app.conf §2"),
        note("4", "alpha=1", "app.conf:4 stays"),
      ],
      MOVED,
    );
    const r = refs(root, "--fix");
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.lines, [
      "index.html:3: deploy/app.conf:2 -> 4",
      "index.html:4: deploy/app.conf:3-4 -> 5-6",
      "index.html:5: deploy/app.conf:3-4 -> 4-5",
      "index.html:6: deploy/app.conf:5 -> 7",
      "4 notes moved (0 of them to CHECK by reading), 0 could not be placed",
    ]);
    assert.equal(
      pageOf(root),
      `<!doctype html>\n<main>\n${[
        note("4", "alpha=1"),
        note("5-6", "gamma=3", "app.conf:5-6"),
        note("4-5", "beta=2", "lines 3 and 4"),
        note("7", "delta=4", "app.conf §2"),
        note("4", "alpha=1", "app.conf:4 stays"),
      ].join("\n")}\n</main>\n`,
    );
    const again = refs(root);
    assert.equal(again.status, 0, again.out);
    assert.deepEqual(again.lines, ["5 notes checked, 0 problems"]);
  });

  it("[X-077 AC6] --fix moves to the nearest of several lines that hold the piece and prints CHECK with every one of them", () => {
    const root = tree(
      [note("4", "dup=1")],
      ["# app.conf", "alpha=1", "dup=1", "beta=2", "gamma=3", "x", "x", "dup=1"],
    );
    const r = refs(root, "--fix");
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.lines, [
      'CHECK index.html:3: deploy/app.conf:4 -> 3 "dup=1" (nearest of lines 3, 8: read it)',
      "1 notes moved (1 of them to CHECK by reading), 0 could not be placed",
    ]);
    assert.equal(pageOf(root), `<!doctype html>\n<main>\n${note("3", "dup=1")}\n</main>\n`);
  });

  it("[X-077 AC6] --fix prints CANNOT PLACE when no line holds the piece, two places are as near (a line, a range) or the file is gone, changes nothing and exits 1", () => {
    const root = tree(
      [
        note("2", "zeta=9"),
        note("5", "dup=1"),
        note("4-6", "dup=1"),
        note("1", "x", "gone:1", "deploy/gone.conf"),
      ],
      ["# app.conf", "alpha=1", "dup=1", "beta=2", "gamma=3", "x", "dup=1"],
    );
    const before = pageOf(root);
    const r = refs(root, "--fix");
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(r.lines, [
      'CANNOT PLACE index.html:3: deploy/app.conf:2 "zeta=9" (no line has it)',
      'CANNOT PLACE index.html:4: deploy/app.conf:5 "dup=1" (lines 3, 7 are as near)',
      'CANNOT PLACE index.html:5: deploy/app.conf:4-6 "dup=1" (lines 3, 7 are as near)',
      "CANNOT PLACE index.html:6: deploy/gone.conf:1: no such file",
      "0 notes moved (0 of them to CHECK by reading), 4 could not be placed",
    ]);
    assert.equal(pageOf(root), before);
  });

  it("[X-077 AC6] --fix --dry-run prints the same and writes nothing", () => {
    const root = tree([note("2", "alpha=1"), note("2", "zeta=9")], MOVED);
    const before = pageOf(root);
    const r = refs(root, "--fix", "--dry-run");
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(r.lines, [
      "index.html:3: deploy/app.conf:2 -> 4",
      'CANNOT PLACE index.html:4: deploy/app.conf:2 "zeta=9" (no line has it)',
      "1 notes moved (0 of them to CHECK by reading), 1 could not be placed (dry run: nothing written)",
    ]);
    assert.equal(pageOf(root), before);
  });

  it("[X-077 AC6] refuses an unknown option, an option without --refs and --dry-run without --fix, before it reads or writes anything, and runs no test", () => {
    const root = tree([note("2", "alpha=1")], MOVED);
    const before = pageOf(root);
    for (const [args, error] of [
      [["--refs", "--fix", "--dryrun"], /Unknown option '--dryrun'/],
      [["--fix"], /usage: node tools\/ci\/gcp-deployment\.test\.mjs --refs \[--fix \[--dry-run\]\]/],
      [["--refs", "--dry-run"], /usage: node tools\/ci\/gcp-deployment\.test\.mjs --refs/],
    ]) {
      const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args, "--root", root], {
        encoding: "utf8",
        timeout: CHILD_TIMEOUT,
      });
      assert.equal(r.status, 1, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, error);
      assert.equal(r.stdout, "", `${args.join(" ")} prints nothing on stdout (no test ran)`);
      assert.equal(pageOf(root), before);
    }
  });
});

describe("the line command (--refs) on a copy of the repository", () => {
  // These tests start from the page as --refs --fix places it on an unchanged copy (the page itself while every note
  // stands on its lines), so a line added above a cited one, which S12 lets pass, leaves them green too.
  let placed = null;
  /** { html, page }: the page once the command placed its notes on an unchanged copy. */
  const start = () => {
    if (placed === null) {
      const root = scratchCopy({});
      refs(root, "--fix");
      const html = pageOf(root);
      placed = { html, page: parsePage(html) };
    }
    return placed;
  };
  /** A copy of the repository with the placed page and `files`. */
  const copyOf = (files = {}) => scratchCopy({ [PAGE]: start().html, ...files });
  let baseline = null;
  const base = () => (baseline ??= pageProblems(copyOf()));
  /** The command's output on a fresh unchanged copy, once fixed when `fix`: the baseline of each comparison. */
  const unchanged = (...args) => {
    const root = copyOf();
    return { root, ...refs(root, ...args) };
  };

  /**
   * A note into a Markdown file that only S12 reads, for a line added above it: one line, its piece on that line
   * alone, its text ending in that line, and no other note of the file at or below it.
   */
  function lastNoteOfAFile() {
    const notes = sourceNotes(start().page);
    const index = notes.findIndex((n) => {
      if (n.path === null || !n.path.endsWith(".md") || n.path === RUNBOOK || n.has === undefined)
        return false;
      if (n.first !== n.last || !existsSync(join(ROOT, n.path))) return false;
      const lines = fileLines(readFileSync(join(ROOT, n.path), "utf8"));
      return (
        same(linesHolding(lines, n.has), [n.first]) &&
        start().page.text(n.el).trim().endsWith(`:${n.first}`) &&
        notes.every((o) => o === n || o.path !== n.path || o.last < n.first)
      );
    });
    assert.ok(index >= 0, "a note to move");
    return { ...notes[index], index };
  }

  it("[X-077 AC6] a line added above a cited line: S12 still passes; the command reports the note with its new line; --fix --dry-run writes nothing; --fix moves data-src and the note's text; the copy then checks as an unchanged copy does", () => {
    const n = lastNoteOfAFile();
    const lines = readFileSync(join(ROOT, n.path), "utf8").split("\n");
    lines.splice(n.first - 1, 0, "A line added above the cited one.");
    const files = { [n.path]: lines.join("\n") };
    const piece = JSON.stringify(n.has);
    const where = `index.html:${n.el.line}`;

    assert.deepEqual(
      added(base(), pageProblems(copyOf(files))).map(format),
      [],
      "S12 and every other check pass",
    );

    const copy = copyOf(files);
    const check = refs(copy);
    const before = unchanged();
    assert.equal(check.status, 1, check.out);
    assert.deepEqual(linesNotIn(check, before), [
      `PROBLEM ${where}: ${n.src} ${piece} is not on that line: now on line ${n.first + 1}`,
      check.lines.at(-1),
    ]);
    assert.match(check.lines.at(-1), /^\d+ notes checked, [1-9]\d* problems$/);

    const dry = refs(copy, "--fix", "--dry-run");
    assert.equal(pageOf(copy), start().html, "--dry-run writes nothing");
    assert.deepEqual(linesNotIn(dry, unchanged("--fix", "--dry-run")), [
      `${where}: ${n.path}:${n.first} -> ${n.first + 1}`,
      dry.lines.at(-1),
    ]);

    const fixed = refs(copy, "--fix");
    const other = unchanged("--fix");
    assert.equal(fixed.status, other.status, fixed.out);
    assert.deepEqual(linesNotIn(fixed, other), [
      `${where}: ${n.path}:${n.first} -> ${n.first + 1}`,
      fixed.lines.at(-1),
    ]);
    const page = parsePage(pageOf(copy));
    const moved = sourceNotes(page)[n.index];
    assert.equal(moved.src, `${n.path}:${n.first + 1}`);
    assert.ok(
      page
        .text(moved.el)
        .trim()
        .endsWith(`:${n.first + 1}`),
      page.text(moved.el),
    );
    const theirs = parsePage(pageOf(other.root));
    const at = sourceNotes(theirs)[n.index].el;
    assert.equal(
      pageOf(copy),
      theirs.html.slice(0, at.start) +
        page.html.slice(moved.el.start, moved.el.contentEnd) +
        theirs.html.slice(at.contentEnd),
      "the note is the only change",
    );
    assert.deepEqual(
      refs(copy).lines,
      refs(other.root).lines,
      "then the copy checks as an unchanged copy does",
    );
    assert.deepEqual(added(base(), pageProblems(copy)).map(format), [], "and S12 still passes");
  });

  it("[X-077 AC6] 25 comment lines at the top of provision-vm.sh: S12 still passes, and the command reports the notes into it whose pieces left their lines, each with the line that holds it now", () => {
    const lines = readFileSync(join(ROOT, PROVISION), "utf8").split("\n");
    lines.splice(2, 0, ...Array.from({ length: 25 }, (_, i) => `# moved ${i + 1}`));
    const files = { [PROVISION]: lines.join("\n") };
    assert.deepEqual(added(base(), pageProblems(copyOf(files))).map(format), []);

    const before = unchanged();
    const check = refs(copyOf(files));
    assert.equal(check.status, 1, check.out);
    const reported = linesNotIn(check, before).slice(0, -1);
    assert.ok(reported.length > 0, "the command reports a note");
    for (const line of reported)
      assert.match(line, /^PROBLEM index\.html:\d+: deploy\/scripts\/provision-vm\.sh:/);
    // Every one-line note into the script whose piece stood on its line alone, at line 3 or below, is reported with
    // its line 25 lines further down.
    const original = fileLines(readFileSync(join(ROOT, PROVISION), "utf8"));
    const expected = sourceNotes(start().page)
      .filter((n) => n.path === PROVISION && n.has !== undefined && n.first === n.last && n.first >= 3)
      .filter((n) => same(linesHolding(original, n.has), [n.first]))
      .map(
        (n) =>
          `PROBLEM index.html:${n.el.line}: ${n.src} ${JSON.stringify(n.has)} is not on that line: now on line ${n.first + 25}`,
      );
    assert.ok(expected.length > 0, "notes to report");
    assert.deepEqual(
      expected.filter((line) => !reported.includes(line)),
      [],
      "the notes not reported",
    );
  });

  it("[X-077 AC6] a note's data-src set to a line its piece is not on (its text unchanged): S12 passes; the command names the line that holds the piece; --fix gives the page back", () => {
    const n = sourceNotes(start().page).find(
      (o) =>
        o.path === PROVISION &&
        o.first === o.last &&
        o.first > 1 &&
        same(linesHolding(fileLines(readFileSync(join(ROOT, PROVISION), "utf8")), o.has ?? "\u0000"), [
          o.first,
        ]),
    );
    assert.ok(n, "a note into provision-vm.sh to move");
    const open = start().html.slice(n.el.start, n.el.openEnd);
    const wrong =
      start().html.slice(0, n.el.start) +
      open.replace(`"${n.src}"`, `"${n.path}:1"`) +
      start().html.slice(n.el.openEnd);
    assert.notEqual(wrong, start().html);
    const where = `index.html:${n.el.line}`;

    const copy = copyOf({ [PAGE]: wrong });
    assert.deepEqual(added(base(), pageProblems(copy)).map(format), [], "S12 passes");
    const check = refs(copy);
    assert.equal(check.status, 1, check.out);
    assert.deepEqual(linesNotIn(check, unchanged()), [
      `PROBLEM ${where}: ${n.path}:1 ${JSON.stringify(n.has)} is not on that line: now on line ${n.first}`,
      check.lines.at(-1),
    ]);
    const fixed = refs(copy, "--fix");
    const other = unchanged("--fix");
    assert.deepEqual(linesNotIn(fixed, other), [`${where}: ${n.path}:1 -> ${n.first}`, fixed.lines.at(-1)]);
    assert.equal(pageOf(copy), pageOf(other.root), "the page as an unchanged copy, fixed, has it");
  });
});
