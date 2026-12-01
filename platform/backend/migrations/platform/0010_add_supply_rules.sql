-- velexis:phase expand
-- Add Velexis's supply rules: the rules table with every version, the sources and the OTAs each version names

-- PBE-089 (plan §4.3 and §4.15; ADR-0030 item 20; OADR-0019 items 12 and 13; platform/docs/data-model.md §4.15). The
-- owner's go for wave 77 accepted the Velexis part of OADR-0019 item 13 (Velexis staff write Velexis's rules through
-- the platform admin's operations, and no rule crosses ownership) and the sentence of the lead's ruling S14 that this
-- file builds: a Velexis rule carries an environment column and keeps its sources as `supply_sources` rows, and the
-- API takes and answers current supply ids. A rule is data only (plan A2): one hook, conditions, exactly one effect,
-- a priority, an active window, a version, a state and the OTAs it is for, all or named ones. Four tables hold it:
--   - supply_rules: one row per rule, `rul_` + ULID (PLATFORM_ID_PREFIXES), with its environment, its state and its
--     current version's content;
--   - supply_rule_versions: every version of a rule, the current one included, with who wrote it, when and why; a
--     change adds the next version and keeps the earlier one;
--   - supply_rule_sources: the supply sources a version names, as `supply_sources` rows, so a rotated supply id
--     (PBE-080) changes nothing a rule matches: `condition` for the sources of `conditions.supplyIds`, `preferred`
--     for the source of the effect `prefer_source`;
--   - supply_rule_tenants: the OTAs a version names, when it is not for every OTA (`all_tenants`).
-- The stored shapes are those of the rule model of the OTA backend (OBE-189, supply-rules.types.ts): `conditions`
-- holds the condition fields but `supplyIds`, and `effect` the one effect with its values, but the `supplyId` of
-- `prefer_source`, which the `preferred` source row holds. The platform admin's service checks the rest before a
-- write (PBE-089 step 3): one effect that fits its hook, the numbers inside the model's bounds, the dates, days and
-- window in order, and step 4: every source a Velexis source of the rule's environment, every named OTA one that
-- exists. The CHECKs below hold what one row can hold: the hooks, the states, the environments, the bounds of the
-- version and the priority, the window in order, a JSON object in `conditions` and `effect`, and a reason of 5 to 500
-- characters.
--
-- Nothing is deleted: no operation deletes a rule, and a change keeps the earlier version. velexis_platform_app may
-- not delete or truncate supply_rules, and may only read and insert the three tables of the versions, as 0007 does on
-- supply_case_events. A source a version names is never deleted (ON DELETE RESTRICT; a source with supply ids is not
-- deleted anyway, 0008). A named OTA that is deleted leaves the versions that named it (ON DELETE CASCADE, which runs
-- as the table's owner): a rule that named only that OTA then names none and applies to no OTA.
--
-- The OTA role gets no grant here: PBE-088 adds its SELECT with its only reader (the lead's ruling S16), and
-- R__ota_read_access.sql does not change. No row is written: there are no rules before this file.
--
-- Proposed (lead), made after the owner's go for wave 77 and named in the wave's report, where the owner may change
-- it: the file's number 0010 and phase, the four tables, their names, columns and types, the state values `on` and
-- `off` with `off` for a new rule, `all_tenants`, the roles `condition` and `preferred`, the CHECKs, the cascade of a
-- deleted OTA, and the privileges. A change after the merge is a later migration (conventions §9).

CREATE TABLE platform.supply_rules (
  id                    text PRIMARY KEY CHECK (id LIKE 'rul\_%'),
  environment           text NOT NULL CHECK (environment IN ('test','live')),
  state                 text NOT NULL DEFAULT 'off' CONSTRAINT supply_rules_state_ck CHECK (state IN ('on','off')),
  version               integer NOT NULL DEFAULT 1 CONSTRAINT supply_rules_version_ck CHECK (version >= 1),
  hook                  text NOT NULL CONSTRAINT supply_rules_hook_ck
                        CHECK (hook IN ('pre-action','post-action','post-merge')),
  conditions            jsonb NOT NULL DEFAULT '{}'::jsonb CONSTRAINT supply_rules_conditions_ck
                        CHECK (jsonb_typeof(conditions) = 'object'),
  effect                jsonb NOT NULL CONSTRAINT supply_rules_effect_ck CHECK (jsonb_typeof(effect) = 'object'),
  priority              integer NOT NULL CONSTRAINT supply_rules_priority_ck CHECK (priority BETWEEN 0 AND 100000),
  active_from           timestamptz,
  active_until          timestamptz,
  all_tenants           boolean NOT NULL,
  updated_by_account_id text REFERENCES platform.accounts (id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supply_rules_window_ck CHECK (active_from IS NULL OR active_until IS NULL OR active_from < active_until)
);
CREATE INDEX supply_rules_environment_idx ON platform.supply_rules (environment, state);
COMMENT ON TABLE platform.supply_rules IS 'Velexis''s supply rules: data that the engine''s hooks apply to Velexis sources, written by Velexis staff; never shown to an OTA.';
COMMENT ON COLUMN platform.supply_rules.id IS 'Rule id (rul_ + ULID).';
COMMENT ON COLUMN platform.supply_rules.environment IS 'test or live: the environment whose Velexis sources the rule may name and whose OTAs it applies to.';
COMMENT ON COLUMN platform.supply_rules.state IS 'on = applied; off = kept and never applied. A new rule starts off; a switch is no new version.';
COMMENT ON COLUMN platform.supply_rules.version IS 'The current version (supply_rule_versions); If-Match carries it, and a priced offer pins it with the id.';
COMMENT ON COLUMN platform.supply_rules.hook IS 'pre-action, post-action or post-merge (ADR-0030 item 29).';
COMMENT ON COLUMN platform.supply_rules.conditions IS 'The current version''s conditions, as the rule model stores them (OBE-189), but supplyIds: the condition rows of supply_rule_sources hold them.';
COMMENT ON COLUMN platform.supply_rules.effect IS 'The current version''s one effect with its values (OBE-189), but the supplyId of prefer_source: its preferred row of supply_rule_sources holds it.';
COMMENT ON COLUMN platform.supply_rules.priority IS 'Evaluation order, 0 to 100000, lower first, then id.';
COMMENT ON COLUMN platform.supply_rules.active_from IS 'Start of the active window (inclusive); NULL = open.';
COMMENT ON COLUMN platform.supply_rules.active_until IS 'End of the active window (exclusive); NULL = open.';
COMMENT ON COLUMN platform.supply_rules.all_tenants IS 'true = for every OTA; false = for the OTAs of supply_rule_tenants at the current version.';
COMMENT ON COLUMN platform.supply_rules.updated_by_account_id IS 'Platform admin who last created, changed or switched the rule; NULL once that account is gone.';
COMMENT ON COLUMN platform.supply_rules.created_at IS 'Row creation time.';
COMMENT ON COLUMN platform.supply_rules.updated_at IS 'Last change or switch.';

CREATE TABLE platform.supply_rule_versions (
  supply_rule_id        text NOT NULL REFERENCES platform.supply_rules (id) ON DELETE RESTRICT,
  version               integer NOT NULL CONSTRAINT supply_rule_versions_version_ck CHECK (version >= 1),
  hook                  text NOT NULL CONSTRAINT supply_rule_versions_hook_ck
                        CHECK (hook IN ('pre-action','post-action','post-merge')),
  conditions            jsonb NOT NULL DEFAULT '{}'::jsonb CONSTRAINT supply_rule_versions_conditions_ck
                        CHECK (jsonb_typeof(conditions) = 'object'),
  effect                jsonb NOT NULL CONSTRAINT supply_rule_versions_effect_ck CHECK (jsonb_typeof(effect) = 'object'),
  priority              integer NOT NULL CONSTRAINT supply_rule_versions_priority_ck CHECK (priority BETWEEN 0 AND 100000),
  active_from           timestamptz,
  active_until          timestamptz,
  all_tenants           boolean NOT NULL,
  changed_by_account_id text REFERENCES platform.accounts (id) ON DELETE SET NULL,
  reason                text NOT NULL CONSTRAINT supply_rule_versions_reason_ck CHECK (char_length(reason) BETWEEN 5 AND 500),
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (supply_rule_id, version),
  CONSTRAINT supply_rule_versions_window_ck
    CHECK (active_from IS NULL OR active_until IS NULL OR active_from < active_until)
);
COMMENT ON TABLE platform.supply_rule_versions IS 'Every version of a supply rule, the current one included; append-only: a change adds the next version and keeps this one.';
COMMENT ON COLUMN platform.supply_rule_versions.supply_rule_id IS 'Rule of the version.';
COMMENT ON COLUMN platform.supply_rule_versions.version IS 'Version number, from 1.';
COMMENT ON COLUMN platform.supply_rule_versions.hook IS 'The version''s hook.';
COMMENT ON COLUMN platform.supply_rule_versions.conditions IS 'The version''s conditions, but supplyIds (supply_rule_sources).';
COMMENT ON COLUMN platform.supply_rule_versions.effect IS 'The version''s one effect, but the supplyId of prefer_source (supply_rule_sources).';
COMMENT ON COLUMN platform.supply_rule_versions.priority IS 'The version''s priority.';
COMMENT ON COLUMN platform.supply_rule_versions.active_from IS 'The version''s window start (inclusive); NULL = open.';
COMMENT ON COLUMN platform.supply_rule_versions.active_until IS 'The version''s window end (exclusive); NULL = open.';
COMMENT ON COLUMN platform.supply_rule_versions.all_tenants IS 'true = for every OTA; false = for the OTAs of supply_rule_tenants at this version.';
COMMENT ON COLUMN platform.supply_rule_versions.changed_by_account_id IS 'Platform admin who wrote the version; NULL once that account is gone.';
COMMENT ON COLUMN platform.supply_rule_versions.reason IS 'Why the version was written (5 to 500 characters, trimmed).';
COMMENT ON COLUMN platform.supply_rule_versions.created_at IS 'When the version was written.';

CREATE TABLE platform.supply_rule_sources (
  supply_rule_id   text NOT NULL,
  version          integer NOT NULL,
  role             text NOT NULL CONSTRAINT supply_rule_sources_role_ck CHECK (role IN ('condition','preferred')),
  supply_source_id text NOT NULL REFERENCES platform.supply_sources (id) ON DELETE RESTRICT,
  PRIMARY KEY (supply_rule_id, version, role, supply_source_id),
  CONSTRAINT supply_rule_sources_version_fk FOREIGN KEY (supply_rule_id, version)
    REFERENCES platform.supply_rule_versions (supply_rule_id, version) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX supply_rule_sources_preferred_uq ON platform.supply_rule_sources (supply_rule_id, version)
  WHERE role = 'preferred';
CREATE INDEX supply_rule_sources_source_idx ON platform.supply_rule_sources (supply_source_id);
COMMENT ON TABLE platform.supply_rule_sources IS 'The supply sources a rule version names, as supply_sources rows, so a rotated supply id changes nothing the rule matches; append-only.';
COMMENT ON COLUMN platform.supply_rule_sources.supply_rule_id IS 'Rule of the version.';
COMMENT ON COLUMN platform.supply_rule_sources.version IS 'Version that names the source.';
COMMENT ON COLUMN platform.supply_rule_sources.role IS 'condition = one of conditions.supplyIds; preferred = the source of the effect prefer_source (one per version).';
COMMENT ON COLUMN platform.supply_rule_sources.supply_source_id IS 'A Velexis source of the rule''s environment (the platform admin''s service checks it).';

CREATE TABLE platform.supply_rule_tenants (
  supply_rule_id text NOT NULL,
  version        integer NOT NULL,
  tenant_id      text NOT NULL REFERENCES platform.tenants (id) ON DELETE CASCADE,
  PRIMARY KEY (supply_rule_id, version, tenant_id),
  CONSTRAINT supply_rule_tenants_version_fk FOREIGN KEY (supply_rule_id, version)
    REFERENCES platform.supply_rule_versions (supply_rule_id, version) ON DELETE RESTRICT
);
CREATE INDEX supply_rule_tenants_tenant_idx ON platform.supply_rule_tenants (tenant_id);
COMMENT ON TABLE platform.supply_rule_tenants IS 'The OTAs a rule version is for, when it is not for every OTA; append-only.';
COMMENT ON COLUMN platform.supply_rule_tenants.supply_rule_id IS 'Rule of the version.';
COMMENT ON COLUMN platform.supply_rule_tenants.version IS 'Version that names the OTA.';
COMMENT ON COLUMN platform.supply_rule_tenants.tenant_id IS 'An OTA the version is for.';

-- No rule is deleted, and the versions are append-only for the platform role (bootstrap.sql's default privileges gave
-- it SELECT, INSERT, UPDATE and DELETE on the new tables).
REVOKE DELETE, TRUNCATE ON platform.supply_rules FROM velexis_platform_app;
REVOKE UPDATE, DELETE, TRUNCATE ON platform.supply_rule_versions, platform.supply_rule_sources,
  platform.supply_rule_tenants FROM velexis_platform_app;
