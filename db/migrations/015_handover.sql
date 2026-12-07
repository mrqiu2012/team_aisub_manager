ALTER TABLE ai_account ADD COLUMN members_managed_at timestamptz;

CREATE VIEW v_account_access_people AS
SELECT id AS account_id, owner_person_id AS person_id FROM ai_account WHERE owner_person_id IS NOT NULL
UNION
SELECT a.id,a.manager_id FROM ai_account a WHERE a.members_managed_at IS NULL AND a.manager_id IS NOT NULL
UNION
SELECT g.account_id,g.person_id FROM account_grant g
WHERE tstzrange(g.started_at,g.ended_at,'[)') @> statement_timestamp()
UNION
SELECT u.account_id,u.person_id FROM v_current_use u
JOIN ai_account a ON a.id=u.account_id WHERE a.members_managed_at IS NULL;

CREATE TABLE login_cleanup (
    work_id bigint PRIMARY KEY REFERENCES work_item,
    provider_id bigint NOT NULL REFERENCES provider,
    login_label text NOT NULL,
    reason text NOT NULL
);
