'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const D1Adapter = require('./d1/D1Adapter');

test('設定確認で本番の D1 は HTTPS を要求し、開発では HTTP を許可する', () => {
  const script = path.resolve(__dirname, '../../check-config.js');
  const config = path.join(path.dirname(script), 'config.json');
  const marker = /D1_WORKER_URL_HTTPS_REQUIRED/;
  for (const [mode, protocol, expectedError] of [
    ['production', 'http', true],
    ['production', 'https', false],
    ['development', 'http', false],
  ]) {
    const result = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs');
      const read = fs.readFileSync;
      fs.readFileSync = function(file, ...rest) {
        return file === ${JSON.stringify(config)} ? '{}' : read.call(this, file, ...rest);
      };
      require(${JSON.stringify(script)});
    `], {
      encoding: 'utf8',
      env: {
        ...process.env, NODE_ENV: mode, DB_ADAPTER: 'd1',
        D1_WORKER_URL: `${protocol}://worker.example.test`,
        D1_WORKER_TOKEN: 'fixture-token',
      },
    });
    assert.ifError(result.error);
    assert.match(result.stdout, /\[config-check\] 結果:/);
    assert.equal(marker.test(result.stdout), expectedError);
    assert.doesNotMatch(result.stdout, /D1_WORKER_URL_MISSING_OR_INVALID/);
  }
});

test('D1 のエラーは本文の受信を打ち切り、HTTP ステータスだけを返す', async () => {
  let cancelled = false;
  const adapter = new D1Adapter({
    workerUrl: 'https://worker.example.test',
    fetch: async () => ({
      ok: false, status: 403,
      body: { async cancel() { cancelled = true; } },
      async text() { assert.fail('error body should stay unread'); },
    }),
  });
  await assert.rejects(
    adapter._read('/fixture', { cacheSeconds: 0 }),
    { status: 403, message: 'D1 Worker error: 403' },
  );
  assert.equal(cancelled, true);
});

test('D1 は一時エラーを再試行し、大きな成功応答も従来どおり読み込む', async () => {
  const payload = { snapshot: 'a'.repeat(256 * 1024) };
  let requests = 0;
  const adapter = new D1Adapter({
    workerUrl: 'https://worker.example.test',
    retryAttempts: 1,
    retryBaseDelayMs: 0,
    fetch: async () => ++requests === 1
      ? new Response('worker unavailable', { status: 503 })
      : Response.json(payload),
  });
  assert.deepEqual(await adapter._read('/migration/snapshot', { cacheSeconds: 0 }), payload);
  assert.equal(requests, 2);
});

test('未対応の検索ワーカーを未絞り込み結果にフォールバックさせない', async () => {
  for (const response of [new Response(null,{status:404}), Response.json({ids:[1],has_more:false})]) {
    const calls = [];
    const adapter = new D1Adapter({ workerUrl:'https://worker.example.test', fetch:async (url, init) => {
      calls.push([new URL(url).pathname, init.method]);
      return response;
    }});
    await assert.rejects(adapter.orderedSearchWindow({query:'',liked:true,viewerId:1,limit:10}), {statusCode:503});
    assert.deepEqual(calls,[['/posts/search/window','POST']]);
  }
});

test('an old D1 Worker never runs a global search in place of profile reaction search', async () => {
  const calls = [];
  const adapter = new D1Adapter({ workerUrl:'https://worker.example.test', fetch:async (url, init) => {
    const path = new URL(url).pathname;
    calls.push([path, init.method]);
    return path === '/posts/search/window' ? Response.json({ points:[{id:11,match:true}], more:false })
      : new Response(null,{status:404});
  }});
  const opts = { query:'fixture', viewerId:1, limit:10 };
  await assert.rejects(adapter.orderedSearchWindow({ ...opts, profileReaction:{ownerId:9,section:'likes'} }), {statusCode:503});
  assert.deepEqual(calls,[['/posts/search/profile-reactions/window','POST']]);
  assert.deepEqual(await adapter.orderedSearchWindow(opts), {points:[{id:11,match:true}],more:false});
});


test('profile reaction cursors reject a Worker that responds in the previous ordering', async () => {
  for (const reaction_order of [undefined, 'old-order', 'dated-desc-post-asc-v2']) {
    const adapter = new D1Adapter({workerUrl:'https://worker.example.test',fetch:async(url,init)=>{
      assert.equal(JSON.parse(init.body).profileReaction.order_version,'dated-desc-post-asc-v2');
      return Response.json({points:[{id:99,at:null,match:true}],more:false,...(reaction_order && {reaction_order})});
    }});
    const operation=adapter.orderedSearchWindow({query:'',viewerId:1,limit:10,profileReaction:{ownerId:9,section:'likes'}});
    if (reaction_order==='dated-desc-post-asc-v2') assert.equal((await operation).points[0].id,99);
    else await assert.rejects(operation,{statusCode:503});
  }
});
