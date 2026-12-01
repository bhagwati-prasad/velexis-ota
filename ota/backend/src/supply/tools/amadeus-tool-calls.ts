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
// The own-account guard is one method, `ownAccount`: whether the tenant's Amadeus connection of the environment is its
// own and `active`, as `ConnectionResolver.resolve()` without an order office reports it (the credential source
// `tenant`). A `velexis` connection, no connection and one that is not `active` (the resolver's
// `424 SUPPLIER_NOT_CONFIGURED`) are not; a `503` (the platform tables cannot be read) is thrown. The gate of the 15
// Amadeus tool operations (console/amadeus-tools.guard.ts, OBE-106) and `ConsoleTenant.supplierTools`
// (identity/staff/staff-auth.service.ts `toConsoleTenant`, through `AmadeusTools.supplierTools`) call it, so the two
// always agree. It stays on; OBE-149 re-keys it to supply sources.
//
// The guard covers the console's calls only, and this class refuses nothing by itself: the gate decides for its 15
// operations; the worker's `queues.poll` keeps polling for every OTA (`pollQueue`); and
// console.bookings.findByRecordLocator, which shares the call of `pnrOrdersByReference`, stays served for every OTA
// until OBE-149 refuses it (OBE-138's note of 2026-11-25, the part it builds, accepted with the owner's go for wave 76
// on 2026-11-30). The class keeps one Amadeus connection per tenant and environment: serving an OTA's own connection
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
import { isAppError } from "@velexis/errors";
import type { AmadeusEnvironment } from "../../tenancy/platform-read.repository";
import { AmadeusClient } from "../adapters/amadeus/amadeus.client";
import { ConnectionResolver, type TenantOffices } from "../adapters/amadeus/connection-resolver";

@Injectable()
export class AmadeusToolCalls {
  constructor(
    private readonly client: AmadeusClient,
    private readonly resolver: ConnectionResolver,
  ) {}

  // ---- The own-account guard and the tenant's offices ---------------------------------------------------------------

  /**
   * Whether the tenant's Amadeus connection of `environment` is its own and `active` (see the file header): `resolve`
   * without an order office answers the credential source `tenant`. `false` for the resolver's
   * `424 SUPPLIER_NOT_CONFIGURED`; every other error (a `503`) is thrown.
   */
  async ownAccount(tenantId: string, environment: AmadeusEnvironment): Promise<boolean> {
    try {
      return (await this.resolver.resolve(tenantId, environment)).credentialSource === "tenant";
    } catch (error) {
      if (isAppError(error) && error.code === "SUPPLIER_NOT_CONFIGURED") {
        return false;
      }
      throw error;
    }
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
   * line, served for every OTA until OBE-149; see the file header).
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
