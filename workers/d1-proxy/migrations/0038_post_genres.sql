ALTER TABLE posts ADD COLUMN genres TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS user_genre_affinities (
  user_id INTEGER NOT NULL,
  genre TEXT NOT NULL,
  score REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, genre),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_user_genre_affinities_user_score
  ON user_genre_affinities(user_id, score DESC, genre);
