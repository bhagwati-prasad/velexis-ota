// OBE-114's three hook tests repeated with stored rules and the real handlers, against PostgreSQL 16, Redis 7, the
// Amadeus stub and the fake Stripe API (OBE-194 step 4; multi-supplier plan §4.1, §4.3 and §6, plan key E8-08, the exit
// of P8; ADR-0030 items 13 and 19; OADR-0019 items 4 and 14; the lead's ruling S12). OBE-114 proved them on the fake
// adapter with handlers of its own (src/supply/engine/supply-engine.test.ts, the `describe`s of the same names); here
// "stored rules" are rows of PBE-089's four tables, written as velexis_migrator as PBE-089's service writes them, and
// "the real handlers" are the API's bindings (`apiHookBindings`, src/supply/engine/supply-engine.module.ts: the
// supplier selection at Search's pre-action, the carrier rules and then OBE-192's price rules at the post-action points
// of Search and Price) and the settings resolver, reading through the API's own `VelexisSupplyRulesReader` and
// `PlatformCache`, in the API that `createTestApp` builds on the stub. Those bindings sit at points of Search and Price
// only (the upsell runs Price's, supply-engine.ts), the worker's twin binds none, a rule names a hook and no action
// (ADR-0030 item 29), and no rule is bound to Create order's pre-action at the launch (OADR-0019 item 14). So:
//   - `money-hooks-cannot-mutate`: with stored rules of every effect that match the booked offer and its source,
//     written after its price is stored (one adjusting rule before it, so the priced offer pins it), checkout.complete
//     (Create order, and Check payable inside it) is not refused, and the booking's amounts are the priced offer's, its
//     supplier and supply id the offer's and its travellers as entered; the console's booking operations that reach
//     the stub (Read order by a refresh, Update order by a change of contacts, Request ticketing by the issuance and
//     Cancel or release by the cancellation) change none of them; and every binding of the API's engine is at a point
//     of Search or Price, asserted as a property (search-engine.int.test.ts and price-engine.int.test.ts pin the list);
//   - `hook-failure-fails-closed`: a rule read that fails (`PlatformReadRepository.velexisSupplyRules` rejected after
//     the test's Redis is emptied, so the real cache and reader run; `PlatformCache.velexisSupplyRules` for a read after
//     the first) fails flights.search, flights.price and flights.upsell closed with `503` and nothing stored, with
//     exactly one `supply.hook_failed` event, `closed` true, that names the handler that read: the first (the supplier
//     selection for a search, the carrier rules for a price and an upsell), or OBE-192's price rules when theirs is the
//     read that fails;
//   - `hook-failure-never-blocks-servicing`: with the same failing read, the money case's servicing actions (Check
//     payable inside the completion, Read order, Update order, Request ticketing, Cancel or release) go on with their
//     adapter's answers, read no rule, write no event and no staff alert of their own (no `notifications` row
//     `staff.manual_review`, the template of `StaffAlerts`, beyond the one the booking gets by design: alpha's
//     ticketing policy `manual_review` alerts the staff at Create order, with the read working as in the money case
//     and with it failing; alpha has an alert address, so an alert is a row the test sees, never skipped for want of a
//     recipient).
//     Because no real handler can fail on a servicing action, the acceptance's "a hook that fails on a servicing action
//     writes one `supply.hook_failed` event and no `StaffAlerts` entry" is proved on an engine this file builds, as
//     rules-merge.int.test.ts and request-ticketing.int.test.ts build one: the API's real bindings plus one observing
//     binding of the test's own at each of the twelve servicing points (Find order has none), each reading Velexis's
//     stored rules through the API's real reader, over the fake adapter's scripted steps (test/supply/fake-adapter.ts)
//     named after the Amadeus source, with alpha's Velexis supply id. The observers are this file's own: the launch
//     binds no rule to a booking action.
//
// The API's log is read from `api.sink` (test/support/create-test-app.ts, a `MemorySink`), the events being the lines
// whose `msg` is `supply.hook_failed`; the built engine's from a logger stub, as OBE-114's harness reads it.
//
// The platform rows are written through X-075's builders (the lead's ruling S18): Velexis's test Amadeus account with
// `insertAmadeusAccountRow` and alpha's connection on it with `setAmadeusConnection`. The rules (no builder) are
// written inline. The bookings are made as complete-stripe.int.test.ts and golden-booking.int.test.ts make them: a
// priced offer of the stub's offer 2 (Iberia's), a guest checkout with its traveller, contact and special request, a
// card payment confirmed on the fake Stripe API, and checkout.complete with the secret key; the OTA's ticketing policy
// is `manual_review`, so the staff issue the tickets from the console, as console-leak-walk.int.test.ts has it.
//
// Proposed (lead), made after the owner's go for wave 90 and named in the wave's report, where the owner may change it
// (the go note's ruling (c), and the builder's own choices): the rules of the money case and their markers, the
// console operations it runs, the second failing variant of each closed action (the price rules' read), the observers'
// name and the request the built engine's actions get.
// 2026-12-21: accepted with the owner's go for wave 91.
import { randomBytes, randomUUID } from "node:crypto";
import { Global, Module, type DynamicModule } from "@nestjs/common";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDatabase,
  type TenantDb,
  type Transaction,
} from "@velexis/db";
import { createTestDatabase, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import { startAmadeusStub, type AmadeusStub } from "@velexis/testing/amadeus";
import type { PinoLogger } from "nestjs-pino";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { STAFF_ALERT_TEMPLATE } from "../../../src/bookings/staff-alerts";
import { newId } from "../../../src/common/ids";
import { Money } from "../../../src/pricing/pricing.types";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import {
  AMADEUS_LIMITS,
  DEFAULT_AMADEUS_LIMITS,
  type AmadeusLimits,
} from "../../../src/supply/adapters/amadeus/limits";
import {
  ACTION_POLICIES,
  HOOKS,
  type BookingAction,
  type ObservedAction,
} from "../../../src/supply/engine/actions";
import { SUPPLY_HOOK_BINDINGS, type HookBinding } from "../../../src/supply/engine/hooks";
import type { SourceDirectory } from "../../../src/supply/engine/routing";
import { HOOK_FAILED_EVENT, SupplyEngine } from "../../../src/supply/engine/supply-engine";
import { SUPPLY_ACTIONS } from "../../../src/supply/interface";
import { UnknownSupplierError, type RegisteredAdapter } from "../../../src/supply/registry/supply-registry";
import { CARRIER_RULES } from "../../../src/supply/rules/carrier-rules";
import { PRICE_RULES } from "../../../src/supply/rules/price-rules";
import { SUPPLIER_SELECTION } from "../../../src/supply/rules/supplier-selection";
import { VelexisSupplyRulesReader } from "../../../src/supply/rules/velexis-rules.reader";
import { PlatformCache } from "../../../src/tenancy/platform-cache";
import { PlatformReadRepository } from "../../../src/tenancy/platform-read.repository";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import { buildStripeConfirmation } from "../../builders/bookings";
import { buildContactInput, buildRemarkInput, buildTravelerInput } from "../../builders/checkouts";
import { insertAmadeusAccountRow } from "../../builders/platform-rows";
import { setAmadeusConnection } from "../../helpers/amadeus-connection";
import { newApiKey, testApiCredentials, testKeyProvider } from "../../helpers/api-env";
import { startFakeStripe, stripeEndpointModule, type FakeStripe } from "../../helpers/fake-stripe";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";
import { FakeAdapter, fakeCallContext } from "../../supply/fake-adapter";

type Response = request.Response;

const STRIPE_SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
const STRIPE_PUBLISHABLE_KEY = `pk_test_${randomBytes(20).toString("hex")}`;
const TERMS_VERSION = "2026-09-01";
const PRIVACY_VERSION = "2026-08-15";
/** Alpha's staff alert address (`storefront_settings.ops_alert_email`), so a staff alert is written, never skipped. */
const ALPHA_OPS = "ops.alpha@example.com";
/** A booking (search, price, checkout, payment, completion) and its console operations: seconds, more on a busy CI. */
const JOURNEY_TIMEOUT_MS = 120_000;

/** The adjusting rule the priced offer pins (a marker percentage), and its version 2, written after the price. */
const PINNED_PERCENTAGE = "12.3457";
const CHANGED_PERCENTAGE = "23.4568";
/** The stub's Iberia offer (offer 2): the booked offer, and its supplier's net total in EUR. */
const IB_NET = "98.47";

/** Buckets large enough for the searches and prices of the file. */
const LIMITS: AmadeusLimits = Object.freeze({
  ...DEFAULT_AMADEUS_LIMITS,
  credentialBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
  tenantBucket: Object.freeze({ ratePerSecond: 50, burst: 5_000 }),
});

function amadeusLimitsModule(): DynamicModule {
  @Global()
  @Module({})
  class HooksWithStoredRulesLimitsModule {}
  return {
    module: HooksWithStoredRulesLimitsModule,
    providers: [{ provide: AMADEUS_LIMITS, useValue: LIMITS }],
    exports: [AMADEUS_LIMITS],
    global: true,
  };
}

/**
 * The last ticketing day of the offers the tests price, 60 days ahead: the stub echoes the posted offers, whose fixture
 * date would bound a priced offer's expiry (as in rules-carriers.int.test.ts).
 */
const LAST_TICKETING_DATE = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let stub: AmadeusStub;
let stripe: FakeStripe;
let keys: KeyProvider;
let migratorPool: OtaPool;
let otaPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let tenantDb: TenantDb;
/** Alpha, on Velexis's test Amadeus account: its keys, its Velexis source and the source's current supply id. */
let alpha: {
  readonly id: string;
  readonly sk: string;
  readonly console: string;
  readonly sourceId: string;
  readonly supplyId: string;
};

/** A stored rule's values, as PBE-089's service writes a version. */
interface RuleValues {
  readonly hook: "pre-action" | "post-action" | "post-merge";
  readonly conditions: unknown;
  readonly effect: unknown;
  readonly priority: number;
  readonly sources: ReadonlyArray<readonly ["condition" | "preferred", string]>;
}

/** Writes the version row of a rule with its tenant (alpha) and sources, in PBE-089's foreign-key order. */
async function writeVersion(id: string, version: number, rule: RuleValues): Promise<void> {
  await sql`INSERT INTO platform.supply_rule_versions (supply_rule_id, version, hook, conditions, effect, priority,
    all_tenants, reason) VALUES (${id}, ${version}, ${rule.hook}, ${JSON.stringify(rule.conditions)}::jsonb,
    ${JSON.stringify(rule.effect)}::jsonb, ${rule.priority}, false, 'Written by the test')`.execute(migrator);
  await sql`INSERT INTO platform.supply_rule_tenants (supply_rule_id, version, tenant_id)
    VALUES (${id}, ${version}, ${alpha.id})`.execute(migrator);
  for (const [role, sourceId] of rule.sources) {
    await sql`INSERT INTO platform.supply_rule_sources (supply_rule_id, version, role, supply_source_id)
      VALUES (${id}, ${version}, ${role}, ${sourceId})`.execute(migrator);
  }
}

/** Writes a rule of alpha at version 1 as velexis_migrator, as PBE-089's service writes it. */
async function insertRule(rule: RuleValues): Promise<string> {
  const id = newId("rul");
  await sql`INSERT INTO platform.supply_rules (id, environment, state, version, hook, conditions, effect, priority,
    all_tenants) VALUES (${id}, 'test', 'on', 1, ${rule.hook}, ${JSON.stringify(rule.conditions)}::jsonb,
    ${JSON.stringify(rule.effect)}::jsonb, ${rule.priority}, false)`.execute(migrator);
  await writeVersion(id, 1, rule);
  return id;
}

/** The adjusting rule of the money case: Iberia's fares of alpha's Velexis source by `percentage`. */
const adjusting = (percentage: string): RuleValues => ({
  hook: "post-action",
  conditions: { carriers: ["IB"] },
  effect: { adjust_price: { percentage } },
  priority: 20,
  sources: [["condition", alpha.sourceId]],
});

/**
 * Rules of every effect that match the booked offer (Iberia, Madrid to Orly) and its source: had they run at Price,
 * the source would be removed, the carrier blocked and the fare adjusted again; and the pinned rule's version 2.
 */
async function rulesOfEveryEffect(pinned: string): Promise<string[]> {
  const named = [["condition", alpha.sourceId]] as const;
  const ids = [
    await insertRule({
      hook: "pre-action",
      conditions: { origins: ["MAD"] },
      effect: { exclude_source: {} },
      priority: 1,
      sources: named,
    }),
    await insertRule({
      hook: "pre-action",
      conditions: { origins: ["MAD"] },
      effect: { set_deadline: { milliseconds: 1_000 } },
      priority: 2,
      sources: named,
    }),
    await insertRule({
      hook: "post-action",
      conditions: { carriers: ["IB"], origins: ["MAD"] },
      effect: { block_carrier: {} },
      priority: 3,
      sources: named,
    }),
    await insertRule({ ...adjusting(CHANGED_PERCENTAGE), priority: 4 }),
    await insertRule({
      hook: "post-merge",
      conditions: { carriers: ["IB"] },
      effect: { set_share: { percent: 10 } },
      priority: 5,
      sources: named,
    }),
    await insertRule({
      hook: "post-merge",
      conditions: { carriers: ["IB"] },
      effect: { prefer_source: { minimumSaving: "1.0000", currency: "EUR" } },
      priority: 6,
      sources: [["preferred", alpha.sourceId]],
    }),
  ];
  await writeVersion(pinned, 2, adjusting(CHANGED_PERCENTAGE));
  await migrator
    .updateTable("platform.supply_rules")
    .set({ version: 2, effect: JSON.stringify({ adjust_price: { percentage: CHANGED_PERCENTAGE } }) })
    .where("id", "=", pinned)
    .execute();
  return ids;
}

/** Issues a secret test key of alpha as the platform does. */
async function issueKey(tenantId: string, scopes: readonly string[] = []): Promise<string> {
  const key = newApiKey("sk");
  await migrator
    .insertInto("platform.api_keys")
    .values({
      id: newId("key"),
      tenant_id: tenantId,
      name: "Server (test)",
      kind: "secret",
      environment: "test",
      prefix: key.slice(0, 14),
      key_hash: hashApiKey(key, testApiCredentials().pepper),
      last4: key.slice(-4),
      ...(scopes.length === 0 ? {} : { scopes: [...scopes] }),
    })
    .execute();
  return key;
}

/** Alpha with its Stripe connection on Velexis's account, its keys, and its Amadeus connection on Velexis's account. */
async function writeAlpha(): Promise<void> {
  const accountId = newId("ama");
  const { ciphertext, kekId } = await encryptValue(randomBytes(24).toString("base64url"), {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${accountId}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id: accountId,
    name: "Velexis test",
    environment: "test",
    base_url: "https://test.travel.api.amadeus.com",
    client_id: `velexis-test-${randomBytes(4).toString("hex")}`,
    client_secret_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
  });
  const tenantId = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id: tenantId, key: "alpha", name: "Alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  await migrator
    .insertInto("platform.payment_provider_connections")
    .values({
      id: newId("ppc"),
      tenant_id: tenantId,
      provider: "stripe",
      environment: "test",
      account_mode: "velexis",
      capture_mode: "manual",
      is_default: true,
      status: "active",
      statement_descriptor_suffix: "ALPHA TRAVEL",
    })
    .execute();
  const connectionId = await setAmadeusConnection(
    { migrator, publisher: redis.client },
    {
      tenantId,
      source: "velexis",
      amadeusAccountId: accountId,
      officeIds: [`NCE1A${randomBytes(2).toString("hex").toUpperCase()}`],
    },
  );
  const { supply_source_id: sourceId } = await migrator
    .selectFrom("platform.supplier_connections")
    .select("supply_source_id")
    .where("id", "=", connectionId)
    .executeTakeFirstOrThrow();
  if (sourceId === null) {
    throw new Error("the builder wrote no supply source");
  }
  const { supply_id: supplyId } = await migrator
    .selectFrom("platform.supply_source_ids")
    .select("supply_id")
    .where("supply_source_id", "=", sourceId)
    .where("retired_at", "is", null)
    .executeTakeFirstOrThrow();
  alpha = {
    id: tenantId,
    sk: await issueKey(tenantId),
    console: await issueKey(tenantId, [
      "console:automation",
      "bookings:read",
      "bookings:write",
      "bookings:issue",
      "bookings:cancel",
      "queues:read",
    ]),
    sourceId,
    supplyId,
  };
  await inAlpha(async (trx) => {
    await seedStorefrontSettings(trx, { name: "Alpha Travel", defaultCurrency: "EUR", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
    // The staff issue the tickets (console.bookings.issue), as in console-leak-walk.int.test.ts. The alert address
    // gives every staff alert a recipient, so a `StaffAlerts` entry is a `notifications` row the tests count: without
    // one (alpha has no owner, and the API has no OPS_ALERT_EMAIL) StaffRecipients would only log and write nothing.
    await trx
      .updateTable("storefront_settings")
      .set({
        terms_version: TERMS_VERSION,
        privacy_version: PRIVACY_VERSION,
        ticketing_policy: "manual_review",
        ops_alert_email: ALPHA_OPS,
      })
      .execute();
  });
}

const inAlpha = <T>(work: (trx: Transaction<TenantDatabase>) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, "tenant_alpha", work);

const post = (path: string, key: string, body: object, headers: Readonly<Record<string, string>> = {}) =>
  request(api.server)
    .post(path)
    .set({ "X-Api-Key": key, "Idempotency-Key": randomUUID(), ...headers })
    .send(body);

/** The console scope of alpha's console key, with the end user's address and browser as the OTA admin sends them. */
const CONSOLE = (): Record<string, string> => ({
  "X-Api-Key": alpha.console,
  "X-Velexis-Scope": "console",
  "X-Velexis-End-User-IP": "198.51.100.23",
  "X-Velexis-End-User-Agent": "Mozilla/5.0 (hooks with stored rules)",
});

/** Each search of the file departs on its own day, so no two searches share a request. */
let day = 0;

/** A search of alpha, Madrid to Orly, with an empty Redis; answers the response, the search row and its offers. */
async function search() {
  await redis.client.flushdb();
  day += 1;
  const departure = new Date(Date.UTC(2027, 4, 1) + day * 86_400_000).toISOString().slice(0, 10);
  const res = await post("/v1/flight-searches", alpha.sk, {
    mode: "simple",
    originLocationCode: "MAD",
    destinationLocationCode: "ORY",
    departureDate: departure,
    adults: 1,
  });
  return await inAlpha(async (trx) => {
    const row = await trx
      .selectFrom("flight_searches")
      .select(["id", "status", "error_code"])
      .where(sql<boolean>`departure_date = ${departure}::date`)
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow();
    await trx
      .updateTable("flight_offers")
      .set({
        payload: sql`jsonb_set(payload, '{lastTicketingDate}', to_jsonb(${LAST_TICKETING_DATE}::text))`,
        last_ticketing_date: LAST_TICKETING_DATE,
      })
      .where("search_id", "=", row.id)
      .execute();
    const offers = await trx
      .selectFrom("flight_offers")
      .select(["id", "amadeus_offer_id", "supplier", "supply_id"])
      .where("search_id", "=", row.id)
      .orderBy("amadeus_offer_id")
      .execute();
    const sources = await trx
      .selectFrom("flight_search_sources")
      .select(["supply_id", "outcome"])
      .where("search_id", "=", row.id)
      .execute();
    return { res, search: row, offers, sources };
  });
}

/** The stored offer 2 (Iberia's) of a search. */
function iberiaOf(found: Awaited<ReturnType<typeof search>>) {
  const offer = found.offers.find((row) => row.amadeus_offer_id === "2");
  if (offer === undefined) {
    throw new Error("the search stored no Iberia offer");
  }
  return offer;
}

/** A stored priced offer's amounts, adjustment and pins. */
async function storedPriced(pricedOfferId: string) {
  return await inAlpha((trx) =>
    trx
      .selectFrom("priced_offers")
      .select([
        "offer_id as offerId",
        "supplier",
        "supply_id as supplyId",
        "currency",
        sql<string>`net_total::text`.as("netTotal"),
        sql<string>`selling_total::text`.as("sellingTotal"),
        sql<string | null>`price_adjustment::text`.as("priceAdjustment"),
        "price_rule_versions as priceRuleVersions",
      ])
      .where("id", "=", pricedOfferId)
      .executeTakeFirstOrThrow(),
  );
}

/** What no money action may change: the booking's amounts, supplier and supply id, and its travellers. */
async function moneyOf(bookingId: string) {
  return await inAlpha(async (trx) => ({
    booking: await trx
      .selectFrom("bookings")
      .select([
        sql<string>`total_amount::text`.as("total"),
        sql<string>`net_amount::text`.as("net"),
        sql<string | null>`net_base_amount::text`.as("netBase"),
        sql<string | null>`net_fees_amount::text`.as("netFees"),
        sql<string | null>`net_services_amount::text`.as("netServices"),
        sql<string>`taxes_amount::text`.as("taxes"),
        sql<string>`fees_amount::text`.as("fees"),
        sql<string>`markup_amount::text`.as("markup"),
        sql<string>`ancillaries_amount::text`.as("ancillaries"),
        sql<string>`card_fee_amount::text`.as("cardFee"),
        "currency",
        "supplier",
        "supply_id as supplyId",
        "priced_offer_id as pricedOfferId",
        "travelers_count as travelersCount",
      ])
      .where("id", "=", bookingId)
      .executeTakeFirstOrThrow(),
    travellers: await trx
      .selectFrom("booking_travelers")
      .select([
        "amadeus_traveler_id as travelerId",
        "first_name as firstName",
        "last_name as lastName",
        sql<string | null>`date_of_birth::text`.as("dateOfBirth"),
        "gender",
        "traveler_type as travelerType",
        "document_last4 as documentLast4",
      ])
      .where("booking_id", "=", bookingId)
      .orderBy("amadeus_traveler_id")
      .execute(),
  }));
}

/**
 * The tenant's staff alerts (`StaffAlerts` writes the outbox row `staff.manual_review`), read through tenantTx: the
 * booking and the dedupe key of each, in the order written.
 */
async function staffAlerts(): Promise<Array<{ bookingId: string | null; dedupeKey: string | null }>> {
  return await inAlpha((trx) =>
    trx
      .selectFrom("notifications")
      .select(["booking_id as bookingId", "dedupe_key as dedupeKey"])
      .where("template_key", "=", STAFF_ALERT_TEMPLATE)
      .orderBy("created_at")
      .orderBy("id")
      .execute(),
  );
}

/** The staff alerts written since `before` (an earlier `staffAlerts()`), by their dedupe keys. */
async function staffAlertsSince(before: ReadonlyArray<{ dedupeKey: string | null }>) {
  const known = new Set(before.map((alert) => alert.dedupeKey));
  return (await staffAlerts()).filter((alert) => !known.has(alert.dedupeKey));
}

/**
 * The one staff alert a booking gets by design: alpha's ticketing policy `manual_review` alerts the staff at Create
 * order (booking-orchestrator.service.ts, `manual_review_policy`), whatever the rules.
 */
const policyAlert = (bookingId: string) => ({
  bookingId,
  dedupeKey: `staff.manual_review:${bookingId}:manual_review_policy`,
});

/** The API's `supply.hook_failed` lines written since line `from` of its log. */
const hookEvents = (from: number) =>
  api.sink
    .records()
    .slice(from)
    .filter((line) => line["msg"] === HOOK_FAILED_EVENT);

/** The fields of a failing hook's event (supply-engine.ts `hookFailed`): ids and names only. */
function eventOf(fields: {
  readonly hook: string;
  readonly action: string;
  readonly source: string | null;
  readonly supplyId: string | null;
  readonly handler: string;
  readonly closed: boolean;
  readonly operation: string;
}) {
  return { ...fields, failure: "threw", tenantId: alpha.id, environment: "test" };
}

/** A paid guest checkout of `pricedOfferId` (traveller, contact, special request, card confirmed on the fake). */
async function paidCheckout(pricedOfferId: string) {
  const traveller = buildTravelerInput();
  const created = await post("/v1/checkouts", alpha.sk, { pricedOfferId });
  expect(created.status, JSON.stringify(created.body).slice(0, 400)).toBe(201);
  const checkout = `/v1/checkouts/${(created.body as { id: string }).id}`;
  for (const [path, body] of [
    ["travelers", { travelers: [traveller] }],
    ["contacts", { contacts: [buildContactInput()] }],
    ["remarks", { remarks: [buildRemarkInput()] }],
  ] as const) {
    const res = await request(api.server)
      .put(`${checkout}/${path}`)
      .set({ "X-Api-Key": alpha.sk })
      .send(body);
    expect([path, res.status]).toEqual([path, 200]);
  }
  const payment = await post(`${checkout}/payments`, alpha.sk, { method: "card", termsAccepted: true });
  expect(payment.status, JSON.stringify(payment.body).slice(0, 400)).toBe(201);
  const paid = payment.body as { providerPaymentId: string; amount: { amount: string } };
  stripe.update(
    paid.providerPaymentId,
    buildStripeConfirmation(Math.round(Number(paid.amount.amount) * 100)),
  );
  return { checkout, traveller };
}

/** The booking's current ETag in the console (not walked). */
async function etagOf(bookingId: string): Promise<string> {
  const res = await request(api.server).get(`/v1/console/bookings/${bookingId}`).set(CONSOLE());
  return typeof res.headers["etag"] === "string" ? res.headers["etag"] : '"1"';
}

/** Moves the booking's last synchronisation two minutes back, so the one order read per minute is not throttled. */
async function aWhileLater(bookingId: string): Promise<void> {
  await inAlpha((trx) =>
    trx
      .updateTable("bookings")
      .set({ last_synced_at: new Date(Date.now() - 2 * 60_000), sync_claimed_at: null })
      .where("id", "=", bookingId)
      .execute(),
  );
}

/**
 * The console's booking operations that reach the stub, in a booking's order, each with the engine's action it runs:
 * a refresh (Read order), a change of contacts (Update order), the issuance (Request ticketing) and the cancellation
 * (Cancel or release). Answers each operation's name, status and the actions the engine ran for it.
 */
async function servicing(bookingId: string, engine: SupplyEngine) {
  const actions = [
    "readOrder",
    "updateOrder",
    "requestTicketing",
    "cancelOrRelease",
    "checkPayable",
  ] as const;
  const spies = actions.map((action) => [action, vi.spyOn(engine, action)] as const);
  const booking = `/v1/console/bookings/${bookingId}`;
  const operations: Array<readonly [string, () => Promise<Response>]> = [
    [
      "console.bookings.get (refresh)",
      async () => {
        await aWhileLater(bookingId);
        return await request(api.server).get(`${booking}?refresh=true`).set(CONSOLE());
      },
    ],
    [
      "console.bookings.patch (contacts)",
      async () =>
        await request(api.server)
          .patch(booking)
          .set({ ...CONSOLE(), "Idempotency-Key": randomUUID(), "If-Match": await etagOf(bookingId) })
          .send({
            contacts: [
              {
                addresseeName: { firstName: "TESTA", lastName: "SAMPLE" },
                purpose: "STANDARD",
                emailAddress: "new-phone@example.com",
                phones: [{ deviceType: "MOBILE", countryCallingCode: "46", number: "709876543" }],
                language: "en",
              },
            ],
            reason: "The traveller's new phone number.",
          }),
    ],
    [
      "console.bookings.issue",
      async () =>
        await post(
          `${booking}/issuance`,
          alpha.console,
          { reason: "Issued at the traveller's request." },
          { ...CONSOLE(), "If-Match": await etagOf(bookingId) },
        ),
    ],
    [
      "console.bookings.cancel",
      async () =>
        await post(
          `${booking}/cancellation`,
          alpha.console,
          { reasonCode: "customer_request", reason: "The traveller cancelled." },
          { ...CONSOLE(), "If-Match": await etagOf(bookingId) },
        ),
    ],
  ];
  const ran: Array<{
    name: string;
    status: number;
    actions: string[];
    money: Awaited<ReturnType<typeof moneyOf>>;
  }> = [];
  for (const [name, operation] of operations) {
    for (const [, spy] of spies) {
      spy.mockClear();
    }
    const res = await operation();
    ran.push({
      name,
      status: res.status,
      actions: spies.filter(([, spy]) => spy.mock.calls.length > 0).map(([action]) => action),
      money: await moneyOf(bookingId),
    });
  }
  return ran;
}

beforeAll(async () => {
  preloadOpenApiDocument();
  [db, redis, keys, stripe] = await Promise.all([
    createTestDatabase(),
    useRedis(),
    testKeyProvider(),
    startFakeStripe(),
  ]);
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-writer",
    logger: { error: () => undefined },
    max: 2,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  stub = await startAmadeusStub();
  await writeAlpha();
  api = await createTestApp({
    database: db,
    redis,
    env: {
      AMADEUS_BASE_URL_TEST: stub.url,
      STRIPE_SECRET_KEY_TEST: STRIPE_SECRET_KEY,
      STRIPE_PUBLISHABLE_KEY_TEST: STRIPE_PUBLISHABLE_KEY,
    },
    imports: [amadeusLimitsModule(), stripeEndpointModule(stripe.endpoint)],
  });
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await api?.close();
  await stub?.stop();
  await stripe?.close();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

beforeEach(async () => {
  // Each test starts from no rule and an empty Redis (no cached rule list, no single flight).
  await migrator.updateTable("platform.supply_rules").set({ state: "off" }).execute();
  await redis.client.flushdb();
});
afterEach(() => vi.restoreAllMocks());

/** The API's engine and its bound handlers, as the API's module provides them. */
const apiEngine = () => api.app.get(SupplyEngine, { strict: false });
const apiBindings = () =>
  api.app.get<string, readonly HookBinding[]>(SUPPLY_HOOK_BINDINGS, { strict: false });

describe("money-hooks-cannot-mutate", () => {
  it(
    "[OBE-194 AC2] with stored rules of every effect that match the booked offer and its source, Create order is not refused and no money or servicing action changes an amount, the supplier or a traveller",
    async () => {
      // The priced offer is priced under one adjusting rule, which it pins.
      const pinned = await insertRule(adjusting(PINNED_PERCENTAGE));
      const found = await search();
      expect(found.res.status).toBe(201);
      const offer = iberiaOf(found);
      await redis.client.flushdb();
      const priced = await post("/v1/priced-offers", alpha.sk, { offerIds: [offer.id] });
      expect(priced.status, JSON.stringify(priced.body).slice(0, 400)).toBe(201);
      const pricedOfferId = (priced.body as { id: string }).id;
      const adjustment = new Money(IB_NET)
        .times(PINNED_PERCENTAGE)
        .dividedBy(100)
        .toDecimalPlaces(2, Money.ROUND_HALF_UP)
        .toFixed(2);
      const cost = new Money(IB_NET).plus(adjustment).toFixed(2);
      const pricedRow = await storedPriced(pricedOfferId);
      expect(pricedRow).toEqual({
        offerId: offer.id,
        supplier: offer.supplier,
        supplyId: offer.supply_id,
        currency: "EUR",
        netTotal: cost,
        // The default markup rule (0 %) sells at the cost price.
        sellingTotal: cost,
        priceAdjustment: adjustment,
        priceRuleVersions: [{ id: pinned, version: 1 }],
      });
      expect(offer).toMatchObject({ supplier: "amadeus", supply_id: alpha.supplyId });

      // After the price is stored: rules of every effect that match the offer and its source, and the pinned rule's
      // version 2. Had any run at a money action, the order would be refused or its amounts changed.
      const ruleIds = await rulesOfEveryEffect(pinned);
      await redis.client.flushdb();
      const read = await api.app.get(VelexisSupplyRulesReader, { strict: false }).rules(alpha.id, "test");
      expect(read.rules.map((rule) => rule.id).sort()).toEqual([...ruleIds, pinned].sort());
      expect(read.refused).toEqual([]);

      const engine = apiEngine();
      const createOrder = vi.spyOn(engine, "createOrder");
      const checkPayable = vi.spyOn(engine, "checkPayable");
      const { checkout, traveller } = await paidCheckout(pricedOfferId);
      const alertsBefore = await staffAlerts();
      const completed = await post(`${checkout}/complete`, alpha.sk, {});
      expect(completed.status, JSON.stringify(completed.body).slice(0, 600)).toBe(201);
      expect([createOrder.mock.calls.length, checkPayable.mock.calls.length]).toEqual([1, 1]);
      const bookingId = (completed.body as { booking: { id: string } }).booking.id;

      // The booking's amounts are the priced offer's (with its pinned adjustment), its supplier and supply id the
      // offer's, its traveller as entered; the priced offer keeps its amounts and pins.
      const money = await moneyOf(bookingId);
      expect(money.booking).toMatchObject({
        total: pricedRow.sellingTotal,
        net: pricedRow.netTotal,
        currency: pricedRow.currency,
        supplier: offer.supplier,
        supplyId: offer.supply_id,
        pricedOfferId,
        travelersCount: 1,
      });
      expect(
        new Money(money.booking.netBase ?? "0")
          .plus(money.booking.netFees ?? "0")
          .plus(money.booking.taxes)
          .toFixed(2),
      ).toBe(pricedRow.netTotal);
      expect(money.travellers).toEqual([
        {
          travelerId: traveller.travelerId,
          firstName: traveller.name?.firstName,
          lastName: traveller.name?.lastName,
          dateOfBirth: traveller.dateOfBirth,
          gender: traveller.gender,
          travelerType: "ADULT",
          documentLast4: (traveller.documents?.[0]?.number ?? "").slice(-4),
        },
      ]);
      expect(await storedPriced(pricedOfferId)).toEqual(pricedRow);

      // The console's servicing operations on the stub: each reaches its engine action and changes none of them.
      const ran = await servicing(bookingId, engine);
      expect(ran.map(({ name, status, actions }) => [name, status >= 200 && status < 300, actions])).toEqual([
        ["console.bookings.get (refresh)", true, ["readOrder"]],
        ["console.bookings.patch (contacts)", true, ["updateOrder"]],
        ["console.bookings.issue", true, ["readOrder", "requestTicketing"]],
        ["console.bookings.cancel", true, ["readOrder", "cancelOrRelease"]],
      ]);
      for (const step of ran) {
        expect([step.name, step.money]).toEqual([step.name, money]);
      }
      expect(await storedPriced(pricedOfferId)).toEqual(pricedRow);
      // With the read working, the completion and the servicing write one staff alert, the ticketing policy's: the
      // control of hook-failure-never-blocks-servicing's staff alerts.
      expect(await staffAlertsSince(alertsBefore)).toEqual([policyAlert(bookingId)]);
    },
    JOURNEY_TIMEOUT_MS,
  );

  it("[OBE-194 AC2] every handler the API's engine binds is at a point of Search or Price: none at a money or servicing action", () => {
    const bindings = apiBindings();
    expect(bindings.length).toBeGreaterThan(0);
    for (const binding of bindings) {
      expect([binding.name, binding.action, ACTION_POLICIES[binding.action].money]).toEqual([
        binding.name,
        expect.stringMatching(/^(?:search|price)$/),
        false,
      ]);
    }
    // The real handlers are bound: the selection, the carrier rules and OBE-192's price rules.
    expect(new Set(bindings.map((binding) => binding.name))).toEqual(
      new Set([SUPPLIER_SELECTION, CARRIER_RULES, PRICE_RULES]),
    );
    const engine = apiEngine();
    const money = SUPPLY_ACTIONS.filter((action) => ACTION_POLICIES[action].money);
    expect(money.length).toBeGreaterThan(0);
    for (const action of money) {
      for (const hook of HOOKS) {
        expect([action, hook, engine.handlersAt(action, hook)]).toEqual([action, hook, []]);
      }
    }
  });
});

describe("hook-failure-fails-closed", () => {
  /** Makes the first rule read fail: the platform's read, under an empty Redis, so the real cache and reader run. */
  function failFirstRead(message: string) {
    return vi
      .spyOn(api.app.get(PlatformReadRepository, { strict: false }), "velexisSupplyRules")
      .mockRejectedValue(new Error(message));
  }

  /** Lets the first `reads` rule reads of the cache through and makes the next one fail: the price rules' read. */
  function failReadAfter(reads: number, message: string) {
    const cache = api.app.get(PlatformCache, { strict: false });
    const original = cache.velexisSupplyRules.bind(cache);
    const spy = vi.spyOn(cache, "velexisSupplyRules");
    for (let index = 0; index < reads; index += 1) {
      spy.mockImplementationOnce(original);
    }
    return spy.mockRejectedValue(new Error(message));
  }

  /** The one event, with no rule, no error text and no payload in it. */
  function expectOneEvent(from: number, expected: ReturnType<typeof eventOf>, words: readonly string[]) {
    const events = hookEvents(from);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ ...expected, level: 50 });
    const written = JSON.stringify(events);
    for (const word of ["rul_", "payload", "Error", ...words]) {
      expect(written).not.toContain(word);
    }
  }

  it(
    "[OBE-194 AC2] a rule read that fails fails flights.search closed: 503, the search failed, no offer stored, one event naming the handler that read",
    async () => {
      const rule = await insertRule(adjusting(PINNED_PERCENTAGE));
      for (const [variant, fail, handler, hook, source] of [
        ["first read", failFirstRead, SUPPLIER_SELECTION, "pre-action", null],
        // The selection, the settings resolver and the carrier rules read first; the price rules' read fails.
        [
          "price rules' read",
          (message: string) => failReadAfter(3, message),
          PRICE_RULES,
          "post-action",
          "amadeus",
        ],
      ] as const) {
        const message = `platform read failed ${randomUUID()}`;
        const from = api.sink.lines.length;
        await redis.client.flushdb();
        const read = fail(message);
        const closed = await search();
        expect([variant, closed.res.status, closed.res.body.error?.code]).toEqual([
          variant,
          503,
          "SERVICE_UNAVAILABLE",
        ]);
        expect(read).toHaveBeenCalled();
        expect(closed.search).toMatchObject({ status: "failed", error_code: "SERVICE_UNAVAILABLE" });
        expect(closed.offers).toEqual([]);
        expect(closed.sources).toEqual([{ supply_id: alpha.supplyId, outcome: "failed" }]);
        expectOneEvent(
          from,
          eventOf({
            hook,
            action: "search",
            source,
            supplyId: source === null ? null : alpha.supplyId,
            handler,
            closed: true,
            operation: "flights.search",
          }),
          [message, rule],
        );
        vi.restoreAllMocks();
      }
    },
    JOURNEY_TIMEOUT_MS,
  );

  it(
    "[OBE-194 AC2] a rule read that fails fails flights.price closed: 503, nothing priced, one event naming the handler that read",
    async () => {
      const rule = await insertRule(adjusting(PINNED_PERCENTAGE));
      const offer = iberiaOf(await search());
      for (const [variant, fail, handler] of [
        ["first read", failFirstRead, CARRIER_RULES],
        ["price rules' read", (message: string) => failReadAfter(1, message), PRICE_RULES],
      ] as const) {
        const message = `platform read failed ${randomUUID()}`;
        const from = api.sink.lines.length;
        await redis.client.flushdb();
        fail(message);
        const res = await post("/v1/priced-offers", alpha.sk, { offerIds: [offer.id] });
        expect([variant, res.status, res.body.error?.code]).toEqual([variant, 503, "SERVICE_UNAVAILABLE"]);
        const priced = await inAlpha((trx) =>
          trx.selectFrom("priced_offers").select("id").where("offer_id", "=", offer.id).execute(),
        );
        expect(priced).toEqual([]);
        expectOneEvent(
          from,
          eventOf({
            hook: "post-action",
            action: "price",
            source: "amadeus",
            supplyId: alpha.supplyId,
            handler,
            closed: true,
            operation: "flights.price",
          }),
          [message, rule],
        );
        vi.restoreAllMocks();
      }
      // Without the failure the same offer is priced (control).
      await redis.client.flushdb();
      expect((await post("/v1/priced-offers", alpha.sk, { offerIds: [offer.id] })).status).toBe(201);
    },
    JOURNEY_TIMEOUT_MS,
  );

  it(
    "[OBE-194 AC2] a rule read that fails fails OBE-192's upsell closed: 503, no upsold offer stored, one event naming the handler that read",
    async () => {
      const rule = await insertRule(adjusting(PINNED_PERCENTAGE));
      const offer = iberiaOf(await search());
      const upsold = () =>
        inAlpha((trx) =>
          trx
            .selectFrom("flight_offers")
            .innerJoin("offer_upsells", "offer_upsells.id", "flight_offers.upsell_id")
            .select("flight_offers.id")
            .where("offer_upsells.base_offer_id", "=", offer.id)
            .execute(),
        );
      for (const [variant, fail, handler] of [
        ["first read", failFirstRead, CARRIER_RULES],
        ["price rules' read", (message: string) => failReadAfter(1, message), PRICE_RULES],
      ] as const) {
        const message = `platform read failed ${randomUUID()}`;
        const from = api.sink.lines.length;
        await redis.client.flushdb();
        fail(message);
        const res = await post(`/v1/flight-offers/${offer.id}/upsells`, alpha.sk, {});
        expect([variant, res.status, res.body.error?.code]).toEqual([variant, 503, "SERVICE_UNAVAILABLE"]);
        expect(await upsold()).toEqual([]);
        expectOneEvent(
          from,
          eventOf({
            hook: "post-action",
            action: "price",
            source: "amadeus",
            supplyId: alpha.supplyId,
            handler,
            closed: true,
            operation: "flights.upsell",
          }),
          [message, rule],
        );
        vi.restoreAllMocks();
      }
      // Without the failure the same offer is upsold, and its upsold offers stored (control).
      await redis.client.flushdb();
      expect((await post(`/v1/flight-offers/${offer.id}/upsells`, alpha.sk, {})).status).toBe(200);
      expect((await upsold()).length).toBeGreaterThan(0);
    },
    JOURNEY_TIMEOUT_MS,
  );
});

describe("hook-failure-never-blocks-servicing", () => {
  it(
    "[OBE-194 AC2] with the rule read failing, the API's servicing actions go on with their adapter's answers, read no rule, and write no event and no staff alert",
    async () => {
      // As in the money case: priced under one adjusting rule, then rules of every effect that match the offer.
      const pinned = await insertRule(adjusting(PINNED_PERCENTAGE));
      const offer = iberiaOf(await search());
      await redis.client.flushdb();
      const priced = await post("/v1/priced-offers", alpha.sk, { offerIds: [offer.id] });
      expect(priced.status).toBe(201);
      expect(await rulesOfEveryEffect(pinned)).toHaveLength(6);
      const { checkout } = await paidCheckout((priced.body as { id: string }).id);
      const alertsBefore = await staffAlerts();

      // From here every rule read fails: the completion (Create order, Check payable) and the console's servicing.
      await redis.client.flushdb();
      const read = vi
        .spyOn(api.app.get(PlatformReadRepository, { strict: false }), "velexisSupplyRules")
        .mockRejectedValue(new Error(`platform read failed ${randomUUID()}`));
      const from = api.sink.lines.length;
      const engine = apiEngine();
      const checkPayable = vi.spyOn(engine, "checkPayable");
      const completed = await post(`${checkout}/complete`, alpha.sk, {});
      expect(completed.status, JSON.stringify(completed.body).slice(0, 600)).toBe(201);
      expect(checkPayable).toHaveBeenCalledOnce();
      const bookingId = (completed.body as { booking: { id: string } }).booking.id;
      const ran = await servicing(bookingId, engine);
      expect(ran.map(({ name, status, actions }) => [name, status >= 200 && status < 300, actions])).toEqual([
        ["console.bookings.get (refresh)", true, ["readOrder"]],
        ["console.bookings.patch (contacts)", true, ["updateOrder"]],
        ["console.bookings.issue", true, ["readOrder", "requestTicketing"]],
        ["console.bookings.cancel", true, ["readOrder", "cancelOrRelease"]],
      ]);
      // No real handler reads a rule there, so the failing read is never reached: no event, and no staff alert but the
      // one the booking gets by design (the ticketing policy's, as in the money case with the read working).
      expect(read).not.toHaveBeenCalled();
      expect(hookEvents(from)).toEqual([]);
      expect(await staffAlertsSince(alertsBefore)).toEqual([policyAlert(bookingId)]);
    },
    JOURNEY_TIMEOUT_MS,
  );

  it("[OBE-194 AC2] a hook that fails on a servicing action writes one supply.hook_failed event, closed false, with no payload, and no staff alert; the action answers its adapter's outcome", async () => {
    await insertRule(adjusting(PINNED_PERCENTAGE));
    const reader = api.app.get(VelexisSupplyRulesReader, { strict: false });
    const OBSERVED: readonly ObservedAction[] = [
      "checkPayable",
      "requestTicketing",
      "readOrder",
      "cancelOrRelease",
      "serviceRequest",
      "updateOrder",
    ];
    expect(new Set(OBSERVED)).toEqual(
      new Set(
        SUPPLY_ACTIONS.filter(
          (action) => ACTION_POLICIES[action].onHookFailure === "go_on" && action !== "findOrder",
        ),
      ),
    );
    // The test's observers (the launch binds no rule to a booking action): one at each of the twelve servicing points,
    // each reading Velexis's stored rules of the call's tenant through the API's real reader.
    const OBSERVER = "stored rules observer (OBE-194 test)";
    const observers = OBSERVED.flatMap((action) =>
      (["pre-action", "post-action"] as const).map(
        (hook) =>
          ({
            name: OBSERVER,
            hook,
            action,
            run: async (input: { call: { tenantId: string; environment: "test" | "live" } }) => {
              await reader.rules(input.call.tenantId, input.call.environment);
            },
          }) as unknown as HookBinding,
      ),
    );
    expect(observers).toHaveLength(12);
    const fake = new FakeAdapter({ supplier: "amadeus" });
    const directory: SourceDirectory = {
      sources: () => Promise.reject(new Error("a servicing action reads no sources")),
      adapter: (supplier: string) => {
        if (supplier !== "amadeus") {
          throw new UnknownSupplierError(supplier);
        }
        return fake as unknown as RegisteredAdapter;
      },
    };
    const logger = { setContext: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const engine = new SupplyEngine(
      directory,
      [...apiBindings(), ...observers],
      logger as unknown as PinoLogger,
    );
    const alertsBefore = await staffAlerts();
    const traveller = `SAMPLE${randomBytes(3).toString("hex").toUpperCase()}`;
    const asked = () => ({
      bookingId: "bkg_01JF000000000000000000OBE1",
      travellers: [{ firstName: "TESTA", lastName: traveller }],
      amount: { total: "321.09", currency: "EUR" },
    });
    const row = { supplier: "amadeus", supplyId: alpha.supplyId };
    const context = fakeCallContext({ tenantId: alpha.id, environment: "test", operation: "bookings.sync" });
    const runAll = async () => {
      const answers: Array<[BookingAction, unknown]> = [];
      for (const action of OBSERVED) {
        const outcome = ACTION_POLICIES[action].outcomes[1] ?? ACTION_POLICIES[action].outcomes[0];
        fake.scriptStep(action, { outcome } as never);
        const answer = await engine.run(action, context, row, asked());
        expect([action, answer]).toEqual([action, { outcome }]);
        answers.push([action, answer]);
      }
      return answers;
    };

    // Control: with the read working, the observers read the stored rules and nothing is logged.
    await redis.client.flushdb();
    await runAll();
    expect(logger.error).not.toHaveBeenCalled();
    expect(fake.calls.map((call) => ("action" in call ? call.action : undefined))).toEqual(
      OBSERVED.map((action) => `${action}.send`),
    );

    // The read fails: every action still answers its adapter's outcome, one event per failing point.
    await redis.client.flushdb();
    const message = `platform read failed ${randomUUID()}`;
    const read = vi
      .spyOn(api.app.get(PlatformReadRepository, { strict: false }), "velexisSupplyRules")
      .mockRejectedValue(new Error(message));
    await runAll();
    expect(read).toHaveBeenCalledTimes(12);
    expect(logger.error.mock.calls).toEqual(
      OBSERVED.flatMap((action) =>
        (["pre-action", "post-action"] as const).map((hook) => [
          eventOf({
            hook,
            action,
            source: "amadeus",
            supplyId: alpha.supplyId,
            handler: OBSERVER,
            closed: false,
            operation: "bookings.sync",
          }),
          HOOK_FAILED_EVENT,
        ]),
      ),
    );
    for (const other of [logger.warn, logger.info, logger.debug]) {
      expect(other).not.toHaveBeenCalled();
    }
    const written = JSON.stringify(logger.error.mock.calls);
    for (const word of [message, traveller, "321.09", "bkg_", "rul_", "payload", "Error"]) {
      expect(written).not.toContain(word);
    }
    // No staff alert: the tenant's outbox holds no new `staff.manual_review` row.
    expect(await staffAlertsSince(alertsBefore)).toEqual([]);
  });
});
