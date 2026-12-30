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
  assert.deepEqual(ids(equipped.badges), ['reward:first_post', 'role:group:g10', 'role:verified']);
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

test('リワードの獲得は本人へ一回だけ届き、継続月数の過去分は送らない', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-31T00:00:00Z') });
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'notify-user' });
  const operator = await db.createUser({ name: 'operator', admin: true });
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  app.use('/auth', require('./auth'));
  app.use('/notifications', require('./notifications'));
  const manager = new SessionManager({ dbAdapter: db });
  const headers = async id => ({
    authorization: `Bearer ${(await manager.createSession(id, {})).token}`, 'content-type': 'application/json',
  });
  let asOwner = await headers(owner.id);
  let asOperator = await headers(operator.id);
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, headers = asOwner) => {
    const res = await fetch(base + path, { headers });
    assert.equal(res.status, 200);
    return res.json();
  };
  const mine = async () => (await get('/notifications?types=badge_earned')).notifications;
  await db.createPost({ userId: owner.id, content: 'テスト' });
  await db.createPost({ userId: owner.id, content: '二回目' });
  let rows = await mine();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    id: rows[0].id, type: 'badge_earned', from: null, target_post: null,
    badge_id: 'reward:first_post', badge_name: '_Poster_', message: '「_Poster_」を獲得しました!',
    target: { kind: 'route', value: '#settings/profile/badges?badge=reward%3Afirst_post' },
    read: false, clicked: false, created_at: rows[0].created_at,
  });
  const customId = 'reward:custom:nyaitter:fixture';
  await db.createExtensionBadge({ id: customId, name: 'テスト報酬', keyId: 'fixture' });
  for (let i = 0; i < 2; i++) await db.grantExtensionBadge({ id: customId, userId: owner.id, keyId: 'fixture' });
  rows = await mine();
  assert.equal(rows.filter(n => n.badge_id === customId).length, 1);
  assert.equal(rows.find(n => n.badge_id === customId).message, '「テスト報酬」を獲得しました!');
  const spoof = await fetch(base + '/notifications', {
    headers: asOperator, method: 'POST', body: JSON.stringify({ type: 'badge_earned', recipient_id: owner.id }),
  });
  assert.equal(spoof.status, 403);

  // アカウントは導入以前から存在している。導入後は現在月のみ通知する。
  owner.created_at = new Date('2025-01-31T01:00:00Z');
  assert.equal((await mine()).length, 2);
  t.mock.timers.setTime(Date.parse('2026-05-31T01:00:00Z'));
  asOwner = await headers(owner.id);
  asOperator = await headers(operator.id);
  await get('/users/' + owner.id, asOperator);
  assert.equal((await db.getNotifications(owner.id)).length, 2);
  await Promise.all([get('/auth/me'), mine(), mine()]);
  rows = await mine();
  const tenure = rows.filter(n => n.badge_id === 'reward:months_with_nyaitter');
  assert.equal(tenure.length, 1);
  assert.equal(tenure[0].badge_months, 12);
  assert.equal(tenure[0].badge_years, 1);
  assert.equal(tenure[0].message, '「1 Year with Nyaitter」を獲得しました!');
  assert.deepEqual((await get('/notifications', asOperator)).notifications.map(n => n.badge_months), [4]);
  await db.deleteNotification(tenure[0].id, owner.id);
  assert.equal((await mine()).filter(n => n.badge_months === 12).length, 0);
  t.mock.timers.setTime(Date.parse('2027-01-31T01:00:00Z'));
  asOwner = await headers(owner.id);
  const secondYear = (await mine()).find(n => n.badge_months === 24);
  assert.equal(secondYear.badge_years, 2);
  assert.equal(secondYear.message, '「2 Years with Nyaitter」を獲得しました!');
});

test('filtered profile groups omit inaccessible, reply-only and other-author memberships before pagination', async (t) => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const owner = await db.createUser({ name: 'owner' });
  const outsider = await db.createUser({ name: 'outsider' });
  const ids = Array.from({length:4}, (_,i) => '123e4567-e89b-42d3-a456-42661417400'+i);
  for (const [i,id] of ids.entries()) {
    await db.createGroup({ id, ownerId:owner.id, name:'group-'+i, visibility:'private' });
    await db.createGroupMembership({groupId:id, userId:owner.id, status:'active'});
    if (i !== 1) await db.createGroupMembership({groupId:id, userId:viewer.id, status:'active'});
  }
  const write = (id, userId, replyTo=null) => db.createPost({userId, groupId:id, content:'fixture', replyTo});
  const first = await write(ids[0],owner.id);
  await write(ids[1],owner.id);
  await write(ids[2],owner.id,first.id);
  await write(ids[3],viewer.id);
  const sessions = new SessionManager({dbAdapter:db});
  const tokens = new Map(await Promise.all([viewer,owner,outsider].map(async u=>[u.id,(await sessions.createSession(u.id,{})).token])));
  const app = express();
  app.locals.dbAdapter=db;
  app.use('/users', usersRouter);
  const server = await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(()=>server.close());
  const get=async(userId,q={},status=200)=>{
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/users/'+owner.id+'/groups?'+new URLSearchParams(q),{headers:userId?{authorization:'Bearer '+tokens.get(userId)}:{}});
    const body=await r.json();assert.equal(r.status,status,JSON.stringify(body));return body;
  };
  const full=(await get(viewer.id)).groups.filter(g=>g.has_posts);
  assert.deepEqual(full.map(g=>g.id),[ids[0]]);
  assert.deepEqual((await get(viewer.id,{has_posts:1})).groups,full);
  assert.equal((await get(owner.id,{has_posts:1})).total,2);
  assert.equal((await get(viewer.id,{has_posts:1,offset:1})).total,1);
  assert.deepEqual((await get(viewer.id,{group_id:ids[1]})).groups,[]);
  assert.deepEqual((await get(outsider.id,{group_id:ids[0]})).groups,[]);
  assert.deepEqual((await get(null,{has_posts:1})).groups,[]);
  assert.equal((await get(viewer.id,{group_id:ids[3]})).groups[0].has_posts,false);
  await get(viewer.id,{has_posts:'invalid'},400);
  await get(viewer.id,{group_id:'invalid'},400);
});
