ALTER TABLE work_item DROP CONSTRAINT work_assignee_or_admin_checklist;
ALTER TABLE work_item ADD CONSTRAINT work_assignee_or_admin_checklist CHECK (
  assigned_to IS NOT NULL OR (subscription_id IS NOT NULL AND kind IN ('renew','review') AND
  dedup_key IS NOT NULL AND dedup_key LIKE 'subscription-check:%') OR
  (subject_person_id IS NOT NULL AND dedup_key IS NOT NULL AND dedup_key LIKE 'people-check:%') OR
  (kind='review' AND device_id IS NOT NULL AND subject_person_id IS NOT NULL
   AND dedup_key IS NOT NULL AND dedup_key LIKE 'login-cleanup:%') OR
  (kind='review' AND account_id IS NOT NULL
   AND dedup_key IS NOT NULL AND dedup_key LIKE 'account-check:idle:%')
);
