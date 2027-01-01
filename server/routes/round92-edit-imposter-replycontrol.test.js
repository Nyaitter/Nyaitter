'use strict';

// 第92ラウンドC: 部分更新で指定していない項目が消えたり降格したりしないこと、
// 不正な返信制限が全員許可に化けないこと。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { processEditPostAction } = require('../services/PostActionProcessor');
const impostersRouter = require('./imposters');
const postsRouter = require('./posts');

function editContext(db, userId) {
  return {
    db,
    storage: undefined,
    realtime: undefined,
    authRequest: { user: { id: userId }, headers: { cookie: '' } },
  };
}

test('本文だけの編集でマスク・鍵・添付が消えない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const post = await db.createPost({
    userId: author.id,
    content: 'secret',
    lock: true,
    mask: true,
    mask_reason: 'spoiler',
    attachments: [{ id: 'a1', type: 'image', key: `attachments/${author.id}/x.webp` }],
  });
  await processEditPostAction(editContext(db, author.id), {
    postId: post.id, userId: author.id, content: 'edited',
  });
  const after = await db.getPostById(post.id);
  assert.equal(after.content, 'edited');
  assert.equal(after.lock, true);
  assert.equal(after.mask, true);
  assert.equal(after.mask_reason, 'spoiler');
  assert.equal(after.attachments.length, 1);

  // 明示的に外した場合は従来どおり外れる。
  await processEditPostAction(editContext(db, author.id), {
    postId: post.id, userId: author.id, content: 'edited2',
    lock: false, mask: false, attachments: [],
  });
  const cleared = await db.getPostById(post.id);
  assert.equal(cleared.lock, false);
  assert.equal(cleared.mask, false);
  assert.equal(cleared.mask_reason, null);
  assert.ok(!cleared.attachments || cleared.attachments.length === 0);
});

test('編集後の返信制限は本文のメンションとフォロー関係を保つ', async () => {
  for (const replyControl of ['mentioned', 'following']) {
    const db = new InMemoryAdapter();
    const author = await db.createUser({ name: 'author' });
    const atMention = await db.createUser({ name: 'at-mention' });
    const hashtagMention = await db.createUser({ name: 'hashtag-mention' });
    const followed = await db.createUser({ name: 'followed' });
    const other = await db.createUser({ name: 'other' });
    await db.toggleFollow(author.id, followed.id);
    const checkedFollowIds = [];
    const isFollowing = db.isFollowing.bind(db);
    db.isFollowing = async (followerId, followingId) => {
      checkedFollowIds.push(followingId);
      return isFollowing(followerId, followingId);
    };
    const post = await db.createPost({ userId: author.id, content: 'original' });
    const createReply = (user) => db.createPost({ userId: user.id, content: 'reply', replyTo: post.id });
    const replies = await Promise.all([author, atMention, atMention, hashtagMention, followed, other].map(createReply));
    const content = `@${atMention.id}! #0${hashtagMention.id} @0${other.id} #${other.id},`;

    const edited = await processEditPostAction(editContext(db, author.id), {
      postId: post.id, userId: author.id, content, replyControl,
    });
    assert.equal(edited.content, content);
    assert.equal(edited.replyControl, replyControl);
    const retained = await Promise.all(replies.map(({ id }) => db.getPostById(id)));
    assert.deepEqual(retained.map(reply => reply?.replyControl), [
      replyControl, replyControl, replyControl, replyControl,
      replyControl === 'following' ? replyControl : undefined, undefined,
    ]);
    assert.deepEqual(checkedFollowIds.sort((a, b) => a - b),
      replyControl === 'following' ? [followed.id, other.id].sort((a, b) => a - b) : []);
  }
});

async function startApp(t, db, mount) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  mount(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function headers(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
}

test('インポスターのロール変更で不正・未指定のロールが降格にならない', async (t) => {
  const db = new InMemoryAdapter();
  const parent = await db.createUser({ name: 'parent' });
  const manager = await db.createUser({ name: 'manager' });
  const imposter = await db.createUser({
    name: 'imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: parent.id, members: [{ user_id: manager.id, role: 'manager' }] } },
  });
  const base = await startApp(t, db, (app) => app.use('/imposters', impostersRouter));
  const parentHeaders = await headers(db, parent.id);

  for (const body of [{}, { role: 'owner' }, { role: null }]) {
    const res = await fetch(`${base}/imposters/${imposter.id}/members/${manager.id}`, {
      method: 'PATCH', headers: parentHeaders, body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  // 既存メンバーをロール未指定で追加し直しても降格しない。
  const readd = await fetch(`${base}/imposters/${imposter.id}/members`, {
    method: 'POST', headers: parentHeaders, body: JSON.stringify({ user_id: manager.id }),
  });
  assert.equal(readd.status, 200);
  const stored = await db.getUserById(imposter.id);
  assert.deepEqual(stored.settings.imposter.members, [{ user_id: manager.id, role: 'manager' }]);

  // 正しいロール指定は従来どおり通る。
  const ok = await fetch(`${base}/imposters/${imposter.id}/members/${manager.id}`, {
    method: 'PATCH', headers: parentHeaders, body: JSON.stringify({ role: 'editor' }),
  });
  assert.equal(ok.status, 200);
  const after = await db.getUserById(imposter.id);
  assert.deepEqual(after.settings.imposter.members, [{ user_id: manager.id, role: 'editor' }]);
});

test('不正な返信制限は全員許可に化けず弾かれる', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const enqueued = [];
  const base = await startApp(t, db, (app) => {
    app.locals.postActionQueue = {
      enqueue(kind, fn) { enqueued.push(kind); return enqueued.length; },
    };
    app.use('/posts', postsRouter);
  });
  const authorHeaders = await headers(db, author.id);

  const create = await fetch(`${base}/posts`, {
    method: 'POST', headers: authorHeaders,
    body: JSON.stringify({ content: 'hi', reply_control: 'followers_only' }),
  });
  assert.equal(create.status, 400);

  const post = await db.createPost({ userId: author.id, content: 'hi', replyControl: 'mentioned' });
  const edit = await fetch(`${base}/posts/${post.id}`, {
    method: 'PUT', headers: authorHeaders,
    body: JSON.stringify({ content: 'hi2', reply_control: 'nobody' }),
  });
  assert.equal(edit.status, 400);
  assert.deepEqual(enqueued, []);

  // 正しい指定と未指定は従来どおり通る。
  const okCreate = await fetch(`${base}/posts`, {
    method: 'POST', headers: authorHeaders,
    body: JSON.stringify({ content: 'hi', reply_control: 'mentioned' }),
  });
  assert.equal(okCreate.status, 202);
  const okEdit = await fetch(`${base}/posts/${post.id}`, {
    method: 'PUT', headers: authorHeaders,
    body: JSON.stringify({ content: 'hi2' }),
  });
  assert.equal(okEdit.status, 202);
});
