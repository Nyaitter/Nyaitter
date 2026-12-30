'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');

const DAY = 24 * 60 * 60 * 1000;

// 翻訳本体は再生成できるキャッシュ。用語（30日）に続いて本体も180日で
// 保持削除されること、境界ちょうどは残ること、未指定では消えないことを固定する。
test('翻訳本体は180日で保持削除され、境界と未指定では残る', async () => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const mk = (hash, text, terms) => ({
    sourceHash: hash, sourceText: text, sourceNormalized: text, bigramCount: terms.length,
    sourceLanguage: 'ja', targetLanguage: 'en', translatedText: `T:${text}`, terms,
  });

  const db = new InMemoryAdapter();
  await db.saveTranslation(mk('h-old', '古い文', ['古い', 'い文']));
  await db.saveTranslation(mk('h-mid', '中間の文', ['中間', '間の']));
  await db.saveTranslation(mk('h-new', '新しい文', ['新し', 'しい']));
  db.translationCreatedAt.set('h-old|en', now - 200 * DAY);
  db.translationCreatedAt.set('h-mid|en', now - 40 * DAY);
  db.translationCreatedAt.set('h-new|en', now);

  const counts = await db.deleteExpiredRetentionRows({
    translationTermsBefore: iso(now - 30 * DAY),
    translationsBefore: iso(now - 180 * DAY),
    expiredBefore: iso(now),
  });
  assert.equal(counts.translations, 1);
  assert.equal(counts.translationTerms, 4);
  assert.equal(await db.findTranslationByHash('h-old', 'en'), null);
  assert.ok(await db.findTranslationByHash('h-mid', 'en'));
  assert.ok(await db.findTranslationByHash('h-new', 'en'));

  // 削除された本体は再保存で再生成できる
  await db.saveTranslation(mk('h-old', '古い文', ['古い', 'い文']));
  assert.ok(await db.findTranslationByHash('h-old', 'en'));

  // 境界ちょうど（180日前）は保持される
  const db2 = new InMemoryAdapter();
  await db2.saveTranslation(mk('h-edge', '境界の文', ['境界']));
  db2.translationCreatedAt.set('h-edge|en', now - 180 * DAY);
  const counts2 = await db2.deleteExpiredRetentionRows({
    translationsBefore: iso(now - 180 * DAY),
    expiredBefore: iso(now),
  });
  assert.equal(counts2.translations, 0);
  assert.ok(await db2.findTranslationByHash('h-edge', 'en'));

  // translationsBefore 未指定では本体は消えない
  const db3 = new InMemoryAdapter();
  await db3.saveTranslation(mk('h-any', '何らかの文', ['何ら']));
  db3.translationCreatedAt.set('h-any|en', now - 365 * DAY);
  const counts3 = await db3.deleteExpiredRetentionRows({ expiredBefore: iso(now) });
  assert.equal(counts3.translations, 0);
  assert.ok(await db3.findTranslationByHash('h-any', 'en'));
});

// グループDM送信の冪等記録は30日で保持削除される。期間内の再送は従来どおり
// 重複として弾け、境界ちょうどと未指定では残ることを固定する。
test('グループDM送信の冪等記録は30日で保持削除され、期間内の再送は弾ける', async () => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const db = new InMemoryAdapter();
  const dm = await db.createGroupDm({ hostId: 1, member: [1, 2] });
  const message = { id: 'm1', type: 'user', userid: 1, content: 'こんにちは', time: iso(now) };
  const state = { state_version: 0, host_id: 1, member: [1, 2], accepted: [1, 2] };
  const options = { requestId: 'req-1', requestHash: 'h1', expectedState: state };

  const sent = await db.appendToGroupDm(dm.id, message, 1, options);
  assert.ok(sent && !sent.idempotencyReplay);
  assert.equal(db.groupDmSendRequests.size, 1);

  // 期間内の再送は replay として弾かれ、メッセージは増えない。
  const replay = await db.appendToGroupDm(dm.id, message, 1, options);
  assert.ok(replay.idempotencyReplay);
  const afterReplay = await db.getGroupDm(dm.id);
  assert.equal(afterReplay.post.length, 1);

  // 30日未満では消えない。
  const kept = await db.deleteExpiredRetentionRows({
    groupDmSendRequestsBefore: iso(now - 30 * DAY),
    expiredBefore: iso(now),
  });
  assert.equal(kept.groupDmSendRequests, 0);
  assert.equal(db.groupDmSendRequests.size, 1);

  // 作成から31日経った記録は消え、同じ request_id の再送は新規送信として通る。
  const key = [...db.groupDmSendRequests.keys()][0];
  db.groupDmSendRequests.get(key).createdAt = iso(now - 31 * DAY);
  const swept = await db.deleteExpiredRetentionRows({
    groupDmSendRequestsBefore: iso(now - 30 * DAY),
    expiredBefore: iso(now),
  });
  assert.equal(swept.groupDmSendRequests, 1);
  assert.equal(db.groupDmSendRequests.size, 0);
  const resent = await db.appendToGroupDm(dm.id, { ...message, id: 'm2' }, 1, { ...options, expectedState: { ...state, state_version: 1 } });
  assert.ok(resent && !resent.idempotencyReplay);

  // 境界ちょうど（30日前）は保持され、締め切り未指定では消えない。
  const db2 = new InMemoryAdapter();
  const dm2 = await db2.createGroupDm({ hostId: 1, member: [1, 2] });
  await db2.appendToGroupDm(dm2.id, message, 1, options);
  const key2 = [...db2.groupDmSendRequests.keys()][0];
  db2.groupDmSendRequests.get(key2).createdAt = iso(now - 30 * DAY);
  const edge = await db2.deleteExpiredRetentionRows({
    groupDmSendRequestsBefore: iso(now - 30 * DAY),
    expiredBefore: iso(now),
  });
  assert.equal(edge.groupDmSendRequests, 0);
  const unspecified = await db2.deleteExpiredRetentionRows({ expiredBefore: iso(now) });
  assert.equal(unspecified.groupDmSendRequests, 0);
  assert.equal(db2.groupDmSendRequests.size, 1);
});

// スイーパーは冪等記録へ30日の締め切りを渡す。
test('保持スイーパーはグループDM送信の冪等記録へ30日の締め切りを渡す', async () => {
  const { startRetentionSweeper } = require('./RetentionSweeper');
  let params = null;
  const db = { async deleteExpiredRetentionRows(p) { params = p; return {}; } };
  const sweeper = startRetentionSweeper(db, { autoStart: false, logger: { log: () => {}, error: () => {} } });
  const before = Date.now();
  await sweeper.run();
  sweeper.stop();
  const cutoff = new Date(params.groupDmSendRequestsBefore).getTime();
  assert.ok(Math.abs(cutoff - (before - 30 * DAY)) < 60 * 1000);
});

// 初回実行の遅延指定では、遅延前は未実行・遅延後に1回実行され、
// 遅延前に止めると初回も実行されないことを固定する。
test('保持スイーパーの初回実行は遅延でき、停止で初回も止まる', async () => {
  const { startRetentionSweeper } = require('./RetentionSweeper');
  let calls = 0;
  const db = { async deleteExpiredRetentionRows() { calls += 1; return {}; } };
  const logger = { log: () => {}, error: () => {} };

  const sweeper = startRetentionSweeper(db, { initialDelayMs: 60, logger });
  assert.equal(calls, 0);
  const deadline = Date.now() + 5000;
  while (calls === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(calls, 1);
  sweeper.stop();

  const stopped = startRetentionSweeper(db, { initialDelayMs: 60, logger });
  stopped.stop();
  await new Promise((resolve) => setTimeout(resolve, 140));
  assert.equal(calls, 1);
});

test('固定間隔スイープは初回を無効にしても周期で実行し、重複処理をしない', async (t) => {
  const { startPostArchiveSweeper } = require('./PostArchiveSweeper');
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });

  const { promise, resolve } = Promise.withResolvers();
  let calls = 0;
  const sweeper = startPostArchiveSweeper({
    async archiveColdPostBodies() {
      calls += 1;
      if (calls === 1) return promise;
      return { archived: 0 };
    },
  }, { autoStart: false, intervalMs: 100, logger: {} });
  t.after(() => sweeper.stop());

  assert.equal(calls, 0);
  const run = sweeper.run();
  t.mock.timers.tick(300);
  assert.equal(calls, 1);
  assert.deepEqual(await sweeper.run(), { archived: 0 });

  resolve({ archived: 2 });
  assert.deepEqual(await run, { archived: 2 });
  assert.equal(calls, 2);
  t.mock.timers.tick(100);
  assert.equal(calls, 3);

  sweeper.stop();
  t.mock.timers.tick(300);
  assert.equal(calls, 3);
});

test('保持期限切れ行の掃除が失敗しても、いいね集計の期限切れを処理する', async (t) => {
  const { startRetentionSweeper } = require('./RetentionSweeper');
  const events = [];
  const sweeper = startRetentionSweeper({
    async deleteExpiredRetentionRows() {
      events.push(['delete']);
      throw new Error('retention rows unavailable');
    },
    async expireLikeTotals() { events.push(['expire']); },
  }, { autoStart: false, logger: { error: (...args) => events.push(args) } });
  t.after(() => sweeper.stop());

  await sweeper.run();
  assert.deepEqual(events, [
    ['delete'],
    ['[retention] sweep failed:', 'retention rows unavailable'],
    ['expire'],
  ]);
});

test('いいね集計の失敗は別に記録し、実行中は重複せず、次回は両方を処理する', async (t) => {
  const { startRetentionSweeper } = require('./RetentionSweeper');
  const events = [];
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  let expiryCalls = 0;
  const sweeper = startRetentionSweeper({
    async deleteExpiredRetentionRows() { events.push(['delete']); return {}; },
    async expireLikeTotals() {
      events.push(['expire']);
      if (++expiryCalls === 1) {
        started.resolve();
        await pending.promise;
      }
    },
  }, { autoStart: false, logger: { error: (...args) => events.push(args) } });
  t.after(() => sweeper.stop());

  const running = sweeper.run();
  await started.promise;
  await sweeper.run();
  assert.deepEqual(events, [['delete'], ['expire']]);
  pending.reject(new Error('like totals unavailable'));
  await running;
  await sweeper.run();
  assert.deepEqual(events, [
    ['delete'], ['expire'],
    ['[retention] like totals expiry failed:', 'like totals unavailable'],
    ['delete'], ['expire'],
  ]);
});


test('翻訳用語の保持削除は共通用語と独立した締め切りを維持する', async () => {
  const now = Date.UTC(2026, 0, 1);
  const db = new InMemoryAdapter();
  const entries = [['old', 200], ['mid', 40], ['cascade', 25], ['edge', 20], ['live', 0]];
  for (const [hash, age] of entries) {
    await db.saveTranslation({
      sourceHash: hash, sourceText: hash, sourceNormalized: hash, bigramCount: 2,
      sourceLanguage: 'ja', targetLanguage: 'en', translatedText: hash, terms: ['shared', hash],
    });
    db.translationCreatedAt.set(`${hash}|en`, now - age * DAY);
  }
  const counts = await db.deleteExpiredRetentionRows({
    translationTermsBefore: new Date(now - 30 * DAY).toISOString(),
    translationsBefore: new Date(now - 20 * DAY).toISOString(),
  });
  assert.equal(counts.translationTerms, 4);
  assert.equal(counts.translations, 3);
  assert.deepEqual([...db.translationTerms.get('shared')].sort(), ['edge|en', 'live|en']);
  assert.equal(db.translationTerms.has('cascade'), false);
  assert.equal(db.translationCreatedAt.has('edge|en'), true);
});

test('Postgres の翻訳用語保持掃除は複合キーで行上限を守る', {
  skip: !process.env.RETENTION_SWEEP_TEST_DATABASE_URL,
}, async t => {
  const { Pool } = require('pg');
  const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
  const pool = new Pool({ connectionString: process.env.RETENTION_SWEEP_TEST_DATABASE_URL, max: 1 });
  const client = await pool.connect();
  t.after(async () => { await client.query('ROLLBACK'); client.release(); await pool.end(); });
  await client.query(`BEGIN;
    CREATE TEMP TABLE translations (id TEXT PRIMARY KEY, created_at BIGINT NOT NULL) ON COMMIT DROP;
    CREATE TEMP TABLE translation_terms (translation_id TEXT NOT NULL REFERENCES translations(id) ON DELETE CASCADE, term TEXT NOT NULL, PRIMARY KEY (translation_id, term)) ON COMMIT DROP;
    CREATE TEMP TABLE reputation_notice_claims (notice_key TEXT PRIMARY KEY) ON COMMIT DROP;
    CREATE TEMP TABLE community_notes (id INTEGER PRIMARY KEY) ON COMMIT DROP;
  `);
  const now = Date.UTC(2026, 0, 1);
  for (const [id, age, count] of [['old', 200, 5], ['mid', 40, 2], ['edge', 30, 1], ['live', 0, 1]]) {
    await client.query('INSERT INTO translations(id,created_at) VALUES ($1,$2)', [id, now - age * DAY]);
    await client.query('INSERT INTO translation_terms SELECT $1, i::text FROM generate_series(1,$2::int) i', [id, count]);
  }
  const db = new PostgresAdapter();
  const termBatches = [];
  db.pool = {
    async query(sql, args) {
      const result = await client.query(sql, args);
      if (/DELETE FROM translation_terms\b/i.test(sql)) termBatches.push(result.rowCount);
      return result;
    },
  };
  const counts = await db.deleteExpiredRetentionRows({
    translationTermsBefore: new Date(now - 30 * DAY).toISOString(),
    translationsBefore: new Date(now - 180 * DAY).toISOString(),
    batchSize: 2,
  });
  assert.equal(counts.translationTerms, 7);
  assert.equal(counts.translations, 1);
  assert.deepEqual(termBatches, [2, 2, 2, 1]);
  assert.deepEqual((await client.query('SELECT id FROM translations ORDER BY id')).rows.map(row => row.id), ['edge', 'live', 'mid']);
  assert.deepEqual((await client.query('SELECT translation_id FROM translation_terms ORDER BY translation_id')).rows.map(row => row.translation_id), ['edge', 'live']);
});
