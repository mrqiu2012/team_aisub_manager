package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
)

type logoutTarget struct {
	RequestID string
	Tool      string
}

type logoutResult struct {
	logoutTarget
	Outcome string
}

func (target logoutTarget) valid() bool {
	return uuid.MatchString(target.RequestID) && (target.Tool == "codex" || target.Tool == "claude")
}

type deviceLogoutRequest struct {
	Operation, Provider, Login string
	DeviceID                   int64
}

var noLogoutTarget = fault{409, "该设备没有此账号可远程退出的登录记录"}

func (s service) requestDeviceLogout(r *http.Request) (any, error) {
	var v deviceLogoutRequest
	if e := input(r, &v); e != nil {
		return nil, e
	}
	v.Login = strings.ToLower(strings.TrimSpace(v.Login))
	if !uuid.MatchString(v.Operation) || !short(v.Login, 320) || !short(v.Provider, 100) || v.DeviceID <= 0 {
		return nil, bad("远程退出目标无效")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var enabled bool
	e = tx.QueryRow(ctx, `SELECT retired_on IS NULL OR retired_on>`+teamTodaySQL+` FROM device WHERE id=$1 FOR UPDATE`, v.DeviceID).Scan(&enabled)
	if errors.Is(e, pgx.ErrNoRows) || (e == nil && !enabled) {
		return nil, fault{409, "设备不存在或已停用"}
	}
	if e != nil {
		return nil, e
	}
	operationFor(ctx).target = fmt.Sprintf("设备 #%d", v.DeviceID)
	id, e := enqueueDeviceLogout(ctx, tx, v, 0)
	if e != nil {
		return nil, e
	}
	return map[string]string{"id": id}, tx.Commit(ctx)
}

func enqueueDeviceLogout(ctx context.Context, tx pgx.Tx, v deviceLogoutRequest, former int) (string, error) {
	v.Login = strings.ToLower(strings.TrimSpace(v.Login))
	var existing string
	e := tx.QueryRow(ctx, `SELECT r.id::text FROM device_logout_request r JOIN provider p ON p.id=r.provider_id
WHERE r.device_id=$1 AND p.name=$2 AND r.login=$3
  AND (r.id=nullif($4,'')::uuid OR EXISTS (SELECT FROM v_device_logout_status t WHERE t.request_id=r.id AND t.status IN ('queued','running')))
  AND ($5::bigint=0 OR EXISTS(SELECT FROM device_custody h WHERE h.id=r.custody_id AND h.ended_at IS NULL AND h.person_id=$5))
ORDER BY r.requested_at DESC LIMIT 1`, v.DeviceID, v.Provider, v.Login, v.Operation, former).Scan(&existing)
	if e == nil {
		return existing, nil
	}
	if !errors.Is(e, pgx.ErrNoRows) {
		return "", e
	}
	e = tx.QueryRow(ctx, `INSERT INTO device_logout_request(id,device_id,custody_id,account_id,provider_id,login,requested_by)
SELECT coalesce(nullif($1,'')::uuid,gen_random_uuid()),d.id,h.id,ac.id,pv.id,$4,$5
FROM device d JOIN provider pv ON pv.name=$3
LEFT JOIN device_custody h ON h.device_id=d.id AND h.ended_at IS NULL
LEFT JOIN LATERAL (
 SELECT a.id,a.retired_at FROM ai_account a WHERE a.provider_id=pv.id AND lower(btrim(a.login_label))=$4
 ORDER BY (a.retired_at IS NULL) DESC,a.id DESC LIMIT 1
) ac ON true
WHERE d.id=$2 AND (d.retired_on IS NULL OR d.retired_on>`+teamTodaySQL+`)
  AND ($6::bigint=0 OR h.person_id=$6)
ON CONFLICT (id) DO NOTHING RETURNING id::text`, v.Operation, v.DeviceID, v.Provider, v.Login, actorID(ctx), former).Scan(&v.Operation)
	if errors.Is(e, pgx.ErrNoRows) {
		if former > 0 {
			return "", noLogoutTarget
		}
		return "", fault{409, "设备领用状态或远程退出请求已变化"}
	}
	if e != nil {
		return "", e
	}
	tag, e := tx.Exec(ctx, `INSERT INTO device_logout_target(request_id,install_id,tool_id)
SELECT DISTINCT r.id,a.id,t.id FROM device_logout_request r
JOIN device_profile dp ON dp.device_id=r.device_id
JOIN agent_install a ON a.profile_id=dp.id AND a.revoked_at IS NULL AND a.device_public_key IS NOT NULL
JOIN endpoint ep ON ep.profile_id=dp.id
JOIN tool t ON t.id=ep.tool_id AND t.provider_id=r.provider_id AND t.code IN ('codex','claude')
JOIN LATERAL (
 SELECT result,reported_login FROM login_observation o WHERE o.install_id=a.id AND o.endpoint_id=ep.id
 ORDER BY observed_at DESC,event_id DESC LIMIT 1
) o ON true
WHERE r.id=$1 AND o.result='signed_in' AND lower(btrim(o.reported_login))=r.login`, v.Operation)
	if e != nil {
		return "", e
	}
	if tag.RowsAffected() == 0 {
		if _, e = tx.Exec(ctx, "DELETE FROM device_logout_request WHERE id=$1", v.Operation); e != nil {
			return "", e
		}
		return "", noLogoutTarget
	}
	return v.Operation, nil
}

func enqueueCleanupLogout(ctx context.Context, tx pgx.Tx, work int, request deviceLogoutRequest, former int) (bool, error) {
	id, e := enqueueDeviceLogout(ctx, tx, request, former)
	if errors.Is(e, noLogoutTarget) {
		return false, nil
	}
	if e != nil {
		return false, e
	}
	_, e = tx.Exec(ctx, "UPDATE login_cleanup SET logout_request_id=$2 WHERE work_id=$1", work, id)
	return e == nil, e
}

func (s service) deviceLogoutStatuses(r *http.Request) (any, error) {
	provider, login := r.URL.Query().Get("provider"), strings.ToLower(strings.TrimSpace(r.URL.Query().Get("login")))
	if !short(provider, 100) || !short(login, 320) {
		return nil, bad("账号标识无效")
	}
	return readObjects(r.Context(), s.db, `SELECT r.request_id::text AS id,r.device_id::text AS "deviceId",d.label AS device,
 r.install_id::text AS "installId",r.status,r.requested_at AS "requestedAt"
FROM v_device_logout_status r JOIN provider p ON p.id=r.provider_id JOIN device d ON d.id=r.device_id
WHERE p.name=$1 AND r.login=$2 AND r.request_id IN (
 SELECT DISTINCT ON (device_id) id FROM device_logout_request
 WHERE provider_id=p.id AND login=$2 ORDER BY device_id,requested_at DESC,id DESC
) ORDER BY r.requested_at DESC,r.install_id,r.tool_id`, provider, login)
}

func pollDeviceLogout(ctx context.Context, tx pgx.Tx, install string) ([]map[string]any, error) {
	return readObjects(ctx, tx, `SELECT v.request_id::text AS "requestId",t.code AS tool,v.login
FROM v_device_logout_status v JOIN tool t ON t.id=v.tool_id
WHERE v.install_id=$1 AND v.status IN ('queued','running')
  AND (v.started_at IS NULL OR v.started_at<clock_timestamp()-interval '2 minutes')
ORDER BY v.requested_at LIMIT 1`, install)
}

func claimDeviceLogout(ctx context.Context, tx pgx.Tx, install string, target logoutTarget) (bool, error) {
	if !target.valid() {
		return false, bad("退出目标无效")
	}
	tag, e := tx.Exec(ctx, `UPDATE device_logout_target t SET started_at=clock_timestamp()
FROM v_device_logout_status v JOIN tool tool ON tool.id=v.tool_id
WHERE t.request_id=v.request_id AND t.install_id=v.install_id AND t.tool_id=v.tool_id
 AND t.request_id=$1 AND t.install_id=$2 AND tool.code=$3 AND v.status IN ('queued','running')
 AND (t.started_at IS NULL OR t.started_at<clock_timestamp()-interval '2 minutes')`, target.RequestID, install, target.Tool)
	return tag.RowsAffected() == 1, e
}

func recordDeviceLogout(ctx context.Context, tx pgx.Tx, install string, result logoutResult) error {
	if !result.valid() {
		return bad("退出回执目标无效")
	}
	switch result.Outcome {
	case "verified", "account_changed", "unverified", "manual_required", "failed":
	default:
		return bad("退出回执状态无效")
	}
	// Serialize receipts for the same request so the last verified target can close its cleanup task.
	if _, e := tx.Exec(ctx, `SELECT r.id FROM device_logout_request r WHERE r.id=$1 AND EXISTS(
SELECT FROM device_logout_target t WHERE t.request_id=r.id AND t.install_id=$2) FOR UPDATE`, result.RequestID, install); e != nil {
		return e
	}
	tag, e := tx.Exec(ctx, `UPDATE device_logout_target t SET finished_at=clock_timestamp(),outcome=$4
FROM tool WHERE tool.id=t.tool_id AND tool.code=$3 AND t.request_id=$1 AND t.install_id=$2
 AND t.outcome IS NULL AND t.started_at IS NOT NULL`, result.RequestID, install, result.Tool, result.Outcome)
	if e != nil {
		return e
	}
	if tag.RowsAffected() == 1 {
		if result.Outcome == "verified" {
			return finishVerifiedCleanup(ctx, tx, result.RequestID)
		}
		return nil
	}
	var alreadyRecorded bool
	e = tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM device_logout_target t JOIN tool ON tool.id=t.tool_id
WHERE t.request_id=$1 AND t.install_id=$2 AND tool.code=$3 AND t.outcome=$4)`, result.RequestID, install, result.Tool, result.Outcome).Scan(&alreadyRecorded)
	if e == nil && !alreadyRecorded {
		return fault{409, "退出任务不属于此设备或尚未领取"}
	}
	return e
}

func finishVerifiedCleanup(ctx context.Context, tx pgx.Tx, request string) error {
	var device int64
	e := tx.QueryRow(ctx, `SELECT r.device_id FROM device_logout_request r
WHERE r.id=$1 AND EXISTS(SELECT FROM login_cleanup c WHERE c.logout_request_id=r.id)`, request).Scan(&device)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil
	}
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `UPDATE work_item w SET state='done',closed_at=now(),resolution='员工端已核验远程退出',
 dedup_key=dedup_key||':'||w.id::text FROM login_cleanup c WHERE c.work_id=w.id AND w.state='open'
 AND c.logout_request_id=$2 AND NOT EXISTS(
 SELECT FROM device_logout_target t WHERE t.request_id=$2 AND t.outcome IS DISTINCT FROM 'verified')
 AND NOT EXISTS (SELECT FROM (`+deviceLogins+`) l WHERE l.provider_id=c.provider_id
  AND lower(btrim(l.login))=lower(btrim(c.login_label)))`, device, request)
	return e
}

const offboardLogoutProgress = `CROSS JOIN LATERAL (
 SELECT ARRAY(SELECT status FROM v_device_logout_status WHERE request_id=c.logout_request_id) AS statuses
) logout`

// Any failed target needs attention. With no active targets, open work also covers
// unsupported logins and reports that could not verify the whole device.
const offboardLogoutManual = `(
 NOT (logout.statuses && ARRAY['queued','running'])
 OR EXISTS (SELECT FROM unnest(logout.statuses) AS target(status)
   WHERE target.status NOT IN ('queued','running','verified'))
)`

const manualOffboardLogoutNote = "已确认手动退出"

func resolveOffboardLogout(ctx context.Context, tx pgx.Tx, id int) error {
	var state string
	var note *string
	var manual bool
	e := tx.QueryRow(ctx, `SELECT w.state,w.resolution,`+offboardLogoutManual+`
FROM login_cleanup c JOIN work_item w ON w.id=c.work_id
`+offboardLogoutProgress+`
WHERE w.id=$1 AND c.offboard_person_id IS NOT NULL FOR UPDATE OF w`, id).Scan(&state, &note, &manual)
	if errors.Is(e, pgx.ErrNoRows) {
		return fault{404, "离职退出待办不存在"}
	}
	if e != nil {
		return e
	}
	if state == "done" && note != nil && *note == manualOffboardLogoutNote {
		return nil
	}
	if state != "open" || !manual {
		return fault{409, "退出任务已处理或仍在自动执行，请刷新后核对"}
	}
	if _, e = tx.Exec(ctx, `UPDATE work_item SET state='done',closed_at=now(),resolution=$2,
 assigned_to=$3,dedup_key=dedup_key||':'||id::text WHERE id=$1`, id, manualOffboardLogoutNote, actorID(ctx)); e != nil {
		return e
	}
	return auditChange(ctx, tx, "admin.confirm_offboard_logout", "work_item", id, map[string]string{"result": "manual_logout_confirmed"})
}
