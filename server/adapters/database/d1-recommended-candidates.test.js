'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

// D1 プロキシのおすすめ候補が、サーバー側の採点（scoreRecommendedPosts）が
// 根拠にするカウンタ列と recommendation_penalty を Postgres 実装と同じく返すことを、
// 実物の Worker を SQLite スタブで実行して固定する。
function d1Binding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

async function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, content TEXT, attachments TEXT,
      mask INTEGER DEFAULT 0, mask_reason TEXT, lock INTEGER DEFAULT 0, announcement INTEGER DEFAULT 0,
      reply_to INTEGER, repost_to INTEGER, tags TEXT, tags_generated_at TEXT, group_id TEXT,
      group_announcement INTEGER DEFAULT 0, created_at TEXT, scheduled_at TEXT, language TEXT,
      genres TEXT, extraction_version INTEGER DEFAULT 0, age_rating INTEGER DEFAULT 0,
      reply_control TEXT DEFAULT 'everyone',
      like_count INTEGER NOT NULL DEFAULT 0, star_count INTEGER NOT NULL DEFAULT 0,
      repost_count INTEGER NOT NULL DEFAULT 0, reply_count INTEGER NOT NULL DEFAULT 0,
      recommendation_penalty REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE group_memberships (
      group_id TEXT, user_id INTEGER, status TEXT DEFAULT 'active'
    );
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, shadow INTEGER DEFAULT 0, settings TEXT
    );
    CREATE TABLE follows (
      follower_id INTEGER NOT NULL, following_id INTEGER NOT NULL, created_at TEXT
    );
  `);

  const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };
  async function call(method, requestPath, body) {
    const response = await worker.fetch(new Request(`https://d1-proxy.test${requestPath}`, {
      method,
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }), env, {});
    return { status: response.status, body: await response.json() };
  }
  return { sqlite, call };
}

test('おすすめ候補に reply_count と recommendation_penalty が含まれる', async () => {
  const { sqlite, call } = await setup();
  sqlite.prepare(`INSERT INTO posts
    (id, user_id, content, tags, genres, created_at, like_count, star_count, repost_count, reply_count, recommendation_penalty)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(10, 2, 'candidate', '[]', '[]', '2026-12-01T00:00:00.000Z', 3, 4, 5, 7, 0.5);

  const res = await call('GET', '/posts/recommended/candidates?viewerId=1&limit=30');
  assert.equal(res.status, 200);
  assert.equal(res.body.posts.length, 1);
  const candidate = res.body.posts[0];
  assert.equal(candidate.id, 10);
  assert.equal(candidate.like_count, 3);
  assert.equal(candidate.star_count, 4);
  assert.equal(candidate.repost_count, 5);
  assert.equal(candidate.reply_count, 7);
  assert.equal(candidate.recommendation_penalty, 0.5);
});

test('おすすめ候補は未フォローの鍵・検索除外著者を除き、フォロー中の鍵著者は残す', async () => {
  const { sqlite, call } = await setup();
  const insertUser = sqlite.prepare('INSERT INTO users (id, shadow, settings) VALUES (?, ?, ?)');
  insertUser.run(2, 0, '{}');
  insertUser.run(3, 1, '{}');
  insertUser.run(4, 0, '{"lock":true}');
  insertUser.run(5, 0, '{"lock":true}');
  insertUser.run(6, 0, '{}');
  sqlite.prepare('INSERT INTO follows (follower_id, following_id, created_at) VALUES (?, ?, ?)')
    .run(1, 5, '2026-12-01T00:00:00.000Z');
  const insertPost = sqlite.prepare(`INSERT INTO posts
    (id, user_id, content, tags, genres, created_at)
    VALUES (?, ?, ?, '[]', '[]', ?)`);
  insertPost.run(10, 2, 'public', '2026-12-01T00:00:00.000Z');
  insertPost.run(11, 3, 'shadowed', '2026-12-01T00:01:00.000Z');
  insertPost.run(12, 4, 'locked', '2026-12-01T00:02:00.000Z');
  insertPost.run(13, 5, 'locked but followed', '2026-12-01T00:03:00.000Z');
  insertPost.run(14, 6, 'locked post', '2026-12-01T00:04:00.000Z');
  sqlite.prepare('UPDATE posts SET lock = 1 WHERE id = 14').run();

  const res = await call('GET', '/posts/recommended/candidates?viewerId=1&limit=30');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.posts.map((post) => post.id), [13, 10]);
});

test('おすすめ候補は未ログインでも鍵・検索除外著者を除く', async () => {
  const { sqlite, call } = await setup();
  const insertUser = sqlite.prepare('INSERT INTO users (id, shadow, settings) VALUES (?, ?, ?)');
  insertUser.run(2, 0, '{}');
  insertUser.run(3, 1, '{}');
  insertUser.run(4, 0, '{"lock":true}');
  const insertPost = sqlite.prepare(`INSERT INTO posts
    (id, user_id, content, tags, genres, created_at)
    VALUES (?, ?, ?, '[]', '[]', ?)`);
  insertPost.run(10, 2, 'public', '2026-12-01T00:00:00.000Z');
  insertPost.run(11, 3, 'shadowed', '2026-12-01T00:01:00.000Z');
  insertPost.run(12, 4, 'locked', '2026-12-01T00:02:00.000Z');

  const res = await call('GET', '/posts/recommended/candidates?limit=30');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.posts.map((post) => post.id), [10]);
});

test('おすすめ候補の表示済み除外はD1のLIMITより前に適用する', async () => {
  const { sqlite, call } = await setup();
  sqlite.prepare('INSERT INTO users (id,shadow,settings) VALUES (2,0,?)').run('{}');
  const insert = sqlite.prepare('INSERT INTO posts (id,user_id,content,created_at) VALUES (?,2,?,?)');
  for (let id = 1; id <= 8; id++) insert.run(id,'fixture','2026-01-01T00:00:00Z');
  const path = '/posts/recommended/candidates?viewerId=1&limit=2';
  const known = [8,7,6,5];
  const next = await call('POST',path,{present_ids:known});
  assert.equal(next.status,200);
  assert.deepEqual(next.body.ids,[4,3]);
  assert.deepEqual((await call('GET',path)).body.ids,[8,7]);
  assert.equal((await call('POST',path,{present_ids:['1']})).status,400);
});
