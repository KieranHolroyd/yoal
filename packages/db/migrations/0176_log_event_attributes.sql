-- Fields of structured log lines (docs/LOGS.md §4.3, D523). Additive only.
--
-- A JSON or logfmt line used to keep only its message. The other fields are stored here, redacted,
-- as a JSON object of strings like `log_records.attributes`. NULL when the line had none.
ALTER TABLE log_events ADD COLUMN attributes TEXT;
ALTER TABLE service_log_events ADD COLUMN attributes TEXT;
ALTER TABLE broker_log_events ADD COLUMN attributes TEXT;
ALTER TABLE k8s_log_events ADD COLUMN attributes TEXT;
