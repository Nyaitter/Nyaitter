'use strict';

const { createHash } = require('node:crypto');
const { encodeOpaqueCursor, decodeOpaqueCursor } = require('../utils/signedCursor');
const { resolvePostSearchQuery } = require('../utils/postSearchQuery');
const { exactFromAuthorIds, withAuthorTier } = require('../utils/postSearchAuthorTier');
const { MAX_WINDOW, PROFILE_REACTION_ORDER_VERSION } = require('../utils/orderedSearchWindow');
const { extendPostVisibilityContext, filterViewablePosts, filterDiscoverablePosts, ngWordsCacheKey } = require('../utils/postVisibility');

const PREFIX = 'spage1.';
const MAX_WINDOWS = 20;

async function orderedPostSearch(db, { viewerId, knownViewer, ngWords, query, order, liked, bookmarked, cursor, beforeId, sinceId, limit, offset, profileReaction = null }) {
	const identity = [viewerId, query, order, liked, bookmarked, ngWordsCacheKey(ngWords)];
	if (profileReaction) identity.push(profileReaction.ownerId, profileReaction.section, PROFILE_REACTION_ORDER_VERSION);
	const scope = createHash('sha256').update(JSON.stringify(identity)).digest('base64url');
	const state = cursor ? decodeOpaqueCursor(PREFIX, cursor) : null;
	if (cursor && (!state || state.scope !== scope || (beforeId && beforeId !== state.beforeId)
		|| (sinceId && sinceId !== state.sinceId))) throw Object.assign(new Error('検索条件とカーソルが一致しません'), { statusCode: 400 });
	// The empty global search is not another chronological timeline. Explicit
	// keyword/operator searches, reaction filters and profile lists retain their scope.
	if (!query.trim() && !liked && !bookmarked && !profileReaction) {
		return { ids: [], posts: [], has_more: false, next_cursor: null };
	}
	const filters = await resolvePostSearchQuery(db, query);
	const exactAuthors = exactFromAuthorIds(filters);
	const tiered = order === 'recommended' && (!filters || filters.advanced === false) && Boolean(query);
	let phase = state?.phase || (exactAuthors.length ? 'exact-author' : tiered || profileReaction ? 'direct' : 'all');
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
	// 既存のoffset APIは表示可能件数を基準にする。範囲外の深いoffsetは
	// 生の反応一覧でも不足する時点で打ち切り、残りは可視性だけを確認する。
	const legacyOffset = profileReaction && !query && !cursor;
	if (legacyOffset && profileReaction.ownerId > 0 && skip >= MAX_WINDOW * MAX_WINDOWS) {
		const fetchIds = profileReaction.section === 'likes' ? db.getLikeIds.bind(db) : db.getStarIds.bind(db);
		if (!(await fetchIds(profileReaction.ownerId, { limit: 1, offset: skip, viewerId })).length) {
			return { ids: [], posts: [], has_more: false, next_cursor: null };
		}
	}
	let scan = {};
	const exactFilters = exactAuthors.length ? withAuthorTier(filters, exactAuthors, false) : filters;
	const partialFilters = exactAuthors.length ? withAuthorTier(filters, exactAuthors, true) : filters;
	let size = Math.min(MAX_WINDOW, Math.max(limit + 1, 16, Math.min(skip, MAX_WINDOW)));
	for (let n = 0; (n < MAX_WINDOWS || legacyOffset) && more; n++) {
		// 全件が見えても返却範囲に届かない窓だけ本文を省ける。
		const visibilityOnly = legacyOffset && skip >= size;
		const phaseFilters = phase === 'exact-author' ? exactFilters : phase === 'partial-author' ? partialFilters : filters;
		const window = await db.orderedSearchWindow({ viewerId, query: query.toLowerCase(), filters: phaseFilters, phase, after,
			beforeId, sinceId, oldest: order === 'oldest', liked, bookmarked, limit: size, includePosts: true,
			...(profileReaction && { profileReaction }) }, { scan, visibilityOnly });
		if (profileReaction && window.more && (window.points.length === 0
			|| (after && window.points[0].id === after.id && window.points[0].at === after.at))) {
			throw Object.assign(new Error('Profile reaction search did not advance'), { statusCode: 503 });
		}
		const ids = window.points.filter(p => p.match).map(p => p.id);
		let visible = new Map();
		if (ids.length) {
			const inlinePosts = Array.isArray(window.posts) && window.posts.length === ids.length
				&& ids.every((id, index) => Number(window.posts[index]?.id) === id);
			const rows = inlinePosts ? window.posts : (await db.getPostsByIds(ids)).filter(Boolean);
			visibilityContext = await extendPostVisibilityContext(db, visibilityContext, rows, viewerId, null, knownViewer,
				{ reuseReplyAuthors: true });
			const viewable = await filterViewablePosts(db, rows, viewerId, visibilityContext);
			if (window.visibilityOnly) {
				// 同じ窓の参照先を本文付きの投稿として直列化に渡さない。
				for (const row of rows) {
					if (visibilityContext.visibilityTargets.get(row.id) === row) visibilityContext.visibilityTargets.delete(row.id);
				}
			}
			// A profile list is not a discovery feed: retain the existing profile
			// visibility rules (including active-member group posts).
			const discoverable = profileReaction ? viewable
				: await filterDiscoverablePosts(db, viewable, viewerId, visibilityContext, { ngWords, prefetchedPosts });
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
		else if (phase === 'exact-author') { phase = 'partial-author'; after = null; scan = {}; }
		else if (tiered && phase === 'direct') { phase = 'related'; after = null; scan = {}; }
		else more = false;
	}
	if (more && !next) next = makeCursor();
	return { ids: posts.map(p => Number(p.id)), posts, visibilityContext, prefetchedPosts, has_more: !!next, next_cursor: next };
}

function searchProfileReactionPosts(db, { ownerId, section, ...request }) {
	return orderedPostSearch(db, {
		...request, order: 'latest', profileReaction: { ownerId, section },
	});
}

module.exports = { orderedPostSearch, searchProfileReactionPosts, SEARCH_PAGE_PREFIX: PREFIX };
