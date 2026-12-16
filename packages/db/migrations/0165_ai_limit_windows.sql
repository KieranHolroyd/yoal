-- Shared gateway limits and budget notices (docs/AI.md §7.5, D460–D461). Additive only.
--
-- `ai_limit_windows`: each ingress gateway's request and token counts per bucket (an AI key id, or
-- `wl:<org>:<project>` for workload identity) for one fixed minute (`window_start` = epoch ms
-- floored to 60 000). Gateways post their own counts every ~2 s and read back the sum of the
-- other gateways' rows, so RPM/TPM are enforced against the whole fleet's traffic. Rows older
-- than a few minutes are pruned on write.
CREATE TABLE IF NOT EXISTS ai_limit_windows (
  window_start INTEGER NOT NULL,
  bucket_id TEXT NOT NULL,
  gateway_id TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (window_start, bucket_id, gateway_id)
);

-- `ai_budget_alerts`: one row per notice sent, so a key hears once per period when its reconciled
-- spend crosses 80% and once more at 100% of a budget. `budget` is `daily_tokens`,
-- `monthly_tokens` or `daily_requests`; `period_start` the UTC day or month start in epoch ms.
CREATE TABLE IF NOT EXISTS ai_budget_alerts (
  key_id TEXT NOT NULL,
  budget TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  threshold INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (key_id, budget, period_start, threshold)
);
