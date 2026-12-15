-- 信頼ランクの保存。ヒステリシスで Nuisance への出入りを判定するため、現在のランクをユーザーごとに持つ。
CREATE TABLE IF NOT EXISTS trust_ranks (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  rank TEXT NOT NULL CHECK (rank IN ('Trusted','Reliable','Credible','Neutral','Nuisance','Banned')),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DROP TRIGGER IF EXISTS reputation_post_delete;
CREATE TRIGGER reputation_post_delete AFTER DELETE ON posts BEGIN
  DELETE FROM reputation_events WHERE scope='post-trust:'||CAST(OLD.id AS TEXT) OR scope='post-trust-penalty:'||CAST(OLD.id AS TEXT);
END;
