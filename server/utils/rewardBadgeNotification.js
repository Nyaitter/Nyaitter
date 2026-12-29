'use strict';

const { TENURE_REWARD_ID, isRewardRevoked } = require('./rewardBadgeState');
const { accountTenureBadge } = require('./accountTenureBadge');

const epochs = new WeakMap();
const recordedMonths = new WeakMap();
const MAX_RECORDED_USERS = 10000;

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
	let progress = recordedMonths.get(db);
	if (!progress) {
		progress = new Map();
		recordedMonths.set(db, progress);
	}
	const userId = viewerUser.id;
	if (progress.get(userId) >= earnedAt) return;
	const recorded = await db.recordTenureBadgeNotification(userId, { ...badge, months: earnedAt });
	if (recorded === true) {
		if (!progress.has(userId) && progress.size >= MAX_RECORDED_USERS) {
			progress.delete(progress.keys().next().value);
		}
		progress.set(userId, Math.max(progress.get(userId) || 0, earnedAt));
	}
}

module.exports = { rewardBadgeNotification, checkOwnTenureNotification };
