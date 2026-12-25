#!/usr/bin/env node
'use strict';

// TrustRank v2 シャドー分布比較（読み取り専用・§8.2）。
// 使い方:
//   node server/scripts/trustrank-v2-compare.js [--out=path.json] [--md=path.md] [--csv=dir] [--top=30] [--samples=20]
// v1 ランク（trustRank(getReputationProfile)）と v2 ランク（trust_rank_state）を並べ、
// ランク遷移行列・スコア分位・ヒストグラム・大きく変動した上位 N 人・ゲーミング検証シナリオを出力する。
// SELECT のみで DB を読み取り、何も書き込まない。

const path = require('node:path');
const fs = require('node:fs');

const trustV2 = require('../utils/trustRankingV2');
const { buildPolicy, trustRank } = require('../utils/reputationPolicy');

const RANKS = ['Trusted', 'Reliable', 'Credible', 'Neutral', 'Nuisance', 'Banned'];
const RANK_STEP = { Trusted: 5, Reliable: 4, Credible: 3, Neutral: 2, Nuisance: 1, Banned: 0 };
const QUANTILES = [0.1, 0.25, 0.5, 0.75, 0.9, 0.99];

function quantile(sortedValues, p) {
  const values = sortedValues.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (values.length === 0) return null;
  const pos = (values.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return values[lo];
  return values[lo] + (values[hi] - values[lo]) * (pos - lo);
}

function rankIndex(rank) {
  return Object.prototype.hasOwnProperty.call(RANK_STEP, rank) ? RANK_STEP[rank] : null;
}

function histogramOf(scores, thresholds) {
  const bins = { negative: 0, neutral: 0, credible: 0, reliable: 0, trusted: 0 };
  for (const raw of scores) {
    const score = Number(raw) || 0;
    if (score < thresholds.Neutral) bins.negative += 1;
    else if (!(score >= thresholds.Credible)) bins.neutral += 1;
    else if (!(score >= thresholds.Reliable)) bins.credible += 1;
    else if (!(score >= thresholds.Trusted)) bins.reliable += 1;
    else bins.trusted += 1;
  }
  return bins;
}

function histogramLabels(thresholds) {
  return [
    { key: 'negative', label: `<${thresholds.Neutral}` },
    { key: 'neutral', label: `${thresholds.Neutral}-${thresholds.Credible}` },
    { key: 'credible', label: `${thresholds.Credible}-${thresholds.Reliable}` },
    { key: 'reliable', label: `${thresholds.Reliable}-${thresholds.Trusted}` },
    { key: 'trusted', label: `>=${thresholds.Trusted}` },
  ];
}

// v1 の証拠量（ReputationService.positivePostEvidence と同じ式）。follows の連結成分ごとに逓減和。
function v1Evidence({ reactors, follows }) {
  const parent = new Map(reactors.map(r => [Number(r.userId), Number(r.userId)]));
  const find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const link = (a, b) => { if (parent.has(a) && parent.has(b)) parent.set(find(a), find(b)); };
  for (const [a, b] of follows || []) link(Number(a), Number(b));
  const clusters = new Map();
  for (const r of reactors) {
    const root = find(Number(r.userId));
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(Number(r.weight));
  }
  let evidence = 0;
  for (const members of clusters.values()) {
    members.sort((a, b) => b - a);
    members.forEach((weight, index) => { evidence += weight / (index + 1); });
  }
  return evidence;
}

function buildScenarios(policy) {
  const clusterIds = Array.from({ length: 50 }, (_, i) => 2 + i);
  const clusterFollows = [];
  for (const a of clusterIds) for (const b of clusterIds) if (a !== b) clusterFollows.push([a, b]);
  const clusterReactors = clusterIds.map(userId => ({ userId, weight: 1 }));
  const clusterV1E = v1Evidence({ reactors: clusterReactors, follows: clusterFollows });
  const clusterV2E = trustV2.computeReactorEvidenceV2({
    authorId: 1, reactors: clusterReactors,
    relations: { follows: clusterFollows, memberships: [], blocks: [], imposterGroups: [] },
    bridging: policy.v2.bridging,
  });
  const unrelatedReactors = Array.from({ length: 10 }, (_, i) => ({ userId: 100 + i, weight: 1 }));
  const unrelatedV1E = v1Evidence({ reactors: unrelatedReactors, follows: [] });
  const unrelatedV2E = trustV2.computeReactorEvidenceV2({
    authorId: 1, reactors: unrelatedReactors,
    relations: { follows: [], memberships: [], blocks: [], imposterGroups: [] },
    bridging: policy.v2.bridging,
  });
  const awardV1 = e => (e > 0 ? policy.positivePost.award * e / (e + policy.positivePost.halfSaturation) : 0);
  const awardV2 = e => trustV2.postAward(e, policy.v2.postAward);

  const cluster = { v1Evidence: clusterV1E, v2Evidence: clusterV2E, v1Award: awardV1(clusterV1E), v2Award: awardV2(clusterV2E) };
  const unrelated = { v1Evidence: unrelatedV1E, v2Evidence: unrelatedV2E, v1Award: awardV1(unrelatedV1E), v2Award: awardV2(unrelatedV2E) };

  const rejections = [0, 1, 2, 3, 4].map(r30 => ({
    r30,
    v1Points: policy.penalties.rejectedNote,
    v2Points: trustV2.noteRejectedPoints({ r30, weightedRatio: 0, policy }),
  }));

  const reportApprovals = [1, 2, 3, 4].map(count => {
    const risk = count * policy.v2.risk.reportApproved;
    return { count, v1Points: count * policy.penalties.approvedReport, v2Risk: risk, v2Level: trustV2.riskLevelOf(risk, policy.v2.risk.tiers) };
  });

  return {
    cluster,
    unrelated,
    rejections,
    reportApprovals,
    expectations: {
      clusterLowerThanV1: cluster.v2Award < cluster.v1Award && cluster.v2Award < 6.5,
      unrelatedAtLeastV1: unrelated.v2Award >= unrelated.v1Award && unrelated.v2Award > 7,
      clusterRatioAtLeast130: unrelated.v2Award >= cluster.v2Award * 1.3,
      rejectionsGrowWithR30: rejections.every((row, i) => i === 0 || Math.abs(row.v2Points) >= Math.abs(rejections[i - 1].v2Points)),
      reportLevels: reportApprovals.map(r => r.v2Level).join(',') === 'caution,restricted,restricted,severe',
    },
  };
}

// 純関数: v1/v2 の行から比較結果を組み立てる（DB 非依存・テスト用）。
function buildCompareReport({ rows, policy, today = trustV2.todayUtc(), movers = [], sampleDeltas = [], top = 30 }) {
  const matrix = {};
  for (const from of RANKS) { matrix[from] = {}; for (const to of RANKS) matrix[from][to] = 0; }
  const transitions = { same: 0, up1: 0, up2plus: 0, down1: 0, down2plus: 0, down2plusWithoutRisk: 0, unknown: 0 };
  const v1Scores = [];
  const v2Scores = [];
  const v1RankCounts = {}; const v2RankCounts = {};
  for (const r of RANKS) { v1RankCounts[r] = 0; v2RankCounts[r] = 0; }
  for (const row of rows) {
    const v1Rank = RANKS.includes(row.v1Rank) ? row.v1Rank : 'Neutral';
    const v2Rank = RANKS.includes(row.v2Rank) ? row.v2Rank : 'Neutral';
    matrix[v1Rank][v2Rank] += 1;
    v1RankCounts[v1Rank] += 1; v2RankCounts[v2Rank] += 1;
    v1Scores.push(Number(row.v1Score) || 0); v2Scores.push(Number(row.v2Score) || 0);
    const diff = rankIndex(v2Rank) - rankIndex(v1Rank);
    if (diff === 0) transitions.same += 1;
    else if (diff === 1) transitions.up1 += 1;
    else if (diff >= 2) transitions.up2plus += 1;
    else if (diff === -1) transitions.down1 += 1;
    else if (diff <= -2) { transitions.down2plus += 1; if (!row.hasRiskFactor) transitions.down2plusWithoutRisk += 1; }
    else transitions.unknown += 1;
  }
  const total = rows.length;
  const quantiles = { v1: {}, v2: {} };
  for (const p of QUANTILES) { quantiles.v1[`p${Math.round(p * 100)}`] = quantile(v1Scores, p); quantiles.v2[`p${Math.round(p * 100)}`] = quantile(v2Scores, p); }
  const v1Thresholds = {
    Neutral: policy.trust.Neutral.minScore, Credible: policy.trust.Credible.minScore,
    Reliable: policy.trust.Reliable.minScore, Trusted: policy.trust.Trusted.minScore,
  };
  const v2Thresholds = policy.v2.trustThresholds;
  const histograms = { v1: histogramOf(v1Scores, v1Thresholds), v2: histogramOf(v2Scores, v2Thresholds) };
  const trustedRatio = v1RankCounts.Trusted === 0
    ? (v2RankCounts.Trusted === 0 ? 1 : null)
    : v2RankCounts.Trusted / v1RankCounts.Trusted;
  const sampleMaxDelta = sampleDeltas.length ? Math.max(...sampleDeltas.map(d => Math.abs(d))) : 0;
  const sortedMovers = [...movers].sort((a, b) => Math.abs(rankIndex(b.v2Rank) - rankIndex(b.v1Rank)) - Math.abs(rankIndex(a.v2Rank) - rankIndex(a.v1Rank))
    || Math.abs(b.v2Score - b.v1Score) - Math.abs(a.v2Score - a.v1Score) || a.userId - b.userId).slice(0, top);
  const checks = {
    down2plusWithoutRiskZero: transitions.down2plusWithoutRisk === 0,
    trustedRatioWithinHalfToDouble: trustedRatio != null && trustedRatio >= 0.5 && trustedRatio <= 1.5,
    transparencySampleWithinTolerance: sampleMaxDelta <= 0.1,
  };
  return {
    generatedAt: new Date().toISOString(), today, total,
    matrix, transitions, v1RankCounts, v2RankCounts,
    quantiles, histograms, histogramLabels: { v1: histogramLabels(v1Thresholds), v2: histogramLabels(v2Thresholds) },
    trustedRatio, sampleDeltas: sampleDeltas.map(d => Math.round(d * 1e6) / 1e6), sampleMaxDelta,
    bigMovers: sortedMovers, checks,
  };
}

async function collectCompareData(adapter, { policy = buildPolicy(), top = 30, samples = 20, today = trustV2.todayUtc() } = {}) {
  const pool = adapter.pool;
  if (!pool) throw new Error('trustrank-v2-compare requires a PostgreSQL adapter');
  const idRows = (await pool.query(`
    SELECT user_id FROM trust_ranks
    UNION SELECT user_id FROM trust_rank_state
    UNION SELECT user_id FROM reputation_profiles WHERE dimension IN ('trust','ban')
    ORDER BY user_id`)).rows;
  const ids = idRows.map(r => Number(r.user_id));
  const profiles = {};
  for (let i = 0; i < ids.length; i += 500) {
    Object.assign(profiles, await adapter.getReputationProfiles(ids.slice(i, i + 500)));
  }
  const v2Rows = (await pool.query('SELECT user_id, trust_score, trust_rank, risk_score, risk_level, banned FROM trust_rank_state')).rows;
  const v2ById = new Map(v2Rows.map(r => [Number(r.user_id), r]));
  const riskIds = new Set((await pool.query("SELECT DISTINCT user_id FROM trust_factors WHERE status='active' AND axis='risk'")).rows.map(r => Number(r.user_id)));

  const rows = ids.map(uid => {
    const profile = profiles[uid] || {};
    const v1Rank = trustRank(profile, policy);
    const v1Score = Number(profile.trust?.score || 0);
    const v2 = v2ById.get(uid);
    return {
      userId: uid,
      v1Rank, v1Score,
      v2Rank: v2 ? v2.trust_rank : 'Neutral',
      v2Score: v2 ? Number(v2.trust_score || 0) : 0,
      v2RiskScore: v2 ? Number(v2.risk_score || 0) : 0,
      v2RiskLevel: v2 ? v2.risk_level : 'notice',
      v2Banned: v2 ? Boolean(v2.banned) : false,
      hasRiskFactor: riskIds.has(uid),
    };
  });

  const rankDiff = r => rankIndex(r.v2Rank) - rankIndex(r.v1Rank);
  const moverBase = rows.filter(r => Math.abs(rankDiff(r)) >= 2)
    .sort((a, b) => Math.abs(rankDiff(b)) - Math.abs(rankDiff(a)) || Math.abs(b.v2Score - b.v1Score) - Math.abs(a.v2Score - a.v1Score) || a.userId - b.userId)
    .slice(0, top);
  const moverIds = moverBase.map(r => r.userId);
  const categoriesByUser = new Map();
  const dailyByUser = new Map();
  if (moverIds.length) {
    const catRows = (await pool.query('SELECT user_id, axis, category, value, raw_sum, as_of_day::text AS as_of_day, active_count FROM trust_category_state WHERE user_id = ANY($1::bigint[]) ORDER BY user_id, axis, value DESC', [moverIds])).rows;
    for (const c of catRows) {
      const uid = Number(c.user_id);
      if (!categoriesByUser.has(uid)) categoriesByUser.set(uid, []);
      const tau = c.axis === 'risk' ? policy.v2.tauDays.risk : policy.v2.tauDays.trust;
      const points = trustV2.stateToday({ value: Number(c.value), asOfDay: c.as_of_day }, today, tau);
      categoriesByUser.get(uid).push({ axis: c.axis, category: c.category, points: trustV2.round1(points), rawSum: Number(c.raw_sum), activeCount: Number(c.active_count) });
    }
    const dailyRows = (await pool.query('SELECT user_id, dimension, SUM(positive) AS positive, SUM(negative) AS negative, SUM(successes) AS successes FROM reputation_daily WHERE user_id = ANY($1::bigint[]) GROUP BY user_id, dimension ORDER BY user_id, dimension', [moverIds])).rows;
    for (const d of dailyRows) {
      const uid = Number(d.user_id);
      if (!dailyByUser.has(uid)) dailyByUser.set(uid, []);
      dailyByUser.get(uid).push({ dimension: d.dimension, positive: Number(d.positive), negative: Number(d.negative), successes: Number(d.successes) });
    }
  }
  const movers = moverBase.map(r => ({ ...r, steps: Math.abs(rankDiff(r)), direction: rankDiff(r) > 0 ? 'up' : 'down', categories: categoriesByUser.get(r.userId) || [], v1Daily: dailyByUser.get(r.userId) || [] }));

  // 透明ビューの内訳合計 ≒ 軸スコア（サンプル users）: カテゴリ状態の減衰後合計と軸状態の減衰後値の差。
  const sampleDeltas = [];
  const axisRows = (await pool.query("SELECT user_id, value, as_of_day::text AS as_of_day FROM trust_axis_state WHERE axis='trust' ORDER BY value DESC LIMIT $1", [samples])).rows;
  for (const a of axisRows) {
    const uid = Number(a.user_id);
    const catSum = (await pool.query("SELECT axis, category, value, as_of_day::text AS as_of_day FROM trust_category_state WHERE user_id=$1 AND axis='trust'", [uid])).rows
      .reduce((sum, c) => sum + trustV2.stateToday({ value: Number(c.value), asOfDay: c.as_of_day }, today, policy.v2.tauDays.trust), 0);
    const axisValue = trustV2.stateToday({ value: Number(a.value), asOfDay: a.as_of_day }, today, policy.v2.tauDays.trust);
    sampleDeltas.push(catSum - axisValue);
  }

  const report = buildCompareReport({ rows, policy, today, movers, sampleDeltas, top });
  report.scenarios = buildScenarios(policy);
  report.checks.scenariosPassed = Object.values(report.scenarios.expectations).every(Boolean);
  report.pass = Object.values(report.checks).every(Boolean);
  return report;
}

function pct(count, total) { return total > 0 ? `${(count / total * 100).toFixed(1)}%` : '-'; }

function formatMarkdown(report) {
  const lines = [];
  lines.push('# TrustRank v2 シャドー分布比較（v1 → v2）');
  lines.push('');
  lines.push(`- 集計日: ${report.today}（生成 ${report.generatedAt}）`);
  lines.push(`- 対象ユーザー: ${report.total}人（v1 ランクあり ${Object.values(report.v1RankCounts).reduce((a, b) => a + b, 0)}人）`);
  lines.push(`- 合格判定: **${report.pass ? 'PASS' : '要確認'}**（下振れ2段以上かつ risk なし=${report.transitions.down2plusWithoutRisk}、Trusted 比=${report.trustedRatio == null ? 'n/a' : report.trustedRatio.toFixed(2)}、内訳差 max=${report.sampleMaxDelta.toFixed(4)}）`);
  lines.push('');
  lines.push('## ランク遷移行列（行: v1、列: v2、人数）');
  lines.push('');
  lines.push(`| v1 \\ v2 | ${RANKS.join(' | ')} | 合計 |`);
  lines.push(`|---|${RANKS.map(() => '---').join('|')}|---|`);
  for (const from of RANKS) {
    const rowTotal = RANKS.reduce((s, to) => s + report.matrix[from][to], 0);
    lines.push(`| ${from} | ${RANKS.map(to => `${report.matrix[from][to]} (${pct(report.matrix[from][to], report.total)})`).join(' | ')} | ${rowTotal} |`);
  }
  lines.push(`| 合計 | ${RANKS.map(to => report.v2RankCounts[to]).join(' | ')} | ${report.total} |`);
  lines.push('');
  lines.push('## 遷移の内訳');
  lines.push('');
  lines.push(`- 同順位: ${report.transitions.same}人`);
  lines.push(`- 上振れ: +1段 ${report.transitions.up1}人 / +2段以上 ${report.transitions.up2plus}人`);
  lines.push(`- 下振れ: -1段 ${report.transitions.down1}人 / -2段以上 ${report.transitions.down2plus}人（うち risk なし ${report.transitions.down2plusWithoutRisk}人）`);
  lines.push('');
  lines.push('## スコア分位');
  lines.push('');
  lines.push(`| 分位 | v1 trust | v2 trust |`);
  lines.push('|---|---|---|');
  for (const p of QUANTILES) {
    const key = `p${Math.round(p * 100)}`;
    const f = v => (v == null ? '-' : v.toFixed(1));
    lines.push(`| ${key} | ${f(report.quantiles.v1[key])} | ${f(report.quantiles.v2[key])} |`);
  }
  lines.push('');
  lines.push('## ヒストグラム（人数）');
  lines.push('');
  const labelsV1 = report.histogramLabels.v1;
  lines.push(`| 区分 | v1 | v2 |`);
  lines.push('|---|---|---|');
  for (let i = 0; i < labelsV1.length; i += 1) {
    const key = labelsV1[i].key;
    lines.push(`| ${labelsV1[i].label} | ${report.histograms.v1[key]} | ${report.histograms.v2[key]} |`);
  }
  lines.push('');
  lines.push(`## 大きく変動した上位 ${report.bigMovers.length} 人（2段以上）`);
  lines.push('');
  lines.push('| userId | 向き | 段 | v1 ランク | v1 スコア | v2 ランク | v2 スコア | risk | v2 内訳 | v1 日次内訳 |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const m of report.bigMovers) {
    const cats = m.categories.map(c => `${c.category}:${c.points}`).join(', ');
    const daily = m.v1Daily.map(d => `${d.dimension}:+${d.positive.toFixed(1)}/${d.negative.toFixed(1)}`).join(', ');
    lines.push(`| ${m.userId} | ${m.direction === 'up' ? '上振れ' : '下振れ'} | ${m.steps} | ${m.v1Rank} | ${m.v1Score.toFixed(1)} | ${m.v2Rank} | ${m.v2Score.toFixed(1)} | ${m.v2RiskScore.toFixed(1)} (${m.v2RiskLevel}) | ${cats} | ${daily} |`);
  }
  lines.push('');
  lines.push('## ゲーミング検証シナリオ');
  lines.push('');
  const s = report.scenarios;
  lines.push(`- 相互フォロー50人クラスタ: v1 証拠 ${s.cluster.v1Evidence.toFixed(2)} → +${s.cluster.v1Award.toFixed(2)} / v2 証拠 ${s.cluster.v2Evidence.toFixed(2)} → +${s.cluster.v2Award.toFixed(2)}`);
  lines.push(`- 無関係10人: v1 証拠 ${s.unrelated.v1Evidence.toFixed(2)} → +${s.unrelated.v1Award.toFixed(2)} / v2 証拠 ${s.unrelated.v2Evidence.toFixed(2)} → +${s.unrelated.v2Award.toFixed(2)}`);
  lines.push(`- 連続却下ノート（r30=0〜4）: v1 ${s.rejections.map(r => r.v1Points).join(', ')} / v2 ${s.rejections.map(r => r.v2Points.toFixed(2)).join(', ')}`);
  lines.push(`- 承認済み通報 1〜4件: ${s.reportApprovals.map(r => `${r.count}件→risk ${r.v2Risk} (${r.v2Level})`).join(', ')}`);
  lines.push('');
  lines.push('## チェック');
  lines.push('');
  for (const [key, value] of Object.entries(report.checks)) lines.push(`- ${key}: ${value ? 'OK' : 'NG'}`);
  lines.push('');
  return lines.join('\n');
}

module.exports = {
  RANKS, RANK_STEP, QUANTILES, quantile, histogramOf, histogramLabels, v1Evidence, buildScenarios,
  buildCompareReport, collectCompareData, formatMarkdown,
};

if (require.main === module) {
  (async () => {
    require('dotenv').config({ path: path.join(__dirname, '../.env') });
    const args = process.argv.slice(2);
    const arg = (name, fallback) => { const found = args.find(a => a.startsWith(`${name}=`)); return found ? found.slice(name.length + 1) : fallback; };
    const out = arg('--out', null);
    const md = arg('--md', null);
    const csv = arg('--csv', null);
    const top = Number(arg('--top', '30')) || 30;
    const samples = Number(arg('--samples', '20')) || 20;
    const today = arg('--today', trustV2.todayUtc());
    const { createDatabaseAdapter } = require('../adapters');
    const adapter = createDatabaseAdapter();
    if (typeof adapter.connect === 'function') await adapter.connect();
    if (!adapter.pool) throw new Error('trustrank-v2-compare requires a PostgreSQL adapter');
    try {
      const report = await collectCompareData(adapter, { top, samples, today });
      const markdown = formatMarkdown(report);
      console.log(markdown);
      if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
      if (md) fs.writeFileSync(md, markdown);
      if (csv) {
        fs.mkdirSync(csv, { recursive: true });
        const moverRows = ['userId,direction,steps,v1_rank,v1_score,v2_rank,v2_score,v2_risk_score,v2_risk_level,v2_categories,v1_daily'];
        for (const m of report.bigMovers) {
          moverRows.push([m.userId, m.direction, m.steps, m.v1Rank, m.v1Score.toFixed(2), m.v2Rank, m.v2Score.toFixed(2), m.v2RiskScore.toFixed(2), m.v2RiskLevel,
            `"${m.categories.map(c => `${c.category}:${c.points}`).join('; ')}"`, `"${m.v1Daily.map(d => `${d.dimension}:+${d.positive.toFixed(1)}/${d.negative.toFixed(1)}`).join('; ')}"`].join(','));
        }
        fs.writeFileSync(path.join(csv, 'trustrank-v2-big-movers.csv'), `${moverRows.join('\n')}\n`);
        const matrixRows = ['v1\\v2,' + RANKS.join(',')];
        for (const from of RANKS) matrixRows.push(`${from},${RANKS.map(to => report.matrix[from][to]).join(',')}`);
        fs.writeFileSync(path.join(csv, 'trustrank-v2-transition-matrix.csv'), `${matrixRows.join('\n')}\n`);
      }
      if (!report.pass) process.exitCode = 2;
    } finally {
      if (typeof adapter.disconnect === 'function') await adapter.disconnect();
    }
  })().catch(error => { console.error('[trustrank-v2-compare] failed:', error); process.exit(1); });
}
