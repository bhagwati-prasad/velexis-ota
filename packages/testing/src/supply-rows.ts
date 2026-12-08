// The platform's supply rows for tests and the end-to-end harness (X-075; ADR-0030 items 3, 11 and 15; PBE-078's
// registry, PBE-080's migration 0008): a Velexis Amadeus account with its supply source and first supply id, a supplier
// connection on its source, a connection's switch between the two credential sources, and a source of its own.
//
// Each function writes on `db`, a `pg` pool or client of the caller's role (velexis_platform_app in the platform's
// tests, velexis_migrator in the OTA backend's and in the harness), as `insertRow` of the platform's
// test/builders/platform-rows.ts does: every value is a bind parameter, table and column names are checked and quoted,
// a property that is `undefined` is left out (its default applies), `null` is SQL NULL, and the jsonb columns
// (`ticketing_defaults`, `monitored_queues`) are sent as JSON text. A function that writes a source writes it, its first
// supply id and the row that points at it in ONE statement (data-modifying WITH), so nothing is left half written on a
// pool: the foreign keys and the constraint triggers of 0008 check the whole statement at its end.
//
//   const account = await insertVelexisAmadeusAccount(pool, { id, name, environment: "test", base_url, … });
//   await insertConnectionWithSource(pool, { id, tenant_id, credential_source: "velexis", amadeus_account_id, … });
//   await switchConnectionSource(pool, { connectionId, to: "tenant", credentials: { base_url, client_id, … } });
//
// What the rows respect (migration 0008's four triggers; the block's note of 2026-11-29):
// - an account's source is a new `velexis` source of `amadeus` in the account's environment;
// - a `velexis` connection of Amadeus shares its account's source (read in the same statement, as the platform's
//   repository does); a `tenant` connection sells through a new `tenant` source of its own OTA, supplier and
//   environment;
// - a source is written once and never updated: a switch changes the connection's `supply_source_id`, never a source
//   (a switch to `tenant` keeps the row's own source when it is a `tenant` row with one already, as the platform's
//   verifier's apply does, and gives it a new one otherwise; a switch to `velexis` points it at the account's source);
// - the id history only grows: nothing here deletes or updates a `supply_source_ids` row.
// Every connection written on its source names its supplier in `provider` (`amadeus` when the row gives none) and is
// switched on (`sales_enabled`, true when the row gives none). A row that gives `supply_source_id` itself is written
// exactly as given and no source is written: a connection on a source the test made, or with `null` a row as a writer
// that sets no source writes it (the column left out, so also before migration 0005: the migration tests' rows of an
// earlier release, a test of such a row).
//
// `packages/testing` cannot import the platform's id generator or PLATFORM_ID_PREFIXES (platform/backend/src/common/
// ids.ts), so the ids are made here: a source's id is `ssr_` and a ULID (10 Crockford base-32 characters of the
// millisecond time, 16 of 80 random bits: the contract's `SupplySourceId`, `^ssr_[0-9A-HJKMNP-TV-Z]{26}$`, which is
// stricter than the CHECK `ssr\_%` of migration 0005), and a supply id is `sup_` and 16 characters of 80 random bits
// (the CHECK `supply_source_ids_supply_id_ck` of 0005, `^sup_[0-9A-HJKMNP-TV-Z]{16}$`). The random bits come from
// node:crypto. Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the owner
// may change it: the names of this module's functions and types. 2026-11-30: accepted with the owner's go for wave 76
// ("start the next development wave").
//
// 2026-12-02 (OBE-159 step 8): `insertVelexisSupplierAccount` writes Velexis's account of a supplier other than Amadeus
// (`platform.supplier_accounts`, PBE-079: PKFare's partner id, the partner key's ciphertext that the caller encrypted
// as the platform does, the host, the wallet's currency) on a new `velexis` source of that supplier in the account's
// environment with the source's first supply id, in one statement, as `insertVelexisAmadeusAccount` writes an Amadeus
// account; an OTA's connection to it is `insertConnectionWithSource` with `supply_source_id` set to that source (a
// `velexis` row of another supplier names its source and no Amadeus account, `supplier_connections_source_ck`).
// Before OBE-159 no `supplier_accounts` row was written here (X-065 was to write one); X-065's seed and the later
// PKFare tests use this function. Proposed (lead), made after the owner's go for wave 80 and named in the wave's
// report, where the owner may change it: the names `insertVelexisSupplierAccount`, `SupplierAccountInsert`,
// `SupplierAccountRecord` and `WrittenSupplierAccount`, and the answer (the stored row with its source and supply id).
// 2026-12-03: accepted with the owner's go for wave 81.
import { randomBytes } from "node:crypto";
import type { Insertable, PlatformDatabase, Selectable } from "@velexis/db";

/** A `pg` pool or client of the role the caller acts as (`createPool(url)`, `pool.connect()`, `new pg.Client(…)`). */
export interface SupplyQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** What an INSERT into `platform.amadeus_accounts` takes (the generated table types of `pnpm db:codegen`). */
export type AmadeusAccountInsert = Insertable<PlatformDatabase["platform.amadeus_accounts"]>;

/** A `platform.amadeus_accounts` row as a Velexis pool reads it. */
export type AmadeusAccountRecord = Selectable<PlatformDatabase["platform.amadeus_accounts"]>;

/**
 * What an INSERT into `platform.supplier_accounts` takes (Velexis's account of a supplier other than Amadeus), without
 * `supply_source_id`, which `insertVelexisSupplierAccount` gives it.
 */
export type SupplierAccountInsert = Omit<
  Insertable<PlatformDatabase["platform.supplier_accounts"]>,
  "supply_source_id"
>;

/** A `platform.supplier_accounts` row as a Velexis pool reads it. */
export type SupplierAccountRecord = Selectable<PlatformDatabase["platform.supplier_accounts"]>;

/** What an INSERT into `platform.supplier_connections` takes. */
export type SupplierConnectionInsert = Insertable<PlatformDatabase["platform.supplier_connections"]>;

/** A `platform.supplier_connections` row as a Velexis pool reads it. */
export type SupplierConnectionRecord = Selectable<PlatformDatabase["platform.supplier_connections"]>;

/** Whose account a source is: one of Velexis's, or the OTA's own (`supply_sources.credential_source`). */
export type SupplyCredentialSource = "velexis" | "tenant";

/** The contract's `SupplySourceId` (platform OpenAPI document): `ssr_` and a ULID. */
export const SUPPLY_SOURCE_ID_PATTERN = /^ssr_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The CHECK `supply_source_ids_supply_id_ck` of migration 0005: `sup_` and 16 random Crockford base-32 characters. */
export const SUPPLY_ID_PATTERN = /^sup_[0-9A-HJKMNP-TV-Z]{16}$/;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** `bits` (a whole number below 2^(5 × length)) as `length` Crockford base-32 characters, most significant first. */
function crockford(bits: bigint, length: number): string {
  let text = "";
  let rest = bits;
  for (let index = 0; index < length; index += 1) {
    text = `${CROCKFORD[Number(rest & 31n)] ?? ""}${text}`;
    rest >>= 5n;
  }
  return text;
}

/** 80 random bits from node:crypto. */
function randomBits80(): bigint {
  return BigInt(`0x${randomBytes(10).toString("hex")}`);
}

/**
 * A new supply source id: `ssr_`, then a ULID of `time` (milliseconds since 1970, default now: 10 characters) and 80
 * random bits (16 characters).
 */
export function newSupplySourceId(time: number = Date.now()): string {
  if (!Number.isSafeInteger(time) || time < 0 || time >= 2 ** 48) {
    throw new RangeError("newSupplySourceId: time must be a whole number of milliseconds from 0 to 2^48 - 1");
  }
  return `ssr_${crockford(BigInt(time), 10)}${crockford(randomBits80(), 16)}`;
}

/** A new supply id: `sup_` and 16 Crockford base-32 characters of 80 random bits (no time part: not a ULID). */
export function newSupplyId(): string {
  return `sup_${crockford(randomBits80(), 16)}`;
}

// ---- Rows as SQL --------------------------------------------------------------------------------------------------

type SupplyTable = "amadeus_accounts" | "supplier_accounts" | "supplier_connections";

/** The jsonb columns of the two tables, sent as JSON text (`pg` would send an array as a PostgreSQL array). */
const JSONB_COLUMNS: { readonly [T in SupplyTable]: readonly string[] } = {
  amadeus_accounts: [],
  supplier_accounts: [],
  supplier_connections: ["ticketing_defaults", "monitored_queues"],
};

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function quoteIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`${JSON.stringify(name)} is not a plain lower-case SQL identifier`);
  }
  return `"${name}"`;
}

/** Collects bind parameters: `add(value)` answers its placeholder (`$1`, `$2`, …). */
class Parameters {
  readonly values: unknown[] = [];

  add(value: unknown): string {
    this.values.push(value);
    return `$${String(this.values.length)}`;
  }
}

/** The columns of `row` that are not `undefined`, each with the placeholder of its value. */
function columnsOf(
  table: SupplyTable,
  row: Readonly<Record<string, unknown>>,
  parameters: Parameters,
): { readonly column: string; readonly placeholder: string }[] {
  const jsonb = JSONB_COLUMNS[table];
  return Object.keys(row)
    .filter((column) => row[column] !== undefined)
    .map((column) => {
      const value = row[column];
      return {
        column: quoteIdentifier(column),
        placeholder: parameters.add(jsonb.includes(column) && value !== null ? JSON.stringify(value) : value),
      };
    });
}

/** `INSERT INTO platform."<table>" (…) VALUES (…) RETURNING *` for `row`. */
function insertStatement(
  table: SupplyTable,
  row: Readonly<Record<string, unknown>>,
  parameters: Parameters,
): string {
  const columns = columnsOf(table, row, parameters);
  return (
    `INSERT INTO platform.${quoteIdentifier(table)} (${columns.map((entry) => entry.column).join(", ")}) ` +
    `VALUES (${columns.map((entry) => entry.placeholder).join(", ")}) RETURNING *`
  );
}

/** The CTEs that write a source and its first supply id: `source` answers the source's `id`. */
function sourceCtes(
  source: {
    readonly id: string;
    readonly supplierId: string;
    readonly environment: string;
    readonly credentialSource: SupplyCredentialSource;
    readonly tenantId: string | null;
  },
  supplyId: string,
  parameters: Parameters,
): string {
  return (
    "source AS (INSERT INTO platform.supply_sources (id, supplier_id, environment, credential_source, tenant_id) " +
    `VALUES (${parameters.add(source.id)}, ${parameters.add(source.supplierId)}, ${parameters.add(source.environment)}, ` +
    `${parameters.add(source.credentialSource)}, ${parameters.add(source.tenantId)}) RETURNING id), ` +
    "supply_id AS (INSERT INTO platform.supply_source_ids (supply_id, supply_source_id) " +
    `SELECT ${parameters.add(supplyId)}, id FROM source)`
  );
}

/** The one row a statement answered, or an error naming the statement's purpose. */
function onlyRow<T>(rows: readonly unknown[], what: string): T {
  if (rows.length !== 1) {
    throw new Error(`${what}: the statement answered ${String(rows.length)} rows`);
  }
  return rows[0] as T;
}

/** A required text value of `row`, or a TypeError naming it. */
function requiredText(row: Readonly<Record<string, unknown>>, column: string, what: string): string {
  const value = row[column];
  if (typeof value !== "string" || value === "") {
    throw new TypeError(`${what}: the row needs \`${column}\``);
  }
  return value;
}

// ---- Sources ------------------------------------------------------------------------------------------------------

/** A source to write: its supplier, environment and owner (`tenantId` for a `tenant` source, none for `velexis`). */
export interface SupplySourceInput {
  readonly supplierId: string;
  readonly environment: string;
  readonly credentialSource: SupplyCredentialSource;
  /** The OTA of a `tenant` source; leave it out (or `null`) for a `velexis` source (`supply_sources_owner_ck`). */
  readonly tenantId?: string | null | undefined;
}

/** A source and its current supply id, as written. */
export interface WrittenSupplySource {
  readonly sourceId: string;
  readonly supplyId: string;
}

/**
 * Writes a new source (`ssr_…`, no stop, version 1) with its first supply id (`sup_…`, current) in one statement, and
 * answers both. The owner rule (`supply_sources_owner_ck`) and the foreign keys are the database's.
 */
export async function insertSupplySource(
  db: SupplyQueryable,
  source: SupplySourceInput,
): Promise<WrittenSupplySource> {
  const parameters = new Parameters();
  const sourceId = newSupplySourceId();
  const supplyId = newSupplyId();
  const text =
    "WITH " +
    sourceCtes({ ...source, id: sourceId, tenantId: source.tenantId ?? null }, supplyId, parameters) +
    " SELECT id FROM source";
  const { rows } = await db.query(text, parameters.values);
  onlyRow(rows, "insertSupplySource");
  return { sourceId, supplyId };
}

// ---- Velexis Amadeus accounts -------------------------------------------------------------------------------------

/**
 * Writes a Velexis Amadeus account (`row`, as `platform.amadeus_accounts` takes it, without `supply_source_id`) with a
 * new `velexis` source of `amadeus` in the account's environment and the source's first supply id, in one statement,
 * as PBE-080's `insertVelexisAmadeusAccount` does for the platform admin. Answers the stored account, its
 * `supply_source_id` set.
 */
export async function insertVelexisAmadeusAccount(
  db: SupplyQueryable,
  row: AmadeusAccountInsert,
): Promise<AmadeusAccountRecord> {
  const what = "insertVelexisAmadeusAccount";
  const values = row as Readonly<Record<string, unknown>>;
  if (values["supply_source_id"] !== undefined) {
    throw new TypeError(`${what}: the account gets a source of its own; leave \`supply_source_id\` out`);
  }
  const environment = requiredText(values, "environment", what);
  const parameters = new Parameters();
  const sourceId = newSupplySourceId();
  const ctes = sourceCtes(
    { id: sourceId, supplierId: "amadeus", environment, credentialSource: "velexis", tenantId: null },
    newSupplyId(),
    parameters,
  );
  const insert = insertStatement("amadeus_accounts", { ...values, supply_source_id: sourceId }, parameters);
  const { rows } = await db.query(`WITH ${ctes} ${insert}`, parameters.values);
  return onlyRow<AmadeusAccountRecord>(rows, what);
}

// ---- Velexis accounts of the other suppliers ----------------------------------------------------------------------

/** A Velexis supplier account as written: the stored row, its source and the source's first supply id. */
export interface WrittenSupplierAccount extends WrittenSupplySource {
  readonly account: SupplierAccountRecord;
}

/**
 * Writes Velexis's account of a supplier other than Amadeus (`row`, as `platform.supplier_accounts` takes it, without
 * `supply_source_id`: PKFare's partner id, the partner key's ciphertext that the caller encrypted as the platform does,
 * the host, the wallet's currency) with a new `velexis` source of the row's supplier in its environment and the
 * source's first supply id, in one statement (OBE-159 step 8). Answers the stored account, its source and the supply
 * id.
 * The database answers the rest: no Amadeus account here (`supplier_accounts_not_amadeus_ck`), one account per
 * supplier and environment, a key or a Signature V2 pair, an `https://` or loopback host.
 */
export async function insertVelexisSupplierAccount(
  db: SupplyQueryable,
  row: SupplierAccountInsert,
): Promise<WrittenSupplierAccount> {
  const what = "insertVelexisSupplierAccount";
  const values = row as Readonly<Record<string, unknown>>;
  if (values["supply_source_id"] !== undefined) {
    throw new TypeError(`${what}: the account gets a source of its own; leave \`supply_source_id\` out`);
  }
  const supplierId = requiredText(values, "supplier_id", what);
  const environment = requiredText(values, "environment", what);
  const parameters = new Parameters();
  const sourceId = newSupplySourceId();
  const supplyId = newSupplyId();
  const ctes = sourceCtes(
    { id: sourceId, supplierId, environment, credentialSource: "velexis", tenantId: null },
    supplyId,
    parameters,
  );
  const insert = insertStatement("supplier_accounts", { ...values, supply_source_id: sourceId }, parameters);
  const { rows } = await db.query(`WITH ${ctes} ${insert}`, parameters.values);
  return { account: onlyRow<SupplierAccountRecord>(rows, what), sourceId, supplyId };
}

/** The SQL of the supply source of the Velexis Amadeus account whose id is `placeholder` (NULL while it has none). */
function accountSourceOf(placeholder: string): string {
  return `(SELECT a.supply_source_id FROM platform.amadeus_accounts AS a WHERE a.id = ${placeholder})`;
}

// ---- Supplier connections -----------------------------------------------------------------------------------------

/**
 * Writes a supplier connection (`row`, as `platform.supplier_connections` takes it) on its supply source and answers the
 * stored row. Without `supply_source_id` in the row, it names its supplier (`provider`, `amadeus` unless the row gives
 * one), is switched on (`sales_enabled`, true unless the row says otherwise) and:
 * - `credential_source = 'velexis'` with an `amadeus_account_id` shares the account's source, read in the same
 *   statement (as the platform's repository does: NULL while the account has none);
 * - `credential_source = 'tenant'` gets a new `tenant` source of the row's OTA, supplier and environment, with its first
 *   supply id, written in the same statement as the connection;
 * - any other row (a `velexis` row without an account, no credential source) is written as it is, so the database's
 *   CHECKs answer it.
 * A row that gives `supply_source_id` itself is written exactly as given, and no source is written: a source the test
 * made, or `null` for a row as a writer that sets no source writes it (the column is then left out, its default NULL,
 * so the same call also writes on a database before migration 0005).
 */
export async function insertConnectionWithSource(
  db: SupplyQueryable,
  row: SupplierConnectionInsert,
): Promise<SupplierConnectionRecord> {
  const what = "insertConnectionWithSource";
  const given = row as Readonly<Record<string, unknown>>;
  const parameters = new Parameters();
  if (given["supply_source_id"] !== undefined) {
    const asGiven = given["supply_source_id"] === null ? { ...given, supply_source_id: undefined } : given;
    const { rows } = await db.query(
      insertStatement("supplier_connections", asGiven, parameters),
      parameters.values,
    );
    return onlyRow<SupplierConnectionRecord>(rows, what);
  }
  const values: Record<string, unknown> = {
    ...given,
    provider: row.provider ?? "amadeus",
    sales_enabled: row.sales_enabled ?? true,
  };
  const accountId = values["amadeus_account_id"];
  if (values["credential_source"] === "velexis" && typeof accountId === "string") {
    const columns = columnsOf("supplier_connections", values, parameters);
    const text =
      `INSERT INTO platform.supplier_connections (${columns.map((entry) => entry.column).join(", ")}, ` +
      `supply_source_id) VALUES (${columns.map((entry) => entry.placeholder).join(", ")}, ` +
      `${accountSourceOf(parameters.add(accountId))}) RETURNING *`;
    const { rows } = await db.query(text, parameters.values);
    return onlyRow<SupplierConnectionRecord>(rows, what);
  }
  if (values["credential_source"] !== "tenant") {
    const { rows } = await db.query(
      insertStatement("supplier_connections", values, parameters),
      parameters.values,
    );
    return onlyRow<SupplierConnectionRecord>(rows, what);
  }
  const sourceId = newSupplySourceId();
  const ctes = sourceCtes(
    {
      id: sourceId,
      supplierId: String(values["provider"]),
      environment: requiredText(values, "environment", what),
      credentialSource: "tenant",
      tenantId: requiredText(values, "tenant_id", what),
    },
    newSupplyId(),
    parameters,
  );
  const insert = insertStatement(
    "supplier_connections",
    { ...values, supply_source_id: sourceId },
    parameters,
  );
  const { rows } = await db.query(`WITH ${ctes} ${insert}`, parameters.values);
  return onlyRow<SupplierConnectionRecord>(rows, what);
}

/** The credential columns of an own (`tenant`) connection. */
export interface OwnConnectionCredentials {
  readonly base_url: string;
  readonly client_id: string;
  readonly client_secret_ciphertext: Buffer | Uint8Array;
  readonly encryption_key_id: string;
}

/** The columns a switch sets beside the credential source, its credentials and the supply source. */
export type ConnectionSwitchColumns = Omit<
  Partial<SupplierConnectionInsert>,
  | "id"
  | "tenant_id"
  | "provider"
  | "environment"
  | "credential_source"
  | "amadeus_account_id"
  | "base_url"
  | "client_id"
  | "client_secret_ciphertext"
  | "encryption_key_id"
  | "supply_source_id"
  | "version"
  | "updated_at"
>;

interface ConnectionSwitchBase {
  readonly connectionId: string;
  /** Other columns to set in the same UPDATE (offices, status, `last_verified_at`, …). */
  readonly set?: ConnectionSwitchColumns | undefined;
  /** Switch only while the row is at this version (optimistic locking); otherwise nothing changes. */
  readonly ifVersion?: number | undefined;
  /** Switch only while the row has this credential source; otherwise nothing changes. */
  readonly ifCredentialSource?: SupplyCredentialSource | undefined;
}

/** A switch to the Velexis Amadeus account `amadeusAccountId`: no credentials of its own, the account's source. */
export interface SwitchToVelexis extends ConnectionSwitchBase {
  readonly to: "velexis";
  readonly amadeusAccountId: string;
}

/** A switch to the OTA's own credentials: no Velexis account, its own source. */
export interface SwitchToTenant extends ConnectionSwitchBase {
  readonly to: "tenant";
  readonly credentials: OwnConnectionCredentials;
}

export type ConnectionSwitch = SwitchToVelexis | SwitchToTenant;

/** `SET` items for `columns`, each value a bind parameter (jsonb columns as JSON text). */
function setItems(columns: Readonly<Record<string, unknown>>, parameters: Parameters): string[] {
  return columnsOf("supplier_connections", columns, parameters).map(
    (entry) => `${entry.column} = ${entry.placeholder}`,
  );
}

/** The conditions of a switch on the connection row `alias` (its id, and the optional version and source). */
function switchConditions(change: ConnectionSwitch, alias: string, parameters: Parameters): string {
  const conditions = [`${alias}.id = ${parameters.add(change.connectionId)}`];
  if (change.ifVersion !== undefined) {
    conditions.push(`${alias}.version = ${parameters.add(change.ifVersion)}`);
  }
  if (change.ifCredentialSource !== undefined) {
    conditions.push(`${alias}.credential_source = ${parameters.add(change.ifCredentialSource)}`);
  }
  return conditions.join(" AND ");
}

/**
 * Switches the connection `change.connectionId` between the two credential sources, in one UPDATE that also sets
 * `change.set`, `version + 1` and `updated_at = now()`, and answers the row; `undefined` when no row matched (another
 * version or credential source than the switch expects, or no such connection), and then nothing is written.
 * - `to: "velexis"`: the account `amadeusAccountId`, no host, client id, secret or KEK of its own, and the account's
 *   source, read in the same statement.
 * - `to: "tenant"`: no Velexis account, the given credentials, and the row's own source: the one it has when it is a
 *   `tenant` row with a source, else a new `tenant` source of its OTA, supplier and environment with its first supply
 *   id, written in the same statement (and only when the row matched).
 * The switch changes the connection's source, never a source: 0008 keeps a source's supplier, environment, credential
 * source and OTA.
 */
export async function switchConnectionSource(
  db: SupplyQueryable,
  change: ConnectionSwitch,
): Promise<SupplierConnectionRecord | undefined> {
  const parameters = new Parameters();
  if (change.to === "velexis") {
    const account = parameters.add(change.amadeusAccountId);
    const items = setItems(
      {
        ...(change.set ?? {}),
        credential_source: "velexis",
        base_url: null,
        client_id: null,
        client_secret_ciphertext: null,
        encryption_key_id: null,
      },
      parameters,
    );
    const text =
      `UPDATE platform.supplier_connections AS c SET ${items.join(", ")}, amadeus_account_id = ${account}, ` +
      `supply_source_id = ${accountSourceOf(account)}, version = c.version + 1, updated_at = now() ` +
      `WHERE ${switchConditions(change, "c", parameters)} RETURNING c.*`;
    const { rows } = await db.query(text, parameters.values);
    return rows[0] as SupplierConnectionRecord | undefined;
  }
  const items = setItems(
    {
      ...(change.set ?? {}),
      credential_source: "tenant",
      amadeus_account_id: null,
      base_url: change.credentials.base_url,
      client_id: change.credentials.client_id,
      client_secret_ciphertext: change.credentials.client_secret_ciphertext,
      encryption_key_id: change.credentials.encryption_key_id,
    },
    parameters,
  );
  const target =
    "target AS (SELECT c.id, c.tenant_id, c.provider, c.environment, c.supply_source_id, " +
    "(c.credential_source = 'tenant' AND c.supply_source_id IS NOT NULL) AS keeps_source " +
    `FROM platform.supplier_connections AS c WHERE ${switchConditions(change, "c", parameters)} FOR UPDATE)`;
  const source =
    "source AS (INSERT INTO platform.supply_sources (id, supplier_id, environment, credential_source, tenant_id) " +
    `SELECT ${parameters.add(newSupplySourceId())}, provider, environment, 'tenant', tenant_id FROM target ` +
    "WHERE NOT keeps_source RETURNING id)";
  const supplyId =
    "supply_id AS (INSERT INTO platform.supply_source_ids (supply_id, supply_source_id) " +
    `SELECT ${parameters.add(newSupplyId())}, id FROM source)`;
  const text =
    `WITH ${target}, ${source}, ${supplyId} UPDATE platform.supplier_connections AS c SET ${items.join(", ")}, ` +
    "supply_source_id = CASE WHEN target.keeps_source THEN target.supply_source_id ELSE (SELECT id FROM source) END, " +
    "version = c.version + 1, updated_at = now() FROM target WHERE c.id = target.id RETURNING c.*";
  const { rows } = await db.query(text, parameters.values);
  return rows[0] as SupplierConnectionRecord | undefined;
}
