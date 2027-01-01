/**
 * The single redaction list of every Velexis process (ADR-0016, conventions §7).
 *
 * A new sensitive field = a new path here plus a test in `redaction.test.ts`, in the same pull request.
 *
 * pino paths are not recursive: `password` matches only the top level and `*.password` only the second
 * level. The whole `card`, `creditCard` and `formOfPayments` objects are therefore spelt out at the top
 * level and at every nesting depth down to depth 8, because Amadeus-shaped bodies nest deeply
 * (`err.cause.body.data.formOfPayments[0].creditCard`): an Amadeus Flight Create Orders body logged as
 * the value of a key at depth 1 to 6 has its `formOfPayments` at depth 3 to 8. On top of this list, the
 * `err` serializer of `createLogger` drops request and response bodies along the whole `cause` chain.
 *
 * Keep the list ordered from shallow to deep: pino applies the paths in this order, and censoring a whole
 * object first keeps the deeper wildcard paths from walking into it. pino's redactor copies only the
 * branches it expects to change and shares the rest with the logged object, so a deeper path that reached
 * a shared branch would write the censor into the caller's own object.
 *
 * Known upstream limit (pino 9.14 with @pinojs/redact 0.4.0): below a key that also starts a literal path
 * (`documents`, `formOfIdentifications`, `passengers`, `mfa` and `oauth` at depth 1 or 2, `booking` at depth 2, and
 * `req.headers` / `res.headers` when the `req` and `res` serializers are replaced), the redactor copies only along that
 * literal path. A `card`, `creditCard` or `formOfPayments` object nested inside such a branch is still kept out of the
 * line, but the censor is also written into the caller's object. Realistic shapes (identity documents, forms of
 * identification, passengers, MFA and OAuth bodies, header strings) never nest card objects there, and the tests check
 * that every realistic logged object stays unchanged.
 *
 * Identity document numbers (`documents[*].number`) and the numbers of an Amadeus flight order's forms of
 * identification (`formOfIdentifications[*].number`: passport, identity card or driving licence numbers;
 * FIX-W26-SECURITY) are censored at the same depths: as the list itself (depth 1 of the line) and one level down.
 *
 * The platform's paths (platform/docs/architecture.md §8): Stripe secret keys and webhook secrets, bank numbers (a
 * payout account's `iban` and `accountNumber`, and since FIX-W35-PLATFORM, lead decision (2h) of 2026-10-30, its
 * `bic` and `routingNumber`; pino paths are literal, so the snake_case `routing_number` and `account_number` are
 * listed too), recovery codes, TOTP secrets and `otpauth://` URLs, MFA challenge and invitation tokens, the secret
 * variables of an e-mail (`secretData`, and the links with tokens it holds: `verifyUrl`, `resetUrl`, `acceptUrl`;
 * PBE-011), and the `code` and `state` of an MFA or OAuth body. pino paths cannot look at a sibling key, and `code`
 * alone is the error code of every `err` and error envelope, so `code` and `state` are censored only below the keys
 * `mfa` and `oauth`: a body of `verifyMfa`, `stepUp`, `enableMfa` or `completeStripeConnect` that is ever logged goes
 * under one of those two keys (`logger.warn({ mfa: body }, …)`), never under a generic one.
 *
 * The airline card's paths (ota/docs/architecture.md §9, OADR-0004 point 2; OBE-050): the whole `card` object of the
 * airline-card completion body (the `card` paths above), and its fields `holderName`, `expiryMonth` and `expiryYear` at
 * the top level and one level down for a card flattened into another object (`number` and `securityCode` are covered
 * by the card paths and `securityCode`); the headers the storefront edge and Stripe send, `x-velexis-edge`,
 * `x-csrf-token`, `x-booking-token` and `stripe-signature`. A payout account's `holderName` is censored too. The
 * holder and the expiry as Amadeus spells them (`holder`, `expiryDate` of a `creditCard`; FIX-W29-SECURITY) are
 * censored at the same depths for a card flattened into a log object; inside a `creditCard` or below `formOfPayments`
 * they never reach a line, because those whole objects are censored at depths 1 to 8, deeper than the identity
 * document numbers. An `expiryDate` or `holder` of the top level or one level down is censored whatever it belongs to
 * (an identity document's expiry too): logs carry ids and outcomes, not these values.
 *
 * PKFare's credentials (OBE-159 step 2; multi-supplier plan §4.6 and §4.15; ota/docs/suppliers/pkfare-facts.md PKF-004,
 * PKF-009): every PKFare request carries `authentication: { partnerId, sign }` in its body, `sign` being the MD5 of the
 * partner id and the partner key, which is worth as much as the key. The whole `authentication` object, `sign`,
 * `partnerId` and `partnerKey` are censored at the top level and one level down (a body logged as the value of a key).
 * The PKFare client and the platform's balance gateway (PBE-083) log no body; these paths are the safety net. Proposed
 * (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner may change it: the four
 * keys and their two depths, the partner id among them. 2026-12-03: accepted with the owner's go for wave 81.
 *
 * PreciseBooking's travel document numbers (OBE-169; ota/docs/suppliers/pkfare-facts.md PKF-134; the owner's answer
 * of 2026-12-22, "Log redaction (Recommended)"): every PKFare booking request carries each passenger's document number
 * as `cardNum` in `booking.passengers[*]`. It is censored at the depths of the identity document numbers above
 * (`passengers[*].cardNum`, the list as the line's key, and `*.passengers[*].cardNum`, one level down, which covers
 * the request body logged whole), and once more for the body logged as the value of a key
 * (`*.booking.passengers[*].cardNum`). The PKFare client logs no body; these paths are the safety net. Proposed (lead),
 * made after the owner's go for wave 92 and named in the wave's report, where the owner may change it: the three paths.
 * 2026-12-23: accepted with the owner's go for wave 93.
 *
 * Every path costs time on every line (about 0.1 ms per line for this list): log events, not loops.
 */

/** The value that replaces every redacted field in a log line. */
export const REDACT_CENSOR = "[REDACTED]";

/** Every path pino censors, in the syntax of pino's `redact.paths`. */
export const REDACT_PATHS: readonly string[] = Object.freeze([
  // Depth 1: secrets, tokens, bank numbers, recovery codes and card fields at the top level of a log line.
  "password",
  "newPassword",
  "currentPassword",
  "mfaCode",
  "accessToken",
  "refreshToken",
  "portalToken",
  "bookingToken",
  "token",
  "clientSecret",
  "secret",
  "apiKey",
  "securityCode",
  "cvc",
  "cardNumber",
  "certificateNumber",
  "secretKey",
  "webhookSecret",
  "iban",
  "accountNumber",
  "bic",
  "routingNumber",
  "routing_number",
  "account_number",
  "recoveryCode",
  "recoveryCodes",
  "totpSecret",
  "otpauthUrl",
  "mfaChallengeToken",
  "invitationToken",
  "secretData",
  "verifyUrl",
  "resetUrl",
  "acceptUrl",
  "card",
  "creditCard",
  "formOfPayments",
  "holderName",
  "expiryMonth",
  "expiryYear",
  "holder",
  "expiryDate",
  "authentication",
  "partnerId",
  "partnerKey",
  "sign",

  // Depth 2: the same keys one level down, and the code and state of an MFA or OAuth body at the top level.
  "*.password",
  "*.newPassword",
  "*.currentPassword",
  "*.mfaCode",
  "*.accessToken",
  "*.refreshToken",
  "*.portalToken",
  "*.bookingToken",
  "*.token",
  "*.clientSecret",
  "*.secret",
  "*.apiKey",
  "*.securityCode",
  "*.cvc",
  "*.cardNumber",
  "*.certificateNumber",
  "*.secretKey",
  "*.webhookSecret",
  "*.iban",
  "*.accountNumber",
  "*.bic",
  "*.routingNumber",
  "*.routing_number",
  "*.account_number",
  "*.recoveryCode",
  "*.recoveryCodes",
  "*.totpSecret",
  "*.otpauthUrl",
  "*.mfaChallengeToken",
  "*.invitationToken",
  "*.secretData",
  "*.verifyUrl",
  "*.resetUrl",
  "*.acceptUrl",
  "*.card",
  "*.creditCard",
  "*.formOfPayments",
  "*.holderName",
  "*.expiryMonth",
  "*.expiryYear",
  "*.holder",
  "*.expiryDate",
  "*.authentication",
  "*.partnerId",
  "*.partnerKey",
  "*.sign",
  "mfa.code",
  "mfa.state",
  "oauth.code",
  "oauth.state",

  // Depth 3: credential headers (also the first-party edge header, the platform's BFF key of PADR-0019 and the
  // signature of a Stripe webhook), card numbers, the code and state of an MFA or OAuth body one level down, card
  // objects.
  "req.headers.authorization",
  "req.headers.cookie",
  'res.headers["set-cookie"]',
  'req.headers["x-api-key"]',
  'req.headers["x-csrf-token"]',
  'req.headers["x-booking-token"]',
  'req.headers["x-velexis-edge"]',
  'req.headers["x-velexis-bff-key"]',
  'req.headers["stripe-signature"]',
  "*.card.number",
  "*.creditCard.number",
  "documents[*].number",
  "formOfIdentifications[*].number",
  "passengers[*].cardNum",
  "*.mfa.code",
  "*.mfa.state",
  "*.oauth.code",
  "*.oauth.state",
  "*.*.card",
  "*.*.creditCard",
  "*.*.formOfPayments",

  // Depth 4: identity document, form-of-identification and PreciseBooking document numbers, card objects.
  "*.documents[*].number",
  "*.formOfIdentifications[*].number",
  "*.passengers[*].cardNum",
  "*.*.*.card",
  "*.*.*.creditCard",
  "*.*.*.formOfPayments",

  // Depths 5 to 8: card objects, and PreciseBooking's document numbers of a body logged under a key (OBE-169).
  "*.*.*.*.card",
  "*.*.*.*.creditCard",
  "*.*.*.*.formOfPayments",
  "*.booking.passengers[*].cardNum",
  "*.*.*.*.*.card",
  "*.*.*.*.*.creditCard",
  "*.*.*.*.*.formOfPayments",
  "*.*.*.*.*.*.card",
  "*.*.*.*.*.*.creditCard",
  "*.*.*.*.*.*.formOfPayments",
  "*.*.*.*.*.*.*.card",
  "*.*.*.*.*.*.*.creditCard",
  "*.*.*.*.*.*.*.formOfPayments",
]);
