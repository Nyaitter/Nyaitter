-- 関与の数え方を変える。view は行を持たず推定カウンタだけにし、
-- reaction は Roaring bitmap、detail は HyperLogLog でポストごとに1行持つ。
-- view のおすすめ割り引き判定は user_recent_views へ分離する。

CREATE TABLE IF NOT EXISTS post_impression_sketches (
    post_id INTEGER PRIMARY KEY,
    reaction_bitmap BLOB,
    detail_hll BLOB
);

CREATE TABLE IF NOT EXISTS user_recent_views (
    user_id INTEGER NOT NULL,
    post_id INTEGER NOT NULL,
    viewed_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, post_id)
);

CREATE INDEX IF NOT EXISTS user_recent_views_user_viewed_idx
  ON user_recent_views (user_id, viewed_at DESC);

ALTER TABLE posts ADD COLUMN impression_view_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE posts ADD COLUMN impression_reaction_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE posts ADD COLUMN impression_detail_count INTEGER NOT NULL DEFAULT 0;

UPDATE posts SET
  impression_view_count = (SELECT COUNT(*) FROM post_impressions WHERE post_id = posts.id AND kind = 'view'),
  impression_reaction_count = (SELECT COUNT(*) FROM post_impressions WHERE post_id = posts.id AND kind = 'reaction'),
  impression_detail_count = (SELECT COUNT(*) FROM post_impressions WHERE post_id = posts.id AND kind = 'detail');

WITH RECURSIVE regs(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM regs WHERE n < 255),
chunk AS (
  SELECT DISTINCT post_id FROM post_impressions
  WHERE post_id % 10 = 0 AND kind IN ('reaction', 'detail')
),
reaction AS (
  SELECT post_id,
    unhex(printf('%04x', count(*)) || group_concat(container_hex, '' ORDER BY hi)) AS bitmap
  FROM (
    SELECT post_id, hi,
      printf('%04x%04x', hi, count(*) - 1) || '00'
      || group_concat(printf('%04x', lo), '' ORDER BY lo) AS container_hex
    FROM (
      SELECT post_id, user_id / 65536 AS hi, user_id % 65536 AS lo
      FROM post_impressions
      WHERE kind = 'reaction' AND post_id % 10 = 0
    )
    GROUP BY post_id, hi
  )
  GROUP BY post_id
),
step1 AS (
  SELECT post_id, (user_id + 2654435769) % 4294967296 AS y
  FROM post_impressions
  WHERE kind = 'detail' AND post_id % 10 = 0
),
step2 AS (
  SELECT post_id, (((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 % 65536) + 65536 * ((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 / 65536) + (((y | (y / 65536)) & ~((y) & ((y / 65536)))) / 65536) * (2246822519 % 65536))) % 4294967296) AS z FROM step1
),
step3 AS (
  SELECT post_id, (((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 % 65536) + 65536 * ((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 / 65536) + (((z | (z / 8192)) & ~((z) & ((z / 8192)))) / 65536) * (3266489917 % 65536))) % 4294967296) AS z FROM step2
),
step4 AS (
  SELECT post_id, ((z | (z / 65536)) & ~((z) & ((z / 65536)))) AS h FROM step3
),
ranked AS (
  SELECT post_id, h / 16777216 AS reg, CASE WHEN h % 16777216 >= 8388608 THEN 1 WHEN h % 16777216 >= 4194304 THEN 2 WHEN h % 16777216 >= 2097152 THEN 3 WHEN h % 16777216 >= 1048576 THEN 4 WHEN h % 16777216 >= 524288 THEN 5 WHEN h % 16777216 >= 262144 THEN 6 WHEN h % 16777216 >= 131072 THEN 7 WHEN h % 16777216 >= 65536 THEN 8 WHEN h % 16777216 >= 32768 THEN 9 WHEN h % 16777216 >= 16384 THEN 10 WHEN h % 16777216 >= 8192 THEN 11 WHEN h % 16777216 >= 4096 THEN 12 WHEN h % 16777216 >= 2048 THEN 13 WHEN h % 16777216 >= 1024 THEN 14 WHEN h % 16777216 >= 512 THEN 15 WHEN h % 16777216 >= 256 THEN 16 WHEN h % 16777216 >= 128 THEN 17 WHEN h % 16777216 >= 64 THEN 18 WHEN h % 16777216 >= 32 THEN 19 WHEN h % 16777216 >= 16 THEN 20 WHEN h % 16777216 >= 8 THEN 21 WHEN h % 16777216 >= 4 THEN 22 WHEN h % 16777216 >= 2 THEN 23 WHEN h % 16777216 >= 1 THEN 24 ELSE 25 END AS rank FROM step4
),
maxed AS (
  SELECT post_id, reg, max(rank) AS max_rank FROM ranked GROUP BY post_id, reg
),
detail AS (
  SELECT p.post_id,
    unhex(group_concat(printf('%02x', coalesce(m.max_rank, 0)), '' ORDER BY g.n)) AS hll
  FROM chunk p
  CROSS JOIN regs g
  LEFT JOIN maxed m ON m.post_id = p.post_id AND m.reg = g.n
  GROUP BY p.post_id
)
INSERT INTO post_impression_sketches (post_id, reaction_bitmap, detail_hll)
SELECT c.post_id, r.bitmap, d.hll
FROM chunk c
LEFT JOIN reaction r ON r.post_id = c.post_id
LEFT JOIN detail d ON d.post_id = c.post_id;

WITH RECURSIVE regs(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM regs WHERE n < 255),
chunk AS (
  SELECT DISTINCT post_id FROM post_impressions
  WHERE post_id % 10 = 1 AND kind IN ('reaction', 'detail')
),
reaction AS (
  SELECT post_id,
    unhex(printf('%04x', count(*)) || group_concat(container_hex, '' ORDER BY hi)) AS bitmap
  FROM (
    SELECT post_id, hi,
      printf('%04x%04x', hi, count(*) - 1) || '00'
      || group_concat(printf('%04x', lo), '' ORDER BY lo) AS container_hex
    FROM (
      SELECT post_id, user_id / 65536 AS hi, user_id % 65536 AS lo
      FROM post_impressions
      WHERE kind = 'reaction' AND post_id % 10 = 1
    )
    GROUP BY post_id, hi
  )
  GROUP BY post_id
),
step1 AS (
  SELECT post_id, (user_id + 2654435769) % 4294967296 AS y
  FROM post_impressions
  WHERE kind = 'detail' AND post_id % 10 = 1
),
step2 AS (
  SELECT post_id, (((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 % 65536) + 65536 * ((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 / 65536) + (((y | (y / 65536)) & ~((y) & ((y / 65536)))) / 65536) * (2246822519 % 65536))) % 4294967296) AS z FROM step1
),
step3 AS (
  SELECT post_id, (((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 % 65536) + 65536 * ((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 / 65536) + (((z | (z / 8192)) & ~((z) & ((z / 8192)))) / 65536) * (3266489917 % 65536))) % 4294967296) AS z FROM step2
),
step4 AS (
  SELECT post_id, ((z | (z / 65536)) & ~((z) & ((z / 65536)))) AS h FROM step3
),
ranked AS (
  SELECT post_id, h / 16777216 AS reg, CASE WHEN h % 16777216 >= 8388608 THEN 1 WHEN h % 16777216 >= 4194304 THEN 2 WHEN h % 16777216 >= 2097152 THEN 3 WHEN h % 16777216 >= 1048576 THEN 4 WHEN h % 16777216 >= 524288 THEN 5 WHEN h % 16777216 >= 262144 THEN 6 WHEN h % 16777216 >= 131072 THEN 7 WHEN h % 16777216 >= 65536 THEN 8 WHEN h % 16777216 >= 32768 THEN 9 WHEN h % 16777216 >= 16384 THEN 10 WHEN h % 16777216 >= 8192 THEN 11 WHEN h % 16777216 >= 4096 THEN 12 WHEN h % 16777216 >= 2048 THEN 13 WHEN h % 16777216 >= 1024 THEN 14 WHEN h % 16777216 >= 512 THEN 15 WHEN h % 16777216 >= 256 THEN 16 WHEN h % 16777216 >= 128 THEN 17 WHEN h % 16777216 >= 64 THEN 18 WHEN h % 16777216 >= 32 THEN 19 WHEN h % 16777216 >= 16 THEN 20 WHEN h % 16777216 >= 8 THEN 21 WHEN h % 16777216 >= 4 THEN 22 WHEN h % 16777216 >= 2 THEN 23 WHEN h % 16777216 >= 1 THEN 24 ELSE 25 END AS rank FROM step4
),
maxed AS (
  SELECT post_id, reg, max(rank) AS max_rank FROM ranked GROUP BY post_id, reg
),
detail AS (
  SELECT p.post_id,
    unhex(group_concat(printf('%02x', coalesce(m.max_rank, 0)), '' ORDER BY g.n)) AS hll
  FROM chunk p
  CROSS JOIN regs g
  LEFT JOIN maxed m ON m.post_id = p.post_id AND m.reg = g.n
  GROUP BY p.post_id
)
INSERT INTO post_impression_sketches (post_id, reaction_bitmap, detail_hll)
SELECT c.post_id, r.bitmap, d.hll
FROM chunk c
LEFT JOIN reaction r ON r.post_id = c.post_id
LEFT JOIN detail d ON d.post_id = c.post_id;

WITH RECURSIVE regs(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM regs WHERE n < 255),
chunk AS (
  SELECT DISTINCT post_id FROM post_impressions
  WHERE post_id % 10 = 2 AND kind IN ('reaction', 'detail')
),
reaction AS (
  SELECT post_id,
    unhex(printf('%04x', count(*)) || group_concat(container_hex, '' ORDER BY hi)) AS bitmap
  FROM (
    SELECT post_id, hi,
      printf('%04x%04x', hi, count(*) - 1) || '00'
      || group_concat(printf('%04x', lo), '' ORDER BY lo) AS container_hex
    FROM (
      SELECT post_id, user_id / 65536 AS hi, user_id % 65536 AS lo
      FROM post_impressions
      WHERE kind = 'reaction' AND post_id % 10 = 2
    )
    GROUP BY post_id, hi
  )
  GROUP BY post_id
),
step1 AS (
  SELECT post_id, (user_id + 2654435769) % 4294967296 AS y
  FROM post_impressions
  WHERE kind = 'detail' AND post_id % 10 = 2
),
step2 AS (
  SELECT post_id, (((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 % 65536) + 65536 * ((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 / 65536) + (((y | (y / 65536)) & ~((y) & ((y / 65536)))) / 65536) * (2246822519 % 65536))) % 4294967296) AS z FROM step1
),
step3 AS (
  SELECT post_id, (((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 % 65536) + 65536 * ((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 / 65536) + (((z | (z / 8192)) & ~((z) & ((z / 8192)))) / 65536) * (3266489917 % 65536))) % 4294967296) AS z FROM step2
),
step4 AS (
  SELECT post_id, ((z | (z / 65536)) & ~((z) & ((z / 65536)))) AS h FROM step3
),
ranked AS (
  SELECT post_id, h / 16777216 AS reg, CASE WHEN h % 16777216 >= 8388608 THEN 1 WHEN h % 16777216 >= 4194304 THEN 2 WHEN h % 16777216 >= 2097152 THEN 3 WHEN h % 16777216 >= 1048576 THEN 4 WHEN h % 16777216 >= 524288 THEN 5 WHEN h % 16777216 >= 262144 THEN 6 WHEN h % 16777216 >= 131072 THEN 7 WHEN h % 16777216 >= 65536 THEN 8 WHEN h % 16777216 >= 32768 THEN 9 WHEN h % 16777216 >= 16384 THEN 10 WHEN h % 16777216 >= 8192 THEN 11 WHEN h % 16777216 >= 4096 THEN 12 WHEN h % 16777216 >= 2048 THEN 13 WHEN h % 16777216 >= 1024 THEN 14 WHEN h % 16777216 >= 512 THEN 15 WHEN h % 16777216 >= 256 THEN 16 WHEN h % 16777216 >= 128 THEN 17 WHEN h % 16777216 >= 64 THEN 18 WHEN h % 16777216 >= 32 THEN 19 WHEN h % 16777216 >= 16 THEN 20 WHEN h % 16777216 >= 8 THEN 21 WHEN h % 16777216 >= 4 THEN 22 WHEN h % 16777216 >= 2 THEN 23 WHEN h % 16777216 >= 1 THEN 24 ELSE 25 END AS rank FROM step4
),
maxed AS (
  SELECT post_id, reg, max(rank) AS max_rank FROM ranked GROUP BY post_id, reg
),
detail AS (
  SELECT p.post_id,
    unhex(group_concat(printf('%02x', coalesce(m.max_rank, 0)), '' ORDER BY g.n)) AS hll
  FROM chunk p
  CROSS JOIN regs g
  LEFT JOIN maxed m ON m.post_id = p.post_id AND m.reg = g.n
  GROUP BY p.post_id
)
INSERT INTO post_impression_sketches (post_id, reaction_bitmap, detail_hll)
SELECT c.post_id, r.bitmap, d.hll
FROM chunk c
LEFT JOIN reaction r ON r.post_id = c.post_id
LEFT JOIN detail d ON d.post_id = c.post_id;

WITH RECURSIVE regs(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM regs WHERE n < 255),
chunk AS (
  SELECT DISTINCT post_id FROM post_impressions
  WHERE post_id % 10 = 3 AND kind IN ('reaction', 'detail')
),
reaction AS (
  SELECT post_id,
    unhex(printf('%04x', count(*)) || group_concat(container_hex, '' ORDER BY hi)) AS bitmap
  FROM (
    SELECT post_id, hi,
      printf('%04x%04x', hi, count(*) - 1) || '00'
      || group_concat(printf('%04x', lo), '' ORDER BY lo) AS container_hex
    FROM (
      SELECT post_id, user_id / 65536 AS hi, user_id % 65536 AS lo
      FROM post_impressions
      WHERE kind = 'reaction' AND post_id % 10 = 3
    )
    GROUP BY post_id, hi
  )
  GROUP BY post_id
),
step1 AS (
  SELECT post_id, (user_id + 2654435769) % 4294967296 AS y
  FROM post_impressions
  WHERE kind = 'detail' AND post_id % 10 = 3
),
step2 AS (
  SELECT post_id, (((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 % 65536) + 65536 * ((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 / 65536) + (((y | (y / 65536)) & ~((y) & ((y / 65536)))) / 65536) * (2246822519 % 65536))) % 4294967296) AS z FROM step1
),
step3 AS (
  SELECT post_id, (((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 % 65536) + 65536 * ((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 / 65536) + (((z | (z / 8192)) & ~((z) & ((z / 8192)))) / 65536) * (3266489917 % 65536))) % 4294967296) AS z FROM step2
),
step4 AS (
  SELECT post_id, ((z | (z / 65536)) & ~((z) & ((z / 65536)))) AS h FROM step3
),
ranked AS (
  SELECT post_id, h / 16777216 AS reg, CASE WHEN h % 16777216 >= 8388608 THEN 1 WHEN h % 16777216 >= 4194304 THEN 2 WHEN h % 16777216 >= 2097152 THEN 3 WHEN h % 16777216 >= 1048576 THEN 4 WHEN h % 16777216 >= 524288 THEN 5 WHEN h % 16777216 >= 262144 THEN 6 WHEN h % 16777216 >= 131072 THEN 7 WHEN h % 16777216 >= 65536 THEN 8 WHEN h % 16777216 >= 32768 THEN 9 WHEN h % 16777216 >= 16384 THEN 10 WHEN h % 16777216 >= 8192 THEN 11 WHEN h % 16777216 >= 4096 THEN 12 WHEN h % 16777216 >= 2048 THEN 13 WHEN h % 16777216 >= 1024 THEN 14 WHEN h % 16777216 >= 512 THEN 15 WHEN h % 16777216 >= 256 THEN 16 WHEN h % 16777216 >= 128 THEN 17 WHEN h % 16777216 >= 64 THEN 18 WHEN h % 16777216 >= 32 THEN 19 WHEN h % 16777216 >= 16 THEN 20 WHEN h % 16777216 >= 8 THEN 21 WHEN h % 16777216 >= 4 THEN 22 WHEN h % 16777216 >= 2 THEN 23 WHEN h % 16777216 >= 1 THEN 24 ELSE 25 END AS rank FROM step4
),
maxed AS (
  SELECT post_id, reg, max(rank) AS max_rank FROM ranked GROUP BY post_id, reg
),
detail AS (
  SELECT p.post_id,
    unhex(group_concat(printf('%02x', coalesce(m.max_rank, 0)), '' ORDER BY g.n)) AS hll
  FROM chunk p
  CROSS JOIN regs g
  LEFT JOIN maxed m ON m.post_id = p.post_id AND m.reg = g.n
  GROUP BY p.post_id
)
INSERT INTO post_impression_sketches (post_id, reaction_bitmap, detail_hll)
SELECT c.post_id, r.bitmap, d.hll
FROM chunk c
LEFT JOIN reaction r ON r.post_id = c.post_id
LEFT JOIN detail d ON d.post_id = c.post_id;

WITH RECURSIVE regs(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM regs WHERE n < 255),
chunk AS (
  SELECT DISTINCT post_id FROM post_impressions
  WHERE post_id % 10 = 4 AND kind IN ('reaction', 'detail')
),
reaction AS (
  SELECT post_id,
    unhex(printf('%04x', count(*)) || group_concat(container_hex, '' ORDER BY hi)) AS bitmap
  FROM (
    SELECT post_id, hi,
      printf('%04x%04x', hi, count(*) - 1) || '00'
      || group_concat(printf('%04x', lo), '' ORDER BY lo) AS container_hex
    FROM (
      SELECT post_id, user_id / 65536 AS hi, user_id % 65536 AS lo
      FROM post_impressions
      WHERE kind = 'reaction' AND post_id % 10 = 4
    )
    GROUP BY post_id, hi
  )
  GROUP BY post_id
),
step1 AS (
  SELECT post_id, (user_id + 2654435769) % 4294967296 AS y
  FROM post_impressions
  WHERE kind = 'detail' AND post_id % 10 = 4
),
step2 AS (
  SELECT post_id, (((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 % 65536) + 65536 * ((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 / 65536) + (((y | (y / 65536)) & ~((y) & ((y / 65536)))) / 65536) * (2246822519 % 65536))) % 4294967296) AS z FROM step1
),
step3 AS (
  SELECT post_id, (((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 % 65536) + 65536 * ((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 / 65536) + (((z | (z / 8192)) & ~((z) & ((z / 8192)))) / 65536) * (3266489917 % 65536))) % 4294967296) AS z FROM step2
),
step4 AS (
  SELECT post_id, ((z | (z / 65536)) & ~((z) & ((z / 65536)))) AS h FROM step3
),
ranked AS (
  SELECT post_id, h / 16777216 AS reg, CASE WHEN h % 16777216 >= 8388608 THEN 1 WHEN h % 16777216 >= 4194304 THEN 2 WHEN h % 16777216 >= 2097152 THEN 3 WHEN h % 16777216 >= 1048576 THEN 4 WHEN h % 16777216 >= 524288 THEN 5 WHEN h % 16777216 >= 262144 THEN 6 WHEN h % 16777216 >= 131072 THEN 7 WHEN h % 16777216 >= 65536 THEN 8 WHEN h % 16777216 >= 32768 THEN 9 WHEN h % 16777216 >= 16384 THEN 10 WHEN h % 16777216 >= 8192 THEN 11 WHEN h % 16777216 >= 4096 THEN 12 WHEN h % 16777216 >= 2048 THEN 13 WHEN h % 16777216 >= 1024 THEN 14 WHEN h % 16777216 >= 512 THEN 15 WHEN h % 16777216 >= 256 THEN 16 WHEN h % 16777216 >= 128 THEN 17 WHEN h % 16777216 >= 64 THEN 18 WHEN h % 16777216 >= 32 THEN 19 WHEN h % 16777216 >= 16 THEN 20 WHEN h % 16777216 >= 8 THEN 21 WHEN h % 16777216 >= 4 THEN 22 WHEN h % 16777216 >= 2 THEN 23 WHEN h % 16777216 >= 1 THEN 24 ELSE 25 END AS rank FROM step4
),
maxed AS (
  SELECT post_id, reg, max(rank) AS max_rank FROM ranked GROUP BY post_id, reg
),
detail AS (
  SELECT p.post_id,
    unhex(group_concat(printf('%02x', coalesce(m.max_rank, 0)), '' ORDER BY g.n)) AS hll
  FROM chunk p
  CROSS JOIN regs g
  LEFT JOIN maxed m ON m.post_id = p.post_id AND m.reg = g.n
  GROUP BY p.post_id
)
INSERT INTO post_impression_sketches (post_id, reaction_bitmap, detail_hll)
SELECT c.post_id, r.bitmap, d.hll
FROM chunk c
LEFT JOIN reaction r ON r.post_id = c.post_id
LEFT JOIN detail d ON d.post_id = c.post_id;

WITH RECURSIVE regs(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM regs WHERE n < 255),
chunk AS (
  SELECT DISTINCT post_id FROM post_impressions
  WHERE post_id % 10 = 5 AND kind IN ('reaction', 'detail')
),
reaction AS (
  SELECT post_id,
    unhex(printf('%04x', count(*)) || group_concat(container_hex, '' ORDER BY hi)) AS bitmap
  FROM (
    SELECT post_id, hi,
      printf('%04x%04x', hi, count(*) - 1) || '00'
      || group_concat(printf('%04x', lo), '' ORDER BY lo) AS container_hex
    FROM (
      SELECT post_id, user_id / 65536 AS hi, user_id % 65536 AS lo
      FROM post_impressions
      WHERE kind = 'reaction' AND post_id % 10 = 5
    )
    GROUP BY post_id, hi
  )
  GROUP BY post_id
),
step1 AS (
  SELECT post_id, (user_id + 2654435769) % 4294967296 AS y
  FROM post_impressions
  WHERE kind = 'detail' AND post_id % 10 = 5
),
step2 AS (
  SELECT post_id, (((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 % 65536) + 65536 * ((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 / 65536) + (((y | (y / 65536)) & ~((y) & ((y / 65536)))) / 65536) * (2246822519 % 65536))) % 4294967296) AS z FROM step1
),
step3 AS (
  SELECT post_id, (((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 % 65536) + 65536 * ((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 / 65536) + (((z | (z / 8192)) & ~((z) & ((z / 8192)))) / 65536) * (3266489917 % 65536))) % 4294967296) AS z FROM step2
),
step4 AS (
  SELECT post_id, ((z | (z / 65536)) & ~((z) & ((z / 65536)))) AS h FROM step3
),
ranked AS (
  SELECT post_id, h / 16777216 AS reg, CASE WHEN h % 16777216 >= 8388608 THEN 1 WHEN h % 16777216 >= 4194304 THEN 2 WHEN h % 16777216 >= 2097152 THEN 3 WHEN h % 16777216 >= 1048576 THEN 4 WHEN h % 16777216 >= 524288 THEN 5 WHEN h % 16777216 >= 262144 THEN 6 WHEN h % 16777216 >= 131072 THEN 7 WHEN h % 16777216 >= 65536 THEN 8 WHEN h % 16777216 >= 32768 THEN 9 WHEN h % 16777216 >= 16384 THEN 10 WHEN h % 16777216 >= 8192 THEN 11 WHEN h % 16777216 >= 4096 THEN 12 WHEN h % 16777216 >= 2048 THEN 13 WHEN h % 16777216 >= 1024 THEN 14 WHEN h % 16777216 >= 512 THEN 15 WHEN h % 16777216 >= 256 THEN 16 WHEN h % 16777216 >= 128 THEN 17 WHEN h % 16777216 >= 64 THEN 18 WHEN h % 16777216 >= 32 THEN 19 WHEN h % 16777216 >= 16 THEN 20 WHEN h % 16777216 >= 8 THEN 21 WHEN h % 16777216 >= 4 THEN 22 WHEN h % 16777216 >= 2 THEN 23 WHEN h % 16777216 >= 1 THEN 24 ELSE 25 END AS rank FROM step4
),
maxed AS (
  SELECT post_id, reg, max(rank) AS max_rank FROM ranked GROUP BY post_id, reg
),
detail AS (
  SELECT p.post_id,
    unhex(group_concat(printf('%02x', coalesce(m.max_rank, 0)), '' ORDER BY g.n)) AS hll
  FROM chunk p
  CROSS JOIN regs g
  LEFT JOIN maxed m ON m.post_id = p.post_id AND m.reg = g.n
  GROUP BY p.post_id
)
INSERT INTO post_impression_sketches (post_id, reaction_bitmap, detail_hll)
SELECT c.post_id, r.bitmap, d.hll
FROM chunk c
LEFT JOIN reaction r ON r.post_id = c.post_id
LEFT JOIN detail d ON d.post_id = c.post_id;

WITH RECURSIVE regs(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM regs WHERE n < 255),
chunk AS (
  SELECT DISTINCT post_id FROM post_impressions
  WHERE post_id % 10 = 6 AND kind IN ('reaction', 'detail')
),
reaction AS (
  SELECT post_id,
    unhex(printf('%04x', count(*)) || group_concat(container_hex, '' ORDER BY hi)) AS bitmap
  FROM (
    SELECT post_id, hi,
      printf('%04x%04x', hi, count(*) - 1) || '00'
      || group_concat(printf('%04x', lo), '' ORDER BY lo) AS container_hex
    FROM (
      SELECT post_id, user_id / 65536 AS hi, user_id % 65536 AS lo
      FROM post_impressions
      WHERE kind = 'reaction' AND post_id % 10 = 6
    )
    GROUP BY post_id, hi
  )
  GROUP BY post_id
),
step1 AS (
  SELECT post_id, (user_id + 2654435769) % 4294967296 AS y
  FROM post_impressions
  WHERE kind = 'detail' AND post_id % 10 = 6
),
step2 AS (
  SELECT post_id, (((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 % 65536) + 65536 * ((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 / 65536) + (((y | (y / 65536)) & ~((y) & ((y / 65536)))) / 65536) * (2246822519 % 65536))) % 4294967296) AS z FROM step1
),
step3 AS (
  SELECT post_id, (((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 % 65536) + 65536 * ((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 / 65536) + (((z | (z / 8192)) & ~((z) & ((z / 8192)))) / 65536) * (3266489917 % 65536))) % 4294967296) AS z FROM step2
),
step4 AS (
  SELECT post_id, ((z | (z / 65536)) & ~((z) & ((z / 65536)))) AS h FROM step3
),
ranked AS (
  SELECT post_id, h / 16777216 AS reg, CASE WHEN h % 16777216 >= 8388608 THEN 1 WHEN h % 16777216 >= 4194304 THEN 2 WHEN h % 16777216 >= 2097152 THEN 3 WHEN h % 16777216 >= 1048576 THEN 4 WHEN h % 16777216 >= 524288 THEN 5 WHEN h % 16777216 >= 262144 THEN 6 WHEN h % 16777216 >= 131072 THEN 7 WHEN h % 16777216 >= 65536 THEN 8 WHEN h % 16777216 >= 32768 THEN 9 WHEN h % 16777216 >= 16384 THEN 10 WHEN h % 16777216 >= 8192 THEN 11 WHEN h % 16777216 >= 4096 THEN 12 WHEN h % 16777216 >= 2048 THEN 13 WHEN h % 16777216 >= 1024 THEN 14 WHEN h % 16777216 >= 512 THEN 15 WHEN h % 16777216 >= 256 THEN 16 WHEN h % 16777216 >= 128 THEN 17 WHEN h % 16777216 >= 64 THEN 18 WHEN h % 16777216 >= 32 THEN 19 WHEN h % 16777216 >= 16 THEN 20 WHEN h % 16777216 >= 8 THEN 21 WHEN h % 16777216 >= 4 THEN 22 WHEN h % 16777216 >= 2 THEN 23 WHEN h % 16777216 >= 1 THEN 24 ELSE 25 END AS rank FROM step4
),
maxed AS (
  SELECT post_id, reg, max(rank) AS max_rank FROM ranked GROUP BY post_id, reg
),
detail AS (
  SELECT p.post_id,
    unhex(group_concat(printf('%02x', coalesce(m.max_rank, 0)), '' ORDER BY g.n)) AS hll
  FROM chunk p
  CROSS JOIN regs g
  LEFT JOIN maxed m ON m.post_id = p.post_id AND m.reg = g.n
  GROUP BY p.post_id
)
INSERT INTO post_impression_sketches (post_id, reaction_bitmap, detail_hll)
SELECT c.post_id, r.bitmap, d.hll
FROM chunk c
LEFT JOIN reaction r ON r.post_id = c.post_id
LEFT JOIN detail d ON d.post_id = c.post_id;

WITH RECURSIVE regs(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM regs WHERE n < 255),
chunk AS (
  SELECT DISTINCT post_id FROM post_impressions
  WHERE post_id % 10 = 7 AND kind IN ('reaction', 'detail')
),
reaction AS (
  SELECT post_id,
    unhex(printf('%04x', count(*)) || group_concat(container_hex, '' ORDER BY hi)) AS bitmap
  FROM (
    SELECT post_id, hi,
      printf('%04x%04x', hi, count(*) - 1) || '00'
      || group_concat(printf('%04x', lo), '' ORDER BY lo) AS container_hex
    FROM (
      SELECT post_id, user_id / 65536 AS hi, user_id % 65536 AS lo
      FROM post_impressions
      WHERE kind = 'reaction' AND post_id % 10 = 7
    )
    GROUP BY post_id, hi
  )
  GROUP BY post_id
),
step1 AS (
  SELECT post_id, (user_id + 2654435769) % 4294967296 AS y
  FROM post_impressions
  WHERE kind = 'detail' AND post_id % 10 = 7
),
step2 AS (
  SELECT post_id, (((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 % 65536) + 65536 * ((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 / 65536) + (((y | (y / 65536)) & ~((y) & ((y / 65536)))) / 65536) * (2246822519 % 65536))) % 4294967296) AS z FROM step1
),
step3 AS (
  SELECT post_id, (((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 % 65536) + 65536 * ((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 / 65536) + (((z | (z / 8192)) & ~((z) & ((z / 8192)))) / 65536) * (3266489917 % 65536))) % 4294967296) AS z FROM step2
),
step4 AS (
  SELECT post_id, ((z | (z / 65536)) & ~((z) & ((z / 65536)))) AS h FROM step3
),
ranked AS (
  SELECT post_id, h / 16777216 AS reg, CASE WHEN h % 16777216 >= 8388608 THEN 1 WHEN h % 16777216 >= 4194304 THEN 2 WHEN h % 16777216 >= 2097152 THEN 3 WHEN h % 16777216 >= 1048576 THEN 4 WHEN h % 16777216 >= 524288 THEN 5 WHEN h % 16777216 >= 262144 THEN 6 WHEN h % 16777216 >= 131072 THEN 7 WHEN h % 16777216 >= 65536 THEN 8 WHEN h % 16777216 >= 32768 THEN 9 WHEN h % 16777216 >= 16384 THEN 10 WHEN h % 16777216 >= 8192 THEN 11 WHEN h % 16777216 >= 4096 THEN 12 WHEN h % 16777216 >= 2048 THEN 13 WHEN h % 16777216 >= 1024 THEN 14 WHEN h % 16777216 >= 512 THEN 15 WHEN h % 16777216 >= 256 THEN 16 WHEN h % 16777216 >= 128 THEN 17 WHEN h % 16777216 >= 64 THEN 18 WHEN h % 16777216 >= 32 THEN 19 WHEN h % 16777216 >= 16 THEN 20 WHEN h % 16777216 >= 8 THEN 21 WHEN h % 16777216 >= 4 THEN 22 WHEN h % 16777216 >= 2 THEN 23 WHEN h % 16777216 >= 1 THEN 24 ELSE 25 END AS rank FROM step4
),
maxed AS (
  SELECT post_id, reg, max(rank) AS max_rank FROM ranked GROUP BY post_id, reg
),
detail AS (
  SELECT p.post_id,
    unhex(group_concat(printf('%02x', coalesce(m.max_rank, 0)), '' ORDER BY g.n)) AS hll
  FROM chunk p
  CROSS JOIN regs g
  LEFT JOIN maxed m ON m.post_id = p.post_id AND m.reg = g.n
  GROUP BY p.post_id
)
INSERT INTO post_impression_sketches (post_id, reaction_bitmap, detail_hll)
SELECT c.post_id, r.bitmap, d.hll
FROM chunk c
LEFT JOIN reaction r ON r.post_id = c.post_id
LEFT JOIN detail d ON d.post_id = c.post_id;

WITH RECURSIVE regs(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM regs WHERE n < 255),
chunk AS (
  SELECT DISTINCT post_id FROM post_impressions
  WHERE post_id % 10 = 8 AND kind IN ('reaction', 'detail')
),
reaction AS (
  SELECT post_id,
    unhex(printf('%04x', count(*)) || group_concat(container_hex, '' ORDER BY hi)) AS bitmap
  FROM (
    SELECT post_id, hi,
      printf('%04x%04x', hi, count(*) - 1) || '00'
      || group_concat(printf('%04x', lo), '' ORDER BY lo) AS container_hex
    FROM (
      SELECT post_id, user_id / 65536 AS hi, user_id % 65536 AS lo
      FROM post_impressions
      WHERE kind = 'reaction' AND post_id % 10 = 8
    )
    GROUP BY post_id, hi
  )
  GROUP BY post_id
),
step1 AS (
  SELECT post_id, (user_id + 2654435769) % 4294967296 AS y
  FROM post_impressions
  WHERE kind = 'detail' AND post_id % 10 = 8
),
step2 AS (
  SELECT post_id, (((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 % 65536) + 65536 * ((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 / 65536) + (((y | (y / 65536)) & ~((y) & ((y / 65536)))) / 65536) * (2246822519 % 65536))) % 4294967296) AS z FROM step1
),
step3 AS (
  SELECT post_id, (((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 % 65536) + 65536 * ((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 / 65536) + (((z | (z / 8192)) & ~((z) & ((z / 8192)))) / 65536) * (3266489917 % 65536))) % 4294967296) AS z FROM step2
),
step4 AS (
  SELECT post_id, ((z | (z / 65536)) & ~((z) & ((z / 65536)))) AS h FROM step3
),
ranked AS (
  SELECT post_id, h / 16777216 AS reg, CASE WHEN h % 16777216 >= 8388608 THEN 1 WHEN h % 16777216 >= 4194304 THEN 2 WHEN h % 16777216 >= 2097152 THEN 3 WHEN h % 16777216 >= 1048576 THEN 4 WHEN h % 16777216 >= 524288 THEN 5 WHEN h % 16777216 >= 262144 THEN 6 WHEN h % 16777216 >= 131072 THEN 7 WHEN h % 16777216 >= 65536 THEN 8 WHEN h % 16777216 >= 32768 THEN 9 WHEN h % 16777216 >= 16384 THEN 10 WHEN h % 16777216 >= 8192 THEN 11 WHEN h % 16777216 >= 4096 THEN 12 WHEN h % 16777216 >= 2048 THEN 13 WHEN h % 16777216 >= 1024 THEN 14 WHEN h % 16777216 >= 512 THEN 15 WHEN h % 16777216 >= 256 THEN 16 WHEN h % 16777216 >= 128 THEN 17 WHEN h % 16777216 >= 64 THEN 18 WHEN h % 16777216 >= 32 THEN 19 WHEN h % 16777216 >= 16 THEN 20 WHEN h % 16777216 >= 8 THEN 21 WHEN h % 16777216 >= 4 THEN 22 WHEN h % 16777216 >= 2 THEN 23 WHEN h % 16777216 >= 1 THEN 24 ELSE 25 END AS rank FROM step4
),
maxed AS (
  SELECT post_id, reg, max(rank) AS max_rank FROM ranked GROUP BY post_id, reg
),
detail AS (
  SELECT p.post_id,
    unhex(group_concat(printf('%02x', coalesce(m.max_rank, 0)), '' ORDER BY g.n)) AS hll
  FROM chunk p
  CROSS JOIN regs g
  LEFT JOIN maxed m ON m.post_id = p.post_id AND m.reg = g.n
  GROUP BY p.post_id
)
INSERT INTO post_impression_sketches (post_id, reaction_bitmap, detail_hll)
SELECT c.post_id, r.bitmap, d.hll
FROM chunk c
LEFT JOIN reaction r ON r.post_id = c.post_id
LEFT JOIN detail d ON d.post_id = c.post_id;

WITH RECURSIVE regs(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM regs WHERE n < 255),
chunk AS (
  SELECT DISTINCT post_id FROM post_impressions
  WHERE post_id % 10 = 9 AND kind IN ('reaction', 'detail')
),
reaction AS (
  SELECT post_id,
    unhex(printf('%04x', count(*)) || group_concat(container_hex, '' ORDER BY hi)) AS bitmap
  FROM (
    SELECT post_id, hi,
      printf('%04x%04x', hi, count(*) - 1) || '00'
      || group_concat(printf('%04x', lo), '' ORDER BY lo) AS container_hex
    FROM (
      SELECT post_id, user_id / 65536 AS hi, user_id % 65536 AS lo
      FROM post_impressions
      WHERE kind = 'reaction' AND post_id % 10 = 9
    )
    GROUP BY post_id, hi
  )
  GROUP BY post_id
),
step1 AS (
  SELECT post_id, (user_id + 2654435769) % 4294967296 AS y
  FROM post_impressions
  WHERE kind = 'detail' AND post_id % 10 = 9
),
step2 AS (
  SELECT post_id, (((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 % 65536) + 65536 * ((((y | (y / 65536)) & ~((y) & ((y / 65536)))) % 65536) * (2246822519 / 65536) + (((y | (y / 65536)) & ~((y) & ((y / 65536)))) / 65536) * (2246822519 % 65536))) % 4294967296) AS z FROM step1
),
step3 AS (
  SELECT post_id, (((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 % 65536) + 65536 * ((((z | (z / 8192)) & ~((z) & ((z / 8192)))) % 65536) * (3266489917 / 65536) + (((z | (z / 8192)) & ~((z) & ((z / 8192)))) / 65536) * (3266489917 % 65536))) % 4294967296) AS z FROM step2
),
step4 AS (
  SELECT post_id, ((z | (z / 65536)) & ~((z) & ((z / 65536)))) AS h FROM step3
),
ranked AS (
  SELECT post_id, h / 16777216 AS reg, CASE WHEN h % 16777216 >= 8388608 THEN 1 WHEN h % 16777216 >= 4194304 THEN 2 WHEN h % 16777216 >= 2097152 THEN 3 WHEN h % 16777216 >= 1048576 THEN 4 WHEN h % 16777216 >= 524288 THEN 5 WHEN h % 16777216 >= 262144 THEN 6 WHEN h % 16777216 >= 131072 THEN 7 WHEN h % 16777216 >= 65536 THEN 8 WHEN h % 16777216 >= 32768 THEN 9 WHEN h % 16777216 >= 16384 THEN 10 WHEN h % 16777216 >= 8192 THEN 11 WHEN h % 16777216 >= 4096 THEN 12 WHEN h % 16777216 >= 2048 THEN 13 WHEN h % 16777216 >= 1024 THEN 14 WHEN h % 16777216 >= 512 THEN 15 WHEN h % 16777216 >= 256 THEN 16 WHEN h % 16777216 >= 128 THEN 17 WHEN h % 16777216 >= 64 THEN 18 WHEN h % 16777216 >= 32 THEN 19 WHEN h % 16777216 >= 16 THEN 20 WHEN h % 16777216 >= 8 THEN 21 WHEN h % 16777216 >= 4 THEN 22 WHEN h % 16777216 >= 2 THEN 23 WHEN h % 16777216 >= 1 THEN 24 ELSE 25 END AS rank FROM step4
),
maxed AS (
  SELECT post_id, reg, max(rank) AS max_rank FROM ranked GROUP BY post_id, reg
),
detail AS (
  SELECT p.post_id,
    unhex(group_concat(printf('%02x', coalesce(m.max_rank, 0)), '' ORDER BY g.n)) AS hll
  FROM chunk p
  CROSS JOIN regs g
  LEFT JOIN maxed m ON m.post_id = p.post_id AND m.reg = g.n
  GROUP BY p.post_id
)
INSERT INTO post_impression_sketches (post_id, reaction_bitmap, detail_hll)
SELECT c.post_id, r.bitmap, d.hll
FROM chunk c
LEFT JOIN reaction r ON r.post_id = c.post_id
LEFT JOIN detail d ON d.post_id = c.post_id;

DROP TABLE post_impressions;
