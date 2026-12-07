ALTER TABLE openai_account_daily_token ADD COLUMN finalized boolean NOT NULL DEFAULT false;

UPDATE openai_account_daily_token
SET finalized = true
WHERE usage_day < least((now() AT TIME ZONE 'Asia/Shanghai')::date, (now() AT TIME ZONE 'UTC')::date);
