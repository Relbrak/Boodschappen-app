-- Boodschappen app: database schema (Cloudflare D1 / SQLite). Money is stored in integer cents.

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS prices (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  store TEXT NOT NULL CHECK (store IN ('AH', 'Lidl', 'Dirk')),
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'indicative')),
  is_offer INTEGER NOT NULL DEFAULT 0 CHECK (is_offer IN (0, 1)),
  valid_to TEXT,
  observed_on TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_prices_item ON prices(item_id);

CREATE TABLE IF NOT EXISTS lists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS list_items (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  qty INTEGER NOT NULL DEFAULT 1 CHECK (qty BETWEEN 1 AND 99),
  checked INTEGER NOT NULL DEFAULT 0 CHECK (checked IN (0, 1)),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_list_items_list ON list_items(list_id);

-- One row per finished shopping trip: a snapshot of the savings at that moment.
CREATE TABLE IF NOT EXISTS trips (
  id TEXT PRIMARY KEY,
  list_id TEXT REFERENCES lists(id) ON DELETE SET NULL,
  finished_at TEXT NOT NULL,
  baseline_cents INTEGER NOT NULL,
  planned_cents INTEGER NOT NULL,
  store_switch_cents INTEGER NOT NULL,
  offer_cents INTEGER NOT NULL,
  actual_cents INTEGER,
  extras_cents INTEGER NOT NULL DEFAULT 0,
  deviation_cents INTEGER NOT NULL DEFAULT 0,
  saved_cents INTEGER NOT NULL,
  estimated INTEGER NOT NULL DEFAULT 1 CHECK (estimated IN (0, 1)),
  lines_json TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Change counter: lets the app check cheaply whether anything changed on another device.
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v INTEGER NOT NULL
);
INSERT OR IGNORE INTO meta (k, v) VALUES ('version', 1);

-- Failed passcode attempts, for rate limiting.
CREATE TABLE IF NOT EXISTS login_attempts (
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_attempts ON login_attempts(ip, at);
