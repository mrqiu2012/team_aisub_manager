package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

type purchaseInput struct {
	Plan, Price, Currency, Funding, PurchasedOn string
	Payer, Cycle, Seats                         int
	AutoRenew                                   *bool
}
type registration struct {
	Tool, RegisteredBy, CurrentUser           int
	Login, Method, Ownership, Mode            string
	Purchase                                  *purchaseInput
	ExistingSubscription, CurrentSubscription int
}

var amountPattern = regexp.MustCompile(`^[0-9]{1,12}(\.[0-9]{1,4})?$`)
var currencyPattern = regexp.MustCompile(`^[A-Z]{3}$`)

func validateRegistration(v registration) error {
	if !short(v.Login, 320) || v.Tool <= 0 || !slices.Contains([]string{"unknown", "personal", "company"}, v.Ownership) || !slices.Contains([]string{"individual", "team_seats", "shared_login"}, v.Mode) || len(v.Method) > 60 || v.ExistingSubscription < 0 {
		return bad("请核对账号标识、产品、归属和使用方式")
	}
	p := v.Purchase
	if p == nil {
		return nil
	}
	if v.ExistingSubscription != 0 || !short(p.Plan, 100) || (p.Price != "" || v.CurrentSubscription == 0) && !amountPattern.MatchString(p.Price) || !currencyPattern.MatchString(p.Currency) || p.Cycle < 1 || p.Cycle > 120 || p.Seats < 1 || p.Seats > 10000 || (v.Mode != "team_seats" && p.Seats != 1) {
		return bad("请核对套餐、金额、币种、席位和付款周期")
	}
	if !slices.Contains([]string{"company", "employee_reimbursed", "employee_self"}, p.Funding) || (p.Funding != "company" && p.Payer <= 0) {
		return bad("个人购买须选择付款员工及是否整笔报销")
	}
	if p.PurchasedOn != "" {
		if _, e := time.Parse("2006-01-02", p.PurchasedOn); e != nil {
			return bad("购买日期格式无效")
		}
	}
	return nil
}

func readObjects(ctx context.Context, db interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, query string, args ...any) ([]map[string]any, error) {
	rows, e := db.Query(ctx, query, args...)
	if e != nil {
		return nil, e
	}
	return pgx.CollectRows(rows, pgx.RowToMap)
}
func (s service) accounts(r *http.Request) (any, error) {
	ctx := r.Context()
	tx, e := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	tools, e := readObjects(ctx, tx, `SELECT t.id,t.name,p.id AS "providerId",p.name AS provider FROM tool t JOIN provider p ON p.id=t.provider_id ORDER BY p.name,t.name`)
	if e != nil {
		return nil, e
	}
	people, e := readObjects(ctx, tx, `SELECT id,display_name AS name,employee_no AS no FROM person WHERE left_on IS NULL OR left_on>`+teamTodaySQL+` ORDER BY display_name,employee_no`)
	if e != nil {
		return nil, e
	}
	accounts, e := readObjects(ctx, tx, `SELECT a.id,a.login_label AS login,p.name AS provider,t.name AS tool,a.login_method AS method,a.ownership,a.use_mode AS mode,
 a.primary_tool_id AS "toolId", a.registered_by AS "registrantId",
 a.members_managed_at IS NOT NULL AS "membersManaged",
 reg.display_name AS registrant, sub.id AS subscription,term.seat_capacity AS seats,term.payer_person_id AS "payerId",term.plan_label AS plan,term.price::text AS price,term.currency,term.cycle_months AS cycle,term.funding,pay.display_name AS payer,
 ARRAY(SELECT ap.person_id FROM v_account_access_people ap JOIN person p ON p.id=ap.person_id WHERE ap.account_id=a.id AND (a.retired_at IS NOT NULL OR `+activeEmployee+`) ORDER BY ap.person_id) AS "memberIds",
 ARRAY(SELECT p.display_name FROM v_account_access_people ap JOIN person p ON p.id=ap.person_id WHERE ap.account_id=a.id AND (a.retired_at IS NOT NULL OR `+activeEmployee+`) ORDER BY p.display_name,p.id) AS "memberNames",
 sub.purchased_on::text AS purchased,sub.service_ends_on::text AS expiry,sub.auto_renew AS autorenew,
 `+subscriptionEntryIDSQL+` AS "subscriptionEntryId",
 tail.expiry AS "renewalStart",coalesce(tail.scheduled,false) AS "hasScheduledSubscription",
 (a.retired_at AT TIME ZONE 'Asia/Shanghai')::date::text AS "disabledOn"
 FROM ai_account a JOIN provider p ON p.id=a.provider_id LEFT JOIN tool t ON t.id=a.primary_tool_id
 LEFT JOIN person reg ON reg.id=a.registered_by
 LEFT JOIN LATERAL (SELECT sa.subscription_id FROM seat_assignment sa WHERE sa.account_id=a.id AND
   ((a.retired_at IS NOT NULL AND sa.starts_at<=a.retired_at) OR
    (a.retired_at IS NULL AND tstzrange(sa.starts_at,sa.ends_at,'[)') @> now()))
   ORDER BY sa.starts_at DESC LIMIT 1) seat ON true
 LEFT JOIN LATERAL (SELECT s.service_ends_on::text AS expiry,sa.starts_at>now() AS scheduled
   FROM seat_assignment sa JOIN subscription s ON s.id=sa.subscription_id
   WHERE sa.account_id=a.id AND sa.ends_at IS NULL ORDER BY sa.starts_at DESC LIMIT 1) tail ON true
 LEFT JOIN subscription sub ON sub.id=seat.subscription_id
 LEFT JOIN LATERAL (SELECT st.* FROM subscription_term st WHERE st.subscription_id=sub.id AND st.valid_to IS NULL ORDER BY valid_from DESC LIMIT 1) term ON true
 LEFT JOIN person pay ON pay.id=term.payer_person_id ORDER BY a.retired_at DESC NULLS FIRST,a.id DESC`)
	if e != nil {
		return nil, e
	}
	active, disabled := []map[string]any{}, []map[string]any{}
	for _, account := range accounts {
		if account["disabledOn"] != nil {
			disabled = append(disabled, account)
		} else {
			active = append(active, account)
		}
	}
	var history = []map[string]any{}
	if len(disabled) > 0 {
		history, e = readObjects(ctx, tx, disabledAccountReports)
		if e != nil {
			return nil, e
		}
	}
	subs, e := readObjects(ctx, tx, `SELECT s.id,s.label,p.name AS provider,st.seat_capacity AS seats FROM subscription s JOIN provider p ON p.id=s.provider_id JOIN subscription_term st ON st.subscription_id=s.id AND st.valid_to IS NULL WHERE st.access_mode='team_seats' AND (s.service_ends_on IS NULL OR s.service_ends_on>=current_date) AND st.seat_capacity>(SELECT count(*) FROM seat_assignment sa WHERE sa.subscription_id=s.id AND (sa.ends_at IS NULL OR sa.ends_at>now())) ORDER BY s.id`)
	if e != nil {
		return nil, e
	}
	return map[string]any{"records": active, "disabledRecords": disabled, "disabledReports": history, "tools": tools, "people": people, "subscriptions": subs}, tx.Commit(ctx)
}

// Read the last matching sign-in for each disabled identity and device entry.
const disabledAccountReports = `WITH disabled AS (
 SELECT DISTINCT ON (provider_id,lower(btrim(login_label)))
 provider_id,lower(btrim(login_label)) AS login,retired_at
 FROM ai_account WHERE retired_at IS NOT NULL
 ORDER BY provider_id,lower(btrim(login_label)),retired_at DESC,id DESC
)
SELECT DISTINCT ON (v.provider_id,v.login,o.install_id,o.endpoint_id)
 a.id::text AS "InstallID",coalesce(p.employee_no,'') AS "EmployeeNo",coalesce(p.display_name,'') AS "Name",
 coalesce(a.host_name,d.label) AS "Host",a.os_family AS "OS",coalesce(dp.os_user_label,'') AS "UserLabel",
 a.last_sync_at AS "LastSync",t.name AS "Tool",o.result AS "Status",o.reported_login AS "Login",o.detected_plan AS "Plan",
 o.observed_at AS "ObservedAt",o.confirmed_at AS "ConfirmedAt",d.id::text AS "DeviceID",pv.name AS "Provider",ep.surface AS "Surface",
 true AS "AccountRetired",true AS "InactiveBinding"
FROM disabled v JOIN provider pv ON pv.id=v.provider_id JOIN tool t ON t.provider_id=v.provider_id
JOIN endpoint ep ON ep.tool_id=t.id
JOIN login_observation o ON o.endpoint_id=ep.id
JOIN agent_install a ON a.id=o.install_id AND a.profile_id=ep.profile_id
JOIN device_profile dp ON dp.id=a.profile_id JOIN device d ON d.id=dp.device_id
LEFT JOIN device_custody custody ON custody.device_id=d.id AND
 (CASE WHEN o.confirmed_at IS NOT NULL THEN custody.id=o.confirmed_custody_id
  ELSE tstzrange(custody.started_at,custody.ended_at,'[)') @> o.observed_at END)
LEFT JOIN person p ON p.id=custody.person_id
WHERE o.result='signed_in' AND lower(btrim(o.reported_login))=v.login AND o.observed_at<=v.retired_at
ORDER BY v.provider_id,v.login,o.install_id,o.endpoint_id,o.observed_at DESC,o.event_id DESC`

func (s service) saveAccount(r *http.Request) (any, error) {
	// Translate older clients' initial assignments into the same dated relation.
	var request struct {
		registration
		Manager, Owner int
	}
	if e := input(r, &request); e != nil {
		return nil, e
	}
	v := request.registration
	var accountID int
	editing := r.PathValue("id") != ""
	if editing {
		var parseErr error
		if accountID, parseErr = strconv.Atoi(r.PathValue("id")); parseErr != nil || accountID <= 0 {
			return nil, bad("账号编号无效")
		}
	} else {
		v.CurrentSubscription = 0
		if v.CurrentUser == 0 {
			v.CurrentUser = request.Owner
		}
		if v.CurrentUser == 0 {
			v.CurrentUser = request.Manager
		}
	}
	v.Login = strings.TrimSpace(v.Login)
	if e := validateRegistration(v); e != nil {
		return nil, e
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var providerID int
	e = tx.QueryRow(ctx, "SELECT provider_id FROM tool WHERE id=$1", v.Tool).Scan(&providerID)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, bad("产品不存在")
	}
	if e != nil {
		return nil, e
	}
	var current struct {
		provider, subscription, registrant, payer, tool int
		mode, login, method, ownership                  string
		hasScheduled, membersManaged                    bool
	}
	if editing {
		e = tx.QueryRow(ctx, `SELECT a.provider_id,coalesce(a.use_mode,'individual'),coalesce(a.registered_by,0),
       coalesce(sa.subscription_id,0),
       coalesce((SELECT payer_person_id FROM subscription_term WHERE subscription_id=sa.subscription_id AND valid_to IS NULL),0),
       coalesce(a.primary_tool_id,0),a.login_label,coalesce(a.login_method,''),a.ownership,
       EXISTS (SELECT FROM seat_assignment future WHERE future.account_id=a.id AND future.starts_at>now() AND future.ends_at IS NULL),a.members_managed_at IS NOT NULL
       FROM ai_account a LEFT JOIN LATERAL (
         SELECT subscription_id FROM seat_assignment WHERE account_id=a.id AND tstzrange(starts_at,ends_at,'[)') @> now() ORDER BY starts_at DESC LIMIT 1
       ) sa ON true WHERE a.id=$1 AND a.retired_at IS NULL FOR UPDATE OF a`, accountID).
			Scan(&current.provider, &current.mode, &current.registrant, &current.subscription, &current.payer,
				&current.tool, &current.login, &current.method, &current.ownership, &current.hasScheduled, &current.membersManaged)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil, fault{404, "该账号已停用或不存在"}
		}
		if e != nil {
			return nil, e
		}
		if providerID != current.provider {
			return nil, bad("已登记账号须在原服务商下编辑")
		}
		if current.subscription != v.CurrentSubscription {
			return nil, fault{409, "账号的订阅关联已变更，请重新打开编辑"}
		}
		if (current.subscription != 0 || current.hasScheduled) && (v.ExistingSubscription != 0 || v.Mode != current.mode) {
			return nil, bad("请保留当前订阅的使用方式")
		}
		if current.subscription == 0 && current.hasScheduled && v.Purchase != nil {
			return nil, fault{409, "账号已有待生效订阅，请从订阅页面查看"}
		}
		ownershipChanged := v.Ownership != current.ownership && !(current.ownership == "unknown" && v.Ownership == "company")
		if current.membersManaged && (ownershipChanged || v.Mode != current.mode) {
			return nil, fault{409, "账号已分配使用人。请在账号详情处理成员变更"}
		}
		v.CurrentUser = 0 // Membership changes use the dedicated, concurrency-checked endpoint.
	}
	if e = lockAccountIdentity(ctx, tx, providerID, v.Login); e != nil {
		return nil, e
	}
	people := [][2]int{{v.RegisteredBy, current.registrant}, {v.CurrentUser, 0}}
	if v.Purchase != nil {
		people = append(people, [2]int{v.Purchase.Payer, current.payer})
	}
	for _, person := range people {
		id := person[0]
		if id == 0 || id == person[1] {
			continue
		}
		var valid bool
		e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM person WHERE id=$1 AND (left_on IS NULL OR left_on>`+teamTodaySQL+`))`, id).Scan(&valid)
		if e != nil {
			return nil, e
		}
		if !valid {
			return nil, bad("所选员工已离职或不存在")
		}
	}
	if editing {
		_, e = tx.Exec(ctx, `UPDATE ai_account SET primary_tool_id=$2,login_label=$3,login_method=nullif($4,''),
      ownership=$5,use_mode=$6,registered_by=nullif($7::bigint,0)
      WHERE id=$1`, accountID, v.Tool, v.Login, v.Method, v.Ownership, v.Mode, v.RegisteredBy)
	} else {
		e = tx.QueryRow(ctx, `INSERT INTO ai_account(provider_id,primary_tool_id,login_label,login_method,ownership,use_mode,registered_by)
 VALUES($1,$2,$3,nullif($4,''),$5,$6,nullif($7::bigint,0)) RETURNING id`, providerID, v.Tool, v.Login, v.Method, v.Ownership, v.Mode, v.RegisteredBy).Scan(&accountID)
	}
	var pgErr *pgconn.PgError
	if errors.As(e, &pgErr) && pgErr.ConstraintName == "manual_account_identity" {
		return nil, fault{409, "该服务商下的账号已登记，可在账号列表中查看"}
	}
	if e != nil {
		return nil, e
	}
	if !editing && v.CurrentUser > 0 {
		if _, e = tx.Exec(ctx, "INSERT INTO account_grant(account_id,person_id,started_at) VALUES($1,$2,now())", accountID, v.CurrentUser); e != nil {
			return nil, e
		}
	}
	subID := v.ExistingSubscription
	seat := 1
	if current.subscription != 0 {
		if p := v.Purchase; p != nil {
			if e = editAccountSubscription(ctx, tx, current.subscription, v); e != nil {
				return nil, e
			}
		}
	} else if p := v.Purchase; p != nil {
		if subID, e = insertSubscription(ctx, tx, providerID, v.Tool, v.Mode, p, ""); e != nil {
			return nil, e
		}
	} else if subID != 0 {
		var capacity int
		e = tx.QueryRow(ctx, `SELECT st.seat_capacity FROM subscription s JOIN subscription_term st ON st.subscription_id=s.id AND st.valid_to IS NULL WHERE s.id=$1 AND s.provider_id=$2 AND st.access_mode='team_seats' AND (s.service_ends_on IS NULL OR s.service_ends_on>=current_date) FOR UPDATE OF s`, subID, providerID).Scan(&capacity)
		if errors.Is(e, pgx.ErrNoRows) || v.Mode != "team_seats" {
			return nil, bad("请选择同一服务商的有效团队订阅")
		}
		if e != nil {
			return nil, e
		}
		e = tx.QueryRow(ctx, `SELECT n FROM generate_series(1,$2::int) n WHERE NOT EXISTS(SELECT 1 FROM seat_assignment WHERE subscription_id=$1 AND seat_no=n AND (ends_at IS NULL OR ends_at>now())) ORDER BY n LIMIT 1`, subID, capacity).Scan(&seat)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil, fault{409, "该订阅已无空席，请刷新后重试"}
		}
		if e != nil {
			return nil, e
		}
	}
	if subID != 0 {
		if e = completeMissingSubscription(ctx, tx, accountID, subID); e != nil {
			return nil, e
		}
		if _, e = tx.Exec(ctx, "INSERT INTO seat_assignment(subscription_id,seat_no,account_id,starts_at) VALUES($1,$2,$3,now())", subID, seat, accountID); e != nil {
			return nil, e
		}
	}
	action := "bootstrap_admin.create_account"
	fields := []string{}
	if editing {
		action = "bootstrap_admin.edit_account"
		for _, field := range []struct {
			label   string
			changed bool
		}{
			{"账号标识", v.Login != current.login}, {"工具", v.Tool != current.tool}, {"登录方式", v.Method != current.method},
			{"使用方式", v.Mode != current.mode}, {"账号归属", v.Ownership != current.ownership},
			{"注册人", v.RegisteredBy != current.registrant}, {"订阅条款", v.Purchase != nil},
		} {
			if field.changed {
				fields = append(fields, field.label)
			}
		}
		if len(fields) > 0 {
			operationFor(ctx).action += "（" + strings.Join(fields, "、") + "）"
		}
		if len(fields) == 0 {
			return map[string]int{"id": accountID}, tx.Commit(ctx)
		}
	}
	if e = auditAccount(ctx, tx, action, accountID, struct {
		registration
		Fields []string `json:"fields,omitempty"`
	}{v, fields}); e != nil {
		return nil, e
	}
	if e = completeOnboardingWork(ctx, tx, accountID, 0); e != nil {
		return nil, e
	}
	return map[string]int{"id": accountID}, tx.Commit(ctx)
}

func editAccountSubscription(ctx context.Context, tx pgx.Tx, id int, v registration) error {
	if e := validateSubscriptionPlan(ctx, tx, v.Tool, v.Purchase.Plan); e != nil {
		return e
	}
	if _, e := tx.Exec(ctx, "SELECT id FROM subscription WHERE id=$1 FOR UPDATE", id); e != nil {
		return e
	}
	var billed bool
	if e := tx.QueryRow(ctx, `SELECT EXISTS (
    SELECT 1 FROM charge c JOIN subscription_term t ON t.id=c.term_id WHERE t.subscription_id=$1
  )`, id).Scan(&billed); e != nil {
		return e
	}
	if billed {
		return fault{409, "已有财务记录，当前订阅的购买条款已锁定"}
	}
	p := v.Purchase
	var scheduleConflict bool
	if e := tx.QueryRow(ctx, `SELECT EXISTS (
 SELECT FROM seat_assignment a JOIN subscription s ON s.id=a.subscription_id
 WHERE s.id=$1 AND (
  (s.purchased_on IS DISTINCT FROM nullif($2,'')::date AND (
   a.starts_at>now() OR EXISTS(SELECT FROM seat_assignment prev
    WHERE prev.account_id=a.account_id AND prev.ends_at=a.starts_at AND prev.subscription_id<>a.subscription_id)
  ))
  OR (EXISTS(SELECT FROM seat_assignment next
      WHERE next.account_id=a.account_id AND next.starts_at=a.ends_at AND next.subscription_id<>a.subscription_id)
    AND (nullif($2,'') IS NULL OR (nullif($2,'')::date+make_interval(months=>$3))::date>(a.ends_at AT TIME ZONE 'Asia/Shanghai')::date))
 ))`, id, p.PurchasedOn, p.Cycle).Scan(&scheduleConflict); e != nil {
		return e
	}
	if scheduleConflict {
		return fault{409, "已有衔接订阅，修改后的日期不能影响已登记的账期"}
	}
	var lastSeat int
	if e := tx.QueryRow(ctx, "SELECT coalesce(max(seat_no),0) FROM seat_assignment WHERE subscription_id=$1 AND (ends_at IS NULL OR ends_at>now())", id).Scan(&lastSeat); e != nil {
		return e
	}
	if p.Seats < lastSeat {
		return bad("席位数不能小于已分配的席位编号")
	}
	if _, e := tx.Exec(ctx, `UPDATE subscription s SET
    label=CASE WHEN s.label=t.plan_label THEN $2 ELSE s.label END,
    purchased_on=nullif($3,'')::date,auto_renew=$4,
    service_ends_on=CASE WHEN s.purchased_on IS DISTINCT FROM nullif($3,'')::date OR t.cycle_months<>$5
      THEN (nullif($3,'')::date + make_interval(months => $5))::date ELSE s.service_ends_on END
    FROM subscription_term t WHERE s.id=$1 AND t.subscription_id=s.id AND t.valid_to IS NULL`, id, p.Plan, p.PurchasedOn, p.AutoRenew, p.Cycle); e != nil {
		return e
	}
	var term int
	e := tx.QueryRow(ctx, `UPDATE subscription_term SET valid_from=coalesce(nullif($2,'')::date,valid_from),
    plan_label=$3,seat_capacity=$4,cycle_months=$5,price=nullif($6,'')::numeric,currency=$7,funding=$8,payer_person_id=nullif($9::bigint,0)
    WHERE subscription_id=$1 AND valid_to IS NULL RETURNING id`, id, p.PurchasedOn, p.Plan, p.Seats, p.Cycle, p.Price, p.Currency, p.Funding, p.Payer).Scan(&term)
	if errors.Is(e, pgx.ErrNoRows) {
		return fault{409, "当前订阅已没有有效的订阅条款"}
	}
	if e != nil {
		return e
	}
	if _, e = tx.Exec(ctx, "INSERT INTO term_tool VALUES($1,$2) ON CONFLICT DO NOTHING", term, v.Tool); e != nil {
		return e
	}
	return completeOnboardingWork(ctx, tx, 0, id)
}

func lockAccountIdentity(ctx context.Context, tx pgx.Tx, providerID int, login string) error {
	_, e := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1::bigint::text || '/' || lower(btrim($2)), 47819))`, providerID, login)
	return e
}

func (s service) ensureObservedAccount(r *http.Request) (any, error) {
	var target struct{ Provider, Login string }
	if e := input(r, &target); e != nil {
		return nil, e
	}
	target.Login = strings.TrimSpace(target.Login)
	if !short(target.Login, 320) || !short(target.Provider, 100) {
		return nil, bad("账号标识无效")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var providerID int
	e = tx.QueryRow(ctx, "SELECT id FROM provider WHERE name=$1", target.Provider).Scan(&providerID)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, bad("厂商不存在")
	}
	if e != nil {
		return nil, e
	}
	if e = lockAccountIdentity(ctx, tx, providerID, target.Login); e != nil {
		return nil, e
	}
	var id, active int
	var retired bool
	e = tx.QueryRow(ctx, `SELECT coalesce(min(id) FILTER (WHERE retired_at IS NULL),0),
 count(*) FILTER (WHERE retired_at IS NULL),coalesce(bool_or(retired_at IS NOT NULL),false)
 FROM ai_account WHERE provider_id=$1 AND lower(btrim(login_label))=lower($2)`, providerID, target.Login).
		Scan(&id, &active, &retired)
	if e != nil {
		return nil, e
	}
	if active > 1 {
		return nil, fault{409, "匹配到多个账号，请核对账号台账"}
	}
	if active == 1 {
		return map[string]int{"id": id}, tx.Commit(ctx)
	}
	if retired {
		return nil, fault{409, "该账号已停用"}
	}
	var tool int
	var login string
	e = tx.QueryRow(ctx, `SELECT ep.tool_id,btrim(o.reported_login)
 FROM login_observation o JOIN endpoint ep ON ep.id=o.endpoint_id JOIN tool t ON t.id=ep.tool_id
 WHERE t.provider_id=$1 AND o.result='signed_in' AND lower(btrim(o.reported_login))=lower($2)
 ORDER BY o.observed_at DESC,o.event_id DESC LIMIT 1`, providerID, target.Login).Scan(&tool, &login)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{404, "没有找到该账号的检测记录"}
	}
	if e != nil {
		return nil, e
	}
	e = tx.QueryRow(ctx, `INSERT INTO ai_account(provider_id,primary_tool_id,login_label,ownership,use_mode)
 VALUES($1,$2,$3,'unknown','individual') RETURNING id`, providerID, tool, login).Scan(&id)
	if e != nil {
		return nil, e
	}
	if e = auditAccount(ctx, tx, "bootstrap_admin.create_account", id, registration{
		Tool: tool, Login: login, Ownership: "unknown", Mode: "individual",
	}); e != nil {
		return nil, e
	}
	return map[string]int{"id": id}, tx.Commit(ctx)
}

func auditAccount(ctx context.Context, tx pgx.Tx, action string, id int, changes any) error {
	return auditChange(ctx, tx, action, "ai_account", id, changes)
}

func auditChange(ctx context.Context, tx pgx.Tx, action, entity string, id int, changes any) error {
	payload, e := json.Marshal(changes)
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, "INSERT INTO audit_event(action,entity_name,entity_key,changes,actor_person_id) VALUES($1,$2,$3,$4::jsonb,$5)", action, entity, strconv.Itoa(id), string(payload), actorID(ctx))
	return e
}

type accountStatusTarget struct {
	ID              int
	Provider, Login string
}

func (s service) retireAccount(r *http.Request) (any, error) {
	var target accountStatusTarget
	if e := input(r, &target); e != nil {
		return nil, e
	}
	target.Login = strings.TrimSpace(target.Login)
	if !short(target.Login, 320) || !short(target.Provider, 100) || target.ID < 0 {
		return nil, bad("账号标识无效")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var providerID int
	e = tx.QueryRow(ctx, "SELECT id FROM provider WHERE name=$1", target.Provider).Scan(&providerID)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, bad("服务商不存在")
	}
	if e != nil {
		return nil, e
	}
	id := target.ID
	if id != 0 {
		var retired bool
		e = tx.QueryRow(ctx, `SELECT retired_at IS NOT NULL FROM ai_account
       WHERE id=$1 AND provider_id=$2 AND lower(btrim(login_label))=lower($3) FOR UPDATE`, id, providerID, target.Login).Scan(&retired)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil, fault{409, "账号已变更，请刷新后重试"}
		}
		if e != nil {
			return nil, e
		}
		if retired {
			return map[string]int{"id": id}, tx.Commit(ctx)
		}
		if _, e = tx.Exec(ctx, "UPDATE ai_account SET retired_at=clock_timestamp() WHERE id=$1", id); e != nil {
			return nil, e
		}
		if _, e = tx.Exec(ctx, `UPDATE account_grant SET ended_at=greatest(statement_timestamp(),started_at+interval '1 microsecond')
 WHERE account_id=$1 AND ended_at IS NULL`, id); e != nil {
			return nil, e
		}
		if _, e = tx.Exec(ctx, `UPDATE seat_assignment seat SET ends_at=greatest(a.retired_at,seat.starts_at+interval '1 microsecond')
       FROM ai_account a WHERE a.id=$1 AND seat.account_id=a.id AND (seat.ends_at IS NULL OR seat.ends_at>a.retired_at)`, id); e != nil {
			return nil, e
		}
	} else {
		if e = lockAccountIdentity(ctx, tx, providerID, target.Login); e != nil {
			return nil, e
		}
		var retired bool
		e = tx.QueryRow(ctx, `SELECT id,retired_at IS NOT NULL FROM ai_account WHERE provider_id=$1 AND lower(btrim(login_label))=lower($2)
      ORDER BY (retired_at IS NULL) DESC,id DESC LIMIT 1`, providerID, target.Login).Scan(&id, &retired)
		if e == nil {
			if retired {
				return map[string]int{"id": id}, tx.Commit(ctx)
			}
			return nil, fault{409, "账号已登记，请刷新后重试"}
		}
		if !errors.Is(e, pgx.ErrNoRows) {
			return nil, e
		}
		e = tx.QueryRow(ctx, `INSERT INTO ai_account (provider_id,login_label,retired_at)
      SELECT $1,$2,clock_timestamp() WHERE EXISTS (SELECT 1 FROM endpoint ep JOIN tool t ON t.id=ep.tool_id
        JOIN agent_install ai ON ai.profile_id=ep.profile_id
        JOIN LATERAL (SELECT result,reported_login FROM login_observation WHERE endpoint_id=ep.id AND install_id=ai.id
          ORDER BY observed_at DESC,event_id DESC LIMIT 1) x ON true
        WHERE t.provider_id=$1 AND x.result='signed_in' AND lower(btrim(x.reported_login))=lower($2))
      RETURNING id`, providerID, target.Login).Scan(&id)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil, fault{404, "当前没有检测到该账号"}
		}
		if e != nil {
			return nil, e
		}
	}
	if e = auditAccount(ctx, tx, "bootstrap_admin.retire_account", id, target); e != nil {
		return nil, e
	}
	return map[string]int{"id": id}, tx.Commit(ctx)
}

func (s service) reactivateAccount(r *http.Request) (any, error) {
	var target accountStatusTarget
	if e := input(r, &target); e != nil {
		return nil, e
	}
	target.Login = strings.TrimSpace(target.Login)
	if target.ID <= 0 || !short(target.Login, 320) || !short(target.Provider, 100) {
		return nil, bad("账号标识无效")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var retiredAt *time.Time
	var providerID int
	e = tx.QueryRow(ctx, `SELECT a.retired_at,a.provider_id FROM ai_account a JOIN provider p ON p.id=a.provider_id
WHERE a.id=$1 AND p.name=$2 AND lower(btrim(a.login_label))=lower($3) FOR UPDATE OF a`,
		target.ID, target.Provider, target.Login).Scan(&retiredAt, &providerID)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{409, "账号已变更，请刷新后重试"}
	}
	if e != nil {
		return nil, e
	}
	if retiredAt == nil {
		return map[string]int{"id": target.ID}, tx.Commit(ctx)
	}
	if e = lockAccountIdentity(ctx, tx, providerID, target.Login); e != nil {
		return nil, e
	}
	var duplicate bool
	e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM ai_account
WHERE provider_id=$1 AND lower(btrim(login_label))=lower($2) AND retired_at IS NULL)`,
		providerID, target.Login).Scan(&duplicate)
	if e != nil {
		return nil, e
	}
	if duplicate {
		return nil, fault{409, "该厂商下已有同名启用账号，请先核对账号列表"}
	}
	// Close any legacy usage that still spans the original retirement.
	if _, e = tx.Exec(ctx, `UPDATE account_use SET ended_at=greatest($2,started_at+interval '1 microsecond')
WHERE account_id=$1 AND ended_at IS NULL`, target.ID, retiredAt); e != nil {
		return nil, e
	}
	var occurredAt time.Time
	e = tx.QueryRow(ctx, `UPDATE ai_account a SET retired_at=NULL,use_mode=coalesce(a.use_mode,'individual'),
 primary_tool_id=coalesce(a.primary_tool_id,(SELECT t.id FROM tool t WHERE t.provider_id=a.provider_id ORDER BY t.id LIMIT 1))
 WHERE a.id=$1 RETURNING clock_timestamp()`, target.ID).Scan(&occurredAt)
	var pgErr *pgconn.PgError
	if errors.As(e, &pgErr) && pgErr.ConstraintName == "manual_account_identity" {
		return nil, fault{409, "该厂商下已有同名启用账号，请先核对账号列表"}
	}
	if e != nil {
		return nil, e
	}
	if e = auditAccount(ctx, tx, "bootstrap_admin.reactivate_account", target.ID, struct {
		RetiredAt  time.Time `json:"retiredAt"`
		OccurredAt time.Time `json:"occurredAt"`
	}{*retiredAt, occurredAt}); e != nil {
		return nil, e
	}
	return map[string]int{"id": target.ID}, tx.Commit(ctx)
}
