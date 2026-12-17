'use strict';

function protectedKey(key) {
  const name = String(key);
  const camelBase = name.charAt(0).toLowerCase() + name.slice(1);
  return /^(?:badges|available_badges|default_badges|reward_badges|role_badges|badge_grants)$/.test(camelBase)
    || /^(?:trust|writer|reviewer|reputation|note_rank|note_affirmative_score|note_max_per_day|note_min_public_threshold|score|scores|successes|weight|rank)(?:$|_|[A-Z])/.test(camelBase)
    || /^(?:trust|writer|reviewer|reputation|note)(?:Score|Rank|Weight|MaxPerDay|MinPublicThreshold)$/.test(camelBase)
    || /^(?:trust|writer|reviewer|reputation|note)(?:score|rank|weight|maxperday|minpublicthreshold)$/.test(camelBase);
}

function containsProtectedStatus(value) {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, item]) => {
    if (key === 'display_ranks') {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
      return Object.entries(item).some(([dimension, rank]) => !['trust', 'writer', 'reviewer'].includes(dimension) || (rank !== null && !['string', 'number'].includes(typeof rank)));
    }
    return protectedKey(key) || containsProtectedStatus(item);
  });
}

function publicSettings(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(publicSettings);
  return Object.fromEntries(Object.entries(value).filter(([key]) => !protectedKey(key) && !['display_ranks', 'show_ranks'].includes(key)).map(([key, item]) => [key, publicSettings(item)]));
}

// 本人以外へ出す設定は、プロフィール表示に必要なものだけに絞る。
// 設定は任意のキーを保存できるため、知らないキーは私的なものとして扱う。
const PUBLIC_PROFILE_SETTING_KEYS = new Set([
  'lock',
  'presence_status',
  'presence_text',
  'dm_permission',
  'dm_invitation',
  'show_like',
  'show_star',
  'show_follow',
  'show_follower',
  'display_group_badges',
]);

function publicProfileSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => PUBLIC_PROFILE_SETTING_KEYS.has(key))
      .map(([key, item]) => [key, publicSettings(item)]),
  );
}

module.exports = { containsProtectedStatus, publicSettings, publicProfileSettings };
