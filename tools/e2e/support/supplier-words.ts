// The supplier words of the end-to-end stack (X-063; multi-supplier plan §4.7 and §9.3, plan key OS-17; ADR-0030
// items 3, 6 and 21): what an OTA on Velexis supply must never see in the OTA admin, on its storefront, in its e-mails
// or in its PDFs. The crawl of the OTA admin (specs/ota-admin/no-supplier-crawl.e2e.ts) and the storefront journey
// (specs/storefront/no-supplier-journey.e2e.ts) look for them.
//
//   const words = supplierWords([owned.connection.officeId]);           // the stack's words and the run's own
//   const hits = supplierHitsIn(await page.innerText("body"), "/bookings", words);
//   const inAnswer = supplierHitsInJson(JSON.parse(body), "GET /api/v1/bookings/…", words);
//   expect(hits, formatHits(hits)).toEqual([]);
//
// The words, matched in any letter case:
//
//   names    the suppliers of `platform.suppliers` (platform migration 0005): Amadeus and PKFare
//   offices  the stack's Amadeus office ids: the forty of the Velexis test pool that the platform's dev:seed adds
//            (`DEV1A0001` to `DEV1A0040`, platform/backend/src/dev/dev-seed.command.ts), the own office of the second
//            test OTA of the OTA backend's dev:seed (`OWN1A0001`), and the offices a journey's own connection gets
//            (`E2T` or `E2L` and 6 hex digits: `uniqueOwnTestOfficeId` and `uniqueLiveOfficeId` of support/ota.ts)
//   hosts    the stack's Amadeus stub (`AMADEUS_STUB_URL`'s host, both environments' supplier host in the stack) and
//            the suppliers' official hosts (which name the supplier anyway)
//   extra    the run's own words a spec adds: an office it was given, and the supplier's record locators and order ids
//            of its bookings (each at least three characters: a shorter word would match nearly any text)
//
// A text is searched as it is (a page's rendered text, an e-mail's subject, text and HTML, a PDF's text). A JSON body
// is searched in its string values only, never in its member names: the published contract keeps its Amadeus-named
// members (`amadeus`, `amadeusOrderId`, `amadeusOperationId`; plan §9.3), so only their values can name the supplier.
// A page that renders JSON as text (the OTA admin's payment events) is a text, member names included.
//
// A hit names the word, where it was found and a short excerpt around it; a token in a link of the excerpt (an e-mail's
// verification link) is cut out, so a failure never prints one.
import { withTenantTx } from "./ota";
import { AMADEUS_STUB_URL } from "./stack";

/** The suppliers' names (`platform.suppliers.name`; their ids are the same words in lower case). */
export const SUPPLIER_NAMES: readonly string[] = Object.freeze(["Amadeus", "PKFare"]);

/** How many test offices the platform's dev:seed adds to the Velexis test pool (`DEV_SEED_OFFICE_IDS`). */
export const DEV_SEED_OFFICE_COUNT = 40;

/** The own office of the OTA backend dev:seed's second test OTA, `tenant_demoown` (`DEV_OWN_AMADEUS_TENANT`). */
export const DEV_OWN_OFFICE_ID = "OWN1A0001";

/** The stack's fixed office ids: the Velexis test pool's forty, then the dev:seed's own office. */
export const STACK_OFFICE_IDS: readonly string[] = Object.freeze([
  ...Array.from(
    { length: DEV_SEED_OFFICE_COUNT },
    (_, index) => `DEV1A${String(index + 1).padStart(4, "0")}`,
  ),
  DEV_OWN_OFFICE_ID,
]);

/** The offices a journey's own connection gets (`uniqueOwnTestOfficeId`, `uniqueLiveOfficeId` of support/ota.ts). */
export const JOURNEY_OFFICE_PATTERN = /\bE2[TL][0-9A-F]{6}\b/gi;

/** The suppliers' official hosts: Amadeus's test and production hosts, PKFare's API. */
export const OFFICIAL_SUPPLIER_HOSTS: readonly string[] = Object.freeze([
  "test.api.amadeus.com",
  "api.amadeus.com",
  "test.travel.api.amadeus.com",
  "travel.api.amadeus.com",
  "api.pkfare.com",
]);

/** The stack's supplier hosts: the Amadeus stub (`host:port`), then the official hosts. */
export const SUPPLIER_HOSTS: readonly string[] = Object.freeze([
  new URL(AMADEUS_STUB_URL).host,
  ...OFFICIAL_SUPPLIER_HOSTS,
]);

/** The shortest word the list takes: a word of one or two characters would match nearly any text. */
export const MIN_WORD_LENGTH = 3;

/** The words a text must not hold, in lower case, and the patterns of the journeys' own offices. */
export interface SupplierWords {
  readonly words: readonly string[];
  readonly patterns: readonly RegExp[];
}

/**
 * The stack's supplier words (the file header) and `extra`, the run's own: an office it was given, the supplier's
 * record locators and order ids of its bookings. Each word is kept once, in lower case. A word shorter than
 * MIN_WORD_LENGTH is a mistake of the caller and throws.
 */
export function supplierWords(extra: Iterable<string> = []): SupplierWords {
  const all = [...SUPPLIER_NAMES, ...STACK_OFFICE_IDS, ...SUPPLIER_HOSTS, ...extra].map((word) =>
    word.trim().toLowerCase(),
  );
  const short = all.find((word) => word.length < MIN_WORD_LENGTH);
  if (short !== undefined) {
    throw new Error(
      `supplierWords: the word ${JSON.stringify(short)} is shorter than ${MIN_WORD_LENGTH} characters`,
    );
  }
  return Object.freeze({
    words: Object.freeze([...new Set(all)]),
    patterns: Object.freeze([JOURNEY_OFFICE_PATTERN]),
  });
}

/** A supplier word in a text: the word as found, where the text came from, and a short excerpt around it. */
export interface SupplierHit {
  readonly word: string;
  readonly where: string;
  readonly excerpt: string;
}

/** How many characters an excerpt shows on each side of a hit. */
const EXCERPT_SIDE = 40;

/** A link's query value that can be a secret (a verification or sign-in token, a signature): cut out of excerpts. */
const SECRET_QUERY_VALUE = /([?&][a-z_]*(?:token|signature|sig|code|key)[a-z_]*=)[^&\s"'<>]+/gi;

/** The text around `[start, end)` of `text`, on one line, without a secret query value. */
function excerptOf(text: string, start: number, end: number): string {
  const from = Math.max(0, start - EXCERPT_SIDE);
  const to = Math.min(text.length, end + EXCERPT_SIDE);
  const excerpt = `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
  return excerpt.replace(/\s+/g, " ").replace(SECRET_QUERY_VALUE, "$1…");
}

/** Every supplier word in `text`, in any letter case, in the order of the text; `where` names the text. */
export function supplierHitsIn(text: string, where: string, words: SupplierWords): SupplierHit[] {
  const lower = text.toLowerCase();
  const found: { start: number; end: number }[] = [];
  for (const word of words.words) {
    for (let at = lower.indexOf(word); at >= 0; at = lower.indexOf(word, at + 1)) {
      found.push({ start: at, end: at + word.length });
    }
  }
  for (const pattern of words.patterns) {
    const global = new RegExp(
      pattern.source,
      pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
    );
    for (const match of text.matchAll(global)) {
      found.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  return found
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .filter((hit, index, all) => index === 0 || hit.start >= (all[index - 1]?.end ?? 0))
    .map(({ start, end }) => ({ word: text.slice(start, end), where, excerpt: excerptOf(text, start, end) }));
}

/** RFC 6901: `~` → `~0`, `/` → `~1`. */
function pointerSegment(segment: string | number): string {
  return String(segment).replace(/~/g, "~0").replace(/\//g, "~1");
}

/**
 * Every supplier word in the string values of a JSON document (never in its member names: the file header), each named
 * `where` and the value's JSON pointer (`GET /api/v1/bookings/bkg_… /itineraries/0/segments/0/carrierName`).
 */
export function supplierHitsInJson(body: unknown, where: string, words: SupplierWords): SupplierHit[] {
  const hits: SupplierHit[] = [];
  const walk = (value: unknown, pointer: string): void => {
    if (typeof value === "string") {
      hits.push(...supplierHitsIn(value, `${where} ${pointer === "" ? "/" : pointer}`, words));
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${pointer}/${index}`));
    } else if (value !== null && typeof value === "object") {
      for (const [name, item] of Object.entries(value)) {
        walk(item, `${pointer}/${pointerSegment(name)}`);
      }
    }
  };
  walk(body, "");
  return hits;
}

/**
 * The hits of an API answer's body: the string values of its JSON, or the whole body as a text when it is not JSON
 * (an error page of a proxy, say), so nothing it holds is left out.
 */
export function supplierHitsInBody(body: string, where: string, words: SupplierWords): SupplierHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return supplierHitsIn(body, where, words);
  }
  return supplierHitsInJson(parsed, where, words);
}

/** The hits as lines for a failure message: the word, where, and the excerpt. */
export function formatHits(hits: readonly SupplierHit[]): string {
  return hits.length === 0
    ? "no supplier word"
    : hits.map((hit) => `"${hit.word}" in ${hit.where}: ${hit.excerpt}`).join("\n");
}

/** A booking's columns that name its supplier's own records (`bookings` of the OTA's schema). */
export interface BookingReferences {
  readonly id: string;
  readonly recordLocator: string | null;
  readonly originSystemCode: string | null;
  readonly amadeusOrderId: string | null;
  readonly supplierOrderRef: string | null;
}

/** A stored record of a booking (`booking_associated_records`). */
export interface AssociatedRecord {
  readonly bookingId: string;
  readonly reference: string;
  readonly originSystemCode: string;
  readonly isPrimary: boolean;
}

/**
 * The supplier's own references of `bookings`: their order ids and the records of the booking system, with the rule of
 * the OTA backend's `recordKindOf` (ota/backend/src/bookings/record-locators.ts): the primary record, or the record
 * whose reference and system are the booking's own `record_locator` and `origin_system_code`. Every other record is
 * the airline's, which an OTA on Velexis supply may see. Each reference of at least MIN_WORD_LENGTH characters, once.
 */
export function supplierReferencesOf(
  bookings: readonly BookingReferences[],
  records: readonly AssociatedRecord[],
): string[] {
  const byId = new Map(bookings.map((booking) => [booking.id, booking]));
  const references = [
    ...bookings.flatMap((booking) => [booking.amadeusOrderId, booking.supplierOrderRef]),
    ...records
      .filter((record) => {
        const booking = byId.get(record.bookingId);
        return (
          record.isPrimary ||
          (booking !== undefined &&
            booking.originSystemCode !== null &&
            booking.recordLocator !== null &&
            record.reference === booking.recordLocator &&
            record.originSystemCode === booking.originSystemCode)
        );
      })
      .map((record) => record.reference),
  ];
  return [
    ...new Set(
      references.filter(
        (value): value is string => typeof value === "string" && value.length >= MIN_WORD_LENGTH,
      ),
    ),
  ];
}

/** The supplier's own references of every booking of the OTA of `schema` (`supplierReferencesOf`), read as velexis_ota_app. */
export async function readSupplierReferences(schema: string): Promise<string[]> {
  return await withTenantTx(schema, async (trx) => {
    const bookings = await trx
      .selectFrom("bookings")
      .select([
        "id",
        "record_locator as recordLocator",
        "origin_system_code as originSystemCode",
        "amadeus_order_id as amadeusOrderId",
        "supplier_order_ref as supplierOrderRef",
      ])
      .execute();
    const records = await trx
      .selectFrom("booking_associated_records")
      .select([
        "booking_id as bookingId",
        "reference",
        "origin_system_code as originSystemCode",
        "is_primary as isPrimary",
      ])
      .execute();
    return supplierReferencesOf(bookings, records);
  });
}
