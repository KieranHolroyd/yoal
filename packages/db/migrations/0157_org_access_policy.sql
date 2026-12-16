-- Org access policy for tokens (docs/IAM.md §8.5, D485–D487). Additive only.
--
-- `cli_key_scope`: what a key minted by `yoal login --web` may do. `deployer` (the default) caps
-- it at the deployer role's permissions; `role` keeps the old behaviour of acting with the
-- person's full current role. Either way the role still caps it on every request.
-- `cli_key_ttl_days`: how long such a key lives. 90 by default; 0 means no expiry.
-- `api_key_daily_limit`: requests a day per API key minted in this org (Better Auth's per-key
-- limiter). 100000 by default, which is what every key had before.
-- `mcp_grants`: `allow` (default), `read-only` (MCP clients may only use read-risk scopes; applies
-- to existing grants too), or `block` (no new MCP OAuth grants for this org; grants made before
-- `mcp_grants_changed_at` keep working until revoked).
ALTER TABLE org_auth_policies ADD COLUMN cli_key_scope TEXT NOT NULL DEFAULT 'deployer';
ALTER TABLE org_auth_policies ADD COLUMN cli_key_ttl_days INTEGER NOT NULL DEFAULT 90;
ALTER TABLE org_auth_policies ADD COLUMN api_key_daily_limit INTEGER NOT NULL DEFAULT 100000;
ALTER TABLE org_auth_policies ADD COLUMN mcp_grants TEXT NOT NULL DEFAULT 'allow';
ALTER TABLE org_auth_policies ADD COLUMN mcp_grants_changed_at INTEGER;
