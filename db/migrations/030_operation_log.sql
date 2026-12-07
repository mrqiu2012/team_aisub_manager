CREATE TABLE operation_log (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 actor text NOT NULL,
 action text NOT NULL,
 target text NOT NULL DEFAULT '',
 status smallint NOT NULL DEFAULT 0
);

-- Keep previous business history without copying JSON payloads or credentials.
INSERT INTO operation_log(occurred_at,actor,action,target,status)
SELECT e.at_time,coalesce(p.display_name || ' · ' || p.employee_no,
 CASE WHEN e.action LIKE 'system.%' THEN '系统' WHEN e.actor_install_id IS NOT NULL THEN '设备端' ELSE '管理员' END),
 CASE regexp_replace(e.action,'^.*[.]','')
  WHEN 'create_person' THEN '新增人员'
  WHEN 'edit_person' THEN '编辑人员'
  WHEN 'offboard_person' THEN '登记离职'
  WHEN 'create_device' THEN '新增设备'
  WHEN 'edit_device' THEN '编辑设备'
  WHEN 'deactivate_device' THEN '停用设备'
  WHEN 'create_account' THEN '登记账号'
  WHEN 'edit_account' THEN '编辑账号'
  WHEN 'retire_account' THEN '停用账号'
  WHEN 'reactivate_account' THEN '恢复账号'
  WHEN 'record_account_activity' THEN '登记账号操作'
  WHEN 'change_account_members' THEN '变更账号使用人'
  WHEN 'transfer_device' THEN '移交设备'
  WHEN 'claim_account' THEN '领用账号'
  WHEN 'claim_device' THEN '领用设备'
  WHEN 'restore_account_claim' THEN '恢复账号使用关系'
  WHEN 'auto_register' THEN '登记客户端'
  WHEN 'person_access' THEN '变更访问权限'
  WHEN 'request_activation' THEN '申请员工激活'
  WHEN 'invite' THEN '创建绑定邀请'
  WHEN 'attach_subscription' THEN '关联订阅账号'
  WHEN 'create_subscription' THEN '新增订阅'
  WHEN 'edit_subscription' THEN '修改订阅'
  WHEN 'post_subscription' THEN '登记订阅支出'
  WHEN 'record_renewal' THEN '修改续费状态'
  WHEN 'wallet_deposit' THEN '登记入金'
  WHEN 'save_onboarding_defaults' THEN '修改入职设置'
  WHEN 'record_people_check' THEN '登记交接进度'
  WHEN 'resolve_login_cleanup' THEN '处理设备退出'
  WHEN 'confirm_offboard_logout' THEN '确认离职退出'
  WHEN 'resolve_subscription_task' THEN '处理订阅待办'
  WHEN 'complete_onboarding_account' THEN '自动完成入职账号分配'
  WHEN 'sync_openai_account_usage' THEN '同步官方用量'
  ELSE e.action END,
 CASE e.entity_name
  WHEN 'ai_account' THEN '账号'
  WHEN 'device' THEN '设备'
  WHEN 'person' THEN '人员'
  WHEN 'subscription' THEN '订阅'
  WHEN 'wallet_entry' THEN '流水'
  WHEN 'work_item' THEN '待办'
  WHEN 'onboarding_account_default' THEN '入职设置'
  ELSE e.entity_name END || CASE WHEN e.entity_key='0' THEN '' ELSE ' #' || e.entity_key END,200
FROM audit_event e LEFT JOIN person p ON p.id=e.actor_person_id ORDER BY e.at_time,e.id;

CREATE FUNCTION log_completed_onboarding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO operation_log(actor,action,target,status) VALUES('系统','自动完成入职账号分配','待办 #' || NEW.entity_key,200);
 RETURN NEW;
END $$;
CREATE TRIGGER log_onboarding AFTER INSERT ON audit_event FOR EACH ROW
WHEN (NEW.action='system.complete_onboarding_account') EXECUTE FUNCTION log_completed_onboarding();
