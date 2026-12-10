'use strict';

// アカウントを作成できる認証方法を最低1つ残すルールのテスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');
const AuthService = require('./AuthService');

async function makeUser(db, scid, links) {
  const user = await db.createUser({ scid, name: scid, auth_provider: 'scratch' });
  for (const [provider, providerUserId] of links) {
    await db.linkAuthProvider(user.id, provider, providerUserId, {});
  }
  return user;
}

test('最後の作成可能メソッドは解除できない', async () => {
  const db = new InMemoryAdapter();
  const user = await makeUser(db, 'only_scratch', [
    ['scratch', 'only_scratch'],
    ['passkey', 'cred-1'],
  ]);
  const service = new AuthService({ config: {} });

  await assert.rejects(
    service.unlinkProvider('scratch', user.id, db, 'only_scratch'),
    (err) => err.code === 'cannot_unlink_last_signup_provider',
  );
});

test('作成可能メソッドが残る解除は通る', async () => {
  const db = new InMemoryAdapter();
  const user = await makeUser(db, 'swap_user', [
    ['scratch', 'swap_user'],
    ['atten', 'swap_user'],
  ]);
  const service = new AuthService({ config: {} });

  const result = await service.unlinkProvider('scratch', user.id, db, 'swap_user');
  assert.equal(result.success, true);
  const linked = await service.getLinkedProviders(user.id, db);
  assert.deepEqual(linked.map((p) => p.provider), ['atten']);
});

test('作成不可タイプだけの解除は通る', async () => {
  const db = new InMemoryAdapter();
  const user = await makeUser(db, 'passkey_user', [
    ['scratch', 'passkey_user'],
    ['passkey', 'cred-2'],
    ['nyaitter', 'remote.example:1'],
  ]);
  const service = new AuthService({ config: {} });

  const passkeyResult = await service.unlinkProvider('passkey', user.id, db, 'cred-2');
  assert.equal(passkeyResult.success, true);
  const nyaitterResult = await service.unlinkProvider('nyaitter', user.id, db, 'remote.example:1');
  assert.equal(nyaitterResult.success, true);
});

test('作成可能メソッドが無い既存アカウントでも作成不可タイプの解除は通る', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'legacy', auth_provider: 'passkey' });
  await db.linkAuthProvider(user.id, 'passkey', 'cred-3', {});
  await db.linkAuthProvider(user.id, 'nyaitter', 'remote.example:2', {});
  const service = new AuthService({ config: {} });

  const result = await service.unlinkProvider('passkey', user.id, db, 'cred-3');
  assert.equal(result.success, true);
});

test('連携一覧に作成可能かどうかが含まれる', async () => {
  const db = new InMemoryAdapter();
  const user = await makeUser(db, 'listed_user', [
    ['scratch', 'listed_user'],
    ['passkey', 'cred-4'],
  ]);
  const service = new AuthService({ config: {} });

  const linked = await service.getLinkedProviders(user.id, db);
  const byProvider = Object.fromEntries(linked.map((p) => [p.provider, p.canCreateAccount]));
  assert.deepEqual(byProvider, { scratch: true, passkey: false });
});
