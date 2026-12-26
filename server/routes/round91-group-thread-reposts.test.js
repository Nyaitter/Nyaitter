'use strict';

// 第91ラウンドC: グループ公開範囲の変更で購読を再判定すること、
// 深いスレッドの祖先取得に上限があること、リポスト一覧に表示できない
// リポストをした人を載せないこと。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const groupsRouter = require('./groups');
const postsRouter = require('./posts');

async function startApp(t, db, realtime = null) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  if (realtime) app.locals.realtime = realtime;
  app.use('/groups', groupsRouter);
  app.use('/posts', postsRouter);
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

test('グループを非公開へ変えると投稿購読が再判定される', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const calls = [];
  const realtime = {
    revalidateGroupPostSubscriptions(groupId) { calls.push(groupId); },
    revalidateGroupStreamSubscriptions() {},
  };
  const base = await startApp(t, db, realtime);
  const ownerHeaders = await headers(db, owner.id);
  const createRes = await fetch(`${base}/groups`, {
    method: 'POST', headers: ownerHeaders,
    body: JSON.stringify({ name: 'g', visibility: 'open' }),
  });
  assert.equal(createRes.status, 201);
  const group = (await createRes.json()).group;

  const patchRes = await fetch(`${base}/groups/${group.id}`, {
    method: 'PATCH', headers: ownerHeaders,
    body: JSON.stringify({ visibility: 'private' }),
  });
  assert.equal(patchRes.status, 200);
  assert.deepEqual(calls, [group.id]);
});

test('深いスレッドの祖先は上限までしか返らない', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  let parent = await db.createPost({ userId: author.id, content: 'root' });
  const ids = [parent.id];
  for (let i = 0; i < 80; i += 1) {
    parent = await db.createPost({ userId: author.id, content: `r${i}`, replyTo: parent.id });
    ids.push(parent.id);
  }
  const base = await startApp(t, db);
  const res = await fetch(`${base}/posts/${parent.id}/thread`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ancestors.length, 50);
  // 直近の祖先が残り、古い順に並ぶ。
  assert.deepEqual(body.ancestors.map((p) => p.id), ids.slice(-51, -1));
});

test('リポスト一覧に鍵・ブロック・検索除外のリポストをした人を載せない', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const viewer = await db.createUser({ name: 'viewer' });
  const normal = await db.createUser({ name: 'normal' });
  const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
  const blocker = await db.createUser({ name: 'blocker' });
  db.users.get(blocker.id).block = [viewer.id];
  const shadow = await db.createUser({ name: 'shadow' });
  await db.setUserStatus(shadow.id, { shadow: true });
  const post = await db.createPost({ userId: author.id, content: 'hello' });
  for (const user of [normal, locked, blocker, shadow]) {
    await db.repostPost(user.id, post.id);
  }
  const base = await startApp(t, db);
  const viewerHeaders = await headers(db, viewer.id);
  const res = await fetch(`${base}/posts/${post.id}/reposts`, { headers: viewerHeaders });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.reposts.map((u) => u.id), [normal.id]);

  // ゲストにも鍵・検索除外は載らない。ブロック関係はゲストには無い。
  const guestRes = await fetch(`${base}/posts/${post.id}/reposts`);
  assert.equal(guestRes.status, 200);
  const guestBody = await guestRes.json();
  assert.deepEqual(
    guestBody.reposts.map((u) => u.id).sort((a, b) => a - b),
    [normal.id, blocker.id].sort((a, b) => a - b),
  );
});
