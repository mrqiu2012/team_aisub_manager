package main

import (
	"context"
	"encoding/json"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"teamaccounts"
)

type officialPlan struct {
	Name   string
	Price  string
	Legacy bool
}

var officialSubscriptionPlans = func() map[string][]officialPlan {
	var plans map[string][]officialPlan
	if err := json.Unmarshal(teamaccounts.SubscriptionPlanCatalog, &plans); err != nil {
		panic(err)
	}
	return plans
}()

// Vendor status codes and display names share a catalog with the desktop.
var detectedPlanNames, paidDetectionLabels = func() (string, string) {
	var aliases map[string]struct {
		Paid        map[string][]string
		Other       map[string][]string
		TierPending []string
	}
	if err := json.Unmarshal(teamaccounts.SubscriptionPlanAliases, &aliases); err != nil {
		panic(err)
	}
	normalize := strings.NewReplacer("_", " ", "-", " ", "(", " ", ")", " ", "×", "x")
	names := make(map[string]map[string]string, len(officialSubscriptionPlans))
	paid := make(map[string]map[string]string, len(officialSubscriptionPlans))
	for provider, plans := range officialSubscriptionPlans {
		names[provider] = make(map[string]string)
		paid[provider] = make(map[string]string)
		group := aliases[provider]
		register := func(raw, name string, isPaid bool) {
			key := strings.Join(strings.Fields(normalize.Replace(strings.ToLower(raw))), " ")
			if slices.Contains(group.TierPending, name) {
				name += "（档位待确认）"
			}
			names[provider][key] = name
			if isPaid {
				paid[provider][key] = name
			}
		}
		for name, codes := range group.Paid {
			register(name, name, true)
			for _, code := range codes {
				register(code, name, true)
			}
		}
		for name, codes := range group.Other {
			register(name, name, false)
			for _, code := range codes {
				register(code, name, false)
			}
		}
		for _, plan := range plans {
			register(plan.Name, plan.Name, plan.Price != "免费")
		}
	}
	encode := func(labels map[string]map[string]string) string {
		encoded, err := json.Marshal(labels)
		if err != nil {
			panic(err)
		}
		return string(encoded)
	}
	return encode(names), encode(paid)
}()

const detectedPlanKeySQL = `btrim(regexp_replace(translate(lower(o.detected_plan),'_-×()','  x  '),' +',' ','g'))`

func validateSubscriptionPlan(ctx context.Context, tx pgx.Tx, toolID int, plan string) error {
	var provider string
	if err := tx.QueryRow(ctx, `SELECT p.code FROM tool t JOIN provider p ON p.id=t.provider_id WHERE t.id=$1`, toolID).Scan(&provider); err != nil {
		return err
	}
	if !slices.ContainsFunc(officialSubscriptionPlans[provider], func(option officialPlan) bool {
		return option.Name == plan
	}) {
		return bad("请选择同一服务商的官方套餐")
	}
	return nil
}
