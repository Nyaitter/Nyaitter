-- 関連ポストの候補絞り込み用に、タグとジャンルの GIN インデックスを持つ。
CREATE INDEX IF NOT EXISTS idx_posts_tags_gin ON posts USING gin (tags);
CREATE INDEX IF NOT EXISTS idx_posts_genres_gin ON posts USING gin (genres);
