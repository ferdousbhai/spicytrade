-- Durable DD theses, chronological monitoring updates, and persistent trigger-radar setups.
--
-- `theses` is author-aware from day one (`author_kind`, `byline`, `created_by_user_id`) so opening
-- member DD publishing later needs no table rewrite. `created_by_user_id` is private and never
-- selected by public reads; public attribution is `author_kind` and optional member-chosen `byline`.
--
-- Text bounds mirror src/domain/brief-envelope.ts and src/domain/symbol-evidence.ts so D1 enforces
-- the same rendering envelope as the application boundary.

CREATE TABLE theses (
  id TEXT PRIMARY KEY CHECK (
    length(id) BETWEEN 12 AND 40
    AND id GLOB '[a-z0-9]*'
    AND id NOT GLOB '*[^a-z0-9-]*'
  ),
  symbol TEXT NOT NULL CHECK (
    symbol GLOB '[A-Z0-9]*'
    AND symbol NOT GLOB '*[^A-Z0-9/]*'
    AND symbol NOT GLOB '*/*/*'
    AND symbol NOT GLOB '*/'
    AND length(symbol) BETWEEN 1 AND 10
  ),
  author_kind TEXT NOT NULL CHECK (author_kind IN ('house', 'member')),
  byline TEXT CHECK (byline IS NULL OR length(byline) BETWEEN 1 AND 40),
  created_by_user_id TEXT REFERENCES "user" ("id") ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'closed', 'expired')),
  direction TEXT NOT NULL CHECK (direction IN ('bullish', 'bearish', 'neutral')),
  trade TEXT NOT NULL CHECK (length(trade) BETWEEN 1 AND 80),
  horizon TEXT CHECK (horizon IS NULL OR length(horizon) BETWEEN 1 AND 40),
  variant TEXT CHECK (variant IS NULL OR length(variant) BETWEEN 1 AND 280),
  kill_switch TEXT CHECK (kill_switch IS NULL OR length(kill_switch) BETWEEN 1 AND 280),
  thesis_markdown TEXT NOT NULL CHECK (length(thesis_markdown) BETWEEN 1 AND 4096),
  model TEXT CHECK (model IS NULL OR length(model) BETWEEN 1 AND 80),
  opened_date TEXT NOT NULL CHECK (
    length(opened_date) = 10 AND opened_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  ),
  opened_at TEXT NOT NULL,
  entry_price REAL CHECK (entry_price IS NULL OR entry_price > 0),
  entry_spy_price REAL CHECK (entry_spy_price IS NULL OR entry_spy_price > 0),
  closed_date TEXT CHECK (
    closed_date IS NULL
    OR (length(closed_date) = 10 AND closed_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
  ),
  closed_at TEXT,
  exit_price REAL CHECK (exit_price IS NULL OR exit_price > 0),
  exit_spy_price REAL CHECK (exit_spy_price IS NULL OR exit_spy_price > 0),
  close_reason TEXT CHECK (close_reason IS NULL OR length(close_reason) BETWEEN 1 AND 4096),
  last_reviewed_date TEXT NOT NULL CHECK (
    length(last_reviewed_date) = 10 AND last_reviewed_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  ),
  source_brief_id TEXT
);

CREATE INDEX theses_status_opened_date ON theses (status, opened_date DESC, id ASC);
CREATE INDEX theses_symbol_opened_date ON theses (symbol, opened_date DESC, id ASC);

CREATE TABLE thesis_updates (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 20 AND 64),
  thesis_id TEXT NOT NULL REFERENCES theses (id) ON DELETE CASCADE,
  market_date TEXT NOT NULL CHECK (
    length(market_date) = 10 AND market_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  ),
  recorded_at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('opened', 'hold', 'closed', 'expired')),
  note TEXT NOT NULL CHECK (length(note) BETWEEN 1 AND 4096),
  trade TEXT CHECK (trade IS NULL OR length(trade) BETWEEN 1 AND 80),
  underlying_price REAL CHECK (underlying_price IS NULL OR underlying_price > 0),
  spy_price REAL CHECK (spy_price IS NULL OR spy_price > 0),
  source_brief_id TEXT
);

CREATE INDEX thesis_updates_thesis_market_date ON thesis_updates (thesis_id, market_date DESC, id ASC);

CREATE TABLE watching_setups (
  symbol TEXT PRIMARY KEY CHECK (
    symbol GLOB '[A-Z0-9]*'
    AND symbol NOT GLOB '*[^A-Z0-9/]*'
    AND symbol NOT GLOB '*/*/*'
    AND symbol NOT GLOB '*/'
    AND length(symbol) BETWEEN 1 AND 10
  ),
  direction TEXT NOT NULL CHECK (direction IN ('bullish', 'bearish', 'neutral')),
  thesis TEXT NOT NULL CHECK (length(thesis) BETWEEN 1 AND 360),
  trigger_text TEXT NOT NULL CHECK (length(trigger_text) BETWEEN 1 AND 200),
  first_watched_date TEXT NOT NULL CHECK (
    length(first_watched_date) = 10 AND first_watched_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  ),
  last_watched_date TEXT NOT NULL CHECK (
    length(last_watched_date) = 10 AND last_watched_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  ),
  status TEXT NOT NULL CHECK (status IN ('watching', 'promoted', 'dropped')),
  promoted_thesis_id TEXT REFERENCES theses (id) ON DELETE SET NULL,
  source_brief_id TEXT NOT NULL
);

CREATE INDEX watching_setups_status_last_watched ON watching_setups (status, last_watched_date DESC, symbol ASC);
