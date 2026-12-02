// The Amadeus adapter's card-fee quote, its pure part (OBE-131, its step 1; multi-supplier plan §4.1 and §4.2, plan key
// E3-08; ADR-0030 items 1 and 4, OADR-0019 items 2 and 9): the Flight Offers Price request of a quote, the Amadeus fee
// of a brand in the answer, and the fares of the answer that moved since pricing, as the file header of
// amadeus.adapter.ts ("Card-fee quote") describes them. `cardFeeRequest`, `quotedCardFee` and `changedFares` moved here
// unchanged from payments/card-fees.ts with their unit tests (card-fee-request.test.ts); `Money` is the pricing
// engine's decimal.js configuration, repeated here because no file of the folder imports a business module (X-060
// step 2). Pure functions: no I/O, no clock.
import { Decimal } from "decimal.js";
import type { CardFeeHint } from "../../interface";

/** decimal.js for money, as pricing/pricing.types.ts configures it: 50 significant digits, half up. */
const Money = Decimal.clone({ precision: 50, rounding: Decimal.ROUND_HALF_UP });

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** The Amadeus pricing request of a quote: the priced offer's confirmed offers, as Amadeus answered them. */
export interface CardFeeRequest {
  readonly body: {
    readonly data: {
      readonly type: "flight-offers-pricing";
      readonly flightOffers: readonly unknown[];
      readonly payments: ReadonlyArray<{
        readonly brand: string;
        readonly binNumber?: number;
        readonly flightOfferIds: readonly string[];
      }>;
    };
  };
  readonly query: { readonly include: ["credit-card-fees"]; readonly forceClass: boolean };
}

/**
 * The Amadeus fee of `brand` in a Flight Offers Price answer (`included["credit-card-fees"]`), summed over the entries
 * of `amadeusOfferIds`; `0` when the answer lists none for the brand. An entry in another currency, or with an amount
 * that is not a decimal, cannot be used: `undefined`.
 */
export function quotedCardFee(
  included: JsonObject,
  brand: string,
  amadeusOfferIds: readonly string[],
  currency: string,
  minorUnits: number,
): string | undefined {
  const fees = isRecord(included["credit-card-fees"]) ? included["credit-card-fees"] : {};
  let total = new Money(0);
  for (const fee of Object.values(fees)) {
    if (
      !isRecord(fee) ||
      fee["brand"] !== brand ||
      !amadeusOfferIds.includes(text(fee["flightOfferId"]) ?? "")
    ) {
      continue;
    }
    const amount = text(fee["amount"]);
    if (amount === undefined || !/^\d+(?:\.\d+)?$/.test(amount) || text(fee["currency"]) !== currency) {
      return undefined;
    }
    total = total.plus(amount);
  }
  return total.toFixed(minorUnits);
}

/** The Amadeus offer ids of `answered` offers whose `price.grandTotal` differs from the priced one, or is missing. */
export function changedFares(
  grandTotals: ReadonlyMap<string, string>,
  answered: readonly unknown[],
): string[] {
  const answeredTotals = new Map<string, string | undefined>();
  for (const offer of answered) {
    if (isRecord(offer) && typeof offer["id"] === "string") {
      const price = isRecord(offer["price"]) ? offer["price"] : {};
      answeredTotals.set(offer["id"], text(price["grandTotal"]));
    }
  }
  return [...grandTotals].flatMap(([id, priced]) => {
    const now = answeredTotals.get(id);
    return now !== undefined && /^\d+(?:\.\d+)?$/.test(now) && new Money(now).equals(priced) ? [] : [id];
  });
}

/** The Amadeus pricing request of a card-fee quote. */
export function cardFeeRequest(
  flightOffers: readonly unknown[],
  amadeusOfferIds: readonly string[],
  hint: CardFeeHint,
  forceClass: boolean,
): CardFeeRequest {
  return {
    body: {
      data: {
        type: "flight-offers-pricing",
        flightOffers,
        payments: [
          {
            brand: hint.brand,
            ...(hint.bin === undefined ? {} : { binNumber: Number(hint.bin) }),
            flightOfferIds: [...amadeusOfferIds],
          },
        ],
      },
    },
    query: { include: ["credit-card-fees"], forceClass },
  };
}
