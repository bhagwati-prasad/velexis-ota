// Integration tests of X-075 step 1 on PostgreSQL 16: the supply rows of src/supply-rows.ts on a clone of the migrated
// template (platform migrations 0001 to 0009), written as velexis_platform_app (the platform's tests) and as
// velexis_migrator (the OTA backend's tests and the end-to-end harness), under migration 0008's four triggers: a
// `tenant` connection sells through its own OTA's source, an account's source is a `velexis` source of `amadeus`, a
// source keeps its supplier, environment, credential source and OTA, and the id history only grows.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestDatabase,
  insertConnectionWithSource,
  insertSupplySource,
  insertVelexisAmadeusAccount,
  insertVelexisSupplierAccount,
  SUPPLY_ID_PATTERN,
  SUPPLY_SOURCE_ID_PATTERN,
  switchConnectionSource,
  type TestDatabase,
  type TestRole,
} from "../../src/index.js";

/** A source row as the tests compare it. */
interface SourceRow {
  readonly id: string;
  readonly supplier_id: string;
  readonly environment: string;
  readonly credential_source: string;
  readonly tenant_id: string | null;
  readonly version: number;
}

/** No secret: bytes that are not an envelope of @velexis/crypto. */
const PLACEHOLDER = Buffer.from("placeholder, not an envelope", "utf8");

let db: TestDatabase;
const pools = new Map<TestRole, pg.Pool>();

function poolOf(role: TestRole): pg.Pool {
  let pool = pools.get(role);
  if (pool === undefined) {
    pool = new pg.Pool({
      connectionString: db.urlFor(role),
      max: 2,
      application_name: "velexis-testing-int",
    });
    pool.on("error", () => undefined);
    pools.set(role, pool);
  }
  return pool;
}

let sequence = 0;
/** A fresh suffix of 16 Crockford characters for the ids of this file's rows. */
function suffix(): string {
  sequence += 1;
  return String(sequence).padStart(16, "0");
}

/** A tenant on the seeded plan (as the platform writes one), as velexis_platform_app. */
async function insertTenant(): Promise<string> {
  const id = `ten_01JATESTRW${suffix()}`;
  await poolOf("platform").query(
    "INSERT INTO platform.tenants (id, key, name, plan_code, status) VALUES ($1, $2, $3, 'early_access', 'active')",
    [id, `supply${String(sequence)}`, `Supply ${String(sequence)} Travel`],
  );
  return id;
}

function accountRow(environment: "test" | "live") {
  return {
    id: `ama_01JATESTRW${suffix()}`,
    name: `Velexis ${environment}`,
    environment,
    base_url: environment === "test" ? "http://127.0.0.1:4900" : "https://travel.api.amadeus.com",
    client_id: `velexis-${environment}`,
    client_secret_ciphertext: PLACEHOLDER,
    encryption_key_id: "local:v1",
    status: "active",
  };
}

function velexisRow(tenantId: string, accountId: string, environment: "test" | "live" = "test") {
  return {
    id: `sc_01JATESTRW${suffix()}`,
    tenant_id: tenantId,
    environment,
    credential_source: "velexis",
    amadeus_account_id: accountId,
    office_ids: ["NCE1A0955"],
    default_office_id: "NCE1A0955",
    status: "active",
  };
}

function ownRow(tenantId: string, environment: "test" | "live" = "test") {
  return {
    id: `sc_01JATESTRW${suffix()}`,
    tenant_id: tenantId,
    environment,
    credential_source: "tenant",
    base_url: "http://127.0.0.1:4900",
    client_id: "ota-own-client",
    client_secret_ciphertext: PLACEHOLDER,
    encryption_key_id: "local:v1",
    office_ids: ["NCE1B0001"],
    default_office_id: "NCE1B0001",
    status: "active",
  };
}

async function sourceOf(id: string): Promise<SourceRow | undefined> {
  const { rows } = await poolOf("migrator").query<SourceRow>(
    "SELECT id, supplier_id, environment, credential_source, tenant_id, version FROM platform.supply_sources " +
      "WHERE id = $1",
    [id],
  );
  return rows[0];
}

async function idsOf(sourceId: string): Promise<{ supply_id: string; current: boolean }[]> {
  const { rows } = await poolOf("migrator").query<{ supply_id: string; current: boolean }>(
    "SELECT supply_id, retired_at IS NULL AS current FROM platform.supply_source_ids WHERE supply_source_id = $1",
    [sourceId],
  );
  return rows;
}

async function connectionSourceOf(
  connectionId: string,
): Promise<{ supply_source_id: string | null; version: number }> {
  const { rows } = await poolOf("migrator").query<{ supply_source_id: string | null; version: number }>(
    "SELECT supply_source_id, version FROM platform.supplier_connections WHERE id = $1",
    [connectionId],
  );
  const [row] = rows;
  if (row === undefined) {
    throw new Error(`no connection ${connectionId}`);
  }
  return row;
}

async function counts(): Promise<{ sources: number; ids: number }> {
  const { rows } = await poolOf("migrator").query<{ sources: number; ids: number }>(
    "SELECT (SELECT count(*)::int FROM platform.supply_sources) AS sources, " +
      "(SELECT count(*)::int FROM platform.supply_source_ids) AS ids",
  );
  return rows[0] ?? { sources: -1, ids: -1 };
}

/** The test environment's account, written once: there is one Velexis Amadeus account per environment. */
let testAccount: { id: string; supply_source_id: string | null };

beforeAll(async () => {
  db = await createTestDatabase();
  testAccount = await insertVelexisAmadeusAccount(poolOf("platform"), accountRow("test"));
});

afterAll(async () => {
  await Promise.all([...pools.values()].map((pool) => pool.end()));
  await db?.drop();
});

describe("insertVelexisAmadeusAccount", () => {
  it("[X-075 AC1] writes the account with a new velexis source of amadeus in its environment and one current supply id", async () => {
    expect(testAccount.supply_source_id).toMatch(SUPPLY_SOURCE_ID_PATTERN);
    const sourceId = testAccount.supply_source_id ?? "";
    expect(await sourceOf(sourceId)).toEqual({
      id: sourceId,
      supplier_id: "amadeus",
      environment: "test",
      credential_source: "velexis",
      tenant_id: null,
      version: 1,
    });
    const ids = await idsOf(sourceId);
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatchObject({ current: true });
    expect(ids[0]?.supply_id).toMatch(SUPPLY_ID_PATTERN);
  });

  it("[X-075 AC1] writes as velexis_migrator too, and the live account's source is a live one", async () => {
    const live = await insertVelexisAmadeusAccount(poolOf("migrator"), accountRow("live"));
    expect(await sourceOf(live.supply_source_id ?? "")).toMatchObject({
      supplier_id: "amadeus",
      environment: "live",
      credential_source: "velexis",
    });
  });

  it("writes nothing when the account is refused: a second account of the environment", async () => {
    const before = await counts();
    await expect(insertVelexisAmadeusAccount(poolOf("platform"), accountRow("test"))).rejects.toMatchObject({
      code: "23505",
      constraint: "amadeus_accounts_environment_uq",
    });
    expect(await counts()).toEqual(before);
  });
});

describe("insertVelexisSupplierAccount [OBE-159 step 8]", () => {
  function pkfareAccountRow(environment: "test" | "live") {
    return {
      id: `sac_01JATESTRW${suffix()}`,
      supplier_id: "pkfare",
      environment,
      host: environment === "test" ? "http://127.0.0.1:4950" : "https://pkfare.example.net",
      partner_id: `partner-made-up-${environment}`,
      partner_key_ciphertext: PLACEHOLDER,
      encryption_key_id: "local:v1",
      status: "active",
      wallet_currency: "USD",
    };
  }

  it("[OBE-159 AC3] writes PKFare's account with a new velexis source of pkfare, its wallet's currency and one current supply id", async () => {
    const row = pkfareAccountRow("test");
    const written = await insertVelexisSupplierAccount(poolOf("migrator"), row);
    expect(written.account).toMatchObject({
      ...row,
      credential_source: "velexis",
      supply_source_id: written.sourceId,
    });
    expect(written.sourceId).toMatch(SUPPLY_SOURCE_ID_PATTERN);
    expect(await sourceOf(written.sourceId)).toEqual({
      id: written.sourceId,
      supplier_id: "pkfare",
      environment: "test",
      credential_source: "velexis",
      tenant_id: null,
      version: 1,
    });
    expect(await idsOf(written.sourceId)).toEqual([{ supply_id: written.supplyId, current: true }]);
    expect(written.supplyId).toMatch(SUPPLY_ID_PATTERN);

    // An OTA's PKFare connection is X-075's connection on that source: a velexis row of pkfare, no Amadeus account.
    const tenantId = await insertTenant();
    const connection = await insertConnectionWithSource(poolOf("migrator"), {
      id: `sc_01JATESTRW${suffix()}`,
      tenant_id: tenantId,
      environment: "test",
      provider: "pkfare",
      credential_source: "velexis",
      supply_source_id: written.sourceId,
      status: "active",
    });
    expect(connection).toMatchObject({
      provider: "pkfare",
      credential_source: "velexis",
      amadeus_account_id: null,
      supply_source_id: written.sourceId,
    });
  });

  it("writes nothing when the account is refused: a second account of the supplier and environment, an Amadeus one", async () => {
    await insertVelexisSupplierAccount(poolOf("platform"), pkfareAccountRow("live"));
    const before = await counts();
    await expect(
      insertVelexisSupplierAccount(poolOf("platform"), pkfareAccountRow("live")),
    ).rejects.toMatchObject({ code: "23505", constraint: "supplier_accounts_supplier_env_uq" });
    await expect(
      insertVelexisSupplierAccount(poolOf("migrator"), {
        ...pkfareAccountRow("test"),
        supplier_id: "amadeus",
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "supplier_accounts_not_amadeus_ck" });
    expect(await counts()).toEqual(before);
  });
});

describe("insertConnectionWithSource", () => {
  it("[X-075 AC1] puts a velexis connection on its account's source, names amadeus and switches it on", async () => {
    const tenantId = await insertTenant();
    const row = await insertConnectionWithSource(poolOf("migrator"), velexisRow(tenantId, testAccount.id));
    expect(row).toMatchObject({
      provider: "amadeus",
      credential_source: "velexis",
      sales_enabled: true,
      supply_source_id: testAccount.supply_source_id,
    });
  });

  it("[X-075 AC1] gives a tenant connection a new tenant source of its own OTA, supplier and environment", async () => {
    const tenantId = await insertTenant();
    for (const role of ["platform", "migrator"] as const) {
      const environment = role === "platform" ? "test" : "live";
      const row = await insertConnectionWithSource(poolOf(role), ownRow(tenantId, environment));
      expect(row).toMatchObject({ provider: "amadeus", credential_source: "tenant", sales_enabled: true });
      expect(row.supply_source_id).toMatch(SUPPLY_SOURCE_ID_PATTERN);
      expect(row.supply_source_id).not.toBe(testAccount.supply_source_id);
      expect(await sourceOf(row.supply_source_id ?? "")).toMatchObject({
        supplier_id: "amadeus",
        environment,
        credential_source: "tenant",
        tenant_id: tenantId,
      });
      expect(await idsOf(row.supply_source_id ?? "")).toEqual([
        { supply_id: expect.stringMatching(SUPPLY_ID_PATTERN) as unknown, current: true },
      ]);
    }
  });

  it("writes nothing when the connection is refused, and leaves the CHECKs to the database", async () => {
    const tenantId = await insertTenant();
    await insertConnectionWithSource(poolOf("migrator"), ownRow(tenantId));
    const before = await counts();
    // A second own test connection of the OTA: the unique key refuses it, and its source goes with it.
    await expect(insertConnectionWithSource(poolOf("migrator"), ownRow(tenantId))).rejects.toMatchObject({
      code: "23505",
      constraint: "supplier_connections_env_source_uq",
    });
    // A velexis row without an account: the CHECK refuses it.
    await expect(
      insertConnectionWithSource(poolOf("migrator"), {
        ...velexisRow(tenantId, testAccount.id),
        amadeus_account_id: null,
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "supplier_connections_source_ck" });
    expect(await counts()).toEqual(before);
  });

  it("writes a connection on a source the test names, and one without a source for `null`", async () => {
    const tenantId = await insertTenant();
    const own = await insertSupplySource(poolOf("migrator"), {
      supplierId: "amadeus",
      environment: "test",
      credentialSource: "tenant",
      tenantId,
    });
    const named = await insertConnectionWithSource(poolOf("migrator"), {
      ...ownRow(tenantId),
      supply_source_id: own.sourceId,
    });
    expect(named.supply_source_id).toBe(own.sourceId);
    const other = await insertTenant();
    const unsourced = await insertConnectionWithSource(poolOf("platform"), {
      ...ownRow(other),
      supply_source_id: null,
    });
    expect(unsourced.supply_source_id).toBeNull();
  });

  it("is refused by 0008 when a test names another OTA's source for a tenant connection", async () => {
    const [mine, theirs] = [await insertTenant(), await insertTenant()];
    const theirSource = await insertSupplySource(poolOf("migrator"), {
      supplierId: "amadeus",
      environment: "test",
      credentialSource: "tenant",
      tenantId: theirs,
    });
    await expect(
      insertConnectionWithSource(poolOf("migrator"), {
        ...ownRow(mine),
        supply_source_id: theirSource.sourceId,
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "supplier_connections_source_tenant_ck" });
  });
});

describe("switchConnectionSource", () => {
  it("[X-075 AC1] switches a connection's source between the two credential sources and never changes a source", async () => {
    const tenantId = await insertTenant();
    const velexis = await insertConnectionWithSource(
      poolOf("migrator"),
      velexisRow(tenantId, testAccount.id),
    );
    const accountSource = await sourceOf(testAccount.supply_source_id ?? "");
    const credentials = {
      base_url: "http://127.0.0.1:4900",
      client_id: "own-client",
      client_secret_ciphertext: PLACEHOLDER,
      encryption_key_id: "local:v1",
    };

    // velexis → tenant: a new own source of the OTA.
    const own = await switchConnectionSource(poolOf("migrator"), {
      connectionId: velexis.id,
      to: "tenant",
      credentials,
      set: { last_verified_at: new Date() },
    });
    expect(own).toMatchObject({
      credential_source: "tenant",
      amadeus_account_id: null,
      client_id: "own-client",
      version: velexis.version + 1,
    });
    const ownSource = own?.supply_source_id ?? "";
    expect(await sourceOf(ownSource)).toMatchObject({
      credential_source: "tenant",
      tenant_id: tenantId,
      supplier_id: "amadeus",
      environment: "test",
    });

    // tenant → tenant (new credentials): the row keeps its own source.
    const rotated = await switchConnectionSource(poolOf("migrator"), {
      connectionId: velexis.id,
      to: "tenant",
      credentials: { ...credentials, client_id: "own-client-2" },
    });
    expect(rotated).toMatchObject({ client_id: "own-client-2", supply_source_id: ownSource });

    // tenant → velexis: the account's source; the own source and its id stay.
    const back = await switchConnectionSource(poolOf("migrator"), {
      connectionId: velexis.id,
      to: "velexis",
      amadeusAccountId: testAccount.id,
    });
    expect(back).toMatchObject({
      credential_source: "velexis",
      amadeus_account_id: testAccount.id,
      base_url: null,
      client_id: null,
      client_secret_ciphertext: null,
      encryption_key_id: null,
      supply_source_id: testAccount.supply_source_id,
      version: velexis.version + 3,
    });
    expect(await sourceOf(ownSource)).toMatchObject({ tenant_id: tenantId, version: 1 });
    expect(await idsOf(ownSource)).toHaveLength(1);

    // velexis → tenant again: a row that was velexis gets a new own source, as the verifier's apply does.
    const again = await switchConnectionSource(poolOf("platform"), {
      connectionId: velexis.id,
      to: "tenant",
      credentials,
    });
    expect(again?.supply_source_id).toMatch(SUPPLY_SOURCE_ID_PATTERN);
    expect(again?.supply_source_id).not.toBe(ownSource);
    expect(again?.supply_source_id).not.toBe(testAccount.supply_source_id);

    // The account's source is as it was.
    expect(await sourceOf(testAccount.supply_source_id ?? "")).toEqual(accountSource);
  });

  it("changes nothing when the row is at another version or credential source than the switch expects", async () => {
    const tenantId = await insertTenant();
    const velexis = await insertConnectionWithSource(
      poolOf("migrator"),
      velexisRow(tenantId, testAccount.id),
    );
    const before = await counts();
    const credentials = {
      base_url: "http://127.0.0.1:4900",
      client_id: "own-client",
      client_secret_ciphertext: PLACEHOLDER,
      encryption_key_id: "local:v1",
    };
    await expect(
      switchConnectionSource(poolOf("migrator"), {
        connectionId: velexis.id,
        to: "tenant",
        credentials,
        ifVersion: velexis.version + 5,
      }),
    ).resolves.toBeUndefined();
    await expect(
      switchConnectionSource(poolOf("migrator"), {
        connectionId: velexis.id,
        to: "tenant",
        credentials,
        ifCredentialSource: "tenant",
      }),
    ).resolves.toBeUndefined();
    await expect(
      switchConnectionSource(poolOf("migrator"), {
        connectionId: velexis.id,
        to: "velexis",
        amadeusAccountId: testAccount.id,
        ifVersion: velexis.version + 5,
      }),
    ).resolves.toBeUndefined();
    expect(await counts()).toEqual(before);
    expect(await connectionSourceOf(velexis.id)).toEqual({
      supply_source_id: testAccount.supply_source_id,
      version: velexis.version,
    });
  });
});

describe("what migration 0008 keeps", () => {
  it("[X-075 AC1] refuses to delete a source that has a supply id, so a restore deletes an account and keeps its source", async () => {
    const live = await poolOf("platform").query<{ id: string; supply_source_id: string }>(
      "SELECT id, supply_source_id FROM platform.amadeus_accounts WHERE environment = 'live'",
    );
    const account = live.rows[0];
    expect(account?.supply_source_id).toMatch(SUPPLY_SOURCE_ID_PATTERN);
    const client = await poolOf("platform").connect();
    try {
      await client.query("BEGIN");
      // The account goes (no connection points at it here); its source and supply id stay.
      await client.query("DELETE FROM platform.amadeus_accounts WHERE id = $1", [account?.id]);
      await client.query("SAVEPOINT source");
      await expect(
        client.query("DELETE FROM platform.supply_sources WHERE id = $1", [account?.supply_source_id]),
      ).rejects.toMatchObject({ code: "23503", constraint: "supply_source_ids_supply_source_fk" });
      await client.query("ROLLBACK TO SAVEPOINT source");
      await expect(
        client.query("DELETE FROM platform.supply_source_ids WHERE supply_source_id = $1", [
          account?.supply_source_id,
        ]),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("keeps a source's supplier, environment, credential source and OTA, which no switch changes", async () => {
    await expect(
      poolOf("migrator").query(
        "UPDATE platform.supply_sources SET credential_source = 'tenant' WHERE id = $1",
        [testAccount.supply_source_id],
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "supply_sources_owner_fixed_ck" });
  });

  it("refuses an account on a source that is not a velexis source of amadeus", async () => {
    const tenantId = await insertTenant();
    const own = await insertSupplySource(poolOf("migrator"), {
      supplierId: "amadeus",
      environment: "test",
      credentialSource: "tenant",
      tenantId,
    });
    await expect(
      poolOf("migrator").query("UPDATE platform.amadeus_accounts SET supply_source_id = $2 WHERE id = $1", [
        testAccount.id,
        own.sourceId,
      ]),
    ).rejects.toMatchObject({ code: "23514", constraint: "amadeus_accounts_source_kind_ck" });
  });
});
