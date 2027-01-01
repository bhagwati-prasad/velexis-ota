// wallet.ts: the wallet of the PKFare fake (X-076; plan §4.6, §4.10 and §4.15, plan key BM7-02, its wallet part;
// ADR-0015's exception of 2026-12-30). A balance in a currency that a test sets, WalletBalance's answer, the debit of
// an accepted Ticketing and the refusal of a short balance, with their counts. src/fake.ts routes WalletBalance's
// recorded path here once a request has passed its route, method, body and signature checks (X-058), and
// src/orders.ts asks it before Ticketing's pay write (`pay`); this file holds no HTTP.
//
// The answers (the owner's word of 2026-12-30: "Implement the wallet apis and assume them to be correct for now. I'd
// recheck them after I move on to product."). PKFare's sandbox answered WalletBalance with B207 only and never met
// B022 (PKF-059, PKF-058), so WalletBalance with a balance and Ticketing's B022 come from the documented files of
// src/documented/ (src/documented.ts), written from PKFare's pages and marked as documentation, until a recording of
// the same manifest entry replaces each (`answerFor`). With no wallet set, WalletBalance answers the recorded B207
// (`wallet-balance/wallet-not-activated.json`) and Ticketing pays without a balance, as the sandbox did (PKF-127).
//
//   - The balance. `available` is a decimal text of at most WALLET_DECIMALS decimals, kept as a whole number of minor
//     units, never a float sum; the currency is three capital letters. WalletBalance answers it in
//     `data.mainWallet[0]`: `currency`, and `availableBalance`, `withdrawableBalance` and `cashBalance` equal to it,
//     with `creditBalance`, `temporaryCreditBalance` and `depositBalance` 0 (r2's assumptions G4 and G5).
//   - The debit. Ticketing's answer's `payAmount` (r2 G16; `orderAmount` plus `transactionExpense`, PKF-057), read
//     exactly from the number's shortest text, in the wallet's currency, which must be the order's (its booking
//     answer's; Ticketing's answer names none, PKF-057). A balance equal to it pays (G23); a shorter one refuses it
//     with B022, nothing debited or written (G22). A `payAmount` that cannot be read exactly, or an order in another
//     currency, is a gap: the fake's `no-fixture` error, nothing debited or written (PKF-017, Q17).
//   - The counts: WalletBalance's requests that passed the checks (`reads`, one read per completion, A21), the debits
//     and the refusals of a short balance.
//
// Proposed (lead), made after the owner's word of 2026-12-30 and named in the wave's report, where the owner may change
// it: the names of this file's exports, the two decimals, the balances filled and debited, the debit of `payAmount`,
// that an equal balance pays, that another currency is a gap, and that a scripted refusal by code debits nothing.
import { answerFor, type DocumentedSet, type StandingAnswer } from "./documented";
import type { FakeScript } from "./fake";
import type { FixtureSet } from "./fixture-set";
import type { PkfareOperation } from "./record";

/** The decimals of a balance and of a debit: the minor units of USD, the currency of every recorded amount (PKF-056). */
export const WALLET_DECIMALS = 2;

/** The operations the wallet answers (X-076), beside SERVED_OPERATIONS (X-058) and ORDER_OPERATIONS (X-064). */
export const WALLET_OPERATIONS = Object.freeze([
  "WalletBalance",
] as const satisfies readonly PkfareOperation[]);
export type WalletOperation = (typeof WALLET_OPERATIONS)[number];

export function isWalletOperation(name: string): name is WalletOperation {
  return (WALLET_OPERATIONS as readonly string[]).includes(name);
}

/** The missing entries of `fixtures/manifest.json` whose answers the wallet gives (src/documented/manifest.json). */
export const WALLET_ENTRIES = Object.freeze({
  balance: "WalletBalance",
  shortBalance: "refusal B022",
} as const);

/** The wallet a test sets: `{ currency: "USD", available: "120.50" }`. */
export interface FakeWallet {
  /** Three capital letters. */
  readonly currency: string;
  /** A decimal text of at most WALLET_DECIMALS decimals, 0 or more, with no sign or exponent (`"120.5"`, `"120.50"`). */
  readonly available: string;
}

/** What the wallet counted since the fake started or `resetWallet()`. */
export interface FakeWalletCounts {
  /** WalletBalance's requests that passed the fake's checks (route, method, body, signature), scripted ones included. */
  readonly reads: number;
  /** Ticketing's pay writes that debited the balance. */
  readonly debits: number;
  /** Ticketing's requests that a short balance refused (B022). */
  readonly refusals: number;
}

/** What Ticketing's pay write gets from the wallet (src/orders.ts's `pay`). */
export type WalletCharge =
  /** No wallet is set: the write is applied without a balance (PKF-127). */
  | { readonly kind: "no-wallet" }
  /** The balance covered `debit` (minor units) and fell by it: the write is applied. */
  | { readonly kind: "paid"; readonly debit: number }
  /** The balance is below `debit`: refused with B022, nothing written. */
  | { readonly kind: "short"; readonly debit: number }
  /** The debit cannot be decided (see the header): the fake's `no-fixture` error, nothing written. */
  | { readonly kind: "gap"; readonly message: string };

/** How WalletBalance's request without a script (or a slow one) ends, for src/fake.ts to send. */
export type WalletPlan =
  | {
      readonly kind: "respond";
      readonly status: number;
      readonly body: unknown;
      readonly delayMs: number;
      readonly outcome: "fixture" | "documented";
      readonly scenario: string | undefined;
      readonly errorCode: string | undefined;
    }
  | {
      readonly kind: "fake-error";
      readonly error: "noFixture";
      readonly message: string;
      readonly delayMs: number;
    };

export interface WalletSide {
  /** A WalletBalance request that passed the fake's checks: counts the read and takes its script, if any. */
  read(): FakeScript | undefined;
  /** WalletBalance's answer of the wallet's state, held `delayMs`. */
  answer(delayMs: number): WalletPlan;
  /** Ticketing's debit of `answer`, the body the fake would send, for an order in `currency`. */
  charge(currency: string | undefined, answer: unknown): WalletCharge;
  /** The answer of a short balance: the recorded refusal B022 once recorded, else the documented one. */
  refusal(): StandingAnswer | undefined;
  /** WalletBalance's script (checked by src/fake.ts), for the next `times` requests or until reset. */
  setScript(script: FakeScript, times: number | undefined): void;
  setWallet(wallet: FakeWallet): void;
  clearWallet(): void;
  wallet(): FakeWallet | undefined;
  walletCounts(): FakeWalletCounts;
  resetWallet(): void;
}

/** PKFare's code for a wallet that is not activated (PKF-059). */
const NOT_ACTIVATED = "B207";
const CURRENCY = /^[A-Z]{3}$/;
/** A decimal text of at most WALLET_DECIMALS decimals: digits, then a point and 1 to WALLET_DECIMALS digits. */
const DECIMAL_TEXT = new RegExp(`^(\\d+)(?:\\.(\\d{1,${WALLET_DECIMALS}}))?$`);
const UNIT = 10 ** WALLET_DECIMALS;
/** The balances WalletBalance answers equal to the wallet's, and those it answers 0 (r2 G4, G5). */
const FILLED_BALANCES = ["availableBalance", "withdrawableBalance", "cashBalance"] as const;
const ZERO_BALANCES = ["creditBalance", "temporaryCreditBalance", "depositBalance"] as const;

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The whole number of minor units that the decimal text `text` writes, or `undefined`. */
function minorUnitsOf(text: string | undefined): number | undefined {
  const parts = text === undefined ? null : DECIMAL_TEXT.exec(text);
  if (parts === null) {
    return undefined;
  }
  const [, whole = "", fraction = ""] = parts;
  const units = Number(whole) * UNIT + Number(fraction.padEnd(WALLET_DECIMALS, "0"));
  return Number.isSafeInteger(units) ? units : undefined;
}

/** `units` minor units as a decimal text with exactly WALLET_DECIMALS decimals (`"120.50"`). */
function textOf(units: number): string {
  return `${Math.floor(units / UNIT)}.${String(units % UNIT).padStart(WALLET_DECIMALS, "0")}`;
}

/** The amount `member` of a Ticketing answer's `data`, as the number's shortest text (`String(n)`), or `undefined`. */
function amountIn(answer: unknown, member: string): string | undefined {
  const data = isRecord(answer) ? answer["data"] : undefined;
  const value = isRecord(data) ? data[member] : undefined;
  return typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
}

interface Balance {
  readonly currency: string;
  /** In minor units of WALLET_DECIMALS. */
  available: number;
}

function checkedWallet(wallet: FakeWallet): Balance {
  const currency: unknown = isRecord(wallet) ? wallet["currency"] : undefined;
  const available: unknown = isRecord(wallet) ? wallet["available"] : undefined;
  if (typeof currency !== "string" || !CURRENCY.test(currency)) {
    throw new TypeError("a wallet's currency is three capital letters (USD)");
  }
  const units = typeof available === "string" ? minorUnitsOf(available) : undefined;
  if (units === undefined) {
    throw new TypeError(
      `a wallet's available balance is a decimal text of at most ${WALLET_DECIMALS} decimals, 0 or more ("120.50"), ` +
        "with no sign or exponent",
    );
  }
  return { currency, available: units };
}

/** `body` with its first `data.mainWallet` item filled with the wallet (only members it holds; none is added). */
function filled(body: unknown, wallet: Balance): unknown {
  const copy = structuredClone(body);
  const data = isRecord(copy) ? copy["data"] : undefined;
  const main: unknown =
    isRecord(data) && Array.isArray(data["mainWallet"]) ? data["mainWallet"][0] : undefined;
  if (isRecord(main)) {
    const amount = Number(textOf(wallet.available));
    const set = (member: string, value: unknown): void => {
      if (member in main) {
        main[member] = value;
      }
    };
    set("currency", wallet.currency);
    FILLED_BALANCES.forEach((member) => set(member, amount));
    ZERO_BALANCES.forEach((member) => set(member, 0));
  }
  return copy;
}

/** The wallet of one fake: its balance, WalletBalance's script and the counts. */
export function createWalletSide(options: {
  readonly fixtures: FixtureSet;
  readonly documented: DocumentedSet;
  readonly wallet?: FakeWallet | undefined;
}): WalletSide {
  const { fixtures, documented } = options;
  let balance: Balance | undefined = options.wallet === undefined ? undefined : checkedWallet(options.wallet);
  let active: { readonly script: FakeScript; remaining: number | undefined } | undefined;
  const counts = { reads: 0, debits: 0, refusals: 0 };

  const noFixture = (message: string, delayMs: number): WalletPlan => ({
    kind: "fake-error",
    error: "noFixture",
    message,
    delayMs,
  });

  const balanceAnswer = (delayMs: number): WalletPlan => {
    if (balance === undefined) {
      const refusal = fixtures
        .fixturesOf("WalletBalance")
        .find((fixture) => fixture.errorCode === NOT_ACTIVATED && fixture.status === 200);
      return refusal === undefined
        ? noFixture(
            "WalletBalance without a wallet has no fixture to answer with: the set holds no recorded B207 (PKF-059); " +
              "a test sets one with setWallet",
            delayMs,
          )
        : {
            kind: "respond",
            status: refusal.status,
            body: refusal.body,
            delayMs,
            outcome: "fixture",
            scenario: refusal.scenario,
            errorCode: refusal.errorCode,
          };
    }
    const standing = answerFor(WALLET_ENTRIES.balance, fixtures, documented);
    if (standing === undefined) {
      return noFixture(
        "WalletBalance with a wallet has no fixture to answer with: the set records no WalletBalance success and no " +
          "documented file stands for it (src/documented/)",
        delayMs,
      );
    }
    return {
      kind: "respond",
      status: standing.status,
      body: filled(standing.body, balance),
      delayMs,
      outcome: standing.source === "recorded" ? "fixture" : "documented",
      scenario: standing.scenario,
      errorCode: standing.errorCode,
    };
  };

  const charge = (currency: string | undefined, answer: unknown): WalletCharge => {
    const wallet = balance;
    if (wallet === undefined) {
      return { kind: "no-wallet" };
    }
    const debit = minorUnitsOf(amountIn(answer, "payAmount"));
    if (debit === undefined) {
      return {
        kind: "gap",
        message:
          `Ticketing's debit has no fixture to answer with: the answer holds no payAmount of at most ${WALLET_DECIMALS} ` +
          "decimals, 0 or more (PKF-057); the fake invents no PKFare answer",
      };
    }
    if (currency !== wallet.currency) {
      const order =
        currency === undefined
          ? "the order's booking answer names no currency"
          : `the order is in ${currency}`;
      return {
        kind: "gap",
        message:
          `Ticketing's debit has no fixture to answer with: ${order} and the wallet in ${wallet.currency}, and no ` +
          "PKFare page states what Ticketing answers then (PKF-017, Q17); the fake invents no PKFare answer",
      };
    }
    if (wallet.available < debit) {
      counts.refusals += 1;
      return { kind: "short", debit };
    }
    wallet.available -= debit;
    counts.debits += 1;
    return { kind: "paid", debit };
  };

  return Object.freeze({
    read: () => {
      counts.reads += 1;
      const current = active;
      if (current === undefined) {
        return undefined;
      }
      if (current.remaining !== undefined) {
        current.remaining -= 1;
        if (current.remaining <= 0) {
          active = undefined;
        }
      }
      return current.script;
    },
    answer: balanceAnswer,
    charge,
    refusal: () => answerFor(WALLET_ENTRIES.shortBalance, fixtures, documented),
    setScript: (script: FakeScript, times: number | undefined) => {
      active = { script, remaining: times };
    },
    setWallet: (wallet: FakeWallet) => {
      balance = checkedWallet(wallet);
    },
    clearWallet: () => {
      balance = undefined;
    },
    wallet: () =>
      balance === undefined
        ? undefined
        : Object.freeze({ currency: balance.currency, available: textOf(balance.available) }),
    walletCounts: () => Object.freeze({ ...counts }),
    resetWallet: () => {
      balance = undefined;
      active = undefined;
      counts.reads = 0;
      counts.debits = 0;
      counts.refusals = 0;
    },
  });
}
