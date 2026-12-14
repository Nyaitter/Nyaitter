-- 最終アクションの記録。認証済みの要求や Realtime 接続で更新する。
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ;

-- 移行時点までに残っている書き込み系の記録から直近を入れる。
-- 記録がどこにもない利用者は NULL のままで、回収対象にしない。
UPDATE users u
SET last_active_at = (
  SELECT MAX(t) FROM (
    SELECT MAX(created_at) AS t FROM posts WHERE user_id = u.id
    UNION ALL SELECT MAX(created_at) FROM likes WHERE user_id = u.id
    UNION ALL SELECT MAX(created_at) FROM stars WHERE user_id = u.id
    UNION ALL SELECT MAX(created_at) FROM reposts WHERE user_id = u.id
    UNION ALL SELECT MAX(sent_at) FROM dm_messages WHERE sender_id = u.id
    UNION ALL SELECT MAX(created_at) FROM sessions WHERE user_id = u.id
  ) s
)
WHERE last_active_at IS NULL;
