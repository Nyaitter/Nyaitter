'use strict';

const { postGroupBadges } = require('./groupBadgeDisplay');
const { BADGE_ID: CONTRIBUTOR_ID, hasContributor } = require('../services/ContributorBadgeService');
const CONTRIBUTOR = Object.freeze({
	id: CONTRIBUTOR_ID, type: 'role', name: 'Contributor', description: 'Nyaitterの開発に貢献',
});
const { accountTenureBadge } = require('./accountTenureBadge');

const ADMIN = Object.freeze({ id: 'role:admin', type: 'role', name: '運営' });
const VERIFIED = Object.freeze({ id: 'role:verified', type: 'role', name: '認証済み' });
const FIRST_POST = Object.freeze({ id: 'reward:first_post', type: 'reward', name: '初ポスト' });
const REWARDS = [FIRST_POST];
const GROUP_PREFIX = 'role:group:';

function isCustomRewardId(id) {
	return typeof id === 'string' && /^reward:custom:[a-z][a-z0-9_-]{0,31}:[a-z][a-z0-9_-]{0,31}$/.test(id);
}

function validRewardName(name) {
	return typeof name === 'string' && name.length > 0 && name.length <= 64 && name === name.trim()
		&& !/[<>\p{Cc}\p{Cf}]/u.test(name) && ![ADMIN, VERIFIED, FIRST_POST].some(b => b.name === name.normalize('NFKC'));
}

function isBadgeGroup(group) {
	return group?.id != null && Boolean(group.icon_data || group.iconData)
		&& (group.visibility === 'open' || group.visibility === 'open_invite');
}

// 所属判定済みの公開グループのみを渡す。所属・権限そのものは保存しない。
function availableBadges(user, groups) {
	const badges = [];
	if (user.admin === true) badges.push(ADMIN);
	if (user.verify === true) badges.push(VERIFIED);
	if (hasContributor(user)) badges.push(CONTRIBUTOR);
	for (const group of groups) {
		const icon = group.icon_data || group.iconData;
		if (group.id == null || !icon) continue;
		badges.push({
			id: GROUP_PREFIX + group.id, type: 'role', scope: 'group', group_id: String(group.id),
			name: String(group.name || ''), icon_data: icon,
		});
	}
	if (Array.isArray(user.reward_badges)) {
		for (const reward of REWARDS) if (user.reward_badges.includes(reward.id)) badges.push(reward);
		for (const reward of user.reward_badges) {
			if (reward?.type === 'reward' && isCustomRewardId(reward.id) && validRewardName(reward.name)) {
				badges.push({ id: reward.id, type: 'reward', name: reward.name });
			}
		}
	}
	const tenure = accountTenureBadge(user.created_at ?? user.createdAt);
	if (tenure) badges.push(tenure);
	return badges;
}

function badgeFields(user, groups, self = false) {
	const available = availableBadges(user, groups);
	const byId = new Map(available.map(badge => [badge.id, badge]));
	const roles = available.filter(b => b.type === 'role' && !b.scope && b.id !== CONTRIBUTOR_ID).map(b => b.id);
	const selected = user.settings?.display_badges;
	const ids = Array.isArray(selected)
		? selected
		: [...roles, ...postGroupBadges({ group_badges: groups, settings: user.settings }).map(g => GROUP_PREFIX + g.id)];
	// 選択は希望表示順であって資格ではない。毎回、有効なものだけを種類ごとに並べる。
	const equipped = [...new Set(ids)].map(id => byId.get(id)).filter(Boolean);
	const badges = [...equipped.filter(b => b.type === 'role'), ...equipped.filter(b => b.type === 'reward')];
	if (!self) return { badges };
	return {
		badges,
		available_badges: available,
		default_badges: [...roles, ...groups.slice(0, 5).map(g => GROUP_PREFIX + g.id)],
	};
}

function legacyGroupBadges(user, groups) {
	return Array.isArray(user.settings?.display_badges)
		? postGroupBadges({ group_badges: groups, settings: user.settings })
		: groups;
}

function validateBadgeSelection(value, user, groups) {
	if (value === null) return null;
	if (!Array.isArray(value) || new Set(value).size !== value.length) return '表示するバッジの指定が正しくありません';
	const ids = new Set(availableBadges(user, groups).map(b => b.id));
	if (value.some(id => !ids.has(id))) return '所持していないバッジは装着できません';
	return null;
}

function mergeBadgeSelection(next, incoming, groups) {
	const selected = incoming.display_badges;
	if (selected !== undefined) {
		next.display_group_badges = selected === null ? null
			: selected.filter(id => id.startsWith(GROUP_PREFIX)).map(id => id.slice(GROUP_PREFIX.length));
	} else if (incoming.display_group_badges !== undefined && Array.isArray(next.display_badges)) {
		// 旧クライアントで所属バッジだけを変更しても他の選択は維持する。
		const selectedGroups = postGroupBadges({ group_badges: groups, settings: incoming });
		next.display_badges = next.display_badges.filter(id => typeof id === 'string' && !id.startsWith(GROUP_PREFIX));
		next.display_badges.push(...new Set(selectedGroups.map(g => GROUP_PREFIX + g.id)));
	}
}

function awardPublishedPost(user, post) {
	if (!user || user.shadow || user.freeze || user.settings?.lock || post.lock || post.groupId != null
		|| post.replyTo != null || post.repostTo != null || post.scheduledAt != null) return;
	if (!user.reward_badges) user.reward_badges = [];
	if (!user.reward_badges.includes(FIRST_POST.id)) user.reward_badges.push(FIRST_POST.id);
}

module.exports = { isCustomRewardId, validRewardName, badgeFields, isBadgeGroup, legacyGroupBadges, validateBadgeSelection, mergeBadgeSelection, awardPublishedPost };
