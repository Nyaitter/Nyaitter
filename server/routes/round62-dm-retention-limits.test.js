'use strict';

// DM窓・送信は履歴全件の著者ID列を読まず、候補著者の件数だけで判定する。
// キーコード証明の記録はセッションが消えたら保持掃除で消える。
// 通知の絞り込みIDも一括系と同じ上限を持つ。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const dmRouter = require('./dm');
const notificationsRouter = require('./notifications');

config.dm.e2eEnabled = false;

async function setup() {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ scid: 'r62_viewer', name: 'Viewer', auth_provider: 'scratch' });
  const member = await db.createUser({ scid: 'r62_member', name: 'Member', auth_provider: 'scratch' });
  const muted = await db.createUser({ scid: 'r62_muted', name: 'Muted', auth_provider: 'scratch' });
  const blocked = await db.createUser({ scid: 'r62_blocked', name: 'Blocked', auth_provider: 'scratch' });
  await db.toggleMute(viewer.id, muted.id);
  await db.toggleBlock(viewer.id, blocked.id);

  const dm = await db.createGroupDm({ hostId: viewer.id, member: [viewer.id, member.id], title: 'g' });
  const messages = [];
  let seq = 0;
  const push = (uid, content) => messages.push({
    id: `r62m${++seq}`, userid: uid, content, type: 'user',
    time: new Date(1700000000000 + seq * 1000).toISOString(),
  });
  for (let i = 0; i < 50; i += 1) push(member.id, `member ${i}`);
  push(muted.id, 'muted 1');
  push(muted.id, 'muted 2');
  push(blocked.id, 'blocked 1');
  push(viewer.id, 'viewer 1');
  await db.updateGroupDm(dm.id, { post: messages });

  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/dm', dmRouter);
  app.use('/notifications', notificationsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { db, viewer, member, muted, blocked, dm, server, call, messages };
}

test('DM窓取得は全履歴の著者ID列を読まずにミュート・ブロック著者を隠す', async (t) => {
  const { db, dm, server, call } = await setup();
  t.after(() => server.close());
  let authorIdCalls = 0;
  const original = db.getGroupDmAuthorIds.bind(db);
  db.getGroupDmAuthorIds = async (...args) => { authorIdCalls += 1; return original(...args); };

  const res = await call('GET', `/dm/${dm.id}?limit=100`);
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 200));
  const record = res.body.dm[0];
  assert.equal(record.post.length, 51);
  assert.ok(!record.post.some((m) => m.content.startsWith('muted')));
  assert.ok(!record.post.some((m) => m.content.startsWith('blocked')));
  assert.equal(record.message_count, 51);
  assert.equal(authorIdCalls, 0);

  // 途中までの窓でも表示可能件数が合う。
  const before = await call('GET', `/dm/${dm.id}?limit=2&before=${record.post[record.post.length - 1].id}`);
  assert.equal(before.status, 200, JSON.stringify(before.body).slice(0, 200));
  assert.equal(before.body.dm[0].post.length, 2);
  assert.equal(before.body.dm[0].has_more_messages, true);
  assert.equal(authorIdCalls, 0);
});

test('DM送信は全履歴の著者ID列を読まず、ブロック著者への返信を弾く', async (t) => {
  const { db, dm, server, call, messages } = await setup();
  t.after(() => server.close());
  let authorIdCalls = 0;
  const original = db.getGroupDmAuthorIds.bind(db);
  db.getGroupDmAuthorIds = async (...args) => { authorIdCalls += 1; return original(...args); };

  const blockedMessage = messages.find((m) => m.content === 'blocked 1');
  const reply = await call('POST', `/dm/${dm.id}/messages`, {
    message: { content: 'reply', reply_to: blockedMessage.id },
  });
  assert.equal(reply.status, 400, JSON.stringify(reply.body).slice(0, 200));

  const sent = await call('POST', `/dm/${dm.id}/messages`, {
    message: { content: 'hello' },
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body).slice(0, 200));
  assert.equal(authorIdCalls, 0);
});

test('キーコード証明の記録は消えたセッションと消えた利用者の分だけ掃除される', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ scid: 'r62_state', name: 'State', auth_provider: 'scratch' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const liveHash = SessionManager.hashToken(session.token);
  const record = { failures: 0, locked: false, pending_verifier: null, pending_expires_at: null, proved_version: 1 };
  db.dmE2ESessionState.set(`${user.id}:${liveHash}`, { ...record });
  db.dmE2ESessionState.set(`${user.id}:dead-session-hash`, { ...record });
  db.dmE2ESessionState.set(`${user.id}:`, { ...record, locked: true });
  db.dmE2ESessionState.set('999999:', { ...record });
  db.dmE2ESessionState.set('999999:dead-session-hash', { ...record });

  const counts = await db.deleteExpiredRetentionRows({ expiredBefore: new Date().toISOString() });
  assert.equal(counts.dmE2eSessionStates, 3);
  assert.ok(db.dmE2ESessionState.has(`${user.id}:${liveHash}`));
  assert.ok(db.dmE2ESessionState.has(`${user.id}:`));
  assert.equal(db.dmE2ESessionState.size, 2);
});

test('通知の from_user_ids は上限を超えたら拒否される', async (t) => {
  const { server, call } = await setup();
  t.after(() => server.close());
  const tooMany = Array.from({ length: 1001 }, (_, i) => i + 1).join(',');
  assert.equal((await call('GET', `/notifications/?from_user_ids=${tooMany}`)).status, 400);
  assert.equal((await call('GET', '/notifications/?from_user_ids=1,2')).status, 200);
});
