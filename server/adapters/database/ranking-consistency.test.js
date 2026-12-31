'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const InMemoryAdapter = require('./InMemoryAdapter');

// ランキングは全アダプタで同じ意味: グループ投稿も数え、0件のユーザーも載せ、
// 同点はユーザーIDの小さい順に一意な順位を付け、scid と handle_id を返す。
const COUNTS = {
  followers: [2, 1, 0, 0],
  posts: [3, 2, 1, 0],
  likes: [2, 2, 0, 0],
  stars: [0, 1, 0, 0],
};
const NAMES = ['alice', 'bob', 'carol', 'dave'];
const FIELD = { followers: 'follower_count', posts: 'post_count', likes: 'like_count', stars: 'star_count' };

function expectedOrder(ids, type) {
  return ids
    .map((id, i) => ({ id, count: COUNTS[type][i] }))
    .sort((a, b) => b.count - a.count || a.id - b.id);
}

async function buildInMemory() {
  const db = new InMemoryAdapter();
  const users = [];
  for (let i = 0; i < 4; i += 1) {
    const created = await db.createUser({
      name: NAMES[i],
      scid: i < 2 ? `${NAMES[i]}_s` : null,
      icon_data: i === 0 ? 'icon1' : null,
    });
    users.push(await db.updateUserProfile(created.id, { handle_id: `${NAMES[i]}_h` }));
  }
  const [a, b, c] = users;
  await db.toggleFollow(b.id, a.id);
  await db.toggleFollow(c.id, a.id);
  await db.toggleFollow(a.id, b.id);
  const aPost = await db.createPost({ userId: a.id, content: 'a1' });
  await db.createPost({ userId: a.id, content: 'a2' });
  const aGroupPost = await db.createPost({ userId: a.id, content: 'a-group', groupId: 'g1' });
  const bPost = await db.createPost({ userId: b.id, content: 'b1' });
  await db.createPost({ userId: b.id, content: 'b2' });
  await db.createPost({ userId: c.id, content: 'c1' });
  await db.toggleLike(b.id, aPost.id);
  await db.toggleLike(c.id, aGroupPost.id);
  await db.toggleLike(a.id, bPost.id);
  await db.toggleLike(c.id, bPost.id);
  await db.toggleStar(c.id, bPost.id);
  return { db, ids: users.map((u) => u.id) };
}

function d1Binding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: info.changes } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
  };
}

async function buildWorker() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, scid TEXT, name TEXT, handle_id TEXT, icon_data TEXT, shadow INTEGER DEFAULT 0, auth_provider TEXT, freeze TEXT);
    CREATE TABLE follows (follower_id INTEGER, following_id INTEGER);
    CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER, group_id TEXT, like_count INTEGER NOT NULL DEFAULT 0, star_count INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE likes (user_id INTEGER, post_id INTEGER);
    CREATE TABLE stars (user_id INTEGER, post_id INTEGER);
    CREATE TABLE polls (id INTEGER PRIMARY KEY, post_id INTEGER, user_id INTEGER, title TEXT, options TEXT, allow_multiple INTEGER, allow_other INTEGER, show_results_before_voting INTEGER, expires_at TEXT, closed INTEGER, created_at TEXT);
    CREATE TABLE poll_votes (id INTEGER PRIMARY KEY, poll_id INTEGER, user_id INTEGER, option_id INTEGER, other_text TEXT, created_at TEXT);
  `);
  const insUser = sqlite.prepare('INSERT INTO users (id, scid, name, handle_id, icon_data) VALUES (?, ?, ?, ?, ?)');
  insUser.run(1, 'alice_s', 'alice', 'alice_h', 'icon1');
  insUser.run(2, 'bob_s', 'bob', 'bob_h', null);
  insUser.run(3, null, 'carol', 'carol_h', null);
  insUser.run(4, null, 'dave', 'dave_h', null);
  const insFollow = sqlite.prepare('INSERT INTO follows VALUES (?, ?)');
  insFollow.run(2, 1); insFollow.run(3, 1); insFollow.run(1, 2);
  const insPost = sqlite.prepare('INSERT INTO posts (id, user_id, group_id) VALUES (?, ?, ?)');
  insPost.run(101, 1, null); insPost.run(102, 1, null); insPost.run(103, 1, 'g1');
  insPost.run(201, 2, null); insPost.run(202, 2, null); insPost.run(301, 3, null);
  const insLike = sqlite.prepare('INSERT INTO likes VALUES (?, ?)');
  insLike.run(2, 101); insLike.run(3, 103); insLike.run(1, 201); insLike.run(3, 201);
  sqlite.prepare('INSERT INTO stars VALUES (?, ?)').run(3, 201);
  // 実運用ではトリガーが反応の付け外しと同時に投稿のカウンタ列を更新するため、同じ状態にする。
  sqlite.exec('UPDATE posts SET like_count = (SELECT COUNT(*) FROM likes WHERE likes.post_id = posts.id), star_count = (SELECT COUNT(*) FROM stars WHERE stars.post_id = posts.id)');
  sqlite.prepare('INSERT INTO polls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(10, 101, 1, 't', JSON.stringify([{ id: 1, text: 'a' }, { id: 2, text: 'b' }]), 0, 1, 1, null, 0, '2026-01-01T00:00:00.000Z');
  const insVote = sqlite.prepare('INSERT INTO poll_votes VALUES (?, ?, ?, ?, ?, ?)');
  insVote.run(1, 10, 2, -1, 'other!', '2026-01-01T00:00:00.000Z');
  insVote.run(2, 10, 3, 1, null, '2026-01-01T00:00:00.000Z');

  const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };
  const call = async (p) => {
    const res = await worker.fetch(new Request(`https://d1-proxy.test${p}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer test-token' },
    }), env, {});
    assert.equal(res.status, 200, p);
    return res.json();
  };
  return { call, ids: [1, 2, 3, 4] };
}

function checkRanking(rows, ids, type) {
  const field = FIELD[type];
  const expected = expectedOrder(ids, type);
  assert.equal(rows.length, 4, `${type}: 0件のユーザーも含め全員が載る`);
  assert.deepEqual(rows.map((r) => r.user_id), expected.map((e) => e.id), `${type}: 順序`);
  for (let i = 0; i < 4; i += 1) {
    const row = rows[i];
    assert.equal(row[field], expected[i].count, `${type}: 件数`);
    assert.equal(row.name, NAMES[ids.indexOf(row.user_id)]);
    assert.equal(row.scid, ids.indexOf(row.user_id) < 2 ? `${NAMES[ids.indexOf(row.user_id)]}_s` : null, `${type}: scid`);
    assert.equal(row.handle_id, `${NAMES[ids.indexOf(row.user_id)]}_h`, `${type}: handle_id`);
    assert.ok('icon_data' in row, `${type}: icon_data`);
  }
  return expected;
}

test('ランキング: InMemory と D1 Worker で同じ結果になる', async () => {
  const mem = await buildInMemory();
  const worker = await buildWorker();
  for (const type of Object.keys(COUNTS)) {
    const memRows = await mem.db.getRanking(type, 50);
    const workerRows = await worker.call(`/ranking/${type}?limit=50`);
    const expected = checkRanking(memRows, mem.ids, type);
    checkRanking(workerRows, worker.ids, type);
    // 自分の順位も一覧の順序と一致する一意な順位で返る
    for (let i = 0; i < 4; i += 1) {
      const count = COUNTS[type][i];
      const memRank = expected.findIndex((e) => e.id === mem.ids[i]) + 1;
      assert.deepEqual(await mem.db.getUserRanking(type, mem.ids[i]), { rank: memRank, [FIELD[type]]: count }, `InMemory ${type} user${i}`);
      const workerRank = expectedOrder(worker.ids, type).findIndex((e) => e.id === worker.ids[i]) + 1;
      assert.deepEqual(await worker.call(`/users/${worker.ids[i]}/ranking/${type}`), { rank: workerRank, [FIELD[type]]: count }, `Worker ${type} user${i}`);
    }
    assert.deepEqual(await mem.db.getUserRanking(type, 999999), { rank: null, [FIELD[type]]: 0 });
    assert.deepEqual(await worker.call(`/users/999999/ranking/${type}`), { rank: null, [FIELD[type]]: 0 });
  }
});

// PG は RANKING_TEST_PG_URL に使い捨て DB を指したときだけ実行する。
const PG_URL = process.env.RANKING_TEST_PG_URL || '';

async function buildPg() {
  const PostgresAdapter = require('./postgres/PostgresAdapter');
  const db = new PostgresAdapter({ connectionString: PG_URL });
  await db.connect();
  await db.pool.query(`
    DROP TABLE IF EXISTS post_impression_metrics CASCADE; DROP FUNCTION IF EXISTS ny_sync_post_impression_identity() CASCADE; DROP TABLE IF EXISTS likes, stars, reposts, follows, posts, users;
    CREATE TABLE users (id INT PRIMARY KEY, scid TEXT, name TEXT, handle_id TEXT, icon_data TEXT, shadow BOOLEAN DEFAULT false, auth_provider TEXT, "freeze" TEXT);
    CREATE TABLE follows (follower_id INT, following_id INT);
    CREATE TABLE posts (id INT PRIMARY KEY, user_id INT, content TEXT, view_content TEXT, attachments JSONB DEFAULT '[]', mask BOOLEAN DEFAULT false, mask_reason TEXT, language TEXT, lock BOOLEAN DEFAULT false, age_rating INT DEFAULT 0, announcement BOOLEAN DEFAULT false, group_id TEXT, group_announcement BOOLEAN DEFAULT false, reply_to INT, repost_to INT, tags JSONB DEFAULT '[]', genres JSONB DEFAULT '[]', tags_generated_at TIMESTAMPTZ, extraction_version INT DEFAULT 0, reply_control TEXT DEFAULT 'everyone', like_count INT DEFAULT 0, star_count INT DEFAULT 0, repost_count INT DEFAULT 0, reply_count INT DEFAULT 0, impression_view_count INT DEFAULT 0, impression_reaction_count INT DEFAULT 0, impression_detail_count INT DEFAULT 0, impression_raw_count INT DEFAULT 0, recommendation_penalty FLOAT DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW(), scheduled_at TIMESTAMPTZ);
    ALTER TABLE posts ADD COLUMN post_options JSONB NOT NULL DEFAULT '{}';
    CREATE TABLE likes (user_id INT, post_id INT, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE stars (user_id INT, post_id INT, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE reposts (user_id INT, post_id INT, created_at TIMESTAMPTZ DEFAULT NOW());
  `);
  await db.pool.query(`INSERT INTO users (id,scid,name,handle_id,icon_data) VALUES (1,'alice_s','alice','alice_h','icon1'),(2,'bob_s','bob','bob_h',NULL),(3,NULL,'carol','carol_h',NULL),(4,NULL,'dave','dave_h',NULL)`);
  await db.pool.query('INSERT INTO follows VALUES (2,1),(3,1),(1,2)');
  await db.pool.query(`INSERT INTO posts (id,user_id,content,group_id) VALUES (101,1,'a1',NULL),(102,1,'a2',NULL),(103,1,'a-group','g1'),(201,2,'b1',NULL),(202,2,'b2',NULL),(301,3,'c1',NULL)`);
  await db.pool.query('INSERT INTO likes (user_id,post_id) VALUES (2,101),(3,103),(1,201),(3,201)');
  await db.pool.query('INSERT INTO stars (user_id,post_id) VALUES (3,201)');
  // 実運用では反応の付け外しと同時に投稿のカウンタ列も更新されるため、同じ状態にする。
  await db.pool.query(`UPDATE posts SET like_count = (SELECT COUNT(*) FROM likes WHERE likes.post_id = posts.id), star_count = (SELECT COUNT(*) FROM stars WHERE stars.post_id = posts.id)`);
  await db.pool.query('BEGIN;'+require('node:fs').readFileSync(path.join(__dirname,'../../migrations/135_post_impression_metrics.sql'),'utf8')+'COMMIT;');
  return db;
}

test('ランキング: Postgres も同じ結果になる', { skip: !PG_URL }, async () => {
  const db = await buildPg();
  try {
    for (const type of Object.keys(COUNTS)) {
      const rows = await db.getRanking(type, 50);
      const expected = checkRanking(rows, [1, 2, 3, 4], type);
      for (let i = 0; i < 4; i += 1) {
        const rank = expected.findIndex((e) => e.id === i + 1) + 1;
        assert.deepEqual(await db.getUserRanking(type, i + 1), { rank, [FIELD[type]]: COUNTS[type][i] }, `PG ${type} user${i + 1}`);
      }
      assert.deepEqual(await db.getUserRanking(type, 999999), { rank: null, [FIELD[type]]: 0 });
    }
  } finally {
    await db.pool.end();
  }
});

test('ランキング: Postgres の一括取得は対象、同点、対象外、自分の件数を変えない', { skip: !PG_URL }, async () => {
  const db = await buildPg();
  try {
    await db.pool.query(`
      INSERT INTO users (id, name, shadow, auth_provider) VALUES
        (5, 'shadow', true, 'local'),
        (6, 'imposter', false, 'imposter'),
        (7, 'zero', NULL, NULL);
      INSERT INTO users (id,name,"freeze") VALUES (8,'frozen','synthetic');
      INSERT INTO follows VALUES (1, 5), (2, 5), (3, 5), (1, 6), (2, 6), (3, 6);
      INSERT INTO posts (id, user_id, content, like_count, star_count) VALUES
        (501, 5, 'excluded', 12, 3),
        (601, 6, 'excluded', 10, 4),
        (801, 8, 'excluded', 70, 9);
    `);
    assert.ok(!(await db.getRanking('likes',50)).some(r=>r.user_id===8));
    assert.deepEqual(await db.getUserRanking('likes',8),{rank:null,like_count:70});
    for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 999999]) {
      const separate = await Promise.all(Object.keys(FIELD).map(async (type) => (
        [type, await db.getUserRanking(type, id)]
      )));
      assert.deepEqual(await db.getUserRankings(id), Object.fromEntries(separate));
    }
  } finally {
    await db.pool.end();
  }
});

test('ランキング: Postgres の自分の順位を1回で取得する', async () => {
  const PostgresAdapter = require('./postgres/PostgresAdapter');
  const db = new PostgresAdapter({});
  const calls = [];
  db.pool = { query: async (sql, args) => {
    calls.push({ sql, args });
    return { rows: [{
      follower_count: 7, post_count: 3, like_count: 8, star_count: 0,
      follower_rank: 1, post_rank: 2, like_rank: 1, star_rank: 3,
    }] };
  } };

  assert.deepEqual(await db.getUserRankings(9), {
    followers: { rank: 1, follower_count: 7 }, posts: { rank: 2, post_count: 3 },
    likes: { rank: 1, like_count: 8 }, stars: { rank: 3, star_count: 0 },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [9]);
  assert.equal((calls[0].sql.match(/FROM posts/g) || []).length, 2, '自分と比較対象でそれぞれ1回だけ走査する');
});

test('トレンド: Postgres でも年齢と予約投稿の情報が残る', { skip: !PG_URL }, async () => {
  const db = await buildPg();
  try {
    await db.pool.query(`INSERT INTO posts (id,user_id,content,age_rating,scheduled_at) VALUES (901,1,'adult',18,NULL),(902,2,'scheduled',0,NOW()+INTERVAL '1 day')`);
    const trending = await db.getTrendingPosts(20);
    assert.deepEqual(await db.getTrendingPosts(20, { idsOnly: true }), trending.map(({ id }) => ({ id })));
    const adult = trending.find((p) => p.id === 901);
    const scheduled = trending.find((p) => p.id === 902);
    assert.equal(adult.age_rating, 18);
    assert.ok(scheduled.scheduledAt, '予約投稿は scheduledAt を保持し、表示側で隠せる');
  } finally {
    await db.pool.end();
  }
});

test('トレンド: Postgres の順位取得では投稿本体とアーカイブを読まない', async () => {
  const PostgresAdapter = require('./postgres/PostgresAdapter');
  const db = new PostgresAdapter({});
  const calls = [];
  let archiveReads = 0;
  db.pool = { query: async (sql, args) => {
    calls.push({ sql, args });
    return { rows: [{ id: 8 }, { id: 3 }] };
  } };
  db._applyPostBodyArchive = async () => { archiveReads += 1; };

  assert.deepEqual(await db.getTrendingPosts(2, { idsOnly: true }), [{ id: 8 }, { id: 3 }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [2]);
  assert.match(calls[0].sql, /SELECT t\.id FROM top_posts t\s+ORDER BY t\.score DESC, t\.created_at DESC, t\.id DESC/);
  assert.equal(archiveReads, 0);
});

test('トレンド: Postgres でもインプレッションと推薦ペナルティが残る', { skip: !PG_URL }, async () => {
  const db = await buildPg();
  try {
    await db.pool.query(`INSERT INTO posts (id,user_id,content,recommendation_penalty) VALUES (903,1,'counted',0.5); UPDATE post_impression_metrics SET impression_view_count=10,impression_reaction_count=4,impression_detail_count=2,impression_raw_count=7 WHERE post_id=903`);
    const trending = await db.getTrendingPosts(20);
    const counted = trending.find((p) => p.id === 903);
    assert.ok(counted, '対象ポストがトレンドに載る');
    assert.equal(counted.impression_view_count, 10);
    assert.equal(counted.impression_reaction_count, 4);
    assert.equal(counted.impression_detail_count, 2);
    assert.equal(counted.impression_raw_count, 7);
    assert.equal(counted.recommendation_penalty, 0.5);
  } finally {
    await db.pool.end();
  }
});

test('投票: その他の票数は全アダプタで other_count で返る', async () => {
  const mem = await buildInMemory();
  const post = await mem.db.createPost({ userId: mem.ids[0], content: 'poll post' });
  const poll = await mem.db.createPoll({
    postId: post.id, userId: mem.ids[0], title: 't',
    options: [{ id: 1, text: 'a' }, { id: 2, text: 'b' }], allowOther: true,
  });
  await mem.db.votePoll({ pollId: poll.id, userId: mem.ids[1], optionIds: [-1], otherText: 'other!' });
  const memPoll = await mem.db.getPollById(poll.id, mem.ids[1]);
  assert.equal(memPoll.other_count, 1);
  assert.equal(memPoll.other_votes_count, undefined);

  const worker = await buildWorker();
  const workerPoll = await worker.call('/polls/10?currentUserId=2');
  assert.equal(workerPoll.other_count, 1);
  assert.equal(workerPoll.other_votes_count, undefined);
});
