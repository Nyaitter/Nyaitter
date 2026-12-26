'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const sharp = require('sharp');
const config = require('../config');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const groupsRouter = require('./groups');
const connectRouter = require('./connect');
const pollsRouter = require('./polls');
const uploadsRouter = require('./uploads');

async function start(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function sessionHeaders(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
}

test('グループ作成上限の設定値が効き、ロール総量にも上限がある', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/groups', groupsRouter);
  const { server, base } = await start(app);
  t.after(() => server.close());
  const headers = await sessionHeaders(db, owner.id);
  const previousCreated = config.limits.groupMaxCreatedPerUser;
  const previousRoles = config.limits.groupMaxRolesPerGroup;
  config.limits.groupMaxCreatedPerUser = 1;
  config.limits.groupMaxRolesPerGroup = 3;
  t.after(() => {
    config.limits.groupMaxCreatedPerUser = previousCreated;
    config.limits.groupMaxRolesPerGroup = previousRoles;
  });

  const first = await fetch(`${base}/groups`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'one' }),
  });
  assert.equal(first.status, 201, await first.clone().text());
  const group = (await first.json()).group;

  const second = await fetch(`${base}/groups`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'two' }),
  });
  assert.equal(second.status, 409, await second.clone().text());
  await second.arrayBuffer();

  const role1 = await fetch(`${base}/groups/${group.id}/roles`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'extra', permissions: [] }),
  });
  assert.equal(role1.status, 201, await role1.clone().text());
  await role1.arrayBuffer();
  const role2 = await fetch(`${base}/groups/${group.id}/roles`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'extra2', permissions: [] }),
  });
  assert.equal(role2.status, 409, await role2.clone().text());
  await role2.arrayBuffer();
});

test('Connect の招待は参加者記録の総量上限を超えられない', async (t) => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const invitees = [];
  for (let i = 0; i < 3; i += 1) invitees.push(await db.createUser({ name: `invitee${i}` }));
  const instance = await db.createConnectInstance({ hostId: host.id, name: 'inv', type: 'invite' });
  await db.createConnectParticipant({ instanceId: instance.id, userId: host.id, role: 'host' });

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = { sendToUser() {}, sendToUsers() {} };
  app.use('/connect', connectRouter);
  const { server, base } = await start(app);
  t.after(() => server.close());
  const headers = await sessionHeaders(db, host.id);
  const previous = config.limits.connectMaxParticipantsTotal;
  config.limits.connectMaxParticipantsTotal = 3;
  t.after(() => { config.limits.connectMaxParticipantsTotal = previous; });

  const ok = await fetch(`${base}/connect/instances/${instance.id}/invites`, {
    method: 'POST', headers,
    body: JSON.stringify({ user_ids: [invitees[0].id, invitees[1].id] }),
  });
  assert.equal(ok.status, 201, await ok.clone().text());
  await ok.arrayBuffer();

  const over = await fetch(`${base}/connect/instances/${instance.id}/invites`, {
    method: 'POST', headers,
    body: JSON.stringify({ user_ids: [invitees[2].id] }),
  });
  assert.equal(over.status, 409, await over.clone().text());
  await over.arrayBuffer();
  assert.equal(await db.getConnectParticipant(instance.id, invitees[2].id), null);
});

test('投票更新は表示中の接続へIDだけを届け、投票内容を配らない', async (t) => {
  const db = new InMemoryAdapter();
  const origGetPostById = db.getPostById.bind(db);
  db.getPostById = (id) => origGetPostById(Number(id));
  const author = await db.createUser({ name: 'author' });
  const voter = await db.createUser({ name: 'voter' });
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  const poll = await db.createPoll({
    postId: post.id, userId: author.id, title: 'Q', options: ['A', 'B'],
    allowOther: true, showResultsBeforeVoting: false,
  });

  const realtime = new ConnectionManager();
  const viewerSocket = {
    readyState: 1, bufferedAmount: 0, sent: [],
    send(message) { this.sent.push(JSON.parse(message)); }, terminate() {},
  };
  const otherSocket = {
    readyState: 1, bufferedAmount: 0, sent: [],
    send(message) { this.sent.push(JSON.parse(message)); }, terminate() {},
  };
  realtime.register(author.id, viewerSocket);
  realtime.setPostSubscriptions(author.id, viewerSocket, [post.id]);
  realtime.register(9999, otherSocket);

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = realtime;
  app.use('/polls', pollsRouter);
  const { server, base } = await start(app);
  t.after(() => server.close());
  const headers = await sessionHeaders(db, voter.id);

  const res = await fetch(`${base}/polls/${poll.id}/vote`, {
    method: 'POST', headers,
    body: JSON.stringify({ option_ids: [-1], other_text: 'secret choice' }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  await res.arrayBuffer();

  assert.equal(otherSocket.sent.length, 0);
  assert.equal(viewerSocket.sent.length, 1);
  const event = viewerSocket.sent[0];
  assert.equal(event.type, 'poll_updated');
  assert.equal(String(event.poll_id), String(poll.id));
  assert.equal(Number(event.post_id), Number(post.id));
  assert.equal(event.poll, undefined);
  assert.equal(JSON.stringify(event).includes('secret choice'), false);
});

async function pngBuffer(background) {
  return sharp({ create: { width: 64, height: 64, channels: 3, background } }).png().toBuffer();
}

test('ファイル削除と置き換えの後は古いプレビューを返さない', async (t) => {
  uploadsRouter.clearPreviewCache();
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const files = new Map();
  const keyA = `attachments/${owner.id}/a.png`;
  const keyB = `attachments/${owner.id}/b.png`;
  files.set(keyA, await pngBuffer({ r: 200, g: 40, b: 40 }));
  files.set(keyB, await pngBuffer({ r: 200, g: 40, b: 40 }));
  const storage = {
    async read(key) {
      if (!files.has(key)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { buffer: files.get(key), contentType: 'image/png' };
    },
    async delete(key) { files.delete(key); },
    async uploadToId({ file, id }) { files.set(id, file); return { id }; },
  };
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = storage;
  app.use('/uploads', uploadsRouter);
  const { server, base } = await start(app);
  t.after(() => server.close());
  const headers = await sessionHeaders(db, owner.id);
  const previewUrl = (key) => `${base}/uploads/preview?file_id=${encodeURIComponent(key)}`;

  const beforeDelete = await fetch(previewUrl(keyA), { headers });
  assert.equal(beforeDelete.status, 200);
  await beforeDelete.arrayBuffer();
  const deleted = await fetch(`${base}/uploads`, {
    method: 'DELETE', headers, body: JSON.stringify({ fileIds: [keyA] }),
  });
  assert.equal(deleted.status, 200, await deleted.clone().text());
  await deleted.arrayBuffer();
  const afterDelete = await fetch(previewUrl(keyA), { headers });
  assert.equal(afterDelete.status, 404);
  await afterDelete.arrayBuffer();

  const beforeReplace = await fetch(previewUrl(keyB), { headers });
  assert.equal(beforeReplace.status, 200);
  const oldPreview = Buffer.from(await beforeReplace.arrayBuffer());
  const replaced = await fetch(`${base}/uploads/${keyB}`, {
    method: 'PUT',
    headers: { authorization: headers.authorization, 'content-type': 'image/png' },
    body: await pngBuffer({ r: 40, g: 40, b: 220 }),
  });
  assert.equal(replaced.status, 200, await replaced.clone().text());
  await replaced.arrayBuffer();
  const afterReplace = await fetch(previewUrl(keyB), { headers });
  assert.equal(afterReplace.status, 200);
  const newPreview = Buffer.from(await afterReplace.arrayBuffer());
  assert.equal(oldPreview.equals(newPreview), false);
});
