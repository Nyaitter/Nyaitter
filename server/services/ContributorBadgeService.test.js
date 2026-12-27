'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('./auth/SessionManager');
const AuthService = require('./auth/AuthService');
const { badgeFields } = require('../utils/accountBadges');
const { enabled, verifyContribution, createContributorBadgeService, attachContributorBadges } = require('./ContributorBadgeService');

const github = { contributorBadge: true, enabled: false, clientId: 'test-app', clientSecret: 'test-secret', redirectUri: 'https://example.invalid/?oauth=github' };
const config = { auth: { methods: { github } } };
const repos = 'https://api.github.com/repos/';
const item = { repository_url: repos + 'Nyaitter/Client', user: { id: 41 }, number: 7, pull_request: {} };
const pull = { merged: true, user: { id: 41 }, base: { repo: { id: 1335740507, name: 'Client', full_name: 'Nyaitter/Client', private: false, fork: false } } };

function mockGitHub({ result = item, detail = pull, partial = false, status = 200 } = {}) {
  return async (rawUrl, options) => {
    const url = new URL(rawUrl);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(options.redirect, 'error');
    assert.equal(Object.hasOwn(options.headers, 'Authorization'), false);
    if (url.pathname === '/user/41') return Response.json({ id: 41, type: 'User', login: 'renamed' });
    if (url.pathname === '/search/issues') {
      const q = url.searchParams.get('q');
      for (const token of ['is:merged', 'author:renamed', 'repo:Nyaitter/Nyaitter', 'repo:Nyaitter/Client', 'repo:Nyaitter/Nyaitter.js']) assert.ok(q.includes(token));
      assert.ok(!q.includes('scratch-vm'));
      return Response.json({ incomplete_results: partial, total_count: result ? 1 : 0, items: result ? [result] : [] }, { status });
    }
    assert.equal(url.pathname, '/repos/Nyaitter/Client/pulls/7');
    return Response.json(detail);
  };
}

test('GitHubで統合された公式リポジトリへのPRだけを、変更されない利用者IDで確認する', async () => {
  assert.equal(await verifyContribution('41', mockGitHub()), true);
  assert.equal(await verifyContribution('41', mockGitHub({ result: null })), false);
  assert.equal(await verifyContribution('41', mockGitHub({ detail: { ...pull, merged: false } })), false);
  assert.equal(await verifyContribution('41', mockGitHub({ detail: { ...pull, user: { id: 9 } } })), false);
  for (const altered of [{ id: 555 }, { private: true }, { fork: true }]) {
    assert.equal(await verifyContribution('41', mockGitHub({ detail: { ...pull, base: { repo: { ...pull.base.repo, ...altered } } } })), false);
  }
  const forged = { ...item, repository_url: repos + 'other/Client' };
  await assert.rejects(verifyContribution('41', mockGitHub({ result: forged })), /could not be verified/);
  await assert.rejects(verifyContribution('41', mockGitHub({ partial: true })), /incomplete/);
  await assert.rejects(verifyContribution('41', mockGitHub({ status: 429 })), /unavailable/);
});

test('OAuth設定の有無を正しく判定し、連携専用では新規登録・GitHubログインを有効にしない', async () => {
  assert.equal(enabled(config), true);
  for (const settings of [{ clientSecret: '' }, { contributorBadge: false }, { redirectUri: 'http://example.invalid/?oauth=github' }]) {
    assert.equal(enabled({ auth: { methods: { github: { ...github, ...settings } } } }), false);
  }
  const service = new AuthService({ config });
  assert.ok(!service.getPublicProviders().find(row => row.name === 'github'));
  await assert.rejects(service.initiate('github', {}, {}), { code: 'auth_provider_disabled' });
  const start = await service.initiate('github', {}, {}, { oauthLinkBinding: 'first-user:session' });
  assert.equal(new URL(start.auth_url).searchParams.get('scope'), 'read:user');
  await assert.rejects(
    service.linkProvider('github', 1, {}, { state: start.state, code: 'unused' }, { oauthLinkBinding: 'other-user:session' }),
    { code: 'oauth_state_invalid' },
  );
});

test('実績バッジは公開表示に自動装着されず、障害で剥奪せず、解除・再確認で更新する', async t => {
  let now = Date.UTC(2026, 11, 10);
  t.mock.timers.enable({ apis: ['Date'], now });
  let verified = true;
  let outage = false;
  let calls = 0;
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'linked', scid: 'scratch-user' });
  const other = await db.createUser({ name: 'other' });
  const service = createContributorBadgeService({ config, now: () => now, verify: async actor => {
    assert.equal(actor, '41');
    calls += 1;
    if (outage) throw Error('GitHub throttled');
    return verified;
  } });
  await db.linkAuthProvider(user.id, 'github', '41');
  const initial = await service.getStatus(db, user.id, { refresh: true });
  assert.deepEqual(initial, { enabled: true, linked: true, eligible: true, stale: false });
  assert.equal(calls, 1);
  await service.getStatus(db, user.id, { refresh: true, manual: true });
  assert.equal(calls, 1);
  await attachContributorBadges(db, [user, other], config, now);
  assert.deepEqual(badgeFields(user, []).badges, []);
  assert.deepEqual(badgeFields(user, [], true).available_badges.map(b => b.id), ['role:contributor']);
  assert.deepEqual(badgeFields(user, [], true).default_badges, []);
  user.settings.display_badges = ['role:contributor'];
  assert.equal(badgeFields(user, []).badges[0].id, 'role:contributor');
  other.settings.display_badges = ['role:contributor'];
  assert.deepEqual(badgeFields(other, []).badges, []);
  now += 13 * 60 * 60_000;
  t.mock.timers.setTime(now);
  outage = true;
  const stale = await service.getStatus(db, user.id, { refresh: true, manual: true });
  assert.equal(stale.stale, true);
  assert.equal(stale.eligible, true);
  assert.equal(calls, 2);
  await attachContributorBadges(db, [user], config, now);
  assert.equal(badgeFields(user, []).badges.length, 1);
  now += 11 * 60_000;
  t.mock.timers.setTime(now);
  outage = false;
  verified = false;
  await service.checkNext(db);
  const current = await service.getStatus(db, user.id);
  assert.equal(current.eligible, false);
  assert.equal(current.stale, false);
  now += 13 * 60 * 60_000;
  t.mock.timers.setTime(now);
  verified = true;
  await service.checkNext(db);
  await db.unlinkAuthProvider(user.id, 'github', '41');
  assert.equal((await service.getStatus(db, user.id)).linked, false);
  await attachContributorBadges(db, [user], config, now);
  assert.deepEqual(badgeFields(user, []).badges, []);
});

test('GitHub連携の照合にはログインセッションが必要で設定前は無効', async t => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'test owner' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/auth', require('../routes/auth'));
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/auth/contributor-badge`;
  assert.equal((await fetch(url)).status, 401);
  const response = await fetch(url, { headers: { authorization: `Bearer ${session.token}` } });
  assert.equal(response.headers.get('cache-control'), 'no-store, private');
  assert.deepEqual(await response.json(), { enabled: false, linked: false, eligible: false, stale: false });
});

test('連携・照合・装着・解除を本人の設定経路で完結できる', async t => {
  const runtime = require('../config');
  const previous = { ...runtime.auth.methods.github };
  Object.assign(runtime.auth.methods.github, github);
  t.after(() => Object.assign(runtime.auth.methods.github, previous));
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'Owner', scid: 'existing-owner' });
  const other = await db.createUser({ name: 'Other', scid: 'existing-other' });
  const manager = new SessionManager({ dbAdapter: db });
  const session = async id => ({
    authorization: `Bearer ${(await manager.createSession(id, {})).token}`,
    'content-type': 'application/json',
  });
  const headers = await session(owner.id);
  const otherHeaders = await session(other.id);
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/auth', require('../routes/auth'));
  app.use('/users', require('../routes/users'));
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const originalFetch = global.fetch;
  const checked = mockGitHub();
  let exchanged = 0;
  global.fetch = async (raw, options) => {
    if (raw === 'https://github.com/login/oauth/access_token') {
      assert.equal(options.body.get('client_id'), 'test-app');
      exchanged += 1;
      return Response.json({ access_token: 'test-oauth-token' });
    }
    if (raw === 'https://api.github.com/user') return Response.json({ id: 41, type: 'User' });
    if (String(raw).startsWith('https://api.github.com/')) return checked(raw, options);
    return originalFetch(raw, options);
  };
  t.after(() => { global.fetch = originalFetch; });
  const call = async (path, method = 'GET', body, authHeaders = headers, status = 200) => {
    const response = await originalFetch(base + path, {
      method, headers: authHeaders, body: body == null ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const { state } = await call('/auth/link/github/initiate', 'POST', {});
  await call('/auth/link/github/verify', 'POST', { code: 'test', state }, otherHeaders, 400);
  assert.equal(exchanged, 0);
  await call('/auth/link/github/verify', 'POST', { code: 'test', state });
  assert.equal(exchanged, 1);
  const status = await call('/auth/contributor-badge/refresh', 'POST', {});
  assert.equal(status.eligible, true);
  for (const extra of ['actorId', 'login', 'repo', 'token']) assert.ok(!(extra in status));
  const connection = (await db.getUserAuthProviders(owner.id)).find(p => p.provider === 'github');
  assert.equal(connection.providerUserId, '41');
  assert.ok(!JSON.stringify(connection).includes('test-oauth-token'));
  assert.equal(connection.providerProfile.email, undefined);
  const profile = async () => (await call('/users/' + owner.id, 'GET', null, { accept: 'application/json' })).user;
  assert.deepEqual((await profile()).badges, []);
  const { user: me } = await call('/auth/me');
  assert.ok(me.available_badges.some(b => b.id === 'role:contributor'));
  await call('/users/me', 'PUT', { settings: { display_badges: ['role:contributor'] } }, otherHeaders, 400);
  await call('/users/me', 'PUT', { settings: { display_badges: ['role:contributor'] } });
  assert.deepEqual((await profile()).badges.map(b => b.id), ['role:contributor']);
  assert.ok(!Object.hasOwn(await profile(), 'available_badges'));
  await call('/auth/link/github', 'DELETE');
  assert.deepEqual((await profile()).badges, []);
  assert.equal((await call('/auth/contributor-badge')).linked, false);
});
