-- 検索・抽出の定義の版をポストに記録する。生成済みのポストは現行の定義（版1）で付け直し済みのため版1を刻む。
ALTER TABLE posts ADD COLUMN IF NOT EXISTS extraction_version integer NOT NULL DEFAULT 0;
UPDATE posts SET extraction_version = 1 WHERE tags_generated_at IS NOT NULL AND extraction_version < 1;
CREATE INDEX IF NOT EXISTS idx_posts_extraction_version ON posts (extraction_version, id);
