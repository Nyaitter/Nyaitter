-- おすすめのいいね評価価値は、いいねを付けた人の直近90日のいいね総数で
-- 重み付けする。候補のいいね付けた人ごとに likes を数え直すと、総数が
-- 大きい利用者ほど重くなるため、総数を恒常カウンタとして保持する。
-- 日次内訳は、90日を過ぎた分を定期的に差し引くために持つ。
CREATE TABLE IF NOT EXISTS user_like_totals (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  total INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_like_daily_counts (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

-- 期限切れの差し引きがどこまで済んでいるか。カウンタには
-- swept_through_day より後の日のいいねだけが含まれる。
CREATE TABLE IF NOT EXISTS user_like_totals_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  swept_through_day DATE NOT NULL
);

INSERT INTO user_like_totals_state (id, swept_through_day)
VALUES (1, (NOW() AT TIME ZONE 'UTC')::date - 90)
ON CONFLICT (id) DO NOTHING;

INSERT INTO user_like_daily_counts (user_id, day, count)
SELECT user_id, (created_at AT TIME ZONE 'UTC')::date, COUNT(*)::int
FROM likes
WHERE (created_at AT TIME ZONE 'UTC')::date > (NOW() AT TIME ZONE 'UTC')::date - 90
GROUP BY user_id, (created_at AT TIME ZONE 'UTC')::date
ON CONFLICT (user_id, day) DO UPDATE SET count = EXCLUDED.count;

INSERT INTO user_like_totals (user_id, total)
SELECT user_id, SUM(count)::int
FROM user_like_daily_counts
GROUP BY user_id
ON CONFLICT (user_id) DO UPDATE SET total = EXCLUDED.total;
