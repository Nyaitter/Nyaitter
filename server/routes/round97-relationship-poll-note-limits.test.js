'use strict';

// 第97ラウンド: フォロー／ブロック／ミュート／投票／グループ参加／
// ノート作成／ノート評価に専用レート制限がかかることの回帰テスト。
// 制限がないと、切り替え操作の連打で書き込み・キャッシュ無効化・
// 購読再検証がそのまま走る。

process.env.NOTE_EVALUATION_HMAC_SECRET = 'test-secret-that-is-long-enough-123456';

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { createGroupWithDefaultRoles } = require('../services/GroupService');
const usersRouter = require('./users');
const pollsRouter = require('./polls');
const groupsRouter = require('./groups');
const notesRouter = require('./notes');

let server;
let base;
let db;
let headers;
let actor;
let target;
let poster;
let poll;
let group;

before(async () => {
  db = new InMemoryAdapter();
  // InMemory は投稿IDを数値キーで持つが、整形済み投票の post_id は文字列に
  // なるため、投票経路の閲覧判定だけ数値へそろえる。
  const getPostById = db.getPostById.bind(db);
  db.getPostById = (id) => getPostById(Number(id) || id);
  actor = await db.createUser({ scid: 'r97-actor', name: 'Actor', auth_provider: 'scratch' });
  target = await db.createUser({ scid: 'r97-target', name: 'Target', auth_provider: 'scratch' });
  poster = await db.createUser({ scid: 'r97-poster', name: 'Poster', auth_provider: 'scratch' });
  const post = await db.createPost({ userId: poster.id, content: 'poll post' });
  poll = await db.createPoll({ postId: post.id, userId: poster.id, title: 'q', options: ['a', 'b'] });
  group = await createGroupWithDefaultRoles(db, { ownerId: poster.id, name: 'g97', visibility: 'open' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(actor.id, {});
  headers = { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  app.use('/polls', pollsRouter);
  app.use('/groups', groupsRouter);
  app.use('/', notesRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function hammer(label, build, { attempts = 40 } = {}) {
  let succeeded = 0;
  let limitedAt = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const { path, body } = await build(attempt);
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 200 || res.status === 201 || res.status === 202) {
      succeeded += 1;
      continue;
    }
    if (res.status === 429) {
      limitedAt = attempt;
      break;
    }
    assert.fail(`${label} の想定外の応答: ${res.status} ${await res.text()}`);
  }
  return { succeeded, limitedAt };
}

test('フォローは16回／分で制限される', async () => {
  const { succeeded, limitedAt } = await hammer('follow', () => ({
    path: `/users/${target.id}/follow`,
  }));
  assert.equal(succeeded, 16);
  assert.equal(limitedAt, 17);
});

test('ブロックは16回／分で制限される', async () => {
  const { succeeded, limitedAt } = await hammer('block', () => ({
    path: `/users/${target.id}/block`,
  }));
  assert.equal(succeeded, 16);
  assert.equal(limitedAt, 17);
});

test('ミュートは16回／分で制限される', async () => {
  const { succeeded, limitedAt } = await hammer('mute', () => ({
    path: `/users/${target.id}/mute`,
  }));
  assert.equal(succeeded, 16);
  assert.equal(limitedAt, 17);
});

test('投票は24回／分で制限される', async () => {
  const { succeeded, limitedAt } = await hammer('vote', () => ({
    path: `/polls/${poll.id}/vote`,
    body: { option_ids: [1] },
  }));
  assert.equal(succeeded, 24);
  assert.equal(limitedAt, 25);
});

test('グループ参加は16回／分で制限される', async () => {
  const { succeeded, limitedAt } = await hammer('group-join', () => ({
    path: `/groups/${group.id}/join`,
  }));
  assert.equal(succeeded, 16);
  assert.equal(limitedAt, 17);
});

test('ノート作成は16回／分で制限される', async () => {
  const { succeeded, limitedAt } = await hammer('note-create', async () => {
    const post = await db.createPost({ userId: poster.id, content: 'note target' });
    return { path: `/posts/${post.id}/notes`, body: { content: 'n' } };
  });
  assert.equal(succeeded, 16);
  assert.equal(limitedAt, 17);
});

test('ノート評価は24回／分で制限される', async () => {
  const { succeeded, limitedAt } = await hammer('note-rate', async () => {
    const post = await db.createPost({ userId: poster.id, content: 'rate target' });
    const note = await db.createNote({ postId: post.id, userId: target.id, content: 'n', status: 'public' });
    return { path: `/notes/${note.id}/ratings`, body: { helpful: true } };
  });
  assert.equal(succeeded, 24);
  assert.equal(limitedAt, 25);
});
