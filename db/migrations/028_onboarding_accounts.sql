CREATE TABLE onboarding_account_default (
  tool_id bigint PRIMARY KEY REFERENCES tool,
  plan_label text NOT NULL CHECK (btrim(plan_label) <> '')
);

INSERT INTO onboarding_account_default(tool_id,plan_label)
SELECT t.id,'ChatGPT Plus' FROM tool t JOIN provider p ON p.id=t.provider_id
WHERE p.code='openai' AND t.code='chatgpt';

ALTER TABLE work_item ADD COLUMN onboarding_plan text CHECK (onboarding_plan IS NULL OR kind='onboard');
