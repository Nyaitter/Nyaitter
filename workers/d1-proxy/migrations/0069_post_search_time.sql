CREATE INDEX IF NOT EXISTS idx_posts_search_utc
    ON posts(julianday(created_at), id)
    WHERE group_id IS NULL;
