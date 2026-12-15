// sign-check.ts: the PKFare fake's check of the legacy signature (X-058 step 3; ota/docs/suppliers/pkfare-facts.md
// PKF-004, stated: `authentication: { partnerId, sign }` in the body, `sign` the lower-case hex MD5 of the partner id
// followed by the partner key). The fake checks it with its own synthetic partner id and key below, never with a
// sample of PKFare's pages (the facts file's rule 5; PKF-108) and never with real credentials: a client under test is
// given these two constants as its account's partner id and key. It is the mode the sandbox accepted on both runs
// (PKF-007, observed) and the only one OBE-159's client sends; Signature V2 (PKF-005) is not built into the fake.
//
// No fact gives PKFare's answer to a wrong legacy `sign` (PKF-006 and PKF-008 give B003 for Signature mode and for a
// partner id that differs from the V2 header), so the fake answers its own refusal (src/fake.ts), not a PKFare code.
// Nothing here logs, returns or stores a partner id or a sign that a request sent.
import { timingSafeEqual } from "node:crypto";
import { legacySign } from "./record";

/** The fake's partner id: synthetic, never a PKFare account. */
export const FAKE_PARTNER_ID = "velexis-pkfare-fake-partner";
/** The fake's partner key: synthetic and public, never a PKFare key. */
export const FAKE_PARTNER_KEY = "velexis-pkfare-fake-key-not-a-secret";

/** The `authentication` object the fake accepts: `{ partnerId, sign }` of its own partner id and key (PKF-004). */
export function fakeAuthentication(): { readonly partnerId: string; readonly sign: string } {
  return { partnerId: FAKE_PARTNER_ID, sign: legacySign(FAKE_PARTNER_ID, FAKE_PARTNER_KEY) };
}

const sameText = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * Whether `body` carries the fake's legacy signature: an `authentication` object whose `partnerId` is the fake's and
 * whose `sign` is the MD5 of that partner id followed by the fake's key. A missing object, another partner id, another
 * sign (an upper-case one included: PKFare's is lower-case hex) and a value of another type all fail.
 */
export function hasFakeSignature(body: unknown): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return false;
  }
  const authentication = (body as Record<string, unknown>)["authentication"];
  if (authentication === null || typeof authentication !== "object" || Array.isArray(authentication)) {
    return false;
  }
  const { partnerId, sign } = authentication as Record<string, unknown>;
  if (typeof partnerId !== "string" || typeof sign !== "string") {
    return false;
  }
  const expected = fakeAuthentication();
  // Both compared, whatever the first gives, so the answer's time says nothing about which part was wrong.
  const partnerMatches = sameText(partnerId, expected.partnerId);
  const signMatches = sameText(sign, expected.sign);
  return partnerMatches && signMatches;
}
