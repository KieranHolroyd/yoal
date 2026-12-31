-- The spam filter's verdict on received mail (docs/EMAIL.md §6.2, D539). Additive only.
--
-- `spam_score` is rspamd's score, NULL when the filter was off or did not answer.
-- `spam_reasons_json` says in words why a marked message is marked.
ALTER TABLE email_inbound ADD COLUMN spam_score REAL;
ALTER TABLE email_inbound ADD COLUMN spam_reasons_json TEXT NOT NULL DEFAULT '[]';
