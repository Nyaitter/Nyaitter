-- グループDM送信の冪等記録に作成時刻を持たせ、保持期間を過ぎた記録を削除できるようにする。
ALTER TABLE group_dm_send_requests ADD COLUMN created_at TEXT;
CREATE INDEX IF NOT EXISTS idx_group_dm_send_requests_created_at ON group_dm_send_requests (created_at);
