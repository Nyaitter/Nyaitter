const { targetFeatures, rankValue } = require('../../utils/relatedPostRank');
const { readValueEvidence } = require('../../utils/recommendationValue');
const { normalizeGroupMemberPageOptions, matchesGroupMember, compareGroupMemberships, membershipPage } = require('../../utils/groupMemberPage');
const { SYSTEM_USERS, isUserId, isOrdinaryUserId, assertOrdinaryUserId, shouldImportUserRow } = require('../../utils/userIds');
const { assertTimelineTab } = require('../../utils/timelineTabs');
const { readPostOptions, visibilityDependencies, hasRestrictedVisibility } = require('../../utils/postOptions');
const { classifySearchWindow, reactionTable } = require('../../utils/orderedSearchWindow');
const { NYAX_USER_BADGE } = require('../../utils/nyaxUserBadge');
const { TENURE_REWARD_ID, isRewardRevoked } = require('../../utils/rewardBadgeState');
const { matchesPostSearch, matchesSearchAuthor } = require('../../utils/postSearchQuery');
const { FIRST_POST, awardPublishedPost, DEFAULT_REWARD_SUMMARY } = require('../../utils/accountBadges');
const { rewardBadgeNotification } = require('../../utils/rewardBadgeNotification');
const DatabaseAdapter = require('./DatabaseAdapter');
const { formatFollowPage, matchesFollowCard, decodeFollowSearchCursor } = require('./followPage');
const config = require('../../config');
const crypto = require('crypto');
const MemoryAttachmentCleanup = require('./MemoryAttachmentCleanup');
const { draftAttachmentKeys } = require('../../utils/postDrafts');
const {
	formatNyaitterId,
	getUserNyaitterId,
} = require('../../utils/nyaitterAddress');
const { normalizeTarget, normalizeNotificationActors, mergeNotificationActors } = require('../../utils/notification');
const { normalizeBlockList } = require('../../utils/blockList');
const { dmReactionTarget, sameDmReactionTarget, updateDmReactions } = require('../../utils/dmReactions');
const { stageSettings } = require('../../services/CallService');
const { readAuthorExposure, readCandidateReactionIds, opportunityAuthors, LOOKBACK_DAYS, LOW_EXPOSURE_REFERENCE } = require('../../utils/authorOpportunity');
const { scoreRecommendedPosts, buildAffinityProfile, recommendationTrustScore } = require('../../utils/recommendation');
const { normalizePostGenres, genreAffinityKeys } = require('../../services/PostGenreService');
const { normalizeDmReactions, applyDmReaction } = require('../../utils/dmReactions');
const { isAgeFeaturesActive } = require('../../services/AgeEstimateService');
const { extractViewContent, EXTRACTION_VERSION } = require('../../utils/viewContent');
const { normalizeScheduledOrigin } = require('../../utils/scheduledPostOrigin');
const { buildTrendingTags } = require('../../utils/trendingTags');
const { isIndexableUser, isIndexablePost } = require('../../utils/seoVisibility');
const { isHashtagQuery, searchHashtagsInRows } = require('../../utils/hashtagSearch');
const { findRelatedWords, TagRelationsCache, RELATIONS_CORPUS_LIMIT } = require('../../utils/relatedWords');
const RoaringBitmap = require('../../utils/roaringBitmap');
const RECENT_VIEWS_MAX = 1000;
const { isFuzzyMatch, calculateStringSimilarity } = require('../../utils/fuzzySearch');
const { encodePostCursor, decodePostCursor } = require('../../utils/postCursor');
const { parseUserSearchQuery, allowsSystemUserSearch, resolveGroupSearchQuery, matchesUserSearch, matchesGroupSearch } = require('../../utils/userGroupSearchQuery');

function filterHubRecords(records, { ownerId = null, likedById = null, query = null } = {}) {
	const needle = query ? String(query).toLowerCase() : null;
	return records.filter((record) => (ownerId == null || record.ownerId === ownerId)
		&& (likedById == null || (record.likedBy || []).includes(likedById))
		&& (!needle || [record.name, record.summary, record.ownerName]
			.some((value) => String(value || '').toLowerCase().includes(needle))));
}

function hubRecommendedScore(record, now) {
	const ageMs = now - Number(record.createdAt || 0);
	const recencyBonus = ageMs < 7 * 24 * 60 * 60 * 1000 ? 3 : ageMs < 30 * 24 * 60 * 60 * 1000 ? 1 : 0;
	return (Array.isArray(record.likedBy) ? record.likedBy.length : 0) + recencyBonus;
}

function pageHubRecords(records, filters = {}) {
	const limit = Math.max(1, Math.min(Number(filters.limit) || 100, 200));
	const offset = Math.max(0, Number(filters.offset) || 0);
	const now = Date.now();
	const byIdDesc = (a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
	const sorted = [...records].sort((a, b) => {
		if (filters.sort === 'popular') {
			return (b.likedBy?.length || 0) - (a.likedBy?.length || 0) || b.createdAt - a.createdAt || byIdDesc(a, b);
		}
		if (filters.sort === 'latest') {
			return b.createdAt - a.createdAt || byIdDesc(a, b);
		}
		return hubRecommendedScore(b, now) - hubRecommendedScore(a, now) || b.createdAt - a.createdAt || byIdDesc(a, b);
	});
	return { items: sorted.slice(offset, offset + limit), hasMore: sorted.length > offset + limit };
}

const designatedCustody = new WeakMap();

function syncDesignatedCustody(resource, fields, previousOwner, owner, previousValues) {
	const held = designatedCustody.get(resource) || new Map();
	for (const field of fields) {
		const key = resource[field];
		if (!key || key !== previousValues[field]) {
			held.delete(field);
		} else if (Number(previousOwner) !== Number(owner)
			&& /^attachments\/\d+\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key)
			&& key.split('/')[1] === String(previousOwner)) {
			held.set(field, key);
		}
	}
	if (held.size) designatedCustody.set(resource, held);
	else designatedCustody.delete(resource);
}

function updateDmCustody(dm, previousOwner, previousImage) {
	syncDesignatedCustody(dm, ['icon_data'], previousOwner, dm.host_id, { icon_data: previousImage });
}

class InMemoryAdapter extends DatabaseAdapter {
	supportsNotificationCursor = true;
	async findOperatorRewardBadges(query) {
		return [...(this.extensionBadges || [])]
			.filter(([id, badge]) => id === query || badge.name === query)
			.sort(([a], [b]) => Number(b === query) - Number(a === query))
			.slice(0, 2).map(([id, { name, summary, flavor }]) => ({ id, name, summary, flavor }));
	}

	async applyOperatorRewardBadge({ id, userId, badgeId, operation, actor, award, expected, createdAt }) {
		const user = this.users.get(userId);
		const rewards = user?.reward_badges || [];
		if (!user || user.account_operation || JSON.stringify(rewards) !== JSON.stringify(expected)
			|| String(user.created_at ?? user.createdAt ?? null) !== String(createdAt)) return false;
		user.reward_badges = rewards.filter(b => b !== badgeId && b?.id !== badgeId && b?.revoked_reward !== badgeId);
		if (operation === 'revoke') user.reward_badges.push({ revoked_reward: badgeId });
		else if (award) user.reward_badges.push(award);
		this.operatorRewardBadgeActions ??= [];
		this.operatorRewardBadgeActions.push({ id, userId, badgeId, operation, actor, createdAt: new Date() });
		if (award) await this.createNotification(rewardBadgeNotification(userId, { id: badgeId, name:
			badgeId === FIRST_POST.id ? FIRST_POST.title : badgeId === NYAX_USER_BADGE.id ? NYAX_USER_BADGE.title : award.name,
		}));
		return true;
	}

	async createExtensionBadge({ id, name, keyId, summary = DEFAULT_REWARD_SUMMARY, flavor = null }) {
		this.extensionBadges ??= new Map();
		const existing = this.extensionBadges.get(id);
		if (existing && (existing.name !== name || existing.summary !== summary || existing.flavor !== flavor)) return null;
		if (!existing) this.extensionBadges.set(id, { name, summary, flavor, createdBy: keyId, createdAt: new Date() });
		return { id, name, summary, flavor };
	}

	async grantExtensionBadge({ id, userId, keyId }) {
		const badge = this.extensionBadges?.get(id);
		const user = this.users.get(userId);
		if (!badge || !user || user.account_operation || isRewardRevoked(user, id)) return false;
		user.reward_badges ??= [];
		if (!user.reward_badges.some(b => b?.id === id)) {
			this.extensionBadgeGrants ??= [];
			this.extensionBadgeGrants.push({ id, userId, grantedBy: keyId, grantedAt: new Date() });
			user.reward_badges.push({
				id, type: 'reward', name: badge.name, summary: badge.summary, ...(badge.flavor ? { flavor: badge.flavor } : {}),
			});
			await this.createNotification(rewardBadgeNotification(userId, { id, name: badge.name }));
		}
		return true;
	}

	async createExtensionLinkRequest(row) {
		this.extensionLinkRequests ??= new Map();
		this.extensionLinkRequests.set(row.id, { ...row, created_at: new Date() });
	}

	_pendingExtensionLink(id, userId) {
		const row = this.extensionLinkRequests?.get(id);
		return row?.user_id === userId && !row.consumed_at && Date.parse(row.expires_at) > Date.now() ? row : null;
	}

	async getExtensionLinkRequest(id, userId) {
		return this._pendingExtensionLink(id, userId);
	}

	async consumeExtensionLinkRequest(id, userId) {
		const row = this._pendingExtensionLink(id, userId);
		if (!row) return false;
		row.consumed_at = new Date();
		return true;
	}

	async releaseExtensionLinkRequest(id, userId) {
		const row = this.extensionLinkRequests?.get(id);
		if (row?.user_id === userId) row.consumed_at = null;
	}

	async createModLog(input) {
		const m = require('./modLogs'); const row = m.normalizeRecord(input, crypto.randomUUID());
		(this.modLogs ||= []);
		const existing = this.modLogs.find((item) => item.id === row.id);
		if (existing) {
			if (!m.sameRecord(existing, row)) throw new Error('Mod log ID conflict');
			return { ...existing };
		}
		this.modLogs.push(row); return { ...row };
	}
	async searchModLogs(input = {}) {
		const m = require('./modLogs'); const f = m.normalizeFilters(input);
		const rows = (this.modLogs || []).filter(row => m.fields.every(k => f[k] === undefined || row[k] === f[k])
			&& (!f.from || row.createdAt >= f.from) && (!f.to || row.createdAt <= f.to)
			&& (!f.beforeTime || row.createdAt < f.beforeTime || (row.createdAt === f.beforeTime && row.id < f.beforeId)))
			.sort((a, b) => a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : (a.createdAt < b.createdAt ? 1 : -1))
			.slice(0, f.limit + 1).map(row => ({ ...row }));
		return m.page(rows, f.limit);
	}
	async getHubEmojiSets(filters = {}) {
		const { items, hasMore } = pageHubRecords(filterHubRecords(this.hubEmojiSets || [], filters), filters);
		return { items: items.map((record) => structuredClone(record)), hasMore };
	}
	async getHubEmojiSet(id) {
		const record = (this.hubEmojiSets || []).find((entry) => entry.id === id);
		return record ? structuredClone(record) : null;
	}
	async getHubEmojiSetsByIds(ids) {
		const wanted = new Set(ids || []);
		return (this.hubEmojiSets || []).filter((entry) => wanted.has(entry.id)).map((record) => structuredClone(record));
	}
	async createHubEmojiSet(record) {
		this.attachmentCleanup.check(record);
		(this.hubEmojiSets ||= []);
		if (this.hubEmojiSets.some((entry) => entry.id === record.id)) throw new Error('Hub emoji set ID conflict');
		this.hubEmojiSets.push(structuredClone(record));
		return structuredClone(record);
	}
	async updateHubEmojiSet(record) {
		this.attachmentCleanup.check(record);
		const index = (this.hubEmojiSets || []).findIndex((entry) => entry.id === record.id);
		if (index < 0) return null;
		this.hubEmojiSets[index] = structuredClone(record);
		return structuredClone(record);
	}
	async deleteHubEmojiSet(id) {
		const index = (this.hubEmojiSets || []).findIndex((entry) => entry.id === id);
		if (index < 0) return false;
		this.hubEmojiSets.splice(index, 1);
		return true;
	}
	async getHubThemes(filters = {}) {
		const { items, hasMore } = pageHubRecords(filterHubRecords(this.hubThemes || [], filters), filters);
		return { items: items.map((record) => structuredClone(record)), hasMore };
	}
	async getHubTheme(id) {
		const record = (this.hubThemes || []).find((entry) => entry.id === id);
		return record ? structuredClone(record) : null;
	}
	async createHubTheme(record) {
		(this.hubThemes ||= []);
		if (this.hubThemes.some((entry) => entry.id === record.id)) throw new Error('Hub theme ID conflict');
		this.hubThemes.push(structuredClone(record));
		return structuredClone(record);
	}
	async updateHubTheme(record) {
		const index = (this.hubThemes || []).findIndex((entry) => entry.id === record.id);
		if (index < 0) return null;
		this.hubThemes[index] = structuredClone(record);
		return structuredClone(record);
	}
	async deleteHubTheme(id) {
		const index = (this.hubThemes || []).findIndex((entry) => entry.id === id);
		if (index < 0) return false;
		this.hubThemes.splice(index, 1);
		return true;
	}
	async getHubPocketSetIds(userId) {
		return [...(this.hubPocketSets?.get(userId) || [])];
	}
	async addHubPocketSets(userId, setIds) {
		this.hubPocketSets ||= new Map();
		const current = this.hubPocketSets.get(userId) || [];
		for (const setId of setIds || []) {
			if (!current.includes(setId)) current.push(setId);
		}
		this.hubPocketSets.set(userId, current);
		return [...current];
	}
	async removeHubPocketSet(userId, setId) {
		const current = (this.hubPocketSets?.get(userId) || []).filter((id) => id !== setId);
		this.hubPocketSets ||= new Map();
		this.hubPocketSets.set(userId, current);
		return [...current];
	}
	async getHubPocketEmojiSets(userId, filters = {}) {
		const pocketIds = new Set(this.hubPocketSets?.get(userId) || []);
		const records = (this.hubEmojiSets || []).filter((record) => pocketIds.has(record.id));
		const { items, hasMore } = pageHubRecords(filterHubRecords(records, { query: filters.query }), filters);
		return { items: items.map((record) => structuredClone(record)), hasMore };
	}
	async findTranslationByHash(sourceHash, targetLanguage) {
		const row = (this.translations || new Map()).get(`${sourceHash}|${targetLanguage}`);
		return row ? { ...row } : null;
	}
	async findTranslationCandidates({ targetLanguage, sourceLanguage = null, terms = [], termCount = 0, minLength = 0, maxLength = Number.MAX_SAFE_INTEGER } = {}) {
		if (!terms.length) return [];
		const sharedByKey = new Map();
		for (const term of terms) {
			for (const key of (this.translationTerms || new Map()).get(term) || []) {
				sharedByKey.set(key, (sharedByKey.get(key) || 0) + 1);
			}
		}
		const min = Number(minLength) || 0;
		const max = Number(maxLength) || Number.MAX_SAFE_INTEGER;
		return [...sharedByKey.entries()]
			.map(([key, shared]) => ({ row: (this.translations || new Map()).get(key), shared }))
			.filter(({ row, shared }) => row
				&& row.targetLanguage === String(targetLanguage)
				&& (!sourceLanguage || row.sourceLanguage === String(sourceLanguage))
				&& row.sourceNormalized.length >= min
				&& row.sourceNormalized.length <= max
				&& shared * 10 >= 3 * ((Number(termCount) || 0) + row.bigramCount))
			.sort((a, b) => b.shared - a.shared)
			.slice(0, 50)
			.map(({ row }) => ({ ...row }));
	}
	async saveTranslation(record) {
		const row = {
			sourceText: String(record.sourceText),
			sourceNormalized: String(record.sourceNormalized || ''),
			bigramCount: Number(record.bigramCount) || 0,
			sourceLanguage: String(record.sourceLanguage),
			targetLanguage: String(record.targetLanguage),
			translatedText: String(record.translatedText),
		};
		const key = `${record.sourceHash}|${row.targetLanguage}`;
		(this.translations ||= new Map());
		(this.translationTerms ||= new Map());
		(this.translationCreatedAt ||= new Map());
		if (this.translations.has(key)) {
			for (const keys of this.translationTerms.values()) keys.delete(key);
		} else {
			this.translationCreatedAt.set(key, Date.now());
		}
		this.translations.set(key, row);
		for (const term of Array.isArray(record.terms) ? record.terms : []) {
			if (!this.translationTerms.has(term)) this.translationTerms.set(term, new Set());
			this.translationTerms.get(term).add(key);
		}
		return { ...row };
	}
	constructor() {
		super();
		this.rewardBadgeNotificationEpoch = new Date();
		this.rewardTenureNotifications = new Map();
		this.attachmentCleanup = new MemoryAttachmentCleanup(this);
		this.postDrafts = new Map();
		this.attachmentSources = new Map(); // storageKey -> { userId, kind, sourceId, sourceName, ... }
		this.users = new Map(); // id -> user
		this.retiredUserIds = new Set();
		this.postAgeEstimates = new Map(); // postId -> { post_id, user_id, band, created_at }
		this.scidToId = new Map(); // scid -> id
		this.handleToId = new Map();
		for (const system of Object.values(SYSTEM_USERS)) {
			this.users.set(system.id, { ...system, settings: {}, block: [], reward_badges: [], created_at: new Date() });
			this.handleToId.set(system.handle_id.toLowerCase(), system.id);
		} // lower(handle_id) -> id
					this.sessions = new Map(); // token -> { userId, expiresAt, ... }
			this.trustedLoginIps = new Map(); // `${userId}:${ipHash}` -> trust record
			this.loginApprovals = new Map(); // approvalId -> pending login approval
			this.deviceLoginRequests = new Map(); // requestId -> device login request
			this.accountRecoveryRequests = new Map(); // recoveryId -> account recovery request
			this.blockedLoginIps = new Map(); // `${userId}:${ipHash}` -> permanent IP block
			this.botTokens = new Map(); // tokenId -> { userId, tokenHash, name, ... }
		this.posts = new Map();
		this.translations = new Map(); // `${sourceHash}|${targetLanguage}` -> translation record
		this.translationTerms = new Map(); // bigram -> Set of translation keys
		this.postEvents = new Map();
		this.nextPostEventId = 1;
		this.groups = new Map(); // groupId -> group
		this.groupRoles = new Map(); // roleId -> role
		this.groupRoleIdsByGroup = new Map(); // groupId -> Set(roleId)
		this.groupMemberships = new Map(); // `${groupId}:${userId}` -> membership
		this.groupMemberIdsByGroup = new Map(); // groupId -> Set(userId)
		this.groupIdsByUser = new Map(); // userId -> Set(groupId)
		this.groupInvites = new Map(); // inviteId -> invite
		this.groupJoinRequests = new Map(); // requestId -> request
		// 投稿読み取りを投稿総数に比例させないための補助インデックス。
		this.postIdsNewest = []; // newest -> oldest
		this.postIdsByUser = new Map(); // userId -> newest -> oldest post IDs
		this.groupPostIdsByGroup = new Map(); // groupId -> newest -> oldest post IDs
		this.groupAnnouncementPostIdsByGroup = new Map(); // groupId -> newest -> oldest post IDs
		this.repostsByPost = new Map(); // postId -> Set(userId)
		this.repostsByUser = new Map(); // userId -> Set(postId)
		this.repostPostsBySource = new Map();
		this.recommendationPostsByAuthor = new Map();
		this.userPostCount = new Map(); // userId -> count
		this.replyIdsByParent = new Map(); // parent post ID -> newest -> oldest reply IDs
		this.replyCountByParent = new Map(); // post ID -> direct/indirect descendant reply count
		this.likeCountByPost = new Map();
		this.starCountByPost = new Map();
		this.repostCountByPost = new Map();
		this.impressionSketches = new Map(); // postId -> { view, reaction, detail: RoaringBitmap }
		this.recentViews = new Map(); // userId -> Map(postId -> viewedAt), newest last
		this.impressionCountsByPost = new Map(); // postId -> { view, reaction, detail }
		this.likes = new Map(); // `${userId}:${postId}` -> reaction timestamp or null
		this.likedUserIdsByPost = new Map();
		this.starredUserIdsByPost = new Map();
		this.stars = new Map();
		this.collections = new (require('./MemoryCollections'))(this);
		this.likedPostIdsByUser = new Map(); // userId -> Set(postId)
		this.starredPostIdsByUser = new Map(); // userId -> Set(postId)
		this.userKeywordAffinityByUser = new Map(); // userId -> Map(keyword -> { score, updatedAt })
		this.userGenreAffinityByUser = new Map(); // userId -> Map(genreKey -> { score, updatedAt })
		this.postFeedbackByUser = new Map(); // userId -> Map(postId -> kind)



		this.dmChannels = new Map(); // channelId -> { id, participants, messages, ... }
		this.groupDms = new Map(); // dmId -> { id, title, member, host_id, time, post, unread }
		this.groupDmSendRequests = new Map();
		this.supportsGroupDmSendIdempotency = true;
		this.groupDmIdsByMember = new Map(); // userId -> Set(dmId)
		this.groupDmUnreadTotalByMember = new Map(); // userId -> unread total
		this.dmE2EKeys = new Map(); // userId -> { public_key, wrapped_private_key, salt, kdf_params, version, created_at, updated_at }
		this.dmE2ESessionState = new Map(); // `${userId}:${sessionHash}` -> { failures, locked, pending_verifier, pending_expires_at, proved_version }
		this.dmConversationKeys = new Map(); // `${dmId}:${version}:${userId}` -> { dm_id, version, user_id, wrapped_key, wrapper_public_key, created_at }
		this.dmConversationKeyVersions = new Set(); // `${dmId}:${version}`
		this.polls = new Map(); // pollId -> poll
		this.pollVotes = new Map(); // voteId -> vote
		this.pollVoteIdsByPoll = new Map(); // pollId -> Set(voteId)
		this.nextPollId = 1;
		this.nextPollVoteId = 1;

		this.communityNotes = new Map(); // noteId -> note
		this.noteIdsByPost = new Map();
		this.noteCreationDaysByUser = new Map();
		this.noteRatingUsersByNote = new Map();
		this.noteDistributionUsersByNote = new Map();
		this.noteRatings = new Map(); // `${noteId}:${userId}` -> rating
		this.noteRatingReasons = new Map(); // `${noteId}:${userId}:${code}` -> rating reason
		this.noteReasonTags = new Map(); // `${noteId}:${side}:${code}` -> tag
		this.noteReasonTagDefs = this._loadNoteReasonTagDefs(); // code -> definition
		this.noteRatingRequests = new Map();
		this.noteDistributions = new Map(); // `${noteId}:${userId}` -> distribution
		this.nextCommunityNoteId = 1;

		this.followerHistoryStart = new Date().toISOString().slice(0, 10);
		this.followerDailyChanges = new Map();
		this.follows = new Map(); // `${followerId}:${followingId}` -> true
		this.userMutes = new Map(); // userId -> Set(mutedUserId)
		this.followingIdsByUser = new Map(); // followerId -> Set(followingId)
		this.followerIdsByUser = new Map(); // followingId -> Set(followerId)
			this.notifications = new Map(); // userId -> [notification]
			this.notificationsById = new Map(); // notificationId -> notification
			this.unreadNotificationCounts = new Map(); // userId -> unread count
			this.moderationReports = new Map(); // reportId -> report record
			this.nextModerationReportId = 1;
			this.pushSubscriptions = new Map(); // userId -> Map(endpoint -> subscription)
		this.reposts = new Map(); // `${userId}:${postId}` -> true
		this.pinnedPosts = new Map(); // `${userId}:${postId}` -> true
		this.nextPostId = 1;
		this.nextNotificationId = 1;
		this.nextDmId = 1;
		this.logs = []; // { scratch_id, nyaitter_id, masked_ip_uuid, log_time }
		this.modLogs = [];

		this.externalAuthToId = new Map(); // `${provider}:${external_id}` -> id
		this.userAuthProviders = new Map(); // id -> { id, userId, provider, providerUserId, providerProfile, createdAt }
		this.authProviderLookup = new Map(); // `${provider}:${providerUserId}` -> providerRecordId
		this.nextAuthProviderId = 1;

		this.authorizedApps = new Map(); // id -> record
		this.authorizedAppLookup = new Map(); // `${userId}:${appId}:${appTokenHash}` -> id
		this.authorizedAppByAccessTokenId = new Map(); // accessTokenId -> id
		this.nextAuthorizedAppId = 1;

		this.spaces = new Map(); // spaceId -> space
		this.spaceChannels = new Map(); // channelId -> channel
		this.spaceMembers = new Map(); // `${spaceId}:${userId}` -> member
		this.spaceMessages = new Map(); // messageId -> message
		this.nextSpaceMessageId = 1;

		this.connectInstances = new Map(); // instanceId -> instance
		this.connectParticipants = new Map(); // `${instanceId}:${userId}` -> participant
	}

	async exportDataSnapshot() {
		const { createSnapshot } = require('../../services/DataMigrationService');
		const rows = {
			...this.collections.exportRows(),
			users: [...this.users.values()],
			post_drafts: [...this.postDrafts.values()].map(({ viewerId, postingUserId, record }) => ({
				viewer_id: viewerId, posting_user_id: postingUserId, revision: record.revision, state: record.state,
			})),
			retired_user_ids: [...this.retiredUserIds].map((id) => ({ id })),
			user_auth_providers: [...this.userAuthProviders.values()],
			spaces: [...this.spaces.values()],
			space_channels: [...this.spaceChannels.values()],
			space_members: [...this.spaceMembers.values()],
			space_messages: [...this.spaceMessages.values()],
			sessions: [...this.sessions.values()],
			trusted_login_ips: [...this.trustedLoginIps.values()],
			login_approvals: [...this.loginApprovals.values()],
			device_login_requests: [...this.deviceLoginRequests.values()],
			account_recovery_requests: [...this.accountRecoveryRequests.values()],
			blocked_login_ips: [...this.blockedLoginIps.values()],
			bot_tokens: [...this.botTokens.values()],
							posts: [...this.posts.values()],
			post_age_estimates: [...this.postAgeEstimates.values()],
				groups: [...this.groups.values()],
				group_roles: [...this.groupRoles.values()],
				group_memberships: [...this.groupMemberships.values()],
				group_invites: [...this.groupInvites.values()],
				group_join_requests: [...this.groupJoinRequests.values()],

			likes: [...this.likes.entries()].map(([key, created_at]) => {
				const [user_id, post_id] = key.split(':').map(Number);
				return { user_id, post_id, created_at };
			}),
			stars: [...this.stars.entries()].map(([key, created_at]) => {
				const [user_id, post_id] = key.split(':').map(Number);
				return { user_id, post_id, created_at };
			}),
			reposts: [...this.reposts.entries()].map(([key, created_at]) => {
				const [user_id, post_id] = key.split(':').map(Number);
				return { user_id, post_id, created_at };
			}),
			pinned_posts: [...this.pinnedPosts.entries()].map(([key, created_at]) => {
				const [user_id, post_id] = key.split(':').map(Number);
				return { user_id, post_id, created_at };
			}),
			follows: [...this.follows.entries()].map(([key, created_at]) => {
				const [follower_id, following_id] = key.split(':').map(Number);
				return { follower_id, following_id, created_at };
			}),
			dm_channels: [...this.dmChannels.values()].map((channel) => ({
				id: channel.id,
				participants: channel.participants,
				created_at: channel.createdAt,
			})),
			dm_messages: [...this.dmChannels.values()].flatMap((channel) => (channel.messages || []).map((message) => ({
				id: message.id,
				channel_id: channel.id,
				sender_id: message.senderId,
				content: message.content,
				sent_at: message.sentAt,
				read_at: message.readAt,
			}))),
			group_dms: [...this.groupDms.values()],
			group_dm_send_requests: [...this.groupDmSendRequests.entries()].map(([key, value]) => {
				const [dm_id, sender_id, request_id] = JSON.parse(key);
				return { dm_id, sender_id, request_id, request_hash: value.hash, response_message: value.message };
			}),
							dm_e2e_keys: [...this.dmE2EKeys.entries()].map(([user_id, record]) => ({
					user_id,
					public_key: record.public_key,
					wrapped_private_key: record.wrapped_private_key || null,
					salt: record.salt || null,
					version: Number(record.version || 0),
					challenge: record.challenge || null,
					verifier: record.verifier || null,
					kdf_params: record.kdf_params || null,
					created_at: record.created_at,
					updated_at: record.updated_at,
				})),
				dm_conversation_keys: [...this.dmConversationKeys.values()],

			notifications: [...this.notificationsById.values()],
			push_subscriptions: [...this.pushSubscriptions.entries()].flatMap(([user_id, subscriptions]) => (
				[...subscriptions.values()].map((subscription) => ({ user_id, ...subscription }))
			)),
				moderation_reports: [...this.moderationReports.values()],
				mod_logs: this.modLogs,
				logs: this.logs,
				user_keyword_affinities: [...this.userKeywordAffinityByUser.entries()].flatMap(([user_id, affinities]) => (
					[...affinities.entries()].map(([keyword, entry]) => ({
						user_id,
						keyword,
						score: entry?.score ?? 0,
						updated_at: new Date(entry?.updatedAt ?? Date.now()).toISOString(),
					}))
				)),
				user_genre_affinities: [...this.userGenreAffinityByUser.entries()].flatMap(([user_id, affinities]) => (
					[...affinities.entries()].map(([genre, entry]) => ({
						user_id,
						genre,
						score: entry?.score ?? 0,
						updated_at: new Date(entry?.updatedAt ?? Date.now()).toISOString(),
					}))
				)),
				post_feedback: [...this.postFeedbackByUser.entries()].flatMap(([user_id, feedbacks]) => (
					[...feedbacks.entries()].map(([post_id, kind]) => ({
						user_id,
						post_id: Number(post_id),
						kind,
						created_at: new Date().toISOString(),
					}))
				)),
				polls: [...new Map([...this.polls.values()].map((poll) => [String(poll.id), poll])).values()],
				// poll_votes は投票ごとの一覧から集める。差し替え済みの古い行は含めない。
				poll_votes: [...new Map([...this.pollVoteIdsByPoll.values()]
					.flatMap((ids) => [...ids])
					.map((id) => this.pollVotes.get(id))
					.filter(Boolean)
					.map((vote) => [String(vote.id), vote])).values()],
				authorized_apps: [...this.authorizedApps.values()],
		};
		return createSnapshot('memory', rows);
	}

	async importDataSnapshot(snapshot, { replace = false } = {}) {
		const staged = Object.assign(Object.create(Object.getPrototypeOf(this)), this);
		const result = await staged._importDataSnapshot(snapshot, { replace });
		Object.assign(this, staged);
		this.collections.db = this;
		return result;
	}

	async _importDataSnapshot(snapshot, { replace = false } = {}) {
		if (replace !== true) throw new Error('Destination replacement requires replace=true');
		const { normalizeSnapshot } = require('../../services/DataMigrationService');
		const data = normalizeSnapshot(snapshot);
		if (data.tables.group_dms.length && !data.tables_present.includes('group_dm_send_requests')) throw new Error('DM snapshot is missing send request history');
		if (data.tables.group_dm_send_requests.length && data.tables.group_dms.some((dm) => !/^\d+$/.test(String(dm.id)))) throw new Error('Memory cannot import DM send requests for non-numeric conversation IDs');
		// スナップショットに含まれないテーブルは「未対応で省略された」とみなして保持する。
		// 旧形式のスナップショットで新テーブルを空にしてしまう事故を防ぐ。
		const included = new Set(data.tables_present || Object.keys(data.tables));
		const preserved = {};
		// ノート・評判系は移行対象外（excluded_tables）でスナップショットに決して
		// 含まれない。含まれないテーブルは保持するのがこの置換の原則なので、
		// 対象外だからといって無報告で消さず、状態を保持して結果で報告する。
		const NOTE_REPUTATION_FIELDS = [
			'communityNotes', 'noteIdsByPost', 'noteCreationDaysByUser', 'noteRatingUsersByNote',
			'noteDistributionUsersByNote', 'noteRatings', 'noteRatingReasons', 'noteReasonTags',
			'noteReasonTagDefs', 'noteDistributions', 'noteRatingRequests', 'nextCommunityNoteId', 'noteCreationClaims',
			'noteVoteAdmissions', 'noteSelectionKeys', 'reputationEvents', 'reputationDaily',
			'reputationProfiles', 'reputationNoticeClaims', 'reviewerOutcomeCandidates', 'reviewerOutcomeClaims',
		];
		const preservedNoteState = {};
		for (const field of NOTE_REPUTATION_FIELDS) {
			if (Object.prototype.hasOwnProperty.call(this, field)) preservedNoteState[field] = this[field];
		}
		if (!included.has('mod_logs')) preserved.mod_logs = this.modLogs;
		if (!included.has('account_recovery_requests')) preserved.account_recovery_requests = this.accountRecoveryRequests;
		if (!included.has('blocked_login_ips')) preserved.blocked_login_ips = this.blockedLoginIps;
		if (!included.has('polls')) preserved.polls = this.polls;
		if (!included.has('poll_votes')) preserved.poll_votes = this.pollVotes;
		if (!included.has('authorized_apps')) preserved.authorized_apps = this.authorizedApps;
		const preservedAttachmentSources = this.attachmentSources;
		if (!included.has('post_feedback')) preserved.post_feedback = this.postFeedbackByUser;
		if (!included.has('retired_user_ids')) preserved.retired_user_ids = this.retiredUserIds;
		if (!included.has('post_drafts')) preserved.post_drafts = this.postDrafts;
		if (!included.has('post_age_estimates')) preserved.post_age_estimates = this.postAgeEstimates;
		const empty = new InMemoryAdapter();
		Object.assign(this, empty);
		this.collections.db = this;
		this.collections.importRows(data.tables);
		Object.assign(this, preservedNoteState);
		if (preserved.account_recovery_requests) this.accountRecoveryRequests = preserved.account_recovery_requests;
		if (preserved.blocked_login_ips) this.blockedLoginIps = preserved.blocked_login_ips;
		if (preserved.polls) this.polls = preserved.polls;
		if (preserved.poll_votes) this.pollVotes = preserved.poll_votes;
		if (preserved.authorized_apps) this.authorizedApps = preserved.authorized_apps;
		this.attachmentSources = preservedAttachmentSources || new Map();
		if (preserved.post_feedback) this.postFeedbackByUser = preserved.post_feedback;
		if (preserved.retired_user_ids) this.retiredUserIds = preserved.retired_user_ids;
		if (preserved.post_age_estimates) this.postAgeEstimates = preserved.post_age_estimates;
		this.modLogs = Object.prototype.hasOwnProperty.call(preserved, 'mod_logs')
			? preserved.mod_logs
			: data.tables.mod_logs.map(require('./modLogs').mapRow);

		for (const row of data.tables.users) {
			if (!shouldImportUserRow(row)) continue;
			const user = {
				...row,
				me: row.bio,
				createdAt: row.created_at ? new Date(row.created_at) : new Date(),
			};
			this.users.set(user.id, user);
			if (user.scid) this.scidToId.set(user.scid, user.id);
			if (user.handle_id) this.handleToId.set(String(user.handle_id).toLowerCase(), user.id);
			if (user.auth_provider && user.external_id != null) {
				this.externalAuthToId.set(`${String(user.auth_provider).toLowerCase()}:${String(user.external_id)}`, user.id);
			}
		}
		if (preserved.post_drafts) {
			for (const [key, draft] of preserved.post_drafts) {
				if (this.users.has(draft.viewerId) && this.users.has(draft.postingUserId)) this.postDrafts.set(key, draft);
			}
		} else for (const row of data.tables.post_drafts || []) {
			if (!this.users.has(row.viewer_id) || !this.users.has(row.posting_user_id)) continue;
			this.postDrafts.set(row.viewer_id + ':' + row.posting_user_id, {
				viewerId: row.viewer_id, postingUserId: row.posting_user_id,
				record: { revision: row.revision, state: row.state },
			});
		}
		for (const row of data.tables.retired_user_ids) {
			if (Number.isSafeInteger(row.id) && row.id > 0) this.retiredUserIds.add(row.id);
		}
		for (const row of data.tables.user_auth_providers) {
			if (!row.user_id || !row.provider || row.provider_user_id == null) continue;
			const recordId = Number.isSafeInteger(row.id) && row.id > 0 ? row.id : this.nextAuthProviderId++;
			const record = {
				id: recordId,
				userId: row.user_id,
				provider: String(row.provider).toLowerCase(),
				providerUserId: String(row.provider_user_id),
				providerProfile: row.provider_profile || {},
				createdAt: row.created_at ? new Date(row.created_at) : new Date(),
			};
			this.userAuthProviders.set(recordId, record);
			this.authProviderLookup.set(`${record.provider}:${record.providerUserId.toLowerCase()}`, recordId);
			this.externalAuthToId.set(`${record.provider}:${record.providerUserId}`, record.userId);
			if (recordId >= this.nextAuthProviderId) this.nextAuthProviderId = recordId + 1;
		}
		for (const row of data.tables.spaces) {
			if (!row.id || !row.owner_id) continue;
			this.spaces.set(String(row.id), {
				id: String(row.id), ownerId: row.owner_id, name: String(row.name || ''),
				description: String(row.description || ''),
				iconData: row.icon_data ?? null, headerImage: row.header_image ?? null,
				visibility: row.visibility || 'public',
				stage_settings: row.stage_settings || null,
				createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
				updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString(),
			});
		}
		for (const row of data.tables.space_channels) {
			if (!row.id || !row.space_id) continue;
			this.spaceChannels.set(String(row.id), {
				id: String(row.id), spaceId: String(row.space_id), name: String(row.name || ''),
				kind: row.kind || 'text', sortOrder: Number(row.sort_order) || 0,
				createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
			});
		}
		for (const row of data.tables.space_members) {
			if (!row.space_id || row.user_id == null) continue;
			this.spaceMembers.set(this._spaceMemberKey(String(row.space_id), Number(row.user_id)), {
				spaceId: String(row.space_id), userId: Number(row.user_id), role: row.role || 'member',
				joinedAt: row.joined_at ? new Date(row.joined_at).toISOString() : new Date().toISOString(),
			});
		}
		for (const row of data.tables.space_messages) {
			if (!row.id || !row.channel_id) continue;
			const id = Number(row.id);
			this.spaceMessages.set(id, {
				id, spaceId: String(row.space_id || ''), channelId: String(row.channel_id),
				userId: Number(row.user_id), content: String(row.content || ''),
				createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
			});
			if (id >= this.nextSpaceMessageId) this.nextSpaceMessageId = id + 1;
		}
		for (const row of data.tables.sessions) {
			if (!row.token) continue;
			this.sessions.set(row.token, {
				id: row.session_id,
				session_id: row.session_id,
				token: row.token,
				userId: row.user_id,
				user_id: row.user_id,
				ipHash: row.ip_hash,
				ipMasked: row.ip_masked,
				userAgent: row.user_agent,
				ip: row.ip ?? null,
				expiresAt: row.expires_at,
				createdAt: row.created_at,
			});
		}
		for (const row of data.tables.trusted_login_ips) {
			this.trustedLoginIps.set(`${row.user_id}:${row.ip_hash}`, {
				userId: row.user_id, ipHash: row.ip_hash, ipMasked: row.ip_masked,
				createdAt: row.created_at, lastUsedAt: row.last_used_at,
			});
		}
		for (const row of data.tables.login_approvals) {
			this.loginApprovals.set(row.id, {
				id: row.id, userId: row.user_id, ipHash: row.ip_hash, ipMasked: row.ip_masked,
				userAgent: row.user_agent, authProvider: row.auth_provider ?? row.authProvider ?? null,
				pollTokenHash: row.poll_token_hash, status: row.status,
				createdAt: row.created_at, expiresAt: row.expires_at, decidedAt: row.decided_at, consumedAt: row.consumed_at,
			});
		}
		for (const row of data.tables.device_login_requests || []) {
			this.deviceLoginRequests.set(row.id, {
				id: row.id, codeHash: row.code_hash ?? row.codeHash, userId: row.user_id ?? row.userId ?? null,
				ipHash: row.ip_hash ?? row.ipHash, ipMasked: row.ip_masked ?? row.ipMasked,
				userAgent: row.user_agent ?? row.userAgent, pollTokenHash: row.poll_token_hash ?? row.pollTokenHash,
				status: row.status, createdAt: row.created_at ?? row.createdAt, expiresAt: row.expires_at ?? row.expiresAt,
				decidedAt: row.decided_at ?? row.decidedAt, consumedAt: row.consumed_at ?? row.consumedAt,
			});
		}
		for (const row of data.tables.account_recovery_requests || []) {
			this.accountRecoveryRequests.set(row.id, {
				id: row.id, userId: row.user_id, ipHash: row.ip_hash, ipMasked: row.ip_masked,
				userAgent: row.user_agent, authProvider: row.auth_provider, requestTokenHash: row.request_token_hash,
				status: row.status, trustScore: Number(row.trust_score || 0), waitUntil: row.wait_until,
				startedAt: row.started_at, lastNotifiedAt: row.last_notified_at,
				notifiedCount: Number(row.notified_count || 0), decidedAt: row.decided_at,
				decidedBy: row.decided_by ?? null, consumedAt: row.consumed_at,
			});
		}
		for (const row of data.tables.blocked_login_ips || []) {
			this.blockedLoginIps.set(`${row.user_id}:${row.ip_hash}`, {
				userId: Number(row.user_id), ipHash: row.ip_hash, ipMasked: row.ip_masked,
				reason: row.reason ?? null, sourceRecoveryId: row.source_recovery_id ?? null, createdAt: row.created_at,
			});
		}
		for (const row of data.tables.bot_tokens) {
			this.botTokens.set(row.token_id, {
				tokenId: row.token_id, tokenHash: row.token_hash, userId: row.user_id,
				name: row.name, createdAt: row.created_at, lastUsedAt: row.last_used_at,
			});
		}
		for (const row of [...data.tables.posts].sort((left, right) => String(left.created_at).localeCompare(String(right.created_at)))) {
			const replyTo = row.reply_to != null && Number.isInteger(Number(row.reply_to)) && Number(row.reply_to) > 0 ? Number(row.reply_to) : null;
			const repostTo = row.repost_to != null && Number.isInteger(Number(row.repost_to)) && Number(row.repost_to) > 0 ? Number(row.repost_to) : null;
			const post = {
				id: Number(row.id), userId: Number(row.user_id), content: row.content,
				tags: Array.isArray(row.tags) ? row.tags : [],
				tagsGeneratedAt: row.tags_generated_at ?? row.tagsGeneratedAt ?? null,
				extractionVersion: Math.max(0, Math.trunc(Number(row.extraction_version ?? row.extractionVersion)) || 0),
				extraction_version: Math.max(0, Math.trunc(Number(row.extraction_version ?? row.extractionVersion)) || 0), attachments: row.attachments,
				mask: Boolean(row.mask), maskReason: row.mask_reason ?? row.maskReason ?? null, mask_reason: row.mask_reason ?? row.maskReason ?? null, language: row.language ?? null, lock: Boolean(row.lock), announcement: Boolean(row.announcement),
				ageRating: Number(row.age_rating ?? row.ageRating ?? 0) || 0,
				age_rating: Number(row.age_rating ?? row.ageRating ?? 0) || 0,
				groupId: row.group_id ?? row.groupId ?? null,
				groupAnnouncement: Boolean(row.group_announcement ?? row.groupAnnouncement),
				replyTo,
				reply_to: replyTo,
				repostTo,
				repost_to: repostTo,
				like_count: Math.max(0, Number(row.like_count ?? row.likeCount) || 0),
				likeCount: Math.max(0, Number(row.like_count ?? row.likeCount) || 0),
				star_count: Math.max(0, Number(row.star_count ?? row.starCount) || 0),
				starCount: Math.max(0, Number(row.star_count ?? row.starCount) || 0),
				repost_count: 0,
				repostCount: 0,
				scheduledAt: row.scheduled_at ?? row.scheduledAt ?? null,
				reply_count: 0,
				replyCount: 0,
				createdAt: row.created_at,
			};
			this.posts.set(post.id, post);
			this._addPostIndexes(post);
			this.nextPostId = Math.max(this.nextPostId, Number(post.id) + 1);
		}
		for (const row of data.tables.post_age_estimates || []) {
			const postId = Number(row.post_id ?? row.postId);
			const userId = Number(row.user_id ?? row.userId);
			if (!Number.isSafeInteger(postId) || postId <= 0 || !Number.isSafeInteger(userId) || userId <= 0) continue;
			if (typeof row.band !== 'string' || !row.band) continue;
			this.postAgeEstimates.set(postId, {
				post_id: postId,
				user_id: userId,
				band: row.band,
				created_at: row.created_at ? new Date(row.created_at) : new Date(),
			});
		}
			for (const row of data.tables.groups || []) {
				this.groups.set(String(row.id), {
					id: String(row.id), ownerId: Number(row.owner_id), name: row.name || '', description: row.description || '',
					iconData: row.icon_data ?? null, headerImage: row.header_image ?? null, visibility: row.visibility || 'open',
					deletedAt: row.deleted_at ?? null, createdAt: row.created_at ?? new Date().toISOString(), updatedAt: row.updated_at ?? new Date().toISOString(),
				});
			}
			for (const row of data.tables.group_roles || []) {
				const role = { id: String(row.id), groupId: String(row.group_id), name: row.name || '',
					permissions: Array.isArray(row.permissions) ? row.permissions.map(String) : [], isSystem: Boolean(row.is_system),
					sortOrder: Number(row.sort_order) || 0, createdAt: row.created_at ?? new Date().toISOString(), updatedAt: row.updated_at ?? new Date().toISOString() };
				this.groupRoles.set(role.id, role);
				if (!this.groupRoleIdsByGroup.has(role.groupId)) this.groupRoleIdsByGroup.set(role.groupId, new Set());
				this.groupRoleIdsByGroup.get(role.groupId).add(role.id);
			}
			for (const row of data.tables.group_memberships || []) {
				const membership = { groupId: String(row.group_id), userId: Number(row.user_id), roleId: row.role_id ?? null,
					status: row.status || 'active', joinedAt: row.joined_at ?? null, updatedAt: row.updated_at ?? new Date().toISOString() };
				const key = `${membership.groupId}:${membership.userId}`;
				this.groupMemberships.set(key, membership);
				if (!this.groupMemberIdsByGroup.has(membership.groupId)) this.groupMemberIdsByGroup.set(membership.groupId, new Set());
				if (!this.groupIdsByUser.has(membership.userId)) this.groupIdsByUser.set(membership.userId, new Set());
				this.groupMemberIdsByGroup.get(membership.groupId).add(membership.userId);
				this.groupIdsByUser.get(membership.userId).add(membership.groupId);
			}
			for (const row of data.tables.group_invites || []) this.groupInvites.set(String(row.id), {
				id: String(row.id), groupId: String(row.group_id), inviterId: Number(row.inviter_id), inviteeId: Number(row.invitee_id),
				status: row.status || 'pending', createdAt: row.created_at ?? new Date().toISOString(), respondedAt: row.responded_at ?? null,
			});
			for (const row of data.tables.group_join_requests || []) this.groupJoinRequests.set(String(row.id), {
				id: String(row.id), groupId: String(row.group_id), userId: Number(row.user_id), status: row.status || 'pending',
				reviewedBy: row.reviewed_by ?? null, createdAt: row.created_at ?? new Date().toISOString(), reviewedAt: row.reviewed_at ?? null,
			});
			for (const row of data.tables.follows) {
			const key = `${row.follower_id}:${row.following_id}`;
			this.follows.set(key, row.created_at);
			if (!this.followingIdsByUser.has(row.follower_id)) this.followingIdsByUser.set(row.follower_id, new Set());
			if (!this.followerIdsByUser.has(row.following_id)) this.followerIdsByUser.set(row.following_id, new Set());
			this.followingIdsByUser.get(row.follower_id).add(row.following_id);
			this.followerIdsByUser.get(row.following_id).add(row.follower_id);
		}
		for (const row of data.tables.user_mutes || []) {
			const userId = Number(row.user_id);
			const mutedUserId = Number(row.muted_user_id);
			if (!Number.isInteger(userId) || !Number.isInteger(mutedUserId) || userId === mutedUserId) continue;
			if (!this.userMutes.has(userId)) this.userMutes.set(userId, new Set());
			this.userMutes.get(userId).add(mutedUserId);
		}
		for (const [table, target, countMap, userIndex] of [
			['likes', this.likes, this.likeCountByPost, this.likedPostIdsByUser],
			['stars', this.stars, this.starCountByPost, this.starredPostIdsByUser],
		]) {
			for (const row of data.tables[table]) {
				const key = `${row.user_id}:${row.post_id}`;
				target.set(key, row.created_at);
				countMap.set(row.post_id, (countMap.get(row.post_id) || 0) + 1);
				this._updateUserReactionIndex(userIndex, row.user_id, row.post_id, true);
			}
		}
			for (const row of data.tables.user_keyword_affinities || []) {
				const userId = Number(row.user_id);
				const keyword = String(row.keyword || '').trim().toLowerCase();
				const score = Math.max(0, Number(row.score) || 0);
				if (!keyword || score <= 0) continue;
				if (!this.userKeywordAffinityByUser.has(userId)) this.userKeywordAffinityByUser.set(userId, new Map());
				const updatedAt = new Date(row.updated_at ?? Date.now()).getTime();
				this.userKeywordAffinityByUser.get(userId).set(keyword, {
					score,
					updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
				});
			}
			for (const row of data.tables.user_genre_affinities || []) {
				const userId = Number(row.user_id);
				const genre = String(row.genre || '').trim();
				const score = Math.max(0, Number(row.score) || 0);
				if (!genre || score <= 0) continue;
				if (!this.userGenreAffinityByUser.has(userId)) this.userGenreAffinityByUser.set(userId, new Map());
				const updatedAt = new Date(row.updated_at ?? Date.now()).getTime();
				this.userGenreAffinityByUser.get(userId).set(genre, {
					score,
					updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
				});
			}
			for (const row of data.tables.post_feedback || []) {
				const userId = Number(row.user_id);
				const postId = Number(row.post_id);
				if (!Number.isInteger(userId) || !Number.isInteger(postId)) continue;
				if (!this.postFeedbackByUser.has(userId)) this.postFeedbackByUser.set(userId, new Map());
				this.postFeedbackByUser.get(userId).set(postId, String(row.kind || 'not_interested'));
			}
			for (const [table, target] of [
				['reposts', this.reposts],
			['pinned_posts', this.pinnedPosts],
		]) {
			for (const row of data.tables[table]) {
				target.set(`${row.user_id}:${row.post_id}`, row.created_at);
				if (table === 'reposts') this._updateRepostIndexes(row.user_id, row.post_id, true);
			}
		}
		for (const row of data.tables.dm_channels) {
			this.dmChannels.set(row.id, {
				id: row.id, participants: row.participants, messages: [], createdAt: row.created_at,
				unreadCounts: Object.fromEntries(row.participants.map((userId) => [userId, 0])),
			});
		}
		for (const row of [...data.tables.dm_messages].sort((left, right) => String(left.sent_at).localeCompare(String(right.sent_at)))) {
			const channel = this.dmChannels.get(row.channel_id);
			if (!channel) continue;
			channel.messages.push({ id: row.id, channelId: row.channel_id, senderId: row.sender_id, content: row.content, sentAt: row.sent_at, readAt: row.read_at });
			this.nextDmId = Math.max(this.nextDmId, Number(row.id) + 1);
			if (!row.read_at) {
				for (const userId of channel.participants) {
					if (userId !== row.sender_id) channel.unreadCounts[userId] = (channel.unreadCounts[userId] || 0) + 1;
				}
			}
		}
		for (const row of data.tables.group_dms) {
			const numericId = /^\d+$/.test(String(row.id)) ? Number(row.id) : NaN;
			const id = Number.isSafeInteger(numericId) ? numericId : row.id;
			const dm = { ...row, id, state_version: Number(row.state_version ?? 0), accepted: row.accepted ?? row.unread?._accepted ?? row.member, host_id: row.host_id, member: row.member, post: row.post, unread: row.unread, time: row.time };
			this.groupDms.set(dm.id, dm);
			if (Number.isSafeInteger(id)) this.nextDmId = Math.max(this.nextDmId, id + 1);
			this._addGroupDmMemberIndexes(dm);
		}
		for (const row of data.tables.group_dm_send_requests) {
			this.groupDmSendRequests.set(JSON.stringify([String(row.dm_id), Number(row.sender_id), row.request_id]), { hash: row.request_hash, message: row.response_message, createdAt: row.created_at ?? row.createdAt ?? new Date().toISOString() });
		}
					for (const row of data.tables.dm_e2e_keys) {
				this.dmE2EKeys.set(row.user_id, {
					public_key: row.public_key,
					wrapped_private_key: row.wrapped_private_key || null,
					salt: row.salt || null,
					version: Number(row.version || 0),
					challenge: row.challenge || null,
					verifier: row.verifier || null,
					kdf_params: row.kdf_params || null,
					created_at: row.created_at,
					updated_at: row.updated_at,
				});
			}

		for (const row of data.tables.dm_conversation_keys || []) {
			this.dmConversationKeyVersions.add(`${String(row.dm_id)}:${Number(row.version)}`);
			this.dmConversationKeys.set(`${String(row.dm_id)}:${Number(row.version)}:${Number(row.user_id)}`, {
				dm_id: String(row.dm_id),
				version: Number(row.version),
				user_id: Number(row.user_id),
				wrapped_key: row.wrapped_key,
				wrapper_public_key: row.wrapper_public_key,
					recipient_public_key: row.recipient_public_key || '',
				created_at: row.created_at,
			});
		}

		for (const row of data.tables.notifications) {
			const notification = {
				id: row.id, userId: row.user_id, type: row.type, fromUserId: row.from_user_id,
				postId: row.post_id, target: row.target, message: row.message, read: row.read,
				clicked: row.clicked, createdAt: row.created_at,
			};
			this.notificationsById.set(notification.id, notification);
			if (!this.notifications.has(notification.userId)) this.notifications.set(notification.userId, []);
			this.notifications.get(notification.userId).push(notification);
			if (!notification.read) this.unreadNotificationCounts.set(notification.userId, (this.unreadNotificationCounts.get(notification.userId) || 0) + 1);
			this.nextNotificationId = Math.max(this.nextNotificationId, Number(notification.id) + 1);
		}
		for (const row of data.tables.push_subscriptions) {
			if (!this.pushSubscriptions.has(row.user_id)) this.pushSubscriptions.set(row.user_id, new Map());
			this.pushSubscriptions.get(row.user_id).set(row.endpoint, { ...row });
		}
		for (const row of data.tables.moderation_reports) {
			const report = {
				id: row.id, reporterUserId: row.reporter_user_id, targetKind: row.target_kind, targetId: row.target_id,
				description: row.description, targetSnapshot: row.target_snapshot, assignmentType: row.assignment_type,
				status: row.status, assignedAdminId: row.assigned_admin_id, assignedAt: row.assigned_at,
				excludedAdminIds: row.excluded_admin_ids, resolution: row.resolution, createdAt: row.created_at, resolvedAt: row.resolved_at,
				claimedAt: row.claimed_at ?? row.claimedAt ?? null,
			};
			this.moderationReports.set(report.id, report);
			this.nextModerationReportId = Math.max(this.nextModerationReportId, Number(report.id) + 1);
		}
		this.logs = data.tables.logs.map((row) => ({
			id: row.id, scratch_id: row.scratch_id, nyaitter_id: row.nyaitter_id,
			masked_ip_uuid: row.masked_ip_uuid, log_time: row.log_time,
		}));
		for (const row of data.tables.polls) {
			if (row.id == null) continue;
			const pollId = String(row.id);
			const poll = {
				id: pollId,
				post_id: row.post_id == null ? null : String(row.post_id),
				user_id: row.user_id == null ? null : String(row.user_id),
				title: String(row.title || ''),
				options: Array.isArray(row.options) ? row.options : [],
				allow_multiple: Boolean(row.allow_multiple),
				allow_other: Boolean(row.allow_other),
				show_results_before_voting: row.show_results_before_voting !== false,
				expires_at: row.expires_at ?? null,
				closed_notified: Boolean(row.closed_notified),
				closed: Boolean(row.closed),
				closed_at: null,
				created_at: row.created_at ?? null,
				updated_at: row.created_at ?? null,
			};
			// 内部索引は文字列キーと数値キーの両方で引かれるため、両方に同じ実体を入れる。
			this.polls.set(pollId, poll);
			if (/^-?\d+$/.test(pollId)) this.polls.set(Number(pollId), poll);
			this.pollVoteIdsByPoll.set(pollId, new Set());
			if (/^-?\d+$/.test(pollId)) this.pollVoteIdsByPoll.set(Number(pollId), new Set());
			const numericId = Number(pollId);
			if (Number.isSafeInteger(numericId) && numericId >= this.nextPollId) this.nextPollId = numericId + 1;
		}
		for (const row of data.tables.poll_votes) {
			if (row.id == null) continue;
			const voteId = String(row.id);
			const vote = {
				id: voteId,
				poll_id: row.poll_id == null ? null : String(row.poll_id),
				user_id: row.user_id == null ? null : String(row.user_id),
				option_id: Number(row.option_id),
				other_text: row.other_text ?? null,
				created_at: row.created_at ?? null,
			};
			this.pollVotes.set(voteId, vote);
			if (/^-?\d+$/.test(voteId)) this.pollVotes.set(Number(voteId), vote);
			if (vote.poll_id != null) {
				if (!this.pollVoteIdsByPoll.has(vote.poll_id)) this.pollVoteIdsByPoll.set(vote.poll_id, new Set());
				this.pollVoteIdsByPoll.get(vote.poll_id).add(voteId);
			}
			const numericId = Number(voteId);
			if (Number.isSafeInteger(numericId) && numericId >= this.nextPollVoteId) this.nextPollVoteId = numericId + 1;
		}
		for (const row of data.tables.authorized_apps) {
			if (!Number.isSafeInteger(row.id)) continue;
			const record = {
				id: row.id,
				user_id: Number(row.user_id),
				app_id: row.app_id,
				app_token_hash: row.app_token_hash,
				app_name: row.app_name,
				app_icon_url: row.app_icon_url ?? null,
				scopes: Array.isArray(row.scopes) ? row.scopes : [],
				access_token_id: row.access_token_id ?? null,
				access_token_hash: row.access_token_hash ?? null,
				created_at: row.created_at ?? null,
				updated_at: row.updated_at ?? null,
				last_used_at: row.last_used_at ?? null,
			};
			this.authorizedApps.set(record.id, record);
			this.authorizedAppLookup.set(`${record.user_id}:${record.app_id}:${record.app_token_hash}`, record.id);
			if (record.access_token_id) this.authorizedAppByAccessTokenId.set(record.access_token_id, record.id);
			if (record.id >= this.nextAuthorizedAppId) this.nextAuthorizedAppId = record.id + 1;
		}
		const counts = Object.fromEntries(Object.entries(data.tables).map(([table, rows]) => [table, rows.length]));
		const { EXCLUDED_TABLES, EXCLUDED_TABLE_NAMES } = require('../../services/DataMigrationSchema');
		return {
			imported: counts,
			counts,
			imported_tables: [...included],
			// スナップショットに含まれず宛先に残したテーブル。ノート・評判系は
			// 移行対象外のため常にここへ入り、消えていないことを明示する。
			preserved_tables: Object.keys(counts).filter((table) => !included.has(table) && !EXCLUDED_TABLE_NAMES.includes(table))
				.concat(EXCLUDED_TABLE_NAMES.filter((table) => table !== 'post_events')),
			cascaded_tables: [],
			cleared_tables: [],
			skipped_columns: {},
			excluded_tables: (data.excluded_tables && data.excluded_tables.length)
				? data.excluded_tables
				: EXCLUDED_TABLES.map((entry) => ({ table: entry.table, reason: entry.reason })),
		};
	}

		_updateRepostPostIndexes(post, active) {
			const source = Number(post.repostTo ?? post.repost_to);
			const id = Number(post.id);
			const author = Number(post.userId ?? post.user_id);
			const at = new Date(post.createdAt ?? post.created_at).getTime() || 0;
			const indexes = [[this.recommendationPostsByAuthor,author]];
			if (Number.isSafeInteger(source) && source > 0) indexes.push([this.repostPostsBySource,source]);
			for (const [index,key] of indexes) {
				if (!active) {
					const ids = index.get(key);
					const i = ids?.indexOf(id) ?? -1;
					if (i >= 0) ids.splice(i,1);
					if (ids?.length === 0) index.delete(key);
					continue;
				}
				if (!index.has(key)) index.set(key,[]);
				const ids = index.get(key);
				let low=0, high=ids.length;
				while (low < high) {
					const mid=(low+high)>>1;
					const other=this.posts.get(ids[mid]);
					const otherAt=new Date(other?.createdAt ?? other?.created_at).getTime() || 0;
					if (otherAt > at || (otherAt === at && ids[mid] > id)) low=mid+1;
					else high=mid;
				}
				if (ids[low] !== id) ids.splice(low,0,id);
			}
		}

		_addPostIndexes(post) {
		this.orderedSearchIds = null;
			if (!post || !Number.isInteger(Number(post.id))) return;
		const postId = Number(post.id);
		const userId = Number(post.userId);
		this.postIdsNewest.unshift(postId);
		this._updateRepostPostIndexes(post, true);
		if (!this.postIdsByUser.has(userId)) this.postIdsByUser.set(userId, []);
		this.postIdsByUser.get(userId).unshift(postId);
		if (!post.repostTo && !post.repost_to && !(post.scheduledAt ?? post.scheduled_at)) {
			this.userPostCount.set(userId, (this.userPostCount.get(userId) || 0) + 1);
		}
		const groupId = post.groupId || post.group_id;
		if (groupId) {
			const gid = String(groupId);
			if (!this.groupPostIdsByGroup.has(gid)) this.groupPostIdsByGroup.set(gid, []);
			this.groupPostIdsByGroup.get(gid).unshift(postId);
			if (post.groupAnnouncement || post.group_announcement) {
				if (!this.groupAnnouncementPostIdsByGroup.has(gid)) this.groupAnnouncementPostIdsByGroup.set(gid, []);
				this.groupAnnouncementPostIdsByGroup.get(gid).unshift(postId);
			}
		}
		const replyTo = post.replyTo ?? post.reply_to ?? post.reply_id;
		if (replyTo != null) {
			const parentId = Number(replyTo);
			if (Number.isInteger(parentId) && parentId > 0) {
				if (!this.replyIdsByParent.has(parentId)) this.replyIdsByParent.set(parentId, []);
				this.replyIdsByParent.get(parentId).unshift(postId);
				if (!(post.scheduledAt ?? post.scheduled_at)) {
					const nextCount = (this.replyCountByParent.get(parentId) || 0) + 1;
					this.replyCountByParent.set(parentId, nextCount);
					const parentPost = this.posts.get(parentId);
					if (parentPost) {
						parentPost.reply_count = nextCount;
						parentPost.replyCount = nextCount;
					}
				}
			}
		}
		this.likeCountByPost.set(postId, this.likeCountByPost.get(postId) || 0);
		this.starCountByPost.set(postId, this.starCountByPost.get(postId) || 0);
		this.repostCountByPost.set(postId, this.repostCountByPost.get(postId) || 0);
		post.repost_count = this.repostCountByPost.get(postId);
		post.repostCount = post.repost_count;
		this._changePublishedRepostCount(post, 1);
	}

	_removePostIndexes(post) {
		this.orderedSearchIds = null;
		if (!post || !Number.isInteger(Number(post.id))) return;
		const postId = Number(post.id);
		const removeId = (items) => {
			const index = items ? items.indexOf(postId) : -1;
			if (index >= 0) items.splice(index, 1);
		};
		removeId(this.postIdsNewest);
		this._updateRepostPostIndexes(post, false);
		const userId = Number(post.userId);
		removeId(this.postIdsByUser.get(userId));
		if (!post.repostTo && !post.repost_to && !(post.scheduledAt ?? post.scheduled_at)) {
			const currentPostCount = this.userPostCount.get(userId) || 0;
			if (currentPostCount <= 1) this.userPostCount.delete(userId);
			else this.userPostCount.set(userId, currentPostCount - 1);
		}
		const groupId = post.groupId || post.group_id;
		if (groupId) {
			const gid = String(groupId);
			const groupPosts = this.groupPostIdsByGroup.get(gid);
			removeId(groupPosts);
			if (!groupPosts || groupPosts.length === 0) this.groupPostIdsByGroup.delete(gid);
			if (post.groupAnnouncement || post.group_announcement) {
				const announcePosts = this.groupAnnouncementPostIdsByGroup.get(gid);
				removeId(announcePosts);
				if (!announcePosts || announcePosts.length === 0) this.groupAnnouncementPostIdsByGroup.delete(gid);
			}
		}
		const replyTo = post.replyTo ?? post.reply_to ?? post.reply_id;
		if (replyTo != null) {
			const parentId = Number(replyTo);
			if (Number.isInteger(parentId) && parentId > 0) {
				const replies = this.replyIdsByParent.get(parentId);
				removeId(replies);
				if (!(post.scheduledAt ?? post.scheduled_at)) {
					const nextCount = Math.max(0, (this.replyCountByParent.get(parentId) || 0) - 1);
					if (nextCount === 0) this.replyCountByParent.delete(parentId);
					else this.replyCountByParent.set(parentId, nextCount);
					const parentPost = this.posts.get(parentId);
					if (parentPost) {
						parentPost.reply_count = nextCount;
						parentPost.replyCount = nextCount;
					}
				}
				if (!replies || replies.length === 0) this.replyIdsByParent.delete(parentId);
			}
		}
		this.likeCountByPost.delete(postId);
		this.starCountByPost.delete(postId);
		this.repostCountByPost.delete(postId);
		this._changePublishedRepostCount(post, -1);
	}

	_publishedRepostTargetId(post) {
		if (!post || (post.scheduledAt ?? post.scheduled_at) != null) return null;
		const target = Number(post.repostTo ?? post.repost_to);
		return Number.isSafeInteger(target) && target > 0 ? target : null;
	}

	_changePublishedRepostCount(post, delta) {
		const target = this._publishedRepostTargetId(post);
		if (target == null) return;
		const count = Math.max(0, (this.repostCountByPost.get(target) || 0) + delta);
		this.repostCountByPost.set(target, count);
		const original = this.posts.get(target);
		if (original) {
			original.repost_count = count;
			original.repostCount = count;
		}
	}

	_addGroupDmMemberIndexes(dm) {
		for (const memberId of dm.member || []) {
			const normalizedMemberId = Number(memberId);
			if (!this.groupDmIdsByMember.has(normalizedMemberId)) this.groupDmIdsByMember.set(normalizedMemberId, new Set());
			this.groupDmIdsByMember.get(normalizedMemberId).add(dm.id);
			const unread = Number(dm.unread?.[normalizedMemberId] || 0);
			if (unread > 0) {
				this.groupDmUnreadTotalByMember.set(normalizedMemberId, (this.groupDmUnreadTotalByMember.get(normalizedMemberId) || 0) + unread);
			}
		}
	}

	_removeGroupDmMemberIndexes(dm) {
		for (const memberId of dm.member || []) {
			const normalizedMemberId = Number(memberId);
			const ids = this.groupDmIdsByMember.get(normalizedMemberId);
			if (ids) {
				ids.delete(dm.id);
				if (ids.size === 0) this.groupDmIdsByMember.delete(normalizedMemberId);
			}
			const unread = Number(dm.unread?.[normalizedMemberId] || 0);
			if (unread > 0) {
				const nextTotal = Math.max(0, (this.groupDmUnreadTotalByMember.get(normalizedMemberId) || 0) - unread);
				if (nextTotal === 0) this.groupDmUnreadTotalByMember.delete(normalizedMemberId);
				else this.groupDmUnreadTotalByMember.set(normalizedMemberId, nextTotal);
			}
		}
	}

			_updateUserReactionIndex(index, userId, postId, active) {
			const normalizedUserId = Number(userId);
			const normalizedPostId = Number(postId);
			if (index===this.likedPostIdsByUser) this._updateUserReactionIndex(this.likedUserIdsByPost,normalizedPostId,normalizedUserId,active);
			if (index===this.starredPostIdsByUser) this._updateUserReactionIndex(this.starredUserIdsByPost,normalizedPostId,normalizedUserId,active);
			if (active) {
				if (!index.has(normalizedUserId)) index.set(normalizedUserId, new Set());
				index.get(normalizedUserId).add(normalizedPostId);
				return;
			}
			const postIds = index.get(normalizedUserId);
			if (!postIds) return;
			postIds.delete(normalizedPostId);
			if (postIds.size === 0) index.delete(normalizedUserId);
		}

		_updateRepostIndexes(userId, postId, active) {
			const normalizedUserId = Number(userId);
			const normalizedPostId = Number(postId);
			if (!Number.isInteger(normalizedUserId) || !Number.isInteger(normalizedPostId)) return;
			const updateIndex = (index, key, value) => {
				if (active) {
					if (!index.has(key)) index.set(key, new Set());
					index.get(key).add(value);
					return;
				}
				const values = index.get(key);
				if (!values) return;
				values.delete(value);
				if (values.size === 0) index.delete(key);
			};
			updateIndex(this.repostsByUser, normalizedUserId, normalizedPostId);
			updateIndex(this.repostsByPost, normalizedPostId, normalizedUserId);
		}

		_rebuildRepostIndexes() {
			this.repostsByUser.clear();
			this.repostsByPost.clear();
			for (const key of this.reposts.keys()) {
				const [userId, postId] = String(key).split(':').map(Number);
				this._updateRepostIndexes(userId, postId, true);
			}
		}

			_adjustUserKeywordAffinitiesForTags(userId, tags, delta) {
				const normalizedDelta = Number(delta);
				const keywords = Array.isArray(tags) ? [...new Set(tags.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean))] : [];
				if (!Number.isFinite(normalizedDelta) || normalizedDelta === 0 || keywords.length === 0) return;
				const normalizedUserId = Number(userId);
				if (!this.userKeywordAffinityByUser.has(normalizedUserId)) {
					this.userKeywordAffinityByUser.set(normalizedUserId, new Map());
				}
				const affinities = this.userKeywordAffinityByUser.get(normalizedUserId);
				const now = Date.now();
				for (const normalizedKeyword of keywords) {
					const current = affinities.get(normalizedKeyword);
					const nextScore = Math.max(0, (current?.score || 0) + normalizedDelta);
					if (nextScore === 0) affinities.delete(normalizedKeyword);
					// 更新時刻を保つことで Postgres/D1 と同じ興味の時間減衰を効かせる。
					else affinities.set(normalizedKeyword, { score: nextScore, updatedAt: now });
				}
				if (affinities.size === 0) this.userKeywordAffinityByUser.delete(normalizedUserId);
			}

			_adjustUserKeywordAffinities(userId, postId, delta) {
				const post = this.posts.get(Number(postId));
				this._adjustUserKeywordAffinitiesForTags(userId, post?.tags, delta);
			}

			_adjustUserGenreAffinitiesForGenres(userId, genres, delta) {
				const keys = genreAffinityKeys(genres);
				if (!Number.isFinite(Number(delta)) || keys.length === 0) return;
				const normalizedUserId = Number(userId);
				if (!this.userGenreAffinityByUser.has(normalizedUserId)) {
					this.userGenreAffinityByUser.set(normalizedUserId, new Map());
				}
				const affinities = this.userGenreAffinityByUser.get(normalizedUserId);
				for (const key of keys) {
					const current = affinities.get(key);
					const nextScore = Math.max(0, (current?.score || 0) + Number(delta));
					if (nextScore === 0) affinities.delete(key);
					else affinities.set(key, { score: nextScore, updatedAt: Date.now() });
				}
				if (affinities.size === 0) this.userGenreAffinityByUser.delete(normalizedUserId);
			}

			_adjustUserGenreAffinities(userId, postId, delta) {
				const post = this.posts.get(Number(postId));
				this._adjustUserGenreAffinitiesForGenres(userId, post?.genres, delta);
			}

			async dislikePost(userId, postId) {
				const post = this.posts.get(Number(postId));
				if (!post) return false;
				// 低評価の記録自体を一度だけの印にし、繰り返しで親和度を下げ続けない。
				if (this.postFeedbackByUser.get(Number(userId))?.get(Number(postId)) === 'not_interested') return true;
				await this.recordPostFeedback(userId, postId, 'not_interested');
				this._adjustUserKeywordAffinities(Number(userId), Number(postId), -15);
				this._adjustUserGenreAffinities(Number(userId), Number(postId), -15);
				return true;
			}

			async recordPostFeedback(userId, postId, kind = 'not_interested') {
				const uId = Number(userId);
				const pId = Number(postId);
				if (!Number.isInteger(uId) || !Number.isInteger(pId)) return false;
				if (!this.postFeedbackByUser.has(uId)) this.postFeedbackByUser.set(uId, new Map());
				this.postFeedbackByUser.get(uId).set(pId, String(kind || 'not_interested'));
				return true;
			}

			async getPostFeedbackForUser(userId) {
				const uId = Number(userId);
				if (!Number.isInteger(uId)) return { postIds: [], authorIds: [], authorCounts: new Map(), tagCounts: new Map() };
				const feedbacks = this.postFeedbackByUser.get(uId);
				if (!feedbacks || feedbacks.size === 0) return { postIds: [], authorIds: [], authorCounts: new Map(), tagCounts: new Map() };
				// Postgres/D1 と揃え、新しい「興味なし」500件だけを使う（Map は古い順なので末尾を取る）。
				// kind で絞ってから切る。先に切ると他の kind が混在したとき件数がずれる。
				const recentFeedback = [...feedbacks.entries()]
					.filter(([, kind]) => kind === 'not_interested')
					.slice(-500)
					.reverse();
				const postIds = [];
				const authorIds = new Set();
				const authorCounts = new Map();
				const tagCounts = new Map();
				for (const [postId] of recentFeedback) {
					postIds.push(Number(postId));
					const post = this.posts.get(Number(postId));
					const authorId = Number(post?.userId ?? post?.user_id);
					if (Number.isInteger(authorId)) {
						authorIds.add(authorId);
						authorCounts.set(authorId, (authorCounts.get(authorId) || 0) + 1);
					}
					// 同一投稿内の重複タグは1回として数える（1回の操作で発動させない）。
					for (const key of new Set((post?.tags || []).map((tag) => String(tag || '').trim()).filter(Boolean))) {
						tagCounts.set(key, (tagCounts.get(key) || 0) + 1);
					}
				}
				return { postIds, authorIds: [...authorIds], authorCounts, tagCounts };
			}

			// おすすめ合図の判定だけに使う軽量プロファイル。反応・評価・ミュートは読まない。
			async getForyouRelevanceProfile(userId) {
				const id = Number(userId);
				if (!Number.isInteger(id)) {
					return { follows: [], affinities: [], genreAffinities: [], blockedAuthors: [] };
				}
				const affinityMap = this.userKeywordAffinityByUser.get(id) || new Map();
				const affinities = [...affinityMap.entries()].map(([keyword, value]) => ({
					keyword,
					score: Number(value?.score) || 0,
					updated_at: new Date(value?.updatedAt || Date.now()).toISOString(),
				}));
				const genreAffinityMap = this.userGenreAffinityByUser.get(id) || new Map();
				const genreAffinities = [...genreAffinityMap.entries()].map(([genre, value]) => ({
					genre,
					score: Number(value?.score) || 0,
					updated_at: new Date(value?.updatedAt || Date.now()).toISOString(),
				}));
				const user = this.users.get(id);
				return {
					affinities,
					genreAffinities,
					follows: [...(this.followingIdsByUser.get(id) || [])],
					blockedAuthors: normalizeBlockList(user?.block, id),
				};
			}

			async getUserRecommendationProfile(userId, options = {}) {
				const id = Number(userId);
				if (!Number.isInteger(id)) {
					return {
						affinities: [], genreAffinities: [], follows: [], extendedFollows: [], reacted: [],
						dislikedPostIds: [], dislikedAuthors: [], blockedAuthors: [],
					};
				}
				const affinityMap = this.userKeywordAffinityByUser.get(id) || new Map();
				const affinities = [...affinityMap.entries()].map(([keyword, value]) => ({
					keyword,
					score: Number(value?.score) || 0,
					updated_at: new Date(value?.updatedAt || Date.now()).toISOString(),
				}));
				const genreAffinityMap = this.userGenreAffinityByUser.get(id) || new Map();
				const genreAffinities = [...genreAffinityMap.entries()].map(([genre, value]) => ({
					genre,
					score: Number(value?.score) || 0,
					updated_at: new Date(value?.updatedAt || Date.now()).toISOString(),
				}));
				const follows = [...(this.followingIdsByUser.get(id) || [])];
				const directFollows = new Set(follows);
				const extendedFollows = new Set();
				if (Array.isArray(options?.extendedCandidateIds)) {
					for (const candidateId of options.extendedCandidateIds) {
						const normalized = Number(candidateId);
						if (!Number.isSafeInteger(normalized) || normalized === id || directFollows.has(normalized)) continue;
						for (const followedId of follows) {
							if ((this.followingIdsByUser.get(followedId) || new Set()).has(normalized)) {
								extendedFollows.add(normalized);
								break;
							}
						}
					}
				} else {
					for (const followedId of follows) {
						for (const secondHopId of this.followingIdsByUser.get(followedId) || []) {
							if (secondHopId !== id && !directFollows.has(secondHopId)) extendedFollows.add(secondHopId);
						}
					}
				}
				const [likeIds, starIds, feedback] = await Promise.all([
					this.getLikeIds(id),
					this.getStarIds(id),
					this.getPostFeedbackForUser(id),
				]);
				const reacted = new Set([
					...likeIds.filter(postId => this.likes.get(`${id}:${postId}`) != null),
					...starIds.filter(postId => this.stars.get(`${id}:${postId}`) != null),
					...(this.repostsByUser.get(id) || []),
				]);
				const user = this.users.get(id);
				return {
					affinities,
					genreAffinities,
					follows,
					extendedFollows: [...extendedFollows],
					reacted: [...reacted],
					dislikedPostIds: feedback.postIds,
					dislikedAuthors: feedback.authorIds,
					dislikedAuthorCounts: feedback.authorCounts || new Map(),
					negativeTagCounts: feedback.tagCounts || new Map(),
					blockedAuthors: normalizeBlockList(user?.block, id),
					mutedAuthors: [...(this.userMutes.get(id) || [])],
				};
			}

			// Postgres/D1 は post_feedback が投稿削除で CASCADE 消える。インメモリでも同じ挙動に
			// しないと、消えた投稿への「表示しない」評価が永久に残り続ける。
			_removePostFeedbackForPost(postId) {
				const target = Number(postId);
				for (const [feedbackUserId, feedbacks] of this.postFeedbackByUser.entries()) {
					if (feedbacks.delete(target) && feedbacks.size === 0) this.postFeedbackByUser.delete(feedbackUserId);
				}
			}

			_updateFollowIndexes(followerId, followingId, following) {

		const follower = Number(followerId);
		const followingUser = Number(followingId);
		if (following) {
			if (!this.followingIdsByUser.has(follower)) this.followingIdsByUser.set(follower, new Set());
			if (!this.followerIdsByUser.has(followingUser)) this.followerIdsByUser.set(followingUser, new Set());
			this.followingIdsByUser.get(follower).add(followingUser);
			this.followerIdsByUser.get(followingUser).add(follower);
			return;
		}
		const followingIds = this.followingIdsByUser.get(follower);
		if (followingIds) {
			followingIds.delete(followingUser);
			if (followingIds.size === 0) this.followingIdsByUser.delete(follower);
		}
		const followerIds = this.followerIdsByUser.get(followingUser);
		if (followerIds) {
			followerIds.delete(follower);
			if (followerIds.size === 0) this.followerIdsByUser.delete(followingUser);
		}
	}

	async connect() {
		console.log('[InMemoryAdapter] メモリDBを初期化しました');
	}

	async disconnect() {}

	_normalizeUserBlockList(user) {
		if (!user) return null;
		user.block = normalizeBlockList(user.block, user.id);
		return user;
	}

	async getUserByScid(scid) {
		const id = this.scidToId.get(scid);
		return id !== undefined
			? this._normalizeUserBlockList(this.users.get(id))
			: null;
	}

	async getUserByHandleId(handleId) {
		if (!handleId) return null;
		const id = this.handleToId.get(String(handleId).toLowerCase());
		return id !== undefined
			? this._normalizeUserBlockList(this.users.get(id))
			: null;
	}

	async getUsersByHandleIds(handleIds) {
		const users = [];
		const seen = new Set();
		for (const handle of Array.isArray(handleIds) ? handleIds : []) {
			const key = String(handle || '').trim().toLowerCase();
			if (!key || seen.has(key)) continue;
			seen.add(key);
			const id = this.handleToId.get(key);
			if (id !== undefined) users.push(this._normalizeUserBlockList(this.users.get(id)));
		}
		return users;
	}

	async getUserById(id) {
		return isUserId(id) ? this._normalizeUserBlockList(this.users.get(Number(id))) : null;
	}

	async getUserByExternalId(authProvider, externalId) {
		if (!authProvider || externalId == null) return null;
		const key = `${String(authProvider).toLowerCase()}:${String(externalId)}`;
		const id = this.externalAuthToId.get(key);
		return id !== undefined
			? this._normalizeUserBlockList(this.users.get(id))
			: null;
	}

	_getGithubContributorChecks() {
		if (!this.githubContributorChecks) this.githubContributorChecks = new Map();
		return this.githubContributorChecks;
	}

	async getGithubContributorFlags(userIds, cutoff) {
		const list = await Promise.all(userIds.map(async id =>
			(await this.getGithubContributorLinks(id)).some(row => row.eligible === true && row.checkedAt > cutoff) ? Number(id) : null));
		return list.filter(id => id != null);
	}

	async getGithubContributorLinks(userId) {
		const records = await this.getUserAuthProviders(userId);
		const checks = this._getGithubContributorChecks();
		return records.filter(record => record.provider === 'github' && record.id && record.providerProfile?.githubApplication !== false)
			.map(record => ({ actorId: String(record.providerUserId), ...checks.get(String(record.providerUserId)) }));
	}

	async getDueGithubContributor(cutoff, now) {
		let best = null;
		for (const userId of this.users.keys()) {
			for (const row of await this.getGithubContributorLinks(userId)) {
				if (!/^[1-9]\d{0,19}$/.test(row.actorId) || (row.retryAfter || 0) > now || (row.checkedAt || 0) > cutoff) continue;
				if (!best || (row.checkedAt || 0) < (best.checkedAt || 0)) best = { ...row, userId };
			}
		}
		return best;
	}

	async claimGithubContributorCheck(actorId, now, cutoff, lease) {
		const checks = this._getGithubContributorChecks();
		const existing = checks.get(actorId);
		if ((existing?.retryAfter || 0) > now || (existing?.checkedAt || 0) > cutoff) return null;
		checks.set(actorId, { ...existing, retryAfter: lease });
		return lease;
	}

	async finishGithubContributorCheck(actorId, lease, eligible, now) {
		const checks = this._getGithubContributorChecks();
		if (checks.get(actorId)?.retryAfter === lease) checks.set(actorId, { eligible, checkedAt: now, retryAfter: 0 });
	}

	async getUserAuthProviders(userId) {
		const targetId = Number(userId);
		const user = this.users.get(targetId);
		if (!user) return [];

		const records = [];
		for (const record of this.userAuthProviders.values()) {
			if (record.userId === targetId) {
				records.push({ ...record });
			}
		}

		const hasScratch = records.some((r) => String(r.provider).toLowerCase() === 'scratch');
		if (!hasScratch && user.scid) {
			records.unshift({
				id: 0,
				userId: targetId,
				provider: 'scratch',
				providerUserId: user.scid,
				providerProfile: { username: user.scid },
				isPrimary: records.length === 0,
				createdAt: user.createdAt || new Date(),
			});
		}
		// users の auth_provider/external_id も、紐づけ行が無い場合の有効なログイン方法として一覧に含める。
		// 一覧から消すと、解除ガードや設定画面の表示が実態とズレる。
		const hasExternal = records.some((r) => String(r.provider).toLowerCase() === String(user.auth_provider || '').toLowerCase()
			&& String(r.providerUserId) === String(user.external_id));
		if (!hasExternal && user.auth_provider && user.external_id) {
			records.push({
				id: 0,
				userId: targetId,
				provider: user.auth_provider,
				providerUserId: user.external_id,
				providerProfile: user.external_profile || {},
				isPrimary: records.length === 0,
				createdAt: user.createdAt || new Date(),
			});
		}

		return records;
	}

	async getAuthProviderRecord(provider, providerUserId) {
		if (!provider || providerUserId == null) return null;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();
		const key = `${normProvider}:${normUserId.toLowerCase()}`;

		const recordId = this.authProviderLookup.get(key);
		if (recordId !== undefined) {
			const record = this.userAuthProviders.get(recordId);
			if (record) return { userId: record.userId, providerProfile: record.providerProfile || {} };
		}

		for (const user of this.users.values()) {
			if (String(user.auth_provider || '').toLowerCase() === normProvider && String(user.external_id) === normUserId) {
				return { userId: user.id, providerProfile: user.external_profile || {} };
			}
		}
		return null;
	}

	async updateAuthProviderProfile(provider, providerUserId, providerProfile) {
		if (!provider || providerUserId == null) return;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();
		const key = `${normProvider}:${normUserId.toLowerCase()}`;

		const recordId = this.authProviderLookup.get(key);
		if (recordId !== undefined) {
			const record = this.userAuthProviders.get(recordId);
			if (record) {
				record.providerProfile = providerProfile || {};
				return;
			}
		}

		for (const user of this.users.values()) {
			if (String(user.auth_provider || '').toLowerCase() === normProvider && String(user.external_id) === normUserId) {
				user.external_profile = providerProfile || {};
				return;
			}
		}
	}

	async findUserByAuthProvider(provider, providerUserId) {
		if (!provider || providerUserId == null) return null;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();
		const key = `${normProvider}:${normUserId.toLowerCase()}`;

		const recordId = this.authProviderLookup.get(key);
		if (recordId !== undefined) {
			const record = this.userAuthProviders.get(recordId);
			if (record) {
				const user = this.users.get(record.userId);
				if (user) return this._normalizeUserBlockList(user);
			}
		}

		if (normProvider === 'scratch' || normProvider === 'local') {
			const userByScid = await this.getUserByScid(normUserId);
			if (userByScid) return userByScid;
		}

		const userByExt = await this.getUserByExternalId(normProvider, normUserId);
		if (userByExt) return userByExt;

		return null;
	}

	async linkAuthProvider(userId, provider, providerUserId, providerProfile = {}) {
		const targetId = Number(userId);
		const user = this.users.get(targetId);
		if (!user) throw new Error('ユーザーが見つかりません。');

		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();
		const key = `${normProvider}:${normUserId.toLowerCase()}`;

		const existingUser = await this.findUserByAuthProvider(normProvider, normUserId);
		if (existingUser && existingUser.id !== targetId) {
			const err = new Error('この認証情報は既に他のアカウントに紐付けられています。');
			err.status = 409;
			err.code = 'auth_provider_already_linked';
			throw err;
		}

		// If already linked to this exact user, update the stored profile
		// (Postgres 側の ON CONFLICT 更新と揃える。再連携で保存内容を置き換える)
		const existingRecordId = this.authProviderLookup.get(key);
		if (existingRecordId !== undefined) {
			const existing = this.userAuthProviders.get(existingRecordId);
			if (existing) {
				existing.providerProfile = providerProfile || {};
				return existing;
			}
		}

		const id = this.nextAuthProviderId++;
		const record = {
			id,
			userId: targetId,
			provider: normProvider,
			providerUserId: normUserId,
			providerProfile: providerProfile || {},
			createdAt: new Date(),
		};

		this.userAuthProviders.set(id, record);
		this.authProviderLookup.set(key, id);
		this.externalAuthToId.set(key, targetId);

		if (normProvider === 'scratch' && !user.scid) {
			user.scid = normUserId;
			this.scidToId.set(normUserId, targetId);
		}

		return record;
	}

	async unlinkAuthProvider(userId, provider, providerUserId = null) {
		const targetId = Number(userId);
		const user = this.users.get(targetId);
		if (!user) throw new Error('ユーザーが見つかりません。');

		const normProvider = String(provider).toLowerCase();
		const linkedProviders = await this.getUserAuthProviders(targetId);

		if (linkedProviders.length <= 1) {
			const err = new Error('最後のログイン方法を解除することはできません。アカウントには最低1つのログイン方法が必要です。');
			err.status = 400;
			err.code = 'cannot_unlink_last_provider';
			throw err;
		}

		let deleted = false;
		for (const [id, record] of this.userAuthProviders.entries()) {
			if (record.userId === targetId && record.provider === normProvider) {
				if (providerUserId == null || String(record.providerUserId).toLowerCase() === String(providerUserId).toLowerCase()) {
					const key = `${record.provider}:${String(record.providerUserId).toLowerCase()}`;
					this.userAuthProviders.delete(id);
					this.authProviderLookup.delete(key);
					this.externalAuthToId.delete(key);
					deleted = true;
				}
			}
		}

		if (normProvider === 'scratch' && user.scid) {
			this.scidToId.delete(user.scid);
			user.scid = null;
			deleted = true;
		}

		return { success: true, deleted };
	}

	async revokeAuthProvider(userId, provider) {
		const targetId = Number(userId);
		const normProvider = String(provider || '').toLowerCase();
		if (!normProvider) return { revoked: false, reason: 'invalid_provider' };
		const user = this.users.get(targetId);
		if (!user) return { revoked: false, reason: 'user_not_found' };

		const linkedProviders = await this.getUserAuthProviders(targetId);
		const remaining = linkedProviders.filter((p) => String(p.provider).toLowerCase() !== normProvider);
		if (linkedProviders.length <= 1 || remaining.length < 1) {
			return { revoked: false, reason: 'last_provider' };
		}

		for (const [id, record] of [...this.userAuthProviders.entries()]) {
			if (record.userId === targetId && record.provider === normProvider) {
				const key = `${record.provider}:${String(record.providerUserId).toLowerCase()}`;
				this.userAuthProviders.delete(id);
				this.authProviderLookup.delete(key);
				this.externalAuthToId.delete(key);
			}
		}

		const fallback = remaining[0];
		if (normProvider === 'scratch' && user.scid) {
			this.scidToId.delete(user.scid);
			user.scid = null;
		}
		if (String(user.auth_provider || '').toLowerCase() === normProvider) {
			if (user.external_id != null) {
				this.externalAuthToId.delete(`${normProvider}:${String(user.external_id).toLowerCase()}`);
			}
			user.auth_provider = String(fallback.provider).toLowerCase();
			user.external_id = null;
			user.provider_domain = null;
			user.external_profile = fallback.providerProfile || {};
		}

		return {
			revoked: true,
			provider: normProvider,
			remainingProviders: remaining.map((p) => p.provider),
		};
	}

	_withUserDefaults(user) {
		const normalized = {
			me: '',
			icon_data: null,
			header_image: null,
			block: [],
			notice: [],
			notification_unread_count: 0,
			admin: false,
			verify: false,
			freeze: null,
			shadow: false,
			lock: false,
			account_operation: null,
			handle_id: null,
			age_estimate: null,
			age_source: null,
			age_estimated_at: null,
			age_samples: 0,
			last_active_at: null,
			...(user || {}),
		};
		normalized.block = normalizeBlockList(normalized.block, normalized.id);

		return normalized;
	}

	async createUser(userData) {
		if (userData.auth_provider === "system") throw new Error("System accounts are reserved");
		this.attachmentCleanup.check(userData);
		const id = this._allocateUserId();
		const handle = formatNyaitterId(id);

		const adminScids = (process.env.ADMIN_SCIDS || '')
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean);

		const user = this._withUserDefaults({
			id,
			name: userData.name || userData.scid || userData.handle || handle,
			me: userData.me || userData.bio || '',
			bio: userData.bio || userData.me || '',
			icon_data: userData.icon_data || null,
			header_image: userData.header_image || null,
			scid: userData.scid || null,
			handle: userData.handle || handle,
			auth_provider: userData.auth_provider || 'local',
			provider_domain: userData.provider_domain || null,
			external_id: userData.external_id != null ? String(userData.external_id) : null,
			external_profile: userData.external_profile || null,
			uuid: userData.uuid || null,
			settings: userData.settings || {},
			admin: userData.admin || (userData.scid && adminScids.includes(userData.scid)),
			created_at: new Date(),
		});

		this.users.set(id, user);
		if (user.scid) this.scidToId.set(user.scid, id);
		if (user.handle_id) this.handleToId.set(String(user.handle_id).toLowerCase(), id);
		if (user.auth_provider && user.external_id != null) {
			const key = `${String(user.auth_provider).toLowerCase()}:${String(user.external_id)}`;
			this.externalAuthToId.set(key, id);
		}

		return user;
	}

	
	_allocateUserId() {
		let digits = 4;
		while (this.users.size >= 10 ** digits) digits += 1;
		const upperBound = 10 ** digits;
		for (let attempt = 0; attempt < 100; attempt += 1) {
			const id = crypto.randomInt(1, upperBound);
			if (!this.users.has(id) && !this.retiredUserIds.has(id)) return id;
		}
		for (let id = 1; id < upperBound; id += 1) {
			if (!this.users.has(id) && !this.retiredUserIds.has(id)) return id;
		}
		digits += 1;
		let fallbackId = crypto.randomInt(1, 10 ** digits);
		while (this.users.has(fallbackId) || this.retiredUserIds.has(fallbackId)) {
			fallbackId = crypto.randomInt(1, 10 ** digits);
		}
		return fallbackId;
	}

	
	async searchUsers(query, limit = 20, offset = 0, { cursor = null, withNextCursor = false, excludeSearchExcluded = false } = {}) {
		if (!query || String(query).trim().length === 0) {
			return withNextCursor ? { users: [], has_more: false, next_cursor: null } : [];
		}

		const safeLimit = Math.max(Number(limit) || 20, 1);
		const decodedCursor = typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null;
		const targetId = decodedCursor ? Number(decodedCursor.id) : null;
		const parsed = parseUserSearchQuery(query);
		let results = [];

		if (!parsed.advanced) {
			const q = String(query).toLowerCase().trim();
			for (const user of this.users.values()) {
				if (excludeSearchExcluded && (user.shadow || user.freeze)) continue;
				const nyaitterId = getUserNyaitterId(user);
				const handleId = String(user.handle_id || '').toLowerCase();
				const name = String(user.name || '').toLowerCase();
				const profile = String(user.me || '').toLowerCase();
				if (
					nyaitterId.includes(q.replace(/^#/, '#')) ||
					handleId === q.replace(/^@/, '') ||
					isFuzzyMatch(name, q, 0.8) ||
					isFuzzyMatch(profile, q, 0.8)
				) {
					results.push(this._normalizeUserBlockList(user));
				}
			}
			results.sort((left, right) => Number(left.id) - Number(right.id));
		} else {
			for (const user of this.users.values()) {
				if (excludeSearchExcluded && (user.shadow || user.freeze)) continue;
				if (!matchesUserSearch(user, parsed)) continue;
				results.push(this._normalizeUserBlockList(user));
			}
			const timeOf = (user) => {
				const time = new Date(user.created_at ?? user.createdAt ?? 0).getTime();
				return Number.isFinite(time) ? time : 0;
			};
			if (parsed.sort === 'newest') {
				results.sort((left, right) => (timeOf(right) - timeOf(left)) || (Number(right.id) - Number(left.id)));
			} else if (parsed.sort === 'oldest') {
				results.sort((left, right) => (timeOf(left) - timeOf(right)) || (Number(left.id) - Number(right.id)));
			} else {
				results.sort((left, right) => Number(left.id) - Number(right.id));
			}
		}

		const filtered = [];
		for (const user of results) {
			if (!isOrdinaryUserId(user.id) && !allowsSystemUserSearch(parsed)) continue;
			if (targetId != null) {
				if (parsed.advanced && (parsed.sort === 'newest' || parsed.sort === 'oldest')) {
					const userTime = new Date(user.created_at ?? user.createdAt ?? 0).getTime() || 0;
					const cursorTime = new Date(decodedCursor?.createdAt || 0).getTime() || 0;
					const after = parsed.sort === 'newest'
						? userTime < cursorTime || (userTime === cursorTime && Number(user.id) < targetId)
						: userTime > cursorTime || (userTime === cursorTime && Number(user.id) > targetId);
					if (!after) continue;
				} else if (Number(user.id) <= targetId) continue;
			}
			filtered.push(user);
		}

		const safeOffset = decodedCursor ? 0 : Math.max(Number(offset) || 0, 0);
		const window = filtered.slice(safeOffset, safeOffset + safeLimit + 1);
		const slice = window.slice(0, safeLimit);
		const hasMore = window.length > safeLimit;
		const lastUser = slice.length > 0 ? slice[slice.length - 1] : null;
		const nextCursor = hasMore && lastUser
			? encodePostCursor({ id: lastUser.id, created_at: lastUser.created_at || lastUser.createdAt || new Date(0).toISOString() })
			: null;

		if (withNextCursor) {
			return { users: slice, has_more: hasMore, next_cursor: nextCursor };
		}
		return slice;
	}

	
	async getUsersByIds(userIds) {
		const results = [];
		for (const id of userIds) {
			const user = this._normalizeUserBlockList(this.users.get(id));
			if (user) {
				results.push(user);
			}
		}
		return results;
	}

	async getUsersPresenceByIds(userIds) {
		const results = [];
		for (const id of userIds || []) {
			const user = this.users.get(id) || this.users.get(Number(id));
			if (!user) continue;
			const settings = user.settings || {};
			results.push({
				id: Number(user.id),
				lock: Boolean(settings.lock),
				settings: {
					presence_status: settings.presence_status,
					presence_text: settings.presence_text,
				},
			});
		}
		return results;
	}

	async getUsersBlockListsByIds(userIds) {
		const results = [];
		for (const id of userIds || []) {
			const user = this._normalizeUserBlockList(this.users.get(id) || this.users.get(Number(id)));
			if (!user) continue;
			const imposter = user.settings?.imposter || {};
			results.push({
				id: Number(user.id),
				block: [...(user.block || [])],
				imposter_parent_id: Number(imposter.parent_id) || null,
				imposter_member_ids: (Array.isArray(imposter.members) ? imposter.members : [])
					.map((member) => Number(member?.user_id)).filter((id) => id > 0),
			});
		}
		return results;
	}

	async getPostAuthorsByIds(userIds) {
		return this.getUsersByIds(userIds);
	}

	
	async getUsersByFlag(flag) {
		if (!['admin', 'verify'].includes(flag)) return [];
		return Array.from(this.users.values())
			.filter((user) => user && user[flag] === true)
			.sort((a, b) => Number(a.id) - Number(b.id))
			.map((user) => this._normalizeUserBlockList(user));
	}

	async getImpostersByParentId(parentId) {
		const id = Number(parentId);
		if (!Number.isSafeInteger(id) || id <= 0) return [];
		return (await this.getImposterUsers())
			.filter((user) => Number(user.settings?.imposter?.parent_id) === id);
	}

	async getImpostersRelatedToUserIds(userIds) {
		const ids = new Set((userIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0));
		if (ids.size === 0) return [];
		return (await this.getImposterUsers()).filter((user) => {
			const imposter = user.settings?.imposter || {};
			if (ids.has(Number(user.id))) return true;
			if (ids.has(Number(imposter.parent_id))) return true;
			return (Array.isArray(imposter.members) ? imposter.members : [])
				.some((member) => ids.has(Number(member?.user_id)));
		});
	}

	async getRecommendedUsers(limit = 3, excludedUserId = null) {
		const normalizedLimit = Math.min(Math.max(Number(limit) || 3, 1), 100);
		const excludedId = excludedUserId != null ? Number(excludedUserId) : null;
		return Array.from(this.users.values())
			.filter((user) => user && isOrdinaryUserId(user.id) && !user.shadow && !user.freeze && user.auth_provider !== 'imposter'
				&& (excludedId == null || Number(user.id) !== excludedId))
			.sort((a, b) => new Date(b.created_at || b.createdAt || 0) - new Date(a.created_at || a.createdAt || 0)
				|| Number(a.id) - Number(b.id))
			.slice(0, normalizedLimit)
			.map((user) => this._normalizeUserBlockList(user));
	}

	async getImposterUsers() {
		return Array.from(this.users.values())
			.filter((u) => u && (u.auth_provider === 'imposter' || (u.settings && u.settings.imposter)))
			.map((user) => this._normalizeUserBlockList(user));
	}

	async getUsersAndSessionsByTokens(tokens) {
		const safeTokens = [...new Set((tokens || []).map(String).filter(Boolean))];
		if (safeTokens.length === 0) return [];
		const now = Date.now();
		const results = [];
		for (const token of safeTokens) {
			const session = this.sessions.get(token);
			if (session && new Date(session.expiresAt).getTime() > now) {
				const user = this.users.get(Number(session.userId));
				if (user) {
					results.push({
						session: {
							id: session.id,
							token: session.token,
							userId: Number(user.id),
							expiresAt: typeof session.expiresAt === 'string' ? session.expiresAt : session.expiresAt.toISOString(),
							ipHash: session.ipHash || null,
							ipMasked: session.ipMasked || '不明なIPアドレス',
							userAgent: session.userAgent || '不明な端末',
						},
						user: this._normalizeUserBlockList(user),
					});
				}
			}
		}
		return results;
	}

	async createSession(userId, meta = {}) {
		assertOrdinaryUserId(userId);
		const token = typeof meta.token === 'string' && meta.token
			? meta.token
			: crypto.randomBytes(config.auth.sessionTokenBytes).toString('hex');
		const msPerDay = 1000 * 60 * 60 * 24;
		const expiresAt = new Date(Date.now() + msPerDay * config.auth.sessionExpiryDays);
		const session = {
			id: crypto.randomBytes(16).toString('base64url'),
			token,
			userId: Number(userId),
			expiresAt,
			createdAt: new Date(),
			ipHash: meta.ipHash || null,
			ipMasked: meta.ipMasked || '不明なIPアドレス',
			userAgent: meta.userAgent || '不明な端末',
		};
		this.sessions.set(token, session);
		return { ...session };
	}

	async getSessionByToken(token) {
		const session = this.sessions.get(token);
		if (!session) return null;
		if (session.expiresAt < new Date()) {
			this.sessions.delete(token);
			return null;
		}
		return { ...session };
	}

	async invalidateSession(token) {
		return this.sessions.delete(token);
	}

	async invalidateUserSessionById(userId, sessionId) {
		const now = new Date();
		for (const [token, session] of this.sessions.entries()) {
			if (Number(session.userId) === Number(userId)
				&& session.id === String(sessionId)
				&& session.expiresAt > now) {
				this.sessions.delete(token);
				return token;
			}
		}
		return null;
	}

	async revokeUserSessionsBySessionId(userId, sessionId) {
		const now = new Date();
		let target = null;
		for (const session of this.sessions.values()) {
			if (Number(session.userId) === Number(userId)
				&& session.id === String(sessionId)
				&& session.expiresAt > now) {
				target = session;
				break;
			}
		}
		if (!target) {
			return { found: false, ipHash: null, tokens: [], invalidated: 0, trustRevoked: false };
		}
		const ipHash = target.ipHash || null;
		let trustRevoked = false;
		const tokens = [];
		if (ipHash) {
			trustRevoked = await this.revokeTrustedLoginIp(userId, ipHash);
			for (const [token, session] of this.sessions.entries()) {
				if (Number(session.userId) === Number(userId) && session.ipHash === ipHash) {
					this.sessions.delete(token);
					tokens.push(token);
				}
			}
		} else {
			for (const [token, session] of this.sessions.entries()) {
				if (Number(session.userId) === Number(userId) && session.id === String(sessionId)) {
					this.sessions.delete(token);
					tokens.push(token);
					break;
				}
			}
		}
		return { found: true, ipHash, tokens, invalidated: tokens.length, trustRevoked };
	}

	async getUserSessions(userId) {
		const now = new Date();
		const result = [];
		for (const [token, session] of this.sessions.entries()) {
			if (session.expiresAt <= now) {
				this.sessions.delete(token);
				continue;
			}
			if (Number(session.userId) === Number(userId)) result.push({ ...session, token });
		}
		return result.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 200);
	}

	async invalidateAllSessions(userId) {
		let count = 0;
		for (const [token, session] of this.sessions.entries()) {
			if (Number(session.userId) === Number(userId)) {
				this.sessions.delete(token);
				count++;
			}
		}
		return count;
	}

	_trustedLoginIpKey(userId, ipHash) {
		return `${Number(userId)}:${String(ipHash)}`;
	}

	async trustLoginIp(userId, { ipHash, ipMasked }) {
		if (!ipHash) throw new Error('ipHash is required');
		const key = this._trustedLoginIpKey(userId, ipHash);
		const existing = this.trustedLoginIps.get(key);
		const now = new Date();
		const trusted = {
			userId: Number(userId),
			ipHash: String(ipHash),
			ipMasked: ipMasked || existing?.ipMasked || '不明なIPアドレス',
			createdAt: existing?.createdAt || now,
			lastUsedAt: now,
		};
		this.trustedLoginIps.set(key, trusted);
		return { ...trusted };
	}

	async getTrustedLoginIp(userId, ipHash) {
		const trusted = this.trustedLoginIps.get(this._trustedLoginIpKey(userId, ipHash));
		return trusted ? { ...trusted } : null;
	}

	async countTrustedLoginIps(userId) {
		let count = 0;
		for (const trusted of this.trustedLoginIps.values()) {
			if (Number(trusted.userId) === Number(userId)) count++;
		}
		return count;
	}

	async revokeTrustedLoginIp(userId, ipHash) {
		return this.trustedLoginIps.delete(this._trustedLoginIpKey(userId, ipHash));
	}

	async listTrustedLoginIps(userId) {
		const normalizedUserId = Number(userId);
		const records = [];
		for (const trusted of this.trustedLoginIps.values()) {
			if (Number(trusted.userId) === normalizedUserId) records.push({ ...trusted });
		}
		records.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
		return records.slice(0, 200);
	}

	async invalidateSessionsByIp(userId, ipHash) {
		let count = 0;
		for (const [token, session] of this.sessions.entries()) {
			if (Number(session.userId) === Number(userId) && session.ipHash === ipHash) {
				this.sessions.delete(token);
				count++;
			}
		}
		return count;
	}

	async createLoginApproval(approvalData) {
		const id = crypto.randomBytes(18).toString('base64url');
		const approval = {
			id,
			userId: Number(approvalData.userId),
			ipHash: String(approvalData.ipHash),
			ipMasked: approvalData.ipMasked || '不明なIPアドレス',
			userAgent: approvalData.userAgent || '不明な端末',
			authProvider: approvalData.authProvider ? String(approvalData.authProvider).toLowerCase() : null,
			pollTokenHash: String(approvalData.pollTokenHash),
			status: 'pending',
			createdAt: new Date(),
			expiresAt: new Date(approvalData.expiresAt),
			decidedAt: null,
			consumedAt: null,
		};
		this.loginApprovals.set(id, approval);
		return { ...approval };
	}

	async getLoginApproval(id) {
		const approval = this.loginApprovals.get(String(id));
		if (!approval) return null;
		if (approval.status === 'pending' && approval.expiresAt <= new Date()) approval.status = 'expired';
		return { ...approval };
	}

	async getLoginApprovalByPollToken(id, pollTokenHash) {
		const approval = await this.getLoginApproval(id);
		if (!approval || approval.pollTokenHash !== String(pollTokenHash)) return null;
		return approval;
	}

	async decideLoginApproval(userId, id, decision) {
		const approval = await this.getLoginApproval(id);
		if (!approval || Number(approval.userId) !== Number(userId)) return null;
		if (approval.status !== 'pending') return { ...approval };
		const stored = this.loginApprovals.get(String(id));
		stored.status = (decision === 'approve' || decision === 'approved') ? 'approved' : 'denied';
		stored.decidedAt = new Date();
		return { ...stored };
	}

	async getPendingLoginApproval(userId, ipHash) {
		const now = new Date();
		for (const approval of this.loginApprovals.values()) {
			if (Number(approval.userId) !== Number(userId) || approval.ipHash !== String(ipHash)) continue;
			if (approval.status === 'pending' && approval.expiresAt <= now) approval.status = 'expired';
			if (approval.status === 'pending') return { ...approval };
		}
		return null;
	}

	async rotateLoginApprovalPollToken(id, pollTokenHash) {
		const approval = await this.getLoginApproval(id);
		if (!approval || approval.status !== 'pending') return null;
		const stored = this.loginApprovals.get(String(id));
		stored.pollTokenHash = String(pollTokenHash);
		return { ...stored };
	}

	async consumeLoginApproval(id, pollTokenHash) {
		const approval = await this.getLoginApprovalByPollToken(id, pollTokenHash);
		if (!approval || approval.status !== 'approved') return null;
		// Postgres/D1 は expires_at > now も条件に含む。承認後に期限が切れた行は
		// インメモリだけ消費できてしまうと、開発環境のみ二重発行を隠す。
		if (approval.expiresAt && new Date(approval.expiresAt) <= new Date()) return null;
		const stored = this.loginApprovals.get(approval.id);
		stored.status = 'consumed';
		stored.consumedAt = new Date();
		return { ...stored };
	}

	async createDeviceLoginRequest(requestData) {
		const id = crypto.randomBytes(18).toString('base64url');
		const request = {
			id,
			codeHash: String(requestData.codeHash),
			userId: null,
			ipHash: String(requestData.ipHash),
			ipMasked: requestData.ipMasked || '不明なIPアドレス',
			userAgent: requestData.userAgent || '不明な端末',
			pollTokenHash: String(requestData.pollTokenHash),
			status: 'pending',
			createdAt: new Date(),
			expiresAt: new Date(requestData.expiresAt),
			decidedAt: null,
			consumedAt: null,
		};
		this.deviceLoginRequests.set(id, request);
		return { ...request };
	}

	async getDeviceLoginRequest(id) {
		const request = this.deviceLoginRequests.get(String(id));
		if (!request) return null;
		if (request.status === 'pending' && request.expiresAt <= new Date()) request.status = 'expired';
		return { ...request };
	}

	async getDeviceLoginRequestByPollToken(id, pollTokenHash) {
		const request = await this.getDeviceLoginRequest(id);
		if (!request || request.pollTokenHash !== String(pollTokenHash)) return null;
		return request;
	}

	async getDeviceLoginRequestByCodeHash(codeHash) {
		const now = new Date();
		for (const request of this.deviceLoginRequests.values()) {
			if (request.codeHash !== String(codeHash)) continue;
			if (request.status === 'pending' && request.expiresAt <= now) request.status = 'expired';
			if (request.status === 'pending') return { ...request };
		}
		return null;
	}

	async decideDeviceLoginRequest(userId, id, decision) {
		const request = await this.getDeviceLoginRequest(id);
		if (!request || request.status !== 'pending') return request;
		const stored = this.deviceLoginRequests.get(String(id));
		stored.userId = Number(userId);
		stored.status = (decision === 'approve' || decision === 'approved') ? 'approved' : 'denied';
		stored.decidedAt = new Date();
		return { ...stored };
	}

	async consumeDeviceLoginRequest(id, pollTokenHash) {
		const request = await this.getDeviceLoginRequestByPollToken(id, pollTokenHash);
		if (!request || request.status !== 'approved') return null;
		if (request.expiresAt && new Date(request.expiresAt) <= new Date()) return null;
		const stored = this.deviceLoginRequests.get(request.id);
		stored.status = 'consumed';
		stored.consumedAt = new Date();
		return { ...stored };
	}

	_blockedLoginIpKey(userId, ipHash) {
		return `${Number(userId)}:${String(ipHash)}`;
	}

	async createAccountRecoveryRequest(data) {
		const id = data.id || crypto.randomBytes(18).toString('base64url');
		const now = new Date().toISOString();
		const request = {
			id,
			userId: Number(data.userId),
			ipHash: String(data.ipHash),
			ipMasked: data.ipMasked || '不明なIPアドレス',
			userAgent: data.userAgent || '不明な端末',
			authProvider: String(data.authProvider || '').toLowerCase(),
			requestTokenHash: String(data.requestTokenHash),
			status: 'waiting',
			trustScore: Number(data.trustScore || 0),
			waitUntil: new Date(data.waitUntil).toISOString(),
			startedAt: now,
			lastNotifiedAt: now,
			notifiedCount: 1,
			decidedAt: null,
			decidedBy: null,
			consumedAt: null,
		};
		this.accountRecoveryRequests.set(id, request);
		return { ...request };
	}

	async getAccountRecoveryRequest(id) {
		const request = this.accountRecoveryRequests.get(String(id));
		return request ? { ...request } : null;
	}

	async getAccountRecoveryRequestByToken(id, tokenHash) {
		const request = await this.getAccountRecoveryRequest(id);
		if (!request || request.requestTokenHash !== String(tokenHash)) return null;
		return request;
	}

	async getActiveAccountRecoveryRequest(userId, ipHash) {
		if (!ipHash) return null;
		let latest = null;
		for (const request of this.accountRecoveryRequests.values()) {
			if (Number(request.userId) === Number(userId) && request.ipHash === String(ipHash) && request.status === 'waiting') {
				if (!latest || String(request.startedAt) > String(latest.startedAt)) latest = request;
			}
		}
		return latest ? { ...latest } : null;
	}

	async getOpenAccountRecoveryRequest(userId) {
		let latest = null;
		for (const request of this.accountRecoveryRequests.values()) {
			if (Number(request.userId) !== Number(userId)) continue;
			if (request.status !== 'waiting' && request.status !== 'approved') continue;
			if (!latest || String(request.startedAt) > String(latest.startedAt)) latest = request;
		}
		return latest ? { ...latest } : null;
	}

	async rotateAccountRecoveryToken(id, tokenHash) {
		const stored = this.accountRecoveryRequests.get(String(id));
		if (!stored || stored.status !== 'waiting') return null;
		stored.requestTokenHash = String(tokenHash);
		return { ...stored };
	}

	async listAccountRecoveryRequestsToNotify(cutoff, maxNotifications = null) {
		const cutoffTime = new Date(cutoff).getTime();
		const max = Number(maxNotifications);
		const hasMax = Number.isFinite(max) && max > 0;
		const result = [];
		for (const request of this.accountRecoveryRequests.values()) {
			if (request.status !== 'waiting') continue;
			if (hasMax && Number(request.notifiedCount || 0) >= max) continue;
			if (!request.lastNotifiedAt || new Date(request.lastNotifiedAt).getTime() <= cutoffTime) result.push({ ...request });
		}
		return result;
	}

	async markAccountRecoveryNotified(id, notifiedAt) {
		const stored = this.accountRecoveryRequests.get(String(id));
		if (!stored) return;
		stored.lastNotifiedAt = new Date(notifiedAt || new Date()).toISOString();
		stored.notifiedCount = Number(stored.notifiedCount || 0) + 1;
	}

	async listDueAccountRecoveryRequests(now) {
		const nowTime = new Date(now).getTime();
		const result = [];
		for (const request of this.accountRecoveryRequests.values()) {
			if (request.status === 'waiting' && new Date(request.waitUntil).getTime() <= nowTime) result.push({ ...request });
		}
		return result;
	}

	async expireAccountRecoveryRequest(id) {
		const stored = this.accountRecoveryRequests.get(String(id));
		if (!stored || stored.status !== 'approved') return stored ? { ...stored } : null;
		stored.status = 'expired';
		stored.decidedAt = stored.decidedAt || new Date();
		return { ...stored };
	}

	async decideAccountRecoveryRequest(userId, id, decision) {
		if (decision !== 'approve' && decision !== 'block') return null;
		const stored = this.accountRecoveryRequests.get(String(id));
		if (!stored || Number(stored.userId) !== Number(userId)) return null;
		const wantsBlock = decision === 'block';
		// 侵害者は待機時間を経過させて自動承認を進められる。所有者のブロックは
		// 「承認済み（未消費）」の状態からも実行できなければ防御にならない。
		if (stored.status !== 'waiting' && !(wantsBlock && stored.status === 'approved')) return { ...stored };
		stored.status = wantsBlock ? 'blocked' : 'approved';
		stored.decidedAt = new Date().toISOString();
		stored.decidedBy = 'user';
		return { ...stored };
	}

	async approveDueAccountRecoveryRequest(id, decidedBy = 'timeout') {
		const stored = this.accountRecoveryRequests.get(String(id));
		if (!stored || stored.status !== 'waiting') return null;
		if (new Date(stored.waitUntil).getTime() > Date.now()) return null;
		stored.status = 'approved';
		stored.decidedAt = new Date().toISOString();
		stored.decidedBy = String(decidedBy);
		return { ...stored };
	}

	async consumeAccountRecoveryRequest(id, tokenHash) {
		const stored = this.accountRecoveryRequests.get(String(id));
		if (!stored || stored.requestTokenHash !== String(tokenHash) || stored.status !== 'approved') return null;
		stored.status = 'consumed';
		stored.consumedAt = new Date().toISOString();
		return { ...stored };
	}

	async blockLoginIp(userId, { ipHash, ipMasked, reason = null, sourceRecoveryId = null } = {}) {
		if (!ipHash) throw new Error('ipHash is required');
		const record = {
			userId: Number(userId),
			ipHash: String(ipHash),
			ipMasked: ipMasked || '不明なIPアドレス',
			reason,
			sourceRecoveryId,
			createdAt: new Date().toISOString(),
		};
		this.blockedLoginIps.set(this._blockedLoginIpKey(userId, ipHash), record);
		return { ...record };
	}

	async getBlockedLoginIp(userId, ipHash) {
		if (!ipHash) return null;
		const record = this.blockedLoginIps.get(this._blockedLoginIpKey(userId, ipHash));
		return record ? { ...record } : null;
	}

	async listBlockedLoginIps(userId) {
		const normalizedUserId = Number(userId);
		const records = [];
		for (const record of this.blockedLoginIps.values()) {
			if (Number(record.userId) === normalizedUserId) records.push({ ...record });
		}
		records.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
		return records.slice(0, 200);
	}

	async unblockLoginIp(userId, ipHash) {
		if (!ipHash) return false;
		return this.blockedLoginIps.delete(this._blockedLoginIpKey(userId, ipHash));
	}

	async createBotToken(userId, tokenId, tokenHash, name) {
		const record = {
			tokenId,
			userId,
			tokenHash,
			name,
			createdAt: new Date(),
			lastUsedAt: null,
		};
		this.botTokens.set(tokenId, record);
		return record;
	}

	async getBotTokenById(tokenId) {
		return this.botTokens.get(tokenId) || null;
	}

	async getUserBotTokens(userId) {
		const result = [];
		for (const record of this.botTokens.values()) {
			if (record.userId === userId) {
				result.push({
					tokenId: record.tokenId,
					name: record.name,
					createdAt: record.createdAt,
					lastUsedAt: record.lastUsedAt,
				});
			}
		}
		return result.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 200);
	}

	async revokeBotToken(userId, tokenId) {
		const record = this.botTokens.get(tokenId);
		if (record && record.userId === userId) {
			this.botTokens.delete(tokenId);
			return true;
		}
		return false;
	}

	async updateBotTokenLastUsed(tokenId) {
		const record = this.botTokens.get(tokenId);
		if (record) {
			record.lastUsedAt = new Date();
		}
	}

	// ==================== Authorized Apps (NyaitterAuth) ====================

	async createAuthorizedApp(userId, appId, appTokenHash, appName, appIconUrl, scopes, accessTokenId = null, accessTokenHash = null) {
		const key = `${userId}:${appId}:${appTokenHash}`;
		const existingId = this.authorizedAppLookup.get(key);
		const id = existingId || this.nextAuthorizedAppId++;
		const now = new Date();
		const record = {
			id,
			userId: Number(userId),
			appId: String(appId),
			appTokenHash: String(appTokenHash),
			appName: String(appName),
			appIconUrl: appIconUrl ? String(appIconUrl) : null,
			scopes: Array.isArray(scopes) ? [...scopes] : [],
			accessTokenId: accessTokenId ? String(accessTokenId) : null,
			accessTokenHash: accessTokenHash ? String(accessTokenHash) : null,
			createdAt: existingId ? this.authorizedApps.get(existingId)?.createdAt || now : now,
			updatedAt: now,
			lastUsedAt: null,
		};
		if (existingId) {
			const prev = this.authorizedApps.get(existingId);
			if (prev?.accessTokenId && prev.accessTokenId !== accessTokenId) {
				this.authorizedAppByAccessTokenId.delete(prev.accessTokenId);
			}
		}
		this.authorizedApps.set(id, record);
		this.authorizedAppLookup.set(key, id);
		if (accessTokenId) {
			this.authorizedAppByAccessTokenId.set(accessTokenId, id);
		}
		return { ...record };
	}

	async getAuthorizedAppByUserAndAppToken(userId, appId, appTokenHash) {
		const key = `${userId}:${appId}:${appTokenHash}`;
		const id = this.authorizedAppLookup.get(key);
		if (!id) return null;
		const record = this.authorizedApps.get(id);
		return record ? { ...record } : null;
	}

	async getAuthorizedAppByAccessTokenId(accessTokenId) {
		if (!accessTokenId) return null;
		const id = this.authorizedAppByAccessTokenId.get(accessTokenId);
		if (!id) return null;
		const record = this.authorizedApps.get(id);
		return record ? { ...record } : null;
	}

	async getUserAuthorizedApps(userId) {
		const targetUserId = Number(userId);
		const results = [];
		for (const record of this.authorizedApps.values()) {
			if (record.userId === targetUserId) {
				results.push({ ...record });
			}
		}
		results.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
		return results.slice(0, 200);
	}

	async getAuthorizedAppById(id, userId = null) {
		const numericId = Number(id);
		const record = this.authorizedApps.get(numericId);
		if (!record) return null;
		if (userId !== null && record.userId !== Number(userId)) return null;
		return { ...record };
	}

	async updateAuthorizedAppScopes(id, userId, scopes, accessTokenId = null, accessTokenHash = null) {
		const numericId = Number(id);
		const record = this.authorizedApps.get(numericId);
		if (!record || (userId !== null && record.userId !== Number(userId))) return null;
		if (record.accessTokenId && record.accessTokenId !== accessTokenId) {
			this.authorizedAppByAccessTokenId.delete(record.accessTokenId);
		}
		record.scopes = Array.isArray(scopes) ? [...scopes] : [];
		record.accessTokenId = accessTokenId ? String(accessTokenId) : null;
		record.accessTokenHash = accessTokenHash ? String(accessTokenHash) : null;
		record.updatedAt = new Date();
		if (accessTokenId) {
			this.authorizedAppByAccessTokenId.set(accessTokenId, numericId);
		}
		return { ...record };
	}

	async updateAuthorizedAppLastUsed(id) {
		const numericId = Number(id);
		const record = this.authorizedApps.get(numericId);
		if (record) {
			record.lastUsedAt = new Date();
		}
		return true;
	}

	async deleteAuthorizedApp(id, userId = null) {
		const numericId = Number(id);
		const record = this.authorizedApps.get(numericId);
		if (!record || (userId !== null && record.userId !== Number(userId))) return false;
		this.authorizedApps.delete(numericId);
		this.authorizedAppLookup.delete(`${record.userId}:${record.appId}:${record.appTokenHash}`);
		if (record.accessTokenId) {
			this.authorizedAppByAccessTokenId.delete(record.accessTokenId);
		}
		return true;
	}

	// ==================== Groups ====================

	_groupMemberKey(groupId, userId) {
		return `${String(groupId)}:${Number(userId)}`;
	}

	_groupMemberCount(groupId) {
		const userIds = this.groupMemberIdsByGroup.get(String(groupId)) || new Set();
		let count = 0;
		for (const userId of userIds) {
			if (this.groupMemberships.get(this._groupMemberKey(groupId, userId))?.status === 'active') count += 1;
		}
		return count;
	}

	_cloneGroup(group) {
		if (!group) return null;
		return {
			id: group.id, ownerId: group.ownerId, owner_id: group.ownerId, name: group.name,
			description: group.description, iconData: group.iconData, icon_data: group.iconData,
			headerImage: group.headerImage, header_image: group.headerImage, visibility: group.visibility,
			memberCount: this._groupMemberCount(group.id), member_count: this._groupMemberCount(group.id),
			deletedAt: group.deletedAt, deleted_at: group.deletedAt, createdAt: group.createdAt, created_at: group.createdAt,
			updatedAt: group.updatedAt, updated_at: group.updatedAt,
		};
	}

	_cloneGroupRole(role) {
		if (!role) return null;
		return { id: role.id, groupId: role.groupId, group_id: role.groupId, name: role.name,
			permissions: [...role.permissions], isSystem: role.isSystem, is_system: role.isSystem,
			sortOrder: role.sortOrder, sort_order: role.sortOrder, createdAt: role.createdAt, created_at: role.createdAt,
			updatedAt: role.updatedAt, updated_at: role.updatedAt };
	}

	_cloneGroupMembership(membership) {
		if (!membership) return null;
		return { groupId: membership.groupId, group_id: membership.groupId, userId: membership.userId, user_id: membership.userId,
			roleId: membership.roleId, role_id: membership.roleId, status: membership.status,
			joinedAt: membership.joinedAt, joined_at: membership.joinedAt, updatedAt: membership.updatedAt, updated_at: membership.updatedAt };
	}

	_cloneGroupInvite(invite) {
		if (!invite) return null;
		return { id: invite.id, groupId: invite.groupId, group_id: invite.groupId, inviterId: invite.inviterId, inviter_id: invite.inviterId,
			inviteeId: invite.inviteeId, invitee_id: invite.inviteeId, status: invite.status,
			createdAt: invite.createdAt, created_at: invite.createdAt, respondedAt: invite.respondedAt, responded_at: invite.respondedAt };
	}

	_cloneGroupJoinRequest(request) {
		if (!request) return null;
		return { id: request.id, groupId: request.groupId, group_id: request.groupId, userId: request.userId, user_id: request.userId,
			status: request.status, reviewedBy: request.reviewedBy, reviewed_by: request.reviewedBy,
			createdAt: request.createdAt, created_at: request.createdAt, reviewedAt: request.reviewedAt, reviewed_at: request.reviewedAt };
	}

	async createGroup(groupData) {
		this.attachmentCleanup.check(groupData);
		const now = groupData.createdAt || new Date().toISOString();
		const group = { id: String(groupData.id || Date.now()), ownerId: Number(groupData.ownerId ?? groupData.owner_id), name: String(groupData.name || ''),
			description: String(groupData.description || ''), iconData: groupData.iconData ?? groupData.icon_data ?? null, headerImage: groupData.headerImage ?? groupData.header_image ?? null,
			visibility: String(groupData.visibility || 'open'), deletedAt: null, createdAt: now, updatedAt: now };
		this.groups.set(group.id, group);
		return this._cloneGroup(group);
	}

	async getGroupById(groupId) {
		const group = this.groups.get(String(groupId));
		return group && !group.deletedAt ? this._cloneGroup(group) : null;
	}

	async updateGroup(groupId, fields) {
		this.attachmentCleanup.check(fields);
		const group = this.groups.get(String(groupId));
		if (!group || group.deletedAt) return null;
		const previousImages = { iconData: group.iconData, headerImage: group.headerImage };
		if (fields.name !== undefined) group.name = String(fields.name);
		if (fields.description !== undefined) group.description = String(fields.description);
		if (fields.iconData !== undefined || fields.icon_data !== undefined) group.iconData = fields.iconData ?? fields.icon_data ?? null;
		if (fields.headerImage !== undefined || fields.header_image !== undefined) group.headerImage = fields.headerImage ?? fields.header_image ?? null;
		if (fields.visibility !== undefined) group.visibility = String(fields.visibility);
		syncDesignatedCustody(group, ['iconData', 'headerImage'], group.ownerId, group.ownerId, previousImages);
		group.updatedAt = new Date().toISOString();
		return this._cloneGroup(group);
	}

	async deleteGroup(groupId) {
		const normalizedGroupId = String(groupId);
		const group = this.groups.get(normalizedGroupId);
		if (!group || group.deletedAt) return null;
		for (const post of [...this.posts.values()]) {
			if (String(post.groupId ?? post.group_id ?? '') === normalizedGroupId) {
				await this.adminDeletePost(post.id);
			}
		}
		group.deletedAt = new Date().toISOString();
		group.updatedAt = group.deletedAt;
		return this._cloneGroup(group);
	}

	async transferGroupOwnership(groupId, newOwnerId) {
		const group = this.groups.get(String(groupId));
		if (!group || group.deletedAt) return null;
		const previousOwner = group.ownerId;
		group.ownerId = Number(newOwnerId);
		syncDesignatedCustody(group, ['iconData', 'headerImage'], previousOwner, group.ownerId, group);
		group.updatedAt = new Date().toISOString();
		return this._cloneGroup(group);
	}

	async getGroupsByVisibility({ query = '', visibility = ['open', 'open_invite'], limit = 20, offset = 0 } = {}) {
		const allowed = new Set((Array.isArray(visibility) ? visibility : [visibility]).map(String));
		if (allowed.size === 0) return [];
		const parsed = await resolveGroupSearchQuery(this, query);
		const q = String(query || '').trim().toLowerCase();
		let groups = [...this.groups.values()]
			.filter((group) => !group.deletedAt && allowed.has(group.visibility));
		if (!parsed.advanced) {
			groups = groups.filter((group) => !q || group.name.toLowerCase().includes(q) || group.description.toLowerCase().includes(q));
		} else {
			groups = groups.filter((group) => matchesGroupSearch(this._cloneGroup(group), parsed));
		}
		const compareId = (left, right) => String(left.id).localeCompare(String(right.id));
		const sort = parsed.advanced ? parsed.sort : null;
		if (sort === 'oldest') {
			groups.sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)) || compareId(left, right));
		} else if (sort === 'name') {
			groups.sort((left, right) => {
				const a = String(left.name || '').toLowerCase();
				const b = String(right.name || '').toLowerCase();
				return a < b ? -1 : a > b ? 1 : compareId(left, right);
			});
		} else if (sort === 'members') {
			groups.sort((left, right) => (this._groupMemberCount(right.id) - this._groupMemberCount(left.id))
				|| String(right.createdAt).localeCompare(String(left.createdAt)) || compareId(right, left));
		} else {
			groups.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)) || compareId(right, left));
		}
		const start = Math.max(0, Number(offset) || 0);
		return groups.slice(start, start + Math.max(1, Math.min(Number(limit) || 20, 100)))
			.map((group) => this._cloneGroup(group));
	}

	_hasGroupPostByUser(userId, groupId) {
		const ids = this.groupPostIdsByGroup.get(String(groupId)) || [];
		for (const id of ids) {
			const post = this.posts.get(Number(id));
			if (post && Number(post.userId) === Number(userId) && post.replyTo == null) return true;
		}
		return false;
	}

	async getFilteredProfileGroups(target, viewer, { groupId, hasPosts, limit, offset }) {
		const own = target === viewer;
		const ids = groupId == null ? (this.groupIdsByUser.get(target) || []) : [groupId];
		const matches = [];
		for (const id of ids) {
			const group = this.groups.get(id);
			const member = this.groupMemberships.get(this._groupMemberKey(id, target));
			if (!group || group.deletedAt || member?.status !== 'active') continue;
			if (!own && this.groupMemberships.get(this._groupMemberKey(id, viewer))?.status !== 'active') continue;
			const written = this._hasGroupPostByUser(target, id);
			if (!hasPosts || written) matches.push({group, joined: member.joinedAt || '', written});
		}
		if (own) matches.sort((a, b) => String(b.joined).localeCompare(String(a.joined)));
		return { total: matches.length, groups: matches.slice(offset, offset + limit).map(({group,written}) => ({
			...this._cloneGroup(group), has_posts: written,
		})) };
	}

	async getUserGroups(userId, { status = 'active', limit = 100, offset = 0 } = {}) {
		const ids = this.groupIdsByUser.get(Number(userId)) || new Set();
		const start = Math.max(0, Number(offset) || 0);
		const end = start + Math.max(1, Math.min(Number(limit) || 100, 200));
		return [...ids]
			.map((id) => ({ group: this.groups.get(id), membership: this.groupMemberships.get(this._groupMemberKey(id, userId)) }))
			.filter(({ group, membership }) => group && !group.deletedAt && membership?.status === status)
			.sort((a, b) => String(b.membership.joinedAt || '').localeCompare(String(a.membership.joinedAt || '')))
			.slice(start, end)
			.map(({ group, membership }) => {
				const hasPosts = this._hasGroupPostByUser(userId, group.id);
				return { ...this._cloneGroup(group), hasPosts, has_posts: hasPosts, membership: this._cloneGroupMembership(membership) };
			});
	}

	async getUserGroupIds(userId, { status = 'active' } = {}) {
		const ids = this.groupIdsByUser.get(Number(userId)) || new Set();
		return [...ids].filter((groupId) => {
			const group = this.groups.get(groupId);
			const membership = this.groupMemberships.get(this._groupMemberKey(groupId, userId));
			return group && !group.deletedAt && membership?.status === status;
		}).map((groupId) => String(groupId));
	}

	async countUserGroups(userId, { status = 'active' } = {}) {
		const ids = this.groupIdsByUser.get(Number(userId)) || new Set();
		let count = 0;
		for (const id of ids) {
			const group = this.groups.get(id);
			const membership = this.groupMemberships.get(this._groupMemberKey(id, userId));
			if (group && !group.deletedAt && membership?.status === status) count += 1;
		}
		return count;
	}

	async getMutualUserGroups(userId1, userId2, { limit = 100, offset = 0 } = {}) {
		const u1 = Number(userId1);
		const u2 = Number(userId2);
		if (!Number.isSafeInteger(u1) || !Number.isSafeInteger(u2) || u1 <= 0 || u2 <= 0) return [];
		if (u1 === u2) return this.getUserGroups(u1, { status: 'active', limit, offset });

		const u1Groups = this.groupIdsByUser.get(u1) || new Set();
		const u2Groups = this.groupIdsByUser.get(u2) || new Set();
		const start = Math.max(0, Number(offset) || 0);
		const end = start + Math.max(1, Math.min(Number(limit) || 100, 200));

		return [...u1Groups]
			.filter((id) => u2Groups.has(id))
			.map((id) => this.groups.get(id))
			.filter((group) => group && !group.deletedAt && !group.deleted_at)
			.slice(start, end)
			.map((group) => {
				const hasPosts = this._hasGroupPostByUser(u1, group.id);
				return { ...this._cloneGroup(group), hasPosts, has_posts: hasPosts };
			});
	}

	async countMutualUserGroups(userId1, userId2) {
		const u1 = Number(userId1);
		const u2 = Number(userId2);
		if (!Number.isSafeInteger(u1) || !Number.isSafeInteger(u2) || u1 <= 0 || u2 <= 0) return 0;
		if (u1 === u2) return this.countUserGroups(u1, { status: 'active' });

		const u1Groups = this.groupIdsByUser.get(u1) || new Set();
		const u2Groups = this.groupIdsByUser.get(u2) || new Set();
		let count = 0;
		for (const id of u1Groups) {
			if (!u2Groups.has(id)) continue;
			const group = this.groups.get(id);
			if (group && !group.deletedAt && !group.deleted_at) count += 1;
		}
		return count;
	}

	async getUsersGroupBadgesBatch(userIds) {
		const result = new Map();
		const ids = [...new Set((userIds || []).map(Number).filter(Number.isInteger))];
		for (const userId of ids) {
			const groupIds = this.groupIdsByUser.get(userId) || new Set();
			const activeGroupsWithIcons = [...groupIds]
				.map((id) => ({
					group: this.groups.get(id),
					membership: this.groupMemberships.get(this._groupMemberKey(id, userId)),
				}))
				.filter(({ group, membership }) => group && !group.deletedAt && !group.deleted_at && membership?.status === 'active' && Boolean(group.iconData || group.icon_data) && (group.visibility === 'open' || group.visibility === 'open_invite'))
				.sort((a, b) => String(b.membership.joinedAt || '').localeCompare(String(a.membership.joinedAt || '')))
				.map(({ group }) => ({
					id: String(group.id),
					name: String(group.name || ''),
					icon_data: group.iconData || group.icon_data,
					...(group.description ? { badge_summary: group.description } : {}),
				}));
			result.set(userId, activeGroupsWithIcons);
		}
		return result;
	}

	async getSelfGroupBadges(userId) {
		const groupIds = this.groupIdsByUser.get(Number(userId)) || new Set();
		return [...groupIds]
			.map((id) => ({ group: this.groups.get(id), membership: this.groupMemberships.get(this._groupMemberKey(id, userId)) }))
			.filter(({ group, membership }) => group && !group.deletedAt && membership?.status === 'active')
			.sort((a, b) => String(b.membership.joinedAt || '').localeCompare(String(a.membership.joinedAt || '')))
			.map(({ group }) => ({
				id: group.id,
				name: group.name || '',
				icon_data: group.iconData ?? group.icon_data ?? null,
				iconData: group.iconData ?? group.icon_data ?? null,
				visibility: group.visibility,
				...((group.visibility === 'open' || group.visibility === 'open_invite') && group.description ? { badge_summary: group.description } : {}),
			}));
	}

	async getUserBootstrapData(userId, notificationLimit = 200) {
		const targetId = Number(userId);
		const [follow, like, star, pin, notifs, unreadCount, groupBadgesMap] = await Promise.all([
			this.getFollowIds(targetId),
			this.getLikeIds(targetId),
			this.getStarIds(targetId),
			this.getPinnedPostId(targetId),
			this.getNotifications(targetId, notificationLimit),
			this.getUnreadNotificationCount(targetId),
			this.getUsersGroupBadgesBatch([targetId]),
		]);
		const groupBadges = groupBadgesMap.get(targetId) || [];
		const fromUserIds = [...new Set((notifs || []).map((n) => Number(n.fromUserId || n.from_user_id)).filter(Number.isInteger))];
		const targetPostIds = [...new Set((notifs || []).map((n) => (n.target?.kind === 'post' ? Number(n.target.id) : null)).filter((id) => Number.isInteger(id) && id > 0))];
		const [notificationUsers, notificationPosts] = await Promise.all([
			this.getUsersByIds(fromUserIds),
			this.getPostsByIds(targetPostIds),
		]);
		return {
			follow,
			like,
			star,
			pin,
			unreadCount,
			group_badges: groupBadges,
			notifications: notifs,
			notificationUsers,
			notificationPosts,
		};
	}

	async createGroupRole(roleData) {
		const now = roleData.createdAt || new Date().toISOString();
		const role = { id: String(roleData.id), groupId: String(roleData.groupId), name: String(roleData.name || ''),
			permissions: Array.isArray(roleData.permissions) ? [...new Set(roleData.permissions.map(String))] : [],
			isSystem: Boolean(roleData.isSystem), sortOrder: Number(roleData.sortOrder) || 0, createdAt: now, updatedAt: now };
		this.groupRoles.set(role.id, role);
		if (!this.groupRoleIdsByGroup.has(role.groupId)) this.groupRoleIdsByGroup.set(role.groupId, new Set());
		this.groupRoleIdsByGroup.get(role.groupId).add(role.id);
		return this._cloneGroupRole(role);
	}

	async getGroupRoles(groupId) {
		return [...(this.groupRoleIdsByGroup.get(String(groupId)) || new Set())]
			.map((id) => this.groupRoles.get(id)).filter(Boolean)
			.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
			.map((role) => this._cloneGroupRole(role));
	}

	async getGroupRoleById(groupId, roleId) {
		if (roleId == null) return null;
		const role = this.groupRoles.get(String(roleId));
		if (!role || role.groupId !== String(groupId)) return null;
		return this._cloneGroupRole(role);
	}

	// GroupService.hasPermission と同じ判定をメンバーシップ走査で行う。
	async getGroupMemberIdsWithPermission(groupId, permission) {
		const group = this.groups.get(String(groupId));
		if (!group || group.deletedAt) return [];
		const userIds = this.groupMemberIdsByGroup.get(String(groupId)) || new Set();
		const result = [];
		const memberships = [...userIds]
			.map((id) => this.groupMemberships.get(this._groupMemberKey(groupId, id)))
			.filter((membership) => membership && membership.status === 'active')
			.sort((a, b) => String(a.joinedAt || '').localeCompare(String(b.joinedAt || '')) || a.userId - b.userId);
		for (const membership of memberships) {
			if (Number(group.ownerId ?? group.owner_id) === Number(membership.userId)) {
				result.push(Number(membership.userId));
				continue;
			}
			const role = membership.roleId != null ? this.groupRoles.get(String(membership.roleId)) : null;
			if (!role || role.groupId !== String(groupId)) continue;
			if (role.isSystem && role.name === 'owner') continue;
			const permissions = Array.isArray(role.permissions) ? role.permissions : [];
			if (permissions.includes('admin') || permissions.includes(String(permission))) {
				result.push(Number(membership.userId));
			}
		}
		return result;
	}

	// GroupService.isAdmin と同じ判定を、所属グループの複製なしに行う。
	async hasAnyGroupAdmin(userId) {
		const uid = Number(userId);
		if (!Number.isSafeInteger(uid) || uid < 0) return false;
		const ids = this.groupIdsByUser.get(uid) || new Set();
		for (const groupId of ids) {
			const group = this.groups.get(groupId);
			const membership = this.groupMemberships.get(this._groupMemberKey(groupId, uid));
			if (!group || group.deletedAt || membership?.status !== 'active') continue;
			if (Number(group.ownerId ?? group.owner_id) === uid) return true;
			const role = membership.roleId != null ? this.groupRoles.get(String(membership.roleId)) : null;
			if (!role || role.groupId !== String(groupId)) continue;
			if (role.isSystem && role.name === 'owner') continue;
			if (Array.isArray(role.permissions) && role.permissions.includes('admin')) return true;
		}
		return false;
	}

	async countGroupsByOwner(userId) {
		return [...this.groups.values()]
			.filter((group) => !group.deletedAt && Number(group.ownerId ?? group.owner_id) === Number(userId))
			.length;
	}

	async updateGroupRole(roleId, fields) {
		const role = this.groupRoles.get(String(roleId));
		if (!role) return null;
		if (fields.name !== undefined) role.name = String(fields.name);
		if (fields.permissions !== undefined) role.permissions = Array.isArray(fields.permissions) ? [...new Set(fields.permissions.map(String))] : [];
		if (fields.sortOrder !== undefined || fields.sort_order !== undefined) role.sortOrder = Number(fields.sortOrder ?? fields.sort_order) || 0;
		role.updatedAt = new Date().toISOString();
		return this._cloneGroupRole(role);
	}

	async deleteGroupRole(roleId) {
		const role = this.groupRoles.get(String(roleId));
		if (!role) return null;
		this.groupRoles.delete(role.id);
		this.groupRoleIdsByGroup.get(role.groupId)?.delete(role.id);
		for (const membership of this.groupMemberships.values()) if (membership.roleId === role.id) membership.roleId = null;
		return this._cloneGroupRole(role);
	}

	async getGroupMembership(groupId, userId) {
		return this._cloneGroupMembership(this.groupMemberships.get(this._groupMemberKey(groupId, userId)) || null);
	}

	async getGroupMembershipStatesForUser(userId, groupIds) {
		const states = new Map();
		for (const groupId of [...new Set((groupIds || []).map(String).filter(Boolean))]) {
			const membership = this.groupMemberships.get(this._groupMemberKey(groupId, userId));
			if (!membership) continue;
			const role = membership.roleId != null ? this.groupRoles.get(String(membership.roleId)) : null;
			states.set(groupId, {
				membership: this._cloneGroupMembership(membership),
				role: role && role.groupId === groupId ? this._cloneGroupRole(role) : null,
			});
		}
		return states;
	}

	_readGroupMemberships(groupId, { status, q }) {
		const userIds = this.groupMemberIdsByGroup.get(String(groupId)) || new Set();
		return [...userIds].map(id => this.groupMemberships.get(this._groupMemberKey(groupId, id))).filter(Boolean)
			.filter(member => !status || member.status === status)
			.filter(member => !q || matchesGroupMember(this.users.get(Number(member.userId))?.name, member.userId, q))
			.sort(compareGroupMemberships);
	}

	async getGroupMemberships(groupId, params = {}) {
		const options = normalizeGroupMemberPageOptions(params);
		return this._readGroupMemberships(groupId, { ...options, q: '' })
			.slice(options.offset, options.offset + options.limit).map(member => this._cloneGroupMembership(member));
	}

	async getGroupMembershipPage(groupId, params = {}) {
		const options = normalizeGroupMemberPageOptions(params);
		const rows = this._readGroupMemberships(groupId, options).slice(options.offset, options.offset + options.limit + 1);
		const result = membershipPage(rows, options);
		return { ...result, memberships: result.memberships.map(member => this._cloneGroupMembership(member)) };
	}

	async createGroupMembership(membershipData) {
		const key = this._groupMemberKey(membershipData.groupId, membershipData.userId);
		const membership = { groupId: String(membershipData.groupId), userId: Number(membershipData.userId), roleId: membershipData.roleId ?? null,
			status: String(membershipData.status || 'active'), joinedAt: membershipData.joinedAt ?? null, updatedAt: membershipData.updatedAt || new Date().toISOString() };
		this.groupMemberships.set(key, membership);
		if (!this.groupMemberIdsByGroup.has(membership.groupId)) this.groupMemberIdsByGroup.set(membership.groupId, new Set());
		if (!this.groupIdsByUser.has(membership.userId)) this.groupIdsByUser.set(membership.userId, new Set());
		this.groupMemberIdsByGroup.get(membership.groupId).add(membership.userId);
		this.groupIdsByUser.get(membership.userId).add(membership.groupId);
		return this._cloneGroupMembership(membership);
	}

	async updateGroupMembership(groupId, userId, fields) {
		const membership = this.groupMemberships.get(this._groupMemberKey(groupId, userId));
		if (!membership) return null;
		if (fields.roleId !== undefined || fields.role_id !== undefined) membership.roleId = fields.roleId ?? fields.role_id ?? null;
		if (fields.status !== undefined) membership.status = String(fields.status);
		if (fields.joinedAt !== undefined || fields.joined_at !== undefined) membership.joinedAt = fields.joinedAt ?? fields.joined_at ?? null;
		membership.updatedAt = new Date().toISOString();
		return this._cloneGroupMembership(membership);
	}

	async createGroupInvite(inviteData) {
		const invite = { id: String(inviteData.id), groupId: String(inviteData.groupId), inviterId: Number(inviteData.inviterId),
			inviteeId: Number(inviteData.inviteeId), status: String(inviteData.status || 'pending'),
			createdAt: inviteData.createdAt || new Date().toISOString(), respondedAt: null };
		this.groupInvites.set(invite.id, invite);
		return this._cloneGroupInvite(invite);
	}

	async getGroupInvite(inviteId) { return this._cloneGroupInvite(this.groupInvites.get(String(inviteId)) || null); }

	async getGroupInvites({ groupId = null, inviteeId = null, status = null, limit = 100, offset = 0 } = {}) {
		if (groupId == null && inviteeId == null) return [];
		const start = Math.max(0, Number(offset) || 0);
		const end = start + Math.max(1, Math.min(Number(limit) || 100, 200));
		return [...this.groupInvites.values()].filter((invite) =>
			(groupId == null || invite.groupId === String(groupId)) && (inviteeId == null || invite.inviteeId === Number(inviteeId)) && (!status || invite.status === status)
		).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(start, end).map((invite) => this._cloneGroupInvite(invite));
	}

	async updateGroupInvite(inviteId, fields) {
		const invite = this.groupInvites.get(String(inviteId));
		if (!invite) return null;
		if (fields.status !== undefined) {
			for (const [id, other] of [...this.groupInvites.entries()]) {
				if (id !== invite.id && other.groupId === invite.groupId && other.inviteeId === invite.inviteeId && other.status === String(fields.status)) this.groupInvites.delete(id);
			}
			invite.status = String(fields.status);
		}
		if (fields.respondedAt !== undefined || fields.responded_at !== undefined) invite.respondedAt = fields.respondedAt ?? fields.responded_at ?? null;
		else if (fields.status && fields.status !== 'pending') invite.respondedAt = new Date().toISOString();
		return this._cloneGroupInvite(invite);
	}

	async createGroupJoinRequest(requestData) {
		const request = { id: String(requestData.id), groupId: String(requestData.groupId), userId: Number(requestData.userId),
			status: String(requestData.status || 'pending'), reviewedBy: null, createdAt: requestData.createdAt || new Date().toISOString(), reviewedAt: null };
		this.groupJoinRequests.set(request.id, request);
		return this._cloneGroupJoinRequest(request);
	}

	async getGroupJoinRequest(requestId) { return this._cloneGroupJoinRequest(this.groupJoinRequests.get(String(requestId)) || null); }

	async getGroupJoinRequests({ groupId = null, userId = null, status = null, limit = 100, offset = 0 } = {}) {
		if (groupId == null && userId == null) return [];
		const start = Math.max(0, Number(offset) || 0);
		const end = start + Math.max(1, Math.min(Number(limit) || 100, 200));
		return [...this.groupJoinRequests.values()].filter((request) =>
			(groupId == null || request.groupId === String(groupId)) && (userId == null || request.userId === Number(userId)) && (!status || request.status === status)
		).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(start, end).map((request) => this._cloneGroupJoinRequest(request));
	}

	async updateGroupJoinRequest(requestId, fields) {
		const request = this.groupJoinRequests.get(String(requestId));
		if (!request) return null;
		if (fields.status !== undefined) {
			for (const [id, other] of [...this.groupJoinRequests.entries()]) {
				if (id !== request.id && other.groupId === request.groupId && other.userId === request.userId && other.status === String(fields.status)) this.groupJoinRequests.delete(id);
			}
			request.status = String(fields.status);
		}
		if (fields.reviewedBy !== undefined || fields.reviewed_by !== undefined) request.reviewedBy = fields.reviewedBy ?? fields.reviewed_by ?? null;
		if (fields.reviewedAt !== undefined || fields.reviewed_at !== undefined) request.reviewedAt = fields.reviewedAt ?? fields.reviewed_at ?? null;
		else if (fields.status && fields.status !== 'pending') request.reviewedAt = new Date().toISOString();
		return this._cloneGroupJoinRequest(request);
	}

	_groupPostResult(postIds, limit, offset, beforeId, filterFn = null, options = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const cursor = options?.cursor || null;
		const cursorCreatedAt = options?.cursorCreatedAt || null;
		const cursorId = options?.cursorId || null;
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		const cursorTime = decodedCursor ? new Date(decodedCursor.createdAt).getTime() : null;

		const normalizedOffset = (!beforeId && !decodedCursor) ? Math.max(0, Number(offset) || 0) : 0;
		const matched = [];
		for (const item of postIds) {
			const id = typeof item === 'object' && item !== null ? Number(item.id) : Number(item);
			const post = typeof item === 'object' && item !== null ? item : this.posts.get(id);
			if (!post) continue;
			if (decodedCursor && Number.isFinite(cursorTime)) {
				const postTime = new Date(post.createdAt || post.created_at || 0).getTime();
				if (postTime > cursorTime || (postTime === cursorTime && Number(post.id) >= decodedCursor.id)) continue;
			} else if (beforeId && Number(post.id) >= Number(beforeId)) {
				continue;
			}
			if (filterFn && !filterFn(post)) continue;
			matched.push(post);
			if (matched.length >= normalizedOffset + safeLimit + 1) break;
		}
		const window = matched.slice(normalizedOffset, normalizedOffset + safeLimit + 1);
		const selectedPosts = window.slice(0, safeLimit);
		const ids = selectedPosts.map((p) => Number(p.id));
		const lastPost = selectedPosts.length > 0 ? selectedPosts[selectedPosts.length - 1] : null;
		const nextCursor = window.length > safeLimit && lastPost
			? (encodePostCursor(lastPost) || ids[ids.length - 1])
			: null;
		return { ids, has_more: window.length > safeLimit, next_cursor: nextCursor };
	}

	// 閲覧者に見えない投稿かどうか。JS 側の可視性判定が最終判断として残るため、
	// ここでは JS が必ず落とすものだけを落とす。
	// flags: block, locked（相互フォロー・返信先著者・本人は残す。グループ投稿には適用しない）,
	// scheduled, shadow（フォロー外のみ）, muted, groupMember, excludeViewerPosts
	_isPostHiddenFromViewerForList(post, viewerId, flags = {}) {
		const viewer = Number(viewerId);
		if (!Number.isInteger(viewer) || viewer <= 0) return false;
		const hasFlag = flags.block || flags.locked || flags.scheduled || flags.shadow
			|| flags.muted || flags.groupMember || flags.excludeViewerPosts;
		if (!hasFlag) return false;
		const authorId = Number(post.userId ?? post.user_id);
		const viewerUser = this.users.get(viewer);
		const author = this.users.get(authorId);
		if (flags.excludeViewerPosts && authorId === viewer) return true;
		if (flags.block && authorId !== viewer) {
			if (normalizeBlockList(viewerUser?.block, viewerUser?.id).includes(authorId)
				|| normalizeBlockList(author?.block, author?.id).includes(viewer)) return true;
		}
		if (flags.scheduled && (post.scheduledAt ?? post.scheduled_at) && authorId !== viewer) return true;
		if (flags.shadow && authorId !== viewer && author?.shadow
			&& !this.follows.has(`${viewer}:${authorId}`)) return true;
		if (flags.muted && authorId !== viewer) {
			const mutedIds = this.userMutes.get(viewer);
			if (mutedIds && mutedIds.has(authorId)) return true;
		}
		if (flags.groupMember) {
			const groupId = post.groupId ?? post.group_id;
			if (groupId != null
				&& this.groupMemberships.get(this._groupMemberKey(groupId, viewer))?.status !== 'active') return true;
		}
		if (flags.locked) {
			const groupId = post.groupId ?? post.group_id;
			if (groupId == null && authorId !== viewer && (post.lock || author?.settings?.lock)) {
				const mutual = this.follows.has(`${viewer}:${authorId}`)
					&& this.follows.has(`${authorId}:${viewer}`);
				if (!mutual) {
					const replyTo = post.replyTo ?? post.reply_to;
					if (replyTo == null) return true;
					const parent = this.posts.get(Number(replyTo));
					if (Number(parent?.userId ?? parent?.user_id) !== viewer) return true;
				}
			}
		}
		return false;
	}

	// 閲覧者に見せないリポスターかどうか。経路のリポスター判定と同じ。
	_isUserHiddenFromViewerForList(user, viewerId) {
		const viewer = Number(viewerId);
		if (!Number.isInteger(viewer) || viewer <= 0) return false;
		const userId = Number(user.id);
		if (userId === viewer) return false;
		const viewerUser = this.users.get(viewer);
		if (normalizeBlockList(viewerUser?.block, viewerUser?.id).includes(userId)
			|| normalizeBlockList(user?.block, user?.id).includes(viewer)) return true;
		if (user?.settings?.lock) {
			const mutual = this.follows.has(`${viewer}:${userId}`)
				&& this.follows.has(`${userId}:${viewer}`);
			if (!mutual) return true;
		}
		if (user?.shadow && !this.follows.has(`${viewer}:${userId}`)) return true;
		return false;
	}

	async getGroupPostIds(groupId, { limit = 30, offset = 0, beforeId = null, authorId = null, subType = 'posts_only', order = 'latest', cursor = null, cursorCreatedAt = null, cursorId = null, viewerId = null, excludeViewerPosts = false } = {}) {
		const normalizedAuthorId = authorId == null || authorId === ''
			? null
			: (Number.isInteger(Number(authorId)) && Number(authorId) >= 0 ? Number(authorId) : null);
		const replyOnly = subType === 'replies_only';
		const sourceIds = [...(this.groupPostIdsByGroup.get(String(groupId)) || [])];
		if (order === 'oldest') sourceIds.reverse();
		if (order === 'recommended') {
			const score = (id) => (this.likeCountByPost.get(id) || 0) * 2
				+ (this.starCountByPost.get(id) || 0) * 3
				+ (this.repostCountByPost.get(id) || 0) * 4
				+ (this.replyCountByParent.get(id) || 0);
			sourceIds.sort((a, b) => score(b) - score(a) || Number(b) - Number(a));
		}
		if (order !== 'latest') { beforeId = null; cursor = null; cursorCreatedAt = null; cursorId = null; }
		return this._groupPostResult(sourceIds, limit, offset, beforeId, (post) =>
			(replyOnly ? post.replyTo != null : post.replyTo == null)
			&& (normalizedAuthorId == null || Number(post.userId) === normalizedAuthorId)
			&& !this._isPostHiddenFromViewerForList(post, viewerId,
				{ block: true, scheduled: true, excludeViewerPosts: Boolean(excludeViewerPosts) }), { cursor, cursorCreatedAt, cursorId });
	}

	async getGroupAnnouncementPostIds(groupId, { limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null, viewerId = null } = {}) {
		const sourceIds = this.groupAnnouncementPostIdsByGroup.get(String(groupId)) || [];
		return this._groupPostResult(sourceIds, limit, offset, beforeId, (post) => Boolean(post.groupAnnouncement || post.group_announcement)
			&& !this._isPostHiddenFromViewerForList(post, viewerId, { block: true, scheduled: true }), { cursor, cursorCreatedAt, cursorId });
	}

	async searchGroupPostIds(userId, query, { limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null, searchFilters = null } = {}) {
		const q = String(query || '').trim().toLowerCase();
		if (!q && !searchFilters) return { ids: [], has_more: false, next_cursor: null };
		const filters = searchFilters || { tokens: [{ type: 'text', value: q }] };
		const activeGroupIds = new Set((this.groupIdsByUser.get(Number(userId)) || new Set()).values());
		const mutedIds = this.userMutes.get(Number(userId));
		const posts = [...this.posts.values()].filter((post) => post.groupId && activeGroupIds.has(post.groupId) &&
			!(mutedIds && mutedIds.has(Number(post.userId ?? post.user_id))) &&
			this.groupMemberships.get(this._groupMemberKey(post.groupId, userId))?.status === 'active' &&
			!this._isPostHiddenFromViewerForList(post, userId, { block: true, shadow: true, scheduled: true }) &&
			matchesPostSearch(post, filters, replyId => this.posts.get(Number(replyId))?.userId,
				this.users.get(Number(post.userId ?? post.user_id))));
		// 他アダプタと同じく新しい順で窓を切る。
		posts.sort((a, b) => {
			const timeDiff = new Date(b.createdAt || b.created_at || 0).getTime() - new Date(a.createdAt || a.created_at || 0).getTime();
			return timeDiff !== 0 ? timeDiff : Number(b.id) - Number(a.id);
		});
		return this._groupPostResult(posts, limit, offset, beforeId, null, { cursor, cursorCreatedAt, cursorId });
	}

	// ==================== Spaces ====================
	_spaceMemberKey(spaceId, userId) {
		return `${spaceId}:${userId}`;
	}

	_cloneSpace(space) {
		if (!space) return null;
		const memberCount = this._spaceMemberCount(space.id);
		return {
			id: space.id, ownerId: space.ownerId, owner_id: space.ownerId,
			guestHostId: space.guestHostId ?? null, guest_host_id: space.guestHostId ?? null,
			name: space.name, description: space.description,
			iconData: space.iconData, icon_data: space.iconData,
			headerImage: space.headerImage, header_image: space.headerImage,
			visibility: space.visibility,
			groupId: space.groupId ?? null, group_id: space.groupId ?? null,
			stage_settings: space.stage_settings || null,
			memberCount, member_count: memberCount,
			createdAt: space.createdAt, created_at: space.createdAt,
			updatedAt: space.updatedAt, updated_at: space.updatedAt,
		};
	}

	_cloneSpaceChannel(channel) {
		if (!channel) return null;
		return {
			id: channel.id, spaceId: channel.spaceId, space_id: channel.spaceId,
			name: channel.name, kind: channel.kind, sortOrder: channel.sortOrder, sort_order: channel.sortOrder,
			createdAt: channel.createdAt, created_at: channel.createdAt,
		};
	}

	_cloneSpaceMember(member) {
		if (!member) return null;
		return {
			spaceId: member.spaceId, space_id: member.spaceId, userId: member.userId, user_id: member.userId,
			role: member.role, joinedAt: member.joinedAt, joined_at: member.joinedAt,
		};
	}

	_cloneSpaceMessage(message) {
		if (!message) return null;
		return {
			id: message.id, spaceId: message.spaceId, space_id: message.spaceId,
			channelId: message.channelId, channel_id: message.channelId,
			userId: message.userId, user_id: message.userId,
			content: message.content,
			createdAt: message.createdAt, created_at: message.createdAt,
		};
	}

	
	_spaceMemberCount(spaceId) {
		let count = 0;
		for (const key of this.spaceMembers.keys()) {
			if (key.startsWith(`${spaceId}:`)) count += 1;
		}
		return count;
	}

	async createSpace(spaceData) {
		this.attachmentCleanup.check(spaceData);
		const id = String(spaceData.id || crypto.randomUUID());
		const now = spaceData.createdAt ? new Date(spaceData.createdAt).toISOString() : new Date().toISOString();
		const rawOwnerId = spaceData.ownerId ?? spaceData.owner_id;
		const space = {
			id,
			ownerId: rawOwnerId === null || rawOwnerId === undefined ? null : Number(rawOwnerId),
			guestHostId: spaceData.guestHostId ?? spaceData.guest_host_id ?? null,
			name: String(spaceData.name || '').trim(),
			description: String(spaceData.description || ''),
			iconData: spaceData.iconData ?? spaceData.icon_data ?? null,
			headerImage: spaceData.headerImage ?? spaceData.header_image ?? null,
			visibility: String(spaceData.visibility || 'public'),
			groupId: spaceData.groupId ?? spaceData.group_id ?? null,
			stage_settings: spaceData.stage_settings || null,
			createdAt: now,
			updatedAt: now,
		};
		this.spaces.set(id, space);
		return this._cloneSpace(space);
	}

	async getSpaceById(spaceId) {
		return this._cloneSpace(this.spaces.get(String(spaceId)) || null);
	}

	async updateSpace(spaceId, fields) {
		this.attachmentCleanup.check(fields);
		const space = this.spaces.get(String(spaceId));
		if (!space) return null;
		if (fields.name !== undefined) space.name = String(fields.name).trim();
		if (fields.description !== undefined) space.description = String(fields.description || '');
		if (fields.iconData !== undefined || fields.icon_data !== undefined) space.iconData = fields.iconData ?? fields.icon_data ?? null;
		if (fields.headerImage !== undefined || fields.header_image !== undefined) space.headerImage = fields.headerImage ?? fields.header_image ?? null;
		if (fields.visibility !== undefined) space.visibility = String(fields.visibility);
		if (fields.groupId !== undefined || fields.group_id !== undefined) space.groupId = fields.groupId ?? fields.group_id ?? null;
		if (fields.stage_settings !== undefined) space.stage_settings = fields.stage_settings;
		if (fields.guestHostId !== undefined || fields.guest_host_id !== undefined) space.guestHostId = fields.guestHostId ?? fields.guest_host_id ?? null;
		space.updatedAt = new Date().toISOString();
		return this._cloneSpace(space);
	}

	async deleteSpace(spaceId) {
		const id = String(spaceId);
		if (!this.spaces.has(id)) return false;
		this.spaces.delete(id);
		for (const [channelId, channel] of [...this.spaceChannels.entries()]) {
			if (channel.spaceId === id) this.spaceChannels.delete(channelId);
		}
		for (const key of [...this.spaceMembers.keys()]) {
			if (key.startsWith(`${id}:`)) this.spaceMembers.delete(key);
		}
		for (const [messageId, message] of [...this.spaceMessages.entries()]) {
			if (message.spaceId === id) this.spaceMessages.delete(messageId);
		}
		return true;
	}

	async listSpaces({ query = '', includePrivate = false, groupIds = null, liveFollowedBy = null, limit = 20, offset = 0 } = {}) {
		const followed = liveFollowedBy == null ? null : new Set(await this.getUserFollows(liveFollowedBy));
		const q = String(query || '').trim().toLowerCase();
		const groups = Array.isArray(groupIds) && groupIds.length ? new Set(groupIds.map(String)) : null;
		const matched = [...this.spaces.values()]
			.filter((space) => (groups ? groups.has(String(space.groupId)) : includePrivate ? true : space.visibility === 'public'))
			.filter((space) => {
				if (!followed) return true;
				const settings = stageSettings(space);
				return space.visibility === 'public' && followed.has(Number(space.ownerId)) && settings?.status === 'live';
			})
			.filter((space) => !q || space.name.toLowerCase().includes(q) || String(space.description || '').toLowerCase().includes(q))
			.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
		const window = matched.slice(Math.max(0, Number(offset) || 0), Math.max(0, Number(offset) || 0) + Math.max(1, Math.min(Number(limit) || 20, 101)));
		return window.map((space) => this._cloneSpace(space));
	}

	async listUserSpaces(userId, { limit = 50, offset = 0 } = {}) {
		const targetId = Number(userId);
		const matched = [...this.spaceMembers.values()]
			.filter((member) => member.userId === targetId)
			.map((member) => this.spaces.get(member.spaceId))
			.filter(Boolean)
			.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
		const window = matched.slice(Math.max(0, Number(offset) || 0), Math.max(0, Number(offset) || 0) + Math.max(1, Math.min(Number(limit) || 50, 101)));
		return window.map((space) => ({ ...this._cloneSpace(space),
			membership: this._cloneSpaceMember(this.spaceMembers.get(this._spaceMemberKey(space.id, targetId))), }));
	}

	async countSpacesByOwner(ownerId) {
		const targetId = Number(ownerId);
		return [...this.spaces.values()].filter((space) => space.ownerId === targetId).length;
	}

	async countNonEndedStagesByOwner(ownerId) {
		const targetId = Number(ownerId);
		let count = 0;
		for (const member of this.spaceMembers.values()) {
			if (member.userId !== targetId || member.role !== 'owner') continue;
			const space = this.spaces.get(member.spaceId);
			if (!space) continue;
			const raw = space.stage_settings ?? space.stageSettings;
			let settings = null;
			if (raw) {
				try { settings = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { settings = null; }
				if (settings?.version !== 1) settings = null;
			}
			if (settings?.status === 'ended') continue;
			count += 1;
		}
		return count;
	}

	async createSpaceChannel(channelData) {
		const id = String(channelData.id || crypto.randomUUID());
		const channel = {
			id,
			spaceId: String(channelData.spaceId ?? channelData.space_id),
			name: String(channelData.name || '').trim(),
			kind: String(channelData.kind || 'text'),
			sortOrder: Number(channelData.sortOrder ?? channelData.sort_order) || 0,
			createdAt: channelData.createdAt ? new Date(channelData.createdAt).toISOString() : new Date().toISOString(),
		};
		this.spaceChannels.set(id, channel);
		return this._cloneSpaceChannel(channel);
	}

	async getSpaceChannel(channelId) {
		return this._cloneSpaceChannel(this.spaceChannels.get(String(channelId)) || null);
	}

	async listSpaceChannels(spaceId) {
		const targetSpaceId = String(spaceId);
		return [...this.spaceChannels.values()]
			.filter((channel) => channel.spaceId === targetSpaceId)
			.sort((a, b) => a.sortOrder - b.sortOrder)
			.map((channel) => this._cloneSpaceChannel(channel));
	}

	async updateSpaceChannel(channelId, fields) {
		const channel = this.spaceChannels.get(String(channelId));
		if (!channel) return null;
		if (fields.name !== undefined) channel.name = String(fields.name).trim();
		if (fields.kind !== undefined) channel.kind = String(fields.kind);
		if (fields.sortOrder !== undefined || fields.sort_order !== undefined) channel.sortOrder = Number(fields.sortOrder ?? fields.sort_order) || 0;
		return this._cloneSpaceChannel(channel);
	}

	async deleteSpaceChannel(channelId) {
		const id = String(channelId);
		const channel = this.spaceChannels.get(id);
		if (!channel) return false;
		this.spaceChannels.delete(id);
		for (const [messageId, message] of [...this.spaceMessages.entries()]) {
			if (message.channelId === id) this.spaceMessages.delete(messageId);
		}
		return true;
	}

	async createSpaceMember(memberData) {
		const key = this._spaceMemberKey(String(memberData.spaceId ?? memberData.space_id), Number(memberData.userId ?? memberData.user_id));
		const member = {
			spaceId: String(memberData.spaceId ?? memberData.space_id),
			userId: Number(memberData.userId ?? memberData.user_id),
			role: String(memberData.role || 'member'),
			joinedAt: memberData.joinedAt ? new Date(memberData.joinedAt).toISOString() : new Date().toISOString(),
		};
		this.spaceMembers.set(key, member);
		return this._cloneSpaceMember(member);
	}

	async getSpaceMember(spaceId, userId) {
		return this._cloneSpaceMember(this.spaceMembers.get(this._spaceMemberKey(String(spaceId), Number(userId))) || null);
	}

	async listSpaceMembers(spaceId, { limit = 100, offset = 0 } = {}) {
		const targetSpaceId = String(spaceId);
		const matched = [...this.spaceMembers.values()]
			.filter((member) => member.spaceId === targetSpaceId)
			.sort((a, b) => new Date(a.joinedAt) - new Date(b.joinedAt));
		const window = matched.slice(Math.max(0, Number(offset) || 0), Math.max(0, Number(offset) || 0) + Math.max(1, Math.min(Number(limit) || 100, 200)));
		return window.map((member) => this._cloneSpaceMember(member));
	}

	async deleteSpaceMember(spaceId, userId) {
		const key = this._spaceMemberKey(String(spaceId), Number(userId));
		if (!this.spaceMembers.has(key)) return false;
		this.spaceMembers.delete(key);
		return true;
	}

	async updateSpaceMemberCount(spaceId) {
		const space = this.spaces.get(String(spaceId));
		if (!space) return null;
		space.updatedAt = new Date().toISOString();
		return this._spaceMemberCount(String(spaceId));
	}

	
	

	
	async createSpaceMessage(messageData) {
		const id = messageData.id != null && Number(messageData.id) > 0 ? Number(messageData.id) : this.nextSpaceMessageId++;
		const message = {
			id,
			spaceId: String(messageData.spaceId ?? messageData.space_id),
			channelId: String(messageData.channelId ?? messageData.channel_id),
			userId: Number(messageData.userId ?? messageData.user_id),
			content: String(messageData.content || ''),
			createdAt: messageData.createdAt ? new Date(messageData.createdAt).toISOString() : new Date().toISOString(),
		};
		this.spaceMessages.set(id, message);
		if (id >= this.nextSpaceMessageId) this.nextSpaceMessageId = id + 1;
		return this._cloneSpaceMessage(message);
	}

	async listSpaceMessages(channelId, { limit = 50, beforeId = null } = {}) {
		const targetChannelId = String(channelId);
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
		const matched = [...this.spaceMessages.values()]
			.filter((message) => message.channelId === targetChannelId)
			.filter((message) => beforeId == null || message.id < Number(beforeId))
			.sort((a, b) => b.id - a.id);
		return matched.slice(0, safeLimit).map((message) => this._cloneSpaceMessage(message));
	}

	async getSpaceMessageById(messageId) {
		return this._cloneSpaceMessage(this.spaceMessages.get(Number(messageId)) || null);
	}

	async deleteSpaceMessage(messageId) {
		const id = Number(messageId);
		if (!this.spaceMessages.has(id)) return false;
		this.spaceMessages.delete(id);
		return true;
	}

	// ==================== NyaitterConnect ====================
	_connectParticipantKey(instanceId, userId) {
		return `${instanceId}:${userId}`;
	}

	_connectParticipantCount(instanceId) {
		let count = 0;
		for (const participant of this.connectParticipants.values()) {
			if (participant.instanceId === String(instanceId) && participant.role !== 'invited') count += 1;
		}
		return count;
	}

	_cloneConnectInstance(instance) {
		if (!instance) return null;
		const participantCount = this._connectParticipantCount(instance.id);
		return {
			id: instance.id, hostId: instance.hostId, host_id: instance.hostId,
			name: instance.name, ref: instance.ref,
			type: instance.type,
			groupId: instance.groupId ?? null, group_id: instance.groupId ?? null,
			tags: Array.isArray(instance.tags) ? [...instance.tags] : [],
			memory: instance.memory ?? null,
			maxParticipants: instance.maxParticipants, max_participants: instance.maxParticipants,
			participantCount, participant_count: participantCount,
			createdAt: instance.createdAt, created_at: instance.createdAt,
			updatedAt: instance.updatedAt, updated_at: instance.updatedAt,
		};
	}

	_cloneConnectParticipant(participant) {
		if (!participant) return null;
		return {
			instanceId: participant.instanceId, instance_id: participant.instanceId,
			userId: participant.userId, user_id: participant.userId,
			role: participant.role, joinedAt: participant.joinedAt, joined_at: participant.joinedAt,
		};
	}

	async createConnectInstance(instanceData) {
		const id = String(instanceData.id || crypto.randomUUID());
		const now = instanceData.createdAt ? new Date(instanceData.createdAt).toISOString() : new Date().toISOString();
		const instance = {
			id,
			hostId: Number(instanceData.hostId ?? instanceData.host_id),
			name: String(instanceData.name || '').trim(),
			ref: instanceData.ref ?? null,
			type: String(instanceData.type || 'public'),
			groupId: instanceData.groupId ?? instanceData.group_id ?? null,
			tags: Array.isArray(instanceData.tags) ? [...instanceData.tags] : [],
			memory: instanceData.memory ?? null,
			maxParticipants: instanceData.maxParticipants ?? instanceData.max_participants ?? null,
			emptySince: null,
			createdAt: now,
			updatedAt: now,
		};
		this.connectInstances.set(id, instance);
		return this._cloneConnectInstance(instance);
	}

	async getConnectInstanceById(instanceId) {
		return this._cloneConnectInstance(this.connectInstances.get(String(instanceId)) || null);
	}

	async updateConnectInstance(instanceId, fields) {
		const instance = this.connectInstances.get(String(instanceId));
		if (!instance) return null;
		if (fields.name !== undefined) instance.name = String(fields.name).trim();
		if (fields.ref !== undefined) instance.ref = fields.ref ?? null;
		if (fields.type !== undefined) instance.type = String(fields.type);
		if (fields.groupId !== undefined || fields.group_id !== undefined) instance.groupId = fields.groupId ?? fields.group_id ?? null;
		if (fields.tags !== undefined) instance.tags = Array.isArray(fields.tags) ? [...fields.tags] : [];
		if (fields.memory !== undefined) instance.memory = fields.memory ?? null;
		if (fields.maxParticipants !== undefined || fields.max_participants !== undefined) {
			instance.maxParticipants = fields.maxParticipants ?? fields.max_participants ?? null;
		}
		if (fields.hostId !== undefined || fields.host_id !== undefined) {
			instance.hostId = Number(fields.hostId ?? fields.host_id);
		}
		instance.updatedAt = new Date().toISOString();
		return this._cloneConnectInstance(instance);
	}

	async deleteConnectInstance(instanceId) {
		const id = String(instanceId);
		if (!this.connectInstances.has(id)) return false;
		this.connectInstances.delete(id);
		for (const key of [...this.connectParticipants.keys()]) {
			if (key.startsWith(`${id}:`)) this.connectParticipants.delete(key);
		}
		return true;
	}

	_isConnectJoinable(instance, viewerId) {
		const viewer = Number(viewerId);
		if (!Number.isInteger(viewer) || viewer < 0) return false;
		if (instance.hostId === viewer) return true;
		const host = this.users.get(instance.hostId);
		const viewerUser = this.users.get(viewer);
		if (normalizeBlockList(host?.block, instance.hostId).includes(viewer)
			|| normalizeBlockList(viewerUser?.block, viewer).includes(instance.hostId)) return false;
		if (instance.type === 'invite') {
			return this.connectParticipants.has(this._connectParticipantKey(instance.id, viewer));
		}
		const hostId = instance.hostId;
		if (instance.type === 'public') return true;
		if (instance.type === 'follower') return this.follows.has(`${viewer}:${hostId}`);
		if (instance.type === 'friend') {
			return this.follows.has(`${viewer}:${hostId}`) && this.follows.has(`${hostId}:${viewer}`);
		}
		if (instance.type === 'group') {
			const membership = instance.groupId
				? this.groupMemberships.get(this._groupMemberKey(instance.groupId, viewer))
				: null;
			return membership?.status === 'active';
		}
		return false;
	}

	async listConnectInstances({ query = '', ref = null, tag = null, limit = 20, offset = 0, viewerId = null } = {}) {
		const q = String(query || '').trim().toLowerCase();
		const matched = [...this.connectInstances.values()]
			.filter((instance) => ref == null || instance.ref === ref)
			.filter((instance) => tag == null || (Array.isArray(instance.tags) && instance.tags.includes(tag)))
			.filter((instance) => !q || instance.name.toLowerCase().includes(q))
			.filter((instance) => this._isConnectJoinable(instance, viewerId))
			.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
		const window = matched.slice(Math.max(0, Number(offset) || 0), Math.max(0, Number(offset) || 0) + Math.max(1, Math.min(Number(limit) || 20, 100)));
		return window.map((instance) => this._cloneConnectInstance(instance));
	}

	async listUserConnectInstances(userId, { limit = 50, offset = 0 } = {}) {
		const targetId = Number(userId);
		const matched = [...this.connectParticipants.values()]
			.filter((participant) => participant.userId === targetId)
			.map((participant) => this.connectInstances.get(participant.instanceId))
			.filter(Boolean)
			.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
		const window = matched.slice(Math.max(0, Number(offset) || 0), Math.max(0, Number(offset) || 0) + Math.max(1, Math.min(Number(limit) || 50, 100)));
		return window.map((instance) => ({
			...this._cloneConnectInstance(instance),
			participant: this._cloneConnectParticipant(this.connectParticipants.get(this._connectParticipantKey(instance.id, targetId))),
		}));
	}

	async countConnectInstancesByHost(hostId) {
		const targetId = Number(hostId);
		return [...this.connectInstances.values()].filter((instance) => instance.hostId === targetId).length;
	}

	async createConnectParticipant(participantData) {
		const key = this._connectParticipantKey(String(participantData.instanceId ?? participantData.instance_id), Number(participantData.userId ?? participantData.user_id));
		const participant = {
			instanceId: String(participantData.instanceId ?? participantData.instance_id),
			userId: Number(participantData.userId ?? participantData.user_id),
			role: String(participantData.role || 'member'),
			joinedAt: participantData.joinedAt ? new Date(participantData.joinedAt).toISOString() : new Date().toISOString(),
		};
		this.connectParticipants.set(key, participant);
		return this._cloneConnectParticipant(participant);
	}

	async getConnectParticipant(instanceId, userId) {
		return this._cloneConnectParticipant(this.connectParticipants.get(this._connectParticipantKey(String(instanceId), Number(userId))) || null);
	}

	async listConnectParticipants(instanceId, { limit = 100, offset = 0 } = {}) {
		const targetInstanceId = String(instanceId);
		const matched = [...this.connectParticipants.values()]
			.filter((participant) => participant.instanceId === targetInstanceId)
			.sort((a, b) => new Date(a.joinedAt) - new Date(b.joinedAt));
		const window = matched.slice(Math.max(0, Number(offset) || 0), Math.max(0, Number(offset) || 0) + Math.max(1, Math.min(Number(limit) || 100, 200)));
		return window.map((participant) => this._cloneConnectParticipant(participant));
	}

	async deleteConnectParticipant(instanceId, userId) {
		const key = this._connectParticipantKey(String(instanceId), Number(userId));
		if (!this.connectParticipants.has(key)) return false;
		this.connectParticipants.delete(key);
		return true;
	}

	async updateConnectInstanceParticipantCount(instanceId) {
		const instance = this.connectInstances.get(String(instanceId));
		if (!instance) return null;
		const count = this._connectParticipantCount(String(instanceId));
		instance.emptySince = count === 0 ? (instance.emptySince || new Date().toISOString()) : null;
		instance.updatedAt = new Date().toISOString();
		return count;
	}

	async deleteEmptyConnectInstancesBefore(cutoff) {
		const cutoffTime = new Date(cutoff).getTime();
		if (!Number.isFinite(cutoffTime)) return 0;
		let deleted = 0;
		for (const instance of [...this.connectInstances.values()]) {
			if (!instance.emptySince) continue;
			if (new Date(instance.emptySince).getTime() > cutoffTime) continue;
			if (this._connectParticipantCount(instance.id) > 0) continue;
			await this.deleteConnectInstance(instance.id);
			deleted += 1;
		}
		return deleted;
	}

	async recomputeUserAffinities({ dryRun = false } = {}) {
		const { createAffinityAccumulator, summarizeAffinityDiff } = require('../../utils/affinityRecompute');
		const toMs = (value) => {
			const time = new Date(value).getTime();
			return Number.isFinite(time) ? time : 0;
		};
		const acc = createAffinityAccumulator();
		for (const post of this.posts.values()) {
			acc.add(post.userId, post.tags, post.genres, 1, toMs(post.createdAt));
		}
		const scanReactions = (store, delta) => {
			for (const [key, createdAt] of store.entries()) {
				if (createdAt == null) continue;
				const [userId, postId] = String(key).split(':').map(Number);
				const post = this.posts.get(postId);
				if (!post) continue;
				acc.add(userId, post.tags, post.genres, delta, toMs(createdAt));
			}
		};
		scanReactions(this.likes, 1);
		scanReactions(this.stars, 3);
		for (const [userId, feedbacks] of this.postFeedbackByUser.entries()) {
			for (const [postId, kind] of feedbacks.entries()) {
				if (kind !== 'not_interested') continue;
				const post = this.posts.get(Number(postId));
				if (!post) continue;
				acc.add(userId, post.tags, post.genres, -15, toMs(post.createdAt));
			}
		}
		const derived = acc.build();
		const toScoreMap = (store) => {
			const map = new Map();
			for (const [userId, perUser] of store.entries()) {
				const scores = new Map();
				for (const [key, entry] of perUser.entries()) scores.set(key, Number(entry.score) || 0);
				map.set(Number(userId), scores);
			}
			return map;
		};
		const summary = {
			dryRun: Boolean(dryRun),
			keyword: summarizeAffinityDiff(toScoreMap(this.userKeywordAffinityByUser), derived.keyword),
			genre: summarizeAffinityDiff(toScoreMap(this.userGenreAffinityByUser), derived.genre),
		};
		if (dryRun) return summary;
		const applyDerived = (store, next) => {
			store.clear();
			for (const [userId, perUser] of next) {
				const applied = new Map();
				for (const [key, entry] of perUser) {
					applied.set(key, { score: entry.score, updatedAt: entry.updatedAt || Date.now() });
				}
				if (applied.size > 0) store.set(userId, applied);
			}
		};
		applyDerived(this.userKeywordAffinityByUser, derived.keyword);
		applyDerived(this.userGenreAffinityByUser, derived.genre);
		return summary;
	}

	async deleteExpiredRetentionRows({ modLogRetryBefore, modLogSuccessBefore, notificationsBefore, translationTermsBefore, translationsBefore, postEventsCompletedBefore, postEventsFailedBefore, deviceLoginBefore, accountRecoveryBefore, logsBefore, expiredBefore, groupDmSendRequestsBefore, groupHistoryBefore } = {}) {
		const counts = { modLogs: 0, modLogSuccess: 0, notifications: 0, translationTerms: 0, translations: 0, postEventsCompleted: 0, postEventsFailed: 0, deviceLoginRequests: 0, accountRecoveryRequests: 0, logs: 0, sessions: 0, loginApprovals: 0, groupDmSendRequests: 0, dmE2eSessionStates: 0, groupInvites: 0, groupJoinRequests: 0, reputationNoticeClaims: 0 };
		const isBefore = (value, cutoff) => {
			const time = new Date(value).getTime();
			const cutoffTime = new Date(cutoff).getTime();
			return Number.isFinite(time) && Number.isFinite(cutoffTime) && time < cutoffTime;
		};

		const modLogsBefore = this.modLogs.length;
		this.modLogs = this.modLogs.filter(
			(row) => !(row.action === 'moderate_post_retry' && isBefore(row.createdAt, modLogRetryBefore)),
		);
		counts.modLogs = modLogsBefore - this.modLogs.length;

		const modLogsSuccessBefore = this.modLogs.length;
		this.modLogs = this.modLogs.filter(
			(row) => !(row.result === 'success' && isBefore(row.createdAt, modLogSuccessBefore)),
		);
		counts.modLogSuccess = modLogsSuccessBefore - this.modLogs.length;

		const termsCutoffMs = new Date(translationTermsBefore).getTime();
		const translationsCutoffMs = new Date(translationsBefore).getTime();
		const sweepTerms = Number.isFinite(termsCutoffMs);
		const sweepTranslations = Number.isFinite(translationsCutoffMs);
		if (sweepTerms || sweepTranslations) {
			const expiredTermKeys = new Set();
			const expiredTranslationKeys = new Set();
			for (const [key, createdAt] of this.translationCreatedAt || []) {
				if (sweepTerms && createdAt < termsCutoffMs) expiredTermKeys.add(key);
				if (sweepTranslations && createdAt < translationsCutoffMs) expiredTranslationKeys.add(key);
			}
			if (expiredTermKeys.size || expiredTranslationKeys.size) {
				for (const [term, keys] of this.translationTerms || []) {
					let removed = false;
					for (const key of keys) {
						const expiredTerm = expiredTermKeys.has(key);
						if (!expiredTerm && !expiredTranslationKeys.has(key)) continue;
						keys.delete(key);
						removed = true;
						if (expiredTerm) counts.translationTerms += 1;
					}
					if (removed && keys.size === 0) this.translationTerms.delete(term);
				}
				for (const key of expiredTranslationKeys) {
					if (this.translations?.delete(key)) counts.translations += 1;
					this.translationCreatedAt.delete(key);
				}
			}
		}

		for (const notification of [...this.notificationsById.values()]) {
			if (!isBefore(notification.createdAt, notificationsBefore)) continue;
			this.notificationsById.delete(notification.id);
			const list = this.notifications.get(notification.userId);
			if (Array.isArray(list)) {
				const index = list.indexOf(notification);
				if (index >= 0) list.splice(index, 1);
			}
			if (!notification.read) {
				this.unreadNotificationCounts.set(
					notification.userId,
					Math.max(0, (this.unreadNotificationCounts.get(notification.userId) || 0) - 1),
				);
			}
			counts.notifications += 1;
		}

		for (const [token, session] of [...this.sessions.entries()]) {
			if (!isBefore(session.expiresAt, expiredBefore)) continue;
			this.sessions.delete(token);
			counts.sessions += 1;
		}

		// キーコード証明はセッション単位の記録。消えたセッションと
		// 消えた利用者の分は残さない。利用者全体の行は残す。
		if (expiredBefore != null) {
			for (const key of [...this.dmE2ESessionState.keys()]) {
				const separator = key.indexOf(':');
				const userId = Number(key.slice(0, separator));
				const sessionHash = key.slice(separator + 1);
				const session = sessionHash ? this.sessions.get(sessionHash) : null;
				const live = sessionHash === ''
					? this.users.has(userId)
					: Boolean(session) && Number(session.userId) === userId
						&& new Date(session.expiresAt).getTime() > new Date(expiredBefore).getTime();
				if (!live) {
					this.dmE2ESessionState.delete(key);
					counts.dmE2eSessionStates += 1;
				}
			}
		}

		for (const [id, approval] of [...this.loginApprovals.entries()]) {
			if (!isBefore(approval.expiresAt, expiredBefore)) continue;
			this.loginApprovals.delete(id);
			counts.loginApprovals += 1;
		}

		for (const [id, event] of [...this.postEvents.entries()]) {
			if (event.status === 'completed' && isBefore(event.processed_at, postEventsCompletedBefore)) {
				this.postEvents.delete(id);
				counts.postEventsCompleted += 1;
			} else if (event.status === 'failed' && isBefore(event.created_at, postEventsFailedBefore)) {
				this.postEvents.delete(id);
				counts.postEventsFailed += 1;
			}
		}

		for (const [id, request] of [...this.deviceLoginRequests.entries()]) {
			if (!isBefore(request.expiresAt, deviceLoginBefore)) continue;
			this.deviceLoginRequests.delete(id);
			counts.deviceLoginRequests += 1;
		}

		for (const [id, request] of [...this.accountRecoveryRequests.entries()]) {
			if (!['blocked', 'expired', 'consumed'].includes(request.status)) continue;
			if (!isBefore(request.consumedAt || request.decidedAt || request.startedAt, accountRecoveryBefore)) continue;
			this.accountRecoveryRequests.delete(id);
			counts.accountRecoveryRequests += 1;
		}

		const logsBeforeCount = this.logs.length;
		this.logs = this.logs.filter((row) => !isBefore(row.log_time ?? row.logTime, logsBefore));
		counts.logs = logsBeforeCount - this.logs.length;

		for (const [key, record] of [...this.groupDmSendRequests.entries()]) {
			if (!isBefore(record.createdAt, groupDmSendRequestsBefore)) continue;
			this.groupDmSendRequests.delete(key);
			counts.groupDmSendRequests += 1;
		}

		for (const [id, invite] of [...this.groupInvites.entries()]) {
			if (invite.status === 'pending') continue;
			if (!isBefore(invite.respondedAt || invite.createdAt, groupHistoryBefore)) continue;
			this.groupInvites.delete(id);
			counts.groupInvites += 1;
		}

		for (const [id, request] of [...this.groupJoinRequests.entries()]) {
			if (request.status === 'pending') continue;
			if (!isBefore(request.reviewedAt || request.createdAt, groupHistoryBefore)) continue;
			this.groupJoinRequests.delete(id);
			counts.groupJoinRequests += 1;
		}

		// 却下通知の記録は、対象ノートが消えた分だけ残さない。
		for (const key of [...(this.reputationNoticeClaims || [])]) {
			const match = /^note-rejected:(\d+)$/.exec(key);
			if (!match || this.communityNotes.has(Number(match[1]))) continue;
			this.reputationNoticeClaims.delete(key);
			counts.reputationNoticeClaims += 1;
		}

		return counts;
	}

	async createPost(postData) {
		this.attachmentCleanup.check(postData);
		const id = postData.id != null && Number.isSafeInteger(Number(postData.id)) && Number(postData.id) > 0
			? Number(postData.id)
			: this.nextPostId++;
		const now = postData.createdAt ? new Date(postData.createdAt) : new Date();
		const viewContent = postData.viewContent != null
			? String(postData.viewContent)
			: (postData.view_content != null ? String(postData.view_content) : extractViewContent(postData.content || ''));
		const replyTo = postData.replyTo ?? postData.reply_to ?? postData.reply_id ?? null;
		const repostTo = postData.repostTo ?? postData.repost_to ?? postData.repost_id ?? null;
		const normalizedReplyTo = replyTo != null && Number.isInteger(Number(replyTo)) && Number(replyTo) > 0 ? Number(replyTo) : null;
		const normalizedRepostTo = repostTo != null && Number.isInteger(Number(repostTo)) && Number(repostTo) > 0 ? Number(repostTo) : null;
		const extractionVersion = Math.max(0, Math.trunc(Number(
			postData.extractionVersion ?? postData.extraction_version ?? (postData.tagsGeneratedAt ? EXTRACTION_VERSION : 0),
		)) || 0);
		const scheduledOrigin = normalizeScheduledOrigin(postData.scheduledOrigin ?? postData.scheduled_origin);
		const post = {
			id,
			userId: postData.userId,
				content: postData.content,
				viewContent,
				view_content: viewContent,
				tags: Array.isArray(postData.tags) ? [...new Set(postData.tags.map((tag) => String(tag || '').trim().toLowerCase()).filter(Boolean))].slice(0, 10) : [],
				genres: normalizePostGenres(postData.genres),
				tagsGeneratedAt: postData.tagsGeneratedAt || null,
				extractionVersion,
				extraction_version: extractionVersion,
				attachments: postData.attachments || null,
				...readPostOptions(postData),
			mask: !!postData.mask,
			maskReason: (postData.maskReason ?? postData.mask_reason) ? String(postData.maskReason ?? postData.mask_reason) : null,
			mask_reason: (postData.maskReason ?? postData.mask_reason) ? String(postData.maskReason ?? postData.mask_reason) : null,
			language: postData.language ? String(postData.language) : null,
			lock: !!postData.lock,
			ageRating: Number(postData.ageRating ?? postData.age_rating ?? 0) || 0,
			age_rating: Number(postData.ageRating ?? postData.age_rating ?? 0) || 0,
			announcement: !!postData.announcement,
			groupId: postData.groupId ?? postData.group_id ?? null,
			scheduledAt: postData.scheduledAt ?? postData.scheduled_at ?? null,
		scheduledOrigin,
			scheduled_origin: scheduledOrigin,
			group_id: postData.groupId ?? postData.group_id ?? null,
			groupAnnouncement: !!(postData.groupAnnouncement ?? postData.group_announcement),
			group_announcement: !!(postData.groupAnnouncement ?? postData.group_announcement),
			replyControl: String(postData.replyControl ?? postData.reply_control ?? 'everyone'),
			reply_control: String(postData.replyControl ?? postData.reply_control ?? 'everyone'),
			replyTo: normalizedReplyTo,
			reply_to: normalizedReplyTo,
			repostTo: normalizedRepostTo,
			repost_to: normalizedRepostTo,
			like_count: 0,
			likeCount: 0,
			star_count: 0,
			starCount: 0,
			repost_count: 0,
			repostCount: 0,
			reply_count: 0,
			replyCount: 0,
			impression_view_count: 0,
			impressionViewCount: 0,
			impression_reaction_count: 0,
			impressionReactionCount: 0,
			impression_detail_count: 0,
			impressionDetailCount: 0,
			impression_raw_count: 0,
			impressionRawCount: 0,
			createdAt: now,
		};
		this.posts.set(id, post);
		const reward = awardPublishedPost(this.users.get(Number(post.userId)), post);
		if (reward) await this.createNotification(rewardBadgeNotification(Number(post.userId), { ...reward, name: reward.title }));
		this._addPostIndexes(post);
		if (normalizedRepostTo && !post.scheduledAt) {
			this._registerRepost(post.userId, normalizedRepostTo, post.createdAt);
		}
		if (!post.scheduledAt) {
			this._adjustUserKeywordAffinitiesForTags(post.userId, post.tags, 1);
			this._adjustUserGenreAffinitiesForGenres(post.userId, post.genres, 1);
			await this.enqueuePostEvent('post.created', { postId: id, userId: Number(post.userId) }, { postId: id });
		}
		return post;
	}

	async enqueuePostEvent(eventType, payload, { postId = null, availableAt = null } = {}) {
		const event = {
			id: this.nextPostEventId++,
			event_type: String(eventType),
			post_id: postId == null ? null : Number(postId),
			payload: payload && typeof payload === 'object' ? structuredClone(payload) : {},
			status: 'pending',
			attempts: 0,
			available_at: availableAt ? new Date(availableAt).toISOString() : new Date().toISOString(),
			locked_at: null,
			processed_at: null,
			last_error: null,
			created_at: new Date().toISOString(),
		};
		this.postEvents.set(event.id, event);
		return { ...event, payload: structuredClone(event.payload) };
	}

	async getDueScheduledPosts(now = new Date().toISOString(), limit = 100) {
		return [...this.posts.values()].filter(post => post.scheduledAt && post.scheduledAt <= now)
			.sort((a,b) => a.scheduledAt.localeCompare(b.scheduledAt)).slice(0, limit);
	}

	async getStaleExtractionPostIds(currentVersion, limit = 100) {
		const version = Math.max(0, Math.trunc(Number(currentVersion)) || 0);
		const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
		return [...this.posts.values()]
			.filter((post) => (Math.max(0, Math.trunc(Number(post.extractionVersion ?? post.extraction_version)) || 0)) < version
				|| (post.viewContent == null && post.view_content == null))
			.map((post) => Number(post.id))
			.sort((a, b) => a - b)
			.slice(0, safeLimit);
	}

	async publishScheduledPost(postId, now = new Date().toISOString()) {
		const post = this.posts.get(Number(postId));
		if (!post?.scheduledAt || post.scheduledAt > now) return null;
		this._removePostIndexes(post);
		post.createdAt = post.scheduledAt;
		post.scheduledAt = null;
		const reward = awardPublishedPost(this.users.get(Number(post.userId)), post);
		if (reward) await this.createNotification(rewardBadgeNotification(Number(post.userId), { ...reward, name: reward.title }));
		this._addPostIndexes(post);
		// postIdsNewest は createdAt の新しい順。打刻が予約時刻になるため、先頭でなく時刻どおりの位置へ入れ直す。
		const ids = this.postIdsNewest;
		const at = ids.indexOf(Number(post.id));
		if (at >= 0) ids.splice(at, 1);
		const time = new Date(post.createdAt).getTime();
		let to = ids.length;
		for (let i = 0; i < ids.length; i++) {
			const other = this.posts.get(ids[i]);
			const otherTime = other ? new Date(other.createdAt || 0).getTime() : 0;
			if (otherTime < time || (otherTime === time && ids[i] < Number(post.id))) { to = i; break; }
		}
		ids.splice(to, 0, Number(post.id));
		if (post.repostTo != null) {
			this._registerRepost(post.userId, Number(post.repostTo), post.createdAt);
		}
		this._adjustUserKeywordAffinitiesForTags(post.userId, post.tags, 1);
		this._adjustUserGenreAffinitiesForGenres(post.userId, post.genres, 1);
		await this.enqueuePostEvent('post.created', { postId: Number(post.id), userId: Number(post.userId) }, { postId: Number(post.id) });
		return post;
	}

	async claimPostEvents(limit = 50, workerId = null) {
		const now = Date.now();
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
		const claimed = [];
		for (const event of this.postEvents.values()) {
			const available = new Date(event.available_at).getTime();
			const stale = event.status === 'processing' && event.locked_at && now - new Date(event.locked_at).getTime() > 60000;
			if ((!['pending', 'processing'].includes(event.status) || available > now) || (event.status === 'processing' && !stale)) continue;
			event.status = 'processing';
			event.attempts += 1;
			event.locked_at = new Date(now).toISOString();
			event.worker_id = workerId == null ? null : String(workerId);
			claimed.push({ ...event, payload: structuredClone(event.payload) });
			if (claimed.length >= safeLimit) break;
		}
		return claimed;
	}

	async completePostEvent(eventId) {
		const event = this.postEvents.get(Number(eventId));
		if (!event) return false;
		event.status = 'completed';
		event.locked_at = null;
		event.processed_at = new Date().toISOString();
		return true;
	}

	async failPostEvent(eventId, error, retryAt = null) {
		const event = this.postEvents.get(Number(eventId));
		if (!event) return false;
		event.status = retryAt ? 'pending' : 'failed';
		event.available_at = retryAt ? new Date(retryAt).toISOString() : event.available_at;
		event.locked_at = null;
		event.last_error = String(error?.message || error || 'Unknown error').slice(0, 2000);
		return true;
	}

	async processPostCreatedEvent() {}

	async withRecommendationPosts(ids, consume) {
		return consume(ids.map(id => {
			const post = this.posts.get(Number(id));
			return { post, author: post && this.users.get(Number(post.userId)) };
		}));
	}

			async getPostById(id) {
			return this.posts.get(Number(id)) || null;
		}

		async getPostsByIds(postIds) {
			const uniqueIds = [...new Set((postIds || []).map(Number).filter(Number.isInteger))];
			return uniqueIds
				.map((id) => this.posts.get(id))
				.filter(Boolean);
		}

		async getPostReferencesByIds(postIds, maxDepth = 2) {
			const ids = [...new Set((postIds || []).map(Number).filter(Number.isInteger))];
			const normalizedMaxDepth = Math.min(4, Math.max(0, Number(maxDepth) || 0));
			if (ids.length === 0) return [];

			const result = new Map();
			let currentIds = ids;
			for (let depth = 0; depth <= normalizedMaxDepth && currentIds.length > 0; depth += 1) {
				const nextIds = [];
				for (const id of currentIds) {
					const post = this.posts.get(id);
					if (post) {
						result.set(id, post);
						if (post.replyTo != null && !result.has(Number(post.replyTo))) {
							nextIds.push(Number(post.replyTo));
						}
						if (post.repostTo != null && !result.has(Number(post.repostTo))) {
							nextIds.push(Number(post.repostTo));
						}
					}
				}
				currentIds = [...new Set(nextIds)];
			}
			return Array.from(result.values());
		}

		_registerRepost(userId, originalId, createdAt) {
		const key = `${userId}:${originalId}`;
		if (this.reposts.has(key)) return;
		this.reposts.set(key, createdAt ? new Date(createdAt).toISOString() : new Date().toISOString());
		this._updateRepostIndexes(userId, originalId, true);
	}

	_syncPostRowCounters(postId) {
		const id = Number(postId);
		const post = this.posts.get(id);
		if (!post) return;
		post.like_count = this.likeCountByPost.get(id) || 0;
		post.likeCount = post.like_count;
		post.star_count = this.starCountByPost.get(id) || 0;
		post.starCount = post.star_count;
		post.repost_count = this.repostCountByPost.get(id) || 0;
		post.repostCount = post.repost_count;
		post.reply_count = this.replyCountByParent.get(id) || 0;
		post.replyCount = post.reply_count;
		const impressions = this.impressionCountsByPost.get(id) || { view: 0, reaction: 0, detail: 0 };
		post.impression_view_count = impressions.view;
		post.impressionViewCount = impressions.view;
		post.impression_reaction_count = impressions.reaction;
		post.impressionReactionCount = impressions.reaction;
		post.impression_detail_count = impressions.detail;
		post.impressionDetailCount = impressions.detail;
	}

	async auditAndHealPostCounters(postId) {
			const id = Number(postId);
			const post = this.posts.get(id);
			if (!post) return null;

			let likes = 0;
			for (const key of this.likes.keys()) {
				if (Number(key.split(':')[1]) === id) likes += 1;
			}
			let stars = 0;
			for (const key of this.stars.keys()) {
				if (Number(key.split(':')[1]) === id) stars += 1;
			}
			let reposts = 0;
			for (const candidate of this.posts.values()) {
				if (this._publishedRepostTargetId(candidate) === id) reposts += 1;
			}
			let replies = 0;
			for (const candidate of this.posts.values()) {
				if (Number(candidate.replyTo) === id && (candidate.scheduledAt ?? candidate.scheduled_at) == null) replies += 1;
			}
			const sketch = this.impressionSketches.get(id);
			const impressions = {
				view: sketch ? sketch.view.cardinality() : 0,
				reaction: sketch ? sketch.reaction.cardinality() : 0,
				detail: sketch ? sketch.detail.cardinality() : 0,
			};

			this.likeCountByPost.set(id, likes);
			this.starCountByPost.set(id, stars);
			this.repostCountByPost.set(id, reposts);
			this.replyCountByParent.set(id, replies);
			this.impressionCountsByPost.set(id, impressions);

			post.likeCount = likes;
			post.starCount = stars;
			post.repostCount = reposts;
			post.replyCount = replies;
			this._syncPostRowCounters(id);
			return post;
		}

		async auditAndHealUserCounters(userId) {
			const id = Number(userId);
			const user = this.users.get(id);
			if (!user) return null;

			const followers = this.followerIdsByUser.get(id)?.size || 0;
			const followings = this.followingIdsByUser.get(id)?.size || 0;
			const posts = this.userPostCount.get(id) || 0;

			return {
				userId: id,
				followerCount: followers,
				followingCount: followings,
				postCount: posts,
			};
		}

		_getPublishedRepostTargets(postIds, currentUserId) {
			const targets = new Set(postIds);
			const reposted = new Set();
			const viewerId = Number(currentUserId);
			if (!Number.isSafeInteger(viewerId) || viewerId <= 0) return reposted;
			for (const id of this.postIdsByUser.get(viewerId) || []) {
				const targetId = this._publishedRepostTargetId(this.posts.get(id));
				if (targets.has(targetId)) reposted.add(targetId);
				if (reposted.size === targets.size) break;
			}
			return reposted;
		}

		async getPostMetricsBatch(postIds, currentUserId = null) {
			const ids = [...new Set((postIds || []).map(Number).filter(Number.isInteger))];
			const reposted = this._getPublishedRepostTargets(ids, currentUserId);
			return ids.map((id) => {
				const impressions = this.impressionCountsByPost.get(id) || { view: 0, reaction: 0, detail: 0 };
				const post = this.posts.get(id);
				return {
					post_id: id,
					like_count: this.likeCountByPost.get(id) || 0,
					star_count: this.starCountByPost.get(id) || 0,
					reply_count: this.replyCountByParent.get(id) || 0,
					repost_count: this.repostCountByPost.get(id) || 0,
					impression_view_count: impressions.view,
					impression_reaction_count: impressions.reaction,
					impression_detail_count: impressions.detail,
					impression_raw_count: Number(post?.impression_raw_count ?? post?.impressionRawCount) || 0,
					liked_by_me: currentUserId != null && this.likes.has(`${Number(currentUserId)}:${id}`),
					starred_by_me: currentUserId != null && this.stars.has(`${Number(currentUserId)}:${id}`),
					reposted_by_me: reposted.has(id),
				};
			});
		}

		async recordImpressions(userId, postIds, kind) {
			const viewerId = Number(userId);
			if (!Number.isSafeInteger(viewerId) || viewerId <= 0) return [];
			if (!['view', 'reaction', 'detail'].includes(kind)) return [];
			const recorded = [];
			for (const postId of [...new Set((postIds || []).map(Number).filter(Number.isSafeInteger))]) {
				if (postId <= 0 || !this.posts.has(postId)) continue;
				let sketch = this.impressionSketches.get(postId);
				if (!sketch) {
					sketch = { view: new RoaringBitmap(), reaction: new RoaringBitmap(), detail: new RoaringBitmap() };
					this.impressionSketches.set(postId, sketch);
				}
				if (!sketch[kind].add(viewerId)) continue;
				const counts = this.impressionCountsByPost.get(postId) || { view: 0, reaction: 0, detail: 0 };
				counts[kind] = sketch[kind].cardinality();
				this.impressionCountsByPost.set(postId, counts);
				this._syncPostRowCounters(postId);
				recorded.push(postId);
			}
			return recorded;
		}

		async recordRecentViews(userId, postIds) {
			const viewerId = Number(userId);
			if (!Number.isSafeInteger(viewerId) || viewerId <= 0) return [];
			const ids = [...new Set((postIds || []).map(Number)
				.filter((id) => Number.isSafeInteger(id) && id > 0))];
			if (ids.length === 0) return [];
			let views = this.recentViews.get(viewerId);
			if (!views) {
				views = new Map();
				this.recentViews.set(viewerId, views);
			}
			const now = Date.now();
			for (const postId of ids) {
				views.delete(postId);
				views.set(postId, now);
			}
			while (views.size > RECENT_VIEWS_MAX) {
				views.delete(views.keys().next().value);
			}
			return ids;
		}

		async getViewedPostIds(userId, postIds) {
			const viewerId = Number(userId);
			if (!Number.isSafeInteger(viewerId) || viewerId <= 0) return new Set();
			const views = this.recentViews.get(viewerId);
			if (!views) return new Set();
			const ids = new Set((postIds || []).map(Number)
				.filter((id) => Number.isSafeInteger(id) && id > 0));
			return new Set([...ids].filter((id) => views.has(id)));
		}

		async addRawImpressions(postIds, counts = null) {
			const seen = new Set();
			(postIds || []).forEach((postId, index) => {
				const id = Number(postId);
				if (!Number.isSafeInteger(id) || seen.has(id)) return;
				seen.add(id);
				const post = this.posts.get(id);
				if (!post) return;
				const delta = counts ? Math.trunc(Number(counts[index])) : 1;
				post.impression_raw_count = (Number(post.impression_raw_count) || 0)
					+ (Number.isSafeInteger(delta) && delta > 0 ? delta : 1);
				post.impressionRawCount = post.impression_raw_count;
			});
		}

		async getImpressionCounts(postId) {
			const counts = this.impressionCountsByPost.get(Number(postId)) || { view: 0, reaction: 0, detail: 0 };
			const post = this.posts.get(Number(postId));
			return {
				view: counts.view,
				reaction: counts.reaction,
				detail: counts.detail,
				raw: Number(post?.impression_raw_count ?? post?.impressionRawCount) || 0,
			};
		}

		async getViewerPostReactions(postIds, currentUserId) {
			const viewerId = Number(currentUserId);
			if (!Number.isInteger(viewerId) || viewerId <= 0) return [];
			const ids = [...new Set((postIds || []).map(Number).filter(Number.isInteger))];
			const reposted = this._getPublishedRepostTargets(ids, viewerId);
			return ids.map((postId) => ({
				post_id: postId,
				liked_by_me: this.likes.has(`${viewerId}:${postId}`),
				starred_by_me: this.stars.has(`${viewerId}:${postId}`),
				reposted_by_me: reposted.has(postId),
			}));
		}

		async updatePost(postId, fields) {

		const post = this.posts.get(postId);
		if (!post) return null;
		this.attachmentCleanup.check(fields);
		const previous = fields.attachments === undefined ? null : { userId: post.userId, attachments: post.attachments };
		const previousTags = Array.isArray(post.tags) ? [...post.tags] : [];
		const previousGenres = normalizePostGenres(post.genres);
			if (fields.content !== undefined) {
				post.content = fields.content;
				post.viewContent = extractViewContent(fields.content);
				post.view_content = post.viewContent;
			}
			if (fields.viewContent !== undefined || fields.view_content !== undefined) {
				post.viewContent = String(fields.viewContent ?? fields.view_content ?? '');
				post.view_content = post.viewContent;
			}
			if (fields.tags !== undefined) post.tags = Array.isArray(fields.tags) ? [...new Set(fields.tags.map((tag) => String(tag || '').trim().toLowerCase()).filter(Boolean))].slice(0, 10) : [];
			if (fields.genres !== undefined) post.genres = normalizePostGenres(fields.genres);
			if (fields.tagsGeneratedAt !== undefined) post.tagsGeneratedAt = fields.tagsGeneratedAt || null;
			if (fields.extractionVersion !== undefined || fields.extraction_version !== undefined) {
				post.extractionVersion = Math.max(0, Math.trunc(Number(fields.extractionVersion ?? fields.extraction_version)) || 0);
				post.extraction_version = post.extractionVersion;
			}
			if (fields.attachments !== undefined) post.attachments = fields.attachments;
			if (fields.postOptions !== undefined) Object.assign(post, readPostOptions(fields.postOptions));
					if (fields.mask !== undefined) post.mask = !!fields.mask;
					if (fields.mask_reason !== undefined || fields.maskReason !== undefined) {
						const reason = fields.maskReason ?? fields.mask_reason;
						post.maskReason = reason ? String(reason) : null;
						post.mask_reason = post.maskReason;
					}
					if (fields.language !== undefined) post.language = fields.language ? String(fields.language) : null;
			if (fields.lock !== undefined) post.lock = !!fields.lock;
			if (fields.age_rating !== undefined || fields.ageRating !== undefined) {
				post.ageRating = Number(fields.ageRating ?? fields.age_rating ?? 0) || 0;
				post.age_rating = post.ageRating;
			}
			if (fields.reply_control !== undefined || fields.replyControl !== undefined) {
				post.replyControl = String(fields.reply_control ?? fields.replyControl ?? 'everyone');
				post.reply_control = post.replyControl;
			}
			if (fields.tags !== undefined) {
				this._adjustUserKeywordAffinitiesForTags(post.userId, previousTags, -1);
				this._adjustUserKeywordAffinitiesForTags(post.userId, post.tags, 1);
			}
			if (fields.genres !== undefined) {
				this._adjustUserGenreAffinitiesForGenres(post.userId, previousGenres, -1);
				this._adjustUserGenreAffinitiesForGenres(post.userId, post.genres, 1);
			}
			if (previous) await this.attachmentCleanup.release([previous]);
			return post;

	}

	
		async getPostDetail(id, currentUserId = null) {
		const postId = Number(id);
		const post = this.posts.get(postId);
		if (!post) return null;

		// このアダプターでは関連データがすべてMap索引にあるため、非同期メソッドを
		// 経由せず直接参照して、不要なPromise生成を避ける。
		const author = this.users.get(Number(post.userId)) || null;
		const likeCount = this.likeCountByPost.get(postId) || 0;
		const starCount = this.starCountByPost.get(postId) || 0;
		const viewerId = currentUserId == null ? null : Number(currentUserId);
		const likedByMe = viewerId != null && this.likes.has(`${viewerId}:${postId}`);
		const starredByMe = viewerId != null && this.stars.has(`${viewerId}:${postId}`);
		let parentPost = null;
		if (post.replyTo) {
			const parent = this.posts.get(Number(post.replyTo));
			if (parent) {
				const parentAuthor = this.users.get(Number(parent.userId)) || null;
				parentPost = {
					id: parent.id,
					content: parent.content?.substring(
						0,
						config.limits.parentPostPreviewLength,
					),
					author: parentAuthor
						? { id: parentAuthor.id, name: parentAuthor.name }
						: null,
				};
			}
		}

		return {
			...post,
			author: author
				? {
						id: author.id,
						name: author.name,
						scid: author.scid,
						handle: author.handle,
						icon_data: author.icon_data,
						me: author.me || author.bio || '',
						bio: author.bio || author.me || '',
						header_image: author.header_image || null,
						verify: Boolean(author.verify),
						admin: Boolean(author.admin),
						reward_badges: author.reward_badges || [],
						settings: author.settings || {},
						block: Array.isArray(author.block) ? author.block : [],
						created_at: author.created_at,
					}
				: null,
			like_count: likeCount,
			liked_by_me: likedByMe,
			star_count: starCount,
			starred_by_me: starredByMe,
			impression_view_count: (this.impressionCountsByPost.get(postId) || { view: 0 }).view,
			impression_reaction_count: (this.impressionCountsByPost.get(postId) || { reaction: 0 }).reaction,
			impression_detail_count: (this.impressionCountsByPost.get(postId) || { detail: 0 }).detail,
			parent_post: parentPost,
		};
	}

	
	_isPublicRecommendationPost(post) {
		if (!post || (post.scheduledAt ?? post.scheduled_at) || (post.groupId ?? post.group_id)
			|| post.lock || (post.visibility && post.visibility !== 'public')
			|| (post.visibilityTargets != null && (!Array.isArray(post.visibilityTargets) || post.visibilityTargets.length))) return false;
		const actor = this.users.get(Number(post.userId ?? post.user_id));
		return !!actor && Number(actor.id) > 0 && !actor.shadow && !actor.freeze && !actor.account_operation && !actor.settings?.lock;
	}

	async getRecentPostScoringRows(limit = 30) {
		const normalizedLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
		const posts = [];
		for (const id of this.postIdsNewest) {
			const post = this.posts.get(id);
			if (!this._isPublicRecommendationPost(post) || (post.replyTo ?? post.reply_to) != null
				|| (post.repostTo ?? post.repost_to) != null || this.users.get(Number(post.userId ?? post.user_id))?.auth_provider === 'imposter') continue;
			posts.push({
				id: post.id, userId: post.userId ?? post.user_id, createdAt: post.createdAt ?? post.created_at,
				tags: post.tags, genres: post.genres,
				like_count: post.likeCount ?? post.like_count, star_count: post.starCount ?? post.star_count,
				repost_count: post.repostCount ?? post.repost_count, reply_count: post.replyCount ?? post.reply_count,
				recommendation_penalty: post.recommendationPenalty ?? post.recommendation_penalty,
			});
			if (posts.length >= normalizedLimit) break;
		}
		return posts;
	}

	
	async getAccountAnalyticsPosts(userId, since, until, afterId, limit) {
		const start = Date.parse(since);
		const end = Date.parse(until);
		const posts = (this.postIdsByUser.get(Number(userId)) || [])
			.filter((id) => id > afterId)
			.map((id) => this.posts.get(id))
			.filter((post) => {
				if (!post || (post.scheduledAt ?? post.scheduled_at)) return false;
				const date = Date.parse(post.createdAt ?? post.created_at);
				return date >= start && date <= end;
			})
			.sort((a, b) => a.id - b.id)
			.slice(0, limit);
		const metrics = await this.getPostMetricsBatch(posts.map((post) => post.id));
		return posts.map((post, i) => ({ ...metrics[i], id: post.id, created_at: post.createdAt ?? post.created_at }));
	}

	_recordFollowerChange(userId, delta) {
		const day = new Date().toISOString().slice(0, 10);
		const changes = this.followerDailyChanges.get(userId) || new Map();
		changes.set(day, (changes.get(day) || 0) + delta);
		for (const date of changes.keys()) {
			if (Date.parse(day) - Date.parse(date) >= 28 * 86400000) changes.delete(date);
		}
		this.followerDailyChanges.set(userId, changes);
	}

	async getAccountFollowers(userId, since) {
		const id = Number(userId);
		const changes = Array.from(this.followerDailyChanges.get(id) || [], ([date, delta]) => ({ date, delta }));
		return {
			start: this.followerHistoryStart,
			total: this.followerIdsByUser.get(id)?.size || 0,
			changes: changes.filter(({ date }) => date >= since.slice(0, 10)),
		};
	}

	async getSitemapEntries(limit) {
		const latest = (rows) => rows.sort((a, b) =>
			(Date.parse(b.createdAt ?? b.created_at) || 0) - (Date.parse(a.createdAt ?? a.created_at) || 0)
			|| (typeof a.id === 'number' ? b.id - a.id : String(b.id).localeCompare(String(a.id))))
			.slice(0, limit);
		return {
			users: latest([...this.users.values()].filter(isIndexableUser)).map(({ id, handle_id }) => ({ id, handle_id })),
			posts: latest([...this.posts.values()].filter((post) => isIndexablePost(post, this.users.get(post.userId))))
				.map(({ id }) => ({ id })),
		};
	}

		async getPostsByUserId(userId, limit = config.limits.timelinePageSize, _currentUserId = null, offset = 0) {
			const ids = this.postIdsByUser.get(Number(userId)) || [];
			const start = Math.max(0, Number(offset) || 0);
			return ids
				.map((id) => this.posts.get(id))
				.filter((post) => post && !post.groupId && !post.group_id)
				.slice(start, start + Math.max(0, Number(limit) || 0));
		}

		async getScheduledPostsByUser(userId, now = new Date().toISOString(), { limit = 50, offset = 0 } = {}) {
			const nowIso = String(now);
			const normalizedLimit = Math.max(0, Number(limit) || 0);
			const normalizedOffset = Math.max(0, Number(offset) || 0);
			const matches = [];
			for (const id of (this.postIdsByUser.get(Number(userId)) || [])) {
				const post = this.posts.get(id);
				if (!post || post.groupId || post.group_id) continue;
				const scheduledAt = post.scheduledAt ?? post.scheduled_at ?? null;
				if (!scheduledAt || String(scheduledAt) <= nowIso) continue;
				matches.push(post);
			}
			matches.sort((a, b) => String(a.scheduledAt ?? a.scheduled_at).localeCompare(String(b.scheduledAt ?? b.scheduled_at)));
			return matches.slice(normalizedOffset, normalizedOffset + normalizedLimit);
		}

	async toggleLike(userId, postId) {
		const key = `${userId}:${postId}`;
		const currentlyLiked = this.likes.has(key);
		const hadKnownTime = this.likes.get(key) != null;
		this._updateUserReactionIndex(this.likedUserIdsByPost, Number(postId), Number(userId), !currentlyLiked);

		const currentCount = this.likeCountByPost.get(postId) || 0;
			if (currentlyLiked) {
				this.likes.delete(key);
				this._updateUserReactionIndex(this.likedPostIdsByUser, userId, postId, false);
				this.likeCountByPost.set(postId, Math.max(0, currentCount - 1));
				if (hadKnownTime) {
					this._adjustUserKeywordAffinities(userId, postId, -1);
					this._adjustUserGenreAffinities(userId, postId, -1);
				}
							} else {
					this.likes.set(key, new Date().toISOString());
					this._updateUserReactionIndex(this.likedPostIdsByUser, userId, postId, true);

					this.likeCountByPost.set(postId, currentCount + 1);
					this._adjustUserKeywordAffinities(userId, postId, 1);
					this._adjustUserGenreAffinities(userId, postId, 1);
				}

		const count = this.likeCountByPost.get(postId) || 0;
		this._syncPostRowCounters(postId);

		return {
			liked: !currentlyLiked,
			count,
		};
	}

	getLikeCountForPost(postId) {
		return this.likeCountByPost.get(Number(postId)) || 0;
	}

	async getLikeCount(postId) {
		return this.getLikeCountForPost(postId);
	}

	async hasUserLikedPost(userId, postId) {
		return this.likes.has(`${userId}:${postId}`);
	}

	async queryCollection(operation, ...values) {
		return this.collections.query(operation, ...values);
	}

	async toggleStar(userId, postId) {
		const key = `${userId}:${postId}`;
		const currentlyStarred = this.stars.has(key);
		const hadKnownTime = this.stars.get(key) != null;
		this._updateUserReactionIndex(this.starredUserIdsByPost, Number(postId), Number(userId), !currentlyStarred);

		const currentCount = this.starCountByPost.get(postId) || 0;
			if (currentlyStarred) {
				this.collections.clearBookmarkFolder(userId, postId);
				this.stars.delete(key);
				this._updateUserReactionIndex(this.starredPostIdsByUser, userId, postId, false);
				this.starCountByPost.set(postId, Math.max(0, currentCount - 1));
				if (hadKnownTime) {
					this._adjustUserKeywordAffinities(userId, postId, -3);
					this._adjustUserGenreAffinities(userId, postId, -3);
				}
							} else {
					this.stars.set(key, new Date().toISOString());
					this._updateUserReactionIndex(this.starredPostIdsByUser, userId, postId, true);

					this.starCountByPost.set(postId, currentCount + 1);
					this._adjustUserKeywordAffinities(userId, postId, 3);
					this._adjustUserGenreAffinities(userId, postId, 3);
				}

		const count = this.starCountByPost.get(postId) || 0;
		this._syncPostRowCounters(postId);

		return {
			starred: !currentlyStarred,
			count,
		};
	}

	getStarCountForPost(postId) {
		return this.starCountByPost.get(Number(postId)) || 0;
	}

	async getStarCount(postId) {
		return this.getStarCountForPost(postId);
	}

	async hasUserStarredPost(userId, postId) {
		return this.stars.has(`${userId}:${postId}`);
	}

	
	async getDmList(userId) {
		// 簡易実装：uniqueChannelId に userId が含まれるチャネルをすべて返す
		const channels = Array.from(this.dmChannels.values())
			.filter((ch) => ch.participants.includes(userId))
			.map((ch) => {
				const otherUserId = ch.participants.find((id) => id !== userId);
				const otherUser = otherUserId
					? this.getUserById(otherUserId)
					: null;

				const lastMsg = ch.messages[ch.messages.length - 1] || null;

				return {
					id: ch.id,
					participants: ch.participants,
					other_user: otherUser
						? {
								id: otherUser.id,
								name: otherUser.name,
								scid: otherUser.scid,
							}
						: null,
					last_message: lastMsg
						? {
								id: lastMsg.id,
								content: lastMsg.content,
								sender_id: lastMsg.senderId,
								sent_at: lastMsg.sentAt,
							}
						: null,
					unread_count: ch.unreadCounts?.[userId] || 0,
				};
			});

		return channels;
	}

	
	async getOrCreateDmChannel(userId1, userId2) {
		const [user1, user2] =
			userId1 < userId2 ? [userId1, userId2] : [userId2, userId1];
		const channelId = `${user1}:${user2}`;

		if (!this.dmChannels.has(channelId)) {
			this.dmChannels.set(channelId, {
				id: channelId,
				participants: [user1, user2],
				messages: [],
				createdAt: new Date(),
				unreadCounts: { [user1]: 0, [user2]: 0 },
			});
		}

		return this.dmChannels.get(channelId);
	}

	
	async getDmMessages(channelId, limit = 50, offset = 0) {
		const channel = this.dmChannels.get(channelId);
		if (!channel) return [];

		const allMessages = channel.messages.slice().reverse();
		return allMessages.slice(offset, offset + limit).reverse();
	}

	
	async sendDmMessage(channelId, senderId, content, meta = {}) {
		const channel = this.dmChannels.get(channelId);
		if (!channel) throw new Error('Channel not found');

		const id = meta?.id != null && Number.isSafeInteger(Number(meta.id)) && Number(meta.id) > 0
			? Number(meta.id)
			: Number(`${Date.now() % 1000000000}${crypto.randomInt(0, 1000).toString().padStart(3, '0')}`);

		const message = {
			id,
			channelId,
			channel_id: channelId,
			senderId: Number(senderId),
			sender_id: Number(senderId),
			content: String(content || ''),
			sentAt: meta?.sentAt ? new Date(meta.sentAt) : new Date(),
			sent_at: meta?.sentAt ? new Date(meta.sentAt).toISOString() : new Date().toISOString(),
			readAt: null,
			read_at: null,
		};

		channel.messages.push(message);

		for (const participantId of channel.participants) {
			if (participantId !== senderId) {
				channel.unreadCounts[participantId] =
					(channel.unreadCounts[participantId] || 0) + 1;
			}
		}

		return message;
	}

	
	async markDmMessagesAsRead(channelId, userId) {
		const channel = this.dmChannels.get(channelId);
		if (!channel) throw new Error('Channel not found');

		channel.unreadCounts[userId] = 0;

		for (const msg of channel.messages) {
			if (msg.senderId !== userId && !msg.readAt) {
				msg.readAt = new Date();
			}
		}
	}

	
	async getUnreadDmCount(userId) {
		let total = 0;
		for (const channel of this.dmChannels.values()) {
			if (channel.participants.includes(userId)) {
				total += channel.unreadCounts[userId] || 0;
			}
		}
		return total;
	}

	_serializeGroupDm(dm, userId) {
		return {
			id: dm.id,
			title: dm.title || '',
			icon_data: dm.icon_data || null,
			member: dm.member.slice(),
			accepted: Array.isArray(dm.accepted) ? dm.accepted.slice() : dm.member.slice(),
			host_id: dm.host_id,
			state_version: String(dm.state_version ?? 0),
			time: dm.time,
			post: dm.post ? dm.post.slice() : [],
			unread: dm.unread ? { ...dm.unread } : {},
			unread_count: (dm.unread && dm.unread[userId]) || 0,
		};
	}

	async getGroupDmsForUser(userId, { limit = 50, offset = 0 } = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const dmIds = this.groupDmIdsByMember.get(Number(userId)) || new Set();
		const result = [...dmIds]
			.map((dmId) => this.groupDms.get(dmId))
			.filter(Boolean)
			.map((dm) => this._serializeGroupDm(dm, userId));
		result.sort((a, b) => new Date(b.time) - new Date(a.time));
		return result.slice(safeOffset, safeOffset + safeLimit);
	}

	async getGroupDmVisibilityDataForUser(userId, dmIds = null) {
		const memberDmIds = this.groupDmIdsByMember.get(Number(userId)) || new Set();
		const ids = dmIds == null ? [...memberDmIds] : [...new Set(dmIds.map(Number))].filter((id) => memberDmIds.has(id));
		return ids.map((dmId) => {
			const dm = this.groupDms.get(dmId);
			const unreadCount = Number(dm?.unread?.[userId] ?? dm?.unread?.[String(userId)] ?? 0);
			return dm && unreadCount > 0 ? {
				id: dm.id,
				member: (dm.member || []).map(Number),
				accepted: Array.isArray(dm.accepted) ? dm.accepted.map(Number) : (dm.member || []).map(Number),
				unread: dm.unread || {},
				unread_author_ids: [...new Set((dm.post || []).slice(-unreadCount)
					.map((message) => Number(message?.userid)).filter(Number.isInteger))],
			} : null;
		}).filter(Boolean);
	}

		async getGroupDm(dmId) {
			return this.groupDms.get(dmId)
				|| this.groupDms.get(Number(dmId))
				|| null;
		}

	async getGroupDmWindowMeta(dmId) {
		const dm = await this.getGroupDm(dmId);
		if (!dm) return null;
		const total = Array.isArray(dm.post) ? dm.post.length : 0;
		return {
			id: dm.id,
			host_id: dm.host_id,
			state_version: dm.state_version,
			title: dm.title || '',
			icon_data: dm.icon_data || null,
			member: (dm.member || []).slice(),
			accepted: Array.isArray(dm.accepted) ? dm.accepted.slice() : (dm.member || []).slice(),
			unread: dm.unread ? { ...dm.unread } : {},
			post: [],
			message_count: total,
			total_count: total,
			time: dm.time,
			created_at: dm.created_at,
		};
	}

	async getGroupDmMessageSlice(dmId, start, end) {
		const dm = await this.getGroupDm(dmId);
		if (!dm || !Array.isArray(dm.post)) return [];
		const s = Math.max(0, Math.floor(Number(start)) || 0);
		const e = Math.floor(Number(end));
		if (!Number.isFinite(e) || e < s) return [];
		return dm.post.slice(s, e + 1);
	}

	async getGroupDmAuthorIds(dmId, start = null, end = null) {
		const dm = await this.getGroupDm(dmId);
		if (!dm || !Array.isArray(dm.post)) return [];
		if (start != null && end != null) {
			const s = Math.max(0, Math.floor(Number(start)) || 0);
			const e = Math.floor(Number(end));
			if (!Number.isFinite(e) || e < s) return [];
			return dm.post.slice(s, e + 1).map((message) => message?.userid);
		}
		return dm.post.map((message) => message?.userid);
	}

	// 候補著者だけの発言件数を返す。全履歴の著者ID列は返さない。
	async getGroupDmAuthorCounts(dmId, authorIds, start = null, end = null) {
		const counts = new Map();
		const wanted = new Set((authorIds || []).map(Number).filter(Number.isInteger));
		if (wanted.size === 0) return counts;
		const dm = await this.getGroupDm(dmId);
		if (!dm || !Array.isArray(dm.post)) return counts;
		let messages = dm.post;
		if (start != null && end != null) {
			const s = Math.max(0, Math.floor(Number(start)) || 0);
			const e = Math.floor(Number(end));
			if (!Number.isFinite(e) || e < s) return counts;
			messages = messages.slice(s, e + 1);
		}
		for (const message of messages) {
			const authorId = Number(message?.userid);
			if (wanted.has(authorId)) counts.set(authorId, (counts.get(authorId) || 0) + 1);
		}
		return counts;
	}

	async getGroupDmExistingMessageIds(dmId, messageIds) {
		const dm = await this.getGroupDm(dmId);
		const existing = new Set();
		if (!dm || !Array.isArray(dm.post)) return existing;
		const present = new Set(dm.post.map((message) => String(message?.id)));
		for (const messageId of messageIds || []) {
			if (present.has(String(messageId))) existing.add(String(messageId));
		}
		return existing;
	}

	async getGroupDmMessageIndex(dmId, messageId) {
		const dm = await this.getGroupDm(dmId);
		if (!dm || !Array.isArray(dm.post)) return -1;
		return dm.post.findIndex((message) => String(message?.id) === String(messageId));
	}

	async getBlockerUserIds(userId) {
		const uid = Number(userId);
		if (!Number.isInteger(uid) || uid < 0) return [];
		const blockers = [];
		for (const user of this.users.values()) {
			if (normalizeBlockList(user?.block, user?.id).includes(uid)) blockers.push(Number(user.id));
		}
		return blockers;
	}

	async createGroupDm(dmData) {
		const id = this.nextDmId++;
		const dm = {
			id,
			host_id: dmData.hostId,
			state_version: 0,
			member: dmData.member.slice(),
			accepted: Array.isArray(dmData.accepted) ? dmData.accepted.slice() : dmData.member.slice(),
			title: dmData.title || '',
			icon_data: null,
			time: new Date().toISOString(),
			post: [],
			unread: dmData.unread && typeof dmData.unread === 'object' ? { ...dmData.unread } : {},
		};
		this.groupDms.set(id, dm);
		this._addGroupDmMemberIndexes(dm);
		return this._serializeGroupDm(dm, dmData.hostId);
	}

	async updateGroupDm(dmId, updates, expectedPost = undefined, expectedState = undefined) {
		const dm = this.groupDms.get(Number(dmId));
		if (!dm) return null;
		if (expectedPost !== undefined && JSON.stringify(dm.post) !== JSON.stringify(expectedPost)) return null;
		if (expectedState && (String(dm.state_version ?? 0) !== String(expectedState.state_version) || Number(dm.host_id) !== Number(expectedState.host_id)
			|| JSON.stringify(dm.member) !== JSON.stringify(expectedState.member)
			|| JSON.stringify(dm.accepted ?? dm.member) !== JSON.stringify(expectedState.accepted))) return null;

		this.attachmentCleanup.check(updates);
		const previousHost = dm.host_id;
		const previousIcon = dm.icon_data;
		const previous = updates.post !== undefined ? dm.post : null;
		if (updates.title !== undefined) dm.title = updates.title;
		if (updates.icon_data !== undefined) dm.icon_data = updates.icon_data == null ? null : String(updates.icon_data);
		if (updates.member !== undefined) {
			this._removeGroupDmMemberIndexes(dm);
			const memberSet = new Set(updates.member.map(Number).filter(Number.isInteger));
			dm.member = Array.from(memberSet);
			this._addGroupDmMemberIndexes(dm);
		}
		if (updates.accepted !== undefined) {
			dm.accepted = Array.from(new Set(updates.accepted.map(Number).filter(Number.isInteger)));
		}
		if (updates.host_id !== undefined && updates.host_id !== null) {
			dm.host_id = updates.host_id;
		}
		updateDmCustody(dm, previousHost, previousIcon);
		if (updates.post !== undefined) dm.post = updates.post.slice();
		if (updates.time !== undefined) dm.time = updates.time;

		if (['title', 'member', 'accepted', 'host_id', 'post', 'time', 'icon_data'].some((key) => updates[key] !== undefined)) dm.state_version = (dm.state_version ?? 0) + 1;
		if (previous) await this.attachmentCleanup.release(previous.filter((message) => message?.type === 'user'));
		return this._serializeGroupDm(dm, dm.host_id);
	}

	async editGroupDmMessage(dmId, messageId, userId, content, e2e = null) {
		const dm = this.groupDms.get(Number(dmId));
		if (!dm) return { error: 'not_found' };
		if (!dm.member.map(Number).includes(Number(userId))) return { error: 'forbidden' };
		const accepted = Array.isArray(dm.accepted) ? dm.accepted : (Array.isArray(dm.unread?._accepted) ? dm.unread._accepted : dm.member);
		if (!accepted.map(Number).includes(Number(userId))) return { error: 'forbidden' };
		const index = (dm.post || []).findIndex((item) => String(item.id) === String(messageId));
		if (index < 0) return { error: 'not_found' };
		const message = dm.post[index];
		if (Number(message.userid) !== Number(userId) || message.type !== 'user' || message.deleted || message.deleted_at) return { error: 'forbidden' };
		// 暗号化メッセージは封筒の差し替えだけ、平文は本文の差し替えだけ認める。
		if (Boolean(message.e2e) !== Boolean(e2e)) return { error: 'forbidden' };
		dm.post[index] = e2e
			? { ...message, content: '', e2e, edited_at: new Date().toISOString() }
			: { ...message, content, edited_at: new Date().toISOString() };
		dm.state_version = (dm.state_version ?? 0) + 1;
		return { message: dm.post[index], member: dm.member.filter((id) => accepted.map(Number).includes(Number(id))) };
	}

	_groupDmMessageEntry(dmId, messageId, userId, { allowSystem = false } = {}) {
		const dm = this.groupDms.get(Number(dmId));
		if (!dm) return null;
		let index = -1;
		for (let position = 0; position < (dm.post || []).length; position++) {
			if (String(dm.post[position]?.id) !== String(messageId)) continue;
			if (index !== -1) return null;
			index = position;
		}
		const target = dmReactionTarget(dm.post?.[index], dm.member, dm.accepted ?? dm.unread?._accepted, userId, { allowSystem });
		return target ? { dm, index, target } : null;
	}

	async getGroupDmReactionTarget(dmId, messageId, userId) {
		return this._groupDmMessageEntry(dmId, messageId, userId)?.target ?? null;
	}

	async getGroupDmReadTarget(dmId, messageId, userId) {
		return this._groupDmMessageEntry(dmId, messageId, userId, { allowSystem: true })?.target ?? null;
	}

	async setGroupDmReaction(dmId, messageId, userId, reaction, add, expected) {
		const entry = this._groupDmMessageEntry(dmId, messageId, userId);
		if (!entry) return { error: 'not_found' };
		const { dm, index, target } = entry;
		if (!sameDmReactionTarget(target, expected)) return { error: 'conflict' };
		const result = updateDmReactions(target.message, Number(userId), reaction, add, target.audience);
		if (result.error) return result;
		if (result.changed) {
			dm.post[index] = result.message;
			dm.state_version = (dm.state_version ?? 0) + 1;
		}
		return { ...result, audience: target.audience };
	}

	async deleteGroupDmMessage(dmId, messageId, userId, expectedState = undefined) {
		const dm = this.groupDms.get(Number(dmId));
		if (!dm) return { error: 'not_found' };
		if (expectedState && (String(dm.state_version ?? 0) !== String(expectedState.state_version) || Number(dm.host_id) !== Number(expectedState.host_id)
			|| JSON.stringify(dm.member) !== JSON.stringify(expectedState.member)
			|| JSON.stringify(dm.accepted ?? dm.member) !== JSON.stringify(expectedState.accepted))) return { error: 'conflict' };
		const members = (dm.member || []).map(Number);
		const accepted = Array.isArray(dm.accepted) ? dm.accepted.map(Number) : (Array.isArray(dm.unread?._accepted) ? dm.unread._accepted.map(Number) : members);
		if (!members.includes(Number(userId)) || !accepted.includes(Number(userId))) return { error: 'not_found' };
		const posts = Array.isArray(dm.post) ? dm.post : [];
		const matches = posts.filter((message) => String(message?.id) === String(messageId));
		if (matches.length !== 1) return { error: 'not_found' };
		const target = matches[0];
		if (!target || target.type !== 'user' || Number(target.userid) !== Number(userId)) return { error: 'not_found' };
		dm.post = posts.filter((message) => message !== target).map((message) => {
			if (!message || message.type !== 'user' || Number(message.userid) !== Number(userId) || String(message.reply_to) !== String(messageId)) return message;
			const { reply_to: _replyTo, ...rest } = message;
			return rest;
		});
		dm.state_version = (dm.state_version ?? 0) + 1;
		await this.attachmentCleanup.release([target]);
		return { success: true, message: target, audience: members.filter(id => accepted.includes(id)) };
	}

	async updateGroupDmMessageReactions(dmId, messageId, userId, emoji, action) {
		const dm = this.groupDms.get(Number(dmId));
		if (!dm) return { error: 'not_found' };
		const members = (dm.member || []).map(Number);
		const accepted = Array.isArray(dm.accepted) ? dm.accepted.map(Number) : members;
		if (!members.includes(Number(userId)) || !accepted.includes(Number(userId))) return { error: 'forbidden' };
		const index = (dm.post || []).findIndex((item) => String(item?.id) === String(messageId));
		if (index < 0) return { error: 'not_found' };
		const message = dm.post[index];
		if (!message || (message.type && message.type !== 'user') || message.deleted || message.deleted_at) return { error: 'not_found' };
		const applied = applyDmReaction(message.reactions, { emoji, userId, action });
		if (applied.error) return { error: applied.error };
		const reactions = normalizeDmReactions(applied.reactions);
		if (applied.changed) dm.post[index] = { ...message, reactions };
		return { message: dm.post[index], reactions };
	}

	async appendToGroupDm(dmId, message, senderId = null, options = undefined) {
		const dm = this.groupDms.get(Number(dmId));
		if (!dm) return null;
		const requestKey = options?.requestId == null ? null : JSON.stringify([String(dmId), Number(senderId), options.requestId]);
		if (requestKey && dm.member.map(Number).includes(Number(senderId))) {
			const previous = this.groupDmSendRequests.get(requestKey);
			if (previous) {
				if (previous.hash !== options.requestHash) return { idempotencyConflict: true };
				return { ...this._serializeGroupDm(dm, senderId), idempotencyReplay: structuredClone(previous.message) };
			}
		}
		this.attachmentCleanup.check(message);
		if (options) {
			const expected = options.expectedState;
			if (!expected || !dm.member.map(Number).includes(Number(senderId)) || String(dm.state_version ?? 0) !== String(expected.state_version) || Number(dm.host_id) !== Number(expected.host_id) || JSON.stringify(dm.member) !== JSON.stringify(expected.member) || JSON.stringify(dm.accepted ?? dm.member) !== JSON.stringify(expected.accepted)) return null;
			const accepted = dm.accepted ?? dm.member;
			if (!accepted.map(Number).includes(Number(senderId))) return null;
		}

		dm.post = dm.post || [];
		dm.post.push(message);
		dm.state_version = (dm.state_version ?? 0) + 1;
		dm.time = message.time || new Date().toISOString();

		if (senderId !== null) {
			dm.unread = dm.unread || {};
			const senderKey = String(senderId);
			const previousSenderUnread = Number(dm.unread[senderKey] || 0);
			dm.unread[senderKey] = 0;
			if (previousSenderUnread > 0) {
				const nextTotal = Math.max(0, (this.groupDmUnreadTotalByMember.get(Number(senderId)) || 0) - previousSenderUnread);
				if (nextTotal === 0) this.groupDmUnreadTotalByMember.delete(Number(senderId));
				else this.groupDmUnreadTotalByMember.set(Number(senderId), nextTotal);
			}
			for (const memberId of dm.member) {
				if (memberId !== senderId) {
					dm.unread[memberId] = (dm.unread[memberId] || 0) + 1;
					this.groupDmUnreadTotalByMember.set(memberId, (this.groupDmUnreadTotalByMember.get(memberId) || 0) + 1);
				}
			}
		}

		if (requestKey) this.groupDmSendRequests.set(requestKey, { hash: options.requestHash, message: structuredClone(message), createdAt: new Date().toISOString() });
		return this._serializeGroupDm(dm, senderId);
	}

	async markGroupDmRead(dmId, userId, cursor = null) {
		const dm = this.groupDms.get(Number(dmId));
		if (!dm) return;
		let trailing = 0;
		if (cursor) {
			const entry = this._groupDmMessageEntry(dmId, cursor.messageId, userId, { allowSystem: true });
			if (!entry || Number(entry.target.message.userid) !== cursor.senderId) return { error: 'not_found' };
			trailing = dm.post.length - entry.index - 1;
		}
		dm.unread = dm.unread || {};
		const previous = Number(dm.unread[userId] || 0);
		const unread = Math.min(previous, trailing);
		dm.unread[userId] = unread;
		if (previous > unread) {
			const nextTotal = Math.max(0, (this.groupDmUnreadTotalByMember.get(Number(userId)) || 0) - (previous - unread));
			if (nextTotal === 0) this.groupDmUnreadTotalByMember.delete(Number(userId));
			else this.groupDmUnreadTotalByMember.set(Number(userId), nextTotal);
		}
		return { unread_count: unread, changed: previous > unread };
	}

	async getGroupDmUnreadCounts(userId) {
		const dmIds = this.groupDmIdsByMember.get(Number(userId)) || new Set();
		return [...dmIds].map((dmId) => {
			const dm = this.groupDms.get(dmId);
			return { dm_id: dmId, unread_count: Number(dm?.unread?.[userId] || 0) };
		});
	}

	async getGroupDmUnreadTotal(userId) {
		return this.groupDmUnreadTotalByMember.get(Number(userId)) || 0;
	}

	async deleteGroupDm(dmId, expectedState = undefined) {
		const normalizedDmId = Number(dmId);
		const dm = this.groupDms.get(normalizedDmId);
		if (!dm) return false;
		if (expectedState && (String(dm.state_version ?? 0) !== String(expectedState.state_version) || Number(dm.host_id) !== Number(expectedState.host_id)
			|| JSON.stringify(dm.member) !== JSON.stringify(expectedState.member)
			|| JSON.stringify(dm.accepted ?? dm.member) !== JSON.stringify(expectedState.accepted))) return false;
		this._removeGroupDmMemberIndexes(dm);
		for (const key of this.groupDmSendRequests.keys()) {
			if (JSON.parse(key)[0] === String(dmId)) this.groupDmSendRequests.delete(key);
		}
		this.groupDms.delete(normalizedDmId);
		await this.attachmentCleanup.release((dm.post || []).filter((message) => message?.type === 'user'));
		return true;
	}

	async leaveGroupDm(dmId, userId, expectedState = undefined) {
		const dm = this.groupDms.get(Number(dmId));
		if (!dm) return false;
		if (expectedState && (String(dm.state_version ?? 0) !== String(expectedState.state_version) || Number(dm.host_id) !== Number(expectedState.host_id)
			|| JSON.stringify(dm.member) !== JSON.stringify(expectedState.member)
			|| JSON.stringify(dm.accepted ?? dm.member) !== JSON.stringify(expectedState.accepted))) return false;
		if (!dm.member.map(Number).includes(Number(userId))) return false;
		this._removeGroupDmMemberIndexes(dm);
		dm.member = dm.member.filter((id) => Number(id) !== Number(userId));
		if (Array.isArray(dm.accepted)) dm.accepted = dm.accepted.filter((id) => Number(id) !== Number(userId));
		if (dm.unread) delete dm.unread[userId];
		if (dm.member.length === 0) {
			// 最後の参加者が抜けたらルームごと消す。
			for (const key of this.groupDmSendRequests.keys()) {
				if (JSON.parse(key)[0] === String(dmId)) this.groupDmSendRequests.delete(key);
			}
			this.groupDms.delete(Number(dmId));
			await this.attachmentCleanup.release((dm.post || []).filter((message) => message?.type === 'user'));
			return true;
		}
		if (Number(dm.host_id) === Number(userId)) {
			// ホストの退出では、残りの承認済みメンバーの先頭へ譲る。
			// 承認済みメンバーが誰も残らなければ会話ごと消す。
			const accepted = new Set((Array.isArray(dm.accepted) ? dm.accepted : dm.member).map(Number));
			const nextHost = dm.member.map(Number).find((id) => accepted.has(id));
			if (nextHost === undefined) {
				for (const key of this.groupDmSendRequests.keys()) {
					if (JSON.parse(key)[0] === String(dmId)) this.groupDmSendRequests.delete(key);
				}
				this.groupDms.delete(Number(dmId));
				await this.attachmentCleanup.release((dm.post || []).filter((message) => message?.type === 'user'));
				return true;
			}
			dm.host_id = nextHost;
			updateDmCustody(dm, userId, dm.icon_data);
		}
		dm.state_version = (dm.state_version ?? 0) + 1;
		this._addGroupDmMemberIndexes(dm);
		return true;
	}

	async findGroupDmByMembers(memberIds) {
		const target = memberIds.slice().sort((a, b) => a - b);
		for (const dm of this.groupDms.values()) {
			const current = dm.member.slice().sort((a, b) => a - b);
			if (
				current.length === target.length &&
				current.every((id, i) => id === target[i])
			) {
				return dm;
			}
		}
		return null;
	}

	async getDmPublicKeys(userIds) {
		const ids = Array.from(
			new Set((userIds || []).map(Number).filter((id) => Number.isInteger(id) && id >= 0)),
		);
		return ids
			.filter((id) => this.dmE2EKeys.has(id))
			.map((id) => ({ user_id: id, public_key: this.dmE2EKeys.get(id).public_key }));
	}

	async setDmPublicKey(userId, publicKey) {
		const id = Number(userId);
		const existing = this.dmE2EKeys.get(id);
		const now = new Date().toISOString();
		this.dmE2EKeys.set(id, {
			...existing,
			public_key: String(publicKey),
			created_at: existing?.created_at || now,
			updated_at: now,
		});
	}

	async getDmKeyMaterial(userId) {
		const id = Number(userId);
		const record = this.dmE2EKeys.get(id);
		if (!record) return null;
		return {
			user_id: id,
			public_key: record.public_key || null,
			wrapped_private_key: record.wrapped_private_key || null,
			salt: record.salt || null,
			version: Number(record.version || 0),
			challenge: record.challenge || null,
			verifier: record.verifier || null,
			prev_verifier: record.prev_verifier || null,
			rotation_expires_at: record.rotation_expires_at || null,
			kdf_params: record.kdf_params || null,
		};
	}

	async setDmKeyMaterial(userId, material) {
		const id = Number(userId);
		const existing = this.dmE2EKeys.get(id);
		const now = new Date().toISOString();
		this.dmE2EKeys.set(id, {
			...existing,
			public_key: material.publicKey == null ? (existing?.public_key || null) : String(material.publicKey),
			wrapped_private_key: String(material.wrappedPrivateKey),
			salt: String(material.salt),
			version: Number(existing?.version || 0) + 1,
			challenge: String(material.challenge),
			verifier: String(material.verifier),
			prev_verifier: null,
			rotation_expires_at: null,
			kdf_params: material.kdfParams || null,
			created_at: existing?.created_at || now,
			updated_at: now,
		});
		return Number(existing?.version || 0) + 1;
	}

	async updateDmKeyChallenge(userId, patch) {
		const record = this.dmE2EKeys.get(Number(userId));
		if (!record) return;
		if ('challenge' in patch) record.challenge = patch.challenge;
		if ('verifier' in patch) record.verifier = patch.verifier;
		if ('prevVerifier' in patch) record.prev_verifier = patch.prevVerifier;
		if ('rotationExpiresAt' in patch) record.rotation_expires_at = patch.rotationExpiresAt;
		record.updated_at = new Date().toISOString();
	}

	_dmUnlockStateRecord(userId, sessionHash) {
		const key = `${Number(userId)}:${String(sessionHash)}`;
		if (!this.dmE2ESessionState.has(key)) {
			this.dmE2ESessionState.set(key, {
				failures: 0, locked: false, pending_verifier: null, pending_expires_at: null, proved_version: 0,
			});
		}
		return this.dmE2ESessionState.get(key);
	}

	async getDmUnlockState(userId, sessionHash) {
		const record = this.dmE2ESessionState.get(`${Number(userId)}:${String(sessionHash)}`);
		return record ? { ...record } : null;
	}

	async getDmKeyProofState(userId, sessionHash) {
		const record = this.dmE2EKeys.get(Number(userId));
		const state = this.dmE2ESessionState.get(`${Number(userId)}:${String(sessionHash)}`);
		return {
			configured: Boolean(record?.wrapped_private_key),
			version: Number(record?.version || 0),
			proved_version: Number(state?.proved_version || 0),
		};
	}

	async setDmPendingVerifier(userId, sessionHash, pending_verifier, expiresAt) {
		const record = this._dmUnlockStateRecord(userId, sessionHash);
		record.pending_verifier = pending_verifier == null ? null : String(pending_verifier);
		record.pending_expires_at = expiresAt;
	}

	async recordDmUnlockFailure(userId, sessionHash, maxFailures) {
		const record = this._dmUnlockStateRecord(userId, sessionHash);
		record.failures += 1;
		if (record.failures >= Number(maxFailures)) record.locked = true;
		return { failures: record.failures, locked: record.locked };
	}

	async clearDmUnlockFailures(userId, sessionHash = null) {
		for (const [key, record] of this.dmE2ESessionState.entries()) {
			if (!key.startsWith(`${Number(userId)}:`)) continue;
			if (sessionHash != null && key !== `${Number(userId)}:${String(sessionHash)}`) continue;
			record.failures = 0;
			record.locked = false;
		}
	}

	async markDmProved(userId, sessionHash, version) {
		const record = this._dmUnlockStateRecord(userId, sessionHash);
		record.proved_version = Number(version);
	}





	async getDmConversationKeyState(dmId, userId) {
		const id = String(dmId);
		const versions = new Map();
		for (const record of this.dmConversationKeys.values()) {
			if (record.dm_id !== id) continue;
			if (!versions.has(record.version)) versions.set(record.version, []);
			versions.get(record.version).push({ user_id: record.user_id, recipient_public_key: record.recipient_public_key || '' });
		}
		const versionList = [...versions.entries()]
			.sort((a, b) => a[0] - b[0])
			.map(([version, members]) => ({ version, members }));
		const currentVersion = versionList.length ? versionList[versionList.length - 1].version : 0;
		let mine = null;
		if (currentVersion > 0) {
			const record = this.dmConversationKeys.get(`${id}:${currentVersion}:${Number(userId)}`);
			if (record) {
				mine = { version: record.version, wrapped_key: record.wrapped_key, wrapper_public_key: record.wrapper_public_key };
			}
		}
		return { current_version: currentVersion, versions: versionList, mine };
	}

	async getDmConversationKeyCurrent(dmId) {
		const id = String(dmId);
		let currentVersion = 0;
		let memberIds = [];
		for (const record of this.dmConversationKeys.values()) {
			if (record.dm_id !== id) continue;
			if (record.version > currentVersion) {
				currentVersion = record.version;
				memberIds = [record.user_id];
			} else if (record.version === currentVersion) {
				memberIds.push(record.user_id);
			}
		}
		memberIds.sort((a, b) => a - b);
		return { current_version: currentVersion, member_ids: memberIds };
	}

	async getDmConversationKey(dmId, version, userId) {
		const record = this.dmConversationKeys.get(`${String(dmId)}:${Number(version)}:${Number(userId)}`);
		if (!record) return null;
		return { version: record.version, wrapped_key: record.wrapped_key, wrapper_public_key: record.wrapper_public_key };
	}

	async setDmConversationKeys(dmId, version, entries, options = {}) {
		const id = String(dmId);
		const ver = Number(version);
		const versionKey = `${id}:${ver}`;
		if (options.createVersion) {
			if (this.dmConversationKeyVersions.has(versionKey)) return false;
			this.dmConversationKeyVersions.add(versionKey);
		}
		const now = new Date().toISOString();
		let created = false;
		for (const entry of entries) {
			const key = `${id}:${ver}:${Number(entry.userId)}`;
			if (this.dmConversationKeys.has(key)) continue;
			this.dmConversationKeys.set(key, {
				dm_id: id,
				version: ver,
				user_id: Number(entry.userId),
				wrapped_key: String(entry.wrappedKey),
				wrapper_public_key: String(entry.wrapperPublicKey),
				recipient_public_key: String(entry.recipientPublicKey || ''),
				created_at: now,
			});
			created = true;
		}
		return created;
	}

	async toggleFollow(followerId, followingId) {
		const follower = Number(followerId);
		const following = Number(followingId);
		if (follower === following) {
			throw Object.assign(new Error('Cannot follow yourself'), { statusCode: 400 });
		}

		const key = `${follower}:${following}`;
		const currentlyFollowing = this.follows.has(key);

		if (currentlyFollowing) {
			this.follows.delete(key);
			this._recordFollowerChange(following, -1);
			this._updateFollowIndexes(follower, following, false);
		} else {
			if (!this.users.has(follower) || !this.users.has(following)) {
				throw Object.assign(new Error('User not found'), { statusCode: 404 });
			}
			this.follows.set(key, new Date().toISOString());
			this._recordFollowerChange(following, 1);
			this._updateFollowIndexes(follower, following, true);
		}

		return {
			following: !currentlyFollowing,
		};
	}

	async toggleBlock(userId, targetUserId) {
		const uid = Number(userId);
		const tid = Number(targetUserId);
		if (!Number.isInteger(uid) || !Number.isInteger(tid) || uid <= 0 || tid <= 0) {
			throw Object.assign(new Error('Invalid user ID'), { statusCode: 400 });
		}
		if (uid === tid) {
			throw Object.assign(new Error('Cannot block yourself'), { statusCode: 400 });
		}
		const user = this.users.get(uid);
		if (!user) {
			throw Object.assign(new Error('User not found'), { statusCode: 400 });
		}
		const currentBlock = normalizeBlockList(user.block, uid);
		const isBlocked = currentBlock.includes(tid);
		const newBlock = isBlocked
			? currentBlock.filter((id) => id !== tid)
			: [...currentBlock, tid];
		user.block = normalizeBlockList(newBlock, uid);

		if (!isBlocked) {
			const k1 = `${uid}:${tid}`;
			if (this.follows.has(k1)) {
				this.follows.delete(k1);
				this._recordFollowerChange(tid, -1);
				this._updateFollowIndexes(uid, tid, false);
			}
			const k2 = `${tid}:${uid}`;
			if (this.follows.has(k2)) {
				this.follows.delete(k2);
				this._recordFollowerChange(uid, -1);
				this._updateFollowIndexes(tid, uid, false);
			}
		}

		return {
			blocked: !isBlocked,
			block: user.block,
		};
	}

	async toggleMute(userId, targetUserId) {
		const uid = Number(userId);
		const tid = Number(targetUserId);
		if (!Number.isInteger(uid) || !Number.isInteger(tid) || uid <= 0 || tid <= 0) {
			throw Object.assign(new Error('Invalid user ID'), { statusCode: 400 });
		}
		if (uid === tid) {
			throw Object.assign(new Error('Cannot mute yourself'), { statusCode: 400 });
		}
		if (!this.users.has(uid)) {
			throw Object.assign(new Error('User not found'), { statusCode: 400 });
		}
		if (!this.userMutes.has(uid)) this.userMutes.set(uid, new Set());
		const muted = this.userMutes.get(uid);
		const isMuted = muted.has(tid);
		if (isMuted) muted.delete(tid);
		else muted.add(tid);
		return {
			muted: !isMuted,
			mute: [...muted].sort((a, b) => a - b),
		};
	}

	async getMuteIds(userId) {
		return [...(this.userMutes.get(Number(userId)) || [])].sort((a, b) => a - b);
	}

	async findMutedTargetIds(userId, targetIds) {
		const muted = this.userMutes.get(Number(userId));
		if (!muted || muted.size === 0) return [];
		return [...new Set((targetIds || []).map(Number).filter((id) => muted.has(id)))];
	}

	async findMuterIds(targetId, candidateIds) {
		const tid = Number(targetId);
		return [...new Set((candidateIds || []).map(Number))]
			.filter((id) => this.userMutes.get(id)?.has(tid));
	}

	async isFollowing(followerId, followingId) {
		return this.follows.has(`${followerId}:${followingId}`);
	}

	async getPublicProfileStats(userId) {
		const targetUserId = Number(userId);
		const followingCount = (this.followingIdsByUser.get(targetUserId) || new Set()).size;
		const followerCount = (this.followerIdsByUser.get(targetUserId) || new Set()).size;
		const restrictedPostCount = (this.postIdsByUser.get(targetUserId) || []).filter((id) => {
			const post = this.posts.get(id);
			return hasRestrictedVisibility(post) && !(post.repostTo ?? post.repost_to)
				&& !(post.scheduledAt ?? post.scheduled_at);
		}).length;
		const postCount = (this.userPostCount.get(targetUserId) || 0) - restrictedPostCount;
		const mediaCount = typeof this.getMediaCount === 'function' ? await this.getMediaCount(targetUserId, { publicOnly: true }) : 0;
		const pinnedPostId = typeof this.getPinnedPostId === 'function' ? await this.getPinnedPostId(targetUserId) : null;
		return {
			followingCount,
			followerCount,
			postCount,
			mediaCount,
			pinnedPostId,
			following_count: followingCount,
			follower_count: followerCount,
			post_count: postCount,
			media_count: mediaCount,
			pinned_post_id: pinnedPostId,
		};
	}

	async _getFollowPage(section, userId, limit, offset, { cursor, withNextCursor, terms = [] }) {
		const uid = Number(userId);
		const incoming = section === 'followers';
		const mutual = section === 'friends';
		const ids = (incoming ? this.followerIdsByUser : this.followingIdsByUser).get(uid);
		const followers = mutual ? this.followerIdsByUser.get(uid) : null;
		const epoch = new Date(0).toISOString();
		const records = [];
		for (const id of ids || []) {
			if (mutual && !followers?.has(id)) continue;
			if (terms.length && !matchesFollowCard(this.users.get(id), terms)) continue;
			const key = incoming ? `${id}:${uid}` : `${uid}:${id}`;
			let createdAt = this.follows.get(key) || epoch;
			if (mutual) {
				const backAt = this.follows.get(`${id}:${uid}`) || epoch;
				createdAt = createdAt > backAt ? createdAt : backAt;
			}
			records.push({ id, follow_created_at: createdAt, time: new Date(createdAt).getTime() });
		}
		records.sort((a, b) => b.time - a.time || b.id - a.id);

		const decoded = terms.length ? decodeFollowSearchCursor(cursor) : decodePostCursor(cursor);
		const cutoff = decoded ? new Date(decoded.createdAt).getTime() : null;
		const matched = decoded
			? records.filter(({ time, id }) => !(time > cutoff || (time === cutoff && id >= decoded.id)))
			: records;
		const start = decoded ? 0 : Math.max(0, Number(offset) || 0);
		const size = Math.max(1, Number(limit) || config.limits.followingPageSize);
		const rows = matched.slice(start, start + size + 1);
		return formatFollowPage(rows, size, withNextCursor, ({ id }) => this.users.get(id), terms.length > 0);
	}

	async deletePost(postId, userId) {
		const post = this.posts.get(postId);
		if (!post || post.userId !== userId) {
			return false;
		}

		this.posts.delete(postId);
		this.postAgeEstimates.delete(Number(postId));
		this._removePostIndexes(post);
		const originalId = this._publishedRepostTargetId(post);
		if (originalId != null && !this._getPublishedRepostTargets([originalId], post.userId).has(originalId)) {
			if (this.reposts.delete(`${post.userId}:${originalId}`)) {
				this._updateRepostIndexes(post.userId, originalId, false);
			}
		}

			for (const key of Array.from(this.likes.keys())) {
				if (key.endsWith(`:${postId}`)) {
					const [reactionUserId] = key.split(':').map(Number);
					this.likes.delete(key);
					this._updateUserReactionIndex(this.likedPostIdsByUser, reactionUserId, postId, false);
				}
			}
			for (const key of Array.from(this.stars.keys())) {
				if (key.endsWith(`:${postId}`)) {
					const [reactionUserId] = key.split(':').map(Number);
					this.stars.delete(key);
					this.collections.clearBookmarkFolder(reactionUserId, postId);
					this._updateUserReactionIndex(this.starredPostIdsByUser, reactionUserId, postId, false);
				}
			}
		for (const key of Array.from(this.reposts.keys())) {
			if (key.endsWith(`:${postId}`)) {
				this.reposts.delete(key);
				const [repostUserId, repostPostId] = key.split(':').map(Number);
				this._updateRepostIndexes(repostUserId, repostPostId, false);
			}
		}
		for (const key of Array.from(this.pinnedPosts.keys())) {
			if (key.endsWith(`:${postId}`)) {
				this.pinnedPosts.delete(key);
			}
		}
		this._removePostFeedbackForPost(postId);

		await this.attachmentCleanup.release([post]);
		return true;
	}

	async adminDeletePost(postId) {
		const post = this.posts.get(postId);
		if (!post) return false;

		this.posts.delete(postId);
		this.postAgeEstimates.delete(Number(postId));
		this._removePostIndexes(post);
		const originalId = this._publishedRepostTargetId(post);
		if (originalId != null && !this._getPublishedRepostTargets([originalId], post.userId).has(originalId)) {
			if (this.reposts.delete(`${post.userId}:${originalId}`)) {
				this._updateRepostIndexes(post.userId, originalId, false);
			}
		}

			for (const key of Array.from(this.likes.keys())) {
				if (key.endsWith(`:${postId}`)) {
					const [reactionUserId] = key.split(':').map(Number);
					this.likes.delete(key);
					this._updateUserReactionIndex(this.likedPostIdsByUser, reactionUserId, postId, false);
				}
			}
			for (const key of Array.from(this.stars.keys())) {
				if (key.endsWith(`:${postId}`)) {
					const [reactionUserId] = key.split(':').map(Number);
					this.stars.delete(key);
					this.collections.clearBookmarkFolder(reactionUserId, postId);
					this._updateUserReactionIndex(this.starredPostIdsByUser, reactionUserId, postId, false);
				}
			}
		for (const key of Array.from(this.reposts.keys())) {
			if (key.endsWith(`:${postId}`)) {
				this.reposts.delete(key);
				const [repostUserId, repostPostId] = key.split(':').map(Number);
				this._updateRepostIndexes(repostUserId, repostPostId, false);
			}
		}
		for (const key of Array.from(this.pinnedPosts.keys())) {
			if (key.endsWith(`:${postId}`)) this.pinnedPosts.delete(key);
		}
		this._removePostFeedbackForPost(postId);

		await this.attachmentCleanup.release([post]);
		return true;
	}

	async togglePin(userId, postId) {
		const post = this.posts.get(postId);
		if (!post || post.userId !== userId) {
			throw Object.assign(new Error('Cannot pin a post you do not own'), { statusCode: 400 });
		}

		const key = `${userId}:${postId}`;
		const currentlyPinned = this.pinnedPosts.has(key);

		if (currentlyPinned) {
			this.pinnedPosts.delete(key);
			} else {
				this.pinnedPosts.set(key, new Date().toISOString());
			}

		return {
			pinned: !currentlyPinned,
		};
	}

	async getPinnedPosts(userId) {
		const result = [];
		for (const key of this.pinnedPosts.keys()) {
			const [uId, postId] = key.split(':').map(Number);
			if (uId === userId) {
				const post = this.posts.get(postId);
				if (post) {
					result.push(post);
				}
			}
		}
		return result;
	}

	async repostPost(userId, postId, knownOriginal = null) {
		const originalPost = knownOriginal || this.posts.get(postId);
		if (!originalPost) {
			throw Object.assign(new Error('Post not found'), { statusCode: 400 });
		}

		const key = `${userId}:${postId}`;
		if (this.reposts.has(key)) {
			throw Object.assign(new Error('Already reposted'), { statusCode: 400 });
		}

			this.reposts.set(key, new Date().toISOString());
			this._updateRepostIndexes(userId, postId, true);

		const repostId = this.nextPostId++;
		const repost = {
			id: repostId,
			userId,
			content: null,
			attachments: null,
			mask: originalPost.mask,
			maskReason: originalPost.maskReason ?? originalPost.mask_reason ?? null,
			mask_reason: originalPost.maskReason ?? originalPost.mask_reason ?? null,
			lock: !!originalPost.lock,
			visibilityTargets: visibilityDependencies([originalPost]),
			groupId: originalPost.groupId ?? originalPost.group_id ?? null,
			group_id: originalPost.groupId ?? originalPost.group_id ?? null,
			repostTo: postId,
			createdAt: new Date(),
		};
		this.posts.set(repostId, repost);
		this._addPostIndexes(repost);

		return repost;
	}

	async getReposts(userId) {
		const result = [];
		for (const postId of this.repostsByUser.get(Number(userId)) || []) {
			const post = this.posts.get(Number(postId));
			if (post) {
				result.push({
					id: post.id,
					content: post.content,
					repostOf: Number(postId),
					createdAt: post.createdAt,
				});
			}
		}
		return result;
	}

	// 反応したユーザーの一覧は、他のアダプタと同じく反応時刻の新しい順で返す。
	_reactionUserPage(source, postId, limit, offset, timeField, filterUser = null) {
		const pIdNum = Number(postId);
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const entries = [];
		for (const [key, value] of source.entries()) {
			const [uId, pId] = key.split(':').map(Number);
			if (pId !== pIdNum) continue;
			const user = this.users.get(uId);
			if (!user) continue;
			if (filterUser && filterUser(user)) continue;
			const at = typeof value === 'string' && value ? value : null;
			entries.push({ user, at });
		}
		entries.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')) || Number(b.user.id) - Number(a.user.id));
		return entries.slice(safeOffset, safeOffset + safeLimit).map(({ user, at }) => ({
			user_id: Number(user.id),
			id: Number(user.id),
			name: user.name,
			handle: user.handle,
			icon_data: user.icon_data,
			verify: Boolean(user.verify),
			admin: Boolean(user.admin),
			bio: user.bio,
			[timeField]: at,
		}));
	}

	async getRepostsOfPost(postId, limit = 50, offset = 0, options = {}) {
		return this._reactionUserPage(this.reposts, postId, limit, offset, 'reposted_at',
			(user) => this._isUserHiddenFromViewerForList(user, options?.viewerId));
	}

	async getLikesOfPost(postId, limit = 50, offset = 0) {
		return this._reactionUserPage(this.likes, postId, limit, offset, 'liked_at');
	}

	async getStarsOfPost(postId, limit = 50) {
		return this._reactionUserPage(this.stars, postId, limit, 0, 'starred_at');
	}

	async getQuotesOfPost(postId, limit = 50, offset = 0, options = {}) {
		const pIdNum = Number(postId);
		const result = [];
		for (const post of this.posts.values()) {
			if (Number(post.repostTo || post.repost_to) === pIdNum && post.content) {
				if (this._isPostHiddenFromViewerForList(post, options?.viewerId,
					{ block: true, locked: true, scheduled: true, groupMember: true })) continue;
				result.push(post);
			}
		}
		result.sort((a, b) => new Date(b.createdAt || b.time || 0) - new Date(a.createdAt || a.time || 0));
		const safeOffset = Math.max(Number(offset) || 0, 0);
		return result.slice(safeOffset, safeOffset + Math.min(Math.max(Number(limit) || 50, 1), 100));
	}

	async getQuoteCount(postId) {
		const pIdNum = Number(postId);
		let count = 0;
		for (const post of this.posts.values()) {
			if (Number(post.repostTo || post.repost_to) === pIdNum && post.content) count += 1;
		}
		return count;
	}

	async hasRepostedPost(userId, postId) {
		return (this.repostsByPost?.get(Number(postId)) || []).map(Number).includes(Number(userId));
	}

	getRepostCountForPost(postId) {
		return this.repostCountByPost.get(Number(postId)) || 0;
	}

	async getRepostCount(postId) {
		return this.getRepostCountForPost(postId);
	}

	async getRewardBadgeNotificationEpoch() {
		return this.rewardBadgeNotificationEpoch;
	}

	async recordTenureBadgeNotification(userId, badge) {
		if (isRewardRevoked(this.users.get(userId), TENURE_REWARD_ID) || (this.rewardTenureNotifications.get(userId) || 0) >= badge.months) return false;
		this.rewardTenureNotifications.set(userId, badge.months);
		await this.createNotification(rewardBadgeNotification(userId, badge));
		return true;
	}

		async createNotification(notificationData) {
			const hasExplicitId = notificationData.id != null && Number.isSafeInteger(Number(notificationData.id)) && Number(notificationData.id) > 0;
			const userId = Number(notificationData.userId);
			const now = notificationData.createdAt ? new Date(notificationData.createdAt) : new Date();
			const fromUserId = notificationData.fromUserId ?? notificationData.from_user_id ?? null;
			const target = normalizeTarget(notificationData.target, {
				postId: notificationData.postId,
				open: notificationData.open,
			});

			// いいね通知は同じポストへの既存の行に集約する。
			if (!hasExplicitId && notificationData.type === 'like' && target?.kind === 'post' && fromUserId != null) {
				const list = this.notifications.get(userId) || [];
				const existing = list.find((entry) =>
					entry.type === 'like' && entry.target?.kind === 'post' && Number(entry.target.id) === Number(target.id));
				if (existing) {
					const previousActors = normalizeNotificationActors(existing.actors);
					const previousCount = existing.actorCount != null
						? Number(existing.actorCount)
						: (previousActors.length || (existing.fromUserId != null ? 1 : 0));
					const merged = mergeNotificationActors(
						previousActors.length ? previousActors : (existing.fromUserId != null ? [Number(existing.fromUserId)] : []),
						previousCount,
						Number(fromUserId),
					);
					const wasRead = Boolean(existing.read);
					existing.fromUserId = Number(fromUserId);
					existing.from_user_id = Number(fromUserId);
					existing.actors = merged.actors;
					existing.actorCount = merged.actorCount;
					existing.actor_count = merged.actorCount;
					existing.read = false;
					existing.clicked = false;
					existing.createdAt = now;
					existing.created_at = now.toISOString();
					const index = list.indexOf(existing);
					if (index >= 0) {
						list.splice(index, 1);
						list.push(existing);
					}
					if (wasRead) {
						this.unreadNotificationCounts.set(
							userId,
							(this.unreadNotificationCounts.get(userId) || 0) + 1,
						);
					}
					return existing;
				}
			}

			const id = hasExplicitId ? Number(notificationData.id) : this.nextNotificationId++;
			let actors = null;
			let actorCount = null;
			if (notificationData.actors != null || notificationData.actorCount != null || notificationData.actor_count != null) {
				actors = normalizeNotificationActors(notificationData.actors);
				actorCount = Number(notificationData.actorCount ?? notificationData.actor_count);
				if (!Number.isInteger(actorCount) || actorCount < actors.length) actorCount = actors.length;
			} else if (notificationData.type === 'like' && fromUserId != null) {
				actors = [Number(fromUserId)];
				actorCount = 1;
			}
			const notification = {
				id,
				userId,
				user_id: userId,
				type: notificationData.type,
				fromUserId: fromUserId != null ? Number(fromUserId) : null,
				from_user_id: fromUserId != null ? Number(fromUserId) : null,
				target: notificationData.type === 'badge_earned' && target ? { ...target, badge: notificationData.target.badge } : target,
				actors,
				actorCount,
				actor_count: actorCount,
				read: false,
				clicked: false,
				message: typeof notificationData.message === 'string' ? notificationData.message : null,
				createdAt: now,
				created_at: now.toISOString(),
			};

			if (!this.notifications.has(userId)) this.notifications.set(userId, []);
			this.notifications.get(userId).push(notification);
			this.notificationsById.set(id, notification);
			this.unreadNotificationCounts.set(
				userId,
				(this.unreadNotificationCounts.get(userId) || 0) + 1,
			);
			return notification;
		}

		async getNotifications(userId, limit = 50, offset = 0, filters = {}) {
			let notifications = this.notifications.get(Number(userId)) || [];
			// ミュートした相手起因の通知は表示しない。
			const mutedIds = this.userMutes.get(Number(userId));
			if (mutedIds && mutedIds.size > 0) {
				notifications = notifications.filter((notification) =>
					!mutedIds.has(Number(notification.fromUserId ?? notification.from_user_id)));
			}
			const types = Array.isArray(filters?.types) && filters.types.length ? new Set(filters.types) : null;
			const fromUserIds = Array.isArray(filters?.fromUserIds) && filters.fromUserIds.length
				? new Set(filters.fromUserIds.map(Number))
				: null;
			if (types || fromUserIds) {
				notifications = notifications.filter((notification) =>
					(!types || types.has(notification.type)) &&
					(!fromUserIds || fromUserIds.has(Number(notification.fromUserId ?? notification.from_user_id))
						|| normalizeNotificationActors(notification.actors).some((actorId) => fromUserIds.has(actorId))));
			}
			const cursor = filters?.cursor;
			if (cursor && Number.isInteger(Number(cursor.id)) && Number(cursor.id) > 0) {
				const cursorTime = new Date(cursor.createdAt).getTime();
				if (!Number.isNaN(cursorTime)) {
					notifications = notifications.filter((notification) => {
						const createdAt = new Date(notification.created_at ?? notification.createdAt).getTime();
						return createdAt < cursorTime
							|| (createdAt === cursorTime && Number(notification.id) < Number(cursor.id));
					});
				}
			}
			const since = filters?.since ? new Date(filters.since) : null;
			if (since && !Number.isNaN(since.getTime())) {
				notifications = notifications.filter((notification) =>
					new Date(notification.created_at ?? notification.createdAt) > since);
			}
			// 追加順が古い→新しいなので、配列の複製・全件ソートを避けて後方から切り出す。
			const start = Math.max(0, notifications.length - Math.max(0, Number(offset) || 0) - Math.max(0, Number(limit) || 0));
			const end = Math.max(0, notifications.length - Math.max(0, Number(offset) || 0));
			return notifications.slice(start, end).reverse();
		}

		async getNotificationById(notificationId) {
			return this.notificationsById.get(Number(notificationId)) || null;
		}

		async markNotificationsAsReadByIds(userId, notificationIds) {
			const updates = [];
			for (const id of notificationIds) {
				const notification = this.notificationsById.get(Number(id));
				if (notification && Number(notification.userId) === Number(userId)) {
					updates.push(this.markNotificationAsRead(id));
				}
			}
			await Promise.all(updates);
		}

		async markNotificationAsRead(notificationId) {
			const notification = this.notificationsById.get(Number(notificationId));
			if (!notification || notification.read) return;
			notification.read = true;
			const userId = Number(notification.userId);
			this.unreadNotificationCounts.set(
				userId,
				Math.max(0, (this.unreadNotificationCounts.get(userId) || 0) - 1),
			);
		}

		async markNotificationAsClicked(notificationId) {
			const notification = this.notificationsById.get(Number(notificationId));
			if (notification) notification.clicked = true;
		}

		async markNotificationAsReadAndClicked(notificationId) {
			const notification = this.notificationsById.get(Number(notificationId));
			if (!notification) return;
			const wasUnread = !notification.read;
			notification.read = true;
			notification.clicked = true;
			if (wasUnread) {
				const userId = Number(notification.userId);
				this.unreadNotificationCounts.set(
					userId,
					Math.max(0, (this.unreadNotificationCounts.get(userId) || 0) - 1),
				);
			}
		}

		async deleteNotification(notificationId) {
			const notification = this.notificationsById.get(Number(notificationId));
			if (!notification) return false;
			const userId = Number(notification.userId);
			const notifications = this.notifications.get(userId) || [];
			const index = notifications.indexOf(notification);
			if (index >= 0) notifications.splice(index, 1);
			if (notifications.length === 0) this.notifications.delete(userId);
			this.notificationsById.delete(Number(notificationId));
			if (!notification.read) {
				this.unreadNotificationCounts.set(
					userId,
					Math.max(0, (this.unreadNotificationCounts.get(userId) || 0) - 1),
				);
			}
			return true;
		}

		async markAllNotificationsAsRead(userId) {
			const normalizedUserId = Number(userId);
			const notifications = this.notifications.get(normalizedUserId) || [];
			for (const notification of notifications) notification.read = true;
			this.unreadNotificationCounts.set(normalizedUserId, 0);
		}

		async markAllNotificationsAsClicked(userId) {
			const normalizedUserId = Number(userId);
			const notifications = this.notifications.get(normalizedUserId) || [];
			for (const notification of notifications) {
				notification.read = true;
				notification.clicked = true;
			}
			this.unreadNotificationCounts.set(normalizedUserId, 0);
		}

		async markNotificationsAsReadByPostId(userId, postId) {
			const normalizedUserId = Number(userId);
			const normalizedPostId = Number(postId);
			const notifications = this.notifications.get(normalizedUserId) || [];
			const isRelated = (notification) => {
				const targetPostId = notification.target?.kind === 'post'
					? Number(notification.target.id)
					: Number(notification.postId ?? notification.post_id);
				if (targetPostId === normalizedPostId) return true;
				if (!Number.isInteger(targetPostId)) return false;
				const targetPost = this.posts.get(targetPostId);
				if (!targetPost) return false;
				const parentId = Number(
					targetPost.replyTo ?? targetPost.reply_to ?? targetPost.repostTo ?? targetPost.repost_to,
				);
				return parentId === normalizedPostId;
			};
			let unreadCleared = 0;
			for (const notification of notifications) {
				if (!isRelated(notification)) continue;
				if (!notification.read) unreadCleared += 1;
				notification.read = true;
				notification.clicked = true;
			}
			if (unreadCleared > 0) {
				this.unreadNotificationCounts.set(
					normalizedUserId,
					Math.max(0, (this.unreadNotificationCounts.get(normalizedUserId) || 0) - unreadCleared),
				);
			}
			return unreadCleared;
		}

		async getUnreadNotificationCount(userId) {
			const mutedIds = this.userMutes.get(Number(userId));
			if (!mutedIds || mutedIds.size === 0) {
				return this.unreadNotificationCounts.get(Number(userId)) || 0;
			}
			return (this.notifications.get(Number(userId)) || [])
				.filter((notification) => !notification.read
					&& !mutedIds.has(Number(notification.fromUserId ?? notification.from_user_id)))
				.length;
		}

		async getUnreadNotificationCounts(userIds) {
			const counts = new Map();
			for (const userId of [...new Set((userIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))]) {
				counts.set(userId, await this.getUnreadNotificationCount(userId));
			}
			return counts;
		}

		_copyModerationReport(report) {
			if (!report) return null;
			return {
				...report,
				targetSnapshot: JSON.parse(JSON.stringify(report.targetSnapshot || {})),
				excludedAdminIds: [...(report.excludedAdminIds || [])],
				resolution: report.resolution == null
					? null
					: JSON.parse(JSON.stringify(report.resolution)),
			};
		}

		async createModerationReport(reportData) {
			this.attachmentCleanup.check(reportData.targetSnapshot, true);
			const now = reportData.createdAt ? new Date(reportData.createdAt) : new Date();
			const report = {
				id: this.nextModerationReportId++,
				reporterUserId: Number(reportData.reporterUserId),
				targetKind: String(reportData.targetKind),
				targetId: String(reportData.targetId),
				description: String(reportData.description || ''),
				targetSnapshot: JSON.parse(JSON.stringify(reportData.targetSnapshot || {})),
				assignmentType: ['freeze_appeal', 'verification_application'].includes(reportData.assignmentType)
					? reportData.assignmentType
					: 'report',
				status: 'pending',
				assignedAdminId: null,
				assignedAt: null,
				excludedAdminIds: [],
				resolution: null,
				createdAt: now,
				resolvedAt: null,
				claimedAt: null,
			};
			this.moderationReports.set(report.id, report);
			return this._copyModerationReport(report);
		}

		async getOpenModerationAppealByUserId(userId) {
			const appeal = [...this.moderationReports.values()]
				.filter((report) => Number(report.reporterUserId) === Number(userId))
				.filter((report) => report.assignmentType === 'freeze_appeal' && report.status !== 'resolved')
				.sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt))[0];
			return this._copyModerationReport(appeal);
		}

		async getOpenModerationVerificationByUserId(userId) {
			const request = [...this.moderationReports.values()]
				.filter((report) => Number(report.reporterUserId) === Number(userId))
				.filter((report) => report.assignmentType === 'verification_application' && report.status !== 'resolved')
				.sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt))[0];
			return this._copyModerationReport(request);
		}

		async getModerationReportById(reportId) {
			return this._copyModerationReport(this.moderationReports.get(Number(reportId)));
		}

		async getOpenModerationReportByTarget(targetKind, targetId, options = {}) {
			const reporterUserId = options.reporterUserId != null ? Number(options.reporterUserId) : null;
			const report = [...this.moderationReports.values()]
				.filter((entry) => entry.assignmentType === 'report' && entry.status !== 'resolved')
				.filter((entry) => entry.targetKind === String(targetKind) && String(entry.targetId) === String(targetId))
				.filter((entry) => reporterUserId === null || Number(entry.reporterUserId) === reporterUserId)
				.sort((left, right) => new Date(left.createdAt) - new Date(right.createdAt))[0];
			return this._copyModerationReport(report);
		}

		async updateModerationReportSnapshot(reportId, targetSnapshot) {
			this.attachmentCleanup.check(targetSnapshot, true);
			const report = this.moderationReports.get(Number(reportId));
			if (!report) return null;
			report.targetSnapshot = JSON.parse(JSON.stringify(targetSnapshot || {}));
			return this._copyModerationReport(report);
		}

		_canReadAssignedModerationReport(report, adminId) {
			if (report.assignedAdminId == null || Number(report.assignedAdminId) !== Number(adminId)) return false;
			const actor = this.users.get(Number(adminId));
			if (!actor || actor.freeze) return false;
			const groupId = report.targetSnapshot?.post?.groupId;
			if (groupId == null) return actor.admin === true;
			const group = this.groups.get(String(groupId));
			if (!group || group.deletedAt) return false;
			const membership = this.groupMemberships.get(this._groupMemberKey(groupId, Number(adminId)));
			const role = membership?.roleId != null ? this.groupRoles.get(String(membership.roleId)) : null;
			const { hasPermission } = require('../../services/GroupService');
			return hasPermission(group, membership, role?.groupId === String(groupId) ? role : null, 'admin');
		}

		async listModerationReportsForAdmin(adminId, options = {}) {
			const status = options.status || 'assigned';
			const limit = Math.max(1, Math.min(Number(options.limit) || 50, 100));
			const offset = Math.max(0, Number(options.offset) || 0);
			const targetKind = options.targetKind ? String(options.targetKind) : null;
			const groupId = options.groupId != null ? String(options.groupId) : null;
			return [...this.moderationReports.values()]
				.filter((report) => this._canReadAssignedModerationReport(report, adminId))
				.filter((report) => !status || report.status === status)
				.filter((report) => !targetKind || String(report.targetKind || '') === targetKind)
				.filter((report) => groupId === null || String(report.targetSnapshot?.post?.groupId ?? '') === groupId)
				.sort((left, right) => new Date(right.assignedAt || right.createdAt) - new Date(left.assignedAt || left.createdAt))
				.slice(offset, offset + limit)
				.map((report) => this._copyModerationReport(report));
		}

		async getModerationReportSummaryForAdmin(adminId, options = {}) {
			const status = options.status || 'assigned';
			const byTargetKind = {};
			const byGroup = {};
			let total = 0;
			for (const report of this.moderationReports.values()) {
				if (!this._canReadAssignedModerationReport(report, adminId)) continue;
				if (status && report.status !== status) continue;
				total++;
				const kind = String(report.targetKind || '');
				byTargetKind[kind] = (byTargetKind[kind] || 0) + 1;
				const group = String(report.targetSnapshot?.post?.groupId ?? '');
				byGroup[group] = (byGroup[group] || 0) + 1;
			}
			return { total, by_target_kind: byTargetKind, by_group: byGroup };
		}

		async getModerationAdminWorkloads(excludedAdminIds = []) {
			const excluded = new Set((excludedAdminIds || []).map(Number));
			return [...this.users.values()]
				.filter((user) => Boolean(user.admin) && !user.freeze && !user.admin_request_excluded && !excluded.has(Number(user.id)))
				.map((user) => ({
					adminId: Number(user.id),
					activeCount: [...this.moderationReports.values()].filter((report) => (
						report.status === 'assigned' && Number(report.assignedAdminId) === Number(user.id)
					)).length,
				}));
		}

		async setAdminRequestExcluded(userId, excluded) {
			const user = this.users.get(Number(userId));
			if (!user || !user.admin) return null;
			user.admin_request_excluded = excluded;
			return user;
		}

		async assignModerationReport(reportId, assignment = {}) {
			const admin = this.users.get(Number(assignment.adminId));
			if (!admin || admin.freeze) return null;
			if (!assignment.groupModerator && (!admin.admin || admin.admin_request_excluded)) return null;
			const report = this.moderationReports.get(Number(reportId));
			if (!report || report.status === 'resolved') return null;
			if (
				assignment.expectedAdminId !== undefined &&
				Number(report.assignedAdminId) !== Number(assignment.expectedAdminId)
			) return null;
			// スイープの SELECT 後に旧担当者が再claimしている事があるので、assign 自身も lease の生死を再確認して二重対応を防ぐ。
			if (assignment.claimStaleBefore &&
				report.claimedAt &&
				new Date(report.claimedAt) > new Date(assignment.claimStaleBefore)) return null;
			report.status = 'assigned';
			report.assignedAdminId = Number(assignment.adminId);
			report.assignedAt = assignment.assignedAt
				? new Date(assignment.assignedAt)
				: new Date();
			report.excludedAdminIds = [...new Set((assignment.excludedAdminIds || report.excludedAdminIds || [])
				.map(Number)
				.filter(Number.isInteger))];
			// 再割り当て直前は旧担当者の lease が残っていると新担当者が詰まるので必ず消す。
			report.claimedAt = null;
			return this._copyModerationReport(report);
		}

		async getOverdueModerationReports(cutoff, claimStaleBeforeIso = null, limit = 100) {
			const deadline = new Date(cutoff);
			const claimDeadline = claimStaleBeforeIso == null || claimStaleBeforeIso === '' ? null : new Date(claimStaleBeforeIso);
			const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 100));
			return [...this.moderationReports.values()]
				.filter((report) => report.status === 'assigned' && report.assignedAt && new Date(report.assignedAt) <= deadline)
				.filter((report) => !claimDeadline || !report.claimedAt || new Date(report.claimedAt) <= claimDeadline)
				.sort((a, b) => new Date(a.assignedAt) - new Date(b.assignedAt))
				.slice(0, safeLimit)
				.map((report) => this._copyModerationReport(report));
		}

		async countModerationReportsForAdmin(adminId, status = 'assigned') {
			return [...this.moderationReports.values()]
				.filter((report) => Number(report.assignedAdminId) === Number(adminId))
				.filter((report) => !status || report.status === status)
				.length;
		}

		async getUnassignedModerationReports(limit = 100) {
			return [...this.moderationReports.values()]
				.filter((report) => report.status === 'pending')
				.sort((left, right) => new Date(left.createdAt) - new Date(right.createdAt))
				.slice(0, Math.max(1, Math.min(Number(limit) || 100, 100)))
				.map((report) => this._copyModerationReport(report));
		}

		async claimModerationReport(reportId, adminId, claimedAtIso) {
			// 同期的なガードだけで直列化する（クリティカルセクションで await を挟まないことが原子的性の担保）。
			// lease の更新なので freshness 条件は置かず、現担当者なら常に成功させる。
			const report = this.moderationReports.get(Number(reportId));
			if (
				!report || report.status !== 'assigned' ||
				Number(report.assignedAdminId) !== Number(adminId)
			) return null;
			// 不正な timestamp だと Invalid Date は期限切れと判定されず、该行はスイープから永久に外れる。
			// Postgres 側の toIsoString フォールバックと同じ振る舞いに揃える。
			report.claimedAt = new Date(claimedAtIso || Date.now());
			return this._copyModerationReport(report);
		}

		async resolveModerationReport(reportId, adminId, resolution) {
			const report = this.moderationReports.get(Number(reportId));
			if (
				!report || report.status !== 'assigned' ||
				Number(report.assignedAdminId) !== Number(adminId)
			) return null;
			report.status = 'resolved';
			report.resolution = JSON.parse(JSON.stringify(resolution || {}));
			report.resolvedAt = new Date();
			report.claimedAt = null;
			return this._copyModerationReport(report);
		}

		async updateModerationReportResolution(reportId, resolution) {
			const report = this.moderationReports.get(Number(reportId));
			if (!report || report.status !== 'resolved') return null;
			report.resolution = JSON.parse(JSON.stringify(resolution || {}));
			return this._copyModerationReport(report);
		}

		async upsertPushSubscription(userId, subscription) {
		const normalizedUserId = Number(userId);
		if (!this.users.has(normalizedUserId)) return null;
		if (!this.pushSubscriptions.has(normalizedUserId)) {
			this.pushSubscriptions.set(normalizedUserId, new Map());
		}

		const now = new Date().toISOString();
		const subscriptions = this.pushSubscriptions.get(normalizedUserId);
		const existing = subscriptions.get(subscription.endpoint);
		const record = {
			user_id: normalizedUserId,
			endpoint: subscription.endpoint,
			expiration_time: subscription.expirationTime ?? null,
			p256dh: subscription.keys.p256dh,
			auth: subscription.keys.auth,
			session_token: subscription.sessionToken || existing?.session_token || null,
			created_at: existing?.created_at || now,
			updated_at: now,
		};
		subscriptions.set(record.endpoint, record);
		return { ...record };
	}

	async getPushSubscriptions(userId) {
		const subscriptions = this.pushSubscriptions.get(Number(userId));
		if (!subscriptions) return [];
		return [...subscriptions.values()]
			.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
			.map((subscription) => ({
			endpoint: subscription.endpoint,
			expirationTime: subscription.expiration_time,
			keys: { p256dh: subscription.p256dh, auth: subscription.auth },
			sessionToken: subscription.session_token || null,
		}));
	}

	async countPushSubscriptions(userId) {
		return this.pushSubscriptions.get(Number(userId))?.size || 0;
	}

	async hasPushSubscription(userId, endpoint) {
		return this.pushSubscriptions.get(Number(userId))?.has(String(endpoint)) || false;
	}

	async deletePushSubscription(userId, endpoint) {
		const normalizedUserId = Number(userId);
		const subscriptions = this.pushSubscriptions.get(normalizedUserId);
		if (!subscriptions) return false;
		const deleted = subscriptions.delete(endpoint);
		if (subscriptions.size === 0) this.pushSubscriptions.delete(normalizedUserId);
		return deleted;
	}

	async searchPosts(query, limit = 20) {
		const result = await this.searchPostIds(query, limit, 0);
		return result.ids.map((id) => this.posts.get(id)).filter(Boolean);
	}

	async getTrendingPosts(limit = 20) {
		const normalizedLimit = Math.max(1, Number(limit) || 20);
		const candidates = [];
		let scanned = 0;
		const cutoff = Date.now() - 3 * 24 * 60 * 60 * 1000;

		for (const postId of this.postIdsNewest) {
			scanned += 1;
			if (scanned > 500) break;
			const post = this.posts.get(postId);
			if (!post || post.groupId || post.group_id || post.replyTo != null) continue;
			if (post.createdAt && new Date(post.createdAt).getTime() < cutoff) continue;

			const score = (this.likeCountByPost.get(postId) || 0)
				+ (this.starCountByPost.get(postId) || 0) * 2
				+ (this.repostCountByPost.get(postId) || 0) * 3;
			candidates.push({ post, score });
		}

		candidates.sort((a, b) => b.score - a.score || b.post.id - a.post.id);
		return candidates.slice(0, normalizedLimit).map((item) => item.post);
	}

	async updateUserProfile(userId, profileData) {
		this.attachmentCleanup.check(profileData);
		const user = this.users.get(userId);
		if (!user) return null;

		const allowed = [
			'name',
			'me',
			'bio',
			'header_image',
			'icon_data',
			'handle_id',
			'settings',
			'block',
			'verify',
			'freeze',
			'shadow',
			'lock',
			'admin',
		];
		const previousHandleId = user.handle_id || null;
		for (const key of allowed) {
			if (profileData[key] !== undefined) {
				user[key] =
					key === 'block'
						? normalizeBlockList(profileData[key], userId)
						: profileData[key];
			}
		}
		if (profileData.handle_id !== undefined) {
			if (previousHandleId && this.handleToId.get(String(previousHandleId).toLowerCase()) === userId) {
				this.handleToId.delete(String(previousHandleId).toLowerCase());
			}
			if (user.handle_id) this.handleToId.set(String(user.handle_id).toLowerCase(), userId);
		}

		return this._normalizeUserBlockList(user);
	}

		_orderedReactions(index, reactions, userId) {
			const entries = Array.from(index.get(Number(userId)) || [], (id) => ({
				id,
				at: reactions.get(`${userId}:${id}`) ?? null,
			}));
			return entries.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')) || a.id - b.id);
		}

		_visibleReactionIds(index, reactions, userId, options) {
			const limit = Number(options?.limit);
			const paginated = Number.isSafeInteger(limit) && limit > 0;
			const offset = Number(options?.offset);
			let skip = paginated && Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
			const ids = [];
			for (const { id } of this._orderedReactions(index, reactions, userId)) {
				const post = this.posts.get(Number(id));
				if (post && this._isPostHiddenFromViewerForList(post, options?.viewerId,
					{ block: true, locked: true, scheduled: true, groupMember: true })) continue;
				if (skip > 0) {
					skip--;
					continue;
				}
				ids.push(id);
				if (paginated && ids.length === limit) break;
			}
			return ids;
		}

		async getLikeIds(userId, options = {}) {
			return this._visibleReactionIds(this.likedPostIdsByUser, this.likes, userId, options);
		}

		async getStarIds(userId, options = {}) {
			return this._visibleReactionIds(this.starredPostIdsByUser, this.stars, userId, options);
		}

		async getFollowIds(userId) {
			return [...(this.followingIdsByUser.get(Number(userId)) || [])].reverse();
		}

	async getFollowRelationshipSnapshot(userId, candidateUserIds) {
		const normalizedUserId = Number(userId);
		const candidates = [...new Set((candidateUserIds || [])
			.map(Number)
			.filter((id) => Number.isInteger(id) && id !== normalizedUserId))];
		const followingIds = [];
		const followerIds = [];
		for (const candidateId of candidates) {
			if (this.follows.has(`${normalizedUserId}:${candidateId}`)) followingIds.push(candidateId);
			if (this.follows.has(`${candidateId}:${normalizedUserId}`)) followerIds.push(candidateId);
		}
		return { followingIds, followerIds };
	}

	async getViewerRelationshipSnapshot(userId, candidateUserIds) {
		const normalizedUserId = Number(userId);
		const candidates = [...new Set((candidateUserIds || [])
			.map(Number)
			.filter((id) => Number.isInteger(id) && id !== normalizedUserId))];
		const muted = this.userMutes.get(normalizedUserId);
		const followingIds = [];
		const followerIds = [];
		const mutedIds = [];
		for (const candidateId of candidates) {
			if (this.follows.has(`${normalizedUserId}:${candidateId}`)) followingIds.push(candidateId);
			if (this.follows.has(`${candidateId}:${normalizedUserId}`)) followerIds.push(candidateId);
			if (muted?.has(candidateId)) mutedIds.push(candidateId);
		}
		return { followingIds, followerIds, mutedIds };
	}

	async getPinnedPostId(userId) {
		for (const key of this.pinnedPosts.keys()) {
			const [uId, postId] = key.split(':').map(Number);
			if (uId === userId) return postId;
		}
		return null;
	}

		async getFollowingCount(userId) {
			return (this.followingIdsByUser.get(Number(userId)) || new Set()).size;
		}

		async getFollowerCount(userId) {
			return (this.followerIdsByUser.get(Number(userId)) || new Set()).size;
		}

		async getPostCount(userId) {
			return (this.postIdsByUser.get(Number(userId)) || []).length;
		}

	_getRankingReactionCounts(type) {
		if (type !== 'likes' && type !== 'stars') return null;

		const now = Date.now();
		const cached = this.rankingReactionCountCache?.get(type);
		if (cached && now - cached.cachedAt < 30 * 1000) return cached.counts;

		const reactions = type === 'likes' ? this.likes : this.stars;
		const counts = new Map();
		for (const key of reactions.keys()) {
			const [, postId] = key.split(':').map(Number);
			const authorId = this.posts.get(postId)?.userId;
			if (authorId != null) {
				const normAuthor = Number(authorId);
				counts.set(normAuthor, (counts.get(normAuthor) || 0) + 1);
			}
		}

		if (!this.rankingReactionCountCache) this.rankingReactionCountCache = new Map();
		this.rankingReactionCountCache.set(type, { counts, cachedAt: now });
		return counts;
	}

	async refreshDailyRanking(day,asOf,cutoff) { return require('./MemoryDailyRankings').refresh(this,day,asOf,cutoff); }
	async readDailyRanking(scope,metric,id) { return require('./MemoryDailyRankings').read(this,scope,metric,id); }
	async getDailyRankingMedalists() { return require('./MemoryDailyRankings').podium(this); }

	async getRanking(type, limit = 50) {
		const fieldByType = {
			followers: 'follower_count',
			posts: 'post_count',
			likes: 'like_count',
			stars: 'star_count',
		};
		const metricField = fieldByType[type];
		if (!metricField) throw new Error('Invalid ranking type');

		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const reactionMap = this._getRankingReactionCounts(type) || new Map();

		const rows = [];
		for (const user of this.users.values()) {
			if (!isOrdinaryUserId(user.id) || user.shadow || user.freeze || user.auth_provider === 'imposter') continue;
			const uid = Number(user.id);
			let value = 0;
			if (type === 'followers') value = (this.followerIdsByUser.get(uid) || new Set()).size;
			else if (type === 'posts') value = (this.postIdsByUser.get(uid) || []).length;
			else value = reactionMap.get(uid) || 0;

			rows.push({
				user_id: uid,
				name: user.name,
				scid: user.scid || null,
				handle_id: user.handle_id || null,
				icon_data: user.icon_data,
				[metricField]: value,
			});
		}

		return rows
			.sort((a, b) => b[metricField] - a[metricField] || a.user_id - b.user_id)
			.slice(0, safeLimit);
	}

	async getUserRanking(type, userId) {
		const fieldByType = {
			followers: 'follower_count',
			posts: 'post_count',
			likes: 'like_count',
			stars: 'star_count',
		};
		const metricField = fieldByType[type];
		if (!metricField) throw new Error('Invalid ranking type');

		const targetId = Number(userId);
		if (!this.users.has(targetId)) {
			return { rank: null, [metricField]: 0 };
		}

		const reactionMap = this._getRankingReactionCounts(type) || new Map();

		let myValue = 0;
		if (type === 'followers') myValue = (this.followerIdsByUser.get(targetId) || new Set()).size;
		else if (type === 'posts') myValue = (this.postIdsByUser.get(targetId) || []).length;
		else myValue = reactionMap.get(targetId) || 0;

		const target = this.users.get(targetId);
		if (!isOrdinaryUserId(target.id) || target.shadow || target.freeze || target.auth_provider === 'imposter') {
			return { rank: null, [metricField]: myValue };
		}
		let higherCount = 0;
		for (const user of this.users.values()) {
			if (!isOrdinaryUserId(user.id) || user.shadow || user.freeze || user.auth_provider === 'imposter') continue;
			const uid = Number(user.id);
			if (uid === targetId) continue;
			let userValue = 0;
			if (type === 'followers') userValue = (this.followerIdsByUser.get(uid) || new Set()).size;
			else if (type === 'posts') userValue = (this.postIdsByUser.get(uid) || []).length;
			else userValue = reactionMap.get(uid) || 0;

			if (userValue > myValue || (userValue === myValue && uid < targetId)) {
				higherCount += 1;
			}
		}

		return {
			rank: higherCount + 1,
			[metricField]: myValue,
		};
	}

	async getMediaCount(userId, { publicOnly = false } = {}) {
		const postIds = this.postIdsByUser.get(Number(userId)) || [];
		let count = 0;
		for (const postId of postIds) {
			const post = this.posts.get(postId);
			if ((post?.scheduledAt ?? post?.scheduled_at) || (publicOnly && hasRestrictedVisibility(post))) continue;
			if (!Array.isArray(post?.attachments)) continue;
			const hasMedia = post.attachments.some((att) => {
				const attType = att?.type || 'file';
				return attType === 'image' || attType === 'video';
			});
			if (hasMedia) count++;
		}
		return count;
	}

	
	async getMediaPosts(userId, limit = 15, offset = 0, type = null, options = {}) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 15, 100));
		const cursor = options?.cursor || null;
		const cursorCreatedAt = options?.cursorCreatedAt || null;
		const cursorId = options?.cursorId || null;
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId), position: options?.cursorPosition != null ? Number(options.cursorPosition) : null }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		const cursorTime = decodedCursor ? new Date(decodedCursor.createdAt).getTime() : null;

		const userPosts = (this.postIdsByUser.get(Number(userId)) || [])
			.map((postId) => this.posts.get(postId))
			.filter(Boolean);

		const items = [];
		for (const post of userPosts) {
			if (!Array.isArray(post.attachments)) continue;
			if (this._isPostHiddenFromViewerForList(post, options?.viewerId,
				{ block: true, locked: true, scheduled: true, groupMember: true })) continue;
			const postTime = new Date(post.createdAt || post.created_at || 0).getTime();
			for (let position = 0; position < post.attachments.length; position++) {
				const att = post.attachments[position];
				const attType = att.type || 'file';
				if (type ? attType !== type : (attType !== 'image' && attType !== 'video')) continue;
				if (decodedCursor && Number.isFinite(cursorTime)) {
					const pos1Based = position + 1;
					const cursorPosition = decodedCursor.position != null ? Number(decodedCursor.position) : 0;
					if (postTime > cursorTime || (postTime === cursorTime && (Number(post.id) > decodedCursor.id || (Number(post.id) === decodedCursor.id && pos1Based <= cursorPosition)))) {
						continue;
					}
				}
				items.push({
					post_id: post.id,
					file_id: att.key || att.id,
					file_type: attType,
					type: attType,
					created_at: post.createdAt || post.created_at,
					position: position + 1,
				});
			}
		}

		const normalizedOffset = !decodedCursor ? Math.max(0, Number(offset) || 0) : 0;
		const window = items.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
		const selected = window.slice(0, normalizedLimit);
		const lastItem = selected.length > 0 ? selected[selected.length - 1] : null;
		const nextCursor = window.length > normalizedLimit && lastItem
			? encodePostCursor({ createdAt: lastItem.created_at, id: lastItem.post_id, position: lastItem.position })
			: null;

		const resultItems = selected.map((item) => ({
			post_id: item.post_id,
			file_id: item.file_id,
			file_type: item.file_type,
			type: item.type,
		}));

		if (options?.withNextCursor || decodedCursor) {
			return {
				media_items: resultItems,
				has_more: window.length > normalizedLimit,
				next_cursor: nextCursor,
			};
		}
		resultItems.next_cursor = nextCursor;
		resultItems.has_more = window.length > normalizedLimit;
		return resultItems;
	}

	async getReplyCount(postId) {
		return this.replyCountByParent.get(Number(postId)) || 0;
	}

		async getReplyPostIds(parentPostId, limit = 50, offset = 0, options = {}) {
			const normalizedLimit = Math.max(1, Number(limit) || 50);
			const cursor = options?.cursor || null;
			const cursorCreatedAt = options?.cursorCreatedAt || null;
			const cursorId = options?.cursorId || null;
			const decodedCursor = cursorCreatedAt && cursorId
				? { createdAt: cursorCreatedAt, id: Number(cursorId) }
				: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
			const cursorTime = decodedCursor ? new Date(decodedCursor.createdAt).getTime() : null;

			const replyIds = this.replyIdsByParent.get(Number(parentPostId)) || [];
			let candidatePosts = replyIds.map((id) => this.posts.get(Number(id))).filter(Boolean)
				.filter((post) => !this._isPostHiddenFromViewerForList(post, options?.viewerId,
					{ block: true, locked: true, scheduled: true, groupMember: true, muted: true }));

			if (options?.order === 'popular') {
				const impressionAvg = (post) => {
					const counts = this.impressionCountsByPost.get(Number(post.id)) || { view: 0, reaction: 0, detail: 0 };
					return (counts.view + counts.reaction + counts.detail) / 3;
				};
				candidatePosts = [...candidatePosts].sort((a, b) =>
					impressionAvg(b) - impressionAvg(a)
					|| new Date(b.createdAt || b.created_at || 0).getTime() - new Date(a.createdAt || a.created_at || 0).getTime()
					|| Number(b.id) - Number(a.id));
				const normalizedOffset = Math.max(0, Number(offset) || 0);
				const window = candidatePosts.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
				const selectedPosts = window.slice(0, normalizedLimit);
				return {
					ids: selectedPosts.map((p) => Number(p.id)),
					has_more: window.length > normalizedLimit,
					next_cursor: null,
				};
			}

			if (options?.order === 'related') {
				// 関連順は、対象ポストとの共通タグ・ジャンルによる関係性と平均関与ユーザー数のバランスで並べる。
				const target = this.posts.get(Number(parentPostId));
				const tagSetOf = (post) => new Set((Array.isArray(post?.tags) ? post.tags : [])
					.map((tag) => String(tag || '').trim().toLocaleLowerCase('ja-JP'))
					.filter((tag) => tag.length > 0 && tag.length <= 48));
				const genreIdSetOf = (post) => new Set(normalizePostGenres(post?.genres).map((genre) => genre.id));
				const targetTags = new Set([...tagSetOf(target)].slice(0, 10));
				const targetGenreIds = genreIdSetOf(target);
				const relatedScore = (post) => {
					let sharedTags = 0;
					for (const tag of tagSetOf(post)) if (targetTags.has(tag)) sharedTags += 1;
					let sharedGenres = 0;
					for (const genreId of genreIdSetOf(post)) if (targetGenreIds.has(genreId)) sharedGenres += 1;
					const counts = this.impressionCountsByPost.get(Number(post.id)) || { view: 0, reaction: 0, detail: 0 };
					return (sharedTags * 2 + sharedGenres) * 2 + (counts.view + counts.reaction + counts.detail) / 3;
				};
				candidatePosts = [...candidatePosts].sort((a, b) =>
					relatedScore(b) - relatedScore(a)
					|| new Date(b.createdAt || b.created_at || 0).getTime() - new Date(a.createdAt || a.created_at || 0).getTime()
					|| Number(b.id) - Number(a.id));
				const normalizedOffset = Math.max(0, Number(offset) || 0);
				const window = candidatePosts.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
				const selectedPosts = window.slice(0, normalizedLimit);
				return {
					ids: selectedPosts.map((p) => Number(p.id)),
					has_more: window.length > normalizedLimit,
					next_cursor: null,
				};
			}

			if (decodedCursor && Number.isFinite(cursorTime)) {
				candidatePosts = candidatePosts.filter((post) => {
					const postTime = new Date(post.createdAt || post.created_at || 0).getTime();
					if (postTime < cursorTime) return true;
					if (postTime === cursorTime && Number(post.id) < decodedCursor.id) return true;
					return false;
				});
				const window = candidatePosts.slice(0, normalizedLimit + 1);
				const selectedPosts = window.slice(0, normalizedLimit);
				const ids = selectedPosts.map((p) => Number(p.id));
				const lastPost = selectedPosts.length > 0 ? selectedPosts[selectedPosts.length - 1] : null;
				const nextCursor = window.length > normalizedLimit && lastPost
					? (encodePostCursor(lastPost) || ids[ids.length - 1])
					: null;
				return { ids, has_more: window.length > normalizedLimit, next_cursor: nextCursor };
			}

			const normalizedOffset = Math.max(0, Number(offset) || 0);
			const window = candidatePosts.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
			const selectedPosts = window.slice(0, normalizedLimit);
			const ids = selectedPosts.map((p) => Number(p.id));
			const lastPost = selectedPosts.length > 0 ? selectedPosts[selectedPosts.length - 1] : null;
			const nextCursor = window.length > normalizedLimit && lastPost
				? (encodePostCursor(lastPost) || ids[ids.length - 1])
				: null;
			return { ids, has_more: window.length > normalizedLimit, next_cursor: nextCursor };
		}

			async getThreadReplyPostIds(parentPostId, limit = 50, offset = 0) {
				const normalizedLimit = Math.max(1, Number(limit) || 50);
				const normalizedOffset = Math.max(0, Number(offset) || 0);
				const ids = [];
				const visited = new Set();
				const visit = (parentId) => {
					for (const childId of this.replyIdsByParent.get(Number(parentId)) || []) {
						const normalizedChildId = Number(childId);
						if (!Number.isInteger(normalizedChildId) || visited.has(normalizedChildId)) continue;
						visited.add(normalizedChildId);
						ids.push(normalizedChildId);
						visit(normalizedChildId);
					}
				};
				visit(parentPostId);
				const window = ids.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
				return { ids: window.slice(0, normalizedLimit), has_more: window.length > normalizedLimit };
			}

		
			async getRelatedPostIds({ postId, limit = 30, offset = 0, cursor = null, keyset = false, viewerId = null } = {}) {
			const normalizedPostId = Number(postId);
			const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
			const normalizedOffset = Math.max(0, Number(offset) || 0);
			const emptyPage = { ids: [], has_more: false, next_cursor: null, next_offset: normalizedOffset, use_offset_pagination: true };
			if (!Number.isSafeInteger(normalizedPostId) || normalizedPostId <= 0) return emptyPage;
			const target = this.posts.get(normalizedPostId);
			if (!target) return emptyPage;
			const decodedCursor = typeof cursor === 'string' && cursor.trim()
				? decodePostCursor(cursor.trim())
				: null;
			const cursorScore = Number.isInteger(decodedCursor?.position) ? decodedCursor.position : null;
			const cursorTime = cursorScore != null
				? new Date(decodedCursor.createdAt).getTime()
				: NaN;
			const cursorId = cursorScore != null && !Number.isNaN(cursorTime)
				&& Number.isInteger(decodedCursor.id) && decodedCursor.id > 0
				? decodedCursor.id
				: null;
			const keysetMode = keyset === true || cursorId != null;
			const tagSetOf = (post) => new Set((Array.isArray(post?.tags) ? post.tags : [])
				.map((tag) => String(tag || '').trim().toLocaleLowerCase('ja-JP'))
				.filter((tag) => tag.length > 0 && tag.length <= 48));
			const targetTags = new Set([...tagSetOf(target)].slice(0, 10));
			const seed = targetFeatures([...targetTags], normalizePostGenres(target.genres));
			const targetGenreIds = new Set(seed.genres);
			const targetMinis = new Set(seed.minis.map(({ genre, mini }) => `${genre}/${mini}`));
			if (!targetTags.size && !targetGenreIds.size) return emptyPage;

			// 対象ポスト自身・祖先・スレッド内の返信と、それらへのリポストは関連から除く。
			const excluded = new Set([normalizedPostId]);
			let ancestorId = target.replyTo ?? target.reply_to ?? null;
			while (ancestorId != null && !excluded.has(Number(ancestorId))) {
				const ancestorPost = this.posts.get(Number(ancestorId));
				if (!ancestorPost) break;
				excluded.add(Number(ancestorId));
				ancestorId = ancestorPost.replyTo ?? ancestorPost.reply_to ?? null;
			}
			const queue = [normalizedPostId];
			for (let i = 0; i < queue.length; i++) {
				for (const childId of this.replyIdsByParent.get(queue[i]) || []) {
					if (excluded.has(childId)) continue;
					excluded.add(childId);
					queue.push(childId);
				}
			}

			const scored = [];
			for (const post of this.posts.values()) {
				const id = Number(post.id);
				if (excluded.has(id)) continue;
				if ((post.replyTo ?? post.reply_to ?? null) != null) continue;
				if (this._isPostHiddenFromViewerForList(post, viewerId,
					{ block: true, locked: true, scheduled: true, shadow: true, muted: true })) continue;
				const repostTo = post.repostTo ?? post.repost_to ?? null;
				if (repostTo != null && excluded.has(Number(repostTo))) continue;
				const tags = [...tagSetOf(post)];
				const sharedTags = tags.filter(tag => targetTags.has(tag)).length;
				const genres = normalizePostGenres(post.genres);
				let sharedGenres = 0, sharedMinis = 0;
				for (const g of genres) {
					if (!targetGenreIds.has(g.id)) continue;
					sharedGenres++;
					for (const m of g.minis) if (targetMinis.has(`${g.id}/${m.id}`)) sharedMinis++;
				}
				if (!sharedTags && !sharedMinis && (targetTags.size || !sharedGenres)) continue;
				scored.push({
					id,
					rank: rankValue({ tags: sharedTags, minis: sharedMinis, genres: sharedGenres,
						lead: tags.length > 0 && tags[0] === seed.tags[0], breadth: tags.length,
						likes: this.likeCountByPost.get(id), stars: this.starCountByPost.get(id) }),
					createdAt: new Date(post.createdAt || post.created_at || 0).getTime(),
				});
			}
			scored.sort((a, b) => b.rank - a.rank || b.createdAt - a.createdAt || b.id - a.id);
			if (keysetMode) {
				const afterCursor = cursorId == null
					? scored
					: scored.filter((entry) => entry.rank < cursorScore
						|| (entry.rank === cursorScore
							&& (entry.createdAt < cursorTime
								|| (entry.createdAt === cursorTime && entry.id < cursorId))));
				const window = afterCursor.slice(0, normalizedLimit + 1);
				const page = window.slice(0, normalizedLimit);
				const lastEntry = page.length > 0 ? page[page.length - 1] : null;
				const tiers = {};
				for (const entry of page) tiers[entry.id] = entry.rank;
				return {
					ids: page.map((entry) => entry.id),
					has_more: window.length > normalizedLimit,
					next_cursor: window.length > normalizedLimit && lastEntry
						? (encodePostCursor({ id: lastEntry.id, createdAt: new Date(lastEntry.createdAt) }, lastEntry.rank) || null)
						: null,
					next_offset: null,
					use_offset_pagination: false,
					tiers,
				};
			}
			const page = scored.slice(normalizedOffset, normalizedOffset + normalizedLimit);
			return {
				ids: page.map((entry) => entry.id),
				has_more: scored.length > normalizedOffset + normalizedLimit,
				next_cursor: null,
				next_offset: normalizedOffset + page.length,
				use_offset_pagination: true,
			};
		}

		async getProfilePostIds({ userId, subType = 'all', order = 'latest', limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null, viewerId = null } = {}) {
		if (order !== 'latest') { beforeId = null; cursor = null; cursorCreatedAt = null; cursorId = null; }
			const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
			const decodedCursor = cursorCreatedAt && cursorId
				? { createdAt: cursorCreatedAt, id: Number(cursorId) }
				: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
			const cursorTime = decodedCursor ? new Date(decodedCursor.createdAt).getTime() : null;
			const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
				? Number(beforeId)
				: null;
			const normalizedOffset = normalizedBeforeId == null && !decodedCursor ? Math.max(0, Number(offset) || 0) : 0;
			const sourceIds = [...(this.postIdsByUser.get(Number(userId)) || [])];
			if (order === 'oldest') sourceIds.reverse();
			if (order === 'recommended') sourceIds.sort((a,b) => { const score = id => (this.likeCountByPost.get(id)||0)*2 + (this.starCountByPost.get(id)||0)*3 + (this.repostCountByPost.get(id)||0)*4 + (this.replyCountByParent.get(id)||0); return score(b)-score(a) || b-a; });
			const matched = sourceIds.filter((id) => {
				const post = this.posts.get(id);
				if (!post || post.groupId || post.group_id || (normalizedBeforeId != null && Number(id) >= normalizedBeforeId)) return false;
				if (this._isPostHiddenFromViewerForList(post, viewerId, { block: true, locked: true, scheduled: true })) return false;
				if (decodedCursor) {
					const postTime = new Date(post.createdAt || post.created_at || 0).getTime();
					if (postTime > cursorTime || (postTime === cursorTime && Number(id) >= decodedCursor.id)) return false;
				}
				return subType === 'all' || (subType === 'posts_only' ? post.replyTo == null : post.replyTo != null);
			});
			const window = matched.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
			const ids = window.slice(0, normalizedLimit);
			return {
				ids,
				use_offset_pagination: order !== 'latest',
				has_more: window.length > normalizedLimit,
				next_cursor: order === 'latest' && window.length > normalizedLimit && ids.length > 0
					? (encodePostCursor(this.posts.get(ids[ids.length - 1])) || ids[ids.length - 1])
					: null,
			};
		}

		async getTimelinePostIds({ tab = 'foryou', followIds = [], viewerId = null, limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null } = {}) {
			assertTimelineTab(tab);
			if (tab === 'foryou') return this.getRecommendedPostIds({ viewerId, limit, offset, beforeId, cursor, cursorCreatedAt, cursorId });
			const normalizedLimit = Math.max(1, Number(limit) || 30);
			const decodedCursor = cursorCreatedAt && cursorId
				? { createdAt: cursorCreatedAt, id: Number(cursorId) }
				: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
			const normalizedOffset = (decodedCursor || (Number.isInteger(Number(beforeId)) && Number(beforeId) > 0))
				? 0
				: Math.max(0, Number(offset) || 0);
			const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
				? Number(beforeId)
				: null;
			const targetCreatedAt = decodedCursor ? new Date(decodedCursor.createdAt).getTime() : null;
			const targetId = decodedCursor ? Number(decodedCursor.id) : null;
			const followSet = tab === 'following' || tab === 'friends'
				? (viewerId != null && this.followingIdsByUser
					? new Set([...(this.followingIdsByUser.get(Number(viewerId)) || new Set())])
					: new Set((followIds || []).map(Number)))
				: null;
			if (tab === 'friends' && followSet && viewerId != null && this.followerIdsByUser) {
				const followerSet = this.followerIdsByUser.get(Number(viewerId)) || new Set();
				for (const id of followSet) {
					if (!followerSet.has(id)) followSet.delete(id);
				}
			}
			// ブロック／ミュートした著者は下流でも必ず落ちるため、候補の段階で除く。
			const excludedAuthorIds = new Set();
			if (viewerId != null) {
				const viewer = this.users.get(Number(viewerId));
				for (const id of normalizeBlockList(viewer?.block, Number(viewerId)) || []) {
					excludedAuthorIds.add(Number(id));
				}
				for (const id of this.userMutes.get(Number(viewerId)) || []) {
					excludedAuthorIds.add(Number(id));
				}
				excludedAuthorIds.delete(Number(viewerId));
			}
			const matched = [];
			for (const id of this.postIdsNewest) {
				const post = this.posts.get(id);
				if (!post || post.replyTo != null) continue;
				if (excludedAuthorIds.has(Number(post.userId ?? post.user_id))) continue;
				const groupId = post.groupId ?? post.group_id ?? null;
				if (groupId) continue;
				if (decodedCursor && targetCreatedAt != null && targetId != null) {
					const postTime = new Date(post.createdAt || 0).getTime();
					if (postTime > targetCreatedAt) continue;
					if (postTime === targetCreatedAt && Number(id) >= targetId) continue;
				} else if (normalizedBeforeId != null && Number(id) >= normalizedBeforeId) {
					continue;
				}
				const matches = tab === 'following' || tab === 'friends'
					? followSet.has(Number(post.userId))
					: post.announcement === true;
				if (!matches) continue;
				matched.push(id);
				if (matched.length >= normalizedOffset + normalizedLimit + 1) break;
			}
			const window = matched.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
			const ids = window.slice(0, normalizedLimit);
			const lastPost = ids.length > 0 ? this.posts.get(ids[ids.length - 1]) : null;
			const nextCursor = window.length > normalizedLimit && lastPost
				? (encodePostCursor(lastPost) || ids[ids.length - 1])
				: null;
			return {
				ids,
				has_more: window.length > normalizedLimit,
				next_cursor: nextCursor,
			};
		}

		async getRecommendationValueEvidence(posts) {
			const evidence = new Map();
			const actorCounts = new Map();
			const cutoff = Date.now() - 30 * 86400000;
			const plainSource = post => {
				const source = Number(post?.repostTo ?? post?.repost_to);
				return Number.isSafeInteger(source) && source > 0 && source !== Number(post.id)
					&& !(post.scheduledAt ?? post.scheduled_at) && post.isArticle !== true && !String(post.content ?? '').trim()
					&& (post.attachments == null || (Array.isArray(post.attachments) && !post.attachments.length)) ? source : null;
			};

			const publicWrapper = post => {
				const source = plainSource(post);
				if (source == null || !this._isPublicRecommendationPost(post)) return null;
				const original = this.posts.get(source);
				if (!this._isPublicRecommendationPost(original) || Number(original.userId ?? original.user_id) === Number(post.userId ?? post.user_id)) return null;
				return source;
			};
			const countRecent = actorId => {
				if (!actorCounts.has(actorId)) {
					const sources = new Set();
					for (const wrapperId of (this.recommendationPostsByAuthor.get(actorId) || []).slice(0,64)) {
						const wrapper=this.posts.get(wrapperId);
						if (new Date(wrapper?.createdAt ?? wrapper?.created_at).getTime() < cutoff) break;
						const source=publicWrapper(wrapper);
						if (source != null) sources.add(source);
						if (sources.size >= 32) break;
					}
					actorCounts.set(actorId,sources.size);
				}
				return actorCounts.get(actorId);
			};
			for (const post of posts || []) {
				const id = Number(post.id);
				if (!Number.isSafeInteger(id) || id <= 0 || evidence.has(id)) continue;
				const stored = this.posts.get(id);
				if (!stored) continue;
				const authorId = Number(stored.userId ?? stored.user_id);
				const impressions = this.impressionCountsByPost.get(id) || {};
				const actors = new Set();
				for (const wrapperId of (this.repostPostsBySource.get(id) || []).slice(0,32)) {
					const wrapper=this.posts.get(wrapperId);
					if (publicWrapper(wrapper) !== id) continue;
					actors.add(Number(wrapper.userId ?? wrapper.user_id));
					if (actors.size >= 8) break;
				}
				const sourceId = plainSource(stored);
				evidence.set(id, {
					reach: impressions.view || 0, reactors: impressions.reaction || 0, details: impressions.detail || 0,
					reposts: [...actors].map(actorId => ({actorId, recentCount: countRecent(actorId)})),
					sourceId, sharerRecentCount: sourceId == null ? 0 : countRecent(authorId),
				});
			}
			return evidence;
		}

		async getRecommendedPostIds({ recommendationHead = null, viewerId = null, limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null } = {}) {
			const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
			const decodedCursor = cursorCreatedAt && cursorId
				? { createdAt: cursorCreatedAt, id: Number(cursorId) }
				: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
			const cursorTime = decodedCursor ? new Date(decodedCursor.createdAt).getTime() : null;
			const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
				? Number(beforeId)
				: null;
			const normalizedOffset = normalizedBeforeId == null && !decodedCursor ? Math.max(0, Number(offset) || 0) : 0;
			const scoringBlockSize = Math.min(800, Math.max(240, normalizedLimit * 8));
			const normalizedViewerId = Number.isInteger(Number(viewerId)) ? Number(viewerId) : null;
			const directFollowIds = normalizedViewerId == null
				? new Set()
				: new Set(this.followingIdsByUser.get(normalizedViewerId) || []);
			const activeGroupIds = normalizedViewerId == null
				? new Set()
				: new Set([...(this.groupIdsByUser.get(normalizedViewerId) || new Set())].filter((groupId) =>
					this.groupMemberships.get(this._groupMemberKey(groupId, normalizedViewerId))?.status === 'active'));

			const candidateSource = [];
			for (const id of this.postIdsNewest) {
				const post = this.posts.get(id);
				if (
					!post
					|| recommendationHead?.presentIds.has(Number(id))
					|| post.replyTo != null
					|| (normalizedViewerId != null && Number(post.userId ?? post.user_id) === normalizedViewerId)
					|| (normalizedBeforeId != null && Number(id) >= normalizedBeforeId)
					|| (decodedCursor && (new Date(post.createdAt || post.created_at || 0).getTime() > cursorTime
						|| (new Date(post.createdAt || post.created_at || 0).getTime() === cursorTime && Number(id) >= decodedCursor.id)))
				) {
					continue;
				}
				const groupId = post.groupId ?? post.group_id ?? null;
				if (groupId && !activeGroupIds.has(String(groupId))) continue;
				// 鍵・検索除外の著者は、閲覧者がフォローしていない場合だけ候補から除く。
				// グループ投稿は参加者には鍵でも見えるため、グループ分は検索除外だけを対象にする。
				const authorId = Number(post.userId ?? post.user_id);
				if (authorId !== normalizedViewerId) {
					const author = this.users.get(authorId);
					const hidden = groupId
						? Boolean(author?.shadow)
						: Boolean(author?.shadow || author?.settings?.lock || post.lock);
					if (hidden && (normalizedViewerId == null || !directFollowIds.has(authorId))) continue;
				}
				candidateSource.push(post);
				if (candidateSource.length >= normalizedOffset + scoringBlockSize + 1) break;
			}
			const blockWithSentinel = candidateSource.slice(
				normalizedOffset,
				normalizedOffset + scoringBlockSize + 1,
			);
			const candidates = blockWithSentinel.slice(0, scoringBlockSize);
			const rawAffinities = normalizedViewerId == null
				? null
				: this.userKeywordAffinityByUser.get(normalizedViewerId);
			// Postgres/D1 と同样に、時間を減衰させた上位25件だけを興味プロファイルに使う。
			const keywordAffinities = !rawAffinities || rawAffinities.size === 0
				? new Map()
				: buildAffinityProfile(
					[...rawAffinities.entries()].map(([keyword, entry]) => ({
						keyword,
						score: entry.score,
						updated_at: new Date(entry.updatedAt).toISOString(),
					})),
					{ limit: 25 },
				);
			const rawGenreAffinities = normalizedViewerId == null
				? null
				: this.userGenreAffinityByUser.get(normalizedViewerId);
			const genreAffinities = !rawGenreAffinities || rawGenreAffinities.size === 0
				? new Map()
				: buildAffinityProfile(
					[...rawGenreAffinities.entries()].map(([genre, entry]) => ({
						keyword: genre,
						score: entry.score,
						updated_at: new Date(entry.updatedAt).toISOString(),
					})),
					{ limit: 40 },
				);

			const reactedPostIds = await readCandidateReactionIds(this, normalizedViewerId, candidates.map(post => Number(post.id)));

			const extendedFollowIds = new Set();
			const dislikedPostIds = new Set();
			const dislikedAuthorCounts = new Map();
			const negativeTagCounts = new Map();
			const blockedAuthors = new Set();
			if (normalizedViewerId != null) {
				for (const followedId of directFollowIds) {
					const secondHop = this.followingIdsByUser.get(Number(followedId));
					if (!secondHop) continue;
					for (const secondId of secondHop) {
						const normalizedSecond = Number(secondId);
						if (!Number.isInteger(normalizedSecond) || normalizedSecond === normalizedViewerId) continue;
						if (directFollowIds.has(normalizedSecond)) continue;
						extendedFollowIds.add(normalizedSecond);
					}
				}
				const feedback = this.postFeedbackByUser.get(normalizedViewerId);
				if (feedback) {
					// getPostFeedbackForUser と同じ有界読み（新着500件）。
					for (const [postId] of [...feedback.entries()].filter(([, kind]) => kind === 'not_interested').slice(-500).reverse()) {
						const normalizedPostId = Number(postId);
						dislikedPostIds.add(normalizedPostId);
						const post = this.posts.get(normalizedPostId);
						const authorId = Number(post?.userId ?? post?.user_id);
						if (Number.isInteger(authorId)) dislikedAuthorCounts.set(authorId, (dislikedAuthorCounts.get(authorId) || 0) + 1);
						for (const tag of post?.tags || []) {
							const key = String(tag || '').trim();
							if (key) negativeTagCounts.set(key, (negativeTagCounts.get(key) || 0) + 1);
						}
					}
				}
				const viewer = this.users.get(normalizedViewerId);
				if (Array.isArray(viewer?.block)) {
					for (const id of viewer.block) {
						const normalizedId = Number(id);
						if (Number.isInteger(normalizedId)) blockedAuthors.add(normalizedId);
					}
				}
				// ミュート著者もおすすめ候補から除く。
				for (const id of this.userMutes.get(normalizedViewerId) || []) {
					blockedAuthors.add(id);
				}
			}

			const ageActive = isAgeFeaturesActive(config.autoMod);
			const viewerAgeEstimate = !ageActive || normalizedViewerId == null ? null : (this.users.get(normalizedViewerId)?.age_estimate ?? null);
			const authorAgeEstimates = new Map();
			for (const post of ageActive ? candidates : []) {
				const authorId = Number(post.userId ?? post.user_id);
				if (!Number.isSafeInteger(authorId) || authorAgeEstimates.has(authorId)) continue;
				const authorAge = this.users.get(authorId)?.age_estimate;
				if (authorAge != null) authorAgeEstimates.set(authorId, Number(authorAge));
			}

			const authorTrustScores = new Map();
			const authorIds = [...new Set(candidates.map((post) => Number(post.userId ?? post.user_id)).filter((id) => Number.isSafeInteger(id)))];
			const authorProfiles = await this.getReputationProfiles(authorIds);
			for (const authorId of authorIds) {
				const score = recommendationTrustScore(authorProfiles[authorId], config.recommendationQualitySignals);
				if (Number.isFinite(score) && score < 0) authorTrustScores.set(authorId, Math.max(-50, score));
			}

			// 表示済み（見たが反応していない）投稿は採点で割り引くため、閲覧者の
			// 直近閲覧を候補分だけ引く。失敗してもおすすめ自体は止めない。
			let viewedPostIds = new Set();
			if (!recommendationHead && normalizedViewerId != null && candidates.length > 0) {
				try {
					viewedPostIds = await this.getViewedPostIds(
						normalizedViewerId,
						candidates.map((post) => Number(post.id)),
					);
				} catch (_) {
					viewedPostIds = new Set();
				}
			}

			const authorExposureCounts = normalizedViewerId != null && (keywordAffinities.size || genreAffinities.size || directFollowIds.size)
				? readAuthorExposure(this, authorIds, async ids => {
					const cutoff = Date.now() - LOOKBACK_DAYS * 86400000;
					const rows = [];
					let visited = 0;
					for (const id of ids) {
						let views = 0;
						for (const postId of this.postIdsByUser.get(id) || []) {
							const post = this.posts.get(postId);
							if (post && new Date(post.createdAt ?? post.created_at).getTime() > cutoff) {
								views += this.impressionCountsByPost.get(postId)?.view || 0;
								if (views >= LOW_EXPOSURE_REFERENCE) break;
							}
							if (++visited % 512 === 0) await new Promise(resolve => setImmediate(resolve));
						}
						rows.push({user_id:id, views});
					}
					return rows;
				}) : new Map();
			const opportunityAuthorIds = reactedPostIds ? opportunityAuthors(authorIds, authorProfiles, config.reputation, authorExposureCounts) : new Set();
			let opportunityViewedPostIds = null;
			if (opportunityAuthorIds.size) {
				try {
					opportunityViewedPostIds = await this.getViewedPostIds(normalizedViewerId, candidates.filter(p => opportunityAuthorIds.has(Number(p.user_id ?? p.userId))).map(p => Number(p.id)));
				} catch (_) { /* 未確認なら補正しない */ }
			}

			const scored = scoreRecommendedPosts(candidates, {
				valueEvidence: await readValueEvidence(this, candidates),
				recommendationHead,
				viewerId: normalizedViewerId,
				keywordProfile: keywordAffinities,
				genreProfile: genreAffinities,
				directFollows: directFollowIds,
				extendedFollows: extendedFollowIds,
				reactedPostIds: reactedPostIds || new Set(),
				viewedPostIds,
				dislikedPostIds,
				dislikedAuthorCounts,
				negativeTagCounts,
				blockedAuthors,
				viewerAgeEstimate,
				authorAgeEstimates,
				authorTrustScores,
				authorOpportunityExposureCounts: authorExposureCounts,
				opportunityAuthorIds,
				opportunityViewedPostIds,
				limit: normalizedLimit,
			});

			const lastCandidate = candidates.length > 0 ? candidates[candidates.length - 1] : null;
			return {
				ids: scored.map((s) => s.id),
				has_more: blockWithSentinel.length > scoringBlockSize,
				next_cursor: blockWithSentinel.length > scoringBlockSize && lastCandidate
					? (encodePostCursor(lastCandidate) || Number(lastCandidate.id))
					: null,
				next_offset: normalizedOffset + Math.min(blockWithSentinel.length, scoringBlockSize),
				use_offset_pagination: normalizedBeforeId == null && !decodedCursor,
			};
		}

		// 検索の関連語展開に使うタグ共起。直近のポストのタグから作り、短時間は再利用する。
		async _getTagRelations() {
			if (!this._tagRelationsCache) this._tagRelationsCache = new TagRelationsCache();
			return this._tagRelationsCache.get(async () => {
				const tagArrays = [];
				for (const id of this.postIdsNewest) {
					if (tagArrays.length >= RELATIONS_CORPUS_LIMIT) break;
					const post = this.posts.get(id);
					if (!post || post.groupId || post.group_id) continue;
					if (Array.isArray(post.tags) && post.tags.length > 0) tagArrays.push(post.tags);
				}
				return tagArrays;
			});
		}

		async orderedSearchWindow(options, { scan = {} } = {}) {
			const { oldest, after, liked, bookmarked, viewerId, beforeId, sinceId, limit, profileReaction } = options;
			if (profileReaction) {
				const isLike = reactionTable(profileReaction) === 'likes';
				const index = isLike ? this.likedPostIdsByUser : this.starredPostIdsByUser;
				const reactions = isLike ? this.likes : this.stars;
				const rows = [];
				// 並びと再開位置だけをリクエスト内で共有し、閲覧条件は窓ごとに確認する。
				const entries = scan.entries ??= this._orderedReactions(index, reactions, profileReaction.ownerId);
				for (let i = scan.start ?? 0; i < entries.length; i++) {
					const { id, at } = entries[i];
					const search_at = at || null;
					if (after && (after.at == null
						? search_at != null || id <= after.id
						: search_at != null && (search_at > after.at || (search_at === after.at && id <= after.id)))) continue;
					if (!index.get(profileReaction.ownerId)?.has(id)) continue;
					const post = this.posts.get(id);
					if (!post || this._isPostHiddenFromViewerForList(post, viewerId,
						{ block: true, locked: true, scheduled: true, groupMember: true })) continue;
					rows.push(options.query || options.filters ? { ...post, search_at } : { id, search_at });
					if (rows.length > limit) {
						scan.start = i;
						break;
					}
				}
				return classifySearchWindow(rows, options, [], replyId => this.posts.get(Number(replyId))?.userId,
					userId => this.users.get(Number(userId)));
			}
			const rows = [];
			const time = id => new Date(this.posts.get(id).createdAt ?? this.posts.get(id).created_at).getTime();
			const ids = this.orderedSearchIds ||= [...this.posts.keys()].sort((a, b) => time(b) - time(a) || b - a);
			const cursorTime = after ? new Date(after.at).getTime() : 0;
			const step = oldest ? -1 : 1;
			let start = oldest ? ids.length - 1 : 0;
			if (after) {
				let lo = 0, hi = ids.length;
				while (lo < hi) {
					const mid = (lo + hi) >>> 1;
					const cmp = time(ids[mid]) - cursorTime || ids[mid] - after.id;
					if (cmp > 0 || (!oldest && cmp === 0)) lo = mid + 1;
					else hi = mid;
				}
				start = oldest ? lo - 1 : lo;
			}
			for (let i = start; i >= 0 && i < ids.length; i += step) {
				const id = Number(ids[i]);
				const p = this.posts.get(id);
				if (!p || p.groupId || p.group_id || (beforeId && id >= beforeId) || (sinceId && id <= sinceId)) continue;
				const key = viewerId + ':' + id;
				if ((liked && !this.likes.has(key)) || (bookmarked && !this.stars.has(key))) continue;
				rows.push(p);
				if (rows.length > limit) break;
			}
			const needsRelated = options.query && !options.filters && options.phase !== 'direct';
			const related = needsRelated ? findRelatedWords(await this._getTagRelations(), options.query) : [];
			return classifySearchWindow(rows, options, related, replyId => this.posts.get(Number(replyId))?.userId,
				userId => this.users.get(Number(userId)));
		}

		async searchPostIds(query, limit = 30, offset = 0, beforeId = null, viewerId = null, options = {}) {
			if (!options.searchFilters && (!query || query.trim().length === 0)) return { ids: [], has_more: false, next_cursor: null };
			const q = query.toLowerCase().trim();
			const normalizedLimit = Math.max(1, Number(limit) || 30);
			const decodedCursor = options?.cursorCreatedAt && options?.cursorId
				? { createdAt: options.cursorCreatedAt, id: Number(options.cursorId) }
				: (typeof options?.cursor === 'string' && options.cursor.trim() ? decodePostCursor(options.cursor.trim()) : null);
			const cursorTime = decodedCursor ? new Date(decodedCursor.createdAt).getTime() : null;
			const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
				? Number(beforeId)
				: null;
			const normalizedOffset = normalizedBeforeId == null && !decodedCursor ? Math.max(0, Number(offset) || 0) : 0;
			const isHiddenFromViewer = (post) => this._isPostHiddenFromViewerForList(post, viewerId,
				{ block: true, locked: true, scheduled: true, shadow: true, muted: true });

			if (options.searchFilters) {
				const matched = [];
				for (const id of this.postIdsNewest) {
					const post = this.posts.get(id);
					if (!post || post.groupId || post.group_id || (normalizedBeforeId != null && Number(id) >= normalizedBeforeId)) continue;
					if (decodedCursor) {
						const postTime = new Date(post.createdAt || post.created_at || 0).getTime();
						if (postTime > cursorTime || (postTime === cursorTime && Number(id) >= decodedCursor.id)) continue;
					}
					if (!matchesPostSearch(post, options.searchFilters, replyId => this.posts.get(Number(replyId))?.userId,
						this.users.get(Number(post.userId ?? post.user_id)))) continue;
					if (isHiddenFromViewer(post)) continue;
					matched.push(id);
					if (matched.length >= normalizedOffset + normalizedLimit + 1) break;
				}
				const window = matched.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
				const ids = window.slice(0, normalizedLimit);
				return {
					ids,
					has_more: window.length > normalizedLimit,
					next_cursor: window.length > normalizedLimit && ids.length > 0
						? (encodePostCursor(this.posts.get(ids[ids.length - 1])) || ids[ids.length - 1])
						: null,
				};
			}

			// 関連語の一致は後ろの段に置く。
			const rawCursor = typeof options?.cursor === 'string' && options.cursor.trim()
				? decodePostCursor(options.cursor.trim())
				: null;
			const cursorTier = rawCursor && Number.isInteger(rawCursor.position) ? rawCursor.position : null;
			const relations = await this._getTagRelations();
			const relatedWords = findRelatedWords(relations, q);
			const tiered = relatedWords.length > 0 || cursorTier != null;
			const effectiveCursorTier = cursorTier != null ? cursorTier : 0;
			const tier0 = [];
			const tier1 = [];
			for (const id of this.postIdsNewest) {
				const post = this.posts.get(id);
				if (!post || post.groupId || post.group_id || (normalizedBeforeId != null && Number(id) >= normalizedBeforeId)) continue;
				if (isHiddenFromViewer(post)) continue;
				const targetText = String(post.viewContent || post.view_content || extractViewContent(post.content || '')).toLowerCase();
				const tags = Array.isArray(post.tags) ? post.tags : [];
				let tier = -1;
				if (isFuzzyMatch(targetText, q, 0.8) || tags.some((tag) => isFuzzyMatch(String(tag), q, 0.8))
					|| matchesSearchAuthor(this.users.get(Number(post.userId ?? post.user_id)), q)) {
					tier = 0;
				} else if (relatedWords.length > 0
					&& relatedWords.some((word) => targetText.includes(word) || tags.some((tag) => String(tag).toLowerCase().includes(word)))) {
					tier = 1;
				}
				if (tier < 0) continue;
				if (decodedCursor) {
					if (tier < effectiveCursorTier) continue;
					if (tier === effectiveCursorTier) {
						const postTime = new Date(post.createdAt || post.created_at || 0).getTime();
						if (postTime > cursorTime || (postTime === cursorTime && Number(id) >= decodedCursor.id)) continue;
					}
				}
				(tier === 0 ? tier0 : tier1).push(id);
				// 前の段だけで表示範囲が埋まる場合は、後ろの段を集める必要がない。
				if (tier0.length >= normalizedOffset + normalizedLimit + 1) break;
				if (effectiveCursorTier >= 1 && tier1.length >= normalizedOffset + normalizedLimit + 1) break;
			}
			const matched = [...tier0, ...tier1];
			const window = matched.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
			const ids = window.slice(0, normalizedLimit);
			const lastId = ids.length > 0 ? ids[ids.length - 1] : null;
			const tiers = {};
			if (tiered) for (const id of ids) tiers[id] = tier0.includes(id) ? 0 : 1;
			return {
				ids,
				...(tiered ? { tiers } : {}),
				has_more: window.length > normalizedLimit,
				next_cursor: window.length > normalizedLimit && lastId != null
					? (encodePostCursor(this.posts.get(lastId), tiered ? (tier0.includes(lastId) ? 0 : 1) : null) || lastId)
					: null,
			};
		}

	async getTrendingHashtags(limit = 10, options = {}) {
		const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
		const rows = [];
		let scanned = 0;
		for (const postId of this.postIdsNewest) {
			scanned += 1;
			if (scanned > 500) break;
			const post = this.posts.get(postId);
			if (!post || post.groupId || post.group_id) continue;
			if (hasRestrictedVisibility(post) || post.lock || post.mask || (post.scheduledAt ?? post.scheduled_at)) continue;
			if (Number(post.age_rating ?? post.ageRating ?? 0) > 0) continue;
			const author = this.users.get(Number(post.userId ?? post.user_id));
			if (author?.shadow || author?.settings?.lock) continue;
			const createdAtTime = new Date(post.createdAt || post.created_at || 0).getTime();
			if (createdAtTime && createdAtTime < threeDaysAgo) continue;
			rows.push({
				userId: post.userId || post.user_id || 'anonymous',
				content: post.viewContent || post.view_content || extractViewContent(post.content || ''),
				tags: Array.isArray(post.tags) ? post.tags : [],
			});
		}
		return buildTrendingTags(rows, limit, options);
	}

	async searchHashtags(prefix, limit = 10, viewerId = null) {
		const query = isHashtagQuery(prefix);
		if (!query) return [];
		const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
		const rows = [];
		let scanned = 0;
		for (const postId of this.postIdsNewest) {
			scanned += 1;
			if (scanned > 2000) break;
			const post = this.posts.get(postId);
			if (!post || post.groupId || post.group_id) continue;
			if (hasRestrictedVisibility(post) || post.lock || post.mask || (post.scheduledAt ?? post.scheduled_at)) continue;
			const authorId = Number(post.userId ?? post.user_id);
			const author = this.users.get(authorId);
			if (author?.shadow || author?.settings?.lock) continue;
			// ブロック関係のある著者の投稿は数えない。
			if (viewerId != null) {
				const viewer = this.users.get(Number(viewerId));
				if (normalizeBlockList(viewer?.block, viewer?.id).includes(authorId)
					|| normalizeBlockList(author?.block, author?.id).includes(Number(viewerId))) continue;
			}
			const createdAtTime = new Date(post.createdAt || post.created_at || 0).getTime();
			if (createdAtTime && createdAtTime < thirtyDaysAgo) continue;
			rows.push({
				userId: post.userId || post.user_id || 'anonymous',
				content: post.viewContent || post.view_content || extractViewContent(post.content || ''),
			});
		}
		return searchHashtagsInRows(rows, query, limit);
	}

	async getUserStatus(userId) {
		const user = this.users.get(userId);
		if (!user) return null;
		return { shadow: !!user.shadow };
	}

	
	async setUserStatus(userId, status) {
		const user = this.users.get(userId);
		if (!user) return null;
		if (status.shadow !== undefined) user.shadow = !!status.shadow;
		return { shadow: !!user.shadow };
	}

	async beginAccountOperation(userId, operation) {
		assertOrdinaryUserId(userId);
		if (!['deleting'].includes(operation)) throw new Error('Invalid account operation');
		const user = this.users.get(Number(userId));
		if (!user || user.auth_provider === 'nyaitter' || user.account_operation) return null;
		user.account_operation = operation;
		return user;
	}

	async finishAccountOperation(userId, operation) {
		const user = this.users.get(Number(userId));
		if (!user || user.account_operation !== operation) return null;
		user.account_operation = null;
		return user;
	}

	async updateUserLastActiveAt(userId) {
		const user = this.users.get(Number(userId));
		if (!user) return false;
		user.last_active_at = new Date().toISOString();
		return true;
	}

	async findIdleAccountCandidates({ inactiveBefore, noEngagementBefore, batchSize = 20 } = {}) {
		const inactiveMs = new Date(inactiveBefore).getTime();
		const engagementMs = new Date(noEngagementBefore).getTime();
		const timeOf = (value) => {
			if (value == null || value === '') return null;
			const ms = new Date(value).getTime();
			return Number.isFinite(ms) ? ms : null;
		};
		const ownedPostIdsByUser = new Map();
		for (const post of this.posts.values()) {
			const owner = Number(post.userId);
			if (!ownedPostIdsByUser.has(owner)) ownedPostIdsByUser.set(owner, new Set());
			ownedPostIdsByUser.get(owner).add(Number(post.id));
		}
		const lastWriteByUser = new Map();
		const noteWrite = (userId, value) => {
			const ms = timeOf(value);
			if (ms == null) return;
			const prev = lastWriteByUser.get(Number(userId));
			if (prev == null || ms > prev) lastWriteByUser.set(Number(userId), ms);
		};
		for (const post of this.posts.values()) noteWrite(post.userId, post.createdAt);
		for (const [key, createdAt] of this.likes) {
			const [userId] = key.split(':').map(Number);
			noteWrite(userId, createdAt);
		}
		for (const [key, createdAt] of this.stars) {
			const [userId] = key.split(':').map(Number);
			noteWrite(userId, createdAt);
		}
		for (const [key, createdAt] of this.reposts) {
			const [userId] = key.split(':').map(Number);
			noteWrite(userId, createdAt);
		}
		for (const channel of this.dmChannels.values()) {
			for (const message of channel.messages || []) {
				noteWrite(message.senderId ?? message.sender_id ?? message.userid, message.createdAt);
			}
		}
		for (const session of this.sessions.values()) noteWrite(session.userId, session.createdAt);
		const engagedSince = new Set();
		const markEngagement = (postId, value) => {
			const ms = timeOf(value);
			if (ms != null && ms >= engagementMs) engagedSince.add(Number(postId));
		};
		for (const [key, createdAt] of this.likes) {
			const [, postId] = key.split(':').map(Number);
			markEngagement(postId, createdAt);
		}
		for (const [key, createdAt] of this.stars) {
			const [, postId] = key.split(':').map(Number);
			markEngagement(postId, createdAt);
		}
		for (const [key, createdAt] of this.reposts) {
			const [, postId] = key.split(':').map(Number);
			markEngagement(postId, createdAt);
		}
		for (const post of this.posts.values()) {
			const replyTo = post.replyTo ?? post.reply_to ?? null;
			if (replyTo != null) markEngagement(replyTo, post.createdAt);
		}
		const candidates = [];
		for (const user of this.users.values()) {
			if (!isOrdinaryUserId(user.id) || user.admin || (user.freeze ?? '') !== '' || user.account_operation
				|| user.auth_provider === 'nyaitter') continue;
			const lastActivity = timeOf(user.last_active_at)
				?? lastWriteByUser.get(Number(user.id)) ?? null;
			if (lastActivity == null || lastActivity >= inactiveMs) continue;
			const owned = ownedPostIdsByUser.get(Number(user.id)) || new Set();
			if ([...owned].some((postId) => engagedSince.has(postId))) continue;
			candidates.push({ id: Number(user.id), lastActivityAt: new Date(lastActivity).toISOString() });
		}
		candidates.sort((a, b) => a.lastActivityAt.localeCompare(b.lastActivityAt));
		return candidates.slice(0, batchSize);
	}

	async getAccountAttachmentKeys(userId) {
		const keys = new Set();
		for (const post of this.posts.values()) {
			if (Number(post.userId) !== Number(userId)) continue;
			for (const attachment of Array.isArray(post.attachments) ? post.attachments : []) {
				const key = attachment?.key || attachment?.id;
				if (typeof key === 'string' && key.startsWith(`attachments/${Number(userId)}/`)) keys.add(key);
			}
		}
		return [...keys];
	}

	async findDesignatedImageCustody(key) {
		const hasKey = resource => [...(designatedCustody.get(resource)?.values() || [])].includes(key);
		return {
			groups: [...this.groups.values()].filter(group => !group.deletedAt && hasKey(group)).map(group => ({
				id: group.id, ownerId: group.ownerId, visibility: group.visibility,
			})),
			groupDms: [...this.groupDms.values()].filter(hasKey).map(dm => ({
				member: dm.member,
				accepted: dm.accepted ?? dm.unread?._accepted ?? dm.member,
				authorIds: [dm.host_id],
			})),
		};
	}

	async hasDesignatedImageCustody(keys) {
		const keySet = new Set(keys);
		const holds = resource => [...(designatedCustody.get(resource)?.values() || [])].some(key => keySet.has(key));
		for (const group of this.groups.values()) {
			if (!group.deletedAt && holds(group)) return true;
		}
		for (const dm of this.groupDms.values()) {
			if (holds(dm)) return true;
		}
		return false;
	}

	async findAttachmentReferences(storageKey, { includePosts = true, includeDms = true, includeGroups = false } = {}) {
		const key = String(storageKey || '');
		if (!key) return { posts: [], groupDms: [], groups: [] };
		const posts = [];
		for (const post of includePosts ? this.posts.values() : []) {
			if (!Array.isArray(post?.attachments)) continue;
			if (!post.attachments.some((attachment) => attachment
				&& (attachment.key === key || attachment.id === key))) continue;
			posts.push(post);
			if (posts.length >= 10) break;
		}
		const groupDms = [];
		for (const dm of includeDms ? this.groupDms.values() : []) {
			const messages = Array.isArray(dm?.post) ? dm.post : [];
			const hits = messages.filter((message) => Array.isArray(message?.attachments)
				&& message.attachments.some((attachment) => attachment
					&& (attachment.key === key || attachment.id === key)));
			if (!hits.length) continue;
			groupDms.push({
				id: dm.id,
				member: (dm.member || []).map(Number),
				accepted: Array.isArray(dm.accepted)
					? dm.accepted.map(Number)
					: (Array.isArray(dm.unread?._accepted)
						? dm.unread._accepted.map(Number)
						: (dm.member || []).map(Number)),
				authorIds: [...new Set(hits
					.filter((message) => !message.deleted && !message.deleted_at && message.userid != null)
					.map((message) => Number(message.userid)))],
			});
			if (groupDms.length >= 10) break;
		}
		const groups = [];
		for (const group of includeGroups ? this.groups.values() : []) {
			if (group.iconData !== key && group.headerImage !== key) continue;
			groups.push({ id: group.id, ownerId: group.ownerId, visibility: group.visibility, deletedAt: group.deletedAt });
			if (groups.length >= 10) break;
		}
		return { posts, groupDms, groups };
	}

	async recordAttachmentSource(storageKey, source = {}) {
		const key = String(storageKey || '');
		const userId = Number(source.userId);
		if (!key || !Number.isSafeInteger(userId) || userId <= 0) return false;
		const kind = ['nyaitter', 'bot', 'app'].includes(source.kind) ? source.kind : 'nyaitter';
		const previous = this.attachmentSources.get(key);
		const now = new Date().toISOString();
		this.attachmentSources.set(key, {
			storageKey: key,
			userId,
			kind,
			sourceId: kind === 'nyaitter' || source.sourceId == null ? null : String(source.sourceId).slice(0, 200),
			sourceName: source.sourceName == null ? null : String(source.sourceName).slice(0, 200),
			createdAt: previous?.createdAt || now,
			updatedAt: now,
		});
		return true;
	}

	async getAttachmentSources(storageKeys) {
		const result = {};
		for (const key of Array.isArray(storageKeys) ? storageKeys : []) {
			const record = this.attachmentSources.get(key);
			if (!record) continue;
			result[key] = { kind: record.kind, sourceId: record.sourceId, sourceName: record.sourceName };
		}
		return result;
	}

	async deleteAttachmentSources(storageKeys) {
		let removed = 0;
		for (const key of Array.isArray(storageKeys) ? storageKeys : []) {
			if (this.attachmentSources.delete(key)) removed += 1;
		}
		return removed;
	}

	async findAttachmentUsageBatch(storageKeys, { profileUserIds = [] } = {}) {
		const keys = [...new Set((Array.isArray(storageKeys) ? storageKeys : [])
			.filter((key) => typeof key === 'string' && key))].slice(0, 1000);
		const result = {};
		if (keys.length === 0) return result;
		for (const key of keys) {
			result[key] = { posts: [], groupDms: [], groupDmIcons: [], groups: [], profiles: [], spaces: [], hubEmojiSets: [] };
		}
		const keySet = new Set(keys);
		const pushEntry = (key, field, value, dedupeId = null, cap = 10) => {
			const bucket = result[key]?.[field];
			if (!bucket || bucket.length >= cap) return;
			if (dedupeId != null && bucket.some((entry) => String(entry.id) === String(dedupeId))) return;
			bucket.push(value);
		};
		const attachmentKeysOf = (attachments) => {
			if (!Array.isArray(attachments)) return [];
			const out = [];
			for (const attachment of attachments) {
				if (!attachment) continue;
				if (typeof attachment.key === 'string') out.push(attachment.key);
				if (typeof attachment.id === 'string') out.push(attachment.id);
			}
			return out;
		};

		for (const post of this.posts.values()) {
			for (const key of new Set(attachmentKeysOf(post?.attachments))) {
				if (keySet.has(key)) pushEntry(key, 'posts', post, post.id);
			}
		}

		const dmReference = (dm, hits) => {
			const messages = Array.isArray(dm?.post) ? dm.post : [];
			const matched = hits || messages.filter((message) => Array.isArray(message?.attachments)
				&& message.attachments.some((attachment) => attachment
					&& (keySet.has(attachment.key) || keySet.has(attachment.id))));
			return {
				id: dm.id,
				member: (dm.member || []).map(Number),
				accepted: Array.isArray(dm.accepted)
					? dm.accepted.map(Number)
					: (Array.isArray(dm.unread?._accepted)
						? dm.unread._accepted.map(Number)
						: (dm.member || []).map(Number)),
				authorIds: [...new Set((hits || matched)
					.filter((message) => !message.deleted && !message.deleted_at && message.userid != null)
					.map((message) => Number(message.userid)))],
			};
		};
		for (const dm of this.groupDms.values()) {
			const messages = Array.isArray(dm?.post) ? dm.post : [];
			const keysByDm = new Set();
			const matchedMessages = [];
			for (const message of messages) {
				const matchedKeys = attachmentKeysOf(message?.attachments).filter((key) => keySet.has(key));
				if (matchedKeys.length === 0) continue;
				matchedMessages.push(message);
				for (const key of matchedKeys) keysByDm.add(key);
			}
			if (keysByDm.size > 0) {
				const dmRef = dmReference(dm, matchedMessages);
				for (const key of keysByDm) pushEntry(key, 'groupDms', dmRef, dmRef.id);
			}
			const icon = dm.icon_data ?? dm.iconData ?? null;
			if (icon && keySet.has(icon)) pushEntry(icon, 'groupDmIcons', dmReference(dm), dm.id);
		}

		for (const group of this.groups.values()) {
			const info = {
				id: group.id,
				ownerId: group.ownerId,
				name: group.name || '',
				visibility: group.visibility,
				deletedAt: group.deletedAt ?? group.deleted_at ?? null,
			};
			for (const key of new Set([group.iconData ?? group.icon_data, group.headerImage ?? group.header_image])) {
				if (key && keySet.has(key)) pushEntry(key, 'groups', info, group.id);
			}
		}

		const profileIds = new Set((Array.isArray(profileUserIds) ? profileUserIds : [])
			.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0));
		if (profileIds.size > 0) {
			for (const user of this.users.values()) {
				if (!profileIds.has(Number(user.id))) continue;
				for (const [kind, key] of [['avatar', user.icon_data ?? user.iconData], ['header', user.header_image ?? user.headerImage]]) {
					if (key && keySet.has(key)) pushEntry(key, 'profiles', { id: Number(user.id), name: user.name || '', kind }, user.id);
				}
			}
		}

		for (const space of this.spaces.values()) {
			const info = {
				id: space.id,
				ownerId: space.ownerId ?? space.owner_id,
				name: space.name || '',
				visibility: space.visibility,
			};
			for (const key of new Set([space.iconData ?? space.icon_data, space.headerImage ?? space.header_image])) {
				if (key && keySet.has(key)) pushEntry(key, 'spaces', info, space.id);
			}
		}

		for (const set of this.hubEmojiSets || []) {
			const emojis = Array.isArray(set?.emojis) ? set.emojis : (Array.isArray(set?.data?.emojis) ? set.data.emojis : []);
			for (const emoji of emojis) {
				const key = typeof emoji?.key === 'string' ? emoji.key : null;
				if (key && keySet.has(key)) pushEntry(key, 'hubEmojiSets', { id: set.id, ownerId: set.ownerId ?? set.owner_id }, set.id);
			}
		}

		return result;
	}

	async deleteAccount(userId) {
		assertOrdinaryUserId(userId);
		const normalizedUserId = Number(userId);
		const user = this.users.get(normalizedUserId);
		if (!user || user.account_operation !== 'deleting') return false;
		this.collections.deleteUser(normalizedUserId);
		const draftFiles = [];
		for (const [key, draft] of this.postDrafts) {
			if (draft.postingUserId === normalizedUserId) draftFiles.push(...draftAttachmentKeys(draft.record.state));
			if (draft.viewerId === normalizedUserId || draft.postingUserId === normalizedUserId) this.postDrafts.delete(key);
		}

		const detachedDmMessages = [];
		const ownedPostIds = new Set([...this.posts.values()]
			.filter((post) => Number(post.userId) === normalizedUserId)
			.map((post) => Number(post.id)));
		for (const [postId, record] of this.postAgeEstimates) {
			if (Number(record.user_id) === normalizedUserId || ownedPostIds.has(Number(postId))) {
				this.postAgeEstimates.delete(postId);
			}
		}
		for (const post of this.posts.values()) {
			if (ownedPostIds.has(Number(post.id))) continue;
			if (ownedPostIds.has(Number(post.repostTo))) post.repostTo = null;
		}
		for (const postId of ownedPostIds) await this.adminDeletePost(postId);

		for (const [channelId, channel] of this.dmChannels.entries()) {
			const participants = (channel.participants || []).map(Number).filter((id) => id !== normalizedUserId);
			if (participants.length < 2) {
				this.dmChannels.delete(channelId);
				continue;
			}
			channel.participants = participants;
			channel.messages = (channel.messages || []).filter((message) => Number(message.senderId ?? message.userid) !== normalizedUserId);
		}
		for (const [dmId, dm] of this.groupDms.entries()) {
			if (!(dm.member || []).map(Number).includes(normalizedUserId)) continue;
			this._removeGroupDmMemberIndexes(dm);
			dm.member = dm.member.map(Number).filter((id) => id !== normalizedUserId);
			if (Array.isArray(dm.accepted)) dm.accepted = dm.accepted.filter((id) => Number(id) !== normalizedUserId);
			if (Array.isArray(dm.unread?._accepted)) dm.unread._accepted = dm.unread._accepted.filter((id) => Number(id) !== normalizedUserId);
			dm.state_version = (dm.state_version ?? 0) + 1;
			for (const msg of dm.post || []) {
				if (msg?.type === 'user' && (!dm.member.length || Number(msg.userid) === normalizedUserId)) detachedDmMessages.push(msg);
			}
			dm.post = (dm.post || []).filter((message) => Number(message?.userid) !== normalizedUserId);
			delete dm.unread?.[String(normalizedUserId)];
			if (dm.member.length === 0) this.groupDms.delete(dmId);
			else {
				if (Number(dm.host_id) === normalizedUserId) {
					dm.host_id = dm.member[0];
					updateDmCustody(dm, normalizedUserId, dm.icon_data);
				}
				this._addGroupDmMemberIndexes(dm);
			}
		}
		for (const key of this.groupDmSendRequests.keys()) {
			const [dmId, senderId] = JSON.parse(key);
			if (senderId === normalizedUserId || !this.groupDms.has(Number(dmId))) this.groupDmSendRequests.delete(key);
		}

		this.followerDailyChanges.delete(normalizedUserId);
		for (const key of [...this.follows.keys()]) {
			const [follower, following] = key.split(':').map(Number);
			if (follower === normalizedUserId || following === normalizedUserId) {
				this.follows.delete(key);
				this._updateFollowIndexes(follower, following, false);
				if (following !== normalizedUserId) this._recordFollowerChange(following, -1);
			}
		}
		this.followingIdsByUser.delete(normalizedUserId);
		this.followerIdsByUser.delete(normalizedUserId);
		this.userMutes.delete(normalizedUserId);
		for (const mutedIds of this.userMutes.values()) mutedIds.delete(normalizedUserId);
		for (const candidate of this.users.values()) {
			candidate.block = normalizeBlockList((candidate.block || []).filter((id) => Number(id) !== normalizedUserId), candidate.id);
		}
		for (const notifications of this.notifications.values()) {
			for (const notification of notifications) {
				if (Number(notification.fromUserId) === normalizedUserId) notification.fromUserId = null;
			}
		}
		this.notifications.delete(normalizedUserId);
		this.rewardTenureNotifications.delete(normalizedUserId);
		for (const [id, notification] of this.notificationsById.entries()) {
			if (Number(notification.userId) === normalizedUserId) this.notificationsById.delete(id);
		}
		this.unreadNotificationCounts.delete(normalizedUserId);
		this.sessions.forEach((session, token) => { if (Number(session.userId) === normalizedUserId) this.sessions.delete(token); });
		this.trustedLoginIps.forEach((record, key) => { if (Number(record.userId) === normalizedUserId) this.trustedLoginIps.delete(key); });
		this.loginApprovals.forEach((approval, id) => { if (Number(approval.userId) === normalizedUserId) this.loginApprovals.delete(id); });
		this.accountRecoveryRequests.forEach((request, id) => { if (Number(request.userId) === normalizedUserId) this.accountRecoveryRequests.delete(id); });
		this.blockedLoginIps.forEach((record, key) => { if (Number(record.userId) === normalizedUserId) this.blockedLoginIps.delete(key); });
		this.botTokens.forEach((token, id) => { if (Number(token.userId) === normalizedUserId) this.botTokens.delete(id); });
		this.pushSubscriptions.delete(normalizedUserId);
		this.dmE2EKeys.delete(normalizedUserId);
		for (const key of [...this.dmE2ESessionState.keys()]) if (key.startsWith(`${normalizedUserId}:`)) this.dmE2ESessionState.delete(key);
		for (const [key, record] of [...this.dmConversationKeys.entries()]) if (record.user_id === normalizedUserId) this.dmConversationKeys.delete(key);
		this.likedPostIdsByUser.delete(normalizedUserId);
		this.starredPostIdsByUser.delete(normalizedUserId);
		this.postFeedbackByUser.delete(normalizedUserId);
		this.userKeywordAffinityByUser.delete(normalizedUserId);
		this.userGenreAffinityByUser.delete(normalizedUserId);
		for (const key of [...this.likes.keys()]) if (key.startsWith(`${normalizedUserId}:`)) this.likes.delete(key);
		for (const key of [...this.stars.keys()]) if (key.startsWith(`${normalizedUserId}:`)) this.stars.delete(key);
		for (const key of [...this.reposts.keys()]) if (key.startsWith(`${normalizedUserId}:`)) this.reposts.delete(key);
		this._rebuildRepostIndexes();
		for (const key of [...this.pinnedPosts.keys()]) if (key.startsWith(`${normalizedUserId}:`)) this.pinnedPosts.delete(key);
		this.moderationReports.forEach((report, id) => {
			if (Number(report.reporterUserId) === normalizedUserId) this.moderationReports.delete(id);
			else if (Number(report.assignedAdminId) === normalizedUserId) report.assignedAdminId = null;
		});
		this.logs = this.logs.filter((entry) => Number(entry.nyaitter_id) !== normalizedUserId);
		if (user.scid) this.scidToId.delete(user.scid);
		if (user.handle_id) this.handleToId.delete(String(user.handle_id).toLowerCase());
		if (user.nyaitter_address) this.nyaitterAddressToId.delete(user.nyaitter_address);
		this.users.delete(normalizedUserId);
		this.retiredUserIds.add(normalizedUserId);
		await this.attachmentCleanup.release(detachedDmMessages);
		await this.attachmentCleanup.release([{ userId: normalizedUserId, attachments: [...new Set(draftFiles)].map(key => ({ key })) }]);
		return true;
	}

	async addLog(entry) {
		this.logs.push({
			scratch_id: entry.scratch_id || '',
			nyaitter_id: entry.nyaitter_id || null,
			masked_ip_uuid: entry.masked_ip_uuid || '',
			log_time: new Date(),
		});
	}

	async getLogs(limit = 20, offset = 0) {
		const sorted = this.logs
			.slice()
			.sort((a, b) => new Date(b.log_time) - new Date(a.log_time));
		return sorted.slice(offset, offset + limit);
	}

	async getUserPostSubscribers(authorUserId, { modes = null } = {}) {
		const targetIdStr = String(authorUserId);
		const wantedModes = Array.isArray(modes) && modes.length > 0
			? new Set(modes.filter((mode) => ['important', 'media', 'all'].includes(mode)))
			: new Set(['important', 'media', 'all']);
		const subscribers = [];
		for (const user of this.users.values()) {
			const userNotifications = user.settings?.user_notifications;
			if (userNotifications && typeof userNotifications === 'object') {
				const mode = userNotifications[targetIdStr];
				if (mode && wantedModes.has(mode)) {
					subscribers.push({ userId: Number(user.id), mode });
				}
			}
		}
		return subscribers;
	}

	// ==================== Polls ====================

	_formatPoll(poll, voteRows = [], currentUserId = null) {
		if (!poll) return null;
		const parsedUserId = currentUserId != null ? String(currentUserId).trim() : null;
		const validUserId = parsedUserId && /^\d+$/.test(parsedUserId) ? parsedUserId : null;
		const rawOptions = Array.isArray(poll.options) ? poll.options : [];

		const voteCounts = new Map();
		const otherVotes = [];
		const myVotes = [];
		let myOtherText = null;
		const uniqueVoters = new Set();

		for (const vote of voteRows) {
			const vUserId = String(vote.user_id);
			uniqueVoters.add(vUserId);
			const optId = Number(vote.option_id);
			voteCounts.set(optId, (voteCounts.get(optId) || 0) + 1);

			if (optId === -1 && vote.other_text) {
				otherVotes.push({
					text: String(vote.other_text),
				});
			}

			if (validUserId && vUserId === validUserId) {
				myVotes.push(optId);
				if (optId === -1 && vote.other_text) {
					myOtherText = String(vote.other_text);
				}
			}
		}

		const isExpired = Boolean(poll.expires_at && new Date(poll.expires_at) <= new Date()) || Boolean(poll.closed);
		const hasVoted = myVotes.length > 0;
		const showResultsBeforeVoting = Boolean(poll.show_results_before_voting);
		// 投票前に結果を出さない投票は、集計値も出さない。
		const revealResults = isExpired || hasVoted || showResultsBeforeVoting;
		const totalVotesCount = revealResults ? voteRows.length : 0;
		const totalVotersCount = revealResults ? uniqueVoters.size : 0;

		const options = rawOptions.map((opt) => {
			const id = Number(opt.id);
			const count = revealResults ? (voteCounts.get(id) || 0) : 0;
			return {
				id,
				text: String(opt.text || ''),
				votes_count: count,
				percentage: totalVotesCount > 0 ? Math.round((count / totalVotesCount) * 100) : 0,
			};
		});

		const otherCount = revealResults ? (voteCounts.get(-1) || 0) : 0;

		return {
			id: String(poll.id),
			post_id: String(poll.post_id),
			user_id: String(poll.user_id),
			title: String(poll.title || ''),
			options,
			allow_multiple: Boolean(poll.allow_multiple),
			allow_other: Boolean(poll.allow_other),
			show_results_before_voting: showResultsBeforeVoting,
			other_count: otherCount,
			other_percentage: totalVotesCount > 0 ? Math.round((otherCount / totalVotesCount) * 100) : 0,
			other_votes: revealResults ? otherVotes : [],
			total_votes: totalVotesCount,
			total_voters: totalVotersCount,
			my_votes: myVotes,
			my_other_text: myOtherText,
			has_voted: hasVoted,
			expires_at: poll.expires_at || null,
			is_expired: isExpired,
			closed: Boolean(poll.closed),
			created_at: poll.created_at,
		};
	}

	async createPoll({
		id = null,
		postId,
		userId,
		title,
		options,
		allowMultiple = false,
		allowOther = false,
		showResultsBeforeVoting = true,
		expiresAt = null,
	}) {
		// 選択肢IDは保存時に連番へそろえる。指定値の重複や「その他」との衝突を残さない。
		const normOptions = Array.isArray(options)
			? options
				.map((opt) => String(opt && typeof opt === 'object' ? (opt.text ?? '') : opt).trim())
				.filter((text) => text.length > 0)
				.map((text, idx) => ({ id: idx + 1, text }))
			: [];

		if (normOptions.length < 2) {
			throw new Error('投票には最低2つの選択肢が必要です');
		}

		const pollId = id != null
			? (Number(id) || String(id).trim())
			: crypto.randomInt(100000000000, 999999999999);
		const pId = Number(postId) || String(postId).trim();
		const uId = Number(userId) || String(userId).trim();
		const poll = {
			id: pollId,
			post_id: pId,
			user_id: uId,
			title: String(title || '').trim() || '投票',
			options: normOptions,
			allow_multiple: Boolean(allowMultiple),
			allow_other: Boolean(allowOther),
			show_results_before_voting: Boolean(showResultsBeforeVoting),
			expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
			closed: false,
			closed_notified: false,
			created_at: new Date().toISOString(),
		};

		this.polls.set(pollId, poll);
		this.polls.set(String(pollId), poll);
		this.pollVoteIdsByPoll.set(pollId, new Set());
		this.pollVoteIdsByPoll.set(String(pollId), new Set());

		return this._formatPoll(poll, [], uId);
	}

	async getPollPostId(pollId) {
		const pId = pollId != null ? String(pollId).trim() : '';
		const poll = this.polls.get(pId) ?? this.polls.get(Number(pId));
		return poll?.post_id == null ? null : String(poll.post_id);
	}

	async getPollById(pollId, currentUserId = null) {
		const pId = pollId != null ? String(pollId).trim() : '';
		const poll = this.polls.get(pId) ?? this.polls.get(Number(pId));
		if (!poll) return null;

		const voteIds = this.pollVoteIdsByPoll.get(pId) ?? this.pollVoteIdsByPoll.get(Number(pId)) ?? new Set();
		const voteRows = Array.from(voteIds).map((id) => this.pollVotes.get(id)).filter(Boolean);

		return this._formatPoll(poll, voteRows, currentUserId);
	}

	async getPollsByIds(pollIds, currentUserId = null) {
		const map = new Map();
		for (const id of pollIds || []) {
			const formatted = await this.getPollById(id, currentUserId);
			if (formatted) map.set(String(id).trim(), formatted);
		}
		return map;
	}

	async votePoll({ pollId, userId, optionIds = [], otherText = null }) {
		const pId = pollId != null ? String(pollId).trim() : '';
		const uId = userId != null ? String(userId).trim() : '';
		const poll = this.polls.get(pId) ?? this.polls.get(Number(pId));
		if (!poll) throw Object.assign(new Error('投票が見つかりません'), { statusCode: 400 });

		const isExpired = Boolean(poll.expires_at && new Date(poll.expires_at) <= new Date()) || Boolean(poll.closed);
		if (isExpired) throw Object.assign(new Error('この投票は既に終了しています'), { statusCode: 400 });

		const rawOptions = Array.isArray(poll.options) ? poll.options : [];
		const validOptionIds = new Set(rawOptions.map((o) => Number(o.id)));
		if (poll.allow_other) validOptionIds.add(-1);

		let targetOptionIds = [...new Set((optionIds || []).map(Number).filter((id) => validOptionIds.has(id)))];
		const isOtherSelected = targetOptionIds.includes(-1);
		const sanitizedOtherText = isOtherSelected && typeof otherText === 'string' ? otherText.trim().slice(0, 200) : null;

		if (targetOptionIds.length === 0) {
			throw Object.assign(new Error('選択肢を1つ以上選択してください'), { statusCode: 400 });
		}

		if (!poll.allow_multiple && targetOptionIds.length > 1) {
			targetOptionIds = [targetOptionIds[0]];
		}

		// 既存の投票を削除
		const voteIds = this.pollVoteIdsByPoll.get(String(poll.id)) ?? this.pollVoteIdsByPoll.get(Number(poll.id)) ?? new Set();
		for (const vId of Array.from(voteIds)) {
			const v = this.pollVotes.get(vId);
			if (v && String(v.user_id) === String(uId)) {
				voteIds.delete(vId);
				// 同じ投票行は数値キーと文字列キーの両方で入っている。
				this.pollVotes.delete(vId);
				this.pollVotes.delete(String(vId));
				const numericVoteId = Number(vId);
				if (Number.isSafeInteger(numericVoteId)) this.pollVotes.delete(numericVoteId);
			}
		}

		// 新規投票を挿入
		for (const optId of targetOptionIds) {
			const newVoteId = crypto.randomInt(100000000000, 999999999999);
			const vote = {
				id: newVoteId,
				poll_id: pId,
				user_id: uId,
				option_id: optId,
				other_text: optId === -1 ? sanitizedOtherText : null,
				created_at: new Date().toISOString(),
			};
			this.pollVotes.set(newVoteId, vote);
			this.pollVotes.set(String(newVoteId), vote);
			voteIds.add(newVoteId);
		}

		const voteRows = Array.from(voteIds).map((id) => this.pollVotes.get(id)).filter(Boolean);
		return this._formatPoll(poll, voteRows, uId);
	}

	async getExpiredUnnotifiedPolls() {
		const now = new Date();
		const result = [];
		for (const poll of this.polls.values()) {
			if (poll.expires_at && new Date(poll.expires_at) <= now && !poll.closed_notified) {
				result.push(poll);
			}
		}
		return result;
	}

	async markPollClosedNotified(pollId) {
		const poll = this.polls.get(Number(pollId));
		if (poll) {
			poll.closed = true;
			poll.closed_notified = true;
		}
	}

	async getPollVoters(pollId, { limit = 500, offset = 0 } = {}) {
		const pId = Number(pollId);
		const voteIds = this.pollVoteIdsByPoll.get(pId) || new Set();
		const voters = new Set();
		for (const vId of voteIds) {
			const v = this.pollVotes.get(vId);
			if (v) voters.add(Number(v.user_id));
		}
		const safeLimit = Math.max(1, Math.min(Math.trunc(Number(limit)) || 500, 1000));
		const safeOffset = Math.max(0, Math.trunc(Number(offset)) || 0);
		return Array.from(voters).sort((a, b) => a - b).slice(safeOffset, safeOffset + safeLimit);
	}
	// ==================== Community Notes ====================

	// 理由タグ定義は migration の seed を唯一の情報源とする。
	_loadNoteReasonTagDefs() {
		const defs = new Map();
		try {
			const fs = require('fs');
			const path = require('path');
			const migrationPath = path.join(__dirname, '../../migrations/034_community_notes_phase1.sql');
			const sql = fs.readFileSync(migrationPath, 'utf8');
			const start = sql.search(/INSERT\s+INTO\s+note_reason_tag_defs/i);
			if (start === -1) return defs;
			const end = sql.indexOf(';', start);
			const insertSql = end === -1 ? sql.slice(start) : sql.slice(start, end);
			const rowPattern = /\(\s*'((?:[^']|'')*)'\s*,\s*'((?:[^']|'')*)'\s*,\s*'((?:[^']|'')*)'\s*,\s*'((?:[^']|'')*)'\s*,\s*(\d+)\s*,\s*(TRUE|FALSE|1|0)\s*\)/gi;
			let match;
			while ((match = rowPattern.exec(insertSql)) !== null) {
				const code = match[1].replace(/''/g, "'");
				defs.set(code, {
					code,
					side: match[2].replace(/''/g, "'"),
					label: match[3].replace(/''/g, "'"),
					description: match[4].replace(/''/g, "'"),
					sortOrder: Number(match[5]) || 0,
					enabled: ['true', '1'].includes(match[6].toLowerCase()),
				});
			}
		} catch (_) {
			// 定義が読めない場合は空のままにする (評価理由は保存されない)。
		}
		return defs;
	}

	async listNoteReasonTagDefs({ side } = {}) {
		let defs = [...this.noteReasonTagDefs.values()].filter((d) => d.enabled !== false);
		if (side) defs = defs.filter((d) => d.side === String(side));
		defs.sort((a, b) => (a.sortOrder - b.sortOrder) || a.code.localeCompare(b.code));
		return defs.map((d) => ({
			code: d.code,
			side: d.side,
			label: d.label,
			description: d.description ?? null,
			sortOrder: Number(d.sortOrder) || 0,
		}));
	}

	async saveNoteRatingReasons({ noteId, userId, codes = [] } = {}) {
		const nId = Number(noteId);
		const uId = Number(userId);
		const unique = [...new Set((Array.isArray(codes) ? codes : []).map((c) => String(c || '').trim()).filter(Boolean))];
		const prefix = `${nId}:${uId}:`;
		for (const key of [...this.noteRatingReasons.keys()]) {
			if (String(key).startsWith(prefix)) this.noteRatingReasons.delete(key);
		}
		const createdAt = new Date();
		for (const code of unique) {
			this.noteRatingReasons.set(`${prefix}${code}`, { noteId: nId, userId: uId, code, createdAt });
		}
		return unique;
	}

	_normalizeCommunityNoteSources(sources) {
		if (!Array.isArray(sources)) throw new Error('sources must be an array');
		const out = [];
		const seen = new Set();
		for (const src of sources) {
			const url = String(src?.url || src || '').trim();
			const title = src?.title != null ? String(src.title).trim() : '';
			if (!url) continue;
			let parsed;
			try { parsed = new URL(url); } catch (_) { continue; }
			if (parsed.protocol !== 'https:') throw new Error('source URL must use https');
			if (seen.has(url)) continue;
			seen.add(url);
			out.push({ url, title });
		}
		return out;
	}

	_getNoteRatingSummary(noteId, currentUserId = null) {
		let helpfulCount = 0; let total = 0; let myRating = null;
		for (const uid of this.noteRatingUsersByNote.get(Number(noteId)) || []) {
			const r=this.noteRatings.get(`${Number(noteId)}:${uid}`);if (!r) continue;
			total++;
			if (r.helpful) helpfulCount++;
			if (currentUserId != null && Number(r.userId) === Number(currentUserId)) myRating = Boolean(r.helpful);
		}
		return { helpfulCount, totalRatingCount: total, myRating };
	}

	_reasonTagsForNote(noteId) {
		return this.communityNotes.get(Number(noteId))?.reasonTags || [];
	}

	_formatNote(note, summary, requestedUserId = null) {
		if (!note) return null;
		return {
			id: Number(note.id),
			postId: Number(note.postId),
			distributionKey: note.distributionKey || `${note.postId}:${note.userId}`,
			userId: Number(note.userId),
			content: String(note.content || ''),
			sources: Array.isArray(note.sources) ? note.sources : [],
			status: String(note.status || 'limited'),
			stage: Number(note.stage ?? note.tier ?? 1) || 1,
			publishedAt: note.publishedAt instanceof Date ? note.publishedAt.toISOString() : (note.publishedAt ?? note.published_at ?? null),
			createdAt: note.createdAt instanceof Date ? note.createdAt.toISOString() : (note.createdAt || null),
			updatedAt: note.updatedAt instanceof Date ? note.updatedAt.toISOString() : (note.updatedAt || null),
			helpfulCount: Number(summary?.helpfulCount || 0),
			totalRatingCount: Number(summary?.totalRatingCount || 0),
			myRating: summary?.myRating ?? null,
			reasons: this._reasonTagsForNote(note.id),
		};
	}

	async createNote({ postId, userId, content, sources = [], reasons = [], status = 'limited', dailyLimit = null, postLimit = 20 } = {}) {
		if (dailyLimit !== null && (!Number.isInteger(dailyLimit) || dailyLimit < 1)) throw new Error('Invalid note daily limit');
		this.noteCreationClaims ||= new Map();
		const claimKey = `${Number(postId)}:${Number(userId)}`;
		const today = new Date().toISOString().slice(0,10);
		if (this.noteCreationClaims.has(claimKey)) throw Object.assign(new Error('同じ投稿には一度だけノートを作成できます'),{code:'NOTE_ALREADY_EXISTS',statusCode:409});
		if (dailyLimit !== null && (this.noteCreationDaysByUser.get(Number(userId))?.get(today) || 0)>=dailyLimit) throw Object.assign(new Error('本日のノート作成上限に達しました'),{code:'NOTE_DAILY_LIMIT',statusCode:429});
		if ((this.noteIdsByPost.get(Number(postId))?.size || 0)>=postLimit) throw Object.assign(new Error('この投稿のノート上限に達しました'),{code:'NOTE_POST_LIMIT',statusCode:429});
		this.noteCreationClaims.set(claimKey,{userId:Number(userId),day:today});
		if (!this.noteCreationDaysByUser.has(Number(userId))) this.noteCreationDaysByUser.set(Number(userId),new Map());
		const days=this.noteCreationDaysByUser.get(Number(userId));days.set(today,(days.get(today)||0)+1);
		const normSources = this._normalizeCommunityNoteSources(sources);
		const id = this.nextCommunityNoteId++;
		const note = {
			id,
			postId: Number(postId),
			userId: Number(userId),
			distributionKey: `${Number(postId)}:${Number(userId)}`,
			reasonTags: [],
			content: String(content || ''),
			sources: normSources,
			status: String(status || 'limited'),
			stage: 1,
			ratingVersion: 0,
			publishedAt: null,
			createdAt: new Date(),
			updatedAt: new Date(),
		};
		this.communityNotes.set(id, note);
		if (!this.noteIdsByPost.has(Number(postId))) this.noteIdsByPost.set(Number(postId),new Set());
		this.noteIdsByPost.get(Number(postId)).add(id);
		if (Array.isArray(reasons)) {
			for (const r of reasons) {
				const side = String(r?.side || '').trim();
				const code = String(r?.code || r || '').trim();
				if (!side || !code) continue;
				const key = `${id}:${side}:${code}`;
				this.noteReasonTags.set(key, { noteId: id, side, code });
				note.reasonTags.push({side,code});
			}
		}
		const summary = this._getNoteRatingSummary(id, userId);
		return this._formatNote(note, summary, userId);
	}

	async getNote(noteId, currentUserId = null) {
		const nId = Number(noteId);
		const note = this.communityNotes.get(nId);
		if (!note) return null;
		const summary = this._getNoteRatingSummary(nId, currentUserId);
		return this._formatNote(note, summary, currentUserId);
	}

	async listNotesByPost(postId, currentUserId = null, { limit = 100, offset = 0 } = {}) {
		const pId = Number(postId);
		const notes = [...(this.noteIdsByPost.get(pId) || [])].map(id=>this.communityNotes.get(id)).filter(Boolean);
		notes.sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));
		const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		return notes.slice(safeOffset, safeOffset + safeLimit).map(n => {
			const summary = this._getNoteRatingSummary(n.id, currentUserId);
			return this._formatNote(n, summary, currentUserId);
		});
	}

	async listNotesByPostIds(postIds, currentUserId = null) {
		const byPost = new Map();
		const ids = [...new Set((postIds || []).map((id) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
		for (const postId of ids) {
			const notes = await this.listNotesByPost(postId, currentUserId);
			if (notes.length > 0) byPost.set(postId, notes);
		}
		return byPost;
	}

	async countNotesByUserSince(userId, since) {
		const uId = Number(userId);
		const cutoff = new Date(since);
		let cnt = 0;
		for (const n of this.communityNotes.values()) {
			if (Number(n.userId) !== uId) continue;
			if (new Date(n.createdAt) >= cutoff) cnt++;
		}
		return cnt;
	}

	async rateNote({ noteId, userId, helpful, weight = 1, maxRatings = 200, relationManifest = null, expectedRatingVersion = null } = {}) {
		const nId = Number(noteId);
		const uId = Number(userId);
		const key = `${nId}:${uId}`;
		const existing = this.noteRatings.get(key);
		const receipts=this.noteVoteAdmissions?.get(key) || [];
		const latestReceipt=[...receipts].sort((a,b)=>b.revision-a.revision)[0];
		const reacceptLegacy=Boolean(existing&&expectedRatingVersion!==null&&latestReceipt&&(latestReceipt.legacy||latestReceipt.authorized!==true));
		const note = this.communityNotes.get(nId);
		if (!note) throw new Error('Note not found');
		if (expectedRatingVersion !== null && (note.ratingVersion || 0) !== expectedRatingVersion) { const error=new Error('投票状態が同時に変更されました');error.code='NOTE_VOTE_CONFLICT';throw error; }
		if (expectedRatingVersion !== null) {
			const post=this.posts.get(Number(note.postId));
			const covered=new Set(relationManifest?.coveredUserIds || []);
			if (relationManifest?.basis!=='admission-evidence'||relationManifest.complete!==true||!relationManifest.version||!relationManifest.evidenceRef||![uId,Number(note.userId),Number(post?.userId ?? post?.user_id)].every(id=>covered.has(id))) throw new Error('関係証跡が不完全です');
		}
		if (!existing && this._getNoteRatingSummary(nId).totalRatingCount >= maxRatings) throw new Error('評価受付上限に達しました');
		if (!existing || existing.helpful !== Boolean(helpful) || reacceptLegacy) {
			const admittedAt = new Date();
			const savedWeight = existing?.weight ?? Math.min(1.5,Math.max(1,weight));
			const revision = Math.max(0,...receipts.map(receipt=>receipt.revision))+1;
			const row = { noteId: nId, userId: uId, helpful: Boolean(helpful), weight: savedWeight, revision, createdAt: existing?.createdAt ?? admittedAt, updatedAt: admittedAt };
			this.noteRatings.set(key, row);
			this.noteVoteAdmissions ||= new Map();
			receipts.push({ noteId:nId, userId:uId, revision, admittedAt:admittedAt.toISOString(), authorized:Boolean(relationManifest&&expectedRatingVersion!==null), weight:savedWeight, evidenceRef:relationManifest&&expectedRatingVersion!==null?`note:${nId}:vote:${uId}:revision:${revision}`:null, relationManifest:relationManifest == null ? null : structuredClone(relationManifest), legacy:false });
			this.noteVoteAdmissions.set(key, receipts);
			note.ratingVersion = (note.ratingVersion || 0)+1;
			if (!this.noteRatingUsersByNote.has(nId)) this.noteRatingUsersByNote.set(nId,new Set());
			this.noteRatingUsersByNote.get(nId).add(uId);
		}
		return this.getRatingsSummary(nId, uId);
	}

	async getNoteVoteEvidence(noteId) {
		const nId = Number(noteId);
		const note=this.communityNotes.get(nId);if(!note)return null;
		const admissions = [...(this.noteVoteAdmissions || new Map()).values()].flat().filter(row => row.noteId === nId);
		const ratings = [...(this.noteRatingUsersByNote.get(nId) || [])].map(uid => {
			const row=this.noteRatings.get(`${nId}:${uid}`);if(!row)return null;
			const latest=admissions.filter(item=>item.userId===Number(uid)).sort((a,b)=>b.revision-a.revision)[0];
			return {userId:Number(uid),helpful:row.helpful,weight:row.weight,revision:latest?.legacy?null:latest?.revision??null,castAt:latest?.legacy?null:latest?.admittedAt??null,createdAt:row.createdAt,updatedAt:row.updatedAt};
		}).filter(Boolean);
		return { version:note.ratingVersion||0,ratings, admissions: admissions.map(row => ({ ...row })) };
	}

	async getNoteConsensusHistories(input) {
		const {historyInput,HISTORY_NOTES_MAX,HISTORY_SCAN_MAX,HISTORY_PER_VOTER_MAX}=require('./noteConsensusHistory');
		const {noteId,postId,before,userIds}=historyInput(input.noteId,input.postId,input.before,input.userIds);
		const until=Date.parse(before), selected=new Set(userIds);
		const recent=[...this.communityNotes.values()].filter(n=>Number(n.id)<noteId)
			.sort((a,b)=>Number(b.id)-Number(a.id)).slice(0,HISTORY_SCAN_MAX)
			.filter(n=>Number(n.postId)!==postId&&Date.parse(n.createdAt)<until&&['public','rejected'].includes(n.status));
		const histories=[],counts=new Map(),candidates=new Map();let publicNotes=0;
		for(const note of recent){
			const post=this.posts.get(Number(note.postId));
			if(!post || post.groupId || post.group_id || post.scheduledAt || post.scheduled_at || post.lock) continue;
			if(hasRestrictedVisibility(post))continue;
			const postAuthor=Number(post.userId??post.user_id);
			const owner=this.users.get(postAuthor);
			if(!owner || [true,1,'true','1'].includes(owner.settings?.lock))continue;
			if(++publicNotes>HISTORY_NOTES_MAX)break;
			for(const id of [...(this.noteRatingUsersByNote.get(Number(note.id))||[])].map(Number).sort((a,b)=>a-b)){
				if(!selected.has(id) || id===Number(note.userId) || id===postAuthor || (counts.get(id)||0)>=HISTORY_PER_VOTER_MAX)continue;
				if((candidates.get(id)||0)>=HISTORY_PER_VOTER_MAX+16)continue;
				candidates.set(id,(candidates.get(id)||0)+1);
				const key=`${note.id}:${id}`, rating=this.noteRatings.get(key);
				const admissions=this.noteVoteAdmissions?.get(key)||[];
				const admission=admissions.reduce((latest,row)=>!latest||row.revision>latest.revision?row:latest,null);
				if(!rating||!admission?.authorized||admission.legacy||!admission.evidenceRef||!admission.relationManifest
					||Date.parse(admission.admittedAt)>=until||Date.parse(admission.admittedAt)!==Date.parse(rating.updatedAt))continue;
				counts.set(id,(counts.get(id)||0)+1);
				histories.push({noteId:Number(note.id),postId:Number(note.postId),noteAuthor:Number(note.userId),userId:id,helpful:Boolean(rating.helpful)});
			}
		}
		return histories;
	}

	async getRatingsSummary(noteIdOrObj, userId = null) {
		let noteId = noteIdOrObj;
		let uid = userId;
		if (noteIdOrObj && typeof noteIdOrObj === 'object') {
			noteId = noteIdOrObj.noteId ?? noteIdOrObj.id;
			uid = noteIdOrObj.userId ?? noteIdOrObj.user_id ?? uid;
		}
		const nId = Number(noteId);
		const summary = this._getNoteRatingSummary(nId, uid);
		return { helpfulCount: summary.helpfulCount, totalRatingCount: summary.totalRatingCount, myRating: summary.myRating };
	}


	async deleteNote(noteId) {
		const nId = Number(noteId);
		const note = this.communityNotes.get(nId);
		if (!note) return false;
		this.noteCreationClaims?.delete(`${Number(note.postId)}:${Number(note.userId)}`);
		this.communityNotes.delete(nId);
		this.noteIdsByPost.get(Number(note.postId))?.delete(nId);
		this.noteRatingUsersByNote.delete(nId);
		this.communityNotes.delete(String(nId));
		for (const k of [...this.noteRatings.keys()]) {
			if (Number(String(k).split(':')[0]) === nId) this.noteRatings.delete(k);
		}
		for (const k of [...this.noteReasonTags.keys()]) {
			if (Number(String(k).split(':')[0]) === nId) this.noteReasonTags.delete(k);
		}
		for (const k of [...this.noteRatingReasons.keys()]) {
			if (Number(String(k).split(':')[0]) === nId) this.noteRatingReasons.delete(k);
		}
		for (const k of [...this.noteDistributions.keys()]) {
			if (Number(String(k).split(':')[0]) === nId) this.noteDistributions.delete(k);
		}
		this.noteDistributionUsersByNote.delete(nId);
		for (const [key,row] of this.noteRatingRequests) if(row.noteId===nId)this.noteRatingRequests.delete(key);
		if (this.noteVoteAdmissions) {
			for (const k of [...this.noteVoteAdmissions.keys()]) {
				if (Number(String(k).split(':')[0]) === nId) this.noteVoteAdmissions.delete(k);
			}
		}
		return true;
	}

	// ===== Phase 2 helpers =====
	async listEngagedUsersByPost(postId) {
		const pId = Number(postId);
		const result = new Set([...(this.likedUserIdsByPost.get(pId) || []),...(this.starredUserIdsByPost.get(pId) || []),...(this.repostsByPost.get(pId) || [])]);
		for (const replyId of this.replyIdsByParent.get(pId) || []) {const reply=this.posts.get(Number(replyId));if (reply) result.add(Number(reply.userId ?? reply.user_id));}
		return [...result].filter(Number.isSafeInteger);
	}

	async listEngagedUsersByPostPage(postId,{afterUserId=0,limit=500}={}) {
		const pId=Number(postId),ids=new Set([...(this.likedUserIdsByPost.get(pId)||[]),...(this.starredUserIdsByPost.get(pId)||[]),...(this.repostsByPost.get(pId)||[])]);
		for(const replyId of this.replyIdsByParent.get(pId)||[]){const reply=this.posts.get(Number(replyId));if(reply)ids.add(Number(reply.userId??reply.user_id));}
		return [...ids].filter(Number.isSafeInteger).filter(id=>id>Number(afterUserId)).sort((a,b)=>a-b).slice(0,Math.min(500,Math.max(1,Number(limit)||500)));
	}

	async getUserFollows(userId) {
		return [...(this.followingIdsByUser.get(Number(userId)) || new Set())];
	}

	async getNoteRelevanceContext(userIds,authorId) {
		const ids=[...new Set([...userIds.map(Number),Number(authorId)])];const followingByUser=new Map(ids.map(id=>[id,[...(this.followingIdsByUser.get(id)||[])].map(Number)]));const sharedUserIds=new Set();
		const membershipsByGroup=new Map();for(const membership of this.groupMemberships.values())if(membership.status==='active'){if(!membershipsByGroup.has(String(membership.groupId)))membershipsByGroup.set(String(membership.groupId),new Set());membershipsByGroup.get(String(membership.groupId)).add(Number(membership.userId));}
		for(const members of membershipsByGroup.values())if(members.has(Number(authorId)))for(const id of userIds.map(Number))if(members.has(id))sharedUserIds.add(id);
		for(const channel of this.dmChannels.values()){const members=new Set((channel.participants||[]).map(Number));if(members.has(Number(authorId)))for(const id of userIds.map(Number))if(members.has(id))sharedUserIds.add(id);}
		for(const dm of this.groupDms.values()){const members=new Set((dm.member||[]).map(Number));if(members.has(Number(authorId)))for(const id of userIds.map(Number))if(members.has(id))sharedUserIds.add(id);}
		const authorFollows=new Set(followingByUser.get(Number(authorId))||[]),relevanceByUser=new Map();
		for(const id of userIds.map(Number)){const follows=new Set(followingByUser.get(id)||[]),union=new Set([...follows,...authorFollows]);relevanceByUser.set(id,(union.size?[...follows].filter(target=>authorFollows.has(target)).length/union.size:0)+(sharedUserIds.has(id)?0.2:0));}
		return {users:ids.map(id=>this.users.get(id)).filter(Boolean),relevanceByUser,sharedUserIds};
	}

	async listGroupDmsForUser(userId) {
		const dmIds = this.groupDmIdsByMember.get(Number(userId)) || new Set();
		return [...dmIds].map(String);
	}

	async createNoteDistribution(data = {}) {
		const noteId = Number(data.noteId ?? data.note_id);
		const userId = Number(data.userId ?? data.user_id);
		const key = `${noteId}:${userId}`;
		const row = {
			noteId,
			userId,
			tier: Number(data.tier ?? 1),
			notified: Boolean(data.notified ?? false),
			createdAt: data.createdAt ? new Date(data.createdAt) : new Date(),
		};
		this.noteDistributions.set(key, row);
		if (!this.noteDistributionUsersByNote.has(noteId)) this.noteDistributionUsersByNote.set(noteId,new Set());
		this.noteDistributionUsersByNote.get(noteId).add(userId);
		return { ...row, createdAt: row.createdAt.toISOString() };
	}

	async getNoteDistribution(noteId, userId) {
		const key = `${Number(noteId)}:${Number(userId)}`;
		const row = this.noteDistributions.get(key);
		if (!row) return null;
		return { ...row, createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt };
	}

	async getNoteDistributionStates(noteId,userIds) {
		const ids=new Set(userIds.map(Number));return (await this.listNoteDistributionsByNote(noteId)).filter(row=>ids.has(Number(row.userId)));
	}

	async listNoteDistributionsByNote(noteId) {
		const nId = Number(noteId);
		const out = [];
		for (const uid of this.noteDistributionUsersByNote.get(nId) || []) {
			const row=this.noteDistributions.get(`${nId}:${uid}`);
			if (row) out.push({ ...row, createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt });
		}
		return out;
	}

	async listNoteDistributionsByUser(userId) {
		const uId = Number(userId);
		const out = [];
		for (const row of this.noteDistributions.values()) {
			if (Number(row.userId) === uId) out.push({ ...row, createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt });
		}
		return out;
	}

	async listNoteDistributionsByUserForNotes(userId, noteIds) {
		const ids = new Set((noteIds || []).map(Number));
		return (await this.listNoteDistributionsByUser(userId)).filter((row) => ids.has(Number(row.noteId)));
	}

	async getNoteDistributionSummaryByNote(noteId) {
		const userIds = [...(this.noteDistributionUsersByNote.get(Number(noteId)) || [])].map(Number).filter(Number.isSafeInteger);
		return { count: userIds.length, userIds };
	}

	async hasUserEngagedWithPost(postId, userId) {
		return (await this.listEngagedUsersByPost(postId)).map(Number).includes(Number(userId));
	}

	async hasUserEngagedWithPosts(postIds, userId) {
		const uid = Number(userId);
		const engaged = new Set();
		for (const postId of postIds || []) {
			const pId = Number(postId);
			if (!Number.isSafeInteger(pId) || pId <= 0 || engaged.has(pId)) continue;
			const inSet = (set) => Boolean(set && (set.has(uid) || set.has(String(uid))));
			if (inSet(this.likedUserIdsByPost.get(pId)) || inSet(this.starredUserIdsByPost.get(pId))
				|| inSet(this.repostsByPost.get(pId))) {
				engaged.add(pId);
				continue;
			}
			for (const replyId of this.replyIdsByParent.get(pId) || []) {
				const reply = this.posts.get(Number(replyId));
				if (reply && Number(reply.userId ?? reply.user_id) === uid) { engaged.add(pId); break; }
			}
		}
		return engaged;
	}

	async getCommonFollowIds(userId, otherUserId) {
		return (await this.getCommonFollowData(userId, otherUserId)).commonIds;
	}

	async getCommonFollowData(userId, otherUserId) {
		const a = new Set([...(this.followingIdsByUser.get(Number(userId)) || [])].map(Number));
		const b = new Set([...(this.followingIdsByUser.get(Number(otherUserId)) || [])].map(Number));
		const commonIds = [...a].filter((id) => b.has(id));
		return { commonIds, commonCount: commonIds.length, userCount: a.size, authorCount: b.size };
	}

	async getNoteRelevanceData(userId, authorIds) {
		const uid = Number(userId);
		const viewerFollows = new Set([...(this.followingIdsByUser.get(uid) || [])].map(Number));
		const result = new Map();
		for (const authorId of authorIds || []) {
			const aid = Number(authorId);
			if (!Number.isSafeInteger(aid) || aid <= 0 || result.has(aid)) continue;
			const authorFollows = new Set([...(this.followingIdsByUser.get(aid) || [])].map(Number));
			let commonCount = 0;
			for (const id of viewerFollows) if (authorFollows.has(id)) commonCount++;
			const shared = await this.getSharedGroupMembership(uid, aid);
			result.set(aid, {
				commonCount,
				userCount: viewerFollows.size,
				authorCount: authorFollows.size,
				sharedTotal: Number(shared.total) || 0,
			});
		}
		return result;
	}

	async updateNoteDistribution(noteId, userId, fields = {}) {
		const key = `${Number(noteId)}:${Number(userId)}`;
		const row = this.noteDistributions.get(key);
		if (!row) return null;
		if (fields.tier != null) row.tier = Number(fields.tier);
		if (fields.notified != null) row.notified = Boolean(fields.notified);
		this.noteDistributions.set(key, row);
		return { ...row, createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt };
	}

	async upsertNoteDistribution(data = {}) {
		const noteId = Number(data.noteId ?? data.note_id);
		const userId = Number(data.userId ?? data.user_id);
		const key = `${noteId}:${userId}`;
		const existing = this.noteDistributions.get(key);
		const row = existing || {
			noteId, userId, createdAt: new Date(),
			tier: Number(data.tier ?? 1),
			notified: Boolean(data.notified ?? false),
		};
		if (data.tier != null) row.tier = Number(data.tier);
		if (data.notified != null) row.notified = Boolean(data.notified);
		this.noteDistributions.set(key, row);
		if (!this.noteDistributionUsersByNote.has(noteId)) this.noteDistributionUsersByNote.set(noteId,new Set());
		this.noteDistributionUsersByNote.get(noteId).add(userId);
		return { ...row, createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt };
	}

	async upsertNoteDistributions(rows=[]) {
		const output=[];for(const data of rows){const noteId=Number(data.noteId??data.note_id),userId=Number(data.userId??data.user_id),key=`${noteId}:${userId}`;const existing=this.noteDistributions.get(key);const row=existing||{noteId,userId,createdAt:new Date(),tier:Number(data.tier??1),notified:Boolean(data.notified??false)};if(data.tier!=null)row.tier=Number(data.tier);if(data.notified!=null)row.notified=Boolean(data.notified);this.noteDistributions.set(key,row);if(!this.noteDistributionUsersByNote.has(noteId))this.noteDistributionUsersByNote.set(noteId,new Set());this.noteDistributionUsersByNote.get(noteId).add(userId);output.push({...row,createdAt:row.createdAt instanceof Date?row.createdAt.toISOString():row.createdAt});}return output;
	}

	async deleteNoteDistribution(noteId, userId = null) {
		if (userId == null) {
			const nId = Number(noteId);
			this.noteDistributionUsersByNote.delete(nId);
			for (const k of [...this.noteDistributions.keys()]) {
				if (Number(String(k).split(':')[0]) === nId) this.noteDistributions.delete(k);
			}
			return true;
		}
		this.noteDistributions.delete(`${Number(noteId)}:${Number(userId)}`);
		this.noteDistributionUsersByNote.get(Number(noteId))?.delete(Number(userId));
		return true;
	}

	async updateNote(noteId, fields = {}) {
		const note = this.communityNotes.get(Number(noteId));
		if (!note) return null;
		if (fields.status != null) note.status = String(fields.status);
		if (fields.stage != null) note.stage = Number(fields.stage);
		if (fields.publishedAt != null || fields.published_at != null) {
			const v = fields.publishedAt ?? fields.published_at;
			note.publishedAt = v ? new Date(v) : null;
		}
		if (fields.tier != null) note.tier = Number(fields.tier);
		note.updatedAt = new Date();
		this.communityNotes.set(note.id, note);
		const summary = this._getNoteRatingSummary(note.id);
		return this._formatNote(note, summary);
	}

	// Shared group / DM membership helpers (Phase 2)
	async getSharedGroupCount(userId1, userId2) {
		const u1 = Number(userId1);
		const u2 = Number(userId2);
		const groups1 = new Set();
		for (const membership of this.groupMemberships.values()) {
			const uid = Number(membership?.userId ?? membership?.user_id);
			const status = String(membership?.status ?? 'active');
			if (uid === u1 && status === 'active') groups1.add(String(membership.groupId ?? membership.group_id));
		}
		let count = 0;
		for (const membership of this.groupMemberships.values()) {
			const uid = Number(membership?.userId ?? membership?.user_id);
			const status = String(membership?.status ?? 'active');
			const gid = String(membership.groupId ?? membership.group_id);
			if (uid === u2 && status === 'active' && groups1.has(gid)) count++;
		}
		return count;
	}

	async getSharedDmCount(userId1, userId2) {
		const u1 = Number(userId1);
		const u2 = Number(userId2);
		let count = 0;
		for (const channel of this.dmChannels.values()) {
			const participants = Array.isArray(channel?.participants) ? channel.participants.map(Number) : [];
			if (participants.includes(u1) && participants.includes(u2)) count++;
		}
		for (const dm of this.groupDms.values()) {
			const members = Array.isArray(dm?.member) ? dm.member.map(Number) : [];
			if (members.includes(u1) && members.includes(u2)) count++;
		}
		return count;
	}

	async getSharedGroupMembership(userId1, userId2) {
		const groups = await this.getSharedGroupCount(userId1, userId2);
		const dms = await this.getSharedDmCount(userId1, userId2);
		const bonus = (groups > 0 || dms > 0) ? 0.2 : 0;
		return { groups, dms, total: groups + dms, bonus };
	}

	async sharedGroupCount(...args) { return this.getSharedGroupCount(...args); }
	async sharedGroupMembership(...args) { return this.getSharedGroupMembership(...args); }
	async hasSharedGroupMembership(userId1, userId2) {
		return (await this.getSharedGroupCount(userId1, userId2)) > 0;
	}

	async recordPostAgeEstimate(postId, userId, band) {
		const normalizedPostId = Number(postId);
		const normalizedUserId = Number(userId);
		if (!Number.isSafeInteger(normalizedPostId) || normalizedPostId <= 0) return null;
		if (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0) return null;
		if (!['under13', '13-15', '16-17', '18-24', '25-34', '35over'].includes(band)) return null;
		const record = {
			post_id: normalizedPostId,
			user_id: normalizedUserId,
			band,
			created_at: new Date(),
		};
		this.postAgeEstimates.set(normalizedPostId, record);
		return record;
	}

	async getPostAgeBands(userId, limit = 50) {
		const normalizedUserId = Number(userId);
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
		return [...this.postAgeEstimates.values()]
			.filter((record) => record.user_id === normalizedUserId)
			.sort((a, b) => (b.created_at - a.created_at) || (b.post_id - a.post_id))
			.slice(0, safeLimit)
			.map((record) => record.band);
	}

	async updateUserAgeEstimate(userId, fields = {}) {
		const user = this.users.get(Number(userId));
		if (!user) return null;
		if (fields.ageEstimate !== undefined) {
			const estimate = fields.ageEstimate == null ? null : Number(fields.ageEstimate);
			if (estimate == null || (Number.isFinite(estimate) && estimate >= 0 && estimate <= 120)) {
				user.age_estimate = estimate;
			}
		}
		if (fields.ageSource !== undefined) user.age_source = ['post', 'ondevice', 'api'].includes(fields.ageSource) ? fields.ageSource : null;
		if (fields.ageSamples !== undefined) user.age_samples = Math.max(0, Number(fields.ageSamples) || 0);
		if (fields.ageEstimatedAt !== undefined) {
			user.age_estimated_at = fields.ageEstimatedAt == null
				? null
				: (fields.ageEstimatedAt instanceof Date ? fields.ageEstimatedAt.toISOString() : String(fields.ageEstimatedAt));
		}
		return user;
	}

	async updatePostRecommendationPenalty(postId, delta = 0.1, max = 1) {
		const post = this.posts.get(Number(postId));
		if (!post) return false;
		const current = Number(post.recommendation_penalty ?? post.recommendationPenalty ?? 0) || 0;
		const next = Math.min(Number(max) || 1, Math.max(0, current + (Number(delta) || 0)));
		post.recommendation_penalty = next;
		post.recommendationPenalty = next;
		return true;
	}
	async incrementPostRecommendationPenalty(...args) { return this.updatePostRecommendationPenalty(...args); }
	async addPostRecommendationPenalty(...args) { return this.updatePostRecommendationPenalty(...args); }

}

require('./reputation').installMemory(InMemoryAdapter);
require('./trustV2').installMemory(InMemoryAdapter);
require('./noteRatingRequests').installMemory(InMemoryAdapter);
require('./MemoryPostDrafts').installMemory(InMemoryAdapter);
module.exports = InMemoryAdapter;
