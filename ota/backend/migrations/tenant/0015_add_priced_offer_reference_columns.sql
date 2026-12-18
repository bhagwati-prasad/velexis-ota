-- velexis:phase expand
-- Priced offers: until when the supplier's price reference holds, and when it was used.

-- OBE-162 step 6 (multi-supplier plan §4.10, money rule 1, plan key BM6-05; ADR-0030 items 4 and 13; OADR-0020 item 5).
-- A priced offer of a source whose price reference is used once (PKFare's `solutionId`, PKF-024) names until when that
-- reference holds (`supplier_valid_until`, which the source's price call answers: PKFare's 30 minutes, PKF-025) and
-- when it was used (`consumed_at`, set once by the atomic step of PricedOffersRepository, which OBE-169's order calls).
-- Both columns are nullable and nothing is filled: a priced offer written before this file, or by the previous release
-- during the deploy fan-out, and every Amadeus priced offer, has neither, so its reference is never consumed. Columns
-- added without a default rewrite no row (conventions §9). No CHECK and no index: the atomic step sets `consumed_at`
-- only on a row with a validity, by its primary key. 0006 stays reserved for OBE-105.
-- Proposed (lead), made after the owner's go for wave 88 and named in the wave's report, where the owner may change it:
-- the file name and the column comments.
ALTER TABLE priced_offers
  ADD COLUMN supplier_valid_until timestamptz,
  ADD COLUMN consumed_at timestamptz;

COMMENT ON COLUMN priced_offers.supplier_valid_until IS 'Until when the source''s price reference of this priced offer holds (a PKFare solutionId: 30 minutes from before PrecisePricing was sent, never later than its latest ticketing time); NULL for a source whose reference holds no such time (Amadeus) and on a row written before the column: such a reference is never consumed.';
COMMENT ON COLUMN priced_offers.consumed_at IS 'When the source''s price reference was used for an order: set once, only while NULL and before supplier_valid_until, by the atomic step of PricedOffersRepository (one caller gets it); NULL while unused.';
