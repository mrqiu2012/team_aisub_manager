-- Convert implicit assignments to dated grants before removing the two legacy roles.
WITH legacy AS (
 SELECT id, owner_person_id AS person FROM ai_account WHERE owner_person_id IS NOT NULL
 UNION SELECT id, manager_id FROM ai_account WHERE manager_id IS NOT NULL AND members_managed_at IS NULL
)
INSERT INTO account_grant(account_id,person_id,started_at)
SELECT l.id,l.person,greatest(
 coalesce((SELECT min(at_time) FROM audit_event WHERE entity_name='ai_account' AND entity_key=l.id::text AND action='bootstrap_admin.create_account'),
          (SELECT min(starts_at) FROM seat_assignment WHERE account_id=l.id),statement_timestamp()),
 (SELECT max(ended_at) FROM account_grant WHERE account_id=l.id AND person_id=l.person))
FROM legacy l WHERE NOT EXISTS (SELECT FROM account_grant WHERE account_id=l.id AND person_id=l.person AND ended_at IS NULL);

CREATE OR REPLACE VIEW v_assigned_account_people AS
SELECT account_id,person_id FROM account_grant WHERE tstzrange(started_at,ended_at,'[)') @> statement_timestamp();

CREATE OR REPLACE VIEW v_account_access_people AS
SELECT account_id,person_id FROM v_assigned_account_people
UNION SELECT u.account_id,u.person_id FROM v_current_use u JOIN ai_account a ON a.id=u.account_id WHERE a.members_managed_at IS NULL;

ALTER TABLE ai_account DROP COLUMN manager_id, DROP COLUMN owner_person_id;
