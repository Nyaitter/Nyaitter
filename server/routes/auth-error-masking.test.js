'use strict';

// 認証まわりで内部エラーが起きたときに、内部のエラーメッセージが
// 応答へ露出することへの回帰テスト。ステータスを持つエラーは
// 利用者向けに用意されたものとして、従来どおり内容を返す。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { NyaitterAuthManager } = require('../services/auth/fixtures/nyaitterAuth');
const authRouter = require('./auth');
const nyaitterAuthRouter = require('./nyaitterAuth');

const DB_ERROR = 'duplicate key value violates unique constraint "user_auth_providers_user_id_provider_key"';
const PATH_ERROR = 'ENOENT: no such file or directory, open \'/srv/nyaitter/data/sessions.json\'';

let server;
let base;
let db;
let sessionToken;
let userId;

before(async () => {
  db = new InMemoryAdapter();
  const user = await db.createUser({ scid: 'masking_user', name: 'Masking' });
  userId = user.id;
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  sessionToken = session.token;

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/auth', authRouter);
  app.use('/nyaitter-auth', nyaitterAuthRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function call(method, path, token, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test('auth: 連携済み認証方式の取得で内部エラーが起きても汎用メッセージだけを返す', async () => {
  const original = db.getUserAuthProviders;
  db.getUserAuthProviders = async () => { throw new Error(DB_ERROR); };
  try {
    const res = await call('GET', '/auth/linked-providers', sessionToken);
    assert.equal(res.status, 500);
    assert.equal(res.data.error, '連携済み認証方式の取得に失敗しました。');
    assert.ok(!JSON.stringify(res.data).includes('unique constraint'));
  } finally {
    db.getUserAuthProviders = original;
  }
});

test('auth: ステータスを持つエラーは従来どおりステータスと内容を返す', async () => {
  const original = db.getUserAuthProviders;
  db.getUserAuthProviders = async () => {
    const err = new Error('この認証方式は現在利用できません。');
    err.status = 403;
    err.code = 'auth_provider_disabled';
    throw err;
  };
  try {
    const res = await call('GET', '/auth/linked-providers', sessionToken);
    assert.equal(res.status, 403);
    assert.equal(res.data.error, 'この認証方式は現在利用できません。');
    assert.equal(res.data.code, 'auth_provider_disabled');
  } finally {
    db.getUserAuthProviders = original;
  }
});

test('nyaitter-auth: 承認時の内部エラーは汎用メッセージだけを返す', async () => {
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const created = await manager.createAuthorizationRequest({
    app_id: 'masking-app', api_token: 'token-1', name: 'MaskingApp', redirect_uri: 'https://example.com/cb',
  }, null);
  const original = db.createAuthorizedApp;
  db.createAuthorizedApp = async () => { throw new Error(DB_ERROR); };
  try {
    const res = await call('POST', '/nyaitter-auth/approve', sessionToken, {
      request_id: created.request_id, granted_scopes: ['profile:read'],
    });
    assert.equal(res.status, 500);
    assert.equal(res.data.error, '認証の承認に失敗しました。');
    assert.ok(!JSON.stringify(res.data).includes('unique constraint'));
  } finally {
    db.createAuthorizedApp = original;
  }
});

test('nyaitter-auth: トークン交換時の内部エラーはファイルパスを含めない', async () => {
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const created = await manager.createAuthorizationRequest({
    app_id: 'masking-app-2', api_token: 'token-2', name: 'MaskingApp2', redirect_uri: 'https://example.com/cb',
  }, null);
  const approved = await manager.approveAuthorization(created.request_id, userId, ['profile:read'], db);
  const code = new URL(approved.redirect_uri).searchParams.get('code');
  const original = db.getUserById;
  db.getUserById = async () => { throw new Error(PATH_ERROR); };
  try {
    const res = await call('POST', '/nyaitter-auth/token', null, {
      app_id: 'masking-app-2', api_token: 'token-2', code,
    });
    assert.equal(res.status, 500);
    assert.equal(res.data.error, 'トークンの検証・交換に失敗しました。');
    assert.ok(!JSON.stringify(res.data).includes('/srv/'));
  } finally {
    db.getUserById = original;
  }
});

test('nyaitter-auth: 入力不備のエラーは従来どおり内容を返して 400 にする', async () => {
  const res = await call('POST', '/nyaitter-auth/initiate', null, { name: 'x' });
  assert.equal(res.status, 400);
  assert.equal(res.data.error, 'アプリケーションID (app_id) が必要です。');
});
