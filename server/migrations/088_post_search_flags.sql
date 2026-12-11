-- 添付あり、リンクあり、本文ありの判定を列に持つ。順序走査用の索引に
-- 含めることで、否定や has: の組み合わせでも投稿本体を読まずに判定できる。
ALTER TABLE posts ADD COLUMN IF NOT EXISTS search_flags smallint
  GENERATED ALWAYS AS (
    (CASE WHEN jsonb_typeof(attachments) = 'array'
      THEN CASE WHEN jsonb_array_length(attachments) > 0 THEN 1 ELSE 0 END
      ELSE 0 END)
    + (CASE WHEN content ILIKE '%https://%' OR content ILIKE '%http://%' THEN 2 ELSE 0 END)
    + (CASE WHEN TRIM(COALESCE(content, '')) <> '' THEN 4 ELSE 0 END)
  ) STORED;

DROP INDEX IF EXISTS idx_posts_search_ordered;
CREATE INDEX idx_posts_search_ordered
  ON posts (created_at DESC, id DESC)
  INCLUDE (view_content_lower, tags_search_text_lower, reply_to, repost_to, user_id, search_flags)
  WHERE group_id IS NULL;

DROP INDEX IF EXISTS idx_posts_group_created;
CREATE INDEX idx_posts_group_created
  ON posts (group_id, created_at DESC, id DESC)
  INCLUDE (view_content_lower, tags_search_text_lower, user_id, reply_to, repost_to, search_flags)
  WHERE group_id IS NOT NULL;
