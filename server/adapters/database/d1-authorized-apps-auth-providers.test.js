'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

const D1Adapter = require('./d1/D1Adapter');
const NyaitterAuthManager = require('../../services/auth/NyaitterAuthManager');
const { getUserNyaitterId } = require('../../utils/nyaitterAddress');
const { encodePostCursor } = require('../../utils/postCursor');

// D1 の連携アプリ取得が Postgres と同じ camelCase の形で返ることと、
// 認証プロバイダ記録の取得・更新が往復することを固定する。
function d1Binding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
  };
}

async function createAdapter() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, scid TEXT, handle_id TEXT, handle TEXT,
      nyaitter_address TEXT, auth_provider TEXT, provider_domain TEXT, external_id TEXT,
      external_profile TEXT, uuid TEXT, settings TEXT, bio TEXT, header_image TEXT, icon_data TEXT,
      verify INTEGER, admin INTEGER, admin_request_excluded INTEGER, freeze TEXT, shadow INTEGER,
      block TEXT, age_estimate REAL, age_source TEXT, age_estimated_at TEXT, age_samples INTEGER, created_at TEXT,
      reward_badges TEXT, account_operation TEXT);
    CREATE TABLE retired_user_ids (id INTEGER PRIMARY KEY);
    CREATE TABLE user_auth_providers (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, provider TEXT,
      provider_user_id TEXT, provider_profile TEXT, created_at TEXT);
    CREATE TABLE authorized_apps (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, app_id TEXT,
      app_token_hash TEXT, app_name TEXT, app_icon_url TEXT, scopes TEXT, access_token_id TEXT,
      access_token_hash TEXT, created_at TEXT, updated_at TEXT, last_used_at TEXT,
      UNIQUE(user_id, app_id, app_token_hash));
  `);
  const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const workerUrlBase = 'https://d1-proxy.test';
  const authToken = 'test-token';
  const env = { DB: d1Binding(sqlite), AUTH_TOKEN: authToken };
  const fetchWorker = (url, opts = {}) => worker.fetch(new Request(new URL(url, workerUrlBase), opts), env, {});
  const adapter = new D1Adapter({ workerUrl: workerUrlBase, authToken, fetch: fetchWorker });
  await adapter.connect();
  return { sqlite, adapter, fetchWorker, authToken };
}

const AUTHORIZED_APP_KEYS = [
  'accessTokenHash', 'accessTokenId', 'appIconUrl', 'appId', 'appName', 'appTokenHash',
  'createdAt', 'id', 'lastUsedAt', 'scopes', 'updatedAt', 'userId',
];

test('連携アプリの取得系は Postgres と同じ形で返す', async () => {
  const { adapter } = await createAdapter();
  const rawToken = 'rawtoken123';
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

  const created = await adapter.createAuthorizedApp(7, 'app1', 'apphash1', 'App One', null, ['profile'], 'tokid1', tokenHash);
  assert.deepEqual(Object.keys(created).sort(), AUTHORIZED_APP_KEYS);
  assert.equal(created.userId, 7);
  assert.equal(created.appId, 'app1');
  assert.equal(created.appTokenHash, 'apphash1');
  assert.equal(created.appName, 'App One');
  assert.equal(created.appIconUrl, null);
  assert.deepEqual(created.scopes, ['profile']);
  assert.equal(created.accessTokenId, 'tokid1');
  assert.equal(created.accessTokenHash, tokenHash);
  assert.equal(created.lastUsedAt, null);

  const byLookup = await adapter.getAuthorizedAppByUserAndAppToken(7, 'app1', 'apphash1');
  assert.deepEqual(byLookup, created);

  const byToken = await adapter.getAuthorizedAppByAccessTokenId('tokid1');
  assert.deepEqual(byToken, created);
  assert.equal(await adapter.getAuthorizedAppByAccessTokenId(''), null);
  assert.equal(await adapter.getAuthorizedAppByAccessTokenId('missing'), null);

  const byId = await adapter.getAuthorizedAppById(created.id, 7);
  assert.deepEqual(byId, created);
  assert.equal(await adapter.getAuthorizedAppById(created.id, 8), null);

  const list = await adapter.getUserAuthorizedApps(7);
  assert.deepEqual(list, [created]);

  const updated = await adapter.updateAuthorizedAppScopes(created.id, 7, ['profile', 'post'], 'tokid1', tokenHash);
  assert.deepEqual(Object.keys(updated).sort(), AUTHORIZED_APP_KEYS);
  assert.deepEqual(updated.scopes, ['profile', 'post']);
  assert.equal(updated.appId, 'app1');

  // manager 経由のトークン検証と連携アプリ一覧が D1 でも成立する。
  const manager = new NyaitterAuthManager();
  const validated = await manager.validateAccessToken(`nyauth_tokid1_${rawToken}`, adapter);
  assert.equal(validated.userId, 7);
  assert.equal(validated.appId, 'app1');
  assert.equal(validated.appName, 'App One');
  assert.deepEqual(validated.scopes, ['profile', 'post']);

  const managerList = await manager.getUserAuthorizedApps(7, adapter);
  assert.equal(managerList.length, 1);
  assert.equal(managerList[0].app_id, 'app1');
  assert.equal(managerList[0].app_name, 'App One');
  assert.equal(managerList[0].has_continuous_access, true);
});

test('continuous_access を外して再承認したら旧トークンは使えない', async () => {
  const { adapter } = await createAdapter();
  const rawToken = 'rawtoken97';
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

  await adapter.createAuthorizedApp(7, 'app1', 'apphash1', 'App One', null, ['profile', 'continuous_access'], 'tokid1', tokenHash);
  const manager = new NyaitterAuthManager();
  assert.ok(await manager.validateAccessToken(`nyauth_tokid1_${rawToken}`, adapter));

  await adapter.createAuthorizedApp(7, 'app1', 'apphash1', 'App One', null, ['profile'], null, null);
  assert.equal(await manager.validateAccessToken(`nyauth_tokid1_${rawToken}`, adapter), null);
  assert.equal(await adapter.getAuthorizedAppByAccessTokenId('tokid1'), null);
});

test('getAuthProviderRecord と updateAuthProviderProfile が往復する', async () => {
  const { sqlite, adapter } = await createAdapter();
  sqlite.prepare("INSERT INTO users (id, name, auth_provider, external_id, external_profile, created_at) VALUES (7, 'Tester', 'passkey', NULL, NULL, '2026-01-01T00:00:00.000Z')").run();
  sqlite.prepare("INSERT INTO user_auth_providers (user_id, provider, provider_user_id, provider_profile, created_at) VALUES (7, 'passkey', 'cred1', ?, '2026-01-01T00:00:00.000Z')")
    .run(JSON.stringify({ credentialId: 'cred1', publicKeyCose: 'aabbcc', signCount: 3 }));

  const record = await adapter.getAuthProviderRecord('passkey', 'cred1');
  assert.deepEqual(record, {
    userId: 7,
    providerProfile: { credentialId: 'cred1', publicKeyCose: 'aabbcc', signCount: 3 },
  });

  // プロバイダ名と外部 ID の照合は Postgres と同じく大文字小文字を区別しない。
  assert.deepEqual(await adapter.getAuthProviderRecord('PassKey', 'CRED1'), record);

  await adapter.updateAuthProviderProfile('passkey', 'cred1', { ...record.providerProfile, signCount: 9 });
  const after = await adapter.getAuthProviderRecord('passkey', 'cred1');
  assert.equal(after.providerProfile.signCount, 9);
  assert.equal(after.providerProfile.publicKeyCose, 'aabbcc');

  assert.equal(await adapter.getAuthProviderRecord('passkey', 'missing'), null);
  assert.equal(await adapter.getAuthProviderRecord(null, 'cred1'), null);
  assert.equal(await adapter.getAuthProviderRecord('passkey', null), null);
  await adapter.updateAuthProviderProfile('passkey', 'missing', { signCount: 1 });
  assert.equal(await adapter.getAuthProviderRecord('passkey', 'missing'), null);
});

test('紐づけ行が無い場合は users の主方式の保存分を読み書きする', async () => {
  const { sqlite, adapter } = await createAdapter();
  sqlite.prepare("INSERT INTO users (id, name, auth_provider, external_id, external_profile, created_at) VALUES (8, 'Primary', 'github', 'gh-1', ?, '2026-01-01T00:00:00.000Z')")
    .run(JSON.stringify({ login: 'octo' }));

  const record = await adapter.getAuthProviderRecord('github', 'gh-1');
  assert.deepEqual(record, { userId: 8, providerProfile: { login: 'octo' } });

  await adapter.updateAuthProviderProfile('github', 'gh-1', { login: 'octo', signCount: 5 });
  const after = await adapter.getAuthProviderRecord('github', 'gh-1');
  assert.deepEqual(after.providerProfile, { login: 'octo', signCount: 5 });
  const stored = sqlite.prepare('SELECT external_profile FROM users WHERE id = 8').get();
  assert.deepEqual(JSON.parse(stored.external_profile), { login: 'octo', signCount: 5 });
});

test('scid だけのユーザーは getAuthProviderRecord の対象にならない', async () => {
  const { sqlite, adapter } = await createAdapter();
  sqlite.prepare("INSERT INTO users (id, name, scid, auth_provider, created_at) VALUES (9, 'ScidOnly', 'scratchy', 'local', '2026-01-01T00:00:00.000Z')").run();
  assert.equal(await adapter.getAuthProviderRecord('scratch', 'scratchy'), null);
});


test('D1 stores local display handles, reads older placeholders, and preserves numeric, local and import handles', async t => {
  const { sqlite, adapter, fetchWorker, authToken } = await createAdapter();
  t.after(() => sqlite.close());
  const allocatedIds = [1250, 2250, 3250, 4250];
  t.mock.method(Math, 'random', () => allocatedIds.shift() / 10000);
  sqlite.prepare(`INSERT INTO users (id, name, handle, handle_id, auth_provider, provider_domain, external_id)
    VALUES (13, 'Existing federated member', '#0000', 'existing-member', 'nyaitter', 'old.example.test', 'old.example.test:42')`).run();
  const first = await adapter.createUser({ name: 'New remote member', auth_provider: 'nyaitter',
    provider_domain: 'new.example.test', external_id: 'new.example.test:42' });
  const expected = `#${String(first.id).padStart(4, '0')}`;
  assert.equal(first.handle, expected);
  assert.notEqual(first.id, 13);
  assert.equal(first.external_id, 'new.example.test:42');
  assert.equal(sqlite.prepare('SELECT handle FROM users WHERE id = ?').get(first.id).handle, expected);
  assert.equal((await adapter.findUserByAuthProvider('nyaitter', 'new.example.test:42')).id, first.id);
  assert.ok((await adapter.searchUsers(expected)).some(user => user.id === first.id && user.handle === expected));

  const existing = await adapter.findUserByAuthProvider('nyaitter', 'old.example.test:42');
  assert.equal(existing.handle, '#0013');
  assert.equal(existing.handle_id, 'existing-member');
  assert.equal(existing.external_id, 'old.example.test:42');
  assert.equal(sqlite.prepare('SELECT handle FROM users WHERE id = 13').get().handle, '#0000');
  assert.deepEqual((await adapter.searchUsers('#0013')).map(user => user.id), [13]);
  const cursor = encodePostCursor({ id: 1, created_at: new Date(0).toISOString() });
  assert.deepEqual((await adapter.searchUsers('#0013', 20, 0, { cursor })).map(user => user.id), [13]);
  assert.ok(!(await adapter.searchUsers('#0000')).some(user => user.id === 13));

  const legacy = await adapter.createUser({ name: 'Legacy member', auth_provider: 'nyaitter',
    provider_domain: 'legacy.example.test', external_id: '42' });
  const local = await adapter.createUser({ name: 'Local member' });
  assert.equal(legacy.handle, '#0042');
  assert.equal(getUserNyaitterId(legacy), '#0042');
  assert.equal(local.handle, `#${String(local.id).padStart(4, '0')}`);

  const imported = await fetchWorker('/users/external', {
    method: 'POST',
    headers: { authorization: `Bearer ${authToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ providerDomain: 'import.example.test', externalId: '56' }),
  });
  assert.equal(imported.status, 200);
  const importedUser = await imported.json();
  assert.equal(importedUser.handle, '#0056');
  assert.equal(importedUser.nyaitter_address, '#56@import.example.test');
});
