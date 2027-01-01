'use strict';

const { trustRank } = require('./reputationPolicy');
const LOOKBACK_DAYS = 30;
const LOW_EXPOSURE_REFERENCE = 100;
const MAX_BONUS = 8;
const FRESH_MS = 60000;
const MAX_CACHE = 5000;
const MAX_BATCH = 256;

// Exposure is the sum of lifetime unique views of posts created in the last 30 days.
function readAuthorExposure(adapter, ids, load, now = Date.now()) {
	const cache = adapter._authorExposureCache ||= new Map();
	const wanted = [...new Set(ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
	const measured = new Map();
	const refresh = [];
	for (const id of wanted) {
		const entry = cache.get(id);
		if (entry?.expiresAt > now) {
			if (entry.measured === true) measured.set(id, entry.views);
		} else if (!entry?.refreshing && refresh.length < MAX_BATCH) refresh.push(id);
	}
	if (!refresh.length || adapter._authorExposureRefresh) return measured;
	for (const id of refresh) cache.set(id, { refreshing:true });
	adapter._authorExposureRefresh = Promise.resolve().then(() => load(refresh)).then(rows => {
		const fetched = new Map(rows.map(row => [Number(row.user_id), Number(row.views)]));
		const at = Date.now();
		for (const id of refresh) {
			cache.delete(id);
			const views = fetched.has(id) ? fetched.get(id) : 0;
			if (Number.isFinite(views) && views >= 0) cache.set(id, { views, measured:true, expiresAt:at+FRESH_MS });
		}
	}).catch(() => {
		for (const id of refresh) cache.set(id, { expiresAt:Date.now()+5000 });
	}).finally(() => {
		while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
		adapter._authorExposureRefresh = null;
	});
	return measured;
}

function opportunityAuthors(ids, profiles, policy, exposure) {
	const eligible = new Set();
	for (const id of ids) {
		const reach = exposure.get(id);
		if (!(reach >= 0 && reach < LOW_EXPOSURE_REFERENCE)) continue;
		const profile = profiles[id] || {};
		if (trustRank(profile, policy) !== 'Neutral' || Number(profile?.risk?.score || 0) > 0 ||
			Number(profile?.trust?.score || 0) < 0 || Number(profile?.ban?.score || 0) > 0) continue;
		eligible.add(id);
	}
	return eligible;
}

function opportunityBonus(reach, affinityScore, genreBonus, extendedFollowed) {
	if (!Number.isFinite(reach) || reach < 0 || reach >= LOW_EXPOSURE_REFERENCE) return 0;
	const relevance = Math.min(1, (affinityScore + genreBonus * 0.5 + (extendedFollowed ? 3 : 0)) / 30);
	return MAX_BONUS * Math.max(0, relevance) * (1 - reach / LOW_EXPOSURE_REFERENCE);
}

module.exports = { readAuthorExposure, opportunityAuthors, opportunityBonus, LOOKBACK_DAYS, LOW_EXPOSURE_REFERENCE, MAX_BONUS };
