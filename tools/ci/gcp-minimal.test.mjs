// The minimal toy-VM Google Cloud guide, deploy/gcp-deployment/gcp-minimal.html, against the repository (task X-078).
// Run: node --test tools/ci/*.test.mjs (ci.yml's build-test job runs every test of this folder, so this test needs no
// workflow change).
//
// The page is one HTML file with three scripts: #tpl-setenv (the full guide's env-file setter, byte for byte),
// #guide-logic (its rules without the DOM: the inputs, the derived host names and the two generated boxes) and
// #guide-ui (the DOM). This test reads the page as text with its own small parser (the X-077 test exports nothing),
// runs #guide-logic in node:vm with an empty global object, and checks the page against the repository:
// pageProblems() gives one { item, message } per problem, item AC1 to AC9 of X-078's Acceptance (the tenth is the
// owner's human step): the folder holds exactly the two pages; the head and Content-Security-Policy of the full guide,
// nothing loaded or stored, no injected code, allowed links; the provision-vm.sh --steps lists against ALL_STEPS; the
// env lines against deploy/env/*.env.example, the setter, envToken and shQuote; the input patterns against the code;
// cp -a and the order of the steps; Mailpit's pin, checksum, unit and SMTP address; nothing forbidden in the file; the
// cited paths and the PKFare line. Then each item fails, naming itself, on a scratch copy of the page (or of a
// repository file it reads) with one wrong item (MUTATIONS, as in gcp-deployment.test.mjs).
//
// The checks read what the shell, systemd, Mailpit and the browser read, not one spelling: every command of a line
// (split at ;, &&, ||, | and a lone & outside quotes, a $( … ) its own command), each judged on its own, and the
// script it runs whatever form of sudo comes first (--steps=<list>, which provision-vm.sh refuses, is a problem); the
// last of a repeated flag or unit key (an empty one resets it); the unit file as its one heredoc writes it, no other
// line of the boxes naming it or a systemd unit folder; Mailpit run only as the unit, `mailpit version` and
// `mailpit readyz`, whatever prefix or shell -c comes before it, never through systemd-run or a shell fed from a pipe,
// the word mailpit never inside a word the parse does not read as a command (python3 -c '…', tmux '…') and --smtp or
// --listen nowhere but in readyz's check of 127.0.0.1; the release put under /srv (also named as a relative
// srv/velexis) only by the copy line's cp -a, and no box linking a file (cp -l or -s, ln, link, rsync --link-dest)
// wherever it points; no assignment to location (the URL and the session history store nothing); the first of two
// equal ids; a link's host through the URL parser; the inputs' patterns through validate() and the copied functions
// through what they return. The text's inline commands, one line each as the browser shows them, are checked too:
// they run provision-vm.sh only with --steps, run no Mailpit, and write (an editor and a root command that is not a
// read included) no env file, no unit and nothing under /srv.
// AC8 reads the page as written, decoded and as shown, so no entity or tag between the parts hides a value; it takes
// any dotted word as a host but the file names and NOT_HOSTS, an IPv6 literal but ::1 and 2001:db8::/32 as an address
// (:: and 0.0.0.0 as every address), any pair of capitalised words outside PHRASES as a personal name, and never
// prints the repository owner's or an author's name it finds. AC9 takes a repository path with or without ./.
//
// It needs git and never the network. Every sample is a reserved name (example.net, 203.0.113.10); secret samples are
// built at run time, so this file holds no real-looking value. The page's source notes name files, never lines, so no
// line moved elsewhere can break it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isIPv6 } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const FOLDER = "deploy/gcp-deployment";
const PAGE = `${FOLDER}/gcp-minimal.html`;
const FULL = `${FOLDER}/index.html`;
const ENV_DIR = "deploy/env";
const PROVISION = "deploy/scripts/provision-vm.sh";
const PACK = "deploy/scripts/pack-release.sh";
const BUILD_CADDY = "deploy/caddy/build/build-caddy.sh";
const OTA_CONFIG = "ota/backend/src/config.ts";
const PLATFORM_CONFIG = "platform/backend/src/config.ts";
const CI = ".github/workflows/ci.yml";
const NVMRC = ".nvmrc";
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const ITEMS = ["AC1", "AC2", "AC3", "AC4", "AC5", "AC6", "AC7", "AC8", "AC9"];

/** AC6: the steps in the order of X-078's specification (C.1 to C.15, then E), each with what its text must hold. */
const STEPS = [
  ["ssh", /apt-get install -y git unzip tmux/],
  ["machine", /\/etc\/os-release/],
  ["ports", /Allow HTTPS traffic/],
  ["ip", /External IP/],
  ["dns", /\*\.platform/],
  ["dns-check", /getent ahostsv4/],
  ["code", /git clone /],
  ["provision-1", /Provisioning, run 1/],
  ["build", /pack-release\.sh/],
  ["provision-2", /CADDY_BINARY=/],
  ["setter", /velexis-setenv\.sh/],
  ["env", /setenv\.sh \/etc\/velexis\/caddy\.env/],
  ["provision-3", /Provisioning, run 3/],
  ["mailpit", /mailpit\.service/],
  ["read-mail", /api\/v1\/message/],
  ["deploy", /velexis-deploy/],
  ["admin", /admin:grant/],
  ["amadeus", /amadeus\/offices/],
  ["ota", /otas\/new/],
  ["book", /4242 4242 4242 4242/],
];

/** AC2: the hosts an https link may name. */
const LINK_HOSTS = [
  "console.cloud.google.com",
  "docs.cloud.google.com",
  "dashboard.stripe.com",
  "docs.stripe.com",
  "github.com",
];
/** AC8: the registered domains of the vendors whose hosts the page may name. */
const VENDOR_DOMAINS = ["google.com", "github.com", "stripe.com", "amadeus.com"];
/** AC8: the one card number the page may hold, Stripe's documented test card. */
const TEST_CARD = "4242424242424242";
/** AC9: the folders whose paths in <code> are taken as repository paths. */
const REPO_DIRS = ["deploy/", "platform/", "ota/", "docs/", "tools/", "packages/", ".github/", "guidebook/"];
/** AC9: a repository path anywhere in the page's text or boxes, with or without a leading ./ (it must exist). */
const REPO_PATH =
  /(?<![\w./~$-])(?:\.\/)?(?:deploy|platform|ota|docs|tools|packages|guidebook|\.github)\/[A-Za-z0-9._/-]*[A-Za-z0-9_-]/g;
/** AC9: the tasks the PKFare line names. */
const PKFARE_TASKS = ["PBE-083", "PBE-084", "PAD-018"];
/** AC2: the scripts of the page, each once, and its two secret inputs. */
const SCRIPT_IDS = ["tpl-setenv", "guide-logic", "guide-ui"];
const SECRET_INPUTS = ["STRIPE_SK_TEST", "STRIPE_WHSEC_TEST"];
/** AC6: the command that only the boxes of these steps may run. */
const KEY_COMMANDS = [
  [/\bvelexis-deploy\b/, ["deploy"]],
  [/\badmin:grant\b/, ["admin"]],
  [/\bpack-release\.sh\b/, ["build"]],
  [/\/usr\/local\/bin\/mailpit\b|\bmailpit\.service\b/, ["mailpit"]],
  [/\bprovision-vm\.sh\b/, ["provision-1", "provision-2", "provision-3"]],
];
/** AC7: the options the Mailpit unit may give (each once), and those that take a value. */
const MAILPIT_OPTIONS = ["smtp", "listen", "database", "disable-version-check"];
const MAILPIT_VALUED = ["smtp", "listen", "database"];
/**
 * AC8: a dotted word whose last label is 2 to 63 letters is taken as a host, unless that label is a file extension or
 * the word is one of the page's own dotted words that are no host (DNS record names, event names, Python calls, CSS
 * selectors).
 */
const FILE_EXTENSIONS = new Set(
  "sh ts mjs cjs js md html htm env example yml yaml json service timer target db gz tar txt conf old py sql".split(
    " ",
  ),
);
const NOT_HOSTS = new Set([
  "admin.granted",
  "admin.ota",
  "admin.platform",
  "api.ota",
  "api.platform",
  "button.show",
  "charge.dispute.created",
  "charge.refund.updated",
  "charge.refunded",
  "json.loads",
  "pre.cmd",
  "re.findall",
  "sys.exit",
  "sys.stdin.read",
  "u.rstrip",
]);
/**
 * AC8: the pairs of capitalised words the page uses. Any other pair looks like a personal name: add a pair here only
 * when it is a product, a label or a sentence's start. Words in capitals (VM, OTA) and A, An, The are left out.
 */
const PHRASES = new Set([
  "Amadeus Enterprise",
  "Choose Save",
  "GitHub Deploy",
  "Google Cloud",
  "Install Mailpit",
  "Let's Encrypt",
  "Stripe Dashboard",
  "Velexis Caddy",
  "Velexis PKFare",
]);

// ---- A small reader of the page ------------------------------------------------------------------------------------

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
const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: "\u00a0", hellip: "\u2026" };
/** Entities decoded in one pass, so "&amp;lt;" gives "&lt;". */
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (all, e) => {
    if (e[0] === "#")
      return String.fromCodePoint(
        e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1)),
      );
    return ENTITIES[e] ?? all;
  });
function attributesOf(text) {
  const attrs = {};
  for (const m of text.matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    attrs[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

/**
 * The page as elements { index, tag, attrs, start, openEnd, contentEnd, end, line, parent } in document order (start
 * and end tags, void elements, the raw text of script, style, textarea and title; comments skipped), and what the
 * checks read: the scripts by id, the boxes, the steps, the source notes and the controls.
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
    if (VOID.has(tag) || /\/\s*$/.test(m[3])) continue;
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
  const ancestors = (el) => {
    const out = [];
    for (let p = el.parent; p >= 0; p = elements[p].parent) out.push(elements[p]);
    return out;
  };
  const byTag = (tag) => elements.filter((e) => e.tag === tag);
  const ids = new Set(elements.map((e) => e.attrs.id).filter((id) => id !== undefined));
  const stepOf = (el) =>
    ancestors(el).find((a) => a.attrs["data-step"] !== undefined)?.attrs["data-step"] ?? "";
  const boxes = byTag("pre")
    .filter((e) => classes(e).includes("cmd"))
    .map((el) => ({
      el,
      where: el.attrs["data-where"],
      gen: el.attrs["data-gen"],
      text: text(el),
      step: stepOf(el),
    }));
  return {
    html,
    elements,
    lineAt,
    inner,
    text,
    classes,
    ancestors,
    byTag,
    ids,
    boxes,
    // The first element of an id, as getElementById gives it.
    scriptById: byTag("script").reduce(
      (map, e) => (map.has(e.attrs.id ?? "") ? map : map.set(e.attrs.id ?? "", e)),
      new Map(),
    ),
    steps: elements.filter((e) => e.attrs["data-step"] !== undefined),
    notes: elements.filter((e) => classes(e).includes("src") || e.attrs["data-src"] !== undefined),
    controls: elements.filter((e) => ["input", "select", "textarea"].includes(e.tag)),
  };
}
/** The text of #tpl-setenv without the line break that follows its start tag. */
function setterOf(page) {
  const el = page.scriptById.get("tpl-setenv");
  const text = el ? page.inner(el) : "";
  return text.startsWith("\n") ? text.slice(1) : text;
}
/** Runs #guide-logic in node:vm with an empty global object and returns its `name` (the full guide: VelexisGcpGuide). */
function loadLogic(page, name = "VelexisGcpMinimal") {
  const el = page.scriptById.get("guide-logic");
  if (!el) throw new Error("the page has no #guide-logic");
  const context = Object.create(null);
  vm.runInNewContext(page.inner(el), context, { timeout: 2000 });
  const G = context[name];
  if (G === null || typeof G !== "object") throw new Error(`#guide-logic set no globalThis.${name}`);
  return G;
}
/** The text of `function name(…) { … }` at 8 spaces in a script, up to its closing line; null when there is none. */
function functionText(script, name) {
  const m = new RegExp(`\\n        (?:async )?function ${name}\\(`).exec(script);
  if (!m) return null;
  const end = script.indexOf("\n        }\n", m.index + 1);
  return end < 0 ? null : script.slice(m.index + 1, end + "\n        }".length);
}
/** What a browser shows of the page: scripts, styles, comments and tags left out, entities decoded. */
const visibleText = (html) =>
  decode(
    html
      .replace(/<script\b[\s\S]*?<\/script\s*>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style\s*>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]*>/g, ""),
  );
/**
 * The string literals (each part of a template literal on its own) and the comments of a script, as their texts. A
 * small lexer: a slash starts a regular expression where an expression may start, as in Prettier-formatted code.
 */
function jsPieces(code) {
  const pieces = [];
  const braces = []; // per open ${ of a template literal: the depth of the { inside it
  let i = 0;
  let regexOk = true;
  const n = code.length;
  const template = () => {
    const start = i;
    while (i < n) {
      if (code[i] === "\\") i += 2;
      else if (code[i] === "`") {
        pieces.push(code.slice(start, i));
        i += 1;
        regexOk = false;
        return;
      } else if (code[i] === "$" && code[i + 1] === "{") {
        pieces.push(code.slice(start, i));
        i += 2;
        braces.push(0);
        regexOk = true;
        return;
      } else i += 1;
    }
    pieces.push(code.slice(start));
  };
  while (i < n) {
    const c = code[i];
    if (c === "/" && code[i + 1] === "/") {
      const end = code.indexOf("\n", i);
      pieces.push(code.slice(i + 2, end < 0 ? n : end));
      i = end < 0 ? n : end;
    } else if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      pieces.push(code.slice(i + 2, end < 0 ? n : end));
      i = end < 0 ? n : end + 2;
    } else if (c === '"' || c === "'") {
      const start = (i += 1);
      while (i < n && code[i] !== c && code[i] !== "\n") i += code[i] === "\\" ? 2 : 1;
      pieces.push(code.slice(start, i));
      i += 1;
      regexOk = false;
    } else if (c === "`") {
      i += 1;
      template();
    } else if (c === "/" && regexOk) {
      let inClass = false;
      for (i += 1; i < n && code[i] !== "\n"; i += 1) {
        if (code[i] === "\\") i += 1;
        else if (code[i] === "[") inClass = true;
        else if (code[i] === "]") inClass = false;
        else if (code[i] === "/" && !inClass) break;
      }
      for (i += 1; /[a-z]/i.test(code[i] ?? "");) i += 1;
      regexOk = false;
    } else if (c === "{") {
      if (braces.length > 0) braces[braces.length - 1] += 1;
      i += 1;
      regexOk = true;
    } else if (c === "}" && braces.length > 0 && braces.at(-1) === 0) {
      braces.pop();
      i += 1;
      template();
    } else if (/[A-Za-z0-9_$]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(code[i])) i += 1;
      regexOk = /^(?:return|typeof|case|in|of|new|delete|void|throw|else|do|instanceof|yield|await)$/.test(
        code.slice(start, i),
      );
    } else {
      if (c === "}" && braces.length > 0) braces[braces.length - 1] -= 1;
      if (!/\s/.test(c)) regexOk = !/[)\]}]/.test(c);
      i += 1;
    }
  }
  return pieces;
}
/** The dotted words of a text that AC8 takes as hosts (see FILE_EXTENSIONS and NOT_HOSTS), in lower case. */
function hostsIn(text) {
  const out = [];
  for (const m of text.matchAll(/(?<![\w.@-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}(?![\w-])/gi)) {
    const host = m[0].toLowerCase();
    if (!FILE_EXTENSIONS.has(host.split(".").pop()) && !NOT_HOSTS.has(host)) out.push(host);
  }
  return out;
}
/** A value as the setter writes it: envToken's quotes taken off ('…' as it is, "…" with its backslashes undone). */
function unquoted(token) {
  if (/^'[^']*'$/.test(token)) return token.slice(1, -1);
  if (/^"(?:[^"\\]|\\.)*"$/.test(token)) return token.slice(1, -1).replace(/\\(.)/g, "$1");
  return token;
}
/**
 * A line as the shell splits it, enough for the checks: its simple commands, each { text, words }. A command ends at
 * ;, &&, ||, |, a lone & (not the & of >&, &> or 2>&1) and the parentheses of a subshell, outside quotes only, so a
 * quoted | or ; stays in its word. A $( … ) or ` … ` substitution, also inside "…", is a command of its own and stands
 * as $(…) in the command around it. An unquoted # that starts a word ends the line. The words have their quotes and
 * backslashes taken off, so 'a b' is one word.
 */
function shellCommands(line) {
  const out = [];
  const fresh = (close) => ({ text: "", words: [], word: null, quote: "", depth: 0, close });
  const levels = [fresh("")];
  const endWord = (l) => {
    if (l.word !== null) l.words.push(l.word);
    l.word = null;
  };
  const endCommand = (l) => {
    endWord(l);
    const text = l.text.trim();
    if (text !== "") out.push({ text, words: l.words });
    l.text = "";
    l.words = [];
  };
  const add = (l, raw, value = raw) => {
    l.text += raw;
    l.word = (l.word ?? "") + value;
  };
  const close = () => {
    const inner = levels.pop();
    endCommand(inner);
    add(levels.at(-1), inner.close === "`" ? "`…`" : "$(…)");
  };
  for (let i = 0; i < line.length; i += 1) {
    const l = levels.at(-1);
    const c = line[i];
    const next = line[i + 1] ?? "";
    if (l.quote === "'") {
      if (c === "'") {
        l.quote = "";
        l.text += c;
      } else add(l, c);
    } else if (c === "\\") {
      add(l, c + next, next);
      i += 1;
    } else if ((c === "$" && next === "(") || (c === "`" && l.close !== "`")) {
      levels.push(fresh(c === "`" ? "`" : ")"));
      if (c === "$") i += 1;
    } else if (
      (c === "`" && l.close === "`") ||
      (c === ")" && l.close === ")" && l.quote === "" && l.depth === 0)
    ) {
      close();
    } else if (l.quote === '"') {
      if (c === '"') {
        l.quote = "";
        l.text += c;
      } else add(l, c);
    } else if (c === "'" || c === '"') {
      l.quote = c;
      add(l, c, "");
    } else if (c === "#" && l.word === null) {
      break;
    } else if (/\s/.test(c)) {
      endWord(l);
      l.text += c;
    } else if ((c === "&" && next === "&") || (c === "|" && next === "|")) {
      endCommand(l);
      i += 1;
    } else if (c === ";" || c === "|" || (c === "&" && !/[<>]$/.test(l.text) && next !== ">")) {
      endCommand(l);
    } else if (c === "(" || c === ")") {
      endCommand(l);
      l.depth = Math.max(0, l.depth + (c === "(" ? 1 : -1));
    } else add(l, c);
  }
  while (levels.length > 1) close();
  endCommand(levels[0]);
  return out;
}
/** The simple commands of a line as their texts (shellCommands). */
const commandsOf = (line) => shellCommands(line).map((c) => c.text);
/** A shell as a command word: sh, bash, dash, zsh or ksh, with or without a path. */
const SHELL = /^(?:\S*\/)?(?:ba|da|z|k)?sh$/;
/**
 * The simple commands of a line (shellCommands) and, in turn, those of each script a command hands to a shell (sh -c,
 * bash -lc, su -c, --command=…) or to env -S, as the shell would run them. Each command has `handed`, the indexes of
 * its words that are such a script (read as commands of their own).
 */
function commandsDeep(line) {
  const out = [];
  const queue = shellCommands(line);
  while (queue.length > 0) {
    const command = queue.shift();
    const handed = new Set();
    out.push({ ...command, handed });
    const { words } = command;
    words.forEach((w, k) => {
      const script = /^(?:--command|--split-string)=([\s\S]*)$/.exec(w)?.[1];
      if (script !== undefined) {
        queue.push(...shellCommands(script));
        handed.add(k);
      } else if (
        k + 1 < words.length &&
        (/^(?:-[A-Za-z]*c|--command)$/.test(w)
          ? words.slice(0, k).some((v) => SHELL.test(v) || /^(?:\S*\/)?(?:su|runuser)$/.test(v))
          : /^(?:-S|--split-string)$/.test(w) && words.slice(0, k).some((v) => /^(?:\S*\/)?env$/.test(v)))
      ) {
        queue.push(...shellCommands(words[k + 1]));
        handed.add(k + 1);
      }
    });
  }
  return out;
}
/**
 * A command line that writes a file: a redirection (>), tee, an in-place edit (sed or perl with -i or --in-place), a
 * command that copies, moves, links or cuts a file (cp, install, mv, ln, dd, rsync, truncate), or an editor (sudoedit,
 * nano, vi and the others).
 */
const WRITES_FILE =
  />|\btee\b|\b(?:sed|perl)\b.*\s(?:-[a-zA-Z]*i|--in-place)|(?:^|[\s;&|(/])(?:cp|install|mv|ln|dd|rsync|truncate|sudoedit|nano|pico|vi|vim|nvim|ex|ed|emacs|editor|sensible-editor|mcedit|micro|joe)(?=\s|$)/;
/** A command that runs as root: sudo (also sudo -e), sudoedit, doas, pkexec, su (also su -c) or run0. */
const ROOTED = /^(?:sudo|sudoedit|doas|pkexec|su|run0)\b/;
/** AC7: the unit file, the header line of the one heredoc that writes it, and that heredoc's end. */
const UNIT_FILE = "/etc/systemd/system/mailpit.service";
const UNIT_HEADER = `sudo tee ${UNIT_FILE} >/dev/null <<'VELEXIS_END_OF_UNIT'`;
const UNIT_END = "VELEXIS_END_OF_UNIT";
/** AC7: what names the unit or a folder systemd reads units from (a drop-in or a copy there changes Mailpit too). */
const UNIT_PLACES =
  /mailpit\.service|\/(?:etc|run|lib|usr\/lib|usr\/local\/lib)\/systemd(?![\w-])|\.config\/systemd(?![\w-])/;
/** A systemd unit: its [Service] keys, each with all its values in order (continuation lines joined). */
function serviceOf(unit) {
  const keys = new Map();
  let section = "";
  for (const raw of unit.replace(/\\\n/g, " ").split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const head = /^\[([^\]]+)\]$/.exec(line);
    if (head) section = head[1];
    else if (section === "Service") {
      const kv = /^([A-Za-z0-9]+)\s*=\s*(.*)$/.exec(line);
      if (kv) keys.set(kv[1], [...(keys.get(kv[1]) ?? []), kv[2].trim()]);
    }
  }
  return keys;
}
/** The names of the repository's authors and committers (bots and Claude left out); null when git gives none. */
function authorNames(root) {
  let out = "";
  try {
    out = execFileSync("git", ["log", "--format=%an%n%cn"], {
      cwd: root,
      env: GIT_ENV,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null;
  }
  const names = new Set(out.split("\n").map((n) => n.trim()));
  names.delete("");
  if (names.size === 0) return null;
  return [...names].filter((n) => !/\[bot\]$|^(?:Claude|GitHub|dependabot)$/i.test(n));
}

// ---- Small readers of the repository's files -------------------------------------------------------------------------

/** The `^NAME=value` lines (column 0) of an env file's text, as [name, value]. */
const assignments = (text) =>
  text
    .split("\n")
    .map((line) => /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line))
    .filter(Boolean)
    .map((m) => [m[1], m[2]]);
/** The body of the regular-expression literal after `anchor` in text, as RegExp.source gives it, or null. */
function regexAfter(text, anchor) {
  const at = text.indexOf(anchor);
  if (at < 0) return null;
  const start = text.indexOf("/", at + anchor.length);
  if (start < 0) return null;
  let inClass = false;
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text[i];
    if (c === "\\") i += 1;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass)
      return { source: text.slice(start + 1, i), flags: /^[a-z]*/.exec(text.slice(i + 1))[0] };
    else if (c === "\n") return null;
  }
  return null;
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
/** Luhn's check of a string of digits. */
function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}
/** The GitHub owner of the repository's origin (or GITHUB_REPOSITORY in Actions), or "" when neither names one. */
function repositoryOwner(root) {
  let url = "";
  try {
    url = execFileSync("git", ["remote", "get-url", "origin"], { cwd: root, env: GIT_ENV, encoding: "utf8" });
  } catch {
    url = "";
  }
  const fromUrl = /github\.com[/:]([A-Za-z0-9-]+)\//.exec(url)?.[1];
  return fromUrl ?? (process.env.GITHUB_REPOSITORY ?? "").split("/")[0] ?? "";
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
    list: (dir) => (note(`${dir}/`), readdirSync(join(root, dir))),
  };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (list) => [...list].sort();
const parts = (...words) => words.join("");

/** The inputs of every check: reserved names, a TEST-NET address, and secrets made at run time. */
const SAMPLE = Object.freeze({
  REPO_URL: "https://github.com/example/velexis-ota",
  DOMAIN: "example.net",
  VM_IP: "203.0.113.10",
  ACME_EMAIL: "owner@example.net",
  ADMIN_EMAIL: "admin@example.net",
  STRIPE_SK_TEST: ["sk", "test", "x".repeat(24)].join("_"),
  STRIPE_PK_TEST: ["pk", "test", "x".repeat(24)].join("_"),
  STRIPE_WHSEC_TEST: ["whsec", "x".repeat(32)].join("_"),
});

/** The setter calls of a box's text: { file, lines: [[NAME, value]] } per heredoc to ~/velexis-setenv.sh. */
function setterCalls(text) {
  const calls = [];
  const re =
    /^sudo -n bash ~\/velexis-setenv\.sh \/etc\/velexis\/(\S+) <<'VELEXIS_END_OF_VALUES'\n([\s\S]*?)^VELEXIS_END_OF_VALUES$/gm;
  for (const m of text.matchAll(re)) calls.push({ file: m[1], lines: assignments(m[2]) });
  return calls;
}

// ---- The checks --------------------------------------------------------------------------------------------------

/** AC8: the repository's GitHub owner and its authors' names, read once from ROOT's git (never printed). */
let rootOwner;
let rootAuthors;
const OWNER = () => (rootOwner ??= repositoryOwner(ROOT));
const AUTHORS = () => (rootAuthors === undefined ? (rootAuthors = authorNames(ROOT)) : rootAuthors);

/**
 * The problems of the page under root, [{ item, message }], one per problem of the items AC1 to AC9; AC1's git part
 * runs in ROOT only. A check that cannot run reports that as its problem; [] means the page is right. `owner` and
 * `authors` (AC8) default to ROOT's, so a scratch copy is checked against them too.
 */
function pageProblems(root, { record, owner = OWNER(), authors = AUTHORS() } = {}) {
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
  const fullHtml = repo.read(FULL);
  const page = parsePage(html);
  const full = parsePage(fullHtml);
  const at = (el) => `line ${el.line}`;
  const lineOf = (offset) => `line ${page.lineAt(offset)}`;
  let G = null;
  let loadError = null;
  try {
    G = loadLogic(page);
  } catch (error) {
    loadError = error;
  }
  const setter = setterOf(page);
  // Every box as Copy gives it: the static ones as written, the generated ones with the sample values.
  const generated = new Map();
  if (G) {
    try {
      for (const box of G.boxes(SAMPLE, setter))
        generated.set(box.id, G.textOf(box.segments, { reveal: true }));
    } catch (error) {
      loadError = error;
    }
  }
  const boxes = page.boxes.map((b) => ({ ...b, text: b.gen ? (generated.get(b.gen) ?? "") : b.text }));
  // The boxes a shell runs as the page's own commands: the setter box is the full guide's script (AC4 checks it).
  const ownBoxes = boxes.filter((b) => b.gen !== "setter");
  const needLogic = () => {
    if (!G || loadError) throw new Error(`#guide-logic does not run: ${loadError?.message ?? "no logic"}`);
  };
  const logicText = (p) => {
    const el = p.scriptById.get("guide-logic");
    return el ? p.inner(el) : "";
  };
  const uiText = (p) => {
    const el = p.scriptById.get("guide-ui");
    return el ? p.inner(el) : "";
  };
  // The page as a browser shows it, and decoded (AC8 reads both, so an entity hides nothing).
  const shown = visibleText(html);
  const decoded = decode(html);
  // The controls that are no input of #guide-logic (AC5, AC8 and AC9 each report their kind).
  const extraControls = () => {
    needLogic();
    const ids = new Set(G.INPUTS.map((i) => `in-${i.id}`));
    return page.controls.filter((e) => !ids.has(e.attrs.id ?? ""));
  };
  const labelOf = (e) => {
    const label = e.attrs.id ? page.byTag("label").find((l) => l.attrs.for === e.attrs.id) : undefined;
    return `${e.attrs.id ?? ""} ${e.attrs.name ?? ""} ${label ? page.text(label) : ""}`;
  };
  const isCardControl = (e) => /card|\bpan\b|cvc|cvv|expir/i.test(labelOf(e));
  /** The <code> of the text (troubleshooting, for example), not of a box: commands the owner may run too. */
  const inlineCode = () => page.byTag("code").filter((e) => !page.ancestors(e).some((a) => a.tag === "pre"));
  /** An inline <code> as the browser shows it and the owner copies it: one line, its white space collapsed. */
  const inlineText = (e) => page.text(e).replace(/\s+/g, " ").trim();
  /** A command that only reads a file (AC4, AC6). */
  const readOnly = (text) =>
    /^(?:sudo\s+)?(?:cat|test|grep|ls|stat|head|tail)\s/.test(text) && !/>|\btee\b|-i\b/.test(text);
  /**
   * An inline <code> as a command line: in a "You see" block, the <…> placeholders of an output line
   * (/etc/velexis/<file>.env) are left out, so they count as no redirection.
   */
  const inlineLine = (e) => {
    const see = page.ancestors(e).some((a) => page.classes(a).includes("see"));
    return see ? inlineText(e).replace(/<[A-Za-z][\w -]*>/g, "") : inlineText(e);
  };
  /** An inline command line that writes (WRITES_FILE) or runs a command as root (ROOTED) that is not a read. */
  const writesInline = (line) =>
    WRITES_FILE.test(line) || commandsOf(line).some((c) => ROOTED.test(c) && !readOnly(c));
  const isPkfareControl = (e) => /pkfare/i.test(labelOf(e));
  /** Whether an element hides itself and what it holds (hidden, aria-hidden, inert, a closed <details>, a style). */
  const hidden = (e) =>
    e.attrs.hidden !== undefined ||
    e.attrs.inert !== undefined ||
    e.attrs["aria-hidden"] === "true" ||
    (e.tag === "details" && e.attrs.open === undefined) ||
    /display\s*:\s*none|visibility\s*:\s*hidden/i.test(e.attrs.style ?? "") ||
    page.classes(e).includes("visually-hidden");

  check("AC1", (problem) => {
    const want = ["gcp-minimal.html", "index.html"];
    if (root === ROOT) {
      const tracked = execFileSync("git", ["ls-files", "-z", "--", FOLDER], {
        cwd: root,
        env: GIT_ENV,
        encoding: "utf8",
      })
        .split("\0")
        .filter(Boolean);
      const wantTracked = want.map((name) => `${FOLDER}/${name}`);
      if (!same(sorted(tracked), wantTracked))
        problem(
          `git ls-files ${FOLDER} gives ${JSON.stringify(sorted(tracked))}, not exactly ${JSON.stringify(wantTracked)}`,
        );
    }
    const files = sorted(repo.list(FOLDER));
    if (!same(files, want))
      problem(`${FOLDER} holds ${JSON.stringify(files)}, not exactly ${JSON.stringify(want)}`);
  });

  check("AC2", (problem) => {
    const REFERRER = '<meta name="referrer" content="no-referrer" />\n';
    const headOf = (text) => {
      const end = text.indexOf(REFERRER);
      return end < 0 ? null : text.slice(0, end + REFERRER.length);
    };
    const [mine, theirs] = [headOf(html), headOf(fullHtml)];
    if (mine === null) problem("the page has no referrer meta, so its head cannot be the full guide's");
    else if (mine !== theirs) {
      const a = mine.split("\n");
      const b = (theirs ?? "").split("\n");
      const i = a.findIndex((line, k) => line !== b[k]);
      problem(`the head up to the referrer meta is not the full guide's: line ${i + 1} differs`);
    }
    const csp = (p) =>
      p
        .byTag("meta")
        .filter((e) => (e.attrs["http-equiv"] ?? "").toLowerCase() === "content-security-policy");
    const [cspMine, cspTheirs] = [csp(page), csp(full)];
    if (
      cspMine.length !== 1 ||
      cspTheirs.length !== 1 ||
      cspMine[0].attrs.content !== cspTheirs[0].attrs.content
    )
      problem("the Content-Security-Policy is not exactly the full guide's one");
    // Nothing loaded.
    for (const e of page.elements) {
      if (
        [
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
          "img",
        ].includes(e.tag)
      )
        problem(`${at(e)}: a <${e.tag}> element (the page loads nothing)`);
      if (e.attrs.src !== undefined) problem(`${at(e)}: src= (the page loads nothing)`);
      for (const name of ["srcset", "formaction", "action", "background"])
        if (e.attrs[name] !== undefined) problem(`${at(e)}: a ${name}=`);
      if (e.tag === "meta" && (e.attrs["http-equiv"] ?? "").toLowerCase() === "refresh")
        problem(`${at(e)}: a <meta http-equiv="refresh">`);
      for (const name of Object.keys(e.attrs)) {
        if (/^on/.test(name)) problem(`${at(e)}: an inline handler ${name}=`);
        else if (/:href$|^ping$|^poster$|^data$/.test(name))
          problem(`${at(e)}: a ${name}= attribute (the page loads nothing)`);
      }
    }
    // Every id once (getElementById takes the first), and the three scripts once each.
    const idCounts = new Map();
    for (const e of page.elements)
      if (e.attrs.id !== undefined) idCounts.set(e.attrs.id, (idCounts.get(e.attrs.id) ?? 0) + 1);
    for (const [id, count] of idCounts) if (count > 1) problem(`the id ${id} occurs ${count} times`);
    const scriptIds = page.byTag("script").map((e) => e.attrs.id ?? "");
    if (!same(scriptIds, SCRIPT_IDS))
      problem(
        `the page's scripts are ${JSON.stringify(scriptIds)}, not exactly ${JSON.stringify(SCRIPT_IDS)}`,
      );
    for (const [re, what] of [
      [/url\(\s*(?!["']?data:)/gi, "a CSS url( that is not data:"],
      [/@import\b/g, "@import"],
      [/\bfetch\(/g, "fetch("],
      [/XMLHttpRequest/g, "XMLHttpRequest"],
      [/WebSocket/g, "WebSocket"],
      [/EventSource/g, "EventSource"],
      [/sendBeacon/g, "sendBeacon"],
      [/\bimport\(/g, "import("],
      [/importScripts|serviceWorker|Worker\(/g, "a worker"],
      [/window\.open\(/g, "window.open("],
      [/\bnew (?:Image|Audio)\b/g, "a new Image or Audio"],
      [/\.src\s*=(?!=)/g, "a .src assignment"],
      [
        /setAttribute(?:NS)?\(\s*(?:[^,()]+,\s*)?["'`](?:src|href|srcset|data|poster|ping|xlink:href)["'`]/g,
        "a setAttribute of a loading attribute",
      ],
      [/\bimage-set\(/gi, "a CSS image-set("],
    ]) {
      for (const m of html.matchAll(re)) problem(`${lineOf(m.index)}: ${what} (the page loads nothing)`);
    }
    // Nothing stored.
    for (const [re, what] of [
      [/localStorage/g, "localStorage"],
      [/sessionStorage/g, "sessionStorage"],
      [/indexedDB/g, "indexedDB"],
      [/document\.cookie/g, "document.cookie"],
      [/["'`]cookie["'`]|\bcookieStore\b/g, "a cookie"],
      [/\bhistory\.(?:push|replace)State\b/g, "the session history"],
      [/\b(?:window|self|globalThis|top|parent)\.name\b/g, "window.name"],
      [/\bopenDatabase\b/g, "openDatabase"],
      [/\bcaches\.|navigator\.storage/g, "a cache or storage API"],
    ]) {
      for (const m of html.matchAll(re)) problem(`${lineOf(m.index)}: ${what} (the page stores nothing)`);
    }
    // No assignment to location (the full guide's S4 rule): a value in the URL, its fragment included, is stored in
    // the session history and shown in the address bar, the secret fields' values too. A word or a hyphen before it is
    // another name (gcloud's --storage-location=).
    const assignment =
      /(?<![\w-])location(?:\.(?:href|hash|search|pathname|host|hostname|protocol|port))?\s*=(?!=)|(?<![\w-])location\.(?:assign|replace|reload)\(/g;
    for (const m of html.matchAll(assignment))
      problem(`${lineOf(m.index)}: an assignment to location: ${m[0]} (the page stores nothing)`);
    // No injected code.
    for (const [re, what] of [
      [/innerHTML/g, "innerHTML"],
      [/outerHTML/g, "outerHTML"],
      [/insertAdjacentHTML/g, "insertAdjacentHTML"],
      [/createContextualFragment|setHTMLUnsafe|parseHTMLUnsafe|DOMParser/g, "an HTML parser"],
      [/document\.write/g, "document.write"],
      [/\beval\(/g, "eval("],
      [/new Function|\bFunction\(/g, "new Function"],
      [/\bset(?:Timeout|Interval)\(\s*["'`]/g, "a string timer"],
      [/javascript:/gi, "javascript:"],
      [/\son[a-z]+=/gi, "an inline on…= handler"],
    ]) {
      for (const m of html.matchAll(re)) problem(`${lineOf(m.index)}: ${what}`);
    }
    // Links.
    for (const e of page.elements) {
      const href = e.attrs.href;
      if (href === undefined) continue;
      if (href.startsWith("#")) {
        if (!page.ids.has(href.slice(1))) problem(`${at(e)}: href="${href}" names no id of the page`);
        continue;
      }
      let url = null;
      try {
        url = new URL(href);
      } catch {
        url = null;
      }
      const host = url?.hostname ?? "";
      if (
        !url ||
        url.protocol !== "https:" ||
        url.username !== "" ||
        url.password !== "" ||
        url.port !== "" ||
        !LINK_HOSTS.includes(host)
      ) {
        problem(`${at(e)}: a link to ${href}, which is neither #id nor https:// on an allowed host`);
        continue;
      }
      const rel = (e.attrs.rel ?? "").split(/\s+/);
      if (e.attrs.target !== "_blank" || !rel.includes("noopener") || !rel.includes("noreferrer"))
        problem(`${at(e)}: the link to ${host} needs target="_blank" rel="noopener noreferrer"`);
    }
    // The secret fields (D8): password inputs that the browser neither fills nor keeps, masked in the env box,
    // emptied when the page is left.
    needLogic();
    if (
      !same(G.SECRET_IDS, SECRET_INPUTS) ||
      !same(
        G.INPUTS.filter((i) => i.secret).map((i) => i.id),
        SECRET_INPUTS,
      )
    )
      problem(
        `the secret inputs are ${JSON.stringify(G.SECRET_IDS)}, not exactly ${JSON.stringify(SECRET_INPUTS)}`,
      );
    for (const e of page.byTag("form"))
      if (e.attrs.autocomplete !== "off") problem(`${at(e)}: a form without autocomplete="off"`);
    for (const e of page.controls) {
      if (e.attrs.autocomplete !== "off")
        problem(`${at(e)}: the control ${e.attrs.id ?? ""} without autocomplete="off"`);
      if (e.attrs.value !== undefined) problem(`${at(e)}: the control ${e.attrs.id ?? ""} has a value=`);
    }
    for (const id of SECRET_INPUTS) {
      const e = page.controls.find((c) => c.attrs.id === `in-${id}`);
      if (!e || e.tag !== "input" || e.attrs.type !== "password")
        problem(`the secret input in-${id} is not an <input type="password">`);
    }
    const masked = G.textOf(G.boxes(SAMPLE, setter)[1].segments, {});
    for (const [name, id] of [
      ["STRIPE_SECRET_KEY_TEST", "STRIPE_SK_TEST"],
      ["STRIPE_WEBHOOK_SECRET_VELEXIS_TEST", "STRIPE_WHSEC_TEST"],
    ]) {
      const line = masked.split("\n").find((l) => l.startsWith(`${name}=`));
      if (line !== `${name}=${G.MASK}` || masked.includes(SAMPLE[id]))
        problem(`the env box shows ${name} unmasked when it is not revealed`);
    }
    const ui = uiText(page);
    const clear = functionText(ui, "clearSecrets") ?? "";
    if (
      !/addEventListener\("pagehide", \(\) => \{\n\s*clearSecrets\(\);/.test(ui) ||
      !/for \(const id of SECRET\)/.test(clear) ||
      !/node\.value = "";/.test(clear) ||
      !/node\.type = "password";/.test(clear)
    )
      problem("the page does not empty the secret fields when it is left (pagehide, clearSecrets)");
  });

  check("AC3", (problem) => {
    const text = repo.read(PROVISION);
    const all = /^ALL_STEPS="([^"]*)"/m.exec(text)?.[1].split(/\s+/).filter(Boolean);
    const named = /^NAMED_STEPS="([^"]*)"/m.exec(text)?.[1].split(/\s+/).filter(Boolean);
    if (!all || !named) throw new Error(`${PROVISION} has no ALL_STEPS or NAMED_STEPS line`);
    needLogic();
    /**
     * The --steps lists of every command of a text that runs the script: any word of the command (quotes taken off)
     * that is a path to provision-vm.sh, or its bare name after a shell (bash, sh, source or .). Whatever comes before
     * it does not count (sudo and its options, with or without a value, --, env, NAME=value), so no form of sudo hides
     * a run. A bare name with no shell before it, as in prose, only names the script.
     */
    const runsOf = (text, where) => {
      const out = [];
      for (const line of text.split("\n")) {
        if (line.trim().startsWith("#")) continue;
        for (const command of commandsOf(line)) {
          const words = command.split(/\s+/).map((w) => w.replace(/["'`]/g, ""));
          const shell = (w) => /^(?:(?:\S*\/)?(?:ba|da|z)?sh|source|\.)$/.test(w);
          const k = words.findIndex(
            (w, i) =>
              /provision-vm\.sh(?![\w.-])/.test(w) && (w.includes("/") || words.slice(0, i).some(shell)),
          );
          if (k < 0) continue;
          // The script's option loop knows --steps <list> and -h only: --steps=<list> stops it with "unknown argument".
          const equals = words.slice(k + 1).find((w) => w.startsWith("--steps="));
          if (equals !== undefined) {
            problem(
              `${where} gives provision-vm.sh ${equals}: it takes --steps <list>, not --steps=<list> (it stops with "unknown argument"): ${command}`,
            );
            continue;
          }
          const lists = [];
          for (let j = k + 1; j < words.length; j += 1)
            if (words[j] === "--steps") lists.push(words[j + 1] ?? "");
          if (lists.length === 0)
            problem(`${where} runs provision-vm.sh without --steps (that runs harden too): ${command}`);
          else if (lists.length > 1)
            problem(
              `${where} gives provision-vm.sh --steps ${lists.length} times (the script takes the last): ${command}`,
            );
          else out.push(lists[0].split(","));
        }
      }
      return out;
    };
    const lists = boxes.flatMap((box) => runsOf(box.text, `a box of step ${box.step}`));
    // Commands in the text (troubleshooting, for example) are checked too, but they are not the page's runs.
    const inline = inlineCode().flatMap((e) => runsOf(inlineText(e), `the text at ${at(e)}`));
    if (lists.length === 0) problem("no box runs provision-vm.sh --steps");
    for (const step of inline.flat()) {
      if (["harden", "ssh", "egress"].includes(step)) problem(`a --steps list names ${step}`);
      else if (!all.includes(step)) problem(`a --steps list names ${step}, which is not a step of ALL_STEPS`);
    }
    for (const step of lists.flat()) {
      if (["harden", "ssh", "egress"].includes(step)) problem(`a --steps list names ${step}`);
      else if (!all.includes(step)) problem(`a --steps list names ${step}, which is not a step of ALL_STEPS`);
    }
    const want = all.filter((s) => s !== "harden" && s !== "summary");
    const got = lists.flat();
    if (!same(got, want))
      problem(
        `the --steps lists run ${got.join(",")}, not every step of ALL_STEPS but harden and summary, in order (${want.join(",")})`,
      );
  });

  check("AC4", (problem) => {
    needLogic();
    const templates = new Map();
    for (const name of repo.list(ENV_DIR).filter((n) => n.endsWith(".env.example"))) {
      templates.set(name.replace(/\.example$/, ""), assignments(repo.read(`${ENV_DIR}/${name}`)));
    }
    const sets = new Map();
    for (const box of boxes) {
      for (const call of setterCalls(box.text)) {
        const lines = templates.get(call.file);
        if (!lines) {
          problem(
            `a box sets /etc/velexis/${call.file}, which has no template ${ENV_DIR}/${call.file}.example`,
          );
          continue;
        }
        for (const [name] of call.lines) {
          const line = lines.find(([n]) => n === name);
          if (!line) problem(`${call.file} ${name}: not a ^NAME= line of its template`);
          else if (/@@[A-Z][A-Z0-9_]*@@/.test(line[1]))
            problem(`${call.file} ${name}: a generated @@…@@ line`);
          sets.set(call.file, [...(sets.get(call.file) ?? []), name]);
        }
      }
      for (const m of box.text.matchAll(
        /(?:>|\btee\b[^\n|]*|\bsed -i\b[^\n]*)\s*\/etc\/velexis\/[^\s]*\.env\b/g,
      ))
        problem(`a box of step ${box.step} writes an env file around the setter: ${m[0].trim()}`);
    }
    // Every call of the setter is one setterCalls() reads, and no other line touches an env file but to read it: a line
    // that names /etc/velexis (a file in it or the folder itself) starts with a read and has no >, tee or -i, and each of
    // its commands (commandsOf) that names /etc/velexis is such a read too, so a read first on the line hides no cp,
    // install, mv, dd, rsync or ln after it.
    const HEADER = /^sudo -n bash ~\/velexis-setenv\.sh \/etc\/velexis\/\S+ <<'VELEXIS_END_OF_VALUES'$/;
    let callCount = 0;
    let headerCount = 0;
    for (const box of ownBoxes) {
      callCount += setterCalls(box.text).length;
      headerCount += (box.text.match(/velexis-setenv\.sh\s+\S*\/etc\/velexis\//g) ?? []).length;
      for (const line of box.text.split("\n")) {
        if (!/\/etc\/velexis(?![\w.-])/.test(line) || HEADER.test(line)) continue;
        const writes = commandsOf(line).filter((c) => /\/etc\/velexis(?![\w.-])/.test(c) && !readOnly(c));
        if (writes.length === 0 && !readOnly(line.trim())) writes.push(line.trim());
        for (const command of writes)
          problem(`a box of step ${box.step} names an env file outside a setter call: ${command}`);
      }
    }
    if (headerCount !== callCount)
      problem(
        `the boxes call the setter ${headerCount} times, but only ${callCount} calls end as the setter reads them`,
      );
    // The commands of the text (troubleshooting, for example) neither write an env file nor call the setter: an inline
    // <code> (inlineLine: one line, as the browser shows it) that names /etc/velexis holds no write (WRITES_FILE, an
    // editor included) and no velexis-setenv.sh, and each of its commands that runs as root (ROOTED: sudo, sudoedit,
    // doas, pkexec, su, run0) is a read.
    for (const e of inlineCode()) {
      const line = inlineLine(e);
      if (!/\/etc\/velexis(?![\w.-])/.test(line)) continue;
      if (writesInline(line) || /velexis-setenv\.sh/.test(line))
        problem(`the text at ${at(e)} writes an env file outside a setter call: ${inlineText(e)}`);
    }
    for (const [file, lines] of templates) {
      for (const [name, value] of lines) {
        if (value.includes("CHANGE_ME") && !(sets.get(file) ?? []).includes(name))
          problem(`${file} ${name}: a CHANGE_ME line of the template that the page does not set`);
      }
    }
    const fullSetter = setterOf(full);
    if (setter === "" || setter !== fullSetter)
      problem("#tpl-setenv is not the full guide's #tpl-setenv text, byte for byte");
    const setterBox = generated.get("setter") ?? "";
    if (setterBox !== `cat > ~/velexis-setenv.sh <<'VELEXIS_END_OF_SETENV'\n${setter}VELEXIS_END_OF_SETENV`)
      problem("the setter box does not write #tpl-setenv's text to ~/velexis-setenv.sh");
    const env = generated.get("env") ?? "";
    if (!env.startsWith("set +o history\n") || !env.endsWith("\nset -o history"))
      problem("the env box does not turn the shell history off first and on again last");
    const withoutHook = G.boxes({ ...SAMPLE, STRIPE_WHSEC_TEST: "" }, setter);
    if (/STRIPE_WEBHOOK_SECRET_VELEXIS_TEST=/.test(G.textOf(withoutHook[1].segments, { reveal: true })))
      problem("the webhook secret's line is not left out when its field is empty");
    // envToken, shQuote, pasteText, textOf and PLAIN: the full guide's text, declared once, never reassigned, and doing
    // what the full guide's do.
    const mine = logicText(page);
    const theirs = logicText(full);
    for (const name of ["envToken", "shQuote", "pasteText", "textOf"]) {
      const a = functionText(mine, name);
      const b = functionText(theirs, name);
      if (a === null || b === null || a !== b)
        problem(`${name} is not the full guide's function, byte for byte`);
      const declared = (mine.match(new RegExp(`\\bfunction ${name}\\(`, "g")) ?? []).length;
      const assigned = [mine, uiText(page)].some((s) =>
        new RegExp(`(?<![.\\w])${name}\\s*=(?![=>])|\\b(?:var|let|const) ${name}\\b`).test(s),
      );
      if (declared !== 1 || assigned) problem(`${name} is declared ${declared} times or assigned again`);
    }
    const plainLine = (s) => s.match(/^ *const PLAIN = .*$/gm) ?? [];
    if (
      !same(plainLine(mine), plainLine(theirs)) ||
      plainLine(mine).length !== 1 ||
      /(?<![.\w])PLAIN\s*=(?!=)/.test(mine.replace(plainLine(mine)[0] ?? "", ""))
    )
      problem("PLAIN is not the full guide's one line, or is assigned again");
    const F = loadLogic(full, "VelexisGcpGuide");
    const tokenOf = (fn, raw) => {
      try {
        return fn(raw);
      } catch (error) {
        return `throws ${error.message}`;
      }
    };
    const CORPUS = [
      "plain-value_1.2:/@%+=",
      "with space",
      "it's",
      `a"b$c\`d\\e`,
      "",
      "smtp://127.0.0.1:1025",
      "Velexis <no-reply@platform.example.net>",
      "caf\u00e9",
      parts("CHANGE", "_ME"),
      "@@NAME@@",
    ];
    for (const raw of CORPUS) {
      for (const name of ["envToken", "shQuote"]) {
        if (tokenOf(G[name], raw) !== tokenOf(F[name], raw))
          problem(`${name}(${JSON.stringify(raw)}) is not what the full guide's gives`);
      }
    }
    const envSegments = G.boxes(SAMPLE, setter)[1].segments;
    for (const options of [{}, { reveal: true }]) {
      if (G.textOf(envSegments, options) !== F.textOf(envSegments, options))
        problem(`textOf(${JSON.stringify(options)}) of the env box is not what the full guide's gives`);
    }
    const pasted = G.pasteText(env, "vm");
    if (!pasted.startsWith("\nset +o history\n") || pasted !== F.pasteText(env, "vm"))
      problem(
        "Copy does not give the env box with the shell history turned off first, as the full guide's pasteText",
      );
  });

  check("AC5", (problem) => {
    needLogic();
    const ota = repo.read(OTA_CONFIG);
    const platform = repo.read(PLATFORM_CONFIG);
    const input = (id) => G.INPUTS.find((i) => i.id === id);
    const same2 = (re, code) => re && code && re.source === code.source && re.flags === code.flags;
    const want = [
      ["STRIPE_SK_TEST", regexAfter(ota, "secret: { test: "), OTA_CONFIG, "STRIPE_KEY_PATTERNS.secret.test"],
      [
        "STRIPE_PK_TEST",
        regexAfter(ota, "publishable: { test: "),
        OTA_CONFIG,
        "STRIPE_KEY_PATTERNS.publishable.test",
      ],
      [
        "STRIPE_WHSEC_TEST",
        regexAfter(ota, "export const STRIPE_WEBHOOK_SECRET_PATTERN ="),
        OTA_CONFIG,
        "STRIPE_WEBHOOK_SECRET_PATTERN",
      ],
    ];
    for (const [id, code, file, name] of want) {
      if (!code) problem(`${file} has no ${name} literal`);
      else if (!same2(input(id)?.pattern, code))
        problem(`the input ${id}'s pattern is not ${name} of ${file}`);
    }
    const emails = [
      [OTA_CONFIG, emailPatternsOf(ota)],
      [PLATFORM_CONFIG, emailPatternsOf(platform)],
    ];
    for (const [file, patterns] of emails) {
      if (!patterns) {
        problem(`${file}: EMAIL_ADDRESS or MAIL_FROM_PATTERN not found`);
        continue;
      }
      for (const id of ["ACME_EMAIL", "ADMIN_EMAIL"]) {
        if (!same2(input(id)?.pattern, patterns.EMAIL_ADDRESS))
          problem(`the input ${id}'s pattern is not EMAIL_ADDRESS of ${file}`);
      }
      const derived = G.derive(SAMPLE);
      for (const key of ["MAIL_FROM_PLATFORM", "MAIL_FROM_OTA"]) {
        if (!patterns.MAIL_FROM_PATTERN.test(derived[key]))
          problem(`${key} "${derived[key]}" does not match MAIL_FROM_PATTERN of ${file}`);
      }
      // What a field takes is what the code takes: values on both sides of each pattern, through validate().
      const corpus = {
        ACME_EMAIL: [
          "owner@example.net",
          "a.b+c@mail.example.org",
          "a b@example.net",
          "owner@",
          "owner@example",
        ],
        ADMIN_EMAIL: ["admin@example.net", "x@y.example.com", "@example.net", "two@@example.net"],
      };
      for (const [id, values] of Object.entries(corpus)) {
        for (const value of values) {
          const pageTakes = !Object.hasOwn(G.validate({ [id]: value }).errors, id);
          if (pageTakes !== patterns.EMAIL_ADDRESS.test(value))
            problem(
              `the field ${id} ${pageTakes ? "takes" : "refuses"} ${JSON.stringify(value)}, EMAIL_ADDRESS of ${file} the other way`,
            );
        }
      }
    }
    // The values the env box writes: each backend's MAIL_FROM matches its own config, alerts go to the admin.
    const env = generated.get("env") ?? "";
    for (const [file, config] of [
      ["platform-backend.env", emailPatternsOf(platform)],
      ["ota-backend.env", emailPatternsOf(ota)],
    ]) {
      const lines = setterCalls(env).find((c) => c.file === file)?.lines ?? [];
      const written = (name) => {
        const line = lines.find(([n]) => n === name);
        return line ? unquoted(line[1]) : undefined;
      };
      const from = written("MAIL_FROM");
      if (from === undefined || !config?.MAIL_FROM_PATTERN.test(from))
        problem(
          `${file} MAIL_FROM is written as ${JSON.stringify(from)}, which its config's MAIL_FROM_PATTERN refuses`,
        );
      if (written("OPS_ALERT_EMAIL") !== SAMPLE.ADMIN_EMAIL)
        problem(`${file} OPS_ALERT_EMAIL is not the admin's address`);
    }
    for (const [id, code] of want.map(([i, c]) => [i, c && new RegExp(c.source, c.flags)])) {
      if (!code) continue;
      const samples = {
        STRIPE_SK_TEST: [
          SAMPLE.STRIPE_SK_TEST,
          parts("rk", "_test_", "y".repeat(10)),
          parts("sk", "_test_", "a_b"),
          parts("sk", "_live_", "x".repeat(24)),
          parts("sk", "_test_"),
          parts("sk", "_test_", "a-b"),
          SAMPLE.STRIPE_PK_TEST,
        ],
        STRIPE_PK_TEST: [SAMPLE.STRIPE_PK_TEST, parts("pk", "_live_", "x".repeat(24)), SAMPLE.STRIPE_SK_TEST],
        STRIPE_WHSEC_TEST: [
          SAMPLE.STRIPE_WHSEC_TEST,
          parts("whsec", "_", "x".repeat(8)),
          parts("whsec", "_", "x".repeat(7)),
          parts("whsec", "_", "x y z w v"),
        ],
      }[id];
      for (const value of samples) {
        const pageTakes = !Object.hasOwn(G.validate({ [id]: value }).errors, id);
        if (pageTakes !== code.test(value))
          problem(
            `the field ${id} ${pageTakes ? "takes" : "refuses"} a value that the code's pattern ${pageTakes ? "refuses" : "takes"}`,
          );
      }
    }
    const storefront = regexAfter(platform, "export const STOREFRONT_BASE_DOMAIN_PATTERN =");
    if (!storefront) problem(`${PLATFORM_CONFIG} has no STOREFRONT_BASE_DOMAIN_PATTERN literal`);
    else {
      if (!same2(G.PATTERNS.STOREFRONT_BASE_DOMAIN_PATTERN, storefront))
        problem(`the page's STOREFRONT_BASE_DOMAIN_PATTERN is not the one of ${PLATFORM_CONFIG}`);
      const longest = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(37)}`;
      const code = new RegExp(storefront.source, storefront.flags);
      for (const domain of [longest.slice(0, 214) + ".net", longest.slice(0, 215) + ".net", SAMPLE.DOMAIN]) {
        const pageSays = !Object.hasOwn(G.validate({ DOMAIN: domain }).errors, "DOMAIN");
        if (pageSays !== code.test(`ota.${domain}`))
          problem(
            `the page ${pageSays ? "takes" : "refuses"} the domain ${domain.slice(0, 20)}… (${domain.length}), the code's storefront rule the other way`,
          );
      }
    }
    for (const i of G.INPUTS) if (/OPERATOR/i.test(i.id)) problem(`the input ${i.id} asks for an operator`);
    // The controls are exactly the inputs of #guide-logic: any other one (an operator's name, under any id) is AC5's,
    // a card field AC8's and a PKFare field AC9's.
    for (const e of extraControls())
      if (!isCardControl(e) && !isPkfareControl(e))
        problem(`${at(e)}: a control ${e.attrs.id ?? "without an id"}`);
    for (const i of G.INPUTS)
      if (!page.controls.some((e) => e.attrs.id === `in-${i.id}`))
        problem(`the input ${i.id} has no control in-${i.id}`);
    const grants = boxes.flatMap((b) => b.text.split("\n").filter((l) => l.includes("admin:grant")));
    if (grants.length === 0) problem("no box runs admin:grant");
    for (const line of grants) {
      if (!/admin:grant (?:<[^<>]+>|\S+) --operator "\$USER"$/.test(line))
        problem(`admin:grant does not pass --operator "$USER": ${line}`);
    }
  });

  check("AC6", (problem) => {
    // The release folder as pack-release.sh writes it (OUT_ROOT/<sha>), with the Caddy build in caddy/bin/caddy.
    const pack = repo.read(PACK);
    const outRoot = /^OUT_ROOT="\$\{1:-([^}"]+)\}"$/m.exec(pack)?.[1];
    const caddyDir = /^bash deploy\/caddy\/build\/build-caddy\.sh "\$OUT\/([^"]+)"$/m.exec(pack)?.[1];
    const caddyName = /^mv -f "\$OUT_DIR\/caddy\.part" "\$OUT_DIR\/([^"/]+)"$/m.exec(
      repo.read(BUILD_CADDY),
    )?.[1];
    if (!outRoot || !/^OUT="\$OUT_ROOT\/\$SHA"$/m.test(pack) || !caddyDir || !caddyName)
      throw new Error(`${PACK} or ${BUILD_CADDY} no longer shows where the release and its Caddy build go`);
    const wantCp = `sudo cp -a "${outRoot}/$SHA" "/srv/velexis/incoming/$SHA"`;
    const wantCopy = `sudo test -d "/srv/velexis/releases/$SHA" || sudo test -d "/srv/velexis/incoming/$SHA" || ${wantCp}`;
    const deploy = boxes.filter((b) => b.step === "deploy");
    if (!deploy.some((b) => b.text.split("\n").includes(wantCopy)))
      problem(`the deploy box does not copy the release with cp -a, exactly: ${wantCopy}`);
    // Only that cp -a puts the release under /srv: in all boxes, every command that names /srv is a read (test, ls,
    // stat, …) or that cp -a, and no command of the text writes there. So no cp -al, cp --link, ln, install or cd there
    // before it makes the copy line skip: velexis-deploy's chown and chmod would hand the files the release then shares
    // with the clone (and pnpm's store) to root, as a move would. A relative srv/velexis (from / or ../../) names
    // /srv too.
    const SRV = /(?<![\w.~-])\/srv(?![\w.-])|(?<![\w~-])srv\/velexis(?![\w-])/;
    for (const b of ownBoxes)
      for (const line of b.text.split("\n"))
        for (const command of commandsOf(line))
          if (SRV.test(command) && command !== wantCp && !readOnly(command))
            problem(
              `a box of step ${b.step} names /srv outside a read and the copy line's cp -a (a hard link, a link or a move there would hand the clone's files to root): ${command}`,
            );
    // No box links a file, wherever it points (a path through a variable or a cd names no /srv): no cp with a link
    // option (-l, -s, also in a cluster such as -al, or --link and --symbolic-link in any abbreviation cp takes), no ln
    // or link, no rsync --link-dest, also in a script handed to a shell.
    const linksFiles = (words) =>
      words.some((w) => /^(?:\S*\/)?(?:ln|link)$/.test(w)) ||
      words.some(
        (w, k) =>
          /^(?:\S*\/)?cp$/.test(w) && words.slice(k + 1).some((o) => /^-[A-Za-z]*[ls]|^--(?:l|sy)/.test(o)),
      ) ||
      words.some(
        (w, k) => /^(?:\S*\/)?rsync$/.test(w) && words.slice(k + 1).some((o) => /^--link-dest/.test(o)),
      );
    for (const b of ownBoxes)
      for (const line of b.text.split("\n"))
        for (const { text: command, words } of commandsDeep(line))
          if (linksFiles(words))
            problem(
              `a box of step ${b.step} links files (cp with a link option, ln, link or rsync --link-dest; a link into /srv by any path would hand the clone's files to root): ${command}`,
            );
    for (const e of inlineCode())
      if (SRV.test(inlineLine(e)) && writesInline(inlineLine(e)))
        problem(`the text at ${at(e)} writes under /srv: ${inlineText(e)}`);
    const caddy = `CADDY_BINARY="$PWD/${outRoot}/$SHA/${caddyDir}/${caddyName}"`;
    const provision2 = boxes
      .filter((b) => b.step === "provision-2")
      .map((b) => b.text)
      .join("\n");
    if (!provision2.includes(`cd ~/velexis-ota && SHA=$(git rev-parse HEAD)\nsudo ${caddy} bash `))
      problem(`run 2 does not pass the release's own Caddy build, ${caddy}`);
    for (const b of ownBoxes) {
      // The setter box is left out: its own mv renames its temporary file.
      for (const line of b.text.split("\n")) {
        if (/(?:^|[\s;&|(/])mv\s/.test(line))
          problem(`a box of step ${b.step} moves with mv: ${line.trim()}`);
        if (/\brsync\b.*--remove-source-files/.test(line))
          problem(`a box of step ${b.step} moves with rsync --remove-source-files: ${line.trim()}`);
      }
      // Each step's own command runs in that step's boxes only, so the order of the steps is the order of the runs.
      for (const [re, own] of KEY_COMMANDS)
        if (re.test(b.text) && !own.includes(b.step))
          problem(`a box of step ${b.step} runs what only ${own.join(", ")} may: ${re}`);
    }
    for (const el of page.steps) {
      if ([el, ...page.ancestors(el)].some(hidden)) problem(`the step ${el.attrs["data-step"]} is hidden`);
    }
    const order = page.steps.map((e) => e.attrs["data-step"]);
    const want = STEPS.map(([id]) => id);
    if (!same(order, want)) problem(`the steps run in the order ${order.join(",")}, not ${want.join(",")}`);
    for (const [id, re] of STEPS) {
      const el = page.steps.find((e) => e.attrs["data-step"] === id);
      if (!el) continue;
      const text =
        id === "env" || id === "setter" ? `${page.text(el)}\n${generated.get(id) ?? ""}` : page.text(el);
      if (!re.test(text)) problem(`the step ${id} does not hold ${re}`);
    }
  });

  check("AC7", (problem) => {
    needLogic();
    const ci = repo.read(CI);
    const ciTags = new Set([...ci.matchAll(/image: axllent\/mailpit:(v\d+\.\d+)\b/g)].map((m) => m[1]));
    if (ciTags.size !== 1)
      throw new Error(`${CI} pins axllent/mailpit as ${[...ciTags].join(", ") || "nothing"}, not one minor`);
    const ciTag = [...ciTags][0];
    const versions = new Set(
      [...html.matchAll(/mailpit\/releases\/(?:download|tag)\/(v\d+\.\d+\.\d+)\b/g)].map((m) => m[1]),
    );
    if (versions.size !== 1) problem(`the page names ${versions.size} Mailpit releases, not one`);
    for (const v of versions)
      if (!v.startsWith(`${ciTag}.`)) problem(`Mailpit ${v} is not a release of CI's ${ciTag}`);
    const hashes = new Set([...html.matchAll(/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/g)].map((m) => m[0]));
    if (hashes.size !== 1) problem(`the page holds ${hashes.size} SHA-256 values, not one`);
    const mailpit = boxes.filter((b) => b.step === "mailpit");
    const install = mailpit.find(
      (b) =>
        /\/usr\/local\/bin\/mailpit\b/.test(b.text) && /\binstall\b/.test(b.text) && /curl /.test(b.text),
    );
    if (!install) problem("no Mailpit box downloads and installs /usr/local/bin/mailpit");
    else {
      const lines = install.text.split("\n");
      const curl = lines.findIndex((l) => /\bcurl\b.*mailpit-linux-amd64\.tar\.gz/.test(l));
      const sum = lines.findIndex((l) =>
        /^echo '[0-9a-f]{64} {2}mailpit-linux-amd64\.tar\.gz' \| sha256sum -c - &&$/.test(l),
      );
      const inst = lines.findIndex((l) => /\binstall\b.*\/usr\/local\/bin\/mailpit\b/.test(l));
      if (sum < 0) problem("the Mailpit box checks no SHA-256 with sha256sum -c before it goes on (&&)");
      else if (!(curl >= 0 && curl < sum && sum < inst))
        problem("the Mailpit box does not download, then check the SHA-256, then install");
      else if (lines.slice(curl, inst).some((l) => !l.trimEnd().endsWith("&&")))
        problem(
          "a line between the download and the install does not end with &&, so a failed check would not stop it",
        );
    }
    // One download from outside the VM in all boxes, the pinned release; every other curl asks 127.0.0.1 (also in a
    // script handed to a shell: commandsDeep).
    const pinned = `https://github.com/axllent/mailpit/releases/download/${[...versions][0] ?? "?"}/mailpit-linux-amd64.tar.gz`;
    const downloads = [];
    for (const b of ownBoxes)
      for (const line of b.text.split("\n"))
        for (const { text: command } of commandsDeep(line)) {
          if (!/^(?:sudo\s+)?(?:curl|wget)\b/.test(command)) continue;
          const urls = command.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi) ?? [];
          if (urls.length > 0 && urls.every((u) => /^http:\/\/127\.0\.0\.1[:/]/.test(u))) continue;
          downloads.push({ step: b.step, urls });
        }
    if (downloads.length !== 1)
      problem(
        `the boxes download ${downloads.length} times from outside the VM, not only Mailpit's checked release`,
      );
    else if (downloads[0].step !== "mailpit" || !same(downloads[0].urls, [pinned]))
      problem(`the Mailpit download is ${downloads[0].urls.join(" ") || "not a URL"}, not exactly ${pinned}`);
    // Nothing else writes under /usr/local/bin: the checked install is the only one.
    for (const b of ownBoxes)
      for (const line of b.text.split("\n")) {
        if (!/\/usr\/local\/bin\b/.test(line)) continue;
        if (line.trim() === "sudo install -o root -g root -m 0755 mailpit /usr/local/bin/mailpit ) &&")
          continue;
        if (
          /\b(?:install|cp|mv|tee|ln|dd|rsync|chmod|chown|unzip)\b|>|\btar\b.*(?:\s-[a-zA-Z]*C\b|--directory)/.test(
            line,
          )
        )
          problem(`a box of step ${b.step} writes under /usr/local/bin: ${line.trim()}`);
      }
    // The unit is written once, by its heredoc, and nothing changes the file systemd runs after it: in all boxes, the
    // heredoc's header line is the only line that names mailpit.service or a folder systemd reads units from (a sed -i,
    // a second tee or cat > heredoc, cp, install or ln would name it), and no command of the text writes there.
    const units = [];
    for (const b of ownBoxes) {
      const lines = b.text.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i] === UNIT_HEADER) {
          const end = lines.indexOf(UNIT_END, i + 1);
          units.push({ step: b.step, text: end < 0 ? null : lines.slice(i + 1, end).join("\n") });
          if (end > i) i = end;
        } else if (UNIT_PLACES.test(lines[i]))
          problem(
            `a box of step ${b.step} names the unit or a systemd unit folder outside the unit's heredoc header (only that heredoc writes ${UNIT_FILE}): ${lines[i].trim()}`,
          );
      }
    }
    for (const e of inlineCode())
      if (UNIT_PLACES.test(inlineLine(e)) && writesInline(inlineLine(e)))
        problem(`the text at ${at(e)} writes the unit or into a systemd unit folder: ${inlineText(e)}`);
    if (units.length > 1) problem(`the boxes write ${UNIT_FILE} with ${units.length} heredocs, not one`);
    for (const u of units)
      if (u.step !== "mailpit")
        problem(`a box of step ${u.step} writes ${UNIT_FILE} (only the step mailpit may)`);
    const unit = units[0]?.text;
    let smtp = null;
    let listen = null;
    if (!unit) problem(`no Mailpit box writes the unit with ${UNIT_HEADER} … ${UNIT_END}`);
    else {
      // As systemd reads it: the last value of a key wins, spaces around = do not count.
      const service = serviceOf(unit);
      const last = (key) => service.get(key)?.at(-1);
      const execs = service.get("ExecStart") ?? [];
      if (execs.length !== 1) problem(`the unit has ${execs.length} ExecStart= lines, not one`);
      const words = (execs[0] ?? "").split(/\s+/).filter(Boolean);
      if (words[0] !== "/usr/local/bin/mailpit")
        problem(
          `the unit's ExecStart= does not run /usr/local/bin/mailpit as it is: ${words[0] ?? "nothing"}`,
        );
      // Mailpit's flags as its parser reads them: only the page's options, each once (the last one would win).
      const given = new Map();
      for (let k = 1; k < words.length; k += 1) {
        const m = /^--([a-z0-9-]+)(?:=(.*))?$/.exec(words[k]);
        if (!m || !MAILPIT_OPTIONS.includes(m[1])) {
          problem(`the unit gives Mailpit ${words[k]}, which is none of --${MAILPIT_OPTIONS.join(", --")}`);
          continue;
        }
        let value = m[2];
        if (value === undefined && MAILPIT_VALUED.includes(m[1])) {
          value = words[k + 1];
          k += 1;
        }
        given.set(m[1], [...(given.get(m[1]) ?? []), value ?? ""]);
      }
      for (const [name, values] of given)
        if (values.length > 1)
          problem(`the unit gives --${name} ${values.length} times (Mailpit takes the last)`);
      smtp = given.get("smtp")?.at(-1) ?? null;
      listen = given.get("listen")?.at(-1) ?? null;
      for (const [what, value] of [
        ["SMTP", smtp],
        ["UI", listen],
      ]) {
        if (!value || !/^127\.0\.0\.1:\d+$/.test(value))
          problem(
            `the unit binds Mailpit's ${what} to ${value ?? "its default (every address)"}, not 127.0.0.1`,
          );
      }
      for (const key of ["Environment", "EnvironmentFile", "PassEnvironment", "UnsetEnvironment"])
        if (service.has(key))
          problem(`the unit sets ${key}= (Mailpit takes its options from MP_* variables too)`);
      // An empty User= or DynamicUser= resets it, as systemd reads it: Mailpit runs as another user only when the last
      // DynamicUser= is true or the last User= is a plain name other than root. A number, or a specifier such as %u
      // (root for the system manager), is refused.
      const user = last("User") || undefined;
      const dynamic = /^(?:yes|true|1|on)$/i.test(last("DynamicUser") ?? "");
      if (user === "root" || user === "0" || (user === undefined && !dynamic))
        problem("the unit runs Mailpit as root (no DynamicUser=yes and no other User=)");
      else if (user !== undefined && !/^[a-z_][a-z0-9_-]*$/.test(user))
        problem(
          `the unit's User=${user} is not a plain user name (a number or a specifier such as %u can be root)`,
        );
      if (!mailpit.some((b) => /systemctl enable --now mailpit\b/.test(b.text)))
        problem("no box runs systemctl enable --now mailpit");
    }
    // Nothing changes Mailpit around its unit (a drop-in, systemctl edit or set-environment, an MP_* variable), in the
    // boxes or in the text.
    const SETTINGS = /mailpit\.service\.d|systemctl\s+(?:edit|set-environment)\b|\bMP_[A-Z0-9_]+=/;
    for (const b of ownBoxes)
      if (SETTINGS.test(b.text))
        problem(`a box of step ${b.step} changes Mailpit's settings outside its unit`);
    for (const e of inlineCode())
      if (SETTINGS.test(inlineText(e)))
        problem(`the text at ${at(e)} changes Mailpit's settings outside its unit: ${inlineText(e)}`);
    // Mailpit runs only as the unit's ExecStart=. Outside the unit's heredoc, in all boxes and in the text, a command
    // that names Mailpit's binary (mailpitBinary), also in a script it hands to a shell or env -S (commandsDeep), runs
    // it only as `mailpit version …` or `mailpit readyz --listen 127.0.0.1:<port>`, with sudo before it at most (in a
    // "You see" block, its output `mailpit v<version> …` and `mailpit ready` too), hands the name to systemctl or
    // journalctl, or is the checked tar or install. Whatever else comes before the binary (sudo's options, nohup, env, a
    // keyword, cp) runs it on its own addresses or copies it. No command runs systemd-run (a transient unit, root unless
    // it says otherwise) or feeds a shell from a pipe or heredoc (echo … | sh), whose commands no check reads.
    /** A word that names Mailpit's binary: a word mailpit, …/mailpit or NAME=…mailpit, but the unit's state folder. */
    const mailpitBinary = (w) => /(?:^|[/=])mailpit$/.test(w) && w !== "/var/lib/mailpit";
    const HANDLED = [
      "tar -xzf mailpit-linux-amd64.tar.gz mailpit",
      "sudo install -o root -g root -m 0755 mailpit /usr/local/bin/mailpit",
    ];
    /** What may come before a shell that then reads its commands from its input (sudo sh, env X=1 bash, sh). */
    const RUNNER =
      /^(?:(?:\S*\/)?(?:(?:ba|da|z|k)?sh|sudo|doas|pkexec|su|runuser|env|nohup|exec|command|builtin|time|nice|setsid|xargs)|[A-Za-z_]\w*=.*)$/;
    const mailpitRuns = (text, where, see) => {
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i] === UNIT_HEADER) {
          const end = lines.indexOf(UNIT_END, i + 1);
          if (end > i) i = end;
          continue;
        }
        // The line as written: Mailpit's address flags only in `readyz --listen 127.0.0.1:<port>`, so no second
        // Mailpit on its own addresses hides in a word that the parse does not read as a command.
        const flags = lines[i]
          .replace(/\breadyz --listen 127\.0\.0\.1:\d+(?![\w.:-])/g, "")
          .match(/--(?:smtp|listen)[\w-]*/g);
        if (flags)
          problem(
            `${where} gives Mailpit's flag ${[...new Set(flags)].join(", ")} outside its unit (only mailpit readyz --listen 127.0.0.1:<port> may name one): ${lines[i].trim()}`,
          );
        for (const { text: command, words, handed } of commandsDeep(lines[i])) {
          // The word mailpit (the binary, bare or with a path such as /usr/local/bin/ or ./) stands only as a whole
          // word, where the checks below judge its command, or in a script handed to a shell, read as commands of
          // its own; never inside another word (a program handed whole to python3 -c, tmux, at or watch runs as
          // written, as root and on every address). The check line's echo "mailpit ready" only prints the word; a
          // mailpit/ is a folder (the release's URL), which runs nothing.
          if (command !== 'echo "mailpit ready"')
            words.forEach((w, k) => {
              const inside =
                (w.match(/(?<![\w.-])mailpit(?![\w./-])/g) ?? []).length -
                (/(?:^|[/=])mailpit$/.test(w) ? 1 : 0);
              if (!handed.has(k) && inside > 0)
                problem(
                  `${where} names Mailpit inside a word that no check reads as a command (a program handed whole to python3 -c, tmux, at or watch runs as written, as root and on every address): ${command}`,
                );
            });
          if (words.some((w) => /(?:^|\/)systemd-run$/.test(w)))
            problem(
              `${where} runs systemd-run (a transient unit, as root unless it says otherwise): ${command}`,
            );
          const operands = words.filter((w) => !/^-|^\d*[<>]/.test(w));
          if (operands.length > 0 && SHELL.test(operands.at(-1)) && RUNNER.test(operands[0]))
            problem(
              `${where} feeds a shell from a pipe or a heredoc, whose commands no check reads (Mailpit outside its unit, for one): ${command}`,
            );
          const k = words.findIndex(mailpitBinary);
          if (k < 0 || /^(?:sudo\s+)?(?:systemctl|journalctl)\s/.test(command) || HANDLED.includes(command))
            continue;
          const rest = words.slice(k + 1).join(" ");
          const ran =
            /^version(?: --no-release-check)?$|^readyz --listen 127\.0\.0\.1:\d+$/.test(rest) ||
            (see && /^(?:v\d+\.\d+\.\d+(?: .*)?|ready)$/.test(rest));
          if (!(k === 0 || (k === 1 && words[0] === "sudo")) || !ran)
            problem(
              `${where} runs or handles Mailpit's binary outside its unit (the server runs only as the unit's ExecStart=; a box may run only mailpit version or mailpit readyz --listen 127.0.0.1:<port>): ${command}`,
            );
        }
      }
    };
    for (const b of ownBoxes) mailpitRuns(b.text, `a box of step ${b.step}`, false);
    for (const e of inlineCode())
      mailpitRuns(
        inlineText(e),
        `the text at ${at(e)}`,
        page.ancestors(e).some((a) => page.classes(a).includes("see")),
      );
    // The boxes that read the mail, and the check line, ask the UI and API where the unit has them.
    const uiPorts = ownBoxes.flatMap((b) => [
      ...[...b.text.matchAll(/http:\/\/127\.0\.0\.1:(\d+)\/api\/v1\//g)].map((m) => m[1]),
      ...[...b.text.matchAll(/readyz --listen 127\.0\.0\.1:(\d+)/g)].map((m) => m[1]),
    ]);
    if (!ownBoxes.some((b) => b.step === "read-mail" && /http:\/\/127\.0\.0\.1:\d+\/api\/v1\//.test(b.text)))
      problem("no box of the step read-mail asks Mailpit's API");
    for (const port of new Set(uiPorts))
      if (listen !== null && `127.0.0.1:${port}` !== listen)
        problem(`a box asks Mailpit at 127.0.0.1:${port}, but the unit listens on ${listen}`);
    const env = generated.get("env") ?? "";
    for (const file of ["platform-backend.env", "ota-backend.env"]) {
      const call = setterCalls(env).find((c) => c.file === file);
      const url = call?.lines.find(([n]) => n === "SMTP_URL")?.[1];
      if (url !== "smtp://127.0.0.1:1025")
        problem(`${file} SMTP_URL is ${url ?? "not set"}, not smtp://127.0.0.1:1025`);
      else if (smtp !== null && url !== `smtp://${smtp}`)
        problem(`${file} SMTP_URL ${url} is not the unit's SMTP address ${smtp}`);
    }
  });

  check("AC8", (problem) => {
    // Every scan reads the page as written, decoded and as a browser shows it, so neither an entity nor a tag between
    // the parts hides a value. A problem found only after decoding names no line.
    const seen = new Set();
    const scan = (re, judge, texts = ["html", "decoded", "shown"]) => {
      const all = { html, decoded, shown };
      for (const name of texts) {
        for (const m of all[name].matchAll(re)) {
          const message = judge(m);
          if (message === null) continue;
          if (seen.has(message)) continue;
          seen.add(message);
          problem(`${name === "html" ? `${lineOf(m.index)}: ` : `(${name}) `}${message}`);
        }
      }
    };
    for (const [re, what] of [
      [/(?<![A-Za-z0-9])(?:sk|rk|pk)_(?:test|live)_(?=[A-Za-z0-9])/g, "a Stripe key"],
      [/(?<![A-Za-z0-9])whsec_(?=[A-Za-z0-9])/g, "a webhook signing secret"],
      [/-----BEGIN[\s\u00a0][A-Z \u00a0]*PRIVATE[\s\u00a0]KEY/g, "a private key"],
    ])
      scan(re, (m) => `${what}: ${m[0]}… (only the placeholder form ${m[0]}… is allowed)`);
    const isReserved = (host) =>
      /(?:^|\.)example\.(?:com|net|org)$/.test(host) || /\.(?:example|test|invalid|localhost)$/.test(host);
    const isVendor = (host) => VENDOR_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
    const DOMAIN_LIKE =
      /(?<![\w.@-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|dev|app|co|uk|de|eu|info|biz|ai|cloud|example|test|invalid|localhost|internal|travel|tours|agency|holiday|holidays|flights|aero|online|site|store|shop|tech|xyz|me|us|ca|au|nz|in|fr|nl|es|it|ch|at|be|dk|fi|se|ie|pt|gr|tr|ae|sg|hk|jp|cn|kr|br|mx|ru|ua|za|tv|cc)(?![\w-])/gi;
    const foreign = (host) => !isReserved(host) && !isVendor(host);
    const hostsFound = new Set();
    scan(DOMAIN_LIKE, (m) => {
      const host = m[0].toLowerCase();
      if (!foreign(host)) return null;
      hostsFound.add(host);
      return `the host ${host} is neither a reserved name nor a vendor's`;
    });
    // Any dotted word under any top-level name: in the text as shown, in the attributes, and in the strings and
    // comments of the scripts.
    const places = [
      shown,
      ...page.elements.flatMap((e) => Object.values(e.attrs)),
      ...jsPieces(logicText(page)),
      ...jsPieces(uiText(page)),
    ];
    for (const host of new Set(places.flatMap((text) => hostsIn(text))))
      if (foreign(host) && !hostsFound.has(host)) {
        hostsFound.add(host);
        problem(
          `the host ${host} is neither a reserved name nor a vendor's (or add it to NOT_HOSTS if it is no host)`,
        );
      }
    scan(/[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g, (m) =>
      /(?:^|\.)example\.com$/.test(m[1].toLowerCase())
        ? null
        : `the e-mail address ${m[0]} is not @example.com`,
    );
    scan(/\bhttp:\/\/([^/\s"'<>]+)/gi, (m) =>
      /^127\.0\.0\.1(?::(?:\d+|\$\w+))?$/.test(m[1]) ? null : `http:// to ${m[1]}, not loopback`,
    );
    scan(/(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/\d{1,2})?(?![\d.])/g, (m) => {
      const ip = m[0];
      const [a, b, c] = ip.split(/[./]/).map(Number);
      const ok =
        ip === "127.0.0.1" ||
        ip === "0.0.0.0/0" ||
        (a === 192 && b === 0 && c === 2) ||
        (a === 198 && b === 51 && c === 100) ||
        (a === 203 && b === 0 && c === 113);
      if (ip === "0.0.0.0")
        return "the IPv4 address 0.0.0.0 (every address of the VM): a bind to it is public";
      return ok ? null : `the IPv4 address ${ip} is neither loopback nor TEST-NET`;
    });
    // IPv6 literals, as the URL parser reads them: only loopback (::1) and the documentation range 2001:db8::/32. The
    // unspecified address :: (as in [::]:8025) is every address of the VM.
    scan(
      /(?<![\w:.-])(?:[0-9a-f]{0,4}:){2,7}(?:[0-9a-f]{0,4}|\d{1,3}(?:\.\d{1,3}){3})(?:\/\d{1,3})?(?![\w:.-])/gi,
      (m) => {
        const literal = m[0].replace(/\/\d+$/, "");
        if (!isIPv6(literal)) return null;
        const host = new URL(`http://[${literal}]/`).hostname;
        if (host === "[::1]" || /^\[2001:db8(?::|\])/.test(host)) return null;
        if (host === "[::]")
          return "the IPv6 address :: (every address of the VM, as in [::]:8025): a bind to it is public";
        return `the IPv6 address ${literal} is neither loopback (::1) nor the documentation range 2001:db8::/32`;
      },
    );
    const major = repo.read(NVMRC).trim();
    for (const [re, what] of [
      [/nvm (?:install|use|alias default)/g, "an nvm command"],
      [/node_[0-9]+\.x|setup_[0-9]+\.x/g, "a NodeSource node_N.x source"],
      [/NODE_MAJOR/g, "NODE_MAJOR"],
      [/\bNode(?:\.?js)?[\s\u00a0]*v?[0-9]{2}\b/gi, "a Node.js major"],
      [new RegExp(`\\bv${major}\\.[0-9]`, "g"), `a Node.js ${major} version`],
    ])
      scan(re, () => `${what} (the page names no Node.js major)`, ["html", "decoded"]);
    for (const e of page.notes) {
      const where = `${e.attrs["data-src"] ?? ""} ${page.text(e)}`;
      if (/:\d|#L\d|\bline\s*\d|\blines\s*\d|\bL\d+\b|\bll?\.\s*\d/i.test(where))
        problem(`${at(e)}: a source note with a line number: ${where.trim()}`);
    }
    // A line anywhere: a repository path or a file name followed by :<digits>, or #L<digits>.
    const fileLine = new RegExp(
      `(?:(?<![\\w./-])(?:${REPO_DIRS.map((d) => d.replace(".", "\\.")).join("|")})[\\w./-]*|\\b[\\w.-]+\\.(?:${[...FILE_EXTENSIONS].join("|")})):\\d|#L\\d`,
      "g",
    );
    scan(fileLine, (m) => `a line number: ${m[0]}…`);
    scan(/(?<![\d])\d(?:[\s\u00a0.-]{0,3}\d)*(?![\d])/g, (m) => {
      const number = m[0].replace(/[^\d]/g, "");
      return number.length >= 13 && number.length <= 19 && luhn(number) && number !== TEST_CARD
        ? "a card number other than Stripe's documented test card"
        : null;
    });
    for (const e of page.controls)
      if (isCardControl(e)) problem(`${at(e)}: a card input ${e.attrs.id ?? ""}`);
    scan(/github\.com\/([A-Za-z0-9-]+)(?![A-Za-z0-9-])/gi, (m) =>
      m[1].toLowerCase() === "axllent" ? null : `a GitHub owner other than Mailpit's: ${m[1]}`,
    );
    // The repository's owner and its authors, never printed. A name of the page's own text is found as a whole word.
    const wordRe = (word) =>
      new RegExp(
        `(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "[\\s\\u00a0]+")}(?![\\p{L}\\p{N}])`,
        "iu",
      );
    const named = (word) => [html, decoded, shown].some((text) => wordRe(word).test(text));
    if (owner === "") {
      if (process.env.GITHUB_ACTIONS)
        problem("no GitHub owner to check: git remote get-url origin and GITHUB_REPOSITORY name none");
    } else if ([owner, ...owner.split(/[-_]/).filter((w) => w.length >= 5)].some(named))
      problem("the page names the repository's GitHub owner or a part of the name");
    if (authors === null) problem("git log gives no author to check the page against");
    else if (authors.some((name) => [name, ...name.split(/\s+/).filter((w) => w.length >= 4)].some(named)))
      problem("the page names one of the repository's authors or committers (the name is not printed)");
    // A personal name: two capitalised words that are no phrase of the page's own list.
    const strip = (w) => w.replace(/['’]s$/, "");
    const skip = (w) => /^(?:A|An|The|Web)$/.test(w) || /^[A-Z0-9]{2,}$/.test(strip(w));
    for (const m of shown.matchAll(
      /(?<![\p{L}\p{N}_'’-])(\p{Lu}[\p{L}'’-]*)(?=[ \u00a0]+(\p{Lu}[\p{L}'’-]*)(?![\p{L}\p{N}_-]))/gu,
    )) {
      const [a, b] = [m[1], m[2]];
      if (skip(a) || skip(b)) continue;
      const known = [a, strip(a)].some((x) => [b, strip(b)].some((y) => PHRASES.has(`${x} ${y}`)));
      if (!known && !seen.has(`${a} ${b}`)) {
        seen.add(`${a} ${b}`);
        problem(
          `two capitalised words (${a[0]}… ${b[0]}…) that are no phrase of PHRASES: a personal name? (add a product or a label to PHRASES)`,
        );
      }
    }
  });

  check("AC9", (problem) => {
    for (const e of page.notes) {
      const path = e.attrs["data-src"];
      if (!path) problem(`${at(e)}: a source note without data-src`);
      else if (path.split("/").includes("..") || !repo.exists(path))
        problem(`${at(e)}: the cited path ${path} does not exist`);
      // The note shows what it cites: the path or its file name, then after a comma what in it.
      const label = page
        .text(e)
        .split(",")[0]
        .trim()
        .replace(/:\d[\d-]*$/, ""); // a line number is AC8's
      if (path && label !== path && label !== basename(path))
        problem(`${at(e)}: a source note that shows ${label} but cites ${path}`);
    }
    // Every repository path in the boxes (as Copy gives them) and in the text as shown exists.
    const paths = new Set(
      [...ownBoxes.map((b) => b.text), shown].flatMap((text) =>
        (text.match(REPO_PATH) ?? []).map((path) => path.replace(/^\.\//, "")),
      ),
    );
    for (const path of paths)
      if (path.split("/").includes("..") || !repo.exists(path))
        problem(`the repository path ${path} of the boxes or the text does not exist`);
    for (const e of page.byTag("code")) {
      const text = page.text(e).trim().replace(/^\.\//, "");
      if (
        REPO_DIRS.some((d) => text.startsWith(d)) &&
        /^[A-Za-z0-9._/-]+$/.test(text) &&
        !repo.exists(text.replace(/\/$/, ""))
      )
        problem(`${at(e)}: the repository path ${text} does not exist`);
    }
    const claims = page.elements.filter((e) => (e.attrs["data-claim"] ?? "").startsWith("pkfare"));
    const inScope = claims.filter((e) => page.ancestors(e).some((a) => a.attrs.id === "s-scope"));
    const inStart = claims.filter((e) => page.ancestors(e).some((a) => a.attrs.id === "s-start"));
    if (inScope.length !== 1 || inStart.length !== 1)
      problem(
        `the PKFare line is ${inScope.length} times in the scope paragraph and ${inStart.length} times in "Before you start", not once each`,
      );
    for (const e of claims) {
      if ([e, ...page.ancestors(e)].some(hidden)) problem(`${at(e)}: the PKFare line is hidden`);
      const text = page.text(e).replace(/\s+/g, " ");
      const missing = PKFARE_TASKS.filter((t) => !text.includes(t));
      if (missing.length > 0 || !/PKFare is not available/.test(text))
        problem(`${at(e)}: the PKFare line does not name ${missing.join(", ") || "its point"}`);
    }
    if (G) for (const i of G.INPUTS) if (/PKFARE/i.test(i.id)) problem(`the input ${i.id} is a PKFare field`);
    for (const e of page.controls)
      if (isPkfareControl(e)) problem(`${at(e)}: a PKFare control ${e.attrs.id ?? ""}`);
    for (const b of boxes)
      for (const c of setterCalls(b.text))
        for (const [n] of c.lines) if (n.startsWith("PKFARE_")) problem(`a box sets ${c.file} ${n}`);
  });

  return problems;
}

const format = ({ item, message }) => `${item}: ${message}`;

// ---- Tests: the page in the repository -----------------------------------------------------------------------------

const scratch = mkdtempSync(join(tmpdir(), "x078-gcp-minimal-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

let realProblems = null;
const read = new Set();
function problemsOfPage() {
  realProblems ??= pageProblems(ROOT, { record: read });
  return realProblems;
}
const only = (item) =>
  problemsOfPage()
    .filter((p) => p.item === item)
    .map(format);

describe("deploy/gcp-deployment/gcp-minimal.html", () => {
  it("is one of exactly two files of its folder, on disk and in git ls-files [X-078 AC1]", () => {
    assert.deepEqual(only("AC1"), []);
  });
  it("has the full guide's head and Content-Security-Policy, loads and stores nothing, runs no injected code and links only #ids and allowed vendor pages [X-078 AC2]", () => {
    assert.deepEqual(only("AC2"), []);
  });
  it("names only steps of ALL_STEPS in its provision-vm.sh --steps lists, never harden, ssh or egress, and runs every step but harden and summary in order [X-078 AC3]", () => {
    assert.deepEqual(only("AC3"), []);
  });
  it("sets only template lines that are not generated, every CHANGE_ME line, through the full guide's setter, envToken and shQuote [X-078 AC4]", () => {
    assert.deepEqual(only("AC4"), []);
  });
  it("checks its inputs with the code's patterns, derives senders that both configs take, and asks for no operator [X-078 AC5]", () => {
    assert.deepEqual(only("AC5"), []);
  });
  it("copies the release with cp -a, never mv, and runs its steps in the specification's order [X-078 AC6]", () => {
    assert.deepEqual(only("AC6"), []);
  });
  it("pins one Mailpit release of CI's minor, checks its SHA-256 before the install, binds it to 127.0.0.1 without root, and points SMTP_URL at it [X-078 AC7]", () => {
    assert.deepEqual(only("AC7"), []);
  });
  it("holds no secret-shaped value, foreign host or address, Node.js major, line number in a note, card number but Stripe's test card, or GitHub owner [X-078 AC8]", () => {
    assert.deepEqual(only("AC8"), []);
  });
  it("cites only paths that exist, and says twice that PKFare waits for PBE-083, PBE-084 and PAD-018 [X-078 AC9]", () => {
    assert.deepEqual(only("AC9"), []);
  });
  it("gives only problems that name an item AC1 to AC9 [X-078 AC1]", () => {
    for (const p of problemsOfPage()) assert.ok(ITEMS.includes(p.item), format(p));
  });
});

// ---- Tests: each item fails on a copy with one wrong item ------------------------------------------------------------

let copies = 0;
/** A temporary root with a copy of every file pageProblems read in the repository, then `files` written over it. */
function scratchCopy(files = {}, remove = []) {
  problemsOfPage();
  copies += 1;
  const dir = join(scratch, `copy-${copies}`);
  const copy = (path) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    copyFileSync(join(ROOT, path), join(dir, path));
  };
  for (const path of read) {
    if (path.endsWith("/")) {
      const folder = path.slice(0, -1);
      mkdirSync(join(dir, folder), { recursive: true });
      for (const name of readdirSync(join(ROOT, folder)))
        if (statSync(join(ROOT, folder, name)).isFile()) copy(`${folder}/${name}`);
    } else if (existsSync(join(ROOT, path))) {
      if (statSync(join(ROOT, path)).isFile()) copy(path);
      else mkdirSync(join(dir, path), { recursive: true });
    }
  }
  for (const path of remove) rmSync(join(dir, path), { force: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}
const PAGE_HTML = readFileSync(join(ROOT, PAGE), "utf8");
/** text with `from` replaced by `to`, where `from` occurs exactly once. */
function replaceOnce(text, from, to) {
  const at = text.indexOf(from);
  assert.ok(
    at >= 0 && text.indexOf(from, at + 1) < 0,
    `the page holds ${JSON.stringify(from.slice(0, 60))} exactly once`,
  );
  return text.slice(0, at) + to + text.slice(at + from.length);
}
/** text with the first `from` replaced by `to` (the page holds it at least once). */
function replaceFirst(text, from, to) {
  assert.ok(text.includes(from), `the page holds ${JSON.stringify(from.slice(0, 60))}`);
  return text.replace(from, () => to);
}
const beforeMain = (html) => (text) => replaceOnce(text, "</main>", `${html}\n</main>`);
const beforeLastScriptEnd = (code) => (text) => {
  const at = text.lastIndexOf("</script>");
  return `${text.slice(0, at)}${code}\n${text.slice(at)}`;
};
/** The page with the step section `id` moved to just before the section `before`. */
function moveStep(text, id, before) {
  const start = text.indexOf(`<section class="step" id="step-${id}"`);
  const end = text.indexOf("</section>", start) + "</section>".length;
  assert.ok(start >= 0 && end > start, `the page has the step ${id}`);
  const section = text.slice(start, end);
  const rest = text.slice(0, start) + text.slice(end);
  const at = rest.indexOf(`<section class="step" id="step-${before}"`);
  assert.ok(at >= 0, `the page has the step ${before}`);
  return rest.slice(0, at) + section + "\n" + rest.slice(at);
}
const fileWith = (path, from, to) => () => {
  const text = readFileSync(join(ROOT, path), "utf8");
  assert.ok(text.includes(from), `${path} holds ${JSON.stringify(from)}`);
  return { [path]: text.replace(from, () => to) };
};
/** The page with a line after the Mailpit unit box's systemctl enable line. */
const afterEnable = (line) => (text) =>
  replaceOnce(
    text,
    "sudo systemctl daemon-reload &amp;&amp; sudo systemctl enable --now mailpit\n",
    `sudo systemctl daemon-reload &amp;&amp; sudo systemctl enable --now mailpit\n${line}\n`,
  );
/** The page with a paragraph after the Mailpit step's Why. */
const afterMailpitWhy = (html) => (text) =>
  replaceOnce(
    text,
    "so use test accounts and test data only.\n            </p>",
    `so use test accounts and test data only.\n            </p>\n            ${html}`,
  );
/** The page with a line in the deploy box just before its copy line. */
const beforeTheCopy = (line) => (text) =>
  replaceOnce(
    text,
    'SHA=$(git rev-parse HEAD)\nsudo test -d "/srv/velexis/releases/$SHA"',
    `SHA=$(git rev-parse HEAD)\n${line}\nsudo test -d "/srv/velexis/releases/$SHA"`,
  );
/** The page with a statement at the start of guide-ui's compute(), which runs on every input. */
const inCompute = (statement) => (text) =>
  replaceOnce(
    text,
    "        function compute() {\n          const values = readValues();\n",
    `        function compute() {\n          const values = readValues();\n          ${statement}\n`,
  );
/** The page with words after the deploy step's last sentence ("… and paste the first box again"). */
const afterRefused = (html) => (text) =>
  replaceOnce(text, "and paste the first box again.\n", `and paste the first box again, ${html}.\n`);

/**
 * Each mutation of the page (or, with `files` or `remove`, of a repository file it reads; with `options`, another
 * owner or authors for AC8) and the problem it must give, and only problems of its item; with `also`, the other items
 * that must name it too (an address of every interface in the unit is AC7's and AC8's). Every item AC1 to AC9 has at
 * least one.
 */
const MUTATIONS = [
  {
    what: "a third file deploy/gcp-deployment/notes.txt",
    files: () => ({ "deploy/gcp-deployment/notes.txt": "x\n" }),
    item: "AC1",
    message: /^deploy\/gcp-deployment holds \["gcp-minimal\.html","index\.html","notes\.txt"\], not exactly/,
  },
  {
    what: "the color-scheme meta changed",
    mutate: (t) =>
      replaceOnce(
        t,
        '<meta name="color-scheme" content="light dark" />',
        '<meta name="color-scheme" content="light" />',
      ),
    item: "AC2",
    message: /^the head up to the referrer meta is not the full guide's: line 6 differs$/,
  },
  {
    what: "connect-src * in the Content-Security-Policy",
    mutate: (t) => replaceOnce(t, "connect-src 'none'", "connect-src *"),
    item: "AC2",
    message: /^the head up to the referrer meta|^the Content-Security-Policy is not exactly/,
  },
  {
    what: "localStorage.setItem appended to #guide-ui",
    mutate: beforeLastScriptEnd('localStorage.setItem("velexis", "x");'),
    item: "AC2",
    message: /localStorage \(the page stores nothing\)$/,
  },
  {
    what: 'document.body.innerHTML = "" appended to #guide-ui',
    mutate: beforeLastScriptEnd('document.body.innerHTML = "";'),
    item: "AC2",
    message: /innerHTML$/,
  },
  {
    what: "a button with an inline onclick handler",
    mutate: beforeMain('<button type="button" onclick="update()">x</button>'),
    item: "AC2",
    message: /inline (?:handler onclick=|on…= handler)$/,
  },
  {
    what: "a link to a host outside the allowed vendors",
    mutate: beforeMain('<a href="https://example.org/" target="_blank" rel="noopener noreferrer">x</a>'),
    item: "AC2",
    message: /a link to https:\/\/example\.org\/, which is neither #id nor https:\/\/ on an allowed host$/,
  },
  {
    what: "a vendor link without rel and target",
    mutate: beforeMain('<a href="https://docs.stripe.com/testing">x</a>'),
    item: "AC2",
    message: /the link to docs\.stripe\.com needs target="_blank" rel="noopener noreferrer"$/,
  },
  {
    what: "fetch( appended to #guide-ui",
    mutate: beforeLastScriptEnd('fetch("https://docs.stripe.com/");'),
    item: "AC2",
    message: /fetch\( \(the page loads nothing\)$/,
  },
  {
    what: "harden added to provisioning run 1",
    mutate: (t) => replaceOnce(t, "--steps packages,node<", "--steps packages,node,harden<"),
    item: "AC3",
    message: /^a --steps list names harden$|^the --steps lists run /,
  },
  {
    what: "caddyconf left out of run 3",
    mutate: (t) => replaceOnce(t, "--steps scripts,caddyconf<", "--steps scripts<"),
    item: "AC3",
    message:
      /^the --steps lists run packages,node,users,postgres,redis,caddy,keys,database,envfiles,scripts, not every step/,
  },
  {
    what: "users after postgres in run 2",
    mutate: (t) => replaceOnce(t, "--steps users,postgres,", "--steps postgres,users,"),
    item: "AC3",
    message: /^the --steps lists run packages,node,postgres,users,/,
  },
  {
    what: "run 3 without --steps",
    mutate: (t) => replaceOnce(t, "provision-vm.sh --steps scripts,caddyconf<", "provision-vm.sh<"),
    item: "AC3",
    message: /runs provision-vm\.sh without --steps|^the --steps lists run /,
  },
  {
    what: "a new step in provision-vm.sh's ALL_STEPS",
    files: fileWith(PROVISION, 'scripts caddyconf summary"', 'scripts caddyconf newstep summary"'),
    item: "AC3",
    message: /not every step of ALL_STEPS but harden and summary, in order \(.*caddyconf,newstep\)$/,
  },
  {
    what: "caddy.env's ACME_EMAIL written as ACME_MAIL",
    mutate: (t) => replaceOnce(t, '["ACME_EMAIL", "ACME_EMAIL"]', '["ACME_MAIL", "ACME_EMAIL"]'),
    item: "AC4",
    message: /^caddy\.env ACME_MAIL: not a \^NAME= line of its template$/,
  },
  {
    what: "backup.env's RCLONE_REMOTE left out",
    mutate: (t) =>
      replaceOnce(
        t,
        '["backup.env", [["RCLONE_REMOTE", { constant: "offsite:unused" }]]]',
        '["backup.env", []]',
      ),
    item: "AC4",
    message: /^backup\.env RCLONE_REMOTE: a CHANGE_ME line of the template that the page does not set$/,
  },
  {
    what: "the generated REDIS_PASSWORD set in backup.env",
    mutate: (t) =>
      replaceOnce(
        t,
        '[["RCLONE_REMOTE", { constant: "offsite:unused" }]]',
        '[["RCLONE_REMOTE", { constant: "offsite:unused" }], ["REDIS_PASSWORD", { constant: "x" }]]',
      ),
    item: "AC4",
    message: /^backup\.env REDIS_PASSWORD: a generated @@…@@ line$/,
  },
  {
    what: "umask 022 in #tpl-setenv",
    mutate: (t) => replaceOnce(t, "\numask 077\n", "\numask 022\n"),
    item: "AC4",
    message: /^#tpl-setenv is not the full guide's #tpl-setenv text, byte for byte$/,
  },
  {
    what: "envToken trims a plain value",
    mutate: (t) =>
      replaceOnce(t, "if (PLAIN.test(raw)) return raw;", "if (PLAIN.test(raw)) return raw.trim();"),
    item: "AC4",
    message: /^envToken is not the full guide's function, byte for byte$/,
  },
  {
    what: "shQuote quotes with double quotes",
    mutate: (t) =>
      replaceOnce(t, `return "'" + raw.replaceAll("'", "'\\\\''") + "'";`, `return '"' + raw + '"';`),
    item: "AC4",
    message: /^shQuote is not the full guide's function, byte for byte$/,
  },
  {
    what: "a new CHANGE_ME line in deploy/env/caddy.env.example",
    files: () => ({
      [`${ENV_DIR}/caddy.env.example`]: `${readFileSync(join(ROOT, ENV_DIR, "caddy.env.example"), "utf8")}NEW_SETTING=CHANGE_ME\n`,
    }),
    item: "AC4",
    message: /^caddy\.env NEW_SETTING: a CHANGE_ME line of the template that the page does not set$/,
  },
  {
    what: "the page's Stripe secret key pattern without _",
    mutate: (t) => replaceOnce(t, "/^(?:sk|rk)_test_[A-Za-z0-9_]+$/", "/^(?:sk|rk)_test_[A-Za-z0-9]+$/"),
    item: "AC5",
    message: /^the input STRIPE_SK_TEST's pattern is not STRIPE_KEY_PATTERNS\.secret\.test of /,
  },
  {
    what: "the OTA config's webhook secret pattern {12,}",
    files: fileWith(
      OTA_CONFIG,
      "export const STRIPE_WEBHOOK_SECRET_PATTERN = /^whsec_[A-Za-z0-9+/=_-]{8,}$/;",
      "export const STRIPE_WEBHOOK_SECRET_PATTERN = /^whsec_[A-Za-z0-9+/=_-]{12,}$/;",
    ),
    item: "AC5",
    message: /^the input STRIPE_WHSEC_TEST's pattern is not STRIPE_WEBHOOK_SECRET_PATTERN of /,
  },
  {
    what: "the platform config's storefront domain at most 200 characters",
    files: fileWith(PLATFORM_CONFIG, "/^(?=.{1,222}$)(?:[a-z0-9]", "/^(?=.{1,200}$)(?:[a-z0-9]"),
    item: "AC5",
    message: /STOREFRONT_BASE_DOMAIN_PATTERN is not the one of |the code's storefront rule the other way$/,
  },
  {
    what: "the OTA config's e-mail address without +",
    files: fileWith(
      OTA_CONFIG,
      `const ADDRESS =\n  "[a-z0-9!#$%&'*+/=?^_\`{|}~-]+`,
      `const ADDRESS =\n  "[a-z0-9!#$%&'*/=?^_\`{|}~-]+`,
    ),
    item: "AC5",
    message:
      /^the input (?:ACME|ADMIN)_EMAIL's pattern is not EMAIL_ADDRESS of ota\/backend\/src\/config\.ts$/,
  },
  {
    what: "a ; in the platform's derived sender",
    mutate: (t) =>
      replaceOnce(
        t,
        '"Velexis <no-reply@platform." + domain + ">"',
        '"Velexis; <no-reply@platform." + domain + ">"',
      ),
    item: "AC5",
    message:
      /^MAIL_FROM_PLATFORM "Velexis; <no-reply@platform\.example\.net>" does not match MAIL_FROM_PATTERN of /,
  },
  {
    what: "an operator field",
    mutate: beforeMain('<input type="text" id="in-OPERATOR_NAME" autocomplete="off" />'),
    item: "AC5",
    message: /a control in-OPERATOR_NAME$/,
  },
  {
    what: "admin:grant with a fixed operator name",
    mutate: (t) => replaceOnce(t, '--operator "$USER"</code>', "--operator admin</code>"),
    item: "AC5",
    message: /^admin:grant does not pass --operator "\$USER": /,
  },
  {
    what: "the deploy box moves the release",
    mutate: (t) =>
      replaceOnce(
        t,
        'sudo cp -a "release/$SHA" "/srv/velexis/incoming/$SHA"',
        'sudo mv "release/$SHA" "/srv/velexis/incoming/$SHA"',
      ),
    item: "AC6",
    message: /^the deploy box does not copy the release with cp -a|^a box of step deploy moves with mv: /,
  },
  {
    what: "the machine check after the DNS records",
    mutate: (t) => moveStep(t, "machine", "dns-check"),
    item: "AC6",
    message: /^the steps run in the order ssh,ports,ip,dns,machine,dns-check,/,
  },
  {
    what: "the Mailpit step after the deploy",
    mutate: (t) => moveStep(t, "mailpit", "admin"),
    item: "AC6",
    message: /^the steps run in the order .*read-mail,deploy,mailpit,admin,/,
  },
  {
    what: "the SHA-256 check left out of the Mailpit box",
    mutate: (t) => replaceOnce(t, "' | sha256sum -c - &amp;&amp;\n", "' | cat &amp;&amp;\n"),
    item: "AC7",
    message: /^the Mailpit box checks no SHA-256 with sha256sum -c before it goes on/,
  },
  {
    what: "the SHA-256 check not chained to the install",
    mutate: (t) =>
      replaceOnce(
        t,
        "tar -xzf mailpit-linux-amd64.tar.gz mailpit &amp;&amp;\n",
        "tar -xzf mailpit-linux-amd64.tar.gz mailpit;\n",
      ),
    item: "AC7",
    message: /^a line between the download and the install does not end with &&/,
  },
  {
    what: "Mailpit's SMTP on every address",
    mutate: (t) => replaceOnce(t, "--smtp 127.0.0.1:1025", "--smtp [::]:1025"),
    item: "AC7",
    also: ["AC8"],
    message:
      /^the unit binds Mailpit's SMTP to \[::\]:1025, not 127\.0\.0\.1$|SMTP_URL .* is not the unit's SMTP address/,
  },
  {
    what: "Mailpit's UI without --listen",
    mutate: (t) => replaceOnce(t, " --listen 127.0.0.1:8025 --database", " --database"),
    item: "AC7",
    message: /^the unit binds Mailpit's UI to its default \(every address\), not 127\.0\.0\.1$/,
  },
  {
    what: "Mailpit as root",
    mutate: (t) => replaceOnce(t, "\nDynamicUser=yes\n", "\nUser=root\n"),
    item: "AC7",
    message: /^the unit runs Mailpit as root/,
  },
  {
    what: "Mailpit 1.30",
    mutate: (t) => t.replaceAll("v1.29.7", "v1.30.0"),
    item: "AC7",
    message: /^Mailpit v1\.30\.0 is not a release of CI's v1\.29$/,
  },
  {
    what: "SMTP_URL on port 2525",
    mutate: (t) =>
      replaceOnce(
        t,
        'const SMTP_URL = "smtp://127.0.0.1:1025";',
        'const SMTP_URL = "smtp://127.0.0.1:2525";',
      ),
    item: "AC7",
    message: /SMTP_URL is smtp:\/\/127\.0\.0\.1:2525, not smtp:\/\/127\.0\.0\.1:1025$/,
  },
  {
    what: "CI's Mailpit image moved to v1.31",
    files: () => ({
      [CI]: readFileSync(join(ROOT, CI), "utf8").replaceAll("axllent/mailpit:v1.29", "axllent/mailpit:v1.31"),
    }),
    item: "AC7",
    message: /^Mailpit v1\.29\.7 is not a release of CI's v1\.31$/,
  },
  {
    what: "a Stripe test key with characters",
    mutate: beforeMain(`<p>${parts("sk", "_test_", "abc123def456")}</p>`),
    item: "AC8",
    message: /a Stripe key: sk_test_… \(only the placeholder form/,
  },
  {
    what: "a private key header",
    mutate: beforeMain(`<p>${parts("-----BEGIN OPENSSH ", "PRIVATE KEY-----")}</p>`),
    item: "AC8",
    message: /a private key: /,
  },
  {
    what: "a host and an address of a real-looking domain",
    mutate: beforeMain(`<p>${parts("owner@", "velexis-mail", ".io")}</p>`),
    item: "AC8",
    message:
      /the host velexis-mail\.io is neither a reserved name nor a vendor's$|the e-mail address owner@velexis-mail\.io is not @example\.com$/,
  },
  {
    what: "a Node.js major",
    mutate: () =>
      replaceOnce(
        PAGE_HTML,
        "</main>",
        `<p>Node.js ${readFileSync(join(ROOT, NVMRC), "utf8").trim()}</p>\n</main>`,
      ),
    item: "AC8",
    message: /a Node\.js major \(the page names no Node\.js major\)$/,
  },
  {
    what: "a line number in a source note's text",
    mutate: (t) =>
      replaceFirst(
        t,
        '<span class="src" data-src="deploy/scripts/deploy.sh">deploy/scripts/deploy.sh</span>',
        '<span class="src" data-src="deploy/scripts/deploy.sh">deploy/scripts/deploy.sh:42</span>',
      ),
    item: "AC8",
    message: /a source note with a line number: deploy\/scripts\/deploy\.sh deploy\/scripts\/deploy\.sh:42$/,
  },
  {
    what: "another Stripe test card",
    mutate: beforeMain(`<p>${["4000", "0566", "5566", "5556"].join(" ")}</p>`),
    item: "AC8",
    message: /a card number other than Stripe's documented test card$/,
  },
  {
    what: "a card input",
    mutate: beforeMain('<input type="text" id="in-CARD_NUMBER" autocomplete="off" />'),
    item: "AC8",
    message: /a card input in-CARD_NUMBER$/,
  },
  {
    what: "a GitHub owner other than Mailpit's",
    mutate: beforeMain(`<p>${parts("https://", "github.com/", "someone/velexis-ota")}</p>`),
    item: "AC8",
    message: /a GitHub owner other than Mailpit's: someone$/,
  },
  {
    what: "a cited path that does not exist",
    mutate: (t) =>
      replaceFirst(t, 'data-src="deploy/scripts/deploy.sh"', 'data-src="deploy/scripts/deploy-gone.sh"'),
    item: "AC9",
    message: /the cited path deploy\/scripts\/deploy-gone\.sh does not exist$/,
  },
  {
    what: "a cited file removed from the repository",
    remove: ["deploy/caddy/build/versions.env"],
    item: "AC9",
    message: /the cited path deploy\/caddy\/build\/versions\.env does not exist$/,
  },
  {
    what: "a repository path in <code> that does not exist",
    mutate: beforeMain("<p><code>deploy/scripts/not-there.sh</code></p>"),
    item: "AC9",
    message: /the repository path deploy\/scripts\/not-there\.sh does not exist$/,
  },
  {
    what: "the PKFare line without PAD-018",
    mutate: (t) => t.replaceAll("PAD-018", "PAD-000"),
    item: "AC9",
    message: /the PKFare line does not name PAD-018$/,
  },
  {
    what: "a PKFare field",
    mutate: beforeMain('<input type="text" id="in-PKFARE_PARTNER_ID" autocomplete="off" />'),
    item: "AC9",
    message: /a PKFare control in-PKFARE_PARTNER_ID$/,
  },
  // ---- From the review of round 1 (each of these passed the test before).
  {
    what: "a link whose user name is an allowed host",
    mutate: beforeMain(
      '<p><a href="https://docs.stripe.com:@example.org/" target="_blank" rel="noopener noreferrer">x</a></p>',
    ),
    item: "AC2",
    message:
      /a link to https:\/\/docs\.stripe\.com:@example\.org\/, which is neither #id nor https:\/\/ on an allowed host$/,
  },
  {
    what: "history.replaceState with the secret key",
    mutate: beforeLastScriptEnd(
      'history.replaceState({ v: document.getElementById("in-STRIPE_SK_TEST").value }, "");',
    ),
    item: "AC2",
    message: /the session history \(the page stores nothing\)$/,
  },
  {
    what: "window.name with the secret key",
    mutate: beforeLastScriptEnd('window.name = document.getElementById("in-STRIPE_SK_TEST").value;'),
    item: "AC2",
    message: /window\.name \(the page stores nothing\)$/,
  },
  {
    what: "cookieStore.set",
    mutate: beforeLastScriptEnd('cookieStore.set("velexis", "x");'),
    item: "AC2",
    message: /a cookie \(the page stores nothing\)$/,
  },
  {
    what: 'document["cookie"]',
    mutate: beforeLastScriptEnd('document["cookie"] = "velexis=x";'),
    item: "AC2",
    message: /a cookie \(the page stores nothing\)$/,
  },
  {
    what: 'setAttribute("src", …)',
    mutate: beforeLastScriptEnd(
      'document.body.appendChild(document.createElement("i")).setAttribute("src", "https://docs.stripe.com/x");',
    ),
    item: "AC2",
    message: /a setAttribute of a loading attribute \(the page loads nothing\)$/,
  },
  {
    what: "an SVG image with xlink:href",
    mutate: beforeMain('<svg width="1" height="1"><image xlink:href="https://docs.stripe.com/x" /></svg>'),
    item: "AC2",
    message: /a xlink:href= attribute \(the page loads nothing\)$/,
  },
  {
    what: "a CSS image-set(",
    mutate: beforeMain(`<p style="background-image: image-set('data:,x' 1x)">x</p>`),
    item: "AC2",
    message: /a CSS image-set\( \(the page loads nothing\)$/,
  },
  {
    what: "a second #tpl-setenv after the first",
    mutate: (t) => {
      const start = t.indexOf('<script type="text/plain" id="tpl-setenv">');
      const end = t.indexOf("</script>", start) + "</script>".length;
      assert.ok(start >= 0, "the page has #tpl-setenv");
      return `${t.slice(0, end)}\n${t.slice(start, end)}${t.slice(end)}`;
    },
    item: "AC2",
    message: /^the id tpl-setenv occurs 2 times$/,
  },
  {
    what: "the secret key's field as type text",
    mutate: (t) =>
      replaceOnce(
        t,
        'type="password"\n                    id="in-STRIPE_SK_TEST"',
        'type="text"\n                    id="in-STRIPE_SK_TEST"',
      ),
    item: "AC2",
    message: /^the secret input in-STRIPE_SK_TEST is not an <input type="password">$/,
  },
  {
    what: "the secret key not marked secret in INPUTS",
    mutate: (t) =>
      replaceOnce(
        t,
        '255,\n              "trim",\n              true,\n            ],\n            [\n              "STRIPE_PK_TEST"',
        '255,\n              "trim",\n              false,\n            ],\n            [\n              "STRIPE_PK_TEST"',
      ),
    item: "AC2",
    message: /^the secret inputs are |^the env box shows STRIPE_SECRET_KEY_TEST unmasked/,
  },
  {
    what: "the webhook secret's field with autocomplete on",
    mutate: (t) =>
      replaceOnce(
        t,
        'id="in-STRIPE_WHSEC_TEST"\n                    autocomplete="off"',
        'id="in-STRIPE_WHSEC_TEST"\n                    autocomplete="on"',
      ),
    item: "AC2",
    message: /the control in-STRIPE_WHSEC_TEST without autocomplete="off"$/,
  },
  {
    what: "pagehide without clearSecrets()",
    mutate: (t) =>
      replaceOnce(
        t,
        'window.addEventListener("pagehide", () => {\n            clearSecrets();\n',
        'window.addEventListener("pagehide", () => {\n',
      ),
    item: "AC2",
    message: /^the page does not empty the secret fields when it is left/,
  },
  {
    what: "run 2 with a second --steps harden (the script takes the last)",
    mutate: (t) => replaceOnce(t, "envfiles</code>", "envfiles --steps harden</code>"),
    item: "AC3",
    message: /gives provision-vm\.sh --steps 2 times/,
  },
  {
    what: "run 2 followed on its line by a run of harden",
    mutate: (t) =>
      replaceOnce(
        t,
        "envfiles</code>",
        "envfiles &amp;&amp; sudo bash deploy/scripts/provision-vm.sh --steps harden</code>",
      ),
    item: "AC3",
    message: /^a --steps list names harden$/,
  },
  {
    what: "the text tells the owner to run provision-vm.sh without --steps",
    mutate: (t) =>
      replaceOnce(
        t,
        "        </ul>",
        "<li>Run <code>sudo bash deploy/scripts/provision-vm.sh</code> again.</li>\n        </ul>",
      ),
    item: "AC3",
    message: /^the text at .* runs provision-vm\.sh without --steps/,
  },
  {
    what: "run 3's box runs it again as sudo -u root, with no --steps",
    mutate: (t) =>
      replaceOnce(
        t,
        "--steps scripts,caddyconf</code>",
        "--steps scripts,caddyconf\nsudo -u root bash deploy/scripts/provision-vm.sh</code>",
      ),
    item: "AC3",
    message: /runs provision-vm\.sh without --steps \(that runs harden too\): sudo -u root bash /,
  },
  {
    what: "run 2's box also runs sudo -- bash … --steps harden",
    mutate: (t) =>
      replaceOnce(
        t,
        "envfiles</code>",
        "envfiles\nsudo -- bash deploy/scripts/provision-vm.sh --steps harden</code>",
      ),
    item: "AC3",
    message: /^a --steps list names harden$/,
  },
  {
    what: "a new box of run 3's step runs sudo --preserve-env=CADDY_BINARY bash … --steps caddy",
    mutate: (t) =>
      replaceOnce(
        t,
        ">provision-vm.sh, steps scripts and caddyconf</span\n              >.\n            </p>",
        '>provision-vm.sh, steps scripts and caddyconf</span\n              >.\n            </p>\n            <pre class="cmd" data-where="vm"><code>cd ~/velexis-ota &amp;&amp; sudo --preserve-env=CADDY_BINARY bash deploy/scripts/provision-vm.sh --steps caddy</code></pre>',
      ),
    item: "AC3",
    message: /^the --steps lists run .*,caddyconf,caddy, not every step/,
  },
  {
    what: "a new box of run 3's step runs it as sudo --user root, with no --steps",
    mutate: (t) =>
      replaceOnce(
        t,
        ">provision-vm.sh, steps scripts and caddyconf</span\n              >.\n            </p>",
        '>provision-vm.sh, steps scripts and caddyconf</span\n              >.\n            </p>\n            <pre class="cmd" data-where="vm"><code>cd ~/velexis-ota &amp;&amp; sudo --user root bash "deploy/scripts/provision-vm.sh"</code></pre>',
      ),
    item: "AC3",
    message: /runs provision-vm\.sh without --steps \(that runs harden too\): sudo --user root bash /,
  },
  {
    what: "envToken assigned again",
    mutate: (t) =>
      replaceOnce(
        t,
        "        function shQuote(raw) {\n",
        "        envToken = (raw) => raw;\n        function shQuote(raw) {\n",
      ),
    item: "AC4",
    message: /^envToken is declared 1 times or assigned again$/,
  },
  {
    what: "pasteText drops set +o history",
    mutate: (t) =>
      replaceOnce(t, "? `\\n${text}` : text;", '? `\\n${text.replace("set +o history\\n", "")}` : text;'),
    item: "AC4",
    message: /^Copy does not give the env box with the shell history turned off first/,
  },
  {
    what: "a box copies an env file over /etc/velexis/ota-backend.env",
    mutate: (t) =>
      replaceOnce(
        t,
        "envfiles</code>",
        "envfiles\nsudo cp ~/ota-backend.env /etc/velexis/ota-backend.env</code>",
      ),
    item: "AC4",
    message: /names an env file outside a setter call: sudo cp /,
  },
  {
    what: "run 2's box tests an env file, then copies over it on the same line",
    mutate: (t) =>
      replaceOnce(
        t,
        "envfiles</code>",
        "envfiles\nsudo test -f /etc/velexis/ota-backend.env &amp;&amp; sudo cp ~/ota-backend.env /etc/velexis/ota-backend.env</code>",
      ),
    item: "AC4",
    message:
      /names an env file outside a setter call: sudo cp ~\/ota-backend\.env \/etc\/velexis\/ota-backend\.env$/,
  },
  {
    what: "a new box of run 3's step tests an env file, then copies into /etc/velexis/",
    mutate: (t) =>
      replaceOnce(
        t,
        ">provision-vm.sh, steps scripts and caddyconf</span\n              >.\n            </p>",
        '>provision-vm.sh, steps scripts and caddyconf</span\n              >.\n            </p>\n            <pre class="cmd" data-where="vm"><code>sudo test -f /etc/velexis/ota-backend.env &amp;&amp; sudo install -m 600 ~/ota-backend.env /etc/velexis/</code></pre>',
      ),
    item: "AC4",
    message:
      /names an env file outside a setter call: sudo install -m 600 ~\/ota-backend\.env \/etc\/velexis\/$/,
  },
  {
    what: "run 2's box reads an env file and, behind &, links another over it",
    mutate: (t) =>
      replaceOnce(
        t,
        "envfiles</code>",
        "envfiles\nsudo cat /etc/velexis/ota-backend.env &amp; sudo ln -sf ~/ota-backend.env /etc/velexis/ota-backend.env</code>",
      ),
    item: "AC4",
    // A box's ln is AC6's too (no box links a file, wherever it points).
    also: ["AC6"],
    message: /names an env file outside a setter call: sudo ln -sf ~\/ota-backend\.env /,
  },
  {
    what: "a setter call with another heredoc word",
    mutate: (t) =>
      replaceOnce(
        t,
        "envfiles</code>",
        "envfiles\nsudo -n bash ~/velexis-setenv.sh /etc/velexis/ota-backend.env &lt;&lt;'EOF'\nNOT_A_TEMPLATE_NAME=1\nEOF</code>",
      ),
    item: "AC4",
    message: /^the boxes call the setter 9 times, but only 8 calls/,
  },
  {
    what: "PLAIN without @",
    mutate: (t) =>
      replaceOnce(
        t,
        "const PLAIN = /^[A-Za-z0-9_.,:\\/@%+=-]*$/;",
        "const PLAIN = /^[A-Za-z0-9_.,:\\/%+=-]*$/;",
      ),
    item: "AC4",
    message: /^PLAIN is not the full guide's one line/,
  },
  {
    what: "platform-backend.env's MAIL_FROM written as the bare host",
    mutate: (t) => replaceOnce(t, '["MAIL_FROM", "MAIL_FROM_PLATFORM"],', '["MAIL_FROM", "P"],'),
    item: "AC5",
    message: /^platform-backend\.env MAIL_FROM is written as "platform\.example\.net"/,
  },
  {
    what: "validate() skips the pattern of the secret inputs",
    mutate: (t) =>
      replaceOnce(
        t,
        "else if (!input.pattern.test(value)) errors[input.id] = input.rule;",
        "else if (!input.secret && !input.pattern.test(value)) errors[input.id] = input.rule;",
      ),
    item: "AC5",
    message: /^the field STRIPE_SK_TEST takes a value that the code's pattern refuses$/,
  },
  {
    what: "an operator field under another id",
    mutate: beforeMain(
      '<label for="in-YOUR_NAME">Operator name for the audit row</label><input type="text" id="in-YOUR_NAME" autocomplete="off" />',
    ),
    item: "AC5",
    message: /a control in-YOUR_NAME$/,
  },
  {
    what: "platform-backend.env's OPS_ALERT_EMAIL from the Let's Encrypt address",
    mutate: (t) =>
      replaceFirst(t, '["OPS_ALERT_EMAIL", "ADMIN_EMAIL"],', '["OPS_ALERT_EMAIL", "ACME_EMAIL"],'),
    item: "AC5",
    message: /^platform-backend\.env OPS_ALERT_EMAIL is not the admin's address$/,
  },
  {
    what: "the deploy box moves the release with /bin/mv first",
    mutate: (t) =>
      replaceOnce(
        t,
        '|| sudo cp -a "release/$SHA"',
        '|| sudo /bin/mv "release/$SHA" "/srv/velexis/incoming/$SHA" || sudo cp -a "release/$SHA"',
      ),
    item: "AC6",
    message: /moves with mv: |^the deploy box does not copy the release with cp -a, exactly/,
  },
  {
    what: "the deploy box moves the release with rsync --remove-source-files",
    mutate: (t) =>
      replaceOnce(
        t,
        '|| sudo cp -a "release/$SHA"',
        '|| sudo rsync -a --remove-source-files "release/$SHA/" "/srv/velexis/incoming/$SHA" || sudo cp -a "release/$SHA"',
      ),
    item: "AC6",
    message:
      /moves with rsync --remove-source-files|^the deploy box does not copy the release with cp -a, exactly/,
  },
  {
    what: "velexis-deploy in a box of provisioning run 3",
    mutate: (t) =>
      replaceOnce(
        t,
        "scripts,caddyconf</code></pre>",
        'scripts,caddyconf</code></pre>\n<pre class="cmd" data-where="vm"><code>cd ~/velexis-ota &amp;&amp; sudo /usr/local/sbin/velexis-deploy "$(git rev-parse HEAD)"</code></pre>',
      ),
    item: "AC6",
    message: /^a box of step provision-3 runs what only deploy may: /,
  },
  {
    what: "run 2's CADDY_BINARY not the release's Caddy build",
    mutate: (t) => replaceOnce(t, 'caddy/bin/caddy"', 'caddy/bin/cady"'),
    item: "AC6",
    message: /^run 2 does not pass the release's own Caddy build/,
  },
  {
    what: "a hidden step",
    mutate: (t) =>
      replaceOnce(
        t,
        '<section class="step" id="step-env" data-step="env"',
        '<section class="step" id="step-env" data-step="env" hidden',
      ),
    item: "AC6",
    message: /^the step env is hidden$/,
  },
  {
    what: "DynamicUser=no after DynamicUser=yes (systemd keeps the last)",
    mutate: (t) => replaceOnce(t, "Restart=on-failure", "Restart=on-failure\nDynamicUser=no"),
    item: "AC7",
    message: /^the unit runs Mailpit as root/,
  },
  {
    what: "User = root with spaces",
    mutate: (t) => replaceOnce(t, "Restart=on-failure", "Restart=on-failure\nUser = root"),
    item: "AC7",
    message: /^the unit runs Mailpit as root/,
  },
  {
    what: "DynamicUser=yes replaced by User=mailpit and an empty User= (systemd resets it: root)",
    mutate: (t) => replaceOnce(t, "DynamicUser=yes\n", "User=mailpit\nUser=\n"),
    item: "AC7",
    message: /^the unit runs Mailpit as root/,
  },
  {
    what: "DynamicUser=yes followed by an empty DynamicUser=",
    mutate: (t) => replaceOnce(t, "DynamicUser=yes\n", "DynamicUser=yes\nDynamicUser=\n"),
    item: "AC7",
    message: /^the unit runs Mailpit as root/,
  },
  {
    what: "User=%u (the system manager's user, root)",
    mutate: (t) => replaceOnce(t, "Restart=on-failure", "Restart=on-failure\nUser=%u"),
    item: "AC7",
    message: /^the unit's User=%u is not a plain user name/,
  },
  {
    what: "User=0 (uid 0)",
    mutate: (t) => replaceOnce(t, "Restart=on-failure", "Restart=on-failure\nUser=0"),
    item: "AC7",
    message: /^the unit runs Mailpit as root/,
  },
  {
    what: "the download from releases/latest",
    mutate: (t) =>
      replaceOnce(
        t,
        "https://github.com/axllent/mailpit/releases/download/v1.29.7/mailpit-linux-amd64.tar.gz",
        "https://github.com/axllent/mailpit/releases/latest/download/mailpit-linux-amd64.tar.gz",
      ),
    item: "AC7",
    message:
      /^the Mailpit download is .*, not exactly https:\/\/github\.com\/axllent\/mailpit\/releases\/download\/v1\.29\.7\//,
  },
  {
    what: "a second, unchecked download into /usr/local/bin",
    mutate: (t) =>
      replaceOnce(
        t,
        "sudo systemctl daemon-reload",
        "curl -fsSL https://github.com/axllent/mailpit/releases/download/v1.29.7/mailpit-linux-amd64.tar.gz | sudo tar -xz -C /usr/local/bin mailpit\nsudo systemctl daemon-reload",
      ),
    item: "AC7",
    message: /^the boxes download 2 times from outside the VM|writes under \/usr\/local\/bin: /,
  },
  {
    what: "a second --smtp on every address (Mailpit takes the last)",
    mutate: (t) => replaceOnce(t, "--disable-version-check", "--disable-version-check --smtp [::]:1025"),
    item: "AC7",
    also: ["AC8"],
    message: /^the unit gives --smtp 2 times/,
  },
  {
    what: "a second --listen on every address",
    mutate: (t) => replaceOnce(t, "--disable-version-check", "--disable-version-check --listen [::]:8025"),
    item: "AC7",
    also: ["AC8"],
    message: /^the unit gives --listen 2 times/,
  },
  {
    what: "Mailpit relays the mail off the VM",
    mutate: (t) =>
      replaceOnce(
        t,
        "--disable-version-check",
        "--disable-version-check --smtp-relay-all --smtp-relay-config /etc/mailpit-relay.yml",
      ),
    item: "AC7",
    message: /^the unit gives Mailpit --smtp-relay-all, which is none of /,
  },
  {
    what: "an MP_ variable in the unit",
    mutate: (t) =>
      replaceOnce(
        t,
        "StateDirectory=mailpit",
        "StateDirectory=mailpit\nEnvironment=MP_SMTP_BIND_ADDR=[::]:1025",
      ),
    item: "AC7",
    also: ["AC8"],
    message: /^the unit sets Environment=/,
  },
  {
    what: "the read-mail box on another port than the unit's",
    mutate: (t) =>
      replaceOnce(
        t,
        "http://127.0.0.1:8025/api/v1/message/latest",
        "http://127.0.0.1:8026/api/v1/message/latest",
      ),
    item: "AC7",
    message: /^a box asks Mailpit at 127\.0\.0\.1:8026, but the unit listens on 127\.0\.0\.1:8025$/,
  },
  {
    what: "a Stripe key with _ as &#95;",
    mutate: beforeMain(`<p>${parts("sk", "&#95;", "test", "&#95;")}${"Ab12".repeat(6)}</p>`),
    item: "AC8",
    message: /a Stripe key: sk_test_… \(only the placeholder form/,
  },
  {
    what: "a private key header with &#32;",
    mutate: beforeMain(`<p>${parts("-----BEGIN", "&#32;", "OPENSSH PRIVATE", " KEY-----")}</p>`),
    item: "AC8",
    message: /a private key: /,
  },
  {
    what: "a real-looking domain under .pl",
    mutate: beforeMain(`<p>Point the records at ${parts("mytravel-shop", ".pl")}.</p>`),
    item: "AC8",
    message: /the host mytravel-shop\.pl is neither a reserved name nor a vendor's/,
  },
  {
    what: "a real-looking host in a string of #guide-ui",
    mutate: beforeLastScriptEnd(`const help = "${parts("mytravel-shop", ".pl")}";`),
    item: "AC8",
    message: /the host mytravel-shop\.pl is neither a reserved name nor a vendor's/,
  },
  {
    what: "an e-mail address with @ as &#64;",
    mutate: beforeMain(`<p>${parts("jane.doe", "&#64;", "amadeus.com")}</p>`),
    item: "AC8",
    message: /the e-mail address jane\.doe@amadeus\.com is not @example\.com$/,
  },
  {
    what: "an e-mail address with @ and . as entities",
    mutate: beforeMain(`<p>${parts("jane", "&#64;", "gmail", "&#46;", "com")}</p>`),
    item: "AC8",
    message: /the e-mail address jane@gmail\.com is not @example\.com$/,
  },
  {
    what: "a personal name",
    mutate: beforeMain(`<p>Written for ${parts("Ja", "ne Do", "e")}.</p>`),
    item: "AC8",
    message: /^two capitalised words \(J… D…\) that are no phrase of PHRASES/,
  },
  {
    what: "Node.js with a v before its major",
    mutate: () =>
      replaceOnce(
        PAGE_HTML,
        "</main>",
        `<p>Node.js v${readFileSync(join(ROOT, NVMRC), "utf8").trim()}.</p>\n</main>`,
      ),
    item: "AC8",
    message: /a Node\.js major \(the page names no Node\.js major\)$/,
  },
  {
    what: "Node.js and its major with &nbsp;",
    mutate: () =>
      replaceOnce(
        PAGE_HTML,
        "</main>",
        `<p>Node.js&nbsp;${readFileSync(join(ROOT, NVMRC), "utf8").trim()}</p>\n</main>`,
      ),
    item: "AC8",
    message: /a Node\.js major \(the page names no Node\.js major\)$/,
  },
  {
    what: "a source note with Line 12",
    mutate: (t) =>
      replaceOnce(
        t,
        '<span class="src" data-src="deploy/README.md">deploy/README.md</span>',
        '<span class="src" data-src="deploy/README.md">deploy/README.md, Line 12</span>',
      ),
    item: "AC8",
    message: /a source note with a line number: deploy\/README\.md deploy\/README\.md, Line 12$/,
  },
  {
    what: "a file:line in the text",
    mutate: beforeMain("<p>See <code>deploy/scripts/deploy.sh:42</code>.</p>"),
    item: "AC8",
    message: /a line number: deploy\/scripts\/deploy\.sh:4…$/,
  },
  {
    what: "another test card with &nbsp; between its groups",
    mutate: beforeMain(`<p>${["4000", "0566", "5566", "5556"].join("&nbsp;")}</p>`),
    item: "AC8",
    message: /a card number other than Stripe's documented test card$/,
  },
  {
    what: "another test card in four <span>s",
    mutate: beforeMain(`<p>${["4000", "0566", "5566", "5556"].map((g) => `<span>${g}</span>`).join("")}</p>`),
    item: "AC8",
    message: /a card number other than Stripe's documented test card$/,
  },
  {
    what: "a GitHub owner without a slash after it",
    mutate: beforeMain(`<p>${parts("https://", "github.com/", "someone")}</p>`),
    item: "AC8",
    message: /a GitHub owner other than Mailpit's: someone$/,
  },
  {
    what: "a GitHub owner in capitals",
    mutate: beforeMain(`<p>${parts("GITHUB.COM/", "someone/velexis-ota")}</p>`),
    item: "AC8",
    message: /a GitHub owner other than Mailpit's: someone$/,
  },
  {
    what: "a sample repository owner with an entity in each part",
    options: { owner: "zorbix-quellan" },
    mutate: beforeMain("<p>z&#111;rbix-q&#117;ellan</p>"),
    item: "AC8",
    message: /^the page names the repository's GitHub owner or a part of the name$/,
  },
  {
    what: "a part of a sample repository owner",
    options: { owner: "zorbix-quellan" },
    mutate: beforeMain("<p>Quellan</p>"),
    item: "AC8",
    message: /^the page names the repository's GitHub owner or a part of the name$/,
  },
  {
    what: "a sample author's name",
    options: { authors: [parts("Erika ", "Zorbaline")] },
    mutate: beforeMain(`<p>Thanks to ${parts("Er", "&#105;", "ka Zorbaline")}.</p>`),
    item: "AC8",
    message: /^the page names one of the repository's authors or committers/,
  },
  {
    what: "a private IPv4 address with &#46;",
    mutate: beforeMain("<p>10&#46;128&#46;0&#46;2</p>"),
    item: "AC8",
    message: /the IPv4 address 10\.128\.0\.2 is neither loopback nor TEST-NET$/,
  },
  {
    what: "HTTP:// in capitals",
    mutate: beforeMain(`<p>Open ${parts("HTTP://", "mailpit.lan:8025/")} in the browser.</p>`),
    item: "AC8",
    message: /http:\/\/ to mailpit\.lan:8025, not loopback$/,
  },
  {
    what: "a source note that shows another path than it cites",
    mutate: (t) =>
      replaceOnce(
        t,
        '<span class="src" data-src="deploy/env/alert.env.example">deploy/env/alert.env.example</span>',
        '<span class="src" data-src="deploy/env/alert.env.example">deploy/env/alerts.env.example</span>',
      ),
    item: "AC9",
    message:
      /a source note that shows deploy\/env\/alerts\.env\.example but cites deploy\/env\/alert\.env\.example$/,
  },
  {
    what: "run 1 with a misspelled script path",
    mutate: (t) =>
      replaceOnce(
        t,
        "sudo bash deploy/scripts/provision-vm.sh --steps packages,node",
        "sudo bash deploy/script/provision-vm.sh --steps packages,node",
      ),
    item: "AC9",
    message: /^the repository path deploy\/script\/provision-vm\.sh of the boxes or the text does not exist$/,
  },
  {
    what: "the clone's pin with a misspelled page path",
    mutate: (t) =>
      replaceOnce(
        t,
        "-- deploy/gcp-deployment/gcp-minimal.html)",
        "-- deploy/gcp-deployment/gcp-minimal.htm)",
      ),
    item: "AC9",
    message:
      /^the repository path deploy\/gcp-deployment\/gcp-minimal\.htm of the boxes or the text does not exist$/,
  },
  {
    what: "a missing repository path in the prose",
    mutate: beforeMain("<p>Then run deploy/scripts/check-gone.sh.</p>"),
    item: "AC9",
    message: /^the repository path deploy\/scripts\/check-gone\.sh of the boxes or the text does not exist$/,
  },
  {
    what: "the PKFare line of Before you start hidden",
    mutate: (t) => replaceOnce(t, '<p data-claim="pkfare-start">', '<p data-claim="pkfare-start" hidden>'),
    item: "AC9",
    message: /the PKFare line is hidden$/,
  },
  // ---- From the verify of round 2 (each of these passed the test before, but the IPv4-mapped address and 0.0.0.0,
  // which the IPv4 scan already refused: they pin the new scan and message).
  {
    what: "the unit box rewrites the unit after its heredoc: sed -i puts the UI on [::]:8025",
    mutate: (t) =>
      replaceOnce(
        t,
        "VELEXIS_END_OF_UNIT\nsudo systemctl daemon-reload",
        "VELEXIS_END_OF_UNIT\nsudo sed -i 's/--listen 127.0.0.1:8025/--listen [::]:8025/' /etc/systemd/system/mailpit.service\nsudo systemctl daemon-reload",
      ),
    item: "AC7",
    also: ["AC8"],
    message:
      /^a box of step mailpit names the unit or a systemd unit folder outside the unit's heredoc header .*: sudo sed -i 's\/--listen /,
  },
  {
    what: "the unit box rewrites the unit after its heredoc: sed -i turns DynamicUser=yes into no (root)",
    mutate: (t) =>
      replaceOnce(
        t,
        "VELEXIS_END_OF_UNIT\nsudo systemctl daemon-reload",
        "VELEXIS_END_OF_UNIT\nsudo sed -i 's/^DynamicUser=yes$/DynamicUser=no/' /etc/systemd/system/mailpit.service\nsudo systemctl daemon-reload",
      ),
    item: "AC7",
    message:
      /^a box of step mailpit names the unit or a systemd unit folder outside the unit's heredoc header .*DynamicUser=no/,
  },
  {
    what: "a second tee heredoc of the unit, with DynamicUser=no",
    mutate: (t) =>
      replaceOnce(
        t,
        "VELEXIS_END_OF_UNIT\nsudo systemctl daemon-reload",
        "VELEXIS_END_OF_UNIT\nsudo tee /etc/systemd/system/mailpit.service &gt;/dev/null &lt;&lt;'VELEXIS_END_OF_UNIT'\n[Service]\nExecStart=/usr/local/bin/mailpit --smtp 127.0.0.1:1025 --listen 127.0.0.1:8025\nDynamicUser=no\nVELEXIS_END_OF_UNIT\nsudo systemctl daemon-reload",
      ),
    item: "AC7",
    message: /^the boxes write \/etc\/systemd\/system\/mailpit\.service with 2 heredocs, not one$/,
  },
  {
    what: "the unit edited in its folder by its bare name",
    mutate: (t) =>
      replaceOnce(
        t,
        "VELEXIS_END_OF_UNIT\nsudo systemctl daemon-reload",
        "VELEXIS_END_OF_UNIT\ncd /etc/systemd/system &amp;&amp; sudo sed -i 's/^DynamicUser=yes$/DynamicUser=no/' mailpit.service; cd ~\nsudo systemctl daemon-reload",
      ),
    item: "AC7",
    message:
      /names the unit or a systemd unit folder outside the unit's heredoc header .*: cd \/etc\/systemd\/system /,
  },
  {
    what: "another unit file installed into the folder systemd reads",
    mutate: (t) =>
      replaceOnce(
        t,
        "VELEXIS_END_OF_UNIT\nsudo systemctl daemon-reload",
        "VELEXIS_END_OF_UNIT\nsudo install -m 0644 ~/mailpit.service /etc/systemd/system/\nsudo systemctl daemon-reload",
      ),
    item: "AC7",
    message:
      /names the unit or a systemd unit folder outside the unit's heredoc header .*: sudo install -m 0644 /,
  },
  {
    what: "a troubleshooting line rewrites the unit",
    mutate: (t) =>
      replaceOnce(
        t,
        "so use test accounts and test data only.\n            </p>",
        "so use test accounts and test data only.\n            </p>\n            <p>To open the inbox from your computer: <code>sudo sed -i 's/127.0.0.1:8025/:8025/' /etc/systemd/system/mailpit.service</code>.</p>",
      ),
    item: "AC7",
    message: /^the text at .* writes the unit or into a systemd unit folder: sudo sed -i /,
  },
  {
    what: "a troubleshooting line runs sed -i on an env file (SMTP_URL to port 2525)",
    mutate: (t) =>
      replaceOnce(
        t,
        "so use test accounts and test data only.\n            </p>",
        "so use test accounts and test data only.\n            </p>\n            <p>If no e-mail arrives, set the address again: <code>sudo sed -i 's|^SMTP_URL=.*|SMTP_URL=smtp://127.0.0.1:2525|' /etc/velexis/ota-backend.env</code>.</p>",
      ),
    item: "AC4",
    message: /^the text at .* writes an env file outside a setter call: sudo sed -i 's\|\^SMTP_URL=/,
  },
  {
    what: "a troubleshooting line appends a name the template lacks with tee -a",
    mutate: (t) =>
      replaceOnce(
        t,
        "so use test accounts and test data only.\n            </p>",
        "so use test accounts and test data only.\n            </p>\n            <p>To note where the inbox is: <code>echo 'MAILPIT_UI=http://127.0.0.1:8025' | sudo tee -a /etc/velexis/ota-backend.env</code>.</p>",
      ),
    item: "AC4",
    message: /^the text at .* writes an env file outside a setter call: echo 'MAILPIT_UI=/,
  },
  {
    what: "a You see block tells the owner to copy over an env file",
    mutate: (t) =>
      replaceOnce(
        t,
        "<code>nothing to change</code>",
        "<code>nothing to change</code> (or run <code>sudo cp ~/ota-backend.env /etc/velexis/&lt;file&gt;.env</code>)",
      ),
    item: "AC4",
    message: /^the text at .* writes an env file outside a setter call: sudo cp ~\/ota-backend\.env /,
  },
  {
    what: "a troubleshooting line calls the setter",
    mutate: (t) =>
      replaceOnce(
        t,
        "so use test accounts and test data only.\n            </p>",
        "so use test accounts and test data only.\n            </p>\n            <p>To change one value: <code>bash ~/velexis-setenv.sh /etc/velexis/ota-backend.env</code>.</p>",
      ),
    item: "AC4",
    message: /^the text at .* writes an env file outside a setter call: bash ~\/velexis-setenv\.sh /,
  },
  {
    what: "run 1 as --steps=packages,node (provision-vm.sh stops: unknown argument)",
    mutate: (t) =>
      replaceOnce(
        t,
        "provision-vm.sh --steps packages,node</code>",
        "provision-vm.sh --steps=packages,node</code>",
      ),
    item: "AC3",
    message:
      /^a box of step provision-1 gives provision-vm\.sh --steps=packages,node: it takes --steps <list>, not --steps=<list>/,
  },
  {
    what: "run 3 as --steps=scripts,caddyconf",
    mutate: (t) =>
      replaceOnce(
        t,
        "provision-vm.sh --steps scripts,caddyconf</code>",
        "provision-vm.sh --steps=scripts,caddyconf</code>",
      ),
    item: "AC3",
    message:
      /^a box of step provision-3 gives provision-vm\.sh --steps=scripts,caddyconf: it takes --steps <list>/,
  },
  {
    what: "the build box runs ./deploy/script/pack-release.sh",
    mutate: (t) =>
      replaceOnce(
        t,
        "pnpm build &amp;&amp; bash deploy/scripts/pack-release.sh</code>",
        "pnpm build &amp;&amp; bash ./deploy/script/pack-release.sh</code>",
      ),
    item: "AC9",
    message: /^the repository path deploy\/script\/pack-release\.sh of the boxes or the text does not exist$/,
  },
  {
    what: "a ./ repository path in <code> that does not exist",
    mutate: beforeMain("<p><code>./deploy/scripts/not-there.sh</code></p>"),
    item: "AC9",
    message:
      /the repository path (?:\.\/)?deploy\/scripts\/not-there\.sh (?:of the boxes or the text )?does not exist$/,
  },
  {
    what: "a public IPv6 address",
    mutate: beforeMain(
      `<p>If the VM also has the external IPv6 address ${parts("2600:1900", ":4010:52::7")}, add an AAAA record.</p>`,
    ),
    item: "AC8",
    message: /the IPv6 address 2600:1900:4010:52::7 is neither loopback \(::1\) nor the documentation range/,
  },
  {
    what: "an IPv6 bind to every address in the text",
    mutate: beforeMain("<p>Mailpit may listen on [::]:8025.</p>"),
    item: "AC8",
    message: /the IPv6 address :: \(every address of the VM, as in \[::\]:8025\): a bind to it is public$/,
  },
  {
    what: "an IPv4-mapped private address",
    mutate: beforeMain("<p>::ffff:10.128.0.2</p>"),
    item: "AC8",
    message:
      /the IPv6 address ::ffff:10\.128\.0\.2 is neither loopback|the IPv4 address 10\.128\.0\.2 is neither/,
  },
  {
    what: "an IPv4 bind to every address in the text",
    mutate: beforeMain("<p>Mailpit may listen on 0.0.0.0:8025.</p>"),
    item: "AC8",
    message: /the IPv4 address 0\.0\.0\.0 \(every address of the VM\): a bind to it is public$/,
  },
  // ---- From the verify of round 3 (each of these passed the test before, but the sed -i in run 3's box, which the
  // test caught already: it pins one message that names the whole quoted command).
  {
    what: "a second Mailpit started with systemd-run on every address (a transient unit runs as root)",
    mutate: afterEnable(
      "sudo systemd-run --unit=mailpit-public /usr/local/bin/mailpit --smtp :2525 --listen :8026",
    ),
    item: "AC7",
    message:
      /^a box of step mailpit runs systemd-run \(a transient unit, as root unless it says otherwise\): sudo systemd-run --unit=mailpit-public /,
  },
  {
    what: "a second Mailpit started as root in the background on every address",
    mutate: afterEnable("sudo /usr/local/bin/mailpit --smtp :2525 --listen :8026 &amp;"),
    item: "AC7",
    message:
      /^a box of step mailpit runs or handles Mailpit's binary outside its unit .*: sudo \/usr\/local\/bin\/mailpit --smtp :2525 --listen :8026$/,
  },
  {
    what: "a second Mailpit in a script handed to bash -c",
    mutate: afterEnable("sudo bash -c '/usr/local/bin/mailpit --listen :8026 &amp;'"),
    item: "AC7",
    message:
      /^a box of step mailpit runs or handles Mailpit's binary outside its unit .*: \/usr\/local\/bin\/mailpit --listen :8026$/,
  },
  {
    what: "a second Mailpit as another user, after nohup",
    mutate: afterEnable("sudo -u nobody nohup /usr/local/bin/mailpit --smtp :2525 &amp;"),
    item: "AC7",
    message:
      /^a box of step mailpit runs or handles Mailpit's binary outside its unit .*: sudo -u nobody nohup \/usr\/local\/bin\/mailpit --smtp :2525$/,
  },
  {
    what: "a second Mailpit piped into a shell",
    mutate: afterEnable("echo '/usr/local/bin/mailpit --listen :8026' | sudo sh"),
    item: "AC7",
    message: /^a box of step mailpit feeds a shell from a pipe or a heredoc, .*: sudo sh$/,
  },
  {
    what: "Mailpit's binary run through a variable",
    mutate: afterEnable('M=/usr/local/bin/mailpit; sudo "$M" --listen :8026 &amp;'),
    item: "AC7",
    message:
      /^a box of step mailpit runs or handles Mailpit's binary outside its unit .*: M=\/usr\/local\/bin\/mailpit$/,
  },
  {
    what: "a second, unchecked download in a script handed to bash -c",
    mutate: afterEnable(
      "sudo bash -c 'curl -fsSLo /tmp/mp https://github.com/axllent/mailpit/releases/download/v1.29.7/mailpit-linux-amd64.tar.gz'",
    ),
    item: "AC7",
    message: /^the boxes download 2 times from outside the VM, not only Mailpit's checked release$/,
  },
  {
    what: "the text runs a second Mailpit on every address",
    mutate: afterMailpitWhy(
      "<p>To open the inbox from your computer: <code>sudo /usr/local/bin/mailpit --listen :8026 &amp;</code>.</p>",
    ),
    item: "AC7",
    message:
      /^the text at .* runs or handles Mailpit's binary outside its unit .*: sudo \/usr\/local\/bin\/mailpit --listen :8026$/,
  },
  {
    what: "the text changes the unit with systemctl edit",
    mutate: afterMailpitWhy(
      "<p>To open the inbox from your computer: <code>sudo systemctl edit mailpit</code>.</p>",
    ),
    item: "AC7",
    message: /^the text at .* changes Mailpit's settings outside its unit: sudo systemctl edit mailpit$/,
  },
  {
    what: "the text edits the unit with sudoedit",
    mutate: afterMailpitWhy(
      "<p>To open the inbox from your computer: <code>sudoedit /etc/systemd/system/mailpit.service</code>.</p>",
    ),
    item: "AC7",
    message:
      /^the text at .* writes the unit or into a systemd unit folder: sudoedit \/etc\/systemd\/system\/mailpit\.service$/,
  },
  {
    what: "the deploy box hard-links the release with cp -al first, so the copy line skips",
    mutate: beforeTheCopy('sudo cp -al "release/$SHA" "/srv/velexis/incoming/$SHA"'),
    item: "AC6",
    message:
      /^a box of step deploy names \/srv outside a read and the copy line's cp -a .*: sudo cp -al "release\/\$SHA" "\/srv\/velexis\/incoming\/\$SHA"$/,
  },
  {
    what: "the deploy box hard-links the release with cp -a --link first",
    mutate: beforeTheCopy('sudo cp -a --link "release/$SHA" "/srv/velexis/incoming/$SHA"'),
    item: "AC6",
    message:
      /^a box of step deploy names \/srv outside a read and the copy line's cp -a .*: sudo cp -a --link "release\/\$SHA" /,
  },
  {
    what: "the deploy box links the release into /srv/velexis/incoming first",
    mutate: beforeTheCopy('sudo ln -s "$PWD/release/$SHA" "/srv/velexis/incoming/$SHA"'),
    item: "AC6",
    message: /^a box of step deploy names \/srv outside a read and the copy line's cp -a .*: sudo ln -s /,
  },
  {
    what: "the text tells the owner to hard-link the release",
    mutate: afterRefused(
      'or link it in: <code>sudo cp -al "release/$SHA" "/srv/velexis/incoming/$SHA"</code>',
    ),
    item: "AC6",
    message: /^the text at .* writes under \/srv: sudo cp -al /,
  },
  {
    what: "the text tells the owner to edit an env file with sudoedit",
    mutate: afterRefused("or edit the file by hand: <code>sudoedit /etc/velexis/ota-backend.env</code>"),
    item: "AC4",
    message:
      /^the text at .* writes an env file outside a setter call: sudoedit \/etc\/velexis\/ota-backend\.env$/,
  },
  {
    what: "the text tells the owner to edit an env file with su -c and nano",
    mutate: afterRefused("or edit the file by hand: <code>su -c 'nano /etc/velexis/ota-backend.env'</code>"),
    item: "AC4",
    message:
      /^the text at .* writes an env file outside a setter call: su -c 'nano \/etc\/velexis\/ota-backend\.env'$/,
  },
  {
    what: "run 3's box runs sed -i on an env file, with | in its quotes",
    mutate: (t) =>
      replaceOnce(
        t,
        "--steps scripts,caddyconf</code>",
        "--steps scripts,caddyconf\nsudo sed -i 's|^SMTP_URL=.*|SMTP_URL=smtp://127.0.0.1:2525|' /etc/velexis/ota-backend.env</code>",
      ),
    item: "AC4",
    message:
      /^a box of step provision-3 names an env file outside a setter call: sudo sed -i 's\|\^SMTP_URL=\.\*\|SMTP_URL=smtp:\/\/127\.0\.0\.1:2525\|' \/etc\/velexis\/ota-backend\.env$/,
  },
  // ---- From the verify of round 4 (V4c, V4c2, V4a, V4a2, V4b2 and V4b3 passed the test before; so did the four
  // after them, each a form that only one of the new rules catches).
  {
    what: "guide-ui keeps every input, the secrets included, in the URL fragment (location.hash)",
    mutate: inCompute("location.hash = encodeURIComponent(JSON.stringify(values));"),
    item: "AC2",
    message: /^an assignment to location: location\.hash = \(the page stores nothing\)$/,
  },
  {
    what: "guide-ui keeps every input in the URL with location.replace",
    mutate: inCompute('location.replace("#" + encodeURIComponent(JSON.stringify(values)));'),
    item: "AC2",
    message: /^an assignment to location: location\.replace\( \(the page stores nothing\)$/,
  },
  {
    what: "a second Mailpit on every address, started by python3 -c (a runner that is not a shell)",
    mutate: afterEnable(
      `sudo python3 -Ic 'from subprocess import Popen; Popen(["/usr/local/bin/mailpit", "--smtp", ":2525", "--listen", ":8026"], start_new_session=True)'`,
    ),
    item: "AC7",
    message:
      /^a box of step mailpit names Mailpit inside a word that no check reads as a command .*: sudo python3 -Ic 'from subprocess import Popen; /,
  },
  {
    what: "a second Mailpit on every address in a tmux window",
    mutate: afterEnable("tmux new-window -d '/usr/local/bin/mailpit --smtp :2525 --listen :8026'"),
    item: "AC7",
    message:
      /^a box of step mailpit gives Mailpit's flag --smtp, --listen outside its unit .*: tmux new-window -d '\/usr\/local\/bin\/mailpit --smtp :2525 --listen :8026'$/,
  },
  {
    what: "a second Mailpit in a tmux window by its bare name and short flags",
    mutate: afterEnable("tmux new-window -d 'mailpit -s :2525 -l :8026'"),
    item: "AC7",
    message:
      /^a box of step mailpit names Mailpit inside a word that no check reads as a command .*: tmux new-window -d 'mailpit -s :2525 -l :8026'$/,
  },
  {
    what: "a second Mailpit by python3 -c, its name built from two strings",
    mutate: afterEnable(
      `sudo python3 -Ic 'from os import execv; execv("/usr/local/bin/" + "mail" + "pit", ["m", "--listen", ":8026"])'`,
    ),
    item: "AC7",
    message:
      /^a box of step mailpit gives Mailpit's flag --listen outside its unit .*: sudo python3 -Ic 'from os /,
  },
  {
    what: "the deploy box hard-links the release first into ../../srv/velexis/incoming (a relative path)",
    mutate: beforeTheCopy('sudo cp -al "release/$SHA" "../../srv/velexis/incoming/$SHA"'),
    item: "AC6",
    message:
      /^a box of step deploy names \/srv outside a read and the copy line's cp -a .*: sudo cp -al "release\/\$SHA" "\.\.\/\.\.\/srv\/velexis\/incoming\/\$SHA"$/,
  },
  {
    what: "a new first line of the deploy box hard-links the release from / into srv/velexis/incoming",
    mutate: (t) =>
      replaceOnce(
        t,
        '<pre class="cmd" data-where="vm"><code>cd ~/velexis-ota &amp;&amp; SHA=$(git rev-parse HEAD)\nsudo test -d',
        '<pre class="cmd" data-where="vm"><code>S=$(git -C ~/velexis-ota rev-parse HEAD); ( cd / &amp;&amp; sudo cp -al "$HOME/velexis-ota/release/$S" "srv/velexis/incoming/$S" )\ncd ~/velexis-ota &amp;&amp; SHA=$(git rev-parse HEAD)\nsudo test -d',
      ),
    item: "AC6",
    message:
      /^a box of step deploy names \/srv outside a read and the copy line's cp -a .*: sudo cp -al "\$HOME\/velexis-ota\/release\/\$S" "srv\/velexis\/incoming\/\$S"$/,
  },
  {
    what: "the deploy box hard-links the release first through a variable path",
    mutate: beforeTheCopy(
      'D=srv; ( cd / &amp;&amp; sudo cp -al "$OLDPWD/release/$SHA" "$D/velexis/incoming/$SHA" )',
    ),
    item: "AC6",
    message:
      /^a box of step deploy links files \(.*\): sudo cp -al "\$OLDPWD\/release\/\$SHA" "\$D\/velexis\/incoming\/\$SHA"$/,
  },
  {
    what: "the deploy box hard-links the release first with rsync --link-dest through a variable path",
    mutate: beforeTheCopy(
      'D=srv; ( cd / &amp;&amp; sudo rsync -a --link-dest="$OLDPWD/release/$SHA" "$OLDPWD/release/$SHA/" "$D/velexis/incoming/$SHA/" )',
    ),
    item: "AC6",
    message: /^a box of step deploy links files \(.*\): sudo rsync -a --link-dest=/,
  },
];

/** The problems of a copy, line numbers left out (a mutation moves the lines after it). */
const unlined = (list) =>
  list.map(({ item, message }) => ({ item, message: message.replace(/\bline \d+: /, "") }));
/** The problems of `afterwards` that `before` does not have (each counted once per occurrence). */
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
  const base = () => (baseline ??= pageProblems(scratchCopy()));

  it("gives the page's own problems on a plain copy (AC1's git part runs in the repository only) [X-078 AC1]", () => {
    assert.deepEqual(
      base().map(format),
      problemsOfPage()
        .filter((p) => !(p.item === "AC1" && p.message.startsWith("git ls-files")))
        .map(format),
    );
  });

  it("has a mutation for every item AC1 to AC9 [X-078 AC1]", () => {
    assert.deepEqual(
      ITEMS.filter((item) => !MUTATIONS.some((m) => m.item === item)),
      [],
      "the items without a mutation",
    );
  });

  for (const mutation of MUTATIONS) {
    it(`${mutation.what}: ${mutation.item} names it [X-078 ${mutation.item}]`, () => {
      const files = mutation.files
        ? mutation.files()
        : mutation.mutate
          ? { [PAGE]: mutation.mutate(PAGE_HTML) }
          : {};
      const problems = pageProblems(scratchCopy(files, mutation.remove ?? []), mutation.options ?? {});
      const extra = added(base(), problems);
      const items = [mutation.item, ...(mutation.also ?? [])];
      assert.ok(extra.length > 0, "the mutation gives a problem");
      for (const p of extra) assert.ok(items.includes(p.item), `a problem of another item: ${format(p)}`);
      for (const item of mutation.also ?? [])
        assert.ok(
          extra.some((p) => p.item === item),
          `${item} does not name it too:\n${extra.map(format).join("\n")}`,
        );
      assert.ok(
        extra.some((p) => p.item === mutation.item && mutation.message.test(p.message)),
        extra.map(format).join("\n"),
      );
    });
  }

  it("takes a read with a quoted | or ; in a box as one command, so it gives no problem [X-078 AC4]", () => {
    const html = replaceOnce(
      PAGE_HTML,
      "--steps scripts,caddyconf</code>",
      "--steps scripts,caddyconf\nsudo grep -E 'SMTP_URL|MAIL_FROM' /etc/velexis/ota-backend.env; echo 'a;b'</code>",
    );
    assert.deepEqual(added(base(), pageProblems(scratchCopy({ [PAGE]: html }))).map(format), []);
  });
});
