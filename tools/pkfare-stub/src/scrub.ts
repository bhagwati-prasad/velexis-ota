// The allow-list scrubber of the PKFare recorder (X-056; plan §4.15, the lead's ruling G12).
//
// `scrubAnswer(operation, body)` takes a PKFare answer as recorded in PKFare's sandbox and returns a copy in which
// only the fields of the operation's allow-list keep their recorded value. Every other field gets a fixed synthetic
// value of its type (`syntheticValueOf`): a non-empty string becomes `"scrubbed"`, a number `0`, a boolean `false`;
// an empty string and `null` stay as they are, because they hold nothing. The shape stays: every key and every array
// element is kept, so a fixture still shows which fields PKFare sent and how many offers, flights or travellers.
//
// The lists name the fields the tests and the fake need: airports, carriers, flight numbers, booking codes, fare
// bases, dates and times of travel, prices, currencies, the ids of offers, flights, segments and PKFare orders, the
// order statuses, the rules and the error codes. Names, contacts, document numbers, dates of birth, card data and
// the signature are on no list (the lead's ruling G12), and neither are the record locators (`pnr`, `airPnr`), the
// ticket numbers, the payment serial numbers, the buyer codes, the nationalities and the sexes. The lists follow the
// fields of the default versions of the recorder's table (src/record.ts; plan G1-02 and X-056's note of 2026-11-28):
// a field that a list misses, for example a field of another version, gets its synthetic value, so a stale list
// scrubs more, never less.
//
// A list entry names one leaf by its path: the keys from the answer's root joined by dots, `[]` after a key whose
// value is an array (`data.solutions[].adtFare`), and `*` for any key of a map (`data.solutions[].journeys.*[]`,
// whose keys are `journey_0`, `journey_1`, …). An entry names a scalar: an object or array found where an entry
// ends is not kept whole; its own leaves are scrubbed unless entries name them.
import type { PkfareOperation } from "./record";

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// ---- Synthetic values ------------------------------------------------------------------------------------------

/** The value every non-empty string off the allow-list gets. */
export const SCRUBBED_STRING = "scrubbed";

/**
 * The fixed synthetic value of a field off the allow-list: `"scrubbed"` for a non-empty string, `0` for a number,
 * `false` for a boolean; an empty string and `null` stay. X-057's fixture scan compares each field off the list
 * with this value.
 */
export function syntheticValueOf(value: unknown): unknown {
  if (typeof value === "string") {
    return value === "" ? "" : SCRUBBED_STRING;
  }
  if (typeof value === "number") {
    return 0;
  }
  if (typeof value === "boolean") {
    return false;
  }
  return value === null ? null : SCRUBBED_STRING;
}

// ---- The allow-lists -------------------------------------------------------------------------------------------

/** `prefix.name` for each name (`name` alone for an empty prefix). */
function fields(prefix: string, names: readonly string[]): string[] {
  return names.map((name) => (prefix === "" ? name : `${prefix}.${name}`));
}

/** Every answer: PKFare's error code and message (`"0"` and `"ok"` on success; PKF-012 for the Signature V2 codes). */
const ANSWER = ["errorCode", "errorMsg"];

/** A segment of Shopping, PrecisePricing, PreciseBooking and OrderPricing. */
const SEGMENT = [
  "segmentId",
  "airline",
  "flightNum",
  "equipment",
  "cabinClass",
  "bookingCode",
  "availabilityCount",
  "departure",
  "arrival",
  "departureTerminal",
  "arrivalTerminal",
  "departureDate",
  "arrivalDate",
  "flightTime",
  "stayTime",
  "codeShare",
  "opFltNo",
  "opFltAirline",
  "stopover",
  "strDepartureDate",
  "strDepartureTime",
  "strArrivalDate",
  "strArrivalTime",
  "fareBasis",
];

/** A flight (one journey of an offer): its segment ids (`segmengtIds` as PKFare spells it) and ticketing deadline. */
const FLIGHT = [
  "flightId",
  "journeyTime",
  "transferCount",
  "lastTktTime",
  "latestTktTime",
  "segmengtIds[]",
  "segmentIds[]",
  "selfTransferSegmentIds[]",
];

/** The prices, ids and product tags of an offer (a `solution`), per traveller type. */
const SOLUTION = [
  "solutionId",
  "solutionKey",
  "category[]",
  "fareType",
  "currency",
  "adtFare",
  "adtTax",
  "chdFare",
  "chdTax",
  "infFare",
  "infTax",
  "qCharge",
  "tktFee",
  "platformServiceFee",
  "merchantFee",
  "platingCarrier",
  "brandFare",
  "adults",
  "children",
  "infants",
  "comments",
  "bookingWithoutCard",
  "journeys.*[]",
  "multiTags.*[].tagCode",
  "multiTags.*[].tagName",
];

/** Free bags per traveller type (`baggageMap`) and per segment (`baggages`), for reference only (PKF-018). */
const FREE_BAGS = [
  "baggageMap.*[].segmentIndexList[]",
  "baggageMap.*[].baggageAmount",
  "baggageMap.*[].baggageWeight",
  "baggageMap.*[].carryOnAmount",
  "baggageMap.*[].carryOnWeight",
  "baggageMap.*[].carryOnSize",
  "baggageMap.*[].carryOnSize[]",
  "baggages.*.baggage",
  "baggages.*.carryOn",
];

/** The structured fare rules per traveller type (`miniRuleMap`, `otherFareRules`). */
const FARE_RULES = [
  "miniRuleMap.*[].segmentIndex[]",
  ...fields("miniRuleMap.*[].miniRules[]", ["penaltyType", "when", "isPermitted", "remark"]),
  ...fields("miniRuleMap.*[].miniRules[].conditions[]", [
    "currency",
    "feeType",
    "feeValue",
    "isPermitted",
    "timeFrom",
    "timeFromUnit",
    "timeTo",
    "timeToUnit",
  ]),
  "otherFareRules.*[].segmentIndexList[]",
  "otherFareRules.*[].detail[]",
];

/** The flight an extra belongs to (AncillaryPricing, PreciseBooking, OrderPricing, OrderDetail). */
const EXTRA_FLIGHT = [
  "segmentKey",
  "airline",
  "flightNum",
  "bookingCode",
  "cabinClassType",
  "fareBasis",
  "departure",
  "departureDate",
  "departureTime",
  "arrival",
  "arrivalDate",
  "arrivalTime",
];

/** A paid bag (PKF-087 to PKF-089): its key, type, weight and price. */
const PAID_BAG = [
  "ancillaryKey",
  "ancillaryType",
  "payBaggageType",
  "baggagePiece",
  "baggageWeight",
  "baggageCurrency",
  "baggagePrice",
  "description",
  "buyerOrder",
];

/** A paid seat: its key, place and price. */
const PAID_SEAT = [
  "ancillaryKey",
  "ancillaryType",
  "seatName",
  "column",
  "row",
  "seatCategory",
  "available",
  "deck",
  "characteristics[]",
  "seatCurrency",
  "seatPrice",
  "buyerOrder",
];

/** A segment of an order's journey in OrderDetail. */
const ORDER_SEGMENT = [
  "airline",
  "flightNum",
  "equipment",
  "cabinClass",
  "bookingCode",
  "departure",
  "arrival",
  "departureTerminal",
  "arrivalTerminal",
  "departureDate",
  "arrivalDate",
  "departureTime",
  "arrivalTime",
  "flightTime",
  "codeShare",
  "opFltAirline",
  "opFltNo",
];

/** An order's journeys in OrderDetail (also those of a schedule change). */
const ORDER_JOURNEY = [
  "journeyTime",
  "transferCount",
  "departureDate",
  "departureTime",
  "arrivalDate",
  "arrivalTime",
  ...fields("segments[]", ORDER_SEGMENT),
];

/**
 * One order of OrderDetail: the original order and each change, refund and void order. Kept: the statuses, PKFare's
 * order numbers, the times, the plating carrier, the form of payment, the prices, the extras, the segments of
 * `pnrList` and the rules; a traveller keeps only its type, document type, index and seats. Not kept: the record
 * locators (`pnr`, `airPnr`), the ticket numbers, the payment serial number, the contact, the names, dates of birth,
 * documents, nationalities and sexes, and the check-in mailbox (PKF-085, PKF-086).
 */
const ORDER = [
  "orderStatus",
  "orderNum",
  "parentOrderNum",
  "refOrderNum",
  "extOrderNum",
  "orderType",
  "createdTime",
  "postingDate",
  "paidTime",
  "lastTktTime",
  "platingCarrier",
  "payGate",
  "permitVoid",
  "lastVoidTime",
  "voidServiceFee",
  "rejectReason",
  "remark",
  ...fields("passengers[]", ["psgType", "cardType", "passengerIndex", "associatedPassengerIndex"]),
  ...fields("passengers[].seats[]", ["airline", "flightNum", "seatNum"]),
  ...fields("journeys[]", ORDER_JOURNEY),
  ...fields("solutions[]", [
    ...SOLUTION,
    ...FREE_BAGS,
    ...FARE_RULES,
    "distCost",
    "coupon",
    "buyerAmount",
    "refundFee",
    "refundAmount",
    "voidServFee",
    "voidReimTktFee",
    "voidReimMerFee",
    "voidReimDistCost",
    "voidReimCoupon",
    "voidReimAmount",
  ]),
  ...fields("ancillaryItems[]", ["itemNumber", "itemStatus", "createdTime", "saleStage", "ancillaryType"]),
  ...fields("ancillaryItems[].ancillaryInfo[].baggage", ["psgType", ...PAID_BAG]),
  ...fields("ancillaryItems[].ancillaryInfo[].baggage.segments[]", EXTRA_FLIGHT),
  ...fields("ancillaryItems[].ancillaryInfo[].seat", ["psgType", ...PAID_SEAT]),
  ...fields("ancillaryItems[].ancillaryInfo[].seat.segment", EXTRA_FLIGHT),
  ...fields("pnrList[]", ["segmentNo", "departure", "arrival", "flightNum", "cabinClass", "bookingCode"]),
  "pnrList[].ticketNums[].passengerIndex",
  ...fields("scheduleChangeList[]", ["scheduleChangeVersion", "messageId", "latestAfterSalesRefundTime"]),
  ...fields("scheduleChangeList[].journeys[]", ORDER_JOURNEY),
  "scheduleChangeList[].passengers[].acceptStatus",
  ...fields("checkInInfos[]", ["airline", "airlineWebsite"]),
  "fareRuleInfo.refundRule.refundable",
  ...fields("fareRuleInfo.refundRule.beforeDeparture[]", ["timeRange", "fee"]),
];

/** The extras booked with an order, per traveller (PreciseBooking, OrderPricing): no name, the type only. */
function bookedExtras(prefix: string, seatFlight: string): string[] {
  return [
    `${prefix}.psgType`,
    ...fields(`${prefix}.ancillaries.baggage[]`, PAID_BAG),
    ...fields(`${prefix}.ancillaries.baggage[].ancillaryJourneys[]`, EXTRA_FLIGHT),
    ...fields(`${prefix}.ancillaries.baggage[].journeys[]`, EXTRA_FLIGHT),
    ...fields(`${prefix}.ancillaries.seat[]`, PAID_SEAT),
    ...fields(`${prefix}.ancillaries.seat[].${seatFlight}`, EXTRA_FLIGHT),
  ];
}

/** The change-order amounts of OrderPricing V6, per traveller type. */
const CHANGE_AMOUNTS = ["adt", "chd", "inf"].flatMap((type) =>
  ["AdditionalFare", "AdditionalTax", "ChangeFee", "ChangeServiceFee", "ChangeAmount"].map(
    (amount) => `${type}${amount}`,
  ),
);

/**
 * The allow-list of each operation, for the default versions of src/record.ts: Shopping V10, PrecisePricing V12,
 * Penalty V4, AncillaryPricing V7, PreciseBooking V8, OrderPricing V6, OrderDetail V14, CancelOrder, Ticketing,
 * WalletBalance and ModifyOrderStatus (the answers' schemas in their pages; PKF-059, PKF-104, PKF-113 to PKF-119,
 * PKF-121 and PKF-122).
 */
export const ALLOW_LISTS: Readonly<Record<PkfareOperation, readonly string[]>> = Object.freeze({
  Shopping: [
    ...ANSWER,
    "data.searchKey",
    "data.shoppingKey",
    ...fields("data.segments[]", SEGMENT),
    ...fields("data.flights[]", FLIGHT),
    ...fields("data.solutions[]", [...SOLUTION, ...FREE_BAGS, ...FARE_RULES]),
  ],
  PrecisePricing: [
    ...ANSWER,
    ...fields("data.solution", [...SOLUTION, ...FREE_BAGS, ...FARE_RULES]),
    ...fields("data.flights[]", FLIGHT),
    ...fields("data.segments[]", SEGMENT),
    "data.ancillaryAvailability.paidBag",
    "data.ancillaryAvailability.paidSeat",
  ],
  Penalty: [...ANSWER, "data.penalties[]", "data.remark"],
  AncillaryPricing: [
    ...ANSWER,
    "data[].ancillaryType",
    ...fields("data[].ancillary.journeys[]", EXTRA_FLIGHT),
    ...fields("data[].ancillary.ancillaries.baggage[]", PAID_BAG),
    "data[].ancillary.ancillaries.seat[].segmentKey",
    ...fields("data[].ancillary.ancillaries.seat[].seatMaps[]", PAID_SEAT),
  ],
  PreciseBooking: [
    ...ANSWER,
    "data.orderNum",
    ...fields("data.solution", SOLUTION),
    ...fields("data.flights[]", FLIGHT),
    ...fields("data.segments[]", SEGMENT),
    ...bookedExtras("data.ancillary[]", "ancillarySegment"),
  ],
  OrderPricing: [
    ...ANSWER,
    ...fields("data.pricingResult.solution", [
      ...SOLUTION,
      ...FARE_RULES,
      "buyerExchRate",
      ...CHANGE_AMOUNTS,
    ]),
    ...fields("data.pricingResult.flights[]", FLIGHT),
    ...fields("data.pricingResult.segments[]", SEGMENT),
    ...bookedExtras("data.pricingResult.ancillary[]", "segment[]"),
    "data.orderResult.orderNum",
  ],
  OrderDetail: [
    ...ANSWER,
    "data.curOrderNum",
    ...fields("data.originOrder", ORDER),
    ...fields("data.changeOrderList[]", ORDER),
    ...fields("data.refundOrderList[]", ORDER),
    ...fields("data.voidOrderList[]", ORDER),
  ],
  CancelOrder: [...ANSWER],
  Ticketing: [...ANSWER, ...fields("data", ["orderNum", "orderAmount", "transactionExpense", "payAmount"])],
  WalletBalance: [
    ...ANSWER,
    ...fields("data.mainWallet[]", [
      "currency",
      "accountStatus",
      "availableBalance",
      "withdrawableBalance",
      "cashBalance",
      "creditBalance",
      "temporaryCreditBalance",
      "depositBalance",
    ]),
    ...fields("data.subBuyerWallets[]", [
      "status",
      "type",
      "availableBalance",
      "withdrawableBalance",
      "cashBalance",
      "creditBalance",
    ]),
  ],
  ModifyOrderStatus: [...ANSWER],
});

// ---- Matching paths --------------------------------------------------------------------------------------------

/** One step of a path: an object key, `*` (any key of a map) or `[]` (any element of an array). */
export type PathToken = string;

/** The array step of a path. */
export const ARRAY_TOKEN = "[]";
/** The map step of an allow-list entry: any key. */
export const ANY_KEY_TOKEN = "*";

const PATTERN_PART = /^([^.[\]]+)((?:\[\])*)$/;

/** The tokens of an allow-list entry: `data.solutions[].journeys.*[]` → data, solutions, [], journeys, *, []. */
export function parsePattern(pattern: string): PathToken[] {
  const tokens: PathToken[] = [];
  for (const part of pattern.split(".")) {
    const match = PATTERN_PART.exec(part);
    if (match === null) {
      throw new TypeError(
        `allow-list entry ${JSON.stringify(pattern)}: cannot read the part ${JSON.stringify(part)}`,
      );
    }
    tokens.push(match[1] ?? "", ...Array.from({ length: (match[2] ?? "").length / 2 }, () => ARRAY_TOKEN));
  }
  return tokens;
}

/** A compiled allow-list: a tree of tokens; `leaf` marks the end of an entry. */
export interface AllowTree {
  leaf: boolean;
  readonly keys: Map<string, AllowTree>;
  any: AllowTree | undefined;
  items: AllowTree | undefined;
}

const newTree = (): AllowTree => ({ leaf: false, keys: new Map(), any: undefined, items: undefined });

/** Compiles allow-list entries (`parsePattern`) into one tree. */
export function compileAllowList(patterns: readonly string[]): AllowTree {
  const root = newTree();
  for (const pattern of patterns) {
    let node = root;
    for (const token of parsePattern(pattern)) {
      if (token === ARRAY_TOKEN) {
        node.items ??= newTree();
        node = node.items;
      } else if (token === ANY_KEY_TOKEN) {
        node.any ??= newTree();
        node = node.any;
      } else {
        let next = node.keys.get(token);
        if (next === undefined) {
          next = newTree();
          node.keys.set(token, next);
        }
        node = next;
      }
    }
    node.leaf = true;
  }
  return root;
}

const COMPILED = new Map<PkfareOperation, AllowTree>();

function treeOf(operation: PkfareOperation): AllowTree {
  let tree = COMPILED.get(operation);
  if (tree === undefined) {
    tree = compileAllowList(ALLOW_LISTS[operation]);
    COMPILED.set(operation, tree);
  }
  return tree;
}

/** The trees one step further: an array element (`[]`) or the object key `key`. */
function step(nodes: readonly AllowTree[], token: PathToken): AllowTree[] {
  const next: AllowTree[] = [];
  for (const node of nodes) {
    if (token === ARRAY_TOKEN) {
      if (node.items !== undefined) {
        next.push(node.items);
      }
      continue;
    }
    const exact = node.keys.get(token);
    if (exact !== undefined) {
      next.push(exact);
    }
    if (node.any !== undefined) {
      next.push(node.any);
    }
  }
  return next;
}

/** Whether `tree` has an entry that ends at `path` (object keys, and `[]` for each array element on the way). */
export function treeMatches(tree: AllowTree, path: readonly PathToken[]): boolean {
  let nodes: AllowTree[] = [tree];
  for (const token of path) {
    nodes = step(nodes, token);
    if (nodes.length === 0) {
      return false;
    }
  }
  return nodes.some((node) => node.leaf);
}

/**
 * Whether the leaf at `path` (object keys, and `[]` for each array element on the way) keeps its value for
 * `operation`. X-057's fixture scan uses it with `syntheticValueOf`.
 */
export function isAllowed(operation: PkfareOperation, path: readonly PathToken[]): boolean {
  return treeMatches(treeOf(operation), path);
}

// ---- Scrubbing -------------------------------------------------------------------------------------------------

export interface ScrubResult {
  /** The scrubbed copy; the input is never changed. */
  readonly value: unknown;
  /** How many leaves kept their recorded value (they are on the allow-list). */
  readonly kept: number;
  /** How many leaves got their synthetic value (they are off the allow-list). */
  readonly scrubbed: number;
}

class Scrubber {
  kept = 0;
  scrubbed = 0;

  walk(value: unknown, nodes: readonly AllowTree[]): unknown {
    if (Array.isArray(value)) {
      const next = step(nodes, ARRAY_TOKEN);
      return value.map((item: unknown) => this.walk(item, next));
    }
    if (isRecord(value)) {
      // Object.fromEntries defines own properties, so a key `__proto__` stays a plain key.
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, this.walk(child, step(nodes, key))]),
      );
    }
    if (nodes.some((node) => node.leaf)) {
      this.kept += 1;
      return value;
    }
    this.scrubbed += 1;
    return syntheticValueOf(value);
  }
}

/**
 * A copy of a PKFare answer in which only the fields on `operation`'s allow-list keep their value and every other
 * field has its synthetic value (`syntheticValueOf`), with the counts of both. The same input always gives the same
 * output; the input is not changed.
 */
export function scrubAnswer(operation: PkfareOperation, body: unknown): ScrubResult {
  const scrubber = new Scrubber();
  const value = scrubber.walk(body, [treeOf(operation)]);
  return { value, kept: scrubber.kept, scrubbed: scrubber.scrubbed };
}
