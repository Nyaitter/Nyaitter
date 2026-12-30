'use strict';

// 通知の対象ポスト本文が宛先の閲覧可否を通ることと、
// 総量・件数の上限がなかった入力に上限が効くことの回帰テスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const { serializeNotifications } = require('../utils/serialize');
const { validateAttachmentReferences } = require('../utils/attachments');
const notificationsRouter = require('./notifications');
const dmRouter = require('./dm');
const pushRouter = require('./push');

let server;
let base;
let db;
let owner;
let other;
let token;

before(async () => {
  config.dm.e2eEnabled = false;
  db = new InMemoryAdapter();
  owner = await db.createUser({ name: 'owner' });
  other = await db.createUser({ name: 'other' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(owner.id, {});
  token = session.token;
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.pushNotificationService = { enabled: true };
  app.use('/notifications', notificationsRouter);
  app.use('/dm', dmRouter);
  app.use('/push', pushRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', origin: base },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test('通知の対象ポスト本文は宛先が閲覧できる場合だけ出る', async () => {
  const group = await db.createGroup({ id: 'g-secret', name: 'g', visibility: 'private', ownerId: owner.id });
  await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active', role: 'member' });
  const posts = [
    { id: 9101, content: 'group secret', groupId: group.id, group_id: group.id },
    { id: 9102, content: 'lock secret', lock: true },
    { id: 9103, content: 'scheduled secret', scheduledAt: new Date(Date.now() + 86400000).toISOString() },
    { id: 9104, content: 'mask secret', mask: true },
    { id: 9105, content: 'public ok' },
  ];
  for (const post of posts) {
    db.posts.set(post.id, { userId: owner.id, user_id: owner.id, createdAt: new Date(), ...post });
  }
  const notifications = posts.map((post, index) => ({
    id: index + 1,
    userId: other.id,
    type: 'mention',
    fromUserId: owner.id,
    target: { kind: 'post', id: post.id },
    read: false,
    createdAt: new Date().toISOString(),
  }));
  const out = await serializeNotifications(db, notifications);
  assert.equal(out[0].target_post, null);
  assert.equal(out[1].target_post, null);
  assert.equal(out[2].target_post, null);
  assert.deepEqual(out[3].target_post, { id: 9104, content: '' });
  assert.deepEqual(out[4].target_post, { id: 9105, content: 'public ok' });

  // グループメンバー宛てなら本文が出る。
  await db.createGroupMembership({ groupId: group.id, userId: other.id, status: 'active', role: 'member' });
  const memberOut = await serializeNotifications(db, [notifications[0]]);
  assert.deepEqual(memberOut[0].target_post, { id: 9101, content: 'group secret' });
});

test('閲覧できない投稿へのメンション通知は作れない', async () => {
  db.posts.set(9201, {
    id: 9201, userId: owner.id, user_id: owner.id,
    content: `@${other.id} group secret`, groupId: 'g-secret', group_id: 'g-secret',
    createdAt: new Date(),
  });
  // other は前のテストでメンバーになっているため、非メンバーの第三者を使う。
  const third = await db.createUser({ name: 'third' });
  db.posts.get(9201).content = `@${third.id} group secret`;
  const denied = await call('POST', '/notifications', {
    recipient_id: third.id, type: 'mention', target: { kind: 'post', id: 9201 },
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal((await db.getNotifications(third.id, 10, 0)).length, 0);

  db.posts.set(9202, {
    id: 9202, userId: owner.id, user_id: owner.id,
    content: `@${third.id} hello`, createdAt: new Date(),
  });
  const allowed = await call('POST', '/notifications', {
    recipient_id: third.id, type: 'mention', target: { kind: 'post', id: 9202 },
  });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.equal(allowed.body.notification.target_post.content, `@${third.id} hello`);
});

test('通知一覧は認証済みの宛先を再取得せず投稿本文と次のページを返す', async (t) => {
  const posts = [];
  for (const content of ['first public post', 'second public post']) {
    const post = await db.createPost({ userId: other.id, content });
    posts.push(post);
    await db.createNotification({
      userId: owner.id, fromUserId: other.id, type: 'mention',
      target: { kind: 'post', id: post.id },
    });
  }
  const expectedUnreadCount = await db.getUnreadNotificationCount(owner.id);
  let listing = false;
  const getNotifications = db.getNotifications.bind(db);
  t.mock.method(db, 'getNotifications', async (...args) => {
    listing = true;
    return getNotifications(...args);
  });
  const getUser = db.getUserById.bind(db);
  let recipientLookups = 0;
  t.mock.method(db, 'getUserById', async (id, ...args) => {
    if (listing && Number(id) === owner.id) recipientLookups++;
    return getUser(id, ...args);
  });
  const url = `/notifications?limit=1&types=mention&from_user_ids=${other.id}`;
  const first = await call('GET', url);
  assert.equal(first.status, 200);
  assert.equal(first.body.notifications[0].target_post.id, posts[1].id);
  assert.equal(first.body.notification_unread_count, expectedUnreadCount);
  assert.ok(first.body.next_cursor);

  listing = false;
  const second = await call('GET', `${url}&cursor=${encodeURIComponent(first.body.next_cursor)}`);
  assert.equal(second.status, 200);
  assert.equal(second.body.notifications[0].target_post.id, posts[0].id);
  assert.equal(second.body.notification_unread_count, expectedUnreadCount);
  assert.equal(second.body.has_more, false);
  assert.equal(recipientLookups, 0);
});

test('DMの名前とメンバー数に上限が効く', async () => {
  const longTitle = await call('POST', '/dm', {
    member: [owner.id, other.id],
    title: 'x'.repeat(config.limits.dmTitleLength + 1),
  });
  assert.equal(longTitle.status, 400, JSON.stringify(longTitle.body));

  const memberIds = [owner.id];
  for (let i = 0; i < config.limits.dmMaxMembers; i += 1) {
    const user = await db.createUser({ name: `dm-member-${i}` });
    memberIds.push(user.id);
  }
  const tooMany = await call('POST', '/dm', { member: memberIds, title: 'g' });
  assert.equal(tooMany.status, 400, JSON.stringify(tooMany.body));

  const created = await call('POST', '/dm', {
    member: [owner.id, other.id],
    title: 'x'.repeat(config.limits.dmTitleLength),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const dmId = created.body.dm.id;

  const renamed = await call('PUT', `/dm/${dmId}`, {
    title: 'y'.repeat(config.limits.dmTitleLength + 1),
  });
  assert.equal(renamed.status, 400, JSON.stringify(renamed.body));

  const expanded = await call('PUT', `/dm/${dmId}`, { member: memberIds });
  assert.equal(expanded.status, 400, JSON.stringify(expanded.body));
});

test('投稿の添付数と投票の選択肢数に上限が効く', () => {
  const poll = (id, optionCount = 2) => ({
    id,
    type: 'poll',
    options: Array.from({ length: optionCount }, (_, i) => ({ text: `opt${i}` })),
  });
  const atLimit = Array.from(
    { length: config.limits.postAttachmentsPerPost },
    (_, i) => poll(`a${i}`),
  );
  assert.doesNotThrow(() => validateAttachmentReferences(atLimit, owner.id));
  assert.throws(
    () => validateAttachmentReferences([...atLimit, poll('extra')], owner.id),
    /添付は/,
  );
  assert.doesNotThrow(
    () => validateAttachmentReferences([poll('p1', config.limits.pollMaxOptions)], owner.id),
  );
  assert.throws(
    () => validateAttachmentReferences([poll('p2', config.limits.pollMaxOptions + 1)], owner.id),
    /選択肢は/,
  );
});

test('プッシュ購読の総量に上限が効き、既存の更新は通る', async () => {
  const subscription = (index) => ({
    subscription: {
      endpoint: `https://push.example.invalid/sub/${index}`,
      keys: { p256dh: 'p'.repeat(88), auth: 'a'.repeat(24) },
    },
  });
  for (let i = 0; i < config.limits.pushSubscriptionsPerUser; i += 1) {
    const res = await call('POST', '/push/subscriptions', subscription(i));
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }
  const overLimit = await call(
    'POST',
    '/push/subscriptions',
    subscription(config.limits.pushSubscriptionsPerUser),
  );
  assert.equal(overLimit.status, 409, JSON.stringify(overLimit.body));
  assert.equal(await db.countPushSubscriptions(owner.id), config.limits.pushSubscriptionsPerUser);

  const updateExisting = await call('POST', '/push/subscriptions', subscription(0));
  assert.equal(updateExisting.status, 201, JSON.stringify(updateExisting.body));
  assert.equal(await db.countPushSubscriptions(owner.id), config.limits.pushSubscriptionsPerUser);
});
