-- 抽出待ちの投稿を探すとき、本文抽出がまだ済んでいない投稿（view_content IS NULL）を
-- 全表の走査にせず引けるよう、その行だけを指す部分索引を用意する。
CREATE INDEX IF NOT EXISTS idx_posts_view_content_null
  ON posts (id)
  WHERE view_content IS NULL;
