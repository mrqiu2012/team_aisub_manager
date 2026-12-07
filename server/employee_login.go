package main

import (
	"context"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
)

const activeEmployee = "(p.left_on IS NULL OR p.left_on>" + teamTodaySQL + ")"
const defaultEmployeePassword = "123456"
const employeeChoiceSQL = `SELECT p.employee_no AS no,p.display_name AS name,
EXISTS(SELECT FROM employee_password c WHERE c.person_id=p.id) AS "hasPassword"
FROM person p WHERE ` + activeEmployee

type employeeQueryer interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func employeeSession(ctx context.Context, db employeeQueryer, r *http.Request, install string) (int, error) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer te_")
	if !ok || len(token) != 43 {
		return 0, fault{401, "请先确认员工身份"}
	}
	var id int
	err := db.QueryRow(ctx, `SELECT p.id FROM employee_session s JOIN person p ON p.id=s.person_id
JOIN agent_install a ON a.id=s.install_id JOIN device_profile dp ON dp.id=a.profile_id JOIN device d ON d.id=dp.device_id
WHERE s.token_digest=$1 AND ($2='' OR s.install_id::text=$2)
AND s.expires_at>now() AND a.revoked_at IS NULL
AND (d.retired_on IS NULL OR d.retired_on>`+teamTodaySQL+`) AND `+activeEmployee,
		digest("te_"+token), install).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, fault{401, "员工登录已失效，请重新登录"}
	}
	if err == nil {
		operationFor(ctx).person = id
	}
	return id, err
}

type employeeIdentityInput struct {
	Action, Search, No, Password string
}

func (s service) employeeIdentity(r *http.Request) (any, error) {
	ctx := r.Context()
	body, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, bad("身份请求过大")
	}
	install, signed := signedDeviceID(r)
	if !signed {
		return nil, fault{401, "请先登记本机"}
	}
	var pub string
	var device int
	var active bool
	err = s.db.QueryRow(ctx, `SELECT coalesce(a.device_public_key,''),d.id,
 a.revoked_at IS NULL AND (d.retired_on IS NULL OR d.retired_on>`+teamTodaySQL+`)
FROM agent_install a
JOIN device_profile dp ON dp.id=a.profile_id JOIN device d ON d.id=dp.device_id
WHERE a.id=$1`, install).Scan(&pub, &device, &active)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fault{410, "本机的设备登记已清除，请重新登记"}
	}
	if err != nil {
		return nil, err
	}
	if !active || !validDeviceSignature(r, body, pub) {
		return nil, fault{401, "设备签名无效或设备已停用"}
	}
	var v employeeIdentityInput
	if err = decode(body, &v); err != nil {
		return nil, err
	}
	op := operationFor(ctx)
	op.device = device
	switch v.Action {
	case "choices":
		return readObjects(ctx, s.db, employeeChoiceSQL+` ORDER BY p.display_name,p.employee_no`)
	case "search":
		v.Search = strings.TrimSpace(v.Search)
		if !short(v.Search, 100) {
			return nil, bad("请输入完整姓名或工号")
		}
		return readObjects(ctx, s.db, employeeChoiceSQL+` AND (p.employee_no=$1 OR p.display_name=$1)
ORDER BY (p.employee_no=$1) DESC,p.employee_no LIMIT 12`, v.Search)
	case "login":
		return s.employeeSignIn(ctx, install, v)
	case "profile":
		person, err := employeeSession(ctx, s.db, r, install)
		if err != nil {
			return nil, err
		}
		return s.employeeProfile(ctx, device, person)
	case "claim":
		if err := s.beginOperation(ctx, "领用设备"); err != nil {
			return nil, err
		}
		return s.claimEmployeeDevice(r, install, device)
	case "logout":
		token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		var person int
		err := s.db.QueryRow(ctx, "DELETE FROM employee_session WHERE token_digest=$1 AND install_id=$2 RETURNING person_id", digest(token), install).Scan(&person)
		if errors.Is(err, pgx.ErrNoRows) {
			err = nil
		} else if err == nil {
			op.person = person
		}
		return map[string]bool{"ok": true}, err
	default:
		return nil, bad("无法识别员工身份操作")
	}
}

func (s service) employeeSignIn(ctx context.Context, install string, v employeeIdentityInput) (any, error) {
	if !short(v.No, 60) || len(v.Password) > 128 || strings.TrimSpace(v.Password) == "" {
		return nil, bad("请填写工号和密码")
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	var id int
	err = tx.QueryRow(ctx, `SELECT p.id FROM person p WHERE p.employee_no=$1 AND `+activeEmployee+` FOR UPDATE`, v.No).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fault{401, "身份不可用，请核对工号"}
	}
	if err != nil {
		return nil, err
	}
	var salt, stored []byte
	var locked bool
	var failures int
	err = tx.QueryRow(ctx, `SELECT salt,password_digest,failures,coalesce(retry_at>now(),false) FROM employee_password WHERE person_id=$1`, id).
		Scan(&salt, &stored, &failures, &locked)
	hasPassword := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	if locked {
		return nil, fault{429, "尝试次数过多，请 15 分钟后再试"}
	}
	hash := digest(v.Password)
	if hasPassword {
		hash, err = pbkdf2.Key(sha256.New, v.Password, salt, 600000, 32)
		if err != nil {
			return nil, err
		}
	} else {
		stored = digest(defaultEmployeePassword)
	}
	if subtle.ConstantTimeCompare(hash, stored) != 1 {
		if !hasPassword {
			return nil, fault{401, "工号或密码错误"}
		}
		if _, err := tx.Exec(ctx, `UPDATE employee_password SET failures=CASE WHEN failures>=4 THEN 0 ELSE failures+1 END,
retry_at=CASE WHEN failures>=4 THEN now()+interval '15 minutes' END WHERE person_id=$1`, id); err != nil {
			return nil, err
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return nil, fault{401, "工号或密码错误"}
	} else if failures != 0 {
		if _, err := tx.Exec(ctx, "UPDATE employee_password SET failures=0,retry_at=NULL WHERE person_id=$1", id); err != nil {
			return nil, err
		}
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return nil, err
	}
	token := "te_" + base64.RawURLEncoding.EncodeToString(secret)
	_, err = tx.Exec(ctx, `INSERT INTO employee_session(person_id,install_id,token_digest,expires_at)
VALUES($1,$2,$3,now()+interval '30 days') ON CONFLICT(person_id,install_id)
DO UPDATE SET token_digest=excluded.token_digest,expires_at=excluded.expires_at`, id, install, digest(token))
	if err != nil {
		return nil, err
	}
	operationFor(ctx).person = id
	return map[string]string{"token": token}, tx.Commit(ctx)
}

const employeeDeviceRelation = `CASE
 WHEN EXISTS (SELECT FROM device_custody h WHERE h.device_id=d.id AND h.ended_at IS NULL AND h.person_id=$2) THEN 'mine'
 WHEN NOT EXISTS (SELECT FROM device_custody h WHERE h.device_id=d.id)
 AND EXISTS (SELECT FROM audit_event a WHERE a.action='auto_register' AND a.entity_name='device' AND a.entity_key=d.id::text)
 THEN 'unassigned' ELSE 'review' END`

const assignedEmployeeAccounts = `SELECT v.code AS "providerCode",a.login_label AS login
FROM ai_account a JOIN provider v ON v.id=a.provider_id
JOIN v_assigned_account_people p ON p.account_id=a.id AND p.person_id=$1
WHERE a.retired_at IS NULL ORDER BY v.code,a.login_label`

func (s service) employeeProfile(ctx context.Context, device, person int) (any, error) {
	var name, no, job, relationship string
	var custody *string
	err := s.db.QueryRow(ctx, `SELECT p.display_name,p.employee_no,coalesce(p.job_code,''),`+employeeDeviceRelation+`,
 (SELECT h.id::text FROM device_custody h WHERE h.device_id=d.id AND h.ended_at IS NULL AND h.person_id=p.id)
FROM device d CROSS JOIN person p WHERE d.id=$1 AND p.id=$2 AND `+activeEmployee, device, person).
		Scan(&name, &no, &job, &relationship, &custody)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fault{401, "员工身份已失效"}
	}
	if err != nil {
		return nil, err
	}
	devices, err := readObjects(ctx, s.db, `SELECT d.id,d.label AS name,d.os_family AS os,
 d.id=$1 AS local,max(a.last_sync_at) AS "lastSync"
FROM device d JOIN device_custody h ON h.device_id=d.id AND h.ended_at IS NULL AND h.person_id=$2
LEFT JOIN device_profile dp ON dp.device_id=d.id LEFT JOIN agent_install a ON a.profile_id=dp.id AND a.revoked_at IS NULL
WHERE (d.retired_on IS NULL OR d.retired_on>`+teamTodaySQL+`) GROUP BY d.id ORDER BY local DESC,d.label,d.id`, device, person)
	if err != nil {
		return nil, err
	}
	accounts, err := readObjects(ctx, s.db, assignedEmployeeAccounts, person)
	if err != nil {
		return nil, err
	}
	return map[string]any{"id": person, "name": name, "no": no, "job": job, "device": relationship, "custodyId": custody, "devices": devices, "assignedAccounts": accounts}, nil
}

func (s service) claimEmployeeDevice(r *http.Request, install string, device int) (any, error) {
	ctx := r.Context()
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	person, err := employeeSession(ctx, tx, r, install)
	if err != nil {
		return nil, err
	}
	var personID int
	err = tx.QueryRow(ctx, "SELECT p.id FROM person p WHERE p.id=$1 AND "+activeEmployee+" FOR SHARE", person).Scan(&personID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fault{401, "员工身份已失效"}
	}
	if err != nil {
		return nil, err
	}
	var relationship string
	err = tx.QueryRow(ctx, "SELECT "+employeeDeviceRelation+" FROM device d WHERE d.id=$1 AND (d.retired_on IS NULL OR d.retired_on>"+teamTodaySQL+") FOR UPDATE", device, person).Scan(&relationship)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && relationship == "review") {
		return nil, fault{409, "请联系管理员处理设备移交"}
	}
	if err != nil {
		return nil, err
	}
	if relationship == "unassigned" {
		if err = setCustody(ctx, tx, device, person); err != nil {
			return nil, err
		}
		if err = auditChange(ctx, tx, "employee.claim_device", "device", device, map[string]int{"personId": person}); err != nil {
			return nil, err
		}
	}
	return map[string]bool{"ok": true}, tx.Commit(ctx)
}
