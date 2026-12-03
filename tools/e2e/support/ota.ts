// The OTA side of the end-to-end stack (OFE-008): data of the demo OTA and of the suspended OTA that the storefront
// journeys cannot create through a page or a public operation (PADR-0017 item 5), and the check that the storefront
// sees selling prices only (OF-02 AC1).
//
//   const searchId = searchIdOf(page.url());          // the srch_ id the results page wrote into the address
//   await expireSearch(searchId);                       // its expires_at (and its offers') one hour in the past
//   await withSuspendedTenant(async () => { … });      // the OTA of SUSPENDED_STOREFRONT_URL, suspended meanwhile
//
// The M3 journeys of OFE-019 add (the last part of this file):
//
//   await enableAirlineCard();                          // the demo OTA's test storefront offers the airline card
//   await enableSelfServiceCancellation();              // and lets its customers cancel online
//   const api = new StorefrontApi(context, ip);         // the OTA API through the preview, as the browser's SDK calls it
//   const trip = await bookAirlineCardTrip(api, { … }); // a booking through the API, paid with the airline card
//   await moveBookingIntoThePast(trip.bookingId);       // its flight 30 days ago: a past trip
//   await expireAccessToken(context);                   // the access token in the cookie, as the API sees it 16 min later
//
// The OTA admin's journeys of OAD-016 add (the end of this file):
//
//   const owned = await newOwnerWithActiveOta("Olga Owner", "sso");  // an owner's OTA, set up, with its test office
//   await switchAirlineCardOn(owned.schema);                         // its test storefront takes the airline card
//   const edge = new EdgeApi(owned.storefrontHost, ip);              // the OTA API as that OTA's storefront edge
//   await bookAirlineCardTrip(edge, { …, completionScenario: "ticketing-failed" });  // left in manual review
//   const order = await createStubOrder({ officeId, … });            // an Amadeus order made outside Velexis
//   const tools = await newOwnerWithOwnTestConnection("Pia", "pnr"); // the same, on its own Amadeus test connection
//                                                                    // (X-055: the Amadeus tools' journeys)
//   await openConsoleFromPortal(page, owned.ota.id);                 // portal → "Open console" → /bookings
//   await waitPastMidnight(await bookingDayTimeZones(owned));       // never book in the 3 minutes before its midnight
//
// The OTA admin's settings and payments journeys of OAD-017 add:
//
//   await serveStorefrontOf(context, owned.storefrontHost);  // the preview's pages show the journey's own OTA
//   await forgetStorefrontCopies(page);                      // the tab's own 5-minute copies of the storefront
//
// FIX-W46-OTA (lead decision (11l) of 2026-11-06) adds the arrangements two journeys once wrote themselves:
//
//   const staff = await signInStaffWithApi(owned);           // the owner's staff session through public APIs only:
//                                                            // createApiKey, createConsoleToken, console.auth.signIn
//   await staff.call("consoleCreateStorefrontPage", "POST", "/v1/console/settings/pages", page, 201);
//   await moveBookingIntoLive(owned.schema, booking);        // no API moves a booking into the live environment
//
// The storefront's live-mode and custom-domain journey of OFE-022 adds (the very end):
//
//   const owned = await newOwnerWithActiveOta("Lena Live", "live", { mfa: true });  // an owner with MFA
//   const owner = await stepUpWithApi(owned.owner);                                  // the TOTP step-up
//   const admin = await newHarnessAdmin();                       // a platform admin of the journey's own (beforeAll)
//   const facts = await meetLivePreconditions(owned, officeId, admin);  // the admin API: a plan with live mode and the
//                                                       // subscription `active`; velexis_migrator fixtures: own live
//                                                       // Amadeus, Stripe Connect
//   const answer = await goLiveAttempt(owner, owned.ota.id);                         // goLive through the platform API
//   await addPrimaryCustomDomain(owned, customHost);        // a verified custom domain, certificate issued, primary
//   await serveStorefrontHost(context, { origin, endUserIp, pagesFrom });          // a host of the OTA in the browser
//
// Tenant data goes through `tenantTx` of @velexis/db as velexis_ota_app, the OTA backend's own role, never through
// schema-qualified SQL or a session-level search_path (ADR-0004). The platform row of the suspended OTA is written as
// velexis_migrator, as the OTA backend's development seed writes the demo OTA's (ota/backend/README.md §5): the platform
// API has no operation that creates a suspended OTA, and the demo OTA stays active for every other journey. After the
// change the platform's `tenant` invalidation is published, as the platform does after its commit, so the OTA API
// reads the new status at once instead of after the 60 s of its cache.
import { createPrivateKey, randomBytes, randomInt, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { resolve } from "node:path";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import {
  INVALIDATION_CHANNEL,
  type InvalidationEvent,
  type TenantInvalidation,
} from "@velexis/api-types/jobs";
import {
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Transaction,
  type TenantDatabase,
} from "@velexis/db";
import {
  aadFor,
  encryptValue,
  LocalFileKeyProvider,
  type EncryptedValue,
  type KeyProvider,
} from "@velexis/crypto";
import { insertConnectionWithSource, type SupplierConnectionInsert } from "@velexis/testing";
import Redis from "ioredis";
import { expectNoSeriousA11yViolations } from "./a11y";
import type { components as PlatformComponents } from "@velexis/api-types/platform";
import {
  callPlatformApi,
  createVerifiedAccount,
  enableMfa,
  signInToAdminWithApi,
  signInWithApi,
  uniqueTestIp,
  type ApiCall,
  type PortalAccount,
  type SessionTokens,
} from "./fixtures";
import {
  applyOwnTestCredentials,
  buildAccount,
  grantPlatformAdmin,
  moveOtaToNewPlan,
  stack,
  withDatabase,
  type AdminApiSession,
  type PlatformApiCaller,
} from "./seed";
import {
  AMADEUS_STUB_URL,
  DEMO_TENANT_KEY,
  OTA_ADMIN_URL,
  OTA_API_URL,
  PLATFORM_API_URL,
  PORTAL_URL,
  REPO_ROOT,
  serviceEnv,
  STACK_HOST,
  stackDatabaseUrl,
  STOREFRONT_BASE_DOMAIN,
  STOREFRONT_URL,
  SUSPENDED_TENANT_KEY,
} from "./stack";
import { CSRF_COOKIE } from "./storefront-guards";
import { createOtaWithApi, uniqueOtaKey, waitForOtaStatus, type Ota, type SignedInOwner } from "./tenants";

/** The schema of the demo OTA that the OTA backend's `dev:seed` provisions. */
export const DEMO_TENANT_SCHEMA = `tenant_${DEMO_TENANT_KEY}`;

/** A search id as the API writes it: `srch_` and a ULID. */
const SEARCH_ID = /^srch_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The `search=srch_…` id of a results page address, or a readable error when it has none (yet). */
export function searchIdOf(address: string): string {
  const id = new URL(address).searchParams.get("search");
  if (id === null || !SEARCH_ID.test(id)) {
    throw new Error(`the address ${new URL(address).pathname} has no search=srch_… id`);
  }
  return id;
}

/**
 * Runs `fn` in one `tenantTx` on `schema` of the stack's database as velexis_ota_app, with a pool of its own that is
 * closed afterwards. The DSN carries a development password: it is never logged.
 */
export async function withTenantTx<T>(
  schema: string,
  fn: (trx: Transaction<TenantDatabase>) => Promise<T>,
): Promise<T> {
  // A dropped idle connection of this short-lived pool does not matter: the transaction itself reports its errors.
  const pool = createPool(stackDatabaseUrl(stack(), "ota"), {
    applicationName: "velexis-e2e-ota",
    logger: { error: () => undefined },
    max: 1,
  });
  try {
    return await tenantTx(createTenantDb(pool, { appEnv: "test" }), schema, fn);
  } finally {
    await pool.end();
  }
}

/**
 * Moves the expiry of the demo OTA's search `searchId` and of its offers one hour into the past, as if their time to
 * live (`offer_ttl_minutes`) had run out: `flights.getSearch` then answers `status: "expired"` and
 * `flights.listResults` `410 SEARCH_EXPIRED`. Throws when the search is not there.
 */
export async function expireSearch(searchId: string): Promise<void> {
  await withTenantTx(DEMO_TENANT_SCHEMA, async (trx) => {
    const expired = sql<Date>`now() - interval '1 hour'`;
    const search = await trx
      .updateTable("flight_searches")
      .set({ expires_at: expired, updated_at: sql<Date>`now()` })
      .where("id", "=", searchId)
      .executeTakeFirst();
    if (search.numUpdatedRows !== 1n) {
      throw new Error(`the demo OTA has no search ${searchId}`);
    }
    await trx
      .updateTable("flight_offers")
      .set({ expires_at: expired })
      .where("search_id", "=", searchId)
      .execute();
  });
}

/**
 * Publishes `events` on the stack's `vx:invalidate` channel, in order, as the platform publishes them after its commit
 * (OADR-0009 point 4), so the OTA API reads the changed platform rows at once instead of after its caches' 60 s.
 */
export async function publishInvalidations(...events: readonly InvalidationEvent[]): Promise<void> {
  const redis = new Redis(stack().redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
  redis.on("error", () => undefined);
  try {
    await redis.connect();
    for (const event of events) {
      await redis.publish(INVALIDATION_CHANNEL, JSON.stringify(event));
    }
  } finally {
    redis.disconnect();
  }
}

/** Publishes the platform's `tenant` invalidation of `tenantId` on the stack's Redis (OADR-0009 point 4). */
export async function publishTenantInvalidation(tenantId: string): Promise<void> {
  const event: TenantInvalidation = { v: 1, type: "tenant", id: tenantId };
  await publishInvalidations(event);
}

/** Crockford's base 32, the alphabet of ULIDs. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A new tenant id: `ten_` and 26 characters of a ULID (a leading `0`, so it is a valid one). */
export function newTenantId(): string {
  let id = "0";
  while (id.length < 26) {
    id += CROCKFORD[randomInt(CROCKFORD.length)] ?? "0";
  }
  return `ten_${id}`;
}

/**
 * Runs `fn` while the OTA SUSPENDED_TENANT_KEY ("Suspended Travel", storefront `test`) is `suspended`, the state the
 * platform's `adminSuspendTenant` leaves an OTA in: its row is created the first time (or set back to `suspended`), and
 * afterwards, also when `fn` fails, it is set `deleted`, which no schedule of the OTA worker visits. It has no schema:
 * the OTA API refuses a suspended OTA's host before it reads any tenant data (`403 TENANT_SUSPENDED`). The OTA
 * worker's every-minute schedules do target suspended OTAs (OADR-0014 point 4), so a fan-out that falls into the few
 * seconds of `fn` gives it a job that fails on the missing schema; BullMQ's retry finds it `deleted` and skips it.
 * Only the preview on SUSPENDED_STOREFRONT_URL serves its host, so no other journey ever meets it.
 */
export async function withSuspendedTenant<T>(fn: (tenantId: string) => Promise<T>): Promise<T> {
  const tenantId = await withDatabase("migrator", async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO platform.tenants (id, key, name, status, plan_code, storefront_environment, suspended_at,
                                     suspension_reason)
       VALUES ($1, $2, 'Suspended Travel', 'suspended', 'early_access', 'test', now(), 'admin')
       ON CONFLICT (key) DO UPDATE
         SET status = 'suspended', suspended_at = now(), suspension_reason = 'admin', deleted_at = NULL,
             version = platform.tenants.version + 1, updated_at = now()
       RETURNING id`,
      [newTenantId(), SUSPENDED_TENANT_KEY],
    );
    const id = rows[0]?.id;
    if (id === undefined) {
      throw new Error(`the tenant ${SUSPENDED_TENANT_KEY} was not written`);
    }
    return id;
  });
  await publishTenantInvalidation(tenantId);
  try {
    return await fn(tenantId);
  } finally {
    await withDatabase("migrator", async (client) => {
      await client.query(
        `UPDATE platform.tenants
            SET status = 'deleted', deleted_at = now(), version = version + 1, updated_at = now()
          WHERE id = $1`,
        [tenantId],
      );
    });
    await publishTenantInvalidation(tenantId);
  }
}

/** Keys of net amounts (`netPrice`, `netBase`, `netTotal`, …), at any depth: console scope only. */
export const NET_FIELD = /^net/i;

/**
 * Keys the OTA document keeps to console scope: `markup*` (OfferMarkup), `margin*` (Amadeus `price.margins`),
 * `diagnostics` (FlightSearchDiagnostics) and `supplier*` (the error envelope's SupplierIssue); also `amadeus` inside
 * `dictionaries` (the verbatim Amadeus dictionaries), which `customerScopeLeaks` checks by its parent.
 */
export const CONSOLE_ONLY_FIELD = /^(?:markup|margin|diagnostics$|supplier)/i;

/** Why a value must not be in a customer-scope answer. */
export type LeakReason = "net_field" | "console_only_field" | "amadeus_price";

/** One value of an answer that customer scope must not see: its JSON pointer (RFC 6901) and why. */
export interface CustomerScopeLeak {
  readonly pointer: string;
  readonly reason: LeakReason;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A key escaped for a JSON pointer (RFC 6901: `~` → `~0`, `/` → `~1`). */
const pointerSegment = (key: string | number): string => String(key).replace(/~/g, "~0").replace(/\//g, "~1");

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
 * Every value of a storefront (customer-scope) answer that only console scope may see, in document order; empty for
 * a clean answer (OF-02 AC1: selling prices only). The rules of the OTA backend's own walk
 * (ota/backend/test/support/json-walk.ts `customerScopeLeaks`, OBE-026), deliberately stricter than the document:
 *
 *   net_field            a key `net*`, at any depth
 *   console_only_field   a key of CONSOLE_ONLY_FIELD, or `amadeus` inside `dictionaries`
 *   amadeus_price        an offer whose embedded Amadeus `amadeus.price.grandTotal` differs from its selling
 *                        `price.total.amount`: the Amadeus block was not rewritten to the selling price
 */
export function customerScopeLeaks(value: unknown): CustomerScopeLeak[] {
  const leaks: CustomerScopeLeak[] = [];
  const walk = (
    current: unknown,
    pointer: string,
    key: string | number | null,
    parentKey: string | number | null,
  ) => {
    if (typeof key === "string") {
      if (NET_FIELD.test(key)) {
        leaks.push({ pointer, reason: "net_field" });
      } else if (CONSOLE_ONLY_FIELD.test(key) || (key === "amadeus" && parentKey === "dictionaries")) {
        leaks.push({ pointer, reason: "console_only_field" });
      }
    }
    const prices = sellingAndAmadeusTotal(current);
    if (prices !== undefined && prices.selling !== prices.amadeus) {
      leaks.push({ pointer: `${pointer}/amadeus/price/grandTotal`, reason: "amadeus_price" });
    }
    if (Array.isArray(current)) {
      current.forEach((item, index) => walk(item, `${pointer}/${index}`, index, key));
    } else if (isObject(current)) {
      for (const [name, item] of Object.entries(current)) {
        walk(item, `${pointer}/${pointerSegment(name)}`, name, key);
      }
    }
  };
  walk(value, "", null, null);
  return leaks;
}

// ---- The M3 journeys of the storefront (OFE-019) ---------------------------------------------------------------------

/** The cookies of a customer session on the storefront (OADR-0006 point 2): both httpOnly. */
export const ACCESS_COOKIE = "__Host-vx_at";
export const REFRESH_COOKIE = "__Host-vx_rt";

/** How long a customer access token of the OTA API lives (ota/backend token.service.ts, ADR-0008). */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

/** How old `expireAccessToken` makes the token: its 15 minutes and one more, beyond the API's 30 s of clock skew. */
export const EXPIRED_TOKEN_AGE_SECONDS = ACCESS_TOKEN_TTL_SECONDS + 60;

/** How long the airline card's switch may take to show in storefront.get (a cache entry filled meanwhile is dropped). */
const AIRLINE_CARD_SWITCH_WAIT_MS = 10_000;

/** The demo OTA's tenant id: its platform row, read as the OTA backend's own role. */
export async function demoTenantId(): Promise<string> {
  return await withDatabase("ota", async (client) => {
    const { rows } = await client.query<{ id: string }>("SELECT id FROM platform.tenants WHERE key = $1", [
      DEMO_TENANT_KEY,
    ]);
    const id = rows[0]?.id;
    if (id === undefined) {
      throw new Error(`the stack has no tenant ${DEMO_TENANT_KEY}`);
    }
    return id;
  });
}

/**
 * Deletes the storefront.get entries of `tenantId`'s test environment (`t:<tenantId>:test:sf:<locale>`, 5 minutes) on
 * the stack's Redis, as the settings change of the OTA admin does after its commit (OBE-070).
 */
export async function dropStorefrontCache(tenantId: string): Promise<void> {
  const redis = new Redis(stack().redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
  redis.on("error", () => undefined);
  try {
    await redis.connect();
    let cursor = "0";
    do {
      const [next, keys] = await redis.scan(cursor, "MATCH", `t:${tenantId}:test:sf:*`, "COUNT", 100);
      cursor = next;
      if (keys.length > 0) {
        await redis.del(...keys);
      }
    } while (cursor !== "0");
  } finally {
    redis.disconnect();
  }
}

/** Whether storefront.get, asked through the preview as the storefront edge, offers the airline card now. */
export async function storefrontOffersAirlineCard(): Promise<boolean> {
  const answer = await fetch(`${STOREFRONT_URL}/api/v1/storefront`, {
    headers: { accept: "application/json" },
  });
  if (!answer.ok) {
    return false;
  }
  const config = (await answer.json()) as { payment?: { supportedMethods?: unknown } };
  const methods = config.payment?.supportedMethods;
  return Array.isArray(methods) && methods.includes("airline_card");
}

/**
 * Sets `storefront_settings.airline_card_enabled_test` of the OTA of `schema`, the switch of the OTA admin, when it is
 * off (a new OTA has it off). Callers drop or wait out the storefront.get entries that may hold the old value.
 */
export async function switchAirlineCardOn(schema: string): Promise<void> {
  await withTenantTx(schema, async (trx) => {
    await trx
      .updateTable("storefront_settings")
      .set({
        airline_card_enabled_test: true,
        version: sql<number>`version + 1`,
        updated_at: sql<Date>`now()`,
      })
      .where("airline_card_enabled_test", "=", false)
      .execute();
  });
}

/**
 * Turns the airline card on for the demo OTA's test storefront (`storefront_settings.airline_card_enabled_test`, the
 * switch of the OTA admin; AIRLINE_CARD_ENABLED is true in ota/backend/.env.example, which the stack's OTA processes
 * get) and waits until storefront.get offers it: each poll drops the cached entries first, so an entry that a request
 * of another journey filled from the old row meanwhile goes too. It stays on: no journey needs it off.
 */
export async function enableAirlineCard(): Promise<void> {
  await switchAirlineCardOn(DEMO_TENANT_SCHEMA);
  const tenantId = await demoTenantId();
  await expect
    .poll(
      async () => {
        await dropStorefrontCache(tenantId);
        return await storefrontOffersAirlineCard();
      },
      { timeout: AIRLINE_CARD_SWITCH_WAIT_MS },
    )
    .toBe(true);
}

/**
 * Offers self-service cancellation on the demo OTA's storefront (`storefront_settings.features.selfServiceCancellation`,
 * the switch of the OTA admin; off for a new OTA): bookings.get then allows `canCancel` and bookings.cancel takes the
 * customer's cancellation (ota/docs/flows/change-and-cancel.md §3). The bookings operations read the row per request;
 * the storefront.get entries are dropped as the OTA admin's change does. It stays on: no journey needs it off.
 */
export async function enableSelfServiceCancellation(): Promise<void> {
  await withTenantTx(DEMO_TENANT_SCHEMA, async (trx) => {
    await trx
      .updateTable("storefront_settings")
      .set({
        features: sql`features || '{"selfServiceCancellation": true}'::jsonb`,
        version: sql<number>`version + 1`,
        updated_at: sql<Date>`now()`,
      })
      .where(sql<boolean>`coalesce((features ->> 'selfServiceCancellation')::boolean, false) = false`)
      .execute();
  });
  await dropStorefrontCache(await demoTenantId());
}

/** A refusal of the OTA API to a seed call: the operation, the status and the error code, never a body. */
export class StorefrontApiError extends Error {
  override readonly name = "StorefrontApiError";

  constructor(
    readonly operation: string,
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(`${operation} answered ${status}${code === undefined ? "" : ` ${code}`}`);
  }
}

/** The `error.code` of an OTA API error envelope, when the answer is one. */
export function errorCodeOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const error = (body as { error?: unknown }).error;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

/** The methods of the OTA API that a seed calls. */
export type ApiMethod = "GET" | "POST" | "PUT" | "PATCH";

/** What `StorefrontApi` needs of a browser context: its request API (which shares its cookies) and its cookies. */
export type StorefrontApiContext = Pick<BrowserContext, "request" | "cookies">;

/**
 * The OTA API as the storefront's SDK in cookie mode calls it from a browser context (OADR-0006): through the preview's
 * `/api/*` proxy, which adds the edge headers Caddy adds (the storefront edge caller, the only one the airline card
 * takes), with the context's cookies (the session, the guest tokens) and on every write the `__Host-vx_csrf` value as
 * `X-CSRF-Token`, a new `Idempotency-Key` on every POST, and the context's end-user IP as `X-Forwarded-For`, so the
 * per-IP limits count this journey alone. For data a page would make with many steps (PADR-0017 item 5).
 */
export class StorefrontApi {
  constructor(
    private readonly context: StorefrontApiContext,
    private readonly endUserIp: string,
  ) {}

  /** The value of the context's cookie `name` on the storefront, if it has one. */
  async cookie(name: string): Promise<string | undefined> {
    return (await this.context.cookies(STOREFRONT_URL)).find((cookie) => cookie.name === name)?.value;
  }

  /** The CSRF value the context holds, after a storefront.get that issues it when it holds none. */
  private async csrfToken(): Promise<string> {
    let value = await this.cookie(CSRF_COOKIE);
    if (value === undefined) {
      await this.call("getStorefront", "GET", "/v1/storefront");
      value = await this.cookie(CSRF_COOKIE);
    }
    if (value === undefined) {
      throw new Error(`storefront.get set no ${CSRF_COOKIE} cookie`);
    }
    return value;
  }

  /**
   * Calls `method path` of the OTA API (`/v1/…`) with `body` and returns the JSON answer; a status other than
   * `expected` throws a StorefrontApiError that names `operation`, the status and the error code only. `extra` adds
   * headers of the call's own (the stub's `X-Stub-Scenario`); the client's own headers win over them.
   */
  async call(
    operation: string,
    method: ApiMethod,
    path: string,
    body?: unknown,
    expected = 200,
    extra: Readonly<Record<string, string>> = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      ...extra,
      accept: "application/json",
      "x-forwarded-for": this.endUserIp,
    };
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      headers["x-csrf-token"] = await this.csrfToken();
    }
    if (method === "POST") {
      headers["idempotency-key"] = randomUUID();
    }
    const response = await this.context.request.fetch(`${STOREFRONT_URL}/api${path}`, {
      method,
      headers,
      failOnStatusCode: false,
      ...(body === undefined ? {} : { data: JSON.stringify(body) }),
    });
    const status = response.status();
    let answer: unknown;
    try {
      answer = await response.json();
    } catch {
      answer = undefined;
    }
    if (status !== expected) {
      throw new StorefrontApiError(operation, status, errorCodeOf(answer));
    }
    return answer;
  }
}

/** What a seed calls of the OTA API (a fake in the unit tests). */
export type SeedApi = Pick<StorefrontApi, "call">;

/** The traveller of a seeded booking: synthetic. */
export interface SeedTraveller {
  readonly firstName: string;
  readonly lastName: string;
  /** `YYYY-MM-DD`. */
  readonly dateOfBirth: string;
  readonly gender: "FEMALE" | "MALE";
}

/** What `bookAirlineCardTrip` books. */
export interface AirlineCardTripInput {
  /** The departure the search asks for, days from today (the stub answers its fixture's flights whatever the date). */
  readonly daysAhead: number;
  readonly traveller: SeedTraveller;
  /** The booking's contact e-mail address. */
  readonly email: string;
  /**
   * The Amadeus stub's scenario for the completion alone (`X-Stub-Scenario`, which the OTA API forwards outside
   * production): `ticketing-failed` makes Flight Create Orders store the order without its tickets, so the airline-card
   * booking waits in `manual_review` for the staff (OAD-016). Default: none, the airline issues the tickets. A lost
   * answer is `bookLostAirlineCardTrip`'s.
   */
  readonly completionScenario?: "ticketing-failed";
}

/**
 * A booking whose Flight Create Orders answer `bookLostAirlineCardTrip` lost: `pending`, known by its id (the `504`
 * names no reference, and the guest's token of the hosted storefront is a cookie this client does not keep).
 */
export interface LostAnswerBooking {
  readonly bookingId: string;
  readonly checkoutId: string;
  readonly paymentId: string;
}

/** A booking that `bookAirlineCardTrip` made. */
export interface SeededBooking {
  readonly bookingId: string;
  readonly reference: string;
  readonly checkoutId: string;
  readonly paymentId: string;
}

/**
 * The card the Amadeus stub's Flight Create Orders accepts: Visa's documented test number (OADR-0017), a security code
 * and an expiry three years ahead. Test data only; it lives in this process's memory for the one request that sends it.
 */
export function airlineTestCard(holderName: string): {
  readonly brand: "VISA";
  readonly holderName: string;
  readonly number: string;
  readonly expiryMonth: number;
  readonly expiryYear: number;
  readonly securityCode: string;
} {
  return {
    brand: "VISA",
    holderName,
    number: "4111111111111111",
    expiryMonth: 11,
    expiryYear: new Date().getUTCFullYear() + 3,
    securityCode: "853",
  };
}

/** A departure `daysAhead` days from today, `YYYY-MM-DD`: never a fixed calendar date. */
export function departureDate(daysAhead: number, now = new Date()): string {
  return new Date(now.getTime() + daysAhead * 86_400_000).toISOString().slice(0, 10);
}

/** A string field of an answer that the next step needs; throws with the operation's name when it is missing. */
function field(
  answer: unknown,
  operation: string,
  read: (value: Record<string, unknown>) => unknown,
): string {
  const value =
    typeof answer === "object" && answer !== null ? read(answer as Record<string, unknown>) : undefined;
  if (typeof value !== "string" || value === "") {
    throw new Error(`${operation} answered without the field the next step needs`);
  }
  return value;
}

const objectOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/**
 * Books a one-way trip from Madrid to Paris through the OTA API, as the storefront's pages would (on the demo OTA with
 * `StorefrontApi`, on a journey's own OTA with `EdgeApi`), paid with the airline card so that no Stripe is needed
 * (ota/docs/flows/checkout-airline-card.md): flights.search, the first offer priced, checkout.create (for the customer
 * of the context's session, or a guest), the traveller and the contact, checkout.createPayment `airline_card` with the
 * terms accepted, checkout.updatePayment with the card's brand and BIN (the airline's card fee),
 * checkout.completeWithAirlineCard for the quoted total. The OTA issues the tickets at completion
 * (`issue_after_payment`, the demo OTA's and a new OTA's policy). Needs the airline card switched on first
 * (`enableAirlineCard()` for the demo OTA, `switchAirlineCardOn(schema)` for a journey's own).
 */
export async function bookAirlineCardTrip(api: SeedApi, input: AirlineCardTripInput): Promise<SeededBooking> {
  const { checkoutId, paymentId, completed } = await completeAirlineCardTrip(
    api,
    input,
    201,
    input.completionScenario,
  );
  const booking = objectOf(objectOf(completed)["booking"]);
  return {
    bookingId: field(booking, "checkout.completeWithAirlineCard", (value) => value["id"]),
    reference: field(booking, "checkout.completeWithAirlineCard", (value) => value["reference"]),
    checkoutId,
    paymentId,
  };
}

/**
 * Books as `bookAirlineCardTrip` does, with the Amadeus stub's `server-error` for the completion alone (OAD-022):
 * Flight Create Orders answers 500 and stores no order, which the OTA cannot tell from a lost answer, so the
 * completion answers `504 SUPPLIER_TIMEOUT` with the booking's id and keeps the booking `pending` for its
 * reconciliation (OADR-0003 point 2), its checkout locked and its card payment `processing`.
 */
export async function bookLostAirlineCardTrip(
  api: SeedApi,
  input: Omit<AirlineCardTripInput, "completionScenario">,
): Promise<LostAnswerBooking> {
  const { checkoutId, paymentId, completed } = await completeAirlineCardTrip(api, input, 504, "server-error");
  const details = objectOf(objectOf(objectOf(completed)["error"])["details"]);
  return {
    bookingId: field(details, "checkout.completeWithAirlineCard", (value) => value["bookingId"]),
    checkoutId,
    paymentId,
  };
}

/** The steps of an airline-card booking to its completion, which answers `expected` (see `bookAirlineCardTrip`). */
async function completeAirlineCardTrip(
  api: SeedApi,
  input: Omit<AirlineCardTripInput, "completionScenario">,
  expected: 201 | 504,
  scenario: "ticketing-failed" | "server-error" | undefined,
): Promise<{ readonly checkoutId: string; readonly paymentId: string; readonly completed: unknown }> {
  const search = await api.call(
    "flights.search",
    "POST",
    "/v1/flight-searches",
    {
      mode: "simple",
      originLocationCode: "MAD",
      destinationLocationCode: "PAR",
      departureDate: departureDate(input.daysAhead),
      adults: 1,
    },
    201,
  );
  const offers = objectOf(search)["offers"];
  const offerId = field(
    Array.isArray(offers) ? offers[0] : undefined,
    "flights.search",
    (offer) => offer["id"],
  );
  const priced = await api.call("offers.price", "POST", "/v1/priced-offers", { offerIds: [offerId] }, 201);
  const pricedOfferId = field(priced, "offers.price", (value) => value["id"]);
  const checkout = await api.call("checkout.create", "POST", "/v1/checkouts", { pricedOfferId }, 201);
  const checkoutId = field(checkout, "checkout.create", (value) => value["id"]);

  const { traveller } = input;
  await api.call("checkout.setTravelers", "PUT", `/v1/checkouts/${checkoutId}/travelers`, {
    travelers: [
      {
        travelerId: "1",
        name: { firstName: traveller.firstName, lastName: traveller.lastName },
        dateOfBirth: traveller.dateOfBirth,
        gender: traveller.gender,
      },
    ],
  });
  await api.call("checkout.setContacts", "PUT", `/v1/checkouts/${checkoutId}/contacts`, {
    contacts: [
      {
        purpose: "STANDARD",
        isPrimary: true,
        addresseeName: { firstName: traveller.firstName, lastName: traveller.lastName },
        emailAddress: input.email,
        phones: [{ deviceType: "MOBILE", countryCallingCode: "34", number: "600000000" }],
        language: "en",
      },
    ],
  });

  const card = airlineTestCard(`${traveller.firstName} ${traveller.lastName}`);
  const created = await api.call(
    "checkout.createPayment",
    "POST",
    `/v1/checkouts/${checkoutId}/payments`,
    { method: "airline_card", termsAccepted: true },
    201,
  );
  const paymentId = field(created, "checkout.createPayment", (value) => value["id"]);
  // The card form's brand and BIN: the airline's card fee, which the completion's expected total must include.
  const quoted = await api.call("checkout.updatePayment", "PATCH", `/v1/payments/${paymentId}`, {
    card: { brand: card.brand, bin: card.number.slice(0, 6) },
  });
  const amount = objectOf(objectOf(quoted)["amount"]);
  const expectedTotal = {
    amount: field(amount, "checkout.updatePayment", (value) => value["amount"]),
    currency: field(amount, "checkout.updatePayment", (value) => value["currency"]),
  };
  const completed = await api.call(
    "checkout.completeWithAirlineCard",
    "POST",
    `/v1/checkouts/${checkoutId}/airline-card-completion`,
    { paymentId, expectedTotal, card },
    expected,
    scenario === undefined ? {} : { "x-stub-scenario": scenario },
  );
  return { checkoutId, paymentId, completed };
}

/**
 * Moves the demo OTA's booking `bookingId` into the past: its flights keep their times of day and lengths, but its
 * last arrival is `daysAgo` days before now (`bookings.first_departure_at` and `last_arrival_at`, the segments'
 * instants and local times). The API books no flight in the past, so a past trip is made this way; the background sync
 * leaves a finished trip alone (sync-schedule.ts). Throws when the booking is not there.
 */
export async function moveBookingIntoThePast(bookingId: string, daysAgo = 30): Promise<void> {
  await withTenantTx(DEMO_TENANT_SCHEMA, async (trx) => {
    const booking = await trx
      .selectFrom("bookings")
      .select("last_arrival_at")
      .where("id", "=", bookingId)
      .executeTakeFirst();
    if (booking === undefined) {
      throw new Error(`the demo OTA has no booking ${bookingId}`);
    }
    const target = Date.now() - daysAgo * 86_400_000;
    const seconds = Math.ceil((new Date(booking.last_arrival_at).getTime() - target) / 1000);
    const shift = sql<string>`(${seconds}::integer * interval '1 second')`;
    await trx
      .updateTable("bookings")
      .set({
        first_departure_at: sql<Date>`first_departure_at - ${shift}`,
        last_arrival_at: sql<Date>`last_arrival_at - ${shift}`,
        updated_at: sql<Date>`now()`,
      })
      .where("id", "=", bookingId)
      .execute();
    await trx
      .updateTable("booking_segments")
      .set({
        departure_at: sql<Date>`departure_at - ${shift}`,
        arrival_at: sql<Date>`arrival_at - ${shift}`,
        departure_local: sql<Date>`departure_local - ${shift}`,
        arrival_local: sql<Date>`arrival_local - ${shift}`,
      })
      .where("booking_id", "=", bookingId)
      .execute();
  });
}

/** Runs `fn` in one `tenantTx` on `schema` (`withTenantTx`: the stack's database as velexis_ota_app; a fake in tests). */
export type TenantTxRunner = <T>(
  schema: string,
  fn: (trx: Transaction<TenantDatabase>) => Promise<T>,
) => Promise<T>;

/**
 * Moves the test booking `booking` of the OTA of `schema` into the live environment: the booking, its payments (at
 * least the one its checkout started) and the checkout it came from, in one `tenantTx` as velexis_ota_app, so it is
 * the live environment's booking for the console, which reads the rows of one environment only (OBE-081). For an OTA
 * that has gone live: the stack has no live Amadeus account (dev:seed seeds the test account and its test offices
 * only), so no live storefront search can reach Amadeus, and no operation moves a booking between environments
 * (live-environment.e2e.ts). Throws, and changes nothing, when the booking is not a test booking or has no test
 * payment or no test checkout to move with it.
 */
export async function moveBookingIntoLive(
  schema: string,
  booking: Pick<SeededBooking, "bookingId" | "paymentId" | "checkoutId">,
  run: TenantTxRunner = withTenantTx,
): Promise<void> {
  await run(schema, async (trx) => {
    const moved = await trx
      .updateTable("bookings")
      .set({ environment: "live", updated_at: sql<Date>`now()` })
      .where("id", "=", booking.bookingId)
      .where("environment", "=", "test")
      .executeTakeFirst();
    if (moved.numUpdatedRows !== 1n) {
      throw new Error(`the OTA has no test booking ${booking.bookingId}`);
    }
    // The booking's payment and its checkout move with it, or the arrangement fails here (and the transaction rolls
    // back) instead of leaving a live booking with a test payment for a later step to trip over.
    const payments = await trx
      .updateTable("payments")
      .set({ environment: "live" })
      .where((eb) => eb.or([eb("booking_id", "=", booking.bookingId), eb("id", "=", booking.paymentId)]))
      .where("environment", "=", "test")
      .executeTakeFirst();
    const checkout = await trx
      .updateTable("checkouts")
      .set({ environment: "live" })
      .where("id", "=", booking.checkoutId)
      .where("environment", "=", "test")
      .executeTakeFirst();
    if (payments.numUpdatedRows < 1n || checkout.numUpdatedRows !== 1n) {
      throw new Error(
        `the test booking ${booking.bookingId} has no test payment or no test checkout to move`,
      );
    }
  });
}

/** One part of a JWT (base64url JSON) read as an object; `undefined` when it is not one. */
function jwtPart(part: string | undefined): Record<string, unknown> | undefined {
  if (part === undefined || !/^[A-Za-z0-9_-]+$/.test(part)) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `token`, a customer access token of the OTA API, as it would be had it been issued `ageSeconds` before `now`: the
 * same header (`alg` EdDSA, the key's `kid`) and claims, `iat` = `now` − `ageSeconds` and `exp` = `iat` + 15 minutes,
 * signed again with the OTA API's Ed25519 key `privateKeyPem`. With an age over 15 minutes and 30 s the API answers
 * `401 TOKEN_EXPIRED` for it, as it does for the token itself once its clock is that much later (OBE-031). Throws for a
 * token that is not a customer access token, without quoting it.
 */
export function agedAccessToken(token: string, privateKeyPem: string, now: Date, ageSeconds: number): string {
  const [headerPart, payloadPart, signaturePart, ...rest] = token.split(".");
  const header = jwtPart(headerPart);
  const claims = jwtPart(payloadPart);
  if (
    header === undefined ||
    claims === undefined ||
    signaturePart === undefined ||
    rest.length > 0 ||
    header["alg"] !== "EdDSA" ||
    claims["typ"] !== "customer"
  ) {
    throw new Error("agedAccessToken: the value is not a customer access token of the OTA API");
  }
  const iat = Math.floor(now.getTime() / 1000) - ageSeconds;
  const payload = Buffer.from(
    JSON.stringify({ ...claims, iat, exp: iat + ACCESS_TOKEN_TTL_SECONDS }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${headerPart}.${payload}`;
  const signature = sign(null, Buffer.from(signingInput, "utf8"), createPrivateKey(privateKeyPem));
  return `${signingInput}.${signature.toString("base64url")}`;
}

/**
 * The OTA API's signing key file of the stack: JWT_PRIVATE_KEY_FILE of its `.env.example` (`pnpm dev:keys` makes the
 * development key), resolved against the repository root as @velexis/config resolves it.
 */
export function otaSigningKeyFile(): string {
  const file = serviceEnv("ota-api", stack())["JWT_PRIVATE_KEY_FILE"];
  if (file === undefined || file === "") {
    throw new Error("ota/backend/.env.example names no JWT_PRIVATE_KEY_FILE");
  }
  return resolve(REPO_ROOT, file);
}

/**
 * Makes the customer access token in `context`'s `__Host-vx_at` cookie one that has expired, as the OTA API sees its
 * token once 16 minutes have passed: the same session, re-signed with the stack's development key and issued
 * EXPIRED_TOKEN_AGE_SECONDS ago (`agedAccessToken`), in the same httpOnly cookie, which the browser keeps sending. The
 * OTA backend has neither a test clock nor a configurable token lifetime (OFE-019 step 1), so the token is aged
 * instead of the clock. The token and the key stay in this process; neither is logged.
 */
export async function expireAccessToken(
  context: Pick<BrowserContext, "cookies" | "addCookies">,
): Promise<void> {
  const cookie = (await context.cookies(STOREFRONT_URL)).find(
    (candidate) => candidate.name === ACCESS_COOKIE,
  );
  if (cookie === undefined) {
    throw new Error(`the browser holds no ${ACCESS_COOKIE} cookie: sign in first`);
  }
  const value = agedAccessToken(
    cookie.value,
    readFileSync(otaSigningKeyFile(), "utf8"),
    new Date(),
    EXPIRED_TOKEN_AGE_SECONDS,
  );
  await context.addCookies([{ ...cookie, value }]);
}

// ---- The OTA admin's journeys (OAD-016) ------------------------------------------------------------------------------

/** The schema of the OTA `key` (ADR-0004: `tenant_<key>`). */
export function tenantSchemaOf(key: string): string {
  if (!/^[a-z][a-z0-9]{2,29}$/.test(key)) {
    throw new TypeError("not an OTA key");
  }
  return `tenant_${key}`;
}

/** The storefront host of the OTA `key`, which `createTenant` registers: `<key>.<STOREFRONT_BASE_DOMAIN>`. */
export function storefrontHostOf(key: string): string {
  return `${key}.${STOREFRONT_BASE_DOMAIN}`;
}

/** An OTA's Amadeus test connection, as the platform's set-up left it (`platform.supplier_connections`). */
export interface AmadeusTestConnection {
  readonly status: string;
  /** The office of its calls (the default, queuing and owner office of a connection on the Velexis account). */
  readonly officeId: string;
  /** Every office of the connection: the OTA's orders are the orders of these offices (ADR-0012). */
  readonly officeIds: readonly string[];
}

/**
 * The Amadeus test connection of `tenantId` when it is `active` with an office, else `undefined` (none, or one that
 * waits for an office: `pending_verification`, PADR-0012). Read as velexis_ota_app, which reads the platform's tables
 * and never writes them.
 */
export async function activeAmadeusConnectionOf(
  tenantId: string,
): Promise<AmadeusTestConnection | undefined> {
  const row = await withDatabase("ota", async (client) => {
    const { rows } = await client.query<{
      status: string;
      default_office_id: string | null;
      office_ids: string[];
    }>(
      `SELECT status, default_office_id, office_ids
         FROM platform.supplier_connections
        WHERE tenant_id = $1 AND provider = 'amadeus' AND environment = 'test'`,
      [tenantId],
    );
    return rows[0];
  });
  return row?.status === "active" && row.default_office_id !== null
    ? { status: row.status, officeId: row.default_office_id, officeIds: row.office_ids }
    : undefined;
}

/** How long `waitForUnheldTestOffice` waits: the bound of a hold (support/tenants.ts `withAvailableOfficesHeld`). */
const POOL_HOLD_WAIT_MS = 45_000;

/**
 * Waits until the Velexis test pool has an available office that no transaction holds: one that the set-up step of a
 * new OTA (`FOR UPDATE SKIP LOCKED`) would take now. Checked in a transaction of the platform API's own role that
 * locks it with `SKIP LOCKED` and rolls back, so nothing is written or kept held.
 */
async function waitForUnheldTestOffice(): Promise<void> {
  await expect
    .poll(
      async () =>
        await withDatabase("platform", async (client) => {
          await client.query("BEGIN");
          try {
            const { rowCount } = await client.query(
              `SELECT o.id
                 FROM platform.amadeus_offices o
                 JOIN platform.amadeus_accounts a ON a.id = o.amadeus_account_id
                WHERE a.environment = 'test' AND o.status = 'available'
                LIMIT 1
                  FOR UPDATE OF o SKIP LOCKED`,
            );
            return (rowCount ?? 0) > 0;
          } finally {
            await client.query("ROLLBACK");
          }
        }),
      {
        timeout: POOL_HOLD_WAIT_MS,
        message: "the Velexis test pool has an available office that no other journey holds",
      },
    )
    .toBe(true);
}

/** An OTA of an OTA admin journey: a new owner's, set up by the OTA worker, with its Amadeus test office. */
export interface OwnedOta {
  readonly owner: SignedInOwner;
  /** The owner's portal session, for the browser context's cookies (`addSessionCookies(context, "portal", …)`). */
  readonly session: SessionTokens;
  readonly ota: Ota;
  /** `tenant_<key>`. */
  readonly schema: string;
  /** `<key>.ota.example.com`, the host its storefront edge calls name (`EdgeApi`). */
  readonly storefrontHost: string;
  readonly connection: AmadeusTestConnection;
}

/** How many OTAs `newOwnerWithActiveOta` sets up at most to get one with an office (see there). */
const OFFICE_SETUP_ATTEMPTS = 3;

/** What `newOwnerWithActiveOta`'s owner needs besides a verified account. */
export interface NewOwnerOptions {
  /**
   * TOTP MFA on before the owner signs in (`enableMfa`), so the session carries the TOTP verification and the owner
   * can step up (`stepUpWithApi`): go-live and the OTA's own credentials need both (OFE-022). Default: off.
   */
  readonly mfa?: boolean;
}

/**
 * A new portal account (`fullName`), verified and signed in, that creates an OTA through `createTenant` (a key of
 * `keyPrefix` and 10 random hex digits) and waits for the OTA worker to set it up (`active`, about 2 s locally) with
 * its Amadeus test connection on an office of the Velexis test pool (forty from the platform's dev:seed).
 *
 * The set-up passes over offices that another transaction holds, and admin-amadeus-pool.e2e.ts holds every available
 * one while its own OTA is set up (`withAvailableOfficesHeld`): an OTA set up in those seconds gets a connection that
 * waits for an office (`pending_verification`), which only an admin's assignment would end. So when that happens, the
 * owner waits until an available office is free of holds again and sets up another OTA (at most
 * OFFICE_SETUP_ATTEMPTS OTAs); the one without an office is left as it is. A pool without an available office fails
 * at once with that reason. With `options.mfa` the account turns MFA on before it signs in.
 */
export async function newOwnerWithActiveOta(
  fullName: string,
  keyPrefix: string,
  options: NewOwnerOptions = {},
): Promise<OwnedOta> {
  const verified = await createVerifiedAccount(buildAccount({ fullName }));
  const account: PortalAccount = options.mfa === true ? await enableMfa(verified) : verified;
  const session = await signInWithApi(account);
  const owner: SignedInOwner = { account, accessToken: session.accessToken };
  for (let attempt = 1; ; attempt += 1) {
    const created = await createOtaWithApi(owner, { key: uniqueOtaKey(keyPrefix) });
    const ota = await waitForOtaStatus(owner, created.id, "active");
    // The connection is written by the set-up's `assign_amadeus_office` step, before the one that activates the OTA.
    const connection = await activeAmadeusConnectionOf(ota.id);
    if (connection !== undefined) {
      return {
        owner,
        session,
        ota,
        schema: tenantSchemaOf(ota.key),
        storefrontHost: storefrontHostOf(ota.key),
        connection,
      };
    }
    if (attempt === OFFICE_SETUP_ATTEMPTS) {
      throw new Error(
        `${OFFICE_SETUP_ATTEMPTS} OTAs were set up without an Amadeus test office: the Velexis test pool had none ` +
          "available (tools/e2e/README.md, Troubleshooting)",
      );
    }
    await waitForUnheldTestOffice();
  }
}

/** An Amadeus office id of an OTA's own test credentials no other journey uses: `E2T` and 6 random hex digits. */
export function uniqueOwnTestOfficeId(): string {
  return `E2T${randomBytes(3).toString("hex").toUpperCase()}`;
}

/**
 * `newOwnerWithActiveOta`'s OTA on its own Amadeus test credentials (X-055; ADR-0030 item 21): the Amadeus tools (the
 * 12 `console.amadeus.*` operations, two queue operations and PNR import) are for an OTA with its own active Amadeus
 * connection, so the OTA admin's tool journeys run on one. support/seed.ts's `applyOwnTestCredentials` applies the
 * credentials as the platform worker does (the test connection `tenant` on the stack's stub, a client secret sealed with
 * the stack's KEK, an office of its own, `active`; the OTA's Velexis test office `releasing`), then the `connection`
 * and `amadeus_account` invalidations are published, so the OTA API reads the row at once. `connection` is the own one:
 * its office is the OTA's new orders' and queues' office. Throws unless the stored connection is `tenant` and `active`.
 */
export async function newOwnerWithOwnTestConnection(
  fullName: string,
  keyPrefix: string,
  options: NewOwnerOptions = {},
): Promise<OwnedOta> {
  const owned = await newOwnerWithActiveOta(fullName, keyPrefix, options);
  const keys = await stackKeyProvider();
  const applied = await applyOwnTestCredentials({
    tenantId: owned.ota.id,
    officeId: uniqueOwnTestOfficeId(),
    seal: async (connectionId) => await sealedClientSecret(connectionId, keys),
  });
  await publishInvalidations(
    { v: 1, type: "connection", tenantId: owned.ota.id },
    { v: 1, type: "amadeus_account", id: applied.accountId },
  );
  const row = await amadeusConnectionOf(owned.ota.id, "test");
  if (row?.credentialSource !== "tenant" || row.status !== "active" || row.defaultOfficeId === null) {
    throw new Error(`the OTA ${owned.ota.id} has no active own Amadeus test connection after the apply`);
  }
  return {
    ...owned,
    connection: { status: row.status, officeId: row.defaultOfficeId, officeIds: row.officeIds },
  };
}

/** The `fetch` the API clients of this section use (the global one; a fake in the unit tests). */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** What `EdgeApi` needs besides the host and the end-user IP; the defaults are the stack's. */
export interface EdgeApiOptions {
  /** The OTA API (default OTA_API_URL). */
  readonly baseUrl?: string;
  /** VELEXIS_EDGE_SECRET (default: the development value of ota/backend/.env.example that the stack's API gets). */
  readonly edgeSecret?: string;
  readonly fetch?: FetchLike;
}

/** The development edge secret of the stack's OTA API (never logged). */
function stackEdgeSecret(): string {
  const secret = serviceEnv("ota-api", stack())["VELEXIS_EDGE_SECRET"];
  if (secret === undefined || secret === "") {
    throw new Error("ota/backend/.env.example names no VELEXIS_EDGE_SECRET");
  }
  return secret;
}

/** The value of the cookie `name` among `Set-Cookie` header values, if one sets it. */
export function setCookieValue(setCookies: readonly string[], name: string): string | undefined {
  for (const header of setCookies) {
    const [pair = ""] = header.split(";");
    const separator = pair.indexOf("=");
    if (separator > 0 && pair.slice(0, separator).trim() === name) {
      return pair.slice(separator + 1).trim();
    }
  }
  return undefined;
}

/**
 * The OTA API as the hosted storefront of any OTA's host calls it through Caddy (OADR-0009 rule 1.1), from the test
 * process: `X-Velexis-Edge` with the stack's development secret, `X-Velexis-Host` and `Origin: https://<host>` as Caddy
 * and the storefront previews send them, the journey's end-user IP as `X-Forwarded-For` (the client address the API
 * takes behind a loopback proxy, so per-IP limits count this journey alone), and on every write the CSRF double submit
 * of OADR-0006 point 3: the `__Host-vx_csrf` value that storefront.get issued, as the cookie and as `X-CSRF-Token`, and
 * a new `Idempotency-Key` on every POST. For an OTA whose storefront no preview serves (a journey's own OTA), so its
 * bookings are made as a traveller's browser would make them (PADR-0017 item 5), with the airline card and no Stripe.
 * The secret, the CSRF value and the answers stay in this process; a refusal names the operation, status and code only.
 */
export class EdgeApi {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly edgeSecret: string | undefined;
  private csrf: string | undefined;

  constructor(
    readonly host: string,
    private readonly endUserIp: string,
    options: EdgeApiOptions = {},
  ) {
    this.baseUrl = options.baseUrl ?? OTA_API_URL;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.edgeSecret = options.edgeSecret;
  }

  /** The edge headers of every call: what Caddy adds in front of the storefront. */
  private edgeHeaders(): Record<string, string> {
    return {
      accept: "application/json",
      "x-velexis-edge": this.edgeSecret ?? stackEdgeSecret(),
      "x-velexis-host": this.host,
      origin: `https://${this.host}`,
      "x-forwarded-for": this.endUserIp,
    };
  }

  /** The CSRF value storefront.get issued to this client (asked for once, before the first write). */
  private async csrfToken(): Promise<string> {
    if (this.csrf === undefined) {
      const response = await this.fetchImpl(`${this.baseUrl}/v1/storefront`, {
        method: "GET",
        headers: this.edgeHeaders(),
        signal: AbortSignal.timeout(15_000),
      });
      await response.body?.cancel();
      if (response.status !== 200) {
        throw new StorefrontApiError("storefront.get", response.status, undefined);
      }
      this.csrf = setCookieValue(response.headers.getSetCookie(), CSRF_COOKIE);
      if (this.csrf === undefined) {
        throw new Error(`storefront.get set no ${CSRF_COOKIE} cookie`);
      }
    }
    return this.csrf;
  }

  /**
   * Calls `method path` of the OTA API (`/v1/…`) with `body` as the storefront edge of `host`, and returns the JSON
   * answer; a status other than `expected` throws a StorefrontApiError (operation, status and error code only).
   * `extra` adds headers of the call's own (the stub's `X-Stub-Scenario`); the edge's own headers win over them.
   */
  async call(
    operation: string,
    method: ApiMethod,
    path: string,
    body?: unknown,
    expected = 200,
    extra: Readonly<Record<string, string>> = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { ...extra, ...this.edgeHeaders() };
    if (method !== "GET") {
      const csrf = await this.csrfToken();
      headers["content-type"] = "application/json";
      headers["cookie"] = `${CSRF_COOKIE}=${csrf}`;
      headers["x-csrf-token"] = csrf;
    }
    if (method === "POST") {
      headers["idempotency-key"] = randomUUID();
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // The airline-card completion waits for Flight Create Orders: the SDK's 60 s of a long operation.
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    let answer: unknown;
    try {
      answer = text === "" ? undefined : JSON.parse(text);
    } catch {
      answer = undefined;
    }
    if (response.status !== expected) {
      throw new StorefrontApiError(operation, response.status, errorCodeOf(answer));
    }
    return answer;
  }
}

/** What `ConsoleApi` needs besides the key and the end-user IP; the defaults are the stack's. */
export interface ConsoleApiOptions {
  /** The OTA API (default OTA_API_URL). */
  readonly baseUrl?: string;
  readonly fetch?: FetchLike;
}

/**
 * The OTA API as a custom console's server calls it (the OTA document's **Keys**): an OTA's secret key in `X-Api-Key`,
 * the end user's address and agent (`X-Velexis-End-User-IP`, so per-IP limits count this journey alone), and once
 * `signIn` has a staff session, its access token as the bearer, whose role decides (OADR-0011 point 4). A new
 * `Idempotency-Key` on every POST. The key, the tokens and the answers stay in this process; a refusal names the
 * operation, status and code only.
 */
export class ConsoleApi {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private accessToken: string | undefined;

  constructor(
    private readonly apiKey: string,
    private readonly endUserIp: string,
    options: ConsoleApiOptions = {},
  ) {
    this.baseUrl = options.baseUrl ?? OTA_API_URL;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  /** console.auth.signIn with a portal token (createConsoleToken's); later calls carry the session's access token. */
  async signIn(portalToken: string): Promise<void> {
    const answer = (await this.call("consoleSignIn", "POST", "/v1/console/auth/sign-in", {
      grantType: "portal_token",
      portalToken,
    })) as { session?: { accessToken?: unknown } } | undefined;
    const token = answer?.session?.accessToken;
    if (typeof token !== "string" || token === "") {
      throw new Error("console.auth.signIn answered without a session");
    }
    this.accessToken = token;
  }

  /**
   * Calls `method path` of the OTA API (`/v1/console/…`) with `body`, and returns the JSON answer; a status other than
   * `expected` throws a StorefrontApiError (operation, status and error code only).
   */
  async call(
    operation: string,
    method: ApiMethod | "DELETE",
    path: string,
    body?: unknown,
    expected = 200,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      accept: "application/json",
      "x-api-key": this.apiKey,
      "x-velexis-end-user-ip": this.endUserIp,
      "x-velexis-end-user-agent": "velexis-e2e",
    };
    if (this.accessToken !== undefined) {
      headers["authorization"] = `Bearer ${this.accessToken}`;
    }
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (method === "POST") {
      headers["idempotency-key"] = randomUUID();
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    let answer: unknown;
    try {
      answer = text === "" ? undefined : JSON.parse(text);
    } catch {
      answer = undefined;
    }
    if (response.status !== expected) {
      throw new StorefrontApiError(operation, response.status, errorCodeOf(answer));
    }
    return answer;
  }
}

/** What `signInStaffWithApi` needs besides the OTA; the defaults are the stack's. */
export interface StaffSignInOptions extends ConsoleApiOptions {
  /** The platform API caller (default callPlatformApi). */
  readonly platform?: <T>(call: ApiCall) => Promise<T>;
  /** The console server's end-user IP (default: a new one, so per-IP limits count this journey alone). */
  readonly endUserIp?: string;
}

/** The secret key `signInStaffWithApi` creates: scoped `console` (console calls with a staff token only). */
export const STAFF_CONSOLE_KEY = Object.freeze({
  name: "E2E console server",
  kind: "secret",
  environment: "test",
  scopes: ["console"],
} as const);

/**
 * The owner of `owned` signed in to the OTA's console through public APIs only (PADR-0017 item 5), as a custom console
 * signs its staff in: the owner creates a test secret key scoped `console` (createApiKey) and a one-time portal token
 * (createConsoleToken), and the key signs the owner in with it (console.auth.signIn). Resolves with the console client,
 * whose calls carry the owner's staff session (every permission of the owner's role).
 */
export async function signInStaffWithApi(
  owned: Pick<OwnedOta, "owner" | "ota">,
  options: StaffSignInOptions = {},
): Promise<ConsoleApi> {
  const platform = options.platform ?? callPlatformApi;
  const tenantPath = `/v1/tenants/${encodeURIComponent(owned.ota.id)}`;
  const created = await platform<PlatformComponents["schemas"]["ApiKeyCreated"]>({
    operation: "createApiKey",
    method: "POST",
    path: `${tenantPath}/api-keys`,
    endUserIp: owned.owner.account.endUserIp,
    accessToken: owned.owner.accessToken,
    body: STAFF_CONSOLE_KEY,
  });
  const token = await platform<PlatformComponents["schemas"]["ConsoleToken"]>({
    operation: "createConsoleToken",
    method: "POST",
    path: `${tenantPath}/console-token`,
    endUserIp: owned.owner.account.endUserIp,
    accessToken: owned.owner.accessToken,
  });
  const client = new ConsoleApi(created.key, options.endUserIp ?? uniqueTestIp(), {
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  await client.signIn(token.portalToken);
  return client;
}

/** An Amadeus order made in the stub outside Velexis, as an agent books one in a GDS terminal. */
export interface StubOrderInput {
  /** The office that holds it: its queuing and owner office. */
  readonly officeId: string;
  readonly traveller: SeedTraveller;
  /** The traveller's contact e-mail address: one of the journey's own, since an import may e-mail it. */
  readonly email: string;
  /** Its flight's departure, days from today (the times of day of the stub's offer are kept). */
  readonly daysAhead: number;
  /**
   * The text of a general remark of sub-type BACKOFFICE, as `VELEXIS <reference>` makes an order the order of a
   * Velexis booking (OADR-0003 point 3): the order a staff member finds for a booking in Reconciliation review
   * (OAD-022). Default: no remark.
   */
  readonly backofficeRemark?: string;
}

/** An order of the stub: its Amadeus id and its record locator. */
export interface StubOrder {
  readonly id: string;
  readonly recordLocator: string;
}

/** What `createStubOrder` needs besides the order; the defaults are the stack's stub and the global `fetch`. */
export interface StubOrderOptions {
  readonly baseUrl?: string;
  readonly fetch?: FetchLike;
}

/** The test client of the stub's token endpoint: any non-empty pair gets a token from the stub CLI. */
const STUB_TERMINAL_CLIENT = { id: "e2e-gds-terminal", secret: "e2e-gds-terminal-dummy" } as const;

const DAY_MS = 86_400_000;

/** A local Amadeus time (`YYYY-MM-DDTHH:MM:SS`) or date moved `days` days, its time of day kept. */
export function shiftLocal(value: string, days: number): string {
  const time = Date.parse(`${value.length === 10 ? `${value}T00:00:00` : value}Z`);
  if (!Number.isFinite(time)) {
    throw new TypeError("not a local Amadeus time");
  }
  const shifted = new Date(time + days * DAY_MS).toISOString();
  return value.length === 10 ? shifted.slice(0, 10) : shifted.slice(0, 19);
}

/**
 * The first offer of a stub search with its flights moved to depart `daysAhead` days from today (`now`): every
 * segment's local times and the last ticketing date by the same whole days, never a fixed calendar date.
 */
export function offerDepartingIn(
  offer: Record<string, unknown>,
  daysAhead: number,
  now = new Date(),
): unknown {
  const itineraries = Array.isArray(offer["itineraries"]) ? (offer["itineraries"] as unknown[]) : [];
  const segments = itineraries.flatMap((itinerary) => {
    const list = objectOf(itinerary)["segments"];
    return Array.isArray(list) ? (list as unknown[]).map(objectOf) : [];
  });
  const first = objectOf(segments[0]?.["departure"])["at"];
  if (typeof first !== "string") {
    throw new Error("the stub's offer has no departure");
  }
  const target = Date.parse(`${departureDate(daysAhead, now)}T00:00:00Z`);
  const days = Math.round((target - Date.parse(`${first.slice(0, 10)}T00:00:00Z`)) / DAY_MS);
  const moved = structuredClone(offer);
  for (const itinerary of (moved["itineraries"] as unknown[] | undefined) ?? []) {
    for (const segment of (objectOf(itinerary)["segments"] as unknown[] | undefined) ?? []) {
      for (const end of ["departure", "arrival"] as const) {
        const point = objectOf(objectOf(segment)[end]);
        if (typeof point["at"] === "string") {
          point["at"] = shiftLocal(point["at"], days);
        }
      }
    }
  }
  if (typeof moved["lastTicketingDate"] === "string") {
    moved["lastTicketingDate"] = shiftLocal(moved["lastTicketingDate"], days);
  }
  return moved;
}

/**
 * Creates an Amadeus order in the stack's stub directly, as a GDS terminal or another Amadeus client would, so Velexis
 * knows nothing of it (ota/docs/flows/console-operations.md §2 "PNR lookup and import"): a token, a search (the stub
 * answers its fixture's flights from Madrid to Paris), and Flight Create Orders of its first offer for one adult,
 * queued and owned by `officeId`, without issuing it. The stub keeps the order in memory and answers it to every
 * by-reference read; which OTA may see it is the OTA API's office isolation (ADR-0012).
 */
export async function createStubOrder(
  input: StubOrderInput,
  options: StubOrderOptions = {},
): Promise<StubOrder> {
  const baseUrl = options.baseUrl ?? AMADEUS_STUB_URL;
  const send = options.fetch ?? ((url, init) => fetch(url, init));
  const json = async (operation: string, response: Response, expected: number): Promise<unknown> => {
    const text = await response.text();
    if (response.status !== expected) {
      throw new Error(`the stub's ${operation} answered ${response.status}`);
    }
    return JSON.parse(text) as unknown;
  };
  const token = field(
    await json(
      "token",
      await send(`${baseUrl}/v1/security/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: STUB_TERMINAL_CLIENT.id,
          client_secret: STUB_TERMINAL_CLIENT.secret,
        }).toString(),
      }),
      200,
    ),
    "the stub's token",
    (value) => value["access_token"],
  );
  const authorization = { authorization: `Bearer ${token}` };
  const query = new URLSearchParams({
    originLocationCode: "MAD",
    destinationLocationCode: "PAR",
    departureDate: departureDate(input.daysAhead),
    adults: "1",
    max: "1",
  });
  const search = objectOf(
    await json(
      "getFlightOffers",
      await send(`${baseUrl}/v2/shopping/flight-offers?${query.toString()}`, {
        method: "GET",
        headers: authorization,
      }),
      200,
    ),
  );
  const offers = Array.isArray(search["data"]) ? (search["data"] as unknown[]) : [];
  const offer = offerDepartingIn(objectOf(offers[0]), input.daysAhead);
  const { traveller } = input;
  const order = objectOf(
    objectOf(
      await json(
        "createFlightOrders",
        await send(`${baseUrl}/v1/booking/flight-orders`, {
          method: "POST",
          headers: { ...authorization, "content-type": "application/vnd.amadeus+json" },
          body: JSON.stringify({
            data: {
              type: "flight-order",
              queuingOfficeId: input.officeId,
              ownerOfficeId: input.officeId,
              flightOffers: [offer],
              travelers: [
                {
                  id: "1",
                  dateOfBirth: traveller.dateOfBirth,
                  gender: traveller.gender,
                  name: {
                    firstName: traveller.firstName.toUpperCase(),
                    lastName: traveller.lastName.toUpperCase(),
                  },
                  contact: {
                    emailAddress: input.email,
                    phones: [{ deviceType: "MOBILE", countryCallingCode: "34", number: "600000000" }],
                  },
                },
              ],
              ticketingAgreement: { option: "CONFIRM" },
              ...(input.backofficeRemark === undefined
                ? {}
                : { remarks: { general: [{ subType: "BACKOFFICE", text: input.backofficeRemark }] } }),
            },
          }),
        }),
        201,
      ),
    )["data"],
  );
  const records = Array.isArray(order["associatedRecords"]) ? (order["associatedRecords"] as unknown[]) : [];
  return {
    id: field(order, "the stub's createFlightOrders", (value) => value["id"]),
    recordLocator: field(records[0], "the stub's createFlightOrders", (value) => value["reference"]),
  };
}

/** The cookies of a staff session that the OTA admin sets at its single sign-on (ota/admin/README.md §4). */
export const STAFF_COOKIES = Object.freeze([
  "__Host-vx_staff_at",
  "__Host-vx_staff_rt",
  "__Host-vx_env",
  "__Host-vx_tenant",
] as const);

/** What `scriptReadableCookieNames` needs of a page: running a function in its document (a Playwright `Page`). */
export interface DocumentEvaluator {
  evaluate<R>(pageFunction: () => R): Promise<R>;
}

/** The names of the cookies JavaScript of `page`'s document can read (`document.cookie`); values never leave it. */
export async function scriptReadableCookieNames(page: DocumentEvaluator): Promise<string[]> {
  return await page.evaluate(() =>
    document.cookie
      .split(";")
      .map((pair) => pair.split("=")[0]?.trim() ?? "")
      .filter((name) => name !== ""),
  );
}

/** The portal's page of an OTA, where its owner finds "Open console" (platform/frontend/README.md §2). */
export function portalOtaPath(tenantId: string): string {
  return `${PORTAL_URL}/otas/${encodeURIComponent(tenantId)}`;
}

/**
 * The single sign-on from the portal into the OTA admin (ota/admin/README.md §3, PADR-0007 §4), in `page` of a context
 * with the portal session's cookies: the portal's page of the OTA (axe once its title is in place), "Open console", whose
 * form posts to the launch route, whose hand-off page submits the one-time `portalToken` to the OTA admin's `/sso`,
 * which sets the staff session's cookies and answers `303` to `/bookings`. Resolves on `/bookings` of the OTA admin.
 */
export async function openConsoleFromPortal(page: Page, tenantId: string): Promise<void> {
  await page.goto(portalOtaPath(tenantId));
  await expect(page).toHaveTitle("Overview · Velexis");
  await expectNoSeriousA11yViolations(page);
  await page
    .getByRole("main")
    .getByRole("button", { name: /^Open console/ })
    .click();
  await page.waitForURL(`${OTA_ADMIN_URL}/bookings`);
}

// ---- The OTA's day (lead decision (2g) of 2026-10-30, FIX-W34-OTA) ---------------------------------------------------
//
// A journey that books and later voids "the tickets issued today" must not book just before midnight in the OTA's time
// zone: the void step would run on the next day and find tickets of yesterday. Since lead decision (2a) of 2026-10-30
// (FIX-W35-OTA) one clock decides "today": the API's, in `storefront_settings.time_zone`, which the cancellation reads
// and console.bookings.get answers as `cancellationMode` for the OTA admin's cancel dialog (before, the dialog read the
// platform tenant's zone of `console.auth.me` and the API UTC). Provisioning seeds that column from the platform
// tenant's zone (Europe/Oslo for the OTAs of `otaInput`). `bookingDayTimeZones` reads it from the stack, and
// `waitPastMidnight` waits, by polling the clock, until 00:00:05 of the new day when the journey would book within 3
// minutes before midnight there.

/** How long before an OTA's midnight a journey waits for the new day before it books. */
export const MIDNIGHT_GUARD_MS = 3 * 60_000;
/** How far past midnight it wakes: 00:00:05, so the API, the admin and the test runner agree on the day. */
export const PAST_MIDNIGHT_MS = 5_000;
/** How often `waitPastMidnight` reads the clock. */
const MIDNIGHT_POLL_MS = 1_000;
/**
 * What `waitPastMidnight` can take at most, for the budget of the hook that calls it: the 3 minutes of the guard, the
 * 5 seconds past midnight, and a poll interval and a few seconds for a busy runner.
 */
export const MIDNIGHT_WAIT_BUDGET_MS = MIDNIGHT_GUARD_MS + PAST_MIDNIGHT_MS + MIDNIGHT_POLL_MS + 4_000;

/** The milliseconds since the last local midnight in `timeZone` at `now` (a `RangeError` for an unknown zone). */
function msIntoLocalDay(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return ((part("hour") * 60 + part("minute")) * 60 + part("second")) * 1_000 + now.getUTCMilliseconds();
}

/**
 * How long a journey that books at `now` waits so that its bookings and a void later in the journey fall on one day in
 * every zone of `timeZones`: 0 when `now` is more than 3 minutes (`MIDNIGHT_GUARD_MS`) before the next midnight of each
 * zone, otherwise until 00:00:05 (`PAST_MIDNIGHT_MS`) of the new day there (the latest such moment of the zones). A day
 * is 24 hours: none of the zones the stack uses changes its clocks around midnight. Pure: the caller passes `now`.
 */
export function msUntilPastMidnight(now: Date, timeZones: readonly string[]): number {
  const day = 24 * 60 * 60 * 1_000;
  let waitMs = 0;
  for (const timeZone of timeZones) {
    const untilMidnight = day - msIntoLocalDay(now, timeZone);
    if (untilMidnight <= MIDNIGHT_GUARD_MS) {
      waitMs = Math.max(waitMs, untilMidnight + PAST_MIDNIGHT_MS);
    }
  }
  return waitMs;
}

/**
 * The time zones that decide "issued today" for `owned`'s bookings: its storefront settings' alone
 * (`storefront_settings.time_zone`, as the API's cancellation reads it and console.bookings.get answers it to the OTA
 * admin's cancel dialog, FIX-W35-OTA).
 */
export async function bookingDayTimeZones(owned: OwnedOta): Promise<string[]> {
  const settings = await withTenantTx(owned.schema, (trx) =>
    trx.selectFrom("storefront_settings").select("time_zone").executeTakeFirstOrThrow(),
  );
  return [settings.time_zone];
}

/**
 * Waits, by polling the clock (`MIDNIGHT_POLL_MS`), until `msUntilPastMidnight` lets the journey book: at once outside
 * the 3 minutes before a midnight of `timeZones`, else until 00:00:05 of the new day. The calling hook's budget includes
 * `MIDNIGHT_WAIT_BUDGET_MS`.
 */
export async function waitPastMidnight(timeZones: readonly string[]): Promise<void> {
  for (;;) {
    const waitMs = msUntilPastMidnight(new Date(), timeZones);
    if (waitMs === 0) {
      return;
    }
    const wakeAt = Date.now() + waitMs;
    await expect
      .poll(() => Date.now() >= wakeAt, {
        message: `waiting until 00:00:05 of the new day in ${timeZones.join(", ")}`,
        timeout: waitMs + MIDNIGHT_POLL_MS * 2,
        intervals: [MIDNIGHT_POLL_MS],
      })
      .toBe(true);
  }
}

// ---- A journey's own OTA on the storefront preview (OAD-017) --------------------------------------------------------
//
// The previews serve the hosts of the demo OTA and of the two suspended OTAs only (support/stack.ts), and their proxy
// replaces the browser's `X-Velexis-Host` with their own. A journey that changes its own OTA's settings in the OTA admin
// and then looks at that OTA's storefront in the browser (settings-effects.e2e.ts, payments.e2e.ts) therefore answers
// the storefront page's `/api/*` requests itself: `serveStorefrontOf` routes them, in that journey's browser context
// only, to the OTA API with the edge headers Caddy adds in front of the OTA's own host (the development
// VELEXIS_EDGE_SECRET, `X-Velexis-Host` and `Origin` of that host), as the preview's proxy does for the demo OTA's. The
// pages, scripts and headers (the CSP among them) stay the preview's: the one build serves every OTA (OADR-0015), and
// the OTA it shows is the one its `/api/*` answers name. The browser's own request headers (its `X-Forwarded-For`, the
// SDK's `X-CSRF-Token`, `Idempotency-Key`) and the context's cookies go with each request, and the answer's cookies
// come back to the context, so the storefront's cookie mode works as behind Caddy. Like the preview's proxy, the
// answers lose the `Cross-Origin-Opener-Policy` the API's helmet adds (OADR-0017 point 3).

/** The OTA API request that stands for a storefront page's `/api/*` request `requestUrl`, as the edge of `host`. */
export interface EdgeRequest {
  readonly url: string;
  /** The edge headers Caddy adds in front of `host`; they replace the browser's own copies. */
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * The OTA API request of the storefront preview's `/api/*` request `requestUrl` for the OTA of `host`: the path
 * without `/api` and the query on `baseUrl` (default OTA_API_URL), with the edge headers of `host`. Refuses an address
 * that is not the preview's `/api/*` (only those are routed). The secret is never part of an error.
 */
export function edgeRequestOf(
  requestUrl: string,
  host: string,
  edgeSecret: string,
  baseUrl: string = OTA_API_URL,
): EdgeRequest {
  const url = new URL(requestUrl);
  if (url.origin !== STOREFRONT_URL || !url.pathname.startsWith("/api/")) {
    throw new TypeError(`${url.origin}${url.pathname} is not an /api/ address of the storefront preview`);
  }
  if (!/^[a-z0-9.-]+$/.test(host)) {
    throw new TypeError("not a storefront host");
  }
  return {
    url: `${baseUrl}${url.pathname.slice("/api".length)}${url.search}`,
    headers: { "x-velexis-edge": edgeSecret, "x-velexis-host": host, origin: `https://${host}` },
  };
}

/**
 * The response headers that do not come back to the page: the one the storefront preview's proxy drops from the OTA
 * API's answers, and those that describe the body as it was sent (`route.fetch` hands it over decoded; the fulfilled
 * answer gets its own length).
 */
const PREVIEW_DROPPED_HEADERS: readonly string[] = Object.freeze([
  "cross-origin-opener-policy",
  "content-encoding",
  "content-length",
  "transfer-encoding",
]);

/** What `serveStorefrontOf` needs of a browser context (a Playwright `BrowserContext`). */
export type RoutedContext = Pick<BrowserContext, "route">;

/** What `serveStorefrontOf` needs besides the context and the host; the defaults are the stack's. */
export interface ServeStorefrontOptions {
  /** VELEXIS_EDGE_SECRET (default: the development value of ota/backend/.env.example that the stack's API gets). */
  readonly edgeSecret?: string;
  /** The OTA API (default OTA_API_URL). */
  readonly baseUrl?: string;
}

/**
 * Makes the storefront preview of STOREFRONT_URL show the OTA of `host` in `context`: every `/api/*` request of its
 * pages goes to the OTA API as the storefront edge of `host` (`edgeRequestOf`, with the stack's development edge
 * secret), the browser's headers and the context's cookies with it, and its answer comes back as it is, without the
 * headers the preview's proxy drops. For a journey's own OTA, whose host no preview serves; never for the demo OTA.
 */
export async function serveStorefrontOf(
  context: RoutedContext,
  host: string,
  options: ServeStorefrontOptions = {},
): Promise<void> {
  const secret = options.edgeSecret ?? stackEdgeSecret();
  const baseUrl = options.baseUrl ?? OTA_API_URL;
  await context.route(`${STOREFRONT_URL}/api/**`, async (route) => {
    const request = route.request();
    const target = edgeRequestOf(request.url(), host, secret, baseUrl);
    const response = await route.fetch({
      url: target.url,
      // A connection per request: a kept-alive socket that the API closes as idle just when the next request reuses it
      // answers that request with a reset (ECONNRESET), which a browser behind Caddy never sees.
      headers: { ...request.headers(), ...target.headers, connection: "close" },
      maxRedirects: 0,
      // The airline's answers at completion take the SDK's 90 s at most; the stub answers at once.
      timeout: 90_000,
    });
    const headers = Object.fromEntries(
      Object.entries(response.headers()).filter(
        ([name]) => !PREVIEW_DROPPED_HEADERS.includes(name.toLowerCase()),
      ),
    );
    await route.fulfill({ response, headers });
  });
}

/**
 * The storefront's own 5-minute copies in a tab's `sessionStorage` (OADR-0012 point 7, OADR-0015 point 7): storefront.get
 * (`CONFIG_STORAGE_KEY` of ota/frontend/src/lib/config-cache.js) and the footer's content pages (`PAGES_STORAGE_KEY` of
 * ota/frontend/src/components/footer.js). test/ota.test.ts compares them with those files.
 */
export const STOREFRONT_SESSION_COPIES = Object.freeze([
  "vx.storefront.config",
  "vx.storefront.pages",
] as const);

/** What `forgetStorefrontCopies` needs of a page: running a function with an argument in its document. */
export interface StorageEvaluator {
  evaluate<R, A>(pageFunction: (arg: A) => R, arg: A): Promise<R>;
}

/**
 * Forgets the storefront's 5-minute copies in the tab `page` (which shows a storefront page) by their keys, as the
 * storefront itself forgets its configuration (`clearCachedConfig`): its next page asks the OTA API again. Nothing
 * else of the tab's storage is touched.
 */
export async function forgetStorefrontCopies(page: StorageEvaluator): Promise<void> {
  await page.evaluate((keys: readonly string[]) => {
    for (const key of keys) {
      window.sessionStorage.removeItem(key);
    }
  }, STOREFRONT_SESSION_COPIES);
}

// ---- The storefront's live mode and custom domain (OFE-022) ----------------------------------------------------------
//
// ota/frontend/README.md §13 and OF-12 AC1 (the M5 demo of platform/docs/plans/implementation-plan.md §4): a journey's
// own OTA goes live through the platform API as its owner does (goLive by an owner with MFA, after a TOTP step-up), gets
// a verified custom domain that becomes its primary host, and its storefront is looked at in the browser on both hosts.
//
// The plan and the subscription go through the platform admin API, as Velexis staff arrange an OTA billed outside
// Stripe (lead decision (17c) of 2026-11-11, FIX-W49-PLATFORM; PADR-0017 item 5): a platform admin of the journey's own
// (`newHarnessAdmin`) creates a plan with `limits.liveMode` (`adminCreatePlan`) and moves the OTA's manual trial to it
// as `active` (`adminUpdateManualSubscription`, which accepts `active` since FIX-W48-PLATFORM): Stripe Billing is off in
// the stack, its Checkout is a hosted page, and no public plan has live mode. What no API reaches is written as
// velexis_migrator fixtures, as OBE-083's cross-backend test writes it (lead decision of 2026-11-04): the OTA's own
// live Amadeus connection as the platform worker leaves verified own credentials (PBE-053: `credential_source =
// 'tenant'`, `active`, the client secret sealed with the stack's KEK as the platform seals it, so the OTA API decrypts
// it and asks the stack's Amadeus stub, which hands any client a token, for a token), a Stripe Connect test connection
// as the platform's Connect callback leaves it (the OAuth runs on Stripe's pages; go-live copies it to live), and the
// custom domain verified with its certificate issued (no DNS or ACME in the stack). The live Amadeus connection is no
// submission through the platform API: it is written as the platform worker applies verified own credentials (since
// PFE-033 the stack turns FEATURE_OWN_AMADEUS on, so the portal shows it in the Suppliers page's section "Amadeus";
// the fixture stays). The Velexis live account and its pool belong to the two platform admin journeys that hold them
// in turn (admin-amadeus-pool.e2e.ts, which counts its offices exactly, and admin-live-office.e2e.ts since PAD-015:
// `holdVelexisLivePool` of support/seed.ts), so no Velexis live office is used here either. goLive itself, the owner's
// MFA and step-up are real.
//
// In the browser, the OTA's two hosts are its own origins: its sub-domain `<key>.ota.example.com` is mapped to the
// preview on STOREFRONT_URL with Chromium's host-resolver rules (`hostResolverRules`; the preview allows the storefront
// sub-domains, ota/frontend/vite.config.js), and its custom domain is answered over https by the journey from the same
// preview, as Caddy answers it on the VM (`serveStorefrontHost` with `pagesFrom`): Chromium keeps the Secure `__Host-`
// cookies of the storefront only on https and loopback origins, so the custom domain's sign-up and search need https.
// On both, the pages' `/api/*` requests go to the OTA API with the edge headers Caddy adds in front of that host (the
// preview's own proxy names the demo OTA's host).

/** An Amadeus office id no other journey uses: `E2L` and 6 random hex digits (9 upper-case letters and digits). */
export function uniqueLiveOfficeId(): string {
  return `E2L${randomBytes(3).toString("hex").toUpperCase()}`;
}

/**
 * The custom storefront domain of the journey's OTA `key`: `book.<key>-travel.example`, under a top-level domain that
 * RFC 2606 reserves, so it never resolves anywhere; the journey answers it itself (`serveStorefrontHost`).
 */
export function customDomainOf(key: string): string {
  tenantSchemaOf(key);
  return `book.${key}-travel.example`;
}

/** Chromium's `--host-resolver-rules` that map each of `hosts` to `to` (default 127.0.0.1, where the stack listens). */
export function hostResolverRules(hosts: readonly string[], to: string = STACK_HOST): string {
  if (hosts.length === 0) {
    throw new TypeError("no host to map");
  }
  for (const host of hosts) {
    if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(host)) {
      throw new TypeError(`not a host name: ${host}`);
    }
  }
  return `--host-resolver-rules=${hosts.map((host) => `MAP ${host} ${to}`).join(", ")}`;
}

/** The owner after `stepUp` (`POST /v1/auth/step-up` with the next TOTP code): its token's `mfa_at` is now. */
export async function stepUpWithApi(owner: SignedInOwner): Promise<SignedInOwner> {
  const { authenticator } = owner.account;
  if (authenticator === undefined) {
    throw new Error(`${owner.account.email} has no authenticator: create the owner with { mfa: true }`);
  }
  const session = await callPlatformApi<SessionTokens>({
    operation: "stepUp",
    method: "POST",
    path: "/v1/auth/step-up",
    endUserIp: owner.account.endUserIp,
    accessToken: owner.accessToken,
    body: { code: await authenticator.nextCode() },
  });
  return { account: owner.account, accessToken: session.accessToken };
}

/**
 * The stack's key-encryption keys: MASTER_KEY_DIR (under the repository root, as @velexis/config resolves it) and
 * MASTER_KEY_CURRENT of platform/backend/.env.example, which the platform API and worker get, and the OTA API and worker
 * share in development (`pnpm dev:keys`).
 */
export async function stackKeyProvider(): Promise<KeyProvider> {
  const env = serviceEnv("platform-api", stack());
  const dir = env["MASTER_KEY_DIR"];
  const current = env["MASTER_KEY_CURRENT"];
  if (dir === undefined || dir === "" || current === undefined || current === "") {
    throw new Error("platform/backend/.env.example names no MASTER_KEY_DIR or MASTER_KEY_CURRENT");
  }
  return await LocalFileKeyProvider.fromDir(resolve(REPO_ROOT, dir), current);
}

/**
 * A new client secret of the own Amadeus connection `connectionId`, sealed with `keys` as the platform worker seals one
 * it applies (`connectionSecretPlace`: associated data `platform.supplier_connections.client_secret_ciphertext:<id>`),
 * so only that row's ciphertext column decrypts it. The secret is random, made up here (the stack's stub hands any
 * client a token), and never leaves this function except sealed.
 */
export async function sealedClientSecret(connectionId: string, keys: KeyProvider): Promise<EncryptedValue> {
  return await encryptValue(randomBytes(24).toString("base64url"), {
    aad: aadFor("platform", "supplier_connections", "client_secret_ciphertext", connectionId),
    keys,
  });
}

/** The OTA's Amadeus connection of `environment` as the platform stores it (`platform.supplier_connections`). */
export interface AmadeusConnectionRow {
  readonly status: string;
  readonly credentialSource: string;
  readonly defaultOfficeId: string | null;
  readonly officeIds: readonly string[];
}

/** The OTA `tenantId`'s Amadeus connection of `environment`, read as velexis_ota_app; `undefined` without one. */
export async function amadeusConnectionOf(
  tenantId: string,
  environment: "test" | "live",
): Promise<AmadeusConnectionRow | undefined> {
  return await withDatabase("ota", async (client) => {
    const { rows } = await client.query<{
      status: string;
      credential_source: string;
      default_office_id: string | null;
      office_ids: string[];
    }>(
      `SELECT status, credential_source, default_office_id, office_ids
         FROM platform.supplier_connections
        WHERE tenant_id = $1 AND provider = 'amadeus' AND environment = $2`,
      [tenantId, environment],
    );
    const row = rows[0];
    return row === undefined
      ? undefined
      : {
          status: row.status,
          credentialSource: row.credential_source,
          defaultOfficeId: row.default_office_id,
          officeIds: row.office_ids,
        };
  });
}

/** What goLive answered: its status and, for a refusal, the error code and the preconditions it names. */
export interface GoLiveAnswer {
  readonly status: number;
  /** The error code of a refusal (`LIVE_PRECONDITIONS_UNMET`, …). */
  readonly code?: string;
  /** `details.missing` of `422 LIVE_PRECONDITIONS_UNMET`, in the API's order. */
  readonly missing?: readonly string[];
  /** `storefrontEnvironment` of the tenant goLive answered with `200`. */
  readonly storefrontEnvironment?: string;
}

/** The parts of an answer of goLive that GoLiveAnswer keeps: never anything else of the body. */
export function goLiveAnswerOf(status: number, body: unknown): GoLiveAnswer {
  const record = objectOf(body);
  if (status === 200) {
    const environment = record["storefrontEnvironment"];
    return typeof environment === "string" ? { status, storefrontEnvironment: environment } : { status };
  }
  const error = objectOf(record["error"]);
  const code = typeof error["code"] === "string" ? error["code"] : undefined;
  const missing = objectOf(error["details"])["missing"];
  return {
    status,
    ...(code === undefined ? {} : { code }),
    ...(Array.isArray(missing) && missing.every((item) => typeof item === "string")
      ? { missing: missing as string[] }
      : {}),
  };
}

/** What `goLiveAttempt` needs besides the owner and the OTA; the defaults are the stack's. */
export interface PlatformCallOptions {
  /** The platform API (default PLATFORM_API_URL). */
  readonly baseUrl?: string;
  /** PLATFORM_BFF_KEY (default: the development value of platform/backend/.env.example that the stack's API gets). */
  readonly bffKey?: string;
  readonly fetch?: FetchLike;
}

/**
 * goLive (`POST /v1/tenants/{tenantId}/go-live` with `{confirm: true}`) as the portal calls it for the owner: the
 * owner's token (stepped up within 15 minutes) and the PADR-0019 headers of callPlatformApi. Unlike callPlatformApi it
 * answers a refusal too, with the preconditions `422 LIVE_PRECONDITIONS_UNMET` names (`goLiveAnswerOf`), so a journey
 * can show which ones its fixtures meet.
 */
export async function goLiveAttempt(
  owner: SignedInOwner,
  tenantId: string,
  options: PlatformCallOptions = {},
): Promise<GoLiveAnswer> {
  const bffKey = options.bffKey ?? serviceEnv("platform-api", stack())["PLATFORM_BFF_KEY"] ?? "";
  const send = options.fetch ?? ((input, init) => fetch(input, init));
  const response = await send(
    `${options.baseUrl ?? PLATFORM_API_URL}/v1/tenants/${encodeURIComponent(tenantId)}/go-live`,
    {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        authorization: `Bearer ${owner.accessToken}`,
        "x-velexis-bff-key": bffKey,
        "x-velexis-end-user-ip": owner.account.endUserIp,
        "x-velexis-end-user-agent": "velexis-e2e",
      },
      body: JSON.stringify({ confirm: true }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const text = await response.text();
  let body: unknown;
  try {
    body = text === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  return goLiveAnswerOf(response.status, body);
}

/** A platform id as the platform writes them: `<prefix>_` and a ULID (a leading `0`, so it is a valid one). */
export function newPlatformId(prefix: "sc" | "sub" | "dom"): string {
  return `${prefix}_${newTenantId().slice("ten_".length)}`;
}

/** The plan of the journey's OTA `key` with live mode: `e2elive_<key>` (`plans.code`: `^[a-z][a-z0-9_]{1,39}$`). */
export function livePlanCodeOf(key: string): string {
  tenantSchemaOf(key);
  return `e2elive_${key}`;
}

/** The go-live preconditions that `meetLivePreconditions` meets (the admin API and the fixtures), as goLive names them. */
export const FIXTURE_PRECONDITIONS = Object.freeze([
  "supply_live",
  "payout_account",
  "plan_live_mode",
  "subscription",
] as const);

/** The rows `meetLivePreconditions` wrote, through the platform admin API or as fixtures. */
export interface LivePreconditionFixtures {
  /** The OTA's own live Amadeus connection (`sc_…`, `credential_source = 'tenant'`, `active`): a fixture. */
  readonly liveConnectionId: string;
  /** Its office, the only one it holds and its default, queuing and owner office. */
  readonly liveOfficeId: string;
  /** The plan with `limits.liveMode` (not public) that `adminCreatePlan` created, the OTA's plan from then on. */
  readonly planCode: string;
  /**
   * The OTA's manual subscription (`billing_provider = 'manual'`), moved to that plan and made `active` by
   * `adminUpdateManualSubscription` (FIX-W40-PLATFORM, FIX-W48-PLATFORM).
   */
  readonly subscriptionId: string;
  /** The connected account (`acct_…`) of the OTA's test payment connection, now `connect_standard`: a fixture. */
  readonly connectAccount: string;
}

/**
 * A platform admin of the journey's own for the arrangements that go through the platform admin API
 * (`meetLivePreconditions`): a verified account with MFA (`createVerifiedAccount`, `enableMfa`), made a platform admin
 * by `admin:grant` of the platform CLI (PBE-028; no screen can), signed in to the admin API with its next TOTP code
 * (`signInToAdminWithApi`). Call it in `beforeAll`: it waits for a verification e-mail and runs the CLI. The session's
 * TOTP sign-in is the step-up of the admin operations for 15 minutes (PADR-0008).
 */
export async function newHarnessAdmin(fullName = "E2E Harness Admin"): Promise<AdminApiSession> {
  const account = await enableMfa(await createVerifiedAccount(buildAccount({ fullName })));
  await grantPlatformAdmin(account.email);
  const { accessToken } = await signInToAdminWithApi(account);
  return { endUserIp: account.endUserIp, accessToken };
}

/**
 * The plan with live mode that `meetLivePreconditions` creates for the journey's OTA `key` (`adminCreatePlan`):
 * `e2elive_<key>`, not public, without a trial or a settlement fee, with one custom domain.
 */
export function livePlanOf(key: string): PlatformComponents["schemas"]["CreatePlanRequest"] {
  return {
    code: livePlanCodeOf(key),
    name: "E2E live",
    description: "A plan with live mode for the go-live journeys (OFE-022, PFE-027, PFE-028, PFE-030).",
    currency: "EUR",
    monthlyPrice: { amount: "49.00", currency: "EUR" },
    limits: { staffSeats: 5, apiKeys: 10, customDomains: 1, liveMode: true },
    features: {},
    isPublic: false,
    trialDays: 0,
    settlementFeeBps: 0,
    sortOrder: 90,
  };
}

/** The reason `meetLivePreconditions` gives `adminUpdateManualSubscription`, which the audit row keeps. */
export const LIVE_SUBSCRIPTION_REASON =
  "An end-to-end journey's OTA, billed outside Stripe, gets a plan with live mode so that it can go live.";

/**
 * The `plan_live_mode` and `subscription` preconditions through the platform admin API, as Velexis staff arrange an
 * OTA they bill themselves (`moveOtaToNewPlan` of support/seed.ts with `status: "active"`): `admin` creates
 * `livePlanOf(key)` (`adminCreatePlan`), the owner's `getSubscription` and the admin's `adminGetSubscription` read the
 * OTA's manual trial and its version, and `adminUpdateManualSubscription` moves it to the plan as `active` (`If-Match`,
 * LIVE_SUBSCRIPTION_REASON), which sets the OTA's plan and publishes the platform's `tenant` invalidation after its
 * commit. Resolves to the subscription the admin operation answered.
 */
export async function activateLivePlan(
  call: PlatformApiCaller,
  owned: OwnedOta,
  admin: AdminApiSession,
): Promise<PlatformComponents["schemas"]["AdminSubscription"]> {
  return await moveOtaToNewPlan(call, {
    admin,
    owner: owned.owner,
    tenantId: owned.ota.id,
    plan: livePlanOf(owned.ota.key),
    reason: LIVE_SUBSCRIPTION_REASON,
    status: "active",
  });
}

/**
 * The OTA `tenantId`'s own live Amadeus connection `connectionId` of `meetLivePreconditions` (supply_live), as
 * `platform.supplier_connections` takes it: `amadeus`, `live`, `tenant`, `active`, verified at `verifiedAt`, the
 * stack's stub, the made-up client id and the sealed secret, `officeId` as its only, default, queuing and owner office.
 * No `supply_source_id`: `insertConnectionWithSource` gives it a source of its own.
 */
export function ownLiveConnectionRow(
  connectionId: string,
  tenantId: string,
  officeId: string,
  sealed: EncryptedValue,
  clientId: string,
  verifiedAt: Date,
): SupplierConnectionInsert {
  return {
    id: connectionId,
    tenant_id: tenantId,
    provider: "amadeus",
    environment: "live",
    credential_source: "tenant",
    base_url: AMADEUS_STUB_URL,
    client_id: clientId,
    client_secret_ciphertext: sealed.ciphertext,
    encryption_key_id: sealed.kekId,
    office_ids: [officeId],
    default_office_id: officeId,
    queuing_office_id: officeId,
    owner_office_id: officeId,
    status: "active",
    last_verified_at: verifiedAt,
  };
}

/**
 * Meets the go-live preconditions the stack cannot reach for real: the plan and the subscription through the platform
 * admin API as `admin` (`activateLivePlan`; a platform admin of the journey's own, `newHarnessAdmin`), the rest, which
 * no API reaches, as velexis_migrator fixtures in one transaction (the way OBE-083's cross-backend test meets them),
 * then the platform's `tenant` and `connection` invalidations:
 *
 *   plan_live_mode   a plan `e2elive_<key>` with `limits.liveMode` (not public, `adminCreatePlan`), the OTA's plan from
 *                    now on;
 *   subscription     the OTA's manual trial moved to that plan as `active` (`adminUpdateManualSubscription`, paid
 *                    outside Stripe): Stripe Billing is off in the stack, and goLive takes an active manual
 *                    subscription (FIX-W40-PLATFORM);
 *   supply_live      a fixture: the OTA's own live Amadeus connection as the platform worker leaves verified own
 *                    credentials (PBE-053's apply; `ownLiveConnectionRow`): `credential_source = 'tenant'`, `active`,
 *                    the stack's Amadeus stub as its host, a made-up client id and a random client secret sealed with
 *                    the stack's KEK (`sealedClientSecret`), `liveOfficeId` as its only, default, queuing and owner
 *                    office, written through `insertConnectionWithSource` of @velexis/testing (X-075) with a supply
 *                    source of its own (a `tenant` source of the OTA, its first supply id, no stop), as the verifier's
 *                    apply gives one, and Amadeus is switched on in `live` (migration 0005), so it is a live source
 *                    that sells (PBE-086);
 *   payout_account   a fixture: not needed once the OTA's test payment connection is `connect_standard` with a
 *                    connected account, as the platform's Connect callback leaves it (`active`, charges and payouts
 *                    enabled): goLive copies it to live, and only `velexis` payments need a verified payout account
 *                    (PADR-0003).
 *
 * MFA is real (the owner's account). `options.keys` seal the client secret (default: the stack's, `stackKeyProvider`);
 * `options.call` calls the platform API (default `callPlatformApi`).
 */
export async function meetLivePreconditions(
  owned: OwnedOta,
  liveOfficeId: string,
  admin: AdminApiSession,
  options: { readonly keys?: KeyProvider; readonly call?: PlatformApiCaller } = {},
): Promise<LivePreconditionFixtures> {
  if (!/^[A-Z0-9]{9}$/.test(liveOfficeId)) {
    throw new TypeError(`not an Amadeus office id: ${liveOfficeId}`);
  }
  const tenantId = owned.ota.id;
  const subscription = await activateLivePlan(options.call ?? callPlatformApi, owned, admin);
  const fixtures: LivePreconditionFixtures = {
    liveConnectionId: newPlatformId("sc"),
    liveOfficeId,
    planCode: subscription.planCode,
    subscriptionId: subscription.id,
    connectAccount: `acct_e2e${randomBytes(8).toString("hex")}`,
  };
  const sealed = await sealedClientSecret(
    fixtures.liveConnectionId,
    options.keys ?? (await stackKeyProvider()),
  );
  await withDatabase("migrator", async (client) => {
    await client.query("BEGIN");
    try {
      await insertConnectionWithSource(
        client,
        ownLiveConnectionRow(
          fixtures.liveConnectionId,
          tenantId,
          liveOfficeId,
          sealed,
          `e2e-live-${randomBytes(6).toString("hex")}`,
          new Date(),
        ),
      );
      const connection = await client.query(
        `UPDATE platform.payment_provider_connections
            SET account_mode = 'connect_standard', account_reference = $2, publishable_key = NULL,
                secret_ciphertext = NULL, webhook_secret_ciphertext = NULL, encryption_key_id = NULL,
                capabilities = '{"chargesEnabled":true,"payoutsEnabled":true,"detailsSubmitted":true}'::jsonb,
                connected_at = now(), disconnected_at = NULL, last_error = NULL, status = 'active',
                version = version + 1, updated_at = now()
          WHERE tenant_id = $1 AND environment = 'test'`,
        [tenantId, fixtures.connectAccount],
      );
      if (connection.rowCount !== 1) {
        throw new Error(`the OTA ${tenantId} has no test payment connection to arrange`);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  await publishInvalidations({ v: 1, type: "tenant", id: tenantId }, { v: 1, type: "connection", tenantId });
  return fixtures;
}

/**
 * Adds the custom storefront domain `hostname` to the journey's OTA as the platform leaves one that passed DNS
 * verification and the TLS probe (PBE-049 to PBE-051; DNS and ACME cannot run in the stack), as velexis_migrator in one
 * transaction: `verified`, its certificate `issued`, and primary, the sub-domain losing the flag as makeDomainPrimary
 * does. Then the platform's `domain` invalidations of both hosts, which drop the OTA API's storefront.get entries.
 */
export async function addPrimaryCustomDomain(owned: OwnedOta, hostname: string): Promise<void> {
  const tenantId = owned.ota.id;
  await withDatabase("migrator", async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(
        `INSERT INTO platform.tenant_domains (id, tenant_id, hostname, kind, purpose, is_primary, verification_status,
                                              verification_token, verified_at, last_checked_at, tls_status,
                                              tls_checked_at)
         VALUES ($1, $2, $3, 'custom', 'storefront', false, 'verified', $4, now(), now(), 'issued', now())`,
        [newPlatformId("dom"), tenantId, hostname, `vx-verify-${randomBytes(20).toString("hex")}`],
      );
      await client.query(
        `UPDATE platform.tenant_domains SET is_primary = false, updated_at = now()
          WHERE tenant_id = $1 AND purpose = 'storefront' AND is_primary`,
        [tenantId],
      );
      const primary = await client.query(
        `UPDATE platform.tenant_domains SET is_primary = true, updated_at = now() WHERE hostname = $1`,
        [hostname],
      );
      if (primary.rowCount !== 1) {
        throw new Error(`the custom domain ${hostname} was not written`);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  await publishInvalidations(
    { v: 1, type: "domain", hostname: owned.storefrontHost },
    { v: 1, type: "domain", hostname },
  );
}

/** The parts of storefront.get the live journey waits for and compares. */
export interface StorefrontHosts {
  readonly tenantKey: string;
  readonly environment: string;
  readonly primaryUrl: string;
  readonly domains: readonly { readonly host: string; readonly kind: string; readonly primary: boolean }[];
}

/** The parts of a storefront.get answer that StorefrontHosts keeps; `undefined` for anything else. */
export function storefrontHostsOf(body: unknown): StorefrontHosts | undefined {
  const config = objectOf(body);
  const { tenantKey, environment, primaryUrl, domains } = config;
  if (
    typeof tenantKey !== "string" ||
    typeof environment !== "string" ||
    typeof primaryUrl !== "string" ||
    !Array.isArray(domains)
  ) {
    return undefined;
  }
  return {
    tenantKey,
    environment,
    primaryUrl,
    domains: domains.map((entry) => {
      const domain = objectOf(entry);
      return {
        host: String(domain["host"]),
        kind: String(domain["kind"]),
        primary: domain["primary"] === true,
      };
    }),
  };
}

// --- A host of the journey's OTA in the browser -----------------------------------------------------------------------

/** How a page origin of the journey's OTA is answered in a browser context (`serveStorefrontHost`). */
export interface StorefrontHostRoute {
  /**
   * The origin the browser shows the OTA's pages on: its sub-domain mapped to a preview
   * (`http://<key>.ota.example.com:4173`) or its custom domain (`https://<custom domain>`). Its host name is the
   * storefront host the edge names to the OTA API (`X-Velexis-Host`, `Origin: https://<host>`), as Caddy does.
   */
  readonly origin: string;
  /** The end user's IP, sent to the OTA API as `X-Forwarded-For` (Caddy's client address), so per-IP limits count it. */
  readonly endUserIp: string;
  /**
   * Where the pages and assets come from when the browser cannot reach a preview by this name (the custom domain over
   * https): the preview at this origin (STOREFRONT_URL), with its production headers. Without it, only `/api/*` is
   * answered here and everything else goes to the network (the sub-domain, which the host-resolver rules map to the
   * preview).
   */
  readonly pagesFrom?: string;
}

/** The request the journey sends for one browser request of a StorefrontHostRoute. */
export interface ForwardedRequest {
  readonly kind: "api" | "page";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Request headers never forwarded: the target's own, the body's framing, and compression (answers come plain). */
const UNFORWARDED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "origin",
  "connection",
  "keep-alive",
  "content-length",
  "transfer-encoding",
  "accept-encoding",
  "x-velexis-edge",
  "x-velexis-host",
  "x-forwarded-for",
]);

/** The headers of a page or asset request that the preview needs: what a browser's request to a file server is. */
const PAGE_REQUEST_HEADERS: readonly string[] = Object.freeze(["accept", "accept-language", "user-agent"]);

/**
 * The request the journey sends for the browser's request of `requestUrl` (with `browserHeaders`, as
 * `request.allHeaders()` gives them) on `route`'s origin:
 *
 *   `/api/*`   to the OTA API (`apiUrl`, default OTA_API_URL) without `/api`, with the browser's headers (its cookies,
 *              the SDK's `X-CSRF-Token` and `Idempotency-Key`) and the edge headers Caddy adds in front of the origin's
 *              host: `X-Velexis-Edge` (`edgeSecret`), `X-Velexis-Host`, `Origin: https://<host>`, `X-Forwarded-For`;
 *   else       with `pagesFrom`, the same path and query on the preview, with the headers a file server reads.
 *
 * Throws for an address on another origin, or for a page request of a route without `pagesFrom`. The secret is never
 * part of an error.
 */
export function forwardedRequestOf(
  requestUrl: string,
  browserHeaders: Readonly<Record<string, string>>,
  route: StorefrontHostRoute,
  edgeSecret: string,
  apiUrl: string = OTA_API_URL,
): ForwardedRequest {
  const origin = new URL(route.origin);
  const url = new URL(requestUrl);
  if (url.origin !== origin.origin) {
    throw new TypeError(`${url.origin}${url.pathname} is not on ${origin.origin}`);
  }
  const names = Object.keys(browserHeaders);
  if (url.pathname.startsWith("/api/")) {
    const headers: Record<string, string> = {};
    for (const name of names) {
      const lower = name.toLowerCase();
      if (!lower.startsWith(":") && !UNFORWARDED_REQUEST_HEADERS.has(lower)) {
        headers[lower] = browserHeaders[name] ?? "";
      }
    }
    headers["x-velexis-edge"] = edgeSecret;
    headers["x-velexis-host"] = origin.hostname;
    headers["origin"] = `https://${origin.hostname}`;
    headers["x-forwarded-for"] = route.endUserIp;
    return { kind: "api", url: `${apiUrl}${url.pathname.slice("/api".length)}${url.search}`, headers };
  }
  if (route.pagesFrom === undefined) {
    throw new TypeError(`${url.origin}${url.pathname} is no /api/ address, and the route serves no pages`);
  }
  const headers: Record<string, string> = {};
  for (const name of names) {
    if (PAGE_REQUEST_HEADERS.includes(name.toLowerCase())) {
      headers[name.toLowerCase()] = browserHeaders[name] ?? "";
    }
  }
  return { kind: "page", url: `${route.pagesFrom}${url.pathname}${url.search}`, headers };
}

/** Response headers that never go back to the page: hop-by-hop ones and those of the body as it was sent. */
const UNRETURNED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
]);

/**
 * The headers of an answer as the page gets them: without the hop-by-hop and body-framing headers, and for an `api`
 * answer without the `Cross-Origin-Opener-Policy` that the API's helmet adds and Caddy's storefront routes drop
 * (OADR-0017 point 3: only the airline-card page sends COOP on the storefront origin). Several `Set-Cookie` values are
 * joined by newlines, which Playwright's `route.fulfill` sends as separate headers.
 */
export function returnedHeadersOf(
  kind: ForwardedRequest["kind"],
  headers: IncomingHttpHeaders,
): Record<string, string> {
  const returned: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (
      value === undefined ||
      UNRETURNED_RESPONSE_HEADERS.has(lower) ||
      (kind === "api" && PREVIEW_DROPPED_HEADERS.includes(lower))
    ) {
      continue;
    }
    returned[lower] = Array.isArray(value) ? value.join(lower === "set-cookie" ? "\n" : ", ") : value;
  }
  return returned;
}

/** An answer of the OTA API or the preview to a forwarded request. */
export interface ForwardedAnswer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

/** Sends one forwarded request (a fake in the unit tests). */
export type Forwarder = (
  request: ForwardedRequest & { readonly method: string; readonly body: Buffer | null },
) => Promise<ForwardedAnswer>;

/**
 * Sends a forwarded request with `node:http` on a connection of its own (no agent, so no kept-alive socket the API
 * closed as idle just when it was reused, which answers with a reset a browser behind Caddy never sees), within the
 * 90 s an airline's answer at completion may take.
 */
export const forwardOverHttp: Forwarder = (request) =>
  new Promise((resolveAnswer, reject) => {
    const outgoing = httpRequest(
      request.url,
      { method: request.method, headers: request.headers, agent: false, timeout: 90_000 },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolveAnswer({
            status: response.statusCode ?? 502,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
        response.on("error", reject);
      },
    );
    outgoing.on("timeout", () =>
      outgoing.destroy(new Error(`no answer from ${new URL(request.url).origin}`)),
    );
    outgoing.on("error", reject);
    outgoing.end(request.body ?? undefined);
  });

/** What `serveStorefrontHost` needs besides the context and the route; the defaults are the stack's. */
export interface ServeStorefrontHostOptions {
  /** VELEXIS_EDGE_SECRET (default: the development value of ota/backend/.env.example that the stack's API gets). */
  readonly edgeSecret?: string;
  /** The OTA API (default OTA_API_URL). */
  readonly apiUrl?: string;
  readonly forward?: Forwarder;
}

/**
 * Answers `route.origin` in `context` as Caddy answers the OTA's host on the VM: its pages' `/api/*` requests from the
 * OTA API as the storefront edge of that host, and with `route.pagesFrom` its pages and assets from the preview
 * (`forwardedRequestOf`), each answer handed back as it came (`returnedHeadersOf`), the API's cookies included. For a
 * journey's own OTA only, whose hosts no preview's proxy names.
 */
export async function serveStorefrontHost(
  context: RoutedContext,
  route: StorefrontHostRoute,
  options: ServeStorefrontHostOptions = {},
): Promise<void> {
  const secret = options.edgeSecret ?? stackEdgeSecret();
  const forward = options.forward ?? forwardOverHttp;
  const origin = new URL(route.origin).origin;
  const pattern = route.pagesFrom === undefined ? `${origin}/api/**` : `${origin}/**`;
  await context.route(pattern, async (intercepted) => {
    const request = intercepted.request();
    const target = forwardedRequestOf(
      request.url(),
      await request.allHeaders(),
      route,
      secret,
      options.apiUrl ?? OTA_API_URL,
    );
    let answer: ForwardedAnswer;
    try {
      answer = await forward({
        ...target,
        method: request.method(),
        body: target.kind === "api" ? request.postDataBuffer() : null,
      });
    } catch {
      // The OTA API or the preview is gone (the stack stopping): the request fails as a refused connection would.
      await intercepted.abort("connectionrefused");
      return;
    }
    await intercepted.fulfill({
      status: answer.status,
      headers: returnedHeadersOf(target.kind, answer.headers),
      body: answer.body,
    });
  });
}

/** A storefront search of the journey's OTA as the OTA recorded it, and the Amadeus calls it made. */
export interface RecordedSearch {
  /** `flight_searches.environment`: the Amadeus environment the search ran in. */
  readonly environment: string;
  readonly supplierRequests: readonly {
    readonly environment: string;
    /** `null` for a call of another supplier (tenant migration 0013, OBE-159), which names no Amadeus API. */
    readonly amadeusApi: string | null;
    readonly officeId: string | null;
    readonly outcome: string;
  }[];
}

/**
 * The search `searchId` of the OTA of `schema` and its `supplier_requests` (`tenantTx` as velexis_ota_app), oldest
 * first; throws when the search is not there.
 */
export async function recordedSearchOf(schema: string, searchId: string): Promise<RecordedSearch> {
  return await withTenantTx(schema, async (trx) => {
    const search = await trx
      .selectFrom("flight_searches")
      .select("environment")
      .where("id", "=", searchId)
      .executeTakeFirst();
    if (search === undefined) {
      throw new Error(`the OTA of ${schema} has no search ${searchId}`);
    }
    const requests = await trx
      .selectFrom("supplier_requests")
      .select(["environment", "amadeus_api", "office_id", "outcome"])
      .where("search_id", "=", searchId)
      .orderBy("created_at")
      .orderBy("id")
      .execute();
    return {
      environment: search.environment,
      supplierRequests: requests.map((row) => ({
        environment: row.environment,
        amadeusApi: row.amadeus_api,
        officeId: row.office_id,
        outcome: row.outcome,
      })),
    };
  });
}
