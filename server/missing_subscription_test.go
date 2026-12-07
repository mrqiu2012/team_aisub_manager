package main

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

// Read-only scenarios use the same query as the task list.
func TestMissingSubscription(t *testing.T) {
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
	const fixtures = `WITH
 provider(id,code,name) AS (VALUES (1,'openai','OpenAI'),(2,'anthropic','Anthropic'),(3,'google','Google'),(4,'cursor','Cursor')),
 tool(id,provider_id) AS (SELECT id,id FROM provider),
 endpoint(id,profile_id,tool_id) AS (
   SELECT i,i,CASE WHEN i<=11 THEN 1 WHEN i<=15 THEN 2 WHEN i<=19 THEN 3 ELSE 4 END FROM generate_series(1,24) i
 ),
 agent_install(id,profile_id,revoked_at) AS (SELECT id,id,CASE WHEN id=7 THEN now() END FROM endpoint),
 device_profile(id,device_id) AS (SELECT id,id FROM endpoint),
 device(id,retired_on) AS (SELECT id,NULL::date FROM endpoint),
 ai_account(id,provider_id,login_label,retired_at) AS (VALUES (31,1,'paid',null::timestamptz),(32,1,'disabled',now())),
 seat_assignment(account_id) AS (SELECT 31 WHERE $3::bool),
 login_observation(event_id,install_id,endpoint_id,observed_at,result,reported_login,detected_plan) AS (
   SELECT seq,i,i,now()+seq*interval '1 second',status,login,plan FROM (VALUES
     (1,1,'signed_in','Paid','prolite'),(2,2,'signed_in','PAID','ProLite'),(3,10,'signed_in','paid','free'),
     (1,3,'signed_in','free','plus'),(2,3,'signed_in','free','free'),
     (1,4,'signed_in','out','plus'),(2,4,'signed_out',NULL,NULL),
     (1,5,'signed_in','unknown','unknown'),(1,6,'signed_in','disabled','plus'),
     (1,7,'signed_in','revoked','plus'),(1,8,'signed_in','detected','ChatGPT Plus'),
     (1,9,'signed_in','pro-max','promax'),(1,11,'signed_in','business','self_serve_business_prolite'),
     (1,12,'signed_in','claude-ultra','ultra'),(1,13,'signed_in','claude-max','Claude Max 5×'),
     (1,14,'signed_in','claude-team','team_premium'),(1,15,'signed_in','claude-free','Claude Free'),
     (1,16,'signed_in','google-ultra','Google AI Ultra 20×'),(1,17,'signed_in','google-plus','google_ai_plus'),
     (1,18,'signed_in','google-starter','Antigravity Starter Quota'),(1,19,'signed_in','google-trial','Google AI Pro Trial'),
     (1,20,'signed_in','cursor-start','start'),(1,21,'signed_in','cursor-plus','pro_plus'),
     (1,22,'signed_in','grok-team','The X Subscription Teams Ultra'),(1,23,'signed_in','grok-heavy','supergrok_heavy'),
     (1,24,'signed_in','cursor-hobby','Cursor Hobby')
   ) sample(seq,i,status,login,plan)
 ), `
	for _, linked := range []bool{false, true} {
		rows, err := readObjects(ctx, db, fixtures+strings.TrimPrefix(missingSubscriptionTasks, "WITH "), "2026-12-06", paidDetectionLabels, linked)
		if err != nil {
			t.Fatal(err)
		}
		expected := map[string]string{
			"detected": "ChatGPT Plus", "pro-max": "ChatGPT Pro 500", "business": "ChatGPT Business Premium",
			"claude-ultra": "Claude Ultra 10×", "claude-max": "Claude Max 5×", "claude-team": "Claude Team Premium",
			"google-ultra": "Google AI Ultra 20×", "google-plus": "Google AI Plus",
			"cursor-start": "Cursor Start", "cursor-plus": "Cursor Pro+", "grok-team": "The X Subscription Teams Ultra", "grok-heavy": "SuperGrok Heavy",
		}
		if !linked {
			expected["paid"] = "ChatGPT Pro 100"
		}
		found := map[string]bool{}
		for _, row := range rows {
			label := row["label"].(string)
			name, ok := expected[label]
			if !ok || found[label] {
				t.Fatalf("linked=%v: unexpected or duplicate task for %s", linked, label)
			}
			if reason := row["reason"]; reason != "检测到付费套餐 "+name+"，尚未登记订阅" {
				t.Fatalf("%s: unexpected display text %q", label, reason)
			}
			if row["detectedPlan"] != name {
				t.Fatalf("%s: unexpected detected plan %q", label, row["detectedPlan"])
			}
			found[label] = true
		}
		if len(found) != len(expected) {
			t.Fatalf("linked=%v: unexpected tasks %v", linked, found)
		}
	}
}
