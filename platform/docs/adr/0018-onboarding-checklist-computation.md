# PADR-0018: Onboarding checklist computation

**Status:** Accepted
**Date:** 2026-10-12
**Deciders:** Platform delivery lead. Decided during planning; revisit when the OTA backend can report storefront traffic or console use to the platform (for example through `platform-tenant-events`).
**Revisions:** 2026-11-04 (lead decision (2a) of 2026-11-04, recorded with FIX-W41-PLATFORM): `plan_chosen` also counts an `active` manual subscription, never a manual trial (dated note under the table). 2026-11-28 (PBE-086; [PADR-0020](0020-supplier-registry-switches-and-suppliers-page.md) items 14 and 15): the item `amadeus_test` becomes `supply_test`, with a label that names no supplier, done when at least one supply source of the OTA sells in `test` (dated note under the table).

## Context

[`../scope.md`](../scope.md) PF-12 defines an onboarding checklist that is "computed, never stored", with the items: account verified, MFA on, OTA active, first API key created or revealed, storefront opened, Amadeus test office active, team member invited, and in M5 plan chosen, custom domain verified, own Stripe or payout account set, live requested. `getOnboarding` reads only platform tables ([`../api-inventory.md`](../api-inventory.md) §7).

Two items had no exact rule. "Storefront opened" cannot be observed: the platform never sees storefront traffic and the OTA backend never writes platform tables. "Team member invited" could mean an invitation sent or a member who joined.

## Decision

`GET /v1/tenants/{tenantId}/onboarding` returns the items below, in this order. Account items are computed for the caller. M5 items appear only when their milestone switch is on ([PADR-0015](0015-milestone-feature-switches.md)).

| Id | Label | Done when | Link (`href`) | Milestone |
|---|---|---|---|---|
| `email_verified` | Verify your e-mail | `accounts.email_verified_at` is set | `/verify-pending` | M1 |
| `mfa_enabled` | Turn on two-factor sign-in | `accounts.mfa_enabled` is true | `/account/security` | M1 |
| `ota_active` | OTA set up | `tenants.status = 'active'` | `/otas/{id}/setup` | M1 |
| `api_key` | Get your API keys | the initial keys were revealed (`provisioning_jobs.revealed_at`) or any key of the tenant was created by an account (`api_keys.created_by_account_id` is set) | `/otas/{id}/api-keys` | M1 |
| `storefront_open` | Open your storefront | the tenant is `active`, so the storefront answers on its primary host | `https://<primary host>/` | M1 |
| `supply_test` | Test flight supply active | (2026-11-28) at least one supply source of the OTA sells in `test`: a `test` supplier connection is `active` and switched on for the OTA, its supplier is switched on in `test`, and its supply source has no stop | `/otas/{id}/amadeus`; (2026-11-30) `/otas/{id}/suppliers` | M1 |
| `team_invited` | Invite your team | the tenant has an invitation that is not `revoked`, or more than one active member | `/otas/{id}/team` | M1 |
| `plan_chosen` | Choose a plan | the current subscription has `billing_provider = 'stripe'` and status `trialing` or `active`, or (2026-11-04) `billing_provider = 'manual'` and status `active` | `/otas/{id}/billing` | M5, `FEATURE_STRIPE_BILLING` |
| `custom_domain` | Connect your domain | a custom storefront domain is `verified` | `/otas/{id}/domains` | M5, `FEATURE_CUSTOM_DOMAINS` |
| `payments_ready` | Set up payouts or your own Stripe | the test payment connection is `connect_standard` or `api_keys` and `active`, or it is `velexis` and the payout account is `verified` | `/otas/{id}/payments` | M5, `FEATURE_OWN_STRIPE` or `FEATURE_SETTLEMENTS` |
| `live_requested` | Go live | a `live` supplier connection exists (any status) or `tenants.storefront_environment = 'live'`; (2026-11-30) at least one supply source of the OTA sells in `live`, or the storefront is live | `/otas/{id}/go-live` | M5, `FEATURE_LIVE_SWITCH` |

- *Note (2026-11-04, lead decision (2a), FIX-W41-PLATFORM): a platform admin's plan.* `plan_chosen` is also done when the OTA's current subscription is a manual one (`billing_provider = 'manual'`, set by a platform admin with `adminUpdateManualSubscription`) in status `active`, as go-live's `subscription` precondition counts it ([PADR-0002](0002-stripe-billing-integration.md), FIX-W40-PLATFORM). A manual trial (`trialing` on a manual row) is never a chosen plan: it is the trial an OTA starts with, and the item stays open until the owner chooses a plan in Stripe Checkout or an admin makes the manual plan `active`. The rule is `planChosen` of `platform/backend/src/provisioning/onboarding.service.ts`; the read takes the OTA's subscription in `trialing` or `active` (at most one, `subscriptions_current_uq`).
- *Note (2026-11-28, PBE-086; [PADR-0020](0020-supplier-registry-switches-and-suppliers-page.md) items 14 and 15, Proposed (lead); accepted with the owner's go for wave 72 on 2026-11-28 ([ADR-0030](../../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 26)): the item `supply_test`.* The item `amadeus_test` is renamed `supply_test` by the one breaking rename of the platform API (PADR-0020 item 14, which is the approval that [PADR-0016](0016-contract-rollout-per-milestone-and-route-parity.md) asks for; its note of 2026-11-28 under item 1), and its label "Amadeus test office active" becomes "Test flight supply active": an OTA on Velexis supply is never told the name of Velexis's supplier (PADR-0020 item 3). The words of the label are Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change it. 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals"). The rule is PADR-0020 item 15: at least one supply source of the OTA sells in `test`, by the levels of the [multi-supplier plan](../../../docs/mvp/plans/multi-supplier-plan.md) §4.4 that the platform holds. A `test` supplier connection of the OTA, of any supplier and credential source, is `active` and switched on for the OTA (`supplier_connections.sales_enabled`), its supplier is switched on in `test` (`supplier_environments.sales_enabled`), and its supply source has no stop (`supply_sources.sales_stop` is NULL). A connection that has no supply source counts as a source without a stop (the note of 2026-11-28 in PBE-086's block; Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change it; 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")): until PBE-080 and X-075 give every Velexis account and connection its source, the rows of a fresh database have none, so for today's rows the rule is the `active` `test` connection, as before, and no OTA's checklist changed at the merge. The rule is `supplySells` of `platform/backend/src/supplier-connections/supply-selling.ts`, which go-live's precondition `supply_live` applies in `live` and the portal's Suppliers page (PBE-085) uses too. The facts come from two more tables, `supplier_environments` and `supply_sources`, only read. The link keeps its target until the Suppliers page replaces the Amadeus page (PFE-032).
- *Note (2026-11-30, PFE-032; the block's note of 2026-11-30: Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it; 2026-11-30: accepted with the owner's go for wave 77 ("and then start wave 77")): the item `live_requested`.* Since PBE-082 the first switch of a Velexis source of another supplier creates the OTA's connection on it, so a live connection of any supplier and any status (the old rule) could make "Go live" done for a PKFare source that does not sell. The item is now done when at least one supply source of the OTA sells in `live` (`supplySells(trx, tenantId, "live")`, the rule of go-live's `supply_live`, [PADR-0020](0020-supplier-registry-switches-and-suppliers-page.md) item 15), or when `tenants.storefront_environment = 'live'`. A live connection that waits for an office or its verification, is disabled, is switched off for the OTA, or whose supplier or source is stopped leaves it open. The fact `live_connection_exists` is gone. The link of `supply_test` goes to the portal's Suppliers page (`/otas/{id}/suppliers`), which replaced the Amadeus page.
- "Storefront opened" is reduced to a link item that is done as soon as the storefront can be opened. The platform does not try to detect visits.
- Nothing is written when the checklist is read. The portal may hide a done item; it never stores state about it.

## Consequences

### Positive

- Every item has a testable rule over tables the platform owns (PBE-024).
- No new table, column or cross-backend message.

### Negative

- `storefront_open` says "you can open it", not "you opened it". The label is chosen to match.

### Follow-ups

- If the OTA backend later reports first storefront traffic through `platform-tenant-events`, change the rule of `storefront_open` in a new PADR.

## Alternatives considered

- **Store a "storefront opened" flag when the owner clicks the link in the portal.** It contradicts "computed, never stored" and is wrong for owners who open the storefront directly.
- **Let the OTA backend write a flag to a platform table.** Forbidden: the OTA backend never writes platform tables ([ADR-0003](../../../docs/mvp/adr/0003-six-components-two-nestjs-backends.md)).

## References

- [`../scope.md`](../scope.md) PF-12, [`../api-inventory.md`](../api-inventory.md) §7, [PADR-0015](0015-milestone-feature-switches.md)
