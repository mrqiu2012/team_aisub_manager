package main

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

type employeeAccountClaim struct {
	person, provider, tool, id int
	login, ownership           string
	managed                    bool
}

// Lock in personnel, account, device order, consistent with administrative actions.
func prepareEmployeeClaim(ctx context.Context, tx pgx.Tx, r *http.Request, install, operation string, o observation) (*employeeAccountClaim, error) {
	person, err := employeeSession(ctx, tx, r, install)
	if err != nil {
		return nil, err
	}
	var holder int
	err = tx.QueryRow(ctx, "SELECT p.id FROM person p WHERE p.id=$1 AND "+activeEmployee+" FOR SHARE", person).Scan(&holder)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fault{401, "员工身份已失效"}
	}
	if err != nil {
		return nil, err
	}
	claim := employeeAccountClaim{person: holder, login: strings.TrimSpace(o.Login)}
	err = tx.QueryRow(ctx, `SELECT t.id,p.id FROM tool t JOIN provider p ON p.id=t.provider_id
 WHERE t.code=$1 AND p.code=$2`, o.Tool, observedProducts[o.Tool]).Scan(&claim.tool, &claim.provider)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, bad("不支持此产品的账号领用")
	}
	if err != nil {
		return nil, err
	}
	const match = `FROM ai_account WHERE provider_id=$1 AND lower(btrim(login_label))=lower($2)`
	matches, err := readObjects(ctx, tx, `SELECT id,ownership,members_managed_at IS NOT NULL AS managed `+match+`
 AND retired_at IS NULL ORDER BY id LIMIT 2 FOR NO KEY UPDATE`, claim.provider, claim.login)
	if err != nil {
		return nil, err
	}
	if len(matches) > 1 {
		return nil, fault{409, "匹配到多个账号，请联系管理员核对"}
	}
	if len(matches) == 1 {
		row := matches[0]
		claim.id = int(row["id"].(int64))
		claim.ownership = row["ownership"].(string)
		claim.managed = row["managed"].(bool)
		return &claim, nil
	}
	if err = lockAccountIdentity(ctx, tx, claim.provider, claim.login); err != nil {
		return nil, err
	}
	var exists, retired bool
	err = tx.QueryRow(ctx, `SELECT coalesce(bool_or(retired_at IS NULL),false),coalesce(bool_or(retired_at IS NOT NULL),false) `+match,
		claim.provider, claim.login).Scan(&exists, &retired)
	if err != nil {
		return nil, err
	}
	if exists {
		var replay bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM sync_receipt WHERE install_id=$1 AND op_id=$2)`,
			install, operation).Scan(&replay); err != nil {
			return nil, err
		}
		if replay {
			return &claim, nil
		}
		return nil, fault{409, "账号使用关系刚刚更新，请重试领用"}
	}
	if retired {
		return nil, fault{409, "该账号已停用，请联系管理员"}
	}
	return &claim, nil
}

func (c *employeeAccountClaim) grant(ctx context.Context, tx pgx.Tx, device int64) error {
	var blocked bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM login_cleanup lc JOIN work_item w ON w.id=lc.work_id
 WHERE w.device_id=$1 AND lc.provider_id=$2 AND lower(btrim(lc.login_label))=lower($3) AND w.state='open')`,
		device, c.provider, c.login).Scan(&blocked)
	if err != nil {
		return err
	}
	if blocked {
		return fault{409, "该设备的登录待清理，请联系管理员"}
	}

	auditCtx := context.WithValue(ctx, principalContextKey{}, principal{id: c.person, role: "employee"})
	if c.id == 0 {
		err = tx.QueryRow(ctx, `INSERT INTO ai_account(provider_id,primary_tool_id,login_label,ownership,use_mode)
 VALUES($1,$2,$3,'unknown','individual') RETURNING id`, c.provider, c.tool, c.login).Scan(&c.id)
		if err != nil {
			return err
		}
		if err = auditAccount(auditCtx, tx, "bootstrap_admin.create_account", c.id, struct {
			registration
			Source string `json:"source"`
		}{
			registration: registration{Tool: c.tool, Login: c.login, Ownership: "unknown", Mode: "individual", CurrentUser: c.person},
			Source:       "employee",
		}); err != nil {
			return err
		}
	} else {
		var members []int
		if err = tx.QueryRow(ctx, `SELECT ARRAY(SELECT person_id FROM v_assigned_account_people
 WHERE account_id=$1 ORDER BY person_id)`, c.id).Scan(&members); err != nil {
			return err
		}
		if slices.Contains(members, c.person) {
			return nil
		}
		if c.ownership == "personal" {
			return fault{409, "该账号为个人持有，请联系管理员核对使用权限"}
		}
		if len(members) > 0 {
			return fault{409, "该账号已分配给其他人员，请联系管理员核对使用权限"}
		}
		if c.managed {
			return fault{409, "该账号由管理员指定使用人，请联系管理员核对使用权限"}
		}
	}
	if _, err = tx.Exec(ctx, "INSERT INTO account_grant(account_id,person_id,started_at) VALUES($1,$2,now())", c.id, c.person); err != nil {
		return err
	}
	if err = auditAccount(auditCtx, tx, "employee.claim_account", c.id, map[string]int64{"deviceId": device}); err != nil {
		return err
	}
	return completeOnboardingWork(auditCtx, tx, c.id, 0)
}
