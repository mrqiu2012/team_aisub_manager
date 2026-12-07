ALTER TABLE device ADD COLUMN os_family text CHECK (os_family IN ('macos','windows'));
ALTER TABLE enrollment_invite ADD COLUMN device_id bigint REFERENCES device;
CREATE INDEX enrollment_invite_device ON enrollment_invite(device_id) WHERE device_id IS NOT NULL;
