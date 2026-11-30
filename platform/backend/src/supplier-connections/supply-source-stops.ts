// The stop of a Velexis supply source (PBE-081 step 4; PADR-0020 items 9 and 10, multi-supplier plan §4.4 and §4.6):
// the one service function that sets or lifts `supply_sources.sales_stop` and records who did it. Three callers use
// it, and none of them adds an audit action of its own:
//
// - staff, through `adminSetSupplySourceStop` (SupplierSwitchesService), with the admin and a written reason;
// - the wallet watch (PBE-087), a system actor `wallet_watch`: it stops a source when a balance falls under the floor
//   and lifts that stop on a later reading above it;
// - a balance refusal (X-066), a system actor `balance_refusal`, from the platform consumer of
//   `supply.balance_refused`: it stops a source and never lifts a stop.
//
// It is a provider of the static SupplierConnectionsModule, so any module of the API or the worker that imports that
// module can call it (ProvisioningModule, where the tenant-event consumer lives, does in both processes). `change`
// opens its own transaction; `changeInTransaction` runs in the caller's `runInTransaction` transaction (a consumer
// that writes its alert in the same transaction), as SuspensionService's `suspendInTransaction` does.
//
// The rules (`supplyStopDecision`; Proposed (lead), made after the owner's go for wave 74 and named in the wave's
// report, where the owner may change it; 2026-11-29: accepted with the owner's go for wave 75 ("keep the proposals")):
//
// - Only a Velexis source has this stop, for every OTA it supplies; an OTA's own source answers `409 CONFLICT`
//   (`details.reason = own_source`), an unknown one `404 NOT_FOUND`.
// - Setting a stop on a source without one writes it, marked with the caller's kind. A stop of staff or after a
//   balance refusal takes the place of a wallet watch's stop, so a later reading above the floor does not lift it; a
//   stop of staff or after a balance refusal is kept against any later set, and a wallet watch's stop against the
//   wallet watch. A set that keeps the stop changes nothing.
// - Lifting: staff lift any stop; the wallet watch lifts only its own; a balance refusal lifts nothing. A lift of a
//   source without a stop, or of a stop the caller may not lift, changes nothing.
// - A change locks the source's row, writes the stop columns (`version + 1`), one `supply_source.stop_changed` audit
//   row (the stop before and after, the supplier, the environment and the reason) and, after the commit, the
//   `supply_source` invalidation of the source, so the OTA backend drops its cached source. A request that changes
//   nothing writes no audit row and publishes nothing.
// - It never touches a connection: `supplier_connections.status = 'disabled'` stays the separate emergency stop
//   (PADR-0020 item 10; step 5).
//
// "Now" is the injected Clock's time.
import { Inject, Injectable } from "@nestjs/common";
import { AppError } from "@velexis/errors";
import type { PlatformTransaction } from "../audit/audit.repository";
import { AuditService, type AuditEntry } from "../audit/audit.service";
import { Clock } from "../common/clock";
import { PLATFORM_DB, type PlatformDb } from "../common/database";
import { InvalidationPublisher, runInTransaction } from "../common/redis/invalidation.publisher";
import {
  SupplierRegistryRepository,
  stopKindOf,
  type SupplySourceRecord,
  type SupplyStopKind,
} from "./supplier-registry.repository";

/** Who sets or lifts a stop: a platform admin, or the system as the wallet watch or a balance refusal. */
export type SupplyStopActor =
  | {
      readonly type: "platform_admin";
      /** `acc_…` of the admin, kept with a staff stop and in the audit row. */
      readonly accountId: string;
    }
  | {
      readonly type: "system";
      /** The kind of stop the system sets: the wallet watch (PBE-087) or a balance refusal (X-066). */
      readonly kind: Exclude<SupplyStopKind, "staff">;
      /** What acted, for the audit row's `actor_label`, e.g. `supplier.wallet_watch`. */
      readonly label: string;
      /** The request id of the job or message that caused it, for the audit row. */
      readonly requestId?: string;
    };

/** The change asked for: set a stop (`stopped: true`) or lift it, with why (1 to 500 characters). */
export interface SupplyStopChange {
  readonly stopped: boolean;
  readonly reason: string;
}

/** What a change does to a source whose stop is `current`. */
export type SupplyStopDecision =
  | { readonly action: "set"; readonly kind: SupplyStopKind }
  | { readonly action: "lift" }
  | { readonly action: "unchanged" };

/** The result of a change: the source as it is afterwards, and whether anything was written. */
export interface SupplyStopOutcome {
  readonly changed: boolean;
  readonly source: SupplySourceRecord;
}

/**
 * How strong a stop is: a stronger kind takes the place of a weaker one, never the other way round. The wallet watch's
 * stop is the weakest, as the watch lifts it itself; a staff stop and one after a balance refusal are lifted by staff
 * only, so neither replaces the other.
 */
const STOP_STRENGTH: Readonly<Record<SupplyStopKind, number>> = {
  wallet_watch: 1,
  staff: 2,
  balance_refusal: 2,
};

/** The kind of stop `actor` sets and the stops it may lift. */
export function stopKindOfActor(actor: SupplyStopActor): SupplyStopKind {
  return actor.type === "platform_admin" ? "staff" : actor.kind;
}

/** Whether a caller of `kind` may lift a stop of `current` (see the file header). */
export function mayLift(kind: SupplyStopKind, current: SupplyStopKind): boolean {
  if (kind === "staff") {
    return true;
  }
  return kind === "wallet_watch" && current === "wallet_watch";
}

/** What a change by a caller of `kind` does to a source whose stop is `current` (`null`: none). */
export function supplyStopDecision(
  current: SupplyStopKind | null,
  stopped: boolean,
  kind: SupplyStopKind,
): SupplyStopDecision {
  if (stopped) {
    if (current === null || STOP_STRENGTH[kind] > STOP_STRENGTH[current]) {
      return { action: "set", kind };
    }
    return { action: "unchanged" };
  }
  if (current === null || !mayLift(kind, current)) {
    return { action: "unchanged" };
  }
  return { action: "lift" };
}

/** The audit row's actor fields of `actor`. */
function actorOf(actor: SupplyStopActor): Pick<AuditEntry, "actorType" | "actorAccountId" | "actorLabel"> {
  return actor.type === "platform_admin"
    ? { actorType: "platform_admin", actorAccountId: actor.accountId }
    : { actorType: "system", actorLabel: actor.label };
}

@Injectable()
export class SupplySourceStops {
  constructor(
    private readonly registry: SupplierRegistryRepository,
    private readonly audit: AuditService,
    private readonly invalidations: InvalidationPublisher,
    private readonly clock: Clock,
    @Inject(PLATFORM_DB) private readonly db: PlatformDb,
  ) {}

  /** Sets or lifts the stop of the Velexis source `sourceId` for `actor`, in a transaction of its own. */
  async change(
    sourceId: string,
    change: SupplyStopChange,
    actor: SupplyStopActor,
  ): Promise<SupplyStopOutcome> {
    return runInTransaction(this.db, (trx) => this.changeInTransaction(trx, sourceId, change, actor));
  }

  /**
   * `change` in the caller's `trx`, which `runInTransaction` opened (the invalidation is published after its commit):
   * the same checks, writes and audit row.
   */
  async changeInTransaction(
    trx: PlatformTransaction,
    sourceId: string,
    change: SupplyStopChange,
    actor: SupplyStopActor,
  ): Promise<SupplyStopOutcome> {
    const source = await this.registry.lockSource(trx, sourceId);
    if (source === undefined) {
      throw new AppError("NOT_FOUND");
    }
    if (source.credential_source !== "velexis") {
      throw new AppError("CONFLICT", { details: { reason: "own_source" } });
    }
    const current = stopKindOf(source);
    const decision = supplyStopDecision(current, change.stopped, stopKindOfActor(actor));
    if (decision.action === "unchanged") {
      return { changed: false, source };
    }
    const now = this.clock.now();
    const after = decision.action === "set" ? decision.kind : null;
    await this.registry.setStop(
      trx,
      source.id,
      decision.action === "set"
        ? {
            kind: decision.kind,
            at: now,
            reason: change.reason,
            byAccountId: actor.type === "platform_admin" ? actor.accountId : null,
          }
        : null,
      now,
    );
    await this.audit.record(trx, {
      ...actorOf(actor),
      action: "supply_source.stop_changed",
      targetType: "supply_source",
      targetId: source.id,
      before: { stop: current },
      after: { stop: after },
      details: { supplierId: source.supplier_id, environment: source.environment, reason: change.reason },
      ...(actor.type === "system" && actor.requestId !== undefined ? { requestId: actor.requestId } : {}),
    });
    this.invalidations.publishAfterCommit(trx, { v: 1, type: "supply_source", id: source.id });
    const written = await this.registry.findSource(trx, source.id);
    if (written === undefined) {
      throw new Error("SupplySourceStops: the source written in this transaction cannot be read back");
    }
    return { changed: true, source: written };
  }
}
