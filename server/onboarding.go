package main

import (
	"context"
	"log"
	"net/http"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

type onboardingProduct struct {
	ToolID       int      `json:"toolId" db:"tool_id"`
	Provider     string   `json:"provider"`
	Product      string   `json:"product"`
	Plan         *string  `json:"plan"`
	ProviderCode string   `json:"-" db:"provider_code"`
	Plans        []string `json:"plans" db:"-"`
}

func readOnboardingDefaults(ctx context.Context, db interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}) ([]onboardingProduct, error) {
	rows, e := db.Query(ctx, `SELECT t.id AS tool_id,p.name AS provider,t.name AS product,p.code AS provider_code,d.plan_label AS plan
FROM (VALUES ('openai','chatgpt',1),('anthropic','claude_chat',2),('google','gemini',3),('cursor','cursor',4)) choices(provider,product,position)
JOIN provider p ON p.code=choices.provider JOIN tool t ON t.provider_id=p.id AND t.code=choices.product
LEFT JOIN onboarding_account_default d ON d.tool_id=t.id ORDER BY choices.position`)
	if e != nil {
		return nil, e
	}
	products, e := pgx.CollectRows(rows, pgx.RowToStructByName[onboardingProduct])
	if e != nil {
		return nil, e
	}
	for i := range products {
		product := &products[i]
		product.Plans = []string{}
		for _, plan := range officialSubscriptionPlans[product.ProviderCode] {
			if !plan.Legacy {
				product.Plans = append(product.Plans, plan.Name)
			}
		}
	}
	return products, nil
}

func (s service) onboardingDefaults(r *http.Request) (any, error) {
	return readOnboardingDefaults(r.Context(), s.db)
}

func (s service) saveOnboardingDefaults(r *http.Request) (any, error) {
	var defaults []struct {
		ToolID int    `json:"toolId"`
		Plan   string `json:"plan"`
	}
	if e := input(r, &defaults); e != nil {
		return nil, e
	}
	if defaults == nil {
		return nil, bad("请提交默认开通项")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	// Serialize replacements. New employee checklists read one committed configuration.
	if _, e = tx.Exec(ctx, `LOCK TABLE onboarding_account_default IN SHARE ROW EXCLUSIVE MODE`); e != nil {
		return nil, e
	}
	products, e := readOnboardingDefaults(ctx, tx)
	if e != nil {
		return nil, e
	}
	plans := make(map[int][]string, len(products))
	for _, product := range products {
		plans[product.ToolID] = product.Plans
	}
	selected := make(map[int]string, len(defaults))
	for _, item := range defaults {
		if _, duplicate := selected[item.ToolID]; duplicate || !slices.Contains(plans[item.ToolID], item.Plan) {
			return nil, bad("每个产品请选择一个当前官方套餐")
		}
		selected[item.ToolID] = item.Plan
	}
	unchanged := true
	for _, product := range products {
		current := ""
		if product.Plan != nil {
			current = *product.Plan
		}
		if current != selected[product.ToolID] {
			unchanged = false
			break
		}
	}
	if unchanged {
		return map[string]bool{"ok": true}, tx.Commit(ctx)
	}
	if _, e = tx.Exec(ctx, `DELETE FROM onboarding_account_default`); e != nil {
		return nil, e
	}
	for _, item := range defaults {
		if _, e = tx.Exec(ctx, `INSERT INTO onboarding_account_default(tool_id,plan_label) VALUES($1,$2)`, item.ToolID, item.Plan); e != nil {
			return nil, e
		}
	}
	if e = auditChange(ctx, tx, "admin.save_onboarding_defaults", "onboarding_account_default", 0, defaults); e != nil {
		return nil, e
	}
	return map[string]bool{"ok": true}, tx.Commit(ctx)
}

func prepareOnboardingWork(ctx context.Context, tx pgx.Tx, person int) error {
	_, e := tx.Exec(ctx, `INSERT INTO work_item(kind,subject_person_id,tool_id,assigned_to,state,dedup_key,onboarding_plan)
SELECT 'onboard',$1,d.tool_id,$2,'open','people-check:onboard:'||$1::bigint||':'||d.tool_id,d.plan_label
FROM onboarding_account_default d ORDER BY d.tool_id
ON CONFLICT(dedup_key) DO NOTHING`, person, actorID(ctx))
	return e
}

func completeOnboardingWork(ctx context.Context, db interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}, account, subscription int) error {
	_, e := db.Exec(ctx, `WITH eligible AS MATERIALIZED (
 SELECT w.id,a.id AS account_id,s.id AS subscription_id,a.login_label AS login
 FROM work_item w JOIN person p ON p.id=w.subject_person_id JOIN tool t ON t.id=w.tool_id
 JOIN v_assigned_account_people members ON members.person_id=w.subject_person_id
 JOIN ai_account a ON a.id=members.account_id AND a.provider_id=t.provider_id AND a.retired_at IS NULL
 JOIN seat_assignment seat ON seat.account_id=a.id
   AND tstzrange(seat.starts_at,seat.ends_at,'[)') @> statement_timestamp()
 JOIN subscription s ON s.id=seat.subscription_id AND s.provider_id=a.provider_id
   AND (s.service_ends_on IS NULL OR s.service_ends_on>=`+teamTodaySQL+`)
 JOIN subscription_term term ON term.subscription_id=s.id
   AND daterange(term.valid_from,term.valid_to,'[)') @> `+teamTodaySQL+`
   AND lower(btrim(term.plan_label))=lower(btrim(w.onboarding_plan))
 WHERE w.kind='onboard' AND w.onboarding_plan IS NOT NULL AND w.state IN ('open','in_progress')
   AND `+activeEmployee+` AND ($1::bigint=0 OR a.id=$1) AND ($2::bigint=0 OR s.id=$2)
 FOR KEY SHARE OF a,s SKIP LOCKED
), matched AS (
 SELECT DISTINCT ON (id) * FROM eligible ORDER BY id,account_id,subscription_id
), completed AS (
 UPDATE work_item w SET state='done',closed_at=statement_timestamp(),resolution='账号分配后自动完成',
   assigned_to=$3,account_id=m.account_id,subscription_id=m.subscription_id
 FROM matched m WHERE w.id=m.id AND w.state IN ('open','in_progress')
 RETURNING w.id,w.subject_person_id,w.onboarding_plan,m.account_id,m.subscription_id,m.login
)
INSERT INTO audit_event(action,entity_name,entity_key,actor_person_id,changes)
SELECT 'system.complete_onboarding_account','work_item',id::text,$3,
 jsonb_build_object('personId',subject_person_id,'plan',onboarding_plan,'accountId',account_id,'subscriptionId',subscription_id,'login',login)
FROM completed`, account, subscription, actorID(ctx))
	return e
}

func (s service) reconcileOnboardingWork() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		err := completeOnboardingWork(ctx, s.db, 0, 0)
		cancel()
		if err != nil {
			log.Printf("onboarding task reconciliation failed: %v", err)
		}
		<-ticker.C
	}
}
