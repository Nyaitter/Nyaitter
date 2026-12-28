'use strict';

// 128_foryou_recommend_covering_index.sql の回帰テスト。
// おすすめ主候補クエリ（root 投稿を新しい順 LIMIT）が、本体を読まない
// Index Only Scan で idx_posts_root_recommend_covering を使えることを PGlite で確かめる。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

let PGlite = null;
for (const candidate of ['@electric-sql/pglite', process.env.NYAITTER_TEST_PGLITE_MODULE].filter(Boolean)) {
  try {
    ({ PGlite } = require(candidate));
    break;
  } catch (_) { /* try next */ }
}

const migration = fs.readFileSync(path.join(__dirname, '128_foryou_recommend_covering_index.sql'), 'utf8');

test('おすすめ主候補のカバリング部分索引が作られ、Index Only Scan に使われる', { skip: !PGlite }, async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.waitReady;
  await pg.exec(`
    CREATE TABLE posts (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      tags JSONB DEFAULT '[]',
      genres JSONB DEFAULT '[]',
      like_count INTEGER DEFAULT 0,
      star_count INTEGER DEFAULT 0,
      repost_count INTEGER DEFAULT 0,
      reply_count INTEGER DEFAULT 0,
      recommendation_penalty FLOAT DEFAULT 0,
      reply_to INTEGER,
      group_id INTEGER,
      lock BOOLEAN DEFAULT false,
      content TEXT
    );
    INSERT INTO posts (user_id, created_at, tags, genres, reply_to, content)
    SELECT (i % 40) + 1,
           NOW() - (i || ' minutes')::interval,
           '["nyaitter","test"]'::jsonb,
           '[{"id":"g1"}]'::jsonb,
           CASE WHEN i % 5 = 0 THEN 1 ELSE NULL END,
           repeat('x', 200)
    FROM generate_series(1, 3000) AS i;
  `);
  await pg.exec(migration);
  // IF NOT EXISTS なので再実行しても失敗しない。
  await pg.exec(migration);
  await pg.exec('VACUUM ANALYZE posts;');

  const index = await pg.query(`
    SELECT indexname, indexdef FROM pg_indexes
    WHERE tablename = 'posts' AND indexname = 'idx_posts_root_recommend_covering'
  `);
  assert.equal(index.rows.length, 1);
  assert.match(index.rows[0].indexdef, /WHERE \(reply_to IS NULL\)/);
  assert.match(index.rows[0].indexdef, /INCLUDE \(user_id, group_id, lock, tags, genres, like_count, star_count, repost_count, reply_count, recommendation_penalty\)/);

  const explained = await pg.query(`
    EXPLAIN SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
      COALESCE(p.like_count, 0)::int AS like_count,
      COALESCE(p.star_count, 0)::int AS star_count,
      COALESCE(p.repost_count, 0)::int AS repost_count,
      COALESCE(p.reply_count, 0)::int AS reply_count,
      COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
    FROM posts p
    WHERE p.reply_to IS NULL AND p.user_id != 1
      AND (p.group_id IS NULL OR p.group_id IS NOT NULL)
    ORDER BY p.created_at DESC, p.id DESC
    LIMIT 489
  `);
  const plan = explained.rows.map((row) => row['QUERY PLAN']).join('\n');
  assert.match(plan, /idx_posts_root_recommend_covering/, `索引が使われる計画:\n${plan}`);
  assert.match(plan, /Index Only Scan/, `本体を読まない計画:\n${plan}`);
});
