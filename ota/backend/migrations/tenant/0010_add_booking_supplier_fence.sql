-- velexis:phase expand
-- Bookings: the supplier fence, no Amadeus order id, ticketing retry time or reconciliation window on another supplier's booking.

-- OBE-145 (multi-supplier plan §4.9, plan key BM3-04: "Each background job query names the supplier it serves. The
-- Amadeus retry and reconciliation jobs select Amadeus rows only; a database CHECK and fence tests hold this";
-- ADR-0030 items 4 and 5; OADR-0019 item 2). The Amadeus ticketing job retries a booking by its retry time
-- (ticketing_next_attempt_at), the reconciliation looks for its order until its window ends (reconcile_until), and
-- both work on the Amadeus order (amadeus_order_id). A booking of any supplier but Amadeus holds none of the three, so
-- none of them can bring it to an Amadeus job. The CHECK names no list of suppliers: it holds for every supplier but
-- Amadeus, so a new supplier needs no migration. The job queries carry the same fence in their SQL (ticketing.service.ts,
-- reconcile.service.ts). It is added NOT VALID and then validated, in the schema's one transaction (conventions §9):
-- the validation reads the existing rows and rewrites none. Outside the tests every booking is an Amadeus booking (no
-- other supplier has an adapter in this release or the one before), so the validation passes and the previous
-- release, which runs during the deploy fan-out, writes no row that the CHECK refuses (expand).
ALTER TABLE bookings ADD CONSTRAINT bookings_supplier_fence_ck CHECK (
    supplier = 'amadeus'
    OR (amadeus_order_id IS NULL AND ticketing_next_attempt_at IS NULL AND reconcile_until IS NULL)) NOT VALID;
ALTER TABLE bookings VALIDATE CONSTRAINT bookings_supplier_fence_ck;

COMMENT ON CONSTRAINT bookings_supplier_fence_ck ON bookings IS 'The supplier fence (OBE-145): a booking of any supplier but amadeus holds no amadeus_order_id, no ticketing retry time (ticketing_next_attempt_at) and no reconciliation window (reconcile_until), so the Amadeus ticketing retries and the reconciliation never take it.';
