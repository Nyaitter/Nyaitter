'use strict';

const MAX_REACTIONS = 20;

function normalizeDmReaction(value) {
	if (typeof value !== 'string' || value.length > 16) return null;
	const emoji = value.trim();
	if (!emoji || [...emoji].length > 8 || !/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(emoji)) return null;
	return /^(?:\p{Emoji}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3|[\u{e0020}-\u{e007f}])+$/u.test(emoji) ? emoji : null;
}

function dmReactionTarget(message, members, accepted, userId) {
	if (!message || message.type !== 'user' || message.deleted || message.deleted_at) return null;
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

module.exports = { normalizeDmReaction, dmReactionTarget, sameDmReactionTarget, updateDmReactions };
