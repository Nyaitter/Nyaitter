'use strict';

// DM メッセージの絵文字リアクション。本文と独立したメタデータとして
// 各メッセージの reactions に [{ emoji, users: [userId] }] の形で保持する。

const MAX_REACTION_EMOJI_LENGTH = 16;
const MAX_REACTION_EMOJI_CODE_POINTS = 8;
// NyarkDown / Hub の既存トークン形式。クライアントごとの絵文字一覧には依存しない。
const CUSTOM_REACTION_TOKEN = /^_(?:[A-Za-z0-9_-]{1,80}|[A-Za-z0-9_-]{1,40}:[A-Za-z0-9_-]{1,40})_$/;
const MAX_REACTION_TOKEN_LENGTH = 83;
const MAX_REACTIONS_PER_MESSAGE = 20;
const MAX_REACTIONS_PER_USER = 20;
const MAX_USERS_PER_REACTION = 500;

function normalizeReactionEmoji(value) {
  if (typeof value !== 'string') return '';
  const emoji = value.trim();
  if (CUSTOM_REACTION_TOKEN.test(emoji)) return emoji;
  if (!emoji || emoji.length > MAX_REACTION_EMOJI_LENGTH) return '';
  if ([...emoji].length > MAX_REACTION_EMOJI_CODE_POINTS) return '';
  // 制御文字と、HTML へ埋め込まれたときの区切りになりうる記号を拒否する。
  if (/[\u0000-\u001f\u007f-\u009f<>&"']/.test(emoji)) return '';
  return emoji;
}

function normalizeReactionUsers(value) {
  if (!Array.isArray(value)) return [];
  const users = [];
  const seen = new Set();
  for (const item of value) {
    const id = Number(item);
    if (!Number.isInteger(id) || id < 0 || seen.has(id)) continue;
    seen.add(id);
    users.push(id);
    if (users.length >= MAX_USERS_PER_REACTION) break;
  }
  return users;
}

function normalizeDmReactions(value) {
  if (!Array.isArray(value)) return [];
  const byEmoji = new Map();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const emoji = normalizeReactionEmoji(entry.emoji);
    if (!emoji) continue;
    const users = normalizeReactionUsers(entry.users);
    if (users.length === 0) continue;
    const existing = byEmoji.get(emoji);
    if (existing) {
      for (const id of users) {
        if (!existing.includes(id) && existing.length < MAX_USERS_PER_REACTION) existing.push(id);
      }
      continue;
    }
    if (byEmoji.size >= MAX_REACTIONS_PER_MESSAGE) continue;
    byEmoji.set(emoji, users);
  }
  return [...byEmoji.entries()].map(([emoji, users]) => ({ emoji, users }));
}

// action は 'add' または 'remove'。同じ操作の繰り返しでは changed=false を返す。
function applyDmReaction(value, { emoji: rawEmoji, userId, action } = {}) {
  const emoji = normalizeReactionEmoji(rawEmoji);
  const uid = Number(userId);
  if (!emoji) return { error: 'invalid_emoji' };
  if (!Number.isInteger(uid) || uid < 0) return { error: 'invalid_user' };
  if (action !== 'add' && action !== 'remove') return { error: 'invalid_action' };

  const current = normalizeDmReactions(value);
  const index = current.findIndex((entry) => entry.emoji === emoji);

  if (action === 'add') {
    if (index >= 0) {
      if (current[index].users.includes(uid)) return { reactions: current, changed: false };
      if (current[index].users.length >= MAX_USERS_PER_REACTION) return { error: 'reaction_full' };
      const reactions = current.map((entry, i) => (
        i === index ? { emoji: entry.emoji, users: [...entry.users, uid] } : entry
      ));
      return { reactions, changed: true };
    }
    if (current.length >= MAX_REACTIONS_PER_MESSAGE) return { error: 'too_many_reactions' };
    const mine = current.filter((entry) => entry.users.includes(uid)).length;
    if (mine >= MAX_REACTIONS_PER_USER) return { error: 'too_many_reactions' };
    return { reactions: [...current, { emoji, users: [uid] }], changed: true };
  }

  if (index < 0 || !current[index].users.includes(uid)) return { reactions: current, changed: false };
  const reactions = current
    .map((entry, i) => (
      i === index ? { emoji: entry.emoji, users: entry.users.filter((id) => id !== uid) } : entry
    ))
    .filter((entry) => entry.users.length > 0);
  return { reactions, changed: true };
}

module.exports = {
  MAX_REACTION_EMOJI_LENGTH,
  MAX_REACTION_EMOJI_CODE_POINTS,
  MAX_REACTIONS_PER_MESSAGE,
  MAX_REACTIONS_PER_USER,
  MAX_USERS_PER_REACTION,
  normalizeReactionEmoji,
  normalizeDmReactions,
  applyDmReaction,
  normalizeDmReaction,
  dmReactionTarget,
  sameDmReactionTarget,
  updateDmReactions,
};

const MAX_REACTIONS = 20; // Codex Cloud 側の実装で使う上限

function normalizeDmReaction(value) {
	if (typeof value !== 'string' || value.length > MAX_REACTION_TOKEN_LENGTH) return null;
	const emoji = value.trim();
	if (CUSTOM_REACTION_TOKEN.test(emoji)) return emoji;
	if (value.length > MAX_REACTION_EMOJI_LENGTH || !emoji || [...emoji].length > MAX_REACTION_EMOJI_CODE_POINTS || !/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(emoji)) return null;
	return /^(?:\p{Emoji}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3|[\u{e0020}-\u{e007f}])+$/u.test(emoji) ? emoji : null;
}

function dmReactionTarget(message, members, accepted, userId, { allowSystem = false } = {}) {
	if (!message || message.deleted || message.deleted_at) return null;
	if (message.type !== 'user' && !(allowSystem && message.type === 'system')) return null;
	const member = Array.isArray(members) ? members.map(Number) : [];
	const acceptedSet = new Set((Array.isArray(accepted) ? accepted : member).map(Number));
	const audience = member.filter(id => acceptedSet.has(id));
	return audience.includes(Number(userId)) ? { message, member, audience } : null;
}

function sameDmReactionTarget(target, expected) {
	return Number(target.message.userid) === Number(expected.senderId)
		&& JSON.stringify(target.member) === JSON.stringify(expected.member)
		&& JSON.stringify(target.audience) === JSON.stringify(expected.audience);
}

function updateDmReactions(message, userId, reaction, add, audience) {
	const reactions = Array.isArray(message.reactions) ? message.reactions : [];
	const existing = reactions.find(entry => entry.emoji === reaction);
	const users = existing?.users ?? [];
	if (users.includes(userId) === add) return { message, changed: false };
	const current = new Set(audience);
	const retained = reactions.filter(item => item.users.some(id => current.has(id)));
	if (add && !retained.includes(existing) && retained.length >= MAX_REACTIONS) return { error: 'limit' };
	const entry = { emoji: reaction, users: add ? [...users, userId] : users.filter(id => id !== userId) };
	const next = (existing ? reactions.map(item => item === existing ? entry : item) : [...reactions, entry])
		.map(item => ({ emoji: item.emoji, users: item.users.filter(id => current.has(id)) })).filter(item => item.users.length);
	return { message: { ...message, reactions: next, reaction_version: Number(message.reaction_version || 0) + 1 }, changed: true };
}

