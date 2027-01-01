'use strict';

const { formatFollowPage, decodeFollowSearchCursor } = require('../../followPage');
const { normalizeBlockList } = require('../../../../utils/blockList');
const { decodePostCursor } = require('../../../../utils/postCursor');
const { parseJsonSafe } = require('./rowUtils');
const { normalizeUserRow } = require('./userRows');

const methods = {
	// 対象ユーザーをブロックしているユーザーの ID 一覧。
	async getBlockerUserIds(userId) {
		const uid = Number(userId);
		if (!Number.isInteger(uid) || uid < 0) return [];
		const { rows } = await this.pool.query(
			'SELECT id FROM users WHERE "block" @> $1::jsonb OR "block" @> $2::jsonb',
			[JSON.stringify([uid]), JSON.stringify([String(uid)])],
		);
		return rows.map((row) => Number(row.id));
	},

	async toggleFollow(followerId, followingId) {
		const u1 = Number(followerId);
		const u2 = Number(followingId);
		if (u1 === u2) {
			throw Object.assign(new Error('Cannot follow yourself'), { statusCode: 400 });
		}

		const now = new Date().toISOString();
		const result = await this._withTransaction(async (client) => {
			const delResult = await client.query(
				'DELETE FROM follows WHERE follower_id = $1 AND following_id = $2 RETURNING 1',
				[u1, u2],
			);
			if (delResult.rowCount > 0) {
				return { following: false };
			}
			const inserted = await client.query(
				`INSERT INTO follows (follower_id, following_id, created_at)
				 SELECT $1, $2, $3
				 WHERE EXISTS (SELECT 1 FROM users WHERE id = $1)
				   AND EXISTS (SELECT 1 FROM users WHERE id = $2)
				 ON CONFLICT DO NOTHING
				 RETURNING 1`,
				[u1, u2, now],
			);
			if (inserted.rowCount === 0) {
				const existing = await client.query(
					'SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2',
					[u1, u2],
				);
				if (existing.rowCount === 0) {
					throw Object.assign(new Error('User not found'), { statusCode: 404 });
				}
			}
			return { following: true };
		});
		// The cache is an ordered supplemental window, not a complete follow set.
		// A mutation can change that window or any of the cached relationship rows.
		this._followCache?.delete(u1);
		this._channelRowsCache?.delete(u1);
		this._extendedFollowCache?.delete(u1);
		this._invalidateProfileStatsCache(u1);
		this._invalidateProfileStatsCache(u2);
		return result;
	},

	async toggleBlock(userId, targetUserId) {
		const u1 = Number(userId);
		const u2 = Number(targetUserId);
		if (!Number.isInteger(u1) || !Number.isInteger(u2) || u1 <= 0 || u2 <= 0) {
			throw Object.assign(new Error('Invalid user ID'), { statusCode: 400 });
		}
		if (u1 === u2) {
			throw Object.assign(new Error('Cannot block yourself'), { statusCode: 400 });
		}

		const result = await this._withTransaction(async (client) => {
			const userRes = await client.query('SELECT id, "block" FROM users WHERE id = $1 FOR UPDATE', [u1]);
			if (userRes.rows.length === 0) {
				throw Object.assign(new Error('User not found'), { statusCode: 400 });
			}
			const rawBlock = parseJsonSafe(userRes.rows[0].block, []);
			const currentBlock = normalizeBlockList(rawBlock, u1);
			const isBlocked = currentBlock.includes(u2);
			const newBlock = isBlocked
				? currentBlock.filter((id) => id !== u2)
				: [...currentBlock, u2];
			const normalized = normalizeBlockList(newBlock, u1);
			await client.query('UPDATE users SET "block" = $2::jsonb WHERE id = $1', [u1, JSON.stringify(normalized)]);

			if (!isBlocked) {
				await client.query(
					'DELETE FROM follows WHERE (follower_id = $1 AND following_id = $2) OR (follower_id = $2 AND following_id = $1)',
					[u1, u2],
				);
				this._followCache?.delete(u1);
				this._followCache?.delete(u2);
				this._channelRowsCache?.delete(u1);
				this._channelRowsCache?.delete(u2);
				this._extendedFollowCache?.delete(u1);
				this._extendedFollowCache?.delete(u2);
			}

			this._updateCachedUser(u1, { block: normalized });
			this._invalidateImposterCache();

			return {
				blocked: !isBlocked,
				block: normalized,
			};
		});
		this._invalidateProfileStatsCache(u1);
		this._invalidateProfileStatsCache(u2);
		return result;
	},

	async toggleMute(userId, targetUserId) {
		const u1 = Number(userId);
		const u2 = Number(targetUserId);
		if (!Number.isInteger(u1) || !Number.isInteger(u2) || u1 <= 0 || u2 <= 0) {
			throw Object.assign(new Error('Invalid user ID'), { statusCode: 400 });
		}
		if (u1 === u2) {
			throw Object.assign(new Error('Cannot mute yourself'), { statusCode: 400 });
		}
		return this._withTransaction(async (client) => {
			const userRes = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [u1]);
			if (userRes.rows.length === 0) {
				throw Object.assign(new Error('User not found'), { statusCode: 400 });
			}
			const deleted = await client.query(
				'DELETE FROM user_mutes WHERE user_id = $1 AND muted_user_id = $2',
				[u1, u2],
			);
			const muted = deleted.rowCount === 0;
			if (muted) {
				await client.query(
					'INSERT INTO user_mutes (user_id, muted_user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
					[u1, u2],
				);
			}
			const { rows } = await client.query(
				'SELECT muted_user_id FROM user_mutes WHERE user_id = $1 ORDER BY muted_user_id',
				[u1],
			);
			this._muteCache?.delete(u1);
			return {
				muted,
				mute: rows.map((row) => Number(row.muted_user_id)),
			};
		});
	},

	async getMuteIds(userId) {
		const { rows } = await this.pool.query(
			'SELECT muted_user_id FROM user_mutes WHERE user_id = $1 ORDER BY muted_user_id',
			[Number(userId)],
		);
		return rows.map((row) => Number(row.muted_user_id));
	},

	async findMutedTargetIds(userId, targetIds) {
		const ids = [...new Set((targetIds || []).map(Number).filter(Number.isInteger))];
		if (ids.length === 0) return [];
		const { rows } = await this.pool.query(
			'SELECT muted_user_id FROM user_mutes WHERE user_id = $1 AND muted_user_id = ANY($2::int[])',
			[Number(userId), ids],
		);
		return rows.map((row) => Number(row.muted_user_id));
	},

	async findMuterIds(targetId, candidateIds) {
		const ids = [...new Set((candidateIds || []).map(Number).filter(Number.isInteger))];
		if (ids.length === 0) return [];
		const { rows } = await this.pool.query(
			'SELECT user_id FROM user_mutes WHERE muted_user_id = $1 AND user_id = ANY($2::int[])',
			[Number(targetId), ids],
		);
		return rows.map((row) => Number(row.user_id));
	},

	async isFollowing(followerId, followingId) {
		const { rows } = await this.pool.query(
			'SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2 LIMIT 1',
			[Number(followerId), Number(followingId)],
		);
		return rows.length > 0;
	},

	async _getFollowPage(section, userId, limit, offset, { cursor, withNextCursor, terms = [] }) {
		const size = Math.min(Math.max(Number(limit) || 100, 1), 500);
		const filtered = terms.length > 0;
		const decoded = filtered ? decodeFollowSearchCursor(cursor) : decodePostCursor(cursor);
		const incoming = section === 'followers';
		const mutual = section === 'friends';
		const owner = incoming ? 'f.following_id' : 'f.follower_id';
		const peer = incoming ? 'f.follower_id' : 'f.following_id';
		const time = mutual ? 'GREATEST(f.created_at, r.created_at)' : 'f.created_at';
		const reverseJoin = mutual
			? 'JOIN follows r ON r.follower_id = f.following_id AND r.following_id = f.follower_id'
			: '';
		const afterCursor = decoded && filtered && decoded.createdAt === null
			? `AND ($2::timestamptz IS NULL AND ((${time} IS NULL AND ${peer} < $3) OR ${time} IS NOT NULL))`
			: decoded ? `AND (${time} < $2 OR (${time} = $2 AND ${peer} < $3))`
			: '';
		const params = decoded
			? [Number(userId), decoded.createdAt, decoded.id, size + 1]
			: [Number(userId), size + 1, Math.max(Number(offset) || 0, 0)];
		// Only inspect cards belonging to this owner's indexed relationship edges.
		// OFFSET 0 keeps the correlated lookup keyed by PK even for absent/common terms.
		let cardJoin = '', cardFilter = '';
		if (filtered) {
			params.push(terms);
			cardJoin = `JOIN LATERAL (
				SELECT p.name, p.handle_id, p.bio,
					CASE WHEN p.auth_provider = 'nyaitter' AND p.external_id IS NOT NULL AND strpos(p.external_id, ':') = 0
						THEN CASE WHEN btrim(p.external_id) ~ '^[+]?[0-9]+([.]0*)?$'
								THEN COALESCE(NULLIF(ltrim(split_part(btrim(p.external_id), '.', 1), '+0'), ''), '0')
								WHEN btrim(p.external_id) = '' THEN '0' END
						ELSE p.id::text END AS tag
				FROM users p WHERE p.id = ${peer} OFFSET 0
			) card ON true`;
			const displayId = `concat(CASE WHEN card.handle_id <> '' THEN '@' || card.handle_id END,
				'#', lpad(card.tag, GREATEST(4, length(card.tag)), '0'))`;
			cardFilter = `AND (length(card.tag) < 16 OR (length(card.tag) = 16 AND card.tag COLLATE "C" <= '9007199254740991'))
				AND NOT EXISTS (SELECT 1 FROM unnest($${params.length}::text[]) AS needle(term)
				WHERE strpos(lower(normalize(concat_ws(' ', card.name, card.handle_id, ${displayId}, card.bio), NFKC)), needle.term) = 0)`;
		}
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT ${peer} AS user_id, ${time} AS follow_created_at
				FROM follows f ${reverseJoin} ${cardJoin}
				WHERE ${owner} = $1 ${afterCursor} ${cardFilter}
				ORDER BY follow_created_at DESC, ${peer} DESC
				${decoded ? 'LIMIT $4' : 'LIMIT $2 OFFSET $3'}
			)
			SELECT u.*, t.follow_created_at
				${filtered ? `, to_char(t.follow_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS follow_cursor_time` : ''}
			FROM top_ids t
			JOIN users u ON u.id = t.user_id
			ORDER BY t.follow_created_at DESC, t.user_id DESC`,
			params,
		);
		return formatFollowPage(rows, size, withNextCursor, normalizeUserRow, filtered);
	},

	async getFollowIds(userId) {
		const { rows } = await this.pool.query(
			`SELECT following_id FROM follows
			 WHERE follower_id = $1
			 ORDER BY created_at DESC, following_id ASC`,
			[Number(userId)],
		);
		return rows.map((row) => Number(row.following_id));
	},

	async getFollowRelationshipSnapshot(userId, candidateUserIds) {
		const normalizedUserId = Number(userId);
		const ids = [...new Set((candidateUserIds || [])
			.map(Number)
			.filter((id) => Number.isInteger(id) && id !== normalizedUserId))];
		if (!Number.isSafeInteger(normalizedUserId) || ids.length === 0) {
			return { followingIds: [], followerIds: [] };
		}
		const followingIds = [];
		const followerIds = [];
		// 候補は呼び出し側が渡した ID のみで、絞り込みは DB 側で行う。
		// 1クエリの対象は500件までに区切り、候補全体を処理する。
		for (let offset = 0; offset < ids.length; offset += 500) {
			const { rows } = await this.pool.query(
				`SELECT following_id AS user_id, 'following' AS direction
				 FROM follows
				 WHERE follower_id = $1 AND following_id = ANY($2::int[])
				 UNION ALL
				 SELECT follower_id AS user_id, 'follower' AS direction
				 FROM follows
				 WHERE following_id = $1 AND follower_id = ANY($2::int[])`,
				[normalizedUserId, ids.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				if (row.direction === 'following') followingIds.push(Number(row.user_id));
				if (row.direction === 'follower') followerIds.push(Number(row.user_id));
			}
		}
		return { followingIds, followerIds };
	},

	// 候補投稿者に対するフォロー関係とミュートを1クエリで返す。
	async getViewerRelationshipSnapshot(userId, candidateUserIds) {
		const normalizedUserId = Number(userId);
		const ids = [...new Set((candidateUserIds || [])
			.map(Number)
			.filter((id) => Number.isInteger(id) && id !== normalizedUserId))];
		if (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0 || ids.length === 0) {
			return { followingIds: [], followerIds: [], mutedIds: [] };
		}
		const followingIds = [];
		const followerIds = [];
		const mutedIds = [];
		for (let offset = 0; offset < ids.length; offset += 500) {
			const { rows } = await this.pool.query(
				`SELECT following_id AS user_id, 'following' AS direction
				 FROM follows
				 WHERE follower_id = $1 AND following_id = ANY($2::int[])
				 UNION ALL
				 SELECT follower_id AS user_id, 'follower' AS direction
				 FROM follows
				 WHERE following_id = $1 AND follower_id = ANY($2::int[])
				 UNION ALL
				 SELECT muted_user_id AS user_id, 'muted' AS direction
				 FROM user_mutes
				 WHERE user_id = $1 AND muted_user_id = ANY($2::int[])`,
				[normalizedUserId, ids.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				if (row.direction === 'following') followingIds.push(Number(row.user_id));
				if (row.direction === 'follower') followerIds.push(Number(row.user_id));
				if (row.direction === 'muted') mutedIds.push(Number(row.user_id));
			}
		}
		return { followingIds, followerIds, mutedIds };
	},

	async getFollowingCount(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM follows WHERE follower_id = $1',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	},

	async getFollowerCount(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM follows WHERE following_id = $1',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	},

	async getCommonFollowIds(userId, otherUserId) {
		const { rows } = await this.pool.query(
			`SELECT f1.following_id FROM follows f1
				JOIN follows f2 ON f2.following_id = f1.following_id AND f2.follower_id = $2
				WHERE f1.follower_id = $1`,
			[Number(userId), Number(otherUserId)],
		);
		return rows.map((row) => Number(row.following_id)).filter(Number.isSafeInteger);
	},

	// 関連度判定は共通フォローの件数だけを使うため、ID列は返さない。
	async getCommonFollowData(userId, otherUserId) {
		const { rows } = await this.pool.query(
			`SELECT (SELECT COUNT(*)::int FROM follows f1
				JOIN follows f2 ON f2.following_id = f1.following_id AND f2.follower_id = $2
				WHERE f1.follower_id = $1) AS common_count,
				(SELECT COUNT(*)::int FROM follows WHERE follower_id = $1) AS user_count,
				(SELECT COUNT(*)::int FROM follows WHERE follower_id = $2) AS author_count`,
			[Number(userId), Number(otherUserId)],
		);
		const row = rows[0] || {};
		return {
			commonCount: Number(row.common_count) || 0,
			userCount: Number(row.user_count) || 0,
			authorCount: Number(row.author_count) || 0,
		};
	},
};

module.exports = { methods };
