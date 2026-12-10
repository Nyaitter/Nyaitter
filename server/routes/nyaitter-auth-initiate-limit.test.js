'use strict';

// 認証リクエスト作成は未認証で呼べる。保留枠は全体で有限のため、
// 同一接続元からの大量作成で枠を埋めて他者の連携を止められないよう、
// 接続元単位の上限を固定する回帰テスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const nyaitterAuthRouter = require('./nyaitterAuth');

const STORE_FILE = path.resolve(__dirname, '../data/nyaitter-auth-pending.json');
let savedStore = null;
let storeExisted = false;
let server;
let base;

before(async () => {
  storeExisted = fs.existsSync(STORE_FILE);
  if (storeExisted) savedStore = fs.readFileSync(STORE_FILE, 'utf8');
  NyaitterAuthManager.pendingRequests.clear();
  NyaitterAuthManager.pendingCodes.clear();
  try { fs.unlinkSync(STORE_FILE); } catch (_) { /* 無ければ何もしない */ }

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = {};
  app.use('/nyaitter-auth', nyaitterAuthRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  NyaitterAuthManager.pendingRequests.clear();
  NyaitterAuthManager.pendingCodes.clear();
  try { fs.unlinkSync(STORE_FILE); } catch (_) { /* 無ければ何もしない */ }
  if (storeExisted) {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
    fs.writeFileSync(STORE_FILE, savedStore, 'utf8');
  }
});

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
