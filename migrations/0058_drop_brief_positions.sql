-- The site no longer shows the brief's book: the Positions page is gone, and the producer stopped
-- sending `positions` with each brief. Stored payloads are re-parsed against a strict schema on
-- every read, so the key is removed from the rows that carried it rather than kept in the
-- contract for no reader. The calls themselves stay in the producer's own ledger.
UPDATE daily_briefs
SET payload_json = json_remove(payload_json, '$.positions')
WHERE json_type(payload_json, '$.positions') IS NOT NULL;
