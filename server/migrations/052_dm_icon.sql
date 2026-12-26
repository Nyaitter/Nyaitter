-- DMグループのアイコン。
ALTER TABLE group_dms ADD COLUMN IF NOT EXISTS icon_data TEXT;
