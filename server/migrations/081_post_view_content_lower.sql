-- 単純検索の順序走査は行ごとに本文を小文字化していたため、照合より
-- 小文字化に時間がかかっていた。小文字化した本文を持ち、順序走査用の
-- 索引に含めることで、走査中は小文字化なしに照合できる。
ALTER TABLE posts ADD COLUMN IF NOT EXISTS view_content_lower text
  GENERATED ALWAYS AS (lower(view_content)) STORED;

DROP INDEX IF EXISTS idx_posts_search_ordered;
CREATE INDEX idx_posts_search_ordered
  ON posts (created_at DESC, id DESC)
  INCLUDE (view_content_lower, tags_search_text)
  WHERE group_id IS NULL;
