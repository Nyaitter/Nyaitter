-- ミュートは相手へ知らせずに相手の投稿・通知・DMを受け取らない状態。
-- ブロックとは独立に解除できるよう別テーブルに持つ。
CREATE TABLE IF NOT EXISTS user_mutes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    muted_user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (user_id, muted_user_id),
    CHECK (user_id <> muted_user_id)
);

-- 配信時に「送信者をミュートしている受信者」を引くための索引。
CREATE INDEX IF NOT EXISTS idx_user_mutes_muted_user_id
  ON user_mutes (muted_user_id, user_id);
