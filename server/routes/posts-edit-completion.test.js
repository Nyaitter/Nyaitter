'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const postsRouter = require('./posts');

async function setup(t) {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const reader = await db.createUser({ name: 'reader' });
  const post = await db.createPost({ userId: owner.id, content: 'before' });
  let run;
  let queued;
  const accepted = new Promise(resolve => { queued = resolve; });
  const queue = {
    enqueue(type, fn) {
      assert.equal(type, 'edit');
      run = fn;
      queued();
      return 'edit-test';
    },
  };
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.postActionQueue = queue;
  const published = [];
  app.locals.realtime = { publishPostUpdated(...args) { published.push(args); } };
  app.use('/posts', postsRouter);
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const token = async actor => (await new SessionManager({ dbAdapter: db }).createSession(actor.id, {})).token;
  const put = async ({ wait = true, actor = owner, signal, editRequestId } = {}) => fetch(
    `http://127.0.0.1:${server.address().port}/posts/${post.id}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${await token(actor)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ content: '  after  ', mask: true, mask_reason: '原因', lock: true, edit_request_id: editRequestId,
        ...(wait ? { wait_for_save: true } : {}) }),
      signal,
    },
  );
  return { db, owner, reader, post, put, accepted, published, run: () => run() };
}

test('opt-in edit waits for one queued write, then returns only saved fields', async t => {
  const c = await setup(t);
  let delivered = false;
  const response = c.put().then(r => { delivered = true; return r; });
  await c.accepted;
  assert.equal(delivered, false);
  assert.equal((await c.db.getPostById(c.post.id)).content, 'before');
  await c.run();
  const result = await response;
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'private, no-store');
  const data = await result.json();
  assert.equal(data.success, true);
  assert.equal(data.queued, false);
  assert.equal(data.action_id, 'edit-test');
  assert.equal(data.post.id, c.post.id);
  assert.equal(data.post.content, 'after');
  assert.equal(data.post.mask, true);
  assert.equal(data.post.mask_reason, '原因');
  assert.equal(data.post.lock, true);
  assert.deepEqual(data.post.attachments, []);
  assert.equal(Object.hasOwn(data.post, 'author'), false);
  assert.equal((await c.db.getPostById(c.post.id)).content, 'after');
});

test('legacy caller still receives only its immediate 202 acknowledgment', async t => {
  const c = await setup(t);
  const result = await c.put({ wait: false });
  assert.equal(result.status, 202);
  assert.deepEqual(await result.json(), { success: true, queued: true, action_id: 'edit-test' });
  assert.equal((await c.db.getPostById(c.post.id)).content, 'before');
  await c.run();
  assert.equal((await c.db.getPostById(c.post.id)).content, 'after');
});

test('a queued storage error is a sanitized failure, not a saved post', async t => {
  const c = await setup(t);
  const response = c.put();
  await c.accepted;
  c.db.updatePost = async () => { throw new Error('private storage detail'); };
  await assert.rejects(c.run(), /private storage detail/);
  const result = await response;
  assert.equal(result.status, 500);
  assert.deepEqual(await result.json(), { error: '投稿を更新できませんでした' });
  assert.equal((await c.db.getPostById(c.post.id)).content, 'before');
});

test('a closed HTTP connection does not cancel or duplicate the accepted edit', async t => {
  const c = await setup(t);
  const controller = new AbortController();
  const response = c.put({ signal: controller.signal });
  await c.accepted;
  controller.abort();
  await assert.rejects(response, { name: 'AbortError' });
  await c.run();
  assert.equal((await c.db.getPostById(c.post.id)).content, 'after');
});

test('an edit still queued after the deadline returns 202 with no uncommitted post', async t => {
  const c = await setup(t);
  const originalSetTimeout = global.setTimeout;
  t.mock.method(global, 'setTimeout', (callback, ms, ...args) =>
    originalSetTimeout(callback, ms === 8000 ? 35 : ms, ...args));
  const result = await c.put();
  assert.equal(result.status, 202);
  assert.deepEqual(await result.json(), { success: true, queued: true, action_id: 'edit-test' });
  assert.equal((await c.db.getPostById(c.post.id)).content, 'before');
  await c.run();
  assert.equal((await c.db.getPostById(c.post.id)).content, 'after');
});

test('an absent write result is not reported as the original post being saved', async t => {
  const c = await setup(t);
  const response = c.put();
  await c.accepted;
  c.db.updatePost = async () => null;
  await assert.rejects(c.run(), { statusCode: 404 });
  const result = await response;
  assert.equal(result.status, 404);
  assert.equal(Object.hasOwn(await result.json(), 'post'), false);
});

test('a post-commit reputation synchronization failure does not undo the confirmed write', async t => {
  const c = await setup(t);
  const response = c.put();
  await c.accepted;
  c.db.replaceReputationEvents = async () => { throw new Error('test downstream error'); };
  await c.run();
  const result = await response;
  assert.equal(result.status, 200);
  assert.equal((await result.json()).post.content, 'after');
  assert.equal((await c.db.getPostById(c.post.id)).content, 'after');
});

test('only valid opt-in request IDs are forwarded to the committed edit notification', async t => {
  for (const [wait, editRequestId, expected] of [
    [true, '72a08879-51c3-4800-89ab-031555780123', true],
    [false, '72a08879-51c3-4800-89ab-031555780123', false],
    [true, 'not-an-edit-id', false],
  ]) {
    const c = await setup(t);
    const response = c.put({ wait, editRequestId });
    await c.accepted;
    assert.deepEqual(c.published, []);
    await c.run();
    assert.equal((await response).status, wait ? 200 : 202);
    assert.deepEqual(c.published, [[c.post.id, ...(expected ? [{ userId: c.owner.id, editRequestId }] : [])]]);
  }
});
