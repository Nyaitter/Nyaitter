'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const InboxWakeups = require('../services/realtime/InboxWakeups');
const { watch, watchTool } = require('./realtime');

const dmId = '88888888-9999-aaaa-bbbb-cccccccccccc';
const otherId = '77777777-9999-aaaa-bbbb-cccccccccccc';
const room = { kind: 'dm', dmId };
const notices = { kind: 'notifications' };
const fakeDb = { getUnreadNotificationCount: async () => 0 };
function fixture() {
  const realtime = new ConnectionManager();
  return { realtime, req: { user: { id: 7, tokenType: 'bot' }, app: { locals: { realtime } } } };
}
function payload(id) {
  const post = id ? [{ id, content: 'not returned', e2e: { data: 'opaque' } }] : [];
  return { dm: [{ is_accepted: true, id: dmId, post }], members: [{ id: 7 }] };
}

test('snapshot only projects latest visible ID, no DM contents or websocket side effects', async () => {
  assert.equal(watchTool.name, 'nyaitter_watch');
  const { req, realtime } = fixture();
  const result = await watch({
    req, args: { ...room, timeoutMs: 0 },
    read: async query => { assert.deepEqual(query, room); return payload('item-1'); },
  });
  assert.deepEqual(result, { ...room, state: 'snapshot', latestId: 'item-1' });
  assert.equal(realtime.hasActiveConnection(7), false);
  assert.equal(realtime.connectionsByUser.size, 0);
  assert.equal(realtime.lastActivityByUser.size, 0);
});

test('afterId bridges reconnect gaps, including a previously empty room and new notifications', async () => {
  const { req } = fixture();
  const result = await watch({ req, args: { ...room, afterId: null }, read: async () => payload('first') });
  assert.deepEqual(result, { ...room, latestId: 'first', state: 'changed' });
  const latest = await watch({
    req, args: { ...notices, afterId: '79' },
    read: async () => ({ notifications: [{ id: 81, message: 'private' }, { id: 80 }] }),
  });
  assert.deepEqual(latest, { ...notices, latestId: '81', state: 'changed' });
});

test('real ConnectionManager pulse during initial read is retained and re-authorized', async () => {
  const { req, realtime } = fixture();
  let reads = 0;
  const result = await watch({
    req, args: { ...room, timeoutMs: 1000 },
    read: async query => {
      assert.deepEqual(query, room);
      if (++reads === 1) {
        await realtime.publishDmUnreadCount(7, fakeDb, dmId);
        return payload('before');
      }
      return payload('after');
    },
  });
  assert.equal(result.state, 'changed');
  assert.equal(result.latestId, 'after');
  assert.equal(reads, 2);
});

test('other users, channels, and DMs cannot wake a watcher; unchanged receipts are ignored', async () => {
  const { req, realtime } = fixture();
  let id = 'old', reads = 0;
  const waiting = watch({
    req, args: { ...room, timeoutMs: 1000 }, read: async () => { reads++; return payload(id); },
  });
  await realtime.publishDmUnreadCount(6, fakeDb, dmId);
  await realtime.publishDmUnreadCount(7, fakeDb, otherId);
  await realtime.publishNewNotification(7, { id: 'unrelated' }, fakeDb);
  await tick();
  assert.equal(reads, 1);
  await realtime.publishDmUnreadCount(7, fakeDb, dmId);
  await tick();
  assert.equal(reads, 2);
  id = 'new';
  await realtime.publishDmUnreadCount(7, fakeDb, dmId);
  assert.deepEqual(await waiting, { ...room, state: 'changed', latestId: 'new' });
  assert.equal(reads, 3);
});

test('notification wake-up uses authenticated read, not the event payload', async () => {
  const { req, realtime } = fixture();
  let id = 17;
  const waiting = watch({
    req, args: { ...notices, timeoutMs: 1000 },
    read: async query => { assert.deepEqual(query, notices); return { notifications: [{ id }] }; },
  });
  await tick();
  id = 18;
  await realtime.publishNewNotification(7, { id: 19, content: 'ignored' }, fakeDb);
  assert.deepEqual(await waiting, { ...notices, state: 'changed', latestId: '18' });
});

test('expiry rechecks stored state across workers and distinguishes real timeouts', async () => {
  const { req } = fixture();
  let reads = 0;
  const result = await watch({
    req, args: { ...room, timeoutMs: 10 }, read: async () => payload(++reads === 1 ? 'old' : 'new'),
  });
  assert.deepEqual(result, { ...room, state: 'changed', latestId: 'new' });
  const idle = await watch({ req, args: { ...room, timeoutMs: 10 }, read: async () => payload(null) });
  assert.deepEqual(idle, { ...room, state: 'timeout', latestId: null });
});

test('DM gate rejection on re-read propagates and pending invitations disclose no ID', async () => {
  const { req, realtime } = fixture();
  let reads = 0;
  const denied = watch({
    req, args: { ...room, timeoutMs: 1000 },
    read: async () => {
      if (++reads === 1) return payload('old');
      throw new Error('authorization expired');
    },
  });
  await realtime.publishDmUnreadCount(7, fakeDb, dmId);
  await assert.rejects(denied, /authorization expired/);
  const pending = await watch({
    req, args: room,
    read: async () => ({ dm: [{ id: dmId, is_pending: true, post: [{ id: 'hidden' }] }] }),
  });
  assert.deepEqual(pending, { ...room, state: 'invite_pending', latestId: null });
  await assert.rejects(watch({ req, args: room, read: async () => ({}) }), /Invalid DM snapshot/);
});

test('an abort, error or shutdown releases every slot without leaving a stored event', async () => {
  const { req, realtime } = fixture();
  const controller = new AbortController();
  const args = { ...room, timeoutMs: 1000 };
  const read = async () => payload('unchanged');
  const waits = Array.from({ length: 4 }, () => watch({ req, args, read, signal: controller.signal }));
  assert.deepEqual(await watch({ req, args, read }), { ...room, state: 'busy', retryAfterMs: 1000 });
  controller.abort();
  for (const rejected of waits) await assert.rejects(rejected, { name: 'AbortError' });
  await assert.rejects(watch({ req, args, read: async () => { throw new Error('expired'); } }), /expired/);
  const renewed = Array.from({ length: 4 }, () => watch({ req, args, read }));
  realtime.closeAll();
  assert.deepEqual((await Promise.all(renewed)).map(x => x.state), Array(4).fill('timeout'));
});

test('bounded watcher count across principals, independent of websocket presence', async () => {
  const inbox = new InboxWakeups();
  const leases = Array.from({ length: 512 }, (_, id) => inbox.subscribe(id, 'notifications'));
  assert.ok(leases.every(Boolean));
  assert.equal(inbox.subscribe(1000, 'notifications'), null);
  leases[0].close();
  leases[0].close();
  assert.ok(inbox.subscribe(1000, 'notifications'));
  assert.equal(inbox.subscribe(1001, 'notifications'), null);
  inbox.closeAll();
  assert.equal(await leases[1].next(), false);
});

test('invalid arguments and non-Bot requests do not call the authorized read function', async () => {
  const { req } = fixture();
  let count = 0;
  const read = async () => { count++; return payload('item'); };
  for (const args of [null, [], {}, { kind: 'dm' }, { ...room, dmId: '' }, { ...room, timeoutMs: 20001 },
    { ...notices, dmId }, { ...notices, afterId: [] }, { ...notices, ownerId: 10 }, { ...room, timeoutMs: -1 }]) {
    await assert.rejects(watch({ req, args, read }), TypeError);
  }
  req.user.tokenType = 'session';
  await assert.rejects(watch({ req, args: room, read }), /Bot authentication/);
  assert.equal(count, 0);
});


test('authorized DM reads use the real router, preserve unread state and re-check a revoked test Bot', async () => {
  const express = require('express');
  const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
  const BotTokenManager = require('../services/auth/BotTokenManager');
  const { dispatch } = require('./dispatch');
  const { operations } = require('./catalog');
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'test inbox' });
  const writer = await db.createUser({ name: 'test writer' });
  const roomData = await db.createGroupDm({ hostId: owner.id, member: [owner.id, writer.id] });
  const bot = new BotTokenManager({ dbAdapter: db });
  const { token, tokenId } = await bot.createBotToken(owner.id);
  const app = express();
  const realtime = new ConnectionManager();
  app.locals.realtime = realtime;
  app.locals.dbAdapter = db;
  app.use('/dm', require('../routes/dm'));
  const req = {
    user: { id: owner.id, tokenType: 'bot' }, app,
    headers: { host: 'example.test', authorization: 'Bearer ' + token },
    socket: { remoteAddress: '127.0.0.1' },
  };
  const signal = AbortSignal.timeout(2000);
  const op = operations.find(entry => entry.id === 'dm_get');
  const args = { kind: 'dm', dmId: String(roomData.id), timeoutMs: 1000 };
  const read = async ({ dmId }) => dispatch({ req, op, apiPath: path => path, signal,
    args: { params: { dmId }, query: { limit: 1 } } });
  const item = { id: 'in-memory-test-message', type: 'user', userid: writer.id, content: 'private', created_at: new Date().toISOString() };
  await db.appendToGroupDm(roomData.id, item, writer.id);
  const preview = await watch({ req, args: { ...args, afterId: null }, signal, read });
  assert.equal(preview.latestId, item.id);
  assert.equal(preview.state, 'changed');
  assert.equal((await db.getGroupDmWindowMeta(roomData.id)).unread[owner.id], 1);
  const secondRead = async query => {
    const snapshot = await read(query);
    await bot.revokeBotToken(owner.id, tokenId);
    await realtime.publishDmUnreadCount(owner.id, db, roomData.id);
    return snapshot;
  };
  await assert.rejects(watch({ req, args, signal, read: secondRead }),
    err => err.result?.code === 'UNAUTHENTICATED');
});
