package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	assets "teamaccounts"
)

type service struct {
	db            *pgxpool.Pool
	adminKey      string
	adminPassword string
}
type fault struct {
	status  int
	message string
}

func (e fault) Error() string { return e.message }
func bad(s string) error      { return fault{400, s} }
func respond(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

type handler func(*http.Request) (any, error)

func wrap(h handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 32768)
		v, e := h(r)
		if e == nil {
			if archive, ok := v.(csvArchive); ok {
				w.Header().Set("Content-Type", "application/zip")
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Length", strconv.Itoa(len(archive)))
				_, _ = w.Write(archive)
				return
			}
			respond(w, 200, v)
			return
		}
		var f fault
		if !errors.As(e, &f) {
			log.Printf("request %s failed: %T", r.URL.Path, e)
			f = fault{500, "服务暂时不可用"}
		}
		respond(w, f.status, map[string]string{"error": f.message})
	}
}
func (s service) admin(h handler) handler {
	return func(r *http.Request) (any, error) {
		if username, password, ok := r.BasicAuth(); ok {
			got := sha256.Sum256([]byte(password))
			want := sha256.Sum256([]byte(s.adminPassword))
			if username != "admin" || password == "" || subtle.ConstantTimeCompare(got[:], want[:]) != 1 {
				return nil, fault{401, "管理员密码错误"}
			}
			operationFor(r.Context()).role = "管理员"
			return h(r)
		}
		got := sha256.Sum256([]byte(r.Header.Get("Authorization")))
		want := sha256.Sum256([]byte("Bearer " + s.adminKey))
		if subtle.ConstantTimeCompare(got[:], want[:]) == 1 {
			operationFor(r.Context()).role = "管理员"
			return h(r)
		}
		p, e := s.personPrincipal(r)
		if e != nil {
			return nil, e
		}
		operationFor(r.Context()).person = p.id
		if p.role != "admin" {
			return nil, fault{403, "需要管理员权限"}
		}
		return h(r.WithContext(context.WithValue(r.Context(), principalContextKey{}, p)))
	}
}
func decode(body []byte, v any) error {
	if json.Unmarshal(body, v) != nil {
		return bad("请求格式不正确")
	}
	return nil
}
func input(r *http.Request, v any) error {
	b, e := io.ReadAll(r.Body)
	if e != nil {
		return bad("请求过大")
	}
	return decode(b, v)
}
func digest(s string) []byte { v := sha256.Sum256([]byte(s)); return v[:] }
func short(s string, n int) bool {
	return strings.TrimSpace(s) != "" && len(s) <= n && !strings.ContainsAny(s, "\x00\r\n")
}

var uuid = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

type observation struct {
	EventID, Tool, Status, Login, Plan, Version string
	ObservedAt                                  time.Time
	ConfirmedAt                                 *time.Time
	CustodyID                                   *string
	ManualLogout                                bool
}

var observedProducts = map[string]string{
	"codex": "openai", "claude": "anthropic", "cursor": "cursor", "antigravity": "google",
}

type batch struct {
	OpID          string
	Reports       []observation
	Usage         []usageEvent
	UsageCoverage []usageCoverage
	OpenAIUsage   *openAIUsageInput
	AutoAssigned  bool
	ClaimAccount  bool
	Probe         bool
	PollLogout    bool
	ClaimLogout   *logoutTarget
	LogoutResult  *logoutResult
}

func (s service) sync(r *http.Request) (any, error) {
	body, e := io.ReadAll(r.Body)
	if e != nil {
		return nil, bad("同步请求过大")
	}
	ctx := r.Context()
	id, valid := signedDeviceID(r)
	denied := fault{401, "设备未授权、已停用或设备时间有误"}
	if !valid {
		return nil, denied
	}
	var v batch
	if e = decode(body, &v); e != nil {
		return nil, e
	}
	// Older clients use the observation ID as the operation ID for explicit confirmation.
	legacyClaim := !v.AutoAssigned && len(v.Reports) == 1 && v.OpID == v.Reports[0].EventID && v.Reports[0].ConfirmedAt != nil &&
		v.Reports[0].CustodyID != nil && strings.HasPrefix(r.Header.Get("Authorization"), "Bearer te_")
	claimRequest := v.ClaimAccount || legacyClaim
	if claimRequest {
		if len(v.Reports) != 1 || v.Probe || v.PollLogout || v.AutoAssigned || v.ClaimLogout != nil ||
			v.LogoutResult != nil || len(v.Usage) != 0 || len(v.UsageCoverage) != 0 {
			return nil, bad("领用请求只能包含一条登录记录")
		}
		o := v.Reports[0]
		if !uuid.MatchString(v.OpID) || !uuid.MatchString(o.EventID) || o.Status != "signed_in" ||
			o.ConfirmedAt == nil || o.CustodyID == nil || !short(strings.TrimSpace(o.Login), 320) {
			return nil, bad("领用记录无效，请重新检测账号")
		}
	}
	// Device polls and telemetry share this endpoint with explicit business changes.
	var change string
	switch {
	case claimRequest:
		change = "领用账号"
	case v.ClaimLogout != nil:
		change = "领取远程退出任务"
	case v.LogoutResult != nil:
		change = "回报远程退出结果"
	default:
		for _, report := range v.Reports {
			if report.ManualLogout {
				change = "登记本机退出"
				break
			}
		}
	}
	if e = s.beginOperation(ctx, change); e != nil {
		return nil, e
	}
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var device int64
	var initialKey string
	e = tx.QueryRow(ctx, `SELECT profile.device_id,coalesce(a.device_public_key,'') FROM agent_install a
JOIN device_profile profile ON profile.id=a.profile_id WHERE a.id=$1 AND a.revoked_at IS NULL`, id).Scan(&device, &initialKey)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, denied
	}
	if e != nil {
		return nil, e
	}
	var claim *employeeAccountClaim
	if claimRequest {
		if !validDeviceSignature(r, body, initialKey) {
			return nil, denied
		}
		claim, e = prepareEmployeeClaim(ctx, tx, r, id, v.OpID, v.Reports[0])
		if e != nil {
			return nil, e
		}
	}
	// Serialize synchronization with custody changes, offboarding and asset deactivation.
	var active bool
	e = tx.QueryRow(ctx, `SELECT retired_on IS NULL OR retired_on>`+teamTodaySQL+` FROM device WHERE id=$1 FOR SHARE`, device).Scan(&active)
	if errors.Is(e, pgx.ErrNoRows) || (e == nil && !active) {
		return nil, denied
	}
	if e != nil {
		return nil, e
	}
	var owner string
	var holder int
	var custodyID *int64
	var custodyStart *time.Time
	var departed bool
	e = tx.QueryRow(ctx, `SELECT coalesce(p.display_name,''),coalesce(p.id,0),h.id,h.started_at,coalesce(p.left_on<=`+teamTodaySQL+`,false)
FROM device d LEFT JOIN device_custody h ON h.device_id=d.id AND h.ended_at IS NULL
LEFT JOIN person p ON p.id=h.person_id
WHERE d.id=$1`, device).Scan(&owner, &holder, &custodyID, &custodyStart, &departed)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, denied
	}
	if e != nil {
		return nil, e
	}
	var pub string
	var profile int64
	e = tx.QueryRow(ctx, "SELECT coalesce(device_public_key,''),profile_id FROM agent_install WHERE id=$1 AND revoked_at IS NULL FOR UPDATE", id).Scan(&pub, &profile)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, denied
	}
	if e != nil {
		return nil, e
	}
	if !validDeviceSignature(r, body, pub) {
		return nil, denied
	}
	op := operationFor(ctx)
	op.device = int(device)
	op.target = "设备 #" + strconv.Itoa(int(device))
	custodyKey := ""
	if custodyID != nil {
		custodyKey = strconv.FormatInt(*custodyID, 10)
	}
	assignment := deviceAssignment{name: owner, custodyID: custodyKey, startedAt: custodyStart, departed: departed}
	if departed {
		assignment.name = ""
	}
	if claim != nil && (claim.person != holder || departed || custodyID == nil || *v.Reports[0].CustodyID != custodyKey) {
		return nil, fault{409, "设备领用关系已变更，请重新检测账号"}
	}
	if claim != nil {
		person, err := employeeSession(ctx, tx, r, id)
		if err != nil {
			return nil, err
		}
		if person != holder {
			return nil, fault{409, "员工身份已变更，请重新检测账号"}
		}
	}
	if v.OpenAIUsage != nil {
		if len(v.Reports) != 0 || len(v.Usage) != 0 || len(v.UsageCoverage) != 0 ||
			v.Probe || v.ClaimLogout != nil || v.PollLogout || v.LogoutResult != nil || v.AutoAssigned || claimRequest {
			return nil, bad("官方用量需单独同步")
		}
		person, err := employeeSession(ctx, tx, r, id)
		if err != nil {
			return nil, err
		}
		if custodyID == nil || person != holder || departed {
			return nil, fault{403, "仅可同步本人领用设备上的账号"}
		}
		var accountID int
		err = tx.QueryRow(ctx, `SELECT a.id FROM ai_account a JOIN provider p ON p.id=a.provider_id
 JOIN LATERAL (
   SELECT o.reported_login,o.result,o.confirmed_custody_id,o.observed_at
   FROM login_observation o JOIN endpoint ep ON ep.id=o.endpoint_id JOIN tool t ON t.id=ep.tool_id
   WHERE o.install_id=$1 AND t.provider_id=p.id AND t.code='codex' AND ep.surface='cli'
   ORDER BY o.observed_at DESC,o.event_id DESC LIMIT 1
 ) latest ON latest.result='signed_in' AND latest.confirmed_custody_id=$2 AND latest.observed_at>=now()-interval '35 minutes'
 CROSS JOIN LATERAL (SELECT $4::bigint AS device_id,p.id AS provider_id,a.login_label AS login) login_target
 WHERE p.code='openai' AND a.retired_at IS NULL AND lower(btrim(a.login_label))=lower(btrim(latest.reported_login))
 AND lower(btrim(a.login_label))=lower(btrim($3)) AND (`+usableDeviceLogin+`) FOR UPDATE OF a`, id, custodyID, v.OpenAIUsage.Login, device).Scan(&accountID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fault{403, "请先确认本机正在使用该账号"}
		}
		if err != nil {
			return nil, err
		}
		reply, err := saveOpenAIUsage(ctx, tx, accountID, *v.OpenAIUsage)
		if err != nil {
			return nil, err
		}
		return reply, tx.Commit(ctx)
	}
	if v.Probe {
		if len(v.Reports) != 0 || len(v.Usage) != 0 || len(v.UsageCoverage) != 0 || v.LogoutResult != nil || v.AutoAssigned {
			return nil, bad("状态查询不能包含上报记录")
		}
		if v.ClaimLogout != nil {
			claimed, e := claimDeviceLogout(ctx, tx, id, *v.ClaimLogout)
			if e != nil {
				return nil, e
			}
			return map[string]bool{"claimed": claimed}, tx.Commit(ctx)
		}
		if v.PollLogout {
			tasks, e := pollDeviceLogout(ctx, tx, id)
			if e != nil {
				return nil, e
			}
			assignment.logoutTasks = tasks
		}
		return deviceSyncResult(ctx, tx, id, device, "current", assignment, true)
	}
	if !uuid.MatchString(v.OpID) || len(v.Reports) > 8 || len(v.Usage) > 64 || len(v.UsageCoverage) > 32 {
		return nil, bad("批次资料无效")
	}
	confirmedByEmployee := claim != nil
	var assignedLogins map[string]bool
	if v.AutoAssigned {
		if len(v.Reports) == 0 || len(v.Usage) != 0 || len(v.UsageCoverage) != 0 || v.LogoutResult != nil {
			return nil, bad("自动同步批次只能包含已分配账号")
		}
		person, err := employeeSession(ctx, tx, r, id)
		if err != nil {
			return nil, err
		}
		if person != holder || departed {
			return nil, fault{403, "本机领用人与当前员工身份不一致"}
		}
		accounts, err := readObjects(ctx, tx, assignedEmployeeAccounts, person)
		if err != nil {
			return nil, err
		}
		assignedLogins = make(map[string]bool, len(accounts))
		for _, account := range accounts {
			assignedLogins[account["providerCode"].(string)+"/"+strings.ToLower(strings.TrimSpace(account["login"].(string)))] = true
		}
		confirmedByEmployee = true
	}
	for _, o := range v.Reports {
		if !confirmedByEmployee && o.ConfirmedAt != nil && strings.HasPrefix(r.Header.Get("Authorization"), "Bearer te_") {
			person, err := employeeSession(ctx, tx, r, id)
			if err != nil {
				return nil, err
			}
			if holder != person || departed {
				return nil, fault{403, "本机领用人与当前员工身份不一致"}
			}
			confirmedByEmployee = true
			break
		}
	}
	tag, e := tx.Exec(ctx, "INSERT INTO sync_receipt(install_id,op_id) VALUES($1,$2) ON CONFLICT DO NOTHING", id, v.OpID)
	if e != nil {
		return nil, e
	}
	if tag.RowsAffected() == 0 {
		return deviceSyncResult(ctx, tx, id, device, "duplicate", assignment, len(v.Reports) > 0)
	}
	for _, o := range v.Reports {
		statuses := map[string]bool{"signed_in": true, "signed_out": true, "unavailable": true, "not_found": true, "installed": true}
		provider, supported := observedProducts[o.Tool]
		if !uuid.MatchString(o.EventID) || !supported || !statuses[o.Status] || len(o.Login) > 320 || len(o.Plan) > 80 || len(o.Version) > 100 || o.ObservedAt.IsZero() || o.ObservedAt.After(time.Now().Add(5*time.Minute)) || (o.Status != "signed_in" && (o.Login != "" || o.Plan != "")) {
			return nil, bad("检测记录无效")
		}
		if o.ManualLogout && o.Status != "signed_out" {
			return nil, bad("手动退出只能登记为未登录")
		}
		o.Login = strings.TrimSpace(o.Login)
		if o.Status == "signed_in" && o.CustodyID != nil && *o.CustodyID != custodyKey {
			continue
		}
		if v.AutoAssigned {
			if o.Status != "signed_in" || custodyStart == nil || o.ObservedAt.Before(*custodyStart) ||
				!assignedLogins[provider+"/"+strings.ToLower(o.Login)] {
				continue
			}
			o.ConfirmedAt = &o.ObservedAt
		}
		if !confirmedByEmployee {
			o.ConfirmedAt = nil
		}
		if o.ConfirmedAt != nil && (o.Status != "signed_in" || !short(o.Login, 320) || o.ConfirmedAt.IsZero() || o.ConfirmedAt.After(time.Now().Add(5*time.Minute))) {
			return nil, bad("账号确认记录无效")
		}
		// A queued observation can still describe the login after a handover.
		// Only the confirmation belonging to the locked custody period can be saved.
		if o.ConfirmedAt != nil && ((o.CustodyID != nil && *o.CustodyID != custodyKey) ||
			(custodyStart != nil && (o.ConfirmedAt.Before(*custodyStart) || o.ObservedAt.Before(*custodyStart)))) {
			o.ConfirmedAt = nil
		}
		var ep int64
		surface := "cli"
		if o.Tool == "cursor" || o.Tool == "antigravity" {
			surface = "desktop"
		}
		e = tx.QueryRow(ctx, `INSERT INTO endpoint(profile_id,tool_id,surface,tool_version) SELECT $1,id,$5,nullif($3,'') FROM tool WHERE code=$2 AND provider_id=(SELECT id FROM provider WHERE code=$4)
  ON CONFLICT(profile_id,tool_id,surface,instance_key) DO UPDATE SET tool_version=coalesce(excluded.tool_version,endpoint.tool_version) RETURNING id`, profile, o.Tool, o.Version, provider, surface).Scan(&ep)
		if e != nil {
			return nil, e
		}
		if claim != nil {
			var stale bool
			e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM login_observation
 WHERE install_id=$1 AND ((event_id=$2 AND (endpoint_id<>$3 OR observed_at<$4 OR result<>'signed_in'
 OR lower(btrim(reported_login)) IS DISTINCT FROM lower($5)))
 OR (endpoint_id=$3 AND observed_at>$6 AND result IN ('signed_in','signed_out')
 AND (result='signed_out' OR lower(btrim(reported_login)) IS DISTINCT FROM lower($5)))))`,
				id, o.EventID, ep, custodyStart, o.Login, o.ObservedAt).Scan(&stale)
			if e != nil {
				return nil, e
			}
			if stale || o.ConfirmedAt == nil {
				return nil, fault{409, "设备登录已变化，请重新检测账号"}
			}
			if e = claim.grant(ctx, tx, device); e != nil {
				return nil, e
			}
		}
		if departed {
			o.ConfirmedAt = nil
		} else if o.Status == "signed_in" && o.Login != "" && (o.ConfirmedAt != nil || custodyID != nil) {
			var allowed bool
			e = tx.QueryRow(ctx, `SELECT `+usableDeviceLogin+` FROM (SELECT $1::bigint AS device_id,
 p.id AS provider_id,$2::text AS login FROM provider p WHERE p.code=$3) login_target`, device, o.Login, provider).Scan(&allowed)
			if e != nil {
				return nil, e
			}
			if !allowed {
				if claim != nil {
					return nil, fault{409, "该账号当前无法在此设备上领用"}
				}
				if v.AutoAssigned {
					continue
				}
				o.ConfirmedAt = nil
			} else if custodyStart != nil && !o.ObservedAt.Before(*custodyStart) {
				// A new observation does not require another confirmation from the same holder.
				var previous *time.Time
				e = tx.QueryRow(ctx, `SELECT min(confirmed_at) FROM login_observation
 WHERE install_id=$1 AND endpoint_id=$2 AND confirmed_custody_id=$3
 AND lower(btrim(reported_login))=lower(btrim($4)) AND confirmed_at<=$5`, id, ep, custodyID, o.Login, o.ObservedAt).Scan(&previous)
				if e != nil {
					return nil, e
				}
				if previous != nil {
					o.ConfirmedAt = previous
				}
			}
		}
		var confirmedCustody *int64
		if o.ConfirmedAt != nil {
			confirmedCustody = custodyID
		}
		_, e = tx.Exec(ctx, `INSERT INTO login_observation(install_id,event_id,endpoint_id,observed_at,result,reported_login,detected_plan,confirmed_at,confirmed_custody_id,manual_logout) VALUES($1,$2,$3,$4,$5,nullif($6,''),nullif($7,''),$8,$9,$11)
        ON CONFLICT(install_id,event_id) DO UPDATE SET confirmed_at=excluded.confirmed_at,confirmed_custody_id=excluded.confirmed_custody_id
        WHERE login_observation.confirmed_at IS NULL AND excluded.confirmed_at IS NOT NULL
        AND login_observation.endpoint_id=excluded.endpoint_id AND login_observation.result='signed_in'
        AND login_observation.reported_login=excluded.reported_login
        AND ($10::timestamptz IS NULL OR login_observation.observed_at >= $10)`, id, o.EventID, ep, o.ObservedAt, o.Status, o.Login, o.Plan, o.ConfirmedAt, confirmedCustody, custodyStart, o.ManualLogout)
		if e != nil {
			return nil, e
		}
	}
	if e = storeUsage(ctx, tx, profile, v.Usage); e != nil {
		return nil, e
	}
	if e = storeUsageCoverage(ctx, tx, profile, v.UsageCoverage); e != nil {
		return nil, e
	}
	if v.LogoutResult != nil {
		if v.LogoutResult.Outcome == "verified" {
			if len(v.Reports) != 1 || v.Reports[0].Tool != v.LogoutResult.Tool || v.Reports[0].Status != "signed_out" {
				return nil, bad("缺少退出后的未登录检测结果")
			}
		}
		if e = recordDeviceLogout(ctx, tx, id, *v.LogoutResult); e != nil {
			return nil, e
		}
	}
	if _, e = tx.Exec(ctx, "UPDATE agent_install SET last_sync_at=now() WHERE id=$1", id); e != nil {
		return nil, e
	}
	return deviceSyncResult(ctx, tx, id, device, "accepted", assignment, len(v.Reports) > 0)
}

type row struct {
	InstallID, EmployeeNo, Name, Host, OS, UserLabel       string
	LastSync                                               *time.Time
	Tool, Status, Login, Plan                              *string
	ObservedAt                                             *time.Time
	ConfirmedAt                                            *time.Time
	DeviceID, Provider, Surface, AgentVersion, ToolVersion *string
	AccountRetired, InactiveBinding                        bool
	ObservationID                                          *string
	PriorCustody                                           bool
	LoginBlocked                                           bool
}

func (s service) inventory(r *http.Request) (any, error) {
	rows, e := s.db.Query(r.Context(), `SELECT a.id::text,coalesce(p.employee_no,''),coalesce(p.display_name,''),coalesce(a.host_name,asset.label),a.os_family,coalesce(d.os_user_label,''),a.last_sync_at,t.name,x.result,x.reported_login,x.detected_plan,x.observed_at,
 CASE WHEN x.confirmed_custody_id IS NOT DISTINCT FROM x.custody_id
 AND (x.historical OR p.left_on IS NULL OR p.left_on>`+teamTodaySQL+`) THEN x.confirmed_at END,
 d.device_id::text,pv.name,ep.surface,a.agent_version,ep.tool_version,
 coalesce((SELECT ac.retired_at IS NOT NULL FROM ai_account ac WHERE ac.provider_id=pv.id AND lower(btrim(ac.login_label))=lower(btrim(x.reported_login))
 ORDER BY (ac.retired_at IS NULL) DESC,ac.id DESC LIMIT 1),false),
 (coalesce(x.historical,false) OR a.revoked_at IS NOT NULL
   OR (asset.retired_on IS NOT NULL AND asset.retired_on<=`+teamTodaySQL+`)),
 x.event_id::text,coalesce(x.historical,false),
 coalesce(x.result='signed_in' AND NOT x.historical AND NOT (`+usableDeviceLogin+`),false)
 FROM agent_install a JOIN device_profile d ON d.id=a.profile_id JOIN device asset ON asset.id=d.device_id
 LEFT JOIN device_custody current_holder ON current_holder.device_id=asset.id AND current_holder.ended_at IS NULL
 LEFT JOIN endpoint ep ON ep.profile_id=d.id LEFT JOIN tool t ON t.id=ep.tool_id LEFT JOIN provider pv ON pv.id=t.provider_id
 LEFT JOIN LATERAL (
   (SELECT o.*,current_holder.id AS custody_id,false AS historical
    FROM login_observation o WHERE o.install_id=a.id AND o.endpoint_id=ep.id
    ORDER BY o.observed_at DESC,o.event_id DESC LIMIT 1)
   UNION ALL
   (SELECT DISTINCT ON (o.confirmed_custody_id,lower(btrim(o.reported_login))) o.*,o.confirmed_custody_id,true
    FROM login_observation o JOIN device_custody former ON former.id=o.confirmed_custody_id
    WHERE o.install_id=a.id AND o.endpoint_id=ep.id AND former.ended_at IS NOT NULL
    ORDER BY o.confirmed_custody_id,lower(btrim(o.reported_login)),o.confirmed_at DESC,o.observed_at DESC,o.event_id DESC)
 ) x ON true
 LEFT JOIN LATERAL (SELECT asset.id AS device_id,pv.id AS provider_id,x.reported_login AS login) login_target ON true
 LEFT JOIN device_custody attributed ON attributed.id=coalesce(x.custody_id,current_holder.id)
 LEFT JOIN person p ON p.id=attributed.person_id
 WHERE NOT EXISTS (SELECT FROM token_profile_alias x WHERE x.source_profile_id=d.id AND a.revoked_at IS NOT NULL)
 ORDER BY p.employee_no,a.enrolled_at, t.name`)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []row{}
	for rows.Next() {
		var v row
		if e = rows.Scan(&v.InstallID, &v.EmployeeNo, &v.Name, &v.Host, &v.OS, &v.UserLabel, &v.LastSync, &v.Tool, &v.Status, &v.Login, &v.Plan, &v.ObservedAt, &v.ConfirmedAt, &v.DeviceID, &v.Provider, &v.Surface, &v.AgentVersion, &v.ToolVersion, &v.AccountRetired, &v.InactiveBinding, &v.ObservationID, &v.PriorCustody, &v.LoginBlocked); e != nil {
			return nil, e
		}
		out = append(out, v)
	}
	return out, rows.Err()
}
func migrate(ctx context.Context, db *pgxpool.Pool) error {
	tx, e := db.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(43182155)"); e != nil {
		return e
	}
	if _, e = tx.Exec(ctx, "CREATE TABLE IF NOT EXISTS app_migration(version int PRIMARY KEY)"); e != nil {
		return e
	}
	for idx, path := range []string{
		"数据库结构.sql",
		"db/migrations/002_enrollment.sql",
		"db/migrations/003_observation_confirmation.sql",
		"db/migrations/004_account_registration.sql",
		"db/migrations/005_subscription_expiry.sql",
		"db/migrations/006_token_events.sql",
		"db/migrations/007_wallet.sql",
		"db/migrations/008_staff_assets.sql",
		"db/migrations/009_automatic_reporting.sql",
		"db/migrations/010_subscription_tasks.sql",
		"db/migrations/011_account_activity.sql",
		"db/migrations/012_identity_and_workflow.sql",
		"db/migrations/013_confirmation_custody.sql",
		"db/migrations/014_remote_logout.sql",
		"db/migrations/015_handover.sql",
		"db/migrations/016_member_logout.sql",
		"db/migrations/017_offboard_logout.sql",
		"db/migrations/018_daily_token_usage.sql",
		"db/migrations/019_employee_login.sql",
		"db/migrations/020_account_products.sql",
		"db/migrations/021_manual_logout.sql",
		"db/migrations/022_account_claim_review.sql",
		"db/migrations/023_restore_legacy_claims.sql",
		"db/migrations/024_openai_account_usage.sql",
		"db/migrations/025_finalize_openai_usage.sql",
		"db/migrations/026_idle_account_tasks.sql",
		"db/migrations/027_offboard_logout_tasks.sql",
		"db/migrations/028_onboarding_accounts.sql",
		"db/migrations/029_account_users.sql",
		"db/migrations/030_operation_log.sql",
		"db/migrations/031_token_device_attribution.sql",
		"db/migrations/032_business_operation_log.sql",
	} {
		var done bool
		if e = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM app_migration WHERE version=$1)", idx+1).Scan(&done); e != nil {
			return e
		}
		if done {
			continue
		}
		b, e := assets.Schema.ReadFile(path)
		if e != nil {
			return e
		}
		src := string(b)
		if idx == 0 {
			_, src, _ = strings.Cut(src, "BEGIN;")
			src = strings.TrimSuffix(strings.TrimSpace(src), "COMMIT;")
		}
		if _, e = tx.Exec(ctx, src); e != nil {
			return fmt.Errorf("migration %d: %w", idx+1, e)
		}
		if _, e = tx.Exec(ctx, "INSERT INTO app_migration VALUES($1)", idx+1); e != nil {
			return e
		}
	}
	return tx.Commit(ctx)
}
func main() {
	ctx := context.Background()
	dsn := os.Getenv("DATABASE_URL")
	key := os.Getenv("TEAM_ADMIN_KEY")
	addr := os.Getenv("TEAM_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:18473"
	}
	demoToken := os.Getenv("TEAM_DEMO_TOKEN")
	if demoToken != "" {
		host, port, err := net.SplitHostPort(addr)
		if err != nil || host != "127.0.0.1" || port == "18473" || port == "18475" || len(demoToken) != 64 {
			log.Fatal("演示服务需要独立的本机地址和有效的会话标识")
		}
	}
	if dsn == "" || len(key) < 32 {
		log.Fatal("需要 DATABASE_URL 和至少 32 字符的 TEAM_ADMIN_KEY")
	}
	db, e := pgxpool.New(ctx, dsn)
	if e != nil {
		log.Fatal("invalid database configuration")
	}
	defer db.Close()
	if e = migrate(ctx, db); e != nil {
		log.Fatal(e)
	}
	password := os.Getenv("TEAM_ADMIN_PASSWORD")
	if password == "" {
		password = "123456"
	}
	s := service{db: db, adminKey: key, adminPassword: password}
	go s.refreshDailyUsage()
	go s.reconcileOnboardingWork()
	mux := http.NewServeMux()
	employeeMux := http.NewServeMux()
	health := wrap(func(r *http.Request) (any, error) {
		result := map[string]any{"ok": true}
		if demoToken != "" {
			result["mode"] = "demo"
		}
		return result, db.Ping(r.Context())
	})
	mux.HandleFunc("GET /health", health)
	employeeMux.HandleFunc("GET /health", health)
	route := func(pattern, action, target string, h handler) {
		mux.HandleFunc(pattern, wrap(s.logged(action, target, h)))
	}
	employeeRoute := func(pattern, action, target string, h handler) {
		handle := wrap(s.logged(action, target, h))
		mux.HandleFunc(pattern, handle)
		employeeMux.HandleFunc(pattern, handle)
	}
	route("GET /v1/admin/operation-log", "", "日志", s.admin(s.operationLog))
	route("POST /v1/admin/sign-in", "", "管理台", s.admin(adminSessionOK))
	route("POST /v1/admin/sign-out", "", "管理台", s.admin(adminSessionOK))
	route("GET /v1/admin/overview", "", "工作台", s.admin(s.overview))
	route("GET /v1/admin/token-usage", "", "用量", s.admin(s.tokenUsage))
	csvExport := wrap(s.logged("", "业务数据", s.admin(s.exportCSV)))
	mux.HandleFunc("GET /v1/admin/export-csv", func(w http.ResponseWriter, r *http.Request) {
		deadline := time.Now().Add(5 * time.Minute)
		ctx, cancel := context.WithDeadline(r.Context(), deadline)
		defer cancel()
		_ = http.NewResponseController(w).SetWriteDeadline(deadline)
		csvExport(w, r.WithContext(ctx))
	})
	route("GET /v1/admin/export", "", "业务数据", s.admin(s.exportData))
	route("GET /v1/admin/tasks", "", "待办", s.admin(s.tasks))
	route("GET /v1/admin/onboarding-defaults", "", "入职设置", s.admin(s.onboardingDefaults))
	route("POST /v1/admin/onboarding-defaults", "修改入职设置", "入职设置", s.admin(s.saveOnboardingDefaults))
	route("POST /v1/admin/tasks/resolve", "处理待办", "待办", s.admin(s.resolveTask))
	route("GET /v1/admin/accounts", "", "账号", s.admin(s.accounts))
	route("GET /v1/admin/account-activity", "", "账号", s.admin(s.accountActivity))
	route("GET /v1/admin/accounts/{id}/members", "", "账号", s.admin(s.accountMembers))
	route("GET /v1/admin/accounts/{id}/daily-usage", "", "账号", s.admin(s.accountDailyUsage))
	route("POST /v1/admin/accounts/{id}/openai-usage", "更新账号官方用量", "账号", s.admin(s.syncOpenAIAccountUsage))
	route("POST /v1/admin/accounts/{id}/members", "变更账号使用人", "账号", s.admin(s.changeAccountMembers))
	route("GET /v1/admin/device-logouts", "", "设备", s.admin(s.deviceLogoutStatuses))
	route("POST /v1/admin/device-logouts", "发起远程退出", "设备", s.admin(s.requestDeviceLogout))
	route("POST /v1/admin/accounts", "登记账号", "账号", s.admin(s.saveAccount))
	route("POST /v1/admin/accounts/observed", "登记检测账号", "账号", s.admin(s.ensureObservedAccount))
	route("POST /v1/admin/accounts/{id}/edit", "编辑账号", "账号", s.admin(s.saveAccount))
	route("POST /v1/admin/accounts/{id}/activity", "登记账号操作", "账号", s.admin(s.recordAccountActivity))
	route("POST /v1/admin/accounts/retire", "停用账号", "账号", s.admin(s.retireAccount))
	route("POST /v1/admin/accounts/reactivate", "恢复账号", "账号", s.admin(s.reactivateAccount))
	route("GET /v1/admin/subscriptions", "", "订阅", s.admin(s.subscriptions))
	route("POST /v1/admin/subscriptions", "新增订阅", "订阅", s.admin(s.createSubscription(false)))
	route("POST /v1/admin/subscriptions/create-and-post", "保存订阅并入账", "订阅", s.admin(s.createSubscription(true)))
	route("POST /v1/admin/subscriptions/{id}/edit", "修改订阅", "订阅", s.admin(s.updateSubscription))
	route("POST /v1/admin/subscriptions/{id}/attach", "关联订阅账号", "订阅", s.admin(s.attachSubscriptionAccount))
	route("POST /v1/admin/subscriptions/{id}/post", "登记订阅支出", "订阅", s.admin(s.postSubscription))
	route("POST /v1/admin/subscriptions/{id}/renewal", "修改续费状态", "订阅", s.admin(s.updateRenewal))
	route("GET /v1/admin/wallet", "", "财务", s.admin(s.wallet))
	route("POST /v1/admin/wallet/deposits", "登记入金", "流水", s.admin(s.depositWallet))
	route("GET /v1/admin/directory", "", "名录", s.admin(s.directory))
	route("POST /v1/admin/people/{id}/access", "变更访问权限", "人员", s.admin(s.personAccess))
	route("GET /v1/admin/people/{id}/checklist", "", "人员", s.admin(s.checklist))
	route("GET /v1/admin/people/{id}/account-memberships", "", "人员", s.admin(s.personAccountHistory))
	route("POST /v1/admin/people/{id}/checklist", "生成交接清单", "人员", s.admin(s.prepareChecklist))
	route("POST /v1/admin/people/{id}/checklist/{work}", "登记交接进度", "人员", s.admin(s.recordChecklist))
	employeeRoute("GET /v1/me/accounts", "", "账号", s.myAccounts)
	employeeRoute("POST /v1/employee/identity", "", "员工", s.employeeIdentity)
	route("POST /v1/admin/people", "新增人员", "人员", s.admin(s.savePerson))
	route("POST /v1/admin/people/{id}/edit", "编辑人员", "人员", s.admin(s.savePerson))
	route("POST /v1/admin/people/{id}/offboard", "登记离职", "人员", s.admin(s.offboardPerson))
	route("POST /v1/admin/devices", "新增设备", "设备", s.admin(s.saveDevice))
	route("POST /v1/admin/devices/{id}/edit", "编辑设备", "设备", s.admin(s.saveDevice))
	route("POST /v1/admin/devices/{id}/deactivate", "停用设备", "设备", s.admin(s.deactivateDevice))
	route("GET /v1/admin/devices/{id}/handover", "", "设备", s.admin(s.deviceHandover))
	route("POST /v1/admin/devices/{id}/handover", "移交设备", "设备", s.admin(s.transferDevice))
	route("GET /v1/admin/inventory", "", "设备", s.admin(s.inventory))
	employeeRoute("POST /v1/device-registration", "登记客户端", "设备", s.registerDevice)
	employeeRoute("POST /v1/device-sync", "", "设备", s.sync)
	serve := func(address string, handler http.Handler) {
		srv := http.Server{Addr: address, Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second}
		log.Printf("team inventory listening on %s", address)
		log.Fatal(srv.ListenAndServe())
	}
	if demoToken != "" {
		expected := sha256.Sum256([]byte(demoToken))
		serve(addr, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			provided := sha256.Sum256([]byte(r.Header.Get("X-Team-Demo")))
			if subtle.ConstantTimeCompare(expected[:], provided[:]) != 1 {
				respond(w, http.StatusForbidden, map[string]string{"error": "演示会话无效"})
				return
			}
			mux.ServeHTTP(w, r)
		}))
		return
	}
	if os.Getenv("TEAM_REMOTE_EMPLOYEES") == "1" {
		go serve("127.0.0.1:18475", employeeMux)
	}
	serve(addr, mux)
}
