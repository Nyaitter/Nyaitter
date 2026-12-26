-- 著者ごとの新しい順の取得は、グループと返信の判定まで索引で済ませる。
-- 判定列が索引に無いと、候補の投稿本体を1件ずつ読む形になり、
-- フォロー中タイムラインの著者ごとの取得が桁違いに重くなる。
CREATE INDEX IF NOT EXISTS idx_posts_user_created_covering
  ON posts (user_id, created_at DESC, id DESC)
  INCLUDE (group_id, reply_to);
DROP INDEX IF EXISTS idx_posts_profile_covering;
