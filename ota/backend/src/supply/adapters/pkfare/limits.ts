// The limits of the PKFare client (OBE-159 step 3; multi-supplier plan §4.6 and §4.15, plan key BM6-01): the PKFare
// operations the client may send, each with its time-out and whether it reads or writes. Everything here is a constant;
// tests pass their own `PkfareLimits` (shorter time-outs) through the `PKFARE_LIMITS` injection token, as the Amadeus
// client's tests pass theirs.
//
// The operations are those whose version rows of ota/docs/suppliers/pkfare-facts.md name OBE-159 (section 12: PKF-113
// to PKF-119, PKF-121 and PKF-122). The table holds no path: which version set Velexis calls is ADR-0030 question 21
// ((46a), PKF-124), which this task leaves open, so the caller of an operation (OBE-160 onward) names its path, and the
// client accepts only a path under `/json/` of plain segments (pkfare.client.ts). 2026-12-16: the owner answered (46a)
// with the go for wave 87: Velexis builds on the recorded set (tools/pkfare-stub/fixtures/manifest.json, "versionSet"),
// so OBE-160's search call names Shopping's `/json/shoppingV10` (search-request.ts); the table still holds no path.
//
// The time-outs are Velexis's choice, not a PKFare number. 2026-12-17 (OBE-161, N2): the lead's sandbox run of
// 2026-12-15 timed every operation that answered a success (pkfare-facts.md §14.1; AncillaryPricing answered none, B069),
// and each slowest success came within its time-out below; the search deadline is the adapter's own
// `PKFARE_SEARCH_DEADLINE_MS` (search-call.ts), the engine's default until OBE-167 fixed the number (2026-12-23:
// 8200 ms from its timed runs, ota/docs/performance.md §15, provisional until PKFare confirms it; 8041 ms itself was
// not adopted). No time-out changed. They follow the Amadeus client's classes (limits.ts of the Amadeus
// adapter): a search 30 s, a price or a read 20 s or 15 s, a write that creates or pays an order 60 s, a cancellation
// 30 s.
//
//   Operation          Kind   Time-out   Fact
//   Shopping           read   30 s       PKF-113
//   PrecisePricing     read   20 s       PKF-114
//   Penalty            read   20 s       PKF-115
//   AncillaryPricing   read   20 s       PKF-116
//   PreciseBooking     write  60 s       PKF-117
//   OrderPricing       write  30 s       PKF-118 (whether a repeat restarts PKFare's clock is PKF-053, assumed)
//   Ticketing          write  60 s       PKF-122
//   OrderDetail        read   15 s       PKF-119
//   CancelOrder        write  30 s       PKF-121
//   WalletBalance      read   15 s       PKF-059 (2027-01-01, OBE-170: the balance Check payable reads, once per
//                                        completion, A21; PKF-061 assumed)
//
// The client sends every request once: it repeats neither a write, which may have happened at PKFare, nor a read (PKFare
// answers calls made at the same time with errors, PKF-029, and counts searches against its look-to-book limit, B046,
// PKF-014). A caller that wants another attempt makes it. Proposed (lead), made after the owner's go for wave 80 and named
// in the wave's report, where the owner may change it: the operation names, the kinds (OrderPricing a write), every
// time-out above, the path left to the caller, and no automatic repeat of any call.
// 2026-12-03: accepted with the owner's go for wave 81.

/** The PKFare operations the client sends, by the names of PKFare's pages (`supplier_requests.supplier_operation`). */
export type PkfareOperationName =
  | "Shopping"
  | "PrecisePricing"
  | "Penalty"
  | "AncillaryPricing"
  | "PreciseBooking"
  | "OrderPricing"
  | "Ticketing"
  | "OrderDetail"
  | "CancelOrder"
  | "WalletBalance";

/** `read`: has no effect at PKFare; `write`: creates, prices, pays or cancels an order. Neither is ever repeated. */
export type PkfareCallKind = "read" | "write";

export interface PkfareOperationSpec {
  readonly name: PkfareOperationName;
  readonly kind: PkfareCallKind;
}

/** Every operation and its kind. */
export const PKFARE_OPERATIONS: Readonly<Record<PkfareOperationName, PkfareOperationSpec>> = Object.freeze({
  Shopping: Object.freeze({ name: "Shopping", kind: "read" }),
  PrecisePricing: Object.freeze({ name: "PrecisePricing", kind: "read" }),
  Penalty: Object.freeze({ name: "Penalty", kind: "read" }),
  AncillaryPricing: Object.freeze({ name: "AncillaryPricing", kind: "read" }),
  PreciseBooking: Object.freeze({ name: "PreciseBooking", kind: "write" }),
  OrderPricing: Object.freeze({ name: "OrderPricing", kind: "write" }),
  Ticketing: Object.freeze({ name: "Ticketing", kind: "write" }),
  OrderDetail: Object.freeze({ name: "OrderDetail", kind: "read" }),
  CancelOrder: Object.freeze({ name: "CancelOrder", kind: "write" }),
  WalletBalance: Object.freeze({ name: "WalletBalance", kind: "read" }),
});

/** What the client is configured with: the time-out of each operation, in milliseconds. */
export interface PkfareLimits {
  readonly timeoutMs: Readonly<Record<PkfareOperationName, number>>;
}

/** The time-outs of the table above. */
export const DEFAULT_PKFARE_LIMITS: PkfareLimits = Object.freeze({
  timeoutMs: Object.freeze({
    Shopping: 30_000,
    PrecisePricing: 20_000,
    Penalty: 20_000,
    AncillaryPricing: 20_000,
    PreciseBooking: 60_000,
    OrderPricing: 30_000,
    Ticketing: 60_000,
    OrderDetail: 15_000,
    CancelOrder: 30_000,
    WalletBalance: 15_000,
  }),
});

/** Injection token of the `PkfareLimits` (optional: `DEFAULT_PKFARE_LIMITS` when nothing provides it). */
export const PKFARE_LIMITS = "PKFARE_LIMITS";

/** Whether `name` is an operation of the table (a name from outside, such as a test's). */
export function isPkfareOperation(name: string): name is PkfareOperationName {
  return Object.hasOwn(PKFARE_OPERATIONS, name);
}
