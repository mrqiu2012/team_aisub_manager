BEGIN;
CREATE TEMP TABLE rotation ON COMMIT DROP AS
SELECT :'device'::bigint AS device_id, :'install'::uuid AS install_id,
       :'previous'::text AS previous_key, :'next'::text AS next_key;
DO $$
DECLARE
    request rotation;
    current_key text;
BEGIN
    SELECT * INTO STRICT request FROM rotation;
    SELECT a.device_public_key INTO STRICT current_key
    FROM agent_install a
    JOIN device_profile p ON p.id=a.profile_id
    JOIN device d ON d.id=p.device_id
    WHERE a.id=request.install_id AND d.id=request.device_id
      AND a.os_family='macos' AND a.revoked_at IS NULL
      AND (d.retired_on IS NULL OR d.retired_on > (now() AT TIME ZONE 'Asia/Shanghai')::date)
    FOR UPDATE OF a,d;
    IF current_key = request.next_key THEN RETURN; END IF;
    IF current_key IS DISTINCT FROM request.previous_key THEN
        RAISE EXCEPTION '原设备公钥与正式登记不符';
    END IF;
    UPDATE agent_install SET device_public_key=request.next_key WHERE id=request.install_id;
    DELETE FROM employee_session WHERE install_id=request.install_id;
    INSERT INTO operation_log(actor,action,target,status)
    VALUES ('管理员','更新设备签名密钥','设备 #' || request.device_id,200);
END $$;
COMMIT;
