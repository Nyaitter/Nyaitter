'use strict';

const DAY_MS = 86400000;

function frequencySelectivity(recentCount, { grace = 1, scale = 2, cap = 32, strength = 0.65 } = {}) {
  const count = Number(recentCount);
  const excess = Math.max(0, Math.min(cap, Number.isFinite(count) ? count : 0) - grace);
  return 1 / (1 + strength * Math.log2(1 + excess / scale));
}

const REACTION_ACTIVITY = Object.freeze({
  day: Object.freeze({ days: 1, grace: 50, scale: 50, cap: 512 }),
  week: Object.freeze({ days: 7, grace: 250, scale: 250, cap: 1000 }),
});

// Frequency is a proxy for selectivity, not a measured fraction of viewed posts.
function reactionSelectivity(activity) {
  return Math.min(
    frequencySelectivity(activity?.dayCount, REACTION_ACTIVITY.day),
    frequencySelectivity(activity?.weekCount, REACTION_ACTIVITY.week),
  );
}

function reactionEvidenceWeight(user, trustScore, rules, now, activity) {
  const ageDays = (now - new Date(user.created_at || user.createdAt).getTime()) / DAY_MS;
  if (!Number.isFinite(ageDays)) return 0;
  const ageFactor = rules.minAgeDays > 0 ? Math.min(1, Math.max(0, ageDays) / rules.minAgeDays) : 1;
  const trustFactor = Math.min(1, Math.max(0.25, 1 + (Number(trustScore || 0) - rules.minTrust) / 50));
  return ageFactor * trustFactor * reactionSelectivity(activity);
}

function reactionActivityWindow(now = Date.now()) {
  const nowMs = Number(now);
  if (!Number.isFinite(nowMs) || !Number.isFinite(new Date(nowMs).getTime())) throw new Error('Invalid reaction activity time');
  return {
    nowMs,
    dayFromMs: nowMs - REACTION_ACTIVITY.day.days * DAY_MS,
    weekFromMs: nowMs - REACTION_ACTIVITY.week.days * DAY_MS,
  };
}

module.exports = { frequencySelectivity, reactionSelectivity, reactionEvidenceWeight, reactionActivityWindow, REACTION_ACTIVITY };
