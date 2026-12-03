// PKFare's legacy signature (OBE-159 step 2; ota/docs/suppliers/pkfare-facts.md PKF-004, stated; PKF-007, observed in
// the sandbox on 2026-12-02 and assumed for production): every request carries `authentication: { partnerId, sign }`
// first in its JSON body, `sign` being the lower-case hex MD5 of the partner id followed by the partner key. The sign is
// the same on every request and is worth as much as the key (plan §4.6), so it is built at send time from the key that
// the caller decrypted in memory, and never cached, stored or logged (PKF-009). Signature V2 (PKF-005, PKF-008) is not
// built: the block asks for the signature in the body, and which mode PKFare gives Velexis's Partner ID in production
// stays PKF-007's question (Q21).
import { createHash } from "node:crypto";

/** The `authentication` object of a PKFare body. */
export interface PkfareAuthentication {
  readonly partnerId: string;
  readonly sign: string;
}

/** The legacy `sign` of `partnerId` and the decrypted `partnerKey` (PKF-004). The caller wipes the key afterwards. */
export function legacySign(partnerId: string, partnerKey: Buffer): string {
  return createHash("md5").update(Buffer.from(partnerId, "utf8")).update(partnerKey).digest("hex");
}

/**
 * The JSON text of a signed request: `authentication` first, then the members of `body` (whose own `authentication`, if
 * a caller gave one, never replaces the signed one). Serialised once, here: the bytes sent are these (PKF-009).
 */
export function signedBodyText(authentication: PkfareAuthentication, body: object): string {
  const { authentication: _ignored, ...rest } = body as Record<string, unknown>;
  return JSON.stringify({ authentication, ...rest });
}
