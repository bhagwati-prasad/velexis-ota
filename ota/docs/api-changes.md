# OTA API changes, part 1

This document lists the spec-first changes to the OTA OpenAPI document that the MVP needs before the code is written: the cookie session mode of the hosted storefront, the airline-card payment method, the payment account modes in the storefront configuration, the OTA admin's first-party service credential, the new error codes and, for M7, ticketless bookings (§7), a Velexis source's neutral offer ids (§8) and the customer API's supply ids and what a source Velexis supplies leaves out (§10). Part 2, [`api-changes-console-and-internal.md`](api-changes-console-and-internal.md), covers console settings, console payments, public storefront pages and assets, and internal endpoints. For each change it gives the operation ids, `x-sdk-method`, a request and response sketch, the tables and the error codes, so that an agent can edit the document without guessing.

Related: [ADR-0006](../../docs/mvp/adr/0006-contract-first-openapi.md) (workflow), [ADR-0008](../../docs/mvp/adr/0008-identity-accounts-customers-sessions.md), [ADR-0011](../../docs/mvp/adr/0011-payments-stripe-and-airline-card.md), [ADR-0018](../../docs/mvp/adr/0018-hosted-storefront-custom-domains.md), [ADR-0019](../../docs/mvp/adr/0019-vanilla-js-sdk-jsdoc.md), [`data-model.md`](data-model.md), [`scope.md`](scope.md).

## 1. Target document and workflow

- **File:** `ota/backend/openapi/velexis-ota-booking-api.openapi.yaml`, copied byte for byte from [`docs/velexis-sdk/openapi/`](../../docs/velexis-sdk/openapi/velexis-ota-booking-api.openapi.yaml) by foundation task X-006. The planning brief called it `ota-api.openapi.yaml`; [ADR-0006](../../docs/mvp/adr/0006-contract-first-openapi.md), X-006 and [`packages/README.md`](../../packages/README.md) fix the name above, and ADRs win. The copy under `docs/velexis-sdk/` stays frozen.
- **Order:** each change lands in the task that first needs it: §2 and §5 in M2 (the storefront's first POST is `flights.search`), §3 in M3, §4 in M3 (Velexis mode) and M5 (other modes), part 2 in M4.
- **Per change:** edit the YAML → `pnpm contracts:lint` → `pnpm contracts:generate` (types and `@velexis/errors`) → SDK method and JSDoc → handler → tests. New SDK methods and options are listed in `ota/sdk/docs/extensions.md`; the contract files in `docs/velexis-sdk/sdk/src/` are not edited ([ADR-0019](../../docs/mvp/adr/0019-vanilla-js-sdk-jsdoc.md)).
- **New vendor extensions** (documented in the document's `info.description`):

| Extension | On | Meaning |
|---|---|---|
| `x-edge-only: true` | operation | Only the storefront edge may call it; keys and the service key get `403 SCOPE_NOT_ALLOWED` |
| `x-internal: true` | operation, security scheme | Not for SDK users; excluded from the SDK and the public reference ([ADR-0006](../../docs/mvp/adr/0006-contract-first-openapi.md)) |
| `x-sdk-exclude: true` | operation | Public, but used as a plain URL (images, downloads), so no SDK method; the SDK parity check skips it |
| `x-milestone` | operation | `M0`…`M6` (the MVP), `M7` (the multi-supplier launch scope) and `M8` (the release after the launch), or `deferred` (route answers `501 NOT_IMPLEMENTED`); drives the route-parity allow-list |
| `x-permission` | console operation | The `StaffPermission` the operation needs, read by the scope guard |

## 2. (a) Cookie session mode for the hosted storefront

**Why.** The hosted storefront calls the API same-origin on `/api/*` through Caddy, with customer sessions in httpOnly cookies and a CSRF header, so no token is readable by JavaScript ([`decisions.md`](../../docs/mvp/decisions.md) §5, [ADR-0018](../../docs/mvp/adr/0018-hosted-storefront-custom-domains.md)). The contract only knows API keys and bearer tokens. Decisions in [OADR-0006](adr/0006-storefront-cookie-sessions-and-csrf.md).

### 2.1 Security schemes and parameters (components)

```yaml
components:
  securitySchemes:
    storefrontEdge:            # x-internal: set by Caddy, never by a browser
      type: apiKey
      in: header
      name: X-Velexis-Edge
      x-internal: true
      description: Edge credential of the hosted storefront. The tenant comes from X-Velexis-Host
        (verified storefront domain or <key>.ota.example.com); the environment from the tenant's
        storefront environment. Customer scope only.
    customerCookie:
      type: apiKey
      in: cookie
      name: __Host-vx_at
      description: Customer access token in an httpOnly cookie (edge mode only).
    bookingCookie:
      type: apiKey
      in: cookie
      name: __Host-vx_bt
      description: Guest booking tokens in an httpOnly cookie (edge mode only), up to 5 bookings.
  parameters:
    CsrfToken:
      name: X-CSRF-Token
      in: header
      required: false        # required by the CsrfGuard for edge callers on POST/PUT/PATCH/DELETE
      schema: { type: string, pattern: "^[A-Za-z0-9_-]{43}$" }
      description: Copy of the __Host-vx_csrf cookie. Required on state-changing edge requests.
  headers:
    Set-Cookie:
      description: Session, CSRF or guest cookies (edge mode only). Always HttpOnly (except
        __Host-vx_csrf), Secure, SameSite=Lax, Path=/.
      schema: { type: string }
```

`X-Velexis-Host` already exists as the parameter `StorefrontHostHeader` (for hosting keys); its description gains the edge use.

### 2.2 Operation changes

| Operations | Change |
|---|---|
| Every operation with `x-scope: customer` or `both` (63 contract operations, plus the new ones) | `security` gains `{storefrontEdge: []}`, and, where the operation accepts `customerAuth` or `bookingToken`, `{storefrontEdge: [], customerCookie: []}` and `{storefrontEdge: [], bookingCookie: []}`. State-changing ones reference `CsrfToken`. |
| `getStorefront` (`storefront.get`) | Edge mode: `Set-Cookie: __Host-vx_csrf=<random>` when the cookie is missing or malformed. `Cache-Control: private` in edge mode. |
| `signUp`, `resetPassword` | Edge mode: when a session is opened, tokens are set as `__Host-vx_at` and `__Host-vx_rt`, the CSRF cookie is rotated, and `session` is `null` in the body (`AuthSignUpResult.session` and `PasswordResetResult.session` are already nullable). |
| `signIn`, `refreshSession`, `changePassword` | Edge mode: cookies as above. Their `200` body (`AuthSessionResult`, whose `session` is required) becomes `oneOf: [AuthSessionResult, AuthSessionInfo]`, told apart by the presence of `session.accessToken`: token mode returns `AuthSessionResult` (unchanged), edge mode returns `AuthSessionInfo` (the schema of `auth.getSession`, no token fields). This changes the response type, which ADR-0006 allows only with an ADR: [OADR-0006](adr/0006-storefront-cookie-sessions-and-csrf.md) approves it before launch. |
| `refreshSession` (`auth.refresh`) | `AuthRefreshRequest.refreshToken` becomes optional; in edge mode it comes from `__Host-vx_rt` and a body token is refused (`400 INVALID_REQUEST`). |
| `signOut`, `deleteAccount` | Edge mode: `Set-Cookie` clearing `__Host-vx_at`, `__Host-vx_rt` and rotating `__Host-vx_csrf`; `AuthSignOutRequest.refreshToken` comes from the cookie. |
| `completeCheckout`, `completeCheckoutWithAirlineCard` | Edge mode, guests: the token is added to `__Host-vx_bt`; `bookingToken` and `bookingTokenExpiresAt` are `null` in the body (already nullable for customers). |
| `lookupBooking` | Edge mode: the token is added to `__Host-vx_bt`. `BookingLookupResult.bookingToken` becomes nullable and is `null` in edge mode (same OADR-0006 approval). |
| Every customer-scope operation | Edge mode: `401 TOKEN_EXPIRED` tells the SDK to call `auth.refresh` once with cookies and retry. It answers an expired access cookie and, on an operation that reads the customer (but `auth.signOut`), a refresh cookie without an access cookie (OADR-0006 point 5 as revised on 2026-10-29). |

### 2.3 Cookies

| Cookie | HttpOnly | Max-Age | Content |
|---|---|---|---|
| `__Host-vx_at` | yes | 900 s | Customer access JWT |
| `__Host-vx_rt` | yes | Remaining family lifetime (12 h, or 30 days with `rememberMe`) | Refresh token |
| `__Host-vx_csrf` | **no** | 30 days, rotated at sign-in and sign-out | 256-bit random, base64url |
| `__Host-vx_bt` | yes | 30 days | Up to 5 `bkg_<id>.<token>` entries separated by `~`, newest first |

All cookies: `Secure`, `SameSite=Lax`, `Path=/`, no `Domain` (host-only, so a session on `acme.ota.example.com` never reaches another OTA).

### 2.4 Errors and tables

- New code `CSRF_TOKEN_INVALID` (403): the header is missing, differs from the cookie, or `Origin` does not match the verified host (§6).
- Unknown or unverified `X-Velexis-Host` with a valid edge secret → `403 HOST_NOT_ALLOWED` (existing code).
- Tables: `customer_sessions`, `booking_access_tokens` (unchanged). No new tables; the CSRF value is not stored server-side.

## 3. (b) Airline-card payment method

**Why.** [`decisions.md`](../../docs/mvp/decisions.md) §2 method (b): the card goes into `formOfPayments` (CREDIT_CARD) on Flight Create Orders and the airline charges it. [ADR-0011](../../docs/mvp/adr/0011-payments-stripe-and-airline-card.md) asks for a dedicated operation that completes the checkout in one request, hosted storefront only. Backend handling in [OADR-0004](adr/0004-airline-card-data-handling.md).

### 3.1 `checkout.createPayment` and `checkout.updatePayment` (existing operations)

| Schema | Change |
|---|---|
| `PaymentCreateRequest.method` | Enum adds `airline_card`. With it, `provider` must be absent, `returnUrl` and `savePaymentMethod` are ignored. |
| `Payment.method` | Enum adds `airline_card` |
| `Payment.provider` | Enum adds `airline` |
| `PaymentNextAction.type` | Enum adds `airline_card_form`: show the card form and call `checkout.completeWithAirlineCard` |
| `Payment.clientSecret`, `providerPublicKey`, `providerPaymentId` | Always `null` for airline payments |

Behaviour of `createPayment {method: "airline_card"}`: refused unless `AIRLINE_CARD_ENABLED` and the tenant setting for the environment are on (`403 FEATURE_DISABLED`, `details.feature = "airlineCard"`) and the caller is the edge (`403 SCOPE_NOT_ALLOWED`). It sets `checkouts.pricing_mode = net`, recomputes the totals as the Amadeus total plus the Amadeus card fee for the brand when known ([OADR-0004](adr/0004-airline-card-data-handling.md) §4), cancels any other active payment of the checkout, and inserts a `payments` row (`provider = airline`, `method = airline_card`, `capture_method = automatic`, status `requires_payment_method`). No provider is called. `updatePayment {card: {brand, bin}}` re-quotes the Amadeus credit-card fee exactly as for Stripe. Choosing `card` again restores `pricing_mode = markup_rules`.

### 3.2 New operation `checkout.completeWithAirlineCard`

```yaml
/v1/checkouts/{checkoutId}/airline-card-completion:
  post:
    operationId: completeCheckoutWithAirlineCard
    x-sdk-method: checkout.completeWithAirlineCard
    x-scope: customer
    x-edge-only: true
    x-milestone: M3
    tags: [Checkout]
    security:
      - { storefrontEdge: [] }
      - { storefrontEdge: [], customerCookie: [] }
    parameters:
      - { $ref: "#/components/parameters/IdempotencyKey" }   # required
      - { $ref: "#/components/parameters/CsrfToken" }
    x-amadeus:
      - { api: FlightOffersPrice, operationId: quoteAirOffers, method: POST, path: /v1/shopping/flight-offers/pricing }
      - { api: FlightCreateOrders, operationId: createFligtOrders, method: POST, path: /v1/booking/flight-orders }
    x-tenant-tables: [checkouts, checkout_travelers, checkout_contacts, checkout_ancillaries, checkout_remarks,
      priced_offers, payments, payment_events, bookings, booking_associated_records, booking_travelers,
      booking_contacts, booking_segments, booking_ancillaries, booking_remarks, booking_tickets,
      booking_events, booking_access_tokens, storefront_settings, notifications, supplier_requests, idempotency_keys]
    requestBody:
      content:
        application/json:
          schema: { $ref: "#/components/schemas/AirlineCardCompletionRequest" }
    responses:
      "201": { content: { application/json: { schema: { $ref: "#/components/schemas/CheckoutCompletion" } } } }
```

```yaml
AirlineCardCompletionRequest:
  type: object
  additionalProperties: false
  required: [paymentId, expectedTotal, card]
  properties:
    paymentId: { type: string, pattern: "^pay_[0-9A-Za-z]{16,40}$" }   # the airline_card payment
    expectedTotal: { $ref: "#/components/schemas/Money" }               # the amount the airline will charge
    card:
      type: object
      additionalProperties: false
      required: [brand, holderName, number, expiryMonth, expiryYear, securityCode]
      x-sensitive: true             # never logged, stored, cached or queued
      properties:
        brand: { $ref: "#/components/schemas/AmadeusPaymentBrand" }      # must be in accepted brands
        holderName: { type: string, minLength: 2, maxLength: 64, pattern: "^[A-Za-z .'-]+$" }
        number: { type: string, pattern: "^[0-9]{12,19}$" }              # Luhn checked by the server
        expiryMonth: { type: integer, minimum: 1, maximum: 12 }
        expiryYear: { type: integer, minimum: 2026, maximum: 2099 }
        securityCode: { type: string, pattern: "^[0-9]{3,4}$" }
```

Mapping to Amadeus: `formOfPayments: [{ creditCard: { brand, holder: holderName (upper case), number, expiryDate: "YYYY-MM", securityCode, flightOfferIds } }]` on Flight Create Orders with `issue=true`; `paymentOperationContext.interactionCondition = ECOMMERCE`; no `threeDomainSecure`. Because tickets are issued in the same call, Flight Order Issue never carries an airline card: if such an order comes back without tickets, the ticketing job does not retry it (the card is gone); the booking goes to manual review and staff decide in the console (another form of payment, or cancel) ([OADR-0004](adr/0004-airline-card-data-handling.md)).

Response: the `201 CheckoutCompletion` of `checkout.complete` (booking normally `ticketed`, payment `captured` with `card: {brand, last4}`). The body never echoes card fields.

| Error | When |
|---|---|
| `400 VALIDATION_FAILED` | Schema, Luhn (`fieldErrors[].code = "luhn"`), expired card (`"expired"`); messages never contain the value |
| `402 PAYMENT_DECLINED` | Amadeus or the airline refused the card; the attempt is counted, the booking row is `failed` |
| `403 FEATURE_DISABLED` | Kill switch or tenant setting off for the environment |
| `403 SCOPE_NOT_ALLOWED` | Caller is not the storefront edge |
| `403 PAYMENT_ATTEMPTS_EXCEEDED` | Three attempts on this checkout already; staff alerted (new code) |
| `403 CSRF_TOKEN_INVALID` | §2.4 |
| `409 PRICE_CHANGED`, `PAYMENT_AMOUNT_MISMATCH`, `SOLD_OUT`, `CHECKOUT_ALREADY_COMPLETED`; `410 CHECKOUT_EXPIRED`; `422 CHECKOUT_INCOMPLETE`, `TRAVELER_DATA_INVALID`, `CONTACT_DATA_INVALID`, `UNPROCESSABLE` (brand not accepted) | As `checkout.complete`; the card is discarded |
| `429 RATE_LIMITED` | 5 per minute per IP, 60 per hour per tenant |
| `504 SUPPLIER_TIMEOUT` | Order may exist: `details.bookingId`; never retried with the card; reconciliation ends in a booking or manual review ([`architecture-booking.md`](architecture-booking.md) §4) |
| `502 SUPPLIER_ERROR`, `503 SUPPLIER_UNAVAILABLE` | As `checkout.complete` |

`checkout.complete` called on a checkout whose active payment is `airline_card` answers `422 UNPROCESSABLE` with `details.reason = "use_airline_card_completion"`.

## 4. (c) Payment account modes in the storefront configuration

**Why.** Stripe runs on Velexis's account by default, and later on the OTA's own account through Connect Standard or API keys ([ADR-0011](../../docs/mvp/adr/0011-payments-stripe-and-airline-card.md)). The storefront must initialise Stripe.js correctly for each mode and show who the merchant is. The airline card must appear as a method.

`StorefrontPaymentConfig` (part of `storefront.get`) changes:

| Field | Change | Value per mode |
|---|---|---|
| `accountMode` | **new**, enum `velexis`, `connect_standard`, `api_keys` | From `payment_provider_connections.account_mode` |
| `publishableKey` | description | `velexis`, `connect_standard`: Velexis's publishable key of the environment (`STRIPE_PUBLISHABLE_KEY_TEST/LIVE`); `api_keys`: the OTA's own publishable key from the connection |
| `accountId` | description | `connect_standard`: `acct_…` (Stripe.js `stripeAccount`); otherwise `null` |
| `merchantName` | **new**, string | `velexis`: "Velexis on behalf of <OTA name>" (legal text confirmed by the ADR-0011 legal follow-up); otherwise the OTA name |
| `statementDescriptor` | **new**, string or null | `velexis`: `statement_descriptor_suffix` of the connection; otherwise `null` |
| `supportedMethods` | items enum adds `airline_card` | Added **only for the storefront edge** (the completion operation is `x-edge-only`), when the airline card is enabled for the tenant and environment and `AIRLINE_CARD_ENABLED` is on; `pk_` and `sk_` callers never get it |
| `airlineCard` | **new**, object or null | Edge only, under the same conditions: `{enabled, cardBrands: StorefrontCardBrand[], chargedBy: "airline", notice}`; `notice` is the localised text "The airline charges your card. The price is the airline's price." Always `null` for key callers |

- Tables: `storefront_settings` (`accepted_card_brands`, `airline_card_enabled_test/live`), platform `payment_provider_connections` (read-only), `tenants` (name).
- Errors: none new. No active payment connection and no airline card → `payment` stays as today and checkout answers `424 PAYMENT_PROVIDER_NOT_CONFIGURED`.
- M3 implements `velexis` only; the other two values appear when the platform creates such connections in M5, with no OTA code switch ([OADR-0010](adr/0010-stripe-gateway-and-payment-webhooks.md)).
- The response differs per caller (asset URLs, `airline_card`), so the backend caches only the caller-independent part of `storefront.get` and adds the caller-specific fields on each request ([OADR-0012](adr/0012-storefront-settings-assets-and-pages.md) point 7).

## 5. (f) OTA admin first-party service credential

**Why.** The OTA admin server calls the console with a service key and a staff token, and chooses the environment per request ([ADR-0008](../../docs/mvp/adr/0008-identity-accounts-customers-sessions.md)); the contract takes the environment from the key. Decisions in [OADR-0011](adr/0011-console-access-staff-sessions-and-environments.md).

- New parameter on every `x-scope: console` operation:

```yaml
VelexisEnvironment:
  name: X-Velexis-Environment
  in: header
  required: false        # required when the service key is used, refused otherwise
  schema: { type: string, enum: [test, live] }
```

- The service key travels in `X-Api-Key` (the SDK's `secretKey`); the `apiKey` scheme description names it. It is accepted only on a direct loopback connection that did not come through Caddy (socket peer on loopback **and** no `X-Forwarded-For` or `X-Forwarded-Host`, which Caddy adds to every proxied request), only on console operations, and only with a staff token whose `tid` is the tenant (except `consoleSignIn` with `grantType = portal_token`). Sent to `api.ota.example.com` it is an unknown key (`401 INVALID_API_KEY`); sent through a storefront's `/api/*` it meets the edge header (`400 INVALID_REQUEST`) ([OADR-0009](adr/0009-caller-and-tenant-resolution.md) rule 1.2).
- The existing `CustomerEndUserIp` (`X-Velexis-End-User-IP`) and `CustomerEndUserAgent` (`X-Velexis-End-User-Agent`) header parameters are added to every console operation. With the service key they are **required** (a missing or malformed IP answers `400 VALIDATION_FAILED`): the OTA admin sends the staff member's address (the right-most `X-Forwarded-For` entry Caddy gave it) and user agent, and the backend uses them for the `console.auth.signIn` throttle (10 per minute per end-user IP), the lockout and `staff_actions`. For secret keys they keep the contract's meaning; other callers' values are ignored.
- Errors: `403 ENVIRONMENT_NOT_ALLOWED` (new): `live` asked while the tenant is not live, or by a test-only role; `400 VALIDATION_FAILED` when the header is missing with the service key.
- `ConsoleStaffSession` gains `environments: ["test"] | ["test", "live"]`, so the OTA admin can show the switch; `ConsoleStaffProfile` (`console.auth.me`) gains the same field, read on every call (OBE-059).

## 6. Error catalogue additions

Added to `x-error-catalogue` (and so to `@velexis/errors`) in the task that first throws them.

| Code | Status | Description | Thrown by |
|---|---|---|---|
| `CSRF_TOKEN_INVALID` | 403 | The CSRF header is missing or does not match the cookie, or the Origin is not the storefront host. | `CsrfGuard` (M2) |
| `PAYMENT_ATTEMPTS_EXCEEDED` | 403 | Too many airline-card attempts on this checkout; start a new checkout or use another method. | Airline-card route (M3) |
| `ENVIRONMENT_NOT_ALLOWED` | 403 | The requested environment is not available to this tenant or role. | Service-key console calls (M4) |
| `TEMPLATE_INVALID` | 422 | The notification template does not compile or uses a variable that is not allowed (`details.errors`). | Console settings (M4) |
| `ASSET_INVALID` | 422 | The uploaded file has a type, size or dimensions that are not allowed (`details.reason`). | Console settings (M4) |
| `NOT_IMPLEMENTED` | 501 | The operation is part of the contract but not available yet (`details.milestone`). | Route-parity allow-list (M2) |
| `CHECKOUT_BEING_COMPLETED` | 409 | The checkout is being completed: its booking (`details.bookingId`) is pending while the order is created or looked for; nothing of the checkout can change until it is decided. | The checkout set steps, `checkout.createPayment`, `checkout.updatePayment` (M3, FIX-W22) |
| `MFA_REQUIRED` | 403 | The OTA is live and the portal account has no multi-factor authentication ([PADR-0008](../../platform/docs/adr/0008-email-verification-and-mfa-policy.md)); the platform document's code of the same name and status. | `console.auth.signIn`, a portal token whose `mfa` flag is not true for a live OTA (M4, FIX-W23-STAFF) |


## 7. (M7) Ticketless bookings: `BookingTicketing.ticketless` and `booking.confirmed_ticketless` (OBE-186)

**Why.** Some content is complete without e-ticket numbers: the traveller checks in with the airline's own reference ([OADR-0020](adr/0020-suppliers-paid-from-a-balance.md) item 12, in the part accepted with the owner's go for wave 81 on 2026-12-03; the multi-supplier plan §4.11, plan key OS-20). No booking is ticketless before OBE-181, which records such orders.

- `BookingTicketing.ticketless` (optional boolean, response only): true for a booking whose status is `ticketed` and that has no e-ticket in `tickets`; absent otherwise, never `false`. Its `ticketing.message` then says that the airline issues no e-ticket and names the airline's reference (the main record locator; for a source Velexis supplies the airline's own, never the supplier's). bookings.getTicketingStatus's `message` says the same without the reference.
- The descriptions of `BookingStatus` (`ticketed`), `Booking.tickets`, `Booking.documents` and `listBookingDocuments` say that such a booking has no e-ticket and no e-ticket receipt, and that its itinerary shows the airline's reference and no ticket number.
- `NotificationTemplateKey` gains `booking.confirmed_ticketless` (traveller, after `booking.updated`): the step that makes a booking `ticketed` without writing an e-ticket queues it once (dedupe key `booking.confirmed_ticketless:<bkg_…>`) in place of `booking.ticketed`. Its variables are the booking variables; it lists no ticket and attaches nothing ([OADR-0013](adr/0013-notifications-and-booking-documents.md) point 4, its note of 2026-12-03).
- Tables: none changed (no migration); a tenant without a row of the key uses the code default (OADR-0013 point 3). Errors: none added.
- SDK: [`extensions.md`](../sdk/docs/extensions.md) §4; types and methods unchanged, a minor version (Annex A rule 4.1).

The words of this section are Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the owner may change them. 2026-12-08: accepted with the owner's go for wave 82.

## 8. (M7) A Velexis source's neutral offer ids: `flightOfferId` of `BookingSegment`, `BookingFareRule` and `BookingRecordLocator` (OBE-217)

**Why.** For a Velexis source no answer shows the supplier's own offer reference ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 18 and Annex A rule 1.1). The record step stores each segment's offer as the supplier names it: for Amadeus the offer's id inside the order, for another supplier its whole offer reference (for PKFare the price reference of OBE-161). OBE-157's walk found it in `BookingSegment.flightOfferId` on the stub source. Annex A rule 3.5 (Proposed (lead); accepted with the owner's go for wave 82 on 2026-12-08, ADR-0030 item 26) approves the changed meaning.

- `BookingSegment.flightOfferId`, `BookingFareRule.flightOfferId` and `BookingRecordLocator.flightOfferId` (types unchanged) quote rule 3.5: the flight offer's id inside the order; for a Velexis source, the position of the offer in the order (`"1"`, `"2"`, … in the order of the booking's segments), never the supplier's own offer reference. An OTA's own source answers the stored id, as before.
- `BookingRecordLocator.flightOfferId` is `null` when the record names no offer, and for a Velexis source also when it names an offer that is not in the order. `BookingFareRule.flightOfferId` numbers an offer that no segment of the booking names after those that one names (the member is required).
- Where: every customer answer that carries a `Booking` (`completeCheckout`'s `CheckoutCompletion`, bookings.get, `cancelBooking`'s `CancellationResult`), `BookingFareRules` (bookings.getFareRules and `Booking.fareRules`) and `CancellationQuote.conditions`. Console answers are unchanged: whether the console answers the neutral value too is the owner's question. 2026-12-12: the owner's answer 7 of 2026-12-11 settled it (yes); since FIX-W84-CONSOLE console answers carry the neutral value too, an OTA's own source the stored id (no contract change; [part 2](api-changes-console-and-internal.md) §11).
- Not changed: `BookingFareRules.amadeus[].flightOfferId` (left out for a Velexis source since OBE-150) and `BookingAncillaryOption.amadeus.flightOfferId` (inside the `amadeus` mapping that OBE-185 empties); `BookingSegment.id` and the segment ids other members name (OBE-217's check: the Amadeus adapter and the test fake number the segments inside the order, and no other adapter reads orders yet).
- Tables: none changed; `booking_segments.amadeus_flight_offer_id` keeps the supplier's value. Errors: none added.
- SDK: types and methods unchanged; SDK-021 carries the change-log line.

The words of this section are Proposed (lead), made after the owner's go for wave 82 and named in the wave's report, where the owner may change them. 2026-12-09: accepted with the owner's go for wave 83.

## 9. (M7) A source's payment methods, offers the OTA cannot book, actions a source does not offer, and console scope of a Velexis source (OBE-155, OBE-144, OBE-156, OBE-152)

**Why.** The capabilities a source declares decide what a checkout and a booking offer ([OADR-0019](adr/0019-supplier-ingestion-engine-and-adapters.md) items 8 and 9, [OADR-0020](adr/0020-suppliers-paid-from-a-balance.md) items 4 and 11), the OTA's ticketing policy applies by the source's ticketing capability (OADR-0019 open question 2, confirmed by the owner on 2026-12-09; [OADR-0008](adr/0008-ticketing-policy.md)), and console scope shows no verbatim supplier detail of a Velexis source ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 18 and Annex A rule 1.1). Built in wave 83, merged 2026-12-09 and 2026-12-10.

- `Checkout.paymentMethods` (optional array, response only, in the values of `StorefrontPaymentConfig.supportedMethods`): the methods `storefront.get` answers the same caller, cut by the `paymentMethods` row of the priced offer's source (`airline_card` needs the airline card, every other method a payment the OTA collects); empty when no method is left, absent means fall back to `storefront.get`. `checkout.createPayment` answers a method outside the list `403 FEATURE_DISABLED` with `details.feature` the method, after the refusals of the method itself and before the card-fee quote, the payment row and any provider or supplier call (OBE-155; the member's name stays a proposal under plan A27, which the owner's go for wave 75 accepted as the rule that a new member's name is a proposal).
- `checkout.complete` answers `422 UNPROCESSABLE` with `details.reason = "offer_not_bookable"` for a checkout whose offer the OTA cannot book (today: an OTA on `manual_review` and a source paid from a supplier balance), before the claim and any supplier or Stripe call: no booking, the payment unchanged, the checkout as it was. Such a source is also left out of a search (its source row skipped with `ticketing_policy`), so the refusal guards a checkout opened before (OBE-144).
- `BookingAllowedActions.reasons` and `ConsoleBookingActions.reasons` gain the value `not_supported` (the source cannot do the action, by what it declares; it names no supplier): `canRefresh` for a source that cannot read its orders, `canAddAncillaries` for one that sells no extras after booking, and in console scope where `no_amadeus_order` was answered for a missing capability. `canCancel` is also false with `pending` while a ticketing request of the booking's source is in flight; a source that cancels only by request does not make it false (OBE-156; request-only cancel kept by the owner's answer 5 of 2026-12-10).
- Console scope of a source Velexis supplies: no verbatim offer or order, no diagnostics, no supplier warning, no office, no automated-process entry and no call log in the console's search, offer, priced offer, booking list and booking answers; `console.bookings.retrieve` answers `409 BOOKING_NOT_MODIFIABLE` with `details.reason` `not_supported` before any supplier call; `netPrice`, `net` and its parts describe the OTA's cost price, which for a Velexis source is the price Velexis sets for the OTA (OBE-152). An OTA's own source answers as before.
- Tables: none changed (no migration). Errors: none added (`FEATURE_DISABLED`, `UNPROCESSABLE` and `BOOKING_NOT_MODIFIABLE` are in the catalogue).
- SDK: [`extensions.md`](../sdk/docs/extensions.md) §4 (`paymentMethods`, `not_supported`); types and methods unchanged, a minor version (Annex A rule 4.1); SDK-021 keeps the change-log lines.

The words of this section are Proposed (lead), made after the owner's go for wave 83 and named in the wave's report, where the owner may change them. 2026-12-10: accepted with the owner's go for wave 84.

## 10. (M7) Supply ids and what a source Velexis supplies leaves out: the customer API (OBE-148 to OBE-156)

**Why.** An OTA sells from supply sources, Velexis's or its own; offers and bookings carry the id of their source, and for a source Velexis supplies no answer names the supplier ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 3, 6, 9, 11, 17 and 18 and its [Annex A](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md#annex-a-contract-rules); the [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.7 and §4.8). Phase G built it in nine tasks, merged in waves 78 to 83. This section lists every change they made to the customer API, each with its task; the change-log rows of [`../backend/openapi/README.md`](../backend/openapi/README.md) §6 hold the detail, and §9 above describes the wave-83 changes. The console's changes are part 2 §11 ([`api-changes-console-and-internal.md`](api-changes-console-and-internal.md#11-m7-supply-ids-and-what-a-source-velexis-supplies-leaves-out-the-console-obe-148-to-obe-156)). An OTA's own source answers as before in every row.

| Change | Schemas, members and operations | Kind | Task |
|---|---|---|---|
| The supply id | `supplyId` (optional, `^sup_[0-9A-HJKMNP-TV-Z]{16}$`) on `FlightOffer`, `PricedOffer`, `Booking` and `BookingSummary`: the id the row was written with, so a row written before a rotation keeps its old id, which still names its source; absent for a row stored without one | additive | OBE-148 |
| The `amadeus` members of a source Velexis supplies | `FlightOffer.amadeus`, `PricedOffer.amadeus` and `BookingFareRules.amadeus` left out, `Booking.amadeus` `null`; `Ticket.amadeus` never answered in customer scope | descriptions only; a changed meaning for a source Velexis supplies (item 18) | OBE-150 |
| The search echo | `FlightSearchCriteria.amadeusQuery` and `amadeusBody` `null` when such a source took part in the search (in both scopes); `amadeusOperationId` mirrors `mode` (`getFlightOffers` for `simple`, `searchFlightOffers` for `advanced`) | descriptions only (item 18) | OBE-150 |
| The supplier's warnings | none in the `warnings` of `FlightSearch`, `UpsellResult`, `PricedOffer`, `AncillaryCatalogue` and `FareRuleSet` for such a source; none of the supplier's in those of `CheckoutCompletion`, `Booking` and `CancellationQuote`, where Velexis's own stay | descriptions only (item 18) | OBE-150 |
| Neutral error texts | the descriptions and examples of the ten codes that named Amadeus (`SUPPLIER_NOT_CONFIGURED`, `SUPPLIER_ERROR`, `SUPPLIER_REJECTED`, `SUPPLIER_UNAVAILABLE`, `SUPPLIER_TIMEOUT`, `TICKETING_FAILED`, `VERSION_CONFLICT`, `CONTACT_DATA_INVALID`, `OFFICE_NOT_ALLOWED`, `ORDER_ALREADY_IMPORTED`) say "the supplier"; `SupplierIssue`: `error.supplier` for an OTA's own source only, so no customer answer holds it; codes and statuses unchanged | texts (additive, plan row A27); for `SupplierIssue` a changed meaning (item 18) | OBE-151 |
| The content type in `source` | the new schema `FlightOfferSource` (the five values of `AmadeusFlightOfferSource` and the new `LCC` and `OTHER`), referenced by `FlightOffer.source`, `PricingRuleScope.sources` and `FeeRuleScope.sources`, whose descriptions quote Annex A rule 3.1; a source Velexis supplies answers `GDS`, `NDC`, `LCC` or `OTHER` only; `FlightSearchAdvancedQuery.sources` and the `Amadeus*` schemas keep `AmadeusFlightOfferSource` | new values (additive) and a changed meaning (item 17, rule 3.1) | OBE-153 |
| The record locators | `BookingRecordLocator.kind` (optional, `airline` or `supplier`) on every record of `Booking.recordLocators`; for a source Velexis supplies the list holds the airline's references only, and `Booking.recordLocator` and `BookingSummary.recordLocator` quote Annex A rule 3.3 (the airline's own reference, or `null` while the airline has given none) | a new member (additive) and a changed meaning (item 17, rule 3.3) | OBE-154 |
| A checkout's payment methods | `Checkout.paymentMethods` (optional); `checkout.createPayment` answers a method outside it `403 FEATURE_DISABLED` with `details.feature` the method (§9) | additive; a refusal under an existing code | OBE-155 |
| Actions a source does not offer | the value `not_supported` of `BookingAllowedActions.reasons` (`canRefresh`, `canAddAncillaries`); `canCancel` false with `pending` while a ticketing request of the booking's source is in flight (§9) | a new value of a response enumeration (additive) | OBE-156 |
| Console scope only | the PNR lookup and raw offers refused without an own Amadeus connection, `ConsoleTenant.supplier`, `supplierTools` and the supplier log (OBE-149); the console's members `null` or empty, the refused order read and the OTA's cost price (OBE-152): part 2 §11. The customer's `403 SCOPE_NOT_ALLOWED` and the `422` for raw offers stay | none in customer scope | OBE-149, OBE-152 |

- Not among the nine, and described above: OBE-186's `ticketless` (§7), OBE-217's neutral offer ids (§8) and OBE-144's `offer_not_bookable` (§9).
- Tables: none changed by this section (the tasks' own migrations are named in their change-log rows). Errors: none added.
- SDK: [`extensions.md`](../sdk/docs/extensions.md) §4 has a row for every added member and value, and the CHANGELOG's section 1.1.0 lists the added members and values and the changed meanings ([`../sdk/CHANGELOG.md`](../sdk/CHANGELOG.md), [README §9](../sdk/README.md#9-versioning-publishing-and-what-is-deferred)); the SDK's types follow the generated ones and its methods do not change. The integrators' chapter is [`build-your-own-frontend.md`](../frontend/docs/build-your-own-frontend.md) §14.

The words of this section are Proposed (lead), made after the owner's go for wave 84 and named in the wave's report, where the owner may change them (SDK-021). 2026-12-13: accepted with the owner's go for wave 85.

## 11. (M7) The neutral extras list `extras` with `ExtraOption` (OBE-185)

**Why.** An extras option of today's four lists carries a required `amadeus` mapping, which a client of a source Velexis supplies must not see ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 17, proposed, and Annex A rule 3.4; [OADR-0019](adr/0019-supplier-ingestion-engine-and-adapters.md) item 6). The neutral list holds the options of every supplier and names none. Paid bags after ticketing stay later ([OADR-0020](adr/0020-suppliers-paid-from-a-balance.md) question 2, answered "later, in M8" by the owner): `bookings.getAncillaries` and `bookings.addAncillaries` stay deferred until OBE-213. Built in wave 84.

- `ExtraOption` (new schema, no `amadeus` member): `id` (the same `anc_` id as the option of today's lists), `kind` (`bag`, `seat`, `other`), `bagType` (`checked`, `cabin`, `null` for a seat or another service), `label`, `descriptions` (optional), `offerId`, `travelerIds`, `segmentIds`, `price` (`null` until the airline prices a seat), `netPrice` (console scope only: the OTA's cost price, which for a Velexis source is the price Velexis sets for the OTA), `maxQuantity` (how many bags the option holds; 1 for other kinds) and `requiresSeatNumber`.
- `AncillaryCatalogue.extras` (optional array of `ExtraOption`): flights.getAncillaries and a priced offer's `ancillaryCatalogue` answer every option of the four lists again, under the same id, checked bags first, then cabin bags, the other services and the seats.
- The changed meaning of today's lists (`checkedBags`, `cabinBags`, `otherServices`, `seats`, and `BookingAncillaryOptions.options`, which no handler answers before OBE-213), in Annex A rule 3.4's words: "For a Velexis source this list is empty, `AncillaryCatalogue.seatsSupported` is false, and the options are in the neutral list `extras` of the same object." An OTA's own source keeps them as before, with the same options in `extras`. The lists stay required; a priced offer's `ancillaries` availability is unchanged.
- `BookingAncillaryOptions.extras` (optional array of `ExtraOption`): in the contract; no handler fills it before OBE-213 (bookings.getAncillaries answers `501 NOT_IMPLEMENTED`).
- `checkout.setAncillaries`: a selection's `optionId` may be the `id` of an `ExtraOption` (the same id as today's option); today's requests keep working.
- Tables: none changed (no migration). Errors: none added.
- SDK: [`extensions.md`](../sdk/docs/extensions.md) §4 and the change log's section `1.1.0 (unreleased)`; methods unchanged, a minor version (Annex A rule 4.1 for the additions, rule 4.2 for the changed meaning of today's lists).

The member names `bagType`, `offerId`, `descriptions`, `netPrice`, `maxQuantity` and `requiresSeatNumber`, the order of `extras`, and the same id in both lists are Proposed (lead), made after the owner's go for wave 84 and named in the wave's report, where the owner may change them. 2026-12-13: accepted with the owner's go for wave 85.

## 12. (M7) An open `SupplierIssue.provider` and the text member `providerCode` (OBE-188)

**Why.** An OTA may sell from accounts of its own at other suppliers than Amadeus ([ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 3), and another supplier's error codes need not be integers. The error envelope's `error.supplier` then names that supplier, for an OTA's own source only (items 6 and 18; the multi-supplier plan §4.7 and §4.8, plan key OS-22). An OTA's own PKFare account moves to M8 (item 30), so in this milestone only an OTA's own Amadeus source attaches an issue. Built in wave 92.

- `SupplierIssue.provider` (required string): loses its closed list of one value (`amadeus`). It names the supplier of the OTA's own account whose error this is, `amadeus` today, and new values may appear in a later release; a client treats a value it does not know as opaque (**Enumerations** in the document's `info.description`).
- `SupplierIssue.providerCode` (optional string, response only): the supplier's own code of the error as text, for a supplier whose codes are not integers. `code` (an integer, Amadeus's canned-message code), the other members and the schema's own description are unchanged.
- Unchanged: OBE-151's rule (§10, the row "Neutral error texts"). `error.supplier` is attached for a call on an OTA's own source only and shown in console scope only, so no customer answer holds it and no answer for a source Velexis supplies holds it in either scope; the PKFare adapter attaches none. An Amadeus error answers as before.
- `@velexis/errors`: `toErrorEnvelope` copies `provider` as given and `providerCode` when it is a string, and leaves `error.supplier` out when `provider` is not a string.
- Tables: none changed (no migration). Errors: none added. Operations: none changed.
- SDK: [`extensions.md`](../sdk/docs/extensions.md) §4; the types follow the generated ones and the methods do not change, a minor version (Annex A rule 4.1: "A new response property or a new value of a response enumeration, also one that opens a closed enumeration such as `SupplierIssue.provider`, is a minor SDK version, since the contract test does not reject it"). The change log's line in `1.1.0 (unreleased)` is the lead's records step.

The words of this section are Proposed (lead), made after the owner's go for wave 92 and named in the wave's report, where the owner may change them. 2026-12-23: accepted with the owner's go for wave 93.
