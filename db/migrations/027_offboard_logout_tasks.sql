ALTER TABLE login_cleanup ADD COLUMN offboard_person_id bigint REFERENCES person;

UPDATE login_cleanup c SET offboard_person_id=w.subject_person_id
FROM work_item w WHERE w.id=c.work_id AND c.reason='人员离职';
