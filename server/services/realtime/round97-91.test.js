'use strict';

// ラウンド97 候補91: おすすめ合図の冷間読み込みで、閲覧者ごとに引く
// プロファイルを全量から軽量版（フォロー＋親和性＋ジャンル＋ブロック）にする。
// 反応・評価・ミュートは合図の判定で使わないため読まない。
// 軽量版が無いアダプターでは全量プロファイルへ後退する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const ConnectionManager = require('./ConnectionManager');
const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../../adapters/database/postgres/PostgresAdapter');
const D1Adapter = require('../../adapters/database/d1/D1Adapter');

function fakeSocket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send(message) { this.sent.push(message); },
    terminate() {},
  };
}

// Postgres の発行クエリを記録するスタブ。フォローは上限付きの1回の問い合わせで返す。
function recordingPostgresAdapter(followCount) {
  const adapter = new PostgresAdapter({});
  const calls = [];
  const fixedDate = new Date('2026-01-01T00:00:00.000Z');
  adapter.pool = {
    async query(sql, params) {
      const text = String(sql);
      calls.push(text.replace(/\s+/g, ' ').slice(0, 120));
      if (text.includes('FROM follows WHERE follower_id')) {
        const offset = Number(params[2]) || 0;
        const pageSize = Number(params[1]) || 500;
        const rows = [];
        for (let i = offset; i < Math.min(offset + pageSize, followCount); i += 1) {
          rows.push({ following_id: i + 1 });
        }
        return { rows, rowCount: rows.length };
      }
      if (text.includes('FROM user_keyword_affinities')) {
        return {
          rows: Array.from({ length: 200 }, (_, i) => ({ keyword: `kw${i}`, score: 200 - i, updated_at: fixedDate })),
          rowCount: 200,
        };
      }
      if (text.includes('FROM user_genre_affinities')) {
        return {
          rows: Array.from({ length: 200 }, (_, i) => ({ genre: `g${i}`, score: 200 - i, updated_at: fixedDate })),
          rowCount: 200,
        };
      }
      if (text.includes('FROM likes')) {
        return { rows: Array.from({ length: 300 }, (_, i) => ({ post_id: i + 1 })), rowCount: 300 };
      }
      if (text.includes('FROM post_feedback pf')) {
        return {
          rows: Array.from({ length: 10 }, (_, i) => ({ post_id: i + 1, author_id: 500 + i, tags: ['t1'] })),
          rowCount: 10,
        };
      }
      if (text.startsWith('SELECT block FROM users')) {
        return { rows: [{ block: [9999] }], rowCount: 1 };
      }
      if (text.includes('SELECT * FROM users WHERE id')) {
        return { rows: [{ id: 1, name: 'viewer', block: [9999] }], rowCount: 1 };
      }
      if (text.includes('FROM user_mutes WHERE user_id')) {
        return { rows: Array.from({ length: 5 }, (_, i) => ({ muted_user_id: 800 + i })), rowCount: 5 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return { adapter, calls };
}

function lightFields(profile) {
  return {
    follows: profile.follows,
    affinities: profile.affinities,
    genreAffinities: profile.genreAffinities,
    blockedAuthors: profile.blockedAuthors,
  };
}

test('Postgres の軽量プロファイルは全量より3往復少なく、返す4系統は同じ', async () => {
  for (const followCount of [1200, 5000]) {
    const full = recordingPostgresAdapter(followCount);
    const fullProfile = await full.adapter.getUserRecommendationProfile(1, { extendedCandidateIds: [] });
    const light = recordingPostgresAdapter(followCount);
    const lightProfile = await light.adapter.getForyouRelevanceProfile(1);
    assert.deepEqual(lightFields(lightProfile), lightFields(fullProfile));
    assert.equal(full.calls.length, light.calls.length + 3);
    assert.ok(!light.calls.some((sql) => sql.includes('FROM likes')));
    assert.ok(!light.calls.some((sql) => sql.includes('FROM post_feedback')));
    assert.ok(!light.calls.some((sql) => sql.includes('FROM user_mutes')));
  }
  const light1200 = recordingPostgresAdapter(1200);
  await light1200.adapter.getForyouRelevanceProfile(1);
  assert.equal(light1200.calls.length, 4);
  const light5000 = recordingPostgresAdapter(5000);
  await light5000.adapter.getForyouRelevanceProfile(1);
  assert.equal(light5000.calls.length, 4);
});

test('InMemory の軽量プロファイルは全量の4系統と一致し、反応・評価を読まない', async () => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const targets = [];
  for (let i = 0; i < 50; i += 1) targets.push(await db.createUser({ name: `f${i}` }));
  for (const target of targets) await db.toggleFollow(viewer.id, target.id);
  for (let i = 0; i < 10; i += 1) {
    const post = await db.createPost({ userId: targets[i].id, content: `hello keyword${i % 3}`, tags: [`keyword${i % 3}`] });
    await db.toggleLike(viewer.id, post.id);
  }
  const muted = await db.createUser({ name: 'muted' });
  await db.toggleMute(viewer.id, muted.id);
  const blocked = await db.createUser({ name: 'blocked' });
  await db.toggleBlock(viewer.id, blocked.id);
  for (let i = 0; i < 3; i += 1) {
    const post = await db.createPost({ userId: targets[20 + i].id, content: `fb${i}` });
    await db.recordPostFeedback(viewer.id, post.id, 'not_interested');
  }

  const subCalls = { getLikeIds: 0, getStarIds: 0, getPostFeedbackForUser: 0 };
  for (const name of Object.keys(subCalls)) {
    const original = db[name].bind(db);
    db[name] = (...args) => { subCalls[name] += 1; return original(...args); };
  }
  const light = await db.getForyouRelevanceProfile(viewer.id);
  assert.deepEqual(subCalls, { getLikeIds: 0, getStarIds: 0, getPostFeedbackForUser: 0 });
  const full = await db.getUserRecommendationProfile(viewer.id, { extendedCandidateIds: [] });
  assert.deepEqual(lightFields(light), lightFields(full));
});

test('ローダは軽量プロファイルがあれば使い、無ければ全量へ後退する', async () => {
  const fullProfile = {
    follows: [2, 3],
    affinities: [{ keyword: 'neko', score: 5, updated_at: new Date() }],
    genreAffinities: [{ genre: 'tech', score: 4, updated_at: new Date() }],
    blockedAuthors: [9],
  };
  const lightProfile = lightFields(fullProfile);
  const calls = { light: 0, full: 0 };
  const lightAdapter = {
    async getForyouRelevanceProfile() { calls.light += 1; return lightProfile; },
    async getUserRecommendationProfile() { calls.full += 1; return fullProfile; },
  };
  const manager = new ConnectionManager();
  const lightEntry = await manager._loadForyouRelevanceEntry(1, lightAdapter);
  assert.equal(calls.light, 1);
  assert.equal(calls.full, 0);
  assert.deepEqual([...lightEntry.keys].sort(), ['author:2', 'author:3', 'genre:tech', 'tag:neko']);
  assert.deepEqual([...lightEntry.blockedAuthorIds], [9]);

  const fullOnlyAdapter = {
    async getUserRecommendationProfile() { calls.full += 1; return fullProfile; },
  };
  const manager2 = new ConnectionManager();
  const fullEntry = await manager2._loadForyouRelevanceEntry(1, fullOnlyAdapter);
  assert.equal(calls.full, 1);
  assert.deepEqual([...fullEntry.keys].sort(), [...lightEntry.keys].sort());
  assert.deepEqual([...fullEntry.blockedAuthorIds], [...lightEntry.blockedAuthorIds]);
});

test('D1 は専用の軽量プロファイルAPIから4系統を組み立てる', async () => {
  const adapter = new D1Adapter({});
  const fullProfile = {
    affinities: [{ keyword: 'neko', score: 5 }],
    genreAffinities: [{ genre: 'tech', score: 4 }],
    follows: [2, 3],
    extendedFollows: [4],
    reacted: [10],
    dislikedPostIds: [11],
    dislikedAuthors: [12],
    blockedAuthors: [9],
    mutedAuthors: [8],
  };
  const readPaths = [];
  adapter._read = async (path) => { readPaths.push(path); return fullProfile; };
  const light = await adapter.getForyouRelevanceProfile(1);
  assert.deepEqual(light, {
    follows: [2, 3],
    affinities: [{ keyword: 'neko', score: 5 }],
    genreAffinities: [{ genre: 'tech', score: 4 }],
    blockedAuthors: [9],
  });
  assert.deepEqual(readPaths, ['/users/1/foryou-relevance-profile']);
});

test('foryou 合図は軽量プロファイルだけのアダプターでも届く', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const viewer = await db.createUser({ name: 'viewer' });
  await db.toggleFollow(viewer.id, author.id);
  const calls = { light: 0, full: 0 };
  const originalLight = db.getForyouRelevanceProfile.bind(db);
  const originalFull = db.getUserRecommendationProfile.bind(db);
  db.getForyouRelevanceProfile = async (...args) => { calls.light += 1; return originalLight(...args); };
  db.getUserRecommendationProfile = async (...args) => { calls.full += 1; return originalFull(...args); };

  const manager = new ConnectionManager();
  const socket = fakeSocket();
  manager.register(viewer.id, socket);
  manager.subscribeTimeline(viewer.id, socket, 'foryou');
  const post = await db.createPost({ userId: author.id, content: 'fresh hello' });
  assert.equal(await manager.publishPostToForyouStream(author.id, db, post), 1);
  assert.equal(socket.sent.length, 1);
  assert.equal(calls.light, 1);
  assert.equal(calls.full, 0);
});
