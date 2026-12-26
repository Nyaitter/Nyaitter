'use strict';

const { TENURE_REWARD_ID, isRewardRevoked } = require('./rewardBadgeState');
const { accountTenureBadge } = require('./accountTenureBadge');

const epochs = new WeakMap();

function rewardBadgeNotification(userId, badge) {
	return {
		userId,
		type: 'badge_earned',
		message: `「${badge.name}」を獲得しました!`,
		target: {
			kind: 'route',
			value: '#settings/profile/badges?badge=' + encodeURIComponent(badge.id),
			badge: { id: badge.id, name: badge.name, ...(badge.months ? { months: badge.months } : {}) },
		},
	};
}

async function checkOwnTenureNotification(db, viewerUser) {
	if (!viewerUser || isRewardRevoked(viewerUser, TENURE_REWARD_ID) || viewerUser.account_operation || typeof db.recordTenureBadgeNotification !== 'function') return;
	const registered = viewerUser.created_at ?? viewerUser.createdAt;
	const badge = accountTenureBadge(registered);
	if (!badge) return;
	let epoch = epochs.get(db);
	if (!epoch) {
		epoch = db.getRewardBadgeNotificationEpoch().catch(error => { epochs.delete(db); throw error; });
		epochs.set(db, epoch);
	}
	const installedAt = new Date(await epoch).getTime();
	if (!Number.isFinite(installedAt) || installedAt <= 0) return;
	// 有効化前の実績や、最後の訪問から経ったすべての月を遡って送らない。
	const earnedAt = badge.years ? badge.years * 12 : badge.months;
	const before = accountTenureBadge(registered, installedAt);
	const beforeMilestone = before?.years ? before.years * 12 : (before?.months || 0);
	if (earnedAt <= beforeMilestone) return;
	await db.recordTenureBadgeNotification(viewerUser.id, { ...badge, months: earnedAt });
}

module.exports = { rewardBadgeNotification, checkOwnTenureNotification };
