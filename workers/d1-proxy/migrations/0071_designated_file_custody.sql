-- Only future ownership changes. The original attachment path is stable.

ALTER TABLE groups ADD COLUMN icon_custody_key TEXT;

CREATE INDEX groups_icon_custody_key_idx ON groups(icon_custody_key) WHERE deleted_at IS NULL AND icon_custody_key IS NOT NULL;

ALTER TABLE groups ADD COLUMN header_custody_key TEXT;

CREATE INDEX groups_header_custody_key_idx ON groups(header_custody_key) WHERE deleted_at IS NULL AND header_custody_key IS NOT NULL;

CREATE TRIGGER groups_image_custody
AFTER UPDATE OF owner_id, icon_data, header_image ON groups
FOR EACH ROW BEGIN
  UPDATE groups SET icon_custody_key = CASE
    WHEN NEW.icon_data IS NULL OR NEW.icon_data IS NOT OLD.icon_data THEN NULL
    WHEN OLD.icon_custody_key = NEW.icon_data THEN OLD.icon_custody_key
    WHEN NEW.owner_id IS NOT OLD.owner_id
      AND substr(NEW.icon_data, 1, length(('attachments/' || OLD.owner_id || '/'))) = ('attachments/' || OLD.owner_id || '/')
      AND length(substr(NEW.icon_data, length(('attachments/' || OLD.owner_id || '/')) + 1)) BETWEEN 1 AND 128
      AND substr(NEW.icon_data, length(('attachments/' || OLD.owner_id || '/')) + 1) GLOB '[A-Za-z0-9]*'
      AND substr(NEW.icon_data, length(('attachments/' || OLD.owner_id || '/')) + 1) NOT GLOB '*[^A-Za-z0-9._-]*'
      THEN NEW.icon_data
    ELSE NULL END, header_custody_key = CASE
    WHEN NEW.header_image IS NULL OR NEW.header_image IS NOT OLD.header_image THEN NULL
    WHEN OLD.header_custody_key = NEW.header_image THEN OLD.header_custody_key
    WHEN NEW.owner_id IS NOT OLD.owner_id
      AND substr(NEW.header_image, 1, length(('attachments/' || OLD.owner_id || '/'))) = ('attachments/' || OLD.owner_id || '/')
      AND length(substr(NEW.header_image, length(('attachments/' || OLD.owner_id || '/')) + 1)) BETWEEN 1 AND 128
      AND substr(NEW.header_image, length(('attachments/' || OLD.owner_id || '/')) + 1) GLOB '[A-Za-z0-9]*'
      AND substr(NEW.header_image, length(('attachments/' || OLD.owner_id || '/')) + 1) NOT GLOB '*[^A-Za-z0-9._-]*'
      THEN NEW.header_image
    ELSE NULL END
  WHERE id = NEW.id;
END;

ALTER TABLE group_dms ADD COLUMN icon_custody_key TEXT;

CREATE INDEX group_dms_icon_custody_key_idx ON group_dms(icon_custody_key) WHERE icon_custody_key IS NOT NULL;

CREATE TRIGGER group_dms_image_custody
AFTER UPDATE OF host_id, icon_data ON group_dms
FOR EACH ROW BEGIN
  UPDATE group_dms SET icon_custody_key = CASE
    WHEN NEW.icon_data IS NULL OR NEW.icon_data IS NOT OLD.icon_data THEN NULL
    WHEN OLD.icon_custody_key = NEW.icon_data THEN OLD.icon_custody_key
    WHEN NEW.host_id IS NOT OLD.host_id
      AND substr(NEW.icon_data, 1, length(('attachments/' || OLD.host_id || '/'))) = ('attachments/' || OLD.host_id || '/')
      AND length(substr(NEW.icon_data, length(('attachments/' || OLD.host_id || '/')) + 1)) BETWEEN 1 AND 128
      AND substr(NEW.icon_data, length(('attachments/' || OLD.host_id || '/')) + 1) GLOB '[A-Za-z0-9]*'
      AND substr(NEW.icon_data, length(('attachments/' || OLD.host_id || '/')) + 1) NOT GLOB '*[^A-Za-z0-9._-]*'
      THEN NEW.icon_data
    ELSE NULL END
  WHERE id = NEW.id;
END;
