-- Employee confirmation applies to a detected login, independent of account grants.
ALTER TABLE login_observation ADD COLUMN confirmed_at timestamptz
    CHECK (confirmed_at IS NULL OR (result = 'signed_in' AND reported_login IS NOT NULL));
