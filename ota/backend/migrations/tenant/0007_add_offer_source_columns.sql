-- velexis:phase expand
-- Offers and priced offers: supplier, supply id and supplier reference, the Amadeus columns required of Amadeus rows only; flight_search_sources.

-- OBE-113 (multi-supplier plan §4.1 and §4.4, plan key E2-06; ADR-0030 items 3, 9 and 14; OADR-0019 items 3 and 8;
-- the lead's rulings S1, S2, S12 and S16). A stored offer and a priced offer name the supply source they came from:
-- its supplier and its supply id. `supplier` is NOT NULL with DEFAULT 'amadeus': a column added with a constant
-- default rewrites no row, every existing row is an Amadeus row, and a row that the previous release inserts during
-- the deploy fan-out, without the column, is an Amadeus row too. Nothing is filled here (conventions §9). No CHECK
-- lists the suppliers: the registry refuses an unknown supplier (OBE-112), and the fake source and the unknown-source
-- cases must be storable. Every writer of this release names the supplier itself; the contract step OBE-215 (M8)
-- drops the default. `supply_id` stays nullable: OBE-147 writes it and fills the old rows in a batched job, and
-- OBE-215 makes it NOT NULL. `supplier_offer_ref` is the supplier's own reference, kept whole: no length limit and no
-- pattern, as PKFare's solutionId may hold "+", "/" and "=" (pkfare-facts.md PKF-022). An Amadeus row keeps its offer
-- id in `amadeus_offer_id` and leaves `supplier_offer_ref` empty.
ALTER TABLE flight_offers
  ADD COLUMN supplier text NOT NULL DEFAULT 'amadeus',
  ADD COLUMN supply_id text CHECK (supply_id LIKE 'sup\_%'),
  ADD COLUMN supplier_offer_ref text;
ALTER TABLE priced_offers
  ADD COLUMN supplier text NOT NULL DEFAULT 'amadeus',
  ADD COLUMN supply_id text CHECK (supply_id LIKE 'sup\_%'),
  ADD COLUMN supplier_offer_ref text;

COMMENT ON COLUMN flight_offers.supplier IS 'Supplier of the supply source the offer came from (the adapter''s name); no CHECK lists the suppliers. The default amadeus serves the inserts of the release before the column; every writer since names it.';
COMMENT ON COLUMN flight_offers.supply_id IS 'Supply id (sup_) of the source the offer came from, by value; NULL until the writers set it and a batched job fills the old rows.';
COMMENT ON COLUMN flight_offers.supplier_offer_ref IS 'The supplier''s own reference of the offer, opaque and kept whole (no length limit, no pattern); NULL for an Amadeus offer, whose id is amadeus_offer_id.';
COMMENT ON COLUMN priced_offers.supplier IS 'Supplier of the supply source that priced the offers (the adapter''s name); no CHECK lists the suppliers. The default amadeus serves the inserts of the release before the column; every writer since names it.';
COMMENT ON COLUMN priced_offers.supply_id IS 'Supply id (sup_) of the source that priced the offers, by value; NULL until the writers set it and a batched job fills the old rows.';
COMMENT ON COLUMN priced_offers.supplier_offer_ref IS 'The supplier''s own reference of the priced offer, opaque and kept whole (no length limit, no pattern); NULL for an Amadeus priced offer.';

-- The Amadeus columns become nullable, as another supplier's row has none. A CHECK per table, added NOT VALID and then
-- validated, keeps them required for an Amadeus row: the existing rows are Amadeus rows that hold them. The search's
-- and the upsell's Amadeus requests become nullable too, without a CHECK, as neither table names a supplier.
ALTER TABLE flight_offers ALTER COLUMN amadeus_offer_id DROP NOT NULL;
ALTER TABLE flight_offers ADD CONSTRAINT flight_offers_amadeus_offer_id_ck
  CHECK (supplier <> 'amadeus' OR amadeus_offer_id IS NOT NULL) NOT VALID;
ALTER TABLE flight_offers VALIDATE CONSTRAINT flight_offers_amadeus_offer_id_ck;
ALTER TABLE priced_offers ALTER COLUMN amadeus_request DROP NOT NULL;
ALTER TABLE priced_offers ADD CONSTRAINT priced_offers_amadeus_request_ck
  CHECK (supplier <> 'amadeus' OR amadeus_request IS NOT NULL) NOT VALID;
ALTER TABLE priced_offers VALIDATE CONSTRAINT priced_offers_amadeus_request_ck;
ALTER TABLE flight_searches ALTER COLUMN amadeus_request DROP NOT NULL;
ALTER TABLE offer_upsells ALTER COLUMN amadeus_request DROP NOT NULL;

COMMENT ON COLUMN flight_offers.amadeus_offer_id IS 'Amadeus flight-offer id within its response, e.g. "1"; required for an Amadeus offer (flight_offers_amadeus_offer_id_ck), NULL for another supplier''s.';
COMMENT ON COLUMN priced_offers.amadeus_request IS 'Amadeus pricing request body (travellers redacted, payments brand and BIN only); required for an Amadeus priced offer (priced_offers_amadeus_request_ck), NULL for another supplier''s.';
COMMENT ON COLUMN flight_searches.amadeus_request IS 'Exact Amadeus query or body sent (GetFlightOffersQuery or availability query); NULL for a search that sent none.';
COMMENT ON COLUMN offer_upsells.amadeus_request IS 'Verbatim Amadeus upselling request (flightOffers, payments); NULL for an upsell that sent none.';

-- One row per search and supply source: how the source answered the search (plan §4.1: per source ok, empty, failed,
-- timed_out or skipped), why it was skipped, how many offers it gave and the search kept or dropped, and how long it
-- took. Deleted with its search. The supplier has no CHECK of the suppliers (S12). This `supply_id` stays nullable:
-- OBE-147 makes the row's writer set it, and OBE-215 does not touch it (S16). The skip reason is text, as a pre-action
-- rule names its id and version in it (OBE-190).
CREATE TABLE flight_search_sources (
  id              text PRIMARY KEY CHECK (id LIKE 'fss\_%'),
  search_id       text NOT NULL REFERENCES flight_searches (id) ON DELETE CASCADE,
  supplier        text NOT NULL,
  supply_id       text CHECK (supply_id LIKE 'sup\_%'),
  outcome         text NOT NULL CHECK (outcome IN ('ok','empty','failed','timed_out','skipped')),
  skip_reason     text,
  offers_received integer NOT NULL DEFAULT 0 CHECK (offers_received >= 0),
  offers_kept     integer NOT NULL DEFAULT 0 CHECK (offers_kept >= 0),
  offers_dropped  integer NOT NULL DEFAULT 0 CHECK (offers_dropped >= 0),
  duration_ms     integer CHECK (duration_ms >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT flight_search_sources_skip_reason_ck CHECK ((outcome = 'skipped') = (skip_reason IS NOT NULL))
);
CREATE INDEX flight_search_sources_search_idx ON flight_search_sources (search_id);

COMMENT ON TABLE flight_search_sources IS 'One row per search and supply source: the source''s Search outcome, the offers it gave and the search kept or dropped, and its duration. Deleted with its search.';
COMMENT ON COLUMN flight_search_sources.id IS 'Search source id (fss_ + ULID).';
COMMENT ON COLUMN flight_search_sources.search_id IS 'The search (srch_) the source was asked for; the row goes with it.';
COMMENT ON COLUMN flight_search_sources.supplier IS 'Supplier of the source (the adapter''s name); no CHECK lists the suppliers.';
COMMENT ON COLUMN flight_search_sources.supply_id IS 'Supply id (sup_) of the source, by value; nullable, NULL on the rows written before their writer sets it.';
COMMENT ON COLUMN flight_search_sources.outcome IS 'The source''s Search outcome: ok, empty, failed, timed_out or skipped (multi-supplier plan §4.1).';
COMMENT ON COLUMN flight_search_sources.skip_reason IS 'Why the source was not called; set exactly when the outcome is skipped (a capability limit, a switch, or a rule with its id and version).';
COMMENT ON COLUMN flight_search_sources.offers_received IS 'Offers in the source''s answer, unreadable ones included.';
COMMENT ON COLUMN flight_search_sources.offers_kept IS 'Offers of the source that the search stored.';
COMMENT ON COLUMN flight_search_sources.offers_dropped IS 'Offers of the source that the search did not store (unreadable, a duplicate, removed by a hook or over the limit).';
COMMENT ON COLUMN flight_search_sources.duration_ms IS 'How long the source took to answer, in milliseconds; NULL when it was not called.';
COMMENT ON COLUMN flight_search_sources.created_at IS 'Row creation time.';
