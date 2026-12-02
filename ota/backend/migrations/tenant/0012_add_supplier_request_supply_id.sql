-- velexis:phase expand
-- Supplier log: the supply id of the source each supplier call was made through.

-- OBE-149 step 5 (multi-supplier plan §4.7, plan key OS-04, its second part; ADR-0030 items 14 and 18; the lead's
-- ruling S14, the part this task builds, accepted with the owner's go for wave 78 on 2026-12-01). The console's supplier
-- log lists the calls of the OTA's own supply sources only, so each `supplier_requests` row names the source its call
-- was made through, by value, as a stored offer, a priced offer and a booking do since 0007 and 0009. The column is
-- nullable and nothing is filled: a row written before this file, or by the previous release during the deploy
-- fan-out, has no supply id and is listed as before (no read-time filter is built for old rows; OBE-154's note of
-- 2026-11-25 states the limit). A column added without a default rewrites no row (conventions §9). The `sup_` prefix
-- CHECK is the one of 0007 and 0009.
-- Proposed (lead), made after the owner's go for wave 78 and named in the wave's report, where the owner may change it:
-- the file name and the prefix CHECK.
ALTER TABLE supplier_requests
  ADD COLUMN supply_id text CHECK (supply_id LIKE 'sup\_%');

COMMENT ON COLUMN supplier_requests.supply_id IS 'Supply id (sup_) of the source the call was made through, by value; the console''s supplier log lists the calls of the OTA''s own sources. NULL on a row written before the column (listed as before) and on a call that names no source.';
