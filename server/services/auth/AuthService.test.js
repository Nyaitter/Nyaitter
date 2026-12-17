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
    ['email', 'test@example.test'],
  ]);
  const service = new AuthService({ config: { auth: { methods: { email: { enabled: true, allowSignup: false } } } } });

  const result = await service.unlinkProvider('scratch', user.id, db, 'swap_user');
  assert.equal(result.success, true);
  const linked = await service.getLinkedProviders(user.id, db);
  assert.deepEqual(linked.map((p) => p.provider), ['email']);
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

test('利用可能なログイン先が残る場合、作成不可タイプの解除は通る', async () => {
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

test('有効なパスキーしかない場合は最後のパスキー解除を防ぐ', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'legacy_passkey', auth_provider: 'passkey' });
  await db.linkAuthProvider(user.id, 'passkey', 'device-only-key', {});
  await db.linkAuthProvider(user.id, 'github', '123456', {});
  const service = new AuthService({ config: { auth: { methods: { passkey: { enabled: true } } } } });
  await assert.rejects(service.unlinkProvider('passkey', user.id, db, 'device-only-key'),
    err => err.code === 'cannot_unlink_last_provider');
  assert.ok(await db.findUserByAuthProvider('passkey', 'device-only-key'));
});

test('異なる認証方法を並行して解除しても使える方法が残る', async () => {
  const db = new InMemoryAdapter();
  const user = await makeUser(db, 'parallel_user', [
    ['scratch', 'parallel_user'],
    ['email', 'parallel@example.test'],
    ['github', '123456'],
  ]);
  const service = new AuthService({ config: { auth: { methods: { email: { enabled: true } } } } });
  const results = await Promise.allSettled([
    service.unlinkProvider('scratch', user.id, db),
    service.unlinkProvider('email', user.id, db),
  ]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected']);
  assert.equal(results[1].reason.code, 'cannot_unlink_last_signup_provider');
  const linked = await service.getLinkedProviders(user.id, db);
  assert.deepEqual(linked.filter(p => p.canSignIn).map(p => p.provider), ['email']);
});

test('GitHub ログインを有効にし OAuth を設定した場合は既存の連携を利用できる', async () => {
  const db = new InMemoryAdapter();
  const user = await makeUser(db, 'github_login_user', [['github', '4321']]);
  const github = { enabled: true, clientId: 'fixture-id' };
  const service = new AuthService({ config: { auth: { methods: { github } } } });
  const linked = () => service.getLinkedProviders(user.id, db);
  assert.equal((await linked()).find(p => p.provider === 'github').canSignIn, false);
  github.clientSecret = 'fixture-secret';
  assert.equal((await linked()).find(p => p.provider === 'github').canSignIn, true);
  assert.equal((await service.unlinkProvider('scratch', user.id, db, 'different_account')).deleted, false);
  assert.equal((await db.getUserById(user.id)).scid, 'github_login_user');
  assert.equal((await service.unlinkProvider('scratch', user.id, db, 'github_login_user')).success, true);
  assert.deepEqual((await linked()).map(p => p.provider), ['github']);
});
