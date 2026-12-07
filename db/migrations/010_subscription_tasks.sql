-- The local administrator uses a bootstrap key and may not have a person row.
ALTER TABLE work_item ALTER COLUMN assigned_to DROP NOT NULL;
ALTER TABLE work_item ADD CONSTRAINT work_assignee_or_subscription_check CHECK (
  assigned_to IS NOT NULL OR (
    subscription_id IS NOT NULL AND kind IN ('renew','review')
    AND dedup_key IS NOT NULL AND dedup_key LIKE 'subscription-check:%'
  )
);
