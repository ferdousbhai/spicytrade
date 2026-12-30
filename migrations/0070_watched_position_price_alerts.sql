-- Optional end-of-day price-level and daily-move alerts for watched positions (checked against
-- Yahoo Finance daily closes, never tastytrade quotes).
ALTER TABLE watched_positions ADD COLUMN price_above REAL CHECK (price_above IS NULL OR price_above > 0);
ALTER TABLE watched_positions ADD COLUMN price_below REAL CHECK (price_below IS NULL OR price_below > 0);
ALTER TABLE watched_positions ADD COLUMN move_percent REAL CHECK (
  move_percent IS NULL OR (move_percent >= 1 AND move_percent <= 100)
);

-- SQLite cannot alter a CHECK constraint in place; rebuild `position_alerts` forward-only so
-- `kind` admits `'price'` while preserving every existing row.
CREATE TABLE position_alerts_with_price (
  position_id  TEXT NOT NULL REFERENCES watched_positions (id) ON DELETE CASCADE,
  alert_key    TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('filing', 'catalyst', 'date', 'expiry', 'price')),
  title        TEXT NOT NULL CHECK (length(trim(title)) > 0),
  event_date   TEXT NOT NULL,
  source_url   TEXT,
  created_at   TEXT NOT NULL,
  emailed_at   TEXT,
  dismissed_at TEXT,
  PRIMARY KEY (position_id, alert_key)
);

INSERT INTO position_alerts_with_price
  (position_id, alert_key, kind, title, event_date, source_url, created_at, emailed_at, dismissed_at)
SELECT position_id, alert_key, kind, title, event_date, source_url, created_at, emailed_at, dismissed_at
FROM position_alerts;

DROP TABLE position_alerts;
ALTER TABLE position_alerts_with_price RENAME TO position_alerts;
