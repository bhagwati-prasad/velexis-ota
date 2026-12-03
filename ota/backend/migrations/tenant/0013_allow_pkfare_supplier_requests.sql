-- velexis:phase expand
-- Supplier log: rows of PKFare calls, with the supplier's own operation, beside the Amadeus rows.

-- OBE-159 step 5 (multi-supplier plan §4.6 and §4.15, plan key BM6-01; the block's note of 2026-11-25, the lead's
-- acceptance of this expand migration). The PKFare client writes one `supplier_requests` row per call through the
-- common call log, as the Amadeus client does:
--   1. the provider CHECK gains `pkfare` (it stays a CHECK, as OBE-111 keeps it): the new constraint is added NOT VALID,
--      the old one dropped and the new one validated, in this one transaction of the schema (conventions §9), so the
--      existing rows are checked and nothing is rewritten;
--   2. `amadeus_api` and `amadeus_operation_id` drop NOT NULL, and a CHECK keeps both for every Amadeus row (added NOT
--      VALID, then validated): an Amadeus row is written as today, a PKFare row has neither;
--   3. a nullable neutral column names the supplier's operation (PKFare's operation, such as `Shopping`). An Amadeus row
--      leaves it NULL, so the previous release's writer, which does not know the column, still writes a valid row
--      while the tenant fan-out runs (schema versions N-1 and N, conventions §9).
-- The CHECK of step 2 filters the call log by its provider column, as the block prescribes; it is no flow branch of
-- the kind plan §4.2 forbids (the block's note of 2026-12-02). A column added without a default and a NOT NULL dropped
-- rewrite no row. Proposed (lead), made after the owner's go for wave 80 and named in the wave's report, where the owner
-- may change it: the file name, the column name `supplier_operation`, and the constraint names
-- `supplier_requests_provider_ck` and `supplier_requests_amadeus_columns_ck`.
ALTER TABLE supplier_requests ADD CONSTRAINT supplier_requests_provider_ck
  CHECK (provider IN ('amadeus','pkfare')) NOT VALID;
ALTER TABLE supplier_requests DROP CONSTRAINT supplier_requests_provider_check;
ALTER TABLE supplier_requests VALIDATE CONSTRAINT supplier_requests_provider_ck;

ALTER TABLE supplier_requests
  ALTER COLUMN amadeus_api DROP NOT NULL,
  ALTER COLUMN amadeus_operation_id DROP NOT NULL;
ALTER TABLE supplier_requests ADD CONSTRAINT supplier_requests_amadeus_columns_ck
  CHECK (provider <> 'amadeus' OR (amadeus_api IS NOT NULL AND amadeus_operation_id IS NOT NULL)) NOT VALID;
ALTER TABLE supplier_requests VALIDATE CONSTRAINT supplier_requests_amadeus_columns_ck;

ALTER TABLE supplier_requests ADD COLUMN supplier_operation text;

COMMENT ON COLUMN supplier_requests.provider IS 'Supplier called: amadeus or pkfare (supplier_requests_provider_ck).';
COMMENT ON COLUMN supplier_requests.amadeus_api IS 'Amadeus specification of the call (file prefix, or Authorization); set on every Amadeus row (supplier_requests_amadeus_columns_ck), NULL on another supplier''s row.';
COMMENT ON COLUMN supplier_requests.amadeus_operation_id IS 'Amadeus operationId of the call (e.g. createFligtOrders, quoteAirOffers); set on every Amadeus row, NULL on another supplier''s row.';
COMMENT ON COLUMN supplier_requests.supplier_operation IS 'The supplier''s own operation, for a supplier without amadeus_api (PKFare: e.g. Shopping, PreciseBooking); NULL on an Amadeus row.';
COMMENT ON CONSTRAINT supplier_requests_provider_ck ON supplier_requests IS 'The suppliers whose calls the log holds.';
COMMENT ON CONSTRAINT supplier_requests_amadeus_columns_ck ON supplier_requests IS 'An Amadeus row names its specification and operationId; another supplier''s row may leave them NULL.';
