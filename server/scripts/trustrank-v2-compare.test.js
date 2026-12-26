'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildPolicy } = require('../utils/reputationPolicy');
const { collectCompareData, formatMarkdown, quantile, histogramOf, buildScenarios } = require('./trustrank-v2-compare');

let PGlite = null;
for (const candidate of ['@electric-sql/pglite', process.env.NYAITTER_TEST_PGLITE_MODULE].filter(Boolean)) {
  try { ({ PGlite } = require(candidate)); break; } catch (_) { /* try next */ }
}

const policy = buildPolicy({});

test('compare: 分位・ヒストグラムの境界', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([], 0.5), null);
  const thresholds = { Neutral: 0, Credible: 200, Reliable: 500, Trusted: 1500 };
  assert.deepEqual(histogramOf([-10, 0, 199, 200, 499, 500, 1499, 1500], thresholds), { negative: 1, neutral: 2, credible: 2, reliable: 2, trusted: 1 });
});

test('compare: ゲーミングシナリオは期待値どおり（クラスタ抑制・無関係10人の橋渡し・却下逓増・通報段階）', () => {
  const scenarios = buildScenarios(policy);
  assert.ok(scenarios.cluster.v2Award < scenarios.cluster.v1Award);
  assert.ok(scenarios.cluster.v2Award < 6.5);
  assert.ok(scenarios.unrelated.v2Award > 7);
  assert.ok(scenarios.unrelated.v2Award >= scenarios.cluster.v2Award * 1.3);
  assert.ok(Object.values(scenarios.expectations).every(Boolean), JSON.stringify(scenarios.expectations));
});

test('compare: PGlite で遷移行列・大きく変動した人・内訳・合格判定を集計する', { skip: !PGlite }, async (t) => {
  const pg = new PGlite();
  await pg.waitReady;
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE trust_ranks (user_id BIGINT PRIMARY KEY, rank TEXT NOT NULL);
    CREATE TABLE trust_rank_state (user_id BIGINT PRIMARY KEY, trust_score DOUBLE PRECISION NOT NULL, trust_rank TEXT NOT NULL, risk_score DOUBLE PRECISION NOT NULL DEFAULT 0, risk_level TEXT NOT NULL DEFAULT 'notice', banned BOOLEAN NOT NULL DEFAULT FALSE);
    CREATE TABLE reputation_profiles (user_id BIGINT NOT NULL, dimension TEXT NOT NULL, score REAL NOT NULL, successes INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE trust_factors (user_id BIGINT NOT NULL, axis TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE trust_category_state (user_id BIGINT NOT NULL, axis TEXT NOT NULL, category TEXT NOT NULL, value DOUBLE PRECISION NOT NULL, raw_sum DOUBLE PRECISION NOT NULL, as_of_day DATE NOT NULL, active_count INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE trust_axis_state (user_id BIGINT NOT NULL, axis TEXT NOT NULL, value DOUBLE PRECISION NOT NULL, raw_sum DOUBLE PRECISION NOT NULL, as_of_day DATE NOT NULL, active_count INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE reputation_daily (user_id BIGINT NOT NULL, dimension TEXT NOT NULL, positive REAL NOT NULL, negative REAL NOT NULL DEFAULT 0, successes INTEGER NOT NULL DEFAULT 0);
  `);
  await pg.exec(`
    INSERT INTO trust_ranks VALUES (1,'Trusted'),(2,'Credible'),(3,'Neutral'),(4,'Nuisance'),(5,'Trusted');
    INSERT INTO trust_rank_state VALUES
      (1,1600,'Trusted',0,'notice',false),
      (2,900,'Reliable',0,'notice',false),
      (3,0,'Neutral',0,'notice',false),
      (4,0,'Neutral',20,'caution',false),
      (5,0,'Neutral',45,'restricted',false);
    INSERT INTO reputation_profiles VALUES
      (1,'trust',1600,1),(2,'trust',300,1),(3,'trust',10,1),(4,'trust',-40,1),(5,'trust',1600,1);
    INSERT INTO trust_factors VALUES (1,'trust','active'),(2,'trust','active'),(2,'risk','active'),(3,'trust','active'),(4,'trust','active'),(4,'risk','active'),(5,'trust','active'),(5,'risk','active');
    INSERT INTO trust_axis_state VALUES
      (1,'trust',1600,1600,'2026-12-25',10),
      (2,'trust',900,900,'2026-12-25',5),
      (3,'trust',0,0,'2026-12-25',0),
      (4,'trust',0,0,'2026-12-25',0),
      (5,'trust',0,0,'2026-12-25',0);
    INSERT INTO trust_category_state VALUES
      (1,'trust','post_reactions',1600,1600,'2026-12-25',10),
      (2,'trust','post_reactions',900,900,'2026-12-25',5);
    INSERT INTO reputation_daily VALUES (4,'trust',0,-40,0),(5,'trust',1600,0,1);
  `);
  const pool = { query: (text, params) => pg.query(text, params) };
  const profiles = {
    1: { trust: { score: 1600, rank: 'Trusted' } },
    2: { trust: { score: 300, rank: 'Credible' } },
    3: { trust: { score: 10, rank: 'Neutral' } },
    4: { trust: { score: -40, rank: 'Nuisance' }, ban: { score: 0 } },
    5: { trust: { score: 1600, rank: 'Trusted' } },
  };
  const adapter = { pool, getReputationProfiles: async ids => Object.fromEntries(ids.map(id => [id, profiles[id] || {}])) };
  const report = await collectCompareData(adapter, { policy, today: '2026-12-25', top: 30, samples: 20 });

  assert.equal(report.total, 5);
  assert.equal(report.matrix.Trusted.Trusted, 1);
  assert.equal(report.matrix.Trusted.Neutral, 1); // 5: 下振れ -3
  assert.equal(report.matrix.Credible.Reliable, 1); // 2: 上振れ +1
  assert.equal(report.matrix.Neutral.Neutral, 1);
  assert.equal(report.matrix.Nuisance.Neutral, 1); // 4: 上振れ +1
  assert.equal(report.transitions.same, 2);
  assert.equal(report.transitions.up1, 2);
  assert.equal(report.transitions.down1, 0);
  assert.equal(report.transitions.down2plus, 1);
  assert.equal(report.transitions.down2plusWithoutRisk, 0);
  assert.equal(report.bigMovers.length, 1);
  assert.equal(report.bigMovers[0].userId, 5);
  assert.equal(report.bigMovers[0].steps, 3);
  assert.equal(report.bigMovers[0].v1Daily[0].positive, 1600);
  assert.equal(report.checks.down2plusWithoutRiskZero, true);
  assert.equal(report.checks.scenariosPassed, true);
  assert.equal(report.checks.trustedRatioWithinHalfToDouble, true); // v1 Trusted 2 → v2 Trusted 1（0.5 は範囲内）
  assert.equal(report.pass, true);
  assert.ok(report.quantiles.v2.p50 != null);
  assert.match(formatMarkdown(report), /ランク遷移行列/);
  assert.match(formatMarkdown(report), /PASS/);
});
