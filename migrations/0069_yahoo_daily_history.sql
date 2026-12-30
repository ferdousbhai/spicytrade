-- Yahoo Finance end-of-day daily close history (1Y sparklines, 52-week range, EOD closes, and
-- watchdog price checks) in its own provider-isolated table, plus admitting `'yahoo'` as a
-- catalyst producer so Yahoo `calendarEvents` earnings dates populate the shared calendar.
CREATE TABLE yahoo_daily_candles (
  symbol TEXT PRIMARY KEY,
  as_of TEXT NOT NULL,
  close REAL NOT NULL CHECK (close > 0),
  prev_close REAL CHECK (prev_close IS NULL OR prev_close > 0),
  year_ago_close REAL CHECK (year_ago_close IS NULL OR year_ago_close > 0),
  year_high REAL CHECK (year_high IS NULL OR year_high > 0),
  year_low REAL CHECK (year_low IS NULL OR year_low > 0),
  volume INTEGER CHECK (volume IS NULL OR volume >= 0),
  closes_json TEXT NOT NULL CHECK (json_valid(closes_json)),
  updated_at TEXT NOT NULL
);

CREATE INDEX yahoo_daily_candles_as_of ON yahoo_daily_candles (as_of);

CREATE TABLE catalysts_with_yahoo (
  id TEXT PRIMARY KEY,
  source_provider TEXT NOT NULL CHECK (
    source_provider IN ('tastytrade', 'daily-research', 'dan', 'exa', 'member-research', 'gemini', 'yahoo')
  ),
  symbol TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'earnings', 'investor-event', 'product-event', 'regulatory', 'clinical',
    'conference', 'shareholder'
  )),
  title TEXT NOT NULL,
  description TEXT CHECK (description IS NULL OR length(description) BETWEEN 1 AND 500),
  event_date TEXT NOT NULL CHECK (event_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  timing TEXT NOT NULL CHECK (timing IN ('pre-market', 'intraday', 'after-hours', 'unknown')),
  confidence TEXT NOT NULL CHECK (confidence IN ('confirmed', 'estimated')),
  source_label TEXT NOT NULL,
  source_url TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  retired_at TEXT,
  retired_reason TEXT CHECK (
    retired_reason IS NULL OR length(retired_reason) BETWEEN 1 AND 240
  ),
  CHECK (id GLOB source_provider || ':*')
);

DROP VIEW upcoming_catalysts;

INSERT INTO catalysts_with_yahoo (
  id, source_provider, symbol, kind, title, description, event_date, timing,
  confidence, source_label, source_url, updated_at, last_seen_at, retired_at, retired_reason
)
SELECT id, source_provider, symbol, kind, title, description, event_date, timing,
       confidence, source_label, source_url, updated_at, last_seen_at, retired_at, retired_reason
FROM catalysts;

DROP TABLE catalysts;
ALTER TABLE catalysts_with_yahoo RENAME TO catalysts;

CREATE INDEX catalysts_symbol_event_date ON catalysts (symbol, event_date);

CREATE VIEW upcoming_catalysts AS
SELECT id, symbol, kind, title, description, event_date, timing, confidence,
       source_label, source_url, updated_at, last_seen_at, source_provider
FROM catalysts
WHERE retired_at IS NULL;
