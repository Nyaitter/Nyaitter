-- いいね通知の集約用に、押した人の一覧と総数を通知の行に持つ。
ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS actors JSONB,
  ADD COLUMN IF NOT EXISTS actor_count INTEGER;
