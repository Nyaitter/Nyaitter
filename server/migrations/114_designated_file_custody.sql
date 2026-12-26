-- A designated image follows its resource's future owner transfers, not the
-- original uploader's membership. Keep the storage key and references intact.
ALTER TABLE groups ADD COLUMN IF NOT EXISTS icon_custody_key text;
ALTER TABLE groups ADD COLUMN IF NOT EXISTS header_custody_key text;
ALTER TABLE group_dms ADD COLUMN IF NOT EXISTS icon_custody_key text;

CREATE INDEX IF NOT EXISTS groups_icon_custody_idx ON groups(icon_custody_key)
    WHERE deleted_at IS NULL AND icon_custody_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS groups_header_custody_idx ON groups(header_custody_key)
    WHERE deleted_at IS NULL AND header_custody_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS group_dms_icon_custody_idx ON group_dms(icon_custody_key)
    WHERE icon_custody_key IS NOT NULL;

CREATE OR REPLACE FUNCTION ny_next_image_custody(image text, previous_image text,
    held_key text, previous_owner int, next_owner int) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN image IS NULL OR image IS DISTINCT FROM previous_image THEN NULL
        WHEN held_key = image THEN held_key
        WHEN previous_owner IS DISTINCT FROM next_owner
             AND image = ny_asset_key(image)
             AND split_part(image, '/', 2) = previous_owner::text THEN image
        ELSE NULL
    END;
$$;

CREATE OR REPLACE FUNCTION ny_group_image_custody() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.icon_custody_key := ny_next_image_custody(NEW.icon_data, OLD.icon_data,
        OLD.icon_custody_key, OLD.owner_id, NEW.owner_id);
    NEW.header_custody_key := ny_next_image_custody(NEW.header_image, OLD.header_image,
        OLD.header_custody_key, OLD.owner_id, NEW.owner_id);
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION ny_dm_image_custody() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.icon_custody_key := ny_next_image_custody(NEW.icon_data, OLD.icon_data,
        OLD.icon_custody_key, OLD.host_id, NEW.host_id);
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS groups_image_custody ON groups;
CREATE TRIGGER groups_image_custody
BEFORE UPDATE OF owner_id, icon_data, header_image ON groups
FOR EACH ROW EXECUTE FUNCTION ny_group_image_custody();

DROP TRIGGER IF EXISTS group_dms_image_custody ON group_dms;
CREATE TRIGGER group_dms_image_custody
BEFORE UPDATE OF host_id, icon_data ON group_dms
FOR EACH ROW EXECUTE FUNCTION ny_dm_image_custody();
