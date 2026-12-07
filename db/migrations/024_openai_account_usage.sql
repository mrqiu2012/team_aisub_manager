CREATE TABLE openai_account_daily_token (
    account_id bigint NOT NULL REFERENCES ai_account,
    usage_day date NOT NULL,
    token_count bigint NOT NULL CHECK (token_count >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, usage_day)
);
