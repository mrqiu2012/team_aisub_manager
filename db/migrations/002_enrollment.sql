CREATE TABLE enrollment_invite (
    code_hash bytea PRIMARY KEY,
    person_id bigint NOT NULL REFERENCES person,
    expires_at timestamptz NOT NULL,
    install_id uuid UNIQUE REFERENCES agent_install,
    created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE login_observation ADD COLUMN reported_login text;
ALTER TABLE login_observation DROP CONSTRAINT login_observation_result_check;
ALTER TABLE login_observation ADD CHECK (result IN ('signed_in','signed_out','installed','unavailable','not_found'));
INSERT INTO provider(code,name) VALUES ('openai','OpenAI'),('anthropic','Anthropic');
INSERT INTO tool(provider_id,code,name)
SELECT id, CASE code WHEN 'openai' THEN 'codex' ELSE 'claude' END,
           CASE code WHEN 'openai' THEN 'Codex CLI' ELSE 'Claude Code' END
FROM provider WHERE code IN ('openai','anthropic');
