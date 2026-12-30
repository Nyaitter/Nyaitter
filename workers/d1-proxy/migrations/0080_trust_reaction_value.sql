CREATE INDEX IF NOT EXISTS idx_likes_user_activity_time_desc ON likes(user_id, julianday(created_at) DESC, post_id);
CREATE INDEX IF NOT EXISTS idx_stars_user_activity_time_desc ON stars(user_id, julianday(created_at) DESC, post_id);
