package main

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

const directoryDeviceVisible = `NOT (d.retired_on IS NOT NULL AND EXISTS (
   SELECT FROM device_profile dp JOIN token_profile_alias x ON x.source_profile_id=dp.id WHERE dp.device_id=d.id
 ) AND NOT EXISTS (
   SELECT FROM device_profile dp WHERE dp.device_id=d.id
     AND NOT EXISTS (SELECT FROM token_profile_alias x WHERE x.source_profile_id=dp.id)
 ))`

func (s service) directory(r *http.Request) (any, error) {
	ctx := r.Context()
	tx, e := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	people, e := readObjects(ctx, tx, `SELECT id,employee_no AS no,display_name AS name,job_code AS job,joined_on::text AS joined,left_on::text AS "left",
(left_on IS NOT NULL AND left_on<=`+teamTodaySQL+`) AS offboarded,app_role AS "accessRole",
EXISTS(SELECT 1 FROM person_access a WHERE a.person_id=person.id) AS "hasAccess"
FROM person ORDER BY left_on IS NOT NULL,display_name,employee_no`)
	if e != nil {
		return nil, e
	}
	devices, e := readObjects(ctx, tx, `SELECT d.id,d.label,d.asset_no AS asset,coalesce(d.os_family,client.os_family) AS os,
d.retired_on::text AS "retiredOn",(d.retired_on IS NOT NULL AND d.retired_on<=`+teamTodaySQL+`) AS retired,
p.person_id AS "personId",p.employee_no AS "personNo",p.display_name AS "personName",
client.last_sync_at AS "lastSync",(coalesce(client.authorized,false) AND (d.retired_on IS NULL OR d.retired_on> `+teamTodaySQL+`)) AS bound
FROM device d
LEFT JOIN v_device_holder p ON p.device_id=d.id
LEFT JOIN LATERAL (
  SELECT a.os_family,a.last_sync_at,
         (a.revoked_at IS NULL AND (p.left_on IS NULL OR p.left_on>`+teamTodaySQL+`)) AS authorized
  FROM device_profile profile JOIN agent_install a ON a.profile_id=profile.id
  WHERE profile.device_id=d.id
  ORDER BY a.revoked_at IS NULL DESC,
    a.last_sync_at DESC NULLS LAST,a.enrolled_at DESC LIMIT 1
) client ON true
WHERE `+directoryDeviceVisible+`
ORDER BY d.retired_on IS NOT NULL,d.label,d.id`)
	if e != nil {
		return nil, e
	}
	return map[string]any{"people": people, "devices": devices}, tx.Commit(ctx)
}

func directoryError(e error) error {
	var pg *pgconn.PgError
	if errors.As(e, &pg) {
		switch pg.ConstraintName {
		case "person_employee_no_key":
			return fault{409, "该工号已存在"}
		case "device_asset_no_key":
			return fault{409, "该资产编号已存在"}
		}
	}
	return e
}

type personInput struct{ No, Name, Job, Joined string }

func (s service) savePerson(r *http.Request) (any, error) {
	var v personInput
	if e := input(r, &v); e != nil {
		return nil, e
	}
	v.No, v.Name, v.Job = strings.TrimSpace(v.No), strings.TrimSpace(v.Name), strings.TrimSpace(v.Job)
	if !short(v.No, 60) || !short(v.Name, 100) || (v.Job != "" && !short(v.Job, 100)) || !paidDate(v.Joined) {
		return nil, bad("请核对工号、姓名、岗位和入职日期")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var id int
	action := "create_person"
	if r.PathValue("id") == "" {
		e = tx.QueryRow(ctx, `INSERT INTO person(employee_no,display_name,job_code,joined_on)
VALUES($1,$2,nullif($3,''),$4::text::date) RETURNING id`, v.No, v.Name, v.Job, v.Joined).Scan(&id)
	} else {
		action = "edit_person"
		id, e = routeID(r)
		if e != nil {
			return nil, e
		}
		var left *string
		var fields []string
		e = tx.QueryRow(ctx, `SELECT left_on::text,array_remove(ARRAY[
 CASE WHEN employee_no<>$2 THEN '工号' END,CASE WHEN display_name<>$3 THEN '姓名' END,
 CASE WHEN coalesce(job_code,'')<>$4 THEN '岗位' END,CASE WHEN joined_on<>$5::text::date THEN '入职日期' END],NULL)
 FROM person WHERE id=$1 FOR UPDATE`, id, v.No, v.Name, v.Job, v.Joined).Scan(&left, &fields)
		if len(fields) > 0 {
			operationFor(ctx).action += "（" + strings.Join(fields, "、") + "）"
		}
		if errors.Is(e, pgx.ErrNoRows) {
			return nil, fault{404, "未找到人员"}
		}
		if e != nil {
			return nil, e
		}
		if left != nil && v.Joined > *left {
			return nil, bad("入职日期须在离职日期或之前")
		}
		_, e = tx.Exec(ctx, `UPDATE person SET employee_no=$2,display_name=$3,job_code=nullif($4,''),joined_on=$5::text::date
WHERE id=$1`, id, v.No, v.Name, v.Job, v.Joined)
	}
	if e != nil {
		return nil, directoryError(e)
	}
	if e = auditChange(ctx, tx, "bootstrap_admin."+action, "person", id, v); e != nil {
		return nil, e
	}
	if action == "create_person" {
		if e = prepareOnboardingWork(ctx, tx, id); e != nil {
			return nil, e
		}
	}
	return map[string]int{"id": id}, tx.Commit(ctx)
}

func (s service) offboardPerson(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	var v struct {
		Left          string
		LogoutDevices bool
	}
	if e = input(r, &v); e != nil {
		return nil, e
	}
	if !paidDate(v.Left) {
		return nil, bad("请填写有效的离职日期")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var joined string
	var left *string
	e = tx.QueryRow(ctx, "SELECT joined_on::text,left_on::text FROM person WHERE id=$1 FOR UPDATE", id).Scan(&joined, &left)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{404, "未找到人员"}
	}
	if e != nil {
		return nil, e
	}
	if left != nil && *left <= teamToday() {
		if *left != v.Left {
			return nil, fault{409, "人员已离职"}
		}
		return map[string]int{"id": id}, tx.Commit(ctx)
	}
	if v.Left < joined {
		return nil, bad("离职日期须在入职日期或之后")
	}
	devices, e := readObjects(ctx, tx, `SELECT d.id,(d.retired_on IS NULL OR d.retired_on>`+teamTodaySQL+`) AS active
FROM device d JOIN v_device_holder h ON h.device_id=d.id WHERE h.person_id=$1 ORDER BY d.id FOR UPDATE OF d`, id)
	if e != nil {
		return nil, e
	}
	var pending, logoutQueued int
	if v.LogoutDevices {
		for _, device := range devices {
			if !device["active"].(bool) {
				continue
			}
			deviceID := device["id"].(int64)
			logins, err := readObjects(ctx, tx, `SELECT l.provider_id,l.provider,l.login,coalesce(l.account_id,0) AS account_id
FROM (`+deviceLogins+`) l`, deviceID)
			if err != nil {
				return nil, err
			}
			for _, login := range logins {
				address := login["login"].(string)
				work, err := queueLoginCleanup(ctx, tx, int(deviceID), id, 0, int(login["account_id"].(int64)),
					int(login["provider_id"].(int64)), address, "人员离职")
				if err != nil {
					return nil, err
				}
				if work == 0 {
					continue
				}
				if _, err = tx.Exec(ctx, `UPDATE login_cleanup SET offboard_person_id=$2 WHERE work_id=$1`, work, id); err != nil {
					return nil, err
				}
				pending++
				queued, err := enqueueCleanupLogout(ctx, tx, work, deviceLogoutRequest{
					Provider: login["provider"].(string), Login: address, DeviceID: deviceID,
				}, id)
				if err != nil {
					return nil, err
				}
				if queued {
					logoutQueued++
				}
			}
		}
	}
	if _, e = tx.Exec(ctx, "UPDATE person SET left_on=$2::text::date WHERE id=$1", id, v.Left); e != nil {
		return nil, e
	}
	if e = auditChange(ctx, tx, "bootstrap_admin.offboard_person", "person", id, v); e != nil {
		return nil, e
	}
	if _, e = tx.Exec(ctx, `DELETE FROM person_access WHERE person_id=$1`, id); e != nil {
		return nil, e
	}
	if _, e = tx.Exec(ctx, `DELETE FROM employee_session WHERE person_id=$1`, id); e != nil {
		return nil, e
	}
	if _, e = tx.Exec(ctx, `UPDATE work_item SET state='cancelled',closed_at=now(),resolution='员工已离职'
WHERE subject_person_id=$1 AND kind='onboard' AND state IN ('open','in_progress')`, id); e != nil {
		return nil, e
	}
	if e = prepareOffboardWork(ctx, tx, id); e != nil {
		return nil, e
	}
	return map[string]int{"id": id, "pending": pending, "logoutQueued": logoutQueued}, tx.Commit(ctx)
}

type deviceInput struct {
	Label, Asset, OS string
	PersonID         int
	ExpectedPersonID *int
}

func (s service) saveDevice(r *http.Request) (any, error) {
	var v deviceInput
	if e := input(r, &v); e != nil {
		return nil, e
	}
	v.Label, v.Asset = strings.TrimSpace(v.Label), strings.TrimSpace(v.Asset)
	if !short(v.Label, 200) || (v.Asset != "" && !short(v.Asset, 100)) || v.PersonID < 0 || (v.OS != "" && v.OS != "windows" && v.OS != "macos") {
		return nil, bad("请核对设备名称、资产编号、系统和领用人")
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var eligible bool
	if v.PersonID != 0 {
		e = tx.QueryRow(ctx, `SELECT left_on IS NULL OR left_on>`+teamTodaySQL+` FROM person WHERE id=$1 FOR SHARE`, v.PersonID).Scan(&eligible)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil, bad("未找到领用人")
		}
		if e != nil {
			return nil, e
		}
	}
	var id, current int
	action := "create_device"
	if r.PathValue("id") == "" {
		e = tx.QueryRow(ctx, `INSERT INTO device(label,asset_no,os_family) VALUES($1,nullif($2,''),nullif($3,'')) RETURNING id`,
			v.Label, v.Asset, v.OS).Scan(&id)
	} else {
		action = "edit_device"
		id, e = routeID(r)
		if e != nil {
			return nil, e
		}
		var retired bool
		e = tx.QueryRow(ctx, "SELECT retired_on IS NOT NULL AND retired_on<="+teamTodaySQL+" FROM device WHERE id=$1 FOR UPDATE", id).Scan(&retired)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil, fault{404, "未找到设备"}
		}
		if e != nil {
			return nil, e
		}
		e = tx.QueryRow(ctx, "SELECT coalesce((SELECT person_id FROM device_custody WHERE device_id=$1 AND ended_at IS NULL LIMIT 1),0)", id).Scan(&current)
		if e != nil {
			return nil, e
		}
		if retired && current != v.PersonID {
			return nil, bad("已停用设备无法变更领用人")
		}
		if v.ExpectedPersonID != nil && *v.ExpectedPersonID != current {
			return nil, fault{409, "设备领用人已变更，请重新打开编辑"}
		}
		_, e = tx.Exec(ctx, "UPDATE device SET label=$2,asset_no=nullif($3,''),os_family=nullif($4,'') WHERE id=$1", id, v.Label, v.Asset, v.OS)
	}
	if e != nil {
		return nil, directoryError(e)
	}
	if current != v.PersonID {
		if v.PersonID != 0 && !eligible {
			return nil, bad("请选择在职人员")
		}
		if _, e = changeCustody(ctx, tx, id, current, custodyChange{PersonID: v.PersonID}); e != nil {
			return nil, e
		}

	}
	if e = auditChange(ctx, tx, "bootstrap_admin."+action, "device", id, v); e != nil {
		return nil, e
	}
	return map[string]int{"id": id}, tx.Commit(ctx)
}

func setCustody(ctx context.Context, tx pgx.Tx, device, person int) error {
	// The per-device lock secures the open custody row and its replacement.
	if _, e := tx.Exec(ctx, `UPDATE device_custody SET ended_at=greatest(clock_timestamp(),started_at+interval '1 microsecond')
WHERE device_id=$1 AND ended_at IS NULL`, device); e != nil {
		return e
	}
	if person == 0 {
		return nil
	}
	_, e := tx.Exec(ctx, `INSERT INTO device_custody(device_id,person_id,started_at)
SELECT $1,$2,greatest(clock_timestamp(),coalesce(max(ended_at),'-infinity'::timestamptz))
FROM device_custody WHERE device_id=$1`, device, person)
	return e
}

func revokeDevice(ctx context.Context, tx pgx.Tx, id int) error {
	_, e := tx.Exec(ctx, `UPDATE agent_install a SET revoked_at=clock_timestamp() FROM device_profile p
WHERE a.profile_id=p.id AND p.device_id=$1 AND a.revoked_at IS NULL`, id)
	return e
}

func (s service) deactivateDevice(r *http.Request) (any, error) {
	id, e := routeID(r)
	if e != nil {
		return nil, e
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	var retired bool
	e = tx.QueryRow(ctx, "SELECT retired_on IS NOT NULL AND retired_on<="+teamTodaySQL+" FROM device WHERE id=$1 FOR UPDATE", id).Scan(&retired)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, fault{404, "未找到设备"}
	}
	if e != nil {
		return nil, e
	}
	if retired {
		return map[string]int{"id": id}, tx.Commit(ctx)
	}
	if _, e = tx.Exec(ctx, "UPDATE device SET retired_on="+teamTodaySQL+" WHERE id=$1", id); e != nil {
		return nil, e
	}
	if e = revokeDevice(ctx, tx, id); e != nil {
		return nil, e
	}
	if e = auditChange(ctx, tx, "bootstrap_admin.deactivate_device", "device", id, map[string]string{"retiredOn": teamToday()}); e != nil {
		return nil, e
	}
	return map[string]int{"id": id}, tx.Commit(ctx)
}
