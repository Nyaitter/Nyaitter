'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { test } = require('node:test');
const express = require('express');
const config = require('../config');
const { csrfProtection } = require('../middleware/auth');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const { NyaitterAuthManager } = require('../services/auth/fixtures/nyaitterAuth');
const router = require('./signupInvites');

const EXPIRES_AT = '2030-01-02T03:04:05.000Z';

async function setup(t, { required = true } = {}) {
  const original = config.auth.signupInvites;
  config.auth.signupInvites = { required, expiresInSeconds: 1234, verifiedLimit: 4 };
  t.after(() => { config.auth.signupInvites = original; });

  const db = new InMemoryAdapter();
  let nextId = 1;
  db._allocateUserId = () => nextId++;
  const issued = [];
  db.issueSignupInvite = async (options) => {
    issued.push(options);
    return { expiresAt: EXPIRES_AT };
  };
  const sessionManager = new SessionManager({ dbAdapter: db });
  const makeAccount = async (data = {}) => {
    const account = await db.createUser({ name: 'Test account', ...data });
    return { account, token: (await sessionManager.createSession(account.id, {})).token };
  };

  const app = express();
  app.locals.dbAdapter = db;
  app.use(express.json(), csrfProtection);
  app.use('/signup-invites', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, token, { body, headers = {} } = {}) => {
    const res = await fetch(`${base}/signup-invites`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, data: await res.json() };
  };
  return { db, issued, makeAccount, call, base };
}

test('only real sessions can check or issue invites, independently of a credential owner’s role', async t => {
  const { db, makeAccount, call, issued } = await setup(t);
  const { account, token } = await makeAccount({ admin: true });
  const imposter = await makeAccount({ admin: true, auth_provider: 'imposter' });
  const frozen = await makeAccount({ admin: true });
  db.users.get(frozen.account.id).freeze = '2030-01-01T00:00:00Z';
  const { token: botToken } = await new BotTokenManager({ dbAdapter: db }).createBotToken(account.id, { name: 'bot' });

  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const auth = {
    app_id: 'invite-test', api_token: 'fake-app-token', name: 'Test app',
    redirect_uri: 'https://example.test/callback', scopes: ['profile:read', 'continuous_access'],
  };
  const request = await manager.createAuthorizationRequest(auth, null);
  const { code } = await manager.approveAuthorization(request.request_id, account.id, auth.scopes);
  const { access_token: appToken } = await manager.exchangeCodeForToken({ ...auth, code }, db);
  assert.ok(appToken && botToken);

  for (const method of ['GET', 'POST']) {
    assert.equal((await call(method)).status, 401);
    for (const blocked of [imposter.token, frozen.token, botToken, appToken]) {
      const result = await call(method, blocked);
      assert.equal(result.status, 403);
      assert.match(result.headers.get('cache-control'), /no-store/);
      assert.equal(result.data.canIssue, undefined);
    }
    assert.equal((await call(method, token, { headers: { 'X-As-User-Id': '1234' } })).status, 403);
  }
  assert.deepEqual(issued, []);
});

test('eligibility uses current account flags, not badges; HTTP issues only as the authenticated user', async t => {
  const { db, issued, makeAccount, call } = await setup(t);
  const verified = await makeAccount();
  const staff = await makeAccount({ admin: true });
  await db.updateUserProfile(verified.account.id, { verify: true });
  const badgeOnly = await makeAccount({ settings: { display_badges: ['role:admin', 'role:verified'] } });
  db.users.get(badgeOnly.account.id).reward_badges = ['role:admin', 'role:verified'];

  assert.deepEqual((await call('GET', badgeOnly.token)).data, { canIssue: false });
  assert.equal((await call('POST', badgeOnly.token, { body: { issuerUserId: staff.account.id } })).status, 403);
  for (const { account, token } of [verified, staff]) {
    const eligible = await call('GET', token);
    assert.deepEqual(eligible.data, { canIssue: true });
    assert.match(eligible.headers.get('cache-control'), /no-store/);
    const result = await call('POST', token, {
      body: { issuerUserId: null, admin: true, code: 'not-a-valid-invite', expiresInSeconds: 9000, verifiedLimit: 500 },
    });
    assert.equal(result.status, 201);
    assert.match(result.headers.get('cache-control'), /no-store/);
    assert.deepEqual(Object.keys(result.data).sort(), ['code', 'expiresAt']);
    assert.match(result.data.code, /^nyai_[A-Za-z0-9_-]{32}$/);
    assert.equal(result.data.expiresAt, EXPIRES_AT);
    assert.deepEqual(issued.at(-1), {
      issuerUserId: account.id,
      codeHash: createHash('sha256').update(result.data.code).digest('hex'),
      expiresInSeconds: 1234,
      verifiedLimit: 4,
    });
  }
  await db.updateUserProfile(verified.account.id, { verify: false });
  assert.deepEqual((await call('GET', verified.token)).data, { canIssue: false });
  assert.equal((await call('POST', verified.token)).status, 403);
  assert.equal(issued.length, 2);
  assert.notEqual(issued[0].codeHash, issued[1].codeHash);
});

test('disabled mode cannot issue, and a failing database does not expose details', async t => {
  const { db, issued, makeAccount, call } = await setup(t, { required: false });
  const { token } = await makeAccount({ admin: true });
  assert.deepEqual((await call('GET', token)).data, { canIssue: false });
  const disabled = await call('POST', token);
  assert.equal(disabled.status, 403);
  assert.equal(disabled.data.code, 'invite_issuance_disabled');
  assert.deepEqual(issued, []);

  config.auth.signupInvites.required = true;
  delete db.issueSignupInvite;
  assert.deepEqual((await call('GET', token)).data, { canIssue: false });
  assert.equal((await call('POST', token)).status, 503);

  db.issueSignupInvite = async () => { throw new Error('secret database details'); };
  const unavailable = await call('POST', token);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.data.code, 'invite_issuance_unavailable');
  assert.doesNotMatch(JSON.stringify(unavailable.data), /secret|nyai_/);
});

test('database admission is authoritative even after eligibility returns true', async t => {
  const { db, makeAccount, call } = await setup(t);
  const { account, token } = await makeAccount();
  await db.updateUserProfile(account.id, { verify: true });
  assert.deepEqual((await call('GET', token)).data, { canIssue: true });

  db.issueSignupInvite = async () => {
    throw Object.assign(new Error('internal role check'), { code: 'invite_issue_forbidden' });
  };
  const forbidden = await call('POST', token);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.data.code, 'invite_issue_forbidden');
  assert.doesNotMatch(JSON.stringify(forbidden.data), /internal|nyai_/);

  db.issueSignupInvite = async () => {
    throw Object.assign(new Error('internal quota state'), { code: 'invite_issue_limit', retryAfterSeconds: 123 });
  };
  const limited = await call('POST', token);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '123');
  assert.equal(limited.data.code, 'invite_issue_limit');
  assert.equal(limited.data.retryAfterSeconds, 123);
  assert.doesNotMatch(JSON.stringify(limited.data), /internal|nyai_/);
});

test('cookie-authenticated issuance requires a trusted origin', async t => {
  const { issued, makeAccount, call, base } = await setup(t);
  const { token } = await makeAccount({ admin: true });
  const headers = { Cookie: `nyaitter_session=${token}` };
  const crossOrigin = await call('POST', null, { headers: { ...headers, Origin: 'https://example.test' } });
  assert.equal(crossOrigin.status, 403);
  assert.equal((await call('POST', null, { headers })).status, 403);
  assert.deepEqual(issued, []);
  assert.equal((await call('POST', null, { headers: { ...headers, Origin: base } })).status, 201);
  assert.equal(issued.length, 1);
});
