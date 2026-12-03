# ADR-0006: Contract first with OpenAPI

**Status:** Accepted
**Date:** 2026-10-12
**Deciders:** Product owner (contracts first, locations), lead architect (tooling and checks)
**Revisions:** 2026-10-30 (lead decision (2e) of the third batch, recorded by FIX-W36-OTA): a dated note under the Follow-ups says that the 19 operations with `x-milestone: deferred` keep answering `501` by design after M4, so the route parity allow-list holds them, and the M5 webhooks until they are built. 2026-11-25 ([ADR-0030](0030-suppliers-supply-sources-and-ingestion-engine.md) item 24, the owner's decision (43f) of 2026-11-25, recorded by SDK-020): a dated note under the Follow-ups says that a response enumeration of the OTA document may gain values, an additive change that the document states in `info.description` from SDK 1.0.0 on, that request enumerations stay closed, and that nothing else is decided. 2026-12-02 ([ADR-0030](0030-suppliers-supply-sources-and-ingestion-engine.md) item 17, accepted with the owner's go for wave 71, and its Annex A parts 3 and 4, recorded by OBE-153): a dated note under the Follow-ups, apart from SDK-020's, records the four new meanings that item 17 approves (`FlightOffer.source`, `netPrice`, `recordLocator` and today's extras lists) in the annex's words, each changed in the OTA document by its own task, and that they ship in the minor SDK version 1.1.0.

## Context

[`decisions.md`](../decisions.md) §5 requires API changes to start in an OpenAPI document. The OTA booking API already exists as a validated OpenAPI 3.1 document with 96 operations, and each operation carries `x-sdk-method`, `x-amadeus`, `x-tenant-tables` and `x-scope` ([`velexis-ota-booking-api.openapi.yaml`](../../velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml)). The SDK contract in [`docs/velexis-sdk/sdk/src/`](../../velexis-sdk/sdk/src/) imports its schema types from a module named `@velexis/api-types` that is generated from that document. The platform API has no document yet.

## Decision

### Documents

| API | Source of truth | Notes |
|---|---|---|
| OTA booking API | `ota/backend/openapi/velexis-ota-booking-api.openapi.yaml` | Moved from `docs/velexis-sdk/openapi/` in M0. The copy under `docs/velexis-sdk/` is frozen as the original design and is no longer edited. |
| Platform API | `platform/backend/openapi/velexis-platform-api.openapi.yaml` | New in M1. Same conventions as the OTA document (JSON camelCase, prefixed ids, error envelope, cursor pagination, `Idempotency-Key`), with `x-scope` values `portal`, `platform_admin` and `internal`. |

Both are OpenAPI 3.1 YAML. The JSON form is generated when needed, never edited.

### Workflow for every API change

1. Edit the OpenAPI document. Additive changes only, unless a new ADR approves a breaking change.
2. `pnpm contracts:lint`: Redocly CLI lint with the repository rules.
3. `pnpm contracts:generate`: openapi-typescript writes the types into `packages/api-types`. The OTA types are exported as `@velexis/api-types` (the module name the SDK contract already imports) and the platform types as `@velexis/api-types/platform`. Generated files are committed.
4. Implement the handler, using the generated types for request and response bodies. There are no hand-written DTO classes.
5. Update the SDK method and its JSDoc for OTA changes ([ADR-0019](0019-vanilla-js-sdk-jsdoc.md)).
6. Tests prove that the implementation matches the document (below).

### Runtime validation

- Each backend compiles the request schemas of every operation with **Ajv** (plus `ajv-formats`) at start-up. A NestJS interceptor validates path, query, headers and body before the controller runs, and answers `400 VALIDATION_FAILED` with `fieldErrors` from the Ajv errors.
- Responses are **not** validated at runtime in production. They are validated in tests.

### Checks in CI

- The generated types are up to date (`pnpm contracts:generate` followed by `git diff --exit-code`).
- **Route parity:** a test lists the NestJS routes and the document's operations. Every operation that the current milestone claims has a handler, and every handler has an operation. Unimplemented operations answer `501` and are listed in an allow-list that shrinks milestone by milestone.
- **Response conformance:** integration tests validate every response body against the operation's response schema with Ajv ([ADR-0015](0015-testing-strategy.md)).
- **SDK parity:** every `x-sdk-method` maps to exactly one SDK method, and the SDK's emitted declarations satisfy the contract in `docs/velexis-sdk/sdk/src/` ([ADR-0019](0019-vanilla-js-sdk-jsdoc.md)).
- **Error catalogue:** `@velexis/errors` is generated from `x-error-catalogue`, so code can only throw codes that the document lists.

### Extensions to the OTA document

The MVP adds some things that the original design did not have. Each is added spec-first, in the task that needs it:

- the hosted-storefront cookie session mode and its CSRF header ([ADR-0018](0018-hosted-storefront-custom-domains.md));
- the first-party service credentials of the storefront edge and the OTA admin ([ADR-0008](0008-identity-accounts-customers-sessions.md));
- the airline-card payment operation ([ADR-0011](0011-payments-stripe-and-airline-card.md)).

Webhook receivers and internal endpoints (Stripe webhooks, the Caddy `ask` endpoint) are documented in their backend's document under the tag `Internal`, marked `x-internal: true` and excluded from the SDK.

## Consequences

### Positive

- One source for request and response shapes across the backend, the SDK, the OTA admin and the storefront.
- Agents get exact types and an executable definition of done for API work.
- Spec drift is caught in CI instead of in production.

### Negative

- Every API change touches at least three places: document, generated types, implementation. This is intended.
- Ajv validation from a large document adds start-up time (measured in M2, acceptable below 2 s).

### Follow-ups

- M0 moves the OTA document to `ota/backend/openapi/`, sets up `@velexis/api-types` and the CI checks. M1 creates the platform document.
- Decided during planning; revisit the `501` allow-list approach once all 96 operations are implemented (end of M4). The allow-list then becomes empty and the parity check strict.
- *Note (2026-10-30, lead decision (2e) of the third batch, recorded by FIX-W36-OTA).* The allow-list does not become empty at the end of M4. The 19 operations of the OTA document with `x-milestone: deferred` (scope §3: what the MVP leaves out, such as the account preferences and data exports and `resolveStorefrontHost`) keep answering `501 NOT_IMPLEMENTED` by design after M4, as every listed route does (`401` without a credential, `501` with one). The route parity check's allow-list (`ota/backend/src/common/http/pending-operations.ts`, entries `"deferred"`) therefore holds them, together with the M5 Stripe webhooks of OBE-078 (`receiveStripeConnectWebhook`, `receiveStripeConnectionWebhook`) until those are built. The check stays as strict as this point asks for everything else: every other operation has its handler, every handler has its operation, and a deferred operation leaves the list only in the task that implements it.
- *Note (2026-11-25, [ADR-0030](0030-suppliers-supply-sources-and-ingestion-engine.md) item 24, the owner's decision (43f) of 2026-11-25, recorded by SDK-020).* Response enumerations of the OTA document are open: a response enumeration may gain values, and a new value is an additive change (Workflow step 1; [`ota/backend/openapi/README.md`](../../../ota/backend/openapi/README.md) §4 lists "a new enum value" among the additive changes). The document says so in `info.description` (**Enumerations**) from SDK 1.0.0 on: a client treats a value it does not know as opaque and gives every `switch` over a response enumeration a default branch, because generated types list only the values known when they were generated. Request enumerations stay closed: a client sends only the values that the document lists. Removing a value or narrowing an enumeration stays a breaking change that needs an ADR. The owner's "go" covers the documentation notes of SDK 1.0.0 and decides nothing else: this note changes the meaning of no field, and the new meanings of ADR-0030 item 17, still a proposal, wait for a note of their own (ADR-0030, "Notes that wait for a decision").
- *Note (2026-12-02, [ADR-0030](0030-suppliers-supply-sources-and-ingestion-engine.md) item 17 and its Annex A parts 3 and 4, recorded by OBE-153).* ADR-0030 item 17 (Proposed (lead); accepted with the owner's go for wave 71 on 2026-11-27, under its item 26) is the ADR that a change of meaning needs (Workflow step 1; [`ota/backend/openapi/README.md`](../../../ota/backend/openapi/README.md) §4 counts it as breaking). It approves four new meanings. Each changes in the OTA document only with the task named for it, whose descriptions quote the annex's sentence word for word, and whose change-log row names item 17; until that task merges, the published meaning of its members stands. This note is apart from SDK-020's above, which changed the meaning of no field.
  1. `FlightOffer.source`, and the items of `PricingRuleScope.sources` and `FeeRuleScope.sources`, which take the same values (Annex A rule 3.1; shipped by OBE-153 with the new schema `FlightOfferSource` and its values `LCC` and `OTHER`): "The offer's content type, whatever the supplier: `GDS`, `NDC`, `LCC` for low-cost content or `OTHER` for any other content; `EAC`, `LTC` and `PYTON` come only from an Amadeus connection of the OTA's own."
  2. `netPrice` and the console's net amounts of a booking (rule 3.2; OBE-152): "The OTA's cost price, before its own markup and fees; for a Velexis source it is the price that Velexis sets for the OTA and does not report the supplier's net price."
  3. `recordLocator` (rule 3.3; OBE-154, and for low-cost bookings OBE-181): "The main record locator; for a Velexis source it is the airline's own reference, or `null` while the airline has given none." 2026-12-03 (OBE-154, merged 2026-12-03): changed in the OTA document: `Booking.recordLocator`, `BookingSummary.recordLocator` and `ConsoleBookingSummary.recordLocator` quote this sentence, its change-log row names item 17, and the part for low-cost bookings stays with OBE-181.
  4. Today's extras lists of `AncillaryCatalogue` and `BookingAncillaryOptions` (rule 3.4, item 17 as the lead's ruling S16 extends it; OBE-185): "For a Velexis source this list is empty, `AncillaryCatalogue.seatsSupported` is false, and the options are in the neutral list `extras` of the same object."

  They ship in the minor SDK version 1.1.0 (Annex A rule 4.2: "The changed meanings of `FlightOffer.source`, `netPrice`, `recordLocator` and the extras lists of `AncillaryCatalogue` and `BookingAncillaryOptions` ship in the minor SDK version 1.1.0."; the lead's ruling S16: Proposed (lead); accepted with the owner's go for wave 71 on 2026-11-27 (ADR-0030 item 26)). A change of meaning changes no type, and the values and members added with these changes are additive (rule 4.1), so the contract test rejects none of them. ADR-0030 lists this note under "Notes that wait for a decision"; since 2026-12-02 that line is marked as written.

## Alternatives considered

- **Code first** (NestJS Swagger decorators that generate the document). It would discard the reviewed 96-operation document and make the contract a by-product.
- **class-validator DTOs.** They duplicate the schemas in a second language and drift from the document.
- **Zod schemas as the source.** Good for forms, but the OpenAPI document is already the reviewed contract ([ADR-0014](0014-frontend-stack-nextjs-tailwind.md) keeps Zod for forms only).

## References

- [`../decisions.md`](../decisions.md) §3, §5
- [`../../velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml`](../../velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml)
- [`../../velexis-sdk/sdk/src/shared.d.ts`](../../velexis-sdk/sdk/src/shared.d.ts) (imports `@velexis/api-types`)
- [ADR-0015](0015-testing-strategy.md), [ADR-0019](0019-vanilla-js-sdk-jsdoc.md)
