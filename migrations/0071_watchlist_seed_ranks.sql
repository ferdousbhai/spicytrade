-- Materialize immutable seed membership used by `RANKED_ITEMS_CTE` so ranking and pruning
-- join a small primary-keyed table instead of scanning 14,108 seed entries twice per query.
CREATE TABLE internal_watchlist_seed_ranks (
  symbol TEXT PRIMARY KEY,
  in_private INTEGER NOT NULL DEFAULT 0 CHECK (in_private IN (0, 1)),
  volume_rank INTEGER CHECK (volume_rank IS NULL OR volume_rank >= 0)
);

INSERT INTO internal_watchlist_seed_ranks (symbol, in_private, volume_rank)
SELECT upper(e.broker_symbol) AS symbol,
  max(CASE WHEN s.source_kind = 'private' THEN 1 ELSE 0 END) AS in_private,
  min(CASE WHEN s.source_kind = 'public' AND s.name = 'High Options Volume' THEN e.entry_index END) AS volume_rank
FROM internal_watchlist_seed_entries e
JOIN internal_watchlist_seed_sources s ON s.id = e.source_id
WHERE e.instrument_type = 'Equity'
  AND e.broker_symbol IS NOT NULL
  AND (s.source_kind = 'private' OR (s.source_kind = 'public' AND s.name = 'High Options Volume'))
GROUP BY upper(e.broker_symbol);

-- Production no longer writes the retired seed tables; this trigger keeps the materialized
-- table synchronized when test fixtures insert seed rows after migrations run.
CREATE TRIGGER internal_watchlist_seed_entries_rank_insert
AFTER INSERT ON internal_watchlist_seed_entries
WHEN NEW.instrument_type = 'Equity' AND NEW.broker_symbol IS NOT NULL
BEGIN
  INSERT INTO internal_watchlist_seed_ranks (symbol, in_private, volume_rank)
  SELECT upper(NEW.broker_symbol),
    CASE WHEN s.source_kind = 'private' THEN 1 ELSE 0 END,
    CASE WHEN s.source_kind = 'public' AND s.name = 'High Options Volume' THEN NEW.entry_index ELSE NULL END
  FROM internal_watchlist_seed_sources s
  WHERE s.id = NEW.source_id
    AND (s.source_kind = 'private' OR (s.source_kind = 'public' AND s.name = 'High Options Volume'))
  ON CONFLICT(symbol) DO UPDATE SET
    in_private = max(internal_watchlist_seed_ranks.in_private, excluded.in_private),
    volume_rank = CASE
      WHEN internal_watchlist_seed_ranks.volume_rank IS NULL THEN excluded.volume_rank
      WHEN excluded.volume_rank IS NULL THEN internal_watchlist_seed_ranks.volume_rank
      ELSE min(internal_watchlist_seed_ranks.volume_rank, excluded.volume_rank)
    END;
END;
