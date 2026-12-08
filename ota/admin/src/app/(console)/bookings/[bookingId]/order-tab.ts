// The words of the booking page's Amadeus order tab (OAD-007, OAD-024, OAD-025; routes.md §3.2): the tab, its raw view
// of the verbatim order and the one pointer to it from another tab. This tab is an Amadeus tool: the page renders it,
// its link and these words only for an OTA with its own Amadeus connection (`hasAmadeusTools` of
// lib/supplier-tools.ts), so they keep the supplier's name, as the other tool screens do (PNR lookup, Queues, Shopping
// and Supplier log). Every other text of the booking page names no supplier (OAD-025, step 1): it is in sections.tsx,
// and `test/neutral-wording.test.ts` keeps it so. This file is on that test's short list of tool files.
//
// Plain data without imports; sections.tsx (the tab's components) and page.tsx (the order's one read) use it.

/** The tab of the order: its id (`?tab=`) and its label. */
export const ORDER_TAB = Object.freeze({ id: "amadeus-order", label: "Amadeus order" } as const);

/** The words of the order tab and of the pointers to it. */
export const ORDER_STRINGS = Object.freeze({
  title: "Amadeus order",
  intro:
    "Read from Amadeus when this tab opens (Flight Order Management GET): the verbatim order with net prices and the travellers' full documents. Each read is recorded in the staff actions and refreshes the stored order.",
  data: "Flight order",
  included: "Included (bag options)",
  dictionaries: "Dictionaries",
  failed: "The Amadeus order could not be read",
  again: "Read again",
  /** The overview's console action `canRetrieve`, listed only where the tab is. */
  open: "Open the Amadeus order",
  /** The travellers tab's note on masked numbers, pointing to the tab. */
  documentsMasked:
    "Identity document, card and identification numbers show their last 4 characters only; the Amadeus order has them in full.",
  cannotOpen: "The Amadeus order cannot be opened for this booking.",
  cannotOpenBecause: (reason: string) => `The Amadeus order cannot be opened: ${reason}.`,
  /** The supplier's issue of a failed read (`error.supplier`): its code and title follow. */
  supplier: "Amadeus",
  call: "Amadeus call",
  requestId: "Amadeus request id",
});

/** Why the order cannot be opened (`consoleActions.reasons.canRetrieve`). */
export const ORDER_UNAVAILABLE: Readonly<Record<string, string>> = Object.freeze({
  no_permission: "Your role cannot open the Amadeus order.",
  pending: "The order is not known yet: the reconciliation decides first.",
  failed: "The booking failed, so there is no Amadeus order.",
  no_amadeus_order: "The booking has no Amadeus order.",
});
