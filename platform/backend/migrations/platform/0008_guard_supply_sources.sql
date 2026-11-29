-- velexis:phase expand
-- Close the three integrity gaps of the supply registry and give the rows written since 0005 their supply source

-- PBE-080 (ADR-0030 items 3, 11 and 15; PADR-0020 items 5 and 8; multi-supplier plan §4.4, the paragraph "Id"; the
-- block's notes of 2026-11-27 and 2026-11-29). PBE-078's file 0005 left three gaps, and this file closes them:
--   1. No constraint stopped a `tenant` connection from pointing at another OTA's own source. A constraint trigger on
--      supplier_connections now checks that a `tenant` row's source belongs to the row's own OTA.
--   2. An account's source was checked for its environment only. A constraint trigger on amadeus_accounts now checks
--      that the source is a `velexis` source of `amadeus` (the foreign key still checks the environment).
--   3. supply_source_ids rows went with their source (ON DELETE CASCADE), and an own source with its OTA, so "an id is
--      unique for ever" held by randomness, not by the database. The id history is now append-only: the foreign key
--      is ON DELETE RESTRICT, so neither a source with ids nor an OTA with such an own source can be deleted, and
--      velexis_platform_app may no longer update, delete or truncate the table, except the UPDATE of retired_at that a
--      rotation writes. A revoke alone would not stop the cascade, which runs as the table's owner. A trigger keeps a
--      row's id, source and issue time, and a retired id retired.
-- A fourth trigger keeps a source's supplier, environment, credential source and OTA as they were written: the two
-- checks above read them, and a source is one supplier used through one account (plan §4.4). The four checks are
-- triggers, not foreign keys: a foreign key would need a column that copies the OTA for own rows only, or the supplier
-- and credential source on amadeus_accounts, and this file adds no column. The constraint triggers run after each row,
-- at the end of the statement, as the foreign keys' checks do. Each error carries SQLSTATE 23514 and the name of its
-- check (RAISE … CONSTRAINT), so a test reads it as it reads a CHECK. Proposed (lead), made after the owner's go for
-- wave 74 and named in the wave's report, where the owner may change it: the four triggers, their names and the
-- fixed columns of a source. The table and column comments of 0005 stay as they are: they still hold, and a changed
-- comment would change the generated table types (packages/db/src/generated/platform.ts), which this file leaves as
-- they are.
--
-- The rows written since 0005 (platform rows, not tenant data, so the fill runs here; conventions §9): the previous
-- release writes a new Velexis Amadeus account and an own connection without a supply source (PBE-080 gives both
-- their source from this release). As 0005 did, every account and every `tenant` connection without a source gets one,
-- with one supply id drawn in SQL from gen_random_uuid(), and every `velexis` connection without a source shares its
-- account's. The rows keep their `version` and `updated_at`. The checks run after the triggers exist, so the fill is
-- checked like any write; a last check covers the rows written before this file, and stops the migration if a
-- connection or an account is left without a source, a source without exactly one current id, or a row breaks one of
-- the checks above.

-- 3. The id history: a source with ids is never deleted, and velexis_platform_app only retires ids.
ALTER TABLE platform.supply_source_ids
  ADD CONSTRAINT supply_source_ids_supply_source_fk FOREIGN KEY (supply_source_id)
    REFERENCES platform.supply_sources (id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE platform.supply_source_ids DROP CONSTRAINT supply_source_ids_supply_source_id_fkey;
ALTER TABLE platform.supply_source_ids VALIDATE CONSTRAINT supply_source_ids_supply_source_fk;

CREATE FUNCTION platform.supply_source_ids_history_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.supply_id IS DISTINCT FROM OLD.supply_id
     OR NEW.supply_source_id IS DISTINCT FROM OLD.supply_source_id
     OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
     OR (OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at) THEN
    RAISE EXCEPTION 'platform.supply_source_ids: a supply id keeps its source and issue time, and a retired id stays retired'
      USING ERRCODE = 'check_violation', SCHEMA = 'platform', TABLE = 'supply_source_ids',
            CONSTRAINT = 'supply_source_ids_history_ck';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER supply_source_ids_history_ck BEFORE UPDATE ON platform.supply_source_ids
  FOR EACH ROW EXECUTE FUNCTION platform.supply_source_ids_history_check();

REVOKE UPDATE, DELETE, TRUNCATE ON platform.supply_source_ids FROM velexis_platform_app;
GRANT UPDATE (retired_at) ON platform.supply_source_ids TO velexis_platform_app;

-- A source keeps its supplier, environment, credential source and OTA.
CREATE FUNCTION platform.supply_sources_owner_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.supplier_id IS DISTINCT FROM OLD.supplier_id
     OR NEW.environment IS DISTINCT FROM OLD.environment
     OR NEW.credential_source IS DISTINCT FROM OLD.credential_source
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'platform.supply_sources: a source keeps its supplier, environment, credential source and OTA'
      USING ERRCODE = 'check_violation', SCHEMA = 'platform', TABLE = 'supply_sources',
            CONSTRAINT = 'supply_sources_owner_fixed_ck';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER supply_sources_owner_fixed_ck BEFORE UPDATE ON platform.supply_sources
  FOR EACH ROW EXECUTE FUNCTION platform.supply_sources_owner_check();

-- 1. A `tenant` connection sells through its own OTA's source.
CREATE FUNCTION platform.supplier_connections_source_tenant_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.credential_source = 'tenant' AND NEW.supply_source_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM platform.supply_sources AS s WHERE s.id = NEW.supply_source_id AND s.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'platform.supplier_connections: the source of a tenant connection is its own OTA''s'
      USING ERRCODE = 'check_violation', SCHEMA = 'platform', TABLE = 'supplier_connections',
            CONSTRAINT = 'supplier_connections_source_tenant_ck';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER supplier_connections_source_tenant_ck
  AFTER INSERT OR UPDATE OF supply_source_id, tenant_id, credential_source ON platform.supplier_connections
  FOR EACH ROW EXECUTE FUNCTION platform.supplier_connections_source_tenant_check();

-- 2. A Velexis Amadeus account sells through a `velexis` source of `amadeus`.
CREATE FUNCTION platform.amadeus_accounts_source_kind_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.supply_source_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM platform.supply_sources AS s
    WHERE s.id = NEW.supply_source_id AND s.supplier_id = 'amadeus' AND s.credential_source = 'velexis'
  ) THEN
    RAISE EXCEPTION 'platform.amadeus_accounts: the source of a Velexis Amadeus account is a velexis source of amadeus'
      USING ERRCODE = 'check_violation', SCHEMA = 'platform', TABLE = 'amadeus_accounts',
            CONSTRAINT = 'amadeus_accounts_source_kind_ck';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER amadeus_accounts_source_kind_ck
  AFTER INSERT OR UPDATE OF supply_source_id ON platform.amadeus_accounts
  FOR EACH ROW EXECUTE FUNCTION platform.amadeus_accounts_source_kind_check();

-- The fill of the rows written since 0005, as 0005's backfill: one source and one supply id per Velexis Amadeus account
-- and per `tenant` connection without a source, drawn per row and kept by the MATERIALIZED CTE.
WITH owners AS (
  SELECT 'amadeus_account' AS owner, a.id AS owner_id, 'amadeus' AS supplier_id, a.environment,
         'velexis' AS credential_source, NULL::text AS tenant_id
  FROM platform.amadeus_accounts AS a
  WHERE a.supply_source_id IS NULL
  UNION ALL
  SELECT 'supplier_connection', c.id, c.provider, c.environment, 'tenant', c.tenant_id
  FROM platform.supplier_connections AS c
  WHERE c.credential_source = 'tenant' AND c.supply_source_id IS NULL
),
draws AS (
  SELECT o.*,
         floor(extract(epoch FROM now()) * 1000)::bigint::bit(50)
           || ('x' || substr(r.source_hex, 1, 12) || substr(r.source_hex, 21, 8))::bit(80) AS source_bits,
         ('x' || substr(r.id_hex, 1, 12) || substr(r.id_hex, 21, 8))::bit(80) AS id_bits
  FROM owners AS o
  CROSS JOIN LATERAL (
    SELECT replace(gen_random_uuid()::text, '-', '') AS source_hex,
           replace(gen_random_uuid()::text, '-', '') AS id_hex
    WHERE o.owner_id IS NOT NULL
  ) AS r
),
drawn AS MATERIALIZED (
  SELECT d.owner, d.owner_id, d.supplier_id, d.environment, d.credential_source, d.tenant_id,
         'ssr_' || (SELECT string_agg(substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ',
                                            substring(d.source_bits FROM n * 5 + 1 FOR 5)::integer + 1, 1), ''
                                     ORDER BY n)
                    FROM generate_series(0, 25) AS n) AS source_id,
         'sup_' || (SELECT string_agg(substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ',
                                            substring(d.id_bits FROM n * 5 + 1 FOR 5)::integer + 1, 1), ''
                                     ORDER BY n)
                    FROM generate_series(0, 15) AS n) AS supply_id
  FROM draws AS d
),
sources AS (
  INSERT INTO platform.supply_sources (id, supplier_id, environment, credential_source, tenant_id)
  SELECT source_id, supplier_id, environment, credential_source, tenant_id FROM drawn
),
supply_ids AS (
  INSERT INTO platform.supply_source_ids (supply_id, supply_source_id)
  SELECT supply_id, source_id FROM drawn
),
accounts AS (
  UPDATE platform.amadeus_accounts AS a
  SET supply_source_id = d.source_id
  FROM drawn AS d
  WHERE d.owner = 'amadeus_account' AND a.id = d.owner_id
)
UPDATE platform.supplier_connections AS c
SET supply_source_id = d.source_id
FROM drawn AS d
WHERE d.owner = 'supplier_connection' AND c.id = d.owner_id;

-- A `velexis` connection without a source shares the source of its account.
UPDATE platform.supplier_connections AS c
SET supply_source_id = a.supply_source_id
FROM platform.amadeus_accounts AS a
WHERE c.credential_source = 'velexis' AND c.supply_source_id IS NULL AND a.id = c.amadeus_account_id;

-- Every row holds its source, every source one current id, and no row written before this file breaks a check above.
DO $$
DECLARE
  missing bigint;
BEGIN
  SELECT count(*) INTO missing FROM platform.supplier_connections WHERE supply_source_id IS NULL;
  IF missing > 0 THEN
    RAISE EXCEPTION 'platform.supplier_connections.supply_source_id: % row(s) without a supply source after the fill', missing;
  END IF;
  SELECT count(*) INTO missing FROM platform.amadeus_accounts WHERE supply_source_id IS NULL;
  IF missing > 0 THEN
    RAISE EXCEPTION 'platform.amadeus_accounts.supply_source_id: % row(s) without a supply source after the fill', missing;
  END IF;
  SELECT count(*) INTO missing FROM platform.supply_sources AS s
  WHERE (SELECT count(*) FROM platform.supply_source_ids AS i WHERE i.supply_source_id = s.id AND i.retired_at IS NULL) <> 1;
  IF missing > 0 THEN
    RAISE EXCEPTION 'platform.supply_source_ids: % source(s) without exactly one current supply id after the fill', missing;
  END IF;
  SELECT count(*) INTO missing FROM platform.supplier_connections AS c
  JOIN platform.supply_sources AS s ON s.id = c.supply_source_id
  WHERE c.credential_source = 'tenant' AND s.tenant_id IS DISTINCT FROM c.tenant_id;
  IF missing > 0 THEN
    RAISE EXCEPTION 'platform.supplier_connections: % tenant connection(s) on another OTA''s source', missing
      USING ERRCODE = 'check_violation', CONSTRAINT = 'supplier_connections_source_tenant_ck';
  END IF;
  SELECT count(*) INTO missing FROM platform.amadeus_accounts AS a
  JOIN platform.supply_sources AS s ON s.id = a.supply_source_id
  WHERE s.supplier_id <> 'amadeus' OR s.credential_source <> 'velexis';
  IF missing > 0 THEN
    RAISE EXCEPTION 'platform.amadeus_accounts: % account(s) on a source that is not a velexis source of amadeus', missing
      USING ERRCODE = 'check_violation', CONSTRAINT = 'amadeus_accounts_source_kind_ck';
  END IF;
END
$$;
