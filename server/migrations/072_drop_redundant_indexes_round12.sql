-- 前方一致・完全重複で代替索引が選ばれることを確認済みの索引を落とす。
-- follows_pkey / *_created_desc / UNIQUE 索引 / note_ratings_pkey が代替になる。
DROP INDEX IF EXISTS idx_follows_follower;
DROP INDEX IF EXISTS idx_follows_following;
DROP INDEX IF EXISTS idx_sessions_user;
DROP INDEX IF EXISTS idx_users_scid;
DROP INDEX IF EXISTS idx_users_nyaitter_address;
DROP INDEX IF EXISTS idx_note_ratings_note_id;
