-- いいね通知の集約時に、同じ投稿への既存の like 通知を探す検索を部分索引で引く。
-- 対象は type='like' の行だけに限り、通知全体の索引を増やさずに済む。
CREATE INDEX IF NOT EXISTS idx_notifications_like_agg
    ON notifications (user_id, post_id, created_at DESC, id DESC)
    WHERE type = 'like';
