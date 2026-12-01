import { randomBytes } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { newId } from "@velexis/crypto";
import { Clock } from "./clock";

/**
 * The prefixes of the ids the platform backend generates (`"<prefix>_<ULID>"`, conventions §1):
 *
 * - the API's ids, listed in platform/docs/api-inventory.md §2: accounts, tenants, staff (memberships),
 *   invitations, API keys, domains, supplier and payment connections, provisioning jobs, subscriptions,
 *   invoices, settlements, credential submissions, Velexis Amadeus accounts and offices;
 * - the ids of platform rows that the API never shows on their own (the `CHECK (id LIKE '<prefix>\_%')` of the
 *   platform migrations): sessions (`asn`, a session's `familyId`), account tokens (`atk`), settlement lines
 *   (`sln`), outbox e-mails (`eml`), supply sources (`ssr`, PBE-078: an OTA sees a source only through its supply
 *   id), Velexis supplier accounts (`sac`, PBE-079; PBE-084 adds their admin operations), their wallet readings
 *   (`swr`, PBE-079), and the reconciliation tables of PBE-090: staff role grants (`psr`), supply ledger rows (`sld`),
 *   supply cases (`scs`) and their events (`sce`); and Velexis's supply rules (`rul`, PBE-089; the prefix is the
 *   block's, accepted with the owner's go for wave 77 on 2026-11-30).
 *
 * `stripe_events` ids (`evt_…`) are Stripe's own and are never generated here. A supply id (`sup_` plus 16 random
 * base32 characters, `platform.supply_source_ids`) is no ULID either: it has no time part, its CHECK is a pattern, and
 * SupplyIdGenerator below draws it (PBE-080), so `sup` is not a prefix of this list. A new table with a new prefix adds
 * it here first; `ids.test.ts` compares the list with the inventory and the migrations.
 */
export const PLATFORM_ID_PREFIXES = Object.freeze([
  "acc",
  "ten",
  "stf",
  "ivt",
  "key",
  "dom",
  "sc",
  "ppc",
  "job",
  "sub",
  "inv",
  "stl",
  "crs",
  "ama",
  "amo",
  "asn",
  "atk",
  "sln",
  "eml",
  "ssr",
  "sac",
  "swr",
  "psr",
  "sld",
  "scs",
  "sce",
  "rul",
] as const);

/** A prefix of PLATFORM_ID_PREFIXES. */
export type PlatformIdPrefix = (typeof PLATFORM_ID_PREFIXES)[number];

/** A platform id with its prefix: `PlatformId<"ten">` is `` `ten_${string}` ``. */
export type PlatformId<P extends PlatformIdPrefix = PlatformIdPrefix> = `${P}_${string}`;

/** True when `value` is a prefix of PLATFORM_ID_PREFIXES. */
export function isPlatformIdPrefix(value: unknown): value is PlatformIdPrefix {
  return typeof value === "string" && (PLATFORM_ID_PREFIXES as readonly string[]).includes(value);
}

/**
 * The injectable id generator (conventions §2, "Time and randomness"): `ids.new("ten")` is `ten_` followed by a ULID
 * whose timestamp comes from the injected `Clock` (so ids sort with the `created_at` values the same service writes,
 * and tests that fake the clock get predictable timestamps) and whose 80 random bits are fresh from Node's CSPRNG
 * for every id (`newId` of `@velexis/crypto`; never monotonic). Only the prefixes of PLATFORM_ID_PREFIXES compile, and
 * any other value throws a `TypeError` at run time.
 */
@Injectable()
export class IdGenerator {
  constructor(private readonly clock: Clock) {}

  /** A new `"<prefix>_<ULID>"` id stamped with `Clock.now()`. */
  new<P extends PlatformIdPrefix>(prefix: P): PlatformId<P> {
    if (!isPlatformIdPrefix(prefix)) {
      throw new TypeError("IdGenerator.new(): the prefix is not one of PLATFORM_ID_PREFIXES");
    }
    return newId<PlatformIdPrefix>(prefix, this.clock.now()) as PlatformId<P>;
  }
}

/**
 * A supply id (ADR-0030 item 15, PADR-0020 item 8): `sup_` plus 16 Crockford base32 characters, the pattern of the
 * CHECK `supply_source_ids_supply_id_ck` (migration 0005) and of `SupplyId` in the OpenAPI document. It is not a
 * prefixed ULID (conventions §1, the dated note of 2026-11-29): a ULID shows when a source was created.
 */
export type SupplyId = `sup_${string}`;

/** The pattern of a supply id. */
export const SUPPLY_ID_PATTERN = /^sup_[0-9A-HJKMNP-TV-Z]{16}$/;

/** The random bytes of one supply id: 80 bits, 16 base32 characters of 5 bits each. */
export const SUPPLY_ID_RANDOM_BYTES = 10;

/** Crockford's base32 alphabet (no I, L, O or U), as ULIDs use it. */
const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** True when `value` is a supply id. */
export function isSupplyId(value: unknown): value is SupplyId {
  return typeof value === "string" && SUPPLY_ID_PATTERN.test(value);
}

/**
 * The supply id of 10 random bytes: their 80 bits, most significant first, as 16 Crockford base32 characters after
 * `sup_`. Every byte value maps to a valid id, and no part is a time, a hash or a counter.
 */
export function supplyIdOf(bytes: Uint8Array): SupplyId {
  if (bytes.length !== SUPPLY_ID_RANDOM_BYTES) {
    throw new RangeError(`supplyIdOf(): needs exactly ${SUPPLY_ID_RANDOM_BYTES} random bytes`);
  }
  let bits = 0n;
  for (const byte of bytes) {
    bits = (bits << 8n) | BigInt(byte);
  }
  const characters: string[] = [];
  for (let index = 0; index < 16; index += 1) {
    characters.unshift(CROCKFORD_BASE32[Number(bits & 31n)] ?? "0");
    bits >>= 5n;
  }
  return `sup_${characters.join("")}`;
}

/**
 * The injectable supply id generator (PBE-080 step 2; conventions §2, "Time and randomness"): each `draw()` is a new
 * supply id from 10 fresh bytes of Node's CSPRNG (the system's random source). It knows nothing of the ids already
 * issued: `SupplySources.issueSupplyId` draws again while `platform.supply_source_ids` holds the id, and tests replace
 * this provider to script a collision.
 */
@Injectable()
export class SupplyIdGenerator {
  /** A new supply id. */
  draw(): SupplyId {
    return supplyIdOf(randomBytes(SUPPLY_ID_RANDOM_BYTES));
  }
}
