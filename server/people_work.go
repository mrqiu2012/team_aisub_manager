package main

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

func prepareOffboardWork(ctx context.Context, tx pgx.Tx, person int) error {
	_, e := tx.Exec(ctx, `WITH held AS (
 SELECT d.id,h.started_at FROM device_custody h JOIN device d ON d.id=h.device_id
 WHERE h.person_id=$1 AND h.ended_at IS NULL AND (d.retired_on IS NULL OR d.retired_on>`+teamTodaySQL+`)
), reported AS (
 SELECT DISTINCT h.id AS device_id,t.provider_id,lower(btrim(o.reported_login)) AS login
 FROM held h JOIN device_profile dp ON dp.device_id=h.id JOIN agent_install ai ON ai.profile_id=dp.id AND ai.revoked_at IS NULL
 JOIN endpoint ep ON ep.profile_id=dp.id JOIN tool t ON t.id=ep.tool_id
 JOIN LATERAL (SELECT result,reported_login,observed_at FROM login_observation
   WHERE install_id=ai.id AND endpoint_id=ep.id ORDER BY observed_at DESC,event_id DESC LIMIT 1) o ON true
 WHERE o.result='signed_in' AND o.observed_at>=h.started_at AND nullif(btrim(o.reported_login),'') IS NOT NULL
), detected AS (
 SELECT r.device_id,a.id AS account_id,EXISTS(SELECT FROM login_cleanup c JOIN work_item w ON w.id=c.work_id
  WHERE w.subject_person_id=$1 AND w.device_id=r.device_id AND w.state='open'
  AND c.provider_id=r.provider_id AND lower(btrim(c.login_label))=r.login) AS cleanup_open
 FROM reported r LEFT JOIN ai_account a
   ON a.provider_id=r.provider_id AND lower(btrim(a.login_label))=r.login AND a.retired_at IS NULL
), related AS (
 SELECT a.id,a.ownership,EXISTS(SELECT FROM account_grant g WHERE g.account_id=a.id AND g.person_id=$1 AND g.ended_at IS NULL) AS assigned,a.use_mode,
   coalesce(a.use_mode='shared_login',false) OR EXISTS(SELECT FROM person p WHERE p.id<>$1 AND `+activeEmployee+` AND (
       EXISTS(SELECT FROM v_account_access_people m WHERE m.account_id=a.id AND m.person_id=p.id)
       OR EXISTS(SELECT FROM v_account_people m WHERE m.account_id=a.id AND m.person_id=p.id))) AS shared_login
 FROM ai_account a WHERE a.retired_at IS NULL AND (EXISTS(SELECT 1 FROM v_account_people p WHERE p.person_id=$1 AND p.account_id=a.id)
   OR EXISTS(SELECT 1 FROM detected d WHERE d.account_id=a.id))
), actions(kind,device_id,account_id,subscription_id) AS (
 SELECT 'handover',h.id,NULL::bigint,NULL::bigint FROM held h
 UNION SELECT 'logout',device_id,account_id,NULL FROM detected WHERE account_id IS NOT NULL AND NOT cleanup_open
 UNION SELECT 'review',device_id,NULL,NULL FROM detected WHERE account_id IS NULL AND NOT cleanup_open
 UNION SELECT 'rotate',NULL,id,NULL FROM related WHERE shared_login
 UNION SELECT 'handover',NULL,id,NULL FROM related WHERE assigned AND ownership='company'
 UNION SELECT 'release',NULL,id,NULL FROM related WHERE (assigned AND ownership='personal') OR (use_mode='team_seats' AND NOT shared_login)
 UNION SELECT 'review',NULL,id,NULL FROM related WHERE NOT shared_login
   AND use_mode IS DISTINCT FROM 'team_seats' AND (NOT assigned OR ownership='unknown')
 UNION SELECT 'review',NULL,NULL,t.subscription_id FROM subscription_term t JOIN subscription s ON s.id=t.subscription_id
 WHERE t.valid_to IS NULL AND t.payer_person_id=$1 AND t.funding='employee_reimbursed'
 AND (s.auto_renew IS TRUE OR s.service_ends_on IS NULL OR s.service_ends_on>=`+teamTodaySQL+`)
), created AS (
 INSERT INTO work_item(kind,subject_person_id,device_id,account_id,subscription_id,assigned_to,state,dedup_key)
 SELECT kind,$1,device_id,account_id,subscription_id,$2,'open',
   concat_ws(':','people-check:offboard',$1::bigint,kind,coalesce(device_id,0),coalesce(account_id,0),coalesce(subscription_id,0)) FROM actions
 ON CONFLICT(dedup_key) DO NOTHING RETURNING kind,account_id
)
INSERT INTO audit_event(action,entity_name,entity_key,actor_person_id,changes)
SELECT 'bootstrap_admin.record_account_activity','ai_account',account_id::text,$2,
 jsonb_build_object('kind','password_pending','occurredAt',clock_timestamp()) FROM created WHERE kind='rotate'`, person, actorID(ctx))
	return e
}

func (s service) prepareChecklist(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var departed bool
	e = tx.QueryRow(ctx, `SELECT coalesce(left_on<=`+teamTodaySQL+`,false) FROM person WHERE id=$1 FOR UPDATE`, id).Scan(&departed)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{404, "人员不存在"}
	}
	if e != nil {
		return nil, e
	}
	if departed {
		if e = prepareOffboardWork(ctx, tx, id); e != nil {
			return nil, e
		}
	}
	return map[string]bool{"ok": true}, tx.Commit(ctx)
}

func (s service) checklist(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	return readObjects(r.Context(), s.db, `SELECT w.id,w.kind,w.state,w.receiver_id AS "receiverId",receiver.display_name AS receiver,
 handler.display_name AS assignee,w.closed_at AS "closedAt",d.id AS "deviceId",d.label AS device,
 a.login_label AS account,p.name AS provider,t.name AS tool,sub.id AS "subscriptionId",sub.label AS subscription,w.onboarding_plan AS plan
FROM work_item w LEFT JOIN person receiver ON receiver.id=w.receiver_id LEFT JOIN person handler ON handler.id=w.assigned_to
LEFT JOIN device d ON d.id=w.device_id LEFT JOIN ai_account a ON a.id=w.account_id LEFT JOIN provider p ON p.id=a.provider_id
LEFT JOIN tool t ON t.id=w.tool_id LEFT JOIN subscription sub ON sub.id=w.subscription_id
WHERE w.subject_person_id=$1 AND w.dedup_key LIKE 'people-check:%'
ORDER BY w.closed_at IS NOT NULL,(w.kind='onboard'),w.id`, id)
}

func (s service) recordChecklist(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	workID, e := strconv.Atoi(r.PathValue("work"))
	if e != nil || workID <= 0 {
		return nil, bad("清单编号无效")
	}
	var v struct {
		State      string
		ReceiverID int
	}
	if e = input(r, &v); e != nil {
		return nil, e
	}
	if v.ReceiverID < 0 || (v.State != "done" && v.State != "in_progress" && v.State != "cancelled") {
		return nil, bad("请选择有效的处理状态")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var kind, state string
	var account, receiver int
	e = tx.QueryRow(ctx, `SELECT kind,state,coalesce(account_id,0),coalesce(receiver_id,0) FROM work_item
WHERE id=$1 AND subject_person_id=$2 AND dedup_key LIKE 'people-check:%' FOR UPDATE`, workID, id).Scan(&kind, &state, &account, &receiver)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{404, "清单不存在"}
	}
	if e != nil {
		return nil, e
	}
	if state == "done" || state == "cancelled" {
		if state == v.State && receiver == v.ReceiverID {
			return map[string]bool{"ok": true}, tx.Commit(ctx)
		}
		return nil, fault{409, "事项已经结案，请刷新"}
	}
	if kind == "handover" && v.State == "done" && v.ReceiverID == 0 {
		return nil, bad("请填写接手人员")
	}
	if kind == "rotate" && v.ReceiverID != 0 {
		return nil, bad("密码处理由管理员登记")
	}
	if v.ReceiverID != 0 {
		var active bool
		e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM person WHERE id=$1 AND id<>$2 AND (left_on IS NULL OR left_on>`+teamTodaySQL+`))`, v.ReceiverID, id).Scan(&active)
		if e != nil {
			return nil, e
		}
		if !active {
			return nil, bad("请选择其他在职人员接手")
		}
	}
	if kind == "handover" && account > 0 && v.State == "done" {
		var locked int
		if e = tx.QueryRow(ctx, "SELECT id FROM ai_account WHERE id=$1 AND retired_at IS NULL FOR UPDATE", account).Scan(&locked); e != nil {
			if errors.Is(e, pgx.ErrNoRows) {
				return nil, bad("账号已停用，请核对交接结果")
			}
			return nil, e
		}
		var next []int
		if e = tx.QueryRow(ctx, `SELECT ARRAY(SELECT person_id FROM account_grant WHERE account_id=$1 AND ended_at IS NULL AND person_id<>$2 UNION SELECT $3::bigint ORDER BY 1)`, account, id, v.ReceiverID).Scan(&next); e != nil {
			return nil, e
		}
		if e = replaceAccountGrants(ctx, tx, account, next, []int{id}); e != nil {
			return nil, e
		}
	}
	if e = saveChecklistResult(ctx, tx, workID, account, kind, v.State, v.ReceiverID); e != nil {
		return nil, e
	}
	return map[string]bool{"ok": true}, tx.Commit(ctx)
}

// Both administrative views close the same checklist row and write the same audit events.
func saveChecklistResult(ctx context.Context, tx pgx.Tx, workID, account int, kind, state string, receiver int) error {
	if _, e := tx.Exec(ctx, `UPDATE work_item SET state=$2,receiver_id=nullif($3::bigint,0),
 assigned_to=CASE WHEN kind IN ('rotate','onboard') THEN $4 ELSE coalesce($4,assigned_to) END,
 closed_at=CASE WHEN $2 IN ('done','cancelled') THEN now() END WHERE id=$1`, workID, state, receiver, actorID(ctx)); e != nil {
		return e
	}
	if e := auditChange(ctx, tx, "admin.record_people_check", "work_item", workID, map[string]any{
		"State": state, "ReceiverID": receiver,
	}); e != nil {
		return e
	}
	if kind == "rotate" && state != "in_progress" && account > 0 {
		event := "password_updated"
		if state == "cancelled" {
			event = "password_retained"
		}
		return auditAccount(ctx, tx, "bootstrap_admin.record_account_activity", account,
			accountActivityFields{Kind: event, OccurredAt: time.Now()})
	}
	return nil
}
