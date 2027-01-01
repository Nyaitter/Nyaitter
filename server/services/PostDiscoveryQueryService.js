const {
	createPostVisibilityContext,
	extendPostVisibilityContext,
	filterDiscoverablePosts,
	filterViewablePosts,
} = require('../utils/postVisibility');
const {
	encodePostCursor,
	decodePostCursor,
} = require('../utils/postCursor');
const { recommendationIdentity } = require('../utils/recommendationValue');
const { encodeOpaqueCursor, decodeOpaqueCursor } = require('../utils/signedCursor');

const RESUME_CURSOR_PREFIX = 'pres1.';

function normalizePostIds(ids) {
	return [...new Set((ids || []).map(Number).filter(Number.isInteger))];
}

const MAX_CHUNK_ATTEMPTS = 20;

/**
 * 検索・タイムライン・おすすめ等の「発見可能な投稿一覧」を取得する。
 *
 * DBアダプターは投稿候補の並び順だけを返す。閲覧者依存の可視性
 * は、この共通層で一貫して適用する。
 * `offset` は可視な投稿に対するオフセットなので、非表示候補や
 * 表示可能ポストが0件のチャンクをまたいで必要件数に達するまでアダプターへ追加問い合わせを行う。
 * `keyset` が真のときは、候補取得元が返すカーソルで次の塊へ進む。
 */
async function getDiscoverablePostPage({
	db,
	viewerId = null,
	knownViewer = null,
	limit = 30,
	offset = 0,
	beforeId = null,
	cursor = null,
	ngWords = null,
	includeJoinedGroups = false,
	order = 'latest',
	candidateSlack = null,
	fetchCandidatePage,
	keyset = false,
	maxChunks = MAX_CHUNK_ATTEMPTS,
	groupRecommendations = false,
	existingRecommendationIds = null,
}) {
	if (typeof fetchCandidatePage !== 'function') {
		throw new Error('fetchCandidatePage is required');
	}

	const normalizedLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
	const resumeState = typeof cursor === 'string' ? decodeOpaqueCursor(RESUME_CURSOR_PREFIX, cursor.trim()) : null;
	const decodedCursor = resumeState
		? {
			createdAt: resumeState.c,
			id: Number(resumeState.i),
			...(Number.isInteger(resumeState.p) ? { position: resumeState.p } : {}),
		}
		: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
	if (decodedCursor && (!Number.isInteger(decodedCursor.id) || decodedCursor.id <= 0
		|| Number.isNaN(new Date(decodedCursor.createdAt).getTime()))) {
		return { ids: [], posts: [], post_tiers: {}, visibilityContext: null, has_more: false, use_offset_pagination: false, next_cursor: null };
	}
	const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
		? Number(beforeId)
		: null;
	const normalizedOffset = (normalizedBeforeId == null && !decodedCursor) ? Math.max(Number(offset) || 0, 0) : 0;
	// 候補は表示件数に余裕分と番兵を足した分だけ取得し、非公開・ブロック等で
	// 足りない場合だけ次のチャンクを追加取得する。余裕分が指定されない経路と
	// 深いオフセットでは、チャンク上限の中で届くよう従来の2倍を保つ。
	let candidateLimit = candidateSlack != null && normalizedOffset <= normalizedLimit * 4
		? Math.min(100, normalizedLimit + 1 + Math.max(0, Number(candidateSlack) || 0))
		: Math.min(100, normalizedLimit * 2 + 1);
	// おすすめは要求する件数から採点窓の広さが決まるため、窓を広げると
	// 採点対象そのものが変わる。余裕分が指定される経路（タイムライン・検索）は
	// 候補が作成日時の固定順で返るため、窓を広げても先頭からの延長にしかならず、
	// 返す順序は変わらない。表示に落ちる分が多いチャンクの後だけ窓を広げる。
	const allowChunkGrowth = candidateSlack != null;
	let growNextChunk = false;
	let candidateOffset = 0;
	let candidateBeforeId = decodedCursor ? null : normalizedBeforeId;
	let candidateCursor = decodedCursor;
	let visibleOffset = 0;
	const collectedPosts = [];
	const accepted = groupRecommendations ? new Set(existingRecommendationIds) : null;
	const postTiers = {};
	// 可視性判定で取得済みの元投稿は、直列化での再取得を省くため返す。
	const prefetchedPosts = new Map();
	let hasMore = false;
	let requiresOffsetPagination = false;
	let visibilityContext = null;
	let chunkAttempts = 0;
	let lastCandidatePost = null;
	let lastChunkHasMore = false;

	while (chunkAttempts < maxChunks) {
		chunkAttempts += 1;
		if (growNextChunk) {
			candidateLimit = Math.min(100, candidateLimit * 2);
			growNextChunk = false;
		}
		const candidatePage = await fetchCandidatePage({
			limit: candidateLimit,
			offset: candidateOffset,
			beforeId: candidateBeforeId,
			cursor: candidateCursor ? encodePostCursor(candidateCursor) : null,
			cursorCreatedAt: candidateCursor?.createdAt || null,
			cursorId: candidateCursor?.id || null,
		});
		const candidateIds = normalizePostIds(candidatePage?.ids);
		lastChunkHasMore = Boolean(candidatePage?.has_more);
		if (candidatePage?.tiers && typeof candidatePage.tiers === 'object') {
			for (const [id, tier] of Object.entries(candidatePage.tiers)) {
				if (Number.isInteger(Number(tier))) postTiers[Number(id)] = Number(tier);
			}
		}
		requiresOffsetPagination ||= candidatePage?.use_offset_pagination === true;
		const reportedNextOffset = Number(candidatePage?.next_offset);
		const nextCandidateOffset =
			Number.isInteger(reportedNextOffset) && reportedNextOffset > candidateOffset
				? reportedNextOffset
				: candidateOffset + (candidateIds.length > 0 ? candidateIds.length : candidateLimit);

		// PostgreSQL can resume from the exact end of the raw recommendation window.
		// This is not the last displayed post or its public pagination cursor. Preserve
		// the visible offset and all visibility/dedup checks; skip only repeated DB scans.
		// beforeId may not follow timestamp order, so never drop that constraint.
		const windowKey = groupRecommendations && normalizedBeforeId == null && candidatePage?.next_window_key;
		const exactWindow = windowKey && Number.isSafeInteger(windowKey.id) && windowKey.id > 0
			&& typeof windowKey.createdAt === 'string' ? windowKey : null;
		if (candidateIds.length === 0) {
			if (allowChunkGrowth) growNextChunk = true;
			if (!candidatePage?.has_more) break;
			if (exactWindow) {
				candidateCursor = exactWindow;
				continue;
			}
			if (keyset) {
				const adapterCursor = typeof candidatePage?.next_cursor === 'string'
					? decodePostCursor(candidatePage.next_cursor)
					: null;
				if (!adapterCursor) break;
				candidateCursor = adapterCursor;
				continue;
			}
			if (candidateCursor) {
				const nextCursor = typeof candidatePage?.next_cursor === 'string'
					? decodePostCursor(candidatePage.next_cursor)
					: null;
				if (!nextCursor) break;
				candidateCursor = nextCursor;
				continue;
			}
			if (candidateBeforeId != null) {
				const nextCursor = Number(candidatePage?.next_cursor);
				if (Number.isInteger(nextCursor) && nextCursor > 0 && nextCursor < candidateBeforeId) {
					candidateBeforeId = nextCursor;
					continue;
				}
				break;
			}
			if (nextCandidateOffset <= candidateOffset) break;
			candidateOffset = nextCandidateOffset;
			continue;
		}

		let orderedPosts;
		if (Array.isArray(candidatePage?.posts) && candidatePage.posts.length > 0) {
			const candidatePostsMap = new Map(candidatePage.posts.map((p) => [Number(p.id), p]));
			orderedPosts = candidateIds.map((id) => candidatePostsMap.get(id)).filter(Boolean);
		} else {
			const postsById = new Map(
				(await db.getPostsByIds(candidateIds)).filter(Boolean).map((post) => [
					Number(post.id),
					post,
				]),
			);
			orderedPosts = candidateIds
				.map((id) => postsById.get(id))
				.filter(Boolean);
		}
		if (orderedPosts.length > 0) {
			lastCandidatePost = orderedPosts[orderedPosts.length - 1];
		}

		// 2チャンク目以降は既存のコンテキストを拡張する。
		// 所属グループ一覧は閲覧者単位の不変量のため、拡張では取り直さない。
		// 追加の窓に初めてグループ投稿が現れたときだけ、拡張側で一度だけ取る。
		visibilityContext = visibilityContext
			? await extendPostVisibilityContext(db, visibilityContext, orderedPosts, viewerId, null, knownViewer)
			: await createPostVisibilityContext(db, orderedPosts, viewerId, null, knownViewer);
		const candidateVisibilityContext = visibilityContext;

		const viewablePosts = await filterViewablePosts(
			db,
			orderedPosts,
			viewerId,
			candidateVisibilityContext,
		);
		const discoverablePosts = await filterDiscoverablePosts(
			db,
			viewablePosts,
			viewerId,
			candidateVisibilityContext,
			{ ngWords, includeJoinedGroups, prefetchedPosts },
		);

		const collectedBeforeChunk = collectedPosts.length;
		for (const post of discoverablePosts) {
			if (accepted) {
				const source = recommendationIdentity(post);
				if (accepted.has(source)) continue;
				accepted.add(source);
			}
			if (visibleOffset < normalizedOffset) {
				visibleOffset += 1;
				continue;
			}
			collectedPosts.push(post);
			if (collectedPosts.length > normalizedLimit) break;
		}

		if (collectedPosts.length > normalizedLimit) {
			hasMore = true;
			break;
		}

		// チャンク内に表示できるポストがなくなった場合、has_moreがあれば次チャンクから取得を継続
		if (!candidatePage?.has_more) break;

		// 表示に落ちる分が多いチャンクの後は、次の窓を広げて往復を減らす。
		// 収穫が候補の半分に満たないか、集めた件数が増えなかった場合だけ広げる。
		if (allowChunkGrowth
			&& (discoverablePosts.length * 2 < candidateIds.length
				|| collectedPosts.length === collectedBeforeChunk)) {
			growNextChunk = true;
		}

		if (exactWindow) {
			candidateCursor = exactWindow;
		} else if (keyset) {
			const adapterCursor = typeof candidatePage?.next_cursor === 'string'
				? decodePostCursor(candidatePage.next_cursor)
				: null;
			if (!adapterCursor) break;
			candidateCursor = adapterCursor;
		} else if (candidateCursor) {
			const nextCursor = typeof candidatePage?.next_cursor === 'string'
				? decodePostCursor(candidatePage.next_cursor)
				: null;
			if (!nextCursor) break;
			candidateCursor = nextCursor;
		} else if (candidateBeforeId != null) {
			const nextCursor = Number(candidatePage?.next_cursor) || candidateIds[candidateIds.length - 1];
			if (!nextCursor || nextCursor >= candidateBeforeId) break;
			candidateBeforeId = nextCursor;
		} else {
			if (nextCandidateOffset <= candidateOffset) break;
			candidateOffset = nextCandidateOffset;
		}
	}

	const posts = collectedPosts.slice(0, normalizedLimit);
	const ids = posts.map((post) => Number(post.id));
	const lastPost = posts.length > 0 ? posts[posts.length - 1] : null;
	const lastTier = lastPost ? postTiers[Number(lastPost.id)] : null;
	// チャンク反復の上限で打ち切った場合も、候補側に続きが残っていれば
	// 終端と偽らない。走査済み候補の末尾まで表示分は全て返却済みなので、
	// 再開位置は最後に走査した候補に置ける。
	const hitChunkCap = chunkAttempts >= maxChunks
		&& lastChunkHasMore
		&& !hasMore
		&& collectedPosts.length <= normalizedLimit;
	// カーソルで再開できる経路でのみ、打ち切りを継続ありとして返す。
	const canResumeAfterCap = hitChunkCap && !requiresOffsetPagination && order === 'latest';
	const effectiveHasMore = hasMore || collectedPosts.length > normalizedLimit || canResumeAfterCap;
	let resumeCursor = null;
	if (canResumeAfterCap) {
		const resumePost = lastCandidatePost
			|| (candidateCursor ? { id: candidateCursor.id, created_at: candidateCursor.createdAt } : null);
		if (resumePost) {
			const candidateTier = lastCandidatePost ? postTiers[Number(lastCandidatePost.id)] : candidateCursor?.position;
			resumeCursor = encodeOpaqueCursor(RESUME_CURSOR_PREFIX, {
				c: new Date(resumePost.createdAt ?? resumePost.created_at).toISOString(),
				i: Number(resumePost.id),
				...(Number.isInteger(candidateTier) ? { p: candidateTier } : {}),
			});
		}
	}
	const nextCursor = !requiresOffsetPagination && order === 'latest' && effectiveHasMore
		? (resumeCursor || (lastPost
			? (encodePostCursor(lastPost, Number.isInteger(lastTier) ? lastTier : null) || ids[ids.length - 1])
			: null))
		: null;
	return {
		ids,
		posts,
		post_tiers: postTiers,
		visibilityContext,
		prefetchedPosts,
		has_more: effectiveHasMore,
		use_offset_pagination: requiresOffsetPagination,
		next_cursor: nextCursor,
	};
}

module.exports = {
	getDiscoverablePostPage,
	RESUME_CURSOR_PREFIX,
};
