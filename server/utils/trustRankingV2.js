'use strict';

// TrustRank v2 の計算式（DB 非依存の純関数群）。
// 減衰・ランク・独立性・ノート採点の数式をここに集約し、Postgres / SQLite / InMemory で同じ値にする。

const DAY_MS = 86400000;

function isValidDay(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`));
}

function dayNum(day) {
  return Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
}

function dayStr(num) {
  return new Date(num * DAY_MS).toISOString().slice(0, 10);
}

function todayUtc(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function addDays(day, days) {
  return dayStr(dayNum(day) + days);
}

// 経過日数による指数減衰。未来日は 0 日として扱う。
function decayFactor(fromDay, toDay, tauDays) {
  const diff = Math.max(0, dayNum(toDay) - dayNum(fromDay));
  return Math.exp(-diff / tauDays);
}

function contribution(points, occurredDay, today, tauDays) {
  return Number(points) * decayFactor(occurredDay, today, tauDays);
}

// state: { value, rawSum, asOfDay, activeCount } に 1 因子のデルタを 1 日分として適用する。
function rollForward(state, delta, factorDay, tauDays) {
  const asOf = state.asOfDay ?? factorDay;
  const target = Math.max(dayNum(asOf), dayNum(factorDay));
  const targetDay = dayStr(target);
  return {
    asOfDay: targetDay,
    value: Number(state.value || 0) * decayFactor(asOf, targetDay, tauDays) + Number(delta || 0) * decayFactor(factorDay, targetDay, tauDays),
    rawSum: Number(state.rawSum || 0) + Number(delta || 0),
    activeCount: Number(state.activeCount || 0),
  };
}

// deltas: [{ points, day }] をまとめて適用する。差分のある日まで進めてから全差分をその日基準で足す。
function applyDeltas(state, deltas, tauDays, today) {
  const usable = (deltas || []).filter(d => Number.isFinite(Number(d.points)) && Number(d.points) !== 0 && isValidDay(d.day));
  if (usable.length === 0) return null;
  const byDay = new Map();
  let rawDelta = 0;
  for (const d of usable) {
    const n = dayNum(d.day);
    byDay.set(n, (byDay.get(n) || 0) + Number(d.points));
    rawDelta += Number(d.points);
  }
  if (rawDelta === 0 && [...byDay.values()].every(v => Math.abs(v) < 1e-12)) return null;
  let target = state?.asOfDay && isValidDay(state.asOfDay) ? dayNum(state.asOfDay) : null;
  for (const n of byDay.keys()) target = target == null ? n : Math.max(target, n);
  if (target == null) target = dayNum(today);
  const targetDay = dayStr(target);
  const base = state?.asOfDay && isValidDay(state.asOfDay) ? Number(state.value || 0) * decayFactor(state.asOfDay, targetDay, tauDays) : 0;
  let value = base;
  for (const [n, sum] of byDay) {
    if (sum === 0) continue;
    value += sum * decayFactor(dayStr(n), targetDay, tauDays);
  }
  return {
    value,
    rawSum: Number(state?.rawSum || 0) + rawDelta,
    asOfDay: targetDay,
    activeCount: Number(state?.activeCount || 0),
  };
}

function stateToday(state, today, tauDays) {
  if (!state) return 0;
  if (!isValidDay(state.asOfDay)) return Number(state.value || 0);
  return Number(state.value || 0) * decayFactor(state.asOfDay, today, tauDays);
}

const RISK_LEVEL_LABELS = { notice: '影響なし', caution: '注意', restricted: '制限', severe: '重大' };
const TRUST_RANK_ORDER = ['Trusted', 'Reliable', 'Credible', 'Neutral', 'Nuisance'];

function riskLevelOf(riskToday, tiers) {
  if (riskToday >= tiers.severe) return 'severe';
  if (riskToday >= tiers.restricted) return 'restricted';
  if (riskToday >= tiers.caution) return 'caution';
  return 'notice';
}

function riskCeilingRank(riskToday, tiers) {
  if (riskToday >= tiers.severe) return 'Nuisance';
  if (riskToday >= tiers.restricted) return 'Neutral';
  if (riskToday >= tiers.caution) return 'Credible';
  return null;
}

// §3.7 のランク算出。trust 閾値・Nuisance ヒステリシス・risk 上限・Banned 優先。
function computeRankV2({ trustToday, riskToday, prevRank = null, banned = false, policy }) {
  const thresholds = policy.v2.trustThresholds;
  const tiers = policy.v2.risk.tiers;
  const level = riskLevelOf(riskToday, tiers);
  if (banned) return { rank: 'Banned', level, ceiling: null };
  let base;
  if (trustToday >= thresholds.Trusted) base = 'Trusted';
  else if (trustToday >= thresholds.Reliable) base = 'Reliable';
  else if (trustToday >= thresholds.Credible) base = 'Credible';
  else if (trustToday >= thresholds.Neutral) base = 'Neutral';
  else {
    const nuisance = policy.trust.Nuisance;
    if (prevRank === 'Nuisance' && trustToday < nuisance.exitScore) base = 'Nuisance';
    else if (trustToday <= nuisance.maxScore) base = 'Nuisance';
    else base = 'Neutral';
  }
  const ceiling = riskCeilingRank(riskToday, tiers);
  let final = base;
  if (ceiling) {
    const bi = TRUST_RANK_ORDER.indexOf(base);
    const ci = TRUST_RANK_ORDER.indexOf(ceiling);
    if (bi < ci) final = ceiling;
  }
  return { rank: final, level, ceiling };
}

function nextTrustRank(rank, policy) {
  const thresholds = policy.v2.trustThresholds;
  if (rank === 'Trusted') return { nextRank: null, nextAt: null };
  if (rank === 'Nuisance' || rank === 'Banned') return { nextRank: 'Neutral', nextAt: thresholds.Neutral };
  const index = TRUST_RANK_ORDER.indexOf(rank);
  const nextRank = TRUST_RANK_ORDER[index - 1];
  return { nextRank, nextAt: thresholds[nextRank] };
}

// §3.5 独立性・ブリッジング。relations:
//   follows: [[followerId, followingId], ...]（片方向を含む）
//   memberships: [[groupId, userId], ...]（アクティブのみ）
//   blocks: [[a, b], ...]（どちらかがブロック、無向として扱う）
//   imposterGroups: [[userId, ...], ...]（同一運営者の組）
function createSimilarity({ follows = [], memberships = [], blocks = [], imposterGroups = [] }) {
  const followSet = new Set();
  for (const [a, b] of follows) followSet.add(`${Number(a)}:${Number(b)}`);
  const groupSets = new Map();
  for (const [groupId, userId] of memberships) {
    const uid = Number(userId);
    if (!groupSets.has(uid)) groupSets.set(uid, new Set());
    groupSets.get(uid).add(String(groupId));
  }
  const blockSet = new Set();
  for (const [a, b] of blocks) {
    const x = Number(a); const y = Number(b);
    if (x === y) continue;
    blockSet.add(`${x}:${y}`); blockSet.add(`${y}:${x}`);
  }
  const imposterKey = new Map();
  imposterGroups.forEach((group, index) => {
    for (const id of group) imposterKey.set(Number(id), index);
  });
  const followsBetween = (a, b) => followSet.has(`${a}:${b}`);
  const jaccard = (a, b) => {
    const ga = groupSets.get(a); const gb = groupSets.get(b);
    if (!ga || !gb || ga.size === 0 || gb.size === 0) return 0;
    let common = 0;
    for (const g of ga) if (gb.has(g)) common += 1;
    return common / (ga.size + gb.size - common);
  };
  return function sim(i, j, config) {
    const a = Number(i); const b = Number(j);
    if (a === b) return 1;
    const mutual = followsBetween(a, b) && followsBetween(b, a) ? config.mutualFollow : 0;
    const oneWay = !mutual && (followsBetween(a, b) || followsBetween(b, a)) ? config.oneWayFollow : 0;
    const group = config.groupWeight * jaccard(a, b);
    const block = blockSet.has(`${a}:${b}`) ? 1 : 0;
    const imposter = imposterKey.has(a) && imposterKey.get(a) === imposterKey.get(b) ? 1 : 0;
    return Math.min(1, mutual + oneWay + group + block + imposter);
  };
}

// reactors: [{ userId, weight }] は前処理済み（著者自身・凍結・Banned・ブロック等を除いたもの）。
// 戻り値は証拠量 E。投稿点は award·E/(E+halfSaturation)。
function computeReactorEvidenceV2({ authorId, reactors, relations, bridging, seedSimilarity = null }) {
  const sim = seedSimilarity || createSimilarity(relations || {});
  const author = Number(authorId);
  const list = (reactors || []).map(r => ({ userId: Number(r.userId), weight: Number(r.weight) })).filter(r => r.weight > 0 && Number.isFinite(r.weight));
  if (list.length === 0) return 0;
  const scored = list.map(r => {
    const a = sim(r.userId, author, bridging);
    const bridge = 1 + bridging.beta * (1 - a);
    return { ...r, bridge, score: r.weight * bridge };
  }).sort((a, b) => b.score - a.score || a.userId - b.userId);
  const selected = [];
  let evidence = 0;
  for (const r of scored) {
    let m = 0;
    for (const s of selected) {
      const value = sim(r.userId, s, bridging);
      if (value > m) m = value;
    }
    const independence = (1 - m) * (1 - m);
    evidence += r.score * independence;
    selected.push(r.userId);
  }
  return evidence;
}

function postAward(evidence, config) {
  if (!(evidence > 0)) return 0;
  return config.award * evidence / (evidence + config.halfSaturation);
}

// §3.6(a) 却下ノート。base(r) = log2(1 + rejectedBase + r)（rejectedBase=1 で r=0→1, 1→1.58, 2→2…）。
function noteRejectedBase(r30, noteConfig) {
  const base = noteConfig.rejectedLogBase ?? 2;
  return Math.log((noteConfig.rejectedBase ?? 1) + 1 + Math.max(0, Number(r30) || 0)) / Math.log(base);
}

function noteRejectedPoints({ r30, weightedRatio, policy }) {
  const noteConfig = policy.v2.note;
  const ratio = Number(weightedRatio) || 0;
  const contest = (1 - ratio) < policy.notes.rejectRatio + noteConfig.contestMargin ? noteConfig.contestFactor : 1;
  return -(noteRejectedBase(r30, noteConfig) * contest);
}

// §3.6(b) 評価一致の難易度重み。p は後続独立票の重み付き賛成率。
function noteVoteDifficulty(p, noteConfig) {
  const value = Math.min(1, Math.max(0, Number(p)));
  return noteConfig.reviewerMinWeight + noteConfig.reviewerDifficultyScale * Math.abs(2 * value - 1);
}

function noteVotePoints({ helpful, p, laterRatio, policy }) {
  const config = policy.v2.note;
  const weighted = Number(p);
  if (weighted < laterRatio && weighted > 1 - laterRatio) return null;
  const correct = Boolean(helpful) === (weighted >= laterRatio);
  const weight = noteVoteDifficulty(weighted, config);
  return { points: correct ? weight : -weight, weight, correct };
}

// §3.6(c) 投票 weight の実績補正。correctSum/wrongSum は重みの合計（wrongSum は正の大きさ）。
function ratingWeightWithAccuracy({ rankWeight, correctSum = 0, wrongSum = 0, noteConfig, maxWeight }) {
  const prior = noteConfig.ratingAccuracyPrior;
  const total = Math.max(0, Number(correctSum)) + Math.max(0, Number(wrongSum));
  const accuracy = (Math.max(0, Number(correctSum)) + prior) / (total + 2 * prior);
  const raw = Number(rankWeight) + noteConfig.ratingAccuracyScale * (accuracy - 0.5);
  return Math.min(maxWeight, Math.max(1, raw));
}

// 影響カテゴリの表示定義（ai-rule: 内部用語を利用者向けに出さない）。
const CATEGORY_CATALOG = {
  post_reactions: { axis: 'trust', label: '投稿への良い反応', detail: 'あなたの投稿に反応がありました。つながりの近い人ばかりの反応や、多数の投稿への反応は小さく数えます。', kind: 'award', visibility: 'detail' },
  post_trust_penalty: { axis: 'trust', label: '公開されたノートがある投稿', detail: '公開されたノートが付いた投稿です。', kind: 'penalty', visibility: 'detail' },
  note_public: { axis: 'trust', label: '役に立ったノート', detail: 'あなたのノートが公開されました。', kind: 'award', visibility: 'detail' },
  note_rejected: { axis: 'trust', label: '内容が不十分とされたノート', detail: 'あなたのノートが内容が不十分と判定されました。', kind: 'penalty', visibility: 'detail' },
  note_vote_correct: { axis: 'trust', label: 'ノートの評価が一致', detail: 'あなたのノート評価が、ほかの人の判断と一致しました。', kind: 'award', visibility: 'detail' },
  note_vote_wrong: { axis: 'trust', label: 'ノートの評価が不一致', detail: 'あなたのノート評価が、ほかの人の判断と違いました。', kind: 'penalty', visibility: 'detail' },
  report_approved: { axis: 'risk', label: '運営が適切と確認した違反', detail: null, coarse: '通報が適切と確認されました。内容は表示されません。', kind: 'award', visibility: 'coarse' },
  false_report: { axis: 'risk', label: '根拠のない通報', detail: null, coarse: '根拠のない通報と確認されました。内容は表示されません。', kind: 'award', visibility: 'coarse' },
  manual_ban: { axis: 'risk', label: '運営による利用制限', detail: null, coarse: '運営により利用が制限されています。', kind: 'award', visibility: 'coarse' },
  retraction: { axis: 'trust', label: '取り消された判定', detail: '以前の判定が取り消されました。', kind: 'reversal', visibility: 'detail' },
  operator_adjustment: { axis: 'trust', label: '運営による調整', detail: '運営が内容を確認して調整しました。', kind: 'award', visibility: 'detail' },
  legacy_operator_adjustment: { axis: 'trust', label: '以前の運営調整', detail: '旧方式で行われた調整です（現在のスコアには影響しません）。', coarse: '旧方式で行われた調整です（現在のスコアには影響しません）。', kind: 'baseline', visibility: 'coarse' },
};

function catalogFor(category) {
  return CATEGORY_CATALOG[category] || null;
}

function factorKindFor(category, points) {
  const catalog = catalogFor(category);
  if (category === 'retraction') return 'reversal';
  if (category === 'legacy_operator_adjustment') return 'baseline';
  if (catalog && catalog.kind) return catalog.kind;
  return Number(points) >= 0 ? 'award' : 'penalty';
}

function round1(value) {
  return Math.round(Number(value) * 10) / 10;
}

function cursorEncode(day, id) {
  return Buffer.from(`${day}|${id}`, 'utf8').toString('base64url');
}

function cursorDecode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(value)) return null;
  let raw;
  try { raw = Buffer.from(value, 'base64url').toString('utf8'); } catch (_) { return null; }
  const match = /^(\d{4}-\d{2}-\d{2})\|(\d+)$/.exec(raw);
  if (!match || !isValidDay(match[1])) return null;
  const id = match[2].length <= 15 ? Number(match[2]) : match[2];
  return { day: match[1], id };
}

// summary API の応答を組み立てる（state はアダプタから取得した生の値）。
function buildSummaryView({ state, today, policy }) {
  const trustAxis = state.axes?.trust || null;
  const riskAxis = state.axes?.risk || null;
  const rankRow = state.rank || null;
  const trustToday = stateToday(trustAxis, today, policy.v2.tauDays.trust);
  const riskToday = stateToday(riskAxis, today, policy.v2.tauDays.risk);
  const banned = Boolean(rankRow?.banned);
  const computed = computeRankV2({ trustToday, riskToday, prevRank: rankRow?.trustRank ?? null, banned, policy });
  const { nextRank, nextAt } = nextTrustRank(computed.rank, policy);
  const categories = [];
  for (const row of state.categories || []) {
    const catalog = catalogFor(row.category);
    const tau = row.axis === 'risk' ? policy.v2.tauDays.risk : policy.v2.tauDays.trust;
    const points = stateToday({ value: row.value, asOfDay: row.asOfDay }, today, tau);
    if (Math.abs(points) < 0.05) continue;
    categories.push({
      axis: row.axis,
      category: row.category,
      label: catalog?.label || row.category,
      points: round1(points),
      count: Number(row.activeCount || 0),
      kind: catalog?.kind || (points >= 0 ? 'award' : 'penalty'),
    });
  }
  categories.sort((a, b) => (a.axis === b.axis ? b.points - a.points : a.axis === 'trust' ? -1 : 1));
  return {
    asOfDay: today,
    version: Number(state.version || 0),
    trust: {
      score: round1(trustToday),
      rank: computed.rank,
      label: `${computed.rank} User`,
      nextRank,
      nextAt,
    },
    risk: {
      score: round1(riskToday),
      level: computed.level,
      label: RISK_LEVEL_LABELS[computed.level] || RISK_LEVEL_LABELS.notice,
      ceilingRank: computed.ceiling,
    },
    categories,
  };
}

// factors API の 1 行をホワイトリストで整形する（metadata や相手 ID は返さない）。
function buildFactorItem(row, today, policy) {
  const catalog = catalogFor(row.category);
  const axis = row.axis;
  const tau = axis === 'risk' ? policy.v2.tauDays.risk : policy.v2.tauDays.trust;
  const visibility = row.visibility === 'coarse' ? 'coarse' : 'detail';
  const detail = row.kind === 'baseline'
    ? catalog?.detail
    : (visibility === 'coarse' ? (catalog?.coarse || catalog?.detail) : (catalog?.detail || catalog?.label));
  const rawPoints = Number(row.points);
  const effective = rawPoints * decayFactor(row.occurredDay, today, tau);
  const points = visibility === 'coarse' ? Math.round(rawPoints / 5) * 5 : round1(rawPoints);
  let source = null;
  let url;
  const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : null;
  if (visibility === 'detail' && (row.sourceType === 'post' || row.sourceType === 'note') && row.sourceId != null) {
    source = { type: row.sourceType, id: Number(row.sourceId) };
    if (row.sourceType === 'post') url = `/posts/${Number(row.sourceId)}`;
    else if (metadata?.postId) url = `/posts/${Number(metadata.postId)}`;
  }
  const item = {
    id: String(row.id),
    axis,
    category: row.category,
    label: catalog?.label || row.category,
    description: detail || '',
    kind: row.kind,
    points,
    effective: round1(effective),
    occurredAt: row.occurredDay,
    expiresAt: row.expiresAt || null,
    status: 'active',
    visibility,
    source,
  };
  if (url) item.url = url;
  return item;
}

// v2 の状態から v1 と同じ形のプロフィールを作る。v2: true を付けて、trustRank が
// このランクを正として扱えるようにする。
function buildV2Profile(state, { today = todayUtc(), policy } = {}) {
  const rankRow = state?.rank || null;
  const trustScore = stateToday(state?.axes?.trust || null, today, policy.v2.tauDays.trust);
  const riskScore = stateToday(state?.axes?.risk || null, today, policy.v2.tauDays.risk);
  const banned = Boolean(rankRow?.banned);
  const computed = computeRankV2({ trustToday: trustScore, riskToday: riskScore, prevRank: rankRow?.trustRank ?? null, banned, policy });
  return {
    v2: true,
    trust: { score: round1(trustScore), rank: computed.rank, successes: 0, positiveDays: 0 },
    ban: { score: banned ? 1 : 0, successes: 0, positiveDays: 0 },
    risk: { score: round1(riskScore), level: computed.level },
  };
}

// trust_rank_state の保存値だけから作る（一括取得用）。保存時点のスコアなので、
// 翌日以降は保存ランクのままにする。
function buildV2ProfileFromRank(rankRow, { policy } = {}) {
  if (!rankRow) return { v2: true, trust: { score: 0, rank: 'Neutral', successes: 0, positiveDays: 0 }, ban: { score: 0, successes: 0, positiveDays: 0 }, risk: { score: 0, level: 'notice' } };
  const banned = Boolean(rankRow.banned);
  const level = rankRow.riskLevel || riskLevelOf(Number(rankRow.riskScore || 0), policy.v2.risk.tiers);
  return {
    v2: true,
    trust: { score: round1(Number(rankRow.trustScore || 0)), rank: rankRow.rank || 'Neutral', successes: 0, positiveDays: 0 },
    ban: { score: banned ? 1 : 0, successes: 0, positiveDays: 0 },
    risk: { score: round1(Number(rankRow.riskScore || 0)), level },
  };
}

module.exports = {
  DAY_MS, isValidDay, dayNum, dayStr, todayUtc, addDays, decayFactor, contribution,
  rollForward, applyDeltas, stateToday, riskLevelOf, riskCeilingRank, computeRankV2,
  nextTrustRank, createSimilarity, computeReactorEvidenceV2, postAward, noteRejectedBase,
  noteRejectedPoints, noteVoteDifficulty, noteVotePoints, ratingWeightWithAccuracy,
  CATEGORY_CATALOG, catalogFor, factorKindFor, round1, cursorEncode, cursorDecode,
  buildSummaryView, buildFactorItem, RISK_LEVEL_LABELS, TRUST_RANK_ORDER,
  buildV2Profile, buildV2ProfileFromRank,
};
