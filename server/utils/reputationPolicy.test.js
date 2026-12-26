'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildPolicy, trustRank, TRUST_DECAY_TAU_DAYS, trustDecayFactor } = require('./reputationPolicy');

const policy = buildPolicy({});

test('trustRank: 保存ランクなしでは従来どおり -30 で Nuisance に入る', async () => {
  assert.equal(trustRank({ trust: { score: -30 } }, policy), 'Nuisance');
  assert.equal(trustRank({ trust: { score: -29.99 } }, policy), 'Neutral');
  assert.equal(trustRank({ trust: { score: 0 } }, policy), 'Neutral');
});

test('trustRank: 保存ランクが Nuisance のとき -25 では留まり -20 で出る', async () => {
  const stored = (score) => ({ trust: { score, rank: 'Nuisance' } });
  assert.equal(trustRank(stored(-30), policy), 'Nuisance');
  assert.equal(trustRank(stored(-25), policy), 'Nuisance');
  assert.equal(trustRank(stored(-20.01), policy), 'Nuisance');
  assert.equal(trustRank(stored(-20), policy), 'Neutral');
  assert.equal(trustRank(stored(-19.99), policy), 'Neutral');
  assert.equal(trustRank(stored(-100), policy), 'Nuisance');
  assert.equal(trustRank(stored(0), policy), 'Neutral');
  assert.equal(trustRank(stored(250), policy), 'Credible');
});

test('trustRank: 保存ランクが Nuisance でなくても -30 以下で Nuisance に入る', async () => {
  assert.equal(trustRank({ trust: { score: -30, rank: 'Neutral' } }, policy), 'Nuisance');
  assert.equal(trustRank({ trust: { score: -30, rank: 'Credible' } }, policy), 'Nuisance');
  assert.equal(trustRank({ trust: { score: -25, rank: 'Neutral' } }, policy), 'Neutral');
});

test('trustRank: Banned は保存ランクより優先する', async () => {
  assert.equal(trustRank({ ban: { score: 1 }, trust: { score: -50, rank: 'Nuisance' } }, policy), 'Banned');
});

test('buildPolicy: exitScore の既定は -20 で、範囲外は拒否する', async () => {
  assert.equal(buildPolicy({}).trust.Nuisance.exitScore, -20);
  assert.equal(buildPolicy({ trust: { Nuisance: { exitScore: -25 } } }).trust.Nuisance.exitScore, -25);
  assert.throws(() => buildPolicy({ trust: { Nuisance: { exitScore: -30 } } }));
  assert.throws(() => buildPolicy({ trust: { Nuisance: { exitScore: 0 } } }));
  assert.throws(() => buildPolicy({ trust: { Nuisance: { exitScore: -100.01 } } }));
  assert.throws(() => buildPolicy({ trust: { Nuisance: { exitScore: -100 } } }));
  assert.doesNotThrow(() => buildPolicy({ trust: { Nuisance: { exitScore: -29.99 } } }));
});

test('trustDecayFactor: τ=90日で減衰し、未来の日付は減衰しない', async () => {
  assert.equal(TRUST_DECAY_TAU_DAYS, 90);
  const now = new Date('2026-12-16T00:00:00.000Z');
  assert.equal(trustDecayFactor('2026-12-16', now), 1);
  assert.ok(Math.abs(trustDecayFactor('2026-09-17', now) - Math.exp(-1)) < 1e-12);
  assert.ok(Math.abs(trustDecayFactor('2026-06-19', now) - Math.exp(-2)) < 1e-12);
  assert.equal(trustDecayFactor('2026-12-17', now), 1);
  assert.equal(trustDecayFactor('not-a-date', now), 1);
});
