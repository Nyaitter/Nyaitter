'use strict';

// 自分のプロフィール取得が、所属グループを全件取得せずに
// 先頭ページ＋件数＋バッジ専用取得で応答を組み立てることの回帰テスト。
// 応答（グループ先頭30件・総数・本人向けバッジ全件）は従来の全件取得時と一致する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const usersRouter = require('./users');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);
const GROUP_COUNT = 35;
const VISIBILITIES = ['open', 'open_invite', 'private', 'invite', 'closed'];

async function setup() {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'self' });
  for (let i = 1; i <= GROUP_COUNT; i += 1) {
    const group = await db.createGroup({
      id: `g${i}`,
      name: `group-${i}`,
      visibility: VISIBILITIES[i % VISIBILITIES.length],
      iconData: i % 2 === 0 ? `data:image/png;base64,${i}` : null,
      ownerId: user.id,
      createdAt: new Date(BASE_TIME + i * 1000).toISOString(),
    });
    await db.createGroupMembership({
      groupId: group.id,
      userId: user.id,
      status: 'active',
      role: 'member',
      joinedAt: new Date(BASE_TIME + i * 60000).toISOString(),
    });
  }
  return { db, user };
}

// 従来方式（全件取得→先頭30件とバッジを算出）で期待値を組み立てる。
async function expectedFromFullFetch(db, userId) {
  const all = [];
  for (let offset = 0; ; offset += 200) {
    const page = await db.getUserGroups(userId, { status: 'active', limit: 200, offset });
    all.push(...page);
    if (page.length < 200) break;
  }
  const badges = all.map((g) => ({
    id: String(g.id),
    name: String(g.name || ''),
    icon_data: g.icon_data || g.iconData,
  }));
  const groups = all.slice(0, 30).map((g) => ({
    id: String(g.id),
    name: g.name || '',
    description: g.description || '',
    icon_data: g.iconData ?? g.icon_data ?? null,
    header_image: g.headerImage ?? g.header_image ?? null,
    visibility: g.visibility || 'open',
    member_count: Math.max(0, Number(g.memberCount ?? g.member_count) || 0),
    has_posts: Boolean(g.hasPosts ?? g.has_posts),
  }));
  return { badges, groups, total: all.length };
}

test('自分のプロフィールは全件取得なしで従来と同じ応答になる', async (t) => {
  const { db, user } = await setup();
  const expected = await expectedFromFullFetch(db, user.id);

  const calls = [];
  const originalGetUserGroups = db.getUserGroups.bind(db);
  db.getUserGroups = async (...args) => {
    calls.push(args[1] || {});
    return originalGetUserGroups(...args);
  };
  let badgeCalls = 0;
  const originalGetSelfGroupBadges = db.getSelfGroupBadges.bind(db);
  db.getSelfGroupBadges = async (...args) => {
    badgeCalls += 1;
    return originalGetSelfGroupBadges(...args);
  };

  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());

  const res = await fetch(`http://127.0.0.1:${server.address().port}/users/${user.id}`, {
    headers: { authorization: `Bearer ${session.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));

  assert.equal(body.user.groups_total, expected.total);
  assert.equal(body.user.groups_has_more, true);
  assert.deepEqual(body.user.groups, expected.groups);
  assert.deepEqual(body.user.group_badges, expected.badges);
  assert.equal(badgeCalls, 1);
  // 一覧用に読むのは先頭ページだけで、全件ページング（limit 200）をしない。
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => (c.limit || 100) <= 30), JSON.stringify(calls));
});

test('バッジの装着は本人の資格に限り、公開範囲・権限・実績を変えない', async (t) => {
  const { db, user } = await setup();
  await db.updateUserProfile(user.id, { admin: true, verify: true, settings: { display_group_badges: ['g10'] } });
  const other = await db.createUser({ name: 'other' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  app.use('/auth', require('./auth'));
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
  const get = async (path, owner = false) => {
    const res = await fetch(base + path, { headers: owner ? headers : { accept: 'application/json' } });
    assert.equal(res.status, 200);
    return (await res.json()).user;
  };
  const put = async (settings, status = 200) => {
    const res = await fetch(base + '/users/me', { method: 'PUT', headers, body: JSON.stringify({ id: other.id, settings }) });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data).slice(0, 200));
    return data.user;
  };
  const ids = badges => badges.map(b => b.id);
  const own = () => get('/auth/me', true);
  const profile = () => get('/users/' + user.id);
  const initial = await own();
  assert.deepEqual(ids(initial.badges), ['role:admin', 'role:verified', 'role:group:g10']);
  assert.ok(!ids(initial.available_badges).includes('role:group:g2')); // private
  assert.ok(!ids(initial.available_badges).includes('role:group:g5')); // no icon
  assert.equal(initial.default_badges.length, 7);
  for (const display_badges of [['reward:first_post'], ['role:group:g2'], ['role:group:g5'], ['role:admin', 'role:admin'], ['unknown'], [false]]) {
    await put({ display_badges }, 400);
  }
  await put({ reward_badges: ['reward:first_post'] }, 400);
  const post = await db.createPost({ userId: user.id, content: 'first' });
  await db.deletePost(post.id, user.id);
  const equipped = await put({ display_badges: ['reward:first_post', 'role:group:g10', 'role:verified'] });
  assert.deepEqual(ids(equipped.badges), ['role:group:g10', 'role:verified', 'reward:first_post']);
  assert.deepEqual(equipped.settings.display_group_badges, ['g10']);
  assert.equal(equipped.admin, true);
  const visible = await profile();
  assert.deepEqual(visible.badges, equipped.badges);
  for (const field of ['available_badges', 'default_badges', 'reward_badges', 'settings']) assert.ok(!(field in visible));
  assert.equal((await db.getUserById(other.id)).settings.display_badges, undefined);
  await db.updateUserProfile(user.id, { verify: false });
  await db.updateGroupMembership('g10', user.id, { status: 'left' });
  require('../utils/serialize').invalidateUserBriefCache(user.id);
  assert.deepEqual(ids((await profile()).badges), ['reward:first_post']);
  assert.deepEqual(ids((await own()).badges), ['reward:first_post']);
  await put({ display_badges: ['role:verified'] }, 400);
  await put({ display_badges: [] });
  assert.deepEqual((await profile()).badges, []);
  assert.ok(ids((await own()).available_badges).includes('reward:first_post'));
  const reset = await put({ display_badges: null });
  assert.deepEqual(ids(reset.badges), reset.default_badges);
  assert.equal(reset.verify, false);
});

test('初ポストは公開時に一度だけ付与され、予約中や非公開の投稿は対象外', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'scheduled' });
  const post = options => db.createPost({ userId: user.id, content: 'test', ...options });
  const parent = await post({ lock: true });
  await post({ groupId: 'g' });
  await post({ replyTo: parent.id });
  await post({ repostTo: parent.id });
  const scheduled = await post({ scheduledAt: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(user.reward_badges || [], []);
  await db.publishScheduledPost(scheduled.id, '2026-01-02T00:00:00.000Z');
  assert.deepEqual(user.reward_badges, ['reward:first_post']);
  await post({});
  await db.updateUserProfile(user.id, { settings: { lock: true } });
  assert.deepEqual(user.reward_badges, ['reward:first_post']);
});
