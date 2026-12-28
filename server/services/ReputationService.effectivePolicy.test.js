'use strict';

// effectivePolicy キャッシュの退避改善の回帰テスト。
// 上限超過時に全消しせず、古い順（LRU風）に一部だけ追い出し、参照した項目を新しい順へ移す。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const reputation = require('./ReputationService');

function makeDb() {
  let calls = 0;
  return {
    get calls() { return calls; },
    async getReputationProfile() {
      calls += 1;
      return { trust: { score: 0, rank: 'Neutral' } };
    },
  };
}

test('effectivePolicy キャッシュは上限超過時に全消しせず古い順に一部だけ追い出す', async () => {
  const db = makeDb();
  for (let i = 1; i <= 2000; i += 1) {
    await reputation.effectivePolicy(db, { id: i });
  }
  assert.equal(db.calls, 2000);

  // 参照した項目は新しい位置へ移る（LRU風）。
  await reputation.effectivePolicy(db, { id: 1 });
  assert.equal(db.calls, 2000, 'キャッシュヒット');

  // 2001件目で上限を超える。全消しではなく、古い順の一部だけを追い出す。
  await reputation.effectivePolicy(db, { id: 2001 });
  assert.equal(db.calls, 2001);

  // 直近に参照した 1 と新しい 2001・1500 は残る。
  await reputation.effectivePolicy(db, { id: 1 });
  await reputation.effectivePolicy(db, { id: 1500 });
  await reputation.effectivePolicy(db, { id: 2001 });
  assert.equal(db.calls, 2001, '新しい項目は追い出されていない');

  // 最も古い方（2）は追い出されているので再取得になる。
  await reputation.effectivePolicy(db, { id: 2 });
  assert.equal(db.calls, 2002, '古い項目は追い出される');

  // 明示的な無効化は従来どおり効く。
  reputation.invalidateEffectivePolicy(db, 1);
  await reputation.effectivePolicy(db, { id: 1 });
  assert.equal(db.calls, 2003);
});

test('effectivePolicy キャッシュの全消し相当の規模でも直近の項目は保持される', async () => {
  const db = makeDb();
  for (let i = 1; i <= 2400; i += 1) {
    await reputation.effectivePolicy(db, { id: i });
  }
  const callsAfterFill = db.calls;
  await reputation.effectivePolicy(db, { id: 2400 });
  await reputation.effectivePolicy(db, { id: 2300 });
  assert.equal(db.calls, callsAfterFill, '直近の項目はキャッシュに残る');
  await reputation.effectivePolicy(db, { id: 1 });
  assert.equal(db.calls, callsAfterFill + 1, '最初期の項目は追い出されている');
});
