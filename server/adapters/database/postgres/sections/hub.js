'use strict';

function hubListPage(filters = {}) {
	const limit = Math.max(1, Math.min(Number(filters.limit) || 100, 200));
	const offset = Math.max(0, Number(filters.offset) || 0);
	return { limit, offset };
}

function hubListOrder(sort, values) {
	if (sort === 'latest') return ' ORDER BY created_at DESC, id DESC';
	const likes = `COALESCE(jsonb_array_length(data->'likedBy'), 0)`;
	if (sort === 'popular') return ` ORDER BY ${likes} DESC, created_at DESC, id DESC`;
	values.push(Date.now());
	const nowIndex = values.length;
	return ` ORDER BY (${likes} + CASE WHEN created_at >= $${nowIndex}::bigint - 604800000 THEN 3 WHEN created_at >= $${nowIndex}::bigint - 2592000000 THEN 1 ELSE 0 END) DESC, created_at DESC, id DESC`;
}

function hubListFilter({ ownerId = null, likedById = null, query = null } = {}) {
	const clauses = [];
	const values = [];
	if (ownerId != null) {
		values.push(ownerId);
		clauses.push(`owner_id = $${values.length}`);
	}
	if (likedById != null) {
		values.push(JSON.stringify([likedById]));
		clauses.push(`data->'likedBy' @> $${values.length}::jsonb`);
	}
	if (query) {
		values.push(`%${String(query).replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
		clauses.push(`(data->>'name' ILIKE $${values.length} OR data->>'summary' ILIKE $${values.length} OR data->>'ownerName' ILIKE $${values.length})`);
	}
	return { where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', values };
}

const methods = {
	async getHubEmojiSets(filters = {}) {
		const { where, values } = hubListFilter(filters);
		const { limit, offset } = hubListPage(filters);
		const order = hubListOrder(filters.sort, values);
		values.push(limit + 1, offset);
		const { rows } = await this.pool.query(
			`SELECT data FROM hub_emoji_sets${where}${order} LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return { items: rows.slice(0, limit).map((row) => row.data), hasMore: rows.length > limit };
	},

	async getHubEmojiSet(id) {
		const { rows } = await this.pool.query('SELECT data FROM hub_emoji_sets WHERE id = $1', [String(id)]);
		return rows[0]?.data || null;
	},

	async getHubEmojiSetsByIds(ids) {
		const unique = [...new Set((ids || []).map(String))];
		if (unique.length === 0) return [];
		const { rows } = await this.pool.query('SELECT data FROM hub_emoji_sets WHERE id = ANY($1)', [unique]);
		return rows.map((row) => row.data);
	},

	async createHubEmojiSet(record) {
		await this.pool.query(
			'INSERT INTO hub_emoji_sets (id, owner_id, created_at, data) VALUES ($1, $2, $3, $4)',
			[record.id, record.ownerId, record.createdAt, JSON.stringify(record)],
		);
		return record;
	},

	async updateHubEmojiSet(record) {
		const result = await this.pool.query(
			'UPDATE hub_emoji_sets SET data = $2 WHERE id = $1',
			[record.id, JSON.stringify(record)],
		);
		return result.rowCount ? record : null;
	},

	async deleteHubEmojiSet(id) {
		const result = await this.pool.query(
			'DELETE FROM hub_emoji_sets WHERE id = $1',
			[String(id)],
		);
		return result.rowCount > 0;
	},

	async getHubThemes(filters = {}) {
		const { where, values } = hubListFilter(filters);
		const { limit, offset } = hubListPage(filters);
		const order = hubListOrder(filters.sort, values);
		values.push(limit + 1, offset);
		const { rows } = await this.pool.query(
			`SELECT data FROM hub_themes${where}${order} LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return { items: rows.slice(0, limit).map((row) => row.data), hasMore: rows.length > limit };
	},

	async getHubTheme(id) {
		const { rows } = await this.pool.query('SELECT data FROM hub_themes WHERE id = $1', [String(id)]);
		return rows[0]?.data || null;
	},

	async createHubTheme(record) {
		await this.pool.query(
			'INSERT INTO hub_themes (id, owner_id, created_at, data) VALUES ($1, $2, $3, $4)',
			[record.id, record.ownerId, record.createdAt, JSON.stringify(record)],
		);
		return record;
	},

	async updateHubTheme(record) {
		const result = await this.pool.query(
			'UPDATE hub_themes SET data = $2 WHERE id = $1',
			[record.id, JSON.stringify(record)],
		);
		return result.rowCount ? record : null;
	},

	async deleteHubTheme(id) {
		const result = await this.pool.query(
			'DELETE FROM hub_themes WHERE id = $1',
			[String(id)],
		);
		return result.rowCount > 0;
	},

	async getHubPocketSetIds(userId) {
		const { rows } = await this.pool.query(
			'SELECT set_id FROM hub_pocket_sets WHERE user_id = $1 ORDER BY created_at ASC, set_id ASC',
			[userId],
		);
		return rows.map((row) => row.set_id);
	},

	async addHubPocketSets(userId, setIds) {
		const ids = [...new Set((setIds || []).map(String))];
		if (ids.length > 0) {
			const now = Date.now();
			const values = [];
			const tuples = ids.map((setId, index) => {
				values.push(userId, setId, now + index);
				return `($${values.length - 2}, $${values.length - 1}, $${values.length})`;
			});
			await this.pool.query(
				`INSERT INTO hub_pocket_sets (user_id, set_id, created_at) VALUES ${tuples.join(', ')} ON CONFLICT (user_id, set_id) DO NOTHING`,
				values,
			);
		}
		return this.getHubPocketSetIds(userId);
	},

	async removeHubPocketSet(userId, setId) {
		await this.pool.query(
			'DELETE FROM hub_pocket_sets WHERE user_id = $1 AND set_id = $2',
			[userId, String(setId)],
		);
		return this.getHubPocketSetIds(userId);
	},

	async getHubPocketEmojiSets(userId, filters = {}) {
		const { where, values } = hubListFilter({ query: filters.query });
		const { limit, offset } = hubListPage(filters);
		const order = hubListOrder(filters.sort, values)
			.replaceAll('created_at', 'hub_emoji_sets.created_at')
			.replaceAll(' id DESC', ' hub_emoji_sets.id DESC');
		values.push(userId, limit + 1, offset);
		const { rows } = await this.pool.query(
			`SELECT hub_emoji_sets.data FROM hub_emoji_sets
			 JOIN hub_pocket_sets ON hub_pocket_sets.set_id = hub_emoji_sets.id
			 WHERE hub_pocket_sets.user_id = $${values.length - 2}${where ? ` AND ${where.slice(' WHERE '.length)}` : ''}${order}
			 LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return { items: rows.slice(0, limit).map((row) => row.data), hasMore: rows.length > limit };
	},
};

module.exports = { methods };
