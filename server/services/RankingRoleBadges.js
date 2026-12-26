'use strict';

const timeline = require('../utils/TimelineCacheManager');

// Podium is derived from the completed ranking snapshot, not from editable
// user settings. Each application/database gets its own tiny published index.
const byDatabase = new WeakMap();
const EMPTY = Object.freeze([]);
const LABELS = Object.freeze({
  users: Object.freeze({
    followers: 'ユーザー・フォロワー',
    posts: 'ユーザー・ポスト',
    likes: 'ユーザー・被いいね',
    impressions: 'ユーザー・被インプレッション',
    aneus: 'ユーザー・ANEUs',
    aneus_rate: 'ユーザー・平均関与ユーザー率',
  }),
  posts: Object.freeze({
    likes: 'ポスト・いいね',
    replies: 'ポスト・返信',
    impressions: 'ポスト・インプレッション',
    aneus: 'ポスト・ANEUs',
    aneus_rate: 'ポスト・平均関与ユーザー率',
  }),
});
const byPlace = new Map();
for (const [scope, metrics] of Object.entries(LABELS)) {
  for (const [metric, category] of Object.entries(metrics)) {
    for (let rank = 1; rank <= 3; rank++) {
      const badgeId = `role:ranking:${scope}:${metric}:${rank}`;
      const name = `${category} ${rank}位`;
      byPlace.set(`${scope}:${metric}:${rank}`, Object.freeze({
        id: badgeId, type: 'role', name, title: name, summary: `日次ランキング ${name}`,
      }));
    }
  }
}

function replaceRankingPodium(db, entries, invalidate = id => timeline.invalidateAuthorPayloads(id)) {
  if (!db || !Array.isArray(entries)) return;
  const next = new Map();
  const used = new Set();
  for (const row of entries) {
    const userId = Number(row?.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) continue;
    const key = `${row.scope}:${row.metric}:${row.rank}`;
    const badge = byPlace.get(key);
    if (!badge || used.has(key)) continue;
    used.add(key);
    const badges = next.get(userId) || [];
    badges.push(badge);
    next.set(userId, badges);
  }
  for (const badges of next.values()) Object.freeze(badges.sort((a, b) => a.id.localeCompare(b.id)));
  const previous = byDatabase.get(db) || new Map();
  byDatabase.set(db, next);
  for (const userId of new Set([...previous.keys(), ...next.keys()])) {
    const before = previous.get(userId) || EMPTY;
    const after = next.get(userId) || EMPTY;
    if (before.length !== after.length || before.some((badge, i) => badge !== after[i])) invalidate(userId);
  }
}

function rankingRoleBadges(db, user) {
  if (!db || !user || user.freeze || user.shadow || user.deleted || user.deleted_at ||
      user.account_operation || user.settings?.lock) return EMPTY;
  return byDatabase.get(db)?.get(Number(user.id)) || EMPTY;
}

module.exports = { replaceRankingPodium, rankingRoleBadges };
