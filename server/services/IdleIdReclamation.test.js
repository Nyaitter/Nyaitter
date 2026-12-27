'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { buildPolicy } = require('../utils/reputationPolicy');
const { startIdleIdReclamation, touchUserActivity } = require('./IdleIdReclamation');

const DAY = 24 * 60 * 60 * 1000;
const policy = buildPolicy({});
const iso = (ms) => new Date(ms).toISOString();

async function makeUser(db, overrides = {}) {
  const user = await db.createUser({ name: 'test', scid: `sc${Math.random().toString(36).slice(2, 9)}`, ...overrides });
  return user;
}

async function giveTrustScore(db, userId, score) {
  const events = [];
  const day = iso(Date.now() - DAY).slice(0, 10);
  let remaining = score;
  let index = 0;
  while (remaining > 0) {
    const amount = Math.min(100, remaining);
    events.push({ key: `trust-${index++}`, userId, dimension: 'trust', amount, successes: 0, day, cap: -1 });
    remaining -= amount;
  }
  await db.replaceReputationEvents('test-trust', events);
}

function sweeper(db, overrides = {}) {
  return startIdleIdReclamation(db, {
    reputationPolicy: policy,
    autoStart: false,
    logger: { log: () => {}, error: () => {} },
    ...overrides,
  });
}

// 3条件をすべて満たす利用者は回収され、投稿と ID が消える。
test('3条件を満たす利用者は回収され、投稿が消えて ID が退役する', async () => {
  const now = Date.now();
  const db = new InMemoryAdapter();
  const idle = await makeUser(db);
  const post = await db.createPost({ userId: idle.id, content: '古い投稿', createdAt: new Date(now - 40 * DAY) });
  db.users.get(idle.id).last_active_at = iso(now - 40 * DAY);

  const { reclaimed } = await sweeper(db).run();
  assert.deepEqual(reclaimed, [idle.id]);
  assert.equal(await db.getUserById(idle.id), null);
  assert.equal(await db.getPostById(post.id), null);
  assert.ok(db.retiredUserIds.has(idle.id));
});

// 最近アクションがある利用者は回収されない。
test('最近アクションがある利用者は回収されない', async () => {
  const now = Date.now();
  const db = new InMemoryAdapter();
  const active = await makeUser(db);
  await db.createPost({ userId: active.id, content: '投稿', createdAt: new Date(now - 40 * DAY) });
  db.users.get(active.id).last_active_at = iso(now - 5 * DAY);

  const { reclaimed } = await sweeper(db).run();
  assert.deepEqual(reclaimed, []);
  assert.ok(await db.getUserById(active.id));
});

// 投稿へのアクションが最近ある利用者は回収されない。
test('投稿へのいいねが最近ある利用者は回収されない', async () => {
  const now = Date.now();
  const db = new InMemoryAdapter();
  const idle = await makeUser(db);
  const other = await makeUser(db);
  const post = await db.createPost({ userId: idle.id, content: '古い投稿', createdAt: new Date(now - 40 * DAY) });
  db.users.get(idle.id).last_active_at = iso(now - 40 * DAY);
  await db.toggleLike(other.id, post.id);
  db.likes.set(`${other.id}:${post.id}`, iso(now - 5 * DAY));

  const { reclaimed } = await sweeper(db).run();
  assert.deepEqual(reclaimed, []);
  assert.ok(await db.getUserById(idle.id));
});

// TrustRank が Credible の利用者は回収されない。
test('TrustRank が Credible の利用者は回収されない', async () => {
  const now = Date.now();
  const db = new InMemoryAdapter();
  const trusted = await makeUser(db);
  await db.createPost({ userId: trusted.id, content: '古い投稿', createdAt: new Date(now - 40 * DAY) });
  db.users.get(trusted.id).last_active_at = iso(now - 40 * DAY);
  await giveTrustScore(db, trusted.id, 250);

  const { reclaimed } = await sweeper(db).run();
  assert.deepEqual(reclaimed, []);
  assert.ok(await db.getUserById(trusted.id));
});

// 記録がどこにもない利用者は回収されない。
test('活動の記録がどこにもない利用者は回収されない', async () => {
  const db = new InMemoryAdapter();
  const ghost = await makeUser(db);
  assert.equal(db.users.get(ghost.id).last_active_at, null);

  const { reclaimed } = await sweeper(db).run();
  assert.deepEqual(reclaimed, []);
  assert.ok(await db.getUserById(ghost.id));
});

// 管理者と凍結中の利用者は回収されない。
test('管理者と凍結中の利用者は回収されない', async () => {
  const now = Date.now();
  const db = new InMemoryAdapter();
  const admin = await makeUser(db, { admin: true });
  const frozen = await makeUser(db);
  db.users.get(admin.id).last_active_at = iso(now - 40 * DAY);
  db.users.get(frozen.id).last_active_at = iso(now - 40 * DAY);
  db.users.get(frozen.id).freeze = 'frozen';

  const { reclaimed } = await sweeper(db).run();
  assert.deepEqual(reclaimed, []);
  assert.ok(await db.getUserById(admin.id));
  assert.ok(await db.getUserById(frozen.id));
});

// 書き込みの記録だけでも最終アクションが分かり、境界ちょうどは残る。
test('書き込み記録だけの利用者はその直近で判定され、境界ちょうどは残る', async () => {
  const now = Date.now();
  const db = new InMemoryAdapter();
  const old = await makeUser(db);
  const edge = await makeUser(db);
  await db.createPost({ userId: old.id, content: '古い投稿', createdAt: new Date(now - 40 * DAY) });
  await db.createPost({ userId: edge.id, content: '境界の投稿', createdAt: new Date(now - 30 * DAY + 60 * 1000) });

  const { reclaimed } = await sweeper(db).run();
  assert.deepEqual(reclaimed, [old.id]);
  assert.ok(await db.getUserById(edge.id));
});

// 活動の記録は1時間に1回までしか書き込まない。
test('活動の記録は1時間に1回までで、2回目は書き込まない', async () => {
  const db = new InMemoryAdapter();
  const user = await makeUser(db);
  const row = db.users.get(user.id);
  assert.equal(await touchUserActivity(db, row, { minIntervalMs: 60 * 60 * 1000 }), true);
  const first = row.last_active_at;
  assert.ok(first);
  assert.equal(await touchUserActivity(db, row, { minIntervalMs: 60 * 60 * 1000 }), false);
  assert.equal(row.last_active_at, first);
  assert.equal(await touchUserActivity(db, row, { minIntervalMs: 0 }), true);
});

// 方針が無い場合は回収しない。
test('Trust の方針が無い場合は回収しない', async () => {
  const now = Date.now();
  const db = new InMemoryAdapter();
  const idle = await makeUser(db);
  await db.createPost({ userId: idle.id, content: '古い投稿', createdAt: new Date(now - 40 * DAY) });
  db.users.get(idle.id).last_active_at = iso(now - 40 * DAY);
  const silent = startIdleIdReclamation(db, {
    reputationPolicy: null,
    autoStart: false,
    logger: { log: () => {}, error: () => {} },
  });

  const { reclaimed } = await silent.run();
  assert.deepEqual(reclaimed, []);
  assert.ok(await db.getUserById(idle.id));
});

// 開始時の初回実行で回収が走り、停止すれば初回の遅延実行は止まる。
test('開始時の初回実行で回収が走り、停止すれば遅延した初回は止まる', async () => {
  const now = Date.now();
  const db = new InMemoryAdapter();
  const idle = await makeUser(db);
  await db.createPost({ userId: idle.id, content: '古い投稿', createdAt: new Date(now - 40 * DAY) });
  db.users.get(idle.id).last_active_at = iso(now - 40 * DAY);
  const started = startIdleIdReclamation(db, {
    reputationPolicy: policy,
    initialDelayMs: 0,
    intervalMs: 60 * 60 * 1000,
    logger: { log: () => {}, error: () => {} },
  });
  await new Promise((r) => setTimeout(r, 100));
  started.stop();
  assert.equal(await db.getUserById(idle.id), null);

  const db2 = new InMemoryAdapter();
  const idle2 = await makeUser(db2);
  await db2.createPost({ userId: idle2.id, content: '古い投稿', createdAt: new Date(now - 40 * DAY) });
  db2.users.get(idle2.id).last_active_at = iso(now - 40 * DAY);
  const delayed = startIdleIdReclamation(db2, {
    reputationPolicy: policy,
    initialDelayMs: 500,
    intervalMs: 60 * 60 * 1000,
    logger: { log: () => {}, error: () => {} },
  });
  delayed.stop();
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(await db2.getUserById(idle2.id));
});
