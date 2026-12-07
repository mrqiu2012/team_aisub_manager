CREATE TABLE token_collection_day (
    profile_id bigint NOT NULL REFERENCES device_profile,
    tool_id bigint NOT NULL REFERENCES tool,
    usage_day date NOT NULL,
    PRIMARY KEY (profile_id, tool_id, usage_day)
);

CREATE TABLE account_daily_token (
    account_id bigint NOT NULL REFERENCES ai_account,
    usage_day date NOT NULL,
    token_count numeric CHECK (token_count >= 0),
    complete boolean NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, usage_day),
    CHECK (NOT complete OR token_count IS NOT NULL)
);

-- The monthly dashboard and daily snapshots use the same account and person evidence.
CREATE VIEW v_attributed_token_event AS
SELECT r.profile_id,r.tool_id,r.observed_at,r.metric_kind,
       coalesce(u.account_id,matched.id) AS account_id,
       coalesce(a.login_label,stable.login) AS login,
       coalesce(u.person_id,custody.person_id) AS person_id,
       coalesce(r.source_total,coalesce(r.input_uncached,0)::numeric+coalesce(r.cache_read,0)+
                coalesce(r.cache_write,0)+coalesce(r.output_total,0)) AS tokens
FROM token_record r JOIN tool t ON t.id=r.tool_id
LEFT JOIN account_use u ON u.id=r.account_use_id LEFT JOIN ai_account a ON a.id=u.account_id
LEFT JOIN LATERAL (SELECT ai.id FROM agent_install ai
 WHERE ai.profile_id=r.profile_id AND ai.enrolled_at<=r.observed_at AND (ai.revoked_at IS NULL OR ai.revoked_at>r.observed_at)
 ORDER BY ai.enrolled_at DESC LIMIT 1) binding ON u.id IS NULL
LEFT JOIN device_profile dp ON dp.id=r.profile_id
LEFT JOIN device_custody custody ON custody.device_id=dp.device_id AND tstzrange(custody.started_at,custody.ended_at,'[)') @> r.observed_at
LEFT JOIN LATERAL (SELECT CASE WHEN o.result='signed_in' AND o.confirmed_custody_id IS NOT DISTINCT FROM custody.id
 AND o.confirmed_at<=r.observed_at THEN o.reported_login END AS login
 FROM login_observation o JOIN endpoint ep ON ep.id=o.endpoint_id WHERE o.install_id=binding.id AND ep.tool_id=r.tool_id AND ep.surface='cli'
 AND o.observed_at<=r.observed_at AND o.observed_at>=r.observed_at-interval '20 minutes'
 ORDER BY o.observed_at DESC,o.event_id DESC LIMIT 1) previous ON true
LEFT JOIN LATERAL (SELECT CASE WHEN o.result='signed_in' THEN o.reported_login END AS login
 FROM login_observation o JOIN endpoint ep ON ep.id=o.endpoint_id WHERE o.install_id=binding.id AND ep.tool_id=r.tool_id AND ep.surface='cli'
 AND o.observed_at>=r.observed_at AND o.observed_at<=r.observed_at+interval '20 minutes'
 ORDER BY o.observed_at,o.event_id LIMIT 1) following ON true
LEFT JOIN LATERAL (SELECT previous.login WHERE lower(previous.login)=lower(following.login)) stable ON true
LEFT JOIN ai_account matched ON matched.retired_at IS NULL AND matched.provider_id=t.provider_id
 AND lower(btrim(matched.login_label))=lower(btrim(stable.login))
WHERE num_nonnulls(r.source_total,r.input_uncached,r.cache_read,r.cache_write,r.output_total)>0;

CREATE FUNCTION refresh_account_daily_tokens(through_day date) RETURNS void LANGUAGE sql AS $$
WITH days AS (
 SELECT day,day::timestamp AT TIME ZONE 'Asia/Shanghai' AS first_at,
        (day+1)::timestamp AT TIME ZONE 'Asia/Shanghai' AS next_at
 FROM (SELECT through_day-n AS day FROM generate_series(0,30) n) dates
), usage AS MATERIALIZED (
 SELECT (observed_at AT TIME ZONE 'Asia/Shanghai')::date AS day,profile_id,tool_id,account_id,tokens
 FROM v_attributed_token_event
 WHERE observed_at>=(SELECT min(first_at) FROM days) AND observed_at<(SELECT max(next_at) FROM days)
   AND metric_kind IN ('session_delta','message')
), totals AS (
 SELECT day,account_id,sum(tokens) AS tokens FROM usage WHERE account_id IS NOT NULL GROUP BY day,account_id
), uncertain AS (
 SELECT DISTINCT day,profile_id,tool_id FROM usage WHERE account_id IS NULL AND tokens>0
), observations AS (
 SELECT d.day,ep.id AS endpoint_id,ep.profile_id,ep.tool_id,ep.surface,t.provider_id,ai.id AS install_id,
        lower(btrim(o.reported_login)) AS login,o.account_id,o.result,
        (o.observed_at>=d.first_at AND o.confirmed_at IS NOT NULL) AS confirmed_today
 FROM days d JOIN agent_install ai ON ai.enrolled_at<d.next_at AND (ai.revoked_at IS NULL OR ai.revoked_at>=d.first_at)
 JOIN endpoint ep ON ep.profile_id=ai.profile_id JOIN tool t ON t.id=ep.tool_id
 JOIN LATERAL (
   (SELECT o.* FROM login_observation o WHERE o.install_id=ai.id AND o.endpoint_id=ep.id
    AND o.observed_at<d.first_at AND o.result IN ('signed_in','signed_out') ORDER BY o.observed_at DESC,o.event_id DESC LIMIT 1)
   UNION ALL
   SELECT o.* FROM login_observation o WHERE o.install_id=ai.id AND o.endpoint_id=ep.id
    AND o.observed_at>=d.first_at AND o.observed_at<d.next_at
 ) o ON true
), source_quality AS (
 SELECT day,endpoint_id,install_id,
   count(DISTINCT login) FILTER (WHERE result='signed_in')=1
     AND bool_and(result='signed_in' AND nullif(login,'') IS NOT NULL) AND bool_or(confirmed_today) AS stable
 FROM observations GROUP BY day,endpoint_id,install_id
), coverage AS (
 SELECT o.day,a.id AS account_id,bool_and(o.day<through_day AND o.surface='cli' AND q.stable
         AND c.usage_day IS NOT NULL AND u.day IS NULL) AS complete
 FROM observations o JOIN source_quality q USING(day,endpoint_id,install_id)
 JOIN ai_account a ON a.retired_at IS NULL AND a.provider_id=o.provider_id
   AND (o.account_id=a.id OR (o.account_id IS NULL AND lower(btrim(a.login_label))=o.login))
 LEFT JOIN token_collection_day c ON c.usage_day=o.day AND c.profile_id=o.profile_id AND c.tool_id=o.tool_id
 LEFT JOIN uncertain u ON u.day=o.day AND u.profile_id=o.profile_id AND u.tool_id=o.tool_id
 WHERE o.result='signed_in'
 GROUP BY o.day,a.id
)
INSERT INTO account_daily_token(account_id,usage_day,token_count,complete)
SELECT a.id,d.day,coalesce(t.tokens,CASE WHEN c.complete THEN 0 END),coalesce(c.complete,false)
FROM ai_account a CROSS JOIN days d
LEFT JOIN totals t ON t.account_id=a.id AND t.day=d.day
LEFT JOIN coverage c ON c.account_id=a.id AND c.day=d.day
WHERE a.retired_at IS NULL
ON CONFLICT(account_id,usage_day) DO UPDATE SET token_count=excluded.token_count, complete=excluded.complete,updated_at=now()
WHERE (account_daily_token.token_count,account_daily_token.complete) IS DISTINCT FROM (excluded.token_count,excluded.complete);
$$;
