package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type operationContextKey struct{}
type operation struct {
	action, role, target string
	rowID                int64
	person, device       int
}

func operationFor(ctx context.Context) *operation {
	item, _ := ctx.Value(operationContextKey{}).(*operation)
	return item
}

// Only business changes reserve a row. Mixed employee endpoints opt in after decoding the command.
func (s service) beginOperation(ctx context.Context, action string) error {
	if action == "" {
		return nil
	}
	item := operationFor(ctx)
	item.action = action
	return s.db.QueryRow(ctx, "INSERT INTO operation_log(actor,action,target) VALUES($1,$2,$3) RETURNING id",
		item.role, action, item.target).Scan(&item.rowID)
}

// Reserve a row before dispatch, so a service interruption leaves a visible unknown outcome.
func (s service) logged(action, object string, h handler) handler {
	return func(r *http.Request) (any, error) {
		ctx := r.Context()
		item := operation{action: action, role: "未确认身份", target: object}
		if n, err := strconv.Atoi(r.PathValue("id")); err == nil && n > 0 {
			item.target += " #" + strconv.Itoa(n)
		}
		if n, err := strconv.Atoi(r.PathValue("work")); err == nil && n > 0 {
			item.target = "待办 #" + strconv.Itoa(n)
		}
		ctx = context.WithValue(ctx, operationContextKey{}, &item)
		if err := s.beginOperation(ctx, action); err != nil {
			return nil, err
		}
		result, err := h(r.WithContext(ctx))
		if item.rowID == 0 {
			return result, err
		}
		status := 200
		if err != nil {
			var f fault
			status = 500
			if errors.As(err, &f) {
				status = f.status
			}
		} else if r.PathValue("id") == "" {
			if ids, ok := result.(map[string]int); ok && ids["id"] > 0 {
				item.target = object + " #" + strconv.Itoa(ids["id"])
			}
		}
		// The client can disconnect just after the business transaction committed.
		finish, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_, writeErr := s.db.Exec(finish, `UPDATE operation_log SET actor=coalesce(
    (SELECT display_name||' · '||employee_no FROM person WHERE id=$2),
    (SELECT '设备 · '||label FROM device WHERE id=$3),$4),action=$5,target=$6,status=$7 WHERE id=$1`, item.rowID, item.person, item.device, item.role, item.action, item.target, status)
		if writeErr != nil {
			log.Printf("operation %d result pending: %T", item.rowID, writeErr)
		}
		return result, err
	}
}

func (s service) operationLog(r *http.Request) (any, error) {
	if r.URL.Query().Has("page") {
		return s.numberedOperationLog(r)
	}
	var before int64
	if cursor := r.URL.Query().Get("before"); cursor != "" {
		var err error
		before, err = strconv.ParseInt(cursor, 10, 64)
		if err != nil || before <= 0 {
			return nil, bad("日志页码无效")
		}
	}
	scope := r.URL.Query().Get("scope")
	var filter struct{ Actors, Targets []string }
	if scope != "" && json.Unmarshal([]byte(scope), &filter) != nil {
		return nil, bad("日志筛选条件无效")
	}
	rows, err := readObjects(r.Context(), s.db, `SELECT id,occurred_at AS "at",actor,action,target,status
 FROM v_business_operation_log WHERE ($1::bigint=0 OR id<$1)
 AND ($2 OR actor=ANY($3::text[]) OR target=ANY($4::text[]))
 ORDER BY id DESC LIMIT 21`, before, scope == "", filter.Actors, filter.Targets)
	if err != nil {
		return nil, err
	}
	more := len(rows) > 20
	if more {
		rows = rows[:20]
	}
	return map[string]any{"rows": rows, "more": more}, nil
}

func adminSessionOK(r *http.Request) (any, error) { return map[string]bool{"ok": true}, nil }

const logPageSize = 20

func (s service) numberedOperationLog(r *http.Request) (any, error) {
	q := r.URL.Query()
	page, err := strconv.Atoi(q.Get("page"))
	if err != nil || page < 1 {
		return nil, bad("日志页码无效")
	}
	// Keep later log views and background syncs from shifting entries between pages.
	var requestedSnapshot int64
	if value := q.Get("snapshot"); value != "" {
		id, err := strconv.ParseInt(value, 10, 64)
		if err != nil || id < 0 {
			return nil, bad("日志快照无效")
		}
		requestedSnapshot = id
	}
	status := q.Get("result")
	if status != "" && status != "success" && status != "failure" && status != "pending" {
		return nil, bad("日志结果无效")
	}
	days := 0
	switch q.Get("period") {
	case "":
	case "today":
		days = 1
	case "week":
		days = 7
	case "month":
		days = 30
	default:
		return nil, bad("日志时间范围无效")
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	var snapshot int64
	if err = tx.QueryRow(ctx, "SELECT coalesce(max(id),0) FROM v_business_operation_log").Scan(&snapshot); err != nil {
		return nil, err
	}
	if q.Get("snapshot") != "" {
		snapshot = min(snapshot, requestedSnapshot)
	}
	const where = ` FROM v_business_operation_log WHERE id<=$1 AND ($2='' OR actor=$2) AND ($3='' OR action=$3)
   AND ($4='' OR ($4='success' AND status=200) OR ($4='pending' AND status=0) OR ($4='failure' AND status NOT IN (0,200)))
   AND ($5='' OR strpos(lower(target),lower($5))>0)
   AND ($6::int=0 OR occurred_at>=(((now() AT TIME ZONE 'Asia/Shanghai')::date-($6::int-1))::timestamp AT TIME ZONE 'Asia/Shanghai'))`
	args := []any{snapshot, q.Get("actor"), q.Get("action"), status, strings.TrimSpace(q.Get("target")), days}
	var total int
	if err = tx.QueryRow(ctx, "SELECT count(*)"+where, args...).Scan(&total); err != nil {
		return nil, err
	}
	pages := max(1, (total+logPageSize-1)/logPageSize)
	page = min(page, pages)
	rows, err := readObjects(ctx, tx, `SELECT id,occurred_at AS "at",actor,action,target,status`+where+` ORDER BY id DESC LIMIT $7 OFFSET $8`, append(args, logPageSize, (page-1)*logPageSize)...)
	if err != nil {
		return nil, err
	}
	var actors, actions []string
	if err = tx.QueryRow(ctx, `SELECT coalesce(array_agg(DISTINCT actor ORDER BY actor),'{}'),coalesce(array_agg(DISTINCT action ORDER BY action),'{}') FROM v_business_operation_log WHERE id<=$1`, snapshot).Scan(&actors, &actions); err != nil {
		return nil, err
	}
	return map[string]any{"rows": rows, "total": total, "page": page, "pages": pages, "snapshot": snapshot, "actors": actors, "actions": actions}, tx.Commit(ctx)
}
