'use strict';

// 第94ラウンドC: 添付オブジェクトの素通し保存、DM履歴編集での
// 時刻・余分な項目の書き換え、投票期限の不正値、DM作成の重複、
// グループロールの並び順の無限大。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const { processCreatePostAction, processEditPostAction } = require('../services/PostActionProcessor');
const dmRouter = require('./dm');
const groupsRouter = require('./groups');

config.dm.e2eEnabled = false;

async function startApp(t, db, mount, locals = {}) {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.locals.dbAdapter = db;
  Object.assign(app.locals, locals);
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

function fakeStorage(userId, uploads) {
  return {
    upload: async (params) => {
      uploads.push(params);
      return { id: `attachments/${userId}/up-${uploads.length}.txt` };
    },
    deleteMany: async () => {},
  };
}

test('ポスト編集の本文データ付き添付はストレージへ保存され余分な項目が残らない', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'u' });
  const post = await db.createPost({ userId: user.id, content: 'hi', attachments: null });
  const uploads = [];
  const context = {
    db,
    storage: fakeStorage(user.id, uploads),
    realtime: null,
    authRequest: { user: { id: user.id, tokenType: 'session' }, headers: {} },
  };
  const big = Buffer.alloc(100000, 65).toString('base64');
  await processEditPostAction(context, {
    postId: post.id,
    userId: user.id,
    content: 'edited',
    attachments: [{
      id: 'a1',
      data: big,
      fileName: 'x.txt',
      contentType: 'text/plain',
      evil: 'y'.repeat(50000),
    }, {
      id: 'a2',
      key: `attachments/${user.id}/photo.webp`,
      type: 'evil-type',
      name: 'n'.repeat(10000),
      width: 999999999,
      height: 10,
      evil: 'z'.repeat(50000),
    }],
  });
  const after = await db.getPostById(post.id);
  assert.equal(uploads.length, 1);
  assert.equal(after.attachments[0].key, `attachments/${user.id}/up-1.txt`);
  assert.equal(after.attachments[0].data, undefined);
  assert.equal(after.attachments[0].evil, undefined);
  assert.equal(after.attachments[1].type, 'file');
  assert.equal(after.attachments[1].name.length, 255);
  assert.equal(after.attachments[1].width, undefined);
  assert.equal(after.attachments[1].evil, undefined);
  assert.ok(JSON.stringify(after.attachments).length < 1000);
});

test('投票の期限が不正な作成と編集は受け付けない', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'u' });
  const post = await db.createPost({ userId: user.id, content: 'hi', attachments: null });
  const context = {
    db,
    storage: fakeStorage(user.id, []),
    realtime: null,
    authRequest: { user: { id: user.id, tokenType: 'session' }, headers: {} },
  };
  const poll = { id: 'p1', type: 'poll', title: 't', options: ['a', 'b'], expires_at: 'not-a-date' };
  await assert.rejects(
    processCreatePostAction(context, { content: 'poll', attachments: [poll] }),
    /Invalid poll expiration/,
  );
  await assert.rejects(
    processEditPostAction(context, {
      postId: post.id, userId: user.id, content: 'edited', attachments: [poll],
    }),
    /Invalid poll expiration/,
  );
});

test('DM送信の本文データ付き添付はストレージへ保存され余分な項目が残らない', async (t) => {
  const db = new InMemoryAdapter();
  const a = await db.createUser({ name: 'a' });
  const b = await db.createUser({ name: 'b' });
  const dm = await db.createGroupDm({
    hostId: a.id, member: [a.id, b.id], accepted: [a.id, b.id], title: '',
  });
  const uploads = [];
  const base = await startApp(t, db, (app) => app.use('/dm', dmRouter), {
    storageAdapter: fakeStorage(a.id, uploads),
  });
  const auth = await headers(db, a.id);
  const big = Buffer.alloc(100000, 66).toString('base64');
  const res = await fetch(`${base}/dm/${dm.id}/messages`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      message: {
        content: 'hi',
        attachments: [{ data: big, fileName: 'x.txt', contentType: 'text/plain', evil: 'z'.repeat(50000) }],
      },
    }),
  });
  assert.equal(res.status, 201);
  const after = await db.getGroupDm(dm.id);
  const last = after.post[after.post.length - 1];
  assert.equal(uploads.length, 1);
  assert.deepEqual(Object.keys(last.attachments[0]).sort(), ['id', 'name', 'type']);
  assert.ok(JSON.stringify(last).length < 1000);
});

test('DM履歴編集で時刻と余分な項目を書き換えられない', async (t) => {
  const db = new InMemoryAdapter();
  const a = await db.createUser({ name: 'a' });
  const b = await db.createUser({ name: 'b' });
  const dm = await db.createGroupDm({
    hostId: a.id, member: [a.id, b.id], accepted: [a.id, b.id], title: '',
  });
  const base = await startApp(t, db, (app) => app.use('/dm', dmRouter), {
    storageAdapter: fakeStorage(a.id, []),
  });
  const auth = await headers(db, a.id);
  const send = await fetch(`${base}/dm/${dm.id}/messages`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ message: { content: 'hi' } }),
  });
  assert.equal(send.status, 201);
  const full = await db.getGroupDm(dm.id);
  const mine = full.post.find((message) => Number(message.userid) === Number(a.id) && message.type === 'user');
  const requested = full.post.map((message) => (message.id === mine.id
    ? { ...message, content: 'edited', created_at: '2000-01-01T00:00:00.000Z', evil: 'q'.repeat(50000) }
    : message));
  const res = await fetch(`${base}/dm/${dm.id}`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ post: requested, state_version: String(full.state_version) }),
  });
  assert.equal(res.status, 200);
  const after = await db.getGroupDm(dm.id);
  const edited = after.post.find((message) => message.id === mine.id);
  assert.equal(edited.content, 'edited');
  assert.equal(edited.created_at, mine.created_at);
  assert.equal(edited.evil, undefined);
});

test('DM作成で表記の違う同じ相手が重複しない', async (t) => {
  const db = new InMemoryAdapter();
  const a = await db.createUser({ name: 'a' });
  const b = await db.createUser({ name: 'b' });
  const base = await startApp(t, db, (app) => app.use('/dm', dmRouter), {
    storageAdapter: fakeStorage(a.id, []),
  });
  const auth = await headers(db, a.id);
  const res = await fetch(`${base}/dm`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ member: [b.id, String(b.id)] }),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  const after = await db.getGroupDm(body.dm.id);
  assert.deepEqual([...after.member].sort((x, y) => x - y), [a.id, b.id].sort((x, y) => x - y));
});

test('グループロールの並び順に無限大を保存できない', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'u' });
  const base = await startApp(t, db, (app) => app.use('/groups', groupsRouter));
  const auth = await headers(db, user.id);
  const groupRes = await fetch(`${base}/groups`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: 'g' }),
  });
  assert.equal(groupRes.status, 201);
  const group = (await groupRes.json()).group || (await db.getGroupsForUser?.(user.id))?.[0];
  const groupId = group.id;
  const roleRes = await fetch(`${base}/groups/${groupId}/roles`, {
    method: 'POST',
    headers: auth,
    body: '{"name":"r","permissions":[],"sort_order":1e999}',
  });
  assert.equal(roleRes.status, 201);
  const role = (await roleRes.json()).role;
  assert.ok(Number.isFinite(role.sort_order));
  const patchRes = await fetch(`${base}/groups/${groupId}/roles/${role.id}`, {
    method: 'PATCH',
    headers: auth,
    body: '{"sort_order":-1e999}',
  });
  assert.equal(patchRes.status, 200);
  assert.ok(Number.isFinite((await patchRes.json()).role.sort_order));
});
