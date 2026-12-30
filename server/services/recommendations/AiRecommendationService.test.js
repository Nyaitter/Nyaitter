'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readAiRecommendationSettings } = require('../../utils/aiRecommendationSettings');
const { AiRecommendationService } = require('./AiRecommendationService');
const RecommendationRuntime = require('./RecommendationRuntime');
const { revision } = require('./PostAnalysis');
const { rank } = require('./RecommendationRanker');

const provider = { id: 'classifier', type: 'openai', apikey: 'secret-fixture', defmodel: 'test-model' };

function settings(overrides = {}) {
  return readAiRecommendationSettings((_, [path], defaultValue) => ({
    enabled: true, provider: 'classifier', dailyTokens: 100000,
    dailyBudgetMicroUsd: 100000, inputPrice: 1000, outputPrice: 2000,
    ...overrides,
  })[path.split('.')[1]] ?? defaultValue, [provider], 'memory');
}

function response(request) {
  return {
    choices: [{ message: { content: JSON.stringify({ items: JSON.parse(request.text).map(item => ({
      index: item.index, topics: item.topics.map(id => ({ id, weight: 1 })),
      genres: item.genres.map(id => ({ id, weight: 1 })),
      confidence: 1, format: 'update', quality_flags: [], safety_flags: [],
    })) }) } }],
    usage: { prompt_tokens: 200, completion_tokens: 100 },
  };
}

function fixture(records) {
  const calls = [];
  const rows = new Map(records.map((record, index) => [index + 1, {
    post: { id: index + 1, userId: index + 10, lock: false, content: '手料理', ...record.post },
    author: { settings: {}, ...record.author },
  }]));
  const db = {
    withRecommendationPosts: async (ids, consume) => consume(ids.map(id => rows.get(id)).filter(Boolean)),
    getUserRecommendationProfile: async () => ({ follows: [10] }),
    getReputationProfiles: async () => ({}),
  };
  const ai = { generate: async request => { calls.push(request); return response(request); } };
  const service = new AiRecommendationService(db, { settings: settings(), ai });
  return { db, ai, service, rows, calls };
}

test('設定の既定、明示モデル、入力検証と接続先の許可リスト', () => {
  assert.equal(readAiRecommendationSettings((_, __, value) => value, [], 'memory').enabled, false);
  assert.deepEqual(settings().errors, []);
  assert.equal(settings().model, 'test-model');
  assert.ok(settings({ dailyTokens: '1e8', shadow: true }).errors.includes('dailyTokens'));
  assert.ok(settings({ shadow: true }).errors.includes('shadow'));
  assert.ok(settings({ allowedBaseUrls: [] }).errors.includes('allowedBaseUrls'));
  assert.ok(settings({ provider: 'openai' }).errors.includes('provider'));
});

test('送信は公開の分類 ID に限定し、非公開・鍵・DM・グループ・予約・引用・凍結を除く', async () => {
  const { service, rows, calls } = fixture([
    { post: { content: '手料理 @testuser mail@example.test https://example.test/path 090-1234-5678' } },
    { post: { lock: true } },
    { author: { settings: { lock: true } } },
    { post: { dmId: 'conversation' } },
    { post: { groupId: 'group' } },
    { post: { scheduledAt: new Date() } },
    { post: { repostTo: 1 } },
    { author: { freeze: 'frozen' } },
    { author: { shadow: true } },
    { author: { settings: null } },
  ]);
  await service.analyze([...rows.keys()].map(id => ({ id })));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].singleAttempt, true);
  assert.deepEqual(JSON.parse(calls[0].text), [{
    index: 0, topics: ['gourmet/cooking'], genres: ['gourmet'], question: false,
  }]);
  assert.deepEqual([...service.cache.keys()], [1]);
  assert.equal(service.cache.get(1).feature.vector.size, 2);
  await service.analyze([{ id: 1 }]);
  assert.equal(calls.length, 1);
});

test('送信直前の鍵化、削除、編集を検出して未送信予約を解放する', async () => {
  const { service, db, rows, calls } = fixture([{}, {}, {}]);
  const read = db.withRecommendationPosts;
  db.withRecommendationPosts = (ids, consume, options) => {
    if (options?.lock) {
      rows.get(1).author.settings.lock = true;
      rows.delete(2);
      rows.get(3).post.content = '手料理を編集';
    }
    return read(ids, consume);
  };
  await service.analyze([{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.equal(calls.length, 0);
  assert.equal((await service.runtime.status()).tokens, 0);
  assert.equal(service.cache.size, 0);
});

test('編集で特徴量を作り直し、異常な応答を保存しない', async () => {
  const { service, ai, rows } = fixture([{}]);
  await service.analyze([{ id: 1 }]);
  const prior = service.cache.get(1);
  rows.get(1).post.content = 'ペットの料理';
  const edited = revision(rows.get(1).post);
  assert.equal(service.cacheEntry(1, edited), null);
  ai.generate = async () => ({ choices: [{ message: { content: '{"items":[{"index":0,"extra":"text"}]}' } }] });
  assert.equal(await service.analyze([{ id: 1 }]), true);
  assert.equal(service.cacheEntry(1, edited), null);
  assert.equal(service.cache.get(1), prior);
});

test('同時枠、レート、UTC 日次予算、429 と試験送信を管理する', async () => {
  let time = Date.UTC(2026, 0, 1, 23, 59);
  const runtime = new RecommendationRuntime(settings({ requestsPerMinute: 1, maxConcurrent: 1, dailyTokens: 100 }), null, () => time);
  const [first, second] = await Promise.all([runtime.reserve(20, 80), runtime.reserve(20, 80)]);
  assert.ok(first.lease);
  assert.equal(second.blocked, 'budget');
  await runtime.finish(first.lease, { sent: true, error: { statusCode: 429, retryAfterMs: 90000 } });
  assert.equal((await runtime.status()).circuit, 'open');
  time += 60000;
  assert.equal((await runtime.status()).tokens, 0);
  assert.equal((await runtime.reserve(10, 10)).blocked, 'breaker');
  time += 30001;
  const trial = await runtime.reserve(10, 10);
  assert.ok(trial.lease);
  assert.equal((await runtime.reserve(10, 10)).blocked, 'breaker');
  await runtime.finish(trial.lease, { sent: true, usage: { prompt_tokens: 2, completion_tokens: 3 } });
  assert.equal((await runtime.status()).circuit, 'closed');
  assert.equal((await runtime.status()).tokens, 5);
  assert.equal((await runtime.reserve(10, 10)).blocked, 'rate_limit');
});

test('タイムアウトから降格し、エラー、本文、資格情報を状態 API に載せない', async () => {
  const { db, rows } = fixture([{}]);
  const service = new AiRecommendationService(db, { settings: settings({ timeoutMs: 100 }),
    ai: { generate: () => new Promise(() => {}) } });
  const page = { posts: [rows.get(1).post] };
  for (let attempt = 0; attempt < 5; attempt++) await service.analyze([{ id: 1 }]);
  assert.equal(await service.rerank(page, null), page);
  const status = await service.status();
  assert.equal(status.runtime.circuit, 'open');
  assert.equal(status.effectiveMode, 'rules');
  assert.equal(status.metrics.failures, 5);
  assert.doesNotMatch(JSON.stringify(status), /secret-fixture|手料理|stack/);
  clearTimeout(service.timer);
});

test('再ランキングはフォローと話題を説明し、著者の連続と興味なしを抑える', () => {
  const now = Date.now();
  const posts = [1, 2, 3, 4, 5, 6].map(id => ({ id, userId: id < 4 ? 10 : id, createdAt: new Date(now) }));
  const features = new Map(posts.map(({ id }) => [id, {
    vector: new Map([['gourmet/cooking', 1]]), topic: 'gourmet/cooking', quality: 0.5,
  }]));
  const ranked = rank(posts, features, {
    follows: [10], dislikedPostIds: [6], genreAffinities: [{ genre: 'gourmet/cooking', score: 4 }],
  }, { 4: { trust: { score: -50 } } }, now);
  assert.equal(ranked[0].author, 10);
  assert.ok(ranked[0].reasons.some(reason => reason.code === 'following'));
  assert.ok(ranked.findIndex(entry => entry.author === 5) < ranked.findIndex(entry => entry.author === 4));
  assert.equal(ranked.some(entry => entry.post.id === 6), false);
  assert.ok(ranked.slice(0, 3).some(entry => entry.author !== 10));
});


test('PostgreSQL での特徴保存・鍵化失効・ワーカー間の原子的な予約', {
  skip: !process.env.RANKING_TEST_PG_URL,
}, async t => {
  const { Pool } = require('pg');
  const { randomUUID } = require('node:crypto');
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const PostgresAdapter = require('../../adapters/database/postgres/PostgresAdapter');
  const connectionString = process.env.RANKING_TEST_PG_URL;
  const schema = 'recs_' + randomUUID().replaceAll('-', '');
  const root = new Pool({ connectionString });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema });
  t.after(async () => {
    await pool.end();
    await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await root.end();
  });
  await root.query(`CREATE SCHEMA ${schema}`);
  await pool.query(`
    CREATE TABLE users (
      id integer PRIMARY KEY, settings jsonb DEFAULT '{}', shadow boolean NOT NULL DEFAULT false,
      "freeze" text, account_operation text, auth_provider text
    );
    CREATE TABLE posts (
      id integer PRIMARY KEY, user_id integer NOT NULL REFERENCES users(id), content text NOT NULL,
      lock boolean NOT NULL DEFAULT false, age_rating integer, mask boolean, group_id text,
      scheduled_at timestamptz, reply_to integer, repost_to integer, created_at timestamptz DEFAULT now(),
      post_options jsonb DEFAULT '{}'
    );
    INSERT INTO users (id) VALUES (1), (2);
    INSERT INTO posts (id, user_id, content, lock) VALUES (1, 1, '手料理', false), (2, 2, 'ラーメン', true);
    INSERT INTO posts (id, user_id, content, post_options) VALUES
      (3, 1, '手料理', '{"visibility":"private"}'), (4, 1, 'ラーメン', '{"visibilityTargets":[2]}');
  `);
  await pool.query(readFileSync(join(__dirname, '../../migrations/120_ai_recommendation_runtime.sql'), 'utf8'));

  const db = new PostgresAdapter({ connectionString });
  db.pool = pool;
  const requests = [];
  const ai = { generate: async request => { requests.push(request); return response(request); } };
  const instanceA = new AiRecommendationService(db, { settings: settings(), ai });
  const instanceB = new AiRecommendationService(db, { settings: settings(), ai });
  await instanceA.analyze([1, 2, 3, 4].map(id => ({ id })));
  assert.equal(JSON.parse(requests[0].text).length, 1);
  assert.equal(requests.length, 1);
  assert.equal((await instanceB.status()).cachedPosts, 1);
  assert.equal((await instanceB.status()).runtime.tokens, 300);
  await instanceB.analyze([{ id: 1 }, { id: 2 }]);
  assert.equal(requests.length, 1);
  await pool.query("UPDATE users SET settings = '{\"lock\":true}' WHERE id = 1");
  assert.equal((await instanceB.status()).cachedPosts, 0);
  await instanceB.analyze([{ id: 1 }, { id: 2 }]);
  assert.equal(requests.length, 1);

  const shared = settings({ dailyTokens: 350 });
  const first = new RecommendationRuntime(shared, pool, Date.now);
  const second = new RecommendationRuntime(shared, pool, Date.now);
  const reservations = await Promise.all([first.reserve(20, 20), second.reserve(20, 20)]);
  assert.equal(reservations.filter(result => result.lease).length, 1);
  assert.equal(reservations.filter(result => result.blocked === 'budget').length, 1);
});

test('AI reranking preserves a strong niche interest outside the taxonomy and does not invent a topic explanation', () => {
  const now=Date.UTC(2026,0,1), posts=Array.from({length:7},(_,i)=>({id:i+1,userId:i+11,createdAt:now,tags:i===6?['ＦｉｅｌｄＮｏｔｅｓ']:['other']}));
  const features=new Map(posts.map(p=>[p.id,{vector:new Map(),quality:.5}]));
  const rankWith=score=>rank(posts,features,{affinities:[{keyword:'fieldnotes',score,updated_at:now}]},{},now);
  const strong=rankWith(12), weak=rankWith(.1);
  assert.equal(strong[0].post.id,7);
  assert.ok(weak[0].post.id!==7);
  assert.ok(strong[0].reasons.some(reason=>reason.code==='topic_match'&&!reason.topic_id));
});


test('explicit negative topic and author feedback survives AI reranking across adapter representations', () => {
  const now = Date.now();
  const posts = [1, 2].map(id => ({ id, userId: id + 1, createdAt: new Date(now), tags: [id === 1 ? 'glazing' : 'etching'] }));
  const features = new Map();
  for (const [authors, tags] of [
    [{ 2: 3 }, { 'ＧＬＡＺＩＮＧ': 3 }],
    [new Map([[2, 3]]), new Map([['ＧＬＡＺＩＮＧ', 3]])],
  ]) {
    const profile = { dislikedAuthorCounts: authors, negativeTagCounts: tags };
    assert.deepEqual(rank(posts, features, profile, {}, now).map(row => row.post.id), [2, 1]);
  }
});
