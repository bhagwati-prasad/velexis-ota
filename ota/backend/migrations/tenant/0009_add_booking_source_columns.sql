-- velexis:phase expand
-- Bookings: the supplier, the supply id and the supplier's order reference of the source the booking was ordered from.

-- OBE-125 (multi-supplier plan §4.1, §4.4 and §4.9, plan key E3-02; ADR-0030 items 3, 9 and 14; OADR-0019 items 2
-- and 8; the lead's rulings S1, S2 and S12). A booking names the supply source its order was made with, as a stored
-- offer and a priced offer do since 0007 (OBE-113). `supplier` is NOT NULL with DEFAULT 'amadeus': a column added with
-- a constant default rewrites no row, every existing booking is an Amadeus booking, and a booking that the previous
-- release inserts during the deploy fan-out, without the column, is an Amadeus booking too. Nothing is filled here
-- (conventions §9). No CHECK lists the suppliers: the registry refuses an unknown supplier (OBE-112), and bookings of
-- the fake source and of an unknown supplier must be storable (OBE-126, OBE-145). Every writer of this release names
-- the supplier itself (BookingsRepository.insertBooking); the contract step OBE-215 (M8) drops the default. `supply_id`
-- stays nullable: OBE-147 writes it and fills the old rows in a batched job, and OBE-215 makes it NOT NULL.
-- `supplier_order_ref` is the supplier's own reference of the order, kept whole: no length limit and no pattern, like
-- supplier_offer_ref of 0007. Both writers of amadeus_order_id write it too from this release on; the previous
-- release writes amadeus_order_id alone, so `hasSupplierOrder` (ota/backend/src/bookings/supplier-order.ts) reads
-- either column until OBE-147's job has copied amadeus_order_id into it and OBE-215 removes that fallback.
ALTER TABLE bookings
  ADD COLUMN supplier text NOT NULL DEFAULT 'amadeus',
  ADD COLUMN supply_id text CHECK (supply_id LIKE 'sup\_%'),
  ADD COLUMN supplier_order_ref text;

COMMENT ON COLUMN bookings.supplier IS 'Supplier of the supply source the booking was ordered from (the adapter''s name); no CHECK lists the suppliers. The default amadeus serves the inserts of the release before the column; every writer since names it.';
COMMENT ON COLUMN bookings.supply_id IS 'Supply id (sup_) of the source the booking was ordered from, by value; NULL until the writers set it and a batched job fills the old rows.';
COMMENT ON COLUMN bookings.supplier_order_ref IS 'The supplier''s own reference of the booking''s order, opaque and kept whole (no length limit, no pattern); for an Amadeus booking its Flight Order id, as amadeus_order_id holds it. NULL before the order exists, and on a booking of the release before the column until a batched job fills it.';
