ALTER TABLE work_item DROP CONSTRAINT work_assignee_or_admin_checklist;
ALTER TABLE work_item ADD CONSTRAINT work_assignee_or_admin_checklist CHECK (
  assigned_to IS NOT NULL OR (subscription_id IS NOT NULL AND kind IN ('renew','review') AND
  dedup_key IS NOT NULL AND dedup_key LIKE 'subscription-check:%') OR
  (subject_person_id IS NOT NULL AND dedup_key IS NOT NULL AND dedup_key LIKE 'people-check:%') OR
  (kind='review' AND account_id IS NOT NULL AND device_id IS NOT NULL AND subject_person_id IS NOT NULL
   AND dedup_key IS NOT NULL AND dedup_key LIKE 'login-cleanup:%')
);

ALTER TABLE login_cleanup ADD COLUMN logout_request_id uuid REFERENCES device_logout_request;
CREATE INDEX login_cleanup_logout_request ON login_cleanup(logout_request_id) WHERE logout_request_id IS NOT NULL;

CREATE OR REPLACE VIEW v_device_logout_status AS
SELECT t.*,r.device_id,r.account_id,r.provider_id,r.login,r.requested_by,r.requested_at,r.expires_at,
  CASE
    WHEN t.outcome IS NOT NULL THEN t.outcome
    WHEN a.revoked_at IS NOT NULL OR d.retired_on<=(now() AT TIME ZONE 'Asia/Shanghai')::date
      OR p.left_on<=(now() AT TIME ZONE 'Asia/Shanghai')::date THEN 'device_inactive'
    WHEN h.id IS DISTINCT FROM r.custody_id THEN 'custody_changed'
    WHEN EXISTS(SELECT FROM login_cleanup c JOIN work_item w ON w.id=c.work_id
      WHERE c.logout_request_id=r.id AND w.state IN ('cancelled','done')) THEN 'cancelled'
    WHEN r.expires_at<=clock_timestamp() THEN 'expired'
    WHEN t.started_at IS NOT NULL THEN 'running'
    ELSE 'queued'
  END AS status
FROM device_logout_target t JOIN device_logout_request r ON r.id=t.request_id
JOIN agent_install a ON a.id=t.install_id JOIN device d ON d.id=r.device_id
LEFT JOIN device_custody h ON h.device_id=d.id AND h.ended_at IS NULL
LEFT JOIN person p ON p.id=h.person_id;
