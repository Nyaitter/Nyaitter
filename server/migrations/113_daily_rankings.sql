-- All scores are published together. Reads never aggregate the source tables.
CREATE TABLE IF NOT EXISTS daily_ranking_days (
    day TEXT PRIMARY KEY,
    as_of TEXT NOT NULL,
    build_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS daily_ranking_entries (
    day TEXT NOT NULL REFERENCES daily_ranking_days(day) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    metric TEXT NOT NULL,
    rank INTEGER NOT NULL,
    score BIGINT NOT NULL,
    entity_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
    post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
    PRIMARY KEY (day, scope, metric, rank)
);
CREATE INDEX IF NOT EXISTS idx_daily_ranking_own ON daily_ranking_entries(day,scope,metric,user_id,rank);
-- Avoid long child scans during account or post deletion.
CREATE INDEX IF NOT EXISTS idx_daily_ranking_owner ON daily_ranking_entries(user_id);
CREATE INDEX IF NOT EXISTS idx_daily_ranking_post ON daily_ranking_entries(post_id) WHERE post_id IS NOT NULL;
