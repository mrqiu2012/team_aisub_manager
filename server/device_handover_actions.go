package main

import (
	"context"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

type handoverLogin struct {
	ProviderID int `db:"provider_id" json:"-"`
	Provider   string
	Login      string
	AccountID  int `db:"account_id"`
}

func transferDeviceLogins(ctx context.Context, tx pgx.Tx, device, former int, v custodyChange) (map[string]int, error) {
	result := map[string]int{"pending": 0, "logoutQueued": 0, "retained": 0}
	if former == 0 {
		_, e := changeCustody(ctx, tx, device, former, v)
		return result, e
	}
	rows, e := tx.Query(ctx, `SELECT l.provider_id,l.provider,l.login,coalesce(l.account_id,0) AS account_id
FROM (`+deviceLogins+`) l ORDER BY l.provider_id,lower(btrim(l.login))`, device)
	if e != nil {
		return nil, e
	}
	logins, e := pgx.CollectRows(rows, pgx.RowToStructByName[handoverLogin])
	if e != nil {
		return nil, e
	}
	matches := slices.EqualFunc(logins, v.ExpectedLogins, func(actual, expected handoverLogin) bool {
		return actual.AccountID == expected.AccountID && actual.Provider == expected.Provider &&
			strings.EqualFold(strings.TrimSpace(actual.Login), strings.TrimSpace(expected.Login))
	})
	if v.ExpectedLogins == nil || !matches {
		return nil, fault{409, "设备登录账号已变更，请重新打开移交页面核对"}
	}
	if v.LoginAction == "keep" {
		for _, login := range logins {
			if e = keepHandoverLogin(ctx, tx, device, former, v.PersonID, login); e != nil {
				return nil, e
			}
		}
		result["retained"] = len(logins)
	}
	if e = updateDeviceCustody(ctx, tx, device, former, v.PersonID); e != nil {
		return nil, e
	}
	if v.LoginAction == "logout" {
		// Bind these requests to the new custody so the handover itself won't cancel them.
		for _, login := range logins {
			work, err := queueLoginCleanup(ctx, tx, device, former, v.PersonID, login.AccountID,
				login.ProviderID, login.Login, "设备移交")
			if err != nil {
				return nil, err
			}
			if work == 0 {
				continue
			}
			result["pending"]++
			queued, err := enqueueCleanupLogout(ctx, tx, work, deviceLogoutRequest{
				Provider: login.Provider, Login: login.Login, DeviceID: int64(device),
			}, v.PersonID)
			if err != nil {
				return nil, err
			}
			if queued {
				result["logoutQueued"]++
			}
		}
	}
	e = auditChange(ctx, tx, "admin.transfer_device", "device", device, map[string]any{
		"before": former, "after": v.PersonID, "loginAction": v.LoginAction, "result": result,
	})
	return result, e
}

func keepHandoverLogin(ctx context.Context, tx pgx.Tx, device, former, recipient int, login handoverLogin) error {
	var running bool
	e := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM v_device_logout_status
 WHERE device_id=$1 AND provider_id=$2 AND login=lower(btrim($3)) AND status='running')`,
		device, login.ProviderID, login.Login).Scan(&running)
	if e != nil {
		return e
	}
	if running {
		return fault{409, "设备正在退出此账号，请稍后重新核对登录"}
	}
	if login.AccountID > 0 {
		if e = adoptHandoverAccount(ctx, tx, device, former, recipient, login.AccountID); e != nil {
			return e
		}
	}
	_, e = tx.Exec(ctx, `UPDATE work_item w SET state='cancelled',closed_at=now(),resolution='设备移交，保留登录',
 dedup_key=dedup_key||':'||w.id::text FROM login_cleanup c WHERE c.work_id=w.id AND w.device_id=$1
 AND w.state='open' AND c.provider_id=$2 AND lower(btrim(c.login_label))=lower(btrim($3))`,
		device, login.ProviderID, login.Login)
	return e
}

func adoptHandoverAccount(ctx context.Context, tx pgx.Tx, device, former, recipient, id int) error {
	var ownership string
	var mode, address string
	var authorized, current []int
	e := tx.QueryRow(ctx, `SELECT ownership,coalesce(use_mode,'individual'),login_label,
 ARRAY(SELECT person_id FROM v_account_access_people WHERE account_id=$1 ORDER BY person_id),
 ARRAY(SELECT person_id FROM account_grant WHERE account_id=$1 AND ended_at IS NULL ORDER BY person_id)
 FROM ai_account WHERE id=$1 AND retired_at IS NULL`, id).Scan(&ownership, &mode, &address, &authorized, &current)
	if e != nil {
		return e
	}
	if len(authorized) > 0 && !slices.Contains(authorized, former) && !slices.Contains(authorized, recipient) {
		return fault{409, address + " 已分配给其他人员，请先核对账号详情中的使用人"}
	}
	next := []int{recipient}
	if mode == "shared_login" || ownership == "personal" || len(authorized) > 1 {
		for _, person := range authorized {
			if person != recipient {
				next = append(next, person)
			}
		}
	}
	slices.Sort(next)
	if slices.Equal(current, next) {
		return nil
	}
	var removed []int
	for _, person := range current {
		if !slices.Contains(next, person) {
			removed = append(removed, person)
		}
	}
	if e = replaceAccountGrants(ctx, tx, id, next, removed); e != nil {
		return e
	}
	return auditChange(ctx, tx, "admin.change_account_members", "ai_account", id, map[string]any{
		"expected": current, "members": next, "deviceId": device,
	})
}
