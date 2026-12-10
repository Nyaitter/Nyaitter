'use strict';

// 投票・フォロー・ブロック・DM履歴更新・リポスト・ピン留めで内部エラーが
// 起きたときに、内部のエラーメッセージが応答へ露出することへの回帰テスト。
// 検証エラーは従来どおりの文言とステータスで返ることもあわせて確認する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const pollsRouter = require('./polls');
const usersRouter = require('./users');
const config = require('../config');
const dmRouter = require('./dm');

// エラー文言の検証のため、キーコードのゲートは切っておく
config.dm.e2eEnabled = false;
const postsRouter = require('./posts');

const DB_ERROR_MESSAGE = 'violates unique constraint "fake_idx" on column fake_col (host=db.internal:5432)';

async function startApp(t, db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/polls', pollsRouter);
  app.use('/users', usersRouter);
  app.use('/dm', dmRouter);
  app.use('/posts', postsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function call(base, method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function sessionFor(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return session.token;
}

function assertMasked(result, status, error) {
  assert.equal(result.status, status);
  assert.equal(result.body.error, error);
  assert.ok(!JSON.stringify(result.body).includes('fake_idx'));
  assert.ok(!JSON.stringify(result.body).includes('db.internal'));
}

test('投票: 内部エラーは汎用文で返し、検証エラーと正常投票は従来どおり', async (t) => {
  const db = new InMemoryAdapter();
  const origGetPostById = db.getPostById.bind(db);
  db.getPostById = (id) => origGetPostById(Number(id));
  const author = await db.createUser({ name: 'author' });
  const voter = await db.createUser({ name: 'voter' });
  const token = await sessionFor(db, voter.id);
  const post = await db.createPost({ userId: author.id, content: 'p' });
  const poll = await db.createPoll({ postId: post.id, userId: author.id, title: 'Q', options: ['A', 'B'] });
  const base = await startApp(t, db);

  const validation = await call(base, 'POST', `/polls/${poll.id}/vote`, token, { option_ids: [] });
  assert.equal(validation.status, 400);
  assert.equal(validation.body.error, '選択肢を1つ以上選択してください');

  const ok = await call(base, 'POST', `/polls/${poll.id}/vote`, token, { option_ids: [1] });
  assert.equal(ok.status, 200);

  db.votePoll = async () => { throw new Error(DB_ERROR_MESSAGE); };
  assertMasked(await call(base, 'POST', `/polls/${poll.id}/vote`, token, { option_ids: [1] }), 500, '投票に失敗しました');
});

test('フォローとブロック: 内部エラーは汎用文で返し、検証エラーと正常処理は従来どおり', async (t) => {
  const db = new InMemoryAdapter();
  const u1 = await db.createUser({ name: 'u1' });
  const u2 = await db.createUser({ name: 'u2' });
  const token = await sessionFor(db, u1.id);
  const base = await startApp(t, db);

  const validation = await call(base, 'POST', `/users/${u1.id}/follow`, token, {});
  assert.equal(validation.status, 400);
  assert.equal(validation.body.error, 'Cannot follow yourself');

  const okFollow = await call(base, 'POST', `/users/${u2.id}/follow`, token, {});
  assert.equal(okFollow.status, 200);
  assert.equal(okFollow.body.following, true);

  const origFollow = db.toggleFollow.bind(db);
  db.toggleFollow = async () => { throw new Error(DB_ERROR_MESSAGE); };
  assertMasked(await call(base, 'POST', `/users/${u2.id}/follow`, token, {}), 500, 'フォロー処理に失敗しました');
  db.toggleFollow = origFollow;

  const okBlock = await call(base, 'POST', `/users/${u2.id}/block`, token, {});
  assert.equal(okBlock.status, 200);
  assert.equal(okBlock.body.blocked, true);

  db.toggleBlock = async () => { throw new Error(DB_ERROR_MESSAGE); };
  assertMasked(await call(base, 'POST', `/users/${u2.id}/block`, token, {}), 500, 'ブロック処理に失敗しました');
});

test('DM履歴更新: 内部エラーは汎用文で返し、検証エラーと正常更新は従来どおり', async (t) => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const other = await db.createUser({ name: 'other' });
  const token = await sessionFor(db, host.id);
  const dm = await db.createGroupDm({ hostId: host.id, member: [host.id, other.id], title: 'g' });
  const messages = [
    { id: 'm1', userid: other.id, content: 'hi', type: 'user', time: new Date(1700000000000).toISOString() },
    { id: 'm2', userid: host.id, content: 'yo', type: 'user', time: new Date(1700000001000).toISOString() },
  ];
  await db.updateGroupDm(dm.id, { post: messages });
  const base = await startApp(t, db);

  const validation = await call(base, 'PUT', `/dm/${dm.id}`, token, { post: [messages[1]] });
  assert.equal(validation.status, 403);
  assert.equal(validation.body.error, 'You can only delete your own messages');

  const ok = await call(base, 'PUT', `/dm/${dm.id}`, token, { post: messages });
  assert.equal(ok.status, 200);

  db.getUsersByIds = async () => { throw new Error(DB_ERROR_MESSAGE); };
  db.getUsersBlockListsByIds = async () => { throw new Error(DB_ERROR_MESSAGE); };
  const origGetUserById = db.getUserById.bind(db);
  db.getUserById = async (id) => {
    if (Number(id) === other.id) throw new Error(DB_ERROR_MESSAGE);
    return origGetUserById(id);
  };
  assertMasked(await call(base, 'PUT', `/dm/${dm.id}`, token, { post: messages }), 500, 'DM 更新に失敗しました');
});

test('リポストとピン留め: 内部エラーは汎用文で返し、検証エラーは従来どおり', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const user = await db.createUser({ name: 'user' });
  const token = await sessionFor(db, user.id);
  const post = await db.createPost({ userId: author.id, content: 'p' });
  const base = await startApp(t, db);

  const pinValidation = await call(base, 'POST', `/posts/${post.id}/pin`, token, {});
  assert.equal(pinValidation.status, 400);
  assert.equal(pinValidation.body.error, 'Cannot pin a post you do not own');

  const first = await call(base, 'POST', `/posts/${post.id}/repost`, token, {});
  assert.equal(first.status, 201);
  const repostValidation = await call(base, 'POST', `/posts/${post.id}/repost`, token, {});
  assert.equal(repostValidation.status, 400);
  assert.equal(repostValidation.body.error, 'Already reposted');

  db.repostPost = async () => { throw new Error(DB_ERROR_MESSAGE); };
  const post2 = await db.createPost({ userId: author.id, content: 'p2' });
  assertMasked(await call(base, 'POST', `/posts/${post2.id}/repost`, token, {}), 500, 'リポストに失敗しました');

  db.togglePin = async () => { throw new Error(DB_ERROR_MESSAGE); };
  const own = await db.createPost({ userId: user.id, content: 'own' });
  assertMasked(await call(base, 'POST', `/posts/${own.id}/pin`, token, {}), 500, 'ピン留め処理に失敗しました');
});
