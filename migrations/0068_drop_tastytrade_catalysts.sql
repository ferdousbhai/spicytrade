-- tastytrade licenses its earnings dates to the customer who asks for them, so they may not be
-- served to the public. The Worker no longer reads or writes them; other producers' rows stay.
DELETE FROM catalysts WHERE source_provider = 'tastytrade';
