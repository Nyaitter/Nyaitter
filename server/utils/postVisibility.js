'use strict';
const { isUserId, isOrdinaryUserId } = require('./userIds');

const { hasRestrictedVisibility } = require('./postOptions');
const { normalizeBlockList } = require('./blockList');
const { findMutedTargetIds } = require('./muteRelationship');
const { identityIdsOf, findBlockedTargetIds } = require('./blockRelationship');
const { computeAgePenalty, isAgeFeaturesActive } = require('../services/AgeEstimateService');

let cachedConfig = null;
function ageDisplayConfig() {
	if (!cachedConfig) {
		try {
			cachedConfig = require('../config');
		} catch (_) {
			cachedConfig = {};
		}
	}
	return cachedConfig;
}

function ageFeaturesActive() {
	return isAgeFeaturesActive(ageDisplayConfig().autoMod || {});
}

function hasAgeRating(post) {
	return Number(post?.age_rating ?? post?.ageRating ?? 0) > 0;
}

// 年齢制限で非表示になる投稿は、表示経路によらず閲覧不可として扱う。
function isAgeHiddenPost(post, authorId, context) {
	if (!hasAgeRating(post) || !ageFeaturesActive()) return false;
	const viewer = context.viewer
		? {
			id: context.viewer.id,
			ageEstimate: context.viewer.age_estimate ?? context.viewer.ageEstimate,
			ageSource: context.viewer.age_source ?? context.viewer.ageSource,
		}
		: (context.viewerId != null ? { id: context.viewerId } : null);
	return computeAgePenalty({
		rating: Number(post.age_rating ?? post.ageRating ?? 0),
		authorId,
		viewer,
		margin: ageDisplayConfig().ageVerify?.margin,
		unknown: ageDisplayConfig().ageVerify?.unknown,
	}) === 'hide';
}

function getPostAuthorId(post) {
	const value = post?.userId ?? post?.user_id ?? post?.userid;
	const id = Number(value);
	return isUserId(id) ? id : null;
}

function getReplyToPostId(post) {
	const value = post?.replyTo ?? post?.reply_to ?? post?.reply_id;
	const id = Number(value);
	return Number.isInteger(id) && id > 0 ? id : null;
}

function getRepostToPostId(post) {
	const value = post?.repostTo ?? post?.repost_to ?? post?.repost_id;
	const id = Number(value);
	return Number.isInteger(id) && id > 0 ? id : null;
}

function getPostGroupId(post) {
	const groupId = post?.groupId ?? post?.group_id ?? null;
	return typeof groupId === 'string' && groupId.trim() ? groupId.trim() : null;
}

function normalizeUserId(value) {
	if (value == null || value === '') return null;
	const id = Number(value);
	return isUserId(id) ? id : null;
}

function buildAuthorBlockedViewerIds(authorsById, viewerId, viewer = null) {
	const blocked = new Set();
	if (viewerId == null || !(authorsById instanceof Map)) return blocked;
	const viewerIds = identityIdsOf(viewer || { id: viewerId });
	for (const [authorId, author] of authorsById) {
		const authorBlock = normalizeBlockList(author?.block, author?.id);
		if ([...viewerIds].some((id) => authorBlock.includes(id))) {
			blocked.add(Number(authorId));
		}
	}
	return blocked;
}

/**
 * 投稿の非公開状態を返す。
 * 投稿自身の lock または投稿者設定 settings.lock のいずれかが有効なら非公開である。
 */
async function resolveBlockedAuthorIds(db, viewerId, viewer, authorsById, authorIds) {
	const blocked = buildAuthorBlockedViewerIds(authorsById, viewerId, viewer);
	const involvesImposter = identityIdsOf(viewer || { id: viewerId }).size > 1
		|| [...(authorsById?.values() || [])].some((author) => identityIdsOf(author).size > 1);
	if (viewerId == null || !involvesImposter) return blocked;
	try {
		for (const id of await findBlockedTargetIds(db, viewerId, authorIds)) blocked.add(id);
	} catch (_) {}
	return blocked;
}

function isPrivatePost(post, author = null) {
	return Boolean(post?.lock || author?.settings?.lock || hasRestrictedVisibility(post));
}

async function getAuthorsById(db, posts) {
	const values = posts || [];
	const byId = new Map();
	const missingIds = [];

	for (const post of values) {
		const authorId = getPostAuthorId(post);
		if (authorId == null) continue;
		if (post.author && post.author.id != null) {
			byId.set(Number(post.author.id), post.author);
		} else if (!byId.has(authorId)) {
			missingIds.push(authorId);
		}
	}

	if (missingIds.length > 0) {
		const getAuthors = typeof db.getPostAuthorsByIds === 'function'
			? db.getPostAuthorsByIds.bind(db)
			: db.getUsersByIds?.bind(db);
		if (getAuthors) {
			try {
				const authors = (await getAuthors(missingIds)).filter(Boolean);
				for (const author of authors) byId.set(Number(author.id), author);
			} catch (_) {}
		}
		const stillMissing = missingIds.filter((id) => !byId.has(id));
		if (stillMissing.length > 0 && typeof db.getUserById === 'function') {
			const completeAuthors = await Promise.all(stillMissing.map((id) => db.getUserById(id)));
			for (const author of completeAuthors.filter(Boolean)) byId.set(Number(author.id), author);
		}
	}
	return byId;
}

function normalizeFollowRelationshipSnapshot(value) {
	return {
		followingIds: new Set((value?.followingIds ?? value?.following_ids ?? [])
			.map(normalizeUserId)
			.filter((id) => id != null)),
		followerIds: new Set((value?.followerIds ?? value?.follower_ids ?? [])
			.map(normalizeUserId)
			.filter((id) => id != null)),
	};
}

/**
 * 候補投稿者に限定した閲覧者のフォロー関係を取得する。
 * 一括取得に対応するアダプターでは1回のDB操作で完了し、
 * 非対応の場合は個別取得へ後退する。
 */
async function getFollowRelationshipSnapshot(db, viewerId, authorIds) {
	const normalizedViewerId = isOrdinaryUserId(viewerId) ? Number(viewerId) : null;
	const ids = [...new Set((authorIds || [])
		.map(normalizeUserId)
		.filter((id) => id != null && id !== normalizedViewerId))];
	if (normalizedViewerId == null || ids.length === 0) {
		return { followingIds: new Set(), followerIds: new Set() };
	}

	if (typeof db.getFollowRelationshipSnapshot === 'function') {
		try {
			return normalizeFollowRelationshipSnapshot(await db.getFollowRelationshipSnapshot(
				normalizedViewerId,
				ids,
			));
		} catch (error) {
			console.warn('[postVisibility] batch follow relationship fallback:', error.message);
		}
	}

	const followingIds = new Set(
		typeof db.getFollowIds === 'function'
			? (await db.getFollowIds(normalizedViewerId)).map(Number)
			: [],
	);
	const followerIds = new Set();
	if (typeof db.isFollowing === 'function') {
		const reciprocalIds = await Promise.all(ids
			.filter((authorId) => followingIds.has(authorId))
			.map(async (authorId) => (
				await db.isFollowing(authorId, normalizedViewerId) ? authorId : null
			)));
		for (const authorId of reciprocalIds) {
			if (authorId != null) followerIds.add(authorId);
		}
	}
	return { followingIds, followerIds };
}

/**
 * 候補投稿者に対するフォロー関係とミュートをまとめて取得する。
 * 一括取得に対応するアダプターでは1回のDB操作で完了し、
 * 非対応の場合は従来の2取得を並行して行う。
 */
async function getViewerRelationship(db, viewerId, authorIds) {
	const normalizedViewerId = isOrdinaryUserId(viewerId) ? Number(viewerId) : null;
	const ids = [...new Set((authorIds || [])
		.map(normalizeUserId)
		.filter((id) => id != null && id !== normalizedViewerId))];
	if (normalizedViewerId == null || ids.length === 0) {
		return { followingIds: new Set(), followerIds: new Set(), mutedIds: new Set() };
	}
	if (typeof db.getViewerRelationshipSnapshot === 'function') {
		try {
			const snapshot = await db.getViewerRelationshipSnapshot(normalizedViewerId, ids);
			return {
				...normalizeFollowRelationshipSnapshot(snapshot),
				mutedIds: new Set((snapshot?.mutedIds ?? snapshot?.muted_ids ?? [])
					.map(normalizeUserId)
					.filter((id) => id != null)),
				mutedLookupComplete: true,
			};
		} catch (error) {
			console.warn('[postVisibility] batch viewer relationship fallback:', error.message);
		}
	}
	let mutedLookupComplete = true;
	const [followSnapshot, mutedIds] = await Promise.all([
		getFollowRelationshipSnapshot(db, normalizedViewerId, ids),
		findMutedTargetIds(db, normalizedViewerId, ids).catch(() => {
			mutedLookupComplete = false;
			return new Set();
		}),
	]);
	return { ...followSnapshot, mutedIds, mutedLookupComplete };
}

/**
 * ページに含まれる投稿の可視性判定に必要なデータを一括取得する。
 * ブロックは閲覧者と投稿者の正規化済みblock配列だけで判定し、相互フォローは
 * 候補投稿者に限定した関係スナップショットで判定するため、投稿件数に比例した
 * DB/Worker呼び出しを発生させない。
 */
// 所属グループの ID 集合は可視性判定の前提なので、ページ上限で切り捨てない。
async function getAllActiveGroupIds(db, userId) {
	if (typeof db.getUserGroupIds === 'function') {
		const ids = await db.getUserGroupIds(userId, { status: 'active' });
		return new Set((ids || []).map((id) => String(id)));
	}
	const ids = new Set();
	const pageSize = 200;
	for (let offset = 0; ; offset += pageSize) {
		const groups = await db.getUserGroups(userId, { status: 'active', limit: pageSize, offset });
		for (const group of groups || []) ids.add(String(group.id));
		if (!groups || groups.length < pageSize) break;
	}
	return ids;
}

async function loadVisibilityTargets(db, posts, known = new Map()) {
	const targets = new Map(known);
	const byId = new Map(posts.map((post) => [Number(post.id), post]));
	const ids = [...new Set(posts.flatMap((post) => post.visibilityTargets ?? []))];
	const missing = ids.filter((id) => !targets.has(id) && !byId.has(id));
	const fetched = missing.length === 0 ? []
		: typeof db.getPostsByIds === 'function' ? await db.getPostsByIds(missing)
			: await Promise.all(missing.map((id) => db.getPostById(id)));
	for (const post of (fetched || []).filter(Boolean)) byId.set(Number(post.id), post);
	for (const id of ids) if (byId.has(id)) targets.set(id, byId.get(id));
	return targets;
}

async function createPostVisibilityContext(
	db,
	posts,
	viewerId = null,
	authorsById = null,
	knownViewer = null,
) {
	const values = (posts || []).filter(Boolean);
	const normalizedViewerId = isOrdinaryUserId(viewerId) ? Number(viewerId) : null;
	const visibilityTargets = values.some((post) => post.visibilityTargets?.length)
		? await loadVisibilityTargets(db, values)
		: new Map();
	values.push(...[...new Set(values.flatMap((post) => post.visibilityTargets ?? []))]
		.map((id) => visibilityTargets.get(id)).filter(Boolean));
	const authorIds = [...new Set(values
		.map(getPostAuthorId)
		.filter((id) => id != null))];
	// 年齢制限のある投稿では、推定年齢を持つ閲覧者レコードで判定する。
	const needsAgeViewer = normalizedViewerId != null
		&& ageFeaturesActive()
		&& values.some(hasAgeRating);
	const canReuseKnownViewer = normalizedViewerId != null
		&& Number(knownViewer?.id) === normalizedViewerId
		&& Object.prototype.hasOwnProperty.call(knownViewer, 'settings')
		&& Object.prototype.hasOwnProperty.call(knownViewer, 'block')
		&& (!needsAgeViewer || knownViewer.age_estimate !== undefined);

	// 返信先ポストの作者情報を解決
	const replyToPostIds = [...new Set(values
		.map(getReplyToPostId)
		.filter((id) => id != null))];
	const existingPostsById = new Map(values.map((p) => [Number(p.id), p]));
	const missingParentIds = replyToPostIds.filter((id) => !existingPostsById.has(id));

	const hasGroupPosts = values.some((post) => Boolean(getPostGroupId(post)));
	const shouldLoadGroupIds = hasGroupPosts && normalizedViewerId != null
		&& (typeof db.getUserGroupIds === 'function' || typeof db.getUserGroups === 'function');
	const [viewer, viewerRelationship, fetchedParents, activeGroupIds] = await Promise.all([
		canReuseKnownViewer
			? knownViewer
			: normalizedViewerId != null && typeof db.getUserById === 'function'
				? db.getUserById(normalizedViewerId).then((user) => user || knownViewer || null)
				: knownViewer || null,
		getViewerRelationship(db, normalizedViewerId, authorIds),
		missingParentIds.length > 0 && typeof db.getPostsByIds === 'function'
			? db.getPostsByIds(missingParentIds).catch((err) => {
				console.warn('[postVisibility] batch parent posts fallback:', err.message);
				return [];
			})
			: [],
		shouldLoadGroupIds
			? getAllActiveGroupIds(db, normalizedViewerId)
				.catch((err) => {
					console.warn('[postVisibility] group membership fallback:', err.message);
					return new Set();
				})
			: new Set(),
	]);

	// 返信先の著者も直列化で要るため、著者は返信先の取得後にまとめて1回で取る。
	const resolvedAuthorsById = authorsById
		? new Map([...authorsById, ...await getAuthorsById(db, [...visibilityTargets.values()].filter((post) => !authorsById.has(getPostAuthorId(post))))])
		: await getAuthorsById(db, [...values, ...(fetchedParents || [])]);

	const replyToAuthorIdsByReplyId = new Map();
	for (const post of values) {
		if (post?.id) {
			const authorId = getPostAuthorId(post);
			if (authorId != null) replyToAuthorIdsByReplyId.set(Number(post.id), authorId);
		}
	}
	for (const parent of fetchedParents || []) {
		if (parent?.id) {
			const authorId = getPostAuthorId(parent);
			if (authorId != null) replyToAuthorIdsByReplyId.set(Number(parent.id), authorId);
		}
	}

	const authorBlockedViewerIds = await resolveBlockedAuthorIds(
		db, normalizedViewerId, viewer, resolvedAuthorsById, authorIds,
	);
	return {
		viewerId: normalizedViewerId,
		visibilityTargets,
		viewer,
		authorsById: resolvedAuthorsById,
		viewerBlockedIds: new Set(normalizeBlockList(viewer?.block, viewer?.id)),
		viewerMutedIds: viewerRelationship.mutedIds,
		authorBlockedViewerIds,
		followingIds: viewerRelationship.followingIds,
		followerIds: viewerRelationship.followerIds,
		relationshipAuthorIds: new Set(authorIds.filter((id) => id !== normalizedViewerId)),
		replyToAuthorIdsByReplyId,
		activeGroupIds,
		activeGroupIdsLoaded: shouldLoadGroupIds,
	};
}

/**
 * 既存の可視性コンテキストを、追加の投稿者に必要な関係だけ取得して拡張する。
 * 投稿参照の投稿者が探索結果の候補に含まれていない場合も、公開範囲を緩めずに判定できる。
 */
async function extendPostVisibilityContext(
	db,
	visibilityContext,
	posts,
	viewerId = null,
	authorsById = null,
	knownViewer = null,
	{ reuseReplyAuthors = false } = {},
) {
	const normalizedViewerId = isOrdinaryUserId(viewerId) ? Number(viewerId) : null;
	if (!visibilityContext || visibilityContext.viewerId !== normalizedViewerId) {
		return createPostVisibilityContext(db, posts, viewerId, authorsById, knownViewer);
	}

	const values = (posts || []).filter(Boolean);
	const visibilityTargets = values.some((post) => post.visibilityTargets?.length)
		? await loadVisibilityTargets(db, values, visibilityContext.visibilityTargets)
		: visibilityContext.visibilityTargets || new Map();
	values.push(...[...new Set(values.flatMap((post) => post.visibilityTargets ?? []))]
		.map((id) => visibilityTargets.get(id)).filter(Boolean));
	const knownAuthorIds = new Set(
		[...(visibilityContext.authorsById || []).keys()].map(Number),
	);
	// 既知の著者は取り直さない。埋め込み著者を持つ投稿も含め、
	// 未知の著者の投稿だけを著者取得へ渡す。
	const unknownAuthorPosts = values.filter((post) => {
		const authorId = getPostAuthorId(post);
		return authorId != null && !knownAuthorIds.has(authorId);
	});

	const authorIds = [...new Set(values
		.map(getPostAuthorId)
		.filter((id) => id != null))];
	const knownRelationshipAuthorIds = new Set(
		[...(visibilityContext.relationshipAuthorIds || [])]
			.map(normalizeUserId)
			.filter((id) => id != null),
	);
	const missingRelationshipAuthorIds = authorIds.filter((authorId) => (
		authorId !== normalizedViewerId && !knownRelationshipAuthorIds.has(authorId)
	));

	// 返信先ポストの作者情報を解決
	const replyToPostIds = [...new Set(values
		.map(getReplyToPostId)
		.filter((id) => id != null))];
	// 逐次処理で専有する場合だけ、過去の全投稿分のコピーを省く。
	const mergedReplyToAuthorIds = reuseReplyAuthors && visibilityContext.replyToAuthorIdsByReplyId instanceof Map
		? visibilityContext.replyToAuthorIdsByReplyId : new Map(visibilityContext.replyToAuthorIdsByReplyId || []);
	for (const post of values) {
		if (post?.id) {
			const authorId = getPostAuthorId(post);
			if (authorId != null) mergedReplyToAuthorIds.set(Number(post.id), authorId);
		}
	}
	const missingParentIds = replyToPostIds.filter((id) => !mergedReplyToAuthorIds.has(id));

	// 追加の窓に初めてグループ投稿が現れたときだけ所属一覧を取る。
	// 既に取った窓では引き継ぎ、取り直さない。
	const needsGroupIds = values.some((post) => Boolean(getPostGroupId(post)))
		&& normalizedViewerId != null
		&& !visibilityContext.activeGroupIdsLoaded
		&& (typeof db.getUserGroupIds === 'function' || typeof db.getUserGroups === 'function');
	const [additionalRelationships, fetchedParents, fetchedGroupIds] = await Promise.all([
		getViewerRelationship(
			db,
			normalizedViewerId,
			missingRelationshipAuthorIds,
		),
		missingParentIds.length > 0 && typeof db.getPostsByIds === 'function'
			? db.getPostsByIds(missingParentIds).catch((err) => {
				console.warn('[postVisibility] batch parent posts fallback:', err.message);
				return [];
			})
			: [],
		needsGroupIds
			? getAllActiveGroupIds(db, normalizedViewerId).catch((err) => {
				console.warn('[postVisibility] group membership fallback:', err.message);
				return new Set();
			})
			: null,
	]);

	// 返信先の著者も直列化で要るため、著者は返信先の取得後にまとめて1回で取る。
	const resolvedAuthorsById = authorsById
		? new Map([...authorsById, ...await getAuthorsById(db, unknownAuthorPosts.filter((post) => !authorsById.has(getPostAuthorId(post))))])
		: await getAuthorsById(db, [...unknownAuthorPosts, ...(fetchedParents || [])]);
	const mergedAuthorsById = new Map(visibilityContext.authorsById || []);
	for (const [authorId, author] of resolvedAuthorsById) {
		mergedAuthorsById.set(Number(authorId), author);
	}

	for (const authorId of missingRelationshipAuthorIds) knownRelationshipAuthorIds.add(authorId);
	for (const parent of fetchedParents || []) {
		if (parent?.id) {
			const authorId = getPostAuthorId(parent);
			if (authorId != null) mergedReplyToAuthorIds.set(Number(parent.id), authorId);
		}
	}

	let viewer = visibilityContext.viewer || (
		normalizedViewerId != null && Number(knownViewer?.id) === normalizedViewerId
			? knownViewer
			: null
	);
	if (viewer && viewer.age_estimate === undefined
		&& normalizedViewerId != null && ageFeaturesActive() && values.some(hasAgeRating)
		&& typeof db.getUserById === 'function') {
		viewer = await db.getUserById(normalizedViewerId).catch(() => null) || viewer;
	}
	if (normalizedViewerId != null && !viewer) {
		return createPostVisibilityContext(db, posts, viewerId, mergedAuthorsById, knownViewer);
	}
	const authorBlockedViewerIds = await resolveBlockedAuthorIds(
		db, normalizedViewerId, viewer, mergedAuthorsById, authorIds,
	);
	for (const id of visibilityContext.authorBlockedViewerIds || []) authorBlockedViewerIds.add(id);
	return {
		viewerId: normalizedViewerId,
		visibilityTargets,
		viewer,
		authorsById: mergedAuthorsById,
		viewerBlockedIds: new Set(
			visibilityContext.viewerBlockedIds || normalizeBlockList(viewer?.block, viewer?.id),
		),
		viewerMutedIds: new Set([
			...(visibilityContext.viewerMutedIds || []),
			...additionalRelationships.mutedIds,
		]),
		authorBlockedViewerIds,
		followingIds: new Set([
			...(visibilityContext.followingIds || []),
			...additionalRelationships.followingIds,
		]),
		followerIds: new Set([
			...(visibilityContext.followerIds || []),
			...additionalRelationships.followerIds,
		]),
		relationshipAuthorIds: knownRelationshipAuthorIds,
		replyToAuthorIdsByReplyId: mergedReplyToAuthorIds,
		activeGroupIds: fetchedGroupIds || new Set(visibilityContext.activeGroupIds || []),
		activeGroupIdsLoaded: Boolean(visibilityContext.activeGroupIdsLoaded) || needsGroupIds,
	};
}

/**
 * 同じ閲覧者向けに作られた複数の可視性コンテキストを1つにまとめる。
 * 関係・所属は和集合がそのまま等価になり、投稿者から閲覧者へのブロックは
 * 寄せた投稿者一覧から作り直す。所属グループは閲覧者の全件が入った
 * コンテキストが1つでもあれば和集合で全件になる。
 */
function mergePostVisibilityContexts(contexts) {
	const values = (contexts || []).filter(Boolean);
	if (values.length === 0) return null;
	const [first] = values;
	const authorsById = new Map();
	const replyToAuthorIdsByReplyId = new Map();
	const union = (key) => {
		const set = new Set();
		for (const context of values) {
			for (const value of context[key] || []) set.add(value);
		}
		return set;
	};
	for (const context of values) {
		for (const [authorId, author] of context.authorsById || []) {
			authorsById.set(Number(authorId), author);
		}
		for (const [postId, authorId] of context.replyToAuthorIdsByReplyId || []) {
			replyToAuthorIdsByReplyId.set(Number(postId), authorId);
		}
	}
	return {
		viewerId: first.viewerId,
		visibilityTargets: new Map(values.flatMap((context) => [...(context.visibilityTargets || [])])),
		viewer: values.find((context) => context.viewer?.age_estimate !== undefined)?.viewer
			|| values.find((context) => context.viewer)?.viewer || null,
		authorsById,
		viewerBlockedIds: union('viewerBlockedIds'),
		viewerMutedIds: union('viewerMutedIds'),
		authorBlockedViewerIds: buildAuthorBlockedViewerIds(authorsById, first.viewerId),
		followingIds: union('followingIds'),
		followerIds: union('followerIds'),
		relationshipAuthorIds: union('relationshipAuthorIds'),
		replyToAuthorIdsByReplyId,
		activeGroupIds: union('activeGroupIds'),
		activeGroupIdsLoaded: values.some((context) => context.activeGroupIdsLoaded),
	};
}

function hasBlockRelationshipInContext(context, authorId) {
	if (!context || context.viewerId == null || context.viewerId === authorId) return false;
	const authorIdentityIds = identityIdsOf(context.authorsById?.get(authorId) || { id: authorId });
	if (context.viewer && [...identityIdsOf(context.viewer)].some((id) => authorIdentityIds.has(id))) return false;
	if ([...authorIdentityIds].some((id) => context.viewerBlockedIds?.has(id))) return true;
	if (context.authorBlockedViewerIds instanceof Set) {
		return context.authorBlockedViewerIds.has(authorId);
	}
	const author = context.authorsById?.get(authorId) || null;
	const authorBlock = normalizeBlockList(author?.block, author?.id);
	return [...identityIdsOf(context.viewer || { id: context.viewerId })]
		.some((id) => authorBlock.includes(id));
}

function canViewPostWithContext(post, context) {
	if (!canViewPostAudience(post, context)) return false;
	// 参照先の制限は返信・引用にも適用する。
	return (post.visibilityTargets ?? []).every((id) => canViewPostAudience(context.visibilityTargets?.get(id), context));
}

function canViewPostAudience(post, context) {
	if (!post || !context) return false;
	const authorId = getPostAuthorId(post);
	if (authorId == null) return false;
	const author = context.authorsById?.get(authorId) || null;
	const groupId = getPostGroupId(post);
	if (post.scheduledAt ?? post.scheduled_at) return context.viewerId != null && Number(context.viewerId) === Number(authorId);
	if (isAgeHiddenPost(post, authorId, context)) return false;

	const visibility = post.visibility ?? 'public';
	if (visibility !== 'public' && context.viewerId !== authorId) {
		if (context.viewerId == null || !context.followingIds?.has(authorId)) return false;
		if (visibility !== 'followers' && !(visibility === 'mutual' && context.followerIds?.has(authorId))) return false;
	}

	// グループ投稿は投稿者自身を含め、現在も参加状態がactiveのメンバーだけが閲覧できる。
	// 退出後は過去投稿も閲覧できないというグループ境界を最初に適用する。
	if (groupId) {
		if (context.viewerId == null || !context.activeGroupIds?.has(groupId)) return false;
		// グループ参加者への公開範囲はグループの参加状態で決まる。
		// 通常投稿用のlock設定で参加者を除外しない。
		return !hasBlockRelationshipInContext(context, authorId);
	}
	if (hasBlockRelationshipInContext(context, authorId)) return false;
	if (!(post.lock || author?.settings?.lock)) return true;
	if (context.viewerId == null) return false;
	if (context.viewerId === authorId) return true;

	// 返信先ポストがある場合、返信先の作成者は相互フォロー関係でなくても閲覧可能
	const replyToId = getReplyToPostId(post);
	if (replyToId != null) {
		const replyToAuthorId = context.replyToAuthorIdsByReplyId?.get(replyToId)
			?? getPostAuthorId(post.replyToPost ?? post.parent_post ?? post.parentPost);
		if (replyToAuthorId != null && replyToAuthorId === context.viewerId) {
			return true;
		}
	}

	return context.followingIds.has(authorId) && context.followerIds.has(authorId);
}

/**
 * 投稿の閲覧可否を判定する。
 * 非公開投稿は投稿者本人、返信先の投稿者、または投稿者と相互フォローであるログイン済みユーザーだけが閲覧できる。
 * 未許可時は投稿の存在自体を明かさないため false を返す。
 */
async function canViewPost(
	db,
	post,
	viewerId = null,
	author = null,
	visibilityContext = null,
	knownViewer = null,
) {
	if (!post) return false;
	const authorId = getPostAuthorId(post);
	if (authorId == null) return false;
	if (visibilityContext) return canViewPostWithContext(post, visibilityContext);

	const authorsById = author ? new Map([[authorId, author]]) : null;
	const context = await createPostVisibilityContext(
		db,
		[post],
		viewerId,
		authorsById,
		knownViewer,
	);
	return canViewPostWithContext(post, context);
}

/**
 * 表示不許可の投稿を除外する。呼び出し側の入力順を維持する。
 */
async function filterViewablePosts(db, posts, viewerId = null, visibilityContext = null) {
	const values = (posts || []).filter(Boolean);
	const context = visibilityContext || await createPostVisibilityContext(db, values, viewerId);
	return values.filter((post) => canViewPostWithContext(post, context));
}

// NGワードは一覧取得のたびに全投稿へ照合するため、総量に上限を置く。
const MAX_NG_WORDS = 1000;

/**
 * NGワード一覧を正規化する。改行またはカンマ区切りの文字列またはstring[]を受け取り、
 * 空でない小文字のトリム済みワードのSetを返す。上限を超えた分は取り込まない。
 */
function normalizeNgWords(value) {
	if (!value) return new Set();
	const raw = Array.isArray(value) ? value : String(value).split(/[\n,]+/);
	const words = new Set();
	for (const entry of raw) {
		const word = String(entry).trim().toLowerCase();
		if (!word) continue;
		words.add(word);
		if (words.size >= MAX_NG_WORDS) break;
	}
	return words;
}

// ワード数が多いときは、投稿ごとに全ワードを走査せず一括照合する。
// 照合器はワード集合ごとに作り直さないよう、直近の集合だけを保持する。
const NG_WORD_MATCHER_CACHE_LIMIT = 32;
const ngWordMatcherCache = new Map();

function buildNgWordMatcher(words) {
	const next = [new Map()];
	const fail = [0];
	const output = [false];
	for (const word of words) {
		let node = 0;
		for (const char of word) {
			let child = next[node].get(char);
			if (child === undefined) {
				child = next.length;
				next[node].set(char, child);
				next.push(new Map());
				fail.push(0);
				output.push(false);
			}
			node = child;
		}
		output[node] = true;
	}
	const queue = [];
	for (const child of next[0].values()) queue.push(child);
	for (let index = 0; index < queue.length; index += 1) {
		const node = queue[index];
		for (const [char, child] of next[node]) {
			let fallback = fail[node];
			while (fallback && !next[fallback].has(char)) fallback = fail[fallback];
			fail[child] = next[fallback].get(char) || 0;
			output[child] = output[child] || output[fail[child]];
			queue.push(child);
		}
	}
	return (text) => {
		let node = 0;
		for (const char of text) {
			while (node && !next[node].has(char)) node = fail[node];
			node = next[node].get(char) || 0;
			if (output[node]) return true;
		}
		return false;
	};
}

function ngWordMatcher(words) {
	if (words.size <= 16) {
		return (text) => {
			for (const word of words) {
				if (text.includes(word)) return true;
			}
			return false;
		};
	}
	const key = JSON.stringify([...words]);
	let matcher = ngWordMatcherCache.get(key);
	if (matcher) {
		ngWordMatcherCache.delete(key);
		ngWordMatcherCache.set(key, matcher);
		return matcher;
	}
	matcher = buildNgWordMatcher(words);
	ngWordMatcherCache.set(key, matcher);
	while (ngWordMatcherCache.size > NG_WORD_MATCHER_CACHE_LIMIT) {
		ngWordMatcherCache.delete(ngWordMatcherCache.keys().next().value);
	}
	return matcher;
}

// キャッシュキーにワード一覧そのものを載せないための短い識別子。
function ngWordsCacheKey(words) {
	if (!words || words.size === 0) return '';
	return require('crypto').createHash('sha256')
		.update(JSON.stringify([...words].sort()))
		.digest('hex');
}

/**
 * ポストの検索対象テキストを返す。
 */
function getPostSearchText(post) {
	const parts = [
		post?.view_content ?? post?.viewContent ?? '',
		post?.content ?? '',
	].filter(Boolean);
	return parts.join(' ').toLowerCase();
}

/**
 * 検索除外ユーザーの投稿を発見可能な一覧へ載せるか判定する。
 * ngWords が指定されている場合は、ポストのテキスト内にNGワードが含まれていれば除外する。
 */
async function filterDiscoverablePosts(db, posts, viewerId = null, visibilityContext = null, { ngWords = null, includeJoinedGroups = false, prefetchedPosts = null } = {}) {
	const values = (posts || []).filter(Boolean);
	const context = visibilityContext || await createPostVisibilityContext(db, values, viewerId);
	for (const key of ['relationshipAuthorIds', 'followingIds', 'followerIds', 'viewerMutedIds']) {
		const ids = context[key];
		if (!(ids instanceof Set)) context[key] = new Set(Array.isArray(ids) ? ids : []);
	}
	if (!(context.authorsById instanceof Map)) context.authorsById = new Map();
	const activeNgWords = ngWords instanceof Set ? ngWords : normalizeNgWords(ngWords);
	const matchesNgWord = activeNgWords.size > 0 ? ngWordMatcher(activeNgWords) : null;
	const isExcludedAuthor = (author, authorId, additionalFollowingIds) => {
		if (!author?.shadow) return false;
		if (context.viewerId == null) return true;
		return context.viewerId !== authorId && !context.followingIds.has(authorId) && !additionalFollowingIds?.has(authorId);
	};
	// リポスト・引用は、元投稿の著者が検索除外なら同じ規則で一覧から外す。
	// 元投稿を確認できない場合は判定できないため、リポスト・引用は載せない。
	let repostData = null;
	let repostCheckAvailable = false;
	const repostTargetIds = [...new Set(values.map((post) => getRepostToPostId(post)).filter((id) => id != null))];
	if (repostTargetIds.length > 0 && typeof db?.getPostsByIds === 'function') {
		repostCheckAvailable = true;
		try {
			const byId = new Map(values.map((post) => [Number(post.id), post]));
			if (prefetchedPosts instanceof Map) {
				for (const id of repostTargetIds) {
					if (!byId.has(id) && prefetchedPosts.has(id)) byId.set(id, prefetchedPosts.get(id));
				}
			}
			const missingIds = repostTargetIds.filter((id) => !byId.has(id));
			const fetched = missingIds.length > 0 ? await db.getPostsByIds(missingIds) : [];
			for (const post of fetched || []) byId.set(Number(post.id), post);
			const originals = repostTargetIds.map((id) => byId.get(id)).filter(Boolean);
			if (originals.length > 0) {
				// 取得済みの元投稿は呼び出し側へ渡し、直列化での再取得を省く。
				if (prefetchedPosts instanceof Map) {
					for (const original of originals) prefetchedPosts.set(Number(original.id), original);
				}
				const originalAuthors = await getAuthorsById(db, originals);
				const originalAuthorIds = [...new Set(originals
					.map((post) => getPostAuthorId(post))
					.filter((id) => id != null))];
				const uncheckedAuthorIds = originalAuthorIds.filter((id) => !context.relationshipAuthorIds.has(id));
				const snapshot = await getViewerRelationship(db, context.viewerId, uncheckedAuthorIds);
				repostData = { byId, originalAuthors, originalAuthorIds, snapshot };
			}
		} catch (err) {
			console.warn('[postVisibility] repost original lookup failed:', err?.message || err);
			// 取得自体が失敗した場合は判定材料が無いため、従来どおり通す
			// （取得できたが元投稿が無い場合は下で除外する）。
			repostCheckAvailable = false;
		}
	}
	const discoverable = values.filter((post) => {
		// allでは現在の参加者だけにグループ投稿を公開する。
		if (getPostGroupId(post) && !includeJoinedGroups) return false;
		if ((getPostGroupId(post) || hasRestrictedVisibility(post)) && !canViewPostWithContext(post, context)) return false;
		const authorId = getPostAuthorId(post);
		// ミュートした相手の投稿は発見系の一覧に出さない。詳細を直接開いた場合は見える。
		if (authorId != null && context.viewerMutedIds.has(authorId)) return false;
		const author = context.authorsById.get(authorId) || null;
		if (isExcludedAuthor(author, authorId)) return false;
		const repostTargetId = getRepostToPostId(post);
		if (repostTargetId != null && repostCheckAvailable) {
			const original = repostData?.byId.get(repostTargetId);
			if (!original) return false;
			const originalAuthor = repostData.originalAuthors.get(getPostAuthorId(original));
			// 元投稿はあるのに著者を解決できない場合も、判定不能として載せない。
			if (!originalAuthor) return false;
			const originalAuthorId = Number(originalAuthor.id);
			if (context.viewerMutedIds.has(originalAuthorId) || repostData.snapshot.mutedIds.has(originalAuthorId)) return false;
			if (isExcludedAuthor(originalAuthor, originalAuthorId, repostData.snapshot.followingIds)) return false;
		}
		if (matchesNgWord && matchesNgWord(getPostSearchText(post))) return false;
		return true;
	});
	// 元著者の追加情報は候補投稿の判定後に反映する。
	if (repostData && repostData.snapshot.mutedLookupComplete !== false) {
		const { originalAuthors, originalAuthorIds, snapshot } = repostData;
		for (const id of originalAuthorIds) context.relationshipAuthorIds.add(id);
		for (const id of snapshot.followingIds) context.followingIds.add(id);
		for (const id of snapshot.followerIds) context.followerIds.add(id);
		for (const id of snapshot.mutedIds) context.viewerMutedIds.add(id);
		for (const [id, author] of originalAuthors) {
			if (!context.authorsById.has(id)) context.authorsById.set(id, author);
		}
	}
	return discoverable;
}

module.exports = {
	canViewPost,
	canViewPostWithContext,
	filterViewablePosts,
	filterDiscoverablePosts,
	normalizeNgWords,
	ngWordsCacheKey,
	MAX_NG_WORDS,
	createPostVisibilityContext,
	extendPostVisibilityContext,
	mergePostVisibilityContexts,
	getFollowRelationshipSnapshot,
	getViewerRelationship,
	getPostAuthorId,
	getReplyToPostId,
	getRepostToPostId,
	getPostGroupId,
	getAuthorsById,
	isPrivatePost,
};
