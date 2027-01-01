const { forEachWithConcurrency } = require('../../utils/boundedAsync');

/**
 * @typedef {Object} QueryOptions
 * @property {number} [limit]
 * @property {number} [offset]
 * @property {string} [orderBy]
 * @property {'asc'|'desc'} [orderDirection]
 */

class DatabaseAdapter {
	// 通知の (created_at, id) カーソルに対応するアダプタだけ true にする。
	supportsNotificationCursor = false;
	async getPostDrafts() { throw new Error('getPostDrafts not implemented'); }
	async compareAndSetPostDrafts() { throw new Error('compareAndSetPostDrafts not implemented'); }
	async hasPostDraftAttachmentKeys() { throw new Error('hasPostDraftAttachmentKeys not implemented'); }
	async createModLog() { throw new Error('createModLog not implemented'); }
	async searchModLogs() { throw new Error('searchModLogs not implemented'); }
	async getHubEmojiSets(filters = {}) { throw new Error('getHubEmojiSets not implemented'); }
	async getHubEmojiSet() { throw new Error('getHubEmojiSet not implemented'); }
	async getHubEmojiSetsByIds() { throw new Error('getHubEmojiSetsByIds not implemented'); }
	async createHubEmojiSet() { throw new Error('createHubEmojiSet not implemented'); }
	async updateHubEmojiSet() { throw new Error('updateHubEmojiSet not implemented'); }
	async deleteHubEmojiSet() { throw new Error('deleteHubEmojiSet not implemented'); }
	async getHubThemes(filters = {}) { throw new Error('getHubThemes not implemented'); }
	async getHubTheme() { throw new Error('getHubTheme not implemented'); }
	async createHubTheme() { throw new Error('createHubTheme not implemented'); }
	async updateHubTheme() { throw new Error('updateHubTheme not implemented'); }
	async deleteHubTheme() { throw new Error('deleteHubTheme not implemented'); }
	async getHubPocketSetIds() { throw new Error('getHubPocketSetIds not implemented'); }
	async addHubPocketSets() { throw new Error('addHubPocketSets not implemented'); }
	async removeHubPocketSet() { throw new Error('removeHubPocketSet not implemented'); }
	async getHubPocketEmojiSets() { throw new Error('getHubPocketEmojiSets not implemented'); }
	async getReputationProfile(userId, {excludeScope=null}={}) { throw new Error('getReputationProfile() must be implemented'); }
	async setStoredTrustRank(userId, rank) { throw new Error('setStoredTrustRank() must be implemented'); }
	async getTrustBasisProfile(userId, {excludeScope=null}={}) { throw new Error('getTrustBasisProfile() must be implemented'); }
	async getNoteSelectionKeys(userIds) { throw new Error('getNoteSelectionKeys() must be implemented'); }
	async getReputationContext(userIds) { throw new Error('getReputationContext() must be implemented'); }
	async claimNoteNotification(noteId,userId) { throw new Error('claimNoteNotification() must be implemented'); }
	async releaseNoteNotification(noteId,userId) { throw new Error('releaseNoteNotification() must be implemented'); }
	async claimReviewerOutcome(userId,authorId,day,noteId) { throw new Error('claimReviewerOutcome() must be implemented'); }
	async claimReputationNotice(key) { throw new Error('claimReputationNotice() must be implemented'); }
	async releaseReputationNotice(key) { throw new Error('releaseReputationNotice() must be implemented'); }
	async listNoteNegativeReasons(noteId,userIds) { throw new Error('listNoteNegativeReasons() must be implemented'); }
	async getReputationEvidence(userId, prefix) { throw new Error('getReputationEvidence() must be implemented'); }
	async syncReportReputation(reportId, options) { throw new Error('syncReportReputation() must be implemented'); }
	async replaceReputationEvents(scope, events, evaluation = null) { throw new Error('replaceReputationEvents() must be implemented'); }
	async getNoteReviewData(noteId) { throw new Error('getNoteReviewData() must be implemented'); }
	async listNotesForPosts(postIds) { throw new Error('listNotesForPosts() must be implemented'); }
	async listPositivePostUsers(postId, limit, authorId) { throw new Error('listPositivePostUsers() must be implemented'); }
	async getTrustReactionActivity(ids, now) { throw new Error('getTrustReactionActivity() must be implemented'); }
	
	async connect() {
		throw new Error('connect() must be implemented');
	}

	
	async disconnect() {
		throw new Error('disconnect() must be implemented');
	}

	async createSession(userId, meta = {}) { throw new Error('createSession() must be implemented'); }
	async getSessionByToken(token) { throw new Error('getSessionByToken() must be implemented'); }
	async invalidateSession(token) { throw new Error('invalidateSession() must be implemented'); }
	async getUserSessions(userId) { throw new Error('getUserSessions() must be implemented'); }
	async invalidateAllSessions(userId) { throw new Error('invalidateAllSessions() must be implemented'); }
	async invalidateSessionsByIp(userId, ipHash) { throw new Error('invalidateSessionsByIp() must be implemented'); }
	async trustLoginIp(userId, metadata) { throw new Error('trustLoginIp() must be implemented'); }
	async getTrustedLoginIp(userId, ipHash) { throw new Error('getTrustedLoginIp() must be implemented'); }
	async countTrustedLoginIps(userId) { throw new Error('countTrustedLoginIps() must be implemented'); }
	async revokeTrustedLoginIp(userId, ipHash) { throw new Error('revokeTrustedLoginIp() must be implemented'); }
	async listTrustedLoginIps(userId) { throw new Error('listTrustedLoginIps() must be implemented'); }
	async createLoginApproval(approvalData) { throw new Error('createLoginApproval() must be implemented'); }
	async getLoginApproval(id) { throw new Error('getLoginApproval() must be implemented'); }
	async getLoginApprovalByPollToken(id, pollTokenHash) { throw new Error('getLoginApprovalByPollToken() must be implemented'); }
	async decideLoginApproval(userId, id, decision) { throw new Error('decideLoginApproval() must be implemented'); }
	async getPendingLoginApproval(userId, ipHash) { throw new Error('getPendingLoginApproval() must be implemented'); }
	async rotateLoginApprovalPollToken(id, pollTokenHash) { throw new Error('rotateLoginApprovalPollToken() must be implemented'); }
	async consumeLoginApproval(id, pollTokenHash) { throw new Error('consumeLoginApproval() must be implemented'); }
	async createDeviceLoginRequest(requestData) { throw new Error('createDeviceLoginRequest() must be implemented'); }
	async getDeviceLoginRequest(id) { throw new Error('getDeviceLoginRequest() must be implemented'); }
	async getDeviceLoginRequestByPollToken(id, pollTokenHash) { throw new Error('getDeviceLoginRequestByPollToken() must be implemented'); }
	async getDeviceLoginRequestByCodeHash(codeHash) { throw new Error('getDeviceLoginRequestByCodeHash() must be implemented'); }
	async decideDeviceLoginRequest(userId, id, decision) { throw new Error('decideDeviceLoginRequest() must be implemented'); }
	async consumeDeviceLoginRequest(id, pollTokenHash) { throw new Error('consumeDeviceLoginRequest() must be implemented'); }

	// ==================== Account Recovery ====================

	async createAccountRecoveryRequest(data) { throw new Error('createAccountRecoveryRequest() must be implemented'); }
	async getAccountRecoveryRequest(id) { throw new Error('getAccountRecoveryRequest() must be implemented'); }
	async getAccountRecoveryRequestByToken(id, tokenHash) { throw new Error('getAccountRecoveryRequestByToken() must be implemented'); }
	async getActiveAccountRecoveryRequest(userId, ipHash) { throw new Error('getActiveAccountRecoveryRequest() must be implemented'); }
	async getOpenAccountRecoveryRequest(userId) { throw new Error('getOpenAccountRecoveryRequest() must be implemented'); }
	async rotateAccountRecoveryToken(id, tokenHash) { throw new Error('rotateAccountRecoveryToken() must be implemented'); }
	async listAccountRecoveryRequestsToNotify(cutoff, maxNotifications = null) { throw new Error('listAccountRecoveryRequestsToNotify() must be implemented'); }
	async markAccountRecoveryNotified(id, notifiedAt) { throw new Error('markAccountRecoveryNotified() must be implemented'); }
	async listDueAccountRecoveryRequests(now) { throw new Error('listDueAccountRecoveryRequests() must be implemented'); }
	async decideAccountRecoveryRequest(userId, id, decision) { throw new Error('decideAccountRecoveryRequest() must be implemented'); }
	async expireAccountRecoveryRequest(id) { throw new Error('expireAccountRecoveryRequest() must be implemented'); }
	async approveDueAccountRecoveryRequest(id, decidedBy) { throw new Error('approveDueAccountRecoveryRequest() must be implemented'); }
	async consumeAccountRecoveryRequest(id, tokenHash) { throw new Error('consumeAccountRecoveryRequest() must be implemented'); }
	async blockLoginIp(userId, data) { throw new Error('blockLoginIp() must be implemented'); }
	async getBlockedLoginIp(userId, ipHash) { throw new Error('getBlockedLoginIp() must be implemented'); }
	async listBlockedLoginIps(userId) { throw new Error('listBlockedLoginIps() must be implemented'); }
	async unblockLoginIp(userId, ipHash) { throw new Error('unblockLoginIp() must be implemented'); }

	// 復旧のブロック時に、侵害された認証プロバイダーの連携を確実に解除する。
	// 通常のunlinkAuthProviderと異なり、保留中のログイン方法が2つ以上ある場合だけ実行し、
	// primaryの外部IDが残って再ログインできてしまうケースも無効化する。
	async revokeAuthProvider(userId, provider) { throw new Error('revokeAuthProvider() must be implemented'); }

	/**
	 * SCIDでユーザーを取得
	 * @param {string} scid
	 * @returns {Promise<Object|null>}
	 */
	async getUserByScid(scid) {
		throw new Error('getUserByScid() must be implemented');
	}

	async getUserByHandleId(handleId) {
		throw new Error('getUserByHandleId() must be implemented');
	}

	// ハンドルの一括解決。既定は同時実行を絞って単件取得を繰り返す。
	// 本文中のメンション数だけ並列に引くと接続プールを埋めてしまうため、
	// 一括取得を持つアダプタはそちらで上書きする。
	async getUsersByHandleIds(handleIds) {
		const handles = [...new Set((Array.isArray(handleIds) ? handleIds : [])
			.map((handle) => String(handle || '').trim())
			.filter(Boolean))];
		const users = [];
		await forEachWithConcurrency(handles, 8, async (handle) => {
			const user = await this.getUserByHandleId(handle).catch(() => null);
			if (user) users.push(user);
		});
		return users;
	}


	async getUserById(id) {
		throw new Error('getUserById() must be implemented');
	}

	async getUserByExternalId(authProvider, externalId) {
		throw new Error('getUserByExternalId() must be implemented');
	}

	async getUserAuthProviders(userId) {
		const targetId = Number(userId);
		const user = typeof this.getUserById === 'function' ? await this.getUserById(targetId) : null;
		if (!user) return [];
		const records = [];
		if (user.scid) {
			records.push({
				id: 0,
				userId: targetId,
				provider: 'scratch',
				providerUserId: user.scid,
				providerProfile: { username: user.scid },
				isPrimary: true,
				createdAt: user.created_at || user.createdAt || new Date(),
			});
		}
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

	async findUserByAuthProvider(provider, providerUserId) {
		if (!provider || providerUserId == null) return null;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();
		if (normProvider === 'scratch' || normProvider === 'local') {
			if (typeof this.getUserByScid === 'function') {
				const userByScid = await this.getUserByScid(normUserId);
				if (userByScid) return userByScid;
			}
		}
		if (typeof this.getUserByExternalId === 'function') {
			const userByExt = await this.getUserByExternalId(normProvider, normUserId);
			if (userByExt) return userByExt;
		}
		return null;
	}

	async linkAuthProvider(userId, provider, providerUserId, providerProfile = {}) {
		throw new Error('linkAuthProvider() must be implemented');
	}

	async unlinkAuthProvider(userId, provider, providerUserId = null) {
		throw new Error('unlinkAuthProvider() must be implemented');
	}

	
	async createUser(userData) {
		throw new Error('createUser() must be implemented');
	}

	
	async searchUsers(query, limit = 20, offset = 0, options = {}) {
		throw new Error('searchUsers() must be implemented');
	}

	
	async getUsersByIds(userIds) {
		throw new Error('getUsersByIds() must be implemented');
	}

	async getPostAuthorsByIds(userIds) {
		return this.getUsersByIds(userIds);
	}

	
	async getUsersByFlag(flag) {
		throw new Error('getUsersByFlag() must be implemented');
	}

	async getImpostersByParentId(parentId) {
		throw new Error('getImpostersByParentId() must be implemented');
	}

	async getImpostersRelatedToUserIds(userIds) {
		throw new Error('getImpostersRelatedToUserIds() must be implemented');
	}

	async getRecommendedUsers(limit, excludedUserId) {
		return [];
	}

	async getImposterUsers() {
		throw new Error('getImposterUsers() must be implemented');
	}

	async getUsersAndSessionsByTokens(tokens) {
		throw new Error('getUsersAndSessionsByTokens() must be implemented');
	}

	
	async getUserStatus(userId) {
		throw new Error('getUserStatus() must be implemented');
	}

	
	async setUserStatus(userId, status) {
		throw new Error('setUserStatus() must be implemented');
	}

	async beginAccountOperation(userId, operation) {
		throw new Error('beginAccountOperation() must be implemented');
	}
	async finishAccountOperation(userId, operation) {
		throw new Error('finishAccountOperation() must be implemented');
	}
	async deleteAccount(userId) {
		throw new Error('deleteAccount() must be implemented');
	}
	async updateUserLastActiveAt(userId) {
		throw new Error('updateUserLastActiveAt() must be implemented');
	}
	async findIdleAccountCandidates({ inactiveBefore, noEngagementBefore, batchSize = 20 } = {}) {
		throw new Error('findIdleAccountCandidates() must be implemented');
	}
	async deleteUser(userId) {
		return this.deleteAccount(userId);
	}
	async getAccountAttachmentKeys(userId) {
		throw new Error('getAccountAttachmentKeys() must be implemented');
	}
	// 全アダプター間のデータ移行に使う中立スナップショット。
	async exportDataSnapshot() {
		throw new Error('exportDataSnapshot() must be implemented');
	}
	async importDataSnapshot(snapshot, options = {}) {
		throw new Error('importDataSnapshot() must be implemented');
	}

	async createBotToken(userId, tokenId, tokenHash, name) { throw new Error('createBotToken() must be implemented'); }
	async getBotTokenById(tokenId) { throw new Error('getBotTokenById() must be implemented'); }
	async getUserBotTokens(userId) { throw new Error('getUserBotTokens() must be implemented'); }
	async revokeBotToken(userId, tokenId) { throw new Error('revokeBotToken() must be implemented'); }
	async updateBotTokenLastUsed(tokenId) { throw new Error('updateBotTokenLastUsed() must be implemented'); }

	// ==================== Authorized Apps (NyaitterAuth) ====================
	async createAuthorizedApp(userId, appId, appTokenHash, appName, appIconUrl, scopes, accessTokenId = null, accessTokenHash = null) { throw new Error('createAuthorizedApp() must be implemented'); }
	async getAuthorizedAppByUserAndAppToken(userId, appId, appTokenHash) { throw new Error('getAuthorizedAppByUserAndAppToken() must be implemented'); }
	async getAuthorizedAppByAccessTokenId(accessTokenId) { throw new Error('getAuthorizedAppByAccessTokenId() must be implemented'); }
	async getUserAuthorizedApps(userId) { throw new Error('getUserAuthorizedApps() must be implemented'); }
	async getAuthorizedAppById(id, userId) { throw new Error('getAuthorizedAppById() must be implemented'); }
	async updateAuthorizedAppScopes(id, userId, scopes, accessTokenId = null, accessTokenHash = null) { throw new Error('updateAuthorizedAppScopes() must be implemented'); }
	async updateAuthorizedAppLastUsed(id) { throw new Error('updateAuthorizedAppLastUsed() must be implemented'); }
	async deleteAuthorizedApp(id, userId) { throw new Error('deleteAuthorizedApp() must be implemented'); }


	// ==================== Groups ====================
	async createGroup(groupData) { throw new Error('createGroup() must be implemented'); }
	async getGroupById(groupId) { throw new Error('getGroupById() must be implemented'); }

	/**
	 * 複数グループの一括取得。既定では単件取得を並列化する。
	 * バッチ取得に対応するアダプターは上書きする。
	 */
	async getGroupsByIds(groupIds) {
		const ids = [...new Set((groupIds || []).map(String).filter(Boolean))];
		if (ids.length === 0) return [];
		const groups = await Promise.all(ids.map((id) => this.getGroupById(id).catch(() => null)));
		return groups.filter(Boolean);
	}
	async updateGroup(groupId, fields) { throw new Error('updateGroup() must be implemented'); }
	async deleteGroup(groupId) { throw new Error('deleteGroup() must be implemented'); }
	async transferGroupOwnership(groupId, newOwnerId) { throw new Error('transferGroupOwnership() must be implemented'); }
	async getGroupsByVisibility(params = {}) { throw new Error('getGroupsByVisibility() must be implemented'); }
	async getFilteredProfileGroups(target, viewer, options) { throw new Error('getFilteredProfileGroups() must be implemented'); }
	async getUserGroups(userId, params = {}) { throw new Error('getUserGroups() must be implemented'); }
	async countUserGroups(userId, params = {}) { throw new Error('countUserGroups() must be implemented'); }
	async countGroupsByOwner(userId) { throw new Error('countGroupsByOwner() must be implemented'); }
	async getMutualUserGroups(userId1, userId2, params = {}) { throw new Error('getMutualUserGroups() must be implemented'); }
	async countMutualUserGroups(userId1, userId2) { throw new Error('countMutualUserGroups() must be implemented'); }
	async getUsersGroupBadgesBatch(userIds) { throw new Error('getUsersGroupBadgesBatch() must be implemented'); }
	async getSelfGroupBadges(userId) { throw new Error('getSelfGroupBadges() must be implemented'); }
	async getUserBootstrapData(userId, notificationLimit = 200) { throw new Error('getUserBootstrapData() must be implemented'); }
	async createGroupRole(roleData) { throw new Error('createGroupRole() must be implemented'); }
	async getGroupRoles(groupId) { throw new Error('getGroupRoles() must be implemented'); }
	async getGroupRoleById(groupId, roleId) { throw new Error('getGroupRoleById() must be implemented'); }
	async getGroupMemberIdsWithPermission(groupId, permission) { throw new Error('getGroupMemberIdsWithPermission() must be implemented'); }
	async updateGroupRole(roleId, fields) { throw new Error('updateGroupRole() must be implemented'); }
	async deleteGroupRole(roleId) { throw new Error('deleteGroupRole() must be implemented'); }
	async getGroupMembership(groupId, userId) { throw new Error('getGroupMembership() must be implemented'); }
	async getGroupMemberships(groupId, params = {}) { throw new Error('getGroupMemberships() must be implemented'); }
	async getGroupMembershipPage(groupId, params = {}) { throw new Error('getGroupMembershipPage() must be implemented'); }
	async createGroupMembership(membershipData) { throw new Error('createGroupMembership() must be implemented'); }
	async updateGroupMembership(groupId, userId, fields) { throw new Error('updateGroupMembership() must be implemented'); }
	async createGroupInvite(inviteData) { throw new Error('createGroupInvite() must be implemented'); }
	async getGroupInvite(inviteId) { throw new Error('getGroupInvite() must be implemented'); }
	async getGroupInvites(params = {}) { throw new Error('getGroupInvites() must be implemented'); }
	async updateGroupInvite(inviteId, fields) { throw new Error('updateGroupInvite() must be implemented'); }
	async createGroupJoinRequest(requestData) { throw new Error('createGroupJoinRequest() must be implemented'); }
	async getGroupJoinRequest(requestId) { throw new Error('getGroupJoinRequest() must be implemented'); }
	async getGroupJoinRequests(params = {}) { throw new Error('getGroupJoinRequests() must be implemented'); }
	async updateGroupJoinRequest(requestId, fields) { throw new Error('updateGroupJoinRequest() must be implemented'); }
	async getGroupPostIds(groupId, params = {}) { throw new Error('getGroupPostIds() must be implemented'); }
	async getGroupAnnouncementPostIds(groupId, params = {}) { throw new Error('getGroupAnnouncementPostIds() must be implemented'); }
	async searchGroupPostIds(userId, query, params = {}) { throw new Error('searchGroupPostIds() must be implemented'); }

	// ==================== Spaces（音声・テキストチャンネルの部屋） ====================
	async createSpace(spaceData) { throw new Error('createSpace() must be implemented'); }
	async getSpaceById(spaceId) { throw new Error('getSpaceById() must be implemented'); }
	async updateSpace(spaceId, fields) { throw new Error('updateSpace() must be implemented'); }
	async deleteSpace(spaceId) { throw new Error('deleteSpace() must be implemented'); }
	async listSpaces(params = {}) { throw new Error('listSpaces() must be implemented'); }
	async listUserSpaces(userId, params = {}) { throw new Error('listUserSpaces() must be implemented'); }
	async countSpacesByOwner(ownerId) { throw new Error('countSpacesByOwner() must be implemented'); }
	async countNonEndedStagesByOwner(ownerId) { throw new Error('countNonEndedStagesByOwner() must be implemented'); }
	async createSpaceChannel(channelData) { throw new Error('createSpaceChannel() must be implemented'); }
	async getSpaceChannel(channelId) { throw new Error('getSpaceChannel() must be implemented'); }
	async listSpaceChannels(spaceId) { throw new Error('listSpaceChannels() must be implemented'); }
	async updateSpaceChannel(channelId, fields) { throw new Error('updateSpaceChannel() must be implemented'); }
	async deleteSpaceChannel(channelId) { throw new Error('deleteSpaceChannel() must be implemented'); }
	async createSpaceMember(memberData) { throw new Error('createSpaceMember() must be implemented'); }
	async getSpaceMember(spaceId, userId) { throw new Error('getSpaceMember() must be implemented'); }
	async listSpaceMembers(spaceId, params = {}) { throw new Error('listSpaceMembers() must be implemented'); }
	async deleteSpaceMember(spaceId, userId) { throw new Error('deleteSpaceMember() must be implemented'); }
	async updateSpaceMemberCount(spaceId) { throw new Error('updateSpaceMemberCount() must be implemented'); }
	async createSpaceMessage(messageData) { throw new Error('createSpaceMessage() must be implemented'); }
	async listSpaceMessages(channelId, params = {}) { throw new Error('listSpaceMessages() must be implemented'); }
	async getSpaceMessageById(messageId) { throw new Error('getSpaceMessageById() must be implemented'); }
	async deleteSpaceMessage(messageId) { throw new Error('deleteSpaceMessage() must be implemented'); }

	// ==================== NyaitterConnect（インスタンス管理と接続仲介） ====================
	async createConnectInstance(instanceData) { throw new Error('createConnectInstance() must be implemented'); }
	async getConnectInstanceById(instanceId) { throw new Error('getConnectInstanceById() must be implemented'); }
	async updateConnectInstance(instanceId, fields) { throw new Error('updateConnectInstance() must be implemented'); }
	async deleteConnectInstance(instanceId) { throw new Error('deleteConnectInstance() must be implemented'); }
	async listConnectInstances(params = {}) { throw new Error('listConnectInstances() must be implemented'); }
	async listUserConnectInstances(userId, params = {}) { throw new Error('listUserConnectInstances() must be implemented'); }
	async countConnectInstancesByHost(hostId) { throw new Error('countConnectInstancesByHost() must be implemented'); }
	async createConnectParticipant(participantData) { throw new Error('createConnectParticipant() must be implemented'); }
	async getConnectParticipant(instanceId, userId) { throw new Error('getConnectParticipant() must be implemented'); }
	async listConnectParticipants(instanceId, params = {}) { throw new Error('listConnectParticipants() must be implemented'); }
	async deleteConnectParticipant(instanceId, userId) { throw new Error('deleteConnectParticipant() must be implemented'); }
	async updateConnectInstanceParticipantCount(instanceId) { throw new Error('updateConnectInstanceParticipantCount() must be implemented'); }
	async deleteEmptyConnectInstancesBefore(cutoff) { throw new Error('deleteEmptyConnectInstancesBefore() must be implemented'); }
	async deleteExpiredRetentionRows(params) { throw new Error('deleteExpiredRetentionRows() must be implemented'); }
	async recomputeUserAffinities(params) { throw new Error('recomputeUserAffinities() must be implemented'); }

	async createPost(postData) {
		throw new Error('createPost() must be implemented');
	}

	async findTranslationByHash(sourceHash, targetLanguage) {
		throw new Error('findTranslationByHash() must be implemented');
	}

	async findTranslationCandidates(filters = {}) {
		throw new Error('findTranslationCandidates() must be implemented');
	}

	async saveTranslation(record) {
		throw new Error('saveTranslation() must be implemented');
	}

	async enqueuePostEvent(eventType, payload, options = {}) {
		throw new Error('enqueuePostEvent() must be implemented');
	}
	async claimPostEvents(limit = 50, workerId = null) {
		throw new Error('claimPostEvents() must be implemented');
	}
	async completePostEvent(eventId) {
		throw new Error('completePostEvent() must be implemented');
	}
	async failPostEvent(eventId, error, retryAt = null) {
		throw new Error('failPostEvent() must be implemented');
	}

	
			async getPostById(postId) {
			throw new Error('getPostById() must be implemented');
		}

	// 添付キーを参照する投稿と、DMの現メンバー・承認済みメンバー・一致するメッセージの著者。
	// 判定に対応しない場合の null は「参照なし」ではなく「確認不能」。
	async findAttachmentReferences(storageKey, options = {}) {
		return null;
	}

	// 複数ファイルの参照先をまとめて返す。未対応の null は個別取得への後退を表す。
	async findAttachmentUsageBatch(storageKeys, options = {}) {
		return null;
	}

	// ファイルを保存したアプリケーションの記録。未対応のアダプタでは記録しない。
	async recordAttachmentSource(storageKey, source = {}) {
		return false;
	}

	async getAttachmentSources(storageKeys) {
		return {};
	}

	async deleteAttachmentSources(storageKeys) {
		return 0;
	}

		
		async getPostsByIds(postIds) {
			throw new Error('getPostsByIds() must be implemented');
		}

		
		async getPostMetricsBatch(postIds, currentUserId = null) {
			throw new Error('getPostMetricsBatch() must be implemented');
		}

	// インプレッション記録は任意実装。未対応のアダプタでは何も数えない。
	async recordImpressions(userId, postIds, kind) {
		return [];
	}

	async recordRecentViews(userId, postIds) {
		return [];
	}

	async getViewedPostIds(userId, postIds) {
		return new Set();
	}

	async addRawImpressions(postIds, counts = null) {
		return;
	}

	async getImpressionCounts(postId) {
		return { view: 0, reaction: 0, detail: 0, raw: 0 };
	}

		
	async auditAndHealPostCounters(postId) {
		return null;
	}

	async auditAndHealUserCounters(userId) {
		return null;
	}

	async updatePost(postId, fields) {
		throw new Error('updatePost() must be implemented');
	}

	
	async getRecentPostScoringRows(limit = 30) {
		throw new Error('getRecentPostScoringRows() must be implemented');
	}

	
	async getAccountAnalyticsPosts(userId, since, until, afterId, limit) {
		throw new Error('getAccountAnalyticsPosts() must be implemented');
	}

	async getAccountFollowers(userId, since) {
		throw new Error('getAccountFollowers() must be implemented');
	}

	async getSitemapEntries(limit) {
		throw new Error('getSitemapEntries() must be implemented');
	}

	async getPostsByUserId(userId, limit = 50, currentUserId = null, offset = 0) {
		throw new Error('getPostsByUserId() must be implemented');
	}

	async getScheduledPostsByUser(userId, now = new Date().toISOString(), options = {}) {
		throw new Error('getScheduledPostsByUser() must be implemented');
	}

	
	async getReplyPostIds(parentPostId, limit = 50, offset = 0) {
		throw new Error('getReplyPostIds() must be implemented');
	}

	async getThreadReplyPostIds(parentPostId, limit = 50, offset = 0) {
		return this.getReplyPostIds(parentPostId, limit, offset);
	}

	async getTimelinePostIds(params = {}) {
		throw new Error('getTimelinePostIds() must be implemented');
	}

	async getRecommendedPostIds(params = {}) {
		throw new Error('getRecommendedPostIds() must be implemented');
	}

	async getRelatedPostIds(params = {}) {
		throw new Error('getRelatedPostIds() must be implemented');
	}

	async recordPostFeedback(userId, postId, kind = 'not_interested') {
		throw new Error('recordPostFeedback() must be implemented');
	}

	async getPostFeedbackForUser(userId) {
		throw new Error('getPostFeedbackForUser() must be implemented');
	}

	async getUserRecommendationProfile(userId, _options = {}) {
		return {
			affinities: [],
			follows: [],
			extendedFollows: [],
			reacted: [],
			dislikedPostIds: [],
			dislikedAuthors: [],
			blockedAuthors: [],
		};
	}

	// おすすめ合図の判定だけに使う軽量プロファイル。反応・評価・ミュートは使わない。
	async getForyouRelevanceProfile(userId) {
		const profile = await this.getUserRecommendationProfile(userId, { extendedCandidateIds: [] });
		return {
			follows: Array.isArray(profile?.follows) ? profile.follows : [],
			affinities: Array.isArray(profile?.affinities) ? profile.affinities : [],
			genreAffinities: Array.isArray(profile?.genreAffinities) ? profile.genreAffinities : [],
			blockedAuthors: Array.isArray(profile?.blockedAuthors) ? profile.blockedAuthors : [],
		};
	}

	async getProfilePostIds(params = {}) {
		throw new Error('getProfilePostIds() must be implemented');
	}

	async searchPostIds(query, limit = 30, offset = 0) {
		throw new Error('searchPostIds() must be implemented');
	}

	async getPostCount(userId) {
		throw new Error('getPostCount() must be implemented');
	}

	async getMediaCount(userId) {
		throw new Error('getMediaCount() must be implemented');
	}

	async getMediaPosts(userId, limit = 15, offset = 0, type = null) {
		throw new Error('getMediaPosts() must be implemented');
	}

	async getReplyCount(postId) {
		throw new Error('getReplyCount() must be implemented');
	}

	
	async getPostDetail(id, currentUserId = null) {
		throw new Error('getPostDetail() must be implemented');
	}

	
	async toggleLike(userId, postId) {
		throw new Error('toggleLike() must be implemented');
	}

	
	async queryCollection(operation, ...values) {
		throw new Error('queryCollection() must be implemented');
	}

	async toggleStar(userId, postId) {
		throw new Error('toggleStar() must be implemented');
	}

	
	async getLikeCount(postId) {
		throw new Error('getLikeCount() must be implemented');
	}

	async hasUserLikedPost(userId, postId) {
		throw new Error('hasUserLikedPost() must be implemented');
	}

	async getLikeIds(userId) {
		throw new Error('getLikeIds() must be implemented');
	}

	async getStarCount(postId) {
		throw new Error('getStarCount() must be implemented');
	}

	async hasUserStarredPost(userId, postId) {
		throw new Error('hasUserStarredPost() must be implemented');
	}

	async getStarIds(userId) {
		throw new Error('getStarIds() must be implemented');
	}

	async getPinnedPostId(userId) {
		throw new Error('getPinnedPostId() must be implemented');
	}

	
	async getDmList(userId) {
		throw new Error('getDmList() must be implemented');
	}

	
	async getOrCreateDmChannel(userId1, userId2) {
		throw new Error('getOrCreateDmChannel() must be implemented');
	}

	
	async getDmMessages(channelId, limit = 50, offset = 0) {
		throw new Error('getDmMessages() must be implemented');
	}

	
	async sendDmMessage(channelId, senderId, content) {
		throw new Error('sendDmMessage() must be implemented');
	}

	
	async markDmMessagesAsRead(channelId, userId) {
		throw new Error('markDmMessagesAsRead() must be implemented');
	}

	
	async getUnreadDmCount(userId) {
		throw new Error('getUnreadDmCount() must be implemented');
	}

	
	async getGroupDmsForUser(userId) {
		throw new Error('getGroupDmsForUser() must be implemented');
	}

	
	async getGroupDm(dmId) {
		throw new Error('getGroupDm() must be implemented');
	}

	
	async createGroupDm(dmData) {
		throw new Error('createGroupDm() must be implemented');
	}

	
	// expectedState compares host_id, member and accepted at the write boundary.
	async updateGroupDm(dmId, updates, expectedPost = undefined, expectedState = undefined) {
		throw new Error('updateGroupDm() must be implemented');
	}

	
	async appendToGroupDm(dmId, message, senderId = null, options = undefined) {
		throw new Error('appendToGroupDm() must be implemented');
	}

	async editGroupDmMessage(dmId, messageId, userId, content, e2e = null) {
		throw new Error('editGroupDmMessage() must be implemented');
	}

	async updateGroupDmMessageReactions(dmId, messageId, userId, emoji, action) {
		throw new Error('updateGroupDmMessageReactions() must be implemented');
	}

	async getGroupDmReactionTarget(dmId, messageId, userId) { throw new Error('getGroupDmReactionTarget() must be implemented'); }
	async getGroupDmReadTarget(dmId, messageId, userId) { throw new Error('getGroupDmReadTarget() must be implemented'); }

	async setGroupDmReaction(dmId, messageId, userId, reaction, add, expected) { throw new Error('setGroupDmReaction() must be implemented'); }

	
	async markGroupDmRead(dmId, userId, cursor = null) {
		throw new Error('markGroupDmRead() must be implemented');
	}

	
	async getGroupDmUnreadCounts(userId) {
		throw new Error('getGroupDmUnreadCounts() must be implemented');
	}

	
	async getGroupDmUnreadTotal(userId) {
		throw new Error('getGroupDmUnreadTotal() must be implemented');
	}

	
	async deleteGroupDm(dmId, expectedState = undefined) {
		throw new Error('deleteGroupDm() must be implemented');
	}

	
	async leaveGroupDm(dmId, userId, expectedState = undefined) {
		throw new Error('leaveGroupDm() must be implemented');
	}

	
	async findGroupDmByMembers(memberIds) {
		throw new Error('findGroupDmByMembers() must be implemented');
	}

	
	async getDmPublicKeys(userIds) {
		throw new Error('getDmPublicKeys() must be implemented');
	}

	
	async setDmPublicKey(userId, publicKey) {
		throw new Error('setDmPublicKey() must be implemented');
	}

	async getDmKeyMaterial(userId) {
		throw new Error('getDmKeyMaterial() must be implemented');
	}

	async setDmKeyMaterial(userId, material) {
		throw new Error('setDmKeyMaterial() must be implemented');
	}

	async updateDmKeyChallenge(userId, patch) {
		throw new Error('updateDmKeyChallenge() must be implemented');
	}

	async getDmUnlockState(userId, sessionHash) {
		throw new Error('getDmUnlockState() must be implemented');
	}

	// 証明済み判定に要る分だけを返す。{ configured, version, proved_version }
	async getDmKeyProofState(userId, sessionHash) {
		throw new Error('getDmKeyProofState() must be implemented');
	}

	async setDmPendingVerifier(userId, sessionHash, pending_verifier, expiresAt) {
		throw new Error('setDmPendingVerifier() must be implemented');
	}

	async recordDmUnlockFailure(userId, sessionHash, maxFailures) {
		throw new Error('recordDmUnlockFailure() must be implemented');
	}

	async clearDmUnlockFailures(userId, sessionHash) {
		throw new Error('clearDmUnlockFailures() must be implemented');
	}

	async markDmProved(userId, sessionHash, version) {
		throw new Error('markDmProved() must be implemented');
	}





	async getDmConversationKeyState(dmId, userId) {
		throw new Error('getDmConversationKeyState() must be implemented');
	}

	// 現在の版と、その版の鍵を持つメンバーだけを返す。{ current_version, member_ids }
	async getDmConversationKeyCurrent(dmId) {
		throw new Error('getDmConversationKeyCurrent() must be implemented');
	}

	async getDmConversationKey(dmId, version, userId) {
		throw new Error('getDmConversationKey() must be implemented');
	}

	async setDmConversationKeys(dmId, version, entries, options) {
		throw new Error('setDmConversationKeys() must be implemented');
	}

	
	async toggleFollow(followerId, followingId) {
		throw new Error('toggleFollow() must be implemented');
	}

	async toggleBlock(userId, targetUserId) {
		throw new Error('toggleBlock() must be implemented');
	}

	// ミュート状態を切り替え、{ muted, mute } を返す。mute はミュート中IDの昇順一覧。
	async toggleMute(userId, targetUserId) {
		throw new Error('toggleMute() must be implemented');
	}

	// ミュート中ユーザーIDの昇順一覧を返す。
	async getMuteIds(userId) {
		throw new Error('getMuteIds() must be implemented');
	}

	// targetIds のうち userId がミュートしているIDだけを返す。
	async findMutedTargetIds(userId, targetIds) {
		throw new Error('findMutedTargetIds() must be implemented');
	}

	// candidateIds のうち targetId をミュートしているIDだけを返す。
	async findMuterIds(targetId, candidateIds) {
		throw new Error('findMuterIds() must be implemented');
	}

	async isFollowing(followerId, followingId) {
		throw new Error('isFollowing() must be implemented');
	}

	async getPublicProfileStats(userId) {
		throw new Error('getPublicProfileStats() must be implemented');
	}

	async getFollowing(userId, limit, offset = 0, options = {}) {
		return this._getFollowPage('following', userId, limit, offset, options);
	}

	async getFollowers(userId, limit, offset = 0, options = {}) {
		return this._getFollowPage('followers', userId, limit, offset, options);
	}

	async getFriends(userId, limit, offset = 0, options = {}) {
		return this._getFollowPage('friends', userId, limit, offset, options);
	}

	async _getFollowPage(section) {
		const method = { following: 'getFollowing', followers: 'getFollowers', friends: 'getFriends' }[section];
		throw new Error(`${method}() must be implemented`);
	}

	async deletePost(postId, userId) {
		throw new Error('deletePost() must be implemented');
	}

	
	async togglePin(userId, postId) {
		throw new Error('togglePin() must be implemented');
	}

	
	async getPinnedPosts(userId) {
		throw new Error('getPinnedPosts() must be implemented');
	}

	
	async repostPost(userId, postId, knownOriginal = null) {
		throw new Error('repostPost() must be implemented');
	}

	
	async getReposts(userId) {
		throw new Error('getReposts() must be implemented');
	}

	
	async getRepostsOfPost(postId, limit = 50, offset = 0) {
		throw new Error('getRepostsOfPost() must be implemented');
	}

	async getQuoteCount(postId) {
		throw new Error('getQuoteCount() must be implemented');
	}

	
	async createNotification(notificationData) {
		throw new Error('createNotification() must be implemented');
	}

	
	// filters には types / fromUserIds のほか、cursor { createdAt, id } と
	// since（ISO 文字列）を渡せる。対応するアダプタだけが解釈する。
	async getNotifications(userId, limit = 50, offset = 0, filters = {}) {
		throw new Error('getNotifications() must be implemented');
	}

	
	async markNotificationsAsReadByIds(userId, notificationIds) {
		throw new Error('markNotificationsAsReadByIds() must be implemented');
	}

	async markNotificationAsRead(notificationId) {
		throw new Error('markNotificationAsRead() must be implemented');
	}

	
	async markNotificationAsClicked(notificationId) {
		throw new Error('markNotificationAsClicked() must be implemented');
	}

	
	async markNotificationAsReadAndClicked(notificationId) {
		await Promise.all([
			this.markNotificationAsRead(notificationId),
			this.markNotificationAsClicked(notificationId),
		]);
	}

	async getNotificationById(notificationId) {
		throw new Error('getNotificationById() must be implemented');
	}

	
	async deleteNotification(notificationId) {
		throw new Error('deleteNotification() must be implemented');
	}

	
	async markAllNotificationsAsRead(userId) {
		throw new Error('markAllNotificationsAsRead() must be implemented');
	}

	async markAllNotificationsAsClicked(userId) {
		throw new Error('markAllNotificationsAsClicked() must be implemented');
	}

	async markNotificationsAsReadByPostId(userId, postId) {
		throw new Error('markNotificationsAsReadByPostId() must be implemented');
	}

	
	async getUnreadNotificationCount(userId) {
		throw new Error('getUnreadNotificationCount() must be implemented');
	}

	// モデレーション報告。reporterUserId は管理者向けの公開データへ含めないこと。
	async createModerationReport(reportData) { throw new Error('createModerationReport() must be implemented'); }
	async getOpenModerationAppealByUserId(userId) { throw new Error('getOpenModerationAppealByUserId() must be implemented'); }
	async getOpenModerationVerificationByUserId(userId) { throw new Error('getOpenModerationVerificationByUserId() must be implemented'); }
	async getModerationReportById(reportId) { throw new Error('getModerationReportById() must be implemented'); }
	async getOpenModerationReportByTarget(targetKind, targetId, options = {}) { throw new Error('getOpenModerationReportByTarget() must be implemented'); }
	async updateModerationReportSnapshot(reportId, targetSnapshot) { throw new Error('updateModerationReportSnapshot() must be implemented'); }
	async listModerationReportsForAdmin(adminId, options = {}) { throw new Error('listModerationReportsForAdmin() must be implemented'); }
	async getModerationAdminWorkloads(excludedAdminIds = []) { throw new Error('getModerationAdminWorkloads() must be implemented'); }
	async setAdminRequestExcluded(userId, excluded) { throw new Error('setAdminRequestExcluded() must be implemented'); }
	async assignModerationReport(reportId, assignment) { throw new Error('assignModerationReport() must be implemented'); }
	async getOverdueModerationReports(cutoff, claimStaleBeforeIso, limit = 100) { throw new Error('getOverdueModerationReports() must be implemented'); }
	async countModerationReportsForAdmin(adminId, status = 'assigned') { throw new Error('countModerationReportsForAdmin() must be implemented'); }
	async getUnassignedModerationReports(limit = 100) { throw new Error('getUnassignedModerationReports() must be implemented'); }
	async claimModerationReport(reportId, adminId, claimedAtIso) { throw new Error('claimModerationReport() must be implemented'); }
	async resolveModerationReport(reportId, adminId, resolution) { throw new Error('resolveModerationReport() must be implemented'); }

	async updateModerationReportResolution(reportId, resolution) { throw new Error('updateModerationReportResolution() must be implemented'); }

	
	async upsertPushSubscription(userId, subscription) {
		throw new Error('upsertPushSubscription() must be implemented');
	}

	
	async getPushSubscriptions(userId) {
		throw new Error('getPushSubscriptions() must be implemented');
	}


	async countPushSubscriptions(userId) {
		throw new Error('countPushSubscriptions() must be implemented');
	}

	async hasPushSubscription(userId, endpoint) {
		throw new Error('hasPushSubscription() must be implemented');
	}

	
	async deletePushSubscription(userId, endpoint) {
		throw new Error('deletePushSubscription() must be implemented');
	}

	
	async searchPosts(query, limit = 20) {
		throw new Error('searchPosts() must be implemented');
	}

	
	async updateUserProfile(userId, profileData) {
		throw new Error('updateUserProfile() must be implemented');
	}

	async recordPostAgeEstimate(postId, userId, band) {
		throw new Error('recordPostAgeEstimate() must be implemented');
	}

	async getPostAgeBands(userId, limit = 50) {
		throw new Error('getPostAgeBands() must be implemented');
	}

	async updateUserAgeEstimate(userId, fields) {
		throw new Error('updateUserAgeEstimate() must be implemented');
	}

	
	async getTrendingPosts(limit = 20) {
		throw new Error('getTrendingPosts() must be implemented');
	}

	
	async adminDeletePost(postId) {
		throw new Error('adminDeletePost() must be implemented');
	}

	async getFollowingCount(userId) {
		throw new Error('getFollowingCount() must be implemented');
	}

	async getFollowerCount(userId) {
		throw new Error('getFollowerCount() must be implemented');
	}

	async getFollowIds(userId) {
		throw new Error('getFollowIds() must be implemented');
	}

	async getFollowRelationshipSnapshot(userId, candidateUserIds) {
		throw new Error('getFollowRelationshipSnapshot() must be implemented');
	}

	async getRepostCount(postId) {
		throw new Error('getRepostCount() must be implemented');
	}

	async getRanking(type, limit = 50) {
		throw new Error('getRanking() must be implemented');
	}

	async getUserRanking(type, userId) {
		throw new Error('getUserRanking() must be implemented');
	}

	async getTrendingHashtags(limit = 10, options = {}) {
		throw new Error('getTrendingHashtags() must be implemented');
	}

	async searchHashtags(prefix, limit = 10, viewerId = null) {
		throw new Error('searchHashtags() must be implemented');
	}

	async addLog(entry) {
		throw new Error('addLog() must be implemented');
	}

	async getLogs(limit = 20, offset = 0) {
		throw new Error('getLogs() must be implemented');
	}

	async getUserPostSubscribers(authorUserId) {
		return [];
	}

	// ==================== Polls ====================

	async createPoll(pollData) {
		throw new Error('createPoll() must be implemented');
	}

	async getPollPostId(pollId) {
		throw new Error('getPollPostId() must be implemented');
	}

	async getPollById(pollId, currentUserId = null) {
		throw new Error('getPollById() must be implemented');
	}

	async getPollsByIds(pollIds, currentUserId = null) {
		throw new Error('getPollsByIds() must be implemented');
	}

	async votePoll(params) {
		throw new Error('votePoll() must be implemented');
	}

	async getExpiredUnnotifiedPolls() {
		return [];
	}

	async getStaleExtractionPostIds() {
		return [];
	}

	async markPollClosedNotified(pollId) {
		throw new Error('markPollClosedNotified() must be implemented');
	}

	async getPollVoters(pollId, options = {}) {
		return [];
	}

	// Community Notes Phase 2 helpers
	async getNoteVoteEvidence(noteId) { throw new Error('getNoteVoteEvidence() must be implemented'); }
	async getNoteConsensusHistories(input) { throw new Error('getNoteConsensusHistories() must be implemented'); }
	async listEngagedUsersByPost(postId) { throw new Error('listEngagedUsersByPost() must be implemented'); }
	async listEngagedUsersByPostPage(postId, options) { throw new Error('listEngagedUsersByPostPage() must be implemented'); }
	async getNoteRelevanceContext(userIds, authorId) { throw new Error('getNoteRelevanceContext() must be implemented'); }
	async getUserFollows(userId) { return (await this.getFollowing(userId, 100000)).map((u) => Number(u?.id ?? u?.user_id ?? u?.userId)).filter(Number.isSafeInteger); }
	async listGroupDmsForUser(userId) {
		const dms = await this.getGroupDmsForUser(userId, { limit: 1000 });
		return (Array.isArray(dms) ? dms : []).map((d) => String(d?.id ?? d?.dmId ?? d));
	}
	async getSharedGroupCount(userId1, userId2) { return 0; }
	async getSharedDmCount(userId1, userId2) { return 0; }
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
	async updatePostRecommendationPenalty(postId, delta = 0.1, max = 1) { return false; }
	async incrementPostRecommendationPenalty(...args) { return this.updatePostRecommendationPenalty(...args); }
	async addPostRecommendationPenalty(...args) { return this.updatePostRecommendationPenalty(...args); }
	async createNoteDistribution(data = {}) { throw new Error('createNoteDistribution() must be implemented'); }
	async getNoteDistribution(noteId, userId) { throw new Error('getNoteDistribution() must be implemented'); }
	async getNoteDistributionStates(noteId, userIds) { throw new Error('getNoteDistributionStates() must be implemented'); }
	async listNoteDistributionsByNote(noteId) { throw new Error('listNoteDistributionsByNote() must be implemented'); }
	async listNoteDistributionsByUser(userId) { throw new Error('listNoteDistributionsByUser() must be implemented'); }
	async listNoteDistributionsByUserForNotes(userId, noteIds) { throw new Error('listNoteDistributionsByUserForNotes() must be implemented'); }
	async getNoteDistributionSummaryByNote(noteId) { throw new Error('getNoteDistributionSummaryByNote() must be implemented'); }
	async hasUserEngagedWithPost(postId, userId) { throw new Error('hasUserEngagedWithPost() must be implemented'); }
	async hasRepostedPost(userId, postId) { throw new Error('hasRepostedPost() must be implemented'); }
	async getCommonFollowIds(userId, otherUserId) { throw new Error('getCommonFollowIds() must be implemented'); }
	async getCommonFollowData(userId, otherUserId) { throw new Error('getCommonFollowData() must be implemented'); }
	async getModerationReportSummaryForAdmin(adminId, options) { throw new Error('getModerationReportSummaryForAdmin() must be implemented'); }
	async updateNoteDistribution(noteId, userId, fields = {}) { throw new Error('updateNoteDistribution() must be implemented'); }
	async upsertNoteDistribution(data = {}) { throw new Error('upsertNoteDistribution() must be implemented'); }
	async upsertNoteDistributions(rows = []) { throw new Error('upsertNoteDistributions() must be implemented'); }
	async deleteNoteDistribution(noteId, userId = null) { throw new Error('deleteNoteDistribution() must be implemented'); }
	async updateNote(noteId, fields = {}) { throw new Error('updateNote() must be implemented'); }
	async listNoteReasonTagDefs({ side } = {}) { throw new Error('listNoteReasonTagDefs() must be implemented'); }
	async saveNoteRatingReasons({ noteId, userId, codes } = {}) { throw new Error('saveNoteRatingReasons() must be implemented'); }

}

module.exports = DatabaseAdapter;
