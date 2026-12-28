'use strict';

// リアルタイムの機能判定が実効ポリシーの短いキャッシュを共有し、
// 接続中のメッセージごとにプロフィールを読み直さないこと。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { enforceRealtimeAccess } = require('./featureAccess');
const { buildPolicy } = require('./reputationPolicy');

test('enforceRealtimeAccess は実効ポリシーのキャッシュを再利用する', async () => {
  const policy = buildPolicy({});
  let profileReads = 0;
  let userReads = 0;
  const db = {
    async getUserById(id) { userReads += 1; return { id, freeze: null, account_operation: null, admin: false }; },
    async getReputationProfile(id) { profileReads += 1; return { trust: { score: 300, rank: 'Credible' } }; },
  };
  const message = { type: 'call:ring', kind: 'dm' };
  assert.equal(await enforceRealtimeAccess(db, { id: 42 }, message, policy), true);
  assert.equal(await enforceRealtimeAccess(db, { id: 42 }, message, policy), true);
  assert.equal(profileReads, 1, 'プロフィールは30秒キャッシュから読む');
  assert.equal(userReads, 2, '凍結・停止の確認は毎回行う');
});

test('enforceRealtimeAccess はゲスト・凍結・管理者の判定を従来どおり保つ', async () => {
  const policy = buildPolicy({});
  assert.equal(await enforceRealtimeAccess({}, { guest: true }, { type: 'call:ring' }, policy), true);
  const frozen = { async getUserById() { return { id: 1, freeze: 'frozen' }; } };
  assert.equal(await enforceRealtimeAccess(frozen, { id: 1 }, { type: 'call:ring' }, policy), false);
  const admin = { async getUserById() { return { id: 1, admin: true }; } };
  assert.equal(await enforceRealtimeAccess(admin, { id: 1 }, { type: 'call:ring' }, policy), true);
  const b = { async getUserById() { return { id: 1, freeze: null }; }, async getReputationProfile() { return { trust: { score: -100 }, ban: { score: 1 } }; } };
  assert.equal(await enforceRealtimeAccess(b, { id: 1 }, { type: 'call:ring' }, policy), false);
});
