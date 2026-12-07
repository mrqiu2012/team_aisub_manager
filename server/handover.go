package main

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"

	"github.com/jackc/pgx/v5"
)

const accountMemberHistory = `SELECT g.person_id AS "personId",p.display_name AS name,p.employee_no AS no,
 g.started_at AS "startedAt",g.ended_at AS "endedAt"
 FROM account_grant g JOIN person p ON p.id=g.person_id WHERE g.account_id=$1
 ORDER BY "endedAt" DESC NULLS FIRST,"startedAt" DESC NULLS LAST,"personId"`

func (s service) accountMembers(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	return readObjects(r.Context(), s.db, accountMemberHistory, id)
}

func (s service) personAccountHistory(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	return readObjects(r.Context(), s.db, `SELECT a.login_label AS login,p.name AS provider,g.started_at AS "startedAt",g.ended_at AS "endedAt"
 FROM account_grant g JOIN ai_account a ON a.id=g.account_id JOIN provider p ON p.id=a.provider_id
 WHERE g.person_id=$1 AND g.ended_at IS NOT NULL ORDER BY g.ended_at DESC`, id)
}

type memberChange struct {
	Expected, Members []int
	LogoutRemoved     bool
}

func hasValidIDs(ids []int) bool {
	if len(ids) > 100 {
		return false
	}
	slices.Sort(ids)
	for i, id := range ids {
		if id <= 0 || (i > 0 && id == ids[i-1]) {
			return false
		}
	}
	return true
}

func (s service) changeAccountMembers(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	var v memberChange
	if e = input(r, &v); e != nil {
		return nil, e
	}
	if v.Expected == nil || v.Members == nil || !hasValidIDs(v.Expected) || !hasValidIDs(v.Members) {
		return nil, bad("请核对使用人")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var provider int
	var login, vendor string
	e = tx.QueryRow(ctx, `SELECT a.provider_id,a.login_label,p.name
 FROM ai_account a JOIN provider p ON p.id=a.provider_id WHERE a.id=$1 AND a.retired_at IS NULL FOR UPDATE OF a`,
		id).Scan(&provider, &login, &vendor)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{404, "账号已停用或不存在"}
	}
	if e != nil {
		return nil, e
	}
	var current []int
	if e = tx.QueryRow(ctx, `SELECT ARRAY(SELECT person_id FROM account_grant WHERE account_id=$1 AND ended_at IS NULL ORDER BY person_id)`, id).Scan(&current); e != nil {
		return nil, e
	}
	if !slices.Equal(current, v.Expected) {
		return nil, fault{409, "使用人成员已变更，请重新打开核对"}
	}
	if slices.Equal(current, v.Members) {
		return map[string]int{"pending": 0, "logoutQueued": 0}, tx.Commit(ctx)
	}
	for _, p := range v.Members {
		if !slices.Contains(current, p) {
			if e = activeStaff(ctx, tx, p); e != nil {
				return nil, e
			}
		}
	}
	var removed []int
	for _, p := range current {
		if !slices.Contains(v.Members, p) {
			removed = append(removed, p)
		}
	}
	if e = replaceAccountGrants(ctx, tx, id, v.Members, removed); e != nil {
		return nil, e
	}
	var pending, logoutQueued int
	for _, p := range removed {
		devices, queryErr := readObjects(ctx, tx, `SELECT h.device_id AS id FROM device_custody h JOIN device d ON d.id=h.device_id
 WHERE h.person_id=$1 AND h.ended_at IS NULL AND (d.retired_on IS NULL OR d.retired_on>`+teamTodaySQL+`)`, p)
		if queryErr != nil {
			return nil, queryErr
		}
		for _, d := range devices {
			device := d["id"].(int64)
			work, cleanupErr := queueLoginCleanup(ctx, tx, int(device), p, 0, id, provider, login, "账号使用人变更")
			if cleanupErr != nil {
				return nil, cleanupErr
			}
			if work > 0 {
				pending++
				if v.LogoutRemoved {
					queued, logoutErr := enqueueCleanupLogout(ctx, tx, work, deviceLogoutRequest{Provider: vendor, Login: login, DeviceID: device}, p)
					if logoutErr != nil {
						return nil, logoutErr
					}
					if queued {
						logoutQueued++
					}
				}
			}
		}
	}
	if e = auditChange(ctx, tx, "admin.change_account_members", "ai_account", id, v); e != nil {
		return nil, e
	}
	return map[string]int{"pending": pending, "logoutQueued": logoutQueued}, tx.Commit(ctx)
}

func replaceAccountGrants(ctx context.Context, tx pgx.Tx, id int, members, removed []int) error {
	var e error
	if _, e = tx.Exec(ctx, `UPDATE account_grant SET ended_at=greatest(statement_timestamp(),started_at+interval '1 microsecond')
 WHERE account_id=$1 AND ended_at IS NULL AND NOT (person_id=ANY($2::bigint[]))`, id, members); e != nil {
		return e
	}
	if len(removed) > 0 {
		if _, e = tx.Exec(ctx, `UPDATE account_use SET ended_at=greatest(statement_timestamp(),started_at+interval '1 microsecond')
 WHERE account_id=$1 AND ended_at IS NULL AND person_id=ANY($2::bigint[])`, id, removed); e != nil {
			return e
		}
	}
	if _, e = tx.Exec(ctx, `INSERT INTO account_grant(account_id,person_id,started_at)
 SELECT $1,n,statement_timestamp() FROM unnest($2::bigint[]) n WHERE NOT EXISTS (
   SELECT FROM account_grant WHERE account_id=$1 AND person_id=n AND ended_at IS NULL)`, id, members); e != nil {
		return e
	}
	if _, e = tx.Exec(ctx, "UPDATE ai_account SET members_managed_at=coalesce(members_managed_at,statement_timestamp()) WHERE id=$1", id); e != nil {
		return e
	}
	if _, e = tx.Exec(ctx, `UPDATE work_item w SET state='cancelled',closed_at=now(),resolution='已恢复账号使用权限',
 dedup_key=dedup_key||':'||w.id::text FROM login_cleanup c WHERE c.work_id=w.id AND w.account_id=$1
 AND w.state='open' AND w.receiver_id IS NULL AND w.subject_person_id=ANY($2::bigint[])`, id, members); e != nil {
		return e
	}
	return completeOnboardingWork(ctx, tx, id, 0)
}

func activeStaff(ctx context.Context, tx pgx.Tx, person int) error {
	if person == 0 {
		return nil
	}
	var active bool
	e := tx.QueryRow(ctx, `SELECT left_on IS NULL OR left_on>`+teamTodaySQL+` FROM person WHERE id=$1`, person).Scan(&active)
	if errors.Is(e, pgx.ErrNoRows) || (e == nil && !active) {
		return bad("请选择在职人员")
	}
	return e
}

// Keep the latest definite login status when a scan could not read an entry.
const deviceLogins = `SELECT DISTINCT ON (t.provider_id,lower(btrim(last_login.reported_login)))
 t.provider_id,p.name AS provider,last_login.reported_login AS login,a.id AS account_id
 FROM device_profile dp JOIN agent_install ai ON ai.profile_id=dp.id AND ai.revoked_at IS NULL
 JOIN endpoint ep ON ep.profile_id=dp.id JOIN tool t ON t.id=ep.tool_id JOIN provider p ON p.id=t.provider_id
 JOIN LATERAL (SELECT o.result,o.reported_login,o.observed_at FROM login_observation o
   WHERE o.install_id=ai.id AND o.endpoint_id=ep.id AND o.result IN ('signed_in','signed_out')
   ORDER BY o.observed_at DESC,o.event_id DESC LIMIT 1) last_login ON true
 LEFT JOIN ai_account a ON a.provider_id=t.provider_id AND a.retired_at IS NULL AND lower(btrim(a.login_label))=lower(btrim(last_login.reported_login))
 WHERE dp.device_id=$1 AND last_login.result='signed_in' AND nullif(btrim(last_login.reported_login),'') IS NOT NULL
 ORDER BY t.provider_id,lower(btrim(last_login.reported_login)),last_login.observed_at DESC`

func queueLoginCleanup(ctx context.Context, tx pgx.Tx, device, former, receiver, account, provider int, login, reason string) (int, error) {
	// A unique open key covers both routes and prevents duplicating a pending task
	// when a device and account move together. Closed work stays in history.
	var current bool
	e := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM (`+deviceLogins+`) l
 WHERE l.provider_id=$2 AND lower(btrim(l.login))=lower(btrim($3)))`, device, provider, login).Scan(&current)
	if e != nil || !current {
		return 0, e
	}
	fallback := actorID(ctx)
	const key = `'login-cleanup:'||md5($2::bigint::text||'/'||$6::bigint::text||'/'||lower(btrim($7)))`
	var work int
	e = tx.QueryRow(ctx, `INSERT INTO work_item(kind,subject_person_id,device_id,account_id,assigned_to,receiver_id,state,dedup_key)
 VALUES('review',$1,$2,nullif($3::bigint,0),$5,nullif($4::bigint,0),'open',
  `+key+`)
 ON CONFLICT(dedup_key) DO NOTHING RETURNING id`, former, device, account, receiver, fallback, provider, login).Scan(&work)
	if errors.Is(e, pgx.ErrNoRows) {
		e = tx.QueryRow(ctx, `SELECT id FROM work_item WHERE dedup_key='login-cleanup:'||
md5($1::bigint::text||'/'||$2::bigint::text||'/'||lower(btrim($3)))`, device, provider, login).Scan(&work)
		return work, e
	}
	if e != nil {
		return 0, e
	}
	_, e = tx.Exec(ctx, `INSERT INTO login_cleanup(work_id,provider_id,login_label,reason) VALUES($1,$2,$3,$4)`, work, provider, login, reason)
	return work, e
}

type custodyChange struct {
	CustodyID      int
	PersonID       int
	KeepAccountIDs []int
	LoginAction    string
	ExpectedLogins []handoverLogin
}

func (s service) deviceHandover(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	ctx := r.Context()
	tx, e := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var custodyID int
	e = tx.QueryRow(ctx, `SELECT coalesce(h.id,0) FROM device d LEFT JOIN device_custody h ON h.device_id=d.id AND h.ended_at IS NULL WHERE d.id=$1`, id).Scan(&custodyID)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{404, "设备不存在"}
	}
	if e != nil {
		return nil, e
	}
	history, e := readObjects(ctx, tx, `SELECT h.person_id AS "personId",p.display_name AS name,p.employee_no AS no,
 h.started_at AS "startedAt",h.ended_at AS "endedAt" FROM device_custody h JOIN person p ON p.id=h.person_id
 WHERE h.device_id=$1 ORDER BY h.started_at DESC`, id)
	if e != nil {
		return nil, e
	}
	logins, e := readObjects(ctx, tx, `SELECT l.provider,l.login,l.account_id AS "accountId",
 ARRAY(SELECT person_id FROM v_account_access_people WHERE account_id=l.account_id AND NOT EXISTS (
   SELECT FROM login_cleanup lc JOIN work_item w ON w.id=lc.work_id WHERE w.device_id=$1 AND w.state='open'
   AND lc.provider_id=l.provider_id AND lower(btrim(lc.login_label))=lower(btrim(l.login))) ORDER BY person_id) AS "allowedPeople"
 FROM (`+deviceLogins+`) l ORDER BY l.provider_id,lower(btrim(l.login))`, id)
	if e != nil {
		return nil, e
	}
	return map[string]any{"custodyId": custodyID, "history": history, "logins": logins}, tx.Commit(ctx)
}

func (s service) transferDevice(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	var v custodyChange
	if e = input(r, &v); e != nil {
		return nil, e
	}
	if v.CustodyID < 0 || v.PersonID <= 0 || !hasValidIDs(v.KeepAccountIDs) ||
		(v.LoginAction != "" && v.LoginAction != "logout" && v.LoginAction != "keep") {
		return nil, bad("请选择新领用人并核对保留的登录")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	if e = activeStaff(ctx, tx, v.PersonID); e != nil {
		return nil, e
	}
	if v.LoginAction != "" {
		var accounts []int
		for _, login := range v.ExpectedLogins {
			if login.AccountID > 0 {
				accounts = append(accounts, login.AccountID)
			}
		}
		if len(accounts) > 0 {
			if _, e = tx.Exec(ctx, `SELECT id FROM ai_account WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE`, accounts); e != nil {
				return nil, e
			}
		}
	}
	var retired bool
	e = tx.QueryRow(ctx, `SELECT retired_on IS NOT NULL AND retired_on<=`+teamTodaySQL+` FROM device WHERE id=$1 FOR UPDATE`, id).Scan(&retired)
	if errors.Is(e, pgx.ErrNoRows) || (e == nil && retired) {
		return nil, fault{404, "设备已停用或不存在"}
	}
	if e != nil {
		return nil, e
	}
	var current, former int
	if e = tx.QueryRow(ctx, `SELECT coalesce(h.id,0),coalesce(h.person_id,0) FROM device d
 LEFT JOIN device_custody h ON h.device_id=d.id AND h.ended_at IS NULL WHERE d.id=$1`, id).Scan(&current, &former); e != nil {
		return nil, e
	}
	if current != v.CustodyID || former == v.PersonID {
		return nil, fault{409, "设备领用人已变更，请重新打开移交页面"}
	}
	if v.LoginAction != "" {
		result, err := transferDeviceLogins(ctx, tx, id, former, v)
		if err != nil {
			return nil, err
		}
		return result, tx.Commit(ctx)
	}
	pending, e := changeCustody(ctx, tx, id, former, v)
	if e != nil {
		return nil, e
	}
	return map[string]int{"pending": pending}, tx.Commit(ctx)
}

func changeCustody(ctx context.Context, tx pgx.Tx, device, former int, v custodyChange) (int, error) {
	// Initial assignment may be made after automatic device reporting.
	if former == 0 {
		if e := setCustody(ctx, tx, device, v.PersonID); e != nil {
			return 0, e
		}
		return 0, auditChange(ctx, tx, "admin.transfer_device", "device", device, map[string]int{"before": 0, "after": v.PersonID})
	}
	if len(v.KeepAccountIDs) > 0 {
		// A concurrent member removal must see the new holder or be checked before keeping the login.
		if _, e := tx.Exec(ctx, `SELECT id FROM ai_account WHERE id=ANY($1::bigint[]) ORDER BY id FOR SHARE`, v.KeepAccountIDs); e != nil {
			return 0, e
		}
	}
	var granted int
	if e := tx.QueryRow(ctx, `SELECT count(*) FROM (`+deviceLogins+`) l WHERE l.account_id=ANY($2::bigint[])
 AND EXISTS(SELECT FROM v_account_access_people ap WHERE ap.account_id=l.account_id AND ap.person_id=$3)
 AND NOT EXISTS (SELECT FROM login_cleanup lc JOIN work_item w ON w.id=lc.work_id WHERE w.device_id=$1 AND w.state='open'
   AND lc.provider_id=l.provider_id AND lower(btrim(lc.login_label))=lower(btrim(l.login)))`, device, v.KeepAccountIDs, v.PersonID).Scan(&granted); e != nil {
		return 0, e
	}
	if granted != len(v.KeepAccountIDs) {
		return 0, fault{409, "部分账号已变更或新领用人未获配，请重新核对"}
	}
	logins, e := readObjects(ctx, tx, `SELECT provider_id,login,coalesce(account_id,0) AS account_id FROM (`+deviceLogins+`) l
 WHERE account_id IS NULL OR NOT (account_id=ANY(coalesce($2::bigint[],'{}')))`, device, v.KeepAccountIDs)
	if e != nil {
		return 0, e
	}
	pending := 0
	for _, l := range logins {
		work, err := queueLoginCleanup(ctx, tx, device, former, v.PersonID, int(l["account_id"].(int64)),
			int(l["provider_id"].(int64)), l["login"].(string), "设备移交")
		if err != nil {
			return 0, err
		}
		if work > 0 {
			pending++
		}
	}
	if e = updateDeviceCustody(ctx, tx, device, former, v.PersonID); e != nil {
		return 0, e
	}
	return pending, auditChange(ctx, tx, "admin.transfer_device", "device", device, map[string]any{
		"before": former, "after": v.PersonID, "keptAccountIds": v.KeepAccountIDs, "pending": pending,
	})
}

func updateDeviceCustody(ctx context.Context, tx pgx.Tx, device, former, recipient int) error {
	if _, e := tx.Exec(ctx, `UPDATE account_use u SET ended_at=greatest(statement_timestamp(),u.started_at+interval '1 microsecond')
 FROM endpoint ep JOIN device_profile dp ON dp.id=ep.profile_id
 WHERE ep.id=u.endpoint_id AND dp.device_id=$1 AND u.person_id=$2 AND u.ended_at IS NULL`, device, former); e != nil {
		return e
	}
	return setCustody(ctx, tx, device, recipient)
}

func resolveLoginCleanup(ctx context.Context, tx pgx.Tx, key, note string) (int, error) {
	var id int
	e := tx.QueryRow(ctx, `UPDATE work_item w SET state='done',closed_at=now(),resolution=$2,
 dedup_key=dedup_key||':'||w.id::text FROM login_cleanup c
 WHERE c.work_id=w.id AND c.offboard_person_id IS NULL AND w.dedup_key=$1 AND w.state='open' RETURNING w.id`, key, note).Scan(&id)
	if errors.Is(e, pgx.ErrNoRows) {
		return 0, fault{409, "该登录清理待办已处理或不存在"}
	}
	return id, e
}

// The same rule guards both received confirmations and the employee UI.
const usableDeviceLogin = `NOT EXISTS (SELECT FROM login_cleanup lc JOIN work_item w ON w.id=lc.work_id
 WHERE w.device_id=login_target.device_id AND lc.provider_id=login_target.provider_id AND lower(btrim(lc.login_label))=lower(btrim(login_target.login)) AND w.state='open')
 AND NOT EXISTS (SELECT FROM ai_account a WHERE a.provider_id=login_target.provider_id AND a.retired_at IS NULL
 AND (a.members_managed_at IS NOT NULL OR a.ownership='personal' OR (a.ownership='company' AND EXISTS(SELECT FROM account_grant g WHERE g.account_id=a.id AND g.ended_at IS NULL)))
 AND lower(btrim(a.login_label))=lower(btrim(login_target.login)) AND NOT EXISTS(SELECT FROM v_account_access_people p
 JOIN device_custody h ON h.device_id=login_target.device_id AND h.ended_at IS NULL AND h.person_id=p.person_id WHERE p.account_id=a.id))`

func cleanupKey(key string) bool {
	const prefix = "login-cleanup:"
	if len(key) != len(prefix)+32 || key[:len(prefix)] != prefix {
		return false
	}
	_, left := strconv.ParseUint(key[len(prefix):len(prefix)+16], 16, 64)
	_, right := strconv.ParseUint(key[len(prefix)+16:], 16, 64)
	return left == nil && right == nil
}
