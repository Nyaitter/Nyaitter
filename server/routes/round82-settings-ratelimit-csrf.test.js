'use strict';

// 第82ラウンドC: 本人以外への私的設定と非公開リアクション一覧の露出、
// IPv6 アドレス回転による接続元制限の回避、session Cookie の CSRF 対象漏れを防ぐ。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { serializeUser } = require('../utils/serialize');
const { createRateLimiter } = require('../middleware/rateLimit');
const { csrfProtection } = require('../middleware/auth');
const { createWsUpgradeRateLimiter } = require('../utils/wsUpgradeRateLimit');

function stubDb() {
  return {
    getReputationProfiles: async () => ({}),
    getUserAccountState: async () => ({
      follow: [11, 12],
      like: [21],
      star: [31],
      pin: 41,
      group_badges: [],
    }),
    getMuteIds: async () => [51],
    getNotifications: async () => [],
    getUnreadNotificationCount: async () => 0,
  };
}

function targetUser(settings = {}) {
  return {
    id: 2,
    name: 'target',
    settings: {
      lock: true,
      presence_status: 'online',
      presence_text: 'hello',
      dm_permission: 'everyone',
      ng_words: ['secret-word'],
      reject_unknown_login: true,
      user_notifications: { 9: 'all' },
      imposter: { parent_id: 7, members: [{ user_id: 8, role: 'editor' }] },
      ...settings,
    },
    block: [61],
  };
}

test('本人以外には私的設定と非公開のフォロー・いいね・スター一覧を返さない', async () => {
  const db = stubDb();
  const other = await serializeUser(db, targetUser(), null, 'http://localhost');
  assert.equal(other.settings.ng_words, undefined);
  assert.equal(other.settings.reject_unknown_login, undefined);
  assert.equal(other.settings.user_notifications, undefined);
  assert.equal(other.settings.imposter, undefined);
  assert.equal(other.settings.lock, true);
  assert.equal(other.settings.presence_text, 'hello');
  assert.equal(other.settings.dm_permission, 'everyone');
  assert.deepEqual(other.follow, []);
  assert.deepEqual(other.like, []);
  assert.deepEqual(other.star, []);
  assert.equal(other.pin, 41);
  assert.deepEqual(other.block, []);
  assert.deepEqual(other.mute, []);

  const shown = await serializeUser(
    db,
    targetUser({ show_follow: true, show_like: true, show_star: true }),
    99,
    'http://localhost',
  );
  assert.deepEqual(shown.follow, [11, 12]);
  assert.deepEqual(shown.like, [21]);
  assert.deepEqual(shown.star, [31]);
});

test('本人には従来どおり私的設定と一覧を返す', async () => {
  const self = await serializeUser(stubDb(), targetUser(), 2, 'http://localhost');
  assert.deepEqual(self.settings.ng_words, ['secret-word']);
  assert.equal(self.settings.reject_unknown_login, true);
  assert.deepEqual(self.follow, [11, 12]);
  assert.deepEqual(self.like, [21]);
  assert.deepEqual(self.star, [31]);
  assert.deepEqual(self.block, [61]);
  assert.deepEqual(self.mute, [51]);
});

function rateLimitResult(limiter, remoteAddress) {
  return new Promise((resolve) => {
    const req = {
      headers: {},
      socket: { remoteAddress },
      app: { locals: {} },
    };
    const res = {
      statusCode: 200,
      setHeader() {},
      status(code) { this.statusCode = code; return this; },
      json() { resolve(this.statusCode); return this; },
    };
    limiter(req, res, () => resolve(200));
  });
}

test('同じ IPv6 /64 内のアドレス回転で接続元制限を回避できない', async () => {
  const limiter = createRateLimiter({ windowMs: 60000, max: 2 });
  assert.equal(await rateLimitResult(limiter, '2001:db8:1:2::1'), 200);
  assert.equal(await rateLimitResult(limiter, '2001:db8:1:2::2'), 200);
  assert.equal(await rateLimitResult(limiter, '2001:db8:1:2:ffff::3'), 429);
  // 別の /64 と IPv4 は従来どおり別枠になる。
  assert.equal(await rateLimitResult(limiter, '2001:db8:1:3::1'), 200);
  assert.equal(await rateLimitResult(limiter, '192.0.2.1'), 200);
  assert.equal(await rateLimitResult(limiter, '192.0.2.2'), 200);
});

test('WebSocket アップグレード制限も IPv6 /64 単位で数える', () => {
  const limiter = createWsUpgradeRateLimiter();
  for (let i = 1; i <= 60; i++) {
    assert.equal(limiter.check(`2001:db8:9:9::${i.toString(16)}`), true);
  }
  assert.equal(limiter.check('2001:db8:9:9::ffff'), false);
  assert.equal(limiter.check('2001:db8:9:a::1'), true);
});

function csrfResult(headers) {
  return new Promise((resolve) => {
    const req = {
      method: 'POST',
      protocol: 'https',
      headers,
      get: (name) => (name.toLowerCase() === 'host' ? 'example.test' : headers[name.toLowerCase()]),
    };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json() { resolve(this.statusCode); return this; },
    };
    csrfProtection(req, res, () => resolve(200));
  });
}

test('session Cookie で認証される要求もクロスオリジン状態変更を拒否する', async () => {
  assert.equal(await csrfResult({
    cookie: 'session=abc',
    origin: 'https://evil.example',
  }), 403);
  assert.equal(await csrfResult({
    cookie: 'session=abc',
    origin: 'https://example.test',
  }), 200);
  assert.equal(await csrfResult({
    origin: 'https://evil.example',
  }), 200);
});
