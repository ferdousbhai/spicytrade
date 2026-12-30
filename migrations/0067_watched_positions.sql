-- Positions a Pro member asks spicytrade to watch, and what the watch found.
--
-- A position holds the member's own words and the contract, and deliberately has no column for a
-- quantity, an account, or a balance. `position_key` is the instrument within its symbol, so
-- recording the same contract again edits one row. Both tables go with the member's account.
CREATE TABLE watched_positions (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  symbol             TEXT NOT NULL,
  position_key       TEXT NOT NULL,
  contract_json      TEXT CHECK (contract_json IS NULL OR json_valid(contract_json)),
  entry_price        REAL NOT NULL CHECK (entry_price > 0),
  reason             TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  proves_wrong       TEXT NOT NULL CHECK (length(trim(proves_wrong)) > 0),
  dates_json         TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(dates_json)),
  watched_since      TEXT NOT NULL,
  -- When the watch last ran, and the age of the SEC filings it had; null means never, or not covered.
  checked_at         TEXT,
  filings_checked_at TEXT,
  updated_at         TEXT NOT NULL,
  UNIQUE (user_id, symbol, position_key)
);

-- `alert_key` names the fact (one filing, one event on one date), so a fact alerts once.
CREATE TABLE position_alerts (
  position_id  TEXT NOT NULL REFERENCES watched_positions (id) ON DELETE CASCADE,
  alert_key    TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('filing', 'catalyst', 'date', 'expiry')),
  title        TEXT NOT NULL CHECK (length(trim(title)) > 0),
  event_date   TEXT NOT NULL,
  source_url   TEXT,
  created_at   TEXT NOT NULL,
  emailed_at   TEXT,
  dismissed_at TEXT,
  PRIMARY KEY (position_id, alert_key)
);
