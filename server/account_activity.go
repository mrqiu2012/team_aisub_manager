package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const accountActivity = `WITH subject AS (
 SELECT id,provider_id,login_label,retired_at FROM ai_account WHERE id=$1
 UNION ALL
 SELECT 0,p.id,$3,NULL FROM provider p WHERE $1=0 AND p.name=$2
), names AS (
 SELECT e.id,e.at_time,lower(btrim(e.changes->>'Login')) AS login
 FROM subject s JOIN audit_event e ON e.entity_name='ai_account' AND e.entity_key=s.id::text
 WHERE e.action IN ('bootstrap_admin.create_account','bootstrap_admin.edit_account')
   AND nullif(btrim(e.changes->>'Login'),'') IS NOT NULL
), renamed AS (
 SELECT *,lag(login) OVER(ORDER BY at_time,id) AS previous FROM names
), periods AS (
 SELECT login,at_time,lag(at_time) OVER(ORDER BY at_time,id) IS NULL AS first,
        lead(at_time) OVER(ORDER BY at_time,id) AS until
 FROM renamed WHERE previous IS DISTINCT FROM login
 UNION ALL
 SELECT lower(btrim(login_label)),NULL,true,NULL FROM subject WHERE NOT EXISTS (SELECT 1 FROM names)
), identity_bounds AS (
 SELECT p.login,s.provider_id,
        greatest(CASE WHEN NOT p.first THEN p.at_time END, prior.retired_at) AS since,
        least(p.until,s.retired_at) AS until
 FROM periods p CROSS JOIN subject s
 LEFT JOIN LATERAL (
  SELECT max(a.retired_at) AS retired_at FROM ai_account a
  WHERE a.id<>s.id AND a.provider_id=s.provider_id AND lower(btrim(a.login_label))=p.login
    AND a.retired_at<coalesce(p.at_time,s.retired_at,'infinity'::timestamptz)
 ) prior ON true
), disabled_periods AS (
 SELECT coalesce(range_agg(tstzrange((e.changes->>'retiredAt')::timestamptz,
   (e.changes->>'occurredAt')::timestamptz,'[)')), '{}'::tstzmultirange) AS periods
 FROM subject s JOIN audit_event e ON e.entity_name='ai_account' AND e.entity_key=s.id::text
 WHERE e.action='bootstrap_admin.reactivate_account'
), identities AS (
 SELECT i.login,i.provider_id,lower(span) AS since,upper(span) AS until
 FROM identity_bounds i CROSS JOIN disabled_periods d
 CROSS JOIN LATERAL unnest(tstzmultirange(tstzrange(i.since,
   CASE WHEN i.until<i.since THEN i.since ELSE i.until END,'[)')) - d.periods) span
), tracked AS (
 SELECT DISTINCT o.install_id,o.endpoint_id
 FROM identities i JOIN login_observation o ON lower(btrim(o.reported_login))=i.login AND o.reported_login IS NOT NULL
 JOIN endpoint ep ON ep.id=o.endpoint_id JOIN tool t ON t.id=ep.tool_id AND t.provider_id=i.provider_id
 WHERE o.result='signed_in' AND (i.since IS NULL OR o.observed_at>=i.since) AND (i.until IS NULL OR o.observed_at<i.until)
), observations AS (
 SELECT o.*,t.provider_id,CASE WHEN o.result='signed_out' THEN '' ELSE lower(btrim(o.reported_login)) END AS login
 FROM tracked k JOIN login_observation o USING(install_id,endpoint_id)
 JOIN endpoint ep ON ep.id=o.endpoint_id JOIN tool t ON t.id=ep.tool_id
 WHERE o.result='signed_out' OR (o.result='signed_in' AND nullif(btrim(o.reported_login),'') IS NOT NULL)
), remote AS (
 SELECT r.* FROM device_logout_request r
 WHERE EXISTS (SELECT FROM subject s WHERE s.id=r.account_id)
    OR (r.account_id IS NULL AND EXISTS (
      SELECT FROM identities i WHERE i.provider_id=r.provider_id AND i.login=r.login
        AND (i.since IS NULL OR r.requested_at>=i.since) AND (i.until IS NULL OR r.requested_at<i.until)
    ))
), states AS (
 SELECT *,lag(login) OVER by_endpoint AS previous,lag(observed_at) OVER by_endpoint AS previous_at
 FROM observations WINDOW by_endpoint AS (PARTITION BY install_id,endpoint_id ORDER BY observed_at,event_id)
), detected AS (
 SELECT 'observation:'||o.install_id::text||':'||o.event_id::text AS key,o.observed_at AS at,
        CASE WHEN o.login=i.login THEN 'detected_login' WHEN o.manual_logout THEN 'employee_manual_logout'
             WHEN o.login='' THEN 'detected_logout' ELSE 'detected_switch' END AS kind,
        o.install_id,o.endpoint_id,NULL::bigint AS confirmed_custody_id
 FROM states o JOIN identities i ON i.provider_id=o.provider_id
   AND (i.since IS NULL OR o.observed_at>=i.since) AND (i.until IS NULL OR o.observed_at<i.until)
 WHERE o.login IS DISTINCT FROM o.previous
   AND (o.login=i.login OR (o.previous=i.login AND (i.since IS NULL OR o.previous_at>=i.since)))
 UNION ALL
 SELECT DISTINCT 'confirmed:'||o.install_id::text||':'||o.endpoint_id||':'||extract(epoch FROM o.confirmed_at),o.confirmed_at,
        'confirmed_use',o.install_id,o.endpoint_id,o.confirmed_custody_id
 FROM observations o JOIN identities i ON i.provider_id=o.provider_id AND i.login=o.login
 WHERE o.confirmed_at IS NOT NULL AND (i.since IS NULL OR o.confirmed_at>=i.since) AND (i.until IS NULL OR o.confirmed_at<i.until)
), timeline(key,at,kind,source,person,device,tool,surface,label,fields,recorded_at) AS (
 SELECT ev.key,ev.at,ev.kind,CASE WHEN ev.kind='employee_manual_logout' THEN 'employee' ELSE 'device' END,
        p.display_name,coalesce(ai.host_name,d.label),t.name,ep.surface,NULL,NULL::jsonb,ev.at
 FROM detected ev JOIN agent_install ai ON ai.id=ev.install_id JOIN device_profile dp ON dp.id=ai.profile_id
 JOIN device d ON d.id=dp.device_id JOIN endpoint ep ON ep.id=ev.endpoint_id JOIN tool t ON t.id=ep.tool_id
 LEFT JOIN device_custody h ON h.device_id=d.id AND
   (CASE WHEN ev.kind='confirmed_use' THEN h.id=ev.confirmed_custody_id ELSE tstzrange(h.started_at,h.ended_at,'[)') @> ev.at END)
 LEFT JOIN person p ON p.id=h.person_id
 UNION ALL
 SELECT 'claim:'||c.install_id||':'||c.event_id,c.approved_at,'admin_claim_confirmed','admin',p.display_name,
        d.label,t.name,ep.surface,NULL,NULL,c.approved_at
 FROM subject s JOIN account_claim_confirmation c ON c.account_id=s.id
 JOIN login_observation o USING(install_id,event_id) JOIN device_custody h ON h.id=o.confirmed_custody_id
 JOIN person p ON p.id=h.person_id JOIN device d ON d.id=h.device_id
 JOIN endpoint ep ON ep.id=o.endpoint_id JOIN tool t ON t.id=ep.tool_id
 UNION ALL
 SELECT 'audit:'||e.id,coalesce((e.changes->>'occurredAt')::timestamptz,e.at_time),
   CASE e.action WHEN 'bootstrap_admin.create_account' THEN 'created' WHEN 'bootstrap_admin.edit_account' THEN 'edited'
     WHEN 'bootstrap_admin.retire_account' THEN 'retired' WHEN 'bootstrap_admin.reactivate_account' THEN 'reactivated'
     WHEN 'employee.claim_account' THEN 'employee_claim_confirmed'
     WHEN 'system.restore_account_claim' THEN 'employee_claim_restored'
     ELSE e.changes->>'kind' END,
   CASE WHEN e.action='system.restore_account_claim' THEN 'device'
     WHEN e.action='employee.claim_account' OR (e.action='bootstrap_admin.create_account' AND e.changes->>'source'='employee')
     THEN 'employee' ELSE 'admin' END,
   coalesce(actor.display_name,operator.display_name),d.label,NULL,e.changes->>'surface',NULL,e.changes->'fields',e.at_time
 FROM subject s JOIN audit_event e ON e.entity_name='ai_account' AND e.entity_key=s.id::text
 LEFT JOIN person actor ON actor.id=e.actor_person_id
 LEFT JOIN person operator ON operator.id=(e.changes->>'performedBy')::bigint
 LEFT JOIN device d ON d.id=(e.changes->>'deviceId')::bigint
 WHERE e.action IN ('bootstrap_admin.create_account','bootstrap_admin.edit_account','bootstrap_admin.retire_account',
   'bootstrap_admin.reactivate_account','bootstrap_admin.record_account_activity','employee.claim_account','system.restore_account_claim')
 UNION ALL
 SELECT 'grant:'||g.id||event.kind,event.at,event.kind,'admin',p.display_name,NULL,NULL,NULL,NULL,NULL,event.at
 FROM subject a JOIN account_grant g ON g.account_id=a.id JOIN person p ON p.id=g.person_id
 CROSS JOIN LATERAL (VALUES ('member_assigned',g.started_at),('member_removed',g.ended_at)) event(kind,at)
 WHERE event.at IS NOT NULL
 UNION ALL
 SELECT 'remote-request:'||r.id,r.requested_at,'remote_logout_requested','admin',coalesce(p.display_name,'初始化管理员'),d.label,NULL,NULL,NULL,NULL,r.requested_at
 FROM remote r JOIN device d ON d.id=r.device_id LEFT JOIN person p ON p.id=r.requested_by
 UNION ALL
 SELECT 'remote-result:'||r.id||':'||t.install_id||':'||t.tool_id,t.finished_at,'remote_logout_'||t.outcome,'device',
   dp.os_user_label,d.label,tl.name,NULL,NULL,NULL,t.finished_at
 FROM remote r JOIN device d ON d.id=r.device_id JOIN device_logout_target t ON t.request_id=r.id
 JOIN tool tl ON tl.id=t.tool_id JOIN agent_install a ON a.id=t.install_id JOIN device_profile dp ON dp.id=a.profile_id
 WHERE t.finished_at IS NOT NULL
 UNION ALL
 SELECT 'seat:'||seat.id||event.kind,event.at,event.kind,'ledger',NULL,NULL,NULL,NULL,s.label,NULL::jsonb,event.at
 FROM subject a JOIN seat_assignment seat ON seat.account_id=a.id JOIN subscription s ON s.id=seat.subscription_id
 CROSS JOIN LATERAL (VALUES ('subscription_linked',seat.starts_at),('subscription_released',seat.ends_at)) event(kind,at)
 WHERE event.at IS NOT NULL
 UNION ALL
 SELECT DISTINCT 'subscription:'||e.id,e.at_time,
   CASE WHEN e.action='bootstrap_admin.edit_subscription' THEN 'subscription_edited' ELSE
   CASE e.changes->>'after' WHEN 'true' THEN 'renewal_on' WHEN 'false' THEN 'renewal_off' ELSE 'renewal_unknown' END END,
   'admin',NULL,NULL,NULL,NULL,s.label,NULL::jsonb,e.at_time
 FROM subject a JOIN seat_assignment seat ON seat.account_id=a.id JOIN subscription s ON s.id=seat.subscription_id
 JOIN audit_event e ON e.entity_name='subscription' AND e.entity_key=s.id::text
   AND e.action IN ('bootstrap_admin.record_renewal','bootstrap_admin.edit_subscription')
   AND tstzrange(seat.starts_at,seat.ends_at,'[)') @> e.at_time
 UNION ALL
 SELECT DISTINCT 'charge:'||w.id,w.created_at,'subscription_posted','ledger',NULL,NULL,NULL,NULL,s.label,NULL::jsonb,w.created_at
 FROM subscription s JOIN subscription_term t ON t.subscription_id=s.id
 JOIN charge c ON c.term_id=t.id JOIN wallet_entry w ON w.charge_id=c.id
 JOIN LATERAL (` + subscriptionBillingSeatsSQL + `) billing ON true
 JOIN subject a ON a.id=billing.account_id
),
page AS (
 SELECT * FROM timeline ORDER BY at DESC,recorded_at DESC,key DESC LIMIT $5 OFFSET $4
)
SELECT (SELECT count(*) FROM timeline),
 coalesce(jsonb_agg(to_jsonb(page)-'recorded_at' ORDER BY at DESC,recorded_at DESC,key DESC),'[]'::jsonb)
FROM page`

func (s service) accountActivity(r *http.Request) (any, error) {
	q := r.URL.Query()
	id, e := strconv.Atoi(q.Get("accountId"))
	provider, login := q.Get("provider"), strings.TrimSpace(q.Get("login"))
	if e != nil || id < 0 || (id == 0 && (!short(provider, 100) || !short(login, 320))) {
		return nil, bad("账号标识无效")
	}
	offset := 0
	if value := q.Get("offset"); value != "" {
		offset, e = strconv.Atoi(value)
		if e != nil || offset < 0 {
			return nil, bad("日志分页无效")
		}
	}
	limit := 40
	if value := q.Get("limit"); value != "" {
		limit, e = strconv.Atoi(value)
		if e != nil || limit < 1 || limit > 40 {
			return nil, bad("日志分页无效")
		}
	}
	ctx := r.Context()
	tx, e := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var events json.RawMessage
	var total int
	e = tx.QueryRow(ctx, accountActivity, id, provider, login, offset, limit).Scan(&total, &events)
	if e != nil {
		return nil, e
	}
	var passwordState *string
	var passwordAt *time.Time
	if id > 0 {
		e = tx.QueryRow(ctx, `WITH latest AS (
 SELECT changes->>'kind' AS kind,(changes->>'occurredAt')::timestamptz AS at
 FROM audit_event WHERE entity_name='ai_account' AND entity_key=$1::bigint::text
 AND action='bootstrap_admin.record_account_activity'
 AND changes->>'kind' IN ('password_pending','password_updated','password_retained')
 ORDER BY at DESC,id DESC LIMIT 1
), pending AS (
 SELECT EXISTS(SELECT FROM work_item w JOIN person p ON p.id=w.subject_person_id
 WHERE w.account_id=$1 AND w.kind='rotate' AND w.state IN ('open','in_progress')
 AND w.dedup_key LIKE 'people-check:offboard:%' AND p.left_on<=`+teamTodaySQL+`) AS exists
)
SELECT CASE WHEN p.exists THEN 'password_pending' ELSE l.kind END,
 CASE WHEN NOT p.exists OR l.kind='password_pending' THEN l.at END
FROM pending p LEFT JOIN latest l ON true`, id).Scan(&passwordState, &passwordAt)
		if e != nil && !errors.Is(e, pgx.ErrNoRows) {
			return nil, e
		}
	}
	next := offset + min(limit, max(0, total-offset))
	return map[string]any{"events": events, "total": total, "nextOffset": next, "more": next < total,
		"passwordState": passwordState, "passwordAt": passwordAt}, tx.Commit(ctx)
}

type accountActivityInput struct {
	Operation string `json:"operation"`
	accountActivityFields
}

type accountActivityFields struct {
	Kind        string    `json:"kind"`
	OccurredAt  time.Time `json:"occurredAt"`
	PerformedBy int       `json:"performedBy,omitempty"`
	DeviceID    int       `json:"deviceId,omitempty"`
	Surface     string    `json:"surface,omitempty"`
}

func (s service) recordAccountActivity(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	var v accountActivityInput
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if decoder.Decode(&v) != nil || decoder.Decode(new(any)) != io.EOF {
		return nil, bad("日志只接受类型、发生时间、执行人员、设备和入口")
	}
	if !uuid.MatchString(v.Operation) || v.OccurredAt.Year() < 2000 || v.OccurredAt.After(time.Now().Add(time.Minute)) ||
		v.PerformedBy < 0 || v.DeviceID < 0 {
		return nil, bad("请核对日志时间和执行人员")
	}
	switch v.Kind {
	case "password_pending", "password_updated":
		if v.Surface != "" || v.DeviceID != 0 {
			return nil, bad("密码状态只登记时间和执行人员")
		}
	case "manual_login", "manual_logout":
		if v.Surface != "web" && v.Surface != "desktop" && v.Surface != "cli" {
			return nil, bad("请选择登录入口")
		}
	default:
		return nil, bad("请选择有效的日志类型")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	operationFor(ctx).action = map[string]string{"manual_login": "登记账号登录", "manual_logout": "登记账号退出", "password_pending": "登记待改密", "password_updated": "登记已改密"}[v.Kind]
	var accountExists, validPerson, validDevice bool
	e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM ai_account WHERE id=$1),
$2::bigint=0 OR EXISTS(SELECT 1 FROM person WHERE id=$2),$3::bigint=0 OR EXISTS(SELECT 1 FROM device WHERE id=$3)`,
		id, v.PerformedBy, v.DeviceID).Scan(&accountExists, &validPerson, &validDevice)
	if e != nil {
		return nil, e
	}
	if !accountExists {
		return nil, fault{404, "账号未登记"}
	}
	if !validPerson || !validDevice {
		return nil, bad("执行人员或设备不存在")
	}
	var recorded int64
	e = tx.QueryRow(ctx, `INSERT INTO audit_event(action,entity_name,entity_key,changes,operation_id,actor_person_id)
VALUES('bootstrap_admin.record_account_activity','ai_account',$1,$2::jsonb,$3::uuid,$4)
ON CONFLICT(operation_id) DO NOTHING RETURNING id`, strconv.Itoa(id), v.accountActivityFields, v.Operation, actorID(ctx)).Scan(&recorded)
	if errors.Is(e, pgx.ErrNoRows) {
		e = tx.QueryRow(ctx, `SELECT id FROM audit_event WHERE operation_id=$1::uuid
AND action='bootstrap_admin.record_account_activity' AND entity_name='ai_account' AND entity_key=$2 AND changes=$3::jsonb
AND actor_person_id IS NOT DISTINCT FROM $4::bigint`, v.Operation, strconv.Itoa(id), v.accountActivityFields, actorID(ctx)).Scan(&recorded)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil, fault{409, "日志提交内容已变更，请重新打开登记"}
		}
	}
	if e != nil {
		return nil, e
	}
	return map[string]int64{"id": recorded}, tx.Commit(ctx)
}
