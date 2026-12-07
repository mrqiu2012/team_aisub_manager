package main

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	assets "teamaccounts"
)

// All fixtures and views are connection-local. No production table is written.
func TestTokenCollectorAttribution(t *testing.T) {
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
	tx, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	exec := func(q string) {
		t.Helper()
		if _, e := tx.Exec(ctx, q); e != nil {
			t.Fatal(e)
		}
	}
	for _, name := range []string{"device_profile", "token_record", "agent_install", "tool", "endpoint", "login_observation", "account_use", "ai_account", "account_grant", "device_custody"} {
		// Copy only the column types needed by the real view.
		exec("CREATE TEMP TABLE " + name + " AS SELECT * FROM public." + name + " WITH NO DATA")
	}
	exec("ALTER TABLE pg_temp.device_profile ADD PRIMARY KEY(id)")
	b, err := assets.Schema.ReadFile("db/migrations/031_token_device_attribution.sql")
	if err != nil {
		t.Fatal(err)
	}
	sql := strings.NewReplacer("CREATE TABLE token_profile_alias", "CREATE TEMP TABLE token_profile_alias", "CREATE VIEW", "CREATE TEMP VIEW", "CREATE OR REPLACE VIEW", "CREATE TEMP VIEW").Replace(string(b))
	exec(sql)
	exec(`
INSERT INTO device_profile(id,device_id) VALUES(1,1),(2,2),(3,3);
INSERT INTO token_profile_alias VALUES(3,1);
INSERT INTO tool(id,provider_id) VALUES(1,1);
INSERT INTO device_custody(id,device_id,person_id,started_at,ended_at) VALUES
 (1,1,51,'2026-12-01','2026-12-06'),(2,2,52,'2026-12-01',NULL),(3,1,53,'2026-12-06',NULL);
INSERT INTO endpoint(id,profile_id,tool_id,surface) VALUES(1,1,1,'cli'),(2,2,1,'cli');
INSERT INTO agent_install(id,profile_id,enrolled_at) VALUES
 ('00000000-0000-0000-0000-000000000001',1,'2026-12-01'),('00000000-0000-0000-0000-000000000002',2,'2026-12-01');
INSERT INTO ai_account(id,provider_id,login_label) VALUES(21,1,'one'),(22,1,'two');
INSERT INTO account_grant(account_id,person_id,started_at) VALUES(21,51,'2026-12-03'),(22,52,'2026-12-03');
INSERT INTO login_observation(install_id,event_id,endpoint_id,observed_at,result,reported_login,confirmed_at,confirmed_custody_id)
 SELECT a.id,gen_random_uuid(),a.profile_id,'2026-12-03','signed_in',CASE a.profile_id WHEN 1 THEN 'one' ELSE 'two' END,'2026-12-03',a.profile_id FROM agent_install a;
INSERT INTO login_observation(install_id,event_id,endpoint_id,observed_at,result)
 VALUES ('00000000-0000-0000-0000-000000000002',gen_random_uuid(),2,'2026-12-04','signed_out');
INSERT INTO token_record(profile_id,tool_id,metric_kind,source_key,observed_at,source_total) VALUES
 (1,1,'session_delta','repeat','2026-12-02',10),(3,1,'session_delta','repeat','2026-12-02',10),
 (3,1,'session_delta','later','2026-12-05',15),(2,1,'session_delta','repeat','2026-12-02',30),
 (2,1,'session_delta','signed-out','2026-12-05',7),(1,1,'session_delta','handover','2026-12-07',3);`)
	rows, err := readObjects(ctx, tx, "SELECT person_id,login,sum(tokens)::int AS n FROM pg_temp.v_attributed_token_event GROUP BY person_id,login")
	if err != nil {
		t.Fatal(err)
	}
	expected := map[[2]any]int32{{int64(51), "one"}: 25, {int64(52), "two"}: 30, {int64(52), nil}: 7, {int64(53), nil}: 3}
	for _, r := range rows {
		k := [2]any{r["person_id"], r["login"]}
		if r["n"] != expected[k] {
			t.Fatalf("wrong event attribution: %v", r)
		}
		delete(expected, k)
	}
	if len(expected) != 0 {
		t.Fatalf("missing events: %v", expected)
	}
}
