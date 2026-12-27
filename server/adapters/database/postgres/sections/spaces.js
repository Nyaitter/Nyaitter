'use strict';

const { escapeLikePattern } = require('./queryUtils');
const { toIsoString } = require('./rowUtils');

function normalizeSpaceRow(row) {
	if (!row) return null;
	const id = String(row.id);
	const rawOwnerId = row.owner_id ?? row.ownerId;
	const ownerId = rawOwnerId === null || rawOwnerId === undefined ? null : Number(rawOwnerId);
	const guestHostId = row.guest_host_id ?? row.guestHostId ?? null;
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const updatedAt = toIsoString(row.updated_at ?? row.updatedAt);
	const memberCount = Math.max(0, Number(row.member_count ?? row.memberCount) || 0);
	return {
		id, ownerId, owner_id: ownerId,
		guestHostId, guest_host_id: guestHostId,
		name: row.name || '',
		description: row.description || '',
		iconData: row.icon_data ?? row.iconData ?? null,
		icon_data: row.icon_data ?? row.iconData ?? null,
		headerImage: row.header_image ?? row.headerImage ?? null,
		header_image: row.header_image ?? row.headerImage ?? null,
		visibility: row.visibility || 'public',
		groupId: row.group_id ?? row.groupId ?? null,
		group_id: row.group_id ?? row.groupId ?? null,
		stage_settings: row.stage_settings ?? row.stageSettings ?? null,
		memberCount, member_count: memberCount,
		createdAt, created_at: createdAt,
		updatedAt, updated_at: updatedAt,
	};
}

function normalizeSpaceChannelRow(row) {
	if (!row) return null;
	const id = String(row.id);
	const spaceId = String(row.space_id ?? row.spaceId);
	const sortOrder = Number(row.sort_order ?? row.sortOrder) || 0;
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	return {
		id, spaceId, space_id: spaceId,
		name: row.name || '',
		kind: row.kind || 'text',
		sortOrder, sort_order: sortOrder,
		createdAt, created_at: createdAt,
	};
}

function normalizeSpaceMemberRow(row) {
	if (!row) return null;
	const spaceId = String(row.space_id ?? row.spaceId);
	const userId = Number(row.user_id ?? row.userId);
	const joinedAt = toIsoString(row.joined_at ?? row.joinedAt);
	return { spaceId, space_id: spaceId, userId, user_id: userId, role: row.role || 'member', joinedAt, joined_at: joinedAt };
}

function normalizeSpaceMessageRow(row) {
	if (!row) return null;
	const id = Number(row.id);
	const spaceId = String(row.space_id ?? row.spaceId);
	const channelId = String(row.channel_id ?? row.channelId);
	const userId = Number(row.user_id ?? row.userId);
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	return {
		 id, spaceId, space_id: spaceId, channelId, channel_id: channelId,
		 userId, user_id: userId, content: row.content || '', createdAt, created_at: createdAt,
	};
}

const methods = {
	async createSpace(spaceData) {
		const now = spaceData.createdAt ? toIsoString(spaceData.createdAt) : new Date().toISOString();
		const rawOwnerId = spaceData.ownerId ?? spaceData.owner_id;
		const ownerId = rawOwnerId === null || rawOwnerId === undefined ? null : Number(rawOwnerId);
		const { rows } = await this.pool.query(
			`INSERT INTO spaces (id, owner_id, guest_host_id, name, description, icon_data, header_image, visibility, group_id, stage_settings, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11) RETURNING *`,
			[
				String(spaceData.id), ownerId, spaceData.guestHostId ?? spaceData.guest_host_id ?? null,
				String(spaceData.name || ''),
				String(spaceData.description || ''), spaceData.iconData ?? spaceData.icon_data ?? null,
				spaceData.headerImage ?? spaceData.header_image ?? null,
				String(spaceData.visibility || 'public'), spaceData.groupId ?? spaceData.group_id ?? null,
				spaceData.stage_settings ?? spaceData.stageSettings ?? null,
				now,
			],
		);
		return normalizeSpaceRow(rows[0] || null);
	},

	async getSpaceById(spaceId) {
		const { rows } = await this.pool.query(
			`SELECT s.*, (SELECT COUNT(*)::int FROM space_members sm WHERE sm.space_id = s.id) AS member_count
			 FROM spaces s WHERE s.id = $1 LIMIT 1`,
			[String(spaceId)],
		);
		return normalizeSpaceRow(rows[0] || null);
	},

	async updateSpace(spaceId, fields) {
		const fieldMap = {
			name: 'name', description: 'description',
			iconData: 'icon_data', icon_data: 'icon_data',
			headerImage: 'header_image', header_image: 'header_image', visibility: 'visibility',
			groupId: 'group_id', group_id: 'group_id',
			stage_settings: 'stage_settings',
		};
		const sets = [];
		const values = [];
		const assigned = new Set();
		const nullableColumns = ['icon_data', 'header_image', 'group_id'];
		for (const [key, column] of Object.entries(fieldMap)) {
			if (fields[key] === undefined || assigned.has(column)) continue;
			assigned.add(column);
			values.push(fields[key] == null && nullableColumns.includes(column) ? null : String(fields[key]));
			sets.push(`${column} = $${values.length}`);
		}
		if (sets.length === 0) return this.getSpaceById(spaceId);
		sets.push('updated_at = NOW()');
		values.push(String(spaceId));
		const { rows } = await this.pool.query(
			`UPDATE spaces SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
			values,
		);
		return normalizeSpaceRow(rows[0] || null);
	},

	async deleteSpace(spaceId) {
		const { rowCount } = await this.pool.query('DELETE FROM spaces WHERE id = $1', [String(spaceId)]);
		return Number(rowCount) > 0;
	},

	async listSpaces({ query = '', includePrivate = false, groupIds = null, liveFollowedBy = null, limit = 20, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 101));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const groups = Array.isArray(groupIds) ? groupIds.map(String).filter(Boolean) : [];
		const clauses = groups.length ? [] : includePrivate ? [] : ["s.visibility = 'public'"];
		const values = [];
		if (groups.length) {
			values.push(groups);
			clauses.push(`s.group_id::text = ANY($${values.length}::text[])`);
		}
		if (liveFollowedBy != null) {
			values.push(Number(liveFollowedBy));
			clauses.push("s.visibility = 'public'", "(CASE WHEN s.stage_settings IS JSON OBJECT THEN s.stage_settings::jsonb @> '{\"version\":1,\"status\":\"live\"}'::jsonb ELSE false END)",
				`EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $${values.length} AND f.following_id = s.owner_id)`);
		}
		const normalizedQuery = String(query || '').trim().toLowerCase();
		if (normalizedQuery) {
			values.push(`%${escapeLikePattern(normalizedQuery)}%`);
			clauses.push(`(LOWER(s.name) LIKE $${values.length} OR LOWER(s.description) LIKE $${values.length})`);
		}
		values.push(safeLimit, safeOffset);
		const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
		const { rows } = await this.pool.query(
			`SELECT s.*, (SELECT COUNT(*)::int FROM space_members sm WHERE sm.space_id = s.id) AS member_count
			 FROM spaces s ${where}
			 ORDER BY s.created_at DESC, s.id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return rows.map(normalizeSpaceRow);
	},

	async listUserSpaces(userId, { limit = 50, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 101));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`SELECT s.*, sm.role AS membership_role, sm.joined_at AS membership_joined_at,
				(SELECT COUNT(*)::int FROM space_members count_sm WHERE count_sm.space_id = s.id) AS member_count
			 FROM space_members sm JOIN spaces s ON s.id = sm.space_id
			 WHERE sm.user_id = $1
			 ORDER BY s.created_at DESC, s.id DESC LIMIT $2 OFFSET $3`,
			[Number(userId), safeLimit, safeOffset],
		);
		return rows.map((row) => ({
			...normalizeSpaceRow(row),
			membership: normalizeSpaceMemberRow({
				space_id: row.id, user_id: row.user_id ?? userId, role: row.membership_role, joined_at: row.membership_joined_at,
			}),
		}));
	},

	async countSpacesByOwner(ownerId) {
		const { rows } = await this.pool.query('SELECT COUNT(*)::int AS count FROM spaces WHERE owner_id = $1', [Number(ownerId)]);
		return Number(rows[0]?.count || 0);
	},

	async createSpaceChannel(channelData) {
		const { rows } = await this.pool.query(
			`INSERT INTO space_channels (id, space_id, name, kind, sort_order, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
			[
				String(channelData.id), String(channelData.spaceId ?? channelData.space_id),
				String(channelData.name || ''), String(channelData.kind || 'text'),
				Number(channelData.sortOrder ?? channelData.sort_order) || 0,
				channelData.createdAt ? toIsoString(channelData.createdAt) : new Date().toISOString(),
			],
		);
		return normalizeSpaceChannelRow(rows[0] || null);
	},

	async getSpaceChannel(channelId) {
		const { rows } = await this.pool.query('SELECT * FROM space_channels WHERE id = $1 LIMIT 1', [String(channelId)]);
		return normalizeSpaceChannelRow(rows[0] || null);
	},

	async listSpaceChannels(spaceId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM space_channels WHERE space_id = $1 ORDER BY sort_order ASC, created_at ASC',
			[String(spaceId)],
		);
		return rows.map(normalizeSpaceChannelRow);
	},

	async updateSpaceChannel(channelId, fields) {
		const fieldMap = { name: 'name', kind: 'kind', sortOrder: 'sort_order', sort_order: 'sort_order' };
		const sets = [];
		const values = [];
		const assigned = new Set();
		for (const [key, column] of Object.entries(fieldMap)) {
			if (fields[key] === undefined || assigned.has(column)) continue;
			assigned.add(column);
			values.push(column === 'sort_order' ? Number(fields[key]) || 0 : String(fields[key]));
			sets.push(`${column} = $${values.length}`);
		}
		if (sets.length === 0) return this.getSpaceChannel(channelId);
		values.push(String(channelId));
		const { rows } = await this.pool.query(
			`UPDATE space_channels SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
			values,
		);
		return normalizeSpaceChannelRow(rows[0] || null);
	},

	async deleteSpaceChannel(channelId) {
		const { rowCount } = await this.pool.query('DELETE FROM space_channels WHERE id = $1', [String(channelId)]);
		return Number(rowCount) > 0;
	},

	async createSpaceMember(memberData) {
		const { rows } = await this.pool.query(
			`INSERT INTO space_members (space_id, user_id, role, joined_at)
			 VALUES ($1, $2, $3, $4)
			 ON CONFLICT (space_id, user_id) DO UPDATE SET role = EXCLUDED.role
			 RETURNING *`,
			[
				String(memberData.spaceId ?? memberData.space_id),
				Number(memberData.userId ?? memberData.user_id),
				String(memberData.role || 'member'),
				memberData.joinedAt ? toIsoString(memberData.joinedAt) : new Date().toISOString(),
			],
		);
		return normalizeSpaceMemberRow(rows[0] || null);
	},

	async getSpaceMember(spaceId, userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM space_members WHERE space_id = $1 AND user_id = $2 LIMIT 1',
			[String(spaceId), Number(userId)],
		);
		return normalizeSpaceMemberRow(rows[0] || null);
	},

	async listSpaceMembers(spaceId, { limit = 100, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			'SELECT * FROM space_members WHERE space_id = $1 ORDER BY joined_at ASC LIMIT $2 OFFSET $3',
			[String(spaceId), safeLimit, safeOffset],
		);
		return rows.map(normalizeSpaceMemberRow);
	},

	async deleteSpaceMember(spaceId, userId) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM space_members WHERE space_id = $1 AND user_id = $2',
			[String(spaceId), Number(userId)],
		);
		return Number(rowCount) > 0;
	},

	async updateSpaceMemberCount(spaceId) {
		const { rows } = await this.pool.query(
			`UPDATE spaces SET updated_at = NOW() WHERE id = $1
			 RETURNING (SELECT COUNT(*)::int FROM space_members WHERE space_id = $1) AS member_count`,
			[String(spaceId)],
		);
		return Number(rows[0]?.member_count || 0);
	},

	async createSpaceMessage(messageData) {
		const { rows } = await this.pool.query(
			`INSERT INTO space_messages (space_id, channel_id, user_id, content, created_at)
			 VALUES ($1, $2, $3, $4, $5) RETURNING *`,
			[
				String(messageData.spaceId ?? messageData.space_id),
				String(messageData.channelId ?? messageData.channel_id),
				Number(messageData.userId ?? messageData.user_id),
				String(messageData.content || ''),
				messageData.createdAt ? toIsoString(messageData.createdAt) : new Date().toISOString(),
			],
		);
		return normalizeSpaceMessageRow(rows[0] || null);
	},

	async listSpaceMessages(channelId, { limit = 50, beforeId = null } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
		const values = [String(channelId), safeLimit];
		let beforeClause = '';
		if (beforeId != null && Number.isFinite(Number(beforeId))) {
			values.push(Number(beforeId));
			beforeClause = `AND id < $${values.length}`;
		}
		const { rows } = await this.pool.query(
			`SELECT * FROM space_messages WHERE channel_id = $1 ${beforeClause}
			 ORDER BY id DESC LIMIT $2`,
			values,
		);
		return rows.map(normalizeSpaceMessageRow);
	},

	async getSpaceMessageById(messageId) {
		const { rows } = await this.pool.query('SELECT * FROM space_messages WHERE id = $1 LIMIT 1', [Number(messageId)]);
		return normalizeSpaceMessageRow(rows[0] || null);
	},

	async deleteSpaceMessage(messageId) {
		const { rowCount } = await this.pool.query('DELETE FROM space_messages WHERE id = $1', [Number(messageId)]);
		return Number(rowCount) > 0;
	},
};

module.exports = { methods };
