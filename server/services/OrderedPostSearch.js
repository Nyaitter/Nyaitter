'use strict';

const { createHash } = require('node:crypto');
const { encodeOpaqueCursor, decodeOpaqueCursor } = require('../utils/signedCursor');
const { resolvePostSearchQuery } = require('../utils/postSearchQuery');
const { MAX_WINDOW } = require('../utils/orderedSearchWindow');
const { extendPostVisibilityContext, filterViewablePosts, filterDiscoverablePosts, ngWordsCacheKey } = require('../utils/postVisibility');

const PREFIX = 'spage1.';
const MAX_WINDOWS = 20;

async function orderedPostSearch(db, { viewerId, knownViewer, ngWords, query, order, liked, bookmarked, cursor, beforeId, sinceId, limit, offset }) {
	const scope = createHash('sha256').update(JSON.stringify([viewerId, query, order, liked, bookmarked, ngWordsCacheKey(ngWords)])).digest('base64url');
	const state = cursor ? decodeOpaqueCursor(PREFIX, cursor) : null;
	if (cursor && (!state || state.scope !== scope || (beforeId && beforeId !== state.beforeId)
		|| (sinceId && sinceId !== state.sinceId))) throw Object.assign(new Error('検索条件とカーソルが一致しません'), { statusCode: 400 });
	const filters = await resolvePostSearchQuery(db, query);
	const tiered = order === 'recommended' && !filters && Boolean(query);
	let phase = state?.phase || (tiered ? 'direct' : 'all');
	let after = state?.after || null;
	let skip = state?.skip ?? offset;
	beforeId = state?.beforeId ?? beforeId;
	sinceId = state?.sinceId ?? sinceId;
	let more = true;
	let visibilityContext = null;
	const prefetchedPosts = new Map();
	const posts = [];
	const makeCursor = () => encodeOpaqueCursor(PREFIX, { scope, phase, after, skip, beforeId, sinceId });
	let next = null;
	let size = Math.min(MAX_WINDOW, Math.max(limit + 1, 16, Math.min(skip, MAX_WINDOW)));
	for (let n = 0; n < MAX_WINDOWS && more; n++) {
		const window = await db.orderedSearchWindow({ viewerId, query: query.toLowerCase(), filters, phase, after,
			beforeId, sinceId, oldest: order === 'oldest', liked, bookmarked, limit: size });
		const ids = window.points.filter(p => p.match).map(p => p.id);
		let visible = new Map();
		if (ids.length) {
			const rows = (await db.getPostsByIds(ids)).filter(Boolean);
			visibilityContext = await extendPostVisibilityContext(db, visibilityContext, rows, viewerId, null, knownViewer);
			const viewable = await filterViewablePosts(db, rows, viewerId, visibilityContext);
			const discoverable = await filterDiscoverablePosts(db, viewable, viewerId, visibilityContext, { ngWords, prefetchedPosts });
			visible = new Map(discoverable.map(row => [Number(row.id), row]));
		}
		for (const p of window.points) {
			if (visible.has(p.id)) {
				if (skip > 0) skip--;
				else if (posts.length === limit) { next = makeCursor(); break; }
				else posts.push(visible.get(p.id));
			}
			after = { id: p.id, at: p.at };
		}
		if (next) break;
		if (window.more) size = Math.min(MAX_WINDOW, size * 2);
		else if (phase === 'direct') { phase = 'related'; after = null; }
		else more = false;
	}
	if (more && !next) next = makeCursor();
	return { ids: posts.map(p => Number(p.id)), posts, visibilityContext, prefetchedPosts, has_more: !!next, next_cursor: next };
}

module.exports = { orderedPostSearch, SEARCH_PAGE_PREFIX: PREFIX };
