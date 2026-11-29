-- velexis:phase expand
-- Add an OTA's daily limit of tickets paid from Velexis's wallet, 0 by default, as a column of tenants

-- PBE-082 (ADR-0030 items 23 and 27; PADR-0020 items 17 and 18; multi-supplier plan §4.6 and the lead's ruling S8;
-- platform/docs/data-model.md §4.14). The owner's words of 2026-11-25: "Keep limit to 0. It should be configurable
-- from Platform Admin's OTA management." and of 2026-11-26: "no ticket is paid from the wallet until staff set a
-- limit." One value per OTA: an amount in minor units of the currency of Velexis's PKFare wallet (the supplier
-- account's wallet_currency, 0006, which staff never type), per UTC calendar day, counting the sum of the expected
-- debits of the OTA's orders whose payment was requested that day. The unit, the day and what it counts: Proposed
-- (lead); accepted with the owner's go for wave 74 on 2026-11-29 (ADR-0030 item 26). The platform admin sets it
-- (adminSetSupplyDailyLimit, with a reason and an audit row; the tenant event after the commit); the OTA backend reads
-- it with the cached tenant row (tenant:<tenantId>) and enforces it before the payment capture (OBE-177). This file
-- stores the value; nothing enforces it yet.
--
-- NOT NULL DEFAULT 0 is an expand step that rewrites no row (PostgreSQL 16 stores a constant default in the catalog):
-- every OTA, existing or new, has 0 until staff set a limit, and the previous release, which names no such column,
-- keeps writing tenants. The CHECK keeps the value between 0 and 9007199254740991, the largest integer a JSON number
-- and a JavaScript number hold exactly, so the API answers it as a number with no loss; bigint, because an amount in
-- the minor units of some currencies passes the range of integer. The column, its name, its type and its bound are
-- Proposed (lead), made after the owner's go for wave 74 and named in the wave's report, where the owner may change
-- them; a change after the merge is a later migration (conventions §9).
--
-- Privileges: velexis_platform_app writes the column under its table-level privileges on tenants, and the table-level
-- SELECT of velexis_ota_app on tenants (R__ota_read_access.sql) covers it, so nothing is granted here.
ALTER TABLE platform.tenants ADD COLUMN supply_daily_limit_minor bigint NOT NULL DEFAULT 0
  CONSTRAINT tenants_supply_daily_limit_minor_ck
    CHECK (supply_daily_limit_minor BETWEEN 0 AND 9007199254740991);

COMMENT ON COLUMN platform.tenants.supply_daily_limit_minor IS 'Daily limit of tickets paid from Velexis''s wallet for the OTA: minor units of the currency of Velexis''s PKFare wallet, per UTC calendar day, counting the expected debits of the orders whose payment was requested that day; 0 (the default) pays no ticket from the wallet; set by adminSetSupplyDailyLimit, enforced by the OTA backend before the capture.';
