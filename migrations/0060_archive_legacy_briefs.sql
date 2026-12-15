-- Archive legacy pre-DD daily briefs so /dd starts fresh while preserving every historical brief
-- in the /briefs archive and /briefs/<date> pages. New publications always store archived = 0.
ALTER TABLE daily_briefs ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1));
UPDATE daily_briefs SET archived = 1;
