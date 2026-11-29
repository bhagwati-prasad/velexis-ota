import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DIR } from "../config";
import { Clock } from "./clock";
import {
  IdGenerator,
  isPlatformIdPrefix,
  isSupplyId,
  PLATFORM_ID_PREFIXES,
  SUPPLY_ID_PATTERN,
  SupplyIdGenerator,
  supplyIdOf,
} from "./ids";

const REPO_ROOT = join(APP_DIR, "..", "..");
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The millisecond timestamp in the first 10 characters of a ULID. */
function ulidTime(id: string): number {
  const ulid = id.slice(id.indexOf("_") + 1);
  return [...ulid.slice(0, 10)].reduce((time, char) => time * 32 + CROCKFORD.indexOf(char), 0);
}

class FixedClock extends Clock {
  constructor(private readonly instant: Date) {
    super();
  }

  override now(): Date {
    return new Date(this.instant);
  }
}

/** The prefixes of the conventions bullet of platform/docs/api-inventory.md §2 ("ids are prefixed ULIDs (`acc_`, …)"). */
function inventoryPrefixes(): string[] {
  const inventory = readFileSync(join(REPO_ROOT, "platform/docs/api-inventory.md"), "utf8");
  const bullet = /^- JSON in camelCase; ids are prefixed ULIDs \(([^)]*)\)/m.exec(inventory)?.[1];
  if (bullet === undefined) {
    throw new Error("api-inventory.md §2 no longer lists the id prefixes in its first conventions bullet");
  }
  return [...bullet.matchAll(/`([a-z]+)_`/g)].map((match) => match[1] ?? "");
}

/** The `CHECK (id LIKE '<prefix>\_%')` prefixes of the platform migrations. */
function migrationPrefixes(): string[] {
  const dir = join(APP_DIR, "migrations/platform");
  const sql = readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .map((file) => readFileSync(join(dir, file), "utf8"))
    .join("\n");
  return [...new Set([...sql.matchAll(/\bid LIKE '([a-z]+)\\_%'/g)].map((match) => match[1] ?? ""))];
}

describe("IdGenerator", () => {
  it('[PBE-008 AC4] new("ten") matches ^ten_[0-9A-HJKMNP-TV-Z]{26}$', () => {
    const ids = new IdGenerator(new Clock());

    const id: `ten_${string}` = ids.new("ten");

    expect(id).toMatch(/^ten_[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("makes ids of every prefix with a fresh random part every time", () => {
    const ids = new IdGenerator(new Clock());

    for (const prefix of PLATFORM_ID_PREFIXES) {
      const made = Array.from({ length: 20 }, () => ids.new(prefix));

      for (const id of made) {
        expect(id).toMatch(new RegExp(`^${prefix}_[0-9A-HJKMNP-TV-Z]{26}$`));
      }
      expect(new Set(made).size).toBe(made.length);
    }
  });

  it("takes the timestamp from the injected Clock, so ids sort with created_at", () => {
    const at = new Date("2026-10-13T08:30:00.000Z");
    const ids = new IdGenerator(new FixedClock(at));

    const id = ids.new("acc");

    expect(ulidTime(id)).toBe(at.getTime());
    // Ids made at the same instant still differ: the random part is never monotonic or repeated.
    expect(new Set(Array.from({ length: 50 }, () => ids.new("acc"))).size).toBe(50);
  });

  it("refuses a prefix outside the platform list, at compile time and at run time", () => {
    const ids = new IdGenerator(new Clock());

    // @ts-expect-error An OTA prefix is not a platform prefix.
    expect(() => ids.new("bkg")).toThrow(TypeError);
    // @ts-expect-error Stripe's own event ids are never generated.
    expect(() => ids.new("evt")).toThrow(TypeError);
    // @ts-expect-error Upper-case prefixes do not compile.
    expect(() => ids.new("TEN")).toThrow(TypeError);
    expect(isPlatformIdPrefix("ten")).toBe(true);
    expect(isPlatformIdPrefix("ten_")).toBe(false);
    expect(isPlatformIdPrefix(undefined)).toBe(false);
  });
});

describe("PLATFORM_ID_PREFIXES", () => {
  it("lists every prefix of api-inventory §2, in its order", () => {
    const inventory = inventoryPrefixes();

    expect(inventory).toHaveLength(15);
    expect(PLATFORM_ID_PREFIXES.slice(0, inventory.length)).toEqual(inventory);
  });

  it("is the inventory's prefixes plus the id CHECKs of the platform migrations, except Stripe's evt_", () => {
    const tables = migrationPrefixes();
    const expected = new Set([...inventoryPrefixes(), ...tables.filter((prefix) => prefix !== "evt")]);

    expect(tables).toContain("evt");
    expect([...PLATFORM_ID_PREFIXES].sort()).toEqual([...expected].sort());
    expect(Object.isFrozen(PLATFORM_ID_PREFIXES)).toBe(true);
  });
});

describe("SupplyIdGenerator", () => {
  /** The pattern of `SupplyId` in the OpenAPI document, read from the document itself. */
  const contractPattern = (): RegExp => {
    const document = readFileSync(join(APP_DIR, "openapi", "velexis-platform-api.openapi.yaml"), "utf8");
    const match = /\n {4}SupplyId:\n {6}type: string\n[\s\S]*?\n {6}pattern: (\S+)\n/.exec(document);
    if (match?.[1] === undefined) {
      throw new Error("the OpenAPI document has no SupplyId schema with a pattern");
    }
    return new RegExp(match[1]);
  };

  it("[PBE-080 AC1] draws ids that match the contract's pattern and the CHECK of supply_source_ids", () => {
    const pattern = contractPattern();
    expect(pattern.source).toBe(SUPPLY_ID_PATTERN.source);
    const migration = readFileSync(
      join(APP_DIR, "migrations", "platform", "0005_add_supplier_registry.sql"),
      "utf8",
    );
    expect(migration).toContain("CHECK (supply_id ~ '^sup_[0-9A-HJKMNP-TV-Z]{16}$')");
    const generator = new SupplyIdGenerator();
    for (let n = 0; n < 200; n += 1) {
      const id = generator.draw();
      expect(id).toMatch(pattern);
      expect(isSupplyId(id)).toBe(true);
    }
  });

  it("[PBE-080 AC1] draws from fresh randomness: no time part, counter or repeat", () => {
    const generator = new SupplyIdGenerator();
    const ids = Array.from({ length: 2000 }, () => generator.draw());
    expect(new Set(ids).size).toBe(ids.length);
    // No shared head as a ULID's timestamp would give, and no counter at the tail.
    expect(new Set(ids.map((id) => id.slice(4, 8))).size).toBeGreaterThan(1000);
    expect(new Set(ids.map((id) => id.slice(-4))).size).toBeGreaterThan(1000);
    // Every character of the alphabet appears in every position over 2,000 draws (32 values, about 62 each).
    for (let position = 4; position < 20; position += 1) {
      expect(new Set(ids.map((id) => id[position])).size, `position ${position}`).toBe(32);
    }
  });

  it("[PBE-080 AC1] encodes 80 bits as 16 Crockford base32 characters, most significant first", () => {
    expect(supplyIdOf(new Uint8Array(10))).toBe("sup_0000000000000000");
    expect(supplyIdOf(new Uint8Array(10).fill(255))).toBe("sup_ZZZZZZZZZZZZZZZZ");
    expect(supplyIdOf(Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 1]))).toBe("sup_0000000000000001");
    expect(supplyIdOf(Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 32]))).toBe("sup_0000000000000010");
    expect(supplyIdOf(Uint8Array.from([128, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe("sup_G000000000000000");
    expect(() => supplyIdOf(new Uint8Array(9))).toThrow(RangeError);
    expect(() => supplyIdOf(new Uint8Array(16))).toThrow(RangeError);
  });

  it("[PBE-080 AC1] keeps sup out of PLATFORM_ID_PREFIXES, whose ids are ULIDs", () => {
    expect(isPlatformIdPrefix("sup")).toBe(false);
    expect((PLATFORM_ID_PREFIXES as readonly string[]).includes("sup")).toBe(false);
    // @ts-expect-error -- `sup` is no prefix of PLATFORM_ID_PREFIXES
    expect(() => new IdGenerator(new Clock()).new("sup")).toThrow(TypeError);
    expect(isSupplyId("sup_01JC9T2W6Y0A4C8E2G6J0M4P8R")).toBe(false);
    expect(isSupplyId("sup_7k2m9q4w8x3t6p1n")).toBe(false);
    expect(isSupplyId("sup_7K2M9Q4W8X3T6P1I")).toBe(false);
  });
});
