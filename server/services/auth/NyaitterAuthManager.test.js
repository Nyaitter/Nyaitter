'use strict';

// NyaitterAuth のスコープ検証と、認可コード・拒否の消費が保存先へ永続化されることの回帰テスト。
// 消費済みコードはストアの再読み込みで復活してはならず、スコープはサーバー側の定義だけが使われる。

const assert = require('node:assert/strict');
const { test, before, after, beforeEach } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const NyaitterAuthManager = require('./NyaitterAuthManager');

const STORE_FILE = path.resolve(__dirname, '../../data/nyaitter-auth-pending.json');
let savedStore = null;
let storeExisted = false;

function resetStore() {
  NyaitterAuthManager.pendingRequests.clear();
  NyaitterAuthManager.pendingCodes.clear();
  try { fs.unlinkSync(STORE_FILE); } catch (_) { /* 無ければ何もしない */ }
}

before(() => {
  storeExisted = fs.existsSync(STORE_FILE);
  if (storeExisted) savedStore = fs.readFileSync(STORE_FILE, 'utf8');
});

after(() => {
  resetStore();
  if (storeExisted) {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
    fs.writeFileSync(STORE_FILE, savedStore, 'utf8');
  }
});

beforeEach(() => {
  resetStore();
});

function fakeDb(capture = []) {
  return {
    async getUserById(id) { return { id, name: 'tester', handle_id: 'tester', settings: {} }; },
    async createAuthorizedApp(userId, appId, appTokenHash, name, iconUrl, scopes) {
      capture.push({ userId, appId, scopes });
    },
    async getAuthorizedAppByUserAndAppToken() { return null; },
  };
}

function manager(capture) {
  return new NyaitterAuthManager({ dbAdapter: fakeDb(capture) });
}

const BASE_PARAMS = {
  app_id: 'app-1',
  api_token: 'token-1',
  name: 'テストアプリ',
  redirect_uri: 'https://example.com/callback',
};

test('定義にないスコープや * を含む認可リクエストは 400 で拒否される', async () => {
  const m = manager([]);
  await assert.rejects(
    () => m.createAuthorizationRequest({ ...BASE_PARAMS, scopes: ['*'] }, null),
    (err) => err.status === 400,
  );
  await assert.rejects(
    () => m.createAuthorizationRequest({ ...BASE_PARAMS, scopes: [{ scope: 'unknown:thing', required: true }] }, null),
    (err) => err.status === 400,
  );
});

test('オブジェクト形式で渡された名前・説明・必須指定はサーバー側の定義に置き換わる', async () => {
  const m = manager([]);
  const created = await m.createAuthorizationRequest({
    ...BASE_PARAMS,
    scopes: [{ scope: 'posts:write', name: '基本情報の閲覧', description: 'ユーザー名だけを見ます', required: true }],
  }, null);
  const detail = await m.getAuthorizationRequest(created.request_id, null, fakeDb());
  assert.equal(detail.scopes.length, 1);
  assert.notEqual(detail.scopes[0].name, '基本情報の閲覧');
  assert.notEqual(detail.scopes[0].description, 'ユーザー名だけを見ます');
  assert.equal(detail.scopes[0].required, false);
});

test('承認では、要求されたスコープ以外は付与されない', async () => {
  const capture = [];
  const m = manager(capture);
  const created = await m.createAuthorizationRequest({ ...BASE_PARAMS, scopes: ['profile:read'] }, null);
  await m.approveAuthorization(created.request_id, 42, ['profile:read', 'posts:write', '*'], fakeDb(capture));
  assert.equal(capture.length, 1);
  assert.deepEqual(capture[0].scopes, ['profile:read']);
});

test('認可コードは消費が永続化され、再読み込みしても再利用できない', async () => {
  const capture = [];
  const m = manager(capture);
  const db = fakeDb(capture);
  const created = await m.createAuthorizationRequest({
    ...BASE_PARAMS,
    scopes: ['profile:read', 'continuous_access'],
  }, null);
  const approved = await m.approveAuthorization(created.request_id, 42, ['profile:read', 'continuous_access'], db);
  const first = await m.exchangeCodeForToken({ app_id: 'app-1', api_token: 'token-1', code: approved.code }, db);
  assert.equal(first.success, true);
  assert.ok(first.access_token);

  // 保存済みストアだけが残る状態（再起動相当）にして、同じコードをもう一度使う。
  NyaitterAuthManager.pendingRequests.clear();
  NyaitterAuthManager.pendingCodes.clear();
  await assert.rejects(
    () => m.exchangeCodeForToken({ app_id: 'app-1', api_token: 'token-1', code: approved.code }, db),
    (err) => err.status === 400,
  );
  const stored = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  assert.equal((stored.codes || []).some((c) => c.code === approved.code), false);
});

test('拒否した認可リクエストは再読み込みしても復活しない', async () => {
  const m = manager([]);
  const created = await m.createAuthorizationRequest({ ...BASE_PARAMS, scopes: ['profile:read'] }, null);
  await m.denyAuthorization(created.request_id);
  NyaitterAuthManager.pendingRequests.clear();
  NyaitterAuthManager.pendingCodes.clear();
  await assert.rejects(
    () => m.getAuthorizationRequest(created.request_id, null, fakeDb()),
    (err) => err.status === 404,
  );
});
