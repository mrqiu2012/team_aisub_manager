-- Older versions audited every request, including reads and background polling.
-- Preserve the original rows while exposing only business operations to list and export.
CREATE VIEW v_business_operation_log AS
 SELECT id,occurred_at,actor,action,target,status FROM operation_log
 WHERE action !~ '^(查看|查询|预览|检查|导出)'
 AND action NOT IN ('登录管理台','退出管理台','登录员工端','退出员工端','员工身份操作',
                    '同步客户端','同步已分配账号','同步官方用量','更新每日用量汇总');
