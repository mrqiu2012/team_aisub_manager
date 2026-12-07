-- An explicit mapping for verified duplicate collectors of the same OS user's logs.
-- Keep every original report for audit. Registration never matches on hostname.
CREATE TABLE token_profile_alias (
    source_profile_id bigint PRIMARY KEY REFERENCES device_profile,
    profile_id bigint NOT NULL REFERENCES device_profile,
    CHECK (source_profile_id <> profile_id)
);
CREATE INDEX token_alias_target ON token_profile_alias(profile_id);

CREATE VIEW v_token_event_source AS
WITH merged_profiles AS (
 SELECT source_profile_id AS source, profile_id AS target FROM token_profile_alias
 UNION SELECT profile_id,profile_id FROM token_profile_alias
)
SELECT r.profile_id,r.tool_id,r.observed_at,r.metric_kind,r.account_use_id,
       coalesce(r.source_total,coalesce(r.input_uncached,0)::numeric+coalesce(r.cache_read,0)+
                coalesce(r.cache_write,0)+coalesce(r.output_total,0)) AS tokens
FROM token_record r
WHERE NOT EXISTS (SELECT FROM merged_profiles m WHERE m.source=r.profile_id)
  AND num_nonnulls(r.source_total,r.input_uncached,r.cache_read,r.cache_write,r.output_total)>0
UNION ALL
SELECT m.target,r.tool_id,min(r.observed_at),r.metric_kind,
       CASE WHEN count(DISTINCT r.account_use_id)=1 THEN min(r.account_use_id) END,
       coalesce(max(r.source_total),coalesce(max(r.input_uncached),0)::numeric+coalesce(max(r.cache_read),0)+
                coalesce(max(r.cache_write),0)+coalesce(max(r.output_total),0))
FROM token_record r JOIN merged_profiles m ON m.source=r.profile_id
WHERE num_nonnulls(r.source_total,r.input_uncached,r.cache_read,r.cache_write,r.output_total)>0
GROUP BY m.target,r.tool_id,r.metric_kind,r.source_key;

CREATE VIEW v_token_cli_login AS
SELECT o.install_id,o.event_id,ep.tool_id,o.observed_at,o.confirmed_at,o.confirmed_custody_id,
       CASE WHEN o.result='signed_in' THEN nullif(lower(btrim(o.reported_login)),'') END AS login
FROM login_observation o JOIN endpoint ep ON ep.id=o.endpoint_id WHERE ep.surface='cli';

CREATE OR REPLACE VIEW v_attributed_token_event AS
SELECT r.profile_id,r.tool_id,r.observed_at,r.metric_kind,
       coalesce(u.account_id,matched.id) AS account_id,
       coalesce(a.login_label,matched.login_label,identity.stable_login) AS login,
       coalesce(u.person_id,custody.person_id) AS person_id,r.tokens
FROM v_token_event_source r JOIN tool t ON t.id=r.tool_id
JOIN device_profile dp ON dp.id=r.profile_id
LEFT JOIN account_use u ON u.id=r.account_use_id LEFT JOIN ai_account a ON a.id=u.account_id
LEFT JOIN device_custody custody ON custody.device_id=dp.device_id
 AND tstzrange(custody.started_at,custody.ended_at,'[)') @> r.observed_at
LEFT JOIN LATERAL (
 SELECT ai.id FROM agent_install ai WHERE ai.profile_id=r.profile_id AND ai.enrolled_at<=r.observed_at
 AND (ai.revoked_at IS NULL OR ai.revoked_at>r.observed_at) ORDER BY ai.enrolled_at DESC LIMIT 1
) binding ON u.id IS NULL
LEFT JOIN LATERAL (
 SELECT o.* FROM v_token_cli_login o WHERE o.install_id=binding.id AND o.tool_id=r.tool_id
 AND o.observed_at<=r.observed_at AND (custody.id IS NULL OR o.observed_at>=custody.started_at)
 ORDER BY o.observed_at DESC,o.event_id DESC LIMIT 1
) prev ON true
LEFT JOIN LATERAL (
 SELECT o.* FROM v_token_cli_login o WHERE o.install_id=binding.id AND o.tool_id=r.tool_id
 AND o.observed_at>=r.observed_at AND (custody.ended_at IS NULL OR o.observed_at<custody.ended_at)
 ORDER BY o.observed_at,o.event_id LIMIT 1
) next ON true
CROSS JOIN LATERAL (
 SELECT CASE WHEN prev.login=next.login AND prev.confirmed_custody_id IS NOT DISTINCT FROM custody.id
         AND prev.confirmed_at<=r.observed_at AND prev.observed_at>=r.observed_at-interval '20 minutes'
         AND next.observed_at<=r.observed_at+interval '20 minutes' THEN prev.login END AS stable_login,
        CASE WHEN prev.confirmed_custody_id=custody.id AND (next.event_id IS NULL OR prev.login=next.login)
               THEN prev.login
             WHEN prev.event_id IS NULL AND next.confirmed_custody_id=custody.id THEN next.login
        END AS claimed_login
) identity
LEFT JOIN ai_account matched ON matched.provider_id=t.provider_id
 AND (matched.retired_at IS NULL OR matched.retired_at>r.observed_at)
 AND lower(btrim(matched.login_label))=coalesce(identity.stable_login,identity.claimed_login)
 AND (identity.stable_login IS NOT NULL OR EXISTS (
     SELECT FROM account_grant g WHERE g.account_id=matched.id AND g.person_id=custody.person_id
       AND (g.ended_at IS NULL OR g.ended_at>r.observed_at)
       AND (g.started_at<=r.observed_at OR (prev.event_id IS NULL AND
            (custody.ended_at IS NULL OR g.started_at<custody.ended_at)))
 ))
 AND NOT EXISTS (
   SELECT FROM ai_account newer WHERE newer.provider_id=matched.provider_id AND newer.id<>matched.id
     AND lower(btrim(newer.login_label))=lower(btrim(matched.login_label))
     AND (newer.retired_at IS NULL OR newer.retired_at>r.observed_at)
 );
