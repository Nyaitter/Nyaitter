-- 簡易検索のタグ照合を検索用テキストの形へ統一したため、tags::text 側の trigram 索引を削除する。
DROP INDEX IF EXISTS idx_posts_tags_text_trgm;
