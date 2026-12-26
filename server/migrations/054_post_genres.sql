ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS genres JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS user_genre_affinities (
  user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  genre TEXT NOT NULL,
  score NUMERIC NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, genre),
  CONSTRAINT user_genre_affinities_genre_length CHECK (char_length(genre) BETWEEN 1 AND 64),
  CONSTRAINT user_genre_affinities_score_nonnegative CHECK (score >= 0)
);

CREATE INDEX IF NOT EXISTS idx_user_genre_affinities_user_score
  ON user_genre_affinities(user_id, score DESC, genre);
