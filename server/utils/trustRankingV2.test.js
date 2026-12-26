'use strict';

// TrustRank v2 の数式・設定の単体テスト（DB 非依存）。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const trustV2 = require('./trustRankingV2');
const { buildPolicy, applyTrustRankMode } = require('./reputationPolicy');

const policy = buildPolicy({});

test('rollForward/applyDeltas: 過去日バックフィルでも Σ points·exp に一致する', () => {
  const now = '2026-12-25';
  let state = { value: 0, rawSum: 0, asOfDay: null, activeCount: 0 };
  state = trustV2.rollForward(state, 10, '2026-12-01', 90);
  assert.equal(state.asOfDay, '2026-12-01');
  assert.equal(state.value, 10);
  const read = trustV2.stateToday(state, now, 90);
  assert.ok(Math.abs(read - 10 * Math.exp(-24 / 90)) < 1e-9);

  state = trustV2.rollForward(state, -3, '2026-12-10', 90);
  assert.equal(state.asOfDay, '2026-12-10');
  const expectedAt10 = 10 * Math.exp(-9 / 90) - 3;
  assert.ok(Math.abs(state.value - expectedAt10) < 1e-9);

  // 過去日へ追加（バックフィル）: as_of は進まず、as_of 時点の値に減衰分が上乗せされる
  const backfilled = trustV2.rollForward(state, 5, '2026-12-05', 90);
  assert.equal(backfilled.asOfDay, '2026-12-10');
  const expectedBackfill = expectedAt10 + 5 * Math.exp(-5 / 90);
  assert.ok(Math.abs(backfilled.value - expectedBackfill) < 1e-9);
  assert.equal(backfilled.rawSum, 12);

  // 複数日のデルタをまとめて適用しても同じ結果
  const combined = trustV2.applyDeltas({ value: 0, rawSum: 0, asOfDay: null, activeCount: 0 }, [
    { points: 10, day: '2026-12-01' }, { points: -3, day: '2026-12-10' },
  ], 90, now);
  assert.equal(combined.asOfDay, '2026-12-10');
  assert.ok(Math.abs(combined.value - expectedAt10) < 1e-9);
  const summed = 10 * Math.exp(-24 / 90) - 3 * Math.exp(-15 / 90);
  assert.ok(Math.abs(trustV2.stateToday(combined, now, 90) - summed) < 1e-9);
});

test('rollForward: 未来日の因子でも as_of が進み、読み取りは未来を 0 日として扱う', () => {
  const state = trustV2.rollForward({ value: 0, rawSum: 0, asOfDay: null, activeCount: 0 }, 4, '2026-12-30', 90);
  assert.equal(state.asOfDay, '2026-12-30');
  assert.equal(trustV2.stateToday(state, '2026-12-25', 90), 4);
});

test('computeReactorEvidenceV2: 相互フォロー50人クラスタは無関係10人より小さく、無関係10人は award>7', () => {
  const follows = [];
  for (let i = 1; i <= 50; i += 1) for (let j = 1; j <= 50; j += 1) if (i !== j) follows.push([i, j]);
  const cluster = Array.from({ length: 50 }, (_, i) => ({ userId: i + 1, weight: 1 }));
  const clusterE = trustV2.computeReactorEvidenceV2({ authorId: 999, reactors: cluster, relations: { follows }, bridging: policy.v2.bridging });
  const clusterAward = trustV2.postAward(clusterE, policy.v2.postAward);
  assert.ok(clusterE < 4, `cluster E=${clusterE}`);
  assert.ok(clusterAward < 6, `cluster award=${clusterAward}`);

  const unrelated = Array.from({ length: 10 }, (_, i) => ({ userId: 100 + i, weight: 1 }));
  const unrelatedE = trustV2.computeReactorEvidenceV2({ authorId: 999, reactors: unrelated, relations: {}, bridging: policy.v2.bridging });
  const unrelatedAward = trustV2.postAward(unrelatedE, policy.v2.postAward);
  assert.ok(unrelatedAward > 7, `unrelated award=${unrelatedAward}`);
  assert.ok(clusterAward < unrelatedAward / 1.3);
});

test('computeReactorEvidenceV2: ブロック・同一運営者は独立に数えず、グループは Jaccard で効く', () => {
  const blocked = trustV2.computeReactorEvidenceV2({
    authorId: 9, reactors: [{ userId: 1, weight: 1 }, { userId: 2, weight: 1 }],
    relations: { blocks: [[1, 2]] }, bridging: policy.v2.bridging,
  });
  // 1 人目が a(1)=sim(1,9)=0 で bridge1.25、2 人目は m=1 → ind=0
  assert.ok(Math.abs(blocked - 1.25) < 1e-9);

  const imposters = trustV2.computeReactorEvidenceV2({
    authorId: 9, reactors: [{ userId: 1, weight: 1 }, { userId: 2, weight: 1 }],
    relations: { imposterGroups: [[1, 2]] }, bridging: policy.v2.bridging,
  });
  assert.ok(Math.abs(imposters - 1.25) < 1e-9);

  const sim = trustV2.createSimilarity({ memberships: [['g1', 1], ['g1', 2], ['g2', 2]] });
  assert.ok(Math.abs(sim(1, 2, policy.v2.bridging) - 0.15 * (1 / 2)) < 1e-9);
  const mutual = trustV2.createSimilarity({ follows: [[1, 2], [2, 1]] });
  assert.ok(Math.abs(mutual(1, 2, policy.v2.bridging) - 0.8) < 1e-9);
  const oneWay = trustV2.createSimilarity({ follows: [[1, 2]] });
  assert.ok(Math.abs(oneWay(1, 2, policy.v2.bridging) - 0.5) < 1e-9);
});

test('computeReactorEvidenceV2: 著者と近い反応者はブリッジ倍率が低い', () => {
  const relations = { follows: [[1, 9], [9, 1]] };
  const close = trustV2.computeReactorEvidenceV2({ authorId: 9, reactors: [{ userId: 1, weight: 1 }], relations, bridging: policy.v2.bridging });
  const far = trustV2.computeReactorEvidenceV2({ authorId: 9, reactors: [{ userId: 1, weight: 1 }], relations: {}, bridging: policy.v2.bridging });
  assert.ok(Math.abs(close - 1.05) < 1e-9);
  assert.ok(Math.abs(far - 1.25) < 1e-9);
});

test('noteRejectedPoints: r30 で対数的に増え、際どい却下は半分になる', () => {
  const points = r => trustV2.noteRejectedPoints({ r30: r, weightedRatio: 0.1, policy });
  assert.equal(points(0), -1);
  assert.ok(Math.abs(points(1) - -Math.log2(3)) < 1e-9);
  assert.equal(points(2), -2);
  assert.ok(Math.abs(points(3) - -Math.log2(5)) < 1e-9);
  assert.ok(points(3) < points(2) && points(2) < points(1) && points(1) < points(0));

  const close = trustV2.noteRejectedPoints({ r30: 0, weightedRatio: 0.25, policy });
  assert.ok(Math.abs(close - -0.5) < 1e-9);
  const clear = trustV2.noteRejectedPoints({ r30: 0, weightedRatio: 0.05, policy });
  assert.equal(clear, -1);
});

test('noteVotePoints / noteVoteDifficulty: p=0,1 で 1.0、p=0.5 で 0.25、中間は判定不能', () => {
  const at = p => trustV2.noteVoteDifficulty(p, policy.v2.note);
  assert.equal(at(0), 1);
  assert.equal(at(0.5), 0.25);
  assert.equal(at(1), 1);
  const correct = trustV2.noteVotePoints({ helpful: true, p: 1, laterRatio: 0.7, policy });
  assert.equal(correct.correct, true);
  assert.equal(correct.points, 1);
  const wrong = trustV2.noteVotePoints({ helpful: false, p: 1, laterRatio: 0.7, policy });
  assert.equal(wrong.correct, false);
  assert.equal(wrong.points, -1);
  assert.equal(trustV2.noteVotePoints({ helpful: true, p: 0.5, laterRatio: 0.7, policy }), null);
});

test('ratingWeightWithAccuracy: 実績補正は [1, maxWeight] に収まり、新規はランクそのまま', () => {
  const base = { rankWeight: 1.2, noteConfig: policy.v2.note, maxWeight: policy.notes.maxWeight };
  assert.ok(Math.abs(trustV2.ratingWeightWithAccuracy({ ...base, correctSum: 0, wrongSum: 0 }) - 1.2) < 1e-9);
  const high = trustV2.ratingWeightWithAccuracy({ ...base, correctSum: 1000, wrongSum: 0 });
  assert.ok(high <= policy.notes.maxWeight && high > 1.2);
  const low = trustV2.ratingWeightWithAccuracy({ ...base, correctSum: 0, wrongSum: 1000 });
  assert.ok(low >= 1 && low < 1.2);
  assert.equal(trustV2.ratingWeightWithAccuracy({ rankWeight: 1, noteConfig: policy.v2.note, maxWeight: 1.3, correctSum: 0, wrongSum: 1000 }), 1);
});

test('computeRankV2: 閾値・Nuisance ヒステリシス・Banned 優先', () => {
  const rank = (trustToday, extra = {}) => trustV2.computeRankV2({ trustToday, riskToday: 0, prevRank: null, banned: false, policy, ...extra });
  assert.equal(rank(1500).rank, 'Trusted');
  assert.equal(rank(1499.99).rank, 'Reliable');
  assert.equal(rank(500).rank, 'Reliable');
  assert.equal(rank(200).rank, 'Credible');
  assert.equal(rank(0).rank, 'Neutral');
  assert.equal(rank(-29.99).rank, 'Neutral');
  assert.equal(rank(-30).rank, 'Nuisance');
  assert.equal(rank(-25, { prevRank: 'Nuisance' }).rank, 'Nuisance');
  assert.equal(rank(-20, { prevRank: 'Nuisance' }).rank, 'Neutral');
  assert.equal(rank(-19.99, { prevRank: 'Nuisance' }).rank, 'Neutral');
  assert.equal(rank(2000, { banned: true }).rank, 'Banned');
  assert.equal(rank(-50, { banned: true }).rank, 'Banned');
});

test('computeRankV2: risk 上限 4 段（15/30/60）は高スコアの rank を抑えるだけ', () => {
  const rank = riskToday => trustV2.computeRankV2({ trustToday: 1600, riskToday, prevRank: null, banned: false, policy });
  assert.equal(rank(0).rank, 'Trusted');
  assert.equal(rank(14.99).rank, 'Trusted');
  assert.equal(rank(15).rank, 'Credible');
  assert.equal(rank(15).level, 'caution');
  assert.equal(rank(30).rank, 'Neutral');
  assert.equal(rank(30).level, 'restricted');
  assert.equal(rank(60).rank, 'Nuisance');
  assert.equal(rank(60).level, 'severe');
  // base が Nuisance なら ceiling で良くならない
  const low = trustV2.computeRankV2({ trustToday: -50, riskToday: 15, prevRank: null, banned: false, policy });
  assert.equal(low.rank, 'Nuisance');
});

test('risk 軸は τ=3650 日でも 3650 日後に 36.7% 残る（trust は 90 日で溶ける）', () => {
  const riskDecay = trustV2.decayFactor('2026-01-01', '2036-01-01', policy.v2.tauDays.risk);
  assert.ok(Math.abs(riskDecay - Math.exp(-1)) < 0.01, `riskDecay=${riskDecay}`);
  const trustDecay = trustV2.decayFactor('2026-01-01', '2026-04-01', policy.v2.tauDays.trust);
  assert.ok(trustDecay < 0.4);
});

test('キャップなし: 毎日加点し続けると累積は単調増加し、上限に張り付かない', () => {
  let state = { value: 0, rawSum: 0, asOfDay: null, activeCount: 0 };
  let previous = 0;
  for (let i = 0; i < 120; i += 1) {
    const day = trustV2.addDays('2026-01-01', i);
    const next = trustV2.applyDeltas(state, [{ points: 10, day }], 90, day);
    state = { ...state, ...next, rawSum: state.rawSum + 10, activeCount: state.activeCount + 1 };
    const today = trustV2.stateToday(state, day, 90);
    if (i > 5) assert.ok(today > previous, `day ${i}: ${today} <= ${previous}`);
    previous = today;
  }
  assert.ok(previous > 300, `expected uncapped accumulation, got ${previous}`);
  assert.equal(state.rawSum, 1200);
});

test('cursorEncode/Decode と buildFactorItem のぼかし', () => {
  const token = trustV2.cursorEncode('2026-12-01', 1180);
  assert.deepEqual(trustV2.cursorDecode(token), { day: '2026-12-01', id: 1180 });
  assert.equal(trustV2.cursorDecode('not-a-cursor'), null);
  assert.equal(trustV2.cursorDecode(Buffer.from('2026-13-99|1').toString('base64url')), null);

  const coarse = trustV2.buildFactorItem({
    id: 5, axis: 'risk', category: 'report_approved', kind: 'award', points: 15, occurredDay: '2026-12-20',
    expiresAt: null, visibility: 'coarse', sourceType: 'report', sourceId: 77, metadata: { reportId: 77 },
  }, '2026-12-25', policy);
  assert.equal(coarse.visibility, 'coarse');
  assert.equal(coarse.source, null);
  assert.equal(coarse.points, 15);
  assert.equal(coarse.description, '通報が適切と確認されました。内容は表示されません。');
  assert.equal('metadata' in coarse, false);
  assert.equal('url' in coarse, false);

  const coarse8 = trustV2.buildFactorItem({
    id: 6, axis: 'risk', category: 'false_report', kind: 'award', points: 8, occurredDay: '2026-12-20',
    expiresAt: null, visibility: 'coarse', sourceType: 'report', sourceId: 78, metadata: {},
  }, '2026-12-25', policy);
  assert.equal(coarse8.points, 10);

  const detail = trustV2.buildFactorItem({
    id: 7, axis: 'trust', category: 'post_reactions', kind: 'award', points: 6.4, occurredDay: '2026-12-25',
    expiresAt: '2028-06-17', visibility: 'detail', sourceType: 'post', sourceId: 12, metadata: {},
  }, '2026-12-25', policy);
  assert.deepEqual(detail.source, { type: 'post', id: 12 });
  assert.equal(detail.url, '/posts/12');
});

test('buildPolicy: v2 設定の検証（tau・tiers・beta・閾値）', () => {
  assert.equal(policy.v2.tauDays.trust, 90);
  assert.equal(policy.v2.tauDays.risk, 3650);
  assert.equal(policy.v2.bridging.beta, 0.25);
  assert.throws(() => buildPolicy({ v2: { tauDays: { trust: 100, risk: 50 } } }));
  assert.throws(() => buildPolicy({ v2: { bridging: { beta: 2 } } }));
  assert.throws(() => buildPolicy({ v2: { risk: { tiers: { caution: 30, restricted: 20, severe: 60 } } } }));
  assert.throws(() => buildPolicy({ v2: { trustThresholds: { Trusted: 100, Reliable: 500, Credible: 200, Neutral: 0 } } }));
  assert.doesNotThrow(() => buildPolicy({ v2: { observed: true } }));
});

test('TRUSTRANK_MODE: 既定は shadow（v1 判定のまま裏で v2 を書く）、v1 で停止、v2 で読み替え', () => {
  const previous = process.env.TRUSTRANK_MODE;
  try {
    delete process.env.TRUSTRANK_MODE;
    let p = buildPolicy({});
    assert.equal(p.v2.shadow, true);
    assert.equal(p.v2.enabled, false);
    process.env.TRUSTRANK_MODE = 'v1';
    p = buildPolicy({});
    assert.equal(p.v2.shadow, false);
    assert.equal(p.v2.enabled, false);
    process.env.TRUSTRANK_MODE = 'v2';
    p = buildPolicy({});
    assert.equal(p.v2.shadow, true);
    assert.equal(p.v2.enabled, true);
    process.env.TRUSTRANK_MODE = 'shadow';
    p = buildPolicy({});
    assert.equal(p.v2.shadow, true);
    assert.equal(p.v2.enabled, false);
    assert.equal(applyTrustRankMode(buildPolicy({})).v2.shadow, true);
  } finally {
    if (previous === undefined) delete process.env.TRUSTRANK_MODE; else process.env.TRUSTRANK_MODE = previous;
  }
});
