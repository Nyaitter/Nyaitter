-- 重いクエリ向けの追加インデックス。いずれも既存クエリの結果は変えず、
-- 走査コストだけを下げる。冪等（IF NOT EXISTS）で再実行しても安全。
-- PostgreSQL 固有の構文を含むため、移行ランナーが PostgreSQL
-- アダプタでのみ適用する（D1・InMemory は対象外）。

-- 1. 投稿時の購読者検索（PostgresAdapter.getUserPostSubscribers）。
--    settings->'user_notifications' への jsonb 包含判定を GIN で引けるようにし、
--    users 全表走査を避ける。
CREATE INDEX IF NOT EXISTS idx_users_notification_subscriptions_gin
    ON users USING gin ((settings->'user_notifications'));

-- 2. ランキングのいいね数・スター数集計（PostgresAdapter.getUserRanking）。
--    posts のカウンタ列を user_id 単位で合計するため、反応テーブルとの
--    結合なしにインデックスだけで集計できるようにする。
CREATE INDEX IF NOT EXISTS idx_posts_user_reaction_counters
    ON posts (user_id, like_count, star_count);

-- 3. ユーザー検索（PostgresAdapter.searchUsers）の ILIKE を高速化する。
--    pg_trgm が使えない環境では 030 と同様に索引作成だけを飛ばす。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm') THEN
    EXECUTE 'CREATE EXTENSION IF NOT EXISTS pg_trgm';
  ELSE
    RAISE NOTICE 'pg_trgm is not available; skipping user search indexes';
  END IF;
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_users_name_trgm ON users USING gin (name gin_trgm_ops)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_users_handle_trgm ON users USING gin (handle gin_trgm_ops)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_users_handle_id_trgm ON users USING gin (handle_id gin_trgm_ops)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_users_bio_trgm ON users USING gin (bio gin_trgm_ops)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_users_id_text_trgm ON users USING gin ((id::text) gin_trgm_ops)';
  ELSE
    RAISE NOTICE 'pg_trgm extension is not installed; skipping user search indexes';
  END IF;
END
$$;
