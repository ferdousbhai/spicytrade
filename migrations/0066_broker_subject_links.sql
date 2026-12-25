-- Maps an opaque keyed HMAC-SHA256 digest of a brokerage OAuth subject (`sub`) to a spicytrade
-- member row so stateless direct-broker connectors (`/mcp/tastytrade`) resolve Pro/Owner
-- entitlements without storing broker tokens, emails, or account numbers.
CREATE TABLE broker_subject_links (
  broker       TEXT NOT NULL CHECK (broker IN ('tastytrade', 'alpaca')),
  subject_hash TEXT NOT NULL CHECK (length(trim(subject_hash)) > 0),
  user_id      TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (broker, subject_hash)
);

CREATE INDEX broker_subject_links_user_id
  ON broker_subject_links (user_id);
