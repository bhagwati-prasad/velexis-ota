# Storefront pages, part 2: bookings, account and content

This page specifies the remaining pages of the hosted storefront: my bookings, the booking detail page with documents, contact changes and cancellation, guest lookup, sign-in, sign-up, e-mail verification, password reset, the account page, content pages from the storefront settings, and the not-found and error pages. For each page it gives the URL, purpose, the SDK calls in order and the states to render. Part 1, [`pages.md`](pages.md), covers shopping and checkout and lists the states every page shares (suspended tenant, unknown host, service unavailable, rate limit, test mode).

Related: flows [my bookings and guest lookup](../../docs/flows/my-bookings-and-guest-lookup.md), [change and cancel](../../docs/flows/change-and-cancel.md), [ticketing and documents](../../docs/flows/ticketing-and-documents.md); SDK guides [B1](../../../docs/velexis-sdk/sdk/docs/B1.md) §3–§4 and [B3](../../../docs/velexis-sdk/sdk/docs/B3.md) §3–§4; [OADR-0006](../../docs/adr/0006-storefront-cookie-sessions-and-csrf.md) (cookies), [OADR-0012](../../docs/adr/0012-storefront-settings-assets-and-pages.md) (content pages); reference pages of the [Next.js example](../../../docs/velexis-sdk/examples/next-storefront/app/) (`bookings/`, `account/`); [storefront README](../README.md).

## 1. Who can open what

| Page | Visitor | Guest (booking cookie) | Customer (session cookies) |
|---|---|---|---|
| `/bookings.html` | → sign-in with `next` | → lookup | ✓ |
| `/booking.html?id=…` | → lookup | ✓ for bookings in `__Host-vx_bt` | ✓ own bookings |
| `/lookup.html` | ✓ | ✓ | ✓ |
| `/account/` | → sign-in with `next` | → sign-in | ✓ |
| `/account/sign-in.html`, `sign-up.html` | ✓ | ✓ | → `/account/` |

Sessions and guest tokens are cookies set by the API; the page only learns the outcome (`auth.getSession` → `401` means signed out). Access to a booking of another customer or tenant answers `404`, shown as "Booking not found".

## 2. My bookings: `/bookings.html?tab=upcoming|past|cancelled` (M3)

**Purpose.** The signed-in customer's trips in three tabs.

**SDK calls**

1. `boot()` with `auth.getSession`; no session → `/account/sign-in.html?next=/bookings.html`.
2. `bookings.list({ timeframe: tab, limit: 20 })`; "Load more" uses `page.next()`. Default sort per tab (upcoming by departure, past and cancelled newest first).

| State | Shows |
|---|---|
| Empty upcoming | "No upcoming trips", search link, "Booked as a guest? Find your booking" (lookup) |
| Empty past or cancelled | Short empty message |
| Card per booking | Reference, route, dates, travellers count, status badge (confirmed, ticketed, pending, cancelled; "cancellation requested" on the booking page, see below) |
| Ticketing `failed` on a live booking (OFE-033) | A warning: the API's `ticketing.message` (the summary's "There is a problem with your tickets." until the booking is read) and "Please contact us at <support address>." |
| `401 TOKEN_EXPIRED` | Handled by the SDK (one refresh, retry); refresh failure → sign-in with `next` |

How the page decides (OFE-015, `bookings.html`, `src/pages/bookings.js`, `partials/templates/booking-row.html`):

- **Who.** A signed-in customer only. Anybody else is sent on with `location.replace`: to sign-in with `next` back to the tab, or to `/lookup.html` when the OTA has no customer accounts. The guest cookie `__Host-vx_bt` is httpOnly, so the page cannot tell a guest from a visitor; sign-in and the header both offer the lookup.
- **Tabs.** Three links (`?tab=upcoming|past|cancelled`, anything else is `upcoming`), the current one with `aria-current="page"`, so each tab has its own address, history entry and reload. `bookings.list({ timeframe, limit: 20, sort })` spells out the API's default order of each tab (`departure` for upcoming, `-departure` for past and cancelled). "Load more" appends `page.next()` and moves the focus to the first new card; a `401` of either call (the session ended after the SDK's one refresh) goes to sign-in.
- **Cards.** Route (`CDG → New York (JFK)`, the code alone without a city name), dates (`returnAt` for a return), "N travellers: <lead traveller>", reference, total, and the status as a word and a colour (`bookingStatus.*` of `lib/i18n.js`): "Being confirmed", "Confirmed", "Ticketed", "Partly ticketed", "Cancelled"; a schedule change or tickets still being issued add a line. `BookingSummary` has no field for a cancellation that waits for the staff, so the list shows such a booking by its status and the booking page says "Cancellation requested".
- **Ticketing problems (OFE-033).** A live card whose `ticketingStatus` is `failed` never says "Tickets are being issued": it carries a warning, first the summary's general sentence with the OTA's support address as text (the card is one link, so the address is not a link of its own; the footer has it as one), then, once `bookings.get` answers (as for OBE-186's cards, within the same bound of 4), the API's `ticketing.message` with the support address. A card whose tickets wait for the staff (`manual_review`) is read too and shows the API's line alone, which claims nothing about tickets. The warning goes before a schedule change, a manual review's line after one; a booking read again that is no longer `failed` drops the warning. The state comes from the API's statuses and line only. Proposed (lead), made after the owner's go for wave 84, where the owner may change it: the extra calls, the order of the notices and the words. 2026-12-13: accepted with the owner's go for wave 85.

## 3. Booking detail: `/booking.html?id=bkg_…` (M3)

**Purpose.** Everything about one booking, and the self-service actions its `allowedActions` permit.

**SDK calls**

1. `bookings.get({ bookingId })`: itinerary, travellers (documents masked), contacts, totals, payments summary, tickets, `allowedActions`, `version`. A "Refresh from airline" link calls `bookings.get({ bookingId, refresh: true })` (the API throttles it to once a minute).
2. `bookings.getTicketingStatus({ bookingId })` while tickets are not final, polled as on the confirmation page.
3. **Documents**: `bookings.listDocuments({ bookingId })`; "Download" calls `bookings.getDocumentDownloadUrl({ bookingId, documentId })` and navigates to the returned short-lived URL.
4. **Change contacts** (if allowed): a dialog with the contact form, `bookings.update({ bookingId, ifMatch: version, contacts })`.
5. **Cancel** (if allowed and `features.selfServiceCancellation`): `bookings.quoteCancellation({ bookingId })` shows the **refund preview** (mode `release`, `void`, `request_only` or `not_allowed`; refund amount, fees, deadline of the quote); confirming calls `bookings.cancel({ bookingId, ifMatch: version, reasonCode, comment, expectedRefund })`.
6. **Fare rules**: `bookings.getFareRules({ bookingId })` in a disclosure.
7. **Timeline**: `bookings.listEvents({ bookingId })` (customer-visible events only).

| State | Shows |
|---|---|
| `401 UNAUTHENTICATED` without session or guest token | "Find your booking" with the lookup form |
| `404 NOT_FOUND` | "Booking not found" |
| Ticketing pending or delayed | Banner "Tickets are being issued; we will e-mail you" |
| Ticketing `failed` on a live booking (OFE-033) | The banner as a warning: the API's `ticketing.message` (the latest poll's, else the booking's; "Your e-tickets are not issued yet. Our team is working on your booking." when it gives none) and "If you have questions, please contact us at <support address>." with a `mailto:` link; never "Tickets are being issued" |
| Ticketing `manual_review` (OFE-033) | The banner with the API's line alone ("Our team is looking after your booking. We will e-mail you." when it gives none): nothing about tickets |
| Quote mode `request_only` | "We will send your request to the airline; refunds follow the fare rules" before confirming, and the note "Our travel agency handles this cancellation with the airline. Sending the request does not cancel or refund anything yet: we will e-mail you when it is done." (OFE-033) |
| `canCancel: false` on a live booking without a cancellation under way (OFE-033) | A sentence for every value of `reasons.canCancel` (below); the reasons that close it for good add "This booking can no longer be cancelled online" with the support contact; an unknown value gets that general block alone |
| Quote mode `not_allowed` | Cancel button replaced by "This booking can no longer be cancelled online", support contact |
| `409 REFUND_AMOUNT_CHANGED` | New refund shown; confirm again |
| `409 BOOKING_NOT_MODIFIABLE` / `BOOKING_ALREADY_CANCELLED` | Reload, actions hidden |
| `412 PRECONDITION_FAILED` | "The booking changed", reload and retry |
| `422 CONTACT_DATA_INVALID` | Field errors in the dialog |
| `403 FEATURE_DISABLED` (traveller documents, loyalty) | Those edits are not offered in the MVP ([scope §3.3](../../docs/scope.md#33-b3-checkout-payments-bookings-24-21-mvp-3-deferred)) |
| `409 DOCUMENT_NOT_READY` | "The document is being prepared, try again in a minute" |

Not offered in the MVP: changing traveller documents, buying extras after booking (`bookings.getAncillaries`, `addAncillaries`, `createPayment` are deferred).

How the page decides (OFE-015, `booking.html`, `src/pages/booking.js`, `src/components/cancel-dialog.js`, `src/components/booking-timeline.js`, `partials/templates/document-row.html`):

- **Controls follow `allowedActions` exactly** (`ACTION_CONTROLS`): "Change contact details" for `canModifyContacts`, "Cancel booking" for `canCancel`, "Refresh from airline" for `canRefresh`, a "Download" button per ready document for `canDownloadDocuments`. The actions the MVP does not offer here (`canModifyTravelerDocuments`, `canModifyLoyaltyPrograms`, `canAddAncillaries`, and `canAddRemarks`: special requests are made at checkout) have no control, whatever they say. `storefront.get` carries no `selfServiceCancellation` switch: the API applies it to `canCancel` (reason `disabled_by_ota`). A live booking that cannot be cancelled for a reason the traveller cannot change (`flown`, `too_close_to_departure`, `disabled_by_ota`, `ticketed_non_refundable`, `not_offered_by_airline`, and since OFE-033 `not_supported`, OBE-156's value for a source that cannot do it) says "This booking can no longer be cancelled online" with the support address. Since OFE-033 "Manage your booking" also has a sentence for every value of the contract's `BookingAllowedActions.reasons` when it is why `canCancel` is false (`booking.cancelReason.<value>` of `lib/i18n.js`, the list `CANCEL_REASONS` of `booking.js`): `cancelled` "This booking is cancelled.", `failed` "This booking did not go through.", `pending` "Something about this booking is still being processed. You can cancel it online once that is done." (an earlier cancellation in flight, no order yet, or, since OBE-156, a ticketing request in flight), `flown` "Part of the trip has already been flown.", `too_close_to_departure` "The first flight leaves in less than 3 hours.", `disabled_by_ota` "Online cancellation is not offered for this booking.", `ticketed_non_refundable` "Your tickets are issued and the fare cannot be refunded.", `not_ticketed` "You can cancel this booking online once your tickets are issued.", `throttled` "Please try again in a minute.", `not_offered_by_airline` "The airline does not offer online cancellation for this booking.", `not_supported` "This booking cannot be cancelled online."; `pending`, `throttled` and `not_ticketed` pass, so they get no support block, and a value the page does not know gets the general block with the support address alone. A cancellation already waiting for the staff (the cancellation block) and a booking that is not live (its status and banner) add nothing. The text for `not_supported` is the note of 2026-12-10 in OFE-033's block, accepted with the owner's go for wave 84; the sentences and which reasons close cancellation for good are Proposed (lead), made after the owner's go for wave 84, where the owner may change them. 2026-12-13: accepted with the owner's go for wave 85.
- **The cancellation block** shows `booking.cancellation` as bookings.get answers it since FIX-W28-CANCEL: a cancelled booking ("This booking is cancelled", the date in the OTA's time zone, and what happens to the money by `refundStatus`: released authorisation, refund on its way or done with its amount, staff checking it), or, on a live booking, a cancellation that waits for the staff or the airline ("Cancellation requested", the request's date, the estimated refund), which also makes the status badge "Cancellation requested".
- **Banner.** "We are confirming your booking with the airline" for a pending booking, "did not go through, you have not been charged" for a failed one, "Tickets are being issued; we will e-mail you" while the tickets are not issued (pending, in progress, partly issued). Since OFE-033 a ticketing that `failed` is a problem state (the lead's proposal of the note of 2026-11-25, accepted with the owner's go for wave 84): the banner is a warning with the API's line and the support address, never "Tickets are being issued"; tickets waiting for the staff (`manual_review`) show the API's line alone. Both from the API's statuses and line only: no page tests a supplier's name or a `supplyId`. While the booking or its tickets are pending or in progress, `bookings.getTicketingStatus({ bookingId })` is polled after each answer's `pollAfterSeconds` (10 s for a pending booking without one; at most 30 minutes for a pending booking and 10 for tickets); once decided the booking, its documents and its history are read once more, and polling does not start again from that read.
- **Documents.** `bookings.listDocuments({ bookingId, limit: 20 })` when `canDownloadDocuments`; ready documents get a "Download" button (an `aria-label` with the kind and file name), documents being generated say "Being prepared", superseded and failed ones are not shown. A click asks `bookings.getDocumentDownloadUrl` every time (never before a click, never kept: the signed URL expires after 5 minutes) and navigates to it only when it is a path of this storefront (`/api/v1/files/…?exp=…&sig=…`) or an absolute URL of this origin. `409 DOCUMENT_NOT_READY` and the other failures are said next to the document. Without `canDownloadDocuments`, the section says why (`not_ticketed`, `pending`). The confirmation page's "Your documents" link (`#documents`) focuses the section.
- **Change contact details.** A native `<dialog>` with the primary contact (first and last name, e-mail, calling code, mobile). `bookings.update({ bookingId, ifMatch: version, contacts })` sends the whole list because Amadeus replaces it: the primary contact first with the typed values (its other fields kept, a cleared phone dropped), then the other contacts (an invoice contact) as they are, without ids or empty fields. Success closes the dialog and says where the confirmation went; `422 CONTACT_DATA_INVALID` marks the fields (`/contacts/0/…`) and focuses the summary; `409 VERSION_CONFLICT` reloads the booking with `refresh: true` and `412 PRECONDITION_FAILED` without, keeping what was typed for another save with the new version; `409 BOOKING_NOT_MODIFIABLE` / `BOOKING_ALREADY_CANCELLED` close the dialog and reload (the button goes); `504 SUPPLIER_TIMEOUT` reloads the booking as recorded and says the airline has not confirmed yet.
- **Cancel.** The dialog quotes (`bookings.quoteCancellation`) and shows the mode's sentence (`release`, `void` with its deadline, `refund`, `request_only`; for `request_only`, before the request is sent, also the note that the travel agency handles the cancellation with the airline and that nothing is cancelled or refunded yet, OFE-033), the refund of what was paid, what is kept (airline penalty, fees), one line per traveller when there are several, and the quote's validity; `not_allowed` replaces the form with its reason and the support address (reason `cancelled`: "This booking is cancelled"). A reason is required, the message optional (500 characters). `bookings.cancel({ bookingId, ifMatch: version, reasonCode, comment, expectedRefund })` uses 90 s and the idempotency key `cancel-<bookingId>-<version>-<hash>`, the hash (FNV-1a, 8 hex digits) of the reason, message and refund sent: a double click, a Retry or a reload of the same request replays the first outcome, while a request with another amount gets a new key, because the API keeps a final `409` for 24 hours and would answer the same key with another body `409 IDEMPOTENCY_KEY_REUSED` (a refinement of the `cancel-<bookingId>-<version>` of SDK guide B3 §4.5). `409 REFUND_AMOUNT_CHANGED` says "The refund changed from X to Y", quotes again (or takes `details.newRefund` when the quote fails) and asks again; `412` / `409 VERSION_CONFLICT` reload the booking and quote again for its version; `409 BOOKING_NOT_MODIFIABLE` (with the sentence of its `details.reason`) and `403 FEATURE_DISABLED` replace the form with "This booking can no longer be cancelled online" and the support address, `409 BOOKING_ALREADY_CANCELLED` with "This booking is cancelled", and all of them reload the booking (its actions go); `504 SUPPLIER_TIMEOUT` says the airline has not confirmed the cancellation yet and reloads the booking (its pending cancellation), never sending again; `503` and other passing failures keep the form with Retry of the same request. While the request is on its way the dialog cannot be closed.
- **Fare rules** load once, when "Changes and refunds" is first opened (`bookings.getFareRules`, cached by the API), with the price page's wording. The page asks through the storefront's client with the SDK's automatic retries off (`rulesClientOf`: `withOptions({ maxRetries: 0 })`, every other option kept; lead decision (15k) of 2026-11-11, FIX-W48-OTA), so every `429` reaches it at once. A `429 RATE_LIMITED` whose `Retry-After` is at most 10 s waits it, with the loading state shown, and asks once more (FIX-W46-OTA). A longer `Retry-After`, or none, asks nothing more: the disclosure says "The fare rules will be available in about a minute" (above 90 s, in its seconds rounded up to whole minutes: "in about 3 minutes") with Retry, enabled once the `Retry-After` has passed; so does a second `429`. Any other failure shows "The fare rules could not be loaded right now" with Retry at once (lead decision (13e) of 2026-11-10, FIX-W47-OTA). The API answers that `429` for a booking synchronised less than 60 s ago whose fare rules it has not stored yet, with the seconds left as `Retry-After` (`customer-bookings.service.ts`). So the API gets one call for a `429` with a `Retry-After` above 10 s or without one, and two for one of 10 s or less: a booking just made shows the message when its rules are opened in about its first 50 s, and in its last 10 s the loading state until the page's own retry gets them. (Before FIX-W48-OTA the SDK waited out a `Retry-After` of up to 30 s itself and asked again, at most twice, `ota/sdk/src/internal/http.js`.) **History**: `bookings.listEvents({ bookingId, limit: 20 })`, newest first, each with its time in the OTA's time zone and the API's `summary`; "Show earlier events" appends `page.next()`.
- **Refresh from airline** asks `bookings.get({ bookingId, refresh: true })`; an airline that does not answer keeps the saved booking and says so.

## 4. Guest lookup: `/lookup.html` (M3)

**Purpose.** Find a booking made as a guest, or on another device.

**SDK calls.** `bookings.lookup({ bookingReference, lastName })`. In cookie mode the API adds the token to `__Host-vx_bt` and returns `bookingToken: null`; the page then goes to `/booking.html?id=bkg_…`.

| State | Shows |
|---|---|
| `404 NOT_FOUND` | One message for a wrong reference and a wrong name: "We could not find a booking with these details" |
| `429 RATE_LIMITED` | "Too many attempts, try again in N minutes" |
| `400 VALIDATION_FAILED` | Field errors |

How the page decides (OFE-016, `lookup.html`, `src/pages/lookup.js`):

- **Who.** Everybody: a guest who lost the booking's cookie, a traveller on another device, a customer who booked as a guest. Below the form a visitor is offered sign-in to My bookings and a signed-in customer a link to My bookings (neither without customer accounts).
- **The request.** The reference loses the spaces a copy from an e-mail may bring and goes out in capitals (the API compares it case-insensitively), the last name trimmed. `bookings.lookup({ bookingReference, lastName })` carries a new idempotency key for every submit (`crypto.randomUUID()`): the API keeps an answer under its key for 24 hours, so a corrected name with the first try's key would replay that `404` (or answer `409 IDEMPOTENCY_KEY_REUSED`); the SDK's own retries of one submit keep its key. A second submit while one runs sends nothing. Success opens `/booking.html?id=bkg_…` (only an id of the contract's pattern); the guest token is in the httpOnly `__Host-vx_bt` cookie and never in the page.
- **One message for every mismatch.** Every `404` shows "We could not find a booking with these details" with the same hint, focuses it and marks neither field, whatever its body carries (no `fieldErrors`, `details`, message or request id of it is shown), so a wrong reference, a wrong name and both look the same. The typed values stay for a correction. Only the format checks before any request (nothing empty, a reference of 5 to 10 letters and digits, a last name of at most 60 characters) and the API's `400` mark a field, through the error summary of `lib/forms.js`.
- **Too many attempts.** `429` says the wait of `retryAfterSeconds` ("try again in N minutes", in seconds under a minute) and disables the button until it has passed; a submit by the Enter key or a script does nothing meanwhile. Then the message goes, the button comes back and the live region says "You can try again now". A `429` without a wait says "try again later" and leaves the button on.
- **Other failures** show the shared states: "not available right now" for `503` and connection failures, "Something went wrong" with the request id and the support address for anything else.

## 5. Authentication pages (M3)

All forms keep paste and password managers working (`autocomplete="email"`, `current-password`, `new-password`). A `next` parameter is accepted only as a relative path starting with a single `/`.

| Page | SDK calls | States |
|---|---|---|
| **Sign in** `/account/sign-in.html?next=…` | `auth.signIn({ email, password, rememberMe })`; success → `next` or `/account/` | `401 INVALID_CREDENTIALS` (generic message), `423 ACCOUNT_LOCKED` (wait 15 min), `403 EMAIL_NOT_VERIFIED` (resend link) |
| **Sign up** `/account/sign-up.html` | `auth.signUp({ email, password, firstName, lastName, termsVersion, marketingConsent, returnPath })` with the terms version of `config.legal`; a session always opens → `next`: with `require_email_verification` on the customer is signed in and verification blocks only checkout (`403 EMAIL_NOT_VERIFIED`), since the API never answers `emailVerification.policy` `required_before_sign_in`; the page keeps its "Check your e-mail" branch for such an answer (KI-021, lead decision (39p) of 2026-11-23, FIX-W70-STOREFRONT) | `409 EMAIL_ALREADY_REGISTERED` (sign-in and reset links), `422 PASSWORD_TOO_WEAK` (rules shown up front: at least 10 characters, not a common password) |
| **Verify** `/account/verify.html?token=…` | Reads the token, removes it from the URL (`history.replaceState`), `auth.verifyEmail({ token })`; shows `claimedGuestBookings` when guest bookings were attached | `400 VERIFICATION_TOKEN_INVALID` (expired or used): resend form with `auth.resendVerification({ email })` |
| **Forgot password** `/account/forgot-password.html` | `auth.requestPasswordReset({ email })` | Always the same "If an account exists, we sent a link" message (no account probing) |
| **Reset password** `/account/reset-password.html?token=…` | Token read and removed from the URL, `auth.resetPassword({ token, newPassword, signIn: true })`; success → sign-in (or signed in when the API opens a session) | `400 PASSWORD_RESET_TOKEN_INVALID` (request a new link), `422 PASSWORD_TOO_WEAK` |

Rate limits (`429`) show the shared message. The exact request field names are those of the generated types (`SignUpRequest`, `SignInRequest`, `PasswordResetConfirmRequest`); the lists above are reading aids.

How the pages decide (OFE-009, `src/pages/account-*.js`, `src/lib/session.js`):

- **On the primary host** (M5, OFE-021, [OADR-0006](../../docs/adr/0006-storefront-cookie-sessions-and-csrf.md) Follow-ups). Cookies are host-only, so sessions are created on the OTA's primary host only. When `storefront.get` names a custom domain as primary (`primaryUrl` and the `domains` entry of kind `custom` marked `primary`) and sign-in or sign-up opens on the OTA's sub-domain (the `domains` entry of kind `subdomain`), `boot()` sends the page to the same path on the primary host with `location.replace`, query (with `next`) and fragment kept, before `auth.getSession` and before the page module runs (`src/lib/primary-host.js`). It never goes to any other host: a configuration whose `primaryUrl` and `domains` disagree, a custom domain, an unlisted host (the dev server) and every other page stay where they are, so the other pages work on both hosts.
- **Where success leads.** `next` when it is a path on this storefront, `/` for anything else (`next=https://evil.example`), `/account/` without `next`. A signed-in customer who opens sign-in or sign-up goes there at once. The links between sign-in, sign-up and the password reset keep `next`, and sign-up and the e-mail requests send it as `returnPath` only when it fits the contract's pattern (a comma list such as `stops=0,1` does not, and is left out).
- **Cookie mode.** `auth.signUp` and `auth.resetPassword` resolve with `session: null` whatever happened, so sign-up goes on unless `emailVerification.policy` is `required_before_sign_in` ("Check your e-mail" with the masked `sentTo`), and the reset page asks `auth.getSession` afterwards: signed in, on to `next`; otherwise "Your new password is saved" with a sign-in link.
- **Tokens.** The page module takes `token` out of the address bar before `boot()` runs, so no request of the page carries it in its `Referer`. The requests the browser makes before the module runs (the module itself, its preloads, the stylesheet) still see the address with the token, so `verify.html` and `reset-password.html` set `<meta name="referrer" content="strict-origin">` first in their head: those requests send the origin alone, and the token never reaches an access log. Not `no-referrer`, which would make the SDK's `mode: "same-origin"` writes send `Origin: null` and fail the CSRF check. A missing token, or one that does not match the contract's `vt_…` / `pr_…` pattern, is not sent: the page offers a new link at once. `422 PASSWORD_TOO_WEAK` keeps the reset token for another try.
- **Messages.** `INVALID_CREDENTIALS` is one message for a wrong address and a wrong password, with the attempts left when three or fewer remain and a password-reset link; `ACCOUNT_LOCKED` shows `details.lockedUntil` in the OTA's time zone; `PASSWORD_TOO_WEAK` names the first rule of `details.violations` on the password field and never quotes the password; a `/termsVersion` error also forgets the cached configuration so that a reload shows the current terms. Without customer accounts (`features.customerAccounts = false`) the forms are not offered; the verification link still works.
- **Account menu** (the header, every page): signed out, "Sign in" with `next` back to the page; signed in, "Hi, <first name>", "My account" and "Sign out" (`auth.signOut()`, then `/`; a `401` counts as already signed out, any other failure keeps the menu and says so).

## 6. Account: `/account/` (`account/index.html`, M3)

**Purpose.** The customer's profile and session controls.

**SDK calls**

1. `account.get()`: name, e-mail, phone, verification state, `version`.
2. **Profile**: `account.update({ ifMatch: version, firstName, lastName, phone, … })`.
3. **E-mail address**: `account.update({ ifMatch: version, email, currentPassword })`; the new address is `pendingEmail` until the link sent to it is opened.
4. **Password**: `auth.changePassword({ currentPassword, newPassword, signOutOtherSessions })`; the API rotates the session cookies.
5. **Sign out**: `auth.signOut()`; **sign out everywhere**: `auth.signOut({ scope: "all" })`. Both clear the cookies and return to `/`.
6. **Delete account**: a confirmation dialog that asks for the password, then `account.delete({ currentPassword, reason })` (immediate soft delete); bookings stay retrievable through lookup.

| State | Shows |
|---|---|
| `412 PRECONDITION_FAILED` | "Your profile was updated elsewhere", Reload; the typed values stay |
| `422 CURRENT_PASSWORD_INCORRECT` | Field error on the current password (e-mail change, password change, deletion) |
| `409 EMAIL_ALREADY_REGISTERED` | Field error on the new address |
| `429 RATE_LIMITED`, `details.reason: password_attempts` | "Too many wrong passwords", how long to wait (`Retry-After`) and a password-reset link (e-mail change, deletion) |
| `429 RATE_LIMITED`, `details.reason: verification_email` | "We sent a link a moment ago", wait a minute |
| `423 ACCOUNT_LOCKED` | "Too many wrong passwords" with `details.lockedUntil` and a password-reset link (password change) |
| `422 PASSWORD_TOO_WEAK` | The broken rule on the new password (`sameAsCurrent` included) |
| `409 ACCOUNT_DELETION_BLOCKED` | The bookings of `details.bookingIds` (links to their pages) and the support contact |
| `401` while the page is open | "Your session has ended" with a sign-in link back to `/account/`; the typed values stay |
| Unverified or pending e-mail | Banner with "Send the link again" |

How the page decides (OFE-010, `src/pages/account-index.js`, `src/components/dialog.js`):

- **Who gets in.** A visitor (no session from `boot()`), and a `401` of `account.get`, goes to `/account/sign-in.html?next=/account/` with `location.replace`; without customer accounts the page shows the shared "not available" state.
- **Profile.** Save sends only the fields that differ from the profile as read (names trimmed, the phone compared without spaces, dots, hyphens and brackets, the calling code without its `+`); nothing changed sends nothing. Clearing both phone fields sends `phone: null`, clearing the date of birth `dateOfBirth: null`. The calling code (an optional `+` and one to three digits, the contract's `AmadeusPhone.countryCallingCode` since FIX-W30-OTA, `1` included) goes out as `+<digits>` (the API drops the `+`), the device type as `MOBILE`. A blank name or half a phone number is marked before any request.
- **Stale version.** `412` keeps everything typed; Reload calls `account.get`, takes the new `version` and the new values of the fields the customer did not touch, and keeps the typed ones, so a second Save sends them on the new version. The e-mail change shares the version and the same Reload.
- **E-mail.** The current address again, with no change pending, is refused on the page; with a change pending it withdraws it. The banner names the pending address ("until you open it, you sign in with …"), or the unconfirmed one; "Send the link again" calls `auth.resendVerification({ returnPath: "/account/" })` without an address (the API sends to the pending address, else the unconfirmed one).
- **Deletion.** The native `<dialog>` takes the focus to the password field, closes on Escape and "Keep my account" (not while the request runs; a browser that closes it anyway on a repeated Escape sees it open again when the deletion fails, with the reason), forgets the password when it closes, and gives the focus back to the button that opened it. `reason` is sent only when chosen; `exportData` is never sent (the API answers `403 FEATURE_DISABLED` while exports are deferred), so the page asks the customer to write to the support address for a copy first. On success the header's account menu shows "Sign in" at once and the page goes to `/` with `location.replace`.
- **Passwords** are read from their form for the one call, cleared after a success and when the deletion dialog closes, and never stored or logged; every password field keeps paste and password managers (`current-password`, `new-password`).

**Saved travellers** (`/account/travellers.html`) and **preferences** are **later**: their operations are deferred (`features.savedTravelers = false`) and the account page shows no link to them in the MVP.

## 7. Content pages: `/p/<slug>` (`p.html`, M4)

**Purpose.** The OTA's own pages: about, terms, privacy, cookies, refund policy, imprint, FAQ ([OADR-0012](../../docs/adr/0012-storefront-settings-assets-and-pages.md)).

**SDK calls**

1. `storefront.getPage({ slug })` with the slug from `location.pathname` (`/p/<slug>`, which Caddy rewrites to `p.html`; one trailing slash and upper case are accepted, as Caddy's matcher accepts them). The title is the `h1` and the document title; the article's `lang` is the page's `locale`.
2. `lib/blocks.js` renders `blocks` (`heading`, `paragraph`, `list`, `image`, inline `text`, `strong`, `em`, `link`) with `createElement` and text nodes, never `innerHTML`; heading levels stay 2 to 4 (the title is the only `h1`). Images use the same-origin asset URL only (`/api/v1/assets/<tenantKey>/<assetId>.<ext>` of this OTA; any other image is left out). Links are re-checked (`https:`, `mailto:`, `tel:`, `/p/<slug>`, at most 2048 characters): `https:` links get `rel="noopener noreferrer"`, and a link that fails (`javascript:`, `data:`, `http:`, another path) is rendered as its plain text.
3. The footer of every page that `boot()` starts lists `storefront.listPages` entries with `showInFooter` (in the API's order, kept in `sessionStorage` for 5 minutes like the configuration; a failure is ignored), after the legal links of `config.legal` (external URLs or the OTA's own `/p/<slug>` pages, never listed twice) and before the help centre. The link to the page being shown carries `aria-current="page"`. The airline-card page does not run `boot()` ([OADR-0017](../../docs/adr/0017-airline-card-form-isolation.md); `src/pages/checkout-pay-airline.js`): its footer keeps the partial's static links.

| State | Shows |
|---|---|
| Loading | A skeleton (`aria-hidden`); the live region says "Loading" while boot reads the configuration |
| `404 NOT_FOUND`, or a slug the API refuses | The 404 page content in place (status stays 200 because the HTML is static; the page sets `noindex`) |
| An address without a valid slug (`/p/`, `/p.html`, `/p/a/b`) | The same 404 content, without a request |
| `503`, connection failure, `429`, `500` | The shared inline state with Retry (`500` with the request id); its text is the document title and the live region announces it |
| `403 TENANT_SUSPENDED`, `HOST_NOT_ALLOWED` | The shared state without Retry, its text the document title and announced |
| Before M4 | No `/p/` links; legal links point to the OTA's external URLs from the configuration |

## 8. Not found and error pages (M2)

| Page | When | Content |
|---|---|---|
| `/404.html` | Caddy `handle_errors 404` for unknown paths (`/p/<slug>` is rewritten to `p.html` first) | Branded header and footer (boot runs), "Page not found", search form and home link |
| Full-page states (no separate file) | Boot errors: suspended tenant, unknown host, service unavailable | Rendered into `main` by `boot()` ([part 1 §2](pages.md#2-states-every-page-shares)) |
| Inline error | Any unexpected `VelexisError` | "Something went wrong" with the `requestId` for support, Retry; never a stack trace or raw supplier text |
