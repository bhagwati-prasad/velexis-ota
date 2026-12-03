// The PKFare client against a loopback server and PostgreSQL 16 (OBE-159 steps 3, 6, 7 and 9; multi-supplier plan
// §4.6 and §4.15, plan key BM6-01):
//   - the target: Velexis's PKFare account and its source written through X-075's row builders (`insertSupplierAccountRow`,
//     the partner key sealed with the test KEK for the account's associated data, as the platform seals it), read as
//     velexis_ota_app through `PlatformReadRepository` and resolved by `resolveSupplierTarget` (OBE-146's order of hosts
//     and guard): the account's host, the environment's override before it, and with APP_ENV=production a host outside
//     `PKFARE_OFFICIAL_BASE_URLS` refused before any call;
//   - the call: one signed JSON POST to the guarded host only, never a redirect followed, a call past its time-out
//     aborted, a write that failed sent once;
//   - the call log: each call one `supplier_requests` row through `tenantTx` (provider `pkfare`, PKFare's operation in
//     `supplier_operation`, no Amadeus column, the supply id), with no partner key, sign, partner id or passport number
//     in any row, log line or error, and none of them in the console's supplier log, a booking's recent calls or the
//     support reads' log of a booking, which list Amadeus rows only.
// Every value is made up. The server listens on 127.0.0.1 only, and the client's fetch refuses any other origin, so no
// request can leave the machine whatever the code under test does. The file runs on its own clone of the template.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { encryptValue, type KeyProvider } from "@velexis/crypto";
import {
  createPlatformDb,
  createPool,
  createTenantDb,
  sql,
  tenantTx,
  type Insertable,
  type TenantDatabase,
  type TenantDb,
} from "@velexis/db";
import { migrateTenantSchema } from "@velexis/db/migrate";
import { createTestDatabase, TEST_DATABASE_DROP_BUDGET_MS, type TestDatabase } from "@velexis/testing";
import type { PinoLogger } from "nestjs-pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newBookingReference } from "../../../src/bookings/booking-reference";
import { Clock } from "../../../src/common/clock";
import { IdGenerator, newId } from "../../../src/common/ids";
import { ConsoleBookingsRepository } from "../../../src/console/console-bookings.repository";
import { SupplierLogRepository } from "../../../src/console/supplier-log.repository";
import { TENANT_MIGRATIONS_DIR } from "../../../src/provisioning/provisioning.service";
import { DEFAULT_PKFARE_LIMITS, type PkfareLimits } from "../../../src/supply/adapters/pkfare/limits";
import {
  PkfareClient,
  type PkfareFetch,
  type PkfareRequest,
  type PkfareTarget,
} from "../../../src/supply/adapters/pkfare/pkfare.client";
import {
  resolveSupplierTarget,
  type SupplierTargetInput,
} from "../../../src/supply/registry/supply-host-guard";
import { SupplierRequestsRepository } from "../../../src/supply/supplier-requests.repository";
import { PlatformReadRepository } from "../../../src/tenancy/platform-read.repository";
import type { TenantContext } from "../../../src/tenancy/tenant-context";
import { TenantTx, type TenantTransaction } from "../../../src/tenancy/tenant-tx";
import { insertSupplierAccountRow } from "../../builders/platform-rows";
import { testKeyProvider } from "../../helpers/api-env";

const SCHEMA = "tenant_pkfare_client";
const PARTNER_ID = "made-up-partner-5182";
const PARTNER_KEY = "made-up-partner-key-3e8d0b71";
const SIGN = createHash("md5").update(`${PARTNER_ID}${PARTNER_KEY}`).digest("hex");
const PASSPORT = "Y40517392B";
const SECRETS = [PARTNER_KEY, SIGN, PARTNER_ID, PASSPORT];
const quietPoolLogger = { error: (): void => undefined };

// ---- The loopback servers ----------------------------------------------------------------------------------------

interface Received {
  readonly path: string;
  readonly method: string;
  readonly body: string;
}

/** A server on 127.0.0.1 that answers each path with `routes[path]` and keeps every request it got. */
async function loopback(
  routes: Record<string, (response: ServerResponse) => void>,
): Promise<{ server: Server; origin: string; received: Received[] }> {
  const received: Received[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = request.url ?? "";
      received.push({ path, method: request.method ?? "", body: Buffer.concat(chunks).toString("utf8") });
      const route = routes[path];
      if (route === undefined) {
        response.writeHead(404).end();
        return;
      }
      route(response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${String(port)}`, received };
}

const json =
  (status: number, body: unknown) =>
  (response: ServerResponse): void => {
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };

/** Never answers: the client's time-out ends the call. The socket closes when the server does. */
const silent = (): void => undefined;

let main: Awaited<ReturnType<typeof loopback>>;
let elsewhere: Awaited<ReturnType<typeof loopback>>;
let override: Awaited<ReturnType<typeof loopback>>;

/** The client's fetch: the real one, refusing any origin but the test's servers. */
const loopbackOnly: PkfareFetch = ((url: string | URL | Request, init?: RequestInit) => {
  const target = String(url);
  if (![main.origin, elsewhere.origin, override.origin].some((origin) => target.startsWith(`${origin}/`))) {
    return Promise.reject(new Error(`pkfare-client.int.test.ts refuses ${new URL(target).origin}`));
  }
  return fetch(url, init);
}) as PkfareFetch;

// ---- Database, platform rows, client ----------------------------------------------------------------------------

let db: TestDatabase;
let otaPool: ReturnType<typeof createPool>;
let migratorPool: ReturnType<typeof createPool>;
let app: TenantDb;
let keys: KeyProvider;
let account: { id: string; sourceId: string; supplyId: string };
let platform: PlatformReadRepository;

interface LoggedCall {
  readonly level: string;
  readonly text: string;
}

function recordingLogger(): { logger: PinoLogger; calls: LoggedCall[] } {
  const calls: LoggedCall[] = [];
  const keep =
    (level: string) =>
    (...args: unknown[]): void => {
      calls.push({ level, text: JSON.stringify(args) });
    };
  const logger = {
    info: keep("info"),
    warn: keep("warn"),
    error: keep("error"),
    debug: keep("debug"),
    setContext: (): void => undefined,
  } as unknown as PinoLogger;
  return { logger, calls };
}

const fast: PkfareLimits = {
  timeoutMs: { ...DEFAULT_PKFARE_LIMITS.timeoutMs, Shopping: 300, PreciseBooking: 300 },
};

function client(limits: PkfareLimits = DEFAULT_PKFARE_LIMITS): {
  client: PkfareClient;
  logged: LoggedCall[];
} {
  const tenants = { require: () => ({ schemaName: SCHEMA }) } as unknown as TenantContext;
  const { logger, calls } = recordingLogger();
  return {
    client: new PkfareClient(
      loopbackOnly,
      keys,
      new TenantTx(app, tenants),
      new SupplierRequestsRepository(),
      new IdGenerator(new Clock()),
      logger,
      limits,
    ),
    logged: calls,
  };
}

const inTenant = <T>(fn: (trx: TenantTransaction) => Promise<T>): Promise<T> => tenantTx(app, SCHEMA, fn);

/** The target of the PKFare source, resolved as the registry resolves it. */
async function target(options: { appEnv?: string; override?: string } = {}): Promise<PkfareTarget> {
  const input: SupplierTargetInput = {
    supplier: "pkfare",
    environment: "test",
    supplySourceId: account.sourceId,
    supplyId: account.supplyId,
  };
  const resolved = await resolveSupplierTarget(
    platform,
    { appEnv: options.appEnv ?? "test", override: () => options.override },
    input,
  );
  if (!resolved.ok) {
    throw new Error(`no target: ${resolved.reason}`);
  }
  return resolved.target;
}

beforeAll(async () => {
  db = await createTestDatabase();
  keys = await testKeyProvider();
  otaPool = createPool(db.urlFor("ota"), {
    applicationName: "ota-test-app",
    logger: quietPoolLogger,
    max: 4,
  });
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: quietPoolLogger,
    max: 1,
  });
  app = createTenantDb(otaPool, { appEnv: "test" });
  platform = new PlatformReadRepository(createPlatformDb(otaPool));
  await migrateTenantSchema({
    schema: SCHEMA,
    dir: TENANT_MIGRATIONS_DIR,
    url: db.urlFor("provisioner"),
    create: true,
  });

  main = await loopback({
    "/json/shoppingV10": json(200, {
      errorCode: "0",
      errorMsg: "ok",
      data: { solutions: [{ solutionId: "s1" }] },
    }),
    "/json/silent": silent,
    "/json/moved": (response) => {
      response.writeHead(302, { location: `${elsewhere.origin}/json/shoppingV10` }).end();
    },
    "/json/preciseBooking": json(503, { errorCode: "S001", errorMsg: "busy", echo: "booking" }),
    "/json/preciseBookingEcho": json(200, { errorCode: "B022", errorMsg: "made-up business code" }),
  });
  elsewhere = await loopback({ "/json/shoppingV10": json(200, { errorCode: "0", data: {} }) });
  override = await loopback({ "/json/shoppingV10": json(200, { errorCode: "0", data: { solutions: [] } }) });

  const id = newId("sac");
  const { ciphertext, kekId } = await encryptValue(PARTNER_KEY, {
    aad: `platform.supplier_accounts.partner_key_ciphertext:${id}`,
    keys,
  });
  const written = await insertSupplierAccountRow(migratorPool, {
    id,
    supplier_id: "pkfare",
    environment: "test",
    host: main.origin,
    partner_id: PARTNER_ID,
    partner_key_ciphertext: ciphertext,
    encryption_key_id: kekId,
    status: "active",
    wallet_currency: "USD",
  });
  account = { id, sourceId: written.sourceId, supplyId: written.supplyId };
}, 60_000);

afterAll(async () => {
  for (const loop of [main, elsewhere, override]) {
    loop?.server.closeAllConnections();
    await new Promise((resolve) => loop?.server.close(resolve));
  }
  await otaPool?.end();
  await migratorPool?.end();
  await db?.drop();
}, TEST_DATABASE_DROP_BUDGET_MS);

// ---- Requests and rows ------------------------------------------------------------------------------------------

const SHOPPING: PkfareRequest = {
  operation: "Shopping",
  path: "/json/shoppingV10",
  body: {
    search: {
      adults: 1,
      searchAirLegs: [{ origin: "KUL", destination: "BKK", departureDate: "2027-03-01" }],
    },
  },
  recordedRequest: { search: { adults: 1, legs: 1 } },
  recordData: (data) => ({
    solutions: Array.isArray((data as { solutions?: unknown }).solutions)
      ? (data as { solutions: unknown[] }).solutions.length
      : 0,
  }),
};

/** A booking with a traveller's passport; the call log keeps an allow-list copy without it. */
const BOOKING: PkfareRequest = {
  operation: "PreciseBooking",
  path: "/json/preciseBooking",
  body: {
    booking: {
      passengers: [
        { passengerIndex: 1, psgType: "ADT", cardType: "P", cardNum: PASSPORT, lastName: "TRAVELLER" },
      ],
    },
  },
  recordedRequest: { booking: { passengers: [{ passengerIndex: 1, psgType: "ADT" }] } },
};

async function rowOf(id: string | null): Promise<Record<string, unknown>> {
  expect(id).toMatch(/^sreq_/);
  const row = await inTenant((trx) =>
    trx
      .selectFrom("supplier_requests")
      .selectAll()
      .where("id", "=", id ?? "")
      .executeTakeFirst(),
  );
  expect(row).toBeDefined();
  return row as unknown as Record<string, unknown>;
}

/** Every stored row of the table as JSON text (each column, the bodies included), read as velexis_ota_app. */
async function storedRowsText(): Promise<string> {
  const { rows } = await inTenant((trx) =>
    sql<{ row: string }>`SELECT row_to_json(r)::text AS row FROM supplier_requests AS r`.execute(trx),
  );
  return rows.map((entry) => entry.row).join("\n");
}

function expectNoSecret(text: string): void {
  for (const secret of SECRETS) {
    expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
  }
}

type BookingInsert = Insertable<TenantDatabase["bookings"]>;

/** A pending booking of the PKFare source, so a call can name it (no Amadeus column, bookings_supplier_fence_ck). */
function booking(): BookingInsert {
  const departure = new Date("2027-03-01T08:15:00.000Z");
  return {
    id: newId("bkg"),
    environment: "test",
    reference: newBookingReference(),
    status: "pending",
    ticketing_status: "pending",
    supplier: "pkfare",
    supply_id: account.supplyId,
    first_departure_at: departure,
    last_arrival_at: new Date(departure.getTime() + 3 * 60 * 60_000),
    currency: "USD",
    net_amount: "400.00",
    total_amount: "440.00",
    contact_email: "traveller@example.com",
    lead_last_name: "TRAVELLER",
  };
}

// ---- Tests ------------------------------------------------------------------------------------------------------

describe("the target of the PKFare source [OBE-159 step 3]", () => {
  it("[OBE-159 AC2] takes the account's host, the environment's override before it, and nothing in production but an official host", async () => {
    expect(await target()).toMatchObject({ host: main.origin, from: "account", supplyId: account.supplyId });
    expect((await target()).account).toMatchObject({ id: account.id, partnerId: PARTNER_ID });
    expect(await target({ override: override.origin })).toMatchObject({
      host: override.origin,
      from: "override",
    });

    const production = await resolveSupplierTarget(
      platform,
      { appEnv: "production", override: () => override.origin },
      {
        supplier: "pkfare",
        environment: "test",
        supplySourceId: account.sourceId,
        supplyId: account.supplyId,
      },
    );
    expect(production).toEqual({ ok: false, reason: "not_official" });
    // Resolving sends nothing: no request reached any of the servers.
    expect([main.received, elsewhere.received, override.received]).toEqual([[], [], []]);
  });
});

describe("pkfare-client on a loopback server [OBE-159 AC2, AC3]", () => {
  it("sends one signed POST to the guarded host and writes one PKFare row with no Amadeus column", async () => {
    const before = main.received.length;
    const { client: pkfare } = client();
    const answer = await pkfare.call(await target(), SHOPPING, {
      operation: "flights.search",
      requestId: "req_pkfare_int",
    });

    expect(answer).toMatchObject({
      status: 200,
      errorCode: "0",
      data: { solutions: [{ solutionId: "s1" }] },
    });
    const sent = main.received.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "POST", path: "/json/shoppingV10" });
    const body = JSON.parse(sent[0]?.body ?? "{}") as Record<string, unknown>;
    expect(Object.keys(body)[0]).toBe("authentication");
    expect(body["authentication"]).toEqual({ partnerId: PARTNER_ID, sign: SIGN });

    const row = await rowOf(answer.supplierRequestId);
    expect(row).toMatchObject({
      provider: "pkfare",
      environment: "test",
      operation: "flights.search",
      amadeus_api: null,
      amadeus_operation_id: null,
      supplier_operation: "Shopping",
      http_method: "POST",
      path: "/json/shoppingV10",
      http_status: 200,
      outcome: "success",
      error_codes: [],
      request_id: "req_pkfare_int",
      supply_id: account.supplyId,
      request_body: { search: { adults: 1, legs: 1 } },
      response_body: { errorCode: "0", data: { solutions: 1 } },
    });
  });

  it("follows no redirect: the 3xx fails the call and the other host gets nothing", async () => {
    const { client: pkfare } = client();
    const error = await pkfare
      .call(
        await target(),
        { ...SHOPPING, path: "/json/moved" },
        { operation: "flights.search", requestId: null },
      )
      .catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ name: "PkfareCallError", kind: "redirect", status: 302 });
    expect(elsewhere.received).toEqual([]);
    expect(await rowOf((error as { supplierRequestId: string | null }).supplierRequestId)).toMatchObject({
      provider: "pkfare",
      http_status: 302,
      outcome: "server_error",
    });
  });

  it("aborts a call past its time-out once and never sends it again", async () => {
    const before = main.received.filter((request) => request.path === "/json/silent").length;
    const { client: pkfare } = client(fast);
    const started = Date.now();
    const error = await pkfare
      .call(
        await target(),
        { ...SHOPPING, path: "/json/silent" },
        { operation: "flights.search", requestId: null },
      )
      .catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ kind: "timeout", status: null });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(main.received.filter((request) => request.path === "/json/silent").length - before).toBe(1);
    expect(await rowOf((error as { supplierRequestId: string | null }).supplierRequestId)).toMatchObject({
      outcome: "timeout",
      http_status: null,
      supplier_operation: "Shopping",
    });
  });

  it("[OBE-159 AC1] sends a write that failed once, and keeps the key, the sign, the partner id and the passport out of every row, log line and error", async () => {
    const before = main.received.filter((request) => request.path === "/json/preciseBooking").length;
    const row = booking();
    await inTenant((trx) => trx.insertInto("bookings").values(row).execute());
    const { client: pkfare, logged } = client();

    const failed = await pkfare
      .call(await target(), BOOKING, { operation: "checkout.complete", requestId: null, bookingId: row.id })
      .catch((thrown: unknown) => thrown);
    expect(failed).toMatchObject({ kind: "http", status: 503 });
    const sent = main.received.filter((request) => request.path === "/json/preciseBooking").slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toContain(PASSPORT);
    expect(sent[0]?.body).toContain(SIGN);

    const answered = await pkfare.call(
      await target(),
      { ...BOOKING, path: "/json/preciseBookingEcho" },
      { operation: "checkout.complete", requestId: null, bookingId: row.id },
    );
    expect(answered).toMatchObject({ status: 200, errorCode: "B022" });
    expect(await rowOf(answered.supplierRequestId)).toMatchObject({
      booking_id: row.id,
      supplier_operation: "PreciseBooking",
      error_codes: [],
      response_body: { errorCode: "B022" },
      request_body: { booking: { passengers: [{ passengerIndex: 1, psgType: "ADT" }] } },
    });

    const errorText = JSON.stringify(failed, Object.getOwnPropertyNames(failed)) + String(failed);
    expectNoSecret([await storedRowsText(), ...logged.map((call) => call.text), errorText].join("\n"));
  });
});

describe("the console's readers list Amadeus rows only [OBE-159 step 7, AC3]", () => {
  it("lists no PKFare row in the supplier log, a booking's recent calls or the support reads' booking log, and the Amadeus row as before", async () => {
    const row = booking();
    await inTenant((trx) => trx.insertInto("bookings").values(row).execute());
    const { client: pkfare } = client();
    const pkfareCall = await pkfare.call(await target(), SHOPPING, {
      operation: "flights.search",
      requestId: null,
      bookingId: row.id,
    });
    const amadeusId = newId("sreq");
    await inTenant((trx) =>
      new SupplierRequestsRepository().insert(trx, {
        id: amadeusId,
        environment: "test",
        provider: "amadeus",
        operation: "booking.get",
        amadeusApi: "FlightOrderManagement",
        amadeusOperationId: "getFlightOrder",
        httpMethod: "GET",
        path: "/v1/booking/flight-orders/MADE-UP",
        officeId: null,
        httpStatus: 200,
        outcome: "success",
        errorCodes: [],
        durationMs: 12,
        correlationId: null,
        requestId: null,
        requestBody: undefined,
        responseBody: undefined,
        bookingId: row.id,
        searchId: null,
        staffId: null,
        supplyId: null,
      }),
    );

    const log = await inTenant((trx) =>
      new SupplierLogRepository().page(trx, {
        environment: "test",
        ownSupplyIds: [account.supplyId],
        includeBodies: true,
        limit: 100,
      }),
    );
    const listed = log.map((entry) => entry.id);
    expect(listed).toContain(amadeusId);
    expect(listed).not.toContain(pkfareCall.supplierRequestId);
    expect(log.every((entry) => typeof entry.amadeusApi === "string")).toBe(true);

    const recent = await inTenant((trx) => new ConsoleBookingsRepository().supplierRequests(trx, row.id, 50));
    expect(recent.map((entry) => entry.id)).toEqual([amadeusId]);

    // The support reads' log of the booking (OBE-197) reads the Amadeus columns too: Amadeus rows only.
    const support = await inTenant((trx) =>
      new SupplierLogRepository().bookingPage(trx, { environment: "test", bookingId: row.id, limit: 50 }),
    );
    expect(support.map((entry) => [entry.id, entry.amadeusApi, entry.amadeusOperationId])).toEqual([
      [amadeusId, "FlightOrderManagement", "getFlightOrder"],
    ]);
  });
});
