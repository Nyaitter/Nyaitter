-- タイムラインの新しい順の走査は、公開ルート投稿だけの細い索引で
-- 著者判定まで済ませる。本文を含む検索用の索引をなめる形や、
-- 飛ばす分の投稿本体を読む形にしない。
CREATE INDEX IF NOT EXISTS idx_posts_public_root_author_created
  ON posts (created_at DESC, id DESC)
  INCLUDE (user_id)
  WHERE group_id IS NULL AND reply_to IS NULL;

-- フォロー・フォロワー一覧の並びは作成日時と相手の ID で決まる。
-- 索引の並びを一覧の並びとそろえ、取得分だけを利用者と結合する。
CREATE INDEX IF NOT EXISTS idx_follows_follower_created_id_desc
  ON follows (follower_id, created_at DESC, following_id DESC);
CREATE INDEX IF NOT EXISTS idx_follows_following_created_id_desc
  ON follows (following_id, created_at DESC, follower_id DESC);
DROP INDEX IF EXISTS idx_follows_follower_created_desc;
DROP INDEX IF EXISTS idx_follows_following_created_desc;
