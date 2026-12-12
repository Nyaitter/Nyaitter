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

test('戻り先が http(s) でない認可リクエストは 400 で拒否される', async () => {
  const m = manager([]);
  for (const redirect_uri of [
    'javascript:alert(document.domain)//',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'https://user:pass@example.com/callback',
  ]) {
    await assert.rejects(
      () => m.createAuthorizationRequest({ ...BASE_PARAMS, redirect_uri }, null),
      (err) => err.status === 400,
      redirect_uri,
    );
  }
  const created = await m.createAuthorizationRequest({ ...BASE_PARAMS, redirect_uri: 'http://localhost:8080/callback' }, null);
  assert.ok(created.request_id);
});

test('長すぎる入力項目を含む認可リクエストは 400 で拒否され保存されない', async () => {
  const m = manager([]);
  for (const patch of [
    { app_id: 'a'.repeat(129) },
    { name: 'n'.repeat(101) },
    { icon_url: `https://example.com/${'i'.repeat(2048)}` },
    { redirect_uri: `https://example.com/${'r'.repeat(2048)}` },
    { state: 's'.repeat(513) },
  ]) {
    await assert.rejects(
      () => m.createAuthorizationRequest({ ...BASE_PARAMS, ...patch }, null),
      (err) => err.status === 400,
      Object.keys(patch)[0],
    );
  }
  assert.equal(NyaitterAuthManager.pendingRequests.size, 0);
});

test('保留中の認可リクエストが上限に達したら新規作成を 429 で拒否する', async () => {
  const m = manager([]);
  for (let i = 0; i < 2000; i += 1) {
    NyaitterAuthManager.pendingRequests.set(`req_fill_${i}`, {
      requestId: `req_fill_${i}`,
      expiresAt: Date.now() + 60_000,
    });
  }
  await assert.rejects(
    () => m.createAuthorizationRequest({ ...BASE_PARAMS }, null),
    (err) => err.status === 429,
  );
});

test('連携アプリが200件に達したら新規の承認を拒否し、既存アプリの再承認は通す', async () => {
  const capture = [];
  const fullDb = {
    ...fakeDb(capture),
    async getUserAuthorizedApps() { return Array.from({ length: 200 }, (_, i) => ({ id: i + 1 })); },
  };
  const m = new NyaitterAuthManager({ dbAdapter: fullDb });
  const created = await m.createAuthorizationRequest({ ...BASE_PARAMS, scopes: ['profile:read'] }, null);
  await assert.rejects(
    () => m.approveAuthorization(created.request_id, 42, ['profile:read'], fullDb),
    (err) => err.status === 400,
  );
  assert.equal(capture.length, 0);

  const existingDb = {
    ...fullDb,
    async getAuthorizedAppByUserAndAppToken() { return { id: 1, scopes: ['profile:read'] }; },
  };
  const createdAgain = await m.createAuthorizationRequest({ ...BASE_PARAMS, scopes: ['profile:read'] }, null);
  await m.approveAuthorization(createdAgain.request_id, 42, ['profile:read'], existingDb);
  assert.equal(capture.length, 1);
});

test('保留ストアは変わらない間は読み直さず、外部の変更は取り込む', async () => {
  const m = manager([]);
  const created = await m.createAuthorizationRequest({ ...BASE_PARAMS, scopes: ['profile:read'] }, null);

  const originalRead = fs.readFileSync;
  let storeReads = 0;
  fs.readFileSync = function patchedRead(file, ...args) {
    if (String(file) === STORE_FILE) storeReads += 1;
    return originalRead.call(this, file, ...args);
  };
  try {
    await m.getAuthorizationRequest(created.request_id, null, fakeDb());
    await m.getAuthorizationRequest(created.request_id, null, fakeDb());
    await m.getAuthorizationRequest(created.request_id, null, fakeDb());
  } finally {
    fs.readFileSync = originalRead;
  }
  assert.equal(storeReads, 0);

  // 別プロセスが書いた分は、ファイルが変われば取り込まれる。
  const data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  data.requests.push({
    requestId: 'req_external',
    appId: 'app-2',
    appTokenHash: 'hash',
    name: '外部アプリ',
    iconUrl: null,
    redirectUri: 'https://example.com/callback',
    scopes: [],
    state: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  });
  fs.writeFileSync(STORE_FILE, JSON.stringify(data, null, 2), 'utf8');
  const external = await m.getAuthorizationRequest('req_external', null, fakeDb());
  assert.equal(external.app_id, 'app-2');
});

test('保存済みストアの読み込みでも保持件数の上限を超えない', () => {
  const expiresAt = Date.now() + 60_000;
  const data = {
    requests: Array.from({ length: 2001 }, (_, i) => ({ requestId: `req_${i}`, expiresAt })),
    codes: Array.from({ length: 2001 }, (_, i) => ({ code: `code_${i}`, expiresAt })),
  };
  fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
  fs.writeFileSync(STORE_FILE, JSON.stringify(data), 'utf8');
  NyaitterAuthManager._pendingStoreKey = null;
  NyaitterAuthManager._loadPendingStore();
  assert.equal(NyaitterAuthManager.pendingRequests.size, 2000);
  assert.equal(NyaitterAuthManager.pendingCodes.size, 2000);
});

const config = require('../../config');

const OFFICIAL_LOGIN_PARAMS = {
  app_id: 'nyaitter_client_login',
  api_token: 'nyaitter_login_token',
  scopes: ['profile:read'],
};

test('公式ログインの戻り先が外部オリジンだと 403 になる', async () => {
  const m = manager([]);
  await assert.rejects(
    () => m.createAuthorizationRequest({
      ...OFFICIAL_LOGIN_PARAMS,
      name: 'Nyaitter Client',
      redirect_uri: 'https://evil.example/#login-callback?provider=nyaitter&server_url=https://evil.example',
    }, null),
    (err) => err.status === 403,
  );
});

test('公式ログインの戻り先がループバックなら通り、信頼サーバーも通る', async (t) => {
  const m = manager([]);
  const loopback = await m.createAuthorizationRequest({
    ...OFFICIAL_LOGIN_PARAMS,
    name: 'Nyaitter Client',
    redirect_uri: 'http://localhost:3000/#login-callback?provider=nyaitter&server_url=http://localhost:3000',
  }, null);
  assert.ok(loopback.request_id);

  const originalTrusted = config.federation?.trusted_servers;
  const originalClientUrl = config.client?.publicUrl;
  if (config.federation) config.federation.trusted_servers = ['https://trusted.example'];
  t.after(() => {
    if (config.federation) config.federation.trusted_servers = originalTrusted;
    if (config.client) config.client.publicUrl = originalClientUrl;
  });
  const trusted = await m.createAuthorizationRequest({
    ...OFFICIAL_LOGIN_PARAMS,
    name: 'Nyaitter Client',
    redirect_uri: 'https://trusted.example/#login-callback?provider=nyaitter&server_url=https://trusted.example',
  }, null);
  assert.ok(trusted.request_id);

  if (config.client) config.client.publicUrl = 'https://client.example';
  const ownClient = await m.createAuthorizationRequest({
    ...OFFICIAL_LOGIN_PARAMS,
    name: 'Nyaitter Client',
    redirect_uri: 'https://client.example/#login-callback?provider=nyaitter&server_url=https://client.example',
  }, null);
  assert.ok(ownClient.request_id);
});

test('不可視文字や記号を挟んだ公式風の名前は 403 になる', async () => {
  const m = manager([]);
  for (const name of ['Nyaitter\u200b', 'Nyaitter Client!', 'Nyaitter\ufe0f', 'Nya\u200ditter', 'Nyaitter\u00a0Client']) {
    await assert.rejects(
      () => m.createAuthorizationRequest({ ...BASE_PARAMS, name, scopes: ['profile:read'] }, null),
      (err) => err.status === 403,
      name,
    );
  }
  const created = await m.createAuthorizationRequest({
    ...BASE_PARAMS, name: 'Nyaitter\u200b Fan App', scopes: ['profile:read'],
  }, null);
  assert.ok(created.request_id);
});
