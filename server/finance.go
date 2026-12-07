package main

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const teamTodaySQL = "(now() AT TIME ZONE 'Asia/Shanghai')::date"

const subscriptionEntryIDSQL = `(SELECT min(w.id) FROM charge c JOIN wallet_entry w ON w.charge_id=c.id WHERE c.term_id=term.id)`

// A scheduled assignment can be known before its effective date.
const seatKnownAtPostingSQL = `(seat.starts_at<=w.created_at OR (
      seat.starts_at=c.service_from::timestamp AT TIME ZONE 'Asia/Shanghai'
      AND EXISTS(SELECT 1 FROM audit_event a
        WHERE a.action='admin.attach_subscription' AND a.entity_name='ai_account'
          AND a.entity_key=seat.account_id::text AND a.changes->>'scheduledSeatId'=seat.id::text
          AND a.at_time<=w.created_at)
    ))`

// Keep the original billing account, or use the first account linked to an empty seat.
const subscriptionBillingSeatsSQL = `
SELECT DISTINCT ON (seat.seat_no) seat.seat_no,seat.account_id
FROM seat_assignment seat
WHERE seat.subscription_id=t.subscription_id AND seat.seat_no<=t.seat_capacity
  AND seat.account_id IS NOT NULL
ORDER BY seat.seat_no,` + seatKnownAtPostingSQL + ` DESC,seat.id`

const postedSeatSQL = seatKnownAtPostingSQL + `
    AND seat.starts_at<c.service_to::timestamp AT TIME ZONE 'Asia/Shanghai'
    AND (seat.ends_at IS NULL OR seat.ends_at>least(w.created_at,c.service_from::timestamp AT TIME ZONE 'Asia/Shanghai'))`

// Resolve cost by billing account and retain the personnel snapshot at posting.
const walletSeatsSQL = `
SELECT coalesce(jsonb_agg(jsonb_build_object(
 'number', coalesce(billing.seat_no,seat.seat_no), 'accountId', billed.id, 'login', billed.login_label,
 'sharedLogin', (SELECT ev.changes->>'Mode'='shared_login' FROM audit_event ev
   WHERE ev.entity_name='ai_account' AND ev.entity_key=billed.id::text AND ev.changes ? 'Mode' AND ev.at_time<=w.created_at
   ORDER BY ev.at_time DESC,ev.id DESC LIMIT 1), 'people', people.members
) ORDER BY coalesce(billing.seat_no,seat.seat_no)), '[]'::jsonb) AS seats
FROM (
 SELECT DISTINCT ON (seat.seat_no) seat.*
 FROM seat_assignment seat
 WHERE seat.subscription_id=w.subscription_id AND seat.seat_no<=t.seat_capacity AND ` + postedSeatSQL + `
 ORDER BY seat.seat_no,
   CASE WHEN seat.starts_at<=snapshot.at_time THEN seat.starts_at END DESC NULLS LAST,
   seat.starts_at, seat.id
 ) seat
FULL JOIN (` + subscriptionBillingSeatsSQL + `) billing ON billing.seat_no=seat.seat_no
LEFT JOIN ai_account billed ON billed.id=billing.account_id
LEFT JOIN ai_account a ON a.id=coalesce(seat.account_id,billing.account_id)
CROSS JOIN LATERAL (
 SELECT least(w.created_at,greatest(snapshot.at_time,seat.starts_at)) AS at_time
) attributed
CROSS JOIN LATERAL (
 SELECT coalesce(jsonb_agg(jsonb_build_object(
  'id', p.id, 'name', p.display_name, 'number', p.employee_no
 ) ORDER BY p.id), '[]'::jsonb) AS members
 FROM person p JOIN (
   SELECT seat.reserved_for AS id
   UNION SELECT g.person_id FROM account_grant g WHERE g.account_id=a.id
     AND g.started_at<=attributed.at_time AND (g.ended_at IS NULL OR g.ended_at>attributed.at_time)
   UNION SELECT u.person_id FROM account_use u WHERE u.account_id=a.id
     AND (a.members_managed_at IS NULL OR a.members_managed_at>attributed.at_time)
     AND u.started_at<=attributed.at_time AND (u.ended_at IS NULL OR u.ended_at>attributed.at_time)
 ) users ON users.id=p.id
 WHERE p.joined_on<=(attributed.at_time AT TIME ZONE 'Asia/Shanghai')::date
   AND (p.left_on IS NULL OR p.left_on>(attributed.at_time AT TIME ZONE 'Asia/Shanghai')::date)
) people`

// Resolve each posting once, preserving its full amount in every reporting dimension.
const postedExpenseSource = `FROM v_wallet_entry w LEFT JOIN charge c ON c.id=w.charge_id LEFT JOIN subscription_term t ON t.id=c.term_id
LEFT JOIN subscription s ON s.id=w.subscription_id LEFT JOIN provider p ON p.id=s.provider_id
CROSS JOIN LATERAL (SELECT least(w.created_at,
 ((w.booked_on+1)::timestamp AT TIME ZONE 'Asia/Shanghai') - interval '1 microsecond') AS at_time) snapshot
LEFT JOIN LATERAL (` + walletSeatsSQL + `) allocation ON w.charge_id IS NOT NULL
LEFT JOIN LATERAL (
 SELECT count(DISTINCT seat->>'accountId') > 1 AS shared_accounts,
        (t.access_mode='shared_login' OR count(DISTINCT member->>'id')>1 OR count(DISTINCT seat->>'accountId')>1
         OR coalesce(bool_or((seat->>'sharedLogin')::boolean),false)) AS shared_people,
        CASE WHEN count(DISTINCT seat->>'accountId')=1
              AND count(DISTINCT seat->>'number') FILTER (WHERE seat->>'accountId' IS NOT NULL)=t.seat_capacity
             THEN min(seat->>'login') END AS login,
        CASE WHEN count(DISTINCT member->>'id')=1
              AND count(DISTINCT seat->>'number') FILTER (WHERE member->>'id' IS NOT NULL)=t.seat_capacity
             THEN min(member->>'number') END AS employee,
        min(member->>'name') AS person_name
 FROM jsonb_array_elements(allocation.seats) seat
 LEFT JOIN LATERAL jsonb_array_elements(seat->'people') member ON true
) attribution ON true`

const expenseAttributionColumns = `attribution.login,
 CASE WHEN NOT attribution.shared_people THEN attribution.employee END AS employee,
 CASE WHEN NOT attribution.shared_people AND attribution.employee IS NOT NULL THEN attribution.person_name END AS name,
 attribution.shared_accounts AS "sharedAccounts", coalesce(attribution.shared_people,false) AS "sharedPeople"`

func teamToday() string {
	return time.Now().In(time.FixedZone("CST", 8*3600)).Format(time.DateOnly)
}

func routeID(r *http.Request) (int, error) {
	id, e := strconv.Atoi(r.PathValue("id"))
	if e != nil || id <= 0 {
		return 0, bad("记录编号无效")
	}
	return id, nil
}

func insertSubscription(ctx context.Context, tx pgx.Tx, providerID, toolID int, mode string, p *purchaseInput, operation string) (int, error) {
	if e := validateSubscriptionPlan(ctx, tx, toolID, p.Plan); e != nil {
		return 0, e
	}
	var id, term int
	e := tx.QueryRow(ctx, `INSERT INTO subscription(provider_id,label,purchased_on,auto_renew,service_ends_on,purchase_channel,external_contract_key)
VALUES($1,$2,nullif($3,'')::date,$4,(nullif($3,'')::date+make_interval(months=>$5))::date,'manual',nullif($6,''))
ON CONFLICT(provider_id,purchase_channel,external_contract_key) DO NOTHING RETURNING id`,
		providerID, p.Plan, p.PurchasedOn, p.AutoRenew, p.Cycle, operation).Scan(&id)
	if errors.Is(e, pgx.ErrNoRows) {
		return 0, fault{409, "登记请求已经保存，请刷新查看"}
	}
	if e != nil {
		return 0, e
	}
	e = tx.QueryRow(ctx, `INSERT INTO subscription_term(subscription_id,valid_from,plan_label,access_mode,seat_capacity,cycle_months,price,currency,funding,payer_person_id)
VALUES($1,coalesce(nullif($2,'')::date,`+teamTodaySQL+`),$3,$4,$5,$6,$7::text::numeric,$8,$9,nullif($10::bigint,0)) RETURNING id`,
		id, p.PurchasedOn, p.Plan, mode, p.Seats, p.Cycle, p.Price, p.Currency, p.Funding, p.Payer).Scan(&term)
	if e != nil {
		return 0, e
	}
	_, e = tx.Exec(ctx, "INSERT INTO term_tool VALUES($1,$2)", term, toolID)
	return id, e
}

type subscriptionInput struct {
	Tool, AccountID int
	Mode, Operation string
	Purchase        *purchaseInput
	AccountShortcut bool
	Posting         *postingInput
}

func checkSubscriptionInput(v subscriptionInput, editing int) error {
	if v.Purchase == nil {
		return bad("请填写订阅信息")
	}
	return validateRegistration(registration{Tool: v.Tool, Login: "subscription", Ownership: "unknown", Mode: v.Mode, Purchase: v.Purchase, CurrentSubscription: editing})
}

func checkPayer(ctx context.Context, tx pgx.Tx, payer int) error {
	if payer == 0 {
		return nil
	}
	var valid bool
	e := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM person WHERE id=$1 AND (left_on IS NULL OR left_on> `+teamTodaySQL+`))`, payer).Scan(&valid)
	if e != nil {
		return e
	}
	if !valid {
		return bad("付款员工已离职或不存在")
	}
	return nil
}

func (s service) createSubscription(post bool) handler {
	return func(r *http.Request) (any, error) {
		var v subscriptionInput
		if e := input(r, &v); e != nil {
			return nil, e
		}
		if post != (v.Posting != nil) {
			return nil, bad("请核对入账选项与实付信息")
		}
		if !uuid.MatchString(v.Operation) || v.AccountID < 0 || (v.AccountShortcut && v.AccountID == 0) {
			return nil, bad("登记请求无效")
		}
		if e := checkSubscriptionInput(v, 0); e != nil {
			return nil, e
		}
		if post && v.Purchase.PurchasedOn == "" {
			return nil, bad("入账前请填写购买日期或订阅开始日期")
		}
		if v.AccountShortcut && v.Purchase.PurchasedOn == "" {
			return nil, bad("请填写订阅开始日期")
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
		// The client uses the same UUID when retrying an uncertain save.
		if _, e = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,62940))", v.Operation); e != nil {
			return nil, e
		}
		var id int
		e = tx.QueryRow(ctx, "SELECT id FROM subscription WHERE provider_id=$1 AND purchase_channel='manual' AND external_contract_key=$2", providerID, v.Operation).Scan(&id)
		if e == nil {
			result := map[string]int{"id": id}
			if post {
				var entry int
				if err := tx.QueryRow(ctx, "SELECT w.id FROM wallet_entry w JOIN charge c ON c.id=w.charge_id JOIN subscription_term t ON t.id=c.term_id WHERE t.subscription_id=$1 ORDER BY w.id LIMIT 1", id).Scan(&entry); err != nil {
					if errors.Is(err, pgx.ErrNoRows) {
						return nil, fault{409, "这份订阅已保存为未入账，请从订阅记录办理入账"}
					}
					return nil, err
				}
				result["entryId"] = entry
			}
			return result, tx.Commit(ctx)
		}
		if !errors.Is(e, pgx.ErrNoRows) {
			return nil, e
		}
		if e = checkPayer(ctx, tx, v.Purchase.Payer); e != nil {
			return nil, e
		}
		id, e = insertSubscription(ctx, tx, providerID, v.Tool, v.Mode, v.Purchase, v.Operation)
		if e != nil {
			return nil, e
		}
		if v.AccountID > 0 {
			startOn := ""
			if v.AccountShortcut {
				startOn = v.Purchase.PurchasedOn
			}
			if e = assignSubscription(ctx, tx, id, v.AccountID, startOn); e != nil {
				return nil, e
			}
		}
		if e = auditChange(ctx, tx, "admin.create_subscription", "subscription", id, map[string]int{"toolId": v.Tool}); e != nil {
			return nil, e
		}
		result := map[string]int{"id": id}
		if post {
			entry, err := postSubscriptionInTx(ctx, tx, id, *v.Posting)
			if err != nil {
				return nil, err
			}
			result["entryId"] = entry
		}
		return result, tx.Commit(ctx)
	}
}

func (s service) updateSubscription(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	var v subscriptionInput
	if e = input(r, &v); e != nil {
		return nil, e
	}
	if e = checkSubscriptionInput(v, id); e != nil {
		return nil, e
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var mode string
	var payer int
	e = tx.QueryRow(ctx, `SELECT t.access_mode,coalesce(t.payer_person_id,0)
FROM subscription s JOIN subscription_term t ON t.subscription_id=s.id AND t.valid_to IS NULL
JOIN tool tool ON tool.id=$2 AND tool.provider_id=s.provider_id WHERE s.id=$1 FOR UPDATE OF s`, id, v.Tool).Scan(&mode, &payer)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{404, "未找到订阅或同厂商的产品"}
	}
	if e != nil {
		return nil, e
	}
	if mode != v.Mode {
		return nil, bad("当前订阅的使用方式不可直接变更")
	}
	if payer != v.Purchase.Payer {
		if e = checkPayer(ctx, tx, v.Purchase.Payer); e != nil {
			return nil, e
		}
	}
	e = editAccountSubscription(ctx, tx, id, registration{Tool: v.Tool, Purchase: v.Purchase})
	if e != nil {
		return nil, e
	}
	if e = auditChange(ctx, tx, "bootstrap_admin.edit_subscription", "subscription", id, nil); e != nil {
		return nil, e
	}
	return map[string]int{"id": id}, tx.Commit(ctx)
}

func assignSubscription(ctx context.Context, tx pgx.Tx, subscriptionID, accountID int, startOn string) error {
	var providerID int
	var accountMode string
	e := tx.QueryRow(ctx, "SELECT provider_id,coalesce(use_mode,'individual') FROM ai_account WHERE id=$1 AND retired_at IS NULL FOR UPDATE", accountID).Scan(&providerID, &accountMode)
	if errors.Is(e, pgx.ErrNoRows) {
		return bad("请选择有效账号")
	}
	if e != nil {
		return e
	}
	var current int
	var stillValid bool
	var currentExpiry *string
	var currentStart time.Time
	e = tx.QueryRow(ctx, `SELECT s.id,(s.service_ends_on IS NULL OR s.service_ends_on>`+teamTodaySQL+` OR a.starts_at>now()),
 s.service_ends_on::text,a.starts_at
FROM seat_assignment a JOIN subscription s ON s.id=a.subscription_id
WHERE a.account_id=$1 AND a.ends_at IS NULL ORDER BY a.starts_at DESC LIMIT 1 FOR NO KEY UPDATE OF s`, accountID).Scan(&current, &stillValid, &currentExpiry, &currentStart)
	if e == nil && current == subscriptionID {
		return nil
	}
	if e != nil && !errors.Is(e, pgx.ErrNoRows) {
		return e
	}
	if current > 0 {
		if stillValid && startOn == "" {
			return fault{409, "账号已有有效订阅，请填写下一期的开始日期"}
		}
		if startOn != "" && (currentExpiry == nil || startOn < *currentExpiry) {
			return fault{409, "新增订阅的开始日期须在原订阅到期日或之后，请先核对原订阅的到期日"}
		}
	}
	var mode string
	var capacity int
	e = tx.QueryRow(ctx, `SELECT t.access_mode,t.seat_capacity FROM subscription s JOIN subscription_term t ON t.subscription_id=s.id AND t.valid_to IS NULL
WHERE s.id=$1 AND s.provider_id=$2 AND (s.service_ends_on IS NULL OR s.service_ends_on>`+teamTodaySQL+`) FOR UPDATE OF s`, subscriptionID, providerID).Scan(&mode, &capacity)
	if errors.Is(e, pgx.ErrNoRows) {
		return bad("请选择同服务商的有效订阅")
	}
	if e != nil {
		return e
	}
	var startAt time.Time
	var deferred bool
	e = tx.QueryRow(ctx, `SELECT start_at,start_at>now() FROM (
 SELECT greatest(now(),nullif($1,'')::date::timestamp AT TIME ZONE 'Asia/Shanghai') AS start_at
)`, startOn).Scan(&startAt, &deferred)
	if e != nil {
		return e
	}
	if current > 0 && !startAt.After(currentStart) {
		return fault{409, "新的订阅须在最近一次订阅开始之后"}
	}
	if deferred && mode != accountMode {
		return fault{409, "待生效订阅须沿用账号当前的使用方式"}
	}
	var seat int
	e = tx.QueryRow(ctx, `SELECT n FROM generate_series(1,$2::int) n WHERE NOT EXISTS(
SELECT 1 FROM seat_assignment WHERE subscription_id=$1 AND seat_no=n AND (ends_at IS NULL OR ends_at>$3)) ORDER BY n LIMIT 1`, subscriptionID, capacity, startAt).Scan(&seat)
	if errors.Is(e, pgx.ErrNoRows) {
		return fault{409, "该订阅已无空席"}
	}
	if e != nil {
		return e
	}
	if current > 0 {
		if _, e = tx.Exec(ctx, `UPDATE seat_assignment SET ends_at=$2
WHERE account_id=$1 AND ends_at IS NULL`, accountID, startAt); e != nil {
			return e
		}
	}
	if e = completeMissingSubscription(ctx, tx, accountID, subscriptionID); e != nil {
		return e
	}
	var seatID int
	if e = tx.QueryRow(ctx, "INSERT INTO seat_assignment(subscription_id,seat_no,account_id,starts_at) VALUES($1,$2,$3,$4) RETURNING id", subscriptionID, seat, accountID, startAt).Scan(&seatID); e != nil {
		return e
	}
	_, e = tx.Exec(ctx, "UPDATE ai_account SET use_mode=$2 WHERE id=$1", accountID, mode)
	if e != nil {
		return e
	}
	changes := map[string]int{"subscriptionId": subscriptionID}
	if deferred {
		changes["scheduledSeatId"] = seatID
	}
	if e = auditChange(ctx, tx, "admin.attach_subscription", "ai_account", accountID, changes); e != nil {
		return e
	}
	return completeOnboardingWork(ctx, tx, accountID, subscriptionID)
}

func (s service) attachSubscriptionAccount(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	var v struct{ AccountID int }
	if e = input(r, &v); e != nil {
		return nil, e
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	if e = assignSubscription(ctx, tx, id, v.AccountID, ""); e != nil {
		return nil, e
	}
	return map[string]int{"id": id}, tx.Commit(ctx)
}

func (s service) subscriptions(r *http.Request) (any, error) {
	var accountID int64
	if id := r.URL.Query().Get("accountId"); id != "" {
		var err error
		accountID, err = strconv.ParseInt(id, 10, 64)
		if err != nil || accountID <= 0 {
			return nil, bad("账号编号无效")
		}
	}
	return readObjects(r.Context(), s.db, `SELECT s.id,s.label,p.name AS provider,term.plan_label AS plan,term.access_mode AS mode,
term.seat_capacity AS seats,term.price::text AS price,term.currency,term.cycle_months AS cycle,term.funding,term.payer_person_id AS "payerId",payer.display_name AS payer,
s.purchased_on::text AS purchased,s.service_ends_on::text AS expiry,s.auto_renew AS autorenew,
(SELECT min(tool_id) FROM term_tool WHERE term_id=term.id) AS "toolId",
ARRAY(SELECT DISTINCT a.login_label FROM seat_assignment seat JOIN ai_account a ON a.id=seat.account_id
       WHERE seat.subscription_id=s.id AND (seat.ends_at IS NULL OR seat.ends_at>now()) AND a.retired_at IS NULL ORDER BY a.login_label) AS accounts,
ARRAY(SELECT DISTINCT a.login_label FROM seat_assignment seat JOIN ai_account a ON a.id=seat.account_id
       WHERE seat.subscription_id=s.id AND (seat.ends_at<=now() OR a.retired_at IS NOT NULL) ORDER BY a.login_label) AS "previousAccounts",
EXISTS(SELECT 1 FROM seat_assignment seat JOIN ai_account a ON a.id=seat.account_id
       WHERE seat.subscription_id=s.id AND seat.starts_at>now() AND (seat.ends_at IS NULL OR seat.ends_at>now())
       AND a.retired_at IS NULL AND ($1::bigint=0 OR seat.account_id=$1)) AS scheduled,
`+subscriptionEntryIDSQL+` AS "entryId",
EXISTS(SELECT 1 FROM charge c JOIN subscription_term ct ON ct.id=c.term_id WHERE ct.subscription_id=s.id) AS locked
FROM subscription s JOIN provider p ON p.id=s.provider_id
LEFT JOIN subscription_term term ON term.subscription_id=s.id AND term.valid_to IS NULL
LEFT JOIN person payer ON payer.id=term.payer_person_id
WHERE $1::bigint=0 OR EXISTS(SELECT 1 FROM seat_assignment seat WHERE seat.subscription_id=s.id AND seat.account_id=$1)
ORDER BY s.id DESC`, accountID)
}

func (s service) updateRenewal(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	var v struct{ Status string }
	if e = input(r, &v); e != nil {
		return nil, e
	}
	var next *bool
	switch v.Status {
	case "on", "off":
		on := v.Status == "on"
		next = &on
	case "unknown":
	default:
		return nil, bad("请选择自动续费状态")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var before *bool
	e = tx.QueryRow(ctx, "SELECT auto_renew FROM subscription WHERE id=$1 FOR UPDATE", id).Scan(&before)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{404, "未找到订阅"}
	}
	if e != nil {
		return nil, e
	}
	if (before == nil && next == nil) || (before != nil && next != nil && *before == *next) {
		return map[string]int{"id": id}, tx.Commit(ctx)
	}
	if _, e = tx.Exec(ctx, "UPDATE subscription SET auto_renew=$2 WHERE id=$1", id, next); e != nil {
		return nil, e
	}
	if e = auditChange(ctx, tx, "bootstrap_admin.record_renewal", "subscription", id, map[string]*bool{"before": before, "after": next}); e != nil {
		return nil, e
	}
	return map[string]int{"id": id}, tx.Commit(ctx)
}

func paidDate(value string) bool {
	_, e := time.Parse(time.DateOnly, value)
	return e == nil && value <= teamToday()
}

type postingInput struct{ PaidOn, ReimbursedOn, Note string }

func (s service) postSubscription(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	var v postingInput
	if e = input(r, &v); e != nil {
		return nil, e
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	entryID, err := postSubscriptionInTx(ctx, tx, id, v)
	if err != nil {
		return nil, err
	}
	return map[string]int{"id": entryID}, tx.Commit(ctx)
}

func postSubscriptionInTx(ctx context.Context, tx pgx.Tx, id int, v postingInput) (int, error) {
	if !paidDate(v.PaidOn) || len(strings.TrimSpace(v.Note)) > 300 {
		return 0, bad("请填写有效的实付日期和备注")
	}
	var termID int
	var from, to, price *string
	var funding string
	e := tx.QueryRow(ctx, `SELECT t.id,s.purchased_on::text,s.service_ends_on::text,t.price::text,t.funding
FROM subscription s JOIN subscription_term t ON t.subscription_id=s.id AND t.valid_to IS NULL
WHERE s.id=$1 FOR UPDATE OF s,t`, id).Scan(&termID, &from, &to, &price, &funding)
	if errors.Is(e, pgx.ErrNoRows) {
		return 0, bad("请先补全订阅条款")
	}
	if e != nil {
		return 0, e
	}
	if from == nil || to == nil || price == nil || *to <= *from {
		return 0, bad("请先补全订阅日期和购买价格")
	}
	if funding == "employee_reimbursed" {
		if !paidDate(v.ReimbursedOn) || v.ReimbursedOn < v.PaidOn {
			return 0, bad("请填写实际全额报销日期，日期须在实付日或之后")
		}
	} else {
		v.ReimbursedOn = ""
	}
	var chargeID, entryID int
	e = tx.QueryRow(ctx, `SELECT w.id FROM charge c JOIN wallet_entry w ON w.charge_id=c.id
WHERE c.term_id=$1 ORDER BY w.id LIMIT 1`, termID).Scan(&entryID)
	if e == nil {
		return entryID, nil
	}
	if !errors.Is(e, pgx.ErrNoRows) {
		return 0, e
	}
	e = tx.QueryRow(ctx, `SELECT id FROM charge WHERE term_id=$1 AND service_from=$2::text::date LIMIT 1`, termID, *from).Scan(&chargeID)
	if errors.Is(e, pgx.ErrNoRows) {
		e = tx.QueryRow(ctx, `INSERT INTO charge(term_id,entry_key,service_from,service_to,amount,vendor_paid_on,reimbursed_on)
VALUES($1,$2,$3::text::date,$4::text::date,$5::text::numeric,$6::text::date,nullif($7,'')::date) RETURNING id`,
			termID, "subscription-post:"+strconv.Itoa(termID), *from, *to, *price, v.PaidOn, v.ReimbursedOn).Scan(&chargeID)
	} else if e == nil {
		if v.ReimbursedOn == "" {
			return 0, fault{409, "当前账期已存在待核对的费用记录"}
		}
		out, err := tx.Exec(ctx, `UPDATE charge SET reimbursed_on=$2::text::date
WHERE id=$1 AND vendor_paid_on=$3::text::date AND reimbursed_on IS NULL
AND 1=(SELECT count(*) FROM charge WHERE term_id=$4)`, chargeID, v.ReimbursedOn, v.PaidOn, termID)
		if err != nil {
			return 0, err
		}
		if out.RowsAffected() != 1 {
			return 0, fault{409, "账期已有待报销记录，请核对原始实付日期"}
		}
	}
	if e != nil {
		return 0, e
	}
	e = tx.QueryRow(ctx, "INSERT INTO wallet_entry(charge_id,note) VALUES($1,nullif(btrim($2),'')) RETURNING id", chargeID, v.Note).Scan(&entryID)
	if e != nil {
		return 0, e
	}
	if e = auditChange(ctx, tx, "admin.post_subscription", "wallet_entry", entryID, map[string]int{"subscriptionId": id, "chargeId": chargeID}); e != nil {
		return 0, e
	}
	return entryID, nil
}

func (s service) wallet(r *http.Request) (any, error) {
	ctx := r.Context()
	tx, e := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	balances, e := readObjects(ctx, tx, `SELECT currency,sum(delta)::text AS balance,
coalesce(sum(amount) FILTER (WHERE delta<0 AND booked_on>=date_trunc('month',`+teamTodaySQL+`)::date
 AND booked_on<=`+teamTodaySQL+`),0)::text AS "monthOut"
FROM v_wallet_entry GROUP BY currency ORDER BY currency`)
	if e != nil {
		return nil, e
	}
	// Resolve the plan through the charged term. Use the seat history known at
	// posting, including seats already assigned when a future period was prepaid.
	entries, e := readObjects(ctx, tx, `SELECT w.id,w.subscription_id AS "subscriptionId",w.charge_id AS "chargeId",
s.label AS subscription,p.name AS provider,t.plan_label AS plan,
ARRAY(SELECT tl.name FROM term_tool tt JOIN tool tl ON tl.id=tt.tool_id
  WHERE tt.term_id=t.id ORDER BY tl.name) AS tools,
t.seat_capacity AS "seatCapacity",allocation.seats,`+expenseAttributionColumns+`,
ARRAY(SELECT DISTINCT v->>'login' FROM jsonb_array_elements(allocation.seats) v
  WHERE v->>'login' IS NOT NULL ORDER BY v->>'login') AS accounts,
w.amount::text,w.currency,w.kind,w.delta::text,w.booked_on::text AS "bookedOn",w.note
`+postedExpenseSource+`
ORDER BY w.booked_on DESC,w.id DESC`)
	if e != nil {
		return nil, e
	}
	return map[string]any{"balances": balances, "entries": entries}, tx.Commit(ctx)
}

type depositInput struct{ Operation, Amount, Currency, BookedOn, Note string }

func (s service) depositWallet(r *http.Request) (any, error) {
	var v depositInput
	if e := input(r, &v); e != nil {
		return nil, e
	}
	v.Note = strings.TrimSpace(v.Note)
	if !uuid.MatchString(v.Operation) || !amountPattern.MatchString(v.Amount) || strings.Trim(v.Amount, "0.") == "" ||
		!currencyPattern.MatchString(v.Currency) || !paidDate(v.BookedOn) || len(v.Note) > 300 {
		return nil, bad("请核对充值金额、币种、日期和备注")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var id int
	e = tx.QueryRow(ctx, `INSERT INTO wallet_entry(operation_id,deposit_amount,deposit_currency,deposit_on,note)
VALUES($1::text::uuid,$2::text::numeric,$3,$4::text::date,nullif($5,''))
ON CONFLICT(operation_id) DO NOTHING RETURNING id`,
		v.Operation, v.Amount, v.Currency, v.BookedOn, v.Note).Scan(&id)
	if errors.Is(e, pgx.ErrNoRows) {
		e = tx.QueryRow(ctx, `SELECT id FROM wallet_entry WHERE operation_id=$1::text::uuid
AND deposit_amount=$2::text::numeric AND deposit_currency=$3 AND deposit_on=$4::text::date
AND note IS NOT DISTINCT FROM nullif($5,'')`, v.Operation, v.Amount, v.Currency, v.BookedOn, v.Note).Scan(&id)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil, fault{409, "该充值请求已使用，请刷新后重新登记"}
		}
		if e != nil {
			return nil, e
		}
		return map[string]int{"id": id}, tx.Commit(ctx)
	}
	if e != nil {
		return nil, e
	}
	if e = auditChange(ctx, tx, "admin.wallet_deposit", "wallet_entry", id, map[string]string{"amount": v.Amount, "currency": v.Currency, "bookedOn": v.BookedOn}); e != nil {
		return nil, e
	}
	return map[string]int{"id": id}, tx.Commit(ctx)
}
