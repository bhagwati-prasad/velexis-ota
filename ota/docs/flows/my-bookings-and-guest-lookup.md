# Flow: my bookings and guest lookup

This flow covers how travellers get back to their bookings on the hosted storefront: customers sign up and sign in with httpOnly cookie sessions and see their upcoming, past and cancelled bookings; guests (no account) reach one booking through the cookie set at booking time or by looking it up with the booking reference and their last name. It is milestone **M3**. The cookie and CSRF design is in [OADR-0006](../adr/0006-storefront-cookie-sessions-and-csrf.md); third-party frontends keep the contract's bearer tokens and `X-Booking-Token`.

Related: [ADR-0008](../../../docs/mvp/adr/0008-identity-accounts-customers-sessions.md), [`../api-changes.md`](../api-changes.md) §2, [SDK guides B1 and B3](../../../docs/velexis-sdk/sdk/docs/), [db README §10](../../../docs/velexis-sdk/db/README.md) (my-trips queries), [`change-and-cancel.md`](change-and-cancel.md).

## 1. Sequence: sign-in and my bookings

```mermaid
sequenceDiagram
  autonumber
  actor T as Traveller
  participant B as Storefront + SDK (cookie mode)
  participant O as OTA API
  participant D as tenant_acme
  participant R as Redis

  B->>O: storefront.get
  O-->>B: config + Set-Cookie __Host-vx_csrf
  T->>B: sign-in form
  B->>O: auth.signIn {email, password, rememberMe} (X-CSRF-Token)
  O->>R: rate limit per IP, lockout counter per e-mail
  O->>D: customer_identities (Argon2id verify), customer_sessions (refresh hash, family)
  O-->>B: AuthSessionInfo + Set-Cookie __Host-vx_at, __Host-vx_rt, new __Host-vx_csrf
  B->>O: bookings.list {timeframe: upcoming} (cookie sent by the browser)
  O->>O: customer guard: JWT from cookie, tid = tenant
  O->>D: bookings_customer_upcoming_idx
  O-->>B: page of bookings
  Note over B,O: 15 minutes later
  B->>O: bookings.get {bookingId}
  O-->>B: 401 TOKEN_EXPIRED
  B->>O: auth.refresh {} (cookie __Host-vx_rt)
  O->>D: rotate refresh token in the family
  O-->>B: Set-Cookie new __Host-vx_at, __Host-vx_rt
  B->>O: bookings.get (retried once)
```

## 2. Sequence: guest lookup

```mermaid
sequenceDiagram
  autonumber
  actor G as Guest
  participant B as Storefront lookup page + SDK
  participant O as OTA API
  participant D as tenant_acme
  participant R as Redis

  G->>B: reference VX9M4TQ7 + last name ROSSI
  B->>O: bookings.lookup {bookingReference, lastName} (Idempotency-Key, X-CSRF-Token)
  O->>R: 5 failures per 15 min per IP and per reference
  O->>D: match reference / record locator / associated record + traveller last name, environment = storefront environment
  alt match
    O->>D: booking_access_tokens (hash, issued_via lookup, 24 h), booking_events booking.lookup
    O-->>B: summary + Set-Cookie __Host-vx_bt (prepended, max 5)
    B->>O: bookings.get {bookingId} (cookie)
  else no match
    O-->>B: 404 NOT_FOUND (same answer for every mismatch)
  end
```

## 3. Steps

1. **Sign-up.** `auth.signUp` creates the customer and identity, records terms and privacy consent (`customer_consents` with `terms_version`, `privacy_version`) and queues `auth.verify_email` (token only in `secret_payload_ciphertext`). The response always opens a session (cookies) at once, whether `require_email_verification` is on or off: the storefront's `emailVerification.policy` is `not_required`, or `required_before_checkout` while the setting is on, never `required_before_sign_in`, so verification blocks only checkout (`403 EMAIL_NOT_VERIFIED`; the price page shows "Verify your e-mail address to book" until the link is opened). The sign-up page keeps its "Check your e-mail" branch for a `required_before_sign_in` answer, which this API never gives. Note (2026-11-23, KI-021 and lead decision (39p), approved by the owner; FIX-W70-STOREFRONT): until then this step said that a session opens only when verification is off.
2. **Verify.** The e-mail link opens `/account/verify.html?token=…`; the page calls `auth.verifyEmail`. Guest bookings whose `contact_email` equals the verified address and that have no customer are attached to the customer (`claimedGuestBookings`), as the contract describes. A booking that the erasure of a deleted account detached is never attached again (its `customer.erased` event, step 9; lead decision (5h) of 2026-11-05, FIX-W43-OTA).
3. **Sign-in.** Argon2id verification; 5 failures lock the identity for 15 minutes (`423 ACCOUNT_LOCKED`). The session family lasts 12 hours, or 30 days with `rememberMe`. The CSRF cookie is rotated, so a value planted before sign-in is useless.
4. **Lists.** `bookings.list` with `timeframe` `upcoming`, `past` or `cancelled` uses the three customer indexes of db README §10, newest departure first for past and cancelled. Only bookings of the storefront's environment are listed. *2026-12-08 (OBE-186, merged in wave 81):* the storefront's My bookings renders the list with the summary's words, then asks `bookings.get` for each live card whose summary cannot tell a ticketless or finalising booking (status `confirmed`, `ticketed` or `partially_ticketed`, with `ticketingStatus` `pending` or the booking `ticketed`), up to 20 calls per page and at most 4 in flight for the whole page, "Load more" included; a failed call keeps the summary's words. A `BookingSummary` member that tells the state stays the owner's later option, and a held booking whose summary `ticketingStatus` is `in_progress` is not fetched (an open point). The lead's ruling on OBE-186's step 5, Proposed (lead), made after the owner's go for wave 81 and named in the wave's report, where the owner may change it. 2026-12-08: accepted with the owner's go for wave 82; the open point of the held booking stays deferred by the owner.
5. **Detail.** `bookings.get` reads the stored booking; `refresh=true` triggers a Flight Order Management GET (rate limited, at most once a minute per booking). `allowedActions` drives the buttons (change contacts, cancel, documents).
6. **Refresh.** On `401 TOKEN_EXPIRED` the SDK calls `auth.refresh` once with cookies and retries the original call; reuse of an old refresh token revokes the whole family (`401 REFRESH_TOKEN_REUSED`, cookies cleared). The browser drops `__Host-vx_at` when its 15 minutes end and keeps `__Host-vx_rt`: a call with the refresh cookie and no access cookie answers `401 TOKEN_EXPIRED` too, so a customer who comes back after an idle period is refreshed, not signed out ([OADR-0006](../adr/0006-storefront-cookie-sessions-and-csrf.md) point 5 as revised on 2026-10-29, FIX-W33-OTA).
7. **Sign-out.** `auth.signOut` revokes the session (or all sessions with `scope: all`) and clears the cookies.
8. **Guest access.** After a guest booking, `checkout.complete` adds `bkg_<id>.<token>` to `__Host-vx_bt` (at most 5 bookings, newest first). The booking page reads `bookingId` from the URL; the backend finds the matching token in the cookie. Lost cookie → lookup.
9. **Account deletion.** `account.delete` soft-deletes the customer at once (db README §7), revokes sessions, clears cookies; bookings stay with `customer_id` kept until the erasure job (`customers.erase`, hourly, OBE-087) erases the customer within the 30 days the deletion promised (`erasureDueBy`): its identities, sessions, reset tokens, consents, preferences and saved travellers are deleted with the customer row, and its checkouts, bookings and payments are detached (`customer_id` NULL) and keep their amounts and references; bookings, and the checkouts that became them, keep their travellers and contacts, while those of its checkouts that never became bookings are deleted and its account e-mails lose their address and variables (the dated note below; [data model §6](../data-model.md#6-retention)). A booking stays detached for good: no later `auth.verifyEmail` of its contact address attaches it to an account. A booking that still waits for payment, tickets or a refund holds the deletion back (`409 ACCOUNT_DELETION_BLOCKED`): live bookings always, test bookings from the test environment, and a `pending` booking whatever its environment (its checkout stays open for the reconciliation, OADR-0003 point 10; lead decision (3) of 2026-10-24, FIX-W29-OTA). The same transaction queues the confirmation `account.deleted` to the address before it was replaced ([OADR-0013](../adr/0013-notifications-and-booking-documents.md) point 4 as revised on 2026-10-24).
10. **Address change.** `account.update` with a new `email` (and the current password) keeps it as `pendingEmail` and sends a verification link to it (`auth.verify_email`); sign-in keeps the current address until `auth.verifyEmail` confirms the new one. The same transaction queues the security notice `account.email_changed` to the current address: when the change was asked for, never the new address, no link that acts on the account (OADR-0013 point 4 as revised on 2026-10-24, FIX-W29-OTA).

**2026-11-05 (lead decisions (5f), (5g) and (5h), FIX-W43-OTA): the erasure of step 9.** `customers.erase` runs every hour (minute 50, UTC) and erases a deleted customer once 30 days less one hour have passed since its deletion, so the erasure always lands before the `erasureDueBy` that account.delete answered and the `account.deleted` e-mail gave; a customer deleted 29 days ago is untouched. Besides the rows of step 9 it removes the address, the variables and the subject of the customer's account e-mails (verification, password reset, address change, deletion: the `notifications` rows stay with the placeholder recipient `erased@erased.invalid` and no personal data; one still pending is cancelled) and the travellers and contacts of its checkouts that never became bookings (a booked checkout keeps them, as the booking keeps its own). Each booking it detaches gets a `customer.erased` event (no actor, no data, staff only), and `auth.verifyEmail` (step 2, `customers.repository.ts` `claimGuestBookings`) skips every booking that carries it: a new account that verifies the erased customer's former address gets none of those bookings, while its ordinary guest bookings are still claimed. Until this note a detached booking was claimed like any guest booking. Details in [data model §6](../data-model.md#6-retention).

**2026-11-05 (lead decisions (7a) and (7b), second set, FIX-W44-OTA): the erasure of step 9.** The cut-off is now 30 days less one hour and five minutes, so a run that starts a few minutes late or works through a batch slowly still erases before `erasureDueBy`; a customer deleted 29 days ago is still untouched. Of the checkouts that never became bookings the erasure also deletes the special requests (`checkout_remarks`) and clears the checkout's IP address and metadata; a booked checkout keeps them. Details in [data model §6](../data-model.md#6-retention).

## 4. Failure handling

| Situation | Answer |
|---|---|
| Wrong password | `401 INVALID_CREDENTIALS`; after 5, `423 ACCOUNT_LOCKED` |
| Unverified e-mail when verification is required before booking | `403 EMAIL_NOT_VERIFIED` on checkout |
| Missing or stale CSRF header | `403 CSRF_TOKEN_INVALID` |
| Expired access token, or the refresh cookie without the access cookie (2026-10-29) | `401 TOKEN_EXPIRED` → automatic refresh |
| Refresh token reused | `401 REFRESH_TOKEN_REUSED`, family revoked, cookies cleared |
| Booking of another customer or tenant | `404 NOT_FOUND` |
| Lookup brute force | `429 RATE_LIMITED` with `Retry-After` |
| Guest cookie has no token for the booking | `401 UNAUTHENTICATED` → the page offers the lookup |

## 5. Tables

`customers`, `customer_identities`, `customer_sessions`, `customer_password_resets`, `customer_consents`, `bookings` and children (read), `booking_access_tokens`, `booking_events`, `notifications`, `idempotency_keys`, `storefront_settings`.

## 6. SDK methods

`auth.signUp`, `auth.verifyEmail`, `auth.resendVerification`, `auth.signIn`, `auth.refresh`, `auth.signOut`, `auth.requestPasswordReset`, `auth.resetPassword`, `auth.changePassword`, `auth.getSession`, `account.get`, `account.update`, `account.delete`, `bookings.list`, `bookings.get`, `bookings.lookup`, `bookings.listEvents`, `bookings.listDocuments`, `bookings.getDocumentDownloadUrl`.

## 7. Tests

- No token in any response body or JS-readable cookie in edge mode; tokens present in bearer mode (same operations, both modes).
- CSRF: header missing, header different from the cookie, wrong `Origin` → `403`; GETs need no header.
- Cookie attributes: `__Host-` prefix, `Secure`, `HttpOnly` (except CSRF), `SameSite=Lax`, `Path=/`, no `Domain`.
- A customer token of tenant A on tenant B's host → `401`/`404`; a test booking is never found from a live storefront.
- Lookup: wrong reference and wrong name give byte-identical `404` bodies (apart from `requestId`).
