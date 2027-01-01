'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { orderedSearchSql, classifySearchWindow } = require('./orderedSearchWindow');
const profile = { ownerId: 1, section: 'likes' };
const dated = { id: 50, at: '2026-01-01T01:00:00Z' };
const options = { viewerId: 1, query: '', limit: 3, after: dated, profileReaction: profile };

test('Postgres dated reaction cursor splits ordered, independently bounded index ranges without changing other paths', () => {
  const spec = orderedSearchSql(options, 'postgres', () => 'p.lock IS NOT TRUE');
  assert.equal((spec.sql.match(/UNION ALL/g) || []).length, 2);
  assert.equal((spec.sql.match(/p\.lock IS NOT TRUE/g) || []).length, 3);
  assert.equal((spec.sql.match(/LIMIT \$4/g) || []).length, 4);
  assert.match(spec.sql, /r\.created_at = \$2 AND r\.post_id > \$3/);
  assert.match(spec.sql, /r\.created_at < \$2/);
  assert.deepEqual(spec.values, [1, dated.at, dated.id, 4]);
  for (const other of [
    orderedSearchSql({ ...options, after: null }, 'postgres'),
    orderedSearchSql({ ...options, after: { at: null, id: 50 } }, 'postgres'),
    orderedSearchSql({ ...options, query: 'cat', phase: 'direct' }, 'postgres'),
    orderedSearchSql(options, 'sqlite'),
    orderedSearchSql(options, 'postgres', null, { legacyProfileOrder: true }),
  ]) assert.doesNotMatch(other.sql, /UNION ALL/);
});
const pgPort = Number(process.env.NYAITTER_TEST_PG_PORT);
test('native PostgreSQL: profile cursor preserves ties, null dates, visibility, lookahead and page order', { skip: !pgPort }, async t => {
  const { Client } = require('pg');
  const db = new Client({ host: '127.0.0.1', port: pgPort, user: 'test', database: 'postgres' });
  await db.connect(); t.after(() => db.end());
  await db.query(`CREATE TEMP TABLE posts(id BIGINT PRIMARY KEY, created_at TIMESTAMPTZ, lock BOOL);
  CREATE TEMP TABLE likes(user_id BIGINT, post_id BIGINT, created_at TIMESTAMPTZ);
  CREATE TEMP TABLE stars(LIKE likes);
  INSERT INTO posts SELECT i,'2025-01-01',i IN (3,7,12) FROM generate_series(1,16)i;
  INSERT INTO likes SELECT 1,i,CASE WHEN i<=4 THEN '2026-01-02'::timestamptz WHEN i<=8 THEN '2026-01-01'::timestamptz WHEN i<=11 THEN '2025-12-31'::timestamptz ELSE NULL END FROM generate_series(1,16)i;
  INSERT INTO likes VALUES(2,2,'2027-01-01'); INSERT INTO stars SELECT * FROM likes;`);
  for (const section of ['likes','stars']) {
    const all = (await db.query(`SELECT p.id FROM ${section} r JOIN posts p ON p.id=r.post_id WHERE r.user_id=1 AND p.lock IS NOT TRUE ORDER BY r.created_at DESC NULLS LAST,r.post_id ASC`)).rows.map(r=>Number(r.id));
    let after = null, seen = [], pages = 0;
    while (true) {
      const opts = { ...options, profileReaction:{ownerId:1,section}, after };
      const sp = orderedSearchSql(opts,'postgres',()=> 'p.lock IS NOT TRUE');
      const {rows} = await db.query(sp.sql,sp.values);
      const win = classifySearchWindow(rows,opts);
      seen.push(...win.points.map(p=>p.id)); pages++;
      assert.ok(pages < 10);
      if (!win.more) break;
      after=win.points.at(-1);
    }
    assert.deepEqual(seen,all);
  }
});
