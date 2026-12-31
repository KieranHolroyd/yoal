-- Receiving email (docs/EMAIL.md §6, D538). Additive only.
--
-- `email_routes` is a receiving address on an org's domain ('*' is the catch-all): keep the mail in
-- the org's inbox, forward it to confirmed addresses, or both. Port 25 refuses anything without one.
CREATE TABLE IF NOT EXISTS email_routes (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  local_part TEXT NOT NULL,
  keep INTEGER NOT NULL DEFAULT 1,
  forward_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  description TEXT NOT NULL DEFAULT '',
  last_received_at INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS email_routes_domain_local_idx ON email_routes (domain_id, local_part);
CREATE INDEX IF NOT EXISTS email_routes_org_idx ON email_routes (org_id);

-- Received messages, kept 30 days. The message itself is one object in the platform object store,
-- sealed with the org's key; `object_key` is NULL for forward-only mail, which is only logged.
CREATE TABLE IF NOT EXISTS email_inbound (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  envelope_from TEXT NOT NULL DEFAULT '',
  from_address TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL,
  attachments INTEGER NOT NULL DEFAULT 0,
  spf TEXT NOT NULL DEFAULT 'none',
  dkim TEXT NOT NULL DEFAULT 'none',
  dmarc TEXT NOT NULL DEFAULT 'none',
  spam INTEGER NOT NULL DEFAULT 0,
  forwarded_json TEXT NOT NULL DEFAULT '[]',
  object_key TEXT,
  read_at INTEGER,
  received_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS email_inbound_org_received_idx ON email_inbound (org_id, received_at, id);
CREATE INDEX IF NOT EXISTS email_inbound_domain_idx ON email_inbound (domain_id);
CREATE INDEX IF NOT EXISTS email_inbound_created_idx ON email_inbound (created_at);

-- Forwards appear in the message log but are other people's mail: they never count towards the
-- org's daily limit or its bounce and complaint rates (D119).
ALTER TABLE email_messages ADD COLUMN forwarded INTEGER NOT NULL DEFAULT 0;
ALTER TABLE email_recipients ADD COLUMN forwarded INTEGER NOT NULL DEFAULT 0;
