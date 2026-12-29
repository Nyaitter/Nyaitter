'use strict';
const { isUserId, assertOrdinaryUserId } = require('../../../../utils/userIds');


const crypto = require('crypto');
const { trackRemoval } = require('../AttachmentCleanup');
const {
	formatNyaitterId,
} = require('../../../../utils/nyaitterAddress');
const { selectNyaitterId } = require('../../../../utils/nyaitterId');
const appConfig = require('../../../../config');
const MemoryBoundedCache = require('../../../../utils/MemoryBoundedCache');
const { normalizeNotificationActors } = require('../../../../utils/notification');
const { normalizeBlockList } = require('../../../../utils/blockList');
const { encodePostCursor, decodePostCursor } = require('../../../../utils/postCursor');
const { parseUserSearchQuery, allowsSystemUserSearch, buildUserSearchSql } = require('../../../../utils/userGroupSearchQuery');
const { parseJsonSafe, toIsoString } = require('./rowUtils');
const { normalizeUserRow } = require('./userRows');

// インポスター判定で参照する列だけを読む。
const IMPOSTER_USER_COLUMNS = [
	'id', 'scid', 'name', 'handle', 'handle_id', 'nyaitter_address', 'auth_provider',
	'provider_domain', 'external_id', 'settings', 'reward_badges', 'bio', 'header_image',
	'icon_data', 'verify', 'admin', 'admin_request_excluded', '"freeze"', 'shadow', 'block',
	'account_operation', 'age_estimate', 'age_source', 'age_estimated_at', 'age_samples',
	'last_active_at', 'created_at',
].join(', ');

function imposterSettingsOf(user) {
	const imposter = user?.settings?.imposter;
	return imposter && typeof imposter === 'object' && !Array.isArray(imposter) ? imposter : null;
}

const methods = {
	_normalizeUserBlockList(user) {
		return normalizeUserRow(user);
	},

	async getUserByScid(scid) {
		if (!scid) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM users WHERE LOWER(scid) = LOWER($1) LIMIT 1',
			[String(scid)],
		);
		const user = normalizeUserRow(rows[0]);
		if (user) this._setCachedUser(user);
		return user;
	},

	async getUserByHandleId(handleId) {
		if (!handleId) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM users WHERE LOWER(handle_id) = LOWER($1) LIMIT 1',
			[String(handleId)],
		);
		const user = normalizeUserRow(rows[0]);
		if (user) this._setCachedUser(user);
		return user;
	},

	async getUsersByHandleIds(handleIds) {
		const handles = [...new Set((Array.isArray(handleIds) ? handleIds : [])
			.map((handle) => String(handle || '').trim().toLowerCase())
			.filter(Boolean))];
		if (handles.length === 0) return [];
		const { rows } = await this.pool.query(
			'SELECT * FROM users WHERE LOWER(handle_id) = ANY($1::text[])',
			[handles],
		);
		return rows.map((row) => {
			const user = normalizeUserRow(row);
			if (user) this._setCachedUser(user);
			return user;
		}).filter(Boolean);
	},

	// 投稿の著者表示に要る項目だけへ絞る。完全レコードから作っても
	// 射影クエリの行から作っても同じ形になる。
	_projectPostAuthor(user) {
		if (!user) return null;
		return normalizeUserRow({
			id: user.id,
			auth_provider: user.auth_provider,
			external_id: user.external_id,
			name: user.name,
			scid: user.scid,
			handle: user.handle,
			handle_id: user.handle_id,
			icon_data: user.icon_data,
			bio: user.bio,
			header_image: user.header_image,
			verify: user.verify,
			admin: user.admin,
			settings: user.settings,
			reward_badges: user.reward_badges,
			block: user.block,
			shadow: user.shadow,
			created_at: user.created_at,
		});
	},

	_getAuthorCache() {
		if (!this._authorCache) {
			const cacheCfg = appConfig.cache || {};
			if (cacheCfg.userCacheEnabled !== false) {
				this._authorCache = new MemoryBoundedCache({
					maxSize: cacheCfg.userCacheMaxSize || 3000,
					ttlMs: cacheCfg.userCacheTtlMs || 300000,
					maxHeapMb: cacheCfg.memoryCacheMaxHeapMb || 0,
				});
			}
		}
		return this._authorCache;
	},

	_setCachedUser(user) {
		if (!user) return;
		const cache = this._getUserCache();
		if (cache) cache.set(user.id, user);
		const authorCache = this._getAuthorCache();
		if (authorCache) authorCache.set(user.id, this._projectPostAuthor(user));
	},

	_updateCachedUser(userId, patch) {
		const cache = this._getUserCache();
		const current = cache?.get(Number(userId));
		if (cache && current) {
			cache.set(Number(userId), { ...current, ...patch, id: Number(userId) });
		}
		const authorCache = this._getAuthorCache();
		const currentAuthor = authorCache?.get(Number(userId));
		if (authorCache && currentAuthor) {
			authorCache.set(Number(userId), this._projectPostAuthor({ ...currentAuthor, ...patch, id: Number(userId) }));
		}
	},

	_getUserCache() {
		if (!this._userCache) {
			const cacheCfg = appConfig.cache || {};
			if (cacheCfg.userCacheEnabled !== false) {
				this._userCache = new MemoryBoundedCache({
					maxSize: cacheCfg.userCacheMaxSize || 3000,
					ttlMs: cacheCfg.userCacheTtlMs || 300000,
					maxHeapMb: cacheCfg.memoryCacheMaxHeapMb || 0,
				});
			}
		}
		return this._userCache;
	},

	_getProfileStatsCache() {
		if (!this._profileStatsCache) {
			this._profileStatsCache = new MemoryBoundedCache({
				maxSize: 3000,
				ttlMs: 30000,
			});
		}
		return this._profileStatsCache;
	},

	_invalidateProfileStatsCache(userId) {
		if (this._profileStatsCache) {
			if (userId != null) {
				this._profileStatsCache.delete(Number(userId));
			} else {
				this._profileStatsCache.clear();
			}
		}
	},

	async getUserById(id, { fresh = false } = {}) {
		if (id == null) return null;
		const userId = Number(id);
		if (!isUserId(userId)) return null;

		const cache = this._getUserCache();
		const cached = fresh ? null : cache?.get(userId);
		if (cached) return cached;

		const { rows } = await this.pool.query(
			'SELECT * FROM users WHERE id = $1 LIMIT 1',
			[userId],
		);
		const user = normalizeUserRow(rows[0]);
		if (user) {
			this._setCachedUser(user);
		} else if (fresh) {
			cache?.delete(userId);
		}
		return user;
	},

	async getUsersByIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number)
			.filter((id) => isUserId(id)))];
		if (ids.length === 0) return [];

		const cache = this._getUserCache();
		const userMap = new Map();
		const missingIds = [];

		for (const id of ids) {
			const cached = cache?.get(id);
			if (cached) {
				userMap.set(id, cached);
			} else {
				missingIds.push(id);
			}
		}

		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const { rows } = await this.pool.query(
				'SELECT * FROM users WHERE id = ANY($1::int[])',
				[missingIds.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				const user = normalizeUserRow(row);
				if (user) {
					this._setCachedUser(user);
					userMap.set(user.id, user);
				}
			}
		}

		return ids.map((id) => userMap.get(id)).filter(Boolean);
	},

	// プレゼンス表示に要る項目だけを返す。キャッシュ済みの完全レコードは
	// そのまま使い、未キャッシュ分だけ id と settings 列を読む。
	// 部分レコードを完全レコード用キャッシュへは入れない。
	async getUsersPresenceByIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return [];
		const cache = this._getUserCache();
		const resultById = new Map();
		const missingIds = [];
		for (const id of ids) {
			const cached = cache?.get(id);
			if (cached) {
				const settings = cached.settings || {};
				resultById.set(id, {
					id,
					lock: Boolean(settings.lock),
					settings: {
						presence_status: settings.presence_status,
						presence_text: settings.presence_text,
					},
				});
			} else {
				missingIds.push(id);
			}
		}
		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const { rows } = await this.pool.query(
				'SELECT id, settings FROM users WHERE id = ANY($1::int[])',
				[missingIds.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				const settings = parseJsonSafe(row.settings, {});
				resultById.set(Number(row.id), {
					id: Number(row.id),
					lock: Boolean(settings.lock),
					settings: {
						presence_status: settings.presence_status,
						presence_text: settings.presence_text,
					},
				});
			}
		}
		return ids.map((id) => resultById.get(id)).filter(Boolean);
	},

	// ブロック判定に要る項目だけを返す。取得時点とキャッシュの扱いは
	// getUsersPresenceByIds と同じ。
	async getUsersBlockListsByIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return [];
		const cache = this._getUserCache();
		const resultById = new Map();
		const missingIds = [];
		for (const id of ids) {
			const cached = cache?.get(id);
			if (cached) {
				const imposter = cached.settings?.imposter || {};
				resultById.set(id, {
					id,
					block: [...(cached.block || [])],
					imposter_parent_id: Number(imposter.parent_id) || null,
					imposter_member_ids: (Array.isArray(imposter.members) ? imposter.members : [])
						.map((member) => Number(member?.user_id)).filter((memberId) => memberId > 0),
				});
			} else {
				missingIds.push(id);
			}
		}
		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const { rows } = await this.pool.query(
				`SELECT id, block,
				        settings -> 'imposter' ->> 'parent_id' AS imposter_parent_id,
				        settings -> 'imposter' -> 'members' AS imposter_members
				 FROM users WHERE id = ANY($1::int[])`,
				[missingIds.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				const id = Number(row.id);
				const members = parseJsonSafe(row.imposter_members, []);
				resultById.set(id, {
					id,
					block: normalizeBlockList(parseJsonSafe(row.block, []), id),
					imposter_parent_id: Number(row.imposter_parent_id) || null,
					imposter_member_ids: (Array.isArray(members) ? members : [])
						.map((member) => Number(member?.user_id)).filter((memberId) => memberId > 0),
				});
			}
		}
		return ids.map((id) => resultById.get(id)).filter(Boolean);
	},

	async getPostAuthorsByIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number)
			.filter((id) => isUserId(id)))];
		if (ids.length === 0) return [];

		// 著者表示に要る列だけを読む。完全レコード用キャッシュには
		// 部分レコードを入れず、射影専用キャッシュで保持する。
		const authorCache = this._getAuthorCache();
		const userCache = this._getUserCache();
		const authorById = new Map();
		const missingIds = [];
		for (const id of ids) {
			const cachedAuthor = authorCache?.get(id);
			if (cachedAuthor) {
				authorById.set(id, cachedAuthor);
				continue;
			}
			const cachedUser = userCache?.get(id);
			if (cachedUser) {
				const author = this._projectPostAuthor(cachedUser);
				authorCache?.set(id, author);
				authorById.set(id, author);
				continue;
			}
			missingIds.push(id);
		}
		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const { rows } = await this.pool.query(
				`SELECT id, auth_provider, external_id, name, scid, handle, handle_id,
				        icon_data, bio, header_image, verify, admin, settings, reward_badges, block, shadow, created_at
				 FROM users WHERE id = ANY($1::int[])`,
				[missingIds.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				const author = this._projectPostAuthor(row);
				if (author) {
					authorCache?.set(author.id, author);
					authorById.set(author.id, author);
				}
			}
		}
		return ids.map((id) => authorById.get(id)).filter(Boolean);
	},

	_invalidateUserCache(userId) {
		if (this._userCache) {
			if (userId != null) {
				this._userCache.delete(Number(userId));
			} else {
				this._userCache.clear();
			}
		}
		if (this._authorCache) {
			if (userId != null) {
				this._authorCache.delete(Number(userId));
			} else {
				this._authorCache.clear();
			}
		}
		if (this._affinityCache) {
			if (userId != null) {
				this._affinityCache.delete(Number(userId));
			} else {
				this._affinityCache.clear();
			}
		}
		if (this._followCache) {
			if (userId != null) {
				this._followCache.delete(Number(userId));
			} else {
				this._followCache.clear();
			}
		}
		this._invalidateProfileStatsCache(userId);
	},

	async createUser(userData) {
		const user = await this._insertUser(userData, this.pool);
		if (user) this._setCachedUser(user);
		this._invalidateImposterCache();
		return user;
	},

	async _insertUser(userData, client, inTransaction = false) {
		const provider = userData.auth_provider || 'local';
		if (provider === 'system') throw new Error('System accounts are reserved');
		const now = new Date().toISOString();

		const countResult = await client.query('SELECT COUNT(*)::bigint AS count FROM users WHERE id > 0');
		const count = Number(countResult.rows[0].count);
		const digits = Math.max(4, String(Math.max(count, 1)).length);

		for (let attempt = 0; attempt < 20; attempt += 1) {
			const id = crypto.randomInt(1, 10 ** digits);
			const { rows: retiredRows } = await client.query('SELECT 1 FROM retired_user_ids WHERE id = $1', [id]);
			if (retiredRows.length > 0) continue;
			const handle = formatNyaitterId(selectNyaitterId(id, provider, userData.external_id));

			const address = userData.nyaitter_address || null;
			if (inTransaction) await client.query('SAVEPOINT signup_user_id');
			try {
				const { rows } = await client.query(
					`INSERT INTO users (id, scid, name, handle, nyaitter_address, auth_provider, provider_domain, external_id, external_profile, uuid, settings, "block", bio, header_image, icon_data, created_at)
					 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12::jsonb, $13, $14, $15, $16) RETURNING *`,
					[
						id,
						userData.scid || null,
						userData.name || userData.scid || handle,
						handle,
						address,
						provider,
						userData.provider_domain || null,
						userData.external_id || null,
						userData.external_profile ? JSON.stringify(userData.external_profile) : null,
						userData.uuid || null,
						userData.settings ? JSON.stringify(userData.settings) : '{}',
						JSON.stringify(normalizeBlockList(userData.block, id)),
						userData.bio || userData.me || '',
						userData.header_image || null,
						userData.icon_data || null,
						now,
					],
				);
				if (inTransaction) {
					if (!rows[0]) throw new Error('Signup user was not created');
					await client.query('RELEASE SAVEPOINT signup_user_id');
				}
				return normalizeUserRow(rows[0]);
			} catch (error) {
				if (error.code !== '23505') throw error;
				if (inTransaction) {
					await client.query('ROLLBACK TO SAVEPOINT signup_user_id');
					await client.query('RELEASE SAVEPOINT signup_user_id');
				}
			}
		}
		throw new Error('Could not allocate a unique Nyaitter ID');
	},

	async searchUsers(query, limit = 20, offset = 0, { cursor = null, withNextCursor = false, excludeSearchExcluded = false } = {}) {
		const q = String(query || '').trim();
		if (!q) return withNextCursor ? { users: [], has_more: false, next_cursor: null } : [];
		const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
		const decodedCursor = typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null;
		const targetId = decodedCursor ? Number(decodedCursor.id) : null;
		const parsed = parseUserSearchQuery(q);
		let sql;
		let values;

		if (!parsed.advanced) {
			const digits = q.replace(/^#/, '').replace(/\D/g, '');
			const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
			sql = `SELECT * FROM users WHERE (name ILIKE $1 OR handle ILIKE $1 OR handle_id ILIKE $1 OR bio ILIKE $1`;
			values = [pattern];

			if (digits) {
				values.push(`%${digits}%`);
				sql += ` OR CAST(id AS TEXT) LIKE $${values.length}`;
			}
			sql += `)`;
			if (!allowsSystemUserSearch(parsed)) sql += ' AND id > 0';
			if (excludeSearchExcluded) sql += ` AND (shadow IS NULL OR shadow = false) AND (COALESCE("freeze", '') = '')`;

			if (targetId != null) {
				values.push(targetId);
				sql += ` AND id > $${values.length}`;
			}

			values.push(safeLimit + 1);
			const limitIdx = values.length;

			let offsetSql = '';
			if (targetId == null) {
				const safeOffset = Math.max(Number(offset) || 0, 0);
				if (safeOffset > 0) {
					values.push(safeOffset);
					offsetSql = ` OFFSET $${values.length}`;
				}
			}

			sql += ` ORDER BY id ASC LIMIT $${limitIdx}${offsetSql}`;
		} else {
			values = [];
			const clauses = buildUserSearchSql(parsed, { dialect: 'postgres', values });
			if (!allowsSystemUserSearch(parsed)) clauses.push('id > 0');
			if (excludeSearchExcluded) {
				clauses.push('(shadow IS NULL OR shadow = false)');
				clauses.push(`(COALESCE("freeze", '') = '')`);
			}
			let orderBy = 'id ASC';
			if (parsed.sort === 'newest' || parsed.sort === 'oldest') {
				const direction = parsed.sort === 'newest' ? 'DESC' : 'ASC';
				const comparison = parsed.sort === 'newest' ? '<' : '>';
				const dateExpr = `COALESCE(created_at, TIMESTAMPTZ '1970-01-01T00:00:00.000Z')`;
				if (targetId != null) {
					values.push(decodedCursor?.createdAt || new Date(0).toISOString());
					const dateIdx = values.length;
					values.push(targetId);
					const idIdx = values.length;
					clauses.push(`(${dateExpr} ${comparison} CAST($${dateIdx} AS TIMESTAMPTZ) OR (${dateExpr} = CAST($${dateIdx} AS TIMESTAMPTZ) AND id ${comparison} $${idIdx}))`);
				}
				orderBy = `${dateExpr} ${direction}, id ${direction}`;
			} else if (targetId != null) {
				values.push(targetId);
				clauses.push(`id > $${values.length}`);
			}

			values.push(safeLimit + 1);
			const limitIdx = values.length;

			let offsetSql = '';
			if (targetId == null) {
				const safeOffset = Math.max(Number(offset) || 0, 0);
				if (safeOffset > 0) {
					values.push(safeOffset);
					offsetSql = ` OFFSET $${values.length}`;
				}
			}

			const where = clauses.length > 0 ? clauses.map((clause) => `(${clause})`).join(' AND ') : 'TRUE';
			sql = `SELECT * FROM users WHERE ${where} ORDER BY ${orderBy} LIMIT $${limitIdx}${offsetSql}`;
		}

		const { rows } = await this.pool.query(sql, values);
		const users = rows.map(normalizeUserRow);
		const hasMore = users.length > safeLimit;
		const slice = users.slice(0, safeLimit);
		const lastUser = slice.length > 0 ? slice[slice.length - 1] : null;
		const nextCursor = hasMore && lastUser
			? encodePostCursor({ id: lastUser.id, created_at: lastUser.created_at || new Date(0).toISOString() })
			: null;

		if (withNextCursor) {
			return { users: slice, has_more: hasMore, next_cursor: nextCursor };
		}
		return slice;
	},

	async getUsersByFlag(flag) {
		if (!['admin', 'verify'].includes(flag)) return [];
		const { rows } = await this.pool.query(
			`SELECT * FROM users WHERE ${flag} = TRUE ORDER BY id ASC`,
		);
		return rows.map(normalizeUserRow);
	},

	_getImposterUsersCache() {
		if (!this._imposterUsersCache) {
			this._imposterUsersCache = new MemoryBoundedCache({ maxSize: 1, ttlMs: 60000 });
		}
		return this._imposterUsersCache;
	},

	_invalidateImposterCache() {
		this._imposterUsersCache?.clear();
	},

	async _getCachedImposterUsers() {
		const cache = this._getImposterUsersCache();
		const cached = cache.get('all');
		if (cached) return cached;
		const { rows } = await this.pool.query(
			`SELECT ${IMPOSTER_USER_COLUMNS} FROM users
			 WHERE (auth_provider = 'imposter' OR settings ? 'imposter')
			 ORDER BY id ASC`,
		);
		const users = rows.map(normalizeUserRow).filter(Boolean);
		cache.set('all', users);
		return users;
	},

	async getImpostersByParentId(parentId) {
		const id = Number(parentId);
		if (!Number.isSafeInteger(id) || id <= 0) return [];
		const users = await this._getCachedImposterUsers();
		return users
			.filter((user) => {
				const imposter = imposterSettingsOf(user);
				return Boolean(imposter) && imposter.parent_id != null && String(imposter.parent_id) === String(id);
			})
			.map((user) => ({ ...user }));
	},

	async getImpostersRelatedToUserIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return [];
		const wantedIds = new Set(ids);
		const wantedText = new Set(ids.map(String));
		const users = await this._getCachedImposterUsers();
		return users
			.filter((user) => {
				if (wantedIds.has(Number(user.id))) return true;
				const imposter = imposterSettingsOf(user);
				if (!imposter) return false;
				if (imposter.parent_id != null && wantedText.has(String(imposter.parent_id))) return true;
				const members = Array.isArray(imposter.members) ? imposter.members : [];
				return members.some((member) => member?.user_id != null && wantedText.has(String(member.user_id)));
			})
			.map((user) => ({ ...user }));
	},

	async getImposterUsers() {
		const users = await this._getCachedImposterUsers();
		return users.map((user) => ({ ...user }));
	},

	async getUserStatus(userId) {
		const { rows } = await this.pool.query(
			'SELECT shadow FROM users WHERE id = $1',
			[Number(userId)],
		);
		if (!rows[0]) return null;
		return { shadow: Boolean(rows[0].shadow) };
	},

	async setUserStatus(userId, status) {
		// shadow が指定されていない場合は現状を返すだけ（未指定を false と解釈して上書きしない）。
		if (!status || status.shadow === undefined) return this.getUserStatus(userId);
		const shadow = Boolean(status.shadow);
		const { rows } = await this.pool.query(
			'UPDATE users SET shadow = $2 WHERE id = $1 RETURNING shadow',
			[Number(userId), shadow],
		);
		if (!rows[0]) return null;
		this._updateCachedUser(userId, { shadow });
		this._invalidateImposterCache();
		return { shadow: Boolean(rows[0].shadow) };
	},

	async updateUserProfile(userId, profileData) {
		const fields = [];
		const values = [];
		let idx = 1;

		if (profileData.name !== undefined) {
			fields.push(`name = $${idx++}`);
			values.push(profileData.name);
		}
		if (profileData.bio !== undefined) {
			fields.push(`bio = $${idx++}`);
			values.push(profileData.bio);
		} else if (profileData.me !== undefined) {
			fields.push(`bio = $${idx++}`);
			values.push(profileData.me);
		}
		if (profileData.header_image !== undefined) {
			fields.push(`header_image = $${idx++}`);
			values.push(profileData.header_image);
		}
		if (profileData.icon_data !== undefined) {
			fields.push(`icon_data = $${idx++}`);
			values.push(profileData.icon_data);
		}
		if (profileData.handle_id !== undefined) {
			fields.push(`handle_id = $${idx++}`);
			values.push(profileData.handle_id);
		}
		if (profileData.settings !== undefined) {
			fields.push(`settings = $${idx++}::jsonb`);
			values.push(JSON.stringify(profileData.settings || {}));
		}
		if (profileData.block !== undefined) {
			fields.push(`"block" = $${idx++}::jsonb`);
			values.push(JSON.stringify(normalizeBlockList(profileData.block, userId)));
		}
		if (profileData.verify !== undefined) {
			fields.push(`verify = $${idx++}`);
			values.push(Boolean(profileData.verify));
		}
		if (profileData.freeze !== undefined) {
			fields.push(`"freeze" = $${idx++}`);
			values.push(profileData.freeze || null);
		}
		if (profileData.admin !== undefined) {
			fields.push(`admin = $${idx++}`);
			values.push(Boolean(profileData.admin));
		}
		if (profileData.shadow !== undefined) {
			fields.push(`shadow = $${idx++}`);
			values.push(Boolean(profileData.shadow));
		}
		if (fields.length === 0) return this.getUserById(userId);

		values.push(Number(userId));
		const { rows } = await this.pool.query(
			`UPDATE users SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
			values,
		);
		const user = normalizeUserRow(rows[0]);
		this._setCachedUser(user);
		this._invalidateImposterCache();
		return user;
	},

	async recordPostAgeEstimate(postId, userId, band) {
		const normalizedPostId = Number(postId);
		const normalizedUserId = Number(userId);
		if (!Number.isSafeInteger(normalizedPostId) || normalizedPostId <= 0) return null;
		if (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0) return null;
		if (!['under13', '13-15', '16-17', '18-24', '25-34', '35over'].includes(band)) return null;
		const { rows } = await this.pool.query(
			`INSERT INTO post_age_estimates (post_id, user_id, band)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (post_id) DO UPDATE SET user_id = EXCLUDED.user_id, band = EXCLUDED.band, created_at = now()
			 RETURNING *`,
			[normalizedPostId, normalizedUserId, band],
		);
		return rows[0] || null;
	},

	async getPostAgeBands(userId, limit = 50) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
		const { rows } = await this.pool.query(
			'SELECT band FROM post_age_estimates WHERE user_id = $1 ORDER BY created_at DESC, post_id DESC LIMIT $2',
			[Number(userId), safeLimit],
		);
		return rows.map((row) => row.band);
	},

	async updateUserAgeEstimate(userId, fields = {}) {
		const sets = [];
		const values = [];
		if (fields.ageEstimate !== undefined) {
			const estimate = fields.ageEstimate == null ? null : Number(fields.ageEstimate);
			if (estimate == null || (Number.isFinite(estimate) && estimate >= 0 && estimate <= 120)) {
				values.push(estimate);
				sets.push(`age_estimate = $${values.length}`);
			}
		}
		if (fields.ageSource !== undefined) {
			values.push(['post', 'ondevice', 'api'].includes(fields.ageSource) ? fields.ageSource : null);
			sets.push(`age_source = $${values.length}`);
		}
		if (fields.ageSamples !== undefined) {
			values.push(Math.max(0, Number(fields.ageSamples) || 0));
			sets.push(`age_samples = $${values.length}`);
		}
		if (fields.ageEstimatedAt !== undefined) {
			values.push(fields.ageEstimatedAt == null ? null : toIsoString(fields.ageEstimatedAt));
			sets.push(`age_estimated_at = $${values.length}`);
		}
		if (sets.length === 0) return this.getUserById(userId);
		values.push(Number(userId));
		const { rows } = await this.pool.query(
			`UPDATE users SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
			values,
		);
		const user = normalizeUserRow(rows[0]);
		this._setCachedUser(user);
		return user;
	},

	async beginAccountOperation(userId, operation) {
		assertOrdinaryUserId(userId);
		if (!['deleting'].includes(operation)) throw new Error('Invalid account operation');
		const { rows } = await this.pool.query(
			`UPDATE users
			 SET account_operation = $2
			 WHERE id = $1
			   AND auth_provider <> 'nyaitter'
			   AND account_operation IS NULL
			 RETURNING *`,
			[Number(userId), operation],
		);
		const user = normalizeUserRow(rows[0] || null);
		this._setCachedUser(user);
		this._invalidateImposterCache();
		return user;
	},

	async finishAccountOperation(userId, operation) {
		const { rows } = await this.pool.query(
			`UPDATE users SET account_operation = NULL
			 WHERE id = $1 AND account_operation = $2
			 RETURNING *`,
			[Number(userId), operation],
		);
		const user = normalizeUserRow(rows[0] || null);
		this._setCachedUser(user);
		this._invalidateImposterCache();
		return user;
	},

	async updateUserLastActiveAt(userId) {
		await this.pool.query(
			'UPDATE users SET last_active_at = NOW() WHERE id = $1',
			[Number(userId)],
		);
		this._invalidateUserCache(userId);
		return true;
	},

	async findIdleAccountCandidates({ inactiveBefore, noEngagementBefore, batchSize = 20 } = {}) {
		const { rows } = await this.pool.query(
			`SELECT u.id,
					COALESCE(u.last_active_at, write_activity.last_activity_at) AS last_activity_at
			 FROM users u
			 LEFT JOIN LATERAL (
				 SELECT MAX(t) AS last_activity_at FROM (
					 SELECT MAX(created_at) AS t FROM posts WHERE user_id = u.id
					 UNION ALL SELECT MAX(created_at) FROM likes WHERE user_id = u.id
					 UNION ALL SELECT MAX(created_at) FROM stars WHERE user_id = u.id
					 UNION ALL SELECT MAX(created_at) FROM reposts WHERE user_id = u.id
					 UNION ALL SELECT MAX(sent_at) FROM dm_messages WHERE sender_id = u.id
					 UNION ALL SELECT MAX(created_at) FROM sessions WHERE user_id = u.id
				 ) s
			 ) write_activity ON true
			 WHERE u.id > 0 AND NOT COALESCE(u.admin, false)
				 AND COALESCE(u."freeze", '') = ''
				 AND u.account_operation IS NULL
				 AND u.auth_provider <> 'nyaitter'
				 AND COALESCE(u.last_active_at, write_activity.last_activity_at) < $1
				 AND NOT EXISTS (
					 SELECT 1 FROM likes l JOIN posts p ON p.id = l.post_id
					 WHERE p.user_id = u.id AND l.created_at >= $2
				 )
				 AND NOT EXISTS (
					 SELECT 1 FROM stars s JOIN posts p ON p.id = s.post_id
					 WHERE p.user_id = u.id AND s.created_at >= $2
				 )
				 AND NOT EXISTS (
					 SELECT 1 FROM reposts r JOIN posts p ON p.id = r.post_id
					 WHERE p.user_id = u.id AND r.created_at >= $2
				 )
				 AND NOT EXISTS (
					 SELECT 1 FROM posts r
					 WHERE r.reply_to IN (SELECT id FROM posts WHERE user_id = u.id)
						 AND r.created_at >= $2
				 )
			 ORDER BY COALESCE(u.last_active_at, write_activity.last_activity_at) ASC
			 LIMIT $3`,
			[inactiveBefore, noEngagementBefore, batchSize],
		);
		return rows.map((row) => ({ id: Number(row.id), lastActivityAt: toIsoString(row.last_activity_at) }));
	},

	async deleteAccount(userId) {
		assertOrdinaryUserId(userId);
		this._invalidateUserCache(userId);
		this._invalidateImposterCache();
		return this._withTransaction(async (client) => {
			const { rows: userRows } = await client.query(
				`SELECT id FROM users WHERE id = $1 AND account_operation = 'deleting' FOR UPDATE`,
				[Number(userId)],
			);
			if (!userRows[0]) return false;

			await trackRemoval(client);
			await client.query('DELETE FROM post_age_estimates WHERE user_id = $1 OR post_id IN (SELECT id FROM posts WHERE user_id = $1)', [userId]);
			const { rows: postRows } = await client.query('SELECT id, reply_to, repost_to FROM posts WHERE user_id = $1', [userId]);
			const postIds = postRows.map((row) => Number(row.id));
			if (postIds.length > 0) {
				// Decrement reply/repost counters on parents of posts created by this user
				await client.query(
					`UPDATE posts p SET reply_count = GREATEST(0, p.reply_count - c.n)
					 FROM (SELECT reply_to AS parent_id, COUNT(*)::int AS n FROM posts
					       WHERE user_id = $1 AND reply_to IS NOT NULL GROUP BY reply_to) c
					 WHERE p.id = c.parent_id`,
					[userId],
				);
				await client.query(
					`UPDATE posts p SET repost_count = GREATEST(0, p.repost_count - c.n)
					 FROM (SELECT repost_to AS parent_id, COUNT(*)::int AS n FROM posts
					       WHERE user_id = $1 AND repost_to IS NOT NULL GROUP BY repost_to) c
					 WHERE p.id = c.parent_id`,
					[userId],
				);
				await client.query('UPDATE posts SET repost_to = NULL WHERE repost_to = ANY($1::int[])', [postIds]);
				// 本人のポストへの他人のいいねはポストごと消えるため、
				// 付けた人のいいね総数から先に差し引く。本人の分は行ごと消える。
				await this._decrementLikeTotalsForPosts(client, postIds, Number(userId));
			}

			// Decrement like counters for posts liked by this user
			const { rows: userLikes } = await client.query('SELECT post_id FROM likes WHERE user_id = $1', [userId]);
			const likedPostIds = userLikes.map((r) => Number(r.post_id)).filter((id) => !postIds.includes(id));
			if (likedPostIds.length > 0) {
				await client.query('UPDATE posts SET like_count = GREATEST(0, like_count - 1) WHERE id = ANY($1::int[])', [likedPostIds]);
			}

			// Decrement star counters for posts starred by this user
			const { rows: userStars } = await client.query('SELECT post_id FROM stars WHERE user_id = $1', [userId]);
			const starredPostIds = userStars.map((r) => Number(r.post_id)).filter((id) => !postIds.includes(id));
			if (starredPostIds.length > 0) {
				await client.query('UPDATE posts SET star_count = GREATEST(0, star_count - 1) WHERE id = ANY($1::int[])', [starredPostIds]);
			}

			const { rows: channelRows } = await client.query(
				`SELECT id, participants FROM dm_channels WHERE participants @> ARRAY[$1]::int[] FOR UPDATE`,
				[userId],
			);
			for (const channel of channelRows) {
				const participants = (channel.participants || []).map(Number).filter((id) => id !== Number(userId));
				if (participants.length < 2) await client.query('DELETE FROM dm_channels WHERE id = $1', [channel.id]);
				else await client.query('UPDATE dm_channels SET participants = $2::int[] WHERE id = $1', [channel.id, participants]);
			}

			const { rows: groupRows } = await client.query(
`SELECT id, host_id, member, post, unread
					 FROM group_dms
					 WHERE host_id = $1 OR member @> ARRAY[$1]::int[]
					 FOR UPDATE`,
				[userId],
			);
			const gdmTableReady = await this._groupDmMessagesTableReady(client);
			for (const group of groupRows) {
				const members = (group.member || []).map(Number).filter((id) => id !== Number(userId));
				if (members.length === 0) {
					await client.query('DELETE FROM group_dms WHERE id = $1', [group.id]);
					continue;
				}
				// テーブルが正の環境では履歴をテーブルから読む。post 列は全置換の
				// 機会に合わせて更新し、集約カラムも実件数に揃える。
				let rawPost;
				if (gdmTableReady) {
					const { rows: bodyRows } = await client.query(
						'SELECT body FROM group_dm_messages WHERE dm_id = $1 ORDER BY seq',
						[group.id],
					);
					rawPost = bodyRows.map((row) => row.body);
				} else {
					rawPost = Array.isArray(group.post) ? group.post : parseJsonSafe(group.post, []);
				}
				const messages = rawPost.filter((message) => Number(message?.userid) !== Number(userId));
				const unread = { ...(typeof group.unread === 'object' && group.unread !== null ? group.unread : parseJsonSafe(group.unread, {})) };
				if (Array.isArray(unread._accepted)) unread._accepted = unread._accepted.filter((id) => Number(id) !== Number(userId));
				delete unread[String(userId)];
				const hostId = Number(group.host_id) === Number(userId) ? members[0] : Number(group.host_id);
				if (gdmTableReady) {
					await client.query(
						`UPDATE group_dms
						 SET host_id = $2, member = $3::int[], post = $4::jsonb, unread = $5::jsonb,
						     message_count = $6, latest_message = $7::jsonb
						 WHERE id = $1`,
						[group.id, hostId, members, JSON.stringify(messages), JSON.stringify(unread),
							messages.length, messages.length > 0 ? JSON.stringify(messages[messages.length - 1]) : null],
					);
				} else {
					await client.query(
						`UPDATE group_dms
						 SET host_id = $2, member = $3::int[], post = $4::jsonb, unread = $5::jsonb
						 WHERE id = $1`,
						[group.id, hostId, members, JSON.stringify(messages), JSON.stringify(unread)],
					);
				}
				await this._syncGroupDmMessages(client, group.id, messages);
			}

			const { rows: blockedUsers } = await client.query(
				'SELECT id, "block" FROM users WHERE "block" @> $1::jsonb',
				[JSON.stringify([Number(userId)])],
			);
			for (const bu of blockedUsers) {
				const rawBlock = Array.isArray(bu.block) ? bu.block : parseJsonSafe(bu.block, []);
				const block = normalizeBlockList(rawBlock.filter((id) => Number(id) !== Number(userId)), bu.id);
				await client.query('UPDATE users SET "block" = $2::jsonb WHERE id = $1', [bu.id, JSON.stringify(block)]);
				this._updateCachedUser(bu.id, { block });
			}

			await client.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM bot_tokens WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM trusted_login_ips WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM login_approvals WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM account_recovery_requests WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM blocked_login_ips WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM push_subscriptions WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM dm_e2e_session_state WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM moderation_reports WHERE reporter_user_id = $1', [userId]);
			await client.query('DELETE FROM logs WHERE nyaitter_id = $1', [Number(userId)]);
			const result = await client.query('DELETE FROM users WHERE id = $1', [userId]);
			if (result.rowCount > 0) {
				await client.query('INSERT INTO retired_user_ids (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [userId]);
			}
			return result.rowCount > 0;
		});
	},

	async getAccountAttachmentKeys(userId) {
		const { rows } = await this.pool.query(
			'SELECT attachments FROM posts WHERE user_id = $1',
			[Number(userId)],
		);
		const keys = new Set();
		for (const row of rows) {
			const attachments = Array.isArray(row.attachments) ? row.attachments : parseJsonSafe(row.attachments, []);
			for (const attachment of attachments) {
				const key = attachment?.key || attachment?.id;
				if (typeof key === 'string' && key.startsWith(`attachments/${Number(userId)}/`)) keys.add(key);
			}
		}
		return [...keys];
	},

	async auditAndHealUserCounters(userId) {
		const id = Number(userId);
		if (!Number.isSafeInteger(id) || id <= 0) return null;

		const { rows } = await this.pool.query(
			`SELECT
				(SELECT COUNT(*)::bigint FROM follows WHERE following_id = $1) AS follower_count,
				(SELECT COUNT(*)::bigint FROM follows WHERE follower_id = $1) AS following_count,
				(SELECT COUNT(*)::bigint FROM posts WHERE user_id = $1 AND repost_to IS NULL) AS post_count`,
			[id],
		);

		return {
			userId: id,
			followerCount: Number(rows[0]?.follower_count || 0),
			followingCount: Number(rows[0]?.following_count || 0),
			postCount: Number(rows[0]?.post_count || 0),
		};
	},

	async getPublicProfileStats(userId) {
		const targetUserId = Number(userId);
		if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
			return {
				followingCount: 0, followerCount: 0, postCount: 0, mediaCount: 0, pinnedPostId: null,
				following_count: 0, follower_count: 0, post_count: 0, media_count: 0, pinned_post_id: null,
			};
		}

		const cache = this._getProfileStatsCache();
		const cached = cache?.get(targetUserId);
		if (cached) return cached;

		const { rows } = await this.pool.query(
			`SELECT
				(SELECT COUNT(*)::int FROM follows WHERE follower_id = $1) AS following_count,
				(SELECT COUNT(*)::int FROM follows WHERE following_id = $1) AS follower_count,
				(SELECT COUNT(*)::int FROM posts WHERE user_id = $1 AND group_id IS NULL AND scheduled_at IS NULL
				 AND COALESCE(post_options->>'visibility', 'public') = 'public' AND COALESCE(jsonb_array_length(post_options->'visibilityTargets'), 0) = 0) AS post_count,
				(WITH media_ids AS MATERIALIZED (
					SELECT id FROM posts WHERE user_id = $1 AND scheduled_at IS NULL AND (search_flags & 1) <> 0
					 AND COALESCE(post_options->>'visibility', 'public') = 'public' AND COALESCE(jsonb_array_length(post_options->'visibilityTargets'), 0) = 0
				 )
				 SELECT COUNT(*)::int FROM media_ids m
				 JOIN posts p ON p.id = m.id
					WHERE p.group_id IS NULL
						AND p.attachments IS NOT NULL
						AND jsonb_typeof(p.attachments) = 'array'
						AND EXISTS (
							SELECT 1 FROM jsonb_array_elements(p.attachments) AS attachment(file)
							WHERE COALESCE(attachment.file->>'type', 'file') IN ('image', 'video')
						)) AS media_count,
				(SELECT post_id FROM pinned_posts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1) AS pinned_post_id,
				COALESCE((
					SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', g.id, 'name', g.name, 'icon_data', g.icon_data, 'badge_summary', NULLIF(g.badge_summary, ''))))
					FROM (
						SELECT g.id, g.name, g.icon_data, g.description AS badge_summary
						FROM group_memberships gm
						JOIN groups g ON g.id = gm.group_id
						WHERE gm.user_id = $1 AND gm.status = 'active'
						  AND g.deleted_at IS NULL AND g.icon_data IS NOT NULL AND g.icon_data <> ''
						  AND g.visibility IN ('open', 'open_invite')
						ORDER BY gm.joined_at DESC NULLS LAST, g.created_at DESC
					) g
				), '[]'::jsonb) AS group_badges`,
			[targetUserId],
		);
		const row = rows[0] || {};
		const groupBadges = Array.isArray(row.group_badges)
			? row.group_badges
			: (typeof row.group_badges === 'string' ? JSON.parse(row.group_badges || '[]') : []);
		const stats = {
			followingCount: Math.max(0, Number(row.following_count) || 0),
			followerCount: Math.max(0, Number(row.follower_count) || 0),
			postCount: Math.max(0, Number(row.post_count) || 0),
			mediaCount: Math.max(0, Number(row.media_count) || 0),
			pinnedPostId: row.pinned_post_id != null ? Number(row.pinned_post_id) : null,
			following_count: Math.max(0, Number(row.following_count) || 0),
			follower_count: Math.max(0, Number(row.follower_count) || 0),
			post_count: Math.max(0, Number(row.post_count) || 0),
			media_count: Math.max(0, Number(row.media_count) || 0),
			pinned_post_id: row.pinned_post_id != null ? Number(row.pinned_post_id) : null,
			groupBadges,
			group_badges: groupBadges,
		};
		cache?.set(targetUserId, stats);
		return stats;
	},

	async getUserAccountState(userId) {
		const { rows } = await this.pool.query(
			`SELECT
				COALESCE((
					SELECT array_agg(following_id ORDER BY created_at DESC, following_id ASC)
					FROM (
						SELECT following_id, created_at
						FROM follows
						WHERE follower_id = $1
						ORDER BY created_at DESC, following_id ASC
					) recent_follows
				), ARRAY[]::INTEGER[]) AS follow_ids,
				COALESCE((
					SELECT array_agg(post_id ORDER BY created_at DESC)
					FROM (
						SELECT post_id, created_at
						FROM likes
						WHERE user_id = $1
						ORDER BY created_at DESC
					) recent_likes
				), ARRAY[]::INTEGER[]) AS like_ids,
				COALESCE((
					SELECT array_agg(post_id ORDER BY created_at DESC)
					FROM (
						SELECT post_id, created_at
						FROM stars
						WHERE user_id = $1
						ORDER BY created_at DESC
					) recent_stars
				), ARRAY[]::INTEGER[]) AS star_ids,
				(
					SELECT post_id FROM pinned_posts WHERE user_id = $1
					ORDER BY created_at DESC LIMIT 1
				) AS pinned_post_id`,
			[Number(userId)],
		);
		const normalizeIds = (values) => (Array.isArray(values) ? values : [])
			.map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0);
		const state = rows[0] || {};
		const result = {
			follow: normalizeIds(state.follow_ids),
			like: normalizeIds(state.like_ids),
			star: normalizeIds(state.star_ids),
			pin: state.pinned_post_id != null && Number.isSafeInteger(Number(state.pinned_post_id))
				? Number(state.pinned_post_id)
				: null,
		};
		return result;
	},

	async getUserBootstrapData(userId, notificationLimit = 200) {
		const normalizedLimit = Math.min(Math.max(Number(notificationLimit) || 200, 1), 200);
		const targetId = Number(userId);
		// 各部は互いに独立しているため並行に引く。1つのクエリに束ねて
		// JSON へ集約する形は、通知の著者まで含めた全行の変換が直列に
		// 効いてしまう。返す形と並びは従来と同じにする。
		const [accountState, notificationRows, unreadCount, badgeRows] = await Promise.all([
			this.getUserAccountState(targetId),
			this.pool.query(
				`SELECT * FROM notifications
				 WHERE user_id = $1
				 ORDER BY created_at DESC, id DESC
				 LIMIT $2`,
				[targetId, normalizedLimit],
			).then((result) => result.rows),
			this.pool.query(
				'SELECT COUNT(*)::int AS count FROM notifications WHERE user_id = $1 AND read = false',
				[targetId],
			).then((result) => Math.max(0, Number(result.rows[0]?.count) || 0)),
			this.pool.query(
				`SELECT g.id, g.name, g.icon_data, g.description AS badge_summary
				 FROM group_memberships gm
				 JOIN groups g ON g.id = gm.group_id
				 WHERE gm.user_id = $1 AND gm.status = 'active'
				   AND g.deleted_at IS NULL AND g.icon_data IS NOT NULL AND g.icon_data <> ''
				   AND g.visibility IN ('open', 'open_invite')
				 ORDER BY gm.joined_at DESC NULLS LAST, g.created_at DESC`,
				[targetId],
			).then((result) => result.rows),
		]);
		const fromUserIds = [...new Set(notificationRows
			.map((row) => Number(row.from_user_id))
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		const targetPostIds = [...new Set(notificationRows
			.map((row) => Number(row.post_id))
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		const [notificationUsers, notificationPostRows] = await Promise.all([
			this.getUsersByIds(fromUserIds),
			targetPostIds.length > 0
				? this.pool.query(
					'SELECT id, content FROM posts WHERE id = ANY($1::int[])',
					[targetPostIds],
				).then((result) => result.rows)
				: Promise.resolve([]),
		]);
		const postById = new Map(notificationPostRows.map((row) => [Number(row.id), row]));
		return {
			follow: accountState.follow,
			like: accountState.like,
			star: accountState.star,
			pin: accountState.pin,
			unreadCount,
			group_badges: badgeRows.map((gb) => ({
				id: String(gb.id),
				name: String(gb.name || ''),
				icon_data: gb.icon_data,
				...(gb.badge_summary ? { badge_summary: gb.badge_summary } : {}),
			})),
			notifications: notificationRows.map((r) => ({
				id: Number(r.id),
				userId: Number(r.user_id),
				user_id: Number(r.user_id),
				type: r.type,
				fromUserId: r.from_user_id != null ? Number(r.from_user_id) : null,
				from_user_id: r.from_user_id != null ? Number(r.from_user_id) : null,
				postId: r.post_id != null ? Number(r.post_id) : null,
				post_id: r.post_id != null ? Number(r.post_id) : null,
				target: parseJsonSafe(r.target, null),
				actors: normalizeNotificationActors(r.actors),
				actorCount: r.actor_count != null ? Number(r.actor_count) : null,
				actor_count: r.actor_count != null ? Number(r.actor_count) : null,
				message: r.message || null,
				read: Boolean(r.read),
				clicked: Boolean(r.clicked),
				createdAt: toIsoString(r.created_at),
				created_at: toIsoString(r.created_at),
			})),
			notificationUsers,
			notificationPosts: targetPostIds
				.map((id) => postById.get(id))
				.filter(Boolean),
		};
	},
};

module.exports = { methods };
