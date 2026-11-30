// The OTA backend's platform-row builders (test/builders/platform-rows.ts, X-075; the lead's rulings S14 and S18)
// against PostgreSQL 16: the file clones the @velexis/testing template and writes, as velexis_migrator, a Velexis
// Amadeus account, a `velexis` and a `tenant` connection and a connection's switch through each kind of writer the
// integration files pass (the migrator's Kysely, a transaction of it, its `pg` pool), and reads back what the platform
// tables hold: every account and connection on its supply source (an `ssr_` id) with a current `sup_` supply id, a
// `velexis` connection on its account's source, a `tenant` one on its own, and no source ever changed by a switch
// (migration 0008). The other integration files only write through the builders; this file checks what they write.
// Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner may change
// it: this file and its place in test/integration/supply/. 2026-11-30: accepted with the owner's go for wave 76 ("start
// the next development wave").
import { randomBytes } from "node:crypto";
import { createPlatformDb, createPool, type Kysely, type PlatformDatabase } from "@velexis/db";
import { createTestDatabase, type TestDatabase } from "@velexis/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  insertAmadeusAccountRow,
  insertSupplierConnectionRow,
  switchSupplierConnection,
} from "../../builders/platform-rows";
import { newId } from "../../../src/common/ids";
import type { OtaPool } from "../../../src/tenancy/tenancy.module";

const SOURCE_ID = /^ssr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SUPPLY_ID = /^sup_[0-9A-HJKMNP-TV-Z]{16}$/;
const AMADEUS_TEST_HOST = "https://test.travel.api.amadeus.com";

let db: TestDatabase;
let migratorPool: OtaPool;
let migrator: Kysely<PlatformDatabase>;
let accountId: string;
let accountSourceId: string;

/** A supply source with its supply ids, as the platform tables hold them. */
interface StoredSource {
  readonly supplier_id: string;
  readonly environment: string;
  readonly credential_source: string;
  readonly tenant_id: string | null;
  readonly ids: ReadonlyArray<{ supply_id: string; retired_at: Date | null }>;
}

async function storedSource(sourceId: string | null): Promise<StoredSource | undefined> {
  if (sourceId === null) {
    return undefined;
  }
  const source = await migrator
    .selectFrom("platform.supply_sources")
    .select(["supplier_id", "environment", "credential_source", "tenant_id"])
    .where("id", "=", sourceId)
    .executeTakeFirst();
  if (source === undefined) {
    return undefined;
  }
  const ids = await migrator
    .selectFrom("platform.supply_source_ids")
    .select(["supply_id", "retired_at"])
    .where("supply_source_id", "=", sourceId)
    .execute();
  return { ...source, ids };
}

async function sourceCount(): Promise<number> {
  const row = await migrator
    .selectFrom("platform.supply_sources")
    .select((eb) => eb.fn.countAll<string>().as("count"))
    .executeTakeFirstOrThrow();
  return Number(row.count);
}

async function insertTenant(): Promise<string> {
  const id = newId("ten");
  const key = `rows${randomBytes(5).toString("hex")}`;
  await migrator
    .insertInto("platform.tenants")
    .values({ id, key, name: `${key} Travel`, status: "active", plan_code: "early_access" })
    .execute();
  return id;
}

function ownCredentials(): {
  base_url: string;
  client_id: string;
  client_secret_ciphertext: Buffer;
  encryption_key_id: string;
} {
  return {
    base_url: AMADEUS_TEST_HOST,
    client_id: `own-${randomBytes(4).toString("hex")}`,
    // Bytes that are no envelope: nothing here decrypts them.
    client_secret_ciphertext: randomBytes(32),
    encryption_key_id: "kek_test_placeholder",
  };
}

beforeAll(async () => {
  db = await createTestDatabase();
  migratorPool = createPool(db.urlFor("migrator"), {
    applicationName: "ota-test-migrator",
    logger: { error: () => undefined },
    max: 2,
  });
  migrator = createPlatformDb<PlatformDatabase>(migratorPool);
  // The Velexis test account, through the migrator's Kysely.
  const account = await insertAmadeusAccountRow(migrator, {
    id: newId("ama"),
    name: "Velexis test",
    environment: "test",
    base_url: AMADEUS_TEST_HOST,
    client_id: `velexis-test-${randomBytes(4).toString("hex")}`,
    client_secret_ciphertext: randomBytes(32),
    encryption_key_id: "kek_test_placeholder",
    status: "active",
  });
  accountId = account.id;
  accountSourceId = account.supply_source_id ?? "";
}, 120_000);

afterAll(async () => {
  await migratorPool?.end();
  await db?.drop();
});

describe("insertAmadeusAccountRow", () => {
  it("[X-075 AC1] writes the Velexis account on a new velexis source of amadeus in its environment, with its first supply id", async () => {
    expect(accountSourceId).toMatch(SOURCE_ID);
    const source = await storedSource(accountSourceId);
    expect(source).toMatchObject({
      supplier_id: "amadeus",
      environment: "test",
      credential_source: "velexis",
      tenant_id: null,
    });
    expect(source?.ids).toHaveLength(1);
    expect(source?.ids[0]?.supply_id).toMatch(SUPPLY_ID);
    expect(source?.ids[0]?.retired_at).toBeNull();
  });
});

describe("insertSupplierConnectionRow", () => {
  it("[X-075 AC1] writes a velexis connection on its account's source, named amadeus and switched on, on the migrator's pool", async () => {
    const tenantId = await insertTenant();
    const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
    const before = await sourceCount();
    const connection = await insertSupplierConnectionRow(migratorPool, {
      id: newId("sc"),
      tenant_id: tenantId,
      environment: "test",
      credential_source: "velexis",
      amadeus_account_id: accountId,
      office_ids: [office],
      default_office_id: office,
      // A column the row leaves `undefined` is left out, as Kysely's `values()` leaves it.
      queuing_office_id: undefined,
      status: "active",
    });
    expect(connection).toMatchObject({
      provider: "amadeus",
      sales_enabled: true,
      credential_source: "velexis",
      amadeus_account_id: accountId,
      supply_source_id: accountSourceId,
      queuing_office_id: null,
    });
    expect(await sourceCount()).toBe(before);
  });

  it("[X-075 AC1] writes a tenant connection on a new tenant source of its own OTA, in a transaction of the migrator", async () => {
    const tenantId = await insertTenant();
    const office = `OWN1A${randomBytes(2).toString("hex").toUpperCase()}`;
    const before = await sourceCount();
    const connection = await migrator.transaction().execute((trx) =>
      insertSupplierConnectionRow(trx, {
        id: newId("sc"),
        tenant_id: tenantId,
        environment: "live",
        credential_source: "tenant",
        ...ownCredentials(),
        office_ids: [office],
        default_office_id: office,
        status: "active",
      }),
    );
    expect(connection).toMatchObject({
      provider: "amadeus",
      sales_enabled: true,
      credential_source: "tenant",
    });
    expect(connection.supply_source_id).toMatch(SOURCE_ID);
    expect(connection.supply_source_id).not.toBe(accountSourceId);
    const source = await storedSource(connection.supply_source_id);
    expect(source).toMatchObject({
      supplier_id: "amadeus",
      environment: "live",
      credential_source: "tenant",
      tenant_id: tenantId,
    });
    expect(source?.ids.map((row) => row.retired_at)).toEqual([null]);
    expect(source?.ids[0]?.supply_id).toMatch(SUPPLY_ID);
    expect(await sourceCount()).toBe(before + 1);
  });
});

describe("switchSupplierConnection", () => {
  it("[X-075 AC1] moves a connection between its account's source and one of its own, and never changes a source", async () => {
    const tenantId = await insertTenant();
    const office = `NCE1A${randomBytes(2).toString("hex").toUpperCase()}`;
    const connection = await insertSupplierConnectionRow(migrator, {
      id: newId("sc"),
      tenant_id: tenantId,
      environment: "test",
      credential_source: "velexis",
      amadeus_account_id: accountId,
      office_ids: [office],
      default_office_id: office,
      status: "active",
    });
    const accountSource = await storedSource(accountSourceId);
    const before = await sourceCount();

    // Another version than the row's: nothing changes.
    await expect(
      switchSupplierConnection(migrator, {
        connectionId: connection.id,
        to: "tenant",
        credentials: ownCredentials(),
        ifVersion: connection.version + 1,
      }),
    ).resolves.toBeUndefined();
    expect(await sourceCount()).toBe(before);

    const own = await switchSupplierConnection(migrator, {
      connectionId: connection.id,
      to: "tenant",
      credentials: ownCredentials(),
      set: { last_verified_at: new Date() },
      ifVersion: connection.version,
      ifCredentialSource: "velexis",
    });
    expect(own).toMatchObject({
      credential_source: "tenant",
      amadeus_account_id: null,
      version: connection.version + 1,
    });
    expect(own?.supply_source_id).toMatch(SOURCE_ID);
    expect(own?.supply_source_id).not.toBe(accountSourceId);
    expect(await storedSource(own?.supply_source_id ?? null)).toMatchObject({
      credential_source: "tenant",
      tenant_id: tenantId,
      environment: "test",
    });
    expect(await sourceCount()).toBe(before + 1);

    const back = await migrator.transaction().execute((trx) =>
      switchSupplierConnection(trx, {
        connectionId: connection.id,
        to: "velexis",
        amadeusAccountId: accountId,
      }),
    );
    expect(back).toMatchObject({
      credential_source: "velexis",
      amadeus_account_id: accountId,
      base_url: null,
      client_id: null,
      supply_source_id: accountSourceId,
      version: connection.version + 2,
    });
    // Both sources are as they were written: a switch changes the connection's source, never a source.
    expect(await storedSource(accountSourceId)).toEqual(accountSource);
    expect(await storedSource(own?.supply_source_id ?? null)).toMatchObject({ credential_source: "tenant" });
    expect(await sourceCount()).toBe(before + 1);
  });
});
