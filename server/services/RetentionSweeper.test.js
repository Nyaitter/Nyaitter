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
