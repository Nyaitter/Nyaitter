-- has: や is:repost の条件だけでは候補確認で引けず、一致が少ない
-- 投稿の集合でも順序走査が全件をなめることがある。条件に合う投稿
-- だけの順序走査用索引を用意し、その集合の中だけを新しい順に拾える
-- ようにする。含める列は順序走査用の索引とそろえ、投稿本体を
-- 読まずに判定できる形を保つ。
CREATE INDEX IF NOT EXISTS idx_posts_media_created
  ON posts (created_at DESC, id DESC)
  INCLUDE (view_content_lower, tags_search_text_lower, reply_to, repost_to, user_id, search_flags)
  WHERE group_id IS NULL AND (search_flags & 1) <> 0;

CREATE INDEX IF NOT EXISTS idx_posts_links_created
  ON posts (created_at DESC, id DESC)
  INCLUDE (view_content_lower, tags_search_text_lower, reply_to, repost_to, user_id, search_flags)
  WHERE group_id IS NULL AND (search_flags & 2) <> 0;

CREATE INDEX IF NOT EXISTS idx_posts_repost_created
  ON posts (created_at DESC, id DESC)
  INCLUDE (view_content_lower, tags_search_text_lower, reply_to, repost_to, user_id, search_flags)
  WHERE group_id IS NULL AND repost_to IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_posts_reply_created
  ON posts (created_at DESC, id DESC)
  INCLUDE (view_content_lower, tags_search_text_lower, reply_to, repost_to, user_id, search_flags)
  WHERE group_id IS NULL AND reply_to IS NOT NULL;
