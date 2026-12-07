package main

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// Billing checks use the current term. Account inactivity uses collected daily totals.
const taskChecks = `WITH contracts AS (
 SELECT s.*,t.id AS term_id,t.valid_from,t.plan_label,t.access_mode,t.seat_capacity,
        t.price,t.currency,t.funding,t.payer_person_id
 FROM subscription s JOIN subscription_term t ON t.subscription_id=s.id
 WHERE t.valid_from <= $1::date AND (t.valid_to IS NULL OR t.valid_to > $1::date)
), paid AS (
 SELECT * FROM contracts WHERE price>0 AND funding IN ('company','employee_reimbursed')
), current_paid AS (
 SELECT * FROM paid WHERE service_ends_on IS NULL OR service_ends_on >= $1::date
), seats AS (
 SELECT c.id AS subscription_id,a.seat_no,a.account_id,a.reserved_for,a.starts_at
 FROM paid c JOIN seat_assignment a ON a.subscription_id=c.id
 LEFT JOIN ai_account ac ON ac.id=a.account_id
 WHERE a.starts_at<=now() AND (a.ends_at IS NULL OR a.ends_at>now())
   AND ac.retired_at IS NULL
), posted_terms AS (
 SELECT t.subscription_id,t.id AS term_id,t.seat_capacity,t.currency,sum(-w.delta) AS spent,max(w.id) AS last_payment,
        greatest(now(),min(c.service_from)::timestamp AT TIME ZONE 'Asia/Shanghai') AS seat_at
 FROM v_wallet_entry w JOIN charge c ON c.id=w.charge_id JOIN subscription_term t ON t.id=c.term_id
 JOIN subscription s ON s.id=t.subscription_id
 WHERE w.delta<0 AND w.booked_on<=$1::date AND c.service_to>$1::date
   AND (t.valid_to IS NULL OR t.valid_to>$1::date)
   AND (s.service_ends_on IS NULL OR s.service_ends_on>$1::date)
 GROUP BY t.subscription_id,t.id,t.seat_capacity,t.currency
), vacant AS (
 SELECT p.*,p.seat_capacity-count(DISTINCT seat.seat_no) FILTER (
   WHERE (seat.ends_at IS NULL OR seat.ends_at>p.seat_at)
     AND (seat.reserved_for IS NOT NULL OR (a.id IS NOT NULL AND a.retired_at IS NULL))
 ) AS empty_seats,max(seat.id) AS last_assignment
 FROM posted_terms p LEFT JOIN seat_assignment seat ON seat.subscription_id=p.subscription_id
   AND seat.seat_no<=p.seat_capacity AND seat.starts_at<=p.seat_at
 LEFT JOIN ai_account a ON a.id=seat.account_id
 GROUP BY p.subscription_id,p.term_id,p.seat_capacity,p.currency,p.spent,p.last_payment,p.seat_at
), recent_use AS (
 SELECT DISTINCT ac.id AS account_id,custody.person_id
 FROM login_observation o JOIN endpoint e ON e.id=o.endpoint_id
 JOIN tool t ON t.id=e.tool_id JOIN device_profile d ON d.id=e.profile_id
 JOIN ai_account ac ON ac.provider_id=t.provider_id AND ac.retired_at IS NULL
   AND (o.account_id=ac.id OR (o.account_id IS NULL AND lower(btrim(o.reported_login))=lower(btrim(ac.login_label))))
 LEFT JOIN device_custody custody ON custody.device_id=d.device_id
   AND tstzrange(custody.started_at,custody.ended_at,'[)') @> o.observed_at
 WHERE o.result='signed_in' AND o.observed_at>=($1::date-30)::timestamp AT TIME ZONE 'Asia/Shanghai'
 UNION
 SELECT u.account_id,u.person_id FROM token_record r JOIN account_use u ON u.id=r.account_use_id
 WHERE r.observed_at>=($1::date-30)::timestamp AT TIME ZONE 'Asia/Shanghai'
 UNION
 SELECT u.account_id,u.person_id FROM account_use u
 WHERE u.confirmed_at>=($1::date-30)::timestamp AT TIME ZONE 'Asia/Shanghai'
), users AS (
 SELECT a.subscription_id,a.reserved_for AS person_id FROM seats a WHERE a.reserved_for IS NOT NULL
 UNION SELECT a.subscription_id,p.person_id FROM seats a JOIN v_account_people p ON p.account_id=a.account_id
 UNION SELECT a.subscription_id,u.person_id FROM seats a JOIN recent_use u ON u.account_id=a.account_id WHERE u.person_id IS NOT NULL
 UNION SELECT c.id,c.payer_person_id FROM current_paid c
   WHERE c.funding='employee_reimbursed' AND c.access_mode='individual' AND c.payer_person_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM seats a WHERE a.subscription_id=c.id)
), recent_token_days AS (
 SELECT account_id,usage_day,token_count,complete AS known
 FROM account_daily_token WHERE usage_day BETWEEN $1::date-3 AND $1::date
 UNION ALL
 SELECT account_id,usage_day,token_count,finalized AS known
 FROM openai_account_daily_token WHERE usage_day BETWEEN $1::date-3 AND $1::date
), quiet_accounts AS (
 SELECT account_id FROM recent_token_days
 GROUP BY account_id
 HAVING count(DISTINCT usage_day) FILTER (WHERE usage_day<$1::date AND known AND token_count=0)=3
   AND NOT bool_or(coalesce(token_count,0)>0)
), idle AS (
 SELECT a.id,a.login_label,p.name AS provider,
        greatest(
          (SELECT max(usage_day) FROM account_daily_token WHERE account_id=a.id AND token_count>0 AND usage_day<=$1::date),
          (SELECT max(usage_day) FROM openai_account_daily_token WHERE account_id=a.id AND token_count>0 AND usage_day<=$1::date)
        ) AS last_used
 FROM quiet_accounts q JOIN ai_account a ON a.id=q.account_id AND a.retired_at IS NULL
 JOIN provider p ON p.id=a.provider_id
), pairs AS (
 SELECT a.id,b.id AS related,a.service_ends_on,b.service_ends_on AS other_end,members.ids,
  CASE WHEN flags.same_account
       THEN '同一个账号同时关联两份有效订阅'
       WHEN members.people IS NOT NULL THEN '同一服务商下存在权益可能重叠的订阅，涉及 ' || members.people
       ELSE '同一服务商、套餐、购买日及金额均相同，两份订阅均未分配席位' END AS reason
 FROM current_paid a JOIN current_paid b ON a.provider_id=b.provider_id AND a.id<b.id
 CROSS JOIN LATERAL (
  SELECT EXISTS(SELECT 1 FROM term_tool x JOIN term_tool y USING(tool_id)
                WHERE x.term_id=a.term_id AND y.term_id=b.term_id) AS same_tool,
         EXISTS(SELECT 1 FROM seats aa JOIN seats bb USING(account_id)
                WHERE aa.subscription_id=a.id AND bb.subscription_id=b.id) AS same_account
 ) flags
 LEFT JOIN LATERAL (
  SELECT string_agg(p.display_name,'、' ORDER BY p.id) AS people,string_agg(p.id::text,',' ORDER BY p.id) AS ids
  FROM users ua JOIN users ub USING(person_id) JOIN person p ON p.id=ua.person_id
  WHERE ua.subscription_id=a.id AND ub.subscription_id=b.id AND (p.left_on IS NULL OR p.left_on>$1::date)
    AND (flags.same_tool OR lower(btrim(a.plan_label))=lower(btrim(b.plan_label))
      OR (a.funding='employee_reimbursed' AND b.access_mode='team_seats')
      OR (b.funding='employee_reimbursed' AND a.access_mode='team_seats'))
 ) members ON true
 WHERE members.people IS NOT NULL
    OR flags.same_account
    OR (a.purchased_on=b.purchased_on AND a.price=b.price AND a.currency=b.currency AND flags.same_tool
        AND lower(btrim(a.plan_label))=lower(btrim(b.plan_label))
        AND NOT EXISTS (SELECT 1 FROM seats x WHERE x.subscription_id IN (a.id,b.id)))
), last_seat_holder AS (
 SELECT DISTINCT ON (a.subscription_id,a.seat_no) a.subscription_id,a.account_id,a.reserved_for
 FROM paid c JOIN seat_assignment a ON a.subscription_id=c.id
 WHERE a.starts_at<=now()
 ORDER BY a.subscription_id,a.seat_no,a.starts_at DESC,a.id DESC
), responsibility AS (
 SELECT id AS subscription_id,payer_person_id AS person_id FROM paid WHERE payer_person_id IS NOT NULL
 UNION SELECT a.subscription_id,g.person_id FROM last_seat_holder a JOIN account_grant g ON g.account_id=a.account_id AND g.ended_at IS NULL
 UNION SELECT a.subscription_id,a.reserved_for FROM last_seat_holder a WHERE a.reserved_for IS NOT NULL
 UNION SELECT u.subscription_id,u.person_id FROM users u JOIN paid c ON c.id=u.subscription_id WHERE c.access_mode='individual'
), departed AS (
 SELECT c.id,c.service_ends_on,c.auto_renew,p.id AS person_id,p.display_name,p.left_on,
        (SELECT max(v.paid_on) FROM v_company_payment v WHERE v.subscription_id=c.id AND v.amount>0 AND v.paid_on>p.left_on) AS charged
 FROM responsibility a JOIN paid c ON c.id=a.subscription_id JOIN person p ON p.id=a.person_id
 WHERE p.left_on <= $1::date
), signals(kind,id,related,reason,revision) AS (
 SELECT 'expiry',s.id,NULL::bigint,
        CASE WHEN s.service_ends_on=$1::date THEN '今天到期' ELSE '还有 ' || (s.service_ends_on-$1::date) || ' 天到期' END,
        s.service_ends_on::text
 FROM subscription s WHERE s.service_ends_on BETWEEN $1::date AND $1::date+3
 UNION ALL
 SELECT 'idle',v.subscription_id,NULL,
        format('已实付 %s %s，%s 个席位中有 %s 个未分配',v.currency,trim_scale(v.spent),v.seat_capacity,v.empty_seats),
        concat_ws('/','seat',v.term_id,v.last_payment,v.last_assignment,v.empty_seats)
 FROM vacant v WHERE v.empty_seats>0
 UNION ALL
 SELECT 'duplicate',p.id,p.related,p.reason,concat_ws('/',p.related,p.service_ends_on,p.other_end,p.ids)
 FROM pairs p
 UNION ALL
 SELECT 'offboard',d.id,NULL,
        d.display_name || ' 已离职。' || CASE WHEN d.charged IS NOT NULL THEN '账本记录离职后仍有支出，最近一笔 ' || d.charged
          WHEN d.auto_renew IS TRUE THEN '台账登记为自动续费，请核对服务商账单'
          ELSE '自动续费状态待确认，请核对服务商账单' END,
        concat_ws('/',d.person_id,d.left_on,d.charged,d.service_ends_on,coalesce(d.auto_renew::text,'unknown'))
 FROM departed d WHERE d.charged IS NOT NULL OR d.auto_renew IS TRUE
    OR (d.auto_renew IS NULL AND (d.service_ends_on IS NULL OR d.service_ends_on >= $1::date))
)
SELECT 'subscription-check:'||v.kind||':'||md5(v.id::text||'/'||v.revision) AS key,
 v.kind,v.id AS "subscriptionId",s.label,p.name AS provider,s.service_ends_on::text AS expiry,
 v.related AS "relatedId",other.label AS "relatedLabel",v.reason,NULL::bigint AS "accountId",NULL::text AS "detectedPlan"
FROM signals v JOIN subscription s ON s.id=v.id JOIN provider p ON p.id=s.provider_id
LEFT JOIN subscription other ON other.id=v.related
UNION ALL
SELECT 'account-check:idle:'||md5(concat_ws('/',i.id,i.last_used)),'idle',NULL,i.login_label,i.provider,NULL,
 NULL,NULL,'近 3 个完整自然日的 Token 用量为 0',i.id,NULL
FROM idle i`

// First select the current observation on each live endpoint, including sign-outs.
const missingSubscriptionTasks = `WITH latest AS (
 SELECT t.provider_id,o.*
 FROM agent_install i JOIN device_profile dp ON dp.id=i.profile_id JOIN device d ON d.id=dp.device_id
 JOIN endpoint ep ON ep.profile_id=i.profile_id JOIN tool t ON t.id=ep.tool_id
 CROSS JOIN LATERAL (
   SELECT result,reported_login,detected_plan,observed_at,event_id FROM login_observation
   WHERE install_id=i.id AND endpoint_id=ep.id ORDER BY observed_at DESC,event_id DESC LIMIT 1
 ) o
 WHERE i.revoked_at IS NULL AND (d.retired_on IS NULL OR d.retired_on>$1::date)
), identities AS (
 SELECT DISTINCT ON (provider_id,lower(btrim(reported_login))) provider_id,p.name AS provider,btrim(reported_login) AS login,plan.name AS plan_name
 FROM latest o JOIN provider p ON p.id=o.provider_id
 CROSS JOIN LATERAL (VALUES ((($2::jsonb)->p.code) ->> ` + detectedPlanKeySQL + `)) plan(name)
 WHERE result='signed_in' AND nullif(btrim(reported_login),'') IS NOT NULL
   AND plan.name IS NOT NULL
 ORDER BY provider_id,lower(btrim(reported_login)),observed_at DESC,event_id DESC
)
SELECT 'subscription-check:missing_subscription:'||md5(i.provider_id::text||'/'||lower(i.login)) AS key,
 'missing_subscription' AS kind,NULL::bigint AS "subscriptionId",coalesce(a.login_label,i.login) AS label,
 i.provider,NULL::text AS expiry,NULL::bigint AS "relatedId",NULL::text AS "relatedLabel",
 '检测到付费套餐 '||i.plan_name||'，尚未登记订阅' AS reason,a.id AS "accountId",i.plan_name AS "detectedPlan"
FROM identities i
LEFT JOIN LATERAL (
 SELECT id,login_label,retired_at FROM ai_account WHERE provider_id=i.provider_id AND lower(btrim(login_label))=lower(i.login)
 ORDER BY retired_at NULLS FIRST,id DESC LIMIT 1
) a ON true
WHERE a.retired_at IS NULL AND NOT EXISTS (SELECT FROM seat_assignment seat WHERE seat.account_id=a.id)`

// Record the reminder while the account still has no subscription. The caller
// attaches the subscription in this same transaction, so a failed save leaves the reminder open.
func completeMissingSubscription(ctx context.Context, tx pgx.Tx, accountID, subscriptionID int) error {
	_, err := tx.Exec(ctx, `WITH missing AS (`+missingSubscriptionTasks+`)
INSERT INTO work_item(kind, account_id, subscription_id, assigned_to, state, dedup_key, closed_at, resolution)
SELECT 'review', "accountId", $4, $5, 'done', key, statement_timestamp(), '补录订阅后自动完成'
FROM missing WHERE "accountId"=$3
ON CONFLICT (dedup_key) DO NOTHING`, teamToday(), paidDetectionLabels, accountID, subscriptionID, actorID(ctx))
	return err
}

func (s service) tasks(r *http.Request) (any, error) {
	return readObjects(r.Context(), s.db, `WITH missing AS (`+missingSubscriptionTasks+`), candidates AS (`+taskChecks+` UNION ALL SELECT * FROM missing)
SELECT c.*,NULL::text AS state,NULL::text AS note,NULL::timestamptz AS "closedAt",NULL::bigint AS "deviceId",NULL::text AS device,NULL::text AS assignee,
 NULL::bigint AS "personId",NULL::text AS person
FROM candidates c WHERE NOT EXISTS (SELECT 1 FROM work_item w WHERE w.dedup_key=c.key)
UNION ALL
SELECT w.dedup_key,CASE split_part(w.dedup_key,':',2) WHEN 'vacant' THEN 'idle' ELSE split_part(w.dedup_key,':',2) END,
       s.id,coalesce(a.login_label,s.label),p.name,s.service_ends_on::text,
       c."relatedId",c."relatedLabel",c.reason,a.id,NULL,w.state,w.resolution,w.closed_at,NULL,NULL,NULL,NULL,NULL
FROM work_item w LEFT JOIN subscription s ON s.id=w.subscription_id
LEFT JOIN ai_account a ON a.id=w.account_id JOIN provider p ON p.id=coalesce(a.provider_id,s.provider_id)
LEFT JOIN candidates c ON c.key=w.dedup_key
WHERE (w.dedup_key LIKE 'subscription-check:%' OR w.dedup_key LIKE 'account-check:idle:%') AND w.closed_at IS NOT NULL
UNION ALL
SELECT w.dedup_key,'cleanup',NULL,c.login_label,p.name,NULL,NULL,NULL,
 concat_ws(' · ',c.reason,'原使用人 '||old.display_name,'新领用人 '||receiver.display_name),NULL,NULL,
 nullif(w.state,'open'),w.resolution,w.closed_at,d.id,d.label,coalesce(handler.display_name,'管理员'),old.id,old.display_name
FROM login_cleanup c JOIN work_item w ON w.id=c.work_id JOIN provider p ON p.id=c.provider_id
JOIN device d ON d.id=w.device_id LEFT JOIN person old ON old.id=w.subject_person_id
LEFT JOIN person receiver ON receiver.id=w.receiver_id LEFT JOIN person handler ON handler.id=w.assigned_to
WHERE c.offboard_person_id IS NULL
UNION ALL
SELECT 'offboard-logout:'||w.id,'offboard_logout',NULL,c.login_label,p.name,NULL,NULL,NULL,
 CASE WHEN c.logout_request_id IS NULL THEN '未能安排自动退出'
      WHEN 'failed'=ANY(logout.statuses) THEN '自动退出失败'
      WHEN 'manual_required'=ANY(logout.statuses) THEN '存在需要手动退出的登录入口'
      WHEN 'unverified'=ANY(logout.statuses) THEN '自动退出结果未能核验'
      WHEN 'expired'=ANY(logout.statuses) THEN '自动退出请求已超时'
      WHEN 'custody_changed'=ANY(logout.statuses) THEN '设备领用已变更，请核对原账号'
      WHEN 'device_inactive'=ANY(logout.statuses) THEN '设备已停用，请核对原账号'
      WHEN 'account_changed'=ANY(logout.statuses) THEN '检测到账号变化，请核对原账号'
      ELSE '未能核验所有登录入口已退出' END,
 w.account_id,NULL,nullif(w.state,'open'),w.resolution,w.closed_at,d.id,d.label,
 CASE WHEN w.closed_at IS NOT NULL THEN coalesce(handler.display_name,'管理员') END,employee.id,employee.display_name
FROM login_cleanup c JOIN work_item w ON w.id=c.work_id JOIN provider p ON p.id=c.provider_id
JOIN device d ON d.id=w.device_id JOIN person employee ON employee.id=c.offboard_person_id
LEFT JOIN person handler ON handler.id=w.assigned_to
`+offboardLogoutProgress+`
WHERE w.closed_at IS NOT NULL OR `+offboardLogoutManual+`
UNION ALL
SELECT w.dedup_key,'rotate',NULL,a.login_label,p.name,NULL,NULL,NULL,
 employee.display_name || ' 已离职，请核对共用账号是否需要改密',a.id,NULL,
 CASE WHEN w.closed_at IS NOT NULL THEN w.state END,NULL,w.closed_at,NULL,NULL,
 CASE WHEN w.closed_at IS NOT NULL THEN coalesce(handler.display_name,'管理员') END,employee.id,employee.display_name
FROM work_item w JOIN ai_account a ON a.id=w.account_id JOIN provider p ON p.id=a.provider_id
JOIN person employee ON employee.id=w.subject_person_id LEFT JOIN person handler ON handler.id=w.assigned_to
WHERE w.kind='rotate' AND w.dedup_key LIKE 'people-check:offboard:%' AND employee.left_on<=$1::date
UNION ALL
SELECT w.dedup_key,'onboard',w.subscription_id,w.onboarding_plan,p.name,NULL,NULL,a.login_label,
 '新员工默认开通项',w.account_id,NULL,CASE WHEN w.closed_at IS NOT NULL THEN w.state END,w.resolution,w.closed_at,NULL,NULL,
 CASE WHEN w.closed_at IS NOT NULL THEN coalesce(handler.display_name,CASE WHEN w.account_id IS NULL THEN '管理员' END) END,
 employee.id,employee.display_name
FROM work_item w JOIN person employee ON employee.id=w.subject_person_id JOIN tool t ON t.id=w.tool_id
JOIN provider p ON p.id=t.provider_id LEFT JOIN person handler ON handler.id=w.assigned_to
LEFT JOIN ai_account a ON a.id=w.account_id
WHERE w.kind='onboard' AND w.onboarding_plan IS NOT NULL
ORDER BY "closedAt" DESC NULLS FIRST,expiry NULLS LAST,kind,label,key`, teamToday(), paidDetectionLabels)
}

var reviewTaskKey = regexp.MustCompile(`^(subscription-check:(expiry|idle|vacant|duplicate|offboard)|account-check:idle):[0-9a-f]{32}$`)
var rotationTaskKey = regexp.MustCompile(`^people-check:offboard:[1-9][0-9]*:rotate:0:[1-9][0-9]*:0$`)
var onboardingTaskKey = regexp.MustCompile(`^people-check:onboard:[1-9][0-9]*:[1-9][0-9]*$`)

func (s service) resolveTask(r *http.Request) (any, error) {
	var v struct {
		Key, State, Note string
		ConfirmedLogout  bool
	}
	if e := input(r, &v); e != nil {
		return nil, e
	}
	v.Note = strings.TrimSpace(v.Note)
	if suffix, ok := strings.CutPrefix(v.Key, "offboard-logout:"); ok {
		id, e := strconv.Atoi(suffix)
		if e != nil || id <= 0 || v.State != "done" || !v.ConfirmedLogout || v.Note != "" {
			return nil, bad("请在核对设备上的账号已退出后确认")
		}
		ctx := r.Context()
		tx, e := s.db.Begin(ctx)
		if e != nil {
			return nil, e
		}
		defer tx.Rollback(ctx)
		operationFor(ctx).target = "待办 #" + strconv.Itoa(id)
		if e = resolveOffboardLogout(ctx, tx, id); e != nil {
			return nil, e
		}
		return map[string]bool{"ok": true}, tx.Commit(ctx)
	}
	cleanup := cleanupKey(v.Key)
	rotate := rotationTaskKey.MatchString(v.Key)
	onboard := onboardingTaskKey.MatchString(v.Key)
	checklist := rotate || onboard
	if !cleanup && !checklist && !reviewTaskKey.MatchString(v.Key) {
		return nil, bad("待办事项无效")
	}
	if v.State != "done" && (cleanup || v.State != "cancelled") {
		return nil, bad("请选择处理结果")
	}
	if checklist && v.Note != "" {
		return nil, bad("该待办只登记处理结果")
	}
	if !checklist && (v.Note == "" || strings.ContainsAny(v.Note, "\x00\r\n") || utf8.RuneCountInString(v.Note) > 300) {
		return nil, bad("请选择处理结果并填写处理说明")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	if checklist {
		var id, account int
		var kind, state string
		e = tx.QueryRow(ctx, `SELECT w.id,coalesce(w.account_id,0),w.kind,w.state FROM work_item w
JOIN person p ON p.id=w.subject_person_id
WHERE w.dedup_key=$1 AND ((w.kind='rotate' AND w.account_id IS NOT NULL AND p.left_on<=$2::date)
   OR (w.kind='onboard' AND w.onboarding_plan IS NOT NULL)) FOR UPDATE OF w`,
			v.Key, teamToday()).Scan(&id, &account, &kind, &state)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil, fault{404, "待办事项不存在"}
		}
		if e != nil {
			return nil, e
		}
		operationFor(ctx).target = "待办 #" + strconv.Itoa(id)
		if state == "open" || state == "in_progress" {
			if e = saveChecklistResult(ctx, tx, id, account, kind, v.State, 0); e != nil {
				return nil, e
			}
		} else if state != v.State {
			return nil, fault{409, "待办已处理，请刷新后核对"}
		}
		return map[string]bool{"ok": true}, tx.Commit(ctx)
	}
	if cleanup {
		id, err := resolveLoginCleanup(ctx, tx, v.Key, v.Note)
		if err != nil {
			return nil, err
		}
		operationFor(ctx).target = "待办 #" + strconv.Itoa(id)
		if err = auditChange(ctx, tx, "admin.resolve_login_cleanup", "work_item", id, v); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, tx.Commit(ctx)
	}
	var id int
	e = tx.QueryRow(ctx, `WITH candidates AS (`+taskChecks+`)
INSERT INTO work_item(kind,subscription_id,account_id,state,resolution,closed_at,dedup_key)
SELECT CASE c.kind WHEN 'expiry' THEN 'renew' ELSE 'review' END,c."subscriptionId",c."accountId",$3,$4,now(),c.key
FROM candidates c WHERE c.key=$2 ON CONFLICT(dedup_key) DO NOTHING RETURNING id`, teamToday(), v.Key, v.State, v.Note).Scan(&id)
	if errors.Is(e, pgx.ErrNoRows) {
		var same bool
		if e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM work_item WHERE dedup_key=$1 AND state=$2 AND resolution=$3)`, v.Key, v.State, v.Note).Scan(&same); e != nil {
			return nil, e
		}
		if !same {
			return nil, fault{409, "待办已变化或已处理，请刷新后核对"}
		}
		return map[string]bool{"ok": true}, tx.Commit(ctx)
	}
	if e != nil {
		return nil, e
	}
	operationFor(ctx).target = "待办 #" + strconv.Itoa(id)
	if e = auditChange(ctx, tx, "bootstrap_admin.resolve_subscription_task", "work_item", id, v); e != nil {
		return nil, e
	}
	return map[string]bool{"ok": true}, tx.Commit(ctx)
}
