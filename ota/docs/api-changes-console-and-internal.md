# OTA API changes, part 2: console and internal

This document is part 2 of the spec-first changes to the OTA OpenAPI document. It adds what the OTA admin needs in M4 and the contract does not have: console settings for markup rules, fee rules, storefront settings (branding, theme, content pages, assets) and notification templates, plus console payments (list, capture, refund), and for M5 the platform's billing notice in the console session (§3.1). It also adds the public storefront pages and assets the hosted storefront reads, and documents the internal endpoints (health, Stripe webhooks, signed file downloads). For each change it gives the operation ids, `x-sdk-method`, request and response sketches, tables and error codes. The workflow, vendor extensions and new error codes are in [part 1](api-changes.md).

Related: [`scope.md`](scope.md), [`data-model.md`](data-model.md), [OADR-0005](adr/0005-markup-and-fee-engine.md) (markups and fees), [OADR-0012](adr/0012-storefront-settings-assets-and-pages.md) (settings, assets, pages), [OADR-0013](adr/0013-notifications-and-booking-documents.md) (templates), [OADR-0010](adr/0010-stripe-gateway-and-payment-webhooks.md) (payments), [`flows/console-operations.md`](flows/console-operations.md).

## 1. Permissions

`StaffPermission` gains five values. The platform accepts them in key scopes without a change ([PADR-0005](../../platform/docs/adr/0005-api-key-format-and-hashing.md) rule 6). Role mapping is in [`scope.md`](scope.md) §1.3; the `StaffPermission` description is updated with it.

| New value | Allows |
|---|---|
| `settings:read` | Read markup and fee rules, storefront settings, pages, assets, templates |
| `settings:write` | Change them |
| `payments:read` | List and read payments with their events and refunds |
| `payments:capture` | Capture an authorised Stripe payment |
| `payments:refund` | Refund a captured Stripe payment |

Every console operation below carries `x-scope: console`, `x-permission`, the `VelexisEnvironment` header of part 1 §5, writes a `staff_actions` row when it changes something, when it is refused, or when it is a read that returns personal data of one person or a supplier record (viewing a customer, the PNR lookup, the order retrieve, the raw Amadeus reads; any other successful read writes none, [OADR-0011](adr/0011-console-access-staff-sessions-and-environments.md) point 8 as decided on 2026-10-21), and uses the common console errors: `401 UNAUTHENTICATED` / `TOKEN_EXPIRED`, `403 FORBIDDEN` (`details.requiredPermission`), `403 SCOPE_NOT_ALLOWED`, `403 TENANT_SUSPENDED`, `404 NOT_FOUND`, `429 RATE_LIMITED`. Updates take `If-Match` (`412 PRECONDITION_FAILED`) and return `ETag`. Settings changes are environment-independent (one settings row per tenant), so `X-Velexis-Environment` only selects which test/live data a response shows, where it matters.

## 2. (d) Console settings

### 2.1 Markup rules (`markup_rules`)

| operationId | Method and path | `x-sdk-method` | Permission |
|---|---|---|---|
| `consoleListMarkupRules` | `GET /v1/console/settings/markup-rules` | `console.settings.markupRules.list` | `settings:read` |
| `consoleCreateMarkupRule` | `POST /v1/console/settings/markup-rules` | `console.settings.markupRules.create` | `settings:write` |
| `consoleGetMarkupRule` | `GET /v1/console/settings/markup-rules/{markupRuleId}` | `console.settings.markupRules.get` | `settings:read` |
| `consoleUpdateMarkupRule` | `PATCH /v1/console/settings/markup-rules/{markupRuleId}` | `console.settings.markupRules.update` | `settings:write` |
| `consoleDeleteMarkupRule` | `DELETE /v1/console/settings/markup-rules/{markupRuleId}` | `console.settings.markupRules.delete` | `settings:write` |

```yaml
MarkupRule:            # one row of markup_rules, camelCase
  required: [id, name, scope, calculation, appliesPer, priority, stackable, isDefault, isActive, version, createdAt, updatedAt]
  properties:
    id: { pattern: "^mkr_[0-9A-Za-z]{16,40}$" }
    name: string, description: string|null
    scope: { $ref: PricingRuleScope }        # {origins, destinations, originCountries, destinationCountries,
                                             #  carriers, cabins, travelerTypes, tripTypes, sources, channels, minNet, maxNet}
    calculation: [percentage, fixed, percentage_plus_fixed]
    percentage: decimal string|null          # "5.0000" = 5 %, -100..1000
    fixed: Money|null                        # amount + currency (fixed_amount, fixed_currency)
    appliesPer: [booking, traveler, segment]
    min: Money|null, max: Money|null
    priority: integer, stackable: boolean, isDefault: boolean, isActive: boolean
    activeFrom: date-time|null, activeUntil: date-time|null
MarkupRuleInput:       # create: name, scope, calculation and its values required; update: any subset
```

List: `?active=true|false`, ordered by `priority, id`, cursor pagination. Note (2026-11-23, KI-023, approved by the owner; FIX-W70-CONSOLE): markup rules also take `?isDefault=true|false` (only the seeded default rule, or every other rule; with `active` both filters apply), so `isDefault=true&limit=1` reads the default rule however many rules come before it and an empty page means the OTA has none; a cursor is bound to both filters. Rules: the default rule (`isDefault`) cannot be deleted or have its scope narrowed (`409 CONFLICT`, `details.reason = "default_rule"`), and since 2026-10-30 (lead decision (2e), FIX-W34-OTA; [OADR-0005](adr/0005-markup-and-fee-engine.md) point 3 revised) an update that sets `isActive: false`, an `activeFrom` or `activeUntil` other than `null`, or a `priority` other than 1000 is the same `409`: it always matches; deleting a rule keeps history (bookings and priced offers keep amounts, `markup_rule_id` becomes `NULL`). Changes apply to the next search; cached offers keep their prices until they expire ([OADR-0005](adr/0005-markup-and-fee-engine.md)). Errors: `400 VALIDATION_FAILED`, `409 CONFLICT`, `412`.

- *Note (2026-11-21, lead decision (37c), approved by the owner; FIX-W68-CARDTEXT):* a rule's `description` (the admin's "Notes for staff") never holds a card number: one answers `400 VALIDATION_FAILED` with the field code `card_data` at `/description`, before anything is stored, as the console's other free text since FIX-W67-KI001; a rule's `name` and a fee rule's `label` are settings content and stay unchecked. The console's booking tags (`/tags/<index>` of the import, create and patch) are refused the same way.

### 2.2 Fee rules (`fee_rules`)

Same five operations under `/v1/console/settings/fee-rules[/{feeRuleId}]`, operation ids `consoleListFeeRules`, `consoleCreateFeeRule`, `consoleGetFeeRule`, `consoleUpdateFeeRule`, `consoleDeleteFeeRule`, SDK `console.settings.feeRules.{list,create,get,update,delete}`.

```yaml
FeeRule:
  properties: id (fee_…), name, label, feeType [booking_service, payment_card, ticketing, change, cancellation, ancillary_service],
    scope (PricingRuleScope + cardBrands), calculation, percentage (0..100), fixed (Money), appliesPer,
    min, max, refundable, priority, isActive, activeFrom, activeUntil, version, createdAt, updatedAt
```

MVP rule: `change` fees are stored but unused (no exchanges in the MVP); `cancellation` fees feed `bookings.quoteCancellation`. Errors as 2.1.

### 2.3 Storefront settings (`storefront_settings`)

| operationId | Method and path | `x-sdk-method` | Permission |
|---|---|---|---|
| `consoleGetStorefrontSettings` | `GET /v1/console/settings/storefront` | `console.settings.storefront.get` | `settings:read` |
| `consoleUpdateStorefrontSettings` | `PATCH /v1/console/settings/storefront` | `console.settings.storefront.update` | `settings:write` |

```yaml
StorefrontSettings:
  properties:
    brand: { name, legalName, timeZone }
    branding:
      logoAssetId, logoDarkAssetId, logoSquareAssetId, faviconAssetId     # ast_… ids from §2.5
      colors: { primary, secondary, accent, background, text }            # #RRGGBB
      fonts: { heading, body }                                            # from a bundled font list
      cornerRadius: [none, small, medium, large]
    locales: { default, supported[] }            # MVP UI is English; content may be localised
    currencies: { default, supported[] }
    markets: { default, list: StorefrontMarket[] }
    features: { guestCheckout, customerAccounts, ancillaries, brandedFareUpsell, selfServiceCancellation }
    policies:
      ticketingPolicy: [issue_after_payment, issue_at_booking, manual_review]
      paymentTiming: [authorize_before_booking]     # capture_before_booking and pay_later refused in the MVP
      require3ds: boolean, acceptedCardBrands: AmadeusPaymentBrand[]
      requireEmailVerification: boolean
      offerTtlMinutes: 5..240, checkoutTtlMinutes: 5..1440
    airlineCard: { enabledTest: boolean, enabledLive: boolean, liveAvailable: boolean (read-only) }   # live turned on only after the M6 review
    legal: { termsVersion, privacyVersion, links: [{kind, label, url | pageSlug}] }
    support: { email, phone, hours, helpCenterUrl, emergencyPhone }
    seo: { titleTemplate, defaultTitle, defaultDescription, ogImageAssetId, robots }
    consent: { regime, bannerRequired, policyVersion, categories[] }
    operations: { opsAlertEmail, bookingQueue: { number, category } }
    search: { maxResults: 1..250 | null }       # since OBE-098; optional in the schema, always answered
    version: integer, updatedAt: date-time
```

- Validation: currencies against `reference.currencies`; `supported` lists contain the default; a font outside the bundled list, or an asset id of the wrong kind, is `422 UNPROCESSABLE`. `airlineCard.enabledLive = true` is refused (`403 FEATURE_DISABLED`) while `AIRLINE_CARD_ENABLED` is off. Since 2026-10-30 (lead decision (2e) of the second batch, FIX-W35-OTA) only a save that turns it on, from a stored `false` to `true`, is refused: a save that keeps a stored `true` or sends `false` passes, so an OTA whose live airline card was on when the switch went off can still save its other sections and turn it off. The answer of get and update carries the read-only `airlineCard.liveAvailable`, the switch itself (lead decision (2d), FIX-W35-OTA; a value sent is ignored), so the OTA admin offers the live box only while it is true. Turning on the airline card while active markup or fee rules exist returns a `warnings[]` entry: airline-card bookings are sold at the airline's price ([OADR-0004](adr/0004-airline-card-data-handling.md)).
- Effect: bumps `version`, deletes the `storefront.get` caches of both environments; the hosted storefront sees the change within 5 minutes (its `sessionStorage` cache).
- Offers per search (`search`, OBE-098, lead decision (15j) of 2026-11-11): `search.maxResults` is the most offers a customer-scope `flights.search` of the storefront (the hosted storefront and API keys) asks Amadeus for, and what it asks for when it names none (`max` of SIMPLE mode, `searchCriteria.maxFlightOffers` of ADVANCED mode): a whole number from 1 to 250, or `null` for the API's default, 150 (`DEFAULT_OFFERS_PER_SEARCH`; [performance.md](performance.md) §5). Console-scope searches stay bounded by 250. It is stored in `storefront_settings.search_defaults`: an update writes `maxResults` keeping the object's other keys (`nonStop`, `cabin`, `sources`), and `null` removes the key; a stored value that is not a whole number from 1 to 250 is answered as `null`, as the searches read it (`parseSearchDefaults`). A value outside 1–250 fails the schema (`400 VALIDATION_FAILED`, `path` `/search/maxResults`). The searches read the row itself, so the storefront's next search uses a saved value. `search` is not in `StorefrontSettings`' `required` list, so the OTA admin's typed fixtures stay valid; the OTA admin edits it from OAD-021.
- Errors: `400`, `412`, `422 UNPROCESSABLE`, `403 FEATURE_DISABLED`.

### 2.4 Content pages (`storefront_pages`, new table)

| operationId | Method and path | `x-sdk-method` | Permission |
|---|---|---|---|
| `consoleListStorefrontPages` | `GET /v1/console/settings/pages` | `console.settings.pages.list` | `settings:read` |
| `consoleCreateStorefrontPage` | `POST /v1/console/settings/pages` | `console.settings.pages.create` | `settings:write` |
| `consoleGetStorefrontPage` | `GET /v1/console/settings/pages/{pageId}` | `console.settings.pages.get` | `settings:read` |
| `consoleUpdateStorefrontPage` | `PATCH /v1/console/settings/pages/{pageId}` | `console.settings.pages.update` | `settings:write` |
| `consoleDeleteStorefrontPage` | `DELETE /v1/console/settings/pages/{pageId}` | `console.settings.pages.delete` | `settings:write` |

```yaml
StorefrontPage:
  properties: id (stp_…), slug (^[a-z0-9]+(-[a-z0-9]+)*$), locale, kind [content, terms, privacy, cookies,
    refund_policy, imprint, faq, about], title (≤ 120), bodyMarkdown (≤ 50 000 chars), isPublished,
    showInFooter, sortOrder, publishedAt, version, createdAt, updatedAt
```

The body is a **Markdown subset**: headings 2–4, paragraphs, bold, italic, bullet and numbered lists, links (`https:`, `mailto:`, `tel:` and relative `/p/<slug>`), and images that reference a `page_image` asset. Anything else (HTML, tables, code, other schemes) is refused with `422 UNPROCESSABLE` and `details.line`. One page per `(slug, locale)` (`409 CONFLICT`). A page referenced by `legal.links` cannot be deleted (`409 CONFLICT`).

Since OBE-072 (2026-10-30): one parser in the backend (`ota/backend/src/storefront/markdown-subset.parser.ts`) checks a body on save and builds storefront.getPage's blocks; besides the refusals of StorefrontPageMarkdown it refuses `+ ` bullets and `1) ` numbers (write `- ` or `1. `), setext headings (`===` or `---` under text), empty headings and items, link titles, links without text and control characters, always with the line they start on, and nests bold, italic and links at most 8 deep. Unmatched `*`, `_` and brackets stay text, as do entities such as `&amp;` (never decoded). A title is stored trimmed (a blank one, or one with a control character, is `400 VALIDATION_FAILED` at `/title`), the locale as the settings write it. The checks of create run in the order of its description: locale, Markdown, images. Since FIX-W35-OTA (lead decision (2c) of 2026-10-30, second batch; [OADR-0012](adr/0012-storefront-settings-assets-and-pages.md) revision of that day) these stricter checks are named in the OpenAPI descriptions of `StorefrontPageMarkdown`, the page titles, `consoleCreateStorefrontPage` and `consoleUpdateStorefrontPage` (descriptions only), and the pages cache key below is confirmed.

### 2.5 Storefront assets (`storefront_assets`, new table)

| operationId | Method and path | `x-sdk-method` | Permission |
|---|---|---|---|
| `consoleListStorefrontAssets` | `GET /v1/console/settings/assets` | `console.settings.assets.list` | `settings:read` |
| `consoleUploadStorefrontAsset` | `POST /v1/console/settings/assets` (`multipart/form-data`: `file`, `kind`) | `console.settings.assets.upload` | `settings:write` |
| `consoleDeleteStorefrontAsset` | `DELETE /v1/console/settings/assets/{assetId}` | `console.settings.assets.delete` | `settings:write` |

`StorefrontAsset`: `id` (`ast_…`), `kind` (`logo`, `logo_dark`, `logo_square`, `favicon`, `og_image`, `page_image`), `contentType` (`image/png`, `image/jpeg`, `image/webp`; `image/x-icon` for favicons only), `sizeBytes` (≤ 1 MB), `width`, `height`, `fileName`, `url` (public, §4.2), `createdAt`. **No SVG** and no CSS uploads. The server sniffs the type from the magic bytes and reads the dimensions from the file header (logos ≤ 2000 × 2000). It does not re-encode images (no image library in the stack), so the admin tells staff that file metadata is kept; files are served with `nosniff` and `Content-Disposition: inline`. Errors: `422 ASSET_INVALID` (`details.reason`: `type`, `size`, `dimensions`), `409 CONFLICT` when settings or a page reference the asset. Idempotency-Key required on upload. Since OBE-071 (2026-10-29): the storage key is the file's SHA-256 and `storage_key` is unique, so the same file uploaded again for the same kind answers that asset, and for another kind `409 CONFLICT` (`details.reason = "asset_exists"`, `details.assetId`, `details.kind`); the multipart body is parsed on the upload route only, and a body above 1 MB and 16 KB answers `size` without being read further.

### 2.6 Notification templates (`notification_templates`)

| operationId | Method and path | `x-sdk-method` | Permission |
|---|---|---|---|
| `consoleListNotificationTemplates` | `GET /v1/console/settings/notification-templates` | `console.settings.templates.list` | `settings:read` |
| `consoleGetNotificationTemplate` | `GET /v1/console/settings/notification-templates/{templateKey}/{channel}/{locale}` | `console.settings.templates.get` | `settings:read` |
| `consolePutNotificationTemplate` | `PUT …/{templateKey}/{channel}/{locale}` | `console.settings.templates.put` | `settings:write` |
| `consolePreviewNotificationTemplate` | `POST …/{templateKey}/{channel}/{locale}/preview` | `console.settings.templates.preview` | `settings:read` |
| `consoleResetNotificationTemplate` | `POST …/{templateKey}/{channel}/{locale}/reset` | `console.settings.templates.reset` | `settings:write` |

- The list shows the **effective** template for every key the code knows: the tenant row of the locale if it exists, otherwise the active row of its language that its e-mails use (`inheritedFrom`, since FIX-W33-OTA), otherwise the code default (`customised: false`; a row provisioning seeded from it is not customised either until the OTA edits it, FIX-W33-OTA). `NotificationTemplate`: `key`, `channel` (`email` in the MVP), `locale`, `subject`, `bodyHtml`, `bodyText`, `variables[]` (the allow-list of that key, with descriptions), `customised`, `inheritedFrom`, `isActive`, `version`, `updatedAt`.
- `put` upserts the row (`If-Match` when it exists); the server compiles subject, HTML and text with Handlebars in strict mode and checks every variable against the allow-list → `422 TEMPLATE_INVALID` with `details.errors[{part, line, message}]`.
- `preview` renders with the template's `sample_data`, or with variables in the body, and returns `{subject, html, text}`. The OTA admin shows the HTML in a sandboxed `iframe` (`sandbox` without scripts).
- `reset` deletes the row, so the language's row or the code default applies again (and is answered).
- MVP keys: `auth.verify_email`, `auth.password_reset`, `booking.confirmed`, `booking.ticketed`, `booking.ticketing_delayed`, `booking.cancelled`, `booking.cancellation_requested`, `booking.not_confirmed`, `staff.ticketing_failed`, `staff.manual_review`, `staff.airline_card_alert`; since 2026-10-23 (OADR-0013 point 4 as revised, FIX-W28-NOTIFY) also `booking.updated`, after `booking.not_confirmed`; since 2026-10-24 (OADR-0013 point 4 as revised, FIX-W29-OTA) also `account.email_changed` and `account.deleted`, after `auth.password_reset`; since 2026-12-03 (OADR-0013 point 4 as noted, OBE-186) also `booking.confirmed_ticketless`, after `booking.updated`; since 2026-12-10 (OADR-0013 point 4 as noted, OBE-187) also `booking.ticketing_problem`, after `booking.confirmed_ticketless`: the traveller's e-mail when a paid booking has no ticket yet and the travel agency's team is working on it, whose allow-list is the booking variables and the case's deadline `case.deadlineAt` (no supplier variable). The list, get, put, preview and reset answer it like the other keys; a tenant without a row of it uses the code default, and nothing sends it before OBE-178.

## 3. Console payments (`payments`, `payment_events`, `refunds`)

| operationId | Method and path | `x-sdk-method` | Permission | Stripe call |
|---|---|---|---|---|
| `consoleListPayments` | `GET /v1/console/payments` | `console.payments.list` | `payments:read` | none |
| `consoleGetPayment` | `GET /v1/console/payments/{paymentId}` | `console.payments.get` | `payments:read` | none (`?refresh=true` re-reads the PaymentIntent) |
| `consoleCapturePayment` | `POST /v1/console/payments/{paymentId}/capture` | `console.payments.capture` | `payments:capture` | capture |
| `consoleRefundPayment` | `POST /v1/console/payments/{paymentId}/refunds` | `console.payments.refund` | `payments:refund` | refund |

- List filters: `status`, `provider`, `method`, `bookingId`, `createdFrom`, `createdTo`; sort `-createdAt`; cursor. Only the selected environment's rows (`payments_status_idx`).
- `ConsolePayment` = `Payment` + `events[]` (`payment_events`, redacted), `refunds[]`, `booking: {id, reference, status}`, `providerConnection: {accountMode}`.
- `capture {amount?, reason}`: Stripe payments in `authorized` only; `amount` ≤ authorised (partial capture releases the rest). `Idempotency-Key` and `If-Match` required. Errors: `409 CONFLICT` (wrong status), `402 PAYMENT_DECLINED` (authorisation expired), `502 PAYMENT_PROVIDER_ERROR`.
- `refund {amount, reason, reasonNote?}`: Stripe payments `captured` or `partially_refunded`; `amount` ≤ captured − refunded − the refunds still in flight. Creates a `refunds` row (`pending`, `requested_by_type = staff`) and answers `201` with the payment and its new `pending` refund. The request makes no Stripe call: the payments queue sends the refund (`refund.submit`, idempotency key `refund:<rfd_id>`) and the webhooks finish it, so Stripe being down delays a refund and never refuses it, and there is no `502`. Errors: `422 UNPROCESSABLE` (`details.reason`: `amount_exceeds_captured`, `refund_via_airline` for airline-card payments, `currency_mismatch`), `409 CONFLICT` (`payment_not_refundable`).
- Captures and refunds that belong to a booking also write `booking_events`: `payment.captured` for a capture; `refund.requested` for a refund request, shown to the customer as a refund asked for; and `refund.succeeded` only when Stripe reports the refund `succeeded` (the webhook), because only Stripe's answer makes it refunded (lead decision 6 of 2026-10-22). A refund request never writes `payment.refunded` or `refund.succeeded`.

### 3.1 The billing notice in the console session (M5, OBE-076)

Not a payment operation: the OTA's own subscription state, which the platform's billing sync keeps and the OTA admin shows as a banner ([ADR-0013](../../docs/mvp/adr/0013-subscription-billing-stripe-billing.md) point 7: `past_due` shows a banner in the portal and the OTA admin). The OTA backend cannot read `platform.subscriptions`, so billing sync copies the banner state onto `platform.tenants.billing_notice`, a column of the tenant row the OTA backend already reads ([`platform/docs/data-model.md`](../../platform/docs/data-model.md) §4.2, [`platform/docs/architecture.md`](../../platform/docs/architecture.md) §6.2); the OTA admin reads only through the SDK ([OADR-0018](adr/0018-ota-admin-consumes-the-sdk-server-side.md)), so the console session carries it. One field, no new operation, parameter or error code:

| Schema | Field | Values | Answered by |
|---|---|---|---|
| `ConsoleTenant` | `billingNotice`: optional, nullable | `past_due`, `trial_ending`, `null` | `ConsoleStaffSession.tenant` (`consoleSignIn`, `consoleRefreshSession`: `console.auth.signIn`, `console.auth.refresh`) and `ConsoleStaffProfile.tenant` (`consoleGetMe`: `console.auth.me`) |

- **Values** ([`platform/docs/flows/subscription-billing.md`](../../platform/docs/flows/subscription-billing.md) §E, §G): `past_due` while the subscription is `past_due` or `paused`; `trial_ending` from the first reminder (14 days before a trial's end) until a plan replaces the trial or the OTA is suspended, so the platform also keeps it while a lapsed manual trial is `past_due` (that trial's banner stays `trial_ending` after the end, PBE-047 and FIX-W41-PLATFORM, §G; lead decision (4a) of 2026-11-04, second set, FIX-W42-OTA); `null` otherwise (billing sync clears it when the Stripe subscription is `trialing` or `active`, §E). The notice never blocks the console: a `canceled`, `unpaid` or `incomplete_expired` subscription suspends the OTA instead, and the console then answers `403 TENANT_SUSPENDED`.
- **Source**: the tenant row of the platform read repository (read-only to the OTA backend, [ADR-0003](../../docs/mvp/adr/0003-six-components-two-nestjs-backends.md)). `console.auth.signIn` answers it from the row it reads past the cache for its status check; `console.auth.refresh` and `console.auth.me` from the cached row (`tenant:<id>`, 60 s), which the platform's `tenant` invalidation drops, so a change shows in them within one second of the invalidation (lead decisions (1h) and (2h) of 2026-10-31, second batch; the OpenAPI description says so). The column is per tenant, so the value is the same in both environments.
- **Additive** ([ADR-0006](../../docs/mvp/adr/0006-contract-first-openapi.md) Workflow step 1, [`../backend/openapi/README.md`](../backend/openapi/README.md) §4): the field is optional, so an answer without it stays valid and means no banner; the OTA admin treats a missing field like `null`. The frozen contract in `docs/velexis-sdk/` does not have it and is not edited: its SDK types and the SDK's own both resolve `ConsoleTenant` through the generated `@velexis/api-types`, so the SDK contract test sees the optional field on both sides and passes unchanged.
- **Tasks**: OBE-076 (this spec, M5), OBE-082 (sign-in fills it from the tenant row it reads past the cache, refresh and `console.auth.me` from the cached tenant row), OAD-018 (the banner in the OTA admin, with a link to the portal's billing page). The sign-in and profile examples show `billingNotice: null`.

### 3.2 The storefront origin in the console session (M4, FIX-W36-OTA)

Lead decision (2f) of 2026-10-30, third batch: the OTA admin links a published content page on the storefront ("View on storefront", `<storefrontUrl>/p/<slug>`), and it knows no storefront host of its own ([OADR-0018](adr/0018-ota-admin-consumes-the-sdk-server-side.md): it reads through the SDK only), so the console session carries it. One field, no new operation, parameter or error code:

| Schema | Field | Value | Answered by |
|---|---|---|---|
| `ConsoleTenant` | `storefrontUrl`: optional, read-only, `format: uri` | The OTA's storefront origin for the console's environment, without a trailing slash: `https://<host>` of the OTA's primary custom domain while it is verified and primary and its certificate is issued (`tls_status = issued`) and the OTA is active, else `https://<key>.<STOREFRONT_BASE_DOMAIN>`, its sub-domain ([ADR-0018](../../docs/mvp/adr/0018-hosted-storefront-custom-domains.md)); the same in test and live | `ConsoleStaffSession.tenant` (`console.auth.signIn`, `console.auth.refresh`) and `ConsoleStaffProfile.tenant` (`console.auth.me`) |

- **Source**: the origin the e-mails' links use, decided in one place (`ota/backend/src/notifications/storefront-host.ts`, OBE-080; the certificate rule is lead decision (2e) of 2026-10-31, second batch, FIX-W38-OTA): the tenant key and the process's `STOREFRONT_BASE_DOMAIN` for the sub-domain, and the tenant's verified storefront domains (`platform.tenant_domains`, read-only), read uncached on every answer (one indexed query), so a moved primary flag or a certificate the platform's TLS probe records shows in the next sign-in, refresh or `console.auth.me`. A read that fails answers the sub-domain, which always serves. storefront.get names the same primary origin as `primaryUrl` (lead decision (2g) of the same batch).
- **Additive** ([`../backend/openapi/README.md`](../backend/openapi/README.md) §4): optional, so an answer an `Idempotency-Key` replays from before the field stays valid; the OTA admin then makes no link. The frozen contract in `docs/velexis-sdk/` is not edited (both sides of the SDK contract test resolve `ConsoleTenant` through the generated `@velexis/api-types`). The sign-in and profile examples show `https://acme.ota.example.com`.

### 3.3 The Amadeus tools in the console session (M7, OBE-106)

[ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) item 21, the owner's decision of 2026-11-25 ("Hide Amadeus tools right now"), and item 18: the 15 Amadeus tool operations are for an OTA with an active Amadeus connection of its own. The console session tells the console whether it may show them. One field, and one listed code on three operations; no new operation or parameter:

| Schema or operation | Change | Value | Answered by |
|---|---|---|---|
| `ConsoleTenant` | `supplierTools`: optional, read-only, unique items of the enumeration `amadeus` | `["amadeus"]` while the OTA has an active Amadeus connection of its own in the console's environment (its own credentials), else `[]` ([multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.8; Proposed (lead); accepted with the owner's go for wave 72 on 2026-11-28 (ADR-0030 item 26)) | `ConsoleStaffSession.tenant` (`console.auth.signIn`, `console.auth.refresh`) and `ConsoleStaffProfile.tenant` (`console.auth.me`) |
| `consoleImportBooking`, `consoleListQueue`, `consoleListQueueSnapshots` | `FEATURE_DISABLED` in `x-error-codes`, a paragraph **Amadeus tools** | `403 FEATURE_DISABLED`, `details.feature = "console.rawAmadeus"` | the three, like the 12 `console.amadeus.*`, which listed the code already (SDK-020) |

- **Rule**: one gate (`ota/backend/src/console/amadeus-tools.guard.ts`) refuses the 15 unless `ConnectionResolver.resolve()`, without an order office, answers the credential source `tenant`. It runs after the permission guard, so a role without the permission still gets `403 FORBIDDEN`. The resolver's `424 SUPPLIER_NOT_CONFIGURED` becomes this `403` there; a `503` stays. The four deferred raw writes answer it before their `501`. `supplierTools` asks the same rule, read on every answer.
- **Order and callers** (Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change it; 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")): the gate runs before request validation, so a refused request is never validated and no `Idempotency-Key` of the import is stored. On a write's `501` route the global guards do not run, so the gate finds the tenant from a console credential only: the OTA admin's service key with a staff token of this API (its `tid`, also when expired) and `X-Velexis-Environment` `test` or `live`, or a secret key not scoped `storefront` with a staff token of its own tenant or the `console:automation` scope. Any other request keeps the `501`.
- **Audit** (Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change it; 2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")): the refusal of one of the 11 other operations writes a `denied` `staff_actions` row, as the permission guard's refusals do ([OADR-0011](adr/0011-console-access-staff-sessions-and-environments.md) point 8); the four `501` routes write none, as before. Until OAD-024 hides the dashboard's **Last queue read** tile, each dashboard load of an OTA on the Velexis account writes one such row.
- **Additive** ([`../backend/openapi/README.md`](../backend/openapi/README.md) §4): the field is optional, so an answer an `Idempotency-Key` replays from before it stays valid; an OTA with its own active connection is answered as before. The frozen contract in `docs/velexis-sdk/` is not edited.

## 4. Public storefront pages and assets

### 4.1 Pages

| operationId | Method and path | `x-sdk-method` | `x-scope` | Milestone |
|---|---|---|---|---|
| `listStorefrontPages` | `GET /v1/storefront/pages` | `storefront.listPages` | both | M4 |
| `getStorefrontPage` | `GET /v1/storefront/pages/{slug}` | `storefront.getPage` | both | M4 |

- Published pages of the request locale (`Accept-Language`, falling back to the default locale). The list returns `{slug, title, kind, showInFooter, sortOrder}`.
- `getPage` returns `{slug, locale, title, kind, blocks[], updatedAt}`. `blocks` is the Markdown subset parsed **on the server** into a small JSON tree (`heading`, `paragraph`, `list`, `image`, with inline `text`, `strong`, `em`, `link`), so the storefront renders it with `createElement` and `textContent` and never with `innerHTML` ([`conventions.md` §4](../../docs/mvp/conventions.md#4-vanilla-storefront-otafrontend)).
- Cached like `storefront.get` (5 minutes per tenant, environment and locale). Errors: `404 NOT_FOUND`, `403 TENANT_SUSPENDED`.
- Since OBE-072 (2026-10-30): the cache is the hash `t:<tenantId>:<env>:pages:<locale>` beside storefront.get's `sf:` entries (field `list`, and `page:<slug>` per page read; [`architecture.md`](architecture.md) §7, [OADR-0012](adr/0012-storefront-settings-assets-and-pages.md) point 7 note of that day). Every console page change and every storefront settings change deletes it for every supported locale in both environments, so a change shows at once on the API and within the storefront's own 5-minute copy.

### 4.2 Assets

| operationId | Method and path | Extensions |
|---|---|---|
| `getPublicAsset` | `GET /v1/assets/{tenantKey}/{assetId}.{ext}` | `x-sdk-exclude: true`, `security: []` |

- Used as a plain image URL. `storefront.get` returns same-origin paths for the edge (`/api/v1/assets/acme/ast_….png`) and absolute URLs on `api.ota.example.com` for key callers, so `img-src 'self'` holds on the hosted storefront ([ADR-0018](../../docs/mvp/adr/0018-hosted-storefront-custom-domains.md)).
- Served for `active` and `suspended` tenants (a suspended storefront still shows its logo on the maintenance page). Headers: `Cache-Control: public, max-age=31536000, immutable` (ids never change content), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'`. Unknown tenant or asset → `404`.
- Since OBE-071 (2026-10-29): also `Content-Disposition: inline` and `Cross-Origin-Resource-Policy: cross-origin` (helmet's `same-origin` would stop key callers' own sites from showing the absolute URL). The path's tenant key alone chooses the OTA: a credential sent along is checked as on every route (`401`, `403 ORIGIN_NOT_ALLOWED`, `403 SCOPE_NOT_ALLOWED`) but never chooses or refuses the OTA, so the edge header of a suspended storefront's maintenance page gets its logo. The 120 requests per minute per IP are counted with the document downloads (`downloadFile`).

## 5. (e) Internal endpoints

Documented under the tag `Internal` with `x-internal: true`; no SDK methods; blocked publicly by Caddy where noted ([ADR-0006](../../docs/mvp/adr/0006-contract-first-openapi.md), [ADR-0016](../../docs/mvp/adr/0016-observability.md)).

| operationId | Method and path | Who calls | Milestone | Notes |
|---|---|---|---|---|
| `healthLive` | `GET /health/live` | Uptime monitor, deploy script | M0 | Public on `api.ota.example.com` only; `200 {status: "ok"}` |
| `healthReady` | `GET /health/ready` | Deploy script, on-VM check | M0 | Blocked publicly (and `/api/health/ready` on storefront hosts); PostgreSQL, Redis, oldest waiting job per queue |
| `receiveStripeVelexisWebhook` | `POST /webhooks/stripe/velexis/{environment}` | Stripe (Velexis account) | M3 | Raw body, `Stripe-Signature` verified with `STRIPE_WEBHOOK_SECRET_VELEXIS_<ENV>`; tenant from `metadata.velexis_tenant_id` (only Velexis creates PaymentIntents on this account) |
| `receiveStripeConnectWebhook` | `POST /webhooks/stripe/connect/{environment}` | Stripe Connect endpoint | M5 (documented in M4 by OBE-090) | Tenant **only** from `event.account` → `payment_provider_connections.account_reference`; metadata never selects the tenant |
| `receiveStripeConnectionWebhook` | `POST /webhooks/stripe/c/{connectionId}` | The OTA's own Stripe account (API-key mode) | M5 (documented in M4 by OBE-090) | Verified with that connection's encrypted webhook secret; tenant **only** from the path's connection |
| `downloadFile` | `GET /v1/files/{storageKey}?exp=…&sig=…` | Browsers following `bookings.getDocumentDownloadUrl` | M3 | `x-sdk-exclude`; HMAC-SHA-256 with `document-url.key`, valid 5 minutes; re-checks the tenant ([ADR-0017](../../docs/mvp/adr/0017-email-documents-storage.md)). Done by OBE-054 under the tag `Booking documents`, not `x-internal`: like `getPublicAsset` it is a public plain URL, part of the public reference |

Webhook answers: `200` once the event is stored as a `payment_events` row (or is a known duplicate, or has no known tenant: logged and acknowledged); `400` on a bad signature. On every endpoint, `metadata.velexis_tenant_id` and `metadata.velexis_environment`, when present, must match the tenant and environment the endpoint resolved, `event.livemode` must match the environment, and the payment is looked up only inside that tenant; a mismatch is logged as a security event and acknowledged with `200` without effect. Processing happens in `ota-stripe-events` ([OADR-0010](adr/0010-stripe-gateway-and-payment-webhooks.md)).

Since OBE-078 (2026-10-30) the two M5 webhooks are served and no longer in `pending-operations.ts` (it holds the 19 deferred operations only). As built: the Connect endpoint reads the `connect_standard` connection of `event.account` and the `c/` endpoint its connection (with the encrypted signing secret, decrypted in the receiver only) from the platform tables for each delivery, `503` when they cannot be read; on both, the payment must also have been created on the event's `acct_…` (its `payments.metadata.connection`, OBE-077), else the event is one more mismatch of step 4 (a security event, `200` without effect), so the worker reads the object again where it lives: the Velexis key with `Stripe-Account` for a `connect_standard` payment, the key the tenant's connection holds for that account for an `api_keys` one (the Connect path once the OTA connected that account, lead decision (2i) of 2026-10-30). The stored payload adds `endpoint` (`connect`, `connection`), `account` and `connectionId` ([`../backend/README.md`](../backend/README.md), Payments). Since 2026-10-31 (lead decision (2l), FIX-W37-OTA; OADR-0010 points 1 and 4, dated notes): the Connect endpoint reads the one connection of the environment holding `event.account` in any mode and status (an OTA's `api_keys` connection once it moved its connected account to its own keys; none, or connections of several OTAs, is an unknown account), the account is compared and not the mode (a `connect_standard` and an `api_keys` payment of the same `acct_…` are that account's), and a `connect_standard` payment whose account the OTA moved to its own keys is read with that connection's key, the mirror of (2i).

**No Caddy `ask` endpoint in the OTA backend.** On-demand TLS for custom domains asks the **platform** backend (`GET 127.0.0.1:3100/internal/tls/ask`), which owns `tenant_domains` ([ADR-0018](../../docs/mvp/adr/0018-hosted-storefront-custom-domains.md), [PADR-0004](../../platform/docs/adr/0004-custom-domain-verification.md)). The OTA backend only resolves verified hosts for edge requests. Adding a second `ask` here would split one rule across two owners.

## 6. Summary of new operations

| Group | Count | SDK namespace | Milestone |
|---|---|---|---|
| Airline card (part 1) | 1 | `checkout.completeWithAirlineCard` | M3 |
| Markup rules, fee rules | 10 | `console.settings.markupRules`, `console.settings.feeRules` | M4 |
| Storefront settings | 2 | `console.settings.storefront` | M4 |
| Pages, assets | 8 | `console.settings.pages`, `console.settings.assets` | M4 |
| Templates | 5 | `console.settings.templates` | M4 |
| Console payments | 4 | `console.payments` | M4 |
| Public pages | 2 | `storefront.listPages`, `storefront.getPage` | M4 |
| Public asset, file download | 2 | none (`x-sdk-exclude`) | M3, M4 |
| Health, webhooks | 5 | none (`x-internal`) | M0, M3, M5 |
| Console booking review closure (§8) | 1 | `console.bookings.closeReview` | M6 |
| Support interface (§9) | 5 | none (`x-internal`, `x-scope: support`) | M7 |
| Console open cases (§10) | 1 | `console.bookings.listOpenCases` | M7 |

After the changes the document has 96 + 40 = **136 operations**, of which 129 have an `x-sdk-method` (96 + 33). They arrive in M3 (OBE-029: 1, OBE-039: 1, OBE-054: 1), M4 (OBE-058: 17 settings operations; OBE-090: 4 console payments, the 2 health endpoints and the 2 M5 webhooks, documented ahead of their handler; OBE-091: 8 page and asset operations and the 3 public ones) and M6 (OBE-099: the review closure, §8). So the M4 document was complete at 135 operations; the M5 spec task OBE-076 added only the billing notice field (§3.1), and `pending-operations.ts` held the 19 deferred operations and the two M5 webhooks at the M4 exit. OBE-099 (lead decision (15l) of 2026-11-11) adds the 136th, written with its handler, so nothing joins `pending-operations.ts`. OBE-196 (M7) adds the 137th, the first operation of the tag `Support` (§9), also with its handler and without an SDK method: 96 + 41 = **137 operations**, 129 with an `x-sdk-method`. OBE-197 (M7) adds the four support reads (§9.1), each with its handler and without an SDK method: 96 + 45 = **141 operations**, 129 with an `x-sdk-method`. OBE-176 (M7) adds the console's list of open cases (§10), with its handler and the SDK method `console.bookings.listOpenCases`: 96 + 46 = **142 operations**, 130 with an `x-sdk-method`.

## 7. Console bookings list: the needs-attention filters (OBE-061)

The work list of the OTA admin ([`flows/console-operations.md`](flows/console-operations.md) §3 step 3) needs filters the original `consoleListBookings` (`console.bookings.list`) does not have. Three optional query parameters are added; the operation, its answers and the SDK method stay as they are (additive: [ADR-0006](../../docs/mvp/adr/0006-contract-first-openapi.md) Workflow step 1, and for the SDK's types [ADR-0019](../../docs/mvp/adr/0019-vanilla-js-sdk-jsdoc.md)):

| Parameter | Schema | Meaning (tables) |
|---|---|---|
| `reconcileOutcome` | array of `found`, `not_found`, `manual_review` (comma-separated, OR-ed) | `bookings.reconcile_outcome` after a supplier timeout ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md)); `manual_review` is the "staff decide" view |
| `cancellationRequested` | boolean | `true`: a `booking_events` row `booking.cancellation_requested` and the booking not `cancelled` since; `false`: none open |
| `hasScheduleChange` | boolean | `true`: a `booking_events` row `booking.schedule_changed` (the row's `hasScheduleChange`); `false`: none |

With the existing `ticketingStatus=failed,manual_review` and `ticketingDeadlineBefore` = now + 24 h (with `status=confirmed,partially_ticketed`) they make the five needs-attention views; each is a filter of its own, AND-ed with the others. No new error code; the operation's description names the views, `booking_events` joins its `x-tenant-tables`, and the change-log row is in [`../backend/openapi/README.md`](../backend/openapi/README.md) §6.

## 8. Console bookings: closing a Reconciliation review (OBE-099)

A booking the reconciliation of a lost Flight Create Orders answer hands to the staff ([OADR-0003](adr/0003-booking-orchestration-and-supplier-timeout-recovery.md) point 5: `pending`, `reconcile_outcome = manual_review`, its checkout locked, its Stripe authorisation or airline-card payment held) could not be closed in the console: issue, cancel and resync refuse a `pending` booking, and no console operation released an authorisation, so each one stayed in the Reconciliation review view and went to Velexis ops ([runbook](runbooks/supplier-timeout-and-reconciliation.md) §4.3 before OBE-099). Lead decision (15l) of 2026-11-11 adds one operation (additive: [ADR-0006](../../docs/mvp/adr/0006-contract-first-openapi.md) Workflow step 1; for the SDK [ADR-0019](../../docs/mvp/adr/0019-vanilla-js-sdk-jsdoc.md), [`../sdk/docs/extensions.md`](../sdk/docs/extensions.md) §3.4) and one action flag:

| Operation | HTTP | SDK | Permission | Tables |
|---|---|---|---|---|
| `consoleCloseBookingReview` | `POST /v1/console/bookings/{bookingId}/review-closure` (`Idempotency-Key`, `If-Match`) | `console.bookings.closeReview` | `bookings:cancel` | `bookings` and its children, `checkouts`, `payments`, `payment_events`, `notifications`, `supplier_requests`, `staff_actions`, `idempotency_keys` |

- **Body** `ConsoleBookingReviewClosureRequest`: `outcome` `order_found` with `recordLocator` (the order's record locator, `GDS`; for a booking a Velexis source supplies, the airline's booking code (the airline's record locator), never looked for in an office: FIX-W85-CONSOLE, the owner's answer 11 of 2026-12-13, option (a); the API reads the order with it at the booking's source as before) and an optional `note`, or `not_booked` with a `note` (at most 2000 characters, never a card number: `400 VALIDATION_FAILED` at `/note`; the closure's field errors use plain pointers into the body, `/recordLocator` and `/note`, as schema validation does, lead decision (20l) of 2026-11-13).
- *Note (2026-11-21, lead decision (36), approved by the owner; FIX-W67-KI001):* the rule of the closure's note now holds for every staff free-text field of the console's requests (notes, reasons, remarks, process and emergency-contact texts): a card number answers `400 VALIDATION_FAILED` with the field code `card_data` at the field's plain pointer, before anything is stored or sent; the list of fields is `CARD_FREE_TEXT_FIELDS` in [`card-free-text.ts`](../backend/src/common/http/card-free-text.ts), and the closure's note keeps its own check with its outcome rules.
- **`order_found`**: Get Flight Order By Record Locator in the booking's queuing office (no transaction open; another office's orders withheld as console.bookings.findByRecordLocator withholds them), accepted only with the remark `VELEXIS {reference}` of sub-type BACKOFFICE of this booking, then recorded through the reconciliation's found decision (`confirmed`, `ticketed` or `partially_ticketed`, `reconcile_outcome = found`, the checkout `completed`, the `booking.confirmed` e-mail). A Stripe authorisation is captured by the payments job (`payment.capture_retry`, the booking's total within the authorisation), which then makes the issuance of the `issue_after_payment` policy due; an airline-card order is settled as the airline charged it.
- **`not_booked`**: the reconciliation's not-found decision (`failed`, `failure_code = SUPPLIER_TIMEOUT`, `reconcile_outcome = not_found`, the checkout reopened); a Stripe authorisation voided by `payment.void` and the traveller's `booking.not_confirmed` e-mail; an airline-card payment `failed` with nothing voided and no e-mail (the template promises a released hold), the agent asking the airline about a charge.
- **Both**: the staff event `booking.reconcile_closed` (the outcome and the record locator; the staff member as its actor), the note as a staff-only `staff.note`, the `staff_actions` row `booking.reconcile_close`; the answer is `200` with the console booking and its `ETag`. Flight Create Orders is never sent.
- **Refusals**, each without a change: `409 CONFLICT` with `details.reason` `not_in_review` (the booking is not `pending` in review, a review already closed included) or `remark_mismatch` (no order read carries this booking's remark), `409 ORDER_ALREADY_IMPORTED` (another booking of the environment holds the record locator or the order), `412 PRECONDITION_FAILED`, `403 FORBIDDEN` without `bookings:cancel`, `403 OFFICE_NOT_ALLOWED` for another office's order, `404 NOT_FOUND` for another tenant's booking or an unknown record locator (the latter with `error.supplier`, both for Amadeus's own `404` and for a `200` without an order, whose mark has `status` `200`), `422 UNPROCESSABLE` (`order_not_recordable`). The new `409` response is `ConsoleReviewClosureConflict`; no new error code.
- **`ConsoleBookingActions.canCloseReview`** (not in `required`, so readers written before stay valid): `true` for a booking in review and a caller with `bookings:cancel`; else `false` with the reason `no_permission` or the new value `not_in_review`.

The OTA admin's dialog is OAD-022. Change-log row: [`../backend/openapi/README.md`](../backend/openapi/README.md) §6.

## 9. The support interface (OBE-196)

The reconciliation role of Velexis staff ([PADR-0021](../../platform/docs/adr/0021-reconciliation-role-ledger-and-cases.md) items 2, 4 and 5; items 4 and 5 Proposed (lead); accepted with the owner's go for wave 72 on 2026-11-28 (ADR-0030 item 26)) opens one booking of an OTA at a time, with a reason. The platform admin's server calls the OTA backend for it, never the platform backend a tenant schema ([multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.13, A36). The handoff key `support:handoff:<sha256 hex of the token>` is the lead's ruling S17, Proposed (lead); accepted with the owner's go for wave 72 on 2026-11-28 (ADR-0030 item 26). These choices of this section are Proposed (lead), made after the owner's go for wave 72 and named in the wave's report, where the owner may change it (2026-11-28: accepted with the owner's go for wave 73 ("keep the proposals")): the path `/internal/support/v1/`, the scope value `support`, the handoff token (`sho_`) and its Redis value, the support token (`sst_`, 15 minutes), the one `401` for every refused handoff, the actor's name `Velexis support` and its form, the key format `sk_pad_`, and the API's refusal to start when the two service keys are equal. The tag `Support` holds these operations:

- **Caller.** Only the platform admin's server, with its own first-party key `PLATFORM_ADMIN_SERVICE_KEY` in `X-Api-Key` (security scheme `platformAdminServiceKey`), on a direct loopback connection without `X-Forwarded-For` or `X-Forwarded-Host` ([OADR-0009](adr/0009-caller-and-tenant-resolution.md) rule 1.2b, its dated note of 2026-11-28). It sends `X-Velexis-Environment` and the role holder's `X-Velexis-End-User-IP` and `X-Velexis-End-User-Agent`. Through Caddy the key is an unknown key (`401 INVALID_API_KEY`), logged as `caller.support_key_not_direct` without the value.
- **Fence.** `x-scope: support`: the support caller reaches the operations of the tag and no other (`403 SCOPE_NOT_ALLOWED`, `details.reason = support_only`, on every other operation, the pending `501` ones included; the two health endpoints answer it as they answer no credential), and no other caller reaches them (`support_operation`). The paths lie under `/internal/support/v1/`, which Caddy answers with `404` on every public host (`/internal/*` on the API hosts, `/api/internal/*` on storefront hosts; `caddy-smoke.sh` asserts it). Every operation of the tag has `x-internal: true`, `x-milestone: M7` and no SDK method.
- **The handoff.** The platform's `createSupportHandoff` (PBE-093) writes `support:handoff:<SHA-256 hex of the token>` for 60 s (`SET … EX 60 NX`; the key is the lead's ruling S17) with the value `{v: 1, tenantId, environment, bookingId, accountId, reason, requestId, issuedAt}` (a new proposal, see above; PBE-093 writes that form). The token is `sho_` and 43 base64url characters.

| Operation | HTTP | Tables | Answer |
|---|---|---|---|
| `redeemSupportHandoff` | `POST /internal/support/v1/tenants/{tenantId}/bookings/{bookingId}/sessions`, body `{handoffToken}` | `bookings` (read), `staff_actions` (one row); platform `tenants` (read) | `200 SupportSession`: `token` (`sst_` and 43 base64url characters), `expiresAt`, `tenantId`, `environment`, `bookingId`; `Cache-Control: no-store` |

- The redeem takes the handoff with `GETDEL`, so it works once whatever happens next. An unknown, used, expired or unreadable handoff, one of another OTA, environment or booking than the path's and `X-Velexis-Environment`, and one issued at or before the account's cut-off `staffdeny:acct:<accountId>` answer `401 UNAUTHENTICATED`, one answer for every reason (the reason is logged only). A suspended OTA answers `403 TENANT_SUSPENDED`, an OTA the platform does not have `401 UNAUTHENTICATED`, a booking the OTA lacks in that environment `404 NOT_FOUND`.
- In one transaction of the tenant (`tenantTx`) it checks the booking, writes the `staff_actions` row `support.handoff_redeemed` (actor `platform_staff`, the platform account by value, the booking, the handoff's reason, the role holder's IP and user agent) and stores the support token as `support:session:<SHA-256 hex>` for 15 minutes. The token is bound to the OTA, the environment, the booking and the account; the support reads of OBE-197 check every call with it and with the account's cut-off.
- `ConsoleActor.type` gains `platform_staff` ([`data-model.md`](data-model.md), tenant migration 0008): the OTA sees the role's actions among a booking's staff actions, as `Velexis support` with the platform account's id.
- No key, handoff or token is logged or stored: Redis holds the SHA-256 of each, and the row neither. No new error code. Change-log row: [`../backend/openapi/README.md`](../backend/openapi/README.md) §6.

### 9.1 The support reads (OBE-197)

The role holder reads one booking with the support token of the redeem ([multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.13, plan key RC-11; A7 and A37, accepted with the owner's go for wave 74). Each read takes the token as `Authorization: Bearer sst_…` beside the platform admin's key (security scheme `supportToken`, `http` bearer, `x-internal`), with the same caller, fence and headers as the redeem. The members of the booking view are the block's reading of plan §4.13: Proposed (lead); accepted with the owner's go for wave 78 on 2026-12-01 (ADR-0030 item 26). These choices are Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it: the token's header and its scheme, the four operation ids and paths, the schemas' names and every member beyond the view's accepted list, the outcome `no_order`, the `404` for a booking whose supply id is unknown or missing, the four audit actions and what their `after` holds, the call log's operation `support.readSupplierOrder`, the page size of the call log (20) and its cursor, the second pass of the bodies with its card-number step, the queue item's members, and an empty list for an OTA without a Velexis office. 2026-12-02: accepted with the owner's go for wave 79.

| Operation | HTTP | Tables | Answer |
|---|---|---|---|
| `getSupportBooking` | `GET /internal/support/v1/tenants/{tenantId}/bookings/{bookingId}` | `bookings`, `booking_segments`, `booking_travelers` (names only), `booking_tickets`, `payments` (status and amounts only), `staff_actions` (one row); platform `tenants`, `supply_source_ids`, `supply_sources` (read) | `200 SupportBookingView`: reference, status, supply id, the supplier and its order number, flights, travellers' names, ticket numbers with their status, deadlines (`ticketingDeadlineAt`, `lastTicketingDate`), and the status and amounts of each payment |
| `readSupportSupplierOrder` | `GET …/supplier-order` | `bookings`, `supplier_requests` (the call's row), `staff_actions`; platform rows of the source and the connection (read) | `200 SupportSupplierRead`: `outcome` (`order`, `not_found`, `unavailable`, `no_order`), `errorCode`, `readAt`, `supplierRequestId`, and for `order` the supplier's status, codes and deadlines: `cancelled`, the order number, the record locators, the travel documents with their status, the pay-by time |
| `listSupportSupplierRequests` | `GET …/supplier-requests?limit=&cursor=` | `bookings`, `supplier_requests` (read), `staff_actions` | `200 SupportSupplierRequestPage`: the booking's call log rows, newest first, 20 a page at most, with their bodies; never the staff member who made a call |
| `listSupportQueueSnapshots` | `GET …/queue-snapshots` | `bookings`, `queue_snapshots`, `booking_associated_records` (read), `staff_actions`; platform rows of the connection and the Velexis account (read) | `200 SupportQueueSnapshotList`: the latest snapshot of each queue of the OTA's Velexis offices, each PNR with its record locator, creation, air segments and the OTA's booking (reference and status); never a traveller's name |

- **Token.** The token must be bound to the OTA, the environment and the booking of the call, unended, and created after the account's cut-off `staffdeny:acct:<accountId>`; otherwise, or without one, every read answers `401 UNAUTHENTICATED`, one answer for every reason (the reason is logged only).
- **Own source.** The booking's supply id (`bookings.supply_id`, OBE-147) must name a Velexis source of its environment (current or old id, through the platform cache). A booking on the OTA's own account, and one whose supply id is unknown or missing, answers `404 NOT_FOUND`, the answer of an unknown booking, and no supplier is called (`support-own-source-404`).
- **Redaction.** The view and the item schemas are allow-lists of their own (`additionalProperties: false`), read from the allow-listed columns only. The call log's stored bodies pass the shared redactor, the call log's contact masking and a card-number pass (any text or number that holds a card number becomes `[REDACTED]`) again on the way out. No answer and no audit row holds a document number, a contact or a card detail (`support-view-redaction`).
- **Fresh read.** One Read order through the ingestion engine (OBE-134) with the booking's source, order and offices; the supplier's answer is not recorded on the booking (the record step is the sync's). The call is logged in `supplier_requests` with the booking.
- **Queues.** The offices are those of the environment's Velexis account `assigned` or `releasing` for the OTA (the connection's resolver), never the OTA's own connection's offices; `queues.poll` stores their snapshots (OBE-138). No supplier call.
- **Audit.** Each read writes exactly one `staff_actions` row through `StaffActionsWriter.record`, in the read's `tenantTx` transaction: `support.booking_viewed`, `support.supplier_order_read`, `support.supplier_requests_listed` or `support.queue_snapshots_listed`, with the actor `platform_staff` (the platform account by value), the booking, the handoff's reason and the role holder's IP and user agent. The fresh read writes `succeeded` for `order` and `failed` for every other outcome. The OTA sees the rows among the booking's staff actions.
- No new error code. Change-log row: [`../backend/openapi/README.md`](../backend/openapi/README.md) §6.

## 10. Console open cases (OBE-176)

[OADR-0020](adr/0020-suppliers-paid-from-a-balance.md) item 9, the part OBE-176 builds (accepted with the owner's go for wave 80 on 2026-12-02, ADR-0030 item 26): the console lists the open cases of the request's environment. A case is one supplier-side question on one booking whose source is paid from a supplier balance, with its open-case mark on `booking_supplier_orders` (OBE-168). The operation's and the SDK method's names were accepted with the same go; the path, the schemas' and members' names, the value `open`, the order and the list without pagination are Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it. 2026-12-03: accepted with the owner's go for wave 81.

| Operation | HTTP | SDK | Permission | Tables |
|---|---|---|---|---|
| `consoleListOpenCases` | `GET /v1/console/open-cases` | `console.bookings.listOpenCases` | `bookings:read` | `booking_supplier_orders`, `bookings`, `payments` (read) |

- **Answer** `200 ConsoleOpenCaseList`: `data`, each `ConsoleOpenCase` with `bookingId`, `reference`, `kind` (`paid_unticketed` or `order_unknown`), `state` (`open`), `openedAt` and `deadlineAt`; the nearest deadline first, then the booking's id; one answer, not paginated. `Cache-Control: private, no-store`.
- **Open**: a `paid_unticketed` case while its booking still holds captured money without a ticket (a ticket or a full refund ends it); an `order_unknown` case while it is marked. **Deadline**: H hours after the capture for `paid_unticketed`, after the opening for `order_unknown`; H is 24 hours, the named constant `OPEN_CASE_DEADLINE_MS` until the owner sets it (plan row A32, OADR-0020 item 7). `OPEN_CASE_AGE_MAX` of `deploy/scripts/healthcheck.sh` stays as it is.
- **Nothing of the supplier**: an item names no supplier, supply source, supplier order or code, and carries no `supplyId`, so the console's supply-label interceptor reads nothing and the list adds no `503` path of a platform read (OBE-148's follow-ups (b) and (c)).
- **To the platform**: each case that opens on a booking of a Velexis source is reported once with `supply.case_opened` on `platform-tenant-events` (`packages/api-types/src/jobs/supply-events.ts`: environment, booking id, supply id, kind, opening time, deadline; `jobId: null`), after the commit that opened it; a case on the OTA's own source is not reported. The platform validates it and completes it without an effect until PBE-092. The watchdog `supply.paid_unticketed_watch` (OBE-175) reports the cases it opens; OBE-173 and OBE-178 will report theirs.
- No new error code. Change-log row: [`../backend/openapi/README.md`](../backend/openapi/README.md) §6.


## 11. (M7) Supply ids and what a source Velexis supplies leaves out: the console (OBE-148 to OBE-156)

[ADR-0030](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md) items 3, 6, 9, 11, 17, 18 and 21 and its [Annex A](../../docs/mvp/adr/0030-suppliers-supply-sources-and-ingestion-engine.md#annex-a-contract-rules) (rules 1.1 to 1.3 and Part 3); the [multi-supplier plan](../../docs/mvp/plans/multi-supplier-plan.md) §4.7 and §4.8. Phase G's nine tasks, merged in waves 78 to 83, changed the console's answers as below, each row with its task; the change-log rows of [`../backend/openapi/README.md`](../backend/openapi/README.md) §6 hold the detail. The customer API's changes are [part 1](api-changes.md) §10; a row that holds in both scopes is in both. An OTA's own source answers as before in every row.

| Change | Schemas, members and operations | Kind | Task |
|---|---|---|---|
| The supply id and the supply label | `supplyId` (optional, `sup_` and 16 characters) on `FlightOffer`, `PricedOffer`, `Booking`, `BookingSummary` and `ConsoleBookingSummary` (`ConsoleBooking` through `Booking`): the id the row was written with, absent for a row stored without one. `supplyLabel` (optional, console scope only) on `FlightOffer`, `PricedOffer`, `ConsoleBookingSummary` and `ConsoleBookingDetails`: `Velexis` for a Velexis source, the supplier's name for the OTA's own source, absent when the id's source cannot be told | additive | OBE-148 |
| The supplier tools | `ConsoleTenant.supplierTools` (OBE-106's member) names the two further refusals below, and that the OTA's own active connection keeps the tools while its source's sales are stopped or switched off | descriptions only | OBE-149 |
| The neutral `ConsoleTenant.supplier` | without an Amadeus account of the OTA's own it names no supplier: `officeIds` empty, `defaultOfficeId` and `queuingOfficeId` `null`, and `connected` true when a supply source sells in the environment; with one it is that connection, as before | descriptions only; an OTA on Velexis supply sees no office id | OBE-149 |
| The refused PNR lookup and raw offers | `console.bookings.findByRecordLocator` (`consoleFindBookingByRecordLocator`) and raw `PricingRequest.amadeusFlightOffers` in a console `flights.price` (`priceFlightOffers`) answer `403 FEATURE_DISABLED` (`details.feature = "console.rawAmadeus"`) to an OTA without an active Amadeus connection of its own, by the rule of the 15 Amadeus tool operations (Annex A rules 1.2 and 1.3) | a listed code on two existing operations | OBE-149 |
| The supplier log | `console.supplierRequests.list` (`consoleListSupplierRequests`) lists the calls of the OTA's own sources only (`supplier_requests.supply_id`, tenant migration `0012`); a call stored before has no supply id and is listed as before | descriptions only | OBE-149 |
| `error.supplier` and the closure's `order_not_found` | `SupplierIssue`: console scope shows `error.supplier` for an OTA's own source only. `console.bookings.closeReview` (`consoleCloseBookingReview`): its `404` for a record locator without an order carries `details.reason` `order_not_found` for every source, and `error.supplier` for an OTA's own source only. The ten supplier-facing codes' texts say "the supplier" (part 1 §10) | texts; a new value of an existing `details.reason` (additive); for `SupplierIssue` a changed meaning (item 18) | OBE-151 |
| The `amadeus` members and the search echo | `FlightOffer.amadeus` and `PricedOffer.amadeus` left out, `Booking.amadeus` `null` and `Dictionaries.amadeus` never answered, as in customer scope (OBE-152); `FlightSearchCriteria.amadeusQuery` and `amadeusBody` `null` when such a source took part in the search, in both scopes (OBE-150) | descriptions only (item 18) | OBE-150, OBE-152 |
| The supplier's warnings and the diagnostics | none of the supplier's in the `warnings` of `FlightSearch`, `UpsellResult`, `PricedOffer`, `AncillaryCatalogue`, `FareRuleSet` and `Booking` (Velexis's own stay on `Booking`, also in the booking `console.bookings.resync` answers); `FlightSearch.diagnostics` absent when such a source took part in the search | descriptions only (item 18) | OBE-152 |
| The `null` and empty members | `ConsoleBookingSummary.amadeusOrderId` in `console.bookings.list` and, since FIX-W85-CONSOLE (2026-12-13, the owner's answer 2), in `console.customers.get`'s `recentBookings`, `ConsoleBookingDetails.amadeusOrderId`, `queuingOfficeId` and `ownerOfficeId`, `ConsoleSupplierSync.lastSupplierRequestId` and `ConsoleBookingEvent.supplierRequestId` are `null`; `ConsoleBookingDetails.automatedProcess` and `recentSupplierRequests` are empty; `ConsoleActor.name` is `Supplier` for the actor type `supplier` | descriptions only (item 18) | OBE-152 |
| The refused order read | `console.bookings.retrieve` (`consoleRetrieveFlightOrder`) answers `409 BOOKING_NOT_MODIFIABLE` with `details.reason` `not_supported` before any supplier call, and `ConsoleBookingActions.canRetrieve` is false with `not_supported` (Annex A rule 1.3) | a refusal under an existing code | OBE-152 |
| The OTA's cost price | `FlightOffer.netPrice`, `PricedOffer.netPrice`, `AncillaryOption.netPrice`, `ConsoleBookingSummary.net` and `ConsoleBookingPricing.net` (with its parts `netBase`, `netTaxes`, `netFees` and `netServices`) quote Annex A rule 3.2: for a Velexis source the price Velexis sets for the OTA, which equals the supplier's net until Velexis's price rules exist (OBE-192); 2026-12-20 (the wave-90 records): since OBE-192 (`a08f4619`) it is the supplier's net plus the adjustment of the Velexis price rule that applies, and the supplier's net when none applies | a changed meaning (item 17, rule 3.2) | OBE-152 |
| The content type in `source` | `FlightOfferSource` with `LCC` and `OTHER` for `FlightOffer.source` and the rule scopes `PricingRuleScope.sources` and `FeeRuleScope.sources` of `console.settings.markupRules.*` and `console.settings.feeRules.*`, which take and match the seven values (part 1 §10) | new values (additive) and a changed meaning (item 17, rule 3.1) | OBE-153 |
| The record locators | `BookingRecordLocator.kind` and the airline's references only for a Velexis source in `Booking.recordLocators`; `ConsoleBookingSummary.recordLocator` quotes Annex A rule 3.3 (part 1 §10). 2026-12-11 (the owner's answer 7, FIX-W84-CONSOLE): every console booking answer (`console.bookings.get` with and without refresh, `console.bookings.list`, and the booking that patch, issue, cancel, resync and the review closure answer) follows the rule, and answers OBE-217's neutral offer ids. 2026-12-13 (the owner's answer 2, FIX-W85-CONSOLE): so do a customer's recent bookings in `console.customers.get` (`ConsoleCustomer.recentBookings`) | a new member (additive) and a changed meaning (item 17, rule 3.3) | OBE-154 |
| The list's record locator filters and the stored events | for a booking a Velexis source supplies, `console.bookings.list`'s `recordLocator` (`ConsoleRecordLocatorFilter`) and the record locators of its `q` match the airline's records only, never the supplier's record; `ConsoleBookingEvent.summary` and `.data` answer a stored line or `data.recordLocator` that names the supplier's record locator without it (at read time; a staff note as written); `ConsoleBookingReviewClosureRequest.outcome` and `.recordLocator`: for such a booking staff ask Velexis support and give the airline's booking code (the owner's answer 11 of 2026-12-13, option (a)); an OTA's own source as before | descriptions only (item 17, rule 3.3) | FIX-W85-CONSOLE |
| Actions a source does not offer | the value `not_supported` of `ConsoleBookingActions.reasons`, answered where `no_amadeus_order` was answered for a missing capability (`canPatch`, `canIssue`, `canResync`, `canRetrieve`), and for a booking of a source Velexis supplies in place of every `no_amadeus_order` (part 1 §9) | a new value of a response enumeration (additive) | OBE-156 |
| Customer scope only | `Checkout.paymentMethods` and `checkout.createPayment`'s `403 FEATURE_DISABLED` (part 1 §9) | none in console scope | OBE-155 |

- Tables: none changed by this section (OBE-149's migration `0012` and OBE-153's `0014` are named in their change-log rows). Errors: none added (`FEATURE_DISABLED` and `BOOKING_NOT_MODIFIABLE` are in the catalogue).
- SDK: [`extensions.md`](../sdk/docs/extensions.md) §4 (`supplyId` and `supplyLabel`, `FlightOfferSource`, `kind`, `not_supported`) and the CHANGELOG's section 1.1.0; the SDK's types follow the generated ones and its methods do not change.

The words of this section are Proposed (lead), made after the owner's go for wave 84 and named in the wave's report, where the owner may change them (SDK-021). 2026-12-13: accepted with the owner's go for wave 85.
