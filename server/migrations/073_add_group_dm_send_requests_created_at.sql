-- グループDM送信の冪等記録に作成時刻を持たせ、保持期間を過ぎた記録を削除できるようにする。
-- 既存の行は移行時点の時刻で作成されたものとして扱う。
ALTER TABLE group_dm_send_requests ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_group_dm_send_requests_created_at ON group_dm_send_requests (created_at);
