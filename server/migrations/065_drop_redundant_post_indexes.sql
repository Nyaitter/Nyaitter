-- posts の重複索引と、現行クエリで使われない索引を削除する。
DROP INDEX IF EXISTS idx_posts_announcements;
DROP INDEX IF EXISTS idx_posts_tags_generated_at;
DROP INDEX IF EXISTS idx_posts_user_id;
DROP INDEX IF EXISTS idx_posts_content_trgm;
DROP INDEX IF EXISTS idx_posts_user_public_created;
DROP INDEX IF EXISTS idx_posts_user_id_public;
DROP INDEX IF EXISTS idx_posts_created_at;
DROP INDEX IF EXISTS idx_posts_public_root_created;
DROP INDEX IF EXISTS idx_posts_user_public_replies_created;
DROP INDEX IF EXISTS idx_posts_user_root_created;
