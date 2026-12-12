-- 関与の数え方を変える。view は行を持たず推定カウンタだけにし、
-- reaction は Roaring bitmap、detail は HyperLogLog でポストごとに1行持つ。
-- view のおすすめ割り引き判定は user_recent_views へ分離する。

CREATE TABLE IF NOT EXISTS post_impression_sketches (
    post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON UPDATE CASCADE ON DELETE CASCADE,
    reaction_bitmap BYTEA,
    detail_hll BYTEA
);

CREATE TABLE IF NOT EXISTS user_recent_views (
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    post_id INTEGER NOT NULL REFERENCES posts(id) ON UPDATE CASCADE ON DELETE CASCADE,
    viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, post_id)
);

CREATE INDEX IF NOT EXISTS user_recent_views_user_viewed_idx
  ON user_recent_views (user_id, viewed_at DESC);

CREATE OR REPLACE FUNCTION nyaitter_mulmod32(a bigint, b bigint) RETURNS bigint
LANGUAGE sql IMMUTABLE AS $func$
  SELECT ((a % 65536) * (b % 65536)
    + 65536 * ((a % 65536) * (b / 65536) + (a / 65536) * (b % 65536))) % 4294967296
$func$;

CREATE OR REPLACE FUNCTION nyaitter_hll_hash32(x bigint) RETURNS bigint
LANGUAGE sql IMMUTABLE AS $func$
  SELECT r # (r / 65536)
  FROM (SELECT nyaitter_mulmod32(z # (z / 8192), 3266489917) AS r
    FROM (SELECT nyaitter_mulmod32(y # (y / 65536), 2246822519) AS z
      FROM (SELECT (x + 2654435769) % 4294967296 AS y) s1) s2) s3
$func$;

DO $migrate_impressions$
DECLARE
  min_id integer;
  max_id integer;
  chunk_lo integer;
  chunk_hi integer;
BEGIN
  SELECT COALESCE(MIN(post_id), 0), COALESCE(MAX(post_id), 0)
    INTO min_id, max_id FROM post_impressions;
  chunk_lo := min_id;
  WHILE chunk_lo <= max_id LOOP
    chunk_hi := chunk_lo + 1000;
    INSERT INTO post_impression_sketches (post_id, reaction_bitmap, detail_hll)
    SELECT p.post_id, r.bitmap, d.hll
    FROM (
      SELECT DISTINCT post_id FROM post_impressions
      WHERE kind IN ('reaction', 'detail')
        AND post_id >= chunk_lo AND post_id < chunk_hi
    ) p
    LEFT JOIN (
    SELECT post_id,
      decode(lpad(to_hex(count(*)), 4, '0') || string_agg(container_hex, '' ORDER BY hi), 'hex') AS bitmap
    FROM (
      SELECT post_id, hi,
        lpad(to_hex(hi), 4, '0') || lpad(to_hex(count(*) - 1), 4, '0') || '00'
        || string_agg(lpad(to_hex(lo), 4, '0'), '' ORDER BY lo) AS container_hex
      FROM (
        SELECT post_id, (user_id / 65536) AS hi, (user_id % 65536) AS lo
        FROM post_impressions
        WHERE kind = 'reaction' AND post_id >= chunk_lo AND post_id < chunk_hi
      ) s
      GROUP BY post_id, hi
    ) c
    GROUP BY post_id
  ) r ON r.post_id = p.post_id
    LEFT JOIN (
    SELECT post_id,
      decode(string_agg(lpad(to_hex(COALESCE(max_rank, 0)), 2, '0'), '' ORDER BY reg), 'hex') AS hll
    FROM (
      SELECT p.post_id, g.reg, m.max_rank
      FROM (
        SELECT DISTINCT post_id FROM post_impressions
        WHERE kind = 'detail' AND post_id >= chunk_lo AND post_id < chunk_hi
      ) p
      CROSS JOIN generate_series(0, 255) AS g(reg)
      LEFT JOIN (
        SELECT post_id, reg, max(rank) AS max_rank FROM (
          SELECT post_id, (h / 16777216) AS reg,
            CASE WHEN (h % 16777216) >= 8388608 THEN 1 WHEN (h % 16777216) >= 4194304 THEN 2 WHEN (h % 16777216) >= 2097152 THEN 3 WHEN (h % 16777216) >= 1048576 THEN 4 WHEN (h % 16777216) >= 524288 THEN 5 WHEN (h % 16777216) >= 262144 THEN 6 WHEN (h % 16777216) >= 131072 THEN 7 WHEN (h % 16777216) >= 65536 THEN 8 WHEN (h % 16777216) >= 32768 THEN 9 WHEN (h % 16777216) >= 16384 THEN 10 WHEN (h % 16777216) >= 8192 THEN 11 WHEN (h % 16777216) >= 4096 THEN 12 WHEN (h % 16777216) >= 2048 THEN 13 WHEN (h % 16777216) >= 1024 THEN 14 WHEN (h % 16777216) >= 512 THEN 15 WHEN (h % 16777216) >= 256 THEN 16 WHEN (h % 16777216) >= 128 THEN 17 WHEN (h % 16777216) >= 64 THEN 18 WHEN (h % 16777216) >= 32 THEN 19 WHEN (h % 16777216) >= 16 THEN 20 WHEN (h % 16777216) >= 8 THEN 21 WHEN (h % 16777216) >= 4 THEN 22 WHEN (h % 16777216) >= 2 THEN 23 WHEN (h % 16777216) >= 1 THEN 24 ELSE 25 END AS rank
          FROM (
            SELECT post_id, nyaitter_hll_hash32(user_id) AS h
            FROM post_impressions
            WHERE kind = 'detail' AND post_id >= chunk_lo AND post_id < chunk_hi
          ) s
        ) r
        GROUP BY post_id, reg
      ) m ON m.post_id = p.post_id AND m.reg = g.reg
    ) d
    GROUP BY post_id
  ) d ON d.post_id = p.post_id
    ON CONFLICT (post_id) DO NOTHING;
    chunk_lo := chunk_hi;
  END LOOP;
END
$migrate_impressions$;

DROP TABLE post_impressions;

DROP FUNCTION IF EXISTS nyaitter_hll_hash32(bigint);
DROP FUNCTION IF EXISTS nyaitter_mulmod32(bigint, bigint);
