// The golden baseline of today's Amadeus booking calls (OBE-124; multi-supplier plan §4.2 "Proof" and the exit of P3,
// plan key E3-01; ADR-0030 items 1 and 13, OADR-0019 items 1 and 2). Before the supplier interface and the ingestion
// engine take over the booking code, this file records what the seven booking calls send to Amadeus today, against the
// Amadeus stub, and fails on any difference afterwards: Flight Create Orders (create), Flight Order Issue (issue),
// Flight Order Management GET (read), DELETE (cancel) and PATCH (patch), Queue List and the read by reference.
//
// The scenarios are those of the nine files of test/integration/bookings/ that reach one of the seven calls (the list
// is in BOOKING_SCENARIOS below and in the pull request), run in-process with their set-up: the template clone
// (tenant_alpha), alpha on the Velexis test Amadeus account (the stub, also the account's base URL, so the worker's calls
// go there too) with its Velexis-mode Stripe connection and a secret test key, the storefront settings and the default
// markup rule as provisioning seeds them, the fake Stripe API of test/helpers/fake-stripe.ts, the API (createTestApp)
// and the worker (WorkerModule.forRoot, its schedulers removed), whose jobs the scenarios add or promote as the nine
// files do. Every booking is made as complete-stripe.int.test.ts makes it: a priced offer of the stub's offer 2, a
// guest checkout with its traveller, contact and special request, a card payment confirmed on the fake, and
// checkout.complete with the secret key; the states the other files seed (a failed issuance that is due, a booking to
// synchronise or to refresh, a stub order the airline changed) are then set on that booking. The traveller, the contact
// and the flight are fixed values here (random or relative to today in the nine files), so they need no placeholder;
// the flight leaves on a fixed day far ahead.
//
// Each scenario's file under test/supply/golden/booking/ holds:
//   - the API requests the scenario sends (its caller, never a key or a token, its method, path, stub scenario and
//     body) and the worker jobs it runs; never an answer (the lead's ruling S17);
//   - every Amadeus request the API and the worker send during it: method, path, query and body, read by a spy on
//     `globalThis.fetch` that passes every call through (the stub's `requests()` records no body; AMADEUS_FETCH calls
//     `fetch` at each request). The token request, whose body holds the client secret, is left out, and no header is
//     recorded. A body is written as it was sent, except that a document number keeps its last 4 characters and the
//     forms of payment are written as the call log's redactor (`redactPayload`) leaves them: an order paid by airline
//     card is recorded as the call log stores it, never as sent. A document number keeps its last 4 characters only
//     when it is one of the test's synthetic numbers, sent unchanged, so the whole number is still compared;
//   - the `supplier_requests` rows the scenario wrote, on the columns of COLUMNS: those of OBE-109 and `supply_id`,
//     which the common call log writes on every call since OBE-149 (Proposed (lead), made after the owner's go for wave
//     79 and named in the wave's report, where the owner may change it; 2026-12-02: accepted with the owner's go for
//     wave 80).
// `GoldenPlaceholders` (this file's own copy: OBE-109's is not exported) replaces what differs from run to run, and only
// that: generated ids (`bkg_…`, numbered by first appearance), supply ids (`sup_…`), the stub's order ids, record
// locators and ticket numbers, the booking reference (also inside the remark `VELEXIS <reference>`), times of the run,
// durations and request ids. The rest is compared byte for byte.
//
// An Amadeus body is stored as its parsed value, for a readable diff; the test first checks that the body is exactly
// `JSON.stringify` of that value, so an equal file means a byte-equal body (apart from the masked numbers above). The
// files are JSON as Prettier prints it (`printGolden`), so `pnpm format:check` accepts them.
//
// Before any comparison, `expectNoSecrets` fails when a golden text would hold a card number, a security code, a token
// (the token request, a bearer token, a booking token of the run), the test account's client id or secret, a key of
// the set-up or an unmasked document number, so a recording cannot write one either.
//
// A difference fails the test, and the test never rewrites a golden file by itself: `toMatchFileSnapshot` compares,
// and a missing file fails too unless the run updates snapshots. A new recording is an explicit run that CI never does:
//   pnpm --filter @velexis/ota-backend test:int golden-booking -u
// and a golden file changes only in a task whose block names the difference (README §8).
//
// BOOKING_SCENARIOS: the scenarios of the nine files that reach one of the seven calls, with the golden file or files
// that hold their requests (step 1 of the block). Scenarios that send the same requests share a file: they differ in
// the database, the payment, the API's answer or the order of the stub's answers, none of which changes a request, or
// in an answer that a spy of their own makes up ("spy": the same requests, other call-log rows). A scenario whose calls
// are those of two files names both. A scenario that reaches none of the seven calls (the refusals before Amadeus,
// bookings.list, lookup, listEvents, a guest token's checks, a re-price refused before the order, a claim another
// holder has or decided first, a job of another tenant, a cancellation request for staff) is left out.
//   complete-stripe.int.test.ts
//     issue_at_booking ................................................................. complete/issue-at-booking.json
//     issue_after_payment; one order for two calls (one key, two keys); no transaction while Amadeus is called; the
//       capture's lock order; the record step's lock order .......................... complete/issue-after-payment.json
//     an order that cannot be recorded; CAPTURE_FAILED; the issuance a cancellation holds back (each the create alone)
//       ............................................................................. complete/issue-after-payment.json
//     manual_review ...................................................................... complete/manual-review.json
//     a sold-out refusal; the void that fails; a 4xx refusal; a refused order's lock order ..... complete/sold-out.json
//     an Amadeus 500, and a checkout whose booking it left pending; a 503, a reset connection, a 2xx that is no JSON
//       and a created order whose answer cannot be read (spy) ........................... complete/server-error.json
//     Flight Order Issue fails, the next attempt set ................................. complete/ticketing-failed.json
//     re-pricing a checkout with extras past the threshold ....................... complete/repriced-with-extras.json
//     a priced offer older than ten minutes; an unknown outcome after a re-price, with its lock order (spy: a 503)
//       ...................................................................... complete/repriced-after-ten-minutes.json
//   guest-access.int.test.ts
//     guest tokens at checkout.complete (a key caller, an edge guest) ............ complete/issue-after-payment.json
//     the edge guest of a 504 and its same-key replays ................................. complete/server-error.json
//   identification-numbers.int.test.ts
//     the forms of identification, then the customer's refresh; recorded without an issue (the create alone)
//       ......................................................................... complete/forms-of-identification.json
//   reconcile.int.test.ts
//     an order whose answer was lost but that exists (stub timeout); the capture's safety net; a stale claim whose
//       order exists; a search rate-limited at reconcile_until whose order exists; the found decision's lock order
//       .......................................................................................... reconcile/found.json
//     an order that was never created (stub timeout-lost); a stale claim whose order was never created; a complete
//       search of more than three PNRs that finds none; a Queue List that may leave PNRs out and a nearly full queue
//       (spy: padded answers); the not-found decision's lock order ...................... reconcile/not-found.json
//     PNRs with the lead traveller's name but not the booking's remark; a read Amadeus refuses and a read that keeps
//       timing out after reconcile_until (spy) ................................... reconcile/name-without-remark.json
//     an OTA without a booking queue ......................................................... reconcile/no-queue.json
//     a re-price accepted before the lost answer ..................... complete/repriced-after-ten-minutes.json (the
//       pricing and the order), then reconcile/not-found.json (the searches)
//     an adopted claim whose re-price lowered the price before the order was sent (spy: the lower price, which the
//       order then holds; not reproduced): the calls of complete/repriced-after-ten-minutes.json and reconcile/found.json
//     more than three PNRs of the lead's name in the order's minute: the same calls as name-without-remark.json and
//       found.json, more of them; not a file of its own, because the reconciliation reads the candidates of one
//       minute in the order of their record locators, which the stub draws at random
//   ticketing.int.test.ts
//     the retries of a failed issuance until the deadline − 2 h, and without a deadline until the 8th attempt
//       ..................................... ticketing/retry-refused.json; the last one ticketing/deadline-reread.json
//     a timed-out issuance followed by a resync ..................................... ticketing/timeout-resync.json
//     issued at the next attempt (the fan-out of both tenants); claims taken over; the claim committed before the
//       call; a booking issued only by its own tenant's job ............................... ticketing/retry-issued.json
//     only re-reads the order when the deadline is less than 2 hours away; gives up after a failure for payment
//       reasons (the read alone) ....................................................... ticketing/deadline-reread.json
//   sync.int.test.ts
//     a schedule change by the airline, and its last differences; a segment's status change; a concurrent change of
//       the booking; the claim under a key share; the scan of the oldest synced bookings; the hourly sync before a
//       ticketing deadline (the same read as every sync/ file) ............................ sync/schedule-change.json
//     a cancellation by the airline and the staff alerts of its payment ................... sync/airline-cancelled.json
//     an order Amadeus no longer returns .................................................... sync/order-not-found.json
//     the tickets the airline issued; the order's forms of identification, last 4 only ....... sync/tickets-issued.json
//     the claim as a column: a refresh while a sync reads; a refresh whose read fails, then the sync 30 minutes later
//       ....................... sync/schedule-change.json, refresh/booking.json, refresh/server-error.json
//   customer-bookings.int.test.ts
//     bookings.get refreshes (once a minute; two at once; a writer meanwhile; no new ticket, or a ticket's new status);
//       the refresh before getFareRules' 429 ..................................................... refresh/booking.json
//     a failed refresh ...................................................................... refresh/server-error.json
//     Amadeus no longer has the order .................................................... refresh/order-not-found.json
//     a schedule change it sees first .................................................... refresh/schedule-change.json
//     an airline cancellation it sees first; its alert to the API's address ............ refresh/airline-cancelled.json
//     bookings.getTicketingStatus with refresh; a refresh that stores a new ticket ...... refresh/ticketing-status.json
//     bookings.getFareRules, loaded from Amadeus once ......................................... refresh/fare-rules.json
//   update.int.test.ts
//     a guest adds a special request, and its repeat ...................................... update/special-request.json
//     a signed-in customer changes the contacts and adds a special request ....................... update/contacts.json
//     Amadeus refuses the PATCH with 2552 ................................................ update/version-conflict.json
//     a PATCH that times out (applied), and the stale retry ............................... update/timeout-applied.json
//     a lost answer, then an Amadeus 500, then the retry ........................... update/lost-then-server-error.json
//   cancel.int.test.ts
//     release of an unticketed booking; an authorisation of which nothing is kept; a capture of the kept amount that
//       fails; the safety nets of a capture or a void; the card fee; two cancellations at once; the claim; a second
//       cancellation while another one's DELETE is in flight; a comment refused for a card number, then the
//       cancellation .............................................................................. cancel/release.json
//     void of a booking ticketed today; an airline-card booking ticketed today ....................... cancel/void.json
//     the airline refuses the DELETE .............................................................. cancel/refused.json
//     a DELETE without an answer that the airline applied, also of a booking paid by an authorisation; a record step
//       that fails after the DELETE; an order that cannot be read for 15 minutes; a check never queued; a later check
//       lost .............................................................................. cancel/timeout-applied.json
//     a DELETE without an answer that never reached the order ............................... cancel/timeout-lost.json;
//       the second cancellation after it ............................................... cancel/timeout-applied.json
//     the ticketing job while a customer's cancellation is undecided ... cancel/refused.json, cancel/timeout-lost.json,
//       cancel/timeout-applied.json, then ticketing/retry-issued.json
//     a customer's cancellation while the tickets are being issued ...... ticketing/retry-issued.json, cancel/void.json
//     Amadeus answers 2552 ............................................................... cancel/version-conflict.json
//     an order Amadeus no longer has when the DELETE arrives .............................. cancel/order-not-found.json
// The scenario and file names, the folder `booking/` and the steps' form are Proposed (lead), made after the owner's
// go for wave 79 and named in the wave's report, where the owner may change them. 2026-12-02: accepted with the owner's
// go for wave 80.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { getQueueToken } from "@nestjs/bullmq";
import { Module } from "@nestjs/common";
import { encryptValue, hashApiKey, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Kysely,
  type PlatformDatabase,
  type TenantDb,
} from "@velexis/db";
import { holdsCardNumber, redactPayload } from "@velexis/logger";
import { createTestDatabase, useRedis, type TestDatabase, type TestRedis } from "@velexis/testing";
import {
  OAUTH_TOKEN_PATH,
  startAmadeusStub,
  stubScenario,
  type AmadeusStub,
  type StubScenario,
} from "@velexis/testing/amadeus";
import type { INestApplicationContext } from "@nestjs/common";
import type { Job, Queue } from "bullmq";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { insertAmadeusAccountRow, insertSupplierConnectionRow } from "../../builders/platform-rows";
import { bookingSyncJob } from "../../../src/bookings/booking-sync.processor";
import { CANCELLATION_CHECK_JOB } from "../../../src/bookings/cancellation.service";
import { RECONCILE_SCAN_JOB } from "../../../src/bookings/reconcile.processor";
import { reconcileJobId } from "../../../src/bookings/reconcile.service";
import { buildIssueRequest } from "../../../src/supply/adapters/amadeus/issue-request";
import { ticketingJob } from "../../../src/bookings/ticketing.processor";
import { Clock } from "../../../src/common/clock";
import { newId } from "../../../src/common/ids";
import { OTA_QUEUE } from "../../../src/common/queues/queue-names";
import { loadWorkerConfig } from "../../../src/config";
import { minuteBucket, tenantJob } from "../../../src/jobs/fan-out";
import { seedDefaultMarkupRule } from "../../../src/provisioning/seeds/markup-rules.seed";
import { seedStorefrontSettings } from "../../../src/provisioning/seeds/storefront-settings.seed";
import { AmadeusClient } from "../../../src/supply/adapters/amadeus/amadeus.client";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";
import type { TenantTransaction } from "../../../src/tenancy/tenant-tx";
import { createWorkerApp, createWorkerLogger, WorkerModule } from "../../../src/worker.module";
import { buildStripeConfirmation } from "../../builders/bookings";
import { dateFromToday } from "../../builders/checkouts";
import { journeyAmadeusLimitsModule } from "../../helpers/amadeus-limits";
import { newApiKey, testApiCredentials, testKeyProvider, testWorkerVariables } from "../../helpers/api-env";
import { startFakeStripe, stripeEndpointModule, type FakeStripe } from "../../helpers/fake-stripe";
import { MemorySink } from "../../helpers/log-sink";
import { useNextApplicationLoggerOutsideRequests } from "../../helpers/nest-pino";
import { OPENAPI_SETUP_TIMEOUT_MS, preloadOpenApiDocument } from "../../helpers/openapi";
import { createTestApp, type TestApp } from "../../support/create-test-app";

/** The golden files, one per scenario: `booking/<group>/<scenario>.json`. */
const GOLDEN_DIR = resolve(__dirname, "..", "..", "supply", "golden", "booking");

/** The fixed office of alpha's connection (the nine files draw one at random). */
const OFFICE = "NCE1A0001";
/** The flight of every booking: the stub's offer 2 (IB3436 Madrid–Paris Orly) on a fixed day far ahead. */
const FLIGHT = Object.freeze({ departure: "2099-03-15T07:15:00", arrival: "2099-03-15T09:20:00" });
const LAST_TICKETING_DATE = "2099-03-01";
/** The synthetic passport number of the traveller (no real person); golden files keep its last 4 characters only. */
const PASSPORT_NUMBER = "X12345678";
/** The numbers of the forms of identification of identification-numbers.int.test.ts's order (synthetic). */
const IDENTIFICATION_NUMBERS = Object.freeze({
  passport: "PX87654321",
  idCard: "ID55501234",
  licence: "DL44409876",
});

/** The traveller of every checkout, as buildTravelerInput builds one, with fixed values. */
const TRAVELER = Object.freeze({
  travelerId: "1",
  name: { firstName: "TESTA", lastName: "SAMPLE" },
  dateOfBirth: "1988-04-12",
  gender: "FEMALE",
  contact: {
    emailAddress: "traveller.golden@example.com",
    phones: [{ deviceType: "MOBILE", countryCallingCode: "46", number: "701234567" }],
  },
  documents: [
    {
      documentType: "PASSPORT",
      number: PASSPORT_NUMBER,
      issuanceDate: "2020-01-10",
      expiryDate: "2099-12-31",
      issuanceCountry: "SE",
      issuanceLocation: "STOCKHOLM",
      nationality: "SE",
      birthPlace: "UPPSALA",
      holder: true,
    },
  ],
  loyaltyPrograms: [{ programOwner: "IB", id: "2084471234" }],
});

/** The primary contact of every checkout, as buildContactInput builds one, with fixed values. */
const CONTACT = Object.freeze({
  purpose: "STANDARD",
  isPrimary: true,
  addresseeName: { firstName: "TESTA", lastName: "SAMPLE" },
  emailAddress: "contact.golden@example.com",
  phones: [{ deviceType: "MOBILE", countryCallingCode: "46", number: "701234567" }],
  language: "en",
});

/** The Velexis account's Stripe test keys of this run: Stripe's shapes, random, never a real key. */
const STRIPE_KEYS = Object.freeze({
  STRIPE_SECRET_KEY_TEST: `sk_test_${randomBytes(20).toString("hex")}`,
  STRIPE_PUBLISHABLE_KEY_TEST: `pk_test_${randomBytes(20).toString("hex")}`,
});

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** The budget of one scenario: a booking (about ten API calls) and the calls it records, on a busy 4-CPU runner. */
const SCENARIO_TIMEOUT_MS = 90_000;
/** How long a scenario waits for a worker job. */
const JOB_WAIT = { timeout: 20_000, interval: 25 } as const;

let db: TestDatabase;
let redis: TestRedis;
let api: TestApp;
let worker: INestApplicationContext;
let stub: AmadeusStub;
let stripe: FakeStripe;
let keys: KeyProvider;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let otaPool: OtaPool;
let tenantDb: TenantDb;
let alphaId: string;
let alphaSk: string;
/** The Velexis test account's client id and secret, random per run (the only pair the stub accepts). */
let clientId: string;
let clientSecret: string;
let bookingsQueue: Queue;
let ticketingQueue: Queue;
let maintenanceQueue: Queue;
/** The guest booking tokens checkout.complete gave this run: none may reach a golden file. */
const bookingTokens: string[] = [];
/** How far the worker's Clock is ahead of the wall clock (a scenario moves it, as the nine files' FakeClock does). */
let workerAheadMs = 0;

const alphaTx = <T>(run: (trx: TenantTransaction) => Promise<T>): Promise<T> =>
  tenantTx(tenantDb, "tenant_alpha", run);

// --- Set-up, as the nine files do it -------------------------------------------------------------------------------

/** The Velexis test Amadeus account, its secret encrypted as the platform encrypts it; its base URL is the stub's. */
async function insertAccount(): Promise<string> {
  const id = newId("ama");
  const { ciphertext, kekId } = await encryptValue(clientSecret, {
    aad: `platform.amadeus_accounts.client_secret_ciphertext:${id}`,
    keys,
  });
  await insertAmadeusAccountRow(migrator, {
    id,
    name: "Velexis test",
    environment: "test",
    // The worker has no AMADEUS_BASE_URL_* override: its calls go to the account's base URL, the stub's.
    base_url: stub.url,
    client_id: clientId,
    client_secret_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
  });
  return id;
}

/** The active tenant alpha with its test connection (fixed office) and its Velexis-mode Stripe connection. */
async function insertTenant(accountId: string): Promise<string> {
  const id = newId("ten");
  await migrator
    .insertInto("platform.tenants")
    .values({ id, key: "alpha", name: "alpha Travel", status: "active", plan_code: "early_access" })
    .execute();
  await insertSupplierConnectionRow(migrator, {
    id: newId("sc"),
    tenant_id: id,
    environment: "test",
    credential_source: "velexis",
    amadeus_account_id: accountId,
    office_ids: [OFFICE],
    default_office_id: OFFICE,
    queuing_office_id: OFFICE,
    owner_office_id: OFFICE,
    status: "active",
  });
  await migrator
    .insertInto("platform.payment_provider_connections")
    .values({
      id: newId("ppc"),
      tenant_id: id,
      provider: "stripe",
      environment: "test",
      account_mode: "velexis",
      capture_mode: "manual",
      is_default: true,
      status: "active",
      statement_descriptor_suffix: "ALPHA TRAVEL",
    })
    .execute();
  return id;
}

/** Alpha's secret test key, issued as the platform issues it. */
async function issueKey(tenantId: string): Promise<string> {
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
    })
    .execute();
  return key;
}

type Policy = "issue_at_booking" | "issue_after_payment" | "manual_review";

async function setPolicy(policy: Policy): Promise<void> {
  await alphaTx((trx) => trx.updateTable("storefront_settings").set({ ticketing_policy: policy }).execute());
}

/** Empties the Amadeus token buckets and the API's throttler counters (reconcile.int.test.ts `resetRateLimits`). */
async function resetRateLimits(): Promise<void> {
  const found = await redis.client.keys("rl:*");
  if (found.length > 0) {
    await redis.client.del(...found);
  }
}

// --- Callers and requests -------------------------------------------------------------------------------------------

/** Who sends a request: a name for the golden file and the headers, which hold the key and the token. */
interface Caller {
  readonly name: string;
  readonly headers: () => Readonly<Record<string, string>>;
}

const KEY: Caller = {
  name: "alpha's storefront server, secret key",
  headers: () => ({ "X-Api-Key": alphaSk }),
};

/** The secret key acting for the guest who holds the booking's token (the nine files' key caller with a token). */
const guestOf = (token: string): Caller => ({
  name: "alpha's storefront server, secret key, with the booking's guest token",
  headers: () => ({ "X-Api-Key": alphaSk, "X-Booking-Token": token }),
});

/** A step of a scenario as its golden file holds it: an API request (no answer) or a worker job. */
type Step =
  | {
      readonly caller: string;
      readonly method: string;
      readonly path: string;
      readonly stubScenario: StubScenario | null;
      readonly body: unknown;
    }
  | { readonly worker: string };

/** The steps of the scenario being recorded; `undefined` outside a recording (set-up). */
let steps: Step[] | undefined;

interface CallOptions {
  readonly body?: unknown;
  readonly scenario?: StubScenario;
  readonly ifMatch?: string;
  readonly key?: string;
}

/** Sends a request of the API in-process; POST and PATCH get a new Idempotency-Key unless `key` names one. */
async function call(
  caller: Caller,
  method: "GET" | "POST" | "PUT" | "PATCH",
  path: string,
  options: CallOptions = {},
): Promise<request.Response> {
  steps?.push({
    caller: caller.name,
    method,
    path,
    stubScenario: options.scenario ?? null,
    body: options.body ?? null,
  });
  const headers: Record<string, string> = {
    ...caller.headers(),
    ...(options.scenario === undefined ? {} : stubScenario(options.scenario)),
    ...(options.ifMatch === undefined ? {} : { "If-Match": options.ifMatch }),
    ...(method === "POST" || method === "PATCH"
      ? { "Idempotency-Key": options.key ?? randomBytes(16).toString("hex") }
      : {}),
  };
  const agent = request(api.server);
  const req =
    method === "GET"
      ? agent.get(path)
      : method === "POST"
        ? agent.post(path)
        : method === "PUT"
          ? agent.put(path)
          : agent.patch(path);
  req.set(headers);
  return options.body === undefined ? await req : await req.send(options.body as object);
}

/** Notes a worker job among the scenario's steps. */
function workerStep(name: string): void {
  steps?.push({ worker: name });
}

// --- Bookings, as complete-stripe.int.test.ts makes them -------------------------------------------------------------

interface CheckoutBody {
  readonly id: string;
  readonly pricedOfferId: string;
  readonly totals: { readonly total: { readonly amount: string } };
}

let searchCount = 0;

/** A priced offer of alpha for the stub's offer 2 of a new search, moved to FLIGHT (set-up: not recorded). */
async function newPricedOffer(): Promise<string> {
  searchCount += 1;
  const searched = await call(KEY, "POST", "/v1/flight-searches", {
    body: {
      mode: "simple",
      originLocationCode: "MAD",
      destinationLocationCode: "ORY",
      departureDate: dateFromToday(60 + (searchCount % 200)),
      adults: 1,
    },
  });
  expect(searched.status).toBe(201);
  const searchId = (searched.body as { id: string }).id;
  const offerId = await alphaTx(async (trx) => {
    await trx
      .updateTable("flight_offers")
      .set({
        payload: sql`jsonb_set(jsonb_set(jsonb_set(payload,
          '{itineraries,0,segments,0,departure,at}', to_jsonb(${FLIGHT.departure}::text)),
          '{itineraries,0,segments,0,arrival,at}', to_jsonb(${FLIGHT.arrival}::text)),
          '{lastTicketingDate}', to_jsonb(${LAST_TICKETING_DATE}::text))`,
        last_ticketing_date: LAST_TICKETING_DATE,
      })
      .where("search_id", "=", searchId)
      .execute();
    const row = await trx
      .selectFrom("flight_offers")
      .select("id")
      .where("search_id", "=", searchId)
      .where("amadeus_offer_id", "=", "2")
      .executeTakeFirstOrThrow();
    return row.id;
  });
  const priced = await call(KEY, "POST", "/v1/priced-offers", { body: { offerIds: [offerId] } });
  expect(priced.status).toBe(201);
  return (priced.body as { id: string }).id;
}

/** A guest checkout of alpha with its traveller, contact and special request, paid by a card confirmed on the fake. */
async function paidCheckout(
  options: { readonly prepare?: (checkout: CheckoutBody) => Promise<CheckoutBody> } = {},
): Promise<CheckoutBody> {
  const pricedOfferId = await newPricedOffer();
  const created = await call(KEY, "POST", "/v1/checkouts", { body: { pricedOfferId } });
  expect(created.status).toBe(201);
  const checkoutId = (created.body as CheckoutBody).id;
  expect(
    (await call(KEY, "PUT", `/v1/checkouts/${checkoutId}/travelers`, { body: { travelers: [TRAVELER] } }))
      .status,
  ).toBe(200);
  expect(
    (await call(KEY, "PUT", `/v1/checkouts/${checkoutId}/contacts`, { body: { contacts: [CONTACT] } }))
      .status,
  ).toBe(200);
  const remarks = await call(KEY, "PUT", `/v1/checkouts/${checkoutId}/remarks`, {
    body: { remarks: [{ text: "Vegetarian meal please", travelerIds: ["1"] }] },
  });
  expect(remarks.status).toBe(200);
  let checkout = remarks.body as CheckoutBody;
  if (options.prepare !== undefined) {
    checkout = await options.prepare(checkout);
  }
  const payment = await call(KEY, "POST", `/v1/checkouts/${checkoutId}/payments`, {
    body: { method: "card", termsAccepted: true },
  });
  expect(payment.status).toBe(201);
  const minor = Math.round(Number(checkout.totals.total.amount) * 100);
  stripe.update(
    (payment.body as { providerPaymentId: string }).providerPaymentId,
    buildStripeConfirmation(minor),
  );
  return checkout;
}

/** Makes a priced offer older than the re-price threshold (ten minutes). */
async function agePricedOffer(pricedOfferId: string): Promise<void> {
  await alphaTx((trx) =>
    trx
      .updateTable("priced_offers")
      .set({ created_at: sql<Date>`now() - interval '11 minutes'` })
      .where("id", "=", pricedOfferId)
      .execute(),
  );
}

/** checkout.complete of a paid checkout with the secret key; keeps the guest token the answer gives. */
async function complete(checkoutId: string, scenario?: StubScenario): Promise<request.Response> {
  const res = await call(KEY, "POST", `/v1/checkouts/${checkoutId}/complete`, {
    body: {},
    ...(scenario === undefined ? {} : { scenario }),
  });
  const token = (res.body as { bookingToken?: unknown }).bookingToken;
  const detailsToken = (res.body as { error?: { details?: { bookingToken?: unknown } } }).error?.details
    ?.bookingToken;
  for (const value of [token, detailsToken]) {
    if (typeof value === "string") {
      bookingTokens.push(value);
    }
  }
  return res;
}

interface Booking {
  readonly id: string;
  readonly token: string;
  readonly caller: Caller;
}

/** A booking of alpha under `policy`, made in the set-up of a scenario (not recorded). */
async function newBooking(policy: Policy = "issue_after_payment"): Promise<Booking> {
  await setPolicy(policy);
  const checkout = await paidCheckout();
  const res = await complete(checkout.id);
  expect(res.status).toBe(201);
  const body = res.body as { booking: { id: string }; bookingToken: string };
  return { id: body.booking.id, token: body.bookingToken, caller: guestOf(body.bookingToken) };
}

/**
 * Waits for the next UTC minute when fewer than `needMs` of this one are left: Queue List gives a PNR's creation to the
 * minute, and the reconciliation reads the candidates closest in time first, so the orders of one scenario are made in
 * one minute and read in the same order on every run.
 */
async function withinOneMinute(needMs: number): Promise<void> {
  const left = MINUTE - (Date.now() % MINUTE);
  if (left < needMs) {
    await new Promise((resolveWait) => setTimeout(resolveWait, left + 200));
  }
}

/** The booking's row columns a scenario needs. */
async function bookingRow(bookingId: string) {
  return await alphaTx((trx) =>
    trx
      .selectFrom("bookings")
      .select(["status", "ticketing_status", "amadeus_order_id", "version", "create_order_started_at"])
      .where("id", "=", bookingId)
      .executeTakeFirstOrThrow(),
  );
}

/** The booking's current ETag (bookings.get, set-up). */
async function etagOf(booking: Booking): Promise<string> {
  const res = await request(api.server).get(`/v1/bookings/${booking.id}`).set(booking.caller.headers());
  expect(res.status).toBe(200);
  return String(res.headers["etag"]);
}

/** Makes the booking's last read old enough (over 6 hours) for a refresh or a synchronisation to read the order again. */
async function ageLastRead(bookingId: string): Promise<void> {
  await alphaTx((trx) =>
    trx
      .updateTable("bookings")
      .set({ last_synced_at: new Date(Date.now() - 7 * 60 * MINUTE), sync_claimed_at: null })
      .where("id", "=", bookingId)
      .execute(),
  );
}

/** A stub call outside the API (set-up), as the nine files' `stubFetch`: what staff or the airline do at Amadeus. */
async function stubFetch(path: string, init: { method: string; body?: unknown }): Promise<void> {
  const token = await fetch(`${stub.url}${OAUTH_TOKEN_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  const accessToken = ((await token.json()) as { access_token: string }).access_token;
  const res = await fetch(`${stub.url}${path}`, {
    method: init.method,
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/vnd.amadeus+json" },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  await res.arrayBuffer();
  expect(res.ok).toBe(true);
}

// --- The worker's side ----------------------------------------------------------------------------------------------

/** The job `id` of `queue` once the worker has finished it, completed. */
async function finished(queue: Queue, id: string): Promise<Job> {
  let found: Job | undefined;
  await vi.waitFor(async () => {
    found = await queue.getJob(id);
    expect(
      found?.finishedOn,
      `job ${id} is finished; ${found?.failedReason ?? "no attempt failed"}`,
    ).toBeDefined();
  }, JOB_WAIT);
  if (found === undefined) {
    throw new Error(`job ${id} not found`);
  }
  expect(await found.getState(), `job ${id}: ${found.failedReason ?? ""}`).toBe("completed");
  return found;
}

/** Runs a delayed job of `queue` whose id starts with `prefix` now (promoted), once finished. */
async function runDelayed(queue: Queue, prefix: string, name: string): Promise<Job> {
  let job: Job | undefined;
  await vi.waitFor(async () => {
    job = (await queue.getJobs(["delayed", "waiting", "active", "completed", "failed"])).find(
      (candidate) => candidate.id?.startsWith(prefix) === true,
    );
    expect(job, `a job ${prefix}…`).toBeDefined();
  }, JOB_WAIT);
  if (job === undefined) {
    throw new Error(`no job ${prefix}`);
  }
  workerStep(name);
  if ((await job.getState()) === "delayed") {
    await job.promote();
  }
  return await finished(queue, job.id ?? "");
}

/** One `bookings.reconcile_scan` of alpha with the worker's clock `aheadMs` ahead, and the booking's job it added. */
async function reconcileScan(bookingId: string, aheadMs: number): Promise<Job> {
  workerAheadMs = aheadMs;
  const at = new Date(Date.now() + aheadMs);
  const job = tenantJob(RECONCILE_SCAN_JOB, alphaId, minuteBucket(at));
  await (await maintenanceQueue.getJob(job.opts.jobId))?.remove();
  workerStep("bookings.reconcile_scan, then the booking's booking.reconcile");
  await maintenanceQueue.add(job.name, job.data, job.opts);
  await finished(maintenanceQueue, job.opts.jobId);
  return await finished(bookingsQueue, reconcileJobId(bookingId, minuteBucket(at)));
}

/** One `ticketing.issue` job of the booking, added directly (as the scan would), once finished. */
async function ticketingAttempt(bookingId: string, aheadMs: number): Promise<Job> {
  workerAheadMs = aheadMs;
  const job = ticketingJob(alphaId, bookingId, minuteBucket(new Date(Date.now() + aheadMs)));
  await (await ticketingQueue.getJob(job.opts.jobId))?.remove();
  workerStep("ticketing.issue");
  await ticketingQueue.add(job.name, job.data, job.opts);
  return await finished(ticketingQueue, job.opts.jobId);
}

/** One `booking.sync` job of the booking, added directly (as the scan would), once finished. */
async function syncAttempt(bookingId: string): Promise<Job> {
  const job = bookingSyncJob(alphaId, bookingId, minuteBucket(new Date(Date.now() + workerAheadMs)));
  await (await bookingsQueue.getJob(job.opts.jobId))?.remove();
  workerStep("booking.sync");
  await bookingsQueue.add(job.name, job.data, job.opts);
  return await finished(bookingsQueue, job.opts.jobId);
}

/**
 * The client's next call of `method` (one of the API's) with a stub scenario, only that call, as update.int.test.ts
 * and cancel.int.test.ts choose an Amadeus answer per call. Restored after the scenario.
 */
function nextCallWith(
  app: INestApplicationContext,
  method: "patchFlightOrder" | "cancelFlightOrder" | "issueFlightOrder",
  scenario: StubScenario,
): void {
  const client = app.get(AmadeusClient, { strict: false });
  const real = (client[method] as (...args: unknown[]) => Promise<unknown>).bind(client);
  vi.spyOn(client, method).mockImplementationOnce(((context: object, ...rest: unknown[]) =>
    real({ ...context, stubScenario: scenario }, ...rest)) as never);
}

// --- What a scenario records ----------------------------------------------------------------------------------------

/** The names of a whitespace-separated list. */
const names = (list: string): readonly string[] => list.trim().split(/\s+/);

/**
 * The columns a `supplier_requests` row is compared on: those OBE-109 compares and `supply_id` (tenant migration
 * 0012, OBE-149). A column that a later migration adds is not compared.
 */
const COLUMNS: readonly string[] = names(`
  id environment provider operation amadeus_api amadeus_operation_id http_method path office_id http_status outcome
  error_codes duration_ms correlation_id request_id redacted request_body response_body truncated booking_id
  search_id staff_id supply_id created_at updated_at`);

/** The ids of alpha's `supplier_requests` rows before a scenario. */
async function supplierRequestIds(): Promise<readonly string[]> {
  return await alphaTx(async (trx) =>
    (await trx.selectFrom("supplier_requests").select("id").execute()).map((row) => row.id),
  );
}

/** Alpha's `supplier_requests` rows that are not in `before`, on COLUMNS, in the order they were written. */
async function newSupplierRequests(before: readonly string[]): Promise<unknown[]> {
  return await alphaTx(async (trx) => {
    const columns = sql.join(COLUMNS.map((column) => sql.ref(column)));
    const query = sql<Record<string, unknown>>`
      SELECT ${columns} FROM supplier_requests
      WHERE id <> ALL(${[...before]}::text[])
      ORDER BY created_at, id`;
    return (await query.execute(trx)).rows;
  });
}

/** One Amadeus request as the spy saw it; `body` is the text sent, `null` for none. */
interface AmadeusCall {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly body: string | null;
}

/**
 * Records the Amadeus requests from now on: a spy on `globalThis.fetch` (AMADEUS_FETCH calls it at each request, in
 * the API and in the worker) that passes every call through. Only requests to the stub count, never the token request.
 */
function recordAmadeusCalls(): { readonly calls: AmadeusCall[]; restore(): void } {
  const realFetch = globalThis.fetch;
  const calls: AmadeusCall[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === new URL(stub.url).origin && url.pathname !== OAUTH_TOKEN_PATH) {
      const body = init?.body;
      if (body !== undefined && body !== null && typeof body !== "string") {
        throw new TypeError(`An Amadeus request to ${url.pathname} has a body that is not text`);
      }
      calls.push({
        method: init?.method ?? "GET",
        path: url.pathname,
        query: url.search.replace(/^\?/, ""),
        body: body ?? null,
      });
    }
    return realFetch(input, init);
  });
  return { calls, restore: () => spy.mockRestore() };
}

/** Lists of identity documents in an Amadeus body (the call log's redactor keeps their numbers' last 4 characters). */
const DOCUMENT_LISTS: ReadonlySet<string> = new Set(["documents", "formOfIdentifications"]);

/** The test's synthetic document numbers, the only ones its bookings send. */
const SYNTHETIC_DOCUMENT_NUMBERS: ReadonlySet<string> = new Set([
  PASSPORT_NUMBER,
  ...Object.values(IDENTIFICATION_NUMBERS),
]);

/**
 * A document number as a golden file holds it. One of the test's synthetic numbers, sent exactly as the test gave it,
 * keeps its last 4 characters, so the whole number sent is still compared although the file never holds it. Any other
 * value is marked with its last 4 characters only, so it differs from the golden file without being written in full.
 * (Proposed (lead), made after the owner's go for wave 79 and named in the wave's report, where the owner may change
 * it. 2026-12-02: accepted with the owner's go for wave 80.)
 */
function maskedDocumentNumber(number: string | number): string {
  const text = String(number);
  return typeof number === "string" && SYNTHETIC_DOCUMENT_NUMBERS.has(text)
    ? text.slice(-4)
    : `<not a synthetic document number, last 4: ${text.trim().slice(-4)}>`;
}

/**
 * A sent body with what the call log never stores masked as the call log masks it, and nothing else changed: each
 * document's `number` keeps its last 4 characters (`maskedDocumentNumber`), and the forms of payment are the call log's
 * redactor's copy (a card keeps its last 4 digits; its security code, holder and expiry are left out).
 */
function maskedBody(value: unknown, key?: string): unknown {
  if (key === "formOfPayments") {
    return redactPayload(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      key !== undefined &&
      DOCUMENT_LISTS.has(key) &&
      item !== null &&
      typeof item === "object" &&
      !Array.isArray(item)
        ? Object.fromEntries(
            Object.entries(item as Record<string, unknown>).map(([name, child]) => [
              name,
              name === "number" && (typeof child === "string" || typeof child === "number")
                ? maskedDocumentNumber(child)
                : maskedBody(child, name),
            ]),
          )
        : maskedBody(item),
    );
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([name, child]) => [
        name,
        maskedBody(child, name),
      ]),
    );
  }
  return value;
}

/**
 * An Amadeus request as its golden file holds it: the body parsed and masked (`maskedBody`). The body must be exactly
 * `JSON.stringify` of its value, so that the parsed value in the file stands for every byte of it. A body that is no
 * JSON (a token request's form, which holds the client secret) fails without quoting it, as the parser's message would.
 */
function amadeusCallRecord(call: AmadeusCall): Record<string, unknown> {
  let body: unknown = null;
  if (call.body !== null) {
    try {
      body = JSON.parse(call.body) as unknown;
    } catch {
      throw new Error(`The body sent to ${call.path} is not JSON`);
    }
    if (JSON.stringify(body) !== call.body) {
      throw new Error(`The body sent to ${call.path} is not JSON.stringify's text of its value`);
    }
  }
  return { method: call.method, path: call.path, query: call.query, body: maskedBody(body) };
}

/** The values the stub made up during the run (its orders' ids, record locators and ticket numbers), by kind. */
const stubValues = new Map<string, string>();

/** Notes the values of the stub's orders now, before a reset forgets them. */
function rememberStubValues(): void {
  for (const order of stub.orders.list()) {
    stubValues.set(order.id, "order");
    stubValues.set(order.recordLocator, "locator");
    for (const ticket of (order.tickets ?? []) as ReadonlyArray<{ documentNumber?: unknown }>) {
      if (typeof ticket.documentNumber === "string") {
        stubValues.set(ticket.documentNumber, "ticket");
      }
    }
  }
}

/** Forgets the stub's orders (as a restarted stub would), after noting their values. */
function resetStubOrders(): void {
  rememberStubValues();
  stub.orders.reset();
}

// --- Placeholders ---------------------------------------------------------------------------------------------------

/** A generated id: `<prefix>_<ULID>` (src/common/ids.ts). */
const GENERATED_ID = /\b([a-z]{2,4})_[0-9A-HJKMNP-TV-Z]{26}\b/g;
/** A supply id: `sup_` and 16 Crockford base-32 characters (packages/testing/src/supply-rows.ts `SUPPLY_ID_PATTERN`). */
const SUPPLY_ID = /\bsup_[0-9A-HJKMNP-TV-Z]{16}\b/g;
/** A booking reference (src/bookings/booking-reference.ts), also inside the remark `VELEXIS <reference>`. */
const BOOKING_REFERENCE = /\bVX[A-HJ-NP-Z2-9]{6}\b/g;
/** An ISO 8601 date-time with a time zone: created, updated and expiry times, never a fixture's local times. */
const ZONED_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})/g;
/** A date, with or without a time: one of the run's days is a time of the run (the stub stamps its orders with it). */
const DATE_AND_TIME = /\b(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?\b/g;
/** Keys whose value is a request id (a UUID per API request, a job's id per worker call). */
const REQUEST_ID_KEYS: ReadonlySet<string> = new Set(["requestId", "request_id"]);
/** Keys whose value is a duration in milliseconds. */
const DURATION_KEYS: ReadonlySet<string> = new Set(["durationMs", "duration_ms"]);
/** The `timestamptz` columns of `supplier_requests`: times of the run. */
const RUN_TIME_COLUMNS: ReadonlySet<string> = new Set(["created_at", "updated_at"]);

/** The UTC days of the run, one either side: a date of one of them in a golden text is a time of the run. */
function runDays(): ReadonlySet<string> {
  const now = Date.now();
  return new Set(
    [-1, 0, 1].map((days) => new Date(now + days * 24 * 60 * MINUTE).toISOString().slice(0, 10)),
  );
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Replaces what differs from run to run by fixed placeholders, and nothing else. One instance per golden file: the
 * same id or request id gets the same placeholder everywhere in it. `known` are the values the stub made up.
 */
class GoldenPlaceholders {
  private readonly seen = new Map<string, string>();
  private readonly counts = new Map<string, number>();
  private readonly kinds: ReadonlyMap<string, string>;
  private readonly known: RegExp | undefined;
  private readonly days = runDays();

  constructor(known: ReadonlyArray<readonly [string, string]>) {
    this.kinds = new Map(known);
    const values = [...this.kinds.keys()]
      .filter((value) => value.length > 0)
      .sort((a, b) => b.length - a.length);
    this.known = values.length === 0 ? undefined : new RegExp(values.map(escapeRegExp).join("|"), "g");
  }

  /** `<kind-n>`: the n-th distinct value of that kind in the file. */
  private numbered(value: string, kind: string): string {
    let placeholder = this.seen.get(value);
    if (placeholder === undefined) {
      const count = (this.counts.get(kind) ?? 0) + 1;
      this.counts.set(kind, count);
      placeholder = `<${kind}-${count}>`;
      this.seen.set(value, placeholder);
    }
    return placeholder;
  }

  private text(value: string, key: string | undefined): string {
    if (key !== undefined && REQUEST_ID_KEYS.has(key)) {
      return this.numbered(value, "request");
    }
    const withKnown =
      this.known === undefined
        ? value
        : value.replace(this.known, (found) => this.numbered(found, this.kinds.get(found) ?? "value"));
    return withKnown
      .replace(GENERATED_ID, (id, prefix: string) => this.numbered(id, prefix))
      .replace(SUPPLY_ID, (id) => this.numbered(id, "sup"))
      .replace(BOOKING_REFERENCE, (reference) => this.numbered(reference, "reference"))
      .replace(ZONED_TIME, "<timestamp>")
      .replace(DATE_AND_TIME, (found, day: string, time: string | undefined) =>
        this.days.has(day) ? (time === undefined ? "<date>" : "<timestamp>") : found,
      );
  }

  /** `value` with its placeholders, as plain JSON; `key` is the member name it is the value of. */
  value(value: unknown, key: string | undefined): unknown {
    if (typeof value === "string") {
      return this.text(value, key);
    }
    if (typeof value === "number") {
      return key !== undefined && DURATION_KEYS.has(key) ? "<duration>" : value;
    }
    if (value instanceof Date) {
      if (key !== undefined && RUN_TIME_COLUMNS.has(key)) {
        return "<timestamp>";
      }
      return this.text(value.toISOString(), key);
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.value(item, undefined));
    }
    if (value !== null && typeof value === "object") {
      const result: Record<string, unknown> = {};
      for (const [name, child] of Object.entries(value)) {
        if (child !== undefined) {
          result[name] = this.value(child, name);
        }
      }
      return result;
    }
    return value ?? null;
  }
}

// --- Printing and comparing -----------------------------------------------------------------------------------------

/** The `printWidth` of the root .prettierrc.json, which `pnpm format:check` applies to the golden files. */
const PRINT_WIDTH = 110;

/** The display width of a text as Prettier measures it (wide East Asian characters 2, combining marks 0). */
function textWidth(text: string): number {
  if (/^[\x20-\x7e]*$/.test(text)) {
    return text.length;
  }
  let width = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || (code >= 0x300 && code <= 0x36f)) {
      continue;
    }
    width += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/u.test(character) ? 2 : 1;
  }
  return width;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** A string, number, boolean or `null` (Prettier writes `1e21` for JSON's `1e+21`). */
function printScalar(value: unknown): string {
  const text = JSON.stringify(value) ?? "null";
  return typeof value === "number" ? text.replace("e+", "e") : text;
}

/** The value on one line, or `undefined` when it holds an object with members (Prettier keeps those expanded). */
function oneLine(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const items = value.map(oneLine);
    return items.every((item) => item !== undefined) ? `[${items.join(", ")}]` : undefined;
  }
  if (isPlainObject(value)) {
    return Object.keys(value).length === 0 ? "{}" : undefined;
  }
  return printScalar(value);
}

/** `value` starting at `column` of a line indented by `indent`, `after` characters (a comma) following it. */
function printValue(value: unknown, indent: string, column: number, after: number): string {
  if (Array.isArray(value)) {
    return printArray(value, indent, column, after);
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return "{}";
    }
    const inner = `${indent}  `;
    const lines = entries.map(([key, child], index) => {
      const head = `${inner}${JSON.stringify(key)}: `;
      return head + printValue(child, inner, textWidth(head), index < entries.length - 1 ? 1 : 0);
    });
    return `{\n${lines.join(",\n")}\n${indent}}`;
  }
  return printScalar(value);
}

/**
 * An array as Prettier prints JSON: on one line when it fits and holds no object with members, unless every item is an
 * array of two or more; else one item per line, or numbers filled into lines.
 */
function printArray(array: readonly unknown[], indent: string, column: number, after: number): string {
  if (array.length === 0) {
    return "[]";
  }
  const line = oneLine(array);
  const brokenAlways = array.length > 1 && array.every((item) => Array.isArray(item) && item.length > 1);
  if (line !== undefined && !brokenAlways && column + textWidth(line) + after <= PRINT_WIDTH) {
    return line;
  }
  const inner = `${indent}  `;
  if (array.length > 1 && array.every((item) => typeof item === "number")) {
    let text = `[\n${inner}`;
    let at = textWidth(inner);
    array.forEach((item, index) => {
      const part = `${printScalar(item)}${index < array.length - 1 ? "," : ""}`;
      if (index > 0) {
        if (at + 1 + textWidth(part) <= PRINT_WIDTH) {
          text += " ";
          at += 1;
        } else {
          text += `\n${inner}`;
          at = textWidth(inner);
        }
      }
      text += part;
      at += textWidth(part);
    });
    return `${text}\n${indent}]`;
  }
  const lines = array.map(
    (item, index) => `${inner}${printValue(item, inner, textWidth(inner), index < array.length - 1 ? 1 : 0)}`,
  );
  return `[\n${lines.join(",\n")}\n${indent}]`;
}

/** A golden record as its file holds it: JSON as Prettier prints it (root .prettierrc.json), with a final newline. */
function printGolden(record: unknown): string {
  return `${printValue(record, "", 0, 0)}\n`;
}

/** A member that holds a card's security code, in any of the spellings the call log's redactor drops. */
const SECURITY_CODE_MEMBER = /"(?:securityCode|security_code|cvc|cvv2?)"\s*:/i;

/**
 * The credentials of the set-up, random per run: the test account's client id and secret, alpha's secret key and the
 * Stripe keys.
 */
function setUpCredentials(): readonly string[] {
  return [clientId, clientSecret, alphaSk, ...Object.values(STRIPE_KEYS)];
}

/**
 * Fails, naming no value, when the golden text of `file` holds a credential of the set-up (`credentials`, by default
 * this run's), a card number, a security code, a token (the token request, a bearer or access token, a booking token
 * of the run) or an unmasked document number (OBE-124 step 4). The credentials are looked for first, as in
 * golden-shopping (OBE-109): they are random, and a run's hex Stripe keys hold a run of digits that reads as a card
 * number in about one run in 490, which the card-number check would otherwise name first (FIX-W85-GOLDEN-AC3). It runs
 * before the comparison, so a recording with `-u` cannot write one either.
 */
function expectNoSecrets(
  file: string,
  text: string,
  credentials: readonly string[] = setUpCredentials(),
): void {
  if (credentials.some((value) => text.includes(value))) {
    throw new Error(`The golden text of ${file} holds a credential of the set-up`);
  }
  if (holdsCardNumber(text)) {
    throw new Error(`The golden text of ${file} holds a card number`);
  }
  if (SECURITY_CODE_MEMBER.test(text)) {
    throw new Error(`The golden text of ${file} holds a security code`);
  }
  if (
    text.includes(OAUTH_TOKEN_PATH) ||
    /\b(?:bearer|access_token|client_secret)\b/i.test(text) ||
    bookingTokens.some((token) => text.includes(token))
  ) {
    throw new Error(`The golden text of ${file} holds the token request or a token`);
  }
  if ([PASSPORT_NUMBER, ...Object.values(IDENTIFICATION_NUMBERS)].some((number) => text.includes(number))) {
    throw new Error(`The golden text of ${file} holds an unmasked document number`);
  }
}

/** Compares `record` with its golden file; a missing file fails unless the run updates snapshots (`-u`). */
async function expectGolden(file: string, record: unknown): Promise<void> {
  const path = join(GOLDEN_DIR, file);
  const text = printGolden(record);
  expectNoSecrets(file, text);
  if (expect.getState().snapshotState.snapshotUpdateState !== "all" && !existsSync(path)) {
    throw new Error(
      `The golden file booking/${file} is missing: record the baseline with -u (ota/backend/README.md §8)`,
    );
  }
  await expect(text).toMatchFileSnapshot(path);
}

/**
 * Runs one scenario: `run` sends its requests and runs its worker jobs while the Amadeus requests are recorded, then
 * the steps, the Amadeus requests and the new `supplier_requests` rows are compared with the golden file `file`.
 */
async function scenario(file: string, title: string, run: () => Promise<void>): Promise<void> {
  const before = await supplierRequestIds();
  rememberStubValues();
  const amadeus = recordAmadeusCalls();
  steps = [];
  let recorded: Step[];
  try {
    await run();
  } finally {
    amadeus.restore();
    recorded = steps;
    steps = undefined;
  }
  const rows = await newSupplierRequests(before);
  rememberStubValues();
  const placeholders = new GoldenPlaceholders([...stubValues]);
  const record = placeholders.value(
    {
      scenario: title,
      steps: recorded,
      amadeus: amadeus.calls.map(amadeusCallRecord),
      supplierRequests: rows,
    },
    undefined,
  );
  await expectGolden(file, record);
}

// --- Set-up and scenarios -------------------------------------------------------------------------------------------

// Cloning the template, starting the stub and the fake Stripe API and building both module graphs take several seconds
// alone and much longer on a busy 4-CPU runner: all of it happens once here, with its own budget.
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
    max: 3,
  });
  tenantDb = createTenantDb(otaPool, { appEnv: "test" });
  clientId = `velexis-test-${randomBytes(4).toString("hex")}`;
  clientSecret = randomBytes(24).toString("base64url");
  stub = await startAmadeusStub({
    credentials: { clientId, clientSecret },
    // The `timeout` scenarios hold an answer for 100 ms, then give up with their 504, as after 30 s.
    timers: {
      setTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 100)),
      clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    },
  });
  alphaId = await insertTenant(await insertAccount());
  alphaSk = await issueKey(alphaId);
  await alphaTx(async (trx) => {
    await seedStorefrontSettings(trx, { name: "Alpha Travel", defaultCurrency: "EUR", defaultLocale: "en" });
    await seedDefaultMarkupRule(trx);
    await trx
      .updateTable("storefront_settings")
      .set({
        ops_alert_email: "ops@alpha-travel.example",
        time_zone: "Europe/Madrid",
        features: sql`jsonb_set(features, '{selfServiceCancellation}', 'true'::jsonb)`,
      })
      .execute();
  });
  api = await createTestApp({
    database: db,
    redis,
    imports: [stripeEndpointModule(stripe.endpoint), journeyAmadeusLimitsModule()],
    env: { AMADEUS_BASE_URL_TEST: stub.url, ...STRIPE_KEYS },
  });
  const config = loadWorkerConfig({
    ...testWorkerVariables(),
    ...STRIPE_KEYS,
    APP_ENV: "test",
    DATABASE_URL: db.urlFor("ota"),
    DATABASE_PROVISIONER_URL: db.urlFor("provisioner"),
    REDIS_URL: redis.url,
  });
  @Module({
    imports: [
      stripeEndpointModule(stripe.endpoint),
      journeyAmadeusLimitsModule(),
      WorkerModule.forRoot(config, { logger: createWorkerLogger(config, new MemorySink()) }),
    ],
  })
  class WorkerRootModule {}
  useNextApplicationLoggerOutsideRequests();
  worker = await createWorkerApp(WorkerRootModule);
  await worker.init();
  bookingsQueue = worker.get<Queue>(getQueueToken(OTA_QUEUE.bookings), { strict: false });
  ticketingQueue = worker.get<Queue>(getQueueToken(OTA_QUEUE.ticketing), { strict: false });
  maintenanceQueue = worker.get<Queue>(getQueueToken(OTA_QUEUE.maintenance), { strict: false });
  // From here on the file plays the scheduler: no iteration of the real one may fire while it runs.
  for (const scheduler of await maintenanceQueue.getJobSchedulers(0, -1)) {
    await maintenanceQueue.removeJobScheduler(scheduler.key);
  }
}, OPENAPI_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await worker?.close();
  await api?.close();
  await stub?.stop();
  await stripe?.close();
  await redis?.close();
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
});

afterEach(async () => {
  // A delayed job a scenario left (the first booking.reconcile of an unknown outcome, 30 s later) never runs inside a
  // later scenario: it is removed. Every job a scenario records it runs itself.
  for (const job of await bookingsQueue.getJobs(["delayed", "waiting"])) {
    await job.remove();
  }
});

beforeEach(async () => {
  // A scenario starts from the stub's default answers, full Amadeus buckets, no stub orders of earlier scenarios (so
  // that a Queue List holds only this scenario's orders), the worker's clock on the wall clock, and the default policy.
  stub.setDefaultScenario("success");
  resetStubOrders();
  stripe.reset();
  await resetRateLimits();
  workerAheadMs = 0;
  // restoreMocks undoes this after every test.
  vi.spyOn(worker.get(Clock, { strict: false }), "now").mockImplementation(
    () => new Date(Date.now() + workerAheadMs),
  );
  await setPolicy("issue_after_payment");
});

describe("the golden comparison [OBE-124 AC2]", () => {
  it("refuses an Amadeus body that is not JSON.stringify's text, so the parsed body stands for its bytes", () => {
    const call = { method: "POST", path: "/v1/booking/flight-orders", query: "issue=false" };
    expect(amadeusCallRecord({ ...call, body: '{"data":{"type":"flight-order"}}' })).toMatchObject({
      body: { data: { type: "flight-order" } },
    });
    expect(() => amadeusCallRecord({ ...call, body: '{"data": {"type":"flight-order"}}' })).toThrow(
      /JSON.stringify/,
    );
    // A form body (a token request's) is refused without its text in the message.
    expect(() =>
      amadeusCallRecord({ ...call, body: "grant_type=client_credentials&client_secret=x" }),
    ).toThrow(/^The body sent to \/v1\/booking\/flight-orders is not JSON$/);
  });

  it("prints a one-character change of a request body as another golden text", () => {
    const record = (body: string) => ({
      amadeus: [amadeusCallRecord({ method: "POST", path: "/", query: "", body })],
    });
    expect(printGolden(record('{"queue":{"number":"50"}}'))).not.toBe(
      printGolden(record('{"queue":{"number":"51"}}')),
    );
  });

  it("masks document numbers and forms of payment as the call log does, and changes nothing else", () => {
    const sent = {
      data: {
        travelers: [{ id: "1", documents: [{ number: PASSPORT_NUMBER, birthPlace: "UPPSALA" }] }],
        formOfIdentifications: [{ number: IDENTIFICATION_NUMBERS.passport, travelerIds: ["1"] }],
        formOfPayments: [
          {
            creditCard: {
              brand: "VISA",
              holder: "TESTA SAMPLE",
              number: "4111111111111111",
              expiryDate: "2030-12",
              securityCode: "737",
            },
          },
        ],
        remarks: { general: [{ subType: "BACKOFFICE", text: "VELEXIS VX2B3C4D" }] },
      },
    };
    expect(
      amadeusCallRecord({ method: "POST", path: "/", query: "", body: JSON.stringify(sent) }).body,
    ).toEqual({
      data: {
        travelers: [{ id: "1", documents: [{ number: "5678", birthPlace: "UPPSALA" }] }],
        formOfIdentifications: [{ number: "4321", travelerIds: ["1"] }],
        formOfPayments: [{ creditCard: { brand: "VISA", number: "1111" } }],
        remarks: { general: [{ subType: "BACKOFFICE", text: "VELEXIS VX2B3C4D" }] },
      },
    });
    // A number that is not one of the test's, or one of them sent changed, never reads as the golden file's last 4.
    const documents = (number: unknown) =>
      amadeusCallRecord({
        method: "POST",
        path: "/",
        query: "",
        body: JSON.stringify({ data: { travelers: [{ documents: [{ number }] }] } }),
      }).body;
    expect(documents(`Y${PASSPORT_NUMBER.slice(1)}`)).toEqual({
      data: { travelers: [{ documents: [{ number: "<not a synthetic document number, last 4: 5678>" }] }] },
    });
    expect(documents(`${PASSPORT_NUMBER} `)).toEqual({
      data: { travelers: [{ documents: [{ number: "<not a synthetic document number, last 4: 5678>" }] }] },
    });
  });

  it("replaces the booking reference inside the remark, the stub's values and the run's times, and nothing else", () => {
    const placeholders = new GoldenPlaceholders([
      ["U1JHMDAxfDIwMjYtMTAtMTU", "order"],
      ["SYN001", "locator"],
    ]);
    const today = new Date().toISOString().slice(0, 10);
    expect(
      placeholders.value(
        {
          path: "/v1/booking/flight-orders/U1JHMDAxfDIwMjYtMTAtMTU",
          remark: "VELEXIS VX2B3C4D",
          records: [{ reference: "SYN001", creationDate: `${today}T09:00:00.000` }],
          flight: "2099-03-15T07:15:00",
          supplyId: "sup_0123456789ABCDEF",
          duration_ms: 12,
        },
        undefined,
      ),
    ).toEqual({
      path: "/v1/booking/flight-orders/<order-1>",
      remark: "VELEXIS <reference-1>",
      records: [{ reference: "<locator-1>", creationDate: "<timestamp>" }],
      flight: "2099-03-15T07:15:00",
      supplyId: "<sup-1>",
      duration_ms: "<duration>",
    });
  });
});

describe("the golden files' contents [OBE-124 AC3]", () => {
  const text = (value: unknown) => printGolden({ steps: [{ caller: "alpha", body: { value } }] });

  it("refuses a golden text with a card number, a security code, a token, a credential or an unmasked document number", () => {
    expect(() =>
      expectNoSecrets("x.json", text("IB3436 98.47 EUR 2099-03-15T07:15:00 5678 411111")),
    ).not.toThrow();
    expect(() => expectNoSecrets("x.json", text("card 4111 1111 1111 1111"))).toThrow(
      /x\.json holds a card number/,
    );
    expect(() => expectNoSecrets("x.json", text({ securityCode: "737" }))).toThrow(
      /x\.json holds a security code/,
    );
    for (const leak of [`POST ${OAUTH_TOKEN_PATH}`, "Bearer abc", "access_token=abc", "client_secret=abc"]) {
      expect(() => expectNoSecrets("x.json", text(leak))).toThrow(
        /x\.json holds the token request or a token/,
      );
    }
    for (const leak of [clientId, clientSecret, alphaSk, STRIPE_KEYS.STRIPE_SECRET_KEY_TEST]) {
      expect(() => expectNoSecrets("x.json", text(`id ${leak}.`))).toThrow(/x\.json holds a credential/);
    }
    for (const leak of [PASSPORT_NUMBER, IDENTIFICATION_NUMBERS.idCard]) {
      expect(() => expectNoSecrets("x.json", text(`number ${leak}`))).toThrow(
        /x\.json holds an unmasked document number/,
      );
    }
  });

  it("names a credential of the set-up as a credential, also one whose characters read as a card number [FIX-W85-GOLDEN-AC3]", () => {
    // The shape of the run's Stripe keys (`sk_test_` and 40 hex characters) holding Visa's test number.
    const cardShaped = `sk_test_4111111111111111${"a".repeat(24)}`;
    expect(holdsCardNumber(cardShaped)).toBe(true);
    expect(() => expectNoSecrets("x.json", text(`id ${cardShaped}.`), [cardShaped])).toThrow(
      /x\.json holds a credential/,
    );
  });
});

// The reconcile scenarios run first: a scan takes every due pending booking of alpha, so no booking that an earlier
// scenario left pending (an unknown outcome of checkout.complete) may be there.
describe("booking.reconcile: Queue List and the read by reference", () => {
  /** The first `booking.reconcile` of a booking, queued 30 s later by checkout.complete, run now. */
  const firstAttempt = async (bookingId: string): Promise<void> => {
    workerAheadMs = 30 * SECOND;
    await runDelayed(
      bookingsQueue,
      reconcileJobId(bookingId, "first"),
      "booking.reconcile (the first attempt)",
    );
  };
  /** A scan takes every due pending booking: none but the scenario's may be there. */
  const expectNoPendingBooking = async (): Promise<void> => {
    const pending = await alphaTx((trx) =>
      trx.selectFrom("bookings").select("id").where("status", "=", "pending").execute(),
    );
    expect(pending, "a pending booking of an earlier scenario").toEqual([]);
  };
  const pendingBookingOf = (res: request.Response): string => {
    expect(res.status).toBe(504);
    return String((res.body as { error: { details: { bookingId: string } } }).error.details.bookingId);
  };

  it(
    "an order whose answer was lost but that exists: a 429, then found [OBE-124 AC1]",
    async () => {
      await expectNoPendingBooking();
      const checkout = await paidCheckout();
      await scenario(
        "reconcile/found.json",
        "booking.reconcile: the stub's timeout on Flight Create Orders (the order stored), the first attempt rate-limited, the scan two minutes later finds, captures and issues it",
        async () => {
          const bookingId = pendingBookingOf(await complete(checkout.id, "timeout"));
          stub.setDefaultScenario("rate-limited");
          await firstAttempt(bookingId);
          stub.setDefaultScenario("success");
          await reconcileScan(bookingId, 2 * MINUTE);
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "an order that was never created [OBE-124 AC1]",
    async () => {
      await expectNoPendingBooking();
      const checkout = await paidCheckout();
      await scenario(
        "reconcile/not-found.json",
        "booking.reconcile: the stub's timeout-lost on Flight Create Orders (no order), the first attempt and the scan at reconcile_until",
        async () => {
          const bookingId = pendingBookingOf(await complete(checkout.id, "timeout-lost"));
          await firstAttempt(bookingId);
          await reconcileScan(bookingId, 15 * MINUTE + 30 * SECOND);
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "PNRs with the lead traveller's name but not the booking's remark [OBE-124 AC1]",
    async () => {
      await expectNoPendingBooking();
      await withinOneMinute(30 * SECOND);
      // Another booking of the same lead traveller, made just before: its PNR is on the booking queue in the order's
      // minute, with the remark of its own reference.
      await newBooking();
      const checkout = await paidCheckout();
      await scenario(
        "reconcile/name-without-remark.json",
        "booking.reconcile: the order lost (timeout-lost), another PNR of the lead's name read by its record locator and refused, the scan at reconcile_until",
        async () => {
          const bookingId = pendingBookingOf(await complete(checkout.id, "timeout-lost"));
          await firstAttempt(bookingId);
          await reconcileScan(bookingId, 15 * MINUTE + 30 * SECOND);
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "an OTA without a booking queue [OBE-124 AC1]",
    async () => {
      const setQueue = (number: number | null) =>
        alphaTx((trx) =>
          trx.updateTable("storefront_settings").set({ booking_queue_number: number }).execute(),
        );
      const { booking_queue_number: queue } = await alphaTx((trx) =>
        trx.selectFrom("storefront_settings").select("booking_queue_number").executeTakeFirstOrThrow(),
      );
      await setQueue(null);
      try {
        await expectNoPendingBooking();
        const checkout = await paidCheckout();
        await scenario(
          "reconcile/no-queue.json",
          "booking.reconcile: no booking queue, the order sent without automatedProcess and lost (timeout), the attempts without a search",
          async () => {
            const bookingId = pendingBookingOf(await complete(checkout.id, "timeout"));
            await firstAttempt(bookingId);
            await reconcileScan(bookingId, 15 * MINUTE + 30 * SECOND);
          },
        );
      } finally {
        await setQueue(queue);
      }
    },
    SCENARIO_TIMEOUT_MS,
  );
});

describe("checkout.complete: create and issue", () => {
  const completeScenario = (file: string, title: string, policy: Policy, scenarioName?: StubScenario) =>
    it(
      `${title} [OBE-124 AC1]`,
      async () => {
        await setPolicy(policy);
        const checkout = await paidCheckout();
        await scenario(`complete/${file}`, `checkout.complete: ${title}`, async () => {
          await complete(checkout.id, scenarioName);
        });
      },
      SCENARIO_TIMEOUT_MS,
    );

  completeScenario(
    "issue-at-booking.json",
    "issue_at_booking, the order created with issue=true",
    "issue_at_booking",
  );
  completeScenario(
    "issue-after-payment.json",
    "issue_after_payment, the order created, captured, then issued",
    "issue_after_payment",
  );
  completeScenario(
    "manual-review.json",
    "manual_review, the order created and kept for staff",
    "manual_review",
  );
  completeScenario(
    "sold-out.json",
    "the stub's sold-out answer to Flight Create Orders, the authorisation voided",
    "issue_after_payment",
    "sold-out",
  );
  completeScenario(
    "server-error.json",
    "the stub's server error on Flight Create Orders, an unknown outcome (504)",
    "issue_after_payment",
    "server-error",
  );
  completeScenario(
    "ticketing-failed.json",
    "the stub's ticketing-failed answer to Flight Order Issue, the next attempt set",
    "issue_after_payment",
    "ticketing-failed",
  );

  it(
    "re-pricing a checkout with a checked bag [OBE-124 AC1]",
    async () => {
      const checkout = await paidCheckout({
        prepare: async (paid) => {
          const catalogue = await call(KEY, "GET", `/v1/priced-offers/${paid.pricedOfferId}/ancillaries`);
          expect(catalogue.status).toBe(200);
          // OBE-185 (ruling T; the contract's AncillaryCatalogue.checkedBags: "For a Velexis source this list is empty,
          // `AncillaryCatalogue.seatsSupported` is false, and the options are in the neutral list `extras` of the same
          // object."): alpha is on the Velexis test account, so the one-bag option is read from `extras` (an
          // ExtraOption, the same id), where it was read from `checkedBags`. The request and the golden file are
          // unchanged.
          const bag = (
            catalogue.body as {
              extras: Array<{ id: string; kind: string; bagType: string | null; maxQuantity: number }>;
            }
          ).extras.find(
            (option) => option.kind === "bag" && option.bagType === "checked" && option.maxQuantity === 1,
          );
          expect(bag).toBeDefined();
          const res = await call(KEY, "PUT", `/v1/checkouts/${paid.id}/ancillaries`, {
            body: { selections: [{ optionId: bag?.id, travelerId: "1" }] },
          });
          expect(res.status).toBe(200);
          return res.body as CheckoutBody;
        },
      });
      // Past the re-price threshold, as complete-stripe.int.test.ts prices a checkout with extras again.
      await agePricedOffer(checkout.pricedOfferId);
      await scenario(
        "complete/repriced-with-extras.json",
        "checkout.complete: a checkout with one checked bag, priced again with it, the order holding it",
        async () => {
          await complete(checkout.id);
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "a priced offer older than ten minutes [OBE-124 AC1]",
    async () => {
      const checkout = await paidCheckout();
      await agePricedOffer(checkout.pricedOfferId);
      await scenario(
        "complete/repriced-after-ten-minutes.json",
        "checkout.complete: a priced offer older than ten minutes, priced again, the order at the same price",
        async () => {
          await complete(checkout.id);
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "an order with forms of identification [OBE-124 AC1]",
    async () => {
      // As identification-numbers.int.test.ts: the order the API sends gets forms of identification added on its way to
      // the stub (a spy around AmadeusClient.createFlightOrders); the call log keeps their last 4 characters.
      const client = api.app.get(AmadeusClient, { strict: false });
      const createFlightOrders = client.createFlightOrders.bind(client);
      vi.spyOn(client, "createFlightOrders").mockImplementation((context, order, options) => {
        const data = (order.body as unknown as { data: Record<string, unknown> }).data;
        const body = {
          data: {
            ...data,
            formOfIdentifications: [
              { identificationType: "PASSPORT", number: IDENTIFICATION_NUMBERS.passport, travelerIds: ["1"] },
              {
                identificationType: "NATIONAL_IDENTITY_CARD",
                number: IDENTIFICATION_NUMBERS.idCard,
                travelerIds: ["1"],
              },
              {
                identificationType: "DRIVERS_LICENSE",
                number: IDENTIFICATION_NUMBERS.licence,
                travelerIds: ["1"],
              },
            ],
          },
        } as unknown as typeof order.body;
        return createFlightOrders(context, { ...order, body }, options);
      });
      const checkout = await paidCheckout();
      await scenario(
        "complete/forms-of-identification.json",
        "checkout.complete: issue_after_payment, the order sent with three forms of identification, then bookings.get with refresh",
        async () => {
          const res = await complete(checkout.id);
          const body = res.body as { booking: { id: string }; bookingToken: string };
          // The customer's refresh that identification-numbers.int.test.ts sends a minute later, past the throttle: the
          // call log keeps the last 4 characters of the numbers in the order Amadeus answers with too.
          await ageLastRead(body.booking.id);
          await call(guestOf(body.bookingToken), "GET", `/v1/bookings/${body.booking.id}?refresh=true`);
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );
});

describe("ticketing.issue: the worker's Flight Order Issue", () => {
  /** How far ahead of the wall clock the worker's clock must be for the booking's next ticketing attempt to be due. */
  const nextAttemptDueInMs = async (bookingId: string): Promise<number> => {
    const row = await alphaTx((trx) =>
      trx
        .selectFrom("bookings")
        .select("ticketing_next_attempt_at")
        .where("id", "=", bookingId)
        .executeTakeFirstOrThrow(),
    );
    const next = row.ticketing_next_attempt_at;
    expect(next).toBeInstanceOf(Date);
    return (next?.getTime() ?? Date.now()) - Date.now() + SECOND;
  };

  /** A booking whose issuance at checkout.complete failed (the stub's ticketing-failed), its next attempt set. */
  const failedIssuance = async (): Promise<{ readonly id: string; readonly dueInMs: number }> => {
    const checkout = await paidCheckout();
    const res = await complete(checkout.id, "ticketing-failed");
    expect(res.status).toBe(201);
    const id = (res.body as { booking: { id: string } }).booking.id;
    return { id, dueInMs: await nextAttemptDueInMs(id) };
  };

  it(
    "a retry the airline refuses again (ticketing-failed) [OBE-124 AC1]",
    async () => {
      const booking = await failedIssuance();
      stub.setDefaultScenario("ticketing-failed");
      await scenario(
        "ticketing/retry-refused.json",
        "ticketing.issue: the next attempt, refused again",
        async () => {
          await ticketingAttempt(booking.id, booking.dueInMs);
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "a retry the airline accepts [OBE-124 AC1]",
    async () => {
      const booking = await failedIssuance();
      await scenario("ticketing/retry-issued.json", "ticketing.issue: the next attempt, issued", async () => {
        await ticketingAttempt(booking.id, booking.dueInMs);
      });
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "a deadline less than 2 hours away: the order read again, no issuance [OBE-124 AC1]",
    async () => {
      const booking = await failedIssuance();
      await alphaTx((trx) =>
        trx
          .updateTable("bookings")
          .set({ ticketing_deadline_at: new Date(Date.now() + booking.dueInMs + 60 * MINUTE) })
          .where("id", "=", booking.id)
          .execute(),
      );
      await scenario(
        "ticketing/deadline-reread.json",
        "ticketing.issue: the next attempt with the ticketing deadline an hour away, the order read again",
        async () => {
          await ticketingAttempt(booking.id, booking.dueInMs);
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "a timed-out issuance followed by a resync [OBE-124 AC1]",
    async () => {
      const booking = await failedIssuance();
      await scenario(
        "ticketing/timeout-resync.json",
        "ticketing.issue: the next attempt times out at the stub (tickets issued); the attempt after it reads the order again and records the ticket, with no second issue call",
        async () => {
          nextCallWith(worker, "issueFlightOrder", "timeout");
          await ticketingAttempt(booking.id, booking.dueInMs);
          // As ticketing.int.test.ts: "may have issued" sets the next attempt 15 minutes later, whose read finds the
          // ticket the timed-out call issued.
          await ticketingAttempt(booking.id, await nextAttemptDueInMs(booking.id));
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );
});

/** A confirmed booking (manual_review: no ticket) whose last read is old enough, and its stub order's id. */
async function bookingToRead(): Promise<Booking & { readonly orderId: string }> {
  const booking = await newBooking("manual_review");
  await ageLastRead(booking.id);
  const orderId = (await bookingRow(booking.id)).amadeus_order_id;
  expect(orderId).toBeTruthy();
  return { ...booking, orderId: orderId ?? "" };
}

/** The new local times of a schedule change of segment 3 (one hour later). */
const LATER = Object.freeze({ departureAt: "2099-03-15T08:15:00", arrivalAt: "2099-03-15T10:20:00" });

describe("booking.sync: the worker's Flight Order Management GET", () => {
  const syncScenario = (file: string, title: string, airline: (orderId: string) => Promise<void> | void) =>
    it(
      `${title} [OBE-124 AC1]`,
      async () => {
        const booking = await bookingToRead();
        await airline(booking.orderId);
        await scenario(`sync/${file}`, `booking.sync: ${title}`, async () => {
          await syncAttempt(booking.id);
        });
      },
      SCENARIO_TIMEOUT_MS,
    );

  syncScenario(
    "schedule-change.json",
    "a schedule change by the airline (segment 3 an hour later)",
    (orderId) => {
      expect(stub.orders.changeSegment(orderId, "3", LATER)).toBeDefined();
    },
  );
  syncScenario("airline-cancelled.json", "a cancellation by the airline", (orderId) => {
    expect(stub.orders.cancelByAirline(orderId)).toBeDefined();
  });
  syncScenario("order-not-found.json", "an order Amadeus no longer returns", () => {
    resetStubOrders();
  });
  syncScenario("tickets-issued.json", "the tickets the airline issued meanwhile", async (orderId) => {
    await stubFetch(`/v1/booking/flight-orders/${encodeURIComponent(orderId)}/issuance`, {
      method: "POST",
      body: buildIssueRequest(["2"]),
    });
  });
});

describe("bookings.get, getTicketingStatus and getFareRules: the API's Flight Order Management GET", () => {
  const refreshScenario = (
    file: string,
    title: string,
    path: (bookingId: string) => string,
    options: {
      readonly airline?: (orderId: string) => Promise<void> | void;
      readonly scenario?: StubScenario;
    } = {},
  ) =>
    it(
      `${title} [OBE-124 AC1]`,
      async () => {
        const booking = await bookingToRead();
        await options.airline?.(booking.orderId);
        await scenario(`refresh/${file}`, title, async () => {
          await call(
            booking.caller,
            "GET",
            path(booking.id),
            options.scenario === undefined ? {} : { scenario: options.scenario },
          );
        });
      },
      SCENARIO_TIMEOUT_MS,
    );

  refreshScenario("booking.json", "bookings.get with refresh", (id) => `/v1/bookings/${id}?refresh=true`);
  refreshScenario(
    "server-error.json",
    "bookings.get with refresh, the stub's server error",
    (id) => `/v1/bookings/${id}?refresh=true`,
    { scenario: "server-error" },
  );
  refreshScenario(
    "order-not-found.json",
    "bookings.get with refresh, an order Amadeus no longer has",
    (id) => `/v1/bookings/${id}?refresh=true`,
    { airline: () => resetStubOrders() },
  );
  refreshScenario(
    "schedule-change.json",
    "bookings.get with refresh, a schedule change it sees first",
    (id) => `/v1/bookings/${id}?refresh=true`,
    { airline: (orderId) => void stub.orders.changeSegment(orderId, "3", LATER) },
  );
  refreshScenario(
    "airline-cancelled.json",
    "bookings.get with refresh, an airline cancellation it sees first",
    (id) => `/v1/bookings/${id}?refresh=true`,
    { airline: (orderId) => void stub.orders.cancelByAirline(orderId) },
  );
  refreshScenario(
    "ticketing-status.json",
    "bookings.getTicketingStatus with refresh, tickets issued at the airline meanwhile",
    (id) => `/v1/bookings/${id}/ticketing?refresh=true`,
    {
      airline: (orderId) =>
        stubFetch(`/v1/booking/flight-orders/${encodeURIComponent(orderId)}/issuance`, {
          method: "POST",
          body: buildIssueRequest(["2"]),
        }),
    },
  );
  refreshScenario(
    "fare-rules.json",
    "bookings.getFareRules, loaded from Amadeus",
    (id) => `/v1/bookings/${id}/fare-rules`,
  );
});

describe("bookings.update: the API's Flight Order Management PATCH", () => {
  const update = (booking: Booking, ifMatch: string, text: string, scenarioName?: StubScenario) =>
    call(booking.caller, "PATCH", `/v1/bookings/${booking.id}`, {
      body: { remarks: [{ text }] },
      ifMatch,
      ...(scenarioName === undefined ? {} : { scenario: scenarioName }),
    });

  it(
    "a guest adds a special request [OBE-124 AC1]",
    async () => {
      const booking = await newBooking("manual_review");
      const etag = await etagOf(booking);
      await scenario("update/special-request.json", "bookings.update: a special request added", async () => {
        await update(booking, etag, "Extra legroom please");
      });
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "the contacts changed and a special request added [OBE-124 AC1]",
    async () => {
      const booking = await newBooking("manual_review");
      const etag = await etagOf(booking);
      await scenario(
        "update/contacts.json",
        "bookings.update: the primary contact changed and a special request added",
        async () => {
          await call(booking.caller, "PATCH", `/v1/bookings/${booking.id}`, {
            body: {
              contacts: [{ ...CONTACT, emailAddress: "contact.changed@example.com" }],
              remarks: [{ text: "Window seat" }],
            },
            ifMatch: etag,
          });
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "Amadeus refuses the PATCH with 2552 [OBE-124 AC1]",
    async () => {
      const booking = await newBooking("manual_review");
      const etag = await etagOf(booking);
      await scenario(
        "update/version-conflict.json",
        "bookings.update: the stub's version-conflict",
        async () => {
          await update(booking, etag, "Window seat", "version-conflict");
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "a PATCH that times out (applied at Amadeus) [OBE-124 AC1]",
    async () => {
      const booking = await newBooking("manual_review");
      const etag = await etagOf(booking);
      await scenario(
        "update/timeout-applied.json",
        "bookings.update: the PATCH times out at the stub after applying the change, the order read back",
        async () => {
          nextCallWith(api.app, "patchFlightOrder", "timeout");
          await update(booking, etag, "Wheelchair at arrival");
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );

  it(
    "a lost answer that changed nothing, then an Amadeus 500, then the retry [OBE-124 AC1]",
    async () => {
      const booking = await newBooking("manual_review");
      const etag = await etagOf(booking);
      await scenario(
        "update/lost-then-server-error.json",
        "bookings.update: the PATCH lost at the stub (timeout-lost), then a 500, each read back, then the retry",
        async () => {
          nextCallWith(api.app, "patchFlightOrder", "timeout-lost");
          nextCallWith(api.app, "patchFlightOrder", "server-error");
          await update(booking, etag, "Aisle seat");
          await update(booking, etag, "Aisle seat");
          await update(booking, etag, "Aisle seat");
        },
      );
    },
    SCENARIO_TIMEOUT_MS,
  );
});

describe("bookings.cancel: the API's Flight Order Management DELETE", () => {
  /** The quote and the cancellation of a booking, as cancel.int.test.ts sends them. */
  const quoteAndCancel = async (
    booking: Booking,
    etag: string,
    scenarioName?: StubScenario,
  ): Promise<void> => {
    const quoted = await call(booking.caller, "GET", `/v1/bookings/${booking.id}/cancellation-quote`);
    expect(quoted.status).toBe(200);
    await call(booking.caller, "POST", `/v1/bookings/${booking.id}/cancellation`, {
      body: {
        reasonCode: "change_of_plans",
        comment: "Trip postponed",
        expectedRefund: (quoted.body as { estimatedRefund: unknown }).estimatedRefund,
      },
      ifMatch: etag,
      ...(scenarioName === undefined ? {} : { scenario: scenarioName }),
    });
  };
  const checkPrefix = (bookingId: string): string => `${CANCELLATION_CHECK_JOB}:${bookingId}:`;

  const cancelScenario = (
    file: string,
    title: string,
    policy: Policy,
    run: (booking: Booking, etag: string) => Promise<void>,
  ) =>
    it(
      `${title} [OBE-124 AC1]`,
      async () => {
        const booking = await newBooking(policy);
        const etag = await etagOf(booking);
        await scenario(`cancel/${file}`, `bookings.cancel: ${title}`, () => run(booking, etag));
      },
      SCENARIO_TIMEOUT_MS,
    );

  cancelScenario(
    "release.json",
    "an unticketed booking, the order cancelled",
    "manual_review",
    (booking, etag) => quoteAndCancel(booking, etag),
  );
  cancelScenario(
    "void.json",
    "a booking ticketed today, the order cancelled",
    "issue_after_payment",
    (booking, etag) => quoteAndCancel(booking, etag),
  );
  cancelScenario(
    "refused.json",
    "the airline refuses the DELETE (cancel-refused)",
    "manual_review",
    async (booking, etag) => {
      nextCallWith(api.app, "cancelFlightOrder", "cancel-refused");
      await quoteAndCancel(booking, etag);
    },
  );
  cancelScenario(
    "timeout-applied.json",
    "a DELETE without an answer that the airline applied, then the worker's check",
    "manual_review",
    async (booking, etag) => {
      nextCallWith(api.app, "cancelFlightOrder", "timeout");
      await quoteAndCancel(booking, etag);
      await runDelayed(bookingsQueue, checkPrefix(booking.id), "booking.cancellation_check");
    },
  );
  cancelScenario(
    "timeout-lost.json",
    "a DELETE without an answer that never reached the order, then the worker's check",
    "manual_review",
    async (booking, etag) => {
      nextCallWith(api.app, "cancelFlightOrder", "timeout-lost");
      await quoteAndCancel(booking, etag);
      await runDelayed(bookingsQueue, checkPrefix(booking.id), "booking.cancellation_check");
    },
  );
  cancelScenario("version-conflict.json", "Amadeus answers 2552", "manual_review", (booking, etag) =>
    quoteAndCancel(booking, etag, "version-conflict"),
  );
  cancelScenario(
    "order-not-found.json",
    "an order Amadeus no longer has when the DELETE arrives",
    "manual_review",
    async (booking, etag) => {
      const quoted = await call(booking.caller, "GET", `/v1/bookings/${booking.id}/cancellation-quote`);
      expect(quoted.status).toBe(200);
      // The order disappears at Amadeus between the quote and the cancellation (no Amadeus call of the test's own).
      resetStubOrders();
      await call(booking.caller, "POST", `/v1/bookings/${booking.id}/cancellation`, {
        body: {
          reasonCode: "change_of_plans",
          comment: "Trip postponed",
          expectedRefund: (quoted.body as { estimatedRefund: unknown }).estimatedRefund,
        },
        ifMatch: etag,
      });
    },
  );
});
