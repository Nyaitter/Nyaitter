'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const { frequencySelectivity, reactionSelectivity } = require('../../utils/reactionSelectivity');
const { reactionActivityQuery, reactionActivityArgs } = require('./positiveReactionActivity');
const InMemoryAdapter = require('./InMemoryAdapter');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const D1Adapter = require('./d1/D1Adapter');
const reputation = require('../../services/ReputationService');
const { shareFactor, repostEndorsement } = require('../../utils/recommendationValue');
const config = require('../../config');

const DAY = 86400000;

test('Frequency weighting has a neutral small sample, falls monotonically and saturates', () => {
  for (const count of [undefined, null, NaN, Infinity, -1, 0, 1, 2, 4, 16, 32, '8', 100]) {
    const n = Number.isFinite(Number(count)) ? Math.max(0, Number(count)) : 0;
    const old = 1 / (1 + 0.65 * Math.log2(1 + (Math.max(1, Math.min(32, n)) - 1) / 2));
    assert.equal(frequencySelectivity(count), old);
    assert.equal(shareFactor({ sourceId: 10, sharerRecentCount: count }), 0.65 + 0.35 * old);
    assert.equal(repostEndorsement({ reposts: [{ actorId: 3, recentCount: count }] }), old);
  }
  assert.equal(reactionSelectivity({ dayCount: 50, weekCount: 250 }), 1);
  assert.equal(reactionSelectivity({ dayCount: 0, weekCount: 0 }), 1);
  const normal = reactionSelectivity({ dayCount: 50, weekCount: 250 });
  const moderate = reactionSelectivity({ dayCount: 100, weekCount: 300 });
  const burst = reactionSelectivity({ dayCount: 300, weekCount: 300 });
  assert.ok(normal > moderate && moderate > burst);
  assert.ok(reactionSelectivity({ dayCount: 20, weekCount: 800 }) < 1);
  assert.equal(reactionSelectivity({ dayCount: 5000, weekCount: 5000 }), reactionSelectivity({ dayCount: 512, weekCount: 1000 }));
  assert.ok(burst > 0);
});

function activityFixture() {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const users = [1, 2, 3, 4, 5, 9, 10, -1].map(id => ({ id, settings: id === 10 ? { lock: true } : {} }));
  const posts = Array.from({ length: 1200 }, (_, i) => ({ id: i + 1, userId: 9 }));
  posts.push(
    { id: 1701, userId: 1 }, { id: 1702, userId: -1 }, { id: 1703, userId: 9, lock: true },
    { id: 1704, userId: 9, groupId: 'fixture' }, { id: 1705, userId: 9, scheduledAt: new Date(now + DAY).toISOString() },
    { id: 1706, userId: 9, visibility: 'private' }, { id: 1707, userId: 10 },
    { id: 1708, userId: 9, visibilityTargets: [1703] },
  );
  for (let id = 2001; id <= 3100; id += 1) posts.push({ id, userId: 9, lock: true });
  const reactions = [];
  const add = (kind, userId, postId, agoMs, legacy = false) => {
    const iso = new Date(now - agoMs).toISOString();
    reactions.push({ kind, userId, postId, time: legacy ? iso.slice(0, 19).replace('T', ' ') : iso });
  };
  add('likes', 1, 1, 1000); add('stars', 1, 1, 500);
  add('likes', 1, 2, 2 * DAY); add('stars', 1, 3, DAY, true);
  add('likes', 1, 4, 7 * DAY, true);
  add('stars', 1, 5, 7 * DAY + 1); add('likes', 1, 6, -1);
  for (let id = 1701; id <= 1708; id += 1) add('likes', 1, id, 1000);
  for (let id = 1; id <= 1200; id += 1) {
    add('likes', 2, id, 1000);
    if (id % 2 === 0) add('stars', 2, id, 2000);
    if (id <= 350) add('stars', 4, id, 2 * DAY);
  }
  for (let id = 2001; id <= 3100; id += 1) add('likes', 5, id, 1000);
  for (let id = 1; id <= 80; id += 1) add('likes', 5, id, 2 * DAY);
  return { now, users, posts, reactions, ids: [1, 2, 3, 4, 5, 2, -1, 0, NaN],
    expected: { 1: { dayCount: 2, weekCount: 4 }, 2: { dayCount: 512, weekCount: 1000 }, 3: { dayCount: 0, weekCount: 0 }, 4: { dayCount: 0, weekCount: 350 }, 5: { dayCount: 0, weekCount: 80 } } };
}

function memorySeed(fixture) {
  const db = new InMemoryAdapter();
  for (const user of fixture.users) db.users.set(user.id, user);
  for (const post of fixture.posts) db.posts.set(post.id, post);
  for (const { kind, userId, postId, time } of fixture.reactions) {
    db[kind].set(`${userId}:${postId}`, time.endsWith('Z') ? time : time.replace(' ', 'T') + 'Z');
    db._updateUserReactionIndex(kind === 'likes' ? db.likedPostIdsByUser : db.starredPostIdsByUser, userId, postId, true);
  }
  return db;
}

function d1Binding(sqlite) {
  return { prepare(sql) {
    let args = [];
    return {
      bind(...values) { args = values; return this; },
      async all() { return { results: sqlite.prepare(sql).all(...args) }; },
      async first() { return sqlite.prepare(sql).get(...args); },
      async run() { const info = sqlite.prepare(sql).run(...args); return { meta: { changes: info.changes } }; },
    };
  } };
}

async function seedD1(fixture) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, settings TEXT);
    CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, lock INTEGER DEFAULT 0, group_id TEXT, scheduled_at TEXT, post_options TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE likes(user_id INTEGER,post_id INTEGER,created_at TEXT,PRIMARY KEY(user_id,post_id));
    CREATE TABLE stars(user_id INTEGER,post_id INTEGER,created_at TEXT,PRIMARY KEY(user_id,post_id));`);
  db.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0080_trust_reaction_value.sql'), 'utf8'));
  for (const user of fixture.users) db.prepare('INSERT INTO users VALUES(?,?)').run(user.id, JSON.stringify(user.settings));
  for (const post of fixture.posts) db.prepare('INSERT INTO posts VALUES(?,?,?,?,?,?)')
    .run(post.id, post.userId, Number(Boolean(post.lock)), post.groupId ?? null, post.scheduledAt ?? null,
      JSON.stringify({ visibility: post.visibility, visibilityTargets: post.visibilityTargets }));
  for (const { kind, userId, postId, time } of fixture.reactions) db.prepare(`INSERT INTO ${kind} VALUES(?,?,?)`).run(userId, postId, time);
  const worker = (await import(pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href)).default;
  const calls = [];
  const call = (url, body, token = 'test-token') => worker.fetch(new Request('https://d1-proxy.test' + url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), { DB: d1Binding(db), AUTH_TOKEN: 'test-token' }, {});
  const adapter = Object.create(D1Adapter.prototype);
  adapter._read = async (url, { body, cacheSeconds }) => {
    assert.equal(cacheSeconds, 0);
    calls.push({ url, body });
    const res = await call(url, body);
    assert.equal(res.status, 200);
    return res.json();
  };
  return { db, adapter, calls, call };
}

test('Memory and real D1 Worker agree on day/week boundaries, unique eligible targets, caps and removal', async (t) => {
  const fixture = activityFixture();
  const memory = memorySeed(fixture);
  const d1 = await seedD1(fixture);
  t.after(() => d1.db.close());
  assert.deepEqual(await memory.getTrustReactionActivity(fixture.ids, fixture.now), fixture.expected);
  assert.deepEqual(await d1.adapter.getTrustReactionActivity(fixture.ids, fixture.now), fixture.expected);
  assert.equal(d1.calls.length, 1);
  const plan = d1.db.prepare('EXPLAIN QUERY PLAN ' + reactionActivityQuery('sqlite')).all(...reactionActivityArgs([1], fixture.now, 'sqlite'));
  assert.ok(plan.some(row => /idx_likes_user_activity_time_desc/.test(row.detail)));
  assert.ok(plan.some(row => /idx_stars_user_activity_time_desc/.test(row.detail)));
  assert.equal((await d1.call('/reputation/reaction-activity', { ids: [1], now: fixture.now }, 'invalid')).status, 401);
  assert.equal((await d1.call('/reputation/reaction-activity', { ids: Array.from({ length: 33 }, (_, i) => i + 1), now: fixture.now })).status, 400);
  // Removing one duplicate does not remove the other reaction.
  d1.db.prepare('DELETE FROM likes WHERE user_id=1 AND post_id=1').run();
  memory.likes.delete('1:1'); memory._updateUserReactionIndex(memory.likedPostIdsByUser, 1, 1, false);
  assert.deepEqual(await memory.getTrustReactionActivity([1], fixture.now), { 1: fixture.expected[1] });
  assert.deepEqual(await d1.adapter.getTrustReactionActivity([1], fixture.now), { 1: fixture.expected[1] });
  // Removing the last one removes exactly one target from each window.
  d1.db.prepare('DELETE FROM stars WHERE user_id=1 AND post_id=1').run();
  memory.stars.delete('1:1'); memory._updateUserReactionIndex(memory.starredPostIdsByUser, 1, 1, false);
  const removed = { 1: { dayCount: 1, weekCount: 3 } };
  assert.deepEqual(await memory.getTrustReactionActivity([1], fixture.now), removed);
  assert.deepEqual(await d1.adapter.getTrustReactionActivity([1], fixture.now), removed);
  assert.deepEqual(await d1.adapter.getTrustReactionActivity([1, 2], fixture.now + 8 * DAY), { 1: { dayCount: 0, weekCount: 0 }, 2: { dayCount: 0, weekCount: 0 } });
  assert.deepEqual(await memory.getTrustReactionActivity([1, 2], fixture.now + 8 * DAY), { 1: { dayCount: 0, weekCount: 0 }, 2: { dayCount: 0, weekCount: 0 } });
});

test('V1 and V2 sync use one shared evidence read; a frequent actor has lower marginal value, not a personal penalty', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const otherAuthor = await db.createUser({ name: 'otherAuthor' });
  const selective = await db.createUser({ name: 'selective' });
  const frequent = await db.createUser({ name: 'frequent' });
  for (const user of [author, otherAuthor, selective, frequent]) db.users.get(Number(user.id)).created_at = new Date(Date.now() - 100 * DAY);
  const first = await db.createPost({ userId: author.id, content: 'first' });
  const second = await db.createPost({ userId: otherAuthor.id, content: 'second' });
  const highId = frequent.id;
  for (let i = 0; i < 200; i += 1) {
    const fakePostId = 100000 + i;
    db.posts.set(fakePostId, { id: fakePostId, userId: author.id });
    db.likes.set(`${highId}:${fakePostId}`, new Date().toISOString());
    db._updateUserReactionIndex(db.likedPostIdsByUser, highId, fakePostId, true);
  }
  await db.toggleLike(selective.id, first.id);
  await db.toggleLike(frequent.id, second.id);
  await db.toggleStar(frequent.id, second.id);
  const actorRankBefore = await db.getReputationProfile(highId);
  const realRead = db.getTrustReactionActivity.bind(db);
  let reads = 0;
  db.getTrustReactionActivity = (...args) => { reads += 1; return realRead(...args); };
  const beforeShadow = config.reputation.v2.shadow;
  config.reputation.v2.shadow = true;
  try {
    await reputation.syncPostTrust(db, first.id, { immediate: true });
    await reputation.syncPostTrust(db, second.id, { immediate: true });
    assert.equal(reads, 2);
    const amount = id => db.reputationEvents.get(`post-trust:${id}`)[0]?.amount || 0;
    const points = id => db.trustFactors.get(`post-trust:${id}`).find(f => f.status === 'active')?.points || 0;
    assert.equal(amount(first.id), 2.5);
    assert.ok(amount(second.id) > 0 && amount(second.id) < amount(first.id));
    assert.ok(points(second.id) > 0 && points(second.id) < points(first.id));
    const beforeDuplicate = [amount(second.id), points(second.id)];
    assert.deepEqual(await db.getReputationProfile(highId), actorRankBefore);
    await db.toggleLike(frequent.id, second.id);
    await reputation.syncPostTrust(db, second.id, { immediate: true });
    assert.deepEqual([amount(second.id), points(second.id)], beforeDuplicate);
    await db.toggleStar(frequent.id, second.id);
    await reputation.syncPostTrust(db, second.id, { immediate: true });
    assert.equal(amount(second.id), 0);
    assert.equal(points(second.id), 0);
  } finally { config.reputation.v2.shadow = beforeShadow; }
});

test('Native PostgreSQL adapter uses bounded indexed batches and exact fallback', { skip: !process.env.TRUST_REACTION_TEST_PG_URL }, async (t) => {
  const { Pool } = require('pg');
  const schema = 'trust_reaction_test_' + randomBytes(8).toString('hex');
  const control = new Pool({ connectionString: process.env.TRUST_REACTION_TEST_PG_URL, max: 1 });
  await control.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({ connectionString: process.env.TRUST_REACTION_TEST_PG_URL, options: `-c search_path=${schema} -c timezone=UTC` });
  t.after(async () => {
    await pool.end();
    await control.query(`DROP SCHEMA "${schema}" CASCADE`);
    await control.end();
  });
  await pool.query(`CREATE TABLE users(id BIGINT PRIMARY KEY,settings JSONB);
    CREATE TABLE posts(id BIGINT PRIMARY KEY,user_id BIGINT,lock BOOLEAN DEFAULT false,group_id TEXT,scheduled_at TIMESTAMPTZ,post_options JSONB NOT NULL DEFAULT '{}');
    CREATE TABLE likes(user_id BIGINT,post_id BIGINT,created_at TIMESTAMPTZ,PRIMARY KEY(user_id,post_id));
    CREATE TABLE stars(user_id BIGINT,post_id BIGINT,created_at TIMESTAMPTZ,PRIMARY KEY(user_id,post_id));
    CREATE INDEX idx_likes_user_created_desc ON likes(user_id,created_at DESC,post_id);
    CREATE INDEX idx_stars_user_created_desc ON stars(user_id,created_at DESC,post_id);`);
  const fixture = activityFixture();
  await pool.query('INSERT INTO users SELECT * FROM jsonb_to_recordset($1::jsonb) AS u(id BIGINT,settings JSONB)', [JSON.stringify(fixture.users)]);
  await pool.query(`INSERT INTO posts SELECT p.id,p."userId",COALESCE(p.lock,false),p."groupId",p."scheduledAt",jsonb_strip_nulls(jsonb_build_object('visibility',p.visibility,'visibilityTargets',p."visibilityTargets"))
    FROM jsonb_to_recordset($1::jsonb) AS p(id BIGINT,"userId" BIGINT,lock BOOLEAN,"groupId" TEXT,"scheduledAt" TIMESTAMPTZ,visibility TEXT,"visibilityTargets" JSONB)`, [JSON.stringify(fixture.posts)]);
  for (const kind of ['likes','stars']) await pool.query(`INSERT INTO ${kind} SELECT r."userId",r."postId",r.time FROM jsonb_to_recordset($1::jsonb) AS r("userId" BIGINT,"postId" BIGINT,time TIMESTAMPTZ)`, [JSON.stringify(fixture.reactions.filter(r => r.kind === kind))]);
  const db = new PostgresAdapter();
  let reads = 0;
  db.pool = { query(...args) { reads += 1; return pool.query(...args); } };
  assert.deepEqual(await db.getTrustReactionActivity(fixture.ids, fixture.now), fixture.expected);
  assert.equal(reads, 2, 'the hidden private filler requires an exact follow-up');
  const extra = Array.from({ length: 8 }, (_, i) => 100 + i);
  const expected = { ...fixture.expected, ...Object.fromEntries(extra.map(id => [id, { dayCount: 0, weekCount: 0 }])) };
  assert.deepEqual(await db.getTrustReactionActivity([...fixture.ids, ...extra], fixture.now), expected);
  assert.equal(reads, 4, 'only actors with an incomplete raw sample require one additional batch');
  assert.deepEqual(await db.getTrustReactionActivity([1, ...extra], fixture.now), { 1: fixture.expected[1], ...Object.fromEntries(extra.map(id => [id, { dayCount: 0, weekCount: 0 }])) });
  assert.equal(reads, 5, 'ordinary grouped sample needs only one statement');
  assert.deepEqual(await db.getTrustReactionActivity([1], fixture.now), { 1: fixture.expected[1] });
  assert.equal(reads, 6, 'a single ordinary actor uses one indexed grouped statement');
  assert.deepEqual(await db.getTrustReactionActivity([], fixture.now), {});
  assert.equal(reads, 6);
});
