'use strict';

// 認証リクエスト作成は未認証で呼べる。保留枠は全体で有限のため、
// 同一接続元からの大量作成で枠を埋めて他者の連携を止められないよう、
// 接続元単位の上限を固定する回帰テスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const { NyaitterAuthManager, resetStore } = require('../services/auth/fixtures/nyaitterAuth');
const nyaitterAuthRouter = require('./nyaitterAuth');

let server;
let base;

before(async () => {
  resetStore();
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = {};
  app.use('/nyaitter-auth', nyaitterAuthRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('同一接続元からの認証リクエスト作成には上限がある', async () => {
  let lastStatus = 0;
  for (let i = 0; i < 61; i += 1) {
    const res = await fetch(`${base}/nyaitter-auth/initiate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_id: `app-${i}`,
        api_token: 'token',
        name: 'App',
        redirect_uri: 'https://example.invalid/callback',
      }),
    });
    lastStatus = res.status;
    await res.text();
  }
  assert.equal(lastStatus, 429);
  assert.ok(NyaitterAuthManager.pendingRequests.size <= 60);
});
