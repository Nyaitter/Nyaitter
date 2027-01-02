'use strict';

const { profileGroupPageQuery, profileGroupPageResult } = require('../../../../utils/profileGroupPage');
const { normalizeGroupMemberPageOptions, buildGroupMemberQuery, fetchGroupMembershipPage } = require('../../../../utils/groupMemberPage');

const { buildPostSearchSql } = require('../../../../utils/postSearchQuery');
const { resolveGroupSearchQuery, buildGroupSearchSql, groupSortOrder } = require('../../../../utils/userGroupSearchQuery');
const { trackRemoval } = require('../AttachmentCleanup');
const MemoryBoundedCache = require('../../../../utils/MemoryBoundedCache');
const { encodePostCursor, decodePostCursor } = require('../../../../utils/postCursor');
const { asSearchBusy, spacedSearchPatterns, spacedLikeClause, buildSearchCandidateClauses, searchDepthBucket, searchPlanTokens } = require('./search');
const { escapeLikePattern } = require('./queryUtils');
const { parseJsonSafe, toIsoString } = require('./rowUtils');

function normalizeGroupRow(row) {
	if (!row) return null;
	const id = String(row.id);
	const ownerId = Number(row.owner_id ?? row.ownerId);
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const updatedAt = toIsoString(row.updated_at ?? row.updatedAt);
	const deletedAt = toIsoString(row.deleted_at ?? row.deletedAt);
	return {
		id,
		ownerId,
		owner_id: ownerId,
		name: row.name || '',
		description: row.description || '',
		iconData: row.icon_data ?? row.iconData ?? null,
		icon_data: row.icon_data ?? row.iconData ?? null,
		headerImage: row.header_image ?? row.headerImage ?? null,
		header_image: row.header_image ?? row.headerImage ?? null,
		visibility: row.visibility || 'open',
		memberCount: Math.max(0, Number(row.member_count ?? row.memberCount) || 0),
		member_count: Math.max(0, Number(row.member_count ?? row.memberCount) || 0),
		createdAt,
		created_at: createdAt,
		updatedAt,
		updated_at: updatedAt,
		deletedAt,
		deleted_at: deletedAt,
	};
}

function normalizeGroupRoleRow(row) {
	if (!row) return null;
	const groupId = String(row.group_id ?? row.groupId);
	const permissions = parseJsonSafe(row.permissions, []);
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const updatedAt = toIsoString(row.updated_at ?? row.updatedAt);
	return {
		id: String(row.id),
		groupId,
		group_id: groupId,
		name: row.name || '',
		permissions: Array.isArray(permissions) ? permissions.map(String) : [],
		isSystem: Boolean(row.is_system ?? row.isSystem),
		is_system: Boolean(row.is_system ?? row.isSystem),
		sortOrder: Number(row.sort_order ?? row.sortOrder) || 0,
		sort_order: Number(row.sort_order ?? row.sortOrder) || 0,
		createdAt,
		created_at: createdAt,
		updatedAt,
		updated_at: updatedAt,
	};
}

function normalizeGroupMembershipRow(row) {
	if (!row) return null;
	const groupId = String(row.group_id ?? row.groupId);
	const userId = Number(row.user_id ?? row.userId);
	const roleId = row.role_id ?? row.roleId ?? null;
	const joinedAt = toIsoString(row.joined_at ?? row.joinedAt);
	const updatedAt = toIsoString(row.updated_at ?? row.updatedAt);
	return {
		groupId,
		group_id: groupId,
		userId,
		user_id: userId,
		roleId: roleId == null ? null : String(roleId),
		role_id: roleId == null ? null : String(roleId),
		status: row.status || 'active',
		joinedAt,
		joined_at: joinedAt,
		updatedAt,
		updated_at: updatedAt,
	};
}

function normalizeGroupInviteRow(row) {
	if (!row) return null;
	const groupId = String(row.group_id ?? row.groupId);
	const inviterId = Number(row.inviter_id ?? row.inviterId);
	const inviteeId = Number(row.invitee_id ?? row.inviteeId);
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const respondedAt = toIsoString(row.responded_at ?? row.respondedAt);
	return {
		id: String(row.id), groupId, group_id: groupId, inviterId, inviter_id: inviterId,
		inviteeId, invitee_id: inviteeId, status: row.status || 'pending',
		createdAt, created_at: createdAt, respondedAt, responded_at: respondedAt,
	};
}

function normalizeGroupJoinRequestRow(row) {
	if (!row) return null;
	const groupId = String(row.group_id ?? row.groupId);
	const userId = Number(row.user_id ?? row.userId);
	const reviewedBy = row.reviewed_by ?? row.reviewedBy ?? null;
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const reviewedAt = toIsoString(row.reviewed_at ?? row.reviewedAt);
	return {
		id: String(row.id), groupId, group_id: groupId, userId, user_id: userId,
		status: row.status || 'pending',
		reviewedBy: reviewedBy == null ? null : Number(reviewedBy),
		reviewed_by: reviewedBy == null ? null : Number(reviewedBy),
		createdAt, created_at: createdAt, reviewedAt, reviewed_at: reviewedAt,
	};
}

const methods = {
	async createGroup(groupData) {
		const now = groupData.createdAt ? toIsoString(groupData.createdAt) : new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO groups (id, owner_id, name, description, icon_data, header_image, visibility, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING *`,
			[
				String(groupData.id), Number(groupData.ownerId), String(groupData.name || ''),
				String(groupData.description || ''), groupData.iconData ?? null, groupData.headerImage ?? null,
				String(groupData.visibility || 'open'), now,
			],
		);
		return normalizeGroupRow(rows[0] || null);
	},

	async getGroupById(groupId) {
		const { rows } = await this.pool.query(
			`SELECT g.*, (
				SELECT COUNT(*)::int FROM group_memberships gm
				WHERE gm.group_id = g.id AND gm.status = 'active'
			) AS member_count
			FROM groups g WHERE g.id = $1 AND g.deleted_at IS NULL LIMIT 1`,
			[String(groupId)],
		);
		return normalizeGroupRow(rows[0] || null);
	},

	async getGroupsByIds(groupIds) {
		const ids = [...new Set((groupIds || []).map(String).filter(Boolean))];
		if (ids.length === 0) return [];
		const { rows } = await this.pool.query(
			`SELECT g.*, (
				SELECT COUNT(*)::int FROM group_memberships gm
				WHERE gm.group_id = g.id AND gm.status = 'active'
			) AS member_count
			FROM groups g WHERE g.id = ANY($1::uuid[]) AND g.deleted_at IS NULL`,
			[ids],
		);
		return rows.map((row) => normalizeGroupRow(row)).filter(Boolean);
	},

	async updateGroup(groupId, fields) {
		const fieldMap = {
			name: 'name', description: 'description', iconData: 'icon_data', icon_data: 'icon_data',
			headerImage: 'header_image', header_image: 'header_image', visibility: 'visibility',
		};
		const sets = [];
		const values = [];
		const assigned = new Set();
		for (const [key, column] of Object.entries(fieldMap)) {
			if (fields[key] === undefined || assigned.has(column)) continue;
			assigned.add(column);
			values.push(fields[key] == null && ['icon_data', 'header_image'].includes(column) ? null : String(fields[key]));
			sets.push(`${column} = $${values.length}`);
		}
		if (sets.length === 0) return this.getGroupById(groupId);
		sets.push(`updated_at = NOW()`);
		values.push(String(groupId));
		const { rows } = await this.pool.query(
			`UPDATE groups SET ${sets.join(', ')} WHERE id = $${values.length} AND deleted_at IS NULL RETURNING *`,
			values,
		);
		if (rows[0]) {
			this._groupBadgesCache?.clear();
			this._invalidateProfileStatsCache();
		}
		return normalizeGroupRow(rows[0] || null);
	},

	async deleteGroup(groupId) {
		const deleted = await this._withTransaction(async (client) => {
			const normalizedGroupId = String(groupId);
			const { rows } = await client.query(
				`UPDATE groups SET deleted_at = NOW(), updated_at = NOW()
				 WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
				[normalizedGroupId],
			);
			if (!rows[0]) return null;

			const { rows: postRows } = await client.query(
				'SELECT id FROM posts WHERE group_id = $1 FOR UPDATE',
				[normalizedGroupId],
			);
			const postIds = postRows.map((post) => Number(post.id));
			if (postIds.length > 0) {
				await client.query('UPDATE posts SET repost_to = NULL WHERE repost_to = ANY($1::int[])', [postIds]);
				await this._decrementLikeTotalsForPosts(client, postIds);
				await client.query('DELETE FROM likes WHERE post_id = ANY($1::int[])', [postIds]);
				await client.query('DELETE FROM stars WHERE post_id = ANY($1::int[])', [postIds]);
				await client.query('DELETE FROM reposts WHERE post_id = ANY($1::int[])', [postIds]);
				await client.query('DELETE FROM pinned_posts WHERE post_id = ANY($1::int[])', [postIds]);
				await trackRemoval(client);
				await client.query('DELETE FROM posts WHERE id = ANY($1::int[])', [postIds]);
				for (const pId of postIds) {
					this._getPostCache()?.delete(pId);
					this._getPostMetricsCache()?.delete(pId);
				}
			}

			return normalizeGroupRow(rows[0]);
		});
		if (deleted) {
			this._groupBadgesCache?.clear();
			this._invalidateProfileStatsCache();
		}
		return deleted;
	},

	async transferGroupOwnership(groupId, newOwnerId) {
		const { rows } = await this.pool.query(
			`UPDATE groups SET owner_id = $1, updated_at = NOW()
			 WHERE id = $2 AND deleted_at IS NULL RETURNING *`,
			[Number(newOwnerId), String(groupId)],
		);
		this._groupBadgesCache?.delete(Number(newOwnerId));
		return normalizeGroupRow(rows[0] || null);
	},

	async getGroupsByVisibility({ query = '', visibility = ['open', 'open_invite'], limit = 20, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const visibilities = (Array.isArray(visibility) ? visibility : [visibility])
			.map((item) => String(item || '').trim())
			.filter(Boolean);
		if (visibilities.length === 0) return [];
		const parsed = await resolveGroupSearchQuery(this, query);
		const values = [visibilities];
		const clauses = ['g.deleted_at IS NULL', 'g.visibility = ANY($1::text[])'];
		const normalizedQuery = String(query || '').trim().toLowerCase();
		if (!parsed.advanced) {
			if (normalizedQuery) {
				values.push(`%${escapeLikePattern(normalizedQuery)}%`);
				clauses.push(`(LOWER(g.name) LIKE $${values.length} OR LOWER(g.description) LIKE $${values.length})`);
			}
		} else {
			clauses.push(...buildGroupSearchSql(parsed, { dialect: 'postgres', values }));
		}
		const orderBy = parsed.advanced ? groupSortOrder(parsed.sort) : 'g.created_at DESC, g.id DESC';
		values.push(safeLimit, safeOffset);
		const { rows } = await this.pool.query(
			`SELECT g.*, (
				SELECT COUNT(*)::int FROM group_memberships gm
				WHERE gm.group_id = g.id AND gm.status = 'active'
			) AS member_count
			FROM groups g WHERE ${clauses.map((clause) => `(${clause})`).join(' AND ')}
			ORDER BY ${orderBy} LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return rows.map(normalizeGroupRow);
	},

	async getFilteredProfileGroups(target, viewer, options) {
		const { text, values } = profileGroupPageQuery(target, viewer, options);
		const { rows } = await this.pool.query(text, values);
		return profileGroupPageResult(rows);
	},

	async getUserGroups(userId, { status = 'active', limit = 100, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`SELECT g.*, gm.role_id AS membership_role_id, gm.status AS membership_status,
				gm.joined_at AS membership_joined_at, (
					SELECT COUNT(*)::int FROM group_memberships count_gm
					WHERE count_gm.group_id = g.id AND count_gm.status = 'active'
				) AS member_count,
				EXISTS (
					SELECT 1 FROM posts
					WHERE posts.group_id = g.id AND posts.user_id = $1 AND posts.reply_to IS NULL
				) AS has_posts,
				gr.id AS membership_role_pk, gr.name AS membership_role_name,
				gr.permissions AS membership_role_permissions, gr.is_system AS membership_role_is_system,
				gr.sort_order AS membership_role_sort_order, gr.created_at AS membership_role_created_at,
				gr.updated_at AS membership_role_updated_at
			FROM group_memberships gm
			JOIN groups g ON g.id = gm.group_id
			LEFT JOIN group_roles gr ON gr.id = gm.role_id AND gr.group_id = gm.group_id
			WHERE gm.user_id = $1 AND gm.status = $2 AND g.deleted_at IS NULL
			ORDER BY gm.joined_at DESC NULLS LAST, g.created_at DESC
			LIMIT $3 OFFSET $4`,
			[Number(userId), String(status), safeLimit, safeOffset],
		);
		return rows.map((row) => ({
			...normalizeGroupRow(row),
			hasPosts: Boolean(row.has_posts),
			has_posts: Boolean(row.has_posts),
			membership: {
				...normalizeGroupMembershipRow({
					group_id: row.id, user_id: userId, role_id: row.membership_role_id,
					status: row.membership_status, joined_at: row.membership_joined_at,
				}),
				role: row.membership_role_pk
					? normalizeGroupRoleRow({
						id: row.membership_role_pk, group_id: row.id, name: row.membership_role_name,
						permissions: row.membership_role_permissions, is_system: row.membership_role_is_system,
						sort_order: row.membership_role_sort_order, created_at: row.membership_role_created_at,
						updated_at: row.membership_role_updated_at,
					})
					: null,
			},
		}));
	},

	// 可視性判定など集合として使う用途向けに、所属グループの ID を全件返す。
	async getUserGroupIds(userId, { status = 'active' } = {}) {
		const { rows } = await this.pool.query(
			`SELECT gm.group_id FROM group_memberships gm
			 JOIN groups g ON g.id = gm.group_id
			 WHERE gm.user_id = $1 AND gm.status = $2 AND g.deleted_at IS NULL`,
			[Number(userId), String(status)],
		);
		return rows.map((row) => String(row.group_id));
	},

	async countUserGroups(userId, { status = 'active' } = {}) {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int AS count
			FROM group_memberships gm
			JOIN groups g ON g.id = gm.group_id
			WHERE gm.user_id = $1 AND gm.status = $2 AND g.deleted_at IS NULL`,
			[Number(userId), String(status)],
		);
		return Number(rows[0]?.count || 0);
	},

	async getMutualUserGroups(userId1, userId2, { limit = 100, offset = 0 } = {}) {
		const u1 = Number(userId1);
		const u2 = Number(userId2);
		if (!Number.isSafeInteger(u1) || !Number.isSafeInteger(u2) || u1 <= 0 || u2 <= 0) return [];
		if (u1 === u2) return this.getUserGroups(u1, { status: 'active', limit, offset });

		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`SELECT g.*, (
				SELECT COUNT(*)::int FROM group_memberships count_gm
				WHERE count_gm.group_id = g.id AND count_gm.status = 'active'
			) AS member_count,
			EXISTS (
				SELECT 1 FROM posts
				WHERE posts.group_id = g.id AND posts.user_id = $1 AND posts.reply_to IS NULL
			) AS has_posts
			FROM groups g
			JOIN group_memberships gm1 ON gm1.group_id = g.id AND gm1.user_id = $1 AND gm1.status = 'active'
			JOIN group_memberships gm2 ON gm2.group_id = g.id AND gm2.user_id = $2 AND gm2.status = 'active'
			WHERE g.deleted_at IS NULL
			ORDER BY g.created_at DESC
			LIMIT $3 OFFSET $4`,
			[u1, u2, safeLimit, safeOffset],
		);
		return rows.map((row) => ({
			...normalizeGroupRow(row),
			hasPosts: Boolean(row.has_posts),
			has_posts: Boolean(row.has_posts),
		}));
	},

	async countMutualUserGroups(userId1, userId2) {
		const u1 = Number(userId1);
		const u2 = Number(userId2);
		if (!Number.isSafeInteger(u1) || !Number.isSafeInteger(u2) || u1 <= 0 || u2 <= 0) return 0;
		if (u1 === u2) return this.countUserGroups(u1, { status: 'active' });

		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int AS count
			FROM groups g
			JOIN group_memberships gm1 ON gm1.group_id = g.id AND gm1.user_id = $1 AND gm1.status = 'active'
			JOIN group_memberships gm2 ON gm2.group_id = g.id AND gm2.user_id = $2 AND gm2.status = 'active'
			WHERE g.deleted_at IS NULL`,
			[u1, u2],
		);
		return Number(rows[0]?.count || 0);
	},

	_getGroupBadgesCache() {
		if (!this._groupBadgesCache) {
			this._groupBadgesCache = new MemoryBoundedCache({
				maxSize: 2000,
				ttlMs: 30000,
			});
		}
		return this._groupBadgesCache;
	},

	async getUsersGroupBadgesBatch(userIds) {
		const result = new Map();
		const ids = [...new Set((userIds || []).map(Number).filter(Number.isInteger))];
		if (ids.length === 0) return result;

		const cache = this._getGroupBadgesCache();
		const missingIds = [];
		for (const id of ids) {
			const cached = cache?.get(id);
			if (cached != null) {
				result.set(id, cached);
			} else {
				result.set(id, []);
				missingIds.push(id);
			}
		}

		if (missingIds.length === 0) return result;

		const { rows } = await this.pool.query(
			`SELECT gm.user_id, g.id AS group_id, g.name, g.icon_data, g.description AS badge_summary
			FROM group_memberships gm
			JOIN groups g ON g.id = gm.group_id
			WHERE gm.user_id = ANY($1::int[])
			  AND gm.status = 'active'
			  AND g.deleted_at IS NULL
			  AND g.icon_data IS NOT NULL
			  AND g.icon_data <> ''
			  AND g.visibility IN ('open', 'open_invite')
			ORDER BY gm.user_id, gm.joined_at DESC NULLS LAST, g.created_at DESC`,
			[missingIds],
		);

		for (const id of missingIds) {
			result.set(id, []);
		}
		for (const row of rows) {
			const userId = Number(row.user_id);
			const list = result.get(userId) || [];
			list.push({
				id: String(row.group_id),
				name: String(row.name || ''),
				icon_data: row.icon_data,
				...(row.badge_summary ? { badge_summary: row.badge_summary } : {}),
			});
			result.set(userId, list);
		}
		for (const id of missingIds) {
			cache?.set(id, result.get(id) || []);
		}
		return result;
	},

	// 本人向けバッジ用に、所属グループのバッジ項目だけを返す。公開範囲とアイコンの選別はしない。
	async getSelfGroupBadges(userId) {
		const { rows } = await this.pool.query(
			`SELECT g.id, g.name, g.icon_data, g.visibility,
				CASE WHEN g.visibility IN ('open', 'open_invite') THEN g.description END AS badge_summary
			FROM group_memberships gm
			JOIN groups g ON g.id = gm.group_id
			WHERE gm.user_id = $1 AND gm.status = 'active' AND g.deleted_at IS NULL
			ORDER BY gm.joined_at DESC NULLS LAST, g.created_at DESC`,
			[Number(userId)],
		);
		return rows.map((row) => ({
			id: row.id,
			name: row.name || '',
			icon_data: row.icon_data,
			iconData: row.icon_data,
			visibility: row.visibility,
			...(row.badge_summary ? { badge_summary: row.badge_summary } : {}),
		}));
	},

	async createGroupRole(roleData) {
		const now = roleData.createdAt ? toIsoString(roleData.createdAt) : new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO group_roles (id, group_id, name, permissions, is_system, sort_order, created_at, updated_at)
			 VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $7) RETURNING *`,
			[
				String(roleData.id), String(roleData.groupId), String(roleData.name || ''),
				JSON.stringify(Array.isArray(roleData.permissions) ? roleData.permissions : []),
				Boolean(roleData.isSystem), Number(roleData.sortOrder) || 0, now,
			],
		);
		return normalizeGroupRoleRow(rows[0] || null);
	},

	async getGroupRoles(groupId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM group_roles WHERE group_id = $1 ORDER BY sort_order ASC, name ASC, id ASC`,
			[String(groupId)],
		);
		return rows.map(normalizeGroupRoleRow);
	},

	async getGroupRoleById(groupId, roleId) {
		if (roleId == null) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM group_roles WHERE group_id = $1 AND id = $2 LIMIT 1',
			[String(groupId), String(roleId)],
		);
		return normalizeGroupRoleRow(rows[0] || null);
	},

	// GroupService.hasPermission と同じ判定: アクティブなメンバーのうち、オーナー、
	// または 'admin' か対象権限を持つロール（既定オーナーロールを除く）のメンバー。
	async getGroupMemberIdsWithPermission(groupId, permission) {
		const { rows } = await this.pool.query(
			`SELECT gm.user_id
			 FROM group_memberships gm
			 JOIN groups g ON g.id = gm.group_id
			 LEFT JOIN group_roles r ON r.id = gm.role_id AND r.group_id = gm.group_id
			 WHERE gm.group_id = $1 AND gm.status = 'active' AND g.deleted_at IS NULL
			   AND (
			     g.owner_id = gm.user_id
			     OR (
			       NOT (COALESCE(r.is_system, FALSE) AND r.name = 'owner')
			       AND r.permissions IS NOT NULL
			       AND (r.permissions ? 'admin' OR r.permissions ? $2)
			     )
			   )
			 ORDER BY gm.joined_at ASC NULLS LAST, gm.user_id ASC`,
			[String(groupId), String(permission)],
		);
		return rows.map((row) => Number(row.user_id)).filter(Number.isInteger);
	},

	// GroupService.isAdmin と同じ判定を、所属グループの取得なしに1行で返す。
	async hasAnyGroupAdmin(userId) {
		const uid = Number(userId);
		if (!Number.isSafeInteger(uid) || uid < 0) return false;
		const { rows } = await this.pool.query(
			`SELECT EXISTS (
			   SELECT 1
			   FROM group_memberships gm
			   JOIN groups g ON g.id = gm.group_id
			   LEFT JOIN group_roles r ON r.id = gm.role_id AND r.group_id = gm.group_id
			   WHERE gm.user_id = $1 AND gm.status = 'active' AND g.deleted_at IS NULL
			     AND (
			       g.owner_id = gm.user_id
			       OR (
			         NOT (COALESCE(r.is_system, FALSE) AND r.name = 'owner')
			         AND r.permissions IS NOT NULL
			         AND r.permissions ? 'admin'
			       )
			     )
			 ) AS is_admin`,
			[uid],
		);
		return rows[0]?.is_admin === true;
	},

	async updateGroupRole(roleId, fields) {
		const fieldMap = { name: 'name', permissions: 'permissions', sortOrder: 'sort_order', sort_order: 'sort_order' };
		const sets = [];
		const values = [];
		const assigned = new Set();
		for (const [key, column] of Object.entries(fieldMap)) {
			if (fields[key] === undefined || assigned.has(column)) continue;
			assigned.add(column);
			if (column === 'permissions') values.push(JSON.stringify(Array.isArray(fields[key]) ? fields[key] : []));
			else if (column === 'sort_order') values.push(Number(fields[key]) || 0);
			else values.push(String(fields[key] || ''));
			sets.push(`${column} = $${values.length}${column === 'permissions' ? '::jsonb' : ''}`);
		}
		if (sets.length === 0) return null;
		sets.push('updated_at = NOW()');
		values.push(String(roleId));
		const { rows } = await this.pool.query(
			`UPDATE group_roles SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values,
		);
		return normalizeGroupRoleRow(rows[0] || null);
	},

	async deleteGroupRole(roleId) {
		const { rows } = await this.pool.query(`DELETE FROM group_roles WHERE id = $1 RETURNING *`, [String(roleId)]);
		return normalizeGroupRoleRow(rows[0] || null);
	},

	async getGroupMembership(groupId, userId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM group_memberships WHERE group_id = $1 AND user_id = $2 LIMIT 1`,
			[String(groupId), Number(userId)],
		);
		return normalizeGroupMembershipRow(rows[0] || null);
	},

	// ページ内のグループごとにメンバーシップとロールを引く代わりに1クエリで返す。
	async getGroupMembershipStatesForUser(userId, groupIds) {
		const ids = [...new Set((groupIds || []).map(String).filter(Boolean))];
		const states = new Map();
		if (ids.length === 0) return states;
		const { rows } = await this.pool.query(
			`SELECT gm.*, gr.id AS role_pk, gr.group_id AS role_group_id, gr.name AS role_name,
				gr.permissions AS role_permissions, gr.is_system AS role_is_system,
				gr.sort_order AS role_sort_order, gr.created_at AS role_created_at,
				gr.updated_at AS role_updated_at
			 FROM group_memberships gm
			 LEFT JOIN group_roles gr ON gr.id = gm.role_id AND gr.group_id = gm.group_id
			 WHERE gm.user_id = $1 AND gm.group_id = ANY($2::uuid[])`,
			[Number(userId), ids],
		);
		for (const row of rows) {
			const membership = normalizeGroupMembershipRow(row);
			states.set(membership.groupId, {
				membership,
				role: row.role_pk ? normalizeGroupRoleRow({
					id: row.role_pk,
					group_id: row.role_group_id,
					name: row.role_name,
					permissions: row.role_permissions,
					is_system: row.role_is_system,
					sort_order: row.role_sort_order,
					created_at: row.role_created_at,
					updated_at: row.role_updated_at,
				}) : null,
			});
		}
		return states;
	},

	async _readGroupMembershipRows(groupId, options, page) {
		const { text, values } = buildGroupMemberQuery(groupId, options, page);
		const { rows } = await this.pool.query(text, values);
		return rows;
	},

	async getGroupMemberships(groupId, params = {}) {
		const options = normalizeGroupMemberPageOptions(params);
		// Preserve the internal list contract; the scoped page method owns searching.
		const rows = await this._readGroupMembershipRows(groupId, { ...options, q: '' }, { take: options.limit, offset: options.offset });
		return rows.map(normalizeGroupMembershipRow);
	},

	async getGroupMembershipPage(groupId, params = {}) {
		const options = normalizeGroupMemberPageOptions(params);
		const result = await fetchGroupMembershipPage(options, page => this._readGroupMembershipRows(groupId, options, page));
		return { ...result, memberships: result.memberships.map(normalizeGroupMembershipRow) };
	},

	async createGroupMembership(membershipData) {
		const now = membershipData.updatedAt ? toIsoString(membershipData.updatedAt) : new Date().toISOString();
		const joinedAt = membershipData.joinedAt ? toIsoString(membershipData.joinedAt) : null;
		const { rows } = await this.pool.query(
			`INSERT INTO group_memberships (group_id, user_id, role_id, status, joined_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6)
			 ON CONFLICT (group_id, user_id) DO UPDATE SET role_id = EXCLUDED.role_id, status = EXCLUDED.status,
			 joined_at = EXCLUDED.joined_at, updated_at = EXCLUDED.updated_at RETURNING *`,
			[String(membershipData.groupId), Number(membershipData.userId), membershipData.roleId ?? null,
				String(membershipData.status || 'active'), joinedAt, now],
		);
		this._groupBadgesCache?.delete(Number(membershipData.userId));
		this._invalidateProfileStatsCache(membershipData.userId);
		return normalizeGroupMembershipRow(rows[0] || null);
	},

	async updateGroupMembership(groupId, userId, fields) {
		const sets = [];
		const values = [];
		if (fields.roleId !== undefined || fields.role_id !== undefined) {
			values.push(fields.roleId ?? fields.role_id ?? null); sets.push(`role_id = $${values.length}`);
		}
		if (fields.status !== undefined) { values.push(String(fields.status)); sets.push(`status = $${values.length}`); }
		if (fields.joinedAt !== undefined || fields.joined_at !== undefined) {
			values.push(toIsoString(fields.joinedAt ?? fields.joined_at)); sets.push(`joined_at = $${values.length}`);
		}
		if (sets.length === 0) return this.getGroupMembership(groupId, userId);
		sets.push('updated_at = NOW()');
		values.push(String(groupId), Number(userId));
		const { rows } = await this.pool.query(
			`UPDATE group_memberships SET ${sets.join(', ')} WHERE group_id = $${values.length - 1} AND user_id = $${values.length} RETURNING *`, values,
		);
		this._groupBadgesCache?.delete(Number(userId));
		this._invalidateProfileStatsCache(userId);
		return normalizeGroupMembershipRow(rows[0] || null);
	},

	async createGroupInvite(inviteData) {
		const now = inviteData.createdAt ? toIsoString(inviteData.createdAt) : new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO group_invites (id, group_id, inviter_id, invitee_id, status, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
			[String(inviteData.id), String(inviteData.groupId), Number(inviteData.inviterId), Number(inviteData.inviteeId),
				String(inviteData.status || 'pending'), now],
		);
		return normalizeGroupInviteRow(rows[0] || null);
	},

	async getGroupInvite(inviteId) {
		const { rows } = await this.pool.query(`SELECT * FROM group_invites WHERE id = $1 LIMIT 1`, [String(inviteId)]);
		return normalizeGroupInviteRow(rows[0] || null);
	},

	async getGroupInvites({ groupId = null, inviteeId = null, status = null, limit = 100, offset = 0 } = {}) {
		const values = [];
		const clauses = [];
		if (groupId != null) { values.push(String(groupId)); clauses.push(`group_id = $${values.length}`); }
		if (inviteeId != null) { values.push(Number(inviteeId)); clauses.push(`invitee_id = $${values.length}`); }
		if (status != null) { values.push(String(status)); clauses.push(`status = $${values.length}`); }
		if (clauses.length === 0) return [];
		values.push(Math.max(1, Math.min(Number(limit) || 100, 200)), Math.max(0, Number(offset) || 0));
		const { rows } = await this.pool.query(
			`SELECT * FROM group_invites WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC
			 LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return rows.map(normalizeGroupInviteRow);
	},

	async updateGroupInvite(inviteId, fields) {
		const sets = [];
		const values = [];
		if (fields.status !== undefined) { values.push(String(fields.status)); sets.push(`status = $${values.length}`); }
		if (fields.respondedAt !== undefined || fields.responded_at !== undefined) {
			values.push(toIsoString(fields.respondedAt ?? fields.responded_at)); sets.push(`responded_at = $${values.length}`);
		} else if (fields.status && fields.status !== 'pending') { sets.push('responded_at = NOW()'); }
		if (sets.length === 0) return this.getGroupInvite(inviteId);
		if (fields.status !== undefined) {
			// 状態ごとの一意制約があるため、同じ状態の古い行を先に落とす。
			await this.pool.query(
				`DELETE FROM group_invites
				  WHERE id <> $1 AND status = $2
				    AND (group_id, invitee_id) = (SELECT group_id, invitee_id FROM group_invites WHERE id = $1)`,
				[String(inviteId), String(fields.status)],
			);
		}
		values.push(String(inviteId));
		const { rows } = await this.pool.query(
			`UPDATE group_invites SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values,
		);
		return normalizeGroupInviteRow(rows[0] || null);
	},

	async createGroupJoinRequest(requestData) {
		const now = requestData.createdAt ? toIsoString(requestData.createdAt) : new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO group_join_requests (id, group_id, user_id, status, created_at)
			 VALUES ($1, $2, $3, $4, $5) RETURNING *`,
			[String(requestData.id), String(requestData.groupId), Number(requestData.userId), String(requestData.status || 'pending'), now],
		);
		return normalizeGroupJoinRequestRow(rows[0] || null);
	},

	async getGroupJoinRequest(requestId) {
		const { rows } = await this.pool.query(`SELECT * FROM group_join_requests WHERE id = $1 LIMIT 1`, [String(requestId)]);
		return normalizeGroupJoinRequestRow(rows[0] || null);
	},

	async getGroupJoinRequests({ groupId = null, userId = null, status = null, limit = 100, offset = 0 } = {}) {
		const values = [];
		const clauses = [];
		if (groupId != null) { values.push(String(groupId)); clauses.push(`group_id = $${values.length}`); }
		if (userId != null) { values.push(Number(userId)); clauses.push(`user_id = $${values.length}`); }
		if (status != null) { values.push(String(status)); clauses.push(`status = $${values.length}`); }
		if (clauses.length === 0) return [];
		values.push(Math.max(1, Math.min(Number(limit) || 100, 200)), Math.max(0, Number(offset) || 0));
		const { rows } = await this.pool.query(
			`SELECT * FROM group_join_requests WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC
			 LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return rows.map(normalizeGroupJoinRequestRow);
	},

	async updateGroupJoinRequest(requestId, fields) {
		const sets = [];
		const values = [];
		if (fields.status !== undefined) { values.push(String(fields.status)); sets.push(`status = $${values.length}`); }
		if (fields.reviewedBy !== undefined || fields.reviewed_by !== undefined) {
			values.push(fields.reviewedBy ?? fields.reviewed_by ?? null); sets.push(`reviewed_by = $${values.length}`);
		}
		if (fields.reviewedAt !== undefined || fields.reviewed_at !== undefined) {
			values.push(toIsoString(fields.reviewedAt ?? fields.reviewed_at)); sets.push(`reviewed_at = $${values.length}`);
		} else if (fields.status && fields.status !== 'pending') { sets.push('reviewed_at = NOW()'); }
		if (sets.length === 0) return this.getGroupJoinRequest(requestId);
		if (fields.status !== undefined) {
			await this.pool.query(
				`DELETE FROM group_join_requests
				  WHERE id <> $1 AND status = $2
				    AND (group_id, user_id) = (SELECT group_id, user_id FROM group_join_requests WHERE id = $1)`,
				[String(requestId), String(fields.status)],
			);
		}
		values.push(String(requestId));
		const { rows } = await this.pool.query(
			`UPDATE group_join_requests SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values,
		);
		return normalizeGroupJoinRequestRow(rows[0] || null);
	},

	async getGroupPostIds(groupId, { limit = 30, offset = 0, beforeId = null, authorId = null, subType = 'posts_only', order = 'latest', cursor = null, cursorCreatedAt = null, cursorId = null, viewerId = null, excludeViewerPosts = false } = {}) {
		if (order !== 'latest') { beforeId = null; cursor = null; cursorCreatedAt = null; cursorId = null; }
		const safeLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const orderSql = order === 'oldest'
			? 'created_at ASC, id ASC'
			: order === 'recommended'
				? '(COALESCE(like_count,0)*2 + COALESCE(star_count,0)*3 + COALESCE(repost_count,0)*4 + COALESCE(reply_count,0)) DESC, created_at DESC, id DESC'
				: 'created_at DESC, id DESC';
		const values = [String(groupId)];
		// 反応順の返信だけの取得は、返信だけの部分索引を条件の証明に使って
		// 全返信のビットマップを作る計画に化けることがある。条件の形を
		// 変えて、その索引を証明に使わせない。意味は同じ。
		const replyClause = subType === 'replies_only'
			? (order === 'recommended' ? '(reply_to + 0) IS NOT NULL' : 'reply_to IS NOT NULL')
			: 'reply_to IS NULL';
		const clauses = ['group_id = $1', replyClause];
		if (authorId != null && authorId !== '' && Number.isInteger(Number(authorId)) && Number(authorId) >= 0) {
			values.push(Number(authorId)); clauses.push(`user_id = $${values.length}`);
		}
		const viewerClause = this._viewerPostExclusionSql('', values, viewerId,
			{ block: true, scheduled: true, excludeViewerPosts: Boolean(excludeViewerPosts) });
		if (viewerClause) clauses.push(viewerClause);
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);

		if (decodedCursor) {
			values.push(decodedCursor.createdAt, decodedCursor.id);
			clauses.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
		} else if (Number.isInteger(Number(beforeId)) && Number(beforeId) > 0) {
			values.push(Number(beforeId)); clauses.push(`id < $${values.length}`);
		}
		values.push(safeLimit + 1);
		const limitIndex = values.length;
		let offsetSql = '';
		if (!decodedCursor && !clauses.some((clause) => clause.startsWith('id <'))) {
			values.push(Math.max(0, Number(offset) || 0)); offsetSql = ` OFFSET $${values.length}`;
		}
		const { rows } = await this.pool.query(
			`SELECT id, created_at FROM posts WHERE ${clauses.join(' AND ')} ORDER BY ${orderSql} LIMIT $${limitIndex}${offsetSql}`,
			values,
		);
		const selectedRows = rows.slice(0, safeLimit);
		const ids = selectedRows.map((row) => Number(row.id));
		const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
		const nextCursor = order === 'latest' && rows.length > safeLimit && lastRow
			? (encodePostCursor(lastRow) || ids[ids.length - 1])
			: null;
		return { ids, has_more: rows.length > safeLimit, next_cursor: nextCursor, use_offset_pagination: order !== 'latest' };
	},

	async getGroupAnnouncementPostIds(groupId, params = {}) {
		const safeLimit = Math.max(1, Math.min(Number(params.limit) || 30, 100));
		const values = [String(groupId)];
		const clauses = ['group_id = $1', 'group_announcement = true'];
		const viewerClause = this._viewerPostExclusionSql('', values, params.viewerId, { block: true, scheduled: true });
		if (viewerClause) clauses.push(viewerClause);
		const decodedCursor = params.cursorCreatedAt && params.cursorId
			? { createdAt: params.cursorCreatedAt, id: Number(params.cursorId) }
			: (typeof params.cursor === 'string' && params.cursor.trim() ? decodePostCursor(params.cursor.trim()) : null);

		if (decodedCursor) {
			values.push(decodedCursor.createdAt, decodedCursor.id);
			clauses.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
		} else if (Number.isInteger(Number(params.beforeId)) && Number(params.beforeId) > 0) {
			values.push(Number(params.beforeId)); clauses.push(`id < $${values.length}`);
		}
		values.push(safeLimit + 1);
		const limitIndex = values.length;
		let offsetSql = '';
		if (!decodedCursor && !clauses.some((clause) => clause.startsWith('id <'))) {
			values.push(Math.max(0, Number(params.offset) || 0)); offsetSql = ` OFFSET $${values.length}`;
		}
		const { rows } = await this.pool.query(
			`SELECT id, created_at FROM posts WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${limitIndex}${offsetSql}`,
			values,
		);
		const selectedRows = rows.slice(0, safeLimit);
		const ids = selectedRows.map((row) => Number(row.id));
		const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
		const nextCursor = rows.length > safeLimit && lastRow
			? (encodePostCursor(lastRow) || ids[ids.length - 1])
			: null;
		return { ids, has_more: rows.length > safeLimit, next_cursor: nextCursor };
	},

	async searchGroupPostIds(userId, query, { limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null, searchFilters = null } = {}) {
		const normalizedQuery = String(query || '').trim().toLowerCase();
		if (!normalizedQuery && !searchFilters) return { ids: [], has_more: false, next_cursor: null };
		const safeLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		const hasBeforeId = !decodedCursor && Number.isInteger(Number(beforeId)) && Number(beforeId) > 0;
		const effectiveOffset = !decodedCursor && !hasBeforeId ? Math.max(0, Number(offset) || 0) : 0;

		// 候補確認型と、グループごとに新しい順へ必要件数だけ拾う順序走査を競走させる。
		const buildGroup = (textForm) => {
			const values = searchFilters
				? [Number(userId)]
				: [Number(userId), textForm === 'position' ? normalizedQuery : `%${escapeLikePattern(normalizedQuery)}%`];
			const searchClauses = searchFilters
				? (textForm === 'pattern'
					? buildSearchCandidateClauses(searchFilters, 'p.', values)
					: buildPostSearchSql(searchFilters, { values, alias: 'p', textForm }).clauses)
				: [textForm === 'position' ? 'position($2 in p.view_content_lower) > 0' : 'p.view_content ILIKE $2'];
			const clauses = [
				'NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = $1 AND m.muted_user_id = p.user_id)',
				...searchClauses,
			];
			const viewerClause = this._viewerPostExclusionSql('p', values, userId, { block: true, shadow: true, scheduled: true });
			if (viewerClause) clauses.push(viewerClause);
			if (textForm === 'pattern' && !searchFilters) {
				const patterns = spacedSearchPatterns(normalizedQuery);
				if (patterns) clauses.push(spacedLikeClause('p.', patterns, values));
			}
			if (decodedCursor) {
				values.push(decodedCursor.createdAt, decodedCursor.id);
				clauses.push(`(p.created_at < $${values.length - 1} OR (p.created_at = $${values.length - 1} AND p.id < $${values.length}))`);
			} else if (hasBeforeId) {
				values.push(Number(beforeId));
				clauses.push(`p.id < $${values.length}`);
			}
			if (textForm === 'position') {
				values.push(safeLimit + 1 + effectiveOffset);
				const innerLimitIndex = values.length;
				values.push(safeLimit + 1);
				const limitIndex = values.length;
				let offsetSql = '';
				if (effectiveOffset > 0) {
					values.push(effectiveOffset);
					offsetSql = ` OFFSET $${values.length}`;
				}
				return {
					sql: `SELECT id, created_at FROM group_memberships gm
						CROSS JOIN LATERAL (
							SELECT p.id, p.created_at FROM posts p
							WHERE p.group_id = gm.group_id AND ${clauses.join(' AND ')}
							ORDER BY p.created_at DESC, p.id DESC LIMIT $${innerLimitIndex}
						) s
						WHERE gm.user_id = $1 AND gm.status = 'active'
						ORDER BY created_at DESC, id DESC LIMIT $${limitIndex}${offsetSql}`,
					values,
				};
			}
			values.push(safeLimit + 1);
			const limitIndex = values.length;
			let offsetSql = '';
			if (effectiveOffset > 0) {
				values.push(effectiveOffset);
				offsetSql = ` OFFSET $${values.length}`;
			}
			const joinClauses = ['gm.user_id = $1', "gm.status = 'active'", 'p.group_id = gm.group_id', ...clauses];
			return {
				sql: `SELECT p.id, p.created_at FROM posts p JOIN group_memberships gm ON ${joinClauses.join(' AND ')}
					ORDER BY p.created_at DESC, p.id DESC LIMIT $${limitIndex}${offsetSql}`,
				values,
			};
		};
		const candidate = buildGroup('pattern');
		const ordered = buildGroup('position');
		const planKey = `group\n${Number(userId)}\n${searchFilters ? searchPlanTokens(searchFilters) : normalizedQuery}\n${searchDepthBucket(effectiveOffset + safeLimit)}`;
		let rows;
		try {
			rows = await this._runAdvancedSearchQuery(candidate.sql, candidate.values, ordered.sql, ordered.values, planKey, effectiveOffset + safeLimit);
		} catch (error) {
			throw asSearchBusy(error);
		}
		const selectedRows = rows.slice(0, safeLimit);
		const ids = selectedRows.map((row) => Number(row.id));
		const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
		const nextCursor = rows.length > safeLimit && lastRow
			? (encodePostCursor(lastRow) || ids[ids.length - 1])
			: null;
		return { ids, has_more: rows.length > safeLimit, next_cursor: nextCursor };
	},

	async countGroupsByOwner(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM groups WHERE owner_id = $1 AND deleted_at IS NULL',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	},

	// Shared group / DM membership helpers (Phase 2)
	async getSharedGroupCount(userId1, userId2) {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int AS cnt
			 FROM group_memberships a
			 JOIN group_memberships b ON a.group_id = b.group_id
			 WHERE a.user_id = $1 AND b.user_id = $2
			   AND a.status = 'active' AND b.status = 'active'`,
			[Number(userId1), Number(userId2)],
		);
		return Number(rows?.[0]?.cnt || 0);
	},

	async getSharedGroupMembership(userId1, userId2) {
		const { rows } = await this.pool.query(
			`SELECT
				(SELECT COUNT(*)::int FROM group_memberships a
					JOIN group_memberships b ON a.group_id = b.group_id
					WHERE a.user_id = $1 AND b.user_id = $2
						AND a.status = 'active' AND b.status = 'active') AS groups,
				(SELECT COUNT(*)::int FROM dm_channels WHERE participants @> ARRAY[$1::int, $2::int])
					+ (SELECT COUNT(*)::int FROM group_dms WHERE member @> ARRAY[$1::int, $2::int]) AS dms`,
			[Number(userId1), Number(userId2)],
		);
		const groups = Number(rows?.[0]?.groups || 0);
		const dms = Number(rows?.[0]?.dms || 0);
		const bonus = (groups > 0 || dms > 0) ? 0.2 : 0;
		return { groups, dms, total: groups + dms, bonus };
	},

	async sharedGroupCount(...args) { return this.getSharedGroupCount(...args); },

	async sharedGroupMembership(...args) { return this.getSharedGroupMembership(...args); },

	async hasSharedGroupMembership(userId1, userId2) {
		return (await this.getSharedGroupCount(userId1, userId2)) > 0;
	},
};

module.exports = { methods };
