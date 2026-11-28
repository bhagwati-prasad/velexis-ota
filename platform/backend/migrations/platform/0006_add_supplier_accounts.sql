-- velexis:phase expand
-- Add Velexis's supplier accounts and their wallet readings, with a column grant on the accounts for the OTA role

-- PBE-079 (ADR-0030 item 5; PADR-0020 items 6, 7 and 13; multi-supplier plan §4.6 and §9.4; platform/docs/data-model.md
-- §4.12). Two tables:
--   - supplier_accounts: Velexis's own account with a supplier other than Amadeus, one per supplier and environment
--     (the main account; plan §4.6: "One main wallet serves every OTA in the first release"). amadeus_accounts stays
--     for Amadeus. An account sells through its supply source, a `velexis` source of the same supplier and environment
--     (composite foreign key on supply_sources_connection_uq, credential_source fixed to `velexis` by a CHECK).
--   - supplier_wallet_readings: one row per balance read of an account's wallet (PBE-087 writes them): the time, the
--     outcome, and for a read that answered a balance, the balance and its currency. No body, no signature.
-- An account's id is a prefixed ULID, `sac_`, and a reading's `swr_` (PLATFORM_ID_PREFIXES).
--
-- The credentials (ota/docs/suppliers/pkfare-facts.md): the partner id is not secret; the partner key signs the legacy
-- `sign`, the MD5 of the partner id and the key (PKF-004); a Signature V2 key is a key id, not secret, and a Base64
-- secret (PKF-005, PKF-010). Which one an adapter signs with depends on the mode of Velexis's Partner ID, which is
-- assumed (PKF-007), so the row holds either or both: the key and the V2 pair are nullable, a CHECK keeps the pair
-- both set or both empty, and another requires the key, the pair or both. The two secrets are envelope ciphertexts
-- under the row's one key id (`encryption_key_id`), sealed with `platform.supplier_accounts.<column>:<id>`
-- (ADR-0010), and secrets:rewrap moves them together (REWRAP_SOURCES).
--
-- New tables only: nothing is written to an existing row, and no backfill runs.

-- Velexis's supplier accounts. The host has no fixed value: PKFare gives the production address after testing (PKF-002)
-- and its value is assumed (PKF-003); the official-host rule in production is PBE-084's. The wallet's currency comes
-- from the balance answer when PBE-084 verifies the account; staff never type it. The floor and the warning level are
-- the owner's to set (PADR-0020 item 13), in the wallet's currency; PBE-084 keeps a `live` account from becoming
-- `active` without a floor.
CREATE TABLE platform.supplier_accounts (
  id                          text PRIMARY KEY CHECK (id LIKE 'sac\_%'),
  supplier_id                 text NOT NULL CONSTRAINT supplier_accounts_not_amadeus_ck CHECK (supplier_id <> 'amadeus'),
  environment                 text NOT NULL CHECK (environment IN ('test','live')),
  credential_source           text NOT NULL DEFAULT 'velexis'
                              CONSTRAINT supplier_accounts_credential_source_ck CHECK (credential_source = 'velexis'),
  host                        text NOT NULL CONSTRAINT supplier_accounts_host_ck
                              CHECK (host ~ '^https://' OR host ~ '^http://127\.0\.0\.1(:[0-9]+)?$'),
  partner_id                  text NOT NULL,
  partner_key_ciphertext      bytea,
  signature_key_id            text,
  signature_secret_ciphertext bytea,
  encryption_key_id           text NOT NULL,
  status                      text NOT NULL DEFAULT 'pending_verification'
                              CHECK (status IN ('pending_verification','active','invalid_credentials','disabled')),
  last_verified_at            timestamptz,
  last_error                  text,
  wallet_currency             char(3) CONSTRAINT supplier_accounts_wallet_currency_ck CHECK (wallet_currency ~ '^[A-Z]{3}$'),
  wallet_floor                numeric(12,2) CONSTRAINT supplier_accounts_wallet_floor_ck CHECK (wallet_floor >= 0),
  wallet_warning_level        numeric(12,2)
                              CONSTRAINT supplier_accounts_wallet_warning_level_ck CHECK (wallet_warning_level >= 0),
  supply_source_id            text NOT NULL,
  version                     integer NOT NULL DEFAULT 1,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_accounts_signature_pair_ck CHECK ((signature_key_id IS NULL) = (signature_secret_ciphertext IS NULL)),
  CONSTRAINT supplier_accounts_credential_ck CHECK (partner_key_ciphertext IS NOT NULL OR signature_secret_ciphertext IS NOT NULL),
  CONSTRAINT supplier_accounts_supplier_env_uq UNIQUE (supplier_id, environment),
  CONSTRAINT supplier_accounts_supply_source_uq UNIQUE (supply_source_id),
  CONSTRAINT supplier_accounts_supply_source_fk FOREIGN KEY (supply_source_id, supplier_id, environment, credential_source)
    REFERENCES platform.supply_sources (id, supplier_id, environment, credential_source)
);
COMMENT ON TABLE platform.supplier_accounts IS 'Velexis''s own account with a supplier other than Amadeus, one per supplier and environment, which serves every OTA on its supply source.';
COMMENT ON COLUMN platform.supplier_accounts.id IS 'Account id (sac_ + ULID).';
COMMENT ON COLUMN platform.supplier_accounts.supplier_id IS 'Supplier of the account (never amadeus: amadeus_accounts holds those); the supply source''s supplier (composite FK).';
COMMENT ON COLUMN platform.supplier_accounts.environment IS 'test or live.';
COMMENT ON COLUMN platform.supplier_accounts.credential_source IS 'Always velexis: part of the composite FK, so the account''s supply source is a Velexis source.';
COMMENT ON COLUMN platform.supplier_accounts.host IS 'Supplier API host (https), or the loopback fake in development; no fixed value per environment (PKF-002, PKF-003).';
COMMENT ON COLUMN platform.supplier_accounts.partner_id IS 'Partner id the supplier issued to Velexis (not secret).';
COMMENT ON COLUMN platform.supplier_accounts.partner_key_ciphertext IS 'Envelope-encrypted partner key, which signs the legacy sign (PKF-004); NULL when the account has only a Signature V2 key.';
COMMENT ON COLUMN platform.supplier_accounts.signature_key_id IS 'Signature V2 key id (not secret, PKF-010); set together with signature_secret_ciphertext. A new V2 key replaces the pair.';
COMMENT ON COLUMN platform.supplier_accounts.signature_secret_ciphertext IS 'Envelope-encrypted Signature V2 secret (PKF-005, PKF-010); set together with signature_key_id.';
COMMENT ON COLUMN platform.supplier_accounts.encryption_key_id IS 'KEK id that wraps the data keys of both secrets.';
COMMENT ON COLUMN platform.supplier_accounts.status IS 'Credential health after the last verification, as amadeus_accounts.status.';
COMMENT ON COLUMN platform.supplier_accounts.last_verified_at IS 'Last successful balance read of a verification.';
COMMENT ON COLUMN platform.supplier_accounts.last_error IS 'Last verification error (HTTP status and supplier code; no secret, signature or body).';
COMMENT ON COLUMN platform.supplier_accounts.wallet_currency IS 'Currency of the wallet, from the balance answer of the last verification (never typed by staff); not secret, and the OTA backend reads it.';
COMMENT ON COLUMN platform.supplier_accounts.wallet_floor IS 'Balance under which the account''s source stops for every OTA, in the wallet''s currency; set by the owner.';
COMMENT ON COLUMN platform.supplier_accounts.wallet_warning_level IS 'Balance under which staff get a warning, in the wallet''s currency; set by the owner.';
COMMENT ON COLUMN platform.supplier_accounts.supply_source_id IS 'The account''s supply source: a velexis source of the same supplier and environment (composite FK), one per account.';
COMMENT ON COLUMN platform.supplier_accounts.version IS 'Optimistic-locking counter.';
COMMENT ON COLUMN platform.supplier_accounts.created_at IS 'Row creation time.';
COMMENT ON COLUMN platform.supplier_accounts.updated_at IS 'Last modification time.';

-- One row per balance read: the three outcomes of the balance gateway (PBE-083 step 4). Only a read that answered a
-- balance holds one, with its currency. Which balance the supplier's ticketing debits is assumed (PKF-060).
CREATE TABLE platform.supplier_wallet_readings (
  id                  text PRIMARY KEY CHECK (id LIKE 'swr\_%'),
  supplier_account_id text NOT NULL REFERENCES platform.supplier_accounts (id) ON DELETE RESTRICT,
  read_at             timestamptz NOT NULL,
  outcome             text NOT NULL
                      CONSTRAINT supplier_wallet_readings_outcome_ck CHECK (outcome IN ('balance','rejected','unavailable')),
  balance             numeric(12,2),
  currency            char(3) CONSTRAINT supplier_wallet_readings_currency_ck CHECK (currency ~ '^[A-Z]{3}$'),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_wallet_readings_balance_ck CHECK (
    (outcome = 'balance' AND balance IS NOT NULL AND currency IS NOT NULL)
    OR (outcome <> 'balance' AND balance IS NULL AND currency IS NULL)
  )
);
CREATE INDEX supplier_wallet_readings_account_idx ON platform.supplier_wallet_readings (supplier_account_id, read_at DESC);
COMMENT ON TABLE platform.supplier_wallet_readings IS 'One balance read of a Velexis supplier account''s wallet each; never a request or answer body, a key or a signature.';
COMMENT ON COLUMN platform.supplier_wallet_readings.id IS 'Reading id (swr_ + ULID).';
COMMENT ON COLUMN platform.supplier_wallet_readings.supplier_account_id IS 'Account whose wallet was read.';
COMMENT ON COLUMN platform.supplier_wallet_readings.read_at IS 'When the balance was read.';
COMMENT ON COLUMN platform.supplier_wallet_readings.outcome IS 'balance (the supplier answered a balance), rejected (credentials or host refused, a redirect included) or unavailable (time-out, network or server error).';
COMMENT ON COLUMN platform.supplier_wallet_readings.balance IS 'The balance read (outcome balance only), in currency. Proposed: the available balance; which balance ticketing debits is assumed (PKF-060).';
COMMENT ON COLUMN platform.supplier_wallet_readings.currency IS 'Currency of the balance (outcome balance only).';
COMMENT ON COLUMN platform.supplier_wallet_readings.created_at IS 'Row creation time.';

-- Privileges. velexis_platform_app owns the data (it also gets DML from the default privileges of
-- deploy/postgres/bootstrap.sql). velexis_ota_app reads, column by column as on accounts, what an adapter needs to
-- sign a request (the host, the partner id, the key and the V2 pair as ciphertexts with their key id), which account
-- serves a source, its status, and the wallet's currency, in which OBE-165 prices the expected debit and OBE-177 counts
-- the daily limit. It never reads the floor, the warning level or a balance, and nothing of supplier_wallet_readings.
GRANT SELECT, INSERT, UPDATE, DELETE ON platform.supplier_accounts, platform.supplier_wallet_readings
  TO velexis_platform_app;
GRANT SELECT (id, supplier_id, environment, host, partner_id, partner_key_ciphertext, signature_key_id,
  signature_secret_ciphertext, encryption_key_id, status, wallet_currency, supply_source_id)
  ON platform.supplier_accounts TO velexis_ota_app;
