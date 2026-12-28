'use strict';

// 投稿信頼の同期: 短い窓でのデバウンス集約・同一スコープの置換省略・v2 ランクの再利用。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const reputation = require('./ReputationService');
const config = require('../config');

async function setup({ ageDays = 60, v2Enabled = false } = {}) {
  config.reputation.v2.enabled = v2Enabled;
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  db.users.get(author.id).created_at = new Date(Date.now() - ageDays * 86400000);
  const post = await db.createPost({ userId: author.id, content: 'hello' });
  const fan = await db.createUser({ name: 'fan' });
  db.users.get(fan.id).created_at = new Date(Date.now() - ageDays * 86400000);
  return { db, author, post, fan };
}

test('syncPostTrust は同じ投稿の連続呼び出しをまとめ、flush で計算する', async (t) => {
  const prev = { enabled: config.reputation.v2.enabled, shadow: config.reputation.v2.shadow };
  t.after(() => { config.reputation.v2.enabled = prev.enabled; config.reputation.v2.shadow = prev.shadow; });
  const { db, author, post, fan } = await setup();
  await db.toggleLike(fan.id, post.id);

  await reputation.syncPostTrust(db, post.id);
  assert.equal(db.reputationEvents?.get(`post-trust:${post.id}`), undefined, '呼び出し直後はまだ計算しない');
  await reputation.syncPostTrust(db, post.id);
  await reputation.flushPostTrust(db);

  const events = db.reputationEvents.get(`post-trust:${post.id}`) || [];
  assert.equal(events.length, 1);
  assert.equal(Number(events[0].userId), Number(author.id));
  assert.ok(Number(events[0].amount) > 0);
  assert.deepEqual(db.reputationEvents.get(`post-trust-penalty:${post.id}`), []);
});

test('正規化後の証拠が同じならスコープ置換を省略する', async (t) => {
  const prev = { enabled: config.reputation.v2.enabled, shadow: config.reputation.v2.shadow };
  t.after(() => { config.reputation.v2.enabled = prev.enabled; config.reputation.v2.shadow = prev.shadow; });
  const { db, post, fan } = await setup();
  await db.toggleLike(fan.id, post.id);

  let v1Writes = 0;
  const originalReplace = db.replaceReputationEvents.bind(db);
  db.replaceReputationEvents = async (...args) => { v1Writes += 1; return originalReplace(...args); };
  let v2Writes = 0;
  const originalTrustReplace = db.replaceTrustScope.bind(db);
  db.replaceTrustScope = async (...args) => { v2Writes += 1; return originalTrustReplace(...args); };

  await reputation.syncPostTrust(db, post.id, { immediate: true });
  assert.equal(v1Writes, 2);
  assert.equal(v2Writes, 2);

  await reputation.syncPostTrust(db, post.id, { immediate: true });
  assert.equal(v1Writes, 2, '同じ内容の v1 置換は走らない');
  assert.equal(v2Writes, 2, '同じ内容の v2 置換は走らない');

  // 空の post-trust-penalty だけ変わらず、反応が変わった分だけ置き換える。
  const fan2 = await db.createUser({ name: 'fan2' });
  db.users.get(fan2.id).created_at = new Date(Date.now() - 60 * 86400000);
  await db.toggleLike(fan2.id, post.id);
  await reputation.syncPostTrust(db, post.id, { immediate: true });
  assert.equal(v1Writes, 3, '反応があったスコープだけ置換する');
  assert.equal(v2Writes, 3);
});

test('v2 読み替え中は計算済みランクを使い、保存ランクの再取得を省く', async (t) => {
  const prev = { enabled: config.reputation.v2.enabled, shadow: config.reputation.v2.shadow };
  t.after(() => { config.reputation.v2.enabled = prev.enabled; config.reputation.v2.shadow = prev.shadow; });
  const { db, post, fan } = await setup({ v2Enabled: true });
  await db.toggleLike(fan.id, post.id);

  let profileReads = 0;
  const originalProfile = db.getReputationProfile.bind(db);
  db.getReputationProfile = async (...args) => { profileReads += 1; return originalProfile(...args); };

  await reputation.syncPostTrust(db, post.id, { immediate: true });
  assert.equal(profileReads, 0);
  const factors = (db.trustFactors.get(`post-trust:${post.id}`) || []).filter(f => f.status === 'active');
  assert.equal(factors.length, 1);
});
