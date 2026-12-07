package main

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
)

func (s service) exportData(r *http.Request) (any, error) {
	ctx := r.Context()
	tx, e := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	// Explicit allowlist keeps access digests and any future secret tables out of exports.
	var version int
	if e = tx.QueryRow(ctx, `SELECT max(version) FROM app_migration`).Scan(&version); e != nil {
		return nil, e
	}
	tables := map[string]json.RawMessage{}
	for _, table := range []string{"person", "device", "device_custody", "device_profile", "agent_install", "provider", "tool", "ai_account",
		"account_grant", "account_use", "endpoint", "login_observation", "subscription", "subscription_term", "term_tool", "seat_assignment",
		"charge", "wallet_entry", "quota_window", "token_record", "token_profile_alias", "token_collection_day", "account_daily_token", "openai_account_daily_token", "work_item", "audit_event", "operation_log",
		"device_logout_request", "device_logout_target", "login_cleanup", "account_claim_confirmation", "onboarding_account_default"} {
		projection := "to_jsonb(x)"
		if table == "agent_install" {
			projection += " - 'device_public_key'"
		}
		source := table
		if table == "operation_log" {
			source = "v_business_operation_log"
		}
		var data json.RawMessage
		if e = tx.QueryRow(ctx, "SELECT coalesce(jsonb_agg("+projection+"),'[]'::jsonb) FROM "+source+" x").Scan(&data); e != nil {
			return nil, e
		}
		tables[table] = data
	}
	return map[string]any{"format": "team-ai-inventory-data", "schemaVersion": version, "exportedAt": time.Now().UTC(), "tables": tables}, tx.Commit(ctx)
}
