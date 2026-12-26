'use strict';

const NYAX_USER_BADGE = Object.freeze({
	id: 'reward:nyax_user',
	type: 'reward',
	name: 'NyaXUser',
	title: 'NyaXUser',
	flavor: '_good_ _smile_',
	summary: 'NyaXからのユーザー',
});

function nyaxUserBadgeEnabled(config) {
	if (config?.badges?.nyaxUserEnabled !== true) return false;
	const configuredUrl = config.client?.publicUrl || config.federation?.publicUrl || config.server?.publicUrl;
	try {
		const url = new URL(configuredUrl);
		return url.origin === 'https://nyaitter.jp' && !url.username && !url.password;
	} catch (_) {
		return false;
	}
}

function hasNyaxUserBadge(user) {
	return Array.isArray(user.reward_badges) && user.reward_badges.some(
		record => record === NYAX_USER_BADGE.id || (record?.id === NYAX_USER_BADGE.id && record.type === 'reward'),
	);
}

module.exports = { NYAX_USER_BADGE, nyaxUserBadgeEnabled, hasNyaxUserBadge };
