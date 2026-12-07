package main

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

type deviceAssignment struct {
	name        string
	custodyID   string
	startedAt   *time.Time
	logoutTasks []map[string]any
	departed    bool
}

func deviceSyncResult(ctx context.Context, tx pgx.Tx, install string, device int64, status string, assignment deviceAssignment, includesReports bool) (any, error) {
	result := map[string]any{
		"status": status, "usageAccepted": true, "usageCoverageAccepted": true, "assignedName": assignment.name,
		"custodyId": assignment.custodyID, "custodyStartedAt": assignment.startedAt,
	}
	if assignment.logoutTasks != nil {
		result["logoutTasks"] = assignment.logoutTasks
	}
	if includesReports {
		// A login report can identify the card, but only an explicit personnel
		// relationship authorizes returning that account's subscription dates.
		dates, e := readObjects(ctx, tx, `WITH latest AS (
 SELECT DISTINCT ON (o.endpoint_id) o.event_id,o.result,o.reported_login,o.observed_at,t.provider_id
 FROM login_observation o JOIN endpoint ep ON ep.id=o.endpoint_id JOIN tool t ON t.id=ep.tool_id
 WHERE o.install_id=$1 ORDER BY o.endpoint_id,o.observed_at DESC,o.event_id DESC
)
SELECT l.event_id::text AS "eventId",min(s.purchased_on)::text AS purchased,min(s.service_ends_on)::text AS expiry
FROM latest l JOIN device_custody h ON h.device_id=$2 AND h.ended_at IS NULL AND l.observed_at>=h.started_at
JOIN ai_account a ON a.provider_id=l.provider_id AND a.retired_at IS NULL
 AND lower(btrim(a.login_label))=lower(btrim(l.reported_login))
JOIN LATERAL (
 SELECT seat.subscription_id FROM seat_assignment seat WHERE seat.account_id=a.id
 AND tstzrange(seat.starts_at,seat.ends_at,'[)') @> clock_timestamp()
 ORDER BY seat.starts_at DESC,seat.id DESC LIMIT 1
) seat ON true
JOIN subscription s ON s.id=seat.subscription_id
WHERE l.result='signed_in' AND NOT $3::boolean AND EXISTS (
 SELECT 1 FROM v_account_access_people p WHERE p.account_id=a.id AND p.person_id=h.person_id
) AND NOT EXISTS (SELECT 1 FROM login_cleanup lc JOIN work_item w ON w.id=lc.work_id
 WHERE w.device_id=$2 AND w.state='open' AND lc.provider_id=l.provider_id AND lower(btrim(lc.login_label))=lower(btrim(l.reported_login)))
GROUP BY l.event_id HAVING count(*)=1`, install, device, assignment.departed)
		if e != nil {
			return nil, e
		}
		result["subscriptions"] = dates
		reports, e := readObjects(ctx, tx, `SELECT login_target.event_id::text AS "eventId",
 CASE WHEN NOT $3::boolean AND h.id IS NOT NULL AND login_target.confirmed_custody_id=h.id THEN login_target.confirmed_at END AS "confirmedAt",
 EXISTS(SELECT FROM ai_account a JOIN v_assigned_account_people ap ON ap.account_id=a.id AND ap.person_id=h.person_id
 WHERE a.retired_at IS NULL AND a.provider_id=login_target.provider_id AND lower(btrim(a.login_label))=lower(btrim(login_target.login))) AS registered,
 EXISTS(SELECT FROM ai_account a JOIN v_assigned_account_people ap ON ap.account_id=a.id AND ap.person_id=h.person_id
 WHERE a.retired_at IS NULL AND a.provider_id=login_target.provider_id AND lower(btrim(a.login_label))=lower(btrim(login_target.login))
 AND (EXISTS(SELECT FROM account_claim_confirmation c JOIN login_observation o USING(install_id,event_id)
  JOIN device_custody approved_holder ON approved_holder.id=o.confirmed_custody_id
  WHERE c.account_id=a.id AND approved_holder.person_id=h.person_id)
 OR EXISTS(SELECT FROM audit_event au WHERE au.entity_name='ai_account' AND au.entity_key=a.id::text AND (
  (au.action='employee.claim_account' AND au.actor_person_id=h.person_id)
  OR (au.action='system.restore_account_claim' AND au.changes->>'performedBy'=h.person_id::text))))) AS approved,
 NOT (`+usableDeviceLogin+`) AS blocked FROM (
 SELECT DISTINCT ON (o.endpoint_id) o.event_id,o.result,o.reported_login AS login,o.confirmed_at,o.confirmed_custody_id,t.provider_id,$2::bigint AS device_id
 FROM login_observation o JOIN endpoint ep ON ep.id=o.endpoint_id JOIN tool t ON t.id=ep.tool_id
 WHERE o.install_id=$1 ORDER BY o.endpoint_id,o.observed_at DESC,o.event_id DESC
) login_target LEFT JOIN device_custody h ON h.device_id=$2 AND h.ended_at IS NULL
 WHERE login_target.result='signed_in' AND nullif(btrim(login_target.login),'') IS NOT NULL`, install, device, assignment.departed)
		if e != nil {
			return nil, e
		}
		blocked := []map[string]any{}
		for _, report := range reports {
			if report["approved"] != true {
				delete(report, "approved")
			}
			if report["blocked"] == true {
				blocked = append(blocked, map[string]any{"eventId": report["eventId"]})
				report["confirmedAt"] = nil
			}
		}
		result["reportedAccounts"] = reports
		result["blockedReports"] = blocked
	}
	return result, tx.Commit(ctx)
}
