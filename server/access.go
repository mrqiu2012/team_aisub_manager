package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
)

type principal struct {
	id   int
	role string
}
type principalContextKey struct{}

func actorID(ctx context.Context) any {
	if p, ok := ctx.Value(principalContextKey{}).(principal); ok && p.id != 0 {
		return p.id
	}
	return nil
}

func (s service) personPrincipal(r *http.Request) (principal, error) {
	if strings.HasPrefix(r.Header.Get("Authorization"), "Bearer te_") {
		id, err := employeeSession(r.Context(), s.db, r, "")
		return principal{id: id, role: "employee"}, err
	}
	key, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ta_")
	if !ok || len(key) != 43 {
		return principal{}, fault{401, "个人访问密钥无效或已停用"}
	}
	hash := sha256.Sum256([]byte("ta_" + key))
	var p principal
	e := s.db.QueryRow(r.Context(), `SELECT p.id,p.app_role FROM person_access a JOIN person p ON p.id=a.person_id
WHERE a.key_digest=$1 AND (p.left_on IS NULL OR p.left_on>`+teamTodaySQL+`)`, hash[:]).Scan(&p.id, &p.role)
	if errors.Is(e, pgx.ErrNoRows) {
		return principal{}, fault{401, "个人访问密钥无效或已停用"}
	}
	if e == nil {
		operationFor(r.Context()).person = p.id
	}
	return p, e
}

func (s service) personAccess(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	var v struct{ Role string }
	if e = input(r, &v); e != nil {
		return nil, e
	}
	if v.Role != "admin" && v.Role != "employee" && v.Role != "revoke" {
		return nil, bad("请选择人员权限")
	}
	ctx := r.Context()
	// Only the setup administrator can grant or manage another administrator.
	if actorID(ctx) != nil && v.Role == "admin" {
		return nil, fault{403, "请使用初始化管理员密钥授予管理员权限"}
	}
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var role string
	var active bool
	e = tx.QueryRow(ctx, `SELECT app_role,left_on IS NULL OR left_on>`+teamTodaySQL+` FROM person WHERE id=$1 FOR UPDATE`, id).Scan(&role, &active)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{404, "人员不存在"}
	}
	if e != nil {
		return nil, e
	}
	if role == "admin" && actorID(ctx) != nil {
		return nil, fault{403, "请使用初始化管理员密钥管理管理员权限"}
	}
	if v.Role != "revoke" && !active {
		return nil, bad("离职人员不能开通访问权限")
	}
	var key string
	if v.Role == "revoke" {
		if _, e = tx.Exec(ctx, `DELETE FROM person_access WHERE person_id=$1`, id); e != nil {
			return nil, e
		}
	} else {
		secret := make([]byte, 32)
		if _, e = rand.Read(secret); e != nil {
			return nil, e
		}
		key = "ta_" + base64.RawURLEncoding.EncodeToString(secret)
		digest := sha256.Sum256([]byte(key))
		if _, e = tx.Exec(ctx, `INSERT INTO person_access(person_id,key_digest) VALUES($1,$2)
ON CONFLICT(person_id) DO UPDATE SET key_digest=excluded.key_digest,issued_at=now()`, id, digest[:]); e != nil {
			return nil, e
		}
		if _, e = tx.Exec(ctx, `UPDATE person SET app_role=$2 WHERE id=$1`, id, v.Role); e != nil {
			return nil, e
		}
	}
	if e = auditChange(ctx, tx, "admin.person_access", "person", id, v); e != nil {
		return nil, e
	}
	return map[string]any{"key": key}, tx.Commit(ctx)
}

func (s service) myAccounts(r *http.Request) (any, error) {
	p, e := s.personPrincipal(r)
	if e != nil {
		return nil, e
	}
	ctx := r.Context()
	tx, e := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var name string
	e = tx.QueryRow(ctx, `SELECT display_name FROM person WHERE id=$1 AND (left_on IS NULL OR left_on>`+teamTodaySQL+`)`, p.id).Scan(&name)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{401, "人员访问权限已停用"}
	}
	if e != nil {
		return nil, e
	}
	accounts, e := readObjects(ctx, tx, `WITH known AS (
 SELECT a.id,a.provider_id,a.login_label AS login,tool.name AS tool,
   term.plan_label AS plan,sub.purchased_on::text AS purchased,sub.service_ends_on::text AS expiry
 FROM ai_account a LEFT JOIN tool ON tool.id=a.primary_tool_id
 LEFT JOIN LATERAL (SELECT subscription_id FROM seat_assignment sa WHERE sa.account_id=a.id
   AND tstzrange(sa.starts_at,sa.ends_at,'[)') @> now() ORDER BY sa.starts_at DESC LIMIT 1) seat ON true
 LEFT JOIN subscription sub ON sub.id=seat.subscription_id
 LEFT JOIN subscription_term term ON term.subscription_id=seat.subscription_id AND term.valid_to IS NULL
 WHERE a.retired_at IS NULL AND EXISTS (
   SELECT 1 FROM v_account_access_people g WHERE g.account_id=a.id AND g.person_id=$1)
), observed AS (
 SELECT t.provider_id,o.reported_login AS login,t.name AS tool,o.detected_plan AS plan,d.label AS device
 FROM device_custody h JOIN device d ON d.id=h.device_id
 JOIN device_profile dp ON dp.device_id=d.id JOIN agent_install ai ON ai.profile_id=dp.id AND ai.revoked_at IS NULL
 JOIN endpoint ep ON ep.profile_id=dp.id JOIN tool t ON t.id=ep.tool_id
 JOIN LATERAL (SELECT o.result,o.reported_login,o.detected_plan,o.observed_at,o.confirmed_custody_id FROM login_observation o
   WHERE o.install_id=ai.id AND o.endpoint_id=ep.id ORDER BY o.observed_at DESC,o.event_id DESC LIMIT 1) o ON true
 WHERE h.person_id=$1 AND h.ended_at IS NULL AND (d.retired_on IS NULL OR d.retired_on>`+teamTodaySQL+`)
 AND o.observed_at>=h.started_at AND o.result='signed_in' AND nullif(btrim(o.reported_login),'') IS NOT NULL
 AND (o.confirmed_custody_id=h.id OR EXISTS (SELECT 1 FROM known k WHERE k.provider_id=t.provider_id AND lower(btrim(k.login))=lower(btrim(o.reported_login))))
 AND NOT EXISTS (SELECT 1 FROM ai_account a WHERE a.provider_id=t.provider_id AND lower(btrim(a.login_label))=lower(btrim(o.reported_login))
     AND (a.retired_at IS NOT NULL OR a.members_managed_at IS NOT NULL OR a.ownership='personal')
     AND NOT EXISTS (SELECT 1 FROM known k WHERE k.provider_id=a.provider_id AND lower(btrim(k.login))=lower(btrim(a.login_label))))
 AND NOT EXISTS (SELECT 1 FROM login_cleanup lc JOIN work_item w ON w.id=lc.work_id
     WHERE w.device_id=d.id AND w.state='open' AND lc.provider_id=t.provider_id AND lower(btrim(lc.login_label))=lower(btrim(o.reported_login)))
), identities AS (
 SELECT provider_id,lower(btrim(login)) AS identity FROM known
 UNION SELECT provider_id,lower(btrim(login)) FROM observed WHERE NOT $2::boolean
)
SELECT p.name AS provider,coalesce(k.login,max(o.login)) AS login,coalesce(k.tool,max(o.tool)) AS tool,
  coalesce(k.plan,max(o.plan)) AS plan,k.purchased,k.expiry,
  ARRAY(SELECT DISTINCT d.device FROM observed d WHERE d.provider_id=i.provider_id AND lower(btrim(d.login))=i.identity ORDER BY d.device) AS devices
FROM identities i JOIN provider p ON p.id=i.provider_id
LEFT JOIN LATERAL (SELECT * FROM known k WHERE k.provider_id=i.provider_id AND lower(btrim(k.login))=i.identity ORDER BY id DESC LIMIT 1) k ON true
LEFT JOIN observed o ON o.provider_id=i.provider_id AND lower(btrim(o.login))=i.identity
GROUP BY p.name,i.provider_id,i.identity,k.login,k.tool,k.plan,k.purchased,k.expiry ORDER BY p.name,login`, p.id, strings.HasPrefix(r.Header.Get("Authorization"), "Bearer te_"))
	if e != nil {
		return nil, e
	}
	return map[string]any{"name": name, "accounts": accounts}, tx.Commit(ctx)
}
