'use strict';

// 直近の投稿本文から、入力の前方に一致するハッシュタグを集計する。
// rows は { userId, content } の配列で、呼び出し側が新しい順に
// 件数を絞って渡す。

const HASHTAG_PATTERN = /(?:#|＃)([\p{L}\p{N}_-]{1,48})/gu;
const HASHTAG_QUERY_PATTERN = /^[\p{L}\p{N}_-]+$/u;

function normalizeHashtagQuery(value) {
	return String(value || '').trim().replace(/^[#＃]/, '').toLowerCase();
}

function isHashtagQuery(value) {
	const query = normalizeHashtagQuery(value);
	if (query.length < 1 || query.length > 48) return null;
	if (!HASHTAG_QUERY_PATTERN.test(query)) return null;
	return query;
}

function extractHashtagBodies(content) {
	const bodies = [];
	for (const match of String(content || '').matchAll(HASHTAG_PATTERN)) {
		const body = match[1];
		if (/^\d+$/.test(body)) continue;
		bodies.push(body);
	}
	return bodies;
}

function searchHashtagsInRows(rows, query, limit = 10) {
	const normalizedQuery = normalizeHashtagQuery(query);
	const normalizedLimit = Math.max(1, Math.min(Number(limit) || 10, 20));
	if (!normalizedQuery) return [];
	const byKey = new Map();
	for (const row of rows || []) {
		const userId = row.userId ?? row.user_id ?? 'anonymous';
		const seen = new Set();
		for (const body of extractHashtagBodies(row.content)) {
			const key = body.toLowerCase();
			if (!key.startsWith(normalizedQuery) || seen.has(key)) continue;
			seen.add(key);
			let entry = byKey.get(key);
			if (!entry) {
				entry = { users: new Set(), forms: new Map() };
				byKey.set(key, entry);
			}
			entry.users.add(userId);
			entry.forms.set(body, (entry.forms.get(body) || 0) + 1);
		}
	}
	const collator = new Intl.Collator('ja');
	return [...byKey.entries()]
		.map(([key, entry]) => {
			let display = null;
			let bestCount = -1;
			for (const [form, count] of entry.forms) {
				if (count > bestCount) {
					display = form;
					bestCount = count;
				}
			}
			return {
				tag_name: `#${display || key}`,
				occurrence_count: entry.users.size,
			};
		})
		.sort((a, b) => b.occurrence_count - a.occurrence_count
			|| collator.compare(a.tag_name, b.tag_name))
		.slice(0, normalizedLimit);
}

module.exports = {
	normalizeHashtagQuery,
	isHashtagQuery,
	extractHashtagBodies,
	searchHashtagsInRows,
};
