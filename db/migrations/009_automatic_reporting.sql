-- Device custody owns current employee attribution. Historical invites remain as audit data.
CREATE VIEW v_device_holder AS
SELECT c.device_id,p.id AS person_id,p.employee_no,p.display_name,p.left_on
FROM device_custody c JOIN person p ON p.id=c.person_id
WHERE c.ended_at IS NULL;
