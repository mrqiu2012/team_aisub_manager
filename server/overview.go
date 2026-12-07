package main

import (
	"context"
	"github.com/jackc/pgx/v5"
	"net/http"
	"regexp"
	"time"
)

type usageEvent struct {
	Tool, Key                         string
	At                                time.Time
	Input, Read, Write, Output, Total int64
}

var usageKey = regexp.MustCompile("^[a-f0-9]{64}$")

func storeUsage(ctx context.Context, tx pgx.Tx, profile int64, events []usageEvent) error {
	for _, v := range events {
		var kind string
		switch v.Tool {
		case "codex":
			kind = "session_delta"
		case "claude":
			kind = "message"
		default:
			return bad("未知用量工具")
		}
		if !usageKey.MatchString(v.Key) || v.At.IsZero() || v.At.After(time.Now().Add(5*time.Minute)) {
			return bad("无效用量记录")
		}
		for _, n := range []int64{v.Input, v.Read, v.Write, v.Output, v.Total} {
			if n < 0 || n > 9007199254740991 {
				return bad("无效 Token 计数")
			}
		}
		_, e := tx.Exec(ctx, `INSERT INTO token_record(profile_id,tool_id,metric_kind,source_key,observed_at,input_uncached,cache_read,cache_write,output_total,source_total)
   SELECT $1,t.id,$3,$4,$5,$6,$7,$8,$9,$10 FROM tool t JOIN provider p ON p.id=t.provider_id WHERE t.code=$2 AND p.code=CASE $2::text WHEN 'codex' THEN 'openai' ELSE 'anthropic' END
   ON CONFLICT(profile_id,tool_id,metric_kind,source_key) DO UPDATE SET
   input_uncached=greatest(token_record.input_uncached,excluded.input_uncached),cache_read=greatest(token_record.cache_read,excluded.cache_read),
   cache_write=greatest(token_record.cache_write,excluded.cache_write),output_total=greatest(token_record.output_total,excluded.output_total),
   source_total=greatest(token_record.source_total,excluded.source_total),observed_at=least(token_record.observed_at,excluded.observed_at)`, profile, v.Tool, kind, v.Key, v.At, v.Input, v.Read, v.Write, v.Output, v.Total)
		if e != nil {
			return e
		}
	}
	return nil
}

// The reporting month follows the team's calendar, independent of the database host.
const monthBounds = `WITH bounds AS (SELECT $1::date AS start,($1::date+interval '1 month')::date AS stop)`

// The company spends money on the posting date of a payment or reimbursement.
const monthlyCost = monthBounds + `
SELECT w.id AS "entryId",p.name AS provider,w.currency,(-w.delta)::float8 AS amount,
       false AS incomplete,allocation.seats,` + expenseAttributionColumns + `
` + postedExpenseSource + `
CROSS JOIN bounds WHERE w.delta<0 AND w.booked_on>=start AND w.booked_on<stop
ORDER BY w.booked_on,w.id`

const monthlyTokens = monthBounds + `, usage AS MATERIALIZED (
 SELECT r.* FROM v_attributed_token_event r CROSS JOIN bounds
 WHERE r.observed_at>=(start::timestamp AT TIME ZONE 'Asia/Shanghai') AND r.observed_at<(stop::timestamp AT TIME ZONE 'Asia/Shanghai')
)
SELECT dp.device_id::text AS "deviceId",r.login,v.name AS provider,t.name AS tool,p.employee_no AS employee,p.display_name AS name,
 sum(r.tokens)::text AS tokens
FROM usage r JOIN device_profile dp ON dp.id=r.profile_id JOIN tool t ON t.id=r.tool_id JOIN provider v ON v.id=t.provider_id
LEFT JOIN person p ON p.id=r.person_id
GROUP BY dp.device_id,r.login,v.name,t.name,p.id`

// Count contracts, including team subscriptions with multiple active seats, once each.
const expiringSubscriptions = `SELECT s.id, s.label, p.name AS provider,
 s.service_ends_on::text AS expiry, s.service_ends_on-$1::date AS days,
 ARRAY(SELECT DISTINCT a.login_label FROM seat_assignment seat JOIN ai_account a ON a.id=seat.account_id
       WHERE seat.subscription_id=s.id AND a.retired_at IS NULL AND seat.starts_at<=now()
         AND (seat.ends_at IS NULL OR seat.ends_at>now()) ORDER BY a.login_label) AS accounts
 FROM subscription s JOIN provider p ON p.id=s.provider_id
 WHERE s.service_ends_on BETWEEN $1::date AND $1::date+3
 ORDER BY s.service_ends_on,p.name,s.label,s.id`

func (s service) overview(r *http.Request) (any, error) {
	now := time.Now().In(time.FixedZone("CST", 8*3600))
	month := now.Format("2006-01")
	if requested := r.URL.Query().Get("month"); requested != "" {
		if _, err := time.Parse("2006-01", requested); err != nil {
			return nil, bad("月份格式应为 YYYY-MM")
		}
		month = requested
	}
	ctx := r.Context()
	tx, e := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	accounts, e := readObjects(ctx, tx, `SELECT a.login_label AS login,p.name AS provider FROM ai_account a JOIN provider p ON p.id=a.provider_id WHERE a.retired_at IS NULL ORDER BY p.name,a.login_label`)
	if e != nil {
		return nil, e
	}
	costs, e := readObjects(ctx, tx, monthlyCost, month+"-01")
	if e != nil {
		return nil, e
	}
	tokens, e := readObjects(ctx, tx, monthlyTokens, month+"-01")
	if e != nil {
		return nil, e
	}
	expiring, e := readObjects(ctx, tx, expiringSubscriptions, now.Format("2006-01-02"))
	if e != nil {
		return nil, e
	}
	official, e := readObjects(ctx, tx, monthBounds+`
 SELECT a.login_label AS login,p.name AS provider,sum(t.token_count)::text AS tokens,max(t.usage_day)::text AS "throughDay"
 FROM openai_account_daily_token t JOIN ai_account a ON a.id=t.account_id JOIN provider p ON p.id=a.provider_id
 CROSS JOIN bounds WHERE t.usage_day>=start AND t.usage_day<stop
 GROUP BY a.id,p.name`, month+"-01")
	if e != nil {
		return nil, e
	}
	return map[string]any{"expiring": expiring, "month": month, "accounts": accounts, "costs": costs, "usage": tokens, "officialUsage": official}, tx.Commit(ctx)
}
