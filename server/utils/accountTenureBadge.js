'use strict';

const { TENURE_REWARD_ID: ID } = require('./rewardBadgeState');

function accountRegistrationDate(value) {
	if (value instanceof Date) return value;
	if (typeof value !== 'string') return null;
	// SQLite のゾーンなし日時は UTC で保存される。
	const utc = value.trim().replace(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/, '$1T$2Z');
	return new Date(utc);
}

function accountTenureBadge(createdAt, now = Date.now()) {
	const since = accountRegistrationDate(createdAt);
	if (!since || !(since.getTime() < now)) return null;
	const current = new Date(now);
	let months = (current.getUTCFullYear() - since.getUTCFullYear()) * 12
		+ current.getUTCMonth() - since.getUTCMonth();
	if (months < 1 || !Number.isFinite(months)) return null;

	const anniversary = new Date(since);
	const day = anniversary.getUTCDate();
	// 登録日の時刻を保ったまま、該当月に同じ日がなければ月末を記念日とする。
	anniversary.setUTCFullYear(current.getUTCFullYear(), current.getUTCMonth() + 1, 0);
	anniversary.setUTCDate(Math.min(day, anniversary.getUTCDate()));
	if (anniversary.getTime() > now) months -= 1;
	if (months < 1) return null;

	const years = Math.floor(months / 12);
	const unit = years ? 'year' : 'month';
	const value = years || months;
	const label = years ? (years === 1 ? 'Year' : 'Years') : (months === 1 ? 'Month' : 'Months');
	return {
		id: ID,
		type: 'reward',
		name: `${value} ${label} with Nyaitter`,
		unit,
		months,
		...(years ? { years } : {}),
	};
}

module.exports = { accountTenureBadge };
