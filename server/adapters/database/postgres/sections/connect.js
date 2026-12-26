'use strict';

const { escapeLikePattern } = require('./queryUtils');
const { toIsoString } = require('./rowUtils');

function normalizeConnectInstanceRow(row) {
	if (!row) return null;
	const id = String(row.id);
	const hostId = Number(row.host_id ?? row.hostId);
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const updatedAt = toIsoString(row.updated_at ?? row.updatedAt);
	const participantCount = Math.max(0, Number(row.participant_count ?? row.participantCount) || 0);
	const maxParticipants = row.max_participants ?? row.maxParticipants ?? null;
	return {
		id, hostId, host_id: hostId,
		name: row.name || '',
		ref: row.ref ?? null,
		type: row.type || 'public',
		groupId: row.group_id ?? row.groupId ?? null,
		group_id: row.group_id ?? row.groupId ?? null,
		tags: Array.isArray(row.tags) ? row.tags.map(String) : (typeof row.tags === 'string' ? safeParseTags(row.tags) : []),
		memory: row.memory ?? null,
		maxParticipants: maxParticipants == null ? null : Number(maxParticipants),
		max_participants: maxParticipants == null ? null : Number(maxParticipants),
		participantCount, participant_count: participantCount,
		createdAt, created_at: createdAt,
		updatedAt, updated_at: updatedAt,
	};
}

function safeParseTags(value) {
	try {
		const parsed = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.map(String) : [];
	} catch {
		return [];
	}
}

function normalizeConnectParticipantRow(row) {
	if (!row) return null;
	const instanceId = String(row.instance_id ?? row.instanceId);
	const userId = Number(row.user_id ?? row.userId);
	const joinedAt = toIsoString(row.joined_at ?? row.joinedAt);
	return { instanceId, instance_id: instanceId, userId, user_id: userId, role: row.role || 'member', joinedAt, joined_at: joinedAt };
}

const methods = {
	async createConnectInstance(instanceData) {
		const now = instanceData.createdAt ? toIsoString(instanceData.createdAt) : new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO connect_instances (id, host_id, name, ref, type, group_id, tags, memory, max_participants, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $10) RETURNING *`,
			[
				String(instanceData.id), Number(instanceData.hostId ?? instanceData.host_id), String(instanceData.name || ''),
				instanceData.ref ?? null, String(instanceData.type || 'public'),
				instanceData.groupId ?? instanceData.group_id ?? null,
				JSON.stringify(Array.isArray(instanceData.tags) ? instanceData.tags.map(String) : []),
				instanceData.memory ?? null,
				instanceData.maxParticipants ?? instanceData.max_participants ?? null,
				now,
			],
		);
		return normalizeConnectInstanceRow(rows[0] || null);
	},

	async getConnectInstanceById(instanceId) {
		const { rows } = await this.pool.query(
			`SELECT i.*, (SELECT COUNT(*)::int FROM connect_participants cp WHERE cp.instance_id = i.id AND cp.role <> 'invited') AS participant_count
			 FROM connect_instances i WHERE i.id = $1 LIMIT 1`,
			[String(instanceId)],
		);
		return normalizeConnectInstanceRow(rows[0] || null);
	},

	async updateConnectInstance(instanceId, fields) {
		const fieldMap = {
			name: 'name', ref: 'ref', type: 'type',
			groupId: 'group_id', group_id: 'group_id',
			tags: 'tags', memory: 'memory',
			hostId: 'host_id', host_id: 'host_id',
			maxParticipants: 'max_participants', max_participants: 'max_participants',
		};
		const sets = [];
		const values = [];
		const assigned = new Set();
		for (const [key, column] of Object.entries(fieldMap)) {
			if (fields[key] === undefined || assigned.has(column)) continue;
			assigned.add(column);
			if (column === 'tags') {
				values.push(JSON.stringify(Array.isArray(fields[key]) ? fields[key].map(String) : []));
				sets.push(`tags = $${values.length}::jsonb`);
			} else {
				values.push((column === 'max_participants' || column === 'host_id') ? (fields[key] == null ? null : Number(fields[key])) : fields[key]);
				sets.push(`${column} = $${values.length}`);
			}
		}
		if (sets.length === 0) return this.getConnectInstanceById(instanceId);
		sets.push('updated_at = NOW()');
		values.push(String(instanceId));
		await this.pool.query(
			`UPDATE connect_instances SET ${sets.join(', ')} WHERE id = $${values.length}`,
			values,
		);
		return this.getConnectInstanceById(instanceId);
	},

	async deleteConnectInstance(instanceId) {
		const { rowCount } = await this.pool.query('DELETE FROM connect_instances WHERE id = $1', [String(instanceId)]);
		return Number(rowCount) > 0;
	},

	async listConnectInstances({ query = '', ref = null, tag = null, limit = 20, offset = 0, viewerId = null } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const clauses = [];
		const values = [];
		if (ref != null) {
			values.push(String(ref));
			clauses.push(`i.ref = $${values.length}`);
		}
		if (tag != null) {
			values.push(String(tag));
			clauses.push(`EXISTS (SELECT 1 FROM jsonb_array_elements_text(i.tags) AS t WHERE t = $${values.length})`);
		}
		const normalizedQuery = String(query || '').trim().toLowerCase();
		if (normalizedQuery) {
			values.push(`%${escapeLikePattern(normalizedQuery)}%`);
			clauses.push(`LOWER(i.name) LIKE $${values.length}`);
		}
		values.push(Number(viewerId));
		const v = `$${values.length}`;
		clauses.push(`(i.host_id = ${v}
			OR (NOT EXISTS (SELECT 1 FROM users hu WHERE hu.id = i.host_id AND hu.block @> to_jsonb(${v}::int))
				AND NOT EXISTS (SELECT 1 FROM users vu WHERE vu.id = ${v} AND vu.block @> to_jsonb(i.host_id))))`);
		clauses.push(`(
			i.host_id = ${v}
			OR (i.type = 'invite' AND EXISTS (SELECT 1 FROM connect_participants jp WHERE jp.instance_id = i.id AND jp.user_id = ${v}))
			OR i.type = 'public'
			OR (i.type = 'follower' AND EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = ${v} AND f.following_id = i.host_id))
			OR (i.type = 'friend' AND EXISTS (SELECT 1 FROM follows f1 WHERE f1.follower_id = ${v} AND f1.following_id = i.host_id)
			    AND EXISTS (SELECT 1 FROM follows f2 WHERE f2.follower_id = i.host_id AND f2.following_id = ${v}))
			OR (i.type = 'group' AND i.group_id IS NOT NULL AND EXISTS (SELECT 1 FROM group_memberships gm WHERE gm.group_id = i.group_id AND gm.user_id = ${v} AND gm.status = 'active'))
		)`);
		values.push(safeLimit, safeOffset);
		const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
		const { rows } = await this.pool.query(
			`SELECT i.*, (SELECT COUNT(*)::int FROM connect_participants cp WHERE cp.instance_id = i.id AND cp.role <> 'invited') AS participant_count
			 FROM connect_instances i ${where}
			 ORDER BY i.created_at DESC, i.id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return rows.map(normalizeConnectInstanceRow);
	},

	async listUserConnectInstances(userId, { limit = 50, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`SELECT i.*, cp.role AS participant_role, cp.joined_at AS participant_joined_at,
				(SELECT COUNT(*)::int FROM connect_participants count_cp WHERE count_cp.instance_id = i.id AND count_cp.role <> 'invited') AS participant_count
			 FROM connect_participants cp JOIN connect_instances i ON i.id = cp.instance_id
			 WHERE cp.user_id = $1
			 ORDER BY i.created_at DESC, i.id DESC LIMIT $2 OFFSET $3`,
			[Number(userId), safeLimit, safeOffset],
		);
		return rows.map((row) => ({
			...normalizeConnectInstanceRow(row),
			participant: normalizeConnectParticipantRow({
				instance_id: row.id, user_id: row.user_id ?? userId, role: row.participant_role, joined_at: row.participant_joined_at,
			}),
		}));
	},

	async countConnectInstancesByHost(hostId) {
		const { rows } = await this.pool.query('SELECT COUNT(*)::int AS count FROM connect_instances WHERE host_id = $1', [Number(hostId)]);
		return Number(rows[0]?.count || 0);
	},

	async createConnectParticipant(participantData) {
		const { rows } = await this.pool.query(
			`INSERT INTO connect_participants (instance_id, user_id, role, joined_at)
			 VALUES ($1, $2, $3, $4)
			 ON CONFLICT (instance_id, user_id) DO UPDATE SET role = EXCLUDED.role
			 RETURNING *`,
			[
				String(participantData.instanceId ?? participantData.instance_id),
				Number(participantData.userId ?? participantData.user_id),
				String(participantData.role || 'member'),
				participantData.joinedAt ? toIsoString(participantData.joinedAt) : new Date().toISOString(),
			],
		);
		return normalizeConnectParticipantRow(rows[0] || null);
	},

	async getConnectParticipant(instanceId, userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM connect_participants WHERE instance_id = $1 AND user_id = $2 LIMIT 1',
			[String(instanceId), Number(userId)],
		);
		return normalizeConnectParticipantRow(rows[0] || null);
	},

	async listConnectParticipants(instanceId, { limit = 100, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			'SELECT * FROM connect_participants WHERE instance_id = $1 ORDER BY joined_at ASC LIMIT $2 OFFSET $3',
			[String(instanceId), safeLimit, safeOffset],
		);
		return rows.map(normalizeConnectParticipantRow);
	},

	async deleteConnectParticipant(instanceId, userId) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM connect_participants WHERE instance_id = $1 AND user_id = $2',
			[String(instanceId), Number(userId)],
		);
		return Number(rowCount) > 0;
	},

	async updateConnectInstanceParticipantCount(instanceId) {
		const { rows } = await this.pool.query(
			`UPDATE connect_instances SET updated_at = NOW(),
				empty_since = CASE
					WHEN (SELECT COUNT(*) FROM connect_participants WHERE instance_id = $1 AND role <> 'invited') = 0
						THEN COALESCE(empty_since, NOW())
					ELSE NULL
				END
			 WHERE id = $1
			 RETURNING (SELECT COUNT(*)::int FROM connect_participants WHERE instance_id = $1 AND role <> 'invited') AS participant_count`,
			[String(instanceId)],
		);
		return Number(rows[0]?.participant_count || 0);
	},

	async deleteEmptyConnectInstancesBefore(cutoff) {
		const { rowCount } = await this.pool.query(
			`DELETE FROM connect_instances
			 WHERE empty_since IS NOT NULL AND empty_since <= $1
			 AND NOT EXISTS (SELECT 1 FROM connect_participants WHERE instance_id = connect_instances.id AND role <> 'invited')`,
			[toIsoString(cutoff) || new Date(cutoff).toISOString()],
		);
		return Number(rowCount) || 0;
	},
};

module.exports = { methods };
