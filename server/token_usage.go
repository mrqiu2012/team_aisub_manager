package main

import (
	"encoding/json"
	"math/big"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const tokenUsageRows = `WITH usage AS MATERIALIZED (
 SELECT * FROM v_attributed_token_event WHERE observed_at>=($1::date::timestamp AT TIME ZONE 'Asia/Shanghai')
   AND observed_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')
   AND metric_kind IN ('session_delta','message')
)
 SELECT (r.observed_at AT TIME ZONE 'Asia/Shanghai')::date::text AS day,
 p.id::text AS "personId",p.display_name AS person,p.employee_no AS employee,
 d.id::text AS "deviceId",d.label AS device,min(r.login) AS login,
 v.id::text AS "providerId",v.name AS provider,t.id::text AS "toolId",t.name AS tool,
 sum(r.tokens)::text AS tokens,bool_and(c.usage_day IS NOT NULL) AS covered,false AS official
 FROM usage r JOIN device_profile dp ON dp.id=r.profile_id JOIN device d ON d.id=dp.device_id
 JOIN tool t ON t.id=r.tool_id JOIN provider v ON v.id=t.provider_id LEFT JOIN person p ON p.id=r.person_id
 LEFT JOIN token_collection_day c ON c.profile_id=r.profile_id AND c.tool_id=r.tool_id
   AND c.usage_day=(r.observed_at AT TIME ZONE 'Asia/Shanghai')::date
 WHERE ($5='' OR ($5='unassigned' AND r.login IS NULL) OR (v.name=$8 AND lower(btrim(r.login))=$9))
   AND ($6='' OR v.id::text=$6) AND ($7='' OR t.id::text=$7) AND ($10='' OR v.id::text=$10)
 GROUP BY day,p.id,d.id,lower(btrim(r.login)),v.id,t.id ORDER BY day DESC,d.label,p.display_name,login,t.name,d.id,p.id,t.id`

// An account-wide remainder may use the ledger mapping only for an individual
// account with an unambiguous history. A new claim must not move an old shared
// account's usage to its latest holder.
const tokenSoleBindings = `SELECT a.id AS account_id,
 CASE WHEN count(DISTINCT h.person_id)=1 AND bool_or(h.active_grant) THEN min(h.person_id) END AS person_id,
 CASE WHEN count(DISTINCT h.person_id)=1 AND bool_or(h.active_grant)
       AND count(DISTINCT h.device_id)=1 AND bool_or(h.confirmed_device) THEN min(h.device_id) END AS device_id
 FROM (SELECT DISTINCT account_id FROM official_days) ids JOIN ai_account a ON a.id=ids.account_id
 CROSS JOIN LATERAL (
   SELECT g.person_id,NULL::bigint AS device_id,g.ended_at IS NULL AS active_grant,false AS confirmed_device
   FROM account_grant g WHERE g.account_id=a.id
   UNION ALL SELECT u.person_id,dp.device_id,false,true FROM account_use u
   JOIN endpoint e ON e.id=u.endpoint_id JOIN device_profile dp ON dp.id=e.profile_id WHERE u.account_id=a.id
   UNION ALL SELECT dc.person_id,dp.device_id,false,dc.id IS NOT NULL FROM login_observation o
   JOIN endpoint e ON e.id=o.endpoint_id JOIN tool t ON t.id=e.tool_id JOIN device_profile dp ON dp.id=e.profile_id
   LEFT JOIN device_custody dc ON dc.id=o.confirmed_custody_id AND dc.device_id=dp.device_id
   WHERE t.provider_id=a.provider_id AND o.result='signed_in' AND lower(btrim(o.reported_login))=lower(btrim(a.login_label))
 ) h WHERE a.use_mode='individual' AND NOT EXISTS (SELECT FROM ai_account other
   WHERE other.id<>a.id AND other.provider_id=a.provider_id AND lower(btrim(other.login_label))=lower(btrim(a.login_label)))
 GROUP BY a.id`

// Reconcile the whole account-day first, then filter the attributed rows.
// Preserve measured contributions within the official total. If measurements
// exceed it, use the authoritative total once without proportional allocation.
const accountTokenUsageRows = `WITH local_rows AS MATERIALIZED (` + tokenUsageRows + `),
 official_days AS (
 SELECT DISTINCT ON (u.usage_day,v.id,lower(btrim(a.login_label))) a.id AS account_id,
   u.usage_day::text AS day,a.login_label AS login,v.id::text AS "providerId",v.name AS provider,
   u.token_count AS amount,u.finalized AS covered
 FROM openai_account_daily_token u JOIN ai_account a ON a.id=u.account_id JOIN provider v ON v.id=a.provider_id
 WHERE u.usage_day BETWEEN $1::date AND $2::date AND $7=''
   AND ($5='' OR ($5<>'unassigned' AND v.name=$8 AND lower(btrim(a.login_label))=$9))
   AND ($6='' OR v.id::text=$6) AND ($10='' OR v.id::text=$10)
 ORDER BY u.usage_day,v.id,lower(btrim(a.login_label)),u.updated_at DESC,u.account_id DESC
 ), bindings AS (` + tokenSoleBindings + `), measured AS (
 SELECT l.*,o.amount,sum(l.tokens::numeric) OVER (PARTITION BY l.day,l."providerId",lower(btrim(l.login))) AS local_total
 FROM local_rows l LEFT JOIN official_days o ON o.day=l.day AND o."providerId"=l."providerId" AND lower(btrim(o.login))=lower(btrim(l.login))
 ), daily AS (
 SELECT day,"providerId",lower(btrim(login)) AS login,max(local_total) AS amount,
 array_agg(DISTINCT "personId") FILTER (WHERE "personId" IS NOT NULL) AS people,array_agg(DISTINCT "deviceId") AS devices
 FROM measured WHERE amount IS NOT NULL GROUP BY day,"providerId",lower(btrim(login))
 ), reconciled AS (
 SELECT day,"personId",person,employee,"deviceId",device,login,"providerId",provider,"toolId",tool,tokens,covered,official,false AS remainder
 FROM measured WHERE amount IS NULL OR (local_total<=amount AND tokens::numeric>0)
 UNION ALL
 SELECT o.day,p.id::text,p.display_name,p.employee_no,coalesce(d.id::text,'unassigned'),coalesce(d.label,'未归属设备'),
 o.login,o."providerId",o.provider,'unassigned','未归属工具',
 (o.amount-CASE WHEN m.amount<=o.amount THEN m.amount ELSE 0 END)::text,o.covered,true,
 coalesce(m.amount>0 AND m.amount<o.amount,false)
 FROM official_days o LEFT JOIN daily m ON m.day=o.day AND m."providerId"=o."providerId" AND m.login=lower(btrim(o.login))
 LEFT JOIN bindings b ON b.account_id=o.account_id
 LEFT JOIN person p ON p.id=b.person_id AND (m.people IS NULL OR m.people <@ ARRAY[p.id::text])
 LEFT JOIN device d ON d.id=b.device_id AND p.id IS NOT NULL AND (m.devices IS NULL OR m.devices <@ ARRAY[d.id::text])
 WHERE m.amount IS DISTINCT FROM o.amount OR o.amount=0
 )
 SELECT * FROM reconciled WHERE ($3='' OR coalesce("personId",'unassigned')=$3) AND ($4='' OR "deviceId"=$4)
 ORDER BY day DESC,device,person,login,tool,"deviceId","personId","toolId"`

// Seed account rankings from the ledger. These entries belong only to the
// ranking: they are not observations and do not establish collection coverage.
const tokenRankingAccounts = `SELECT DISTINCT ON (v.id,lower(btrim(a.login_label))) v.name,a.login_label
 FROM ai_account a JOIN provider v ON v.id=a.provider_id
 WHERE (a.retired_at IS NULL OR a.retired_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai'))
 AND ($5='' OR ($5<>'unassigned' AND v.name=$8 AND lower(btrim(a.login_label))=$9))
 AND ($6='' OR v.id::text=$6) AND ($10='' OR v.id::text=$10)
 AND (($3='' AND $4='' AND ($7='' OR a.primary_tool_id::text=$7))
 OR ($3<>'' AND $4='' AND ($7='' OR a.primary_tool_id::text=$7) AND EXISTS (
   SELECT FROM account_grant g WHERE g.account_id=a.id AND g.person_id::text=$3
   AND g.started_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')
   AND (g.ended_at IS NULL OR g.ended_at > ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai'))))
 OR EXISTS (SELECT FROM account_use u JOIN endpoint e ON e.id=u.endpoint_id
   JOIN device_profile dp ON dp.id=e.profile_id WHERE u.account_id=a.id
   AND ($3='' OR u.person_id::text=$3) AND ($4='' OR dp.device_id::text=$4) AND ($7='' OR e.tool_id::text=$7)
   AND u.started_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')
   AND (u.ended_at IS NULL OR u.ended_at > ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai'))))
 ORDER BY v.id,lower(btrim(a.login_label)),a.retired_at DESC NULLS FIRST,a.id DESC`

// Roster entries supply ranking labels only; they never become usage events.
const tokenRankingRoster = `WITH period AS (
 SELECT tstzrange($1::date::timestamp AT TIME ZONE 'Asia/Shanghai',
                  ($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai','[)') AS span,
        ($5='' AND $6='' AND $7='' AND $10='') AS all_accounts
), accounts AS (
 SELECT a.id,a.provider_id,lower(btrim(a.login_label)) AS login,a.primary_tool_id
 FROM ai_account a JOIN provider v ON v.id=a.provider_id
 WHERE ($5='' OR ($5<>'unassigned' AND v.name=$8 AND lower(btrim(a.login_label))=$9))
 AND ($6='' OR v.id::text=$6) AND ($10='' OR v.id::text=$10)
), links AS (
 SELECT c.person_id,c.device_id FROM device_custody c,period
 WHERE all_accounts AND tstzrange(c.started_at,c.ended_at,'[)') && span
 UNION
 SELECT g.person_id,NULL FROM account_grant g JOIN accounts a ON a.id=g.account_id CROSS JOIN period
 WHERE NOT all_accounts AND ($7='' OR a.primary_tool_id::text=$7) AND tstzrange(g.started_at,g.ended_at,'[)') && span
 UNION
 SELECT u.person_id,dp.device_id FROM account_use u JOIN accounts a ON a.id=u.account_id
 JOIN endpoint ep ON ep.id=u.endpoint_id JOIN device_profile dp ON dp.id=ep.profile_id CROSS JOIN period
 WHERE NOT all_accounts AND ($7='' OR ep.tool_id::text=$7) AND tstzrange(u.started_at,u.ended_at,'[)') && span
 UNION
 SELECT c.person_id,dp.device_id FROM login_observation o JOIN endpoint ep ON ep.id=o.endpoint_id
 JOIN tool t ON t.id=ep.tool_id JOIN accounts a ON a.provider_id=t.provider_id AND a.login=lower(btrim(o.reported_login))
 JOIN device_profile dp ON dp.id=ep.profile_id LEFT JOIN device_custody c ON c.id=o.confirmed_custody_id CROSS JOIN period
 WHERE NOT all_accounts AND ($7='' OR ep.tool_id::text=$7) AND o.result='signed_in' AND span @> o.observed_at
)
SELECT 'person',p.id::text,p.display_name,p.employee_no FROM person p,period
 WHERE p.joined_on<=$2::date AND (p.left_on IS NULL OR p.left_on>$1::date)
 AND ($3='' OR p.id::text=$3) AND ((all_accounts AND $4='') OR EXISTS (
   SELECT FROM links l WHERE l.person_id=p.id AND ($4='' OR l.device_id::text=$4)))
UNION ALL
SELECT 'device',d.id::text,d.label,'设备 '||d.id FROM device d,period
 WHERE (d.retired_on IS NULL OR d.retired_on>$1::date) AND ` + directoryDeviceVisible + `
 AND ($4='' OR d.id::text=$4) AND ((all_accounts AND $3='') OR EXISTS (
   SELECT FROM links l WHERE l.device_id=d.id AND ($3='' OR l.person_id::text=$3)))`

// Confirmed zero has two sources: a verified account snapshot, or all known
// CLI sources in a device/provider/tool selection reporting a collected day.
const tokenUsageCoverage = `WITH days AS (
 SELECT $1::date+n AS day FROM generate_series(0,$2::date-$1::date) n
), sources AS (
 SELECT ep.profile_id,ep.tool_id,dp.device_id,min(o.observed_at) AS first_at,max(i.revoked_at) AS last_at,
        bool_or(i.revoked_at IS NULL) AS active,d.retired_on
 FROM endpoint ep JOIN device_profile dp ON dp.id=ep.profile_id JOIN device d ON d.id=dp.device_id
 JOIN tool t ON t.id=ep.tool_id JOIN provider v ON v.id=t.provider_id
 JOIN login_observation o ON o.endpoint_id=ep.id AND o.result='signed_in' AND nullif(btrim(o.reported_login),'') IS NOT NULL
 JOIN agent_install i ON i.id=o.install_id AND i.profile_id=ep.profile_id
 WHERE ep.surface='cli' AND ($4='' OR d.id::text=$4) AND ($6='' OR v.id::text=$6)
   AND ($7='' OR t.id::text=$7) AND ($10='' OR v.id::text=$10)
 GROUP BY ep.profile_id,ep.tool_id,dp.device_id,d.retired_on
), source_days AS (
 SELECT d.day,bool_and(c.usage_day IS NOT NULL) AS complete,true AS "allowZero"
 FROM days d JOIN sources s ON (s.first_at AT TIME ZONE 'Asia/Shanghai')::date<=d.day
   AND (s.active OR (s.last_at AT TIME ZONE 'Asia/Shanghai')::date>=d.day)
   AND (s.retired_on IS NULL OR s.retired_on>d.day)
 LEFT JOIN token_collection_day c ON c.profile_id=s.profile_id AND c.tool_id=s.tool_id AND c.usage_day=d.day
 WHERE $3='' AND $5=''
 GROUP BY d.day
), account_days AS (
 SELECT t.usage_day AS day,bool_and(t.complete) AS complete,bool_and(t.token_count=0) AS "allowZero"
 FROM account_daily_token t JOIN ai_account a ON a.id=t.account_id JOIN provider v ON v.id=a.provider_id
 WHERE $3='' AND $4='' AND $7='' AND $5<>'' AND v.name=$8 AND lower(btrim(a.login_label))=$9
   AND (a.retired_at IS NULL OR (a.retired_at AT TIME ZONE 'Asia/Shanghai')::date>=t.usage_day)
   AND ($6='' OR v.id::text=$6) AND ($10='' OR v.id::text=$10) AND t.usage_day BETWEEN $1::date AND $2::date
 GROUP BY t.usage_day
)
SELECT day::text,"allowZero" FROM (SELECT * FROM source_days UNION ALL SELECT * FROM account_days) c
 WHERE complete AND day<` + teamTodaySQL

type usageDetail struct {
	Remainder  bool    `json:"remainder,omitempty"`
	Official   bool    `json:"official"`
	Day        string  `json:"day"`
	PersonID   *string `json:"personId" db:"personId"`
	Person     *string `json:"person"`
	Employee   *string `json:"employee"`
	DeviceID   string  `json:"deviceId" db:"deviceId"`
	Device     string  `json:"device"`
	Login      *string `json:"login"`
	ProviderID string  `json:"providerId" db:"providerId"`
	Provider   string  `json:"provider"`
	ToolID     string  `json:"toolId" db:"toolId"`
	Tool       string  `json:"tool"`
	Tokens     string  `json:"tokens"`
	Covered    bool    `json:"covered"`
}

type usageRank struct {
	Key    string `json:"key"`
	Label  string `json:"label"`
	Detail string `json:"detail"`
	Tokens string `json:"tokens"`
	total  big.Int
}

type usageCoverageDay struct {
	Day       string
	AllowZero bool `db:"allowZero"`
}

func accountUsageKey(r usageDetail) string {
	if r.Login == nil {
		return "unassigned"
	}
	key, _ := json.Marshal([2]string{r.Provider, strings.ToLower(strings.TrimSpace(*r.Login))})
	return string(key)
}

func rankUsageRow(r usageDetail, dimension string) (string, string, string) {
	switch dimension {
	case "person":
		if r.PersonID != nil {
			return *r.PersonID, *r.Person, *r.Employee
		}
		return "unassigned", "未归属人员", ""
	case "device":
		return r.DeviceID, r.Device, "设备 " + r.DeviceID
	case "provider", "product":
		return r.ProviderID, r.Provider, ""
	case "tool":
		return r.ToolID, r.Tool, r.Provider
	default:
		if r.Login != nil {
			return accountUsageKey(r), *r.Login, r.Provider
		}
		return "unassigned", "未归属账号", ""
	}
}

func usageBucket(day time.Time, grain string) string {
	if grain == "week" {
		day = day.AddDate(0, 0, -(int(day.Weekday())+6)%7)
	} else if grain == "month" {
		day = day.AddDate(0, 0, 1-day.Day())
	}
	return day.Format(time.DateOnly)
}

type usagePoint struct {
	Key           string  `json:"key"`
	Start         string  `json:"start"`
	End           string  `json:"end"`
	Tokens        *string `json:"tokens"`
	Status        string  `json:"status"`
	total         big.Int
	days, covered int
	hasEvents     bool
}

func (s service) tokenUsage(r *http.Request) (any, error) {
	q := r.URL.Query()
	start, errStart := time.Parse(time.DateOnly, q.Get("start"))
	end, errEnd := time.Parse(time.DateOnly, q.Get("end"))
	today := teamToday()
	grain, dimension := q.Get("grain"), q.Get("group")
	if errStart != nil || errEnd != nil || start.After(end) || end.Sub(start) > 365*24*time.Hour || q.Get("end") > today ||
		!slices.Contains([]string{"day", "week", "month"}, grain) || !slices.Contains([]string{"person", "device", "account", "provider", "tool", "product"}, dimension) {
		return nil, bad("请核对日期、统计粒度和维度，日期范围最多 366 天")
	}
	filters := []string{q.Get("person"), q.Get("device"), q.Get("account"), q.Get("provider"), q.Get("tool"), q.Get("product")}
	for i, id := range filters {
		if i == 2 || id == "" || ((i == 0 || i == 1) && id == "unassigned") {
			continue
		}
		value, err := strconv.ParseInt(id, 10, 64)
		if err != nil || value <= 0 || strconv.FormatInt(value, 10) != id {
			return nil, bad("筛选对象无效")
		}
	}
	account := filters[2]
	var identity []string
	if account == "" || account == "unassigned" {
		identity = []string{"", ""}
	} else if json.Unmarshal([]byte(account), &identity) != nil || len(identity) != 2 || !short(identity[0], 100) || !short(identity[1], 320) {
		return nil, bad("账号筛选无效")
	}
	page, err := strconv.Atoi(q.Get("page"))
	if err != nil || page < 1 || page > 1000000 {
		return nil, bad("页码无效")
	}
	sort := q.Get("sort")
	if sort != "date" && sort != "tokens" {
		return nil, bad("排序方式无效")
	}
	args := []any{q.Get("start"), q.Get("end"), filters[0], filters[1], account, filters[3], filters[4], identity[0], strings.ToLower(strings.TrimSpace(identity[1])), filters[5]}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, accountTokenUsageRows, args...)
	if err != nil {
		return nil, err
	}
	records, err := pgx.CollectRows(rows, pgx.RowToStructByName[usageDetail])
	if err != nil {
		return nil, err
	}
	rows, err = tx.Query(ctx, tokenUsageCoverage, args...)
	if err != nil {
		return nil, err
	}
	coveredDays, err := pgx.CollectRows(rows, pgx.RowToStructByName[usageCoverageDay])
	if err != nil {
		return nil, err
	}
	if account != "" && account != "unassigned" {
		for _, row := range records {
			if row.Official && row.Covered {
				coveredDays = append(coveredDays, usageCoverageDay{Day: row.Day, AllowZero: true})
			}
		}
	}
	ranks := map[string]map[string]*usageRank{"account": {}, "person": {}, "device": {}, "provider": {}, "tool": {}}
	rows, err = tx.Query(ctx, tokenRankingAccounts, args...)
	if err != nil {
		return nil, err
	}
	var vendor, login string
	_, err = pgx.ForEachRow(rows, []any{&vendor, &login}, func() error {
		key := accountUsageKey(usageDetail{Provider: vendor, Login: &login})
		ranks["account"][key] = &usageRank{Key: key, Label: login, Detail: vendor}
		return nil
	})
	if err != nil {
		return nil, err
	}
	rows, err = tx.Query(ctx, tokenRankingRoster, args...)
	if err != nil {
		return nil, err
	}
	var kind, key, label, detail string
	_, err = pgx.ForEachRow(rows, []any{&kind, &key, &label, &detail}, func() error {
		ranks[kind][key] = &usageRank{Key: key, Label: label, Detail: detail}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return summarizeTokenUsage(records, coveredDays, ranks, start, end, today, grain, dimension, q.Get("bucket"), sort, page)
}

func summarizeTokenUsage(records []usageDetail, coveredDays []usageCoverageDay, ranks map[string]map[string]*usageRank, start, end time.Time, today, grain, dimension, bucket, sort string, page int) (any, error) {
	points := []*usagePoint{}
	byDay := map[string]*usagePoint{}
	reportedCoverage := map[string]bool{}
	for _, row := range records {
		covered, exists := reportedCoverage[row.Day]
		reportedCoverage[row.Day] = row.Covered && (!exists || covered)
	}
	coverage := make(map[string]bool, len(coveredDays))
	for _, day := range coveredDays {
		covered, hasEvents := reportedCoverage[day.Day]
		if (hasEvents && covered) || (!hasEvents && day.AllowZero) {
			coverage[day.Day] = true
		}
	}
	for day := start; !day.After(end); day = day.AddDate(0, 0, 1) {
		date, key := day.Format(time.DateOnly), usageBucket(day, grain)
		if len(points) == 0 || points[len(points)-1].Key != key {
			points = append(points, &usagePoint{Key: key, Start: date})
		}
		point := points[len(points)-1]
		point.End, byDay[date] = date, point
		point.days++
		if coverage[date] {
			point.covered++
		}
	}
	var selected *usagePoint
	for _, p := range points {
		if p.Key == bucket {
			selected = p
		}
	}
	if bucket != "" && selected == nil {
		return nil, bad("明细日期超出当前范围")
	}
	var total, attributed big.Int
	accountKeys := map[string]struct{}{}
	observedDays := map[string]struct{}{}
	for day := range coverage {
		observedDays[day] = struct{}{}
	}
	details := []usageDetail{}
	for _, row := range records {
		value, ok := new(big.Int).SetString(row.Tokens, 10)
		if !ok {
			return nil, fault{500, "用量记录格式无效"}
		}
		for dimension, rank := range ranks {
			key, label, detail := rankUsageRow(row, dimension)
			line := rank[key]
			if line == nil {
				line = &usageRank{Key: key, Label: label, Detail: detail}
				rank[key] = line
			}
			line.total.Add(&line.total, value)
		}
		p := byDay[row.Day]
		p.total.Add(&p.total, value)
		p.hasEvents = true
		total.Add(&total, value)
		observedDays[row.Day] = struct{}{}
		if row.Login != nil {
			attributed.Add(&attributed, value)
			if value.Sign() > 0 {
				accountKeys[accountUsageKey(row)] = struct{}{}
			}
		}
		if selected == nil || p == selected {
			row.Covered = row.Covered && row.Day < today
			details = append(details, row)
		}
	}
	for _, p := range points {
		p.Status = "missing"
		if p.hasEvents || p.covered > 0 {
			value := p.total.String()
			p.Tokens, p.Status = &value, "partial"
			if p.days == p.covered {
				p.Status = "complete"
			}
		}
	}
	rankings := make(map[string][]*usageRank, 6)
	for dimension, rank := range ranks {
		groups := make([]*usageRank, 0, len(rank))
		for _, group := range rank {
			group.Tokens = group.total.String()
			groups = append(groups, group)
		}
		slices.SortFunc(groups, func(a, b *usageRank) int {
			if order := b.total.Cmp(&a.total); order != 0 {
				return order
			}
			return strings.Compare(a.Key, b.Key)
		})
		rankings[dimension] = groups
	}
	rankings["product"] = rankings["provider"]
	if sort == "tokens" {
		slices.SortStableFunc(details, func(a, b usageDetail) int {
			if len(a.Tokens) != len(b.Tokens) {
				return len(b.Tokens) - len(a.Tokens)
			}
			return strings.Compare(b.Tokens, a.Tokens)
		})
	}
	const pageSize = 20
	first := min(len(details), (page-1)*pageSize)
	return map[string]any{
		"total": total.String(), "attributed": attributed.String(), "accounts": len(accountKeys), "observedDays": len(observedDays),
		"trend": points, "ranking": rankings[dimension], "rankings": rankings, "details": details[first:min(len(details), first+pageSize)],
		"detailCount": len(details), "pageSize": pageSize,
	}, nil
}
