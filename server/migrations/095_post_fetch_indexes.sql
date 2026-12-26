-- フォロー中タイムラインは著者ごとに新しい順で集める。対象はグループ外の
-- ルート投稿だけなので、その範囲だけの索引にすると返信とグループ投稿の
-- 分を辿らずに済む。深い位置の取得ほど効く。
CREATE INDEX IF NOT EXISTS idx_posts_root_author_created
  ON posts (user_id, created_at DESC, id DESC)
  WHERE group_id IS NULL AND reply_to IS NULL;
