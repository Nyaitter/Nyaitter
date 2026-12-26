'use strict';

const { normalizeBlockUserId } = require('./blockList');

function normalizeIds(values, excludeId = null) {
	return [...new Set((values || [])
		.map(normalizeBlockUserId)
		.filter((id) => id != null && id !== excludeId))];
}

// 候補が多くてもアダプタ側の問い合わせが有界になるよう分けて引く。
const CHUNK_SIZE = 500;

async function queryInChunks(candidates, query) {
	const found = new Set();
	for (let offset = 0; offset < candidates.length; offset += CHUNK_SIZE) {
		const rows = await query(candidates.slice(offset, offset + CHUNK_SIZE));
		for (const value of rows || []) {
			const id = normalizeBlockUserId(value);
			if (id != null) found.add(id);
		}
	}
	return found;
}

/**
 * userId がミュートしている targetIds の集合を返す。
 * 絞り込みはアダプタ側の問い合わせで行い、全件は取得しない。
 */
async function findMutedTargetIds(db, userId, targetIds) {
	const viewerId = normalizeBlockUserId(userId);
	const targets = normalizeIds(targetIds, viewerId);
	if (viewerId == null || targets.length === 0) return new Set();
	if (typeof db?.findMutedTargetIds === 'function') {
		return queryInChunks(targets, (chunk) => db.findMutedTargetIds(viewerId, chunk));
	}
	if (typeof db?.getMuteIds === 'function') {
		const muted = new Set(normalizeIds(await db.getMuteIds(viewerId)));
		return new Set(targets.filter((id) => muted.has(id)));
	}
	return new Set();
}

/**
 * targetId をミュートしている candidateIds の集合を返す。
 * 通知・DM・リアルタイム配信で、届けない相手を決めるために使う。
 */
async function findMuterIds(db, targetId, candidateIds) {
	const mutedId = normalizeBlockUserId(targetId);
	const candidates = normalizeIds(candidateIds, mutedId);
	if (mutedId == null || candidates.length === 0) return new Set();
	if (typeof db?.findMuterIds === 'function') {
		return queryInChunks(candidates, (chunk) => db.findMuterIds(mutedId, chunk));
	}
	if (typeof db?.getMuteIds === 'function') {
		const muters = new Set();
		await Promise.all(candidates.map(async (candidateId) => {
			const muted = normalizeIds(await db.getMuteIds(candidateId));
			if (muted.includes(mutedId)) muters.add(candidateId);
		}));
		return muters;
	}
	return new Set();
}

async function isMuting(db, userId, targetId) {
	const viewerId = normalizeBlockUserId(userId);
	const mutedId = normalizeBlockUserId(targetId);
	if (viewerId == null || mutedId == null || viewerId === mutedId) return false;
	const found = await findMutedTargetIds(db, viewerId, [mutedId]);
	return found.has(mutedId);
}

module.exports = {
	findMutedTargetIds,
	findMuterIds,
	isMuting,
};
