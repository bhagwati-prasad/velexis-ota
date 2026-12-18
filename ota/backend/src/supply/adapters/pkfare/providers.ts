// The PKFare client's process-wide dependencies (OBE-160; the block's note of 2026-12-03 after OBE-159 and point (3) (f)
// of its note of 2026-12-16), as Nest providers that src/supply/supply.module.ts lists: the built-in `fetch`
// (`PKFARE_FETCH`) and the KEKs of MASTER_KEY_DIR that decrypt the partner key of Velexis's PKFare account
// (`PKFARE_KEYS`), as amadeus.module.ts provides the Amadeus client's. They live in the adapter's folder because only the
// adapters make HTTP calls (X-060's rule 3: no `fetch` elsewhere in the OTA backend's code). Proposed (lead), made after
// the owner's go for wave 87 and named in the wave's report, where the owner may change it: the file's and the providers'
// names.
// 2026-12-17: accepted with the owner's go for wave 88.
import type { FactoryProvider } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { LocalFileKeyProvider, type KeyProvider } from "@velexis/crypto";
import type { ApiConfig } from "../../../config";
import { PKFARE_FETCH, PKFARE_KEYS, type PkfareFetch } from "./pkfare.client";

/** Node's built-in `fetch` (ADR-0012), called as a plain function; unit tests construct the client with a fake. */
export const pkfareFetch: FactoryProvider<PkfareFetch> = {
  provide: PKFARE_FETCH,
  useFactory: (): PkfareFetch => (input, init) => fetch(input, init),
};

/** The KEKs of MASTER_KEY_DIR, MASTER_KEY_CURRENT wrapping new data keys (ADR-0010, ADR-0026). */
export const pkfareKeys: FactoryProvider<Promise<KeyProvider>> = {
  provide: PKFARE_KEYS,
  inject: [ConfigService],
  useFactory: (config: ConfigService<ApiConfig, true>) =>
    LocalFileKeyProvider.fromDir(
      config.get("MASTER_KEY_DIR", { infer: true }),
      config.get("MASTER_KEY_CURRENT", { infer: true }),
    ),
};
