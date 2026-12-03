import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  insertConnectionWithSource,
  insertSupplySource,
  insertVelexisAmadeusAccount,
  insertVelexisSupplierAccount,
  newSupplyId,
  newSupplySourceId,
  SUPPLY_ID_PATTERN,
  SUPPLY_SOURCE_ID_PATTERN,
  switchConnectionSource,
  type AmadeusAccountInsert,
  type SupplierAccountInsert,
  type SupplierConnectionInsert,
  type SupplyQueryable,
} from "./supply-rows.js";

// Unit tests of X-075 step 1: the ids the module makes, checked against the contract's pattern and migration 0005's
// CHECKs, and the statements it sends (a recording client, no database). supply-rows.int.test.ts runs them on
// PostgreSQL with migration 0008's triggers.

/** The CHECK of `platform.supply_sources.id` (migration 0005): `id LIKE 'ssr\_%'`. */
const SOURCE_ID_CHECK = /^ssr_/;
/** The CHECK `supply_source_ids_supply_id_ck` of migration 0005, as written there. */
const SUPPLY_ID_CHECK = /^sup_[0-9A-HJKMNP-TV-Z]{16}$/;
/** The contract's `SupplySourceId` (platform OpenAPI document), as written there. */
const CONTRACT_SOURCE_ID = /^ssr_[0-9A-HJKMNP-TV-Z]{26}$/;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The millisecond time of a ULID's first 10 characters. */
function ulidTime(ulid: string): number {
  let time = 0;
  for (const character of ulid.slice(0, 10)) {
    time = time * 32 + CROCKFORD.indexOf(character);
  }
  return time;
}

interface Sent {
  readonly text: string;
  readonly values: readonly unknown[];
}

/** A client that records each statement and answers `answers` in turn (one row `{}` by default). */
function recordingClient(answers: readonly (readonly unknown[])[] = []): SupplyQueryable & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    query(text: string, values: unknown[] = []): Promise<{ rows: unknown[] }> {
      const answer = answers[sent.length] ?? [{}];
      sent.push({ text, values });
      return Promise.resolve({ rows: [...answer] });
    },
  };
}

/** The value of the placeholder `$<n>` that follows `prefix` in `sent.text`. */
function valueAfter(sent: Sent, prefix: string): unknown {
  const at = sent.text.indexOf(prefix);
  expect(at, `${prefix} in ${sent.text}`).toBeGreaterThanOrEqual(0);
  const match = /\$(\d+)/.exec(sent.text.slice(at + prefix.length));
  expect(match).not.toBeNull();
  return sent.values[Number(match?.[1]) - 1];
}

/** The items of a parenthesised list that starts at `open` (the index of its "("), split at its top-level commas. */
function listAt(text: string, open: number): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open; index < text.length; index += 1) {
    const character = text[index];
    if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
      if (depth === 0) {
        items.push(text.slice(start, index).trim());
        return items;
      }
    } else if (character === "," && depth === 1) {
      items.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  throw new Error(`no closing parenthesis after ${String(open)} in ${text}`);
}

/** The values of the column list `(a, b, …) VALUES ($1, $2, …)` of the INSERT into `table`. */
function insertedColumns(sent: Sent, table: string): Record<string, unknown> {
  const match = new RegExp(`INSERT INTO platform\\."?${table}"? \\(`).exec(sent.text);
  expect(match, `INSERT INTO ${table} in ${sent.text}`).not.toBeNull();
  const columnsAt = (match?.index ?? 0) + (match?.[0].length ?? 0) - 1;
  const columns = listAt(sent.text, columnsAt).map((column) => column.replaceAll('"', ""));
  const valuesAt = sent.text.indexOf(" VALUES (", columnsAt);
  expect(valuesAt).toBeGreaterThan(columnsAt);
  const placeholders = listAt(sent.text, valuesAt + " VALUES ".length);
  expect(placeholders).toHaveLength(columns.length);
  return Object.fromEntries(
    columns.map((column, index) => {
      const placeholder = placeholders[index] ?? "";
      const parameter = /^\$(\d+)$/.exec(placeholder);
      return [column, parameter === null ? placeholder : sent.values[Number(parameter[1]) - 1]];
    }),
  );
}

describe("newSupplySourceId", () => {
  it("[X-075 AC1] is `ssr_` and a ULID: the contract's SupplySourceId and the CHECK of 0005", () => {
    for (let draw = 0; draw < 200; draw += 1) {
      const id = newSupplySourceId();
      expect(id).toMatch(CONTRACT_SOURCE_ID);
      expect(id).toMatch(SOURCE_ID_CHECK);
      expect(id).toMatch(SUPPLY_SOURCE_ID_PATTERN);
    }
    expect(SUPPLY_SOURCE_ID_PATTERN.source).toBe(CONTRACT_SOURCE_ID.source);
  });

  it("[X-075 AC1] carries the time in its first 10 characters and 80 fresh random bits in the other 16", () => {
    const time = Date.UTC(2026, 10, 29, 12, 0, 0, 123);
    const first = newSupplySourceId(time);
    const second = newSupplySourceId(time);
    expect(ulidTime(first.slice(4))).toBe(time);
    expect(ulidTime(second.slice(4))).toBe(time);
    expect(first.slice(4, 14)).toBe(second.slice(4, 14));
    expect(first.slice(14)).not.toBe(second.slice(14));
    expect(new Set(Array.from({ length: 500 }, () => newSupplySourceId())).size).toBe(500);
    expect(ulidTime(newSupplySourceId(0).slice(4))).toBe(0);
    expect(ulidTime(newSupplySourceId(2 ** 48 - 1).slice(4))).toBe(2 ** 48 - 1);
  });

  it("refuses a time that is no whole number of milliseconds from 0 to 2^48 - 1", () => {
    for (const time of [-1, 1.5, 2 ** 48, Number.NaN]) {
      expect(() => newSupplySourceId(time)).toThrow(RangeError);
    }
  });
});

describe("newSupplyId", () => {
  it("[X-075 AC1] is `sup_` and 16 Crockford base-32 characters: the CHECK supply_source_ids_supply_id_ck of 0005", () => {
    const ids = Array.from({ length: 500 }, () => newSupplyId());
    for (const id of ids) {
      expect(id).toMatch(SUPPLY_ID_CHECK);
      expect(id).toMatch(SUPPLY_ID_PATTERN);
    }
    expect(SUPPLY_ID_PATTERN.source).toBe(SUPPLY_ID_CHECK.source);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("the id patterns, read from the contract and from migration 0005", () => {
  // The copies above as their sources state them today: a changed pattern in the platform document or in 0005 fails
  // here instead of drifting from the ids this module makes.
  const repoRoot = resolve(__dirname, "..", "..", "..");
  const migration0005 = readFileSync(
    join(repoRoot, "platform/backend/migrations/platform/0005_add_supplier_registry.sql"),
    "utf8",
  );

  /** A LIKE pattern (a backslash escapes the next character) as a regular expression. */
  function likeToRegExp(like: string): RegExp {
    let source = "";
    for (let index = 0; index < like.length; index += 1) {
      const character = like.charAt(index);
      if (character === "\\") {
        index += 1;
        source += like.charAt(index).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      } else if (character === "%") {
        source += "[\\s\\S]*";
      } else if (character === "_") {
        source += "[\\s\\S]";
      } else {
        source += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
    }
    return new RegExp(`^${source}$`);
  }

  it("[X-075 AC1] makes ids that match SupplySourceId and SupplyId of the platform document", () => {
    const document = parse(
      readFileSync(join(repoRoot, "platform/backend/openapi/velexis-platform-api.openapi.yaml"), "utf8"),
    ) as { components: { schemas: Record<string, { pattern?: string }> } };
    const sourcePattern = document.components.schemas["SupplySourceId"]?.pattern;
    const supplyPattern = document.components.schemas["SupplyId"]?.pattern;
    expect(sourcePattern).toBe(SUPPLY_SOURCE_ID_PATTERN.source);
    expect(supplyPattern).toBe(SUPPLY_ID_PATTERN.source);
    for (let draw = 0; draw < 50; draw += 1) {
      expect(newSupplySourceId()).toMatch(new RegExp(sourcePattern ?? "^$"));
      expect(newSupplyId()).toMatch(new RegExp(supplyPattern ?? "^$"));
    }
  }, 60_000);

  it("[X-075 AC1] makes ids that pass the CHECKs of supply_sources.id and supply_source_ids.supply_id in 0005", () => {
    const sourceCheck = /\bid\s+text PRIMARY KEY CHECK \(id LIKE '([^']+)'\)/.exec(migration0005)?.[1];
    const supplyCheck = /CONSTRAINT supply_source_ids_supply_id_ck\s+CHECK \(supply_id ~ '([^']+)'\)/.exec(
      migration0005,
    )?.[1];
    expect(sourceCheck).toBe("ssr\\_%");
    expect(supplyCheck).toBe(SUPPLY_ID_PATTERN.source);
    const sourceLike = likeToRegExp(sourceCheck ?? "");
    expect("ssrX01JC9T2W6Y0A4C8E2G6J0M4P8R").not.toMatch(sourceLike);
    for (let draw = 0; draw < 50; draw += 1) {
      expect(newSupplySourceId()).toMatch(sourceLike);
      expect(newSupplyId()).toMatch(new RegExp(supplyCheck ?? "^$"));
    }
  });
});

describe("insertSupplySource", () => {
  it("writes the source and its first supply id in one statement and answers both", async () => {
    const client = recordingClient();
    const written = await insertSupplySource(client, {
      supplierId: "pkfare",
      environment: "test",
      credentialSource: "tenant",
      tenantId: "ten_01JATESTRW0000000000000001",
    });
    expect(client.sent).toHaveLength(1);
    const [sent] = client.sent as [Sent];
    expect(insertedColumns(sent, "supply_sources")).toEqual({
      id: written.sourceId,
      supplier_id: "pkfare",
      environment: "test",
      credential_source: "tenant",
      tenant_id: "ten_01JATESTRW0000000000000001",
    });
    expect(
      valueAfter(sent, "INSERT INTO platform.supply_source_ids (supply_id, supply_source_id) SELECT "),
    ).toBe(written.supplyId);
    expect(written.sourceId).toMatch(SUPPLY_SOURCE_ID_PATTERN);
    expect(written.supplyId).toMatch(SUPPLY_ID_PATTERN);
  });

  it("writes a velexis source without an OTA", async () => {
    const client = recordingClient();
    await insertSupplySource(client, {
      supplierId: "amadeus",
      environment: "live",
      credentialSource: "velexis",
    });
    expect(insertedColumns(client.sent[0] as Sent, "supply_sources")).toMatchObject({
      credential_source: "velexis",
      tenant_id: null,
    });
  });
});

describe("insertVelexisAmadeusAccount", () => {
  const account: AmadeusAccountInsert = {
    id: "ama_01JATESTRW0000000000000001",
    name: "Velexis test",
    environment: "test",
    base_url: "http://127.0.0.1:4900",
    client_id: "velexis-client",
    client_secret_ciphertext: Buffer.from("placeholder"),
    encryption_key_id: "local:v1",
    status: "active",
  };

  it("[X-075 AC1] writes the account on a new velexis source of amadeus in its environment, with its first supply id, in one statement", async () => {
    const client = recordingClient([[{ id: account.id }]]);
    await insertVelexisAmadeusAccount(client, account);
    expect(client.sent).toHaveLength(1);
    const [sent] = client.sent as [Sent];
    expect(sent.text.startsWith("WITH source AS (INSERT INTO platform.supply_sources")).toBe(true);
    const source = insertedColumns(sent, "supply_sources");
    expect(source).toMatchObject({
      supplier_id: "amadeus",
      environment: "test",
      credential_source: "velexis",
      tenant_id: null,
    });
    expect(source["id"]).toMatch(SUPPLY_SOURCE_ID_PATTERN);
    expect(
      valueAfter(sent, "INSERT INTO platform.supply_source_ids (supply_id, supply_source_id) SELECT "),
    ).toMatch(SUPPLY_ID_PATTERN);
    expect(insertedColumns(sent, "amadeus_accounts")).toEqual({
      ...account,
      supply_source_id: source["id"],
    });
    expect(sent.text.endsWith("RETURNING *")).toBe(true);
  });

  it("follows the environment of a live account", async () => {
    const client = recordingClient();
    await insertVelexisAmadeusAccount(client, { ...account, environment: "live" });
    expect(insertedColumns(client.sent[0] as Sent, "supply_sources")["environment"]).toBe("live");
  });

  it("refuses a row that names a source, and a row without an environment, before it writes anything", async () => {
    const client = recordingClient();
    await expect(
      insertVelexisAmadeusAccount(client, { ...account, supply_source_id: "ssr_01JATESTRW0000000000000001" }),
    ).rejects.toThrow(TypeError);
    await expect(
      insertVelexisAmadeusAccount(client, { ...account, environment: undefined as unknown as string }),
    ).rejects.toThrow(TypeError);
    expect(client.sent).toEqual([]);
  });
});

describe("insertVelexisSupplierAccount [OBE-159 step 8]", () => {
  const account: SupplierAccountInsert = {
    id: "sac_01JATESTRW0000000000000001",
    supplier_id: "pkfare",
    environment: "test",
    host: "http://127.0.0.1:4950",
    partner_id: "partner-made-up",
    partner_key_ciphertext: Buffer.from("placeholder"),
    encryption_key_id: "local:v1",
    status: "active",
    wallet_currency: "USD",
  };

  it("[OBE-159 AC3] writes the account on a new velexis source of its supplier in its environment, with its first supply id, in one statement", async () => {
    const stored = { ...account, supply_source_id: "ssr_stored" };
    const client = recordingClient([[stored]]);
    const written = await insertVelexisSupplierAccount(client, account);
    expect(client.sent).toHaveLength(1);
    const [sent] = client.sent as [Sent];
    expect(sent.text.startsWith("WITH source AS (INSERT INTO platform.supply_sources")).toBe(true);
    const source = insertedColumns(sent, "supply_sources");
    expect(source).toMatchObject({
      supplier_id: "pkfare",
      environment: "test",
      credential_source: "velexis",
      tenant_id: null,
    });
    expect(source["id"]).toMatch(SUPPLY_SOURCE_ID_PATTERN);
    const supplyId = valueAfter(
      sent,
      "INSERT INTO platform.supply_source_ids (supply_id, supply_source_id) SELECT ",
    );
    expect(supplyId).toMatch(SUPPLY_ID_PATTERN);
    expect(insertedColumns(sent, "supplier_accounts")).toEqual({
      ...account,
      supply_source_id: source["id"],
    });
    expect(sent.text.endsWith("RETURNING *")).toBe(true);
    expect(written).toEqual({ account: stored, sourceId: source["id"], supplyId });
  });

  it("follows the supplier and the environment of the row", async () => {
    const client = recordingClient();
    await insertVelexisSupplierAccount(client, {
      ...account,
      supplier_id: "other-supplier",
      environment: "live",
    });
    expect(insertedColumns(client.sent[0] as Sent, "supply_sources")).toMatchObject({
      supplier_id: "other-supplier",
      environment: "live",
    });
  });

  it("refuses a row that names a source, and a row without a supplier or an environment, before it writes anything", async () => {
    const client = recordingClient();
    await expect(
      insertVelexisSupplierAccount(client, {
        ...account,
        supply_source_id: "ssr_01JATESTRW0000000000000001",
      } as SupplierAccountInsert),
    ).rejects.toThrow(TypeError);
    await expect(
      insertVelexisSupplierAccount(client, { ...account, supplier_id: undefined as unknown as string }),
    ).rejects.toThrow(TypeError);
    await expect(
      insertVelexisSupplierAccount(client, { ...account, environment: undefined as unknown as string }),
    ).rejects.toThrow(TypeError);
    expect(client.sent).toEqual([]);
  });
});

describe("insertConnectionWithSource", () => {
  const tenantId = "ten_01JATESTRW0000000000000001";
  const accountId = "ama_01JATESTRW0000000000000001";
  const velexis: SupplierConnectionInsert = {
    id: "sc_01JATESTRW0000000000000001",
    tenant_id: tenantId,
    environment: "test",
    credential_source: "velexis",
    amadeus_account_id: accountId,
    office_ids: ["NCE1A0955"],
    default_office_id: "NCE1A0955",
    status: "active",
  };
  const own: SupplierConnectionInsert = {
    id: "sc_01JATESTRW0000000000000002",
    tenant_id: tenantId,
    environment: "live",
    credential_source: "tenant",
    base_url: "https://travel.api.amadeus.com",
    client_id: "ota-client",
    client_secret_ciphertext: Buffer.from("placeholder"),
    encryption_key_id: "local:v1",
    office_ids: ["NCE1B0001"],
    monitored_queues: [{ officeId: "NCE1B0001", queueId: 1, category: 0 }],
  };

  it("[X-075 AC1] points a velexis row at its account's source, names amadeus and switches it on, in one statement", async () => {
    const client = recordingClient();
    await insertConnectionWithSource(client, velexis);
    expect(client.sent).toHaveLength(1);
    const [sent] = client.sent as [Sent];
    const columns = insertedColumns(sent, "supplier_connections");
    expect(columns).toMatchObject({ ...velexis, provider: "amadeus", sales_enabled: true });
    expect(String(columns["supply_source_id"])).toMatch(
      /^\(SELECT a\.supply_source_id FROM platform\.amadeus_accounts AS a WHERE a\.id = \$\d+\)$/,
    );
    expect(valueAfter(sent, "WHERE a.id = ")).toBe(accountId);
    expect(sent.text).not.toContain("supply_sources");
  });

  it("[X-075 AC1] gives a tenant row a new tenant source of its OTA, supplier and environment, in the same statement", async () => {
    const client = recordingClient();
    await insertConnectionWithSource(client, { ...own, provider: "pkfare" });
    expect(client.sent).toHaveLength(1);
    const [sent] = client.sent as [Sent];
    const source = insertedColumns(sent, "supply_sources");
    expect(source).toMatchObject({
      supplier_id: "pkfare",
      environment: "live",
      credential_source: "tenant",
      tenant_id: tenantId,
    });
    expect(source["id"]).toMatch(SUPPLY_SOURCE_ID_PATTERN);
    expect(
      valueAfter(sent, "INSERT INTO platform.supply_source_ids (supply_id, supply_source_id) SELECT "),
    ).toMatch(SUPPLY_ID_PATTERN);
    const connection = insertedColumns(sent, "supplier_connections");
    expect(connection).toMatchObject({
      provider: "pkfare",
      sales_enabled: true,
      supply_source_id: source["id"],
    });
    // jsonb columns go as JSON text; text[] columns keep their arrays.
    expect(connection["monitored_queues"]).toBe(JSON.stringify(own.monitored_queues));
    expect(connection["office_ids"]).toEqual(["NCE1B0001"]);
  });

  it("names amadeus for a tenant row that names no supplier, and keeps a row's own sales switch", async () => {
    const client = recordingClient();
    await insertConnectionWithSource(client, { ...own, sales_enabled: false });
    const [sent] = client.sent as [Sent];
    expect(insertedColumns(sent, "supply_sources")["supplier_id"]).toBe("amadeus");
    expect(insertedColumns(sent, "supplier_connections")).toMatchObject({
      provider: "amadeus",
      sales_enabled: false,
    });
  });

  it("writes a row that names its source exactly as given, and a `null` source without the column", async () => {
    const client = recordingClient();
    const sourceId = "ssr_01JATESTRW0000000000000001";
    await insertConnectionWithSource(client, { ...own, supply_source_id: sourceId });
    await insertConnectionWithSource(client, { ...velexis, supply_source_id: null });
    const [named, unsourced] = client.sent as [Sent, Sent];
    expect(named.text).not.toContain("supply_sources");
    expect(insertedColumns(named, "supplier_connections")).toEqual({
      ...own,
      monitored_queues: JSON.stringify(own.monitored_queues),
      supply_source_id: sourceId,
    });
    expect(insertedColumns(unsourced, "supplier_connections")).toEqual(velexis);
  });

  it("leaves a velexis row without an Amadeus account to the database's CHECK", async () => {
    const client = recordingClient();
    await insertConnectionWithSource(client, { ...velexis, amadeus_account_id: null });
    const [sent] = client.sent as [Sent];
    expect(sent.text).not.toContain("supply_sources");
    expect(sent.text).not.toContain("amadeus_accounts AS a");
  });

  it("refuses a column name that is no plain lower-case identifier", async () => {
    const client = recordingClient();
    await expect(
      insertConnectionWithSource(client, {
        ...velexis,
        ['status" = 1; --']: "x",
      } as SupplierConnectionInsert),
    ).rejects.toThrow(/not a plain lower-case SQL identifier/);
    expect(client.sent).toEqual([]);
  });
});

describe("switchConnectionSource", () => {
  const connectionId = "sc_01JATESTRW0000000000000001";

  it("[X-075 AC1] switches to the Velexis account and its source in one UPDATE, the next version", async () => {
    const client = recordingClient([[{ id: connectionId }]]);
    const row = await switchConnectionSource(client, {
      connectionId,
      to: "velexis",
      amadeusAccountId: "ama_01JATESTRW0000000000000001",
      set: { office_ids: ["NCE1A0955"], status: "active", last_verified_at: null },
      ifVersion: 4,
    });
    expect(row).toEqual({ id: connectionId });
    expect(client.sent).toHaveLength(1);
    const [sent] = client.sent as [Sent];
    expect(sent.text.startsWith("UPDATE platform.supplier_connections AS c SET ")).toBe(true);
    expect(sent.text).not.toContain("INSERT");
    expect(valueAfter(sent, '"credential_source" = ')).toBe("velexis");
    expect(valueAfter(sent, "amadeus_account_id = ")).toBe("ama_01JATESTRW0000000000000001");
    expect(sent.text).toContain(
      "supply_source_id = (SELECT a.supply_source_id FROM platform.amadeus_accounts AS a WHERE a.id = $",
    );
    for (const column of ["base_url", "client_id", "client_secret_ciphertext", "encryption_key_id"]) {
      expect(valueAfter(sent, `"${column}" = `)).toBeNull();
    }
    expect(valueAfter(sent, '"office_ids" = ')).toEqual(["NCE1A0955"]);
    expect(sent.text).toContain("version = c.version + 1, updated_at = now()");
    expect(valueAfter(sent, "c.id = ")).toBe(connectionId);
    expect(valueAfter(sent, "c.version = ")).toBe(4);
  });

  it("[X-075 AC1] switches to own credentials on the row's own source: kept when it is a tenant row with one, else new", async () => {
    const client = recordingClient([[]]);
    const row = await switchConnectionSource(client, {
      connectionId,
      to: "tenant",
      credentials: {
        base_url: "http://127.0.0.1:4900",
        client_id: "own-client",
        client_secret_ciphertext: Buffer.from("placeholder"),
        encryption_key_id: "local:v1",
      },
      ifCredentialSource: "velexis",
    });
    // No row matched: nothing to answer.
    expect(row).toBeUndefined();
    const [sent] = client.sent as [Sent];
    expect(sent.text).toContain(
      "(c.credential_source = 'tenant' AND c.supply_source_id IS NOT NULL) AS keeps_source",
    );
    expect(sent.text).toContain("SELECT $");
    expect(sent.text).toContain(
      ", provider, environment, 'tenant', tenant_id FROM target WHERE NOT keeps_source",
    );
    expect(
      valueAfter(
        sent,
        "source AS (INSERT INTO platform.supply_sources (id, supplier_id, environment, credential_source, tenant_id) SELECT ",
      ),
    ).toMatch(SUPPLY_SOURCE_ID_PATTERN);
    expect(
      valueAfter(sent, "INSERT INTO platform.supply_source_ids (supply_id, supply_source_id) SELECT "),
    ).toMatch(SUPPLY_ID_PATTERN);
    expect(sent.text).toContain(
      "supply_source_id = CASE WHEN target.keeps_source THEN target.supply_source_id ELSE (SELECT id FROM source) END",
    );
    expect(valueAfter(sent, '"amadeus_account_id" = ')).toBeNull();
    expect(valueAfter(sent, '"client_id" = ')).toBe("own-client");
    expect(valueAfter(sent, "AND c.credential_source = ")).toBe("velexis");
    // The switch never updates a source: the only writes are the connection's UPDATE and the two inserts.
    expect(sent.text).not.toMatch(/UPDATE platform\.supply_sources|DELETE/);
  });
});
