'use strict';

const { genreAffinityKeys } = require('../services/PostGenreService');

// 親和度の加算経路（PostgresAdapter の normalizePostTags）と同じタグ正規化。
function normalizeAffinityTags(value) {
	if (!Array.isArray(value)) return [];
	return [...new Set(value
		.map((tag) => String(tag || '').trim().toLocaleLowerCase('ja-JP'))
		.filter((tag) => tag.length > 0 && tag.length <= 48))]
		.slice(0, 10);
}

// 現在の投稿・反応・フィードバックから親和度を再導出するための集計器。
// 加算規則は通常経路と同一: 投稿は著者へ +1、いいねは +1、スターは +3、
// 「興味なし」は -15。最後に 0 以下を落とし、負にはしない。
function createAffinityAccumulator() {
	const keyword = new Map();
	const genre = new Map();

	const addTo = (store, userId, key, delta, atMs) => {
		if (!key || !Number.isFinite(delta) || delta === 0) return;
		let perUser = store.get(userId);
		if (!perUser) {
			perUser = new Map();
			store.set(userId, perUser);
		}
		const current = perUser.get(key) || { score: 0, updatedAt: 0 };
		current.score += delta;
		if (Number.isFinite(atMs) && atMs > current.updatedAt) current.updatedAt = atMs;
		perUser.set(key, current);
	};

	const addDerived = (userId, tags, genreKeys, delta, atMs) => {
		const uid = Number(userId);
		if (!Number.isInteger(uid)) return;
		for (const tag of tags || []) addTo(keyword, uid, tag, delta, atMs);
		for (const key of genreKeys || []) addTo(genre, uid, key, delta, atMs);
	};

	return {
		add(userId, tags, genres, delta, atMs) {
			addDerived(userId, normalizeAffinityTags(tags), genreAffinityKeys(genres), delta, atMs);
		},
		addWithTags(userId, normalizedTags, genres, delta, atMs) {
			addDerived(userId, normalizedTags, genreAffinityKeys(genres), delta, atMs);
		},
		// タグとジャンルキーが正規化済みのときに使う（投稿単位で使い回す）。
		addDerived,
		build() {
			const finalize = (store) => {
				const result = new Map();
				for (const [userId, perUser] of store) {
					const kept = new Map();
					for (const [key, entry] of perUser) {
						if (entry.score > 0) kept.set(key, entry);
					}
					if (kept.size > 0) result.set(userId, kept);
				}
				return result;
			};
			return { keyword: finalize(keyword), genre: finalize(genre) };
		},
	};
}

// 再導出結果と現在値の差分要約。current は userId -> Map(key -> score)、
// next は build() の出力（userId -> Map(key -> { score, updatedAt })）。
function summarizeAffinityDiff(current, next) {
	let rowsBefore = 0;
	let maxScoreBefore = 0;
	for (const perUser of current.values()) {
		for (const score of perUser.values()) {
			rowsBefore += 1;
			if (score > maxScoreBefore) maxScoreBefore = score;
		}
	}
	let added = 0;
	let removed = 0;
	let changed = 0;
	let rowsAfter = 0;
	let maxScoreAfter = 0;
	for (const [userId, perUser] of next) {
		for (const [key, entry] of perUser) {
			rowsAfter += 1;
			if (entry.score > maxScoreAfter) maxScoreAfter = entry.score;
			const before = current.get(userId)?.get(key);
			if (before == null) added += 1;
			else if (before !== entry.score) changed += 1;
		}
	}
	for (const [userId, perUser] of current) {
		for (const key of perUser.keys()) {
			if (!next.get(userId)?.has(key)) removed += 1;
		}
	}
	return { rowsBefore, rowsAfter, added, removed, changed, maxScoreBefore, maxScoreAfter };
}

module.exports = { createAffinityAccumulator, normalizeAffinityTags, summarizeAffinityDiff };
