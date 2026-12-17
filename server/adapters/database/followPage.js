'use strict';

const { encodePostCursor } = require('../../utils/postCursor');

function formatFollowPage(rows, limit, withNextCursor, toUser) {
	const page = rows.slice(0, limit);
	const users = page.map(toUser).filter(Boolean);
	if (!withNextCursor) return users;

	const hasMore = rows.length > limit;
	// 利用者の登録日時ではなく、フォローが成立した日時で再開する。
	const last = page.at(-1);
	const nextCursor = hasMore && last
		? encodePostCursor({ id: last.id, created_at: last.follow_created_at })
		: null;
	return { users, has_more: hasMore, next_cursor: nextCursor };
}

module.exports = { formatFollowPage };
