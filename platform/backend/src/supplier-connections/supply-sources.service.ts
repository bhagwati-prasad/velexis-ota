// New supply sources and their supply ids (PBE-080 steps 2 and 5; ADR-0030 items 3, 11 and 15, PADR-0020 items 5 and
// 8; platform/docs/data-model.md §4.11). One place writes a source with its first id, for the API and the worker:
//
// - `insertVelexisAmadeusAccount` inserts a Velexis Amadeus account with its `velexis` source of `amadeus` and the
//   source's first supply id, in the caller's transaction. AmadeusAccountsService.create (adminCreateAmadeusAccount)
//   calls it; the platform `dev:seed` calls AmadeusAccountsRepository.insertIfNew directly today, and X-075 makes that
//   one call of this function. An environment that has its account already inserts nothing (`undefined`), source
//   included.
// - `ensureOwnSource` gives an own (`tenant`) connection its own source and first id in the verifier's apply
//   (AmadeusCredentialsVerifier, the `credentials.verify` job), in the job's transaction; a connection that has its own
//   source keeps it.
// - `issueSupplyId` draws a supply id (SupplyIdGenerator: `sup_` plus 16 random base32 characters) and draws again,
//   up to SUPPLY_ID_DRAWS times, while `supply_source_ids` holds it already, so no id is ever issued twice. A
//   rotation (SupplyIdsService) calls it too.
import { Injectable } from "@nestjs/common";
import type { PlatformTransaction } from "../audit/audit.repository";
import { IdGenerator, SupplyIdGenerator } from "../common/ids";
import {
  AmadeusAccountsRepository,
  type AmadeusAccountInsert,
  type AmadeusAccountRecord,
} from "./amadeus-accounts.repository";
import {
  SupplySourcesRepository,
  type SupplyCredentialSource,
  type SupplyIdRecord,
} from "./supply-sources.repository";

/**
 * How many supply ids one issue draws before it gives up. Two draws of 80 random bits collide with a chance of 2^-80
 * per pair, so a second draw is already a sign of a broken random source, and the fifth failing one throws.
 */
export const SUPPLY_ID_DRAWS = 5;

/** The supplier, environment and owner of a new source. */
export interface NewSupplySource {
  readonly supplierId: string;
  readonly environment: string;
  readonly credentialSource: SupplyCredentialSource;
  readonly tenantId: string | null;
}

/** A source and its current supply id. */
export interface IssuedSupplySource {
  readonly sourceId: string;
  readonly supplyId: string;
}

/** The connection `ensureOwnSource` gives its own source. */
export interface OwnConnection {
  readonly connectionId: string;
  readonly tenantId: string;
  readonly supplierId: string;
  readonly environment: string;
}

@Injectable()
export class SupplySources {
  constructor(
    private readonly sources: SupplySourcesRepository,
    private readonly accounts: AmadeusAccountsRepository,
    private readonly ids: IdGenerator,
    private readonly supplyIds: SupplyIdGenerator,
  ) {}

  /** A new source (`ssr_…`) with its first supply id, issued at `now`, in `trx`. */
  async create(trx: PlatformTransaction, source: NewSupplySource, now: Date): Promise<IssuedSupplySource> {
    const row = await this.sources.insertSource(trx, { id: this.ids.new("ssr"), ...source, now });
    const issued = await this.issueSupplyId(trx, row.id, now);
    return { sourceId: row.id, supplyId: issued.supply_id };
  }

  /**
   * A new current supply id of `sourceId`, issued at `issuedAt`: drawn again while the table holds it, at most
   * SUPPLY_ID_DRAWS times. The caller retires the current id first.
   */
  async issueSupplyId(trx: PlatformTransaction, sourceId: string, issuedAt: Date): Promise<SupplyIdRecord> {
    for (let draw = 0; draw < SUPPLY_ID_DRAWS; draw += 1) {
      const issued = await this.sources.insertSupplyIdIfNew(trx, sourceId, this.supplyIds.draw(), issuedAt);
      if (issued !== undefined) {
        return issued;
      }
    }
    throw new Error(`SupplySources.issueSupplyId(): every one of ${SUPPLY_ID_DRAWS} draws was an id in use`);
  }

  /**
   * Inserts the Velexis Amadeus account of an environment with its `velexis` source of `amadeus` and the source's
   * first supply id, all in `trx`; `undefined` (and nothing written) when the environment, or the id, has an account
   * already (AmadeusAccountsRepository.insertIfNew).
   */
  async insertVelexisAmadeusAccount(
    trx: PlatformTransaction,
    row: AmadeusAccountInsert,
  ): Promise<AmadeusAccountRecord | undefined> {
    const inserted = await this.accounts.insertIfNew(trx, row);
    if (inserted === undefined) {
      return undefined;
    }
    const source = await this.create(
      trx,
      { supplierId: "amadeus", environment: row.environment, credentialSource: "velexis", tenantId: null },
      row.created_at,
    );
    return this.accounts.setSupplySource(trx, inserted.id, source.sourceId);
  }

  /**
   * The own source of a `tenant` connection that `trx` holds locked: the one it has, or a new `tenant` source of its
   * OTA with a first supply id, issued at `now`, which the connection then points at. `created` says which.
   */
  async ensureOwnSource(
    trx: PlatformTransaction,
    connection: OwnConnection,
    now: Date,
  ): Promise<{ readonly sourceId: string; readonly created: boolean }> {
    const current = await this.sources.connectionSource(trx, connection.connectionId);
    if (current !== null) {
      return { sourceId: current, created: false };
    }
    const source = await this.create(
      trx,
      {
        supplierId: connection.supplierId,
        environment: connection.environment,
        credentialSource: "tenant",
        tenantId: connection.tenantId,
      },
      now,
    );
    await this.sources.setConnectionSource(trx, connection.connectionId, source.sourceId);
    return { sourceId: source.sourceId, created: true };
  }
}
