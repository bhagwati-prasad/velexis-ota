-- velexis:phase expand
-- Booking supplier orders: one row per supplier order of a booking whose source is paid from a supplier balance.

-- OBE-168 (multi-supplier plan §4.10, plan key BM7-01: the three terms and the eight money rules; §4.11, BM7-16, a
-- later order of the kind `extras`; ADR-0030 items 4 and 5; OADR-0020 items 5 to 9). A source paid from a supplier
-- balance (PKFare, paid from Velexis's wallet) orders after the card hold and tickets after the capture, so the money
-- rules need a state per supplier order that the booking row does not hold: the write-aheads (a marker committed before
-- a request leaves: one before the order request, one before the ticketing request), the hold end, the last order
-- pricing, the capture deadline, the expected and the reported debit, the supplier's last status and the open-case mark
-- (captured money without a ticket, or an order whose answer was lost). No name, contact, document number or payload:
-- the booking's own tables keep those. An Amadeus booking has no row (its order state stays on `bookings`, which the
-- fence of 0010 keeps to Amadeus).
--
-- One row per booking and kind: the unique key on (booking_id, kind) allows one `flight` order per booking, so rule 2
-- ("never a second order request") also holds in the database, and the later order of the kind `extras` (OBE-213, M8)
-- needs no new key and no new column, only a wider CHECK of the kind (the block's note of 2026-11-25; accepted with the
-- owner's go for wave 76). A ticketing write-ahead needs the supplier's order number (rule 5: the ticketing request names
-- the order). `supplier` has no CHECK of the suppliers, like the other `supplier` columns: the registry refuses an
-- unknown supplier, and the fake source of the tests is stored as a PKFare row is. A new table rewrites nothing, and the
-- previous release, which serves during the deploy fan-out, neither reads nor writes it (expand).
--
-- Proposed (lead), made after the owner's go for wave 76 and named in the wave's report, where the owner may change it:
-- the file name, the column names and types, the `bso_` ids, the values of `supplier_status` (the neutral order states
-- of OBE-173: in_progress, issued, rejected, cancelled) and of `open_case_kind` (paid_unticketed, order_unknown), the one
-- currency of the row's amounts, `ON DELETE CASCADE` from the booking, the nullable `supply_id` with the `sup_` prefix
-- CHECK, and the CHECKs beyond the kind, the unique key and the ticketing write-ahead.
CREATE TABLE booking_supplier_orders (
  id                       text PRIMARY KEY CHECK (id LIKE 'bso\_%'),
  booking_id               text NOT NULL REFERENCES bookings (id) ON DELETE CASCADE,
  supplier                 text NOT NULL,
  supply_id                text CHECK (supply_id LIKE 'sup\_%'),
  kind                     text NOT NULL,
  supplier_order_ref       text,
  order_write_ahead_at     timestamptz,
  ticketing_write_ahead_at timestamptz,
  hold_ends_at             timestamptz,
  order_priced_at          timestamptz,
  order_priced_amount      numeric(12,2) CHECK (order_priced_amount >= 0),
  capture_deadline_at      timestamptz,
  currency                 char(3) CHECK (currency ~ '^[A-Z]{3}$'),
  expected_debit_amount    numeric(12,2) CHECK (expected_debit_amount >= 0),
  reported_debit_amount    numeric(12,2) CHECK (reported_debit_amount >= 0),
  supplier_status          text,
  supplier_status_read_at  timestamptz,
  open_case_kind           text,
  open_case_opened_at      timestamptz,
  open_case_last_alert_at  timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT booking_supplier_orders_booking_kind_uq UNIQUE (booking_id, kind),
  CONSTRAINT booking_supplier_orders_kind_ck CHECK (kind IN ('flight')),
  CONSTRAINT booking_supplier_orders_ticketing_write_ahead_ck
    CHECK (ticketing_write_ahead_at IS NULL OR supplier_order_ref IS NOT NULL),
  CONSTRAINT booking_supplier_orders_supplier_status_ck
    CHECK (supplier_status IN ('in_progress','issued','rejected','cancelled')),
  CONSTRAINT booking_supplier_orders_open_case_kind_ck CHECK (open_case_kind IN ('paid_unticketed','order_unknown')),
  CONSTRAINT booking_supplier_orders_open_case_ck CHECK (
    (open_case_kind IS NULL) = (open_case_opened_at IS NULL)
    AND (open_case_last_alert_at IS NULL OR open_case_opened_at IS NOT NULL)),
  CONSTRAINT booking_supplier_orders_order_pricing_ck CHECK ((order_priced_at IS NULL) = (order_priced_amount IS NULL)),
  CONSTRAINT booking_supplier_orders_currency_ck CHECK (
    currency IS NOT NULL
    OR (order_priced_amount IS NULL AND expected_debit_amount IS NULL AND reported_debit_amount IS NULL))
);

COMMENT ON TABLE booking_supplier_orders IS 'One row per supplier order of a booking whose source is paid from a supplier balance (multi-supplier plan §4.10): its write-aheads, hold end, last order pricing, capture deadline, expected and reported debit, the supplier''s last status and the open-case mark. One order per booking and kind; an Amadeus booking has none. No name, contact, document number or payload.';
COMMENT ON COLUMN booking_supplier_orders.id IS 'Supplier order id (bso_ + ULID).';
COMMENT ON COLUMN booking_supplier_orders.booking_id IS 'The booking (bkg_) the order belongs to; the row goes with it.';
COMMENT ON COLUMN booking_supplier_orders.supplier IS 'Supplier of the supply source the order is placed with (the adapter''s name); no CHECK lists the suppliers.';
COMMENT ON COLUMN booking_supplier_orders.supply_id IS 'Supply id (sup_) of the source the order is placed with, by value; NULL while the writer has none.';
COMMENT ON COLUMN booking_supplier_orders.kind IS 'What the order buys: flight (one per booking). A later release adds extras (paid bags after ticketing) by widening the CHECK.';
COMMENT ON COLUMN booking_supplier_orders.supplier_order_ref IS 'The supplier''s own order number, opaque and kept whole; NULL until known (a lost order answer leaves it NULL).';
COMMENT ON COLUMN booking_supplier_orders.order_write_ahead_at IS 'Order write-ahead: when the order request was committed as about to leave, set once before it leaves; never a second order request (money rule 2).';
COMMENT ON COLUMN booking_supplier_orders.ticketing_write_ahead_at IS 'Ticketing write-ahead: when the ticketing request was committed as about to leave, set once before it leaves and only with an order number; never a second ticketing request (money rule 5).';
COMMENT ON COLUMN booking_supplier_orders.hold_ends_at IS 'End of the hold, the life of the unpaid order, when the supplier gives one; NULL when unknown.';
COMMENT ON COLUMN booking_supplier_orders.order_priced_at IS 'Time of the last order pricing (money rules 3 to 5); set with its amount.';
COMMENT ON COLUMN booking_supplier_orders.order_priced_amount IS 'Amount of the last order pricing, in currency; set with its time.';
COMMENT ON COLUMN booking_supplier_orders.capture_deadline_at IS 'Capture deadline: the earlier of the hold end and the last order pricing plus its window, less a margin (money rule 4).';
COMMENT ON COLUMN booking_supplier_orders.currency IS 'Currency of the row''s amounts (the last order pricing, the expected and the reported debit); set with the first of them.';
COMMENT ON COLUMN booking_supplier_orders.expected_debit_amount IS 'Expected debit: the order amount plus the supplier''s fee, in currency (money rules 3 and 5).';
COMMENT ON COLUMN booking_supplier_orders.reported_debit_amount IS 'Debit the supplier reported for the order, in currency; checked against the expected debit (money rule 5).';
COMMENT ON COLUMN booking_supplier_orders.supplier_status IS 'The supplier''s last order status as a neutral state: in_progress, issued, rejected or cancelled; NULL until first read (money rule 6).';
COMMENT ON COLUMN booking_supplier_orders.supplier_status_read_at IS 'When the supplier''s order status was last read.';
COMMENT ON COLUMN booking_supplier_orders.open_case_kind IS 'Open-case mark: paid_unticketed (captured money without a ticket) or order_unknown (a lost order answer); NULL when no case is open. One repository function writes it.';
COMMENT ON COLUMN booking_supplier_orders.open_case_opened_at IS 'When the open case was opened; set once, with its kind.';
COMMENT ON COLUMN booking_supplier_orders.open_case_last_alert_at IS 'When staff were last alerted about the open case.';
COMMENT ON COLUMN booking_supplier_orders.created_at IS 'Row creation time.';
COMMENT ON COLUMN booking_supplier_orders.updated_at IS 'Last modification time.';
COMMENT ON CONSTRAINT booking_supplier_orders_booking_kind_uq ON booking_supplier_orders IS 'One order per booking and kind: a second flight order of a booking fails here (money rule 2).';
COMMENT ON CONSTRAINT booking_supplier_orders_ticketing_write_ahead_ck ON booking_supplier_orders IS 'A ticketing write-ahead exists only with the supplier''s order number.';
