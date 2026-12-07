package main

import (
	"context"
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestAccountDailyReportPrefersOfficialAndKeepsLocalOnlyDays(t *testing.T) {
	dsn := os.Getenv("TEAM_SQL_TEST_URL")
	if dsn == "" {
		t.Skip("TEAM_SQL_TEST_URL is unset")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, `CREATE TEMP TABLE provider(id int, name text);
 CREATE TEMP TABLE ai_account(id int, provider_id int, login_label text);
 CREATE TEMP TABLE openai_account_daily_token(account_id int, usage_day date, token_count bigint, finalized bool, updated_at timestamptz);
 INSERT INTO provider VALUES(1,'OpenAI');
 INSERT INTO ai_account VALUES (1,1,'local@example.test'),(2,1,'remote@example.test');
 INSERT INTO openai_account_daily_token VALUES (1,'2026-11-28',100,true,now()),(2,'2026-11-26',200,true,now()),(2,'2026-10-01',900,true,now());`)
	if err != nil {
		t.Fatal(err)
	}
	const local = `SELECT day,NULL::text AS "personId",NULL::text AS person,NULL::text AS employee,
 '1' AS "deviceId",'Mac' AS device,'LOCAL@example.test' AS login,'1' AS "providerId",'OpenAI' AS provider,
 '2' AS "toolId",'Codex' AS tool,tokens,true AS covered,false AS official
 FROM (VALUES ('2026-11-28','90'),('2026-11-29','30')) s(day,tokens)
 WHERE $3::text='' AND $4::text='' AND $7::text=''
 AND ($5='' OR lower('LOCAL@example.test')=$9)`
	query := strings.Replace(accountTokenUsageRows, tokenUsageRows, local, 1)
	query = strings.Replace(query, tokenSoleBindings,
		"SELECT NULL::bigint AS account_id,NULL::bigint AS person_id,NULL::bigint AS device_id WHERE false", 1)
	check := func(account, login string, expected map[string]string) {
		t.Helper()
		rows, err := tx.Query(ctx, query, "2026-11-07", "2026-12-06", "", "", account, "", "", "OpenAI", login, "")
		if err != nil {
			t.Fatal(err)
		}
		data, err := pgx.CollectRows(rows, pgx.RowToStructByName[usageDetail])
		if err != nil {
			t.Fatal(err)
		}
		totals := map[string]int{}
		for _, row := range data {
			v, err := strconv.Atoi(row.Tokens)
			if err != nil {
				t.Fatal(err)
			}
			totals[row.Day] += v
			if row.Remainder && (row.Day != "2026-11-28" || row.Tokens != "10" || row.DeviceID != "unassigned") {
				t.Fatalf("unexpected remainder: %+v", row)
			}
		}
		if len(totals) != len(expected) {
			t.Fatalf("unexpected days: %v", totals)
		}
		for day, amount := range expected {
			if strconv.Itoa(totals[day]) != amount {
				t.Fatalf("unexpected total for %s: %v", day, totals)
			}
		}
	}
	check("", "", map[string]string{"2026-11-26": "200", "2026-11-28": "100", "2026-11-29": "30"})
	check(`["OpenAI","remote@example.test"]`, "remote@example.test", map[string]string{"2026-11-26": "200"})
}
