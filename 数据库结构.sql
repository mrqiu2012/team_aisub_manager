-- PostgreSQL 16+。在空的业务库中执行一次。btree_gist 用于约束历史有效期。
BEGIN;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE person (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    employee_no text NOT NULL UNIQUE,
    display_name text NOT NULL,
    login_subject text UNIQUE, -- 已验证的公司登录主体，带身份源命名空间
    app_role text NOT NULL DEFAULT 'employee' CHECK (app_role IN ('employee','admin')),
    job_code text,
    joined_on date NOT NULL,
    left_on date CHECK (left_on >= joined_on)
);

CREATE TABLE device (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    asset_no text UNIQUE,
    label text NOT NULL,
    retired_on date
);

CREATE TABLE device_custody (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    device_id bigint NOT NULL REFERENCES device,
    person_id bigint NOT NULL REFERENCES person,
    started_at timestamptz NOT NULL,
    ended_at timestamptz CHECK (ended_at > started_at),
    EXCLUDE USING gist (device_id WITH =, tstzrange(started_at,ended_at,'[)') WITH &&)
);
CREATE INDEX custody_person ON device_custody(person_id, started_at);

CREATE TABLE device_profile (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    device_id bigint NOT NULL REFERENCES device,
    os_user_key text NOT NULL, -- Windows SID 或 macOS GeneratedUID，手填档案使用独立临时键
    os_user_label text,
    UNIQUE (device_id, os_user_key)
);

CREATE TABLE agent_install (
    id uuid PRIMARY KEY, -- 客户端初装生成，重装生成新值
    profile_id bigint NOT NULL REFERENCES device_profile,
    host_name text,
    os_family text NOT NULL CHECK (os_family IN ('windows','macos')),
    os_version text,
    agent_version text,
    enrolled_at timestamptz NOT NULL,
    last_sync_at timestamptz,
    revoked_at timestamptz,
    device_public_key text UNIQUE
);
CREATE INDEX install_profile ON agent_install(profile_id, last_sync_at DESC);

CREATE TABLE provider (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    code text NOT NULL UNIQUE,
    name text NOT NULL
);
CREATE TABLE tool (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_id bigint NOT NULL REFERENCES provider,
    code text NOT NULL,
    name text NOT NULL,
    UNIQUE (provider_id, code)
);
CREATE TABLE ai_account (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_id bigint NOT NULL REFERENCES provider,
    external_key text, -- 经确认的服务商身份，含必要的租户/工作区范围
    login_label text NOT NULL, -- 可为邮箱、用户名或其他非秘密标识
    login_method text,
    registered_by bigint REFERENCES person,
    ownership text NOT NULL DEFAULT 'unknown' CHECK (ownership IN ('company','personal','unknown')),
    owner_person_id bigint REFERENCES person,
    manager_id bigint REFERENCES person,
    retired_at timestamptz,
    CHECK (owner_person_id IS NULL OR ownership = 'personal'),
    UNIQUE (provider_id, external_key)
);
CREATE INDEX account_lookup ON ai_account(provider_id, lower(login_label));
CREATE INDEX account_manager ON ai_account(manager_id);

CREATE TABLE account_grant (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id bigint NOT NULL REFERENCES ai_account,
    person_id bigint NOT NULL REFERENCES person,
    started_at timestamptz NOT NULL,
    ended_at timestamptz CHECK (ended_at > started_at),
    EXCLUDE USING gist (account_id WITH =, person_id WITH =, tstzrange(started_at,ended_at,'[)') WITH &&)
);
CREATE INDEX grant_person ON account_grant(person_id, started_at);

CREATE TABLE endpoint (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    profile_id bigint NOT NULL REFERENCES device_profile,
    tool_id bigint NOT NULL REFERENCES tool,
    surface text NOT NULL CHECK (surface IN ('cli','desktop','web')),
    instance_key text NOT NULL DEFAULT 'default', -- 如独立配置或浏览器资料编号
    tool_version text,
    UNIQUE (profile_id, tool_id, surface, instance_key)
);
CREATE INDEX endpoint_tool ON endpoint(tool_id);

CREATE TABLE login_observation (
    install_id uuid NOT NULL REFERENCES agent_install,
    event_id uuid NOT NULL,
    endpoint_id bigint NOT NULL REFERENCES endpoint,
    observed_at timestamptz NOT NULL,
    result text NOT NULL CHECK (result IN ('signed_in','signed_out','installed','unavailable')),
    account_id bigint REFERENCES ai_account,
    detected_plan text,
    PRIMARY KEY (install_id, event_id),
    CHECK (account_id IS NULL OR result = 'signed_in')
);
CREATE INDEX observation_recent ON login_observation(endpoint_id, observed_at DESC);

CREATE TABLE account_use (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    endpoint_id bigint NOT NULL REFERENCES endpoint,
    person_id bigint NOT NULL REFERENCES person,
    account_id bigint NOT NULL REFERENCES ai_account,
    started_at timestamptz NOT NULL,
    ended_at timestamptz CHECK (ended_at > started_at),
    source text NOT NULL CHECK (source IN ('detected_confirmed','manual','import')),
    confirmed_by bigint NOT NULL REFERENCES person,
    confirmed_at timestamptz NOT NULL,
    EXCLUDE USING gist (endpoint_id WITH =, person_id WITH =, account_id WITH =,
                        tstzrange(started_at,ended_at,'[)') WITH &&)
);
CREATE INDEX use_by_person ON account_use(person_id, started_at);
CREATE INDEX use_by_account ON account_use(account_id, started_at);

CREATE TABLE subscription (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider_id bigint NOT NULL REFERENCES provider,
    label text NOT NULL,
    purchase_channel text,
    external_contract_key text,
    purchased_on date,
    purchased_by bigint REFERENCES person,
    auto_renew boolean, -- NULL 表示未知
    next_charge_on date,
    service_ends_on date,
    UNIQUE (provider_id, purchase_channel, external_contract_key),
    CHECK (external_contract_key IS NULL OR purchase_channel IS NOT NULL)
);
CREATE INDEX subscription_renewal ON subscription(next_charge_on) WHERE auto_renew IS TRUE;

CREATE TABLE subscription_term (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    subscription_id bigint NOT NULL REFERENCES subscription,
    valid_from date NOT NULL,
    valid_to date CHECK (valid_to > valid_from),
    plan_label text NOT NULL,
    access_mode text NOT NULL CHECK (access_mode IN ('individual','shared_login','team_seats')),
    seat_capacity integer NOT NULL CHECK (seat_capacity > 0),
    cycle_months integer NOT NULL CHECK (cycle_months > 0),
    price numeric(16,4) CHECK (price >= 0),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    funding text NOT NULL CHECK (funding IN ('company','employee_reimbursed','employee_self')),
    payer_person_id bigint REFERENCES person,
    CHECK (funding = 'company' OR payer_person_id IS NOT NULL),
    CHECK (access_mode = 'team_seats' OR seat_capacity = 1),
    EXCLUDE USING gist (subscription_id WITH =, daterange(valid_from,valid_to,'[)') WITH &&)
);
CREATE TABLE term_tool (
    term_id bigint NOT NULL REFERENCES subscription_term,
    tool_id bigint NOT NULL REFERENCES tool,
    PRIMARY KEY (term_id, tool_id)
);
CREATE INDEX term_by_tool ON term_tool(tool_id, term_id);

CREATE TABLE seat_assignment (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    subscription_id bigint NOT NULL REFERENCES subscription,
    seat_no integer NOT NULL CHECK (seat_no > 0),
    account_id bigint REFERENCES ai_account,
    reserved_for bigint REFERENCES person,
    starts_at timestamptz NOT NULL,
    ends_at timestamptz CHECK (ends_at > starts_at),
    CHECK (num_nonnulls(account_id, reserved_for) = 1),
    EXCLUDE USING gist (subscription_id WITH =, seat_no WITH =, tstzrange(starts_at,ends_at,'[)') WITH &&),
    EXCLUDE USING gist (subscription_id WITH =, account_id WITH =, tstzrange(starts_at,ends_at,'[)') WITH &&)
        WHERE (account_id IS NOT NULL)
);
CREATE INDEX seat_by_account ON seat_assignment(account_id, starts_at);
CREATE INDEX seat_by_reservation ON seat_assignment(reserved_for, starts_at);

CREATE TABLE charge (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    term_id bigint NOT NULL REFERENCES subscription_term,
    entry_key text NOT NULL UNIQUE, -- 带来源和交易编号命名空间；手工录入生成 UUID
    service_from date NOT NULL,
    service_to date NOT NULL CHECK (service_to > service_from),
    amount numeric(16,4) NOT NULL CHECK (amount >= 0),
    vendor_paid_on date NOT NULL,
    reimbursed_on date CHECK (reimbursed_on >= vendor_paid_on)
);
CREATE INDEX charge_term_period ON charge(term_id, service_from);
CREATE INDEX charge_vendor_payment ON charge(vendor_paid_on);
CREATE INDEX charge_reimbursement ON charge(reimbursed_on) WHERE reimbursed_on IS NOT NULL;

CREATE TABLE quota_window (
    account_id bigint NOT NULL REFERENCES ai_account,
    bucket_key text NOT NULL, -- 服务商返回的产品/模型额度桶
    window_key text NOT NULL, -- 桶内稳定的窗口标识，如 primary、secondary
    duration_minutes integer CHECK (duration_minutes > 0),
    used_percent numeric(6,3) CHECK (used_percent BETWEEN 0 AND 100),
    resets_at timestamptz,
    observed_at timestamptz NOT NULL,
    source_endpoint_id bigint NOT NULL REFERENCES endpoint,
    PRIMARY KEY (account_id, bucket_key, window_key)
);

CREATE TABLE token_record (
    profile_id bigint NOT NULL REFERENCES device_profile,
    tool_id bigint NOT NULL REFERENCES tool,
    metric_kind text NOT NULL CHECK (metric_kind IN ('session_total','message')),
    source_key text NOT NULL, -- 有效配置命名空间 + 原始会话/消息 ID
    account_use_id bigint REFERENCES account_use, -- 归属有证据时才填
    observed_at timestamptz NOT NULL,
    input_uncached bigint CHECK (input_uncached >= 0),
    cache_read bigint CHECK (cache_read >= 0),
    cache_write bigint CHECK (cache_write >= 0),
    output_total bigint CHECK (output_total >= 0),
    reasoning_output bigint CHECK (reasoning_output >= 0 AND reasoning_output <= output_total),
    PRIMARY KEY (profile_id, tool_id, metric_kind, source_key)
);
CREATE INDEX tokens_attributed ON token_record(account_use_id, observed_at);

CREATE TABLE work_item (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('onboard','offboard','assign','handover','rotate','release','renew','review','logout')),
    parent_id bigint REFERENCES work_item,
    subject_person_id bigint REFERENCES person,
    device_id bigint REFERENCES device,
    account_id bigint REFERENCES ai_account,
    subscription_id bigint REFERENCES subscription,
    assigned_to bigint NOT NULL REFERENCES person,
    receiver_id bigint REFERENCES person,
    due_at timestamptz,
    state text NOT NULL CHECK (state IN ('open','in_progress','done','cancelled')),
    resolution text,
    accepted_at timestamptz,
    closed_at timestamptz,
    dedup_key text UNIQUE,
    CHECK (kind <> 'logout' OR num_nonnulls(subject_person_id, device_id, account_id) = 3),
    CHECK ((state IN ('done','cancelled')) = (closed_at IS NOT NULL))
);
CREATE INDEX work_assignee ON work_item(assigned_to, state, due_at);
CREATE INDEX work_subject ON work_item(subject_person_id, state);
CREATE INDEX work_parent ON work_item(parent_id);
CREATE TABLE logout_check (
    work_id bigint NOT NULL REFERENCES work_item,
    use_id bigint NOT NULL REFERENCES account_use,
    install_id uuid NOT NULL REFERENCES agent_install,
    expires_at timestamptz NOT NULL,
    state text NOT NULL CHECK (state IN ('queued','sent','awaiting_manual','verified','failed','expired','superseded')),
    verification text CHECK (verification IN ('cli_status','desktop_status','human')),
    verifier_id bigint REFERENCES person,
    verified_at timestamptz,
    detail_code text,
    PRIMARY KEY (work_id, use_id),
    CHECK ((state = 'verified') = (verified_at IS NOT NULL)),
    CHECK ((state = 'verified') = (verification IS NOT NULL)),
    CHECK ((verification IS NOT DISTINCT FROM 'human') = (verifier_id IS NOT NULL))
);

CREATE TABLE audit_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at_time timestamptz NOT NULL DEFAULT now(),
    actor_person_id bigint REFERENCES person,
    actor_install_id uuid REFERENCES agent_install,
    action text NOT NULL,
    entity_name text NOT NULL,
    entity_key text NOT NULL,
    changes jsonb NOT NULL DEFAULT '{}'::jsonb -- 仅允许审计字段的差异；无凭证和原始会话
);
CREATE INDEX audit_entity ON audit_event(entity_name, entity_key, at_time DESC);

CREATE TABLE sync_receipt (
    install_id uuid NOT NULL REFERENCES agent_install,
    op_id uuid NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (install_id, op_id)
);

-- 校验收费口径，即使从导入入口写入也不能给公司直付或员工自费账单登记报销。
CREATE FUNCTION validate_charge() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    term subscription_term%ROWTYPE;
BEGIN
    SELECT * INTO STRICT term FROM subscription_term WHERE id = NEW.term_id FOR SHARE;
    IF NEW.reimbursed_on IS NOT NULL AND term.funding <> 'employee_reimbursed' THEN
        RAISE EXCEPTION '该账期的付款方式不允许报销';
    END IF;
    IF NOT daterange(term.valid_from,term.valid_to,'[)') @> NEW.service_from THEN
        RAISE EXCEPTION '请选择服务起始日所属的条款版本';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER check_charge BEFORE INSERT OR UPDATE ON charge
FOR EACH ROW EXECUTE FUNCTION validate_charge();

-- 明细锁定发起时的目标，避免拼接到其他人、设备、账号或系统用户。
CREATE FUNCTION validate_logout_target() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM work_item w
        JOIN account_use u ON u.id = NEW.use_id
        JOIN endpoint e ON e.id = u.endpoint_id
        JOIN device_profile dp ON dp.id = e.profile_id
        JOIN agent_install i ON i.id = NEW.install_id AND i.profile_id = dp.id
        WHERE w.id = NEW.work_id AND w.kind = 'logout' AND w.device_id = dp.device_id
          AND w.subject_person_id = u.person_id AND w.account_id = u.account_id
    ) THEN
        RAISE EXCEPTION '退出明细与任务或执行设备不匹配';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER check_logout_target BEFORE INSERT OR UPDATE ON logout_check
FOR EACH ROW EXECUTE FUNCTION validate_logout_target();

CREATE VIEW v_current_use AS
SELECT u.id AS use_id, u.person_id, dp.device_id, ep.profile_id, ep.tool_id,
       ep.surface, ep.instance_key, u.account_id, u.confirmed_at
FROM account_use u
JOIN endpoint ep ON ep.id = u.endpoint_id
JOIN device_profile dp ON dp.id = ep.profile_id
WHERE tstzrange(u.started_at,u.ended_at,'[)') @> CURRENT_TIMESTAMP;

CREATE VIEW v_company_payment AS
SELECT c.id AS charge_id, t.subscription_id, t.currency, c.amount,
       CASE t.funding WHEN 'company' THEN c.vendor_paid_on ELSE c.reimbursed_on END AS paid_on
FROM charge c JOIN subscription_term t ON t.id = c.term_id
WHERE t.funding = 'company' OR (t.funding = 'employee_reimbursed' AND c.reimbursed_on IS NOT NULL);

CREATE VIEW v_account_people AS
SELECT person_id, account_id FROM account_grant
WHERE tstzrange(started_at,ended_at,'[)') @> CURRENT_TIMESTAMP
UNION
SELECT person_id, account_id FROM v_current_use;

COMMIT;
