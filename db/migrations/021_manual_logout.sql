ALTER TABLE login_observation ADD COLUMN manual_logout boolean NOT NULL DEFAULT false;
ALTER TABLE login_observation ADD CONSTRAINT login_observation_manual_logout_check
  CHECK (NOT manual_logout OR result = 'signed_out');
