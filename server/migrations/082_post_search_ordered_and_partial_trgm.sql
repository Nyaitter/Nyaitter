-- 検索の順序走査は、本文とタグに加えて返信・リポスト・著者の判定も
-- 索引だけで済ませる。タグは小文字化した検索用テキストを持ち、
-- 走査中は小文字化なしに照合できる。
ALTER TABLE posts ADD COLUMN IF NOT EXISTS tags_search_text_lower text
  GENERATED ALWAYS AS (lower(nyaitter_tags_search_text(tags))) STORED;

DROP INDEX IF EXISTS idx_posts_search_ordered;
CREATE INDEX idx_posts_search_ordered
  ON posts (created_at DESC, id DESC)
  INCLUDE (view_content_lower, tags_search_text_lower, reply_to, repost_to, user_id)
  WHERE group_id IS NULL;

-- グループ内の順序走査も同じ列を索引だけで判定する。
DROP INDEX IF EXISTS idx_posts_group_created;
CREATE INDEX idx_posts_group_created
  ON posts (group_id, created_at DESC, id DESC)
  INCLUDE (view_content_lower, tags_search_text_lower, user_id, reply_to, repost_to)
  WHERE group_id IS NOT NULL;

-- 返信だけ、リポストだけへの絞り込みと組み合わせた語の候補確認は、
-- その部分集合だけの trigram 索引で引く。
CREATE INDEX IF NOT EXISTS idx_posts_reply_view_content_trgm
  ON posts USING gin (view_content gin_trgm_ops) WHERE reply_to IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posts_reply_tags_search_trgm
  ON posts USING gin (tags_search_text gin_trgm_ops) WHERE reply_to IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posts_repost_view_content_trgm
  ON posts USING gin (view_content gin_trgm_ops) WHERE repost_to IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posts_repost_tags_search_trgm
  ON posts USING gin (tags_search_text gin_trgm_ops) WHERE repost_to IS NOT NULL;

-- 添付あり、リンクありとの組み合わせも同じ形で引く。
CREATE INDEX IF NOT EXISTS idx_posts_media_view_content_trgm
  ON posts USING gin (view_content gin_trgm_ops)
  WHERE CASE WHEN jsonb_typeof(attachments::jsonb) = 'array' THEN jsonb_array_length(attachments::jsonb) > 0 ELSE FALSE END;
CREATE INDEX IF NOT EXISTS idx_posts_media_tags_search_trgm
  ON posts USING gin (tags_search_text gin_trgm_ops)
  WHERE CASE WHEN jsonb_typeof(attachments::jsonb) = 'array' THEN jsonb_array_length(attachments::jsonb) > 0 ELSE FALSE END;
CREATE INDEX IF NOT EXISTS idx_posts_links_view_content_trgm
  ON posts USING gin (view_content gin_trgm_ops) WHERE content ILIKE '%http%';
CREATE INDEX IF NOT EXISTS idx_posts_links_tags_search_trgm
  ON posts USING gin (tags_search_text gin_trgm_ops) WHERE content ILIKE '%http%';
