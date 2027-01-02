const { ARTICLE_LIMIT, normalizeAlt, validatePostOptions } = require('../utils/postOptions');
const { orderedPostSearch, SEARCH_PAGE_PREFIX } = require('../services/OrderedPostSearch');
const { parsePostSearchQuery, resolvePostSearchQuery } = require('../utils/postSearchQuery');
const { exactFromAuthorIds, withAuthorTier } = require('../utils/postSearchAuthorTier');
const { createHash } = require('node:crypto');
const { postGroupBadges } = require('../utils/groupBadgeDisplay');
const { isLightPayload } = require('../utils/sdkVersion');
const express = require('express');
const PostService = require('../services/PostService');
const { assertAuthenticatedUserAccess } = require('../services/auth/PostAsUserService');
const { applyUserReactionsToPayload } = require('../utils/UserReactionCache');
const { extractViewContent } = require('../utils/viewContent');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { requireSignedInForBrowsing } = require('../middleware/guestBrowsing');
const config = require('../config');
const { getRecommendationService } = require('../services/recommendations/AiRecommendationService');
const { isWithinRange, describeIntegerRange } = require('../utils/settingFormats');
const { countEffectiveCharacters, expandAbbreviatedTags, exceedsUnclosedAnimateLowerBound } = require('../utils/nyarkdown');
const { normalizeMentions } = require('../utils/mentionText');
const {
	serializePost,
	serializeReply,
	serializePostsBatch,
	serializePostsByIds,
	fetchPostsByIds,
	hydratePostIds,
} = require('../utils/serialize');
const {
	validateAttachmentReferences,
} = require('../utils/attachments');
const { resolveAttachmentOwnerIds } = require('../utils/attachmentOwnership');
const { getPublicUrl, getFrontendUrl, redirectToClient, getOembedBaseUrl, isShareRequest } = require('../utils/nyaitterAddress');
const { findBlockedTargetIds } = require('../utils/blockRelationship');
const {
	canViewPost,
	createPostVisibilityContext,
	extendPostVisibilityContext,
	filterViewablePosts,
	filterDiscoverablePosts,
	getFollowRelationshipSnapshot,
	mergePostVisibilityContexts,
	normalizeNgWords,
	ngWordsCacheKey,
} = require('../utils/postVisibility');
const {
	getDiscoverablePostPage,
	RESUME_CURSOR_PREFIX,
} = require('../services/PostDiscoveryQueryService');
const {
	createNotificationIfAllowed,
} = require('../services/NotificationDeliveryService');
const {
	processCreatePostAction,
	withRepostActionResult,
	withPostCreateResult,
	syncParentPostMetrics,
	processDeletePostAction,
	processEditPostAction,
} = require('../services/PostActionProcessor');
const timelineCacheManager = require('../utils/TimelineCacheManager');
const { readRecommendationHead } = require('../utils/recommendationHead');
const { assertTimelineTab } = require('../utils/timelineTabs');
const { Stage, getPostPageTrace, traceCandidateRetriever } = require('../utils/slowPostPageTrace');
const { APP_RESOURCE_SCOPES } = require('../middleware/appScopeGuard');
const { listTimelineStages } = require('../services/TimelineStages');
const { attachPublishedNotes, distributeTimelineInBackground } = require('../services/CommunityNoteService');
const {
	averageEngagementCount,
	getImpressionMetrics,
	recordPostImpressions,
	recordPostImpressionsInBackground,
	recordRawImpressionsInBackground,
	withoutRawImpressionCount,
} = require('../services/ImpressionService');
const path = require('path');
const fs = require('fs');
const { isCrawler, generatePostHtml } = require('../services/OgpService');
const { getPublicPostEmbed } = require('../services/EmbedService');
const { decodePostCursor, encodePostCursor } = require('../utils/postCursor');
const RefreshAheadCache = require('../utils/RefreshAheadCache');
const { isHashtagQuery } = require('../utils/hashtagSearch');
const { getClientIp, viewerKeyForRequest } = require('../utils/clientIp');

const api = require("../utils/ApiRegistry");
const router = api.createRouter({
	tag: "posts",
	basePath: "/posts",
	description: "投稿・タイムライン・リアクション API",
});
const { createRateLimiter } = require('../middleware/rateLimit');
const postWriteLimiter = createRateLimiter(config.rateLimit.postWrite);
const { createKeyedLock } = require('../utils/keyedLock');
const { encodeSignedCursor, decodeSignedCursor, decodeOpaqueCursor } = require('../utils/signedCursor');
// 固定投稿は1件だけ表示されるため、ピン操作をユーザー単位で直列化し、
// 同時操作で表示されないピンが積み上がらないようにする。
const runPinUpdateSerialized = createKeyedLock();
const searchLimiter = createRateLimiter(config.rateLimit.profileUpdate ?? config.rateLimit.postWrite);
// トレンド系の集計も重いため、fresh 30s の間はそのまま返し、
// fresh 超過〜stale 5min は古い値を即返して裏で1回だけ再計算する。
// db インスタンス単位で保持し、maxEntries でメモリ増加を抑える。
const TRENDING_FRESH_MS = 30 * 1000;
const TRENDING_STALE_MS = 5 * 60 * 1000;
const TRENDING_HASHTAGS_MAX_ENTRIES = 200;
const TRENDING_POSTS_MAX_ENTRIES = 100;
// 一括取得は他の一括系と同じく1回あたりの件数に上限を持つ。
const MAX_BULK_POST_IDS = 1000;

// 不正な返信制限を全員許可へ落とさない。未指定は undefined のまま返す。
const REPLY_CONTROL_VALUES = new Map([
	['everyone', 'everyone'],
	['following', 'following'],
	['mentioned', 'mentioned'],
	['following_or_mentioned', 'following'],
	['mentioned_only', 'mentioned'],
]);
function normalizeReplyControlInput(value) {
	if (value === undefined || value === null) return undefined;
	return REPLY_CONTROL_VALUES.get(value) ?? null;
}

const { collectUnique } = require('../utils/boundedUniqueList');

function parseBulkPostIds(req, res) {
	const rawIds = Array.isArray(req.body?.post_ids) ? req.body.post_ids : [];
	const postIds = collectUnique(rawIds, (id) => {
		const parsed = parseInt(id, 10);
		return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
	}, MAX_BULK_POST_IDS);
	if (!postIds) {
		res.status(400).json({ error: `post_ids は最大${MAX_BULK_POST_IDS}件までです` });
		return null;
	}
	return postIds;
}

const hashtagSearchCaches = new WeakMap();
const HASHTAG_SEARCH_MAX_ENTRIES = 500;

// ゲスト向け候補だけをキャッシュする。ログイン中の候補は双方の
// ブロック状態に依存するので、確定済みの関係を都度参照する。
function getHashtagSearch(db, query, limit, viewerId) {
	if (viewerId != null) return db.searchHashtags(query, limit, viewerId);

	let cache = hashtagSearchCaches.get(db);
	if (!cache) {
		cache = new RefreshAheadCache({
			freshMs: TRENDING_FRESH_MS,
			staleMs: TRENDING_STALE_MS,
			maxEntries: HASHTAG_SEARCH_MAX_ENTRIES,
		});
		hashtagSearchCaches.set(db, cache);
	}
	return cache.get(`${limit}:${query}`, () => db.searchHashtags(query, limit, null));
}

const trendingHashtagsCaches = new WeakMap();

function getCachedTrendingHashtags(db, limit, type) {
	let cache = trendingHashtagsCaches.get(db);
	if (!cache) {
		cache = new RefreshAheadCache({
			freshMs: TRENDING_FRESH_MS,
			staleMs: TRENDING_STALE_MS,
			maxEntries: TRENDING_HASHTAGS_MAX_ENTRIES,
		});
		trendingHashtagsCaches.set(db, cache);
	}
	return cache.get(`trending-hashtags:${limit}:${type}`, () => db.getTrendingHashtags(limit, { type, detailed: true }));
}

const trendingPostsCaches = new WeakMap();

// トレンドの順位だけを保持し、投稿本体は返却時に現行行で取り直す。
// 生オブジェクトを保持すると、削除・編集・鍵化が最長5分反映されない。
async function getCachedTrendingPostIds(db, limit) {
	let cache = trendingPostsCaches.get(db);
	if (!cache) {
		cache = new RefreshAheadCache({
			freshMs: TRENDING_FRESH_MS,
			staleMs: TRENDING_STALE_MS,
			maxEntries: TRENDING_POSTS_MAX_ENTRIES,
		});
		trendingPostsCaches.set(db, cache);
	}
	return cache.get(`trending-posts:${limit}`, async () => {
		const posts = await db.getTrendingPosts(limit, { idsOnly: true });
		return (posts || [])
			.map((post) => Number(post.id))
			.filter((id) => Number.isInteger(id) && id > 0);
	});
}

function getDbAdapter(req) {
	return req.app.locals.dbAdapter;
}

function getStorageAdapter(req) {
	return req.app.locals.storageAdapter;
}

function enqueueGeminiModeration(req, post) {
	const service = req.app.locals.autoModerationService;
	if (!service?.enabled || !post) return;
	try {
		service.enqueue(post);
	} catch (error) {
		// 投稿・編集は永続化済みのため、キュー投入失敗でAPIを失敗させない。
		console.warn('[posts] Gemini moderation enqueue failed:', error.message);
	}
}

function contentLengthError(range) {
	return `content must be ${describeIntegerRange(typeof range === 'number' ? { min: 1, max: range } : range)} characters`;
}

function safeParsePostId(idStr) {
	const n = parseInt(idStr, 10);
	return Number.isInteger(n) && n > 0 ? n : null;
}

function resolvePaginationCursor(query = {}) {
	const rawCursor = typeof query.cursor === 'string' && query.cursor.trim() ? query.cursor.trim() : null;
	const rawBeforeId = typeof query.before_id === 'string' && query.before_id.trim() ? query.before_id.trim() : (query.before_id != null ? String(query.before_id).trim() : null);

	let cursor = null;
	let beforeId = null;

	for (const candidate of [rawCursor, rawBeforeId]) {
		if (!candidate) continue;
		if (/^\d+$/.test(candidate) && Number.isSafeInteger(Number(candidate)) && Number(candidate) > 0) {
			if (beforeId == null) beforeId = Number(candidate);
		} else {
			const decoded = decodePostCursor(candidate) || candidate.startsWith('pres1.');
			if (decoded) {
				if (cursor == null) cursor = candidate;
			} else if (Number.isSafeInteger(Number(candidate)) && Number(candidate) > 0) {
				if (beforeId == null) beforeId = Number(candidate);
			}
		}
	}

	return { cursor, beforeId };
}

function getViewerNgWords(req) {
	const ngWordsSetting = req.user?.visibilityUser?.settings?.ng_words ?? req.user?.settings?.ng_words;
	if (!ngWordsSetting) return null;
	const words = normalizeNgWords(ngWordsSetting);
	return words.size > 0 ? words : null;
}

// 軽量なメトリクスAPIは投稿本体を返さないため、可視性検証だけを行う。
// 呼び出し側で用意した可視性コンテキストと投稿一覧があれば使い回す。
async function getViewablePosts(db, postIds, viewerId = null, knownViewer = null, knownVisibilityContext = null, knownPostsById = null) {
	const uniqueIds = [...new Set((postIds || []).map(Number).filter(Number.isInteger))];
	if (uniqueIds.length === 0) return [];
	const posts = knownPostsById
		? uniqueIds.map((id) => knownPostsById.get(id)).filter(Boolean)
		: await db.getPostsByIds(uniqueIds);
	const visibilityContext = knownVisibilityContext
		|| await createPostVisibilityContext(
			db,
			posts,
			viewerId,
			null,
			knownViewer,
		);
	const viewable = await filterViewablePosts(db, posts, viewerId, visibilityContext);
	const viewableById = new Map(viewable.map((post) => [Number(post.id), post]));
	return uniqueIds.map((id) => viewableById.get(id)).filter(Boolean);
}

// 可視性判定で取得済みの投稿が持つカウンタを使い、集計の再取得をしない。
// 本人の反応だけを別に引く。取得済み投稿にカウンタが無いアダプタでは
// 従来の一括取得へ戻る。
async function buildPostMetrics(db, viewablePosts, currentUserId) {
	const hasCounters = viewablePosts.every((post) => post
		&& (post.like_count != null || post.likeCount != null)
		&& (post.impression_view_count != null || post.impressionViewCount != null));
	if (!hasCounters) {
		return db.getPostMetricsBatch(viewablePosts.map((post) => Number(post.id)), currentUserId);
	}
	const reactions = currentUserId != null && typeof db.getViewerPostReactions === 'function'
		? await db.getViewerPostReactions(viewablePosts.map((post) => Number(post.id)), currentUserId)
		: null;
	const reactionsById = Array.isArray(reactions)
		? new Map(reactions.map((row) => [Number(row.post_id), row]))
		: reactions instanceof Map ? reactions : null;
	return viewablePosts.map((post) => {
		const reaction = reactionsById?.get(Number(post.id));
		return {
			post_id: Number(post.id),
			like_count: Number(post.like_count ?? post.likeCount) || 0,
			star_count: Number(post.star_count ?? post.starCount) || 0,
			reply_count: Number(post.reply_count ?? post.replyCount) || 0,
			repost_count: Number(post.repost_count ?? post.repostCount) || 0,
			impression_view_count: Number(post.impression_view_count ?? post.impressionViewCount) || 0,
			impression_reaction_count: Number(post.impression_reaction_count ?? post.impressionReactionCount) || 0,
			impression_detail_count: Number(post.impression_detail_count ?? post.impressionDetailCount) || 0,
			liked_by_me: Boolean(reaction?.liked_by_me ?? reaction?.likedByMe),
			starred_by_me: Boolean(reaction?.starred_by_me ?? reaction?.starredByMe),
			reposted_by_me: Boolean(reaction?.reposted_by_me ?? reaction?.repostedByMe),
		};
	});
}

function wantsPostContext(req, key) {
	return req.query[key] === '1' || req.query[key] === 'true';
}

function authorizePostContext(req, res, next) {
	const resources = [
		['include_stages', 'calls'],
		['include_notes', 'notes'],
	];
	for (const [key, resource] of resources) {
		if (!wantsPostContext(req, key)) continue;
		res.set('Cache-Control', 'private, no-store');
		if (!req.user) return res.status(401).json({ error: 'Login required' });
		if (req.user.tokenType === 'app' && !req.user.scopes?.includes('*')
			&& !APP_RESOURCE_SCOPES[resource].read.some(scope => req.user.scopes?.includes(scope))) {
			return res.status(403).json({ error: 'Insufficient scope' });
		}
	}
	return next();
}

async function timelineExtras(req, posts) {
	const db = getDbAdapter(req);
	const [stages] = await Promise.all([
		wantsPostContext(req, 'include_stages') && listTimelineStages(db, req.app.locals.calls, req.user.id),
		wantsPostContext(req, 'include_notes') && attachPublishedNotes(db, posts),
	]);
	return stages ? { live_stages: stages } : {};
}

function usesAiRecommendations(mode, tab) {
	return (config.aiRecommendations.enabled || config.aiRecommendations.shadow) &&
		(mode === 'recommended' || (mode === 'timeline' && tab === 'foryou'));
}

function addRecommendationReasons(posts, reasons) {
	if (!reasons) return {};
	const visible = {};
	for (const post of posts) {
		const why = reasons.get(Number(post.id));
		if (!why?.length) continue;
		post.recommendationReason = why[0].code;
		post.why = why;
		visible[post.id] = why;
	}
	return { recommendation_reasons: visible };
}

// Reject retired and unknown tabs before reading or reusing a timeline page.
function readTimelineTab(value, res) {
	try {
		return assertTimelineTab(value);
	} catch (error) {
		res.set('Cache-Control', 'private, no-store');
		res.status(error.statusCode || 400).json({ error: error.message, code: error.code });
		return null;
	}
}

async function getDiscoverableModePage(
	db,
	{
		mode,
		tab = 'foryou',
		query = '',
		viewerId = null,
		knownViewer = null,
		limit,
		offset,
		beforeId = null,
		cursor = null,
		ngWords = null,
		order = 'latest',
		searchFilters: providedSearchFilters = undefined,
		recommendationHead = null,
		trace = null,
	},
) {
	if (mode === 'timeline') {
		assertTimelineTab(tab);
		if (tab === 'foryou') mode = 'recommended';
	}
	const searchFilters = providedSearchFilters !== undefined
		? providedSearchFilters
		: (mode === 'search' ? await resolvePostSearchQuery(db, query) : null);
	const sentCandidateIds = recommendationHead ? new Set() : null;
	// Search's raw result windows are dated, not ID-only. Retain their exact
	// cursor for additional visibility windows even when the incoming request
	// starts on the first page. A legacy beforeId bound cannot be discarded.
	const shortConjunction = mode === 'search' && !offset && db.supportsShortConjunctionSearch?.(searchFilters) === true;
	const searchKeyset = mode === 'search' && (!searchFilters || searchFilters.advanced === false || shortConjunction) && beforeId == null
		&& db.supportsDatedSearchCursor === true;
	const searchStartedAt = searchKeyset && !offset ? Date.now() : null;
	const page = getDiscoverablePostPage({
		db,
		viewerId,
		knownViewer,
		limit,
		offset,
		beforeId,
		cursor,
		ngWords,
		order,
		// 更新は直近の候補を２窓まで。追加分がないときも履歴全体を掘らない。
		...(recommendationHead ? { maxChunks: 2, keyset: true } : searchKeyset ? { keyset: true } : {}),
		// おすすめは候補窓の広さ自体が採点に効くため従来の取得量を保つ。
		candidateSlack: mode === 'recommended' ? null : Math.ceil((Number(limit) || 30) / 4),
		groupRecommendations: mode === 'recommended',
		existingRecommendationIds: recommendationHead?.presentIds,
		fetchCandidatePage: traceCandidateRetriever(trace, async ({ limit: candidateLimit, offset: candidateOffset, beforeId: candidateBeforeId, cursor: candidateCursor, cursorCreatedAt, cursorId }) => {
			if (mode === 'timeline') {
				return db.getTimelinePostIds({
					tab,
					order,
					viewerId,
					limit: candidateLimit,
					offset: candidateOffset,
					beforeId: candidateBeforeId,
					cursor: candidateCursor,
					cursorCreatedAt,
					cursorId,
				});
			}
			if (mode === 'recommended') {
				const candidateTrace = trace?.beginRecommendationCandidate();
				let result;
				try {
					result = await db.getRecommendedPostIds({
						recommendationHead,
						viewerId,
						limit: candidateLimit,
						offset: candidateOffset,
						beforeId: candidateBeforeId,
						cursor: candidateCursor,
						cursorCreatedAt,
						cursorId,
						...(candidateTrace && { candidateTrace }),
					});
				} finally {
					candidateTrace?.finish();
				}
				// 補完チャネルの古い投稿が次の主窓に入る場合も一度だけ返す。
				if (sentCandidateIds) {
					result.ids = result.ids.filter(id => !sentCandidateIds.has(id));
					for (const id of result.ids) sentCandidateIds.add(id);
				}
				return result;
			}
			if (mode === 'search') {
				return db.searchPostIds(query, candidateLimit, candidateOffset, candidateBeforeId, viewerId, { cursor: candidateCursor, cursorCreatedAt, cursorId, searchFilters, searchStartedAt });
			}
			throw new Error(`Unsupported discoverable mode: ${mode}`);
		}),
	});
	return usesAiRecommendations(mode, tab)
		? getRecommendationService(db).rerank(await page, viewerId, recommendationHead)
		: page;
}

async function getThreadReplyPostIds(db, postId, limit, offset) {
	return typeof db.getThreadReplyPostIds === 'function'
		? db.getThreadReplyPostIds(postId, limit, offset)
		: db.getReplyPostIds(postId, limit, offset);
}

const REPLY_PAGE_CURSOR_PREFIX = 'prep1.';
const THREAD_PAGE_CURSOR_PREFIX = 'pthr1.';
const RELATED_CURSOR_PREFIX = 'rel3.';
const REPLY_PAGE_MAX_WINDOWS = 20;

function encodeReplyPageCursor(prefix, state) {
	return encodeSignedCursor(prefix, state);
}

function decodeReplyPageCursor(prefix, rawCursor) {
	const parsed = decodeSignedCursor(prefix, rawCursor);
	if (!parsed) return null;
	return {
		cursor: typeof parsed.c === 'string' && parsed.c ? parsed.c : null,
		offset: Math.max(0, Number(parsed.o) || 0),
		skipInWindow: Math.max(0, Number(parsed.n) || 0),
		skipRemaining: Math.max(0, Number(parsed.s) || 0),
		order: typeof parsed.r === 'string' && parsed.r ? parsed.r : null,
	};
}

// 関連一覧の再開位置は関連度・作成日時・IDの三つ組。共通層が返す
// カーソルは投稿カーソルか、塊上限での再開用トークンのどちらか。
function decodeRelatedCursor(rawCursor) {
	const parsed = decodeSignedCursor(RELATED_CURSOR_PREFIX, rawCursor);
	if (!parsed) return null;
	const score = Number(parsed.s);
	const id = Number(parsed.i);
	if (!Number.isInteger(score) || score < 0 || !Number.isInteger(id) || id <= 0) return null;
	const time = new Date(parsed.c).getTime();
	if (Number.isNaN(time)) return null;
	return { s: score, c: new Date(time).toISOString(), i: id };
}

function encodeRelatedCursor(serviceCursor) {
	if (!serviceCursor) return null;
	const opaque = decodeOpaqueCursor(RESUME_CURSOR_PREFIX, serviceCursor);
	if (opaque) {
		if (!Number.isInteger(opaque.p) || !Number.isInteger(opaque.i) || opaque.i <= 0) return null;
		const time = new Date(opaque.c).getTime();
		if (Number.isNaN(time)) return null;
		return encodeSignedCursor(RELATED_CURSOR_PREFIX, { s: opaque.p, c: new Date(time).toISOString(), i: opaque.i });
	}
	const post = decodePostCursor(serviceCursor);
	if (!post || !Number.isInteger(post.position)) return null;
	return encodeSignedCursor(RELATED_CURSOR_PREFIX, { s: post.position, c: post.createdAt, i: post.id });
}

// 返信一覧は表示可能な返信を基準にページングする。取得窓を順に辿り、
// 表示可能なものだけを数えてページを組み立てる。再開位置は窓の開始位置と
// その窓で返却済みの表示可能件数を resume で返し、呼び出し側がトークン化する。
async function collectVisibleReplyPage({
	db,
	viewerId = null,
	knownViewer = null,
	rootPromise = null,
	limit,
	fetchWindow,
	startCursor = null,
	startOffset = 0,
	startSkipInWindow = 0,
	skipRemaining: initialSkipRemaining = 0,
}) {
	// 返信の窓は広めに取る。可視性で落ちる分が多い投稿では、狭い窓だと
	// 取得の往復だけが増える。窓の幅は取得件数の上限だけで決まるため、
	// 再開位置（窓の開始位置と窓内の消費済み件数）の意味は変わらない。
	const chunkSize = Math.min(100, Math.max(limit * 4 + 1, 1));
	// 深い offset では、飛ばす分だけで窓を使い切ってページが途切れる。
	// 飛ばす件数から要る窓数の目安を出し、落ちる分の余裕を付けて上限を緩める。
	// 絶対上限は 100 窓とし、深い offset の要求1件あたりの仕事量を有界にする。
	const maxWindows = initialSkipRemaining > 0
		? Math.min(100, REPLY_PAGE_MAX_WINDOWS + Math.ceil(initialSkipRemaining / chunkSize) * 2 + 2)
		: REPLY_PAGE_MAX_WINDOWS;
	let windowCursor = startCursor;
	let windowOffset = startOffset;
	let skipInWindow = startSkipInWindow;
	let skipRemaining = initialSkipRemaining;
	const collected = [];
	let hasMore = false;
	let resume = null;
	let visibilityContext = null;
	// ページが窓の末尾でちょうど埋まった場合の再開位置。続きの表示可能な
	// 返信が残っているかを確認する間だけ保持する。
	let fillResume = null;

	for (let windowIndex = 0; windowIndex < maxWindows; windowIndex += 1) {
		const isLastWindow = windowIndex === maxWindows - 1;
		const windowStart = { cursor: windowCursor, offset: windowOffset };
		const page = await fetchWindow({ limit: chunkSize, offset: windowOffset, cursor: windowCursor });
		const ids = [...new Set((Array.isArray(page?.ids) ? page.ids : []).map(Number).filter(Number.isInteger))];
		const sourceHasMore = Boolean(page?.has_more);
		let nextWindow = null;
		if (typeof page?.next_cursor === 'string' && page.next_cursor) {
			nextWindow = { cursor: page.next_cursor, offset: 0 };
		} else if (!windowCursor && ids.length > 0) {
			nextWindow = { cursor: null, offset: windowOffset + ids.length };
		}

		let consumedInWindow = skipInWindow;
		if (ids.length > 0) {
			const postsById = new Map(
				(await db.getPostsByIds(ids)).filter(Boolean).map((post) => [Number(post.id), post]),
			);
			const orderedPosts = ids.map((id) => postsById.get(id)).filter(Boolean);
			const root = !visibilityContext && rootPromise ? await rootPromise : null;
			visibilityContext = visibilityContext
				? await extendPostVisibilityContext(db, visibilityContext, orderedPosts, viewerId, null, knownViewer)
				: await createPostVisibilityContext(db, root ? [root, ...orderedPosts] : orderedPosts, viewerId, null, knownViewer);
			const chunkContext = visibilityContext;
			// 返信一覧ではミュートした相手の返信を出さない。
			const viewable = (await filterViewablePosts(db, orderedPosts, viewerId, chunkContext))
				.filter((post) => !chunkContext.viewerMutedIds?.has(Number(post.userId ?? post.user_id)));
			const remaining = viewable.slice(skipInWindow);
			if (fillResume) {
				// ページは埋まっている。表示可能な続きが1件でもあれば継続あり。
				// この窓に無ければ次の窓へ進む。
				if (remaining.length > 0) {
					hasMore = true;
					resume = fillResume;
					break;
				}
			} else {
				let idx = 0;
				while (idx < remaining.length && skipRemaining > 0) {
					skipRemaining -= 1;
					idx += 1;
					consumedInWindow += 1;
				}
				while (idx < remaining.length && collected.length < limit) {
					collected.push(remaining[idx]);
					idx += 1;
					consumedInWindow += 1;
				}
				if (collected.length >= limit) {
					if (idx < remaining.length) {
						hasMore = true;
						resume = { ...windowStart, skipInWindow: consumedInWindow, skipRemaining: 0 };
						break;
					}
					if (!sourceHasMore) break;
					fillResume = { ...windowStart, skipInWindow: consumedInWindow, skipRemaining: 0 };
					if (!nextWindow || isLastWindow) {
						hasMore = true;
						resume = fillResume;
						break;
					}
				}
			}
		} else if (fillResume && !sourceHasMore) {
			break;
		}

		if (!sourceHasMore) break;
		if (!nextWindow) {
			// 進み先が返らない場合は現在窓の消費位置を再開位置にして前進を保証する。
			hasMore = true;
			resume = fillResume || { ...windowStart, skipInWindow: consumedInWindow, skipRemaining };
			break;
		}
		if (isLastWindow) {
			hasMore = true;
			resume = fillResume || { ...nextWindow, skipInWindow: 0, skipRemaining };
			break;
		}
		windowCursor = nextWindow.cursor;
		windowOffset = nextWindow.offset;
		skipInWindow = 0;
	}

	return { posts: collected, has_more: hasMore, resume, visibilityContext };
}

const SEARCH_MERGE_CURSOR_PREFIX = 'srch1.';
const SEARCH_AUTHOR_CURSOR_PREFIX = 'sra1.';
const SEARCH_MERGE_MAX_ROUNDS = 50;

function encodeSearchMergeCursor(state) {
	return encodeSignedCursor(SEARCH_MERGE_CURSOR_PREFIX, state);
}

function decodeSearchMergeCursor(rawCursor) {
	const parsed = decodeSignedCursor(SEARCH_MERGE_CURSOR_PREFIX, rawCursor);
	if (!parsed) return null;
	return {
		p: typeof parsed.p === 'string' && parsed.p ? parsed.p : null,
		g: typeof parsed.g === 'string' && parsed.g ? parsed.g : null,
	};
}

// 全体検索とグループ検索は独立したカーソルで進む2つの流れで、片方の
// カーソルをもう片方へ流用すると未返却分が欠落したり重複したりする。
// マージ後の並びで消費した位置を流れごとに保持し、再開は流れ単位で行う。
async function collectMergedSearchPage({
	db,
	query,
	searchFilters,
	viewerId = null,
	knownViewer = null,
	publicUrl,
	limit,
	offset = 0,
	beforeId = null,
	cursor = null,
	ngWords = null,
	viewerKey = null,
}) {
	const resumed = decodeSearchMergeCursor(cursor);
	const startCursor = {
		p: resumed ? resumed.p : (cursor || null),
		g: resumed ? resumed.g : (cursor || null),
	};
	let remainingSkip = Math.max(0, Number(offset) || 0);
	const target = remainingSkip + limit;
	let taken = 0;
	const emitted = [];
	// 可視性判定で取得済みの元投稿は、直列化での再取得を省く。
	const prefetchedPosts = new Map();
	const sources = {
		p: { fetchCursor: startCursor.p, responseCursor: startCursor.p, done: false, processedTotal: 0, fetchedAny: false },
		g: { fetchCursor: startCursor.g, responseCursor: startCursor.g, done: viewerId == null || typeof db.searchGroupPostIds !== 'function', processedTotal: 0, fetchedAny: false },
	};
	let pBeforeId = resumed ? null : beforeId;
	let gBeforeId = resumed ? null : beforeId;
	let hasNext = false;

	for (let round = 0; round < SEARCH_MERGE_MAX_ROUNDS; round += 1) {
		// スキップ中は取得窓を広げる。深い offset を limit ずつ辿ると
		// ラウンド数が offset に比例するため、残りのスキップ分を
		// 1回の取得で進める。源ごとの offset 指定ではマージ後の
		// 並びが崩れるため、窓を広げて先頭から辿る形を保つ。
		const fetchLimit = remainingSkip > 0
			? Math.min(100, remainingSkip + limit)
			: limit;
		const [page, groupPage] = await Promise.all([
			sources.p.done
				? Promise.resolve(null)
				: getDiscoverableModePage(db, {
					mode: 'search',
					query,
					viewerId,
					knownViewer,
					limit: fetchLimit,
					offset: 0,
					beforeId: pBeforeId,
					cursor: sources.p.fetchCursor,
					ngWords,
					searchFilters,
				}),
			viewerId != null && !sources.g.done && typeof db.searchGroupPostIds === 'function'
				? db.searchGroupPostIds(viewerId, query, { limit: fetchLimit, offset: 0, beforeId: gBeforeId, cursor: sources.g.fetchCursor, searchFilters })
				: Promise.resolve(null),
		]);
		pBeforeId = null;
		gBeforeId = null;

		const candidates = [];
		if (page) {
			const tiers = page.post_tiers || {};
			if (page.prefetchedPosts instanceof Map) {
				for (const [id, post] of page.prefetchedPosts) prefetchedPosts.set(id, post);
			}
			for (const post of page.posts || []) {
				candidates.push({
					source: 'p',
					post,
					tier: Number.isInteger(tiers[Number(post.id)]) ? tiers[Number(post.id)] : 0,
					visibilityContext: page.visibilityContext || null,
				});
			}
		}
		if (groupPage) {
			const groupPosts = await db.getPostsByIds(groupPage.ids || []);
			const seenGlobal = new Set(candidates.map((c) => Number(c.post.id)));
			// グループ検索も全体検索と同じ発見可能性の判定を通す。
			// 検索除外の著者・NGワードに当たる投稿は候補に入れない。
			let visibleGroupPosts = groupPosts || [];
			let visibilityContext = null;
			try {
				visibilityContext = await createPostVisibilityContext(db, visibleGroupPosts, viewerId);
				visibleGroupPosts = await filterViewablePosts(db, visibleGroupPosts, viewerId, visibilityContext);
				visibleGroupPosts = await filterDiscoverablePosts(db, visibleGroupPosts, viewerId, visibilityContext, { ngWords, includeJoinedGroups: true, prefetchedPosts });
			} catch (_) {
				visibleGroupPosts = [];
			}
			for (const post of visibleGroupPosts) {
				// 全体検索と重なる投稿は全体側で数える。
				if (!post || seenGlobal.has(Number(post.id))) continue;
				candidates.push({ source: 'g', post, tier: 0, visibilityContext });
			}
		}
		candidates.sort((left, right) => {
			if (left.tier !== right.tier) return left.tier - right.tier;
			const timeDiff = new Date(right.post.created_at || right.post.createdAt || 0).getTime()
				- new Date(left.post.created_at || left.post.createdAt || 0).getTime();
			if (timeDiff !== 0) return timeDiff;
			return Number(right.post.id) - Number(left.post.id);
		});

		const fetchedCount = { p: 0, g: 0 };
		const processedCount = { p: 0, g: 0 };
		for (const candidate of candidates) {
			fetchedCount[candidate.source] += 1;
		}
		let idx = 0;
		while (idx < candidates.length && taken < target) {
			const candidate = candidates[idx];
			idx += 1;
			taken += 1;
			processedCount[candidate.source] += 1;
			sources[candidate.source].processedTotal += 1;
			sources[candidate.source].responseCursor = encodePostCursor(
				candidate.post,
				candidate.source === 'p' && candidate.tier ? candidate.tier : null,
			) || sources[candidate.source].responseCursor;
			if (remainingSkip > 0) {
				remainingSkip -= 1;
				continue;
			}
			emitted.push(candidate);
		}
		if (page && fetchedCount.p > 0) sources.p.fetchedAny = true;
		if (groupPage && fetchedCount.g > 0) sources.g.fetchedAny = true;

		const advanceSource = (key, sourcePage, sourceCandidates) => {
			const src = sources[key];
			if (src.done || !sourcePage) return;
			const unprocessed = fetchedCount[key] - processedCount[key];
			if (unprocessed > 0) return;
			if (!sourcePage.has_more) {
				src.done = true;
				return;
			}
			const lastFetched = sourceCandidates[sourceCandidates.length - 1];
			const advanced = (typeof sourcePage.next_cursor === 'string' && sourcePage.next_cursor)
				? sourcePage.next_cursor
				: (lastFetched
					? encodePostCursor(lastFetched.post, key === 'p' && lastFetched.tier ? lastFetched.tier : null)
					: null);
			if (advanced) {
				src.fetchCursor = advanced;
			} else {
				src.done = true;
			}
		};
		if (page) advanceSource('p', page, candidates.filter((c) => c.source === 'p'));
		if (groupPage) advanceSource('g', groupPage, candidates.filter((c) => c.source === 'g'));
		if (viewerId == null) sources.g.done = true;

		if (taken >= target) {
			hasNext = !(sources.p.done && sources.g.done);
			break;
		}
		if (sources.p.done && sources.g.done) {
			hasNext = false;
			break;
		}
		if (round === SEARCH_MERGE_MAX_ROUNDS - 1) {
			// 走査上限に達した。未走査分に続きが残り得るため終端と偽らない。
			hasNext = true;
			for (const key of ['p', 'g']) {
				const src = sources[key];
				if (src.processedTotal === 0 && !src.fetchedAny && !src.done) {
					src.responseCursor = src.fetchCursor;
				}
			}
		}
	}

	// 返却分だけを直列化し、マージ後の並び順に組み直す。
	const serializedById = new Map();
	const globalEmitted = emitted.filter((c) => c.source === 'p');
	const byContext = new Map();
	for (const candidate of globalEmitted) {
		const key = candidate.visibilityContext || null;
		if (!byContext.has(key)) byContext.set(key, []);
		byContext.get(key).push(candidate.post);
	}
	for (const [visibilityContext, posts] of byContext) {
		const serialized = await serializePostsBatch(db, posts, viewerId, publicUrl, knownViewer, visibilityContext, { prefetchedPosts, viewerKey });
		for (const post of serialized || []) serializedById.set(Number(post.id), post);
	}
	const groupEmitted = emitted.filter((c) => c.source === 'g');
	if (groupEmitted.length > 0) {
		// 候補収集時のコンテキストを引き継ぎつつ、取得回をまたいだ返信・引用の
		// 参照関係を保つため、グループ分はまとめて1回で直列化する。
		const contexts = [...new Set(groupEmitted.map((c) => c.visibilityContext).filter(Boolean))];
		const visibilityContext = groupEmitted.every((c) => c.visibilityContext)
			? mergePostVisibilityContexts(contexts)
			: null;
		const serialized = await serializePostsBatch(db, groupEmitted.map((c) => c.post), viewerId, publicUrl, knownViewer, visibilityContext, { prefetchedPosts, viewerKey });
		for (const post of serialized || []) serializedById.set(Number(post.id), post);
	}
	const posts = [];
	for (const candidate of emitted) {
		const serialized = serializedById.get(Number(candidate.post.id));
		if (serialized) posts.push(serialized);
	}

	return {
		posts,
		remainingSkip,
		has_next: hasNext,
		next_cursor: hasNext
			? encodeSearchMergeCursor({ p: sources.p.responseCursor, g: sources.g.responseCursor })
			: null,
	};
}

async function collectAuthorOrderedSearchPage(options, authorCursor) {
	const authorIds = exactFromAuthorIds(options.searchFilters);
	if (!authorIds.length && !authorCursor) return collectMergedSearchPage(options);
	const scope = createHash('sha256').update(JSON.stringify([
		options.query, options.viewerId, ngWordsCacheKey(options.ngWords), authorIds,
	])).digest('base64url');
	const state = authorCursor ? decodeSignedCursor(SEARCH_AUTHOR_CURSOR_PREFIX, authorCursor) : null;
	if (authorCursor && (!state || state.scope !== scope || (options.beforeId && options.beforeId !== state.beforeId))) {
		throw Object.assign(new Error('検索条件とカーソルが一致しません'), { statusCode: 400 });
	}
	const beforeId = state?.beforeId ?? options.beforeId;
	const baseCursor = state?.baseCursor ?? options.cursor;
	const firstPartial = state?.partial === true;
	const first = await collectMergedSearchPage({
		...options, beforeId, cursor: state?.cursor ?? baseCursor, offset: state?.skip ?? options.offset,
		searchFilters: withAuthorTier(options.searchFilters, authorIds, firstPartial),
	});
	const next = (partial, cursor, skip) => encodeSignedCursor(SEARCH_AUTHOR_CURSOR_PREFIX, {
		scope, beforeId, baseCursor, partial, cursor, skip,
	});
	if (first.has_next) return { ...first, next_cursor: next(firstPartial, first.next_cursor, first.remainingSkip) };
	if (firstPartial) return first;

	const remaining = options.limit - first.posts.length;
	const second = await collectMergedSearchPage({
		...options, beforeId, cursor: baseCursor, offset: first.remainingSkip, limit: Math.max(1, remaining),
		searchFilters: withAuthorTier(options.searchFilters, authorIds, true),
	});
	const hasNext = second.has_next || (remaining === 0 && second.posts.length > 0);
	const consumedSecond = remaining > 0 || second.posts.length === 0;
	return {
		posts: [...first.posts, ...second.posts.slice(0, remaining)],
		has_next: hasNext,
		next_cursor: hasNext
			? next(true, consumedSecond ? second.next_cursor : baseCursor, consumedSecond ? second.remainingSkip : first.remainingSkip)
			: null,
	};
}

function collectPostContext(posts) {
	const authors = new Map();
	const mentionedIds = new Set();
	const visited = new Set();
	const visit = (post) => {
		if (!post || visited.has(post.id)) return;
		visited.add(post.id);
		const authorObj = post.author || post.user;
		if (authorObj?.id != null) authors.set(Number(authorObj.id), authorObj);
		for (const match of String(post.content || '').matchAll(/@(\d+)/g)) {
			mentionedIds.add(Number(match[1]));
		}
		visit(post.reply_to_post);
		visit(post.reposted_post);
	};
	for (const post of posts || []) visit(post);
	return {
		authors,
		mentionedIds: [...mentionedIds].filter((id) => Number.isInteger(id) && id > 0),
	};
}

function publishPostMetricsEvent(req, postId, metrics) {
	try {
		req.app.locals.realtime?.publishPostMetrics?.(postId, metrics);
	} catch (error) {
		console.warn('[posts] metrics realtime delivery failed:', error.message);
	}
}

// インプレッション平均つきで送る。反応の記録が済んでから読むこと。
// 生の値は反応では変わらないため、配信には載せない。
async function publishPostMetricsWithImpressions(req, db, postId, metrics) {
	const impressions = await getImpressionMetrics(db, postId);
	publishPostMetricsEvent(req, postId, { ...metrics, ...withoutRawImpressionCount(impressions) });
	return impressions;
}

function impressionCountPatch(impressions) {
	const patch = {};
	if (impressions.impression_count !== undefined) patch.impression_count = impressions.impression_count;
	if (impressions.impression_raw_count !== undefined) patch.impression_raw_count = impressions.impression_raw_count;
	return patch;
}

function createPostActionContext(req) {
	return {
		db: getDbAdapter(req),
		storage: getStorageAdapter(req),
		realtime: req.app.locals.realtime,
		autoModerationService: req.app.locals.autoModerationService,
		authRequest: {
			user: { ...req.user, visibilityUser: null },
			headers: { cookie: req.headers.cookie || '' },
		},
	};
}

router.post({
	path: '/',
	summary: '新規投稿の作成',
	auth: 'required',
}, requireAuth, postWriteLimiter, async (req, res) => {
	const {
		content,
		attachments = [],
		mask,
		mask_reason,
		lock,
		announcement,
		group_id,
		group_announcement,
		scheduled_at,
		reply_to,
		replyTo,
		reply_id,
		repost_to,
		repostTo,
		repost_id,
		reply_control,
		replyControl,
		post_as_user_id,
		client_nonce,
		clientNonce,
	} = req.body || {};
	let postOptions;
	try {
		postOptions = validatePostOptions(req.body || {});
		if (Array.isArray(attachments)) {
			for (const attachment of attachments) normalizeAlt(attachment?.alt);
		}
	} catch (error) {
		return res.status(400).json({ error: error.message });
	}
	const contentLimit = postOptions.isArticle ? ARTICLE_LIMIT : config.limits.postContentLength;
	const normalizedReplyTo = reply_to ?? replyTo ?? reply_id ?? null;
	const normalizedRepostTo = repost_to ?? repostTo ?? repost_id ?? null;
	const replyControlInput = normalizeReplyControlInput(reply_control ?? replyControl);
	if (replyControlInput === null) {
		return res.status(400).json({ error: '返信制限の指定が正しくありません' });
	}
	const normalizedReplyControl = replyControlInput ?? 'everyone';
	const hasContent = typeof content === 'string' && content.trim().length > 0;
	const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
	const isSimpleRepost = (content === null || content === undefined || content === '') && normalizedRepostTo;

	if (!hasContent && !hasAttachments && !isSimpleRepost) {
		return res.status(400).json({ error: 'content, attachments, or repost_to is required' });
	}
	if (postOptions.isArticle
		? !hasContent || [...content.trim()].length > ARTICLE_LIMIT
		: hasContent && exceedsUnclosedAnimateLowerBound(content, contentLimit)) {
		return res.status(400).json({ error: contentLengthError(contentLimit) });
	}
	const expandedContent = hasContent ? expandAbbreviatedTags(content) : content;
	let normalizedContent = expandedContent;
	if (hasContent) {
		try {
			normalizedContent = await normalizeMentions(expandedContent, getDbAdapter(req));
		} catch (_) {
			normalizedContent = expandedContent;
		}
	}
	if (hasContent && (postOptions.isArticle
		? [...normalizedContent.trim()].length > ARTICLE_LIMIT
		: !isWithinRange(countEffectiveCharacters(normalizedContent), contentLimit))) {
		return res.status(400).json({ error: contentLengthError(contentLimit) });
	}
	if (!Array.isArray(attachments)) {
		return res.status(400).json({ error: 'attachments must be an array' });
	}

	const queue = req.app.locals.postActionQueue;
	if (!queue) {
		return res.status(503).json({ error: 'Post action queue is unavailable' });
	}

	try {
		const context = createPostActionContext(req);
		const run = () => processCreatePostAction(context, {
			...postOptions,
			content: normalizedContent,
			attachments,
			mask,
			mask_reason,
			lock,
			announcement: announcement === true,
			groupId: group_id,
			groupAnnouncement: group_announcement === true,
			scheduledAt: scheduled_at,
			replyTo: normalizedReplyTo,
			repostTo: normalizedRepostTo,
			replyControl: normalizedReplyControl,
			postAsUserId: post_as_user_id,
			clientNonce: clientNonce ?? client_nonce,
		});
		const createAction = normalizedRepostTo ? withRepostActionResult(context, run, normalizedRepostTo) : run;
		const resultAction = withPostCreateResult(context, createAction, scheduled_at);
		const actionId = queue.enqueue('create', resultAction || createAction, req.trustPolicy);
		return res.status(202).json({ success: true, queued: true, action_id: actionId,
			...(resultAction ? { result_event: true } : {}) });
	} catch (error) {
		return res.status(error.statusCode || 503).json({ error: error.message });
	}
});

router.get({
	path: '/',
	summary: 'タイムラインの取得（おすすめ・フォロー中・相互フォロー・お知らせ）',
	auth: 'optional',
}, optionalAuth, authorizePostContext, async (req, res) => {
	const db = getDbAdapter(req);
	const limit = Math.min(parseInt(req.query.limit, 10) || config.limits.timelinePageSize, 100);
	const { cursor: rawCursor, beforeId } = resolvePaginationCursor(req.query);
	const rawSinceId = safeParsePostId(req.query.since_id || req.query.sinceId || req.query.after);
	const offset = beforeId == null && rawSinceId == null && !rawCursor ? Math.max(parseInt(req.query.offset, 10) || 0, 0) : 0;
	const tab = readTimelineTab(req.query.tab, res);
	if (tab == null) return;
	const currentUserId = req.user ? req.user.id : null;
	const knownViewer = req.user?.visibilityUser || null;
	const mode = tab === 'foryou' ? 'recommended' : 'timeline';
	const order = ['latest', 'oldest', 'recommended'].includes(req.query.order) ? req.query.order : 'latest';
	const ngWords = getViewerNgWords(req);
	const ngWordsKey = ngWordsCacheKey(ngWords);
	const aiRecommendations = usesAiRecommendations(mode, tab);
	const aiReordersResponse = aiRecommendations && config.aiRecommendations.enabled;
	const includePostContext = wantsPostContext(req, 'include_notes') || wantsPostContext(req, 'include_stages');
	// since_id 絞りや文脈付与は応答が要求ごとに変わるためキャッシュしない。
	const skipCache = aiReordersResponse || includePostContext || rawSinceId != null;
	// /page と同じく、同一閲覧者・同一条件の応答を使い回す。投稿や関係の変化は
	// timelineCacheManager の無効化で該当エントリだけが落ちる。
	const cacheKey = JSON.stringify([
		'posts', tab, order, currentUserId || 0, ngWordsKey, limit, offset,
		beforeId || 0, rawCursor || '', isLightPayload() ? 'light' : 'full',
	]);
	const cacheMeta = {
		mode,
		tab,
		order,
		query: '',
		profileUserId: '',
		subType: '',
		viewerId: currentUserId,
	};
	if (!skipCache) {
		const cachedPayload = timelineCacheManager.getPayload(cacheKey);
		if (cachedPayload) {
			distributeTimelineInBackground(db, cachedPayload.posts.map((p) => Number(p.id)), currentUserId);
			if (aiRecommendations) res.set('Cache-Control', 'private, no-store');
			return res.json(await applyUserReactionsToPayload(db, cachedPayload, currentUserId));
		}
	}

	try {
		const {
			posts: discoveredPosts = [],
			visibilityContext,
			prefetchedPosts,
			has_more,
			next_cursor,
			recommendationReasons,
		} = await getDiscoverableModePage(db, {
			mode,
			tab,
			viewerId: currentUserId,
			knownViewer,
			limit,
			offset,
			beforeId,
			cursor: rawCursor,
			ngWords,
			order,
		});

		// since_id の絞りは直列化の前に行う。/page 経路と同じ形。
		const sinceFilteredPosts = rawSinceId != null
			? discoveredPosts.filter((post) => Number(post?.id) > rawSinceId)
			: discoveredPosts;
		const enriched = await serializePostsBatch(
			db,
			sinceFilteredPosts,
			currentUserId,
			getPublicUrl(req),
			knownViewer,
			visibilityContext,
			{ prefetchedPosts, viewerKey: viewerKeyForRequest(req, currentUserId) },
		);

		const extras = await timelineExtras(req, enriched);
		const reasonContext = addRecommendationReasons(enriched, recommendationReasons);
		if (aiRecommendations) {
			res.set('Cache-Control', 'private, no-store');
		} else if (!req.user) {
			res.set('Cache-Control', 'public, max-age=10, stale-while-revalidate=30');
		}
		distributeTimelineInBackground(db,discoveredPosts,currentUserId);
		const payload = {
			posts: enriched,
			...extras,
			...(recommendationReasons && { context: reasonContext }),
			has_more: !!has_more,
			next_cursor: next_cursor || null,
		};
		const cachePayload = !skipCache && !enriched.some(hasPrivatePostInTree);
		if (!cachePayload) res.set('Cache-Control', 'private, no-store');
		const body = JSON.stringify(payload);
		if (cachePayload) timelineCacheManager.setPayload(cacheKey, payload, null, cacheMeta, Buffer.byteLength(body));
		res.set('Content-Type', 'application/json; charset=utf-8');
		return res.send(body);
	} catch (err) {
		console.error('[posts] get error:', err);
		res.status(500).json({ error: '投稿の取得に失敗しました' });
	}
});

router.get({
	path: '/trending',
	summary: 'トレンド投稿一覧の取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const limit = Math.min(parseInt(req.query.limit, 10) || 20, 50);

		try {
						const cachedPostIds = await getCachedTrendingPostIds(db, limit);
				// 順位はキャッシュの並びを保ち、本体は現行行で取り直す。
				// 削除された投稿はここで落ちる。
				let freshPosts = [];
				if (typeof db.getPostsByIds === 'function') {
					freshPosts = await db.getPostsByIds(cachedPostIds).catch(() => []);
				} else if (typeof db.getPostById === 'function') {
					freshPosts = (await Promise.all(
						cachedPostIds.map((id) => db.getPostById(id).catch(() => null)),
					)).filter(Boolean);
				}
				const freshById = new Map((freshPosts || []).map((post) => [Number(post.id), post]));
				const posts = cachedPostIds.map((id) => freshById.get(id)).filter(Boolean);
				const currentUserId = req.user ? req.user.id : null;
				const knownViewer = req.user?.visibilityUser || null;
				const visibilityContext = await createPostVisibilityContext(
					db,
					posts,
					currentUserId,
					null,
					knownViewer,
				);
				const viewablePosts = await filterViewablePosts(
					db,
					posts,
					currentUserId,
					visibilityContext,
				);
			const prefetchedPosts = new Map();
			const discoverablePosts = await filterDiscoverablePosts(
				db,
				viewablePosts,
				currentUserId,
				visibilityContext,
				{ ngWords: getViewerNgWords(req), prefetchedPosts },
			);
			const hydrated = await serializePostsBatch(
				db,
				discoverablePosts,
				currentUserId,
				getPublicUrl(req),
				knownViewer,
				visibilityContext,
				{ prefetchedPosts, viewerKey: viewerKeyForRequest(req, currentUserId) },
			);
			if (!req.user) {
				res.set('Cache-Control', 'public, max-age=30, s-maxage=30, stale-while-revalidate=60');
			}
			res.json({ posts: hydrated });

	} catch (err) {
		console.error('[posts] trending error:', err);
		res.status(500).json({ error: 'トレンド取得に失敗しました' });
	}
});

router.get({
	path: '/search',
	summary: '投稿キーワード検索',
	auth: 'optional',
}, optionalAuth, searchLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const q = typeof req.query.q === 'string' ? req.query.q : '';
	const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
	const { cursor: rawCursor, beforeId } = resolvePaginationCursor(req.query);
	const offset = beforeId == null && !rawCursor ? (parseInt(req.query.offset, 10) || 0) : 0;
	// マージ検索の再開トークンは投稿カーソルとして解釈できないため、別に拾う。
	const rawQueryCursor = [req.query.cursor, req.query.before_id].find(value => typeof value === 'string'
		&& (value.trim().startsWith(SEARCH_MERGE_CURSOR_PREFIX) || value.trim().startsWith(SEARCH_AUTHOR_CURSOR_PREFIX)))?.trim();
	const mergeResumed = rawQueryCursor ? decodeSearchMergeCursor(rawQueryCursor) : null;
	const authorCursor = rawQueryCursor?.startsWith(SEARCH_AUTHOR_CURSOR_PREFIX) ? rawQueryCursor : null;

	if (!q.trim()) {
		return res.json({ posts: [], has_next: false });
	}

	try {
			const currentUserId = req.user ? req.user.id : null;
			const knownViewer = req.user?.visibilityUser || null;
			let queuePriority = 0;
			const queue = req.app.locals.readOnlyRequestQueue;
			if (queue && currentUserId != null) {
				if (req.trustPolicy) {
					queuePriority = req.user?.admin ? 5 : req.trustPolicy.exempt ? 0 : req.trustPolicy.queuePriority;
				} else if (req.user?.admin) {
					queuePriority = 5;
				} else {
					// Never perform a DB lookup before admission: that would let authenticated
					// searches bypass the bounded queue while computing their priority. Without
					// a policy, use the neutral default rather than treating every user as banned.
					queuePriority = 0;
				}
			}
			const runSearch = async () => {
				// 解決は1回だけ行い、全体検索とグループ検索で共有する。
				const searchFilters = await resolvePostSearchQuery(db, q);
				return collectAuthorOrderedSearchPage({
					db,
					query: q,
					searchFilters,
					viewerId: currentUserId,
					knownViewer,
					publicUrl: getPublicUrl(req),
					limit,
					offset: mergeResumed ? 0 : offset,
					beforeId: mergeResumed ? null : beforeId,
					cursor: mergeResumed ? rawQueryCursor : rawCursor,
					ngWords: getViewerNgWords(req),
					viewerKey: viewerKeyForRequest(req, currentUserId),
				}, authorCursor);
			};
			let searchResult;
			if (queue) {
				const controller = new AbortController();
				const onAborted = () => controller.abort();
				const onClosed = () => { if (!res.writableEnded) controller.abort(); };
				req.once('aborted', onAborted);
				res.once('close', onClosed);
				try {
					searchResult = await queue.run(queuePriority, controller.signal, runSearch);
				} finally {
					req.removeListener('aborted', onAborted);
					res.removeListener('close', onClosed);
				}
			} else {
				searchResult = await runSearch();
			}
			res.json({ posts: searchResult.posts, has_next: searchResult.has_next, next_cursor: searchResult.next_cursor });
		} catch (err) {
			console.error('[posts] search error:', err);
			if (err.statusCode === 499 || res.destroyed || res.writableEnded) return;
			res.status([400, 503, 504].includes(err.statusCode) ? err.statusCode : 500).json({ error: err.statusCode === 400 ? err.message : err.statusCode === 504 ? '検索に時間がかかっています。しばらくしてから再試行してください' : err.statusCode === 503 ? '検索が混み合っています。しばらくしてから再試行してください' : '検索に失敗しました' });
	}
});

router.get({
	path: '/recommended',
	summary: 'おすすめ投稿一覧の取得',
	auth: 'optional',
}, optionalAuth, authorizePostContext, async (req, res) => {
	const db = getDbAdapter(req);
	const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
	const { cursor: rawCursor, beforeId } = resolvePaginationCursor(req.query);
	const offset = beforeId == null && !rawCursor ? (parseInt(req.query.offset, 10) || 0) : 0;

		try {
			const currentUserId = req.user ? req.user.id : null;
			const knownViewer = req.user?.visibilityUser || null;
			const {
				posts: discoveredPosts = [],
				visibilityContext,
				has_more,
				next_cursor,
				recommendationReasons,
			} = await getDiscoverableModePage(db, {
				mode: 'recommended',
				viewerId: currentUserId,
				knownViewer,
				limit,
				offset,
				beforeId,
				cursor: rawCursor,
				ngWords: getViewerNgWords(req),
			});
			const posts = await serializePostsBatch(
				db,
				discoveredPosts,
				currentUserId,
				getPublicUrl(req),
				knownViewer,
				visibilityContext,
				{ viewerKey: viewerKeyForRequest(req, currentUserId) },
			);
			distributeTimelineInBackground(db,discoveredPosts,currentUserId);
			if (usesAiRecommendations('recommended')) res.set('Cache-Control', 'private, no-store');
			const reasonContext = addRecommendationReasons(posts, recommendationReasons);
			const extras = await timelineExtras(req, posts);
			res.json({ posts, ...extras, has_next: has_more, next_cursor, ...(recommendationReasons && { context: reasonContext }) });
	} catch (err) {
		console.error('[posts] recommended error:', err);
		res.status(500).json({ error: 'おすすめ投稿の取得に失敗しました' });
	}
});

router.get({
	path: '/page',
	summary: '投稿一覧のページネーション取得',
	auth: 'optional',
}, optionalAuth, authorizePostContext, (req, res) => servePostPage(req, res));

router.post({
	path: '/recommended/head',
	summary: 'おすすめの先頭に追加する投稿を取得',
	auth: 'optional',
}, requireSignedInForBrowsing, optionalAuth, authorizePostContext, (req, res) => {
	res.set('Cache-Control', 'private, no-store');
	const head = readRecommendationHead(req.body);
	if (!head) return res.status(400).json({ error: 'Invalid recommendation head' });
	return servePostPage(req, res, head);
});

async function servePostPage(req, res, recommendationHead = null) {
	const query = recommendationHead ? { mode: 'recommended', limit: recommendationHead.limit } : req.query;
	const db = getDbAdapter(req);
	const mode = String(query.mode || 'timeline');
	const trace = getPostPageTrace(req);
	trace?.begin(mode);
	if (mode === 'search') {
		let passed = false;
		await searchLimiter(req, res, () => { passed = true; });
		if (!passed) return;
	}
	const tab = mode === 'timeline'
		? readTimelineTab(query.tab, res)
		: String(query.tab || 'foryou');
	trace?.setTab(tab);
	if (mode === 'timeline' && tab == null) return;
	const isDiscoverableMode = [
		'timeline',
		'recommended',
		'search',
	].includes(mode);
	const limit = Math.min(Math.max(parseInt(query.limit, 10) || 30, 1), 100);
	const { cursor: rawCursor, beforeId } = resolvePaginationCursor(query);
	const rawSinceId = safeParsePostId(query.since_id || query.sinceId || query.after);
	const offset = (beforeId == null && rawSinceId == null && !rawCursor) ? Math.max(parseInt(query.offset, 10) || 0, 0) : 0;
	const currentUserId = req.user ? req.user.id : null;
	const knownViewer = req.user?.visibilityUser || null;
	const ngWords = getViewerNgWords(req);

	const ngWordsKey = ngWordsCacheKey(ngWords);
	const userIdParam = query.user_id || query.userId || '';
	const subTypeParam = query.sub_type || query.subType || '';
	const pinIdParam = query.pin_id || query.pinId || '';
	const idsParam = query.ids || '';
	const order = ['latest', 'oldest', 'recommended'].includes(query.order) ? query.order : 'latest';
	const liked = query.liked === '1';
	const bookmarked = query.bookmarked === '1';
	const searchCursor = query.cursor ?? query.before_id;
	let fromSearch = false;
	if (mode === 'search') {
		try {
			fromSearch = parsePostSearchQuery(query.q).tokens.some(token => token.type === 'from' && !token.negative);
		} catch (error) {
			if (error.statusCode !== 400) throw error;
			return res.status(400).json({ error: error.message });
		}
	}
	const scopedSearch = mode === 'search' && (liked || bookmarked || query.order != null || fromSearch
		|| (typeof searchCursor === 'string' && searchCursor.startsWith(SEARCH_PAGE_PREFIX)));
	if (scopedSearch) {
		res.set('Cache-Control', 'private, no-store');
		if (!Number.isSafeInteger(offset)) return res.status(400).json({ error: 'Invalid search offset' });
		if ((liked || bookmarked) && !currentUserId) return res.status(401).json({ error: 'Login required' });
		if (query.order != null && query.order !== order) return res.status(400).json({ error: 'Invalid search order' });
	}
	// 検索語などに区切り文字が含まれても境界がずれないよう、キー全体を構造化する。
	const cacheKey = JSON.stringify([
		mode, tab, order, String(query.q || ''), String(userIdParam), String(subTypeParam),
		String(pinIdParam), String(idsParam), currentUserId || 0, ngWordsKey, limit, offset,
		beforeId || 0, rawSinceId || 0, rawCursor || '', isLightPayload() ? 'light' : 'full',
	]);
	// 無効化の判定材料はキーから復元せず添えて渡す。
	const cacheMeta = {
		mode,
		tab,
		order,
		query: String(query.q || ''),
		profileUserId: userIdParam,
		subType: subTypeParam,
		viewerId: currentUserId,
	};
	const aiRecommendations = usesAiRecommendations(mode, tab);
	// shadow だけ有効なときは並べ替えを返さず、応答は通常の一覧と同じ。
	const aiReordersResponse = aiRecommendations && config.aiRecommendations.enabled;
	const includePostContext = wantsPostContext(req, 'include_notes') || wantsPostContext(req, 'include_stages');
	const skipCache = Boolean(recommendationHead) || scopedSearch || aiReordersResponse || includePostContext;
	if (aiReordersResponse) res.set('Cache-Control', 'private, no-store');
	const cachedPayload = !skipCache && timelineCacheManager.getPayload(cacheKey);
	if (cachedPayload) {
		trace?.setCache('payload_hit');
		trace?.step(Stage.cached_reactions);
		if (['timeline','recommended'].includes(mode)) distributeTimelineInBackground(db,cachedPayload.posts.map(p=>Number(p.id)),currentUserId);
		const payload = await applyUserReactionsToPayload(db,cachedPayload,currentUserId);
		trace?.step(Stage.serialization);
		const response = res.json(payload);
		trace?.step(Stage.response);
		return response;
	}
	const cachedResult = !skipCache && timelineCacheManager.getIds(cacheKey);
	trace?.setCache(skipCache ? 'bypass' : cachedResult ? 'ids_hit' : 'miss');

	try {
		let result = cachedResult;
		let initialProfilePostIds = null;
		if (!result) {
			trace?.step(Stage.discovery);
			if (scopedSearch) {
				result = await orderedPostSearch(db, {
					viewerId: currentUserId, knownViewer, ngWords, query: String(query.q || '').trim(),
					order, liked, bookmarked, limit, offset, beforeId, sinceId: rawSinceId,
					cursor: searchCursor && !/^\d+$/.test(searchCursor) ? searchCursor : null,
				});
			} else if (isDiscoverableMode) {
				result = await getDiscoverableModePage(db, {
					recommendationHead,
					trace,
					mode,
					tab,
					query: String(query.q || ''),
					viewerId: currentUserId,
					knownViewer,
					limit,
					offset,
					beforeId,
					cursor: rawCursor,
					ngWords,
					order,
				});
			} else if (mode === 'profile') {
				const userId = safeParsePostId(query.user_id);
				if (!userId) return res.status(400).json({ error: 'user_id is required' });
				const subType = ['all', 'posts_only', 'replies_only'].includes(query.sub_type)
					? query.sub_type
					: 'all';
				trace?.step(Stage.candidate_retrieval);
				result = await db.getProfilePostIds({ userId, subType, order, limit, offset, beforeId, cursor: rawCursor, viewerId: currentUserId });
				trace?.step(Stage.context);
				const pinId = safeParsePostId(query.pin_id);
				if (beforeId == null && offset === 0 && pinId && !result.ids.includes(pinId)) result.ids.push(pinId);
				// 予約中ポストは通常のプロフィール一覧には出さず、専用の「予約済み」タブでのみ表示する。
				if (Array.isArray(result.ids) && result.ids.length > 0 && typeof db.getPostsByIds === 'function') {
					initialProfilePostIds = new Set((Array.isArray(result.posts) ? result.posts : [])
						.filter(Boolean).map((post) => Number(post.id)));
					trace?.step(Stage.hydration);
					const idPosts = await hydratePostIds(db, result.ids, result.posts);
					const scheduledIds = new Set(idPosts
						.filter((post) => post.scheduledAt ?? post.scheduled_at)
						.map((post) => Number(post.id)));
					result.ids = result.ids.filter((id) => !scheduledIds.has(Number(id)));
					result.posts = idPosts.filter((post) => !scheduledIds.has(Number(post.id)));
				}
			} else if (mode === 'ids') {
				const ids = String(query.ids || '')
					.split(',')
					.map(safeParsePostId)
					.filter(Boolean)
					.slice(offset, offset + limit);
				result = { ids, has_more: false };
			} else {
				return res.status(400).json({ error: 'Unsupported post page mode' });
			}
		}

		trace?.step(Stage.context);
		if (rawSinceId != null) {
			if (Array.isArray(result.posts)) {
				result.posts = result.posts.filter((post) => Number(post.id) > rawSinceId);
			}
			if (Array.isArray(result.ids)) {
				result.ids = result.ids.filter((id) => Number(id) > rawSinceId);
			}
		}

			const nextCursor = result.next_cursor ?? (
				!result.use_offset_pagination && result.has_more && result.ids?.length > 0
					? result.ids[result.ids.length - 1]
					: null
			);
			const providedPostMap = Array.isArray(result.posts)
				? new Map(result.posts.filter(Boolean).map((post) => [Number(post.id), post]))
				: null;
			// アダプターが候補と同時に返した投稿本体はID順に並べ直す。
			// pin_id等で本体が不足する場合は、ID取得へ切り替える。
			const providedPosts = providedPostMap && Array.isArray(result.ids)
				&& result.ids.every((id) => providedPostMap.has(Number(id)))
				? result.ids.map((id) => providedPostMap.get(Number(id)))
				: null;
			const discoveredPosts = providedPosts || (initialProfilePostIds ? result.posts : null);
			const countProvidedPosts = providedPosts && (!initialProfilePostIds
				|| result.ids.every((id) => initialProfilePostIds.has(Number(id))));
			const discoveredPostIds = countProvidedPosts
				? providedPosts.map((post) => Number(post.id))
				: null;
			// serializePostsBatch() は可視性判定まで一括で行う。
			// ここでの事前判定を省くことで、著者・閲覧者・フォロー関係の重複取得を防ぐ。
			trace?.step(Stage.hydration);
			const posts = discoveredPosts
				? await serializePostsBatch(
					db,
					discoveredPosts,
					currentUserId,
					getPublicUrl(req),
					knownViewer,
					result.visibilityContext || null,
					{ prefetchedPosts: result.prefetchedPosts, viewerKey: viewerKeyForRequest(req, currentUserId) },
				)
				: await serializePostsByIds(
					db,
					result.ids || [],
					currentUserId,
					getPublicUrl(req),
					knownViewer,
					null,
					{ prefetchedPosts: result.prefetchedPosts, viewerKey: viewerKeyForRequest(req, currentUserId) },
				);
			trace?.step(Stage.context);
			const requestedPostCount = discoveredPostIds?.length ?? posts.length;
		const postContext = collectPostContext(posts);
		if (['timeline','recommended'].includes(mode)) distributeTimelineInBackground(db,discoveredPosts || posts.map(p=>Number(p.id)),currentUserId);
		const contextUsers = isLightPayload() ? [] : Array.from(postContext.authors.values());

		if (includePostContext) trace?.step(Stage.extras);
		const extras = includePostContext ? await timelineExtras(req, posts) : {};
		trace?.step(Stage.context);
		const payload = {
			posts,
			...extras,
			has_more: !!result.has_more,
			next_cursor: nextCursor,
			context: {
				...addRecommendationReasons(posts, result.recommendationReasons),
				users: contextUsers.map((user) => ({
					id: user.id,
					name: user.name || '',
					scid: user.scid || null,
					icon_data: user.icon_data || null,
					admin: !!user.admin,
					verify: !!user.verify,
					badges: user.badges || [],
					group_badges: user.group_badges || [],
					post_group_badges: user.post_group_badges || postGroupBadges(user),
					display_ranks: user.display_ranks || null,
				})),
			},
			meta: {
				mode,
				requested_count: requestedPostCount,
				post_count: posts.length,
				includes_metrics: true,
			},
		};

		const cachePayload = !skipCache && !posts.some(hasPrivatePostInTree);
		if (!cachePayload) res.set('Cache-Control', 'private, no-store');
		const isNdjson = req.headers.accept?.includes('application/x-ndjson') || query.stream === '1';
		trace?.step(Stage.serialization);
		if (isNdjson) {
			if (cachePayload) timelineCacheManager.setPayload(cacheKey, payload, null, cacheMeta);
			res.writeHead(200, {
				'Content-Type': 'application/x-ndjson; charset=utf-8',
				'Transfer-Encoding': 'chunked',
				'Cache-Control': req.user || !cachePayload ? 'private, no-store' : 'no-cache',
			});
			res.write(JSON.stringify({ type: 'meta', ...extras, meta: payload.meta, has_more: payload.has_more, next_cursor: payload.next_cursor, context: payload.context }) + '\n');
			for (const post of posts) {
				res.write(JSON.stringify({ type: 'post', post }) + '\n');
			}
			trace?.step(Stage.response);
			return res.end();
		}

		// 応答本文は一度だけ文字列化し、キャッシュのバイト数としても再利用する。
		const body = JSON.stringify(payload);
		if (cachePayload) timelineCacheManager.setPayload(cacheKey, payload, null, cacheMeta, Buffer.byteLength(body));
		res.set('Content-Type', 'application/json; charset=utf-8');
		trace?.step(Stage.response);
		return res.send(body);
	} catch (err) {
		trace?.step(Stage.response);
		console.error('[posts] page error:', err);
		if (mode === 'search' && err.statusCode === 503 && err.code === '57014') return res.status(503).json({ error: '検索が混み合っています。しばらくしてから再試行してください' });
		if (scopedSearch && err.statusCode === 503) return res.status(503).json({ error: '現在この検索条件を利用できません' });
		res.status(err.statusCode === 400 ? 400 : 500).json({ error: err.statusCode === 400 ? err.message : '投稿ページの取得に失敗しました' });
	}
}

router.get({
	path: '/ids',
	summary: 'タイムラインの投稿ID一覧取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const tab = readTimelineTab(req.query.tab, res);
	if (tab == null) return;
	const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
	const rawCursor = req.query.cursor ? String(req.query.cursor).trim() : null;
	const offset = rawCursor ? 0 : parseInt(req.query.offset, 10) || 0;
	const currentUserId = req.user ? req.user.id : null;

		try {
			const result = await getDiscoverableModePage(db, {
				mode: 'timeline',
				tab,
				viewerId: currentUserId,
				limit,
				offset,
				cursor: rawCursor,
				ngWords: getViewerNgWords(req),
			});
			res.json({ ids: result.ids, has_more: result.has_more, next_cursor: result.next_cursor || null });

	} catch (err) {
		console.error('[posts] ids error:', err);
		res.status(500).json({ error: '投稿IDの取得に失敗しました' });
	}
});

router.get({
	path: '/trending-hashtags',
	summary: 'トレンドハッシュタグ・キーワード取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const limit = Math.min(parseInt(req.query.limit, 10) || 10, 50);
	const type = String(req.query.type || '').trim().toLowerCase();

	try {
		const result = await getCachedTrendingHashtags(db, limit, type);
		if (!req.user) {
			res.set('Cache-Control', 'public, max-age=30, s-maxage=30, stale-while-revalidate=60');
		}
		if (Array.isArray(result)) {
			const hashtags = result.filter((item) => String(item.tag_name || '').startsWith('#'));
			const words = result.filter((item) => !String(item.tag_name || '').startsWith('#'));
			res.json({ trends: result, hashtags, tags: words });
		} else {
			res.json({
				trends: result.trends || [],
				hashtags: result.hashtags || [],
				tags: result.tags || result.words || [],
			});
		}
	} catch (err) {
		console.error('[posts] trending-hashtags error:', err);
		res.status(500).json({ error: 'トレンドの取得に失敗しました' });
	}
});

router.get({
	path: '/hashtags/search',
	summary: 'ハッシュタグの前方一致検索',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 20);
	const query = isHashtagQuery(req.query.q ?? req.query.query);
	if (!query) {
		res.status(400).json({ error: '検索するタグを入力してください' });
		return;
	}

	try {
		const viewerId = req.user?.id ?? null;
		res.vary('Cookie');
		res.vary('Authorization');
		if (viewerId != null) res.set('Cache-Control', 'private, no-store');
		const hashtags = await getHashtagSearch(db, query, limit, viewerId);
		res.json({ hashtags });
	} catch (err) {
		console.error('[posts] hashtags-search error:', err);
		res.status(500).json({ error: 'タグの検索に失敗しました' });
	}
});

router.post({
	path: '/hydrate',
	summary: '投稿IDリストから投稿オブジェクトを一括生成',
	auth: 'optional',
}, requireSignedInForBrowsing, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const postIds = parseBulkPostIds(req, res);
	if (!postIds) return;

	try {
			const currentUserId = req.user ? req.user.id : null;
			const knownViewer = req.user?.visibilityUser || null;
			// 投稿本体を一度だけ取得し、可視性コンテキストを全チャンクで使い回す。
			// チャンクごとに作り直すと、閲覧者・関係・所属の取得が繰り返される。
			const postsById = new Map(
				(await fetchPostsByIds(db, postIds)).map((post) => [Number(post.id), post]),
			);
			const orderedPosts = postIds.map((id) => postsById.get(Number(id))).filter(Boolean);
			const sharedVisibilityContext = orderedPosts.length > 0
				? await createPostVisibilityContext(db, orderedPosts, currentUserId, null, knownViewer)
				: null;
			// 上限内の ID は全件処理する。取得は区切って進める。
			const chunks = [];
			for (let offset = 0; offset < orderedPosts.length; offset += config.limits.postBatchSize) {
				chunks.push(orderedPosts.slice(offset, offset + config.limits.postBatchSize));
			}
			const chunkResults = new Array(chunks.length);
			let nextChunk = 0;
			await Promise.all(Array.from({ length: Math.min(4, chunks.length) }, async () => {
				while (nextChunk < chunks.length) {
					const index = nextChunk;
					nextChunk += 1;
					chunkResults[index] = await serializePostsBatch(
						db,
						chunks[index],
						currentUserId,
						getPublicUrl(req),
						knownViewer,
						sharedVisibilityContext,
						{ viewerKey: viewerKeyForRequest(req, currentUserId) },
					);
				}
			}));
			const posts = chunkResults.flat();
			// 予約投稿は連携アプリからは著者本人として扱わない。
			const visiblePosts = req.user?.tokenType === 'app'
				? posts.filter((post) => !(post && post.scheduled_at))
				: posts;
		res.json({ posts: visiblePosts });
	} catch (err) {
		console.error('[posts] hydrate error:', err);
		res.status(500).json({ error: '投稿の取得に失敗しました' });
	}
});

router.post({
	path: '/metrics',
	summary: '投稿IDリストのメトリクス一括取得',
	auth: 'optional',
}, requireSignedInForBrowsing, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const postIds = parseBulkPostIds(req, res);
	if (!postIds) return;

	try {
			const currentUserId = req.user ? req.user.id : null;
			const knownViewer = req.user?.visibilityUser || null;
			// 投稿本体を一度だけ取得し、可視性コンテキストを全チャンクで使い回す。
			const postsById = new Map(
				(await fetchPostsByIds(db, postIds)).map((post) => [Number(post.id), post]),
			);
			const orderedPosts = postIds.map((id) => postsById.get(Number(id))).filter(Boolean);
			const sharedVisibilityContext = orderedPosts.length > 0
				? await createPostVisibilityContext(db, orderedPosts, currentUserId, null, knownViewer)
				: null;
			// 上限内の ID は全件処理する。取得は区切って並行に進め、並びは保つ。
			const chunks = [];
			for (let offset = 0; offset < postIds.length; offset += config.limits.postBatchSize) {
				chunks.push(postIds.slice(offset, offset + config.limits.postBatchSize));
			}
			const chunkResults = new Array(chunks.length);
			let nextChunk = 0;
			await Promise.all(Array.from({ length: Math.min(4, chunks.length) }, async () => {
				while (nextChunk < chunks.length) {
					const index = nextChunk;
					nextChunk += 1;
					chunkResults[index] = await getViewablePosts(
						db,
						chunks[index],
						currentUserId,
						knownViewer,
						sharedVisibilityContext,
						postsById,
					);
				}
			}));
			const viewablePosts = chunkResults.flat();
			const viewableIds = viewablePosts.map((post) => Number(post.id));
		const metrics = db.getPostMetricsBatch
			? await buildPostMetrics(db, viewablePosts, currentUserId)
			: await Promise.all(viewableIds.map(async (postId) => {
				const [impressions, likeCount, starCount, replyCount, repostCount] = await Promise.all([
					typeof db.getImpressionCounts === 'function'
						? db.getImpressionCounts(postId)
						: { view: 0, reaction: 0, detail: 0 },
					db.getLikeCount ? db.getLikeCount(postId) : 0,
					db.getStarCount ? db.getStarCount(postId) : 0,
					db.getReplyCount ? db.getReplyCount(postId) : 0,
					db.getRepostCount ? db.getRepostCount(postId) : 0,
				]);
				return {
					post_id: postId,
					like_count: likeCount,
					star_count: starCount,
					reply_count: replyCount,
					repost_count: repostCount,
					impression_view_count: impressions.view,
					impression_reaction_count: impressions.reaction,
					impression_detail_count: impressions.detail,
				};
			}));
		res.json({ metrics });
	} catch (err) {
		console.error('[posts] metrics error:', err);
		res.status(500).json({ error: '集計の取得に失敗しました' });
	}
});

router.get({
	path: '/:id/thread',
	summary: '投稿のスレッド階層取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const postId = safeParsePostId(req.params.id);
	if (!postId) return res.status(400).json({ error: 'Invalid post id' });

		try {
			const currentUserId = req.user ? req.user.id : null;
			const knownViewer = req.user?.visibilityUser || null;
			const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
			const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
			const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : null;
			const resumed = rawCursor ? decodeReplyPageCursor(THREAD_PAGE_CURSOR_PREFIX, rawCursor) : null;
			// order を指定すると、一覧の先頭ページも同じ並び順・カーソルで返す。
			// 返信窓は枝組み立て用に深さ優先のまま残し、先頭ページと重なる
			// 投稿は replies から除いて二重に送らない。
			const listOrder = req.query.order == null
				? null
				: (['popular', 'related'].includes(req.query.order) ? req.query.order : 'latest');
			const listLimit = Math.min(Math.max(parseInt(req.query.list_limit, 10) || 20, 1), 100);
			const rootPromise = db.getPostById(postId);
			const ancestorsPromise = rootPromise.then((root) => {
				if ((root?.replyTo ?? root?.reply_to ?? root?.reply_id) == null) return [];
				return typeof db.getPostAncestors === 'function'
					? db.getPostAncestors(postId, 50).catch(() => null)
					: null;
			});
			const listPagePromise = listOrder
				? collectVisibleReplyPage({
					db,
					viewerId: currentUserId,
					knownViewer,
					rootPromise,
					limit: listLimit,
					fetchWindow: async ({ limit: chunkLimit, offset: chunkOffset, cursor: chunkCursor }) =>
						db.getReplyPostIds(postId, chunkLimit, chunkOffset, { cursor: chunkCursor, order: listOrder, viewerId: currentUserId }),
				})
				: Promise.resolve(null);
			const [replyPage, listPage, walkedAncestors, root] = await Promise.all([
				collectVisibleReplyPage({
					db,
					viewerId: currentUserId,
					knownViewer,
					rootPromise,
					limit,
					startOffset: resumed ? resumed.offset : 0,
					startSkipInWindow: resumed ? resumed.skipInWindow : 0,
					skipRemaining: resumed ? resumed.skipRemaining : offset,
					fetchWindow: async ({ limit: chunkLimit, offset: chunkOffset }) => {
						const windowPage = await getThreadReplyPostIds(db, postId, chunkLimit, chunkOffset);
						return { ids: windowPage?.ids || [], has_more: Boolean(windowPage?.has_more) };
					},
				}),
				listPagePromise,
				ancestorsPromise,
				rootPromise,
			]);
			const orderedReplyPosts = replyPage.posts;
			const replyNextCursor = replyPage.has_more && replyPage.resume
				? encodeReplyPageCursor(THREAD_PAGE_CURSOR_PREFIX, {
					o: replyPage.resume.offset,
					n: replyPage.resume.skipInWindow,
					s: replyPage.resume.skipRemaining,
				})
				: null;
			const listPostIds = new Set((listPage?.posts || []).map((post) => Number(post.id)));
			const listNextCursor = listPage?.has_more && listPage?.resume
				? encodeReplyPageCursor(REPLY_PAGE_CURSOR_PREFIX, {
					c: listPage.resume.cursor,
					o: listPage.resume.offset,
					n: listPage.resume.skipInWindow,
					s: listPage.resume.skipRemaining,
					r: listOrder,
				})
				: null;

			if (!root) {
				// 削除済みの親投稿は返信が存在する場合だけ仮想的に表示する。
				// 参照先を完全に欠くIDや、閲覧者に見えない返信しかないIDを列挙できないようにする。
				const replies = await serializePostsBatch(
					db,
					orderedReplyPosts,
					currentUserId,
					getPublicUrl(req),
					knownViewer,
					replyPage.visibilityContext,
					{ viewerKey: viewerKeyForRequest(req, currentUserId) },
				);
				if (replies.length === 0) {
					return res.status(404).json({ error: 'Post not found' });
				}
				return res.json({
					post: {
						id: postId,
						unknown: true,
						user: { id: null, name: 'UnknownPost', scid: 'unknown', nyaitter_id: '@unknown' },
						author: { id: null, name: 'UnknownPost', scid: 'unknown', nyaitter_id: '@unknown' },
					},
					replies,
					has_more: replyPage.has_more,
					next_cursor: replyNextCursor,
					offset,
					limit,
				});
			}

		// 先祖の解決
		let ancestorPosts;
		if (Array.isArray(walkedAncestors)) {
			const walked = walkedAncestors;
			const seenParentIds = new Set([postId]);
			ancestorPosts = walked.filter((post) => {
				const id = Number(post?.id);
				if (!Number.isInteger(id) || id <= 0 || seenParentIds.has(id)) return false;
				seenParentIds.add(id);
				return true;
			}).reverse(); // ルート親から直前親への昇順
		} else {
			ancestorPosts = [];
			// 参照の一括取得で数件ずつ辿る。1件ずつに戻るのは、一括取得が
			// 空振りした場合だけにする。
			const ancestorById = new Map();
			const visitedParentIds = new Set([postId]);
			let tipId = root.replyTo ?? root.reply_id ?? root.reply_to;
			while (tipId != null && ancestorPosts.length < 50) {
				const numTipId = Number(tipId);
				if (!Number.isInteger(numTipId) || numTipId <= 0 || visitedParentIds.has(numTipId)) {
					break;
				}
				let advanced = false;
				if (typeof db.getPostReferencesByIds === 'function') {
					let batch = [];
					try {
						batch = await db.getPostReferencesByIds([numTipId], 4) || [];
					} catch (_) {
						batch = [];
					}
					for (const post of batch) {
						const batchId = Number(post?.id);
						if (Number.isInteger(batchId) && batchId > 0) ancestorById.set(batchId, post);
					}
					let currentId = numTipId;
					while (currentId != null && ancestorPosts.length < 50) {
						const numCurrentId = Number(currentId);
						if (!Number.isInteger(numCurrentId) || numCurrentId <= 0
							|| visitedParentIds.has(numCurrentId)) {
							break;
						}
						const currentPost = ancestorById.get(numCurrentId);
						if (!currentPost) break;
						visitedParentIds.add(numCurrentId);
						ancestorPosts.unshift(currentPost); // ルート親から直前親への昇順
						currentId = currentPost.replyTo ?? currentPost.reply_id ?? currentPost.reply_to;
						advanced = true;
					}
					tipId = currentId;
				}
				if (advanced) continue;
				visitedParentIds.add(numTipId);
				const parentPost = await db.getPostById(numTipId);
				if (!parentPost) break;
				ancestorPosts.unshift(parentPost); // ルート親から直前親への昇順
				tipId = parentPost.replyTo ?? parentPost.reply_id ?? parentPost.reply_to;
			}
		}

		const postsToSerialize = [...new Map(
			[...ancestorPosts, root, ...orderedReplyPosts, ...(listPage?.posts || [])]
				.map((post) => [Number(post.id), post]),
		).values()];
		const serializedPosts = await serializePostsBatch(
			db,
			postsToSerialize,
			currentUserId,
			getPublicUrl(req),
			knownViewer,
			replyPage.visibilityContext || listPage?.visibilityContext || null,
			{ impressionSkipPostId: postId, viewerKey: viewerKeyForRequest(req, currentUserId) },
		);
		// 見えない投稿は結果から落ちるため、位置ではなくIDで対応付ける。
		const serializedById = new Map(serializedPosts.map((post) => [Number(post.id), post]));
		const serializedAncestors = ancestorPosts
			.map((post) => serializedById.get(Number(post.id)))
			.filter(Boolean);
		const mainPost = serializedById.get(Number(root.id)) || null;
		const serializedReplies = orderedReplyPosts
			.filter((post) => !listPostIds.has(Number(post.id)))
			.map((post) => serializedById.get(Number(post.id)))
			.filter(Boolean);
		const serializedListPage = (listPage?.posts || [])
			.map((post) => serializedById.get(Number(post.id)))
			.filter(Boolean);

		if (!mainPost) {
			return res.status(404).json({ error: 'Post not found' });
		}

		res.json({
			post: mainPost,
			ancestors: serializedAncestors,
			replies: serializedReplies,
			...(listPage ? {
				list_page: {
					posts: serializedListPage,
					has_more: listPage.has_more,
					next_cursor: listNextCursor,
					order: listOrder,
					limit: listLimit,
				},
			} : {}),
			has_more: replyPage.has_more,
			next_cursor: replyNextCursor,
			offset,
			limit,
		});
	} catch (err) {
		console.error('[posts] thread error:', err);
		res.status(500).json({ error: '投稿スレッドの取得に失敗しました' });
	}
});

router.post({
	path: '/:id/detail-view',
	summary: '投稿の詳細閲覧の記録',
	auth: 'optional',
}, requireSignedInForBrowsing, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const postId = safeParsePostId(req.params.id);
	if (!postId) return res.status(400).json({ error: 'Invalid post id' });

	try {
		const currentUserId = req.user ? req.user.id : null;
		const post = await db.getPostById(postId);
		if (!post || !(await canViewPost(db, post, currentUserId, null, null, req.user?.visibilityUser || null))) {
			return res.status(404).json({ error: 'Post not found' });
		}
		// 詳細閲覧の生の表示回数は、同じ閲覧者の繰り返しを10分間1回に数える。
		const viewerKey = currentUserId ? `user:${currentUserId}` : `guest:${getClientIp(req) || 'unknown'}`;
		recordRawImpressionsInBackground(db, [post], viewerKey);
		if (currentUserId) {
			recordPostImpressionsInBackground(db, currentUserId, 'detail', [post]);
		}
		return res.status(204).end();
	} catch (err) {
		console.error('[posts] detail-view error:', err);
		return res.status(500).json({ error: '詳細閲覧の記録に失敗しました' });
	}
});

router.get({
	path: '/:id',
	summary: '個別投稿の取得',
	auth: 'optional',
}, optionalAuth, authorizePostContext, async (req, res) => {
	const db = getDbAdapter(req);
	const postId = safeParsePostId(req.params.id);
	const currentUserId = req.user ? req.user.id : null;
	const knownViewer = req.user?.visibilityUser || null;

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const userAgent = req.headers['user-agent'] || '';
		const apiPrefix = config.server.apiEndpoint || '/server';
		const isApiRequest =
			(apiPrefix !== '/' && req.originalUrl.startsWith(apiPrefix)) ||
			req.originalUrl.startsWith('/api/') ||
			req.originalUrl.startsWith('/server/') ||
			Boolean(req.headers.authorization) ||
			Boolean(req.headers['x-api-key']) ||
			(req.headers.accept && req.headers.accept.includes('application/json'));

		const shareRequest = !isApiRequest && isShareRequest(req);
		if (shareRequest && isCrawler(userAgent)) {
			res.set('Cache-Control', 'private, no-store').vary('User-Agent').vary('Accept');
			const result = await getPublicPostEmbed(db, postId);
			if (!result) return res.status(404).json({ error: 'Post not found' });
			const html = generatePostHtml({
				...result,
				publicUrl: getPublicUrl(),
				frontendUrl: getFrontendUrl(),
				oembedBaseUrl: getOembedBaseUrl(),
			});
			return res.type('html').send(html);
		}

		const post = await db.getPostById(postId);
		if (!post) {
			return res.status(404).json({ error: 'Post not found' });
		}
		// 予約投稿は連携アプリからは著者本人として扱わない。
		if ((post.scheduledAt ?? post.scheduled_at) && req.user?.tokenType === 'app') {
			return res.status(404).json({ error: 'Post not found' });
		}

		if (shareRequest && req.accepts(['html', 'json']) === 'html') {
			if (!(await canViewPost(db, post, currentUserId, null, null, knownViewer))) {
				return res.status(404).json({ error: 'Post not found' });
			}
			return redirectToClient(res, `post/${post.id}`, getFrontendUrl(req));
		}

		const serializedPost = await serializePost(
			db,
			post,
			currentUserId,
			0,
			getPublicUrl(req),
			knownViewer,
			{ fullArticle: true, impressionDetailPostId: postId, viewerKey: viewerKeyForRequest(req, currentUserId) },
		);
		if (!serializedPost) {
			return res.status(404).json({ error: 'Post not found' });
		}
		if (wantsPostContext(req, 'include_notes')) await attachPublishedNotes(db, [serializedPost]);
		res.json({ post: serializedPost });

	} catch (err) {
		console.error('[posts] detail error:', err);
		res.status(500).json({ error: '投稿の取得に失敗しました' });
	}
});

router.get({
	path: '/:id/replies',
	summary: '個別投稿のリプライ一覧取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const postId = safeParsePostId(req.params.id);
	const currentUserId = req.user ? req.user.id : null;
	const knownViewer = req.user?.visibilityUser || null;

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const rootPromise = db.getPostById(postId);
		const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
		const order = ['popular', 'related'].includes(req.query.order) ? req.query.order : 'latest';
		const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : null;
		const resumed = rawCursor ? decodeReplyPageCursor(REPLY_PAGE_CURSOR_PREFIX, rawCursor) : null;
		const useResume = Boolean(resumed && resumed.order === order);
		// 再開トークンでない従来形式のカーソルはアダプタの再開位置として扱う。
		const isRouteToken = Boolean(rawCursor && rawCursor.startsWith(REPLY_PAGE_CURSOR_PREFIX));
		const legacyCursor = !isRouteToken && rawCursor && order === 'latest' ? rawCursor : null;
		// offset は表示可能な返信を基準に数える。カーソル指定時はそちらを優先する。
		const offset = (useResume || legacyCursor)
			? 0
			: Math.max(parseInt(req.query.offset, 10) || 0, 0);
		const page = await collectVisibleReplyPage({
			db,
			viewerId: currentUserId,
			knownViewer,
			rootPromise,
			limit,
			startCursor: useResume ? resumed.cursor : legacyCursor,
			startOffset: useResume ? resumed.offset : 0,
			startSkipInWindow: useResume ? resumed.skipInWindow : 0,
			skipRemaining: useResume ? resumed.skipRemaining : offset,
			fetchWindow: async ({ limit: chunkLimit, offset: chunkOffset, cursor: chunkCursor }) =>
				db.getReplyPostIds(postId, chunkLimit, chunkOffset, { cursor: chunkCursor, order, viewerId: currentUserId }),
		});
		const root = await rootPromise;
		if (!root) {
			return res.status(404).json({ error: 'Post not found' });
		}
		const orderedReplyPosts = page.posts;
		const serializedPosts = await serializePostsBatch(
			db,
			[root, ...orderedReplyPosts],
			currentUserId,
			getPublicUrl(req),
			knownViewer,
			page.visibilityContext || null,
			{ viewerKey: viewerKeyForRequest(req, currentUserId) },
		);
		// 見えない投稿は結果から落ちるため、位置ではなくIDで対応付ける。
		const serializedById = new Map(serializedPosts.map((post) => [Number(post.id), post]));
		if (!serializedById.has(Number(root.id))) {
			return res.status(404).json({ error: 'Post not found' });
		}
		res.json({
			replies: orderedReplyPosts
				.map((post) => serializedById.get(Number(post.id)))
				.filter(Boolean),
			has_more: page.has_more,
			next_cursor: page.has_more && page.resume
				? encodeReplyPageCursor(REPLY_PAGE_CURSOR_PREFIX, {
					c: page.resume.cursor,
					o: page.resume.offset,
					n: page.resume.skipInWindow,
					s: page.resume.skipRemaining,
					r: order,
				})
				: null,
			offset,
			limit,
		});
	} catch (err) {
		console.error('[posts] replies error:', err);
		res.status(500).json({ error: 'リプライの取得に失敗しました' });
	}
});

router.get({
	path: '/:id/related',
	summary: '関連ポストの取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const trace = getPostPageTrace(req);
	trace?.begin('related');
	trace?.setCache('bypass');
	const postId = safeParsePostId(req.params.id);
	const currentUserId = req.user ? req.user.id : null;
	const knownViewer = req.user?.visibilityUser || null;

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const root = await db.getPostById(postId);
		if (!root) {
			return res.status(404).json({ error: 'Post not found' });
		}
		// 応答に含めない投稿本体のシリアライズは行わず、閲覧可否だけを判定する。
		if (!(await canViewPost(db, root, currentUserId, null, null, knownViewer))) {
			return res.status(404).json({ error: 'Post not found' });
		}
		const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
		const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
		const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : null;
		const relatedCursor = rawCursor ? decodeRelatedCursor(rawCursor) : null;
		if (rawCursor && !relatedCursor) {
			return res.status(400).json({ error: 'Invalid cursor', code: 'INVALID_RELATED_CURSOR' });
		}
		// カーソル付きか先頭ページはキーセットで進み、途中からの
		// offset 指定だけが従来の位置指定になる。
		const keysetMode = Boolean(relatedCursor) || offset === 0;
		trace?.step(Stage.discovery);
		const page = await getDiscoverablePostPage({
			db,
			viewerId: currentUserId,
			knownViewer,
			limit,
			offset,
			cursor: relatedCursor
				? encodePostCursor({ created_at: relatedCursor.c, id: relatedCursor.i }, relatedCursor.s)
				: null,
			keyset: keysetMode,
			ngWords: getViewerNgWords(req),
			fetchCandidatePage: traceCandidateRetriever(trace, async ({ limit: candidateLimit, offset: candidateOffset, cursor: candidateCursor, cursorCreatedAt, cursorId }) => db.getRelatedPostIds({
				postId,
				limit: candidateLimit,
				offset: candidateOffset,
				cursor: candidateCursor,
				cursorCreatedAt,
				cursorId,
				keyset: keysetMode,
				viewerId: currentUserId,
			})),
		});
		trace?.step(Stage.hydration);
		const posts = await serializePostsBatch(
			db,
			page.posts,
			currentUserId,
			getPublicUrl(req),
			knownViewer,
			page.visibilityContext,
			{ prefetchedPosts: page.prefetchedPosts, viewerKey: viewerKeyForRequest(req, currentUserId) },
		);
		trace?.step(Stage.serialization);
		res.json({
			posts,
			has_more: page.has_more,
			next_cursor: page.has_more ? encodeRelatedCursor(page.next_cursor) : null,
			offset,
			limit,
		});
		trace?.step(Stage.response);
	} catch (err) {
		console.error('[posts] related error:', err);
		res.status(500).json({ error: '関連ポストの取得に失敗しました' });
	}
});

// 実行時に表示できる現行行を返す。表示できなくなっていたら null。
// 反応のキュー実行時に、受付時の判定を使い回さないための再判定。
async function getViewablePostForReaction(db, postId, userId, knownViewer) {
	const freshPost = await db.getPostById(postId);
	if (!freshPost) return null;
	if (!(await canViewPost(db, freshPost, userId, null, null, knownViewer || null))) return null;
	return freshPost;
}

router.post({
	path: '/:id/like',
	summary: '投稿へのいいね',
	auth: 'required',
}, requireAuth, postWriteLimiter, async (req, res) => {	const db = getDbAdapter(req);
	const storage = getStorageAdapter(req);
	const postService = new PostService({ dbAdapter: db, storageAdapter: storage });

	const postId = safeParsePostId(req.params.id);
	const userId = req.user.id;

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const post = await db.getPostById(postId);
		if (!post || !(await canViewPost(db, post, userId, null, null, req.user?.visibilityUser || null))) {
			return res.status(404).json({ error: 'Post not found' });
		}
		const queue = req.app.locals.postActionQueue;
		if (queue && typeof db.hasUserLikedPost === 'function') {
			const [currentlyLiked, count] = await Promise.all([
				db.hasUserLikedPost(userId, postId),
				post.like_count != null || post.likeCount != null
					? Math.max(0, Number(post.like_count ?? post.likeCount) || 0)
					: (typeof db.getLikeCount === 'function' ? db.getLikeCount(postId) : 0),
			]);
			const actionId = queue.enqueue('like', async () => {
				await assertAuthenticatedUserAccess(req, db, ['write', 'posts']);
				const freshPost = await getViewablePostForReaction(db, postId, userId, req.user?.visibilityUser);
				if (!freshPost) return null;
				const result = await postService.toggleLike(userId, postId);
				if (result.liked) {
					await recordPostImpressions(db, userId, 'reaction', [freshPost]);
				}
				await publishPostMetricsWithImpressions(req, db, postId, { like_count: result.count });
				if (result.liked && freshPost.userId !== userId) {
					await createNotificationIfAllowed(db, {
						userId: freshPost.userId,
						type: 'like',
						fromUserId: userId,
						target: { kind: 'post', id: postId },
					});
				}
			}, req.trustPolicy);
			return res.status(202).json({ success: true, queued: true, action_id: actionId, liked: !currentlyLiked, count: Math.max(0, count + (currentlyLiked ? -1 : 1)), updated_likes: null });
		}
		const result = await postService.toggleLike(userId, postId);
		if (result.liked) {
			await recordPostImpressions(db, userId, 'reaction', [post]);
		}
		const impressions = await publishPostMetricsWithImpressions(req, db, postId, { like_count: result.count });
		timelineCacheManager.updatePostMetrics(postId, {
			like_count: result.count,
			likeCount: result.count,
			...impressionCountPatch(impressions),
		});

		if (result.liked) {
			if (post.userId !== userId) {
				void (async () => {
					try {
						await createNotificationIfAllowed(db, {
							userId: post.userId,
							type: 'like',
							fromUserId: userId,
							target: { kind: 'post', id: postId },
						});
					} catch (notifErr) {
						console.warn('[posts] like notification background error:', notifErr.message);
					}
				})();
			}
		}

		res.json({
			success: true,
			liked: result.liked,
			count: result.count,
			updated_likes: null,
		});
	} catch (err) {
		if (err && err.statusCode === 503) {
			return res.status(503).json({ error: err.message });
		}
		console.error('[posts] like error:', err);
		res.status(500).json({ error: 'いいね処理に失敗しました' });
	}
});

router.post({
	path: '/:id/star',
	summary: '投稿へのスター',
	auth: 'required',
}, requireAuth, postWriteLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const storage = getStorageAdapter(req);
	const postService = new PostService({ dbAdapter: db, storageAdapter: storage });

	const postId = safeParsePostId(req.params.id);
	const userId = req.user.id;

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const post = await db.getPostById(postId);
		if (!post || !(await canViewPost(db, post, userId, null, null, req.user?.visibilityUser || null))) {
			return res.status(404).json({ error: 'Post not found' });
		}
		const queue = req.app.locals.postActionQueue;
		if (queue && typeof db.hasUserStarredPost === 'function') {
			const [currentlyStarred, count] = await Promise.all([
				db.hasUserStarredPost(userId, postId),
				post.star_count != null || post.starCount != null
					? Math.max(0, Number(post.star_count ?? post.starCount) || 0)
					: (typeof db.getStarCount === 'function' ? db.getStarCount(postId) : 0),
			]);
			const actionId = queue.enqueue('star', async () => {
				await assertAuthenticatedUserAccess(req, db, ['write', 'posts']);
				const freshPost = await getViewablePostForReaction(db, postId, userId, req.user?.visibilityUser);
				if (!freshPost) return null;
				const result = await postService.toggleStar(userId, postId);
				if (result.starred) {
					await recordPostImpressions(db, userId, 'reaction', [freshPost]);
				}
				await publishPostMetricsWithImpressions(req, db, postId, { star_count: result.count });
				return result;
			}, req.trustPolicy);
			return res.status(202).json({ success: true, queued: true, action_id: actionId, starred: !currentlyStarred, count: Math.max(0, count + (currentlyStarred ? -1 : 1)), updated_stars: null });
		}
		const result = await postService.toggleStar(userId, postId);
		if (result.starred) {
			await recordPostImpressions(db, userId, 'reaction', [post]);
		}
		const impressions = await publishPostMetricsWithImpressions(req, db, postId, { star_count: result.count });
		timelineCacheManager.updatePostMetrics(postId, {
			star_count: result.count,
			starCount: result.count,
			...impressionCountPatch(impressions),
		});

		res.json({
			success: true,
			starred: result.starred,
			count: result.count,
			updated_stars: null,
		});
	} catch (err) {
		if (err && err.statusCode === 503) {
			return res.status(503).json({ error: err.message });
		}
		console.error('[posts] star error:', err);
		res.status(500).json({ error: 'スター処理に失敗しました' });
	}
});

router.delete({
	path: '/:id',
	summary: '個別投稿の削除',
	auth: 'required',
}, requireAuth, postWriteLimiter, (req, res) => {
	const postId = safeParsePostId(req.params.id);
	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	const queue = req.app.locals.postActionQueue;
	if (!queue) {
		return res.status(503).json({ error: 'Post action queue is unavailable' });
	}
	try {
		const context = createPostActionContext(req);
		const userId = Number(req.user.id);
		const actionId = queue.enqueue('delete', withRepostActionResult(context, () => processDeletePostAction(
			context,
			{ postId, userId },
		)), req.trustPolicy, { postId });
		return res.status(202).json({ success: true, queued: true, action_id: actionId });
	} catch (error) {
		return res.status(error.statusCode || 503).json({ error: error.message });
	}
});

router.delete({
	path: '/admin/:id',
	summary: '管理者による投稿削除',
	auth: 'admin',
}, requireAuth, postWriteLimiter, (req, res) => {
	const postId = safeParsePostId(req.params.id);

	if (!req.user.admin) {
		return res.status(403).json({ error: 'Admin access required' });
	}
	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	const queue = req.app.locals.postActionQueue;
	if (!queue) {
		return res.status(503).json({ error: 'Post action queue is unavailable' });
	}
	try {
		const context = createPostActionContext(req);
		const userId = Number(req.user.id);
		const actionId = queue.enqueue('admin-delete', withRepostActionResult(context, () => processDeletePostAction(
			context,
			{ postId, userId, admin: true },
		)), req.trustPolicy, { postId });

		return res.status(202).json({ success: true, queued: true, action_id: actionId });
	} catch (error) {
		return res.status(error.statusCode || 503).json({ error: error.message });
	}
});

router.get({
	path: '/:id/activity',
	summary: '投稿のアクティビティ情報取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const postId = safeParsePostId(req.params.id);

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const post = await db.getPostById(postId);
		const currentUserId = req.user ? Number(req.user.id) : null;
		if (!post || !(await canViewPost(db, post, currentUserId, null, null, req.user?.visibilityUser || null))) {
			return res.status(404).json({ error: 'Post not found' });
		}

		const isAuthor = Boolean(currentUserId && Number(post.userId) === currentUserId);

		// リポスト数・引用ポスト数・いいね数は件数だけを取得する（一覧の取得件数で数えない）
		const [repostCount, quoteCount, likesCount] = await Promise.all([
			db.getRepostCount(postId),
			typeof db.getQuoteCount === 'function'
				? db.getQuoteCount(postId)
				: db.getQuotesOfPost(postId, 100).then((rows) => rows.length),
			isAuthor ? db.getLikeCount(postId) : Promise.resolve(undefined),
		]);

		const impressionCounts = typeof db.getImpressionCounts === 'function'
			? await db.getImpressionCounts(postId)
			: { view: 0, reaction: 0, detail: 0, raw: 0 };

		res.json({
			success: true,
			is_author: isAuthor,
			counts: {
				reposts: repostCount,
				quotes: quoteCount,
				likes: likesCount,
			},
			impressions: {
				average: averageEngagementCount(
					impressionCounts.view,
					impressionCounts.reaction,
					impressionCounts.detail,
				),
				view: impressionCounts.view,
				reaction: impressionCounts.reaction,
				detail: impressionCounts.detail,
				raw: impressionCounts.raw || 0,
			},
		});
	} catch (err) {
		console.error('[posts] activity error:', err);
		res.status(500).json({ error: 'ポストアクティビティの取得に失敗しました' });
	}
});

router.get({
	path: '/:id/quotes',
	summary: '投稿の引用ポスト一覧取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const postId = safeParsePostId(req.params.id);
	const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
	const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const post = await db.getPostById(postId);
		const currentUserId = req.user ? Number(req.user.id) : null;
		if (!post || !(await canViewPost(db, post, currentUserId, null, null, req.user?.visibilityUser || null))) {
			return res.status(404).json({ error: 'Post not found' });
		}
		// offset は表示可能な引用を基準に数える。ソースをチャンクで辿り、
		// 表示可能なものだけを数えてページを組み立てる。
		const CHUNK_SIZE = 100;
		const MAX_SCAN = 5000;
		const collected = [];
		let skipRemaining = offset;
		let scanned = 0;
		let sourceOffset = 0;
		let sourceDone = false;
		const visibilityContextOut = { context: null };
		while (collected.length < limit && !sourceDone) {
			if (scanned >= MAX_SCAN) break;
			// 必要な表示可能件数だけを取る。余分に取ると捨てる分の
			// シリアライズまで走る。
			const want = Math.min(CHUNK_SIZE, MAX_SCAN - scanned, skipRemaining + limit - collected.length);
			const chunk = await db.getQuotesOfPost(postId, want, sourceOffset, { viewerId: currentUserId });
			const chunkPosts = Array.isArray(chunk) ? chunk : [];
			sourceOffset += chunkPosts.length;
			if (chunkPosts.length < want) sourceDone = true;
			if (chunkPosts.length === 0) break;
			scanned += chunkPosts.length;
			const serialized = await serializePostsBatch(db, chunkPosts, currentUserId, getPublicUrl(req), req.user?.visibilityUser || null, visibilityContextOut.context, { visibilityContextOut, viewerKey: viewerKeyForRequest(req, currentUserId) });
			for (const quote of serialized) {
				if (skipRemaining > 0) {
					skipRemaining -= 1;
					continue;
				}
				collected.push(quote);
				if (collected.length >= limit) break;
			}
		}
		res.json({ quotes: collected });
	} catch (err) {
		console.error('[posts] quotes list error:', err);
		res.status(500).json({ error: '引用ポスト一覧の取得に失敗しました' });
	}
});

router.get({
	path: '/:id/reposts',
	summary: '投稿のリポスト一覧取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const postId = safeParsePostId(req.params.id);
	const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
	const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const post = await db.getPostById(postId);
		const currentUserId = req.user ? Number(req.user.id) : null;
		if (!post || !(await canViewPost(db, post, currentUserId, null, null, req.user?.visibilityUser || null))) {
			return res.status(404).json({ error: 'Post not found' });
		}
		// 鍵アカウント・検索除外・ブロック関係のリポストは、そのリポストを
		// 見られない人へ一覧でも出さない。offset は表示可能な分を基準に数える。
		const CHUNK_SIZE = 100;
		const MAX_SCAN = 5000;
		const collected = [];
		let skipRemaining = offset;
		let scanned = 0;
		let sourceOffset = 0;
		let sourceDone = false;
		while (collected.length < limit && !sourceDone) {
			if (scanned >= MAX_SCAN) break;
			const want = Math.min(CHUNK_SIZE, MAX_SCAN - scanned, skipRemaining + limit - collected.length);
			const chunk = await db.getRepostsOfPost(postId, want, sourceOffset, { viewerId: currentUserId });
			const rows = Array.isArray(chunk) ? chunk : [];
			sourceOffset += rows.length;
			if (rows.length < want) sourceDone = true;
			if (rows.length === 0) break;
			scanned += rows.length;
			const reposterIds = rows.map((row) => Number(row.id ?? row.user_id));
			const [users, blockedIds, snapshot] = await Promise.all([
				db.getUsersByIds(reposterIds),
				currentUserId ? findBlockedTargetIds(db, currentUserId, reposterIds) : new Set(),
				getFollowRelationshipSnapshot(db, currentUserId, reposterIds),
			]);
			const usersById = new Map((users || []).filter(Boolean).map((user) => [Number(user.id), user]));
			for (const row of rows) {
				const reposterId = Number(row.id ?? row.user_id);
				const reposter = usersById.get(reposterId);
				if (!reposter || blockedIds.has(reposterId)) continue;
				if (reposterId !== currentUserId) {
					const mutual = snapshot.followingIds.has(reposterId) && snapshot.followerIds.has(reposterId);
					if (reposter.settings?.lock && !mutual) continue;
					if (reposter.shadow && !snapshot.followingIds.has(reposterId)) continue;
				}
				if (skipRemaining > 0) {
					skipRemaining -= 1;
					continue;
				}
				collected.push(row);
				if (collected.length >= limit) break;
			}
		}
		res.json({ reposts: collected });
	} catch (err) {
		console.error('[posts] reposts list error:', err);
		res.status(500).json({ error: 'リポスト一覧の取得に失敗しました' });
	}
});

router.get({
	path: '/:id/likes',
	summary: '投稿にいいねしたユーザー一覧取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const postId = safeParsePostId(req.params.id);
	const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
	const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const post = await db.getPostById(postId);
		const currentUserId = req.user ? Number(req.user.id) : null;
		if (!post || !(await canViewPost(db, post, currentUserId, null, null, req.user?.visibilityUser || null))) {
			return res.status(404).json({ error: 'Post not found' });
		}
		const isAuthor = Boolean(currentUserId && Number(post.userId) === currentUserId);
		if (!isAuthor) {
			return res.status(403).json({ error: 'いいね一覧の閲覧権限がありません' });
		}
		const likes = await db.getLikesOfPost(postId, limit, offset);
		if (currentUserId && likes.length > 0) {
			const { followerIds } = await getFollowRelationshipSnapshot(
				db,
				currentUserId,
				likes.map((like) => like.id ?? like.user_id),
			);
			for (const like of likes) {
				like.follows_viewer = followerIds.has(Number(like.id ?? like.user_id));
			}
		}
		res.json({ likes });
	} catch (err) {
		console.error('[posts] likes list error:', err);
		res.status(500).json({ error: 'いいね一覧の取得に失敗しました' });
	}
});

router.post({
	path: '/:id/repost',
	summary: '投稿のリポスト実行',
	auth: 'required',
}, requireAuth, postWriteLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const postId = safeParsePostId(req.params.id);
	const userId = req.user.id;

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const knownViewer = req.user?.visibilityUser || null;
		const original = await db.getPostById(postId);
		const visibilityContext = original
			? await createPostVisibilityContext(db, [original], userId, null, knownViewer)
			: null;
		if (!original || !(await canViewPost(db, original, userId, null, visibilityContext, knownViewer))) {
			return res.status(404).json({ error: 'Post not found' });
		}
		const originalAuthor = visibilityContext?.authorsById?.get(
			Number(original.userId ?? original.user_id),
		) || null;
		const repost = await db.repostPost(userId, postId, {
			...original,
			lock: Boolean(original.lock || originalAuthor?.settings?.lock),
		});
		await recordPostImpressions(db, userId, 'reaction', [original]);
		timelineCacheManager.onPostCreated(repost, knownViewer);
		await syncParentPostMetrics(createPostActionContext(req), repost);
		res.status(201).json({
			success: true,
			post: await serializePost(db, repost, userId, 0, getPublicUrl(req), knownViewer, { visibilityContext, viewerKey: viewerKeyForRequest(req, userId) }),
		});
	} catch (err) {
		if (Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 500) {
			return res.status(err.statusCode).json({ error: err.message || 'リポストに失敗しました' });
		}
		console.error('[posts] repost error:', err);
		res.status(500).json({ error: 'リポストに失敗しました' });
	}
});

router.post({
	path: '/:id/pin',
	summary: 'プロフィールの固定投稿ピン留め',
	auth: 'required',
}, requireAuth, postWriteLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const postId = safeParsePostId(req.params.id);
	const userId = req.user.id;

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const result = await runPinUpdateSerialized(String(userId), async () => {
			const post = await db.getPostById(postId);
			if (!post || Number(post.userId ?? post.user_id) !== Number(userId)) {
				throw Object.assign(new Error('Cannot pin a post you do not own'), { statusCode: 400 });
			}
			// 表示中のピンを外し続けると、積み上がった旧ピンも順に現れる。
			// 全て外してから付け直すことで、操作後は表示分だけが残る。
			const visiblePinId = await db.getPinnedPostId(userId);
			const wasVisible = Number(visiblePinId) === postId;
			if ((post.scheduledAt ?? post.scheduled_at) && !wasVisible) {
				throw Object.assign(new Error('予約投稿はピン留めできません'), { statusCode: 400 });
			}
			let currentPinId = visiblePinId;
			const removedPinIds = new Set();
			while (currentPinId != null && !removedPinIds.has(Number(currentPinId))) {
				removedPinIds.add(Number(currentPinId));
				await db.togglePin(userId, Number(currentPinId));
				currentPinId = await db.getPinnedPostId(userId);
			}
			if (wasVisible) return { pinned: false };
			return db.togglePin(userId, postId);
		});
		const pinId = result.pinned ? postId : null;
		res.json({ success: true, pinned: result.pinned, pin_id: pinId });
	} catch (err) {
		if (Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 500) {
			return res.status(err.statusCode).json({ error: err.message || 'ピン留め処理に失敗しました' });
		}
		console.error('[posts] pin error:', err);
		res.status(500).json({ error: 'ピン留め処理に失敗しました' });
	}
});

router.post({
	path: '/:id/dislike',
	summary: '投稿への低評価',
	auth: 'required',
}, requireAuth, postWriteLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const postId = safeParsePostId(req.params.id);
	const userId = req.user.id;

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	try {
		const post = await db.getPostById(postId);
		if (!post || !(await canViewPost(db, post, userId, null, null, req.user?.visibilityUser || null))) {
			return res.status(404).json({ error: 'Post not found' });
		}
		if (typeof db.dislikePost === 'function') {
			const queue = req.app.locals.postActionQueue;
			if (queue) {
				const actionId = queue.enqueue('dislike', async () => {
					await assertAuthenticatedUserAccess(req, db, ['write', 'posts']);
					if (!(await getViewablePostForReaction(db, postId, userId, req.user?.visibilityUser))) return null;
					const result = await db.dislikePost(userId, postId);
					timelineCacheManager.invalidateViewerEntries(userId);
					return result;
				}, req.trustPolicy);
				return res.status(202).json({ success: true, queued: true, action_id: actionId });
			}
			await db.dislikePost(userId, postId);
			timelineCacheManager.invalidateViewerEntries(userId);
		}
		res.json({ success: true, message: '関連性が低いと評価しました' });
	} catch (err) {
		if (err && err.statusCode === 503) {
			return res.status(503).json({ error: err.message });
		}
		console.error('[posts] dislike error:', err);
		res.status(500).json({ error: '処理に失敗しました' });
	}
});

function hasPrivatePostInTree(post) {
	return Boolean(post && (post.private || hasPrivatePostInTree(post.reply_to_post) || hasPrivatePostInTree(post.reposted_post)));
}

const EDIT_COMPLETION_WAIT_MS = 8000;
const POST_EDIT_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function editedPostFields(post) {
	const fields = {
		id: post.id,
		visibility: post.visibility ?? 'public',
		isArticle: post.isArticle === true,
		articleTitle: post.articleTitle ?? null,
		content: post.content,
		view_content: post.view_content ?? post.viewContent,
		tags: post.tags ?? [],
		genres: post.genres ?? [],
		attachments: post.attachments ?? [],
		mask: Boolean(post.mask),
		mask_reason: post.mask_reason ?? post.maskReason ?? null,
		lock: Boolean(post.lock),
		language: post.language ?? null,
	};
	if ((post.reply_to ?? post.replyTo) == null) fields.reply_control = post.reply_control ?? post.replyControl ?? 'everyone';
	return fields;
}

router.put({
	path: '/:id',
	summary: '個別投稿の編集・更新',
	auth: 'required',
}, requireAuth, postWriteLimiter, async (req, res) => {
	const postId = safeParsePostId(req.params.id);
	const userId = req.user.id;

	if (!postId) {
		return res.status(400).json({ error: 'Invalid post id' });
	}

	const { content, attachments, mask, mask_reason, lock, reply_control, replyControl, isArticle, articleTitle } = req.body || {};

	if (typeof content !== 'string' || content.trim().length === 0) {
		return res.status(400).json({ error: 'content is required' });
	}
	try {
		validatePostOptions({ isArticle, articleTitle });
	} catch (error) {
		return res.status(400).json({ error: error.message });
	}

	const normalLimit = config.limits.postContentLength;
	const exceedsNormalLowerBound = exceedsUnclosedAnimateLowerBound(content, normalLimit);
	if ((isArticle === true || exceedsNormalLowerBound) && [...content.trim()].length > ARTICLE_LIMIT) {
		return res.status(400).json({ error: contentLengthError(isArticle === true ? ARTICLE_LIMIT : normalLimit) });
	}
	const expandedContent = expandAbbreviatedTags(content);
	let normalizedContent = expandedContent;
	try {
		normalizedContent = await normalizeMentions(expandedContent, getDbAdapter(req));
	} catch (_) {
		normalizedContent = expandedContent;
	}
	const fitsNormal = !exceedsNormalLowerBound && isWithinRange(countEffectiveCharacters(normalizedContent), normalLimit);
	if (isArticle === true || !fitsNormal) {
		let articleMode = isArticle;
		if (articleMode === undefined) {
			try {
				const post = await getDbAdapter(req).getPostById(postId);
				articleMode = Number(post?.userId ?? post?.user_id) === userId && post.isArticle === true;
			} catch (error) {
				console.error('[posts] edit mode lookup failed:', error.message);
				return res.status(503).json({ error: '投稿を更新できませんでした' });
			}
		}
		const limit = articleMode ? ARTICLE_LIMIT : normalLimit;
		if (!articleMode || [...normalizedContent.trim()].length > ARTICLE_LIMIT) {
			return res.status(400).json({ error: contentLengthError(limit) });
		}
	}
	if (attachments !== undefined) {
		try {
			const attachmentOwnerIds = await resolveAttachmentOwnerIds(getDbAdapter(req), userId);
			validateAttachmentReferences(attachments, attachmentOwnerIds);
		} catch (error) {
			return res.status(400).json({ error: error.message || 'Invalid attachments' });
		}
	}

	const normalizedReplyControl = normalizeReplyControlInput(reply_control ?? replyControl);
	if (normalizedReplyControl === null) {
		return res.status(400).json({ error: '返信制限の指定が正しくありません' });
	}

	const queue = req.app.locals.postActionQueue;
	if (!queue) {
		return res.status(503).json({ error: 'Post action queue is unavailable' });
	}

	let timer;
	let release;
	try {
		const context = createPostActionContext(req);
		const waitForSave = req.body?.wait_for_save === true;
		const candidateId = req.body?.edit_request_id;
		const editRequestId = waitForSave && typeof candidateId === 'string'
			&& candidateId.length === 36 && POST_EDIT_REQUEST_ID.test(candidateId) ? candidateId : null;
		const run = () => processEditPostAction(context, {
			postId,
			userId,
			content: normalizedContent,
			attachments,
			mask,
			mask_reason,
			lock,
			replyControl: normalizedReplyControl,
			isArticle,
			articleTitle,
			fitsNormal,
			editRequestId,
		});
		if (!waitForSave) {
			const actionId = queue.enqueue('edit', run, req.trustPolicy);
			return res.status(202).json({ success: true, queued: true, action_id: actionId });
		}

		res.setHeader('Cache-Control', 'private, no-store');
		const completion = new Promise((resolve) => { release = resolve; });
		const actionId = queue.enqueue('edit', async () => {
			try {
				const post = await run();
				release?.({ post });
				return post;
			} catch (error) {
				release?.({ error });
				throw error;
			}
		}, req.trustPolicy);
		const onClose = () => release?.(null);
		res.once('close', onClose);
		timer = setTimeout(onClose, EDIT_COMPLETION_WAIT_MS);
		timer.unref?.();
		const outcome = await completion;
		res.off('close', onClose);
		if (res.destroyed) return;
		if (!outcome) return res.status(202).json({ success: true, queued: true, action_id: actionId });
		if (outcome.error) {
			const code = outcome.error.statusCode;
			const status = Number.isInteger(code) && code >= 400 && code < 500 ? code : 500;
			return res.status(status).json({ error: '投稿を更新できませんでした' });
		}
		return res.json({ success: true, queued: false, action_id: actionId, post: editedPostFields(outcome.post) });
	} catch (error) {
		const code = error.statusCode;
		return res.status(Number.isInteger(code) && code >= 400 && code <= 599 ? code : 503)
			.json({ error: '投稿を更新できませんでした' });
	} finally {
		clearTimeout(timer);
		release = null;
	}
});

module.exports = router;
