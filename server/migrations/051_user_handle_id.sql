-- HandleID。利用者が任意に設定できる変更可能なIDで、全利用者の中で重複しない。
ALTER TABLE users ADD COLUMN IF NOT EXISTS handle_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS users_handle_id_unique ON users (lower(handle_id)) WHERE handle_id IS NOT NULL;
