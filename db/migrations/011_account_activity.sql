ALTER TABLE audit_event ADD COLUMN operation_id uuid UNIQUE;
CREATE INDEX observation_login_identity ON login_observation (lower(btrim(reported_login)), endpoint_id)
  WHERE result='signed_in' AND reported_login IS NOT NULL;
