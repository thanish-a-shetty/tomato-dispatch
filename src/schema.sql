CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  role          TEXT NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          TEXT NOT NULL,
  email         TEXT UNIQUE,
  password_hash TEXT,
  lat           DOUBLE PRECISION,
  lng           DOUBLE PRECISION,
  prep_minutes  INT NOT NULL DEFAULT 15,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- load = accepted, undelivered orders + offers waiting for an answer.
-- The CHECK is the hard stop: Postgres itself refuses to overload a rider.
CREATE TABLE IF NOT EXISTS riders (
  id       TEXT PRIMARY KEY REFERENCES users(id),
  capacity INT NOT NULL CHECK (capacity BETWEEN 1 AND 10),
  load     INT NOT NULL DEFAULT 0,
  CONSTRAINT rider_never_over_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS menu_items (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES users(id),
  name          TEXT NOT NULL,
  price_paise   INT NOT NULL CHECK (price_paise > 0)
);
CREATE INDEX IF NOT EXISTS menu_by_restaurant ON menu_items (restaurant_id);

CREATE TABLE IF NOT EXISTS orders (
  id                      TEXT PRIMARY KEY,
  customer_id             TEXT NOT NULL REFERENCES users(id),
  restaurant_id           TEXT NOT NULL REFERENCES users(id),
  rider_id                TEXT REFERENCES riders(id),
  status                  TEXT NOT NULL DEFAULT 'PLACED'
                          CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status          TEXT NOT NULL DEFAULT 'PENDING'
                          CHECK (payment_status IN ('PENDING','PAID','REFUND_PENDING')),
  total_paise             INT NOT NULL CHECK (total_paise > 0),
  items                   JSONB NOT NULL,
  pickup_lat              DOUBLE PRECISION NOT NULL,
  pickup_lng              DOUBLE PRECISION NOT NULL,
  drop_lat                DOUBLE PRECISION NOT NULL,
  drop_lng                DOUBLE PRECISION NOT NULL,
  drop_address            TEXT,
  prep_minutes            INT NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  promised_at             TIMESTAMPTZ,
  accepted_at             TIMESTAMPTZ,
  restaurant_confirmed_at TIMESTAMPTZ,
  ready_at                TIMESTAMPTZ,
  assigned_at             TIMESTAMPTZ,
  picked_up_at            TIMESTAMPTZ,
  delivered_at            TIMESTAMPTZ,
  cancelled_at            TIMESTAMPTZ,
  next_try_at             TIMESTAMPTZ NOT NULL DEFAULT now(), -- when to look for a rider again
  cancel_reason           TEXT,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Food can only leave the restaurant with a rider, and only paid orders move past PLACED.
  CONSTRAINT moving_orders_have_a_rider CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL),
  CONSTRAINT active_orders_are_paid CHECK (status IN ('PLACED','CANCELLED') OR payment_status = 'PAID')
);
CREATE INDEX IF NOT EXISTS orders_by_customer   ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_by_restaurant ON orders (restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_by_rider      ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_waiting       ON orders (next_try_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_by_created    ON orders (created_at DESC);

CREATE TABLE IF NOT EXISTS order_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    TEXT NOT NULL REFERENCES orders(id),
  event       TEXT NOT NULL,
  actor_role  TEXT NOT NULL,
  actor_id    TEXT,
  at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS events_by_order ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS offers (
  id          TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL REFERENCES orders(id),
  rider_id    TEXT NOT NULL REFERENCES riders(id),
  state       TEXT NOT NULL DEFAULT 'PENDING'
              CHECK (state IN ('PENDING','ACCEPTED','EXPIRED','DECLINED','REVOKED')),
  distance_m  INT NOT NULL,
  batched     BOOLEAN NOT NULL DEFAULT false,
  surge       REAL NOT NULL DEFAULT 1,
  payout_paise INT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at  TIMESTAMPTZ NOT NULL,
  decided_at  TIMESTAMPTZ
);
-- The other hard stop: an order can have at most one live (pending or accepted) offer.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer_per_order ON offers (order_id) WHERE state IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_pending_expiry   ON offers (expires_at) WHERE state = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_pending_by_rider ON offers (rider_id)   WHERE state = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_by_order         ON offers (order_id);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id  TEXT NOT NULL,
  key          TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  order_id     TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE IF NOT EXISTS payment_events (
  id           TEXT PRIMARY KEY,
  order_id     TEXT NOT NULL REFERENCES orders(id),
  type         TEXT NOT NULL,
  amount_paise INT NOT NULL,
  outcome      TEXT NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
