-- ミュートは相手へ知らせずに相手の投稿・通知・DMを受け取らない状態。
-- ブロックとは独立に解除できるよう別テーブルに持つ。
CREATE TABLE IF NOT EXISTS user_mutes (
    user_id INTEGER NOT NULL,
    muted_user_id INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, muted_user_id),
    CHECK (user_id <> muted_user_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (muted_user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 配信時に「送信者をミュートしている受信者」を引くための索引。
CREATE INDEX IF NOT EXISTS idx_user_mutes_muted_user_id
  ON user_mutes (muted_user_id, user_id);
