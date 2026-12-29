'use strict';

const { buildAffinityProfile, scoreRecommendedPosts } = require('../utils/recommendation');
const { isAgeFeaturesActive } = require('./AgeEstimateService');
const appConfig = require('../config');
const { normalizeBlockList } = require('../utils/blockList');

const DEFAULT_LIMIT = 3;
const MAX_CANDIDATE_POSTS = 8;
const RECOMMENDED_POSTS_PER_USER = 3;
const MUTUAL_FOLLOW_BONUS = 12;

function emptyProfile() {
	return {
		affinities: [],
		follows: [],
		extendedFollows: [],
		reacted: [],
		dislikedPostIds: [],
		dislikedAuthors: [],
		dislikedAuthorCounts: {},
		negativeTagCounts: {},
		blockedAuthors: [],
	};
}

function normalizeIds(values) {
	return new Set((Array.isArray(values) ? values : [])
		.map(Number)
		.filter((id) => Number.isSafeInteger(id) && id > 0));
}

async function fetchRecentScoringPosts(db, limit) {
	if (typeof db.getRecentPostScoringRows === 'function') return db.getRecentPostScoringRows(limit);
	return db.getRecentPosts(limit);
}

async function getFallbackUsers(db, limit) {
	if (typeof db.getRecommendedUsers !== 'function') return [];
	const users = await db.getRecommendedUsers(limit, null);
	return (Array.isArray(users) ? users : [])
		.filter((user) => user && !user.shadow && !user.freeze && user.auth_provider !== 'imposter')
		.slice(0, limit);
}

async function getRecommendedUsers(db, viewerId, limit = DEFAULT_LIMIT) {
	const normalizedLimit = Math.max(1, Math.min(Number(limit) || DEFAULT_LIMIT, 10));
	const parsedViewerId = Number(viewerId);
	if (!Number.isSafeInteger(parsedViewerId) || parsedViewerId <= 0) {
		return getFallbackUsers(db, normalizedLimit);
	}

	// 拡張フォローの判定は候補の著者についてだけ行う。候補は直近の
	// 投稿の著者に限られるため、先にそちらを引いてから渡す。
	const recentPosts = await fetchRecentScoringPosts(db, 100);
	const candidateAuthorIds = [...new Set((recentPosts || [])
		.map((post) => Number(post?.userId ?? post?.user_id))
		.filter((id) => Number.isSafeInteger(id) && id > 0))];
	const profile = await db.getUserRecommendationProfile(parsedViewerId, {
		extendedCandidateIds: candidateAuthorIds,
	}).catch(() => emptyProfile());
	const following = normalizeIds(profile.follows);
	// 「興味なし」は2回以上で初めて著者ごと除外し、1回は採点側のペナルティに留める。
	// 回数情報が無い旧プロファイルでは従来どおり著者リストを除外に使う。
	const dislikedAuthorCounts = profile.dislikedAuthorCounts || null;
	// アダプタにより Map の場合とプレーンオブジェクトの場合があるため両対応にする。
	// 空の回数情報は「情報なし」として扱い、著者リスト側の従来動作へ落とす。
	const rawCountEntries = dislikedAuthorCounts instanceof Map
		? [...dislikedAuthorCounts.entries()]
		: (dislikedAuthorCounts ? Object.entries(dislikedAuthorCounts) : null);
	const dislikedCountEntries = rawCountEntries && rawCountEntries.length > 0 ? rawCountEntries : null;
	const dislikedAuthors = dislikedCountEntries
		? new Set(dislikedCountEntries.filter(([, count]) => Number(count) >= 2).map(([id]) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0))
		: normalizeIds(profile.dislikedAuthors);
	const negativeTagCounts = profile.negativeTagCounts || {};
	const viewerBlocks = normalizeIds([...(profile.blockedAuthors || []), ...(profile.mutedAuthors || [])]);

	const postsByAuthor = new Map();
	for (const post of recentPosts || []) {
		const authorId = Number(post?.userId ?? post?.user_id);
		if (!Number.isSafeInteger(authorId) || authorId <= 0) continue;
		if (authorId === parsedViewerId || following.has(authorId) || dislikedAuthors.has(authorId) || viewerBlocks.has(authorId)) continue;
		if (!postsByAuthor.has(authorId)) postsByAuthor.set(authorId, []);
		postsByAuthor.get(authorId).push(post);
	}
	if (postsByAuthor.size === 0) return [];

	const candidateIds = [...postsByAuthor.keys()];
	const [users, snapshot, viewerUser] = await Promise.all([
		db.getUsersByIds(candidateIds),
		db.getFollowRelationshipSnapshot(parsedViewerId, candidateIds)
			.catch(() => ({ followingIds: [], followerIds: [] })),
		isAgeFeaturesActive(appConfig.autoMod) && typeof db.getUserById === 'function'
			? db.getUserById(parsedViewerId).catch(err => {
				console.warn('[recommendations] viewer age lookup failed:', err?.message || err);
				return null;
			})
			: null,
	]);
	const usersById = new Map((users || []).map((user) => [Number(user.id), user]));
	const candidates = [];
	for (const [authorId, posts] of postsByAuthor.entries()) {
		const user = usersById.get(authorId);
		if (!user || user.shadow || user.freeze || user.auth_provider === 'imposter') continue;
		if (normalizeBlockList(user.block, user.id).includes(parsedViewerId)) continue;
		candidates.push({ user, posts: posts.slice(0, MAX_CANDIDATE_POSTS) });
	}
	if (candidates.length === 0) return [];

	const allowedIds = new Set(candidates.map(candidate => Number(candidate.user.id)));
	const snapshotFollowing = normalizeIds(snapshot?.followingIds?.filter(id => allowedIds.has(Number(id))));
	for (const id of snapshotFollowing) following.add(id);
	const mutualFollowers = normalizeIds(snapshot?.followerIds);
	const visibleCandidates = candidates.filter((candidate) => !following.has(Number(candidate.user.id)));
	if (visibleCandidates.length === 0) return [];
	const keywordProfile = buildAffinityProfile(profile.affinities, { limit: 25 });
	const viewerAgeEstimate = viewerUser?.age_estimate != null ? Number(viewerUser.age_estimate) : null;
	const authorAgeEstimates = new Map();
	if (viewerAgeEstimate != null) {
		for (const [authorId, user] of usersById.entries()) {
			if (user?.age_estimate != null) authorAgeEstimates.set(authorId, Number(user.age_estimate));
		}
	}
	const scoringOptions = {
		viewerId: parsedViewerId,
		keywordProfile,
		directFollows: following,
		extendedFollows: normalizeIds(profile.extendedFollows),
		reactedPostIds: normalizeIds(profile.reacted),
		dislikedPostIds: normalizeIds(profile.dislikedPostIds),
		dislikedAuthors,
		dislikedAuthorCounts: dislikedAuthorCounts || {},
		negativeTagCounts,
		blockedAuthors: viewerBlocks,
		viewerAgeEstimate,
		authorAgeEstimates,
		limit: RECOMMENDED_POSTS_PER_USER,
	};

	const ranked = visibleCandidates.map((candidate) => {
		const scoredPosts = scoreRecommendedPosts(candidate.posts, scoringOptions);
		const postScore = scoredPosts.reduce((total, item) => total + item.score, 0);
		const mutualBonus = mutualFollowers.has(Number(candidate.user.id)) ? MUTUAL_FOLLOW_BONUS : 0;
		const latestPostAt = Math.max(0, ...candidate.posts.map((post) => new Date(post.createdAt || post.created_at || 0).getTime() || 0));
		return { user: candidate.user, score: postScore + mutualBonus, latestPostAt };
	});

	ranked.sort((a, b) => b.score - a.score
		|| b.latestPostAt - a.latestPostAt
		|| Number(b.user.id) - Number(a.user.id));

	return ranked.slice(0, normalizedLimit).map((item) => item.user);
}

async function buildMemberRanker(db, viewerId, memberIds) {
	const parsedViewerId = Number(viewerId);
	const ids = [...new Set((Array.isArray(memberIds) ? memberIds : [])
		.map(Number)
		.filter((id) => Number.isSafeInteger(id) && id > 0 && id !== parsedViewerId))];
	if (ids.length === 0) return () => [];
	if (!Number.isSafeInteger(parsedViewerId) || parsedViewerId <= 0) {
		return (targets, limit = 3) => [...new Set((Array.isArray(targets) ? targets : [])
			.map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0 && id !== parsedViewerId))]
			.slice(0, Math.max(1, Math.min(Number(limit) || 3, 10)));
	}
	if (ids.length === 1) {
		const [id] = ids;
		return (targets) => Array.isArray(targets) && targets.some((target) => Number(target) === id) ? [id] : [];
	}

	const [profile, recentPosts, snapshot] = await Promise.all([
		db.getUserRecommendationProfile(parsedViewerId, { extendedCandidateIds: ids }).catch(() => emptyProfile()),
		fetchRecentScoringPosts(db, 100).catch(() => []),
		db.getFollowRelationshipSnapshot(parsedViewerId, ids)
			.catch(() => ({ followingIds: [], followerIds: [] })),
	]);
	const following = normalizeIds(profile.follows);
	const dislikedAuthors = normalizeIds(profile.dislikedAuthors);
	const viewerBlocks = normalizeIds([...(profile.blockedAuthors || []), ...(profile.mutedAuthors || [])]);
	const postsByAuthor = new Map();
	const idSet = new Set(ids);
	for (const post of recentPosts || []) {
		const authorId = Number(post?.userId ?? post?.user_id);
		if (!idSet.has(authorId)) continue;
		if (!postsByAuthor.has(authorId)) postsByAuthor.set(authorId, []);
		postsByAuthor.get(authorId).push(post);
	}
	const mutualFollowers = normalizeIds(snapshot?.followerIds);
	const keywordProfile = buildAffinityProfile(profile.affinities, { limit: 25 });
	const scoringOptions = {
		viewerId: parsedViewerId,
		keywordProfile,
		directFollows: following,
		extendedFollows: normalizeIds(profile.extendedFollows),
		reactedPostIds: normalizeIds(profile.reacted),
		dislikedPostIds: normalizeIds(profile.dislikedPostIds),
		dislikedAuthors,
		dislikedAuthorCounts: profile.dislikedAuthorCounts || {},
		negativeTagCounts: profile.negativeTagCounts || {},
		blockedAuthors: viewerBlocks,
		limit: RECOMMENDED_POSTS_PER_USER,
	};
	const scored = new Map(ids.map((id) => {
		const posts = (postsByAuthor.get(id) || []).slice(0, MAX_CANDIDATE_POSTS);
		const postScore = scoreRecommendedPosts(posts, scoringOptions)
			.reduce((total, item) => total + item.score, 0);
		const mutualBonus = mutualFollowers.has(id) ? MUTUAL_FOLLOW_BONUS : 0;
		const latestPostAt = Math.max(0, ...posts.map((post) => new Date(post.createdAt || post.created_at || 0).getTime() || 0));
		return [id, { score: postScore + mutualBonus, latestPostAt }];
	}));
	return (targets, limit = 3) => {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 3, 10));
		const candidates = [...new Set((Array.isArray(targets) ? targets : [])
			.map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0 && id !== parsedViewerId && scored.has(id)))];
		candidates.sort((a, b) => {
			const left = scored.get(a);
			const right = scored.get(b);
			return right.score - left.score
				|| right.latestPostAt - left.latestPostAt
				|| Number(b) - Number(a);
		});
		return candidates.slice(0, normalizedLimit);
	};
}

async function rankMembersForViewer(db, viewerId, memberIds, limit = 3) {
	const rank = await buildMemberRanker(db, viewerId, memberIds);
	return rank(memberIds, limit);
}

module.exports = {
	getRecommendedUsers,
	rankMembersForViewer,
	buildMemberRanker,
};
