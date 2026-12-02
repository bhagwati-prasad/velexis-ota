// The Amadeus tools class (OBE-138; multi-supplier plan §4.2, the bullet on Amadeus's own tools, and §6, plan key
// E3-15; ADR-0030 items 6, 18 and 21; OADR-0019 items 1 and 10): the only door from business code to the Amadeus client
// for the Amadeus-only tools, which stay outside the supplier interface (offices, queues, PNR import, the raw
// operations). It has one method per call line of the tools, twelve in all: each hands its arguments to its client
// method as they are and returns what the client returns.
//
//   console/raw-amadeus.service.ts      the eight raw reads console.amadeus.*: rawSearchFlightOffers,
//                                       rawGetFlightOffers, rawSearchFlightAvailabilities, rawUpsellAirOffers,
//                                       rawQuoteAirOffers, rawGetFlightOrder, rawGetFlightOrderByReference, rawGetQueue
//   console/pnr-import.service.ts       pnrOrdersByReference (Get Flight Order By Record Locator, the call that
//                                       console.bookings.findByRecordLocator and console.bookings.import share) and
//                                       pnrImportOrder (the import's Management GET of the chosen order)
//   console/queues.service.ts           consoleQueue (console.queues.list's Queue List read)
//   console/queue-poller.processor.ts   pollQueue (the worker's `queues.poll`)
//
// Besides the calls, `tenantOffices` answers the tenant's connection and the offices whose orders and queues are its
// own (`ConnectionResolver.tenantOffices`), for the raw order and queue reads and the PNR lookup and import.
//
// The own-account guard is one method, `ownAccount`: whether the OTA has its own active Amadeus source in the
// environment. Since OBE-149 (multi-supplier plan §4.7 and §4.8, plan key OS-04, its second part; ADR-0030 items 6, 18
// and 21) it reads the supply registry of OBE-146, not the connection's `credentialSource`:
// `PlatformCache.supplyOf(tenantId, environment, "amadeus")` must answer the OTA's own row (credential source
// `tenant`) with its own supply source (credential source `tenant`, of this OTA), and that row must serve
// (`supplyRefusal(supply, "serve")` is `null`: the row is `active`), whether or not the source sells now. So a stop or a
// switched-off source stops sales, not the tools of the OTA's own account, and the OTAs that held the tools before
// still hold them (the serving rule, today's rule). The registry's `sources` (SupplyRegistry) list only the sources
// that sell and carry no credential source, so the guard does not read them. A `velexis` row, no row, a row that is
// not `active`, and an own row without its own source are refused; a `503` (the platform tables cannot be read) is
// thrown. Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may
// change it: the serving rule for the guard (the block's note of 2026-12-01), that an own row whose source is missing
// or not its own is refused, and the function's name `ownAmadeusSource`. 2026-12-02: accepted with the owner's go for
// wave 79. The gate of the Amadeus tools (console/amadeus-tools.guard.ts, OBE-106: the 15 tool operations and, since
// OBE-149, the PNR lookup), the raw offers of a console flights.price (shopping/priced-offers.service.ts) and
// `ConsoleTenant.supplierTools` (identity/staff/staff-auth.service.ts `toConsoleTenant`, through
// `AmadeusTools.supplierTools`) all ask it, so they always agree. The tools' connection follows it: the client and
// `tenantOffices` resolve the same `platform.supplier_connections` row (one Amadeus row per tenant and environment),
// and the client's selling rule still refuses a new sale (a raw search or price) of a source that does not sell with
// `424 SUPPLIER_NOT_CONFIGURED` (OBE-146).
//
// The guard covers the console's calls only, and this class refuses nothing by itself: the gate decides for its
// operations, the pricing service for raw offers; the worker's `queues.poll` keeps polling for every OTA
// (`pollQueue`); and console.bookings.findByRecordLocator, which shares the call of `pnrOrdersByReference`, is refused
// by the gate since OBE-149 (the lead's ruling S14, the part this task builds; accepted with the owner's go for wave 78
// on 2026-12-01). The class keeps one Amadeus connection per tenant and environment: serving an OTA's own connection
// beside Velexis's is OBE-216 (M8).
//
// What the tool files, the gate and staff-auth.service.ts need of the adapter's types, limits and error marks comes
// through this file (the re-exports at its end), so none of them imports anything from src/supply/adapters/ (X-060's
// rule 1: their entries left ADAPTER_IMPORT_LIST in eslint.config.mjs).
//
// Where it runs (supply.module.ts): `SupplyModule` provides it in the API and `SupplyWorkerModule` in the worker, each
// on its process's Amadeus client and connection resolver, and both export it beside the registry. The global
// `ConsoleModule` imports `SupplyModule` and re-exports it beside `AmadeusTools` (Nest re-exports a module, not one of
// its providers), so the console services reach the class and `StaffAuthService` could (today it reaches the guard
// through `AmadeusTools.supplierTools`); `JobsModule` imports `SupplyWorkerModule` for the queue poller.
//
// Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
// the class's name and file, the names of its twelve methods and of `ownAccount`, `tenantOffices` as a member of the
// class, and the re-exports. 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77").
import { Injectable } from "@nestjs/common";
import { PlatformCache } from "../../tenancy/platform-cache";
import type { AmadeusEnvironment } from "../../tenancy/platform-read.repository";
import { supplyRefusal, type PlatformSupply } from "../../tenancy/platform-read.types";
import { AmadeusClient } from "../adapters/amadeus/amadeus.client";
import { AMADEUS_SUPPLIER } from "../adapters/amadeus/supplier";
import { ConnectionResolver, type TenantOffices } from "../adapters/amadeus/connection-resolver";

/**
 * The own-account rule (see the file header) on what the supply registry holds of the tenant's Amadeus row: the
 * OTA's own row (`tenant`) with its own source, and the row serves (`active`), whatever the switches and the stop.
 * `supply` is `PlatformCache.supplyOf(tenantId, environment, "amadeus")` (`ownAccount`), which answers the Amadeus row
 * only, so the rule compares no supplier's name.
 */
export function ownAmadeusSource(supply: PlatformSupply | null, tenantId: string): boolean {
  return (
    supply !== null &&
    supply.row.tenantId === tenantId &&
    supply.row.credentialSource === "tenant" &&
    supply.source !== null &&
    supply.source.credentialSource === "tenant" &&
    supply.source.tenantId === tenantId &&
    supplyRefusal(supply, "serve") === null
  );
}

@Injectable()
export class AmadeusToolCalls {
  constructor(
    private readonly client: AmadeusClient,
    private readonly resolver: ConnectionResolver,
    private readonly cache: PlatformCache,
  ) {}

  // ---- The own-account guard and the tenant's offices ---------------------------------------------------------------

  /**
   * Whether the OTA `tenantId` has its own active Amadeus source in `environment` (see the file header):
   * `PlatformCache.supplyOf` answers its own row with its own source, and the row serves (`ownAmadeusSource`). A
   * platform that cannot be read rejects (`503`).
   */
  async ownAccount(tenantId: string, environment: AmadeusEnvironment): Promise<boolean> {
    return ownAmadeusSource(await this.cache.supplyOf(tenantId, environment, AMADEUS_SUPPLIER), tenantId);
  }

  /**
   * The tenant's connection in `environment` and the offices whose orders and queues are its own
   * (`ConnectionResolver.tenantOffices`); `424 SUPPLIER_NOT_CONFIGURED` and `503` as the resolver throws them.
   */
  tenantOffices(tenantId: string, environment: AmadeusEnvironment): Promise<TenantOffices> {
    return this.resolver.tenantOffices(tenantId, environment);
  }

  // ---- console.amadeus.*: the eight raw reads (console/raw-amadeus.service.ts) --------------------------------------

  /** console.amadeus.searchFlightOffers: Flight Offers Search POST. */
  rawSearchFlightOffers(
    ...call: Parameters<AmadeusClient["searchFlightOffers"]>
  ): ReturnType<AmadeusClient["searchFlightOffers"]> {
    return this.client.searchFlightOffers(...call);
  }

  /** console.amadeus.getFlightOffers: Flight Offers Search GET. */
  rawGetFlightOffers(
    ...call: Parameters<AmadeusClient["getFlightOffers"]>
  ): ReturnType<AmadeusClient["getFlightOffers"]> {
    return this.client.getFlightOffers(...call);
  }

  /** console.amadeus.searchFlightAvailabilities: Flight Availabilities Search. */
  rawSearchFlightAvailabilities(
    ...call: Parameters<AmadeusClient["searchFlightAvailabilities"]>
  ): ReturnType<AmadeusClient["searchFlightAvailabilities"]> {
    return this.client.searchFlightAvailabilities(...call);
  }

  /** console.amadeus.upsellAirOffers: Branded Fares Upsell. */
  rawUpsellAirOffers(
    ...call: Parameters<AmadeusClient["upsellAirOffers"]>
  ): ReturnType<AmadeusClient["upsellAirOffers"]> {
    return this.client.upsellAirOffers(...call);
  }

  /** console.amadeus.quoteAirOffers: Flight Offers Price. */
  rawQuoteAirOffers(
    ...call: Parameters<AmadeusClient["quoteAirOffers"]>
  ): ReturnType<AmadeusClient["quoteAirOffers"]> {
    return this.client.quoteAirOffers(...call);
  }

  /** console.amadeus.getFlightOrder: Flight Order Management GET. */
  rawGetFlightOrder(
    ...call: Parameters<AmadeusClient["getFlightOrder"]>
  ): ReturnType<AmadeusClient["getFlightOrder"]> {
    return this.client.getFlightOrder(...call);
  }

  /** console.amadeus.getFlightOrderByReference: Get Flight Order By Record Locator. */
  rawGetFlightOrderByReference(
    ...call: Parameters<AmadeusClient["getFlightOrderByReference"]>
  ): ReturnType<AmadeusClient["getFlightOrderByReference"]> {
    return this.client.getFlightOrderByReference(...call);
  }

  /** console.amadeus.getQueue: Queue List. */
  rawGetQueue(...call: Parameters<AmadeusClient["listQueue"]>): ReturnType<AmadeusClient["listQueue"]> {
    return this.client.listQueue(...call);
  }

  // ---- PNR lookup and import (console/pnr-import.service.ts) --------------------------------------------------------

  /**
   * Get Flight Order By Record Locator of console.bookings.findByRecordLocator and console.bookings.import (one call
   * line; both behind the gate since OBE-149, see the file header).
   */
  pnrOrdersByReference(
    ...call: Parameters<AmadeusClient["getFlightOrderByReference"]>
  ): ReturnType<AmadeusClient["getFlightOrderByReference"]> {
    return this.client.getFlightOrderByReference(...call);
  }

  /**
   * console.bookings.import: Flight Order Management GET of the order chosen from the by-reference answer.
   */
  pnrImportOrder(
    ...call: Parameters<AmadeusClient["getFlightOrder"]>
  ): ReturnType<AmadeusClient["getFlightOrder"]> {
    return this.client.getFlightOrder(...call);
  }

  // ---- Queues (console/queues.service.ts, console/queue-poller.processor.ts) ----------------------------------------

  /** console.queues.list: Queue List of a fresh read (no cursor). */
  consoleQueue(...call: Parameters<AmadeusClient["listQueue"]>): ReturnType<AmadeusClient["listQueue"]> {
    return this.client.listQueue(...call);
  }

  /** `queues.poll` (the worker): Queue List of a monitored queue, for every OTA (see the file header). */
  pollQueue(...call: Parameters<AmadeusClient["listQueue"]>): ReturnType<AmadeusClient["listQueue"]> {
    return this.client.listQueue(...call);
  }
}

// ---- What the tool files need of the adapter (see the file header) --------------------------------------------------

export {
  requestPath,
  type AmadeusCallInfo,
  type AmadeusCallOptions,
  type AmadeusResponse,
  type GetFlightOffersRequest,
  type GetFlightOrderByReferenceRequest,
  type GetFlightOrderRequest,
  type ListQueueRequest,
  type QuoteAirOffersRequest,
  type SearchFlightAvailabilitiesRequest,
  type SearchFlightOffersRequest,
  type UpsellAirOffersRequest,
} from "../adapters/amadeus/amadeus.client";
export { bookingOrderOffice, type AmadeusCallContext } from "../adapters/amadeus/call-context";
export {
  AMADEUS_OFFICE_ID,
  parseAmadeusConnection,
  type ResolvedAmadeusConnection,
  type TenantOffices,
} from "../adapters/amadeus/connection-resolver";
export { AmadeusCallError } from "../adapters/amadeus/error-mapper";
export { AMADEUS_OPERATIONS, type AmadeusOperationName } from "../adapters/amadeus/limits";
