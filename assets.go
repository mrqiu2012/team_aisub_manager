package teamaccounts

import "embed"

//go:embed 数据库结构.sql db/migrations/*.sql
var Schema embed.FS

//go:embed desktop/src/subscriptionPlans.json
var SubscriptionPlanCatalog []byte

//go:embed desktop/src/subscriptionPlanAliases.json
var SubscriptionPlanAliases []byte
