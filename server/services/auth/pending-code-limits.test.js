'use strict';

// 認証コードとパスキーの保留を際限なく溜められないことの回帰テスト。
// Scratch認証の保留コードと同じく、期限切れを掃除したうえで古いものから
// 落として総量を抑える。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const EmailService = require('./EmailService');
const WhatsAppCodeService = require('./WhatsAppCodeService');
const AttenCodeService = require('./AttenCodeService');
const PasskeyAuthProvider = require('./providers/PasskeyAuthProvider');

test('メール認証コードの保留総量に上限がある', () => {
  const service = new EmailService({ maxPendingCodes: 3 });
  let last;
  for (let i = 0; i < 5; i += 1) last = service.generateCode(`user${i}@example.com`);
  assert.equal(service.pendingCodes.size, 3);
  assert.equal(service.verifyCode('user4@example.com', last.code, { sessionToken: last.sessionToken }).success, true);
  clearInterval(service.cleanupInterval);
});

test('WhatsApp認証コードの保留総量に上限がある', () => {
  const service = new WhatsAppCodeService({ maxPendingCodes: 3 });
  for (let i = 0; i < 5; i += 1) service.generateCode(`+81900000000${i}`);
  assert.equal(service.pendingCodes.size, 3);
  clearInterval(service.cleanupInterval);
});

test('Atten認証コードの保留総量に上限がある', () => {
  const service = new AttenCodeService({ maxPendingCodes: 3 });
  for (let i = 0; i < 5; i += 1) service.generateCode(`user${i}`);
  assert.equal(service.pendingCodes.size, 3);
  clearInterval(service.cleanupInterval);
});

test('パスキーの保留チャレンジ総量に上限がある', () => {
  const provider = new PasskeyAuthProvider({ maxPendingChallenges: 3 });
  let last;
  for (let i = 0; i < 5; i += 1) last = provider.generateChallenge('example.com');
  assert.equal(provider.pendingChallenges.size, 3);
  assert.ok(provider.consumeChallenge(last));
});
