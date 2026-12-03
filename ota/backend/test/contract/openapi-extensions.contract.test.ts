// Contract test of OBE-009: the spec-first changes of ota/docs/api-changes.md §1, §2, §5 and §6 in the OTA document
// (openapi/velexis-ota-booking-api.openapi.yaml) and the milestone of every original operation (ota/docs/scope.md §3).
// OBE-029 adds the airline-card method (§3.1), the edge-only operation completeCheckoutWithAirlineCard (§3.2), the
// payment account modes of StorefrontPaymentConfig (§4) and PAYMENT_ATTEMPTS_EXCEEDED (§6). OBE-039 adds the webhook
// receiver of the Velexis Stripe account, receiveStripeVelexisWebhook (api-changes-console-and-internal.md §5). OBE-061
// adds the needs-attention filters of consoleListBookings (api-changes-console-and-internal.md §7). OBE-054 adds the
// file endpoint of the signed document URLs, downloadFile (api-changes-console-and-internal.md §5; OADR-0013 point 9),
// and the same-origin URLs that bookings.getDocumentDownloadUrl gives the storefront edge.
//
// The 96 operations of the original design are read from the frozen copy under docs/velexis-sdk/openapi/, so the
// counts asserted here (77 MVP, 19 deferred, 63 customer-scope) never change when later spec tasks add operations.
// The rules that hold for every operation (an x-milestone, the edge alternatives of customer-scope operations, the
// CSRF header on state-changing ones, the environment header on console ones) run on the whole working document;
// later spec tasks add assertions for their own operations by operationId, never totals: OBE-075 checks the M4 totals
// of api-changes-console-and-internal.md §6 once ("the M4 totals" below). `pnpm contracts:lint` (X-007) and the
// generators' own tests (X-008, X-009) cover the lint and the determinism of the generated files.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { components, operations } from "@velexis/api-types";
import { otaOperations, type ApiOperation } from "@velexis/api-types/operations";
import { ERROR_CATALOGUE, OTA_ERROR_CODES, type ErrorCode } from "@velexis/errors";
import { createResponseChecker, responseChecker, type ResponseChecker } from "@velexis/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { requestScope, scopedOperation } from "../../src/common/auth/scope.guard";
import { ENDED_STAFF_SESSION_AS_NONE, staffRequirementOf } from "../../src/common/auth/staff.guard";
import { PATH_TENANT_OPERATIONS } from "../../src/common/auth/tenant.guard";
import { PENDING_OPERATIONS } from "../../src/common/http/pending-operations";
import { RATE_LIMITS, rateLimitsOf } from "../../src/common/http/rate-limits";
import { APP_DIR } from "../../src/config";

const REPO_ROOT = join(APP_DIR, "..", "..");
const WORKING_DOCUMENT = join(APP_DIR, "openapi", "velexis-ota-booking-api.openapi.yaml");
const FROZEN_DOCUMENT = join(
  REPO_ROOT,
  "docs",
  "velexis-sdk",
  "openapi",
  "velexis-ota-booking-api.openapi.yaml",
);
/** sha256 of the frozen original: the copy under docs/velexis-sdk/ is never edited (decisions.md §3, ADR-0006). */
const FROZEN_DOCUMENT_SHA256 = "98bd3c523f1da941b018600a1f130037e84900aa442fb5ceb19940e6ff0ebcfb";

/** Parsing and compiling the 40,000-line document takes a few seconds on a busy runner. */
const DOCUMENT_TIMEOUT_MS = 60_000;

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
const STATE_CHANGING = new Set(["post", "put", "patch", "delete"]);
/**
 * The values of `x-milestone` (api-changes §1): `M0` to `M6` of the MVP (health is M0, the M5 webhooks M5, OBE-099's
 * review closure M6), `M7` and `M8` of the multi-supplier work (X-054: M7 is the launch scope, M8 the release after
 * the launch), or `deferred`.
 */
const MILESTONE_PATTERN = /^(M[0-8]|deferred)$/;

type Milestone = "M2" | "M3" | "M4" | "deferred";

/**
 * The milestone of each of the 96 original operations, by `x-sdk-method`, exactly as the tables of scope §3 list
 * them. Totals: 77 MVP (M2 16, M3 34, M4 27) and 19 deferred.
 */
const SCOPE_MILESTONES: Readonly<Record<string, Milestone>> = {
  // §3.1 B1 Storefront, auth, account, reference (30: 20 MVP, 10 deferred)
  "storefront.get": "M2",
  "storefront.resolve": "deferred",
  "auth.signUp": "M3",
  "auth.verifyEmail": "M3",
  "auth.resendVerification": "M3",
  "auth.signIn": "M3",
  "auth.refresh": "M3",
  "auth.signOut": "M3",
  "auth.requestPasswordReset": "M3",
  "auth.resetPassword": "M3",
  "auth.changePassword": "M3",
  "auth.getSession": "M3",
  "account.get": "M3",
  "account.update": "M3",
  "account.delete": "M3",
  "account.preferences.get": "deferred",
  "account.preferences.update": "deferred",
  "account.dataExports.create": "deferred",
  "account.dataExports.get": "deferred",
  "account.savedTravelers.list": "deferred",
  "account.savedTravelers.create": "deferred",
  "account.savedTravelers.get": "deferred",
  "account.savedTravelers.update": "deferred",
  "account.savedTravelers.delete": "deferred",
  "reference.locations.search": "M2",
  "reference.airports.get": "M2",
  "reference.airlines.list": "M2",
  "reference.airlines.get": "M2",
  "reference.countries.list": "M2",
  "reference.currencies.list": "M2",
  // §3.2 B2 Flights (10: 9 MVP, 1 deferred)
  "flights.search": "M2",
  "flights.getSearch": "M2",
  "flights.listResults": "M2",
  "flights.getOffer": "M2",
  "flights.upsell": "M2",
  "flights.availability": "deferred",
  "flights.price": "M2",
  "flights.getPricedOffer": "M2",
  "flights.getAncillaries": "M2",
  "flights.getFareRules": "M2",
  // §3.3 B3 Checkout, payments, bookings (24: 21 MVP, 3 deferred)
  "checkout.create": "M3",
  "checkout.get": "M3",
  "checkout.setTravelers": "M3",
  "checkout.setContacts": "M3",
  "checkout.setAncillaries": "M3",
  "checkout.setRemarks": "M3",
  "checkout.createPayment": "M3",
  "checkout.getPayment": "M3",
  "checkout.updatePayment": "M3",
  "checkout.complete": "M3",
  "bookings.list": "M3",
  "bookings.get": "M3",
  "bookings.lookup": "M3",
  "bookings.getTicketingStatus": "M3",
  "bookings.update": "M3",
  "bookings.quoteCancellation": "M3",
  "bookings.cancel": "M3",
  "bookings.getFareRules": "M3",
  "bookings.listDocuments": "M3",
  "bookings.getDocumentDownloadUrl": "M3",
  "bookings.listEvents": "M3",
  "bookings.getAncillaries": "deferred",
  "bookings.addAncillaries": "deferred",
  "bookings.createPayment": "deferred",
  // §3.4 B4 Console (32: 27 MVP, 5 deferred)
  "console.auth.signIn": "M4",
  "console.auth.refresh": "M4",
  "console.auth.signOut": "M4",
  "console.auth.me": "M4",
  "console.bookings.list": "M4",
  "console.bookings.get": "M4",
  "console.bookings.patch": "M4",
  "console.bookings.issue": "M4",
  "console.bookings.cancel": "M4",
  "console.bookings.resync": "M4",
  "console.bookings.addNote": "M4",
  "console.bookings.retrieve": "M4",
  "console.bookings.findByRecordLocator": "M4",
  "console.bookings.import": "M4",
  "console.bookings.create": "deferred",
  "console.queues.list": "M4",
  "console.queues.listSnapshots": "M4",
  "console.customers.list": "M4",
  "console.customers.get": "M4",
  "console.supplierRequests.list": "M4",
  "console.amadeus.searchFlightOffers": "M4",
  "console.amadeus.getFlightOffers": "M4",
  "console.amadeus.searchFlightAvailabilities": "M4",
  "console.amadeus.upsellAirOffers": "M4",
  "console.amadeus.quoteAirOffers": "M4",
  "console.amadeus.getFlightOrder": "M4",
  "console.amadeus.getFlightOrderByReference": "M4",
  "console.amadeus.getQueue": "M4",
  "console.amadeus.createFlightOrders": "deferred",
  "console.amadeus.issueFlightOrder": "deferred",
  "console.amadeus.patchFlightOrder": "deferred",
  "console.amadeus.cancelFlightOrder": "deferred",
};

/** The key credentials of the original design and their edge counterparts (api-changes §2.2). */
const EDGE_COUNTERPART: Readonly<Record<string, string>> = {
  apiKey: "storefrontEdge",
  customerAuth: "customerCookie",
  bookingToken: "bookingCookie",
};

/** The success responses that set cookies in edge mode (api-changes §2.2), by operationId. */
const COOKIE_RESPONSES: Readonly<Record<string, readonly string[]>> = {
  getStorefront: ["200", "304"],
  signUp: ["201"],
  signIn: ["200"],
  refreshSession: ["200"],
  signOut: ["204"],
  resetPassword: ["200"],
  changePassword: ["200"],
  deleteAccount: ["202"],
  completeCheckout: ["201"],
  lookupBooking: ["200"],
};

type Json = Record<string, unknown>;
type SecurityRequirement = Record<string, unknown[]>;

interface Operation {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly spec: Json;
  /** The parameters of the path item, which apply to each of its operations. */
  readonly pathParameters: Json[];
}

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function objectAt(value: unknown, ...keys: string[]): Json {
  let current = value;
  for (const key of keys) {
    if (!isObject(current) || !isObject(current[key])) {
      throw new Error(`no object at ${keys.join(".")}`);
    }
    current = current[key];
  }
  return current as Json;
}

function readYaml(file: string): Json {
  const document: unknown = parse(readFileSync(file, "utf8"));
  if (!isObject(document)) {
    throw new Error(`${file} is not a YAML mapping`);
  }
  return document;
}

function operationsOf(document: Json): Operation[] {
  return Object.entries(objectAt(document, "paths")).flatMap(([path, item]) =>
    HTTP_METHODS.filter((method) => isObject(item) && isObject(item[method])).map((method) => {
      const spec = objectAt(item, method);
      const pathParameters = ((item as Json)["parameters"] as Json[] | undefined) ?? [];
      return { operationId: String(spec["operationId"]), method, path, spec, pathParameters };
    }),
  );
}

const securityOf = (operation: Operation): SecurityRequirement[] =>
  (operation.spec["security"] as SecurityRequirement[] | undefined) ?? [];

/** The component parameters an operation takes, its path item's included. */
const parameterRefsOf = (operation: Operation): string[] =>
  [...operation.pathParameters, ...((operation.spec["parameters"] as Json[] | undefined) ?? [])].flatMap(
    (parameter) =>
      typeof parameter["$ref"] === "string"
        ? [parameter["$ref"].replace("#/components/parameters/", "")]
        : [],
  );

const isCustomerScope = (operation: Operation): boolean =>
  operation.spec["x-scope"] === "customer" || operation.spec["x-scope"] === "both";

/** A customer-scope operation that takes a key credential (public ones, `security: []`, take none). */
const takesKey = (operation: Operation): boolean =>
  securityOf(operation).some((requirement) => "apiKey" in requirement);

/** The edge alternatives a customer-scope operation must list: its key alternatives without staff ones, mapped. */
function mirroredEdgeAlternatives(operation: Operation): string[] {
  const mirrored = securityOf(operation)
    .filter((requirement) => "apiKey" in requirement && !("staffAuth" in requirement))
    .map((requirement) =>
      Object.keys(requirement)
        .map((scheme) => EDGE_COUNTERPART[scheme] ?? `unmapped:${scheme}`)
        .sort()
        .join("+"),
    );
  return [...new Set(mirrored)].sort();
}

const edgeAlternatives = (operation: Operation): string[] =>
  securityOf(operation)
    .filter((requirement) => "storefrontEdge" in requirement)
    .map((requirement) => Object.keys(requirement).sort().join("+"))
    .sort();

/** An operation the hosted storefront edge may call: one of its security alternatives is `storefrontEdge`. */
const acceptsEdge = (operation: Operation): boolean =>
  securityOf(operation).some((requirement) => "storefrontEdge" in requirement);

let working: Json;
let frozen: Json;
let workingOperations: Operation[];
let frozenOperations: Operation[];
let byId: Map<string, Operation>;
let checker: ResponseChecker;

beforeAll(() => {
  working = readYaml(WORKING_DOCUMENT);
  frozen = readYaml(FROZEN_DOCUMENT);
  workingOperations = operationsOf(working);
  frozenOperations = operationsOf(frozen);
  byId = new Map(workingOperations.map((operation) => [operation.operationId, operation]));
  checker = responseChecker("ota");
}, DOCUMENT_TIMEOUT_MS);

function operation(operationId: string): Operation {
  const found = byId.get(operationId);
  if (found === undefined) {
    throw new Error(`the OTA document has no operation ${operationId}`);
  }
  return found;
}

/** The JSON example of an operation's response: `example`, or the first of `examples` (resolved). */
function responseExample(operationId: string, status: string): unknown {
  const media = objectAt(operation(operationId).spec, "responses", status, "content", "application/json");
  if (media["example"] !== undefined) {
    return media["example"];
  }
  const first = Object.values(objectAt(media, "examples"))[0];
  if (!isObject(first)) {
    throw new Error(`${operationId} ${status} has no example`);
  }
  const ref = first["$ref"];
  return typeof ref === "string"
    ? objectAt(working, "components", "examples", ref.replace("#/components/examples/", ""))["value"]
    : first["value"];
}

describe("x-milestone (scope §3)", () => {
  it("gives every operation of the document an x-milestone, M0 … M8 or deferred, and the index the same [OBE-009 AC2]", () => {
    expect(workingOperations.length).toBeGreaterThanOrEqual(96);
    for (const { operationId, spec } of workingOperations) {
      expect([operationId, spec["x-milestone"]]).toEqual([
        operationId,
        expect.stringMatching(MILESTONE_PATTERN),
      ]);
    }
    const indexed = new Map<string, ApiOperation>(otaOperations.map((entry) => [entry.operationId, entry]));
    for (const { operationId, spec } of workingOperations) {
      expect([operationId, indexed.get(operationId)?.milestone]).toEqual([operationId, spec["x-milestone"]]);
    }
  });

  it("keeps the milestones of scope §3 for the 96 original operations: 77 MVP and 19 deferred [OBE-009 AC2]", () => {
    expect(frozenOperations).toHaveLength(96);
    expect(Object.keys(SCOPE_MILESTONES)).toHaveLength(96);
    const frozenSdkMethods = frozenOperations.map(({ spec }) => String(spec["x-sdk-method"]));
    expect([...frozenSdkMethods].sort()).toEqual(Object.keys(SCOPE_MILESTONES).sort());

    const counts: Record<string, number> = {};
    for (const { operationId, spec } of frozenOperations) {
      const expected = SCOPE_MILESTONES[String(spec["x-sdk-method"])];
      const actual = operation(operationId).spec["x-milestone"];
      expect([operationId, actual]).toEqual([operationId, expected]);
      counts[String(actual)] = (counts[String(actual)] ?? 0) + 1;
    }
    expect(counts).toEqual({ M2: 16, M3: 34, M4: 27, deferred: 19 });
    expect(96 - (counts["deferred"] ?? 0)).toBe(77);
  });
});

describe("edge and cookie mode (api-changes §2)", () => {
  it("defines the edge credential and the two session cookies as security schemes", () => {
    const schemes = objectAt(working, "components", "securitySchemes");
    expect(schemes["storefrontEdge"]).toMatchObject({
      type: "apiKey",
      in: "header",
      name: "X-Velexis-Edge",
      "x-internal": true,
    });
    expect(schemes["customerCookie"]).toMatchObject({ type: "apiKey", in: "cookie", name: "__Host-vx_at" });
    expect(schemes["bookingCookie"]).toMatchObject({ type: "apiKey", in: "cookie", name: "__Host-vx_bt" });
    expect(
      String(objectAt(working, "components", "parameters", "StorefrontHostHeader")["description"]),
    ).toContain("**Edge mode.**");
  });

  it("lets every customer-scope operation accept storefrontEdge, mirroring its key alternatives [OBE-009 AC2]", () => {
    // The 63 customer and both operations of the original design, by operationId.
    const original = frozenOperations.filter(isCustomerScope).map(({ operationId }) => operationId);
    expect(original).toHaveLength(63);
    for (const operationId of original) {
      expect([operationId, edgeAlternatives(operation(operationId)).length > 0]).toEqual([operationId, true]);
    }
    // Every customer-scope operation that takes a key: `storefrontEdge` alone where a key alone is enough, with
    // `customerCookie` where a customer token is accepted and with `bookingCookie` where a guest token is.
    for (const op of workingOperations.filter(
      (candidate) => isCustomerScope(candidate) && takesKey(candidate),
    )) {
      expect([op.operationId, edgeAlternatives(op)]).toEqual([op.operationId, mirroredEdgeAlternatives(op)]);
    }
    expect(edgeAlternatives(operation("getStorefront"))).toEqual(["storefrontEdge"]);
    expect(edgeAlternatives(operation("changePassword"))).toEqual(["customerCookie+storefrontEdge"]);
    expect(edgeAlternatives(operation("getBooking"))).toEqual([
      "bookingCookie+storefrontEdge",
      "customerCookie+storefrontEdge",
    ]);
    expect(edgeAlternatives(operation("getPayment"))).toEqual([
      "bookingCookie+storefrontEdge",
      "customerCookie+storefrontEdge",
      "storefrontEdge",
    ]);
  });

  it("lists 403 HOST_NOT_ALLOWED on every operation that accepts the edge credential (api-changes §2.4)", () => {
    // An edge request whose X-Velexis-Host is unknown or unverified answers 403 HOST_NOT_ALLOWED, whatever the
    // operation, so every operation with a storefrontEdge alternative can answer it.
    const edgeOperations = workingOperations.filter(acceptsEdge);
    expect(edgeOperations.length).toBeGreaterThanOrEqual(63);
    for (const op of edgeOperations) {
      expect([op.operationId, op.spec["x-error-codes"]]).toEqual([
        op.operationId,
        expect.arrayContaining(["HOST_NOT_ALLOWED"]),
      ]);
      expect([op.operationId, "403" in objectAt(op.spec, "responses")]).toEqual([op.operationId, true]);
    }
  });

  it("never combines the edge credential with a key, a bearer token or a console operation", () => {
    for (const op of workingOperations) {
      for (const requirement of securityOf(op)) {
        const schemes = Object.keys(requirement);
        if (
          schemes.some((scheme) => ["storefrontEdge", "customerCookie", "bookingCookie"].includes(scheme))
        ) {
          expect([op.operationId, schemes.includes("storefrontEdge"), isCustomerScope(op)]).toEqual([
            op.operationId,
            true,
            true,
          ]);
          expect([op.operationId, schemes.filter((scheme) => scheme in EDGE_COUNTERPART)]).toEqual([
            op.operationId,
            [],
          ]);
          expect([op.operationId, schemes.includes("staffAuth")]).toEqual([op.operationId, false]);
        }
      }
    }
  });

  it("puts the CSRF header and CSRF_TOKEN_INVALID on every state-changing customer-scope operation, and only there", () => {
    const csrf = objectAt(working, "components", "parameters", "CsrfToken");
    expect(csrf).toMatchObject({
      name: "X-CSRF-Token",
      in: "header",
      required: false,
      schema: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
    });
    let stateChanging = 0;
    for (const op of workingOperations) {
      // Customer-scope operations that take a key (and so have edge alternatives), and the edge-only operations
      // (x-edge-only, OBE-029), which take no key at all: every state-changing request of the edge needs the header.
      const expected =
        ((isCustomerScope(op) && takesKey(op)) || acceptsEdge(op)) && STATE_CHANGING.has(op.method);
      expect([op.operationId, parameterRefsOf(op).includes("CsrfToken")]).toEqual([op.operationId, expected]);
      if (expected) {
        stateChanging += 1;
        expect([op.operationId, op.spec["x-error-codes"]]).toEqual([
          op.operationId,
          expect.arrayContaining(["CSRF_TOKEN_INVALID"]),
        ]);
      }
    }
    expect(stateChanging).toBeGreaterThanOrEqual(32);
  });

  it("documents Set-Cookie on the success responses that open, rotate or clear cookies", () => {
    expect(objectAt(working, "components", "headers", "Set-Cookie")).toMatchObject({
      schema: { type: "string" },
    });
    for (const [operationId, statuses] of Object.entries(COOKIE_RESPONSES)) {
      for (const status of statuses) {
        expect([
          operationId,
          status,
          objectAt(operation(operationId).spec, "responses", status, "headers"),
        ]).toEqual([
          operationId,
          status,
          expect.objectContaining({ "Set-Cookie": { $ref: "#/components/headers/Set-Cookie" } }),
        ]);
      }
    }
  });

  it("answers AuthSessionResult in token mode and AuthSessionInfo in edge mode on signIn, refreshSession and changePassword", () => {
    const tokenBody = responseExample("signIn", "200");
    const edgeBody = responseExample("getSession", "200");
    for (const operationId of ["signIn", "refreshSession", "changePassword"]) {
      const schema = objectAt(
        operation(operationId).spec,
        "responses",
        "200",
        "content",
        "application/json",
        "schema",
      );
      // `anyOf` since FIX-W46-OTA (lead decision (11k) of 2026-11-06): Redocly 2's no-illogical-composition-keywords
      // asks `oneOf` schemas to differ where it can see it, and these two differ inside `session` only. Each body is
      // still exactly one of the two (below), and a body of neither shape fails.
      expect([operationId, schema["anyOf"], schema["oneOf"]]).toEqual([
        operationId,
        [
          { $ref: "#/components/schemas/AuthSessionResult" },
          { $ref: "#/components/schemas/AuthSessionInfo" },
        ],
        undefined,
      ]);
      expect([operationId, checker.check(operationId, { status: 200, body: tokenBody })]).toEqual([
        operationId,
        [],
      ]);
      expect([operationId, checker.check(operationId, { status: 200, body: edgeBody })]).toEqual([
        operationId,
        [],
      ]);
      expect(checker.check(operationId, { status: 200, body: { customer: {}, session: {} } })).not.toEqual(
        [],
      );
    }
    // What `oneOf` said holds for the bodies the API gives: the token body is only an AuthSessionResult, the edge body
    // only an AuthSessionInfo (no `session.accessToken`). Each schema alone, as a probe's 200 response.
    const shapes = ["AuthSessionResult", "AuthSessionInfo"];
    const paths: Json = {};
    for (const name of shapes) {
      paths[`/session-shapes/${name}`] = {
        post: {
          operationId: name,
          responses: {
            "200": {
              description: name,
              content: { "application/json": { schema: { $ref: `#/components/schemas/${name}` } } },
            },
          },
        },
      };
    }
    const shapeChecker = createResponseChecker({ ...working, paths }, { label: "OTA session shapes" });
    const shapesOf = (body: unknown): string[] =>
      shapes.filter((name) => shapeChecker.check(name, { status: 200, body }).length === 0);
    expect(shapesOf(tokenBody)).toEqual(["AuthSessionResult"]);
    expect(shapesOf(edgeBody)).toEqual(["AuthSessionInfo"]);
  });

  it("makes AuthRefreshRequest.refreshToken optional and BookingLookupResult.bookingToken nullable", () => {
    const refresh = objectAt(working, "components", "schemas", "AuthRefreshRequest");
    expect(refresh["required"]).toBeUndefined();
    expect(refresh["additionalProperties"]).toBe(false);
    expect(Object.keys(objectAt(refresh, "properties"))).toEqual(["refreshToken"]);

    const lookup = objectAt(working, "components", "schemas", "BookingLookupResult");
    expect(lookup["required"]).toEqual(expect.arrayContaining(["bookingToken"]));
    expect(objectAt(lookup, "properties", "bookingToken")["type"]).toEqual(["string", "null"]);
    const body = responseExample("lookupBooking", "200");
    expect(checker.check("lookupBooking", { status: 200, body })).toEqual([]);
    expect(
      checker.check("lookupBooking", { status: 200, body: { ...(body as Json), bookingToken: null } }),
    ).toEqual([]);
  });
});

describe("the OTA admin's service credential (api-changes §5)", () => {
  it("defines X-Velexis-Environment as an optional test or live header", () => {
    expect(objectAt(working, "components", "parameters", "VelexisEnvironment")).toMatchObject({
      name: "X-Velexis-Environment",
      in: "header",
      required: false,
      schema: { type: "string", enum: ["test", "live"] },
    });
  });

  it("gives every console operation VelexisEnvironment and the end-user IP and user-agent headers [OBE-009 AC2]", () => {
    const original = frozenOperations.filter(({ spec }) => spec["x-scope"] === "console");
    expect(original).toHaveLength(33);
    for (const op of workingOperations) {
      const refs = parameterRefsOf(op);
      if (op.spec["x-scope"] === "console") {
        expect([op.operationId, refs]).toEqual([
          op.operationId,
          expect.arrayContaining(["VelexisEnvironment", "CustomerEndUserIp", "CustomerEndUserAgent"]),
        ]);
      } else {
        expect([op.operationId, refs.includes("VelexisEnvironment")]).toEqual([op.operationId, false]);
      }
    }
    for (const name of ["CustomerEndUserIp", "CustomerEndUserAgent"]) {
      expect(String(objectAt(working, "components", "parameters", name)["description"])).toContain(
        "service key",
      );
    }
  });

  it("answers 400 VALIDATION_FAILED on every console operation, as the service key's missing headers do", () => {
    // With the service key a missing X-Velexis-Environment or end-user IP answers 400 VALIDATION_FAILED (§5), so
    // every console operation, console.auth.me included, documents a 400 response and lists the code.
    for (const op of workingOperations.filter(({ spec }) => spec["x-scope"] === "console")) {
      expect([op.operationId, op.spec["x-error-codes"]]).toEqual([
        op.operationId,
        expect.arrayContaining(["VALIDATION_FAILED"]),
      ]);
      expect([op.operationId, "400" in objectAt(op.spec, "responses")]).toEqual([op.operationId, true]);
    }
  });

  it("adds environments to ConsoleStaffSession, and the console sign-in example still validates", () => {
    const session = objectAt(working, "components", "schemas", "ConsoleStaffSession");
    expect(session["required"]).toEqual(expect.arrayContaining(["environments"]));
    expect(objectAt(session, "properties", "environments")).toMatchObject({
      type: "array",
      items: { type: "string", enum: ["test", "live"] },
    });
    const body = responseExample("consoleSignIn", "200") as Json;
    expect(body["environments"]).toEqual(["test", "live"]);
    expect(checker.check("consoleSignIn", { status: 200, body })).toEqual([]);
    expect(checker.check("consoleRefreshSession", { status: 200, body })).toEqual([]);
    const { environments, ...withoutEnvironments } = body;
    expect(environments).toBeDefined();
    expect(checker.check("consoleSignIn", { status: 200, body: withoutEnvironments })).not.toEqual([]);
  });
});

describe("error catalogue (api-changes §6)", () => {
  it("puts CSRF_TOKEN_INVALID (403) and NOT_IMPLEMENTED (501) in ErrorCode [OBE-009 AC3]", () => {
    // Compiles only while both codes are members of the generated union.
    const codes: readonly ErrorCode[] = ["CSRF_TOKEN_INVALID", "NOT_IMPLEMENTED"];
    expect(OTA_ERROR_CODES).toEqual(expect.arrayContaining([...codes]));
    expect(codes.map((code) => [code, ERROR_CATALOGUE[code].status, ERROR_CATALOGUE[code].source])).toEqual([
      ["CSRF_TOKEN_INVALID", 403, "ota"],
      ["NOT_IMPLEMENTED", 501, "ota"],
    ]);
    const catalogue = objectAt(working, "x-error-catalogue");
    expect(catalogue["CSRF_TOKEN_INVALID"]).toMatchObject({ status: 403 });
    expect(catalogue["NOT_IMPLEMENTED"]).toMatchObject({ status: 501 });
    // The generated catalogue is the document's (CI also regenerates and diffs it).
    expect([...OTA_ERROR_CODES]).toEqual(Object.keys(catalogue));
  });

  it("[OBE-151] names no supplier in the description of an OTA code, and closeReview's 404 carries order_not_found", () => {
    // The suppliers Velexis connects (Amadeus, PKFare): no default text of a code may name one (plan §4.7, OS-06).
    const supplierName = /amadeus|pkfare/i;
    const catalogue = objectAt(working, "x-error-catalogue");
    const named = Object.entries(catalogue).filter(([, entry]) =>
      supplierName.test(String((entry as { readonly description?: unknown }).description)),
    );
    expect(named.map(([code]) => code)).toEqual([]);
    expect(OTA_ERROR_CODES.filter((code) => supplierName.test(ERROR_CATALOGUE[code].description))).toEqual(
      [],
    );
    // Every code keeps its status: only the words changed.
    expect(
      [
        "SUPPLIER_NOT_CONFIGURED",
        "SUPPLIER_ERROR",
        "SUPPLIER_REJECTED",
        "SUPPLIER_UNAVAILABLE",
        "SUPPLIER_TIMEOUT",
      ].map((code) => [code, (catalogue[code] as { readonly status?: unknown }).status]),
    ).toEqual([
      ["SUPPLIER_NOT_CONFIGURED", 424],
      ["SUPPLIER_ERROR", 502],
      ["SUPPLIER_REJECTED", 422],
      ["SUPPLIER_UNAVAILABLE", 503],
      ["SUPPLIER_TIMEOUT", 504],
    ]);
    const closeReview = Object.values(objectAt(working, "paths"))
      .flatMap((item) => Object.values(item as Record<string, unknown>))
      .find(
        (operation): operation is { readonly description: string } =>
          typeof operation === "object" &&
          operation !== null &&
          (operation as { readonly operationId?: unknown }).operationId === "consoleCloseBookingReview",
      );
    const words = (closeReview?.description ?? "").replace(/\s+/g, " ");
    expect(words).toContain("`details.reason = order_not_found` for every supply source");
    expect(words).toContain("`error.supplier` only for an OTA's own source");
  });
});

describe("vendor extensions (api-changes §1)", () => {
  it("documents x-edge-only, x-internal, x-sdk-exclude, x-milestone and x-permission in info.description", () => {
    const description = String(objectAt(working, "info")["description"]);
    for (const extension of [
      "x-edge-only: true",
      "x-internal: true",
      "x-sdk-exclude: true",
      "x-milestone",
      "x-permission",
    ]) {
      expect(description).toContain(`- \`${extension}\` (`);
    }
  });

  it("indexes milestone, edgeOnly and permission of every operation as the document says [OBE-009 AC1]", () => {
    expect(otaOperations.map((entry) => entry.operationId)).toEqual(
      workingOperations.map(({ operationId }) => operationId),
    );
    for (const { operationId, spec } of workingOperations) {
      expect(otaOperations.find((entry) => entry.operationId === operationId)).toMatchObject({
        milestone: spec["x-milestone"] ?? null,
        edgeOnly: spec["x-edge-only"] === true,
        permission: spec["x-permission"] ?? null,
      });
    }
  });
});

// ---- OBE-029: the airline card and the payment account modes (api-changes §3, §4, §6) ------------------------

const AIRLINE_CARD_COMPLETION = "completeCheckoutWithAirlineCard";

/** The error codes of api-changes §3.2's table, by status (`As checkout.complete` rows included). */
const AIRLINE_CARD_ERROR_CODES: Readonly<Record<string, readonly string[]>> = {
  "400": ["VALIDATION_FAILED"],
  "402": ["PAYMENT_DECLINED"],
  "403": ["FEATURE_DISABLED", "SCOPE_NOT_ALLOWED", "PAYMENT_ATTEMPTS_EXCEEDED", "CSRF_TOKEN_INVALID"],
  "409": ["PRICE_CHANGED", "PAYMENT_AMOUNT_MISMATCH", "SOLD_OUT", "CHECKOUT_ALREADY_COMPLETED"],
  "410": ["CHECKOUT_EXPIRED"],
  "422": ["CHECKOUT_INCOMPLETE", "TRAVELER_DATA_INVALID", "CONTACT_DATA_INVALID", "UNPROCESSABLE"],
  "429": ["RATE_LIMITED"],
  "502": ["SUPPLIER_ERROR"],
  "503": ["SUPPLIER_UNAVAILABLE"],
  "504": ["SUPPLIER_TIMEOUT"],
};

/** A Stripe-documented test card (AGENTS.md §8): Luhn-valid Visa 4242 4242 4242 4242. */
const TEST_CARD = {
  brand: "VISA",
  holderName: "Marco Rossi",
  number: "4242424242424242",
  expiryMonth: 12,
  expiryYear: 2030,
  securityCode: "123",
} as const;

/**
 * Checks request bodies against the document: a copy of it whose only operations are one probe per operation of
 * `operationIds`, with that operation's JSON request body schema as the probe's 200 response. The schemas are
 * compiled by the strict Ajv 2020 set-up of @velexis/testing, as the backend's request validation compiles them.
 */
function requestBodyChecker(operationIds: readonly string[]): ResponseChecker {
  const paths: Json = {};
  for (const operationId of operationIds) {
    const schema = objectAt(operation(operationId).spec, "requestBody", "content", "application/json")[
      "schema"
    ];
    paths[`/request-bodies/${operationId}`] = {
      post: {
        operationId,
        responses: {
          "200": { description: "The request body", content: { "application/json": { schema } } },
        },
      },
    };
  }
  return createResponseChecker({ ...working, paths }, { label: "OTA request bodies" });
}

/** The JSON request example of an operation, by its name in `requestBody.content.application/json.examples`. */
function requestExample(operationId: string, name: string): Json {
  const value = objectAt(
    operation(operationId).spec,
    "requestBody",
    "content",
    "application/json",
    "examples",
    name,
  )["value"];
  if (!isObject(value)) {
    throw new Error(`${operationId} has no request example ${name}`);
  }
  return value;
}

/** A named response example of an operation's JSON response (inline `examples.<name>.value`). */
function namedResponseExample(operationId: string, status: string, name: string): Json {
  const value = objectAt(
    operation(operationId).spec,
    "responses",
    status,
    "content",
    "application/json",
    "examples",
    name,
  )["value"];
  if (!isObject(value)) {
    throw new Error(`${operationId} ${status} has no example ${name}`);
  }
  return value;
}

const schemaOf = (name: string): Json => objectAt(working, "components", "schemas", name);

const enumOf = (schema: Json, ...keys: string[]): unknown => objectAt(schema, ...keys)["enum"];

describe("airline-card method and payment account modes (api-changes §3, §4, §6)", () => {
  let requests: ResponseChecker;

  beforeAll(() => {
    requests = requestBodyChecker([AIRLINE_CARD_COMPLETION, "createCheckoutPayment"]);
  });

  it("adds completeCheckoutWithAirlineCard exactly as api-changes §3.2, and the index lists it edge-only [OBE-029 AC1]", () => {
    const op = operation(AIRLINE_CARD_COMPLETION);
    expect([op.method, op.path]).toEqual(["post", "/v1/checkouts/{checkoutId}/airline-card-completion"]);
    expect(op.spec).toMatchObject({
      "x-sdk-method": "checkout.completeWithAirlineCard",
      "x-scope": "customer",
      "x-edge-only": true,
      "x-milestone": "M3",
      tags: ["Checkout"],
    });
    expect(securityOf(op)).toEqual([{ storefrontEdge: [] }, { storefrontEdge: [], customerCookie: [] }]);
    expect(op.spec["x-amadeus"]).toEqual([
      {
        api: "FlightOffersPrice",
        operationId: "quoteAirOffers",
        method: "POST",
        path: "/v1/shopping/flight-offers/pricing",
      },
      {
        api: "FlightCreateOrders",
        operationId: "createFligtOrders",
        method: "POST",
        path: "/v1/booking/flight-orders",
      },
    ]);
    expect(op.spec["x-tenant-tables"]).toEqual([
      "checkouts",
      "checkout_travelers",
      "checkout_contacts",
      "checkout_ancillaries",
      "checkout_remarks",
      "priced_offers",
      "payments",
      "payment_events",
      "bookings",
      "booking_associated_records",
      "booking_travelers",
      "booking_contacts",
      "booking_segments",
      "booking_ancillaries",
      "booking_remarks",
      "booking_tickets",
      "booking_events",
      "booking_access_tokens",
      "storefront_settings",
      "notifications",
      "supplier_requests",
      "idempotency_keys",
    ]);
    // Idempotency-Key is required (the component parameter is), CSRF header on this state-changing edge request.
    expect(parameterRefsOf(op)).toEqual(expect.arrayContaining(["IdempotencyKey", "CsrfToken"]));
    expect(objectAt(working, "components", "parameters", "IdempotencyKey")["required"]).toBe(true);
    expect(objectAt(op.spec, "requestBody")["required"]).toBe(true);
    expect(objectAt(op.spec, "requestBody", "content", "application/json", "schema")).toEqual({
      $ref: "#/components/schemas/AirlineCardCompletionRequest",
    });
    const created = objectAt(op.spec, "responses", "201");
    expect(objectAt(created, "content", "application/json", "schema")).toEqual({
      $ref: "#/components/schemas/CheckoutCompletion",
    });
    expect(objectAt(created, "headers")).toMatchObject({
      "Set-Cookie": { $ref: "#/components/headers/Set-Cookie" },
    });

    // The operations index: the 96 operations of the original design plus this one (97 when OBE-029 lands; later
    // spec tasks add more, so the total itself is not asserted), and this one is edge-only.
    const original = new Set(frozenOperations.map(({ operationId }) => operationId));
    expect(
      otaOperations.filter(
        ({ operationId }) => original.has(operationId) || operationId === AIRLINE_CARD_COMPLETION,
      ),
    ).toHaveLength(97);
    expect(otaOperations.find(({ operationId }) => operationId === AIRLINE_CARD_COMPLETION)).toEqual({
      operationId: AIRLINE_CARD_COMPLETION,
      method: "post",
      path: "/v1/checkouts/{checkoutId}/airline-card-completion",
      sdkMethod: "checkout.completeWithAirlineCard",
      scope: "customer",
      tags: ["Checkout"],
      internal: false,
      milestone: "M3",
      edgeOnly: true,
      permission: null,
    });
  });

  it("lets only the storefront edge call an x-edge-only operation: never a key-only (sk_) or bearer alternative [OBE-029 AC1]", () => {
    const edgeOnly = workingOperations.filter(({ spec }) => spec["x-edge-only"] === true);
    expect(edgeOnly.map(({ operationId }) => operationId)).toEqual(
      expect.arrayContaining([AIRLINE_CARD_COMPLETION]),
    );
    for (const op of edgeOnly) {
      expect([op.operationId, op.spec["x-scope"]]).toEqual([op.operationId, "customer"]);
      expect([op.operationId, securityOf(op).length > 0]).toEqual([op.operationId, true]);
      for (const requirement of securityOf(op)) {
        const schemes = Object.keys(requirement).sort();
        // Every alternative is the edge credential, alone or with a session cookie; none takes X-Api-Key (so no
        // `{apiKey: []}` entry a secret key could satisfy alone), a bearer token or a staff token.
        expect([op.operationId, schemes.includes("storefrontEdge")]).toEqual([op.operationId, true]);
        expect([
          op.operationId,
          schemes.filter((scheme) =>
            ["apiKey", "customerAuth", "bookingToken", "staffAuth"].includes(scheme),
          ),
        ]).toEqual([op.operationId, []]);
      }
      // Keys and the service key that reach it anyway get 403 SCOPE_NOT_ALLOWED (api-changes §1).
      expect([op.operationId, op.spec["x-error-codes"]]).toEqual([
        op.operationId,
        expect.arrayContaining(["SCOPE_NOT_ALLOWED"]),
      ]);
    }
    expect(otaOperations.filter(({ edgeOnly: flag }) => flag).map(({ operationId }) => operationId)).toEqual(
      edgeOnly.map(({ operationId }) => operationId),
    );
  });

  it("lists the error codes of api-changes §3.2, each answered with a documented status [OBE-029 AC1]", () => {
    const op = operation(AIRLINE_CARD_COMPLETION);
    const codes = op.spec["x-error-codes"] as string[];
    expect(codes).toEqual(expect.arrayContaining(Object.values(AIRLINE_CARD_ERROR_CODES).flat()));
    expect(new Set(codes).size).toBe(codes.length);
    const responses = objectAt(op.spec, "responses");
    for (const code of codes) {
      const entry = ERROR_CATALOGUE[code as ErrorCode] as (typeof ERROR_CATALOGUE)[ErrorCode] | undefined;
      expect([code, entry?.source]).toEqual([code, "ota"]);
      expect([code, String(entry?.status) in responses]).toEqual([code, true]);
    }
    for (const [status, statusCodes] of Object.entries(AIRLINE_CARD_ERROR_CODES)) {
      for (const code of statusCodes) {
        expect([code, ERROR_CATALOGUE[code as ErrorCode].status]).toEqual([code, Number(status)]);
      }
    }
    // The 403 and 504 responses of this route, and their examples, which validate as error envelopes.
    expect(responses["403"]).toEqual({ $ref: "#/components/responses/AirlineCardForbidden" });
    expect(responses["504"]).toEqual({ $ref: "#/components/responses/AirlineCardSupplierTimeout" });
    const forbidden = objectAt(working, "components", "responses", "AirlineCardForbidden");
    const examples = objectAt(forbidden, "content", "application/json", "examples");
    expect(Object.keys(examples)).toEqual(
      expect.arrayContaining(["SCOPE_NOT_ALLOWED", "FEATURE_DISABLED", "PAYMENT_ATTEMPTS_EXCEEDED"]),
    );
    for (const [name, example] of Object.entries(examples)) {
      const body = objectAt(example, "value");
      expect([name, objectAt(body, "error")["code"]]).toEqual([name, name]);
      expect([name, checker.check(AIRLINE_CARD_COMPLETION, { status: 403, body })]).toEqual([name, []]);
    }
    expect(objectAt(examples, "FEATURE_DISABLED", "value", "error", "details")).toEqual({
      feature: "airlineCard",
    });
    // 504: the order may exist. A guest's booking token goes into the `__Host-vx_bt` cookie, which the storefront
    // needs to poll bookings.getTicketingStatus, and never into the body (no token readable by browser JavaScript).
    const timeout = objectAt(working, "components", "responses", "AirlineCardSupplierTimeout");
    expect(objectAt(timeout, "headers")).toMatchObject({
      "Set-Cookie": { $ref: "#/components/headers/Set-Cookie" },
    });
    const timeoutBody = objectAt(
      timeout,
      "content",
      "application/json",
      "examples",
      "SUPPLIER_TIMEOUT",
      "value",
    );
    expect(checker.check(AIRLINE_CARD_COMPLETION, { status: 504, body: timeoutBody })).toEqual([]);
    expect(objectAt(timeoutBody, "error", "details")).toEqual({
      bookingId: expect.stringMatching(/^bkg_/),
      replayed: false,
    });
  });

  it("defines AirlineCardCompletionRequest with x-sensitive on card, and validates bodies by it [OBE-029 AC2]", () => {
    const schema = schemaOf("AirlineCardCompletionRequest");
    expect(schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["paymentId", "expectedTotal", "card"],
    });
    expect(objectAt(schema, "properties", "paymentId")).toMatchObject({
      type: "string",
      pattern: "^pay_[0-9A-Za-z]{16,40}$",
    });
    expect(objectAt(schema, "properties", "expectedTotal")).toMatchObject({
      $ref: "#/components/schemas/Money",
    });
    const card = objectAt(schema, "properties", "card");
    expect(card).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["brand", "holderName", "number", "expiryMonth", "expiryYear", "securityCode"],
      "x-sensitive": true,
    });
    expect(objectAt(card, "properties")).toMatchObject({
      brand: { $ref: "#/components/schemas/AmadeusPaymentBrand" },
      holderName: { type: "string", minLength: 2, maxLength: 64, pattern: "^[A-Za-z .'-]+$" },
      number: { type: "string", pattern: "^[0-9]{12,19}$" },
      expiryMonth: { type: "integer", minimum: 1, maximum: 12 },
      expiryYear: { type: "integer", minimum: 2026, maximum: 2099 },
      securityCode: { type: "string", pattern: "^[0-9]{3,4}$" },
    });
    // `x-sensitive` marks only the card (documented in info.description).
    const sensitive = Object.keys(objectAt(working, "components", "schemas")).filter((name) =>
      JSON.stringify(schemaOf(name)).includes('"x-sensitive"'),
    );
    expect(sensitive).toEqual(["AirlineCardCompletionRequest"]);
    expect(String(objectAt(working, "info")["description"])).toContain("- `x-sensitive: true` (");

    // The generated types carry the body (this assignment compiles only while they do).
    const typed: components["schemas"]["AirlineCardCompletionRequest"] = {
      paymentId: "pay_01JA4CF6M3Q6T9W2Z5C8F1H4K7",
      expectedTotal: { amount: "1361.06", currency: "EUR" },
      card: { ...TEST_CARD },
    };
    const viaOperation: operations[typeof AIRLINE_CARD_COMPLETION]["requestBody"]["content"]["application/json"] =
      typed;
    expect(requestExample(AIRLINE_CARD_COMPLETION, "visa")).toEqual(viaOperation);

    const check = (body: unknown) => requests.check(AIRLINE_CARD_COMPLETION, { status: 200, body });
    const paths = (body: unknown) => check(body).map(({ path, keyword }) => `${path} ${keyword}`);
    expect(check(typed)).toEqual([]);
    expect(paths({ ...typed, card: { ...TEST_CARD, number: "4242 4242 4242 4242" } })).toEqual([
      "/card/number pattern",
    ]);
    expect(paths({ ...typed, card: { ...TEST_CARD, expiryMonth: 13 } })).toEqual([
      "/card/expiryMonth maximum",
    ]);
    expect(paths({ ...typed, card: { ...TEST_CARD, securityCode: "12345" } })).toEqual([
      "/card/securityCode pattern",
    ]);
    expect(paths({ ...typed, card: { ...TEST_CARD, brand: "DISCOVER" } })).toEqual(["/card/brand enum"]);
    expect(paths({ ...typed, card: { ...TEST_CARD, expiry: "12/30" } })).toEqual([
      "/card/expiry additionalProperties",
    ]);
    const { securityCode, ...withoutCode } = TEST_CARD;
    expect(securityCode).toBe("123");
    expect(paths({ ...typed, card: withoutCode })).toEqual(["/card/securityCode required"]);
    expect(paths({ ...typed, savePaymentMethod: true })).toEqual(["/savePaymentMethod additionalProperties"]);
    // Problems name the field and the keyword, never the rejected value.
    const problems = JSON.stringify(check({ ...typed, card: { ...TEST_CARD, number: "4242x4242x4242" } }));
    expect(problems).not.toContain("4242x4242x4242");
  });

  it("adds airline_card to the payment enums and keeps the provider fields null on airline payments (api-changes §3.1)", () => {
    expect(enumOf(schemaOf("PaymentCreateRequest"), "properties", "method")).toEqual([
      "card",
      "apple_pay",
      "google_pay",
      "paypal",
      "airline_card",
    ]);
    expect(enumOf(schemaOf("Payment"), "properties", "method")).toEqual(
      expect.arrayContaining(["card", "bank_transfer", "agency_credit", "cash", "airline_card"]),
    );
    expect(enumOf(schemaOf("Payment"), "properties", "provider")).toEqual(
      expect.arrayContaining(["stripe", "manual", "airline"]),
    );
    expect(enumOf(schemaOf("PaymentNextAction"), "properties", "type")).toEqual([
      "confirm_with_provider_sdk",
      "redirect",
      "wait",
      "none",
      "airline_card_form",
    ]);
    for (const field of ["clientSecret", "providerPublicKey", "providerPaymentId"]) {
      expect([field, String(objectAt(schemaOf("Payment"), "properties", field)["description"])]).toEqual([
        field,
        expect.stringContaining("Always null for airline payments."),
      ]);
    }
    const method: components["schemas"]["Payment"]["method"] = "airline_card";
    const provider: components["schemas"]["Payment"]["provider"] = "airline";
    const nextAction: components["schemas"]["PaymentNextAction"]["type"] = "airline_card_form";
    expect([method, provider, nextAction]).toEqual(["airline_card", "airline", "airline_card_form"]);

    // createPayment {method: airline_card}: refused to key callers, and `provider` must be absent.
    expect(operation("createCheckoutPayment").spec["x-error-codes"]).toEqual(
      expect.arrayContaining(["FEATURE_DISABLED", "SCOPE_NOT_ALLOWED"]),
    );
    const airline = requestExample("createCheckoutPayment", "airlineCard");
    expect(airline).toEqual({ method: "airline_card", termsAccepted: true });
    const create = (body: unknown) =>
      requests
        .check("createCheckoutPayment", { status: 200, body })
        .map(({ path, keyword }) => `${path} ${keyword}`);
    expect(create(airline)).toEqual([]);
    expect(create({ ...airline, provider: "stripe" })).toEqual(["/provider false schema", " if"]);
    expect(create(requestExample("createCheckoutPayment", "paypal"))).toEqual([]);
    expect(create({ method: "card", provider: "stripe", termsAccepted: true })).toEqual([]);

    // The airline payment as createPayment returns it, and as the completed booking holds it.
    const created = namedResponseExample("createCheckoutPayment", "201", "airlineCard");
    expect(created).toMatchObject({
      provider: "airline",
      method: "airline_card",
      status: "requires_payment_method",
      captureMethod: "automatic",
      clientSecret: null,
      providerPublicKey: null,
      providerPaymentId: null,
      nextAction: { type: "airline_card_form" },
    });
    expect(checker.check("createCheckoutPayment", { status: 201, body: created })).toEqual([]);
    const completion = namedResponseExample(AIRLINE_CARD_COMPLETION, "201", "guestTicketed");
    expect(checker.check(AIRLINE_CARD_COMPLETION, { status: 201, body: completion })).toEqual([]);
    expect(completion).toMatchObject({ bookingToken: null, bookingTokenExpiresAt: null });
    const booking = objectAt(completion, "booking");
    expect(booking["status"]).toBe("ticketed");
    const [payment] = booking["payments"] as Json[];
    expect(payment).toMatchObject({
      id: created["id"],
      provider: "airline",
      method: "airline_card",
      status: "captured",
      clientSecret: null,
      providerPublicKey: null,
      providerPaymentId: null,
      card: { brand: "VISA", last4: "4242", expMonth: null, expYear: null },
    });
    // The amount the airline charges is the payment's amount: what the completion request confirmed.
    expect(objectAt(payment, "amount")).toEqual(
      requestExample(AIRLINE_CARD_COMPLETION, "visa")["expectedTotal"],
    );
    // No card field of the request (number, security code, holder, expiry) is echoed anywhere in the answer.
    const answer = JSON.stringify(completion);
    for (const value of [
      TEST_CARD.number,
      TEST_CARD.holderName,
      "securityCode",
      "holderName",
      "expiryYear",
    ]) {
      expect([value, answer.includes(value)]).toEqual([value, false]);
    }
  });

  it("adds the payment account modes and the airline card to StorefrontPaymentConfig (api-changes §4) [OBE-029 AC2]", () => {
    const config = schemaOf("StorefrontPaymentConfig");
    expect(config["required"]).toEqual(
      expect.arrayContaining(["accountMode", "merchantName", "statementDescriptor", "airlineCard"]),
    );
    expect(objectAt(config, "properties", "accountMode")).toMatchObject({
      type: "string",
      enum: ["velexis", "connect_standard", "api_keys"],
    });
    expect(objectAt(config, "properties", "merchantName")).toMatchObject({ type: "string" });
    expect(objectAt(config, "properties", "statementDescriptor")).toMatchObject({ type: ["string", "null"] });
    expect(objectAt(config, "properties", "airlineCard")["anyOf"]).toEqual([
      { $ref: "#/components/schemas/StorefrontAirlineCard" },
      { type: "null" },
    ]);
    expect(enumOf(config, "properties", "supportedMethods", "items")).toEqual([
      "card",
      "apple_pay",
      "google_pay",
      "paypal",
      "airline_card",
    ]);
    expect(String(objectAt(config, "properties", "publishableKey")["description"])).toContain("api_keys");
    expect(String(objectAt(config, "properties", "accountId")["description"])).toContain("connect_standard");
    expect(schemaOf("StorefrontAirlineCard")).toMatchObject({
      required: ["enabled", "cardBrands", "chargedBy", "notice"],
      properties: {
        enabled: { type: "boolean" },
        cardBrands: { type: "array", items: { $ref: "#/components/schemas/StorefrontCardBrand" } },
        chargedBy: { type: "string", enum: ["airline"] },
        notice: { type: "string" },
      },
    });

    // The generated types carry the new fields (this compiles only while they do).
    const mode: components["schemas"]["StorefrontPaymentConfig"]["accountMode"] = "velexis";
    const airlineCard: components["schemas"]["StorefrontPaymentConfig"]["airlineCard"] = {
      enabled: true,
      cardBrands: [{ amadeus: "VISA", psp: "visa", label: "Visa" }],
      chargedBy: "airline",
      notice: "The airline charges your card. The price is the airline's price.",
    };

    // The document's example (a key caller, connect_standard) and an edge answer in velexis mode both validate.
    const keyCaller = responseExample("getStorefront", "200") as Json;
    expect(objectAt(keyCaller, "payment")).toMatchObject({
      accountMode: "connect_standard",
      accountId: expect.stringMatching(/^acct_/),
      statementDescriptor: null,
      airlineCard: null,
    });
    expect(checker.check("getStorefront", { status: 200, body: keyCaller })).toEqual([]);
    const edgePayment = {
      ...objectAt(keyCaller, "payment"),
      accountMode: mode,
      accountId: null,
      merchantName: "Velexis on behalf of Acme Travel",
      statementDescriptor: "ACME TRAVEL",
      supportedMethods: ["card", "airline_card"],
      airlineCard,
    };
    const storefront = (payment: Json) =>
      checker
        .check("getStorefront", { status: 200, body: { ...keyCaller, payment } })
        .map(({ path, keyword }) => `${path} ${keyword}`);
    expect(storefront(edgePayment)).toEqual([]);
    expect(storefront({ ...edgePayment, accountMode: "stripe_direct" })).toEqual([
      "/payment/accountMode enum",
    ]);
    expect(storefront({ ...edgePayment, airlineCard: { ...airlineCard, chargedBy: "ota" } })).toEqual(
      expect.arrayContaining(["/payment/airlineCard/chargedBy enum"]),
    );
    const { merchantName, ...withoutMerchant } = edgePayment;
    expect(merchantName).toBe("Velexis on behalf of Acme Travel");
    expect(storefront(withoutMerchant)).toEqual(["/payment/merchantName required"]);
  });

  it("puts PAYMENT_ATTEMPTS_EXCEEDED (403) in the catalogue and in ErrorCode [OBE-029 AC1]", () => {
    // Compiles only while the code is a member of the generated union.
    const code: ErrorCode = "PAYMENT_ATTEMPTS_EXCEEDED";
    expect(ERROR_CATALOGUE[code]).toMatchObject({ status: 403, source: "ota" });
    expect(OTA_ERROR_CODES).toContain(code);
    expect(objectAt(working, "x-error-catalogue", code)).toEqual({
      status: 403,
      description:
        "Too many airline-card attempts on this checkout; start a new checkout or use another method.",
    });
    expect(ERROR_CATALOGUE[code].description).toBe(
      "Too many airline-card attempts on this checkout; start a new checkout or use another method.",
    );
  });
});

// ---- OBE-039: the webhook receiver of the Velexis Stripe account (api-changes part 2 §5, OADR-0010 point 4) ------

const VELEXIS_WEBHOOK = "receiveStripeVelexisWebhook";

describe("receiveStripeVelexisWebhook (api-changes-console-and-internal §5)", () => {
  it("documents POST /webhooks/stripe/velexis/{environment}: tag Internal, x-internal, x-milestone M3, no x-sdk-method, no credential [OBE-039]", () => {
    const op = operation(VELEXIS_WEBHOOK);
    expect([op.method, op.path]).toEqual(["post", "/webhooks/stripe/velexis/{environment}"]);
    expect(op.spec["tags"]).toEqual(["Internal"]);
    expect(op.spec["x-internal"]).toBe(true);
    expect(op.spec["x-milestone"]).toBe("M3");
    expect(op.spec).not.toHaveProperty("x-sdk-method");
    expect(op.spec).not.toHaveProperty("x-sdk-exclude");
    expect(op.spec).not.toHaveProperty("x-edge-only");
    expect(op.spec).not.toHaveProperty("x-permission");
    // Stripe sends no credential: no API key, edge credential, token or cookie alternative (the caller guard's
    // @WebhookRoute lets it through anonymous, and the receiver checks the signature itself).
    expect(op.spec["security"]).toEqual([]);
    expect(op.spec["x-scope"]).toBe("internal");
    expect(op.spec["x-tenant-tables"]).toEqual(["payments", "payment_events"]);
    expect(op.spec["x-platform-tables"]).toEqual(["tenants"]);
    // The operations index carries it for route parity, without an SDK method.
    const indexed = otaOperations.find((entry) => entry.operationId === VELEXIS_WEBHOOK);
    expect(indexed).toEqual({
      operationId: VELEXIS_WEBHOOK,
      method: "post",
      path: "/webhooks/stripe/velexis/{environment}",
      sdkMethod: null,
      scope: "internal",
      tags: ["Internal"],
      internal: true,
      milestone: "M3",
      edgeOnly: false,
      permission: null,
    } satisfies ApiOperation<string>);
  });

  it("takes the environment as test or live, requires Stripe-Signature and documents the Stripe event body [OBE-039]", () => {
    const op = operation(VELEXIS_WEBHOOK);
    const parameters = (op.spec["parameters"] as Json[]).map((parameter) => ({
      name: parameter["name"],
      in: parameter["in"],
      required: parameter["required"],
      schema: parameter["schema"],
    }));
    expect(parameters).toEqual([
      { name: "environment", in: "path", required: true, schema: { type: "string", enum: ["test", "live"] } },
      {
        name: "Stripe-Signature",
        in: "header",
        required: true,
        schema: { type: "string", minLength: 1, maxLength: 2048 },
      },
    ]);
    // Compiles only while the generated types say so.
    type Parameters = operations["receiveStripeVelexisWebhook"]["parameters"];
    const environments: Parameters["path"]["environment"][] = ["test", "live"];
    const header: Parameters["header"] = { "Stripe-Signature": "t=1,v1=00" };
    expect([environments, Object.keys(header)]).toEqual([["test", "live"], ["Stripe-Signature"]]);
    const body = objectAt(op.spec, "requestBody");
    expect(body["required"]).toBe(true);
    expect(objectAt(body, "content", "application/json", "schema")).toEqual({
      $ref: "#/components/schemas/StripeWebhookEvent",
    });
    const event = objectAt(working, "components", "schemas", "StripeWebhookEvent");
    expect(event["required"]).toEqual(["id", "object", "type", "livemode", "data"]);
    const stripeEvent: components["schemas"]["StripeWebhookEvent"] = {
      id: "evt_example",
      object: "event",
      type: "charge.refunded",
      livemode: false,
      data: { object: { id: "ch_example" } },
    };
    expect(stripeEvent.object).toBe("event");
  });

  it("answers 200 with an acknowledgement, 400, 401, 403, 500 and 503, and lists exactly those error codes [OBE-039]", () => {
    const op = operation(VELEXIS_WEBHOOK);
    // 401 and 403 since OBE-095: the refusals of a credential sent anyway (OTA-SR-05).
    expect(Object.keys(objectAt(op.spec, "responses")).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "500",
      "503",
    ]);
    expect(op.spec["x-error-codes"]).toEqual([
      "VALIDATION_FAILED",
      "INVALID_REQUEST",
      "INVALID_API_KEY",
      "ORIGIN_NOT_ALLOWED",
      "SCOPE_NOT_ALLOWED",
      "TENANT_SUSPENDED",
      "HOST_NOT_ALLOWED",
      "INTERNAL_ERROR",
      "SERVICE_UNAVAILABLE",
    ]);
    for (const code of op.spec["x-error-codes"] as ErrorCode[]) {
      const status = String(ERROR_CATALOGUE[code].status);
      expect([code, status in objectAt(op.spec, "responses")]).toEqual([code, true]);
    }
    expect(responseExample(VELEXIS_WEBHOOK, "200")).toEqual({ received: true });
    expect(checker.check(VELEXIS_WEBHOOK, { status: 200, body: { received: true } })).toEqual([]);
    expect(checker.check(VELEXIS_WEBHOOK, { status: 200, body: { received: false } })).not.toEqual([]);
    const signatureRefused = {
      error: {
        code: "INVALID_REQUEST",
        message: "The Stripe signature of the request is not valid.",
        status: 400,
        requestId: "req_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
        details: { reason: "signature_invalid" },
      },
    };
    expect(checker.check(VELEXIS_WEBHOOK, { status: 400, body: signatureRefused })).toEqual([]);
  });

  it("adds the Internal tag with a description and a tag group of its own [OBE-039]", () => {
    const tags = working["tags"] as Json[];
    const internal = tags.find((tag) => tag["name"] === "Internal");
    expect(typeof internal?.["description"]).toBe("string");
    const groups = working["x-tagGroups"] as Json[];
    expect(groups.find((group) => group["name"] === "Internal")?.["tags"]).toEqual(["Internal"]);
  });
});

// ---- FIX-W23-STAFF: the console auth operations as the ADRs and the code have them (ADR-0003, ADR-0008, OADR-0011,
// PADR-0007, PADR-0008) ---------------------------------------------------------------------------------------------

const CONSOLE_AUTH = ["consoleSignIn", "consoleRefreshSession", "consoleSignOut", "consoleGetMe"] as const;

/** The description of an operation, folded onto one line. */
const descriptionOf = (operationId: string): string =>
  String(operation(operationId).spec["description"]).replace(/\s+/g, " ");

/** What the original descriptions said the OTA backend writes to the platform tables (ADR-0003 forbids it). */
const PLATFORM_WRITES = [
  "Inserts `platform.account_sessions`",
  "`platform.account_sessions.revoked_at`",
  "`platform.account_sessions.rotated_at`",
  "updates `accounts.last_login_at`",
  "sets `tenant_memberships.last_active_at`",
  "Updates `tenant_memberships.last_active_at`",
];

describe("console auth (FIX-W23-STAFF)", () => {
  it("describes no platform write, the staff token's claims without an environment, and staff.sign_in [FIX-W23-STAFF AC1]", () => {
    for (const operationId of CONSOLE_AUTH) {
      const text = descriptionOf(operationId);
      expect([operationId, PLATFORM_WRITES.filter((phrase) => text.includes(phrase))]).toEqual([
        operationId,
        [],
      ]);
      expect([operationId, text.toLowerCase().includes("no platform table is written")]).toEqual([
        operationId,
        true,
      ]);
    }
    const signIn = descriptionOf("consoleSignIn");
    for (const claim of ["`typ` (`staff`)", "`sub` (`stf_…`", "`tid`", "`roles`", "`sid`"]) {
      expect([claim, signIn.includes(claim)]).toEqual([claim, true]);
    }
    // The environment is chosen per request (OADR-0011 point 5); the original `acc`, `ten` and `env` claims are gone.
    expect(signIn).toContain("It carries no environment");
    expect(signIn).not.toMatch(/`(acc|ten|env)`/);
    expect(signIn).toContain("`action = staff.sign_in`");
    expect(signIn).not.toContain("auth.sign_in");
  });

  it("names the revocation keys of OADR-0011 and the sign-out order of the code [FIX-W23-STAFF AC1]", () => {
    const keys = [
      "staffdeny:<familyId>",
      "staffdeny:acct:<accountId>",
      "staffdeny:tenant:<tenantId>",
      "staffdeny:member:<staffId>",
    ];
    for (const operationId of ["consoleRefreshSession", "consoleGetMe"]) {
      const text = descriptionOf(operationId);
      expect([operationId, keys.filter((key) => !text.includes(key))]).toEqual([operationId, []]);
    }
    const signOut = descriptionOf("consoleSignOut");
    const accessToken = signOut.indexOf("the session of the staff access token");
    const refreshToken = signOut.indexOf("the session that issued the body's `refreshToken`");
    const ended = signOut.indexOf("the session of a valid access token whose session has already ended");
    expect(accessToken).toBeGreaterThan(-1);
    expect(refreshToken).toBeGreaterThan(accessToken);
    expect(ended).toBeGreaterThan(refreshToken);
    expect(signOut).toContain("`staffdeny:member:<staffId>`");
  });

  it("describes the tenant writes and the role change as the code has them [FIX-W23-STAFF AC1]", () => {
    // The required Idempotency-Key stores the rotated pair in the tenant's idempotency_keys (idempotency.service.ts).
    const refresh = descriptionOf("consoleRefreshSession");
    expect(refresh).toContain("`idempotency_keys`, the only tenant table written");
    expect(refresh).not.toContain("no tenant table");
    // Only the sign-in writes a staff_actions row; the sign-out writes none (staff-auth.service.ts).
    expect(descriptionOf("consoleSignOut")).not.toContain("staff_actions");
    // The staff guard ends a session whose role changed (staff-sessions.ts `role_changed`): no new environments then.
    const environments = String(
      objectAt(working, "components", "schemas", "ConsoleStaffProfile", "properties", "environments")[
        "description"
      ],
    ).replace(/\s+/g, " ");
    expect(environments).not.toContain("a role change or the OTA going live shows");
    expect(environments).toContain("a role change ends the session instead (`401 UNAUTHENTICATED`");
  });

  it("lists TOKEN_EXPIRED on consoleSignOut, which answers it to an expired access token alone [FIX-W23-STAFF AC1]", () => {
    const signOut = operation("consoleSignOut");
    expect(signOut.spec["x-error-codes"]).toContain("TOKEN_EXPIRED");
    expect(ERROR_CATALOGUE.TOKEN_EXPIRED.status).toBe(401);
    expect(objectAt(signOut.spec, "responses")["401"]).toBeDefined();
    expect(descriptionOf("consoleSignOut")).toContain("`401 TOKEN_EXPIRED`");
  });

  it("adds MFA_REQUIRED (403) to the catalogue and to consoleSignIn, with an example that validates [FIX-W23-STAFF AC2]", () => {
    // Compiles only while the code is a member of the generated union.
    const code: ErrorCode = "MFA_REQUIRED";
    // The platform document has the code with the same status (PADR-0008); a code of both keeps the OTA entry.
    expect(ERROR_CATALOGUE[code]).toMatchObject({ status: 403, source: "ota" });
    expect(OTA_ERROR_CODES).toContain(code);
    expect(objectAt(working, "x-error-catalogue", code)["status"]).toBe(403);
    expect(operation("consoleSignIn").spec["x-error-codes"]).toContain(code);
    expect(descriptionOf("consoleSignIn")).toContain("`403 MFA_REQUIRED`");
    const forbidden = objectAt(working, "components", "responses", "ConsoleForbidden");
    expect(String(forbidden["description"])).toContain("MFA_REQUIRED");
    const example = objectAt(forbidden, "content", "application/json", "examples", code)["value"];
    expect(objectAt(example, "error")).toMatchObject({ code, status: 403 });
    expect(checker.check("consoleSignIn", { status: 403, body: example })).toEqual([]);
  });
});

/** The needs-attention filters OBE-061 adds to consoleListBookings (api-changes-console-and-internal.md §7). */
const NEEDS_ATTENTION_FILTERS = ["reconcileOutcome", "cancellationRequested", "hasScheduleChange"];

type ConsoleListBookingsQuery = NonNullable<operations["consoleListBookings"]["parameters"]["query"]>;

describe("console.bookings.list: the needs-attention filters (api-changes-console-and-internal §7)", () => {
  it("adds reconcileOutcome, cancellationRequested and hasScheduleChange as optional query parameters, keeping every original one [OBE-061]", () => {
    const list = operation("consoleListBookings");
    const parameters = (list.spec["parameters"] as Json[] | undefined) ?? [];
    const byName = new Map(parameters.map((parameter) => [parameter["name"], parameter]));
    expect(byName.get("reconcileOutcome")).toMatchObject({
      in: "query",
      required: false,
      style: "form",
      explode: false,
      schema: {
        type: "array",
        uniqueItems: true,
        items: { type: "string", enum: ["found", "not_found", "manual_review"] },
      },
    });
    for (const name of ["cancellationRequested", "hasScheduleChange"]) {
      expect([name, byName.get(name)]).toMatchObject([
        name,
        { in: "query", required: false, schema: { type: "boolean" } },
      ]);
    }
    // Additive: the frozen design has none of them, and each of its parameters is still there as it was.
    const original = frozenOperations.find(({ operationId }) => operationId === "consoleListBookings");
    const originalParameters = (original?.spec["parameters"] as Json[] | undefined) ?? [];
    expect(originalParameters.length).toBeGreaterThan(0);
    expect(
      originalParameters.filter((parameter) => NEEDS_ATTENTION_FILTERS.includes(String(parameter["name"]))),
    ).toEqual([]);
    for (const parameter of originalParameters) {
      expect(parameters).toContainEqual(parameter);
    }
    // The cancellation and schedule-change filters read booking_events; the description names the five views.
    expect(list.spec["x-tenant-tables"]).toContain("booking_events");
    const description = descriptionOf("consoleListBookings");
    expect(description).toContain("**Needs attention**");
    for (const name of NEEDS_ATTENTION_FILTERS) {
      expect([name, description.includes(`\`${name}=`)]).toEqual([name, true]);
    }
    // Compiles only while the generated query type has the three filters with these types.
    const query: Pick<
      ConsoleListBookingsQuery,
      "reconcileOutcome" | "cancellationRequested" | "hasScheduleChange"
    > = { reconcileOutcome: ["manual_review"], cancellationRequested: true, hasScheduleChange: false };
    expect(Object.keys(query)).toEqual(NEEDS_ATTENTION_FILTERS);
  });
});

// ---- OBE-054: the file endpoint of the signed document URLs (api-changes-console-and-internal §5, OADR-0013 point 9) -

const DOWNLOAD_FILE = "downloadFile";

describe("downloadFile and the document download URLs (api-changes-console-and-internal §5)", () => {
  it("documents GET /v1/files/{storageKey}: x-sdk-exclude, no credential, x-milestone M3, no SDK method [OBE-054]", () => {
    const op = operation(DOWNLOAD_FILE);
    expect([op.method, op.path]).toEqual(["get", "/v1/files/{storageKey}"]);
    expect(op.spec["tags"]).toEqual(["Booking documents"]);
    expect(op.spec["x-sdk-exclude"]).toBe(true);
    expect(op.spec["security"]).toEqual([]);
    expect(op.spec["x-milestone"]).toBe("M3");
    expect(op.spec["x-scope"]).toBe("both");
    expect(op.spec).not.toHaveProperty("x-sdk-method");
    expect(op.spec).not.toHaveProperty("x-internal");
    expect(op.spec).not.toHaveProperty("x-edge-only");
    expect(op.spec).not.toHaveProperty("x-permission");
    expect(op.spec["x-amadeus"]).toEqual([]);
    expect(op.spec["x-tenant-tables"]).toEqual(["booking_documents", "bookings"]);
    expect(op.spec["x-platform-tables"]).toEqual(["tenants"]);
    // The operations index carries it for route parity, without an SDK method; the SDK parity check skips it.
    expect(otaOperations.find((entry) => entry.operationId === DOWNLOAD_FILE)).toEqual({
      operationId: DOWNLOAD_FILE,
      method: "get",
      path: "/v1/files/{storageKey}",
      sdkMethod: null,
      scope: "both",
      tags: ["Booking documents"],
      internal: false,
      milestone: "M3",
      edgeOnly: false,
      permission: null,
    } satisfies ApiOperation<string>);
    // The tag says so; the operation is not internal, so it stays in the public reference.
    const tag = (working["tags"] as Json[]).find((entry) => entry["name"] === "Booking documents");
    expect(String(tag?.["description"])).toContain("downloadFile");
  });

  it("takes the storage key with its slashes, and exp and sig as required query parameters [OBE-054]", () => {
    const op = operation(DOWNLOAD_FILE);
    const parameters = (op.spec["parameters"] as Json[]).map((parameter) => ({
      name: parameter["name"],
      in: parameter["in"],
      required: parameter["required"],
      schema: parameter["schema"],
    }));
    expect(parameters).toEqual([
      {
        name: "storageKey",
        in: "path",
        required: true,
        schema: { type: "string", minLength: 1, maxLength: 512 },
      },
      { name: "exp", in: "query", required: true, schema: { type: "integer", minimum: 1 } },
      { name: "sig", in: "query", required: true, schema: { type: "string", minLength: 1, maxLength: 128 } },
    ]);
    // The key is several path segments, sent as signed: the description says so.
    expect(String((op.spec["parameters"] as Json[])[0]?.["description"])).toContain("not percent-encoded");
    // Compiles only while the generated types say so.
    type Parameters = operations["downloadFile"]["parameters"];
    const query: Parameters["query"] = { exp: 1, sig: "x" };
    const path: Parameters["path"] = {
      storageKey: "tenant_acme/documents/bkg_01JA4CG3S8W1Z4C7F0H3L6P9T2/doc_01JA4CG8B6E9H2L5P8S1W4Z7C0.pdf",
    };
    expect([Object.keys(query), Object.keys(path)]).toEqual([["exp", "sig"], ["storageKey"]]);
  });

  it("answers the PDF with its headers, and documents each error code with its status [OBE-054]", () => {
    const op = operation(DOWNLOAD_FILE);
    const responses = objectAt(op.spec, "responses");
    expect(Object.keys(responses).sort()).toEqual(["200", "400", "401", "403", "404", "429", "500", "503"]);
    const ok = objectAt(responses, "200");
    expect(Object.keys(objectAt(ok, "content"))).toEqual(["application/pdf"]);
    expect(Object.keys(objectAt(ok, "headers")).sort()).toEqual([
      "Cache-Control",
      "Content-Disposition",
      "X-Content-Type-Options",
      "X-Request-Id",
    ]);
    expect(responses["403"]).toEqual({ $ref: "#/components/responses/DocumentLinkForbidden" });
    const codes = op.spec["x-error-codes"] as ErrorCode[];
    expect(codes).toEqual(
      expect.arrayContaining([
        "VALIDATION_FAILED",
        "FORBIDDEN",
        "NOT_FOUND",
        "RATE_LIMITED",
        "INTERNAL_ERROR",
        // What the guards answer to a credential sent along (an edge header, a pk_ or sk_ key), as on every route.
        "INVALID_API_KEY",
        "ORIGIN_NOT_ALLOWED",
        "HOST_NOT_ALLOWED",
        "TENANT_SUSPENDED",
        "SCOPE_NOT_ALLOWED",
      ]),
    );
    for (const code of codes) {
      expect([code, String(ERROR_CATALOGUE[code].status) in responses]).toEqual([code, true]);
    }
    // The link refusal's example is the answer of the handler, and it validates.
    const refused = {
      error: {
        code: "FORBIDDEN",
        message: "The download link is not valid or has expired; ask for a new one.",
        status: 403,
        requestId: "req_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
      },
    };
    expect(checker.check(DOWNLOAD_FILE, { status: 403, body: refused })).toEqual([]);
    const examples = objectAt(working, "components", "responses", "DocumentLinkForbidden", "content");
    expect(objectAt(examples, "application/json", "examples", "FORBIDDEN")["value"]).toEqual(refused);
  });

  it("gives DocumentDownloadUrl.url uri-reference: a same-origin path for the edge, an absolute URL for keys [OBE-054 AC2]", () => {
    expect(
      objectAt(working, "components", "schemas", "DocumentDownloadUrl", "properties", "url"),
    ).toMatchObject({
      type: "string",
      format: "uri-reference",
    });
    const download = objectAt(
      operation("getBookingDocumentDownloadUrl").spec,
      "responses",
      "200",
      "content",
      "application/json",
      "examples",
    );
    const urls = Object.values(download).map((example) =>
      String((example as Json & { value: Json }).value["url"]),
    );
    expect(urls).toHaveLength(2);
    expect(urls[0]?.startsWith("/api/v1/files/tenant_acme/documents/")).toBe(true);
    expect(urls[1]?.startsWith("https://api.ota.example.com/v1/files/tenant_acme/documents/")).toBe(true);
    for (const example of Object.values(download)) {
      const body = (example as Json)["value"];
      expect(checker.check("getBookingDocumentDownloadUrl", { status: 200, body })).toEqual([]);
    }
    // The frozen design had an object-storage URL (`format: uri`): the edge's relative path is OADR-0013 point 9's.
    expect(
      objectAt(frozen, "components", "schemas", "DocumentDownloadUrl", "properties", "url")["format"],
    ).toBe("uri");
  });

  it("counts the downloads against the public downloads limit, 120 per minute per IP [OBE-054]", () => {
    expect(rateLimitsOf(DOWNLOAD_FILE)).toEqual(["publicDownloads"]);
    expect(RATE_LIMITS.publicDownloads).toMatchObject({ limit: 120, windowSeconds: 60, by: "ip" });
    expect(RATE_LIMITS.publicDownloads.callers).toContain("anonymous");
  });

  it("serves the three operations: none of them is pending any more [OBE-054]", () => {
    for (const operationId of [DOWNLOAD_FILE, "listBookingDocuments", "getBookingDocumentDownloadUrl"]) {
      expect([operationId, operationId in PENDING_OPERATIONS]).toEqual([operationId, false]);
    }
  });
});

// ---- OBE-075: the M4 totals (api-changes-console-and-internal.md §6), asserted once ------------------------------

/** The groups of §6's table, each with the operations the MVP adds to it. */
type AddedGroup =
  | "airline card"
  | "markup rules, fee rules"
  | "storefront settings"
  | "pages, assets"
  | "templates"
  | "console payments"
  | "public pages"
  | "public asset, file download"
  | "health, webhooks"
  | "console booking review closure"
  | "support interface"
  | "console open cases";

/** The group of §6's table an added operation belongs to, by its `x-sdk-method` (or the extension that replaces it). */
function addedGroup(spec: Json): AddedGroup | "unknown" {
  const method = spec["x-sdk-method"];
  // OBE-196: the tag Support of the platform admin's support caller (x-internal, x-scope support, no SDK method).
  if (Array.isArray(spec["tags"]) && spec["tags"].includes("Support")) {
    return spec["x-internal"] === true && method === undefined ? "support interface" : "unknown";
  }
  if (typeof method !== "string") {
    if (spec["x-sdk-exclude"] === true) {
      return "public asset, file download";
    }
    return spec["x-internal"] === true ? "health, webhooks" : "unknown";
  }
  const groups: ReadonlyArray<readonly [RegExp, AddedGroup]> = [
    [/^checkout\.completeWithAirlineCard$/, "airline card"],
    [/^console\.settings\.(markupRules|feeRules)\./, "markup rules, fee rules"],
    [/^console\.settings\.storefront\./, "storefront settings"],
    [/^console\.settings\.(pages|assets)\./, "pages, assets"],
    [/^console\.settings\.templates\./, "templates"],
    [/^console\.payments\./, "console payments"],
    [/^storefront\.(listPages|getPage)$/, "public pages"],
    [/^console\.bookings\.closeReview$/, "console booking review closure"],
    [/^console\.bookings\.listOpenCases$/, "console open cases"],
  ];
  return groups.find(([pattern]) => pattern.test(method))?.[1] ?? "unknown";
}

describe("the M4 totals (api-changes-console-and-internal §6)", () => {
  // OBE-196 (ruling T: the expected totals change by design): redeemSupportHandoff, the first operation of the tag
  // Support (§9), is the 137th, served with its handler and without an SDK method. OBE-197 (ruling T, the block's note
  // of 2026-12-01): the four support reads of the tag Support are the 138th to 141st, served, without an SDK method.
  // OBE-176 (ruling T: the totals change by design): consoleListOpenCases is the 142nd, served, with the SDK method
  // console.bookings.listOpenCases (the 130th).
  it("[OBE-075 AC2] [OBE-099] [OBE-196] [OBE-197] [OBE-176] counts 142 operations, 130 of them with an x-sdk-method: the 96 of the design and the 46 the MVP and M7 add", () => {
    const hasSdkMethod = ({ spec }: Operation): boolean => typeof spec["x-sdk-method"] === "string";
    const original = new Set(frozenOperations.map(({ operationId }) => operationId));
    const added = workingOperations.filter(({ operationId }) => !original.has(operationId));

    // 135 at the M4 exit; OBE-099 (M6) adds console.bookings.closeReview, OBE-196 (M7) redeemSupportHandoff, OBE-197
    // (M7) the four support reads.
    expect(workingOperations).toHaveLength(142);
    expect(workingOperations.filter(hasSdkMethod)).toHaveLength(130);
    // 96 + 45 operations, 96 + 33 SDK methods: every original operation is still there with its SDK method.
    expect(frozenOperations.filter(hasSdkMethod)).toHaveLength(96);
    for (const { operationId, spec } of frozenOperations) {
      expect([operationId, operation(operationId).spec["x-sdk-method"]]).toEqual([
        operationId,
        spec["x-sdk-method"],
      ]);
    }
    expect(added).toHaveLength(46);
    expect(added.filter(hasSdkMethod)).toHaveLength(34);
    // Each SDK method names one operation (the SDK's parity check maps one method to one operation).
    const methods = workingOperations.filter(hasSdkMethod).map(({ spec }) => String(spec["x-sdk-method"]));
    expect(new Set(methods).size).toBe(130);
    // The twelve without one: the two public plain URLs (x-sdk-exclude), the five internal endpoints and the support
    // interface's redeem and four reads (x-internal).
    const withoutMethod = workingOperations.filter((op) => !hasSdkMethod(op));
    expect(
      withoutMethod
        .map(({ operationId, spec }) => [
          operationId,
          spec["x-sdk-exclude"] === true ? "x-sdk-exclude" : spec["x-internal"] === true ? "x-internal" : "?",
        ])
        .sort(),
    ).toEqual(
      [
        ["getPublicAsset", "x-sdk-exclude"],
        ["downloadFile", "x-sdk-exclude"],
        ["healthLive", "x-internal"],
        ["healthReady", "x-internal"],
        ["receiveStripeVelexisWebhook", "x-internal"],
        ["receiveStripeConnectWebhook", "x-internal"],
        ["receiveStripeConnectionWebhook", "x-internal"],
        ["redeemSupportHandoff", "x-internal"],
        ["getSupportBooking", "x-internal"],
        ["readSupportSupplierOrder", "x-internal"],
        ["listSupportSupplierRequests", "x-internal"],
        ["listSupportQueueSnapshots", "x-internal"],
      ].sort(),
    );
    // The operations index that route parity and the SDK's checks read has the same totals.
    expect(otaOperations).toHaveLength(142);
    expect(otaOperations.filter(({ sdkMethod }) => sdkMethod !== null)).toHaveLength(130);
  });

  it("[OBE-075 AC2] [OBE-099] [OBE-196] [OBE-197] [OBE-176] groups the 46 added operations as §6's table does, by milestone, and keeps 19 operations deferred", () => {
    const original = new Set(frozenOperations.map(({ operationId }) => operationId));
    const added = workingOperations.filter(({ operationId }) => !original.has(operationId));
    const groups: Record<string, number> = {};
    const milestones: Record<string, number> = {};
    for (const { spec } of added) {
      const group = addedGroup(spec);
      groups[group] = (groups[group] ?? 0) + 1;
      milestones[String(spec["x-milestone"])] = (milestones[String(spec["x-milestone"])] ?? 0) + 1;
    }

    expect(groups).toEqual({
      "airline card": 1,
      "markup rules, fee rules": 10,
      "storefront settings": 2,
      "pages, assets": 8,
      templates: 5,
      "console payments": 4,
      "public pages": 2,
      "public asset, file download": 2,
      "health, webhooks": 5,
      "console booking review closure": 1,
      "support interface": 5,
      "console open cases": 1,
    });
    // M3: the airline card, the Velexis webhook and the file download; M4: the 25 settings operations, the 4 console
    // payments and the 3 public ones; M0: health; M5: the two webhooks OBE-090 documented ahead of their handler; M6:
    // OBE-099's review closure; M7: OBE-196's support redeem, OBE-197's four support reads and OBE-176's open cases.
    expect(milestones).toEqual({ M0: 2, M3: 3, M4: 32, M5: 2, M6: 1, M7: 6 });
    const deferred = workingOperations.filter(({ spec }) => spec["x-milestone"] === "deferred");
    expect(deferred).toHaveLength(19);
    // Every deferred operation is one of the design's: the MVP adds none.
    expect(deferred.filter(({ operationId }) => !original.has(operationId))).toEqual([]);
  });
});

// ---- FIX-W39-OTA: storefront.get's 503 (lead decision (2f) of 2026-11-02) ------------------------------------------

describe("getStorefront's 503 SERVICE_UNAVAILABLE (lead decision (2f) of 2026-11-02)", () => {
  /** The error body the platform cache's failed lookup answers (an AppError SERVICE_UNAVAILABLE). */
  const unavailable = {
    error: {
      code: "SERVICE_UNAVAILABLE",
      message: "The service is temporarily unavailable. Try again shortly.",
      status: 503,
      requestId: "req_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
    },
  };

  // Compiling the operation's 503 validator is one-time work: done here, with the document's own budget.
  beforeAll(() => {
    checker.check("getStorefront", { status: 503, body: unavailable });
  }, DOCUMENT_TIMEOUT_MS);

  it("[FIX-W39-OTA AC3] documents 503 as getPublicAsset does: the response, the error code and its sentence", () => {
    const spec = operation("getStorefront").spec;
    expect(objectAt(spec, "responses", "503")).toEqual({
      $ref: "#/components/responses/ServiceUnavailable",
    });
    expect(objectAt(spec, "responses", "503")).toEqual(
      objectAt(operation("getPublicAsset").spec, "responses", "503"),
    );
    const codes = spec["x-error-codes"] as ErrorCode[];
    expect(codes).toContain("SERVICE_UNAVAILABLE");
    // Every listed code is answered with a documented status, the 503 included.
    for (const code of codes) {
      expect([code, String(ERROR_CATALOGUE[code].status) in objectAt(spec, "responses")]).toEqual([
        code,
        true,
      ]);
    }
    const description = descriptionOf("getStorefront");
    expect(description).toContain("`503 SERVICE_UNAVAILABLE` when the platform's rows cannot be read");
    for (const source of ["the tenant guard's lookup", "the platform cache", "fills its cache"]) {
      expect([source, description.includes(source)]).toEqual([source, true]);
    }
    // Compiles only while the generated types list the response.
    const response: keyof operations["getStorefront"]["responses"] = 503;
    expect(response).toBe(503);
  });

  it("[FIX-W39-OTA AC3] validates the error body the API answers, and refuses another status's body as a 503", () => {
    expect(checker.check("getStorefront", { status: 503, body: unavailable })).toEqual([]);
    expect(checker.check("getStorefront", { status: 503, body: { name: "Acme Travel" } })).not.toEqual([]);
  });
});

// ---- FIX-W40-OTA: which host redirects to primaryUrl (lead decision (2j) of 2026-11-03) ----------------------------

describe("StorefrontConfig.domains: only the sub-domain redirects (lead decision (2j) of 2026-11-03)", () => {
  const domainsOf = (document: Json): Json =>
    objectAt(document, "components", "schemas", "StorefrontConfig", "properties", "domains");

  it("[FIX-W40-OTA AC2] says only the sub-domain redirects to primaryUrl and a secondary custom domain never does", () => {
    const description = String(domainsOf(working)["description"]);

    expect(description).toContain(
      "Only the sub-domain (the entry of kind `subdomain`) redirects to `primaryUrl`",
    );
    expect(description).toContain("a secondary custom domain never does");
    expect(description).toContain("lead decision (2j) of 2026-11-03");
    expect(description).toContain("redirects only its sign-in and sign-up pages");
    expect(description).not.toContain("redirect secondary hosts");
  });

  it("[FIX-W40-OTA AC2] changes the description only: the property keeps the frozen original's shape", () => {
    const { description: _working, ...shape } = domainsOf(working);
    const { description: frozenDescription, ...frozenShape } = domainsOf(frozen);

    expect(shape).toEqual(frozenShape);
    // The frozen original keeps its own words: it is never edited.
    expect(String(frozenDescription)).toContain("redirect secondary hosts to `primaryUrl`");
  });
});

// ---- FIX-W41-OTA: the same rule for storefront.resolve (lead decision (2d) of 2026-11-04) ---------------------------

describe("storefront.resolve: only the sub-domain redirects (lead decision (2d) of 2026-11-04)", () => {
  const primaryUrlOf = (document: Json): Json =>
    objectAt(document, "components", "schemas", "StorefrontHostResolution", "properties", "primaryUrl");
  const SUBDOMAIN_ONLY =
    "Only the OTA's platform sub-domain (the `domains` entry of kind `subdomain`) redirects";
  const SECONDARY_NEVER = "A secondary custom domain is served as it is and never redirects";

  it("[FIX-W41-OTA AC1] resolveStorefrontHost says only the sub-domain redirects to primaryUrl, a hosting-key app's sub-domain host included", () => {
    const description = String(operation("resolveStorefrontHost").spec["description"]);

    expect(description).toContain("**Primary domain.**");
    expect(description).toContain(`${SUBDOMAIN_ONLY} to \`primaryUrl\``);
    expect(description).toContain(
      "the hosted storefront redirects its sign-in and sign-up pages that way (OFE-021)",
    );
    expect(description).toContain("a hosting-key app may redirect its sub-domain host to `primaryUrl`");
    expect(description).toContain(SECONDARY_NEVER);
    expect(description).toContain("lead decision (2d) of 2026-11-04");
    expect(description).not.toContain("redirect secondary hosts");
  });

  it("[FIX-W41-OTA AC1] StorefrontHostResolution.primaryUrl says the same and no longer sends secondary hosts there", () => {
    const description = String(primaryUrlOf(working)["description"]);

    expect(description).toContain(`${SUBDOMAIN_ONLY} there, and only while this URL names a custom domain`);
    expect(description).toContain("a hosting-key app may redirect its sub-domain host to it");
    expect(description).toContain(SECONDARY_NEVER);
    expect(description).toContain("lead decision (2d) of 2026-11-04");
    expect(description).not.toContain("redirect secondary hosts");
  });

  it("[FIX-W41-OTA AC1] changes descriptions only: primaryUrl, its schema and the operation's parameters and responses keep the frozen original's shape", () => {
    const { description: _working, ...shape } = primaryUrlOf(working);
    const { description: frozenDescription, ...frozenShape } = primaryUrlOf(frozen);

    expect(shape).toEqual(frozenShape);
    // The rest of StorefrontHostResolution is the frozen original's, word for word.
    const withoutPrimaryUrlWords = (document: Json): Json => {
      const schema = objectAt(document, "components", "schemas", "StorefrontHostResolution");
      const properties = objectAt(schema, "properties");
      const { description: _words, ...primaryUrl } = objectAt(properties, "primaryUrl");
      return { ...schema, properties: { ...properties, primaryUrl } };
    };
    expect(withoutPrimaryUrlWords(working)).toEqual(withoutPrimaryUrlWords(frozen));
    const frozenOperation = frozenOperations.find((found) => found.operationId === "resolveStorefrontHost");
    expect(frozenOperation?.spec["parameters"]).toBeDefined();
    for (const key of ["parameters", "responses"]) {
      expect([key, operation("resolveStorefrontHost").spec[key]]).toEqual([key, frozenOperation?.spec[key]]);
    }
    // The frozen original keeps its own words: it is never edited.
    expect(String(frozenDescription)).toContain("redirect secondary hosts there");
    expect(String(frozenOperation?.spec["description"])).toContain(
      "redirect secondary hosts to `primaryUrl`",
    );
  });
});

describe("the generic refusals of the guards (lead decision (9e) of 2026-11-06)", () => {
  /** The token schemes a session guard (customer, staff) or the booking access guard reads from a request. */
  const TOKEN_SCHEMES = ["customerAuth", "customerCookie", "staffAuth", "bookingToken", "bookingCookie"];

  /**
   * The console operations whose handler checks the membership that the credential in its body names (the portal
   * token's, the refresh token's family's), as staff-auth.service.ts does: they take no staff token.
   */
  const MEMBERSHIP_GRANT_OPERATIONS: ReadonlySet<string> = new Set([
    "consoleSignIn",
    "consoleRefreshSession",
  ]);

  /**
   * The generic codes a request to `op` can meet, by the rules of info.description's **Generic refusals**, which follow
   * the guards' code: the caller guard checks a credential on every route (caller-resolver.ts, api-key.verifier.ts,
   * caller.guard.ts), the scope guard every route bound to an operation, which the health endpoints are not
   * (scope.guard.ts), the tenant, customer, staff and booking access guards a token where the operation reads one, the
   * tenant guard also the service key's console calls without a staff token (tenant.guard.ts, tenant-resolver.ts), and
   * the permission guard a console operation's `x-permission` (permission.guard.ts). Since FIX-W46-OTA (lead decision
   * (11k) of 2026-11-06) also the tenant guard's host check, on every operation it resolves an OTA for (all but the
   * health endpoints, which bind no operation, and `PATH_TENANT_OPERATIONS`, whose path names the OTA), and the staff
   * membership check: the staff guard's on every operation that takes a staff token (`staffRequirementOf`) but those
   * that take an ended session as none (`ENDED_STAFF_SESSION_AS_NONE`: console.auth.signOut), and the sign-in's and the
   * refresh's own (`MEMBERSHIP_GRANT_OPERATIONS`). Since FIX-W47-OTA (lead decision (13f) of 2026-11-10) also the
   * tenant guard's status check (tenant-resolver.ts: an OTA that is not active, for the edge's sub-domain, a key or the
   * service caller's staff credential), on the same operations as its host check.
   */
  function genericCodesOf(op: Operation): string[] {
    const codes = ["VALIDATION_FAILED", "INVALID_REQUEST", "INVALID_API_KEY", "ORIGIN_NOT_ALLOWED"];
    const health = op.path.startsWith("/health/");
    if (!health) {
      codes.push("SCOPE_NOT_ALLOWED");
    }
    const console = op.spec["x-scope"] === "console";
    if (
      console ||
      securityOf(op).some((requirement) => TOKEN_SCHEMES.some((scheme) => scheme in requirement))
    ) {
      codes.push("UNAUTHENTICATED");
    }
    const permission = op.spec["x-permission"];
    if (console && typeof permission === "string" && permission !== "none") {
      codes.push("FORBIDDEN");
    }
    if (!health && !(PATH_TENANT_OPERATIONS as ReadonlySet<string>).has(op.operationId)) {
      codes.push("HOST_NOT_ALLOWED", "TENANT_SUSPENDED");
    }
    const staffToken = staffRequirementOf(op.spec["security"]) !== "none";
    if (
      (staffToken && !ENDED_STAFF_SESSION_AS_NONE.has(op.operationId)) ||
      MEMBERSHIP_GRANT_OPERATIONS.has(op.operationId)
    ) {
      codes.push("STAFF_MEMBERSHIP_INACTIVE");
    }
    return codes;
  }

  /** The codes of the host and membership checks, which an operation lists exactly when its code path can answer them. */
  const EXACT_CODES = ["HOST_NOT_ALLOWED", "STAFF_MEMBERSHIP_INACTIVE"] as const;

  it("[FIX-W45-OTA AC1] lists the generic refusals a request can meet in every operation's x-error-codes", () => {
    expect(workingOperations.length).toBeGreaterThanOrEqual(135);
    const missing = workingOperations.flatMap((op) =>
      genericCodesOf(op)
        .filter((code) => !((op.spec["x-error-codes"] as string[] | undefined) ?? []).includes(code))
        .map((code) => `${op.operationId}: ${code}`),
    );
    expect(missing).toEqual([]);
    // The rules tell the operations apart: the health endpoints bind no operation (no scope check), the public
    // reads take no token, the console operations always read a staff credential.
    expect(genericCodesOf(operation("healthLive"))).toEqual([
      "VALIDATION_FAILED",
      "INVALID_REQUEST",
      "INVALID_API_KEY",
      "ORIGIN_NOT_ALLOWED",
    ]);
    expect(genericCodesOf(operation("getStorefront"))).not.toContain("UNAUTHENTICATED");
    expect(genericCodesOf(operation("createFlightSearch"))).toContain("UNAUTHENTICATED");
    expect(genericCodesOf(operation("consoleSignIn"))).toEqual(
      expect.arrayContaining(["SCOPE_NOT_ALLOWED", "UNAUTHENTICATED"]),
    );
    expect(genericCodesOf(operation("consoleSignIn"))).not.toContain("FORBIDDEN");
    expect(genericCodesOf(operation("consoleListBookings"))).toContain("FORBIDDEN");
  });

  it("[FIX-W46-OTA AC1] lists HOST_NOT_ALLOWED and STAFF_MEMBERSHIP_INACTIVE on exactly the operations whose code path can answer them", () => {
    const listed = (op: Operation, code: string): boolean =>
      ((op.spec["x-error-codes"] as string[] | undefined) ?? []).includes(code);
    // Listed where the guards can answer it, and nowhere else (a pending operation as once served).
    const wrong = workingOperations.flatMap((op) =>
      EXACT_CODES.filter((code) => listed(op, code) !== genericCodesOf(op).includes(code)).map(
        (code) => `${op.operationId}: ${code} ${listed(op, code) ? "listed" : "missing"}`,
      ),
    );
    expect(wrong).toEqual([]);
    const listing = (code: string): string[] =>
      workingOperations.filter((op) => listed(op, code)).map((op) => op.operationId);
    // The host: every operation but the two health endpoints and getPublicAsset.
    expect([...PATH_TENANT_OPERATIONS]).toEqual(["getPublicAsset"]);
    expect(
      workingOperations.filter((op) => !listed(op, "HOST_NOT_ALLOWED")).map((op) => op.operationId),
    ).toEqual(["getPublicAsset", "healthLive", "healthReady"]);
    expect(listing("HOST_NOT_ALLOWED")).toEqual(expect.arrayContaining(["consoleSignIn", "downloadFile"]));
    // The membership: the console operations but console.auth.signOut, and the `both` operations that take a staff
    // token from a `console:automation` key in console scope; never a customer-only operation.
    const membership = listing("STAFF_MEMBERSHIP_INACTIVE");
    expect(membership).toEqual(
      expect.arrayContaining([
        "consoleSignIn",
        "consoleRefreshSession",
        "consoleGetMe",
        "createFlightSearch",
      ]),
    );
    expect(membership).not.toContain("consoleSignOut");
    expect(membership.filter((id) => operation(id).spec["x-scope"] === "customer")).toEqual([]);
    expect(
      membership
        .filter((id) => operation(id).spec["x-scope"] === "both")
        .every((id) =>
          securityOf(operation(id)).some(
            (requirement) => "apiKey" in requirement && "staffAuth" in requirement,
          ),
        ),
    ).toBe(true);
  });

  it("[FIX-W47-OTA AC2] lists TENANT_SUSPENDED on exactly the operations whose code path can answer it, as HOST_NOT_ALLOWED", () => {
    const lists = (op: Operation, code: string): boolean =>
      ((op.spec["x-error-codes"] as string[] | undefined) ?? []).includes(code);
    // Listed where the tenant guard resolves an OTA, and nowhere else (a pending operation as once served).
    const wrong = workingOperations
      .filter((op) => lists(op, "TENANT_SUSPENDED") !== genericCodesOf(op).includes("TENANT_SUSPENDED"))
      .map((op) => `${op.operationId}: ${lists(op, "TENANT_SUSPENDED") ? "listed" : "missing"}`);
    expect(wrong).toEqual([]);
    // Every operation but the two health endpoints and getPublicAsset, which serves a suspended OTA's images: the
    // operations that list HOST_NOT_ALLOWED, resolveStorefrontHost (deferred, as once served) and the receivers too.
    expect(
      workingOperations.filter((op) => !lists(op, "TENANT_SUSPENDED")).map((op) => op.operationId),
    ).toEqual(["getPublicAsset", "healthLive", "healthReady"]);
    const listing = (code: string): string[] =>
      workingOperations.filter((op) => lists(op, code)).map((op) => op.operationId);
    expect(listing("TENANT_SUSPENDED")).toEqual(listing("HOST_NOT_ALLOWED"));
    expect(listing("TENANT_SUSPENDED")).toEqual(
      expect.arrayContaining([
        "resolveStorefrontHost",
        "consoleSignIn",
        "downloadFile",
        "receiveStripeVelexisWebhook",
      ]),
    );
    expect(listing("TENANT_SUSPENDED")).toHaveLength(workingOperations.length - 3);
    // Every operation that lists it answers 403 (FIX-W45-OTA's status check below covers each code).
    for (const op of workingOperations.filter((found) => lists(found, "TENANT_SUSPENDED"))) {
      expect([op.operationId, Object.hasOwn(objectAt(op.spec, "responses"), "403")]).toEqual([
        op.operationId,
        true,
      ]);
    }
  });

  it("[FIX-W46-OTA AC1] says in the Keys paragraph what the scope guard does with a secret key on a both operation", () => {
    const description = String(objectAt(working, "info")["description"]);
    const start = description.indexOf("**Keys.**");
    const paragraph = description.slice(start, description.indexOf("**Users.**", start)).replace(/\s+/g, " ");
    expect(paragraph).toContain(
      "console scope there needs a key with the `console:automation` scope that sends `X-Velexis-Scope: console`",
    );
    expect(paragraph).toContain("A staff token does not open console scope on such an operation");
    expect(paragraph).not.toContain("unless the call carries a staff token");
    // What the paragraph says, as the scope guard decides it (scope.guard.ts `requestScope`).
    const both = scopedOperation("createFlightSearch");
    expect(both.scope).toBe("both");
    const key = (scopes: readonly string[]) =>
      ({
        type: "key",
        id: "key_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
        keyId: "key_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
        kind: "secret",
        tenantId: "ten_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
        environment: "test",
        scopes,
      }) as const;
    const refusal = (run: () => unknown): unknown => {
      try {
        run();
      } catch (error) {
        const { code, details } = error as { code?: string; details?: Record<string, unknown> };
        return [code, details];
      }
      return "allowed";
    };
    const staffToken = { staffToken: true, deferPermission: true };
    expect(requestScope(both, key(["console"]), undefined, staffToken)).toBe("customer");
    expect(refusal(() => requestScope(both, key(["console"]), "console", staffToken))).toEqual([
      "SCOPE_NOT_ALLOWED",
      { requiredScope: "console:automation" },
    ]);
    expect(requestScope(both, key(["console:automation", "bookings:read"]), "console", staffToken)).toBe(
      "console",
    );
    expect(refusal(() => requestScope(both, key(["storefront"]), "console", staffToken))).toEqual([
      "SCOPE_NOT_ALLOWED",
      { reason: "storefront_key" },
    ]);
  });

  it("[FIX-W45-OTA AC1] answers every listed code with a listed status and lists a code for every error status", () => {
    for (const op of workingOperations) {
      const codes = (op.spec["x-error-codes"] as ErrorCode[] | undefined) ?? [];
      const statuses = Object.keys(objectAt(op.spec, "responses"));
      for (const code of codes) {
        expect([op.operationId, code, statuses.includes(String(ERROR_CATALOGUE[code].status))]).toEqual([
          op.operationId,
          code,
          true,
        ]);
      }
      for (const status of statuses.filter((value) => Number(value) >= 400)) {
        expect([
          op.operationId,
          status,
          codes.some((code) => String(ERROR_CATALOGUE[code].status) === status),
        ]).toEqual([op.operationId, status, true]);
      }
      // A pending operation's 501 is the route-parity answer of x-milestone, never one of its responses.
      expect([op.operationId, codes.includes("NOT_IMPLEMENTED"), statuses.includes("501")]).toEqual([
        op.operationId,
        false,
        false,
      ]);
    }
  });

  it("[FIX-W45-OTA AC1] says in info.description which generic refusals are listed and where", () => {
    const description = String(objectAt(working, "info")["description"]);
    // The paragraph itself, up to the next one of the introduction (folded lines are joined by spaces).
    const start = description.indexOf("**Generic refusals.**");
    expect(start).toBeGreaterThanOrEqual(0);
    const end = description.indexOf("**MVP vendor extensions.**", start);
    const paragraph = description.slice(start, end === -1 ? undefined : end).replace(/\s+/g, " ");
    for (const answer of [
      "`400 INVALID_REQUEST`",
      "`400 VALIDATION_FAILED`",
      "`401 INVALID_API_KEY`",
      "`403 ORIGIN_NOT_ALLOWED`",
      "`403 SCOPE_NOT_ALLOWED`",
      "`401 UNAUTHENTICATED`",
      "`403 FORBIDDEN`",
      "`501 NOT_IMPLEMENTED`",
      // The host and membership checks, listed by rule since FIX-W46-OTA, and the tenant's status since FIX-W47-OTA.
      "`403 HOST_NOT_ALLOWED`",
      "`403 STAFF_MEMBERSHIP_INACTIVE`",
      "`403 TENANT_SUSPENDED`",
      // The refusals these rules do not list everywhere are named as such, so no reader takes the list as complete.
      "`401 TOKEN_EXPIRED`",
      "`503 SERVICE_UNAVAILABLE`",
    ]) {
      expect([answer, paragraph.includes(answer)]).toEqual([answer, true]);
    }
  });

  it("[FIX-W47-OTA AC2] describes TENANT_SUSPENDED in Generic refusals by the same rule as HOST_NOT_ALLOWED", () => {
    const description = String(objectAt(working, "info")["description"]);
    const start = description.indexOf("**Generic refusals.**");
    const paragraph = description
      .slice(start, description.indexOf("**MVP vendor extensions.**", start))
      .replace(/\s+/g, " ");
    // Its own rule, a bullet like the host's, naming the same operations.
    const rules = paragraph.split(" - ").slice(1);
    const tenant = rules.find((rule) => rule.startsWith("`403 TENANT_SUSPENDED`"));
    const host = rules.find((rule) => rule.startsWith("`403 HOST_NOT_ALLOWED`"));
    expect(tenant).toBeDefined();
    expect(host).toBeDefined();
    for (const rule of [tenant, host]) {
      expect(rule).toContain("every operation the tenant guard resolves an OTA for");
      expect(rule).toContain("every operation but the health endpoints and getPublicAsset");
    }
    expect(tenant).toContain("the same operations as `403 HOST_NOT_ALLOWED`");
    expect(tenant).toContain(
      "of the edge's sub-domain host, of the API key, or that the OTA admin's staff credential",
    );
    // No longer among the refusals that are listed with each operation's own codes only.
    const others = paragraph.slice(paragraph.indexOf("The guards' other refusals"));
    expect(others).toContain("`401 TOKEN_EXPIRED`");
    expect(others).not.toContain("TENANT_SUSPENDED");
  });

  it("[FIX-W46-OTA AC1] describes 503 SERVICE_UNAVAILABLE once, as an answer any operation may give, with Retry-After", () => {
    const description = String(objectAt(working, "info")["description"]).replace(/\s+/g, " ");
    const sentences = description
      .split(/(?<=\.) /)
      .filter((sentence) => sentence.includes("`503 SERVICE_UNAVAILABLE`"));
    expect(sentences).toHaveLength(1);
    expect(sentences[0]).toContain("is an answer any operation may give");
    expect(description).toContain("`Retry-After`");
    // Not added to every operation: the operations that list it are those whose own description says when.
    const listing = workingOperations.filter((op) =>
      ((op.spec["x-error-codes"] as string[] | undefined) ?? []).includes("SERVICE_UNAVAILABLE"),
    );
    expect(listing.length).toBeGreaterThan(0);
    expect(listing.length).toBeLessThan(workingOperations.length / 2);
    for (const op of listing) {
      expect([op.operationId, Object.hasOwn(objectAt(op.spec, "responses"), "503")]).toEqual([
        op.operationId,
        true,
      ]);
    }
    // The shared response documents the header.
    expect(objectAt(working, "components", "responses", "ServiceUnavailable", "headers")).toHaveProperty(
      "Retry-After",
    );
  });
});

describe("partial travellers in checkout.setTravelers (lead decision (11m) of 2026-11-06)", () => {
  it("[FIX-W46-OTA AC3] the contract takes a traveller without its name and says so in the operation's description", () => {
    // Deliberate: a multi-step form saves one traveller, or part of one, at a time, and what is still missing is
    // reported in progress.missing (checkout/requirements.ts); so no name part is required by the request schemas.
    expect(schemaOf("TravelerInput")["required"]).toEqual(["travelerId"]);
    expect(schemaOf("AmadeusBaseName")["required"]).toBeUndefined();
    for (const part of ["firstName", "lastName"]) {
      expect([part, objectAt(schemaOf("AmadeusBaseName"), "properties", part)["minLength"]]).toEqual([
        part,
        undefined,
      ]);
    }
    const requests = requestBodyChecker(["setCheckoutTravelers"]);
    for (const travelers of [[{ travelerId: "1" }], [{ travelerId: "1", name: { lastName: "Berg" } }]]) {
      expect(requests.check("setCheckoutTravelers", { status: 200, body: { travelers } })).toEqual([]);
    }
    const description = String(operation("setCheckoutTravelers").spec["description"]).replace(/\s+/g, " ");
    expect(description).toContain("**Partial travellers.**");
    expect(description).toContain("`progress.missing`");
    expect(description).toContain("`422 CHECKOUT_INCOMPLETE`");
    expect(description).not.toContain("Missing-but-optional data");
  });
});

describe("the frozen original", () => {
  it("is unchanged under docs/velexis-sdk: same bytes, no MVP extension [OBE-009 AC2]", () => {
    const sha256 = createHash("sha256").update(readFileSync(FROZEN_DOCUMENT)).digest("hex");
    expect(sha256).toBe(FROZEN_DOCUMENT_SHA256);
    expect(frozenOperations.filter(({ spec }) => "x-milestone" in spec)).toEqual([]);
    expect(objectAt(frozen, "components", "securitySchemes")["storefrontEdge"]).toBeUndefined();
  });
});

// ---- OBE-196: the support interface of the reconciliation role (api-changes-console-and-internal §9) -------------

const SUPPORT_REDEEM = "redeemSupportHandoff";

describe("redeemSupportHandoff and the tag Support (api-changes-console-and-internal §9)", () => {
  it("[OBE-196] documents POST /internal/support/v1/tenants/{tenantId}/bookings/{bookingId}/sessions: tag Support, x-internal, x-scope support, x-milestone M7, no SDK method, the platform admin's key only", () => {
    const op = operation(SUPPORT_REDEEM);
    expect([op.method, op.path]).toEqual([
      "post",
      "/internal/support/v1/tenants/{tenantId}/bookings/{bookingId}/sessions",
    ]);
    // Under /internal/, which Caddy answers with 404 on every public host (api_common, the storefront's /api/internal/*).
    expect(op.path.startsWith("/internal/")).toBe(true);
    expect(op.spec["tags"]).toEqual(["Support"]);
    expect(op.spec["x-internal"]).toBe(true);
    expect(op.spec["x-scope"]).toBe("support");
    expect(op.spec["x-milestone"]).toBe("M7");
    expect(op.spec).not.toHaveProperty("x-sdk-method");
    expect(op.spec).not.toHaveProperty("x-sdk-exclude");
    expect(op.spec).not.toHaveProperty("x-edge-only");
    expect(op.spec).not.toHaveProperty("x-permission");
    expect(op.spec["security"]).toEqual([{ platformAdminServiceKey: [] }]);
    expect(op.spec["x-tenant-tables"]).toEqual(["bookings", "staff_actions"]);
    expect(parameterRefsOf(op).sort()).toEqual(
      [
        "SupportBookingId",
        "SupportEndUserAgent",
        "SupportEndUserIp",
        "SupportEnvironment",
        "SupportTenantId",
      ].sort(),
    );
    expect(Object.keys(objectAt(op.spec, "responses")).sort()).toEqual(
      ["200", "400", "401", "403", "404", "500", "503"].sort(),
    );
    expect(objectAt(op.spec, "responses", "200", "headers")).toHaveProperty("Cache-Control");
    const scheme = objectAt(working, "components", "securitySchemes", "platformAdminServiceKey");
    expect(scheme).toMatchObject({ type: "apiKey", in: "header", name: "X-Api-Key", "x-internal": true });
    // The tag and its group, and no other operation in the tag: the support caller's fence is the tag (scope guard).
    expect((working["tags"] as Json[]).map((tag) => tag["name"])).toContain("Support");
    expect((working["x-tagGroups"] as Json[]).find((group) => group["name"] === "Support")?.["tags"]).toEqual(
      ["Support"],
    );
    const tagged = workingOperations.filter(({ spec }) => (spec["tags"] as string[]).includes("Support"));
    const scoped = workingOperations.filter(({ spec }) => spec["x-scope"] === "support");
    expect(scoped.map(({ operationId }) => operationId)).toEqual(
      tagged.map(({ operationId }) => operationId),
    );
    for (const { spec } of tagged) {
      expect([spec["x-internal"], spec["x-milestone"], spec["x-sdk-method"]]).toEqual([
        true,
        "M7",
        undefined,
      ]);
      // OBE-197 (ruling T, by design): the support reads take the support token beside the key; the redeem the key alone.
      expect(spec["security"]).toEqual(
        spec["operationId"] === SUPPORT_REDEEM
          ? [{ platformAdminServiceKey: [] }]
          : [{ platformAdminServiceKey: [], supportToken: [] }],
      );
    }
    const indexed = otaOperations.find((entry) => entry.operationId === SUPPORT_REDEEM);
    expect(indexed).toEqual({
      operationId: SUPPORT_REDEEM,
      method: "post",
      path: "/internal/support/v1/tenants/{tenantId}/bookings/{bookingId}/sessions",
      sdkMethod: null,
      scope: "support",
      tags: ["Support"],
      internal: true,
      milestone: "M7",
      edgeOnly: false,
      permission: null,
    } satisfies ApiOperation<string>);
  });

  it("[OBE-196] takes the handoff token and answers a support token bound to the OTA, the environment and the booking", () => {
    const token = `sst_${"A".repeat(43)}`;
    const answer = {
      token,
      expiresAt: "2026-11-28T10:15:00Z",
      tenantId: "ten_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
      environment: "live",
      bookingId: "bkg_01JA2Z9W5K7Q3M8N4P6R2T0V1X",
    };
    expect(checker.check(SUPPORT_REDEEM, { status: 200, body: answer })).toEqual([]);
    expect(
      checker.check(SUPPORT_REDEEM, { status: 200, body: { ...answer, token: "sst_short" } }),
    ).not.toEqual([]);
    expect(
      checker.check(SUPPORT_REDEEM, { status: 200, body: { ...answer, accountId: "acc_x" } }),
    ).not.toEqual([]);
    const request = objectAt(working, "components", "schemas", "SupportHandoffRedemptionRequest");
    expect(request["required"]).toEqual(["handoffToken"]);
    expect(request["additionalProperties"]).toBe(false);
    expect(objectAt(request, "properties", "handoffToken")["pattern"]).toBe("^sho_[A-Za-z0-9_-]{43}$");
    // Refusals of a handoff use codes of the catalogue: one 401 for every reason, 404 for a booking the OTA lacks.
    const codes = operation(SUPPORT_REDEEM).spec["x-error-codes"] as string[];
    expect(codes).toEqual(expect.arrayContaining(["UNAUTHENTICATED", "SCOPE_NOT_ALLOWED", "NOT_FOUND"]));
    for (const code of codes) {
      expect(OTA_ERROR_CODES).toContain(code);
    }
  });

  it("[OBE-196] adds platform_staff to ConsoleActor.type, the actor of the support interface's staff_actions rows", () => {
    const type = objectAt(working, "components", "schemas", "ConsoleActor", "properties", "type");
    expect(type["enum"]).toEqual(expect.arrayContaining(["staff", "api_key", "system", "platform_staff"]));
    const frozenType = objectAt(frozen, "components", "schemas", "ConsoleActor", "properties", "type");
    // Additive: every value of the design stays.
    expect(type["enum"]).toEqual(expect.arrayContaining(frozenType["enum"] as string[]));
    expect(frozenType["enum"]).not.toContain("platform_staff");
  });
});

// ---- OBE-197: the support reads (api-changes-console-and-internal §9) --------------------------------------------

/** The four support reads of OBE-197: operation id, path under the booking, answer schema. */
const SUPPORT_READS: readonly (readonly [string, string, string])[] = [
  ["getSupportBooking", "", "SupportBookingView"],
  ["readSupportSupplierOrder", "/supplier-order", "SupportSupplierRead"],
  ["listSupportSupplierRequests", "/supplier-requests", "SupportSupplierRequestPage"],
  ["listSupportQueueSnapshots", "/queue-snapshots", "SupportQueueSnapshotList"],
];
const SUPPORT_BOOKING_PATH = "/internal/support/v1/tenants/{tenantId}/bookings/{bookingId}";

/** Every property name of a schema and the schemas it references, walked once each. */
function propertyNamesOf(schemaName: string, seen = new Set<string>()): string[] {
  if (seen.has(schemaName)) {
    return [];
  }
  seen.add(schemaName);
  const names: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (typeof value !== "object" || value === null) {
      return;
    }
    const node = value as Json;
    const ref = node["$ref"];
    if (typeof ref === "string" && ref.startsWith("#/components/schemas/")) {
      names.push(...propertyNamesOf(ref.slice("#/components/schemas/".length), seen));
    }
    if (typeof node["properties"] === "object" && node["properties"] !== null) {
      names.push(...Object.keys(node["properties"] as Json));
    }
    Object.values(node).forEach(walk);
  };
  walk(objectAt(working, "components", "schemas", schemaName));
  return names;
}

describe("the support reads of the tag Support (OBE-197; api-changes-console-and-internal §9)", () => {
  it("[OBE-197] documents four GET operations under the booking: x-internal, x-scope support, M7, no SDK method, the key and the support token", () => {
    for (const [operationId, suffix, schema] of SUPPORT_READS) {
      const op = operation(operationId);
      expect([operationId, op.method, op.path]).toEqual([
        operationId,
        "get",
        `${SUPPORT_BOOKING_PATH}${suffix}`,
      ]);
      expect(op.spec["tags"]).toEqual(["Support"]);
      expect([op.spec["x-internal"], op.spec["x-scope"], op.spec["x-milestone"]]).toEqual([
        true,
        "support",
        "M7",
      ]);
      expect(op.spec).not.toHaveProperty("x-sdk-method");
      expect(op.spec["security"]).toEqual([{ platformAdminServiceKey: [], supportToken: [] }]);
      expect(objectAt(op.spec, "responses", "200", "content", "application/json", "schema")["$ref"]).toBe(
        `#/components/schemas/${schema}`,
      );
      expect(objectAt(op.spec, "responses", "200", "headers")).toHaveProperty("Cache-Control");
      // A refused token answers 401, a booking on an own source or unknown 404: codes of the catalogue only.
      const codes = op.spec["x-error-codes"] as string[];
      expect(codes).toEqual(expect.arrayContaining(["UNAUTHENTICATED", "SCOPE_NOT_ALLOWED", "NOT_FOUND"]));
      for (const code of codes) {
        expect(OTA_ERROR_CODES).toContain(code);
      }
      expect(otaOperations.find((entry) => entry.operationId === operationId)).toMatchObject({
        method: "get",
        sdkMethod: null,
        scope: "support",
        internal: true,
        milestone: "M7",
        permission: null,
      });
    }
    const scheme = objectAt(working, "components", "securitySchemes", "supportToken");
    expect(scheme).toMatchObject({ type: "http", scheme: "bearer", "x-internal": true });
    // Only the support reads name the scheme.
    const withToken = workingOperations.filter(({ spec }) =>
      ((spec["security"] as Json[] | undefined) ?? []).some((alternative) => "supportToken" in alternative),
    );
    expect(withToken.map(({ operationId }) => operationId).sort()).toEqual(
      SUPPORT_READS.map(([operationId]) => operationId).sort(),
    );
  });

  it("[OBE-197 AC1] gives the answers allow-lists of their own: no document number, contact or card member, and not the console's booking", () => {
    const forbidden = [
      "documents",
      "documentNumber",
      "numberMasked",
      "contact",
      "contacts",
      "contactEmail",
      "email",
      "emailAddress",
      "phone",
      "phones",
      "card",
      "cardLast4",
      "cardBrand",
      "last4",
      "holder",
      "expiryDate",
      "formOfPayments",
      "formOfIdentifications",
      "staffId",
      "amadeus",
    ];
    for (const [operationId, , schema] of SUPPORT_READS) {
      const names = propertyNamesOf(schema);
      expect([operationId, names.filter((name) => forbidden.includes(name))]).toEqual([operationId, []]);
      // No console or customer booking schema is reused.
      expect(JSON.stringify(objectAt(working, "components", "schemas", schema))).not.toMatch(
        /#\/components\/schemas\/(ConsoleBooking|Booking|ConsoleSupplierRequest|QueueSnapshot|QueueItem)"/,
      );
    }
    // The view's members are the block's reading of plan §4.13 (accepted with the owner's go for wave 78).
    const view = objectAt(working, "components", "schemas", "SupportBookingView");
    expect(view["additionalProperties"]).toBe(false);
    expect(Object.keys(view["properties"] as Json).sort()).toEqual(
      [
        "bookingId",
        "environment",
        "reference",
        "status",
        "supplyId",
        "supplier",
        "supplierOrderRef",
        "flights",
        "travelers",
        "tickets",
        "deadlines",
        "payments",
      ].sort(),
    );
    expect(
      Object.keys(objectAt(working, "components", "schemas", "SupportTravelerName", "properties")).sort(),
    ).toEqual(["firstName", "lastName", "middleName"]);
    expect(
      Object.keys(objectAt(working, "components", "schemas", "SupportPayment", "properties")).sort(),
    ).toEqual(["amount", "amountCaptured", "amountRefunded", "status"]);
  });

  it("[OBE-197] checks the documented examples and refuses a member outside the allow-list", () => {
    for (const [operationId] of SUPPORT_READS) {
      const example = objectAt(
        operation(operationId).spec,
        "responses",
        "200",
        "content",
        "application/json",
      )["example"];
      expect([operationId, checker.check(operationId, { status: 200, body: example })]).toEqual([
        operationId,
        [],
      ]);
    }
    const view = objectAt(
      operation("getSupportBooking").spec,
      "responses",
      "200",
      "content",
      "application/json",
    )["example"] as Json;
    expect(
      checker.check("getSupportBooking", { status: 200, body: { ...view, contactEmail: "a@example.com" } }),
    ).not.toEqual([]);
    const travelers = view["travelers"] as Json[];
    expect(
      checker.check("getSupportBooking", {
        status: 200,
        body: { ...view, travelers: [{ ...travelers[0], documentNumber: "X1234567" }] },
      }),
    ).not.toEqual([]);
  });
});
