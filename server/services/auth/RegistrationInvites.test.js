'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRegistrationUser, generateSignupInvite, hashSignupInvite } = require('./RegistrationInvites');
const ScratchAuthProvider = require('./providers/ScratchAuthProvider');
const NyaitterAuthProvider = require('./providers/NyaitterAuthProvider');

const inviteMode = { auth: { signupInvites: { required: true } } };
const authResult = { identity: { authProvider: 'scratch', scid: 'newuser', name: 'New User' } };
const known = { id: 42 };
const context = (code, config = inviteMode) => ({ config, payload: code == null ? {} : { invite_code: code } });

test('existing sessions via provider identity do not require the invite or create a user', async () => {
  const provider = new ScratchAuthProvider();
  const db = { findUserByAuthProvider: async () => known };
  assert.equal(await provider.resolveUser(db, authResult, context()), known);
});

test('required mode rejects missing, malformed and unavailable invites without plain account creation', async () => {
  const calls = [];
  const db = {
    createUser: async () => { throw new Error('must not use ordinary registration'); },
    async createUserWithSignupInvite(_, digest) { calls.push(digest); return null; },
  };
  await assert.rejects(createRegistrationUser(db, {}, context()), { code: 'signup_invite_required', status: 422 });
  await assert.rejects(createRegistrationUser(db, {}, context({ code: 'bogus' })), { code: 'signup_invite_invalid', status: 422 });
  assert.deepEqual(calls, []);
  const code = generateSignupInvite();
  await assert.rejects(createRegistrationUser(db, {}, context(code)), { code: 'signup_invite_invalid', status: 422 });
  assert.deepEqual(calls, [hashSignupInvite(code)]);
  assert.equal(calls[0].length, 64);
  await assert.rejects(createRegistrationUser({}, {}, context(code)), { code: 'signup_unavailable', status: 503 });
});

test('base and federated providers give atomic creation only the digest and initial verified identity', async () => {
  const code = generateSignupInvite();
  let n = 0;
  const db = {
    findUserByAuthProvider: async () => null,
    async createUserWithSignupInvite(userData, digest, identity) {
      assert.equal(digest, hashSignupInvite(code));
      assert.equal(identity.provider, userData.auth_provider);
      assert.equal(typeof identity.providerUserId, 'string');
      n++;
      return known;
    },
    linkAuthProvider: async () => assert.fail('initial link belongs inside invited signup'),
  };
  const base = new ScratchAuthProvider();
  assert.equal(await base.resolveUser(db, authResult, context(code)), known);
  const federated = new NyaitterAuthProvider();
  assert.equal(await federated.resolveUser(db, {
    identity: { authProvider: 'nyaitter', externalId: 'remote-nyaitter.example:123', providerDomain: 'remote-nyaitter.example', name: 'Remote member' },
  }, context(code)), known);
  assert.equal(n, 2);
});

test('optional mode leaves ordinary signup unchanged; invite cannot enable a disabled provider', async () => {
  const db = { findUserByAuthProvider: async () => null, createUser: async () => known };
  const provider = new ScratchAuthProvider();
  assert.equal(await provider.resolveUser(db, authResult, context(undefined, {})), known);
  await assert.rejects(provider.resolveUser(db, authResult, context(generateSignupInvite(), {
    auth: { signupInvites: { required: true }, methods: { scratch: { allowSignup: false } } },
  })), { code: 'signup_disabled', status: 403 });
});

test('OAuth does not issue an ordinary pending login token from an invited signup', async () => {
  const Google = require('./providers/GoogleAuthProvider');
  const provider = new Google();
  const cfg = { auth: {
    signupInvites: { required: true },
    methods: { google: { enabled: true, clientId: 'fixture', clientSecret: 'isolated-test-secret' } },
  } };
  const db = { findUserByAuthProvider: async () => null };
  const verified = { success: true, identity: { authProvider: 'google', externalId: 'fixture', name: 'Name' } };
  await assert.rejects(provider.resolveUser(db, verified, { config: cfg, payload: {} }), error => {
    assert.equal(error.code, 'signup_invite_required');
    assert.equal(error.signupNameRequired, true);
    assert.equal(error.pendingToken, undefined);
    return true;
  });
});
