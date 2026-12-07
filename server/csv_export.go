package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/csv"
	"io"
	"net/http"
	"strings"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

const deviceLoginReport = "设备最近登录状态"

// Each query defines both the public columns and the grain of one spreadsheet.
var csvReports = []struct{ name, query string }{
	{"员工", `SELECT id AS "人员ID",employee_no AS "工号",display_name AS "姓名",job_code AS "岗位",
	 joined_on AS "入职日期",left_on AS "离职日期",app_role AS "系统角色" FROM person ORDER BY id`},
	{"设备", `SELECT d.id AS "设备ID",d.asset_no AS "资产编号",d.label AS "设备名称",d.os_family AS "操作系统",
	 h.person_id AS "领用人ID",h.display_name AS "领用人",d.retired_on AS "停用日期"
	 FROM device d LEFT JOIN v_device_holder h ON h.device_id=d.id ORDER BY d.id`},
	{"设备领用历史", `SELECT c.device_id AS "设备ID",d.label AS "设备名称",p.id AS "人员ID",p.display_name AS "领用人",
	 c.started_at AS "领用时间",c.ended_at AS "结束时间" FROM device_custody c JOIN device d ON d.id=c.device_id
	 JOIN person p ON p.id=c.person_id ORDER BY c.device_id,c.started_at`},
	{"厂商和工具", `SELECT p.id AS "厂商ID",p.name AS "厂商",t.id AS "工具ID",t.name AS "工具"
	 FROM provider p LEFT JOIN tool t ON t.provider_id=p.id ORDER BY p.id,t.id`},
	{"账号", `SELECT a.id AS "账号ID",v.name AS "厂商",t.name AS "工具",a.login_label AS "登录账号",a.login_method AS "登录方式",
	 CASE a.use_mode WHEN 'individual' THEN '个人独用' WHEN 'shared_login' THEN '共享登录' WHEN 'team_seats' THEN '团队席位' END AS "使用方式",
	 CASE a.ownership WHEN 'company' THEN '公司' WHEN 'personal' THEN '个人' ELSE '未知' END AS "账号归属",
	 a.registered_by AS "注册人ID",reg.display_name AS "注册人",
	 (SELECT string_agg(p.display_name||'（'||p.employee_no||'）','、' ORDER BY p.id) FROM v_account_access_people ap JOIN person p ON p.id=ap.person_id
	   WHERE ap.account_id=a.id AND a.retired_at IS NULL AND ` + activeEmployee + `) AS "当前使用人",
	 a.retired_at AS "停用时间" FROM ai_account a JOIN provider v ON v.id=a.provider_id LEFT JOIN tool t ON t.id=a.primary_tool_id
	 LEFT JOIN person reg ON reg.id=a.registered_by ORDER BY a.id`},
	{"账号使用记录", `SELECT a.id AS "账号ID",a.login_label AS "登录账号",p.id AS "人员ID",p.display_name AS "使用人",
	 d.id AS "设备ID",d.label AS "设备名称",t.name AS "工具",ep.surface AS "登录入口",u.started_at AS "开始时间",u.ended_at AS "结束时间"
	 FROM account_use u JOIN ai_account a ON a.id=u.account_id JOIN person p ON p.id=u.person_id
	 JOIN endpoint ep ON ep.id=u.endpoint_id JOIN tool t ON t.id=ep.tool_id JOIN device_profile dp ON dp.id=ep.profile_id
	 JOIN device d ON d.id=dp.device_id ORDER BY u.id`},
	{deviceLoginReport, `SELECT d.id AS "设备ID",d.label AS "设备名称",v.name AS "厂商",t.name AS "工具",ep.surface AS "登录入口",
     o.result AS "检测状态",o.account_id AS "账号ID",o.reported_login AS "检测账号",
     CASE WHEN nullif(btrim(o.detected_plan),'') IS NOT NULL
          THEN coalesce((($1::jsonb)->v.code) ->> ` + detectedPlanKeySQL + `, '套餐待确认') END AS "检测套餐",
     o.observed_at AS "检测时间",o.confirmed_at AS "确认时间"
     FROM agent_install i JOIN device_profile dp ON dp.id=i.profile_id JOIN device d ON d.id=dp.device_id
     JOIN endpoint ep ON ep.profile_id=dp.id JOIN tool t ON t.id=ep.tool_id JOIN provider v ON v.id=t.provider_id
     CROSS JOIN LATERAL (SELECT * FROM login_observation WHERE endpoint_id=ep.id AND install_id=i.id
        ORDER BY observed_at DESC,event_id DESC LIMIT 1) o
     WHERE i.revoked_at IS NULL ORDER BY d.id,t.id,ep.id,i.id`},
	{"账号授权历史", `SELECT a.id AS "账号ID",a.login_label AS "登录账号",p.id AS "人员ID",p.display_name AS "使用人",
	 g.started_at AS "开始时间",g.ended_at AS "结束时间" FROM account_grant g JOIN ai_account a ON a.id=g.account_id
	 JOIN person p ON p.id=g.person_id ORDER BY g.id`},
	{"订阅和套餐", `SELECT s.id AS "订阅ID",s.label AS "订阅名称",v.name AS "厂商",t.id AS "条款ID",t.plan_label AS "套餐",
	 (SELECT string_agg(tool.name,'、' ORDER BY tool.id) FROM term_tool tt JOIN tool ON tool.id=tt.tool_id WHERE tt.term_id=t.id) AS "工具",
	 t.seat_capacity AS "席位数",t.cycle_months AS "每期月数",t.price AS "每期金额",t.currency AS "币种",
	 CASE t.funding WHEN 'company' THEN '公司直付' WHEN 'employee_reimbursed' THEN '员工报销' WHEN 'employee_self' THEN '员工自费' END AS "购买方式",
	 p.display_name AS "付款员工",s.purchased_on AS "购买日期",s.service_ends_on AS "到期日",
	 CASE s.auto_renew WHEN true THEN '是' WHEN false THEN '否' ELSE '未知' END AS "自动续费",s.next_charge_on AS "下次扣款日",
	 t.valid_from AS "条款开始日",t.valid_to AS "条款结束日（不含）" FROM subscription s JOIN provider v ON v.id=s.provider_id
	 LEFT JOIN subscription_term t ON t.subscription_id=s.id LEFT JOIN person p ON p.id=t.payer_person_id ORDER BY s.id,t.valid_from`},
	{"订阅关联账号", `SELECT s.subscription_id AS "订阅ID",sub.label AS "订阅名称",s.seat_no AS "席位号",s.account_id AS "账号ID",
	 a.login_label AS "登录账号",p.display_name AS "预留人员",s.starts_at AS "开始时间",s.ends_at AS "结束时间" FROM seat_assignment s
	 JOIN subscription sub ON sub.id=s.subscription_id LEFT JOIN ai_account a ON a.id=s.account_id LEFT JOIN person p ON p.id=s.reserved_for ORDER BY s.id`},
	{"付款记录", `SELECT c.id AS "付款ID",s.id AS "订阅ID",s.label AS "订阅名称",t.plan_label AS "套餐",c.vendor_paid_on AS "支付日期",
     c.reimbursed_on AS "报销日期",c.service_from AS "服务开始日",c.service_to AS "服务结束日（不含）",
     c.amount AS "支付金额",t.currency AS "币种",w.id AS "流水ID"
     FROM charge c JOIN subscription_term t ON t.id=c.term_id JOIN subscription s ON s.id=t.subscription_id
     LEFT JOIN wallet_entry w ON w.charge_id=c.id ORDER BY c.vendor_paid_on,c.id`},
	{"财务流水", `SELECT w.id AS "流水ID",w.booked_on AS "入账日期",w.subscription_id AS "订阅ID",s.label AS "订阅名称",p.name AS "厂商",t.plan_label AS "套餐",
	 (SELECT string_agg(DISTINCT seat->>'login','、' ORDER BY seat->>'login') FROM jsonb_array_elements(allocation.seats) seat) AS "关联账号",
	 (SELECT string_agg(DISTINCT member->>'name','、' ORDER BY member->>'name') FROM jsonb_array_elements(allocation.seats) seat CROSS JOIN LATERAL jsonb_array_elements(seat->'people') member) AS "入账归属人员",
	 CASE WHEN attribution.shared_people THEN '是' ELSE '否' END AS "共享费用",
	 CASE w.kind WHEN 'company' THEN '公司直付' WHEN 'employee_reimbursed' THEN '员工报销' WHEN 'employee_self' THEN '员工自费' WHEN 'deposit' THEN '入金' END AS "类型",
	 w.amount AS "交易金额",greatest(-w.delta,0) AS "公司支出",w.currency AS "币种",w.note AS "备注"
	 ` + postedExpenseSource + ` ORDER BY w.booked_on,w.id`},
	{"每日Token用量", `SELECT (r.observed_at AT TIME ZONE 'Asia/Shanghai')::date AS "日期",p.id AS "人员ID",p.display_name AS "使用人",
	 d.id AS "设备ID",d.label AS "设备名称",v.name AS "厂商",t.name AS "工具",min(r.login) AS "登录账号",sum(r.tokens) AS "采集Token数"
	 FROM v_attributed_token_event r JOIN device_profile dp ON dp.id=r.profile_id JOIN device d ON d.id=dp.device_id
	 JOIN tool t ON t.id=r.tool_id JOIN provider v ON v.id=t.provider_id LEFT JOIN person p ON p.id=r.person_id
	 WHERE r.metric_kind IN ('session_delta','message') GROUP BY 1,p.id,d.id,v.id,t.id,lower(btrim(r.login)) ORDER BY 1,p.id,d.id,t.id,8`},
	{"官方账号用量", `SELECT u.usage_day AS "日期",a.id AS "账号ID",a.login_label AS "登录账号",v.name AS "厂商",
	 u.token_count AS "官方Token数",CASE WHEN u.finalized THEN '是' ELSE '否' END AS "已结算",u.updated_at AS "更新时间"
	 FROM openai_account_daily_token u JOIN ai_account a ON a.id=u.account_id JOIN provider v ON v.id=a.provider_id ORDER BY u.usage_day,a.id`},
	{"任务与交接记录", `SELECT w.id AS "任务ID",w.kind AS "类型",w.subject_person_id AS "关联人员ID",p.display_name AS "关联人员",w.device_id AS "设备ID",
	 w.account_id AS "账号ID",w.subscription_id AS "订阅ID",handler.display_name AS "经办人",receiver.display_name AS "接收人",
	 w.state AS "状态",w.resolution AS "处理说明",w.due_at AS "截止时间",w.closed_at AS "完成时间" FROM work_item w
	 LEFT JOIN person p ON p.id=w.subject_person_id LEFT JOIN person handler ON handler.id=w.assigned_to
	 LEFT JOIN person receiver ON receiver.id=w.receiver_id ORDER BY w.id`},
	{"操作日志", `SELECT id AS "日志ID",occurred_at AS "时间",actor AS "操作人",action AS "操作",target AS "对象",
	 CASE status WHEN 200 THEN '成功' WHEN 0 THEN '结果待确认' ELSE '失败（'||status||'）' END AS "结果"
	 FROM v_business_operation_log ORDER BY id`},
}

type csvArchive []byte

func (s service) exportCSV(r *http.Request) (any, error) {
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "SET LOCAL TIME ZONE 'Asia/Shanghai'"); err != nil {
		return nil, err
	}

	var buffer bytes.Buffer
	archive := zip.NewWriter(&buffer)
	for _, report := range csvReports {
		entry, err := archive.Create(report.name + ".csv")
		if err != nil {
			return nil, err
		}
		args := []any{pgx.QueryResultFormats{pgx.TextFormatCode}}
		if report.name == deviceLoginReport {
			args = append(args, detectedPlanNames)
		}
		if err = writeReport(ctx, tx, entry, report.query, args...); err != nil {
			return nil, err
		}
	}
	if err = archive.Close(); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return csvArchive(buffer.Bytes()), nil
}

func writeReport(ctx context.Context, tx pgx.Tx, out io.Writer, query string, args ...any) error {
	rows, err := tx.Query(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	if _, err = io.WriteString(out, "\uFEFF"); err != nil {
		return err
	}
	writer := csv.NewWriter(out)
	fields := rows.FieldDescriptions()
	record := make([]string, len(fields))
	for i, field := range fields {
		record[i] = field.Name
	}
	if err = writer.Write(record); err != nil {
		return err
	}
	for rows.Next() {
		for i, raw := range rows.RawValues() {
			record[i] = string(raw)
			switch fields[i].DataTypeOID {
			case pgtype.TextOID, pgtype.VarcharOID, pgtype.BPCharOID:
				record[i] = spreadsheetText(record[i])
			}
		}
		if err = writer.Write(record); err != nil {
			return err
		}
	}
	if err = rows.Err(); err != nil {
		return err
	}
	writer.Flush()
	return writer.Error()
}

func spreadsheetText(value string) string {
	trimmed := strings.TrimLeftFunc(value, unicode.IsSpace)
	if strings.IndexAny(value, "\t\r\n") == 0 || strings.IndexAny(trimmed, "=+-@") == 0 {
		return "'" + value
	}
	return value
}
