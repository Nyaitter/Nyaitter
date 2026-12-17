'use strict';

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const { defaultRegistry } = require('../services/auth/AuthProviderRegistry');
const { NyaitterAuthManager, directory } = require('../services/auth/fixtures/nyaitterAuth');
const { createKey, revokeKey, listKeys, authenticateKey } = require('../services/ExtensionKeyService');
const { LOGIN_REQUEST, SENSITIVE_WARNING } = require('../services/auth/sensitiveScopes');
const { badgeFields, validateBadgeSelection } = require('../utils/accountBadges');
const config = require('../config');
const db = new InMemoryAdapter();
const manager = new NyaitterAuthManager({ dbAdapter: db });
const sessions = new SessionManager({ dbAdapter: db });
const registry = path.join(directory, 'extensions.json');
const previous = process.env.NYAITTER_EXTENSION_KEYS_FILE;
const registeredClients = config.auth.nyaitterAuth.registeredClients;
const params = {
  app_id: 'example', name: 'Untrusted display name', api_token: 'test-only',
  redirect_uri: 'https://example.test/approve', scopes: ['profile:read', 'continuous_access', LOGIN_REQUEST],
};
const registered = {
  name: 'Registered app', appId: params.app_id, redirectUris: [params.redirect_uri],
  apiTokenHash: NyaitterAuthManager.computeAppTokenHash(params.app_id, params.api_token),
};
const extension = { name: 'Sample', issuer: 'events', expiresAt: new Date(Date.now() + 3600000).toISOString() };
let server, origin, user, other, owner, stranger, bot;

before(async () => {
  process.env.NYAITTER_EXTENSION_KEYS_FILE = registry;
  config.auth.nyaitterAuth.registeredClients = [registered];
  user = await db.createUser({ name: 'Owner', scid: 'owner' });
  other = await db.createUser({ name: 'Other', scid: 'other' });
  owner = (await sessions.createSession(user.id)).token;
  stranger = (await sessions.createSession(other.id)).token;
  bot = (await new BotTokenManager({ dbAdapter: db }).createBotToken(user.id, { name: 'test' })).token;
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/auth', require('./auth'));
  app.use('/nyaitter-auth', require('./nyaitterAuth'));
  app.use('/internal/extensions', require('./extensions'));
  server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  origin = 'http://127.0.0.1:' + server.address().port;
});

after(() => {
  server?.close();
  config.auth.nyaitterAuth.registeredClients = registeredClients;
  if (previous === undefined) delete process.env.NYAITTER_EXTENSION_KEYS_FILE;
  else process.env.NYAITTER_EXTENSION_KEYS_FILE = previous;
});

async function call(url, token, body, method = body ? 'POST' : 'GET') {
  const headers = { 'content-type': 'application/json' };
  if (url.startsWith('/internal/')) headers['x-nyaitter-extension-key'] = token;
  else if (token) headers.authorization = 'Bearer ' + token;
  const res = await fetch(origin + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
}

test('ローカルCLIのみで権限・対象・有効期限を指定。台帳に秘密値を残さない', async () => {
  const output = path.join(directory, 'sample-key');
  const cli = (...args) => execFileSync(process.execPath, [path.join(__dirname, '../cli.js'), 'extension-key', ...args]);
  cli('create', '--name', 'Job', '--scope', 'badges:grant', '--issuer', 'events',
    '--target-user', String(user.id), '--expires-at', extension.expiresAt, '--output', output);
  const key = fs.readFileSync(output, 'utf8').trim();
  const grant = await authenticateKey(key, 'badges:grant');
  assert.deepEqual(grant.targetUsers, [user.id]);
  assert.equal(fs.readFileSync(registry, 'utf8').includes(key.split('_').at(-1)), false);
  assert.equal((await listKeys()).some(row => row.secretHash || row.key), false);
  assert.equal(await authenticateKey(key, 'badges:create'), null);
  cli('revoke', grant.id);
  assert.equal(await authenticateKey(key, 'badges:grant'), null);
  await assert.rejects(createKey({ ...extension, scopes: ['*'] }));
  await assert.rejects(createKey({ ...extension, scopes: ['badges:grant'] }));
  await assert.rejects(createKey({ ...extension, scopes: ['badges:create'], expiresAt: undefined }));
  await assert.rejects(createKey({ ...extension, scopes: [LOGIN_REQUEST], targetUsers: [user.id], providers: ['*'] }));
  const expiring = await createKey({ ...extension, scopes: ['badges:create'] });
  const rows = JSON.parse(fs.readFileSync(registry, 'utf8'));
  rows.keys.find(row => row.id === expiring.id).expiresAt = new Date(0).toISOString();
  fs.writeFileSync(registry, JSON.stringify(rows));
  assert.equal(await authenticateKey(expiring.key, 'badges:create'), null);
});

test('カスタム実績は役割とは独立。発行元・ユーザー・権限を限定し、同時付与でも一件だけ', async () => {
  const path = '/internal/extensions/badges';
  const badge = { slug: 'event', name: '参加賞', title: '参加賞', summary: 'イベントへ参加した', flavor: 'その日を忘れない' };
  const ordinary = await createKey({ name: 'ordinary', redirectOrigins: ['https://example.test'] });
  const creator = await createKey({ ...extension, scopes: ['badges:create'] });
  const grant = await createKey({ ...extension, scopes: ['badges:grant'], targetUsers: [user.id] });
  for (const token of [bot, owner, ordinary.key, grant.key, 'nyauth_example']) {
    assert.equal((await call(path, token, badge)).status, 401);
  }
  assert.equal((await call(path, creator.key, { ...badge, type: 'role' })).status, 400);
  assert.equal((await call(path, creator.key, { ...badge, name: '運営' })).status, 400);
  const created = (await call(path, creator.key, badge)).data;
  assert.deepEqual(created, { id: 'reward:custom:events:event', name: '参加賞', type: 'reward', title: badge.title, summary: badge.summary, flavor: badge.flavor });
  assert.deepEqual((await call(path, creator.key, badge)).data, created);
  assert.equal((await call(path, creator.key, { ...badge, summary: '<b>不正</b>' })).status, 400);
  assert.equal((await call(path, creator.key, { ...badge, flavor: '不可\u202e' })).status, 400);
  assert.equal((await call(path, creator.key, { ...badge, name: '変更', title: '変更' })).status, 409);
  const award = (badge_id, user_id) => call(path + '/grant', grant.key, { badge_id, user_id });
  for (const id of ['role:admin', 'role:verified', 'reward:first_post', 'reward:nyax_user', 'reward:custom:other:event']) {
    assert.equal((await award(id, user.id)).status, 403);
  }
  assert.equal((await award(created.id, other.id)).status, 403);
  const results = await Promise.all([award(created.id, user.id), award(created.id, user.id)]);
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  assert.equal(db.extensionBadgeGrants.length, 1);
  assert.equal(db.extensionBadgeGrants[0].grantedBy, grant.id);
  assert.equal(db.extensionBadges.get(created.id).createdBy, creator.id);
  assert.deepEqual(badgeFields(user, []), { badges: [] });
  assert.deepEqual(badgeFields(user, [], true).available_badges, [created]);
  assert.equal(validateBadgeSelection([created.id], user, []), null);
  const equipped = { ...user, settings: { display_badges: ['role:admin', created.id] } };
  assert.equal(badgeFields({ ...equipped, admin: true }, []).badges.length, 2);
  await revokeKey(grant.id);
  assert.equal((await award(created.id, user.id)).status, 401);
  assert.deepEqual(badgeFields({ ...equipped, admin: false }, []), { badges: [created] });
});

test('追加依頼は本人の新しいセッション・明示確認・認証方法に紐づき、認証済みになるまでは未連携', async t => {
  const provider = defaultRegistry.getProvider('email');
  t.mock.method(provider, 'isEnabled', () => true);
  const initiate = t.mock.method(provider, 'initiate', async (_, payload) => {
    if (!payload.email) throw Object.assign(new Error('required'), { status: 400 });
    assert.deepEqual(payload, { email: 'owner@example.test' });
    return { success: true };
  });
  t.mock.method(provider, 'verify', async () => ({ success: false }));
  const key = await createKey({ ...extension, scopes: [LOGIN_REQUEST], targetUsers: [user.id], providers: ['email'] });
  const request = (extra = {}) => call('/internal/extensions/login-methods/requests', key.key,
    { user_id: user.id, provider: 'email', ...extra });
  assert.equal((await request({ email: 'user@example.test' })).status, 400);
  assert.equal((await request({ provider: 'scratch' })).status, 403);
  assert.equal((await request({ user_id: other.id })).status, 403);
  const pending = (await request()).data;
  assert.equal(pending.consent_url.endsWith('/#link-request?request_id=' + pending.request_id), true);
  const uri = '/auth/link-requests/' + pending.request_id;
  assert.equal((await call(uri, owner)).data.sensitive_warning, SENSITIVE_WARNING);
  assert.equal((await call(uri, stranger)).status, 404);
  assert.equal((await call(uri, bot)).status, 403);
  const payload = { extension_request_id: pending.request_id, email: 'owner@example.test' };
  const approve = token => call('/auth/link/email/initiate', token, payload);
  assert.equal((await approve(owner)).status, 403);
  payload.confirmed_sensitive_scopes = [LOGIN_REQUEST];
  assert.equal((await call('/auth/link/scratch/initiate', owner, payload)).status, 404);
  const old = await sessions.createSession(user.id);
  db.sessions.get(SessionManager.hashToken(old.token)).createdAt = new Date(Date.now() - 3600000);
  assert.equal((await approve(old.token)).data.code, 'recent_login_required');
  assert.equal((await approve(stranger)).status, 404);
  assert.equal(initiate.mock.callCount(), 0);
  assert.equal((await call('/auth/link/email/initiate', owner, { ...payload, email: '' })).status, 400);
  const results = await Promise.all([approve(owner), approve(owner)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 404]);
  assert.equal(initiate.mock.callCount(), 2);
  assert.equal((await call('/auth/link/email/verify', owner, {})).status, 400);
  assert.equal((await db.getUserAuthProviders(user.id)).some(row => row.provider === 'email'), false);
  const another = await request();
  await revokeKey(key.id);
  assert.equal((await call('/auth/link-requests/' + another.data.request_id, owner)).status, 404);
});

test('認可は発行元確認と個別同意が必要。自動承認・設定からの追加・他人への依頼は不可', async t => {
  t.mock.method(defaultRegistry.getProvider('email'), 'isEnabled', () => true);
  const init = body => call('/nyaitter-auth/initiate', null, body);
  assert.equal((await init({ ...params, app_id: 'other' })).status, 403);
  assert.equal((await init({ ...params, scopes: ['badges:grant'] })).status, 400);
  assert.equal((await init({ ...params, scopes: ['badges:create'] })).status, 400);
  const request = await init(params);
  assert.equal(request.status, 200);
  const request_id = request.data.request_id;
  const details = (await call('/nyaitter-auth/requests/' + request_id, owner)).data.request;
  assert.equal(details.publisher, 'https://example.test');
  assert.equal(details.name, registered.name);
  assert.equal(details.sensitive_warning, 'センシティブな権限が要求されています!このアプリケーションの発行元が信頼できない場合はキャンセルしてください!!');
  const sensitive = details.scopes.find(s => s.scope === LOGIN_REQUEST);
  assert.ok(sensitive.sensitive && !sensitive.required);
  const approve = extra => call('/nyaitter-auth/approve', owner, { request_id, granted_scopes: params.scopes, ...extra });
  assert.equal((await approve({})).data.code, 'sensitive_scope_confirmation_required');
  const confirmation = { confirmed_sensitive_scopes: [LOGIN_REQUEST] };
  assert.equal((await approve({ ...confirmation, granted_scopes: [LOGIN_REQUEST] })).status, 403);
  const accepted = await approve(confirmation);
  assert.equal(accepted.status, 200);
  const { access_token } = await manager.exchangeCodeForToken({ ...params, code: accepted.data.code }, db);
  const again = await init(params);
  assert.equal((await call('/nyaitter-auth/auto-pass', owner, { request_id: again.data.request_id })).status, 400);
  const requestLink = (extra = {}) => call('/nyaitter-auth/login-methods/requests', access_token, { provider: 'email', ...extra });
  assert.equal((await requestLink({ user_id: other.id })).status, 400);
  const pending = await requestLink();
  assert.equal(pending.status, 200);
  const uri = '/auth/link-requests/' + pending.data.request_id;
  assert.equal((await call(uri, owner)).data.publisher, 'https://example.test');
  const [app] = await manager.getUserAuthorizedApps(user.id, db);
  const patch = scopes => call('/nyaitter-auth/authorized-apps/' + app.id, owner, { scopes }, 'PATCH');
  assert.equal((await patch(['profile:read', 'continuous_access'])).status, 200);
  assert.equal((await patch(params.scopes)).status, 403);
  assert.equal((await requestLink()).status, 403);
  assert.equal((await call(uri, owner)).status, 404);
});
