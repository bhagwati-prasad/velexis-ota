# PADR-0016: Contract rollout per milestone and route parity

**Status:** Accepted
**Date:** 2026-10-12
**Deciders:** Platform delivery lead. Decided during planning; revisit when the pending-operations list is empty at the M5 exit, or if the OTA plan needs to change a `tenant.*` message in a way that is not backward compatible.
**Revisions:** 2026-10-12 (planning review): the M1 admin slice is split in two tasks (PBE-007 and PBE-066), because 47 operations did not fit one task; seven tasks now edit the document. 2026-10-28 (lead decision (2) of 2026-10-28, recorded with FIX-W32-PLATFORM): item 1 approves, under [ADR-0006](../../../docs/mvp/adr/0006-contract-first-openapi.md) workflow step 1, one narrowing of a written slice before its operation is implemented: the M3–M4 slice's `AmadeusMonitoredQueue.queueId` takes 0–99 (dated note under item 1). 2026-11-06 (lead decision (9b) of 2026-11-06, recorded with FIX-W45-PLATFORM): item 1 approves a second narrowing, of an implemented operation: `AmadeusTicketingDefaults.automatedProcess` takes at most 31 entries, Amadeus's own limit (dated note under item 1). 2026-11-28 (PBE-086; [PADR-0020](0020-supplier-registry-switches-and-suppliers-page.md) item 14): item 1 records the approval of the one breaking rename of the platform API, `amadeus_test` to `supply_test` and `amadeus_live` to `supply_live` (dated note under item 1). 2026-11-30 (the lead, before the go for wave 76; PFE-032 step 1): item 1 proposes the approval of one narrowing of two implemented portal operations, `listAmadeusConnections` and `updateAmadeusConnection`, for a Velexis connection (dated note under item 1). 2026-11-30: the owner's go for wave 76 accepted that approval under ADR-0030 item 26, and PFE-032 built the narrowing (dated note under item 1).

## Context

[ADR-0006](../../../docs/mvp/adr/0006-contract-first-openapi.md) makes the OpenAPI document the source of truth and asks for a route parity check in CI. The platform API inventory ([part 1](../api-inventory.md), [part 2](../api-inventory-resources.md), [part 3](../api-inventory-admin.md)) lists about 150 operations spread over M1 to M5. If the whole document is written in M1, a strict parity test ("every documented operation has a route") fails for months. If each operation is added to the document only inside the task that implements it, contract-first becomes contract-at-the-same-time, and the portal and admin cannot start against generated types.

Two smaller questions were also open:

- Who defines the `tenant.*` queue messages and the `vx:invalidate` event types in `@velexis/api-types/jobs`? Both plans touch them ([PADR-0001](0001-tenant-provisioning-orchestration.md) item 9, [`../architecture.md`](../architecture.md) §6), and X-008 left the concrete types to "the provisioning tasks of the platform and OTA plans".
- Part 3 of the inventory names one operation, `adminListSettlementLines`, for two paths (`…/lines` and `…/lines.csv`). OpenAPI needs one `operationId` per path and method.

## Decision

1. **Milestone slices.** The platform document is written in slices, each at the start of its milestone and before any implementation task of that milestone:

   | Slice | Task | Operations |
   |---|---|---|
   | M1 identity, plans, internal | PBE-005 | Auth, account, `listPlans`, `tlsAsk`, health |
   | M1 tenants, team, keys, reads | PBE-006 | Tenants and lifecycle (not `goLive`), team (not `createConsoleToken`), API keys, M1 reads of domains, connections and subscription |
   | M1 admin, part 1 | PBE-007 | Admin auth and dashboard, tenants, provisioning jobs and queues (21 operations) |
   | M1 admin, part 2 | PBE-066 | Plans and subscriptions, Amadeus accounts and offices, accounts, platform admins and audit (26 operations) |
   | M3–M4 | PBE-037 | `updatePaymentConnection`, `createConsoleToken`, `updateAmadeusConnection` |
   | M5 portal | PBE-041 | `goLive`, custom domains, own Amadeus, Stripe Connect and API keys, payout account, settlements, Checkout, Customer Portal, invoices |
   | M5 admin and webhooks | PBE-042 | Every admin operation marked M5, both Stripe webhook receivers |

   **2026-10-28 (lead decision (2), FIX-W32-PLATFORM): the monitored queue number.** A written slice changes additively only, unless an ADR approves a breaking change ([ADR-0006](../../../docs/mvp/adr/0006-contract-first-openapi.md) workflow step 1). This revision approves one narrowing of the M3–M4 slice: `AmadeusMonitoredQueue.queueId` takes 0–99 (`maximum: 99`; it had only `minimum: 0`). That is the bound of every `queueId` parameter of the OTA document's Queue List reads and of the OTA backend's poller, which skips a stored queue outside it. No caller relied on a higher number: `updateAmadeusConnection`, the only operation whose request carries the schema, is pending until PBE-040 (item 2), and the platform writes no monitored queue before it (a new connection's list is empty). The answers that carry an `AmadeusConnection` therefore hold no other number. The change-log row is in [`../../backend/openapi/README.md`](../../backend/openapi/README.md#8-change-log) §8.

   **2026-11-06 (lead decision (9b), FIX-W45-PLATFORM): the automated processes of the ticketing defaults.** This revision approves a second narrowing, this time of an operation already implemented (PBE-040): `AmadeusTicketingDefaults.automatedProcess` takes at most 31 entries (`maxItems: 31`; it had no bound), the limit of `FlightOrder.automatedProcess` in Amadeus's own Flight Create Orders document (`docs/amadeus-api/FlightCreateOrders_v1_Version_1.16_swagger_specification.json`), which the OTA document's `automatedProcess` lists keep too: a default the OTA backend could not put on an order is refused when it is saved. `updateAmadeusConnection`, the only operation whose request carries the schema, now answers a longer list with `400 VALIDATION_FAILED` at `/ticketingDefaults/automatedProcess`. Stored rows need no change, though one could already hold more: before this revision `updateAmadeusConnection` took a list of any length (the portal's form set no bound either), and it is the only code path that adds entries (new connections start with `{}`, and a credential switch only drops the entries of offices that leave the connection). The API validates requests, not its answers, so such a row is still read and answered as stored; its next save must fit the bound, and the portal's form then asks to remove entries. The change-log row is in [`../../backend/openapi/README.md`](../../backend/openapi/README.md#8-change-log) §8.

   **2026-11-28 (PBE-086; [PADR-0020](0020-supplier-registry-switches-and-suppliers-page.md) item 14, Proposed (lead); accepted with the owner's go for wave 72 on 2026-11-28 ([ADR-0030](../../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 26)): the one breaking rename of the platform API.** A written slice changes additively only, unless an ADR approves a breaking change ([ADR-0006](../../../docs/mvp/adr/0006-contract-first-openapi.md) workflow step 1). PADR-0020 item 14 is that approval, for one rename of two ids that named Velexis's supplier to an OTA on Velexis supply ([multi-supplier plan](../../../docs/mvp/plans/multi-supplier-plan.md) §9.1, the row "A5, A11"): the onboarding item `amadeus_test` of `getOnboarding` (`OnboardingItem.id`, the M1 slice of PBE-006) becomes `supply_test`, and the go-live precondition `amadeus_live` of `goLive` (`details.missing` of `422 LIVE_PRECONDITIONS_UNMET`, the M5 slice of PBE-041) becomes `supply_live`. No alias of an old id stays: an answer carries only the new ids. Their clients, the portal and the end-to-end helpers, read the new ids in the same change, and the platform admin reads neither. No OTA is live yet. Both now ask for at least one supply source that sells in their environment (PADR-0020 item 15; [PADR-0018](0018-onboarding-checklist-computation.md), note of 2026-11-28). The change-log row, marked breaking, is in [`../../backend/openapi/README.md`](../../backend/openapi/README.md#8-change-log) §8.

   **2026-11-30 (the lead, before the go for wave 76; PFE-032 step 1): the portal's Amadeus connection operations answer for an own connection only.** A written slice changes additively only, unless an ADR approves a breaking change ([ADR-0006](../../../docs/mvp/adr/0006-contract-first-openapi.md) workflow step 1). PFE-032 step 1 narrows two operations that are implemented already: `listAmadeusConnections` stops listing a connection of the credential source `velexis`, and `updateAmadeusConnection` answers `404 NOT_FOUND` for one. No schema changes. The rule itself is accepted: [ADR-0030](../../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 18 (accepted with the owner's go for wave 71) hides the supplier from an OTA on Velexis supply, the [multi-supplier plan](../../../docs/mvp/plans/multi-supplier-plan.md)'s SP-11 says that the Amadeus-named portal operations answer only for an own connection, and its assumption A25 (accepted with the owner's go for wave 72) moves the ticketing defaults and monitored queues of a Velexis connection to staff (`adminUpdateAmadeusConnection`, PBE-105). No record approved the narrowing under this item yet, and this note is that approval. Its only client, the portal, changes in the same pull request; the platform admin and the end-to-end helpers read a Velexis connection through the staff operations. An own connection is answered as today. No OTA is live yet. The change-log row, marked breaking, comes with PFE-032 in [`../../backend/openapi/README.md`](../../backend/openapi/README.md#8-change-log) §8. Proposed (lead), made after the owner's go for wave 75 and named in the wave-76 proposal, where the owner may change it: a go for wave 76 that names it accepts it under ADR-0030 item 26. 2026-11-30: accepted with the owner's go for wave 76 ("start the next development wave"), under ADR-0030 item 26; built by PFE-032: `listAmadeusConnections` lists the OTA's own connections only, `updateAmadeusConnection` answers `404 NOT_FOUND` for a Velexis connection and writes nothing, and the change-log row of §8 is marked breaking.

2. **Route parity with a pending list.** `platform/backend/test/contract/route-parity.contract.test.ts` fails when:
   - a route is bound with `@OpenApiOperation` to an operation that is not in the document, or with another method or path;
   - a documented operation is neither bound nor listed in `platform/backend/test/contract/pending-operations.ts`;
   - an operation is both bound and listed as pending.

   Each pending entry names the task that implements it (`{ operationId: "addDomain", task: "PBE-049" }`). The implementing task removes its entries. **The list is empty at the M5 exit**; an empty list is an M5 exit criterion.
3. **Queue and invalidation contracts belong to the platform plan.** PBE-004 defines every `tenant.*` message (both directions), the queue names and the `vx:invalidate` event union, with JSON Schemas and shared fixtures. The OTA plan consumes them and may extend them only backward compatibly for one release ([ADR-0009](../../../docs/mvp/adr/0009-background-jobs-bullmq.md)).
4. **One operation per representation.** The CSV path of settlement lines in the admin gets its own operation, `adminDownloadSettlementLines`, added by PBE-042 together with the matching line in part 3 of the inventory. The JSON path keeps `adminListSettlementLines`.

## Consequences

### Positive

- The portal and the admin are built against generated types of every operation of their milestone from its first day.
- The parity test stays green during the whole MVP and still catches undocumented routes and forgotten operations.
- One owner for the job messages avoids two incompatible definitions written in parallel.

### Negative

- The pending list is one more file to keep in step; a task that forgets to remove its entries fails the parity test (which is the intent).
- The document is edited by seven tasks. They are ordered by dependencies (PBE-005 → PBE-006 → PBE-007 → PBE-066 → PBE-037 → PBE-041 → PBE-042) so that two agents never edit it at the same time.

### Follow-ups

- PBE-042 adds `adminDownloadSettlementLines` to [`../api-inventory-admin.md`](../api-inventory-admin.md) §6.
- The OTA plan's provisioning consumer depends on PBE-004.

## Alternatives considered

- **Whole document in M1, parity test switched off until M5.** Simple, but the check that catches drift would be off for most of the MVP.
- **Each operation added inside its implementation task.** Every task is smaller, but the UIs would wait for the backend task of each screen, and the M5 contract could not be reviewed as one piece.
- **An `x-milestone` field and a parity test that skips future milestones.** It needs the current milestone as configuration and hides operations whose task slipped.

## References

- [ADR-0006](../../../docs/mvp/adr/0006-contract-first-openapi.md), [ADR-0009](../../../docs/mvp/adr/0009-background-jobs-bullmq.md), [ADR-0020](../../../docs/mvp/adr/0020-ai-agent-development-workflow.md)
- [`../plans/agent-tasks.md`](../plans/agent-tasks.md), [`../plans/implementation-plan.md`](../plans/implementation-plan.md)
