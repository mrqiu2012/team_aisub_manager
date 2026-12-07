package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type usageCoverage struct {
	Tool string
	Day  string
}

func storeUsageCoverage(ctx context.Context, tx pgx.Tx, profile int64, days []usageCoverage) error {
	for _, item := range days {
		if (item.Tool != "codex" && item.Tool != "claude") || !paidDate(item.Day) || item.Day >= teamToday() {
			return bad("无效的 Token 采集日期")
		}
		_, err := tx.Exec(ctx, `INSERT INTO token_collection_day(profile_id,tool_id,usage_day)
 SELECT $1,t.id,$3::text::date FROM tool t JOIN provider p ON p.id=t.provider_id
 WHERE t.code=$2 AND p.code=CASE $2::text WHEN 'codex' THEN 'openai' ELSE 'anthropic' END
 ON CONFLICT DO NOTHING`, profile, item.Tool, item.Day)
		if err != nil {
			return err
		}
	}
	return nil
}

func (s service) refreshDailyUsage() {
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		_, err := s.db.Exec(ctx, `SELECT refresh_account_daily_tokens(`+teamTodaySQL+`)`)
		cancel()
		if err != nil {
			log.Printf("daily token refresh failed: %v", err)
		}
		<-ticker.C
	}
}

func (s service) accountDailyUsage(r *http.Request) (any, error) {
	id, err := routeID(r)
	if err != nil {
		return nil, err
	}
	return readObjects(r.Context(), s.db, `SELECT d.usage_day::text AS day,
 coalesce(t.complete,false) AS complete,t.token_count::text AS tokens,t.updated_at AS "updatedAt",
 official.token_count::text AS "officialTokens",official.updated_at AS "officialUpdatedAt",
 coalesce(official.finalized,false) AS "officialFinalized"
 FROM (SELECT `+teamTodaySQL+`-n AS usage_day FROM generate_series(0,30) n) d
 LEFT JOIN account_daily_token t ON t.account_id=$1 AND t.usage_day=d.usage_day
 LEFT JOIN openai_account_daily_token official ON official.account_id=$1 AND official.usage_day=d.usage_day
 WHERE EXISTS(SELECT FROM ai_account WHERE id=$1) ORDER BY d.usage_day DESC`, id)
}

type openAIUsageInput struct {
	Login string
	Usage []struct {
		Day    string
		Tokens *int64
	}
}

// API dates carry no timezone. Wait until the date is past in both the
// company calendar and UTC before locking the first complete daily reading.
const openAIUsageCloseDay = `least(` + teamTodaySQL + `,(now() AT TIME ZONE 'UTC')::date)`

type openAIUsageResult struct {
	ChangedDays   int64    `json:"changedDays"`
	FinalizedDays []string `json:"finalizedDays,omitempty"`
}

func saveOpenAIUsage(ctx context.Context, tx pgx.Tx, id int, payload openAIUsageInput) (openAIUsageResult, error) {
	var result openAIUsageResult
	if !short(strings.TrimSpace(payload.Login), 320) || len(payload.Usage) > 62 {
		return result, bad("请核对 OpenAI 账号和日用量")
	}
	if len(payload.Usage) == 0 {
		err := tx.QueryRow(ctx, `SELECT coalesce(array_agg(usage_day::text ORDER BY usage_day),'{}'::text[])
 FROM openai_account_daily_token WHERE account_id=$1 AND finalized`, id).Scan(&result.FinalizedDays)
		return result, err
	}
	seen := make(map[string]bool, len(payload.Usage))
	for _, row := range payload.Usage {
		if !paidDate(row.Day) || row.Tokens == nil || *row.Tokens < 0 || seen[row.Day] {
			return result, bad("无效或重复的官方日用量")
		}
		seen[row.Day] = true
	}
	for _, row := range payload.Usage {
		written, err := tx.Exec(ctx, `INSERT INTO openai_account_daily_token(account_id,usage_day,token_count,finalized)
 VALUES($1,$2::text::date,$3,$2::text::date<`+openAIUsageCloseDay+`)
 ON CONFLICT (account_id,usage_day) DO UPDATE SET token_count=excluded.token_count,updated_at=now(),finalized=excluded.finalized
 WHERE NOT openai_account_daily_token.finalized
 AND (openai_account_daily_token.token_count,openai_account_daily_token.finalized)
 IS DISTINCT FROM (excluded.token_count,excluded.finalized)`, id, row.Day, *row.Tokens)
		if err != nil {
			return result, err
		}
		result.ChangedDays += written.RowsAffected()
	}
	return result, nil
}

func (s service) syncOpenAIAccountUsage(r *http.Request) (any, error) {
	id, err := routeID(r)
	if err != nil {
		return nil, err
	}
	var payload openAIUsageInput
	if err = input(r, &payload); err != nil {
		return nil, err
	}
	ctx := r.Context()
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	var verified int
	err = tx.QueryRow(ctx, `SELECT a.id FROM ai_account a JOIN provider p ON p.id=a.provider_id
 WHERE a.id=$1 AND p.code='openai' AND a.retired_at IS NULL
 AND lower(btrim(a.login_label))=lower(btrim($2)) FOR UPDATE OF a`, id, payload.Login).Scan(&verified)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fault{409, "当前账号与台账中的有效 OpenAI 账号不一致"}
	}
	if err != nil {
		return nil, err
	}
	reply, err := saveOpenAIUsage(ctx, tx, id, payload)
	if err != nil {
		return nil, err
	}
	if changed := reply.ChangedDays; changed > 0 {
		if err = auditChange(ctx, tx, "admin.sync_openai_account_usage", "ai_account", id, map[string]int64{"changedDays": changed}); err != nil {
			return nil, err
		}
	}
	return reply, tx.Commit(ctx)
}
