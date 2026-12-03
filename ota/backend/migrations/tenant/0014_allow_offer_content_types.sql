-- velexis:phase expand
-- Offers: flight_offers.source holds the content type of an offer, whatever the supplier, with LCC and OTHER.

-- OBE-153 step 2 (multi-supplier plan §4.8, plan key OS-08; ADR-0030 item 17 and its Annex A part 2). The column
-- `source` of a stored offer becomes the contract's `FlightOfferSource`: Amadeus's five values and the two new ones,
-- `LCC` for low-cost content and `OTHER` for any other content. A Velexis source stores `GDS`, `NDC`, `LCC` or `OTHER`
-- only; an OTA's own source stores its supplier's value. The baseline's inline CHECK is replaced by one that also
-- allows the two new values: the new constraint is added NOT VALID, the old one dropped and the new one validated, in
-- this one transaction of the schema (conventions §9), so the existing rows are checked and none is rewritten. Every
-- value the previous release writes is still allowed, so it keeps writing beside the new one while the tenant fan-out
-- runs (schema versions N-1 and N). The default `GDS` stays. Proposed (lead), made after the owner's go for wave 80
-- and named in the wave's report, where the owner may change it: the file name and the constraint name
-- `flight_offers_source_ck`.
ALTER TABLE flight_offers ADD CONSTRAINT flight_offers_source_ck
  CHECK (source IN ('GDS','LTC','PYTON','EAC','NDC','LCC','OTHER')) NOT VALID;
ALTER TABLE flight_offers DROP CONSTRAINT flight_offers_source_check;
ALTER TABLE flight_offers VALIDATE CONSTRAINT flight_offers_source_ck;

COMMENT ON COLUMN flight_offers.source IS 'Content type of the offer, whatever the supplier (FlightOfferSource): GDS, NDC, LCC (low-cost), OTHER, and EAC, LTC or PYTON from an own Amadeus source only (flight_offers_source_ck).';
COMMENT ON CONSTRAINT flight_offers_source_ck ON flight_offers IS 'The content types of FlightOfferSource: Amadeus''s five values, LCC and OTHER.';
