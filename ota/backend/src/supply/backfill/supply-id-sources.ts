// The sources a tenant has had, for the supply-id backfill (OBE-147, its step 2; ADR-0030 items 3, 11 and 14; plan key
// ED4-01): for each row without a `supply_id`, the job of supply-id-backfill.ts takes "the tenant's source of the row's
// supplier and environment; where a tenant has had two sources, the booking's office decides".
//
// The candidates of one tenant, supplier and environment, read as velexis_ota_app (the OTA backend reads the granted
// platform columns, never writes a platform table):
//
//   - the source of the tenant's supply row (`PlatformReadRepository.supplyRows` and `supplySource`, OBE-146), when it
//     is of the row's supplier, environment and credential source; for Amadeus with the offices whose orders are that
//     source's: the connection's `office_ids`, and, for a Velexis row, the offices of the environment's Velexis account
//     `assigned` or `releasing` for the tenant (the offices `ConnectionResolver.tenantOffices` serves);
//   - the OTA's own sources of that supplier and environment (`platform.supply_sources`, credential source `tenant`)
//     other than the row's, such as the own source of before a switch back to Velexis, whose offices are not known
//     here;
//   - once the tenant has an own source of the supplier and environment (the row's or another), the Velexis source
//     too: an OTA starts on Velexis supply, and after a switch to its own credentials the orders of the Velexis offices
//     are still the Velexis source's (PADR-0012 point 4). For Amadeus it is the source of the environment's Velexis
//     account (`platform.amadeus_accounts.supply_source_id`, PBE-078) with the account's offices `assigned` or
//     `releasing` for the tenant; for another supplier, each Velexis source of that supplier and environment, whose
//     offices are not known here. A tenant without an own source has had the Velexis source only.
//
// The rule (`supplyIdOf`): no candidate, no source; one candidate, its current supply id; several, the row's office
// (a booking's owner office, else its queuing office, as the PNR import reads an order's office) when exactly one
// candidate's offices hold it. A row without an office (an offer, a priced offer) follows the booking it led to
// (supply-id-backfill.ts). A source without a current supply id maps nothing. Nothing is guessed: any other row keeps
// NULL and is listed with its reason, and a candidate whose offices are not known never takes a row by its office.
//
// Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change it:
// the three kinds of candidate, the Velexis source as a candidate of every tenant with an own source, the office of a
// booking, the reasons `no_source`, `no_supply_id` and `several_sources`, and the names of this file. 2026-12-01:
// accepted with the owner's go for wave 78.
import { sql, type Transaction, type PlatformDatabase, type ReferenceDatabase } from "@velexis/db";
import { AMADEUS_SUPPLIER } from "../readers";
import type { PlatformDb, PlatformReadRepository } from "../../tenancy/platform-read.repository";
import type { PlatformSupplyRow, PlatformSupplySource } from "../../tenancy/platform-read.types";

/** A source the tenant has had, with its current supply id and the offices whose orders are its own. */
export interface SupplyIdCandidate {
  /** `ssr_…`: never printed. */
  readonly supplySourceId: string;
  /** The source's current supply id (`sup_…`), or `null` while it has none. */
  readonly supplyId: string | null;
  /** The offices whose orders are this source's; empty when they are not known. */
  readonly offices: readonly string[];
}

/** Why a row keeps no supply id: the report's reasons. */
export type UnmappedReason = "no_source" | "no_supply_id" | "several_sources";

/** The supply id of a row, or why it gets none. */
export type SupplyIdChoice = { readonly supplyId: string } | { readonly reason: UnmappedReason };

/** What the job asks of the platform: the candidates of a supplier and environment of the job's tenant. */
export type CandidatesOf = (supplier: string, environment: string) => Promise<readonly SupplyIdCandidate[]>;

/** The supply id of `candidate`, or `no_supply_id`. */
const chosen = (candidate: SupplyIdCandidate): SupplyIdChoice =>
  candidate.supplyId === null ? { reason: "no_supply_id" } : { supplyId: candidate.supplyId };

/**
 * The supply id of a row of these `candidates` (see the file header): the one candidate's, else the candidate whose
 * offices hold `office`, when exactly one does. `office` is `null` for a row without one.
 */
export function supplyIdOf(candidates: readonly SupplyIdCandidate[], office: string | null): SupplyIdChoice {
  const [only] = candidates;
  if (only === undefined) {
    return { reason: "no_source" };
  }
  if (candidates.length === 1) {
    return chosen(only);
  }
  const matching =
    office === null ? [] : candidates.filter((candidate) => candidate.offices.includes(office));
  const [match] = matching;
  return matching.length === 1 && match !== undefined ? chosen(match) : { reason: "several_sources" };
}

/** The platform environments; any other value of a row has no source. */
const ENVIRONMENTS = ["test", "live"] as const;
export type SupplyIdEnvironment = (typeof ENVIRONMENTS)[number];
const isEnvironment = (value: string): value is SupplyIdEnvironment =>
  (ENVIRONMENTS as readonly string[]).includes(value);

/** The environment's Velexis Amadeus account as the candidates need it: its source and the tenant's offices. */
export interface VelexisAmadeusAccount {
  /** `platform.amadeus_accounts.supply_source_id`, or `null` (no account, or one written before its writer set it). */
  readonly sourceId: string | null;
  /** The account's offices `assigned` or `releasing` for the tenant, each once. */
  readonly offices: readonly string[];
}

/** Whose sources `SupplyIdPlatformReads.sourceIds` lists: the OTA's own of one tenant, or Velexis's. */
export type SourceOwner =
  | { readonly credentialSource: "tenant"; readonly tenantId: string }
  | { readonly credentialSource: "velexis" };

/** The platform reads of the candidates (read-only, as velexis_ota_app; `platformReadsOf`). */
export interface SupplyIdPlatformReads {
  supplyRows(tenantId: string, environment: SupplyIdEnvironment): Promise<readonly PlatformSupplyRow[]>;
  supplySource(sourceId: string): Promise<PlatformSupplySource | null>;
  /** The `office_ids` of the tenant's Amadeus connection, or `null` when it has none. */
  amadeusOfficeIds(tenantId: string, environment: SupplyIdEnvironment): Promise<readonly string[] | null>;
  velexisAmadeusAccount(tenantId: string, environment: SupplyIdEnvironment): Promise<VelexisAmadeusAccount>;
  /** The ids of the sources of `supplier` in `environment` of `owner`, oldest first. */
  sourceIds(
    supplier: string,
    environment: SupplyIdEnvironment,
    owner: SourceOwner,
  ): Promise<readonly string[]>;
}

/** The statement timeout of a read, as `PlatformReadRepository`'s. */
const READ_STATEMENT_TIMEOUT_MS = 5_000;

/** Each value once, in the order first seen. */
const unique = (values: readonly string[]): string[] => [...new Set(values)];

/**
 * The reads of `SupplyIdPlatformReads` through `platform` (OBE-146's readers) and, for the two it has no reader of,
 * short read-only transactions on `db`, as `PlatformReadRepository` reads.
 */
export function platformReadsOf(platform: PlatformReadRepository, db: PlatformDb): SupplyIdPlatformReads {
  const query = <T>(
    run: (trx: Transaction<PlatformDatabase & ReferenceDatabase>) => Promise<T>,
  ): Promise<T> =>
    db
      .transaction()
      .setAccessMode("read only")
      .execute(async (trx) => {
        await sql`SELECT set_config('statement_timeout', ${String(READ_STATEMENT_TIMEOUT_MS)}, true)`.execute(
          trx,
        );
        return await run(trx);
      });
  return {
    supplyRows: (tenantId, environment) => platform.supplyRows(tenantId, environment),
    supplySource: (sourceId) => platform.supplySource(sourceId),
    amadeusOfficeIds: async (tenantId, environment) =>
      (await platform.amadeusConnection(tenantId, environment))?.officeIds ?? null,
    velexisAmadeusAccount: async (tenantId, environment) => {
      // One Velexis account per environment (amadeus_accounts_environment_uq).
      const row = await query((trx) =>
        trx
          .selectFrom("platform.amadeus_accounts")
          .select(["id", "supply_source_id"])
          .where("environment", "=", environment)
          .executeTakeFirst(),
      );
      if (row === undefined) {
        return { sourceId: null, offices: [] };
      }
      const account = await platform.amadeusAccountById(row.id);
      const offices =
        account === null || account.environment !== environment
          ? []
          : account.offices.filter((office) => office.tenantId === tenantId).map((office) => office.officeId);
      return { sourceId: row.supply_source_id, offices: unique(offices) };
    },
    sourceIds: async (supplier, environment, owner) => {
      const rows = await query((trx) => {
        const sources = trx
          .selectFrom("platform.supply_sources")
          .select("id")
          .where("supplier_id", "=", supplier)
          .where("environment", "=", environment)
          .where("credential_source", "=", owner.credentialSource);
        return (
          owner.credentialSource === "tenant" ? sources.where("tenant_id", "=", owner.tenantId) : sources
        )
          .orderBy("id")
          .execute();
      });
      return rows.map((row) => row.id);
    },
  };
}

/**
 * The candidates of one tenant (see the file header), read once per supplier and environment for one run of the job:
 * the platform rows do not change for it (a switch during a run maps by what was read, and a second run maps the rest).
 */
export class SupplyIdSources {
  private readonly read = new Map<string, Promise<readonly SupplyIdCandidate[]>>();

  constructor(
    private readonly platform: SupplyIdPlatformReads,
    private readonly tenantId: string,
  ) {}

  /** The candidates of `supplier` in `environment` (memoized; see the class). */
  readonly candidatesOf: CandidatesOf = (supplier, environment) => {
    const key = `${supplier}\u0000${environment}`;
    let candidates = this.read.get(key);
    if (candidates === undefined) {
      candidates = this.load(supplier, environment);
      this.read.set(key, candidates);
    }
    return candidates;
  };

  private async load(supplier: string, environment: string): Promise<readonly SupplyIdCandidate[]> {
    if (!isEnvironment(environment)) {
      return [];
    }
    const candidates: SupplyIdCandidate[] = [];
    const add = (source: PlatformSupplySource, offices: readonly string[]): void => {
      if (!candidates.some((candidate) => candidate.supplySourceId === source.id)) {
        candidates.push(candidateOf(source, offices));
      }
    };
    const row = (await this.platform.supplyRows(this.tenantId, environment)).find(
      (candidate) => candidate.supplier === supplier && candidate.tenantId === this.tenantId,
    );
    const current =
      row === undefined || row.supplySourceId === null
        ? null
        : await this.platform.supplySource(row.supplySourceId);
    const rowSource =
      row !== undefined &&
      current !== null &&
      current.supplier === supplier &&
      current.environment === environment &&
      current.credentialSource === row.credentialSource
        ? current
        : null;
    const ownIds = await this.platform.sourceIds(supplier, environment, {
      credentialSource: "tenant",
      tenantId: this.tenantId,
    });
    const hadOwn = ownIds.length > 0 || rowSource?.credentialSource === "tenant";

    if (supplier === AMADEUS_SUPPLIER) {
      const velexis = await this.platform.velexisAmadeusAccount(this.tenantId, environment);
      if (rowSource !== null) {
        const connectionOffices = (await this.platform.amadeusOfficeIds(this.tenantId, environment)) ?? [];
        add(
          rowSource,
          rowSource.credentialSource === "velexis"
            ? [...connectionOffices, ...velexis.offices]
            : connectionOffices,
        );
      }
      if (hadOwn && velexis.sourceId !== null) {
        const source = await this.platform.supplySource(velexis.sourceId);
        if (source !== null && isVelexisSourceOf(source, supplier, environment)) {
          add(source, velexis.offices);
        }
      }
    } else {
      if (rowSource !== null) {
        add(rowSource, []);
      }
      if (hadOwn) {
        for (const id of await this.platform.sourceIds(supplier, environment, {
          credentialSource: "velexis",
        })) {
          const source = await this.platform.supplySource(id);
          if (source !== null && isVelexisSourceOf(source, supplier, environment)) {
            add(source, []);
          }
        }
      }
    }
    for (const id of ownIds) {
      const source = await this.platform.supplySource(id);
      if (
        source !== null &&
        source.supplier === supplier &&
        source.environment === environment &&
        source.credentialSource === "tenant" &&
        source.tenantId === this.tenantId
      ) {
        add(source, []);
      }
    }
    return Object.freeze(candidates);
  }
}

/** Whether `source` is a Velexis source of `supplier` in `environment`. */
function isVelexisSourceOf(
  source: PlatformSupplySource,
  supplier: string,
  environment: SupplyIdEnvironment,
): boolean {
  return (
    source.supplier === supplier &&
    source.environment === environment &&
    source.credentialSource === "velexis" &&
    source.tenantId === null
  );
}

/** A candidate of `source` with `offices`, each once. */
function candidateOf(source: PlatformSupplySource, offices: readonly string[]): SupplyIdCandidate {
  return Object.freeze({
    supplySourceId: source.id,
    supplyId: source.supplyId,
    offices: Object.freeze(unique(offices)),
  });
}
