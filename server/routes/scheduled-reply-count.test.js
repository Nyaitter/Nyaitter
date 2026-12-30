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
  t.after(() => workQueue.stop());
  app.use((req, _res, next) => { req._clientIp = db instanceof PostgresAdapter ? '192.0.2.32' : '192.0.2.31'; next(); });
  app.use(express.json());
  app.locals.realtime = realtime;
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
  async function user(name, admin = false) {
    let account = await db.createUser({ name });
    if (admin) {
      if (db instanceof PostgresAdapter) {
        await db.pool.query('UPDATE users SET admin=true WHERE id=$1', [account.id]);
        db._invalidateUserCache(account.id);
      } else db.users.get(account.id).admin = true;
      account = await db.getUserById(account.id);
    }
    return { ...account, token: (await sessions.createSession(account.id, {})).token };
  }
  async function request(path, viewer, body, method = body ? 'POST' : 'GET', expected = 200) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { accept: 'application/json', authorization: 'Bearer ' + viewer.token,
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
    });
    assert.equal(response.status, expected, await response.clone().text());
    return response.json();
  }
  async function queue(viewer, body, method = 'POST', path = '/posts') {
    const queued = await request(path, viewer, body, method, 202);
    return jobs.get(queued.action_id);
  }
  const author = await user('reply parent');
  const actor = await user('reply actor');
  const other = await user('other actor');
  const admin = await user('admin actor', true);
  const root = await queue(author, { content: 'parent' });
  async function check(expected, canonical = true) {
    if (canonical) assert.equal(await db.getReplyCount(root.id), expected, 'published reply row count');
    const metrics = await db.getPostMetricsBatch([root.id], actor.id);
    assert.equal(metrics[0].reply_count, expected, 'adapter cached count');
    assert.equal((await db.getPostById(root.id)).replyCount, expected, 'cached post');
    const detail = await request('/posts/' + root.id, actor);
    assert.equal(detail.post.reply_count, expected, 'public detail');
    const page = await request('/posts/metrics', actor, { post_ids: [root.id] });
    assert.equal(page.metrics[0].reply_count, expected, 'public metrics');
    if (db instanceof PostgresAdapter) {
      const row = (await db.pool.query('SELECT reply_count FROM posts WHERE id=$1', [root.id])).rows[0];
      assert.equal(row.reply_count, expected, 'stored counter');
    }
  }
  const live = await queue(actor, { content: 'published reply', reply_to: root.id });
  const another = await queue(other, { content: 'another reply', reply_to: root.id });
  await check(2);
  const future = '2099-01-01T00:00:00.000Z';
  const cancelled = await queue(actor, { content: 'scheduled cancel', reply_to: root.id, scheduled_at: future });
  const adminCancelled = await queue(other, { content: 'admin cancel', reply_to: root.id, scheduled_at: future });
  // Unpublished rows do not affect the cached count, even on cancellation.
  await check(2, false);
  await assert.rejects(queue(actor, undefined, 'DELETE', '/posts/' + another.id));
  await check(2, false);
  await queue(actor, undefined, 'DELETE', '/posts/' + cancelled.id);
  await check(2, false);
  await assert.rejects(queue(actor, undefined, 'DELETE', '/posts/' + cancelled.id));
  await check(2, false);
  await queue(admin, undefined, 'DELETE', '/posts/admin/' + adminCancelled.id);
  await check(2);
  await assert.rejects(queue(admin, undefined, 'DELETE', '/posts/admin/' + adminCancelled.id));
  await check(2);

  const due = new Date(Date.now() + 1500).toISOString();
  const scheduled = await queue(actor, { content: 'scheduled publish', reply_to: root.id, scheduled_at: due });
  assert.equal(await db.publishScheduledPost(scheduled.id, '2000-01-01T00:00:00Z'), null);
  await check(2);
  await db.auditAndHealPostCounters(root.id);
  if (db instanceof PostgresAdapter) {
    const { recomputeDerivedColumns } = require('../services/DataMigrationSql');
    await recomputeDerivedColumns(db.pool, new Map([['posts', new Set(['reply_count', 'scheduled_at'])]]));
  }
  await check(2);
  const remaining = new Date(due).getTime() - Date.now() + 20;
  if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
  const publisher = startScheduledPostPublisher(db, realtime, { autoStart: false });
  try {
    await publisher.run();
    await check(3);
    await publisher.run();
    await check(3);
  } finally { publisher.stop(); }
  await queue(actor, undefined, 'DELETE', '/posts/' + scheduled.id);
  await check(2);

  // Race the due transition and deletion at the actual adapter. Either row-lock order
  // is valid; the final count always excludes the removed post.
  for (let i = 0; i < 3; i++) {
    const r = await db.createPost({ userId: actor.id, replyTo: root.id, content: 'race', scheduledAt: future });
    const args = [() => db.publishScheduledPost(r.id, future), () => db.deletePost(r.id, actor.id)];
    if (i % 2) args.reverse();
    await Promise.all(args.map(fn => fn()));
    await check(2);
  }
  const deleting = await user('deleted account');
  await db.createPost({ userId: deleting.id, replyTo: root.id, content: 'account published' });
  await db.createPost({ userId: deleting.id, replyTo: root.id, content: 'account unpublished', scheduledAt: future });
  await check(3);
  assert.equal(await db.deleteAccount(deleting.id), false);
  await check(3);
  assert.ok(await db.beginAccountOperation(deleting.id, 'deleting'));
  assert.equal(await db.deleteAccount(deleting.id), true);
  timelineCacheManager.clear();
  await check(2);
  for (let i = 0; i < 2; i++) {
    const racer = await user('account publication race ' + i);
    const scheduledRace = await db.createPost({ userId: racer.id, replyTo: root.id, content: 'account race', scheduledAt: future });
    assert.ok(await db.beginAccountOperation(racer.id, 'deleting'));
    const ops = [() => db.publishScheduledPost(scheduledRace.id, future), () => db.deleteAccount(racer.id)];
    if (i % 2) ops.reverse();
    await Promise.all(ops.map(op => op()));
    timelineCacheManager.clear();
    await check(2);
  }
  await queue(actor, undefined, 'DELETE', '/posts/' + live.id);
  await check(1);
  await queue(admin, undefined, 'DELETE', '/posts/admin/' + another.id);
  await check(0);
}

test('Memory: published reply counters through scheduled cancellation, publication and account deletion', async t => {
  await verify(t, new InMemoryAdapter());
});

const port = Number(process.env.NYAITTER_TEST_PG_PORT);
test('Postgres: published reply counters through scheduled cancellation, publication and account deletion', { skip: !port }, async t => {
  const { Client } = require('pg');
  const root = 'postgres://test@127.0.0.1:' + port + '/';
  const name = 'test_reply_' + crypto.randomBytes(8).toString('hex');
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
