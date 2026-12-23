-- 本番で idx_scan = 0 の未使用インデックスを削除し、書き込み負荷・Planning Time・メモリ消費を抑える。
DROP INDEX IF EXISTS idx_posts_reply_view_content_trgm;
DROP INDEX IF EXISTS idx_posts_reply_tags_search_trgm;
DROP INDEX IF EXISTS idx_posts_repost_view_content_trgm;
DROP INDEX IF EXISTS idx_posts_repost_tags_search_trgm;
DROP INDEX IF EXISTS idx_posts_media_view_content_trgm;
DROP INDEX IF EXISTS idx_posts_media_tags_search_trgm;
DROP INDEX IF EXISTS idx_posts_links_view_content_trgm;
DROP INDEX IF EXISTS idx_posts_links_tags_search_trgm;
DROP INDEX IF EXISTS idx_posts_repost_created;
DROP INDEX IF EXISTS idx_posts_reply_created;
