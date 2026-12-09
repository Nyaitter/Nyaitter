-- 容量削減: 重複・未使用のインデックス、期限切れの一過性データ、未使用の列を削除する。
DROP INDEX IF EXISTS idx_notifications_user_created_id_desc;
DROP INDEX IF EXISTS idx_posts_user_created_id_desc;
DROP INDEX IF EXISTS idx_posts_lock_created_at;
DROP INDEX IF EXISTS idx_likes_post_id;
DROP INDEX IF EXISTS idx_likes_created_at_desc;
DROP INDEX IF EXISTS idx_stars_post_id;
DELETE FROM mod_logs WHERE action = 'moderate_post_retry' AND created_at::timestamptz < now() - interval '7 days';
DELETE FROM sessions WHERE expires_at < now();
ALTER TABLE sessions DROP COLUMN IF EXISTS ip;
DELETE FROM login_approvals WHERE expires_at < now();
DELETE FROM notifications WHERE created_at < now() - interval '90 days';
