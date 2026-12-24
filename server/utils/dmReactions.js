'use strict';

// DM メッセージの絵文字リアクション。本文と独立したメタデータとして
// 各メッセージの reactions に [{ emoji, users: [userId] }] の形で保持する。

const MAX_REACTION_EMOJI_LENGTH = 16;
const MAX_REACTION_EMOJI_CODE_POINTS = 8;
const MAX_REACTIONS_PER_MESSAGE = 20;
const MAX_REACTIONS_PER_USER = 20;
const MAX_USERS_PER_REACTION = 500;

function normalizeReactionEmoji(value) {
  if (typeof value !== 'string') return '';
  const emoji = value.trim();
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
};
