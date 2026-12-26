'use strict';

const { randomUUID } = require('node:crypto');
const config = require('../config');
const { FIRST_POST, TENURE_CATALOG, tenureRewardDetails, customRewardDetails, isCustomRewardId, validRewardName } = require('../utils/accountBadges');
const { NYAX_USER_BADGE, nyaxUserBadgeEnabled } = require('../utils/nyaxUserBadge');
const { isRewardRevoked } = require('../utils/rewardBadgeState');

function matchesBadge(badge, query) {
  return badge.id === query || badge.title === query;
}

async function resolveBadge(db, user, query) {
  if (query.startsWith('role:')) return null;
  const tenure = tenureRewardDetails(user);
  const standard = [FIRST_POST, NYAX_USER_BADGE, tenure || TENURE_CATALOG];
  // ID やタイトルに条件がある標準バッジは、同名の拡張バッジに置き換えない。
  const builtin = standard.find(badge => matchesBadge(badge, query));
  if (builtin) {
    if (builtin === NYAX_USER_BADGE && !nyaxUserBadgeEnabled(config)) return null;
    return builtin;
  }
  const rows = await db.findOperatorRewardBadges(query);
  const candidates = rows.filter(row => isCustomRewardId(row.id) && validRewardName(row.name));
  const exact = candidates.find(row => row.id === query);
  if (exact) return customRewardDetails(exact);
  if (candidates.length > 1) return { ambiguous: true };
  return candidates.length === 1 ? customRewardDetails(candidates[0]) : null;
}

function operatorActor() {
  return typeof process.getuid === 'function' ? 'local_operator:uid:' + process.getuid() : 'local_operator';
}

async function operatorRewardBadge(db, command) {
  const { userId, badge: query, operation, apply } = command;
  const allowed = ['action', 'userId', 'badge', 'operation', 'apply'];
  if (!Number.isInteger(userId) || userId < 0 || userId > 2147483647 ||
      typeof query !== 'string' || !query || query !== query.trim() || query.length > 96 ||
      /[\p{Cc}\p{Cf}]/u.test(query) || !['grant', 'revoke'].includes(operation) ||
      typeof apply !== 'boolean' || Object.keys(command).some(key => !allowed.includes(key))) {
    return { ok: false, error: 'ユーザーID、バッジ名またはバッジID、操作を確認してください。' };
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const user = await db.getUserById(userId, { fresh: true });
    if (!user || user.account_operation) return { ok: false, error: '操作できるユーザーが見つかりません。' };
    const badge = await resolveBadge(db, user, query);
    if (badge?.ambiguous) return { ok: false, error: '同じ名前の実績があるため、バッジIDで指定してください。' };
    if (!badge) return { ok: false, error: '指定された実績バッジは見つからないか、利用できません。' };
    if (badge === TENURE_CATALOG && operation === 'grant') {
      return { ok: false, error: '登録から1カ月経過していないため、在籍バッジは付与できません。' };
    }
    const current = user.reward_badges || [];
    const revoked = isRewardRevoked(user, badge.id);
    const held = badge.id === TENURE_CATALOG.id ? Boolean(badge.months)
      : current.some(b => b === badge.id || (b?.id === badge.id && b.type === 'reward'));
    const changed = operation === 'grant' ? revoked || !held : !revoked;
    const result = { ok: true, changed, applied: apply, operation, userId, badge: { id: badge.id, title: badge.title } };
    if (!apply || !changed) return result;

    const award = operation === 'grant' && badge.id !== TENURE_CATALOG.id
      ? badge.id === FIRST_POST.id || badge.id === NYAX_USER_BADGE.id ? badge.id : badge
      : null;
    const updated = await db.applyOperatorRewardBadge({
      id: randomUUID(), userId, actor: operatorActor(), badgeId: badge.id, operation, award, expected: current, createdAt: user.created_at ?? user.createdAt ?? null,
    });
    if (updated) return result;
  }
  return { ok: false, error: 'バッジの状態が同時に変わりました。確認してから再試行してください。' };
}

module.exports = { operatorRewardBadge };
