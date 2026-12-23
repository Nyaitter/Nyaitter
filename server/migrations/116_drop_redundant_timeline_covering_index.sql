-- idx_posts_timeline_covering ((created_at DESC, id DESC) WHERE group_id IS NULL) は
-- idx_posts_search_ordered ((created_at DESC, id DESC) INCLUDE (...) WHERE group_id IS NULL) に完全包含されるため削除する。
-- Planning Time と書き込み負荷・インデックス容量を削減する。
DROP INDEX IF EXISTS idx_posts_timeline_covering;
