const { readAuthorExposure, readCandidateReactionIds, opportunityAuthors } = require('../../../utils/authorOpportunity');
const { readValueEvidence } = require('../../../utils/recommendationValue');
const { normalizeGroupMemberPageOptions } = require('../../../utils/groupMemberPage');
const { isUserId, assertOrdinaryUserId } = require('../../../utils/userIds');
const { assertTimelineTab } = require('../../../utils/timelineTabs');
const { PROFILE_REACTION_ORDER_VERSION } = require('../../../utils/orderedSearchWindow');
const DatabaseAdapter = require('../DatabaseAdapter');

const { normalizeBlockList } = require('../../../utils/blockList');
const { isHashtagQuery } = require('../../../utils/hashtagSearch');
const { extractViewContent } = require('../../../utils/viewContent');
const { normalizeScheduledOrigin } = require('../../../utils/scheduledPostOrigin');
const { encodePostCursor, decodePostCursor } = require('../../../utils/postCursor');
const { scoreRecommendedPosts, buildAffinityProfile, recommendationTrustScore } = require('../../../utils/recommendation');
const { normalizePostGenres } = require('../../../services/PostGenreService');
const { isAgeFeaturesActive } = require('../../../services/AgeEstimateService');
const appConfig = require('../../../config');

const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);

function boundedInteger(value, fallback, minimum, maximum) {
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(maximum, Math.max(minimum, Math.floor(parsed)));
}

function requireReadUserId(value) {
	if (!isUserId(value)) throw new Error('Invalid user ID');
	return Number(value);
}

function requireId(value, fieldName = 'id', minimum = 0) {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < minimum) {
		throw new TypeError(`${fieldName} must be an integer greater than or equal to ${minimum}`);
	}
	return parsed;
}

function mapSession(session) {
	if (!session) return null;
	return {
		id: session.id || session.session_id,
		token: session.token,
		userId: session.userId ?? session.user_id,
		expiresAt: session.expiresAt || session.expires_at,
		createdAt: session.createdAt || session.created_at,
		ipHash: session.ipHash ?? session.ip_hash ?? null,
		ipMasked: session.ipMasked ?? session.ip_masked ?? '旧セッション',
		userAgent: session.userAgent ?? session.user_agent ?? '不明な端末',
	};
}

function mapLoginApproval(approval) {
	if (!approval) return null;
	return {
		id: approval.id,
		userId: approval.userId ?? approval.user_id,
		ipHash: approval.ipHash ?? approval.ip_hash,
		ipMasked: approval.ipMasked ?? approval.ip_masked,
		userAgent: approval.userAgent ?? approval.user_agent,
		authProvider: approval.authProvider ?? approval.auth_provider ?? null,
		pollTokenHash: approval.pollTokenHash ?? approval.poll_token_hash,
		status: approval.status,
		createdAt: approval.createdAt ?? approval.created_at,
		expiresAt: approval.expiresAt ?? approval.expires_at,
		decidedAt: approval.decidedAt ?? approval.decided_at,
		consumedAt: approval.consumedAt ?? approval.consumed_at,
	};
}

function mapDeviceLoginRequest(request) {
	if (!request) return null;
	return {
		id: request.id,
		codeHash: request.codeHash ?? request.code_hash,
		userId: request.userId ?? request.user_id ?? null,
		ipHash: request.ipHash ?? request.ip_hash,
		ipMasked: request.ipMasked ?? request.ip_masked,
		userAgent: request.userAgent ?? request.user_agent,
		pollTokenHash: request.pollTokenHash ?? request.poll_token_hash,
		status: request.status,
		createdAt: request.createdAt ?? request.created_at,
		expiresAt: request.expiresAt ?? request.expires_at,
		decidedAt: request.decidedAt ?? request.decided_at,
		consumedAt: request.consumedAt ?? request.consumed_at,
	};
}

function mapAccountRecovery(request) {
	if (!request) return null;
	return {
		id: request.id,
		userId: request.userId ?? request.user_id,
		ipHash: request.ipHash ?? request.ip_hash,
		ipMasked: request.ipMasked ?? request.ip_masked ?? '不明なIPアドレス',
		userAgent: request.userAgent ?? request.user_agent ?? '不明な端末',
		authProvider: request.authProvider ?? request.auth_provider ?? null,
		requestTokenHash: request.requestTokenHash ?? request.request_token_hash,
		status: request.status,
		trustScore: Number(request.trustScore ?? request.trust_score ?? 0),
		waitUntil: request.waitUntil ?? request.wait_until,
		startedAt: request.startedAt ?? request.started_at,
		lastNotifiedAt: request.lastNotifiedAt ?? request.last_notified_at,
		notifiedCount: Number(request.notifiedCount ?? request.notified_count ?? 0),
		decidedAt: request.decidedAt ?? request.decided_at,
		decidedBy: request.decidedBy ?? request.decided_by ?? null,
		consumedAt: request.consumedAt ?? request.consumed_at,
	};
}

// PostgresAdapter の _mapAuthorizedApp と同じ形にそろえる。
function mapAuthorizedApp(row) {
	if (!row) return null;
	let parsedScopes = [];
	if (Array.isArray(row.scopes)) {
		parsedScopes = row.scopes;
	} else if (typeof row.scopes === 'string') {
		try { parsedScopes = JSON.parse(row.scopes); } catch (_) { parsedScopes = []; }
	}
	return {
		id: row.id,
		userId: Number(row.user_id),
		appId: row.app_id,
		appTokenHash: row.app_token_hash,
		appName: row.app_name,
		appIconUrl: row.app_icon_url || null,
		scopes: Array.isArray(parsedScopes) ? parsedScopes : [],
		accessTokenId: row.access_token_id || null,
		accessTokenHash: row.access_token_hash || null,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		lastUsedAt: row.last_used_at || null,
	};
}

function normalizeUser(user) {
	if (!user) return null;
	return {
		...user,
		age_estimate: user.age_estimate != null ? Number(user.age_estimate) : null,
		age_source: user.age_source || null,
		age_samples: Math.max(0, Number(user.age_samples) || 0),
		block: normalizeBlockList(user.block, user.id),
	};
}

function normalizePost(post) {
	if (!post) return post;
	post.userId = post.userId ?? post.user_id;
	post.replyTo = post.replyTo ?? post.reply_to ?? null;
	post.repostTo = post.repostTo ?? post.repost_to ?? null;
	post.createdAt = post.createdAt ?? post.created_at ?? null;
	post.viewContent = post.viewContent ?? post.view_content ?? extractViewContent(post.content || '');
	post.view_content = post.viewContent;
	post.tagsGeneratedAt = post.tagsGeneratedAt ?? post.tags_generated_at ?? null;
	post.tags_generated_at = post.tagsGeneratedAt;
	post.extractionVersion = Math.max(0, Math.trunc(Number(post.extractionVersion ?? post.extraction_version)) || 0);
	post.extraction_version = post.extractionVersion;
	post.mask = !!post.mask;
	post.maskReason = post.maskReason ?? post.mask_reason ?? null;
	post.mask_reason = post.maskReason;
	post.language = post.language ?? null;
	post.lock = !!post.lock;
	post.ageRating = Number(post.ageRating ?? post.age_rating ?? 0) || 0;
	post.age_rating = post.ageRating;
	post.announcement = !!post.announcement;
	post.groupId = post.groupId ?? post.group_id ?? null;
	post.group_id = post.groupId;
	post.scheduledAt = post.scheduledAt ?? post.scheduled_at ?? null;
	post.scheduled_at = post.scheduledAt;
	post.scheduledOrigin = normalizeScheduledOrigin(post.scheduledOrigin ?? post.scheduled_origin);
	post.scheduled_origin = post.scheduledOrigin;
	post.groupAnnouncement = !!(post.groupAnnouncement ?? post.group_announcement);
	post.group_announcement = post.groupAnnouncement;
	post.replyControl = post.replyControl ?? post.reply_control ?? 'everyone';
	post.reply_control = post.replyControl;
	post.recommendation_penalty = Number((post.recommendation_penalty ?? post.recommendationPenalty) ?? 0) || 0;
	post.recommendationPenalty = post.recommendation_penalty;
	post.impression_view_count = Math.max(0, Number(post.impression_view_count ?? post.impressionViewCount) || 0);
	post.impressionViewCount = post.impression_view_count;
	post.impression_reaction_count = Math.max(0, Number(post.impression_reaction_count ?? post.impressionReactionCount) || 0);
	post.impressionReactionCount = post.impression_reaction_count;
	post.impression_detail_count = Math.max(0, Number(post.impression_detail_count ?? post.impressionDetailCount) || 0);
	post.impressionDetailCount = post.impression_detail_count;
	post.impression_raw_count = Math.max(0, Number(post.impression_raw_count ?? post.impressionRawCount) || 0);
	post.impressionRawCount = post.impression_raw_count;
	if (post.tags && typeof post.tags === 'string') {
		try {
			post.tags = JSON.parse(post.tags);
		} catch (_) {
			// 壊れた JSON は続く配列正規化で空として扱う。
		}
	}
	if (!Array.isArray(post.tags)) post.tags = [];
	if (post.genres && typeof post.genres === 'string') {
		try {
			post.genres = JSON.parse(post.genres);
		} catch (_) {
			// 壊れた JSON は続く正規化で空として扱う。
		}
	}
	post.genres = normalizePostGenres(post.genres);
	if (post.attachments && typeof post.attachments === 'string') {
		try {
			post.attachments = JSON.parse(post.attachments);
		} catch (_) {
			// 壊れた JSON は続く配列正規化で空として扱う。
		}
	}
	if (!Array.isArray(post.attachments)) {
		post.attachments = post.attachments ? [post.attachments] : [];
	}
	return post;
}

function normalizeGroup(group) {
	if (!group) return null;
	const ownerId = Number(group.ownerId ?? group.owner_id);
	const iconData = group.iconData ?? group.icon_data ?? null;
	const headerImage = group.headerImage ?? group.header_image ?? null;
	const createdAt = group.createdAt ?? group.created_at ?? null;
	const updatedAt = group.updatedAt ?? group.updated_at ?? null;
	const deletedAt = group.deletedAt ?? group.deleted_at ?? null;
	return {
		...group, id: String(group.id), ownerId, owner_id: ownerId, iconData, icon_data: iconData,
		headerImage, header_image: headerImage, memberCount: Number(group.memberCount ?? group.member_count) || 0,
		member_count: Number(group.memberCount ?? group.member_count) || 0, createdAt, created_at: createdAt,
		updatedAt, updated_at: updatedAt, deletedAt, deleted_at: deletedAt,
	};
}

function normalizeGroupRole(role) {
	if (!role) return null;
	let permissions = role.permissions;
	if (typeof permissions === 'string') { try { permissions = JSON.parse(permissions); } catch (_) { permissions = []; } }
	const groupId = String(role.groupId ?? role.group_id);
	const createdAt = role.createdAt ?? role.created_at ?? null;
	const updatedAt = role.updatedAt ?? role.updated_at ?? null;
	return { ...role, id: String(role.id), groupId, group_id: groupId, permissions: Array.isArray(permissions) ? permissions.map(String) : [],
		isSystem: Boolean(role.isSystem ?? role.is_system), is_system: Boolean(role.isSystem ?? role.is_system),
		sortOrder: Number(role.sortOrder ?? role.sort_order) || 0, sort_order: Number(role.sortOrder ?? role.sort_order) || 0,
		createdAt, created_at: createdAt, updatedAt, updated_at: updatedAt };
}

function normalizeSpace(space) {
	if (!space) return null;
	const ownerId = Number(space.ownerId ?? space.owner_id);
	const iconData = space.iconData ?? space.icon_data ?? null;
	const headerImage = space.headerImage ?? space.header_image ?? null;
	const createdAt = space.createdAt ?? space.created_at ?? null;
	const updatedAt = space.updatedAt ?? space.updated_at ?? null;
	const memberCount = Number(space.memberCount ?? space.member_count) || 0;
	const groupId = space.groupId ?? space.group_id ?? null;
	return {
		...space, id: String(space.id), ownerId, owner_id: ownerId, iconData, icon_data: iconData,
		headerImage, header_image: headerImage, groupId, group_id: groupId, memberCount, member_count: memberCount,
		createdAt, created_at: createdAt, updatedAt, updated_at: updatedAt,
	};
}

function normalizeSpaceChannel(channel) {
	if (!channel) return null;
	const spaceId = String(channel.spaceId ?? channel.space_id);
	const sortOrder = Number(channel.sortOrder ?? channel.sort_order) || 0;
	const createdAt = channel.createdAt ?? channel.created_at ?? null;
	return { ...channel, id: String(channel.id), spaceId, space_id: spaceId, kind: channel.kind || 'text',
		sortOrder, sort_order: sortOrder, createdAt, created_at: createdAt };
}

function normalizeSpaceMember(member) {
	if (!member) return null;
	const spaceId = String(member.spaceId ?? member.space_id);
	const userId = Number(member.userId ?? member.user_id);
	const joinedAt = member.joinedAt ?? member.joined_at ?? null;
	return { ...member, spaceId, space_id: spaceId, userId, user_id: userId,
		role: member.role || 'member', joinedAt, joined_at: joinedAt };
}


function normalizeConnectInstance(instance) {
	if (!instance) return null;
	const hostId = Number(instance.hostId ?? instance.host_id);
	const createdAt = instance.createdAt ?? instance.created_at ?? null;
	const updatedAt = instance.updatedAt ?? instance.updated_at ?? null;
	const participantCount = Number(instance.participantCount ?? instance.participant_count) || 0;
	const maxParticipants = instance.maxParticipants ?? instance.max_participants ?? null;
	return {
		...instance, id: String(instance.id), hostId, host_id: hostId,
		ref: instance.ref ?? null, type: instance.type || 'public',
		groupId: instance.groupId ?? instance.group_id ?? null, group_id: instance.groupId ?? instance.group_id ?? null,
		tags: Array.isArray(instance.tags) ? instance.tags.map(String) : [],
		memory: instance.memory ?? null,
		participantCount, participant_count: participantCount,
		maxParticipants: maxParticipants == null ? null : Number(maxParticipants),
		max_participants: maxParticipants == null ? null : Number(maxParticipants),
		createdAt, created_at: createdAt, updatedAt, updated_at: updatedAt,
	};
}

function normalizeConnectParticipant(participant) {
	if (!participant) return null;
	const instanceId = String(participant.instanceId ?? participant.instance_id);
	const userId = Number(participant.userId ?? participant.user_id);
	const joinedAt = participant.joinedAt ?? participant.joined_at ?? null;
	return { ...participant, instanceId, instance_id: instanceId, userId, user_id: userId,
		role: participant.role || 'member', joinedAt, joined_at: joinedAt };
}

function normalizeSpaceMessage(message) {
	if (!message) return null;
	const spaceId = String(message.spaceId ?? message.space_id);
	const channelId = String(message.channelId ?? message.channel_id);
	const userId = Number(message.userId ?? message.user_id);
	const createdAt = message.createdAt ?? message.created_at ?? null;
	return { ...message, id: Number(message.id), spaceId, space_id: spaceId, channelId, channel_id: channelId,
		userId, user_id: userId, content: message.content || '', createdAt, created_at: createdAt };
}

function normalizeGroupMembership(membership) {
	if (!membership) return null;
	const groupId = String(membership.groupId ?? membership.group_id);
	const userId = Number(membership.userId ?? membership.user_id);
	const roleId = membership.roleId ?? membership.role_id ?? null;
	const joinedAt = membership.joinedAt ?? membership.joined_at ?? null;
	const updatedAt = membership.updatedAt ?? membership.updated_at ?? null;
	return { ...membership, groupId, group_id: groupId, userId, user_id: userId, roleId, role_id: roleId,
		joinedAt, joined_at: joinedAt, updatedAt, updated_at: updatedAt };
}

function normalizeGroupInvite(invite) {
	if (!invite) return null;
	const groupId = String(invite.groupId ?? invite.group_id);
	const inviterId = Number(invite.inviterId ?? invite.inviter_id);
	const inviteeId = Number(invite.inviteeId ?? invite.invitee_id);
	const createdAt = invite.createdAt ?? invite.created_at ?? null;
	const respondedAt = invite.respondedAt ?? invite.responded_at ?? null;
	return { ...invite, id: String(invite.id), groupId, group_id: groupId, inviterId, inviter_id: inviterId, inviteeId, invitee_id: inviteeId,
		createdAt, created_at: createdAt, respondedAt, responded_at: respondedAt };
}

function normalizeGroupJoinRequest(request) {
	if (!request) return null;
	const groupId = String(request.groupId ?? request.group_id);
	const userId = Number(request.userId ?? request.user_id);
	const reviewedBy = request.reviewedBy ?? request.reviewed_by ?? null;
	const createdAt = request.createdAt ?? request.created_at ?? null;
	const reviewedAt = request.reviewedAt ?? request.reviewed_at ?? null;
	return { ...request, id: String(request.id), groupId, group_id: groupId, userId, user_id: userId,
		reviewedBy, reviewed_by: reviewedBy, createdAt, created_at: createdAt, reviewedAt, reviewed_at: reviewedAt };
}

function serializeGroupDm(row, userId = null) {
	if (!row) return null;
	const unread = row.unread || {};
	const memberList = Array.isArray(row.member) ? row.member.map(Number) : [];
	const accepted = Array.isArray(row.accepted)
		? row.accepted.map(Number)
		: (Array.isArray(unread?._accepted) ? unread._accepted.map(Number) : memberList);
	const res = {
		id: row.id,
		title: row.title || '',
		member: memberList,
		accepted,
		host_id: row.host_id ?? row.hostId,
		state_version: row.state_version,
		time: row.time instanceof Date ? row.time.toISOString() : (row.time || null),
		post: Array.isArray(row.post) ? row.post : [],
	};
	if (row.unread !== undefined) {
		res.unread = row.unread;
	}
	if (userId !== null && userId !== undefined) {
		res.unread_count = Number(unread[userId] ?? unread[String(userId)] ?? row.unread_count ?? 0);
	}
	return res;
}

function mapModerationReport(row) {
	if (!row) return null;
	const parseObject = (value, fallback) => {
		if (value && typeof value === 'object') return value;
		try { return JSON.parse(value || ''); } catch (_) { return fallback; }
	};
	const excluded = parseObject(row.excludedAdminIds ?? row.excluded_admin_ids, []);
	return {
		id: Number(row.id),
		reporterUserId: Number(row.reporterUserId ?? row.reporter_user_id),
		targetKind: row.targetKind ?? row.target_kind,
		targetId: String(row.targetId ?? row.target_id),
		description: row.description || '',
		targetSnapshot: parseObject(row.targetSnapshot ?? row.target_snapshot, {}),
		assignmentType: row.assignmentType ?? row.assignment_type ?? 'report',
		status: row.status,
		assignedAdminId: row.assignedAdminId ?? row.assigned_admin_id ?? null,
		assignedAt: row.assignedAt ?? row.assigned_at ?? null,
		excludedAdminIds: Array.isArray(excluded) ? excluded.map(Number).filter(Number.isInteger) : [],
		resolution: parseObject(row.resolution, null),
		createdAt: row.createdAt ?? row.created_at ?? null,
		resolvedAt: row.resolvedAt ?? row.resolved_at ?? null,
		claimedAt: row.claimedAt ?? row.claimed_at ?? null,
	};
}

class D1Adapter extends DatabaseAdapter {
	async getPostDrafts(viewerId, postingUserId) {
		return this._request('/post-drafts/get', { method: 'POST', body: { viewerId, postingUserId }, retry: false });
	}

	async compareAndSetPostDrafts(viewerId, postingUserId, baseRevision, state) {
		const { postAttachmentsPerPost, pollMaxOptions } = require('../../../config').limits;
		const result = await this._write('/post-drafts/cas', {
			viewerId, postingUserId, baseRevision, state,
			limits: { postAttachmentsPerPost, pollMaxOptions },
		});
		if (result?.attachment_unavailable) throw Object.assign(new Error('Attachment unavailable'), { statusCode: 409 });
		return result;
	}

	async hasPostDraftAttachmentKeys(keys) {
		return this._request('/post-drafts/has-attachments', { method: 'POST', body: { keys }, retry: false });
	}

	async claimPostDraftAttachmentDeletion(keys) {
		return this._write('/post-drafts/claim-attachments', { keys, kind: 'removing' });
	}

	async finishPostDraftAttachmentDeletion(claim, succeeded) {
		if (claim.token) await this._write('/post-drafts/finish-attachments', {
			token: claim.token, kind: claim.kind, succeeded,
		});
	}

	async withPostDraftAttachmentWrite(key, write) {
		const claim = await this._write('/post-drafts/claim-attachments', { keys: [key], kind: 'writing' });
		if (!claim) throw Object.assign(new Error('使用中のファイルは上書きできません'), { statusCode: 409 });
		let result;
		try {
			result = await write();
		} catch (error) {
			await this.finishPostDraftAttachmentDeletion(claim, false);
			throw error;
		}
		await this.finishPostDraftAttachmentDeletion(claim, true);
		return result;
	}

	async findOperatorRewardBadges(query) {
		return this._request('/extension/badges/operator-lookup', { method: 'POST', body: { query } });
	}

	async applyOperatorRewardBadge(row) {
		const result = await this._write('/extension/badges/operator-action', row);
		if (result) this._invalidateReadCache('/users/' + row.userId);
		return result;
	}

	async createExtensionBadge(row) {
		return this._write('/extension/badges', row);
	}

	async grantExtensionBadge(row) {
		const result = await this._write('/extension/badges/grant', row);
		this._invalidateReadCache('/users/' + row.userId);
		return result;
	}

	async createExtensionLinkRequest(row) {
		await this._write('/extension/link-requests', row);
	}

	async getExtensionLinkRequest(id, userId) {
		return this._request('/extension/link-requests/get', { method: 'POST', body: { id, userId } });
	}

	async consumeExtensionLinkRequest(id, userId) {
		return this._write('/extension/link-requests/consume', { id, userId });
	}

	async releaseExtensionLinkRequest(id, userId) {
		await this._write('/extension/link-requests/release', { id, userId });
	}

	async createModLog(input) {
		const m = require('../modLogs');
		// Keep the same primary key across a retried request: D1 may have committed
		// the first request even when the response was lost.
		const row = m.normalizeRecord(input, require('crypto').randomUUID());
		return this._request('/mod-logs', { method: 'POST', body: row, retry: true });
	}
	async searchModLogs(input = {}) {
		const filters = require('../modLogs').normalizeFilters(input);
		return this._request('/mod-logs/search', { method: 'POST', body: filters, retry: true });
	}
	async getHubEmojiSets(filters = {}) {
		const res = await this._read(this._query('/hub/emoji-sets', {
			ownerId: filters.ownerId,
			likedById: filters.likedById,
			query: filters.query,
			sort: filters.sort,
			limit: filters.limit,
			offset: filters.offset,
		}), { cacheSeconds: 0 });
		return { items: Array.isArray(res?.items) ? res.items : [], hasMore: Boolean(res?.hasMore) };
	}
	async getHubEmojiSet(id) {
		return this._read(`/hub/emoji-sets/${encodeURIComponent(String(id))}`, { cacheSeconds: 0 });
	}
	async getHubEmojiSetsByIds(ids) {
		const unique = [...new Set((ids || []).map(String).filter(Boolean))];
		if (unique.length === 0) return [];
		return this._fetchBatched(unique, (chunk) => this._read('/hub/emoji-sets/batch', {
			body: { ids: chunk },
			cacheSeconds: 0,
		}));
	}
	async createHubEmojiSet(record) {
		return this._write('/hub/emoji-sets', record);
	}
	async updateHubEmojiSet(record) {
		return this._write(`/hub/emoji-sets/${encodeURIComponent(String(record.id))}`, record, 'PUT');
	}
	async deleteHubEmojiSet(id) {
		const res = await this._write(`/hub/emoji-sets/${encodeURIComponent(String(id))}`, null, 'DELETE');
		return Boolean(res?.deleted);
	}
	async getHubThemes(filters = {}) {
		const res = await this._read(this._query('/hub/themes', {
			ownerId: filters.ownerId,
			likedById: filters.likedById,
			query: filters.query,
			sort: filters.sort,
			limit: filters.limit,
			offset: filters.offset,
		}), { cacheSeconds: 0 });
		return { items: Array.isArray(res?.items) ? res.items : [], hasMore: Boolean(res?.hasMore) };
	}
	async getHubTheme(id) {
		return this._read(`/hub/themes/${encodeURIComponent(String(id))}`, { cacheSeconds: 0 });
	}
	async createHubTheme(record) {
		return this._write('/hub/themes', record);
	}
	async updateHubTheme(record) {
		return this._write(`/hub/themes/${encodeURIComponent(String(record.id))}`, record, 'PUT');
	}
	async deleteHubTheme(id) {
		const res = await this._write(`/hub/themes/${encodeURIComponent(String(id))}`, null, 'DELETE');
		return Boolean(res?.deleted);
	}
	async getHubPocketSetIds(userId) {
		const result = await this._read(`/users/${requireId(userId, 'userId')}/hub-pocket`, { cacheSeconds: 0 });
		return Array.isArray(result?.setIds) ? result.setIds : [];
	}
	async addHubPocketSets(userId, setIds) {
		const result = await this._write(`/users/${requireId(userId, 'userId')}/hub-pocket`, {
			setIds: [...new Set((setIds || []).map(String))],
			createdAt: Date.now(),
		});
		return Array.isArray(result?.setIds) ? result.setIds : [];
	}
	async removeHubPocketSet(userId, setId) {
		const result = await this._write(
			`/users/${requireId(userId, 'userId')}/hub-pocket/${encodeURIComponent(String(setId))}`,
			null,
			'DELETE',
		);
		return Array.isArray(result?.setIds) ? result.setIds : [];
	}
	async getHubPocketEmojiSets(userId, filters = {}) {
		const res = await this._read(this._query(`/users/${requireId(userId, 'userId')}/hub-pocket/emoji-sets`, {
			query: filters.query,
			sort: filters.sort,
			limit: filters.limit,
			offset: filters.offset,
		}), { cacheSeconds: 0 });
		return { items: Array.isArray(res?.items) ? res.items : [], hasMore: Boolean(res?.hasMore) };
	}
	async issueSignupInvite({ codeHash, issuerUserId, expiresInSeconds, verifiedLimit = 3 }) {
		const isHash = typeof codeHash === 'string' && codeHash.length === 64 && /^[0-9a-f]+$/.test(codeHash);
		if (!isHash) throw new TypeError('Invalid signup invite hash');
		if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1) {
			throw new TypeError('Invalid signup invite expiry');
		}
		if (!Number.isSafeInteger(verifiedLimit) || verifiedLimit < 0) {
			throw new TypeError('Invalid verified signup invite limit');
		}
		const response = await this.fetchImpl(`${this.workerUrl}/signup-invites`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				...(this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {}),
			},
			body: JSON.stringify({ codeHash, issuerUserId, expiresInSeconds, verifiedLimit }),
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) {
			const code = data?.error || `invite_issue_failed_${response.status}`;
			const err = new Error(code);
			err.code = code;
			if (data?.retryAfterSeconds != null) err.retryAfterSeconds = Number(data.retryAfterSeconds);
			throw err;
		}
		return { expiresAt: data.expiresAt };
	}

	async createUserWithSignupInvite(userData, codeHash, initialAuthProvider = null) {
		const isHash = typeof codeHash === 'string' && codeHash.length === 64 && /^[0-9a-f]+$/.test(codeHash);
		if (!isHash) return null;
		const claim = await this._write('/signup-invites/redeem', { codeHash });
		if (!claim?.redeemed) return null;
		try {
			const signupData = initialAuthProvider
				&& String(initialAuthProvider.provider || '').toLowerCase() === 'scratch'
				&& !userData.scid
				? { ...userData, scid: String(initialAuthProvider.providerUserId ?? '').trim() }
				: userData;
			const user = await this.createUser(signupData);
			if (initialAuthProvider && typeof this.linkUserAuthProvider === 'function') {
				await this.linkUserAuthProvider(user.id, initialAuthProvider);
			}
			return user;
		} catch (error) {
			if (claim.redeemedAt) {
				await this._write('/signup-invites/release', { codeHash, redeemedAt: claim.redeemedAt }).catch(() => {});
			}
			throw error;
		}
	}

	async findTranslationByHash(sourceHash, targetLanguage) {
		return this._request('/translations/exact', { method: 'POST', body: { sourceHash: String(sourceHash), targetLanguage: String(targetLanguage) }, retry: true });
	}
	async findTranslationCandidates(filters = {}) {
		return this._request('/translations/candidates', { method: 'POST', body: filters, retry: true });
	}
	async saveTranslation(record) {
		const row = {
			...record,
			id: require('crypto').randomUUID(),
			createdAt: Date.now(),
		};
		return this._request('/translations', { method: 'POST', body: row, retry: true });
	}
	constructor(options = {}) {
		super();
		this.workerUrl = options.workerUrl || options.endpoint || process.env.D1_WORKER_URL || '';
		this.authToken = options.authToken || options.token || process.env.D1_WORKER_TOKEN || '';
		this.fetchImpl = options.fetch || globalThis.fetch;
		this.requestTimeoutMs = boundedInteger(options.requestTimeoutMs ?? process.env.D1_REQUEST_TIMEOUT_MS, 10000, 100, 60000);
		this.retryAttempts = boundedInteger(options.retryAttempts ?? process.env.D1_RETRY_ATTEMPTS, 1, 0, 4);
		this.retryBaseDelayMs = boundedInteger(options.retryBaseDelayMs ?? process.env.D1_RETRY_BASE_DELAY_MS, 120, 0, 5000);
		this.readCacheSeconds = boundedInteger(options.readCacheSeconds ?? process.env.D1_READ_CACHE_SECONDS, 0, 0, 60);
		this.maxReadCacheEntries = boundedInteger(options.maxReadCacheEntries ?? process.env.D1_READ_CACHE_MAX_ENTRIES, 500, 1, 5000);
		this.batchMaxItems = boundedInteger(options.batchMaxItems ?? process.env.D1_BATCH_MAX_ITEMS, 100, 1, 500);
		this.readCache = new Map();
		this.inFlightReads = new Map();
		this.supportsGroupDmSendIdempotency = true;
	}

	async connect() {
		if (!this.workerUrl) {
			throw new Error('D1Adapter requires workerUrl (or D1_WORKER_URL env var)');
		}
		if (typeof this.fetchImpl !== 'function') {
			throw new Error('D1Adapter requires a Fetch-compatible implementation');
		}

		let endpoint;
		try {
			endpoint = new URL(this.workerUrl);
		} catch (_) {
			throw new Error('D1Adapter workerUrl must be an absolute URL');
		}
		if (!['https:', 'http:'].includes(endpoint.protocol)) {
			throw new Error('D1Adapter workerUrl must use HTTP(S)');
		}
		if (endpoint.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
			throw new Error('D1Adapter requires an HTTPS workerUrl in production');
		}
		endpoint.pathname = endpoint.pathname.replace(/\/+$/, '');
		this.workerUrl = endpoint.toString().replace(/\/+$/, '');
		console.log('[D1Adapter] Using D1 via Worker proxy:', endpoint.origin);
	}

	async disconnect() {
		this.readCache.clear();
		this.inFlightReads.clear();
	}

	async exportDataSnapshot() {
		const { normalizeSnapshot, signSnapshot } = require('../../../services/DataMigrationService');
		const snapshot = await this._read('/migration/snapshot', { cacheSeconds: 0 });
		if (snapshot?.version == null) throw new Error('D1 worker returned an unsupported migration snapshot');
		// ワーカーが返した tables_present / skipped_columns を保持したまま正規化する。
		// 旧ワーカーが返さないテーブルは「省略」として扱われ、宛先で保持される。
		return signSnapshot(normalizeSnapshot({ ...snapshot, source_adapter: 'd1' }));
	}

	async importDataSnapshot(snapshot, { replace = false } = {}) {
		if (replace !== true) throw new Error('Destination replacement requires replace=true');
		const { normalizeSnapshot } = require('../../../services/DataMigrationService');
		const normalized = normalizeSnapshot(snapshot);
		if (normalized.tables.group_dms.length && !normalized.tables_present.includes('group_dm_send_requests')) throw new Error('DM snapshot is missing send request history');
		if (normalized.tables.group_dm_send_requests.length) {
			const capability = await this._read('/migration/dm-send-requests-v1', { cacheSeconds: 0 });
			if (capability?.supported !== true) throw new Error('D1 worker cannot import DM send requests');
		}
		const result = await this._write('/migration/snapshot/import', {
			replace: true,
			// tables_present を含めて送る。ワーカーはこれを見て「含まれるテーブルだけ」を置換する。
			snapshot: normalized,
		});
		return {
			counts: result?.counts || {},
			imported_tables: result?.imported_tables || normalized.tables_present,
			preserved_tables: result?.preserved_tables || [],
			cascaded_tables: result?.cascaded_tables || [],
			cleared_tables: result?.cleared_tables || [],
			skipped_columns: result?.skipped_columns || {},
			excluded_tables: result?.excluded_tables || [],
		};
	}

	_clearReadCache() {
		this.readCache.clear();
	}

	// 書き込みの影響範囲は、そのリソース単位（先頭2セグメント）の接頭辞に限る。
	// コレクションへの作成は単位が家族全体になり、家族内の読みを落とす。
	// 移行と保持掃除はデータ全体が対象なので、全消去に倒す。
	_invalidateReadCache(writePath) {
		const segments = String(writePath || '').split('?')[0].split('/').filter(Boolean);
		if (segments.length === 0 || segments[0] === 'migration' || segments[0] === 'maintenance') {
			this._clearReadCache();
			return;
		}
		const unit = segments.length > 1 ? `/${segments[0]}/${segments[1]}` : `/${segments[0]}`;
		for (const [key, entry] of this.readCache) {
			const entryPath = entry?.path || '';
			if (entryPath === unit || entryPath.startsWith(`${unit}/`) || entryPath.startsWith(`${unit}?`)) {
				this.readCache.delete(key);
			}
		}
	}

	_pruneReadCache(now = Date.now()) {
		for (const [key, entry] of this.readCache) {
			if (!entry || entry.expiresAt <= now) this.readCache.delete(key);
		}
		while (this.readCache.size >= this.maxReadCacheEntries) {
			const oldestKey = this.readCache.keys().next().value;
			if (oldestKey === undefined) break;
			this.readCache.delete(oldestKey);
		}
	}

	_readCached(cacheKey) {
		const cached = this.readCache.get(cacheKey);
		if (!cached) return undefined;
		if (cached.expiresAt <= Date.now()) {
			this.readCache.delete(cacheKey);
			return undefined;
		}
		return cached.value;
	}

	_isRetryable(error) {
		if (error && RETRYABLE_STATUS_CODES.has(Number(error.status))) return true;
		return error?.name === 'AbortError' || error?.name === 'TimeoutError' || error instanceof TypeError;
	}

	async _sleep(milliseconds) {
		if (milliseconds <= 0) return;
		await new Promise((resolve) => setTimeout(resolve, milliseconds));
	}

	async _executeRequest(path, { method = 'GET', body = null, retry = false } = {}) {
		if (!this.workerUrl) throw new Error('D1Adapter is not connected');
		const bodyText = body == null ? undefined : JSON.stringify(body);
		const maximumAttempts = retry ? this.retryAttempts : 0;

		for (let attempt = 0; ; attempt += 1) {
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
			try {
				const response = await this.fetchImpl(`${this.workerUrl}${path}`, {
					method,
					headers: {
						...(bodyText ? { 'Content-Type': 'application/json' } : {}),
						...(this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {}),
					},
					body: bodyText,
					signal: controller.signal,
				});
				if (!response || !response.ok) {
					// エラー本文をログに渡さず、受信も打ち切る。
					void response?.body?.cancel?.().catch(() => {});
					const error = new Error(`D1 Worker error: ${response?.status || 0}`);
					error.status = response?.status;
					throw error;
				}
				return await response.json();
			} catch (error) {
				if (!retry || attempt >= maximumAttempts || !this._isRetryable(error)) throw error;
				await this._sleep(this.retryBaseDelayMs * (2 ** attempt));
			} finally {
				clearTimeout(timeout);
			}
		}
	}

	async _request(path, {
		method = 'GET', body = null, cacheKey = null, cacheSeconds = 0, retry = false,
	} = {}) {
		const normalizedCacheKey = cacheKey || null;
		if (!normalizedCacheKey) {
			return this._executeRequest(path, { method, body, retry });
		}

		const cached = this._readCached(normalizedCacheKey);
		if (cached !== undefined) return cached;
		const existing = this.inFlightReads.get(normalizedCacheKey);
		if (existing) return existing;

		const request = this._executeRequest(path, { method, body, retry })
				.then((value) => {
					if (cacheSeconds > 0) {
						this._pruneReadCache();
						this.readCache.set(normalizedCacheKey, {
							value,
							expiresAt: Date.now() + cacheSeconds * 1000,
							path,
						});
					}
					return value;
				})
			.finally(() => this.inFlightReads.delete(normalizedCacheKey));
		this.inFlightReads.set(normalizedCacheKey, request);
		return request;
	}

	async _read(path, { body = null, cacheKey = null, cacheSeconds = this.readCacheSeconds } = {}) {
		return this._request(path, {
			method: body == null ? 'GET' : 'POST',
			body,
			cacheKey: cacheKey || `${path}:${body == null ? '' : JSON.stringify(body)}`,
			cacheSeconds,
			retry: true,
		});
	}

	async _write(path, body = null, method = 'POST') {
		const result = await this._request(path, {
			method,
			body,
			retry: false,
		});
		this._invalidateReadCache(path);
		return result;
	}

	_query(path, values = {}) {
		const query = new URLSearchParams();
		for (const [key, value] of Object.entries(values)) {
			if (value != null && value !== '') query.set(key, String(value));
		}
		const encoded = query.toString();
		return encoded ? `${path}?${encoded}` : path;
	}

	_normalizeIds(ids, { fieldName = 'id', minimum = 0 } = {}) {
		if (!Array.isArray(ids)) throw new TypeError('ids must be an array');
		return [...new Set(ids.map((id) => requireId(id, fieldName, minimum)))];
	}

	// Worker へのバッチ取得は batchMaxItems 件ずつに分け、同時実行数を
	// 抑えながら重ねて集める。結果の順序は入力順のまま保つ。
	async _fetchBatched(ids, fetchChunk, batchSize = this.batchMaxItems) {
		const chunks = [];
		for (let offset = 0; offset < ids.length; offset += batchSize) {
			chunks.push(ids.slice(offset, offset + batchSize));
		}
		const fetched = new Array(chunks.length);
		let nextIndex = 0;
		const worker = async () => {
			while (nextIndex < chunks.length) {
				const index = nextIndex;
				nextIndex += 1;
				fetched[index] = await fetchChunk(chunks[index]);
			}
		};
		await Promise.all(
			Array.from({ length: Math.min(4, chunks.length) }, () => worker()),
		);
		const results = [];
		for (const chunk of fetched) {
			if (Array.isArray(chunk)) results.push(...chunk);
		}
		return results;
	}

	_limit(value, fallback = 20, maximum = 100) {
		return boundedInteger(value, fallback, 1, maximum);
	}

	_offset(value) {
		return boundedInteger(value, 0, 0, 1000000);
	}

	async createSession(userId, meta = {}) {
		assertOrdinaryUserId(userId);
		const session = await this._write('/sessions', {
			userId: requireId(userId, 'userId'),
			...meta,
		});
		return mapSession(session);
	}

	async getSessionByToken(token) {
		if (!token) return null;
		const session = await this._read(`/sessions/token/${encodeURIComponent(String(token))}`, { cacheSeconds: 0 });
		return mapSession(session);
	}

	async getUserBySessionToken(token) {
		if (!token) return null;
		const result = await this._read(`/sessions/token-user/${encodeURIComponent(String(token))}`, { cacheSeconds: 0 });
		return normalizeUser(result?.user || result);
	}

	async invalidateSession(token) {
		if (!token) return false;
		const result = await this._write('/sessions/invalidate', { token: String(token) });
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	async getUserSessions(userId) {
		const sessions = await this._read(`/users/${requireId(userId, 'userId')}/sessions`, { cacheSeconds: 0 });
		return Array.isArray(sessions) ? sessions.map(mapSession) : [];
	}

	async invalidateAllSessions(userId) {
		const result = await this._write(`/users/${requireId(userId, 'userId')}/sessions/invalidate-all`);
		return Number(result?.count ?? result ?? 0);
	}

	async invalidateSessionsByIp(userId, ipHash) {
		const result = await this._write(`/users/${requireId(userId, 'userId')}/sessions/invalidate-ip`, {
			ipHash: String(ipHash),
		});
		return Number(result?.count ?? result ?? 0);
	}

	async trustLoginIp(userId, { ipHash, ipMasked }) {
		return this._write(`/users/${requireId(userId, 'userId')}/trusted-ips`, {
			ipHash: String(ipHash),
			ipMasked: ipMasked || '不明なIPアドレス',
		});
	}

	async getTrustedLoginIp(userId, ipHash) {
		return this._read(`/users/${requireId(userId, 'userId')}/trusted-ips/${encodeURIComponent(String(ipHash))}`, { cacheSeconds: 0 });
	}

	async countTrustedLoginIps(userId) {
		const result = await this._read(`/users/${requireId(userId, 'userId')}/trusted-ips/count`, { cacheSeconds: 0 });
		return Number(result?.count ?? result ?? 0);
	}

	async revokeTrustedLoginIp(userId, ipHash) {
		const result = await this._write(`/users/${requireId(userId, 'userId')}/trusted-ips/${encodeURIComponent(String(ipHash))}/revoke`);
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	async listTrustedLoginIps(userId) {
		const records = await this._read(`/users/${requireId(userId, 'userId')}/trusted-ips`, { cacheSeconds: 0 });
		return Array.isArray(records) ? records : [];
	}

	async createLoginApproval(approvalData) {
		const approval = await this._write('/login-approvals', approvalData);
		return mapLoginApproval(approval);
	}

	async getLoginApproval(id) {
		if (!id) return null;
		const approval = await this._read(`/login-approvals/${encodeURIComponent(String(id))}`, { cacheSeconds: 0 });
		return mapLoginApproval(approval);
	}

	async getLoginApprovalByPollToken(id, pollTokenHash) {
		if (!id || !pollTokenHash) return null;
		// 承認画面が約2秒ごとポーリングするため、`_write`（全 read キャッシュを消す）は使わない。
		const approval = await this._read(`/login-approvals/${encodeURIComponent(String(id))}/poll`, {
			body: { pollTokenHash: String(pollTokenHash) },
			cacheSeconds: 0,
		});
		return mapLoginApproval(approval);
	}

	async decideLoginApproval(userId, id, decision) {
		const approval = await this._write(`/login-approvals/${encodeURIComponent(String(id))}/decision`, {
			userId: requireId(userId, 'userId'),
			decision: String(decision),
		});
		return mapLoginApproval(approval);
	}

	async consumeLoginApproval(id, pollTokenHash) {
		const approval = await this._write(`/login-approvals/${encodeURIComponent(String(id))}/consume`, {
			pollTokenHash: String(pollTokenHash),
		});
		return mapLoginApproval(approval);
	}

	async getPendingLoginApproval(userId, ipHash) {
		const approval = await this._read('/login-approvals/pending', {
			body: { userId: requireId(userId, 'userId'), ipHash: String(ipHash) },
			cacheSeconds: 0,
		});
		return mapLoginApproval(approval);
	}

	async rotateLoginApprovalPollToken(id, pollTokenHash) {
		const approval = await this._write(`/login-approvals/${encodeURIComponent(String(id))}/rotate-poll-token`, {
			pollTokenHash: String(pollTokenHash),
		});
		return mapLoginApproval(approval);
	}

	async createDeviceLoginRequest(requestData) {
		const request = await this._write('/device-login-requests', requestData);
		return mapDeviceLoginRequest(request);
	}

	async getDeviceLoginRequest(id) {
		if (!id) return null;
		const request = await this._read(`/device-login-requests/${encodeURIComponent(String(id))}`, { cacheSeconds: 0 });
		return mapDeviceLoginRequest(request);
	}

	async getDeviceLoginRequestByPollToken(id, pollTokenHash) {
		if (!id || !pollTokenHash) return null;
		const request = await this._read(`/device-login-requests/${encodeURIComponent(String(id))}/poll`, {
			body: { pollTokenHash: String(pollTokenHash) },
			cacheSeconds: 0,
		});
		return mapDeviceLoginRequest(request);
	}

	async getDeviceLoginRequestByCodeHash(codeHash) {
		if (!codeHash) return null;
		const request = await this._read('/device-login-requests/by-code', {
			body: { codeHash: String(codeHash) },
			cacheSeconds: 0,
		});
		return mapDeviceLoginRequest(request);
	}

	async decideDeviceLoginRequest(userId, id, decision) {
		const request = await this._write(`/device-login-requests/${encodeURIComponent(String(id))}/decision`, {
			userId: requireId(userId, 'userId'),
			decision: String(decision),
		});
		return mapDeviceLoginRequest(request);
	}

	async consumeDeviceLoginRequest(id, pollTokenHash) {
		const request = await this._write(`/device-login-requests/${encodeURIComponent(String(id))}/consume`, {
			pollTokenHash: String(pollTokenHash),
		});
		return mapDeviceLoginRequest(request);
	}

	// ==================== Account Recovery ====================

	async createAccountRecoveryRequest(data) {
		return mapAccountRecovery(await this._write('/account-recovery', {
			id: data.id || null,
			userId: requireId(data.userId, 'userId'),
			ipHash: String(data.ipHash),
			ipMasked: data.ipMasked || '不明なIPアドレス',
			userAgent: data.userAgent || '不明な端末',
			authProvider: String(data.authProvider || '').toLowerCase(),
			requestTokenHash: String(data.requestTokenHash),
			trustScore: Number(data.trustScore || 0),
			waitUntil: data.waitUntil,
		}));
	}

	async getAccountRecoveryRequest(id) {
		if (!id) return null;
		return mapAccountRecovery(await this._read(`/account-recovery/${encodeURIComponent(String(id))}`, { cacheSeconds: 0 }));
	}

	async getAccountRecoveryRequestByToken(id, tokenHash) {
		if (!id || !tokenHash) return null;
		// 復旧画面が長時間ポーリングするため、`_write`（全 read キャッシュを消す）は使わない。
		return mapAccountRecovery(await this._read(`/account-recovery/${encodeURIComponent(String(id))}/token-check`, {
			body: { requestTokenHash: String(tokenHash) },
			cacheSeconds: 0,
		}));
	}

	async getActiveAccountRecoveryRequest(userId, ipHash) {
		if (!ipHash) return null;
		return mapAccountRecovery(await this._read('/account-recovery/active', {
			body: {
				userId: requireId(userId, 'userId'),
				ipHash: String(ipHash),
			},
			cacheSeconds: 0,
		}));
	}

	async getOpenAccountRecoveryRequest(userId) {
		return mapAccountRecovery(await this._read(this._query('/account-recovery/open', {
			userId: requireId(userId, 'userId'),
		}), { cacheSeconds: 0 }));
	}

	async rotateAccountRecoveryToken(id, tokenHash) {
		return mapAccountRecovery(await this._write(`/account-recovery/${encodeURIComponent(String(id))}/token`, {
			requestTokenHash: String(tokenHash),
		}));
	}

	async listAccountRecoveryRequestsToNotify(cutoff, maxNotifications = null) {
		const max = Number(maxNotifications);
		const requests = await this._read(this._query('/account-recovery/waiting', {
			mode: 'notify',
			cutoff: new Date(cutoff).toISOString(),
			maxNotifications: Number.isFinite(max) && max > 0 ? Math.trunc(max) : undefined,
		}), { cacheSeconds: 0 });
		return (Array.isArray(requests) ? requests : []).map(mapAccountRecovery);
	}

	async markAccountRecoveryNotified(id, notifiedAt) {
		await this._write(`/account-recovery/${encodeURIComponent(String(id))}/notified`, {
			notifiedAt: new Date(notifiedAt || Date.now()).toISOString(),
		});
	}

	async listDueAccountRecoveryRequests(now) {
		const requests = await this._read(this._query('/account-recovery/waiting', {
			mode: 'due',
			cutoff: new Date(now).toISOString(),
		}), { cacheSeconds: 0 });
		return (Array.isArray(requests) ? requests : []).map(mapAccountRecovery);
	}

	async decideAccountRecoveryRequest(userId, id, decision) {
		return mapAccountRecovery(await this._write(`/account-recovery/${encodeURIComponent(String(id))}/decision`, {
			userId: requireId(userId, 'userId'),
			decision: String(decision),
		}));
	}

	async expireAccountRecoveryRequest(id) {
		return mapAccountRecovery(await this._write(`/account-recovery/${encodeURIComponent(String(id))}/expire`, {}));
	}

	async approveDueAccountRecoveryRequest(id, decidedBy = 'timeout') {
		return mapAccountRecovery(await this._write(`/account-recovery/${encodeURIComponent(String(id))}/approve-due`, {
			decidedBy: String(decidedBy),
		}));
	}

	async consumeAccountRecoveryRequest(id, tokenHash) {
		return mapAccountRecovery(await this._write(`/account-recovery/${encodeURIComponent(String(id))}/consume`, {
			requestTokenHash: String(tokenHash),
		}));
	}

	async blockLoginIp(userId, { ipHash, ipMasked, reason = null, sourceRecoveryId = null } = {}) {
		return this._write('/blocked-login-ips', {
			userId: requireId(userId, 'userId'),
			ipHash: String(ipHash),
			ipMasked: ipMasked || '不明なIPアドレス',
			reason,
			sourceRecoveryId,
		});
	}

	async getBlockedLoginIp(userId, ipHash) {
		if (!ipHash) return null;
		// ログイン試行ごとに呼ばれる照会なので、書き込みではなく読み取り専用の GET にする。
		return this._read(`/users/${requireId(userId, 'userId')}/blocked-login-ips/${encodeURIComponent(String(ipHash))}`, { cacheSeconds: 0 });
	}

	async listBlockedLoginIps(userId) {
		const records = await this._read(`/users/${requireId(userId, 'userId')}/blocked-login-ips`, { cacheSeconds: 0 });
		return Array.isArray(records) ? records : [];
	}

	async unblockLoginIp(userId, ipHash) {
		if (!ipHash) return false;
		const result = await this._write(`/users/${requireId(userId, 'userId')}/blocked-login-ips/${encodeURIComponent(String(ipHash))}/unblock`);
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	// D1 は複数の連携プロバイダーを保持しないため、プロバイダーの無効化は行わない。
	async revokeAuthProvider(userId, provider) {
		const targetId = requireId(userId, 'userId');
		const normProvider = String(provider || '').toLowerCase();
		if (!normProvider) return { revoked: false, reason: 'invalid_provider' };

		const linkedProviders = await this.getUserAuthProviders(targetId);
		const remaining = linkedProviders.filter((p) => String(p.provider).toLowerCase() !== normProvider);
		if (linkedProviders.length <= 1 || remaining.length < 1) {
			return { revoked: false, reason: 'last_provider' };
		}

		await this._write(this._query(`/users/${targetId}/auth-providers`, { provider: normProvider }), null, 'DELETE');

		const user = await this.getUserById(targetId);
		const fallback = remaining[0];
		const updates = {};
		if (normProvider === 'scratch' && user?.scid) updates.scid = null;
		// primaryの外部IDが残ると、連携解除後も同じプロバイダーで再ログインできてしまうため無効化する。
		if (user && String(user.auth_provider || '').toLowerCase() === normProvider) {
			updates.auth_provider = String(fallback.provider).toLowerCase();
			updates.external_id = null;
			updates.provider_domain = null;
			updates.external_profile = fallback.providerProfile || {};
		}
		if (Object.keys(updates).length > 0) {
			await this._write(`/users/${targetId}/auth-identity`, updates);
		}

		return {
			revoked: true,
			provider: normProvider,
			remainingProviders: remaining.map((p) => p.provider),
		};
	}

	async createBotToken(userId, tokenId, tokenHash, name) {
		return this._write(`/users/${requireId(userId, 'userId')}/bot-tokens`, {
			tokenId: String(tokenId),
			tokenHash: String(tokenHash),
			name: String(name || ''),
		});
	}

	async getBotTokenById(tokenId) {
		if (!tokenId) return null;
		return this._read(`/bot-tokens/${encodeURIComponent(String(tokenId))}`, { cacheSeconds: 0 });
	}

	async getUserBotTokens(userId) {
		const tokens = await this._read(`/users/${requireId(userId, 'userId')}/bot-tokens`, { cacheSeconds: 0 });
		return Array.isArray(tokens) ? tokens : [];
	}

	async revokeBotToken(userId, tokenId) {
		const result = await this._write(`/users/${requireId(userId, 'userId')}/bot-tokens/${encodeURIComponent(String(tokenId))}/revoke`);
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	async updateBotTokenLastUsed(tokenId) {
		await this._write(`/bot-tokens/${encodeURIComponent(String(tokenId))}/last-used`);
	}

	// ==================== Authorized Apps (NyaitterAuth) ====================

	async createAuthorizedApp(userId, appId, appTokenHash, appName, appIconUrl, scopes, accessTokenId = null, accessTokenHash = null) {
		return mapAuthorizedApp(await this._write(`/users/${requireId(userId, 'userId')}/authorized-apps`, {
			appId: String(appId),
			appTokenHash: String(appTokenHash),
			appName: String(appName),
			appIconUrl: appIconUrl ? String(appIconUrl) : null,
			scopes: Array.isArray(scopes) ? scopes : [],
			accessTokenId: accessTokenId ? String(accessTokenId) : null,
			accessTokenHash: accessTokenHash ? String(accessTokenHash) : null,
		}));
	}

	async getAuthorizedAppByUserAndAppToken(userId, appId, appTokenHash) {
		return mapAuthorizedApp(await this._read(`/users/${requireId(userId, 'userId')}/authorized-apps/lookup?appId=${encodeURIComponent(String(appId))}&appTokenHash=${encodeURIComponent(String(appTokenHash))}`, { cacheSeconds: 0 }));
	}

	async getAuthorizedAppByAccessTokenId(accessTokenId) {
		if (!accessTokenId) return null;
		return mapAuthorizedApp(await this._read(`/authorized-apps/by-token/${encodeURIComponent(String(accessTokenId))}`, { cacheSeconds: 0 }));
	}

	async getUserAuthorizedApps(userId) {
		const apps = await this._read(`/users/${requireId(userId, 'userId')}/authorized-apps`, { cacheSeconds: 0 });
		return Array.isArray(apps) ? apps.map((app) => mapAuthorizedApp(app)) : [];
	}

	async getAuthorizedAppById(id, userId = null) {
		const query = userId !== null ? `?userId=${encodeURIComponent(String(userId))}` : '';
		return mapAuthorizedApp(await this._read(`/authorized-apps/${encodeURIComponent(String(id))}${query}`, { cacheSeconds: 0 }));
	}

	async updateAuthorizedAppScopes(id, userId, scopes, accessTokenId = null, accessTokenHash = null) {
		return mapAuthorizedApp(await this._write(`/authorized-apps/${encodeURIComponent(String(id))}/scopes`, {
			userId: userId !== null ? Number(userId) : undefined,
			scopes: Array.isArray(scopes) ? scopes : [],
			accessTokenId: accessTokenId ? String(accessTokenId) : null,
			accessTokenHash: accessTokenHash ? String(accessTokenHash) : null,
		}));
	}

	async updateAuthorizedAppLastUsed(id) {
		await this._write(`/authorized-apps/${encodeURIComponent(String(id))}/last-used`);
		return true;
	}

	async deleteAuthorizedApp(id, userId = null) {
		const query = userId !== null ? `?userId=${encodeURIComponent(String(userId))}` : '';
		const result = await this._write(`/authorized-apps/${encodeURIComponent(String(id))}/delete${query}`);
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	async getUserByScid(scid) {
		return normalizeUser(await this._read(`/users/scid/${encodeURIComponent(String(scid))}`));
	}

	async getUserByHandleId(handleId, { fresh = false } = {}) {
		const path = `/users/handle/${encodeURIComponent(String(handleId))}`;
		return normalizeUser(fresh ? await this._request(path, { retry: true }) : await this._read(path));
	}

	async getUserById(id, { fresh = false } = {}) {
		const userId = Number(id);
		if (!isUserId(userId)) return null;
		if (fresh) return normalizeUser(await this._request(`/users/${userId}`, { retry: true }));
		return normalizeUser(await this._read(`/users/${userId}`));
	}

	async getUserByExternalId(authProvider, externalId) {
		return normalizeUser(await this._read(`/users/external/${encodeURIComponent(String(authProvider))}/${encodeURIComponent(String(externalId))}`));
	}

	// user_auth_providers を正とし、users 行にしか無い scid/primary 相当も
	// 紐づけ情報として合成して返す。
	async getGithubContributorFlags(userIds, cutoff) {
		const ids = this._normalizeIds(userIds, { fieldName: 'userId' });
		if (!ids.length) return [];
		return this._fetchBatched(ids, (chunk) => this._read('/github-contributor/flags', {
			body: { userIds: chunk, cutoff }, cacheSeconds: 0,
		}));
	}

	async getGithubContributorLinks(userId) {
		return this._read(`/github-contributor/links/${requireId(userId, 'userId')}`, { cacheSeconds: 0 });
	}

	async getDueGithubContributor(cutoff, now) {
		return this._read(this._query('/github-contributor/due', { cutoff, now }), { cacheSeconds: 0 });
	}

	async claimGithubContributorCheck(actorId, now, cutoff, lease) {
		return (await this._write('/github-contributor/claim', { actorId, now, cutoff, lease })).lease ?? null;
	}

	async finishGithubContributorCheck(actorId, lease, eligible, now) {
		await this._write('/github-contributor/finish', { actorId, lease, eligible, now });
	}

	async getUserAuthProviders(userId) {
		const targetId = requireId(userId, 'userId');
		const user = await this.getUserById(targetId);
		if (!user) return [];

		const raw = await this._read(`/users/${targetId}/auth-providers`, { cacheSeconds: 0 });
		const records = (Array.isArray(raw) ? raw : []).map((r) => ({
			id: r.id,
			userId: Number(r.userId ?? r.user_id ?? targetId),
			provider: r.provider,
			providerUserId: r.providerUserId ?? r.provider_user_id,
			providerProfile: typeof r.providerProfile === 'string'
				? JSON.parse(r.providerProfile)
				: (r.providerProfile || {}),
			createdAt: r.createdAt || r.created_at || null,
		}));

		const hasScratch = records.some((r) => String(r.provider).toLowerCase() === 'scratch');
		if (!hasScratch && user.scid) {
			records.unshift({
				id: 0,
				userId: targetId,
				provider: 'scratch',
				providerUserId: user.scid,
				providerProfile: { username: user.scid },
				isPrimary: records.length === 0,
				createdAt: user.created_at || user.createdAt || new Date(),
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
				createdAt: user.created_at || user.createdAt || new Date(),
			});
		}

		return records;
	}

	async _findLinkedAuthProvider(userId, normProvider, normUserId) {
		const raw = await this._read(`/users/${requireId(userId, 'userId')}/auth-providers`, { cacheSeconds: 0 });
		if (!Array.isArray(raw)) return null;
		return raw.find((r) => String(r.provider).toLowerCase() === normProvider
			&& String(r.providerUserId ?? r.provider_user_id).toLowerCase() === normUserId.toLowerCase()) || null;
	}

	// 認証プロバイダの紐づけ行そのものを返す（保存済みプロファイルが必要な
	// 検証フロー用）。紐づけ行が無い場合は users 側の主方式としての保存分も見る。
	async getAuthProviderRecord(provider, providerUserId) {
		if (!provider || providerUserId == null) return null;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();
		if (!normProvider || !normUserId) return null;

		const user = await this.findUserByAuthProvider(normProvider, normUserId);
		if (!user) return null;

		const linked = await this._findLinkedAuthProvider(user.id, normProvider, normUserId);
		if (linked) {
			let profile = linked.providerProfile ?? linked.provider_profile;
			if (typeof profile === 'string') {
				try { profile = JSON.parse(profile); } catch (_) { profile = {}; }
			}
			return {
				userId: Number(linked.userId ?? linked.user_id ?? user.id),
				providerProfile: profile || {},
			};
		}

		if (String(user.auth_provider || '').toLowerCase() === normProvider && String(user.external_id) === normUserId) {
			return { userId: Number(user.id), providerProfile: user.external_profile || {} };
		}
		return null;
	}

	async updateAuthProviderProfile(provider, providerUserId, providerProfile) {
		if (!provider || providerUserId == null) return;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();
		if (!normProvider || !normUserId) return;

		const user = await this.findUserByAuthProvider(normProvider, normUserId);
		if (!user) return;
		const targetId = requireId(user.id, 'userId');

		const linked = await this._findLinkedAuthProvider(targetId, normProvider, normUserId);
		if (linked) {
			await this._write(`/users/${targetId}/auth-providers`, {
				provider: normProvider,
				providerUserId: normUserId,
				providerProfile: providerProfile || {},
			});
			return;
		}

		if (String(user.auth_provider || '').toLowerCase() === normProvider && String(user.external_id) === normUserId) {
			await this._write(`/users/${targetId}/auth-identity`, { external_profile: providerProfile || {} });
		}
	}

	async findUserByAuthProvider(provider, providerUserId) {
		if (!provider || providerUserId == null) return null;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();
		if (!normProvider || !normUserId) return null;
		return normalizeUser(await this._read(
			`/users/auth-provider/${encodeURIComponent(normProvider)}/${encodeURIComponent(normUserId)}`,
			{ cacheSeconds: 0 },
		));
	}

	async linkAuthProvider(userId, provider, providerUserId, providerProfile = {}) {
		const targetId = requireId(userId, 'userId');
		const user = await this.getUserById(targetId);
		if (!user) throw new Error('ユーザーが見つかりません。');

		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();
		const alreadyLinked = () => {
			const error = new Error('この認証情報は既に他のアカウントに紐付けられています。');
			error.status = 409;
			error.code = 'auth_provider_already_linked';
			return error;
		};
		if (!normProvider || !normUserId) throw alreadyLinked();

		const existingUser = await this.findUserByAuthProvider(normProvider, normUserId);
		if (existingUser && Number(existingUser.id) !== targetId) throw alreadyLinked();

		const record = await this._write(`/users/${targetId}/auth-providers`, {
			provider: normProvider,
			providerUserId: normUserId,
			providerProfile: providerProfile || {},
		});
		return {
			id: record?.id ?? 0,
			userId: Number(record?.userId ?? record?.user_id ?? targetId),
			provider: record?.provider || normProvider,
			providerUserId: record?.providerUserId ?? record?.provider_user_id ?? normUserId,
			providerProfile: record?.providerProfile || record?.provider_profile || providerProfile || {},
			createdAt: record?.createdAt || record?.created_at || user.created_at || user.createdAt || new Date(),
		};
	}

	async unlinkAuthProvider(userId, provider, providerUserId = null) {
		const targetId = requireId(userId, 'userId');
		const user = await this.getUserById(targetId);
		if (!user) throw new Error('ユーザーが見つかりません。');

		const normProvider = String(provider).toLowerCase();
		const linkedProviders = await this.getUserAuthProviders(targetId);
		if (linkedProviders.length <= 1) {
			const err = new Error('最後のログイン方法を解除することはできません。アカウントには最低1つのログイン方法が必要です。');
			err.status = 400;
			err.code = 'cannot_unlink_last_provider';
			throw err;
		}

		const wantedId = providerUserId == null ? null : String(providerUserId).toLowerCase();
		const match = linkedProviders.find((record) => String(record.provider).toLowerCase() === normProvider
			&& (wantedId == null || String(record.providerUserId).toLowerCase() === wantedId));
		if (!match) return { success: true, deleted: false };

		await this._write(
			this._query(`/users/${targetId}/auth-providers`, { provider: normProvider, providerUserId }),
			null,
			'DELETE',
		);
		return { success: true, deleted: true };
	}

	async createUser(userData) {
		if (userData.auth_provider === "system") throw new Error("System accounts are reserved");
		return normalizeUser(await this._write('/users', userData));
	}

	async searchUsers(query, limit = 20, offset = 0, { cursor = null, withNextCursor = false, excludeSearchExcluded = false } = {}) {
		const raw = await this._read(this._query('/users/search', {
			q: String(query || ''),
			limit: this._limit(limit),
			offset: Math.max(Number(offset) || 0, 0),
			cursor: cursor || undefined,
			withNextCursor: withNextCursor ? 'true' : undefined,
			excludeSearchExcluded: excludeSearchExcluded ? 'true' : undefined,
		}));
		if (withNextCursor && raw && typeof raw === 'object' && !Array.isArray(raw)) {
			return {
				users: Array.isArray(raw.users) ? raw.users : [],
				has_more: !!raw.has_more,
				next_cursor: raw.next_cursor || null,
			};
		}
		return Array.isArray(raw) ? raw : (raw?.users || []);
	}

	async getUsersByIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number).filter(isUserId))];
		if (ids.length === 0) return [];
		const users = await this._fetchBatched(ids, (chunk) => this._read('/users/batch', { body: { ids: chunk } }));
		return users.map(normalizeUser).filter(Boolean);
	}

	// おすすめの年齢近接専用に、id と推定年齢だけを軽量に引く。
	async getUserAgeEstimatesByIds(userIds) {
		const ids = this._normalizeIds(userIds);
		if (ids.length === 0) return new Map();
		try {
			const users = await this._fetchBatched(ids, async (chunk) => {
				const raw = await this._read('/users/age-estimates', { body: { ids: chunk }, cacheSeconds: 0 });
				if (!raw || typeof raw !== 'object') throw new Error('Malformed age estimates response');
				const list = Array.isArray(raw) ? raw : (raw?.users || []);
				if (!Array.isArray(list)) throw new Error('Malformed age estimates response');
				return list;
			});
			return new Map(users
				.filter((user) => user?.age_estimate != null)
				.map((user) => [Number(user.id), Number(user.age_estimate)]));
		} catch (_) {
			// 旧ワーカーには専用エンドポイントが無いため、全行取得へ後退する。
			const users = await this.getUsersByIds(ids);
			return new Map(users
				.filter((user) => user?.age_estimate != null)
				.map((user) => [Number(user.id), Number(user.age_estimate)]));
		}
	}

	async getPostAuthorsByIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number).filter(isUserId))];
		if (ids.length === 0) return [];
		const users = await this._fetchBatched(ids, (chunk) => this._read('/users/batch', {
			body: { ids: chunk, projection: 'post_author' },
		}));
		return users.map(normalizeUser).filter(Boolean);
	}

	async getUsersByHandleIds(handleIds) {
		const handles = [...new Set((Array.isArray(handleIds) ? handleIds : [])
			.map((handle) => String(handle || '').trim().toLowerCase())
			.filter(Boolean))];
		if (handles.length === 0) return [];
		const users = await this._fetchBatched(handles, (chunk) => this._read('/users/by-handles', {
			body: { handleIds: chunk },
			cacheSeconds: 0,
		}));
		return users.map(normalizeUser).filter(Boolean);
	}

	async getUsersPresenceByIds(userIds) {
		const ids = this._normalizeIds(userIds);
		if (ids.length === 0) return [];
		const rows = await this._fetchBatched(ids, (chunk) => this._read('/users/presence/batch', {
			body: { ids: chunk },
			cacheSeconds: 0,
		}));
		const byId = new Map();
		for (const row of rows) {
			if (!row || !Number.isSafeInteger(Number(row.id))) continue;
			const id = Number(row.id);
			byId.set(id, {
				id,
				lock: Boolean(row.lock),
				settings: {
					presence_status: row.settings?.presence_status,
					presence_text: row.settings?.presence_text,
				},
			});
		}
		return ids.map((id) => byId.get(id)).filter(Boolean);
	}

	async getUsersBlockListsByIds(userIds) {
		const ids = this._normalizeIds(userIds);
		if (ids.length === 0) return [];
		const rows = await this._fetchBatched(ids, (chunk) => this._read('/users/block-lists/batch', {
			body: { ids: chunk },
			cacheSeconds: 0,
		}));
		const byId = new Map();
		for (const row of rows) {
			if (!row || !Number.isSafeInteger(Number(row.id))) continue;
			const id = Number(row.id);
			byId.set(id, {
				id,
				block: Array.isArray(row.block) ? row.block.map(Number).filter((b) => Number.isSafeInteger(b) && b > 0) : [],
				imposter_parent_id: Number(row.imposter_parent_id) || null,
				imposter_member_ids: Array.isArray(row.imposter_member_ids)
					? row.imposter_member_ids.map(Number).filter((m) => Number.isSafeInteger(m) && m > 0)
					: [],
			});
		}
		return ids.map((id) => byId.get(id)).filter(Boolean);
	}

	async getUsersByFlag(flag) {
		if (!['admin', 'verify'].includes(flag)) return [];
		const users = await this._read(`/users/by-flag?field=${encodeURIComponent(flag)}`, { cacheSeconds: 0 });
		return Array.isArray(users) ? users.map(normalizeUser).filter(Boolean) : [];
	}

	async getRecommendedUsers(limit = 3, excludedUserId = null) {
		const normalizedLimit = Math.min(Math.max(Number(limit) || 3, 1), 100);
		const exclusion = excludedUserId != null && Number.isSafeInteger(Number(excludedUserId))
			? `&excludedUserId=${encodeURIComponent(String(Number(excludedUserId)))}`
			: '';
		const users = await this._read(`/users/recommended?limit=${normalizedLimit}${exclusion}`, { cacheSeconds: 0 });
		return Array.isArray(users) ? users.map(normalizeUser).filter(Boolean) : [];
	}

	async setAdminRequestExcluded(userId, excluded) {
		return normalizeUser(await this._write(`/users/${requireId(userId, 'userId')}/admin-request-exclusion`, { excluded }));
	}

	async getImposterUsers() {
		const users = await this._read('/users/imposters', { cacheSeconds: 0 });
		return Array.isArray(users) ? users.map(normalizeUser).filter(Boolean) : [];
	}

	async getImpostersByParentId(parentId) {
		const id = Number(parentId);
		if (!Number.isSafeInteger(id) || id <= 0) return [];
		const users = await this._read(`/users/imposters/by-parent/${id}`, { cacheSeconds: 0 });
		return Array.isArray(users) ? users.map(normalizeUser).filter(Boolean) : [];
	}

	async getImpostersRelatedToUserIds(userIds) {
		const ids = this._normalizeIds(userIds);
		if (ids.length === 0) return [];
		const users = [];
		for (let offset = 0; offset < ids.length; offset += 500) {
			const chunk = await this._read('/users/imposters/related', {
				body: { ids: ids.slice(offset, offset + 500) },
				cacheSeconds: 0,
			});
			if (Array.isArray(chunk)) users.push(...chunk.map(normalizeUser).filter(Boolean));
		}
		return users;
	}

	async getUsersAndSessionsByTokens(tokens) {
		const safeTokens = [...new Set((tokens || []).map(String).filter(Boolean))];
		if (safeTokens.length === 0) return [];
		const result = await this._read('/sessions/users-by-tokens', {
			body: { tokens: safeTokens },
			cacheSeconds: 0,
		});
		return Array.isArray(result) ? result.map((item) => ({
			session: item.session,
			user: normalizeUser(item.user),
		})).filter((item) => item.session && item.user) : [];
	}

	async getUserStatus(userId) {
		return this._read(`/users/${requireId(userId, 'userId')}/status`, { cacheSeconds: 0 });
	}

	async setUserStatus(userId, status) {
		return this._write(`/users/${requireId(userId, 'userId')}/status`, status);
	}

	async beginAccountOperation(userId, operation) {
		assertOrdinaryUserId(userId);
		return normalizeUser(await this._write(
			`/users/${requireId(userId, 'userId')}/account-operation/begin`,
			{ operation },
		));
	}

	async finishAccountOperation(userId, operation) {
		return normalizeUser(await this._write(
			`/users/${requireId(userId, 'userId')}/account-operation/finish`,
			{ operation },
		));
	}

	async getAccountAttachmentKeys(userId) {
		const keys = await this._read(`/users/${requireId(userId, 'userId')}/account/attachments`, { cacheSeconds: 0 });
		return Array.isArray(keys) ? keys.filter((key) => typeof key === 'string') : [];
	}

	async deleteAccount(userId) {
		assertOrdinaryUserId(userId);
		await this._assertDesignatedImageCustody();
		const result = await this._write(`/users/${requireId(userId, 'userId')}/account/delete`);
		return result === true || Boolean(result?.success);
	}

	async updateUserLastActiveAt(userId) {
		const result = await this._write(`/users/${requireId(userId, 'userId')}/activity-touch`, {});
		return result === true || Boolean(result?.success);
	}

	async findIdleAccountCandidates({ inactiveBefore, noEngagementBefore, batchSize = 20 } = {}) {
		const rows = await this._write('/maintenance/idle-candidates', {
			inactiveBefore, noEngagementBefore, batchSize,
		});
		if (!Array.isArray(rows)) return [];
		return rows.map((row) => ({ id: Number(row.id), lastActivityAt: row.lastActivityAt || row.last_activity_at || null }));
	}

	async updateUserProfile(userId, profileData) {
		return normalizeUser(await this._write(
			`/users/${requireId(userId, 'userId')}/profile`,
			profileData,
		));
	}

	async recordPostAgeEstimate(postId, userId, band) {
		if (!['under13', '13-15', '16-17', '18-24', '25-34', '35over'].includes(band)) return null;
		return this._write(`/posts/${requireId(postId, 'postId', 1)}/age-estimate`, {
			userId: requireId(userId, 'userId'),
			band,
		});
	}

	async getPostAgeBands(userId, limit = 50) {
		const result = await this._read(this._query(
			`/users/${requireId(userId, 'userId')}/age-estimates`,
			{ limit: Math.max(1, Math.min(Number(limit) || 50, 500)) },
		), { cacheSeconds: 0 });
		return Array.isArray(result?.bands) ? result.bands : [];
	}

	async updateUserAgeEstimate(userId, fields = {}) {
		const sanitized = { ...fields };
		if (sanitized.ageEstimate != null) {
			const estimate = Number(sanitized.ageEstimate);
			if (!Number.isFinite(estimate) || estimate < 0 || estimate > 120) delete sanitized.ageEstimate;
			else sanitized.ageEstimate = estimate;
		}
		if (sanitized.ageSource !== undefined && !['post', 'ondevice', 'api'].includes(sanitized.ageSource)) {
			sanitized.ageSource = null;
		}
		return normalizeUser(await this._write(
			`/users/${requireId(userId, 'userId')}/age-estimate`,
			sanitized,
		));
	}

	async toggleFollow(followerId, followingId) {
		try {
			return await this._write(`/users/${requireId(followingId, 'followingId')}/follow`, {
				followerId: requireId(followerId, 'followerId'),
			});
		} catch (error) {
			if (error?.status === 400 || error?.status === 404) {
				throw Object.assign(
					new Error(error.status === 404 ? 'User not found' : 'Cannot follow yourself'),
					{ statusCode: error.status },
				);
			}
			throw error;
		}
	}

	async toggleBlock(userId, targetUserId) {
		const uid = requireId(userId, 'userId');
		const tid = requireId(targetUserId, 'targetUserId');
		try {
			const res = await this._write(`/users/${tid}/block`, {
				userId: uid,
			});
			if (res && typeof res.blocked === 'boolean') {
				return res;
			}
		} catch (_) {
			// Fallback to manual update below
		}

		const user = await this.getUserById(uid);
		if (!user) throw Object.assign(new Error('User not found'), { statusCode: 400 });
		const currentBlock = normalizeBlockList(user.block, uid);
		const isBlocked = currentBlock.includes(tid);
		const newBlock = isBlocked
			? currentBlock.filter((id) => id !== tid)
			: [...currentBlock, tid];
		const normalized = normalizeBlockList(newBlock, uid);
		await this.updateUserProfile(uid, { block: normalized });
		return {
			blocked: !isBlocked,
			block: normalized,
		};
	}

	async toggleMute(userId, targetUserId) {
		const uid = requireId(userId, 'userId');
		const tid = requireId(targetUserId, 'targetUserId');
		if (uid === tid) {
			throw Object.assign(new Error('Cannot mute yourself'), { statusCode: 400 });
		}
		const res = await this._write(`/users/${tid}/mute`, { userId: uid });
		return {
			muted: Boolean(res?.muted),
			mute: (Array.isArray(res?.mute) ? res.mute : []).map(Number).filter(Number.isInteger),
		};
	}

	async getMuteIds(userId) {
		const res = await this._read(`/users/${requireId(userId, 'userId')}/mutes`, { cacheSeconds: 0 });
		return (Array.isArray(res?.mute) ? res.mute : []).map(Number).filter(Number.isInteger);
	}

	async _muteRelationships(userId, candidateIds) {
		const ids = [...new Set((candidateIds || []).map(Number).filter(Number.isInteger))];
		if (ids.length === 0) return { muted_ids: [], muter_ids: [] };
		const res = await this._write('/users/mute-relationships', {
			userId: requireId(userId, 'userId'),
			candidateIds: ids,
		});
		return {
			muted_ids: (Array.isArray(res?.muted_ids) ? res.muted_ids : []).map(Number).filter(Number.isInteger),
			muter_ids: (Array.isArray(res?.muter_ids) ? res.muter_ids : []).map(Number).filter(Number.isInteger),
		};
	}

	async findMutedTargetIds(userId, targetIds) {
		return (await this._muteRelationships(userId, targetIds)).muted_ids;
	}

	async findMuterIds(targetId, candidateIds) {
		return (await this._muteRelationships(targetId, candidateIds)).muter_ids;
	}

	async isFollowing(followerId, followingId) {
		const result = await this._read(this._query(`/users/${requireId(followingId, 'followingId')}/is-following`, {
			followerId: requireId(followerId, 'followerId'),
		}), { cacheSeconds: 0 });
		return typeof result === 'boolean' ? result : !!result?.following;
	}

	async dislikePost(userId, postId) {
		const result = await this._write(`/posts/${requireId(postId, 'postId')}/dislike`, {
			userId: requireId(userId, 'userId'),
		});
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	async _getFollowPage(section, userId, limit, offset, { cursor, withNextCursor, terms = [] }) {
		// The current worker ignores q. Never substitute an unfiltered page.
		if (terms.length) throw Object.assign(new Error('Relationship search unavailable on D1'), { statusCode: 503 });
		const raw = await this._read(this._query(`/users/${requireId(userId, 'userId')}/${section}`, {
			limit: this._limit(limit, 100, 500),
			offset: this._offset(offset),
			cursor: cursor || undefined,
			withNextCursor: withNextCursor ? 'true' : undefined,
		}), { cacheSeconds: 0 });
		if (withNextCursor && raw && typeof raw === 'object' && !Array.isArray(raw)) {
			return {
				users: Array.isArray(raw.users) ? raw.users : [],
				has_more: !!raw.has_more,
				next_cursor: raw.next_cursor || null,
			};
		}
		return Array.isArray(raw) ? raw : (raw?.users || []);
	}

	async getFollowingCount(userId) {
		const res = await this._read(`/users/${requireReadUserId(userId)}/following/count`, { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	async getFollowerCount(userId) {
		const res = await this._read(`/users/${requireReadUserId(userId)}/followers/count`, { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	async getPublicProfileStats(userId) {
		const stats = await this._read(`/users/${requireReadUserId(userId)}/profile-stats`, { cacheSeconds: 0 });
		return {
			followingCount: Number(stats?.following_count ?? stats?.followingCount ?? 0),
			followerCount: Number(stats?.follower_count ?? stats?.followerCount ?? 0),
			postCount: Number(stats?.post_count ?? stats?.postCount ?? 0),
			mediaCount: Number(stats?.media_count ?? stats?.mediaCount ?? 0),
			pinnedPostId: stats?.pinned_post_id ?? stats?.pinnedPostId ?? null,
		};
	}

	async getFollowIds(userId) {
		const ids = await this._read(`/users/${requireId(userId, 'userId')}/following/ids`, { cacheSeconds: 0 });
		return Array.isArray(ids) ? ids.map(Number) : [];
	}

	async getFollowRelationshipSnapshot(userId, candidateUserIds) {
		const normalizedUserId = requireId(userId, 'userId');
		const candidateIds = this._normalizeIds(candidateUserIds, { fieldName: 'candidateUserId' })
			.filter((id) => id !== normalizedUserId);
		if (candidateIds.length === 0) return { followingIds: [], followerIds: [] };
		const followingIds = [];
		const followerIds = [];
		for (let offset = 0; offset < candidateIds.length; offset += this.batchMaxItems) {
			const result = await this._read('/users/follow-relationships', {
				body: { userId: normalizedUserId, candidateIds: candidateIds.slice(offset, offset + this.batchMaxItems) },
				cacheSeconds: 0,
			});
			if (Array.isArray(result?.following_ids ?? result?.followingIds)) {
				followingIds.push(...(result.following_ids ?? result.followingIds).map(Number).filter(Number.isInteger));
			}
			if (Array.isArray(result?.follower_ids ?? result?.followerIds)) {
				followerIds.push(...(result.follower_ids ?? result.followerIds).map(Number).filter(Number.isInteger));
			}
		}
		return { followingIds, followerIds };
	}

	// ==================== Groups ====================

	_groupPath(groupId) {
		const id = String(groupId || '').trim();
		if (!id) throw new TypeError('groupId is required');
		return encodeURIComponent(id);
	}

	async createGroup(groupData) {
		return normalizeGroup(await this._write('/groups', groupData));
	}

	async getGroupById(groupId) {
		return normalizeGroup(await this._read(`/groups/${this._groupPath(groupId)}`, { cacheSeconds: 0 }));
	}

	async getGroupsByIds(groupIds) {
		const ids = [...new Set((groupIds || []).map(String).filter(Boolean))];
		if (ids.length === 0) return [];
		const groups = await this._fetchBatched(ids, (chunk) => this._read('/groups/batch', { body: { ids: chunk }, cacheSeconds: 0 }));
		return groups.map(normalizeGroup).filter(Boolean);
	}

	async updateGroup(groupId, fields) {
		return normalizeGroup(await this._write(`/groups/${this._groupPath(groupId)}`, fields, 'PATCH'));
	}

	async deleteGroup(groupId) {
		return normalizeGroup(await this._write(`/groups/${this._groupPath(groupId)}`, undefined, 'DELETE'));
	}

	async transferGroupOwnership(groupId, newOwnerId) {
		await this._assertDesignatedImageCustody();
		return normalizeGroup(await this._write(
			`/groups/${this._groupPath(groupId)}/owner`,
			{ newOwnerId: requireId(newOwnerId, 'newOwnerId') },
			'PATCH',
		));
	}

	async getGroupsByVisibility({ query = '', visibility = ['open', 'open_invite'], limit = 20, offset = 0 } = {}) {
		const groups = await this._read(this._query('/groups', { query, visibility: Array.isArray(visibility) ? visibility.join(',') : visibility,
			limit: this._limit(limit, 20, 100), offset: Math.max(0, Number(offset) || 0) }), { cacheSeconds: 0 });
		return Array.isArray(groups) ? groups.map(normalizeGroup) : [];
	}

	async getFilteredProfileGroups(target, viewer, {groupId, hasPosts, limit, offset}) {
		return this._read(this._query(`/users/${requireReadUserId(target)}/profile-groups`, {
			viewer: requireId(viewer), group_id: groupId, has_posts: hasPosts ? '1' : undefined, limit, offset,
		}), { cacheSeconds: 0 });
	}

	async getUserGroups(userId, { status = 'active', limit = 100, offset = 0 } = {}) {
		const groups = await this._read(this._query(`/users/${requireReadUserId(userId)}/groups`, {
			status, limit: this._limit(limit, 100, 200), offset: Math.max(0, Number(offset) || 0),
		}), { cacheSeconds: 0 });
		return Array.isArray(groups) ? groups.map((group) => ({ ...normalizeGroup(group), membership: normalizeGroupMembership(group.membership) })) : [];
	}

	async getUserGroupIds(userId, { status = 'active' } = {}) {
		const ids = await this._read(this._query(`/users/${requireId(userId, 'userId')}/group-ids`, {
			status,
		}), { cacheSeconds: 0 });
		return Array.isArray(ids) ? ids.map((id) => String(id)) : [];
	}

	async getSelfGroupBadges(userId) {
		const rows = await this._read(`/users/${requireId(userId, 'userId')}/group-badges-self`, { cacheSeconds: 0 });
		return Array.isArray(rows) ? rows.map((row) => ({
			id: row.id,
			name: row.name || '',
			icon_data: row.icon_data ?? row.iconData ?? null,
			iconData: row.icon_data ?? row.iconData ?? null,
			visibility: row.visibility,
			...(row.badge_summary ? { badge_summary: row.badge_summary } : {}),
		})) : [];
	}

	async countUserGroups(userId, { status = 'active' } = {}) {
		const result = await this._read(this._query(`/users/${requireReadUserId(userId)}/groups/count`, {
			status,
		}), { cacheSeconds: 0 });
		return Number(result?.count) || 0;
	}

	async getMutualUserGroups(userId1, userId2, { limit = 100, offset = 0 } = {}) {
		const u1 = requireId(userId1, 'userId1');
		const u2 = requireId(userId2, 'userId2');
		if (u1 === u2) return this.getUserGroups(u1, { status: 'active', limit, offset });
		const groups = await this._read(this._query(`/users/${u1}/mutual-groups`, {
			targetUserId: u2,
			limit: this._limit(limit, 100, 200),
			offset: Math.max(0, Number(offset) || 0),
		}), { cacheSeconds: 0 });
		return Array.isArray(groups) ? groups.map(normalizeGroup) : [];
	}

	async countMutualUserGroups(userId1, userId2) {
		const u1 = requireId(userId1, 'userId1');
		const u2 = requireId(userId2, 'userId2');
		if (u1 === u2) return this.countUserGroups(u1, { status: 'active' });
		const result = await this._read(this._query(`/users/${u1}/mutual-groups/count`, {
			targetUserId: u2,
		}), { cacheSeconds: 0 });
		return Number(result?.count) || 0;
	}

	async getUserBootstrapData(userId, notificationLimit = 200) {
		const targetId = requireId(userId, 'userId');
		const limit = this._limit(notificationLimit, 200, 200);
		try {
			const data = await this._read(this._query(`/users/${targetId}/bootstrap`, { limit }), { cacheSeconds: 0 });
			if (data && typeof data === 'object') {
				return {
					follow: Array.isArray(data.follow) ? data.follow.map(Number).filter(Number.isInteger) : [],
					like: Array.isArray(data.like) ? data.like.map(Number).filter(Number.isInteger) : [],
					star: Array.isArray(data.star) ? data.star.map(Number).filter(Number.isInteger) : [],
					pin: data.pin != null ? Number(data.pin) : null,
					unreadCount: Number(data.unreadCount || data.unread_count || 0),
					group_badges: Array.isArray(data.group_badges) ? data.group_badges : [],
					notifications: Array.isArray(data.notifications) ? data.notifications : [],
					notificationUsers: Array.isArray(data.notificationUsers) ? data.notificationUsers.map(normalizeUser).filter(Boolean) : [],
					notificationPosts: Array.isArray(data.notificationPosts) ? data.notificationPosts.map(normalizePost).filter(Boolean) : [],
				};
			}
		} catch (_) {
			// bootstrap 取得に失敗したら、以下の個別取得へ後退する。
		}

		const [follow, like, star, pin, notifs, unreadCount, groupBadgesMap] = await Promise.all([
			this.getFollowIds(targetId),
			this.getLikeIds(targetId),
			this.getStarIds(targetId),
			this.getPinnedPostId(targetId),
			this.getNotifications(targetId, limit),
			this.getUnreadNotificationCount(targetId),
			this.getUsersGroupBadgesBatch([targetId]),
		]);
		return {
			follow, like, star, pin, unreadCount,
			group_badges: groupBadgesMap.get(targetId) || [],
			notifications: notifs,
			notificationUsers: [],
			notificationPosts: [],
		};
	}

	async getUsersGroupBadgesBatch(userIds) {
		const ids = [...new Set((userIds || []).map(Number).filter(Number.isInteger))];
		const result = new Map(ids.map((id) => [id, []]));
		// Worker の SQL は利用者 ID ごとに D1 のバインド変数を1つ使う。
		const rows = await this._fetchBatched(ids, async (chunk) => {
			try {
				const res = await this._read('/groups/user-badges-batch', { body: { user_ids: chunk }, cacheSeconds: 0 });
				if (res && res.badges) {
					return Object.entries(res.badges).map(([id, badges]) => [Number(id), Array.isArray(badges) ? badges : []]);
				}
			} catch (_) {
				// 取得できなかった範囲だけ、利用者ごとに取り直す。
			}

			return Promise.all(chunk.map(async (userId) => {
				try {
					const groups = await this.getUserGroups(userId, { status: 'active', limit: 100 });
					const badges = (groups || [])
						.filter((g) => Boolean(g.icon_data || g.iconData) && (g.visibility === 'open' || g.visibility === 'open_invite'))
						.map((g) => ({
							id: String(g.id),
							name: String(g.name || ''),
							icon_data: g.icon_data || g.iconData,
						}));
					return [userId, badges];
				} catch (_) {
					return [userId, []];
				}
			}));
		}, Math.min(this.batchMaxItems, 100));
		for (const [id, badges] of rows) result.set(id, badges);
		return result;
	}

	async createGroupRole(roleData) {
		return normalizeGroupRole(await this._write(`/groups/${this._groupPath(roleData.groupId)}/roles`, roleData));
	}

	async getGroupRoles(groupId) {
		const roles = await this._read(`/groups/${this._groupPath(groupId)}/roles`, { cacheSeconds: 0 });
		return Array.isArray(roles) ? roles.map(normalizeGroupRole) : [];
	}

	async getGroupRoleById(groupId, roleId) {
		if (roleId == null) return null;
		const role = await this._read(
			`/groups/${this._groupPath(groupId)}/roles/${this._groupPath(roleId)}`,
			{ cacheSeconds: 0 },
		).catch(() => null);
		return normalizeGroupRole(role);
	}

	async getGroupMemberIdsWithPermission(groupId, permission) {
		const ids = await this._read(this._query(
			`/groups/${this._groupPath(groupId)}/member-ids-with-permission`,
			{ permission: String(permission) },
		), { cacheSeconds: 0 });
		return Array.isArray(ids) ? ids.map(Number).filter(Number.isInteger) : [];
	}

	async countGroupsByOwner(userId) {
		const result = await this._read(this._query('/groups/created-count', {
			ownerId: requireId(userId, 'userId'),
		}), { cacheSeconds: 0 });
		return Number(result?.count) || 0;
	}

	async updateGroupRole(roleId, fields) {
		return normalizeGroupRole(await this._write(`/group-roles/${this._groupPath(roleId)}`, fields, 'PATCH'));
	}

	async deleteGroupRole(roleId) {
		return normalizeGroupRole(await this._write(`/group-roles/${this._groupPath(roleId)}`, undefined, 'DELETE'));
	}

	async getGroupMembership(groupId, userId) {
		return normalizeGroupMembership(await this._read(`/groups/${this._groupPath(groupId)}/members/${requireId(userId, 'userId')}`, { cacheSeconds: 0 }));
	}

	async getGroupMemberships(groupId, params = {}) {
		const options = normalizeGroupMemberPageOptions(params);
		const memberships = await this._read(this._query(`/groups/${this._groupPath(groupId)}/members`, {
			status: options.status, limit: options.limit, offset: options.offset,
		}), { cacheSeconds: 0 });
		return Array.isArray(memberships) ? memberships.map(normalizeGroupMembership) : [];
	}

	async getGroupMembershipPage(groupId, params = {}) {
		const options = normalizeGroupMemberPageOptions(params);
		const result = await this._read(this._query(`/groups/${this._groupPath(groupId)}/members`, {
			page: 1, status: options.status, q: options.q, limit: options.limit, offset: options.offset,
		}), { cacheSeconds: 0 });
		// Old workers returned an array and ignored q/page. Never treat that
		// unfiltered result as a successful member search or truncated page.
		if (!result || result.group_member_page_version !== 1 || !Array.isArray(result.memberships) || typeof result.has_more !== 'boolean'
			|| result.memberships.length > options.limit
			|| (result.has_more
				? result.memberships.length !== options.limit || result.next_offset !== options.offset + options.limit
				: result.next_offset !== null)) {
			throw Object.assign(new Error('D1 group member page format unavailable'), { statusCode: 503 });
		}
		return { memberships: result.memberships.map(normalizeGroupMembership), has_more: result.has_more, next_offset: result.next_offset };
	}

	async createGroupMembership(membershipData) {
		return normalizeGroupMembership(await this._write(`/groups/${this._groupPath(membershipData.groupId)}/members`, membershipData));
	}

	async updateGroupMembership(groupId, userId, fields) {
		return normalizeGroupMembership(await this._write(
			`/groups/${this._groupPath(groupId)}/members/${requireId(userId, 'userId')}`, fields, 'PATCH',
		));
	}

	async createGroupInvite(inviteData) {
		return normalizeGroupInvite(await this._write(`/groups/${this._groupPath(inviteData.groupId)}/invites`, inviteData));
	}

	async getGroupInvite(inviteId) {
		return normalizeGroupInvite(await this._read(`/group-invites/${this._groupPath(inviteId)}`, { cacheSeconds: 0 }));
	}

	async getGroupInvites({ groupId = null, inviteeId = null, status = null, limit = 100, offset = 0 } = {}) {
		const invites = await this._read(this._query('/group-invites', { groupId: groupId || undefined, inviteeId: inviteeId ?? undefined,
			status: status || undefined, limit: this._limit(limit, 100, 200), offset: Math.max(0, Number(offset) || 0) }), { cacheSeconds: 0 });
		return Array.isArray(invites) ? invites.map(normalizeGroupInvite) : [];
	}

	async updateGroupInvite(inviteId, fields) {
		return normalizeGroupInvite(await this._write(`/group-invites/${this._groupPath(inviteId)}`, fields, 'PATCH'));
	}

	async createGroupJoinRequest(requestData) {
		return normalizeGroupJoinRequest(await this._write(`/groups/${this._groupPath(requestData.groupId)}/join-requests`, requestData));
	}

	async getGroupJoinRequest(requestId) {
		return normalizeGroupJoinRequest(await this._read(`/group-join-requests/${this._groupPath(requestId)}`, { cacheSeconds: 0 }));
	}

	async getGroupJoinRequests({ groupId = null, userId = null, status = null, limit = 100, offset = 0 } = {}) {
		const requests = await this._read(this._query('/group-join-requests', { groupId: groupId || undefined, userId: userId ?? undefined,
			status: status || undefined, limit: this._limit(limit, 100, 200), offset: Math.max(0, Number(offset) || 0) }), { cacheSeconds: 0 });
		return Array.isArray(requests) ? requests.map(normalizeGroupJoinRequest) : [];
	}

	async updateGroupJoinRequest(requestId, fields) {
		return normalizeGroupJoinRequest(await this._write(`/group-join-requests/${this._groupPath(requestId)}`, fields, 'PATCH'));
	}

	async getGroupPostIds(groupId, { limit = 30, offset = 0, beforeId = null, authorId = null, subType = 'posts_only', order = 'latest', cursor = null, cursorCreatedAt = null, cursorId = null } = {}) {
		if (order !== 'latest') { beforeId = null; cursor = null; cursorCreatedAt = null; cursorId = null; }
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		return this._read(this._query(`/groups/${this._groupPath(groupId)}/posts`, {
			order,
			limit: this._limit(limit, 30, 100),
			offset: (decodedCursor || (beforeId != null && Number(beforeId) > 0)) ? 0 : Math.max(0, Number(offset) || 0),
			beforeId: beforeId ?? undefined,
			cursor: decodedCursor ? encodePostCursor(decodedCursor) : (cursor || undefined),
			authorId: authorId != null && authorId !== '' && Number.isInteger(Number(authorId)) && Number(authorId) >= 0
				? Number(authorId)
				: undefined,
			subType: subType === 'replies_only' ? 'replies_only' : 'posts_only',
		}), { cacheSeconds: 0 });
	}

	async getGroupAnnouncementPostIds(groupId, { limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null } = {}) {
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		return this._read(this._query(`/groups/${this._groupPath(groupId)}/announcements`, {
			limit: this._limit(limit, 30, 100),
			offset: (decodedCursor || (beforeId != null && Number(beforeId) > 0)) ? 0 : Math.max(0, Number(offset) || 0),
			beforeId: beforeId ?? undefined,
			cursor: decodedCursor ? encodePostCursor(decodedCursor) : (cursor || undefined),
		}), { cacheSeconds: 0 });
	}

	async searchGroupPostIds(userId, query, { limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null, searchFilters = null } = {}) {
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		return this._read(this._query('/group-posts/search', {
			userId: requireId(userId, 'userId'),
			query: String(query || ''),
			searchFilters: searchFilters ? JSON.stringify(searchFilters) : null,
			limit: this._limit(limit, 30, 100),
			offset: (decodedCursor || (beforeId != null && Number(beforeId) > 0)) ? 0 : Math.max(0, Number(offset) || 0),
			beforeId: beforeId ?? undefined,
			cursor: decodedCursor ? encodePostCursor(decodedCursor) : (cursor || undefined),
		}), { cacheSeconds: 0 });
	}

	// ==================== Spaces ====================
	async createSpace(spaceData) {
		return normalizeSpace(await this._write('/spaces', spaceData));
	}

	async getSpaceById(spaceId) {
		return normalizeSpace(await this._read(`/spaces/${encodeURIComponent(String(spaceId))}`, { cacheSeconds: 0 }));
	}

	async updateSpace(spaceId, fields) {
		return normalizeSpace(await this._write(`/spaces/${encodeURIComponent(String(spaceId))}`, fields, 'PATCH'));
	}

	async deleteSpace(spaceId) {
		const result = await this._write(`/spaces/${encodeURIComponent(String(spaceId))}`, undefined, 'DELETE');
		return typeof result === 'boolean' ? result : !!result?.deleted;
	}

	async listSpaces({ query = '', includePrivate = false, groupIds = null, liveFollowedBy = null, limit = 20, offset = 0 } = {}) {
		const groups = Array.isArray(groupIds) ? groupIds.map(String).filter(Boolean) : [];
		const spaces = await this._read(this._query('/spaces', {
			query,
			include_private: includePrivate ? 'true' : undefined,
			group_ids: groups.length ? groups.join(',') : undefined,
			live_followed_by: liveFollowedBy == null ? undefined : requireId(liveFollowedBy, 'liveFollowedBy'),
			limit: this._limit(limit, 20, 101),
			offset: Math.max(0, Number(offset) || 0),
		}), { cacheSeconds: 0 });
		return Array.isArray(spaces) ? spaces.map(normalizeSpace) : [];
	}

	async listUserSpaces(userId, { limit = 50, offset = 0 } = {}) {
		const spaces = await this._read(this._query(`/users/${requireId(userId, 'userId')}/spaces`, {
			limit: this._limit(limit, 50, 101), offset: Math.max(0, Number(offset) || 0),
		}), { cacheSeconds: 0 });
		return Array.isArray(spaces)
			? spaces.map((space) => ({ ...normalizeSpace(space), membership: normalizeSpaceMember(space.membership) }))
			: [];
	}

	async countSpacesByOwner(ownerId) {
		const result = await this._read(this._query('/spaces/count', { ownerId: requireId(ownerId, 'ownerId') }), { cacheSeconds: 0 });
		return Number(result?.count) || 0;
	}

	async countNonEndedStagesByOwner(ownerId) {
		const result = await this._read(this._query('/spaces/count-non-ended', { ownerId: requireId(ownerId, 'ownerId') }), { cacheSeconds: 0 });
		return Number(result?.count) || 0;
	}

	async createSpaceChannel(channelData) {
		return normalizeSpaceChannel(await this._write('/spaces/channels', channelData));
	}

	async getSpaceChannel(channelId) {
		return normalizeSpaceChannel(await this._read(`/spaces/channels/${encodeURIComponent(String(channelId))}`, { cacheSeconds: 0 }));
	}

	async listSpaceChannels(spaceId) {
		const channels = await this._read(`/spaces/${encodeURIComponent(String(spaceId))}/channels`, { cacheSeconds: 0 });
		return Array.isArray(channels) ? channels.map(normalizeSpaceChannel) : [];
	}

	async updateSpaceChannel(channelId, fields) {
		return normalizeSpaceChannel(await this._write(`/spaces/channels/${encodeURIComponent(String(channelId))}`, fields, 'PATCH'));
	}

	async deleteSpaceChannel(channelId) {
		const result = await this._write(`/spaces/channels/${encodeURIComponent(String(channelId))}`, undefined, 'DELETE');
		return typeof result === 'boolean' ? result : !!result?.deleted;
	}

	async createSpaceMember(memberData) {
		return normalizeSpaceMember(await this._write(`/spaces/${encodeURIComponent(String(memberData.spaceId ?? memberData.space_id))}/members`, memberData));
	}

	async getSpaceMember(spaceId, userId) {
		return normalizeSpaceMember(await this._read(`/spaces/${encodeURIComponent(String(spaceId))}/members/${requireId(userId, 'userId')}`, { cacheSeconds: 0 }));
	}

	async listSpaceMembers(spaceId, { limit = 100, offset = 0 } = {}) {
		const members = await this._read(this._query(`/spaces/${encodeURIComponent(String(spaceId))}/members`, {
			limit: this._limit(limit, 100, 200), offset: Math.max(0, Number(offset) || 0),
		}), { cacheSeconds: 0 });
		return Array.isArray(members) ? members.map(normalizeSpaceMember) : [];
	}

	async deleteSpaceMember(spaceId, userId) {
		const result = await this._write(`/spaces/${encodeURIComponent(String(spaceId))}/members/${requireId(userId, 'userId')}`, undefined, 'DELETE');
		return typeof result === 'boolean' ? result : !!result?.removed;
	}

	async updateSpaceMemberCount(spaceId) {
		const result = await this._write(`/spaces/${encodeURIComponent(String(spaceId))}/member-count`, {});
		return Number(result?.memberCount ?? result?.member_count) || 0;
	}

	
	

	
	async createSpaceMessage(messageData) {
		return normalizeSpaceMessage(await this._write(`/spaces/channels/${encodeURIComponent(String(messageData.channelId ?? messageData.channel_id))}/messages`, messageData));
	}

	async listSpaceMessages(channelId, { limit = 50, beforeId = null } = {}) {
		const messages = await this._read(this._query(`/spaces/channels/${encodeURIComponent(String(channelId))}/messages`, {
			limit: this._limit(limit, 50, 100), before_id: beforeId != null ? Number(beforeId) : undefined,
		}), { cacheSeconds: 0 });
		return Array.isArray(messages) ? messages.map(normalizeSpaceMessage) : [];
	}

	async getSpaceMessageById(messageId) {
		return normalizeSpaceMessage(await this._read(`/spaces/messages/${requireId(messageId, 'messageId', 1)}`, { cacheSeconds: 0 }));
	}

	async deleteSpaceMessage(messageId) {
		const result = await this._write(`/spaces/messages/${encodeURIComponent(String(messageId))}`, undefined, 'DELETE');
		return typeof result === 'boolean' ? result : !!result?.deleted;
	}

	// ==================== NyaitterConnect ====================
	async createConnectInstance(instanceData) {
		return normalizeConnectInstance(await this._write('/connect/instances', instanceData));
	}

	async getConnectInstanceById(instanceId) {
		return normalizeConnectInstance(await this._read(`/connect/instances/${encodeURIComponent(String(instanceId))}`, { cacheSeconds: 0 }));
	}

	async updateConnectInstance(instanceId, fields) {
		return normalizeConnectInstance(await this._write(`/connect/instances/${encodeURIComponent(String(instanceId))}`, fields, 'PATCH'));
	}

	async deleteConnectInstance(instanceId) {
		const result = await this._write(`/connect/instances/${encodeURIComponent(String(instanceId))}`, undefined, 'DELETE');
		return typeof result === 'boolean' ? result : !!result?.deleted;
	}

	async listConnectInstances({ query = '', ref = null, tag = null, limit = 20, offset = 0, viewerId = null } = {}) {
		const instances = await this._read(this._query('/connect/instances', {
			query,
			ref: ref ?? undefined,
			tag: tag ?? undefined,
			viewerId: Number(viewerId),
			limit: this._limit(limit, 20, 100),
			offset: Math.max(0, Number(offset) || 0),
		}), { cacheSeconds: 0 });
		return Array.isArray(instances) ? instances.map(normalizeConnectInstance) : [];
	}

	async deleteEmptyConnectInstancesBefore(cutoff) {
		const result = await this._write('/connect/instances/empty-expired', { cutoff: new Date(cutoff).toISOString() });
		return Number(result?.deleted) || 0;
	}

	async recomputeUserAffinities({ dryRun = false } = {}) {
		const result = await this._write('/maintenance/recompute-affinities', { dryRun: Boolean(dryRun) });
		const empty = { rowsBefore: 0, rowsAfter: 0, added: 0, removed: 0, changed: 0, maxScoreBefore: 0, maxScoreAfter: 0 };
		return {
			dryRun: Boolean(dryRun),
			keyword: { ...empty, ...(result?.keyword || {}) },
			genre: { ...empty, ...(result?.genre || {}) },
		};
	}

	async deleteExpiredRetentionRows({ modLogRetryBefore, modLogSuccessBefore, notificationsBefore, translationTermsBefore, translationsBefore, postEventsCompletedBefore, postEventsFailedBefore, deviceLoginBefore, accountRecoveryBefore, logsBefore, expiredBefore, groupDmSendRequestsBefore, groupHistoryBefore, batchSize = 1000 } = {}) {
		const result = await this._write('/maintenance/retention-sweep', {
			modLogRetryBefore: new Date(modLogRetryBefore).toISOString(),
			modLogSuccessBefore: modLogSuccessBefore ? new Date(modLogSuccessBefore).toISOString() : null,
			notificationsBefore: new Date(notificationsBefore).toISOString(),
			translationTermsBefore: translationTermsBefore ? new Date(translationTermsBefore).toISOString() : null,
			translationsBefore: translationsBefore ? new Date(translationsBefore).toISOString() : null,
			postEventsCompletedBefore: postEventsCompletedBefore ? new Date(postEventsCompletedBefore).toISOString() : null,
			postEventsFailedBefore: postEventsFailedBefore ? new Date(postEventsFailedBefore).toISOString() : null,
			deviceLoginBefore: deviceLoginBefore ? new Date(deviceLoginBefore).toISOString() : null,
			accountRecoveryBefore: accountRecoveryBefore ? new Date(accountRecoveryBefore).toISOString() : null,
			groupDmSendRequestsBefore: groupDmSendRequestsBefore ? new Date(groupDmSendRequestsBefore).toISOString() : null,
			groupHistoryBefore: groupHistoryBefore ? new Date(groupHistoryBefore).toISOString() : null,
			logsBefore: logsBefore ? new Date(logsBefore).toISOString() : null,
			expiredBefore: new Date(expiredBefore).toISOString(),
			batchSize,
		});
		return {
			modLogs: Number(result?.modLogs) || 0,
			modLogSuccess: Number(result?.modLogSuccess) || 0,
			notifications: Number(result?.notifications) || 0,
			translationTerms: Number(result?.translationTerms) || 0,
			translations: Number(result?.translations) || 0,
			postEventsCompleted: Number(result?.postEventsCompleted) || 0,
			postEventsFailed: Number(result?.postEventsFailed) || 0,
			deviceLoginRequests: Number(result?.deviceLoginRequests) || 0,
			accountRecoveryRequests: Number(result?.accountRecoveryRequests) || 0,
			groupDmSendRequests: Number(result?.groupDmSendRequests) || 0,
			logs: Number(result?.logs) || 0,
			sessions: Number(result?.sessions) || 0,
			loginApprovals: Number(result?.loginApprovals) || 0,
			dmE2eSessionStates: Number(result?.dmE2eSessionStates) || 0,
			groupInvites: Number(result?.groupInvites) || 0,
			groupJoinRequests: Number(result?.groupJoinRequests) || 0,
			reputationNoticeClaims: Number(result?.reputationNoticeClaims) || 0,
		};
	}

	async listUserConnectInstances(userId, { limit = 50, offset = 0 } = {}) {
		const instances = await this._read(this._query(`/users/${requireId(userId, 'userId')}/connect/instances`, {
			limit: this._limit(limit, 50, 100), offset: Math.max(0, Number(offset) || 0),
		}), { cacheSeconds: 0 });
		return Array.isArray(instances)
			? instances.map((instance) => ({ ...normalizeConnectInstance(instance), participant: normalizeConnectParticipant(instance.participant) }))
			: [];
	}

	async countConnectInstancesByHost(hostId) {
		const result = await this._read(this._query('/connect/instances/count', { hostId: requireId(hostId, 'hostId') }), { cacheSeconds: 0 });
		return Number(result?.count) || 0;
	}

	async createConnectParticipant(participantData) {
		return normalizeConnectParticipant(await this._write(`/connect/instances/${encodeURIComponent(String(participantData.instanceId ?? participantData.instance_id))}/participants`, participantData));
	}

	async getConnectParticipant(instanceId, userId) {
		return normalizeConnectParticipant(await this._read(`/connect/instances/${encodeURIComponent(String(instanceId))}/participants/${requireId(userId, 'userId')}`, { cacheSeconds: 0 }));
	}

	async listConnectParticipants(instanceId, { limit = 100, offset = 0 } = {}) {
		const participants = await this._read(this._query(`/connect/instances/${encodeURIComponent(String(instanceId))}/participants`, {
			limit: this._limit(limit, 100, 200), offset: Math.max(0, Number(offset) || 0),
		}), { cacheSeconds: 0 });
		return Array.isArray(participants) ? participants.map(normalizeConnectParticipant) : [];
	}

	async deleteConnectParticipant(instanceId, userId) {
		const result = await this._write(`/connect/instances/${encodeURIComponent(String(instanceId))}/participants/${requireId(userId, 'userId')}`, undefined, 'DELETE');
		return typeof result === 'boolean' ? result : !!result?.removed;
	}

	async updateConnectInstanceParticipantCount(instanceId) {
		const result = await this._write(`/connect/instances/${encodeURIComponent(String(instanceId))}/participant-count`, {});
		return Number(result?.participantCount ?? result?.participant_count) || 0;
	}

	async createPost(postData) {
		const post = await this._write('/posts', postData);
		return normalizePost(post);
	}

	async getPostById(id, { fresh = false } = {}) {
		const postId = requireId(id, 'postId', 1);
		const path = `/posts/${postId}`;
		const post = fresh ? await this._request(path, { retry: true }) : await this._read(path);
		return normalizePost(post);
	}

	async _assertDesignatedImageCustody() {
		const result = await this._read('/designated-image-custody', { body: { keys: [] }, cacheSeconds: 0 });
		if (result?.held !== false) throw new Error('D1 image custody unavailable');
	}

	async findDesignatedImageCustody(key) {
		const result = await this._read('/designated-image-custody', { body: { key }, cacheSeconds: 0 });
		if (!Array.isArray(result?.groups) || !Array.isArray(result?.groupDms)) throw new Error('D1 image custody unavailable');
		return result;
	}

	async hasDesignatedImageCustody(keys) {
		for (let start = 0; start < keys.length; start += 500) {
			const result = await this._read('/designated-image-custody', {
				body: { keys: keys.slice(start, start + 500) }, cacheSeconds: 0,
			});
			if (typeof result?.held !== 'boolean') throw new Error('D1 image custody unavailable');
			if (result.held) return true;
		}
		return false;
	}

	async findAttachmentReferences(storageKey, { includePosts = true, includeDms = true, includeGroups = false } = {}) {
		const result = await this._read('/attachment-references', {
			body: { key: storageKey, includePosts, includeDms, includeGroups }, cacheSeconds: 0,
		});
		if (!Array.isArray(result?.posts) || !Array.isArray(result.groupDms) || !Array.isArray(result.groups)) return null;
		return { posts: result.posts.map(normalizePost).filter(Boolean), groupDms: result.groupDms, groups: result.groups };
	}

	async getPostsByIds(postIds) {
		const ids = this._normalizeIds(postIds, { fieldName: 'postId', minimum: 1 });
		if (ids.length === 0) return [];
		const posts = await this._fetchBatched(ids, (chunk) => this._read('/posts/batch', { body: { ids: chunk } }));
		return posts.map(normalizePost);
	}

	async getPostReferencesByIds(postIds, maxDepth = 2) {
		const ids = this._normalizeIds(postIds, { fieldName: 'postId', minimum: 1 });
		const normalizedMaxDepth = Math.min(4, Math.max(0, Number(maxDepth) || 0));
		if (ids.length === 0) return [];

		try {
			const res = await this._read('/posts/references/batch', {
				body: { ids, maxDepth: normalizedMaxDepth },
			});
			if (Array.isArray(res)) return res.map(normalizePost);
		} catch (_) {
			// Fallback: breadth-first resolution using getPostsByIds in bounded iterations
		}

		const postsById = new Map();
		let currentIds = ids;
		for (let depth = 0; depth <= normalizedMaxDepth && currentIds.length > 0; depth += 1) {
			const missingIds = currentIds.filter((id) => !postsById.has(id));
			if (missingIds.length === 0) break;
			const fetched = await this.getPostsByIds(missingIds);
			const nextIds = [];
			for (const post of fetched) {
				if (post && post.id) {
					const pid = Number(post.id);
					postsById.set(pid, post);
					if (post.replyTo != null && !postsById.has(Number(post.replyTo))) {
						nextIds.push(Number(post.replyTo));
					}
					if (post.repostTo != null && !postsById.has(Number(post.repostTo))) {
						nextIds.push(Number(post.repostTo));
					}
				}
			}
			currentIds = [...new Set(nextIds)];
		}
		return Array.from(postsById.values());
	}

	async getPostMetricsBatch(postIds, currentUserId = null) {
		const ids = this._normalizeIds(postIds, { fieldName: 'postId', minimum: 1 });
		if (ids.length === 0) return [];
		const viewerId = currentUserId == null ? null : requireId(currentUserId, 'currentUserId');
		return this._fetchBatched(ids, (chunk) => this._read('/posts/metrics/batch', {
			body: { ids: chunk, currentUserId: viewerId },
			...(viewerId != null ? { cacheSeconds: 0 } : {}),
		}));
	}

	async getViewerPostReactions(postIds, currentUserId) {
		const ids = this._normalizeIds(postIds, { fieldName: 'postId', minimum: 1 });
		if (ids.length === 0) return [];
		const viewerId = currentUserId == null ? null : requireId(currentUserId, 'currentUserId');
		return this._fetchBatched(ids, (chunk) => this._read('/posts/reactions/batch', {
			body: { ids: chunk, currentUserId: viewerId },
			cacheSeconds: 0,
		}));
	}

	async recordImpressions(userId, postIds, kind) {
		const ids = this._normalizeIds(postIds, { fieldName: 'postId', minimum: 1 });
		if (ids.length === 0) return [];
		if (!['view', 'reaction', 'detail'].includes(kind)) return [];
		const recorded = [];
		for (let offset = 0; offset < ids.length; offset += this.batchMaxItems) {
			const result = await this._write('/posts/impressions/record', {
				userId: requireId(userId, 'userId'),
				postIds: ids.slice(offset, offset + this.batchMaxItems),
				kind,
			});
			if (Array.isArray(result?.recorded)) recorded.push(...result.recorded.map(Number));
		}
		return recorded;
	}

	async getViewedPostIds(userId, postIds) {
		const viewerId = Number(userId);
		const ids = this._normalizeIds(postIds, { fieldName: 'postId', minimum: 1 });
		if (!Number.isSafeInteger(viewerId) || viewerId <= 0 || ids.length === 0) return new Set();
		const viewed = new Set();
		for (let offset = 0; offset < ids.length; offset += this.batchMaxItems) {
			const result = await this._read('/posts/recent-views/check', {
				body: {
					userId: viewerId,
					postIds: ids.slice(offset, offset + this.batchMaxItems),
				},
				cacheSeconds: 0,
			});
			if (Array.isArray(result?.postIds)) {
				for (const id of result.postIds) {
					const num = Number(id);
					if (Number.isSafeInteger(num) && num > 0) viewed.add(num);
				}
			}
		}
		return viewed;
	}

	async recordRecentViews(userId, postIds) {
		const ids = this._normalizeIds(postIds, { fieldName: 'postId', minimum: 1 });
		if (ids.length === 0) return [];
		const recorded = [];
		for (let offset = 0; offset < ids.length; offset += this.batchMaxItems) {
			const result = await this._write('/posts/recent-views/record', {
				userId: requireId(userId, 'userId'),
				postIds: ids.slice(offset, offset + this.batchMaxItems),
			});
			if (Array.isArray(result?.recorded)) recorded.push(...result.recorded.map(Number));
		}
		return recorded;
	}

	async addRawImpressions(postIds, counts = null) {
		const seen = new Set();
		const ids = [];
		const deltas = [];
		(postIds || []).forEach((postId, index) => {
			const id = Number(postId);
			if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) return;
			seen.add(id);
			ids.push(id);
			const delta = counts ? Math.trunc(Number(counts[index])) : 1;
			deltas.push(Number.isSafeInteger(delta) && delta > 0 ? delta : 1);
		});
		if (ids.length === 0) return;
		for (let offset = 0; offset < ids.length; offset += this.batchMaxItems) {
			await this._write('/posts/impressions/raw', {
				postIds: ids.slice(offset, offset + this.batchMaxItems),
				counts: deltas.slice(offset, offset + this.batchMaxItems),
			});
		}
	}

	async getImpressionCounts(postId) {
		const id = requireId(postId, 'postId', 1);
		const [metric] = await this.getPostMetricsBatch([id]);
		return {
			view: Math.max(0, Number(metric?.impression_view_count) || 0),
			reaction: Math.max(0, Number(metric?.impression_reaction_count) || 0),
			detail: Math.max(0, Number(metric?.impression_detail_count) || 0),
			raw: Math.max(0, Number(metric?.impression_raw_count) || 0),
		};
	}

	async getDueScheduledPosts(now = new Date().toISOString(), limit = 100) {
		const posts = await this._read(this._query('/posts/scheduled/due', { now, limit }), { cacheSeconds: 0 });
		return (posts || []).map(normalizePost);
	}

	async getStaleExtractionPostIds(currentVersion, limit = 100) {
		const ids = await this._read(this._query('/posts/extraction/stale', { version: currentVersion, limit }), { cacheSeconds: 0 });
		return Array.isArray(ids) ? ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : [];
	}

	async publishScheduledPost(postId, now = new Date().toISOString()) {
		return normalizePost(await this._write(`/posts/${requireId(postId, 'postId')}/publish-scheduled`, { now }));
	}

	async updatePost(postId, fields) {

		const post = await this._write(`/posts/${requireId(postId, 'postId', 1)}`, fields);
		return normalizePost(post);
	}

	async auditAndHealPostCounters(postId) {
		const id = Number(postId);
		if (!Number.isSafeInteger(id) || id <= 0) return null;
		const post = await this._write(`/posts/${id}/audit-counters`, {});
		return normalizePost(post);
	}

	async auditAndHealUserCounters(userId) {
		const id = Number(userId);
		if (!Number.isSafeInteger(id) || id <= 0) return null;
		const counts = await this._read(`/users/${id}/audit-counters`, { cacheSeconds: 0 });
		return {
			userId: id,
			followerCount: Number(counts?.followerCount || 0),
			followingCount: Number(counts?.followingCount || 0),
			postCount: Number(counts?.postCount || 0),
		};
	}

	async deletePost(postId, userId) {
		const result = await this._write(`/posts/${requireId(postId, 'postId', 1)}/delete`, {
			userId: requireId(userId, 'userId'),
		});
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	async adminDeletePost(postId) {
		const result = await this._write(`/posts/${requireId(postId, 'postId', 1)}/admin-delete`);
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	async getRecentPostScoringRows(limit = 30) {
		const posts = await this._read(this._query('/recommendations/users/scoring-posts', { limit: this._limit(limit, 30) }));
		return Array.isArray(posts) ? posts.map(post => ({ ...post, genres: normalizePostGenres(post.genres) })) : [];
	}

	async getAccountAnalyticsPosts(userId, since, until, afterId, limit) {
		return this._read(this._query(`/users/${requireId(userId, 'userId')}/analytics-posts`, {
			since, until, afterId, limit,
		}), { cacheSeconds: 0 });
	}

	async getAccountFollowers(userId, since) {
		return this._read(this._query(`/users/${requireId(userId, 'userId')}/analytics-followers`, { since }), { cacheSeconds: 0 });
	}

	async getSitemapEntries(limit) {
		return this._read(this._query('/sitemap-entries', { limit }), { cacheSeconds: 0 });
	}

	async getPostsByUserId(userId, limit = 50, currentUserId = null, offset = 0) {
		const posts = await this._read(this._query(`/users/${requireReadUserId(userId)}/posts`, {
			limit: this._limit(limit, 50),
			offset: this._offset(offset),
			currentUserId: currentUserId == null ? null : requireId(currentUserId, 'currentUserId'),
		}));
		return Array.isArray(posts) ? posts.map(normalizePost) : [];
	}

	async getScheduledPostsByUser(userId, now = new Date().toISOString(), { limit = 50, offset = 0 } = {}) {
		const posts = await this._read(this._query(`/users/${requireId(userId, 'userId')}/scheduled`, {
			now,
			limit: this._limit(limit, 50),
			offset: this._offset(offset),
		}), { cacheSeconds: 0 });
		return Array.isArray(posts) ? posts.map(normalizePost) : [];
	}


	async getTimelinePostIds({ tab = 'foryou', followIds = [], viewerId = null, limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null } = {}) {
		assertTimelineTab(tab);
		if (tab === 'foryou') return this.getRecommendedPostIds({ viewerId, limit, offset, beforeId, cursor, cursorCreatedAt, cursorId });
		const resolvedFollowIds = this._normalizeIds(followIds);
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		const body = {
			tab: String(tab),
			followIds: resolvedFollowIds,
			viewerId: viewerId == null ? null : requireId(viewerId, 'viewerId'),
			includePosts: true,
			limit: this._limit(limit, 30),
			offset: (decodedCursor || (beforeId != null && Number(beforeId) > 0)) ? 0 : this._offset(offset),
			beforeId: beforeId == null ? null : requireId(beforeId, 'beforeId', 1),
			cursor: decodedCursor ? encodePostCursor(decodedCursor) : (cursor || null),
		};
		return this._read('/posts/timeline/ids', { body, cacheSeconds: 0 });
	}

	async getRecommendationValueEvidence(posts) {
		const ids = [...new Set((posts || []).map(post => Number(post.id)).filter(id => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return new Map();
		const rows = await this._read('/posts/recommended/value', {body: {ids}, cacheSeconds: 0});
		return new Map(rows.map(({id, reach, reactors, details, reposts, sourceId, sharerRecentCount}) =>
			[Number(id), {reach, reactors, details, reposts, sourceId, sharerRecentCount}]));
	}

	async getRecommendedPostIds({ recommendationHead = null, viewerId = null, limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null } = {}) {
		const normalizedLimit = this._limit(limit, 30);
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		// 直近窓を広めに取得し、採点は Node.js 側の共通ユーティリティへ一本化する。
		const windowSize = Math.min(800, Math.max(240, normalizedLimit * 8));
		// 候補取得と閲覧者プロファイルは独立しているため重ねる。
		const candidatePromise = this._read(this._query('/posts/recommended/candidates', {
			viewerId: viewerId == null ? null : requireId(viewerId, 'viewerId'),
			limit: windowSize,
			offset: (decodedCursor || (beforeId != null && Number(beforeId) > 0)) ? 0 : this._offset(offset),
			beforeId: beforeId == null ? null : requireId(beforeId, 'beforeId', 1),
			cursor: decodedCursor ? encodePostCursor(decodedCursor) : (cursor || null),
		}), {
			body: recommendationHead?.presentIds.size ? { present_ids: [...recommendationHead.presentIds] } : null,
			cacheSeconds: 0,
		});
		const profilePromise = viewerId != null
			? this._read(`/users/${requireId(viewerId, 'viewerId')}/recommendation-profile`, { cacheSeconds: 30 }).catch(() => null)
			: Promise.resolve(null);
		const [candidatePage, profile] = await Promise.all([candidatePromise, profilePromise]);

		const candidates = Array.isArray(candidatePage?.posts) ? candidatePage.posts : [];
		let keywordProfile = new Map();
		let genreProfile = new Map();
		let directFollows = new Set();
		let extendedFollows = new Set();
		let reactedPostIds = new Set();
		let dislikedPostIds = new Set();
		let dislikedAuthorCounts = new Map();
		let negativeTagCounts = new Map();
		let blockedAuthors = new Set();
		let viewerAgeEstimate = null;
		let authorAgeEstimates = new Map();

		if (viewerId != null) {
			if (profile) {
				keywordProfile = buildAffinityProfile(profile.affinities, { limit: 25 });
				genreProfile = buildAffinityProfile(
					(profile.genreAffinities || []).map((row) => ({ keyword: row.genre, score: row.score, updated_at: row.updated_at })),
					{ limit: 40 },
				);
				directFollows = new Set((profile.follows || []).map(Number).filter(Number.isSafeInteger));
				extendedFollows = new Set((profile.extendedFollows || []).map(Number).filter(Number.isSafeInteger));
				reactedPostIds = new Set((profile.reacted || []).map(Number).filter(Number.isSafeInteger));
				dislikedPostIds = new Set((profile.dislikedPostIds || []).map(Number).filter(Number.isSafeInteger));
				dislikedAuthorCounts = new Map(Object.entries(profile.dislikedAuthorCounts || {}).map(([id, count]) => [Number(id), Number(count) || 0]).filter(([id]) => Number.isSafeInteger(id)));
				if (dislikedAuthorCounts.size === 0 && Array.isArray(profile.dislikedAuthors)) {
					// 回数情報が無い旧ワーカーでは、従来どおり著者リストを除外として扱う。
					for (const id of profile.dislikedAuthors) {
						const authorId = Number(id);
						if (Number.isSafeInteger(authorId) && authorId > 0) dislikedAuthorCounts.set(authorId, 2);
					}
				}
				negativeTagCounts = new Map(Object.entries(profile.negativeTagCounts || {}).map(([tag, count]) => [tag, Number(count) || 0]));
				blockedAuthors = new Set((profile.blockedAuthors || []).map(Number).filter(Number.isSafeInteger));
				// ミュート著者もおすすめ候補から除く。
				for (const id of profile.mutedAuthors || []) {
					const authorId = Number(id);
					if (Number.isSafeInteger(authorId)) blockedAuthors.add(authorId);
				}
			}
		}

		// 年齢と信頼スコアの取得は互いに独立しているため重ねる。
		const candidateAuthorIds = [...new Set(candidates.map((post) => Number(post.user_id ?? post.userId)).filter((id) => Number.isSafeInteger(id) && id > 0))];
		const ageTask = (async () => {
			if (!isAgeFeaturesActive(appConfig.autoMod) || viewerId == null || candidates.length === 0) return;
			try {
				authorAgeEstimates = await this.getUserAgeEstimatesByIds([Number(viewerId), ...candidateAuthorIds]);
				viewerAgeEstimate = authorAgeEstimates.get(Number(viewerId)) ?? null;
				authorAgeEstimates.delete(Number(viewerId));
			} catch (err) {
				console.warn('[recommendations] D1 age lookup failed:', err?.message || err);
				viewerAgeEstimate = null;
				authorAgeEstimates = new Map();
			}
		})();
		const authorExposureCounts = viewerId != null && (keywordProfile.size || genreProfile.size || directFollows.size)
			? readAuthorExposure(this, candidateAuthorIds, async ids => {
				const rows = await this._read('/posts/recommended/author-exposure', {body:{ids}, cacheSeconds:0});
				if (!Array.isArray(rows)) throw new Error('Invalid author exposure result');
				return rows;
			}) : new Map();
		let opportunityAuthorIds = new Set();
		let authorTrustScores = new Map();
		const trustTask = (async () => {
			if (candidates.length === 0) return;
			try {
				const profiles = await this.getReputationProfiles(candidateAuthorIds);
				opportunityAuthorIds = opportunityAuthors(candidateAuthorIds, profiles, appConfig.reputation, authorExposureCounts);
				for (const [id, profile] of Object.entries(profiles || {})) {
					const score = recommendationTrustScore(profile, appConfig.recommendationQualitySignals);
					if (Number.isFinite(score) && score < 0) authorTrustScores.set(Number(id), Math.max(-50, score));
				}
			} catch (err) {
				console.warn('[recommendations] D1 trust lookup failed:', err?.message || err);
				authorTrustScores = new Map();
			}
		})();
		const [, , valueEvidence, scopedReactions] = await Promise.all([ageTask, trustTask, readValueEvidence(this, candidates),
			readCandidateReactionIds(this, viewerId, candidates.map(post => Number(post.id)), candidates)]);
		if (scopedReactions) reactedPostIds = scopedReactions;
		else opportunityAuthorIds = new Set(); // failed lookup cannot certify an unseen/reacted-free opportunity
		let opportunityViewedPostIds = null;
		if (opportunityAuthorIds.size) {
			try {
				opportunityViewedPostIds = await this.getViewedPostIds(Number(viewerId), candidates.filter(p => opportunityAuthorIds.has(Number(p.user_id ?? p.userId))).map(p => Number(p.id)));
			} catch (_) {
				opportunityAuthorIds = new Set();
			}
		}

		const scored = scoreRecommendedPosts(candidates, {
			valueEvidence,
			recommendationHead,
			viewerId: viewerId == null ? null : Number(viewerId),
			keywordProfile,
			genreProfile,
			directFollows,
			extendedFollows,
			reactedPostIds,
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

		return {
			ids: scored.map((item) => item.id),
			has_more: candidatePage?.has_more === true,
			next_cursor: candidatePage?.next_cursor || null,
			next_offset: candidatePage?.next_offset,
			use_offset_pagination: candidatePage?.use_offset_pagination === true,
		};
	}

	async recordPostFeedback(userId, postId, kind = 'not_interested') {
		const uId = Number(userId);
		const pId = Number(postId);
		if (!Number.isInteger(uId) || !Number.isInteger(pId)) return false;
		await this._write(`/users/${uId}/post-feedback`, {
			postId: pId,
			kind: String(kind || 'not_interested'),
		});
		return true;
	}

	async getPostFeedbackForUser(userId) {
		const profile = await this._read(
			`/users/${requireId(userId, 'userId')}/recommendation-profile`,
			{ cacheSeconds: 30 },
		).catch(() => null);
		return {
			postIds: Array.isArray(profile?.dislikedPostIds)
				? profile.dislikedPostIds.map(Number).filter(Number.isInteger)
				: [],
			authorIds: Array.isArray(profile?.dislikedAuthors)
				? profile.dislikedAuthors.map(Number).filter(Number.isInteger)
				: [],
			authorCounts: profile?.dislikedAuthorCounts && typeof profile.dislikedAuthorCounts === 'object' ? profile.dislikedAuthorCounts : {},
			tagCounts: profile?.negativeTagCounts && typeof profile.negativeTagCounts === 'object' ? profile.negativeTagCounts : {},
		};
	}

	async getUserRecommendationProfile(userId) {
		const profile = await this._read(
			`/users/${requireId(userId, 'userId')}/recommendation-profile`,
			{ cacheSeconds: 30 },
		).catch(() => null);
		return {
			affinities: Array.isArray(profile?.affinities) ? profile.affinities : [],
			genreAffinities: Array.isArray(profile?.genreAffinities) ? profile.genreAffinities : [],
			follows: Array.isArray(profile?.follows) ? profile.follows.map(Number).filter(Number.isInteger) : [],
			extendedFollows: Array.isArray(profile?.extendedFollows) ? profile.extendedFollows.map(Number).filter(Number.isInteger) : [],
			reacted: Array.isArray(profile?.reacted) ? profile.reacted.map(Number).filter(Number.isInteger) : [],
			dislikedPostIds: Array.isArray(profile?.dislikedPostIds) ? profile.dislikedPostIds.map(Number).filter(Number.isInteger) : [],
			dislikedAuthors: Array.isArray(profile?.dislikedAuthors) ? profile.dislikedAuthors.map(Number).filter(Number.isInteger) : [],
			dislikedAuthorCounts: profile?.dislikedAuthorCounts && typeof profile.dislikedAuthorCounts === 'object' ? profile.dislikedAuthorCounts : {},
			negativeTagCounts: profile?.negativeTagCounts && typeof profile.negativeTagCounts === 'object' ? profile.negativeTagCounts : {},
			blockedAuthors: Array.isArray(profile?.blockedAuthors) ? profile.blockedAuthors.map(Number).filter(Number.isInteger) : [],
			mutedAuthors: Array.isArray(profile?.mutedAuthors) ? profile.mutedAuthors.map(Number).filter(Number.isInteger) : [],
		};
	}

	async getRelatedPostIds({ postId, limit = 30, offset = 0, cursor = null, keyset = false } = {}) {
		const normalizedPostId = Number(postId);
		const normalizedLimit = this._limit(limit, 30);
		const normalizedOffset = this._offset(offset);
		const emptyPage = { ids: [], has_more: false, next_cursor: null, next_offset: normalizedOffset, use_offset_pagination: true };
		if (!Number.isSafeInteger(normalizedPostId) || normalizedPostId <= 0) return emptyPage;
		const decodedCursor = typeof cursor === 'string' && cursor.trim()
			? decodePostCursor(cursor.trim())
			: null;
		const keysetMode = keyset === true || (decodedCursor != null && Number.isInteger(decodedCursor.position));
		const page = await this._read(this._query(`/posts/${normalizedPostId}/related`, {
			limit: normalizedLimit,
			offset: keysetMode ? 0 : normalizedOffset,
			cursor: decodedCursor ? encodePostCursor(decodedCursor) : null,
		}), { cacheSeconds: 0 });
		if (!page) return emptyPage;
		const ids = (Array.isArray(page.ids) ? page.ids : []).map(Number).filter(Number.isSafeInteger);
		if (keysetMode) {
			const tiers = {};
			if (page.tiers && typeof page.tiers === 'object') {
				for (const [id, tier] of Object.entries(page.tiers)) {
					if (Number.isInteger(Number(tier))) tiers[Number(id)] = Number(tier);
				}
			}
			return {
				ids,
				has_more: page.has_more === true,
				next_cursor: typeof page.next_cursor === 'string' ? page.next_cursor : null,
				next_offset: null,
				use_offset_pagination: false,
				tiers,
			};
		}
		return {
			ids,
			has_more: page.has_more === true,
			next_cursor: null,
			next_offset: Number.isInteger(Number(page.next_offset)) ? Number(page.next_offset) : normalizedOffset + ids.length,
			use_offset_pagination: true,
		};
	}

	async getProfilePostIds({ userId, subType = 'all', order = 'latest', limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null, viewerId = null } = {}) {
		if (order !== 'latest') { beforeId = null; cursor = null; cursorCreatedAt = null; cursorId = null; }
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		return this._read(this._query(`/users/${requireReadUserId(userId)}/post-ids`, {
			order,
			viewerId: viewerId == null ? null : assertOrdinaryUserId(viewerId),
			subType: String(subType || 'all'),
			limit: this._limit(limit, 30),
			offset: (decodedCursor || (beforeId != null && Number(beforeId) > 0)) ? 0 : this._offset(offset),
			beforeId: beforeId == null ? null : requireId(beforeId, 'beforeId', 1),
			cursor: decodedCursor ? encodePostCursor(decodedCursor) : (cursor || null),
			includePosts: 'true',
		}), { cacheSeconds: 0 });
	}

	async orderedSearchWindow(options) {
		let window;
		try {
			// A worker too old to understand this scope must fail closed, not run global search.
			const path = options.profileReaction ? '/posts/search/profile-reactions/window' : '/posts/search/window';
			const body = options.profileReaction
				? { ...options, profileReaction: { ...options.profileReaction, order_version: PROFILE_REACTION_ORDER_VERSION } }
				: options;
			window = await this._read(path, { body, cacheSeconds: 0 });
		} catch (error) {
			if (error.status !== 404) throw error;
		}
		if (!Array.isArray(window?.points) || typeof window.more !== 'boolean'
			|| (options.profileReaction && window.reaction_order !== PROFILE_REACTION_ORDER_VERSION)) {
			throw Object.assign(new Error('D1 worker does not support ordered search windows'), { statusCode: 503 });
		}
		if (Array.isArray(window.posts)) window.posts = window.posts.map(normalizePost).filter(Boolean);
		return window;
	}

	async searchPostIds(query, limit = 30, offset = 0, beforeId = null, viewerId = null, options = {}) {
		const cursor = options?.cursor || null;
		const cursorCreatedAt = options?.cursorCreatedAt || null;
		const cursorId = options?.cursorId || null;
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		return this._read(this._query('/posts/search/ids', {
			q: String(query || ''),
			searchFilters: options.searchFilters ? JSON.stringify(options.searchFilters) : null,
			viewerId: viewerId == null ? null : requireId(viewerId, 'viewerId'),
			limit: this._limit(limit, 30),
			offset: (decodedCursor || (beforeId != null && Number(beforeId) > 0)) ? 0 : this._offset(offset),
			beforeId: beforeId == null ? null : requireId(beforeId, 'beforeId', 1),
			cursor: decodedCursor ? encodePostCursor(decodedCursor) : (cursor || null),
			includePosts: 'true',
		}), { cacheSeconds: 0 });
	}

	async searchPosts(query, limit = 20) {
		const posts = await this._read(this._query('/posts/search', { q: String(query || ''), limit: this._limit(limit) }), { cacheSeconds: 0 });
		return Array.isArray(posts) ? posts.map(normalizePost) : [];
	}

	async getReplyPostIds(parentPostId, limit = 50, offset = 0, options = {}) {
		const cursor = options?.cursor || null;
		const cursorCreatedAt = options?.cursorCreatedAt || null;
		const cursorId = options?.cursorId || null;
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		return this._read(this._query(`/posts/${requireId(parentPostId, 'parentPostId', 1)}/reply-ids`, {
			limit: this._limit(limit, 50),
			offset: decodedCursor ? 0 : this._offset(offset),
			cursor: decodedCursor ? encodePostCursor(decodedCursor) : (cursor || null),
			order: ['popular', 'related'].includes(options?.order) ? options.order : null,
		}), { cacheSeconds: 0 });
	}

	async getThreadReplyPostIds(parentPostId, limit = 50, offset = 0) {
		try {
			const page = await this._read(this._query(`/posts/${requireId(parentPostId, 'parentPostId', 1)}/thread-reply-ids`, {
				limit: this._limit(limit, 50, 500), offset: this._offset(offset),
			}), { cacheSeconds: 0 });
			if (!Array.isArray(page?.ids) || typeof page?.has_more !== 'boolean') {
				throw new Error('Invalid D1 thread reply page');
			}
			return page;
		} catch (error) {
			// 現行 Worker は空のスレッドにも 200 を返す。404 は経路を持たない旧版との互換用。
			if (error?.status !== 404) throw error;
			return this.getReplyPostIds(parentPostId, limit, offset);
		}
	}

	async getPostDetail(id, currentUserId = null) {
		return this._read(this._query(`/posts/${requireId(id, 'postId', 1)}/detail`, {
			currentUserId: currentUserId == null ? null : requireId(currentUserId, 'currentUserId'),
		}));
	}

	async getTrendingPosts(limit = 20) {
		const posts = await this._read(this._query('/posts/trending', { limit: this._limit(limit) }), { cacheSeconds: 30 });
		return Array.isArray(posts) ? posts.map(normalizePost) : [];
	}

	async getTrendingHashtags(limit = 10, options = {}) {
		const type = typeof options === 'string' ? options : options?.type;
		const queryParams = { limit: this._limit(limit, 10, 50) };
		if (type) queryParams.type = type;
		if (options?.summary) queryParams.summary = 'true';
		const res = await this._read(this._query('/posts/trending-hashtags', queryParams), { cacheSeconds: 30 });
		if (res && typeof res === 'object' && !Array.isArray(res)) {
			return {
				trends: Array.isArray(res.trends) ? res.trends : [],
				hashtags: Array.isArray(res.hashtags) ? res.hashtags : [],
				tags: Array.isArray(res.tags) ? res.tags : [],
				words: Array.isArray(res.words) ? res.words : (Array.isArray(res.tags) ? res.tags : []),
			};
		}
		return Array.isArray(res) ? res : [];
	}

	async searchHashtags(prefix, limit = 10, viewerId = null) {
		const query = isHashtagQuery(prefix);
		if (!query) return [];
		const res = await this._read(this._query('/posts/hashtags/search', {
			q: query,
			limit: this._limit(limit, 10, 20),
			viewerId: viewerId == null ? 0 : Number(viewerId),
		}), { cacheSeconds: 0 });
		const hashtags = Array.isArray(res?.hashtags) ? res.hashtags : [];
		return hashtags
			.filter((item) => typeof item?.tag_name === 'string')
			.map((item) => ({
				tag_name: item.tag_name,
				occurrence_count: Number(item.occurrence_count) || 0,
			}));
	}

	async getPostCount(userId) {
		const res = await this._read(`/users/${requireReadUserId(userId)}/posts/count`, { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	async getMediaCount(userId) {
		const res = await this._read(`/users/${requireReadUserId(userId)}/media/count`, { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	async getMediaPosts(userId, limit = 15, offset = 0, type = null, options = {}) {
		const cursor = options?.cursor || null;
		const decodedCursor = typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null;
		const query = {
			limit: this._limit(limit, 15, 100),
			offset: decodedCursor ? 0 : this._offset(offset),
			cursor: decodedCursor ? encodePostCursor(decodedCursor) : (cursor || undefined),
		};
		if (type && (type === 'image' || type === 'video')) {
			query.type = type;
		}
		const list = await this._read(this._query(`/users/${requireId(userId, 'userId')}/media`, query), { cacheSeconds: 0 });
		return Array.isArray(list) ? list : (list?.media_items || []);
	}

	async getReplyCount(postId) {
		const res = await this._read(`/posts/${requireId(postId, 'postId', 1)}/replies/count`, { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	async toggleLike(userId, postId) {
		const result = await this._write(`/posts/${requireId(postId, 'postId', 1)}/like`, { userId: requireId(userId, 'userId') });
		return result;
	}

	async getLikeCount(postId) {
		const res = await this._read(`/posts/${requireId(postId, 'postId', 1)}/likes/count`, { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	async hasUserLikedPost(userId, postId) {
		const res = await this._read(this._query(`/posts/${requireId(postId, 'postId', 1)}/likes/check`, {
			userId: requireId(userId, 'userId'),
		}), { cacheSeconds: 0 });
		return typeof res === 'boolean' ? res : !!res?.liked;
	}

	async getLikeIds(userId, options = {}) {
		const limit = Number(options?.limit);
		const path = Number.isSafeInteger(limit) && limit > 0
			? this._query(`/users/${requireId(userId, 'userId')}/likes/ids`, {
				limit,
				offset: Number.isSafeInteger(Number(options?.offset)) && Number(options.offset) > 0 ? Number(options.offset) : 0,
			})
			: `/users/${requireId(userId, 'userId')}/likes/ids`;
		const list = await this._read(path, { cacheSeconds: 0 });
		return Array.isArray(list) ? list.map(Number) : [];
	}

	async queryCollection(operation, ...values) {
		return this._write('/collections/query', { operation, values });
	}

	async toggleStar(userId, postId) {
		const result = await this._write(`/posts/${requireId(postId, 'postId', 1)}/star`, { userId: requireId(userId, 'userId') });
		return result;
	}

	async getStarCount(postId) {
		const res = await this._read(`/posts/${requireId(postId, 'postId', 1)}/stars/count`, { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	async hasUserStarredPost(userId, postId) {
		const res = await this._read(this._query(`/posts/${requireId(postId, 'postId', 1)}/stars/check`, {
			userId: requireId(userId, 'userId'),
		}), { cacheSeconds: 0 });
		return typeof res === 'boolean' ? res : !!res?.starred;
	}

	async getStarIds(userId, options = {}) {
		const limit = Number(options?.limit);
		const path = Number.isSafeInteger(limit) && limit > 0
			? this._query(`/users/${requireId(userId, 'userId')}/stars/ids`, {
				limit,
				offset: Number.isSafeInteger(Number(options?.offset)) && Number(options.offset) > 0 ? Number(options.offset) : 0,
			})
			: `/users/${requireId(userId, 'userId')}/stars/ids`;
		const list = await this._read(path, { cacheSeconds: 0 });
		return Array.isArray(list) ? list.map(Number) : [];
	}

	async togglePin(userId, postId) {
		return this._write(`/posts/${requireId(postId, 'postId', 1)}/pin`, { userId: requireId(userId, 'userId') });
	}

	async getPinnedPosts(userId) {
		const posts = await this._read(`/users/${requireReadUserId(userId)}/pinned`, { cacheSeconds: 0 });
		return Array.isArray(posts) ? posts.map(normalizePost) : [];
	}

	async getPinnedPostId(userId) {
		const res = await this._read(`/users/${requireReadUserId(userId)}/pinned/id`, { cacheSeconds: 0 });
		if (res == null) return null;
		if (typeof res === 'number') return res;
		return res.postId != null ? Number(res.postId) : (res.id != null ? Number(res.id) : null);
	}

	async repostPost(userId, postId, knownOriginal = null) {
		const post = await this._write(`/posts/${requireId(postId, 'postId', 1)}/repost`, {
			userId: requireId(userId, 'userId'),
			...(knownOriginal ? { lock: Boolean(knownOriginal.lock) } : {}),
		});
		return normalizePost(post);
	}

	async getReposts(userId) {
		const posts = await this._read(`/users/${requireId(userId, 'userId')}/reposts`, { cacheSeconds: 0 });
		return Array.isArray(posts) ? posts.map(normalizePost) : [];
	}

	async getRepostCount(postId) {
		const res = await this._read(`/posts/${requireId(postId, 'postId', 1)}/reposts/count`, { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	async getDmList(userId) {
		return this._read(this._query('/dm/list', { userId: requireId(userId, 'userId') }), { cacheSeconds: 0 });
	}

	async getOrCreateDmChannel(userId1, userId2) {
		return this._write('/dm/channel', {
			userId1: requireId(userId1, 'userId1'),
			userId2: requireId(userId2, 'userId2'),
		});
	}

	async getDmMessages(channelId, limit = 50, offset = 0) {
		return this._read(this._query(`/dm/messages/${encodeURIComponent(String(channelId))}`, {
			limit: this._limit(limit, 50), offset: this._offset(offset),
		}), { cacheSeconds: 0 });
	}

	async sendDmMessage(channelId, senderId, content, meta = {}) {
		return this._write('/dm/messages', {
			channelId: String(channelId),
			senderId: requireId(senderId, 'senderId'),
			content,
			...(meta || {}),
		});
	}

	async markDmMessagesAsRead(channelId, userId) {
		return this._write('/dm/read', { channelId: String(channelId), userId: requireId(userId, 'userId') });
	}

	async getUnreadDmCount(userId) {
		const res = await this._read(this._query('/dm/unread', { userId: requireId(userId, 'userId') }), { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	async getGroupDmsForUser(userId, { limit = 50, offset = 0 } = {}) {
		const list = await this._read(this._query(`/users/${requireId(userId, 'userId')}/group-dms`, {
			limit: this._limit(limit, 50),
			offset: this._offset(offset),
		}), { cacheSeconds: 2 });
		return Array.isArray(list) ? list.map((item) => serializeGroupDm(item, userId)) : [];
	}

	async getGroupDmVisibilityDataForUser(userId, dmIds = null) {
		const path = `/users/${requireId(userId, 'userId')}/group-dms/visibility`;
		const ids = dmIds == null ? null : [...new Set(dmIds.map(String))].sort();
		if (ids?.length === 0) return [];
		const list = await this._read(ids ? this._query(path, { dmIds: JSON.stringify(ids) }) : path, { cacheSeconds: 2 });
		return Array.isArray(list) ? list : [];
	}

	async listGroupDmsForUser(userId) {
		const list = await this._read(`/users/${requireId(userId, 'userId')}/group-dms/ids`, { cacheSeconds: 2 });
		return Array.isArray(list) ? list.map((id) => String(id)) : [];
	}

	async getForyouRelevanceProfile(userId) {
		const id = Number(userId);
		if (!Number.isSafeInteger(id) || id <= 0) {
			return { follows: [], affinities: [], genreAffinities: [], blockedAuthors: [] };
		}
		const res = await this._read(`/users/${id}/foryou-relevance-profile`, { cacheSeconds: 0 });
		return {
			follows: Array.isArray(res?.follows) ? res.follows.map(Number).filter((fid) => Number.isSafeInteger(fid) && fid > 0) : [],
			affinities: Array.isArray(res?.affinities) ? res.affinities.map((row) => ({
				keyword: row.keyword,
				score: Number(row.score) || 0,
				...(row.updated_at !== undefined ? { updated_at: row.updated_at } : {}),
			})) : [],
			genreAffinities: Array.isArray(res?.genreAffinities) ? res.genreAffinities.map((row) => ({
				genre: row.genre,
				score: Number(row.score) || 0,
				...(row.updated_at !== undefined ? { updated_at: row.updated_at } : {}),
			})) : [],
			blockedAuthors: Array.isArray(res?.blockedAuthors) ? res.blockedAuthors.map(Number).filter((bid) => Number.isSafeInteger(bid) && bid > 0) : [],
		};
	}

	async getGroupDm(dmId) {
		if (dmId == null || dmId === '') return null;
		const dm = await this._read(`/group-dms/${encodeURIComponent(String(dmId))}`, { cacheSeconds: 2 });
		return serializeGroupDm(dm);
	}

	async createGroupDm(dmData) {
		const dm = await this._write('/group-dms', {
			hostId: requireId(dmData.hostId, 'hostId'),
			member: this._normalizeIds(dmData.member || []),
			accepted: this._normalizeIds(dmData.accepted || dmData.member || []),
			title: String(dmData.title || ''),
		});
		return serializeGroupDm(dm, dmData.hostId);
	}

	async updateGroupDm(dmId, updates, expectedPost = undefined, expectedState = undefined, guardedHistory = false) {
		if (updates.host_id !== undefined || updates.hostId !== undefined) await this._assertDesignatedImageCustody();
		let dm;
		try {
			dm = await this._write(`/group-dms/${encodeURIComponent(String(dmId))}/${guardedHistory ? 'update-history-guarded' : 'update'}`, { ...updates, ...(expectedPost === undefined ? {} : { _expectedPost: expectedPost }), ...(expectedState ? { _expectedState: expectedState } : {}) });
		} catch (error) {
			if (guardedHistory && error.status === 404) error.code = 'DM_GUARDED_UPDATE_UNAVAILABLE';
			throw error;
		}
		return serializeGroupDm(dm, dm?.host_id ?? dm?.hostId);
	}

	async editGroupDmMessage(dmId, messageId, userId, content, e2e = null) {
		return this._write(`/group-dms/${encodeURIComponent(String(dmId))}/edit-message`, {
			messageId: String(messageId), userId: requireId(userId, 'userId'), content, ...(e2e ? { e2e } : {}),
		});
	}

	async updateGroupDmMessageReactions(dmId, messageId, userId, emoji, action) {
		const result = await this._write(`/group-dms/${encodeURIComponent(String(dmId))}/message-reactions`, {
			messageId: String(messageId), userId: requireId(userId, 'userId'), emoji, action,
		});
		return result && typeof result === 'object' ? result : { error: 'not_found' };
	}

	async getGroupDmReactionTarget(dmId, messageId, userId) {
		const query = new URLSearchParams({ messageId: String(messageId), userId: requireId(userId, 'userId') });
		return this._read(`/group-dms/${encodeURIComponent(String(dmId))}/reaction-target?${query}`, { cacheSeconds: 0 });
	}

	async getGroupDmReadTarget(dmId, messageId, userId) {
		const query = new URLSearchParams({ messageId: String(messageId), userId: requireId(userId, 'userId') });
		return this._read(`/group-dms/${encodeURIComponent(String(dmId))}/read-target?${query}`, { cacheSeconds: 0 });
	}

	async setGroupDmReaction(dmId, messageId, userId, reaction, add, expected) {
		return this._write(`/group-dms/${encodeURIComponent(String(dmId))}/reaction-target`, {
			messageId: String(messageId), userId: requireId(userId, 'userId'), reaction, add, expected,
		});
	}

	async appendToGroupDm(dmId, message, senderId = null, options = undefined) {
		const action = options?.requestId != null ? 'messages-idempotent' : (options ? 'messages-guarded' : 'messages');
		const dm = await this._write(`/group-dms/${encodeURIComponent(String(dmId))}/${action}`, {
			message,
			senderId: senderId == null ? null : requireId(senderId, 'senderId'),
			...(options || {}),
		});
		if (dm?.idempotencyConflict) return { idempotencyConflict: true };
		const serialized = serializeGroupDm(dm, senderId);
		return dm?.idempotencyReplay ? { ...serialized, idempotencyReplay: dm.idempotencyReplay } : serialized;
	}

	async markGroupDmRead(dmId, userId, cursor = null) {
		return this._write(`/group-dms/${encodeURIComponent(String(dmId))}/read`, {
			userId: requireId(userId, 'userId'),
			...(cursor ? { cursor } : {}),
		});
	}

	async getGroupDmUnreadCounts(userId) {
		const list = await this._read(`/users/${requireId(userId, 'userId')}/group-dms/unread-counts`, { cacheSeconds: 2 });
		return Array.isArray(list) ? list : [];
	}

	async getGroupDmUnreadTotal(userId) {
		const res = await this._read(`/users/${requireId(userId, 'userId')}/group-dms/unread-total`, { cacheSeconds: 2 });
		return Number(res?.total ?? res?.count ?? res ?? 0);
	}

	async deleteGroupDm(dmId, expectedState = undefined) {
		const action = expectedState ? 'delete-guarded' : 'delete';
		const result = await this._write(`/group-dms/${encodeURIComponent(String(dmId))}/${action}`, expectedState ? { expectedState } : {});
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	async leaveGroupDm(dmId, userId, expectedState = undefined) {
		if (!expectedState || Number(expectedState.host_id) === Number(userId)) await this._assertDesignatedImageCustody();
		const result = await this._write(`/group-dms/${encodeURIComponent(String(dmId))}/leave`, {
			userId: requireId(userId, 'userId'),
			...(expectedState ? { expectedState } : {}),
		});
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	async findGroupDmByMembers(memberIds) {
		const ids = this._normalizeIds(memberIds);
		if (ids.length === 0) return null;
		const dm = await this._read('/group-dms/find-by-members', { body: { memberIds: ids }, cacheSeconds: 0 });
		return serializeGroupDm(dm);
	}

	async getDmPublicKeys(userIds) {
		const ids = this._normalizeIds(userIds);
		if (ids.length === 0) return [];
		return this._fetchBatched(ids, async (chunk) => {
			const list = await this._read(`/dm-e2e-keys?user_ids=${encodeURIComponent(chunk.join(','))}`, { cacheSeconds: 0 });
			return Array.isArray(list) ? list : [];
		});
	}

	async setDmPublicKey(userId, publicKey) {
		await this._write('/dm-e2e-keys', {
			userId: requireId(userId, 'userId'),
			publicKey: String(publicKey),
		});
	}

	async getDmKeyMaterial(userId) {
		const result = await this._read(`/dm-e2e-keys/material?user_id=${requireId(userId, 'userId')}`, { cacheSeconds: 0 });
		return result || null;
	}

	async setDmKeyMaterial(userId, material) {
		const result = await this._write('/dm-e2e-keys/material', {
			userId: requireId(userId, 'userId'),
			publicKey: material.publicKey == null ? null : String(material.publicKey),
			wrappedPrivateKey: String(material.wrappedPrivateKey),
			salt: String(material.salt),
			challenge: String(material.challenge),
			verifier: String(material.verifier),
			kdfParams: material.kdfParams || null,
		});
		return Number(result?.version || 0);
	}

	async updateDmKeyChallenge(userId, patch) {
		await this._write('/dm-e2e-keys/challenge', {
			userId: requireId(userId, 'userId'),
			...patch,
		});
	}

	async getDmUnlockState(userId, sessionHash) {
		const result = await this._read(
			`/dm-e2e-session-state?user_id=${requireId(userId, 'userId')}&session_hash=${encodeURIComponent(String(sessionHash))}`,
			{ cacheSeconds: 0 },
		);
		return result || null;
	}

	async getDmKeyProofState(userId, sessionHash) {
		const result = await this._read(
			`/dm-e2e-keys/material?user_id=${requireId(userId, 'userId')}&proof_session_hash=${encodeURIComponent(String(sessionHash))}`,
			{ cacheSeconds: 0 },
		);
		if (result && typeof result.configured === 'boolean') {
			return {
				configured: result.configured,
				version: Number(result.version || 0),
				proved_version: Number(result.proved_version || 0),
			};
		}
		// 証明状態を返さない Worker では素材の応答から組み立て、必要なときだけ解錠状態を引く。
		const configured = Boolean(result?.wrapped_private_key);
		if (!configured) return { configured: false, version: 0, proved_version: 0 };
		const state = await this.getDmUnlockState(userId, sessionHash);
		return {
			configured: true,
			version: Number(result.version || 0),
			proved_version: Number(state?.proved_version || 0),
		};
	}

	async setDmPendingVerifier(userId, sessionHash, pending_verifier, expiresAt) {
		await this._write('/dm-e2e-session-state/pending-verifier', {
			userId: requireId(userId, 'userId'),
			sessionHash: String(sessionHash),
			pending_verifier: pending_verifier == null ? null : String(pending_verifier),
			expiresAt,
		});
	}

	async recordDmUnlockFailure(userId, sessionHash, maxFailures) {
		return this._write('/dm-e2e-session-state/failure', {
			userId: requireId(userId, 'userId'),
			sessionHash: String(sessionHash),
			maxFailures: Number(maxFailures),
		});
	}

	async clearDmUnlockFailures(userId, sessionHash = null) {
		await this._write('/dm-e2e-session-state/clear-failures', {
			userId: requireId(userId, 'userId'),
			sessionHash: sessionHash == null ? null : String(sessionHash),
		});
	}

	async markDmProved(userId, sessionHash, version) {
		await this._write('/dm-e2e-session-state/proved', {
			userId: requireId(userId, 'userId'),
			sessionHash: String(sessionHash),
			version: Number(version),
		});
	}





	async getDmConversationKeyState(dmId, userId) {
		const result = await this._read(
			`/dm-conversation-keys/state?dm_id=${encodeURIComponent(String(dmId))}&user_id=${requireId(userId, 'userId')}`,
			{ cacheSeconds: 0 },
		);
		return result || { current_version: 0, versions: [], mine: null };
	}

	async getDmConversationKeyCurrent(dmId) {
		const result = await this._read(
			`/dm-conversation-keys/state?dm_id=${encodeURIComponent(String(dmId))}&user_id=0&current_only=1`,
			{ cacheSeconds: 0 },
		);
		if (result && Array.isArray(result.member_ids)) {
			return {
				current_version: Number(result.current_version || 0),
				member_ids: result.member_ids.map(Number),
			};
		}
		// 現在の版だけを返さない Worker では全版の応答から取り出す。
		const currentVersion = Number(result?.current_version || 0);
		const current = (result?.versions || []).find((entry) => Number(entry.version) === currentVersion);
		return {
			current_version: currentVersion,
			member_ids: (current?.members || []).map((member) => Number(member.user_id)),
		};
	}

	async getDmConversationKey(dmId, version, userId) {
		const result = await this._read(
			`/dm-conversation-keys/one?dm_id=${encodeURIComponent(String(dmId))}&version=${Number(version)}&user_id=${requireId(userId, 'userId')}`,
			{ cacheSeconds: 0 },
		);
		return result || null;
	}

	async setDmConversationKeys(dmId, version, entries, options = {}) {
		const result = await this._write('/dm-conversation-keys', {
			dmId: String(dmId),
			version: Number(version),
			entries: entries.map((entry) => ({
				userId: Number(entry.userId),
				wrappedKey: String(entry.wrappedKey),
				wrapperPublicKey: String(entry.wrapperPublicKey),
				recipientPublicKey: String(entry.recipientPublicKey || ''),
			})),
			createVersion: options.createVersion === true,
			createdBy: options.createdBy == null ? null : Number(options.createdBy),
		});
		return result?.created === true;
	}

	async getRewardBadgeNotificationEpoch() {
		return (await this._read('/rewards/notification-epoch', { cacheSeconds: 0 }))?.started_at;
	}

	async recordTenureBadgeNotification(userId, badge) {
		const result = await this._write('/rewards/tenure-notification', { userId: requireId(userId, 'userId'), months: badge.months });
		return result?.recorded === true;
	}

	async createNotification(notificationData) {
		return this._write('/notifications', notificationData);
	}

	async getNotifications(userId, limit = 50, offset = 0, filters = {}) {
		const types = Array.isArray(filters?.types)
			? [...new Set(filters.types.filter((type) => typeof type === 'string' && type))]
			: [];
		const fromUserIds = Array.isArray(filters?.fromUserIds)
			? [...new Set(filters.fromUserIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
			: [];
		const list = await this._read(this._query(`/users/${requireId(userId, 'userId')}/notifications`, {
			limit: this._limit(limit, 50, 200), offset: this._offset(offset),
			types: types.length ? types.join(',') : undefined,
			from_user_ids: fromUserIds.length ? fromUserIds.join(',') : undefined,
			// Worker 側が対応していればカーソル・since を受け取る。未対応なら無視される。
			cursor_created_at: filters?.cursor?.createdAt || undefined,
			cursor_id: filters?.cursor?.id || undefined,
			since: filters?.since || undefined,
		}), { cacheSeconds: 0 });
		return Array.isArray(list) ? list : [];
	}

	async markNotificationsAsReadByIds(userId, notificationIds) {
		return this._write(`/users/${requireId(userId, 'userId')}/notifications/read-group`, { notificationIds });
	}

	async markNotificationAsRead(notificationId) {
		return this._write(`/notifications/${requireId(notificationId, 'notificationId', 1)}/read`);
	}

	async markNotificationAsClicked(notificationId) {
		return this._write(`/notifications/${requireId(notificationId, 'notificationId', 1)}/click`);
	}

	async getNotificationById(notificationId) {
		return this._read(`/notifications/${requireId(notificationId, 'notificationId', 1)}`, { cacheSeconds: 0 });
	}

	async deleteNotification(notificationId) {
		const result = await this._write(`/notifications/${requireId(notificationId, 'notificationId', 1)}/delete`);
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	async markAllNotificationsAsRead(userId) {
		return this._write(`/users/${requireId(userId, 'userId')}/notifications/read-all`);
	}

	async markAllNotificationsAsClicked(userId) {
		return this._write(`/users/${requireId(userId, 'userId')}/notifications/click-all`);
	}

	async markNotificationsAsReadByPostId(userId, postId) {
		return this._write(`/users/${requireId(userId, 'userId')}/notifications/read-by-post`, {
			postId: requireId(postId, 'postId', 1),
		});
	}

	async getUnreadNotificationCount(userId) {
		const res = await this._read(`/users/${requireId(userId, 'userId')}/notifications/unread-count`, { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	async getUnreadNotificationCounts(userIds) {
		const ids = this._normalizeIds(userIds);
		const counts = new Map(ids.map((id) => [id, 0]));
		if (ids.length === 0) return counts;
		for (let offset = 0; offset < ids.length; offset += this.batchMaxItems) {
			const chunk = ids.slice(offset, offset + this.batchMaxItems);
			const res = await this._read('/notifications/unread-counts', {
				body: { userIds: chunk },
				cacheSeconds: 0,
			});
			const mapObj = res?.counts && typeof res.counts === 'object' ? res.counts : {};
			for (const id of chunk) {
				if (mapObj[id] != null) counts.set(id, Number(mapObj[id] || 0));
			}
		}
		return counts;
	}

	async createModerationReport(reportData) {
		return mapModerationReport(await this._write('/moderation-reports', reportData));
	}

	async getOpenModerationAppealByUserId(userId) {
		return mapModerationReport(await this._read(
			`/users/${requireId(userId, 'userId')}/moderation-appeal/open`,
			{ cacheSeconds: 0 },
		));
	}

	async getOpenModerationVerificationByUserId(userId) {
		return mapModerationReport(await this._read(
			`/users/${requireId(userId, 'userId')}/moderation-verification/open`,
			{ cacheSeconds: 0 },
		));
	}

	async getModerationReportById(reportId) {
		return mapModerationReport(await this._read(
			`/moderation-reports/${requireId(reportId, 'reportId', 1)}`,
			{ cacheSeconds: 0 },
		));
	}

	async getOpenModerationReportByTarget(targetKind, targetId, options = {}) {
		const body = { targetKind, targetId };
		if (options.reporterUserId != null) body.reporterUserId = Number(options.reporterUserId);
		return mapModerationReport(await this._write('/moderation-reports/open-by-target', body));
	}

	async updateModerationReportSnapshot(reportId, targetSnapshot) {
		return mapModerationReport(await this._write(
			`/moderation-reports/${requireId(reportId, 'reportId', 1)}/snapshot`,
			{ targetSnapshot },
		));
	}

	async listModerationReportsForAdmin(adminId, options = {}) {
		let path = this._query(
			`/moderation-reports/admin/${requireId(adminId, 'adminId')}`,
			{
				status: options.status || 'assigned',
				limit: this._limit(options.limit, 50, 100),
				offset: this._offset(options.offset),
				...(options.targetKind ? { targetKind: String(options.targetKind) } : {}),
				...(options.groupId != null && options.groupId !== '' ? { groupId: String(options.groupId) } : {}),
			},
		);
		// _query は空文字を落とすため、グループ外の明示指定はここで付け直す
		if (options.groupId != null && String(options.groupId) === '') {
			path += `${path.includes('?') ? '&' : '?'}groupId=`;
		}
		const reports = await this._read(path, { cacheSeconds: 0 });
		return Array.isArray(reports) ? reports.map(mapModerationReport).filter(Boolean) : [];
	}

	async getModerationReportSummaryForAdmin(adminId, options = {}) {
		const res = await this._read(this._query(
			`/moderation-reports/admin/${requireId(adminId, 'adminId')}/summary`,
			{ status: options.status || 'assigned' },
		), { cacheSeconds: 0 });
		return {
			total: Number(res?.total || 0),
			by_target_kind: res?.by_target_kind || res?.byTargetKind || {},
			by_group: res?.by_group || res?.byGroup || {},
		};
	}

	async getModerationAdminWorkloads(excludedAdminIds = []) {
		const excluded = this._normalizeIds(excludedAdminIds, { fieldName: 'excludedAdminId' });
		const result = await this._read('/moderation-reports/admin-workloads', {
			body: { excludedAdminIds: excluded },
			cacheSeconds: 0,
		});
		return Array.isArray(result)
			? result.map((row) => ({
				adminId: Number(row.adminId ?? row.admin_id),
				activeCount: Number(row.activeCount ?? row.active_count ?? 0),
			})).filter((row) => Number.isInteger(row.adminId))
			: [];
	}

	async assignModerationReport(reportId, assignment = {}) {
		return mapModerationReport(await this._write(
			`/moderation-reports/${requireId(reportId, 'reportId', 1)}/assign`,
			assignment,
		));
	}

	async getOverdueModerationReports(cutoff, claimStaleBeforeIso = null, limit = 100) {
		const reports = await this._read('/moderation-reports/overdue', {
			body: {
				cutoff,
				...(claimStaleBeforeIso == null || claimStaleBeforeIso === '' ? {} : { claimStaleBefore: claimStaleBeforeIso }),
				limit: this._limit(limit, 100, 100),
			},
			cacheSeconds: 0,
		});
		return Array.isArray(reports) ? reports.map(mapModerationReport).filter(Boolean) : [];
	}

	async countModerationReportsForAdmin(adminId, status = 'assigned') {
		const result = await this._read(this._query(
			`/moderation-reports/admin/${requireId(adminId, 'adminId')}/count`,
			{ status: status || undefined },
		), { cacheSeconds: 0 });
		return Number(result?.count) || 0;
	}

	async getUnassignedModerationReports(limit = 100) {
		const reports = await this._read('/moderation-reports/unassigned', {
			body: { limit: this._limit(limit, 100, 100) },
			cacheSeconds: 0,
		});
		return Array.isArray(reports) ? reports.map(mapModerationReport).filter(Boolean) : [];
	}

	async claimModerationReport(reportId, adminId, claimedAtIso) {
		return mapModerationReport(await this._write(
			`/moderation-reports/${requireId(reportId, 'reportId', 1)}/claim`,
			{ adminId: requireId(adminId, 'adminId'), claimedAt: claimedAtIso },
		));
	}

	async resolveModerationReport(reportId, adminId, resolution) {
		return mapModerationReport(await this._write(
			`/moderation-reports/${requireId(reportId, 'reportId', 1)}/resolve`,
			{ adminId: requireId(adminId, 'adminId'), resolution },
		));
	}

	async updateModerationReportResolution(reportId, resolution) {
		return mapModerationReport(await this._write(
			`/moderation-reports/${requireId(reportId, 'reportId', 1)}/resolution`,
			{ resolution },
		));
	}

	async upsertPushSubscription(userId, subscription) {
		return this._write(`/users/${requireId(userId, 'userId')}/push-subscriptions`, subscription);
	}

	async getPushSubscriptions(userId) {
		const list = await this._read(`/users/${requireId(userId, 'userId')}/push-subscriptions`, { cacheSeconds: 0 });
		return Array.isArray(list) ? list : [];
	}

	async countPushSubscriptions(userId) {
		const res = await this._read(`/users/${requireId(userId, 'userId')}/push-subscriptions/count`, { cacheSeconds: 0 });
		return Number(res?.count || 0);
	}

	async hasPushSubscription(userId, endpoint) {
		const res = await this._write(`/users/${requireId(userId, 'userId')}/push-subscriptions/exists`, {
			endpoint: String(endpoint),
		});
		return Boolean(res?.exists);
	}

	async deletePushSubscription(userId, endpoint) {
		const result = await this._write(`/users/${requireId(userId, 'userId')}/push-subscriptions/delete`, {
			endpoint: String(endpoint),
		});
		return typeof result === 'boolean' ? result : !!result?.success;
	}

	async refreshDailyRanking(day,asOf,cutoff) {
		await this._write('/daily-ranking/refresh',{day,asOf,cutoff}); return true;
	}
	async readDailyRanking(scope,metric,id) {
		return this._read(this._query('/daily-ranking/board',{scope,metric,id}),{cacheSeconds:0});
	}
	async getDailyRankingMedalists() { return this._read('/daily-ranking/podium',{cacheSeconds:0}); }

	async getRanking(type, limit = 50) {
		const list = await this._read(this._query(`/ranking/${encodeURIComponent(String(type))}`, {
			limit: this._limit(limit, 50, 100),
		}), { cacheSeconds: 0 });
		return Array.isArray(list) ? list : (list?.data || []);
	}

	async getUserRanking(type, userId) {
		return this._read(`/users/${requireId(userId, 'userId')}/ranking/${encodeURIComponent(String(type))}`, { cacheSeconds: 0 });
	}

	async addLog(entry) {
		return this._write('/logs', entry);
	}

	async getLogs(limit = 20, offset = 0) {
		const list = await this._read(this._query('/logs', {
			limit: this._limit(limit, 20, 100), offset: this._offset(offset),
		}), { cacheSeconds: 0 });
		return Array.isArray(list) ? list : [];
	}

	async getUserPostSubscribers(authorUserId) {
		const id = Number(authorUserId);
		if (!Number.isSafeInteger(id) || id <= 0) return [];
		const subscribers = await this._read(`/users/${id}/post-subscribers`, { cacheSeconds: 0 });
		if (!Array.isArray(subscribers)) return [];
		return subscribers
			.map((sub) => ({
				userId: Number(sub?.userId ?? sub?.user_id ?? sub?.id),
				mode: sub?.mode,
			}))
			.filter((sub) => Number.isInteger(sub.userId) && sub.userId > 0 && typeof sub.mode === 'string');
	}

	// ==================== Polls ====================

	async createPoll(pollData) {
		const payload = { ...pollData };
		if (payload.id == null) {
			payload.id = Math.floor(Math.random() * 900000000000) + 100000000000;
		}
		return this._write('/polls', payload);
	}

	async getPollPostId(pollId) {
		const poll = await this._read(this._query(`/polls/${requireId(pollId, 'pollId')}`, {
			postIdOnly: 'true',
		}), { cacheSeconds: 0 });
		return poll?.post_id ?? null;
	}

	async getPollById(pollId, currentUserId = null) {
		return this._read(this._query(`/polls/${requireId(pollId, 'pollId')}`, {
			currentUserId: currentUserId == null ? null : requireId(currentUserId, 'currentUserId'),
		}), { cacheSeconds: 0 });
	}

	async getPollsByIds(pollIds, currentUserId = null) {
		const res = await this._read(this._query('/polls/by-ids', {
			pollIds: (pollIds || []).map((id) => String(id).trim()).filter(Boolean).join(','),
			currentUserId: currentUserId == null ? null : requireId(currentUserId, 'currentUserId'),
		}), { cacheSeconds: 0 });
		const map = new Map();
		if (Array.isArray(res)) {
			for (const p of res) {
				if (p && p.id != null) map.set(String(p.id), p);
			}
		}
		return map;
	}

	async votePoll({ pollId, userId, optionIds = [], otherText = null }) {
		const validOptionIds = (optionIds || []).map(Number);
		const votes = validOptionIds.map((optId) => ({
			id: require('crypto').randomInt(100000000000, 999999999999),
			optionId: optId,
		}));
		return this._write(`/polls/${requireId(pollId, 'pollId')}/vote`, {
			userId: requireId(userId, 'userId'),
			optionIds: validOptionIds,
			otherText,
			votes,
		});
	}

	async getExpiredUnnotifiedPolls() {
		const res = await this._read('/polls/expired-unnotified', { cacheSeconds: 0 });
		return Array.isArray(res) ? res : [];
	}

	async markPollClosedNotified(pollId) {
		return this._write(`/polls/${requireId(pollId, 'pollId')}/mark-notified`, {});
	}

	async getPollVoters(pollId, { limit = 500, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Math.trunc(Number(limit)) || 500, 1000));
		const safeOffset = Math.max(0, Math.trunc(Number(offset)) || 0);
		const res = await this._read(this._query(`/polls/${requireId(pollId, 'pollId')}/voters`, { limit: safeLimit, offset: safeOffset }), { cacheSeconds: 0 });
		return Array.isArray(res) ? res : [];
	}

	// ==================== Post Activities ====================

	async getRepostsOfPost(postId, limit = 50, offset = 0) {
		const list = await this._read(this._query(`/posts/${requireId(postId, 'postId')}/reposts`, {
			limit: this._limit(limit, 50, 100),
			offset: this._offset(offset),
		}), { cacheSeconds: 0 });
		return Array.isArray(list) ? list : [];
	}

	async getLikesOfPost(postId, limit = 50, offset = 0) {
		const list = await this._read(this._query(`/posts/${requireId(postId, 'postId')}/likes`, {
			limit: this._limit(limit, 50, 100),
			offset: this._offset(offset),
		}), { cacheSeconds: 0 });
		return Array.isArray(list) ? list : [];
	}

	async getStarsOfPost(postId, limit = 50) {
		const list = await this._read(this._query(`/posts/${requireId(postId, 'postId')}/stars`, {
			limit: this._limit(limit, 50, 100),
		}), { cacheSeconds: 0 });
		return Array.isArray(list) ? list : [];
	}

	async getQuotesOfPost(postId, limit = 50, offset = 0) {
		const list = await this._read(this._query(`/posts/${requireId(postId, 'postId')}/quotes`, {
			limit: this._limit(limit, 50, 100),
			offset: this._offset(offset),
		}), { cacheSeconds: 0 });
		return Array.isArray(list) ? list.map(normalizePost) : [];
	}

	async getQuoteCount(postId) {
		const res = await this._read(`/posts/${requireId(postId, 'postId', 1)}/quotes/count`, { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	// ==================== Post Events (Outbox) ====================

	async processPostCreatedEvent(event) {
		const postId = Number(event?.post_id ?? event?.payload?.postId);
		if (!Number.isSafeInteger(postId) || postId <= 0) return;
		const post = await this.getPostById(postId);
		if (!post) return;
		const tags = Array.isArray(post.tags) ? post.tags : [];
		const genres = normalizePostGenres(post.genres);
		if (tags.length === 0 && genres.length === 0) return;
		if (tags.length > 0) {
			await this._write(`/users/${Number(post.userId)}/keyword-affinity`, { tags, delta: 1 });
		}
		if (genres.length > 0) {
			await this._write(`/users/${Number(post.userId)}/genre-affinity`, { genres, delta: 1 })
				.catch(() => {});
		}
	}

	async enqueuePostEvent(eventType, payload, { postId = null, availableAt = null } = {}) {
		const body = {
			eventType: String(eventType),
			postId: postId == null ? null : requireId(postId, 'postId'),
			payload: payload || {},
			availableAt: availableAt ? new Date(availableAt).toISOString() : null,
		};
		return this._write('/post-events/enqueue', body);
	}

	async claimPostEvents(limit = 50, workerId = null) {
		const body = {
			limit: this._limit(limit, 50, 500),
			workerId: workerId == null ? null : String(workerId),
		};
		const events = await this._write('/post-events/claim', body);
		return Array.isArray(events) ? events : [];
	}

	async completePostEvent(eventId) {
		const res = await this._write(`/post-events/${requireId(eventId, 'eventId', 1)}/complete`, {});
		return res?.success === true;
	}

	async failPostEvent(eventId, error, retryAt = null) {
		const body = {
			error: String(error?.message || error || 'Unknown error'),
			retryAt: retryAt ? new Date(retryAt).toISOString() : null,
		};
		const res = await this._write(`/post-events/${requireId(eventId, 'eventId', 1)}/fail`, body);
		return res?.success === true;
	}
	// ==================== Community Notes ====================

	async createNote(noteData = {}) {
		const payload = { ...noteData };
		if (payload.id == null) {
			payload.id = Number(BigInt(`0x${require('crypto').randomUUID().replace(/-/g, '').slice(0, 13)}`) % 9007199254740991n);
		}
		if (payload.postId != null && payload.post_id == null) payload.post_id = payload.postId;
		if (payload.userId != null && payload.user_id == null) payload.user_id = payload.userId;
		if (payload.sources == null) payload.sources = [];
		try {
			return await this._write('/community-notes', payload);
		} catch (error) {
			// ワーカーの理由別エラー（重複／日次上限／投稿上限）を他アダプタと同じ形へそろえる。
			const match = String(error?.message || '').match(/\{.*\}/s);
			if (match) {
				try {
					const parsed = JSON.parse(match[0]);
					if (parsed && typeof parsed.error === 'string') {
						error.message = parsed.error;
						if (parsed.code) error.code = parsed.code;
						error.statusCode = error.status;
					}
				} catch (_) {}
			}
			throw error;
		}
	}

	async getNote(noteId, currentUserId = null) {
		const query = { currentUserId: currentUserId == null ? null : requireId(currentUserId, 'currentUserId') };
		return this._read(this._query(`/community-notes/${requireId(noteId, 'noteId')}`, query), { cacheSeconds: 0 });
	}

	async hasRepostedPost(userId, postId) {
		const res = await this._read(this._query(`/posts/${requireId(postId, 'postId')}/reposts/check`, {
			userId: requireId(userId, 'userId'),
		}), { cacheSeconds: 0 });
		return Boolean(res?.exists ?? res?.hit ?? res === true);
	}

	async listNotesByPost(postId, currentUserId = null, { limit = 100, offset = 0 } = {}) {
		const res = await this._read(this._query(`/posts/${requireId(postId, 'postId')}/notes`, {
			currentUserId: currentUserId == null ? null : requireId(currentUserId, 'currentUserId'),
			limit: this._limit(limit, 100, 1000),
			offset: this._offset(offset),
		}), { cacheSeconds: 0 });
		return Array.isArray(res) ? res : [];
	}

	async listNotesByPostIds(postIds, currentUserId = null) {
		const byPost = new Map();
		const ids = [...new Set((postIds || []).map((id) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return byPost;
		const viewerId = currentUserId == null ? null : requireId(currentUserId, 'currentUserId');
		const notes = await this._fetchBatched(ids, async (chunk) => {
			const res = await this._read('/community-notes/by-posts', {
				body: { ids: chunk, currentUserId: viewerId },
				cacheSeconds: 0,
			});
			return Array.isArray(res) ? res : [];
		});
		for (const note of notes) {
			const postId = Number(note?.postId ?? note?.post_id);
			if (!Number.isSafeInteger(postId)) continue;
			if (!byPost.has(postId)) byPost.set(postId, []);
			byPost.get(postId).push(note);
		}
		return byPost;
	}

	async countNotesByUserSince(userId, since) {
		const res = await this._read(this._query('/community-notes/count', {
			userId: requireId(userId, 'userId'),
			since: since instanceof Date ? since.toISOString() : String(since),
		}), { cacheSeconds: 0 });
		return Number(res?.count ?? res ?? 0);
	}

	async rateNote({ noteId, userId, helpful, weight = 1, maxRatings = 200, relationManifest = null, expectedRatingVersion = null } = {}) {
		try { return await this._write(`/community-notes/${requireId(noteId, 'noteId')}/ratings`, {
			userId: requireId(userId, 'userId'),
			helpful: Boolean(helpful),
			weight: Math.min(1.5,Math.max(1,weight)),
			maxRatings,
			relationManifest,
			expectedRatingVersion,
		}); } catch (error) { if (error.status===409) error.code='NOTE_VOTE_CONFLICT'; throw error; }
	}

	async getNoteVoteEvidence(noteId) {
		return this._read(`/community-notes/${requireId(noteId, 'noteId')}/vote-evidence`, { cacheSeconds: 0 });
	}

	async getNoteConsensusHistories(input) {
		const {historyInput}=require('../noteConsensusHistory');
		const body=historyInput(input.noteId,input.postId,input.before,input.userIds);
		return this._read('/community-notes/consensus-history',{body,cacheSeconds:0});
	}

	async getRatingsSummary(noteIdOrObj, userId = null) {
		let noteId = noteIdOrObj;
		let uid = userId;
		if (noteIdOrObj && typeof noteIdOrObj === 'object') {
			noteId = noteIdOrObj.noteId ?? noteIdOrObj.id;
			uid = noteIdOrObj.userId ?? noteIdOrObj.user_id ?? uid;
		}
		const query = { currentUserId: uid == null ? null : requireId(uid, 'currentUserId') };
		return this._read(this._query(`/community-notes/${requireId(noteId, 'noteId')}/ratings-summary`, query), { cacheSeconds: 0 });
	}

	async listNoteReasonTagDefs({ side } = {}) {
		const res = await this._read(this._query('/note-reason-tags', side ? { side } : {}), { cacheSeconds: 0 });
		const rows = Array.isArray(res) ? res : (Array.isArray(res?.tags) ? res.tags : []);
		return rows.map((r) => ({
			code: String(r.code),
			side: String(r.side),
			label: String(r.label ?? r.label_ja ?? r.code),
			description: r.description ?? null,
			sortOrder: Number(r.sortOrder ?? r.sort_order ?? 0) || 0,
		}));
	}

	async saveNoteRatingReasons({ noteId, userId, codes = [] } = {}) {
		const res = await this._write(`/community-notes/${requireId(noteId, 'noteId')}/rating-reasons`, {
			userId: requireId(userId, 'userId'),
			codes: Array.isArray(codes) ? codes.map(String) : [],
		});
		return Array.isArray(res?.codes) ? res.codes : [];
	}

	// delete support
	async deleteNote(noteId) {
		const result = await this._write(`/community-notes/${requireId(noteId, 'noteId')}`, {}, 'DELETE');
		return result?.success === true;
	}

	// ===== Phase 2 helpers =====
	async listEngagedUsersByPost(postId) {
		const res = await this._read(`/posts/${requireId(postId, 'postId')}/engaged-users`, { cacheSeconds: 0 });
		if (Array.isArray(res)) return res.map(Number).filter(Number.isSafeInteger);
		if (Array.isArray(res?.userIds)) return res.userIds.map(Number).filter(Number.isSafeInteger);
		if (Array.isArray(res?.users)) return res.users.map((u) => Number(u?.id ?? u?.user_id ?? u?.userId)).filter(Number.isSafeInteger);
		return [];
	}

	async listEngagedUsersByPostPage(postId,{afterUserId=0,limit=500}={}) {
		const params=new URLSearchParams({afterUserId:String(Number(afterUserId)||0),limit:String(Math.min(500,Math.max(1,Number(limit)||500)))});
		const res=await this._read(`/posts/${requireId(postId,'postId')}/engaged-users-page?${params}`,{cacheSeconds:0});
		if(Array.isArray(res))return res.map(Number).filter(Number.isSafeInteger);
		return Array.isArray(res?.userIds)?res.userIds.map(Number).filter(Number.isSafeInteger):[];
	}

	async getNoteRelevanceContext(userIds,authorId) {
		const ids=[...new Set([...userIds.map(Number),Number(authorId)])].filter(id=>Number.isSafeInteger(id)&&id>0);
		const result=await this._write('/community-notes/relevance-context',{userIds:ids,authorId:Number(authorId)});
		return {users:result?.users||[],relevanceByUser:new Map(Object.entries(result?.relevanceByUser||{}).map(([id,value])=>[Number(id),Number(value)])),sharedUserIds:new Set((result?.sharedUserIds||[]).map(Number))};
	}

	async createNoteDistribution(data = {}) {
		return this._write('/community-note-distributions', {
			noteId: requireId(data.noteId ?? data.note_id, 'noteId'),
			userId: requireId(data.userId ?? data.user_id, 'userId'),
			tier: data.tier != null ? Number(data.tier) : 1,
			notified: Boolean(data.notified ?? false),
		});
	}

	async getNoteDistribution(noteId, userId) {
		return this._read(this._query('/community-note-distributions', {
			noteId: requireId(noteId, 'noteId'),
			userId: requireId(userId, 'userId'),
		}), { cacheSeconds: 0 });
	}

	async getNoteDistributionStates(noteId,userIds) {
		const rows=[];for(let offset=0;offset<userIds.length;offset+=500){const ids=userIds.slice(offset,offset+500).map(id=>requireId(id,'userId'));
			const result=await this._read(this._query('/community-note-distributions/batch',{noteId:requireId(noteId,'noteId'),userIds:ids.join(',')}),{cacheSeconds:0});
			if(Array.isArray(result))rows.push(...result);
		}return rows;
	}

	async listNoteDistributionsByNote(noteId) {
		const res = await this._read(this._query('/community-note-distributions', { noteId: requireId(noteId, 'noteId') }), { cacheSeconds: 0 });
		return Array.isArray(res) ? res : (Array.isArray(res?.distributions) ? res.distributions : []);
	}

	async listNoteDistributionsByUser(userId) {
		const res = await this._read(this._query('/community-note-distributions', { userId: requireId(userId, 'userId') }), { cacheSeconds: 0 });
		return Array.isArray(res) ? res : (Array.isArray(res?.distributions) ? res.distributions : []);
	}

	async listNoteDistributionsByUserForNotes(userId, noteIds) {
		const ids = [...new Set((noteIds || []).map(Number).filter(Number.isSafeInteger))];
		if (ids.length === 0) return [];
		const res = await this._read(this._query('/community-note-distributions', { userId: requireId(userId, 'userId'), noteIds: ids.join(',') }), { cacheSeconds: 0 });
		const rows = Array.isArray(res) ? res : (Array.isArray(res?.distributions) ? res.distributions : []);
		return rows.filter((row) => ids.includes(Number(row.noteId ?? row.note_id)));
	}

	async getNoteDistributionSummaryByNote(noteId) {
		const rows = await this.listNoteDistributionsByNote(noteId);
		const userIds = rows.map((row) => Number(row.userId ?? row.user_id)).filter(Number.isSafeInteger);
		return { count: userIds.length, userIds };
	}

	async hasUserEngagedWithPost(postId, userId) {
		const page = await this.listEngagedUsersByPostPage(postId, { afterUserId: Number(userId) - 1, limit: 1 });
		return Array.isArray(page) && Number(page[0]) === Number(userId);
	}

	async getCommonFollowIds(userId, otherUserId) {
		return (await this.getCommonFollowData(userId, otherUserId)).commonIds;
	}

	async getCommonFollowData(userId, otherUserId) {
		const res = await this._write('/users/common-follows', { userId: requireId(userId, 'userId'), authorId: requireId(otherUserId, 'otherUserId') });
		return {
			commonIds: (res?.commonIds || []).map(Number).filter(Number.isSafeInteger),
			userCount: Number(res?.userCount || 0),
			authorCount: Number(res?.authorCount || 0),
		};
	}

	async updateNoteDistribution(noteId, userId, fields = {}) {
		return this._write('/community-note-distributions', {
			noteId: requireId(noteId, 'noteId'),
			userId: requireId(userId, 'userId'),
			...(fields.tier != null ? { tier: Number(fields.tier) } : {}),
			...(fields.notified != null ? { notified: Boolean(fields.notified) } : {}),
		});
	}

	async upsertNoteDistribution(data = {}) {
		return this.createNoteDistribution(data);
	}

	async upsertNoteDistributions(rows=[]) {
		for(let offset=0;offset<rows.length;offset+=500)await this._write('/community-note-distributions/batch',{rows:rows.slice(offset,offset+500).map(row=>({noteId:requireId(row.noteId,'noteId'),userId:requireId(row.userId,'userId'),tier:Number(row.tier??1),notified:Boolean(row.notified??false)}))});
		return rows;
	}

	async deleteNoteDistribution(noteId, userId = null) {
		const path = userId == null ? `/community-note-distributions/${requireId(noteId, 'noteId')}` : `/community-note-distributions/${requireId(noteId, 'noteId')}/${requireId(userId, 'userId')}`;
		return this._write(path, {}, 'DELETE');
	}

	async updateNote(noteId, fields = {}) {
		return this._write(`/community-notes/${requireId(noteId, 'noteId')}`, {
			...(fields.status != null ? { status: String(fields.status) } : {}),
			...(fields.stage != null ? { stage: Number(fields.stage) } : {}),
			...(fields.publishedAt != null || fields.published_at != null ? { publishedAt: fields.publishedAt ?? fields.published_at ?? null } : {}),
		}, 'PATCH');
	}

	// Shared group / DM membership helpers (Phase 2)
	async getSharedGroupCount(userId1, userId2) {
		const res = await this._read(this._query('/shared-group-membership', {
			userId1: requireId(userId1, 'userId1'),
			userId2: requireId(userId2, 'userId2'),
		}), { cacheSeconds: 0 });
		return Number(res?.groups ?? res?.groupCount ?? 0);
	}

	async getSharedDmCount(userId1, userId2) {
		const res = await this._read(this._query('/shared-group-membership', {
			userId1: requireId(userId1, 'userId1'),
			userId2: requireId(userId2, 'userId2'),
		}), { cacheSeconds: 0 });
		return Number(res?.dms ?? 0);
	}

	async getSharedGroupMembership(userId1, userId2) {
		const res = await this._read(this._query('/shared-group-membership', {
			userId1: requireId(userId1, 'userId1'),
			userId2: requireId(userId2, 'userId2'),
		}), { cacheSeconds: 0 });
		return {
			groups: Number(res?.groups ?? 0),
			dms: Number(res?.dms ?? 0),
			total: Number(res?.total ?? ((res?.groups || 0) + (res?.dms || 0))),
			bonus: Number(res?.bonus ?? (((res?.groups || 0) + (res?.dms || 0)) > 0 ? 0.2 : 0)),
		};
	}
	async sharedGroupCount(...args) { return this.getSharedGroupCount(...args); }
	async sharedGroupMembership(...args) { return this.getSharedGroupMembership(...args); }
	async hasSharedGroupMembership(userId1, userId2) { return (await this.getSharedGroupCount(userId1, userId2)) > 0; }

	async updatePostRecommendationPenalty(postId, delta = 0.1, max = 1) {
		await this._write(`/posts/${requireId(postId, 'postId')}/recommendation-penalty`, {
			delta: Number(delta) || 0,
			max: Number(max) || 1,
		});
		return true;
	}
	async incrementPostRecommendationPenalty(...args) { return this.updatePostRecommendationPenalty(...args); }
	async addPostRecommendationPenalty(...args) { return this.updatePostRecommendationPenalty(...args); }

	// Override base getUserFollows consistency
	async getUserFollows(userId) {
		return this.getFollowIds(userId);
	}

}
require('../reputation').installD1(D1Adapter);
require('../trustV2').installD1(D1Adapter);
require('../noteRatingRequests').installD1(D1Adapter);
module.exports = D1Adapter;
