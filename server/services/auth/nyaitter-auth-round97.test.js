'use strict';

// 候補94・95・96・97: NyaitterAuth の連携まわりの回帰テスト。
// 94: 失効済み拡張キーの承認済みコードは公開トークン交換で使えない。
// 95: 設定画面で continuous_access を追加したら、新しいトークンを応答に一度だけ返す。
// 96: 公開 initiate で extension: 始まりの app_id は名乗れない。
// 97: continuous_access を外して再承認したら、旧アクセストークンは使えなくなる。

const assert = require('node:assert/strict');
const { test, before, after, beforeEach } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../../adapters/database/postgres/PostgresAdapter');
const NyaitterAuthManager = require('./NyaitterAuthManager');
const { createKey, revokeKey } = require('../ExtensionKeyService');

const STORE_FILE = path.resolve(__dirname, '../../data/nyaitter-auth-pending.json');
const EXT_KEYS_FILE = path.resolve(__dirname, '../../data/round97-test-extension-keys.json');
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
  process.env.NYAITTER_EXTENSION_KEYS_FILE = 'data/round97-test-extension-keys.json';
});

after(() => {
  resetStore();
  if (storeExisted) {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
    fs.writeFileSync(STORE_FILE, savedStore, 'utf8');
  }
  try { fs.unlinkSync(EXT_KEYS_FILE); } catch (_) { /* 無ければ何もしない */ }
  delete process.env.NYAITTER_EXTENSION_KEYS_FILE;
});

beforeEach(() => {
  resetStore();
  try { fs.unlinkSync(EXT_KEYS_FILE); } catch (_) { /* 無ければ何もしない */ }
});

async function makeUser(db) {
  return db.createUser({ scid: null, name: 'tester', auth_provider: 'scratch' });
}

async function approveWithScopes(manager, db, userId, params, scopes, options = undefined) {
  const created = await manager.createAuthorizationRequest(params, null, options);
  return manager.approveAuthorization(created.request_id, userId, scopes, db);
}

test('94: 失効済み拡張キーの承認済みコードは公開トークン交換で使えない', async () => {
  const db = new InMemoryAdapter();
  const user = await makeUser(db);
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const { id, key } = await createKey({
    name: 'TestExt',
    scopes: ['nyaitter-auth'],
    redirectOrigins: ['https://example.com'],
  });
  const params = {
    app_id: `extension:${id}`,
    api_token: key,
    name: 'TestExt',
    redirect_uri: 'https://example.com/callback',
    scopes: ['profile:read', 'continuous_access'],
  };
  const internal = { allowExtensionAppId: true };

  const first = await approveWithScopes(
    manager, db, user.id, params, ['profile:read', 'continuous_access'], internal,
  );
  const ok = await manager.exchangeCodeForToken({
    app_id: params.app_id, api_token: key, code: first.code,
  }, db);
  assert.equal(ok.success, true);
  assert.ok(ok.access_token);

  const created = await manager.createAuthorizationRequest(params, null, internal);
  const second = await manager.approveAuthorization(created.request_id, user.id, ['profile:read', 'continuous_access'], db);
  await revokeKey(id);
  await assert.rejects(
    () => manager.exchangeCodeForToken({ app_id: params.app_id, api_token: key, code: second.code }, db),
    (err) => err.status === 401,
  );
});

test('95: continuous_access を追加したら新しいトークンを一度だけ返す', async () => {
  const db = new InMemoryAdapter();
  const user = await makeUser(db);
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const params = {
    app_id: 'app-95', api_token: 'token-95', name: 'App95',
    redirect_uri: 'https://example.com/callback', scopes: ['profile:read'],
  };
  await approveWithScopes(manager, db, user.id, params, ['profile:read']);
  const apps = await manager.getUserAuthorizedApps(user.id, db);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].has_continuous_access, false);

  const updated = await manager.updateAuthorizedAppScopes(
    apps[0].id, user.id, ['profile:read', 'continuous_access'], db,
  );
  assert.equal(updated.has_continuous_access, true);
  assert.ok(updated.access_token);
  assert.match(updated.access_token, /^nyauth_/);
  const grant = await manager.validateAccessToken(updated.access_token, db);
  assert.ok(grant);
  assert.equal(grant.userId, user.id);

  const again = await manager.updateAuthorizedAppScopes(
    apps[0].id, user.id, ['profile:read', 'continuous_access'], db,
  );
  assert.equal(again.access_token, undefined);

  const removed = await manager.updateAuthorizedAppScopes(
    apps[0].id, user.id, ['profile:read'], db,
  );
  assert.equal(removed.has_continuous_access, false);
  assert.equal(await manager.validateAccessToken(updated.access_token, db), null);
});

test('96: 公開 initiate で extension: 始まりの app_id は 403 になる', async () => {
  const db = new InMemoryAdapter();
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const { id } = await createKey({
    name: 'TestExt96',
    scopes: ['nyaitter-auth'],
    redirectOrigins: ['https://example.com'],
  });
  const base = {
    api_token: 'attacker-secret',
    name: 'TestExt',
    redirect_uri: 'https://example.com/callback',
    scopes: ['profile:read'],
  };
  await assert.rejects(
    () => manager.createAuthorizationRequest({ ...base, app_id: `extension:${id}` }, null),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => manager.createAuthorizationRequest({ ...base, app_id: 'extension:deadbeef' }, null),
    (err) => err.status === 403,
  );
  const allowed = await manager.createAuthorizationRequest(
    { ...base, app_id: `extension:${id}`, api_token: 'x' }, null, { allowExtensionAppId: true },
  );
  assert.ok(allowed.request_id);
  const normal = await manager.createAuthorizationRequest({ ...base, app_id: 'app-96' }, null);
  assert.ok(normal.request_id);
});

test('97: continuous_access を外して再承認したら旧トークンは使えない', async () => {
  const db = new InMemoryAdapter();
  const user = await makeUser(db);
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const params = {
    app_id: 'app-97', api_token: 'token-97', name: 'App97',
    redirect_uri: 'https://example.com/callback',
    scopes: ['profile:read', 'continuous_access'],
  };
  const first = await approveWithScopes(manager, db, user.id, params, ['profile:read', 'continuous_access']);
  const exchanged = await manager.exchangeCodeForToken(
    { app_id: params.app_id, api_token: params.api_token, code: first.code }, db,
  );
  assert.ok(exchanged.access_token);
  assert.ok(await manager.validateAccessToken(exchanged.access_token, db));

  const second = await approveWithScopes(
    manager, db, user.id, { ...params, scopes: ['profile:read'] }, ['profile:read'],
  );
  assert.ok(second.code);
  assert.equal(await manager.validateAccessToken(exchanged.access_token, db), null);
});

test('97: Postgres の再承認は access_token を EXCLUDED の値で上書きする', async () => {
  const adapter = new PostgresAdapter({});
  const calls = [];
  const row = {
    id: 1, user_id: 42, app_id: 'app-97', app_token_hash: 'hash',
    app_name: 'App97', app_icon_url: null, scopes: '["profile:read"]',
    access_token_id: null, access_token_hash: null,
    created_at: new Date(), updated_at: new Date(), last_used_at: null,
  };
  adapter.pool = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      return { rows: [{ ...row, access_token_id: params[6], access_token_hash: params[7] }], rowCount: 1 };
    },
  };
  await adapter.createAuthorizedApp(42, 'app-97', 'hash', 'App97', null, ['profile:read', 'continuous_access'], 'tok1', 'hash1');
  const second = await adapter.createAuthorizedApp(42, 'app-97', 'hash', 'App97', null, ['profile:read'], null, null);
  assert.equal(calls.length, 2);
  const sql = calls[1].sql;
  assert.ok(!/COALESCE\s*\(\s*EXCLUDED\.access_token_id/i.test(sql));
  assert.ok(/access_token_id\s*=\s*EXCLUDED\.access_token_id/i.test(sql));
  assert.ok(/access_token_hash\s*=\s*EXCLUDED\.access_token_hash/i.test(sql));
  assert.equal(calls[1].params[6], null);
  assert.equal(calls[1].params[7], null);
  assert.equal(second.accessTokenId, null);
});
