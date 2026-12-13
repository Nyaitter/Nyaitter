'use strict';

// 候補72: 認証コードは検証時に消費され、1回だけ使えること。
// 並行ログイン2回・失敗後の逐次再利用のどちらでも2回目は失敗する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');
const AuthService = require('./AuthService');
const { AuthProviderRegistry } = require('./AuthProviderRegistry');

const CONFIG = {
  auth: {
    methods: {
      email: { enabled: true },
      whatsapp: { enabled: true, phoneNumberId: 'x', accessToken: 'x', templateName: 'x' },
      atten: { enabled: true, accessToken: 'test-token', refreshToken: 'test-refresh', apiBaseUrl: 'https://api.example.invalid' },
    },
  },
};

function makeService() {
  const registry = new AuthProviderRegistry();
  return { service: new AuthService({ registry, config: CONFIG }), registry };
}

async function login(service, db, provider, payload) {
  return service.verifyAndResolveUser(provider, null, payload, {
    config: CONFIG,
    db,
    payload,
    req: null,
    verifyTurnstile: null,
  });
}

test('メール: 同じコードでの並行ログインは1回だけ成功する', async () => {
  const { service, registry } = makeService();
  const db = new InMemoryAdapter();
  const email = 'double@example.com';
  const user = await db.createUser({ scid: null, name: 'doubleuser', auth_provider: 'email' });
  await db.linkAuthProvider(user.id, 'email', email, {});
  const provider = registry.getProvider('email');
  const { code, sessionToken } = provider.emailService.generateCode(email, { expiryMinutes: 10, codeLength: 6 });
  const payload = { email, code, session_token: sessionToken, name: 'doubleuser' };

  const results = await Promise.allSettled([
    login(service, db, 'email', payload),
    login(service, db, 'email', payload),
  ]);
  const succeeded = results.filter((r) => r.status === 'fulfilled');
  assert.equal(succeeded.length, 1);
  assert.equal(succeeded[0].value.user.id, user.id);
});

test('メール: 解決に失敗したあと、同じコードでの再試行はできない', async () => {
  const { service, registry } = makeService();
  const db = new InMemoryAdapter();
  const email = 'retry@example.com';
  const provider = registry.getProvider('email');
  const { code, sessionToken } = provider.emailService.generateCode(email, { expiryMinutes: 10, codeLength: 6 });

  await assert.rejects(
    () => login(service, db, 'email', { email, code, session_token: sessionToken }),
    (err) => err.code === 'username_required',
  );
  await assert.rejects(
    () => login(service, db, 'email', { email, code, session_token: sessionToken, name: 'retryuser' }),
    (err) => err.status === 400,
  );
});

test('WhatsApp: 同じコードでの並行ログインは1回だけ成功する', async () => {
  const { service, registry } = makeService();
  const db = new InMemoryAdapter();
  const phone = '+819012345678';
  const user = await db.createUser({ scid: null, name: 'wauser', auth_provider: 'whatsapp' });
  await db.linkAuthProvider(user.id, 'whatsapp', phone, {});
  const provider = registry.getProvider('whatsapp');
  const { code, sessionToken } = provider.codeService.generateCode(phone, { expiryMinutes: 10, codeLength: 6 });
  const payload = { phone, code, session_token: sessionToken, name: 'wauser' };

  const results = await Promise.allSettled([
    login(service, db, 'whatsapp', payload),
    login(service, db, 'whatsapp', payload),
  ]);
  const succeeded = results.filter((r) => r.status === 'fulfilled');
  assert.equal(succeeded.length, 1);
  assert.equal(succeeded[0].value.user.id, user.id);
});

test('Atten: 同じコードでの並行ログインは1回だけ成功する', async () => {
  const { service, registry } = makeService();
  const db = new InMemoryAdapter();
  const attenId = 'attenuser';
  const user = await db.createUser({ scid: null, name: 'attenuser', auth_provider: 'atten' });
  await db.linkAuthProvider(user.id, 'atten', attenId, {});
  const provider = registry.getProvider('atten');
  const { code, sessionToken } = provider.codeService.generateCode(attenId, { expiryMinutes: 10, codeLength: 6 });
  const payload = { attenId, code, session_token: sessionToken, name: 'attenuser' };

  const results = await Promise.allSettled([
    login(service, db, 'atten', payload),
    login(service, db, 'atten', payload),
  ]);
  const succeeded = results.filter((r) => r.status === 'fulfilled');
  assert.equal(succeeded.length, 1);
  assert.equal(succeeded[0].value.user.id, user.id);
});
