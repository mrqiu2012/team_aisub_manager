ALTER TABLE login_observation ADD COLUMN confirmed_custody_id bigint REFERENCES device_custody;
ALTER TABLE login_observation ADD CHECK (confirmed_custody_id IS NULL OR confirmed_at IS NOT NULL);

UPDATE login_observation o
SET confirmed_custody_id=c.id
FROM agent_install a JOIN device_profile dp ON dp.id=a.profile_id
JOIN device_custody c ON c.device_id=dp.device_id
WHERE o.install_id=a.id AND o.confirmed_at IS NOT NULL
  AND tstzrange(c.started_at,c.ended_at,'[)') @> o.confirmed_at;

CREATE INDEX observation_confirmed_custody
  ON login_observation(install_id,endpoint_id,confirmed_custody_id,confirmed_at DESC)
  WHERE confirmed_custody_id IS NOT NULL;
