'use strict';

// ミュートは相手へ知らせずに相手の投稿・通知・DMを受け取らない状態。
// 相手視点では通常どおり見え、詳細を直接開いた場合は見える。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const usersRouter = require('./users');
const postsRouter = require('./posts');
const dmRouter = require('./dm');
const { createNotificationIfAllowed } = require('../services/NotificationDeliveryService');
const { serializeUser } = require('../utils/serialize');

async function setup() {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ scid: 'mute_viewer', name: 'Viewer', auth_provider: 'scratch' });
  const target = await db.createUser({ scid: 'mute_target', name: 'Target', auth_provider: 'scratch' });
  const other = await db.createUser({ scid: 'mute_other', name: 'Other', auth_provider: 'scratch' });
  const sessions = new SessionManager({ dbAdapter: db });
  const tokens = new Map();
  for (const user of [viewer, target, other]) {
    tokens.set(user.id, (await sessions.createSession(user.id, {})).token);
  }
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  app.use('/posts', postsRouter);
  app.use('/dm', dmRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const call = async (method, path, userId = null, body = undefined) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(userId != null ? { authorization: `Bearer ${tokens.get(userId)}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { db, viewer, target, other, server, call };
}

test('ミュートのトグル・一覧・is_muted・自分情報の mute 配列', async (t) => {
  const { db, viewer, target, server, call } = await setup();
  t.after(() => server.close());

  const self = await call('POST', `/users/${viewer.id}/mute`, viewer.id);
  assert.equal(self.status, 400);

  const missing = await call('POST', '/users/999999/mute', viewer.id);
  assert.equal(missing.status, 404);

  const muted = await call('POST', `/users/${target.id}/mute`, viewer.id);
  assert.equal(muted.status, 200, JSON.stringify(muted.body));
  assert.deepEqual(muted.body, {
    success: true,
    muted: true,
    mute: [target.id],
    user_id: target.id,
  });

  const list = await call('GET', '/users/me/mutes', viewer.id);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.deepEqual(list.body.mutes.map((user) => user.id), [target.id]);
  assert.equal(list.body.mutes[0].name, 'Target');

  const profile = await call('GET', `/users/${target.id}`, viewer.id);
  assert.equal(profile.status, 200, JSON.stringify(profile.body));
  assert.equal(profile.body.user.is_muted, true);

  const guestProfile = await call('GET', `/users/${target.id}`);
  assert.equal(guestProfile.body.user.is_muted, false);

  // 自分情報には block と同型で mute 配列が入り、他人向けには入らない。
  const selfInfo = await serializeUser(db, await db.getUserById(viewer.id), viewer.id);
  assert.deepEqual(selfInfo.mute, [target.id]);
  const otherInfo = await serializeUser(db, await db.getUserById(viewer.id), target.id);
  assert.deepEqual(otherInfo.mute, []);

  const unmuted = await call('POST', `/users/${target.id}/mute`, viewer.id);
  assert.equal(unmuted.body.muted, false);
  assert.deepEqual(unmuted.body.mute, []);
  const emptyList = await call('GET', '/users/me/mutes', viewer.id);
  assert.deepEqual(emptyList.body.mutes, []);
});

test('ミュートはブロックと独立に解除できる', async (t) => {
  const { db, viewer, target, server, call } = await setup();
  t.after(() => server.close());

  await call('POST', `/users/${target.id}/mute`, viewer.id);
  await call('POST', `/users/${target.id}/block`, viewer.id);
  const unblocked = await call('POST', `/users/${target.id}/block`, viewer.id);
  assert.equal(unblocked.body.blocked, false);
  assert.deepEqual(await db.getMuteIds(viewer.id), [target.id]);

  const unmuted = await call('POST', `/users/${target.id}/mute`, viewer.id);
  assert.equal(unmuted.body.muted, false);
  assert.deepEqual((await db.getUserById(viewer.id)).block, []);
});

test('ミュート上限に達したら増やせず、解除はできる', async (t) => {
  const { db, viewer, target, other, server, call } = await setup();
  t.after(() => server.close());

  for (let i = 0; i < 9999; i += 1) {
    await db.toggleMute(viewer.id, 100000 + i);
  }
  const filled = await call('POST', `/users/${target.id}/mute`, viewer.id);
  assert.equal(filled.status, 200, JSON.stringify(filled.body).slice(0, 200));
  assert.equal((await db.getMuteIds(viewer.id)).length, 10000);

  const added = await call('POST', `/users/${other.id}/mute`, viewer.id);
  assert.equal(added.status, 400, JSON.stringify(added.body).slice(0, 200));
  assert.equal((await db.getMuteIds(viewer.id)).length, 10000);

  const removed = await call('POST', `/users/${target.id}/mute`, viewer.id);
  assert.equal(removed.status, 200, JSON.stringify(removed.body).slice(0, 200));
  assert.equal(removed.body.muted, false);
});

test('タイムライン・検索・返信一覧から消え、詳細は見え、相手視点は通常', async (t) => {
  const { db, viewer, target, other, server, call } = await setup();
  t.after(() => server.close());

  const targetPost = await db.createPost({ userId: target.id, content: 'muteprobe target post' });
  const otherPost = await db.createPost({ userId: other.id, content: 'muteprobe other post' });
  const viewerPost = await db.createPost({ userId: viewer.id, content: 'viewer root' });
  const targetReply = await db.createPost({ userId: target.id, content: 'target reply', replyTo: viewerPost.id });
  const otherReply = await db.createPost({ userId: other.id, content: 'other reply', replyTo: viewerPost.id });

  await db.toggleFollow(viewer.id, target.id);
  await db.toggleFollow(viewer.id, other.id);
  await db.toggleFollow(target.id, viewer.id);
  await call('POST', `/users/${target.id}/mute`, viewer.id);

  const timeline = await call('GET', '/posts/?tab=following&limit=30', viewer.id);
  assert.equal(timeline.status, 200, JSON.stringify(timeline.body).slice(0, 300));
  const timelineIds = timeline.body.posts.map((post) => post.id);
  assert.ok(!timelineIds.includes(targetPost.id), 'ミュート相手の投稿がタイムラインに出ない');
  assert.ok(timelineIds.includes(otherPost.id));

  const search = await call('GET', '/posts/search?q=muteprobe', viewer.id);
  assert.equal(search.status, 200, JSON.stringify(search.body).slice(0, 300));
  const searchIds = search.body.posts.map((post) => post.id);
  assert.ok(!searchIds.includes(targetPost.id), 'ミュート相手の投稿が検索に出ない');
  assert.ok(searchIds.includes(otherPost.id));

  const replies = await call('GET', `/posts/${viewerPost.id}/replies`, viewer.id);
  assert.equal(replies.status, 200, JSON.stringify(replies.body).slice(0, 300));
  const replyIds = replies.body.replies.map((post) => post.id);
  assert.ok(!replyIds.includes(targetReply.id), 'ミュート相手の返信が返信一覧に出ない');
  assert.ok(replyIds.includes(otherReply.id));

  // 詳細を直接開いた場合は見える。
  const detail = await call('GET', `/posts/${targetPost.id}`, viewer.id);
  assert.equal(detail.status, 200, JSON.stringify(detail.body).slice(0, 300));
  assert.equal(detail.body.post.id, targetPost.id);

  // 相手視点ではこちらの投稿が見える。
  const targetTimeline = await call('GET', '/posts/?tab=following&limit=30', target.id);
  const targetTimelineIds = targetTimeline.body.posts.map((post) => post.id);
  assert.ok(targetTimelineIds.includes(viewerPost.id));
  const targetReplies = await call('GET', `/posts/${viewerPost.id}/replies`, target.id);
  assert.ok(targetReplies.body.replies.map((post) => post.id).includes(targetReply.id));

  // おすすめ候補からも除かれる。
  const recommended = await db.getRecommendedPostIds({ viewerId: viewer.id, limit: 30 });
  assert.ok(!recommended.ids.includes(targetPost.id));
});

test('ミュート相手起因の通知は作られず、既存通知も表示されない', async (t) => {
  const { db, viewer, target, other, server, call } = await setup();
  t.after(() => server.close());

  // ミュート前に作られた通知。
  const existing = await createNotificationIfAllowed(db, {
    userId: viewer.id, type: 'follow', fromUserId: target.id, target: { kind: 'user', id: viewer.id },
  });
  assert.ok(existing);

  await call('POST', `/users/${target.id}/mute`, viewer.id);

  const created = await createNotificationIfAllowed(db, {
    userId: viewer.id, type: 'like', fromUserId: target.id, target: { kind: 'user', id: viewer.id },
  });
  assert.equal(created, null);

  const fromOther = await createNotificationIfAllowed(db, {
    userId: viewer.id, type: 'follow', fromUserId: other.id, target: { kind: 'user', id: viewer.id },
  });
  assert.ok(fromOther);

  const notifications = await db.getNotifications(viewer.id, 50, 0);
  assert.deepEqual(
    notifications.map((notification) => Number(notification.fromUserId ?? notification.from_user_id)),
    [other.id],
  );
  assert.equal(await db.getUnreadNotificationCount(viewer.id), 1);

  // 相手側への通知は通常どおり作られる。
  const toTarget = await createNotificationIfAllowed(db, {
    userId: target.id, type: 'follow', fromUserId: viewer.id, target: { kind: 'user', id: target.id },
  });
  assert.ok(toTarget);
});

test('DMは一覧に出ず未読も数えず、相手の送信は通常どおり成立する', async (t) => {
  const { db, viewer, target, other, server, call } = await setup();
  t.after(() => server.close());
  const previousE2e = config.dm.e2eEnabled;
  config.dm.e2eEnabled = false;
  t.after(() => { config.dm.e2eEnabled = previousE2e; });

  const dm = await db.createGroupDm({
    hostId: target.id,
    member: [viewer.id, target.id],
    accepted: [viewer.id, target.id],
    title: '',
  });
  const groupDm = await db.createGroupDm({
    hostId: viewer.id,
    member: [viewer.id, target.id, other.id],
    accepted: [viewer.id, target.id, other.id],
    title: 'group',
  });

  await call('POST', `/users/${target.id}/mute`, viewer.id);

  // 相手側の送信はエラーにならない。
  const sent = await call('POST', `/dm/${dm.id}/messages`, target.id, {
    message: { type: 'user', content: 'hello from target' },
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body).slice(0, 300));

  const groupSent = await call('POST', `/dm/${groupDm.id}/messages`, target.id, {
    message: { type: 'user', content: 'group hello from target' },
  });
  assert.equal(groupSent.status, 201, JSON.stringify(groupSent.body).slice(0, 300));
  const otherSent = await call('POST', `/dm/${groupDm.id}/messages`, other.id, {
    message: { type: 'user', content: 'group hello from other' },
  });
  assert.equal(otherSent.status, 201, JSON.stringify(otherSent.body).slice(0, 300));

  // 一覧では1対1の会話が出ず、他のメンバーがいる会話は残る。
  const list = await call('GET', '/dm/', viewer.id);
  assert.equal(list.status, 200, JSON.stringify(list.body).slice(0, 300));
  const listedIds = list.body.dm.map((record) => record.id);
  assert.ok(!listedIds.includes(dm.id), 'ミュート相手との会話が一覧に出ない');
  assert.ok(listedIds.includes(groupDm.id));

  // 未読は数えない。
  const unread = await call('GET', '/dm/unread', viewer.id);
  assert.equal(unread.body.unread_count, 0);
  const unreadCounts = await call('GET', '/dm/unread-counts', viewer.id);
  assert.equal(unreadCounts.body.unread_by_dm[dm.id] || 0, 0);
  assert.equal(unreadCounts.body.unread_total, 0);

  // 会話を直接開いてもミュート相手のメッセージは見えない。
  const detail = await call('GET', `/dm/${groupDm.id}`, viewer.id);
  assert.equal(detail.status, 200, JSON.stringify(detail.body).slice(0, 300));
  const contents = detail.body.dm[0].post.map((message) => message.content);
  assert.ok(!contents.includes('group hello from target'));
  assert.ok(contents.includes('group hello from other'));

  // 相手視点では通常どおり見える。
  const targetList = await call('GET', '/dm/', target.id);
  assert.ok(targetList.body.dm.map((record) => record.id).includes(dm.id));
  const targetDetail = await call('GET', `/dm/${dm.id}`, target.id);
  const targetContents = targetDetail.body.dm[0].post.map((message) => message.content);
  assert.ok(targetContents.includes('hello from target'));
});

test('プロフィールのフォローとミュートは候補を限定した1回の関係取得で返す', async t => {
  const {db, viewer, target, server, call} = await setup();
  t.after(() => server.close());
  await db.toggleMute(viewer.id, target.id);
  await db.toggleFollow(target.id, viewer.id);
  const calls = [];
  for (const name of ['getViewerRelationshipSnapshot', 'getFollowRelationshipSnapshot', 'findMutedTargetIds']) {
    const original = db[name].bind(db);
    db[name] = (...args) => { calls.push([name, ...args]); return original(...args); };
  }
  const {status,body} = await call('GET', '/users/'+target.id, viewer.id);
  assert.equal(status,200);
  assert.equal(body.user.follows_viewer,true);
  assert.equal(body.user.is_muted,true);
  assert.equal(calls.filter(c=>c[0]==='getViewerRelationshipSnapshot').length,1);
  assert.deepEqual(calls[0],['getViewerRelationshipSnapshot',viewer.id,[target.id]]);
});
