-- velexis:phase expand
-- Offers and priced offers: the adjustment of Velexis's price rules as its own amount, and the rules a priced offer pins.

-- OBE-192 step 3 (multi-supplier plan §3, A15 and A20, §4.3, plan key E8-06; ADR-0030 items 13 and 20; OADR-0019 item
-- 13 in its Velexis part). A Velexis price rule (the effect `adjust_price`, applied at the post-action points of Search
-- and of Price) turns the supplier's net price of an offer of a Velexis source into the OTA's cost price: net_total
-- holds the supplier's net plus the adjustment, so both selling CHECKs hold as before. The adjustment is stored as its
-- own amount on the stored offer (`flight_offers.price_adjustment`, written at Search and in the upsell) and on the
-- priced offer (`priced_offers.price_adjustment`, written at Price, the sum over its offers), and the priced offer pins
-- the id and version of each rule applied (`priced_offers.price_rule_versions`), so reading it never computes again,
-- also after a rule changed. No answer of the API returns them. All three are nullable and nothing is filled: a row
-- written before this file, or by the previous release during the deploy fan-out, a row of an OTA's own source and a
-- row of an offer that no rule adjusted have none, which the code reads as no adjustment (conventions §9: the code
-- works with schema versions N-1 and N). Columns added without a default rewrite no row. No CHECK (an adjustment may
-- be negative, and the previous release writes rows without them) and no index (nothing reads them by value). Money as
-- the tables' amounts (`numeric(12,2)`). 0006 stays reserved for OBE-105.
-- Proposed (lead), made after the owner's go for wave 90 and named in the wave's report, where the owner may change it:
-- the file name, the column names and their comments.
ALTER TABLE flight_offers
  ADD COLUMN price_adjustment numeric(12,2);

ALTER TABLE priced_offers
  ADD COLUMN price_adjustment numeric(12,2),
  ADD COLUMN price_rule_versions jsonb;

COMMENT ON COLUMN flight_offers.price_adjustment IS 'The adjustment of Velexis''s price rule applied to this offer of a Velexis source, in the offer''s currency: net_total is the supplier''s net plus it, the OTA''s cost price. Written at Search and in the upsell, from the post-action point of the supply engine; never returned by the API. NULL on a row written before the column, on a row of an OTA''s own source and on an offer no rule adjusted.';
COMMENT ON COLUMN priced_offers.price_adjustment IS 'The adjustment of Velexis''s price rules applied to the offers of this priced offer of a Velexis source, summed, in the priced offer''s currency: net_total is the supplier''s net plus it, the OTA''s cost price. Written at Price (flights.price, the re-price of checkout.complete) from the post-action point of the supply engine, and copied from its base by a child priced offer with extras; kept as stored, never computed again; never returned by the API. NULL on a row written before the column, on a row of an OTA''s own source and on a priced offer no rule adjusted.';
COMMENT ON COLUMN priced_offers.price_rule_versions IS 'The price rules this priced offer applied, pinned: a list of {"id", "version"} of Velexis''s price rules, in the order of its offers, none twice. Written at Price with price_adjustment and copied from its base by a child priced offer with extras; a later change of a rule does not change it; never returned by the API. NULL on a row written before the column, on a row of an OTA''s own source and on a priced offer no rule adjusted.';
