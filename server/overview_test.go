package main

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

// Query-local fixtures exercise the production SQL without writing ledger data.
func TestWholePostedExpenses(t *testing.T) {
	url := os.Getenv("TEAM_SQL_TEST_URL")
	if url == "" {
		t.Skip("TEAM_SQL_TEST_URL is unset")
	}
	ctx := context.Background()
	db, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(ctx)
	tx, err := db.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	const fixtures = `WITH
 provider(id,name) AS (VALUES (-1,'厂商')),
 subscription(id,provider_id) AS (VALUES (-1,-1),(-2,-1),(-3,-1)),
 subscription_term(id,subscription_id,seat_capacity,access_mode) AS
   (VALUES (-1,-1,1,'individual'),(-2,-2,1,'shared_login'),(-3,-3,1,'individual')),
 charge(id,term_id,service_from,service_to) AS
   (SELECT id,id,date '2026-11-18',date '2026-12-18' FROM subscription),
 v_wallet_entry(id,subscription_id,charge_id,created_at,booked_on,delta,currency) AS
   (SELECT id,id,id,timestamptz '2026-11-18 12:00+08',date '2026-11-18',
    CASE WHEN id=-3 THEN 0 ELSE -100 END,'CNY' FROM subscription),
 ai_account(id,login_label,members_managed_at) AS (VALUES
   (-1,'个人账号',NULL::timestamptz),(-2,'共享账号',NULL::timestamptz)),
 seat_assignment(id,subscription_id,seat_no,account_id,starts_at,ends_at,reserved_for) AS
   (SELECT id,id,1,id,timestamptz '2026-11-01 00:00+08',NULL::timestamptz,NULL::bigint FROM ai_account),
 person(id,employee_no,display_name,joined_on,left_on) AS
   (VALUES(-1,'001','员工甲',date '2020-01-01',NULL::date)),
 account_grant(account_id,person_id,started_at,ended_at) AS
   (SELECT id,-1,timestamptz '2026-11-01 00:00+08',NULL::timestamptz FROM ai_account),
 `
	query := fixtures + strings.TrimPrefix(monthlyCost, "WITH ")
	for _, month := range []string{"2026-11-01", "2026-12-01"} {
		rows, err := readObjects(ctx, tx, query, month)
		if err != nil {
			t.Fatal(err)
		}
		if month == "2026-12-01" {
			if len(rows) != 0 {
				t.Fatalf("unused service days generated expenses: %v", rows)
			}
			continue
		}
		if len(rows) != 2 {
			t.Fatalf("expected two postings: %v", rows)
		}
		for _, r := range rows {
			if r["amount"] != float64(100) {
				t.Fatalf("expected whole 100: %v", r)
			}
			switch r["login"] {
			case "共享账号":
				if r["sharedPeople"] != true || r["employee"] != nil {
					t.Fatalf("shared posting attributed to employee: %v", r)
				}
			case "个人账号":
				if r["sharedPeople"] != false || r["employee"] != "001" {
					t.Fatalf("missing single user: %v", r)
				}
			default:
				t.Fatalf("unexpected posting: %v", r)
			}
		}
	}
}
