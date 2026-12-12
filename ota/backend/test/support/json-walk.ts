// Test support: a walk over a JSON answer and the customer-scope check built on it (OBE-026;
// ota/docs/flows/search-and-price.md §6, ota/docs/architecture.md §9, OADR-0005). Customer scope (the storefront
// edge, publishable keys, and secret keys without `X-Velexis-Scope: console`) sees selling amounts only: the OTA
// document marks net amounts, markups and the supplier's own details "Console scope only", and the verbatim Amadeus
// data that carries net amounts is rewritten to selling amounts before it leaves the API (offers.mapper.ts and
// priced-offers.mapper.ts).
//
//   const leaks = customerScopeLeaks(res.body, { netAmounts: ["92.15", "98.47"] });
//   expect(leaks).toEqual([]);   // each leak names its JSON pointer (RFC 6901) and what it is
//
// What counts as a leak:
//
//   net_field             a key `net*` (netPrice, netTotal, netBase, net, …), at any depth
//   console_only_field    a key the document keeps to console scope: `markup*` (OfferMarkup, markupRuleId),
//                         `margin*` (Amadeus `price.margins`, booking margins), `diagnostics`
//                         (FlightSearchDiagnostics), `supplier*` (the error envelope's SupplierIssue,
//                         supplierRequestId), `supplyLabel` (who supplies an offer's or a booking's
//                         source, OBE-148; `supplyId` itself is answered in every scope), and `amadeus`
//                         inside `dictionaries` (the verbatim Amadeus dictionaries)
//   net_amount            a string value equal to one of `netAmounts`: the supplier's own amounts (the net totals
//                         the tenant stored for its offers), which a rewritten Amadeus block never carries
//   amadeus_price         an object with a selling `price.total.amount` whose `amadeus.price.grandTotal` differs from
//                         it: the embedded Amadeus offer was not rewritten to the selling price
//
// The checks are deliberately stricter than the document (any key starting with `net`): a new field that trips them
// is either console data in the wrong scope or a name to reconsider.
//
// The Velexis mode (OBE-157; multi-supplier plan §4.7, §4.8 and §9.3, plan key OS-15; ADR-0030 items 3 and 6): with the
// option `velexis`, an answer of a source Velexis supplies is walked for the supplier too. Without it the walk is as
// above. In the mode these are leaks as well:
//
//   amadeus_member        an `amadeus` member that is not `null`, at any depth, but the one allowance below
//   supplier_word         a string value that holds, in any letter case, one of `velexis.supplierWords`: the supplier
//                         names, the office ids, the hosts of the tenant's sources and the supplier record locators of
//                         the test's bookings (a word of fewer than three characters is refused: it would match nearly
//                         every answer)
//   supplier_locator      an entry of a `recordLocators` list whose `kind` is not `airline`: the booking system's record
//   search_echo           a search echo (`criteria`) whose `amadeusQuery` or `amadeusBody` is not `null`
//
// Member names are not checked: the published contract keeps its Amadeus-named members (`amadeus`, `amadeusOrderId`,
// `amadeusOperationId`; plan §9.3), so only their values can name the supplier.
//
//   const leaks = customerScopeLeaks(res.body, { velexis: { supplierWords: ["amadeus", office, stubHost] } });
//
// The one allowance, by schema path (`VELEXIS_AMADEUS_ALLOWANCE`): the `amadeus` mapping that the contract requires on
// today's extras options, `AncillaryOption` (the four lists of an `AncillaryCatalogue`: the answer of
// pricing.getAncillaries and a priced offer's `ancillaryCatalogue`) and `BookingAncillaryOption` (the `options` of
// `BookingAncillaryOptions`, the answer of bookings.getAncillaries). OBE-158's console walk shares it. OBE-185 removes
// it (its step 7) once it empties those lists for a Velexis source; both walks then pass without it. The allowance is
// Proposed (lead) in the note of 2026-11-25 of OBE-157's block, accepted with the owner's go for wave 81 (the lead's
// ruling S14 in the part OBE-157 builds); OBE-185's removal stays proposed.
//
// The console check (OBE-158; multi-supplier plan §4.3, §4.7, §4.8 and §9.3, plan key OS-16; ADR-0030 items 3, 6, 17
// and 18): `consoleScopeLeaks` walks a console-scope answer of a source Velexis supplies. For an OTA's own source console
// scope sees the supplier's details; for a Velexis source it sees none of them. These are leaks, each named by its JSON
// pointer and its reason:
//
//   amadeus_member        an `amadeus` member that is not `null`, at any depth, but the one allowance above
//                         (`VELEXIS_AMADEUS_ALLOWANCE`, which this check shares with the Velexis mode)
//   diagnostics           a `diagnostics` member that is not `null` (FlightSearchDiagnostics)
//   supplier_error        the error envelope's `error.supplier` that is not `null` (SupplierIssue)
//   office_id             `officeIds` with an entry, or a `defaultOfficeId`, `queuingOfficeId` or `ownerOfficeId` that
//                         is not `null`
//   order_id              an `amadeusOrderId` that is not `null`
//   call_log_id           a `lastSupplierRequestId` or `supplierRequestId` that is not `null`
//   search_echo           a search echo (`criteria`) whose `amadeusQuery` or `amadeusBody` is not `null`
//   supplier_word         a string value that holds, in any letter case, one of `supplierWords` (as in the Velexis
//                         mode: a word of fewer than three characters is refused)
//   net_amount            a string value equal to one of `netAmounts`, the supplier's own amounts, unless a member on
//                         its path is one of `costPriceMembers` (the cost-price members, which the test names with why)
//
// Member names are not checked (plan §9.3): the contract keeps its Amadeus-named members.
//
//   const leaks = consoleScopeLeaks(res.body, { supplierWords, netAmounts, costPriceMembers: ["netPrice", "net"] });

/** One value of a JSON document, with where it is. */
export interface JsonEntry {
  /** RFC 6901 pointer of the value: `""` for the root, `/offers/0/price` below it. */
  readonly pointer: string;
  /** The property name or array index under which the value sits; `null` for the root. */
  readonly key: string | number | null;
  /** The `key` of the object or array that holds the value; `null` for the root and the root's own entries. */
  readonly parentKey: string | number | null;
  readonly value: unknown;
}

/** `segment` escaped for a JSON pointer (RFC 6901: `~` → `~0`, `/` → `~1`). */
function escapeSegment(segment: string | number): string {
  return String(segment).replace(/~/g, "~0").replace(/\//g, "~1");
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Calls `visit` for the root and for every value below it, depth first, in document order (object properties in their
 * insertion order, array items by index).
 */
export function walkJson(value: unknown, visit: (entry: JsonEntry) => void): void {
  const walk = (
    current: unknown,
    pointer: string,
    key: string | number | null,
    parentKey: string | number | null,
  ): void => {
    visit({ pointer, key, parentKey, value: current });
    if (Array.isArray(current)) {
      current.forEach((item, index) => walk(item, `${pointer}/${index}`, index, key));
    } else if (isObject(current)) {
      for (const [name, item] of Object.entries(current)) {
        walk(item, `${pointer}/${escapeSegment(name)}`, name, key);
      }
    }
  };
  walk(value, "", null, null);
}

/** The pointers of every value for which `predicate` holds. */
export function findInJson(value: unknown, predicate: (entry: JsonEntry) => boolean): string[] {
  const found: string[] = [];
  walkJson(value, (entry) => {
    if (predicate(entry)) {
      found.push(entry.pointer);
    }
  });
  return found;
}

/** Keys of net amounts. */
export const NET_FIELD = /^net/i;

/** Keys that only console scope may see (the file header). */
export const CONSOLE_ONLY_FIELD = /^(?:markup|margin|diagnostics$|supplier|supplyLabel$)/i;

/** Why a value must not be in a customer-scope answer; the last four in the Velexis mode only. */
export type LeakReason =
  | "net_field"
  | "console_only_field"
  | "net_amount"
  | "amadeus_price"
  | "amadeus_member"
  | "supplier_word"
  | "supplier_locator"
  | "search_echo";

export interface JsonLeak {
  readonly pointer: string;
  readonly reason: LeakReason;
}

/** The Velexis mode of the walk (OBE-157; the file header): the answer is of a source Velexis supplies. */
export interface VelexisModeOptions {
  /**
   * The words no value may hold, in any letter case: the supplier names, the office ids, the hosts of the tenant's
   * sources and the supplier record locators of the test's bookings. Each has at least three characters.
   */
  readonly supplierWords: Iterable<string>;
}

export interface CustomerScopeOptions {
  /** The supplier's net amounts that must not appear anywhere in the answer (decimal strings, `"92.15"`). */
  readonly netAmounts?: Iterable<string> | undefined;
  /** The Velexis mode (the file header); without it the walk is as before OBE-157. */
  readonly velexis?: VelexisModeOptions | undefined;
}

/**
 * The schema paths where an `amadeus` member that is not `null` is allowed in the Velexis mode: a JSON pointer whose
 * array indexes are written `*`, matched at the end of the value's own schema path. The `amadeus` mapping that the
 * contract requires on today's extras options (`AncillaryOption` in the four lists of an `AncillaryCatalogue`, the
 * answer of pricing.getAncillaries or a priced offer's `ancillaryCatalogue`; `BookingAncillaryOption` in the `options`
 * of bookings.getAncillaries). OBE-185 removes it (its step 7): see the file header.
 */
export const VELEXIS_AMADEUS_ALLOWANCE: readonly string[] = Object.freeze([
  "/checkedBags/*/amadeus",
  "/cabinBags/*/amadeus",
  "/otherServices/*/amadeus",
  "/seats/*/amadeus",
  "/options/*/amadeus",
]);

/**
 * The schema paths of `VELEXIS_AMADEUS_ALLOWANCE` as the whole answer (the catalogue or the booking's options at the
 * root), or as a priced offer's catalogue (`ancillaryCatalogue`) at any depth; never another member's list.
 */
function allowedAmadeusMember(schemaPath: string): boolean {
  return VELEXIS_AMADEUS_ALLOWANCE.some((allowed) => {
    if (schemaPath === allowed) {
      return true;
    }
    return !allowed.startsWith("/options/") && schemaPath.endsWith(`/ancillaryCatalogue${allowed}`);
  });
}

/** `pointer` with every array index written `*`: the schema path of a value. */
function schemaPathOf(pointer: string, arrays: ReadonlySet<string>): string {
  const segments = pointer.split("/");
  let parent = "";
  return segments
    .map((segment, index) => {
      if (index === 0) {
        return segment;
      }
      const written = arrays.has(parent) ? "*" : segment;
      parent = `${parent}/${segment}`;
      return written;
    })
    .join("/");
}

/** The words of the Velexis mode, lower case; a word of fewer than three characters is a mistake of the test. */
function supplierWordsOf(options: VelexisModeOptions, check = "customerScopeLeaks"): string[] {
  const words = [...new Set([...options.supplierWords].map((word) => word.toLowerCase()))];
  const short = words.find((word) => word.length < 3);
  if (short !== undefined) {
    throw new Error(`${check}: the supplier word ${JSON.stringify(short)} is shorter than three characters`);
  }
  return words;
}

/** `value.price.total.amount` and `value.amadeus.price.grandTotal` when both are strings. */
function sellingAndAmadeusTotal(value: unknown): { selling: string; amadeus: string } | undefined {
  if (!isObject(value) || !isObject(value["price"]) || !isObject(value["amadeus"])) {
    return undefined;
  }
  const total = value["price"]["total"];
  const amadeusPrice = value["amadeus"]["price"];
  const selling = isObject(total) ? total["amount"] : undefined;
  const amadeus = isObject(amadeusPrice) ? amadeusPrice["grandTotal"] : undefined;
  return typeof selling === "string" && typeof amadeus === "string" ? { selling, amadeus } : undefined;
}

/**
 * Every value of a customer-scope answer that customer scope must not see (the file header), in document order. An
 * empty list is a clean answer.
 */
export function customerScopeLeaks(value: unknown, options: CustomerScopeOptions = {}): JsonLeak[] {
  const netAmounts = new Set(options.netAmounts ?? []);
  const velexis = options.velexis === undefined ? undefined : supplierWordsOf(options.velexis);
  const arrays = new Set<string>();
  const leaks: JsonLeak[] = [];
  walkJson(value, ({ pointer, key, parentKey, value: current }) => {
    if (Array.isArray(current)) {
      arrays.add(pointer);
    }
    if (typeof key === "string") {
      if (NET_FIELD.test(key)) {
        leaks.push({ pointer, reason: "net_field" });
      } else if (CONSOLE_ONLY_FIELD.test(key) || (key === "amadeus" && parentKey === "dictionaries")) {
        leaks.push({ pointer, reason: "console_only_field" });
      }
    }
    if (typeof current === "string" && netAmounts.has(current)) {
      leaks.push({ pointer, reason: "net_amount" });
    }
    const prices = sellingAndAmadeusTotal(current);
    if (prices !== undefined && prices.selling !== prices.amadeus) {
      leaks.push({ pointer: `${pointer}/amadeus/price/grandTotal`, reason: "amadeus_price" });
    }
    if (velexis !== undefined) {
      leaks.push(...velexisLeaks({ pointer, key, parentKey, value: current }, velexis, arrays));
    }
  });
  return leaks;
}

/** The Velexis mode's leaks of one value (the file header). */
function velexisLeaks(entry: JsonEntry, words: readonly string[], arrays: ReadonlySet<string>): JsonLeak[] {
  const { pointer, key, parentKey, value } = entry;
  const leaks: JsonLeak[] = [];
  if (key === "amadeus" && value !== null && !allowedAmadeusMember(schemaPathOf(pointer, arrays))) {
    leaks.push({ pointer, reason: "amadeus_member" });
  }
  if (typeof value === "string") {
    const text = value.toLowerCase();
    if (words.some((word) => text.includes(word))) {
      leaks.push({ pointer, reason: "supplier_word" });
    }
  }
  if (
    typeof key === "number" &&
    parentKey === "recordLocators" &&
    isObject(value) &&
    value["kind"] !== "airline"
  ) {
    leaks.push({ pointer, reason: "supplier_locator" });
  }
  if (key === "criteria" && isObject(value)) {
    for (const member of ["amadeusQuery", "amadeusBody"]) {
      if (member in value && value[member] !== null) {
        leaks.push({ pointer: `${pointer}/${member}`, reason: "search_echo" });
      }
    }
  }
  return leaks;
}

/** Why a value must not be in a console-scope answer of a source Velexis supplies (the file header, OBE-158). */
export type ConsoleLeakReason =
  | "amadeus_member"
  | "diagnostics"
  | "supplier_error"
  | "office_id"
  | "order_id"
  | "call_log_id"
  | "search_echo"
  | "supplier_word"
  | "net_amount";

export interface ConsoleLeak {
  readonly pointer: string;
  readonly reason: ConsoleLeakReason;
}

/** The console check of a source Velexis supplies (OBE-158; the file header). */
export interface ConsoleScopeOptions {
  /**
   * The words no value may hold, in any letter case: the supplier names, the office ids, the hosts of the tenant's
   * sources and the supplier record locators and order references of the test's bookings. Each has at least three
   * characters.
   */
  readonly supplierWords: Iterable<string>;
  /** The supplier's own net amounts (decimal strings, `"92.15"`): none may appear outside `costPriceMembers`. */
  readonly netAmounts?: Iterable<string> | undefined;
  /** The members under which a net amount is the OTA's cost price and allowed (the test says why); none by default. */
  readonly costPriceMembers?: Iterable<string> | undefined;
}

/** The office members of the console (`ConsoleTenant.supplier`, `ConsoleBooking`) that name a single office. */
const OFFICE_MEMBERS: ReadonlySet<string> = new Set(["defaultOfficeId", "queuingOfficeId", "ownerOfficeId"]);
/** The call-log ids of the console (`ConsoleSupplierSync.lastSupplierRequestId`, an event's `supplierRequestId`). */
const CALL_LOG_MEMBERS: ReadonlySet<string> = new Set(["lastSupplierRequestId", "supplierRequestId"]);

/** The member names on the way to `pointer` (array indexes left out), the value's own name last. */
function membersOnPath(pointer: string): string[] {
  return pointer
    .split("/")
    .slice(1)
    .filter((segment) => !/^\d+$/.test(segment))
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
}

/**
 * Every value of a console-scope answer of a source Velexis supplies that names the supplier or carries its net amount
 * outside the cost-price members (the file header), in document order. An empty list is a clean answer.
 */
export function consoleScopeLeaks(value: unknown, options: ConsoleScopeOptions): ConsoleLeak[] {
  const words = supplierWordsOf(options, "consoleScopeLeaks");
  const netAmounts = new Set(options.netAmounts ?? []);
  const costPrice = new Set(options.costPriceMembers ?? []);
  const arrays = new Set<string>();
  const leaks: ConsoleLeak[] = [];
  walkJson(value, ({ pointer, key, parentKey, value: current }) => {
    if (Array.isArray(current)) {
      arrays.add(pointer);
    }
    const present = current !== null && current !== undefined;
    if (key === "amadeus" && present && !allowedAmadeusMember(schemaPathOf(pointer, arrays))) {
      leaks.push({ pointer, reason: "amadeus_member" });
    }
    if (key === "diagnostics" && present) {
      leaks.push({ pointer, reason: "diagnostics" });
    }
    if (key === "supplier" && parentKey === "error" && present) {
      leaks.push({ pointer, reason: "supplier_error" });
    }
    if (
      (key === "officeIds" && Array.isArray(current) && current.length > 0) ||
      (typeof key === "string" && OFFICE_MEMBERS.has(key) && present)
    ) {
      leaks.push({ pointer, reason: "office_id" });
    }
    if (key === "amadeusOrderId" && present) {
      leaks.push({ pointer, reason: "order_id" });
    }
    if (typeof key === "string" && CALL_LOG_MEMBERS.has(key) && present) {
      leaks.push({ pointer, reason: "call_log_id" });
    }
    if (key === "criteria" && isObject(current)) {
      for (const member of ["amadeusQuery", "amadeusBody"]) {
        if (member in current && current[member] !== null) {
          leaks.push({ pointer: `${pointer}/${member}`, reason: "search_echo" });
        }
      }
    }
    if (typeof current === "string") {
      const text = current.toLowerCase();
      if (words.some((word) => text.includes(word))) {
        leaks.push({ pointer, reason: "supplier_word" });
      }
      if (netAmounts.has(current) && !membersOnPath(pointer).some((member) => costPrice.has(member))) {
        leaks.push({ pointer, reason: "net_amount" });
      }
    }
  });
  return leaks;
}
