package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Run the actual handlers against connection-local tables, including commits and retries.
func TestSaveAndPostSubscription(t *testing.T) {
	url := os.Getenv("TEAM_SQL_TEST_URL")
	if url == "" {
		t.Skip("TEAM_SQL_TEST_URL is unset")
	}
	ctx := context.Background()
	config, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	config.MaxConns = 1
	config.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
		for _, table := range []string{"subscription", "subscription_term", "term_tool", "seat_assignment", "charge", "wallet_entry", "audit_event"} {
			if _, err := c.Exec(ctx, "CREATE TEMP TABLE "+table+" (LIKE public."+table+" INCLUDING ALL)"); err != nil {
				return err
			}
		}
		return nil
	}
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	s := service{db: pool}
	var tool, payer int
	if err := pool.QueryRow(ctx, "SELECT id FROM tool WHERE code='codex' LIMIT 1").Scan(&tool); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, "SELECT id FROM person WHERE left_on IS NULL LIMIT 1").Scan(&payer); err != nil {
		t.Fatal(err)
	}
	input := subscriptionInput{Operation: "abcd1234-abcd-4000-8000-123456789012", Tool: tool, Mode: "individual", Purchase: &purchaseInput{Plan: "ChatGPT Pro 200", Price: "1300", Currency: "CNY", Funding: "company", Cycle: 1, Seats: 1, PurchasedOn: "2026-12-01"}, Posting: &postingInput{PaidOn: "2026-11-30"}}
	call := func() (any, error) {
		b, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/v1/admin/subscriptions", bytes.NewReader(b))
		return s.createSubscription(input.Posting != nil)(r)
	}
	counts := func(subs, entries int) {
		t.Helper()
		var a, b, c int
		if err := pool.QueryRow(ctx, "SELECT (SELECT count(*) FROM subscription),(SELECT count(*) FROM wallet_entry),(SELECT count(*) FROM charge)").Scan(&a, &b, &c); err != nil || a != subs || b != entries || c != entries {
			t.Fatalf("counts %d %d %d: %v", a, b, c, err)
		}
	}
	first, err := call()
	if err != nil {
		t.Fatal(err)
	}
	again, err := call()
	if err != nil || again.(map[string]int)["entryId"] != first.(map[string]int)["entryId"] {
		t.Fatalf("retry: %v %v", again, err)
	}
	counts(1, 1)
	var correct bool
	if err := pool.QueryRow(ctx, "SELECT amount=1300 AND vendor_paid_on='2026-11-30' AND service_from='2026-12-01' FROM charge").Scan(&correct); err != nil || !correct {
		t.Fatal("incorrect amount or payment date", err)
	}
	input.Operation = "abcd1234-abcd-4000-8000-123456789013"
	input.Purchase.Funding = "employee_reimbursed"
	input.Purchase.Payer = payer
	if _, err := call(); err == nil {
		t.Fatal("missing reimbursement date accepted")
	}
	counts(1, 1)
	input.Posting.ReimbursedOn = "2026-12-02"
	if _, err := call(); err != nil {
		t.Fatal(err)
	}
	counts(2, 2)
	input.Operation = "abcd1234-abcd-4000-8000-123456789014"
	input.Posting = nil
	if _, err := call(); err != nil {
		t.Fatal(err)
	}
	counts(3, 2)
}
