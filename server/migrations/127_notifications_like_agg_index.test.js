'use strict';

// 127_notifications_like_agg_index.sql の回帰テスト。
// like 通知の集約検索（user_id, type='like', post_id で新しい順 LIMIT 1）を
// 部分索引 idx_notifications_like_agg で引けることを PGlite で確かめる。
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

const migration = fs.readFileSync(path.join(__dirname, '127_notifications_like_agg_index.sql'), 'utf8');

test('like 通知集約の部分索引が作られ、集約クエリの計画に使われる', { skip: !PGlite }, async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.waitReady;
  await pg.exec(`
    CREATE TABLE notifications (
      id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      from_user_id INTEGER,
      post_id INTEGER,
      read BOOLEAN DEFAULT false,
      clicked BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    INSERT INTO notifications (user_id, type, from_user_id, post_id, created_at)
    SELECT (i % 20) + 1,
           CASE WHEN i % 3 = 0 THEN 'follow' WHEN i % 3 = 1 THEN 'like' ELSE 'mention' END,
           (i % 50) + 1,
           (i % 40) + 1,
           NOW() - (i || ' minutes')::interval
    FROM generate_series(1, 1200) AS i;
  `);
  await pg.exec(migration);
  // IF NOT EXISTS なので再実行しても失敗しない。
  await pg.exec(migration);
  await pg.exec('ANALYZE notifications;');

  const index = await pg.query(`
    SELECT indexname, indexdef FROM pg_indexes
    WHERE tablename = 'notifications' AND indexname = 'idx_notifications_like_agg'
  `);
  assert.equal(index.rows.length, 1);
  assert.match(index.rows[0].indexdef, /USING btree \(user_id, post_id, created_at DESC, id DESC\) WHERE \(type = 'like'::text\)/);

  const explained = await pg.query(`
    EXPLAIN SELECT * FROM notifications
    WHERE user_id = $1 AND type = 'like' AND post_id = $2
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `, [3, 7]);
  const plan = explained.rows.map((row) => row['QUERY PLAN']).join('\n');
  assert.match(plan, /idx_notifications_like_agg/, `部分索引が使われる計画:\n${plan}`);

  // インデックスは like 通知を対象とし、他の type は含まない（部分索引）。
  const counts = await pg.query(`
    SELECT COUNT(*)::int AS all_like,
           (SELECT COUNT(*)::int FROM notifications WHERE type = 'like') AS like_rows
    FROM notifications
  `);
  assert.ok(counts.rows[0].like_rows > 0);
});
