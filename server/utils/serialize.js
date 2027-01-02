const { isUserId } = require('./userIds');
const { articlePreview } = require('./postOptions');
const {
	formatNyaitterId,
	getUserNyaitterId,
} = require('./nyaitterAddress');
const { normalizeNotificationRecord } = require('./notification');
const {
	canViewPost,
	canViewPostWithContext,
	createPostVisibilityContext,
	extendPostVisibilityContext,
	getViewerRelationship,
	isPrivatePost,
} = require('./postVisibility');
const { getUserReactions, invalidateUserReactions } = require('./UserReactionCache');
const { extractViewContent } = require('./viewContent');
const { translationNoopHints } = require('./translationLanguage');
const { isLightPayload } = require('./sdkVersion');
const { getVisibleDmUnreadCount } = require('../services/DmVisibilityService');
const { publicSettings, publicProfileSettings } = require('./protectedStatus');
const { attachDisplayRanks, publicDisplayRanks, ownDisplaySettingsForUser } = require('./rankDisplay');
const { postGroupBadges, publicGroupBadge } = require('./groupBadgeDisplay');
const { badgeFields, isBadgeGroup, legacyGroupBadges } = require('./accountBadges');
const timelineCacheManager = require('./TimelineCacheManager');
const { attachContributorBadges } = require('../services/ContributorBadgeService');
const badgeConfig = require('../config');

function attachBadgeDisplayContext(db, users) {
	return Promise.all([attachDisplayRanks(db, users), attachContributorBadges(db, users, badgeConfig)]);
}
const { computeAgePenalty, isAgeFeaturesActive } = require('../services/AgeEstimateService');
const { isAdmin, isAnyGroupAdmin, resolveGroupMembership } = require('../services/GroupService');
const {
	averageEngagementCount,
	recordPostImpressionsInBackground,
	recordRawImpressionsInBackground,
} = require('../services/ImpressionService');

function getAgeDisplayConfig() {
	try {
		const config = require('../config');
		return { autoMod: config.autoMod || {}, ageVerify: config.ageVerify || {} };
	} catch (_) {
		return { autoMod: {}, ageVerify: {} };
	}
}

// 対象年齢と年齢制限の段階を閲覧者ごとに合成する（段階自体は外へ出さない）。投稿の保存値は変更しない。
function resolveAgeDisplay() {
	const { autoMod, ageVerify } = getAgeDisplayConfig();
	return { autoMod, ageVerify, active: isAgeFeaturesActive(autoMod) };
}

function ageFieldsForPost(post, authorId, viewerUser, viewerId, ageDisplay = null) {
	const { autoMod, ageVerify, active } = ageDisplay || resolveAgeDisplay();
	const rating = Number(post?.age_rating ?? post?.ageRating ?? 0) || 0;
	if (!active) {
		return { age_rating: 0, age_penalty: 'none' };
	}
	const viewer = viewerUser
		? { id: viewerUser.id, ageEstimate: viewerUser.age_estimate, ageSource: viewerUser.age_source }
		: (viewerId != null ? { id: viewerId, ageEstimate: null, ageSource: null } : null);
	return {
		age_rating: rating,
		age_penalty: computeAgePenalty({
			rating,
			authorId,
			viewer,
			margin: ageVerify.margin,
			unknown: ageVerify.unknown,
		}),
	};
}

function invalidateUserBriefCache(userId) {
	invalidateUserReactions(userId);
	if (userId == null) return;
	const id = Number(userId);
	timelineCacheManager.invalidateAuthorPayloads(id);
	userGroupBadgesCache.delete(id);
}

function clearUserBriefCache() {
	invalidateUserReactions();
	timelineCacheManager.invalidateAuthorPayloads();
	userGroupBadgesCache.clear();
}

const IMMUTABLE_POST_CACHE_LIMIT = 10000;
const immutablePostCache = new Map();

function invalidateImmutablePostCache(postId) {
	if (postId == null) return;
	const id = Number(postId);
	immutablePostCache.delete(id);
}

function clearImmutablePostCache() {
	immutablePostCache.clear();
}

function serializeUserBrief(user, publicUrl = null, { includeSearchExclusion = false, includeGroupBadges = true, db = null } = {}) {
	if (!user) return null;
	const id = Number(user.id);
	const userBadges = Array.isArray(user.group_badges) ? user.group_badges
		: (Array.isArray(user.groupBadges) ? user.groupBadges : null);

	const groupCacheEntry = Number.isSafeInteger(id) && id > 0 ? userGroupBadgesCache.get(id) : null;
	// 明示された空配列は脱退などによる資格喪失。古いバッジで補完しない。
	const effectiveBadges = includeGroupBadges
		? userBadges ?? (groupCacheEntry?.expiresAt > Date.now() ? groupCacheEntry.badges : [])
		: [];

	return {
		id: user.id,
		nyaitter_id: getUserNyaitterId(user),
		handle_id: user.handle_id || null,
		name: user.name || '',
		icon_data: user.icon_data || null,
		icon_available: Boolean(user.icon_data),
		admin: Boolean(user.admin),
		verify: Boolean(user.verify),
		is_imposter: Boolean(user.settings?.imposter?.parent_id),
		...badgeFields(user, effectiveBadges, false, db),
		...(includeGroupBadges ? {
			group_badges: legacyGroupBadges(user, effectiveBadges),
			post_group_badges: postGroupBadges({ group_badges: effectiveBadges, settings: user.settings }),
		} : {}),
		display_ranks: publicDisplayRanks(user),
		...(includeSearchExclusion ? { shadow: !!user.shadow } : {}),
	};
}

// バッジの一括取得は「バッジ無し」も確定結果として返すため、空でも
// 所属グループの再取得へは進まない。再取得は一括取得が使えない場合だけ。
async function resolveUserGroupBadges(db, userId, initialBadges, { cacheInitial = false } = {}) {
	const id = Number(userId);
	if (Array.isArray(initialBadges)) {
		if (cacheInitial && Number.isSafeInteger(id)) {
			userGroupBadgesCache.set(id, { badges: initialBadges, expiresAt: Date.now() + BADGES_CACHE_TTL_MS });
			pruneUserGroupBadgesCache();
		}
		return initialBadges;
	}
	const cached = userGroupBadgesCache.get(id);
	if (cached && cached.expiresAt > Date.now()) return cached.badges;

	let badges = null;
	let authoritative = false;
	if (typeof db.getUsersGroupBadgesBatch === 'function') {
		try {
			const badgeMap = await db.getUsersGroupBadgesBatch([id]);
			badges = badgeMap.get(id) || [];
			authoritative = true;
		} catch (_) {
			// 一括取得に失敗したら所属グループ取得へ進む。
		}
	}
	if (badges === null && typeof db.getUserGroups === 'function') {
		try {
			const groups = await db.getUserGroups(id, { status: 'active', limit: 100 });
			badges = (groups || [])
				.filter(isBadgeGroup)
				.map((g) => ({
					id: String(g.id),
					name: String(g.name || ''),
					icon_data: g.icon_data || g.iconData,
					...(g.description ? { badge_summary: g.description } : {}),
				}));
		} catch (_) {
			badges = [];
		}
	}
	if (badges && (authoritative || badges.length > 0)) {
		userGroupBadgesCache.set(id, { badges, expiresAt: Date.now() + BADGES_CACHE_TTL_MS });
		pruneUserGroupBadgesCache();
	}
	return badges || [];
}

async function serializeNotifications(db, notifications, publicUrl = null, options = {}) {
	const normalizedNotifications = (notifications || [])
		.map(normalizeNotificationRecord)
		.filter(Boolean);
	if (normalizedNotifications.length === 0) return [];

	const light = isLightPayload();
	const actorLimit = light ? 2 : 10;
	const displayedUserIds = new Set();
	const fromUsersById = new Map();
	const targetPostsById = new Map();

	for (const notification of normalizedNotifications) {
		notification.actors = notification.type === 'like' || notification.group
			? notification.actors.slice(0, actorLimit) : [];
		if (notification.fromUserId != null) displayedUserIds.add(notification.fromUserId);
		for (const actorId of notification.actors) displayedUserIds.add(actorId);
		if (notification.fromUser?.id != null) {
			fromUsersById.set(Number(notification.fromUser.id), notification.fromUser);
		}
		for (const user of notification.actorUsers || []) {
			if (user.id != null) fromUsersById.set(Number(user.id), user);
		}
		if (notification.targetPost?.id != null) {
			targetPostsById.set(Number(notification.targetPost.id), notification.targetPost);
		}
	}
	for (const user of options.fromUsers || []) {
		if (user?.id != null) fromUsersById.set(Number(user.id), user);
	}
	const missingFromUserIds = [...displayedUserIds].filter((id) => !fromUsersById.has(id));
	const missingTargetPostIds = [...new Set(normalizedNotifications
		.map((notification) => (
			notification.target?.kind === 'post' ? Number(notification.target.id) : null
		))
		.filter((postId) => Number.isInteger(postId) && postId > 0 && !targetPostsById.has(postId)))];

	const [fetchedFromUsers, targetPosts] = await Promise.all([
		missingFromUserIds.length > 0 ? fetchNotificationUsersByIds(db, missingFromUserIds) : [],
		Array.isArray(options.targetPosts)
			? options.targetPosts
			: (missingTargetPostIds.length > 0 ? db.getPostsByIds(missingTargetPostIds) : []),
	]);
	for (const user of fetchedFromUsers) fromUsersById.set(Number(user.id), user);
	// 軽量形の通知 brief はグループバッジを持たないため、バッジ取得を省きランクだけを付ける。
	// バッジとランクの付与は対象ポストの可視性判定と独立しているため重ねる。
	const displayedUsers = [...displayedUserIds].map((id) => fromUsersById.get(id)).filter(Boolean);
	const badgesPromise = light
		? attachBadgeDisplayContext(db, displayedUsers)
		: attachGroupBadgesToUsers(db, displayedUsers);
	badgesPromise.catch(() => {});
	for (const post of targetPosts || []) targetPostsById.set(Number(post.id), post);

	// 対象ポストの本文は、宛先が今も閲覧できる場合だけ出す。
	// グループ脱退・鍵設定・ブロック・予約投稿などで閲覧できなくなった
	// ポストの本文が通知経由で残らないよう、宛先ごとに判定する。
	const targetPostFor = new Map();
	{
		const postsByRecipient = new Map();
		for (const notification of normalizedNotifications) {
			if (notification.target?.kind !== 'post') continue;
			const post = targetPostsById.get(Number(notification.target.id));
			if (!post) continue;
			const recipientId = notification.userId ?? options.viewerId ?? null;
			const key = recipientId == null ? 'guest' : Number(recipientId);
			if (!postsByRecipient.has(key)) postsByRecipient.set(key, { recipientId, posts: new Map() });
			postsByRecipient.get(key).posts.set(Number(post.id), post);
		}
		const ageDisplay = resolveAgeDisplay();
		await Promise.all([...postsByRecipient.values()].map(async ({ recipientId, posts }) => {
			const postList = [...posts.values()];
			const authorIds = [...new Set(postList.map((post) => Number(post.userId ?? post.user_id)).filter(Number.isInteger))];
			const knownAuthors = authorIds.every((id) => fromUsersById.has(id))
				? new Map(authorIds.map((id) => [id, fromUsersById.get(id)]))
				: null;
			let context = null;
			try {
				context = await createPostVisibilityContext(db, postList, recipientId, knownAuthors, options.knownViewer);
			} catch (error) {
				console.warn('[serialize] notification visibility check failed:', error.message);
			}
			for (const post of postList) {
				const authorId = Number(post.userId ?? post.user_id);
				let value = null;
				if (context && canViewPostWithContext(post, context)) {
					const ageFields = ageFieldsForPost(post, authorId, context.viewer, recipientId, ageDisplay);
					if (ageFields.age_penalty === 'hide') {
						value = null;
					} else if (post.mask || ageFields.age_penalty === 'mask') {
						value = { id: Number(post.id), content: '' };
					} else {
						value = { id: Number(post.id), content: String(post.content || '') };
					}
				}
				targetPostFor.set(`${recipientId == null ? 'guest' : Number(recipientId)}:${Number(post.id)}`, value);
			}
		}));
	}
	await badgesPromise;

	return normalizedNotifications.map((notification) => ({
		id: notification.id,
		type: notification.type,
		from: serializeUserBrief(
			notification.fromUserId != null
				? fromUsersById.get(Number(notification.fromUserId)) || null
				: null,
			publicUrl,
			{ includeGroupBadges: !light, db },
		),
		...(notification.type === 'like' || notification.group
			? {
				actors: notification.actors
					.map((actorId) => serializeUserBrief(fromUsersById.get(Number(actorId)) || null, publicUrl, { includeGroupBadges: !light, db }))
					.filter(Boolean),
				actor_count: notification.actorCount,
			}
			: {}),
		...(notification.group ? {
			...notification.group,
			latest_at: notification.createdAt,
		} : {}),
		...(notification.type === 'badge_earned' ? {
			badge_id: notification.badge_id,
			badge_name: notification.badge_name,
			...(notification.badge_months ? { badge_months: notification.badge_months } : {}),
			...(notification.badge_years ? { badge_years: notification.badge_years } : {}),
		} : {}),
		target: notification.target,
		target_post: notification.target?.kind === 'post'
			? (targetPostFor.get(`${(notification.userId ?? options.viewerId) == null ? 'guest' : Number(notification.userId ?? options.viewerId)}:${Number(notification.target.id)}`) ?? null)
			: null,
		read: notification.read,
		clicked: notification.clicked,
		message: notification.message || null,
		created_at: notification.createdAt,
	}));
}

async function serializeNotification(db, notification, publicUrl = null) {
	const [serialized] = await serializeNotifications(db, [notification], publicUrl);
	return serialized || null;
}

async function serializeUser(db, user, viewerId = null, publicUrl = null, { includeSearchExclusion = false } = {}) {
	if (!user) return null;
	// ランクとグループ管理者判定は bootstrap 取得と独立しているため、先に始めて重ねる。
	const ranksPromise = attachBadgeDisplayContext(db, [user]);
	ranksPromise.catch(() => {});
	const id = user.id;
	const isSelf = viewerId != null && Number(viewerId) === Number(id);
	const groupModeratorPromise = isSelf
		? isAnyGroupAdmin(db, id).catch(() => false)
		: Promise.resolve(false);
	// ミュート一覧は本人の応答にだけ含める。
	const mutePromise = isSelf && typeof db.getMuteIds === 'function'
		? db.getMuteIds(id).catch(() => [])
		: Promise.resolve([]);
	let accountState;
	let notifications;
	let unreadCount;
	let notificationUsers = null;
	let notificationPosts = null;
	let dmUnreadCount;
	if (isSelf && typeof db.getUserBootstrapData === 'function') {
		const [bootstrap, dmUnread] = await Promise.all([
			db.getUserBootstrapData(id, 200),
			getVisibleDmUnreadCount(db, id, { viewer: user }),
		]);
		accountState = bootstrap || {};
		notifications = accountState.notifications || [];
		unreadCount = accountState.unreadCount || 0;
		notificationUsers = accountState.notificationUsers || [];
		notificationPosts = accountState.notificationPosts || [];
		dmUnreadCount = dmUnread;
	} else {
		const accountStatePromise = typeof db.getUserAccountState === 'function'
			? db.getUserAccountState(id)
			: Promise.all([
				db.getFollowIds ? db.getFollowIds(id) : [],
				db.getLikeIds ? db.getLikeIds(id) : [],
				db.getStarIds ? db.getStarIds(id) : [],
				db.getPinnedPostId ? db.getPinnedPostId(id) : null,
			]).then(([follow, like, star, pin]) => ({ follow, like, star, pin }));
		[accountState, notifications, unreadCount, dmUnreadCount] = await Promise.all([
			accountStatePromise,
			isSelf && db.getNotifications ? db.getNotifications(id, 200) : [],
			isSelf && db.getUnreadNotificationCount ? db.getUnreadNotificationCount(id) : 0,
			isSelf ? getVisibleDmUnreadCount(db, id, { viewer: user }) : 0,
		]);
	}
	const follow = accountState?.follow || [];
	const like = accountState?.like || [];
	const star = accountState?.star || [];
	const pin = accountState?.pin || null;
	const structuredNotifications = isSelf
		? await serializeNotifications(db, notifications, publicUrl, {
			fromUsers: notificationUsers,
			targetPosts: notificationPosts,
			viewerId: id,
		})
		: [];

	const groupModerator = await groupModeratorPromise;

	const initialGroupBadges = Array.isArray(accountState?.group_badges)
		? accountState.group_badges
		: (Array.isArray(user.group_badges) ? user.group_badges : null);
	const groupBadges = await resolveUserGroupBadges(db, id, initialGroupBadges, { cacheInitial: true });
	await ranksPromise;
	const fields = badgeFields(user, groupBadges, isSelf, db);
	const settings = isSelf
		? { ...publicSettings(user.settings || {}), ...ownDisplaySettingsForUser(user) }
		: publicProfileSettings(user.settings || {});
	if (Array.isArray(settings.display_badges)) settings.display_badges = fields.badges.map(b => b.id);
	if (Array.isArray(settings.display_group_badges)) {
		settings.display_group_badges = fields.badges.filter(b => b.scope === 'group').map(b => b.group_id);
	}
	return {
		id: user.id,
		nyaitter_id: getUserNyaitterId(user),
		uuid: user.uuid || null,
		name: user.name || '',
		handle_id: user.handle_id || null,
		handle: user.handle_id || getUserNyaitterId(user),
		me: user.me || user.bio || '',
		icon_data: user.icon_data || null,
		icon_available: Boolean(user.icon_data),
		header_image: user.header_image || null,
		settings,
		...fields,
		display_ranks: publicDisplayRanks(user),
		block: isSelf ? (Array.isArray(user.block) ? user.block : []) : [],
		mute: isSelf ? await mutePromise : [],
		notice: structuredNotifications,
		notification_unread_count: isSelf ? unreadCount : 0,
		dm_unread_count: isSelf ? dmUnreadCount : 0,
		admin: !!user.admin,
		group_moderator: groupModerator,
		verify: !!user.verify,
		is_imposter: !!user.settings?.imposter?.parent_id,
		freeze: user.freeze || null,
		...(includeSearchExclusion ? { shadow: !!user.shadow } : {}),
		lock: !!(user.settings && user.settings.lock),
		// 一覧の公開範囲はプロフィールの各項目と同じ設定で決める。
		follow: isSelf || user.settings?.show_follow ? follow : [],
		like: isSelf || user.settings?.show_like ? like : [],
		star: isSelf || user.settings?.show_star ? star : [],
		pin,
		group_badges: isSelf ? groupBadges.map(publicGroupBadge) : legacyGroupBadges(user, groupBadges),
		post_group_badges: postGroupBadges({ group_badges: groupBadges || [], settings: user.settings }),
		created_at: user.created_at || user.createdAt || null,
	};
}

async function serializePublicProfile(
	db,
	user,
	viewerId = null,
	publicUrl = null,
	viewerUser = null,
	knownGroups = null,
	includeBadgeInventory = true,
) {
	if (!user) return null;
	// ランクとフォロー関係は閲覧者・統計の取得と独立しているため、先に始めて重ねる。
	const ranksPromise = attachBadgeDisplayContext(db, [user]);
	ranksPromise.catch(() => {});
	const isSelf = viewerId != null && Number(viewerId) === Number(user.id);
	const relationshipPromise = viewerId != null && !isSelf
		? getViewerRelationship(db, viewerId, [user.id])
		: null;
	relationshipPromise?.catch(() => {});
	const settings = user.settings || {};
	const state = (enabled) => (isSelf || enabled ? 'public' : 'private');
	const visibility = {
		likes: state(Boolean(settings.show_like)),
		stars: state(Boolean(settings.show_star)),
		following: state(Boolean(settings.show_follow)),
		followers: state(settings.show_follower !== false),
		friends: state(Boolean(settings.show_follow) && settings.show_follower !== false),
		posts: isSelf || !settings.lock ? 'public' : 'followers_only',
	};
	const viewerPromise = viewerUser
		? Promise.resolve(viewerUser)
		: (viewerId != null && db.getUserById ? db.getUserById(viewerId) : null);
	const statsPromise = typeof db.getPublicProfileStats === 'function'
		? db.getPublicProfileStats(user.id)
		: Promise.all([
			db.getFollowingCount
				? db.getFollowingCount(user.id)
				: (db.getFollowIds ? db.getFollowIds(user.id).then((ids) => ids.length) : 0),
			db.getFollowerCount ? db.getFollowerCount(user.id) : 0,
			db.getPostCount ? db.getPostCount(user.id) : 0,
			db.getMediaCount ? db.getMediaCount(user.id) : 0,
			db.getPinnedPostId ? db.getPinnedPostId(user.id) : null,
		]).then(([followingCount, followerCount, postCount, mediaCount, pinnedPostId]) => ({
			followingCount,
			followerCount,
			postCount,
			mediaCount,
			pinnedPostId,
		}));
	const [viewer, stats, relationship] = await Promise.all([viewerPromise, statsPromise, relationshipPromise]);
	const isMuted = relationship?.mutedIds.has(Number(user.id)) || false;
	const viewerBlocksProfile = Boolean(viewer?.block?.map(Number).includes(Number(user.id)));
	const profileBlocksViewer = Boolean(viewerId != null && user.block?.map(Number).includes(Number(viewerId)));
	const followsViewer = relationship ? relationship.followerIds.has(Number(user.id)) : null;
	const followingCount = stats?.followingCount || 0;
	const followerCount = stats?.followerCount || 0;
	const postCount = stats?.postCount || 0;
	const mediaCount = stats?.mediaCount || 0;
	let pinnedPostId = stats?.pinnedPostId || null;
	if (pinnedPostId && typeof db.getPostById === 'function') {
		const pinnedPost = await db.getPostById(pinnedPostId);
		if (!await canViewPost(db, pinnedPost, viewerId, user, null, viewer)) pinnedPostId = null;
	}

	// バッジ用グループは取得中の Promise でも受け、統計などの取得と重ねる。
	// 先に他の取得で失敗しても未処理の拒否にならないよう受け皿を付ける。
	if (knownGroups && typeof knownGroups.catch === 'function') knownGroups.catch(() => {});
	const resolvedKnownGroups = knownGroups && typeof knownGroups.then === 'function'
		? await knownGroups
		: knownGroups;
	let groupBadges = Array.isArray(user.group_badges)
		? user.group_badges
		: (Array.isArray(stats?.group_badges || stats?.groupBadges) ? (stats.group_badges || stats.groupBadges) : null);
	let badgesFromKnownGroups = false;
	if (Array.isArray(resolvedKnownGroups)) {
		badgesFromKnownGroups = true;
		groupBadges = resolvedKnownGroups
			.filter((g) => isSelf || isBadgeGroup(g))
			.map((g) => ({
				id: String(g.id),
				name: String(g.name || ''),
				icon_data: g.icon_data || g.iconData,
			}));
	}
	// 本人向けの未選別バッジは共有キャッシュへ入れない（他人向けの応答に混ざるため）。
	groupBadges = await resolveUserGroupBadges(db, user.id, groupBadges, {
		cacheInitial: !(badgesFromKnownGroups && isSelf),
	});
	await ranksPromise;

	return {
		id: user.id,
		nyaitter_id: getUserNyaitterId(user),
		name: user.name || '',
		handle_id: user.handle_id || null,
		me: user.me || user.bio || '',
		header_image: user.header_image || null,
		icon_data: user.icon_data || null,
		icon_available: Boolean(user.icon_data),
		account_state: user.freeze ? 'frozen' : 'active',
		...badgeFields(user, badgesFromKnownGroups ? resolvedKnownGroups.filter(isBadgeGroup) : groupBadges, isSelf && includeBadgeInventory, db),
		display_ranks: publicDisplayRanks(user),
		admin: !!user.admin,
		verify: !!user.verify,
		is_imposter: !!user.settings?.imposter?.parent_id,
		group_badges: isSelf ? groupBadges.map(publicGroupBadge) : legacyGroupBadges(user, groupBadges),
		...(viewer?.admin ? { shadow: !!user.shadow } : {}),
		visibility,
		...(followsViewer !== null ? { follows_viewer: followsViewer } : {}),
		is_muted: isMuted,
		...(viewerId != null ? { relationship: { viewer_blocks_profile: viewerBlocksProfile, profile_blocks_viewer: profileBlocksViewer } } : {}),
		following_count: Number(followingCount || 0),
		follower_count: Number(followerCount || 0),
		post_count: Number(postCount || 0),
		media_count: Number(mediaCount || 0),
		pinned_post_id: pinnedPostId || null,
		created_at: user.created_at || user.createdAt || null,
	};
}

async function fetchPostsByIds(db, postIds) {
	const ids = [...new Set((postIds || []).map(Number).filter(Number.isInteger))];
	if (ids.length === 0) return [];
	try {
		const posts = await db.getPostsByIds(ids);
		if (Array.isArray(posts)) return posts;
	} catch (_) {
		// Adapters that have not yet implemented the batch method use the safe fallback.
	}
	return (await Promise.all(ids.map((id) => db.getPostById(id)))).filter(Boolean);
}

async function hydratePostIds(db, ids, posts = []) {
	const byId = new Map((Array.isArray(posts) ? posts : [])
		.filter(Boolean).map((post) => [Number(post.id), post]));
	const missingIds = (ids || []).filter((id) => !byId.has(Number(id)));
	for (const post of await fetchPostsByIds(db, missingIds)) {
		if (post) byId.set(Number(post.id), post);
	}
	return (ids || []).map((id) => byId.get(Number(id))).filter(Boolean);
}

const userGroupBadgesCache = new Map();
const BADGES_CACHE_TTL_MS = 60000;
const MAX_BADGES_CACHE_ENTRIES = 5000;

function pruneUserGroupBadgesCache(now = Date.now()) {
	while (userGroupBadgesCache.size > MAX_BADGES_CACHE_ENTRIES) {
		const oldestKey = userGroupBadgesCache.keys().next().value;
		if (oldestKey === undefined) break;
		userGroupBadgesCache.delete(oldestKey);
	}
}

async function attachGroupBadgesToUsers(db, users) {
	if (!Array.isArray(users) || users.length === 0) return users;
	// ランク取得とバッジ取得は独立しているため、直列に待たず重ねる。
	const ranksPromise = attachBadgeDisplayContext(db, users);
	ranksPromise.catch(() => {});
	const now = Date.now();
	const ids = [...new Set(users.map((u) => Number(u?.id)).filter(Number.isInteger))];
	if (ids.length === 0) {
		await ranksPromise;
		return users;
	}

	const missingIds = [];
	for (const uid of ids) {
		const cached = userGroupBadgesCache.get(uid);
		if (!cached || cached.expiresAt <= now) missingIds.push(uid);
	}

	if (missingIds.length > 0) {
		let fetchedMap = null;
		let authoritativeBatch = false;
		if (typeof db.getUsersGroupBadgesBatch === 'function') {
			try {
				const result = await db.getUsersGroupBadgesBatch(missingIds);
				const prototype = result && typeof result === 'object' ? Object.getPrototypeOf(result) : undefined;
				if (result instanceof Map || prototype === Object.prototype || prototype === null) {
					fetchedMap = result;
					authoritativeBatch = true;
				}
			} catch (_) {
				// 未確認の空結果を保存しない。
			}
		} else if (typeof db.getUserGroups === 'function') {
			fetchedMap = new Map();
			await Promise.all(missingIds.map(async (uid) => {
				try {
					const groups = await db.getUserGroups(uid, { status: 'active', limit: 100 });
					if (!Array.isArray(groups)) return;
					const badges = groups
						.filter(isBadgeGroup)
						.map((g) => ({
							id: String(g.id),
							name: String(g.name || ''),
							icon_data: g.icon_data || g.iconData,
							...(g.description ? { badge_summary: g.description } : {}),
						}));
					fetchedMap.set(uid, badges);
				} catch (_) {
					// 取得できた利用者だけ保存する。
				}
			}));
		}

		if (fetchedMap) {
			for (const uid of missingIds) {
				const badges = fetchedMap instanceof Map ? fetchedMap.get(uid) : fetchedMap[uid];
				if (!authoritativeBatch && !badges) continue;
				userGroupBadgesCache.set(uid, { badges: badges || [], expiresAt: now + BADGES_CACHE_TTL_MS });
			}
			pruneUserGroupBadgesCache(now);
		}
	}

	// DBのユーザー行には書き込まない。所属を更新した直後に古い値が残るため。
	await ranksPromise;
	return users;
}

async function fetchNotificationUsersByIds(db, userIds) {
	const ids = [...new Set((userIds || []).map(Number).filter(Number.isInteger))];
	if (ids.length === 0) return [];
	let users = [];
	let batchSucceeded = false;
	const getAuthors = typeof db.getPostAuthorsByIds === 'function'
		? db.getPostAuthorsByIds.bind(db)
		: db.getUsersByIds?.bind(db);
	if (getAuthors) {
		try {
			const batch = await getAuthors(ids);
			if (Array.isArray(batch)) {
				users = batch.filter(Boolean);
				batchSucceeded = true;
			}
		} catch (_) {
			// 一括取得に失敗したら、続く単件取得へ後退する。
		}
	}
	// 一括取得が成功して空なら全員存在しないため、単件で取り直さない。
	if (!batchSucceeded && users.length === 0 && typeof db.getUserById === 'function') {
		users = (await Promise.all(ids.map((id) => db.getUserById(id)))).filter(Boolean);
	}
	// バッジとランクは呼び出し側が全送信者分をまとめて付与する。
	return users;
}

async function fetchUsersByIds(db, userIds, { attachBadges = true } = {}) {
	const ids = [...new Set((userIds || []).map(Number).filter(Number.isInteger))];
	if (ids.length === 0) return [];

	let users = [];
	let batchSucceeded = false;
	// 著者表示と可視性判定に要る項目は射影で足りるため、完全レコードは引かない。
	const getAuthors = typeof db.getPostAuthorsByIds === 'function'
		? db.getPostAuthorsByIds.bind(db)
		: db.getUsersByIds?.bind(db);
	if (getAuthors) {
		try {
			const batch = await getAuthors(ids);
			if (Array.isArray(batch)) {
				users = batch.filter(Boolean);
				batchSucceeded = true;
			}
		} catch (_) {
			// 一括取得に失敗したら、続く単件取得へ後退する。
		}
	}

	const usersById = new Map(users.map((user) => [Number(user.id), user]));
	// 一括取得が成功した場合、返らなかった ID は存在しないため取り直さない。
	const missingIds = batchSucceeded ? [] : ids.filter((id) => !usersById.has(id));
	if (missingIds.length > 0 && typeof db.getUserById === 'function') {
		const fetched = await Promise.all(missingIds.map((id) => db.getUserById(id)));
		for (const user of fetched.filter(Boolean)) usersById.set(Number(user.id), user);
	}
	const resultUsers = ids.map((id) => usersById.get(id)).filter(Boolean);
	if (attachBadges) await attachGroupBadgesToUsers(db, resultUsers);
	return resultUsers;
}

function inlineImpressionCount(post, snakeKey, camelKey) {
	const value = post[snakeKey] ?? post[camelKey];
	return value === undefined ? null : Math.max(0, Number(value) || 0);
}

// インプレッションの内訳が投稿オブジェクトに無い場合は、バッチ取得で一度だけ補う。
async function fillImpressionCounts(db, metrics) {
	const missing = metrics.some((metric) => (
		metric.impression_view_count == null
		|| metric.impression_reaction_count == null
		|| metric.impression_detail_count == null
		|| metric.impression_raw_count == null
	));
	if (missing && typeof db.getPostMetricsBatch === 'function') {
		try {
			const rows = await db.getPostMetricsBatch(metrics.map((metric) => metric.post_id), null);
			if (Array.isArray(rows)) {
				const byId = new Map(rows.map((row) => [Number(row.post_id), row]));
				for (const metric of metrics) {
					const row = byId.get(Number(metric.post_id));
					if (!row) continue;
					if (metric.impression_view_count == null) metric.impression_view_count = Math.max(0, Number(row.impression_view_count) || 0);
					if (metric.impression_reaction_count == null) metric.impression_reaction_count = Math.max(0, Number(row.impression_reaction_count) || 0);
					if (metric.impression_detail_count == null) metric.impression_detail_count = Math.max(0, Number(row.impression_detail_count) || 0);
					if (metric.impression_raw_count == null && row.impression_raw_count != null) metric.impression_raw_count = Math.max(0, Number(row.impression_raw_count) || 0);
				}
			}
		} catch (_) {
			// 補完できなければ 0 として組み立てを続行する。
		}
	}
	for (const metric of metrics) {
		metric.impression_view_count = Math.max(0, Number(metric.impression_view_count) || 0);
		metric.impression_reaction_count = Math.max(0, Number(metric.impression_reaction_count) || 0);
		metric.impression_detail_count = Math.max(0, Number(metric.impression_detail_count) || 0);
		metric.impression_raw_count = Math.max(0, Number(metric.impression_raw_count) || 0);
	}
	return metrics;
}

async function fetchPostMetrics(db, allPosts, currentUserId, knownViewer = null) {
	// ページ内のリアクションは、アダプタのインライン状態かページ単位の問い合わせで
	// 解決できる。ユーザーの全リアクション一覧(getUserReactions)は「いいね/スター
	// 総数」に比例して重くなるため、ページ単位で解決できない場合だけフォールバックに使う。
	const posts = Array.isArray(allPosts) ? allPosts : [];
	const hasInlineViewerReaction = currentUserId != null && posts.length > 0 && posts.every((post) => (
		post && typeof post === 'object'
		&& Object.prototype.hasOwnProperty.call(post, 'liked_by_me')
		&& Object.prototype.hasOwnProperty.call(post, 'starred_by_me')
		&& Object.prototype.hasOwnProperty.call(post, 'reposted_by_me')
	));
	const hasCounters = posts.length > 0 && posts.every((post) => (
		post && typeof post === 'object'
		&& (post.like_count !== undefined || post.likeCount !== undefined)
		&& (post.reply_count !== undefined || post.replyCount !== undefined)
		&& (post.star_count !== undefined || post.starCount !== undefined)
		&& (post.repost_count !== undefined || post.repostCount !== undefined)
	));
	const canResolvePerPage = hasInlineViewerReaction
		|| (hasCounters && typeof db.getViewerPostReactions === 'function')
		|| typeof db.getPostMetricsBatch === 'function';
	if (currentUserId == null || canResolvePerPage) {
		return fetchPostMetricsFromAdapter(db, allPosts, currentUserId, knownViewer);
	}

	const reactions = await getUserReactions(db,currentUserId);
	const metrics = await fetchPostMetricsFromAdapter(db,allPosts,reactions ? null : currentUserId,knownViewer);
	if (!reactions) return metrics;
	return metrics.map(metric => ({...metric,
		liked_by_me:reactions.like.has(Number(metric.post_id)),
		starred_by_me:reactions.star.has(Number(metric.post_id))}));
}

async function fetchPostMetricsFromAdapter(db, allPosts, currentUserId, knownViewer = null) {
	const ids = [...new Set((allPosts || []).map((p) => Number(p?.id ?? p)).filter(Number.isInteger))];
	if (ids.length === 0) return [];

	const hasCounters = Array.isArray(allPosts) && allPosts.length > 0 && allPosts.every((post) => (
		post && typeof post === 'object' &&
		(post.like_count !== undefined || post.likeCount !== undefined) &&
		(post.reply_count !== undefined || post.replyCount !== undefined) &&
		(post.star_count !== undefined || post.starCount !== undefined) &&
		(post.repost_count !== undefined || post.repostCount !== undefined)
	));

	// 一覧アダプターが本人リアクションまで同梱した場合も追加取得しない。
	const hasInlineViewerReaction = currentUserId != null && allPosts.every((post) => (
		Object.prototype.hasOwnProperty.call(post, 'liked_by_me') &&
		Object.prototype.hasOwnProperty.call(post, 'starred_by_me') &&
		Object.prototype.hasOwnProperty.call(post, 'reposted_by_me')
	));
	// If viewer reaction state is known or user is not logged in, assemble purely in-memory
	const hasViewerReactionState = currentUserId == null || hasInlineViewerReaction;

	let viewerReactions = null;
	if (hasCounters && currentUserId != null && !hasViewerReactionState && typeof db.getViewerPostReactions === 'function') {
		try {
			const result = await db.getViewerPostReactions(ids, currentUserId);
			if (Array.isArray(result)) viewerReactions = new Map(result.map((row) => [Number(row.post_id), row]));
		} catch (_) {
			// 本人リアクションを取得できなければ、未取得として組み立てを続行する。
		}
	}

	if (hasCounters && (
		currentUserId == null ||
		hasInlineViewerReaction ||
		(knownViewer && Array.isArray(knownViewer.like) && typeof db.getViewerPostReactions !== 'function') ||
		viewerReactions instanceof Map
	)) {
		const needsViewerReactionSets = !hasViewerReactionState && !(viewerReactions instanceof Map);
		const likedSet = needsViewerReactionSets ? new Set((knownViewer?.like || []).map(Number)) : null;
		const starredSet = needsViewerReactionSets ? new Set((knownViewer?.star || []).map(Number)) : null;
		const metrics = allPosts.map((post) => {
			const postId = Number(post.id);
			const reaction = viewerReactions?.get(postId);
			return {
				post_id: postId,
				like_count: Math.max(0, Number(post.like_count ?? post.likeCount) || 0),
				star_count: Math.max(0, Number(post.star_count ?? post.starCount) || 0),
				repost_count: Math.max(0, Number(post.repost_count ?? post.repostCount) || 0),
				reply_count: Math.max(0, Number(post.reply_count ?? post.replyCount) || 0),
				impression_view_count: inlineImpressionCount(post, 'impression_view_count', 'impressionViewCount'),
				impression_reaction_count: inlineImpressionCount(post, 'impression_reaction_count', 'impressionReactionCount'),
				impression_detail_count: inlineImpressionCount(post, 'impression_detail_count', 'impressionDetailCount'),
				impression_raw_count: inlineImpressionCount(post, 'impression_raw_count', 'impressionRawCount'),
				liked_by_me: currentUserId != null
					? (hasInlineViewerReaction ? Boolean(post.liked_by_me) : viewerReactions instanceof Map ? Boolean(reaction?.liked_by_me) : likedSet.has(postId))
					: false,
				starred_by_me: currentUserId != null
					? (hasInlineViewerReaction ? Boolean(post.starred_by_me) : viewerReactions instanceof Map ? Boolean(reaction?.starred_by_me) : starredSet.has(postId))
					: false,
				reposted_by_me: currentUserId == null ? false : hasInlineViewerReaction
					? Boolean(post.reposted_by_me) : reaction?.reposted_by_me,
			};
		});
		return fillImpressionCounts(db, metrics);
	}

	// Fallback to database batch query if counters or user reaction set are missing
	try {
		const metrics = await db.getPostMetricsBatch(ids, currentUserId);
		if (Array.isArray(metrics)) return fillImpressionCounts(db, metrics);
	} catch (_) {
		// バッチ取得に失敗したら、続く単件取得へ後退する。
	}
	return Promise.all(ids.map(async (postId) => {
		const impressions = typeof db.getImpressionCounts === 'function'
			? await db.getImpressionCounts(postId).catch(() => null)
			: null;
		return {
			post_id: postId,
			like_count: db.getLikeCount ? await db.getLikeCount(postId) : 0,
			star_count: db.getStarCount ? await db.getStarCount(postId) : 0,
			reply_count: db.getReplyCount ? await db.getReplyCount(postId) : 0,
			repost_count: db.getRepostCount ? await db.getRepostCount(postId) : 0,
			impression_view_count: Math.max(0, Number(impressions?.view) || 0),
			impression_reaction_count: Math.max(0, Number(impressions?.reaction) || 0),
			impression_detail_count: Math.max(0, Number(impressions?.detail) || 0),
			impression_raw_count: Math.max(0, Number(impressions?.raw) || 0),
			liked_by_me: currentUserId != null && db.hasUserLikedPost
				? await db.hasUserLikedPost(currentUserId, postId)
				: false,
			starred_by_me: currentUserId != null && db.hasUserStarredPost
				? await db.hasUserStarredPost(currentUserId, postId)
				: false,
		};
	}));
}

const EMBEDDED_POST_PATTERNS = [
	/(?:https?:\/\/[^\s/$.?#].[^\s]*)?(?:#post\/|\/posts\/|\?post=)(\d+)/i,
	/(?:https?:\/\/[^\s/$.?#].[^\s]*\/@[^/\s]+\/posts\/)(\d+)/i,
];

function extractPostIdFromText(text, currentPostId = null) {
	if (!text || typeof text !== 'string') return null;

	for (let i = 0; i < EMBEDDED_POST_PATTERNS.length; i += 1) {
		const match = text.match(EMBEDDED_POST_PATTERNS[i]);
		if (match && match[1]) {
			const id = Number(match[1]);
			if (Number.isInteger(id) && id > 0 && id !== Number(currentPostId)) {
				return id;
			}
		}
	}
	return null;
}

async function fetchGroupMembershipStates(db, viewerId, groupIds) {
	if (typeof db.getGroupMembershipStatesForUser !== 'function') return null;
	try {
		return await db.getGroupMembershipStatesForUser(viewerId, groupIds);
	} catch (error) {
		console.warn('[serialize] batch group membership fallback:', error.message);
		return null;
	}
}

/**
 * Serializes a page of posts in a bounded number of adapter operations.
 * Authors, metrics and up to two levels of reply/repost references are loaded
 * once per page rather than once per individual post.
 */
async function serializePostsBatch(
	db,
	rootPosts,
	currentUserId = null,
	publicUrl = null,
	knownViewer = null,
	knownVisibilityContext = null,
	options = {},
) {
	const initialPosts = (rootPosts || []).filter(Boolean);
	if (initialPosts.length === 0) return [];

	const postsById = new Map(initialPosts.map((post) => [Number(post.id), post]));
	const embeddedPostIdByPostId = new Map();
	function embeddedPostIdFor(post) {
		const key = Number(post?.id);
		if (!embeddedPostIdByPostId.has(key)) {
			embeddedPostIdByPostId.set(key, extractPostIdFromText(post.content, post.id));
		}
		return embeddedPostIdByPostId.get(key);
	}
	let loadedReferences = false;

	// ルート投稿は呼び出し元がすでに取得済みなので再取得しない。
	// 返信・引用先だけを関連投稿APIへ渡し、通常のタイムラインで
	// 同じ投稿本体を二重取得するWorker/DB往復を避ける。呼び出し元が
	// 可視性判定で取得済みの元投稿を渡した場合は、それも再取得しない。
	const referenceIds = [];
	for (const post of initialPosts) {
		const repostTo = post.repostTo ?? post.repost_to;
		const replyTo = post.replyTo ?? post.reply_to ?? post.reply_id;
		if (replyTo != null && !postsById.has(Number(replyTo))) referenceIds.push(replyTo);
		if (repostTo != null && !postsById.has(Number(repostTo))) referenceIds.push(repostTo);
		if (repostTo == null && post.content) {
			const embId = embeddedPostIdFor(post);
			if (embId && !postsById.has(embId)) referenceIds.push(embId);
		}
	}
	const prefetchedPosts = options?.prefetchedPosts;
	const normalizedReferenceIds = [...new Set(referenceIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
	if (prefetchedPosts instanceof Map) {
		for (const id of normalizedReferenceIds) {
			const prefetched = prefetchedPosts.get(id);
			if (prefetched) postsById.set(id, prefetched);
		}
	}
	const missingReferenceIds = normalizedReferenceIds.filter((id) => !postsById.has(id));
	// 取得済みの元投稿の連鎖先は、深さ1の展開で要る分だけ取り直す。
	// 未取得分として取り直すものと重なる分は、そちらで深さ1まで取れる。
	const seededChainIds = [];
	if (prefetchedPosts instanceof Map) {
		for (const id of normalizedReferenceIds) {
			if (!prefetchedPosts.has(id)) continue;
			const seeded = postsById.get(id);
			for (const target of [seeded?.repostTo ?? seeded?.repost_to, seeded?.replyTo ?? seeded?.reply_to]) {
				const targetId = Number(target);
				if (Number.isInteger(targetId) && targetId > 0 && !postsById.has(targetId) && !missingReferenceIds.includes(targetId)) seededChainIds.push(targetId);
			}
		}
	}

	if (missingReferenceIds.length === 0 && seededChainIds.length === 0) {
		loadedReferences = true;
	} else if (typeof db.getPostReferencesByIds === 'function') {
		try {
			const references = [];
			if (missingReferenceIds.length > 0) {
				const fetched = await db.getPostReferencesByIds(missingReferenceIds, 1);
				if (Array.isArray(fetched)) references.push(...fetched);
			}
			if (seededChainIds.length > 0) {
				const chained = await db.getPostReferencesByIds([...new Set(seededChainIds)], 0);
				if (Array.isArray(chained)) references.push(...chained);
			}
			for (const post of references) postsById.set(Number(post.id), post);
			loadedReferences = true;
		} catch (error) {
			// 一括参照取得に失敗したら、続く段階的な取得へ後退する。
			console.warn('[serialize] batch post reference fallback:', error.message);
		}
	}
	if (!loadedReferences) {
		let frontier = initialPosts;
		for (let depth = 0; depth < 2; depth += 1) {
			const relationIds = [];
			for (const post of frontier) {
				const replyTo = post.replyTo ?? post.reply_to ?? post.reply_id;
				const repostTo = post.repostTo ?? post.repost_to;
				if (replyTo != null && !postsById.has(Number(replyTo))) relationIds.push(replyTo);
				if (repostTo != null && !postsById.has(Number(repostTo))) relationIds.push(repostTo);
				if (post.content && repostTo == null) {
					const embId = embeddedPostIdFor(post);
					if (embId && !postsById.has(embId)) relationIds.push(embId);
				}
			}
			const related = await fetchPostsByIds(db, relationIds);
			for (const post of related) postsById.set(Number(post.id), post);
			frontier = related;
			if (frontier.length === 0) break;
		}
	}

	const allPosts = [...postsById.values()];
	const knownAuthorsById = knownVisibilityContext?.authorsById instanceof Map
		? new Map(knownVisibilityContext.authorsById)
		: new Map();
	for (const post of allPosts) {
		const authorObj = post?.author || post?.user;
		const authorId = Number(authorObj?.id ?? post?.userId ?? post?.user_id ?? post?.userid);
		if (authorObj && isUserId(authorId) && !knownAuthorsById.has(authorId)) {
			knownAuthorsById.set(authorId, authorObj);
		}
	}
	const displayAuthorIds = [...new Set(allPosts
		.map((post) => Number(post?.userId ?? post?.user_id ?? post?.userid ?? post?.author?.id ?? post?.user?.id))
		.filter(isUserId))];
	const missingAuthorIds = displayAuthorIds.filter((id) => !knownAuthorsById.has(id));
	const briefUsersById = new Map();
	const visitingPostIds = new Set();
	const rootPostsById = new Map();
	const normalizedViewerId = currentUserId != null ? Number(currentUserId) : null;
	const viewerMentionRegex = Number.isSafeInteger(normalizedViewerId) && normalizedViewerId > 0
		? new RegExp(`@${normalizedViewerId}\\b`)
		: null;
	const viewerNumericHashtagRegex = Number.isSafeInteger(normalizedViewerId) && normalizedViewerId > 0
		? new RegExp(`#${normalizedViewerId}(?=$|[<>\/@#\\s])`)
		: null;

	function getRootPost(post) {
		const postId = Number(post?.id);
		if (rootPostsById.has(postId)) return rootPostsById.get(postId);
		let current = post;
		const traversedIds = [];
		const seen = new Set([postId]);
		while (current && (current.replyTo != null || current.reply_to != null)) {
			const parentId = Number(current.replyTo ?? current.reply_to);
			if (!Number.isInteger(parentId) || seen.has(parentId)) break;
			seen.add(parentId);
			if (rootPostsById.has(parentId)) {
				traversedIds.push(parentId);
				current = rootPostsById.get(parentId);
				break;
			}
			const parent = postsById.get(parentId);
			if (!parent) break;
			traversedIds.push(parentId);
			current = parent;
		}
		const root = current || post;
		rootPostsById.set(postId, root);
		for (const traversedId of traversedIds) rootPostsById.set(traversedId, root);
		return root;
	}

	const followingCheckAuthorIds = normalizedViewerId != null
		? [...new Set(allPosts
			.flatMap((p) => {
				const root = getRootPost(p);
				const rc = root.reply_control ?? root.replyControl ?? p.reply_control ?? p.replyControl ?? 'everyone';
				if (rc === 'following' || rc === 'following_or_mentioned') {
					return [Number(p.userId), Number(root.userId)];
				}
				return [];
			})
			.filter((id) => Number.isInteger(id) && id > 0 && id !== normalizedViewerId))]
		: [];

	const additionalUsers = await fetchUsersByIds(db, missingAuthorIds, { attachBadges: false });
	const usersById = new Map(knownAuthorsById);
	for (const user of additionalUsers) usersById.set(Number(user.id), user);
	// Discovery may retain authors of other candidate windows. They are still
	// needed for visibility context reuse, but their display data is not needed
	// for this response. Badge/rank work is independent of visibility and metrics.
	const badgesTask = attachGroupBadgesToUsers(db, displayAuthorIds.map(id => usersById.get(id)).filter(Boolean));
	badgesTask.catch(() => {}); // propagate the original error at composition
	const visibilityContext = await extendPostVisibilityContext(
		db,
		knownVisibilityContext,
		allPosts,
		currentUserId,
		usersById,
		knownViewer,
	);
	// 呼び出し側が窓をまたいで使い回すため、拡張済みのコンテキストを返す。
	if (options?.visibilityContextOut) options.visibilityContextOut.context = visibilityContext;
	const visibleByPostId = new Map(allPosts.map((post) => [
		Number(post.id),
		canViewPostWithContext(post, visibilityContext),
	]));
	// メトリクス・投票・ノートは可視と判定された投稿だけを対象に取る。
	// 可視性判定で落ちる投稿の分まで先に取らない。
	const visiblePosts = allPosts.filter((post) => visibleByPostId.get(Number(post.id)));
	const visiblePostIds = visiblePosts.map((p) => Number(p.id)).filter((id) => Number.isInteger(id) && id > 0);
	const pollIds = [...new Set(visiblePosts.flatMap((p) => (Array.isArray(p.attachments) ? p.attachments : [])
		.filter((a) => a && a.type === 'poll' && a.poll_id !== undefined)
		.map((a) => String(a.poll_id))))];
	const [metrics, pollsById, rawNotesByPostId] = await Promise.all([
		visiblePosts.length > 0 ? fetchPostMetrics(db, visiblePosts, currentUserId, knownViewer) : [],
		pollIds.length > 0 && typeof db.getPollsByIds === 'function' ? db.getPollsByIds(pollIds, currentUserId) : new Map(),
		// コミュニティノートは投稿ごとの個別取得 (N+1) を避け、posts へ集約する。
		// 取得失敗でタイムライン全体を落とさないよう、失敗時は空に倒す。
		(normalizedViewerId != null && visiblePostIds.length > 0 && typeof db.listNotesByPostIds === 'function')
			? db.listNotesByPostIds(visiblePostIds, normalizedViewerId).catch((error) => {
				console.warn('[serialize] batch notes fetch fallback:', error.message);
				return new Map();
			})
			: new Map(),
	]);
	const metricsByPostId = new Map(metrics.map((metric) => [Number(metric.post_id), metric]));
	// 返信可否に要る「著者が閲覧者をフォローしているか」は、可視性判定で
	// 取得済みの関係をそのまま使う。関係の一括取得が使えない場合だけ個別に確認する。
	const authorsFollowingViewer = new Set();
	if (typeof db.getFollowRelationshipSnapshot === 'function'
		|| typeof db.getViewerRelationshipSnapshot === 'function') {
		for (const authorId of visibilityContext?.followerIds || []) {
			authorsFollowingViewer.add(Number(authorId));
		}
	} else if (followingCheckAuthorIds.length > 0 && typeof db.isFollowing === 'function') {
		await Promise.all(followingCheckAuthorIds.map(async (authorId) => {
			try {
				if (await db.isFollowing(authorId, normalizedViewerId)) {
					authorsFollowingViewer.add(authorId);
				}
			} catch (_) {
				// 個別のフォロー確認失敗は、未フォロー扱いのまま進む。
			}
		}));
	}
	const ageDisplay = resolveAgeDisplay();
	let ageViewerUser = knownViewer || visibilityContext?.viewer || null;
	// 閲覧者レコードに年齢推定が含まれない経路では、完全なレコードを取り直す
	// （年齢不明として扱うと hide 判定が mask に化けてしまうため）。
	if (normalizedViewerId != null
		&& ageDisplay.active
		&& (ageViewerUser == null || ageViewerUser.age_estimate === undefined)
		&& typeof db.getUserById === 'function') {
		try {
			ageViewerUser = await db.getUserById(normalizedViewerId);
		} catch (_) {
			// 取得できない場合は年齢不明として扱う。
		}
	}
	// ノートの閲覧可否はノート一覧 API と同じ canRead / publicNote で判定する。
	// 可視でない投稿についてはノートの存在自体を秘匿する。
	const noteSummariesByPostId = new Map();
	if (rawNotesByPostId && rawNotesByPostId.size > 0) {
		const { canRead: canReadNote, publicNote, createReadCache, primeReadCache } = require('../services/CommunityNoteService');
		const noteReadCache = createReadCache();
		try {
			const visibleNoteEntries = [...rawNotesByPostId.entries()]
				.filter(([pid, notes]) => postsById.has(pid) && visibleByPostId.get(pid) && Array.isArray(notes));
			await primeReadCache(
				db,
				noteReadCache,
				normalizedViewerId,
				visibleNoteEntries.flatMap(([, notes]) => notes),
				visibleNoteEntries.map(([pid]) => pid),
			);
		} catch (error) {
			console.warn('[serialize] note read cache prime failed:', error.message);
		}
		await Promise.all([...rawNotesByPostId.entries()].map(async ([pid, notes]) => {
			const post = postsById.get(pid);
			if (!post || !visibleByPostId.get(pid) || !Array.isArray(notes)) return;
			const readable = [];
			for (const note of notes) {
				try {
					if (await canReadNote(db, note, normalizedViewerId, post, noteReadCache)) {
						readable.push({ ...publicNote(note), eligible: true });
					}
				} catch (error) {
					console.warn('[serialize] note visibility check failed:', error.message);
				}
			}
			noteSummariesByPostId.set(pid, {
				notes: readable,
				eligible: readable.some((n) => n.status === 'limited' || n.status === 'review'),
			});
		}));
	}
	const postKeywordBackfillService = db?.postKeywordBackfillService;
	const groupIds = [...new Set(allPosts.filter(post => visibleByPostId.get(Number(post.id)))
		.map(post => post.groupId ?? post.group_id).filter(Boolean).map(String))];
	const prefetchedStates = options?.prefetchedGroupMembershipStates;
	const missingStateIds = prefetchedStates ? groupIds.filter(id => !prefetchedStates.has(id)) : groupIds;
	// 所属とグループ本体は並行して取得する。
	const membershipStatesPromise = normalizedViewerId != null && missingStateIds.length > 0
		? fetchGroupMembershipStates(db, normalizedViewerId, missingStateIds)
		: null;
	const groupsById = new Map(options?.prefetchedGroups);
	const unfetchedGroupIds = groupsById.size ? groupIds.filter(id => !groupsById.has(id)) : groupIds;
	if (unfetchedGroupIds.length > 0) {
		if (typeof db.getGroupsByIds === 'function') {
			try {
				const groups = await db.getGroupsByIds(unfetchedGroupIds);
				for (const group of groups) {
					if (group?.id != null) groupsById.set(String(group.id), group);
				}
			} catch (error) {
				console.warn('[serialize] batch group fetch fallback:', error.message);
			}
		}
		const missingGroupIds = unfetchedGroupIds.filter(id => !groupsById.has(id));
		if (missingGroupIds.length > 0) {
			const fetched = await Promise.all(missingGroupIds.map(async (id) => [
				id,
				await db.getGroupById(id).catch(() => null),
			]));
			for (const [id, group] of fetched) {
				if (group) groupsById.set(id, group);
			}
		}
	}
	const groupModeratorById = new Map();
	if (normalizedViewerId != null && groupIds.length > 0) {
		let membershipStates = membershipStatesPromise ? await membershipStatesPromise : null;
		if (missingStateIds.length > 0 && !(membershipStates instanceof Map)) {
			membershipStates = new Map();
			await Promise.all(missingStateIds.map(async (groupId) => {
				const group = groupsById.get(groupId);
				if (!group) return;
				try {
					membershipStates.set(groupId, await resolveGroupMembership(db, group, normalizedViewerId));
				} catch (error) {
					console.warn('[serialize] group membership fetch failed:', error.message);
				}
			}));
		}
		for (const groupId of groupIds) {
			const group = groupsById.get(groupId);
			if (!group) continue;
			const state = prefetchedStates?.get(groupId) ?? membershipStates?.get(groupId);
			groupModeratorById.set(groupId, isAdmin(group, state?.membership ?? null, state?.role ?? null));
		}
	}
	if (postKeywordBackfillService) {
		for (const post of allPosts) {
			if (!visibleByPostId.get(Number(post.id))) continue;
			try {
				postKeywordBackfillService.enqueue(db, post);
			} catch (error) {
				console.warn('[serialize] post keyword backfill enqueue failed:', error.message);
			}
		}
	}

	function getBriefUser(author) {
		const authorId = Number(author?.id);
		if (!briefUsersById.has(authorId)) {
			briefUsersById.set(authorId, serializeUserBrief(author, publicUrl, { db }));
		}
		return briefUsersById.get(authorId);
	}

	function createUnknownPostReference(postId) {
		const normalizedPostId = Number(postId);
		return {
			id: Number.isSafeInteger(normalizedPostId) && normalizedPostId > 0
				? normalizedPostId
				: null,
			unknown: true,
		};
	}

	function composeReference(postId, depth) {
		const referencedPost = postsById.get(Number(postId));
		// 非公開・ブロック中の投稿は参照を返さず、存在を秘匿する。
		// DB上から失われた投稿だけを「不明なポスト」として明示する。
		return referencedPost
			? compose(referencedPost, depth + 1)
			: createUnknownPostReference(postId);
	}

	function compose(post, depth = 0) {
		const postId = Number(post?.id);
		if (!post || !visibleByPostId.get(postId) || visitingPostIds.has(postId)) return null;

		// 同じ再帰経路だけを追跡することで、各ノードでSetを複製する必要をなくす。
		visitingPostIds.add(postId);
		const metric = metricsByPostId.get(postId) || {};
		const authorId = Number(post.userId ?? post.user_id ?? post.userid ?? post.author?.id ?? post.user?.id);
		const author = usersById.get(authorId) || post.author || post.user || null;
		const replyToId = post.replyTo ?? post.reply_to ?? post.reply_id;
		const replyToPost = depth < 2 && replyToId != null
			? composeReference(replyToId, depth)
			: null;

		let repostedPost = null;
		let effectiveRepostTo = post.repostTo ?? post.repost_to ?? null;
		if (depth < 2) {
			if (effectiveRepostTo != null) {
				// Explicit quote repost has top priority
				repostedPost = composeReference(effectiveRepostTo, depth);
			} else if (post.content) {
				// Auto-detect post URL from content
				const embeddedPostId = embeddedPostIdFor(post);
				if (embeddedPostId) {
					repostedPost = composeReference(embeddedPostId, depth);
					if (repostedPost) effectiveRepostTo = embeddedPostId;
				}
			}
		}
		const lightPayload = isLightPayload();
		const cachedBase = depth === 0 ? immutablePostCache.get(postId) : null;
		const postUpdatedAt = post.updated_at || post.updatedAt || post.createdAt;
		let base;
		if (cachedBase && cachedBase.updatedAt === postUpdatedAt && (lightPayload || cachedBase.view_content !== undefined)) {
			base = cachedBase;
		} else {
			base = {
				id: post.id,
				userid: post.userId,
				content: post.content,
				view_content: post.view_content ?? post.viewContent ?? (lightPayload ? undefined : extractViewContent(post.content || '')),
				tags: Array.isArray(post.tags) ? post.tags : [],
				genres: Array.isArray(post.genres) ? post.genres : [],
				mask: !!post.mask,
				mask_reason: post.mask_reason ?? post.maskReason ?? null,
				language: post.language ?? null,
				lock: !!post.lock,
				announcement: !!post.announcement,
				attachments: post.attachments || [],
				reply_id: post.replyTo || null,
				created_at: post.createdAt,
				updatedAt: postUpdatedAt,
			};
			if (depth === 0 && base.view_content !== undefined && Number.isSafeInteger(postId) && postId > 0) {
				if (immutablePostCache.size >= IMMUTABLE_POST_CACHE_LIMIT) {
					const oldestKey = immutablePostCache.keys().next().value;
					if (oldestKey !== undefined) immutablePostCache.delete(oldestKey);
				}
				immutablePostCache.set(postId, base);
			}
		}

		const root = getRootPost(post);
		const rootPost = visibleByPostId.get(Number(root.id)) ? root : post;
		const effectiveReplyControl = rootPost.reply_control ?? rootPost.replyControl ?? post.reply_control ?? post.replyControl ?? 'everyone';
		let canReply = true;
		if (normalizedViewerId == null) {
			canReply = false;
		} else if (
			Number(post.userId) === normalizedViewerId ||
			Number(rootPost.userId) === normalizedViewerId ||
			effectiveReplyControl === 'everyone'
		) {
			canReply = true;
		} else {
			const isMentioned = Boolean(
				(viewerMentionRegex && post.content && viewerMentionRegex.test(post.content)) ||
				(viewerNumericHashtagRegex && post.content && viewerNumericHashtagRegex.test(post.content)) ||
				(viewerMentionRegex && rootPost.content && viewerMentionRegex.test(rootPost.content)) ||
				(viewerNumericHashtagRegex && rootPost.content && viewerNumericHashtagRegex.test(rootPost.content))
			);
			if (effectiveReplyControl === 'mentioned' || effectiveReplyControl === 'mentioned_only') {
				canReply = isMentioned;
			} else if (effectiveReplyControl === 'following' || effectiveReplyControl === 'following_or_mentioned') {
				canReply = isMentioned ||
					authorsFollowingViewer.has(Number(rootPost.userId)) ||
					authorsFollowingViewer.has(Number(post.userId));
			}
		}

		const ageFields = ageFieldsForPost(post, authorId, ageViewerUser, normalizedViewerId, ageDisplay);
		if (ageFields.age_penalty === 'hide') {
			// 年齢制限で見せない投稿はサーバー側で除外し、存在自体を秘匿する。
			visitingPostIds.delete(postId);
			return null;
		}

		const brief = getBriefUser(author);
		// 投票アタッチメントには、集計済みの投票データをその場で結び付ける。
		const serializedAttachments = (Array.isArray(base.attachments) ? base.attachments : []).map((attachment) => {
			if (attachment && attachment.type === 'poll' && attachment.poll_id !== undefined) {
				return { ...attachment, poll: pollsById.get(String(attachment.poll_id)) || null };
			}
			return attachment;
		});
		const isArticle = post.isArticle === true;
		const preview = isArticle ? articlePreview(post) : null;
		const fullArticle = options.fullArticle === true && depth === 0;
		const serialized = {
			...base,
			visibility: post.visibility ?? 'public',
			isArticle,
			articleTitle: isArticle ? (post.articleTitle ?? null) : null,
			...(isArticle ? {
				articlePreview: preview,
				...(!fullArticle ? { content: preview, view_content: preview } : {}),
			} : {}),
			attachments: serializedAttachments,
			// 年齢による mask は通常のクッションと区別がつかないよう mask へ畳む。
			mask: !!base.mask || ageFields.age_penalty === 'mask',
			mask_reason: (!!base.mask || ageFields.age_penalty === 'mask') ? (base.mask_reason || null) : null,
			language: base.language ?? null,
			group_id: post.groupId ?? post.group_id ?? null,
			scheduled_at: post.scheduledAt ?? post.scheduled_at ?? null,
			group_announcement: Boolean(post.groupAnnouncement ?? post.group_announcement),
			group: (() => {
				const group = groupsById.get(String(post.groupId ?? post.group_id));
				if (!group) return null;
				return {
					id: group.id,
					name: group.name,
					icon_data: group.iconData ?? group.icon_data ?? null,
					can_moderate: groupModeratorById.get(String(group.id)) === true,
				};
			})(),
			user: brief,
			author: brief,
			reply_control: effectiveReplyControl,
			can_reply: canReply,
			private: isPrivatePost(post, author),
			repost_to: effectiveRepostTo,
			reply_to_post: replyToPost,
			reposted_post: repostedPost,
			like_count: Number(metric.like_count || 0),
			star_count: Number(metric.star_count || 0),
			reply_count: Number(metric.reply_count || 0),
			repost_count: Number(metric.repost_count || 0),
			impression_view_count: Number(metric.impression_view_count || 0),
			impression_reaction_count: Number(metric.impression_reaction_count || 0),
			impression_detail_count: Number(metric.impression_detail_count || 0),
			impression_count: averageEngagementCount(
				metric.impression_view_count,
				metric.impression_reaction_count,
				metric.impression_detail_count,
			),
			impression_raw_count: Number(metric.impression_raw_count || 0),
			liked_by_me: !!metric.liked_by_me,
			starred_by_me: !!metric.starred_by_me,
			...(currentUserId == null || metric.reposted_by_me !== undefined
				? { reposted_by_me: Boolean(metric.reposted_by_me) } : {}),
			// コミュニティノート公開時の推薦スコア減衰。キャッシュ対象外の値なので
			// 毎回投稿から読み直す。
			recommendation_penalty: Math.max(0, Math.min(1, Number(post.recommendation_penalty ?? post.recommendationPenalty) || 0)),
			age_rating: ageFields.age_rating,
			community_notes: noteSummariesByPostId.get(postId)?.notes || [],
			community_notes_eligible: noteSummariesByPostId.get(postId)?.eligible || false,
		};
		// 判定は返却した本文・表示されるマスク理由にのみ結び付ける。
		// 記事プレビューや非公開の本文に元データのヒントを漏らさない。
		Object.assign(serialized, translationNoopHints(serialized.content, serialized.mask_reason));
		if (lightPayload) {
			delete serialized.user;
			delete serialized.view_content;
			delete serialized.impression_view_count;
			delete serialized.impression_reaction_count;
			delete serialized.impression_detail_count;
			if (serialized.author) {
				const lightAuthor = { ...serialized.author };
				delete lightAuthor.group_badges;
				serialized.author = lightAuthor;
			}
		}
		visitingPostIds.delete(postId);
		return serialized;
	}

	// Display ranks and group badges must be attached before composing authors,
	// but they do not block any of the visibility-gated post lookups above.
	await badgesTask;
	const serializedPosts = initialPosts.map((post) => compose(post)).filter(Boolean);
	recordSerializedImpressions(db, serializedPosts, currentUserId, options);
	return serializedPosts;
}

// 返した投稿は「表示された」ものとして数える。詳細として開いた投稿だけは
// detail 経路に分け、埋め込みの元投稿も表示に含める。
// 生の表示回数はログイン状態や投稿者を問わず、返した投稿すべてに加算する。
function recordSerializedImpressions(db, serializedPosts, currentUserId, options) {
	const skipPostId = Number(options?.impressionSkipPostId) || null;
	const allTargets = [];
	for (const post of serializedPosts) {
		if (!post || post.unknown) continue;
		if (Number(post.id) !== skipPostId) allTargets.push(post);
		if (post.reposted_post && !post.reposted_post.unknown) {
			allTargets.push(post.reposted_post);
		}
	}
	if (allTargets.length > 0) {
		recordRawImpressionsInBackground(db, allTargets, options?.viewerKey ?? null);
	}
	const viewerId = Number(currentUserId);
	if (!Number.isSafeInteger(viewerId) || viewerId <= 0) return;
	const detailPostId = Number(options?.impressionDetailPostId) || null;
	const viewTargets = [];
	const detailTargets = [];
	for (const post of serializedPosts) {
		if (!post || post.unknown) continue;
		const targets = Number(post.id) === detailPostId ? detailTargets : viewTargets;
		if (Number(post.id) !== skipPostId) targets.push(post);
		if (post.reposted_post && !post.reposted_post.unknown) {
			targets.push(post.reposted_post);
		}
	}
	if (viewTargets.length > 0) {
		recordPostImpressionsInBackground(db, viewerId, 'view', viewTargets);
	}
	if (detailTargets.length > 0) {
		recordPostImpressionsInBackground(db, viewerId, 'detail', detailTargets);
	}
}

async function serializePost(
	db,
	post,
	currentUserId = null,
	depth = 0,
	publicUrl = null,
	knownViewer = null,
	options = {},
) {
	if (!post) return null;
	const [serialized] = await serializePostsBatch(
		db,
		[post],
		currentUserId,
		publicUrl,
		knownViewer,
		options?.visibilityContext ?? null,
		options,
	);
	return serialized || null;
}

async function serializeReply(db, post, currentUserId = null, publicUrl = null) {
	if (!post || !(await canViewPost(db, post, currentUserId))) return null;
	const [author, parent, replyViewer] = await Promise.all([
		db.getUserById ? db.getUserById(post.userId) : null,
		post.replyTo && db.getPostById ? db.getPostById(post.replyTo) : null,
		currentUserId != null && Number(post.age_rating ?? post.ageRating ?? 0) > 0 && db.getUserById ? db.getUserById(currentUserId) : null,
	]);
	const parentVisible = parent && await canViewPost(db, parent, currentUserId);
	const replyToUser = parentVisible && db.getUserById ? await db.getUserById(parent.userId) : null;

	const ageFields = ageFieldsForPost(post, post.userId, replyViewer, currentUserId);
	if (ageFields.age_penalty === 'hide') return null;

	const serialized = {
			id: post.id,
			userid: post.userId,
				content: post.isArticle ? articlePreview(post) : post.content,
				visibility: post.visibility ?? 'public',
				isArticle: post.isArticle === true,
				articleTitle: post.articleTitle ?? null,
				tags: Array.isArray(post.tags) ? post.tags : [],
				genres: Array.isArray(post.genres) ? post.genres : [],
				mask: !!post.mask || ageFields.age_penalty === 'mask',
				mask_reason: (!!post.mask || ageFields.age_penalty === 'mask') ? (post.mask_reason ?? post.maskReason ?? null) : null,
				language: post.language ?? null,
			lock: !!post.lock,
			announcement: !!post.announcement,
			age_rating: ageFields.age_rating,
			private: isPrivatePost(post, author),
			attachments: post.attachments || [],
		reply_id: post.replyTo || null,
		repost_to: post.repostTo || null,
		created_at: post.createdAt,
		author_id: author ? author.id : null,
		author_nyaitter_id: author ? getUserNyaitterId(author) : null,
		author_name: author ? author.name : '',
		author_icon_data: author ? author.icon_data : null,
		author_admin: author ? !!author.admin : false,
		author_verify: author ? !!author.verify : false,
		reply_to_user_id: replyToUser ? replyToUser.id : null,
		reply_to_user_nyaitter_id: replyToUser ? getUserNyaitterId(replyToUser) : null,
		reply_to_user_name: replyToUser ? replyToUser.name : null,
	};
	Object.assign(serialized, translationNoopHints(serialized.content, serialized.mask_reason));
	return serialized;
}

async function serializePostsByIds(
	db,
	postIds,
	currentUserId = null,
	publicUrl = null,
	knownViewer = null,
	knownVisibilityContext = null,
	options = {},
) {
	const posts = await fetchPostsByIds(db, postIds);
	const byId = new Map(posts.map((post) => [Number(post.id), post]));
	const ordered = (postIds || []).map((id) => byId.get(Number(id))).filter(Boolean);
	return serializePostsBatch(
		db,
		ordered,
		currentUserId,
		publicUrl,
		knownViewer,
		knownVisibilityContext,
		options,
	);
}

module.exports = {
	serializeUser,
	serializeUserBrief,
	attachGroupBadgesToUsers,
	invalidateUserBriefCache,
	clearUserBriefCache,
	invalidateImmutablePostCache,
	clearImmutablePostCache,
	serializePublicProfile,
	serializeNotification,
	serializeNotifications,
	serializePost,
	serializeReply,
	serializePostsBatch,
	serializePostsByIds,
	fetchPostsByIds,
	hydratePostIds,
};
