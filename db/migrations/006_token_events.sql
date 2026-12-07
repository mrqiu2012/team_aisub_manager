ALTER TABLE token_record DROP CONSTRAINT token_record_metric_kind_check;
ALTER TABLE token_record ADD CHECK (metric_kind IN ('session_total','session_delta','message'));
CREATE INDEX token_month ON token_record(observed_at);
ALTER TABLE token_record ADD COLUMN source_total bigint CHECK (source_total >= 0);
