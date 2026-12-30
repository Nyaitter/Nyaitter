-- Reactions with no recorded time remain valid and appear after dated ones.
DROP INDEX IF EXISTS idx_likes_user_created_desc;
DROP INDEX IF EXISTS idx_stars_user_created_desc;
DROP INDEX IF EXISTS idx_likes_post_created_desc;
DROP INDEX IF EXISTS idx_stars_post_created_desc;
CREATE INDEX idx_likes_user_created_desc ON likes (user_id, created_at DESC NULLS LAST, post_id);
CREATE INDEX idx_stars_user_created_desc ON stars (user_id, created_at DESC NULLS LAST, post_id);
CREATE INDEX idx_likes_post_created_desc ON likes (post_id, created_at DESC NULLS LAST, user_id DESC);
CREATE INDEX idx_stars_post_created_desc ON stars (post_id, created_at DESC NULLS LAST, user_id DESC);
