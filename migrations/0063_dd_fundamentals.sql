-- Source-isolated, attention-funded fundamental and positioning tables for the Ticker DD Workbench
-- and MCP research tools. Each table owns one external provider and one contract, and embeds its
-- own atomic refresh receipt (`status`, `fetched_at`, `failed_at`) so concurrent readers trigger
-- at most one upstream read per refresh window.

CREATE TABLE sec_entity_map (
  symbol TEXT PRIMARY KEY CHECK (
    symbol GLOB '[A-Z0-9]*'
    AND symbol NOT GLOB '*[^A-Z0-9/]*'
    AND symbol NOT GLOB '*/*/*'
    AND symbol NOT GLOB '*/'
    AND length(symbol) BETWEEN 1 AND 10
  ),
  cik TEXT CHECK (
    cik IS NULL
    OR (length(cik) = 10 AND cik GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]')
  ),
  entity_name TEXT CHECK (entity_name IS NULL OR length(entity_name) BETWEEN 1 AND 200),
  status TEXT NOT NULL CHECK (status IN ('found', 'not_found')),
  fetched_at TEXT NOT NULL
);

CREATE TABLE sec_company_facts (
  symbol TEXT PRIMARY KEY CHECK (
    symbol GLOB '[A-Z0-9]*'
    AND symbol NOT GLOB '*[^A-Z0-9/]*'
    AND symbol NOT GLOB '*/*/*'
    AND symbol NOT GLOB '*/'
    AND length(symbol) BETWEEN 1 AND 10
  ),
  cik TEXT CHECK (
    cik IS NULL
    OR (length(cik) = 10 AND cik GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]')
  ),
  entity_name TEXT CHECK (entity_name IS NULL OR length(entity_name) BETWEEN 1 AND 200),
  latest_filing_date TEXT CHECK (
    latest_filing_date IS NULL
    OR (length(latest_filing_date) = 10 AND latest_filing_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
  ),
  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'unavailable', 'failed')),
  fetched_at TEXT NOT NULL,
  failed_at TEXT
);

CREATE TABLE sec_filings (
  symbol TEXT PRIMARY KEY CHECK (
    symbol GLOB '[A-Z0-9]*'
    AND symbol NOT GLOB '*[^A-Z0-9/]*'
    AND symbol NOT GLOB '*/*/*'
    AND symbol NOT GLOB '*/'
    AND length(symbol) BETWEEN 1 AND 10
  ),
  cik TEXT CHECK (
    cik IS NULL
    OR (length(cik) = 10 AND cik GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]')
  ),
  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'unavailable', 'failed')),
  fetched_at TEXT NOT NULL,
  failed_at TEXT
);

CREATE TABLE yahoo_positioning (
  symbol TEXT PRIMARY KEY CHECK (
    symbol GLOB '[A-Z0-9]*'
    AND symbol NOT GLOB '*[^A-Z0-9/]*'
    AND symbol NOT GLOB '*/*/*'
    AND symbol NOT GLOB '*/'
    AND length(symbol) BETWEEN 1 AND 10
  ),
  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'unavailable', 'failed')),
  fetched_at TEXT NOT NULL,
  failed_at TEXT
);
