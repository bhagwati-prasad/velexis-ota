// The platform rows the OTA backend's tests write (X-075; the lead's rulings S14 and S18): a Velexis Amadeus account,
// a supplier connection and a connection's switch between the two credential sources, each with its supply source,
// through the shared supply rows of @velexis/testing (packages/testing/src/supply-rows.ts).
//
// The OTA backend never writes platform tables (ADR-0003). Its tests play the platform: they write these rows as
// velexis_migrator, the owner of the platform tables, on its pool (`createPool(db.urlFor("migrator"))`), its Kysely
// (`createPlatformDb(migratorPool)`) or a transaction of it, as the inline inserts did before X-075:
//
//   const account = await insertAmadeusAccountRow(migrator, { id, name, environment: "test", base_url, … });
//   await insertSupplierConnectionRow(migrator, { id, tenant_id, environment: "test", credential_source: "velexis",
//     amadeus_account_id: account.id, office_ids: [office], … });
//   await switchSupplierConnection(trx, { connectionId, to: "tenant", credentials: { base_url, … }, set: { … } });
//
// Each takes the whole row the test chose (no defaults of its own, unlike the platform backend's builders; a column may
// be `undefined`, left out as Kysely's `values()` leaves it), adds what
// the platform writes since PBE-078 and PBE-080 and returns the stored row:
// - an account gets a new `velexis` source of `amadeus` in its environment and the source's first supply id;
// - a connection names its supplier in `provider` (`amadeus` unless the row says otherwise), is switched on
//   (`sales_enabled`), and sells through its source: its account's for `velexis`, a new one of its own OTA for
//   `tenant`;
// - a switch changes the connection's credential source and its supply source, never a source (migration 0008).
// Outside this file no OTA test writes `platform.supplier_connections` or `platform.amadeus_accounts` (the grep of
// X-075's Verify). Proposed (lead), made after the owner's go for wave 75 and named in the wave's report, where the
// owner may change it: the names of this file's functions and types. 2026-11-30: accepted with the owner's go for wave
// 76 ("start the next development wave").
//
// 2026-12-02 (OBE-159 step 8): `insertSupplierAccountRow` writes Velexis's account of another supplier (PKFare's,
// PBE-079) with its new `velexis` source and first supply id through `insertVelexisSupplierAccount`; the caller passes
// the partner key's ciphertext, encrypted as the platform encrypts it. An OTA's PKFare connection is
// `insertSupplierConnectionRow` with `provider: "pkfare"`, `credential_source: "velexis"` and `supply_source_id` set to
// that source. Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner
// may change it: the name `insertSupplierAccountRow`. 2026-12-03: accepted with the owner's go for wave 81.
import {
  sql,
  type Kysely,
  type PlatformDatabase,
  type ReferenceDatabase,
  type Transaction,
} from "@velexis/db";
import {
  insertConnectionWithSource,
  insertVelexisAmadeusAccount,
  insertVelexisSupplierAccount,
  switchConnectionSource,
  type AmadeusAccountInsert,
  type AmadeusAccountRecord,
  type ConnectionSwitch,
  type SupplierAccountInsert,
  type SupplierConnectionInsert,
  type SupplierConnectionRecord,
  type SupplyQueryable,
  type WrittenSupplierAccount,
} from "@velexis/testing";

/** What writes the rows as velexis_migrator: its `pg` pool or client, its Kysely, or a transaction of it. */
export type PlatformWriter =
  | SupplyQueryable
  | Kysely<PlatformDatabase>
  | Kysely<PlatformDatabase & ReferenceDatabase>
  | Transaction<PlatformDatabase>
  | Transaction<PlatformDatabase & ReferenceDatabase>;

/** A row as Kysely's `values()` takes it: any column may also be `undefined`, which leaves it out. */
export type RowOf<T> = { [K in keyof T]: T[K] | undefined };

/** The `$n` placeholders of a statement (the supply rows' SQL has no `$` anywhere else). */
const PLACEHOLDER = /\$(\d+)/g;

/**
 * `writer` as a `pg`-style client. A Kysely (or transaction) runs the statement as a raw `sql` template: the text is
 * split at its placeholders and each value is bound where its placeholder stood, so Kysely numbers them again.
 */
function queryableOf(writer: PlatformWriter): SupplyQueryable {
  if ("query" in writer && typeof writer.query === "function") {
    return writer;
  }
  const db = writer as Kysely<PlatformDatabase>;
  return {
    async query(text: string, values: unknown[] = []): Promise<{ rows: unknown[] }> {
      const fragments: string[] = [];
      const bound: unknown[] = [];
      let last = 0;
      for (const match of text.matchAll(PLACEHOLDER)) {
        fragments.push(text.slice(last, match.index));
        bound.push(values[Number(match[1]) - 1]);
        last = match.index + match[0].length;
      }
      fragments.push(text.slice(last));
      const strings = Object.assign([...fragments], {
        raw: [...fragments],
      }) as unknown as TemplateStringsArray;
      const result = await sql<unknown>(strings, ...bound).execute(db);
      return { rows: [...result.rows] };
    },
  };
}

/**
 * Writes the Velexis Amadeus account `row` (as `platform.amadeus_accounts` takes it, without `supply_source_id`) with a
 * new `velexis` source of `amadeus` in its environment and the source's first supply id, and returns the stored row.
 */
export function insertAmadeusAccountRow(
  writer: PlatformWriter,
  row: RowOf<AmadeusAccountInsert>,
): Promise<AmadeusAccountRecord> {
  return insertVelexisAmadeusAccount(queryableOf(writer), row as AmadeusAccountInsert);
}

/**
 * Writes Velexis's account of a supplier other than Amadeus (`row`, as `platform.supplier_accounts` takes it, without
 * `supply_source_id`; the partner key's ciphertext encrypted as the platform encrypts it) with a new `velexis` source
 * of its supplier in its environment and the source's first supply id. Returns the stored row, its source and the
 * supply id.
 */
export function insertSupplierAccountRow(
  writer: PlatformWriter,
  row: RowOf<SupplierAccountInsert>,
): Promise<WrittenSupplierAccount> {
  return insertVelexisSupplierAccount(queryableOf(writer), row as SupplierAccountInsert);
}

/**
 * Writes the supplier connection `row` (as `platform.supplier_connections` takes it) on its supply source, named
 * `amadeus` unless it says otherwise and switched on: a `velexis` row on its account's source, a `tenant` row on a new
 * source of its own OTA, supplier and environment. Returns the stored row.
 */
export function insertSupplierConnectionRow(
  writer: PlatformWriter,
  row: RowOf<SupplierConnectionInsert>,
): Promise<SupplierConnectionRecord> {
  return insertConnectionWithSource(queryableOf(writer), row as SupplierConnectionInsert);
}

/**
 * Switches the connection `change.connectionId` to the Velexis account (`to: "velexis"`) or to the OTA's own
 * credentials (`to: "tenant"`), with the account's source or its own, `change.set` and `version + 1`; `undefined` when
 * no row matched. switchConnectionSource of @velexis/testing says what it writes.
 */
export function switchSupplierConnection(
  writer: PlatformWriter,
  change: ConnectionSwitch,
): Promise<SupplierConnectionRecord | undefined> {
  return switchConnectionSource(queryableOf(writer), change);
}
