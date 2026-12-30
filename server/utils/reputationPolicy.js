'use strict';

const { parseFeatureAccess } = require('./featureAccess');

// 信頼スコアの指数減衰の時定数（日）。全イベントの寄与は経過日数で減衰する。
const TRUST_DECAY_TAU_DAYS = 90;

function trustDecayFactor(day, now = new Date()) {
  const ageMs = Date.parse(now.toISOString().slice(0, 10)) - Date.parse(day);
  if (!Number.isFinite(ageMs)) return 1;
  return Math.exp(-Math.max(0, ageMs) / 86400000 / TRUST_DECAY_TAU_DAYS);
}

function trustDecaySql(dialect, day) {
  const age = dialect === 'postgres'
    ? `GREATEST(0, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date - ${day}::date)`
    : `MAX(0, julianday(date('now')) - julianday(${day}))`;
  return `EXP(-${age}/${TRUST_DECAY_TAU_DAYS}.0)`;
}

const defaults = {
  featureAccess: {},
  notes: {
    engagedRate: 0.25, incidentalRate: 0.05, reviewEngagedRate: 0.5, reviewIncidentalRate: 0.15,
    relevanceLimit: 0.7, reviewRelevanceLimit: 0.9, minReviewVotes: 5, minPublicSample: 5,
    reviewRatio: 0.7, publicRatio: 0.75, rejectRatio: 0.7, quorumRate: 0.1,
    minIndependentAgeDays: 7, minLaterVotes: 5, laterRatio: 0.7, maxRatings: 200,
    maxCandidates: 500, maxNotesPerPost: 20, maxWeight: 1.3, penalty: 0.1,
    requestActiveDays: 14, requestHistoryDays: 180, requestCandidateLimit: 80, requestUpperRate: 0.6,
    requestRate: 0.25, requestMaxRecipients: 12, requestExpiryDays: 7, requestCooldownHours: 12,
  },
  dailyCaps: { trust: null, ban: 1 },
  trust: {
    Trusted: { minScore: 1500, rateMultiplier: 1.5, queuePriority: 3, disabledFeatures: [], publicRatioReduction: 0.05, dailyNotes: null, ratingWeight: 1.3, publicBonus: 1, noteVisibility: 1 },
    Reliable: { minScore: 500, rateMultiplier: 1.3, queuePriority: 2, disabledFeatures: [], publicRatioReduction: 0.04, dailyNotes: null, ratingWeight: 1.2, publicBonus: 0.5, noteVisibility: 0.5 },
    Credible: { minScore: 200, rateMultiplier: 1.1, queuePriority: 1, disabledFeatures: [], publicRatioReduction: 0.02, dailyNotes: null, ratingWeight: 1.1, publicBonus: 0.25, noteVisibility: 0.25 },
    Neutral: { minScore: 0, rateMultiplier: 1, queuePriority: 0, disabledFeatures: [], publicRatioReduction: 0, dailyNotes: null, ratingWeight: 1, publicBonus: 0, noteVisibility: 0 },
    Nuisance: { minScore: -100, maxScore: -30, exitScore: -20, rateMultiplier: 1, queuePriority: -1, disabledFeatures: [], publicRatioReduction: 0, dailyNotes: null, ratingWeight: 1, publicBonus: 0, noteVisibility: 0 },
    Banned: { minScore: -1000001, rateMultiplier: 0.25, queuePriority: -3, disabledFeatures: ['write', 'notes', 'uploads'], publicRatioReduction: 0, dailyNotes: null, ratingWeight: 1, publicBonus: 0, noteVisibility: 0 },
  },
  positivePost: { award: 10, halfSaturation: 3, minAgeDays: 30, minTrust: 0 },
  penalties: { publicNote: -3, rejectedNote: -2, approvedReport: -5, falseReports: -3, falseReportRepeat: 3 },
  v2: {
    enabled: false, shadow: true,
    tauDays: { trust: 90, risk: 3650 },
    archiveAfterDays: 540, archiveMinContribution: 0.05,
    bridging: { beta: 0.25, mutualFollow: 0.8, oneWayFollow: 0.5, groupWeight: 0.15 },
    postAward: { award: 10, halfSaturation: 3 },
    note: {
      rejectedBase: 1, rejectedLogBase: 2, rejectedWindowDays: 30, contestMargin: 0.10, contestFactor: 0.5,
      reviewerMinWeight: 0.25, reviewerDifficultyScale: 0.75, ratingAccuracyPrior: 2, ratingAccuracyScale: 0.2,
    },
    risk: { reportApproved: 15, falseReportFrom: 3, falseReportEach: 8, manualBan: 100, tiers: { caution: 15, restricted: 30, severe: 60 } },
    observed: false,
    trustThresholds: { Trusted: 1500, Reliable: 500, Credible: 200, Neutral: 0 },
  },
};

function applyTrustRankMode(policy) {
  const mode = String(process.env.TRUSTRANK_MODE || '').trim().toLowerCase();
  if (mode === 'v1') { policy.v2.shadow = false; policy.v2.enabled = false; }
  else if (mode === 'shadow') { policy.v2.shadow = true; policy.v2.enabled = false; }
  else if (mode === 'v2') { policy.v2.shadow = true; policy.v2.enabled = true; }
  return policy;
}

function merge(base, input) {
  if (Array.isArray(base)) return structuredClone(input === undefined ? base : input);
  const out = {};
  for (const key of Object.keys(base)) {
    const value = input?.[key];
    out[key] = base[key] && typeof base[key] === 'object' ? merge(base[key], value) : (value === undefined ? base[key] : value);
  }
  if (input?.rateLimits !== undefined) out.rateLimits = { ...input.rateLimits };
  return out;
}

function buildPolicy(input = {}) {
  let overrides = {};
  if (process.env.NYAITTER_REPUTATION_CONFIG) overrides = JSON.parse(process.env.NYAITTER_REPUTATION_CONFIG);
  const configuredFeatures = parseFeatureAccess(input?.featureAccess);
  const overrideFeatures = parseFeatureAccess(overrides?.featureAccess);
  const policy = merge(merge(defaults, input), overrides);
  policy.featureAccess = { ...configuredFeatures, ...overrideFeatures };
  if (!input || typeof input!=='object' || Array.isArray(input) || !overrides || typeof overrides!=='object' || Array.isArray(overrides)) throw new Error('Reputation config must be an object');
  for (const [key, value] of Object.entries(policy.notes)) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid reputation.notes.${key}`);
    if (/Rate$|Ratio$|relevanceLimit|RelevanceLimit/.test(key) && value > 1) throw new Error(`Invalid reputation.notes.${key}`);
  }
  if (policy.notes.minPublicSample < 5 || policy.notes.minReviewVotes < 3 || policy.notes.minLaterVotes < 3
    || policy.notes.maxRatings > 500 || policy.notes.maxCandidates > 2000 || policy.notes.maxNotesPerPost > 100
    || policy.notes.maxWeight < 1 || policy.notes.maxWeight > 1.5) throw new Error('Unsafe reputation note limits');
  if (policy.notes.penalty > 1 || policy.notes.minPublicSample > policy.notes.maxRatings) throw new Error('Unsafe reputation note limits');
  for (const key of ['minReviewVotes','minPublicSample','minLaterVotes','maxRatings','maxCandidates','maxNotesPerPost']) if (!Number.isInteger(policy.notes[key]) || policy.notes[key]<1) throw new Error(`Invalid reputation.notes.${key}`);
  for (const key of ['reviewRatio','publicRatio','rejectRatio','laterRatio']) if (policy.notes[key]<=0.5) throw new Error(`Unsafe reputation.notes.${key}`);
  for (const [key,max] of Object.entries({requestActiveDays:30,requestHistoryDays:365,requestCandidateLimit:500,requestMaxRecipients:30,requestExpiryDays:14,requestCooldownHours:168})) {
    if (!Number.isInteger(policy.notes[key])||policy.notes[key]<1||policy.notes[key]>max) throw new Error(`Invalid reputation.notes.${key}`);
  }
  if(policy.notes.requestUpperRate<=0)throw new Error('Invalid reputation.notes.requestUpperRate');
  if (policy.notes.reviewEngagedRate<policy.notes.engagedRate || policy.notes.reviewIncidentalRate<policy.notes.incidentalRate || policy.notes.reviewRelevanceLimit<policy.notes.relevanceLimit) throw new Error('Review distribution must not shrink');
  const benefitOrder = ['Neutral', 'Credible', 'Reliable', 'Trusted'];
  for (const rank of Object.values(policy.trust)) {
    if (!Number.isFinite(rank.publicRatioReduction) || rank.publicRatioReduction < 0 || policy.notes.publicRatio - rank.publicRatioReduction < 0.6) throw new Error('Unsafe trust public ratio reduction');
    if (!(rank.dailyNotes === null || (Number.isInteger(rank.dailyNotes) && rank.dailyNotes >= 1 && rank.dailyNotes <= 20))) throw new Error('Invalid trust daily notes');
    if (!Number.isFinite(rank.ratingWeight) || rank.ratingWeight < 1 || rank.ratingWeight > policy.notes.maxWeight) throw new Error('Unsafe trust rating weight');
    if (!Number.isFinite(rank.publicBonus) || rank.publicBonus < 0 || rank.publicBonus > 1) throw new Error('Invalid trust public bonus');
    if (!Number.isFinite(rank.noteVisibility) || rank.noteVisibility < 0 || rank.noteVisibility > 1) throw new Error('Invalid trust note visibility');
  }
  benefitOrder.forEach((rank, i) => {
    if (!i) return;
    const rules = policy.trust[rank], previous = policy.trust[benefitOrder[i - 1]];
    if (rules.publicRatioReduction < previous.publicRatioReduction || rules.ratingWeight < previous.ratingWeight
      || rules.publicBonus < previous.publicBonus || rules.noteVisibility < previous.noteVisibility
      || (previous.dailyNotes === null && rules.dailyNotes !== null)
      || (rules.dailyNotes !== null && previous.dailyNotes !== null && rules.dailyNotes < previous.dailyNotes)) throw new Error('Trust benefits must not shrink');
  });
  if (policy.trust.Neutral.publicRatioReduction !== 0 || policy.trust.Neutral.ratingWeight !== 1 || policy.trust.Neutral.publicBonus !== 0 || policy.trust.Neutral.noteVisibility !== 0) throw new Error('Neutral trust effects must be neutral');
  if (policy.trust.Trusted.noteVisibility !== 1) throw new Error('Trusted note visibility must be full');
  for (const rank of Object.values(policy.trust)) {
    if (!Number.isFinite(rank.minScore) || !Number.isFinite(rank.rateMultiplier) || rank.rateMultiplier <= 0 || rank.rateMultiplier > 2
      || !Number.isInteger(rank.queuePriority) || Math.abs(rank.queuePriority) > 5 || !Array.isArray(rank.disabledFeatures)
      || rank.disabledFeatures.some(f => !['write', 'notes', 'uploads', 'dm'].includes(f))) throw new Error('Invalid trust policy');
    if (rank.rateLimits && Object.values(rank.rateLimits).some(v => !Number.isInteger(v) || v < 1)) throw new Error('Invalid trust rate limits');
  }
  const ordered=['Trusted','Reliable','Credible','Neutral'];
  if (policy.trust.Neutral.minScore!==0 || ordered.some((rank,i)=>i && policy.trust[ordered[i-1]].minScore<=policy.trust[rank].minScore)) throw new Error('Trust thresholds must decrease through Neutral=0');
  if (!Number.isFinite(policy.trust.Nuisance.maxScore) || policy.trust.Nuisance.maxScore>=0 || policy.trust.Nuisance.maxScore<=policy.trust.Nuisance.minScore) throw new Error('Invalid nuisance threshold');
  if (!Number.isFinite(policy.trust.Nuisance.exitScore) || policy.trust.Nuisance.exitScore<=policy.trust.Nuisance.maxScore || policy.trust.Nuisance.exitScore>=0 || policy.trust.Nuisance.exitScore<policy.trust.Nuisance.minScore) throw new Error('Invalid nuisance exit threshold');
  if (!Number.isFinite(policy.positivePost.award) || policy.positivePost.award<0 || policy.positivePost.award>10
    || !Number.isFinite(policy.positivePost.halfSaturation) || policy.positivePost.halfSaturation<=0 || policy.positivePost.halfSaturation>1000
    || !Number.isFinite(policy.positivePost.minAgeDays) || policy.positivePost.minAgeDays<0
    || !Number.isFinite(policy.positivePost.minTrust)) throw new Error('Invalid positive post evidence');
  for (const [dimension, cap] of Object.entries(policy.dailyCaps)) if (!(dimension !== 'ban' && cap === null) && (!Number.isFinite(cap) || cap < 0 || cap > 100)) throw new Error('Invalid reputation daily cap');
  for (const [key, value] of Object.entries(policy.penalties)) if (!Number.isFinite(value) || (key === 'falseReportRepeat' ? !Number.isInteger(value) || value < 2 : value > 0 || value < -100)) throw new Error('Invalid reputation penalty');
  const v2 = policy.v2;
  if (typeof v2.enabled !== 'boolean' || typeof v2.shadow !== 'boolean' || typeof v2.observed !== 'boolean') throw new Error('Invalid reputation.v2 flags');
  for (const key of ['trust', 'risk']) if (!Number.isFinite(v2.tauDays[key]) || v2.tauDays[key] <= 0) throw new Error(`Invalid reputation.v2.tauDays.${key}`);
  if (v2.tauDays.risk < v2.tauDays.trust) throw new Error('Invalid reputation.v2.tauDays');
  if (!Number.isInteger(v2.archiveAfterDays) || v2.archiveAfterDays < 1 || !Number.isFinite(v2.archiveMinContribution) || v2.archiveMinContribution < 0) throw new Error('Invalid reputation.v2 archive settings');
  if (!Number.isFinite(v2.bridging.beta) || v2.bridging.beta < 0 || v2.bridging.beta > 1) throw new Error('Invalid reputation.v2.bridging.beta');
  for (const key of ['mutualFollow', 'oneWayFollow', 'groupWeight']) if (!Number.isFinite(v2.bridging[key]) || v2.bridging[key] < 0 || v2.bridging[key] > 1) throw new Error(`Invalid reputation.v2.bridging.${key}`);
  for (const key of ['award', 'halfSaturation']) if (!Number.isFinite(v2.postAward[key]) || v2.postAward[key] < 0) throw new Error(`Invalid reputation.v2.postAward.${key}`);
  if (v2.postAward.halfSaturation <= 0 || v2.postAward.award > 10) throw new Error('Invalid reputation.v2.postAward');
  const note = v2.note;
  for (const key of ['rejectedBase', 'rejectedLogBase', 'rejectedWindowDays', 'contestMargin', 'contestFactor', 'reviewerMinWeight', 'reviewerDifficultyScale', 'ratingAccuracyPrior', 'ratingAccuracyScale']) {
    if (!Number.isFinite(note[key]) || note[key] < 0) throw new Error(`Invalid reputation.v2.note.${key}`);
  }
  if (note.rejectedLogBase <= 1 || note.contestFactor > 1 || note.reviewerDifficultyScale > 1 || note.reviewerMinWeight + note.reviewerDifficultyScale > 1 || note.rejectedWindowDays < 1) throw new Error('Invalid reputation.v2.note settings');
  for (const key of ['reportApproved', 'falseReportEach', 'manualBan']) if (!Number.isFinite(v2.risk[key]) || v2.risk[key] < 0) throw new Error(`Invalid reputation.v2.risk.${key}`);
  if (!Number.isInteger(v2.risk.falseReportFrom) || v2.risk.falseReportFrom < 1) throw new Error('Invalid reputation.v2.risk.falseReportFrom');
  const tiers = v2.risk.tiers;
  if (![tiers.caution, tiers.restricted, tiers.severe].every(Number.isFinite) || !(tiers.caution > 0 && tiers.caution < tiers.restricted && tiers.restricted < tiers.severe)) throw new Error('Invalid reputation.v2.risk.tiers');
  const thresholds = v2.trustThresholds;
  if (thresholds.Neutral !== 0 || !(thresholds.Trusted > thresholds.Reliable && thresholds.Reliable > thresholds.Credible && thresholds.Credible > thresholds.Neutral)) throw new Error('Invalid reputation.v2.trustThresholds');
  return applyTrustRankMode(policy);
}

function trustRank(profile, policy) {
  // v2 読み替え中のプロフィールは、trust_rank_state から求めたランクをそのまま使う。
  if (profile?.v2 === true && typeof profile?.trust?.rank === 'string') return profile.trust.rank;
  if (Number(profile?.ban?.score || 0) > 0) return 'Banned';
  const score = Number(profile?.trust?.score || 0);
  const stored = profile?.trust?.rank;
  const nuisance = policy.trust.Nuisance;
  if (stored === 'Nuisance' && score < nuisance.exitScore) return 'Nuisance';
  const rank = ['Trusted', 'Reliable', 'Credible', 'Neutral'].find(r => score >= policy.trust[r].minScore);
  if (rank) return rank;
  if (policy.trust.Nuisance && score <= policy.trust.Nuisance.maxScore) return 'Nuisance';
  return 'Neutral';
}

module.exports = { buildPolicy, trustRank, TRUST_DECAY_TAU_DAYS, trustDecayFactor, applyTrustRankMode, trustDecaySql };
