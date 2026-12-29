'use strict';

// 130_posts_view_content_null_index.sql の回帰テスト。
// 抽出待ちの投稿を探す getStaleExtractionPostIds が、版の索引と
// view_content IS NULL の部分索引だけで引ける（posts を全表走査しない）ことを
// PGlite で確かめる。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');

let PGlite = null;
for (const candidate of ['@electric-sql/pglite', process.env.NYAITTER_TEST_PGLITE_MODULE].filter(Boolean)) {
  try {
    ({ PGlite } = require(candidate));
    break;
  } catch (_) { /* try next */ }
}

const migration = fs.readFileSync(path.join(__dirname, '130_posts_view_content_null_index.sql'), 'utf8');

function collectPlanText(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node['Node Type']) out.push(`${node['Node Type']} ${node['Index Name'] || node['Relation Name'] || ''}`.trim());
  for (const child of node.Plans || []) collectPlanText(child, out);
  return out;
}

test('抽出待ちの投稿走査は版の索引と本文なし部分索引を使い、posts を全表走査しない', { skip: !PGlite }, async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.waitReady;
  await pg.exec(`
    CREATE TABLE posts (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      extraction_version INTEGER,
      view_content TEXT
    );
    CREATE INDEX idx_posts_extraction_version ON posts (extraction_version, id);
    INSERT INTO posts (extraction_version, view_content)
    SELECT 1, 'body' FROM generate_series(1, 3000);
    UPDATE posts SET extraction_version = 0 WHERE id IN (7, 1500);
    UPDATE posts SET view_content = NULL WHERE id IN (9, 2600);
  `);
  await pg.exec(migration);
  await pg.exec(migration);
  await pg.exec('VACUUM ANALYZE posts');

  const index = await pg.query(
    `SELECT indexname FROM pg_indexes WHERE tablename = 'posts' AND indexname = 'idx_posts_view_content_null'`,
  );
  assert.equal(index.rows.length, 1);

  const adapter = Object.create(PostgresAdapter.prototype);
  const calls = [];
  adapter.pool = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      return { rows: [] };
    },
  };
  await adapter.getStaleExtractionPostIds(1, 100);
  assert.equal(calls.length, 1);
  const { sql, params } = calls[0];

  const explain = await pg.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
  const planNodes = collectPlanText(explain.rows[0]['QUERY PLAN'][0].Plan);
  assert.ok(planNodes.some((line) => line.includes('idx_posts_extraction_version')), planNodes.join(' / '));
  assert.ok(planNodes.some((line) => line.includes('idx_posts_view_content_null')), planNodes.join(' / '));
  assert.ok(!planNodes.some((line) => line.startsWith('Seq Scan posts')), planNodes.join(' / '));

  const actual = await pg.query(sql, params);
  const legacy = await pg.query(
    'SELECT id FROM posts WHERE extraction_version < $1 OR view_content IS NULL ORDER BY id ASC LIMIT $2',
    params,
  );
  assert.deepEqual(actual.rows.map((row) => Number(row.id)), legacy.rows.map((row) => Number(row.id)));
  assert.deepEqual(actual.rows.map((row) => Number(row.id)), [7, 9, 1500, 2600]);
});
