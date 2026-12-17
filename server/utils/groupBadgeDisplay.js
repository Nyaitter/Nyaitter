'use strict';

function publicGroupBadge(record) {
	if (!record || !Object.hasOwn(record, 'badge_summary')) return record;
	const { badge_summary, ...badge } = record;
	return badge;
}

function postGroupBadges(user) {
	const badges = Array.isArray(user?.group_badges) ? user.group_badges : [];
	const saved = user?.settings?.display_group_badges;
	if (!Array.isArray(saved)) return badges.slice(0, 5).map(publicGroupBadge);
	const byId = new Map(
		badges.filter((b) => b && b.id != null).map((b) => [String(b.id), b]),
	);
	return saved.map((id) => byId.get(String(id))).filter(Boolean).map(publicGroupBadge);
}

function validateDisplayGroupBadges(value) {
	if (value === null) return null;
	if (!Array.isArray(value)) return '表示するバッジの指定が正しくありません';
	if (value.length > 20) return '表示するバッジの指定が正しくありません';
	const valid = value.every(
		(id) => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id)),
	);
	return valid ? null : '表示するバッジの指定が正しくありません';
}

module.exports = { publicGroupBadge, postGroupBadges, validateDisplayGroupBadges };
