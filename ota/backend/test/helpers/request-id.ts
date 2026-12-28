// Test support: a request id that a test pins on a call with `X-Request-Id` (FIX-W98-REQID-CARD). The API keeps a valid
// incoming id (`REQUEST_ID_PATTERN` of @velexis/logger) and returns it in the `X-Request-Id` header and an error body's
// `requestId`; without one it draws a random v4 UUID, whose hex can spell the digits a test looks for:
// `2f67ab2f-88b1-4111-8813-7c7ab53e5066` holds "4111" (GitHub CI run 52273326441). So a test that scans an answer for a
// card number's digits pins an id of this file, which holds no digit at all.
import { randomBytes } from "node:crypto";

/** The 16 letters that write the random bits of a pinned request id, 4 bits each: never a digit. */
const REQUEST_ID_LETTERS = "ghijklmnopqrstuv";

/**
 * The pinned request id of `bytes`: `vxt-` and two letters of REQUEST_ID_LETTERS per byte, its high 4 bits first (the
 * order of `toString("hex")`, with `0`–`9a`–`f` read as `g`–`v`).
 */
export function requestIdLettersOf(bytes: Uint8Array): string {
  return `vxt-${[...bytes]
    .map((byte) => `${REQUEST_ID_LETTERS.charAt(byte >> 4)}${REQUEST_ID_LETTERS.charAt(byte & 15)}`)
    .join("")}`;
}

/** A fresh request id to pin on a call: 128 random bits as 32 letters, 36 characters like a UUID. */
export function letterRequestId(): string {
  return requestIdLettersOf(randomBytes(16));
}
