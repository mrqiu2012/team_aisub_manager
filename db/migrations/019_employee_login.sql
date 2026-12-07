CREATE TABLE employee_password (
    person_id bigint PRIMARY KEY REFERENCES person,
    salt bytea NOT NULL CHECK (octet_length(salt)=16),
    password_digest bytea NOT NULL CHECK (octet_length(password_digest)=32),
    failures integer NOT NULL DEFAULT 0,
    retry_at timestamptz
);

CREATE TABLE employee_activation (
    person_id bigint NOT NULL REFERENCES person,
    install_id uuid NOT NULL REFERENCES agent_install,
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    approved_at timestamptz,
    PRIMARY KEY (person_id, install_id)
);

CREATE TABLE employee_session (
    token_digest bytea PRIMARY KEY CHECK (octet_length(token_digest)=32),
    person_id bigint NOT NULL REFERENCES person,
    install_id uuid NOT NULL REFERENCES agent_install,
    expires_at timestamptz NOT NULL,
    UNIQUE (person_id, install_id)
);
