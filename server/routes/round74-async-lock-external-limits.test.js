'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const api = require('../utils/ApiRegistry');
const { createKeyedLock } = require('../utils/keyedLock');
const { fetchPublicJson } = require('../utils/publicFetch');
const { getUrlCard, fetchResource, clearUrlCardCache } = require('../services/UrlCardService');
const { EmbeddedMailServer } = require('../services/mail/EmbeddedMailServer');

async function withServer(app, run) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.on('listening', resolve));
  try {
    return await run(server.address().port);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function getJson(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}${path}`, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.setTimeout(2000, () => req.destroy(new Error('response timed out')));
    req.on('error', reject);
  });
}

test('非同期ハンドラの例外は無応答にならずエラーハンドラへ渡る', async () => {
  const router = api.createRouter({ tag: 'round74', basePath: '/round74' });
  router.get({ path: '/boom', summary: '例外の確認', auth: 'none' }, async () => {
    throw new Error('db down');
  });
  const app = express();
  app.use('/round74', router);
  app.use((err, req, res, next) => res.status(500).json({ error: 'handled' }));
  await withServer(app, async (port) => {
    const result = await getJson(port, '/round74/boom');
    assert.equal(result.status, 500);
    assert.match(result.body, /handled/);
  });
});

test('Hub の取得失敗も無応答にならない', async () => {
  const app = express();
  app.locals.dbAdapter = { getHubEmojiSets: async () => { throw new Error('db down'); } };
  app.use('/hub', require('./hub'));
  app.use((err, req, res, next) => res.status(500).json({ error: 'handled' }));
  await withServer(app, async (port) => {
    const result = await getJson(port, '/hub/emoji-sets');
    assert.equal(result.status, 500);
  });
});

test('キー単位の直列化は待ち行列の上限を超えた要求を待たせない', async () => {
  const run = createKeyedLock({ maxWaitersPerKey: 3, maxKeys: 2, maxWaiters: 4 });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const jobs = [
    run('a', () => gate),
    run('a', async () => 'a2'),
    run('a', async () => 'a3'),
  ];
  await assert.rejects(run('a', async () => 'overflow'), (error) => {
    assert.equal(error.statusCode, 503);
    assert.equal(error.code, 'KEYED_LOCK_BUSY');
    return true;
  });
  const other = run('b', async () => 'b1');
  await assert.rejects(run('c', async () => 'c1'), (error) => error.code === 'KEYED_LOCK_BUSY');
  release();
  assert.deepEqual(await Promise.all(jobs), [undefined, 'a2', 'a3']);
  assert.equal(await other, 'b1');
  assert.equal(await run('a', async () => 'again'), 'again');
});

test('直列化した処理の失敗で後続が止まらない', async () => {
  const run = createKeyedLock();
  await assert.rejects(run('k', async () => { throw new Error('failed'); }), /failed/);
  assert.equal(await run('k', async () => 'ok'), 'ok');
});

test('URLカードの同時取得は上限を超えて積み上がらない', async () => {
  clearUrlCardCache();
  let calls = 0;
  const db = { getPostById: () => { calls += 1; return new Promise(() => {}); } };
  const jobs = [];
  for (let id = 1; id <= 300; id += 1) {
    jobs.push(getUrlCard(`https://example.invalid/#post/${id}`, { db, currentUserId: null }));
  }
  jobs.forEach((job) => job.catch(() => {}));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 256);
  assert.equal(await jobs[299], null);
  clearUrlCardCache();
});

function dripHttpsRequest(headers) {
  return (options, callback) => {
    const req = new EventEmitter();
    let interval = null;
    req.write = () => {};
    req.setTimeout = () => {};
    req.destroy = (error) => {
      clearInterval(interval);
      if (error) req.emit('error', error);
    };
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = headers;
      res.resume = () => {};
      res.destroy = () => clearInterval(interval);
      callback(res);
      interval = setInterval(() => res.emit('data', Buffer.from('x')), 30);
    };
    return req;
  };
}

test('公開JSON取得は少しずつ送る相手でも期限で打ち切る', async () => {
  const original = https.request;
  https.request = dripHttpsRequest({});
  const startedAt = Date.now();
  try {
    await assert.rejects(
      fetchPublicJson('https://93.184.216.34/x', { timeoutMs: 150 }),
      (error) => error.code === 'remote_server_unreachable',
    );
  } finally {
    https.request = original;
  }
  assert.ok(Date.now() - startedAt < 1000, '期限を大きく超えて待たないこと');
});

test('URLカード取得は少しずつ送る相手でも期限で打ち切る', async () => {
  const original = https.request;
  https.request = dripHttpsRequest({ 'content-type': 'text/html' });
  const startedAt = Date.now();
  try {
    await assert.rejects(
      fetchResource(new URL('https://93.184.216.34/x'), {
        type: 'html',
        maxBytes: 128 * 1024,
        deadlineAt: Date.now() + 150,
      }),
      /timed out/,
    );
  } finally {
    https.request = original;
  }
  assert.ok(Date.now() - startedAt < 1000, '期限を大きく超えて待たないこと');
});

test('SMTP送信は少しずつ送る相手でも期限で打ち切る', async () => {
  const server = net.createServer((socket) => {
    const interval = setInterval(() => socket.write('2'), 30);
    socket.on('close', () => clearInterval(interval));
    socket.on('error', () => clearInterval(interval));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const mail = new EmbeddedMailServer({ smtpTransactionTimeoutMs: 150 });
  const startedAt = Date.now();
  try {
    await assert.rejects(
      mail._sendSmtpTransaction('127.0.0.1', server.address().port, {
        to: 'a@example.invalid',
        from: 'b@example.invalid',
        subject: 'x',
        text: 'x',
      }),
      /timed out/,
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  assert.ok(Date.now() - startedAt < 1000, '期限を大きく超えて待たないこと');
});
