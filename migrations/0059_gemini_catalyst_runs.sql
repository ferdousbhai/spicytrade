-- Gemini with Google Search grounding replaces Exa for reader-triggered catalyst searches.
-- SQLite cannot alter a CHECK, so both tables are rebuilt forward-only, preserving every legacy
-- `exa` row and receipt so nothing on the live calendar disappears across the deploy.
CREATE TABLE catalyst_runs_with_gemini (
  symbol TEXT NOT NULL,
  source_provider TEXT NOT NULL CHECK (source_provider IN ('exa', 'gemini')),
  ran_at TEXT NOT NULL,
  catalyst_count INTEGER NOT NULL DEFAULT 0 CHECK (catalyst_count >= 0),
  status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'failed')),
  detail TEXT CHECK (detail IS NULL OR length(detail) BETWEEN 1 AND 500),
  failed_at TEXT,
  PRIMARY KEY (symbol, source_provider)
);

INSERT INTO catalyst_runs_with_gemini (
  symbol, source_provider, ran_at, catalyst_count, status, detail, failed_at
)
SELECT symbol, source_provider, ran_at, catalyst_count, status, detail, failed_at
FROM catalyst_runs;

DROP TABLE catalyst_runs;
ALTER TABLE catalyst_runs_with_gemini RENAME TO catalyst_runs;

CREATE TABLE catalysts_with_gemini (
  id TEXT PRIMARY KEY,
  source_provider TEXT NOT NULL CHECK (
    source_provider IN ('tastytrade', 'daily-research', 'dan', 'exa', 'member-research', 'gemini')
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
  CHECK (id GLOB source_provider || ':*')
);

DROP VIEW upcoming_catalysts;

INSERT INTO catalysts_with_gemini (
  id, source_provider, symbol, kind, title, description, event_date, timing,
  confidence, source_label, source_url, updated_at, last_seen_at
)
SELECT id, source_provider, symbol, kind, title, description, event_date, timing,
       confidence, source_label, source_url, updated_at, last_seen_at
FROM catalysts;

DROP TABLE catalysts;
ALTER TABLE catalysts_with_gemini RENAME TO catalysts;

CREATE INDEX catalysts_symbol_event_date ON catalysts (symbol, event_date);

CREATE VIEW upcoming_catalysts AS
SELECT id, symbol, kind, title, description, event_date, timing, confidence,
       source_label, source_url, updated_at, last_seen_at, source_provider
FROM catalysts;
