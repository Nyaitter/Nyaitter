CREATE INDEX IF NOT EXISTS idx_posts_repost_value_source
  ON posts(repost_to, julianday(created_at) DESC, id DESC)
  WHERE repost_to IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posts_repost_value_actor
  ON posts(user_id, julianday(created_at) DESC, id DESC);
