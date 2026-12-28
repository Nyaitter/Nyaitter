'use strict';

// AutoMod キューの回帰テスト。
// - 429 のバックオフ中にワーカーを塞がず、後ろのジョブを先に処理する
// - 401/403/400 などの恒久エラーは5回リトライせず最初の失敗で落とす
// - 恒久エラーが続いたら短いサーキットブレーカーを開き、冷却後に再開する
// - 同時処理数の既定値は 2
const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { AutoModerationService } = require('./AutoModerationService');

function makeService(db, aiService, overrides = {}) {
  return new AutoModerationService({
    dbAdapter: db,
    storageAdapter: undefined,
    moderationConfig: {
      enabled: true, prompt: '基準', provider: 'mock', model: 'mock', mode: 'v2', authorAge: true, toolCall: false,
      ...overrides,
    },
    ageVerifyConfig: { margin: 5, unknown: 'warn', postMinSamples: 5 },
    aiService,
  });
}

async function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test('AutoMod の同時処理数の既定値は 2（設定で上書きできる）', () => {
  const db = new InMemoryAdapter();
  const service = makeService(db, { generate: async () => '<safe>' });
  assert.equal(service.maxConcurrent, 2);
  const custom = makeService(db, { generate: async () => '<safe>' }, { maxConcurrent: 4 });
  assert.equal(custom.maxConcurrent, 4);
});

test('429 のバックオフ中にワーカーを塞がず、後ろのジョブを先に処理する', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const calls = [];
  const startedAt = Date.now();
  const aiService = {
    generate: async ({ text }) => {
      if (text.includes('LIMITME')) {
        calls.push({ marker: 'LIMITME', at: Date.now() - startedAt });
        const error = new Error('AI API request failed (429)');
        error.statusCode = 429;
        error.retryAfterMs = 250;
        throw error;
      }
      const marker = /POST_[A-Z0-9]+/.exec(text)?.[0];
      calls.push({ marker, at: Date.now() - startedAt });
      return '<safe>';
    },
  };
  const service = makeService(db, aiService, { maxConcurrent: 1 });
  t.after(() => service.stop());
  const limited = await db.createPost({ userId: author.id, content: 'LIMITME' });
  assert.equal(service.enqueue(limited), true);
  for (const label of ['POST_B1', 'POST_B2', 'POST_B3']) {
    const post = await db.createPost({ userId: author.id, content: label });
    service.enqueue(post);
  }
  await waitUntil(() => calls.filter((c) => c.marker === 'LIMITME').length >= 2, 5000, 'retry');
  const markers = calls.map((c) => c.marker);
  // 後ろのジョブは 429 の待機（250ms）を待たずに先へ進む。
  assert.deepEqual(markers.slice(0, 4), ['LIMITME', 'POST_B1', 'POST_B2', 'POST_B3']);
  const firstLimit = calls.find((c) => c.marker === 'LIMITME');
  const secondLimit = calls.filter((c) => c.marker === 'LIMITME')[1];
  assert.ok(secondLimit.at - firstLimit.at >= 200, `再試行は待機後に来る (${secondLimit.at - firstLimit.at}ms)`);
  assert.ok(secondLimit.at - firstLimit.at < 2000, '再試行は待機時間の近くで走る');
});

test('恒久エラー（401）はリトライせず即ドロップし、連続時はサーキットブレーカーで冷却する', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  let attempts = 0;
  const aiService = {
    generate: async () => {
      attempts += 1;
      const error = new Error('AI API request failed (401)');
      error.statusCode = 401;
      throw error;
    },
  };
  const service = makeService(db, aiService, {
    maxConcurrent: 1, circuitBreakerThreshold: 3, circuitBreakerCooldownMs: 120,
  });
  t.after(() => service.stop());
  for (let i = 0; i < 6; i += 1) {
    const post = await db.createPost({ userId: author.id, content: `DENIED_${i}` });
    service.enqueue(post);
  }
  await waitUntil(() => attempts >= 3, 3000, 'first burst');
  // 3件失敗した時点でサーキットブレーカーが開き、冷却中は次のジョブへ進まない。
  assert.equal(attempts, 3);
  assert.ok(service._circuitOpenUntil > Date.now(), 'サーキットブレーカーが開いている');
  await waitUntil(() => attempts >= 6, 3000, 'resumed after cooldown');
  await waitUntil(() => service.pendingJobsByPostId.size === 0 && service.activeCount === 0, 3000, 'drained');
  // 6件それぞれ1回ずつで、5回リトライはしない。
  assert.equal(attempts, 6);
  const failures = (db.modLogs || []).filter((entry) => entry.action === 'moderate_post' && entry.result === 'failure');
  assert.equal(failures.length, 6);
  service.stop();
});

test('恒久エラー（400/403/422）は5回試さず最初の失敗でドロップする', async (t) => {
  for (const statusCode of [400, 403, 422]) {
    const db = new InMemoryAdapter();
    const author = await db.createUser({ name: 'author' });
    let attempts = 0;
    const service = makeService(db, {
      generate: async () => {
        attempts += 1;
        const error = new Error(`AI API request failed (${statusCode})`);
        error.statusCode = statusCode;
        throw error;
      },
    }, { maxConcurrent: 2 });
    t.after(() => service.stop());
    const post = await db.createPost({ userId: author.id, content: `DENIED_${statusCode}` });
    service.enqueue(post);
    await waitUntil(() => attempts >= 1 && service.activeCount === 0 && service.pendingJobsByPostId.size === 0, 3000, `drop ${statusCode}`);
    assert.equal(attempts, 1, `${statusCode} はリトライしない`);
    service.stop();
  }
});

test('ツール判定の 401 はテキスト判定へフォールバックせず即ドロップする', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  let attempts = 0;
  const service = makeService(db, {
    generate: async () => {
      attempts += 1;
      const error = new Error('AI API request failed (401)');
      error.statusCode = 401;
      throw error;
    },
  }, { maxConcurrent: 1, toolCall: true });
  t.after(() => service.stop());
  const post = await db.createPost({ userId: author.id, content: 'TOOL_AUTH' });
  service.enqueue(post);
  await waitUntil(() => service.activeCount === 0 && service.pendingJobsByPostId.size === 0, 3000, 'tool auth drop');
  assert.equal(attempts, 1, 'テキスト判定での再試行も行わない');
});
