'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getAuthenticatedPrincipal } = require('./auth');
const SessionManager = require('../services/auth/SessionManager');

function createDb(user) {
  const db = {
    calls: { sessionLookup: 0, userById: 0 },
    sessionValid: Boolean(user),
    async getUserBySessionToken() {
      db.calls.sessionLookup += 1;
      return db.sessionValid && user ? { ...user } : null;
    },
    async getUserById() {
      db.calls.userById += 1;
      return user;
    },
  };
  return db;
}

function requestFor(db, token) {
  return {
    headers: { cookie: `nyaitter_session=${token}` },
    app: { locals: { dbAdapter: db } },
  };
}

test('同じセッションの続けての要求は sessions を引き直さず利用者キャッシュから解決する', async () => {
  const user = { id: 42, name: 'cache-user', admin: false };
  const db = createDb(user);
  const first = await getAuthenticatedPrincipal(requestFor(db, 'token-cache-hit-1'));
  assert.equal(first.id, 42);
  assert.equal(first.tokenType, 'session');
  assert.equal(db.calls.sessionLookup, 1);

  const second = await getAuthenticatedPrincipal(requestFor(db, 'token-cache-hit-1'));
  assert.equal(second.id, 42);
  assert.equal(db.calls.sessionLookup, 1, 'cached token does not query sessions again');
  assert.equal(db.calls.userById, 1, 'user comes from getUserById cache');
});

test('セッション失効の通知でキャッシュを捨て、次の要求は database で確認する', async () => {
  const user = { id: 43, name: 'revoked-user', admin: false };
  const db = createDb(user);
  await getAuthenticatedPrincipal(requestFor(db, 'token-revoke-1'));
  assert.equal(db.calls.sessionLookup, 1);

  SessionManager.notifySessionsInvalidated();

  await getAuthenticatedPrincipal(requestFor(db, 'token-revoke-1'));
  assert.equal(db.calls.sessionLookup, 2, 'invalidated cache is rebuilt from the session row');
});

test('期限切れのキャッシュは sessions を確認し、無効なトークンは覚えない', async () => {
  const user = { id: 44, name: 'expiring-user', admin: false };
  const db = createDb(user);
  const token = 'token-ttl-1';
  const first = await getAuthenticatedPrincipal(requestFor(db, token));
  assert.equal(first.id, 44);
  assert.equal(db.calls.sessionLookup, 1);

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 31 * 1000;
    await getAuthenticatedPrincipal(requestFor(db, token));
  } finally {
    Date.now = realNow;
  }
  assert.equal(db.calls.sessionLookup, 2);

  const missingDb = createDb(null);
  const invalid = await getAuthenticatedPrincipal(requestFor(missingDb, 'token-missing-1'));
  assert.equal(invalid, null);
  await getAuthenticatedPrincipal(requestFor(missingDb, 'token-missing-1'));
  assert.equal(missingDb.calls.sessionLookup, 2, 'unknown tokens are never cached');
});

test('利用者が見つからなくなったキャッシュは捨ててセッションを確認し直す', async () => {
  const user = { id: 45, name: 'deleted-user', admin: false };
  const db = createDb(user);
  await getAuthenticatedPrincipal(requestFor(db, 'token-deleted-1'));
  assert.equal(db.calls.sessionLookup, 1);

  db.getUserById = async () => {
    db.calls.userById += 1;
    return null;
  };
  db.sessionValid = false;
  const result = await getAuthenticatedPrincipal(requestFor(db, 'token-deleted-1'));
  assert.equal(result, null);
  assert.equal(db.calls.sessionLookup, 2);
});
