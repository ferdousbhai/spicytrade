-- Support daily catalyst curation from spicy-workflow:
-- 1. Soft-retire stale, duplicate, or cancelled research catalysts while preserving producer
--    provenance in `catalysts`; `upcoming_catalysts` excludes retired rows for all readers.
-- 2. Record per-symbol daily audit timestamps so the stale-watchlist rotation advances cleanly
--    even when an audited symbol needs no additions or retirements.
ALTER TABLE catalysts ADD COLUMN retired_at TEXT;
ALTER TABLE catalysts ADD COLUMN retired_reason TEXT CHECK (
  retired_reason IS NULL OR length(retired_reason) BETWEEN 1 AND 240
);

DROP VIEW upcoming_catalysts;

CREATE VIEW upcoming_catalysts AS
SELECT id, symbol, kind, title, description, event_date, timing, confidence,
       source_label, source_url, updated_at, last_seen_at, source_provider
FROM catalysts
WHERE retired_at IS NULL;

CREATE TABLE daily_catalyst_audits (
  symbol TEXT PRIMARY KEY CHECK (length(symbol) BETWEEN 1 AND 10 AND symbol = upper(symbol)),
  audited_at TEXT NOT NULL
);
