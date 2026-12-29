'use strict';
const { isOrdinaryUserId } = require('./userIds');

const { postGroupBadges, publicGroupBadge } = require('./groupBadgeDisplay');
const { BADGE_ID: CONTRIBUTOR_ID, hasContributor } = require('../services/ContributorBadgeService');
const CONTRIBUTOR = Object.freeze({
	id: CONTRIBUTOR_ID, type: 'role', name: 'Contributor', title: 'Contributor', description: 'Nyaitterの開発に貢献',
	flavor: '塵も積もればなんとやら、少しでも貢献しよう', summary: '「Nyaitter」プロジェクトに貢献したユーザー',
});
const { TENURE_REWARD_ID, isRewardRevoked } = require('./rewardBadgeState');
const { accountTenureBadge } = require('./accountTenureBadge');
const { NYAX_USER_BADGE, nyaxUserBadgeEnabled, hasNyaxUserBadge } = require('./nyaxUserBadge');
const config = require('../config');
const { rankingRoleBadges } = require('../services/RankingRoleBadges');

const ADMIN = Object.freeze({
	id: 'role:admin', type: 'role', name: '運営', title: 'NyaitterTeam',
	flavor: '金色に輝くこのバッジは、果たして効果があるのだろうか?', summary: 'このNyaitterインスタンスの運営チーム',
});
const VERIFIED = Object.freeze({
	id: 'role:verified', type: 'role', name: '認証済み', title: 'Verified',
	flavor: '何を認証してるのかは分からないが、認証済みなんだ', summary: 'Nyaitterコミュニティに貢献したユーザー',
});
const FIRST_POST = Object.freeze({
	id: 'reward:first_post', type: 'reward', name: '初ポスト', title: '_Poster_',
	flavor: '初めての一歩、大きな一歩', summary: '初めて公開ポストした',
});
const DEFAULT_REWARD_SUMMARY = '所定の条件を達成したユーザー';
const REWARDS = [FIRST_POST];
const TENURE_CATALOG = Object.freeze({ id: TENURE_REWARD_ID, type: 'reward', name: 'Months with Nyaitter', title: 'Months with Nyaitter' });

function tenureRewardDetails(user) {
	const tenure = accountTenureBadge(user.created_at ?? user.createdAt);
	return tenure && {
		...tenure, title: tenure.name,
		flavor: '盛んに活動しても、放置しても、時間は同じだけ過ぎて行く',
		summary: `${tenure.years ? tenure.years + '年間' : tenure.months + 'カ月間'}Nyaitterコミュニティに参加した`,
	};
}
const GROUP_PREFIX = 'role:group:';

function isCustomRewardId(id) {
	return typeof id === 'string' && /^reward:custom:[a-z][a-z0-9_-]{0,31}:[a-z][a-z0-9_-]{0,31}$/.test(id);
}

function validRewardName(name) {
	return typeof name === 'string' && name.length > 0 && name.length <= 64 && name === name.trim()
		&& !/[<>\p{Cc}\p{Cf}]/u.test(name)
		&& ![ADMIN, VERIFIED, CONTRIBUTOR, FIRST_POST, NYAX_USER_BADGE].some(b => [b.name, b.title].includes(name.normalize('NFKC')));
}

function validRewardDetail(value, maxLength = 240) {
	return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value === value.trim()
		&& !/[<>\p{Cc}\p{Cf}]/u.test(value);
}

function customRewardDetails({ id, name, summary, flavor }) {
	return {
		id, name, title: name, type: 'reward',
		summary: validRewardDetail(summary) ? summary : DEFAULT_REWARD_SUMMARY,
		...(validRewardDetail(flavor) ? { flavor } : {}),
	};
}

function isBadgeGroup(group) {
	return group?.id != null && Boolean(group.icon_data || group.iconData)
		&& (group.visibility === 'open' || group.visibility === 'open_invite');
}

// 所属判定済みの公開グループのみを渡す。所属・権限そのものは保存しない。
function availableBadges(user, groups, db) {
	if (user?.id != null && !isOrdinaryUserId(user.id)) return [];
	const badges = [];
	if (user.admin === true) badges.push(ADMIN);
	if (user.verify === true) badges.push(VERIFIED);
	if (hasContributor(user)) badges.push(CONTRIBUTOR);
	badges.push(...rankingRoleBadges(db, user));
	for (const group of groups) {
		const icon = group.icon_data || group.iconData;
		if (group.id == null || !icon) continue;
		const summary = String(group.badge_summary || group.description || '').trim();
		badges.push({
			id: GROUP_PREFIX + group.id, type: 'role', scope: 'group', group_id: String(group.id),
			name: String(group.name || ''), title: String(group.name || ''), icon_data: icon,
			...(summary ? { summary } : {}),
		});
	}
	if (Array.isArray(user.reward_badges)) {
		for (const reward of REWARDS) if (user.reward_badges.includes(reward.id)) badges.push(reward);
		for (const reward of user.reward_badges) {
			if (reward?.type === 'reward' && isCustomRewardId(reward.id) && validRewardName(reward.name)) {
				badges.push(customRewardDetails(reward));
			}
		}
	}
	if (nyaxUserBadgeEnabled(config) && hasNyaxUserBadge(user)) badges.push(NYAX_USER_BADGE);
	const tenure = tenureRewardDetails(user);
	if (tenure) badges.push(tenure);
	return badges.filter(b => b.type !== 'reward' || !isRewardRevoked(user, b.id));
}

function badgeFields(user, groups, self = false, db = null) {
	const available = availableBadges(user, groups, db);
	const byId = new Map(available.map(badge => [badge.id, badge]));
	const roles = available.filter(b => b.type === 'role' && !b.scope && b.id !== CONTRIBUTOR_ID).map(b => b.id);
	const selected = user.settings?.display_badges;
	const ids = Array.isArray(selected)
		? selected
		: [...roles, ...postGroupBadges({ group_badges: groups, settings: user.settings }).map(g => GROUP_PREFIX + g.id)];
	// 装着順を維持し、所持していないバッジと重複を除く。
	const badges = [...new Set(ids)].map(id => byId.get(id)).filter(Boolean);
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
		: groups.map(publicGroupBadge);
}

function validateBadgeSelection(value, user, groups, db = null) {
	if (value === null) return null;
	if (!Array.isArray(value) || new Set(value).size !== value.length) return '表示するバッジの指定が正しくありません';
	const ids = new Set(availableBadges(user, groups, db).map(b => b.id));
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
	if (!user || !isOrdinaryUserId(user.id) || isRewardRevoked(user, FIRST_POST.id) || user.shadow || user.freeze || user.settings?.lock || post.lock || post.groupId != null
		|| post.replyTo != null || post.repostTo != null || post.scheduledAt != null) return;
	if (!user.reward_badges) user.reward_badges = [];
	if (user.reward_badges.includes(FIRST_POST.id)) return null;
	user.reward_badges.push(FIRST_POST.id);
	return FIRST_POST;
}

module.exports = { FIRST_POST, TENURE_CATALOG, tenureRewardDetails, isCustomRewardId, validRewardName, validRewardDetail, customRewardDetails, DEFAULT_REWARD_SUMMARY, badgeFields, isBadgeGroup, legacyGroupBadges, validateBadgeSelection, mergeBadgeSelection, awardPublishedPost };
