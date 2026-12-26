CREATE INDEX IF NOT EXISTS idx_posts_repost_to_created
  ON posts (repost_to, created_at DESC, id DESC)
  WHERE repost_to IS NOT NULL;
