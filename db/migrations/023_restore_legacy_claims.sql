-- Earlier clients confirmed use on the device before an account record existed.
-- Recover only unambiguous confirmations for accounts never assigned or retired.
WITH eligible AS (
    SELECT a.id, a.provider_id, lower(btrim(a.login_label)) AS login
    FROM ai_account a
    WHERE a.retired_at IS NULL
      AND a.ownership IN ('company', 'unknown')
      AND coalesce(a.use_mode, 'individual') = 'individual'
      AND a.owner_person_id IS NULL AND a.manager_id IS NULL AND a.members_managed_at IS NULL
      AND NOT EXISTS (SELECT FROM ai_account other WHERE other.id <> a.id AND other.provider_id = a.provider_id
                      AND lower(btrim(other.login_label)) = lower(btrim(a.login_label)))
      AND NOT EXISTS (SELECT FROM account_grant g WHERE g.account_id = a.id)
      AND NOT EXISTS (SELECT FROM account_use u WHERE u.account_id = a.id)
      AND NOT EXISTS (SELECT FROM audit_event e WHERE e.entity_name = 'ai_account' AND e.entity_key = a.id::text
                      AND e.action IN ('bootstrap_admin.retire_account', 'admin.change_account_members'))
), evidence AS (
    SELECT a.id, h.person_id, o.confirmed_at
    FROM agent_install ai
    JOIN device_profile dp ON dp.id = ai.profile_id
    JOIN device d ON d.id = dp.device_id
    JOIN device_custody h ON h.device_id = d.id AND h.ended_at IS NULL
    JOIN person p ON p.id = h.person_id
    JOIN endpoint ep ON ep.profile_id = dp.id
    JOIN tool t ON t.id = ep.tool_id
    CROSS JOIN LATERAL (
        SELECT result, reported_login, observed_at, confirmed_at, confirmed_custody_id
        FROM login_observation o WHERE o.install_id = ai.id AND o.endpoint_id = ep.id
        ORDER BY observed_at DESC, event_id DESC LIMIT 1
    ) o
    JOIN eligible a ON a.provider_id = t.provider_id AND a.login = lower(btrim(o.reported_login))
    WHERE ai.revoked_at IS NULL
      AND (d.retired_on IS NULL OR d.retired_on > (now() AT TIME ZONE 'Asia/Shanghai')::date)
      AND p.joined_on <= (now() AT TIME ZONE 'Asia/Shanghai')::date
      AND (p.left_on IS NULL OR p.left_on > (now() AT TIME ZONE 'Asia/Shanghai')::date)
      AND o.result = 'signed_in' AND o.confirmed_custody_id = h.id
      AND o.confirmed_at >= h.started_at AND o.observed_at >= h.started_at
      AND NOT EXISTS (SELECT FROM login_cleanup lc JOIN work_item w ON w.id = lc.work_id
                      WHERE w.device_id = d.id AND w.state IN ('open', 'in_progress') AND lc.provider_id = a.provider_id
                        AND lower(btrim(lc.login_label)) = a.login)
), verified AS (
    SELECT id, min(person_id) AS person_id, min(confirmed_at) AS confirmed_at
    FROM evidence GROUP BY id HAVING count(DISTINCT person_id) = 1
), restored AS (
    UPDATE ai_account a SET manager_id = v.person_id
    FROM verified v WHERE a.id = v.id AND a.manager_id IS NULL
      AND a.owner_person_id IS NULL AND a.retired_at IS NULL AND a.members_managed_at IS NULL
    RETURNING a.id, v.person_id, v.confirmed_at
)
INSERT INTO audit_event (action, entity_name, entity_key, changes)
SELECT 'system.restore_account_claim', 'ai_account', id::text,
       jsonb_build_object('performedBy', person_id, 'confirmedAt', confirmed_at)
FROM restored;
