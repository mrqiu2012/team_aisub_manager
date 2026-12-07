CREATE VIEW v_assigned_account_people AS
SELECT id AS account_id, owner_person_id AS person_id FROM ai_account WHERE owner_person_id IS NOT NULL
UNION
SELECT id, manager_id FROM ai_account WHERE members_managed_at IS NULL AND manager_id IS NOT NULL
UNION
SELECT account_id, person_id FROM account_grant
WHERE tstzrange(started_at, ended_at, '[)') @> statement_timestamp();

CREATE TABLE account_claim_confirmation (
    install_id uuid NOT NULL,
    event_id uuid NOT NULL,
    account_id bigint NOT NULL REFERENCES ai_account,
    approved_by bigint REFERENCES person,
    approved_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (install_id, event_id),
    FOREIGN KEY (install_id, event_id) REFERENCES login_observation ON DELETE CASCADE
);
CREATE INDEX account_claim_confirmation_account ON account_claim_confirmation(account_id, approved_at DESC);
