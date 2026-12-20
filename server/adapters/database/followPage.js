'use strict';

const { encodePostCursor } = require('../../utils/postCursor');
const { getUserNyaitterId } = require('../../utils/nyaitterAddress');

const normalize = (s) => String(s ?? '').normalize('NFKC').toLowerCase().trim();

function followSearchTerms(q) {
	if (q == null || q === '') return [];
	if (typeof q !== 'string' || q.length > 1000 || q.includes('\0')) {
		throw Object.assign(new Error('Invalid search query'), { statusCode: 400 });
	}
	const terms = [...new Set(normalize(q).split(/\s+/).filter(Boolean))];
	if (terms.length > 100) throw Object.assign(new Error('Too many search terms'), { statusCode: 400 });
	return terms;
}

function matchesFollowCard(user, terms) {
	if (!user) return false;
	let tag;
	try { tag = getUserNyaitterId(user); } catch { return false; } // No public ID can be serialized.
	const displayId = user.handle_id ? `@${user.handle_id}${tag}` : tag;
	const haystack = [user.name, user.handle_id, displayId, user.me || user.bio].map(normalize).join(' ');
	return terms.every(term => haystack.includes(term));
}

// 同じ時刻の複数行は ID で区切る。Postgres の時刻は JS Date でミリ秒に丸めない。
function decodeFollowSearchCursor(cursor) {
	if (!cursor || typeof cursor !== 'string' || cursor.length > 200) return null;
	try {
		const [createdAt, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
		if (!Number.isSafeInteger(id) || id < 0) return null;
		if (createdAt === null) return { createdAt, id };
		if (typeof createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}Z$/.test(createdAt)
			|| !Number.isFinite(Date.parse(createdAt))
			|| new Date(createdAt).toISOString().slice(0, 19) !== createdAt.slice(0, 19)) return null;
		return { createdAt, id };
	} catch { return null; }
}

function formatFollowPage(rows, limit, withNextCursor, toUser, filtered = false) {
	const page = rows.slice(0, limit);
	const users = page.map(toUser).filter(Boolean);
	if (!withNextCursor) return users;

	const hasMore = rows.length > limit;
	// 利用者の登録日時ではなく、フォローが成立した日時で再開する。
	const last = page.at(-1);
	let nextCursor = null;
	if (hasMore && last) {
		if (filtered) {
			const time = last.follow_created_at == null ? null
				: last.follow_cursor_time || new Date(last.follow_created_at).toISOString();
			nextCursor = Buffer.from(JSON.stringify([time, Number(last.id)])).toString('base64url');
		} else {
			nextCursor = encodePostCursor({ id: last.id, created_at: last.follow_created_at });
		}
	}
	return { users, has_more: hasMore, next_cursor: nextCursor, ...(filtered && { search_applied: true }) };
}

module.exports = { formatFollowPage, followSearchTerms, matchesFollowCard, decodeFollowSearchCursor };
