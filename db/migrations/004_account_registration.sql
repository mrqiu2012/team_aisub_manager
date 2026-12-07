ALTER TABLE ai_account
 ADD COLUMN primary_tool_id bigint REFERENCES tool,
 ADD COLUMN use_mode text CHECK (use_mode IN ('individual','shared_login','team_seats'));
-- Distinct tenant identities can coexist when the provider supplies external keys.
CREATE UNIQUE INDEX manual_account_identity ON ai_account(provider_id, lower(btrim(login_label)))
 WHERE external_key IS NULL AND retired_at IS NULL AND primary_tool_id IS NOT NULL;
INSERT INTO provider(code,name) VALUES ('google','Google'),('cursor','Cursor') ON CONFLICT(code) DO NOTHING;
INSERT INTO tool(provider_id,code,name)
 SELECT p.id,t.code,t.name FROM (VALUES ('openai','chatgpt','ChatGPT'),('anthropic','claude_chat','Claude'),
 ('google','gemini','Gemini'),('cursor','cursor','Cursor')) AS t(provider,code,name)
 JOIN provider p ON p.code=t.provider ON CONFLICT(provider_id,code) DO NOTHING;
