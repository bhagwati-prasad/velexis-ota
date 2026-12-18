-- velexis:phase expand
-- Priced offers: the expected debit of a source paid from a supplier balance, its currency and the supplier's fee.

-- OBE-165 step 4 (multi-supplier plan §4.10, plan key BM6-08; OADR-0020 items 1 and 2; the lead's ruling S8). A priced
-- offer of a source whose tickets are paid from a supplier balance (the declaration `ticketing.payment`
-- `supplier_balance`: PKFare) stores what the supplier is expected to debit from Velexis's wallet for it
-- (`expected_debit_amount`, the order amount plus the supplier's fee, in the wallet's currency, which
-- `expected_debit_currency` names) and that fee on its own (`supplier_fee_amount`: PKFare's merchant fee). The source's
-- price call answers them at Price; the repository refuses a priced offer of such a source without them. No answer of
-- the API returns them. All three are nullable and nothing is filled: a priced offer written before this file, or by
-- the previous release during the deploy fan-out, and every priced offer of a source the agency pays (Amadeus), has
-- none. Columns added without a default rewrite no row (conventions §9). No CHECK makes them required (the previous
-- release still writes rows without them) and no index (nothing reads them by value yet). Money as the table's amounts
-- (`numeric(12,2)`), the currency as every currency column (`char(3)`). 0006 stays reserved for OBE-105.
-- Proposed (lead), made after the owner's go for wave 89 and named in the wave's report, where the owner may change it:
-- the file name, the column names and their comments.
ALTER TABLE priced_offers
  ADD COLUMN expected_debit_amount numeric(12,2),
  ADD COLUMN expected_debit_currency char(3),
  ADD COLUMN supplier_fee_amount numeric(12,2);

COMMENT ON COLUMN priced_offers.expected_debit_amount IS 'What the supplier is expected to debit from Velexis''s wallet for this priced offer (the order amount plus the supplier''s fee), in expected_debit_currency: written at Price for a source paid from a supplier balance, from its price call''s answer, never converted; never returned by the API. NULL for a source the agency pays (Amadeus) and on a row written before the column.';
COMMENT ON COLUMN priced_offers.expected_debit_currency IS 'The currency of expected_debit_amount and supplier_fee_amount: the wallet''s currency of Velexis''s supplier account, which is the priced offer''s currency (a pricing in another currency is refused before it is sent; nothing is converted); written at Price with expected_debit_amount for a source paid from a supplier balance, from its price call''s answer; never returned by the API. NULL for a source the agency pays (Amadeus) and on a row written before the column.';
COMMENT ON COLUMN priced_offers.supplier_fee_amount IS 'The supplier''s fee inside expected_debit_amount (PKFare''s merchant fee), in expected_debit_currency, kept as its own amount: written at Price with expected_debit_amount for a source paid from a supplier balance, from its price call''s answer; never returned by the API. NULL for a source the agency pays (Amadeus) and on a row written before the column.';
