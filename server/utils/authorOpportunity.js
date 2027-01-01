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
	const pending = adapter._authorExposurePending ||= new Map();
	const refresh = [];
	for (const id of wanted) {
		const entry = cache.get(id);
		if (entry?.expiresAt > now) {
			if (entry.measured === true) measured.set(id, entry.views);
		} else if (!entry?.refreshing && (pending.has(id) || pending.size < MAX_CACHE)) {
			pending.set(id, now);
		}
	}
	// One in-flight batch keeps storage load bounded. Preserve misses arriving
	// during another viewer's load; otherwise repeated traffic systematically
	// discards the same less-active viewers. Work advances only on demand.
	if (adapter._authorExposureRefresh) return measured;
	for (const [id, requestedAt] of pending) {
		pending.delete(id);
		if (now - requestedAt >= FRESH_MS || cache.get(id)?.expiresAt > now) continue;
		refresh.push(id);
		if (refresh.length >= MAX_BATCH) break;
	}
	if (!refresh.length) return measured;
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

// Reactions are membership facts, not a list of the viewer's latest actions.
// Reuse the same candidate-scoped lookup as published post UI state.
async function readCandidateReactionIds(adapter, viewerId, postIds, inlineRows = null) {
	if (viewerId == null || !postIds.length) return new Set();
	const wanted = new Set(postIds.map(Number));
	try {
		const collect = rows => {
			const confirmed = new Set();
			const reacted = new Set();
			// D1's SQL EXISTS values are 0/1; PG and Memory use booleans.
			const isBit = value => value === true || value === false || value === 0 || value === 1;
			for (const row of rows || []) {
				const id = Number(row.post_id ?? row.id);
				if (!wanted.has(id)) continue;
				if (!isBit(row.liked_by_me) || !isBit(row.starred_by_me) || !isBit(row.reposted_by_me)) continue;
				confirmed.add(id);
				if (row.liked_by_me || row.starred_by_me || row.reposted_by_me) reacted.add(id);
			}
			// Lack of reaction evidence cannot certify a new opportunity.
			return confirmed.size === wanted.size ? reacted : null;
		};
		return collect(inlineRows) ?? collect(await adapter.getViewerPostReactions([...wanted], viewerId));
	} catch (_) {
		return null;
	}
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

module.exports = { readAuthorExposure, readCandidateReactionIds, opportunityAuthors, opportunityBonus, LOOKBACK_DAYS, LOW_EXPOSURE_REFERENCE, MAX_BONUS };
