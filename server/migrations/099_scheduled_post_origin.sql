-- 予約投稿の委譲元（予約した本人と委譲の種類）を残す。発行時に再検証する。
ALTER TABLE posts ADD COLUMN IF NOT EXISTS scheduled_origin JSONB;
