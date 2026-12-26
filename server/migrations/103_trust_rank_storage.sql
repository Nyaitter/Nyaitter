-- 信頼ランクの保存。ヒステリシスで Nuisance への出入りを判定するため、現在のランクをユーザーごとに持つ。
CREATE TABLE IF NOT EXISTS trust_ranks (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  rank TEXT NOT NULL CHECK (rank IN ('Trusted','Reliable','Credible','Neutral','Nuisance','Banned')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION reputation_deleted_post() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM reputation_events WHERE scope='post-trust:'||OLD.id::text OR scope='post-trust-penalty:'||OLD.id::text;
  RETURN NULL;
END $$;
