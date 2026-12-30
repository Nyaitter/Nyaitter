'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const SessionManager = require('../services/auth/SessionManager');
const timelineCacheManager = require('../utils/TimelineCacheManager');
const { applyUserReactionsToPayload } = require('../utils/UserReactionCache');
const PostActionQueue = require('../services/PostActionQueue');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const { startScheduledPostPublisher } = require('../services/ScheduledPostPublisher');

async function verify(t, db) {
  timelineCacheManager.clear();
  const app = express();
  const jobs = new Map();
  const sessions = new SessionManager({ dbAdapter: db });
  const workQueue = new PostActionQueue();
  const realtime = new ConnectionManager();
  const sockets = new Map();
  let lastActionId;
  t.after(() => workQueue.stop());
  app.locals.realtime = realtime;
  function connect(who, principal = null) {
    const socket = {
      readyState: 1, bufferedAmount: 0, sent: [],
      send(message) { this.sent.push(JSON.parse(message)); }, terminate() {},
    };
    realtime.register(who.id, socket, null, principal);
    if (!principal) sockets.set(who.id, socket);
    return socket;
  }
  const privateEvents = who => sockets.get(who.id).sent.filter(event => event.type === 'post_repost_state');
  function assertAction(who, target, state) {
    const event = privateEvents(who).find(event => event.action_id === lastActionId);
    assert.ok(event, 'queued action completion delivered');
    assert.equal(event.success, true);
    assert.equal(event.post_id, target);
    assert.equal(event.reposted_by_me, state);
  }
  // Disjoint fixture connections keep the two adapters out of the same global rate-limit bucket.
  app.use((req, _res, next) => { req._clientIp = db instanceof PostgresAdapter ? '192.0.2.2' : '192.0.2.1'; next(); });
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.postActionQueue = {
    enqueue(type, execute, policy, meta) {
      let resolve, reject;
      const job = new Promise((res, rej) => { resolve = res; reject = rej; });
      job.catch(() => {});
      const id = workQueue.enqueue(type, async actionId => {
        try {
          const result = await execute(actionId);
          resolve(result);
          return result;
        } catch (error) {
          reject(error);
          throw error;
        }
      }, policy, meta);
      jobs.set(id, job);
      return id;
    },
  };
  app.use('/posts', require('./posts'));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  async function user(name) {
    const account = await db.createUser({ name });
    const who = { ...account, token: (await sessions.createSession(account.id, {})).token };
    connect(who);
    return who;
  }
  async function request(path, viewer, body, method = body ? 'POST' : 'GET', expected = 200) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(viewer ? { authorization: `Bearer ${viewer.token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body && JSON.stringify(body),
    });
    assert.equal(response.status, expected, await response.clone().text());
    return response.json();
  }
  async function queue(viewer, body, method = 'POST', path = '/posts') {
    const queued = await request(path, viewer, body, method, 202);
    lastActionId = queued.action_id;
    return jobs.get(lastActionId);
  }
  const author = await user('source author');
  const viewer = await user('reposter');
  const other = await user('another viewer');
  await db.toggleFollow(viewer.id, author.id);
  const root = await queue(author, { content: 'synthetic original' });
  const privateRoot = await queue(author, { content: 'private original', visibility: 'private' });
  const foreign = await queue(other, { content: 'foreign quote', repost_to: root.id });
  assertAction(other, root.id, true);
  assert.equal(privateEvents(viewer).length, 0, 'foreign repost state stays private');
  const noPostRead = connect(viewer, { tokenType: 'app', scopes: ['dm:read'] });
  for (const who of [author, viewer, other]) realtime.setPostSubscriptions(who.id, sockets.get(who.id), [root.id]);
  const scheduledAt = new Date(Date.now() + 2000).toISOString();
  const scheduled = await queue(viewer, { content: 'scheduled quote', repost_to: root.id, scheduled_at: scheduledAt });
  assert.ok(scheduled.scheduledAt ?? scheduled.scheduled_at);
  assertAction(viewer, root.id, undefined);
  await assert.rejects(queue(viewer, { repost_to: privateRoot.id }));
  const failed = privateEvents(viewer).find(event => event.action_id === lastActionId);
  assert.deepEqual(failed, { type: 'post_repost_state', action_id: lastActionId, success: false, post_id: privateRoot.id });
  assert.ok(!privateEvents(author).some(event => event.action_id === lastActionId), 'not delivered to target owner');
  await assert.rejects(queue(viewer, undefined, 'DELETE', '/posts/' + foreign.id));
  const deleteFailure = privateEvents(viewer).find(event => event.action_id === lastActionId);
  assert.deepEqual(deleteFailure, { type: 'post_repost_state', action_id: lastActionId, success: false });
  let stalePayload;
  async function checkCount(expected) {
    assert.equal(await db.getRepostCount(root.id), expected, 'canonical count');
    const metrics = await db.getPostMetricsBatch([root.id], viewer.id);
    assert.equal(metrics[0].repost_count, expected, 'current cached count');
    const detail = (await request('/posts/' + root.id, viewer)).post;
    assert.equal(detail.repost_count, expected, 'displayed count');
  }
  async function check(who, expected) {
    const detail = (await request('/posts/' + root.id, who)).post;
    assert.equal(detail.reposted_by_me, expected, 'detail');
    const metrics = await request('/posts/metrics', who, { post_ids: [root.id, privateRoot.id] });
    assert.deepEqual(metrics.metrics.map(row => [row.post_id, row.reposted_by_me]), [[root.id, expected]], 'permission-filtered metrics');
    const hydrate = await request('/posts/hydrate', who, { post_ids: [root.id, privateRoot.id] });
    assert.deepEqual(hydrate.posts.map(row => [row.id, row.reposted_by_me]), [[root.id, expected]], 'permission-filtered hydration');
    const adapter = await db.getPostMetricsBatch([root.id], who.id);
    assert.equal(adapter[0].reposted_by_me, expected, 'direct metrics, including warmed cache');
    const reaction = await db.getViewerPostReactions([root.id], who.id);
    assert.equal(Boolean(reaction[0].reposted_by_me), expected, 'direct batch state');
    if (who === viewer) {
      const path = '/posts/page?mode=timeline&tab=following&limit=20';
      for (let i = 0; i < 2; i++) {
        const listing = await request(path, who);
        const listedRoot = listing.posts.find(p => p.id === root.id);
        assert.ok(listedRoot);
        assert.equal(listedRoot.reposted_by_me, expected, 'following listing (including cached page)');
        stalePayload ||= listing;
      }
      const fresh = await applyUserReactionsToPayload(db, stalePayload, viewer.id);
      assert.equal(fresh.posts.find(p => p.id === root.id).reposted_by_me, expected, 'cached payload recomputed');
    }
  }

  await check(viewer, false);
  await check(other, true);
  await checkCount(1);
  const plain = await queue(viewer, { repost_to: root.id });
  assertAction(viewer, root.id, true);
  await check(viewer, true);
  await checkCount(2);
  const cancelled = await queue(viewer, { content: 'scheduled cancelled', repost_to: root.id, scheduled_at: new Date(Date.now() + 3600000).toISOString() });
  await queue(viewer, undefined, 'DELETE', '/posts/' + cancelled.id);
  assertAction(viewer, root.id, true);
  await checkCount(2);
  const previousSocket = sockets.get(viewer.id);
  realtime.unregister(viewer.id, previousSocket);
  const quote = await queue(viewer, { content: 'my quote', repost_to: root.id });
  assert.ok(!previousSocket.sent.some(event => event.action_id === lastActionId), 'disconnected socket does not receive event');
  connect(viewer);
  await check(viewer, true);
  await checkCount(3);
  await db.auditAndHealPostCounters(root.id);
  await checkCount(3);
  await queue(viewer, undefined, 'DELETE', '/posts/' + plain.id);
  assertAction(viewer, root.id, true);
  await check(viewer, true);
  await checkCount(2);
  await queue(viewer, undefined, 'DELETE', '/posts/' + quote.id);
  assertAction(viewer, root.id, false);
  await check(viewer, false);
  await checkCount(1);
  await check(other, true);
  const waitMs = new Date(scheduledAt).getTime() - Date.now() + 10;
  if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
  const publisher = startScheduledPostPublisher(db, realtime, { autoStart: false });
  await publisher.run();
  publisher.stop();
  assert.ok(privateEvents(viewer).some(event => event.post_id === root.id && event.reposted_by_me === true && !event.action_id), 'scheduled publication emits private state');
  await check(viewer, true);
  await checkCount(2);
  await queue(viewer, undefined, 'DELETE', '/posts/' + scheduled.id);
  assertAction(viewer, root.id, false);
  await check(viewer, false);
  await checkCount(1);
  await queue(other, undefined, 'DELETE', '/posts/' + foreign.id);
  await check(other, false);
  assertAction(other, root.id, false);
  await checkCount(0);
  const direct = await request('/posts/' + root.id + '/repost', viewer, {}, 'POST', 201);
  await check(viewer, true);
  await checkCount(1);
  assert.ok(privateEvents(viewer).some(event => event.post_id === root.id && event.reposted_by_me === true && !event.action_id));
  await db.auditAndHealPostCounters(root.id);
  await checkCount(1);
  await queue(viewer, undefined, 'DELETE', '/posts/' + direct.post.id);
  await checkCount(0);
  await check(viewer, false);
  assert.ok(noPostRead.sent.every(event => event.type !== 'post_repost_state'), 'app lacking post read scope receives no state');
  assert.equal(privateEvents(author).length, 0, 'target author receives no actor reaction state');
  for (const who of [author, other]) {
    assert.ok(sockets.get(who.id).sent.filter(e => e.type === 'post_metrics').every(e => !('reposted_by_me' in e)), 'public metrics cannot disclose personal state');
  }
  const guest = await db.getPostMetricsBatch([root.id], null);
  assert.equal(guest[0].reposted_by_me, false);
}

test('Memory: queued repost/quote, scheduled publication and deletion reflect viewer state', async t => {
  await verify(t, new InMemoryAdapter());
});

const port = Number(process.env.NYAITTER_TEST_PG_PORT);
test('Postgres: queued repost/quote, scheduled publication and deletion reflect viewer state', { skip: !port }, async t => {
  const { Client } = require('pg');
  const root = 'postgres://test@127.0.0.1:' + port + '/';
  const name = 'test_repost_' + crypto.randomBytes(8).toString('hex');
  const admin = new Client({ connectionString: root + 'postgres' });
  await admin.connect();
  await admin.query('CREATE DATABASE ' + name);
  const db = new PostgresAdapter({ connectionString: root + name });
  t.after(async () => {
    db.attachmentCleanup.stop();
    await db.disconnect();
    try { await admin.query('DROP DATABASE ' + name); } finally { await admin.end(); }
  });
  execFileSync(process.execPath, [require.resolve('../migrations/migrate')], {
    env: { ...process.env, DB_ADAPTER: 'postgres', DATABASE_URL: root + name }, stdio: 'pipe',
  });
  await db.connect();
  await verify(t, db);
});
