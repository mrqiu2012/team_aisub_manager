CREATE TABLE person_access (
  person_id bigint PRIMARY KEY REFERENCES person,
  key_digest bytea NOT NULL UNIQUE CHECK (octet_length(key_digest)=32),
  issued_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE work_item ADD COLUMN tool_id bigint REFERENCES tool;
ALTER TABLE work_item DROP CONSTRAINT work_assignee_or_subscription_check;
ALTER TABLE work_item ADD CONSTRAINT work_assignee_or_admin_checklist CHECK (
  assigned_to IS NOT NULL OR (subscription_id IS NOT NULL AND kind IN ('renew','review') AND
  dedup_key IS NOT NULL AND dedup_key LIKE 'subscription-check:%') OR
  (subject_person_id IS NOT NULL AND dedup_key IS NOT NULL AND dedup_key LIKE 'people-check:%')
);
