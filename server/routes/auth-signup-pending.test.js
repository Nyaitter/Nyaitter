'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const dns = require('node:dns').promises;
const https = require('node:https');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const express = require('express');
const config = require('../config');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { defaultRegistry } = require('../services/auth/AuthProviderRegistry');
const { generateSignupInvite, hashSignupInvite } = require('../services/auth/RegistrationInvites');
const { TTL_MS } = require('../services/auth/PendingSignups');
const authRouter = require('./auth');
const usersRouter = require('./users');

async function setup(t, { required = true, allowSignup = true } = {}) {
  const { auth, turnstile } = config;
  config.auth = {
    ...auth,
    signupInvites: { required },
    methods: {
      ...auth.methods,
      google: { enabled: true, allowSignup, clientId: 'fixture-id', clientSecret: 'fixture-secret' },
      email: { enabled: true, allowSignup },
      scratch: { enabled: true, allowSignup },
      nyaitter: { enabled: true, allowSignup },
      passkey: { enabled: true },
    },
  };
  config.turnstile = { enabled: false };
  t.after(() => { config.auth = auth; config.turnstile = turnstile; });

  const db = new InMemoryAdapter();
  const validInvite = generateSignupInvite();
  const attempted = [];
  db.createUserWithSignupInvite = async (data, digest, { provider, providerUserId, profile }) => {
    attempted.push({ data, digest, provider, providerUserId, profile });
    if (digest !== hashSignupInvite(validInvite)) return null;
    const user = await db.createUser(data);
    await db.linkAuthProvider(user.id, provider, providerUserId, profile);
    return user;
  };
  const app = express();
  app.locals.dbAdapter = db;
  app.use(express.json());
  app.use('/server/auth', authRouter);
  app.use('/server/users', usersRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/server/auth`;
  const verify = async (provider, payload, cookie) => {
    const res = await fetch(`${base}/${provider}/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(payload),
    });
    return { status: res.status, headers: res.headers, data: await res.json() };
  };
  const read = async (path, cookie) => {
    const res = await fetch(new URL(path, base), { headers: cookie ? { cookie } : {} });
    return { status: res.status, data: await res.json() };
  };
  return { db, verify, read, attempted, validInvite };
}

function emailProof(email) {
  const { emailService } = defaultRegistry.getProvider('email');
  const { code, sessionToken } = emailService.generateCode(email, { expiryMinutes: 10, codeLength: 6 });
  return { email, code, session_token: sessionToken };
}

function proofCookie(response) {
  const header = response.headers.get('set-cookie');
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Lax/i);
  assert.match(header, /Path=\//);
  assert.doesNotMatch(header, /Domain=/i);
  return header.split(';')[0];
}

test('only verified new users get a browser-bound signup form; retries do not reverify or retain the invite', async t => {
  const { db, verify, attempted, validInvite } = await setup(t);
  const email = 'first@example.test';
  const proof = emailProof(email);
  const badProof = await verify('email', { ...proof, code: 'wrong' });
  assert.equal(badProof.status, 400);
  assert.equal(badProof.data.signup_pending_token, undefined);

  const first = await verify('email', proof);
  assert.equal(first.status, 422);
  assert.equal(first.data.code, 'signup_invite_required');
  assert.equal(first.data.signup_name_required, true);
  assert.match(first.headers.get('cache-control'), /no-store/);
  assert.doesNotMatch(JSON.stringify(first.data), /first@example/);
  const token = first.data.signup_pending_token;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const cookie = proofCookie(first);
  const continuation = { signup_pending_token: token };
  const confirm = { ...continuation, invite_code: validInvite, name: 'First member' };

  assert.equal((await verify('email', proof, cookie)).status, 400);
  assert.equal((await verify('email', confirm)).data.code, 'signup_pending_invalid');
  assert.equal((await verify('scratch', confirm, cookie)).data.code, 'signup_pending_invalid');

  const other = await verify('email', emailProof('other@example.test'), cookie);
  assert.equal(proofCookie(other), cookie);
  assert.notEqual(other.data.signup_pending_token, token);
  const noName = await verify('email', { ...continuation, invite_code: validInvite }, cookie);
  assert.equal(noName.status, 400);
  assert.equal(noName.data.code, 'username_required');
  assert.equal(noName.data.signup_pending_token, token);
  assert.equal(noName.data.signup_name_required, true);

  const malformed = await verify('email', { ...confirm, invite_code: 'secret-malformed' }, cookie);
  assert.equal(malformed.status, 422);
  assert.equal(malformed.data.code, 'signup_invite_invalid');
  assert.equal(malformed.data.signup_pending_token, token);
  assert.equal(malformed.headers.get('set-cookie'), null);
  assert.doesNotMatch(JSON.stringify(malformed.data), /secret-malformed/);
  assert.equal(attempted.length, 0);

  const unknownInvite = generateSignupInvite();
  const rejected = await verify('email', { ...confirm, invite_code: unknownInvite }, cookie);
  assert.equal(rejected.status, 422);
  assert.equal(rejected.data.signup_pending_token, token);
  assert.equal(attempted[0].digest, hashSignupInvite(unknownInvite));
  assert.doesNotMatch(JSON.stringify(attempted), new RegExp(unknownInvite));

  const newProof = emailProof(email);
  const result = await verify('email', { ...confirm, email: 'another@example.test', identity: { externalId: 'other' } }, cookie);
  assert.equal(result.status, 200);
  assert.equal(result.data.user.name, 'First member');
  assert.equal(attempted[1].providerUserId, email);
  assert.equal(attempted[1].digest, hashSignupInvite(validInvite));
  assert.doesNotMatch(JSON.stringify(attempted), new RegExp(validInvite));
  assert.equal((await verify('email', confirm, cookie)).data.code, 'signup_pending_invalid');
  const existing = await verify('email', newProof);
  assert.equal(existing.status, 200);
  assert.equal(existing.data.user.id, result.data.user.id);
  assert.equal((await db.getUserSessions(existing.data.user.id)).length, 2);
});

test('Scratch uses the same continuation, and the legacy verified request with a valid invite still works', async t => {
  const { verify, validInvite, attempted } = await setup(t);
  const provider = defaultRegistry.getProvider('scratch');
  const verified = new Set();
  t.mock.method(provider, 'verify', async (_req, payload) => {
    assert.deepEqual(Object.keys(payload).sort(), ['code', 'invite_code', 'session_token', 'turnstile_token', 'username']);
    assert.equal(payload.code, 'fixture-proof');
    assert.ok(!verified.has(payload.username));
    verified.add(payload.username);
    return {
      success: true,
      identity: { authProvider: 'scratch', scid: payload.username, name: payload.username },
      profile: { scratchUsername: payload.username, access_token: 'not-registerable' },
    };
  });

  const first = await verify('scratch', { username: 'NewScratcher', code: 'fixture-proof' });
  assert.equal(first.status, 422);
  assert.equal(first.data.signup_name_required, false);
  const continued = await verify('scratch', {
    signup_pending_token: first.data.signup_pending_token, invite_code: validInvite, username: 'NotVerified',
  }, proofCookie(first));
  assert.equal(continued.status, 200);
  assert.equal(continued.data.user.scid, 'NewScratcher');
  assert.deepEqual(attempted[0].profile, { scratchUsername: 'NewScratcher' });

  const legacy = await verify('scratch', { username: 'LegacyScratcher', code: 'fixture-proof', invite_code: validInvite });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.data.user.scid, 'LegacyScratcher');
  assert.deepEqual([...verified], ['NewScratcher', 'LegacyScratcher']);
});

test('only one concurrent continuation can create a user; retries cannot extend expiration', async t => {
  const { db, verify, attempted, validInvite } = await setup(t);
  const first = await verify('email', emailProof('first@example.test'));
  const confirm = { signup_pending_token: first.data.signup_pending_token, invite_code: validInvite, name: 'Parallel' };
  const cookie = proofCookie(first);
  const originalCreate = db.createUserWithSignupInvite;
  let enter;
  let release;
  const entered = new Promise(resolve => { enter = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  db.createUserWithSignupInvite = async (...args) => {
    enter();
    await blocked;
    return originalCreate(...args);
  };
  const creating = verify('email', confirm, cookie);
  try {
    await entered;
    const second = await verify('email', confirm, cookie);
    assert.equal(second.status, 409);
    assert.equal(second.data.code, 'signup_pending_in_progress');
  } finally {
    release();
  }
  assert.equal((await creating).status, 200);
  assert.equal(attempted.length, 1);

  const other = await verify('email', emailProof('other@example.test'), cookie);
  const originalNow = Date.now();
  const fakeNow = t.mock.method(Date, 'now', () => originalNow + TTL_MS - 1000);
  const expired = { ...confirm, signup_pending_token: other.data.signup_pending_token };
  const retry = await verify('email', { ...expired, invite_code: '-not-a-code-' }, cookie);
  assert.equal(retry.status, 422);
  assert.equal(retry.data.signup_pending_token, expired.signup_pending_token);
  fakeNow.mock.mockImplementation(() => originalNow + TTL_MS + 1000);
  assert.equal((await verify('email', expired, cookie)).data.code, 'signup_pending_invalid');
  assert.equal(attempted.length, 1);
});

test('existing links, changed settings, and unsupported adapters never allow a pending signup to log in', async t => {
  const { db, verify, attempted, validInvite } = await setup(t);
  const email = 'linked-while-pending@example.test';
  const first = await verify('email', emailProof(email));
  const cookie = proofCookie(first);
  const user = await db.createUser({ name: 'Existing member' });
  await db.linkAuthProvider(user.id, 'email', email, {});
  async function resume(challenge) {
    return verify('email', {
      signup_pending_token: challenge.data.signup_pending_token, invite_code: validInvite, name: 'Not linked',
    }, cookie);
  }
  assert.equal((await resume(first)).data.code, 'signup_pending_invalid');
  assert.equal((await db.getUserSessions(user.id)).length, 0);

  const next = await verify('email', emailProof('mode-change@example.test'), cookie);
  config.auth.signupInvites.required = false;
  assert.equal((await resume(next)).data.code, 'signup_pending_invalid');
  config.auth.signupInvites.required = true;
  assert.equal((await resume(next)).data.code, 'signup_pending_invalid');

  const provider = await verify('email', emailProof('provider-disabled@example.test'), cookie);
  config.auth.methods.email.allowSignup = false;
  assert.equal((await resume(provider)).data.code, 'signup_pending_invalid');
  assert.equal((await verify('email', emailProof('closed@example.test'))).data.code, 'signup_disabled');
  config.auth.methods.email.allowSignup = true;

  db.createUserWithSignupInvite = undefined;
  const unsupported = await verify('email', emailProof('unsupported@example.test'));
  assert.equal(unsupported.status, 503);
  assert.equal(unsupported.data.code, 'signup_unavailable');
  assert.equal(unsupported.data.signup_pending_token, undefined);
  assert.equal(attempted.length, 0);
});

test('OAuth issues a registration-only continuation; open and disabled flows keep ordinary behavior', async t => {
  const { db, verify, attempted, validInvite } = await setup(t);
  const provider = defaultRegistry.getProvider('google');
  const req = { headers: { 'user-agent': 'node' }, ip: '127.0.0.1' };
  const calls = [];
  t.mock.method(provider, '_exchangeCode', async code => {
    calls.push(code);
    return { access_token: 'temporary-provider-secret' };
  });
  t.mock.method(provider, '_fetchUserInfo', async () => ({
    externalId: 'google-account', name: 'OAuth Legal Name', email: 'google@example.test',
    picture: null, emailVerified: true,
  }));
  const state = provider._seal({
    p: provider.name, v: 'fixture', r: 'https://fixture.example.test/callback',
    b: provider._browserBinding(req), exp: Date.now() + TTL_MS,
  }, config);
  const proof = { code: 'temporary-provider-code', state };
  config.auth.methods.google.allowSignup = false;
  const refused = await verify('google', proof);
  assert.equal(refused.status, 403);
  assert.equal(refused.data.signup_pending_token, undefined);
  assert.equal(refused.data.pending_token, undefined);

  config.auth.methods.google.allowSignup = true;
  config.auth.signupInvites.required = false;
  const open = await verify('google', proof);
  assert.equal(open.status, 400);
  assert.equal(open.data.code, 'username_required');
  assert.ok(open.data.pending_token);
  assert.equal(open.data.signup_pending_token, undefined);

  config.auth.signupInvites.required = true;
  const first = await verify('google', proof);
  assert.equal(first.status, 422);
  assert.equal(first.data.signup_name_required, true);
  assert.equal(first.data.pending_token, undefined);
  const result = await verify('google', {
    signup_pending_token: first.data.signup_pending_token, invite_code: validInvite, name: 'OAuth member',
  }, proofCookie(first));
  assert.equal(result.status, 200);
  assert.deepEqual(calls, Array(3).fill('temporary-provider-code'));
  assert.doesNotMatch(JSON.stringify(attempted), /temporary-provider/);

  const existing = await db.findUserByAuthProvider('google', 'google-account');
  assert.equal(existing.name, 'OAuth member');
});


test('federated signup respects allowSignup and cannot resolve a newly linked legacy identity', async t => {
  const { db, verify, validInvite, attempted } = await setup(t);
  const provider = defaultRegistry.getProvider('nyaitter');
  t.mock.method(provider, 'verify', async (_req, { code }) => ({
    success: true,
    identity: { authProvider: 'nyaitter', externalId: `remote.example.test:${code}`, name: 'Remote member',
      providerDomain: 'remote.example.test', scid: 'UncheckedClaim' },
    profile: { name: 'Remote member', me: 'Remote profile' },
  }));
  assert.equal(provider.canCreateAccount, false);
  config.auth.methods.nyaitter.allowSignup = false;
  const refused = await verify('nyaitter', { code: '42' });
  assert.equal(refused.data.code, 'signup_disabled');
  assert.equal(refused.data.signup_pending_token, undefined);

  config.auth.methods.nyaitter.allowSignup = true;
  const first = await verify('nyaitter', { code: '42' });
  assert.equal(first.status, 422);
  assert.equal(first.data.signup_name_required, false);
  const cookie = proofCookie(first);
  const retry = (challenge) => verify('nyaitter', {
    signup_pending_token: challenge.data.signup_pending_token, invite_code: validInvite,
  }, cookie);
  const existing = await db.createUser({ name: 'Existing remote', provider_domain: 'remote.example.test' });
  await db.linkAuthProvider(existing.id, 'nyaitter', '42', {});
  assert.equal((await retry(first)).data.code, 'signup_pending_invalid');
  assert.equal((await db.getUserSessions(existing.id)).length, 0);
  assert.equal(attempted.length, 0);
});

test('a verified but unlinked passkey does not get a signup continuation', async t => {
  const { verify, attempted } = await setup(t);
  const provider = defaultRegistry.getProvider('passkey');
  t.mock.method(provider, 'verify', async () => ({
    success: true, identity: { authProvider: 'passkey', externalId: 'passkey-fixture' },
  }));
  const result = await verify('passkey', {});
  assert.equal(result.status, 404);
  assert.equal(result.data.code, 'user_not_found');
  assert.equal(result.data.signup_pending_token, undefined);
  assert.equal(attempted.length, 0);
});


test('federated login, account, profile, and search use the numeric local display ID', async t => {
  const { db, verify, read } = await setup(t, { required: false });
  const domains = ['first.example.test', 'second.example.test'];
  t.mock.method(dns, 'lookup', async hostname => {
    assert.ok(domains.includes(hostname));
    return [{ address: '93.184.215.14', family: 4 }];
  });
  t.mock.method(https, 'request', (options, onResponse) => {
    assert.equal(options.path, '/server/auth/nyaitter-auth/token');
    assert.ok(domains.includes(options.hostname));
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {
      const user = { id: 42, name: options.hostname };
      const res = Readable.from([Buffer.from(JSON.stringify({ success: true, user }))]);
      res.statusCode = 200;
      onResponse(res);
    };
    return req;
  });

  // A previously registered account and a new account share the remote ID, not the local identity.
  const existing = await db.createUser({ name: 'Existing member', auth_provider: 'nyaitter',
    external_id: `${domains[0]}:42`, provider_domain: domains[0] });
  await db.updateUserProfile(existing.id, { handle_id: 'existing-member' });
  const login = domain => verify('nyaitter', { code: 'fixture-proof', server_url: `https://${domain}` });
  for (const domain of domains) {
    const response = await login(domain);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    const { id, nyaitter_id, handle_id } = response.data.user;
    assert.equal(nyaitter_id, `#${String(id).padStart(4, '0')}`);
    assert.equal(response.data.user.handle, nyaitter_id);
    if (domain === domains[0]) {
      assert.equal(id, existing.id);
      assert.equal(handle_id, 'existing-member');
    } else {
      assert.notEqual(id, existing.id);
      assert.equal(handle_id, null);
    }
    assert.equal((await login(domain)).data.user.id, id);
    assert.equal((await db.getUserById(id)).external_id, `${domain}:42`);

    const self = await read('/server/auth/me', proofCookie(response));
    const profile = await read(`/server/users/${id}`);
    const search = await read(`/server/users/search?q=${encodeURIComponent(nyaitter_id)}`);
    assert.equal(self.status, 200, JSON.stringify(self.data));
    assert.equal(profile.status, 200, JSON.stringify(profile.data));
    assert.equal(search.status, 200, JSON.stringify(search.data));
    for (const user of [self.data.user, profile.data.user, search.data.users.find(user => user.id === id)]) {
      assert.equal(user.nyaitter_id, nyaitter_id);
      assert.equal(user.handle_id, handle_id);
      assert.equal(user.external_id, undefined);
    }
    assert.equal(self.data.user.handle, handle_id || nyaitter_id);
  }
});
