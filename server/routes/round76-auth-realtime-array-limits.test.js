'use strict';

// 第76ラウンドC: 認可トークン交換の制限経路、リアルタイム購読IDの形式、
// 一括配列の走査上限の残面を防ぐ。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const RealtimeMembershipCache = require('../utils/RealtimeMembershipCache');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const { isAuthAttemptPath } = require('../middleware/rateLimit');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const { normalizePermissionList } = require('../services/GroupService');

const UUID = '123e4567-e89b-42d3-a456-426614174000';

test('トークン交換はどのマウント経路でも認証試行として数える', () => {
  // /auth 配下の相対パス
  assert.equal(isAuthAttemptPath('/nyaitter-auth/token'), true);
  // /nyaitter-auth と /internal/extensions 配下の相対パス
  assert.equal(isAuthAttemptPath('/token', { tokenExchangeOnly: true }), true);
  assert.equal(isAuthAttemptPath('/initiate', { tokenExchangeOnly: true }), false);
  assert.equal(isAuthAttemptPath('/userinfo', { tokenExchangeOnly: true }), false);
});

test('長すぎる参加確認キーはキャッシュに保持しない', async () => {
  const cache = new RealtimeMembershipCache();
  let loads = 0;
  const loader = async () => { loads += 1; return null; };
  const hugeKey = `space:${'x'.repeat(60000)}`;
  await cache.lookup(hugeKey, loader);
  await cache.lookup(hugeKey, loader);
  assert.equal(loads, 2);
  assert.equal(cache.entries.size, 0);
  // 通常のキーは従来どおり保持する。
  await cache.lookup(`space:${UUID}`, loader);
  await cache.lookup(`space:${UUID}`, loader);
  assert.equal(loads, 3);
  assert.equal(cache.entries.size, 1);
});

test('形式の違うスペース・グループ購読は保持しない', () => {
  const manager = new ConnectionManager();
  const socket = { readyState: 1, send() {}, close() {} };
  manager.subscribeToSpace(1, 'x'.repeat(60000));
  assert.equal(manager.spaceSubscriptionsByUser.size, 0);
  manager.subscribeToSpace(1, UUID);
  assert.deepEqual([...manager.spaceSubscriptionsByUser.get(1)], [UUID]);

  manager.subscribeTimeline(1, socket, `group:${'x'.repeat(60000)}`);
  assert.equal(manager.socketsByTimelineStream.size, 0);
  manager.subscribeTimeline(1, socket, `group:${UUID}`);
  assert.equal(manager.socketsByTimelineStream.size, 1);
  manager.subscribeTimeline(1, socket, 'following');
  assert.equal(manager.socketsByTimelineStream.size, 2);

  const roster = manager.joinSpaceVoice(1, 'x'.repeat(60000), UUID, socket);
  assert.deepEqual(roster, []);
  assert.equal(manager.spaceVoiceRosters.size, 0);
});

test('スコープと権限の一括配列は走査上限を超えると拒否する', async () => {
  const manager = new NyaitterAuthManager({});
  const hugeScopes = Array(60000).fill('profile:read');
  assert.throws(
    () => manager.normalizeRequestedScopes(hugeScopes),
    (error) => error.status === 400,
  );
  assert.equal(manager.normalizeRequestedScopes(['profile:read']).length, 1);

  assert.equal(normalizePermissionList(Array(60000).fill('post')), null);
  assert.deepEqual(normalizePermissionList(['post', 'post']), ['post']);

  await assert.rejects(
    () => manager.updateAuthorizedAppScopes(1, 1, hugeScopes, {
      async getAuthorizedAppById() { return { id: 1 }; },
      async updateAuthorizedAppScopes() { throw new Error('must not be called'); },
    }),
    (error) => error.status === 400,
  );
});
