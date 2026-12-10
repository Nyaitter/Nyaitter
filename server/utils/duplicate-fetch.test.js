'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { serializeUser, serializePublicProfile, clearUserBriefCache } = require('./serialize');
const { getUrlCard, clearUrlCardCache } = require('../services/UrlCardService');
const { listAccessibleImpostersForOperators } = require('../services/ImposterService');
const ImageNormalizingStorageAdapter = require('../adapters/storage/ImageNormalizingStorageAdapter');
const D1Adapter = require('../adapters/database/d1/D1Adapter');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function badgeDb({ batchFails = false } = {}) {
  const counts = { badgeBatch: 0, userGroups: 0 };
  return {
    counts,
    getReputationProfiles: async (ids) => Object.fromEntries(ids.map((id) => [id, {}])),
    getPublicProfileStats: async () => ({
      followingCount: 0, followerCount: 0, postCount: 0, mediaCount: 0, pinnedPostId: null,
    }),
    getUserAccountState: async () => ({ follow: [], like: [], star: [], pin: null }),
    getUsersGroupBadgesBatch: async (ids) => {
      counts.badgeBatch += 1;
      if (batchFails) throw new Error('batch unavailable');
      return new Map(ids.map((id) => [Number(id), []]));
    },
    getUserGroups: async () => {
      counts.userGroups += 1;
      return [{
        id: 'g1', name: 'group', icon_data: 'data:image/png;base64,AAAA', visibility: 'open',
      }];
    },
  };
}

test('バッジが無いプロフィールは所属グループを取り直さない', async () => {
  clearUserBriefCache();
  const db = badgeDb();
  const profile = await serializePublicProfile(db, { id: 710001, name: 'u', settings: {} }, null);
  assert.deepEqual(profile.group_badges, []);
  assert.equal(db.counts.badgeBatch, 1);
  assert.equal(db.counts.userGroups, 0);
});

test('バッジが無い自分の情報は所属グループを取り直さない', async () => {
  clearUserBriefCache();
  const db = badgeDb();
  const user = await serializeUser(db, { id: 710002, name: 'u', settings: {} }, null);
  assert.deepEqual(user.group_badges, []);
  assert.equal(db.counts.userGroups, 0);
});

test('バッジの一括取得が失敗したら所属グループ取得へ進む', async () => {
  clearUserBriefCache();
  const db = badgeDb({ batchFails: true });
  const profile = await serializePublicProfile(db, { id: 710003, name: 'u', settings: {} }, null);
  assert.equal(profile.group_badges.length, 1);
  assert.equal(db.counts.userGroups, 1);
});

test('グループのリンクカードは同時リクエストで取得を1回にまとめる', async () => {
  clearUrlCardCache();
  let fetches = 0;
  const db = {
    getGroupById: async (id) => {
      fetches += 1;
      await delay(10);
      return { id, name: 'G', description: 'D', visibility: 'open' };
    },
  };
  const url = 'https://example.invalid/groups/123e4567-e89b-12d3-a456-426614174000';
  const cards = await Promise.all(Array.from({ length: 5 }, () => getUrlCard(url, { db })));
  assert.equal(fetches, 1);
  assert.ok(cards.every((card) => card.title === 'G - Nyaitter'));
  // 結果は保持しないため、間を置いた再取得では読み直す。
  await getUrlCard(url, { db });
  assert.equal(fetches, 2);
});

test('存在しない operator は単件で取り直さない', async () => {
  let singleFetches = 0;
  const db = {
    getUsersByIds: async (ids) => ids.filter((id) => id === 1).map((id) => ({ id, settings: {} })),
    getUserById: async () => { singleFetches += 1; return null; },
    getImpostersRelatedToUserIds: async () => [
      { id: 500, settings: { imposter: { parent_id: 1, members: [] } } },
    ],
  };
  const result = await listAccessibleImpostersForOperators(db, [1, 901, 902]);
  assert.equal(singleFetches, 0);
  assert.deepEqual([...result.keys()], [1, 901, 902]);
  assert.equal(result.get(1).length, 1);
  assert.equal(result.get(901).length, 0);
});

test('使用量の合計はフォルダごとに重ねて取得する', async () => {
  let concurrent = 0;
  let maxConcurrent = 0;
  const adapter = new ImageNormalizingStorageAdapter({
    getUsage: async () => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await delay(10);
      concurrent -= 1;
      return 100;
    },
  });
  assert.equal(await adapter._sumUsageBytes(['a', 'b', 'c', 'd']), 400);
  assert.ok(maxConcurrent > 1);
});

test('D1 のバッチ取得は順序を保ちながら重ねて取得する', async () => {
  const adapter = Object.create(D1Adapter.prototype);
  adapter.batchMaxItems = 100;
  let concurrent = 0;
  let maxConcurrent = 0;
  const ids = Array.from({ length: 350 }, (_, index) => index + 1);
  const out = await adapter._fetchBatched(ids, async (chunk) => {
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await delay(10);
    concurrent -= 1;
    return chunk.map((id) => id * 2);
  });
  assert.deepEqual(out, ids.map((id) => id * 2));
  assert.ok(maxConcurrent > 1 && maxConcurrent <= 4);
});
