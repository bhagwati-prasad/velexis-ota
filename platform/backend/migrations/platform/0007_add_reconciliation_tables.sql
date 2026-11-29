-- velexis:phase expand
-- Add the reconciliation tables: the staff roles, the supply ledger, the supply cases and their append-only events

-- PBE-090 (ADR-0030 items 7, 8 and 22; PADR-0021 items 2, 4, 6 and 8; multi-supplier plan §4.12 and §4.13;
-- platform/docs/data-model.md §4.13). Four tables, written by the platform only:
--   - platform_staff_roles: one row per grant of a role to an account (today only the reconciliation role), with who
--     granted it, when and why, and who revoked it and when. An account holds a role at most once at a time.
--   - supply_ledger: one row per supplier order, unique by tenant, environment and supplier order number, kept from
--     the facts the OTA backend reports on the queue (PBE-092): the highest sequence wins.
--   - supply_cases: one supplier-side question on one booking, with its kind, its state, its due time and who took it.
--     A case finds its supplier order through the booking's ledger row; only a case `order_unknown` stores one, by
--     its outcome.
--   - supply_case_events: append-only, one row per step of a case, with the actor, the time, the amount of the step
--     and a note.
-- Ids are prefixed ULIDs (PLATFORM_ID_PREFIXES): psr_, sld_, scs_ and sce_. No column holds a traveller's name,
-- contact or document number: a booking is named by its id and reference only. No platform column references a
-- tenant schema: the booking id is a value (ADR-0003 integration rule 6).
--
-- New tables only: nothing is written to an existing row, and no backfill runs. The column names and types, the
-- prefixes, the role's value, the ledger's statuses and dates, a case's kinds, states and opening key, and an event's
-- steps and actors are Proposed (lead), made after the owner's go for wave 73 and named in the wave's report, where the
-- owner may change it.

-- The grants of a staff role. A revoke ends the row; the rows are never deleted, so they are the history of who held
-- the role. PBE-091 writes them, and its guard reads the current row on every request.
CREATE TABLE platform.platform_staff_roles (
  id                    text PRIMARY KEY CHECK (id LIKE 'psr\_%'),
  account_id            text NOT NULL REFERENCES platform.accounts (id) ON DELETE RESTRICT,
  role                  text NOT NULL CONSTRAINT platform_staff_roles_role_ck CHECK (role IN ('reconciliation')),
  granted_by_account_id text NOT NULL REFERENCES platform.accounts (id) ON DELETE RESTRICT,
  granted_at            timestamptz NOT NULL DEFAULT now(),
  grant_reason          text NOT NULL
                        CONSTRAINT platform_staff_roles_grant_reason_ck CHECK (char_length(grant_reason) BETWEEN 5 AND 500),
  revoked_by_account_id text REFERENCES platform.accounts (id) ON DELETE RESTRICT,
  revoked_at            timestamptz,
  CONSTRAINT platform_staff_roles_revoke_ck CHECK ((revoked_by_account_id IS NULL) = (revoked_at IS NULL)),
  CONSTRAINT platform_staff_roles_revoke_order_ck CHECK (revoked_at >= granted_at)
);
-- An account holds a role at most once at a time; after a revoke it may be granted again.
CREATE UNIQUE INDEX platform_staff_roles_current_uq ON platform.platform_staff_roles (account_id, role)
  WHERE revoked_at IS NULL;
COMMENT ON TABLE platform.platform_staff_roles IS 'One grant of a staff role to an account each (today only the reconciliation role); a revoke ends the row, which stays.';
COMMENT ON COLUMN platform.platform_staff_roles.id IS 'Grant id (psr_ + ULID).';
COMMENT ON COLUMN platform.platform_staff_roles.account_id IS 'Account that holds the role.';
COMMENT ON COLUMN platform.platform_staff_roles.role IS 'The role: reconciliation (PADR-0021 item 2).';
COMMENT ON COLUMN platform.platform_staff_roles.granted_by_account_id IS 'Platform admin who granted the role.';
COMMENT ON COLUMN platform.platform_staff_roles.granted_at IS 'When the role was granted.';
COMMENT ON COLUMN platform.platform_staff_roles.grant_reason IS 'Why the role was granted (5 to 500 characters, trimmed); never a card number.';
COMMENT ON COLUMN platform.platform_staff_roles.revoked_by_account_id IS 'Platform admin who revoked the role; set together with revoked_at.';
COMMENT ON COLUMN platform.platform_staff_roles.revoked_at IS 'When the role was revoked; NULL while the account holds it.';

-- The ledger: one row per supplier order of a Velexis-supplied booking, never one on an OTA's own account (the OTA
-- backend sends no fact for it). The status is the kind of the fact of last_sequence, and that fact's date is set. An
-- amount a source lacks stays empty (OBE-195). The supply id is one of supply_source_ids, so its history names the
-- supplier at any date. PBE-092 upserts a row by tenant, environment and supplier order number and changes it only
-- for a higher sequence. The environment is in the key, as on the OTA's bookings (bookings_amadeus_order_uq): an order
-- of the test environment never shares a row with a live order of the same number.
CREATE TABLE platform.supply_ledger (
  id                      text PRIMARY KEY CHECK (id LIKE 'sld\_%'),
  tenant_id               text NOT NULL REFERENCES platform.tenants (id) ON DELETE RESTRICT,
  environment             text NOT NULL CHECK (environment IN ('test','live')),
  booking_id              text NOT NULL,
  booking_reference       text NOT NULL,
  supply_id               text NOT NULL REFERENCES platform.supply_source_ids (supply_id) ON DELETE RESTRICT,
  supplier_order_ref      text NOT NULL,
  status                  text NOT NULL
                          CONSTRAINT supply_ledger_status_ck
                          CHECK (status IN ('created','paid','ticketed','cancelled','reimbursed')),
  cost_price              numeric(12,2),
  cost_price_currency     char(3),
  expected_debit          numeric(12,2),
  expected_debit_currency char(3),
  reported_debit          numeric(12,2),
  reported_debit_currency char(3),
  reimbursements          numeric(12,2),
  reimbursements_currency char(3),
  ordered_at              timestamptz,
  paid_at                 timestamptz,
  ticketed_at             timestamptz,
  cancelled_at            timestamptz,
  reimbursed_at           timestamptz,
  last_sequence           integer NOT NULL CONSTRAINT supply_ledger_last_sequence_ck CHECK (last_sequence >= 1),
  version                 integer NOT NULL DEFAULT 1,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supply_ledger_order_uq UNIQUE (tenant_id, environment, supplier_order_ref),
  CONSTRAINT supply_ledger_cost_price_ck CHECK (
    (cost_price IS NULL) = (cost_price_currency IS NULL) AND cost_price >= 0 AND cost_price_currency ~ '^[A-Z]{3}$'
  ),
  CONSTRAINT supply_ledger_expected_debit_ck CHECK (
    (expected_debit IS NULL) = (expected_debit_currency IS NULL) AND expected_debit >= 0
    AND expected_debit_currency ~ '^[A-Z]{3}$'
  ),
  CONSTRAINT supply_ledger_reported_debit_ck CHECK (
    (reported_debit IS NULL) = (reported_debit_currency IS NULL) AND reported_debit >= 0
    AND reported_debit_currency ~ '^[A-Z]{3}$'
  ),
  CONSTRAINT supply_ledger_reimbursements_ck CHECK (
    (reimbursements IS NULL) = (reimbursements_currency IS NULL) AND reimbursements >= 0
    AND reimbursements_currency ~ '^[A-Z]{3}$'
  ),
  CONSTRAINT supply_ledger_status_date_ck CHECK (
    CASE status
      WHEN 'created' THEN ordered_at
      WHEN 'paid' THEN paid_at
      WHEN 'ticketed' THEN ticketed_at
      WHEN 'cancelled' THEN cancelled_at
      WHEN 'reimbursed' THEN reimbursed_at
    END IS NOT NULL
  )
);
-- A booking's ledger rows: the handoff's check (PBE-093) and a case's supplier order (PBE-094).
CREATE INDEX supply_ledger_booking_idx ON platform.supply_ledger (tenant_id, booking_id);
COMMENT ON TABLE platform.supply_ledger IS 'One row per supplier order of a Velexis-supplied booking, kept from the OTA backend''s facts (the highest sequence wins); never a traveller''s name, contact or document.';
COMMENT ON COLUMN platform.supply_ledger.id IS 'Ledger row id (sld_ + ULID).';
COMMENT ON COLUMN platform.supply_ledger.tenant_id IS 'OTA whose booking the order serves.';
COMMENT ON COLUMN platform.supply_ledger.environment IS 'test or live.';
COMMENT ON COLUMN platform.supply_ledger.booking_id IS 'The booking''s id in the OTA''s schema (a value: no platform foreign key reaches a tenant schema).';
COMMENT ON COLUMN platform.supply_ledger.booking_reference IS 'The booking''s reference, as OTA staff and the traveller see it.';
COMMENT ON COLUMN platform.supply_ledger.supply_id IS 'Supply id of the booking''s source (supply_source_ids), whose history names the supplier.';
COMMENT ON COLUMN platform.supply_ledger.supplier_order_ref IS 'The supplier''s order number; unique per OTA and environment.';
COMMENT ON COLUMN platform.supply_ledger.status IS 'Kind of the fact of last_sequence: created, paid, ticketed, cancelled (cancelled or released) or reimbursed.';
COMMENT ON COLUMN platform.supply_ledger.cost_price IS 'The OTA''s cost price, in cost_price_currency.';
COMMENT ON COLUMN platform.supply_ledger.cost_price_currency IS 'Currency of cost_price.';
COMMENT ON COLUMN platform.supply_ledger.expected_debit IS 'What the supplier is expected to debit from Velexis''s wallet, in expected_debit_currency.';
COMMENT ON COLUMN platform.supply_ledger.expected_debit_currency IS 'Currency of expected_debit.';
COMMENT ON COLUMN platform.supply_ledger.reported_debit IS 'What the supplier reported as debited, in reported_debit_currency.';
COMMENT ON COLUMN platform.supply_ledger.reported_debit_currency IS 'Currency of reported_debit.';
COMMENT ON COLUMN platform.supply_ledger.reimbursements IS 'What the supplier has reimbursed for the order in all, in reimbursements_currency.';
COMMENT ON COLUMN platform.supply_ledger.reimbursements_currency IS 'Currency of reimbursements.';
COMMENT ON COLUMN platform.supply_ledger.ordered_at IS 'Date of the fact created: when the supplier order was created.';
COMMENT ON COLUMN platform.supply_ledger.paid_at IS 'Date of the fact paid.';
COMMENT ON COLUMN platform.supply_ledger.ticketed_at IS 'Date of the fact ticketed.';
COMMENT ON COLUMN platform.supply_ledger.cancelled_at IS 'Date of the fact cancelled (cancelled or released).';
COMMENT ON COLUMN platform.supply_ledger.reimbursed_at IS 'Date of the last fact reimbursed.';
COMMENT ON COLUMN platform.supply_ledger.last_sequence IS 'Highest sequence of the order''s facts applied; a fact with the same or a lower sequence changes nothing.';
COMMENT ON COLUMN platform.supply_ledger.version IS 'Optimistic-locking counter.';
COMMENT ON COLUMN platform.supply_ledger.created_at IS 'Row creation time.';
COMMENT ON COLUMN platform.supply_ledger.updated_at IS 'Last modification time.';

-- The cases: one supplier-side question on one booking (plan §4.12). The kinds follow the table of plan §4.12, and
-- which steps a kind takes is PBE-094's. The opening key keeps a second delivery of one supply.case_opened from adding
-- a case (PBE-092), and its index also serves a booking's cases. The due time stays empty until PBE-094 sets it.
CREATE TABLE platform.supply_cases (
  id                  text PRIMARY KEY CHECK (id LIKE 'scs\_%'),
  tenant_id           text NOT NULL REFERENCES platform.tenants (id) ON DELETE RESTRICT,
  environment         text NOT NULL CHECK (environment IN ('test','live')),
  booking_id          text NOT NULL,
  kind                text NOT NULL
                      CONSTRAINT supply_cases_kind_ck
                      CHECK (kind IN ('paid_not_ticketed','cancel_request','schedule_change','non_refundable','order_unknown')),
  state               text NOT NULL DEFAULT 'open'
                      CONSTRAINT supply_cases_state_ck
                      CHECK (state IN ('open','taken','quoted','submitted','outcome_recorded','closed')),
  opened_at           timestamptz NOT NULL,
  due_at              timestamptz,
  taken_by_account_id text REFERENCES platform.accounts (id) ON DELETE RESTRICT,
  taken_at            timestamptz,
  escalated_at        timestamptz,
  order_outcome       text CONSTRAINT supply_cases_order_outcome_ck CHECK (order_outcome IN ('found','no_order')),
  supplier_order_ref  text,
  version             integer NOT NULL DEFAULT 1,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supply_cases_opening_uq UNIQUE (tenant_id, booking_id, kind, opened_at),
  CONSTRAINT supply_cases_taken_ck CHECK ((taken_by_account_id IS NULL) = (taken_at IS NULL)),
  CONSTRAINT supply_cases_order_ck CHECK (
    (order_outcome IS NULL OR kind = 'order_unknown')
    AND (supplier_order_ref IS NOT NULL) = (order_outcome IS NOT DISTINCT FROM 'found')
  )
);
COMMENT ON TABLE platform.supply_cases IS 'One supplier-side question on one booking that Velexis supplies, worked by the reconciliation role.';
COMMENT ON COLUMN platform.supply_cases.id IS 'Case id (scs_ + ULID).';
COMMENT ON COLUMN platform.supply_cases.tenant_id IS 'OTA of the booking.';
COMMENT ON COLUMN platform.supply_cases.environment IS 'test or live.';
COMMENT ON COLUMN platform.supply_cases.booking_id IS 'The booking''s id in the OTA''s schema; the case finds its supplier order through the booking''s ledger row.';
COMMENT ON COLUMN platform.supply_cases.kind IS 'paid_not_ticketed, cancel_request, schedule_change, non_refundable or order_unknown (plan §4.12).';
COMMENT ON COLUMN platform.supply_cases.state IS 'open, taken, quoted, submitted, outcome_recorded or closed.';
COMMENT ON COLUMN platform.supply_cases.opened_at IS 'When the OTA backend opened the case (its message).';
COMMENT ON COLUMN platform.supply_cases.due_at IS 'When the case is due; NULL until it is set when the case arrives (PBE-094).';
COMMENT ON COLUMN platform.supply_cases.taken_by_account_id IS 'Role holder who took the case; set together with taken_at.';
COMMENT ON COLUMN platform.supply_cases.taken_at IS 'When the case was taken.';
COMMENT ON COLUMN platform.supply_cases.escalated_at IS 'When the case was marked escalated (overdue for a second day); NULL otherwise.';
COMMENT ON COLUMN platform.supply_cases.order_outcome IS 'Outcome of a case order_unknown only: found (with supplier_order_ref) or no_order.';
COMMENT ON COLUMN platform.supply_cases.supplier_order_ref IS 'The supplier''s order number that the outcome found (order_unknown only).';
COMMENT ON COLUMN platform.supply_cases.version IS 'Optimistic-locking counter.';
COMMENT ON COLUMN platform.supply_cases.created_at IS 'Row creation time.';
COMMENT ON COLUMN platform.supply_cases.updated_at IS 'Last modification time.';

-- The steps of a case, append-only by privilege (below). The actor is a platform account (the role holder), the
-- platform itself (a job) or the OTA backend (its message); only an account actor names an account. One opened event
-- per case. A note that holds a card number is refused before it is stored (PBE-094).
CREATE TABLE platform.supply_case_events (
  id               text PRIMARY KEY CHECK (id LIKE 'sce\_%'),
  supply_case_id   text NOT NULL REFERENCES platform.supply_cases (id) ON DELETE RESTRICT,
  step             text NOT NULL
                   CONSTRAINT supply_case_events_step_ck
                   CHECK (step IN ('opened','taken','quoted','submitted','outcome_recorded','closed','note','overdue','escalated')),
  actor_type       text NOT NULL CONSTRAINT supply_case_events_actor_type_ck CHECK (actor_type IN ('account','system','ota')),
  actor_account_id text REFERENCES platform.accounts (id) ON DELETE RESTRICT,
  occurred_at      timestamptz NOT NULL,
  amount           numeric(12,2),
  currency         char(3),
  note             text CONSTRAINT supply_case_events_note_ck CHECK (char_length(note) BETWEEN 1 AND 2000),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supply_case_events_actor_ck CHECK ((actor_type = 'account') = (actor_account_id IS NOT NULL)),
  CONSTRAINT supply_case_events_amount_ck CHECK (
    (amount IS NULL) = (currency IS NULL) AND amount >= 0 AND currency ~ '^[A-Z]{3}$'
  )
);
CREATE INDEX supply_case_events_case_idx ON platform.supply_case_events (supply_case_id, occurred_at);
CREATE UNIQUE INDEX supply_case_events_opened_uq ON platform.supply_case_events (supply_case_id)
  WHERE step = 'opened';
COMMENT ON TABLE platform.supply_case_events IS 'One step of a supply case each; append-only (the platform role may not update, delete or truncate it).';
COMMENT ON COLUMN platform.supply_case_events.id IS 'Event id (sce_ + ULID).';
COMMENT ON COLUMN platform.supply_case_events.supply_case_id IS 'Case of the step.';
COMMENT ON COLUMN platform.supply_case_events.step IS 'opened, taken, quoted, submitted, outcome_recorded, closed, note, overdue or escalated.';
COMMENT ON COLUMN platform.supply_case_events.actor_type IS 'Who acted: account (a platform account, the role holder), system (a platform job) or ota (the OTA backend''s message).';
COMMENT ON COLUMN platform.supply_case_events.actor_account_id IS 'The acting account; set exactly when actor_type is account.';
COMMENT ON COLUMN platform.supply_case_events.occurred_at IS 'When the step happened.';
COMMENT ON COLUMN platform.supply_case_events.amount IS 'Amount of the step (a quote: what the supplier would return; an outcome: what it returned), in currency.';
COMMENT ON COLUMN platform.supply_case_events.currency IS 'Currency of amount.';
COMMENT ON COLUMN platform.supply_case_events.note IS 'Free text of the step (1 to 2,000 characters); never a card number.';
COMMENT ON COLUMN platform.supply_case_events.created_at IS 'Row creation time.';

-- Privileges. velexis_platform_app gets SELECT, INSERT, UPDATE and DELETE on the four tables from the default
-- privileges of deploy/postgres/bootstrap.sql; this file grants nothing. The steps of a case are append-only by
-- privilege, as 0002 makes platform_audit_log. velexis_ota_app gets nothing (R__ota_read_access.sql does not change):
-- the platform tables of the ledger and the cases are written and read by the platform only (plan §4.13).
REVOKE UPDATE, DELETE, TRUNCATE ON platform.supply_case_events FROM velexis_platform_app;
