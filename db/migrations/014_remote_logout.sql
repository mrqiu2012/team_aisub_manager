CREATE TABLE device_logout_request (
  id uuid PRIMARY KEY,
  device_id bigint NOT NULL REFERENCES device,
  custody_id bigint REFERENCES device_custody,
  account_id bigint REFERENCES ai_account,
  provider_id bigint NOT NULL REFERENCES provider,
  login text NOT NULL,
  requested_by bigint REFERENCES person,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '24 hours')
);
CREATE INDEX device_logout_identity ON device_logout_request(provider_id,login,requested_at DESC);

CREATE TABLE device_logout_target (
  request_id uuid NOT NULL REFERENCES device_logout_request,
  install_id uuid NOT NULL REFERENCES agent_install,
  tool_id bigint NOT NULL REFERENCES tool,
  started_at timestamptz,
  finished_at timestamptz,
  outcome text CHECK (outcome IN ('verified','account_changed','unverified','manual_required','failed')),
  PRIMARY KEY (request_id,install_id,tool_id),
  CHECK ((outcome IS NULL) = (finished_at IS NULL))
);
CREATE INDEX device_logout_pending ON device_logout_target(install_id) WHERE outcome IS NULL;

CREATE VIEW v_device_logout_status AS
SELECT t.*,r.device_id,r.account_id,r.provider_id,r.login,r.requested_by,r.requested_at,r.expires_at,
  CASE
    WHEN t.outcome IS NOT NULL THEN t.outcome
    WHEN a.revoked_at IS NOT NULL OR d.retired_on<=(now() AT TIME ZONE 'Asia/Shanghai')::date
      OR p.left_on<=(now() AT TIME ZONE 'Asia/Shanghai')::date THEN 'device_inactive'
    WHEN h.id IS DISTINCT FROM r.custody_id THEN 'custody_changed'
    WHEN r.expires_at<=clock_timestamp() THEN 'expired'
    WHEN t.started_at IS NOT NULL THEN 'running'
    ELSE 'queued'
  END AS status
FROM device_logout_target t JOIN device_logout_request r ON r.id=t.request_id
JOIN agent_install a ON a.id=t.install_id JOIN device d ON d.id=r.device_id
LEFT JOIN device_custody h ON h.device_id=d.id AND h.ended_at IS NULL
LEFT JOIN person p ON p.id=h.person_id;
