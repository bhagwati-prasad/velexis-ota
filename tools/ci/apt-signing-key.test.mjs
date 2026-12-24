// Redis's apt signing key (FIX-W89-REDIS-KEY, the owner's go for wave 89 of 2026-12-18). Run: node --test
// tools/ci/*.test.mjs (ci.yml's build-test job runs every test of this folder, so this test needs no workflow change).
//
// deploy/scripts/apt-signing-key.sh writes a vendor's apt signing key into a keyring only when the file it downloads
// holds exactly one primary key with the fingerprint it was given. It runs here without the network: a stand-in curl
// first on PATH serves committed public keys (a public key is not a secret):
//   - fixtures/redis-deb.asc: Redis's key as https://packages.redis.io/keys/deb served it on 2026-12-18, the key Redis's
//     APT page names since 2026-12-16 (fingerprint REDIS_FINGERPRINT below);
//   - fixtures/not-redis.asc: a key made for this test only, whose secret half was never kept.
// Then the places that take Redis's key (ci.yml's dev-setup job, provision-vm.sh's step packages, the demo page's box B2)
// must call the script with Redis's key address and that fingerprint, the two runbooks must name it, and no file but
// the plans' records may still download from the revoked key's address. gpg (package gnupg) must be installed.
//
// FIX-W93-DEPLOY-KEYS (the owner's go for wave 93 of 2026-12-23): the same script takes the keys of NodeSource, PGDG
// and Caddy (VENDORS below), each served here from a copy of what its address served on 2026-12-24, byte for byte:
// fixtures/nodesource-repo.asc, fixtures/pgdg-ACCC4CF8.asc and fixtures/caddy-stable.asc (public keys). Their calls in
// provision-vm.sh's step packages, PGDG's in the dev-setup job and box B2, and the VM runbook's table and its one-off
// line for a VM set up from packages.redis.io before 2026-12-16 are checked too, and no tracked file but the plans'
// records may pipe a downloaded key into gpg --dearmor any more.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseWorkflow } from "./workflow-reader.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, "deploy/scripts/apt-signing-key.sh");
const REDIS_KEY = join(ROOT, "tools/ci/fixtures/redis-deb.asc");
const OTHER_KEY = join(ROOT, "tools/ci/fixtures/not-redis.asc");

/** Redis's apt signing key since 2026-12-16 (Redis's APT page) and its address. */
const REDIS_FINGERPRINT = "7D18B3118601AE8E7164060C1DAFBC586C45B649";
const REDIS_KEY_URL = "https://packages.redis.io/keys/deb";
/** The revoked key (Redis's APT page, "Signing key change"). */
const REVOKED_FINGERPRINT = "54318FA4052D1E61A6B6F7BB5F4349D6BF53AA0C";
const REDIS_KEYRING = "/etc/apt/keyrings/redis.gpg";

const scratch = mkdtempSync(join(tmpdir(), "fix-w89-apt-signing-key-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// The stand-in curl: records its arguments, then writes FAKE_CURL_BODY to the file of -o, or fails as curl -f does.
const bin = join(scratch, "bin");
mkdirSync(bin);
writeFileSync(
  join(bin, "curl"),
  [
    "#!/usr/bin/env bash",
    'printf "%s\\n" "$@" >>"$FAKE_CURL_LOG"',
    'out=""',
    'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; *) shift ;; esac; done',
    'if [ -n "${FAKE_CURL_FAIL:-}" ]; then echo "curl: (22) The requested URL returned error: 403" >&2; exit 22; fi',
    'cp "$FAKE_CURL_BODY" "$out"',
    "",
  ].join("\n"),
);
chmodSync(join(bin, "curl"), 0o755);

let runs = 0;
/** One run of the script in a folder of its own; `body` is what the stand-in curl serves (a path). */
function run({ url = REDIS_KEY_URL, fingerprint = REDIS_FINGERPRINT, body = REDIS_KEY, fail = false } = {}) {
  runs += 1;
  const dir = join(scratch, `run-${runs}`);
  mkdirSync(join(dir, "keyrings"), { recursive: true });
  mkdirSync(join(dir, "tmp"));
  const keyring = join(dir, "keyrings", "redis.gpg");
  writeFileSync(keyring, "the keyring before the run\n");
  const log = join(dir, "curl.log");
  writeFileSync(log, "");
  const result = spawnSync("bash", [SCRIPT, url, fingerprint, keyring], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TMPDIR: join(dir, "tmp"),
      FAKE_CURL_LOG: log,
      FAKE_CURL_BODY: body,
      ...(fail ? { FAKE_CURL_FAIL: "1" } : {}),
    },
  });
  // Every run, accepted or refused, removes its temporary folder: no downloaded key, no throwaway GnuPG home is left.
  assert.deepEqual(readdirSync(join(dir, "tmp")), [], "the script's temporary folder is removed");
  return { ...result, keyring, curlArgs: readFileSync(log, "utf8").split("\n").filter(Boolean), dir };
}

/** The fingerprints of the primary keys of a key file, as gpg prints them. */
function primaryFingerprints(file) {
  const home = mkdtempSync(join(scratch, "gnupg-"));
  chmodSync(home, 0o700);
  const out = execFileSync("gpg", ["--batch", "--quiet", "--show-keys", "--with-colons", file], {
    encoding: "utf8",
    env: { ...process.env, GNUPGHOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const fingerprints = [];
  let open = false;
  for (const fields of out.split("\n").map((line) => line.split(":"))) {
    if (fields[0] === "pub") {
      open = true;
    } else if (open && fields[0] === "fpr") {
      fingerprints.push(fields[9]);
      open = false;
    }
  }
  return fingerprints;
}

const OTHER_FINGERPRINT = primaryFingerprints(OTHER_KEY)[0];

describe("apt-signing-key.sh", () => {
  it("[FIX-W89-REDIS-KEY AC1] the fixtures: Redis's key has the fingerprint of Redis's APT page, the other key another", () => {
    assert.deepEqual(primaryFingerprints(REDIS_KEY), [REDIS_FINGERPRINT]);
    assert.match(OTHER_FINGERPRINT, /^[0-9A-F]{40}$/);
    assert.notEqual(OTHER_FINGERPRINT, REDIS_FINGERPRINT);
  });

  it("[FIX-W89-REDIS-KEY AC1] accepts Redis's key and writes it, dearmored, to the keyring (0644), over HTTPS only", () => {
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`now holds the key ${REDIS_FINGERPRINT} of ${REDIS_KEY_URL}`));
    assert.deepEqual(primaryFingerprints(r.keyring), [REDIS_FINGERPRINT]);
    assert.notEqual(
      readFileSync(r.keyring, "latin1").slice(0, 5),
      "-----",
      "dearmored, not the armored file",
    );
    assert.equal(statSync(r.keyring).mode & 0o777, 0o644);
    // curl -fsSL with HTTPS only (also after a redirect), TLS 1.2 or later, and the address it was given.
    for (const arg of ["-fsSL", "--proto", "=https", "--tlsv1.2", REDIS_KEY_URL]) {
      assert.ok(r.curlArgs.includes(arg), `curl got ${arg}: ${r.curlArgs.join(" ")}`);
    }
  });

  it("[FIX-W89-REDIS-KEY AC1] refuses another key, naming both fingerprints, and leaves the keyring as it was", () => {
    const r = run({ body: OTHER_KEY });
    assert.equal(r.status, 1);
    assert.match(
      r.stderr,
      new RegExp(`expected exactly one primary key with the fingerprint ${REDIS_FINGERPRINT}`),
    );
    assert.match(r.stderr, new RegExp(`found 1 \\(${OTHER_FINGERPRINT}\\)`));
    assert.equal(readFileSync(r.keyring, "utf8"), "the keyring before the run\n");
  });

  it("[FIX-W89-REDIS-KEY AC1] refuses Redis's new key when another fingerprint is expected: the revoked key's, or Redis's with its first or its last digit changed", () => {
    // A check that compares only a part of the fingerprint (a long key id, a prefix) would accept one of the last two.
    const oneDigitOff = (fpr, at) => fpr.slice(0, at) + (fpr[at] === "0" ? "1" : "0") + fpr.slice(at + 1);
    for (const expected of [
      REVOKED_FINGERPRINT,
      oneDigitOff(REDIS_FINGERPRINT, 0),
      oneDigitOff(REDIS_FINGERPRINT, 39),
    ]) {
      const r = run({ fingerprint: expected });
      assert.equal(r.status, 1, expected);
      assert.match(r.stderr, new RegExp(`fingerprint ${expected}, found 1 \\(${REDIS_FINGERPRINT}\\)`));
      assert.equal(readFileSync(r.keyring, "utf8"), "the keyring before the run\n");
    }
  });

  it("[FIX-W89-REDIS-KEY AC1] refuses a file with two primary keys, even when one of them is Redis's", () => {
    // Redis's key first, then last: a check of only the first or only the last key would accept one of the files.
    for (const [name, keys] of [
      ["redis-then-other.asc", [REDIS_KEY, OTHER_KEY]],
      ["other-then-redis.asc", [OTHER_KEY, REDIS_KEY]],
    ]) {
      const both = join(scratch, name);
      writeFileSync(both, keys.map((key) => readFileSync(key, "utf8")).join(""));
      const r = run({ body: both });
      assert.equal(r.status, 1, name);
      assert.match(r.stderr, /found 2 \(/);
      assert.ok(r.stderr.includes(REDIS_FINGERPRINT) && r.stderr.includes(OTHER_FINGERPRINT), r.stderr);
      assert.equal(readFileSync(r.keyring, "utf8"), "the keyring before the run\n");
    }
  });

  it("[FIX-W89-REDIS-KEY AC1] refuses an answer that is no key (the error page of the old address)", () => {
    const page = join(scratch, "access-denied.xml");
    writeFileSync(
      page,
      '<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>\n',
    );
    const r = run({ body: page });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /found 0 \(no key\)/);
    assert.equal(readFileSync(r.keyring, "utf8"), "the keyring before the run\n");
  });

  it("[FIX-W89-REDIS-KEY AC1] stops when the download fails, and before it for an address without https:// or a malformed fingerprint", () => {
    const failed = run({ fail: true });
    assert.equal(failed.status, 1);
    assert.match(
      failed.stderr,
      /could not download https:\/\/packages\.redis\.io\/keys\/deb; .* was not changed/,
    );
    assert.equal(readFileSync(failed.keyring, "utf8"), "the keyring before the run\n");
    for (const [args, message] of [
      [{ url: "http://packages.redis.io/keys/deb" }, /must start with https:\/\//],
      [{ fingerprint: REDIS_FINGERPRINT.toLowerCase() }, /40 hexadecimal digits in capitals/],
      [{ fingerprint: REDIS_FINGERPRINT.slice(0, 16) }, /40 hexadecimal digits in capitals/],
    ]) {
      const r = run(args);
      assert.equal(r.status, 1);
      assert.match(r.stderr, message);
      assert.deepEqual(r.curlArgs, [], "nothing downloaded");
      assert.equal(readFileSync(r.keyring, "utf8"), "the keyring before the run\n");
    }
  });
});

describe("the places that take Redis's key", () => {
  const read = (file) => readFileSync(join(ROOT, file), "utf8");
  const call = `apt-signing-key.sh ${REDIS_KEY_URL} ${REDIS_FINGERPRINT} ${REDIS_KEYRING}`;

  it("[FIX-W89-REDIS-KEY AC2] ci.yml's dev-setup job, provision-vm.sh's step packages and the demo page's box B2 call the script with Redis's key", () => {
    const install = parseWorkflow(read(".github/workflows/ci.yml"))
      .get("dev-setup")
      .steps.find((s) => (s.name ?? "").startsWith("Install PostgreSQL 16 and Redis 7.4"));
    assert.ok(install, "the dev-setup job's install step");
    assert.ok(install.run.split("\n").includes(`sudo bash deploy/scripts/${call}`), install.run);
    const packages =
      read("deploy/scripts/provision-vm.sh").match(/^step_packages\(\) \{\n[\s\S]*?\n\}$/m)?.[0] ?? "";
    const fromDeployDir = `  bash "$DEPLOY_DIR/scripts/apt-signing-key.sh" ${REDIS_KEY_URL} ${REDIS_FINGERPRINT} ${REDIS_KEYRING}`;
    assert.ok(packages.split("\n").includes(fromDeployDir), "provision-vm.sh's step_packages");
    assert.ok(
      read("deploy/demo-deployment.html").split("\n").includes(`sudo bash deploy/scripts/${call}`),
      "box B2",
    );
  });

  it("[FIX-W89-REDIS-KEY AC2] the runbooks name Redis's key address, its fingerprint and the revoked fingerprint", () => {
    for (const file of ["docs/mvp/local-development.md", "docs/mvp/deployment-single-vm.md"]) {
      const text = read(file);
      for (const value of [REDIS_KEY_URL, REDIS_FINGERPRINT, REVOKED_FINGERPRINT]) {
        assert.ok(text.includes(value), `${file} names ${value}`);
      }
    }
  });

  it("[FIX-W89-REDIS-KEY AC3] no tracked file but the plans' records downloads from the revoked key's address", () => {
    // git grep exits 1 when nothing matches.
    const grep = spawnSync(
      "git",
      ["grep", "-n", "-E", "packages[.]redis[.]io/gpg([^a-z0-9.]|$)", "--", ".", ":!*/plans/*"],
      {
        cwd: ROOT,
        encoding: "utf8",
        // A hit prints its whole line, and some tracked files hold lines of megabytes (guidebook/dist/content.js, the
        // pages of docs/ota-build): past spawnSync's default 1 MiB, Node kills git (ENOBUFS, status null).
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      },
    );
    assert.equal(grep.error, undefined, `git grep: ${grep.error?.message}`);
    assert.ok(grep.status === 0 || grep.status === 1, grep.stderr);
    const hits = grep.stdout.split("\n").filter(Boolean);
    // A download: curl or wget with the address in the same command (no backtick or pipe between them). Prose that
    // names the revoked address and, elsewhere on its line, curl is no download.
    const downloads = hits.filter((hit) => /\b(curl|wget)\b[^`|]*packages\.redis\.io\/gpg/.test(hit));
    assert.deepEqual(downloads, [], "a download from https://packages.redis.io/gpg");
  });
});

// ---- FIX-W93-DEPLOY-KEYS: the keys of NodeSource, PGDG and Caddy ------------------------------------------------

/**
 * Each vendor's key address, the fingerprint its calls pin, its keyring, the committed copy of what the address served
 * on 2026-12-24 and the number of subkeys in it (the script counts primary keys only, so subkeys are accepted).
 * PGDG's fingerprint is the one PostgreSQL's download page for Ubuntu prints; Caddy's ends in the key id
 * 155B6D79CA56EA34 that Cloudsmith's setup page names; NodeSource publishes none, so its fingerprint is the one of the
 * key its address served that day.
 */
const VENDORS = [
  {
    name: "NodeSource",
    url: "https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key",
    fingerprint: "6F71F525282841EEDAF851B42F59B5F99B1BE0B4",
    keyring: "/etc/apt/keyrings/nodesource.gpg",
    fixture: join(ROOT, "tools/ci/fixtures/nodesource-repo.asc"),
    subkeys: 1,
  },
  {
    name: "PGDG",
    url: "https://www.postgresql.org/media/keys/ACCC4CF8.asc",
    fingerprint: "B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8",
    keyring: "/etc/apt/keyrings/pgdg.gpg",
    fixture: join(ROOT, "tools/ci/fixtures/pgdg-ACCC4CF8.asc"),
    subkeys: 0,
  },
  {
    name: "Caddy",
    url: "https://dl.cloudsmith.io/public/caddy/stable/gpg.key",
    fingerprint: "65760C51EDEA2017CEA2CA15155B6D79CA56EA34",
    keyring: "/etc/apt/keyrings/caddy.gpg",
    fixture: join(ROOT, "tools/ci/fixtures/caddy-stable.asc"),
    subkeys: 3,
  },
];
const [, PGDG, CADDY] = VENDORS;
const REDIS = { name: "Redis", fingerprint: REDIS_FINGERPRINT, fixture: REDIS_KEY };
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The colon records of a key file, as gpg prints them, read in a throwaway home. */
function keyRecords(file) {
  const home = mkdtempSync(join(scratch, "gnupg-"));
  chmodSync(home, 0o700);
  return execFileSync("gpg", ["--batch", "--quiet", "--show-keys", "--with-colons", file], {
    encoding: "utf8",
    env: { ...process.env, GNUPGHOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  })
    .split("\n")
    .map((line) => line.split(":"));
}
const subkeyFingerprints = (file) => {
  const out = [];
  let open = false;
  for (const fields of keyRecords(file)) {
    if (fields[0] === "pub") open = false;
    else if (fields[0] === "sub") open = true;
    else if (open && fields[0] === "fpr") {
      out.push(fields[9]);
      open = false;
    }
  }
  return out;
};

describe("apt-signing-key.sh with the keys of NodeSource, PGDG and Caddy", () => {
  it("[FIX-W93-DEPLOY-KEYS AC2] the fixtures: each copy holds one primary key with the fingerprint its calls pin, and its subkeys", () => {
    for (const v of VENDORS) {
      assert.deepEqual(primaryFingerprints(v.fixture), [v.fingerprint], v.name);
      assert.equal(subkeyFingerprints(v.fixture).length, v.subkeys, v.name);
    }
    assert.ok(CADDY.fingerprint.endsWith("155B6D79CA56EA34"), "Caddy's key id, as Cloudsmith names it");
    const all = [...VENDORS.map((v) => v.fingerprint), REDIS_FINGERPRINT, OTHER_FINGERPRINT];
    assert.equal(new Set(all).size, all.length, "every key is another");
  });

  it("[FIX-W93-DEPLOY-KEYS AC2] accepts each vendor's key, subkeys and all, and writes it, dearmored, to the keyring (0644), over HTTPS only", () => {
    for (const v of VENDORS) {
      const r = run({ url: v.url, fingerprint: v.fingerprint, body: v.fixture });
      assert.equal(r.status, 0, `${v.name}: ${r.stderr}`);
      assert.match(r.stdout, new RegExp(`now holds the key ${v.fingerprint} of ${escapeRe(v.url)}\\n$`));
      assert.deepEqual(primaryFingerprints(r.keyring), [v.fingerprint], v.name);
      assert.deepEqual(subkeyFingerprints(r.keyring), subkeyFingerprints(v.fixture), v.name);
      assert.notEqual(readFileSync(r.keyring, "latin1").slice(0, 5), "-----", `${v.name}: dearmored`);
      assert.equal(statSync(r.keyring).mode & 0o777, 0o644, v.name);
      for (const arg of ["-fsSL", "--proto", "=https", "--tlsv1.2", v.url]) {
        assert.ok(r.curlArgs.includes(arg), `${v.name}: curl got ${arg}: ${r.curlArgs.join(" ")}`);
      }
    }
  });

  it("[FIX-W93-DEPLOY-KEYS AC2] refuses another key at each vendor's address, naming both fingerprints, and leaves the keyring as it was", () => {
    // Each address serving the next vendor's key and Redis's: a key changed at the source is refused, whoever made it.
    for (const [i, v] of VENDORS.entries()) {
      for (const other of [VENDORS[(i + 1) % VENDORS.length], REDIS]) {
        const r = run({ url: v.url, fingerprint: v.fingerprint, body: other.fixture });
        assert.equal(r.status, 1, `${v.name} serving ${other.name}'s key`);
        assert.match(
          r.stderr,
          new RegExp(`fingerprint ${v.fingerprint}, found 1 \\(${other.fingerprint}\\); .* was not changed`),
        );
        assert.equal(readFileSync(r.keyring, "utf8"), "the keyring before the run\n");
      }
    }
  });

  it("[FIX-W93-DEPLOY-KEYS AC2] refuses each vendor's key when the expected fingerprint has its first or its last digit changed, or is one of its subkeys'", () => {
    const oneDigitOff = (fpr, at) => fpr.slice(0, at) + (fpr[at] === "0" ? "1" : "0") + fpr.slice(at + 1);
    for (const v of VENDORS) {
      for (const expected of [
        oneDigitOff(v.fingerprint, 0),
        oneDigitOff(v.fingerprint, 39),
        ...subkeyFingerprints(v.fixture),
      ]) {
        const r = run({ url: v.url, fingerprint: expected, body: v.fixture });
        assert.equal(r.status, 1, `${v.name}: ${expected}`);
        assert.match(r.stderr, new RegExp(`fingerprint ${expected}, found 1 \\(${v.fingerprint}\\)`));
        assert.equal(readFileSync(r.keyring, "utf8"), "the keyring before the run\n");
      }
    }
  });
});

describe("the places that take the vendors' keys", () => {
  const read = (file) => readFileSync(join(ROOT, file), "utf8");
  const scriptCall = (v) => `apt-signing-key.sh ${v.url} ${v.fingerprint} ${v.keyring}`;

  it("[FIX-W93-DEPLOY-KEYS AC3] provision-vm.sh's step packages takes every vendor's key through the script, before the source line that names its keyring", () => {
    const packages =
      read("deploy/scripts/provision-vm.sh").match(/^step_packages\(\) \{\n[\s\S]*?\n\}$/m)?.[0] ?? "";
    const lines = packages.split("\n");
    const redis = { url: REDIS_KEY_URL, fingerprint: REDIS_FINGERPRINT, keyring: REDIS_KEYRING };
    for (const v of [...VENDORS, redis]) {
      const at = lines.indexOf(
        `  bash "$DEPLOY_DIR/scripts/apt-signing-key.sh" ${v.url} ${v.fingerprint} ${v.keyring}`,
      );
      assert.ok(at >= 0, `step_packages calls the script for ${v.url}`);
      const source = lines.findIndex((line) => line.includes(`[signed-by=${v.keyring}]`));
      assert.ok(source > at, `the source line of ${v.keyring} comes after its key`);
    }
    assert.equal(
      lines.filter((line) => line.includes("apt-signing-key.sh")).length,
      4,
      "four keys, four calls",
    );
    assert.deepEqual(
      lines.filter((line) => /\bcurl\s+-|--dearmor/.test(line)),
      [],
      "no other download (curl and its options), no dearmor",
    );
  });

  it("[FIX-W93-DEPLOY-KEYS AC3] ci.yml's dev-setup job and the demo page's box B2 take PGDG's key through the script", () => {
    const install = parseWorkflow(read(".github/workflows/ci.yml"))
      .get("dev-setup")
      .steps.find((s) => (s.name ?? "").startsWith("Install PostgreSQL 16 and Redis 7.4"));
    assert.ok(install, "the dev-setup job's install step");
    const run = install.run.split("\n");
    assert.ok(run.includes(`sudo bash deploy/scripts/${scriptCall(PGDG)}`), install.run);
    assert.deepEqual(
      run.filter((line) => /\bcurl\s+-|--dearmor/.test(line)),
      [],
      "no other download in the step",
    );
    const page = read("deploy/demo-deployment.html").split("\n");
    assert.ok(page.includes(`sudo bash deploy/scripts/${scriptCall(PGDG)}`), "box B2");
    assert.deepEqual(
      page.filter((line) => /--dearmor/.test(line)),
      [],
      "no dearmor on the page",
    );
  });

  it("[FIX-W93-DEPLOY-KEYS AC4] the VM runbook names every vendor's key address and fingerprint, and the one-off line for an older VM", () => {
    const runbook = read("docs/mvp/deployment-single-vm.md");
    for (const v of VENDORS) {
      assert.ok(
        runbook.includes(v.url) && runbook.includes(v.fingerprint),
        `the runbook names ${v.name}'s key`,
      );
    }
    // R1, the owner's "(i) One-off runbook line (Recommended)" of 2026-12-24: the line, and no open point left.
    const oneOff = `sudo bash /srv/velexis/current/deploy/scripts/apt-signing-key.sh ${REDIS_KEY_URL} ${REDIS_FINGERPRINT} ${REDIS_KEYRING}`;
    assert.ok(runbook.split("\n").includes(oneOff), "the one-off line");
    assert.ok(
      !runbook.includes("What such a VM must do beyond that page is not settled yet"),
      "the open point is answered",
    );
    const local = read("docs/mvp/local-development.md");
    assert.ok(
      local.includes(PGDG.url) && local.includes(PGDG.fingerprint),
      "local-development.md names PGDG's key",
    );
  });

  it("[FIX-W93-DEPLOY-KEYS AC4] no tracked file but the plans' records pipes a downloaded key into gpg --dearmor", () => {
    const grep = spawnSync(
      "git",
      ["grep", "-n", "-e", "--dearmor", "--", ".", ":!*/plans/*", ":!tools/ci/apt-signing-key.test.mjs"],
      {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024, // the built guidebook's lines (see the AC3 case above)
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      },
    );
    assert.equal(grep.error, undefined, `git grep: ${grep.error?.message}`);
    assert.ok(grep.status === 0 || grep.status === 1, grep.stderr);
    const piped = grep.stdout
      .split("\n")
      .filter(Boolean)
      .filter((hit) => /\b(curl|wget)\b[^`]*\|[^`]*--dearmor/.test(hit));
    assert.deepEqual(piped, [], "a download piped into gpg --dearmor");
  });
});
